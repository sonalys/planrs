use std::{
    collections::{BTreeMap, HashMap, HashSet},
    str::FromStr,
    time::{Duration, Instant},
};

use chrono::{DateTime, Utc};
use serde_json::Value;
use sqlx::{
    PgPool, Row,
    migrate::Migrator,
    postgres::{PgConnectOptions, PgDatabaseError, PgPoolOptions, PgRow},
    types::Json,
};
use uuid::Uuid;

use super::{
    document_cache::{
        self, Append, Appended, DocumentCache, DocumentStore, Flushed, StoredDocument, WriteBack,
        WroteBack,
    },
    postgres_copy::{BinaryCopy, CopyError},
};
use crate::{
    crdt::{CrdtDocument, PAGES_BY_ID},
    ports::repository::{
        AccessRelation, AccessRepository, AutomationSchedule, ClientOwners, DocumentActivity,
        DocumentBatchEntry, DocumentBatchError, DocumentBatchSource, DocumentBatchWriter,
        DocumentCommand, DocumentId, DocumentMention, DocumentRepository, DocumentSummary,
        DocumentUpdate, DueAutomation, Invitation, InvitationId, InvitationRepository,
        LoadedDocument, NextRun, OnboardingRepository, PlannedDocument, RepositoryError,
        RepositoryResult, RoleDeletion, RoleSummary, ScheduledAutomation, ScheduledRun,
        SessionRepository, SubjectId, UpdateOutcome, User, UserDocumentActivity, UserId,
        UserProfile, UserRepository, UserSummary, clone_properties, learnt_schedule,
        next_scheduled_run, plan_batch_document, reread_schedule, tagged_members,
        whole_milliseconds,
    },
};

/// Members' ids as PostgreSQL binds a `uuid[]`.
fn member_uuids(members: &[UserId]) -> Vec<Uuid> {
    members.iter().map(UserId::as_uuid).collect()
}

/// A scheduled automation as `APPEND_UPDATE` reads it from `$9`, learnt at
/// `now`: its next run and the anchor its intervals count from (DR-0064).
fn scheduled_automation_json(automation: &ScheduledAutomation, now: DateTime<Utc>) -> Value {
    let next = learnt_schedule(&automation.definition, now);
    serde_json::json!({
        "id": automation.id,
        "definition": automation.definition,
        "every_minutes": automation.every_minutes,
        "next_run_at": next.at,
        "schedule_error": next.error,
        "anchor_at": now,
    })
}

/// The interval of `every_minutes`, as stored, in the `u32` of the port.
fn every_minutes_from_row(row: &PgRow) -> RepositoryResult<Option<u32>> {
    column::<Option<i32>>(row, "every_minutes")?
        .map(|minutes| {
            u32::try_from(minutes).map_err(RepositoryError::corrupt(
                "A stored automation interval is negative",
            ))
        })
        .transpose()
}

static MIGRATOR: Migrator = sqlx::migrate!("./migrations");
/// The partial unique index that keeps active usernames distinct
/// (`users_username_active_unique` in `migrations/`).
const USERNAME_UNIQUE_INDEX: &str = "users_username_active_unique";
/// Primary key of `documents`, as PostgreSQL names it.
const DOCUMENTS_PRIMARY_KEY: &str = "documents_pkey";
/// One identity per provider per account (`user_identities` in `migrations/`).
const IDENTITY_USER_ISSUER_INDEX: &str = "user_identities_user_issuer_unique";
/// The columns `user_from_row` reads, as a literal for `concat!`: sqlx only
/// takes literal SQL.
macro_rules! user_columns {
    () => {
        "id, username, password_hash, role, first_name, last_name, avatar_url"
    };
}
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
    pub max_connections: u32,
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
    pub const DEFAULT_MAX_CONNECTIONS: u32 = 10;
}

