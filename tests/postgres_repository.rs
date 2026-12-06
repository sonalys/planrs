//! The PostgreSQL repository against a real database: the storage and
//! retention rules of DR-0006 that the in-memory fakes cannot prove
//! (row locking, compaction, purge, sessions, connection settings).
//!
//! Skipped unless `PLANRS_TEST_DATABASE_URL` points at a PostgreSQL database
//! the suite may fill. Each test migrates a schema of its own and drops it at
//! the end, so the suite can be re-run and its tests can run side by side.
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::print_stdout,
    clippy::print_stderr,
    reason = "test support code reports and fails loudly"
)]

use std::{
    collections::{BTreeMap, HashMap},
    future::Future,
    sync::atomic::{AtomicU32, Ordering},
    time::{Duration, Instant},
};

use chrono::Utc;
use planrs::{
    adapters::{
        document_cache::Flushed,
        postgres::{PoolConfig, PostgresRepository},
    },
    crdt::{CrdtDocument, derived_property_id},
    ports::repository::{
        AccessRepository, DocumentBatchEntry, DocumentBatchWriter, DocumentId, DocumentRepository,
        InvitationId, InvitationRepository, LoadedDocument, RepositoryError, RoleDeletion,
        SessionRepository, SubjectId, User, UserId, UserProfile, UserRepository,
    },
};
use serde_json::{Value, json};
use sqlx::{PgPool, Row, postgres::PgPoolOptions};

const DATABASE_URL_VARIABLE: &str = "PLANRS_TEST_DATABASE_URL";

struct Database {
    repository: PostgresRepository,
    /// Reads and writes the tables directly, for what the repository does
    /// not expose.
    pool: PgPool,
    /// The repository's URL, scoped to the test schema.
    url: String,
}

/// Runs `test` against a freshly migrated schema and drops the schema
/// afterwards, also when the test panics.
async fn with_database<Test, Running>(test: Test)
where
    Test: FnOnce(Database) -> Running,
    Running: Future<Output = ()> + Send + 'static,
{
    with_configured_database(PoolConfig::default(), test).await;
}

/// `with_database` with the repository's pool under `config`.
async fn with_configured_database<Test, Running>(config: PoolConfig, test: Test)
where
    Test: FnOnce(Database) -> Running,
    Running: Future<Output = ()> + Send + 'static,
{
    static SCHEMAS: AtomicU32 = AtomicU32::new(0);
    let Ok(url) = std::env::var(DATABASE_URL_VARIABLE) else {
        eprintln!("skipping the PostgreSQL repository test: set {DATABASE_URL_VARIABLE}");
        return;
    };
    let schema = format!(
        "planrs_repository_{}_{}_{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("system clock after epoch")
            .as_nanos(),
        SCHEMAS.fetch_add(1, Ordering::Relaxed)
    );
    let admin = PgPoolOptions::new()
        .max_connections(1)
        .connect(&url)
        .await
        .expect("connect to PostgreSQL");
    sqlx::query(sqlx::AssertSqlSafe(format!("CREATE SCHEMA {schema}")))
        .execute(&admin)
        .await
        .expect("create the test schema");

    // Every connection of the repository must resolve the tables in the test
    // schema, and the repository only takes a URL.
    let separator = if url.contains('?') { '&' } else { '?' };
    let scoped = format!("{url}{separator}options=-c%20search_path%3D{schema}");
    // The migrator waits for one lock per database, which the other tests'
    // migrations hold in turn; that wait must not run into the short
    // timeouts some tests configure.
    PostgresRepository::connect(&scoped)
        .await
        .expect("connect the migrating repository")
        .migrate()
        .await
        .expect("run the migrations");
    let repository = PostgresRepository::connect_with(&scoped, config)
        .await
        .expect("connect the repository");
    let pool = PgPoolOptions::new()
        .max_connections(3)
        .connect(&scoped)
        .await
        .expect("connect to the test schema");

    let outcome = tokio::spawn(test(Database {
        repository,
        pool,
        url: scoped,
    }))
    .await;
    sqlx::query(sqlx::AssertSqlSafe(format!("DROP SCHEMA {schema} CASCADE")))
        .execute(&admin)
        .await
        .expect("drop the test schema");
    if let Err(error) = outcome {
        std::panic::resume_unwind(error.into_panic());
    }
}

/// The update a client sends for a new document with these properties.
fn first_update(properties: &[(&str, Value)]) -> Vec<u8> {
    let mut document = CrdtDocument::new();
    document
        .define_shape("page".into(), BTreeMap::new())
        .unwrap();
    for (name, value) in properties {
        document.set_property(name, &value.clone()).unwrap();
    }
    document.encode_state()
}

/// The update a client sends after setting one property on a copy of `state`.
#[expect(
    clippy::needless_pass_by_value,
    reason = "call sites pass `json!` literals"
)]
fn edit_of(state: &[u8], name: &str, value: Value) -> Vec<u8> {
    let mut document = CrdtDocument::restore(state, &[]).unwrap();
    let before = document.state_vector();
    document.set_property(name, &value).unwrap();
    document.encode_state_since(&before)
}

/// An update that changes the document's content and none of its
/// properties: it is stored, and leaves the listing data as it is. Writing
/// a property the value it already holds would make no update at all
/// (`NFR-RELIABILITY-021`).
fn content_edit_of(state: &[u8]) -> Vec<u8> {
    let mut document = CrdtDocument::restore(state, &[]).unwrap();
    let before = document.state_vector();
    document
        .insert_page_block(0, &json!({"id": "block", "type": "text"}))
        .unwrap();
    document.encode_state_since(&before)
}

impl Database {
    /// A stored document with exactly `properties` and no content update,
    /// as the server stores a blob document: an update would replace the
    /// properties outside the CRDT projection.
    async fn insert(&self, properties: Value) -> DocumentId {
        let id = DocumentId::new();
        self.repository
            .create_document_with_id(id, &properties)
            .await
            .unwrap();
        id
    }

    /// A stored page with one update by `author`.
    async fn seed(&self, author: UserId, properties: Value) -> DocumentId {
        let id = DocumentId::new();
        self.repository
            .create_document_with_id(id, &properties)
            .await
            .unwrap();
        self.repository
            .append_update(id, author, &first_update(&[("title", json!("Seed"))]))
            .await
            .unwrap()
            .unwrap();
        id
    }

    /// The current state of a document as stored: its snapshot with the
    /// updates that are only in the log applied. Reads the tables directly,
    /// not the repository's cache.
    async fn state(&self, id: DocumentId) -> Vec<u8> {
        let row = sqlx::query(
            "SELECT snapshot, snapshot_event_id, state_current FROM documents WHERE id = $1",
        )
        .bind(id.as_uuid())
        .fetch_one(&self.pool)
        .await
        .unwrap();
        let snapshot: Vec<u8> = row.get("snapshot");
        if row.get("state_current") {
            return snapshot;
        }
        let tail: Vec<Vec<u8>> = sqlx::query_scalar(
            "SELECT update_data FROM document_updates \
             WHERE document_id = $1 AND id > $2 ORDER BY id",
        )
        .bind(id.as_uuid())
        .bind(row.get::<i64, _>("snapshot_event_id"))
        .fetch_all(&self.pool)
        .await
        .unwrap();
        CrdtDocument::restore(&snapshot, &tail)
            .unwrap()
            .encode_state()
    }

    /// `(snapshot_event_id, state_current)` of a document row.
    async fn document_row(&self, id: DocumentId) -> (i64, bool) {
        let row =
            sqlx::query("SELECT snapshot_event_id, state_current FROM documents WHERE id = $1")
                .bind(id.as_uuid())
                .fetch_one(&self.pool)
                .await
                .unwrap();
        (row.get("snapshot_event_id"), row.get("state_current"))
    }

    /// Another server on the same database, with nothing cached: what the
    /// server is after a restart.
    async fn restarted(&self) -> PostgresRepository {
        PostgresRepository::connect(&self.url)
            .await
            .expect("connect a second repository")
    }

    /// Writes back the cached documents and expects no failure.
    async fn flush(&self) -> usize {
        let flushed = self.repository.flush_documents().await;
        assert_eq!(flushed.failed, 0, "a write-back failed");
        flushed.written
    }

    /// The row's `xmin`: it changes whenever the row is written.
    async fn row_version(&self, id: DocumentId) -> String {
        sqlx::query_scalar("SELECT xmin::text FROM documents WHERE id = $1")
            .bind(id.as_uuid())
            .fetch_one(&self.pool)
            .await
            .unwrap()
    }

    async fn exists(&self, id: DocumentId) -> bool {
        self.repository
            .get_document_summary(id)
            .await
            .unwrap()
            .is_some()
    }

    async fn loaded_properties(&self, id: DocumentId) -> serde_json::Map<String, Value> {
        self.repository
            .load_document(id)
            .await
            .unwrap()
            .unwrap()
            .document()
            .get_properties()
            .unwrap()
    }

    /// Waits until some backend is blocked on a lock `blocker` holds.
    async fn wait_until_blocked_by(&self, blocker: i32) {
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            let waiting: bool = sqlx::query_scalar(
                "SELECT EXISTS (SELECT 1 FROM pg_stat_activity \
                 WHERE $1 = ANY(pg_blocking_pids(pid)))",
            )
            .bind(blocker)
            .fetch_one(&self.pool)
            .await
            .unwrap();
            if waiting {
                return;
            }
            assert!(
                Instant::now() < deadline,
                "no statement blocked on a lock {blocker} holds"
            );
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }
}

/// The newest event of a document's log.
async fn newest_event(pool: &PgPool, id: DocumentId) -> i64 {
    sqlx::query_scalar("SELECT MAX(id) FROM document_updates WHERE document_id = $1")
        .bind(id.as_uuid())
        .fetch_one(pool)
        .await
        .unwrap()
}

async fn backend_pid(connection: &mut sqlx::PgConnection) -> i32 {
    sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(connection)
        .await
        .unwrap()
}

/// An update that sets `name`, written under the CRDT client `client` on
/// top of `state`.
fn edit_as(client: u64, state: &[u8], name: &str, value: &str) -> Vec<u8> {
    use yrs::{Map as _, ReadTxn as _, Transact as _, updates::decoder::Decode as _};
    let peer = yrs::Doc::with_client_id(client);
    let properties = peer.get_or_insert_map(planrs::crdt::PROPERTIES_ROOT);
    peer.transact_mut()
        .apply_update(yrs::Update::decode_v1(state).unwrap())
        .unwrap();
    let before = peer.transact().state_vector();
    properties.insert(&mut peer.transact_mut(), name, value);
    peer.transact().encode_state_as_update_v1(&before)
}

/// An update, as CRDT client `client`, that registers `member` among the
/// members the document tags, or with `tagged` false takes them out.
fn mention_as(client: u64, state: &[u8], member: UserId, tagged: bool) -> Vec<u8> {
    use yrs::{Map as _, ReadTxn as _, Transact as _, updates::decoder::Decode as _};
    let peer = yrs::Doc::with_client_id(client);
    let mentions = peer.get_or_insert_map(planrs::crdt::MENTIONS_ROOT);
    peer.transact_mut()
        .apply_update(yrs::Update::decode_v1(state).unwrap())
        .unwrap();
    let before = peer.transact().state_vector();
    if tagged {
        mentions.insert(&mut peer.transact_mut(), member.to_string(), true);
    } else {
        mentions.remove(&mut peer.transact_mut(), &member.to_string());
    }
    peer.transact().encode_state_as_update_v1(&before)
}

/// The documents that tag `member`, newest first, with when they did.
async fn tagging(
    repository: &PostgresRepository,
    member: UserId,
) -> Vec<(DocumentId, chrono::DateTime<Utc>)> {
    repository
        .list_documents_mentioning(member, None, 50)
        .await
        .unwrap()
        .into_iter()
        .map(|entry| (entry.document.id, entry.mentioned_at))
        .collect()
}

// FR-COLLAB-031: whom a document tags is stored with the update that
// changes it and survives a restart; a member still tagged keeps when they
// were first tagged; a copy and a batch document tag whom their state
// does; a document in trash is not listed.
#[tokio::test]
async fn who_a_document_tags_is_stored_with_the_update_that_changes_it() {
    with_database(|database| async move {
        let (author, ann, bob) = (UserId::new(), UserId::new(), UserId::new());
        let id = database
            .seed(author, json!({ "content_type": "page" }))
            .await;
        let tag = |state: Vec<u8>, member, tagged| mention_as(51, &state, member, tagged);
        database
            .repository
            .append_update(id, author, &tag(database.state(id).await, ann, true))
            .await
            .unwrap()
            .unwrap();
        let tagged_ann = tagging(&database.repository, ann).await;
        assert_eq!(
            tagged_ann.iter().map(|(id, _)| *id).collect::<Vec<_>>(),
            [id]
        );

        // Tagging Bob keeps when Ann was tagged.
        database
            .repository
            .append_update(id, author, &tag(database.state(id).await, bob, true))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(tagging(&database.repository, ann).await, tagged_ann);
        assert_eq!(tagging(&database.repository, bob).await.len(), 1);

        // Untagging Ann takes her out; a property change leaves Bob.
        database
            .repository
            .append_update(id, author, &tag(database.state(id).await, ann, false))
            .await
            .unwrap()
            .unwrap();
        database
            .repository
            .append_update(
                id,
                author,
                &edit_as(52, &database.state(id).await, "title", "Retitled"),
            )
            .await
            .unwrap()
            .unwrap();
        assert!(tagging(&database.repository, ann).await.is_empty());
        assert_eq!(tagging(&database.repository, bob).await.len(), 1);

        // A copy tags whom its source does, and so does a batch document
        // whose update tags someone.
        let copy = DocumentId::new();
        database
            .repository
            .clone_document_with_id(id, copy, &json!({}))
            .await
            .unwrap()
            .unwrap();
        let batched = DocumentId::new();
        database
            .repository
            .apply_document_batch(
                author,
                &[DocumentBatchEntry {
                    id: batched,
                    source: None,
                    properties: json!({ "content_type": "page" }),
                    update: Some(mention_as(
                        61,
                        &CrdtDocument::new().encode_state(),
                        ann,
                        true,
                    )),
                    relations: Vec::new(),
                }],
            )
            .await
            .unwrap();
        let restarted = database.restarted().await;
        let mut tagging_bob = tagging(&restarted, bob)
            .await
            .into_iter()
            .map(|(id, _)| id)
            .collect::<Vec<_>>();
        tagging_bob.sort();
        let mut expected = vec![id, copy];
        expected.sort();
        assert_eq!(tagging_bob, expected);
        assert_eq!(
            tagging(&restarted, ann)
                .await
                .into_iter()
                .map(|(id, _)| id)
                .collect::<Vec<_>>(),
            [batched]
        );

        // In trash, the copy is not listed.
        assert!(restarted.delete_document(copy, author).await.unwrap());
        assert_eq!(
            tagging(&restarted, bob)
                .await
                .into_iter()
                .map(|(id, _)| id)
                .collect::<Vec<_>>(),
            [id]
        );
    })
    .await;
}

