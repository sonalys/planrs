mod db;
mod schema;
mod search_index;
#[cfg(test)]
mod tests;

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};

use juniper::{GraphQLInputObject, GraphQLObject};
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

pub(crate) const SNAPSHOT_VERSION: u32 = 6;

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
        keep_public_document_ids: &std::collections::HashSet<String>,
    ) -> Result<(), String> {
        let mut database = self.database.lock().map_err(|_| "database is poisoned")?;
        database.clear_private_caches(clear_theme_catalog, keep_public_document_ids);
        Ok(())
    }

    pub fn prune_document_caches(
        &self,
        keep_document_ids: &std::collections::HashSet<String>,
    ) -> Result<(), String> {
        let mut database = self.database.lock().map_err(|_| "database is poisoned")?;
        database.prune_caches(Some(keep_document_ids), &std::collections::HashSet::new())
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
}

impl Default for LocalGraphql {
    fn default() -> Self {
        Self::new()
    }
}
