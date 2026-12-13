use std::collections::{BTreeMap, HashMap, HashSet};

use chrono::{DateTime, SecondsFormat, Utc};
use gluesql::prelude::{Glue, MemoryStorage, Payload, Value};
use planrs_api::{
    BlobKindFilter, DocumentId, ObjectId, SubjectId, clamp_blob_limit, format_blob_cursor,
    matches_blob_search, parse_blob_cursor, parse_blob_kind, parse_blob_search_tokens,
};
use planrs_auth::{
    AccessControl, AccessRelation as AuthAccessRelation, WORKSPACE_FOLDER, parent_folder_key,
    resolve_inherited_relations, valid_folder_key,
};
use serde_json::{Value as JsonValue, json};

use crate::{
    AccessRelation, Document, DocumentInput, DocumentPage, LocalUploadedBlobMeta, RelationInput,
    SNAPSHOT_VERSION, UploadedBlob, UploadedBlobInput, UploadedBlobPage,
};

/// Validates, trims, and canonicalizes a UUID-path folder key (`FR-GRAPHQL-005`).
pub(crate) fn normalize_folder_key(key: &str) -> Option<String> {
    valid_folder_key(key)
}

fn canonical_document_id(id: &str) -> String {
    DocumentId::parse(id).map_or_else(|_| id.to_string(), |parsed| parsed.to_string())
}

const SCHEMA_STATEMENTS: &[&str] = &[
    "CREATE TABLE IF NOT EXISTS documents (\
        id TEXT PRIMARY KEY, \
        created_at TEXT, \
        updated_at TEXT, \
        deleted_at TEXT, \
        deleted_by TEXT, \
        properties TEXT\
    )",
    "CREATE TABLE IF NOT EXISTS relations (\
        key TEXT PRIMARY KEY, \
        subject_id TEXT, \
        object_type TEXT, \
        object_id TEXT, \
        relation TEXT\
    )",
    "CREATE TABLE IF NOT EXISTS uploaded_blobs (\
        id TEXT PRIMARY KEY, \
        owner_id TEXT, \
        name TEXT, \
        media_type TEXT, \
        size INT, \
        sha256 TEXT, \
        created_at TEXT, \
        width INT, \
        height INT\
    )",
];

#[derive(Clone)]
struct StoredUploadedBlob {
    id: String,
    owner_id: Option<String>,
    name: Option<String>,
    media_type: String,
    size: i32,
    sha256: String,
    created_at: String,
    width: Option<i32>,
    height: Option<i32>,
}

fn uploaded_blob_from_row(row: &[Value]) -> Option<StoredUploadedBlob> {
    let name = row.get(2).and_then(text).filter(|value| !value.is_empty());
    Some(StoredUploadedBlob {
        id: text(row.first()?)?,
        owner_id: row.get(1).and_then(text).filter(|value| !value.is_empty()),
        name,
        media_type: row
            .get(3)
            .and_then(text)
            .unwrap_or_else(|| "application/octet-stream".to_string()),
        size: row.get(4).and_then(int_i32).unwrap_or(0).max(0),
        sha256: row.get(5).and_then(text).unwrap_or_default(),
        created_at: row.get(6).and_then(text).unwrap_or_default(),
        width: row.get(7).and_then(int_i32).and_then(valid_dimension),
        height: row.get(8).and_then(int_i32).and_then(valid_dimension),
    })
}

fn valid_dimension(value: i32) -> Option<i32> {
    (1..=100_000).contains(&value).then_some(value)
}

fn parse_timestamp_strict(iso: &str) -> Option<DateTime<Utc>> {
    DateTime::parse_from_rfc3339(iso)
        .ok()
        .map(|dt| dt.with_timezone(&Utc))
}

fn parse_timestamp(iso: &str) -> DateTime<Utc> {
    parse_timestamp_strict(iso).unwrap_or(DateTime::<Utc>::UNIX_EPOCH)
}

fn normalize_owner(owner: Option<&str>) -> Option<&str> {
    owner.filter(|value| !value.is_empty())
}

