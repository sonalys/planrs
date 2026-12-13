//! Shared uploaded-blob query validation, tokenization, and keyset cursor
//! helpers (`FR-BLOB-050`–`052`, DR-0110) shared between server GraphQL and
//! `planrs-local-graphql` in WASM.

use chrono::{DateTime, SecondsFormat, Utc};
use serde::{Deserialize, Serialize};

use crate::DocumentId;

/// Default page size for `uploadedBlobs` (`FR-BLOB-051`).
pub const DEFAULT_UPLOADED_BLOBS_LIMIT: u32 = 24;
/// Maximum page size for `uploadedBlobs` (`FR-BLOB-051`).
pub const MAX_UPLOADED_BLOBS_LIMIT: u32 = 100;
/// Maximum search query length in Unicode scalar values (`FR-BLOB-052`).
pub const MAX_BLOB_SEARCH_CHARS: usize = 200;
/// Maximum deduplicated search tokens applied per query (`FR-BLOB-052`).
pub const MAX_BLOB_SEARCH_TOKENS: usize = 5;

/// Media-type filter for `uploadedBlobs` (`FR-BLOB-051`).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BlobKindFilter {
    #[default]
    All,
    Image,
}

/// Summary of a stored user-uploaded blob (`FR-BLOB-050`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct UploadedBlobSummary {
    pub id: DocumentId,
    pub name: Option<String>,
    pub media_type: String,
    pub size: u64,
    pub sha256: String,
    pub created_at: String,
}

/// Parameters for `WorkspaceBackend::uploaded_blobs` (`FR-BLOB-050`–`052`).
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct UploadedBlobsQuery {
    pub q: Option<String>,
    pub kind: Option<String>,
    pub before: Option<String>,
    pub limit: Option<u32>,
}

/// Parses `kind` (`all` / empty / omitted -> `All`, `image` -> `Image`).
pub fn parse_blob_kind(kind: Option<&str>) -> Result<BlobKindFilter, &'static str> {
    match kind {
        None | Some("" | "all") => Ok(BlobKindFilter::All),
        Some("image") => Ok(BlobKindFilter::Image),
        Some(_) => Err("Invalid blob kind"),
    }
}

/// Clamps an optional GraphQL `limit` into `1..=MAX_UPLOADED_BLOBS_LIMIT`,
/// defaulting to [`DEFAULT_UPLOADED_BLOBS_LIMIT`].
pub fn clamp_blob_limit(limit: Option<i32>) -> u32 {
    let max_i32 = i32::try_from(MAX_UPLOADED_BLOBS_LIMIT).unwrap_or(100);
    limit.map_or(DEFAULT_UPLOADED_BLOBS_LIMIT, |value| {
        u32::try_from(value.clamp(1, max_i32)).unwrap_or(DEFAULT_UPLOADED_BLOBS_LIMIT)
    })
}

/// Validates and tokenizes `q` into up to [`MAX_BLOB_SEARCH_TOKENS`] unique
/// lowercase substring tokens (`FR-BLOB-052`).
pub fn parse_blob_search_tokens(raw: Option<&str>) -> Result<Vec<String>, &'static str> {
    let Some(trimmed) = raw.map(str::trim).filter(|value| !value.is_empty()) else {
        return Ok(Vec::new());
    };
    if trimmed.chars().count() > MAX_BLOB_SEARCH_CHARS {
        return Err("Search query can be at most 200 characters long");
    }
    if trimmed.chars().any(char::is_control) {
        return Err("Search query cannot contain control characters");
    }
    let mut tokens = Vec::new();
    for part in trimmed.split_whitespace() {
        let lower = part.to_lowercase();
        if !tokens.contains(&lower) {
            tokens.push(lower);
            if tokens.len() >= MAX_BLOB_SEARCH_TOKENS {
                break;
            }
        }
    }
    Ok(tokens)
}

