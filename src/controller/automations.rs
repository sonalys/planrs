use super::access::{AccessPrincipal, document_access_by_id, document_writers};
use super::error::{INTERNAL_ERROR_MESSAGE, ServiceError, client_message, service_backend};
use super::router::AppState;
use super::ws_session::{Persisted, publish_outcome};
use crate::{
    crdt::{AutomationResult, AutomationRun},
    ports::repository::{
        AutomationSchedule, DocumentId, DueAutomation, RepositoryError, RepositoryResult,
        ScheduledRun, SubjectId,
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
    TraceStatus, TraceStep, TraceStepKind, TraceStepStatus, TraceTriggerKind,
    plugins::{
        MAX_PLUGIN_CALLS, PluginAnswers, PluginCall, PluginCatalog, PluginFunctionKind,
        catalog as global_catalog,
    },
};
use planrs_plugins::EmittedTrigger;
use serde_json::Value;
use std::{
    collections::HashMap,
    panic::AssertUnwindSafe,
    sync::{
        Arc, Mutex as StdMutex,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};
use tokio::sync::{Mutex as AsyncMutex, Semaphore, mpsc, watch};
use tracing::Instrument;
pub(super) const MAX_RUNS_PER_TICK: i64 = 64;
pub(super) const MAX_TRIGGERED_AUTOMATIONS: i64 = 256;
const TRIGGER_QUEUE_CAPACITY: usize = 256;
pub(super) const STOPPED_UNEXPECTEDLY: &str = "The automation stopped unexpectedly";
pub(super) const CONCURRENT_RUNS: usize = 8;
pub(super) const PLUGINS_OFF: &str = "plugins are turned off on this server";
pub(super) const PAGE_CHANGED: &str = "the page changed while a command was being made";
pub(super) const ABORTED_BY_NEWER_RUN: &str = "Aborted by a newer run";

#[derive(Default)]
struct AutomationLane {
    serial: AsyncMutex<()>,
    abortable: StdMutex<Option<(u64, watch::Sender<bool>)>>,
    next_generation: AtomicU64,
}
#[derive(Default)]
pub(super) struct AutomationRunCoordinator {
    lanes: StdMutex<HashMap<(DocumentId, String), Arc<AutomationLane>>>,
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
    fn lane(&self, document_id: DocumentId, automation_id: &str) -> Arc<AutomationLane> {
        let mut lanes = self
            .lanes
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        lanes
            .entry((document_id, automation_id.to_owned()))
            .or_insert_with(|| Arc::new(AutomationLane::default()))
            .clone()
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
enum AuthorAccess {
    Writes(AccessPrincipal),
    Refused(&'static str),
    DocumentGone,
}
async fn author_access(
    state: &AppState,
    due: &DueAutomation,
    deadline_source: Option<DocumentId>,
) -> RepositoryResult<AuthorAccess> {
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
    let principal = AccessPrincipal::authenticated(SubjectId::user(author.id), author.groups);
    match document_access_by_id(state, &principal, due.document_id).await? {
        None => return Ok(AuthorAccess::DocumentGone),
        Some(access) if access.can_write() => {}
        Some(_) => {
            return Ok(AuthorAccess::Refused(
                "The member who saved this automation can no longer edit the document",
            ));
        }
    }
    if let Some(src_doc_id) = deadline_source
        && src_doc_id != due.document_id
    {
        match document_access_by_id(state, &principal, src_doc_id).await? {
            None => return Ok(AuthorAccess::DocumentGone),
            Some(access) if access.can_read() => {}
            Some(_) => {
                return Ok(AuthorAccess::Refused(
                    "The member who saved this automation can no longer read the document referenced by the poll deadline",
                ));
            }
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
    PollDeadline {
        block_id: &'a str,
        deadline_at: DateTime<Utc>,
        source_document_id: Option<DocumentId>,
        source_property: Option<&'a str>,
    },
    RecurringDue {
        trigger_block_id: &'a str,
        task_id: &'a str,
        due_at: DateTime<Utc>,
    },
}

impl RunTrigger<'_> {
    const fn trace_kind(self) -> TraceTriggerKind {
        match self {
            Self::Schedule => TraceTriggerKind::Schedule,
            Self::Plugin { .. } => TraceTriggerKind::Plugin,
            Self::PollDeadline { .. } => TraceTriggerKind::PollDeadline,
            Self::RecurringDue { .. } => TraceTriggerKind::RecurringDue,
        }
    }

    const fn deadline_source(self) -> Option<DocumentId> {
        match self {
            Self::PollDeadline {
                source_document_id, ..
            } => source_document_id,
            Self::Schedule | Self::Plugin { .. } | Self::RecurringDue { .. } => None,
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
    let mut map = serde_json::Map::with_capacity(call.args.len());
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
        &authorized,
    )
    .await
}

async fn run_one_cancellable(
    state: &AppState,
    due: &DueAutomation,
    trigger: RunTrigger<'_>,
    now: DateTime<Utc>,
    catalog: &PluginCatalog,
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
    let access = tokio::select! {
        biased;
        () = wait_cancelled(&mut cancel) => {
            return Some((failed(ABORTED_BY_NEWER_RUN.to_owned()), false));
        }
        res = author_access(state, due, trigger.deadline_source()) => res,
    };
    let author_principal = match access {
        Ok(AuthorAccess::Writes(principal)) => {
            authorized.store(true, Ordering::Relaxed);
            principal
        }
        Ok(AuthorAccess::DocumentGone) => return None,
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
    let recurring_writers: Option<Vec<String>> =
        if matches!(trigger, RunTrigger::RecurringDue { .. }) {
            match document_writers(state, &author_principal, due.document_id).await {
                Ok(Some(writers)) => Some(writers.into_iter().map(|id| id.to_string()).collect()),
                Ok(None) => return None,
                Err(error) => {
                    tracing::error!(
                        error = &error as &dyn std::error::Error,
                        document_id = %due.document_id,
                        automation = %due.automation_id,
                        "Failed to resolve writers for recurring task automation"
                    );
                    return Some((failed(INTERNAL_ERROR_MESSAGE.to_string()), false));
                }
            }
        } else {
            None
        };
    let resolved_deadline_iso = match trigger {
        RunTrigger::PollDeadline {
            deadline_at,
            source_document_id: Some(src_id),
            source_property: Some(prop),
            ..
        } => {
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
                        "Failed to verify live poll deadline source property"
                    );
                    return Some((failed(INTERNAL_ERROR_MESSAGE.to_string()), false));
                }
            };
            let live_ms = summary.properties.as_object().and_then(|props| {
                planrs_automation::resolve_poll_deadline_from_properties(props, prop)
            })?;
            if live_ms > now.timestamp_millis() {
                return None;
            }
            planrs_automation::format_poll_deadline_utc(live_ms)
                .or_else(|| {
                    planrs_automation::format_poll_deadline_utc(deadline_at.timestamp_millis())
                })
                .unwrap_or_default()
        }
        RunTrigger::PollDeadline { deadline_at, .. } => {
            planrs_automation::format_poll_deadline_utc(deadline_at.timestamp_millis())
                .unwrap_or_default()
        }
        RunTrigger::Schedule | RunTrigger::Plugin { .. } | RunTrigger::RecurringDue { .. } => {
            String::new()
        }
    };
    let mut answers = PluginAnswers::new();
    if let Ok(users) = state.dependencies.user_repository.list_users().await {
        answers.set_user_names(
            users
                .into_iter()
                .map(|user| (user.id.to_string(), user.username))
                .collect(),
        );
    }
    let mut commands: Vec<(Part, PluginCall)> = Vec::new();
    for _ in 0..=MAX_PLUGIN_CALLS {
        if is_cancelled(cancel.as_ref()) {
            return Some((failed(ABORTED_BY_NEWER_RUN.to_owned()), false));
        }
        let ran = tokio::select! {
            biased;
            () = wait_cancelled(&mut cancel) => {
                return Some((failed(ABORTED_BY_NEWER_RUN.to_owned()), false));
            }
            res = async {
                let plugin_answers = Answers {
                    catalog,
                    answers: &answers,
                };
                match trigger {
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
                            .run_plugin_triggered_automation_with(
                                due.document_id,
                                &due.automation_id,
                                crate::ports::repository::PluginTriggerInvocation {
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
                    RunTrigger::PollDeadline {
                        block_id,
                        source_document_id,
                        source_property,
                        ..
                    } => {
                        let expected_source = source_document_id.zip(source_property);
                        state
                            .dependencies
                            .document_repository
                            .run_poll_deadline_automation_with(
                                due.document_id,
                                &due.automation_id,
                                block_id,
                                &resolved_deadline_iso,
                                expected_source,
                                due.author_id,
                                now,
                                plugin_answers,
                            )
                            .await
                    }
                    RunTrigger::RecurringDue {
                        trigger_block_id,
                        task_id,
                        due_at,
                    } => {
                        state
                            .dependencies
                            .document_repository
                            .run_recurring_due_automation_with(
                                due.document_id,
                                &due.automation_id,
                                trigger_block_id,
                                task_id,
                                due_at,
                                recurring_writers.as_deref(),
                                due.author_id,
                                now,
                                plugin_answers,
                            )
                            .await
                    }
                }
            } => res,
        };
        let ScheduledRun { outcome, run } = match ran {
            Ok(Some(ran)) => ran,
            Ok(None) => return None,
            Err(error) => return Some((failed(client_message(error)), false)),
        };
        let AutomationResult::NeedsCall { call, part } = run.result else {
            let stored = matches!(
                publish_outcome(state, due.document_id, outcome),
                Persisted::Stored(_)
            );
            return Some((run, stored));
        };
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
async fn run_and_record(
    state: &AppState,
    due: DueAutomation,
    trigger: RunTrigger<'_>,
    now: DateTime<Utc>,
    catalog: &PluginCatalog,
) -> Option<(bool, bool)> {
    let lane = state
        .automation_runs
        .lane(due.document_id, &due.automation_id);
    let _serial_guard = match due.concurrency {
        ConcurrencyPolicy::Single => Some(lane.serial.lock().await),
        ConcurrencyPolicy::Parallel | ConcurrencyPolicy::AbortPrevious => None,
    };
    let (cancel, _abort_guard) = match due.concurrency {
        ConcurrencyPolicy::AbortPrevious => {
            let (rx, guard) = AutomationRunCoordinator::begin_abortable(&lane);
            (Some(rx), Some(guard))
        }
        ConcurrencyPolicy::Single | ConcurrencyPolicy::Parallel => (None, None),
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
    let failed = matches!(run.result, AutomationResult::Failed { .. });
    let result = match serde_json::to_value(&run) {
        Ok(result) => result,
        Err(error) => {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                "Failed to encode an automation run"
            );
            return Some((stored, failed));
        }
    };
    if let Err(error) = state
        .dependencies
        .document_repository
        .record_automation_run(due.document_id, &due.automation_id, now, &result)
        .await
    {
        tracing::error!(
            error = &error as &dyn std::error::Error,
            document_id = %due.document_id,
            automation = %due.automation_id,
            "Failed to record an automation run"
        );
    }
    Some((stored, failed))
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
    let due_deadlines = match repository
        .claim_due_poll_deadlines(now, MAX_RUNS_PER_TICK)
        .await
    {
        Ok(due) => due,
        Err(error) => {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                "Failed to claim due poll deadlines"
            );
            Vec::new()
        }
    };
    let due_recurring = match repository
        .claim_due_recurring_tasks(now, MAX_RUNS_PER_TICK)
        .await
    {
        Ok(due) => due,
        Err(error) => {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                "Failed to claim due recurring tasks"
            );
            Vec::new()
        }
    };
    let mut ticked = Ticked {
        claimed: due.len() + due_deadlines.len() + due_recurring.len(),
        ..Ticked::default()
    };
    let catalog = catalog.as_ref();
    let mut runs = stream::iter(due)
        .map(|due| run_and_record(state, due, RunTrigger::Schedule, now, catalog))
        .buffer_unordered(CONCURRENT_RUNS);
    while let Some(ran) = runs.next().await {
        if let Some((stored, failed)) = ran {
            ticked.stored += usize::from(stored);
            ticked.failed += usize::from(failed);
        }
    }
    let mut dl_runs = stream::iter(due_deadlines)
        .map(|item| async move {
            let block_id = item.block_id;
            let deadline_at = item.deadline_at;
            let source_document_id = item.source_document_id;
            let source_property = item.source_property;
            run_and_record(
                state,
                item.due,
                RunTrigger::PollDeadline {
                    block_id: &block_id,
                    deadline_at,
                    source_document_id,
                    source_property: source_property.as_deref(),
                },
                now,
                catalog,
            )
            .await
        })
        .buffer_unordered(CONCURRENT_RUNS);
    while let Some(ran) = dl_runs.next().await {
        if let Some((stored, failed)) = ran {
            ticked.stored += usize::from(stored);
            ticked.failed += usize::from(failed);
        }
    }
    let mut rd_runs = stream::iter(due_recurring)
        .map(|item| async move {
            let trigger_block_id = item.trigger_block_id;
            let task_id = item.task_id;
            let due_at = item.due_at;
            run_and_record(
                state,
                item.due,
                RunTrigger::RecurringDue {
                    trigger_block_id: &trigger_block_id,
                    task_id: &task_id,
                    due_at,
                },
                now,
                catalog,
            )
            .await
        })
        .buffer_unordered(CONCURRENT_RUNS);
    while let Some(ran) = rd_runs.next().await {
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
    let catalog = tick_catalog(state).await;
    let catalog = catalog.as_ref();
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
    let now = Utc::now();
    let catalog = tick_catalog(&state).await;
    let payload = Arc::new(event.payload);
    let inputs_json = Arc::new(event.inputs_json);
    let trigger_name = Arc::new(event.trigger);
    let installation_id_arc = Arc::new(installation_id_str);
    stream::iter(subscribed)
        .for_each_concurrent(CONCURRENT_RUNS, |item| {
            let state = Arc::clone(&state);
            let catalog = Arc::clone(&catalog);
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
                let Ok(_permit) = semaphore.acquire_owned().await else {
                    return;
                };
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
        loop {
            tokio::select! {
                _ = ticks.tick() => {
                    while active_runs.try_join_next().is_some() {}
                    let now = Utc::now();
                    let catalog = tick_catalog(&state).await;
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
                    for item in due {
                        let state = Arc::clone(&state);
                        let catalog = Arc::clone(&catalog);
                        let semaphore = Arc::clone(&semaphore);
                        let span = tracing::debug_span!(
                            "automations.run",
                            document_id = %item.document_id,
                            automation = %item.automation_id,
                        );
                        active_runs.spawn(
                            async move {
                                let Ok(_permit) = semaphore.acquire_owned().await else {
                                    return;
                                };
                                if let Some((_, true)) = run_and_record(
                                    &state,
                                    item,
                                    RunTrigger::Schedule,
                                    now,
                                    catalog.as_ref(),
                                )
                                .await
                                {
                                    tracing::warn!("A scheduled automation run failed");
                                }
                            }
                            .instrument(span),
                        );
                    }
                    let due_deadlines = match state
                        .dependencies
                        .document_repository
                        .claim_due_poll_deadlines(now, MAX_RUNS_PER_TICK)
                        .await
                    {
                        Ok(due) => due,
                        Err(error) => {
                            tracing::error!(
                                error = &error as &dyn std::error::Error,
                                "Failed to claim due poll deadlines"
                            );
                            Vec::new()
                        }
                    };
                    for item in due_deadlines {
                        let state = Arc::clone(&state);
                        let catalog = Arc::clone(&catalog);
                        let semaphore = Arc::clone(&semaphore);
                        let span = tracing::debug_span!(
                            "automations.poll_deadline_run",
                            document_id = %item.due.document_id,
                            automation = %item.due.automation_id,
                            block_id = %item.block_id,
                        );
                        active_runs.spawn(
                            async move {
                                let Ok(_permit) = semaphore.acquire_owned().await else {
                                    return;
                                };
                                let block_id = item.block_id;
                                let deadline_at = item.deadline_at;
                                let source_document_id = item.source_document_id;
                                let source_property = item.source_property;
                                if let Some((_, true)) = run_and_record(
                                    &state,
                                    item.due,
                                    RunTrigger::PollDeadline {
                                        block_id: &block_id,
                                        deadline_at,
                                        source_document_id,
                                        source_property: source_property.as_deref(),
                                    },
                                    now,
                                    catalog.as_ref(),
                                )
                                .await
                                {
                                    tracing::warn!("A poll-deadline automation run failed");
                                }
                            }
                            .instrument(span),
                        );
                    }
                    let due_recurring = match state
                        .dependencies
                        .document_repository
                        .claim_due_recurring_tasks(now, MAX_RUNS_PER_TICK)
                        .await
                    {
                        Ok(due) => due,
                        Err(error) => {
                            tracing::error!(
                                error = &error as &dyn std::error::Error,
                                "Failed to claim due recurring tasks"
                            );
                            Vec::new()
                        }
                    };
                    for item in due_recurring {
                        let state = Arc::clone(&state);
                        let catalog = Arc::clone(&catalog);
                        let semaphore = Arc::clone(&semaphore);
                        let span = tracing::debug_span!(
                            "automations.recurring_due_run",
                            document_id = %item.due.document_id,
                            automation = %item.due.automation_id,
                            trigger_block_id = %item.trigger_block_id,
                            task_id = %item.task_id,
                        );
                        active_runs.spawn(
                            async move {
                                let Ok(_permit) = semaphore.acquire_owned().await else {
                                    return;
                                };
                                let trigger_block_id = item.trigger_block_id;
                                let task_id = item.task_id;
                                let due_at = item.due_at;
                                if let Some((_, true)) = run_and_record(
                                    &state,
                                    item.due,
                                    RunTrigger::RecurringDue {
                                        trigger_block_id: &trigger_block_id,
                                        task_id: &task_id,
                                        due_at,
                                    },
                                    now,
                                    catalog.as_ref(),
                                )
                                .await
                                {
                                    tracing::warn!("A recurring-due automation run failed");
                                }
                            }
                            .instrument(span),
                        );
                    }
                }
                received = trigger_rx.recv(), if trigger_channel_open => {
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
                _ = stopped.changed() => {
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
                    return;
                }
            }
        }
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
    match document_access_by_id(state, principal, id).await {
        Ok(Some(access)) if access.can_read() => {}
        Ok(_) => return Err(ServiceError::NotFound),
        Err(error) => return Err(service_backend(error)),
    }
    let mut automations = state
        .dependencies
        .document_repository
        .list_document_automations(id)
        .await
        .map_err(service_backend)?;
    let mut readable_sources: HashMap<DocumentId, bool> = HashMap::from([(id, true)]);
    for schedule in &mut automations {
        for candidate in &schedule.poll_deadlines {
            let allowed = match candidate.source_document_id {
                None => true,
                Some(src_id) => {
                    if let Some(&cached) = readable_sources.get(&src_id) {
                        cached
                    } else {
                        let ok = matches!(
                            document_access_by_id(state, principal, src_id).await,
                            Ok(Some(access)) if access.can_read()
                        );
                        readable_sources.insert(src_id, ok);
                        ok
                    }
                }
            };
            if allowed {
                schedule.next_run_at = Some(
                    schedule
                        .next_run_at
                        .map_or(candidate.deadline_at, |cur| cur.min(candidate.deadline_at)),
                );
            }
        }
        for &due_at in &schedule.recurring_dues {
            schedule.next_run_at = Some(schedule.next_run_at.map_or(due_at, |cur| cur.min(due_at)));
        }
    }
    Ok(automations)
}
