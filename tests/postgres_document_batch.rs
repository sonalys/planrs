#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::print_stdout,
    clippy::print_stderr,
    reason = "test support code reports and fails loudly"
)]

use std::{
    collections::BTreeMap,
    future::Future,
    sync::{
        Mutex, OnceLock,
        atomic::{AtomicBool, AtomicU32, Ordering},
    },
    time::Instant,
};

use chrono::{DateTime, Utc};
use planrs::{
    adapters::postgres::{PoolConfig, PostgresRepository},
    crdt::CrdtDocument,
    ports::repository::{
        AccessRepository, DocumentBatchEntry, DocumentBatchError, DocumentBatchWriter, DocumentId,
        DocumentRepository, DocumentSummary, DocumentUpdate, RepositoryError, SubjectId, User,
        UserId, UserRepository,
    },
};
use serde_json::{Value, json};
use sqlx::{Connection as _, PgConnection, PgPool, Row, postgres::PgPoolOptions};
use tokio::sync::Semaphore;
use uuid::Uuid;

const DATABASE_URL_VARIABLE: &str = "PLANRS_TEST_DATABASE_URL";
const FOLDER: &str = "projects";
const MAX_SCHEMA_SLOTS: usize = 4;

struct SchemaSlot {
    schema: String,
    scoped_url: String,
    truncate_sql: String,
    sequence_resets: Vec<String>,
}

struct SchemaPool {
    url: String,
    prefix: String,
    next_id: AtomicU32,
    pruned: AtomicBool,
    semaphore: Semaphore,
    available: Mutex<Vec<SchemaSlot>>,
}

const SCHEMA_FAMILY: &str = "planrs_batch_";
const STALE_SCHEMA_AGE_NANOS: u128 = 600_000_000_000;

fn schema_owner_stale(name: &str, current_pid: u32, now_nanos: u128) -> bool {
    let Some(rest) = name.strip_prefix(SCHEMA_FAMILY) else {
        return false;
    };
    let mut parts = rest.split('_');
    let Ok(pid) = parts.next().unwrap_or_default().parse::<u32>() else {
        return false;
    };
    if pid == current_pid {
        return false;
    }
    if std::path::Path::new("/proc").is_dir() {
        return !std::path::Path::new(&format!("/proc/{pid}")).exists();
    }
    parts
        .next()
        .and_then(|value| value.parse::<u128>().ok())
        .is_some_and(|created| now_nanos.saturating_sub(created) > STALE_SCHEMA_AGE_NANOS)
}

impl SchemaPool {
    fn new(url: String) -> Self {
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("system clock after epoch")
            .as_nanos();
        Self {
            url,
            prefix: format!("{SCHEMA_FAMILY}{}_{}", std::process::id(), now),
            next_id: AtomicU32::new(0),
            pruned: AtomicBool::new(false),
            semaphore: Semaphore::new(MAX_SCHEMA_SLOTS),
            available: Mutex::new(Vec::new()),
        }
    }

    async fn prune_stale_schemas(&self, admin: &mut PgConnection) {
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("system clock after epoch")
            .as_nanos();
        let current_pid = std::process::id();
        let Ok(schemas) = sqlx::query_scalar::<_, String>(
            "SELECT schema_name FROM information_schema.schemata WHERE schema_name LIKE $1",
        )
        .bind(format!("{SCHEMA_FAMILY}%"))
        .fetch_all(&mut *admin)
        .await
        else {
            return;
        };
        for stale in schemas
            .into_iter()
            .filter(|name| schema_owner_stale(name, current_pid, now))
        {
            let _ = sqlx::query(sqlx::AssertSqlSafe(format!(
                "DROP SCHEMA IF EXISTS \"{}\" CASCADE",
                stale.replace('"', "\"\"")
            )))
            .execute(&mut *admin)
            .await;
        }
    }

    async fn create_slot(&self) -> (SchemaSlot, PgPool) {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let schema = format!("{}_{id}", self.prefix);
        let mut admin = PgConnection::connect(&self.url)
            .await
            .expect("connect to PostgreSQL");
        if !self.pruned.swap(true, Ordering::Relaxed) {
            self.prune_stale_schemas(&mut admin).await;
        }
        sqlx::query(sqlx::AssertSqlSafe(format!("CREATE SCHEMA {schema}")))
            .execute(&mut admin)
            .await
            .expect("create the test schema");
        let _ = admin.close().await;

        let separator = if self.url.contains('?') { '&' } else { '?' };
        let scoped_url = format!("{}{separator}options=-c%20search_path%3D{schema}", self.url);
        PostgresRepository::connect_with(
            &scoped_url,
            PoolConfig {
                max_connections: 1,
                warm_connections: 0,
                ..PoolConfig::default()
            },
        )
        .await
        .expect("connect the migrating repository")
        .migrate()
        .await
        .expect("run the migrations");

        let pool = PgPoolOptions::new()
            .max_connections(2)
            .connect(&scoped_url)
            .await
            .expect("connect to the test schema");
        let tables: Vec<String> = sqlx::query_scalar(
            "SELECT format('%I.%I', schemaname, tablename) \
             FROM pg_tables \
             WHERE schemaname = $1 \
               AND tablename NOT IN ('_sqlx_migrations', 'access_generation') \
             ORDER BY tablename",
        )
        .bind(&schema)
        .fetch_all(&pool)
        .await
        .expect("list schema tables");
        let truncate_sql = if tables.is_empty() {
            String::new()
        } else {
            format!(
                "TRUNCATE TABLE {} RESTART IDENTITY CASCADE",
                tables.join(", ")
            )
        };
        let sequence_resets: Vec<String> = sqlx::query_scalar(
            "SELECT format('ALTER SEQUENCE %I.%I RESTART', schemaname, sequencename) \
             FROM pg_sequences \
             WHERE schemaname = $1 \
             ORDER BY sequencename",
        )
        .bind(&schema)
        .fetch_all(&pool)
        .await
        .expect("list schema sequences");
        (
            SchemaSlot {
                schema,
                scoped_url,
                truncate_sql,
                sequence_resets,
            },
            pool,
        )
    }

