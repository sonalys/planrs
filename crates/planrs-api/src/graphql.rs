use juniper::{GraphQLInputObject, GraphQLObject};
use serde::{Deserialize, Serialize};
use serde_json::{Value as JsonValue, json};

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, GraphQLObject)]
pub struct Document {
    pub id: String,
    pub created_at: String,
    pub updated_at: String,
    pub deleted_at: Option<String>,
    pub deleted_by: Option<String>,
    pub properties: String,
    pub title: Option<String>,
    pub content_type: Option<String>,
    pub folder: Option<String>,
    pub parent: Option<String>,
    pub width: Option<String>,
}

impl Document {
    pub fn from_parts(
        id: String,
        created_at: String,
        updated_at: String,
        deleted_at: Option<String>,
        deleted_by: Option<String>,
        properties: String,
    ) -> Self {
        let parsed: JsonValue = serde_json::from_str(&properties).unwrap_or_else(|_| json!({}));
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
            width: read("width"),
            properties,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, GraphQLObject)]
pub struct DocumentPage {
    pub items: Vec<Document>,
    pub next_cursor: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, GraphQLObject)]
pub struct DocumentSearchHit {
    pub document: Document,
    pub snippet: Option<String>,
    pub matched_in_title: bool,
    pub matched_in_content: bool,
    pub score: i32,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, GraphQLObject)]
pub struct AccessRelation {
    pub subject_id: String,
    pub object_type: String,
    pub object_id: String,
    pub relation: String,
}

#[derive(Clone, Debug, GraphQLObject)]
pub struct UploadedBlob {
    pub id: String,
    pub name: Option<String>,
    pub media_type: String,
    pub size: i32,
    pub sha256: String,
    pub created_at: String,
}

#[derive(Clone, Debug, GraphQLObject)]
pub struct UploadedBlobPage {
    pub items: Vec<UploadedBlob>,
    pub next_cursor: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, GraphQLObject)]
pub struct DirectoryUser {
    pub id: String,
    pub username: String,
    pub groups: Vec<String>,
    pub first_name: Option<String>,
    pub last_name: Option<String>,
    pub avatar_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deleted_at: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, GraphQLObject)]
pub struct GroupSummary {
    pub name: String,
    pub builtin: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, GraphQLObject)]
pub struct ThemeCatalog {
    pub workspace_default_id: Option<String>,
    pub themes_json: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, GraphQLObject)]
pub struct UserAppearance {
    pub theme_selection: String,
    pub theme_installation_id: Option<String>,
    pub theme_options_json: String,
    pub custom_theme_json: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, GraphQLObject)]
pub struct PluginCatalog {
    pub plugins_json: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, GraphQLObject)]
pub struct DocumentAutomationStatus {
    pub automation: String,
    pub every_minutes: Option<i32>,
    pub next_run_at: Option<String>,
    pub schedule_error: Option<String>,
    pub anchor_at: Option<String>,
    pub last_run_at: Option<String>,
    pub last_result_json: Option<String>,
    pub plugin_triggers: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, GraphQLObject)]
pub struct ActivityPerson {
    pub id: String,
    pub username: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, GraphQLObject)]
pub struct DocumentActivity {
    pub author: Option<ActivityPerson>,
    pub author_at: Option<String>,
    pub last_editor: Option<ActivityPerson>,
    pub last_editor_at: Option<String>,
    pub deleted_by: Option<ActivityPerson>,
    pub deleted_at: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, GraphQLObject)]
pub struct UserActivityEntry {
    pub document: Document,
    pub last_activity_at: String,
    pub activity_count: i32,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, GraphQLObject)]
pub struct UserActivityPage {
    pub items: Vec<UserActivityEntry>,
    pub next_cursor: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, GraphQLObject)]
pub struct UserFavorite {
    pub target_type: String,
    pub target_id: String,
    pub position: i32,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, GraphQLInputObject)]
#[serde(rename_all = "camelCase")]
pub struct UserFavoriteInput {
    pub target_type: String,
    pub target_id: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, GraphQLObject)]
pub struct UserViewPreference {
    pub scope_key: String,
    pub view_mode: String,
    pub sort_by: String,
    pub sort_dir: String,
    pub group_by: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, GraphQLInputObject)]
#[serde(rename_all = "camelCase")]
pub struct UserViewPreferenceInput {
    pub scope_key: String,
    pub view_mode: String,
    pub sort_by: String,
    pub sort_dir: String,
    pub group_by: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, GraphQLObject)]
pub struct FolderPropertySchema {
    pub folder_key: String,
    pub entries_json: String,
    pub version: String,
    pub updated_at: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, GraphQLObject)]
pub struct ResolvedFolderPropertySchema {
    pub folder_key: String,
    pub version: String,
    pub effective_version: String,
    pub own_entries_json: String,
    pub inherited_entries_json: String,
    pub effective_entries_json: String,
}

#[cfg(test)]
mod tests {
    use super::Document;

    #[test]
    fn from_parts_extracts_projected_string_properties() {
        let properties =
            r#"{"title":"Doc","content_type":"page","folder":"root","parent":"p1","width":"wide"}"#;
        let doc = Document::from_parts(
            "doc-1".to_string(),
            "2026-12-08T00:00:00Z".to_string(),
            "2026-12-08T01:00:00Z".to_string(),
            None,
            None,
            properties.to_string(),
        );
        assert_eq!(doc.title.as_deref(), Some("Doc"));
        assert_eq!(doc.content_type.as_deref(), Some("page"));
        assert_eq!(doc.folder.as_deref(), Some("root"));
        assert_eq!(doc.parent.as_deref(), Some("p1"));
        assert_eq!(doc.width.as_deref(), Some("wide"));
        assert_eq!(doc.properties, properties);
    }

    #[test]
    fn from_parts_handles_malformed_or_non_string_properties() {
        let doc = Document::from_parts(
            "doc-2".to_string(),
            "2026-12-08T00:00:00Z".to_string(),
            "2026-12-08T01:00:00Z".to_string(),
            Some("2026-12-08T02:00:00Z".to_string()),
            Some("user-1".to_string()),
            "not-json".to_string(),
        );
        assert_eq!(doc.title, None);
        assert_eq!(doc.content_type, None);
        assert_eq!(doc.folder, None);
        assert_eq!(doc.parent, None);
        assert_eq!(doc.width, None);
        assert_eq!(doc.deleted_by.as_deref(), Some("user-1"));
    }
}