impl Default for PoolConfig {
    fn default() -> Self {
        Self {
            max_connections: Self::DEFAULT_MAX_CONNECTIONS,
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

/// Whether a live account other than `id` has a role that administers the
/// workspace. Run with the administrators lock held.
async fn another_administrator_remains(
    transaction: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    id: UserId,
) -> RepositoryResult<bool> {
    sqlx::query_scalar(
        "SELECT EXISTS ( \
             SELECT 1 FROM users account \
             JOIN role_levels account_role ON account_role.name = account.role \
             WHERE account_role.is_admin AND account.deleted_at IS NULL AND account.id <> $1 \
         )",
    )
    .bind(id.as_uuid())
    .fetch_one(&mut **transaction)
    .await
    .map_err(RepositoryError::storage("Failed to count administrators"))
}

/// Writes a role's one level tuple on the workspace (DR-0039). Run with the
/// administrators lock held.
async fn write_role_level(
    transaction: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    name: &str,
    is_admin: bool,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "INSERT INTO access_relations (subject_id, object_type, object_id, relation) \
         VALUES ('role:' || $1, 'system', 'workspace', $2) \
         ON CONFLICT (subject_id, object_type, object_id) \
         DO UPDATE SET relation = EXCLUDED.relation",
    )
    .bind(name)
    .bind(if is_admin { "admin" } else { "member" })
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

/// Links `(issuer, subject)` to `user_id` inside `transaction`. An identity
/// row whose account was soft-deleted is taken over; one held by a live
/// account, or a second identity from `issuer` for the account, is refused
/// with [`RepositoryError::IdentityTaken`].
async fn insert_identity(
    transaction: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    user_id: UserId,
    issuer: &str,
    subject: &str,
) -> RepositoryResult<()> {
    const CONTEXT: &str = "Failed to link an identity";
    let linked = sqlx::query(
        "INSERT INTO user_identities (issuer, subject, user_id) VALUES ($1, $2, $3) \
         ON CONFLICT (issuer, subject) DO UPDATE \
             SET user_id = EXCLUDED.user_id, created_at = now() \
             WHERE user_identities.user_id = EXCLUDED.user_id \
                OR EXISTS ( \
                    SELECT 1 FROM users previous \
                    WHERE previous.id = user_identities.user_id \
                      AND previous.deleted_at IS NOT NULL \
                )",
    )
    .bind(issuer)
    .bind(subject)
    .bind(user_id.as_uuid())
    .execute(&mut **transaction)
    .await
    .map_err(user_write_error(CONTEXT))?
    .rows_affected();
    if linked == 0 {
        // The identity belongs to another live account.
        return Err(RepositoryError::IdentityTaken);
    }
    Ok(())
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
pub(super) fn column<'r, T>(row: &'r PgRow, name: &str) -> RepositoryResult<T>
where
    T: sqlx::Decode<'r, sqlx::Postgres> + sqlx::Type<sqlx::Postgres>,
{
    row.try_get(name)
        .map_err(RepositoryError::corrupt("Failed to decode a stored column"))
}

impl From<CopyError> for RepositoryError {
    fn from(error: CopyError) -> Self {
        Self::storage("Failed to encode the batch rows")(error)
    }
}

/// The listing projection an update stores: the CRDT properties (`$5`) with
/// the structural keys of the row's `properties` (`$row`) on top, or the
/// row's properties unchanged when the CRDT properties do not project.
/// Structural keys change only through `update_document_properties`
/// (`FR-DOC-001`).
macro_rules! projected_properties {
    ($row:literal) => {
        concat!(
            "COALESCE($5::jsonb || jsonb_strip_nulls(jsonb_build_object(",
            "'content_type', ",
            $row,
            "->'content_type', 'folder', ",
            $row,
            "->'folder', 'parent', ",
            $row,
            "->'parent')), ",
            $row,
            ")"
        )
    };
}

/// One cached update, in one statement and one commit (DR-0050): the event,
/// the editor's activity, and, only when one of them changes, the row's
/// `state_current`, author, listing projection, and modification time.
///
/// `live` takes the row's `KEY SHARE` lock before anything else, as the
/// event's foreign key would, so a write-back holding `FOR UPDATE` is
/// waited for. It must come before the insert draws the event's id: a
/// write-back reads every event above the stored snapshot once it holds the
/// row, and an id drawn before the lock could commit below a snapshot stored
/// meanwhile and be skipped for good. A plain `INSERT`, which locks only in
/// its foreign-key check after drawing the id, must not append to a
/// document that may be cached. A locking read returns the row as that write-back committed
/// it, so `live.state_current` is never older than the write-back that set
/// it; a condition on the statement's own snapshot of the row could be, and
/// would leave the row current behind this event.
///
/// The clients the change claims (`$7`, `FR-COLLAB-024`) are merged under
/// the ones the row records, read as the row is locked for the update: a
/// client another server process claimed meanwhile stays its first
/// owner's.
///
/// When the change touched the register of the members the document tags,
/// `$8` is every member it tags now (`FR-COLLAB-031`): the members it no
/// longer tags are deleted, and the new ones recorded with the event's
/// time; a member still tagged keeps when it was first. A null `$8` leaves
/// the members as they are.
///
/// When the change touched the document's automations, `$9` is every
/// scheduled automation it holds now, as `[{id, definition,
/// every_minutes, next_run_at, schedule_error, anchor_at}]` (`FR-AUTO-021`,
/// DR-0064):
/// the ones it no longer schedules are deleted; one new or whose definition
/// changed is the actor's and runs when its schedule says, counted from the
/// change; one whose definition is as it was keeps its author, its next run,
/// and its last result. A null `$9` leaves them.
const APPEND_UPDATE: &str = concat!(
    "WITH live AS ( \
         SELECT id, state_current, author_id IS NULL AS unauthored FROM documents \
         WHERE id = $1 AND created_at = $6 AND deleted_at IS NULL \
           AND NOT EXISTS ( \
               SELECT 1 FROM document_updates WHERE document_id = $1 AND id > $4 \
           ) \
         FOR KEY SHARE \
     ), \
     event AS ( \
         INSERT INTO document_updates (document_id, actor_id, update_data) \
         SELECT id, $2, $3 FROM live \
         RETURNING id, created_at \
     ), \
     activity AS ( \
         INSERT INTO user_document_activity \
             (actor_id, document_id, last_event_id, last_activity_at, activity_count) \
         SELECT $2, $1, id, created_at, 1 FROM event \
         ON CONFLICT (actor_id, document_id) DO UPDATE SET \
             last_event_id = GREATEST(user_document_activity.last_event_id, EXCLUDED.last_event_id), \
             last_activity_at = GREATEST(user_document_activity.last_activity_at, EXCLUDED.last_activity_at), \
             activity_count = user_document_activity.activity_count + 1 \
     ), \
     untagged AS ( \
         DELETE FROM document_mentions \
         WHERE document_id = $1 AND $8::uuid[] IS NOT NULL \
           AND user_id <> ALL ($8::uuid[]) AND EXISTS (SELECT 1 FROM event) \
     ), \
     tagged AS ( \
         INSERT INTO document_mentions (document_id, user_id, mentioned_at) \
         SELECT $1, member, event.created_at FROM event, unnest($8::uuid[]) AS member \
         ON CONFLICT (document_id, user_id) DO NOTHING \
     ), \
     unscheduled AS ( \
         DELETE FROM document_automations \
         WHERE document_id = $1 AND $9::jsonb IS NOT NULL AND EXISTS (SELECT 1 FROM event) \
           AND automation_id NOT IN ( \
               SELECT entry->>'id' FROM jsonb_array_elements($9::jsonb) AS entry \
           ) \
     ), \
     scheduled AS ( \
         INSERT INTO document_automations \
             (document_id, automation_id, author_id, definition, every_minutes, next_run_at, \
              schedule_error, anchor_at) \
         SELECT $1, entry->>'id', $2, entry->'definition', \
                (entry->>'every_minutes')::integer, \
                (entry->>'next_run_at')::timestamptz, entry->>'schedule_error', \
                (entry->>'anchor_at')::timestamptz \
         FROM event, jsonb_array_elements($9::jsonb) AS entry \
         ON CONFLICT (document_id, automation_id) DO UPDATE SET \
             author_id = EXCLUDED.author_id, definition = EXCLUDED.definition, \
             every_minutes = EXCLUDED.every_minutes, next_run_at = EXCLUDED.next_run_at, \
             schedule_error = EXCLUDED.schedule_error, anchor_at = EXCLUDED.anchor_at \
         WHERE document_automations.definition IS DISTINCT FROM EXCLUDED.definition \
     ), \
     row_update AS ( \
         UPDATE documents SET state_current = false, \
             author_id = COALESCE(documents.author_id, $2), \
             updated_at = now(), \
             crdt_clients = COALESCE($7::jsonb, '{}'::jsonb) || documents.crdt_clients, \
             properties = ",
    projected_properties!("documents.properties"),
    " FROM live \
         WHERE documents.id = live.id AND EXISTS (SELECT 1 FROM event) \
           AND (live.state_current OR live.unauthored OR $7::jsonb IS NOT NULL \
                OR documents.properties IS DISTINCT FROM ",
    projected_properties!("documents.properties"),
    ") \
     ) \
     SELECT id, created_at FROM event"
);

/// The PostgreSQL side of the document cache.
#[derive(Clone)]
struct PgDocumentStore {
    pool: PgPool,
    /// Whether a load declares a page's document the page it is
    /// ([`PAGES_BY_ID`], DR-0068 6a-3b).
    pages_by_id: bool,
}

#[async_trait::async_trait]
impl DocumentStore for PgDocumentStore {
    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn load(&self, id: DocumentId) -> RepositoryResult<Option<StoredDocument>> {
        const CONTEXT: &str = "Failed to load document";
        // The row and its tail are read from one snapshot. Read apart, a
        // write-back followed by a compaction could delete tail rows between
        // the two reads, and the state would miss those updates.
        let mut transaction = self
            .pool
            .begin_with("BEGIN ISOLATION LEVEL REPEATABLE READ, READ ONLY")
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        let row = sqlx::query(
            "SELECT snapshot, snapshot_event_id, state_current, created_at, crdt_clients, \
                    properties->>'content_type' AS content_type \
             FROM documents WHERE id = $1",
        )
        .bind(id.as_uuid())
        .fetch_optional(&mut *transaction)
        .await
        .map_err(RepositoryError::storage(CONTEXT))?;
        let Some(row) = row else {
            return Ok(None);
        };
        let tail = if column(&row, "state_current")? {
            Vec::new()
        } else {
            load_updates_after(&mut *transaction, id, column(&row, "snapshot_event_id")?).await?
        };
        transaction
            .commit()
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        stored_document(&row, id, tail, self.pages_by_id).map(Some)
    }

    /// `load` for several documents in one read-only snapshot: one query for
    /// the rows and one for the tails of those behind their log
    /// (`NFR-WS-005`). A document whose state does not decode has the error
    /// `load` gives for it; the others are still returned.
    #[tracing::instrument(
        skip_all,
        fields(db.system.name = "postgresql", otel.kind = "client", documents = ids.len())
    )]
    async fn load_many(
        &self,
        ids: &[DocumentId],
    ) -> RepositoryResult<HashMap<DocumentId, RepositoryResult<StoredDocument>>> {
        const CONTEXT: &str = "Failed to load documents";
        if ids.is_empty() {
            return Ok(HashMap::new());
        }
        let uuids: Vec<Uuid> = ids.iter().map(DocumentId::as_uuid).collect();
        // One snapshot for every row and tail, for the reason `load` gives.
        let mut transaction = self
            .pool
            .begin_with("BEGIN ISOLATION LEVEL REPEATABLE READ, READ ONLY")
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        let rows = sqlx::query(
            "SELECT id, snapshot, snapshot_event_id, state_current, created_at, crdt_clients, \
                    properties->>'content_type' AS content_type \
             FROM documents WHERE id = ANY($1)",
        )
        .bind(&uuids)
        .fetch_all(&mut *transaction)
        .await
        .map_err(RepositoryError::storage(CONTEXT))?;
        let mut behind_ids: Vec<Uuid> = Vec::new();
        let mut behind_event_ids: Vec<i64> = Vec::new();
        for row in &rows {
            if !column::<bool>(row, "state_current")? {
                behind_ids.push(column(row, "id")?);
                behind_event_ids.push(column(row, "snapshot_event_id")?);
            }
        }
        let mut tails: HashMap<Uuid, Vec<TailUpdate>> = HashMap::new();
        if !behind_ids.is_empty() {
            let updates = sqlx::query(
                "SELECT event.document_id, event.id, event.created_at, event.update_data \
                 FROM unnest($1::uuid[], $2::bigint[]) AS behind(id, snapshot_event_id) \
                 JOIN document_updates event \
                   ON event.document_id = behind.id AND event.id > behind.snapshot_event_id \
                 ORDER BY event.document_id, event.id",
            )
            .bind(&behind_ids)
            .bind(&behind_event_ids)
            .fetch_all(&mut *transaction)
            .await
            .map_err(RepositoryError::storage("Failed to load document updates"))?;
            for row in &updates {
                tails
                    .entry(column(row, "document_id")?)
                    .or_default()
                    .push(tail_update_from_row(row)?);
            }
        }
        transaction
            .commit()
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        let mut loaded = HashMap::with_capacity(rows.len());
        for row in &rows {
            let id: Uuid = column(row, "id")?;
            let tail = tails.remove(&id).unwrap_or_default();
            let id = DocumentId::from(id);
            loaded.insert(id, stored_document(row, id, tail, self.pages_by_id));
        }
        Ok(loaded)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn append(&self, append: Append<'_>) -> RepositoryResult<Appended> {
        let row = sqlx::query(APPEND_UPDATE)
            .bind(append.id.as_uuid())
            .bind(append.actor_id.as_uuid())
            .bind(append.update)
            .bind(append.after_event_id)
            .bind(append.properties.map(Json))
            .bind(append.created_at)
            // FR-COLLAB-024: who writes under the clients this change is
            // the first to write under; null when it claims none.
            .bind((!append.claims.is_empty()).then(|| {
                Json(client_owners_json(
                    append.claims.iter().map(|(client, owner)| (client, owner)),
                ))
            }))
            // FR-COLLAB-031: who the document tags, when the change touched
            // the register; null leaves the stored members.
            .bind(append.mentions.map(member_uuids))
            // FR-AUTO-021: what the document schedules, when the change
            // touched its automations; null leaves the stored ones.
            .bind(append.automations.map(|automations| {
                let now = whole_milliseconds(Utc::now());
                Json(Value::Array(
                    automations
                        .iter()
                        .map(|automation| scheduled_automation_json(automation, now))
                        .collect(),
                ))
            }))
            .fetch_optional(&self.pool)
            .await
            .map_err(RepositoryError::storage(
                "Failed to persist document update",
            ))?;
        if let Some(row) = row {
            return Ok(Appended::Stored {
                event_id: column(&row, "id")?,
                created_at: column(&row, "created_at")?,
            });
        }
        // Refused: find out why.
        let trashed: Option<bool> = sqlx::query_scalar(
            "SELECT deleted_at IS NOT NULL FROM documents WHERE id = $1 AND created_at = $2",
        )
        .bind(append.id.as_uuid())
        .bind(append.created_at)
        .fetch_optional(&self.pool)
        .await
        .map_err(RepositoryError::storage("Failed to inspect document"))?;
        Ok(match trashed {
            None => Appended::Missing,
            Some(true) => Appended::Trashed,
            Some(false) => Appended::Stale,
        })
    }

    /// Locks the row, then reads and writes in statements of their own.
    /// Every log insert holds the row's `KEY SHARE` lock until it commits,
    /// which `FOR UPDATE` waits for, so the later statements see every event
    /// committed before the lock and none can be added until this commits.
    /// The snapshot stored is the cached state with every event after the
    /// stored snapshot merged in, so it misses none, also one another
    /// process appended that the cache never saw.
    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn write_back(&self, write: WriteBack<'_>) -> RepositoryResult<WroteBack> {
        const CONTEXT: &str = "Failed to write back document state";
        let mut transaction = self
            .pool
            .begin()
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        // Another `created_at` is another document under a reused id.
        let stored_event_id: Option<i64> = sqlx::query_scalar(
            "SELECT snapshot_event_id FROM documents \
             WHERE id = $1 AND created_at = $2 FOR UPDATE",
        )
        .bind(write.id.as_uuid())
        .bind(write.created_at)
        .fetch_optional(&mut *transaction)
        .await
        .map_err(RepositoryError::storage(CONTEXT))?;
        let Some(stored_event_id) = stored_event_id else {
            return Ok(WroteBack::Gone);
        };
        if stored_event_id != write.snapshot_event_id {
            // Someone else wrote a snapshot the cached state may not hold.
            sqlx::query(
                "UPDATE documents SET updated_at = GREATEST(updated_at, COALESCE($2, updated_at)) \
                 WHERE id = $1",
            )
            .bind(write.id.as_uuid())
            .bind(write.newest_update_at)
            .execute(&mut *transaction)
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
            transaction
                .commit()
                .await
                .map_err(RepositoryError::storage(CONTEXT))?;
            return Ok(WroteBack::Moved);
        }
        // Every event after the snapshot; the bytes only of those the cached
        // state lacks.
        let events = sqlx::query(
            "SELECT id, CASE WHEN id = ANY($3) THEN NULL ELSE update_data END AS update_data \
             FROM document_updates WHERE document_id = $1 AND id > $2 ORDER BY id",
        )
        .bind(write.id.as_uuid())
        .bind(stored_event_id)
        .bind(write.tail)
        .fetch_all(&mut *transaction)
        .await
        .map_err(RepositoryError::storage(CONTEXT))?;
        let mut event_id = stored_event_id;
        for event in &events {
            event_id = column(event, "id")?;
            if let Some(update) = column::<Option<Vec<u8>>>(event, "update_data")? {
                write
                    .document
                    .merge_stored_update(&update)
                    .map_err(RepositoryError::corrupt(
                        "Stored document update is invalid",
                    ))?;
            }
        }
        let state = write.document.encode_state();
        sqlx::query(
            "UPDATE documents SET snapshot = $2, snapshot_event_id = $3, state_current = true, \
             updated_at = GREATEST(updated_at, COALESCE($4, updated_at)) \
             WHERE id = $1",
        )
        .bind(write.id.as_uuid())
        .bind(&state)
        .bind(event_id)
        .bind(write.newest_update_at)
        .execute(&mut *transaction)
        .await
        .map_err(RepositoryError::storage(CONTEXT))?;
        transaction
            .commit()
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        Ok(WroteBack::Stored {
            event_id,
            state_bytes: state.len(),
        })
    }
}

#[derive(Clone)]
pub struct PostgresRepository {
    pub(super) pool: PgPool,
    /// Hot documents, decoded (DR-0050).
    documents: DocumentCache<PgDocumentStore>,
    /// Whether a batch declares a page's document the page it is
    /// ([`PAGES_BY_ID`]), as the cache's loads do.
    pages_by_id: bool,
}

impl PostgresRepository {
    /// Key of the transaction-level advisory lock that serializes the
    /// changes that can take administration away from an account:
    /// `update_user`, `soft_delete_user`, and `ensure_role`. Holding it, the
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
        let pool_options = PgPoolOptions::new()
            .max_connections(config.max_connections)
            .acquire_timeout(config.acquire_timeout);
        let started = Instant::now();
        let mut attempt = 1_u32;
        loop {
            match pool_options.clone().connect_with(options.clone()).await {
                Ok(pool) => {
                    return Ok(Self {
                        documents: DocumentCache::new(
                            PgDocumentStore {
                                pool: pool.clone(),
                                pages_by_id: PAGES_BY_ID,
                            },
                            document_cache::DEFAULT_CAPACITY,
                        ),
                        pool,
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
            pages_by_id,
        }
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

#[async_trait::async_trait]
impl UserRepository for PostgresRepository {
    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn ensure_role(&self, name: &str, is_admin: bool) -> RepositoryResult<()> {
        const CONTEXT: &str = "Failed to seed role";
        let mut transaction = self
            .pool
            .begin()
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        // Changing a level changes who administers the workspace, so it must
        // not land between another change's check and its write.
        lock_administrators(&mut transaction)
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        sqlx::query("INSERT INTO roles (name) VALUES ($1) ON CONFLICT DO NOTHING")
            .bind(name)
            .execute(&mut *transaction)
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        write_role_level(&mut transaction, name, is_admin)
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        transaction
            .commit()
            .await
            .map_err(RepositoryError::storage(CONTEXT))
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn list_roles(&self) -> RepositoryResult<Vec<RoleSummary>> {
        let roles =
            sqlx::query("SELECT name, is_admin FROM role_levels ORDER BY is_admin DESC, name ASC")
                .fetch_all(&self.pool)
                .await
                .map_err(RepositoryError::storage("Failed to list roles"))?
                .iter()
                .map(|row| {
                    Ok(RoleSummary {
                        name: column(row, "name")?,
                        is_admin: column(row, "is_admin")?,
                    })
                })
                .collect::<RepositoryResult<Vec<_>>>()?;
        Ok(roles)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn create_user(&self, user: &User) -> RepositoryResult<()> {
        insert_user(&self.pool, user)
            .await
            .map_err(user_write_error("Failed to create user"))
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn get_user_by_username(&self, username: &str) -> RepositoryResult<Option<User>> {
        let user = sqlx::query(concat!(
            "SELECT ",
            user_columns!(),
            " FROM users WHERE username = $1 AND deleted_at IS NULL"
        ))
        .bind(username)
        .fetch_optional(&self.pool)
        .await
        .map_err(RepositoryError::storage("Failed to retrieve user"))?
        .map(|row| user_from_row(&row))
        .transpose()?;
        Ok(user)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn get_user_by_id(&self, id: UserId) -> RepositoryResult<Option<User>> {
        let user = sqlx::query(concat!(
            "SELECT ",
            user_columns!(),
            " FROM users WHERE id = $1 AND deleted_at IS NULL"
        ))
        .bind(id.as_uuid())
        .fetch_optional(&self.pool)
        .await
        .map_err(RepositoryError::storage("Failed to retrieve user"))?
        .map(|row| user_from_row(&row))
        .transpose()?;
        Ok(user)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn list_users(&self) -> RepositoryResult<Vec<UserSummary>> {
        let users = sqlx::query(
            "SELECT id, username, role, first_name, last_name, avatar_url FROM users \
             WHERE deleted_at IS NULL ORDER BY username ASC",
        )
        .fetch_all(&self.pool)
        .await
        .map_err(RepositoryError::storage("Failed to list users"))?
        .into_iter()
        .map(|row| user_summary_from_row(&row))
        .collect::<RepositoryResult<Vec<_>>>()?;
        Ok(users)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn update_user(&self, user: &UserSummary) -> RepositoryResult<()> {
        const CONTEXT: &str = "Failed to update user";
        let mut transaction = self
            .pool
            .begin()
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        lock_administrators(&mut transaction)
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        // Whether the account administers the workspace now, and whether it
        // still will under the new role. An unknown role administers nothing
        // (and the write below fails on its foreign key).
        let row = sqlx::query(
            "SELECT old_role.is_admin AS is_admin, \
                    COALESCE(new_role.is_admin, false) AS stays_admin \
             FROM users account \
             JOIN role_levels old_role ON old_role.name = account.role \
             LEFT JOIN role_levels new_role ON new_role.name = $2 \
             WHERE account.id = $1 AND account.deleted_at IS NULL",
        )
        .bind(user.id.as_uuid())
        .bind(&user.role)
        .fetch_optional(&mut *transaction)
        .await
        .map_err(RepositoryError::storage(CONTEXT))?;
        if let Some(row) = row
            && column::<bool>(&row, "is_admin")?
            && !column::<bool>(&row, "stays_admin")?
            && !another_administrator_remains(&mut transaction, user.id).await?
        {
            return refuse_last_administrator(transaction).await;
        }
        sqlx::query(
            "UPDATE users SET username = $2, role = $3 \
             WHERE id = $1 AND deleted_at IS NULL",
        )
        .bind(user.id.as_uuid())
        .bind(&user.username)
        .bind(&user.role)
        .execute(&mut *transaction)
        .await
        .map_err(user_write_error(CONTEXT))?;
        transaction
            .commit()
            .await
            .map_err(RepositoryError::storage(CONTEXT))
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn soft_delete_user(&self, id: UserId, actor_id: UserId) -> RepositoryResult<bool> {
        const CONTEXT: &str = "Failed to soft-delete user";
        let mut transaction = self
            .pool
            .begin()
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        lock_administrators(&mut transaction)
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        let is_admin: Option<bool> = sqlx::query_scalar(
            "SELECT account_role.is_admin FROM users account \
             JOIN role_levels account_role ON account_role.name = account.role \
             WHERE account.id = $1 AND account.deleted_at IS NULL",
        )
        .bind(id.as_uuid())
        .fetch_optional(&mut *transaction)
        .await
        .map_err(RepositoryError::storage(CONTEXT))?;
        let Some(is_admin) = is_admin else {
            // Unknown or already deleted; dropping the transaction ends it.
            return Ok(false);
        };
        if is_admin && !another_administrator_remains(&mut transaction, id).await? {
            return refuse_last_administrator(transaction).await;
        }
        let deleted = sqlx::query(
            "UPDATE users SET deleted_at = now(), deleted_by = $2 \
             WHERE id = $1 AND deleted_at IS NULL",
        )
        .bind(id.as_uuid())
        .bind(actor_id.as_uuid())
        .execute(&mut *transaction)
        .await
        .map(|result| result.rows_affected() > 0)
        .map_err(RepositoryError::storage(CONTEXT))?;
        transaction
            .commit()
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        Ok(deleted)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn create_role(&self, name: &str, is_admin: bool) -> RepositoryResult<bool> {
        const CONTEXT: &str = "Failed to create a role";
        let mut transaction = self
            .pool
            .begin()
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        lock_administrators(&mut transaction)
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        let created = sqlx::query("INSERT INTO roles (name) VALUES ($1) ON CONFLICT DO NOTHING")
            .bind(name)
            .execute(&mut *transaction)
            .await
            .map_err(RepositoryError::storage(CONTEXT))?
            .rows_affected()
            > 0;
        if !created {
            return Ok(false);
        }
        write_role_level(&mut transaction, name, is_admin)
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        transaction
            .commit()
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        Ok(true)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn set_role_level(&self, name: &str, is_admin: bool) -> RepositoryResult<bool> {
        const CONTEXT: &str = "Failed to change a role's level";
        let mut transaction = self
            .pool
            .begin()
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        lock_administrators(&mut transaction)
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        let administers: Option<bool> =
            sqlx::query_scalar("SELECT is_admin FROM role_levels WHERE name = $1")
                .bind(name)
                .fetch_optional(&mut *transaction)
                .await
                .map_err(RepositoryError::storage(CONTEXT))?;
        let Some(administers) = administers else {
            return Ok(false);
        };
        if administers && !is_admin {
            // Someone outside this role must still administer.
            let remains: bool = sqlx::query_scalar(
                "SELECT EXISTS ( \
                     SELECT 1 FROM users account \
                     JOIN role_levels account_role ON account_role.name = account.role \
                     WHERE account_role.is_admin AND account.deleted_at IS NULL \
                       AND account.role <> $1 \
                 )",
            )
            .bind(name)
            .fetch_one(&mut *transaction)
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
            let held: bool = sqlx::query_scalar(
                "SELECT EXISTS ( \
                     SELECT 1 FROM users WHERE role = $1 AND deleted_at IS NULL \
                 )",
            )
            .bind(name)
            .fetch_one(&mut *transaction)
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
            if held && !remains {
                return refuse_last_administrator(transaction).await;
            }
        }
        write_role_level(&mut transaction, name, is_admin)
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        transaction
            .commit()
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        Ok(true)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn delete_role(&self, name: &str) -> RepositoryResult<RoleDeletion> {
        const CONTEXT: &str = "Failed to delete a role";
        let mut transaction = self
            .pool
            .begin()
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        lock_administrators(&mut transaction)
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        // Locked, so no account or invitation can take the role meanwhile.
        let exists = sqlx::query("SELECT name FROM roles WHERE name = $1 FOR UPDATE")
            .bind(name)
            .fetch_optional(&mut *transaction)
            .await
            .map_err(RepositoryError::storage(CONTEXT))?
            .is_some();
        if !exists {
            return Ok(RoleDeletion::NotFound);
        }
        let in_use: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM users WHERE role = $1 AND deleted_at IS NULL) \
                 OR EXISTS ( \
                     SELECT 1 FROM invitations WHERE role = $1 \
                       AND used_at IS NULL AND revoked_at IS NULL AND expires_at > now() \
                 )",
        )
        .bind(name)
        .fetch_one(&mut *transaction)
        .await
        .map_err(RepositoryError::storage(CONTEXT))?;
        if in_use {
            return Ok(RoleDeletion::InUse);
        }
        for statement in [
            "UPDATE users SET role = 'member' WHERE role = $1",
            "UPDATE invitations SET role = 'member' WHERE role = $1",
            "DELETE FROM access_relations WHERE subject_id = 'role:' || $1",
            "DELETE FROM roles WHERE name = $1",
        ] {
            sqlx::query(statement)
                .bind(name)
                .execute(&mut *transaction)
                .await
                .map_err(RepositoryError::storage(CONTEXT))?;
        }
        transaction
            .commit()
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        Ok(RoleDeletion::Deleted)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn set_user_profile(&self, id: UserId, profile: &UserProfile) -> RepositoryResult<()> {
        sqlx::query(
            "UPDATE users SET first_name = $2, last_name = $3, avatar_url = $4 \
             WHERE id = $1 AND deleted_at IS NULL",
        )
        .bind(id.as_uuid())
        .bind(profile.first_name.as_deref())
        .bind(profile.last_name.as_deref())
        .bind(profile.avatar_url.as_deref())
        .execute(&self.pool)
        .await
        .map(|_| ())
        .map_err(RepositoryError::storage("Failed to update a profile"))
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn get_user_by_identity(
        &self,
        issuer: &str,
        subject: &str,
    ) -> RepositoryResult<Option<User>> {
        sqlx::query(
            "SELECT account.id, account.username, account.password_hash, account.role, \
                    account.first_name, account.last_name, account.avatar_url \
             FROM user_identities identity \
             JOIN users account ON account.id = identity.user_id \
             WHERE identity.issuer = $1 AND identity.subject = $2 \
               AND account.deleted_at IS NULL",
        )
        .bind(issuer)
        .bind(subject)
        .fetch_optional(&self.pool)
        .await
        .map_err(RepositoryError::storage("Failed to find a linked account"))?
        .map(|row| user_from_row(&row))
        .transpose()
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn link_identity(&self, id: UserId, issuer: &str, subject: &str) -> RepositoryResult<()> {
        const CONTEXT: &str = "Failed to link an identity";
        let mut transaction = self
            .pool
            .begin()
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        // Locked, so the account cannot be deleted before the link commits.
        let live =
            sqlx::query("SELECT id FROM users WHERE id = $1 AND deleted_at IS NULL FOR UPDATE")
                .bind(id.as_uuid())
                .fetch_optional(&mut *transaction)
                .await
                .map_err(RepositoryError::storage(CONTEXT))?
                .is_some();
        if !live {
            return Err(RepositoryError::storage::<&str>(CONTEXT)(
                "the account does not exist",
            ));
        }
        insert_identity(&mut transaction, id, issuer, subject).await?;
        transaction
            .commit()
            .await
            .map_err(RepositoryError::storage(CONTEXT))
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn create_user_with_identity(
        &self,
        user: &User,
        issuer: &str,
        subject: &str,
    ) -> RepositoryResult<()> {
        const CONTEXT: &str = "Failed to create a linked account";
        let mut transaction = self
            .pool
            .begin()
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        insert_user(&mut *transaction, user)
            .await
            .map_err(user_write_error(CONTEXT))?;
        insert_identity(&mut transaction, user.id, issuer, subject).await?;
        transaction
            .commit()
            .await
            .map_err(RepositoryError::storage(CONTEXT))
    }
}

/// Inserts an account row with its profile.
async fn insert_user<'e, E>(executor: E, user: &User) -> Result<(), sqlx::Error>
where
    E: sqlx::PgExecutor<'e>,
{
    sqlx::query(
        "INSERT INTO users (id, username, password_hash, role, first_name, last_name, avatar_url) \
         VALUES ($1, $2, $3, $4, $5, $6, $7)",
    )
    .bind(user.id.as_uuid())
    .bind(&user.username)
    .bind(&user.password_hash)
    .bind(&user.role)
    .bind(user.profile.first_name.as_deref())
    .bind(user.profile.last_name.as_deref())
    .bind(user.profile.avatar_url.as_deref())
    .execute(executor)
    .await
    .map(|_| ())
}

#[async_trait::async_trait]
impl AccessRepository for PostgresRepository {
    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn list_object_relations(
        &self,
        object_type: &str,
        object_id: &str,
    ) -> RepositoryResult<Vec<AccessRelation>> {
        let relations = sqlx::query(
            "SELECT subject_id, object_type, object_id, relation \
             FROM access_relations WHERE object_type = $1 AND object_id = $2 \
             ORDER BY subject_id ASC",
        )
        .bind(object_type)
        .bind(object_id)
        .fetch_all(&self.pool)
        .await
        .map_err(RepositoryError::storage("Failed to list access relations"))?
        .into_iter()
        .map(|row| access_relation_from_row(&row))
        .collect::<RepositoryResult<Vec<_>>>()?;
        Ok(relations)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn list_object_relations_for(
        &self,
        object_type: &str,
        object_ids: &[String],
    ) -> RepositoryResult<Vec<AccessRelation>> {
        if object_ids.is_empty() {
            return Ok(Vec::new());
        }
        let relations = sqlx::query(
            "SELECT subject_id, object_type, object_id, relation \
             FROM access_relations WHERE object_type = $1 AND object_id = ANY($2) \
             ORDER BY object_id ASC, subject_id ASC",
        )
        .bind(object_type)
        .bind(object_ids.to_vec())
        .fetch_all(&self.pool)
        .await
        .map_err(RepositoryError::storage("Failed to list access relations"))?
        .into_iter()
        .map(|row| access_relation_from_row(&row))
        .collect::<RepositoryResult<Vec<_>>>()?;
        Ok(relations)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn list_subject_relations(
        &self,
        subject_id: &SubjectId,
    ) -> RepositoryResult<Vec<AccessRelation>> {
        let relations = sqlx::query(
            "SELECT subject_id, object_type, object_id, relation \
             FROM access_relations WHERE subject_id = $1 \
             ORDER BY object_type, object_id",
        )
        .bind(subject_id.as_str())
        .fetch_all(&self.pool)
        .await
        .map_err(RepositoryError::storage("Failed to list access relations"))?
        .into_iter()
        .map(|row| access_relation_from_row(&row))
        .collect::<RepositoryResult<Vec<_>>>()?;
        Ok(relations)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn get_relation(
        &self,
        subject_id: &SubjectId,
        object_type: &str,
        object_id: &str,
    ) -> RepositoryResult<Option<String>> {
        sqlx::query_scalar::<_, String>(
            "SELECT relation FROM access_relations \
             WHERE subject_id = $1 AND object_type = $2 AND object_id = $3",
        )
        .bind(subject_id.as_str())
        .bind(object_type)
        .bind(object_id)
        .fetch_optional(&self.pool)
        .await
        .map_err(RepositoryError::storage("Failed to load access relation"))
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn list_workspace_member_ids(
        &self,
        workspace_folder: &str,
    ) -> RepositoryResult<Vec<UserId>> {
        let rows = sqlx::query(
            "SELECT DISTINCT subject_id FROM access_relations \
             WHERE object_type = 'folder' \
               AND (object_id = $1 OR object_id LIKE $1 || '/%') \
               AND subject_id <> '*' \
               AND subject_id NOT LIKE 'role:%' \
               AND relation IN ('viewer', 'editor') \
             ORDER BY subject_id ASC",
        )
        .bind(workspace_folder)
        .fetch_all(&self.pool)
        .await
        .map_err(RepositoryError::storage("Failed to list workspace members"))?;
        rows.into_iter()
            .map(|row| {
                let value: String = column(&row, "subject_id")?;
                UserId::parse(&value)
                    .map_err(RepositoryError::corrupt("Invalid workspace member id"))
            })
            .collect()
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn set_relation(
        &self,
        subject_id: &SubjectId,
        object_type: &str,
        object_id: &str,
        relation: &str,
    ) -> RepositoryResult<()> {
        sqlx::query(
            "INSERT INTO access_relations (subject_id, object_type, object_id, relation) \
             VALUES ($1, $2, $3, $4) \
             ON CONFLICT (subject_id, object_type, object_id) \
             DO UPDATE SET relation = EXCLUDED.relation",
        )
        .bind(subject_id.as_str())
        .bind(object_type)
        .bind(object_id)
        .bind(relation)
        .execute(&self.pool)
        .await
        .map(|_| ())
        .map_err(RepositoryError::storage("Failed to set access relation"))
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn transfer_owner(
        &self,
        object_type: &str,
        object_id: &str,
        subject_id: &SubjectId,
    ) -> RepositoryResult<()> {
        let mut transaction = self
            .pool
            .begin()
            .await
            .map_err(RepositoryError::storage("Failed to start owner transfer"))?;
        sqlx::query(
            "DELETE FROM access_relations \
             WHERE object_type = $1 AND object_id = $2 AND relation = 'owner'",
        )
        .bind(object_type)
        .bind(object_id)
        .execute(&mut *transaction)
        .await
        .map_err(RepositoryError::storage("Failed to clear previous owner"))?;
        sqlx::query(
            "INSERT INTO access_relations (subject_id, object_type, object_id, relation) \
             VALUES ($1, $2, $3, 'owner') \
             ON CONFLICT (subject_id, object_type, object_id) \
             DO UPDATE SET relation = 'owner'",
        )
        .bind(subject_id.as_str())
        .bind(object_type)
        .bind(object_id)
        .execute(&mut *transaction)
        .await
        .map_err(RepositoryError::storage("Failed to set the new owner"))?;
        transaction
            .commit()
            .await
            .map_err(RepositoryError::storage("Failed to commit owner transfer"))
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn delete_relation(
        &self,
        subject_id: &SubjectId,
        object_type: &str,
        object_id: &str,
    ) -> RepositoryResult<bool> {
        sqlx::query(
            "DELETE FROM access_relations \
             WHERE subject_id = $1 AND object_type = $2 AND object_id = $3",
        )
        .bind(subject_id.as_str())
        .bind(object_type)
        .bind(object_id)
        .execute(&self.pool)
        .await
        .map(|result| result.rows_affected() > 0)
        .map_err(RepositoryError::storage("Failed to delete access relation"))
    }
}

#[async_trait::async_trait]
impl OnboardingRepository for PostgresRepository {
    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn is_onboarding_complete(&self) -> RepositoryResult<bool> {
        // Any account, including a soft-deleted one, means this workspace was
        // already bootstrapped. Setup must not be re-opened anonymously just
        // because every account was deleted out of band.
        sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM users)")
            .fetch_one(&self.pool)
            .await
            .map_err(RepositoryError::storage(
                "Failed to check onboarding status",
            ))
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn create_initial_admin(&self, user: &User) -> RepositoryResult<bool> {
        self.create_first_account(user, None).await
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn create_initial_admin_with_identity(
        &self,
        user: &User,
        issuer: &str,
        subject: &str,
    ) -> RepositoryResult<bool> {
        self.create_first_account(user, Some((issuer, subject)))
            .await
    }
}

impl PostgresRepository {
    /// The first account, and its identity link when it has one, in one
    /// transaction; `false` when the workspace already has an account.
    async fn create_first_account(
        &self,
        user: &User,
        identity: Option<(&str, &str)>,
    ) -> RepositoryResult<bool> {
        let mut transaction = self.pool.begin().await.map_err(RepositoryError::storage(
            "Failed to start onboarding transaction",
        ))?;
        // Serialize concurrent first-visitor requests. Only one may create the
        // administrator, even when they submit at the same time.
        sqlx::query("SELECT pg_advisory_xact_lock(4242424242)")
            .execute(&mut *transaction)
            .await
            .map_err(RepositoryError::storage("Failed to lock onboarding"))?;
        let exists: bool = sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM users)")
            .fetch_one(&mut *transaction)
            .await
            .map_err(RepositoryError::storage(
                "Failed to check onboarding status",
            ))?;
        if exists {
            transaction
                .rollback()
                .await
                .map_err(RepositoryError::storage("Failed to roll back onboarding"))?;
            return Ok(false);
        }
        insert_user(&mut *transaction, user)
            .await
            .map_err(user_write_error("Failed to create onboarding user"))?;
        if let Some((issuer, subject)) = identity {
            insert_identity(&mut transaction, user.id, issuer, subject).await?;
        }
        transaction
            .commit()
            .await
            .map_err(RepositoryError::storage("Failed to commit onboarding"))?;
        Ok(true)
    }
}

#[async_trait::async_trait]
impl InvitationRepository for PostgresRepository {
    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn create_invitation(
        &self,
        id: InvitationId,
        code_hash: &str,
        role: &str,
        username: Option<&str>,
        username_pinned: bool,
        created_by: UserId,
        expires_at: DateTime<Utc>,
    ) -> RepositoryResult<Invitation> {
        let row = sqlx::query(
            "INSERT INTO invitations \
                (id, code_hash, role, username, username_pinned, created_by, expires_at) \
             VALUES ($1, $2, $3, $4, $5, $6, $7) \
             RETURNING id, role, username, username_pinned, created_by, created_at, expires_at, \
                       used_at, used_by, revoked_at, archived_at",
        )
        .bind(id.as_uuid())
        .bind(code_hash)
        .bind(role)
        .bind(username)
        .bind(username_pinned)
        .bind(created_by.as_uuid())
        .bind(expires_at)
        .fetch_one(&self.pool)
        .await
        .map_err(RepositoryError::storage("Failed to create invitation"))?;
        invitation_from_row(&row)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn list_invitations(&self) -> RepositoryResult<Vec<Invitation>> {
        let rows = sqlx::query(
            "SELECT id, role, username, username_pinned, created_by, created_at, expires_at, \
                    used_at, used_by, revoked_at, archived_at \
             FROM invitations WHERE archived_at IS NULL ORDER BY created_at DESC",
        )
        .fetch_all(&self.pool)
        .await
        .map_err(RepositoryError::storage("Failed to list invitations"))?;
        rows.iter().map(invitation_from_row).collect()
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn find_invitation_by_code(
        &self,
        code_hash: &str,
    ) -> RepositoryResult<Option<Invitation>> {
        let row = sqlx::query(
            "SELECT id, role, username, username_pinned, created_by, created_at, expires_at, \
                    used_at, used_by, revoked_at, archived_at \
             FROM invitations WHERE code_hash = $1",
        )
        .bind(code_hash)
        .fetch_optional(&self.pool)
        .await
        .map_err(RepositoryError::storage("Failed to load invitation"))?;
        row.as_ref().map(invitation_from_row).transpose()
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn consume_invitation(
        &self,
        code_hash: &str,
        user_id: UserId,
    ) -> RepositoryResult<Option<Invitation>> {
        let row = sqlx::query(
            "UPDATE invitations SET used_at = now(), used_by = $2 \
             WHERE code_hash = $1 AND used_at IS NULL AND revoked_at IS NULL \
               AND expires_at > now() \
             RETURNING id, role, username, username_pinned, created_by, created_at, expires_at, \
                       used_at, used_by, revoked_at, archived_at",
        )
        .bind(code_hash)
        .bind(user_id.as_uuid())
        .fetch_optional(&self.pool)
        .await
        .map_err(RepositoryError::storage("Failed to consume invitation"))?;
        row.as_ref().map(invitation_from_row).transpose()
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn revoke_invitation(&self, id: InvitationId) -> RepositoryResult<bool> {
        sqlx::query(
            "UPDATE invitations SET revoked_at = now() \
             WHERE id = $1 AND used_at IS NULL AND revoked_at IS NULL \
               AND expires_at > now()",
        )
        .bind(id.as_uuid())
        .execute(&self.pool)
        .await
        .map(|result| result.rows_affected() > 0)
        .map_err(RepositoryError::storage("Failed to revoke invitation"))
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn archive_invitation(&self, id: InvitationId) -> RepositoryResult<bool> {
        sqlx::query(
            "UPDATE invitations SET archived_at = now() \
             WHERE id = $1 AND archived_at IS NULL",
        )
        .bind(id.as_uuid())
        .execute(&self.pool)
        .await
        .map(|result| result.rows_affected() > 0)
        .map_err(RepositoryError::storage("Failed to archive invitation"))
    }
}

fn invitation_from_row(row: &PgRow) -> RepositoryResult<Invitation> {
    Ok(Invitation {
        id: InvitationId::from(column::<Uuid>(row, "id")?),
        role: column(row, "role")?,
        username: column(row, "username")?,
        username_pinned: column(row, "username_pinned")?,
        created_by: user_id_from_row(row, "created_by")?,
        created_at: column(row, "created_at")?,
        expires_at: column(row, "expires_at")?,
        used_at: column(row, "used_at")?,
        used_by: optional_user_id_from_row(row, "used_by")?,
        revoked_at: column(row, "revoked_at")?,
        archived_at: column(row, "archived_at")?,
    })
}

#[async_trait::async_trait]
impl SessionRepository for PostgresRepository {
    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn create_session(
        &self,
        token_hash: &str,
        user_id: UserId,
        password_hash: &str,
    ) -> RepositoryResult<()> {
        sqlx::query(
            "INSERT INTO sessions (token_hash, user_id, password_hash, expires_at) \
             VALUES ($1, $2, $3, now() + interval '30 days')",
        )
        .bind(token_hash)
        .bind(user_id.as_uuid())
        .bind(password_hash)
        .execute(&self.pool)
        .await
        .map(|_| ())
        .map_err(RepositoryError::storage("Failed to create session"))
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn change_password(
        &self,
        user_id: UserId,
        password_hash: &str,
        keep_session: Option<&str>,
    ) -> RepositoryResult<bool> {
        const CONTEXT: &str = "Failed to change password";
        let mut transaction = self
            .pool
            .begin()
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        let changed =
            sqlx::query("UPDATE users SET password_hash = $2 WHERE id = $1 AND deleted_at IS NULL")
                .bind(user_id.as_uuid())
                .bind(password_hash)
                .execute(&mut *transaction)
                .await
                .map_err(RepositoryError::storage(CONTEXT))?
                .rows_affected()
                > 0;
        if !changed {
            transaction
                .rollback()
                .await
                .map_err(RepositoryError::storage(CONTEXT))?;
            return Ok(false);
        }
        if let Some(token_hash) = keep_session {
            sqlx::query(
                "UPDATE sessions SET password_hash = $2 WHERE token_hash = $3 AND user_id = $1",
            )
            .bind(user_id.as_uuid())
            .bind(password_hash)
            .bind(token_hash)
            .execute(&mut *transaction)
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        }
        // The other sessions would be refused anyway; ending them here keeps
        // the table from holding them until the purge.
        sqlx::query("DELETE FROM sessions WHERE user_id = $1 AND token_hash IS DISTINCT FROM $2")
            .bind(user_id.as_uuid())
            .bind(keep_session)
            .execute(&mut *transaction)
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        transaction
            .commit()
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        Ok(true)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn get_session_user(&self, token_hash: &str) -> RepositoryResult<Option<User>> {
        sqlx::query(
            "SELECT account.id, account.username, account.password_hash, account.role, \
                    account.first_name, account.last_name, account.avatar_url \
             FROM sessions session \
             JOIN users account ON account.id = session.user_id \
             WHERE session.token_hash = $1 AND session.expires_at > now() \
               AND account.deleted_at IS NULL \
               AND session.password_hash = account.password_hash",
        )
        .bind(token_hash)
        .fetch_optional(&self.pool)
        .await
        .map_err(RepositoryError::storage("Failed to recover session"))?
        .map(|row| user_from_row(&row))
        .transpose()
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn delete_session(&self, token_hash: &str) -> RepositoryResult<bool> {
        sqlx::query("DELETE FROM sessions WHERE token_hash = $1")
            .bind(token_hash)
            .execute(&self.pool)
            .await
            .map(|result| result.rows_affected() > 0)
            .map_err(RepositoryError::storage("Failed to delete session"))
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn delete_user_sessions(&self, user_id: UserId) -> RepositoryResult<u64> {
        sqlx::query("DELETE FROM sessions WHERE user_id = $1")
            .bind(user_id.as_uuid())
            .execute(&self.pool)
            .await
            .map(|result| result.rows_affected())
            .map_err(RepositoryError::storage(
                "Failed to invalidate user sessions",
            ))
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn purge_expired_sessions(&self) -> RepositoryResult<u64> {
        // A soft-deleted account keeps a session of its current hash until it
        // expires or is revoked; `get_session_user` refuses it meanwhile.
        sqlx::query(
            "DELETE FROM sessions session USING users account \
             WHERE account.id = session.user_id \
               AND (session.expires_at <= now() \
                    OR session.password_hash <> account.password_hash)",
        )
        .execute(&self.pool)
        .await
        .map(|result| result.rows_affected())
        .map_err(RepositoryError::storage("Failed to purge expired sessions"))
    }
}

#[async_trait::async_trait]
impl DocumentRepository for PostgresRepository {
    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn create_document_with_id(
        &self,
        id: DocumentId,
        properties: &Value,
    ) -> RepositoryResult<DocumentSummary> {
        let snapshot = CrdtDocument::new().encode_state();
        let row = sqlx::query(
            "INSERT INTO documents (id, snapshot, state_current, properties) \
             VALUES ($1, $2, true, $3) \
             RETURNING id, created_at, updated_at, deleted_at, deleted_by, properties",
        )
        .bind(id.as_uuid())
        .bind(snapshot)
        .bind(Json(properties))
        .fetch_one(&self.pool)
        .await
        .map_err(document_insert_error(id, "Failed to create document"))?;

        document_summary_from_row(&row)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn clone_document_with_id(
        &self,
        source: DocumentId,
        id: DocumentId,
        properties: &Value,
    ) -> RepositoryResult<Option<DocumentSummary>> {
        let Some(source_summary) = self.get_document_summary(source).await? else {
            return Ok(None);
        };
        let Some(loaded) = self.load_document(source).await? else {
            return Ok(None);
        };
        let state = loaded.state();
        // `created by` stays with the source author instead of the cloning
        // user. The author is read from the row: the source's first event
        // may have been compacted away.
        let author_row = sqlx::query("SELECT author_id FROM documents WHERE id = $1")
            .bind(source.as_uuid())
            .fetch_optional(&self.pool)
            .await
            .map_err(RepositoryError::storage("Failed to load the source author"))?;
        let author = author_row
            .as_ref()
            .map(|row| optional_user_id_from_row(row, "author_id"))
            .transpose()?
            .flatten();

        let merged = clone_properties(&source_summary.properties, properties);

        let mut transaction = self
            .pool
            .begin()
            .await
            .map_err(RepositoryError::storage("Failed to begin document clone"))?;
        let row = sqlx::query(
            "INSERT INTO documents (id, snapshot, snapshot_event_id, state_current, properties, author_id) \
             VALUES ($1, $2, 0, true, $3, $4) \
             RETURNING id, created_at, updated_at, deleted_at, deleted_by, properties",
        )
        .bind(id.as_uuid())
        .bind(state)
        .bind(Json(merged))
        .bind(author.map(|id| id.as_uuid()))
        .fetch_one(&mut *transaction)
        .await
        .map_err(document_insert_error(
            id,
            "Failed to create the cloned document",
        ))?;

        if let Some(author) = author {
            // One synthetic event records the copied state as the source
            // author's work, so `updated by` matches `created by` when the
            // clone is created.
            let event_row = sqlx::query(
                "INSERT INTO document_updates (document_id, actor_id, update_data) \
                 VALUES ($1, $2, $3) RETURNING id, created_at",
            )
            .bind(id.as_uuid())
            .bind(author.as_uuid())
            .bind(state)
            .fetch_one(&mut *transaction)
            .await
            .map_err(RepositoryError::storage(
                "Failed to record the cloned document state",
            ))?;
            let event_id: i64 = column(&event_row, "id")?;
            let created_at: DateTime<Utc> = column(&event_row, "created_at")?;
            sqlx::query("UPDATE documents SET snapshot_event_id = $2 WHERE id = $1")
                .bind(id.as_uuid())
                .bind(event_id)
                .execute(&mut *transaction)
                .await
                .map_err(RepositoryError::storage(
                    "Failed to point the clone at its state event",
                ))?;
            sqlx::query(
                "INSERT INTO user_document_activity \
                     (actor_id, document_id, last_event_id, last_activity_at, activity_count) \
                 VALUES ($1, $2, $3, $4, 1) \
                 ON CONFLICT (actor_id, document_id) DO UPDATE SET \
                     last_event_id = GREATEST(user_document_activity.last_event_id, EXCLUDED.last_event_id), \
                     last_activity_at = GREATEST(user_document_activity.last_activity_at, EXCLUDED.last_activity_at), \
                     activity_count = user_document_activity.activity_count + 1",
            )
            .bind(author.as_uuid())
            .bind(id.as_uuid())
            .bind(event_id)
            .bind(created_at)
            .execute(&mut *transaction)
            .await
            .map_err(RepositoryError::storage("Failed to update the clone author activity"))?;
        }
        // FR-COLLAB-031: a copy tags whom its source tags.
        let mentions = tagged_members(loaded.document());
        if !mentions.is_empty() {
            sqlx::query(
                "INSERT INTO document_mentions (document_id, user_id, mentioned_at) \
                 SELECT $1, member, now() FROM unnest($2::uuid[]) AS member",
            )
            .bind(id.as_uuid())
            .bind(member_uuids(&mentions))
            .execute(&mut *transaction)
            .await
            .map_err(RepositoryError::storage(
                "Failed to record whom the cloned document tags",
            ))?;
        }
        // FR-AUTO-021: a copy schedules what its source schedules, each
        // still its author's, as the copy keeps the source's grants; each
        // runs when its schedule says, counted from now (DR-0064).
        let scheduled = sqlx::query(
            "SELECT automation_id, author_id, definition, every_minutes \
             FROM document_automations WHERE document_id = $1",
        )
        .bind(source.as_uuid())
        .fetch_all(&mut *transaction)
        .await
        .map_err(RepositoryError::storage(
            "Failed to read what the cloned document schedules",
        ))?;
        let now = whole_milliseconds(Utc::now());
        for row in &scheduled {
            let definition = column::<Json<Value>>(row, "definition")?.0;
            let next = learnt_schedule(&definition, now);
            sqlx::query(
                "INSERT INTO document_automations \
                     (document_id, automation_id, author_id, definition, every_minutes, \
                      next_run_at, schedule_error, anchor_at) \
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
            )
            .bind(id.as_uuid())
            .bind(column::<String>(row, "automation_id")?)
            .bind(column::<Uuid>(row, "author_id")?)
            .bind(Json(&definition))
            .bind(column::<Option<i32>>(row, "every_minutes")?)
            .bind(next.at)
            .bind(next.error)
            .bind(now)
            .execute(&mut *transaction)
            .await
            .map_err(RepositoryError::storage(
                "Failed to record what the cloned document schedules",
            ))?;
        }

        transaction
            .commit()
            .await
            .map_err(RepositoryError::storage(
                "Failed to commit the document clone",
            ))?;
        document_summary_from_row(&row).map(Some)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn list_documents(
        &self,
        before: Option<DocumentId>,
        limit: i64,
        properties: &BTreeMap<String, String>,
        trashed: bool,
    ) -> RepositoryResult<Vec<DocumentSummary>> {
        let filter = if properties.is_empty() {
            None
        } else {
            Some(Json(Value::Object(
                properties
                    .iter()
                    .map(|(key, value)| (key.clone(), Value::String(value.clone())))
                    .collect(),
            )))
        };
        let rows = sqlx::query(
            "SELECT id, created_at, updated_at, deleted_at, deleted_by, properties FROM documents \
             WHERE ($1::uuid IS NULL OR id < $1) \
               AND ($2::jsonb IS NULL OR properties @> $2::jsonb) \
               AND (($4::boolean AND deleted_at IS NOT NULL) \
                    OR (NOT $4::boolean AND deleted_at IS NULL)) \
             ORDER BY id DESC LIMIT $3",
        )
        .bind(before.map(|id| id.as_uuid()))
        .bind(filter)
        .bind(limit)
        .bind(trashed)
        .fetch_all(&self.pool)
        .await
        .map_err(RepositoryError::storage("Failed to list documents"))?;

        Ok(rows
            .into_iter()
            .map(|row| document_summary_from_row(&row))
            .collect::<RepositoryResult<Vec<_>>>()?)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn load_document(&self, id: DocumentId) -> RepositoryResult<Option<LoadedDocument>> {
        self.documents.load(id).await
    }

    #[tracing::instrument(
        skip_all,
        fields(db.system.name = "postgresql", otel.kind = "client", documents = ids.len())
    )]
    async fn load_documents(
        &self,
        ids: &[DocumentId],
    ) -> RepositoryResult<HashMap<DocumentId, RepositoryResult<LoadedDocument>>> {
        self.documents.load_many(ids).await
    }

    async fn load_documents_since(
        &self,
        ids: &[DocumentId],
        known: &HashMap<DocumentId, Vec<u8>>,
    ) -> RepositoryResult<HashMap<DocumentId, RepositoryResult<LoadedDocument>>> {
        // A state vector that does not decode is answered the whole state.
        let known = known
            .iter()
            .filter_map(|(id, bytes)| Some((*id, crate::crdt::decode_state_vector(bytes)?)))
            .collect();
        self.documents.load_many_since(ids, &known).await
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn get_document_summary(
        &self,
        id: DocumentId,
    ) -> RepositoryResult<Option<DocumentSummary>> {
        let row = sqlx::query(
            "SELECT id, created_at, updated_at, deleted_at, deleted_by, properties \
             FROM documents WHERE id = $1",
        )
        .bind(id.as_uuid())
        .fetch_optional(&self.pool)
        .await
        .map_err(RepositoryError::storage("Failed to load document summary"))?;
        row.map(|row| document_summary_from_row(&row)).transpose()
    }

    #[tracing::instrument(
        skip_all,
        fields(db.system.name = "postgresql", otel.kind = "client", documents = ids.len())
    )]
    async fn get_document_summaries(
        &self,
        ids: &[DocumentId],
    ) -> RepositoryResult<Vec<DocumentSummary>> {
        if ids.is_empty() {
            return Ok(Vec::new());
        }
        let uuids: Vec<Uuid> = ids.iter().map(DocumentId::as_uuid).collect();
        let rows = sqlx::query(
            "SELECT id, created_at, updated_at, deleted_at, deleted_by, properties \
             FROM documents WHERE id = ANY($1)",
        )
        .bind(&uuids)
        .fetch_all(&self.pool)
        .await
        .map_err(RepositoryError::storage(
            "Failed to load document summaries",
        ))?;
        rows.iter().map(document_summary_from_row).collect()
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn append_update(
        &self,
        id: DocumentId,
        actor_id: UserId,
        update: &[u8],
    ) -> RepositoryResult<Option<UpdateOutcome>> {
        self.documents.append_update(id, actor_id, update).await
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn apply_command(
        &self,
        id: DocumentId,
        actor_id: UserId,
        command: DocumentCommand,
    ) -> RepositoryResult<Option<UpdateOutcome>> {
        self.documents.apply_command(id, actor_id, &command).await
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn list_updates(
        &self,
        id: DocumentId,
        before: Option<i64>,
        limit: i64,
    ) -> RepositoryResult<Option<Vec<DocumentUpdate>>> {
        let exists: bool =
            sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM documents WHERE id = $1)")
                .bind(id.as_uuid())
                .fetch_one(&self.pool)
                .await
                .map_err(RepositoryError::storage("Failed to check document"))?;
        if !exists {
            return Ok(None);
        }
        let rows = sqlx::query(
            "SELECT id, actor_id, created_at, update_data FROM document_updates \
             WHERE document_id = $1 AND ($2::bigint IS NULL OR id < $2) \
             ORDER BY id DESC LIMIT $3",
        )
        .bind(id.as_uuid())
        .bind(before)
        .bind(limit)
        .fetch_all(&self.pool)
        .await
        .map_err(RepositoryError::storage("Failed to list document updates"))?;

        Ok(Some(
            rows.into_iter()
                .map(|row| -> RepositoryResult<DocumentUpdate> {
                    Ok(DocumentUpdate {
                        id: column(&row, "id")?,
                        actor_id: user_id_from_row(&row, "actor_id")?,
                        created_at: column(&row, "created_at")?,
                        update: column(&row, "update_data")?,
                        section_changes: Vec::new(),
                    })
                })
                .collect::<RepositoryResult<Vec<_>>>()?,
        ))
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn get_document_activity(
        &self,
        id: DocumentId,
    ) -> RepositoryResult<Option<DocumentActivity>> {
        // The author lives on the row, set when the first event is stored:
        // compaction deletes the oldest events, so the log cannot say who
        // wrote first. It always keeps the newest event, which names the last
        // editor.
        let row = sqlx::query(
            "SELECT document.author_id, \
                    CASE WHEN document.author_id IS NOT NULL \
                         THEN document.created_at END AS author_at, \
                    last_event.actor_id AS last_editor_id, \
                    last_event.created_at AS last_editor_at \
             FROM documents document \
             LEFT JOIN LATERAL ( \
                 SELECT actor_id, created_at FROM document_updates \
                 WHERE document_id = document.id ORDER BY id DESC LIMIT 1 \
             ) AS last_event ON true \
             WHERE document.id = $1",
        )
        .bind(id.as_uuid())
        .fetch_optional(&self.pool)
        .await
        .map_err(RepositoryError::storage("Failed to load document activity"))?;
        let Some(row) = row else {
            return Ok(None);
        };
        Ok(Some(DocumentActivity {
            author_id: optional_user_id_from_row(&row, "author_id")?,
            author_at: column(&row, "author_at")?,
            last_editor_id: optional_user_id_from_row(&row, "last_editor_id")?,
            last_editor_at: column(&row, "last_editor_at")?,
        }))
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn list_user_activity(
        &self,
        actor_id: UserId,
        before: Option<i64>,
        limit: i64,
    ) -> RepositoryResult<Vec<UserDocumentActivity>> {
        // One row per (member, document) is maintained by `append_update`, so
        // the profile only scans summary rows. The cursor is the document's
        // `last_event_id`; applying it here (not to individual updates) keeps
        // pages stable. Filtering to workspace pages happens before the limit,
        // so table rows and checklist items can neither consume a page nor
        // hide later pages.
        let rows = sqlx::query(
            "SELECT ua.last_event_id, ua.last_activity_at, ua.activity_count, \
                    d.id, d.created_at, d.updated_at, d.deleted_at, d.deleted_by, \
                    d.properties \
             FROM user_document_activity ua \
             JOIN documents d ON d.id = ua.document_id \
                 AND d.deleted_at IS NULL \
                 AND d.properties->>'content_type' = 'page' \
                 AND d.properties ? 'folder' \
             WHERE ua.actor_id = $1 \
               AND ua.last_event_id < COALESCE($2::bigint, 9223372036854775807) \
             ORDER BY ua.last_event_id DESC \
             LIMIT $3",
        )
        .bind(actor_id.as_uuid())
        .bind(before)
        .bind(limit)
        .fetch_all(&self.pool)
        .await
        .map_err(RepositoryError::storage("Failed to list member activity"))?;

        Ok(rows
            .into_iter()
            .map(|row| -> RepositoryResult<UserDocumentActivity> {
                Ok(UserDocumentActivity {
                    document: document_summary_from_row(&row)?,
                    last_activity_at: column(&row, "last_activity_at")?,
                    activity_count: column(&row, "activity_count")?,
                    last_event_id: column(&row, "last_event_id")?,
                })
            })
            .collect::<RepositoryResult<Vec<_>>>()?)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn list_documents_created_by(
        &self,
        actor_id: UserId,
        before: Option<(DateTime<Utc>, DocumentId)>,
        limit: i64,
    ) -> RepositoryResult<Vec<DocumentSummary>> {
        let (before_created_at, before_id) = match before {
            Some((created_at, id)) => (Some(created_at), Some(id.as_uuid())),
            None => (None, None),
        };
        let rows = sqlx::query(
            "SELECT id, created_at, updated_at, deleted_at, deleted_by, properties \
             FROM documents \
             WHERE author_id = $1 \
               AND ($2::timestamptz IS NULL \
                    OR (created_at, id) < ($2::timestamptz, $3::uuid)) \
               AND deleted_at IS NULL \
               AND properties->>'content_type' = 'page' \
               AND properties ? 'folder' \
             ORDER BY created_at DESC, id DESC LIMIT $4",
        )
        .bind(actor_id.as_uuid())
        .bind(before_created_at)
        .bind(before_id)
        .bind(limit)
        .fetch_all(&self.pool)
        .await
        .map_err(RepositoryError::storage(
            "Failed to list documents created by member",
        ))?;

        Ok(rows
            .into_iter()
            .map(|row| document_summary_from_row(&row))
            .collect::<RepositoryResult<Vec<_>>>()?)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn list_documents_mentioning(
        &self,
        member: UserId,
        before: Option<(DateTime<Utc>, DocumentId)>,
        limit: i64,
    ) -> RepositoryResult<Vec<DocumentMention>> {
        let (before_mentioned_at, before_id) = match before {
            Some((mentioned_at, id)) => (Some(mentioned_at), Some(id.as_uuid())),
            None => (None, None),
        };
        let rows = sqlx::query(
            "SELECT document.id, document.created_at, document.updated_at, document.deleted_at, \
                    document.deleted_by, document.properties, mention.mentioned_at \
             FROM document_mentions mention \
             JOIN documents document ON document.id = mention.document_id \
             WHERE mention.user_id = $1 \
               AND ($2::timestamptz IS NULL \
                    OR (mention.mentioned_at, mention.document_id) < ($2::timestamptz, $3::uuid)) \
               AND document.deleted_at IS NULL \
             ORDER BY mention.mentioned_at DESC, mention.document_id DESC LIMIT $4",
        )
        .bind(member.as_uuid())
        .bind(before_mentioned_at)
        .bind(before_id)
        .bind(limit)
        .fetch_all(&self.pool)
        .await
        .map_err(RepositoryError::storage(
            "Failed to list documents that tag a member",
        ))?;

        rows.iter()
            .map(|row| {
                Ok(DocumentMention {
                    document: document_summary_from_row(row)?,
                    mentioned_at: column(row, "mentioned_at")?,
                })
            })
            .collect()
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn update_document_properties(
        &self,
        id: DocumentId,
        properties: &Value,
    ) -> RepositoryResult<Option<DocumentSummary>> {
        let row = sqlx::query(
            "UPDATE documents SET properties = properties || $2::jsonb, updated_at = now() \
             WHERE id = $1 \
             RETURNING id, created_at, updated_at, deleted_at, deleted_by, properties",
        )
        .bind(id.as_uuid())
        .bind(Json(properties))
        .fetch_optional(&self.pool)
        .await
        .map_err(RepositoryError::storage(
            "Failed to update document properties",
        ))?;
        // DR-0068 6a-3b: a cached copy was declared from the content type
        // it was loaded with; one that changed makes the next use load the
        // document again and declare it from its row as it is now.
        if properties.get("content_type").is_some() {
            self.documents.discard([id]);
        }

        row.map(|row| document_summary_from_row(&row)).transpose()
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn delete_document(&self, id: DocumentId, actor_id: UserId) -> RepositoryResult<bool> {
        let mut transaction = self.pool.begin().await.map_err(RepositoryError::storage(
            "Failed to start document deletion",
        ))?;
        let exists = sqlx::query_scalar::<_, Uuid>(
            "SELECT id FROM documents WHERE id = $1 AND deleted_at IS NULL FOR UPDATE",
        )
        .bind(id.as_uuid())
        .fetch_optional(&mut *transaction)
        .await
        .map_err(RepositoryError::storage("Failed to lock document"))?;
        if exists.is_none() {
            return Ok(false);
        }
        // Child rows and checklist pages inherit the page's access. Trash the
        // whole subtree in one statement so every row shares the same
        // `deleted_at`; restore uses that timestamp to revive exactly the
        // documents that were trashed together. Descendants already in the
        // trash keep their own deletion time.
        sqlx::query(
            "WITH RECURSIVE subtree AS ( \
                 SELECT id FROM documents WHERE id = $1 \
                 UNION \
                 SELECT child.id FROM documents child \
                 JOIN subtree parent ON child.properties->>'parent' = parent.id::text \
             ) \
             UPDATE documents SET deleted_at = now(), deleted_by = $2, updated_at = now() \
             WHERE id IN (SELECT id FROM subtree) AND deleted_at IS NULL",
        )
        .bind(id.as_uuid())
        .bind(actor_id.as_uuid())
        .execute(&mut *transaction)
        .await
        .map_err(RepositoryError::storage(
            "Failed to move document subtree to trash",
        ))?;
        transaction
            .commit()
            .await
            .map_err(RepositoryError::storage(
                "Failed to commit document deletion",
            ))?;
        Ok(true)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn restore_document(&self, id: DocumentId) -> RepositoryResult<Option<DocumentSummary>> {
        let mut transaction = self
            .pool
            .begin()
            .await
            .map_err(RepositoryError::storage("Failed to start document restore"))?;
        let deleted_at = sqlx::query_scalar::<_, DateTime<Utc>>(
            "SELECT deleted_at FROM documents WHERE id = $1 AND deleted_at IS NOT NULL FOR UPDATE",
        )
        .bind(id.as_uuid())
        .fetch_optional(&mut *transaction)
        .await
        .map_err(RepositoryError::storage("Failed to lock document"))?;
        let Some(deleted_at) = deleted_at else {
            return Ok(None);
        };
        // Only descendants that were trashed in the same cascade carry this
        // exact timestamp. Items trashed separately stay in the trash.
        sqlx::query(
            "WITH RECURSIVE subtree AS ( \
                 SELECT id FROM documents WHERE id = $1 \
                 UNION \
                 SELECT child.id FROM documents child \
                 JOIN subtree parent ON child.properties->>'parent' = parent.id::text \
             ) \
             UPDATE documents SET deleted_at = NULL, deleted_by = NULL, updated_at = now() \
             WHERE id IN (SELECT id FROM subtree) AND deleted_at = $2",
        )
        .bind(id.as_uuid())
        .bind(deleted_at)
        .execute(&mut *transaction)
        .await
        .map_err(RepositoryError::storage(
            "Failed to restore document subtree",
        ))?;
        let row = sqlx::query(
            "SELECT id, created_at, updated_at, deleted_at, deleted_by, properties \
             FROM documents WHERE id = $1",
        )
        .bind(id.as_uuid())
        .fetch_optional(&mut *transaction)
        .await
        .map_err(RepositoryError::storage("Failed to load restored document"))?;
        transaction
            .commit()
            .await
            .map_err(RepositoryError::storage(
                "Failed to commit document restore",
            ))?;
        row.map(|row| document_summary_from_row(&row)).transpose()
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn list_descendant_ids(&self, id: DocumentId) -> RepositoryResult<Vec<DocumentId>> {
        let rows = sqlx::query(
            "WITH RECURSIVE subtree AS ( \
                 SELECT id FROM documents WHERE properties->>'parent' = $1 \
                 UNION \
                 SELECT child.id FROM documents child \
                 JOIN subtree parent ON child.properties->>'parent' = parent.id::text \
             ) \
             SELECT id FROM subtree",
        )
        .bind(id.to_string())
        .fetch_all(&self.pool)
        .await
        .map_err(RepositoryError::storage(
            "Failed to list document descendants",
        ))?;
        rows.iter()
            .map(|row| Ok(DocumentId::from(column::<Uuid>(row, "id")?)))
            .collect()
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn compact_document_updates(
        &self,
        before: DateTime<Utc>,
        keep_per_document: i64,
    ) -> RepositoryResult<u64> {
        // Yrs garbage-collects deleted CRDT blocks when a transaction commits
        // (`skip_gc` is false by default), so `documents.snapshot` is already
        // compacted. This only bounds the app-level update log used for recent
        // history and diagnostics.
        let mut transaction = self.pool.begin().await.map_err(RepositoryError::storage(
            "Failed to start update compaction",
        ))?;
        allow_long_statements(&mut transaction)
            .await
            .map_err(RepositoryError::storage(
                "Failed to start update compaction",
            ))?;
        let result = sqlx::query(
            "WITH compactable AS ( \
                 SELECT u.id, row_number() OVER ( \
                     PARTITION BY u.document_id ORDER BY u.id DESC \
                 ) AS rn \
                 FROM document_updates u \
                 JOIN documents d ON d.id = u.document_id \
                 WHERE u.created_at < $1 \
                   AND d.state_current \
                   AND u.id <= d.snapshot_event_id \
             ) \
             DELETE FROM document_updates \
             WHERE id IN (SELECT id FROM compactable WHERE rn > $2)",
        )
        .bind(before)
        .bind(keep_per_document.max(0))
        .execute(&mut *transaction)
        .await
        .map_err(RepositoryError::storage(
            "Failed to compact document updates",
        ))?;
        transaction
            .commit()
            .await
            .map_err(RepositoryError::storage(
                "Failed to commit update compaction",
            ))?;
        Ok(result.rows_affected())
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn purge_trashed_before(&self, before: DateTime<Utc>) -> RepositoryResult<u64> {
        // Purge every expired trashed document with the descendants that are
        // in the trash themselves, and remove the access relations that point
        // at those documents in the same statement. Relations live in a
        // separate table keyed by text, so there is no foreign key to cascade
        // this for us. A live descendant (restored on its own, or moved under
        // a trashed parent) stays, and so does everything the walk would only
        // reach through it.
        let mut transaction = self
            .pool
            .begin()
            .await
            .map_err(RepositoryError::storage("Failed to start trash purge"))?;
        allow_long_statements(&mut transaction)
            .await
            .map_err(RepositoryError::storage("Failed to start trash purge"))?;
        let purged = sqlx::query(
            "WITH RECURSIVE roots AS ( \
                     SELECT id FROM documents \
                     WHERE deleted_at IS NOT NULL AND deleted_at < $1 \
                 ), \
                 subtree AS ( \
                     SELECT id FROM roots \
                     UNION \
                     SELECT child.id FROM documents child \
                     JOIN subtree parent ON child.properties->>'parent' = parent.id::text \
                     WHERE child.deleted_at IS NOT NULL \
                 ), \
                 removed_relations AS ( \
                     DELETE FROM access_relations relation \
                     USING subtree \
                     WHERE relation.object_type = 'document' \
                       AND relation.object_id = subtree.id::text \
                     RETURNING 1 \
                 ) \
                 DELETE FROM documents document \
                 USING subtree \
                 WHERE document.id = subtree.id \
                 RETURNING document.id",
        )
        .bind(before)
        .fetch_all(&mut *transaction)
        .await
        .map_err(RepositoryError::storage("Failed to purge trash"))?;
        transaction
            .commit()
            .await
            .map_err(RepositoryError::storage("Failed to commit trash purge"))?;
        self.discard_purged(&purged)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn blob_paths(&self) -> RepositoryResult<HashSet<String>> {
        // Containment is served by the properties GIN index.
        let rows = sqlx::query(
            "SELECT properties->>'path' AS path FROM documents \
             WHERE properties @> $1::jsonb AND properties->>'path' IS NOT NULL",
        )
        .bind(Json(
            serde_json::json!({ "content_type": crate::auth::BLOB_CONTENT_TYPE }),
        ))
        .fetch_all(&self.pool)
        .await
        .map_err(RepositoryError::storage("Failed to list blob paths"))?;
        rows.iter()
            .map(|row| column::<String>(row, "path"))
            .collect()
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn add_blob_referrer(
        &self,
        blob: DocumentId,
        referrer: DocumentId,
        limit: usize,
    ) -> RepositoryResult<bool> {
        // One statement: a concurrent request for the same blob waits for the
        // row and then re-checks the conditions, so a referrer is never added
        // twice and the limit holds.
        let result = sqlx::query(
            "UPDATE documents \
             SET properties = jsonb_set( \
                 properties, '{referrers}', \
                 COALESCE(properties->'referrers', '[]'::jsonb) || to_jsonb($2::text)) \
             WHERE id = $1 \
               AND properties @> $3::jsonb \
               AND jsonb_typeof(COALESCE(properties->'referrers', '[]'::jsonb)) = 'array' \
               AND NOT COALESCE(properties->'referrers', '[]'::jsonb) ? $2::text \
               AND jsonb_array_length(COALESCE(properties->'referrers', '[]'::jsonb)) < $4",
        )
        .bind(blob.as_uuid())
        .bind(referrer.to_string())
        .bind(Json(
            serde_json::json!({ "content_type": crate::auth::BLOB_CONTENT_TYPE }),
        ))
        .bind(i64::try_from(limit).unwrap_or(i64::MAX))
        .execute(&self.pool)
        .await
        .map_err(RepositoryError::storage("Failed to add a blob referrer"))?;
        Ok(result.rows_affected() > 0)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn fill_pending_blob(&self, id: DocumentId, stored: &Value) -> RepositoryResult<bool> {
        // One statement: of two uploads into the same pending document, the
        // second finds it stored and changes nothing.
        let result = sqlx::query(
            "UPDATE documents SET properties = properties || $2::jsonb, updated_at = now() \
             WHERE id = $1 AND properties @> $3::jsonb",
        )
        .bind(id.as_uuid())
        .bind(Json(stored))
        .bind(Json(serde_json::json!({
            "content_type": crate::auth::BLOB_CONTENT_TYPE,
            "state": crate::auth::BLOB_PENDING,
        })))
        .execute(&self.pool)
        .await
        .map_err(RepositoryError::storage("Failed to store a pending blob"))?;
        Ok(result.rows_affected() > 0)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn purge_pending_blobs(&self, before: DateTime<Utc>) -> RepositoryResult<u64> {
        // The delete trigger removes the access relations.
        let purged = sqlx::query(
            "DELETE FROM documents WHERE properties @> $2::jsonb AND created_at < $1 \
             RETURNING id",
        )
        .bind(before)
        .bind(Json(serde_json::json!({
            "content_type": crate::auth::BLOB_CONTENT_TYPE,
            "state": crate::auth::BLOB_PENDING,
        })))
        .fetch_all(&self.pool)
        .await
        .map_err(RepositoryError::storage(
            "Failed to delete stale pending blob documents",
        ))?;
        self.discard_purged(&purged)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn purge_unreferenced_blobs(&self, before: DateTime<Utc>) -> RepositoryResult<u64> {
        // A referrer that is not a UUID names no document. The `CASE` keeps
        // the cast from ever seeing one, and lets the primary key serve the
        // lookup. The delete trigger removes the access relations.
        let mut transaction = self.pool.begin().await.map_err(RepositoryError::storage(
            "Failed to start the blob document purge",
        ))?;
        allow_long_statements(&mut transaction)
            .await
            .map_err(RepositoryError::storage(
                "Failed to start the blob document purge",
            ))?;
        // Lock the blob rows first. A reference added meanwhile waits for
        // this transaction, and the statements below are later statements
        // with fresh snapshots (read committed), so they see every referrer
        // committed before the lock, including a page made just before.
        sqlx::query("SELECT id FROM documents WHERE properties @> $1::jsonb FOR UPDATE")
            .bind(Json(
                serde_json::json!({ "content_type": crate::auth::BLOB_CONTENT_TYPE }),
            ))
            .execute(&mut *transaction)
            .await
            .map_err(RepositoryError::storage("Failed to lock blob documents"))?;
        let purged = sqlx::query(
            "DELETE FROM documents blob \
             WHERE blob.properties @> $2::jsonb \
               AND blob.created_at < $1 \
               AND NOT EXISTS ( \
                   SELECT 1 \
                   FROM jsonb_array_elements_text( \
                       CASE WHEN jsonb_typeof(blob.properties->'referrers') = 'array' \
                            THEN blob.properties->'referrers' \
                            ELSE '[]'::jsonb END) AS referrer(id) \
                   JOIN documents document ON document.id = CASE \
                       WHEN referrer.id ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' \
                       THEN referrer.id::uuid END \
               ) \
             RETURNING blob.id",
        )
        .bind(before)
        .bind(Json(
            serde_json::json!({ "content_type": crate::auth::BLOB_CONTENT_TYPE }),
        ))
        .fetch_all(&mut *transaction)
        .await
        .map_err(RepositoryError::storage(
            "Failed to delete unreferenced blob documents",
        ))?;
        // The blobs that stay forget referrers that are gone, so ids of
        // purged documents neither count towards the referrer limit nor cost
        // a lookup in every access check (`FR-BLOB-016`, `FR-BLOB-031`).
        sqlx::query(
            "UPDATE documents blob \
             SET properties = jsonb_set(blob.properties, '{referrers}', COALESCE(( \
                 SELECT jsonb_agg(referrer.id ORDER BY referrer.position) \
                 FROM jsonb_array_elements_text(blob.properties->'referrers') \
                      WITH ORDINALITY AS referrer(id, position) \
                 JOIN documents document ON document.id = CASE \
                     WHEN referrer.id ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' \
                     THEN referrer.id::uuid END \
             ), '[]'::jsonb)) \
             WHERE blob.properties @> $1::jsonb \
               AND jsonb_typeof(blob.properties->'referrers') = 'array' \
               AND EXISTS ( \
                   SELECT 1 \
                   FROM jsonb_array_elements_text(blob.properties->'referrers') AS referrer(id) \
                   WHERE NOT EXISTS ( \
                       SELECT 1 FROM documents document WHERE document.id = CASE \
                           WHEN referrer.id ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' \
                           THEN referrer.id::uuid END \
                   ) \
               )",
        )
        .bind(Json(
            serde_json::json!({ "content_type": crate::auth::BLOB_CONTENT_TYPE }),
        ))
        .execute(&mut *transaction)
        .await
        .map_err(RepositoryError::storage(
            "Failed to remove gone referrers from blob documents",
        ))?;
        transaction
            .commit()
            .await
            .map_err(RepositoryError::storage(
                "Failed to commit the blob document purge",
            ))?;
        self.discard_purged(&purged)
    }

    /// One transaction: the rows are locked as they are picked, skipping
    /// any another claim holds, and moved on to their next run (computed in
    /// Rust, DR-0064) in one statement before the lock is let go, so a row is
    /// claimed once until its next run comes due (`FR-AUTO-024`). A row
    /// that cannot be read is left out, so it holds up no other.
    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn claim_due_automations(
        &self,
        now: DateTime<Utc>,
        limit: i64,
    ) -> RepositoryResult<Vec<DueAutomation>> {
        let mut transaction = self
            .pool
            .begin()
            .await
            .map_err(RepositoryError::storage("Failed to claim due automations"))?;
        let rows = sqlx::query(
            "SELECT automation.document_id, automation.automation_id, automation.author_id, \
                    automation.definition, automation.next_run_at, automation.anchor_at, \
                    COALESCE(btrim(automation.definition->>'name'), '') AS name \
             FROM document_automations automation \
             JOIN documents document ON document.id = automation.document_id \
             WHERE automation.next_run_at <= $1 AND document.deleted_at IS NULL \
             ORDER BY automation.next_run_at, automation.document_id, automation.automation_id \
             LIMIT $2 \
             FOR UPDATE OF automation SKIP LOCKED",
        )
        .bind(now)
        .bind(limit)
        .fetch_all(&mut *transaction)
        .await
        .map_err(RepositoryError::storage("Failed to claim due automations"))?;
        if rows.is_empty() {
            return Ok(Vec::new());
        }
        let read = |row: &PgRow| -> RepositoryResult<(DueAutomation, NextRun)> {
            let definition = column::<Json<Value>>(row, "definition")?.0;
            // FR-AUTO-023, FR-AUTO-068: from the time it was due; a missed
            // time is run once; intervals keep their anchor.
            let next = next_scheduled_run(
                &definition,
                column(row, "anchor_at")?,
                Some(column(row, "next_run_at")?),
                now,
            );
            Ok((
                DueAutomation {
                    document_id: DocumentId::from(column::<Uuid>(row, "document_id")?),
                    automation_id: column(row, "automation_id")?,
                    author_id: user_id_from_row(row, "author_id")?,
                    name: column(row, "name")?,
                },
                next,
            ))
        };
        let mut due = Vec::with_capacity(rows.len());
        let (mut documents, mut ids, mut nexts, mut errors) =
            (Vec::new(), Vec::new(), Vec::new(), Vec::new());
        for row in &rows {
            match read(row) {
                Ok((claimed, next)) => {
                    documents.push(claimed.document_id.as_uuid());
                    ids.push(claimed.automation_id.clone());
                    nexts.push(next.at);
                    errors.push(next.error);
                    due.push(claimed);
                }
                Err(error) => tracing::error!(
                    error = &error as &dyn std::error::Error,
                    "Skipped a scheduled automation that could not be read"
                ),
            }
        }
        sqlx::query(
            "UPDATE document_automations automation \
             SET next_run_at = claimed.next_run_at, schedule_error = claimed.schedule_error \
             FROM unnest($1::uuid[], $2::text[], $3::timestamptz[], $4::text[]) \
                  AS claimed(document_id, automation_id, next_run_at, schedule_error) \
             WHERE automation.document_id = claimed.document_id \
               AND automation.automation_id = claimed.automation_id",
        )
        .bind(&documents)
        .bind(&ids)
        .bind(&nexts)
        .bind(&errors)
        .execute(&mut *transaction)
        .await
        .map_err(RepositoryError::storage("Failed to claim due automations"))?;
        transaction
            .commit()
            .await
            .map_err(RepositoryError::storage("Failed to claim due automations"))?;
        Ok(due)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn reschedule_unreadable_automations(&self, now: DateTime<Utc>) -> RepositoryResult<u64> {
        let rows = sqlx::query(
            "SELECT document_id, automation_id, definition, anchor_at \
             FROM document_automations WHERE schedule_error IS NOT NULL",
        )
        .fetch_all(&self.pool)
        .await
        .map_err(RepositoryError::storage(
            "Failed to read the automations the server could not schedule",
        ))?;
        let mut rescheduled = 0;
        for row in &rows {
            let definition = column::<Json<Value>>(row, "definition")?.0;
            // Still unreadable: as it was.
            let Some(next) = reread_schedule(&definition, column(row, "anchor_at")?, now) else {
                continue;
            };
            let runs = next.at.is_some();
            let updated = sqlx::query(
                "UPDATE document_automations SET next_run_at = $3, schedule_error = $4 \
                 WHERE document_id = $1 AND automation_id = $2 AND schedule_error IS NOT NULL",
            )
            .bind(column::<Uuid>(row, "document_id")?)
            .bind(column::<String>(row, "automation_id")?)
            .bind(next.at)
            .bind(next.error)
            .execute(&self.pool)
            .await
            .map_err(RepositoryError::storage(
                "Failed to schedule an automation again",
            ))?
            .rows_affected();
            if runs {
                rescheduled += updated;
            }
        }
        Ok(rescheduled)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn run_scheduled_automation_with(
        &self,
        id: DocumentId,
        automation_id: &str,
        actor_id: UserId,
        now: DateTime<Utc>,
        plugins: planrs_automation::Answers<'_>,
    ) -> RepositoryResult<Option<ScheduledRun>> {
        let Some((outcome, run)) = self
            .documents
            .run_automation(id, actor_id, automation_id, now.timestamp_millis(), plugins)
            .await?
        else {
            return Ok(None);
        };
        // A run that went through always reports itself.
        let run = run.ok_or_else(|| {
            RepositoryError::InvalidCommand(format!("automation '{automation_id}' did not run"))
        })?;
        Ok(Some(ScheduledRun { outcome, run }))
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn record_automation_run(
        &self,
        id: DocumentId,
        automation_id: &str,
        at: DateTime<Utc>,
        result: &Value,
    ) -> RepositoryResult<()> {
        sqlx::query(
            "UPDATE document_automations SET last_run_at = $3, last_result = $4 \
             WHERE document_id = $1 AND automation_id = $2",
        )
        .bind(id.as_uuid())
        .bind(automation_id)
        .bind(at)
        .bind(Json(result))
        .execute(&self.pool)
        .await
        .map_err(RepositoryError::storage(
            "Failed to record an automation run",
        ))?;
        Ok(())
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn list_document_automations(
        &self,
        id: DocumentId,
    ) -> RepositoryResult<Vec<AutomationSchedule>> {
        let rows = sqlx::query(
            "SELECT automation_id, every_minutes, next_run_at, schedule_error, anchor_at, \
                    last_run_at, last_result \
             FROM document_automations WHERE document_id = $1 ORDER BY automation_id",
        )
        .bind(id.as_uuid())
        .fetch_all(&self.pool)
        .await
        .map_err(RepositoryError::storage(
            "Failed to list a document's automations",
        ))?;
        rows.iter()
            .map(|row| {
                Ok(AutomationSchedule {
                    automation: column(row, "automation_id")?,
                    every_minutes: every_minutes_from_row(row)?,
                    next_run_at: column(row, "next_run_at")?,
                    schedule_error: column(row, "schedule_error")?,
                    anchor_at: column(row, "anchor_at")?,
                    last_run_at: column(row, "last_run_at")?,
                    last_result: column::<Option<Json<Value>>>(row, "last_result")?
                        .map(|Json(value)| value),
                })
            })
            .collect()
    }
}

/// A stored clone source, read inside the batch transaction.
struct StoredBatchSource {
    state: Vec<u8>,
    properties: Value,
    first_author: Option<UserId>,
}

impl StoredBatchSource {
    fn as_source(&self) -> DocumentBatchSource<'_> {
        DocumentBatchSource {
            state: &self.state,
            properties: &self.properties,
            first_author: self.first_author,
        }
    }
}

/// Current state, properties, and author of the stored clone sources of a
/// batch, in two statements however many sources there are. The rows are
/// share-locked so no write-back can move a snapshot between reading it and
/// its tail, and so a source cannot be purged before the batch commits. An
/// update can still append to the log meanwhile (it takes only the row's
/// `KEY SHARE` lock); the tail is read in a later statement, so it holds
/// every event committed by then and the copy is a state the log passed
/// through. A missing source is absent from the result.
async fn load_batch_sources(
    transaction: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    ids: &[Uuid],
) -> Result<HashMap<DocumentId, StoredBatchSource>, DocumentBatchError> {
    if ids.is_empty() {
        return Ok(HashMap::new());
    }
    let rows = sqlx::query(
        "SELECT id, snapshot, snapshot_event_id, state_current, properties, author_id \
         FROM documents WHERE id = ANY($1) FOR SHARE",
    )
    .bind(ids)
    .fetch_all(&mut **transaction)
    .await
    .map_err(RepositoryError::storage("Failed to load the clone sources"))?;

    // Updates newer than a snapshot are replayed on top of it. Read after the
    // locks are held, so no write-back can have moved the snapshot.
    let mut behind_ids: Vec<Uuid> = Vec::new();
    let mut behind_event_ids: Vec<i64> = Vec::new();
    for row in &rows {
        if !column::<bool>(row, "state_current")? {
            behind_ids.push(column(row, "id")?);
            behind_event_ids.push(column(row, "snapshot_event_id")?);
        }
    }
    let mut tails: HashMap<Uuid, Vec<Vec<u8>>> = HashMap::new();
    if !behind_ids.is_empty() {
        let updates = sqlx::query(
            "SELECT event.document_id, event.update_data \
             FROM unnest($1::uuid[], $2::bigint[]) AS source(id, snapshot_event_id) \
             JOIN document_updates event \
               ON event.document_id = source.id AND event.id > source.snapshot_event_id \
             ORDER BY event.document_id, event.id",
        )
        .bind(&behind_ids)
        .bind(&behind_event_ids)
        .fetch_all(&mut **transaction)
        .await
        .map_err(RepositoryError::storage(
            "Failed to load the source updates",
        ))?;
        for row in updates {
            tails
                .entry(column(&row, "document_id")?)
                .or_default()
                .push(column(&row, "update_data")?);
        }
    }

    let mut sources = HashMap::with_capacity(rows.len());
    for row in rows {
        let id: Uuid = column(&row, "id")?;
        let snapshot: Vec<u8> = column(&row, "snapshot")?;
        let state = if column(&row, "state_current")? {
            snapshot
        } else {
            CrdtDocument::restore(&snapshot, &tails.remove(&id).unwrap_or_default())
                .map_err(RepositoryError::corrupt("Stored document is invalid"))?
                .encode_state()
        };
        sources.insert(
            DocumentId::from(id),
            StoredBatchSource {
                state,
                properties: column::<Json<Value>>(&row, "properties")?.0,
                // From the row, not the log: compaction deletes old events.
                first_author: optional_user_id_from_row(&row, "author_id")?,
            },
        );
    }
    Ok(sources)
}

/// `count` ids for new `document_updates` rows, ascending. `COPY` has no
/// `RETURNING`, so the ids are taken from the sequence first and the rows that
/// refer to them are written with their final values.
async fn reserve_event_ids(
    transaction: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    count: usize,
) -> Result<Vec<i64>, DocumentBatchError> {
    if count == 0 {
        return Ok(Vec::new());
    }
    let mut ids: Vec<i64> = sqlx::query_scalar(
        "SELECT nextval(pg_get_serial_sequence('document_updates', 'id')) \
         FROM generate_series(1, $1)",
    )
    .bind(i64::try_from(count).map_err(RepositoryError::storage("A batch has too many events"))?)
    .fetch_all(&mut **transaction)
    .await
    .map_err(RepositoryError::storage(
        "Failed to reserve batch event ids",
    ))?;
    ids.sort_unstable();
    Ok(ids)
}

/// The rows a batch stores, one `COPY` per table, and the summaries it
/// returns.
struct BatchRows {
    documents: BinaryCopy,
    updates: BinaryCopy,
    activity: BinaryCopy,
    relations: BinaryCopy,
    mentions: BinaryCopy,
    /// The scheduled automations of the batch documents, as
    /// [`INSERT_BATCH_AUTOMATIONS`] reads them (`FR-AUTO-021`).
    automations: Vec<Value>,
    summaries: Vec<DocumentSummary>,
}

/// The scheduled automations of a batch's documents, the batch actor's
/// (`$2`), from one JSON array (`$1`) of `{document_id, id, definition,
/// every_minutes, next_run_at, schedule_error, anchor_at}`: one statement
/// however large the batch.
const INSERT_BATCH_AUTOMATIONS: &str = "INSERT INTO document_automations \
     (document_id, automation_id, author_id, definition, every_minutes, next_run_at, \
      schedule_error, anchor_at) \
     SELECT entry.document_id, entry.id, $2, entry.definition, entry.every_minutes, \
            entry.next_run_at, entry.schedule_error, entry.anchor_at \
     FROM jsonb_to_recordset($1) AS entry(document_id uuid, id text, definition jsonb, \
                                          every_minutes integer, next_run_at timestamptz, \
                                          schedule_error text, anchor_at timestamptz)";

const COPY_DOCUMENTS: &str = "COPY documents \
     (id, snapshot, snapshot_event_id, state_current, properties, created_at, updated_at, \
      author_id, crdt_clients) \
     FROM STDIN WITH (FORMAT binary)";
const COPY_DOCUMENT_UPDATES: &str = "COPY document_updates \
     (id, document_id, actor_id, update_data, created_at) \
     FROM STDIN WITH (FORMAT binary)";
const COPY_USER_DOCUMENT_ACTIVITY: &str = "COPY user_document_activity \
     (actor_id, document_id, last_event_id, last_activity_at, activity_count) \
     FROM STDIN WITH (FORMAT binary)";
const COPY_ACCESS_RELATIONS: &str = "COPY access_relations \
     (subject_id, object_type, object_id, relation, created_at) \
     FROM STDIN WITH (FORMAT binary)";
const COPY_DOCUMENT_MENTIONS: &str = "COPY document_mentions \
     (document_id, user_id, mentioned_at) \
     FROM STDIN WITH (FORMAT binary)";

/// Every row of a batch with its final values, so nothing is updated after
/// it is copied. `event_ids` are the reserved `document_updates` ids,
/// ascending; they are handed out in entry order. All rows are created at
/// `created_at`; a document whose entry carried an update was edited at
/// `edited_at`.
///
/// `COPY` cannot resolve conflicts, so rows that share a key are merged
/// here: the events one member has on one document make one activity
/// summary, and the last relation given for a subject wins.
fn batch_rows(
    entries: &[DocumentBatchEntry],
    planned: Vec<PlannedDocument>,
    event_ids: &[i64],
    created_at: DateTime<Utc>,
    edited_at: DateTime<Utc>,
) -> RepositoryResult<BatchRows> {
    let mut rows = BatchRows {
        documents: BinaryCopy::new(9),
        updates: BinaryCopy::new(5),
        activity: BinaryCopy::new(5),
        relations: BinaryCopy::new(5),
        mentions: BinaryCopy::new(3),
        automations: Vec::new(),
        summaries: Vec::with_capacity(entries.len()),
    };
    let mut event_ids = event_ids.iter().copied();
    for (entry, plan) in entries.iter().zip(planned) {
        let id = entry.id.as_uuid();

        // `(member, last_event_id, activity_count)`.
        let mut members: Vec<(UserId, i64, i64)> = Vec::new();
        let mut snapshot_event_id = 0;
        for (event_actor, update) in &plan.events {
            let event_id = event_ids.next().ok_or_else(|| RepositoryError::Storage {
                context: "A batch has more events than reserved ids",
                source: "the reserved event ids ran out".into(),
            })?;
            rows.updates
                .row()?
                .int8(event_id)?
                .uuid(id)?
                .uuid(event_actor.as_uuid())?
                .bytea(update)?
                .timestamptz(created_at)?;
            match members
                .iter_mut()
                .find(|(member, ..)| member == event_actor)
            {
                Some((_, last_event_id, activity_count)) => {
                    *last_event_id = event_id;
                    *activity_count += 1;
                }
                None => members.push((*event_actor, event_id, 1)),
            }
            // The stored snapshot already contains every event.
            snapshot_event_id = event_id;
        }
        for (member, last_event_id, activity_count) in members {
            rows.activity
                .row()?
                .uuid(member.as_uuid())?
                .uuid(id)?
                .int8(last_event_id)?
                .timestamptz(created_at)?
                .int8(activity_count)?;
        }

        let updated_at = if plan.updated { edited_at } else { created_at };
        let document = rows
            .documents
            .row()?
            .uuid(id)?
            .bytea(&plan.state)?
            .int8(snapshot_event_id)?
            .bool(true)?
            .jsonb(&plan.properties)?
            .timestamptz(created_at)?
            .timestamptz(updated_at)?;
        match plan.author_id {
            Some(author) => document.uuid(author.as_uuid())?,
            None => document.null()?,
        }
        .jsonb(&client_owners_json(&plan.clients))?;
        // FR-COLLAB-031: whom the new document tags, as of its last write.
        for member in &plan.mentions {
            rows.mentions
                .row()?
                .uuid(id)?
                .uuid(member.as_uuid())?
                .timestamptz(updated_at)?;
        }
        // FR-AUTO-021: what the new document schedules, each running when
        // its schedule says, counted from its last write (DR-0064).
        for automation in &plan.automations {
            let next = learnt_schedule(&automation.definition, updated_at);
            rows.automations.push(serde_json::json!({
                "document_id": entry.id,
                "id": automation.id,
                "definition": automation.definition,
                "every_minutes": automation.every_minutes,
                "next_run_at": next.at,
                "schedule_error": next.error,
                "anchor_at": updated_at,
            }));
        }

        let object_id = entry.id.to_string();
        let mut granted: Vec<(&SubjectId, &str)> = Vec::with_capacity(entry.relations.len());
        for (subject, relation) in &entry.relations {
            match granted.iter_mut().find(|(granted, _)| *granted == subject) {
                Some((_, granted)) => *granted = relation,
                None => granted.push((subject, relation)),
            }
        }
        for (subject, relation) in granted {
            rows.relations
                .row()?
                .text(subject.as_str())?
                .text("document")?
                .text(&object_id)?
                .text(relation)?
                .timestamptz(created_at)?;
        }

        rows.summaries.push(DocumentSummary {
            id: entry.id,
            created_at,
            updated_at,
            deleted_at: None,
            deleted_by: None,
            properties: plan.properties,
        });
    }
    Ok(rows)
}

/// Sends `rows` through one `COPY` on the transaction's connection.
async fn copy_batch_rows(
    transaction: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    statement: &str,
    rows: BinaryCopy,
) -> Result<(), sqlx::Error> {
    let expected = rows.rows();
    if expected == 0 {
        return Ok(());
    }
    let data = rows
        .finish()
        .map_err(|error| sqlx::Error::Protocol(error.to_string()))?;
    let mut copy = transaction.copy_in_raw(statement).await?;
    // An error here or in `finish` leaves the copy closed and the transaction
    // failed; the caller returns and the transaction rolls back.
    copy.send(data).await?;
    let copied = copy.finish().await?;
    if copied == expected {
        Ok(())
    } else {
        Err(sqlx::Error::Protocol(format!(
            "COPY stored {copied} of {expected} rows"
        )))
    }
}

/// The entry a unique violation on `documents` is about, given the error's
/// detail. Ids are checked when the batch begins, so a violation is a
/// concurrent request that took an id since, which PostgreSQL names in the
/// detail, or else a second workspace index.
fn conflicting_entry(
    detail: &str,
    entries: &[DocumentBatchEntry],
    summaries: &[DocumentSummary],
) -> Option<DocumentId> {
    entries
        .iter()
        .map(|entry| entry.id)
        .find(|id| detail.contains(&id.to_string()))
        .or_else(|| {
            summaries
                .iter()
                .rev()
                .find(|summary| {
                    summary
                        .properties
                        .get("content_type")
                        .and_then(Value::as_str)
                        == Some("workspace-index")
                })
                .map(|summary| summary.id)
        })
        .or_else(|| entries.first().map(|entry| entry.id))
}

#[async_trait::async_trait]
impl DocumentBatchWriter for PostgresRepository {
    /// One transaction covers `documents`, `document_updates`,
    /// `user_document_activity`, and `access_relations`: returning early
    /// drops the transaction, which rolls everything back. Each table is
    /// written with one `COPY`, so the number of statements does not grow
    /// with the batch.
    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn apply_document_batch(
        &self,
        actor_id: UserId,
        entries: &[DocumentBatchEntry],
    ) -> Result<Vec<DocumentSummary>, DocumentBatchError> {
        if entries.is_empty() {
            return Ok(Vec::new());
        }
        let mut transaction = self.pool.begin().await.map_err(RepositoryError::storage(
            "Failed to begin the document batch",
        ))?;

        // A source that is not an earlier entry is a stored document.
        let mut earlier = HashSet::with_capacity(entries.len());
        let mut stored_source_ids = Vec::new();
        for entry in entries {
            if let Some(source) = entry.source
                && !earlier.contains(&source)
            {
                stored_source_ids.push(source.as_uuid());
            }
            earlier.insert(entry.id);
        }
        // A pasted list often clones one template many times.
        stored_source_ids.sort_unstable();
        stored_source_ids.dedup();
        let stored_sources = load_batch_sources(&mut transaction, &stored_source_ids).await?;

        // `COPY` takes explicit timestamps and cannot say which id it
        // collided with, so both are read first. `now()` is the transaction
        // start for every row of the batch. An update is a later edit, so it
        // takes the wall clock, which moves `updated_at` past `created_at`.
        let ids = entries
            .iter()
            .map(|entry| entry.id.as_uuid())
            .collect::<Vec<_>>();
        let row = sqlx::query(
            "SELECT now() AS created_at, clock_timestamp() AS edited_at, \
                    ARRAY(SELECT id FROM documents WHERE id = ANY($1)) AS taken",
        )
        .bind(&ids)
        .fetch_one(&mut *transaction)
        .await
        .map_err(RepositoryError::storage(
            "Failed to begin the document batch",
        ))?;
        let created_at: DateTime<Utc> = column(&row, "created_at")?;
        let edited_at = column::<DateTime<Utc>>(&row, "edited_at")?
            .max(created_at + chrono::Duration::microseconds(1));
        let taken = column::<Vec<Uuid>>(&row, "taken")?
            .into_iter()
            .collect::<HashSet<_>>();

        let mut planned: Vec<PlannedDocument> = Vec::with_capacity(entries.len());
        let mut positions = HashMap::new();
        for (index, entry) in entries.iter().enumerate() {
            let plan = match entry.source {
                None => plan_batch_document(index, entry, actor_id, None, self.pages_by_id)?,
                Some(source) => {
                    let source = match positions.get(&source) {
                        Some(position) => {
                            let earlier: &PlannedDocument = &planned[*position];
                            earlier.as_source()
                        }
                        None => stored_sources
                            .get(&source)
                            .ok_or(DocumentBatchError::SourceMissing(source))?
                            .as_source(),
                    };
                    plan_batch_document(index, entry, actor_id, Some(source), self.pages_by_id)?
                }
            };
            // Checked per entry, so the first entry at fault decides the
            // error whatever its fault is.
            if taken.contains(&entry.id.as_uuid()) || positions.contains_key(&entry.id) {
                return Err(DocumentBatchError::IdTaken(entry.id));
            }
            positions.insert(entry.id, index);
            planned.push(plan);
        }

        let events = planned.iter().map(|plan| plan.events.len()).sum();
        let event_ids = reserve_event_ids(&mut transaction, events).await?;
        let rows = batch_rows(entries, planned, &event_ids, created_at, edited_at)?;

        // Documents first: the other tables refer to them.
        copy_batch_rows(&mut transaction, COPY_DOCUMENTS, rows.documents)
            .await
            .map_err(|error| {
                let conflict = error
                    .as_database_error()
                    .filter(|error| error.is_unique_violation())
                    .and_then(|error| {
                        let detail = error
                            .try_downcast_ref::<PgDatabaseError>()
                            .and_then(PgDatabaseError::detail)
                            .unwrap_or_default();
                        conflicting_entry(detail, entries, &rows.summaries)
                    });
                match conflict {
                    Some(id) => DocumentBatchError::IdTaken(id),
                    None => RepositoryError::storage("Failed to create the batch documents")(error)
                        .into(),
                }
            })?;
        copy_batch_rows(&mut transaction, COPY_DOCUMENT_UPDATES, rows.updates)
            .await
            .map_err(RepositoryError::storage(
                "Failed to record the batch document events",
            ))?;
        copy_batch_rows(&mut transaction, COPY_USER_DOCUMENT_ACTIVITY, rows.activity)
            .await
            .map_err(RepositoryError::storage(
                "Failed to update member activity summaries",
            ))?;
        copy_batch_rows(&mut transaction, COPY_ACCESS_RELATIONS, rows.relations)
            .await
            .map_err(RepositoryError::storage(
                "Failed to set the batch access relations",
            ))?;
        copy_batch_rows(&mut transaction, COPY_DOCUMENT_MENTIONS, rows.mentions)
            .await
            .map_err(RepositoryError::storage(
                "Failed to record whom the batch documents tag",
            ))?;
        if !rows.automations.is_empty() {
            sqlx::query(INSERT_BATCH_AUTOMATIONS)
                .bind(Json(Value::Array(rows.automations)))
                .bind(actor_id.as_uuid())
                .execute(&mut *transaction)
                .await
                .map_err(RepositoryError::storage(
                    "Failed to record what the batch documents schedule",
                ))?;
        }

        transaction
            .commit()
            .await
            .map_err(RepositoryError::storage(
                "Failed to commit the document batch",
            ))?;
        Ok(rows.summaries)
    }
}

fn user_id_from_row(row: &PgRow, name: &str) -> RepositoryResult<UserId> {
    Ok(UserId::from(column::<Uuid>(row, name)?))
}

fn optional_user_id_from_row(row: &PgRow, name: &str) -> RepositoryResult<Option<UserId>> {
    Ok(column::<Option<Uuid>>(row, name)?.map(UserId::from))
}

fn user_from_row(row: &PgRow) -> RepositoryResult<User> {
    Ok(User {
        id: user_id_from_row(row, "id")?,
        username: column(row, "username")?,
        password_hash: column(row, "password_hash")?,
        role: column(row, "role")?,
        profile: user_profile_from_row(row)?,
    })
}

fn user_summary_from_row(row: &PgRow) -> RepositoryResult<UserSummary> {
    Ok(UserSummary {
        id: user_id_from_row(row, "id")?,
        username: column(row, "username")?,
        role: column(row, "role")?,
        profile: user_profile_from_row(row)?,
    })
}

fn user_profile_from_row(row: &PgRow) -> RepositoryResult<UserProfile> {
    Ok(UserProfile {
        first_name: column(row, "first_name")?,
        last_name: column(row, "last_name")?,
        avatar_url: column(row, "avatar_url")?,
    })
}

fn access_relation_from_row(row: &PgRow) -> RepositoryResult<AccessRelation> {
    let subject_id: String = column(row, "subject_id")?;
    Ok(AccessRelation {
        subject_id: SubjectId::parse(&subject_id)
            .map_err(RepositoryError::corrupt("Invalid access relation subject"))?,
        object_type: column(row, "object_type")?,
        object_id: crate::ports::repository::ObjectId::from(column::<String>(row, "object_id")?),
        relation: column(row, "relation")?,
    })
}

fn document_summary_from_row(row: &PgRow) -> RepositoryResult<DocumentSummary> {
    let deleted_by = optional_user_id_from_row(row, "deleted_by")?;
    Ok(DocumentSummary {
        id: DocumentId::from(column::<Uuid>(row, "id")?),
        created_at: column(row, "created_at")?,
        updated_at: column(row, "updated_at")?,
        deleted_at: column(row, "deleted_at")?,
        deleted_by,
        properties: column::<Json<Value>>(row, "properties")?.0,
    })
}

/// One event of a document's log tail.
struct TailUpdate {
    id: i64,
    created_at: DateTime<Utc>,
    update: Vec<u8>,
}

async fn load_updates_after<'e, E>(
    executor: E,
    id: DocumentId,
    event_id: i64,
) -> RepositoryResult<Vec<TailUpdate>>
where
    E: sqlx::Executor<'e, Database = sqlx::Postgres>,
{
    let rows = sqlx::query(
        "SELECT id, created_at, update_data FROM document_updates \
         WHERE document_id = $1 AND id > $2 ORDER BY id",
    )
    .bind(id.as_uuid())
    .bind(event_id)
    .fetch_all(executor)
    .await
    .map_err(RepositoryError::storage("Failed to load document updates"))?;
    rows.iter().map(tail_update_from_row).collect()
}

fn tail_update_from_row(row: &PgRow) -> RepositoryResult<TailUpdate> {
    Ok(TailUpdate {
        id: column(row, "id")?,
        created_at: column(row, "created_at")?,
        update: column(row, "update_data")?,
    })
}

/// The document `id`'s row (`snapshot`, `snapshot_event_id`,
/// `state_current`, `created_at`, `content_type`) with the events of its log
/// after the snapshot, oldest first; with `pages_by_id`, a page's document
/// is declared the page it is (DR-0068 6a-3b).
fn stored_document(
    row: &PgRow,
    id: DocumentId,
    tail: Vec<TailUpdate>,
    pages_by_id: bool,
) -> RepositoryResult<StoredDocument> {
    let snapshot: Vec<u8> = column(row, "snapshot")?;
    let newest_update_at = tail.last().map(|update| update.created_at);
    let (events, updates): (Vec<i64>, Vec<Vec<u8>>) = tail
        .into_iter()
        .map(|update| (update.id, update.update))
        .unzip();
    let mut document = CrdtDocument::restore(&snapshot, &updates)
        .map_err(RepositoryError::corrupt("Stored document is invalid"))?;
    document
        .declare_from_row(
            pages_by_id,
            &id.to_string(),
            column::<Option<String>>(row, "content_type")?.as_deref(),
        )
        .map_err(RepositoryError::corrupt("Stored document is invalid"))?;
    // A load stores nothing (`NFR-RELIABILITY-006`); a snapshot behind the
    // log is written back with the next flush.
    Ok(StoredDocument {
        document,
        created_at: column(row, "created_at")?,
        snapshot_event_id: column(row, "snapshot_event_id")?,
        tail: events,
        snapshot_current: column(row, "state_current")?,
        newest_update_at,
        clients: client_owners(&column::<Json<Value>>(row, "crdt_clients")?.0),
    })
}

/// The `crdt_clients` column: a client id, as decimal text, to the id of the
/// member who writes under it, or null for the server (`FR-COLLAB-024`). An
/// entry that does not read is nobody's.
fn client_owners(stored: &Value) -> ClientOwners {
    stored
        .as_object()
        .into_iter()
        .flatten()
        .filter_map(|(client, owner)| {
            let owner = owner
                .as_str()
                .and_then(|owner| Uuid::parse_str(owner).ok())
                .map(UserId::from);
            Some((client.parse().ok()?, owner))
        })
        .collect()
}

/// [`client_owners`] the other way, for the entries a change claims.
fn client_owners_json<'a>(
    claims: impl IntoIterator<Item = (&'a u64, &'a Option<UserId>)>,
) -> Value {
    Value::Object(
        claims
            .into_iter()
            .map(|(client, owner)| {
                let owner = owner.map_or(Value::Null, |owner| Value::String(owner.to_string()));
                (client.to_string(), owner)
            })
            .collect(),
    )
}

#[cfg(test)]
mod tests {
    use chrono::TimeZone;
    use serde_json::json;

    use super::*;
    use crate::adapters::postgres_copy::decode;

    fn entry(relations: &[(&SubjectId, &str)]) -> DocumentBatchEntry {
        DocumentBatchEntry {
            id: DocumentId::new(),
            source: None,
            properties: json!({}),
            update: None,
            relations: relations
                .iter()
                .map(|(subject, relation)| ((*subject).clone(), relation.to_string()))
                .collect(),
        }
    }

    /// One encoded field, as `decode` returns it.
    fn field(
        write: impl FnOnce(&mut BinaryCopy) -> Result<&mut BinaryCopy, CopyError>,
    ) -> Option<Vec<u8>> {
        let mut copy = BinaryCopy::new(1);
        write(copy.row().unwrap()).unwrap();
        decode(&copy.finish().unwrap()).remove(0).remove(0)
    }

    // FR-SYNC-014, FR-SYNC-016
    #[test]
    fn batch_rows_carry_final_values_and_merge_rows_that_share_a_key() {
        let author = UserId::new();
        let actor = UserId::new();
        let author_subject = SubjectId::user(author);
        let actor_subject = SubjectId::user(actor);
        let created_at = Utc.with_ymd_and_hms(2026, 11, 30, 9, 0, 0).unwrap();
        let edited_at = created_at + chrono::Duration::microseconds(7);

        let entries = [
            // Created empty.
            entry(&[(&actor_subject, "owner")]),
            // A copy of the author's document, edited by the actor.
            entry(&[(&author_subject, "owner"), (&actor_subject, "viewer")]),
            // A copy of the actor's own document, edited by the actor, with
            // a subject named twice.
            entry(&[
                (&actor_subject, "viewer"),
                (&SubjectId::public(), "viewer"),
                (&actor_subject, "owner"),
            ]),
        ];
        let planned = vec![
            PlannedDocument {
                state: vec![0, 0],
                properties: json!({ "content_type": "page" }),
                author_id: None,
                events: Vec::new(),
                updated: false,
                clients: ClientOwners::new(),
                mentions: Vec::new(),
                automations: Vec::new(),
            },
            PlannedDocument {
                state: vec![1, 0, 92, 10],
                properties: json!({ "title": "a \"b\"\n" }),
                author_id: Some(author),
                events: vec![(author, vec![1]), (actor, vec![2])],
                updated: true,
                // The entry's writer, and the server.
                clients: ClientOwners::from([(7, Some(actor)), (9, None)]),
                mentions: vec![author, actor],
                automations: Vec::new(),
            },
            PlannedDocument {
                state: vec![3],
                properties: json!({}),
                author_id: Some(actor),
                events: vec![(actor, vec![3]), (actor, vec![4])],
                updated: true,
                clients: ClientOwners::new(),
                mentions: Vec::new(),
                automations: Vec::new(),
            },
        ];
        let ids = entries
            .iter()
            .map(|entry| entry.id.as_uuid())
            .collect::<Vec<_>>();

        let rows = batch_rows(&entries, planned, &[11, 12, 15, 16], created_at, edited_at).unwrap();

        let uuid = |value: Uuid| field(|copy| copy.uuid(value));
        let int8 = |value: i64| field(|copy| copy.int8(value));
        let bytea = |value: &[u8]| field(|copy| copy.bytea(value));
        let text = |value: &str| field(|copy| copy.text(value));
        let jsonb = |value: Value| field(|copy| copy.jsonb(&value));
        let created = field(|copy| copy.timestamptz(created_at));
        let edited = field(|copy| copy.timestamptz(edited_at));
        let current = field(|copy| copy.bool(true));

        // id, snapshot, snapshot_event_id, state_current, properties,
        // created_at, updated_at, author_id, crdt_clients
        assert_eq!(
            decode(&rows.documents.finish().unwrap()),
            vec![
                vec![
                    uuid(ids[0]),
                    bytea(&[0, 0]),
                    int8(0),
                    current.clone(),
                    jsonb(json!({ "content_type": "page" })),
                    created.clone(),
                    created.clone(),
                    None,
                    jsonb(json!({})),
                ],
                vec![
                    uuid(ids[1]),
                    bytea(&[1, 0, 92, 10]),
                    int8(12),
                    current.clone(),
                    jsonb(json!({ "title": "a \"b\"\n" })),
                    created.clone(),
                    edited.clone(),
                    uuid(author.as_uuid()),
                    jsonb(json!({ "7": actor.to_string(), "9": null })),
                ],
                vec![
                    uuid(ids[2]),
                    bytea(&[3]),
                    int8(16),
                    current,
                    jsonb(json!({})),
                    created.clone(),
                    edited,
                    uuid(actor.as_uuid()),
                    jsonb(json!({})),
                ],
            ]
        );
        // id, document_id, actor_id, update_data, created_at
        assert_eq!(
            decode(&rows.updates.finish().unwrap()),
            [
                (11, ids[1], author, 1),
                (12, ids[1], actor, 2),
                (15, ids[2], actor, 3),
                (16, ids[2], actor, 4),
            ]
            .map(|(event_id, document, event_actor, update)| vec![
                int8(event_id),
                uuid(document),
                uuid(event_actor.as_uuid()),
                bytea(&[update]),
                created.clone(),
            ])
        );
        // actor_id, document_id, last_event_id, last_activity_at,
        // activity_count: the actor's two events on the last document are
        // one summary.
        assert_eq!(
            decode(&rows.activity.finish().unwrap()),
            [
                (author, ids[1], 11, 1),
                (actor, ids[1], 12, 1),
                (actor, ids[2], 16, 2),
            ]
            .map(|(member, document, last_event_id, count)| vec![
                uuid(member.as_uuid()),
                uuid(document),
                int8(last_event_id),
                created.clone(),
                int8(count),
            ])
        );
        // subject_id, object_type, object_id, relation, created_at: the
        // subject named twice keeps the later relation.
        assert_eq!(
            decode(&rows.relations.finish().unwrap()),
            [
                (actor_subject.as_str(), ids[0], "owner"),
                (author_subject.as_str(), ids[1], "owner"),
                (actor_subject.as_str(), ids[1], "viewer"),
                (actor_subject.as_str(), ids[2], "owner"),
                ("*", ids[2], "viewer"),
            ]
            .map(|(subject, document, relation)| vec![
                text(subject),
                text("document"),
                text(&document.to_string()),
                text(relation),
                created.clone(),
            ])
        );
        // document_id, user_id, mentioned_at: FR-COLLAB-031, as of the
        // document's last write.
        assert_eq!(
            decode(&rows.mentions.finish().unwrap()),
            [author, actor].map(|member| vec![
                uuid(ids[1]),
                uuid(member.as_uuid()),
                field(|copy| copy.timestamptz(edited_at)),
            ])
        );

        assert_eq!(
            rows.summaries
                .iter()
                .map(|summary| (summary.id.as_uuid(), summary.created_at, summary.updated_at))
                .collect::<Vec<_>>(),
            vec![
                (ids[0], created_at, created_at),
                (ids[1], created_at, edited_at),
                (ids[2], created_at, edited_at),
            ]
        );
        assert_eq!(
            rows.summaries[1].properties,
            json!({ "title": "a \"b\"\n" })
        );
    }

    #[test]
    fn only_an_unreachable_or_starting_server_is_worth_a_retry() {
        let refused = std::io::Error::from(std::io::ErrorKind::ConnectionRefused);
        assert!(is_transient_connect_error(&sqlx::Error::Io(refused)));
        assert!(is_transient_connect_error(&sqlx::Error::PoolTimedOut));
        assert!(!is_transient_connect_error(&sqlx::Error::Configuration(
            "bad url".into()
        )));
        assert!(!is_transient_connect_error(&sqlx::Error::Tls(
            "handshake".into()
        )));
        assert!(!is_transient_connect_error(&sqlx::Error::PoolClosed));
    }

    #[test]
    fn pool_defaults_and_setting_values() {
        let config = PoolConfig::default();
        assert_eq!(config.max_connections, 10);
        assert_eq!(config.acquire_timeout, Duration::from_secs(5));
        assert_eq!(setting_milliseconds(config.statement_timeout), "30000ms");
        assert_eq!(setting_milliseconds(config.lock_timeout), "10000ms");
        assert_eq!(
            setting_milliseconds(config.idle_in_transaction_timeout),
            "60000ms"
        );
    }

    #[test]
    fn batch_rows_need_an_id_for_every_event() {
        let actor = UserId::new();
        let planned = vec![PlannedDocument {
            state: Vec::new(),
            properties: json!({}),
            author_id: Some(actor),
            events: vec![(actor, vec![1]), (actor, vec![2])],
            updated: true,
            clients: ClientOwners::new(),
            mentions: Vec::new(),
            automations: Vec::new(),
        }];
        let now = Utc::now();
        assert!(batch_rows(&[entry(&[])], planned, &[1], now, now).is_err());
    }

    // FR-SYNC-015
    #[test]
    fn unique_violation_names_the_conflicting_entry() {
        let entries = [entry(&[]), entry(&[]), entry(&[])];
        let summary = |index: usize, content_type: &str| DocumentSummary {
            id: entries[index].id,
            created_at: Utc::now(),
            updated_at: Utc::now(),
            deleted_at: None,
            deleted_by: None,
            properties: json!({ "content_type": content_type }),
        };
        let pages = [summary(0, "page"), summary(1, "page"), summary(2, "page")];
        assert_eq!(
            conflicting_entry(
                &format!("Key (id)=({}) already exists.", entries[1].id),
                &entries,
                &pages
            ),
            Some(entries[1].id)
        );
        let indexes = [
            summary(0, "page"),
            summary(1, "workspace-index"),
            summary(2, "workspace-index"),
        ];
        assert_eq!(
            conflicting_entry(
                "Key ((properties ->> 'content_type'::text))=(workspace-index) already exists.",
                &entries,
                &indexes
            ),
            Some(entries[2].id)
        );
        assert_eq!(conflicting_entry("", &entries, &pages), Some(entries[0].id));
    }
}
