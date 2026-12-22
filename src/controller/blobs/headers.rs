use super::MAX_BLOB_BYTES;
use crate::{
    controller::error::ServiceError,
    ports::{blob_store::BlobKey, repository::DocumentSummary},
};
use axum::{
    Json,
    http::{
        HeaderMap, HeaderName, HeaderValue, StatusCode,
        header::{CONTENT_LENGTH, CONTENT_TYPE, IF_NONE_MATCH, LOCATION, X_CONTENT_TYPE_OPTIONS},
    },
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};
use std::fmt::Write as _;
const MAX_NAME_CHARS: usize = 255;
const MAX_MEDIA_TYPE_PART: usize = 127;
pub(super) const DEFAULT_MEDIA_TYPE: &str = "application/octet-stream";
const INLINE_MEDIA_TYPES: [&str; 5] = [
    "image/png",
    "image/jpeg",
    "image/gif",
    "image/webp",
    "image/avif",
];
pub(in crate::controller) const BLOB_CONTENT_SECURITY_POLICY: &str = "default-src 'none'; sandbox";
pub(in crate::controller) const BLOB_CACHE_CONTROL: &str = "private, no-cache";
pub(super) fn upload_response(status: StatusCode, document: &DocumentSummary) -> Response {
    let property = |key: &str| document.properties.get(key).cloned().unwrap_or(Value::Null);
    let mut response = (
        status,
        Json(json!({
            "id": document.id,
            "name": property("name"),
            "media_type": property("media_type"),
            "size": property("size"),
            "sha256": property("sha256"),
        })),
    )
        .into_response();
    insert_header(
        &mut response,
        LOCATION,
        &format!("/api/blobs/{}", document.id),
    );
    response
}

pub(in crate::controller) fn plain(status: StatusCode, message: impl Into<String>) -> Response {
    (status, message.into()).into_response()
}

pub(in crate::controller) fn not_found() -> Response {
    StatusCode::NOT_FOUND.into_response()
}

pub(super) fn too_large() -> Response {
    plain(
        StatusCode::PAYLOAD_TOO_LARGE,
        format!("A file can be at most {MAX_BLOB_BYTES} bytes"),
    )
}

pub(in crate::controller) fn internal_error() -> Response {
    StatusCode::INTERNAL_SERVER_ERROR.into_response()
}

pub(in crate::controller) fn service_error(error: ServiceError) -> Response {
    match error {
        ServiceError::Forbidden => crate::controller::error::api_error_response(
            StatusCode::FORBIDDEN,
            crate::controller::error::ApiErrorCode::Forbidden,
            "Forbidden",
        ),
        ServiceError::BadRequest(message) => plain(StatusCode::BAD_REQUEST, message),
        ServiceError::NotFound => plain(StatusCode::NOT_FOUND, "Not found"),
        ServiceError::Backend => plain(StatusCode::INTERNAL_SERVER_ERROR, "Internal error"),
    }
}
pub(crate) fn blob_name(name: Option<&str>) -> Result<Option<String>, &'static str> {
    let Some(name) = name.map(str::trim).filter(|name| !name.is_empty()) else {
        return Ok(None);
    };
    if name.chars().count() > MAX_NAME_CHARS {
        return Err("A file name can be at most 255 characters long");
    }
    if name.chars().any(char::is_control) {
        return Err("A file name cannot contain control characters");
    }
    Ok(Some(name.to_string()))
}
fn is_token_char(character: char) -> bool {
    character.is_ascii_alphanumeric() || "!#$%&'*+-.^_`|~".contains(character)
}

