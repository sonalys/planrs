//! Shared Juniper GraphQL DTOs used by both the server schema and the
//! browser's local GraphQL engine.

use juniper::GraphQLObject;
use serde_json::{Value as JsonValue, json};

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
    /// Build a document DTO from the SQL/projection fields so local and remote
    /// GraphQL responses share one shape.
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
            properties,
        }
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

/// Summary of one stored blob uploaded by the caller (`FR-BLOB-050`, DR-0110).
#[derive(Clone, Debug, GraphQLObject)]
pub struct UploadedBlob {
    pub id: String,
    pub name: Option<String>,
    pub media_type: String,
    pub size: i32,
    pub sha256: String,
    pub created_at: String,
}

/// One keyset-paginated page of `uploadedBlobs` (`FR-BLOB-050`, `FR-BLOB-051`).
#[derive(Clone, Debug, GraphQLObject)]
pub struct UploadedBlobPage {
    pub items: Vec<UploadedBlob>,
    pub next_cursor: Option<String>,
}

#[cfg(test)]
mod tests {
    use super::Document;

    #[test]
    fn from_parts_extracts_projected_string_properties() {
        let properties = r#"{"title":"Doc","content_type":"page","folder":"root","parent":"p1"}"#;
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
        assert_eq!(doc.deleted_by.as_deref(), Some("user-1"));
    }
}
