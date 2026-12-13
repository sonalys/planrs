//! Shared workspace data types and backend adapter contract.
//!
//! The server's Postgres adapter and the browser's local WASM core use the same
//! document/relation/profile DTOs. The `WorkspaceBackend` trait is implemented
//! by the server; GraphQL resolvers are the public transport.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

pub mod blobs;
#[cfg(feature = "graphql")]
pub mod graphql;
mod ids;
pub use blobs::{
    BlobKindFilter, DEFAULT_UPLOADED_BLOBS_LIMIT, MAX_BLOB_SEARCH_CHARS, MAX_BLOB_SEARCH_TOKENS,
    MAX_UPLOADED_BLOBS_LIMIT, UploadedBlobSummary, UploadedBlobsQuery, clamp_blob_limit,
    format_blob_cursor, matches_blob_search, parse_blob_cursor, parse_blob_kind,
    parse_blob_search_tokens,
};
pub use ids::{DocumentId, InvitationId, ObjectId, PageSectionId, SubjectId, UserId};

pub const CONTRACT_VERSION: u32 = 1;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct AccessRelation {
    pub subject_id: SubjectId,
    pub object_type: String,
    pub object_id: ObjectId,
    pub relation: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct DocumentSummary {
    pub id: DocumentId,
    pub created_at: String,
    pub updated_at: String,
    pub deleted_at: Option<String>,
    pub deleted_by: Option<UserId>,
    pub properties: serde_json::Value,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct UserActivityEntry {
    pub document: DocumentSummary,
    pub last_activity_at: String,
    pub activity_count: i64,
}

/// A document that tags a member, and when it registered them.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct UserMentionEntry {
    pub document: DocumentSummary,
    pub mentioned_at: String,
}

/// A document where a member has an active comment, and when it registered
/// them (`FR-COLLAB-089`, `FR-PROFILE-007`).
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct UserCommentEntry {
    pub document: DocumentSummary,
    pub commented_at: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Page<T> {
    pub items: Vec<T>,
    pub next_cursor: Option<String>,
}

/// Property filters are equality matches; `content_type` and `folder` are the
/// common cases, but the shape stays open.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(transparent)]
pub struct DocumentFilter(pub BTreeMap<String, String>);

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct DocumentsQuery {
    pub filter: DocumentFilter,
    pub before: Option<String>,
    pub limit: Option<u32>,
    #[serde(default)]
    pub trashed: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct UserPageQuery {
    pub user_id: UserId,
    pub before: Option<String>,
    pub limit: Option<u32>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct SetRelationInput {
    pub subject_id: SubjectId,
    pub object_type: String,
    pub object_id: ObjectId,
    pub relation: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct DeleteRelationInput {
    pub subject_id: SubjectId,
    pub object_type: String,
    pub object_id: ObjectId,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum WorkspaceError {
    Offline,
    Unauthorized,
    NotFound,
    Invalid { message: String },
    Backend { message: String },
}

impl WorkspaceError {
    pub fn message(&self) -> String {
        match self {
            Self::Offline => "This data is not available offline.".to_string(),
            Self::Unauthorized => "You do not have access to this data.".to_string(),
            Self::NotFound => "Not found.".to_string(),
            Self::Invalid { message } | Self::Backend { message } => message.clone(),
        }
    }
}

/// Adapter contract. Implemented by `PostgresBackend` (server) and by the
/// browser's local backend (WASM + `IndexedDB`). Both must preserve authorization
/// semantics; the server remains the enforcement point for mutations.
#[cfg(feature = "server")]
#[async_trait::async_trait]
pub trait WorkspaceBackend: Send + Sync {
    async fn documents(
        &self,
        query: DocumentsQuery,
    ) -> Result<Page<DocumentSummary>, WorkspaceError>;
    async fn document(&self, id: DocumentId) -> Result<Option<DocumentSummary>, WorkspaceError>;
    async fn relations(&self) -> Result<Vec<AccessRelation>, WorkspaceError>;
    async fn object_relations(
        &self,
        object_type: &str,
        object_id: &str,
    ) -> Result<Vec<AccessRelation>, WorkspaceError>;
    /// Reads grants for a whole folder chain in one call.
    async fn folder_relations(
        &self,
        keys: &[String],
    ) -> Result<Vec<AccessRelation>, WorkspaceError>;
    /// Reads effective inherited ancestor folder grants for one document or
    /// subfolder (`FR-GRAPHQL-027`, `FR-GRAPHQL-028`, DR-0103).
    async fn inherited_relations(
        &self,
        object_type: &str,
        object_id: &str,
    ) -> Result<Vec<AccessRelation>, WorkspaceError>;
    async fn user_activity(
        &self,
        query: UserPageQuery,
    ) -> Result<Page<UserActivityEntry>, WorkspaceError>;
    async fn user_documents(
        &self,
        query: UserPageQuery,
    ) -> Result<Page<DocumentSummary>, WorkspaceError>;
    /// The documents that tag the member and that the caller may read, most
    /// recently tagged first.
    async fn user_mentions(
        &self,
        query: UserPageQuery,
    ) -> Result<Page<UserMentionEntry>, WorkspaceError>;
    /// The documents where the member has an active comment and that the caller
    /// may read, most recently commented first (`FR-PROFILE-007`).
    async fn user_comments(
        &self,
        query: UserPageQuery,
    ) -> Result<Page<UserCommentEntry>, WorkspaceError>;
    /// The caller's own stored uploaded blobs, newest first, with optional
    /// kind filter, substring search, and keyset cursor (`FR-BLOB-050`–`052`).
    async fn uploaded_blobs(
        &self,
        query: UploadedBlobsQuery,
    ) -> Result<Page<UploadedBlobSummary>, WorkspaceError>;
    async fn set_relation(&self, input: SetRelationInput) -> Result<(), WorkspaceError>;
    async fn delete_relation(&self, input: DeleteRelationInput) -> Result<(), WorkspaceError>;
}
