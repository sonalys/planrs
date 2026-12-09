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
    auth::Role,
    crdt::{AutomationResult, AutomationRun},
    ports::repository::{DocumentId, DueAutomation, RepositoryResult, ScheduledRun, SubjectId},
    services::plugins::CallContext,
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
    Answers, Part,
    plugins::{
        MAX_PLUGIN_CALLS, PluginAnswers, PluginCall, PluginCatalog, PluginFunctionKind,
        catalog as global_catalog,
    },
};
use std::{panic::AssertUnwindSafe, sync::Arc, time::Duration};
use tracing::Instrument;

/// How many due automations one tick claims at most (`NFR-AUTO-001`); the
/// rest wait for the next tick.
pub(super) const MAX_RUNS_PER_TICK: i64 = 64;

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

/// What one tick did.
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

/// The author's access to the document, decided as for any write of theirs:
/// a live account, with their role, and a grant to write the document
/// (`FR-AUTO-020`, `FR-AUTO-022`).
async fn author_access(state: &AppState, due: &DueAutomation) -> RepositoryResult<AuthorAccess> {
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
    let principal = AccessPrincipal {
        subject_id: SubjectId::user(author.id),
        role: Role::parse(&author.role),
        role_name: author.role,
    };
    Ok(
        match document_access_by_id(state, &principal, due.document_id).await? {
            None => AuthorAccess::DocumentGone,
            Some(access) if access.can_write() => AuthorAccess::Writes,
            Some(_) => AuthorAccess::Refused(
                "The member who saved this automation can no longer edit the document",
            ),
        },
    )
}

/// Runs one claimed automation with its author's access, making the
/// plugin calls it reaches by `catalog`, and relays what it stored. `None`
/// when its document no longer exists: there is nothing to record.
/// Otherwise the run, and whether it stored an update.
pub(super) async fn run_one(
    state: &AppState,
    due: &DueAutomation,
    now: DateTime<Utc>,
    catalog: &PluginCatalog,
) -> Option<(AutomationRun, bool)> {
    let failed = |message: String| AutomationRun {
        automation: due.automation_id.clone(),
        name: due.name.clone(),
        result: AutomationResult::Failed { message },
    };
    match author_access(state, due).await {
        Ok(AuthorAccess::Writes) => {}
        Ok(AuthorAccess::DocumentGone) => return None,
        // FR-AUTO-022: nothing is written; the next due time tries again.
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
    let mut answers = PluginAnswers::new();
    // The command each Call action made, so none is made twice
    // (FR-AUTO-136).
    let mut commands: Vec<(Part, PluginCall)> = Vec::new();
    // Each round but the last makes one call; a run makes at most
    // MAX_PLUGIN_CALLS, so this many rounds end every run that ends.
    for _ in 0..=MAX_PLUGIN_CALLS {
        // The document is held only inside this call (FR-AUTO-135).
        let ran = state
            .dependencies
            .document_repository
            .run_scheduled_automation_with(
                due.document_id,
                &due.automation_id,
                due.author_id,
                now,
                Answers {
                    catalog,
                    answers: &answers,
                },
            )
            .await;
        let ScheduledRun { outcome, run } = match ran {
            Ok(Some(ran)) => ran,
            Ok(None) => return None,
            Err(error) => return Some((failed(client_message(error)), false)),
        };
        let AutomationResult::NeedsCall { call, part } = run.result else {
            // Relayed as a command's change is (`FR-AUTO-020`).
            let stored = matches!(
                publish_outcome(state, due.document_id, outcome),
                Persisted::Stored(_)
            );
            return Some((run, stored));
        };
        // The run wrote nothing; the call is made with the document free.
        let named = call.name();
        let Some(plugins) = &state.dependencies.plugins else {
            return Some((failed(format!("{named}: {PLUGINS_OFF}")), false));
        };
        let command = catalog
            .function(&call.alias, &call.function)
            .is_some_and(|function| function.kind == PluginFunctionKind::Command);
        if command {
            if commands
                .iter()
                .any(|(made, made_call)| *made == part && *made_call != call)
            {
                return Some((failed(format!("{named}: {PAGE_CHANGED}")), false));
            }
            commands.push((part, call.clone()));
        }
        // A failure is the run's, named by the run (`FR-AUTO-137`).
        let answer = plugins
            .call(
                &call.alias,
                &call.function,
                call.args.clone(),
                &CallContext {
                    automation_id: Some(due.automation_id.clone()),
                    document_id: Some(due.document_id.as_uuid()),
                },
            )
            .await;
        answers.insert(call, answer);
    }
    Some((
        failed(format!(
            "a run makes at most {MAX_PLUGIN_CALLS} plugin calls"
        )),
        false,
    ))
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

/// Runs `due` and records what it came to: whether it stored an update and
/// whether it failed, or `None` when there was nothing to record.
async fn run_and_record(
    state: &AppState,
    due: DueAutomation,
    now: DateTime<Utc>,
    catalog: &PluginCatalog,
) -> Option<(bool, bool)> {
    // A run that panics is recorded as failed, and the tick goes on with
    // the others it claimed (`NFR-AUTO-001`): they were moved on already,
    // so dropping them would skip them a whole interval.
    let ran = AssertUnwindSafe(run_one(state, &due, now, catalog))
        .catch_unwind()
        .await
        .unwrap_or_else(|_| {
            tracing::error!(
                document_id = %due.document_id,
                automation = %due.automation_id,
                "A scheduled automation run panicked"
            );
            Some((
                AutomationRun {
                    automation: due.automation_id.clone(),
                    name: due.name.clone(),
                    result: AutomationResult::Failed {
                        message: STOPPED_UNEXPECTEDLY.to_string(),
                    },
                },
                false,
            ))
        });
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
            return Ticked::default();
        }
    };
    let mut ticked = Ticked {
        claimed: due.len(),
        ..Ticked::default()
    };
    let catalog = catalog.as_ref();
    let mut runs = stream::iter(due)
        .map(|due| run_and_record(state, due, now, catalog))
        .buffer_unordered(CONCURRENT_RUNS);
    while let Some(ran) = runs.next().await {
        if let Some((stored, failed)) = ran {
            ticked.stored += usize::from(stored);
            ticked.failed += usize::from(failed);
        }
    }
    ticked
}

