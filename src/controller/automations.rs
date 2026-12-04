//! The server's runs of scheduled document automations, and what it tells
//! of them (`FR-AUTO-020`–`FR-AUTO-025`, `NFR-AUTO-001`, DR-0062).
//!
//! A device runs the automations a change it makes triggers; the server runs
//! only schedules. Each tick claims what is due, runs each with the access
//! of the member who last saved it, relays what a run stored to the pages
//! open on the document as a command's change is relayed, and records what
//! the run came to.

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
};
use axum::{
    Json,
    extract::{Extension, Path, State},
    http::StatusCode,
    response::{IntoResponse, Response},
};
use chrono::{DateTime, Utc};
use futures_util::FutureExt as _;
use std::{panic::AssertUnwindSafe, sync::Arc, time::Duration};
use tracing::Instrument;

/// How many due automations one tick claims at most (`NFR-AUTO-001`); the
/// rest wait for the next tick.
pub(super) const MAX_RUNS_PER_TICK: i64 = 64;

/// What a run that panicked is recorded as.
pub(super) const STOPPED_UNEXPECTEDLY: &str = "The automation stopped unexpectedly";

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

/// Runs one claimed automation with its author's access and relays what it
/// stored. `None` when its document no longer exists: there is nothing to
/// record. Otherwise the run, and whether it stored an update.
async fn run_one(
    state: &AppState,
    due: &DueAutomation,
    now: DateTime<Utc>,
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
    match state
        .dependencies
        .document_repository
        .run_scheduled_automation(due.document_id, &due.automation_id, due.author_id, now)
        .await
    {
        Ok(Some(ScheduledRun { outcome, run })) => {
            // Relayed as a command's change is (`FR-AUTO-020`).
            let stored = matches!(
                publish_outcome(state, due.document_id, outcome),
                Persisted::Stored(_)
            );
            Some((run, stored))
        }
        Ok(None) => None,
        Err(error) => Some((failed(client_message(error)), false)),
    }
}

/// One tick of the scheduler (`NFR-AUTO-001`): claims at most
/// [`MAX_RUNS_PER_TICK`] automations due at `now`, runs each, and records
/// what each came to (`FR-AUTO-020`–`FR-AUTO-024`).
pub(super) async fn run_due_automations(state: &AppState, now: DateTime<Utc>) -> Ticked {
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
    for due in due {
        // A run that panics is recorded as failed, and the tick goes on
        // with the others it claimed (`NFR-AUTO-001`): they were moved on
        // already, so dropping them would skip them a whole interval.
        let ran = AssertUnwindSafe(run_one(state, &due, now))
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
        let Some((run, stored)) = ran else {
            continue;
        };
        if stored {
            ticked.stored += 1;
        }
        if matches!(run.result, AutomationResult::Failed { .. }) {
            ticked.failed += 1;
        }
        let result = match serde_json::to_value(&run) {
            Ok(result) => result,
            Err(error) => {
                tracing::error!(
                    error = &error as &dyn std::error::Error,
                    "Failed to encode an automation run"
                );
                continue;
            }
        };
        if let Err(error) = repository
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
            let ticked = tokio::spawn({
                let state = state.clone();
                async move { run_due_automations(&state, Utc::now()).await }
                    .instrument(tracing::debug_span!("automations.tick"))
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
