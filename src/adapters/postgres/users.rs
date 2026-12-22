use std::{
    collections::{BTreeSet, HashMap, HashSet},
    sync::{
        Mutex, PoisonError,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};

use chrono::{DateTime, Utc};

const MAX_SESSION_CACHE_ENTRIES: usize = 512;
const SESSION_CACHE_TTL: Duration = Duration::from_secs(30);
const DIRECTORY_CACHE_TTL: Duration = Duration::from_secs(60);

struct CachedUsersDirectory {
    users: Vec<DirectoryUserRecord>,
    by_id: HashMap<UserId, DirectoryUserRecord>,
    cached_at: Instant,
}

struct CachedGroupsDirectory {
    groups: Vec<GroupSummary>,
    cached_at: Instant,
}

#[derive(Default)]
struct DirectoryCacheInner {
    users: Option<CachedUsersDirectory>,
    groups: Option<CachedGroupsDirectory>,
}

#[derive(Default)]
pub(super) struct DirectoryCache {
    inner: Mutex<DirectoryCacheInner>,
    write_seq: AtomicU64,
}

impl DirectoryCache {
    fn lock_inner(&self) -> std::sync::MutexGuard<'_, DirectoryCacheInner> {
        self.inner.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub(super) fn write_seq(&self) -> u64 {
        self.write_seq.load(Ordering::Acquire)
    }

    pub(super) fn get_users(&self, now: Instant) -> Option<Vec<UserSummary>> {
        let mut inner = self.lock_inner();
        let valid = inner.users.as_ref().is_some_and(|entry| {
            now.saturating_duration_since(entry.cached_at) < DIRECTORY_CACHE_TTL
        });
        if valid {
            return inner.users.as_ref().map(|entry| {
                entry
                    .users
                    .iter()
                    .filter(|record| record.deleted_at.is_none())
                    .map(|record| record.summary.clone())
                    .collect()
            });
        }
        inner.users = None;
        None
    }

    pub(super) fn get_all_users(&self, now: Instant) -> Option<Vec<DirectoryUserRecord>> {
        let mut inner = self.lock_inner();
        let valid = inner.users.as_ref().is_some_and(|entry| {
            now.saturating_duration_since(entry.cached_at) < DIRECTORY_CACHE_TTL
        });
        if valid {
            return inner.users.as_ref().map(|entry| entry.users.clone());
        }
        inner.users = None;
        None
    }

    pub(super) fn get_users_by_ids(
        &self,
        ids: &[UserId],
        include_deleted: bool,
        now: Instant,
    ) -> Option<HashMap<UserId, UserSummary>> {
        let mut inner = self.lock_inner();
        let valid = inner.users.as_ref().is_some_and(|entry| {
            now.saturating_duration_since(entry.cached_at) < DIRECTORY_CACHE_TTL
        });
        if !valid {
            inner.users = None;
            return None;
        }
        let by_id = &inner.users.as_ref()?.by_id;
        let mut matched = HashMap::with_capacity(ids.len());
        for &id in ids {
            if let Some(record) = by_id.get(&id)
                && (include_deleted || record.deleted_at.is_none())
            {
                matched.insert(id, record.summary.clone());
            }
        }
        Some(matched)
    }

    pub(super) fn insert_users(
        &self,
        observed_seq: u64,
        users: Vec<DirectoryUserRecord>,
        now: Instant,
    ) {
        let mut inner = self.lock_inner();
        if self.write_seq.load(Ordering::Acquire) != observed_seq {
            return;
        }
        let by_id = users
            .iter()
            .map(|record| (record.summary.id, record.clone()))
            .collect();
        inner.users = Some(CachedUsersDirectory {
            users,
            by_id,
            cached_at: now,
        });
    }

    pub(super) fn get_groups(&self, now: Instant) -> Option<Vec<GroupSummary>> {
        let mut inner = self.lock_inner();
        let valid = inner.groups.as_ref().is_some_and(|entry| {
            now.saturating_duration_since(entry.cached_at) < DIRECTORY_CACHE_TTL
        });
        if valid {
            return inner.groups.as_ref().map(|entry| entry.groups.clone());
        }
        inner.groups = None;
        None
    }

    pub(super) fn insert_groups(&self, observed_seq: u64, groups: Vec<GroupSummary>, now: Instant) {
        let mut inner = self.lock_inner();
        if self.write_seq.load(Ordering::Acquire) != observed_seq {
            return;
        }
        inner.groups = Some(CachedGroupsDirectory {
            groups,
            cached_at: now,
        });
    }

    pub(super) fn invalidate_all(&self) {
        let mut inner = self.lock_inner();
        self.write_seq.fetch_add(1, Ordering::AcqRel);
        inner.users = None;
        inner.groups = None;
    }
}

struct CachedSession {
    user: User,
    expires_at: DateTime<Utc>,
    generation: i64,
    cached_at: Instant,
}

#[derive(Default)]
pub(super) struct SessionCache {
    entries: Mutex<HashMap<String, CachedSession>>,
    write_seq: AtomicU64,
}

impl SessionCache {
    fn lock_entries(&self) -> std::sync::MutexGuard<'_, HashMap<String, CachedSession>> {
        self.entries.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub(super) fn write_seq(&self) -> u64 {
        self.write_seq.load(Ordering::Acquire)
    }

    pub(super) fn get(
        &self,
        token_hash: &str,
        generation: i64,
        now_utc: DateTime<Utc>,
        now_instant: Instant,
    ) -> Option<User> {
        let mut entries = self.lock_entries();
        let valid = entries.get(token_hash).is_some_and(|entry| {
            entry.generation == generation
                && now_utc < entry.expires_at
                && now_instant.saturating_duration_since(entry.cached_at) < SESSION_CACHE_TTL
        });
        if valid {
            return entries.get(token_hash).map(|entry| entry.user.clone());
        }
        entries.remove(token_hash);
        None
    }

    pub(super) fn insert(
        &self,
        observed_seq: u64,
        token_hash: &str,
        user: User,
        expires_at: DateTime<Utc>,
        generation: i64,
        now_instant: Instant,
    ) {
        let mut entries = self.lock_entries();
        if self.write_seq.load(Ordering::Acquire) != observed_seq {
            return;
        }
        if !entries.contains_key(token_hash) && entries.len() >= MAX_SESSION_CACHE_ENTRIES {
            let now_utc = Utc::now();
            entries.retain(|_, entry| {
                entry.generation == generation
                    && now_utc < entry.expires_at
                    && now_instant.saturating_duration_since(entry.cached_at) < SESSION_CACHE_TTL
            });
            if entries.len() >= MAX_SESSION_CACHE_ENTRIES
                && let Some(oldest_key) = entries
                    .iter()
                    .min_by_key(|(_, entry)| entry.cached_at)
                    .map(|(key, _)| key.clone())
            {
                entries.remove(&oldest_key);
            }
        }
        entries.insert(
            token_hash.to_string(),
            CachedSession {
                user,
                expires_at,
                generation,
                cached_at: now_instant,
            },
        );
    }

    pub(super) fn invalidate_token(&self, token_hash: &str) {
        let mut entries = self.lock_entries();
        self.write_seq.fetch_add(1, Ordering::AcqRel);
        entries.remove(token_hash);
    }

    pub(super) fn invalidate_user(&self, user_id: UserId) {
        let mut entries = self.lock_entries();
        self.write_seq.fetch_add(1, Ordering::AcqRel);
        entries.retain(|_, entry| entry.user.id != user_id);
    }

    pub(super) fn invalidate_all(&self) {
        let mut entries = self.lock_entries();
        self.write_seq.fetch_add(1, Ordering::AcqRel);
        entries.clear();
    }
}

use super::{
    PostgresRepository, another_administrator_remains, column, commit_transaction,
    ensure_admin_group_grant, lock_administrators, refuse_last_administrator, rollback_transaction,
    rows::{
        directory_user_record_from_row, invitation_from_row, user_from_row, user_summary_from_row,
    },
    user_write_error,
};
use crate::{
    auth::{ADMIN_GROUP, MEMBER_GROUP},
    ports::{
        blob_store::BlobKey,
        repository::{
            AVATAR_URL_PREFIX, DirectoryUserRecord, DocumentId, GroupDeletion, GroupSummary,
            Invitation, InvitationId, InvitationRepository, NewUserNotification,
            NotificationAction, NotificationKind, NotificationReadCursor, OnboardingRepository,
            PushSubscriptionInput, PushSubscriptionRecord, RepositoryError, RepositoryResult,
            SessionRepository, SyncedUserGroups, User, UserId, UserNotificationRecord, UserProfile,
            UserRepository, UserSummary, VapidKeyRecord, avatar_blob_key, normalize_groups,
            plan_oidc_group_sync,
        },
    },
};
macro_rules! user_columns {
    () => {
        "account.id, account.username, account.password_hash, \
         COALESCE(ARRAY(SELECT ug.group_name FROM user_groups ug \
                        WHERE ug.user_id = account.id ORDER BY ug.group_name COLLATE \"C\" ASC), \
                  ARRAY[]::TEXT[]) AS groups, \
         account.first_name, account.last_name, account.avatar_url, \
         EXISTS (SELECT 1 FROM user_identities ui WHERE ui.user_id = account.id) AS oidc_managed"
    };
}
macro_rules! invitation_columns {
    () => {
        "inv.id, \
         COALESCE(ARRAY(SELECT ig.group_name FROM invitation_groups ig \
                        WHERE ig.invitation_id = inv.id ORDER BY ig.group_name COLLATE \"C\" ASC), \
                  ARRAY[]::TEXT[]) AS groups, \
         inv.username, inv.username_pinned, inv.created_by, inv.created_at, inv.expires_at, \
         inv.used_at, inv.used_by, inv.revoked_at, inv.archived_at"
    };
}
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
        return Err(RepositoryError::IdentityTaken);
    }
    Ok(())
}
async fn insert_user(
    transaction: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    user: &User,
    oidc_groups: &[String],
) -> Result<(), sqlx::Error> {
    let oidc_set: HashSet<String> = normalize_groups(oidc_groups)
        .into_iter()
        .filter(|group| group != MEMBER_GROUP)
        .collect();
    let groups = normalize_groups(user.groups.iter().chain(oidc_set.iter()));
    sqlx::query(
        "INSERT INTO users (id, username, password_hash, first_name, last_name, avatar_url) \
         VALUES ($1, $2, $3, $4, $5, $6)",
    )
    .bind(user.id.as_uuid())
    .bind(&user.username)
    .bind(&user.password_hash)
    .bind(user.profile.first_name.as_deref())
    .bind(user.profile.last_name.as_deref())
    .bind(user.profile.avatar_url.as_deref())
    .execute(&mut **transaction)
    .await?;
    if !groups.is_empty() {
        let sources: Vec<&str> = groups
            .iter()
            .map(|group| {
                if oidc_set.contains(group) {
                    "oidc"
                } else {
                    "manual"
                }
            })
            .collect();
        sqlx::query(
            "INSERT INTO user_groups (user_id, group_name, source) \
             SELECT $1, entry.group_name, entry.source \
             FROM unnest($2::text[], $3::text[]) AS entry(group_name, source) \
             ON CONFLICT (user_id, group_name) DO NOTHING",
        )
        .bind(user.id.as_uuid())
        .bind(&groups)
        .bind(&sources)
        .execute(&mut **transaction)
        .await?;
    }
    Ok(())
}

