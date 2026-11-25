use std::{
    collections::{BTreeMap, HashMap},
    sync::{Arc, Mutex},
    time::Instant,
};

use chrono::{DateTime, Utc};
use serde_json::Value;
use sqlx::{PgPool, Row, migrate::Migrator, postgres::PgPoolOptions, types::Json};
use uuid::Uuid;

use crate::{
    crdt::CrdtDocument,
    ports::repository::{
        AccessRelation, AccessRepository, Account, AccountRepository, AccountSummary,
        DocumentActivity, DocumentAuditEntry, DocumentRepository, DocumentSectionChange,
        DocumentSummary, DocumentUpdate, LoadedDocument, OnboardingRepository, SessionRepository,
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
    entries: HashMap<Uuid, CachedDocument>,
}

impl DocumentCache {
    fn store(&mut self, id: Uuid, mut entry: CachedDocument) {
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

    pub async fn migrate(&self) -> Result<(), sqlx::migrate::MigrateError> {
        MIGRATOR.run(&self.pool).await
    }
}

#[async_trait::async_trait]
impl AccountRepository for PostgresRepository {
    async fn create_account(&self, account: &Account) -> Result<(), String> {
        sqlx::query(
            "INSERT INTO accounts (id, username, password_hash, role) VALUES ($1, $2, $3, $4)",
        )
        .bind(&account.id)
        .bind(&account.username)
        .bind(&account.password_hash)
        .bind(&account.role)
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
                format!("Failed to create account: {error}")
            }
        })
    }

    async fn get_account_by_username(&self, username: &str) -> Result<Option<Account>, String> {
        let account = sqlx::query(
            "SELECT id, username, password_hash, role FROM accounts WHERE username = $1",
        )
        .bind(username)
        .fetch_optional(&self.pool)
        .await
        .map_err(|error| format!("Failed to retrieve account: {error}"))?
        .map(|row| Account {
            id: row.get("id"),
            username: row.get("username"),
            password_hash: row.get("password_hash"),
            role: row.get("role"),
        });
        Ok(account)
    }

    async fn get_account_by_id(&self, id: &str) -> Result<Option<Account>, String> {
        let account =
            sqlx::query("SELECT id, username, password_hash, role FROM accounts WHERE id = $1")
                .bind(id)
                .fetch_optional(&self.pool)
                .await
                .map_err(|error| format!("Failed to retrieve account: {error}"))?
                .map(|row| Account {
                    id: row.get("id"),
                    username: row.get("username"),
                    password_hash: row.get("password_hash"),
                    role: row.get("role"),
                });
        Ok(account)
    }

    async fn list_accounts(&self) -> Result<Vec<AccountSummary>, String> {
        let accounts = sqlx::query("SELECT id, username, role FROM accounts ORDER BY username ASC")
            .fetch_all(&self.pool)
            .await
            .map_err(|error| format!("Failed to list accounts: {error}"))?
            .into_iter()
            .map(|row| AccountSummary {
                id: row.get("id"),
                username: row.get("username"),
                role: row.get("role"),
            })
            .collect();
        Ok(accounts)
    }

    async fn update_account(&self, account: &Account) -> Result<(), String> {
        sqlx::query(
            "UPDATE accounts SET username = $2, password_hash = $3, role = $4 WHERE id = $1",
        )
        .bind(&account.id)
        .bind(&account.username)
        .bind(&account.password_hash)
        .bind(&account.role)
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
                format!("Failed to update account: {error}")
            }
        })
    }

    async fn delete_account(&self, id: &str) -> Result<bool, String> {
        sqlx::query("DELETE FROM accounts WHERE id = $1")
            .bind(id)
            .execute(&self.pool)
            .await
            .map(|result| result.rows_affected() > 0)
            .map_err(|error| format!("Failed to delete account: {error}"))
    }
}