/// The scheduler of a running server (`NFR-AUTO-001`).
pub struct AutomationScheduler {
    stop: tokio::sync::watch::Sender<bool>,
    task: tokio::task::JoinHandle<()>,
}

impl AutomationScheduler {
    /// Starts no tick from now on and waits for the one running, if any, to
    /// finish: on shutdown, before the cached documents are written back,
    /// so a run is not cut off between its write and its record.
    pub async fn stop(self) {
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

/// Runs [`run_due_automations`] every `tick`, starting one tick from now,
/// until [`AutomationScheduler::stop`] (`NFR-AUTO-001`).
pub(super) fn spawn_scheduler(state: Arc<AppState>, tick: Duration) -> AutomationScheduler {
    let (stop, mut stopped) = tokio::sync::watch::channel(false);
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
        loop {
            tokio::select! {
                _ = ticks.tick() => {}
                // Asked to stop, or the handle is gone.
                _ = stopped.changed() => return,
            }
            // Each tick is a task of its own, so a panic in one is reported
            // and the next tick runs as usual.
            let span = tracing::debug_span!(
                "automations.tick",
                claimed = tracing::field::Empty,
                stored = tracing::field::Empty,
                failed = tracing::field::Empty,
            );
            let ticked = tokio::spawn({
                let state = state.clone();
                async move {
                    let outcome = run_due_automations(&state, Utc::now()).await;
                    tracing::Span::current().record("claimed", outcome.claimed);
                    tracing::Span::current().record("stored", outcome.stored);
                    tracing::Span::current().record("failed", outcome.failed);
                    outcome
                }
                .instrument(span)
            });
            match ticked.await {
                Ok(ticked) if ticked.failed > 0 => tracing::warn!(
                    claimed = ticked.claimed,
                    stored = ticked.stored,
                    failed = ticked.failed,
                    "Some scheduled automations failed"
                ),
                Ok(_) => {}
                Err(error) => tracing::error!(
                    error = &error as &dyn std::error::Error,
                    "An automation tick failed; the next one runs as usual"
                ),
            }
        }
    });
    AutomationScheduler { stop, task }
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
    match state
        .dependencies
        .document_repository
        .list_document_automations(id)
        .await
    {
        Ok(automations) => Json(automations).into_response(),
        Err(error) => service_error(service_backend(error)),
    }
}
