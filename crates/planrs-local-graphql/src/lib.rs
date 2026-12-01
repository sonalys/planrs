//! Local GraphQL workspace engine.
//!
//! This crate packages a GraphQL schema and a portable SQL database entirely in
//! WebAssembly:
//!
//! * [`juniper`] executes the schema synchronously (no async runtime, no HTTP).
//! * [`gluesql`] runs SQL in Rust over an in-memory [`MemoryStorage`].
//! * `MemoryStorage` is bincode-serializable, so the host persists one snapshot
//!   (for example in `IndexedDB`) and restores it on the next boot.
//!
//! The browser owns persistence; this module owns query execution and schema
//! validation. The same operations can therefore run locally, offline, and
//! against the server's Postgres adapter.

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex, OnceLock};

use gluesql::prelude::{Glue, MemoryStorage, Payload, Value};
use juniper::{
    EmptySubscription, FieldResult, GraphQLInputObject, GraphQLObject, RootNode, Variables,
    graphql_object,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value as JsonValue, json};

const SNAPSHOT_VERSION: u32 = 2;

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

#[derive(Clone, Debug, GraphQLObject)]
pub struct Document {
    pub id: String,
    pub created_at: String,
    pub updated_at: String,
    pub deleted_at: Option<String>,
    pub deleted_by: Option<String>,
    /// Raw JSON object from the document properties.
    pub properties: String,
    pub title: Option<String>,
    pub content_type: Option<String>,
    pub folder: Option<String>,
    pub parent: Option<String>,
}

impl Document {
    /// Build a document DTO from the SQL/projection fields. Used by the
    /// server's GraphQL adapter so local and remote responses share one shape.
    pub fn from_parts(
        id: String,
        created_at: String,
        updated_at: String,
        deleted_at: Option<String>,
        deleted_by: Option<String>,
        properties: String,
    ) -> Self {
        let parsed: JsonValue = serde_json::from_str(&properties).unwrap_or(json!({}));
        let read = |key: &str| {
            parsed
                .get(key)
                .and_then(JsonValue::as_str)
                .map(str::to_string)
        };
        Self {
            id,
            created_at,
            updated_at,
            deleted_at,
            deleted_by,
            title: read("title"),
            content_type: read("content_type"),
            folder: read("folder"),
            parent: read("parent"),
            properties,
        }
    }

    fn from_row(row: &[Value]) -> Option<Self> {
        Some(Self::from_parts(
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

    fn matches(&self, filter: &BTreeMap<String, String>) -> bool {
        let parsed: JsonValue = serde_json::from_str(&self.properties).unwrap_or(json!({}));
        filter.iter().all(|(key, expected)| {
            parsed
                .get(key)
                .and_then(JsonValue::as_str)
                .is_some_and(|actual| actual == expected)
        })
    }
}

#[derive(Clone, Debug, GraphQLObject)]
pub struct DocumentPage {
    pub items: Vec<Document>,
    pub next_cursor: Option<String>,
}

#[derive(Clone, Debug, GraphQLObject)]
pub struct AccessRelation {
    pub subject_id: String,
    pub object_type: String,
    pub object_id: String,
    pub relation: String,
}

#[derive(Clone, Debug, GraphQLInputObject, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DocumentInput {
    pub id: String,
    pub created_at: String,
    pub updated_at: String,
    pub deleted_at: Option<String>,
    pub deleted_by: Option<String>,
    pub properties: String,
}

#[derive(Clone, Debug, GraphQLInputObject, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RelationInput {
    pub subject_id: String,
    pub object_type: String,
    pub object_id: String,
    pub relation: String,
}

struct LocalDatabase {
    glue: Glue<MemoryStorage>,
}

impl LocalDatabase {
    fn new() -> Self {
        let mut glue = Glue::new(MemoryStorage::default());
        for statement in SCHEMA_STATEMENTS {
            if let Err(error) = glue.execute(statement) {
                panic!("local schema initialization failed: {error}");
            }
        }
        Self { glue }
    }

    fn from_snapshot(snapshot: &[u8]) -> Result<Self, String> {
        let (version, storage): (u32, MemoryStorage) =
            bincode::deserialize(snapshot).map_err(|error| error.to_string())?;
        if version != SNAPSHOT_VERSION {
            return Err(format!(
                "local graphql snapshot version {version} is not supported"
            ));
        }
        Ok(Self {
            glue: Glue::new(storage),
        })
    }

