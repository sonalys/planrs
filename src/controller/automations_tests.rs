//! The server's scheduled automations (`FR-AUTO-020`–`FR-AUTO-025`), over
//! the in-memory repositories: what a member's update schedules, what a
//! tick runs and relays, with whose access, and what the status endpoint
//! tells.

use std::sync::Arc;

use axum::{
    Json,
    body::to_bytes,
    extract::{Extension, State},
    http::StatusCode,
};
use chrono::{DateTime, Duration, Timelike as _, Utc};
use serde_json::{Value, json};

use super::automations::{
    ABORTED_BY_NEWER_RUN, PAGE_CHANGED, PLUGINS_OFF, STOPPED_UNEXPECTEDLY, Ticked,
    dispatch_plugin_trigger_now, run_due_automations, run_one, spawn_scheduler,
};
use super::events::subscribe_updates;
use super::graphql::{GraphqlRequest, execute_graphql};
use super::router::AppState;
use super::session::AuthenticatedUser;
use super::tests::test_state_with_plugins;
use super::ws_session::{Persisted, persist_update};
use crate::{
    adapters::memory::{InMemoryDocumentRepository, plugins::InMemoryPluginRepository},
    crdt::{AutomationResult, CrdtDocument},
    ports::{
        plugins::StoredLogLine,
        repository::{AutomationSchedule, DocumentId, DueAutomation, SubjectId, User, UserId},
    },
    services::plugins::{
        AddIndexRequest, InstallRequest, LogsRequest, Plugins, UpdateRequest,
        tests::{FIXTURE, FakeTransport, INDEX_URL, index_bytes},
    },
};
use planrs_automation::plugins::PluginCatalog;
use planrs_plugins::{SecretKey, sha256_hex};
use uuid::Uuid;

/// An automation that stamps `Stamp` with the time of each run, every
/// `every_minutes`.
fn stamp(every_minutes: u32) -> Value {
    json!({
        "name": "Stamp",
        "context": { "stamp": { "kind": "property", "name": "Stamp" } },
        "when": [{ "kind": "schedule", "every_minutes": every_minutes }],
        "then": [{ "kind": "set", "handle": "stamp", "value": "now.unix_milli()" }]
    })
}

/// An automation the device runs when `Progress` changes: no schedule.
fn on_change() -> Value {
    json!({
        "name": "Mark done",
        "context": {
            "progress": { "kind": "property", "name": "Progress" },
            "status": { "kind": "property", "name": "Status" }
        },
        "when": [{ "kind": "changed", "handle": "progress" }],
        "then": [{ "kind": "set", "handle": "status", "value": "\"Done\"" }]
    })
}

struct Workspace {
    state: Arc<AppState>,
    documents: Arc<InMemoryDocumentRepository>,
    document: DocumentId,
}

impl Workspace {
    /// A page and nobody who may read it yet.
    async fn new() -> Self {
        Self::with_plugins(None).await
    }

    /// [`Workspace::new`], on a server with `plugins`.
    async fn with_plugins(plugins: Option<Arc<Plugins>>) -> Self {
        let documents = Arc::new(InMemoryDocumentRepository::default());
        let state = test_state_with_plugins(documents.clone(), plugins);
        let document = state
            .dependencies
            .document_repository
            .create_document(&json!({ "content_type": "page" }))
            .await
            .unwrap()
            .id;
        Self {
            state,
            documents,
            document,
        }
    }

    /// The page's scheduled automation `id`.
    async fn schedule(&self, id: &str) -> AutomationSchedule {
        self.schedules()
            .await
            .into_iter()
            .find(|schedule| schedule.automation == id)
            .unwrap_or_else(|| panic!("'{id}' is scheduled"))
    }

    /// A member holding `relation` on the page, or nothing for `None`.
    async fn member(&self, username: &str, relation: Option<&str>) -> UserId {
        let user = User::new(username.to_string(), "hash".to_string());
        self.state
            .dependencies
            .user_repository
            .create_user(&user)
            .await
            .unwrap();
        if let Some(relation) = relation {
            self.grant(user.id, relation).await;
        }
        user.id
    }

    async fn grant(&self, member: UserId, relation: &str) {
        self.state
            .dependencies
            .access_repository
            .set_relation(
                &SubjectId::user(member),
                "document",
                &self.document.to_string(),
                relation,
            )
            .await
            .unwrap();
    }

    /// Sends `actor`'s change to the page through the normal update path.
    async fn save(&self, actor: UserId, edit: impl FnOnce(&mut CrdtDocument)) -> Persisted {
        let mut document = self.stored().await;
        let before = document.state_vector();
        edit(&mut document);
        let update = document.encode_state_since(&before);
        persist_update(&self.state, self.document, actor, &update)
            .await
            .unwrap()
    }

    /// Saves `definition` as the automation `id`.
    async fn save_automation(&self, actor: UserId, id: &str, definition: &Value) -> Persisted {
        self.save(actor, |document| {
            document.set_automation(id, definition).unwrap();
        })
        .await
    }

    async fn stored(&self) -> CrdtDocument {
        self.state
            .dependencies
            .document_repository
            .load_document(self.document)
            .await
            .unwrap()
            .unwrap()
            .into_document()
    }

    async fn property(&self, name: &str) -> Option<Value> {
        self.stored()
            .await
            .get_properties()
            .unwrap()
            .get(name)
            .cloned()
    }

    async fn schedules(&self) -> Vec<AutomationSchedule> {
        self.state
            .dependencies
            .document_repository
            .list_document_automations(self.document)
            .await
            .unwrap()
    }

    /// When the page's only scheduled automation runs next.
    async fn next_run(&self) -> DateTime<Utc> {
        let schedules = self.schedules().await;
        assert_eq!(schedules.len(), 1, "{schedules:?}");
        schedules[0].next_run_at.expect("a next run")
    }

    async fn tick(&self, now: DateTime<Utc>) -> Ticked {
        run_due_automations(&self.state, now).await
    }

    /// GraphQL `Query.documentAutomations(id)` as `member`, or anonymously (`FR-AUTO-311`).
    async fn status_for(&self, member: Option<UserId>, document_id: &str) -> (StatusCode, Value) {
        let user = member.map(|user_id| {
            Extension(AuthenticatedUser {
                user_id,
                username: "member".to_string(),
                groups: vec!["member".to_string()],
            })
        });
        let response = execute_graphql(
            State(self.state.clone()),
            user,
            Json(GraphqlRequest {
                query: "query($id: String!) { documentAutomations(id: $id) { automation everyMinutes nextRunAt scheduleError anchorAt lastRunAt lastResultJson pluginTriggers } }".to_string(),
                variables: Some(json!({ "id": document_id })),
                operation_name: None,
            }),
        )
        .await;
        let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
        let body: Value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
        if let Some(errors) = body["errors"].as_array()
            && !errors.is_empty()
        {
            let status = match errors[0]["extensions"]["code"].as_str() {
                Some("BAD_REQUEST") => StatusCode::BAD_REQUEST,
                Some("FORBIDDEN") => StatusCode::FORBIDDEN,
                Some("NOT_FOUND") => StatusCode::NOT_FOUND,
                _ => StatusCode::INTERNAL_SERVER_ERROR,
            };
            return (status, body);
        }
        let items: Vec<Value> = body["data"]["documentAutomations"]
            .as_array()
            .cloned()
            .unwrap_or_default()
            .into_iter()
            .map(|entry| {
                let last_result = entry["lastResultJson"]
                    .as_str()
                    .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
                    .unwrap_or(Value::Null);
                json!({
                    "automation": entry["automation"],
                    "every_minutes": entry["everyMinutes"],
                    "next_run_at": entry["nextRunAt"],
                    "schedule_error": entry["scheduleError"],
                    "anchor_at": entry["anchorAt"],
                    "last_run_at": entry["lastRunAt"],
                    "last_result": last_result,
                    "plugin_triggers": entry["pluginTriggers"],
                })
            })
            .collect();
        (StatusCode::OK, Value::Array(items))
    }

    async fn status(&self, member: Option<UserId>) -> (StatusCode, Value) {
        self.status_for(member, &self.document.to_string()).await
    }
}

// FR-AUTO-020, FR-AUTO-021, FR-AUTO-025: a member's update that saves a
// scheduled automation schedules it; once due, a tick runs it once as its
// author, stores one update a subscriber receives, and records what it
// came to; a tick before the next run does nothing.
#[tokio::test]
async fn a_saved_schedule_runs_when_due_as_its_author() {
    let workspace = Workspace::new().await;
    let author = workspace.member("ann", Some("editor")).await;
    workspace.save_automation(author, "stamp", &stamp(60)).await;
    // An automation only a device runs is not the server's.
    workspace
        .save_automation(author, "done", &on_change())
        .await;

    let schedules = workspace.schedules().await;
    assert_eq!(schedules.len(), 1, "{schedules:?}");
    assert_eq!(schedules[0].automation, "stamp");
    assert_eq!(schedules[0].every_minutes, Some(60));
    assert_eq!(schedules[0].last_run_at, None);
    let next_run = schedules[0].next_run_at.expect("a next run");
    let saved_by_now = Utc::now();
    assert!(next_run > saved_by_now + Duration::minutes(59));
    assert!(next_run <= saved_by_now + Duration::minutes(60));

    // Not yet due.
    assert_eq!(
        workspace.tick(next_run - Duration::seconds(1)).await,
        Ticked::default()
    );
    assert_eq!(workspace.property("Stamp").await, None);

    let mut subscriber = subscribe_updates(&workspace.state, workspace.document);
    let ticked = workspace.tick(next_run).await;
    assert_eq!(
        ticked,
        Ticked {
            claimed: 1,
            stored: 1,
            failed: 0
        }
    );
    let relayed = subscriber.try_recv().expect("the run is relayed");
    assert_eq!(relayed.actor_id, author);
    assert_eq!(
        workspace.property("Stamp").await.unwrap()["value"],
        json!(next_run.timestamp_millis())
    );
    // The relayed update holds the run's write.
    let mut peer = CrdtDocument::new();
    peer.declare_page(&workspace.document.to_string()).unwrap();
    peer.apply_update(&relayed.update).unwrap();
    assert!(peer.get_properties().unwrap().contains_key("Stamp"));

    let schedules = workspace.schedules().await;
    assert_eq!(schedules[0].last_run_at, Some(next_run));
    assert_eq!(
        schedules[0].last_result,
        Some(json!({
            "automation": "stamp",
            "name": "Stamp",
            "result": "ran",
            "changed": ["Stamp"]
        }))
    );
    assert_eq!(
        schedules[0].next_run_at,
        Some(next_run + Duration::minutes(60))
    );

    // Run once: nothing more until the next run.
    assert_eq!(workspace.tick(next_run).await, Ticked::default());
    assert_eq!(
        workspace
            .tick(next_run + Duration::minutes(59))
            .await
            .claimed,
        0
    );
    assert!(subscriber.try_recv().is_err());
    assert_eq!(
        workspace
            .tick(next_run + Duration::minutes(60))
            .await
            .stored,
        1
    );
}

// DR-0074 package E4a (FR-AUTO-020, FR-AUTO-152): an automation stored
// with rules whose header holds a schedule is projected as the server's
// and run by its tick on the page the server loaded, by rule.
#[tokio::test]
async fn a_rule_on_a_schedule_runs_on_the_page_the_server_loaded() {
    let workspace = Workspace::new().await;
    let author = workspace.member("ann", Some("editor")).await;
    let page = workspace.document.to_string();
    let mut stamp = String::new();
    workspace
        .save(author, |document| {
            stamp = document
                .create_property(&page, "Stamp", &json!({ "type": "integer", "value": 0 }), 1)
                .unwrap();
        })
        .await;
    let rules = json!({
        "name": "Hourly",
        "rules": [{
            "on": "<expression v=\"1\">every(time.hour)</expression>",
            "then": [{
                "kind": "set",
                "target": { "value": { "doc": page, "property": stamp } },
                "value": "<expression v=\"1\">1</expression>"
            }]
        }]
    });
    workspace.save_automation(author, "hourly", &rules).await;
    let schedules = workspace.schedules().await;
    assert_eq!(schedules.len(), 1, "{schedules:?}");
    assert_eq!(schedules[0].every_minutes, Some(60));
    let next_run = schedules[0].next_run_at.expect("a next run");
    assert_eq!(workspace.tick(next_run).await.stored, 1);
    assert_eq!(
        workspace.property("Stamp").await.unwrap()["value"],
        json!(1)
    );
    let result = workspace.schedules().await[0].last_result.clone().unwrap();
    assert_eq!(result["result"], json!("rules"), "{result}");
}

// FR-AUTO-023: a schedule missed for many intervals runs once, and runs
// next one interval after that.
#[tokio::test]
async fn missed_intervals_run_once() {
    let workspace = Workspace::new().await;
    let author = workspace.member("ann", Some("editor")).await;
    workspace.save_automation(author, "stamp", &stamp(60)).await;
    let back = workspace.next_run().await + Duration::hours(5);

    assert_eq!(workspace.tick(back).await.claimed, 1);
    assert_eq!(workspace.tick(back).await.claimed, 0);
    assert_eq!(
        workspace.tick(back + Duration::minutes(59)).await.claimed,
        0
    );
    assert_eq!(workspace.next_run().await, back + Duration::minutes(60));
}