fn is_image_media_type(media_type: &str) -> bool {
    media_type.to_ascii_lowercase().starts_with("image/")
}

fn document_from_row(row: &[Value]) -> Option<Document> {
    Some(Document::from_parts(
        text(row.first()?)?,
        row.get(1).and_then(text).unwrap_or_default(),
        row.get(2).and_then(text).unwrap_or_default(),
        row.get(3).and_then(text),
        row.get(4).and_then(text),
        row.get(5)
            .and_then(text)
            .unwrap_or_else(|| "{}".to_string()),
    ))
}

fn document_matches(document: &Document, filter: &BTreeMap<String, String>) -> bool {
    let parsed: JsonValue =
        serde_json::from_str(&document.properties).unwrap_or_else(|_| json!({}));
    filter.iter().all(|(key, expected)| {
        parsed
            .get(key)
            .and_then(JsonValue::as_str)
            .is_some_and(|actual| actual == expected)
    })
}

pub(crate) struct LocalDatabase {
    glue: Glue<MemoryStorage>,
}

impl LocalDatabase {
    pub(crate) fn new() -> Self {
        let mut glue = Glue::new(MemoryStorage::default());
        for statement in SCHEMA_STATEMENTS {
            if let Err(error) = glue.execute(statement) {
                panic!("local schema initialization failed: {error}");
            }
        }
        Self { glue }
    }

    pub(crate) fn from_snapshot(snapshot: &[u8]) -> Result<Self, String> {
        let (version, storage): (u32, MemoryStorage) =
            postcard::from_bytes(snapshot).map_err(|error| error.to_string())?;
        if version != SNAPSHOT_VERSION {
            return Err(format!(
                "local graphql snapshot version {version} is not supported"
            ));
        }
        Ok(Self {
            glue: Glue::new(storage),
        })
    }

    pub(crate) fn snapshot(&self) -> Result<Vec<u8>, String> {
        postcard::to_allocvec(&(SNAPSHOT_VERSION, &self.glue.storage))
            .map_err(|error| error.to_string())
    }

    pub(crate) fn documents(
        &mut self,
        filter: &BTreeMap<String, String>,
        before: Option<&str>,
        limit: usize,
        trashed: bool,
    ) -> Result<DocumentPage, String> {
        let rows = self.select_rows(
            "SELECT id, created_at, updated_at, deleted_at, deleted_by, properties \
             FROM documents ORDER BY id DESC",
        )?;
        let mut documents = rows
            .iter()
            .filter_map(|row| document_from_row(row))
            .filter(|document| document.deleted_at.is_some() == trashed)
            .filter(|document| document_matches(document, filter))
            .filter(|document| before.is_none_or(|before| document.id.as_str() < before))
            .collect::<Vec<_>>();
        let has_more = documents.len() > limit;
        documents.truncate(limit);
        let next_cursor = has_more
            .then(|| documents.last().map(|document| document.id.clone()))
            .flatten();
        Ok(DocumentPage {
            items: documents,
            next_cursor,
        })
    }

    pub(crate) fn document(&mut self, id: &str) -> Result<Option<Document>, String> {
        let rows = self.select_rows(
            "SELECT id, created_at, updated_at, deleted_at, deleted_by, properties \
             FROM documents ORDER BY id DESC",
        )?;
        Ok(rows
            .iter()
            .filter_map(|row| document_from_row(row))
            .find(|document| document.id == id))
    }

    pub(crate) fn all_documents(&mut self) -> Result<Vec<Document>, String> {
        let rows = self.select_rows(
            "SELECT id, created_at, updated_at, deleted_at, deleted_by, properties \
             FROM documents ORDER BY id DESC",
        )?;
        Ok(rows
            .iter()
            .filter_map(|row| document_from_row(row))
            .collect())
    }