#[async_trait::async_trait]
impl AccessRepository for PostgresRepository {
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
        .map(|row| AccessRelation {
            subject_id: row.get("subject_id"),
            object_type: row.get("object_type"),
            object_id: row.get("object_id"),
            relation: row.get("relation"),
        })
        .collect();
        Ok(relations)
    }

    async fn list_subject_relations(
        &self,
        subject_id: &str,
    ) -> Result<Vec<AccessRelation>, String> {
        let relations = sqlx::query(
            "SELECT subject_id, object_type, object_id, relation \
             FROM access_relations WHERE subject_id = $1",
        )
        .bind(subject_id)
        .fetch_all(&self.pool)
        .await
        .map_err(|error| format!("Failed to list access relations: {error}"))?
        .into_iter()
        .map(|row| AccessRelation {
            subject_id: row.get("subject_id"),
            object_type: row.get("object_type"),
            object_id: row.get("object_id"),
            relation: row.get("relation"),
        })
        .collect();
        Ok(relations)
    }

    async fn set_relation(
        &self,
        subject_id: &str,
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
        .bind(subject_id)
        .bind(object_type)
        .bind(object_id)
        .bind(relation)
        .execute(&self.pool)
        .await
        .map(|_| ())
        .map_err(|error| format!("Failed to set access relation: {error}"))
    }

    async fn delete_relation(
        &self,
        subject_id: &str,
        object_type: &str,
        object_id: &str,
    ) -> Result<bool, String> {
        sqlx::query(
            "DELETE FROM access_relations \
             WHERE subject_id = $1 AND object_type = $2 AND object_id = $3",
        )
        .bind(subject_id)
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
    async fn is_onboarding_complete(&self) -> Result<bool, String> {
        sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM accounts)")
            .fetch_one(&self.pool)
            .await
            .map_err(|error| format!("Failed to check onboarding status: {error}"))
    }
}

#[async_trait::async_trait]
impl SessionRepository for PostgresRepository {
    async fn create_session(&self, token_hash: &str, account_id: &str) -> Result<(), String> {
        sqlx::query(
            "INSERT INTO sessions (token_hash, account_id, expires_at) \
             VALUES ($1, $2, now() + interval '30 days')",
        )
        .bind(token_hash)
        .bind(account_id)
        .execute(&self.pool)
        .await
        .map(|_| ())
        .map_err(|error| format!("Failed to create session: {error}"))
    }

    async fn get_account_id(&self, token_hash: &str) -> Result<Option<String>, String> {
        sqlx::query_scalar(
            "SELECT account_id FROM sessions WHERE token_hash = $1 AND expires_at > now()",
        )
        .bind(token_hash)
        .fetch_optional(&self.pool)
        .await
        .map_err(|error| format!("Failed to recover session: {error}"))
    }
}

#[async_trait::async_trait]
impl DocumentRepository for PostgresRepository {
    async fn create_document(&self, properties: &Value) -> Result<DocumentSummary, String> {
        let id = Uuid::new_v4();
        let snapshot = CrdtDocument::new().encode_state();
        let row = sqlx::query(
            "INSERT INTO documents (id, snapshot, state_current, properties) \
             VALUES ($1, $2, true, $3) \
             RETURNING id, created_at, updated_at, properties",
        )
        .bind(id)
        .bind(snapshot)
        .bind(Json(properties))
        .fetch_one(&self.pool)
        .await
        .map_err(|error| format!("Failed to create document: {error}"))?;

        Ok(DocumentSummary {
            id: row.get("id"),
            created_at: row.get("created_at"),
            updated_at: row.get("updated_at"),
            deleted_at: None,
            deleted_by: None,
            properties: row.get::<Json<Value>, _>("properties").0,
        })
    }