    async fn drop_schema(&self, schema: &str) {
        if let Ok(mut admin) = PgConnection::connect(&self.url).await {
            let _ = sqlx::query(sqlx::AssertSqlSafe(format!(
                "DROP SCHEMA IF EXISTS {schema} CASCADE"
            )))
            .execute(&mut admin)
            .await;
            let _ = admin.close().await;
        }
    }
}

async fn reset_schema(pool: &PgPool, slot: &SchemaSlot) {
    if !slot.truncate_sql.is_empty() {
        sqlx::query(sqlx::AssertSqlSafe(slot.truncate_sql.as_str()))
            .execute(pool)
            .await
            .expect("truncate test schema");
    }
    for reset_seq in &slot.sequence_resets {
        sqlx::query(sqlx::AssertSqlSafe(reset_seq.as_str()))
            .execute(pool)
            .await
            .expect("reset schema sequence");
    }
    sqlx::query(
        "INSERT INTO access_generation (id, generation) VALUES (TRUE, 1) \
         ON CONFLICT (id) DO UPDATE SET generation = 1",
    )
    .execute(pool)
    .await
    .expect("reset access generation");
    sqlx::query("INSERT INTO groups (name) VALUES ('member') ON CONFLICT (name) DO NOTHING")
        .execute(pool)
        .await
        .expect("re-seed builtin member group");
}

fn test_database_url() -> Option<String> {
    static NOTICED: AtomicBool = AtomicBool::new(false);
    if let Ok(url) = std::env::var(DATABASE_URL_VARIABLE)
        && !url.is_empty()
    {
        return Some(url);
    }
    if std::env::var_os("CI")
        .is_some_and(|value| !value.is_empty() && value != "0" && value != "false")
    {
        panic!("{DATABASE_URL_VARIABLE} must be set when CI is enabled");
    }
    if !NOTICED.swap(true, Ordering::Relaxed) {
        eprintln!(
            "SKIPPED: PostgreSQL document batch tests require {DATABASE_URL_VARIABLE} (set it to run them)"
        );
    }
    None
}

struct Database {
    repository: PostgresRepository,
    pool: PgPool,
}
async fn with_database<Test, Running>(test: Test)
where
    Test: FnOnce(Database) -> Running,
    Running: Future<Output = ()> + Send + 'static,
{
    static POOL: OnceLock<SchemaPool> = OnceLock::new();
    let Some(url) = test_database_url() else {
        return;
    };
    let manager = POOL.get_or_init(|| SchemaPool::new(url));
    let _permit = manager
        .semaphore
        .acquire()
        .await
        .expect("acquire schema slot");
    let existing = manager
        .available
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .pop();
    let (slot, pool) = match existing {
        Some(slot) => {
            let pool = PgPoolOptions::new()
                .max_connections(2)
                .connect(&slot.scoped_url)
                .await
                .expect("connect to the test schema");
            reset_schema(&pool, &slot).await;
            (slot, pool)
        }
        None => manager.create_slot().await,
    };
    let repository = PostgresRepository::connect_with(
        &slot.scoped_url,
        PoolConfig {
            warm_connections: 0,
            max_connections: 3,
            ..PoolConfig::default()
        },
    )
    .await
    .expect("connect the repository");

    let outcome = tokio::spawn(test(Database { repository, pool })).await;
    match outcome {
        Ok(()) => {
            manager
                .available
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .push(slot);
        }
        Err(error) => {
            manager.drop_schema(&slot.schema).await;
            std::panic::resume_unwind(error.into_panic());
        }
    }
}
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

fn entry(
    id: DocumentId,
    source: Option<DocumentId>,
    properties: Value,
    update: Option<Vec<u8>>,
    relations: &[(SubjectId, &str)],
) -> DocumentBatchEntry {
    DocumentBatchEntry {
        id,
        source,
        properties,
        update,
        relations: relations
            .iter()
            .map(|(subject, relation)| (subject.clone(), relation.to_string()))
            .collect(),
        uploaded_blob: None,
    }
}