    pub(crate) fn relations(
        &mut self,
        subject_id: Option<&str>,
        object_type: Option<&str>,
        object_id: Option<&str>,
    ) -> Result<Vec<AccessRelation>, String> {
        let rows = self.select_rows(
            "SELECT subject_id, object_type, object_id, relation \
             FROM relations ORDER BY subject_id, object_type, object_id",
        )?;
        Ok(rows
            .into_iter()
            .filter_map(|row| {
                Some(AccessRelation {
                    subject_id: text(row.first()?)?,
                    object_type: text(row.get(1)?)?,
                    object_id: text(row.get(2)?)?,
                    relation: text(row.get(3)?)?,
                })
            })
            .filter(|relation| {
                subject_id.is_none_or(|value| relation.subject_id == value)
                    && object_type.is_none_or(|value| relation.object_type == value)
                    && object_id.is_none_or(|value| relation.object_id == value)
            })
            .collect())
    }

    pub(crate) fn inherited_relations(
        &mut self,
        object_type: &str,
        object_id: &str,
    ) -> Result<Vec<AccessRelation>, String> {
        if !matches!(object_type, "document" | "folder") {
            return Err("Invalid object type".to_string());
        }
        let chain = if object_type == "folder" {
            let key =
                normalize_folder_key(object_id).ok_or_else(|| "Invalid folder key".to_string())?;
            parent_folder_key(&key).map_or_default(|parent| AccessControl::folder_chain(&parent))
        } else {
            let Some(document) = self.document(object_id)? else {
                return Ok(Vec::new());
            };
            let properties: JsonValue =
                serde_json::from_str(&document.properties).unwrap_or_else(|_| json!({}));
            properties
                .get("folder")
                .and_then(JsonValue::as_str)
                .and_then(valid_folder_key)
                .map_or_default(|folder| AccessControl::folder_chain(&folder))
        };
        if chain.is_empty() {
            return Ok(Vec::new());
        }
        let to_auth = |rows: Vec<AccessRelation>| -> Vec<AuthAccessRelation> {
            rows.into_iter()
                .filter_map(|row| {
                    let subject_id = SubjectId::parse(&row.subject_id).ok()?;
                    Some(AuthAccessRelation {
                        subject_id,
                        object_type: row.object_type,
                        object_id: ObjectId::from(row.object_id),
                        relation: row.relation,
                    })
                })
                .collect()
        };
        let folder_rows = to_auth(self.relations(None, Some("folder"), None)?);
        let system_rows = to_auth(self.relations(None, Some("system"), None)?);
        Ok(
            resolve_inherited_relations(&chain, &folder_rows, &system_rows)
                .into_iter()
                .map(|row| AccessRelation {
                    subject_id: row.subject_id.to_string(),
                    object_type: row.object_type,
                    object_id: row.object_id.to_string(),
                    relation: row.relation,
                })
                .collect(),
        )
    }

    pub(crate) fn upsert_document(&mut self, document: DocumentInput) -> Result<(), String> {
        self.glue
            .execute_with_params(
                "DELETE FROM documents WHERE id = $1",
                gluesql::params![document.id.clone()],
            )
            .map_err(|error| error.to_string())?;
        self.glue
            .execute_with_params(
                "INSERT INTO documents \
                    (id, created_at, updated_at, deleted_at, deleted_by, properties) \
                 VALUES ($1, $2, $3, $4, $5, $6)",
                gluesql::params![
                    document.id,
                    document.created_at,
                    document.updated_at,
                    document.deleted_at,
                    document.deleted_by,
                    document.properties
                ],
            )
            .map_err(|error| error.to_string())?;
        Ok(())
    }

    pub(crate) fn upsert_documents(&mut self, documents: Vec<DocumentInput>) -> Result<(), String> {
        for document in documents {
            self.upsert_document(document)?;
        }
        Ok(())
    }

    pub(crate) fn replace_documents(
        &mut self,
        documents: Vec<DocumentInput>,
    ) -> Result<(), String> {
        self.glue
            .execute("DELETE FROM documents")
            .map_err(|error| error.to_string())?;
        self.upsert_documents(documents)
    }

    pub(crate) fn delete_document(&mut self, id: &str) -> Result<(), String> {
        self.glue
            .execute_with_params("DELETE FROM documents WHERE id = $1", gluesql::params![id])
            .map_err(|error| error.to_string())?;
        Ok(())
    }

