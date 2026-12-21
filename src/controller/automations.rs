use super::access::{
    AccessPrincipal, document_access_by_id, document_with_access, document_writers,
    document_writers_for_summary, document_writers_for_summary_with_users,
};
use super::error::{INTERNAL_ERROR_MESSAGE, ServiceError, client_message, service_backend};
use super::router::AppState;
use super::ws_session::{Persisted, publish_outcome};
use crate::{
    crdt::{AutomationResult, AutomationRun},
    ports::repository::{
        AutomationSchedule, ClaimedTriggerDependency, DocumentId, DueAutomation,
        RepoTriggerInvocation, RepositoryError, RepositoryResult, ScheduledRun, SubjectId, UserId,
        UserSummary,
    },
    services::plugins::{
        CallContext, PluginBackgroundHandle, PluginBackgroundSupervisor, SupervisorConfig,
        TriggerDispatcher,
    },
};
use chrono::{DateTime, Utc};
use futures_util::{FutureExt as _, StreamExt as _, stream};
use planrs_automation::{
    Answers, AutomationTrace, ConcurrencyPolicy, Part, TRACE_SCHEMA_VERSION, TraceOrigin,
    TraceStatus, TraceStep, TraceStepKind, TraceStepStatus, TraceTriggerKind, TriggerOwnerKind,
    TriggerRegistry,
    plugins::{
        MAX_PLUGIN_CALLS, PluginAnswers, PluginCall, PluginCatalog, PluginFunctionKind,
        catalog as global_catalog,
    },
};
use planrs_plugins::EmittedTrigger;
use serde_json::{Map, Value};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    panic::AssertUnwindSafe,
    sync::{
        Arc, Mutex as StdMutex,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};
use tokio::sync::{Mutex as AsyncMutex, OnceCell, Semaphore, mpsc, watch};
use tracing::Instrument;
pub(super) const MAX_RUNS_PER_TICK: i64 = 64;
pub(super) const MAX_TRIGGERED_AUTOMATIONS: i64 = 256;
const TRIGGER_QUEUE_CAPACITY: usize = 256;
const TICK_CACHE_MAX_AGE: Duration = Duration::from_secs(5);
const MAX_CONSECUTIVE_DRAINS: usize = 16;
pub(super) const STOPPED_UNEXPECTEDLY: &str = "The automation stopped unexpectedly";
pub(super) const CONCURRENT_RUNS: usize = 8;
pub(super) const PLUGINS_OFF: &str = "plugins are turned off on this server";
pub(super) const PAGE_CHANGED: &str = "the page changed while a command was being made";
pub(super) const ABORTED_BY_NEWER_RUN: &str = "Aborted by a newer run";

type LaneKey = (DocumentId, String);

#[derive(Default)]
struct AutomationLane {
    serial: AsyncMutex<()>,
    abortable: StdMutex<Option<(u64, watch::Sender<bool>)>>,
    next_generation: AtomicU64,
}
struct LaneEntry {
    lane: Arc<AutomationLane>,
    active: usize,
}

#[derive(Default)]
pub(super) struct AutomationRunCoordinator {
    lanes: Arc<StdMutex<HashMap<LaneKey, LaneEntry>>>,
}

struct LaneLease {
    lanes: Arc<StdMutex<HashMap<LaneKey, LaneEntry>>>,
    key: LaneKey,
    lane: Arc<AutomationLane>,
}

impl Drop for LaneLease {
    fn drop(&mut self) {
        let mut lanes = self
            .lanes
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let remove = if let Some(entry) = lanes.get_mut(&self.key)
            && Arc::ptr_eq(&entry.lane, &self.lane)
        {
            entry.active = entry.active.saturating_sub(1);
            entry.active == 0
        } else {
            false
        };
        if remove {
            lanes.remove(&self.key);
        }
    }
}

struct AbortSlotGuard {
    lane: Arc<AutomationLane>,
    generation: u64,
}

impl Drop for AbortSlotGuard {
    fn drop(&mut self) {
        let mut slot = self
            .lane
            .abortable
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if slot
            .as_ref()
            .is_some_and(|(active_gen, _)| *active_gen == self.generation)
        {
            *slot = None;
        }
    }
}

impl AutomationRunCoordinator {
    fn acquire_lane(&self, document_id: DocumentId, automation_id: &str) -> LaneLease {
        let key = (document_id, automation_id.to_owned());
        let lane = {
            let mut lanes = self
                .lanes
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let entry = lanes.entry(key.clone()).or_insert_with(|| LaneEntry {
                lane: Arc::new(AutomationLane::default()),
                active: 0,
            });
            entry.active += 1;
            Arc::clone(&entry.lane)
        };
        LaneLease {
            lanes: Arc::clone(&self.lanes),
            key,
            lane,
        }
    }

    #[cfg(test)]
    pub(super) fn lane_count(&self) -> usize {
        self.lanes
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .len()
    }

    fn begin_abortable(lane: &Arc<AutomationLane>) -> (watch::Receiver<bool>, AbortSlotGuard) {
        let generation = lane.next_generation.fetch_add(1, Ordering::Relaxed) + 1;
        let (tx, rx) = watch::channel(false);
        let previous = {
            let mut slot = lane
                .abortable
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            slot.replace((generation, tx))
        };
        if let Some((_, prev_tx)) = previous {
            let _ = prev_tx.send(true);
        }
        (
            rx,
            AbortSlotGuard {
                lane: Arc::clone(lane),
                generation,
            },
        )
    }
}

fn is_cancelled(cancel: Option<&watch::Receiver<bool>>) -> bool {
    cancel.is_some_and(|rx| *rx.borrow())
}

async fn wait_cancelled(cancel: &mut Option<watch::Receiver<bool>>) {
    let Some(rx) = cancel.as_mut() else {
        std::future::pending::<()>().await;
        return;
    };
    if *rx.borrow() {
        return;
    }
    while rx.changed().await.is_ok() {
        if *rx.borrow() {
            return;
        }
    }
    std::future::pending::<()>().await;
}
#[cfg(test)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) struct Ticked {
    pub(super) claimed: usize,
    pub(super) stored: usize,
    pub(super) failed: usize,
}
type AuthorCacheCell = Arc<OnceCell<Option<AccessPrincipal>>>;
type WritersCacheCell = Arc<OnceCell<Option<Vec<String>>>>;

struct TickCache {
    created_at: Instant,
    permission_generation: Option<i64>,
    authors: StdMutex<HashMap<UserId, AuthorCacheCell>>,
    writers: StdMutex<HashMap<DocumentId, WritersCacheCell>>,
}

impl TickCache {
    async fn new(state: &AppState) -> Self {
        let permission_generation = state
            .dependencies
            .access_repository
            .permission_generation()
            .await
            .ok();
        Self {
            created_at: Instant::now(),
            permission_generation,
            authors: StdMutex::new(HashMap::new()),
            writers: StdMutex::new(HashMap::new()),
        }
    }