async fn load_user_group_sources<'e, E>(
    executor: E,
    user_id: UserId,
) -> RepositoryResult<Option<(String, BTreeSet<String>, BTreeSet<String>)>>
where
    E: sqlx::Executor<'e, Database = sqlx::Postgres>,
{
    let row = sqlx::query(
        "SELECT account.username, \
                COALESCE( \
                    ARRAY_AGG(ug.group_name ORDER BY ug.group_name COLLATE \"C\" ASC) \
                        FILTER (WHERE ug.group_name IS NOT NULL AND (ug.source <> 'oidc' OR ug.group_name = 'member')), \
                    ARRAY[]::TEXT[] \
                ) AS manual_groups, \
                COALESCE( \
                    ARRAY_AGG(ug.group_name ORDER BY ug.group_name COLLATE \"C\" ASC) \
                        FILTER (WHERE ug.group_name IS NOT NULL AND ug.source = 'oidc' AND ug.group_name <> 'member'), \
                    ARRAY[]::TEXT[] \
                ) AS oidc_groups \
         FROM users account \
         LEFT JOIN user_groups ug ON ug.user_id = account.id \
         WHERE account.id = $1 AND account.deleted_at IS NULL \
         GROUP BY account.id",
    )
    .bind(user_id.as_uuid())
    .fetch_optional(executor)
    .await
    .map_err(RepositoryError::storage("Failed to load user groups"))?;
    let Some(row) = row else {
        return Ok(None);
    };
    let username: String = column(&row, "username")?;
    let manual_groups: BTreeSet<String> =
        normalize_groups(column::<Vec<String>>(&row, "manual_groups")?)
            .into_iter()
            .collect();
    let oidc_groups: BTreeSet<String> =
        normalize_groups(column::<Vec<String>>(&row, "oidc_groups")?)
            .into_iter()
            .collect();
    Ok(Some((username, manual_groups, oidc_groups)))
}

fn notification_from_row(row: &sqlx::postgres::PgRow) -> RepositoryResult<UserNotificationRecord> {
    let id: uuid::Uuid = column(row, "id")?;
    let user_id: uuid::Uuid = column(row, "user_id")?;
    let kind_raw: String = column(row, "kind")?;
    let kind = NotificationKind::parse(&kind_raw).map_err(RepositoryError::corrupt(
        "Stored notification kind is invalid",
    ))?;
    let title: String = column(row, "title")?;
    let body: String = column(row, "body")?;
    let actor_id: Option<uuid::Uuid> = column(row, "actor_id")?;
    let document_id: Option<uuid::Uuid> = column(row, "document_id")?;
    let action_json: serde_json::Value = column(row, "action_json")?;
    let action: NotificationAction = serde_json::from_value(action_json).map_err(
        RepositoryError::corrupt("Stored notification action is invalid"),
    )?;
    let dedup_key: Option<String> = column(row, "dedup_key")?;
    let created_at: DateTime<Utc> = column(row, "created_at")?;
    let read_at: Option<DateTime<Utc>> = column(row, "read_at")?;
    Ok(UserNotificationRecord {
        id: id.to_string(),
        user_id: UserId::from(user_id),
        kind,
        title,
        body,
        actor_id: actor_id.map(UserId::from),
        document_id: document_id.map(DocumentId::from),
        action,
        dedup_key,
        created_at: created_at.to_rfc3339(),
        read_at: read_at.map(|ts| ts.to_rfc3339()),
    })
}

