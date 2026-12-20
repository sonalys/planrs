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
    ABORTED_BY_NEWER_RUN, CONCURRENT_RUNS, MAX_RUNS_PER_TICK, PAGE_CHANGED, PLUGINS_OFF,
    STOPPED_UNEXPECTEDLY, Ticked, dispatch_plugin_trigger_now, run_due_automations, run_one,
    run_scheduled_with_semaphore, run_scheduled_with_shared_tick_cache, spawn_scheduler,
};
use super::events::subscribe_updates;
use super::graphql::{GraphqlRequest, execute_graphql};
use super::router::AppState;
use super::session::AuthenticatedUser;
use super::tests::test_state_with_plugins;
use super::ws_session::{Persisted, persist_update};
use crate::{
    adapters::memory::{
        InMemoryDocumentRepository, plugins::InMemoryPluginRepository,
        repositories::InMemoryStoreRepositoryStore,
    },
    crdt::{AutomationResult, CrdtDocument},
    ports::{
        plugins::StoredLogLine,
        repository::{AutomationSchedule, DocumentId, DueAutomation, SubjectId, User, UserId},
    },
    services::{
        plugins::{
            InstallRequest, LogsRequest, Plugins, UpdateRequest,
            tests::{FIXTURE, FakeTransport, INDEX_URL, index_bytes},
        },
        repositories::{AddRepositoryRequest, Repositories},
    },
};
use planrs_automation::plugins::PluginCatalog;
use planrs_plugins::{SecretKey, sha256_hex};
use uuid::Uuid;
fn stamp(every_minutes: u32) -> Value {
    json!({
        "name": "Stamp",
        "context": { "stamp": { "kind": "property", "name": "Stamp" } },
        "when": [{ "kind": "schedule", "every_minutes": every_minutes }],
        "then": [{ "kind": "set", "handle": "stamp", "value": "now.unix_milli()" }]
    })
}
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
    async fn new() -> Self {
        Self::with_plugins(None).await
    }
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
    async fn schedule(&self, id: &str) -> AutomationSchedule {
        self.schedules()
            .await
            .into_iter()
            .find(|schedule| schedule.automation == id)
            .unwrap_or_else(|| panic!("'{id}' is scheduled"))
    }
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
    async fn save(&self, actor: UserId, edit: impl FnOnce(&mut CrdtDocument)) -> Persisted {
        let mut document = self.stored().await;
        let before = document.state_vector();
        edit(&mut document);
        let update = document.encode_state_since(&before);
        persist_update(&self.state, self.document, actor, &update)
            .await
            .unwrap()
    }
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
    async fn next_run(&self) -> DateTime<Utc> {
        let schedules = self.schedules().await;
        assert_eq!(schedules.len(), 1, "{schedules:?}");
        schedules[0].next_run_at.expect("a next run")
    }

    async fn tick(&self, now: DateTime<Utc>) -> Ticked {
        run_due_automations(&self.state, now).await
    }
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
#[tokio::test]
async fn a_saved_schedule_runs_when_due_as_its_author() {
    let workspace = Workspace::new().await;
    let author = workspace.member("ann", Some("editor")).await;
    workspace.save_automation(author, "stamp", &stamp(60)).await;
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
#[tokio::test]
async fn what_runs_follows_the_register() {
    let workspace = Workspace::new().await;
    let ann = workspace.member("ann", Some("editor")).await;
    let bob = workspace.member("bob", Some("editor")).await;
    workspace.save_automation(ann, "stamp", &stamp(60)).await;
    let first_run = workspace.next_run().await;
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
    let mut disabled = stamp(30);
    disabled["enabled"] = json!(false);
    workspace.save_automation(bob, "stamp", &disabled).await;
    assert!(workspace.schedules().await.is_empty());
    assert_eq!(
        workspace.tick(due + Duration::days(1)).await,
        Ticked::default()
    );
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
#[tokio::test]
async fn an_unchanged_definition_keeps_its_author_and_next_run() {
    let workspace = Workspace::new().await;
    let ann = workspace.member("ann", Some("editor")).await;
    let bob = workspace.member("bob", Some("editor")).await;
    workspace.save_automation(ann, "ann", &stamp(60)).await;
    let anns = workspace.schedule("ann").await;
    workspace
        .save(bob, |document| {
            document.set_automation("bob", &stamp(90)).unwrap();
            document.set_automation("ann", &stamp(60)).unwrap();
        })
        .await;
    assert_eq!(workspace.schedules().await.len(), 2);
    assert_eq!(workspace.schedule("ann").await, anns);
    let mut subscriber = subscribe_updates(&workspace.state, workspace.document);
    assert_eq!(workspace.tick(anns.next_run_at.unwrap()).await.claimed, 1);
    assert_eq!(subscriber.try_recv().unwrap().actor_id, ann);
    let bobs = workspace.schedule("bob").await;
    workspace.tick(bobs.next_run_at.unwrap()).await;
    assert_eq!(subscriber.try_recv().unwrap().actor_id, bob);
}
#[tokio::test]
async fn one_failed_run_leaves_the_others_of_the_tick() {
    let workspace = Workspace::new().await;
    let ann = workspace.member("ann", Some("editor")).await;
    let bob = workspace.member("bob", Some("editor")).await;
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
#[tokio::test]
async fn a_stopped_scheduler_ends() {
    let workspace = Workspace::new().await;
    let scheduler = spawn_scheduler(workspace.state.clone(), std::time::Duration::from_millis(5));
    tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    tokio::time::timeout(std::time::Duration::from_secs(5), scheduler.stop())
        .await
        .expect("the scheduler stops");
}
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
    let anchor: DateTime<Utc> = serde_json::from_value(body[0]["anchor_at"].clone()).unwrap();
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
fn stamp_on(schedule: &Value) -> Value {
    let mut definition = stamp(60);
    definition["when"] = json!([schedule]);
    definition
}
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
    assert!(
        matches!(next_run.hour(), 7 | 8) && next_run.minute() == 0,
        "{next_run}"
    );
    assert!(next_run > Utc::now());
    assert_eq!(workspace.schedules().await[0].every_minutes, None);

    assert_eq!(workspace.tick(next_run).await.stored, 1);
    let after = workspace.next_run().await;
    assert!(after - next_run >= Duration::hours(23) && after - next_run <= Duration::hours(25));
}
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
const OPEN_METEO: &str = r#"{"current":{"time":1796299200,"temperature_2m":21.5,"apparent_temperature":20.0,"relative_humidity_2m":40,"precipitation":0.0,"weather_code":0,"wind_speed_10m":5.0,"is_day":1}}"#;

struct Installed {
    plugins: Arc<Plugins>,
    transport: Arc<FakeTransport>,
    weather: Uuid,
    fixture: Uuid,
}
async fn installed() -> Installed {
    let transport = Arc::new(FakeTransport::default());
    transport.put_prefix("https://api.open-meteo.com/v1/forecast?", OPEN_METEO);
    let index = index_bytes(&sha256_hex(FIXTURE));
    transport.put(INDEX_URL, index);
    transport.put("https://plugins.test/fixture.wasm", FIXTURE);
    let repositories = Arc::new(Repositories::new(
        Arc::new(InMemoryStoreRepositoryStore::new()),
        transport.clone(),
        true,
    ));
    let plugins = Arc::new(
        Plugins::new(
            Arc::new(InMemoryPluginRepository::new()),
            repositories.clone(),
            transport.clone(),
            Some(SecretKey::parse(&SecretKey::generate_base64()).unwrap()),
        )
        .unwrap()
        .publishing_catalog(false),
    );
    let example = repositories
        .add(
            AddRepositoryRequest {
                url: format!(
                    "file://{}/repository/index.json",
                    env!("CARGO_MANIFEST_DIR")
                ),
            },
            None,
        )
        .await
        .unwrap();
    let tests = repositories
        .add(
            AddRepositoryRequest {
                url: INDEX_URL.to_owned(),
            },
            None,
        )
        .await
        .unwrap();
    let request = |repo: Uuid, plugin: &str, name: &str| -> InstallRequest {
        serde_json::from_value(json!({
            "repository_id": repo,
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
    async fn claim(&self, now: DateTime<Utc>) -> Vec<DueAutomation> {
        self.state
            .dependencies
            .document_repository
            .claim_due_automations(now, 64)
            .await
            .unwrap()
    }
}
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

async fn installed_with_gate(
    bodies: Vec<String>,
) -> (Arc<Plugins>, Arc<Repositories>, Arc<GateTransport>, Uuid) {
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
    let repositories = Arc::new(Repositories::new(
        Arc::new(InMemoryStoreRepositoryStore::new()),
        gate.clone(),
        true,
    ));
    let plugins = Arc::new(
        Plugins::new(
            Arc::new(InMemoryPluginRepository::new()),
            repositories.clone(),
            gate.clone(),
            Some(SecretKey::parse(&SecretKey::generate_base64()).unwrap()),
        )
        .unwrap()
        .publishing_catalog(false),
    );
    let example = repositories
        .add(
            AddRepositoryRequest {
                url: format!(
                    "file://{}/repository/index.json",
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
                "repository_id": example.id,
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
    (plugins, repositories, gate, weather.id)
}

fn weather_with_concurrency(weather_id: Uuid, policy: &str) -> Value {
    let mut def = weather_report(weather_id);
    def["concurrency"] = json!(policy);
    def
}
#[tokio::test]
async fn server_concurrency_single_queues_overlapping_runs_fifo() {
    let (plugins, _repositories, gate, weather_id) = installed_with_gate(vec![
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
    let s2 = workspace.state.clone();
    let h2 = tokio::spawn(async move { run_due_automations(&s2, t2).await });
    tokio::task::yield_now().await;
    tokio::time::sleep(std::time::Duration::from_millis(25)).await;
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
#[tokio::test]
async fn server_concurrency_parallel_runs_overlapping_executions_concurrently() {
    let (plugins, _repositories, gate, weather_id) = installed_with_gate(vec![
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
    assert_eq!(
        gate.max_in_flight.load(std::sync::atomic::Ordering::SeqCst),
        2
    );
    gate.release.notify_waiters();
    let (r1, r2) = tokio::join!(h1, h2);
    assert_eq!(r1.unwrap().failed, 0);
    assert_eq!(r2.unwrap().failed, 0);
}
#[tokio::test]
async fn server_concurrency_abort_previous_cancels_in_flight_run_and_prevents_stale_writes() {
    let (plugins, _repositories, gate, weather_id) = installed_with_gate(vec![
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
    let r2 = run_due_automations(&workspace.state, t2).await;
    assert_eq!(r2.stored, 1);
    assert_eq!(r2.failed, 0);
    let r1 = h1.await.unwrap();
    assert_eq!(r1.stored, 0);
    assert_eq!(r1.failed, 0);
    let schedule = workspace.schedule("w").await;
    let last_result = schedule
        .last_result
        .expect("newer run recorded last_result");
    assert_ne!(last_result["result"], json!("failed"));
    assert_eq!(
        workspace.property("Temperature").await.unwrap()["value"],
        json!(33.5)
    );
    let traces = workspace.stored().await.automation_trace_summary("w");
    assert_eq!(traces.traces.len(), 1);
    assert_eq!(traces.traces[0].started_at, t2.timestamp_millis());
    assert_eq!(traces.traces[0].status, planrs_automation::TraceStatus::Ran);
    assert!(!traces.last_run_errored);
    gate.release.notify_waiters();
    assert!(!ABORTED_BY_NEWER_RUN.is_empty());
}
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
    let now = Utc::now();
    let scheduled_tick = run_due_automations(&workspace.state, now).await;
    assert_eq!(scheduled_tick.claimed, 0);
    let mut updates = subscribe_updates(&workspace.state, workspace.document);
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
    for _ in 0..4 {
        assert!(subscriber.try_recv().is_ok(), "trace update relayed");
    }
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
#[tokio::test]
async fn server_out_of_crdt_failures_record_traces_for_page_changed_and_max_plugin_calls() {
    use planrs_automation::{
        TraceOrigin, TraceStatus, TraceStepKind, TraceStepStatus, TraceTriggerKind,
    };
    let (plugins, repositories, gate, weather_id) =
        installed_with_gate(vec![OPEN_METEO.to_owned()]).await;
    let tests_repo = repositories
        .add(
            AddRepositoryRequest {
                url: INDEX_URL.to_owned(),
            },
            None,
        )
        .await
        .unwrap();
    let fixture = plugins
        .install(
            serde_json::from_value(json!({
                "repository_id": tests_repo.id,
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
    workspace
        .save(author, |doc| {
            doc.set_property_value(&note_id, &json!({ "type": "string", "value": "v2" }))
                .unwrap();
        })
        .await;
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
#[tokio::test]
async fn server_plugin_call_records_real_measured_latency_in_trace() {
    use planrs_automation::{TraceOrigin, TraceStatus};

    let (plugins, _repositories, gate, weather_id) =
        installed_with_gate(vec![OPEN_METEO.to_owned()]).await;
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
    let (code, body) = workspace.status(Some(author)).await;
    assert_eq!(code, StatusCode::OK);
    let arr = body.as_array().unwrap();
    assert_eq!(arr.len(), 1);
    assert_eq!(arr[0]["automation"], "poll_dl");
    assert_eq!(arr[0]["next_run_at"], json!(t1_iso));
    let early = workspace.tick(t1 - Duration::seconds(5)).await;
    assert_eq!(early.claimed, 0);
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
    let again = workspace.tick(t1 + Duration::minutes(1)).await;
    assert_eq!(again.claimed, 0);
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
#[tokio::test]
async fn poll_deadline_cross_page_ref_updates_and_enforces_read_access() {
    const POLL: &str = "22222222-2222-4222-8222-222222222292";
    let workspace = Workspace::new().await;
    let author = workspace.member("ann", Some("editor")).await;
    let outsider = workspace.member("bob", Some("viewer")).await;
    let page = workspace.document.to_string();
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
    assert_eq!(refused.failed, 0);
    let recorded = workspace.schedule("linked_dl").await;
    assert!(
        recorded.last_run_at.is_none(),
        "unauthorized dependency trigger must not leak deadline timestamp via last_run_at"
    );
    assert!(
        recorded.last_result.is_none(),
        "unauthorized dependency trigger must not leak existence or error via last_result"
    );
    assert_eq!(
        workspace.property("Summary").await.unwrap()["value"],
        json!("")
    );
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
#[tokio::test]
async fn poll_deadline_referenced_property_changes_propagate_to_trigger() {
    const SAME_POLL: &str = "22222222-2222-4222-8222-222222222293";
    const CROSS_POLL: &str = "22222222-2222-4222-8222-222222222294";
    const LATE_POLL: &str = "22222222-2222-4222-8222-222222222295";
    let workspace = Workspace::new().await;
    let author = workspace.member("ann", Some("editor")).await;
    let page = workspace.document.to_string();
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
        .claim_due_triggers(Utc::now(), 10)
        .await
        .unwrap();
    assert_eq!(claimed.len(), 1);
    assert_eq!(claimed[0].owner_id, static_poll);
    assert_eq!(claimed[0].automations.len(), 1);
    assert_eq!(claimed[0].automations[0].automation_id, "static_dl");
    let claimed_occ = claimed[0].occurrence_key.clone();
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
        .run_trigger_automation_with(
            workspace.document,
            "static_dl",
            crate::ports::repository::RepoTriggerInvocation::BlockScheduled {
                owner_kind: planrs_automation::TriggerOwnerKind::Block,
                owner_id: static_poll,
                trigger_kind: "poll.deadline",
                slot_key: "",
                expected_occurrence_key: claimed_occ.as_deref(),
                writers: None,
                external_properties: None,
            },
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
#[tokio::test]
async fn recurring_task_due_fires_with_document_writers_and_reschedules_after_completion() {
    use planrs_automation::{TraceOrigin, TraceStatus, TraceTriggerKind};
    const RECURRING: &str = "22222222-2222-4222-8222-222222222295";
    const TASK: &str = "33333333-3333-4333-8333-333333333395";
    const COMP_1: &str = "44444444-4444-4444-8444-444444444495";

    let workspace = Workspace::new().await;
    let alice = workspace.member("alice", Some("editor")).await;
    let bob = workspace.member("bob", Some("editor")).await;
    let _viewer = workspace.member("carol", Some("viewer")).await;
    let page = workspace.document.to_string();

    let created = Utc::now() + Duration::minutes(1);
    let created_ms = created.timestamp_millis();
    let created_iso = planrs_automation::format_poll_deadline_utc(created_ms).unwrap();
    let due_1 = DateTime::from_timestamp_millis(created_ms + 10 * 60 * 1000).unwrap();
    let due_1_iso = planrs_automation::format_poll_deadline_utc(due_1.timestamp_millis()).unwrap();

    workspace
        .save(alice, |doc| {
            let log_id = doc
                .create_property(
                    &page,
                    "DueNotice",
                    &json!({ "type": "string", "value": "" }),
                    1,
                )
                .unwrap();
            doc.add_block(
                &json!({
                    "id": RECURRING,
                    "type": "recurring",
                    "recurring": { "title": "Chores" }
                }),
                None,
                None,
            )
            .unwrap();
            doc.add_block(
                &json!({
                    "id": TASK,
                    "type": "recurring_task",
                    "title": "Clean cat bowl",
                    "schedule": { "every_minutes": 10 },
                    "scheduleMode": "fixed",
                    "rotationMode": "rotate",
                    "poolMode": "include",
                    "assignees": [],
                    "rotateAfter": 1,
                    "rotationSeed": 1,
                    "createdAt": created_iso
                }),
                None,
                Some(RECURRING),
            )
            .unwrap();
            let recurring_chip = format!(r#"<value block="{RECURRING}" doc="{page}"/>"#);
            doc.set_automation(
                "chore_due",
                &json!({
                    "name": "Notify when chore is due",
                    "enabled": true,
                    "rules": [{
                        "on": format!(r#"<expression v="1">{recurring_chip}.task_due</expression>"#),
                        "then": [{
                            "kind": "set",
                            "target": { "value": { "doc": page, "property": log_id } },
                            "value": r#"<expression v="1">trigger.task_title + "|" + trigger.assignee + "|" + trigger.status</expression>"#
                        }]
                    }]
                }),
            )
            .unwrap();
        })
        .await;

    let (code, body) = workspace.status(Some(alice)).await;
    assert_eq!(code, StatusCode::OK);
    let arr = body.as_array().unwrap();
    assert_eq!(arr.len(), 1);
    assert_eq!(arr[0]["automation"], "chore_due");
    assert_eq!(arr[0]["next_run_at"], json!(due_1_iso));

    let early = workspace.tick(due_1 - Duration::seconds(5)).await;
    assert_eq!(early.claimed, 0);

    let fired = workspace.tick(due_1).await;
    assert_eq!(fired.claimed, 1);
    assert_eq!(fired.stored, 1);
    assert_eq!(fired.failed, 0);

    let notice = workspace.property("DueNotice").await.unwrap()["value"]
        .as_str()
        .unwrap()
        .to_owned();
    let alice_s = alice.to_string();
    let bob_s = bob.to_string();
    assert!(
        notice == format!("Clean cat bowl|{alice_s}|due")
            || notice == format!("Clean cat bowl|{bob_s}|due"),
        "expected an editor assignee from document_writers, got: {notice}"
    );
    let first_assignee = notice.split('|').nth(1).unwrap().to_owned();
    let second_assignee = if first_assignee == alice_s {
        bob_s.clone()
    } else {
        alice_s.clone()
    };

    let stored = workspace.stored().await;
    let summary = stored.automation_trace_summary("chore_due");
    assert_eq!(summary.traces.len(), 1);
    assert_eq!(
        summary.traces[0].trigger_kind,
        TraceTriggerKind::RecurringDue
    );
    assert_eq!(summary.traces[0].origin, TraceOrigin::Server);
    assert_eq!(summary.traces[0].status, TraceStatus::Ran);

    let again = workspace.tick(due_1 + Duration::minutes(1)).await;
    assert_eq!(again.claimed, 0);

    let comp_at = due_1 + Duration::minutes(1);
    let comp_iso = planrs_automation::format_poll_deadline_utc(comp_at.timestamp_millis()).unwrap();
    workspace
        .save(alice, |doc| {
            doc.add_block(
                &json!({
                    "id": COMP_1,
                    "type": "recurring_completion",
                    "count": 1,
                    "completedBy": first_assignee,
                    "completedAt": comp_iso,
                    "scheduledFor": due_1_iso
                }),
                None,
                Some(TASK),
            )
            .unwrap();
        })
        .await;

    let due_2 = DateTime::from_timestamp_millis(due_1.timestamp_millis() + 10 * 60 * 1000).unwrap();
    let fired_2 = workspace.tick(due_2).await;
    assert_eq!(fired_2.claimed, 1);
    assert_eq!(fired_2.stored, 1);
    assert_eq!(fired_2.failed, 0);
    assert_eq!(
        workspace.property("DueNotice").await.unwrap()["value"],
        json!(format!("Clean cat bowl|{second_assignee}|due"))
    );
}

#[tokio::test]
async fn block_owned_trigger_projects_without_automations_cascades_on_delete_and_fans_out() {
    const POLL_ORPHAN: &str = "22222222-2222-4222-8222-2222222222a1";
    const POLL_SHARED: &str = "22222222-2222-4222-8222-2222222222a2";

    let workspace = Workspace::new().await;
    let author = workspace.member("ann", Some("editor")).await;
    let page = workspace.document.to_string();

    let t1 = Utc::now() + Duration::minutes(10);
    let t1_iso = planrs_automation::format_poll_deadline_utc(t1.timestamp_millis()).unwrap();

    workspace
        .save(author, |doc| {
            doc.add_block(
                &json!({
                    "id": POLL_ORPHAN,
                    "type": "poll",
                    "poll": { "question": "Standalone poll?", "deadline": t1_iso }
                }),
                None,
                None,
            )
            .unwrap();
        })
        .await;

    let claimed_orphan = workspace
        .state
        .dependencies
        .document_repository
        .claim_due_triggers(t1, 10)
        .await
        .unwrap();
    assert_eq!(claimed_orphan.len(), 1);
    assert_eq!(claimed_orphan[0].owner_id, POLL_ORPHAN);
    assert!(claimed_orphan[0].automations.is_empty());

    let t2 = t1 + Duration::minutes(20);
    let t2_iso = planrs_automation::format_poll_deadline_utc(t2.timestamp_millis()).unwrap();
    workspace
        .save(author, |doc| {
            doc.patch_block(
                POLL_ORPHAN,
                &json!({ "poll": { "question": "Standalone poll?", "deadline": t2_iso } }),
            )
            .unwrap();
        })
        .await;
    workspace
        .save(author, |doc| {
            doc.remove_block(POLL_ORPHAN).unwrap();
        })
        .await;
    let after_delete = workspace
        .state
        .dependencies
        .document_repository
        .claim_due_triggers(t2 + Duration::minutes(1), 10)
        .await
        .unwrap();
    assert!(after_delete.is_empty());

    let t3 = t2 + Duration::minutes(10);
    let t3_iso = planrs_automation::format_poll_deadline_utc(t3.timestamp_millis()).unwrap();
    workspace
        .save(author, |doc| {
            let out_a = doc
                .create_property(&page, "OutA", &json!({ "type": "string", "value": "" }), 1)
                .unwrap();
            let out_b = doc
                .create_property(&page, "OutB", &json!({ "type": "string", "value": "" }), 2)
                .unwrap();
            doc.add_block(
                &json!({
                    "id": POLL_SHARED,
                    "type": "poll",
                    "poll": { "question": "Fanout?", "deadline": t3_iso }
                }),
                None,
                None,
            )
            .unwrap();
            let chip = format!(r#"<value block="{POLL_SHARED}" doc="{page}"/>"#);
            doc.set_automation(
                "fan_a",
                &json!({
                    "name": "Fan A",
                    "enabled": true,
                    "rules": [{
                        "on": format!(r#"<expression v="1">{chip}.deadline</expression>"#),
                        "then": [{
                            "kind": "set",
                            "target": { "value": { "doc": page, "property": out_a } },
                            "value": r#"<expression v="1">"A:" + trigger.question</expression>"#
                        }]
                    }]
                }),
            )
            .unwrap();
            doc.set_automation(
                "fan_b",
                &json!({
                    "name": "Fan B",
                    "enabled": true,
                    "rules": [{
                        "on": format!(r#"<expression v="1">{chip}.deadline</expression>"#),
                        "then": [{
                            "kind": "set",
                            "target": { "value": { "doc": page, "property": out_b } },
                            "value": r#"<expression v="1">"B:" + trigger.question</expression>"#
                        }]
                    }]
                }),
            )
            .unwrap();
        })
        .await;

    let ticked = workspace.tick(t3).await;
    assert_eq!(ticked.claimed, 2);
    assert_eq!(ticked.stored, 2);
    assert_eq!(ticked.failed, 0);
    assert_eq!(
        workspace.property("OutA").await.unwrap()["value"],
        json!("A:Fanout?")
    );
    assert_eq!(
        workspace.property("OutB").await.unwrap()["value"],
        json!("B:Fanout?")
    );
    let second_tick = workspace.tick(t3 + Duration::minutes(1)).await;
    assert_eq!(second_tick.claimed, 0);
}

#[tokio::test]
async fn author_access_rechecked_after_slow_plugin_call_blocks_revoked_writes() {
    let (plugins, _repositories, gate, weather_id) =
        installed_with_gate(vec![format!("HOLD{OPEN_METEO}")]).await;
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

    let entered = gate.entered.notified();
    let state_clone = workspace.state.clone();
    let handle = tokio::spawn(async move { run_due_automations(&state_clone, t1).await });
    entered.await;

    workspace
        .state
        .dependencies
        .access_repository
        .set_relation(
            &SubjectId::user(author),
            "document",
            &workspace.document.to_string(),
            "viewer",
        )
        .await
        .unwrap();
    gate.release.notify_waiters();

    let ticked = handle.await.unwrap();
    assert_eq!(ticked.stored, 0);
    assert_eq!(ticked.failed, 1);
    assert!(workspace.property("Temperature").await.is_none());
    let recorded = workspace.schedule("w").await.last_result.unwrap();
    assert_eq!(recorded["result"], json!("failed"));
    assert!(
        recorded["message"]
            .as_str()
            .is_some_and(|msg| msg.contains("can no longer edit"))
    );
}

#[tokio::test]
async fn reschedule_unreadable_skips_trashed_and_record_run_guards_deleted_or_edited() {
    let workspace = Workspace::with_plugins(None).await;
    let author = workspace.member("ann", Some("editor")).await;
    workspace.home(author).await;
    let old_def = stamp(30);
    workspace.save_automation(author, "a1", &old_def).await;
    let t1 = Utc::now();
    workspace
        .state
        .dependencies
        .document_repository
        .record_automation_run_if_unchanged(
            workspace.document,
            "a1",
            Some(&json!({ "name": "Different" })),
            t1,
            &json!({ "result": "stale" }),
        )
        .await
        .unwrap();
    assert!(workspace.schedule("a1").await.last_result.is_none());

    let new_def = stamp(60);
    workspace.save_automation(author, "a1", &new_def).await;
    workspace
        .state
        .dependencies
        .document_repository
        .record_automation_run_if_unchanged(
            workspace.document,
            "a1",
            Some(&old_def),
            t1,
            &json!({ "result": "stale" }),
        )
        .await
        .unwrap();
    assert!(workspace.schedule("a1").await.last_result.is_none());

    workspace
        .state
        .dependencies
        .document_repository
        .delete_document(workspace.document, author)
        .await
        .unwrap();
    workspace
        .documents
        .mark_automation_unreadable(workspace.document, "a1", "stale zone")
        .await;
    assert_eq!(
        workspace
            .state
            .dependencies
            .document_repository
            .reschedule_unreadable_automations(t1 + Duration::minutes(1))
            .await
            .unwrap(),
        0
    );
    assert_eq!(
        workspace.schedule("a1").await.schedule_error.as_deref(),
        Some("stale zone")
    );
    workspace
        .state
        .dependencies
        .document_repository
        .record_automation_run_if_unchanged(
            workspace.document,
            "a1",
            Some(&new_def),
            t1 + Duration::minutes(1),
            &json!({ "result": "trashed" }),
        )
        .await
        .unwrap();
    assert!(workspace.schedule("a1").await.last_result.is_none());

    workspace
        .state
        .dependencies
        .document_repository
        .restore_document(workspace.document)
        .await
        .unwrap();
    assert_eq!(
        workspace
            .state
            .dependencies
            .document_repository
            .reschedule_unreadable_automations(t1 + Duration::minutes(2))
            .await
            .unwrap(),
        1
    );
    let restored = workspace.schedule("a1").await;
    assert_eq!(restored.schedule_error, None);
    assert!(restored.next_run_at.is_some());
}

#[tokio::test]
async fn plugin_storage_commit_detects_concurrent_lost_update_conflict() {
    use crate::ports::{
        error::RepositoryError,
        plugins::{PluginRepository, StorageChange},
    };
    use std::collections::BTreeMap;

    let repo = InMemoryPluginRepository::default();
    let id = Uuid::now_v7();
    let initial = BTreeMap::from([("counter".to_owned(), b"1".to_vec())]);
    repo.commit_storage(
        id,
        &StorageChange::between(&BTreeMap::new(), &initial),
        1024,
    )
    .await
    .unwrap();

    let snap_a = repo.storage(id).await.unwrap();
    let snap_b = repo.storage(id).await.unwrap();
    let mut after_a = snap_a.clone();
    after_a.insert("counter".to_owned(), b"2".to_vec());
    let mut after_b = snap_b.clone();
    after_b.insert("counter".to_owned(), b"3".to_vec());
    let mut after_disjoint = snap_b.clone();
    after_disjoint.insert("other".to_owned(), b"ok".to_vec());

    repo.commit_storage(id, &StorageChange::between(&snap_a, &after_a), 1024)
        .await
        .unwrap();
    assert!(matches!(
        repo.commit_storage(id, &StorageChange::between(&snap_b, &after_b), 1024)
            .await,
        Err(RepositoryError::PluginStorageConflict)
    ));
    repo.commit_storage(id, &StorageChange::between(&snap_b, &after_disjoint), 1024)
        .await
        .unwrap();
    let final_store = repo.storage(id).await.unwrap();
    assert_eq!(final_store.get("counter"), Some(&b"2".to_vec()));
    assert_eq!(final_store.get("other"), Some(&b"ok".to_vec()));
}

#[tokio::test]
async fn single_lane_queue_does_not_starve_unrelated_automations_on_global_semaphore() {
    let queued_runs = CONCURRENT_RUNS + 2;
    let bodies = vec![OPEN_METEO.to_owned(); queued_runs];
    let (plugins, _repositories, gate, weather_id) = installed_with_gate(bodies).await;
    let workspace = Workspace::with_plugins(Some(plugins.clone())).await;
    let author = workspace.member("ann", Some("editor")).await;
    workspace.home(author).await;
    let slow_def = weather_with_concurrency(weather_id, "single");
    workspace
        .save_calling(author, "slow_a", &slow_def, &plugins.catalog())
        .await;

    let doc_b = workspace
        .state
        .dependencies
        .document_repository
        .create_document(&json!({ "content_type": "page" }))
        .await
        .unwrap()
        .id;
    workspace
        .state
        .dependencies
        .access_repository
        .set_relation(
            &SubjectId::user(author),
            "document",
            &doc_b.to_string(),
            "editor",
        )
        .await
        .unwrap();
    let fast_def = stamp(60);
    let mut crdt_b = workspace
        .state
        .dependencies
        .document_repository
        .load_document(doc_b)
        .await
        .unwrap()
        .unwrap()
        .into_document();
    let sv_b = crdt_b.state_vector();
    crdt_b.set_automation("fast_b", &fast_def).unwrap();
    persist_update(
        &workspace.state,
        doc_b,
        author,
        &crdt_b.encode_state_since(&sv_b),
    )
    .await
    .unwrap();

    let catalog = Arc::new(plugins.catalog());
    let semaphore = Arc::new(tokio::sync::Semaphore::new(CONCURRENT_RUNS));
    let now = Utc::now();
    let entered = gate.entered.notified();
    let mut slow_handles = Vec::with_capacity(queued_runs);
    for idx in 0..queued_runs {
        let state = workspace.state.clone();
        let catalog = Arc::clone(&catalog);
        let semaphore = Arc::clone(&semaphore);
        let due_a = DueAutomation {
            document_id: workspace.document,
            automation_id: "slow_a".to_owned(),
            author_id: author,
            name: "Weather".to_owned(),
            concurrency: planrs_automation::ConcurrencyPolicy::Single,
            definition: slow_def.clone(),
        };
        let run_at = now + Duration::seconds(i64::try_from(idx).unwrap_or(0));
        slow_handles.push(tokio::spawn(async move {
            run_scheduled_with_semaphore(&state, due_a, run_at, &catalog, &semaphore).await
        }));
    }
    entered.await;
    tokio::time::sleep(std::time::Duration::from_millis(30)).await;
    assert_eq!(semaphore.available_permits(), CONCURRENT_RUNS - 1);

    let due_b = DueAutomation {
        document_id: doc_b,
        automation_id: "fast_b".to_owned(),
        author_id: author,
        name: "Stamp".to_owned(),
        concurrency: planrs_automation::ConcurrencyPolicy::Single,
        definition: fast_def,
    };
    let fast_outcome = tokio::time::timeout(
        std::time::Duration::from_secs(2),
        run_scheduled_with_semaphore(&workspace.state, due_b, now, &catalog, &semaphore),
    )
    .await
    .expect("unrelated automation must not starve behind queued single-lane runs");
    assert_eq!(fast_outcome, Some((true, false)));
    let stored_b = workspace
        .state
        .dependencies
        .document_repository
        .load_document(doc_b)
        .await
        .unwrap()
        .unwrap()
        .into_document();
    assert!(stored_b.get_properties().unwrap().get("Stamp").is_some());

    gate.release.notify_waiters();
    for handle in slow_handles {
        let res = handle.await.unwrap();
        assert_eq!(res, Some((true, false)));
    }
    assert_eq!(semaphore.available_permits(), CONCURRENT_RUNS);
}

#[tokio::test(start_paused = true)]
async fn saturated_scheduler_drains_immediately_without_waiting_for_next_tick() {
    let workspace = Workspace::new().await;
    let author = workspace.member("ann", Some("editor")).await;
    let total = usize::try_from(MAX_RUNS_PER_TICK).unwrap() + 6;
    let def = stamp(60);
    let past = Utc::now() - Duration::minutes(1);
    let mut doc_ids = Vec::with_capacity(total);
    for _ in 0..total {
        let doc_id = workspace
            .state
            .dependencies
            .document_repository
            .create_document(&json!({ "content_type": "page" }))
            .await
            .unwrap()
            .id;
        workspace
            .state
            .dependencies
            .access_repository
            .set_relation(
                &SubjectId::user(author),
                "document",
                &doc_id.to_string(),
                "editor",
            )
            .await
            .unwrap();
        let mut crdt = workspace
            .state
            .dependencies
            .document_repository
            .load_document(doc_id)
            .await
            .unwrap()
            .unwrap()
            .into_document();
        let sv = crdt.state_vector();
        crdt.set_automation("a", &def).unwrap();
        persist_update(
            &workspace.state,
            doc_id,
            author,
            &crdt.encode_state_since(&sv),
        )
        .await
        .unwrap();
        workspace
            .documents
            .set_automation_next_run_at(doc_id, "a", past)
            .await;
        doc_ids.push(doc_id);
    }

    let start = tokio::time::Instant::now();
    let scheduler = spawn_scheduler(workspace.state.clone(), std::time::Duration::from_secs(30));
    for _ in 0..8 {
        tokio::task::yield_now().await;
    }
    tokio::time::advance(std::time::Duration::from_secs(30)).await;

    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
    loop {
        tokio::task::yield_now().await;
        let mut ran = 0usize;
        for &doc_id in &doc_ids {
            let listed = workspace
                .state
                .dependencies
                .document_repository
                .list_document_automations(doc_id)
                .await
                .unwrap();
            if listed.first().and_then(|s| s.last_run_at).is_some() {
                ran += 1;
            }
        }
        if ran == total {
            break;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "expected all {total} saturated automations to drain on one tick, only {ran} ran"
        );
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
    assert!(
        start.elapsed() < std::time::Duration::from_secs(35),
        "scheduler waited for a second 30s tick instead of draining immediately"
    );
    scheduler.stop().await;
}

#[tokio::test]
async fn single_lane_waiter_bypasses_stale_tick_cache_when_permission_revoked() {
    let (plugins, _repositories, gate, weather_id) = installed_with_gate(vec![
        OPEN_METEO.to_owned(),
        OPEN_METEO.replace("21.5", "29.0"),
    ])
    .await;
    let workspace = Workspace::with_plugins(Some(plugins.clone())).await;
    let author = workspace.member("ann", Some("editor")).await;
    workspace.home(author).await;
    let def = weather_with_concurrency(weather_id, "single");
    workspace
        .save_calling(author, "w", &def, &plugins.catalog())
        .await;
    let due_template = DueAutomation {
        document_id: workspace.document,
        automation_id: "w".to_owned(),
        author_id: author,
        name: "Weather".to_owned(),
        concurrency: planrs_automation::ConcurrencyPolicy::Single,
        definition: def,
    };
    let catalog = plugins.catalog();
    let semaphore = tokio::sync::Semaphore::new(CONCURRENT_RUNS);
    let entered = gate.entered.notified();
    let state_clone = workspace.state.clone();
    let due_items = vec![due_template.clone(), due_template];
    let now = Utc::now();
    let batch = tokio::spawn(async move {
        run_scheduled_with_shared_tick_cache(&state_clone, due_items, now, &catalog, &semaphore)
            .await
    });
    entered.await;
    tokio::time::sleep(std::time::Duration::from_millis(25)).await;
    workspace
        .state
        .dependencies
        .access_repository
        .set_relation(
            &SubjectId::user(author),
            "document",
            &workspace.document.to_string(),
            "viewer",
        )
        .await
        .unwrap();
    gate.release.notify_waiters();
    let results = batch.await.unwrap();
    assert_eq!(results, vec![Some((false, true)), Some((false, true))]);
    assert!(workspace.property("Temperature").await.is_none());
}

#[tokio::test]
async fn abort_previous_superseded_while_waiting_for_semaphore_cancels_cleanly() {
    let workspace = Workspace::new().await;
    let author = workspace.member("ann", Some("editor")).await;
    let mut def = stamp(60);
    def["concurrency"] = json!("abort_previous");
    workspace.save_automation(author, "ab", &def).await;

    let semaphore = Arc::new(tokio::sync::Semaphore::new(1));
    let held_permit = semaphore.acquire().await.unwrap();
    let catalog = Arc::new(PluginCatalog::default());
    let first_time = Utc::now();
    let second_time = first_time + Duration::seconds(1);

    let first_due = DueAutomation {
        document_id: workspace.document,
        automation_id: "ab".to_owned(),
        author_id: author,
        name: "Stamp".to_owned(),
        concurrency: planrs_automation::ConcurrencyPolicy::AbortPrevious,
        definition: def.clone(),
    };
    let state_first = workspace.state.clone();
    let catalog_first = Arc::clone(&catalog);
    let sem_first = Arc::clone(&semaphore);
    let first_handle = tokio::spawn(async move {
        run_scheduled_with_semaphore(
            &state_first,
            first_due,
            first_time,
            &catalog_first,
            &sem_first,
        )
        .await
    });
    tokio::time::sleep(std::time::Duration::from_millis(25)).await;
    assert_eq!(workspace.state.automation_runs.lane_count(), 1);
    assert_eq!(semaphore.available_permits(), 0);

    let second_due = DueAutomation {
        document_id: workspace.document,
        automation_id: "ab".to_owned(),
        author_id: author,
        name: "Stamp".to_owned(),
        concurrency: planrs_automation::ConcurrencyPolicy::AbortPrevious,
        definition: def,
    };
    let state_second = workspace.state.clone();
    let catalog_second = Arc::clone(&catalog);
    let sem_second = Arc::clone(&semaphore);
    let second_handle = tokio::spawn(async move {
        run_scheduled_with_semaphore(
            &state_second,
            second_due,
            second_time,
            &catalog_second,
            &sem_second,
        )
        .await
    });

    let first_result = tokio::time::timeout(std::time::Duration::from_secs(2), first_handle)
        .await
        .expect("superseded run waiting on semaphore must cancel immediately")
        .unwrap();
    assert_eq!(first_result, Some((false, false)));
    assert!(
        workspace.schedule("ab").await.last_result.is_none(),
        "superseded run must not write aborted failure into last_result"
    );
    assert_eq!(semaphore.available_permits(), 0);

    drop(held_permit);
    let second_result = tokio::time::timeout(std::time::Duration::from_secs(2), second_handle)
        .await
        .expect("newer run must complete once permit is released")
        .unwrap();
    assert_eq!(second_result, Some((true, false)));
    assert_eq!(semaphore.available_permits(), 1);
    assert_eq!(workspace.state.automation_runs.lane_count(), 0);
    assert!(workspace.property("Stamp").await.is_some());
    let recorded_final = workspace.schedule("ab").await.last_result.unwrap();
    assert_ne!(recorded_final["result"], json!("failed"));
}

#[tokio::test]
async fn semaphore_queued_run_bypasses_stale_tick_cache_when_permission_revoked() {
    let (plugins, _repositories, gate, weather_id) =
        installed_with_gate(vec![OPEN_METEO.to_owned()]).await;
    let workspace = Workspace::with_plugins(Some(plugins.clone())).await;
    let author = workspace.member("ann", Some("editor")).await;
    workspace.home(author).await;
    let slow_def = weather_with_concurrency(weather_id, "single");
    workspace
        .save_calling(author, "slow_a", &slow_def, &plugins.catalog())
        .await;

    let doc_b = workspace
        .state
        .dependencies
        .document_repository
        .create_document(&json!({ "content_type": "page" }))
        .await
        .unwrap()
        .id;
    workspace
        .state
        .dependencies
        .access_repository
        .set_relation(
            &SubjectId::user(author),
            "document",
            &doc_b.to_string(),
            "editor",
        )
        .await
        .unwrap();
    let fast_def = stamp(60);
    let mut crdt_b = workspace
        .state
        .dependencies
        .document_repository
        .load_document(doc_b)
        .await
        .unwrap()
        .unwrap()
        .into_document();
    let sv_b = crdt_b.state_vector();
    crdt_b.set_automation("fast_b", &fast_def).unwrap();
    persist_update(
        &workspace.state,
        doc_b,
        author,
        &crdt_b.encode_state_since(&sv_b),
    )
    .await
    .unwrap();

    let due_items = vec![
        DueAutomation {
            document_id: workspace.document,
            automation_id: "slow_a".to_owned(),
            author_id: author,
            name: "Weather".to_owned(),
            concurrency: planrs_automation::ConcurrencyPolicy::Single,
            definition: slow_def,
        },
        DueAutomation {
            document_id: doc_b,
            automation_id: "fast_b".to_owned(),
            author_id: author,
            name: "Stamp".to_owned(),
            concurrency: planrs_automation::ConcurrencyPolicy::Single,
            definition: fast_def,
        },
    ];

    let catalog = plugins.catalog();
    let semaphore = tokio::sync::Semaphore::new(1);
    let entered = gate.entered.notified();
    let state_clone = workspace.state.clone();
    let now = Utc::now();
    let batch = tokio::spawn(async move {
        run_scheduled_with_shared_tick_cache(&state_clone, due_items, now, &catalog, &semaphore)
            .await
    });
    entered.await;
    tokio::time::sleep(std::time::Duration::from_millis(25)).await;

    workspace
        .state
        .dependencies
        .access_repository
        .set_relation(
            &SubjectId::user(author),
            "document",
            &doc_b.to_string(),
            "viewer",
        )
        .await
        .unwrap();
    gate.release.notify_waiters();

    let results = batch.await.unwrap();
    assert_eq!(results, vec![Some((true, false)), Some((false, true))]);
    assert!(workspace.property("Temperature").await.is_some());
    let stored_b = workspace
        .state
        .dependencies
        .document_repository
        .load_document(doc_b)
        .await
        .unwrap()
        .unwrap()
        .into_document();
    assert!(stored_b.get_properties().unwrap().get("Stamp").is_none());
}
#[tokio::test]
async fn cloning_rewrites_self_references_preserves_cross_page_refs_and_executes_on_clone() {
    use crate::ports::repository::{DocumentBatchEntry, DocumentRepository as _};

    let workspace = Workspace::new().await;
    let author = workspace.member("ann", Some("editor")).await;
    let src_id = workspace.document;
    let src_page = src_id.to_string();
    let external_page = DocumentId::new().to_string();

    let mut score_id = String::new();
    let mut summary_id = String::new();
    let mut stamp_id = String::new();
    workspace
        .save(author, |doc| {
            score_id = doc
                .create_property(
                    &src_page,
                    "Score",
                    &json!({ "type": "integer", "value": 10 }),
                    0,
                )
                .unwrap();
            summary_id = doc
                .create_property(
                    &src_page,
                    "Summary",
                    &json!({ "type": "string", "value": "" }),
                    1,
                )
                .unwrap();
            stamp_id = doc
                .create_property(
                    &src_page,
                    "Stamp",
                    &json!({ "type": "string", "value": "init" }),
                    2,
                )
                .unwrap();
            let prop_xml = |id: &str| format!("<value doc=\"{src_page}\" property=\"{id}\"/>");
            doc.set_automation(
                "sched_self",
                &json!({
                    "name": "Hourly Stamp",
                    "enabled": true,
                    "rules": [{
                        "on": "<expression v=\"1\">every(time.hour)</expression>",
                        "then": [
                            {
                                "kind": "set",
                                "target": { "value": { "doc": src_page, "property": stamp_id } },
                                "value": "<expression v=\"1\">&quot;stamped&quot;</expression>"
                            },
                            {
                                "kind": "notify",
                                "title": "<expression v=\"1\">&quot;External ping&quot;</expression>",
                                "link": { "$ref": external_page, "property": stamp_id }
                            }
                        ]
                    }]
                }),
            )
            .unwrap();
            doc.set_automation(
                "local_score",
                &json!({
                    "name": "Score Summary",
                    "enabled": true,
                    "rules": [{
                        "on": format!("<expression v=\"1\">{}.changed</expression>", prop_xml(&score_id)),
                        "then": [{
                            "kind": "set",
                            "target": { "value": { "doc": src_page, "property": summary_id } },
                            "value": format!("<expression v=\"1\">`Score ${{{}}}`</expression>", prop_xml(&score_id))
                        }]
                    }]
                }),
            )
            .unwrap();
        })
        .await;

    let due = workspace.next_run().await;
    assert_eq!(workspace.tick(due).await.stored, 1);
    assert_eq!(
        workspace
            .stored()
            .await
            .automation_trace_summary("sched_self")
            .traces
            .len(),
        1
    );

    let direct_copy_id = DocumentId::new();
    workspace
        .documents
        .clone_document_with_id(src_id, direct_copy_id, &json!({}))
        .await
        .unwrap()
        .unwrap();

    let batch_copy_id = DocumentId::new();
    workspace
        .state
        .dependencies
        .document_batch_writer
        .apply_document_batch(
            author,
            &[DocumentBatchEntry {
                id: batch_copy_id,
                source: Some(src_id),
                properties: json!({}),
                update: None,
                relations: vec![(SubjectId::user(author), "editor".to_owned())],
                uploaded_blob: None,
            }],
        )
        .await
        .unwrap();

    for clone_id in [direct_copy_id, batch_copy_id] {
        let clone_page = clone_id.to_string();
        let mut clone_doc = workspace
            .documents
            .load_document(clone_id)
            .await
            .unwrap()
            .unwrap()
            .into_document();
        assert!(clone_doc.automation_traces().is_empty());
        let autos = clone_doc.automations();
        assert_eq!(autos.len(), 2);
        for (_, raw) in &autos {
            let serialized = raw.to_string();
            assert!(
                !serialized.contains(&src_page),
                "source page id leaked into cloned automation: {serialized}"
            );
            assert!(serialized.contains(&clone_page));
            let parsed = clone_doc.parse_automation(raw).unwrap();
            assert!(
                planrs_automation::analyze(&parsed).is_ok(),
                "cloned automation failed analysis: {:?}",
                planrs_automation::analyze(&parsed)
            );
        }
        let sched_raw = autos
            .iter()
            .find(|(id, _)| id == "sched_self")
            .map(|(_, v)| v.to_string())
            .unwrap();
        assert!(
            sched_raw.contains(&external_page),
            "cross-page ref must stay pointing at external page"
        );

        let listed = workspace
            .documents
            .list_document_automations(clone_id)
            .await
            .unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].automation, "sched_self");

        let ran = workspace
            .documents
            .run_scheduled_automation(clone_id, "sched_self", author, due + Duration::hours(2))
            .await
            .unwrap()
            .unwrap();
        assert!(
            matches!(ran.run.result, AutomationResult::Rules { .. }),
            "scheduled automation must execute on clone: {:?}",
            ran.run
        );

        clone_doc.enable_update_recording();
        let _ = clone_doc.take_local_changes();
        clone_doc
            .set_property_value(&score_id, &json!({ "type": "integer", "value": 88 }))
            .unwrap();
        let local_runs = clone_doc.run_triggered_automations(due.timestamp_millis() + 5_000);
        assert_eq!(local_runs.len(), 1);
        assert!(matches!(
            local_runs[0].result,
            AutomationResult::Rules { .. }
        ));
        assert_eq!(
            clone_doc.get_properties().unwrap().get("Summary"),
            Some(&json!({ "type": "string", "value": "Score 88" }))
        );
    }
}

#[tokio::test]
async fn trashed_document_automations_omit_next_run_at_until_restored() {
    let workspace = Workspace::new().await;
    let author = workspace.member("ann", Some("editor")).await;
    workspace.save_automation(author, "tick", &stamp(60)).await;
    let before = workspace.schedules().await;
    assert_eq!(before.len(), 1);
    assert!(before[0].next_run_at.is_some());
    let (status_before, body_before) = workspace.status(Some(author)).await;
    assert_eq!(status_before, StatusCode::OK);
    assert!(!body_before[0]["next_run_at"].is_null());

    workspace
        .state
        .dependencies
        .document_repository
        .delete_document(workspace.document, author)
        .await
        .unwrap();
    let trashed_repo = workspace.schedules().await;
    assert_eq!(trashed_repo.len(), 1);
    assert_eq!(trashed_repo[0].next_run_at, None);
    let (status_trashed, body_trashed) = workspace.status(Some(author)).await;
    assert_eq!(status_trashed, StatusCode::OK);
    assert_eq!(body_trashed[0]["next_run_at"], Value::Null);

    workspace
        .state
        .dependencies
        .document_repository
        .restore_document(workspace.document)
        .await
        .unwrap();
    let restored_repo = workspace.schedules().await;
    assert!(restored_repo[0].next_run_at.is_some());
    let (status_restored, body_restored) = workspace.status(Some(author)).await;
    assert_eq!(status_restored, StatusCode::OK);
    assert!(!body_restored[0]["next_run_at"].is_null());
}

#[tokio::test]
async fn semaphore_queued_run_reuses_valid_tick_cache_when_permissions_unchanged() {
    use crate::adapters::memory::{
        InMemoryAccessRepository, InMemoryDocumentBatchWriter, InMemoryInvitationRepository,
        InMemoryOnboardingRepository, InMemorySessionRepository, InMemoryUserRepository,
    };
    use crate::controller::router::Dependencies;

    let (plugins, _repositories, gate, weather_id) =
        installed_with_gate(vec![OPEN_METEO.to_owned()]).await;
    let users = Arc::new(InMemoryUserRepository::new());
    let access = Arc::new(InMemoryAccessRepository::sharing(&users));
    let documents = Arc::new(
        InMemoryDocumentRepository::default()
            .with_permission_generation(access.generation_counter()),
    );
    let state = Arc::new(AppState::new(Dependencies {
        user_repository: users.clone(),
        document_repository: documents.clone(),
        session_repository: Arc::new(InMemorySessionRepository::with_users(users.clone())),
        access_repository: access.clone(),
        onboarding_repository: Arc::new(InMemoryOnboardingRepository::with_users(users)),
        invitation_repository: Arc::new(InMemoryInvitationRepository::default()),
        document_batch_writer: Arc::new(InMemoryDocumentBatchWriter::new(
            documents.clone(),
            access.clone(),
        )),
        oidc: None,
        blob_store: super::tests::test_blob_store(),
        link_previews: None,
        repositories: None,
        plugins: Some(plugins.clone()),
        themes: None,
        pool_demand: None,
    }));
    let doc_a = state
        .dependencies
        .document_repository
        .create_document(&json!({ "content_type": "page" }))
        .await
        .unwrap()
        .id;
    let doc_b = state
        .dependencies
        .document_repository
        .create_document(&json!({ "content_type": "page" }))
        .await
        .unwrap()
        .id;
    let doc_c = state
        .dependencies
        .document_repository
        .create_document(&json!({ "content_type": "page" }))
        .await
        .unwrap()
        .id;
    let author = UserId::new();
    state
        .dependencies
        .user_repository
        .create_user(&User {
            id: author,
            username: "ann".to_string(),
            password_hash: "hash".to_string(),
            groups: vec!["member".to_string()],
            profile: crate::ports::repository::UserProfile::default(),
        })
        .await
        .unwrap();
    for doc_id in [doc_a, doc_b, doc_c] {
        state
            .dependencies
            .access_repository
            .set_relation(
                &SubjectId::user(author),
                "document",
                &doc_id.to_string(),
                "editor",
            )
            .await
            .unwrap();
    }
    let slow_def = weather_with_concurrency(weather_id, "single");
    let mut crdt_a = state
        .dependencies
        .document_repository
        .load_document(doc_a)
        .await
        .unwrap()
        .unwrap()
        .into_document();
    let sv_a = crdt_a.state_vector();
    crdt_a
        .create_property(
            &doc_a.to_string(),
            "Home",
            &json!({ "type": "coordinates", "value": { "lat": 1.5, "lng": 2.5 } }),
            1,
        )
        .unwrap();
    crdt_a
        .set_automation_with("slow_a", &slow_def, &plugins.catalog())
        .unwrap();
    persist_update(&state, doc_a, author, &crdt_a.encode_state_since(&sv_a))
        .await
        .unwrap();

    let fast_def = stamp(60);
    for (doc_id, auto_id) in [(doc_b, "fast_b"), (doc_c, "fast_c")] {
        let mut crdt = state
            .dependencies
            .document_repository
            .load_document(doc_id)
            .await
            .unwrap()
            .unwrap()
            .into_document();
        let sv = crdt.state_vector();
        crdt.set_automation(auto_id, &fast_def).unwrap();
        persist_update(&state, doc_id, author, &crdt.encode_state_since(&sv))
            .await
            .unwrap();
    }

    let due_items = vec![
        DueAutomation {
            document_id: doc_a,
            automation_id: "slow_a".to_owned(),
            author_id: author,
            name: "Weather".to_owned(),
            concurrency: planrs_automation::ConcurrencyPolicy::Single,
            definition: slow_def,
        },
        DueAutomation {
            document_id: doc_b,
            automation_id: "fast_b".to_owned(),
            author_id: author,
            name: "Stamp".to_owned(),
            concurrency: planrs_automation::ConcurrencyPolicy::Single,
            definition: fast_def.clone(),
        },
        DueAutomation {
            document_id: doc_c,
            automation_id: "fast_c".to_owned(),
            author_id: author,
            name: "Stamp".to_owned(),
            concurrency: planrs_automation::ConcurrencyPolicy::Single,
            definition: fast_def,
        },
    ];
    let catalog = plugins.catalog();
    let semaphore = tokio::sync::Semaphore::new(1);
    let entered = gate.entered.notified();
    let state_clone = state.clone();
    let now = Utc::now();
    let reads_before = access.subject_reads();
    let batch = tokio::spawn(async move {
        run_scheduled_with_shared_tick_cache(&state_clone, due_items, now, &catalog, &semaphore)
            .await
    });
    tokio::time::timeout(std::time::Duration::from_secs(5), entered)
        .await
        .expect("slow_a should enter plugin gate");
    tokio::time::sleep(std::time::Duration::from_millis(25)).await;
    gate.release.notify_waiters();

    let results = batch.await.unwrap();
    assert_eq!(
        results,
        vec![
            Some((true, false)),
            Some((true, false)),
            Some((true, false))
        ]
    );
    let reads_delta = access.subject_reads() - reads_before;
    assert_eq!(
        reads_delta, 2,
        "semaphore-queued runs with unchanged permission_generation must reuse TickCache (only slow_a initial + post-plugin recheck)"
    );
}

#[tokio::test]
async fn tick_cache_invalidates_across_semaphore_wait_for_document_and_user_mutations() {
    use crate::adapters::memory::{
        InMemoryAccessRepository, InMemoryDocumentBatchWriter, InMemoryInvitationRepository,
        InMemoryOnboardingRepository, InMemorySessionRepository, InMemoryUserRepository,
    };
    use crate::controller::router::Dependencies;

    #[derive(Clone, Copy)]
    enum MutationKind {
        FolderMove,
        ParentChange,
        DocumentTrash,
        ContentTypeChange,
        CreateUserWithIdentityEmptyGroups,
        PurgeTrashed,
    }

    for kind in [
        MutationKind::FolderMove,
        MutationKind::ParentChange,
        MutationKind::DocumentTrash,
        MutationKind::ContentTypeChange,
        MutationKind::CreateUserWithIdentityEmptyGroups,
        MutationKind::PurgeTrashed,
    ] {
        let (plugins, _repositories, gate, weather_id) =
            installed_with_gate(vec![OPEN_METEO.to_owned()]).await;
        let users = Arc::new(InMemoryUserRepository::new());
        let access = Arc::new(InMemoryAccessRepository::sharing(&users));
        let documents = Arc::new(
            InMemoryDocumentRepository::default()
                .with_permission_generation(access.generation_counter()),
        );
        let state = Arc::new(AppState::new(Dependencies {
            user_repository: users.clone(),
            document_repository: documents.clone(),
            session_repository: Arc::new(InMemorySessionRepository::with_users(users.clone())),
            access_repository: access.clone(),
            onboarding_repository: Arc::new(InMemoryOnboardingRepository::with_users(users)),
            invitation_repository: Arc::new(InMemoryInvitationRepository::default()),
            document_batch_writer: Arc::new(InMemoryDocumentBatchWriter::new(
                documents.clone(),
                access.clone(),
            )),
            oidc: None,
            blob_store: super::tests::test_blob_store(),
            link_previews: None,
            repositories: None,
            plugins: Some(plugins.clone()),
            themes: None,
            pool_demand: None,
        }));
        let author = UserId::new();
        state
            .dependencies
            .user_repository
            .create_user(&User {
                id: author,
                username: "ann".to_string(),
                password_hash: "hash".to_string(),
                groups: vec!["member".to_string()],
                profile: crate::ports::repository::UserProfile::default(),
            })
            .await
            .unwrap();
        let doc_a = state
            .dependencies
            .document_repository
            .create_document(&json!({ "content_type": "page" }))
            .await
            .unwrap()
            .id;
        let doc_b = state
            .dependencies
            .document_repository
            .create_document(&json!({ "content_type": "page" }))
            .await
            .unwrap()
            .id;
        let target_doc = state
            .dependencies
            .document_repository
            .create_document(&json!({ "content_type": "page", "folder": "f1" }))
            .await
            .unwrap()
            .id;
        let trashed_for_purge = state
            .dependencies
            .document_repository
            .create_document(&json!({ "content_type": "page" }))
            .await
            .unwrap()
            .id;
        if matches!(kind, MutationKind::PurgeTrashed) {
            state
                .dependencies
                .document_repository
                .delete_document(trashed_for_purge, author)
                .await
                .unwrap();
        }
        for doc_id in [doc_a, doc_b] {
            state
                .dependencies
                .access_repository
                .set_relation(
                    &SubjectId::user(author),
                    "document",
                    &doc_id.to_string(),
                    "editor",
                )
                .await
                .unwrap();
        }
        let slow_def = weather_with_concurrency(weather_id, "single");
        let mut crdt_a = state
            .dependencies
            .document_repository
            .load_document(doc_a)
            .await
            .unwrap()
            .unwrap()
            .into_document();
        let sv_a = crdt_a.state_vector();
        crdt_a
            .create_property(
                &doc_a.to_string(),
                "Home",
                &json!({ "type": "coordinates", "value": { "lat": 1.5, "lng": 2.5 } }),
                1,
            )
            .unwrap();
        crdt_a
            .set_automation_with("slow_a", &slow_def, &plugins.catalog())
            .unwrap();
        persist_update(&state, doc_a, author, &crdt_a.encode_state_since(&sv_a))
            .await
            .unwrap();

        let fast_def = stamp(60);
        let mut crdt_b = state
            .dependencies
            .document_repository
            .load_document(doc_b)
            .await
            .unwrap()
            .unwrap()
            .into_document();
        let sv_b = crdt_b.state_vector();
        crdt_b.set_automation("fast_b", &fast_def).unwrap();
        persist_update(&state, doc_b, author, &crdt_b.encode_state_since(&sv_b))
            .await
            .unwrap();

        let due_items = vec![
            DueAutomation {
                document_id: doc_a,
                automation_id: "slow_a".to_owned(),
                author_id: author,
                name: "Weather".to_owned(),
                concurrency: planrs_automation::ConcurrencyPolicy::Single,
                definition: slow_def,
            },
            DueAutomation {
                document_id: doc_b,
                automation_id: "fast_b".to_owned(),
                author_id: author,
                name: "Stamp".to_owned(),
                concurrency: planrs_automation::ConcurrencyPolicy::Single,
                definition: fast_def,
            },
        ];
        let catalog = plugins.catalog();
        let semaphore = tokio::sync::Semaphore::new(1);
        let entered = gate.entered.notified();
        let state_clone = state.clone();
        let now = Utc::now();
        let reads_before = access.subject_reads();
        let batch = tokio::spawn(async move {
            run_scheduled_with_shared_tick_cache(&state_clone, due_items, now, &catalog, &semaphore)
                .await
        });
        tokio::time::timeout(std::time::Duration::from_secs(5), entered)
            .await
            .expect("slow_a should enter plugin gate");
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;

        match kind {
            MutationKind::FolderMove => {
                state
                    .dependencies
                    .document_repository
                    .update_document_properties(target_doc, &json!({ "folder": "f2" }))
                    .await
                    .unwrap();
            }
            MutationKind::ParentChange => {
                state
                    .dependencies
                    .document_repository
                    .update_document_properties(target_doc, &json!({ "parent": doc_a.to_string() }))
                    .await
                    .unwrap();
            }
            MutationKind::DocumentTrash => {
                state
                    .dependencies
                    .document_repository
                    .delete_document(target_doc, author)
                    .await
                    .unwrap();
            }
            MutationKind::ContentTypeChange => {
                state
                    .dependencies
                    .document_repository
                    .update_document_properties(target_doc, &json!({ "content_type": "note" }))
                    .await
                    .unwrap();
            }
            MutationKind::CreateUserWithIdentityEmptyGroups => {
                state
                    .dependencies
                    .user_repository
                    .create_user_with_identity(
                        &User {
                            id: UserId::new(),
                            username: "oidc_empty".to_string(),
                            password_hash: String::new(),
                            groups: Vec::new(),
                            profile: crate::ports::repository::UserProfile::default(),
                        },
                        "https://issuer.example",
                        "sub-empty",
                    )
                    .await
                    .unwrap();
            }
            MutationKind::PurgeTrashed => {
                let purged = state
                    .dependencies
                    .document_repository
                    .purge_trashed_before(Utc::now() + Duration::days(1))
                    .await
                    .unwrap();
                assert_eq!(purged, 1);
            }
        }
        gate.release.notify_waiters();

        let results = batch.await.unwrap();
        assert_eq!(results, vec![Some((true, false)), Some((true, false))]);
        let reads_delta = access.subject_reads() - reads_before;
        assert_eq!(
            reads_delta, 3,
            "mutation during semaphore wait must invalidate TickCache so fast_b performs a fresh relation read"
        );
    }
}

#[tokio::test]
async fn unauthorized_cross_doc_poll_deadline_ref_does_not_leak_via_last_run_at_or_last_result() {
    const POLL: &str = "11111111-1111-4111-8111-111111111198";
    let workspace = Workspace::new().await;
    let attacker = workspace.member("mallory", Some("editor")).await;
    let page = workspace.document.to_string();
    let victim_doc = workspace
        .state
        .dependencies
        .document_repository
        .create_document(&json!({
            "content_type": "page",
            "title": "Secret Roadmap",
            "cutoff": { "type": "date", "value": "2030-08-10" }
        }))
        .await
        .unwrap()
        .id;
    let mut prop_id = String::new();
    workspace
        .save(attacker, |doc| {
            prop_id = doc
                .create_property(&page, "Leak", &json!({ "type": "string", "value": "" }), 1)
                .unwrap();
            doc.add_block(
                &json!({
                    "id": POLL,
                    "type": "poll",
                    "poll": {
                        "question": "Probe?",
                        "deadlineRef": { "$ref": victim_doc.to_string(), "property": "cutoff" }
                    }
                }),
                None,
                None,
            )
            .unwrap();
            let poll_chip = format!(r#"<value block="{POLL}" doc="{page}"/>"#);
            doc.set_automation(
                "probe",
                &json!({
                    "name": "Probe",
                    "enabled": true,
                    "rules": [{
                        "on": format!(r#"<expression v="1">{poll_chip}.deadline</expression>"#),
                        "then": [{
                            "kind": "set",
                            "target": { "value": { "doc": page, "property": prop_id } },
                            "value": r#"<expression v="1">trigger.deadline</expression>"#
                        }]
                    }]
                }),
            )
            .unwrap();
        })
        .await;

    let (code_before, status_before) = workspace.status(Some(attacker)).await;
    assert_eq!(code_before, StatusCode::OK);
    assert_eq!(status_before[0]["next_run_at"], Value::Null);
    assert_eq!(status_before[0]["last_run_at"], Value::Null);
    assert_eq!(status_before[0]["last_result"], Value::Null);

    let secret_fire_at = DateTime::parse_from_rfc3339("2030-08-11T00:00:00Z")
        .unwrap()
        .with_timezone(&Utc);
    let ticked = workspace.tick(secret_fire_at).await;
    assert_eq!(ticked.stored, 0);
    assert_eq!(ticked.failed, 0);

    let (code_after, status_after) = workspace.status(Some(attacker)).await;
    assert_eq!(code_after, StatusCode::OK);
    assert_eq!(status_after[0]["next_run_at"], Value::Null);
    assert_eq!(status_after[0]["last_run_at"], Value::Null);
    assert_eq!(status_after[0]["last_result"], Value::Null);
    assert_eq!(
        workspace.property("Leak").await.unwrap()["value"],
        json!("")
    );
}
