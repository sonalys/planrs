mod access;
mod batch;
mod copy;
mod documents;
mod plugins;
mod pool;
mod rows;
#[cfg(test)]
mod tests;
mod themes;
mod users;

use std::{
    str::FromStr,
    sync::Arc,
    time::{Duration, Instant},
};

use sqlx::{
    PgPool, Row,
    migrate::Migrator,
    postgres::{PgConnectOptions, PgPoolOptions, PgRow},
};
use uuid::Uuid;

use self::{
    documents::PgDocumentStore,
    pool::{DemandShared, MaintainerSettings, PoolLifecycle},
};
use super::document_cache::{self, DocumentCache, Flushed};
use crate::{
    crdt::PAGES_BY_ID,
    ports::{
        pool_demand::PoolDemand,
        repository::{DocumentId, RepositoryError, RepositoryResult, UserId},
    },
};

static MIGRATOR: Migrator = sqlx::migrate!("./migrations");
/// The partial unique index that keeps active usernames distinct
/// (`users_username_active_unique` in `migrations/`).
const USERNAME_UNIQUE_INDEX: &str = "users_username_active_unique";
/// Primary key of `documents`, as PostgreSQL names it.
const DOCUMENTS_PRIMARY_KEY: &str = "documents_pkey";
/// One identity per provider per account (`user_identities` in `migrations/`).
const IDENTITY_USER_ISSUER_INDEX: &str = "user_identities_user_issuer_unique";
/// How long startup waits for a server that is not accepting connections yet.
const CONNECT_RETRY_WINDOW: Duration = Duration::from_secs(30);
/// Statement timeout of the hourly maintenance statements, which walk whole
/// tables and may legitimately outlast a request's statement timeout.
const MAINTENANCE_STATEMENT_TIMEOUT: Duration = Duration::from_mins(15);

/// Size and time limits of the connection pool. The timeouts are set on
/// every connection when it is opened, so one stuck statement, lock wait, or
/// abandoned transaction cannot hold a connection (and the locks it owns)
/// forever.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PoolConfig {
    /// Connections kept pre-warmed while at least one live client session
    /// (WebSocket) is open (clamped to `max_connections`, `NFR-RELIABILITY-043`).
    pub warm_connections: u32,
    pub max_connections: u32,
    /// Grace window after the last live session closes before draining warm
    /// connections, and how long an idle connection stays pooled without live
    /// sessions before closing down to zero (`NFR-RELIABILITY-043`).
    pub idle_timeout: Duration,
    /// How often active-session warm capacity is checked to top up connections
    /// rotated out by `max_lifetime` or dropped (`NFR-RELIABILITY-043`).
    pub warm_check_interval: Duration,
    /// How long a caller waits for a free connection before failing.
    pub acquire_timeout: Duration,
    /// `statement_timeout`: the longest one statement may run.
    pub statement_timeout: Duration,
    /// `lock_timeout`: the longest a statement waits for a lock.
    pub lock_timeout: Duration,
    /// `idle_in_transaction_session_timeout`: how long a transaction may sit
    /// idle before the server ends its session.
    pub idle_in_transaction_timeout: Duration,
}

impl PoolConfig {
    pub const DEFAULT_WARM_CONNECTIONS: u32 = 10;
    pub const DEFAULT_MAX_CONNECTIONS: u32 = 10;
    pub const DEFAULT_IDLE_TIMEOUT: Duration = Duration::from_secs(30);
    pub const DEFAULT_WARM_CHECK_INTERVAL: Duration = Duration::from_secs(60);

    /// Effective warm target: never exceeds `max_connections`.
    pub(crate) fn effective_warm_connections(&self) -> u32 {
        self.warm_connections.min(self.max_connections)
    }
}

impl Default for PoolConfig {
    fn default() -> Self {
        Self {
            warm_connections: Self::DEFAULT_WARM_CONNECTIONS,
            max_connections: Self::DEFAULT_MAX_CONNECTIONS,
            idle_timeout: Self::DEFAULT_IDLE_TIMEOUT,
            warm_check_interval: Self::DEFAULT_WARM_CHECK_INTERVAL,
            acquire_timeout: Duration::from_secs(5),
            statement_timeout: Duration::from_secs(30),
            lock_timeout: Duration::from_secs(10),
            idle_in_transaction_timeout: Duration::from_mins(1),
        }
    }
}

/// A duration as a PostgreSQL setting value.
fn setting_milliseconds(duration: Duration) -> String {
    format!("{}ms", duration.as_millis())
}