#[async_trait::async_trait]
impl UserRepository for PostgresRepository {
    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn ensure_group(&self, name: &str) -> RepositoryResult<()> {
        const CONTEXT: &str = "Failed to seed group";
        let mut transaction = self
            .pool
            .begin()
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        if name == ADMIN_GROUP {
            lock_administrators(&mut transaction)
                .await
                .map_err(RepositoryError::storage(CONTEXT))?;
        }
        sqlx::query("INSERT INTO groups (name) VALUES ($1) ON CONFLICT DO NOTHING")
            .bind(name)
            .execute(&mut *transaction)
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        if name == ADMIN_GROUP {
            ensure_admin_group_grant(&mut transaction)
                .await
                .map_err(RepositoryError::storage(CONTEXT))?;
        }
        commit_transaction(transaction)
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        if name == ADMIN_GROUP {
            self.access_cache.note_local_access_change();
        }
        self.directory_cache.invalidate_all();
        Ok(())
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn list_groups(&self) -> RepositoryResult<Vec<GroupSummary>> {
        let now = Instant::now();
        let cacheable = self.access_cache.try_cached_generation().is_some();
        let observed_seq = self.directory_cache.write_seq();
        if cacheable && let Some(cached) = self.directory_cache.get_groups(now) {
            return Ok(cached);
        }
        let groups = sqlx::query(
            "SELECT name FROM groups \
             ORDER BY CASE name WHEN 'admin' THEN 0 WHEN 'member' THEN 1 ELSE 2 END, \
                      name COLLATE \"C\" ASC",
        )
        .fetch_all(&self.pool)
        .await
        .map_err(RepositoryError::storage("Failed to list groups"))?
        .iter()
        .map(|row| Ok(GroupSummary::new(column::<String>(row, "name")?)))
        .collect::<RepositoryResult<Vec<_>>>()?;
        if cacheable && self.access_cache.try_cached_generation().is_some() {
            self.directory_cache
                .insert_groups(observed_seq, groups.clone(), Instant::now());
        }
        Ok(groups)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn create_user(&self, user: &User) -> RepositoryResult<()> {
        const CONTEXT: &str = "Failed to create user";
        let mut transaction = self
            .pool
            .begin()
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        insert_user(&mut transaction, user, &[])
            .await
            .map_err(user_write_error(CONTEXT))?;
        commit_transaction(transaction)
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        self.access_cache.note_local_access_change();
        self.directory_cache.invalidate_all();
        Ok(())
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn get_user_by_username(&self, username: &str) -> RepositoryResult<Option<User>> {
        let user = sqlx::query(concat!(
            "SELECT ",
            user_columns!(),
            " FROM users account WHERE account.username = $1 AND account.deleted_at IS NULL"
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
            " FROM users account WHERE account.id = $1 AND account.deleted_at IS NULL"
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
    async fn get_user_summaries_by_ids(
        &self,
        ids: &[UserId],
    ) -> RepositoryResult<HashMap<UserId, UserSummary>> {
        if ids.is_empty() {
            return Ok(HashMap::new());
        }
        let now = Instant::now();
        if self.access_cache.try_cached_generation().is_some()
            && let Some(cached) = self.directory_cache.get_users_by_ids(ids, false, now)
        {
            return Ok(cached);
        }
        let uuids: Vec<uuid::Uuid> = ids.iter().map(UserId::as_uuid).collect();
        let rows = sqlx::query(
            "SELECT account.id, account.username, \
                    COALESCE( \
                        ARRAY_AGG(ug.group_name ORDER BY ug.group_name COLLATE \"C\" ASC) \
                            FILTER (WHERE ug.group_name IS NOT NULL), \
                        ARRAY[]::TEXT[] \
                    ) AS groups, \
                    account.first_name, account.last_name, account.avatar_url \
             FROM users account \
             LEFT JOIN user_groups ug ON ug.user_id = account.id \
             WHERE account.id = ANY($1) AND account.deleted_at IS NULL \
             GROUP BY account.id",
        )
        .bind(&uuids)
        .fetch_all(&self.pool)
        .await
        .map_err(RepositoryError::storage("Failed to retrieve users"))?;
        let mut users = HashMap::with_capacity(rows.len());
        for row in &rows {
            let summary = user_summary_from_row(row)?;
            users.insert(summary.id, summary);
        }
        Ok(users)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn get_user_summaries_by_ids_including_deleted(
        &self,
        ids: &[UserId],
    ) -> RepositoryResult<HashMap<UserId, UserSummary>> {
        if ids.is_empty() {
            return Ok(HashMap::new());
        }
        let now = Instant::now();
        if self.access_cache.try_cached_generation().is_some()
            && let Some(cached) = self.directory_cache.get_users_by_ids(ids, true, now)
        {
            return Ok(cached);
        }
        let uuids: Vec<uuid::Uuid> = ids.iter().map(UserId::as_uuid).collect();
        let rows = sqlx::query(
            "SELECT account.id, account.username, \
                    COALESCE( \
                        ARRAY_AGG(ug.group_name ORDER BY ug.group_name COLLATE \"C\" ASC) \
                            FILTER (WHERE ug.group_name IS NOT NULL), \
                        ARRAY[]::TEXT[] \
                    ) AS groups, \
                    account.first_name, account.last_name, account.avatar_url \
             FROM users account \
             LEFT JOIN user_groups ug ON ug.user_id = account.id \
             WHERE account.id = ANY($1) \
             GROUP BY account.id",
        )
        .bind(&uuids)
        .fetch_all(&self.pool)
        .await
        .map_err(RepositoryError::storage("Failed to retrieve users"))?;
        let mut users = HashMap::with_capacity(rows.len());
        for row in &rows {
            let summary = user_summary_from_row(row)?;
            users.insert(summary.id, summary);
        }
        Ok(users)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn list_users(&self) -> RepositoryResult<Vec<UserSummary>> {
        let now = Instant::now();
        let cacheable = self.access_cache.try_cached_generation().is_some();
        if cacheable && let Some(cached) = self.directory_cache.get_users(now) {
            return Ok(cached);
        }
        Ok(self
            .list_users_including_deleted()
            .await?
            .into_iter()
            .filter(|record| record.deleted_at.is_none())
            .map(|record| record.summary)
            .collect())
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn list_users_including_deleted(&self) -> RepositoryResult<Vec<DirectoryUserRecord>> {
        let now = Instant::now();
        let cacheable = self.access_cache.try_cached_generation().is_some();
        let observed_seq = self.directory_cache.write_seq();
        if cacheable && let Some(cached) = self.directory_cache.get_all_users(now) {
            return Ok(cached);
        }
        let users = sqlx::query(
            "SELECT account.id, account.username, \
                    COALESCE( \
                        ARRAY_AGG(ug.group_name ORDER BY ug.group_name COLLATE \"C\" ASC) \
                            FILTER (WHERE ug.group_name IS NOT NULL), \
                        ARRAY[]::TEXT[] \
                    ) AS groups, \
                    account.first_name, account.last_name, account.avatar_url, \
                    account.deleted_at \
             FROM users account \
             LEFT JOIN user_groups ug ON ug.user_id = account.id \
             GROUP BY account.id \
             ORDER BY account.username ASC, account.id ASC",
        )
        .fetch_all(&self.pool)
        .await
        .map_err(RepositoryError::storage("Failed to list users"))?
        .into_iter()
        .map(|row| directory_user_record_from_row(&row))
        .collect::<RepositoryResult<Vec<_>>>()?;
        if cacheable && self.access_cache.try_cached_generation().is_some() {
            self.directory_cache
                .insert_users(observed_seq, users.clone(), Instant::now());
        }
        Ok(users)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn update_user(&self, user: &UserSummary) -> RepositoryResult<()> {
        const CONTEXT: &str = "Failed to update user";
        let groups = normalize_groups(&user.groups);
        let stays_admin = groups.iter().any(|group| group == ADMIN_GROUP);
        let mut transaction = self
            .pool
            .begin()
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        lock_administrators(&mut transaction)
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        let is_admin: Option<bool> = sqlx::query_scalar(
            "SELECT EXISTS ( \
                 SELECT 1 FROM user_groups ug \
                 WHERE ug.user_id = account.id AND ug.group_name = 'admin' \
             ) \
             FROM users account \
             WHERE account.id = $1 AND account.deleted_at IS NULL",
        )
        .bind(user.id.as_uuid())
        .fetch_optional(&mut *transaction)
        .await
        .map_err(RepositoryError::storage(CONTEXT))?;
        if let Some(true) = is_admin
            && !stays_admin
            && !another_administrator_remains(&mut transaction, user.id).await?
        {
            return refuse_last_administrator(transaction).await;
        }
        let updated = sqlx::query(
            "UPDATE users SET username = $2 \
             WHERE id = $1 AND deleted_at IS NULL",
        )
        .bind(user.id.as_uuid())
        .bind(&user.username)
        .execute(&mut *transaction)
        .await
        .map_err(user_write_error(CONTEXT))?
        .rows_affected();
        if updated > 0 {
            sqlx::query(
                "DELETE FROM user_groups \
                 WHERE user_id = $1 AND NOT (group_name = ANY($2::text[]))",
            )
            .bind(user.id.as_uuid())
            .bind(&groups)
            .execute(&mut *transaction)
            .await
            .map_err(user_write_error(CONTEXT))?;
            if !groups.is_empty() {
                sqlx::query(
                    "INSERT INTO user_groups (user_id, group_name, source) \
                     SELECT $1, group_name, 'manual' FROM unnest($2::text[]) AS group_name \
                     ON CONFLICT (user_id, group_name) DO NOTHING",
                )
                .bind(user.id.as_uuid())
                .bind(&groups)
                .execute(&mut *transaction)
                .await
                .map_err(user_write_error(CONTEXT))?;
            }
        }
        commit_transaction(transaction)
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        if updated > 0 {
            self.access_cache.note_local_access_change();
            self.session_cache.invalidate_user(user.id);
            self.directory_cache.invalidate_all();
        }
        Ok(())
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
            "SELECT EXISTS ( \
                 SELECT 1 FROM user_groups ug \
                 WHERE ug.user_id = account.id AND ug.group_name = 'admin' \
             ) \
             FROM users account \
             WHERE account.id = $1 AND account.deleted_at IS NULL",
        )
        .bind(id.as_uuid())
        .fetch_optional(&mut *transaction)
        .await
        .map_err(RepositoryError::storage(CONTEXT))?;
        let Some(is_admin) = is_admin else {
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
        commit_transaction(transaction)
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        if deleted {
            self.access_cache.note_local_access_change();
            self.session_cache.invalidate_user(id);
            self.directory_cache.invalidate_all();
        }
        Ok(deleted)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn create_group(&self, name: &str) -> RepositoryResult<bool> {
        const CONTEXT: &str = "Failed to create a group";
        let created = sqlx::query("INSERT INTO groups (name) VALUES ($1) ON CONFLICT DO NOTHING")
            .bind(name)
            .execute(&self.pool)
            .await
            .map_err(RepositoryError::storage(CONTEXT))?
            .rows_affected()
            > 0;
        if created {
            self.directory_cache.invalidate_all();
        }
        Ok(created)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn delete_group(&self, name: &str) -> RepositoryResult<GroupDeletion> {
        const CONTEXT: &str = "Failed to delete a group";
        let mut transaction = self
            .pool
            .begin()
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        lock_administrators(&mut transaction)
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        let exists = sqlx::query("SELECT name FROM groups WHERE name = $1 FOR UPDATE")
            .bind(name)
            .fetch_optional(&mut *transaction)
            .await
            .map_err(RepositoryError::storage(CONTEXT))?
            .is_some();
        if !exists {
            return Ok(GroupDeletion::NotFound);
        }
        let in_use: bool = sqlx::query_scalar(
            "SELECT EXISTS ( \
                 SELECT 1 FROM user_groups ug \
                 JOIN users account ON account.id = ug.user_id \
                 WHERE ug.group_name = $1 AND account.deleted_at IS NULL \
             ) OR EXISTS ( \
                 SELECT 1 FROM invitation_groups ig \
                 JOIN invitations inv ON inv.id = ig.invitation_id \
                 WHERE ig.group_name = $1 \
                   AND inv.used_at IS NULL AND inv.revoked_at IS NULL AND inv.expires_at > now() \
             )",
        )
        .bind(name)
        .fetch_one(&mut *transaction)
        .await
        .map_err(RepositoryError::storage(CONTEXT))?;
        if in_use {
            return Ok(GroupDeletion::InUse);
        }
        for statement in [
            "INSERT INTO user_groups (user_id, group_name) \
             SELECT ug.user_id, 'member' FROM user_groups ug \
             WHERE ug.group_name = $1 \
               AND NOT EXISTS ( \
                   SELECT 1 FROM user_groups other \
                   WHERE other.user_id = ug.user_id AND other.group_name <> $1 \
               ) \
             ON CONFLICT (user_id, group_name) DO NOTHING",
            "DELETE FROM user_groups WHERE group_name = $1",
            "INSERT INTO invitation_groups (invitation_id, group_name) \
             SELECT ig.invitation_id, 'member' FROM invitation_groups ig \
             WHERE ig.group_name = $1 \
               AND NOT EXISTS ( \
                   SELECT 1 FROM invitation_groups other \
                   WHERE other.invitation_id = ig.invitation_id AND other.group_name <> $1 \
               ) \
             ON CONFLICT (invitation_id, group_name) DO NOTHING",
            "DELETE FROM invitation_groups WHERE group_name = $1",
            "DELETE FROM access_relations WHERE subject_id = 'group:' || $1",
            "DELETE FROM groups WHERE name = $1",
        ] {
            sqlx::query(statement)
                .bind(name)
                .execute(&mut *transaction)
                .await
                .map_err(RepositoryError::storage(CONTEXT))?;
        }
        commit_transaction(transaction)
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        self.access_cache.note_local_access_change();
        self.session_cache.invalidate_all();
        self.directory_cache.invalidate_all();
        Ok(GroupDeletion::Deleted)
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
        .map_err(RepositoryError::storage("Failed to update a profile"))?;
        self.session_cache.invalidate_user(id);
        self.directory_cache.invalidate_all();
        Ok(())
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn avatar_blob_keys(&self) -> RepositoryResult<HashSet<BlobKey>> {
        let prefix = format!("{AVATAR_URL_PREFIX}%");
        let urls: Vec<String> =
            sqlx::query_scalar("SELECT avatar_url FROM users WHERE avatar_url LIKE $1")
                .bind(prefix)
                .fetch_all(&self.pool)
                .await
                .map_err(RepositoryError::storage("Failed to list avatar blob keys"))?;
        Ok(urls.iter().filter_map(|url| avatar_blob_key(url)).collect())
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn get_user_by_identity(
        &self,
        issuer: &str,
        subject: &str,
    ) -> RepositoryResult<Option<User>> {
        sqlx::query(concat!(
            "SELECT ",
            user_columns!(),
            " FROM user_identities identity \
              JOIN users account ON account.id = identity.user_id \
              WHERE identity.issuer = $1 AND identity.subject = $2 \
                AND account.deleted_at IS NULL"
        ))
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
        commit_transaction(transaction)
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        self.session_cache.invalidate_user(id);
        Ok(())
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn create_user_with_identity(
        &self,
        user: &User,
        oidc_groups: &[String],
        issuer: &str,
        subject: &str,
    ) -> RepositoryResult<()> {
        const CONTEXT: &str = "Failed to create a linked account";
        let mut transaction = self
            .pool
            .begin()
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        insert_user(&mut transaction, user, oidc_groups)
            .await
            .map_err(user_write_error(CONTEXT))?;
        insert_identity(&mut transaction, user.id, issuer, subject).await?;
        commit_transaction(transaction)
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        self.access_cache.note_local_access_change();
        self.directory_cache.invalidate_all();
        Ok(())
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn list_manual_user_groups(&self, id: UserId) -> RepositoryResult<Vec<String>> {
        let groups: Vec<String> = sqlx::query_scalar(
            "SELECT ug.group_name \
             FROM users account \
             JOIN user_groups ug ON ug.user_id = account.id \
             WHERE account.id = $1 \
               AND account.deleted_at IS NULL \
               AND (ug.source <> 'oidc' OR ug.group_name = 'member') \
             ORDER BY ug.group_name COLLATE \"C\" ASC",
        )
        .bind(id.as_uuid())
        .fetch_all(&self.pool)
        .await
        .map_err(RepositoryError::storage("Failed to load user groups"))?;
        Ok(normalize_groups(groups))
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn sync_oidc_groups(
        &self,
        id: UserId,
        oidc_groups: &[String],
        fallback_group: Option<&str>,
    ) -> RepositoryResult<Option<SyncedUserGroups>> {
        const CONTEXT: &str = "Failed to sync OIDC user groups";
        let Some((username, manual_groups, existing_oidc_groups)) =
            load_user_group_sources(&self.pool, id).await?
        else {
            return Ok(None);
        };
        let initial_plan = plan_oidc_group_sync(
            &manual_groups,
            &existing_oidc_groups,
            oidc_groups,
            fallback_group,
        );
        if !initial_plan.changed() {
            return Ok(Some(SyncedUserGroups {
                username,
                previous_groups: initial_plan.previous_groups,
                groups: initial_plan.next_groups,
                changed: false,
            }));
        }
        let mut transaction = self
            .pool
            .begin()
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        lock_administrators(&mut transaction)
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        let Some((username, manual_groups, existing_oidc_groups)) =
            load_user_group_sources(&mut *transaction, id).await?
        else {
            rollback_transaction(transaction)
                .await
                .map_err(RepositoryError::storage(CONTEXT))?;
            return Ok(None);
        };
        let plan = plan_oidc_group_sync(
            &manual_groups,
            &existing_oidc_groups,
            oidc_groups,
            fallback_group,
        );
        if !plan.changed() {
            rollback_transaction(transaction)
                .await
                .map_err(RepositoryError::storage(CONTEXT))?;
            return Ok(Some(SyncedUserGroups {
                username,
                previous_groups: plan.previous_groups,
                groups: plan.next_groups,
                changed: false,
            }));
        }
        if plan.drops_admin() && !another_administrator_remains(&mut transaction, id).await? {
            return refuse_last_administrator(transaction).await;
        }
        if !plan.to_delete.is_empty() {
            sqlx::query(
                "DELETE FROM user_groups \
                 WHERE user_id = $1 AND source = 'oidc' AND group_name = ANY($2::text[])",
            )
            .bind(id.as_uuid())
            .bind(&plan.to_delete)
            .execute(&mut *transaction)
            .await
            .map_err(user_write_error(CONTEXT))?;
        }
        if !plan.to_insert.is_empty() {
            sqlx::query(
                "INSERT INTO user_groups (user_id, group_name, source) \
                 SELECT $1, group_name, 'oidc' FROM unnest($2::text[]) AS group_name \
                 ON CONFLICT (user_id, group_name) DO NOTHING",
            )
            .bind(id.as_uuid())
            .bind(&plan.to_insert)
            .execute(&mut *transaction)
            .await
            .map_err(user_write_error(CONTEXT))?;
        }
        if plan.add_member_fallback {
            sqlx::query(
                "INSERT INTO user_groups (user_id, group_name, source) \
                 VALUES ($1, 'member', 'manual') \
                 ON CONFLICT (user_id, group_name) DO NOTHING",
            )
            .bind(id.as_uuid())
            .execute(&mut *transaction)
            .await
            .map_err(user_write_error(CONTEXT))?;
        }
        commit_transaction(transaction)
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        self.access_cache.note_local_access_change();
        self.session_cache.invalidate_user(id);
        self.directory_cache.invalidate_all();
        Ok(Some(SyncedUserGroups {
            username,
            previous_groups: plan.previous_groups,
            groups: plan.next_groups,
            changed: true,
        }))
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn list_user_favorites(
        &self,
        user_id: UserId,
    ) -> RepositoryResult<Vec<crate::ports::repository::UserFavoriteRecord>> {
        let rows = sqlx::query(
            "SELECT target_type, target_id, position \
             FROM user_favorites \
             WHERE user_id = $1 \
             ORDER BY position ASC, created_at ASC",
        )
        .bind(user_id.as_uuid())
        .fetch_all(&self.pool)
        .await
        .map_err(RepositoryError::storage("Failed to list user favorites"))?;
        rows.into_iter()
            .map(|row| {
                Ok(crate::ports::repository::UserFavoriteRecord {
                    target_type: column(&row, "target_type")?,
                    target_id: column(&row, "target_id")?,
                    position: column(&row, "position")?,
                })
            })
            .collect()
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn replace_user_favorites(
        &self,
        user_id: UserId,
        favorites: &[crate::ports::repository::UserFavoriteRecord],
    ) -> RepositoryResult<Vec<crate::ports::repository::UserFavoriteRecord>> {
        const CONTEXT: &str = "Failed to save user favorites";
        let mut transaction = self
            .pool
            .begin()
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        sqlx::query("SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))")
            .bind("user_favorites")
            .bind(user_id.as_uuid().to_string())
            .execute(&mut *transaction)
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        sqlx::query("DELETE FROM user_favorites WHERE user_id = $1")
            .bind(user_id.as_uuid())
            .execute(&mut *transaction)
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        if !favorites.is_empty() {
            let types: Vec<&str> = favorites.iter().map(|f| f.target_type.as_str()).collect();
            let ids: Vec<&str> = favorites.iter().map(|f| f.target_id.as_str()).collect();
            let positions: Vec<i32> = favorites.iter().map(|f| f.position).collect();
            sqlx::query(
                "INSERT INTO user_favorites (user_id, target_type, target_id, position) \
                 SELECT $1, entry.target_type, entry.target_id, entry.position \
                 FROM unnest($2::text[], $3::text[], $4::integer[]) \
                      AS entry(target_type, target_id, position)",
            )
            .bind(user_id.as_uuid())
            .bind(&types)
            .bind(&ids)
            .bind(&positions)
            .execute(&mut *transaction)
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        }
        commit_transaction(transaction)
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        Ok(favorites.to_vec())
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn list_user_view_preferences(
        &self,
        user_id: UserId,
    ) -> RepositoryResult<Vec<crate::ports::repository::UserViewPreferenceRecord>> {
        let rows = sqlx::query(
            "SELECT scope_key, view_mode, sort_by, sort_dir, group_by \
             FROM user_view_preferences \
             WHERE user_id = $1 \
             ORDER BY scope_key ASC",
        )
        .bind(user_id.as_uuid())
        .fetch_all(&self.pool)
        .await
        .map_err(RepositoryError::storage(
            "Failed to list user view preferences",
        ))?;
        rows.into_iter()
            .map(|row| {
                let scope_key: String = column(&row, "scope_key")?;
                let view_mode: String = column(&row, "view_mode")?;
                let sort_by: String = column(&row, "sort_by")?;
                let sort_dir: String = column(&row, "sort_dir")?;
                let group_by: String = column(&row, "group_by")?;
                crate::ports::repository::UserViewPreferenceRecord::validate_parts(
                    &scope_key, &view_mode, &sort_by, &sort_dir, &group_by,
                )
                .map_err(RepositoryError::corrupt(
                    "Stored user view preference is invalid",
                ))
            })
            .collect()
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn set_user_view_preference(
        &self,
        user_id: UserId,
        preference: &crate::ports::repository::UserViewPreferenceRecord,
    ) -> RepositoryResult<crate::ports::repository::UserViewPreferenceRecord> {
        const CONTEXT: &str = "Failed to save user view preference";
        let mut transaction = self
            .pool
            .begin()
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        sqlx::query("SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))")
            .bind("user_view_preferences")
            .bind(user_id.as_uuid().to_string())
            .execute(&mut *transaction)
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        let exists: bool = sqlx::query_scalar(
            "SELECT EXISTS ( \
                 SELECT 1 FROM user_view_preferences WHERE user_id = $1 AND scope_key = $2 \
             )",
        )
        .bind(user_id.as_uuid())
        .bind(&preference.scope_key)
        .fetch_one(&mut *transaction)
        .await
        .map_err(RepositoryError::storage(CONTEXT))?;
        if !exists {
            let count: i64 =
                sqlx::query_scalar("SELECT COUNT(*) FROM user_view_preferences WHERE user_id = $1")
                    .bind(user_id.as_uuid())
                    .fetch_one(&mut *transaction)
                    .await
                    .map_err(RepositoryError::storage(CONTEXT))?;
            if count >= i64::try_from(planrs_api::MAX_USER_VIEW_PREFERENCES).unwrap_or(500) {
                return Err(RepositoryError::InvalidCommand(format!(
                    "At most {} view preferences may be saved",
                    planrs_api::MAX_USER_VIEW_PREFERENCES
                )));
            }
        }
        sqlx::query(
            "INSERT INTO user_view_preferences \
                 (user_id, scope_key, view_mode, sort_by, sort_dir, group_by, updated_at) \
             VALUES ($1, $2, $3, $4, $5, $6, now()) \
             ON CONFLICT (user_id, scope_key) DO UPDATE SET \
                 view_mode = EXCLUDED.view_mode, \
                 sort_by = EXCLUDED.sort_by, \
                 sort_dir = EXCLUDED.sort_dir, \
                 group_by = EXCLUDED.group_by, \
                 updated_at = now()",
        )
        .bind(user_id.as_uuid())
        .bind(&preference.scope_key)
        .bind(preference.view_mode.as_str())
        .bind(preference.sort_by.as_str())
        .bind(preference.sort_dir.as_str())
        .bind(preference.group_by.as_str())
        .execute(&mut *transaction)
        .await
        .map_err(RepositoryError::storage(CONTEXT))?;
        commit_transaction(transaction)
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        Ok(preference.clone())
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn insert_user_notifications(
        &self,
        notifications: &[NewUserNotification],
    ) -> RepositoryResult<Vec<UserNotificationRecord>> {
        const CONTEXT: &str = "Failed to insert user notifications";
        if notifications.is_empty() {
            return Ok(Vec::new());
        }
        let len = notifications.len();
        let mut ids = Vec::with_capacity(len);
        let mut user_ids = Vec::with_capacity(len);
        let mut kinds = Vec::with_capacity(len);
        let mut titles = Vec::with_capacity(len);
        let mut bodies = Vec::with_capacity(len);
        let mut actor_ids: Vec<Option<uuid::Uuid>> = Vec::with_capacity(len);
        let mut document_ids: Vec<Option<uuid::Uuid>> = Vec::with_capacity(len);
        let mut target_document_ids: Vec<Option<uuid::Uuid>> = Vec::with_capacity(len);
        let mut live_check_ids = BTreeSet::new();
        let mut action_jsons: Vec<serde_json::Value> = Vec::with_capacity(len);
        let mut dedup_keys: Vec<Option<&str>> = Vec::with_capacity(len);
        let mut created_ats = Vec::with_capacity(len);
        let now = Utc::now();
        for item in notifications {
            ids.push(uuid::Uuid::now_v7());
            user_ids.push(item.user_id.as_uuid());
            kinds.push(item.kind.as_str());
            titles.push(item.title.as_str());
            bodies.push(item.body.as_str());
            actor_ids.push(item.actor_id.map(|id| id.as_uuid()));
            let doc_uuid = item.document_id.map(|id| id.as_uuid());
            if let Some(doc_uuid) = doc_uuid {
                live_check_ids.insert(doc_uuid);
            }
            document_ids.push(doc_uuid);
            let target_uuid = match &item.action {
                NotificationAction::Redirect { document_id, .. } => DocumentId::parse(document_id)
                    .ok()
                    .map(|id| id.as_uuid())
                    .filter(|target| Some(*target) != doc_uuid),
            };
            if let Some(target_uuid) = target_uuid {
                live_check_ids.insert(target_uuid);
            }
            target_document_ids.push(target_uuid);
            action_jsons.push(
                serde_json::to_value(&item.action).map_err(RepositoryError::corrupt(CONTEXT))?,
            );
            dedup_keys.push(item.dedup_key.as_deref());
            created_ats.push(item.created_at.unwrap_or(now));
        }
        let live_check_vec: Vec<uuid::Uuid> = live_check_ids.into_iter().collect();
        let rows = sqlx::query(
            "WITH locked_live AS MATERIALIZED ( \
                 SELECT document_id \
                 FROM live_documents \
                 WHERE document_id = ANY($12::uuid[]) \
                 ORDER BY document_id ASC \
                 FOR KEY SHARE \
             ) \
             INSERT INTO user_notifications \
                 (id, user_id, kind, title, body, actor_id, document_id, action_json, dedup_key, created_at) \
             SELECT entry.id, entry.user_id, entry.kind, entry.title, entry.body, \
                    entry.actor_id, entry.document_id, \
                    CASE \
                        WHEN entry.target_document_id IS NOT NULL \
                         AND entry.document_id IS NOT NULL \
                         AND NOT EXISTS ( \
                             SELECT 1 FROM locked_live td WHERE td.document_id = entry.target_document_id \
                         ) \
                            THEN jsonb_build_object('kind', 'redirect', 'document_id', entry.document_id::text) \
                        ELSE entry.action_json \
                    END, \
                    entry.dedup_key, entry.created_at \
             FROM unnest( \
                 $1::uuid[], $2::uuid[], $3::text[], $4::text[], $5::text[], \
                 $6::uuid[], $7::uuid[], $8::jsonb[], $9::text[], $10::timestamptz[], $11::uuid[] \
             ) AS entry(id, user_id, kind, title, body, actor_id, document_id, action_json, dedup_key, created_at, target_document_id) \
             WHERE entry.document_id IS NULL \
                OR EXISTS (SELECT 1 FROM locked_live ld WHERE ld.document_id = entry.document_id) \
             ON CONFLICT (user_id, dedup_key) WHERE dedup_key IS NOT NULL DO NOTHING \
             RETURNING id, user_id, kind, title, body, actor_id, document_id, action_json, dedup_key, created_at, read_at",
        )
        .bind(&ids)
        .bind(&user_ids)
        .bind(&kinds)
        .bind(&titles)
        .bind(&bodies)
        .bind(&actor_ids)
        .bind(&document_ids)
        .bind(&action_jsons)
        .bind(&dedup_keys)
        .bind(&created_ats)
        .bind(&target_document_ids)
        .bind(&live_check_vec)
        .fetch_all(&self.pool)
        .await
        .map_err(RepositoryError::storage(CONTEXT))?;
        rows.iter().map(notification_from_row).collect()
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn list_user_notifications(
        &self,
        user_id: UserId,
        before: Option<(DateTime<Utc>, uuid::Uuid)>,
        limit: usize,
    ) -> RepositoryResult<Vec<UserNotificationRecord>> {
        const CONTEXT: &str = "Failed to list user notifications";
        if limit == 0 {
            return Ok(Vec::new());
        }
        let limit_i64 = i64::try_from(limit).unwrap_or(i64::MAX);
        let rows = match before {
            Some((before_at, before_id)) => {
                sqlx::query(
                    "SELECT id, user_id, kind, title, body, actor_id, document_id, action_json, dedup_key, created_at, read_at \
                     FROM user_notifications \
                     WHERE user_id = $1 AND (created_at, id) < ($2, $3) \
                     ORDER BY created_at DESC, id DESC \
                     LIMIT $4",
                )
                .bind(user_id.as_uuid())
                .bind(before_at)
                .bind(before_id)
                .bind(limit_i64)
                .fetch_all(&self.pool)
                .await
                .map_err(RepositoryError::storage(CONTEXT))?
            }
            None => {
                sqlx::query(
                    "SELECT id, user_id, kind, title, body, actor_id, document_id, action_json, dedup_key, created_at, read_at \
                     FROM user_notifications \
                     WHERE user_id = $1 \
                     ORDER BY created_at DESC, id DESC \
                     LIMIT $2",
                )
                .bind(user_id.as_uuid())
                .bind(limit_i64)
                .fetch_all(&self.pool)
                .await
                .map_err(RepositoryError::storage(CONTEXT))?
            }
        };
        rows.iter().map(notification_from_row).collect()
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn get_notification_read_cursor(
        &self,
        user_id: UserId,
    ) -> RepositoryResult<Option<NotificationReadCursor>> {
        let row = sqlx::query(
            "SELECT read_at, notification_id \
             FROM user_notification_cursors \
             WHERE user_id = $1",
        )
        .bind(user_id.as_uuid())
        .fetch_optional(&self.pool)
        .await
        .map_err(RepositoryError::storage(
            "Failed to read notification cursor",
        ))?;
        let Some(row) = row else {
            return Ok(None);
        };
        let read_at: DateTime<Utc> = column(&row, "read_at")?;
        let notification_id: Option<String> = column(&row, "notification_id")?;
        Ok(Some(NotificationReadCursor {
            read_at: read_at.to_rfc3339(),
            notification_id,
        }))
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn advance_notification_read_cursor(
        &self,
        user_id: UserId,
        read_at: DateTime<Utc>,
        notification_id: Option<&str>,
    ) -> RepositoryResult<NotificationReadCursor> {
        let row = sqlx::query(
            "INSERT INTO user_notification_cursors (user_id, read_at, notification_id, updated_at) \
             VALUES ($1, $2, $3, now()) \
             ON CONFLICT (user_id) DO UPDATE SET \
                 read_at = CASE \
                     WHEN EXCLUDED.read_at > user_notification_cursors.read_at THEN EXCLUDED.read_at \
                     ELSE user_notification_cursors.read_at \
                 END, \
                 notification_id = CASE \
                     WHEN EXCLUDED.read_at > user_notification_cursors.read_at THEN EXCLUDED.notification_id \
                     WHEN EXCLUDED.read_at < user_notification_cursors.read_at THEN user_notification_cursors.notification_id \
                     WHEN user_notification_cursors.notification_id IS NULL OR EXCLUDED.notification_id IS NULL THEN NULL \
                     WHEN EXCLUDED.notification_id > user_notification_cursors.notification_id THEN EXCLUDED.notification_id \
                     ELSE user_notification_cursors.notification_id \
                 END, \
                 updated_at = now() \
             RETURNING read_at, notification_id",
        )
        .bind(user_id.as_uuid())
        .bind(read_at)
        .bind(notification_id)
        .fetch_one(&self.pool)
        .await
        .map_err(RepositoryError::storage(
            "Failed to save notification cursor",
        ))?;
        let saved_read_at: DateTime<Utc> = column(&row, "read_at")?;
        let saved_id: Option<String> = column(&row, "notification_id")?;
        Ok(NotificationReadCursor {
            read_at: saved_read_at.to_rfc3339(),
            notification_id: saved_id,
        })
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn mark_user_notification_read(
        &self,
        user_id: UserId,
        notification_id: uuid::Uuid,
    ) -> RepositoryResult<Option<UserNotificationRecord>> {
        let row = sqlx::query(
            "UPDATE user_notifications \
             SET read_at = COALESCE(read_at, now()) \
             WHERE user_id = $1 AND id = $2 \
             RETURNING id, user_id, kind, title, body, actor_id, document_id, action_json, dedup_key, created_at, read_at",
        )
        .bind(user_id.as_uuid())
        .bind(notification_id)
        .fetch_optional(&self.pool)
        .await
        .map_err(RepositoryError::storage(
            "Failed to mark notification as read",
        ))?;
        row.as_ref().map(notification_from_row).transpose()
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn mark_user_notification_read_by_dedup_key(
        &self,
        user_id: UserId,
        dedup_key: &str,
    ) -> RepositoryResult<Option<UserNotificationRecord>> {
        let row = sqlx::query(
            "UPDATE user_notifications \
             SET read_at = COALESCE(read_at, now()) \
             WHERE user_id = $1 AND dedup_key = $2 \
             RETURNING id, user_id, kind, title, body, actor_id, document_id, action_json, dedup_key, created_at, read_at",
        )
        .bind(user_id.as_uuid())
        .bind(dedup_key)
        .fetch_optional(&self.pool)
        .await
        .map_err(RepositoryError::storage(
            "Failed to mark notification as read",
        ))?;
        row.as_ref().map(notification_from_row).transpose()
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn list_user_notifications_by_dedup_keys(
        &self,
        user_id: UserId,
        dedup_keys: &[String],
    ) -> RepositoryResult<Vec<UserNotificationRecord>> {
        if dedup_keys.is_empty() {
            return Ok(Vec::new());
        }
        let rows = sqlx::query(
            "SELECT id, user_id, kind, title, body, actor_id, document_id, action_json, dedup_key, created_at, read_at \
             FROM user_notifications \
             WHERE user_id = $1 AND dedup_key = ANY($2::text[])",
        )
        .bind(user_id.as_uuid())
        .bind(dedup_keys)
        .fetch_all(&self.pool)
        .await
        .map_err(RepositoryError::storage(
            "Failed to query user notifications by dedup key",
        ))?;
        rows.iter().map(notification_from_row).collect()
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn mark_recurring_task_notifications_read(
        &self,
        document_id: DocumentId,
        task_ids: &[String],
        dismissed_at: DateTime<Utc>,
    ) -> RepositoryResult<Vec<UserNotificationRecord>> {
        if task_ids.is_empty() {
            return Ok(Vec::new());
        }
        let rows = sqlx::query(
            "WITH updated AS ( \
                 UPDATE user_notifications \
                 SET read_at = COALESCE(read_at, $3) \
                 WHERE document_id = $1 \
                   AND kind = 'recurring_task_due' \
                   AND read_at IS NULL \
                   AND action_json->>'block_id' = ANY($2::text[]) \
                 RETURNING id, user_id, kind, title, body, actor_id, document_id, action_json, dedup_key, created_at, read_at \
             ) \
             SELECT id, user_id, kind, title, body, actor_id, document_id, action_json, dedup_key, created_at, read_at \
             FROM updated \
             UNION ALL \
             SELECT id, user_id, kind, title, body, actor_id, document_id, action_json, dedup_key, created_at, read_at \
             FROM user_notifications \
             WHERE document_id = $1 \
               AND kind = 'recurring_task_due' \
               AND action_json->>'block_id' = ANY($2::text[]) \
               AND read_at = $3",
        )
        .bind(document_id.as_uuid())
        .bind(task_ids)
        .bind(dismissed_at)
        .fetch_all(&self.pool)
        .await
        .map_err(RepositoryError::storage(
            "Failed to dismiss recurring task notifications",
        ))?;
        rows.iter().map(notification_from_row).collect()
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn get_vapid_key(&self) -> RepositoryResult<Option<VapidKeyRecord>> {
        let row = sqlx::query(
            "SELECT private_key_pkcs8, public_key \
             FROM push_vapid_keys \
             WHERE id = 1",
        )
        .fetch_optional(&self.pool)
        .await
        .map_err(RepositoryError::storage("Failed to load VAPID key"))?;
        let Some(row) = row else {
            return Ok(None);
        };
        Ok(Some(VapidKeyRecord {
            private_key_pkcs8: column(&row, "private_key_pkcs8")?,
            public_key: column(&row, "public_key")?,
        }))
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn insert_vapid_key_if_absent(
        &self,
        key: &VapidKeyRecord,
    ) -> RepositoryResult<VapidKeyRecord> {
        sqlx::query(
            "INSERT INTO push_vapid_keys (id, private_key_pkcs8, public_key) \
             VALUES (1, $1, $2) \
             ON CONFLICT (id) DO NOTHING",
        )
        .bind(&key.private_key_pkcs8)
        .bind(&key.public_key)
        .execute(&self.pool)
        .await
        .map_err(RepositoryError::storage("Failed to store VAPID key"))?;
        let row = sqlx::query(
            "SELECT private_key_pkcs8, public_key \
             FROM push_vapid_keys \
             WHERE id = 1",
        )
        .fetch_one(&self.pool)
        .await
        .map_err(RepositoryError::storage("Failed to load stored VAPID key"))?;
        Ok(VapidKeyRecord {
            private_key_pkcs8: column(&row, "private_key_pkcs8")?,
            public_key: column(&row, "public_key")?,
        })
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn upsert_push_subscription(&self, sub: &PushSubscriptionInput) -> RepositoryResult<()> {
        let mut transaction = self.pool.begin().await.map_err(RepositoryError::storage(
            "Failed to start push subscription transaction",
        ))?;
        sqlx::query(
            "INSERT INTO user_push_subscriptions (id, user_id, endpoint, p256dh, auth, user_agent) \
             VALUES ($1, $2, $3, $4, $5, $6) \
             ON CONFLICT (endpoint) DO UPDATE SET \
                 user_id = EXCLUDED.user_id, \
                 p256dh = EXCLUDED.p256dh, \
                 auth = EXCLUDED.auth, \
                 user_agent = EXCLUDED.user_agent, \
                 updated_at = now()",
        )
        .bind(uuid::Uuid::now_v7())
        .bind(sub.user_id.as_uuid())
        .bind(&sub.endpoint)
        .bind(&sub.p256dh)
        .bind(&sub.auth)
        .bind(&sub.user_agent)
        .execute(&mut *transaction)
        .await
        .map_err(RepositoryError::storage(
            "Failed to store push subscription",
        ))?;
        sqlx::query(
            "DELETE FROM user_push_subscriptions \
             WHERE user_id = $1 \
               AND id NOT IN ( \
                   SELECT id FROM user_push_subscriptions \
                   WHERE user_id = $1 \
                   ORDER BY updated_at DESC, id DESC \
                   LIMIT 20 \
               )",
        )
        .bind(sub.user_id.as_uuid())
        .execute(&mut *transaction)
        .await
        .map_err(RepositoryError::storage(
            "Failed to prune excess push subscriptions",
        ))?;
        commit_transaction(transaction)
            .await
            .map_err(RepositoryError::storage(
                "Failed to commit push subscription",
            ))
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn delete_push_subscription(
        &self,
        user_id: UserId,
        endpoint: &str,
    ) -> RepositoryResult<bool> {
        let deleted = sqlx::query(
            "DELETE FROM user_push_subscriptions \
             WHERE user_id = $1 AND endpoint = $2",
        )
        .bind(user_id.as_uuid())
        .bind(endpoint)
        .execute(&self.pool)
        .await
        .map_err(RepositoryError::storage(
            "Failed to delete push subscription",
        ))?;
        Ok(deleted.rows_affected() > 0)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn delete_push_subscription_by_endpoint(&self, endpoint: &str) -> RepositoryResult<bool> {
        let deleted = sqlx::query(
            "DELETE FROM user_push_subscriptions \
             WHERE endpoint = $1",
        )
        .bind(endpoint)
        .execute(&self.pool)
        .await
        .map_err(RepositoryError::storage(
            "Failed to remove expired push subscription",
        ))?;
        Ok(deleted.rows_affected() > 0)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn list_user_push_subscriptions(
        &self,
        user_id: UserId,
    ) -> RepositoryResult<Vec<PushSubscriptionRecord>> {
        let rows = sqlx::query(
            "SELECT id, user_id, endpoint, p256dh, auth, user_agent, updated_at \
             FROM user_push_subscriptions \
             WHERE user_id = $1 \
             ORDER BY updated_at DESC, id DESC",
        )
        .bind(user_id.as_uuid())
        .fetch_all(&self.pool)
        .await
        .map_err(RepositoryError::storage(
            "Failed to load push subscriptions",
        ))?;
        rows.into_iter()
            .map(|row| {
                Ok(PushSubscriptionRecord {
                    id: column(&row, "id")?,
                    user_id: UserId::from(column::<uuid::Uuid>(&row, "user_id")?),
                    endpoint: column(&row, "endpoint")?,
                    p256dh: column(&row, "p256dh")?,
                    auth: column(&row, "auth")?,
                    user_agent: column(&row, "user_agent")?,
                    updated_at: column(&row, "updated_at")?,
                })
            })
            .collect()
    }
}

#[async_trait::async_trait]
impl OnboardingRepository for PostgresRepository {
    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn is_onboarding_complete(&self) -> RepositoryResult<bool> {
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
    async fn create_first_account(
        &self,
        user: &User,
        identity: Option<(&str, &str)>,
    ) -> RepositoryResult<bool> {
        let mut transaction = self.pool.begin().await.map_err(RepositoryError::storage(
            "Failed to start onboarding transaction",
        ))?;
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
            rollback_transaction(transaction)
                .await
                .map_err(RepositoryError::storage("Failed to roll back onboarding"))?;
            return Ok(false);
        }
        insert_user(&mut transaction, user, &[])
            .await
            .map_err(user_write_error("Failed to create onboarding user"))?;
        if let Some((issuer, subject)) = identity {
            insert_identity(&mut transaction, user.id, issuer, subject).await?;
        }
        commit_transaction(transaction)
            .await
            .map_err(RepositoryError::storage("Failed to commit onboarding"))?;
        self.access_cache.note_local_access_change();
        self.directory_cache.invalidate_all();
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
        groups: &[String],
        username: Option<&str>,
        username_pinned: bool,
        created_by: UserId,
        expires_at: DateTime<Utc>,
    ) -> RepositoryResult<Invitation> {
        const CONTEXT: &str = "Failed to create invitation";
        let groups = normalize_groups(groups);
        let mut transaction = self
            .pool
            .begin()
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        let row = sqlx::query(
            "INSERT INTO invitations \
                (id, code_hash, username, username_pinned, created_by, expires_at) \
             VALUES ($1, $2, $3, $4, $5, $6) \
             RETURNING id, ARRAY[]::TEXT[] AS groups, username, username_pinned, created_by, \
                       created_at, expires_at, used_at, used_by, revoked_at, archived_at",
        )
        .bind(id.as_uuid())
        .bind(code_hash)
        .bind(username)
        .bind(username_pinned)
        .bind(created_by.as_uuid())
        .bind(expires_at)
        .fetch_one(&mut *transaction)
        .await
        .map_err(RepositoryError::storage(CONTEXT))?;
        if !groups.is_empty() {
            sqlx::query(
                "INSERT INTO invitation_groups (invitation_id, group_name) \
                 SELECT $1, group_name FROM unnest($2::text[]) AS group_name \
                 ON CONFLICT (invitation_id, group_name) DO NOTHING",
            )
            .bind(id.as_uuid())
            .bind(&groups)
            .execute(&mut *transaction)
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        }
        commit_transaction(transaction)
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        let mut invitation = invitation_from_row(&row)?;
        invitation.groups = groups;
        Ok(invitation)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn list_invitations(&self) -> RepositoryResult<Vec<Invitation>> {
        let rows = sqlx::query(concat!(
            "SELECT ",
            invitation_columns!(),
            " FROM invitations inv WHERE inv.archived_at IS NULL ORDER BY inv.created_at DESC"
        ))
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
        let row = sqlx::query(concat!(
            "SELECT ",
            invitation_columns!(),
            " FROM invitations inv WHERE inv.code_hash = $1"
        ))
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
            "UPDATE invitations inv SET used_at = now(), used_by = $2 \
             WHERE inv.code_hash = $1 AND inv.used_at IS NULL AND inv.revoked_at IS NULL \
               AND inv.expires_at > now() \
             RETURNING inv.id, \
                       COALESCE(ARRAY(SELECT ig.group_name FROM invitation_groups ig \
                                      WHERE ig.invitation_id = inv.id ORDER BY ig.group_name COLLATE \"C\" ASC), \
                                ARRAY[]::TEXT[]) AS groups, \
                       inv.username, inv.username_pinned, inv.created_by, inv.created_at, \
                       inv.expires_at, inv.used_at, inv.used_by, inv.revoked_at, inv.archived_at",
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
            rollback_transaction(transaction)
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
        sqlx::query("DELETE FROM sessions WHERE user_id = $1 AND token_hash IS DISTINCT FROM $2")
            .bind(user_id.as_uuid())
            .bind(keep_session)
            .execute(&mut *transaction)
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        commit_transaction(transaction)
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        self.session_cache.invalidate_user(user_id);
        Ok(true)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn get_session_user(&self, token_hash: &str) -> RepositoryResult<Option<User>> {
        let cached_generation = self.access_cache.try_cached_generation();
        if let Some(generation) = cached_generation
            && let Some(user) =
                self.session_cache
                    .get(token_hash, generation, Utc::now(), Instant::now())
        {
            return Ok(Some(user));
        }
        let observed_seq = self.session_cache.write_seq();
        let row = sqlx::query(concat!(
            "SELECT ",
            user_columns!(),
            ", session.expires_at \
              FROM sessions session \
              JOIN users account ON account.id = session.user_id \
              WHERE session.token_hash = $1 AND session.expires_at > now() \
                AND account.deleted_at IS NULL \
                AND session.password_hash = account.password_hash"
        ))
        .bind(token_hash)
        .fetch_optional(&self.pool)
        .await
        .map_err(RepositoryError::storage("Failed to recover session"))?;
        let Some(row) = row else {
            return Ok(None);
        };
        let expires_at: DateTime<Utc> = column(&row, "expires_at")?;
        let user = user_from_row(&row)?;
        if let Some(generation) = cached_generation
            && self.access_cache.try_cached_generation() == Some(generation)
        {
            self.session_cache.insert(
                observed_seq,
                token_hash,
                user.clone(),
                expires_at,
                generation,
                Instant::now(),
            );
        }
        Ok(Some(user))
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn delete_session(&self, token_hash: &str) -> RepositoryResult<bool> {
        let deleted = sqlx::query("DELETE FROM sessions WHERE token_hash = $1")
            .bind(token_hash)
            .execute(&self.pool)
            .await
            .map(|result| result.rows_affected() > 0)
            .map_err(RepositoryError::storage("Failed to delete session"))?;
        self.session_cache.invalidate_token(token_hash);
        Ok(deleted)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn delete_user_sessions(&self, user_id: UserId) -> RepositoryResult<u64> {
        let deleted = sqlx::query("DELETE FROM sessions WHERE user_id = $1")
            .bind(user_id.as_uuid())
            .execute(&self.pool)
            .await
            .map(|result| result.rows_affected())
            .map_err(RepositoryError::storage(
                "Failed to invalidate user sessions",
            ))?;
        self.session_cache.invalidate_user(user_id);
        Ok(deleted)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn purge_expired_sessions(&self) -> RepositoryResult<u64> {
        let purged = sqlx::query(
            "DELETE FROM sessions session USING users account \
             WHERE account.id = session.user_id \
               AND (session.expires_at <= now() \
                    OR session.password_hash <> account.password_hash)",
        )
        .execute(&self.pool)
        .await
        .map(|result| result.rows_affected())
        .map_err(RepositoryError::storage("Failed to purge expired sessions"))?;
        if purged > 0 {
            self.session_cache.invalidate_all();
        }
        Ok(purged)
    }
}

#[cfg(test)]
mod session_cache_tests {
    use std::time::{Duration, Instant};

    use chrono::Utc;

    use super::{
        DIRECTORY_CACHE_TTL, DirectoryCache, MAX_SESSION_CACHE_ENTRIES, SESSION_CACHE_TTL,
        SessionCache,
    };
    use crate::ports::repository::{DirectoryUserRecord, GroupSummary, User};

    #[test]
    fn session_cache_evicts_on_invalidation_generation_and_expiry() {
        let cache = SessionCache::default();
        let alice = User::new("alice".to_string(), "h1".to_string());
        let bob = User::new("bob".to_string(), "h2".to_string());
        let now_utc = Utc::now();
        let future = now_utc + chrono::Duration::hours(1);
        let now_inst = Instant::now();

        let seq = cache.write_seq();
        cache.insert(seq, "tok-a", alice.clone(), future, 5, now_inst);
        cache.insert(seq, "tok-b", bob.clone(), future, 5, now_inst);

        assert_eq!(
            cache.get("tok-a", 5, now_utc, now_inst).map(|u| u.id),
            Some(alice.id)
        );
        assert!(cache.get("tok-a", 6, now_utc, now_inst).is_none());

        let seq2 = cache.write_seq();
        cache.insert(seq2, "tok-a", alice.clone(), future, 6, now_inst);
        assert!(
            cache
                .get("tok-a", 6, future + chrono::Duration::seconds(1), now_inst)
                .is_none()
        );

        let seq3 = cache.write_seq();
        cache.insert(seq3, "tok-a", alice.clone(), future, 6, now_inst);
        assert!(
            cache
                .get(
                    "tok-a",
                    6,
                    now_utc,
                    now_inst + SESSION_CACHE_TTL + Duration::from_secs(1),
                )
                .is_none()
        );

        let seq4 = cache.write_seq();
        cache.insert(seq4, "tok-a", alice.clone(), future, 6, now_inst);
        cache.insert(seq4, "tok-b", bob.clone(), future, 6, now_inst);
        cache.invalidate_user(alice.id);
        assert!(cache.get("tok-a", 6, now_utc, now_inst).is_none());
        assert_eq!(
            cache.get("tok-b", 6, now_utc, now_inst).map(|u| u.id),
            Some(bob.id)
        );

        cache.insert(seq4, "tok-a", alice, future, 6, now_inst);
        assert!(cache.get("tok-a", 6, now_utc, now_inst).is_none());
    }

    #[test]
    fn session_cache_stays_bounded() {
        let cache = SessionCache::default();
        let now_utc = Utc::now();
        let future = now_utc + chrono::Duration::hours(1);
        let start = Instant::now();
        let seq = cache.write_seq();
        for idx in 0..(MAX_SESSION_CACHE_ENTRIES + 32) {
            let user = User::new(format!("u{idx}"), "h".to_string());
            cache.insert(
                seq,
                &format!("tok-{idx}"),
                user,
                future,
                1,
                start + Duration::from_micros(idx as u64),
            );
        }
        assert!(cache.lock_entries().len() <= MAX_SESSION_CACHE_ENTRIES);
    }

    #[test]
    fn directory_cache_evicts_on_invalidation_and_expiry() {
        let cache = DirectoryCache::default();
        let alice = User::new("alice".to_string(), "h1".to_string()).summary();
        let bob = User::new("bob".to_string(), "h2".to_string()).summary();
        let now = Instant::now();

        let seq = cache.write_seq();
        let alice_record = DirectoryUserRecord {
            summary: alice.clone(),
            deleted_at: None,
        };
        let bob_record = DirectoryUserRecord {
            summary: bob.clone(),
            deleted_at: Some(Utc::now()),
        };
        cache.insert_users(seq, vec![alice_record.clone(), bob_record], now);
        cache.insert_groups(
            seq,
            vec![GroupSummary {
                name: "admin".to_string(),
                builtin: true,
            }],
            now,
        );

        assert_eq!(cache.get_users(now).map(|v| v.len()), Some(1));
        assert_eq!(cache.get_all_users(now).map(|v| v.len()), Some(2));
        assert_eq!(cache.get_groups(now).map(|v| v.len()), Some(1));
        let active_by_id = cache
            .get_users_by_ids(&[alice.id, bob.id], false, now)
            .unwrap();
        assert_eq!(active_by_id.len(), 1);
        assert_eq!(active_by_id[&alice.id].username, "alice");
        let all_by_id = cache
            .get_users_by_ids(&[alice.id, bob.id], true, now)
            .unwrap();
        assert_eq!(all_by_id.len(), 2);
        assert_eq!(all_by_id[&bob.id].username, "bob");

        cache.invalidate_all();
        assert!(cache.get_users(now).is_none());
        assert!(cache.get_all_users(now).is_none());
        assert!(cache.get_groups(now).is_none());
        assert!(cache.get_users_by_ids(&[alice.id], false, now).is_none());

        cache.insert_users(seq, vec![alice_record.clone()], now);
        assert!(cache.get_users(now).is_none());

        let seq2 = cache.write_seq();
        cache.insert_users(seq2, vec![alice_record], now);
        assert!(
            cache
                .get_users(now + DIRECTORY_CACHE_TTL + Duration::from_secs(1))
                .is_none()
        );
    }
}
