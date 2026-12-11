//! Shared PostgreSQL test schema harness and CRDT update helpers.

use std::{
    collections::BTreeMap,
    future::Future,
    sync::atomic::{AtomicU32, Ordering},
    time::{Duration, Instant},
};

use planrs::{
    adapters::postgres::{PoolConfig, PostgresRepository},
    crdt::CrdtDocument,
    ports::repository::{DocumentId, DocumentRepository, UserId},
};
use serde_json::{Value, json};
use sqlx::{PgPool, Row, postgres::PgPoolOptions};

pub(crate) const DATABASE_URL_VARIABLE: &str = "PLANRS_TEST_DATABASE_URL";

pub(crate) struct Database {
    pub(crate) repository: PostgresRepository,
    /// Reads and writes the tables directly, for what the repository does
    /// not expose.
    pub(crate) pool: PgPool,
    /// The repository's URL, scoped to the test schema.
    pub(crate) url: String,
}

/// Pool settings for parallel schema tests: keeps `warm_connections` at 0 so
/// dozens of concurrent test pools never warm extra connections against
/// PostgreSQL's default connection limit.
pub(crate) fn test_pool_config() -> PoolConfig {
    PoolConfig {
        warm_connections: 0,
        ..PoolConfig::default()
    }
}

/// Runs `test` against a freshly migrated schema and drops the schema
/// afterwards, also when the test panics.
pub(crate) async fn with_database<Test, Running>(test: Test)
where
    Test: FnOnce(Database) -> Running,
    Running: Future<Output = ()> + Send + 'static,
{
    with_configured_database(test_pool_config(), test).await;
}

/// `with_database` with the repository's pool under `config`.
pub(crate) async fn with_configured_database<Test, Running>(config: PoolConfig, test: Test)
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
    PostgresRepository::connect_with(
        &scoped,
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
pub(crate) fn first_update(properties: &[(&str, Value)]) -> Vec<u8> {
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
pub(crate) fn edit_of(state: &[u8], name: &str, value: Value) -> Vec<u8> {
    let mut document = CrdtDocument::restore(state, &[]).unwrap();
    let before = document.state_vector();
    document.set_property(name, &value).unwrap();
    document.encode_state_since(&before)
}

/// An update that changes the document's content and none of its
/// properties: it is stored, and leaves the listing data as it is. Writing
/// a property the value it already holds would make no update at all
/// (`NFR-RELIABILITY-021`).
pub(crate) fn content_edit_of(state: &[u8]) -> Vec<u8> {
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
    pub(crate) async fn insert(&self, properties: Value) -> DocumentId {
        let id = DocumentId::new();
        self.repository
            .create_document_with_id(id, &properties)
            .await
            .unwrap();
        id
    }

    /// A stored page with one update by `author`.
    pub(crate) async fn seed(&self, author: UserId, properties: Value) -> DocumentId {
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
    pub(crate) async fn state(&self, id: DocumentId) -> Vec<u8> {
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
    pub(crate) async fn document_row(&self, id: DocumentId) -> (i64, bool) {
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
    pub(crate) async fn restarted(&self) -> PostgresRepository {
        PostgresRepository::connect_with(&self.url, test_pool_config())
            .await
            .expect("connect a second repository")
    }

    /// Writes back the cached documents and expects no failure.
    pub(crate) async fn flush(&self) -> usize {
        let flushed = self.repository.flush_documents().await;
        assert_eq!(flushed.failed, 0, "a write-back failed");
        flushed.written
    }

    /// The row's `xmin`: it changes whenever the row is written.
    pub(crate) async fn row_version(&self, id: DocumentId) -> String {
        sqlx::query_scalar("SELECT xmin::text FROM documents WHERE id = $1")
            .bind(id.as_uuid())
            .fetch_one(&self.pool)
            .await
            .unwrap()
    }

    pub(crate) async fn exists(&self, id: DocumentId) -> bool {
        self.repository
            .get_document_summary(id)
            .await
            .unwrap()
            .is_some()
    }

    pub(crate) async fn loaded_properties(&self, id: DocumentId) -> serde_json::Map<String, Value> {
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
    pub(crate) async fn wait_until_blocked_by(&self, blocker: i32) {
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
pub(crate) async fn newest_event(pool: &PgPool, id: DocumentId) -> i64 {
    sqlx::query_scalar("SELECT MAX(id) FROM document_updates WHERE document_id = $1")
        .bind(id.as_uuid())
        .fetch_one(pool)
        .await
        .unwrap()
}

pub(crate) async fn backend_pid(connection: &mut sqlx::PgConnection) -> i32 {
    sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(connection)
        .await
        .unwrap()
}

/// An update that sets `name`, written under the CRDT client `client` on
/// top of `state`.
pub(crate) fn edit_as(client: u64, state: &[u8], name: &str, value: &str) -> Vec<u8> {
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