/// Whether a failed connection attempt can succeed a moment later: the
/// server is unreachable or still starting. Bad credentials, an unknown
/// database, a TLS failure, or a malformed URL fail the same way every time.
fn is_transient_connect_error(error: &sqlx::Error) -> bool {
    match error {
        sqlx::Error::Io(_) | sqlx::Error::PoolTimedOut => true,
        // Class 57P: `cannot_connect_now` while the server starts up or
        // recovers, and the shutdown codes of a restart in progress.
        sqlx::Error::Database(error) => error.code().is_some_and(|code| code.starts_with("57P")),
        _ => false,
    }
}

/// Runs the rest of `transaction` under the maintenance statement timeout.
async fn allow_long_statements(
    transaction: &mut sqlx::Transaction<'_, sqlx::Postgres>,
) -> Result<(), sqlx::Error> {
    // `SET LOCAL` takes no parameters; `set_config(..., true)` is the same.
    sqlx::query("SELECT set_config('statement_timeout', $1, true)")
        .bind(setting_milliseconds(MAINTENANCE_STATEMENT_TIMEOUT))
        .execute(&mut **transaction)
        .await
        .map(|_| ())
}

/// Takes [`PostgresRepository::ADMINISTRATORS_LOCK_KEY`] for the rest of
/// `transaction`. Under READ COMMITTED every later statement of the
/// transaction sees what the previous holder committed.
async fn lock_administrators(
    transaction: &mut sqlx::Transaction<'_, sqlx::Postgres>,
) -> Result<(), sqlx::Error> {
    sqlx::query("SELECT pg_advisory_xact_lock($1)")
        .bind(PostgresRepository::ADMINISTRATORS_LOCK_KEY)
        .execute(&mut **transaction)
        .await
        .map(|_| ())
}

/// Whether a live account other than `id` belongs to the built-in `admin`
/// group (`DR-0094`). Run with the administrators lock held.
async fn another_administrator_remains(
    transaction: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    id: UserId,
) -> RepositoryResult<bool> {
    sqlx::query_scalar(
        "SELECT EXISTS ( \
             SELECT 1 FROM users account \
             JOIN user_groups ug ON ug.user_id = account.id \
             WHERE ug.group_name = 'admin' AND account.deleted_at IS NULL AND account.id <> $1 \
         )",
    )
    .bind(id.as_uuid())
    .fetch_one(&mut **transaction)
    .await
    .map_err(RepositoryError::storage("Failed to count administrators"))
}

/// Ensures `group:admin` holds the single workspace admin grant (`DR-0094`).
async fn ensure_admin_group_grant(
    transaction: &mut sqlx::Transaction<'_, sqlx::Postgres>,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "INSERT INTO access_relations (subject_id, object_type, object_id, relation) \
         VALUES ('group:admin', 'system', 'workspace', 'admin') \
         ON CONFLICT (subject_id, object_type, object_id) \
         DO UPDATE SET relation = EXCLUDED.relation",
    )
    .execute(&mut **transaction)
    .await
    .map(|_| ())
}

/// Ends a transaction that holds the administrators lock without writing,
/// releasing the lock before the caller hears of the refusal.
async fn refuse_last_administrator<T>(
    transaction: sqlx::Transaction<'_, sqlx::Postgres>,
) -> RepositoryResult<T> {
    transaction
        .rollback()
        .await
        .map_err(RepositoryError::storage(
            "Failed to roll back a refused change",
        ))?;
    Err(RepositoryError::LastAdministrator)
}

/// The constraint or unique index a unique violation (SQLSTATE 23505) names.
fn violated_unique_constraint(error: &sqlx::Error) -> Option<&str> {
    error
        .as_database_error()
        .filter(|error| error.is_unique_violation())
        .and_then(sqlx::error::DatabaseError::constraint)
}

/// Maps a failed `users` write: a taken username is the caller's to fix, any
/// other failure is the store's.
fn user_write_error(context: &'static str) -> impl FnOnce(sqlx::Error) -> RepositoryError {
    move |error| match violated_unique_constraint(&error) {
        Some(USERNAME_UNIQUE_INDEX) => RepositoryError::UsernameTaken,
        Some(IDENTITY_USER_ISSUER_INDEX) => RepositoryError::IdentityTaken,
        _ => RepositoryError::storage(context)(error),
    }
}

