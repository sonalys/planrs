use std::{
    collections::{BTreeMap, HashMap, hash_map::Entry},
    sync::{Arc, Mutex},
    time::Instant,
};

use chrono::{DateTime, Utc};
use serde_json::Value;
use sqlx::{
    PgPool, Row,
    migrate::Migrator,
    postgres::{PgPoolOptions, PgRow},
    types::Json,
};
use uuid::Uuid;

use crate::{
    crdt::CrdtDocument,
    ports::repository::{
        AccessRelation, AccessRepository, DocumentActivity, DocumentBatchEntry, DocumentBatchError,
        DocumentBatchSource, DocumentBatchWriter, DocumentId, DocumentRepository,
        DocumentSectionChange, DocumentSummary, DocumentUpdate, Invitation, InvitationId,
        InvitationRepository, LoadedDocument, OnboardingRepository, PlannedDocument, RoleSummary,
        SessionRepository, SubjectId, User, UserDocumentActivity, UserId, UserRepository,
        UserSummary, clone_properties, plan_batch_document,
    },
};

static MIGRATOR: Migrator = sqlx::migrate!("./migrations");

/// Rewriting the full CRDT snapshot on each update is O(document size) per
/// keystroke. Materialize it every this many updates instead and replay the
/// bounded tail when loading.
const SNAPSHOT_INTERVAL: u32 = 32;
/// Bounded in-process cache of decoded CRDT documents used while appending.
const DOCUMENT_CACHE_CAPACITY: usize = 128;

struct CachedDocument {
    document: CrdtDocument,
    event_id: i64,
    since_snapshot: u32,
    last_used: Instant,
}

#[derive(Default)]
struct DocumentCache {
    entries: HashMap<DocumentId, CachedDocument>,
}

impl DocumentCache {
    fn store(&mut self, id: DocumentId, mut entry: CachedDocument) {
        entry.last_used = Instant::now();
        if self.entries.len() >= DOCUMENT_CACHE_CAPACITY
            && !self.entries.contains_key(&id)
            && let Some(oldest) = self
                .entries
                .iter()
                .min_by_key(|(_, entry)| entry.last_used)
                .map(|(id, _)| *id)
        {
            self.entries.remove(&oldest);
        }
        self.entries.insert(id, entry);
    }
}

#[derive(Clone)]
pub struct PostgresRepository {
    pool: PgPool,
    documents: Arc<Mutex<DocumentCache>>,
}