    async fn is_valid(&self, state: &AppState) -> bool {
        if self.created_at.elapsed() >= TICK_CACHE_MAX_AGE {
            return false;
        }
        let Some(cached_gen) = self.permission_generation else {
            return false;
        };
        matches!(
            state
                .dependencies
                .access_repository
                .permission_generation()
                .await,
            Ok(current_gen) if current_gen == cached_gen
        )
    }

    async fn author_principal(
        &self,
        state: &AppState,
        author_id: UserId,
    ) -> RepositoryResult<Option<AccessPrincipal>> {
        let cell = {
            let mut authors = self
                .authors
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            Arc::clone(
                authors
                    .entry(author_id)
                    .or_insert_with(|| Arc::new(OnceCell::new())),
            )
        };
        let principal = cell
            .get_or_try_init(|| async {
                let Some(author) = state
                    .dependencies
                    .user_repository
                    .get_user_by_id(author_id)
                    .await?
                else {
                    return Ok::<_, RepositoryError>(None);
                };
                Ok::<_, RepositoryError>(Some(
                    AccessPrincipal::authenticated(SubjectId::user(author.id), author.groups)
                        .with_relations_memo(),
                ))
            })
            .await?;
        Ok(principal.clone())
    }

    async fn document_writers(
        &self,
        state: &AppState,
        document_id: DocumentId,
        users: Option<&[UserSummary]>,
    ) -> RepositoryResult<Option<Vec<String>>> {
        let cell = {
            let mut writers = self
                .writers
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            Arc::clone(
                writers
                    .entry(document_id)
                    .or_insert_with(|| Arc::new(OnceCell::new())),
            )
        };
        let resolved = cell
            .get_or_try_init(|| async {
                let Some(summary) = state
                    .dependencies
                    .document_repository
                    .get_document_summary(document_id)
                    .await?
                else {
                    return Ok::<_, RepositoryError>(None);
                };
                let ids = if let Some(users) = users {
                    document_writers_for_summary_with_users(state, &summary, users).await?
                } else {
                    document_writers_for_summary(state, &summary).await?
                };
                Ok::<_, RepositoryError>(Some(ids.into_iter().map(|id| id.to_string()).collect()))
            })
            .await?;
        Ok(resolved.clone())
    }
}

enum AuthorAccess {
    Writes(AccessPrincipal),
    Refused(&'static str),
    DocumentGone,
    DependencyUnreadable,
}
async fn author_access(
    state: &AppState,
    due: &DueAutomation,
    dependency_sources: &[DocumentId],
    tick_cache: Option<&TickCache>,
) -> RepositoryResult<AuthorAccess> {
    let principal = if let Some(cache) = tick_cache {
        let Some(principal) = cache.author_principal(state, due.author_id).await? else {
            return Ok(AuthorAccess::Refused(
                "The member who saved this automation no longer has an account",
            ));
        };
        principal
    } else {
        let Some(author) = state
            .dependencies
            .user_repository
            .get_user_by_id(due.author_id)
            .await?
        else {
            return Ok(AuthorAccess::Refused(
                "The member who saved this automation no longer has an account",
            ));
        };
        AccessPrincipal::authenticated(SubjectId::user(author.id), author.groups)
    };
    match document_access_by_id(state, &principal, due.document_id).await? {
        None => return Ok(AuthorAccess::DocumentGone),
        Some(access) if access.can_write() => {}
        Some(_) => {
            return Ok(AuthorAccess::Refused(
                "The member who saved this automation can no longer edit the document",
            ));
        }
    }
    let mut checked = HashSet::new();
    checked.insert(due.document_id);
    for &src_doc_id in dependency_sources {
        if !checked.insert(src_doc_id) {
            continue;
        }
        match document_access_by_id(state, &principal, src_doc_id).await? {
            Some(access) if access.can_read() => {}
            None | Some(_) => return Ok(AuthorAccess::DependencyUnreadable),
        }
    }
    Ok(AuthorAccess::Writes(principal))
}
#[derive(Clone, Copy)]
enum RunTrigger<'a> {
    Schedule,
    Plugin {
        installation_id: &'a str,
        trigger: &'a str,
        inputs_json: &'a str,
        payload: &'a Value,
    },
    BlockScheduled {
        owner_kind: TriggerOwnerKind,
        owner_id: &'a str,
        trigger_kind: &'a str,
        slot_key: &'a str,
        occurrence_key: Option<&'a str>,
        dependencies: &'a [ClaimedTriggerDependency],
    },
}

impl RunTrigger<'_> {
    fn trace_kind(self) -> TraceTriggerKind {
        match self {
            Self::Schedule => TraceTriggerKind::Schedule,
            Self::Plugin { .. } => TraceTriggerKind::Plugin,
            Self::BlockScheduled { trigger_kind, .. } => match trigger_kind {
                planrs_automation::triggers::providers::poll::POLL_DEADLINE_KIND => {
                    TraceTriggerKind::PollDeadline
                }
                planrs_automation::triggers::providers::recurring::RECURRING_TASK_DUE_KIND => {
                    TraceTriggerKind::RecurringDue
                }
                _ => TraceTriggerKind::BlockTrigger,
            },
        }
    }

    fn dependency_sources(self) -> Vec<DocumentId> {
        match self {
            Self::BlockScheduled { dependencies, .. } => dependencies
                .iter()
                .map(|dep| dep.source_document_id)
                .collect(),
            Self::Schedule | Self::Plugin { .. } => Vec::new(),
        }
    }
}

fn elapsed_us(started: Instant) -> u64 {
    u64::try_from(started.elapsed().as_micros()).unwrap_or(u64::MAX)
}

