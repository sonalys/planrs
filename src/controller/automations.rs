//! The server's runs of scheduled document automations, and what it tells
//! of them (`FR-AUTO-020`–`FR-AUTO-025`, `NFR-AUTO-001`, DR-0062).
//!
//! A device runs the automations a change it makes triggers; the server runs
//! only schedules. Each tick claims what is due, runs each with the access
//! of the member who last saved it, relays what a run stored to the pages
//! open on the document as a command's change is relayed, and records what
//! the run came to.
//!
//! A run that reaches a plugin call it has no answer for writes nothing and
//! says which call (DR-0073): the server makes the call with the document
//! released, adds the answer, and runs it again, until a run needs no call
//! it lacks (`FR-AUTO-135`, `FR-AUTO-136`).

use super::access::{AccessPrincipal, document_access_by_id};
use super::blobs::service_error;
use super::error::{INTERNAL_ERROR_MESSAGE, client_message, service_backend};
use super::router::AppState;
use super::session::AuthenticatedUser;
use super::ws_session::{Persisted, publish_outcome};
use crate::{
    crdt::{AutomationResult, AutomationRun},
    ports::repository::{
        DocumentId, DueAutomation, RepositoryError, RepositoryResult, ScheduledRun, SubjectId,
    },
    services::plugins::{
        CallContext, PluginBackgroundHandle, PluginBackgroundSupervisor, SupervisorConfig,
        TriggerDispatcher,
    },
};
use axum::{
    Json,
    extract::{Extension, Path, State},
    http::StatusCode,
    response::{IntoResponse, Response},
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

/// How many due automations one tick claims at most (`NFR-AUTO-001`); the
/// rest wait for the next tick.
pub(super) const MAX_RUNS_PER_TICK: i64 = 64;

/// How many subscribed automations one emitted plugin trigger dispatches at
/// most (`FR-AUTO-277`).
pub(super) const MAX_TRIGGERED_AUTOMATIONS: i64 = 256;

/// Bounded buffer between plugin background trigger emissions and automation
/// dispatch (`FR-AUTO-277`).
const TRIGGER_QUEUE_CAPACITY: usize = 256;

/// What a run that panicked is recorded as.
pub(super) const STOPPED_UNEXPECTEDLY: &str = "The automation stopped unexpectedly";

/// How many claimed automations a tick runs at once: plugin calls may take
/// seconds, and one slow run should not hold the others (`NFR-AUTO-001`).
pub(super) const CONCURRENT_RUNS: usize = 8;

/// Why a run that stopped at a plugin call fails while this server has
/// plugins turned off (DR-0073).
pub(super) const PLUGINS_OFF: &str = "plugins are turned off on this server";

/// Why a run fails whose Call action reached another command than the one
/// it already made: the page changed in between, and a command is made at
/// most once a run (`FR-AUTO-136`).
pub(super) const PAGE_CHANGED: &str = "the page changed while a command was being made";

/// Why an in-flight run stopped when a newer execution superseded it under
/// `ConcurrencyPolicy::AbortPrevious` (`FR-AUTO-274`).
pub(super) const ABORTED_BY_NEWER_RUN: &str = "Aborted by a newer run";

#[derive(Default)]
struct AutomationLane {
    /// Strictly fair FIFO mutex for `ConcurrencyPolicy::Single`.
    serial: AsyncMutex<()>,
    /// Active cancellation token for `ConcurrencyPolicy::AbortPrevious`.
    abortable: StdMutex<Option<(u64, watch::Sender<bool>)>>,
    next_generation: AtomicU64,
}

/// Coordinates per-automation execution concurrency (`single` FIFO queue,
/// `parallel`, and `abort_previous`) across overlapping ticks (`FR-AUTO-274`).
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

/// What one tick did.
#[cfg(test)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) struct Ticked {
    /// Due automations claimed.
    pub(super) claimed: usize,
    /// Runs that stored an update.
    pub(super) stored: usize,
    /// Runs recorded as failed.
    pub(super) failed: usize,
}

/// Whether the author of an automation may run it now.
enum AuthorAccess {
    Writes,
    /// They may not; the reason is recorded as the run's failure
    /// (`FR-AUTO-022`).
    Refused(&'static str),
    /// The document no longer exists.
    DocumentGone,
}

/// The author's access to the document (and, for cross-page `#Poll.deadline`,
/// read access to the referenced deadline document), decided as for any write
/// of theirs: a live account, with their groups, and grants (`FR-AUTO-020`,
/// `FR-AUTO-022`, `FR-AUTO-307`).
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
    Ok(AuthorAccess::Writes)
}

/// Which server-side trigger initiated an automation execution.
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
}