impl Database {
    async fn ensure_user(&self, id: UserId) {
        sqlx::query(
            "INSERT INTO users (id, username, password_hash) \
             VALUES ($1, $2, 'test-hash') \
             ON CONFLICT (id) DO NOTHING",
        )
        .bind(id.as_uuid())
        .bind(format!("user_{}", id.as_uuid()))
        .execute(&self.pool)
        .await
        .unwrap();
    }
    async fn seed(&self, author: UserId, properties: Value, title: &str) -> DocumentId {
        self.ensure_user(author).await;
        let id = DocumentId::new();
        self.repository
            .create_document_with_id(id, &properties)
            .await
            .unwrap();
        self.repository
            .append_update(id, author, &first_update(&[("title", json!(title))]))
            .await
            .unwrap()
            .unwrap();
        self.repository
            .set_relation(
                &SubjectId::user(author),
                "document",
                &id.to_string(),
                "owner",
            )
            .await
            .unwrap();
        id
    }
    async fn snapshot(&self, id: DocumentId) -> Vec<u8> {
        sqlx::query_scalar("SELECT snapshot FROM documents WHERE id = $1")
            .bind(id.as_uuid())
            .fetch_one(&self.pool)
            .await
            .unwrap()
    }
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
    async fn materialize(&self, id: DocumentId) {
        self.repository.load_document(id).await.unwrap().unwrap();
        let flushed = self.repository.flush_documents().await;
        assert_eq!(flushed.failed, 0, "a write-back failed");
    }

    async fn stored_properties(&self, id: DocumentId) -> serde_json::Map<String, Value> {
        self.repository
            .load_document(id)
            .await
            .unwrap()
            .unwrap()
            .document()
            .get_properties()
            .unwrap()
    }
    async fn events(&self, id: DocumentId) -> Vec<DocumentUpdate> {
        let mut events = self
            .repository
            .list_updates(id, None, 100)
            .await
            .unwrap()
            .unwrap();
        events.reverse();
        events
    }

    async fn relations(&self, id: DocumentId) -> Vec<(String, String)> {
        let mut relations = self
            .repository
            .list_object_relations("document", &id.to_string())
            .await
            .unwrap()
            .into_iter()
            .map(|relation| (relation.subject_id.to_string(), relation.relation))
            .collect::<Vec<_>>();
        relations.sort();
        relations
    }
    async fn document_row(&self, id: DocumentId) -> (i64, bool, Option<Uuid>) {
        let row = sqlx::query(
            "SELECT snapshot_event_id, state_current, author_id FROM documents WHERE id = $1",
        )
        .bind(id.as_uuid())
        .fetch_one(&self.pool)
        .await
        .unwrap();
        (
            row.get("snapshot_event_id"),
            row.get("state_current"),
            row.get("author_id"),
        )
    }
    async fn activity_rows(&self, id: DocumentId) -> Vec<(Uuid, i64, DateTime<Utc>, i64)> {
        sqlx::query(
            "SELECT actor_id, last_event_id, last_activity_at, activity_count \
             FROM user_document_activity WHERE document_id = $1 ORDER BY last_event_id",
        )
        .bind(id.as_uuid())
        .fetch_all(&self.pool)
        .await
        .unwrap()
        .into_iter()
        .map(|row| {
            (
                row.get("actor_id"),
                row.get("last_event_id"),
                row.get("last_activity_at"),
                row.get("activity_count"),
            )
        })
        .collect()
    }
    async fn row_counts(&self) -> [i64; 4] {
        let row = sqlx::query(
            "SELECT (SELECT count(*) FROM documents), \
                    (SELECT count(*) FROM document_updates), \
                    (SELECT count(*) FROM user_document_activity), \
                    (SELECT count(*) FROM access_relations)",
        )
        .fetch_one(&self.pool)
        .await
        .unwrap();
        [row.get(0), row.get(1), row.get(2), row.get(3)]
    }