fn call_step_input(catalog: &PluginCatalog, call: &PluginCall) -> Option<Value> {
    if call.args.is_empty() {
        return None;
    }
    let params = catalog
        .function(&call.installation_id, &call.function)
        .map_or(&[][..], |function| function.params.as_slice());
    let mut map = Map::with_capacity(call.args.len());
    for (index, arg) in call.args.iter().enumerate() {
        let key = params
            .get(index)
            .map_or_else(|| format!("arg_{index}"), |param| param.name.clone());
        map.insert(key, arg.clone());
    }
    Some(Value::Object(map))
}
#[allow(clippy::too_many_arguments)]
async fn record_server_failure_trace(
    state: &AppState,
    due: &DueAutomation,
    trigger: RunTrigger<'_>,
    now: DateTime<Utc>,
    duration_us: u64,
    step_kind: TraceStepKind,
    step_label: String,
    message: &str,
    input: Option<Value>,
) -> bool {
    let trace = AutomationTrace {
        v: TRACE_SCHEMA_VERSION,
        run_id: String::new(),
        automation_id: due.automation_id.clone(),
        origin: TraceOrigin::Server,
        trigger_kind: trigger.trace_kind(),
        status: TraceStatus::Failed,
        started_at: now.timestamp_millis(),
        duration_us,
        error: Some(message.to_owned()),
        truncated: false,
        steps: vec![TraceStep {
            index: 0,
            node_id: None,
            kind: step_kind,
            label: step_label,
            status: TraceStepStatus::Error,
            branch: None,
            started_offset_us: 0,
            duration_us,
            input,
            output: None,
            error: Some(message.to_owned()),
        }],
    };
    match state
        .dependencies
        .document_repository
        .record_automation_trace(due.document_id, due.author_id, &due.automation_id, &trace)
        .await
    {
        Ok(Some(outcome)) => matches!(
            publish_outcome(state, due.document_id, outcome),
            Persisted::Stored(_)
        ),
        Ok(None) | Err(RepositoryError::DocumentTrashed) => false,
        Err(error) => {
            tracing::warn!(
                error = &error as &dyn std::error::Error,
                document_id = %due.document_id,
                automation = %due.automation_id,
                "Failed to record a server automation failure trace"
            );
            false
        }
    }
}
#[cfg(test)]
pub(super) async fn run_one(
    state: &AppState,
    due: &DueAutomation,
    now: DateTime<Utc>,
    catalog: &PluginCatalog,
) -> Option<(AutomationRun, bool)> {
    let authorized = AtomicBool::new(false);
    run_one_cancellable(
        state,
        due,
        RunTrigger::Schedule,
        now,
        catalog,
        None,
        None,
        None,
        &authorized,
    )
    .await
}

struct AutomationDirectory {
    users: Vec<UserSummary>,
    user_names: BTreeMap<String, String>,
    group_members: BTreeMap<String, Vec<String>>,
}

async fn load_automation_directory(state: &AppState) -> Option<AutomationDirectory> {
    state
        .dependencies
        .user_repository
        .list_users_including_deleted()
        .await
        .ok()
        .map(|records| {
            let mut users = Vec::new();
            let mut user_names = BTreeMap::new();
            let mut group_members: BTreeMap<String, Vec<String>> = BTreeMap::new();
            for record in records {
                let user_id = record.summary.id.to_string();
                user_names.insert(user_id.clone(), record.summary.username.clone());
                if record.deleted_at.is_some() {
                    continue;
                }
                group_members
                    .entry(crate::auth::MEMBER_GROUP.to_string())
                    .or_default()
                    .push(user_id.clone());
                for group in &record.summary.groups {
                    group_members
                        .entry(group.clone())
                        .or_default()
                        .push(user_id.clone());
                }
                users.push(record.summary);
            }
            for members in group_members.values_mut() {
                members.sort();
                members.dedup();
            }
            AutomationDirectory {
                users,
                user_names,
                group_members,
            }
        })
}