    async fn list_documents(
        &self,
        before: Option<Uuid>,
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
        .bind(before)
        .bind(filter)
        .bind(limit)
        .bind(trashed)
        .fetch_all(&self.pool)
        .await
        .map_err(|error| format!("Failed to list documents: {error}"))?;

        Ok(rows
            .into_iter()
            .map(|row| DocumentSummary {
                id: row.get("id"),
                created_at: row.get("created_at"),
                updated_at: row.get("updated_at"),
                deleted_at: row.get("deleted_at"),
                deleted_by: row.get("deleted_by"),
                properties: row.get::<Json<Value>, _>("properties").0,
            })
            .collect())
    }

    async fn load_document(&self, id: Uuid) -> Result<Option<LoadedDocument>, String> {
        let row = sqlx::query(
            "SELECT snapshot, snapshot_event_id, state_current \
             FROM documents WHERE id = $1",
        )
        .bind(id)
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
            .bind(id)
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

    async fn get_document_summary(&self, id: Uuid) -> Result<Option<DocumentSummary>, String> {
        let row = sqlx::query(
            "SELECT id, created_at, updated_at, deleted_at, deleted_by, properties \
             FROM documents WHERE id = $1",
        )
        .bind(id)
        .fetch_optional(&self.pool)
        .await
        .map_err(|error| format!("Failed to load document summary: {error}"))?;
        Ok(row.map(|row| DocumentSummary {
            id: row.get("id"),
            created_at: row.get("created_at"),
            updated_at: row.get("updated_at"),
            deleted_at: row.get("deleted_at"),
            deleted_by: row.get("deleted_by"),
            properties: row.get::<Json<Value>, _>("properties").0,
        }))
    }

    async fn append_update(
        &self,
        id: Uuid,
        actor_id: &str,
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
        .bind(id)
        .fetch_optional(&mut *transaction)
        .await
        .map_err(|error| format!("Failed to lock document: {error}"))?;
        let Some(row) = row else {
            return Ok(None);
        };

        let snapshot: Vec<u8> = row.get("snapshot");
        let previous_properties: Value = row.get::<Json<Value>, _>("properties").0;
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
                .bind(id)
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
        let previous_page_sections = document
            .get_page_sections()
            .map_err(|error| error.to_string())?;
        let previous_section_count = previous_page_sections.len();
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
        let page_sections = document
            .get_page_sections()
            .map_err(|error| error.to_string())?;
        let section_count = page_sections.len();
        let page_sections_changed = previous_page_sections != page_sections;
        let projected_properties = document
            .get_properties()
            .ok()
            .and_then(|properties| crate::crdt::crdt_properties(&Value::Object(properties)));
        let next_properties = match &projected_properties {
            Some(projected) => {
                let mut merged = projected.clone();
                if let Value::Object(previous) = &previous_properties {
                    for key in crate::crdt::STRUCTURAL_PROPERTY_KEYS {
                        if let Some(value) = previous.get(key) {
                            merged.insert(key.to_string(), value.clone());
                        }
                    }
                }
                Value::Object(merged)
            }
            None => previous_properties.clone(),
        };
        let (audit_action, audit_detail) = crate::audit::describe_document_change(
            &previous_properties,
            &next_properties,
            previous_section_count,
            section_count,
        );
        let had_section_change = !section_changes.is_empty();
        let section_initialized = previous_section_count == 0 && section_count > 0;

        let event_row = sqlx::query(
            "INSERT INTO document_updates (document_id, actor_id, update_data) \
             VALUES ($1, $2, $3) RETURNING id, created_at",
        )
        .bind(id)
        .bind(actor_id)
        .bind(&delta)
        .fetch_one(&mut *transaction)
        .await
        .map_err(|error| format!("Failed to persist document update: {error}"))?;
        let event_id: i64 = event_row.get("id");
        let created_at: DateTime<Utc> = event_row.get("created_at");

        if !section_initialized
            && (audit_action != "edited" || had_section_change || page_sections_changed)
        {
            let coalesced = if matches!(audit_action, "edited" | "renamed") {
                sqlx::query(
                    "UPDATE document_audit SET detail = $4, created_at = now() \
                     WHERE id = ( \
                         SELECT id FROM document_audit \
                         WHERE document_id = $1 AND actor_id = $2 AND action = $3 \
                           AND created_at > now() - interval '10 minutes' \
                         ORDER BY id DESC LIMIT 1 \
                     )",
                )
                .bind(id)
                .bind(actor_id)
                .bind(audit_action)
                .bind(&audit_detail)
                .execute(&mut *transaction)
                .await
                .map_err(|error| format!("Failed to record document audit: {error}"))?
                .rows_affected()
                    > 0
            } else {
                false
            };
            if !coalesced {
                sqlx::query(
                    "INSERT INTO document_audit (document_id, actor_id, action, detail) \
                     VALUES ($1, $2, $3, $4)",
                )
                .bind(id)
                .bind(actor_id)
                .bind(audit_action)
                .bind(&audit_detail)
                .execute(&mut *transaction)
                .await
                .map_err(|error| format!("Failed to record document audit: {error}"))?;
            }
        }

        let projected_properties =
            projected_properties.map(|properties| Json(Value::Object(properties)));
        let materialize = since_snapshot.saturating_add(1) >= SNAPSHOT_INTERVAL;
        if materialize {
            sqlx::query(
                "UPDATE documents SET snapshot = $2, snapshot_event_id = $3, \
                 state_current = true, updated_at = now(), \
                 properties = COALESCE( \
                     $4::jsonb || jsonb_strip_nulls(jsonb_build_object( \
                         'content_type', properties->'content_type', \
                         'folder', properties->'folder', \
                         'parent', properties->'parent' \
                     )), \
                     properties \
                 ) WHERE id = $1",
            )
            .bind(id)
            .bind(document.encode_state())
            .bind(event_id)
            .bind(projected_properties)
            .execute(&mut *transaction)
            .await
            .map_err(|error| format!("Failed to persist current document state: {error}"))?;
        } else {
            // Keep the last durable snapshot and replay this update from the
            // append-only log. This turns a full-document rewrite into a small
            // INSERT on the hot path.
            sqlx::query(
                "UPDATE documents SET state_current = false, updated_at = now(), \
                 properties = COALESCE( \
                     $3::jsonb || jsonb_strip_nulls(jsonb_build_object( \
                         'content_type', properties->'content_type', \
                         'folder', properties->'folder', \
                         'parent', properties->'parent' \
                     )), \
                     properties \
                 ) WHERE id = $1 AND snapshot_event_id = $2",
            )
            .bind(id)
            .bind(snapshot_event_id)
            .bind(projected_properties)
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
            actor_id: actor_id.to_string(),
            created_at,
            update: delta,
            section_changes,
        }))
    }

    async fn list_updates(
        &self,
        id: Uuid,
        before: Option<i64>,
        limit: i64,
    ) -> Result<Option<Vec<DocumentUpdate>>, String> {
        let exists: bool =
            sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM documents WHERE id = $1)")
                .bind(id)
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
        .bind(id)
        .bind(before)
        .bind(limit)
        .fetch_all(&self.pool)
        .await
        .map_err(|error| format!("Failed to list document updates: {error}"))?;

        Ok(Some(
            rows.into_iter()
                .map(|row| DocumentUpdate {
                    id: row.get("id"),
                    actor_id: row.get("actor_id"),
                    created_at: row.get("created_at"),
                    update: row.get("update_data"),
                    section_changes: Vec::new(),
                })
                .collect(),
        ))
    }

    async fn get_document_activity(&self, id: Uuid) -> Result<Option<DocumentActivity>, String> {
        let exists: bool =
            sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM documents WHERE id = $1)")
                .bind(id)
                .fetch_one(&self.pool)
                .await
                .map_err(|error| format!("Failed to check document: {error}"))?;
        if !exists {
            return Ok(None);
        }
        let author = sqlx::query(
            "SELECT actor_id, created_at FROM document_audit \
             WHERE document_id = $1 AND action = 'created' ORDER BY id ASC LIMIT 1",
        )
        .bind(id)
        .fetch_optional(&self.pool)
        .await
        .map_err(|error| format!("Failed to load document author: {error}"))?;
        let author = match author {
            Some(row) => Some(row),
            None => sqlx::query(
                "SELECT actor_id, created_at FROM document_updates \
                     WHERE document_id = $1 ORDER BY id ASC LIMIT 1",
            )
            .bind(id)
            .fetch_optional(&self.pool)
            .await
            .map_err(|error| format!("Failed to load document author: {error}"))?,
        };
        let last_editor = sqlx::query(
            "SELECT actor_id, created_at FROM document_audit \
             WHERE document_id = $1 AND action IN ( \
                 'edited', 'renamed', 'properties', 'section_added', 'section_removed' \
             ) ORDER BY id DESC LIMIT 1",
        )
        .bind(id)
        .fetch_optional(&self.pool)
        .await
        .map_err(|error| format!("Failed to load document editor: {error}"))?;
        let last_editor = match last_editor {
            Some(row) => Some(row),
            None => sqlx::query(
                "SELECT actor_id, created_at FROM document_updates \
                     WHERE document_id = $1 ORDER BY id DESC LIMIT 1",
            )
            .bind(id)
            .fetch_optional(&self.pool)
            .await
            .map_err(|error| format!("Failed to load document editor: {error}"))?,
        };
        Ok(Some(DocumentActivity {
            author_id: author.as_ref().map(|row| row.get("actor_id")),
            author_at: author.as_ref().map(|row| row.get("created_at")),
            last_editor_id: last_editor.as_ref().map(|row| row.get("actor_id")),
            last_editor_at: last_editor.as_ref().map(|row| row.get("created_at")),
        }))
    }

    async fn record_document_audit(
        &self,
        id: Uuid,
        actor_id: Option<&str>,
        action: &str,
        detail: Option<&str>,
    ) -> Result<(), String> {
        sqlx::query(
            "INSERT INTO document_audit (document_id, actor_id, action, detail) \
             VALUES ($1, $2, $3, $4)",
        )
        .bind(id)
        .bind(actor_id)
        .bind(action)
        .bind(detail)
        .execute(&self.pool)
        .await
        .map_err(|error| format!("Failed to record document audit: {error}"))?;
        Ok(())
    }

    async fn list_document_audit(
        &self,
        id: Uuid,
        actor_id: Option<&str>,
        limit: i64,
    ) -> Result<Option<Vec<DocumentAuditEntry>>, String> {
        let exists: bool =
            sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM documents WHERE id = $1)")
                .bind(id)
                .fetch_one(&self.pool)
                .await
                .map_err(|error| format!("Failed to check document: {error}"))?;
        if !exists {
            return Ok(None);
        }
        let rows = sqlx::query(
            "SELECT id, actor_id, action, detail, created_at FROM document_audit \
             WHERE document_id = $1 AND ($2::text IS NULL OR actor_id = $2) \
             ORDER BY id DESC LIMIT $3",
        )
        .bind(id)
        .bind(actor_id)
        .bind(limit)
        .fetch_all(&self.pool)
        .await
        .map_err(|error| format!("Failed to list document audit: {error}"))?;
        Ok(Some(
            rows.into_iter()
                .map(|row| DocumentAuditEntry {
                    id: row.get("id"),
                    actor_id: row.get("actor_id"),
                    action: row.get("action"),
                    detail: row.get("detail"),
                    created_at: row.get("created_at"),
                })
                .collect(),
        ))
    }

    async fn list_document_audit_actors(&self, id: Uuid) -> Result<Option<Vec<String>>, String> {
        let exists: bool =
            sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM documents WHERE id = $1)")
                .bind(id)
                .fetch_one(&self.pool)
                .await
                .map_err(|error| format!("Failed to check document: {error}"))?;
        if !exists {
            return Ok(None);
        }
        let actors = sqlx::query_scalar(
            "SELECT DISTINCT actor_id FROM document_audit \
             WHERE document_id = $1 AND actor_id IS NOT NULL \
             ORDER BY actor_id",
        )
        .bind(id)
        .fetch_all(&self.pool)
        .await
        .map_err(|error| format!("Failed to list document audit actors: {error}"))?;
        Ok(Some(actors))
    }

    async fn update_document_properties(
        &self,
        id: Uuid,
        properties: &Value,
    ) -> Result<Option<DocumentSummary>, String> {
        let row = sqlx::query(
            "UPDATE documents SET properties = properties || $2::jsonb, updated_at = now() \
             WHERE id = $1 \
             RETURNING id, created_at, updated_at, deleted_at, deleted_by, properties",
        )
        .bind(id)
        .bind(Json(properties))
        .fetch_optional(&self.pool)
        .await
        .map_err(|error| format!("Failed to update document properties: {error}"))?;

        Ok(row.map(|row| DocumentSummary {
            id: row.get("id"),
            created_at: row.get("created_at"),
            updated_at: row.get("updated_at"),
            deleted_at: row.get("deleted_at"),
            deleted_by: row.get("deleted_by"),
            properties: row.get::<Json<Value>, _>("properties").0,
        }))
    }

    async fn delete_document(&self, id: Uuid, actor_id: &str) -> Result<bool, String> {
        let result = sqlx::query(
            "UPDATE documents SET deleted_at = now(), deleted_by = $2, updated_at = now() \
             WHERE id = $1 AND deleted_at IS NULL",
        )
        .bind(id)
        .bind(actor_id)
        .execute(&self.pool)
        .await
        .map_err(|error| format!("Failed to move document to trash: {error}"))?;
        Ok(result.rows_affected() > 0)
    }

    async fn restore_document(&self, id: Uuid) -> Result<Option<DocumentSummary>, String> {
        let row = sqlx::query(
            "UPDATE documents SET deleted_at = NULL, deleted_by = NULL, updated_at = now() \
             WHERE id = $1 AND deleted_at IS NOT NULL \
             RETURNING id, created_at, updated_at, deleted_at, deleted_by, properties",
        )
        .bind(id)
        .fetch_optional(&self.pool)
        .await
        .map_err(|error| format!("Failed to restore document: {error}"))?;

        Ok(row.map(|row| DocumentSummary {
            id: row.get("id"),
            created_at: row.get("created_at"),
            updated_at: row.get("updated_at"),
            deleted_at: row.get("deleted_at"),
            deleted_by: row.get("deleted_by"),
            properties: row.get::<Json<Value>, _>("properties").0,
        }))
    }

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

    async fn purge_trashed_before(&self, before: DateTime<Utc>) -> Result<u64, String> {
        let result =
            sqlx::query("DELETE FROM documents WHERE deleted_at IS NOT NULL AND deleted_at < $1")
                .bind(before)
                .execute(&self.pool)
                .await
                .map_err(|error| format!("Failed to purge trash: {error}"))?;
        Ok(result.rows_affected())
    }
}

async fn load_updates_after<'e, E>(
    executor: E,
    id: Uuid,
    event_id: i64,
) -> Result<Vec<(i64, Vec<u8>)>, String>
where
    E: sqlx::Executor<'e, Database = sqlx::Postgres>,
{
    let rows = sqlx::query(
        "SELECT id, update_data FROM document_updates \
         WHERE document_id = $1 AND id > $2 ORDER BY id",
    )
    .bind(id)
    .bind(event_id)
    .fetch_all(executor)
    .await
    .map_err(|error| format!("Failed to load document updates: {error}"))?;
    Ok(rows
        .into_iter()
        .map(|row| (row.get("id"), row.get("update_data")))
        .collect())
}