    async fn assert_stored_as_returned(&self, returned: &DocumentSummary) {
        let stored = self
            .repository
            .get_document_summary(returned.id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(stored.created_at, returned.created_at);
        assert_eq!(stored.updated_at, returned.updated_at);
        assert_eq!(stored.properties, returned.properties);
        assert_eq!(stored.deleted_at, None);
        assert_eq!(returned.deleted_at, None);
        assert_eq!(stored.deleted_by, None);
        assert_eq!(returned.deleted_by, None);
    }
}
fn device_of(state: &[u8], page: DocumentId) -> CrdtDocument {
    let mut device = CrdtDocument::restore(state, &[]).unwrap();
    device.declare_page(&page.to_string()).unwrap();
    device
}
#[tokio::test]
async fn a_batch_lists_a_page_read_by_id_as_its_projection() {
    with_database(|database| async move {
        let repository = database.repository.clone().with_pages_by_id(true);
        let caller = UserId::new();
        let page = DocumentId::new();
        let mut device = device_of(&first_update(&[("title", json!("Plan"))]), page);
        let status = device
            .create_property(&page.to_string(), "Status", &json!("Open"), 10)
            .unwrap();
        let base = device.encode_state();
        device
            .create_property(&page.to_string(), "Due", &json!("newer"), 30)
            .unwrap();
        let mut other = device_of(&base, page);
        let was = other
            .create_property(&page.to_string(), "Was", &json!("older"), 20)
            .unwrap();
        other.rename_property(&was, "Due").unwrap();
        device.apply_update(&other.encode_state()).unwrap();
        let state = device.encode_state();

        let copy = DocumentId::new();
        let mut copied = device_of(&state, copy);
        copied.rename_property(&status, "State").unwrap();
        let entries = vec![
            entry(
                page,
                None,
                json!({ "content_type": "page", "folder": FOLDER }),
                Some(state.clone()),
                &[],
            ),
            entry(
                copy,
                Some(page),
                json!({ "folder": FOLDER }),
                Some(copied.encode_state_since(&device_of(&state, copy).state_vector())),
                &[],
            ),
        ];
        let documents = repository
            .apply_document_batch(caller, &entries)
            .await
            .unwrap();
        assert_eq!(
            documents[0].properties,
            json!({
                "content_type": "page",
                "folder": FOLDER,
                "title": "Plan",
                "Status": "Open",
                "Due": "older"
            })
        );
        assert_eq!(documents[1].properties["State"], json!("Open"));
        assert!(documents[1].properties.get("Status").is_none());
        let ids = |document: &CrdtDocument| {
            let mut ids = document
                .properties_by_id()
                .unwrap()
                .into_iter()
                .map(|property| property.id)
                .collect::<Vec<_>>();
            ids.sort();
            ids
        };
        let loaded = repository.load_document(copy).await.unwrap().unwrap();
        assert_eq!(ids(loaded.document()), ids(&device_of(&state, page)));
        let removed = DocumentId::new();
        let mut removing = device_of(&state, removed);
        let before = removing.state_vector();
        removing.remove_property_by_id(&status).unwrap();
        let documents = repository
            .apply_document_batch(
                caller,
                &[entry(
                    removed,
                    Some(page),
                    json!({ "folder": FOLDER }),
                    Some(removing.encode_state_since(&before)),
                    &[],
                )],
            )
            .await
            .unwrap();
        assert!(documents[0].properties.get("Status").is_none());
        assert_eq!(documents[0].properties["Due"], json!("older"));
    })
    .await;
}
#[tokio::test]
async fn batch_stores_documents_events_activity_and_relations() {
    with_database(|database| async move {
        let author = UserId::new();
        let caller = UserId::new();
        let author_subject = SubjectId::user(author);
        let caller_subject = SubjectId::user(caller);
        let library = DocumentId::new();
        let item = json!({ "content_type": "checklist-item", "parent": library.to_string() });
        let materialized = database.seed(author, item.clone(), "Milk").await;
        database.materialize(materialized).await;
        assert!(database.document_row(materialized).await.1);
        let materialized_state = database.state(materialized).await;
        let tailed = database.seed(author, item.clone(), "Bread").await;
        assert!(!database.document_row(tailed).await.1);
        let tailed_state = database.state(tailed).await;
        let untouched = DocumentId::new();
        database
            .repository
            .create_document_with_id(untouched, &item)
            .await
            .unwrap();

        let page = DocumentId::new();
        let ids = [
            page,
            DocumentId::new(),
            DocumentId::new(),
            DocumentId::new(),
            DocumentId::new(),
        ];
        let under_page = json!({ "parent": page.to_string() });
        let page_update = first_update(&[("title", json!("Plan"))]);
        let mirrored = [
            (author_subject.clone(), "owner"),
            (caller_subject.clone(), "viewer"),
        ];
        let entries = vec![
            entry(
                ids[0],
                None,
                json!({ "content_type": "page", "folder": FOLDER, "ignored": true }),
                Some(page_update.clone()),
                &[
                    (caller_subject.clone(), "owner"),
                    (SubjectId::group("admin"), "editor"),
                    (SubjectId::public(), "viewer"),
                ],
            ),
            entry(
                ids[1],
                Some(materialized),
                under_page.clone(),
                None,
                &mirrored,
            ),
            entry(
                ids[2],
                Some(tailed),
                under_page.clone(),
                Some(edit_of(&tailed_state, "done", json!(true))),
                &mirrored,
            ),
            entry(ids[3], Some(untouched), under_page.clone(), None, &[]),
            entry(
                ids[4],
                Some(page),
                json!({ "folder": FOLDER }),
                Some(edit_of(&page_update, "title", json!("Plan (copy)"))),
                &[(caller_subject.clone(), "owner")],
            ),
        ];

        let documents = database
            .repository
            .apply_document_batch(caller, &entries)
            .await
            .unwrap();
        assert_eq!(
            documents
                .iter()
                .map(|document| document.id)
                .collect::<Vec<_>>(),
            ids
        );
        for document in &documents {
            database.assert_stored_as_returned(document).await;
            assert_eq!(document.created_at, documents[0].created_at);
        }
        let created_at = documents[0].created_at;
        for (document, updated) in documents.iter().zip([true, false, true, false, true]) {
            if updated {
                assert!(document.updated_at > created_at, "{}", document.id);
            } else {
                assert_eq!(document.updated_at, created_at, "{}", document.id);
            }
        }

        assert_eq!(
            documents[0].properties,
            json!({ "content_type": "page", "folder": FOLDER, "title": "Plan" })
        );
        assert_eq!(
            documents[1].properties,
            json!({
                "content_type": "checklist-item",
                "parent": page.to_string(),
                "title": "Milk",
                "width": "thin"
            })
        );
        assert_eq!(
            documents[2].properties,
            json!({
                "content_type": "checklist-item",
                "parent": page.to_string(),
                "title": "Bread",
                "done": true,
                "width": "thin"
            })
        );
        assert_eq!(
            documents[3].properties,
            json!({ "content_type": "checklist-item", "parent": page.to_string(), "width": "thin" })
        );
        assert_eq!(
            documents[4].properties,
            json!({ "content_type": "page", "folder": FOLDER, "title": "Plan (copy)", "width": "thin" })
        );
        assert_eq!(database.snapshot(ids[1]).await, materialized_state);
        assert_eq!(
            Value::Object(database.stored_properties(ids[0]).await),
            json!({ "title": "Plan" })
        );
        assert_eq!(
            Value::Object(database.stored_properties(ids[2]).await),
            json!({ "title": "Bread", "done": true })
        );
        assert!(database.stored_properties(ids[3]).await.is_empty());
        assert_eq!(
            Value::Object(database.stored_properties(ids[4]).await),
            json!({ "title": "Plan (copy)" })
        );
        let expected_authors: [&[UserId]; 5] = [
            &[caller],
            &[author],
            &[author, caller],
            &[],
            &[caller, caller],
        ];
        let mut previous_event_id = 0;
        for (document, authors) in documents.iter().zip(expected_authors) {
            let events = database.events(document.id).await;
            assert_eq!(
                events
                    .iter()
                    .map(|event| event.actor_id)
                    .collect::<Vec<_>>(),
                authors,
                "{}",
                document.id
            );
            for event in &events {
                assert!(event.id > previous_event_id, "event ids follow batch order");
                previous_event_id = event.id;
                assert_eq!(event.created_at, created_at);
            }
            let last_event_id = events.last().map_or(0, |event| event.id);
            assert_eq!(
                database.document_row(document.id).await,
                (last_event_id, true, authors.first().map(UserId::as_uuid)),
                "{}",
                document.id
            );
            let loaded = database
                .repository
                .load_document(document.id)
                .await
                .unwrap()
                .unwrap();
            assert_eq!(loaded.last_event_id, last_event_id);

            let activity = database
                .repository
                .get_document_activity(document.id)
                .await
                .unwrap()
                .unwrap();
            assert_eq!(activity.author_id, authors.first().copied());
            assert_eq!(activity.last_editor_id, authors.last().copied());
            let mut expected_activity: Vec<(Uuid, i64, DateTime<Utc>, i64)> = Vec::new();
            for event in &events {
                match expected_activity
                    .iter_mut()
                    .find(|(actor, ..)| *actor == event.actor_id.as_uuid())
                {
                    Some((_, last_event_id, _, count)) => {
                        *last_event_id = event.id;
                        *count += 1;
                    }
                    None => expected_activity.push((
                        event.actor_id.as_uuid(),
                        event.id,
                        created_at,
                        1_i64,
                    )),
                }
            }
            assert_eq!(
                database.activity_rows(document.id).await,
                expected_activity,
                "{}",
                document.id
            );
        }
        assert_eq!(database.events(ids[1]).await[0].update, materialized_state);
        assert_eq!(
            Value::Object(
                CrdtDocument::restore(&database.events(ids[2]).await[0].update, &[])
                    .unwrap()
                    .get_properties()
                    .unwrap()
            ),
            json!({ "title": "Bread" })
        );
        assert_eq!(
            database.events(ids[4]).await[0].update,
            database.snapshot(ids[0]).await
        );
        assert_eq!(database.activity_rows(ids[4]).await[0].3, 2);
        let profile = database
            .repository
            .list_user_activity(caller, None, 10)
            .await
            .unwrap();
        assert_eq!(
            profile
                .iter()
                .map(|activity| (
                    activity.document.id,
                    activity.activity_count,
                    activity.last_event_id
                ))
                .collect::<Vec<_>>(),
            vec![
                (ids[4], 2, database.events(ids[4]).await[1].id),
                (ids[0], 1, database.events(ids[0]).await[0].id),
            ]
        );
        let created = database
            .repository
            .list_documents_created_by(caller, None, 10)
            .await
            .unwrap();
        assert_eq!(
            created
                .iter()
                .map(|document| document.id)
                .collect::<Vec<_>>(),
            vec![ids[4], ids[0]]
        );

        let user = |id: UserId, relation: &str| (id.to_string(), relation.to_string());
        let mut page_relations = vec![
            user(caller, "owner"),
            ("group:admin".to_string(), "editor".to_string()),
            ("*".to_string(), "viewer".to_string()),
        ];
        page_relations.sort();
        let mut mirrored_relations = vec![user(author, "owner"), user(caller, "viewer")];
        mirrored_relations.sort();
        assert_eq!(database.relations(ids[0]).await, page_relations);
        assert_eq!(database.relations(ids[1]).await, mirrored_relations);
        assert_eq!(database.relations(ids[2]).await, mirrored_relations);
        assert_eq!(
            database.relations(ids[3]).await,
            [] as [(String, String); 0]
        );
        assert_eq!(
            database.relations(ids[4]).await,
            vec![user(caller, "owner")]
        );
        assert_eq!(database.events(tailed).await.len(), 1);
        assert_eq!(database.snapshot(materialized).await, materialized_state);
    })
    .await;
}
#[tokio::test]
async fn batch_that_fails_at_storage_time_stores_nothing() {
    with_database(|database| async move {
        let author = UserId::new();
        let caller = UserId::new();
        let caller_subject = SubjectId::user(caller);
        let item =
            json!({ "content_type": "checklist-item", "parent": DocumentId::new().to_string() });
        let source = database.seed(author, item.clone(), "Milk").await;
        let taken = database.seed(author, item.clone(), "Bread").await;
        let before = database.row_counts().await;

        let list = DocumentId::new();
        let copy = DocumentId::new();
        let tail = DocumentId::new();
        let missing = DocumentId::new();
        let child = json!({ "content_type": "checklist-item", "parent": list.to_string() });
        let owner = [(caller_subject.clone(), "owner")];
        let batch = |last_entry: DocumentBatchEntry| {
            vec![
                entry(
                    list,
                    None,
                    json!({ "content_type": "checklist", "folder": FOLDER }),
                    Some(first_update(&[("title", json!("Groceries"))])),
                    &owner,
                ),
                entry(
                    copy,
                    Some(source),
                    json!({ "parent": list.to_string() }),
                    None,
                    &[
                        (SubjectId::user(author), "owner"),
                        (caller_subject.clone(), "viewer"),
                    ],
                ),
                last_entry,
            ]
        };

        let id_taken = database
            .repository
            .apply_document_batch(
                caller,
                &batch(entry(taken, None, child.clone(), None, &owner)),
            )
            .await;
        assert!(
            matches!(id_taken, Err(DocumentBatchError::IdTaken(id)) if id == taken),
            "{id_taken:?}"
        );
        assert_eq!(database.row_counts().await, before);

        let source_missing = database
            .repository
            .apply_document_batch(
                caller,
                &batch(entry(tail, Some(missing), child.clone(), None, &owner)),
            )
            .await;
        assert!(
            matches!(source_missing, Err(DocumentBatchError::SourceMissing(id)) if id == missing),
            "{source_missing:?}"
        );
        assert_eq!(database.row_counts().await, before);

        let invalid_update = database
            .repository
            .apply_document_batch(
                caller,
                &batch(entry(
                    tail,
                    None,
                    child.clone(),
                    Some(vec![0xff, 0xff, 0xff, 0xff, 0xff]),
                    &owner,
                )),
            )
            .await;
        assert!(
            matches!(
                invalid_update,
                Err(DocumentBatchError::InvalidUpdate { index: 2, .. })
            ),
            "{invalid_update:?}"
        );
        assert_eq!(database.row_counts().await, before);
        let two_owners = database
            .repository
            .apply_document_batch(
                caller,
                &batch(entry(
                    tail,
                    None,
                    child.clone(),
                    None,
                    &[
                        (caller_subject.clone(), "owner"),
                        (SubjectId::user(author), "owner"),
                    ],
                )),
            )
            .await;
        assert!(
            matches!(two_owners, Err(DocumentBatchError::Storage(_))),
            "{two_owners:?}"
        );
        assert_eq!(database.row_counts().await, before);
        let first_index = DocumentId::new();
        let mut second_index = batch(entry(
            first_index,
            None,
            json!({ "content_type": "workspace-index" }),
            None,
            &owner,
        ));
        second_index.push(entry(
            tail,
            None,
            json!({ "content_type": "workspace-index" }),
            None,
            &owner,
        ));
        let second_index = database
            .repository
            .apply_document_batch(caller, &second_index)
            .await;
        assert!(
            matches!(second_index, Err(DocumentBatchError::IdTaken(id)) if id == tail),
            "{second_index:?}"
        );
        assert_eq!(database.row_counts().await, before);

        for id in [list, copy, tail, first_index] {
            assert!(
                database
                    .repository
                    .get_document_summary(id)
                    .await
                    .unwrap()
                    .is_none()
            );
            assert!(
                database
                    .repository
                    .list_updates(id, None, 10)
                    .await
                    .unwrap()
                    .is_none()
            );
            assert_eq!(
                database.activity_rows(id).await,
                [] as [(Uuid, i64, DateTime<Utc>, i64); 0]
            );
            assert_eq!(database.relations(id).await, [] as [(String, String); 0]);
        }
        assert_eq!(database.events(taken).await.len(), 1);
        assert_eq!(
            database.relations(taken).await,
            vec![(author.to_string(), "owner".to_string())]
        );
        let documents = database
            .repository
            .apply_document_batch(caller, &batch(entry(tail, None, child, None, &owner)))
            .await
            .unwrap();
        assert_eq!(documents.len(), 3);
        let after = database.row_counts().await;
        assert_eq!(
            after,
            [before[0] + 3, before[1] + 2, before[2] + 2, before[3] + 4]
        );
    })
    .await;
}
#[tokio::test]
async fn batch_keeps_bytes_and_text_that_need_escaping() {
    with_database(|database| async move {
        let author = UserId::new();
        let caller = UserId::new();
        database.ensure_user(author).await;
        let awkward = "tab\there, newline\nhere, return\rhere, backslash \\ and \\N and \\x00, \
                       quotes \" ' and \u{1}, ünïcödé 日本語 🎉";
        let source = DocumentId::new();
        database
            .repository
            .create_document_with_id(
                source,
                &json!({ "content_type": "checklist-item", "parent": DocumentId::new().to_string() }),
            )
            .await
            .unwrap();
        database
            .repository
            .append_update(source, author, &first_update(&[("title", json!(awkward))]))
            .await
            .unwrap()
            .unwrap();
        database.materialize(source).await;
        let source_state = database.snapshot(source).await;
        for byte in [0x00, b'\\', b'\n', b'\t', b'\r', b'"'] {
            assert!(
                source_state.contains(&byte),
                "the source state should contain byte {byte:#04x}"
            );
        }

        let created = DocumentId::new();
        let edited = DocumentId::new();
        let copied = DocumentId::new();
        let properties = json!({
            "content_type": "page",
            "folder": FOLDER,
            "title": awkward,
            "nested": { "key with \"quotes\"": [awkward, null, 1.5, -3, true], "\\": "\n" },
            "empty": ""
        });
        let update = first_update(&[("title", json!(awkward)), ("note", json!([awkward]))]);
        let documents = database
            .repository
            .apply_document_batch(
                caller,
                &[
                    entry(created, None, properties.clone(), None, &[]),
                    entry(
                        edited,
                        None,
                        json!({ "content_type": "note", "folder": FOLDER }),
                        Some(update.clone()),
                        &[],
                    ),
                    entry(
                        copied,
                        Some(source),
                        json!({ "parent": created.to_string() }),
                        None,
                        &[],
                    ),
                ],
            )
            .await
            .unwrap();

        for document in &documents {
            database.assert_stored_as_returned(document).await;
        }
        assert_eq!(documents[0].properties, properties);
        assert_eq!(
            documents[1].properties,
            json!({
                "content_type": "note",
                "folder": FOLDER,
                "title": awkward,
                "note": [awkward]
            })
        );
        assert_eq!(documents[2].properties["title"], json!(awkward));
        assert_eq!(database.snapshot(copied).await, source_state);
        assert_eq!(database.events(copied).await[0].update, source_state);
        let events = database.events(edited).await;
        assert_eq!(events.len(), 1);
        let expected = json!({ "title": awkward, "note": [awkward] });
        assert_eq!(
            Value::Object(
                CrdtDocument::restore(&events[0].update, &[])
                    .unwrap()
                    .get_properties()
                    .unwrap()
            ),
            expected
        );
        assert_eq!(
            Value::Object(database.stored_properties(edited).await),
            expected
        );
    })
    .await;
}
#[tokio::test]
async fn batch_of_five_hundred_operations() {
    const OPERATIONS: usize = 500;
    const SOURCES: usize = 50;
    with_database(|database| async move {
        let author = UserId::new();
        let caller = UserId::new();
        let author_subject = SubjectId::user(author);
        let caller_subject = SubjectId::user(caller);
        let item =
            json!({ "content_type": "checklist-item", "parent": DocumentId::new().to_string() });
        let mut sources = Vec::with_capacity(SOURCES);
        for index in 0..SOURCES {
            let id = database
                .seed(author, item.clone(), &format!("Entry {index}"))
                .await;
            sources.push((id, database.state(id).await));
        }
        let list = DocumentId::new();
        let mut entries = vec![entry(
            list,
            None,
            json!({ "content_type": "checklist", "folder": FOLDER }),
            Some(first_update(&[("title", json!("Pasted list"))])),
            &[(caller_subject.clone(), "owner")],
        )];
        for index in 1..OPERATIONS {
            let (source, state) = &sources[index % SOURCES];
            entries.push(entry(
                DocumentId::new(),
                Some(*source),
                json!({ "parent": list.to_string() }),
                Some(edit_of(state, "done", json!(index.is_multiple_of(2)))),
                &[
                    (author_subject.clone(), "owner"),
                    (caller_subject.clone(), "viewer"),
                ],
            ));
        }
        let before = database.row_counts().await;

        let started = Instant::now();
        let documents = database
            .repository
            .apply_document_batch(caller, &entries)
            .await
            .unwrap();
        let elapsed = started.elapsed();
        println!("document batch: {OPERATIONS} operations stored in {elapsed:?}");

        assert_eq!(documents.len(), OPERATIONS);
        let copies = i64::try_from(OPERATIONS - 1).expect("the batch size fits i64");
        assert_eq!(
            database.row_counts().await,
            [
                before[0] + copies + 1,
                before[1] + copies * 2 + 1,
                before[2] + copies * 2 + 1,
                before[3] + copies * 2 + 1
            ]
        );
        for index in [0, 1, OPERATIONS / 2, OPERATIONS - 1] {
            database.assert_stored_as_returned(&documents[index]).await;
        }
        let tail = &documents[OPERATIONS - 1];
        assert_eq!(
            Value::Object(database.stored_properties(tail.id).await),
            json!({
                "title": format!("Entry {}", (OPERATIONS - 1) % SOURCES),
                "done": (OPERATIONS - 1).is_multiple_of(2)
            })
        );
        let events = database.events(tail.id).await;
        assert_eq!(
            events
                .iter()
                .map(|event| event.actor_id)
                .collect::<Vec<_>>(),
            [author, caller]
        );
        assert_eq!(database.document_row(tail.id).await.0, events[1].id);
    })
    .await;
}
#[tokio::test]
async fn caller_errors_are_typed_and_other_violations_stay_storage_failures() {
    with_database(|database| async move {
        let repository = &database.repository;
        repository.ensure_group("member").await.unwrap();
        let user = |name: &str| User::new(name.to_string(), "not-a-real-hash".to_string());
        let ada = user("ada");
        repository.create_user(&ada).await.unwrap();
        assert!(matches!(
            repository.create_user(&user("ada")).await,
            Err(RepositoryError::UsernameTaken)
        ));
        let mut grace = user("grace");
        repository.create_user(&grace).await.unwrap();
        grace.username = "ada".to_string();
        assert!(matches!(
            repository.update_user(&grace.summary()).await,
            Err(RepositoryError::UsernameTaken)
        ));
        let mut duplicate = user("hopper");
        duplicate.id = ada.id;
        let error = repository.create_user(&duplicate).await.unwrap_err();
        assert!(
            matches!(error, RepositoryError::Storage { .. }),
            "{error:?}"
        );
        assert!(!error.is_caller_error());
        assert_eq!(error.to_string(), "Failed to create user");

        let page = json!({ "content_type": "page", "folder": FOLDER });
        let id = DocumentId::new();
        repository.create_document_with_id(id, &page).await.unwrap();
        assert!(matches!(
            repository.create_document_with_id(id, &page).await,
            Err(RepositoryError::DocumentIdTaken(taken)) if taken == id
        ));
        let source = database.seed(ada.id, page.clone(), "Source").await;
        assert!(matches!(
            repository.clone_document_with_id(source, id, &json!({})).await,
            Err(RepositoryError::DocumentIdTaken(taken)) if taken == id
        ));
        let index = json!({ "content_type": "workspace-index" });
        repository.create_document(&index).await.unwrap();
        let error = repository.create_document(&index).await.unwrap_err();
        assert!(
            matches!(error, RepositoryError::Storage { .. }),
            "{error:?}"
        );

        assert!(matches!(
            repository.append_update(id, ada.id, &[0xff, 0xff]).await,
            Err(RepositoryError::InvalidUpdate(_))
        ));
        assert!(repository.delete_document(id, ada.id).await.unwrap());
        assert!(matches!(
            repository
                .append_update(id, ada.id, &first_update(&[("title", json!("Late"))]))
                .await,
            Err(RepositoryError::DocumentTrashed)
        ));
    })
    .await;
}

#[tokio::test]
async fn concurrent_apply_document_batch_and_append_update_do_not_deadlock() {
    with_database(|database| async move {
        let author = UserId::new();
        let caller = UserId::new();
        database.ensure_user(author).await;
        database.ensure_user(caller).await;
        let caller_subject = SubjectId::user(caller);

        let doc_x = database
            .seed(
                author,
                json!({ "content_type": "page", "folder": FOLDER }),
                "Shared Source",
            )
            .await;
        {
            let page = doc_x.to_string();
            let mut crdt = CrdtDocument::restore(&database.state(doc_x).await, &[]).unwrap();
            crdt.declare_page(&page).unwrap();
            let sv = crdt.state_vector();
            crdt.create_property(
                &page,
                "cutoff",
                &json!({ "type": "date", "value": "2030-07-10" }),
                1,
            )
            .unwrap();
            database
                .repository
                .append_update(doc_x, author, &crdt.encode_state_since(&sv))
                .await
                .unwrap()
                .unwrap();
        }

        let repo_writer = database.repository.clone();
        let writer = tokio::spawn(async move {
            let mut crdt = repo_writer
                .load_document(doc_x)
                .await
                .unwrap()
                .unwrap()
                .into_document();
            for step in 0..20usize {
                let sv = crdt.state_vector();
                crdt.add_block(
                    &json!({
                        "id": format!("blk-{step}"),
                        "type": "paragraph",
                        "content": [{ "type": "text", "text": format!("step {step}") }]
                    }),
                    None,
                    None,
                )
                .unwrap();
                let delta = crdt.encode_state_since(&sv);
                loop {
                    let perm_gen = repo_writer.permission_generation().await.unwrap();
                    match repo_writer
                        .append_update_fenced(doc_x, author, &delta, Some(perm_gen), None)
                        .await
                    {
                        Ok(Some(_)) => break,
                        Err(RepositoryError::PermissionGenerationChanged) => {}
                        other => panic!("unexpected fenced append outcome: {other:?}"),
                    }
                }
            }
        });

        let mut batch_tasks = Vec::new();
        for _worker in 0..2usize {
            let repo_batch = database.repository.clone();
            let subject = caller_subject.clone();
            batch_tasks.push(tokio::spawn(async move {
                for _idx in 0..10usize {
                    let new_id = DocumentId::new();
                    let page = new_id.to_string();
                    let poll_id = Uuid::now_v7().to_string();
                    let mut doc = CrdtDocument::new();
                    doc.declare_page(&page).unwrap();
                    doc.set_page_id(&page);
                    let prop_id = doc
                        .create_property(&page, "Log", &json!({ "type": "string", "value": "" }), 1)
                        .unwrap();
                    doc.add_block(
                        &json!({
                            "id": poll_id,
                            "type": "poll",
                            "poll": {
                                "question": "Ship?",
                                "deadlineRef": { "$ref": doc_x.to_string(), "property": "cutoff" }
                            }
                        }),
                        None,
                        None,
                    )
                    .unwrap();
                    let chip = format!(r#"<value block="{poll_id}" doc="{page}"/>"#);
                    doc.set_automation(
                        "dl_concurrent",
                        &json!({
                            "name": "Concurrent Deadline",
                            "enabled": true,
                            "rules": [{
                                "on": format!(r#"<expression v="1">{chip}.deadline</expression>"#),
                                "then": [{
                                    "kind": "set",
                                    "target": { "value": { "doc": page, "property": prop_id } },
                                    "value": r#"<expression v="1">trigger.deadline</expression>"#
                                }]
                            }]
                        }),
                    )
                    .unwrap();
                    let batch = vec![entry(
                        new_id,
                        None,
                        json!({ "content_type": "page", "folder": FOLDER }),
                        Some(doc.encode_state()),
                        &[(subject.clone(), "owner")],
                    )];
                    repo_batch
                        .apply_document_batch(caller, &batch)
                        .await
                        .unwrap();
                }
            }));
        }

        writer.await.unwrap();
        for task in batch_tasks {
            task.await.unwrap();
        }
    })
    .await;
}