#[allow(clippy::too_many_arguments)]
async fn run_one_cancellable(
    state: &AppState,
    due: &DueAutomation,
    trigger: RunTrigger<'_>,
    now: DateTime<Utc>,
    catalog: &PluginCatalog,
    directory: Option<&AutomationDirectory>,
    tick_cache: Option<&TickCache>,
    mut cancel: Option<watch::Receiver<bool>>,
    authorized: &AtomicBool,
) -> Option<(AutomationRun, bool)> {
    let run_started = Instant::now();
    let failed = |message: String| AutomationRun {
        automation: due.automation_id.clone(),
        name: due.name.clone(),
        result: AutomationResult::Failed { message },
    };
    if is_cancelled(cancel.as_ref()) {
        return Some((failed(ABORTED_BY_NEWER_RUN.to_owned()), false));
    }
    let dependency_sources = trigger.dependency_sources();
    let access = tokio::select! {
        biased;
        () = wait_cancelled(&mut cancel) => {
            return Some((failed(ABORTED_BY_NEWER_RUN.to_owned()), false));
        }
        res = author_access(state, due, &dependency_sources, tick_cache) => res,
    };
    let author_principal = match access {
        Ok(AuthorAccess::Writes(principal)) => {
            authorized.store(true, Ordering::Relaxed);
            principal
        }
        Ok(AuthorAccess::DocumentGone | AuthorAccess::DependencyUnreadable) => return None,
        Ok(AuthorAccess::Refused(reason)) => return Some((failed(reason.to_string()), false)),
        Err(error) => {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                document_id = %due.document_id,
                automation = %due.automation_id,
                "Failed to check who may run a scheduled automation"
            );
            return Some((failed(INTERNAL_ERROR_MESSAGE.to_string()), false));
        }
    };
    let trigger_writers: Option<Vec<String>> = match trigger {
        RunTrigger::BlockScheduled { trigger_kind, .. }
            if TriggerRegistry::global().needs_document_writers(trigger_kind) =>
        {
            let writers_result = if let Some(cache) = tick_cache {
                cache
                    .document_writers(
                        state,
                        due.document_id,
                        directory.map(|dir| dir.users.as_slice()),
                    )
                    .await
            } else {
                document_writers(state, &author_principal, due.document_id)
                    .await
                    .map(|opt| opt.map(|ids| ids.into_iter().map(|id| id.to_string()).collect()))
            };
            match writers_result {
                Ok(Some(writers)) => Some(writers),
                Ok(None) => return None,
                Err(error) => {
                    tracing::error!(
                        error = &error as &dyn std::error::Error,
                        document_id = %due.document_id,
                        automation = %due.automation_id,
                        "Failed to resolve writers for triggered automation"
                    );
                    return Some((failed(INTERNAL_ERROR_MESSAGE.to_string()), false));
                }
            }
        }
        _ => None,
    };
    let mut external_properties: BTreeMap<String, Map<String, Value>> = BTreeMap::new();
    if !dependency_sources.is_empty() {
        let mut seen = HashSet::new();
        seen.insert(due.document_id);
        for &src_id in &dependency_sources {
            if !seen.insert(src_id) {
                continue;
            }
            let summary = match state
                .dependencies
                .document_repository
                .get_document_summary(src_id)
                .await
            {
                Ok(Some(summary)) if summary.deleted_at.is_none() => summary,
                Ok(_) => return None,
                Err(error) => {
                    tracing::error!(
                        error = &error as &dyn std::error::Error,
                        document_id = %due.document_id,
                        source_document_id = %src_id,
                        automation = %due.automation_id,
                        "Failed to load live trigger dependency source properties"
                    );
                    return Some((failed(INTERNAL_ERROR_MESSAGE.to_string()), false));
                }
            };
            if let Value::Object(map) = summary.properties {
                external_properties.insert(src_id.to_string(), map);
            }
        }
    }
    let ext_props_ref = (!external_properties.is_empty()).then_some(&external_properties);
    let mut answers = PluginAnswers::new();
    if let Some(directory) = directory {
        answers.set_user_names(directory.user_names.clone());
        answers.set_group_members(directory.group_members.clone());
    } else if let Some(directory) = load_automation_directory(state).await {
        answers.set_user_names(directory.user_names);
        answers.set_group_members(directory.group_members);
    }
    let mut commands: Vec<(Part, PluginCall)> = Vec::new();
    for attempt in 0..=MAX_PLUGIN_CALLS {
        if attempt > 0 {
            let recheck = tokio::select! {
                biased;
                () = wait_cancelled(&mut cancel) => {
                    return Some((failed(ABORTED_BY_NEWER_RUN.to_owned()), false));
                }
                res = author_access(state, due, &dependency_sources, None) => res,
            };
            match recheck {
                Ok(AuthorAccess::Writes(_)) => {}
                Ok(AuthorAccess::DocumentGone | AuthorAccess::DependencyUnreadable) => return None,
                Ok(AuthorAccess::Refused(reason)) => {
                    return Some((failed(reason.to_string()), false));
                }
                Err(error) => {
                    tracing::error!(
                        error = &error as &dyn std::error::Error,
                        document_id = %due.document_id,
                        automation = %due.automation_id,
                        "Failed to re-check who may run a scheduled automation"
                    );
                    return Some((failed(INTERNAL_ERROR_MESSAGE.to_string()), false));
                }
            }
        }
        if is_cancelled(cancel.as_ref()) {
            return Some((failed(ABORTED_BY_NEWER_RUN.to_owned()), false));
        }
        let plugin_answers = Answers {
            catalog,
            answers: &answers,
        };
        let ran = match trigger {
            RunTrigger::Schedule => {
                state
                    .dependencies
                    .document_repository
                    .run_scheduled_automation_with(
                        due.document_id,
                        &due.automation_id,
                        due.author_id,
                        now,
                        plugin_answers,
                    )
                    .await
            }
            RunTrigger::Plugin {
                installation_id,
                trigger,
                inputs_json,
                payload,
            } => {
                state
                    .dependencies
                    .document_repository
                    .run_trigger_automation_with(
                        due.document_id,
                        &due.automation_id,
                        RepoTriggerInvocation::Plugin {
                            installation_id,
                            trigger,
                            inputs_json,
                            payload,
                        },
                        due.author_id,
                        now,
                        plugin_answers,
                    )
                    .await
            }
            RunTrigger::BlockScheduled {
                owner_kind,
                owner_id,
                trigger_kind,
                slot_key,
                occurrence_key,
                ..
            } => {
                state
                    .dependencies
                    .document_repository
                    .run_trigger_automation_with(
                        due.document_id,
                        &due.automation_id,
                        RepoTriggerInvocation::BlockScheduled {
                            owner_kind,
                            owner_id,
                            trigger_kind,
                            slot_key,
                            expected_occurrence_key: occurrence_key,
                            writers: trigger_writers.as_deref(),
                            external_properties: ext_props_ref,
                        },
                        due.author_id,
                        now,
                        plugin_answers,
                    )
                    .await
            }
        };
        let ScheduledRun { outcome, run } = match ran {
            Ok(Some(ran)) => ran,
            Ok(None) | Err(RepositoryError::DocumentTrashed) => return None,
            Err(error) => return Some((failed(client_message(error)), false)),
        };
        let AutomationResult::NeedsCall { call, part } = run.result else {
            let persisted = publish_outcome(state, due.document_id, outcome);
            let stored = matches!(persisted, Persisted::Stored(_));
            if let AutomationResult::Rules {
                ref notifications, ..
            } = run.result
                && !notifications.is_empty()
            {
                super::notifications::dispatch_automation_notifications(
                    state,
                    due.document_id,
                    due.author_id,
                    &run.name,
                    notifications,
                )
                .await;
            }
            return Some((run, stored));
        };
        if is_cancelled(cancel.as_ref()) {
            return Some((failed(ABORTED_BY_NEWER_RUN.to_owned()), false));
        }
        let named = call.display_name(catalog);
        let Some(plugins) = &state.dependencies.plugins else {
            let message = format!("{named}: {PLUGINS_OFF}");
            let stored = if is_cancelled(cancel.as_ref()) {
                return Some((failed(ABORTED_BY_NEWER_RUN.to_owned()), false));
            } else {
                record_server_failure_trace(
                    state,
                    due,
                    trigger,
                    now,
                    elapsed_us(run_started),
                    TraceStepKind::Call,
                    named,
                    &message,
                    call_step_input(catalog, &call),
                )
                .await
            };
            return Some((failed(message), stored));
        };
        let command = catalog
            .function(&call.installation_id, &call.function)
            .is_some_and(|function| function.kind == PluginFunctionKind::Command);
        if command {
            if commands
                .iter()
                .any(|(made, made_call)| *made == part && *made_call != call)
            {
                let message = format!("{named}: {PAGE_CHANGED}");
                let stored = if is_cancelled(cancel.as_ref()) {
                    return Some((failed(ABORTED_BY_NEWER_RUN.to_owned()), false));
                } else {
                    record_server_failure_trace(
                        state,
                        due,
                        trigger,
                        now,
                        elapsed_us(run_started),
                        TraceStepKind::Call,
                        named,
                        &message,
                        call_step_input(catalog, &call),
                    )
                    .await
                };
                return Some((failed(message), stored));
            }
            commands.push((part, call.clone()));
        }
        let call_ctx = CallContext {
            automation_id: Some(due.automation_id.clone()),
            document_id: Some(due.document_id.as_uuid()),
        };
        let (answer, duration) = match uuid::Uuid::parse_str(&call.installation_id) {
            Ok(installation_uuid) => {
                tokio::select! {
                    biased;
                    () = wait_cancelled(&mut cancel) => {
                        return Some((failed(ABORTED_BY_NEWER_RUN.to_owned()), false));
                    }
                    res = plugins.call_timed(
                        installation_uuid,
                        &call.function,
                        call.args.clone(),
                        &call_ctx,
                    ) => res,
                }
            }
            Err(_) => (
                Err("this plugin is not installed".to_owned()),
                Duration::ZERO,
            ),
        };
        let duration_us = u64::try_from(duration.as_micros()).unwrap_or(u64::MAX);
        answers.insert_timed(call, answer, duration_us);
    }
    if is_cancelled(cancel.as_ref()) {
        return Some((failed(ABORTED_BY_NEWER_RUN.to_owned()), false));
    }
    let message = format!("a run makes at most {MAX_PLUGIN_CALLS} plugin calls");
    let stored = record_server_failure_trace(
        state,
        due,
        trigger,
        now,
        elapsed_us(run_started),
        TraceStepKind::Call,
        "Plugin call limit".to_owned(),
        &message,
        None,
    )
    .await;
    Some((failed(message), stored))
}
async fn tick_catalog(state: &AppState) -> Arc<PluginCatalog> {
    let Some(plugins) = &state.dependencies.plugins else {
        return global_catalog();
    };
    if let Err(error) = plugins.refresh_catalog().await {
        tracing::error!(
            error = &error as &dyn std::error::Error,
            "Failed to read the plugin catalog; the tick uses the one read before"
        );
    }
    plugins.catalog()
}
async fn record_run_result(
    state: &AppState,
    due: &DueAutomation,
    now: DateTime<Utc>,
    run: &AutomationRun,
) {
    let result = match serde_json::to_value(run) {
        Ok(result) => result,
        Err(error) => {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                "Failed to encode an automation run"
            );
            return;
        }
    };
    if let Err(error) = state
        .dependencies
        .document_repository
        .record_automation_run_if_unchanged(
            due.document_id,
            &due.automation_id,
            Some(&due.definition),
            now,
            &result,
        )
        .await
    {
        tracing::error!(
            error = &error as &dyn std::error::Error,
            document_id = %due.document_id,
            automation = %due.automation_id,
            "Failed to record an automation run"
        );
    }
}