/// An automation that stamps `Stamp` with `"done"`, every `every_minutes`.
fn stamp(every_minutes: u32) -> Value {
    json!({
        "name": "Stamp",
        "context": { "stamp": { "kind": "property", "name": "Stamp" } },
        "when": [{ "kind": "schedule", "every_minutes": every_minutes }],
        "then": [{ "kind": "set", "handle": "stamp", "value": "\"done\"" }]
    })
}

// FR-AUTO-065, DR-0064: a cron schedule is projected with its next time
// computed in Rust, and a claim moves it to the pattern's next time after
// now, once however many were missed.
#[tokio::test]
async fn cron_schedules_are_projected_and_claimed_from_their_pattern() {
    with_database(|database| async move {
        let ann = UserId::new();
        let id = database.seed(ann, json!({ "content_type": "page" })).await;
        let repository = &database.repository;
        let mut daily = stamp(60);
        daily["when"] = json!([{ "kind": "schedule", "cron": "15 6 * * *", "time_zone": "UTC" }]);
        let state = database.state(id).await;
        let mut document = CrdtDocument::restore(&state, &[]).unwrap();
        let before = document.state_vector();
        document.set_automation("daily", &daily).unwrap();
        repository
            .append_update(id, ann, &document.encode_state_since(&before))
            .await
            .unwrap()
            .unwrap();

        let listed = repository.list_document_automations(id).await.unwrap();
        assert_eq!(listed.len(), 1);
        let due = listed[0].next_run_at.expect("the pattern's next time");
        assert_eq!(due.format("%H:%M").to_string(), "06:15");
        assert!(due > Utc::now() && due <= Utc::now() + chrono::Duration::days(1));
        assert_eq!(
            (listed[0].every_minutes, &listed[0].schedule_error),
            (None, &None)
        );

        // Claimed three days late: run once, next at 06:15 after now.
        let late = due + chrono::Duration::days(3) + chrono::Duration::hours(1);
        let claimed = repository.claim_due_automations(late, 64).await.unwrap();
        assert_eq!(claimed.len(), 1);
        assert_eq!(claimed[0].automation_id, "daily");
        let after = repository.list_document_automations(id).await.unwrap();
        assert_eq!(after[0].next_run_at, Some(due + chrono::Duration::days(4)));
        assert!(
            repository
                .claim_due_automations(late, 64)
                .await
                .unwrap()
                .is_empty()
        );

        // FR-AUTO-069: a row an older version could not schedule is read
        // again and runs.
        sqlx::query(
            "UPDATE document_automations SET next_run_at = NULL, schedule_error = 'unknown zone' \
             WHERE document_id = $1",
        )
        .bind(id.as_uuid())
        .execute(&database.pool)
        .await
        .unwrap();
        assert_eq!(
            repository
                .reschedule_unreadable_automations(late)
                .await
                .unwrap(),
            1
        );
        let again = repository.list_document_automations(id).await.unwrap();
        assert_eq!(again[0].schedule_error, None);
        assert_eq!(again[0].next_run_at, Some(due + chrono::Duration::days(4)));
        assert!(again[0].anchor_at.is_some());
    })
    .await;
}

/// The update a client sends after saving the automation `id` on a copy of
/// `state`, or removing it for `None`.
fn automation_of(state: &[u8], id: &str, definition: Option<&Value>) -> Vec<u8> {
    let mut document = CrdtDocument::restore(state, &[]).unwrap();
    let before = document.state_vector();
    match definition {
        Some(definition) => document.set_automation(id, definition).unwrap(),
        None => assert!(document.remove_automation(id)),
    }
    document.encode_state_since(&before)
}

/// `(automation_id, author_id, every_minutes, next_run_at)` of a document's
/// projected automations, read from the table.
async fn projected(
    pool: &PgPool,
    id: DocumentId,
) -> Vec<(String, uuid::Uuid, i32, chrono::DateTime<Utc>)> {
    sqlx::query_as(
        "SELECT automation_id, author_id, every_minutes, next_run_at \
         FROM document_automations WHERE document_id = $1 ORDER BY automation_id",
    )
    .bind(id.as_uuid())
    .fetch_all(pool)
    .await
    .unwrap()
}

// DR-0074 package E4a (FR-AUTO-021, FR-AUTO-152): an automation stored
// with rules whose header holds a schedule is projected from the stored
// document, whose page the load declares, its interval as `every` names it.
#[tokio::test]
async fn a_rule_on_a_schedule_is_projected() {
    with_database(|database| async move {
        let ann = UserId::new();
        let id = database.seed(ann, json!({ "content_type": "page" })).await;
        let page = id.to_string();
        let mut client = CrdtDocument::restore(&database.state(id).await, &[]).unwrap();
        client.declare_page(&page).unwrap();
        let before = client.state_vector();
        let stamp = client
            .create_property(&page, "Stamp", &json!({ "type": "integer", "value": 0 }), 1)
            .unwrap();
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
        client.set_automation("hourly", &rules).unwrap();
        database
            .repository
            .append_update(id, ann, &client.encode_state_since(&before))
            .await
            .unwrap()
            .unwrap();
        let saved = projected(&database.pool, id).await;
        assert_eq!(saved.len(), 1, "{saved:?}");
        assert_eq!(
            (saved[0].0.as_str(), saved[0].1, saved[0].2),
            ("hourly", ann.as_uuid(), 60)
        );
    })
    .await;
}

// FR-AUTO-021: what a document schedules is stored with the update that
// changes its automations: the author is whoever last changed a
// definition, and an update that leaves it keeps its author and its next
// run; a removed automation is no longer stored. A copy and a batch
// document schedule what their state does.
// FR-AUTO-023, FR-AUTO-024: a due automation is claimed once, a row
// another claim holds is skipped rather than waited for, a claim moves the
// next run one interval past the claim however many were missed, and a
// document in trash has none claimed.
// FR-AUTO-020, FR-AUTO-025: a run stores the author's update and its
// result is listed.
#[tokio::test]
async fn scheduled_automations_are_projected_and_claimed_once() {
    with_database(|database| async move {
        let (ann, bob) = (UserId::new(), UserId::new());
        let id = database.seed(ann, json!({ "content_type": "page" })).await;
        let repository = &database.repository;
        repository
            .append_update(
                id,
                ann,
                &automation_of(&database.state(id).await, "stamp", Some(&stamp(60))),
            )
            .await
            .unwrap()
            .unwrap();
        let saved = projected(&database.pool, id).await;
        assert_eq!(saved.len(), 1);
        assert_eq!(
            (saved[0].0.as_str(), saved[0].1, saved[0].2),
            ("stamp", ann.as_uuid(), 60)
        );
        let first_run = saved[0].3;

        // Bob's property change leaves Ann's automation as it was.
        repository
            .append_update(
                id,
                bob,
                &edit_of(&database.state(id).await, "title", json!("Retitled")),
            )
            .await
            .unwrap()
            .unwrap();
        assert_eq!(projected(&database.pool, id).await, saved);

        // Bob saving another automation changes the register but not Ann's
        // definition: hers keeps its author and next run. So does Bob
        // removing his again.
        repository
            .append_update(
                id,
                bob,
                &automation_of(&database.state(id).await, "zeta", Some(&stamp(1440))),
            )
            .await
            .unwrap()
            .unwrap();
        let both = projected(&database.pool, id).await;
        assert_eq!(both.len(), 2);
        assert_eq!(both[0], saved[0]);
        assert_eq!((both[1].0.as_str(), both[1].1), ("zeta", bob.as_uuid()));
        repository
            .append_update(
                id,
                bob,
                &automation_of(&database.state(id).await, "zeta", None),
            )
            .await
            .unwrap()
            .unwrap();
        assert_eq!(projected(&database.pool, id).await, saved);

        // Bob changes the definition: his, one interval after his update.
        repository
            .append_update(
                id,
                bob,
                &automation_of(&database.state(id).await, "stamp", Some(&stamp(30))),
            )
            .await
            .unwrap()
            .unwrap();
        let changed = projected(&database.pool, id).await;
        assert_eq!((changed[0].1, changed[0].2), (bob.as_uuid(), 30));
        assert!(changed[0].3 < first_run);
        let due = changed[0].3;

        // Not due yet.
        assert!(
            repository
                .claim_due_automations(due - chrono::Duration::seconds(1), 64)
                .await
                .unwrap()
                .is_empty()
        );
        // A row another claim holds is skipped, not waited for.
        let mut holder = database.pool.begin().await.unwrap();
        sqlx::query("SELECT 1 FROM document_automations WHERE document_id = $1 FOR UPDATE")
            .bind(id.as_uuid())
            .execute(&mut *holder)
            .await
            .unwrap();
        let back = due + chrono::Duration::hours(5);
        assert!(
            repository
                .claim_due_automations(back, 64)
                .await
                .unwrap()
                .is_empty()
        );
        holder.rollback().await.unwrap();

        // Two claims at once: one of them has it.
        let restarted = database.restarted().await;
        let (first, second) = tokio::join!(
            repository.claim_due_automations(back, 64),
            restarted.claim_due_automations(back, 64)
        );
        let mut claimed = first.unwrap();
        claimed.extend(second.unwrap());
        assert_eq!(claimed.len(), 1, "{claimed:?}");
        assert_eq!(claimed[0].document_id, id);
        assert_eq!(claimed[0].automation_id, "stamp");
        assert_eq!(claimed[0].author_id, bob);
        assert_eq!(claimed[0].name, "Stamp");
        // Missed hours run once: the next run is one interval on.
        assert!(
            repository
                .claim_due_automations(back, 64)
                .await
                .unwrap()
                .is_empty()
        );
        assert_eq!(
            projected(&database.pool, id).await[0].3,
            back + chrono::Duration::minutes(30)
        );

        // The run stores Bob's update, and its result is listed.
        let run = repository
            .run_scheduled_automation(id, "stamp", bob, back)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(run.outcome.stored().unwrap().actor_id, bob);
        let result = json!({ "automation": "stamp", "result": "ran" });
        repository
            .record_automation_run(id, "stamp", back, &result)
            .await
            .unwrap();
        let listed = restarted.list_document_automations(id).await.unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].automation, "stamp");
        assert_eq!(listed[0].every_minutes, Some(30));
        assert_eq!(listed[0].last_run_at, Some(back));
        assert_eq!(listed[0].last_result, Some(result));
        assert_eq!(
            database.loaded_properties(id).await["Stamp"]["value"],
            json!("done")
        );

        // A copy and a batch document schedule what their state does.
        let copy = DocumentId::new();
        repository
            .clone_document_with_id(id, copy, &json!({}))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(projected(&database.pool, copy).await[0].1, bob.as_uuid());
        let batched = DocumentId::new();
        repository
            .apply_document_batch(
                ann,
                &[DocumentBatchEntry {
                    id: batched,
                    source: None,
                    properties: json!({ "content_type": "page" }),
                    update: Some(automation_of(
                        &CrdtDocument::new().encode_state(),
                        "nightly",
                        Some(&stamp(1440)),
                    )),
                    relations: Vec::new(),
                }],
            )
            .await
            .unwrap();
        let nightly = projected(&database.pool, batched).await;
        assert_eq!(
            (nightly[0].0.as_str(), nightly[0].1, nightly[0].2),
            ("nightly", ann.as_uuid(), 1440)
        );

        // In trash, nothing of the document is claimed.
        assert!(repository.delete_document(batched, ann).await.unwrap());
        let later = back + chrono::Duration::days(3);
        let mut claimed: Vec<DocumentId> = repository
            .claim_due_automations(later, 64)
            .await
            .unwrap()
            .into_iter()
            .map(|due| due.document_id)
            .collect();
        claimed.sort();
        let mut expected = vec![id, copy];
        expected.sort();
        assert_eq!(claimed, expected);

        // Removed, it is no longer stored.
        repository
            .append_update(
                id,
                bob,
                &automation_of(&database.state(id).await, "stamp", None),
            )
            .await
            .unwrap()
            .unwrap();
        assert!(projected(&database.pool, id).await.is_empty());
        assert!(
            restarted
                .list_document_automations(id)
                .await
                .unwrap()
                .is_empty()
        );
    })
    .await;
}

// FR-COLLAB-024: who writes under a CRDT client is stored with the update
// that first wrote under it, so a server that starts later still refuses
// another member's update under it, and the server's own edits are nobody
// else's.
#[tokio::test]
async fn a_crdt_client_stays_its_members_across_a_restart() {
    with_database(|database| async move {
        let (ann, bob) = (UserId::new(), UserId::new());
        let id = database.seed(ann, json!({ "content_type": "page" })).await;
        let state = database.state(id).await;
        database
            .repository
            .append_update(id, ann, &edit_as(41, &state, "one", "ann"))
            .await
            .unwrap()
            .unwrap();
        let state = database.state(id).await;
        let foreign = edit_as(41, &state, "two", "bob");
        assert!(matches!(
            database.repository.append_update(id, bob, &foreign).await,
            Err(RepositoryError::ForeignClient)
        ));

        let restarted = database.restarted().await;
        assert!(matches!(
            restarted.append_update(id, bob, &foreign).await,
            Err(RepositoryError::ForeignClient)
        ));
        // Under a client of his own, and Ann under hers, both are stored.
        restarted
            .append_update(id, bob, &edit_as(42, &state, "two", "bob"))
            .await
            .unwrap()
            .unwrap();
        let state = restarted
            .load_document(id)
            .await
            .unwrap()
            .unwrap()
            .state()
            .to_vec();
        restarted
            .append_update(id, ann, &edit_as(41, &state, "three", "ann"))
            .await
            .unwrap()
            .unwrap();
        let owners: Value = sqlx::query_scalar("SELECT crdt_clients FROM documents WHERE id = $1")
            .bind(id.as_uuid())
            .fetch_one(&database.pool)
            .await
            .unwrap();
        assert_eq!(owners["41"], json!(ann.to_string()));
        assert_eq!(owners["42"], json!(bob.to_string()));
    })
    .await;
}

/// What a device's `edit` of a copy of `state`, declared the page `page`,
/// sends, and the copy's state after it.
fn page_edit(
    state: &[u8],
    page: DocumentId,
    edit: impl FnOnce(&mut CrdtDocument),
) -> (Vec<u8>, Vec<u8>) {
    let mut device = CrdtDocument::restore(state, &[]).unwrap();
    device.declare_page(&page.to_string()).unwrap();
    let before = device.state_vector();
    edit(&mut device);
    (device.encode_state_since(&before), device.encode_state())
}