    pub(crate) fn set_relation(
        &mut self,
        subject_id: &str,
        object_type: &str,
        object_id: &str,
        relation: &str,
    ) -> Result<(), String> {
        if !matches!(object_type, "document" | "folder") {
            return Err("Invalid object type".to_string());
        }
        let object_id = if object_type == "folder" {
            normalize_folder_key(object_id).ok_or_else(|| "Invalid folder key".to_string())?
        } else {
            canonical_document_id(object_id)
        };
        if !matches!(relation, "" | "viewer" | "editor" | "owner" | "none") {
            return Err("Invalid relation".to_string());
        }
        if subject_id == SubjectId::INHERIT {
            if !matches!(relation, "" | "none") {
                return Err("Inheritance override only accepts 'none'".to_string());
            }
            if object_type == "folder" && object_id == WORKSPACE_FOLDER && relation == "none" {
                return Err(
                    "The workspace root folder has no parent folder to inherit from".to_string(),
                );
            }
        }
        if subject_id == "*" && !matches!(relation, "" | "viewer" | "none") {
            return Err("Public link access is read-only".to_string());
        }
        if relation == "owner" && object_type != "document" {
            return Err("Only documents have owners".to_string());
        }
        // FR-ACCESS-003, FR-GRAPHQL-004: an existing owner cannot be removed or
        // demoted to a lower grant; ownership must be transferred instead.
        if relation != "owner"
            && self
                .relations(Some(subject_id), Some(object_type), Some(&object_id))?
                .iter()
                .any(|existing| existing.relation == "owner")
        {
            return Err("Transfer ownership instead of removing or demoting the owner".to_string());
        }
        // Ownership is unique: moving it clears the previous owner before the
        // new owner tuple is written.
        if relation == "owner" {
            self.glue
                .execute_with_params(
                    "DELETE FROM relations \
                     WHERE object_type = $1 AND object_id = $2 AND relation = 'owner'",
                    gluesql::params![object_type, object_id.as_str()],
                )
                .map_err(|error| error.to_string())?;
        }
        self.write_relation(subject_id, object_type, &object_id, relation)
    }

    fn write_relation(
        &mut self,
        subject_id: &str,
        object_type: &str,
        object_id: &str,
        relation: &str,
    ) -> Result<(), String> {
        let key = format!("{subject_id}|{object_type}|{object_id}");
        self.glue
            .execute_with_params(
                "DELETE FROM relations WHERE key = $1",
                gluesql::params![key.clone()],
            )
            .map_err(|error| error.to_string())?;
        if !relation.is_empty() {
            self.glue
                .execute_with_params(
                    "INSERT INTO relations (key, subject_id, object_type, object_id, relation) \
                     VALUES ($1, $2, $3, $4, $5)",
                    gluesql::params![key, subject_id, object_type, object_id, relation],
                )
                .map_err(|error| error.to_string())?;
        }
        Ok(())
    }

    pub(crate) fn upsert_relations(&mut self, relations: Vec<RelationInput>) -> Result<(), String> {
        for relation in relations {
            self.set_relation(
                &relation.subject_id,
                &relation.object_type,
                &relation.object_id,
                &relation.relation,
            )?;
        }
        Ok(())
    }