    fn snapshot(&self) -> Result<Vec<u8>, String> {
        bincode::serialize(&(SNAPSHOT_VERSION, &self.glue.storage))
            .map_err(|error| error.to_string())
    }

    fn documents(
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
            .filter_map(|row| Document::from_row(row))
            .filter(|document| document.deleted_at.is_some() == trashed)
            .filter(|document| document.matches(filter))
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

    fn document(&mut self, id: &str) -> Result<Option<Document>, String> {
        let rows = self.select_rows(
            "SELECT id, created_at, updated_at, deleted_at, deleted_by, properties \
             FROM documents ORDER BY id DESC",
        )?;
        Ok(rows
            .iter()
            .filter_map(|row| Document::from_row(row))
            .find(|document| document.id == id))
    }

    fn all_documents(&mut self) -> Result<Vec<Document>, String> {
        let rows = self.select_rows(
            "SELECT id, created_at, updated_at, deleted_at, deleted_by, properties \
             FROM documents ORDER BY id DESC",
        )?;
        Ok(rows
            .iter()
            .filter_map(|row| Document::from_row(row))
            .collect())
    }

    fn relations(
        &mut self,
        subject_id: Option<&str>,
        object_type: Option<&str>,
        object_id: Option<&str>,
    ) -> Result<Vec<AccessRelation>, String> {
        let mut rows = self.select_rows(
            "SELECT subject_id, object_type, object_id, relation \
             FROM relations ORDER BY subject_id, object_type, object_id",
        )?;
        Ok(rows
            .drain(..)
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

    fn upsert_document(&mut self, document: DocumentInput) -> Result<(), String> {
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

    fn upsert_documents(&mut self, documents: Vec<DocumentInput>) -> Result<(), String> {
        for document in documents {
            self.upsert_document(document)?;
        }
        Ok(())
    }

    fn replace_documents(&mut self, documents: Vec<DocumentInput>) -> Result<(), String> {
        self.glue
            .execute("DELETE FROM documents")
            .map_err(|error| error.to_string())?;
        self.upsert_documents(documents)
    }

    fn delete_document(&mut self, id: &str) -> Result<(), String> {
        self.glue
            .execute_with_params("DELETE FROM documents WHERE id = $1", gluesql::params![id])
            .map_err(|error| error.to_string())?;
        Ok(())
    }

    fn set_relation(
        &mut self,
        subject_id: &str,
        object_type: &str,
        object_id: &str,
        relation: &str,
    ) -> Result<(), String> {
        if !matches!(object_type, "document" | "folder") {
            return Err("Invalid object type".to_string());
        }
        if !matches!(relation, "" | "viewer" | "editor" | "owner") {
            return Err("Invalid relation".to_string());
        }
        if subject_id == "*" && !matches!(relation, "" | "viewer") {
            return Err("Public link access is read-only".to_string());
        }
        if relation == "owner" && object_type != "document" {
            return Err("Only documents have owners".to_string());
        }
        if relation.is_empty()
            && self
                .relations(Some(subject_id), Some(object_type), Some(object_id))?
                .iter()
                .any(|relation| relation.relation == "owner")
        {
            return Err("Transfer ownership instead of removing the owner".to_string());
        }
        // Ownership is unique: moving it clears the previous owner before the
        // new owner tuple is written.
        if relation == "owner" {
            self.glue
                .execute_with_params(
                    "DELETE FROM relations \
                     WHERE object_type = $1 AND object_id = $2 AND relation = 'owner'",
                    gluesql::params![object_type, object_id],
                )
                .map_err(|error| error.to_string())?;
        }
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

    fn upsert_relations(&mut self, relations: Vec<RelationInput>) -> Result<(), String> {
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

    fn replace_relations(&mut self, relations: Vec<RelationInput>) -> Result<(), String> {
        self.glue
            .execute("DELETE FROM relations")
            .map_err(|error| error.to_string())?;
        for relation in relations {
            // A server snapshot may still contain a legacy public editor
            // grant. Import it as viewer instead of failing the whole sync;
            // the access model would cap it at read anyway.
            let relation_value = if relation.subject_id == "*"
                && !matches!(relation.relation.as_str(), "" | "viewer")
            {
                "viewer"
            } else {
                relation.relation.as_str()
            };
            self.set_relation(
                &relation.subject_id,
                &relation.object_type,
                &relation.object_id,
                relation_value,
            )?;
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
        Value::Null => None,
        _ => None,
    }
}

/// Per-instance local GraphQL engine. The workspace core owns one of these;
/// the standalone module keeps a global one for its own tests/back-compat.
pub struct LocalGraphql {
    database: Arc<Mutex<LocalDatabase>>,
}

impl LocalGraphql {
    pub fn new() -> Self {
        Self {
            database: Arc::new(Mutex::new(LocalDatabase::new())),
        }
    }

    pub fn restore(snapshot: &[u8]) -> Result<Self, String> {
        Ok(Self {
            database: Arc::new(Mutex::new(LocalDatabase::from_snapshot(snapshot)?)),
        })
    }

    pub fn snapshot(&self) -> Result<Vec<u8>, String> {
        let database = self.database.lock().map_err(|_| "database is poisoned")?;
        database.snapshot()
    }

    pub fn execute(
        &self,
        query: &str,
        variables_json: &str,
        operation_name: Option<&str>,
    ) -> String {
        execute_with_database(self.database.clone(), query, variables_json, operation_name)
    }

    pub fn replace_documents(&self, documents: Vec<DocumentInput>) -> Result<(), String> {
        let mut database = self.database.lock().map_err(|_| "database is poisoned")?;
        database.replace_documents(documents)
    }

    pub fn replace_relations(&self, relations: Vec<RelationInput>) -> Result<(), String> {
        let mut database = self.database.lock().map_err(|_| "database is poisoned")?;
        database.replace_relations(relations)
    }

    pub fn upsert_document(&self, document: DocumentInput) -> Result<(), String> {
        let mut database = self.database.lock().map_err(|_| "database is poisoned")?;
        database.upsert_document(document)
    }

    pub fn document(&self, id: &str) -> Result<Option<Document>, String> {
        let mut database = self.database.lock().map_err(|_| "database is poisoned")?;
        database.document(id)
    }

    pub fn all_documents(&self) -> Result<Vec<Document>, String> {
        let mut database = self.database.lock().map_err(|_| "database is poisoned")?;
        database.all_documents()
    }
}

impl Default for LocalGraphql {
    fn default() -> Self {
        Self::new()
    }
}

fn global_database() -> &'static Arc<Mutex<LocalDatabase>> {
    static DATABASE: OnceLock<Arc<Mutex<LocalDatabase>>> = OnceLock::new();
    DATABASE.get_or_init(|| Arc::new(Mutex::new(LocalDatabase::new())))
}

pub struct Context {
    database: Arc<Mutex<LocalDatabase>>,
}

impl juniper::Context for Context {}

pub struct Query;

#[graphql_object]
impl Query {
    fn documents(
        context: &Context,
        filter_json: Option<String>,
        before: Option<String>,
        limit: Option<i32>,
        trashed: Option<bool>,
    ) -> FieldResult<DocumentPage> {
        let filter = parse_filter(filter_json.as_deref())?;
        let limit = limit.unwrap_or(100).clamp(0, 1000) as usize;
        let mut database = lock_database(context)?;
        database
            .documents(&filter, before.as_deref(), limit, trashed.unwrap_or(false))
            .map_err(field_error)
    }

    fn document(context: &Context, id: String) -> FieldResult<Option<Document>> {
        let mut database = lock_database(context)?;
        database.document(&id).map_err(field_error)
    }

    fn relations(
        context: &Context,
        subject_id: Option<String>,
        object_type: Option<String>,
        object_id: Option<String>,
    ) -> FieldResult<Vec<AccessRelation>> {
        let mut database = lock_database(context)?;
        database
            .relations(
                subject_id.as_deref(),
                object_type.as_deref(),
                object_id.as_deref(),
            )
            .map_err(field_error)
    }

    fn folder_relations(context: &Context, keys: Vec<String>) -> FieldResult<Vec<AccessRelation>> {
        if keys.is_empty() {
            return Ok(Vec::new());
        }
        let mut database = lock_database(context)?;
        database
            .relations(None, Some("folder"), None)
            .map(|relations| {
                relations
                    .into_iter()
                    .filter(|relation| keys.contains(&relation.object_id))
                    .collect()
            })
            .map_err(field_error)
    }

    fn status() -> &'static str {
        "wasm-graphql-ok"
    }
}

pub struct Mutation;

#[graphql_object]
impl Mutation {
    fn upsert_document(context: &Context, document: DocumentInput) -> FieldResult<bool> {
        let mut database = lock_database(context)?;
        database.upsert_document(document).map_err(field_error)?;
        Ok(true)
    }

    fn upsert_documents(context: &Context, documents: Vec<DocumentInput>) -> FieldResult<bool> {
        let mut database = lock_database(context)?;
        database.upsert_documents(documents).map_err(field_error)?;
        Ok(true)
    }

    fn replace_documents(context: &Context, documents: Vec<DocumentInput>) -> FieldResult<bool> {
        let mut database = lock_database(context)?;
        database.replace_documents(documents).map_err(field_error)?;
        Ok(true)
    }

    fn delete_document(context: &Context, id: String) -> FieldResult<bool> {
        let mut database = lock_database(context)?;
        database.delete_document(&id).map_err(field_error)?;
        Ok(true)
    }

    fn set_relation(
        context: &Context,
        subject_id: String,
        object_type: String,
        object_id: String,
        relation: String,
    ) -> FieldResult<bool> {
        let mut database = lock_database(context)?;
        database
            .set_relation(&subject_id, &object_type, &object_id, &relation)
            .map_err(field_error)?;
        Ok(true)
    }

    fn upsert_relations(context: &Context, relations: Vec<RelationInput>) -> FieldResult<bool> {
        let mut database = lock_database(context)?;
        database.upsert_relations(relations).map_err(field_error)?;
        Ok(true)
    }

    fn replace_relations(context: &Context, relations: Vec<RelationInput>) -> FieldResult<bool> {
        let mut database = lock_database(context)?;
        database.replace_relations(relations).map_err(field_error)?;
        Ok(true)
    }

    fn reset(context: &Context) -> FieldResult<bool> {
        let mut database = lock_database(context)?;
        *database = LocalDatabase::new();
        Ok(true)
    }
}

type Schema = RootNode<Query, Mutation, EmptySubscription<Context>>;

fn schema() -> Schema {
    Schema::new(Query, Mutation, EmptySubscription::new())
}

fn lock_database(context: &Context) -> FieldResult<std::sync::MutexGuard<'_, LocalDatabase>> {
    context.database.lock().map_err(|_| {
        juniper::FieldError::new("local graphql database is poisoned", juniper::Value::null())
    })
}

fn field_error(error: String) -> juniper::FieldError {
    juniper::FieldError::new(error, juniper::Value::null())
}

fn parse_filter(filter_json: Option<&str>) -> FieldResult<BTreeMap<String, String>> {
    let Some(filter_json) = filter_json.filter(|value| !value.trim().is_empty()) else {
        return Ok(BTreeMap::new());
    };
    serde_json::from_str(filter_json).map_err(|error| {
        juniper::FieldError::new(
            format!("Invalid document filter: {error}"),
            juniper::Value::null(),
        )
    })
}

/// Execute a GraphQL document against the local database. The returned string
/// is a standard `{data, errors}` JSON envelope.
pub fn execute(query: &str, variables_json: &str, operation_name: Option<&str>) -> String {
    execute_with_database(
        global_database().clone(),
        query,
        variables_json,
        operation_name,
    )
}

fn execute_with_database(
    database: Arc<Mutex<LocalDatabase>>,
    query: &str,
    variables_json: &str,
    operation_name: Option<&str>,
) -> String {
    let context = Context { database };
    let variables: Variables = if variables_json.trim().is_empty() {
        Variables::new()
    } else {
        match serde_json::from_str(variables_json) {
            Ok(variables) => variables,
            Err(error) => {
                return json!({
                    "data": serde_json::Value::Null,
                    "errors": [{ "message": format!("Invalid variables: {error}") }]
                })
                .to_string();
            }
        }
    };
    match juniper::execute_sync(query, operation_name, &schema(), &variables, &context) {
        Ok((data, errors)) => json!({
            "data": data,
            "errors": errors
                .iter()
                .map(|error| json!({ "message": error.error().message() }))
                .collect::<Vec<_>>()
        })
        .to_string(),
        Err(error) => json!({
            "data": serde_json::Value::Null,
            "errors": [{ "message": error.to_string() }]
        })
        .to_string(),
    }
}

/// Serialize the entire database. Persist this byte array in `IndexedDB`.
pub fn snapshot() -> Vec<u8> {
    let database = global_database();
    let guard = match database.lock() {
        Ok(guard) => guard,
        Err(_) => return Vec::new(),
    };
    guard.snapshot().unwrap_or_else(|error| {
        eprintln!("local graphql snapshot failed: {error}");
        Vec::new()
    })
}

/// Replace the database from a snapshot produced by [`snapshot`].
pub fn restore(snapshot: &[u8]) -> bool {
    let database = global_database();
    let mut guard = match database.lock() {
        Ok(guard) => guard,
        Err(_) => return false,
    };
    match LocalDatabase::from_snapshot(snapshot) {
        Ok(restored) => {
            *guard = restored;
            true
        }
        Err(_) => false,
    }
}

/// SDL for clients, generated from the same schema.
pub fn schema_sdl() -> String {
    schema().as_sdl()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn document(id: &str, content_type: &str, folder: &str, deleted: bool) -> DocumentInput {
        DocumentInput {
            id: id.to_string(),
            created_at: "2026-11-26T00:00:00Z".to_string(),
            updated_at: "2026-11-26T00:00:00Z".to_string(),
            deleted_at: deleted.then(|| "2026-11-26T01:00:00Z".to_string()),
            deleted_by: deleted.then(|| "admin".to_string()),
            properties: json!({
                "title": format!("Title {id}"),
                "content_type": content_type,
                "folder": folder
            })
            .to_string(),
        }
    }

    #[test]
    fn graphql_round_trips_documents_relations_and_pagination() {
        let reset = execute("mutation { reset }", "", None);
        assert!(reset.contains("\"reset\":true"), "{reset}");

        let documents = vec![
            document(
                "doc-a",
                "page",
                "0190a000-0000-7000-8000-000000000001",
                false,
            ),
            document(
                "doc-b",
                "page",
                "0190a000-0000-7000-8000-000000000001/0190a000-0000-7000-8000-000000000002",
                false,
            ),
            document(
                "doc-c",
                "table",
                "0190a000-0000-7000-8000-000000000001",
                false,
            ),
            document(
                "doc-d",
                "page",
                "0190a000-0000-7000-8000-000000000001",
                true,
            ),
        ];
        let upsert = execute(
            "mutation($documents: [DocumentInput!]!) { replaceDocuments(documents: $documents) }",
            &json!({ "documents": documents }).to_string(),
            None,
        );
        assert!(upsert.contains("\"replaceDocuments\":true"), "{upsert}");

        let pages = execute(
            "{ documents(filterJson: \"{\\\"content_type\\\":\\\"page\\\"}\", limit: 10) { items { id title contentType } nextCursor } }",
            "",
            None,
        );
        assert!(pages.contains("doc-a"), "{pages}");
        assert!(pages.contains("doc-b"), "{pages}");
        assert!(!pages.contains("doc-c"), "{pages}");
        assert!(!pages.contains("doc-d"), "{pages}");

        let first = execute(
            "{ documents(filterJson: \"{\\\"content_type\\\":\\\"page\\\"}\", limit: 1) { items { id } nextCursor } }",
            "",
            None,
        );
        assert!(first.contains("\"id\":\"doc-b\""), "{first}");
        assert!(first.contains("\"nextCursor\":\"doc-b\""), "{first}");
        let second = execute(
            "{ documents(filterJson: \"{\\\"content_type\\\":\\\"page\\\"}\", before: \"doc-b\", limit: 1) { items { id } } }",
            "",
            None,
        );
        assert!(second.contains("\"id\":\"doc-a\""), "{second}");

        let trashed = execute("{ documents(trashed: true) { items { id } } }", "", None);
        assert!(trashed.contains("doc-d"), "{trashed}");

        let single = execute("{ document(id: \"doc-a\") { id title folder } }", "", None);
        assert!(
            single.contains("\"folder\":\"0190a000-0000-7000-8000-000000000001\""),
            "{single}"
        );

        let set = execute(
            "mutation { setRelation(subjectId: \"user-1\", objectType: \"document\", objectId: \"doc-a\", relation: \"viewer\") }",
            "",
            None,
        );
        assert!(set.contains("\"setRelation\":true"), "{set}");
        let relations = execute(
            "{ relations(subjectId: \"user-1\", objectId: \"doc-a\") { subjectId objectType objectId relation } }",
            "",
            None,
        );
        assert!(relations.contains("\"relation\":\"viewer\""), "{relations}");

        let upsert_folders = execute(
            "mutation($relations: [RelationInput!]!) { upsertRelations(relations: $relations) }",
            &json!({
                "relations": [
                    {
                        "subjectId": "user-1",
                        "objectType": "folder",
                        "objectId": "folder-a",
                        "relation": "viewer"
                    },
                    {
                        "subjectId": "user-2",
                        "objectType": "folder",
                        "objectId": "folder-b",
                        "relation": "editor"
                    },
                    {
                        "subjectId": "user-3",
                        "objectType": "document",
                        "objectId": "doc-a",
                        "relation": "viewer"
                    }
                ]
            })
            .to_string(),
            None,
        );
        assert!(
            upsert_folders.contains("\"upsertRelations\":true"),
            "{upsert_folders}"
        );
        let folder_relations = execute(
            "query($keys: [String!]!) { folderRelations(keys: $keys) { subjectId objectType objectId relation } }",
            &json!({ "keys": ["folder-a", "folder-b"] }).to_string(),
            None,
        );
        assert!(
            folder_relations.contains("\"user-1\""),
            "{folder_relations}"
        );
        assert!(
            folder_relations.contains("\"user-2\""),
            "{folder_relations}"
        );
        assert!(
            !folder_relations.contains("\"user-3\""),
            "{folder_relations}"
        );

        let owner = execute(
            "mutation { setRelation(subjectId: \"user-1\", objectType: \"document\", objectId: \"doc-a\", relation: \"owner\") }",
            "",
            None,
        );
        assert!(owner.contains("\"setRelation\":true"), "{owner}");
        let transfer = execute(
            "mutation { setRelation(subjectId: \"user-2\", objectType: \"document\", objectId: \"doc-a\", relation: \"owner\") }",
            "",
            None,
        );
        assert!(transfer.contains("\"setRelation\":true"), "{transfer}");
        let owners = execute(
            "{ relations(objectId: \"doc-a\") { subjectId relation } }",
            "",
            None,
        );
        assert!(!owners.contains("\"user-1\""), "{owners}");
        assert_eq!(
            owners.matches("\"relation\":\"owner\"").count(),
            1,
            "{owners}"
        );
        let remove_owner = execute(
            "mutation { setRelation(subjectId: \"user-2\", objectType: \"document\", objectId: \"doc-a\", relation: \"\") }",
            "",
            None,
        );
        assert!(
            remove_owner.contains("Transfer ownership"),
            "{remove_owner}"
        );

        let snapshot = snapshot();
        assert_ne!(snapshot, [] as [u8; 0]);
        assert!(restore(&snapshot));
        let pages = execute(
            "{ documents(filterJson: \"{\\\"content_type\\\":\\\"page\\\"}\") { items { id } } }",
            "",
            None,
        );
        assert!(pages.contains("doc-a"), "{pages}");
    }

    // FR-GRAPHQL-006
    #[test]
    fn public_link_grants_are_read_only() {
        let reset = execute("mutation { reset }", "", None);
        assert!(reset.contains("\"reset\":true"), "{reset}");

        let editor = execute(
            "mutation { setRelation(subjectId: \"*\", objectType: \"document\", objectId: \"doc-a\", relation: \"editor\") }",
            "",
            None,
        );
        assert!(
            editor.contains("Public link access is read-only"),
            "{editor}"
        );

        let viewer = execute(
            "mutation { setRelation(subjectId: \"*\", objectType: \"document\", objectId: \"doc-a\", relation: \"viewer\") }",
            "",
            None,
        );
        assert!(viewer.contains("\"setRelation\":true"), "{viewer}");

        // Snapshot imports keep working when the server still has a legacy
        // public editor grant; it is stored as a read-only viewer grant.
        let replace = execute(
            "mutation { replaceRelations(relations: [{subjectId: \"*\", objectType: \"document\", objectId: \"doc-a\", relation: \"editor\"}]) }",
            "",
            None,
        );
        assert!(replace.contains("\"replaceRelations\":true"), "{replace}");
        let stored = execute(
            "{ relations(objectId: \"doc-a\") { subjectId relation } }",
            "",
            None,
        );
        assert!(!stored.contains("\"relation\":\"editor\""), "{stored}");
        assert!(stored.contains("\"relation\":\"viewer\""), "{stored}");
    }
}