/// Parses a `<rfc3339>|<uuid>` keyset cursor (`FR-BLOB-051`).
pub fn parse_blob_cursor(
    cursor: Option<&str>,
) -> Result<Option<(DateTime<Utc>, DocumentId)>, &'static str> {
    let Some(cursor) = cursor.filter(|value| !value.is_empty()) else {
        return Ok(None);
    };
    let (created_at, id) = cursor.split_once('|').ok_or("Invalid cursor")?;
    let created_at = DateTime::parse_from_rfc3339(created_at)
        .map_err(|_| "Invalid cursor")?
        .with_timezone(&Utc);
    let id = DocumentId::parse(id).map_err(|_| "Invalid cursor")?;
    Ok(Some((created_at, id)))
}

/// Formats a `<rfc3339>|<uuid>` keyset cursor (`FR-BLOB-051`).
pub fn format_blob_cursor(created_at: DateTime<Utc>, id: DocumentId) -> String {
    format!(
        "{}|{id}",
        created_at.to_rfc3339_opts(SecondsFormat::AutoSi, true)
    )
}

/// Matches `name` and `media_type` against pre-lowercased substring tokens
/// (`FR-BLOB-052`), mirroring PostgreSQL's `search_text LIKE` semantics.
pub fn matches_blob_search(name: &str, media_type: &str, tokens: &[String]) -> bool {
    if tokens.is_empty() {
        return true;
    }
    let haystack = format!("{} {}", name.to_lowercase(), media_type.to_lowercase());
    tokens.iter().all(|token| haystack.contains(token.as_str()))
}

#[cfg(test)]
mod tests {
    use super::*;

    // FR-BLOB-051
    #[test]
    fn kind_limit_and_cursor_validation_match_contract() {
        assert_eq!(parse_blob_kind(None), Ok(BlobKindFilter::All));
        assert_eq!(parse_blob_kind(Some("")), Ok(BlobKindFilter::All));
        assert_eq!(parse_blob_kind(Some("all")), Ok(BlobKindFilter::All));
        assert_eq!(parse_blob_kind(Some("image")), Ok(BlobKindFilter::Image));
        assert!(parse_blob_kind(Some("video")).is_err());

        assert_eq!(clamp_blob_limit(None), 24);
        assert_eq!(clamp_blob_limit(Some(0)), 1);
        assert_eq!(clamp_blob_limit(Some(-5)), 1);
        assert_eq!(clamp_blob_limit(Some(500)), 100);
        assert_eq!(clamp_blob_limit(Some(12)), 12);

        let id = DocumentId::new();
        let ts = DateTime::parse_from_rfc3339("2026-06-01T12:34:56.789Z")
            .unwrap()
            .with_timezone(&Utc);
        let encoded = format_blob_cursor(ts, id);
        assert_eq!(parse_blob_cursor(Some(&encoded)), Ok(Some((ts, id))));
        assert_eq!(parse_blob_cursor(None), Ok(None));
        assert_eq!(parse_blob_cursor(Some("")), Ok(None));
        assert!(parse_blob_cursor(Some("invalid")).is_err());
        assert!(
            parse_blob_cursor(Some("not-a-date|0190a000-0000-7000-8000-000000000001")).is_err()
        );
        assert!(parse_blob_cursor(Some("2026-06-01T12:00:00Z|not-a-uuid")).is_err());
    }

    // FR-BLOB-052
    #[test]
    fn search_tokenization_deduplicates_caps_and_rejects_invalid_queries() {
        assert_eq!(parse_blob_search_tokens(None), Ok(Vec::new()));
        assert_eq!(parse_blob_search_tokens(Some("   ")), Ok(Vec::new()));
        assert_eq!(
            parse_blob_search_tokens(Some("  Plan  PDF plan  a b c d e  ")),
            Ok(vec![
                "plan".to_string(),
                "pdf".to_string(),
                "a".to_string(),
                "b".to_string(),
                "c".to_string(),
            ])
        );
        assert!(parse_blob_search_tokens(Some(&"a".repeat(201))).is_err());
        assert!(parse_blob_search_tokens(Some("ok\nbad")).is_err());

        let tokens = parse_blob_search_tokens(Some("100%_final PNG")).unwrap();
        assert!(matches_blob_search(
            "100%_final_v2.png",
            "image/png",
            &tokens
        ));
        assert!(!matches_blob_search(
            "1000-final-v2.png",
            "image/png",
            &tokens
        ));
    }
}