fn is_token(value: &str) -> bool {
    !value.is_empty() && value.len() <= MAX_MEDIA_TYPE_PART && value.chars().all(is_token_char)
}
pub(crate) fn media_type_essence(value: &str) -> Option<String> {
    let essence = value.split(';').next().unwrap_or_default().trim();
    let (kind, subtype) = essence.split_once('/')?;
    (is_token(kind) && is_token(subtype)).then(|| essence.to_ascii_lowercase())
}
pub(super) fn declared_media_type(headers: &HeaderMap) -> Option<String> {
    headers
        .get(CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .and_then(media_type_essence)
}
pub(in crate::controller) fn declared_length(headers: &HeaderMap) -> Option<u64> {
    headers
        .get(CONTENT_LENGTH)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.trim().parse().ok())
}
fn is_attr_char(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || b"!#$&+-.^_`|~".contains(&byte)
}
fn encode_ext_value(name: &str) -> String {
    let mut encoded = String::from("UTF-8''");
    for byte in name.bytes() {
        if is_attr_char(byte) {
            encoded.push(char::from(byte));
        } else {
            let _ = write!(encoded, "%{byte:02X}");
        }
    }
    encoded
}
fn ascii_file_name(name: &str) -> String {
    name.chars()
        .map(|character| {
            if character.is_ascii() && !character.is_ascii_control() && !"\"\\%".contains(character)
            {
                character
            } else {
                '_'
            }
        })
        .collect()
}
pub(super) fn content_disposition(media_type: &str, name: Option<&str>) -> String {
    if INLINE_MEDIA_TYPES.contains(&media_type) {
        return "inline".to_string();
    }
    match name {
        Some(name) => format!(
            "attachment; filename=\"{}\"; filename*={}",
            ascii_file_name(name),
            encode_ext_value(name)
        ),
        None => "attachment".to_string(),
    }
}
pub(in crate::controller) fn entity_tag(key: &BlobKey) -> String {
    format!("\"{key}\"")
}
pub(in crate::controller) fn matches_if_none_match(headers: &HeaderMap, tag: &str) -> bool {
    headers
        .get_all(IF_NONE_MATCH)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(','))
        .map(str::trim)
        .any(|candidate| {
            candidate == "*" || candidate.strip_prefix("W/").unwrap_or(candidate) == tag
        })
}
pub(in crate::controller) fn from_another_origin(headers: &HeaderMap) -> bool {
    headers
        .get("sec-fetch-site")
        .is_some_and(|site| site != "same-origin" && site != "none")
}
pub(in crate::controller) fn protect_blob_response(response: &mut Response) {
    insert_header(response, X_CONTENT_TYPE_OPTIONS, "nosniff");
    insert_header(
        response,
        HeaderName::from_static("cross-origin-resource-policy"),
        "same-origin",
    );
}

pub(in crate::controller) fn insert_header(response: &mut Response, name: HeaderName, value: &str) {
    match HeaderValue::from_str(value) {
        Ok(value) => {
            response.headers_mut().insert(name, value);
        }
        Err(error) => tracing::error!(
            error = &error as &dyn std::error::Error,
            header = %name,
            "Failed to set a blob response header"
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn media_types_are_token_pairs_without_parameters() {
        assert_eq!(
            media_type_essence("Image/PNG; charset=binary").as_deref(),
            Some("image/png")
        );
        assert_eq!(
            media_type_essence("application/vnd.example+json").as_deref(),
            Some("application/vnd.example+json")
        );
        for invalid in [
            "",
            "image",
            "image/",
            "/png",
            "image/png/x",
            "ima ge/png",
            "image/p\"ng",
            "text/(html)",
        ] {
            assert_eq!(media_type_essence(invalid), None, "{invalid:?}");
        }
        let long = format!("image/{}", "a".repeat(MAX_MEDIA_TYPE_PART + 1));
        assert_eq!(media_type_essence(&long), None);
    }
    #[test]
    fn names_are_trimmed_bounded_and_free_of_control_characters() {
        assert_eq!(blob_name(None), Ok(None));
        assert_eq!(blob_name(Some("   ")), Ok(None));
        assert_eq!(
            blob_name(Some("  Café menu.pdf ")),
            Ok(Some("Café menu.pdf".to_string()))
        );
        assert_eq!(
            blob_name(Some(&"é".repeat(MAX_NAME_CHARS))),
            Ok(Some("é".repeat(MAX_NAME_CHARS)))
        );
        assert!(blob_name(Some(&"a".repeat(MAX_NAME_CHARS + 1))).is_err());
        assert!(blob_name(Some("tab\there")).is_err());
        assert!(blob_name(Some("bell\u{7}")).is_err());
        assert!(blob_name(Some("c1\u{85}control")).is_err());
    }
    #[test]
    fn dispositions_are_inline_only_for_raster_images() {
        assert_eq!(content_disposition("image/png", Some("a.png")), "inline");
        assert_eq!(content_disposition("image/avif", None), "inline");
        assert_eq!(content_disposition("image/svg+xml", None), "attachment");
        assert_eq!(
            content_disposition("text/html", Some("Rés \"q\" 100%.html")),
            "attachment; filename=\"R_s _q_ 100_.html\"; \
             filename*=UTF-8''R%C3%A9s%20%22q%22%20100%25.html"
        );
    }
    #[test]
    fn if_none_match_uses_weak_comparison() {
        let key = BlobKey::parse(&"ab".repeat(32)).unwrap();
        let tag = entity_tag(&key);
        let with = |value: &str| {
            let mut headers = HeaderMap::new();
            headers.insert(IF_NONE_MATCH, HeaderValue::from_str(value).unwrap());
            matches_if_none_match(&headers, &tag)
        };
        assert!(with(&tag));
        assert!(with(&format!("W/{tag}")));
        assert!(with(&format!("\"other\", {tag}")));
        assert!(with("*"));
        assert!(!with("\"other\""));
        assert!(!with(key.as_str()));
        assert!(!matches_if_none_match(&HeaderMap::new(), &tag));
    }
}
