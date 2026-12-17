use std::{
    collections::BTreeMap,
    future::Future,
    sync::{
        Mutex, OnceLock,
        atomic::{AtomicBool, AtomicU32, Ordering},
    },
    time::{Duration, Instant},
};

use planrs::{
    adapters::postgres::{PoolConfig, PostgresRepository},
    crdt::CrdtDocument,
    ports::repository::{DocumentId, DocumentRepository, UserId},
};
use serde_json::{Value, json};
use sqlx::{Connection as _, PgConnection, PgPool, Row, postgres::PgPoolOptions};
use tokio::sync::Semaphore;

pub(crate) const DATABASE_URL_VARIABLE: &str = "PLANRS_TEST_DATABASE_URL";
const MAX_SCHEMA_SLOTS: usize = 8;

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

const SCHEMA_FAMILY: &str = "planrs_repository_";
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
    sqlx::query(
        "INSERT INTO repositories (id, url, name, added_by) VALUES ($1, $2, $3, NULL) \
         ON CONFLICT DO NOTHING",
    )
    .bind(planrs::ports::repositories::DEFAULT_REPOSITORY_ID)
    .bind(planrs::ports::repositories::DEFAULT_REPOSITORY_URL)
    .bind(planrs::ports::repositories::DEFAULT_REPOSITORY_NAME)
    .execute(pool)
    .await
    .expect("re-seed default repository");
}

pub(crate) fn test_database_url() -> Option<String> {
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
            "SKIPPED: PostgreSQL repository tests require {DATABASE_URL_VARIABLE} (set it to run them)"
        );
    }
    None
}

pub(crate) struct Database {
    pub(crate) repository: PostgresRepository,
    pub(crate) pool: PgPool,
    pub(crate) url: String,
}
pub(crate) fn test_pool_config() -> PoolConfig {
    PoolConfig {
        warm_connections: 0,
        max_connections: 3,
        ..PoolConfig::default()
    }
}
pub(crate) async fn with_database<Test, Running>(test: Test)
where
    Test: FnOnce(Database) -> Running,
    Running: Future<Output = ()> + Send + 'static,
{
    with_configured_database(test_pool_config(), test).await;
}
pub(crate) async fn with_configured_database<Test, Running>(config: PoolConfig, test: Test)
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
    let repository = PostgresRepository::connect_with(&slot.scoped_url, config)
        .await
        .expect("connect the repository");
    let scoped_url = slot.scoped_url.clone();

    let outcome = tokio::spawn(test(Database {
        repository,
        pool,
        url: scoped_url,
    }))
    .await;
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
pub(crate) fn content_edit_of(state: &[u8]) -> Vec<u8> {
    let mut document = CrdtDocument::restore(state, &[]).unwrap();
    let before = document.state_vector();
    document
        .insert_page_block(0, &json!({"id": "block", "type": "text"}))
        .unwrap();
    document.encode_state_since(&before)
}

impl Database {
    pub(crate) async fn insert(&self, properties: Value) -> DocumentId {
        let id = DocumentId::new();
        self.repository
            .create_document_with_id(id, &properties)
            .await
            .unwrap();
        id
    }
    pub(crate) async fn ensure_user(&self, id: UserId) {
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
    pub(crate) async fn seed(&self, author: UserId, properties: Value) -> DocumentId {
        self.ensure_user(author).await;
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
    pub(crate) async fn document_row(&self, id: DocumentId) -> (i64, bool) {
        let row =
            sqlx::query("SELECT snapshot_event_id, state_current FROM documents WHERE id = $1")
                .bind(id.as_uuid())
                .fetch_one(&self.pool)
                .await
                .unwrap();
        (row.get("snapshot_event_id"), row.get("state_current"))
    }
    pub(crate) async fn restarted(&self) -> PostgresRepository {
        PostgresRepository::connect_with(&self.url, test_pool_config())
            .await
            .expect("connect a second repository")
    }
    pub(crate) async fn flush(&self) -> usize {
        let flushed = self.repository.flush_documents().await;
        assert_eq!(flushed.failed, 0, "a write-back failed");
        flushed.written
    }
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
pub(crate) async fn newest_event(pool: &PgPool, id: DocumentId) -> i64 {
    sqlx::query_scalar("SELECT MAX(id) FROM document_updates WHERE document_id = $1")
        .bind(id.as_uuid())
        .fetch_one(pool)
        .await
        .unwrap()
}

pub(crate) async fn backend_pid(connection: &mut PgConnection) -> i32 {
    sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(connection)
        .await
        .unwrap()
}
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