/// The listing properties of a document, as stored.
async fn listed(repository: &PostgresRepository, id: DocumentId) -> Value {
    repository
        .get_document_summary(id)
        .await
        .unwrap()
        .unwrap()
        .properties
}

// FR-PROP-094, FR-PROP-092, FR-PROP-101 (DR-0068 6a-3b): with pages read
// by id, the server declares a page's document when it loads it, so the
// listing is the projection: a rename moves the listing key, a removal
// drops it, and of two properties carrying one name the oldest is listed.
// A table row, a page with a `source`, keeps its properties by name; a
// server that does not read pages by id reads the stored keys.
#[tokio::test]
async fn a_page_read_by_id_lists_the_projection_of_its_properties() {
    with_database(|database| async move {
        let repository = database.repository.clone().with_pages_by_id(true);
        let author = UserId::new();
        let page = DocumentId::new();
        repository
            .create_document_with_id(page, &json!({ "content_type": "page" }))
            .await
            .unwrap();
        let (_, state) = page_edit(&first_update(&[("title", json!("Plan"))]), page, |device| {
            device
                .create_property(&page.to_string(), "Status", &json!("Open"), 10)
                .unwrap();
        });
        repository
            .append_update(page, author, &state)
            .await
            .unwrap();
        assert_eq!(
            listed(&repository, page).await,
            json!({ "content_type": "page", "title": "Plan", "Status": "Open" })
        );
        let id = derived_property_id(&page.to_string(), "Status").unwrap();

        let (update, state) = page_edit(&state, page, |device| {
            device.rename_property(&id, "State").unwrap();
        });
        repository
            .append_update(page, author, &update)
            .await
            .unwrap();
        assert_eq!(
            listed(&repository, page).await,
            json!({ "content_type": "page", "title": "Plan", "State": "Open" })
        );

        let (update, state) = page_edit(&state, page, |device| {
            device.remove_property_by_id(&id).unwrap();
        });
        repository
            .append_update(page, author, &update)
            .await
            .unwrap();
        assert_eq!(
            listed(&repository, page).await,
            json!({ "content_type": "page", "title": "Plan" })
        );

        // Two devices at once: one creates `Due`, the other renames an
        // older property to `Due`. The older one is listed.
        let (newer, _) = page_edit(&state, page, |device| {
            device
                .create_property(&page.to_string(), "Due", &json!("newer"), 30)
                .unwrap();
        });
        let (older, _) = page_edit(&state, page, |device| {
            let id = device
                .create_property(&page.to_string(), "Was", &json!("older"), 20)
                .unwrap();
            device.rename_property(&id, "Due").unwrap();
        });
        repository
            .append_update(page, author, &newer)
            .await
            .unwrap();
        repository
            .append_update(page, author, &older)
            .await
            .unwrap();
        assert_eq!(listed(&repository, page).await["Due"], json!("older"));

        // Loaded again from the tables, the page is declared from its row.
        let restarted = database.restarted().await.with_pages_by_id(true);
        let loaded = restarted.load_document(page).await.unwrap().unwrap();
        assert_eq!(
            loaded.document().get_properties().unwrap()["Due"],
            json!("older")
        );
        assert!(
            !database
                .restarted()
                .await
                .with_pages_by_id(false)
                .load_document(page)
                .await
                .unwrap()
                .unwrap()
                .document()
                .get_properties()
                .unwrap()
                .contains_key("Due"),
            "a server not reading pages by id reads the stored keys"
        );

        // A table row keeps its properties by name.
        let row = DocumentId::new();
        repository
            .create_document_with_id(row, &json!({ "content_type": "page" }))
            .await
            .unwrap();
        let update = first_update(&[("source", json!(page.to_string())), ("Done", json!(true))]);
        repository
            .append_update(row, author, &update)
            .await
            .unwrap();
        assert_eq!(listed(&repository, row).await["Done"], json!(true));
    })
    .await;
}

// FR-PROP-094, FR-PROP-101 (DR-0068 6a-3b): with pages read by id, a
// server that loads several documents at once after a restart declares
// each page from its row: a page reads its properties through the
// projection, a table row (a page with a `source`) by name, and a document
// of another content type by stored key.
#[tokio::test]
async fn documents_loaded_at_once_after_a_restart_are_declared_from_their_rows() {
    with_database(|database| async move {
        let author = UserId::new();
        let ids = [DocumentId::new(), DocumentId::new(), DocumentId::new()];
        let [page, row, note] = ids;
        for (id, content_type) in [(page, "page"), (row, "page"), (note, "note")] {
            database
                .repository
                .create_document_with_id(id, &json!({ "content_type": content_type }))
                .await
                .unwrap();
        }
        for id in [page, note] {
            let (_, state) = page_edit(&first_update(&[("title", json!("Plan"))]), id, |device| {
                device
                    .create_property(&id.to_string(), "Status", &json!("Open"), 10)
                    .unwrap();
            });
            database
                .repository
                .append_update(id, author, &state)
                .await
                .unwrap();
        }
        let update = first_update(&[("source", json!(page.to_string())), ("Done", json!(true))]);
        database
            .repository
            .append_update(row, author, &update)
            .await
            .unwrap();

        let restarted = database.restarted().await.with_pages_by_id(true);
        let loaded = restarted.load_documents(&ids).await.unwrap();
        let properties = |id: DocumentId| {
            loaded[&id]
                .as_ref()
                .unwrap()
                .document()
                .get_properties()
                .unwrap()
        };
        assert_eq!(properties(page)["Status"], json!("Open"));
        assert_eq!(properties(row)["Done"], json!(true));
        let status = derived_property_id(&note.to_string(), "Status").unwrap();
        assert!(!properties(note).contains_key("Status"));
        assert_eq!(properties(note)[&status], json!("Open"));
        let row_alone = restarted.load_document(row).await.unwrap().unwrap();
        assert_eq!(
            row_alone.document().get_properties().unwrap()["Done"],
            json!(true)
        );
    })
    .await;
}

// FR-PROP-094, FR-PROP-101 (DR-0068 6a-3b): a REST change of a cached
// document's content type makes its next use declare it from its row as it
// is now: a page then reads its properties by id, and a page that becomes
// another content type by stored key again.
#[tokio::test]
async fn a_content_type_changed_while_cached_declares_the_document_again() {
    with_database(|database| async move {
        let repository = database.repository.clone().with_pages_by_id(true);
        let author = UserId::new();
        let id = DocumentId::new();
        repository
            .create_document_with_id(id, &json!({ "content_type": "note" }))
            .await
            .unwrap();
        let (_, state) = page_edit(&first_update(&[("title", json!("Plan"))]), id, |device| {
            device
                .create_property(&id.to_string(), "Status", &json!("Open"), 10)
                .unwrap();
        });
        repository.append_update(id, author, &state).await.unwrap();
        let properties =
            |loaded: Option<LoadedDocument>| loaded.unwrap().document().get_properties().unwrap();
        let read = properties(repository.load_document(id).await.unwrap());
        assert!(!read.contains_key("Status"), "a note reads stored keys");

        repository
            .update_document_properties(id, &json!({ "content_type": "page" }))
            .await
            .unwrap();
        let read = properties(repository.load_document(id).await.unwrap());
        assert_eq!(read["Status"], json!("Open"));
        let status = derived_property_id(&id.to_string(), "Status").unwrap();
        let (update, _) = page_edit(&state, id, |device| {
            device.set_property_value(&status, &json!("Done")).unwrap();
        });
        repository.append_update(id, author, &update).await.unwrap();
        assert_eq!(listed(&repository, id).await["Status"], json!("Done"));

        repository
            .update_document_properties(id, &json!({ "content_type": "note" }))
            .await
            .unwrap();
        let read = properties(repository.load_document(id).await.unwrap());
        assert!(!read.contains_key("Status"));
    })
    .await;
}

// NFR-RELIABILITY-001, DR-0050: an acknowledged update is in the log. A
// server that stops without writing anything back, as in a crash, loses
// none of it.
#[tokio::test]
async fn an_acknowledged_update_survives_a_restart_without_a_write_back() {
    with_database(|database| async move {
        // Properties by name, so a plain copy writes them: a page reads its
        // own by id (DR-0068 (l)).
        let author = UserId::new();
        let id = database
            .seed(author, json!({ "content_type": "note" }))
            .await;
        let mut last = 0;
        for status in ["one", "two", "three"] {
            let state = database
                .repository
                .load_document(id)
                .await
                .unwrap()
                .unwrap()
                .document()
                .encode_state();
            last = database
                .repository
                .append_update(id, author, &edit_of(&state, "status", json!(status)))
                .await
                .unwrap()
                .unwrap()
                .stored()
                .expect("stored")
                .id;
        }
        assert!(
            !database.document_row(id).await.1,
            "nothing was written back"
        );

        let restarted = database.restarted().await;
        let loaded = restarted.load_document(id).await.unwrap().unwrap();
        assert_eq!(loaded.last_event_id, last);
        let properties = loaded.document().get_properties().unwrap();
        assert_eq!(properties.get("title"), Some(&json!("Seed")));
        assert_eq!(properties.get("status"), Some(&json!("three")));
        // The restarted server writes the snapshot back at its first flush.
        assert_eq!(
            restarted.flush_documents().await,
            Flushed {
                written: 1,
                failed: 0
            }
        );
        assert_eq!(database.document_row(id).await, (last, true));
    })
    .await;
}