/// Maps a failed `documents` insert under a caller-chosen `id`. Only the
/// primary key means the id is taken; the single-workspace-index constraint
/// and everything else stay storage failures.
fn document_insert_error(
    id: DocumentId,
    context: &'static str,
) -> impl FnOnce(sqlx::Error) -> RepositoryError {
    move |error| {
        if violated_unique_constraint(&error) == Some(DOCUMENTS_PRIMARY_KEY) {
            RepositoryError::DocumentIdTaken(id)
        } else {
            RepositoryError::storage(context)(error)
        }
    }
}

/// A column of a row this adapter's own query selected. A failure means the
/// query and the schema disagree or the stored value does not decode; the
/// source names the column.
fn column<'r, T>(row: &'r PgRow, name: &str) -> RepositoryResult<T>
where
    T: sqlx::Decode<'r, sqlx::Postgres> + sqlx::Type<sqlx::Postgres>,
{
    row.try_get(name)
        .map_err(RepositoryError::corrupt("Failed to decode a stored column"))
}

#[derive(Clone)]
pub struct PostgresRepository {
    pool: PgPool,
    /// Demand-driven warmer and idle drainer (`NFR-RELIABILITY-043`).
    lifecycle: Arc<PoolLifecycle>,
    /// Hot documents, decoded (DR-0050).
    documents: DocumentCache<PgDocumentStore>,
    /// Whether a batch declares a page's document the page it is
    /// ([`PAGES_BY_ID`]), as the cache's loads do.
    pages_by_id: bool,
}

impl PostgresRepository {
    /// Key of the transaction-level advisory lock that serializes the
    /// changes that can take administration away from an account:
    /// `update_user`, `soft_delete_user`, and `delete_group`. Holding it, the
    /// check that another live administrator remains and the write it guards
    /// are one unit. Onboarding (`create_initial_admin`) uses a lock of its
    /// own.
    pub const ADMINISTRATORS_LOCK_KEY: i64 = 0x706C_616E_7273_0001;

    /// `connect_with` under the default [`PoolConfig`].
    pub async fn connect(database_url: &str) -> Result<Self, sqlx::Error> {
        Self::connect_with(database_url, PoolConfig::default()).await
    }