    pub(crate) fn replace_relations(
        &mut self,
        relations: Vec<RelationInput>,
    ) -> Result<(), String> {
        // Validate and normalize every snapshot row before wiping the table so
        // an invalid input never leaves `relations` partially cleared.
        let mut prepared = Vec::with_capacity(relations.len());
        for relation in relations {
            // Preserve workspace system admin grants across offline snapshots so
            // local relation queries never demote workspace admins (FR-ACCESS-016).
            if relation.object_type == "system" {
                if relation.subject_id == "*" || relation.relation.as_str() != "admin" {
                    return Err("Invalid relation".to_string());
                }
                prepared.push((
                    relation.subject_id,
                    relation.object_type,
                    relation.object_id,
                    relation.relation,
                ));
                continue;
            }
            if !matches!(relation.object_type.as_str(), "document" | "folder") {
                return Err("Invalid object type".to_string());
            }
            // A server snapshot may still contain a legacy public editor
            // grant. Import it as viewer instead of failing the whole sync;
            // the access model would cap it at read anyway.
            let relation_value = if relation.subject_id == "*"
                && !matches!(relation.relation.as_str(), "" | "viewer" | "none")
            {
                "viewer".to_string()
            } else {
                relation.relation
            };
            if !matches!(
                relation_value.as_str(),
                "" | "viewer" | "editor" | "owner" | "none"
            ) {
                return Err("Invalid relation".to_string());
            }
            if relation.subject_id == SubjectId::INHERIT
                && !matches!(relation_value.as_str(), "" | "none")
            {
                return Err("Inheritance override only accepts 'none'".to_string());
            }
            if relation_value == "owner" && relation.object_type != "document" {
                return Err("Only documents have owners".to_string());
            }
            // Normalize valid folder paths while keeping legacy server keys
            // importable without breaking offline sync.
            let object_id = if relation.object_type == "folder" {
                normalize_folder_key(&relation.object_id).unwrap_or(relation.object_id)
            } else {
                canonical_document_id(&relation.object_id)
            };
            prepared.push((
                relation.subject_id,
                relation.object_type,
                object_id,
                relation_value,
            ));
        }

        self.glue
            .execute("DELETE FROM relations")
            .map_err(|error| error.to_string())?;
        // Bulk snapshot replacement intentionally allows later rows in the
        // batch to supersede earlier duplicate tuples (for example stale cached
        // owner rows followed by post-transfer `[userA:editor, userB:owner]`).
        for (subject_id, object_type, object_id, relation_value) in prepared {
            if relation_value == "owner" {
                self.glue
                    .execute_with_params(
                        "DELETE FROM relations \
                         WHERE object_type = $1 AND object_id = $2 AND relation = 'owner'",
                        gluesql::params![object_type.as_str(), object_id.as_str()],
                    )
                    .map_err(|error| error.to_string())?;
            }
            self.write_relation(&subject_id, &object_type, &object_id, &relation_value)?;
        }
        Ok(())
    }

    pub(crate) fn uploaded_blobs(
        &mut self,
        owner_id: Option<&str>,
        q: Option<&str>,
        kind: Option<&str>,
        before: Option<&str>,
        limit: Option<i32>,
    ) -> Result<UploadedBlobPage, String> {
        let kind = parse_blob_kind(kind).map_err(str::to_string)?;
        let tokens = parse_blob_search_tokens(q).map_err(str::to_string)?;
        let before = parse_blob_cursor(before).map_err(str::to_string)?;
        let limit = usize::try_from(clamp_blob_limit(limit)).unwrap_or(24);
        let Some(owner) = normalize_owner(owner_id) else {
            return Ok(UploadedBlobPage {
                items: Vec::new(),
                next_cursor: None,
            });
        };

        let mut rows = self
            .all_uploaded_blobs()?
            .into_iter()
            .filter(|row| row.owner_id.as_deref() == Some(owner))
            .filter(|row| kind == BlobKindFilter::All || is_image_media_type(&row.media_type))
            .filter(|row| {
                matches_blob_search(row.name.as_deref().unwrap_or(""), &row.media_type, &tokens)
            })
            .filter(|row| {
                before.is_none_or(|(before_ts, before_id)| {
                    let row_ts = parse_timestamp(&row.created_at);
                    let row_id = DocumentId::parse(&row.id).ok();
                    match row_id {
                        Some(id) => (row_ts, id) < (before_ts, before_id),
                        None => row_ts < before_ts,
                    }
                })
            })
            .collect::<Vec<_>>();

        rows.sort_by(|left, right| {
            let left_key = (parse_timestamp(&left.created_at), left.id.as_str());
            let right_key = (parse_timestamp(&right.created_at), right.id.as_str());
            right_key.cmp(&left_key)
        });

        let has_more = rows.len() > limit;
        rows.truncate(limit);
        let next_cursor = has_more
            .then(|| {
                rows.last().map(|last| {
                    DocumentId::parse(&last.id).map_or_else(
                        |_| format!("{}|{}", last.created_at, last.id),
                        |id| format_blob_cursor(parse_timestamp(&last.created_at), id),
                    )
                })
            })
            .flatten();

        Ok(UploadedBlobPage {
            items: rows
                .into_iter()
                .map(|row| UploadedBlob {
                    id: row.id,
                    name: row.name,
                    media_type: row.media_type,
                    size: row.size,
                    sha256: row.sha256,
                    created_at: row.created_at,
                })
                .collect(),
            next_cursor,
        })
    }