#[allow(clippy::too_many_arguments)]
async fn run_and_record(
    state: &AppState,
    due: DueAutomation,
    trigger: RunTrigger<'_>,
    now: DateTime<Utc>,
    catalog: &PluginCatalog,
    directory: Option<&AutomationDirectory>,
    tick_cache: Option<&TickCache>,
    semaphore: Option<&Semaphore>,
) -> Option<(bool, bool)> {
    let lane_lease = state
        .automation_runs
        .acquire_lane(due.document_id, &due.automation_id);
    let mut waited_for_lane = false;
    let _serial_guard = match due.concurrency {
        ConcurrencyPolicy::Single => {
            if let Ok(guard) = lane_lease.lane.serial.try_lock() {
                Some(guard)
            } else {
                waited_for_lane = true;
                Some(lane_lease.lane.serial.lock().await)
            }
        }
        ConcurrencyPolicy::Parallel | ConcurrencyPolicy::AbortPrevious => None,
    };
    let (mut cancel, _abort_guard) = match due.concurrency {
        ConcurrencyPolicy::AbortPrevious => {
            let (rx, guard) = AutomationRunCoordinator::begin_abortable(&lane_lease.lane);
            (Some(rx), Some(guard))
        }
        ConcurrencyPolicy::Single | ConcurrencyPolicy::Parallel => (None, None),
    };
    let _permit = match semaphore {
        Some(sem) => {
            if is_cancelled(cancel.as_ref()) {
                tracing::debug!(
                    document_id = %due.document_id,
                    automation = %due.automation_id,
                    "Superseded automation run aborted by a newer run"
                );
                return Some((false, false));
            }
            match sem.try_acquire() {
                Ok(permit) => Some(permit),
                Err(tokio::sync::TryAcquireError::Closed) => return None,
                Err(tokio::sync::TryAcquireError::NoPermits) => {
                    let acquired = tokio::select! {
                        biased;
                        () = wait_cancelled(&mut cancel) => None,
                        res = sem.acquire() => Some(res),
                    };
                    match acquired {
                        None => {
                            tracing::debug!(
                                document_id = %due.document_id,
                                automation = %due.automation_id,
                                "Superseded automation run aborted by a newer run"
                            );
                            return Some((false, false));
                        }
                        Some(Ok(permit)) => Some(permit),
                        Some(Err(_)) => return None,
                    }
                }
            }
        }
        None => None,
    };
    let effective_cache = if waited_for_lane {
        None
    } else {
        match tick_cache {
            Some(cache) if cache.is_valid(state).await => Some(cache),
            _ => None,
        }
    };
    let run_started = Instant::now();
    let authorized = AtomicBool::new(false);
    let panic_cancel = cancel.clone();
    let ran = if let Ok(ran) = AssertUnwindSafe(run_one_cancellable(
        state,
        &due,
        trigger,
        now,
        catalog,
        directory,
        effective_cache,
        cancel,
        &authorized,
    ))
    .catch_unwind()
    .await
    {
        ran
    } else {
        tracing::error!(
            document_id = %due.document_id,
            automation = %due.automation_id,
            "An automation run panicked"
        );
        let stored = if authorized.load(Ordering::Relaxed) && !is_cancelled(panic_cancel.as_ref()) {
            record_server_failure_trace(
                state,
                &due,
                trigger,
                now,
                elapsed_us(run_started),
                TraceStepKind::Write,
                "Execution".to_owned(),
                STOPPED_UNEXPECTEDLY,
                None,
            )
            .await
        } else {
            false
        };
        Some((
            AutomationRun {
                automation: due.automation_id.clone(),
                name: due.name.clone(),
                result: AutomationResult::Failed {
                    message: STOPPED_UNEXPECTEDLY.to_string(),
                },
            },
            stored,
        ))
    };
    let (run, stored) = ran?;
    let explicitly_aborted = matches!(
        &run.result,
        AutomationResult::Failed { message } if message == ABORTED_BY_NEWER_RUN
    );
    let superseded_without_write =
        !explicitly_aborted && !stored && is_cancelled(panic_cancel.as_ref());
    if explicitly_aborted {
        tracing::debug!(
            document_id = %due.document_id,
            automation = %due.automation_id,
            "Superseded automation run aborted by a newer run"
        );
        return Some((false, false));
    }
    if superseded_without_write {
        if let AutomationResult::Failed { message } = &run.result {
            tracing::warn!(
                document_id = %due.document_id,
                automation = %due.automation_id,
                reason = %message,
                "Superseded automation run failed before cancellation completed"
            );
        } else {
            tracing::debug!(
                document_id = %due.document_id,
                automation = %due.automation_id,
                "Superseded automation run finished without changes after cancellation"
            );
        }
        return Some((false, false));
    }
    let failed = matches!(run.result, AutomationResult::Failed { .. });
    record_run_result(state, &due, now, &run).await;
    Some((stored, failed))
}
fn should_dispatch_trigger_notification(item: &crate::ports::repository::ClaimedTrigger) -> bool {
    item.notification.is_some() || item.trigger_kind == planrs_automation::RECURRING_TASK_DUE_KIND
}

#[cfg(test)]
pub(super) async fn run_scheduled_with_semaphore(
    state: &AppState,
    due: DueAutomation,
    now: DateTime<Utc>,
    catalog: &PluginCatalog,
    semaphore: &Semaphore,
) -> Option<(bool, bool)> {
    let tick_cache = TickCache::new(state).await;
    run_and_record(
        state,
        due,
        RunTrigger::Schedule,
        now,
        catalog,
        None,
        Some(&tick_cache),
        Some(semaphore),
    )
    .await
}