    /// Opens the pool, waiting up to [`CONNECT_RETRY_WINDOW`] for a server
    /// that is unreachable or still starting. Any other failure (a malformed
    /// URL, bad credentials, an unknown database) is returned at once.
    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    pub async fn connect_with(database_url: &str, config: PoolConfig) -> Result<Self, sqlx::Error> {
        // Sent as startup parameters, after any `options` the URL carries, so
        // every connection of the pool has them from its first statement.
        let options = PgConnectOptions::from_str(database_url)?.options([
            (
                "statement_timeout",
                setting_milliseconds(config.statement_timeout),
            ),
            ("lock_timeout", setting_milliseconds(config.lock_timeout)),
            (
                "idle_in_transaction_session_timeout",
                setting_milliseconds(config.idle_in_transaction_timeout),
            ),
        ]);
        let demand_shared = Arc::new(DemandShared::new());
        let release_hook_shared = Arc::clone(&demand_shared);
        // SQLx keeps `min_connections(0)` and `idle_timeout(None)` (retaining
        // its default `max_lifetime` rotation) so `PoolLifecycle` can keep the
        // pool warm while WebSocket sessions are open and drain idle
        // connections to 0 when none remain (`NFR-RELIABILITY-043`).
        let pool_options = PgPoolOptions::new()
            .min_connections(0)
            .max_connections(config.max_connections)
            .acquire_timeout(config.acquire_timeout)
            .idle_timeout(None)
            .after_release(move |_conn, _meta| {
                release_hook_shared.record_release();
                Box::pin(std::future::ready(Ok(true)))
            });
        let maintainer_settings = MaintainerSettings {
            warm_target: config.effective_warm_connections(),
            idle_timeout: config.idle_timeout,
            warm_check_interval: config.warm_check_interval,
            warm_timeout: config.acquire_timeout,
        };
        let started = Instant::now();
        let mut attempt = 1_u32;
        loop {
            match pool_options.clone().connect_with(options.clone()).await {
                Ok(pool) => {
                    let lifecycle = Arc::new(PoolLifecycle::spawn(
                        pool.clone(),
                        demand_shared,
                        maintainer_settings,
                    ));
                    return Ok(Self {
                        documents: DocumentCache::new(
                            PgDocumentStore {
                                pool: pool.clone(),
                                pages_by_id: PAGES_BY_ID,
                            },
                            document_cache::DEFAULT_CAPACITY,
                        ),
                        pool,
                        lifecycle,
                        pages_by_id: PAGES_BY_ID,
                    });
                }
                Err(error)
                    if is_transient_connect_error(&error)
                        && started.elapsed() < CONNECT_RETRY_WINDOW =>
                {
                    tracing::warn!(attempt, %error, "PostgreSQL connection failed; retrying");
                    attempt = attempt.saturating_add(1);
                    tokio::time::sleep(Duration::from_secs(1)).await;
                }
                Err(error) => return Err(error),
            }
        }
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    pub async fn migrate(&self) -> Result<(), sqlx::migrate::MigrateError> {
        MIGRATOR.run(&self.pool).await
    }

    /// The same repository with a document cache of `capacity` documents
    /// (`PLANRS_DOCUMENT_CACHE_CAPACITY`, `NFR-RELIABILITY-008`). Call it
    /// before the repository serves anything: documents the previous cache
    /// holds are not written back.
    #[must_use]
    pub fn with_document_cache_capacity(self, capacity: usize) -> Self {
        Self {
            documents: DocumentCache::new(
                PgDocumentStore {
                    pool: self.pool.clone(),
                    pages_by_id: self.pages_by_id,
                },
                capacity,
            ),
            pool: self.pool,
            lifecycle: self.lifecycle,
            pages_by_id: self.pages_by_id,
        }
    }

    /// The same repository with pages read by id or not, whatever
    /// [`PAGES_BY_ID`] says (DR-0068 6a-3b): its loads and its batch create
    /// and copy declare a page's document the page it is. For the tests of
    /// the switch until package 6a-3c turns it on for everyone. Call it
    /// before the repository serves anything: documents the previous cache
    /// holds are not written back. The cache keeps its capacity.
    #[must_use]
    pub fn with_pages_by_id(self, pages_by_id: bool) -> Self {
        Self {
            documents: DocumentCache::new(
                PgDocumentStore {
                    pool: self.pool.clone(),
                    pages_by_id,
                },
                self.documents.capacity(),
            ),
            pool: self.pool,
            lifecycle: self.lifecycle,
            pages_by_id,
        }
    }

    /// Returns the demand handle that keeps this repository's pool warmed
    /// while live WebSocket sessions are open (`NFR-RELIABILITY-043`).
    #[must_use]
    pub fn pool_demand(&self) -> Arc<dyn PoolDemand> {
        self.lifecycle.demand()
    }

    /// Total connections currently owned by the PostgreSQL pool (idle, checked
    /// out, or opening).
    pub fn pool_size(&self) -> u32 {
        self.pool.size()
    }

    /// Idle connections currently waiting in the PostgreSQL pool.
    pub fn pool_idle(&self) -> usize {
        self.pool.num_idle()
    }

    /// Writes back the snapshot and modification time of every cached
    /// document with unstored updates (`NFR-RELIABILITY-010`,
    /// `NFR-RELIABILITY-011`). Failures are logged, counted, and retried by
    /// the next flush.
    #[tracing::instrument(skip_all)]
    pub async fn flush_documents(&self) -> Flushed {
        self.documents.flush().await
    }

    /// Every `interval` until the runtime stops, lets go of the cached
    /// documents nobody has used for `idle_after`
    /// (`PLANRS_DOCUMENT_IDLE_SECS`, `NFR-RELIABILITY-014`) and flushes the
    /// rest (`PLANRS_DOCUMENT_FLUSH_INTERVAL_SECS`, `NFR-RELIABILITY-010`).
    pub fn spawn_document_write_back(
        &self,
        interval: Duration,
        idle_after: Duration,
    ) -> tokio::task::JoinHandle<()> {
        self.documents.spawn_flush(interval, idle_after)
    }

    /// How many documents the cache holds.
    pub fn cached_documents(&self) -> usize {
        self.documents.len()
    }

    /// Drops the purged documents, the `id` column of `rows`, from the
    /// cache without writing them back (`NFR-RELIABILITY-013`), and returns
    /// how many there were.
    fn discard_purged(&self, rows: &[PgRow]) -> RepositoryResult<u64> {
        let ids = rows
            .iter()
            .map(|row| Ok(DocumentId::from(column::<Uuid>(row, "id")?)))
            .collect::<RepositoryResult<Vec<_>>>()?;
        self.documents.discard(ids.iter().copied());
        Ok(u64::try_from(ids.len()).unwrap_or(u64::MAX))
    }
}