    pub(crate) fn uploaded_blob_meta(
        &mut self,
        id: &str,
    ) -> Result<Option<LocalUploadedBlobMeta>, String> {
        let canonical = canonical_document_id(id);
        let payloads = self
            .glue
            .execute_with_params(
                "SELECT id, owner_id, width, height FROM uploaded_blobs WHERE id = $1",
                gluesql::params![canonical.as_str()],
            )
            .map_err(|error| error.to_string())?;
        for payload in payloads {
            if let Payload::Select { rows, .. } = payload
                && let Some(row) = rows.first()
            {
                let Some(row_id) = row.first().and_then(text) else {
                    return Ok(None);
                };
                return Ok(Some(LocalUploadedBlobMeta {
                    id: row_id,
                    owner_id: row.get(1).and_then(text).filter(|value| !value.is_empty()),
                    width: row.get(2).and_then(int_i32).and_then(valid_dimension),
                    height: row.get(3).and_then(int_i32).and_then(valid_dimension),
                }));
            }
        }
        Ok(None)
    }

    pub(crate) fn upsert_uploaded_blobs(
        &mut self,
        blobs: Vec<UploadedBlobInput>,
    ) -> Result<(), String> {
        if blobs.is_empty() {
            return Ok(());
        }
        let mut existing: HashMap<String, StoredUploadedBlob> = self
            .all_uploaded_blobs()?
            .into_iter()
            .map(|row| (row.id.clone(), row))
            .collect();
        for blob in blobs {
            let id = canonical_document_id(&blob.id);
            let prior = existing.get(&id);
            let stored = self.write_uploaded_blob(&id, blob, prior, None)?;
            existing.insert(id, stored);
        }
        Ok(())
    }

    pub(crate) fn reconcile_uploaded_blobs(
        &mut self,
        owner_id: Option<&str>,
        kind: Option<&str>,
        blobs: Vec<UploadedBlobInput>,
        has_more: bool,
    ) -> Result<(), String> {
        let kind = parse_blob_kind(kind).map_err(str::to_string)?;
        let Some(owner) = normalize_owner(owner_id) else {
            return Ok(());
        };
        let existing = self.all_uploaded_blobs()?;
        let mut prior_by_id: HashMap<String, StoredUploadedBlob> = existing
            .iter()
            .map(|row| (row.id.clone(), row.clone()))
            .collect();

        let mut keep_ids = HashSet::with_capacity(blobs.len());
        let mut oldest: Option<(DateTime<Utc>, String)> = None;
        for blob in blobs {
            let id = canonical_document_id(&blob.id);
            keep_ids.insert(id.clone());
            let stored = self.write_uploaded_blob(&id, blob, prior_by_id.get(&id), Some(owner))?;
            if has_more && let Some(created_ts) = parse_timestamp_strict(&stored.created_at) {
                let key = (created_ts, id.clone());
                if oldest.as_ref().is_none_or(|current| key < *current) {
                    oldest = Some(key);
                }
            }
            prior_by_id.insert(id, stored);
        }

        for row in &existing {
            if row.owner_id.as_deref() != Some(owner) {
                continue;
            }
            if kind == BlobKindFilter::Image && !is_image_media_type(&row.media_type) {
                continue;
            }
            if keep_ids.contains(&row.id) {
                continue;
            }
            let should_delete = if !has_more {
                true
            } else if let Some((oldest_ts, oldest_id)) = &oldest {
                (parse_timestamp(&row.created_at), row.id.as_str())
                    >= (*oldest_ts, oldest_id.as_str())
            } else {
                false
            };
            if should_delete {
                self.glue
                    .execute_with_params(
                        "DELETE FROM uploaded_blobs WHERE id = $1",
                        gluesql::params![row.id.as_str()],
                    )
                    .map_err(|error| error.to_string())?;
            }
        }
        Ok(())
    }

