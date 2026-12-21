mod db;
mod property_index;
mod schema;
mod search_index;
#[cfg(test)]
mod tests;

use std::collections::{BTreeMap, HashSet};
use std::sync::{Arc, Mutex};

use juniper::{GraphQLInputObject, GraphQLObject};
use planrs_api::DocumentId;
use planrs_auth::DocumentMeta;
use serde::{Deserialize, Serialize};

use db::LocalDatabase;
use schema::execute_with_database;

pub use planrs_api::graphql::{
    AccessRelation, ActivityPerson, DirectoryUser, Document, DocumentActivity,
    DocumentAutomationStatus, DocumentPage, DocumentSearchHit, FolderPropertySchema, GroupSummary,
    PluginCatalog, ResolvedFolderPropertySchema, ThemeCatalog, UploadedBlob, UploadedBlobPage,
    UserActivityEntry, UserActivityPage, UserAppearance, UserFavorite, UserFavoriteInput,
    UserViewPreference, UserViewPreferenceInput,
};
pub use schema::{Context, Mutation, Query, schema_sdl};

pub(crate) const SNAPSHOT_VERSION: u32 = 9;

pub type DirtySearchChanges = (Vec<(String, Vec<u8>)>, Vec<String>);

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

#[derive(Clone, Debug, GraphQLInputObject, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UploadedBlobInput {
    pub id: String,
    pub owner_id: Option<String>,
    pub name: Option<String>,
    pub media_type: String,
    pub size: i32,
    pub sha256: String,
    pub created_at: String,
    pub width: Option<i32>,
    pub height: Option<i32>,
}

#[derive(Clone, Debug, GraphQLObject)]
pub struct LocalUploadedBlobMeta {
    pub id: String,
    pub owner_id: Option<String>,
    pub width: Option<i32>,
    pub height: Option<i32>,
}

#[derive(Clone, Debug, GraphQLInputObject, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DirectoryUserInput {
    pub id: String,
    pub username: String,
    pub groups: Vec<String>,
    pub first_name: Option<String>,
    pub last_name: Option<String>,
    pub avatar_url: Option<String>,
    #[serde(default)]
    pub deleted_at: Option<String>,
}

#[derive(Clone, Debug, GraphQLInputObject, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GroupSummaryInput {
    pub name: String,
    pub builtin: bool,
}

#[derive(Clone, Debug, GraphQLInputObject, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderPropertySchemaInput {
    pub folder_key: String,
    pub entries_json: String,
    pub version: String,
    pub updated_at: String,
}