// FR-AUTO-021: an automation disabled, removed, or in a document in trash
// runs no more; restoring the document brings it back. An update that
// changes the definition makes its actor the author and moves the next
// run; one that leaves it as it was keeps both.
#[tokio::test]
async fn what_runs_follows_the_register() {
    let workspace = Workspace::new().await;
    let ann = workspace.member("ann", Some("editor")).await;
    let bob = workspace.member("bob", Some("editor")).await;
    workspace.save_automation(ann, "stamp", &stamp(60)).await;
    let first_run = workspace.next_run().await;

    // Bob's change elsewhere keeps Ann as the author and the next run.
    workspace
        .save(bob, |document| {
            document
                .create_property(
                    &workspace.document.to_string(),
                    "Title",
                    &json!({ "type": "string", "value": "Plan" }),
                    1,
                )
                .unwrap();
        })
        .await;
    assert_eq!(workspace.next_run().await, first_run);
    let mut subscriber = subscribe_updates(&workspace.state, workspace.document);
    workspace.tick(first_run).await;
    assert_eq!(subscriber.try_recv().unwrap().actor_id, ann);

    // Bob changes the definition: his from now on, one interval later.
    workspace.save_automation(bob, "stamp", &stamp(30)).await;
    let changed = workspace.schedules().await;
    assert_eq!(changed[0].every_minutes, Some(30));
    let next_run = changed[0].next_run_at.expect("a next run");
    assert_eq!(
        changed[0].last_result.as_ref().unwrap()["result"],
        json!("ran"),
        "the last run stays recorded"
    );
    workspace.tick(next_run).await;
    assert_eq!(subscriber.try_recv().unwrap().actor_id, bob);

    // In trash, it does not run; restored, it does.
    let due = workspace.next_run().await;
    assert!(
        workspace
            .state
            .dependencies
            .document_repository
            .delete_document(workspace.document, bob)
            .await
            .unwrap()
    );
    assert_eq!(workspace.tick(due).await.claimed, 0);
    workspace
        .state
        .dependencies
        .document_repository
        .restore_document(workspace.document)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(workspace.tick(due).await.stored, 1);

    // Disabled, it is no longer scheduled.
    let mut disabled = stamp(30);
    disabled["enabled"] = json!(false);
    workspace.save_automation(bob, "stamp", &disabled).await;
    assert!(workspace.schedules().await.is_empty());
    assert_eq!(
        workspace.tick(due + Duration::days(1)).await,
        Ticked::default()
    );

    // Enabled again, then removed.
    workspace.save_automation(bob, "stamp", &stamp(30)).await;
    assert_eq!(workspace.schedules().await.len(), 1);
    workspace
        .save(bob, |document| {
            assert!(document.remove_automation("stamp"));
        })
        .await;
    assert!(workspace.schedules().await.is_empty());
    assert_eq!(
        workspace.tick(due + Duration::days(2)).await,
        Ticked::default()
    );
}

// FR-AUTO-022: an author who can no longer write the document writes
// nothing; the run is recorded as failed with the reason and tried again
// at the next due time, which succeeds once they may write again.
#[tokio::test]
async fn an_author_without_write_access_writes_nothing() {
    let workspace = Workspace::new().await;
    let ann = workspace.member("ann", Some("editor")).await;
    workspace.save_automation(ann, "stamp", &stamp(60)).await;
    let due = workspace.next_run().await;
    workspace.grant(ann, "viewer").await;

    let mut subscriber = subscribe_updates(&workspace.state, workspace.document);
    assert_eq!(
        workspace.tick(due).await,
        Ticked {
            claimed: 1,
            stored: 0,
            failed: 1
        }
    );
    assert!(subscriber.try_recv().is_err(), "nothing is relayed");
    assert_eq!(workspace.property("Stamp").await, None);
    // FR-AUTO-022, FR-AUTO-287: unauthorized author writes nothing to the CRDT trace ledger.
    assert!(workspace.stored().await.automation_traces().is_empty());
    let schedules = workspace.schedules().await;
    assert_eq!(
        schedules[0].last_result,
        Some(json!({
            "automation": "stamp",
            "name": "Stamp",
            "result": "failed",
            "message": "The member who saved this automation can no longer edit the document"
        }))
    );
    assert_eq!(schedules[0].last_run_at, Some(due));

    // Writing again, the next due time runs it.
    workspace.grant(ann, "editor").await;
    let next = workspace.next_run().await;
    assert_eq!(next, due + Duration::minutes(60));
    assert_eq!(workspace.tick(next).await.stored, 1);
    assert_eq!(
        workspace
            .stored()
            .await
            .automation_trace_summary("stamp")
            .traces
            .len(),
        1
    );

    // A removed member's automation fails the same way and writes no trace.
    let admin = workspace.member("admin", None).await;
    assert!(
        workspace
            .state
            .dependencies
            .user_repository
            .soft_delete_user(ann, admin)
            .await
            .unwrap()
    );
    let next = workspace.next_run().await;
    assert_eq!(workspace.tick(next).await.failed, 1);
    assert_eq!(
        workspace
            .stored()
            .await
            .automation_trace_summary("stamp")
            .traces
            .len(),
        1,
        "deleted author writes nothing to the CRDT trace ledger"
    );
    assert_eq!(
        workspace.schedules().await[0].last_result.as_ref().unwrap()["message"],
        json!("The member who saved this automation no longer has an account")
    );
}

// FR-AUTO-021: an update that changes the register but leaves an
// automation's definition as it was keeps that automation's author and its
// next run.
#[tokio::test]
async fn an_unchanged_definition_keeps_its_author_and_next_run() {
    let workspace = Workspace::new().await;
    let ann = workspace.member("ann", Some("editor")).await;
    let bob = workspace.member("bob", Some("editor")).await;
    workspace.save_automation(ann, "ann", &stamp(60)).await;
    let anns = workspace.schedule("ann").await;

    // Bob saves another automation, and saves Ann's as it already is.
    workspace
        .save(bob, |document| {
            document.set_automation("bob", &stamp(90)).unwrap();
            document.set_automation("ann", &stamp(60)).unwrap();
        })
        .await;
    assert_eq!(workspace.schedules().await.len(), 2);
    assert_eq!(workspace.schedule("ann").await, anns);

    // Due first, it still runs as Ann.
    let mut subscriber = subscribe_updates(&workspace.state, workspace.document);
    assert_eq!(workspace.tick(anns.next_run_at.unwrap()).await.claimed, 1);
    assert_eq!(subscriber.try_recv().unwrap().actor_id, ann);
    let bobs = workspace.schedule("bob").await;
    workspace.tick(bobs.next_run_at.unwrap()).await;
    assert_eq!(subscriber.try_recv().unwrap().actor_id, bob);
}

// NFR-AUTO-001, FR-AUTO-022, FR-AUTO-024: a run that fails, because its
// author may no longer write, leaves the other runs of its tick to run.
#[tokio::test]
async fn one_failed_run_leaves_the_others_of_the_tick() {
    let workspace = Workspace::new().await;
    let ann = workspace.member("ann", Some("editor")).await;
    let bob = workspace.member("bob", Some("editor")).await;
    // Bob's sorts first, so his failure comes before Ann's run.
    workspace.save_automation(bob, "a-bob", &stamp(60)).await;
    workspace.save_automation(ann, "b-ann", &stamp(60)).await;
    workspace.grant(bob, "viewer").await;

    let due = workspace.schedule("b-ann").await.next_run_at.unwrap();
    assert_eq!(
        workspace.tick(due).await,
        Ticked {
            claimed: 2,
            stored: 1,
            failed: 1
        }
    );
    let bobs = workspace.schedule("a-bob").await;
    assert_eq!(
        bobs.last_result.unwrap()["message"],
        json!("The member who saved this automation can no longer edit the document")
    );
    let anns = workspace.schedule("b-ann").await;
    assert_eq!(anns.last_result.unwrap()["result"], json!("ran"));
    assert_eq!(
        workspace.property("Stamp").await.unwrap()["value"],
        json!(due.timestamp_millis())
    );
    let stored = workspace.stored().await;
    assert!(
        stored.automation_trace_summary("a-bob").traces.is_empty(),
        "FR-AUTO-022 / FR-AUTO-287: refused author writes no trace"
    );
    assert_eq!(stored.automation_trace_summary("b-ann").traces.len(), 1);
}

// NFR-AUTO-001, FR-AUTO-287: an authorized run that panics is recorded as
// failed in both the schedule status and the CRDT trace ledger (and relayed),
// while the other runs its tick claimed still run.
#[tokio::test]
async fn a_panicking_run_leaves_the_others_of_the_tick() {
    let workspace = Workspace::new().await;
    let ann = workspace.member("ann", Some("editor")).await;
    workspace
        .save(ann, |document| {
            document.set_automation("a-broken", &stamp(60)).unwrap();
            document.set_automation("b-fine", &stamp(60)).unwrap();
        })
        .await;
    workspace.documents.panic_when_running("a-broken");

    let mut subscriber = subscribe_updates(&workspace.state, workspace.document);
    let due = workspace.schedule("b-fine").await.next_run_at.unwrap();
    assert_eq!(
        workspace.tick(due).await,
        Ticked {
            claimed: 2,
            stored: 2,
            failed: 1
        }
    );
    let broken = workspace.schedule("a-broken").await;
    assert_eq!(
        broken.last_result,
        Some(json!({
            "automation": "a-broken",
            "name": "Stamp",
            "result": "failed",
            "message": STOPPED_UNEXPECTEDLY
        }))
    );
    assert_eq!(broken.next_run_at, Some(due + Duration::minutes(60)));
    let fine = workspace.schedule("b-fine").await;
    assert_eq!(fine.last_result.unwrap()["result"], json!("ran"));
    assert!(subscriber.try_recv().is_ok(), "first update relayed");
    assert!(subscriber.try_recv().is_ok(), "second update relayed");
    let stored = workspace.stored().await;
    let broken_traces = stored.automation_trace_summary("a-broken");
    assert!(broken_traces.last_run_errored);
    assert_eq!(broken_traces.traces.len(), 1);
    assert_eq!(
        broken_traces.traces[0].origin,
        planrs_automation::TraceOrigin::Server
    );
    assert_eq!(
        broken_traces.traces[0].trigger_kind,
        planrs_automation::TraceTriggerKind::Schedule
    );
    assert_eq!(
        broken_traces.traces[0].status,
        planrs_automation::TraceStatus::Failed
    );
    assert_eq!(
        broken_traces.traces[0].error.as_deref(),
        Some(STOPPED_UNEXPECTEDLY)
    );
    let fine_traces = stored.automation_trace_summary("b-fine");
    assert!(!fine_traces.last_run_errored);
    assert_eq!(fine_traces.traces.len(), 1);
    assert_eq!(
        fine_traces.traces[0].status,
        planrs_automation::TraceStatus::Ran
    );
}

// NFR-AUTO-001: a stopped scheduler ends once its running tick, if any,
// is done.
#[tokio::test]
async fn a_stopped_scheduler_ends() {
    let workspace = Workspace::new().await;
    let scheduler = spawn_scheduler(workspace.state.clone(), std::time::Duration::from_millis(5));
    tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    tokio::time::timeout(std::time::Duration::from_secs(5), scheduler.stop())
        .await
        .expect("the scheduler stops");
}

// FR-AUTO-025: whoever may read the document reads the status of its
// scheduled automations; anyone else finds no document.
#[tokio::test]
async fn the_status_of_scheduled_automations_needs_read_access() {
    let workspace = Workspace::new().await;
    let ann = workspace.member("ann", Some("editor")).await;
    let reader = workspace.member("reader", Some("viewer")).await;
    let stranger = workspace.member("stranger", None).await;

    let (status, body) = workspace.status(Some(reader)).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, json!([]));

    workspace.save_automation(ann, "stamp", &stamp(15)).await;
    let next_run = workspace.next_run().await;
    let (status, body) = workspace.status(Some(reader)).await;
    assert_eq!(status, StatusCode::OK);
    // Learnt when it was saved: the interval counts from it (FR-AUTO-068).
    let anchor: DateTime<Utc> = serde_json::from_value(body[0]["anchor_at"].clone()).unwrap();
    // Run times are whole milliseconds.
    assert!((anchor + Duration::minutes(15) - next_run) < Duration::milliseconds(1));
    assert_eq!(
        body,
        json!([{
            "automation": "stamp",
            "every_minutes": 15,
            "next_run_at": next_run,
            "schedule_error": null,
            "anchor_at": body[0]["anchor_at"],
            "last_run_at": null,
            "last_result": null,
            "plugin_triggers": []
        }])
    );

    workspace.tick(next_run).await;
    let (_, body) = workspace.status(Some(reader)).await;
    assert_eq!(body[0]["last_run_at"], json!(next_run));
    assert_eq!(body[0]["last_result"]["result"], json!("ran"));

    for member in [Some(stranger), None] {
        let (status, _) = workspace.status(member).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{member:?}");
    }
    let (status, _) = workspace.status_for(None, "not-a-document").await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
}

/// An automation that stamps `Stamp` with the time of each run, on
/// `schedule` (DR-0064).
fn stamp_on(schedule: &Value) -> Value {
    let mut definition = stamp(60);
    definition["when"] = json!([schedule]);
    definition
}

// FR-AUTO-065: a cron pattern runs at its times in its time zone, and the
// next run is the pattern's next time after the one that ran.
#[tokio::test]
async fn a_cron_schedule_runs_at_its_times_in_its_zone() {
    let workspace = Workspace::new().await;
    let ann = workspace.member("ann", Some("editor")).await;
    workspace
        .save_automation(
            ann,
            "stamp",
            &stamp_on(
                &json!({ "kind": "schedule", "cron": "0 9 * * *", "time_zone": "Europe/Berlin" }),
            ),
        )
        .await;
    let next_run = workspace.next_run().await;
    // 09:00 in Berlin: 08:00 UTC in winter, 07:00 in summer.
    assert!(
        matches!(next_run.hour(), 7 | 8) && next_run.minute() == 0,
        "{next_run}"
    );
    assert!(next_run > Utc::now());
    assert_eq!(workspace.schedules().await[0].every_minutes, None);

    assert_eq!(workspace.tick(next_run).await.stored, 1);
    let after = workspace.next_run().await;
    // The next day at 09:00 (23, 24, or 25 hours later).
    assert!(after - next_run >= Duration::hours(23) && after - next_run <= Duration::hours(25));
}

