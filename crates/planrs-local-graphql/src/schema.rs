use std::collections::{BTreeMap, HashSet};
use std::sync::{Arc, LazyLock, Mutex, MutexGuard};

use juniper::{EmptySubscription, FieldResult, RootNode, Variables, graphql_object};
use serde_json::json;

use crate::db::{LocalDatabase, normalize_folder_key};
use crate::{
    AccessRelation, DirectoryUser, DirectoryUserInput, Document, DocumentActivity,
    DocumentAutomationStatus, DocumentInput, DocumentPage, DocumentSearchHit, FolderPropertySchema,
    FolderPropertySchemaInput, GroupSummary, GroupSummaryInput, LocalUploadedBlobMeta,
    PluginCatalog, RelationInput, ResolvedFolderPropertySchema, SearchChunkInput, ThemeCatalog,
    UploadedBlobInput, UploadedBlobPage, UserActivityPage, UserAppearance, UserFavorite,
    UserFavoriteInput, UserViewPreference, UserViewPreferenceInput,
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

    #[allow(clippy::too_many_arguments)]
    fn query_documents(
        context: &Context,
        folder: Option<String>,
        filter_rules_json: Option<String>,
        search: Option<String>,
        offline_only: Option<bool>,
        sort_by: Option<String>,
        sort_dir: Option<String>,
        group_by: Option<String>,
        cursor: Option<String>,
        limit: Option<i32>,
    ) -> FieldResult<DocumentPage> {
        let mut database = lock_database(context)?;
        database
            .query_documents(
                folder.as_deref(),
                filter_rules_json.as_deref(),
                search.as_deref(),
                offline_only.unwrap_or(false),
                sort_by.as_deref(),
                sort_dir.as_deref(),
                group_by.as_deref(),
                cursor.as_deref(),
                limit,
            )
            .map_err(field_error)
    }

    fn search_documents(
        context: &Context,
        query: String,
        folder: Option<String>,
        include_subfolders: Option<bool>,
        offline_only: Option<bool>,
        limit: Option<i32>,
    ) -> FieldResult<Vec<DocumentSearchHit>> {
        let mut database = lock_database(context)?;
        database
            .search_documents(
                &query,
                folder.as_deref(),
                include_subfolders.unwrap_or(true),
                offline_only.unwrap_or(false),
                limit,
            )
            .map_err(field_error)
    }

    fn my_favorites(context: &Context) -> FieldResult<Vec<UserFavorite>> {
        let mut database = lock_database(context)?;
        database.my_favorites().map_err(field_error)
    }

    fn my_view_preferences(context: &Context) -> FieldResult<Vec<UserViewPreference>> {
        let mut database = lock_database(context)?;
        database.my_view_preferences().map_err(field_error)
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

    fn users(context: &Context) -> FieldResult<Vec<DirectoryUser>> {
        let mut database = lock_database(context)?;
        database.users().map_err(field_error)
    }

    fn groups(context: &Context) -> FieldResult<Vec<GroupSummary>> {
        let mut database = lock_database(context)?;
        database.groups().map_err(field_error)
    }

    fn theme_catalog(context: &Context) -> FieldResult<ThemeCatalog> {
        let mut database = lock_database(context)?;
        database.theme_catalog().map_err(field_error)
    }

    fn my_appearance(context: &Context) -> FieldResult<UserAppearance> {
        let mut database = lock_database(context)?;
        database.my_appearance().map_err(field_error)
    }

    fn plugin_catalog(context: &Context) -> FieldResult<PluginCatalog> {
        let mut database = lock_database(context)?;
        database.plugin_catalog().map_err(field_error)
    }

    fn document_automations(
        context: &Context,
        id: String,
    ) -> FieldResult<Vec<DocumentAutomationStatus>> {
        let mut database = lock_database(context)?;
        database.document_automations(&id).map_err(field_error)
    }

    fn document_activity(context: &Context, id: String) -> FieldResult<DocumentActivity> {
        let mut database = lock_database(context)?;
        database.document_activity(&id).map_err(field_error)
    }

    fn user_activity(
        context: &Context,
        user_id: String,
        before: Option<String>,
        limit: Option<i32>,
    ) -> FieldResult<UserActivityPage> {
        let limit = usize::try_from(limit.unwrap_or(20).clamp(1, 1000)).unwrap_or(20);
        let mut database = lock_database(context)?;
        database
            .user_activity(&user_id, before.as_deref(), limit)
            .map_err(field_error)
    }

    fn user_documents(
        context: &Context,
        user_id: String,
        before: Option<String>,
        limit: Option<i32>,
    ) -> FieldResult<DocumentPage> {
        let limit = usize::try_from(limit.unwrap_or(20).clamp(1, 1000)).unwrap_or(20);
        let mut database = lock_database(context)?;
        database
            .user_documents(&user_id, before.as_deref(), limit)
            .map_err(field_error)
    }

    fn folder_property_schemas(context: &Context) -> FieldResult<Vec<FolderPropertySchema>> {
        let mut database = lock_database(context)?;
        database.folder_property_schemas().map_err(field_error)
    }

    fn folder_property_schema(
        context: &Context,
        folder_key: String,
    ) -> FieldResult<ResolvedFolderPropertySchema> {
        let mut database = lock_database(context)?;
        database
            .folder_property_schema(&folder_key)
            .map_err(field_error)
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

    fn update_document_properties(
        context: &Context,
        id: String,
        properties_json: String,
    ) -> FieldResult<Document> {
        let mut database = lock_database(context)?;
        database
            .update_document_properties(&id, &properties_json)
            .map_err(field_error)
    }

    fn add_blob_reference(
        context: &Context,
        blob_id: String,
        document_id: String,
    ) -> FieldResult<bool> {
        let mut database = lock_database(context)?;
        database
            .add_blob_reference(&blob_id, &document_id)
            .map_err(field_error)?;
        Ok(true)
    }

    fn replace_users(context: &Context, users: Vec<DirectoryUserInput>) -> FieldResult<bool> {
        let mut database = lock_database(context)?;
        database.replace_users(users).map_err(field_error)?;
        Ok(true)
    }

    fn replace_groups(context: &Context, groups: Vec<GroupSummaryInput>) -> FieldResult<bool> {
        let mut database = lock_database(context)?;
        database.replace_groups(groups).map_err(field_error)?;
        Ok(true)
    }

    fn set_theme_catalog(
        context: &Context,
        workspace_default_id: Option<String>,
        themes_json: String,
    ) -> FieldResult<bool> {
        let mut database = lock_database(context)?;
        database
            .set_theme_catalog(workspace_default_id, themes_json)
            .map_err(field_error)?;
        Ok(true)
    }

    fn set_my_appearance(
        context: &Context,
        theme_selection: String,
        theme_installation_id: Option<String>,
        theme_options_json: String,
        custom_theme_json: Option<String>,
    ) -> FieldResult<bool> {
        let mut database = lock_database(context)?;
        database
            .set_my_appearance(&UserAppearance {
                theme_selection,
                theme_installation_id,
                theme_options_json,
                custom_theme_json,
            })
            .map_err(field_error)?;
        Ok(true)
    }

    fn update_my_appearance(context: &Context, patch_json: String) -> FieldResult<UserAppearance> {
        let mut database = lock_database(context)?;
        database
            .update_my_appearance(&patch_json)
            .map_err(field_error)
    }

    fn set_my_favorites(
        context: &Context,
        items: Vec<UserFavoriteInput>,
    ) -> FieldResult<Vec<UserFavorite>> {
        let mut database = lock_database(context)?;
        database.set_my_favorites(items).map_err(field_error)
    }

    fn set_my_view_preference(
        context: &Context,
        input: UserViewPreferenceInput,
    ) -> FieldResult<UserViewPreference> {
        let mut database = lock_database(context)?;
        database.set_my_view_preference(&input).map_err(field_error)
    }

    fn replace_my_view_preferences(
        context: &Context,
        items: Vec<UserViewPreferenceInput>,
    ) -> FieldResult<bool> {
        let mut database = lock_database(context)?;
        database
            .replace_my_view_preferences(items)
            .map_err(field_error)?;
        Ok(true)
    }

    fn set_plugin_catalog(context: &Context, plugins_json: String) -> FieldResult<bool> {
        let mut database = lock_database(context)?;
        database
            .set_plugin_catalog(plugins_json)
            .map_err(field_error)?;
        Ok(true)
    }

    fn set_document_automations(
        context: &Context,
        id: String,
        statuses_json: String,
    ) -> FieldResult<bool> {
        let mut database = lock_database(context)?;
        database
            .set_document_automations(&id, &statuses_json)
            .map_err(field_error)?;
        Ok(true)
    }

    fn set_document_activity(
        context: &Context,
        id: String,
        activity_json: String,
    ) -> FieldResult<bool> {
        let mut database = lock_database(context)?;
        database
            .set_document_activity(&id, &activity_json)
            .map_err(field_error)?;
        Ok(true)
    }

    fn set_user_activity_page(
        context: &Context,
        user_id: String,
        before: Option<String>,
        page_json: String,
    ) -> FieldResult<bool> {
        let mut database = lock_database(context)?;
        database
            .set_user_activity_page(&user_id, before.as_deref(), &page_json)
            .map_err(field_error)?;
        Ok(true)
    }

    fn set_user_documents_page(
        context: &Context,
        user_id: String,
        before: Option<String>,
        page_json: String,
    ) -> FieldResult<bool> {
        let mut database = lock_database(context)?;
        database
            .set_user_documents_page(&user_id, before.as_deref(), &page_json)
            .map_err(field_error)?;
        Ok(true)
    }

    fn prune_caches(
        context: &Context,
        keep_document_ids: Option<Vec<String>>,
        deleted_user_ids: Option<Vec<String>>,
    ) -> FieldResult<bool> {
        let keep = keep_document_ids.map(|ids| ids.into_iter().collect::<HashSet<_>>());
        let deleted = deleted_user_ids
            .unwrap_or_default()
            .into_iter()
            .collect::<HashSet<_>>();
        let mut database = lock_database(context)?;
        database
            .prune_caches(keep.as_ref(), &deleted)
            .map_err(field_error)?;
        Ok(true)
    }

    fn replace_folder_property_schemas(
        context: &Context,
        schemas: Vec<FolderPropertySchemaInput>,
    ) -> FieldResult<bool> {
        let mut database = lock_database(context)?;
        database
            .replace_folder_property_schemas(schemas)
            .map_err(field_error)?;
        Ok(true)
    }

    fn upsert_folder_property_schema(
        context: &Context,
        schema: FolderPropertySchemaInput,
    ) -> FieldResult<bool> {
        let mut database = lock_database(context)?;
        database
            .upsert_folder_property_schema(schema)
            .map_err(field_error)?;
        Ok(true)
    }

    fn replace_document_search_chunks(
        context: &Context,
        document_id: String,
        title_text: String,
        chunks: Vec<SearchChunkInput>,
        offline_available: Option<bool>,
    ) -> FieldResult<bool> {
        let mut database = lock_database(context)?;
        database
            .replace_document_search_chunks_inputs(
                &document_id,
                &title_text,
                chunks,
                offline_available.unwrap_or(true),
            )
            .map_err(field_error)?;
        Ok(true)
    }

    fn patch_document_search_chunks(
        context: &Context,
        document_id: String,
        title_text: String,
        upserts: Vec<SearchChunkInput>,
        deletes: Vec<String>,
        offline_available: Option<bool>,
    ) -> FieldResult<bool> {
        let mut database = lock_database(context)?;
        database
            .patch_document_search_chunks_inputs(
                &document_id,
                &title_text,
                upserts,
                &deletes,
                offline_available.unwrap_or(true),
            )
            .map_err(field_error)?;
        Ok(true)
    }

    fn delete_document_search_index(context: &Context, document_id: String) -> FieldResult<bool> {
        let mut database = lock_database(context)?;
        database
            .delete_document_search_index(&document_id)
            .map_err(field_error)?;
        Ok(true)
    }

    fn sync_offline_available_documents(
        context: &Context,
        document_ids: Vec<String>,
    ) -> FieldResult<Vec<String>> {
        let mut database = lock_database(context)?;
        database
            .sync_offline_available_documents(&document_ids)
            .map_err(field_error)
    }

    fn reset(context: &Context) -> FieldResult<bool> {
        let mut database = lock_database(context)?;
        *database = LocalDatabase::new();
        database.mark_reset_dirty();
        Ok(true)
    }
}

type Schema = RootNode<Query, Mutation, EmptySubscription<Context>>;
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
pub fn schema_sdl() -> String {
    schema().as_sdl()
}