#[cfg(test)]
pub(super) async fn run_scheduled_with_shared_tick_cache(
    state: &AppState,
    due_items: Vec<DueAutomation>,
    now: DateTime<Utc>,
    catalog: &PluginCatalog,
    semaphore: &Semaphore,
) -> Vec<Option<(bool, bool)>> {
    let tick_cache = TickCache::new(state).await;
    let handles = due_items.into_iter().map(|due| {
        run_and_record(
            state,
            due,
            RunTrigger::Schedule,
            now,
            catalog,
            None,
            Some(&tick_cache),
            Some(semaphore),
        )
    });
    futures_util::future::join_all(handles).await
}

#[cfg(test)]
pub(super) async fn run_due_automations(state: &AppState, now: DateTime<Utc>) -> Ticked {
    let catalog = tick_catalog(state).await;
    let repository = &state.dependencies.document_repository;
    let due = match repository
        .claim_due_automations(now, MAX_RUNS_PER_TICK)
        .await
    {
        Ok(due) => due,
        Err(error) => {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                "Failed to claim due automations"
            );
            Vec::new()
        }
    };
    let due_triggers = match repository.claim_due_triggers(now, MAX_RUNS_PER_TICK).await {
        Ok(due) => due,
        Err(error) => {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                "Failed to claim due triggers"
            );
            Vec::new()
        }
    };
    let mut trigger_work = Vec::new();
    let mut trigger_notifications = Vec::new();
    for item in due_triggers {
        if should_dispatch_trigger_notification(&item) {
            trigger_notifications.push(item.clone());
        }
        let shared = Arc::new((
            item.owner_kind,
            item.owner_id,
            item.trigger_kind,
            item.slot_key,
            item.occurrence_key,
            item.dependencies,
        ));
        for auto in item.automations {
            trigger_work.push((auto, Arc::clone(&shared)));
        }
    }
    for item in &trigger_notifications {
        super::notifications::dispatch_trigger_notification(state, item).await;
    }
    let mut ticked = Ticked {
        claimed: due.len() + trigger_work.len(),
        ..Ticked::default()
    };
    let directory = if due.is_empty() && trigger_work.is_empty() {
        None
    } else {
        load_automation_directory(state).await
    };
    let catalog = catalog.as_ref();
    let directory_ref = directory.as_ref();
    let tick_cache = TickCache::new(state).await;
    let tick_cache_ref = Some(&tick_cache);
    let mut runs = stream::iter(due)
        .map(|due| {
            run_and_record(
                state,
                due,
                RunTrigger::Schedule,
                now,
                catalog,
                directory_ref,
                tick_cache_ref,
                None,
            )
        })
        .buffer_unordered(CONCURRENT_RUNS);
    while let Some(ran) = runs.next().await {
        if let Some((stored, failed)) = ran {
            ticked.stored += usize::from(stored);
            ticked.failed += usize::from(failed);
        }
    }
    let mut trig_runs = stream::iter(trigger_work)
        .map(|(due_auto, meta)| async move {
            run_and_record(
                state,
                due_auto,
                RunTrigger::BlockScheduled {
                    owner_kind: meta.0,
                    owner_id: &meta.1,
                    trigger_kind: &meta.2,
                    slot_key: &meta.3,
                    occurrence_key: meta.4.as_deref(),
                    dependencies: &meta.5,
                },
                now,
                catalog,
                directory_ref,
                tick_cache_ref,
                None,
            )
            .await
        })
        .buffer_unordered(CONCURRENT_RUNS);
    while let Some(ran) = trig_runs.next().await {
        if let Some((stored, failed)) = ran {
            ticked.stored += usize::from(stored);
            ticked.failed += usize::from(failed);
        }
    }
    ticked
}
#[cfg(test)]
pub(super) async fn dispatch_plugin_trigger_now(
    state: &AppState,
    installation_id: &str,
    trigger: &str,
    inputs_json: &str,
    payload: &Value,
    now: DateTime<Utc>,
) -> Ticked {
    let subscribed = match state
        .dependencies
        .document_repository
        .list_plugin_triggered_automations(
            installation_id,
            trigger,
            inputs_json,
            MAX_TRIGGERED_AUTOMATIONS,
        )
        .await
    {
        Ok(list) => list,
        Err(error) => {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                installation_id = %installation_id,
                trigger = %trigger,
                "Failed to list plugin-triggered automations"
            );
            return Ticked::default();
        }
    };
    let mut ticked = Ticked {
        claimed: subscribed.len(),
        ..Ticked::default()
    };
    if subscribed.is_empty() {
        return ticked;
    }
    if i64::try_from(subscribed.len()).unwrap_or(i64::MAX) >= MAX_TRIGGERED_AUTOMATIONS {
        tracing::warn!(
            installation_id = %installation_id,
            trigger = %trigger,
            limit = MAX_TRIGGERED_AUTOMATIONS,
            "Plugin trigger dispatch hit MAX_TRIGGERED_AUTOMATIONS limit; remaining subscribed automations may be truncated"
        );
    }
    let catalog = tick_catalog(state).await;
    let directory = load_automation_directory(state).await;
    let catalog = catalog.as_ref();
    let directory_ref = directory.as_ref();
    let tick_cache = TickCache::new(state).await;
    let tick_cache_ref = Some(&tick_cache);
    let mut runs = stream::iter(subscribed)
        .map(|item| {
            run_and_record(
                state,
                item,
                RunTrigger::Plugin {
                    installation_id,
                    trigger,
                    inputs_json,
                    payload,
                },
                now,
                catalog,
                directory_ref,
                tick_cache_ref,
                None,
            )
        })
        .buffer_unordered(CONCURRENT_RUNS);
    while let Some(ran) = runs.next().await {
        if let Some((stored, failed)) = ran {
            ticked.stored += usize::from(stored);
            ticked.failed += usize::from(failed);
        }
    }
    ticked
}