// FR-AUTO-066, FR-AUTO-025: a date and time runs once, then has no next run.
#[tokio::test]
async fn a_date_and_time_runs_once() {
    let workspace = Workspace::new().await;
    let ann = workspace.member("ann", Some("editor")).await;
    let at = (Utc::now() + Duration::days(2))
        .format("%Y-%m-%dT%H:%M")
        .to_string();
    workspace
        .save_automation(
            ann,
            "stamp",
            &stamp_on(&json!({ "kind": "schedule", "at": at, "time_zone": "UTC" })),
        )
        .await;
    let due = workspace.next_run().await;
    assert_eq!(due.format("%Y-%m-%dT%H:%M").to_string(), at);

    assert_eq!(workspace.tick(due).await.stored, 1);
    let schedule = workspace.schedule("stamp").await;
    assert_eq!(schedule.next_run_at, None);
    assert_eq!(schedule.last_run_at, Some(due));
    assert_eq!(
        workspace.tick(due + Duration::days(400)).await,
        Ticked::default()
    );
}

// FR-AUTO-066: a date and time already past when the server learns it is
// not run, and its status says why.
#[tokio::test]
async fn a_date_and_time_already_past_is_not_run_and_says_why() {
    let workspace = Workspace::new().await;
    let ann = workspace.member("ann", Some("editor")).await;
    workspace
        .save_automation(
            ann,
            "stamp",
            &stamp_on(&json!({ "kind": "schedule", "at": "2001-01-01T00:00", "time_zone": "UTC" })),
        )
        .await;
    let schedule = workspace.schedule("stamp").await;
    assert_eq!(schedule.next_run_at, None);
    assert_eq!(
        schedule.schedule_error.as_deref(),
        Some("its time had passed when the server learnt it")
    );
    assert_eq!(
        workspace
            .state
            .dependencies
            .document_repository
            .reschedule_unreadable_automations(Utc::now())
            .await
            .unwrap(),
        0
    );
}

// FR-AUTO-069: a schedule in a time zone the core does not know (one an
// older version saved) has no next run, and says why; the core refuses to
// save one.
#[test]
fn a_schedule_in_a_zone_the_core_does_not_know_has_no_next_run() {
    let definition = stamp_on(&json!({
        "kind": "schedule", "cron": "0 9 * * *", "time_zone": "Mars/Olympus"
    }));
    let next = crate::services::planning::next_scheduled_run(&definition, None, None, Utc::now());
    assert_eq!(next.at, None);
    assert!(
        next.error
            .as_deref()
            .is_some_and(|error| error.contains("'Mars/Olympus' is not a time zone")),
        "{next:?}"
    );
    assert!(
        CrdtDocument::new()
            .set_automation("stamp", &definition)
            .is_err()
    );
}

// ---------------------------------------------------------------------------
// Plugin calls (DR-0073): a run stops at a call, the server makes it with
// the document free and runs it again with the answer.
// ---------------------------------------------------------------------------

/// Open-Meteo's answer for the weather now: a clear day at 21.5 °C.
const OPEN_METEO: &str = r#"{"current":{"time":1796299200,"temperature_2m":21.5,"apparent_temperature":20.0,"relative_humidity_2m":40,"precipitation":0.0,"weather_code":0,"wind_speed_10m":5.0,"is_day":1}}"#;

struct Installed {
    plugins: Arc<Plugins>,
    transport: Arc<FakeTransport>,
    weather: Uuid,
    fixture: Uuid,
}

/// A server's plugins: the example weather plugin as `weather`, from the
/// example index read from disk, and the test plugin as `fixture`, from a
/// signed index the fake transport serves. Open-Meteo is the fake too.
async fn installed() -> Installed {
    let transport = Arc::new(FakeTransport::default());
    transport.put_prefix("https://api.open-meteo.com/v1/forecast?", OPEN_METEO);
    let index = index_bytes(&sha256_hex(FIXTURE));
    transport.put(INDEX_URL, index);
    transport.put("https://plugins.test/fixture.wasm", FIXTURE);
    let plugins = Arc::new(
        Plugins::new(
            Arc::new(InMemoryPluginRepository::new()),
            transport.clone(),
            Some(SecretKey::parse(&SecretKey::generate_base64()).unwrap()),
            true,
        )
        .unwrap()
        .publishing_catalog(false),
    );
    let example = plugins
        .add_index(
            AddIndexRequest {
                url: format!(
                    "file://{}/plugins/index/index.json",
                    env!("CARGO_MANIFEST_DIR")
                ),
            },
            None,
        )
        .await
        .unwrap();
    let tests = plugins
        .add_index(
            AddIndexRequest {
                url: INDEX_URL.to_owned(),
            },
            None,
        )
        .await
        .unwrap();
    let request = |index: Uuid, plugin: &str, name: &str| -> InstallRequest {
        serde_json::from_value(json!({
            "index_id": index,
            "plugin_id": plugin,
            "version": "0.1.0",
            "name": name,
        }))
        .unwrap()
    };
    let weather = plugins
        .install(
            request(example.id, "planrs-examples.weather", "Weather"),
            None,
        )
        .await
        .unwrap();
    assert!(weather.enabled, "{:?}", weather.load_error);
    let fixture = plugins
        .install(request(tests.id, "planrs-test.fixture", "Fixture"), None)
        .await
        .unwrap();
    assert!(fixture.enabled, "{:?}", fixture.load_error);
    plugins.refresh_catalog().await.unwrap();
    Installed {
        plugins,
        transport,
        weather: weather.id,
        fixture: fixture.id,
    }
}

impl Installed {
    /// The lines the server wrote about calls of `function` of `id`.
    async fn calls(&self, id: Uuid, function: &str) -> Vec<StoredLogLine> {
        self.plugins
            .logs(id, LogsRequest::default())
            .await
            .unwrap()
            .into_iter()
            .filter(|line| line.message.starts_with(&format!("{function} called")))
            .collect()
    }
}

impl Workspace {
    /// Sets the page's `Home` to a place.
    async fn home(&self, actor: UserId) {
        self.save(actor, |document| {
            document
                .create_property(
                    &self.document.to_string(),
                    "Home",
                    &json!({ "type": "coordinates", "value": { "lat": 1.5, "lng": 2.5 } }),
                    1,
                )
                .unwrap();
        })
        .await;
    }

    /// Saves `definition` as the automation `id`, checked by `catalog`.
    async fn save_calling(
        &self,
        actor: UserId,
        id: &str,
        definition: &Value,
        catalog: &PluginCatalog,
    ) {
        self.save(actor, |document| {
            document
                .set_automation_with(id, definition, catalog)
                .unwrap();
        })
        .await;
    }

    /// What is due at `now`, claimed.
    async fn claim(&self, now: DateTime<Utc>) -> Vec<DueAutomation> {
        self.state
            .dependencies
            .document_repository
            .claim_due_automations(now, 64)
            .await
            .unwrap()
    }
}

/// Every hour, the weather at home: its summary and its temperature.
fn weather_report(weather_id: Uuid) -> Value {
    let chip = planrs_automation::dsl::document::plugin_name(&weather_id.to_string());
    json!({
        "name": "Weather report",
        "context": {
            "home": { "kind": "property", "name": "Home", "type": "coordinates" },
            "report": { "kind": "property", "name": "Report", "type": "string" },
            "temperature": { "kind": "property", "name": "Temperature", "type": "float" }
        },
        "when": [{ "kind": "schedule", "every_minutes": 60 }],
        "then": [
            { "kind": "set", "handle": "report", "value": format!("{chip}.current(home).summary") },
            { "kind": "set", "handle": "temperature", "value": format!("{chip}.current(home).temperature") }
        ]
    })
}

