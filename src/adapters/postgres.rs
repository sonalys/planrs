mod access;
mod batch;
mod copy;
mod documents;
mod listener;
mod plugins;
mod pool;
mod repositories;
mod rows;
mod search_debounce;
#[cfg(test)]
mod tests;
mod themes;
mod users;

use std::{
    collections::{BTreeSet, HashSet},
    future::Future,
    str::FromStr,
    sync::Arc,
    time::{Duration, Instant},
};

use sqlx::{
    PgPool, Row,
    migrate::Migrator,
    postgres::{PgConnectOptions, PgPoolOptions, PgRow},
};
use tracing::Instrument as _;
use uuid::Uuid;

use self::{
    access::AccessCache,
    documents::{BlobSummaryCache, DEFAULT_HISTORY_ARCHIVE_INTERVAL, PgDocumentStore},
    listener::AccessListener,
    pool::{DemandShared, MaintainerSettings, PoolLifecycle},
    search_debounce::SearchChunkDebouncer,
    users::{DirectoryCache, SessionCache},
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
const USERNAME_UNIQUE_INDEX: &str = "users_username_active_unique";
const DOCUMENTS_PRIMARY_KEY: &str = "documents_pkey";
const IDENTITY_USER_ISSUER_INDEX: &str = "user_identities_user_issuer_unique";
const CONNECT_RETRY_WINDOW: Duration = Duration::from_secs(30);
const MAINTENANCE_STATEMENT_TIMEOUT: Duration = Duration::from_mins(15);
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PoolConfig {
    pub warm_connections: u32,
    pub max_connections: u32,
    pub idle_timeout: Duration,
    pub warm_check_interval: Duration,
    pub acquire_timeout: Duration,
    pub statement_timeout: Duration,
    pub lock_timeout: Duration,
    pub idle_in_transaction_timeout: Duration,
}

impl PoolConfig {
    pub const DEFAULT_WARM_CONNECTIONS: u32 = 10;
    pub const DEFAULT_MAX_CONNECTIONS: u32 = 10;
    pub const DEFAULT_IDLE_TIMEOUT: Duration = Duration::from_secs(30);
    pub const DEFAULT_WARM_CHECK_INTERVAL: Duration = Duration::from_secs(60);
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
fn setting_milliseconds(duration: Duration) -> String {
    format!("{}ms", duration.as_millis())
}
fn is_transient_connect_error(error: &sqlx::Error) -> bool {
    match error {
        sqlx::Error::Io(_) | sqlx::Error::PoolTimedOut => true,
        sqlx::Error::Database(error) => error.code().is_some_and(|code| code.starts_with("57P")),
        _ => false,
    }
}
async fn allow_long_statements(
    transaction: &mut sqlx::Transaction<'_, sqlx::Postgres>,
) -> Result<(), sqlx::Error> {
    sqlx::query("SELECT set_config('statement_timeout', $1, true)")
        .bind(setting_milliseconds(MAINTENANCE_STATEMENT_TIMEOUT))
        .execute(&mut **transaction)
        .await
        .map(|_| ())
}
async fn lock_administrators(
    transaction: &mut sqlx::Transaction<'_, sqlx::Postgres>,
) -> Result<(), sqlx::Error> {
    sqlx::query("SELECT pg_advisory_xact_lock($1)")
        .bind(PostgresRepository::ADMINISTRATORS_LOCK_KEY)
        .execute(&mut **transaction)
        .await
        .map(|_| ())
}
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
async fn run_uncancellable<F, T>(future: F, label: &'static str) -> Result<T, sqlx::Error>
where
    F: Future<Output = Result<T, sqlx::Error>> + Send + 'static,
    T: Send + 'static,
{
    tokio::spawn(future.in_current_span())
        .await
        .map_err(|error| sqlx::Error::Protocol(format!("{label} task failed: {error}")))?
}
async fn commit_transaction(
    transaction: sqlx::Transaction<'static, sqlx::Postgres>,
) -> Result<(), sqlx::Error> {
    run_uncancellable(transaction.commit(), "Transaction commit").await
}
async fn rollback_transaction(
    transaction: sqlx::Transaction<'static, sqlx::Postgres>,
) -> Result<(), sqlx::Error> {
    run_uncancellable(transaction.rollback(), "Transaction rollback").await
}
async fn refuse_last_administrator<T>(
    transaction: sqlx::Transaction<'static, sqlx::Postgres>,
) -> RepositoryResult<T> {
    rollback_transaction(transaction)
        .await
        .map_err(RepositoryError::storage(
            "Failed to roll back a refused change",
        ))?;
    Err(RepositoryError::LastAdministrator)
}
fn violated_unique_constraint(error: &sqlx::Error) -> Option<&str> {
    error
        .as_database_error()
        .filter(|error| error.is_unique_violation())
        .and_then(sqlx::error::DatabaseError::constraint)
}
fn user_write_error(context: &'static str) -> impl FnOnce(sqlx::Error) -> RepositoryError {
    move |error| match violated_unique_constraint(&error) {
        Some(USERNAME_UNIQUE_INDEX) => RepositoryError::UsernameTaken,
        Some(IDENTITY_USER_ISSUER_INDEX) => RepositoryError::IdentityTaken,
        _ => RepositoryError::storage(context)(error),
    }
}
fn is_program_limit_exceeded(error: &sqlx::Error) -> bool {
    error
        .as_database_error()
        .and_then(sqlx::error::DatabaseError::code)
        .as_deref()
        == Some("54000")
}
fn document_write_error(context: &'static str) -> impl FnOnce(sqlx::Error) -> RepositoryError {
    move |error| {
        if is_program_limit_exceeded(&error) {
            RepositoryError::InvalidUpdate(
                "A document property or value exceeds the database storage limit".to_string(),
            )
        } else {
            RepositoryError::storage(context)(error)
        }
    }
}
fn document_insert_error(
    id: DocumentId,
    context: &'static str,
) -> impl FnOnce(sqlx::Error) -> RepositoryError {
    move |error| {
        if violated_unique_constraint(&error) == Some(DOCUMENTS_PRIMARY_KEY) {
            RepositoryError::DocumentIdTaken(id)
        } else {
            document_write_error(context)(error)
        }
    }
}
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
    lifecycle: Arc<PoolLifecycle>,
    listener: Arc<AccessListener>,
    documents: DocumentCache<PgDocumentStore>,
    access_cache: Arc<AccessCache>,
    session_cache: Arc<SessionCache>,
    directory_cache: Arc<DirectoryCache>,
    search_debouncer: Arc<SearchChunkDebouncer>,
    blob_summary_cache: Arc<BlobSummaryCache>,
    pages_by_id: bool,
    history_archive_interval: Duration,
}

impl PostgresRepository {
    pub const ADMINISTRATORS_LOCK_KEY: i64 = 0x706C_616E_7273_0001;
    pub async fn connect(database_url: &str) -> Result<Self, sqlx::Error> {
        Self::connect_with(database_url, PoolConfig::default()).await
    }
    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    pub async fn connect_with(database_url: &str, config: PoolConfig) -> Result<Self, sqlx::Error> {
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
            ("pg_trgm.word_similarity_threshold", "0.35".to_string()),
        ]);
        let demand_shared = Arc::new(DemandShared::new());
        let release_hook_shared = Arc::clone(&demand_shared);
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
                    let access_cache = Arc::new(AccessCache::default());
                    let session_cache = Arc::new(SessionCache::default());
                    let directory_cache = Arc::new(DirectoryCache::default());
                    let search_debouncer = Arc::new(SearchChunkDebouncer::default());
                    let blob_summary_cache = Arc::new(BlobSummaryCache::default());
                    let listener = Arc::new(AccessListener::spawn(
                        options,
                        Arc::clone(&access_cache),
                        Arc::clone(&session_cache),
                        Arc::clone(&directory_cache),
                    ));
                    return Ok(Self {
                        documents: DocumentCache::new(
                            PgDocumentStore {
                                pool: pool.clone(),
                                pages_by_id: PAGES_BY_ID,
                                history_archive_interval: DEFAULT_HISTORY_ARCHIVE_INTERVAL,
                                search_debouncer: Arc::clone(&search_debouncer),
                                access_cache: Arc::clone(&access_cache),
                            },
                            document_cache::DEFAULT_CAPACITY,
                        ),
                        pool,
                        lifecycle,
                        listener,
                        access_cache,
                        session_cache,
                        directory_cache,
                        search_debouncer,
                        blob_summary_cache,
                        pages_by_id: PAGES_BY_ID,
                        history_archive_interval: DEFAULT_HISTORY_ARCHIVE_INTERVAL,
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
        MIGRATOR.run(&self.pool).await?;
        self.listener.wake();
        if let Err(error) = self.backfill_document_search_index().await {
            tracing::warn!(%error, "Failed to backfill document search index");
        }
        if let Err(error) = self.backfill_document_triggers().await {
            tracing::warn!(%error, "Failed to backfill document triggers");
        }
        if let Err(error) = self.backfill_folder_owners().await {
            tracing::warn!(%error, "Failed to backfill folder owners");
        }
        Ok(())
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    pub async fn backfill_folder_owners(&self) -> RepositoryResult<u64> {
        let inserted = sqlx::query(
            "WITH ownerless_private AS ( \
                 SELECT DISTINCT r.object_id \
                 FROM access_relations r \
                 WHERE r.object_type = 'folder' \
                   AND r.subject_id = 'inherit' \
                   AND r.relation = 'none' \
                   AND r.object_id <> $1 \
                   AND NOT EXISTS ( \
                       SELECT 1 FROM access_relations existing \
                       WHERE existing.object_type = 'folder' \
                         AND existing.object_id = r.object_id \
                         AND existing.relation = 'owner' \
                   ) \
             ), \
             fallback_owner AS ( \
                 SELECT subject_id FROM ( \
                     SELECT r.subject_id, 0 AS prio, u.created_at \
                     FROM documents d \
                     JOIN access_relations r \
                       ON r.object_type = 'document' \
                      AND r.object_id = d.id::text \
                      AND r.relation = 'owner' \
                     JOIN users u \
                       ON u.id::text = r.subject_id \
                      AND u.deleted_at IS NULL \
                     WHERE d.deleted_at IS NULL \
                       AND d.properties->>'content_type' = 'workspace-index' \
                     UNION ALL \
                     SELECT u.id::text AS subject_id, 1 AS prio, u.created_at \
                     FROM users u \
                     JOIN user_groups g ON g.user_id = u.id \
                     WHERE u.deleted_at IS NULL \
                       AND g.group_name = 'admin' \
                 ) candidates \
                 ORDER BY prio ASC, created_at ASC \
                 LIMIT 1 \
             ) \
             INSERT INTO access_relations (subject_id, object_type, object_id, relation) \
             SELECT fallback_owner.subject_id, 'folder', ownerless_private.object_id, 'owner' \
             FROM ownerless_private, fallback_owner \
             ON CONFLICT (subject_id, object_type, object_id) \
             DO UPDATE SET relation = 'owner'",
        )
        .bind(crate::auth::WORKSPACE_FOLDER)
        .execute(&self.pool)
        .await
        .map_err(RepositoryError::storage(
            "Failed to backfill private folder owners",
        ))?;
        let backfilled = inserted.rows_affected();
        if backfilled > 0 {
            self.access_cache.note_local_access_change();
        }
        Ok(backfilled)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    pub async fn backfill_document_search_index(&self) -> RepositoryResult<u64> {
        use crate::ports::repository::DocumentRepository as _;

        self.search_debouncer.flush_all(&self.pool).await?;

        sqlx::query(
            "UPDATE document_search_index s \
             SET content_indexed = true \
             FROM documents d \
             WHERE d.id = s.document_id \
               AND NOT s.content_indexed \
               AND (d.deleted_at IS NOT NULL OR d.properties->>'content_type' IS DISTINCT FROM 'page')",
        )
        .execute(&self.pool)
        .await
        .map_err(RepositoryError::storage(
            "Failed to mark non-page documents as search indexed",
        ))?;

        let mut indexed = 0u64;
        loop {
            let ids: Vec<Uuid> = sqlx::query_scalar(
                "SELECT d.id \
                 FROM document_search_index s \
                 JOIN documents d ON d.id = s.document_id \
                 WHERE NOT s.content_indexed \
                   AND d.deleted_at IS NULL \
                   AND d.properties->>'content_type' = 'page' \
                 ORDER BY d.id ASC \
                 LIMIT 100",
            )
            .fetch_all(&self.pool)
            .await
            .map_err(RepositoryError::storage(
                "Failed to load documents pending search indexing",
            ))?;
            if ids.is_empty() {
                break;
            }
            let doc_ids: Vec<DocumentId> = ids.iter().copied().map(DocumentId::from).collect();
            let loaded = self.load_documents(&doc_ids).await?;
            let (batch_ids, chunk_doc_ids, chunk_keys, chunk_texts) =
                tokio::task::spawn_blocking(move || {
                    let mut batch_ids = Vec::with_capacity(doc_ids.len());
                    let mut chunk_doc_ids = Vec::new();
                    let mut chunk_keys = Vec::new();
                    let mut chunk_texts = Vec::new();
                    for id in doc_ids {
                        batch_ids.push(id.as_uuid());
                        if let Some(Ok(doc)) = loaded.get(&id) {
                            for (chunk_key, chunk_text) in doc.document().extract_search_chunks() {
                                chunk_doc_ids.push(id.as_uuid());
                                chunk_keys.push(chunk_key);
                                chunk_texts.push(chunk_text);
                            }
                        }
                    }
                    (batch_ids, chunk_doc_ids, chunk_keys, chunk_texts)
                })
                .await
                .map_err(RepositoryError::storage(
                    "Search backfill extraction task failed",
                ))?;
            let mut transaction = self.pool.begin().await.map_err(RepositoryError::storage(
                "Failed to begin document search backfill",
            ))?;
            sqlx::query("DELETE FROM document_search_chunks WHERE document_id = ANY($1::uuid[])")
                .bind(&batch_ids)
                .execute(&mut *transaction)
                .await
                .map_err(RepositoryError::storage(
                    "Failed to clear stale search chunks during backfill",
                ))?;
            if !chunk_doc_ids.is_empty() {
                sqlx::query(
                    "INSERT INTO document_search_chunks (document_id, chunk_key, chunk_text) \
                     SELECT entry.document_id, entry.chunk_key, entry.chunk_text \
                     FROM unnest($1::uuid[], $2::text[], $3::text[]) \
                          AS entry(document_id, chunk_key, chunk_text) \
                     ON CONFLICT (document_id, chunk_key) DO UPDATE SET \
                         chunk_text = EXCLUDED.chunk_text",
                )
                .bind(&chunk_doc_ids)
                .bind(&chunk_keys)
                .bind(&chunk_texts)
                .execute(&mut *transaction)
                .await
                .map_err(RepositoryError::storage(
                    "Failed to persist backfilled document search chunks",
                ))?;
            }
            sqlx::query(
                "UPDATE document_search_index \
                 SET content_indexed = true \
                 WHERE document_id = ANY($1::uuid[])",
            )
            .bind(&batch_ids)
            .execute(&mut *transaction)
            .await
            .map_err(RepositoryError::storage(
                "Failed to mark backfilled document search index",
            ))?;
            commit_transaction(transaction)
                .await
                .map_err(RepositoryError::storage(
                    "Failed to commit document search backfill",
                ))?;
            indexed = indexed.saturating_add(u64::try_from(batch_ids.len()).unwrap_or(0));
        }
        Ok(indexed)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    pub async fn backfill_document_triggers(&self) -> RepositoryResult<u64> {
        use crate::{
            ports::repository::DocumentRepository as _,
            services::planning::{projected_triggers, whole_milliseconds},
        };

        sqlx::query(
            "UPDATE document_trigger_index i \
             SET indexed = true \
             FROM documents d \
             WHERE d.id = i.document_id \
               AND NOT i.indexed \
               AND d.properties->>'content_type' IS DISTINCT FROM 'page'",
        )
        .execute(&self.pool)
        .await
        .map_err(RepositoryError::storage(
            "Failed to mark non-page documents as trigger indexed",
        ))?;

        let mut indexed = 0u64;
        loop {
            let ids: Vec<Uuid> = sqlx::query_scalar(
                "SELECT d.id \
                 FROM document_trigger_index i \
                 JOIN documents d ON d.id = i.document_id \
                 WHERE NOT i.indexed \
                   AND d.properties->>'content_type' = 'page' \
                 ORDER BY d.id ASC \
                 LIMIT 100",
            )
            .fetch_all(&self.pool)
            .await
            .map_err(RepositoryError::storage(
                "Failed to load documents pending trigger backfill",
            ))?;
            if ids.is_empty() {
                break;
            }
            let doc_ids: Vec<DocumentId> = ids.iter().copied().map(DocumentId::from).collect();
            let loaded = self.load_documents(&doc_ids).await?;
            let projections = tokio::task::spawn_blocking(move || {
                let mut out = Vec::with_capacity(doc_ids.len());
                for id in doc_ids {
                    let projection = loaded
                        .get(&id)
                        .and_then(|res| res.as_ref().ok())
                        .map(|doc| {
                            let doc_id_str = id.to_string();
                            projected_triggers(doc.document(), Some(&doc_id_str))
                        });
                    out.push((id, projection));
                }
                out
            })
            .await
            .map_err(RepositoryError::storage(
                "Trigger backfill projection task failed",
            ))?;
            let batch_len = projections.len();
            let now = whole_milliseconds(chrono::Utc::now());
            let mut source_ids: BTreeSet<Uuid> = ids.iter().copied().collect();
            for (_, projection) in &projections {
                if let Some(projection) = projection {
                    source_ids.extend(documents::unresolved_trigger_source_ids(projection));
                }
            }
            let source_id_vec: Vec<Uuid> = source_ids.into_iter().collect();
            let mut transaction = self.pool.begin().await.map_err(RepositoryError::storage(
                "Failed to begin document trigger backfill",
            ))?;
            let live_ids: HashSet<Uuid> = sqlx::query_scalar(
                "SELECT document_id \
                 FROM live_documents \
                 WHERE document_id = ANY($1) \
                 ORDER BY document_id ASC \
                 FOR KEY SHARE",
            )
            .bind(&ids)
            .fetch_all(&mut *transaction)
            .await
            .map_err(RepositoryError::storage(
                "Failed to lock live documents for trigger backfill",
            ))?
            .into_iter()
            .collect();
            let source_props = documents::load_trigger_source_properties_for_share(
                &mut transaction,
                &source_id_vec,
            )
            .await?;
            sqlx::query(
                "SELECT document_id \
                 FROM document_triggers \
                 WHERE document_id = ANY($1) \
                 ORDER BY document_id, owner_kind, owner_id, trigger_kind, slot_key \
                 FOR UPDATE",
            )
            .bind(&ids)
            .fetch_all(&mut *transaction)
            .await
            .map_err(RepositoryError::storage(
                "Failed to lock document triggers for backfill",
            ))?;
            for (id, projection) in &projections {
                if !live_ids.contains(&id.as_uuid()) {
                    continue;
                }
                if let Some(projection) = projection {
                    documents::sync_document_triggers(
                        &mut transaction,
                        *id,
                        projection,
                        &source_props,
                        now,
                        true,
                        false,
                    )
                    .await?;
                } else {
                    documents::mark_triggers_indexed_in_tx(&mut transaction, *id, now).await?;
                }
            }
            commit_transaction(transaction)
                .await
                .map_err(RepositoryError::storage(
                    "Failed to commit document trigger backfill",
                ))?;
            indexed = indexed.saturating_add(u64::try_from(batch_len).unwrap_or(0));
        }
        Ok(indexed)
    }
    #[must_use]
    pub fn with_document_cache_capacity(self, capacity: usize) -> Self {
        Self {
            documents: DocumentCache::new(
                PgDocumentStore {
                    pool: self.pool.clone(),
                    pages_by_id: self.pages_by_id,
                    history_archive_interval: self.history_archive_interval,
                    search_debouncer: Arc::clone(&self.search_debouncer),
                    access_cache: Arc::clone(&self.access_cache),
                },
                capacity,
            ),
            pool: self.pool,
            lifecycle: self.lifecycle,
            listener: self.listener,
            access_cache: self.access_cache,
            session_cache: self.session_cache,
            directory_cache: self.directory_cache,
            search_debouncer: self.search_debouncer,
            blob_summary_cache: self.blob_summary_cache,
            pages_by_id: self.pages_by_id,
            history_archive_interval: self.history_archive_interval,
        }
    }
    #[must_use]
    pub fn with_pages_by_id(self, pages_by_id: bool) -> Self {
        Self {
            documents: DocumentCache::new(
                PgDocumentStore {
                    pool: self.pool.clone(),
                    pages_by_id,
                    history_archive_interval: self.history_archive_interval,
                    search_debouncer: Arc::clone(&self.search_debouncer),
                    access_cache: Arc::clone(&self.access_cache),
                },
                self.documents.capacity(),
            ),
            pool: self.pool,
            lifecycle: self.lifecycle,
            listener: self.listener,
            access_cache: self.access_cache,
            session_cache: self.session_cache,
            directory_cache: self.directory_cache,
            search_debouncer: self.search_debouncer,
            blob_summary_cache: self.blob_summary_cache,
            pages_by_id,
            history_archive_interval: self.history_archive_interval,
        }
    }
    #[must_use]
    pub fn with_history_archive_interval(self, interval: Duration) -> Self {
        Self {
            documents: DocumentCache::new(
                PgDocumentStore {
                    pool: self.pool.clone(),
                    pages_by_id: self.pages_by_id,
                    history_archive_interval: interval,
                    search_debouncer: Arc::clone(&self.search_debouncer),
                    access_cache: Arc::clone(&self.access_cache),
                },
                self.documents.capacity(),
            ),
            pool: self.pool,
            lifecycle: self.lifecycle,
            listener: self.listener,
            access_cache: self.access_cache,
            session_cache: self.session_cache,
            directory_cache: self.directory_cache,
            search_debouncer: self.search_debouncer,
            blob_summary_cache: self.blob_summary_cache,
            pages_by_id: self.pages_by_id,
            history_archive_interval: interval,
        }
    }
    #[must_use]
    pub fn pool_demand(&self) -> Arc<dyn PoolDemand> {
        self.lifecycle.demand()
    }
    pub fn pool_size(&self) -> u32 {
        self.pool.size()
    }
    pub fn pool_idle(&self) -> usize {
        self.pool.num_idle()
    }
    #[tracing::instrument(skip_all)]
    pub async fn flush_documents(&self) -> Flushed {
        let flushed = self.documents.flush().await;
        if let Err(error) = self.search_debouncer.flush_all(&self.pool).await {
            tracing::warn!(%error, "Failed to flush debounced document search chunks");
        }
        flushed
    }
    pub fn spawn_document_write_back(
        &self,
        interval: Duration,
        idle_after: Duration,
    ) -> tokio::task::JoinHandle<()> {
        self.documents.spawn_flush(interval, idle_after)
    }
    pub fn cached_documents(&self) -> usize {
        self.documents.len()
    }
    fn discard_purged(&self, rows: &[PgRow]) -> RepositoryResult<u64> {
        let ids = rows
            .iter()
            .map(|row| Ok(DocumentId::from(column::<Uuid>(row, "id")?)))
            .collect::<RepositoryResult<Vec<_>>>()?;
        self.documents.discard(ids.iter().copied());
        self.search_debouncer.drop_documents(ids.iter().copied());
        self.blob_summary_cache.invalidate_many(ids.iter().copied());
        if !ids.is_empty() {
            self.access_cache.note_local_access_change();
        }
        Ok(u64::try_from(ids.len()).unwrap_or(u64::MAX))
    }
}
