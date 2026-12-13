use std::collections::BTreeMap;
use std::sync::{Arc, LazyLock, Mutex, MutexGuard};

use juniper::{EmptySubscription, FieldResult, RootNode, Variables, graphql_object};
use serde_json::json;

use crate::db::{LocalDatabase, normalize_folder_key};
use crate::{
    AccessRelation, Document, DocumentInput, DocumentPage, LocalUploadedBlobMeta, RelationInput,
    UploadedBlobInput, UploadedBlobPage,
};

pub struct Context {
    database: Arc<Mutex<LocalDatabase>>,
}

impl juniper::Context for Context {}

pub struct Query;

#[expect(
    clippy::needless_pass_by_value,
    reason = "juniper hands resolver arguments over by value"
)]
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
        let limit = usize::try_from(limit.unwrap_or(100).clamp(0, 1000)).unwrap_or_default();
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
        // FR-GRAPHQL-005, FR-GRAPHQL-021: validate every folder key before reading.
        let normalized = keys
            .iter()
            .map(|key| {
                normalize_folder_key(key)
                    .ok_or_else(|| field_error("Invalid folder key".to_string()))
            })
            .collect::<FieldResult<Vec<_>>>()?;
        let mut database = lock_database(context)?;
        database
            .relations(None, Some("folder"), None)
            .map(|relations| {
                relations
                    .into_iter()
                    .filter(|relation| {
                        let id = relation.object_id.trim_matches('/');
                        normalized.iter().any(|key| key == id)
                    })
                    .collect()
            })
            .map_err(field_error)
    }

    fn inherited_relations(
        context: &Context,
        object_type: String,
        object_id: String,
    ) -> FieldResult<Vec<AccessRelation>> {
        let mut database = lock_database(context)?;
        database
            .inherited_relations(&object_type, &object_id)
            .map_err(field_error)
    }

    fn uploaded_blobs(
        context: &Context,
        q: Option<String>,
        kind: Option<String>,
        before: Option<String>,
        limit: Option<i32>,
        owner_id: Option<String>,
    ) -> FieldResult<UploadedBlobPage> {
        let mut database = lock_database(context)?;
        database
            .uploaded_blobs(
                owner_id.as_deref(),
                q.as_deref(),
                kind.as_deref(),
                before.as_deref(),
                limit,
            )
            .map_err(field_error)
    }

    fn uploaded_blob_meta(
        context: &Context,
        id: String,
    ) -> FieldResult<Option<LocalUploadedBlobMeta>> {
        let mut database = lock_database(context)?;
        database.uploaded_blob_meta(&id).map_err(field_error)
    }

    fn status() -> &'static str {
        "wasm-graphql-ok"
    }
}

pub struct Mutation;

#[expect(
    clippy::needless_pass_by_value,
    reason = "juniper hands resolver arguments over by value"
)]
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

    fn upsert_uploaded_blobs(
        context: &Context,
        blobs: Vec<UploadedBlobInput>,
    ) -> FieldResult<bool> {
        let mut database = lock_database(context)?;
        database.upsert_uploaded_blobs(blobs).map_err(field_error)?;
        Ok(true)
    }

    fn reconcile_uploaded_blobs(
        context: &Context,
        owner_id: Option<String>,
        kind: Option<String>,
        blobs: Vec<UploadedBlobInput>,
        has_more: bool,
    ) -> FieldResult<bool> {
        let mut database = lock_database(context)?;
        database
            .reconcile_uploaded_blobs(owner_id.as_deref(), kind.as_deref(), blobs, has_more)
            .map_err(field_error)?;
        Ok(true)
    }

    fn reset(context: &Context) -> FieldResult<bool> {
        let mut database = lock_database(context)?;
        *database = LocalDatabase::new();
        Ok(true)
    }
}

type Schema = RootNode<Query, Mutation, EmptySubscription<Context>>;

/// The schema holds no state, so one instance serves every query.
fn schema() -> &'static Schema {
    static SCHEMA: LazyLock<Schema> =
        LazyLock::new(|| Schema::new(Query, Mutation, EmptySubscription::new()));
    &SCHEMA
}

fn lock_database(context: &Context) -> FieldResult<MutexGuard<'_, LocalDatabase>> {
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

pub(crate) fn execute_with_database(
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
    match juniper::execute_sync(query, operation_name, schema(), &variables, &context) {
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

/// SDL for clients, generated from the same schema.
pub fn schema_sdl() -> String {
    schema().as_sdl()
}