async fn dispatch_plugin_trigger(
    state: Arc<AppState>,
    installation_id: uuid::Uuid,
    event: EmittedTrigger,
    semaphore: Arc<Semaphore>,
) {
    let installation_id_str = installation_id.to_string();
    let subscribed = match state
        .dependencies
        .document_repository
        .list_plugin_triggered_automations(
            &installation_id_str,
            &event.trigger,
            &event.inputs_json,
            MAX_TRIGGERED_AUTOMATIONS,
        )
        .await
    {
        Ok(list) => list,
        Err(error) => {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                installation_id = %installation_id,
                trigger = %event.trigger,
                "Failed to list plugin-triggered automations"
            );
            return;
        }
    };
    if subscribed.is_empty() {
        return;
    }
    if i64::try_from(subscribed.len()).unwrap_or(i64::MAX) >= MAX_TRIGGERED_AUTOMATIONS {
        tracing::warn!(
            installation_id = %installation_id,
            trigger = %event.trigger,
            limit = MAX_TRIGGERED_AUTOMATIONS,
            "Plugin trigger dispatch hit MAX_TRIGGERED_AUTOMATIONS limit; remaining subscribed automations may be truncated"
        );
    }
    let now = Utc::now();
    let catalog = tick_catalog(&state).await;
    let directory = load_automation_directory(&state).await.map(Arc::new);
    let tick_cache = Arc::new(TickCache::new(&state).await);
    let payload = Arc::new(event.payload);
    let inputs_json = Arc::new(event.inputs_json);
    let trigger_name = Arc::new(event.trigger);
    let installation_id_arc = Arc::new(installation_id_str);
    let max_plugin_concurrent = usize::try_from(MAX_RUNS_PER_TICK).unwrap_or(64);
    stream::iter(subscribed)
        .for_each_concurrent(Some(max_plugin_concurrent), |item| {
            let state = Arc::clone(&state);
            let catalog = Arc::clone(&catalog);
            let directory = directory.clone();
            let tick_cache = Arc::clone(&tick_cache);
            let semaphore = Arc::clone(&semaphore);
            let installation_id_arc = Arc::clone(&installation_id_arc);
            let trigger_name = Arc::clone(&trigger_name);
            let inputs_json = Arc::clone(&inputs_json);
            let payload = Arc::clone(&payload);
            let span = tracing::debug_span!(
                "automations.plugin_trigger_run",
                document_id = %item.document_id,
                automation = %item.automation_id,
                installation_id = %installation_id_arc,
                trigger = %trigger_name,
            );
            async move {
                if let Some((_, true)) = run_and_record(
                    &state,
                    item,
                    RunTrigger::Plugin {
                        installation_id: installation_id_arc.as_str(),
                        trigger: trigger_name.as_str(),
                        inputs_json: inputs_json.as_str(),
                        payload: payload.as_ref(),
                    },
                    now,
                    catalog.as_ref(),
                    directory.as_deref(),
                    Some(tick_cache.as_ref()),
                    Some(semaphore.as_ref()),
                )
                .await
                {
                    tracing::warn!("A plugin-triggered automation run failed");
                }
            }
            .instrument(span)
        })
        .await;
}

struct ChannelTriggerDispatcher {
    tx: mpsc::Sender<(uuid::Uuid, EmittedTrigger)>,
    document_repository: Arc<dyn crate::ports::repository::DocumentRepository>,
}

#[async_trait::async_trait]
impl TriggerDispatcher for ChannelTriggerDispatcher {
    async fn dispatch(&self, installation_id: uuid::Uuid, event: EmittedTrigger) {
        if self.tx.send((installation_id, event)).await.is_err() {
            tracing::debug!(
                "Dropped plugin trigger event because the automation scheduler stopped"
            );
        }
    }

    async fn subscriptions(
        &self,
        installation_id: uuid::Uuid,
    ) -> Vec<planrs_plugins::TriggerSubscription> {
        let installation_id_str = installation_id.to_string();
        match self
            .document_repository
            .list_plugin_trigger_subscriptions(&installation_id_str)
            .await
        {
            Ok(list) => list,
            Err(error) => {
                tracing::warn!(
                    error = &error as &dyn std::error::Error,
                    installation_id = %installation_id,
                    "Failed to list active plugin trigger subscriptions"
                );
                Vec::new()
            }
        }
    }
}
pub struct AutomationScheduler {
    background: Option<PluginBackgroundHandle>,
    stop: watch::Sender<bool>,
    task: tokio::task::JoinHandle<()>,
}

impl AutomationScheduler {
    pub async fn stop(self) {
        if let Some(background) = self.background {
            background.stop().await;
        }
        let _ = self.stop.send(true);
        if let Err(error) = self.task.await {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                "The automation scheduler ended abnormally"
            );
        }
    }
}
async fn run_scheduler_tick(
    state: &Arc<AppState>,
    semaphore: &Arc<Semaphore>,
    active_runs: &mut tokio::task::JoinSet<()>,
) -> bool {
    while active_runs.try_join_next().is_some() {}
    let now = Utc::now();
    let catalog = tick_catalog(state).await;
    let due = match state
        .dependencies
        .document_repository
        .claim_due_automations(now, MAX_RUNS_PER_TICK)
        .await
    {
        Ok(due) => due,
        Err(error) => {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                "Failed to claim due automations"
            );
            Vec::new()
        }
    };
    let due_triggers = match state
        .dependencies
        .document_repository
        .claim_due_triggers(now, MAX_RUNS_PER_TICK)
        .await
    {
        Ok(due) => due,
        Err(error) => {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                "Failed to claim due triggers"
            );
            Vec::new()
        }
    };
    let saturated = i64::try_from(due.len()).unwrap_or(i64::MAX) >= MAX_RUNS_PER_TICK
        || i64::try_from(due_triggers.len()).unwrap_or(i64::MAX) >= MAX_RUNS_PER_TICK;
    let directory = if due.is_empty() && due_triggers.is_empty() {
        None
    } else {
        load_automation_directory(state).await.map(Arc::new)
    };
    let tick_cache = if due.is_empty() && due_triggers.is_empty() {
        None
    } else {
        Some(Arc::new(TickCache::new(state).await))
    };
    for item in due {
        let state = Arc::clone(state);
        let catalog = Arc::clone(&catalog);
        let directory = directory.clone();
        let tick_cache = tick_cache.clone();
        let semaphore = Arc::clone(semaphore);
        let span = tracing::debug_span!(
            "automations.run",
            document_id = %item.document_id,
            automation = %item.automation_id,
        );
        active_runs.spawn(
            async move {
                if let Some((_, true)) = run_and_record(
                    &state,
                    item,
                    RunTrigger::Schedule,
                    now,
                    catalog.as_ref(),
                    directory.as_deref(),
                    tick_cache.as_deref(),
                    Some(semaphore.as_ref()),
                )
                .await
                {
                    tracing::warn!("A scheduled automation run failed");
                }
            }
            .instrument(span),
        );
    }
    for item in due_triggers {
        if should_dispatch_trigger_notification(&item) {
            let state = Arc::clone(state);
            let item_for_notify = item.clone();
            active_runs.spawn(async move {
                super::notifications::dispatch_trigger_notification(&state, &item_for_notify).await;
            });
        }
        let shared = Arc::new((
            item.owner_kind,
            item.owner_id,
            item.trigger_kind,
            item.slot_key,
            item.occurrence_key,
            item.dependencies,
        ));
        for due_auto in item.automations {
            let state = Arc::clone(state);
            let catalog = Arc::clone(&catalog);
            let directory = directory.clone();
            let tick_cache = tick_cache.clone();
            let semaphore = Arc::clone(semaphore);
            let meta = Arc::clone(&shared);
            let span = tracing::debug_span!(
                "automations.trigger_run",
                document_id = %due_auto.document_id,
                automation = %due_auto.automation_id,
                owner_id = %meta.1,
                trigger_kind = %meta.2,
            );
            active_runs.spawn(
                async move {
                    if let Some((_, true)) = run_and_record(
                        &state,
                        due_auto,
                        RunTrigger::BlockScheduled {
                            owner_kind: meta.0,
                            owner_id: &meta.1,
                            trigger_kind: &meta.2,
                            slot_key: &meta.3,
                            occurrence_key: meta.4.as_deref(),
                            dependencies: &meta.5,
                        },
                        now,
                        catalog.as_ref(),
                        directory.as_deref(),
                        tick_cache.as_deref(),
                        Some(semaphore.as_ref()),
                    )
                    .await
                    {
                        tracing::warn!("A trigger-driven automation run failed");
                    }
                }
                .instrument(span),
            );
        }
    }
    saturated
}

