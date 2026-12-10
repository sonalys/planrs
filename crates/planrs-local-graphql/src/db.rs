use std::collections::BTreeMap;

use gluesql::prelude::{Glue, MemoryStorage, Payload, Value};
use planrs_api::DocumentId;
use serde_json::{Value as JsonValue, json};

use crate::{
    AccessRelation, Document, DocumentInput, DocumentPage, RelationInput, SNAPSHOT_VERSION,
};

const MAX_FOLDER_SEGMENTS: usize = 25;

/// Validates and trims a UUID-path folder key (`FR-GRAPHQL-005`).
pub(crate) fn normalize_folder_key(key: &str) -> Option<String> {
    let trimmed = key.trim_matches('/');
    if trimmed.is_empty() {
        return None;
    }
    let mut segments = 0usize;
    for segment in trimmed.split('/') {
        segments += 1;
        if segments > MAX_FOLDER_SEGMENTS || DocumentId::parse(segment).is_err() {
            return None;
        }
    }
    Some(trimmed.to_string())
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
];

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
            object_id.to_string()
        };
        if !matches!(relation, "" | "viewer" | "editor" | "owner") {
            return Err("Invalid relation".to_string());
        }
        if subject_id == "*" && !matches!(relation, "" | "viewer") {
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
            // Preserve workspace system role grants across offline snapshots so
            // local relation queries never demote workspace admins (FR-ACCESS-016).
            if relation.object_type == "system" {
                if relation.subject_id == "*"
                    || !matches!(relation.relation.as_str(), "admin" | "member")
                {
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
                && !matches!(relation.relation.as_str(), "" | "viewer")
            {
                "viewer".to_string()
            } else {
                relation.relation
            };
            if !matches!(relation_value.as_str(), "" | "viewer" | "editor" | "owner") {
                return Err("Invalid relation".to_string());
            }
            if relation_value == "owner" && relation.object_type != "document" {
                return Err("Only documents have owners".to_string());
            }
            // Normalize valid folder paths while keeping legacy server keys
            // importable without breaking offline sync.
            let object_id = if relation.object_type == "folder" {
                normalize_folder_key(&relation.object_id).unwrap_or(relation.object_id)
            } else {
                relation.object_id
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