impl RunTrigger<'_> {
    const fn trace_kind(self) -> TraceTriggerKind {
        match self {
            Self::Schedule => TraceTriggerKind::Schedule,
            Self::Plugin { .. } => TraceTriggerKind::Plugin,
            Self::PollDeadline { .. } => TraceTriggerKind::PollDeadline,
        }
    }

    const fn deadline_source(self) -> Option<DocumentId> {
        match self {
            Self::PollDeadline {
                source_document_id, ..
            } => source_document_id,
            Self::Schedule | Self::Plugin { .. } => None,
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

/// Persists a failed execution trace into `map:automation-traces` for an
/// authorized server run that failed outside `run_*_automation_with`
/// (`DR-0096`, `FR-AUTO-287`) and relays the delta to live subscribers.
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

/// Runs one claimed automation with its author's access, making the
/// plugin calls it reaches by `catalog`, and relays what it stored. `None`
/// when its document no longer exists: there is nothing to record.
/// Otherwise the run, and whether it stored an update.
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
    match access {
        Ok(AuthorAccess::Writes) => {
            authorized.store(true, Ordering::Relaxed);
        }
        Ok(AuthorAccess::DocumentGone) => return None,
        // FR-AUTO-022, FR-AUTO-287, FR-AUTO-307: nothing is written; the next due time tries again.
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
    }
    // FR-AUTO-306, FR-AUTO-307: for linked poll deadlines, re-read the live
    // source document property right before execution so concurrent edits or
    // trashes cannot fire a stale deadline.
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
        RunTrigger::Schedule | RunTrigger::Plugin { .. } => String::new(),
    };
    let mut answers = PluginAnswers::new();
    // The command each Call action made, so none is made twice
    // (FR-AUTO-136).
    let mut commands: Vec<(Part, PluginCall)> = Vec::new();
    // Each round but the last makes one call; a run makes at most
    // MAX_PLUGIN_CALLS, so this many rounds end every run that ends.
    for _ in 0..=MAX_PLUGIN_CALLS {
        if is_cancelled(cancel.as_ref()) {
            return Some((failed(ABORTED_BY_NEWER_RUN.to_owned()), false));
        }
        // The document is held only inside this call (FR-AUTO-135).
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
                }
            } => res,
        };
        let ScheduledRun { outcome, run } = match ran {
            Ok(Some(ran)) => ran,
            Ok(None) => return None,
            Err(error) => return Some((failed(client_message(error)), false)),
        };
        let AutomationResult::NeedsCall { call, part } = run.result else {
            // Relayed as a command's change is (`FR-AUTO-020`, `FR-AUTO-287`).
            let stored = matches!(
                publish_outcome(state, due.document_id, outcome),
                Persisted::Stored(_)
            );
            return Some((run, stored));
        };
        // The run wrote nothing; the call is made with the document free.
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
        // A failure is the run's, named by the run (`FR-AUTO-137`).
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

/// The catalog a tick's runs call plugins by: the one the store holds now,
/// so an installation another server changed counts from this tick on
/// (`FR-PLUGIN-024`); the one set last when plugins are off or the store
/// cannot be read.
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

/// Runs `due` honoring its `concurrency` policy (`FR-AUTO-274`) and records
/// what it came to: whether it stored an update and whether it failed, or
/// `None` when there was nothing to record.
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
    // A run that panics is recorded as failed, and the tick goes on with
    // the others it claimed (`NFR-AUTO-001`): they were moved on already,
    // so dropping them would skip them a whole interval.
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
        // FR-AUTO-287: authorized runs that panic record a failed trace in
        // the CRDT; unauthorized or superseded runs write nothing.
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

/// One tick of the scheduler (`NFR-AUTO-001`): claims at most
/// [`MAX_RUNS_PER_TICK`] automations due at `now`, runs them, at most
/// [`CONCURRENT_RUNS`] at a time, and records what each came to
/// (`FR-AUTO-020`–`FR-AUTO-024`).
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
    let mut ticked = Ticked {
        claimed: due.len() + due_deadlines.len(),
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
    ticked
}

/// Dispatches an emitted plugin trigger (`<installation_id>.<trigger>`) to
/// every live document automation subscribed to `(installation_id, trigger,
/// inputs_json)` (`FR-AUTO-277`, `FR-AUTO-280`, `DR-0095`).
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

/// The scheduler and plugin background supervisor of a running server
/// (`NFR-AUTO-001`, `FR-PLUGIN-094`, `NFR-PLUGIN-003`).
pub struct AutomationScheduler {
    background: Option<PluginBackgroundHandle>,
    stop: watch::Sender<bool>,
    task: tokio::task::JoinHandle<()>,
}

impl AutomationScheduler {
    /// Stops all supervised plugin background activities (releasing database
    /// leases first), stops starting new scheduled ticks, and waits for
    /// in-flight runs to finish before cached documents are written back.
    pub async fn stop(self) {
        if let Some(background) = self.background {
            background.stop().await;
        }
        // Sending fails only once the loop has ended.
        let _ = self.stop.send(true);
        if let Err(error) = self.task.await {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                "The automation scheduler ended abnormally"
            );
        }
    }
}

/// Runs scheduled automation ticks every `tick` and dispatches emitted plugin
/// triggers from supervised background plugins until
/// [`AutomationScheduler::stop`] (`NFR-AUTO-001`, `FR-PLUGIN-094`,
/// `FR-AUTO-277`).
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
        // FR-AUTO-069: what an older version could not read, this one may.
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
                // Asked to stop, or the handle is gone: drain queued triggers and in-flight runs cleanly.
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

/// `GET /api/documents/{id}/automations`: the scheduled automations the
/// server runs for the document, with how their last run went, for whoever
/// may read it (`FR-AUTO-025`). A document they cannot read looks missing.
#[tracing::instrument(name = "http.list_automations", skip_all)]
pub(super) async fn list_automations(
    State(state): State<Arc<AppState>>,
    user: Option<Extension<AuthenticatedUser>>,
    Path(id): Path<String>,
) -> Response {
    let Ok(id) = DocumentId::parse(&id) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let principal = AccessPrincipal::from_extension(user.as_ref());
    match document_access_by_id(&state, &principal, id).await {
        Ok(Some(access)) if access.can_read() => {}
        Ok(_) => return StatusCode::NOT_FOUND.into_response(),
        Err(error) => return service_error(service_backend(error)),
    }
    let mut automations = match state
        .dependencies
        .document_repository
        .list_document_automations(id)
        .await
    {
        Ok(automations) => automations,
        Err(error) => return service_error(service_backend(error)),
    };
    // FR-AUTO-307: fold unfired poll deadlines into `next_run_at` only when
    // the requester can read the referenced deadline source document.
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
                            document_access_by_id(&state, &principal, src_id).await,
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
    }
    Json(automations).into_response()
}