    fn all_uploaded_blobs(&mut self) -> Result<Vec<StoredUploadedBlob>, String> {
        let rows = self.select_rows(
            "SELECT id, owner_id, name, media_type, size, sha256, created_at, width, height \
             FROM uploaded_blobs",
        )?;
        Ok(rows
            .iter()
            .filter_map(|row| uploaded_blob_from_row(row))
            .collect())
    }

    fn write_uploaded_blob(
        &mut self,
        id: &str,
        incoming: UploadedBlobInput,
        prior: Option<&StoredUploadedBlob>,
        fallback_owner: Option<&str>,
    ) -> Result<StoredUploadedBlob, String> {
        let owner_id = incoming
            .owner_id
            .filter(|value| !value.is_empty())
            .or_else(|| {
                fallback_owner
                    .filter(|value| !value.is_empty())
                    .map(str::to_string)
            })
            .or_else(|| prior.and_then(|entry| entry.owner_id.clone()));
        let name = incoming.name.filter(|value| !value.is_empty());
        let media_type = if incoming.media_type.is_empty() {
            prior.map_or_else(
                || "application/octet-stream".to_string(),
                |entry| entry.media_type.clone(),
            )
        } else {
            incoming.media_type
        };
        let size_i32 = incoming.size.max(0);
        let size = i64::from(size_i32);
        let sha256 = if incoming.sha256.is_empty() {
            prior.map_or_else(String::new, |entry| entry.sha256.clone())
        } else {
            incoming.sha256
        };
        let created_at = if incoming.created_at.is_empty() {
            prior.map_or_else(
                || Utc::now().to_rfc3339_opts(SecondsFormat::AutoSi, true),
                |entry| entry.created_at.clone(),
            )
        } else {
            incoming.created_at
        };
        let dims = incoming
            .width
            .and_then(valid_dimension)
            .zip(incoming.height.and_then(valid_dimension))
            .or_else(|| prior.and_then(|entry| entry.width.zip(entry.height)));
        let width_i32 = dims.map(|(w, _)| w);
        let height_i32 = dims.map(|(_, h)| h);
        let width = width_i32.map(i64::from);
        let height = height_i32.map(i64::from);

        self.glue
            .execute_with_params(
                "DELETE FROM uploaded_blobs WHERE id = $1",
                gluesql::params![id],
            )
            .map_err(|error| error.to_string())?;
        self.glue
            .execute_with_params(
                "INSERT INTO uploaded_blobs \
                    (id, owner_id, name, media_type, size, sha256, created_at, width, height) \
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)",
                gluesql::params![
                    id,
                    owner_id.clone(),
                    name.clone(),
                    media_type.clone(),
                    size,
                    sha256.clone(),
                    created_at.clone(),
                    width,
                    height
                ],
            )
            .map_err(|error| error.to_string())?;
        Ok(StoredUploadedBlob {
            id: id.to_string(),
            owner_id,
            name,
            media_type,
            size: size_i32,
            sha256,
            created_at,
            width: width_i32,
            height: height_i32,
        })
    }

    fn select_rows(&mut self, sql: &str) -> Result<Vec<Vec<Value>>, String> {
        let payloads = self.glue.execute(sql).map_err(|error| error.to_string())?;
        let mut rows = Vec::new();
        for payload in payloads {
            if let Payload::Select { rows: selected, .. } = payload {
                rows.extend(selected);
            }
        }
        Ok(rows)
    }
}

fn text(value: &Value) -> Option<String> {
    match value {
        Value::Str(value) => Some(value.clone()),
        Value::I64(value) => Some(value.to_string()),
        _ => None,
    }
}

fn int_i32(value: &Value) -> Option<i32> {
    match value {
        Value::I64(value) => i32::try_from(*value).ok(),
        _ => None,
    }
}
