use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

pub mod blobs;
#[cfg(feature = "graphql")]
pub mod graphql;
mod ids;
pub mod notifications;
pub mod property_schema;
pub mod query;
pub mod search;
pub use blobs::{
    BlobKindFilter, DEFAULT_UPLOADED_BLOBS_LIMIT, MAX_BLOB_SEARCH_CHARS, MAX_BLOB_SEARCH_TOKENS,
    MAX_UPLOADED_BLOBS_LIMIT, UploadedBlobSummary, UploadedBlobsQuery, clamp_blob_limit,
    format_blob_cursor, matches_blob_search, parse_blob_cursor, parse_blob_kind,
    parse_blob_search_tokens,
};
pub use ids::{DocumentId, InvitationId, ObjectId, PageSectionId, SubjectId, UserId};
pub use notifications::{
    DEFAULT_NOTIFICATIONS_LIMIT, MAX_NOTIFICATION_CURSOR_ID_LEN, MAX_NOTIFICATIONS_LIMIT,
    NewUserNotification, NotificationAction, NotificationKind, NotificationReadCursor,
    UserNotificationRecord, clamp_notifications_limit, format_notification_page_cursor,
    merge_read_cursors_monotonic, parse_notification_page_cursor, validate_read_cursor_input,
};
pub use property_schema::{
    DEFAULT_DOCUMENT_WIDTH, DOCUMENT_WIDTH_OPTIONS, DOCUMENT_WIDTH_PROPERTY, DocumentWidth,
    EffectivePropertySchemaEntry, FolderPropertySchemaRecord, ListItemType, MAX_ENUM_OPTIONS,
    MAX_FOLDER_SCHEMA_PROPERTIES, MAX_SCHEMA_PROPERTY_NAME_LEN, PropertySchemaEntry, PropertyType,
    ResolvedFolderPropertySchema, SYSTEM_SCHEMA_SOURCE, WORKSPACE_ROOT_FOLDER_KEY,
    default_value_for_schema_entry, folder_ancestors_chain, folder_has_own_schema,
    format_enum_options, format_property_schema_stamp, parse_enum_options,
    parse_property_schema_stamp, property_value_matches_schema, resolve_folder_property_schema,
    strip_overridden_entries, trim_schema_property_name, validate_enum_options,
    validate_folder_move_compatibility, validate_properties_map_against_schema,
    validate_property_schema_entries, validate_schema_extension,
    workspace_structural_schema_entries,
};
pub use query::{
    CollectionFilterGroup, CollectionFilterOperator, CollectionFilterRule, CollectionMatchMode,
    DocumentGroupBy, DocumentQuery, DocumentQueryCursor, DocumentSortBy,
    INTERNAL_NON_CUSTOM_PROPERTY_KEYS, MAX_COLLECTION_RULES, MAX_FILTER_PROPERTY_LEN,
    MAX_FILTER_VALUE_LEN, MAX_USER_FAVORITES, MAX_USER_PREF_KEY_LEN, MAX_USER_VIEW_PREFERENCES,
    ProjectedProperty, QueryOrdering, SortDirection, TimestampRuleTarget, UserFavoriteRecord,
    UserViewPreferenceRecord, ViewMode, clamp_query_limit, compare_documents, cursor_for_document,
    document_name_group, is_after_cursor, is_standalone_workspace_page, match_collection_rule,
    match_raw_filter_rule, matches_collection_filter, normalize_sort_name,
    parse_timestamp_rule_bounds, project_property_value, validate_favorites,
};
pub use search::{
    DEFAULT_DOCUMENT_SEARCH_LIMIT, DEFAULT_SNIPPET_MAX_CHARS, DocumentSearchHit,
    DocumentSearchQuery, DocumentSearchScore, HighlightSegment, MAX_DOCUMENT_SEARCH_CHARS,
    MAX_DOCUMENT_SEARCH_LIMIT, MAX_DOCUMENT_SEARCH_TOKENS, ParsedSearchQuery,
    SEARCH_DOC_MARKER_PREFIX, SEARCH_GROUP_MARKER_PREFIX, SEARCH_MARKER_SUFFIX,
    SEARCH_USER_MARKER_PREFIX, SearchMarker, SearchTagKind, SearchTagTerm, SearchableDocument,
    SearchableUser, canonical_search_group_name, clamp_document_search_limit,
    collect_search_markers, expand_search_query_tags, extract_search_snippet,
    extract_search_snippet_resolved, extract_trigrams, format_doc_search_marker,
    format_doc_search_marker_str, format_group_search_marker, format_mention_search_marker,
    format_user_search_marker, fuzzy_score_candidate, highlight_query_segments,
    parse_document_search_query, parse_search_marker, resolve_search_highlight_terms,
    resolve_search_markers, score_document_search, strip_search_markers,
};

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
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct UserMentionEntry {
    pub document: DocumentSummary,
    pub mentioned_at: String,
}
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
#[cfg(feature = "server")]
#[async_trait::async_trait]
pub trait WorkspaceBackend: Send + Sync {
    async fn documents(
        &self,
        query: DocumentsQuery,
    ) -> Result<Page<DocumentSummary>, WorkspaceError>;
    async fn query_documents(
        &self,
        query: DocumentQuery,
    ) -> Result<Page<DocumentSummary>, WorkspaceError>;
    async fn search_documents(
        &self,
        query: DocumentSearchQuery,
    ) -> Result<Vec<DocumentSearchHit>, WorkspaceError>;
    async fn document(&self, id: DocumentId) -> Result<Option<DocumentSummary>, WorkspaceError>;
    async fn relations(&self) -> Result<Vec<AccessRelation>, WorkspaceError>;
    async fn object_relations(
        &self,
        object_type: &str,
        object_id: &str,
    ) -> Result<Vec<AccessRelation>, WorkspaceError>;
    async fn folder_relations(
        &self,
        keys: &[String],
    ) -> Result<Vec<AccessRelation>, WorkspaceError>;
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
    async fn user_mentions(
        &self,
        query: UserPageQuery,
    ) -> Result<Page<UserMentionEntry>, WorkspaceError>;
    async fn user_comments(
        &self,
        query: UserPageQuery,
    ) -> Result<Page<UserCommentEntry>, WorkspaceError>;
    async fn uploaded_blobs(
        &self,
        query: UploadedBlobsQuery,
    ) -> Result<Page<UploadedBlobSummary>, WorkspaceError>;
    async fn set_relation(&self, input: SetRelationInput) -> Result<(), WorkspaceError>;
    async fn delete_relation(&self, input: DeleteRelationInput) -> Result<(), WorkspaceError>;
}