// FR-AUTO-135, FR-AUTO-136, FR-AUTO-282, FR-PLUGIN-060, FR-PLUGIN-102: one tick
// makes the call, runs again with its answer, and stores both values; the same
// call written twice is made once; renaming the installed plugin keeps the
// automation working without rewriting it.
#[tokio::test]
async fn a_scheduled_run_calls_a_plugin_once_and_writes_its_answer() {
    let installed = installed().await;
    let workspace = Workspace::with_plugins(Some(installed.plugins.clone())).await;
    let author = workspace.member("ann", Some("editor")).await;
    workspace.home(author).await;
    workspace
        .save_calling(
            author,
            "w",
            &weather_report(installed.weather),
            &installed.plugins.catalog(),
        )
        .await;
    let next_run = workspace.next_run().await;

    let mut subscriber = subscribe_updates(&workspace.state, workspace.document);
    assert_eq!(
        workspace.tick(next_run).await,
        Ticked {
            claimed: 1,
            stored: 1,
            failed: 0
        }
    );
    assert!(subscriber.try_recv().is_ok(), "the run is relayed");
    assert_eq!(
        workspace.property("Report").await,
        Some(json!({ "type": "string", "value": "Clear sky" }))
    );
    assert_eq!(
        workspace.property("Temperature").await.unwrap()["value"],
        json!(21.5)
    );
    let asked: Vec<String> = installed
        .transport
        .asked()
        .into_iter()
        .filter(|url| url.contains("open-meteo"))
        .collect();
    assert_eq!(asked.len(), 1, "{asked:?}");
    let calls = installed.calls(installed.weather, "current").await;
    assert_eq!(calls.len(), 1, "identical calls are one call: {calls:?}");
    assert!(
        calls[0]
            .message
            .starts_with("current called by automation w")
    );
    assert_eq!(calls[0].document_id, Some(workspace.document.as_uuid()));
    let result = workspace.schedule("w").await.last_result.unwrap();
    assert_eq!(result["result"], "ran", "{result}");
    assert_eq!(result["changed"], json!(["Report", "Temperature"]));

    // FR-AUTO-282, FR-PLUGIN-102: renaming the installed plugin updates the
    // catalog immediately while the stored automation keeps working on the next tick.
    let renamed = installed
        .plugins
        .update(
            installed.weather,
            UpdateRequest {
                name: Some("Office Weather".to_owned()),
                ..UpdateRequest::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(renamed.name, "Office Weather");
    assert_eq!(
        installed
            .plugins
            .catalog()
            .plugin(&installed.weather.to_string())
            .unwrap()
            .name,
        "Office Weather"
    );
    let second_run = workspace.next_run().await;
    assert_eq!(workspace.tick(second_run).await.failed, 0);
}

// FR-AUTO-132, FR-AUTO-136, FR-AUTO-138: a Call action makes its command
// once a run; the next action reads its answer by its name, and the run
// says which commands it made.
#[tokio::test]
async fn a_command_is_made_once_a_run_and_read_by_its_name() {
    let installed = installed().await;
    let workspace = Workspace::with_plugins(Some(installed.plugins.clone())).await;
    let author = workspace.member("ann", Some("editor")).await;
    let fixture_chip =
        planrs_automation::dsl::document::plugin_name(&installed.fixture.to_string());
    let counter = json!({
        "name": "Counter",
        "context": { "count": { "kind": "property", "name": "Count", "type": "integer" } },
        "when": [{ "kind": "schedule", "every_minutes": 60 }],
        "then": [
            { "kind": "call", "value": format!("{fixture_chip}.count()"), "as": "n" },
            { "kind": "set", "handle": "count", "value": "n" }
        ]
    });
    workspace
        .save_calling(author, "c", &counter, &installed.plugins.catalog())
        .await;
    let next_run = workspace.next_run().await;

    assert_eq!(workspace.tick(next_run).await.stored, 1);
    assert_eq!(
        workspace.property("Count").await,
        Some(json!({ "type": "integer", "value": 1 }))
    );
    let result = workspace.schedule("c").await.last_result.unwrap();
    assert_eq!(
        result["made"],
        json!([{ "installation_id": installed.fixture.to_string(), "function": "count", "args": [] }]),
        "{result}"
    );
    assert_eq!(
        workspace
            .tick(next_run + Duration::minutes(60))
            .await
            .stored,
        1
    );
    assert_eq!(
        workspace.property("Count").await,
        Some(json!({ "type": "integer", "value": 2 })),
        "one command a run"
    );
    assert_eq!(installed.calls(installed.fixture, "count").await.len(), 2);
}

// FR-AUTO-137, FR-PLUGIN-024, FR-AUTO-287: a run calling an installation that
// is off fails, naming the call, writes no document properties, and persists +
// relays its failed CRDT trace: from this tick on, as the tick reads the
// catalog again; and, with a catalog read before it was turned off (another
// server's change), when the call itself is refused.
#[tokio::test]
async fn a_run_calling_a_plugin_that_is_off_fails_and_writes_nothing() {
    let installed = installed().await;
    let workspace = Workspace::with_plugins(Some(installed.plugins.clone())).await;
    let author = workspace.member("ann", Some("editor")).await;
    workspace.home(author).await;
    let before = installed.plugins.catalog();
    workspace
        .save_calling(author, "w", &weather_report(installed.weather), &before)
        .await;
    let next_run = workspace.next_run().await;
    installed
        .plugins
        .update(
            installed.weather,
            UpdateRequest {
                enabled: Some(false),
                ..UpdateRequest::default()
            },
        )
        .await
        .unwrap();

    let mut subscriber = subscribe_updates(&workspace.state, workspace.document);
    assert_eq!(
        workspace.tick(next_run).await,
        Ticked {
            claimed: 1,
            stored: 1,
            failed: 1
        }
    );
    assert!(subscriber.try_recv().is_ok(), "failed trace relayed");
    // The run's failure names the part it is about first (`Action(0): `),
    // as every failure the automation language reports does.
    let result = workspace.schedule("w").await.last_result.unwrap();
    assert_eq!(result["result"], "failed");
    assert!(
        result["message"]
            .as_str()
            .unwrap()
            .ends_with("a missing plugin.current: this plugin is not installed or is off"),
        "{result}"
    );
    assert_eq!(workspace.property("Report").await, None);
    let summary = workspace.stored().await.automation_trace_summary("w");
    assert!(summary.last_run_errored);
    assert_eq!(summary.traces.len(), 1);
    assert_eq!(
        summary.traces[0].origin,
        planrs_automation::TraceOrigin::Server
    );
    assert_eq!(
        summary.traces[0].status,
        planrs_automation::TraceStatus::Failed
    );

    let later = next_run + Duration::minutes(60);
    let due = workspace.claim(later).await;
    let (run, stored) = run_one(&workspace.state, &due[0], later, &before)
        .await
        .unwrap();
    assert!(stored, "authorized failed run stores its CRDT trace");
    assert!(subscriber.try_recv().is_ok(), "second failed trace relayed");
    let AutomationResult::Failed { message } = run.result else {
        panic!("the run fails: {:?}", run.result);
    };
    assert_eq!(message, "Action(0): Weather.current: Weather is off");
    assert_eq!(message.matches("Weather.current").count(), 1, "named once");
    assert_eq!(workspace.property("Report").await, None);
    let summary = workspace.stored().await.automation_trace_summary("w");
    assert!(summary.last_run_errored);
    assert_eq!(summary.traces.len(), 2);
    assert_eq!(
        summary.traces[0].error.as_deref(),
        Some("Action(0): Weather.current: Weather is off")
    );
    assert!(
        installed
            .calls(installed.weather, "current")
            .await
            .is_empty()
    );
}

// FR-AUTO-137, FR-AUTO-287: a server with plugins off makes no call; the run
// fails, naming the call, writes no document properties, and persists + relays
// its failed CRDT trace.
#[tokio::test]
async fn a_run_reaching_a_plugin_call_fails_while_plugins_are_off() {
    let installed = installed().await;
    let catalog = installed.plugins.catalog();
    let workspace = Workspace::new().await;
    let author = workspace.member("ann", Some("editor")).await;
    workspace.home(author).await;
    workspace
        .save_calling(author, "w", &weather_report(installed.weather), &catalog)
        .await;
    let mut subscriber = subscribe_updates(&workspace.state, workspace.document);
    let next_run = workspace.next_run().await;
    let due = workspace.claim(next_run).await;
    let (run, stored) = run_one(&workspace.state, &due[0], next_run, &catalog)
        .await
        .unwrap();
    assert!(
        stored,
        "authorized PLUGINS_OFF failure stores its CRDT trace"
    );
    assert!(subscriber.try_recv().is_ok(), "PLUGINS_OFF trace relayed");
    assert_eq!(
        run.result,
        AutomationResult::Failed {
            message: format!("Weather.current: {PLUGINS_OFF}")
        }
    );
    assert_eq!(workspace.property("Report").await, None);
    let summary = workspace.stored().await.automation_trace_summary("w");
    assert!(summary.last_run_errored);
    assert_eq!(summary.traces.len(), 1);
    assert_eq!(
        summary.traces[0].origin,
        planrs_automation::TraceOrigin::Server
    );
    assert_eq!(
        summary.traces[0].trigger_kind,
        planrs_automation::TraceTriggerKind::Schedule
    );
    assert_eq!(
        summary.traces[0].status,
        planrs_automation::TraceStatus::Failed
    );
    assert_eq!(
        summary.traces[0].error.as_deref(),
        Some(format!("Weather.current: {PLUGINS_OFF}").as_str())
    );
    assert_eq!(summary.traces[0].steps.len(), 1);
    assert_eq!(
        summary.traces[0].steps[0].kind,
        planrs_automation::TraceStepKind::Call
    );
    assert_eq!(
        summary.traces[0].steps[0].status,
        planrs_automation::TraceStepStatus::Error
    );
    assert!(summary.traces[0].steps[0].input.is_some());
}

// FR-AUTO-274: per-automation concurrency policies (`single` FIFO queue default,
// `parallel` concurrent execution, and `abort_previous` cancelling in-flight runs).
struct GateTransport {
    fallback: Arc<FakeTransport>,
    in_flight: Arc<std::sync::atomic::AtomicUsize>,
    max_in_flight: Arc<std::sync::atomic::AtomicUsize>,
    entered: Arc<tokio::sync::Notify>,
    release: Arc<tokio::sync::Notify>,
    call_count: Arc<std::sync::atomic::AtomicUsize>,
    bodies: Arc<std::sync::Mutex<std::collections::VecDeque<String>>>,
}

#[async_trait::async_trait]
impl planrs_plugins::Transport for GateTransport {
    async fn send(
        &self,
        request: planrs_plugins::HttpRequest,
        grant: &planrs_plugins::Grant,
        limits: &planrs_plugins::TransportLimits,
    ) -> Result<planrs_plugins::HttpResponse, planrs_plugins::HttpFailure> {
        if !request.url.as_str().contains("api.open-meteo.com") {
            return self.fallback.send(request, grant, limits).await;
        }
        let call_index = self
            .call_count
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        let now_active = self
            .in_flight
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
            + 1;
        self.max_in_flight
            .fetch_max(now_active, std::sync::atomic::Ordering::SeqCst);
        let body = self
            .bodies
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or_else(|| OPEN_METEO.to_owned());
        self.entered.notify_waiters();
        // Hold the first request (and optional second request when testing parallel)
        // until the test releases the gate.
        if call_index == 0 || body.contains("HOLD") {
            self.release.notified().await;
        }
        self.in_flight
            .fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
        Ok(planrs_plugins::HttpResponse {
            status: 200,
            headers: Vec::new(),
            body: body.replace("HOLD", "").into_bytes(),
        })
    }
}

async fn installed_with_gate(bodies: Vec<String>) -> (Arc<Plugins>, Arc<GateTransport>, Uuid) {
    let fallback = Arc::new(FakeTransport::default());
    let index = index_bytes(&sha256_hex(FIXTURE));
    fallback.put(INDEX_URL, index);
    fallback.put("https://plugins.test/fixture.wasm", FIXTURE);
    let gate = Arc::new(GateTransport {
        fallback,
        in_flight: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
        max_in_flight: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
        entered: Arc::new(tokio::sync::Notify::new()),
        release: Arc::new(tokio::sync::Notify::new()),
        call_count: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
        bodies: Arc::new(std::sync::Mutex::new(bodies.into())),
    });
    let plugins = Arc::new(
        Plugins::new(
            Arc::new(InMemoryPluginRepository::new()),
            gate.clone(),
            Some(SecretKey::parse(&SecretKey::generate_base64()).unwrap()),
            true,
        )
        .unwrap()
        .publishing_catalog(false),
    );
    let example = plugins
        .add_index(
            AddIndexRequest {
                url: format!(
                    "file://{}/plugins/index/index.json",
                    env!("CARGO_MANIFEST_DIR")
                ),
            },
            None,
        )
        .await
        .unwrap();
    let weather = plugins
        .install(
            serde_json::from_value(json!({
                "index_id": example.id,
                "plugin_id": "planrs-examples.weather",
                "version": "0.1.0",
                "name": "Weather",
                "settings": { "cache_minutes": 0 },
            }))
            .unwrap(),
            None,
        )
        .await
        .unwrap();
    (plugins, gate, weather.id)
}

fn weather_with_concurrency(weather_id: Uuid, policy: &str) -> Value {
    let mut def = weather_report(weather_id);
    def["concurrency"] = json!(policy);
    def
}

// FR-AUTO-274
#[tokio::test]
async fn server_concurrency_single_queues_overlapping_runs_fifo() {
    let (plugins, gate, weather_id) = installed_with_gate(vec![
        OPEN_METEO.to_owned(),
        OPEN_METEO.replace("21.5", "24.5"),
    ])
    .await;
    let workspace = Workspace::with_plugins(Some(plugins.clone())).await;
    let author = workspace.member("ann", Some("editor")).await;
    workspace.home(author).await;
    workspace
        .save_calling(
            author,
            "w",
            &weather_with_concurrency(weather_id, "single"),
            &plugins.catalog(),
        )
        .await;
    let t1 = workspace.next_run().await;
    let t2 = t1 + Duration::minutes(60);

    let entered = gate.entered.notified();
    let s1 = workspace.state.clone();
    let h1 = tokio::spawn(async move { run_due_automations(&s1, t1).await });
    entered.await;

    // Start overlapping tick 2 while tick 1 is blocked inside Open-Meteo call.
    let s2 = workspace.state.clone();
    let h2 = tokio::spawn(async move { run_due_automations(&s2, t2).await });
    tokio::task::yield_now().await;
    tokio::time::sleep(std::time::Duration::from_millis(25)).await;
    // Strictly serialized: run 2 must wait until run 1 finishes!
    assert_eq!(
        gate.max_in_flight.load(std::sync::atomic::Ordering::SeqCst),
        1
    );
    assert_eq!(gate.call_count.load(std::sync::atomic::Ordering::SeqCst), 1);

    gate.release.notify_waiters();
    let (r1, r2) = tokio::join!(h1, h2);
    assert_eq!(r1.unwrap().stored, 1);
    assert_eq!(r2.unwrap().stored, 1);
    assert_eq!(
        gate.max_in_flight.load(std::sync::atomic::Ordering::SeqCst),
        1
    );
    assert_eq!(gate.call_count.load(std::sync::atomic::Ordering::SeqCst), 2);
    assert_eq!(
        workspace.property("Temperature").await.unwrap()["value"],
        json!(24.5)
    );
}

// FR-AUTO-274
#[tokio::test]
async fn server_concurrency_parallel_runs_overlapping_executions_concurrently() {
    let (plugins, gate, weather_id) = installed_with_gate(vec![
        format!("HOLD{OPEN_METEO}"),
        format!("HOLD{}", OPEN_METEO.replace("21.5", "28.0")),
    ])
    .await;
    let workspace = Workspace::with_plugins(Some(plugins.clone())).await;
    let author = workspace.member("ann", Some("editor")).await;
    workspace.home(author).await;
    workspace
        .save_calling(
            author,
            "w",
            &weather_with_concurrency(weather_id, "parallel"),
            &plugins.catalog(),
        )
        .await;
    let t1 = workspace.next_run().await;
    let t2 = t1 + Duration::minutes(60);

    let e1 = gate.entered.notified();
    let s1 = workspace.state.clone();
    let h1 = tokio::spawn(async move { run_due_automations(&s1, t1).await });
    e1.await;

    let e2 = gate.entered.notified();
    let s2 = workspace.state.clone();
    let h2 = tokio::spawn(async move { run_due_automations(&s2, t2).await });
    e2.await;

    // Both runs are inside the plugin HTTP call concurrently!
    assert_eq!(
        gate.max_in_flight.load(std::sync::atomic::Ordering::SeqCst),
        2
    );
    gate.release.notify_waiters();
    let (r1, r2) = tokio::join!(h1, h2);
    assert_eq!(r1.unwrap().failed, 0);
    assert_eq!(r2.unwrap().failed, 0);
}

// FR-AUTO-274
#[tokio::test]
async fn server_concurrency_abort_previous_cancels_in_flight_run_and_prevents_stale_writes() {
    let (plugins, gate, weather_id) = installed_with_gate(vec![
        OPEN_METEO.replace("21.5", "11.0"),
        OPEN_METEO.replace("21.5", "33.5"),
    ])
    .await;
    let workspace = Workspace::with_plugins(Some(plugins.clone())).await;
    let author = workspace.member("ann", Some("editor")).await;
    workspace.home(author).await;
    workspace
        .save_calling(
            author,
            "w",
            &weather_with_concurrency(weather_id, "abort_previous"),
            &plugins.catalog(),
        )
        .await;
    let t1 = workspace.next_run().await;
    let t2 = t1 + Duration::minutes(60);

    let e1 = gate.entered.notified();
    let s1 = workspace.state.clone();
    let h1 = tokio::spawn(async move { run_due_automations(&s1, t1).await });
    e1.await;

    // Trigger newer run while run 1 is still awaiting Open-Meteo -> run 1 aborts immediately!
    let r2 = run_due_automations(&workspace.state, t2).await;
    assert_eq!(r2.stored, 1);
    assert_eq!(r2.failed, 0);

    // Run 1 ends promptly without releasing the gate and records failure without writing stale 11.0.
    let r1 = h1.await.unwrap();
    assert_eq!(r1.stored, 0);
    assert_eq!(r1.failed, 1);
    assert_eq!(
        workspace.property("Temperature").await.unwrap()["value"],
        json!(33.5)
    );
    // FR-AUTO-274, FR-AUTO-287: aborted run 1 writes zero traces to the CRDT; only run 2's trace exists.
    let traces = workspace.stored().await.automation_trace_summary("w");
    assert_eq!(traces.traces.len(), 1);
    assert_eq!(traces.traces[0].started_at, t2.timestamp_millis());
    assert_eq!(traces.traces[0].status, planrs_automation::TraceStatus::Ran);
    assert!(!traces.last_run_errored);
    // Verify the aborted constant is used (and release gate cleanly).
    gate.release.notify_waiters();
    assert!(!ABORTED_BY_NEWER_RUN.is_empty());
}

// FR-AUTO-275, FR-AUTO-276, FR-AUTO-277: full Healthiness change -> condition
// -> action flow through projection, trigger dispatch, WS relay, and run record.
#[tokio::test]
async fn plugin_trigger_healthiness_change_condition_action_runs_end_to_end() {
    use planrs_automation::dsl::Type;
    use planrs_automation::plugins::{CatalogPlugin, PluginTrigger};
    use std::collections::BTreeMap;

    let hc_id = Uuid::now_v7();
    let hc_id_str = hc_id.to_string();
    let catalog = PluginCatalog {
        plugins: vec![CatalogPlugin {
            id: hc_id_str.clone(),
            name: "Healthcheck Monitor".to_owned(),
            summary: "Monitors endpoints".to_owned(),
            functions: Vec::new(),
            triggers: vec![PluginTrigger {
                name: "health_changed".to_owned(),
                wit_name: "health-changed".to_owned(),
                about: "Endpoint health changed".to_owned(),
                params: vec![planrs_automation::plugins::PluginParam {
                    name: "target".to_owned(),
                    ty: Type::String,
                    about: "Endpoint URL to monitor.".to_owned(),
                }],
                payload: Type::Record {
                    fields: BTreeMap::from([
                        ("target".to_owned(), Type::String),
                        ("healthy".to_owned(), Type::Boolean),
                        ("error".to_owned(), Type::String),
                    ]),
                },
                fields: BTreeMap::new(),
            }],
        }],
    };
    planrs_automation::plugins::set_catalog(catalog.clone());

    let workspace = Workspace::new().await;
    let author = workspace.member("ann", Some("editor")).await;
    let page = workspace.document.to_string();
    let mut url_id = String::new();
    let mut status_id = String::new();
    let mut error_id = String::new();
    workspace
        .save(author, |doc| {
            url_id = doc
                .create_property(
                    &page,
                    "ServiceURL",
                    &json!({ "type": "string", "value": "https://api.example.com/health" }),
                    0,
                )
                .unwrap();
            status_id = doc
                .create_property(
                    &page,
                    "Status",
                    &json!({ "type": "string", "value": "Healthy" }),
                    1,
                )
                .unwrap();
            error_id = doc
                .create_property(
                    &page,
                    "LastError",
                    &json!({ "type": "string", "value": "" }),
                    2,
                )
                .unwrap();
        })
        .await;

    let on_header = format!(
        "<expression v=\"1\"><plugin id=\"{hc_id}\"/>.health_changed(<value doc=\"{page}\" property=\"{url_id}\"/>)</expression>"
    );
    let down_definition = json!({
        "name": "Mark Degraded",
        "enabled": true,
        "rules": [
            {
                "on": on_header,
                "if": ["<expression v=\"1\">trigger.healthy == false</expression>"],
                "then": [
                    {
                        "kind": "set",
                        "target": { "value": { "doc": page, "property": status_id } },
                        "value": "<expression v=\"1\">\"Degraded\"</expression>"
                    },
                    {
                        "kind": "set",
                        "target": { "value": { "doc": page, "property": error_id } },
                        "value": "<expression v=\"1\">trigger.error</expression>"
                    }
                ]
            }
        ]
    });
    let up_definition = json!({
        "name": "Mark Healthy",
        "enabled": true,
        "rules": [
            {
                "on": on_header,
                "if": ["<expression v=\"1\">trigger.healthy == true</expression>"],
                "then": [
                    {
                        "kind": "set",
                        "target": { "value": { "doc": page, "property": status_id } },
                        "value": "<expression v=\"1\">\"Healthy\"</expression>"
                    },
                    {
                        "kind": "set",
                        "target": { "value": { "doc": page, "property": error_id } },
                        "value": "<expression v=\"1\">\"\"</expression>"
                    }
                ]
            }
        ]
    });

    workspace
        .save_calling(author, "hc_down", &down_definition, &catalog)
        .await;
    workspace
        .save_calling(author, "hc_up", &up_definition, &catalog)
        .await;

    // Projected into document_automations with plugin_triggers, dynamic subscription, and NO schedule_error.
    let schedule = workspace.schedule("hc_down").await;
    assert_eq!(
        schedule.plugin_triggers,
        vec![format!("{hc_id}.health_changed")]
    );
    assert_eq!(schedule.next_run_at, None);
    assert_eq!(schedule.schedule_error, None);
    let active_subs = workspace
        .state
        .dependencies
        .document_repository
        .list_plugin_trigger_subscriptions(&hc_id_str)
        .await
        .unwrap();
    assert_eq!(
        active_subs,
        vec![planrs_plugins::TriggerSubscription {
            trigger: "health_changed".to_owned(),
            inputs_json: r#"{"target":"https://api.example.com/health"}"#.to_owned(),
        }]
    );

    // Scheduled tick does NOT claim plugin-trigger-only automations.
    let now = Utc::now();
    let scheduled_tick = run_due_automations(&workspace.state, now).await;
    assert_eq!(scheduled_tick.claimed, 0);

    // Subscribe to WebSocket updates to confirm live broadcast on plugin trigger.
    let mut updates = subscribe_updates(&workspace.state, workspace.document);

    // 0. Unrelated target URL claims zero automations (FR-AUTO-280).
    let unrelated = dispatch_plugin_trigger_now(
        &workspace.state,
        &hc_id_str,
        "health_changed",
        r#"{"target":"https://other.example.com/health"}"#,
        &json!({
            "target": "https://other.example.com/health",
            "healthy": false,
            "error": "HTTP 503"
        }),
        now,
    )
    .await;
    assert_eq!(unrelated.claimed, 0);

    // 1. Endpoint becomes unhealthy -> hc_down fires and writes; hc_up condition is false.
    let target_inputs = r#"{"target":"https://api.example.com/health"}"#;
    let down = dispatch_plugin_trigger_now(
        &workspace.state,
        &hc_id_str,
        "health_changed",
        target_inputs,
        &json!({
            "target": "https://api.example.com/health",
            "healthy": false,
            "error": "HTTP 503"
        }),
        now,
    )
    .await;
    assert_eq!(down.claimed, 2);
    assert_eq!(
        down.stored, 2,
        "both ran and skipped plugin runs persist traces"
    );
    assert_eq!(down.failed, 0);
    assert_eq!(
        workspace.property("Status").await.unwrap()["value"],
        json!("Degraded")
    );
    assert_eq!(
        workspace.property("LastError").await.unwrap()["value"],
        json!("HTTP 503")
    );
    assert!(
        updates.try_recv().is_ok(),
        "first update relayed to live subscribers"
    );
    assert!(
        updates.try_recv().is_ok(),
        "second update relayed to live subscribers"
    );
    let stored_after_down = workspace.stored().await;
    let hc_down_traces = stored_after_down.automation_trace_summary("hc_down");
    assert_eq!(hc_down_traces.traces.len(), 1);
    assert_eq!(
        hc_down_traces.traces[0].origin,
        planrs_automation::TraceOrigin::Server
    );
    assert_eq!(
        hc_down_traces.traces[0].trigger_kind,
        planrs_automation::TraceTriggerKind::Plugin
    );
    assert_eq!(
        hc_down_traces.traces[0].status,
        planrs_automation::TraceStatus::Ran
    );
    let hc_up_traces = stored_after_down.automation_trace_summary("hc_up");
    assert_eq!(hc_up_traces.traces.len(), 1);
    assert_eq!(
        hc_up_traces.traces[0].trigger_kind,
        planrs_automation::TraceTriggerKind::Plugin
    );
    assert_eq!(
        hc_up_traces.traces[0].status,
        planrs_automation::TraceStatus::Skipped
    );
    let recorded = workspace.schedule("hc_down").await;
    assert!(recorded.last_run_at.is_some());
    assert_eq!(recorded.last_result.unwrap()["result"], json!("rules"));

    // 2. Endpoint recovers after plugin rename -> hc_up still fires and writes (FR-AUTO-282).
    let mut renamed_catalog = catalog.clone();
    renamed_catalog.plugins[0].name = "Production Health Monitor".to_owned();
    planrs_automation::plugins::set_catalog(renamed_catalog);
    let up = dispatch_plugin_trigger_now(
        &workspace.state,
        &hc_id_str,
        "health_changed",
        target_inputs,
        &json!({
            "target": "https://api.example.com/health",
            "healthy": true,
            "error": ""
        }),
        now + Duration::seconds(30),
    )
    .await;
    assert_eq!(up.claimed, 2);
    assert_eq!(
        up.stored, 2,
        "both ran and skipped plugin runs persist traces"
    );
    assert_eq!(up.failed, 0);
    assert_eq!(
        workspace.property("Status").await.unwrap()["value"],
        json!("Healthy")
    );
    assert_eq!(
        workspace.property("LastError").await.unwrap()["value"],
        json!("")
    );
    let stored_after_up = workspace.stored().await;
    assert_eq!(
        stored_after_up.automation_trace_summary("hc_up").traces[0].status,
        planrs_automation::TraceStatus::Ran
    );
    assert_eq!(
        stored_after_up.automation_trace_summary("hc_down").traces[0].status,
        planrs_automation::TraceStatus::Skipped
    );

    // 2b. Updating the page property ServiceURL dynamically updates active subscriptions (FR-AUTO-280).
    workspace
        .save(author, |doc| {
            doc.set_property_value(
                &url_id,
                &json!({ "type": "string", "value": "https://v2.example.com/health" }),
            )
            .unwrap();
        })
        .await;
    let updated_subs = workspace
        .state
        .dependencies
        .document_repository
        .list_plugin_trigger_subscriptions(&hc_id_str)
        .await
        .unwrap();
    assert_eq!(
        updated_subs,
        vec![planrs_plugins::TriggerSubscription {
            trigger: "health_changed".to_owned(),
            inputs_json: r#"{"target":"https://v2.example.com/health"}"#.to_owned(),
        }]
    );

    // 3. Revoking author write access prevents writes and records failure (FR-AUTO-277).
    workspace.grant(author, "viewer").await;
    let denied = dispatch_plugin_trigger_now(
        &workspace.state,
        &hc_id_str,
        "health_changed",
        r#"{"target":"https://v2.example.com/health"}"#,
        &json!({
            "target": "https://v2.example.com/health",
            "healthy": false,
            "error": "timeout"
        }),
        now + Duration::seconds(60),
    )
    .await;
    assert_eq!(denied.claimed, 2);
    assert_eq!(denied.stored, 0);
    assert_eq!(denied.failed, 2);
    assert_eq!(
        workspace.property("Status").await.unwrap()["value"],
        json!("Healthy")
    );
    // FR-AUTO-022, FR-AUTO-287: unauthorized plugin trigger runs write zero traces to CRDT.
    let stored_after_denied = workspace.stored().await;
    assert_eq!(
        stored_after_denied
            .automation_trace_summary("hc_down")
            .traces
            .len(),
        2
    );
    assert_eq!(
        stored_after_denied
            .automation_trace_summary("hc_up")
            .traces
            .len(),
        2
    );
}

// FR-AUTO-287: authorized scheduled runs persist and relay CRDT execution
// traces on Skipped, no-op Ran, in-engine expression failure, and guarded write
// failure (rolling back partial writes so zero document properties change).
#[tokio::test]
async fn server_trace_records_skipped_noop_in_engine_and_guarded_write_failures() {
    use planrs_automation::{
        TraceOrigin, TraceStatus, TraceStepKind, TraceStepStatus, TraceTriggerKind,
    };

    let workspace = Workspace::new().await;
    let author = workspace.member("ann", Some("editor")).await;
    workspace
        .save(author, |doc| {
            doc.add_block(&json!({ "id": "cl1", "type": "checklist" }), None, None)
                .unwrap();
            doc.add_block(
                &json!({
                    "id": "e1",
                    "type": "entry",
                    "checked": false,
                    "label": "Task",
                    "indent": 0
                }),
                None,
                Some("cl1"),
            )
            .unwrap();
            doc.create_property(
                &workspace.document.to_string(),
                "Flag",
                &json!({ "type": "boolean", "value": false }),
                1,
            )
            .unwrap();
            doc.create_property(
                &workspace.document.to_string(),
                "Fixed",
                &json!({ "type": "string", "value": "same" }),
                2,
            )
            .unwrap();
            doc.set_automation(
                "skip_me",
                &json!({
                    "name": "Skip me",
                    "context": {
                        "flag": { "kind": "property", "name": "Flag", "type": "boolean" },
                        "out": { "kind": "property", "name": "SkippedOut", "type": "string" }
                    },
                    "when": [{ "kind": "schedule", "every_minutes": 60 }],
                    "if": ["flag == true"],
                    "then": [{ "kind": "set", "handle": "out", "value": "\"written\"" }]
                }),
            )
            .unwrap();
            doc.set_automation(
                "noop_me",
                &json!({
                    "name": "No-op",
                    "context": {
                        "fixed": { "kind": "property", "name": "Fixed", "type": "string" }
                    },
                    "when": [{ "kind": "schedule", "every_minutes": 60 }],
                    "then": [{ "kind": "set", "handle": "fixed", "value": "\"same\"" }]
                }),
            )
            .unwrap();
            doc.set_automation(
                "div_zero",
                &json!({
                    "name": "Divide by zero",
                    "context": {
                        "n": { "kind": "property", "name": "DivOut", "type": "integer" }
                    },
                    "when": [{ "kind": "schedule", "every_minutes": 60 }],
                    "then": [{ "kind": "set", "handle": "n", "value": "1 / 0" }]
                }),
            )
            .unwrap();
            doc.set_automation(
                "bad_write",
                &json!({
                    "name": "Guarded write failure",
                    "context": {
                        "first": { "kind": "property", "name": "First", "type": "string" },
                        "task": {
                            "kind": "object",
                            "fields": {
                                "checked": { "name": "checked", "block": "e1", "type": "string" }
                            },
                            "source": { "kind": "entry", "label": "Task" }
                        }
                    },
                    "when": [{ "kind": "schedule", "every_minutes": 60 }],
                    "then": [
                        { "kind": "set", "handle": "first", "value": "\"should-rollback\"" },
                        { "kind": "set", "handle": "task.checked", "value": "\"not-a-bool\"" }
                    ]
                }),
            )
            .unwrap();
        })
        .await;

    let mut subscriber = subscribe_updates(&workspace.state, workspace.document);
    let due = workspace.schedule("skip_me").await.next_run_at.unwrap() + Duration::seconds(5);
    assert_eq!(
        workspace.tick(due).await,
        Ticked {
            claimed: 4,
            stored: 4,
            failed: 2,
        }
    );

    // Every authorized terminal outcome relays a CRDT delta over WebSocket.
    for _ in 0..4 {
        assert!(subscriber.try_recv().is_ok(), "trace update relayed");
    }

    // Zero unauthorized/partial content writes across all four runs.
    assert_eq!(workspace.property("SkippedOut").await, None);
    assert_eq!(
        workspace.property("Fixed").await,
        Some(json!({ "type": "string", "value": "same" }))
    );
    assert_eq!(workspace.property("DivOut").await, None);
    assert_eq!(
        workspace.property("First").await,
        None,
        "guarded write failure rolls back earlier action writes"
    );

    let stored = workspace.stored().await;

    let skipped = stored.automation_trace_summary("skip_me");
    assert_eq!(skipped.traces.len(), 1);
    assert!(!skipped.last_run_errored);
    assert_eq!(skipped.traces[0].origin, TraceOrigin::Server);
    assert_eq!(skipped.traces[0].trigger_kind, TraceTriggerKind::Schedule);
    assert_eq!(skipped.traces[0].status, TraceStatus::Skipped);

    let noop = stored.automation_trace_summary("noop_me");
    assert_eq!(noop.traces.len(), 1);
    assert!(!noop.last_run_errored);
    assert_eq!(noop.traces[0].status, TraceStatus::Ran);

    let div_zero = stored.automation_trace_summary("div_zero");
    assert_eq!(div_zero.traces.len(), 1);
    assert!(div_zero.last_run_errored);
    assert_eq!(div_zero.traces[0].status, TraceStatus::Failed);
    assert!(div_zero.traces[0].error.is_some());

    let bad_write = stored.automation_trace_summary("bad_write");
    assert_eq!(bad_write.traces.len(), 1);
    assert!(bad_write.last_run_errored);
    assert_eq!(bad_write.traces[0].status, TraceStatus::Failed);
    assert!(
        bad_write.traces[0]
            .steps
            .iter()
            .any(|step| step.kind == TraceStepKind::Write && step.status == TraceStepStatus::Error),
        "guarded write failure records a failing Write step: {:?}",
        bad_write.traces[0].steps
    );
}

// FR-AUTO-287: authorized out-of-CRDT server failures (`PAGE_CHANGED` and
// `MAX_PLUGIN_CALLS`) persist and relay failed CRDT traces while making zero
// document property mutations.
#[tokio::test]
async fn server_out_of_crdt_failures_record_traces_for_page_changed_and_max_plugin_calls() {
    use planrs_automation::{
        TraceOrigin, TraceStatus, TraceStepKind, TraceStepStatus, TraceTriggerKind,
    };

    // 1. `PAGE_CHANGED`: command's argument changes while a later plugin call is in flight.
    let (plugins, gate, weather_id) = installed_with_gate(vec![OPEN_METEO.to_owned()]).await;
    let tests_index = plugins
        .add_index(
            AddIndexRequest {
                url: INDEX_URL.to_owned(),
            },
            None,
        )
        .await
        .unwrap();
    let fixture = plugins
        .install(
            serde_json::from_value(json!({
                "index_id": tests_index.id,
                "plugin_id": "planrs-test.fixture",
                "version": "0.1.0",
                "name": "Fixture",
            }))
            .unwrap(),
            None,
        )
        .await
        .unwrap();
    plugins.refresh_catalog().await.unwrap();

    let workspace = Workspace::with_plugins(Some(plugins.clone())).await;
    let author = workspace.member("ann", Some("editor")).await;
    workspace.home(author).await;
    let mut note_id = String::new();
    workspace
        .save(author, |doc| {
            note_id = doc
                .create_property(
                    &workspace.document.to_string(),
                    "Note",
                    &json!({ "type": "string", "value": "v1" }),
                    2,
                )
                .unwrap();
        })
        .await;
    let fixture_chip = planrs_automation::dsl::document::plugin_name(&fixture.id.to_string());
    let weather_chip = planrs_automation::dsl::document::plugin_name(&weather_id.to_string());
    let changing_cmd = json!({
        "name": "Changing command",
        "context": {
            "home": { "kind": "property", "name": "Home", "type": "coordinates" },
            "note": { "kind": "property", "name": "Note", "type": "string" },
            "report": { "kind": "property", "name": "Report", "type": "string" }
        },
        "when": [{ "kind": "schedule", "every_minutes": 60 }],
        "then": [
            { "kind": "call", "value": format!("{fixture_chip}.shout(note)") },
            { "kind": "set", "handle": "report", "value": format!("{weather_chip}.current(home).summary") }
        ]
    });
    workspace
        .save_calling(author, "page_changed", &changing_cmd, &plugins.catalog())
        .await;

    let mut subscriber = subscribe_updates(&workspace.state, workspace.document);
    let due = workspace.next_run().await;
    let entered = gate.entered.notified();
    let state_clone = workspace.state.clone();
    let handle = tokio::spawn(async move { run_due_automations(&state_clone, due).await });
    entered.await;

    // While round 2 awaits Open-Meteo, mutate `Note` so round 3 would re-issue `shout` with new args.
    workspace
        .save(author, |doc| {
            doc.set_property_value(&note_id, &json!({ "type": "string", "value": "v2" }))
                .unwrap();
        })
        .await;
    // Drain the `Note` update from the subscriber so we assert specifically on the trace update next.
    assert!(subscriber.try_recv().is_ok());
    gate.release.notify_waiters();

    assert_eq!(
        handle.await.unwrap(),
        Ticked {
            claimed: 1,
            stored: 1,
            failed: 1,
        }
    );
    assert!(subscriber.try_recv().is_ok(), "PAGE_CHANGED trace relayed");
    assert_eq!(workspace.property("Report").await, None);
    let summary = workspace
        .stored()
        .await
        .automation_trace_summary("page_changed");
    assert!(summary.last_run_errored);
    assert_eq!(summary.traces.len(), 1);
    assert_eq!(summary.traces[0].origin, TraceOrigin::Server);
    assert_eq!(summary.traces[0].trigger_kind, TraceTriggerKind::Schedule);
    assert_eq!(summary.traces[0].status, TraceStatus::Failed);
    assert_eq!(
        summary.traces[0].error.as_deref(),
        Some(format!("Fixture.shout: {PAGE_CHANGED}").as_str())
    );
    assert_eq!(summary.traces[0].steps[0].kind, TraceStepKind::Call);
    assert_eq!(summary.traces[0].steps[0].status, TraceStepStatus::Error);

    // 2. `MAX_PLUGIN_CALLS`: exceeding the per-run call cap persists + relays a failed trace.
    let installed = installed().await;
    let workspace = Workspace::with_plugins(Some(installed.plugins.clone())).await;
    let author = workspace.member("ann", Some("editor")).await;
    let chip = planrs_automation::dsl::document::plugin_name(&installed.fixture.to_string());
    let max_calls = planrs_automation::plugins::MAX_PLUGIN_CALLS;
    let calls = (0..=max_calls)
        .map(|i| format!("{chip}.parse(\"call-{i}\")"))
        .collect::<Vec<_>>()
        .join(", ");
    let too_many = json!({
        "name": "Too many calls",
        "context": { "out": { "kind": "property", "name": "Out", "type": "integer" } },
        "when": [{ "kind": "schedule", "every_minutes": 60 }],
        "then": [{ "kind": "set", "handle": "out", "value": format!("[{calls}].len()") }]
    });
    workspace
        .save_calling(author, "too_many", &too_many, &installed.plugins.catalog())
        .await;

    let mut subscriber = subscribe_updates(&workspace.state, workspace.document);
    let due = workspace.next_run().await;
    assert_eq!(
        workspace.tick(due).await,
        Ticked {
            claimed: 1,
            stored: 1,
            failed: 1,
        }
    );
    assert!(
        subscriber.try_recv().is_ok(),
        "MAX_PLUGIN_CALLS trace relayed"
    );
    assert_eq!(workspace.property("Out").await, None);
    let summary = workspace
        .stored()
        .await
        .automation_trace_summary("too_many");
    assert!(summary.last_run_errored);
    assert_eq!(summary.traces.len(), 1);
    assert_eq!(summary.traces[0].origin, TraceOrigin::Server);
    assert_eq!(summary.traces[0].status, TraceStatus::Failed);
    let expected_cap = format!("at most {max_calls} plugin calls");
    assert!(
        summary.traces[0]
            .error
            .as_deref()
            .is_some_and(|msg| msg.contains(&expected_cap)),
        "{:?}",
        summary.traces[0].error
    );
}

// FR-AUTO-289: multi-round server plugin calls record real measured plugin call
// latencies in the terminal CRDT trace waterfall.
#[tokio::test]
async fn server_plugin_call_records_real_measured_latency_in_trace() {
    use planrs_automation::{TraceOrigin, TraceStatus};

    let (plugins, gate, weather_id) = installed_with_gate(vec![OPEN_METEO.to_owned()]).await;
    let workspace = Workspace::with_plugins(Some(plugins.clone())).await;
    let author = workspace.member("ann", Some("editor")).await;
    workspace.home(author).await;
    workspace
        .save_calling(author, "w", &weather_report(weather_id), &plugins.catalog())
        .await;

    let due = workspace.next_run().await;
    let entered = gate.entered.notified();
    let state_clone = workspace.state.clone();
    let handle = tokio::spawn(async move { run_due_automations(&state_clone, due).await });
    entered.await;
    tokio::time::sleep(std::time::Duration::from_millis(35)).await;
    gate.release.notify_waiters();

    assert_eq!(
        handle.await.unwrap(),
        Ticked {
            claimed: 1,
            stored: 1,
            failed: 0,
        }
    );
    let summary = workspace.stored().await.automation_trace_summary("w");
    assert_eq!(summary.traces.len(), 1);
    let trace = &summary.traces[0];
    assert_eq!(trace.origin, TraceOrigin::Server);
    assert_eq!(trace.status, TraceStatus::Ran);
    assert!(
        trace.duration_us >= 20_000,
        "expected trace duration_us to reflect >=20ms plugin latency, got {}us ({:?})",
        trace.duration_us,
        trace.steps
    );
    let max_step_duration = trace
        .steps
        .iter()
        .map(|step| step.duration_us)
        .max()
        .unwrap_or(0);
    assert!(
        max_step_duration >= 20_000,
        "expected plugin call step duration_us >= 20_000us, got {max_step_duration}us ({:?})",
        trace.steps
    );
    for pair in trace.steps.windows(2) {
        assert!(
            pair[1].started_offset_us >= pair[0].started_offset_us,
            "waterfall offsets must be monotonically non-decreasing: {:?}",
            trace.steps
        );
    }
}

// FR-AUTO-285: cloning a document (both `clone_document_with_id` and batch
// cloning) starts the clone with an empty automation trace ledger while keeping
// its automations and properties; recording a trace for a deleted automation
// writes nothing.
#[tokio::test]
async fn cloning_strips_automation_traces_and_deleted_automation_rejects_orphan_traces() {
    use crate::ports::repository::{DocumentBatchEntry, DocumentRepository as _};
    use planrs_automation::{
        AutomationTrace, TRACE_SCHEMA_VERSION, TraceOrigin, TraceStatus, TraceTriggerKind,
    };

    let workspace = Workspace::new().await;
    let author = workspace.member("ann", Some("editor")).await;
    workspace.save_automation(author, "stamp", &stamp(60)).await;
    let due = workspace.next_run().await;
    assert_eq!(workspace.tick(due).await.stored, 1);
    assert_eq!(
        workspace
            .stored()
            .await
            .automation_trace_summary("stamp")
            .traces
            .len(),
        1
    );

    // 1. Direct `clone_document_with_id` strips traces while preserving properties & automations.
    let copy_id = DocumentId::new();
    workspace
        .documents
        .clone_document_with_id(workspace.document, copy_id, &json!({}))
        .await
        .unwrap()
        .unwrap();
    let copy_doc = workspace
        .documents
        .load_document(copy_id)
        .await
        .unwrap()
        .unwrap()
        .into_document();
    assert!(
        copy_doc.automation_traces().is_empty(),
        "cloned document must start with an empty trace ledger"
    );
    assert_eq!(copy_doc.automations().len(), 1);
    assert!(copy_doc.get_properties().unwrap().contains_key("Stamp"));

    // 2. Batch clone via `apply_document_batch` also strips traces.
    let batch_copy_id = DocumentId::new();
    workspace
        .state
        .dependencies
        .document_batch_writer
        .apply_document_batch(
            author,
            &[DocumentBatchEntry {
                id: batch_copy_id,
                source: Some(workspace.document),
                properties: json!({}),
                update: None,
                relations: Vec::new(),
                uploaded_blob: None,
            }],
        )
        .await
        .unwrap();
    let batch_copy_doc = workspace
        .documents
        .load_document(batch_copy_id)
        .await
        .unwrap()
        .unwrap()
        .into_document();
    assert!(
        batch_copy_doc.automation_traces().is_empty(),
        "batch-cloned document must start with an empty trace ledger"
    );
    assert_eq!(batch_copy_doc.automations().len(), 1);

    // 3. Removing an automation clears its traces and blocks orphan server trace writes.
    workspace
        .save(author, |doc| {
            assert!(doc.remove_automation("stamp"));
        })
        .await;
    assert!(workspace.stored().await.automation_traces().is_empty());
    let orphan = AutomationTrace {
        v: TRACE_SCHEMA_VERSION,
        run_id: String::new(),
        automation_id: "stamp".to_owned(),
        origin: TraceOrigin::Server,
        trigger_kind: TraceTriggerKind::Schedule,
        status: TraceStatus::Failed,
        started_at: due.timestamp_millis(),
        duration_us: 10,
        error: Some("late failure".to_owned()),
        truncated: false,
        steps: Vec::new(),
    };
    let outcome = workspace
        .documents
        .record_automation_trace(workspace.document, author, "stamp", &orphan)
        .await
        .unwrap()
        .unwrap();
    assert!(matches!(
        outcome,
        crate::ports::repository::UpdateOutcome::Unchanged { .. }
    ));
    assert!(workspace.stored().await.automation_traces().is_empty());
}

// FR-AUTO-306: static poll deadlines project to `next_run_at`, fire once on
// the server (closing the poll + posting a comment attributed to the author),
// suppress firing when manually closed, do not fire retroactively when first
// learnt or reopened after expiry, and re-arm when extended to a new future time.
#[tokio::test]
async fn poll_deadline_static_fires_once_and_respects_close_reopen_and_extend() {
    use planrs_automation::{TraceOrigin, TraceStatus, TraceTriggerKind};
    const POLL: &str = "22222222-2222-4222-8222-222222222291";
    const COMMENTS: &str = "33333333-3333-4333-8333-333333333391";

    let workspace = Workspace::new().await;
    let author = workspace.member("ann", Some("editor")).await;
    let page = workspace.document.to_string();

    let t1 = Utc::now() + Duration::minutes(10);
    let t1_iso = planrs_automation::format_poll_deadline_utc(t1.timestamp_millis()).unwrap();

    workspace
        .save(author, |doc| {
            doc.add_block(
                &json!({
                    "id": POLL,
                    "type": "poll",
                    "poll": { "question": "Ship Friday?", "deadline": t1_iso }
                }),
                None,
                None,
            )
            .unwrap();
            doc.add_block(
                &json!({ "id": COMMENTS, "type": "comments", "comments": {} }),
                None,
                None,
            )
            .unwrap();
            let poll_chip = format!(r#"<value block="{POLL}" doc="{page}"/>"#);
            doc.set_automation(
                "poll_dl",
                &json!({
                    "name": "Close on Deadline",
                    "enabled": true,
                    "rules": [{
                        "on": format!(r#"<expression v="1">{poll_chip}.deadline</expression>"#),
                        "then": [
                            {
                                "kind": "set",
                                "target": { "value": { "doc": page, "block": POLL, "field": "closed" } },
                                "value": r#"<expression v="1">true</expression>"#
                            },
                            {
                                "kind": "append",
                                "target": { "value": { "doc": page, "block": COMMENTS } },
                                "value": r#"<expression v="1">&quot;Closed: &quot; + trigger.question</expression>"#
                            }
                        ]
                    }]
                }),
            )
            .unwrap();
        })
        .await;

    // 1. Status endpoint exposes the poll deadline as `next_run_at`.
    let (code, body) = workspace.status(Some(author)).await;
    assert_eq!(code, StatusCode::OK);
    let arr = body.as_array().unwrap();
    assert_eq!(arr.len(), 1);
    assert_eq!(arr[0]["automation"], "poll_dl");
    assert_eq!(arr[0]["next_run_at"], json!(t1_iso));

    // 2. Before deadline: nothing claimed.
    let early = workspace.tick(t1 - Duration::seconds(5)).await;
    assert_eq!(early.claimed, 0);

    // 3. At deadline: fires once, closes poll, posts comment as author, writes PollDeadline trace.
    let fired = workspace.tick(t1).await;
    assert_eq!(fired.claimed, 1);
    assert_eq!(fired.stored, 1);
    assert_eq!(fired.failed, 0);
    let stored = workspace.stored().await;
    assert_eq!(
        stored.block(POLL).unwrap().unwrap()["poll"]["closed"],
        json!(true)
    );
    let comments = stored.blocks_inside(COMMENTS).unwrap();
    assert_eq!(comments.len(), 1);
    assert_eq!(comments[0]["author"], author.to_string());
    assert_eq!(comments[0]["body"], "Closed: Ship Friday?");
    assert!(stored.commenters().contains(&author.to_string()));
    let trace_summary = stored.automation_trace_summary("poll_dl");
    assert_eq!(trace_summary.traces.len(), 1);
    assert_eq!(
        trace_summary.traces[0].trigger_kind,
        TraceTriggerKind::PollDeadline
    );
    assert_eq!(trace_summary.traces[0].origin, TraceOrigin::Server);
    assert_eq!(trace_summary.traces[0].status, TraceStatus::Ran);

    // 4. Subsequent tick does not fire again.
    let again = workspace.tick(t1 + Duration::minutes(1)).await;
    assert_eq!(again.claimed, 0);

    // 5. Reopening a closed poll after a past deadline does NOT fire retroactively (FR-AUTO-066).
    let past_iso = "2020-01-01T00:00:00.000Z";
    workspace
        .save(author, |doc| {
            doc.patch_block(
                POLL,
                &json!({ "poll": { "question": "Ship Friday?", "deadline": past_iso } }),
            )
            .unwrap();
        })
        .await;
    let reopen_past = workspace.tick(Utc::now()).await;
    assert_eq!(reopen_past.claimed, 0);

    // 6. Extending deadline to a new future time T2 re-arms; manually closing before T2 suppresses it.
    let t2 = Utc::now() + Duration::minutes(30);
    let t2_iso = planrs_automation::format_poll_deadline_utc(t2.timestamp_millis()).unwrap();
    workspace
        .save(author, |doc| {
            doc.patch_block(
                POLL,
                &json!({ "poll": { "question": "Ship Friday?", "deadline": t2_iso } }),
            )
            .unwrap();
        })
        .await;
    let (_, body2) = workspace.status(Some(author)).await;
    assert_eq!(body2[0]["next_run_at"], json!(t2_iso));

    workspace
        .save(author, |doc| {
            doc.patch_block(
                POLL,
                &json!({ "poll": { "question": "Ship Friday?", "deadline": t2_iso, "closed": true } }),
            )
            .unwrap();
        })
        .await;
    let (_, body_closed) = workspace.status(Some(author)).await;
    assert_eq!(body_closed[0]["next_run_at"], Value::Null);
    let after_manual_close = workspace.tick(t2 + Duration::minutes(1)).await;
    assert_eq!(after_manual_close.claimed, 0);
}

// FR-AUTO-306, FR-AUTO-307: cross-page `deadlineRef` takes strict precedence
// over static `deadline`, refreshes on source property edits / trash / restore,
// withholds `next_run_at` from viewers who cannot read the source document, and
// refuses execution without leaking the date if the author loses read access.
#[tokio::test]
async fn poll_deadline_cross_page_ref_updates_and_enforces_read_access() {
    const POLL: &str = "22222222-2222-4222-8222-222222222292";
    let workspace = Workspace::new().await;
    let author = workspace.member("ann", Some("editor")).await;
    let outsider = workspace.member("bob", Some("viewer")).await;
    let page = workspace.document.to_string();

    // Create a second document holding the linked cutoff date property.
    let source_doc = workspace
        .state
        .dependencies
        .document_repository
        .create_document(&json!({
            "content_type": "page",
            "title": "Launch Plan",
            "cutoff": { "type": "date", "value": "2030-06-15" }
        }))
        .await
        .unwrap()
        .id;
    // Author can read `source_doc`; `outsider` cannot.
    workspace
        .state
        .dependencies
        .access_repository
        .set_relation(
            &SubjectId::user(author),
            "document",
            &source_doc.to_string(),
            "viewer",
        )
        .await
        .unwrap();

    let mut result_prop_id = String::new();
    workspace
        .save(author, |doc| {
            result_prop_id = doc
                .create_property(&page, "Summary", &json!({ "type": "string", "value": "" }), 1)
                .unwrap();
            doc.add_block(
                &json!({
                    "id": POLL,
                    "type": "poll",
                    "poll": {
                        "question": "Go/No-Go?",
                        // Static deadline in the past must be ignored because deadlineRef takes precedence.
                        "deadline": "2020-01-01T00:00:00.000Z",
                        "deadlineRef": { "$ref": source_doc.to_string(), "property": "cutoff" }
                    }
                }),
                None,
                None,
            )
            .unwrap();
            let poll_chip = format!(r#"<value block="{POLL}" doc="{page}"/>"#);
            doc.set_automation(
                "linked_dl",
                &json!({
                    "name": "Linked Poll Deadline",
                    "enabled": true,
                    "rules": [{
                        "on": format!(r#"<expression v="1">{poll_chip}.deadline</expression>"#),
                        "then": [{
                            "kind": "set",
                            "target": { "value": { "doc": page, "property": result_prop_id } },
                            "value": r#"<expression v="1">trigger.kind + &quot;:&quot; + trigger.deadline</expression>"#
                        }]
                    }]
                }),
            )
            .unwrap();
        })
        .await;

    // 1. Author sees 2030-06-16T00:00:00Z (date-only end-of-UTC-day); outsider sees null (FR-AUTO-307).
    let (code_a, body_a) = workspace.status(Some(author)).await;
    assert_eq!(code_a, StatusCode::OK);
    assert_eq!(body_a[0]["next_run_at"], json!("2030-06-16T00:00:00Z"));
    let (code_b, body_b) = workspace.status(Some(outsider)).await;
    assert_eq!(code_b, StatusCode::OK);
    assert_eq!(
        body_b[0]["next_run_at"],
        Value::Null,
        "viewer without read access on deadlineRef source must not see deadline timestamp"
    );

    // 2. Updating source document property refreshes the projected deadline.
    workspace
        .state
        .dependencies
        .document_repository
        .update_document_properties(
            source_doc,
            &json!({ "cutoff": { "type": "date", "value": "2030-06-18" } }),
        )
        .await
        .unwrap();
    let (_, body_updated) = workspace.status(Some(author)).await;
    assert_eq!(
        body_updated[0]["next_run_at"],
        json!("2030-06-19T00:00:00Z")
    );

    // 3. Trashing source document clears the projected deadline; restoring re-arms it.
    workspace
        .state
        .dependencies
        .document_repository
        .delete_document_returning_ids(source_doc, author)
        .await
        .unwrap();
    let (_, body_trashed) = workspace.status(Some(author)).await;
    assert_eq!(body_trashed[0]["next_run_at"], Value::Null);
    workspace
        .state
        .dependencies
        .document_repository
        .restore_document_returning_ids(source_doc)
        .await
        .unwrap();
    let (_, body_restored) = workspace.status(Some(author)).await;
    assert_eq!(
        body_restored[0]["next_run_at"],
        json!("2030-06-19T00:00:00Z")
    );

    // 4. Revoking author read access on source_doc fails run without leaking the date (FR-AUTO-307).
    workspace
        .state
        .dependencies
        .access_repository
        .delete_relation(
            &SubjectId::user(author),
            "document",
            &source_doc.to_string(),
        )
        .await
        .unwrap();
    let due_june_19 = DateTime::parse_from_rfc3339("2030-06-19T00:00:00Z")
        .unwrap()
        .with_timezone(&Utc);
    let refused = workspace.tick(due_june_19).await;
    assert_eq!(refused.claimed, 1);
    assert_eq!(refused.stored, 0);
    assert_eq!(refused.failed, 1);
    let recorded = workspace.schedule("linked_dl").await;
    let err_msg = recorded.last_result.unwrap()["message"]
        .as_str()
        .unwrap_or("")
        .to_owned();
    assert!(
        !err_msg.contains("2030-06-18") && !err_msg.contains("2030-06-19"),
        "refusal error must not leak source date: {err_msg}"
    );
    assert_eq!(
        workspace.property("Summary").await.unwrap()["value"],
        json!("")
    );

    // 5. Re-granting read access and advancing source date to 2030-06-25 fires cleanly.
    workspace
        .state
        .dependencies
        .access_repository
        .set_relation(
            &SubjectId::user(author),
            "document",
            &source_doc.to_string(),
            "viewer",
        )
        .await
        .unwrap();
    workspace
        .state
        .dependencies
        .document_repository
        .update_document_properties(
            source_doc,
            &json!({ "cutoff": { "type": "date", "value": "2030-06-25" } }),
        )
        .await
        .unwrap();
    let due_june_26 = DateTime::parse_from_rfc3339("2030-06-26T00:00:00Z")
        .unwrap()
        .with_timezone(&Utc);
    let ran = workspace.tick(due_june_26).await;
    assert_eq!(ran.claimed, 1);
    assert_eq!(ran.stored, 1);
    assert_eq!(ran.failed, 0);
    assert_eq!(
        workspace.property("Summary").await.unwrap()["value"],
        json!("deadline:2030-06-26T00:00:00.000Z")
    );
}

// FR-AUTO-306: edits to a referenced deadline property (same-page or
// cross-page via CRDT updates, REST property writes, or pre-referenced
// document creation) propagate immediately to the `#Poll.deadline` trigger —
// shortening an armed unfired deadline to `<= now` fires once on the next tick,
// moving an already-fired deadline to another past date does not double-fire,
// extending re-arms, and clearing disarms.
#[tokio::test]
async fn poll_deadline_referenced_property_changes_propagate_to_trigger() {
    const SAME_POLL: &str = "22222222-2222-4222-8222-222222222293";
    const CROSS_POLL: &str = "22222222-2222-4222-8222-222222222294";
    const LATE_POLL: &str = "22222222-2222-4222-8222-222222222295";
    let workspace = Workspace::new().await;
    let author = workspace.member("ann", Some("editor")).await;
    let page = workspace.document.to_string();

    // Cross-page source document edited via CRDT updates (like the web client).
    let cross_doc = workspace
        .state
        .dependencies
        .document_repository
        .create_document(&json!({ "content_type": "page", "title": "Milestone" }))
        .await
        .unwrap()
        .id;
    let cross_page = cross_doc.to_string();
    workspace
        .state
        .dependencies
        .access_repository
        .set_relation(&SubjectId::user(author), "document", &cross_page, "editor")
        .await
        .unwrap();
    let cross_loaded = workspace
        .state
        .dependencies
        .document_repository
        .load_document(cross_doc)
        .await
        .unwrap()
        .unwrap();
    let mut cross_crdt = CrdtDocument::restore(cross_loaded.state(), &[]).unwrap();
    cross_crdt.declare_page(&cross_page).unwrap();
    let cross_before = cross_crdt.state_vector();
    let cross_cutoff_id = cross_crdt
        .create_property(
            &cross_page,
            "cutoff",
            &json!({ "type": "date", "value": "2030-09-10" }),
            1,
        )
        .unwrap();
    workspace
        .state
        .dependencies
        .document_repository
        .append_update(
            cross_doc,
            author,
            &cross_crdt.encode_state_since(&cross_before),
        )
        .await
        .unwrap()
        .unwrap();

    // Pre-allocated document id that does not exist yet when the poll links to it.
    let late_source_id = DocumentId::new();

    let mut same_cutoff_id = String::new();
    let mut same_out_id = String::new();
    let mut cross_out_id = String::new();
    let mut late_out_id = String::new();
    workspace
        .save(author, |doc| {
            same_cutoff_id = doc
                .create_property(
                    &page,
                    "local_cutoff",
                    &json!({ "type": "date", "value": "2030-08-01" }),
                    1,
                )
                .unwrap();
            same_out_id = doc
                .create_property(
                    &page,
                    "SameOut",
                    &json!({ "type": "string", "value": "" }),
                    2,
                )
                .unwrap();
            cross_out_id = doc
                .create_property(
                    &page,
                    "CrossOut",
                    &json!({ "type": "string", "value": "" }),
                    3,
                )
                .unwrap();
            late_out_id = doc
                .create_property(
                    &page,
                    "LateOut",
                    &json!({ "type": "string", "value": "" }),
                    4,
                )
                .unwrap();
            doc.add_block(
                &json!({
                    "id": SAME_POLL,
                    "type": "poll",
                    "poll": {
                        "question": "Same-page ref?",
                        "deadlineRef": { "$ref": page, "property": "local_cutoff" }
                    }
                }),
                None,
                None,
            )
            .unwrap();
            doc.add_block(
                &json!({
                    "id": CROSS_POLL,
                    "type": "poll",
                    "poll": {
                        "question": "Cross-page ref?",
                        "deadlineRef": { "$ref": cross_page, "property": "cutoff" }
                    }
                }),
                None,
                None,
            )
            .unwrap();
            doc.add_block(
                &json!({
                    "id": LATE_POLL,
                    "type": "poll",
                    "poll": {
                        "question": "Late source ref?",
                        "deadlineRef": { "$ref": late_source_id.to_string(), "property": "due" }
                    }
                }),
                None,
                None,
            )
            .unwrap();
            let same_chip = format!(r#"<value block="{SAME_POLL}" doc="{page}"/>"#);
            let cross_chip = format!(r#"<value block="{CROSS_POLL}" doc="{page}"/>"#);
            let late_chip = format!(r#"<value block="{LATE_POLL}" doc="{page}"/>"#);
            doc.set_automation(
                "same_dl",
                &json!({
                    "name": "Same Ref Deadline",
                    "enabled": true,
                    "rules": [{
                        "on": format!(r#"<expression v="1">{same_chip}.deadline</expression>"#),
                        "then": [{
                            "kind": "set",
                            "target": { "value": { "doc": page, "property": same_out_id } },
                            "value": r#"<expression v="1">trigger.deadline</expression>"#
                        }]
                    }]
                }),
            )
            .unwrap();
            doc.set_automation(
                "cross_dl",
                &json!({
                    "name": "Cross Ref Deadline",
                    "enabled": true,
                    "rules": [{
                        "on": format!(r#"<expression v="1">{cross_chip}.deadline</expression>"#),
                        "then": [{
                            "kind": "set",
                            "target": { "value": { "doc": page, "property": cross_out_id } },
                            "value": r#"<expression v="1">trigger.deadline</expression>"#
                        }]
                    }]
                }),
            )
            .unwrap();
            doc.set_automation(
                "late_dl",
                &json!({
                    "name": "Late Ref Deadline",
                    "enabled": true,
                    "rules": [{
                        "on": format!(r#"<expression v="1">{late_chip}.deadline</expression>"#),
                        "then": [{
                            "kind": "set",
                            "target": { "value": { "doc": page, "property": late_out_id } },
                            "value": r#"<expression v="1">trigger.deadline</expression>"#
                        }]
                    }]
                }),
            )
            .unwrap();
        })
        .await;

    let status_next = |body: &Value, id: &str| -> Value {
        body.as_array()
            .unwrap()
            .iter()
            .find(|item| item["automation"] == id)
            .map_or(Value::Null, |item| item["next_run_at"].clone())
    };

    let (_, initial) = workspace.status(Some(author)).await;
    assert_eq!(
        status_next(&initial, "same_dl"),
        json!("2030-08-02T00:00:00Z")
    );
    assert_eq!(
        status_next(&initial, "cross_dl"),
        json!("2030-09-11T00:00:00Z")
    );
    assert_eq!(status_next(&initial, "late_dl"), Value::Null);

    // 1. Shortening an armed unfired same-page referenced deadline to <= now fires once on next tick.
    workspace
        .save(author, |doc| {
            doc.set_property_value(
                &same_cutoff_id,
                &json!({ "type": "date", "value": "2020-05-01" }),
            )
            .unwrap();
        })
        .await;
    let now = Utc::now();
    let fired_same = workspace.tick(now).await;
    assert_eq!(fired_same.claimed, 1);
    assert_eq!(fired_same.stored, 1);
    assert_eq!(
        workspace.property("SameOut").await.unwrap()["value"],
        json!("2020-05-02T00:00:00.000Z")
    );

    // 2. Moving an already-fired same-page referenced deadline to another past date does NOT double-fire.
    workspace
        .save(author, |doc| {
            doc.set_property_value(
                &same_cutoff_id,
                &json!({ "type": "date", "value": "2020-04-01" }),
            )
            .unwrap();
        })
        .await;
    let no_double = workspace.tick(Utc::now()).await;
    assert_eq!(no_double.claimed, 0);
    assert_eq!(
        workspace.property("SameOut").await.unwrap()["value"],
        json!("2020-05-02T00:00:00.000Z")
    );

    // 3. Extending same-page referenced deadline to a future date re-arms; clearing disarms.
    workspace
        .save(author, |doc| {
            doc.set_property_value(
                &same_cutoff_id,
                &json!({ "type": "date", "value": "2031-01-15" }),
            )
            .unwrap();
        })
        .await;
    let (_, rearmed) = workspace.status(Some(author)).await;
    assert_eq!(
        status_next(&rearmed, "same_dl"),
        json!("2031-01-16T00:00:00Z")
    );
    workspace
        .save(author, |doc| {
            doc.remove_property_by_id(&same_cutoff_id).unwrap();
        })
        .await;
    let (_, cleared) = workspace.status(Some(author)).await;
    assert_eq!(status_next(&cleared, "same_dl"), Value::Null);

    // 4. Shortening an armed unfired cross-page referenced deadline via CRDT update fires once on next tick.
    let cross_before_shorten = cross_crdt.state_vector();
    cross_crdt
        .set_property_value(
            &cross_cutoff_id,
            &json!({ "type": "date", "value": "2020-06-01" }),
        )
        .unwrap();
    workspace
        .state
        .dependencies
        .document_repository
        .append_update(
            cross_doc,
            author,
            &cross_crdt.encode_state_since(&cross_before_shorten),
        )
        .await
        .unwrap()
        .unwrap();
    let fired_cross = workspace.tick(Utc::now()).await;
    assert_eq!(fired_cross.claimed, 1);
    assert_eq!(fired_cross.stored, 1);
    assert_eq!(
        workspace.property("CrossOut").await.unwrap()["value"],
        json!("2020-06-02T00:00:00.000Z")
    );

    // 5. Creating a pre-referenced source document via `create_document_with_id` propagates immediately.
    workspace
        .state
        .dependencies
        .document_repository
        .create_document_with_id(
            late_source_id,
            &json!({
                "content_type": "page",
                "due": { "type": "date", "value": "2032-03-20" }
            }),
        )
        .await
        .unwrap();
    workspace
        .state
        .dependencies
        .access_repository
        .set_relation(
            &SubjectId::user(author),
            "document",
            &late_source_id.to_string(),
            "viewer",
        )
        .await
        .unwrap();
    let (_, after_late_create) = workspace.status(Some(author)).await;
    assert_eq!(
        status_next(&after_late_create, "late_dl"),
        json!("2032-03-21T00:00:00Z")
    );

    // 6. Trashing and restoring a poll's own document after a static deadline passes
    // suppresses retroactive firing (`FR-AUTO-066`, `FR-AUTO-306`).
    let static_poll = "22222222-2222-4222-8222-222222222284";
    workspace
        .save(author, |doc| {
            let out_id = doc
                .create_property(
                    &page,
                    "StaticOut",
                    &json!({ "type": "string", "value": "" }),
                    20,
                )
                .unwrap();
            doc.add_block(
                &json!({
                    "id": static_poll,
                    "type": "poll",
                    "poll": {
                        "question": "Static trash test?",
                        "deadline": "2031-06-01T12:00:00Z"
                    }
                }),
                None,
                None,
            )
            .unwrap();
            let chip = format!(r#"<value block="{static_poll}" doc="{page}"/>"#);
            doc.set_automation(
                "static_dl",
                &json!({
                    "name": "Static Trash Deadline",
                    "enabled": true,
                    "rules": [{
                        "on": format!(r#"<expression v="1">{chip}.deadline</expression>"#),
                        "then": [{
                            "kind": "set",
                            "target": { "value": { "doc": page, "property": out_id } },
                            "value": r#"<expression v="1">trigger.deadline</expression>"#
                        }]
                    }]
                }),
            )
            .unwrap();
        })
        .await;
    // Shorten armed static deadline to 2020-01-01 (still unfired!), immediately trash
    // BEFORE ticking, then restore: must NOT retroactively fire (`FR-AUTO-066`).
    workspace
        .save(author, |doc| {
            doc.patch_block(
                static_poll,
                &json!({
                    "poll": {
                        "question": "Static trash test?",
                        "deadline": "2020-01-01T00:00:00Z"
                    }
                }),
            )
            .unwrap();
        })
        .await;
    workspace
        .state
        .dependencies
        .document_repository
        .delete_document_returning_ids(workspace.document, author)
        .await
        .unwrap();
    workspace
        .state
        .dependencies
        .document_repository
        .restore_document_returning_ids(workspace.document)
        .await
        .unwrap();
    let after_restore = workspace.tick(Utc::now()).await;
    assert_eq!(after_restore.claimed, 0);
    assert_eq!(
        workspace.property("StaticOut").await.unwrap()["value"],
        json!("")
    );

    // 7. Race between `claim_due_poll_deadlines` and `run_poll_deadline_automation_with`:
    // extending a static deadline after claim causes execution to skip cleanly.
    workspace
        .save(author, |doc| {
            doc.patch_block(
                static_poll,
                &json!({
                    "poll": {
                        "question": "Static trash test?",
                        "deadline": "2031-07-01T00:00:00Z"
                    }
                }),
            )
            .unwrap();
        })
        .await;
    workspace
        .save(author, |doc| {
            doc.patch_block(
                static_poll,
                &json!({
                    "poll": {
                        "question": "Static trash test?",
                        "deadline": "2020-02-01T00:00:00Z"
                    }
                }),
            )
            .unwrap();
        })
        .await;
    let claimed = workspace
        .state
        .dependencies
        .document_repository
        .claim_due_poll_deadlines(Utc::now(), 10)
        .await
        .unwrap();
    assert_eq!(claimed.len(), 1);
    assert_eq!(claimed[0].due.automation_id, "static_dl");
    // Concurrently extend static deadline to 2032 before running the claimed job:
    workspace
        .save(author, |doc| {
            doc.patch_block(
                static_poll,
                &json!({
                    "poll": {
                        "question": "Static trash test?",
                        "deadline": "2032-08-01T00:00:00Z"
                    }
                }),
            )
            .unwrap();
        })
        .await;
    let catalog = PluginCatalog::default();
    let answers = planrs_automation::plugins::PluginAnswers::default();
    let stale_run = workspace
        .state
        .dependencies
        .document_repository
        .run_poll_deadline_automation_with(
            workspace.document,
            "static_dl",
            static_poll,
            "2020-02-01T00:00:00.000Z",
            None,
            author,
            Utc::now(),
            planrs_automation::Answers {
                catalog: &catalog,
                answers: &answers,
            },
        )
        .await
        .unwrap()
        .unwrap();
    assert!(matches!(
        stale_run.run.result,
        AutomationResult::Skipped { .. }
    ));
    assert_eq!(
        workspace.property("StaticOut").await.unwrap()["value"],
        json!("")
    );
}