pub(super) fn spawn_scheduler(state: Arc<AppState>, tick: Duration) -> AutomationScheduler {
    let (trigger_tx, mut trigger_rx) =
        mpsc::channel::<(uuid::Uuid, EmittedTrigger)>(TRIGGER_QUEUE_CAPACITY);
    let background = state.dependencies.plugins.clone().map(|plugins| {
        PluginBackgroundSupervisor::spawn(
            plugins,
            Arc::new(ChannelTriggerDispatcher {
                tx: trigger_tx,
                document_repository: Arc::clone(&state.dependencies.document_repository),
            }),
            SupervisorConfig::default(),
        )
    });
    let (stop, mut stopped) = watch::channel(false);
    let task = tokio::spawn(async move {
        match state
            .dependencies
            .document_repository
            .reschedule_unreadable_automations(Utc::now())
            .await
        {
            Ok(0) => {}
            Ok(rescheduled) => {
                tracing::info!(
                    rescheduled,
                    "Scheduled automations an older version could not"
                );
            }
            Err(error) => tracing::error!(
                error = &error as &dyn std::error::Error,
                "Failed to read again the automations the server could not schedule"
            ),
        }
        let mut ticks = tokio::time::interval_at(tokio::time::Instant::now() + tick, tick);
        ticks.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        let semaphore = Arc::new(Semaphore::new(CONCURRENT_RUNS));
        let mut active_runs: tokio::task::JoinSet<()> = tokio::task::JoinSet::new();
        let mut trigger_channel_open = true;
        let max_queued_before_drain = usize::try_from(MAX_RUNS_PER_TICK).unwrap_or(64);
        let mut drain_immediately = false;
        let mut consecutive_drains: usize = 0;
        loop {
            if *stopped.borrow() {
                break;
            }
            tokio::select! {
                _ = stopped.changed() => {
                    break;
                }
                Some(_) = active_runs.join_next(), if active_runs.len() >= max_queued_before_drain => {
                    while active_runs.try_join_next().is_some() {}
                }
                received = trigger_rx.recv(), if trigger_channel_open && active_runs.len() < max_queued_before_drain => {
                    while active_runs.try_join_next().is_some() {}
                    match received {
                        Some((installation_id, event)) => {
                            let state = Arc::clone(&state);
                            let semaphore = Arc::clone(&semaphore);
                            active_runs.spawn(dispatch_plugin_trigger(
                                state,
                                installation_id,
                                event,
                                semaphore,
                            ));
                        }
                        None => {
                            trigger_channel_open = false;
                        }
                    }
                }
                () = tokio::task::yield_now(), if drain_immediately && active_runs.len() < max_queued_before_drain => {
                    consecutive_drains += 1;
                    let still_saturated =
                        run_scheduler_tick(&state, &semaphore, &mut active_runs).await;
                    if !still_saturated {
                        drain_immediately = false;
                        consecutive_drains = 0;
                        ticks.reset();
                    } else if consecutive_drains >= MAX_CONSECUTIVE_DRAINS {
                        tracing::warn!(
                            consecutive_drains,
                            "Automation scheduler remained saturated after consecutive drains; deferring to next tick"
                        );
                        drain_immediately = false;
                        consecutive_drains = 0;
                        ticks.reset();
                    }
                }
                _ = ticks.tick(), if !drain_immediately && active_runs.len() < max_queued_before_drain => {
                    consecutive_drains = 0;
                    drain_immediately =
                        run_scheduler_tick(&state, &semaphore, &mut active_runs).await;
                }
            }
        }
        while let Ok((installation_id, event)) = trigger_rx.try_recv() {
            let state = Arc::clone(&state);
            let semaphore = Arc::clone(&semaphore);
            active_runs.spawn(dispatch_plugin_trigger(
                state,
                installation_id,
                event,
                semaphore,
            ));
        }
        while active_runs.join_next().await.is_some() {}
    });
    AutomationScheduler {
        background,
        stop,
        task,
    }
}
pub(super) async fn document_automations_for_principal(
    state: &AppState,
    principal: &AccessPrincipal,
    id: DocumentId,
) -> Result<Vec<AutomationSchedule>, ServiceError> {
    let summary = match document_with_access(state, principal, id).await {
        Ok(Some((summary, access))) if access.can_read() => summary,
        Ok(_) => return Err(ServiceError::NotFound),
        Err(error) => return Err(service_backend(error)),
    };
    let mut automations = state
        .dependencies
        .document_repository
        .list_document_automations(id)
        .await
        .map_err(service_backend)?;
    if summary.deleted_at.is_some() {
        for schedule in &mut automations {
            schedule.next_run_at = None;
        }
        return Ok(automations);
    }
    let mut readable_sources: HashMap<DocumentId, bool> = HashMap::from([(id, true)]);
    for schedule in &mut automations {
        for candidate in &schedule.scheduled_triggers {
            let mut allowed = true;
            for &src_id in &candidate.source_document_ids {
                let ok = if let Some(&cached) = readable_sources.get(&src_id) {
                    cached
                } else {
                    let can_read = matches!(
                        document_access_by_id(state, principal, src_id).await,
                        Ok(Some(access)) if access.can_read()
                    );
                    readable_sources.insert(src_id, can_read);
                    can_read
                };
                if !ok {
                    allowed = false;
                    break;
                }
            }
            if allowed {
                schedule.next_run_at = Some(
                    schedule
                        .next_run_at
                        .map_or(candidate.fire_at, |cur| cur.min(candidate.fire_at)),
                );
            }
        }
    }
    Ok(automations)
}

#[cfg(test)]
mod coordinator_tests {
    use super::*;

    #[test]
    fn idle_lanes_are_evicted_when_all_leases_drop() {
        let coordinator = AutomationRunCoordinator::default();
        let doc = DocumentId::new();
        assert_eq!(coordinator.lane_count(), 0);
        let first = coordinator.acquire_lane(doc, "a1");
        let second = coordinator.acquire_lane(doc, "a1");
        let external_arc_ref = Arc::clone(&first.lane);
        assert!(Arc::ptr_eq(&first.lane, &second.lane));
        assert_eq!(coordinator.lane_count(), 1);
        drop(first);
        assert_eq!(coordinator.lane_count(), 1);
        drop(second);
        assert_eq!(coordinator.lane_count(), 0);
        drop(external_arc_ref);
    }
}