impl PostgresRepository {
    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    pub async fn connect(database_url: &str) -> Result<Self, sqlx::Error> {
        for attempt in 1..=30 {
            match PgPoolOptions::new()
                .max_connections(10)
                .connect(database_url)
                .await
            {
                Ok(pool) => {
                    return Ok(Self {
                        pool,
                        documents: Arc::new(Mutex::new(DocumentCache::default())),
                    });
                }
                Err(error) if attempt < 30 => {
                    tracing::warn!(attempt, %error, "PostgreSQL connection failed; retrying");
                    tokio::time::sleep(std::time::Duration::from_secs(1)).await;
                }
                Err(error) => return Err(error),
            }
        }
        unreachable!()
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    pub async fn migrate(&self) -> Result<(), sqlx::migrate::MigrateError> {
        MIGRATOR.run(&self.pool).await
    }
}

#[async_trait::async_trait]
impl UserRepository for PostgresRepository {
    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn ensure_role(&self, name: &str, is_admin: bool) -> Result<(), String> {
        sqlx::query(
            "INSERT INTO roles (name, is_admin) VALUES ($1, $2) \
             ON CONFLICT (name) DO UPDATE SET is_admin = EXCLUDED.is_admin",
        )
        .bind(name)
        .bind(is_admin)
        .execute(&self.pool)
        .await
        .map(|_| ())
        .map_err(|error| format!("Failed to seed role: {error}"))
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn list_roles(&self) -> Result<Vec<RoleSummary>, String> {
        let roles =
            sqlx::query("SELECT name, is_admin FROM roles ORDER BY is_admin DESC, name ASC")
                .fetch_all(&self.pool)
                .await
                .map_err(|error| format!("Failed to list roles: {error}"))?
                .into_iter()
                .map(|row| RoleSummary {
                    name: row.get("name"),
                    is_admin: row.get("is_admin"),
                })
                .collect();
        Ok(roles)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn create_user(&self, user: &User) -> Result<(), String> {
        sqlx::query("INSERT INTO users (id, username, password_hash, role) VALUES ($1, $2, $3, $4)")
            .bind(user.id.as_uuid())
            .bind(&user.username)
            .bind(&user.password_hash)
            .bind(&user.role)
            .execute(&self.pool)
            .await
            .map(|_| ())
            .map_err(|error| {
                if error
                    .as_database_error()
                    .and_then(|error| error.code())
                    .as_deref()
                    == Some("23505")
                {
                    "Username already exists".to_string()
                } else {
                    format!("Failed to create user: {error}")
                }
            })
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn get_user_by_username(&self, username: &str) -> Result<Option<User>, String> {
        let user = sqlx::query(
            "SELECT id, username, password_hash, role FROM users \
             WHERE username = $1 AND deleted_at IS NULL",
        )
        .bind(username)
        .fetch_optional(&self.pool)
        .await
        .map_err(|error| format!("Failed to retrieve user: {error}"))?
        .map(|row| user_from_row(&row))
        .transpose()?;
        Ok(user)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn get_user_by_id(&self, id: UserId) -> Result<Option<User>, String> {
        let user = sqlx::query(
            "SELECT id, username, password_hash, role FROM users \
             WHERE id = $1 AND deleted_at IS NULL",
        )
        .bind(id.as_uuid())
        .fetch_optional(&self.pool)
        .await
        .map_err(|error| format!("Failed to retrieve user: {error}"))?
        .map(|row| user_from_row(&row))
        .transpose()?;
        Ok(user)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn list_users(&self) -> Result<Vec<UserSummary>, String> {
        let users = sqlx::query(
            "SELECT id, username, role FROM users \
             WHERE deleted_at IS NULL ORDER BY username ASC",
        )
        .fetch_all(&self.pool)
        .await
        .map_err(|error| format!("Failed to list users: {error}"))?
        .into_iter()
        .map(|row| user_summary_from_row(&row))
        .collect::<Result<Vec<_>, String>>()?;
        Ok(users)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn update_user(&self, user: &User) -> Result<(), String> {
        sqlx::query(
            "UPDATE users SET username = $2, password_hash = $3, role = $4 \
             WHERE id = $1 AND deleted_at IS NULL",
        )
        .bind(user.id.as_uuid())
        .bind(&user.username)
        .bind(&user.password_hash)
        .bind(&user.role)
        .execute(&self.pool)
        .await
        .map(|_| ())
        .map_err(|error| {
            if error
                .as_database_error()
                .and_then(|error| error.code())
                .as_deref()
                == Some("23505")
            {
                "Username already exists".to_string()
            } else {
                format!("Failed to update user: {error}")
            }
        })
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn soft_delete_user(&self, id: UserId, actor_id: UserId) -> Result<bool, String> {
        sqlx::query(
            "UPDATE users SET deleted_at = now(), deleted_by = $2 \
             WHERE id = $1 AND deleted_at IS NULL",
        )
        .bind(id.as_uuid())
        .bind(actor_id.as_uuid())
        .execute(&self.pool)
        .await
        .map(|result| result.rows_affected() > 0)
        .map_err(|error| format!("Failed to soft-delete user: {error}"))
    }
}

#[async_trait::async_trait]
impl AccessRepository for PostgresRepository {
    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn list_object_relations(
        &self,
        object_type: &str,
        object_id: &str,
    ) -> Result<Vec<AccessRelation>, String> {
        let relations = sqlx::query(
            "SELECT subject_id, object_type, object_id, relation \
             FROM access_relations WHERE object_type = $1 AND object_id = $2 \
             ORDER BY subject_id ASC",
        )
        .bind(object_type)
        .bind(object_id)
        .fetch_all(&self.pool)
        .await
        .map_err(|error| format!("Failed to list access relations: {error}"))?
        .into_iter()
        .map(|row| access_relation_from_row(&row))
        .collect::<Result<Vec<_>, String>>()?;
        Ok(relations)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn list_object_relations_for(
        &self,
        object_type: &str,
        object_ids: &[String],
    ) -> Result<Vec<AccessRelation>, String> {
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
        .map_err(|error| format!("Failed to list access relations: {error}"))?
        .into_iter()
        .map(|row| access_relation_from_row(&row))
        .collect::<Result<Vec<_>, String>>()?;
        Ok(relations)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn list_subject_relations(
        &self,
        subject_id: &SubjectId,
    ) -> Result<Vec<AccessRelation>, String> {
        let relations = sqlx::query(
            "SELECT subject_id, object_type, object_id, relation \
             FROM access_relations WHERE subject_id = $1 \
             ORDER BY object_type, object_id",
        )
        .bind(subject_id.as_str())
        .fetch_all(&self.pool)
        .await
        .map_err(|error| format!("Failed to list access relations: {error}"))?
        .into_iter()
        .map(|row| access_relation_from_row(&row))
        .collect::<Result<Vec<_>, String>>()?;
        Ok(relations)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn get_relation(
        &self,
        subject_id: &SubjectId,
        object_type: &str,
        object_id: &str,
    ) -> Result<Option<String>, String> {
        sqlx::query_scalar::<_, String>(
            "SELECT relation FROM access_relations \
             WHERE subject_id = $1 AND object_type = $2 AND object_id = $3",
        )
        .bind(subject_id.as_str())
        .bind(object_type)
        .bind(object_id)
        .fetch_optional(&self.pool)
        .await
        .map_err(|error| format!("Failed to load access relation: {error}"))
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn list_workspace_member_ids(
        &self,
        workspace_folder: &str,
    ) -> Result<Vec<UserId>, String> {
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
        .map_err(|error| format!("Failed to list workspace members: {error}"))?;
        rows.into_iter()
            .map(|row| {
                let value: String = row.get("subject_id");
                UserId::parse(&value)
                    .map_err(|error| format!("Invalid workspace member id: {error}"))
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
    ) -> Result<(), String> {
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
        .map_err(|error| format!("Failed to set access relation: {error}"))
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn transfer_owner(
        &self,
        object_type: &str,
        object_id: &str,
        subject_id: &SubjectId,
    ) -> Result<(), String> {
        let mut transaction = self
            .pool
            .begin()
            .await
            .map_err(|error| format!("Failed to start owner transfer: {error}"))?;
        sqlx::query(
            "DELETE FROM access_relations \
             WHERE object_type = $1 AND object_id = $2 AND relation = 'owner'",
        )
        .bind(object_type)
        .bind(object_id)
        .execute(&mut *transaction)
        .await
        .map_err(|error| format!("Failed to clear previous owner: {error}"))?;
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
        .map_err(|error| format!("Failed to set the new owner: {error}"))?;
        transaction
            .commit()
            .await
            .map_err(|error| format!("Failed to commit owner transfer: {error}"))
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn delete_relation(
        &self,
        subject_id: &SubjectId,
        object_type: &str,
        object_id: &str,
    ) -> Result<bool, String> {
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
        .map_err(|error| format!("Failed to delete access relation: {error}"))
    }
}

#[async_trait::async_trait]
impl OnboardingRepository for PostgresRepository {
    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn is_onboarding_complete(&self) -> Result<bool, String> {
        // Any account, including a soft-deleted one, means this workspace was
        // already bootstrapped. Setup must not be re-opened anonymously just
        // because every account was deleted out of band.
        sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM users)")
            .fetch_one(&self.pool)
            .await
            .map_err(|error| format!("Failed to check onboarding status: {error}"))
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn create_initial_admin(&self, user: &User) -> Result<bool, String> {
        let mut transaction = self
            .pool
            .begin()
            .await
            .map_err(|error| format!("Failed to start onboarding transaction: {error}"))?;
        // Serialize concurrent first-visitor requests. Only one may create the
        // administrator, even when they submit at the same time.
        sqlx::query("SELECT pg_advisory_xact_lock(4242424242)")
            .execute(&mut *transaction)
            .await
            .map_err(|error| format!("Failed to lock onboarding: {error}"))?;
        let exists: bool = sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM users)")
            .fetch_one(&mut *transaction)
            .await
            .map_err(|error| format!("Failed to check onboarding status: {error}"))?;
        if exists {
            transaction
                .rollback()
                .await
                .map_err(|error| format!("Failed to roll back onboarding: {error}"))?;
            return Ok(false);
        }
        sqlx::query(
            "INSERT INTO users (id, username, password_hash, role) VALUES ($1, $2, $3, $4)",
        )
        .bind(user.id.as_uuid())
        .bind(&user.username)
        .bind(&user.password_hash)
        .bind(&user.role)
        .execute(&mut *transaction)
        .await
        .map_err(|error| {
            if error
                .as_database_error()
                .and_then(|error| error.code())
                .as_deref()
                == Some("23505")
            {
                "Username already exists".to_string()
            } else {
                format!("Failed to create onboarding user: {error}")
            }
        })?;
        transaction
            .commit()
            .await
            .map_err(|error| format!("Failed to commit onboarding: {error}"))?;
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
    ) -> Result<Invitation, String> {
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
        .map_err(|error| format!("Failed to create invitation: {error}"))?;
        invitation_from_row(&row)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn list_invitations(&self) -> Result<Vec<Invitation>, String> {
        let rows = sqlx::query(
            "SELECT id, role, username, username_pinned, created_by, created_at, expires_at, \
                    used_at, used_by, revoked_at, archived_at \
             FROM invitations WHERE archived_at IS NULL ORDER BY created_at DESC",
        )
        .fetch_all(&self.pool)
        .await
        .map_err(|error| format!("Failed to list invitations: {error}"))?;
        rows.iter().map(invitation_from_row).collect()
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn find_invitation_by_code(&self, code_hash: &str) -> Result<Option<Invitation>, String> {
        let row = sqlx::query(
            "SELECT id, role, username, username_pinned, created_by, created_at, expires_at, \
                    used_at, used_by, revoked_at, archived_at \
             FROM invitations WHERE code_hash = $1",
        )
        .bind(code_hash)
        .fetch_optional(&self.pool)
        .await
        .map_err(|error| format!("Failed to load invitation: {error}"))?;
        row.as_ref().map(invitation_from_row).transpose()
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn consume_invitation(
        &self,
        code_hash: &str,
        user_id: UserId,
    ) -> Result<Option<Invitation>, String> {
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
        .map_err(|error| format!("Failed to consume invitation: {error}"))?;
        row.as_ref().map(invitation_from_row).transpose()
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn revoke_invitation(&self, id: InvitationId) -> Result<bool, String> {
        sqlx::query(
            "UPDATE invitations SET revoked_at = now() \
             WHERE id = $1 AND used_at IS NULL AND revoked_at IS NULL \
               AND expires_at > now()",
        )
        .bind(id.as_uuid())
        .execute(&self.pool)
        .await
        .map(|result| result.rows_affected() > 0)
        .map_err(|error| format!("Failed to revoke invitation: {error}"))
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn archive_invitation(&self, id: InvitationId) -> Result<bool, String> {
        sqlx::query(
            "UPDATE invitations SET archived_at = now() \
             WHERE id = $1 AND archived_at IS NULL",
        )
        .bind(id.as_uuid())
        .execute(&self.pool)
        .await
        .map(|result| result.rows_affected() > 0)
        .map_err(|error| format!("Failed to archive invitation: {error}"))
    }
}

fn invitation_from_row(row: &PgRow) -> Result<Invitation, String> {
    Ok(Invitation {
        id: InvitationId::from(row.get::<Uuid, _>("id")),
        role: row.get("role"),
        username: row.get("username"),
        username_pinned: row.get("username_pinned"),
        created_by: user_id_from_row(row, "created_by")?,
        created_at: row.get("created_at"),
        expires_at: row.get("expires_at"),
        used_at: row.get("used_at"),
        used_by: optional_user_id_from_row(row, "used_by")?,
        revoked_at: row.get("revoked_at"),
        archived_at: row.get("archived_at"),
    })
}

#[async_trait::async_trait]
impl SessionRepository for PostgresRepository {
    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn create_session(&self, token_hash: &str, user_id: UserId) -> Result<(), String> {
        sqlx::query(
            "INSERT INTO sessions (token_hash, user_id, expires_at) \
             VALUES ($1, $2, now() + interval '30 days')",
        )
        .bind(token_hash)
        .bind(user_id.as_uuid())
        .execute(&self.pool)
        .await
        .map(|_| ())
        .map_err(|error| format!("Failed to create session: {error}"))
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn get_user_id(&self, token_hash: &str) -> Result<Option<UserId>, String> {
        sqlx::query_scalar::<_, Uuid>(
            "SELECT user_id FROM sessions WHERE token_hash = $1 AND expires_at > now()",
        )
        .bind(token_hash)
        .fetch_optional(&self.pool)
        .await
        .map_err(|error| format!("Failed to recover session: {error}"))
        .map(|value| value.map(UserId::from))
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn delete_user_sessions(&self, user_id: UserId) -> Result<u64, String> {
        sqlx::query("DELETE FROM sessions WHERE user_id = $1")
            .bind(user_id.as_uuid())
            .execute(&self.pool)
            .await
            .map(|result| result.rows_affected())
            .map_err(|error| format!("Failed to invalidate user sessions: {error}"))
    }
}

#[async_trait::async_trait]
impl DocumentRepository for PostgresRepository {
    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn create_document_with_id(
        &self,
        id: DocumentId,
        properties: &Value,
    ) -> Result<DocumentSummary, String> {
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
        .map_err(|error| format!("Failed to create document: {error}"))?;

        document_summary_from_row(&row)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn clone_document_with_id(
        &self,
        source: DocumentId,
        id: DocumentId,
        properties: &Value,
    ) -> Result<Option<DocumentSummary>, String> {
        let Some(source_summary) = self.get_document_summary(source).await? else {
            return Ok(None);
        };
        let Some(loaded) = self.load_document(source).await? else {
            return Ok(None);
        };
        let state = loaded.document.encode_state();
        // The first event defines `created by`; keep it on the source author
        // instead of the cloning user.
        let author_row = sqlx::query(
            "SELECT actor_id FROM document_updates \
             WHERE document_id = $1 ORDER BY id ASC LIMIT 1",
        )
        .bind(source.as_uuid())
        .fetch_optional(&self.pool)
        .await
        .map_err(|error| format!("Failed to load the source author: {error}"))?;
        let author = author_row
            .as_ref()
            .map(|row| optional_user_id_from_row(row, "actor_id"))
            .transpose()?
            .flatten();

        let merged = clone_properties(&source_summary.properties, properties);

        let mut transaction = self
            .pool
            .begin()
            .await
            .map_err(|error| format!("Failed to begin document clone: {error}"))?;
        let row = sqlx::query(
            "INSERT INTO documents (id, snapshot, snapshot_event_id, state_current, properties, author_id) \
             VALUES ($1, $2, 0, true, $3, $4) \
             RETURNING id, created_at, updated_at, deleted_at, deleted_by, properties",
        )
        .bind(id.as_uuid())
        .bind(&state)
        .bind(Json(merged))
        .bind(author.map(|id| id.as_uuid()))
        .fetch_one(&mut *transaction)
        .await
        .map_err(|error| format!("Failed to create the cloned document: {error}"))?;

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
            .bind(&state)
            .fetch_one(&mut *transaction)
            .await
            .map_err(|error| format!("Failed to record the cloned document state: {error}"))?;
            let event_id: i64 = event_row.get("id");
            let created_at: DateTime<Utc> = event_row.get("created_at");
            sqlx::query("UPDATE documents SET snapshot_event_id = $2 WHERE id = $1")
                .bind(id.as_uuid())
                .bind(event_id)
                .execute(&mut *transaction)
                .await
                .map_err(|error| {
                    format!("Failed to point the clone at its state event: {error}")
                })?;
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
            .map_err(|error| format!("Failed to update the clone author activity: {error}"))?;
        }

        transaction
            .commit()
            .await
            .map_err(|error| format!("Failed to commit the document clone: {error}"))?;
        document_summary_from_row(&row).map(Some)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn list_documents(
        &self,
        before: Option<DocumentId>,
        limit: i64,
        properties: &BTreeMap<String, String>,
        trashed: bool,
    ) -> Result<Vec<DocumentSummary>, String> {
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
        .map_err(|error| format!("Failed to list documents: {error}"))?;

        Ok(rows
            .into_iter()
            .map(|row| document_summary_from_row(&row))
            .collect::<Result<Vec<_>, String>>()?)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn load_document(&self, id: DocumentId) -> Result<Option<LoadedDocument>, String> {
        let row = sqlx::query(
            "SELECT snapshot, snapshot_event_id, state_current \
             FROM documents WHERE id = $1",
        )
        .bind(id.as_uuid())
        .fetch_optional(&self.pool)
        .await
        .map_err(|error| format!("Failed to load document: {error}"))?;
        let Some(row) = row else {
            return Ok(None);
        };
        let snapshot: Vec<u8> = row.get("snapshot");
        let snapshot_event_id: i64 = row.get("snapshot_event_id");
        let state_current: bool = row.get("state_current");
        let updates = if state_current {
            Vec::new()
        } else {
            load_updates_after(&self.pool, id, snapshot_event_id).await?
        };
        let last_event_id = updates
            .last()
            .map_or(snapshot_event_id, |(event_id, _)| *event_id);
        let updates = updates
            .into_iter()
            .map(|(_, update)| update)
            .collect::<Vec<_>>();
        let document = CrdtDocument::restore(&snapshot, &updates)
            .map_err(|error| format!("Stored document is invalid: {error}"))?;

        if !state_current {
            sqlx::query(
                "UPDATE documents SET snapshot = $3, snapshot_event_id = $4, state_current = true \
                 WHERE id = $1 AND snapshot_event_id = $2 AND state_current = false \
                   AND NOT EXISTS ( \
                       SELECT 1 FROM document_updates u \
                       WHERE u.document_id = $1 AND u.id > $4 \
                   )",
            )
            .bind(id.as_uuid())
            .bind(snapshot_event_id)
            .bind(document.encode_state())
            .bind(last_event_id)
            .execute(&self.pool)
            .await
            .map_err(|error| format!("Failed to materialize current document state: {error}"))?;
        }

        Ok(Some(LoadedDocument {
            document,
            last_event_id,
        }))
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn get_document_summary(
        &self,
        id: DocumentId,
    ) -> Result<Option<DocumentSummary>, String> {
        let row = sqlx::query(
            "SELECT id, created_at, updated_at, deleted_at, deleted_by, properties \
             FROM documents WHERE id = $1",
        )
        .bind(id.as_uuid())
        .fetch_optional(&self.pool)
        .await
        .map_err(|error| format!("Failed to load document summary: {error}"))?;
        row.map(|row| document_summary_from_row(&row)).transpose()
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn append_update(
        &self,
        id: DocumentId,
        actor_id: UserId,
        update: &[u8],
    ) -> Result<Option<DocumentUpdate>, String> {
        let mut transaction = self
            .pool
            .begin()
            .await
            .map_err(|error| format!("Failed to begin document update: {error}"))?;
        let row = sqlx::query(
            "SELECT snapshot, snapshot_event_id, state_current, deleted_at, properties \
             FROM documents WHERE id = $1 FOR UPDATE",
        )
        .bind(id.as_uuid())
        .fetch_optional(&mut *transaction)
        .await
        .map_err(|error| format!("Failed to lock document: {error}"))?;
        let Some(row) = row else {
            return Ok(None);
        };

        let snapshot: Vec<u8> = row.get("snapshot");
        let snapshot_event_id: i64 = row.get("snapshot_event_id");
        let state_current: bool = row.get("state_current");
        let deleted_at: Option<DateTime<Utc>> = row.get("deleted_at");
        if deleted_at.is_some() {
            return Err("Document is in the trash".to_string());
        }

        // Reuse the decoded CRDT from the previous append when it still lines
        // up with the committed update log. A miss falls back to replaying the
        // snapshot plus its bounded tail.
        let cached_event_id = {
            let documents = self.documents.lock().unwrap();
            documents.entries.get(&id).map(|entry| entry.event_id)
        };
        let expected_event_id = if cached_event_id.is_some() {
            if state_current {
                Some(snapshot_event_id)
            } else {
                sqlx::query_scalar::<_, Option<i64>>(
                    "SELECT MAX(id) FROM document_updates WHERE document_id = $1",
                )
                .bind(id.as_uuid())
                .fetch_one(&mut *transaction)
                .await
                .map_err(|error| format!("Failed to inspect document updates: {error}"))?
            }
        } else {
            None
        };
        let cached = {
            let mut documents = self.documents.lock().unwrap();
            match cached_event_id {
                Some(event_id) if Some(event_id) == expected_event_id => {
                    documents.entries.remove(&id)
                }
                Some(_) => {
                    documents.entries.remove(&id);
                    None
                }
                None => None,
            }
        };
        let (mut document, since_snapshot) = match cached {
            Some(entry) => (entry.document, entry.since_snapshot),
            None => {
                let tail = if state_current {
                    Vec::new()
                } else {
                    load_updates_after(&mut *transaction, id, snapshot_event_id).await?
                };
                let since_snapshot = tail.len() as u32;
                let document = CrdtDocument::restore(
                    &snapshot,
                    &tail
                        .into_iter()
                        .map(|(_, update)| update)
                        .collect::<Vec<_>>(),
                )
                .map_err(|error| format!("Stored document is invalid: {error}"))?;
                (document, since_snapshot)
            }
        };
        let delta = document
            .apply_update_and_encode_delta(update)
            .map_err(|error| error.to_string())?;
        let section_changes = document
            .take_section_changes()
            .into_iter()
            .map(|section| {
                Ok(DocumentSectionChange {
                    value: document
                        .get_section(&section)
                        .map_err(|error| error.to_string())?,
                    section,
                })
            })
            .collect::<Result<Vec<_>, String>>()?;
        let projected_properties = document
            .get_properties()
            .ok()
            .and_then(|properties| crate::crdt::crdt_properties(&Value::Object(properties)));

        let event_row = sqlx::query(
            "INSERT INTO document_updates (document_id, actor_id, update_data) \
             VALUES ($1, $2, $3) RETURNING id, created_at",
        )
        .bind(id.as_uuid())
        .bind(actor_id.as_uuid())
        .bind(&delta)
        .fetch_one(&mut *transaction)
        .await
        .map_err(|error| format!("Failed to persist document update: {error}"))?;
        let event_id: i64 = event_row.get("id");
        let created_at: DateTime<Utc> = event_row.get("created_at");

        // Maintain the profile summary in the same transaction as the update
        // log. Compaction may delete old update rows later; the summary keeps
        // the true count and newest event.
        sqlx::query(
            "INSERT INTO user_document_activity \
                 (actor_id, document_id, last_event_id, last_activity_at, activity_count) \
             VALUES ($1, $2, $3, $4, 1) \
             ON CONFLICT (actor_id, document_id) DO UPDATE SET \
                 last_event_id = GREATEST(user_document_activity.last_event_id, EXCLUDED.last_event_id), \
                 last_activity_at = GREATEST(user_document_activity.last_activity_at, EXCLUDED.last_activity_at), \
                 activity_count = user_document_activity.activity_count + 1",
        )
        .bind(actor_id.as_uuid())
        .bind(id.as_uuid())
        .bind(event_id)
        .bind(created_at)
        .execute(&mut *transaction)
        .await
        .map_err(|error| format!("Failed to update member activity summary: {error}"))?;

        let projected_properties =
            projected_properties.map(|properties| Json(Value::Object(properties)));
        let materialize = since_snapshot.saturating_add(1) >= SNAPSHOT_INTERVAL;
        if materialize {
            sqlx::query(
                "UPDATE documents SET snapshot = $2, snapshot_event_id = $3, \
                 state_current = true, updated_at = now(), \
                 author_id = COALESCE(author_id, $5), \
                 properties = COALESCE( \
                     $4::jsonb || jsonb_strip_nulls(jsonb_build_object( \
                         'content_type', properties->'content_type', \
                         'folder', properties->'folder', \
                         'parent', properties->'parent' \
                     )), \
                     properties \
                 ) WHERE id = $1",
            )
            .bind(id.as_uuid())
            .bind(document.encode_state())
            .bind(event_id)
            .bind(projected_properties)
            .bind(actor_id.as_uuid())
            .execute(&mut *transaction)
            .await
            .map_err(|error| format!("Failed to persist current document state: {error}"))?;
        } else {
            // Keep the last durable snapshot and replay this update from the
            // append-only log. This turns a full-document rewrite into a small
            // INSERT on the hot path.
            sqlx::query(
                "UPDATE documents SET state_current = false, updated_at = now(), \
                 author_id = COALESCE(author_id, $4), \
                 properties = COALESCE( \
                     $3::jsonb || jsonb_strip_nulls(jsonb_build_object( \
                         'content_type', properties->'content_type', \
                         'folder', properties->'folder', \
                         'parent', properties->'parent' \
                     )), \
                     properties \
                 ) WHERE id = $1 AND snapshot_event_id = $2",
            )
            .bind(id.as_uuid())
            .bind(snapshot_event_id)
            .bind(projected_properties)
            .bind(actor_id.as_uuid())
            .execute(&mut *transaction)
            .await
            .map_err(|error| format!("Failed to persist projected properties: {error}"))?;
        }

        transaction
            .commit()
            .await
            .map_err(|error| format!("Failed to commit document update: {error}"))?;

        let next_since_snapshot = if materialize {
            0
        } else {
            since_snapshot.saturating_add(1)
        };
        self.documents.lock().unwrap().store(
            id,
            CachedDocument {
                document,
                event_id,
                since_snapshot: next_since_snapshot,
                last_used: Instant::now(),
            },
        );

        Ok(Some(DocumentUpdate {
            id: event_id,
            actor_id,
            created_at,
            update: delta,
            section_changes,
        }))
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn list_updates(
        &self,
        id: DocumentId,
        before: Option<i64>,
        limit: i64,
    ) -> Result<Option<Vec<DocumentUpdate>>, String> {
        let exists: bool =
            sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM documents WHERE id = $1)")
                .bind(id.as_uuid())
                .fetch_one(&self.pool)
                .await
                .map_err(|error| format!("Failed to check document: {error}"))?;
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
        .map_err(|error| format!("Failed to list document updates: {error}"))?;

        Ok(Some(
            rows.into_iter()
                .map(|row| -> Result<DocumentUpdate, String> {
                    Ok(DocumentUpdate {
                        id: row.get("id"),
                        actor_id: user_id_from_row(&row, "actor_id")?,
                        created_at: row.get("created_at"),
                        update: row.get("update_data"),
                        section_changes: Vec::new(),
                    })
                })
                .collect::<Result<Vec<_>, String>>()?,
        ))
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn get_document_activity(
        &self,
        id: DocumentId,
    ) -> Result<Option<DocumentActivity>, String> {
        let row = sqlx::query(
            "SELECT \
                 (SELECT actor_id FROM document_updates \
                  WHERE document_id = $1 ORDER BY id ASC LIMIT 1) AS author_id, \
                 (SELECT created_at FROM document_updates \
                  WHERE document_id = $1 ORDER BY id ASC LIMIT 1) AS author_at, \
                 (SELECT actor_id FROM document_updates \
                  WHERE document_id = $1 ORDER BY id DESC LIMIT 1) AS last_editor_id, \
                 (SELECT created_at FROM document_updates \
                  WHERE document_id = $1 ORDER BY id DESC LIMIT 1) AS last_editor_at",
        )
        .bind(id.as_uuid())
        .fetch_one(&self.pool)
        .await
        .map_err(|error| format!("Failed to load document activity: {error}"))?;
        Ok(Some(DocumentActivity {
            author_id: optional_user_id_from_row(&row, "author_id")?,
            author_at: row.get("author_at"),
            last_editor_id: optional_user_id_from_row(&row, "last_editor_id")?,
            last_editor_at: row.get("last_editor_at"),
        }))
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn list_user_activity(
        &self,
        actor_id: UserId,
        before: Option<i64>,
        limit: i64,
    ) -> Result<Vec<UserDocumentActivity>, String> {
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
        .map_err(|error| format!("Failed to list member activity: {error}"))?;

        Ok(rows
            .into_iter()
            .map(|row| -> Result<UserDocumentActivity, String> {
                Ok(UserDocumentActivity {
                    document: document_summary_from_row(&row)?,
                    last_activity_at: row.get("last_activity_at"),
                    activity_count: row.get("activity_count"),
                    last_event_id: row.get("last_event_id"),
                })
            })
            .collect::<Result<Vec<_>, String>>()?)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn list_documents_created_by(
        &self,
        actor_id: UserId,
        before: Option<(DateTime<Utc>, DocumentId)>,
        limit: i64,
    ) -> Result<Vec<DocumentSummary>, String> {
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
        .map_err(|error| format!("Failed to list documents created by member: {error}"))?;

        Ok(rows
            .into_iter()
            .map(|row| document_summary_from_row(&row))
            .collect::<Result<Vec<_>, String>>()?)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn update_document_properties(
        &self,
        id: DocumentId,
        properties: &Value,
    ) -> Result<Option<DocumentSummary>, String> {
        let row = sqlx::query(
            "UPDATE documents SET properties = properties || $2::jsonb, updated_at = now() \
             WHERE id = $1 \
             RETURNING id, created_at, updated_at, deleted_at, deleted_by, properties",
        )
        .bind(id.as_uuid())
        .bind(Json(properties))
        .fetch_optional(&self.pool)
        .await
        .map_err(|error| format!("Failed to update document properties: {error}"))?;

        row.map(|row| document_summary_from_row(&row)).transpose()
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn delete_document(&self, id: DocumentId, actor_id: UserId) -> Result<bool, String> {
        let mut transaction = self
            .pool
            .begin()
            .await
            .map_err(|error| format!("Failed to start document deletion: {error}"))?;
        let exists = sqlx::query_scalar::<_, Uuid>(
            "SELECT id FROM documents WHERE id = $1 AND deleted_at IS NULL FOR UPDATE",
        )
        .bind(id.as_uuid())
        .fetch_optional(&mut *transaction)
        .await
        .map_err(|error| format!("Failed to lock document: {error}"))?;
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
        .map_err(|error| format!("Failed to move document subtree to trash: {error}"))?;
        transaction
            .commit()
            .await
            .map_err(|error| format!("Failed to commit document deletion: {error}"))?;
        Ok(true)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn restore_document(&self, id: DocumentId) -> Result<Option<DocumentSummary>, String> {
        let mut transaction = self
            .pool
            .begin()
            .await
            .map_err(|error| format!("Failed to start document restore: {error}"))?;
        let deleted_at = sqlx::query_scalar::<_, DateTime<Utc>>(
            "SELECT deleted_at FROM documents WHERE id = $1 AND deleted_at IS NOT NULL FOR UPDATE",
        )
        .bind(id.as_uuid())
        .fetch_optional(&mut *transaction)
        .await
        .map_err(|error| format!("Failed to lock document: {error}"))?;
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
        .map_err(|error| format!("Failed to restore document subtree: {error}"))?;
        let row = sqlx::query(
            "SELECT id, created_at, updated_at, deleted_at, deleted_by, properties \
             FROM documents WHERE id = $1",
        )
        .bind(id.as_uuid())
        .fetch_optional(&mut *transaction)
        .await
        .map_err(|error| format!("Failed to load restored document: {error}"))?;
        transaction
            .commit()
            .await
            .map_err(|error| format!("Failed to commit document restore: {error}"))?;
        row.map(|row| document_summary_from_row(&row)).transpose()
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn list_descendant_ids(&self, id: DocumentId) -> Result<Vec<DocumentId>, String> {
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
        .map_err(|error| format!("Failed to list document descendants: {error}"))?;
        Ok(rows
            .into_iter()
            .map(|row| DocumentId::from(row.get::<Uuid, _>("id")))
            .collect())
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn compact_document_updates(
        &self,
        before: DateTime<Utc>,
        keep_per_document: i64,
    ) -> Result<u64, String> {
        // Yrs garbage-collects deleted CRDT blocks when a transaction commits
        // (`skip_gc` is false by default), so `documents.snapshot` is already
        // compacted. This only bounds the app-level update log used for recent
        // history and diagnostics.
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
        .execute(&self.pool)
        .await
        .map_err(|error| format!("Failed to compact document updates: {error}"))?;
        Ok(result.rows_affected())
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn purge_trashed_before(&self, before: DateTime<Utc>) -> Result<u64, String> {
        // Purge the complete subtree of every expired trashed document and
        // remove the access relations that point at those documents in the
        // same statement. Relations live in a separate table keyed by text, so
        // there is no foreign key to cascade this for us.
        let result = sqlx::query(
            "WITH RECURSIVE roots AS ( \
                     SELECT id FROM documents \
                     WHERE deleted_at IS NOT NULL AND deleted_at < $1 \
                 ), \
                 subtree AS ( \
                     SELECT id FROM roots \
                     UNION \
                     SELECT child.id FROM documents child \
                     JOIN subtree parent ON child.properties->>'parent' = parent.id::text \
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
                 WHERE document.id = subtree.id",
        )
        .bind(before)
        .execute(&self.pool)
        .await
        .map_err(|error| format!("Failed to purge trash: {error}"))?;
        Ok(result.rows_affected())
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

fn batch_storage(context: &str, error: sqlx::Error) -> DocumentBatchError {
    DocumentBatchError::Storage(format!("{context}: {error}"))
}

/// Current state, properties, and first author of a clone source. The row is
/// share-locked so an update cannot land between reading its snapshot and its
/// tail, and so the source cannot be purged before the batch commits.
async fn load_batch_source(
    transaction: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    id: DocumentId,
) -> Result<Option<StoredBatchSource>, DocumentBatchError> {
    let row = sqlx::query(
        "SELECT snapshot, snapshot_event_id, state_current, properties \
         FROM documents WHERE id = $1 FOR SHARE",
    )
    .bind(id.as_uuid())
    .fetch_optional(&mut **transaction)
    .await
    .map_err(|error| batch_storage("Failed to load the clone source", error))?;
    let Some(row) = row else {
        return Ok(None);
    };
    let snapshot: Vec<u8> = row.get("snapshot");
    let snapshot_event_id: i64 = row.get("snapshot_event_id");
    let state_current: bool = row.get("state_current");
    let state = if state_current {
        snapshot
    } else {
        let tail = load_updates_after(&mut **transaction, id, snapshot_event_id)
            .await
            .map_err(DocumentBatchError::Storage)?
            .into_iter()
            .map(|(_, update)| update)
            .collect::<Vec<_>>();
        CrdtDocument::restore(&snapshot, &tail)
            .map_err(|error| {
                DocumentBatchError::Storage(format!("Stored document is invalid: {error}"))
            })?
            .encode_state()
    };
    let first_author = sqlx::query(
        "SELECT actor_id FROM document_updates \
         WHERE document_id = $1 ORDER BY id ASC LIMIT 1",
    )
    .bind(id.as_uuid())
    .fetch_optional(&mut **transaction)
    .await
    .map_err(|error| batch_storage("Failed to load the source author", error))?
    .and_then(|row| row.get::<Option<Uuid>, _>("actor_id"))
    .map(UserId::from);
    Ok(Some(StoredBatchSource {
        state,
        properties: row.get::<Json<Value>, _>("properties").0,
        first_author,
    }))
}

#[async_trait::async_trait]
impl DocumentBatchWriter for PostgresRepository {
    /// One transaction covers `documents`, `document_updates`,
    /// `user_document_activity`, and `access_relations`: returning early
    /// drops the transaction, which rolls every earlier entry back.
    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn apply_document_batch(
        &self,
        actor_id: UserId,
        entries: &[DocumentBatchEntry],
    ) -> Result<Vec<DocumentSummary>, DocumentBatchError> {
        let mut transaction = self
            .pool
            .begin()
            .await
            .map_err(|error| batch_storage("Failed to begin the document batch", error))?;
        let mut planned: Vec<PlannedDocument> = Vec::with_capacity(entries.len());
        let mut positions = HashMap::new();
        // A pasted list often clones one template many times.
        let mut stored_sources: HashMap<DocumentId, StoredBatchSource> = HashMap::new();
        let mut summaries = Vec::with_capacity(entries.len());
        for (index, entry) in entries.iter().enumerate() {
            let plan = match entry.source {
                None => plan_batch_document(index, entry, actor_id, None)?,
                Some(source) => {
                    if let Some(position) = positions.get(&source) {
                        let earlier: &PlannedDocument = &planned[*position];
                        plan_batch_document(index, entry, actor_id, Some(earlier.as_source()))?
                    } else {
                        let stored = match stored_sources.entry(source) {
                            Entry::Occupied(stored) => stored.into_mut(),
                            Entry::Vacant(vacant) => {
                                let Some(stored) =
                                    load_batch_source(&mut transaction, source).await?
                                else {
                                    return Err(DocumentBatchError::SourceMissing(source));
                                };
                                vacant.insert(stored)
                            }
                        };
                        plan_batch_document(index, entry, actor_id, Some(stored.as_source()))?
                    }
                }
            };

            let row = sqlx::query(
                "INSERT INTO documents (id, snapshot, snapshot_event_id, state_current, properties, author_id) \
                 VALUES ($1, $2, 0, true, $3, $4) \
                 RETURNING id, created_at, updated_at, deleted_at, deleted_by, properties",
            )
            .bind(entry.id.as_uuid())
            .bind(&plan.state)
            .bind(Json(&plan.properties))
            .bind(plan.author_id.map(|id| id.as_uuid()))
            .fetch_one(&mut *transaction)
            .await
            .map_err(|error| {
                if error
                    .as_database_error()
                    .is_some_and(|error| error.is_unique_violation())
                {
                    DocumentBatchError::IdTaken(entry.id)
                } else {
                    batch_storage("Failed to create a batch document", error)
                }
            })?;
            let mut summary =
                document_summary_from_row(&row).map_err(DocumentBatchError::Storage)?;

            let mut last_event_id = None;
            for (event_actor, update) in &plan.events {
                let event_row = sqlx::query(
                    "INSERT INTO document_updates (document_id, actor_id, update_data) \
                     VALUES ($1, $2, $3) RETURNING id, created_at",
                )
                .bind(entry.id.as_uuid())
                .bind(event_actor.as_uuid())
                .bind(update)
                .fetch_one(&mut *transaction)
                .await
                .map_err(|error| batch_storage("Failed to record a batch document event", error))?;
                let event_id: i64 = event_row.get("id");
                let created_at: DateTime<Utc> = event_row.get("created_at");
                sqlx::query(
                    "INSERT INTO user_document_activity \
                         (actor_id, document_id, last_event_id, last_activity_at, activity_count) \
                     VALUES ($1, $2, $3, $4, 1) \
                     ON CONFLICT (actor_id, document_id) DO UPDATE SET \
                         last_event_id = GREATEST(user_document_activity.last_event_id, EXCLUDED.last_event_id), \
                         last_activity_at = GREATEST(user_document_activity.last_activity_at, EXCLUDED.last_activity_at), \
                         activity_count = user_document_activity.activity_count + 1",
                )
                .bind(event_actor.as_uuid())
                .bind(entry.id.as_uuid())
                .bind(event_id)
                .bind(created_at)
                .execute(&mut *transaction)
                .await
                .map_err(|error| batch_storage("Failed to update member activity summary", error))?;
                last_event_id = Some(event_id);
            }
            if let Some(event_id) = last_event_id {
                // The stored snapshot already contains every event above.
                // `now()` is the transaction start for every row of the
                // batch, so an applied update takes the wall clock to move
                // `updated_at` past `created_at`.
                let row = sqlx::query(
                    "UPDATE documents SET snapshot_event_id = $2, \
                     updated_at = CASE WHEN $3 THEN clock_timestamp() ELSE updated_at END \
                     WHERE id = $1 \
                     RETURNING id, created_at, updated_at, deleted_at, deleted_by, properties",
                )
                .bind(entry.id.as_uuid())
                .bind(event_id)
                .bind(plan.updated)
                .fetch_one(&mut *transaction)
                .await
                .map_err(|error| {
                    batch_storage("Failed to point a batch document at its state event", error)
                })?;
                summary = document_summary_from_row(&row).map_err(DocumentBatchError::Storage)?;
            }

            for (subject_id, relation) in &entry.relations {
                sqlx::query(
                    "INSERT INTO access_relations (subject_id, object_type, object_id, relation) \
                     VALUES ($1, 'document', $2, $3) \
                     ON CONFLICT (subject_id, object_type, object_id) \
                     DO UPDATE SET relation = EXCLUDED.relation",
                )
                .bind(subject_id.as_str())
                .bind(entry.id.to_string())
                .bind(relation)
                .execute(&mut *transaction)
                .await
                .map_err(|error| batch_storage("Failed to set a batch access relation", error))?;
            }

            positions.insert(entry.id, index);
            planned.push(plan);
            summaries.push(summary);
        }
        transaction
            .commit()
            .await
            .map_err(|error| batch_storage("Failed to commit the document batch", error))?;
        Ok(summaries)
    }
}

fn user_id_from_row(row: &PgRow, column: &str) -> Result<UserId, String> {
    Ok(UserId::from(row.get::<Uuid, _>(column)))
}

fn optional_user_id_from_row(row: &PgRow, column: &str) -> Result<Option<UserId>, String> {
    Ok(row.get::<Option<Uuid>, _>(column).map(UserId::from))
}

fn user_from_row(row: &PgRow) -> Result<User, String> {
    Ok(User {
        id: user_id_from_row(row, "id")?,
        username: row.get("username"),
        password_hash: row.get("password_hash"),
        role: row.get("role"),
    })
}

fn user_summary_from_row(row: &PgRow) -> Result<UserSummary, String> {
    Ok(UserSummary {
        id: user_id_from_row(row, "id")?,
        username: row.get("username"),
        role: row.get("role"),
    })
}

fn access_relation_from_row(row: &PgRow) -> Result<AccessRelation, String> {
    let subject_id: String = row.get("subject_id");
    Ok(AccessRelation {
        subject_id: SubjectId::parse(&subject_id)
            .map_err(|error| format!("Invalid access relation subject: {error}"))?,
        object_type: row.get("object_type"),
        object_id: crate::ports::repository::ObjectId::from(row.get::<String, _>("object_id")),
        relation: row.get("relation"),
    })
}

fn document_summary_from_row(row: &PgRow) -> Result<DocumentSummary, String> {
    let deleted_by = optional_user_id_from_row(row, "deleted_by")?;
    Ok(DocumentSummary {
        id: DocumentId::from(row.get::<Uuid, _>("id")),
        created_at: row.get("created_at"),
        updated_at: row.get("updated_at"),
        deleted_at: row.get("deleted_at"),
        deleted_by,
        properties: row.get::<Json<Value>, _>("properties").0,
    })
}

async fn load_updates_after<'e, E>(
    executor: E,
    id: DocumentId,
    event_id: i64,
) -> Result<Vec<(i64, Vec<u8>)>, String>
where
    E: sqlx::Executor<'e, Database = sqlx::Postgres>,
{
    let rows = sqlx::query(
        "SELECT id, update_data FROM document_updates \
         WHERE document_id = $1 AND id > $2 ORDER BY id",
    )
    .bind(id.as_uuid())
    .bind(event_id)
    .fetch_all(executor)
    .await
    .map_err(|error| format!("Failed to load document updates: {error}"))?;
    Ok(rows
        .into_iter()
        .map(|row| (row.get("id"), row.get("update_data")))
        .collect())
}