#[derive(Clone, Debug, GraphQLInputObject, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchChunkInput {
    pub chunk_key: String,
    pub chunk_text: String,
}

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

    pub fn restore_prefix(snapshot: &[u8]) -> Result<(Self, &[u8]), String> {
        let (db, rest) = LocalDatabase::from_snapshot_prefix(snapshot)?;
        Ok((
            Self {
                database: Arc::new(Mutex::new(db)),
            },
            rest,
        ))
    }

    pub fn snapshot(&self) -> Result<Vec<u8>, String> {
        let database = self.database.lock().map_err(|_| "database is poisoned")?;
        database.snapshot()
    }

    pub fn write_snapshot_into(&self, out: Vec<u8>) -> Result<Vec<u8>, String> {
        let database = self.database.lock().map_err(|_| "database is poisoned")?;
        database.write_snapshot_into(out)
    }

    pub fn write_workspace_snapshot_into(
        &self,
        out: Vec<u8>,
        include_search: bool,
    ) -> Result<Vec<u8>, String> {
        let database = self.database.lock().map_err(|_| "database is poisoned")?;
        database.write_workspace_snapshot_into(out, include_search)
    }

    pub fn clear_relations(&self) -> Result<(), String> {
        let mut database = self.database.lock().map_err(|_| "database is poisoned")?;
        database.clear_relations();
        Ok(())
    }

    pub fn has_document_caches(&self) -> bool {
        self.database
            .lock()
            .is_ok_and(|database| database.has_document_caches())
    }

    pub fn restore_search_doc(&self, doc_id: &str, bytes: &[u8]) -> Result<(), String> {
        let mut database = self.database.lock().map_err(|_| "database is poisoned")?;
        database.restore_search_doc(doc_id, bytes)
    }

    pub fn take_core_dirty(&self) -> bool {
        self.database
            .lock()
            .is_ok_and(|mut database| database.take_core_dirty())
    }

    pub fn mark_core_dirty(&self) {
        if let Ok(mut database) = self.database.lock() {
            database.mark_core_dirty();
        }
    }

    pub fn take_dirty_search_changes(&self) -> Result<DirtySearchChanges, String> {
        let mut database = self.database.lock().map_err(|_| "database is poisoned")?;
        database.take_dirty_search_changes()
    }

    pub fn document_metas_for_access(
        &self,
        is_public: bool,
    ) -> Result<(Vec<DocumentMeta>, HashSet<DocumentId>), String> {
        let database = self.database.lock().map_err(|_| "database is poisoned")?;
        database.document_metas_for_access(is_public)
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
        database.replace_documents(documents);
        Ok(())
    }

    pub fn replace_relations(&self, relations: Vec<RelationInput>) -> Result<(), String> {
        let mut database = self.database.lock().map_err(|_| "database is poisoned")?;
        database.replace_relations(relations)
    }

    pub fn upsert_document(&self, document: DocumentInput) -> Result<(), String> {
        let mut database = self.database.lock().map_err(|_| "database is poisoned")?;
        database.upsert_document(document);
        Ok(())
    }

    pub fn document(&self, id: &str) -> Result<Option<Document>, String> {
        let database = self.database.lock().map_err(|_| "database is poisoned")?;
        Ok(database.document(id))
    }

    pub fn all_documents(&self) -> Result<Vec<Document>, String> {
        let database = self.database.lock().map_err(|_| "database is poisoned")?;
        Ok(database.all_documents())
    }

    pub fn all_relations(&self) -> Result<Vec<AccessRelation>, String> {
        let database = self.database.lock().map_err(|_| "database is poisoned")?;
        Ok(database.relations(None, None, None))
    }

    pub fn take_access_dirty(&self) -> (bool, bool) {
        self.database
            .lock()
            .map_or((false, false), |mut database| database.take_access_dirty())
    }

    pub fn clear_private_caches(
        &self,
        clear_theme_catalog: bool,
        keep_public_document_ids: &HashSet<String>,
    ) -> Result<(), String> {
        let mut database = self.database.lock().map_err(|_| "database is poisoned")?;
        database.clear_private_caches(clear_theme_catalog, keep_public_document_ids);
        Ok(())
    }

    pub fn prune_document_caches(&self, keep_document_ids: &HashSet<String>) -> Result<(), String> {
        let mut database = self.database.lock().map_err(|_| "database is poisoned")?;
        database.prune_caches(Some(keep_document_ids), &HashSet::new());
        Ok(())
    }

    pub fn replace_document_search_chunks(
        &self,
        document_id: &str,
        title_text: &str,
        chunks: &BTreeMap<String, String>,
        offline_available: bool,
    ) -> Result<(), String> {
        let mut database = self.database.lock().map_err(|_| "database is poisoned")?;
        database.replace_document_search_chunks(document_id, title_text, chunks, offline_available);
        Ok(())
    }

    pub fn patch_document_search_chunks(
        &self,
        document_id: &str,
        title_text: &str,
        upserts: &[(String, String)],
        deletes: &[String],
        offline_available: bool,
    ) -> Result<(), String> {
        let mut database = self.database.lock().map_err(|_| "database is poisoned")?;
        database.patch_document_search_chunks(
            document_id,
            title_text,
            upserts,
            deletes,
            offline_available,
        );
        Ok(())
    }

    pub fn delete_document_search_index(&self, document_id: &str) -> Result<(), String> {
        let mut database = self.database.lock().map_err(|_| "database is poisoned")?;
        database.delete_document_search_index(document_id);
        Ok(())
    }

    pub fn sync_offline_available_documents(
        &self,
        document_ids: &[String],
    ) -> Result<Vec<String>, String> {
        let mut database = self.database.lock().map_err(|_| "database is poisoned")?;
        Ok(database.sync_offline_available_documents(document_ids))
    }

    pub fn documents_summary_json(
        &self,
        filter: &BTreeMap<String, String>,
        before: Option<&str>,
        limit: usize,
        trashed: bool,
    ) -> Result<String, String> {
        let database = self.database.lock().map_err(|_| "database is poisoned")?;
        Ok(database.documents_summary_json(filter, before, limit, trashed))
    }

    pub fn document_summary_json(&self, id: &str) -> Result<Option<String>, String> {
        let database = self.database.lock().map_err(|_| "database is poisoned")?;
        Ok(database.document_summary_json(id))
    }

    #[allow(clippy::too_many_arguments)]
    pub fn query_documents_summary_json(
        &self,
        folder: Option<&str>,
        filter_rules_json: Option<&str>,
        search: Option<&str>,
        offline_only: bool,
        sort_by: Option<&str>,
        sort_dir: Option<&str>,
        group_by: Option<&str>,
        cursor: Option<&str>,
        limit: Option<i32>,
        include_snippets: bool,
        include_subfolders: bool,
        snippet_limit: Option<i32>,
    ) -> Result<String, String> {
        let mut database = self.database.lock().map_err(|_| "database is poisoned")?;
        database.query_documents_summary_json(
            folder,
            filter_rules_json,
            search,
            offline_only,
            sort_by,
            sort_dir,
            group_by,
            cursor,
            limit,
            include_snippets,
            include_subfolders,
            snippet_limit,
        )
    }

    pub fn search_documents_summary_json(
        &self,
        query: &str,
        folder: Option<&str>,
        include_subfolders: bool,
        offline_only: bool,
        limit: Option<i32>,
        can_read: impl Fn(&str) -> bool,
    ) -> Result<String, String> {
        let mut database = self.database.lock().map_err(|_| "database is poisoned")?;
        database.search_documents_summary_json(
            query,
            folder,
            include_subfolders,
            offline_only,
            limit,
            can_read,
        )
    }

    pub fn update_document_properties_summary_json(
        &self,
        id: &str,
        properties_json: &str,
    ) -> Result<String, String> {
        let mut database = self.database.lock().map_err(|_| "database is poisoned")?;
        database.update_document_properties_summary_json(id, properties_json)
    }

    pub fn theme_catalog_json(&self) -> Result<String, String> {
        let database = self.database.lock().map_err(|_| "database is poisoned")?;
        Ok(database.theme_catalog_json())
    }

    pub fn my_appearance_json(&self) -> Result<String, String> {
        let database = self.database.lock().map_err(|_| "database is poisoned")?;
        Ok(database.my_appearance_json())
    }

    pub fn plugin_catalog_json(&self) -> Result<String, String> {
        let database = self.database.lock().map_err(|_| "database is poisoned")?;
        Ok(database.plugin_catalog_json())
    }

    pub fn folder_property_schemas_json(&self) -> Result<String, String> {
        let database = self.database.lock().map_err(|_| "database is poisoned")?;
        Ok(database.folder_property_schemas_json())
    }

    pub fn document_activity_json(&self, id: &str) -> Result<Option<String>, String> {
        let database = self.database.lock().map_err(|_| "database is poisoned")?;
        Ok(database.document_activity_json(id))
    }

    pub fn document_automations_json(&self, id: &str) -> Result<String, String> {
        let database = self.database.lock().map_err(|_| "database is poisoned")?;
        Ok(database.document_automations_json(id))
    }

    pub fn set_my_view_preference(
        &self,
        input: &UserViewPreferenceInput,
    ) -> Result<UserViewPreference, String> {
        let mut database = self.database.lock().map_err(|_| "database is poisoned")?;
        database.set_my_view_preference(input)
    }

    pub fn set_my_favorites(
        &self,
        items: Vec<UserFavoriteInput>,
    ) -> Result<Vec<UserFavorite>, String> {
        let mut database = self.database.lock().map_err(|_| "database is poisoned")?;
        database.set_my_favorites(items)
    }
}

impl Default for LocalGraphql {
    fn default() -> Self {
        Self::new()
    }
}