// NFR-RELIABILITY-005, DR-0050: a write-back waits for an update that holds
// the row's KEY SHARE lock, as every log insert does, and stores it in the
// snapshot although the cached copy never saw it.
#[tokio::test]
async fn a_write_back_stores_an_update_committed_while_it_waited() {
    with_database(|database| async move {
        // Properties by name, so a plain copy writes them: a page reads its
        // own by id (DR-0068 (l)).
        let author = UserId::new();
        let id = database
            .seed(author, json!({ "content_type": "note" }))
            .await;
        assert!(
            !database.document_row(id).await.1,
            "the seed is only in the log"
        );
        let late = edit_of(&database.state(id).await, "status", json!("late"));

        // Another writer of the log: its event's foreign key holds the row's
        // KEY SHARE lock until it commits.
        let mut writer = database.pool.begin().await.unwrap();
        let writer_pid = backend_pid(&mut writer).await;
        let late_event_id: i64 = sqlx::query_scalar(
            "INSERT INTO document_updates (document_id, actor_id, update_data) \
             VALUES ($1, $2, $3) RETURNING id",
        )
        .bind(id.as_uuid())
        .bind(author.as_uuid())
        .bind(&late)
        .fetch_one(&mut *writer)
        .await
        .unwrap();

        let flush = tokio::spawn({
            let repository = database.repository.clone();
            async move { repository.flush_documents().await }
        });
        database.wait_until_blocked_by(writer_pid).await;
        writer.commit().await.unwrap();
        assert_eq!(
            flush.await.unwrap(),
            Flushed {
                written: 1,
                failed: 0
            }
        );

        assert_eq!(database.document_row(id).await, (late_event_id, true));
        let stored = CrdtDocument::restore(&database.state(id).await, &[]).unwrap();
        assert_eq!(
            stored.get_properties().unwrap().get("status"),
            Some(&json!("late")),
            "the snapshot skipped the update committed behind the cached copy"
        );
        let cached = database
            .repository
            .load_document(id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(cached.last_event_id, late_event_id);
        assert_eq!(
            cached.document().get_properties().unwrap().get("status"),
            Some(&json!("late")),
            "the cached copy did not take the merged update"
        );
    })
    .await;
}

// NFR-RELIABILITY-001, NFR-RELIABILITY-005, DR-0050: two servers on one
// database, each with its own cached copy, append at the same moment. The
// second one's statement cannot see the first's uncommitted event. Neither
// update may be lost: not by a load, and not by a write-back that stores the
// second server's copy, which never saw the first update.
#[tokio::test]
async fn two_servers_appending_at_once_lose_no_update() {
    with_database(|database| async move {
        // Properties by name, so a plain copy writes them: a page reads its
        // own by id (DR-0068 (l)).
        let author = UserId::new();
        let id = database
            .seed(author, json!({ "content_type": "note" }))
            .await;
        let state = database.state(id).await;
        let other = database.restarted().await;
        other.load_document(id).await.unwrap().unwrap();

        // The other server's append, held open before it commits.
        let mut first = database.pool.begin().await.unwrap();
        let first_event_id: i64 = sqlx::query_scalar(
            "INSERT INTO document_updates (document_id, actor_id, update_data) \
             VALUES ($1, $2, $3) RETURNING id",
        )
        .bind(id.as_uuid())
        .bind(author.as_uuid())
        .bind(edit_of(&state, "status", json!("first")))
        .fetch_one(&mut *first)
        .await
        .unwrap();
        // This server's append; no property changes, so only the log does.
        let second = database
            .repository
            .append_update(id, author, &content_edit_of(&state))
            .await
            .unwrap()
            .unwrap()
            .stored()
            .expect("stored");
        assert!(second.id > first_event_id);
        first.commit().await.unwrap();

        assert_eq!(database.flush().await, 1);
        assert_eq!(database.document_row(id).await, (second.id, true));
        for (name, repository) in [
            ("this server", &database.repository),
            ("a restarted server", &database.restarted().await),
        ] {
            let loaded = repository.load_document(id).await.unwrap().unwrap();
            assert_eq!(loaded.last_event_id, second.id, "{name}");
            assert_eq!(
                loaded.document().get_properties().unwrap().get("status"),
                Some(&json!("first")),
                "{name} lost the other server's update"
            );
        }
        // The other server's copy is behind; its next update reloads it.
        let refreshed = edit_of(&state, "status", json!("third"));
        let third = other
            .append_update(id, author, &refreshed)
            .await
            .unwrap()
            .unwrap()
            .stored()
            .expect("stored");
        assert!(third.id > second.id);
        assert_eq!(other.flush_documents().await.failed, 0);
        assert_eq!(database.document_row(id).await, (third.id, true));
    })
    .await;
}

// NFR-RELIABILITY-002: an update to a trashed document is refused, and the
// cached copy keeps nothing of it.
#[tokio::test]
async fn an_update_to_a_trashed_document_is_refused() {
    with_database(|database| async move {
        let author = UserId::new();
        let id = database
            .seed(author, json!({ "content_type": "page" }))
            .await;
        let state = database.state(id).await;
        assert!(
            database
                .repository
                .delete_document(id, author)
                .await
                .unwrap()
        );
        let error = database
            .repository
            .append_update(id, author, &edit_of(&state, "status", json!("late")))
            .await
            .unwrap_err();
        assert!(
            matches!(error, RepositoryError::DocumentTrashed),
            "{error:?}"
        );
        assert_eq!(database.loaded_properties(id).await.get("status"), None);
    })
    .await;
}

// NFR-RELIABILITY-005, DR-0050: an update that waits for a write-back reads
// the row as the write-back committed it. Read from the statement's own
// snapshot, the row would still look behind and the update would leave the
// snapshot marked current without it.
#[tokio::test]
async fn an_update_behind_a_write_back_marks_the_snapshot_behind_again() {
    with_database(|database| async move {
        let author = UserId::new();
        let id = database
            .seed(author, json!({ "content_type": "page" }))
            .await;
        assert!(
            !database.document_row(id).await.1,
            "the seed is only in the log"
        );
        let state = database.state(id).await;
        let written_through = newest_event(&database.pool, id).await;

        // A write-back, as another server does it, that has not committed.
        let mut write_back = database.pool.begin().await.unwrap();
        let write_back_pid = backend_pid(&mut write_back).await;
        sqlx::query("SELECT id FROM documents WHERE id = $1 FOR UPDATE")
            .bind(id.as_uuid())
            .execute(&mut *write_back)
            .await
            .unwrap();
        sqlx::query(
            "UPDATE documents SET snapshot = $2, snapshot_event_id = $3, state_current = true \
             WHERE id = $1",
        )
        .bind(id.as_uuid())
        .bind(&state)
        .bind(written_through)
        .execute(&mut *write_back)
        .await
        .unwrap();

        // The same title again: the update changes neither the listing nor
        // the author, so only `state_current` can make it write the row.
        let update = tokio::spawn({
            let repository = database.repository.clone();
            let edit = content_edit_of(&state);
            async move { repository.append_update(id, author, &edit).await }
        });
        database.wait_until_blocked_by(write_back_pid).await;
        write_back.commit().await.unwrap();
        let event = update
            .await
            .unwrap()
            .unwrap()
            .unwrap()
            .stored()
            .expect("stored");

        assert_eq!(
            database.document_row(id).await,
            (written_through, false),
            "the row was left current behind the update"
        );
        let loaded = database
            .restarted()
            .await
            .load_document(id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(loaded.last_event_id, event.id, "a load skipped the update");
    })
    .await;
}

// NFR-RELIABILITY-012, NFR-RELIABILITY-010: the listing projection, author,
// and activity are stored with the update. An update that changes none of
// them does not write the row; the flush stores the snapshot and moves the
// modification time to the newest update.
#[tokio::test]
async fn an_update_stores_its_listing_data_and_a_flush_the_rest() {
    with_database(|database| async move {
        let author = UserId::new();
        let id = database
            .insert(json!({ "content_type": "page", "folder": "projects" }))
            .await;
        let first = database
            .repository
            .append_update(id, author, &first_update(&[("title", json!("Listed"))]))
            .await
            .unwrap()
            .unwrap()
            .stored()
            .expect("stored");
        let summary = database
            .repository
            .get_document_summary(id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(summary.properties["title"], json!("Listed"));
        assert_eq!(summary.properties["folder"], json!("projects"));
        let activity = database
            .repository
            .get_document_activity(id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(activity.author_id, Some(author));
        assert_eq!(activity.last_editor_id, Some(author));

        // One editing session, two edits that change no listing data. The
        // first is the session's first write under its CRDT client, which
        // the row records (`FR-COLLAB-024`); the second writes the log only.
        let state = database
            .repository
            .load_document(id)
            .await
            .unwrap()
            .unwrap()
            .document()
            .encode_state();
        let mut session = CrdtDocument::restore(&state, &[]).unwrap();
        session.enable_update_recording();
        let mut content_edit = |block: &str| {
            session
                .insert_page_block(0, &json!({"id": block, "type": "text"}))
                .unwrap();
            session.take_recorded_update().unwrap()
        };
        database
            .repository
            .append_update(id, author, &content_edit("one"))
            .await
            .unwrap()
            .unwrap();
        let version = database.row_version(id).await;
        let second = database
            .repository
            .append_update(id, author, &content_edit("two"))
            .await
            .unwrap()
            .unwrap()
            .stored()
            .expect("stored");
        assert!(second.id > first.id);
        assert_eq!(
            database.row_version(id).await,
            version,
            "an update that changes no listing data rewrote the row"
        );
        let profile = database
            .repository
            .list_user_activity(author, None, 10)
            .await
            .unwrap();
        assert_eq!(profile.len(), 1);
        assert_eq!(profile[0].activity_count, 3);
        assert_eq!(profile[0].last_event_id, second.id);

        assert_eq!(database.flush().await, 1);
        assert_eq!(database.document_row(id).await, (second.id, true));
        let summary = database
            .repository
            .get_document_summary(id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(summary.updated_at, second.created_at);
        assert_eq!(database.flush().await, 0, "nothing is left to write back");
    })
    .await;
}

// NFR-RELIABILITY-008, NFR-RELIABILITY-009: past the capacity, a document
// with updates to store stays until a flush stores them, then the least
// recently used one goes.
#[tokio::test]
async fn eviction_lets_go_of_the_least_recently_used_document_once_stored() {
    with_database(|database| async move {
        let repository = database.repository.clone().with_document_cache_capacity(1);
        let author = UserId::new();
        let mut documents = Vec::new();
        for title in ["First", "Second"] {
            let id = DocumentId::new();
            repository
                .create_document_with_id(id, &json!({ "content_type": "page" }))
                .await
                .unwrap();
            repository
                .append_update(id, author, &first_update(&[("title", json!(title))]))
                .await
                .unwrap()
                .unwrap();
            documents.push(id);
        }
        let [first, second] = documents[..] else {
            unreachable!()
        };
        assert_eq!(
            repository.cached_documents(),
            2,
            "nothing unstored was let go"
        );
        assert!(!database.document_row(first).await.1);

        assert_eq!(repository.flush_documents().await.written, 2);
        assert_eq!(repository.cached_documents(), 1);
        for id in [first, second] {
            assert_eq!(
                database.document_row(id).await,
                (newest_event(&database.pool, id).await, true)
            );
        }
    })
    .await;
}

// NFR-RELIABILITY-014, NFR-RELIABILITY-010: the server's write-back task
// stores the snapshot of a document nobody uses any more and lets go of it.
#[tokio::test]
async fn the_write_back_task_lets_go_of_an_idle_document() {
    with_database(|database| async move {
        let author = UserId::new();
        let id = database
            .seed(author, json!({ "content_type": "page" }))
            .await;
        assert_eq!(database.repository.cached_documents(), 1);
        let task = database
            .repository
            .spawn_document_write_back(Duration::from_millis(50), Duration::from_millis(100));
        let deadline = Instant::now() + Duration::from_secs(10);
        while database.repository.cached_documents() > 0 {
            assert!(Instant::now() < deadline, "the idle document stayed cached");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        task.abort();
        assert_eq!(
            database.document_row(id).await,
            (newest_event(&database.pool, id).await, true),
            "the idle document's snapshot was not stored"
        );
    })
    .await;
}

// NFR-RELIABILITY-013
#[tokio::test]
async fn a_purged_document_is_neither_served_nor_written_back() {
    with_database(|database| async move {
        let author = UserId::new();
        let id = database
            .seed(author, json!({ "content_type": "page" }))
            .await;
        assert!(
            database
                .repository
                .delete_document(id, author)
                .await
                .unwrap()
        );
        assert_eq!(
            database
                .repository
                .purge_trashed_before(Utc::now() + chrono::Duration::seconds(1))
                .await
                .unwrap(),
            1
        );
        assert_eq!(database.repository.cached_documents(), 0);
        assert_eq!(database.flush().await, 0);

        // A document made later under the same id starts empty.
        database
            .repository
            .create_document_with_id(id, &json!({ "content_type": "page" }))
            .await
            .unwrap();
        assert_eq!(database.loaded_properties(id).await.get("title"), None);
    })
    .await;
}

// DR-0006, DR-0050: a load of a document that is not cached reads its row
// and its tail from one snapshot. A newer snapshot stored between the two
// reads, with the events it contains compacted away, must not leave the
// load with the old snapshot and no tail.
#[tokio::test]
async fn a_load_reads_the_row_and_its_tail_from_one_snapshot() {
    with_database(|database| async move {
        // Properties by name, so a plain copy writes them: a page reads its
        // own by id (DR-0068 (l)).
        let actor = UserId::new();
        let id = database
            .seed(actor, json!({ "content_type": "note" }))
            .await;
        let edit = edit_of(&database.state(id).await, "status", json!("tail"));
        let event = database
            .repository
            .append_update(id, actor, &edit)
            .await
            .unwrap()
            .unwrap()
            .stored()
            .expect("stored");
        assert!(!database.document_row(id).await.1, "the tail is in the log");
        let current = database.state(id).await;

        // A compaction that holds the log until the load has read the row.
        let mut compaction = database.pool.begin().await.unwrap();
        let compaction_pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
            .fetch_one(&mut *compaction)
            .await
            .unwrap();
        sqlx::query("LOCK TABLE document_updates IN ACCESS EXCLUSIVE MODE")
            .execute(&mut *compaction)
            .await
            .unwrap();
        // A server that has not cached the document reads it from storage.
        let reader = tokio::spawn({
            let repository = database.restarted().await;
            async move { repository.load_document(id).await }
        });
        database.wait_until_blocked_by(compaction_pid).await;
        // Meanwhile the snapshot catches up and the events it holds go.
        sqlx::query(
            "UPDATE documents SET snapshot = $2, snapshot_event_id = $3, state_current = true \
             WHERE id = $1",
        )
        .bind(id.as_uuid())
        .bind(&current)
        .bind(event.id)
        .execute(&mut *compaction)
        .await
        .unwrap();
        sqlx::query("DELETE FROM document_updates WHERE document_id = $1")
            .bind(id.as_uuid())
            .execute(&mut *compaction)
            .await
            .unwrap();
        compaction.commit().await.unwrap();

        let loaded = reader.await.unwrap().unwrap().unwrap();
        assert_eq!(loaded.last_event_id, event.id);
        let properties = loaded.document().get_properties().unwrap();
        assert_eq!(properties.get("title"), Some(&json!("Seed")));
        assert_eq!(
            properties.get("status"),
            Some(&json!("tail")),
            "the load missed the compacted tail"
        );
    })
    .await;
}

// NFR-WS-005, DR-0050, FR-WS-015: summaries and documents read as a batch
// are what reading them one at a time returns: a document whose snapshot is
// behind its log gets its tail, an id that names no document has no entry,
// one whose state does not decode has its own error, and what was read is
// cached.
#[tokio::test]
async fn summaries_and_documents_are_read_as_a_batch() {
    with_database(|database| async move {
        // Properties by name, so a plain copy writes them: a page reads its
        // own by id (DR-0068 (l)).
        let author = UserId::new();
        let behind = database
            .seed(author, json!({ "content_type": "note" }))
            .await;
        let current = database
            .seed(author, json!({ "content_type": "note" }))
            .await;
        let blank = database.insert(json!({ "content_type": "note" })).await;
        database.flush().await;
        let edit = edit_of(&database.state(behind).await, "status", json!("tail"));
        database
            .repository
            .append_update(behind, author, &edit)
            .await
            .unwrap()
            .unwrap();
        assert!(
            !database.document_row(behind).await.1,
            "the tail is in the log"
        );
        assert!(database.document_row(current).await.1);
        let missing = DocumentId::new();
        let ids = [behind, current, blank, missing, behind];

        // A server that has cached none of them.
        let repository = database.restarted().await;
        let mut summaries = repository.get_document_summaries(&ids).await.unwrap();
        summaries.sort_by_key(|summary| summary.id);
        let mut found = vec![behind, current, blank];
        found.sort_unstable();
        assert_eq!(
            summaries
                .iter()
                .map(|summary| summary.id)
                .collect::<Vec<_>>(),
            found
        );
        for summary in &summaries {
            let alone = repository
                .get_document_summary(summary.id)
                .await
                .unwrap()
                .unwrap();
            assert_eq!(summary.properties, alone.properties);
            assert_eq!(summary.updated_at, alone.updated_at);
            assert_eq!(summary.deleted_at, alone.deleted_at);
        }

        let loaded: HashMap<DocumentId, LoadedDocument> = repository
            .load_documents(&ids)
            .await
            .unwrap()
            .into_iter()
            .map(|(id, document)| (id, document.unwrap()))
            .collect();
        assert_eq!(loaded.len(), 3);
        assert!(!loaded.contains_key(&missing));
        assert_eq!(
            loaded[&behind].last_event_id,
            newest_event(&database.pool, behind).await
        );
        let properties = loaded[&behind].document().get_properties().unwrap();
        assert_eq!(properties.get("title"), Some(&json!("Seed")));
        assert_eq!(
            properties.get("status"),
            Some(&json!("tail")),
            "the batch missed the tail"
        );
        assert_eq!(
            loaded[&current].last_event_id,
            newest_event(&database.pool, current).await
        );
        assert_eq!(
            loaded[&blank].last_event_id,
            database.document_row(blank).await.0
        );
        assert_eq!(repository.cached_documents(), 3);

        // The same as another server reading them one at a time.
        let alone = database.restarted().await;
        for id in found {
            let one = alone.load_document(id).await.unwrap().unwrap();
            assert_eq!(one.last_event_id, loaded[&id].last_event_id, "{id}");
            assert_eq!(
                one.document().get_properties().unwrap(),
                loaded[&id].document().get_properties().unwrap(),
                "{id}"
            );
        }

        // FR-WS-015: a document whose stored state does not decode fails
        // alone, with the error loading it alone gives, and is not cached;
        // the rest of the batch is read.
        sqlx::query("UPDATE documents SET snapshot = $2, state_current = true WHERE id = $1")
            .bind(blank.as_uuid())
            .bind(vec![0xff_u8, 0xff, 0xff, 0xff, 0xff])
            .execute(&database.pool)
            .await
            .unwrap();
        let repository = database.restarted().await;
        let lone = repository
            .load_document(blank)
            .await
            .err()
            .expect("a lone load fails");
        let loaded = repository.load_documents(&ids).await.unwrap();
        assert_eq!(loaded.len(), 3);
        let error = loaded[&blank]
            .as_ref()
            .err()
            .expect("the undecodable document fails");
        assert_eq!(error.to_string(), lone.to_string());
        assert!(
            loaded[&behind].is_ok(),
            "{:?}",
            loaded[&behind].as_ref().err()
        );
        assert!(
            loaded[&current].is_ok(),
            "{:?}",
            loaded[&current].as_ref().err()
        );
        assert_eq!(repository.cached_documents(), 2);
    })
    .await;
}

// DR-0006, DR-0016: compaction deletes the oldest events; who created a
// document, and whom its clones are attributed to, must not move with it.
#[tokio::test]
async fn compaction_does_not_change_the_author() {
    with_database(|database| async move {
        let first = UserId::new();
        let second = UserId::new();
        let id = database
            .seed(
                first,
                json!({ "content_type": "page", "folder": "projects" }),
            )
            .await;
        let created_at = database
            .repository
            .get_document_summary(id)
            .await
            .unwrap()
            .unwrap()
            .created_at;

        // The second member writes under a CRDT client of their own.
        // A page reads its properties by id (DR-0068 (l)).
        let mut client = CrdtDocument::restore(&database.state(id).await, &[]).unwrap();
        client.declare_page(&id.to_string()).unwrap();
        client.enable_update_recording();
        for index in 0..5 {
            client
                .create_property(&id.to_string(), &format!("p{index}"), &json!(index), 1)
                .unwrap();
            let update = client.take_recorded_update().unwrap();
            database
                .repository
                .append_update(id, second, &update)
                .await
                .unwrap()
                .unwrap();
        }
        // Compaction only touches events the stored snapshot contains.
        assert_eq!(database.flush().await, 1);

        let removed = database
            .repository
            .compact_document_updates(Utc::now() + chrono::Duration::days(1), 2)
            .await
            .unwrap();
        assert_eq!(removed, 4, "the first user's event is among the removed");
        let events = database
            .repository
            .list_updates(id, None, 10)
            .await
            .unwrap()
            .unwrap();
        assert!(events.iter().all(|event| event.actor_id == second));

        let activity = database
            .repository
            .get_document_activity(id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(activity.author_id, Some(first));
        assert_eq!(activity.author_at, Some(created_at));
        assert_eq!(activity.last_editor_id, Some(second));
        assert_eq!(
            activity.last_editor_at,
            events.first().map(|e| e.created_at)
        );
        assert_eq!(
            database
                .repository
                .list_documents_created_by(first, None, 10)
                .await
                .unwrap()
                .iter()
                .map(|document| document.id)
                .collect::<Vec<_>>(),
            vec![id]
        );

        // Clones made after compaction still belong to the first user.
        let clone = database
            .repository
            .clone_document(id, &json!({}))
            .await
            .unwrap()
            .unwrap();
        let batch_clone = DocumentId::new();
        database
            .repository
            .apply_document_batch(
                second,
                &[DocumentBatchEntry {
                    id: batch_clone,
                    source: Some(id),
                    properties: json!({}),
                    update: None,
                    relations: Vec::new(),
                }],
            )
            .await
            .unwrap();
        for copy in [clone.id, batch_clone] {
            let activity = database
                .repository
                .get_document_activity(copy)
                .await
                .unwrap()
                .unwrap();
            assert_eq!(activity.author_id, Some(first), "clone {copy}");
            assert_eq!(activity.last_editor_id, Some(first), "clone {copy}");
            assert_eq!(
                database.loaded_properties(copy).await.get("p4"),
                Some(&json!(4))
            );
        }
    })
    .await;
}

#[tokio::test]
async fn activity_of_a_missing_or_unwritten_document() {
    with_database(|database| async move {
        assert!(
            database
                .repository
                .get_document_activity(DocumentId::new())
                .await
                .unwrap()
                .is_none()
        );
        let empty = database
            .repository
            .create_document(&json!({ "content_type": "page" }))
            .await
            .unwrap();
        let activity = database
            .repository
            .get_document_activity(empty.id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(activity.author_id, None);
        assert_eq!(activity.author_at, None);
        assert_eq!(activity.last_editor_id, None);
        assert_eq!(activity.last_editor_at, None);
    })
    .await;
}

// FR-TRASH-001, DR-0006: the purge removes what is in the trash, never a
// live document that happens to sit under a trashed one.
#[tokio::test]
async fn purge_keeps_live_descendants_of_a_trashed_document() {
    with_database(|database| async move {
        let actor = UserId::new();
        let page = |parent: Option<DocumentId>| {
            let mut properties = json!({ "content_type": "page" });
            if let Some(parent) = parent {
                properties["parent"] = json!(parent.to_string());
            }
            properties
        };
        let create = async |parent: Option<DocumentId>| {
            database
                .repository
                .create_document(&page(parent))
                .await
                .unwrap()
                .id
        };
        let parent = create(None).await;
        let trashed_child = create(Some(parent)).await;
        let trashed_grandchild = create(Some(trashed_child)).await;
        let restored_child = create(Some(parent)).await;
        let restored_grandchild = create(Some(restored_child)).await;
        let unrelated = create(None).await;
        for id in [trashed_child, restored_child] {
            database
                .repository
                .set_relation(
                    &SubjectId::user(actor),
                    "document",
                    &id.to_string(),
                    "owner",
                )
                .await
                .unwrap();
        }

        assert!(
            database
                .repository
                .delete_document(parent, actor)
                .await
                .unwrap()
        );
        // Restored on its own: it and its subtree leave the trash.
        database
            .repository
            .restore_document(restored_child)
            .await
            .unwrap()
            .unwrap();
        // Created (or moved) under a parent that is already in the trash.
        let moved_in = create(Some(parent)).await;

        let purged = database
            .repository
            .purge_trashed_before(Utc::now() + chrono::Duration::seconds(1))
            .await
            .unwrap();
        assert_eq!(purged, 3);
        for id in [parent, trashed_child, trashed_grandchild] {
            assert!(!database.exists(id).await, "{id} survived the purge");
        }
        for id in [restored_child, restored_grandchild, moved_in, unrelated] {
            let summary = database.repository.get_document_summary(id).await.unwrap();
            assert!(
                summary.is_some_and(|summary| summary.deleted_at.is_none()),
                "live document {id} was purged"
            );
        }
        let relations = async |id: DocumentId| {
            database
                .repository
                .list_object_relations("document", &id.to_string())
                .await
                .unwrap()
                .len()
        };
        assert_eq!(relations(trashed_child).await, 0);
        assert_eq!(relations(restored_child).await, 1);
    })
    .await;
}

#[tokio::test]
async fn purge_leaves_documents_trashed_after_the_cutoff() {
    with_database(|database| async move {
        let actor = UserId::new();
        let id = database
            .seed(actor, json!({ "content_type": "page" }))
            .await;
        assert!(
            database
                .repository
                .delete_document(id, actor)
                .await
                .unwrap()
        );
        let purged = database
            .repository
            .purge_trashed_before(Utc::now() - chrono::Duration::days(30))
            .await
            .unwrap();
        assert_eq!(purged, 0);
        assert!(database.exists(id).await);
    })
    .await;
}

/// A blob document's properties as an upload stores them (`FR-BLOB-007`).
fn blob_properties(path: &str, referrers: &[DocumentId]) -> Value {
    json!({
        "content_type": "blob",
        "media_type": "image/png",
        "size": 3,
        "sha256": path,
        "path": path,
        "referrers": referrers,
    })
}

// FR-BLOB-007, FR-BLOB-015, FR-BLOB-030
#[tokio::test]
async fn blob_paths_and_referrers_live_in_the_blob_documents() {
    with_database(|database| async move {
        let actor = UserId::new();
        let page = database
            .seed(actor, json!({ "content_type": "page" }))
            .await;
        let other = database
            .seed(actor, json!({ "content_type": "page" }))
            .await;
        let first_path = "a".repeat(64);
        let second_path = "b".repeat(64);
        let blob = database.insert(blob_properties(&first_path, &[page])).await;
        let trashed = database
            .insert(blob_properties(&second_path, &[page]))
            .await;
        database
            .repository
            .delete_document(trashed, actor)
            .await
            .unwrap();
        // A page that claims a path names no bytes.
        database
            .insert(json!({ "content_type": "page", "path": "c".repeat(64) }))
            .await;

        assert_eq!(
            database.repository.blob_paths().await.unwrap(),
            std::collections::HashSet::from([first_path, second_path])
        );

        let add = async |blob: DocumentId, referrer: DocumentId, limit: usize| {
            database
                .repository
                .add_blob_referrer(blob, referrer, limit)
                .await
                .unwrap()
        };
        assert!(add(blob, other, 64).await);
        // Already a referrer, no room, or not a blob: nothing changes.
        assert!(!add(blob, other, 64).await);
        assert!(!add(blob, DocumentId::new(), 2).await);
        assert!(!add(page, other, 64).await);
        let referrers = async |id: DocumentId| {
            database
                .repository
                .get_document_summary(id)
                .await
                .unwrap()
                .unwrap()
                .properties
                .get("referrers")
                .cloned()
        };
        assert_eq!(referrers(blob).await, Some(json!([page, other])));
        assert_eq!(referrers(page).await, None);

        // Concurrent requests add one referrer once.
        let third = database
            .seed(actor, json!({ "content_type": "page" }))
            .await;
        let (first, second) = tokio::join!(add(blob, third, 64), add(blob, third, 64));
        assert!(first ^ second, "{first} {second}");
        assert_eq!(referrers(blob).await, Some(json!([page, other, third])));
    })
    .await;
}

// FR-BLOB-031
#[tokio::test]
async fn blob_documents_without_a_remaining_referrer_are_purged() {
    with_database(|database| async move {
        let actor = UserId::new();
        let path = "d".repeat(64);
        let gone = database
            .seed(actor, json!({ "content_type": "page" }))
            .await;
        let trashed = database
            .seed(actor, json!({ "content_type": "page" }))
            .await;
        let live = database
            .seed(actor, json!({ "content_type": "page" }))
            .await;
        let unreferenced = database.insert(blob_properties(&path, &[gone])).await;
        let in_trash = database
            .insert(blob_properties(&path, &[gone, trashed]))
            .await;
        let shown = database.insert(blob_properties(&path, &[gone, live])).await;
        let malformed = database
            .insert(json!({ "content_type": "blob", "path": path, "referrers": ["not-an-id"] }))
            .await;
        let without = database
            .insert(json!({ "content_type": "blob", "path": path }))
            .await;
        database
            .repository
            .set_relation(
                &SubjectId::user(actor),
                "document",
                &unreferenced.to_string(),
                "owner",
            )
            .await
            .unwrap();
        database
            .repository
            .delete_document(gone, actor)
            .await
            .unwrap();
        database
            .repository
            .purge_trashed_before(Utc::now() + chrono::Duration::seconds(1))
            .await
            .unwrap();
        database
            .repository
            .delete_document(trashed, actor)
            .await
            .unwrap();

        // Too young to go.
        let purged = database
            .repository
            .purge_unreferenced_blobs(Utc::now() - chrono::Duration::hours(1))
            .await
            .unwrap();
        assert_eq!(purged, 0);

        let purged = database
            .repository
            .purge_unreferenced_blobs(Utc::now() + chrono::Duration::seconds(1))
            .await
            .unwrap();
        assert_eq!(purged, 3);
        for id in [unreferenced, malformed, without] {
            assert!(!database.exists(id).await, "{id} was kept");
        }
        for id in [in_trash, shown, trashed, live] {
            assert!(database.exists(id).await, "{id} was purged");
        }
        // FR-BLOB-016: the blobs that stay forget the referrers that are gone.
        let referrers = async |id: DocumentId| {
            database
                .repository
                .get_document_summary(id)
                .await
                .unwrap()
                .unwrap()
                .properties["referrers"]
                .clone()
        };
        assert_eq!(referrers(in_trash).await, json!([trashed]));
        assert_eq!(referrers(shown).await, json!([live]));
        // The delete trigger took the blob's grants with it.
        let relations = database
            .repository
            .list_object_relations("document", &unreferenced.to_string())
            .await
            .unwrap();
        assert!(relations.is_empty());
    })
    .await;
}

// FR-BLOB-018, FR-BLOB-032
#[tokio::test]
async fn pending_blob_documents_are_filled_once_and_expire() {
    with_database(|database| async move {
        let actor = UserId::new();
        let page = database
            .seed(actor, json!({ "content_type": "page" }))
            .await;
        let pending = || json!({ "content_type": "blob", "state": "pending", "referrers": [page] });
        let first = database.insert(pending()).await;
        let second = database.insert(pending()).await;
        let path = "e".repeat(64);
        let stored = json!({ "state": "stored", "path": path, "sha256": path, "size": 3 });

        let fill = async |id: DocumentId| {
            database
                .repository
                .fill_pending_blob(id, &stored)
                .await
                .unwrap()
        };
        // Of two uploads into one pending document, one fills it.
        let (one, other) = tokio::join!(fill(first), fill(first));
        assert!(one ^ other, "{one} {other}");
        // A stored blob or a page is no pending blob.
        assert!(!fill(first).await);
        assert!(!fill(page).await);
        let filled = database
            .repository
            .get_document_summary(first)
            .await
            .unwrap()
            .unwrap()
            .properties;
        assert_eq!(filled["state"], json!("stored"));
        assert_eq!(filled["path"], json!(path));
        assert_eq!(filled["referrers"], json!([page]));
        assert!(
            database
                .repository
                .blob_paths()
                .await
                .unwrap()
                .contains(&path)
        );

        // Only pending documents older than the cutoff go.
        let purged = database
            .repository
            .purge_pending_blobs(Utc::now() - chrono::Duration::hours(1))
            .await
            .unwrap();
        assert_eq!(purged, 0);
        let purged = database
            .repository
            .purge_pending_blobs(Utc::now() + chrono::Duration::seconds(1))
            .await
            .unwrap();
        assert_eq!(purged, 1);
        assert!(!database.exists(second).await);
        assert!(database.exists(first).await);
        assert!(database.exists(page).await);
    })
    .await;
}

/// The test database URL with another database name.
fn url_for_database(url: &str, database: &str) -> String {
    let (base, query) = match url.split_once('?') {
        Some((base, query)) => (base, format!("?{query}")),
        None => (url, String::new()),
    };
    let (server, _) = base.rsplit_once('/').expect("a database name in the URL");
    format!("{server}/{database}{query}")
}

// Startup retries are for a server that is not accepting connections yet.
// A server that answers and refuses is not going to change its mind.
#[tokio::test]
async fn connect_fails_at_once_when_the_server_refuses_the_request() {
    let Ok(url) = std::env::var(DATABASE_URL_VARIABLE) else {
        eprintln!("skipping the PostgreSQL repository test: set {DATABASE_URL_VARIABLE}");
        return;
    };
    let started = Instant::now();
    let Err(error) =
        PostgresRepository::connect(&url_for_database(&url, "planrs_no_such_database")).await
    else {
        panic!("connected to a database that does not exist");
    };
    assert_eq!(
        error
            .as_database_error()
            .and_then(sqlx::error::DatabaseError::code)
            .as_deref(),
        Some("3D000"),
        "{error}"
    );
    assert!(
        started.elapsed() < Duration::from_secs(5),
        "retried a refused connection for {:?}",
        started.elapsed()
    );

    let started = Instant::now();
    assert!(PostgresRepository::connect("not a url").await.is_err());
    assert!(started.elapsed() < Duration::from_secs(5));
}

/// SQLSTATE of the database error behind a storage failure.
fn sqlstate(error: &RepositoryError) -> Option<String> {
    let RepositoryError::Storage { source, .. } = error else {
        return None;
    };
    source
        .downcast_ref::<sqlx::Error>()
        .and_then(sqlx::Error::as_database_error)
        .and_then(sqlx::error::DatabaseError::code)
        .map(|code| code.to_string())
}

// A statement must not wait for a lock longer than the pool's lock timeout.
#[tokio::test]
async fn a_lock_wait_ends_at_the_lock_timeout() {
    let config = PoolConfig {
        lock_timeout: Duration::from_millis(300),
        ..PoolConfig::default()
    };
    with_configured_database(config, |database| async move {
        let actor = UserId::new();
        let id = database
            .seed(actor, json!({ "content_type": "note" }))
            .await;
        let state = database.state(id).await;
        let mut holder = database.pool.begin().await.unwrap();
        sqlx::query("SELECT id FROM documents WHERE id = $1 FOR UPDATE")
            .bind(id.as_uuid())
            .execute(&mut *holder)
            .await
            .unwrap();

        let started = Instant::now();
        let error = database
            .repository
            .append_update(id, actor, &edit_of(&state, "status", json!("blocked")))
            .await
            .unwrap_err();
        // 55P03: lock_not_available.
        assert_eq!(sqlstate(&error).as_deref(), Some("55P03"), "{error:?}");
        assert!(started.elapsed() < Duration::from_secs(5));
        holder.rollback().await.unwrap();

        // The failed append stored nothing and the document is still usable.
        database
            .repository
            .append_update(id, actor, &edit_of(&state, "status", json!("free")))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            database.loaded_properties(id).await.get("status"),
            Some(&json!("free"))
        );
    })
    .await;
}

// NFR-RELIABILITY-006, NFR-RELIABILITY-009, DR-0050: a load stores nothing,
// so it returns while the row is locked. A write-back that cannot take the
// row lock in time stores nothing, keeps the document, and the next flush
// stores it.
#[tokio::test]
async fn a_timed_out_write_back_keeps_the_document_for_the_next_flush() {
    let config = PoolConfig {
        lock_timeout: Duration::from_millis(300),
        ..PoolConfig::default()
    };
    with_configured_database(config, |database| async move {
        let actor = UserId::new();
        let id = database
            .seed(actor, json!({ "content_type": "page" }))
            .await;
        let (snapshot_event_id, state_current) = database.document_row(id).await;
        assert!(!state_current, "the seed update is only in the log");
        let mut holder = database.pool.begin().await.unwrap();
        sqlx::query("SELECT id FROM documents WHERE id = $1 FOR UPDATE")
            .bind(id.as_uuid())
            .execute(&mut *holder)
            .await
            .unwrap();

        let started = Instant::now();
        let loaded = database
            .restarted()
            .await
            .load_document(id)
            .await
            .expect("a load of a locked row")
            .unwrap();
        assert!(started.elapsed() < Duration::from_secs(5));
        assert!(loaded.last_event_id > snapshot_event_id);
        assert_eq!(
            loaded.document().get_properties().unwrap().get("title"),
            Some(&json!("Seed"))
        );

        let flushed = database.repository.flush_documents().await;
        assert_eq!(
            flushed,
            Flushed {
                written: 0,
                failed: 1
            }
        );
        holder.rollback().await.unwrap();
        assert_eq!(
            database.document_row(id).await,
            (snapshot_event_id, false),
            "the timed-out write-back stored something"
        );
        assert_eq!(database.repository.cached_documents(), 1);

        // With the row free, the next flush stores the snapshot.
        assert_eq!(database.flush().await, 1);
        assert_eq!(
            database.document_row(id).await,
            (loaded.last_event_id, true)
        );
    })
    .await;
}

// Requests run under the pool's statement timeout; the hourly maintenance
// statements run under a longer one of their own.
#[tokio::test]
async fn maintenance_outlasts_the_request_statement_timeout() {
    let config = PoolConfig {
        statement_timeout: Duration::from_millis(300),
        ..PoolConfig::default()
    };
    with_configured_database(config, |database| async move {
        let actor = UserId::new();
        let trashed = database
            .seed(actor, json!({ "content_type": "page" }))
            .await;
        let live = database
            .seed(actor, json!({ "content_type": "page" }))
            .await;
        assert!(
            database
                .repository
                .delete_document(trashed, actor)
                .await
                .unwrap()
        );

        let mut holder = database.pool.begin().await.unwrap();
        let holder_pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
            .fetch_one(&mut *holder)
            .await
            .unwrap();
        sqlx::query("SELECT id FROM documents FOR UPDATE")
            .execute(&mut *holder)
            .await
            .unwrap();

        // A request statement that waits past the timeout is cancelled.
        let error = database
            .repository
            .delete_document(live, actor)
            .await
            .unwrap_err();
        // 57014: query_canceled.
        assert_eq!(sqlstate(&error).as_deref(), Some("57014"), "{error:?}");

        // The purge waits for the same lock well past that timeout.
        let purge = tokio::spawn({
            let repository = database.repository.clone();
            async move {
                repository
                    .purge_trashed_before(Utc::now() + chrono::Duration::seconds(1))
                    .await
            }
        });
        database.wait_until_blocked_by(holder_pid).await;
        tokio::time::sleep(Duration::from_millis(900)).await;
        assert!(!purge.is_finished(), "the purge gave up or was cancelled");
        holder.rollback().await.unwrap();
        assert_eq!(purge.await.unwrap().unwrap(), 1);
        assert!(!database.exists(trashed).await);
        assert!(database.exists(live).await);

        // Compaction takes the same longer timeout and still works.
        assert_eq!(database.flush().await, 1);
        assert_eq!(
            database
                .repository
                .compact_document_updates(Utc::now() + chrono::Duration::days(1), 0)
                .await
                .unwrap(),
            1
        );
    })
    .await;
}

fn member(username: &str) -> User {
    User::new(username.to_string(), "not-a-real-hash".to_string())
}

#[tokio::test]
async fn sessions_resolve_expire_and_are_revoked() {
    with_database(|database| async move {
        let repository = &database.repository;
        repository.ensure_role("member", false).await.unwrap();
        let alice = member("alice");
        let bob = member("bob");
        repository.create_user(&alice).await.unwrap();
        repository.create_user(&bob).await.unwrap();
        for (token, user) in [
            ("alice-1", &alice),
            ("alice-2", &alice),
            ("alice-old", &alice),
            ("bob-1", &bob),
            ("bob-old", &bob),
        ] {
            repository
                .create_session(token, user.id, &user.password_hash)
                .await
                .unwrap();
        }
        // A token hash names one session.
        assert!(
            repository
                .create_session("alice-1", bob.id, &bob.password_hash)
                .await
                .is_err()
        );
        sqlx::query(
            "UPDATE sessions SET expires_at = now() - interval '1 second' \
             WHERE token_hash = ANY($1)",
        )
        .bind(vec!["alice-old", "bob-old"])
        .execute(&database.pool)
        .await
        .unwrap();
        let stored = async || -> Vec<String> {
            sqlx::query_scalar("SELECT token_hash FROM sessions ORDER BY token_hash")
                .fetch_all(&database.pool)
                .await
                .unwrap()
        };

        // A live session resolves to its account in one lookup.
        let user = repository
            .get_session_user("alice-1")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            (user.id, user.username, user.password_hash, user.role),
            (
                alice.id,
                alice.username.clone(),
                alice.password_hash.clone(),
                alice.role.clone()
            )
        );
        // Unknown and expired sessions resolve to nothing.
        assert!(
            repository
                .get_session_user("nobody")
                .await
                .unwrap()
                .is_none()
        );
        assert!(
            repository
                .get_session_user("alice-old")
                .await
                .unwrap()
                .is_none()
        );

        // Revoking one session leaves the user's other sessions alone.
        assert!(repository.delete_session("alice-1").await.unwrap());
        assert!(!repository.delete_session("alice-1").await.unwrap());
        assert!(
            repository
                .get_session_user("alice-1")
                .await
                .unwrap()
                .is_none()
        );
        assert_eq!(
            repository
                .get_session_user("alice-2")
                .await
                .unwrap()
                .map(|user| user.id),
            Some(alice.id)
        );

        // Expired sessions are purged; live ones stay.
        assert_eq!(repository.purge_expired_sessions().await.unwrap(), 2);
        assert_eq!(repository.purge_expired_sessions().await.unwrap(), 0);
        assert_eq!(stored().await, ["alice-2", "bob-1"]);

        // A soft-deleted account keeps its session row until it is revoked,
        // but the session no longer resolves to a user.
        assert!(repository.soft_delete_user(bob.id, alice.id).await.unwrap());
        assert!(
            repository
                .get_session_user("bob-1")
                .await
                .unwrap()
                .is_none()
        );
        assert_eq!(stored().await, ["alice-2", "bob-1"]);
        assert_eq!(repository.delete_user_sessions(bob.id).await.unwrap(), 1);
        assert_eq!(stored().await, ["alice-2"]);
    })
    .await;
}

/// The token hashes of the stored sessions, valid or not.
async fn stored_sessions(pool: &PgPool) -> Vec<String> {
    sqlx::query_scalar("SELECT token_hash FROM sessions ORDER BY token_hash")
        .fetch_all(pool)
        .await
        .unwrap()
}

/// The id of the account a session resolves to, if it is valid.
async fn session_user(repository: &PostgresRepository, token_hash: &str) -> Option<UserId> {
    repository
        .get_session_user(token_hash)
        .await
        .unwrap()
        .map(|user| user.id)
}

// A session is bound to the password hash it was made with: a new hash ends
// it, also one made from a login verified against the old password, and the
// purge removes it.
#[tokio::test]
async fn a_new_password_hash_ends_the_sessions_made_before_it() {
    with_database(|database| async move {
        let repository = &database.repository;
        repository.ensure_role("member", false).await.unwrap();
        let mut alice = member("alice");
        let bob = member("bob");
        repository.create_user(&alice).await.unwrap();
        repository.create_user(&bob).await.unwrap();
        for (token, user) in [("alice-1", &alice), ("alice-2", &alice), ("bob-1", &bob)] {
            repository
                .create_session(token, user.id, &user.password_hash)
                .await
                .unwrap();
        }
        // A login verified against a hash the account no longer has.
        repository
            .create_session("alice-stale", alice.id, "an-older-hash")
            .await
            .unwrap();
        assert_eq!(session_user(repository, "alice-stale").await, None);
        assert_eq!(session_user(repository, "alice-1").await, Some(alice.id));

        let old_hash = alice.password_hash.clone();
        alice.password_hash = "another-hash".to_string();
        assert!(
            repository
                .change_password(alice.id, &alice.password_hash, None)
                .await
                .unwrap()
        );
        // A login that verified the old password and finishes only now.
        repository
            .create_session("alice-late", alice.id, &old_hash)
            .await
            .unwrap();
        for token in ["alice-1", "alice-2", "alice-stale", "alice-late"] {
            assert_eq!(session_user(repository, token).await, None, "{token}");
        }
        assert_eq!(session_user(repository, "bob-1").await, Some(bob.id));
        repository
            .create_session("alice-3", alice.id, &alice.password_hash)
            .await
            .unwrap();
        assert_eq!(session_user(repository, "alice-3").await, Some(alice.id));

        // The purge removes the sessions of an old hash with the expired ones.
        repository
            .create_session("bob-old", bob.id, &bob.password_hash)
            .await
            .unwrap();
        sqlx::query(
            "UPDATE sessions SET expires_at = now() - interval '1 second' \
             WHERE token_hash = 'bob-old'",
        )
        .execute(&database.pool)
        .await
        .unwrap();
        // `change_password` already removed the sessions it ended.
        assert_eq!(repository.purge_expired_sessions().await.unwrap(), 2);
        assert_eq!(stored_sessions(&database.pool).await, ["alice-3", "bob-1"]);

        // A soft-deleted account's session is refused, and kept until it
        // expires or is revoked.
        assert!(repository.soft_delete_user(bob.id, alice.id).await.unwrap());
        assert_eq!(session_user(repository, "bob-1").await, None);
        assert_eq!(repository.purge_expired_sessions().await.unwrap(), 0);
        assert_eq!(stored_sessions(&database.pool).await, ["alice-3", "bob-1"]);
    })
    .await;
}

// FR-AUTH-014: a profile write based on a read from before a password change
// neither puts the old password back nor revives the sessions it ended.
#[tokio::test]
async fn a_stale_profile_write_keeps_a_changed_password() {
    with_database(|database| async move {
        let repository = &database.repository;
        repository.ensure_role("member", false).await.unwrap();
        let alice = member("alice");
        repository.create_user(&alice).await.unwrap();
        repository
            .create_session("alice-1", alice.id, &alice.password_hash)
            .await
            .unwrap();

        // Read before the password changes, written after.
        let mut stale = alice.summary();
        assert!(
            repository
                .change_password(alice.id, "new-hash", None)
                .await
                .unwrap()
        );
        stale.username = "alice-renamed".to_string();
        repository.update_user(&stale).await.unwrap();

        let stored = repository.get_user_by_id(alice.id).await.unwrap().unwrap();
        assert_eq!(
            (stored.username.as_str(), stored.password_hash.as_str()),
            ("alice-renamed", "new-hash")
        );
        assert_eq!(session_user(repository, "alice-1").await, None);
    })
    .await;
}

// `change_password` sets the hash and ends the account's sessions except the
// one it keeps, which stays valid under the new hash.
#[tokio::test]
async fn a_password_change_keeps_only_the_session_that_made_it() {
    with_database(|database| async move {
        let repository = &database.repository;
        repository.ensure_role("member", false).await.unwrap();
        let alice = member("alice");
        let bob = member("bob");
        repository.create_user(&alice).await.unwrap();
        repository.create_user(&bob).await.unwrap();
        for (token, user) in [
            ("alice-1", &alice),
            ("alice-2", &alice),
            ("alice-3", &alice),
            ("bob-1", &bob),
        ] {
            repository
                .create_session(token, user.id, &user.password_hash)
                .await
                .unwrap();
        }

        assert!(
            repository
                .change_password(alice.id, "new-hash", Some("alice-2"))
                .await
                .unwrap()
        );
        let kept = repository
            .get_session_user("alice-2")
            .await
            .unwrap()
            .expect("the kept session is valid");
        assert_eq!(
            (kept.id, kept.password_hash.as_str()),
            (alice.id, "new-hash")
        );
        for token in ["alice-1", "alice-3"] {
            assert_eq!(session_user(repository, token).await, None, "{token}");
        }
        assert_eq!(session_user(repository, "bob-1").await, Some(bob.id));
        assert_eq!(stored_sessions(&database.pool).await, ["alice-2", "bob-1"]);

        // Another account's session is neither kept for this one nor ended.
        assert!(
            repository
                .change_password(alice.id, "newer-hash", Some("bob-1"))
                .await
                .unwrap()
        );
        assert_eq!(session_user(repository, "bob-1").await, Some(bob.id));
        assert_eq!(stored_sessions(&database.pool).await, ["bob-1"]);

        // Without a session to keep, every session of the account ends.
        repository
            .create_session("alice-4", alice.id, "newer-hash")
            .await
            .unwrap();
        assert_eq!(session_user(repository, "alice-4").await, Some(alice.id));
        assert!(
            repository
                .change_password(alice.id, "newest-hash", None)
                .await
                .unwrap()
        );
        assert_eq!(stored_sessions(&database.pool).await, ["bob-1"]);
        assert_eq!(
            repository
                .get_user_by_id(alice.id)
                .await
                .unwrap()
                .unwrap()
                .password_hash,
            "newest-hash"
        );

        // An unknown or soft-deleted account changes nothing.
        assert!(
            !repository
                .change_password(UserId::new(), "any-hash", None)
                .await
                .unwrap()
        );
        assert!(repository.soft_delete_user(bob.id, alice.id).await.unwrap());
        assert!(
            !repository
                .change_password(bob.id, "any-hash", Some("bob-1"))
                .await
                .unwrap()
        );
        let bob_hash: String = sqlx::query_scalar("SELECT password_hash FROM users WHERE id = $1")
            .bind(bob.id.as_uuid())
            .fetch_one(&database.pool)
            .await
            .unwrap();
        assert_eq!(bob_hash, bob.password_hash);
        assert_eq!(stored_sessions(&database.pool).await, ["bob-1"]);
    })
    .await;
}

fn account(username: &str, role: &str) -> User {
    User {
        role: role.to_string(),
        ..member(username)
    }
}

/// Seeds an administrating role, a second one, and a member role.
async fn seed_roles(repository: &PostgresRepository) {
    for (role, is_admin) in [("admin", true), ("steward", true), ("member", false)] {
        repository.ensure_role(role, is_admin).await.unwrap();
    }
}

/// `(username, role)` of a live account.
async fn username_and_role(repository: &PostgresRepository, id: UserId) -> (String, String) {
    let user = repository
        .get_user_by_id(id)
        .await
        .unwrap()
        .expect("a live account");
    (user.username, user.role)
}

// The workspace keeps at least one live account whose role administers it.
#[tokio::test]
async fn the_last_administrator_cannot_be_demoted_or_deleted() {
    with_database(|database| async move {
        let repository = &database.repository;
        seed_roles(repository).await;
        let ada = account("ada", "admin");
        let bob = account("bob", "member");
        repository.create_user(&ada).await.unwrap();
        repository.create_user(&bob).await.unwrap();

        // Refused as a whole: the rename that came with it is not written.
        let demoted = User {
            username: "ada-renamed".to_string(),
            role: "member".to_string(),
            ..ada.clone()
        };
        assert!(matches!(
            repository.update_user(&demoted.summary()).await,
            Err(RepositoryError::LastAdministrator)
        ));
        assert_eq!(
            username_and_role(repository, ada.id).await,
            ("ada".to_string(), "admin".to_string())
        );
        assert!(matches!(
            repository.soft_delete_user(ada.id, ada.id).await,
            Err(RepositoryError::LastAdministrator)
        ));
        assert!(repository.get_user_by_id(ada.id).await.unwrap().is_some());

        // Another administrating role, or another name, keeps them one.
        let steward = User {
            username: "ada-steward".to_string(),
            role: "steward".to_string(),
            ..ada.clone()
        };
        repository.update_user(&steward.summary()).await.unwrap();
        assert_eq!(
            username_and_role(repository, ada.id).await,
            ("ada-steward".to_string(), "steward".to_string())
        );

        // With a second administrator, one of the two may go.
        let promoted = User {
            role: "admin".to_string(),
            ..bob.clone()
        };
        repository.update_user(&promoted.summary()).await.unwrap();
        repository
            .update_user(
                &User {
                    role: "member".to_string(),
                    ..steward.clone()
                }
                .summary(),
            )
            .await
            .unwrap();
        assert!(matches!(
            repository.update_user(&bob.summary()).await,
            Err(RepositoryError::LastAdministrator)
        ));

        // A soft-deleted administrator does not count.
        let carol = account("carol", "admin");
        repository.create_user(&carol).await.unwrap();
        assert!(repository.soft_delete_user(carol.id, bob.id).await.unwrap());
        assert!(matches!(
            repository.update_user(&bob.summary()).await,
            Err(RepositoryError::LastAdministrator)
        ));
        assert!(matches!(
            repository.soft_delete_user(bob.id, bob.id).await,
            Err(RepositoryError::LastAdministrator)
        ));
        assert_eq!(username_and_role(repository, bob.id).await.1, "admin");

        // A member goes freely, and a gone account is not found.
        assert!(repository.soft_delete_user(ada.id, bob.id).await.unwrap());
        assert!(!repository.soft_delete_user(ada.id, bob.id).await.unwrap());
        assert!(!repository.soft_delete_user(carol.id, bob.id).await.unwrap());
        assert!(
            !repository
                .soft_delete_user(UserId::new(), bob.id)
                .await
                .unwrap()
        );
    })
    .await;
}

/// Begins a transaction on `pool` that holds the repository's administrators
/// lock, and returns it with its backend pid.
async fn hold_administrators_lock(
    pool: &PgPool,
) -> (sqlx::Transaction<'static, sqlx::Postgres>, i32) {
    let mut holder = pool.begin().await.unwrap();
    let pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut *holder)
        .await
        .unwrap();
    sqlx::query("SELECT pg_advisory_xact_lock($1)")
        .bind(PostgresRepository::ADMINISTRATORS_LOCK_KEY)
        .execute(&mut *holder)
        .await
        .unwrap();
    (holder, pid)
}

// Two administrators removing each other at the same moment: the second
// change, checked after the first committed, is refused.
#[tokio::test]
async fn administrators_removing_each_other_at_once_leave_one() {
    with_database(|database| async move {
        let repository = &database.repository;
        seed_roles(repository).await;
        let ada = account("ada", "admin");
        let grace = account("grace", "admin");
        repository.create_user(&ada).await.unwrap();
        repository.create_user(&grace).await.unwrap();

        // Ada is demoted while Grace's demotion holds the lock.
        let (mut other, other_pid) = hold_administrators_lock(&database.pool).await;
        let demotion = tokio::spawn({
            let repository = repository.clone();
            let user = User {
                role: "member".to_string(),
                ..ada.clone()
            };
            async move { repository.update_user(&user.summary()).await }
        });
        database.wait_until_blocked_by(other_pid).await;
        sqlx::query("UPDATE users SET role = 'member' WHERE id = $1")
            .bind(grace.id.as_uuid())
            .execute(&mut *other)
            .await
            .unwrap();
        other.commit().await.unwrap();
        assert!(matches!(
            demotion.await.unwrap(),
            Err(RepositoryError::LastAdministrator)
        ));
        assert_eq!(username_and_role(repository, ada.id).await.1, "admin");

        // Ada is deleted while Grace's deletion holds the lock.
        repository.update_user(&grace.summary()).await.unwrap();
        let (mut other, other_pid) = hold_administrators_lock(&database.pool).await;
        let deletion = tokio::spawn({
            let repository = repository.clone();
            async move { repository.soft_delete_user(ada.id, grace.id).await }
        });
        database.wait_until_blocked_by(other_pid).await;
        sqlx::query("UPDATE users SET deleted_at = now(), deleted_by = $2 WHERE id = $1")
            .bind(grace.id.as_uuid())
            .bind(ada.id.as_uuid())
            .execute(&mut *other)
            .await
            .unwrap();
        other.commit().await.unwrap();
        assert!(matches!(
            deletion.await.unwrap(),
            Err(RepositoryError::LastAdministrator)
        ));
        assert!(repository.get_user_by_id(ada.id).await.unwrap().is_some());

        // A role's `is_admin` can change too, so seeding roles waits as well.
        let (other, other_pid) = hold_administrators_lock(&database.pool).await;
        let seeding = tokio::spawn({
            let repository = repository.clone();
            async move { repository.ensure_role("admin", true).await }
        });
        database.wait_until_blocked_by(other_pid).await;
        other.rollback().await.unwrap();
        seeding.await.unwrap().unwrap();
    })
    .await;
}

// FR-OIDC-020, FR-OIDC-025, FR-OIDC-050
#[tokio::test]
async fn identities_link_one_live_account_each_and_profiles_round_trip() {
    with_database(|database| async move {
        let repository = &database.repository;
        seed_roles(repository).await;
        let issuer = "https://id.example.com";
        let ada = member("ada").with_profile(UserProfile {
            first_name: Some("Ada".to_string()),
            last_name: Some("Lovelace".to_string()),
            avatar_url: Some("https://id.example.com/ada.png".to_string()),
        });
        repository
            .create_user_with_identity(&ada, issuer, "ada-1")
            .await
            .unwrap();
        let found = repository
            .get_user_by_identity(issuer, "ada-1")
            .await
            .unwrap()
            .expect("the linked account");
        assert_eq!(found.id, ada.id);
        assert_eq!(found.profile, ada.profile);
        let listed = repository.list_users().await.unwrap();
        assert_eq!(listed[0].profile.first_name.as_deref(), Some("Ada"));

        // A second account cannot take the identity, and an account has one
        // identity per issuer.
        let bob = member("bob");
        repository.create_user(&bob).await.unwrap();
        assert!(matches!(
            repository.link_identity(bob.id, issuer, "ada-1").await,
            Err(RepositoryError::IdentityTaken)
        ));
        repository
            .link_identity(bob.id, issuer, "bob-1")
            .await
            .unwrap();
        assert!(matches!(
            repository.link_identity(bob.id, issuer, "bob-2").await,
            Err(RepositoryError::IdentityTaken)
        ));
        // Another issuer is another identity.
        repository
            .link_identity(bob.id, "https://other.example.com", "bob")
            .await
            .unwrap();

        // The profile is written alone, and cleared.
        repository
            .set_user_profile(ada.id, &UserProfile::default())
            .await
            .unwrap();
        let cleared = repository.get_user_by_id(ada.id).await.unwrap().unwrap();
        assert_eq!(cleared.profile, UserProfile::default());
        assert_eq!(cleared.username, "ada");

        // A deleted account frees its identity for a new account.
        assert!(repository.soft_delete_user(ada.id, bob.id).await.unwrap());
        assert!(
            repository
                .get_user_by_identity(issuer, "ada-1")
                .await
                .unwrap()
                .is_none()
        );
        let again = member("ada");
        repository
            .create_user_with_identity(&again, issuer, "ada-1")
            .await
            .unwrap();
        assert_eq!(
            repository
                .get_user_by_identity(issuer, "ada-1")
                .await
                .unwrap()
                .unwrap()
                .id,
            again.id
        );
        // The username taken by a live account refuses the whole creation.
        assert!(matches!(
            repository
                .create_user_with_identity(&member("bob"), issuer, "someone")
                .await,
            Err(RepositoryError::UsernameTaken)
        ));
        assert!(
            repository
                .get_user_by_identity(issuer, "someone")
                .await
                .unwrap()
                .is_none()
        );
    })
    .await;
}

/// The relation the role holds on the workspace, if any.
async fn role_level(pool: &PgPool, role: &str) -> Option<String> {
    sqlx::query_scalar(
        "SELECT relation FROM access_relations \
         WHERE subject_id = 'role:' || $1 AND object_type = 'system' AND object_id = 'workspace'",
    )
    .bind(role)
    .fetch_optional(pool)
    .await
    .unwrap()
}

// FR-WORKSPACE-006, FR-MEMBER-007, FR-MEMBER-008, FR-MEMBER-009, FR-MEMBER-010
#[tokio::test]
async fn a_role_level_is_one_workspace_relation() {
    with_database(|database| async move {
        let repository = &database.repository;
        seed_roles(repository).await;
        assert_eq!(
            role_level(&database.pool, "admin").await.as_deref(),
            Some("admin")
        );
        assert_eq!(
            role_level(&database.pool, "member").await.as_deref(),
            Some("member")
        );

        assert!(repository.create_role("engineering", false).await.unwrap());
        assert!(!repository.create_role("engineering", true).await.unwrap());
        assert_eq!(
            role_level(&database.pool, "engineering").await.as_deref(),
            Some("member")
        );
        assert!(
            repository
                .set_role_level("engineering", true)
                .await
                .unwrap()
        );
        assert!(
            repository
                .list_roles()
                .await
                .unwrap()
                .iter()
                .any(|role| role.name == "engineering" && role.is_admin)
        );
        assert!(!repository.set_role_level("missing", true).await.unwrap());

        // The only administrator holds `engineering`: it cannot stop
        // administering, and the account cannot leave it.
        let ada = account("ada", "engineering");
        repository.create_user(&ada).await.unwrap();
        assert!(matches!(
            repository.set_role_level("engineering", false).await,
            Err(RepositoryError::LastAdministrator)
        ));
        assert!(matches!(
            repository
                .update_user(
                    &User {
                        role: "member".to_string(),
                        ..ada.clone()
                    }
                    .summary()
                )
                .await,
            Err(RepositoryError::LastAdministrator)
        ));
        let bob = account("bob", "admin");
        repository.create_user(&bob).await.unwrap();
        assert!(
            repository
                .set_role_level("engineering", false)
                .await
                .unwrap()
        );

        // Held by a live account, or by an active invitation: kept.
        assert_eq!(
            repository.delete_role("engineering").await.unwrap(),
            RoleDeletion::InUse
        );
        repository
            .update_user(
                &User {
                    role: "member".to_string(),
                    ..ada.clone()
                }
                .summary(),
            )
            .await
            .unwrap();
        let invitation = InvitationId::new();
        repository
            .create_invitation(
                invitation,
                "code-hash",
                "engineering",
                None,
                false,
                bob.id,
                Utc::now() + chrono::Duration::days(1),
            )
            .await
            .unwrap();
        assert_eq!(
            repository.delete_role("engineering").await.unwrap(),
            RoleDeletion::InUse
        );
        assert!(repository.revoke_invitation(invitation).await.unwrap());

        // Deleted with its level and its grants; history names `member`.
        let gone = account("gone", "engineering");
        repository.create_user(&gone).await.unwrap();
        assert!(repository.soft_delete_user(gone.id, bob.id).await.unwrap());
        repository
            .set_relation(
                &SubjectId::role("engineering"),
                "folder",
                "0190a000-0000-7000-8000-000000000001",
                "viewer",
            )
            .await
            .unwrap();
        assert_eq!(
            repository.delete_role("engineering").await.unwrap(),
            RoleDeletion::Deleted
        );
        assert_eq!(role_level(&database.pool, "engineering").await, None);
        assert!(
            repository
                .list_subject_relations(&SubjectId::role("engineering"))
                .await
                .unwrap()
                .is_empty()
        );
        let role_of_gone: String = sqlx::query_scalar("SELECT role FROM users WHERE id = $1")
            .bind(gone.id.as_uuid())
            .fetch_one(&database.pool)
            .await
            .unwrap();
        assert_eq!(role_of_gone, "member");
        let invited_role: String = sqlx::query_scalar("SELECT role FROM invitations WHERE id = $1")
            .bind(invitation.as_uuid())
            .fetch_one(&database.pool)
            .await
            .unwrap();
        assert_eq!(invited_role, "member");
        assert_eq!(
            repository.delete_role("engineering").await.unwrap(),
            RoleDeletion::NotFound
        );
    })
    .await;
}

// ---------------------------------------------------------------------------
// Plugins (DR-0072): what the in-memory fake cannot prove of their tables.
// ---------------------------------------------------------------------------

/// The test plugin, packed (`make plugins`).
const PLUGIN_FIXTURE: &[u8] = include_bytes!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/plugins/fixture/dist/fixture.wasm"
));

/// Keeps the test plugin's file and installs it as `alias`, with a store of
/// `storage_bytes` at most.
async fn plugin_installation(
    database: &Database,
    alias: &str,
    storage_bytes: u64,
) -> planrs::ports::plugins::Installation {
    use planrs::ports::plugins::PluginRepository;
    let inspected = planrs_plugins::inspect(PLUGIN_FIXTURE).unwrap();
    database
        .repository
        .put_artifact(&inspected.sha256, PLUGIN_FIXTURE)
        .await
        .unwrap();
    let now = Utc::now();
    let installation = planrs::ports::plugins::Installation {
        id: uuid::Uuid::now_v7(),
        alias: alias.to_owned(),
        index_id: None,
        plugin_id: inspected.manifest.plugin.id.clone(),
        version: inspected.manifest.plugin.version.clone(),
        sha256: inspected.sha256,
        manifest: inspected.manifest,
        functions: inspected.functions,
        settings: serde_json::Map::new(),
        grants: Vec::new(),
        limits: planrs_plugins::Limits {
            storage_bytes,
            ..planrs_plugins::Limits::default()
        },
        enabled: true,
        disabled_reason: None,
        load_error: None,
        revision: 1,
        created_by: None,
        created_at: now,
        updated_at: now,
        secret_keys: Vec::new(),
        storage_used: 0,
    };
    database
        .repository
        .create_installation(
            &installation,
            &[(
                "token".to_owned(),
                planrs_plugins::secrets::Sealed {
                    nonce: vec![0; 24],
                    ciphertext: vec![1, 2, 3],
                },
            )],
        )
        .await
        .unwrap();
    installation
}

fn stored_bytes(key: &str, size: usize) -> planrs::ports::plugins::StorageChange {
    planrs::ports::plugins::StorageChange {
        set: BTreeMap::from([(key.to_owned(), vec![7; size])]),
        removed: Vec::new(),
    }
}

// FR-PLUGIN-056, FR-PLUGIN-057, FR-PLUGIN-058: two calls' writes that each
// fit but not together: the quota is checked again in the transaction that
// writes, so one is kept and the other refused whole.
#[tokio::test]
async fn plugin_store_writes_check_the_quota_again_when_they_commit() {
    with_database(|database| async move {
        use planrs::ports::plugins::{PluginRepository, StorageChange};
        let installation = plugin_installation(&database, "fixture", 1024).await;
        let id = installation.id;
        let repository = &database.repository;
        repository
            .commit_storage(id, &stored_bytes("a", 499), 1024)
            .await
            .unwrap();
        assert_eq!(repository.storage_used(id).await.unwrap(), 500);

        let (b, c) = (stored_bytes("b", 399), stored_bytes("c", 399));
        let (first, second) = tokio::join!(
            repository.commit_storage(id, &b, 1024),
            repository.commit_storage(id, &c, 1024),
        );
        let refused = [&first, &second]
            .iter()
            .filter(|result| matches!(result, Err(RepositoryError::PluginStorageFull)))
            .count();
        assert_eq!(refused, 1, "{first:?} {second:?}");
        assert!(first.is_ok() || second.is_ok());
        let store = repository.storage(id).await.unwrap();
        assert_eq!(store.len(), 2, "one write kept whole: {:?}", store.keys());
        assert_eq!(repository.storage_used(id).await.unwrap(), 900);

        repository
            .commit_storage(
                id,
                &StorageChange {
                    set: BTreeMap::new(),
                    removed: vec!["a".to_owned()],
                },
                1024,
            )
            .await
            .unwrap();
        assert_eq!(repository.storage_used(id).await.unwrap(), 400);
        let listed = repository.get_installation(id).await.unwrap().unwrap();
        assert_eq!(listed.storage_used, 400);
        assert_eq!(listed.secret_keys, ["token"]);
        repository.clear_storage(id).await.unwrap();
        assert_eq!(repository.storage_used(id).await.unwrap(), 0);
    })
    .await;
}

// FR-PLUGIN-062, FR-PLUGIN-064: lines older than the retention go, and an
// installation keeps only its newest; a page is oldest first.
#[tokio::test]
async fn plugin_logs_are_trimmed_by_age_and_by_count() {
    with_database(|database| async move {
        use planrs::ports::plugins::{LogQuery, NewLogLine, PluginRepository};
        use planrs_plugins::{LogLevel, LogSource};
        let installation = plugin_installation(&database, "fixture", 1024).await;
        let other = plugin_installation(&database, "other", 1024).await;
        let id = installation.id;
        let repository = &database.repository;
        let lines: Vec<NewLogLine> = (0..10)
            .map(|n| NewLogLine {
                level: if n % 2 == 0 {
                    LogLevel::Info
                } else {
                    LogLevel::Error
                },
                source: LogSource::Plugin,
                message: format!("line {n}"),
                call_id: None,
                automation_id: Some("a1".to_owned()),
                document_id: None,
            })
            .collect();
        repository.append_logs(id, &lines).await.unwrap();
        repository.append_logs(other.id, &lines[..2]).await.unwrap();
        let page = |after, before, level, limit| LogQuery {
            after,
            before,
            level,
            limit,
        };
        let all = repository
            .log_page(id, &page(None, None, None, 500))
            .await
            .unwrap();
        let messages = |lines: &[planrs::ports::plugins::StoredLogLine]| {
            lines
                .iter()
                .map(|line| line.message.clone())
                .collect::<Vec<_>>()
        };
        assert_eq!(
            messages(&all),
            (0..10).map(|n| format!("line {n}")).collect::<Vec<_>>()
        );
        let newest = repository
            .log_page(id, &page(None, None, None, 2))
            .await
            .unwrap();
        assert_eq!(messages(&newest), ["line 8", "line 9"]);
        let errors = repository
            .log_page(id, &page(Some(all[2].id), None, Some(LogLevel::Warn), 2))
            .await
            .unwrap();
        assert_eq!(messages(&errors), ["line 3", "line 5"]);

        // The first three are eight days old.
        sqlx::query(
            "UPDATE plugin_logs SET at = now() - interval '8 days' \
             WHERE installation_id = $1 AND id <= $2",
        )
        .bind(id)
        .bind(all[2].id)
        .execute(&database.pool)
        .await
        .unwrap();
        let trimmed = repository
            .trim_logs(Utc::now() - chrono::Duration::days(7), 5)
            .await
            .unwrap();
        assert_eq!(trimmed, 5, "three too old, then two past the newest five");
        let kept = repository
            .log_page(id, &page(None, None, None, 500))
            .await
            .unwrap();
        assert_eq!(
            messages(&kept),
            ["line 5", "line 6", "line 7", "line 8", "line 9"]
        );
        let others = repository
            .log_page(other.id, &page(None, None, None, 500))
            .await
            .unwrap();
        assert_eq!(others.len(), 2, "each installation keeps its own newest");
    })
    .await;
}

// FR-PLUGIN-005, FR-PLUGIN-014, FR-PLUGIN-017, FR-PLUGIN-018: an alias is
// one installation's; a change raises the revision; removing an
// installation removes its secrets, store, and log; a file nothing uses is
// deleted, and an index removed keeps what was installed from it.
#[tokio::test]
async fn plugin_installations_cascade_and_unused_files_are_deleted() {
    with_database(|database| async move {
        use planrs::ports::plugins::{
            DisabledReason, NewLogLine, PluginIndexRecord, PluginRepository,
        };
        let repository = &database.repository;
        let index = PluginIndexRecord {
            id: uuid::Uuid::now_v7(),
            url: "https://plugins.test/index.json".to_owned(),
            public_key: "key".to_owned(),
            name: "Test plugins".to_owned(),
            added_by: None,
            added_at: Utc::now(),
            last_error: None,
        };
        repository.add_index(&index).await.unwrap();
        assert!(matches!(
            repository.add_index(&index).await,
            Err(RepositoryError::PluginIndexTaken)
        ));
        let mut installation = plugin_installation(&database, "fixture", 1024).await;
        sqlx::query("UPDATE plugin_installations SET index_id = $2 WHERE id = $1")
            .bind(installation.id)
            .bind(index.id)
            .execute(&database.pool)
            .await
            .unwrap();
        installation.id = uuid::Uuid::now_v7();
        assert!(matches!(
            repository.create_installation(&installation, &[]).await,
            Err(RepositoryError::PluginAliasTaken)
        ));
        let installation = repository
            .get_installation_by_alias("fixture")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(installation.index_id, Some(index.id));

        let mut changed = installation.clone();
        changed.settings.insert("level".to_owned(), json!(4));
        let saved = repository
            .update_installation(&changed, &[("token".to_owned(), None)])
            .await
            .unwrap()
            .unwrap();
        assert_eq!(saved.revision, installation.revision + 1);
        assert_eq!(saved.settings["level"], 4);
        assert!(saved.secret_keys.is_empty());
        // Not at a revision it no longer has (FR-PLUGIN-021).
        assert!(
            !repository
                .turn_off(
                    installation.id,
                    Some(installation.revision),
                    DisabledReason::LoadFailed,
                    None,
                )
                .await
                .unwrap()
        );
        assert!(
            repository
                .turn_off(installation.id, None, DisabledReason::Admin, None)
                .await
                .unwrap()
        );
        let state = repository
            .revision_and_state("fixture")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            (state.revision, state.enabled),
            (installation.revision + 2, false)
        );

        assert!(repository.delete_index(index.id).await.unwrap());
        let kept = repository
            .get_installation(installation.id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(kept.index_id, None);

        repository.put_artifact("unused", b"bytes").await.unwrap();
        assert_eq!(repository.delete_unreferenced_artifacts().await.unwrap(), 1);
        assert!(repository.get_artifact("unused").await.unwrap().is_none());
        assert!(
            repository
                .get_artifact(&installation.sha256)
                .await
                .unwrap()
                .is_some()
        );

        repository
            .commit_storage(installation.id, &stored_bytes("a", 10), 1024)
            .await
            .unwrap();
        repository
            .append_logs(
                installation.id,
                &[NewLogLine {
                    level: planrs_plugins::LogLevel::Info,
                    source: planrs_plugins::LogSource::Host,
                    message: "Loaded.".to_owned(),
                    call_id: None,
                    automation_id: None,
                    document_id: None,
                }],
            )
            .await
            .unwrap();
        assert!(
            repository
                .delete_installation(installation.id)
                .await
                .unwrap()
        );
        for table in ["plugin_secrets", "plugin_storage", "plugin_logs"] {
            let left: i64 =
                sqlx::query(sqlx::AssertSqlSafe(format!("SELECT count(*) FROM {table}")))
                    .fetch_one(&database.pool)
                    .await
                    .unwrap()
                    .get(0);
            assert_eq!(left, 0, "{table}");
        }
        assert_eq!(repository.delete_unreferenced_artifacts().await.unwrap(), 1);
    })
    .await;
}

// FR-PROP-095, FR-PROP-101 (DR-0068 6a-3c): the reset migration leaves a
// page's listing only its system keys, and keeps a table row's (a page
// with a `source`) and any other document's properties by name.
#[tokio::test]
async fn the_reset_leaves_a_pages_listing_only_its_system_keys() {
    with_database(|database| async move {
        let repository = &database.repository;
        let mut ids = Vec::new();
        for properties in [
            json!({"content_type": "page", "title": "Plan", "folder": "f", "Status": "Open"}),
            json!({"content_type": "page", "title": "Row", "parent": "p", "source": "b", "Status": "Open"}),
            json!({"content_type": "page", "title": "Odd", "source": "", "path": "a/b", "Old": 1}),
            json!({"content_type": "note", "title": "Note", "Status": "Open"}),
        ] {
            let id = repository.create_document(&json!({"content_type": "note"})).await.unwrap().id;
            sqlx::query("UPDATE documents SET properties = $2 WHERE id = $1")
                .bind(id.as_uuid())
                .bind(&properties)
                .execute(&database.pool)
                .await
                .unwrap();
            ids.push(id);
        }

        sqlx::raw_sql(include_str!(
            "../migrations/202612050002_page_properties_by_id.sql"
        ))
        .execute(&database.pool)
        .await
        .unwrap();

        let mut listed = Vec::new();
        for id in &ids {
            let row = sqlx::query("SELECT properties FROM documents WHERE id = $1")
                .bind(id.as_uuid())
                .fetch_one(&database.pool)
                .await
                .unwrap();
            listed.push(row.get::<Value, _>("properties"));
        }
        assert_eq!(
            listed,
            [
                json!({"content_type": "page", "title": "Plan", "folder": "f"}),
                json!({"content_type": "page", "title": "Row", "parent": "p", "source": "b", "Status": "Open"}),
                json!({"content_type": "page", "title": "Odd", "source": "", "path": "a/b"}),
                json!({"content_type": "note", "title": "Note", "Status": "Open"}),
            ]
        );
    })
    .await;
}
