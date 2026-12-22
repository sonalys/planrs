use super::access::{AccessPrincipal, can_manage_workspace};
use super::blobs::headers::{
    BLOB_CACHE_CONTROL, BLOB_CONTENT_SECURITY_POLICY, declared_length, entity_tag,
    from_another_origin, insert_header, internal_error, matches_if_none_match, not_found, plain,
    protect_blob_response,
};
use super::error::{ApiErrorCode, api_error_response};
use super::router::AppState;
use super::session::AuthenticatedUser;
use crate::{
    auth::ADMIN_GROUP,
    ports::{
        blob_store::{BlobKey, BlobStoreError, BlobStream, PutBlob},
        repository::{AVATAR_URL_PREFIX, UserProfile, parse_avatar_file},
    },
    services::seed::WORKSPACE_FOLDER,
};
use axum::{
    Json,
    body::{Body, to_bytes},
    extract::{Extension, Path, State},
    http::{
        HeaderMap, StatusCode,
        header::{
            CACHE_CONTROL, CONTENT_DISPOSITION, CONTENT_LENGTH, CONTENT_SECURITY_POLICY,
            CONTENT_TYPE, ETAG,
        },
    },
    response::{IntoResponse, Response},
};
use futures_util::stream;
use std::{collections::HashSet, sync::Arc};

pub(super) const MAX_AVATAR_BYTES: u64 = 5 * 1024 * 1024;
const OIDC_MANAGED_MESSAGE: &str = "Name and avatar are managed by single sign-on";

pub(super) fn detect_avatar_image(bytes: &[u8]) -> Option<(&'static str, &'static str)> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Some(("png", "image/png"));
    }
    if bytes.len() >= 3 && bytes[0] == 0xFF && bytes[1] == 0xD8 && bytes[2] == 0xFF {
        return Some(("jpg", "image/jpeg"));
    }
    if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        return Some(("gif", "image/gif"));
    }
    if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Some(("webp", "image/webp"));
    }
    if is_avif(bytes) {
        return Some(("avif", "image/avif"));
    }
    None
}

fn is_avif(bytes: &[u8]) -> bool {
    if bytes.len() < 12 || &bytes[4..8] != b"ftyp" {
        return false;
    }
    let declared = u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]) as usize;
    let box_end = if declared == 0 {
        bytes.len()
    } else if declared < 12 {
        return false;
    } else {
        declared.min(bytes.len())
    };
    let major = &bytes[8..12];
    if major == b"avif" || major == b"avis" {
        return true;
    }
    if box_end < 16 {
        return false;
    }
    bytes[16..box_end]
        .as_chunks::<4>()
        .0
        .iter()
        .any(|brand| brand == b"avif" || brand == b"avis")
}

fn avatar_too_large() -> Response {
    plain(
        StatusCode::PAYLOAD_TOO_LARGE,
        "An avatar image can be at most 5 MiB",
    )
}

#[tracing::instrument(name = "http.upload_avatar", skip_all)]
pub(super) async fn upload_avatar(
    State(state): State<Arc<AppState>>,
    user: Option<Extension<AuthenticatedUser>>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let Some(Extension(user)) = user else {
        return api_error_response(
            StatusCode::UNAUTHORIZED,
            ApiErrorCode::Unauthenticated,
            "Authentication required",
        );
    };
    if from_another_origin(&headers) {
        return api_error_response(
            StatusCode::FORBIDDEN,
            ApiErrorCode::Forbidden,
            "Cross-origin request forbidden",
        );
    }
    let existing = match state
        .dependencies
        .user_repository
        .get_user_by_id(user.user_id)
        .await
    {
        Ok(Some(account)) => account,
        Ok(None) => {
            return api_error_response(
                StatusCode::UNAUTHORIZED,
                ApiErrorCode::Unauthenticated,
                "Authentication required",
            );
        }
        Err(error) => {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                "Failed to load user for avatar upload"
            );
            return internal_error();
        }
    };
    if existing.oidc_managed {
        return api_error_response(
            StatusCode::FORBIDDEN,
            ApiErrorCode::Forbidden,
            OIDC_MANAGED_MESSAGE,
        );
    }
    if declared_length(&headers).is_some_and(|length| length > MAX_AVATAR_BYTES) {
        return avatar_too_large();
    }
    let max_bytes = usize::try_from(MAX_AVATAR_BYTES).unwrap_or(usize::MAX);
    let bytes = match to_bytes(body, max_bytes).await {
        Ok(bytes) => bytes,
        Err(error) => {
            let message = error.to_string();
            if message.contains("length limit exceeded") {
                return avatar_too_large();
            }
            tracing::info!(
                error = &error as &dyn std::error::Error,
                "An avatar upload ended before its body did"
            );
            return plain(StatusCode::BAD_REQUEST, "The upload did not complete");
        }
    };
    if bytes.is_empty() {
        return plain(StatusCode::BAD_REQUEST, "Choose an image to upload");
    }
    let Some((ext, _media_type)) = detect_avatar_image(&bytes) else {
        return plain(
            StatusCode::BAD_REQUEST,
            "Upload a PNG, JPEG, GIF, WebP, or AVIF image",
        );
    };
    let stream: BlobStream = Box::pin(stream::once(async move { Ok(bytes) }));
    let PutBlob { key, .. } = match state
        .dependencies
        .blob_store
        .put(stream, MAX_AVATAR_BYTES)
        .await
    {
        Ok(stored) => stored,
        Err(BlobStoreError::TooLarge { .. }) => return avatar_too_large(),
        Err(BlobStoreError::Body(error)) => {
            tracing::info!(
                error = &error as &dyn std::error::Error,
                "An avatar upload body could not be read"
            );
            return plain(StatusCode::BAD_REQUEST, "The upload did not complete");
        }
        Err(error) => {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                "Failed to store an avatar image"
            );
            return internal_error();
        }
    };
    let avatar_url = format!("{AVATAR_URL_PREFIX}{key}.{ext}");
    let next_profile = UserProfile {
        first_name: existing.profile.first_name.clone(),
        last_name: existing.profile.last_name.clone(),
        avatar_url: Some(avatar_url),
    };
    if existing.profile != next_profile {
        if let Err(error) = state
            .dependencies
            .user_repository
            .set_user_profile(existing.id, &next_profile)
            .await
        {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                "Failed to save user avatar"
            );
            return internal_error();
        }
        tracing::info!(
            target: "audit",
            event = "user.updated",
            actor_id = %existing.id,
            user_id = %existing.id,
            username = %existing.username,
            avatar_changed = true,
            "Updated user avatar"
        );
    }
    let mut summary = existing.summary();
    summary.profile = next_profile;
    (StatusCode::OK, Json(summary)).into_response()
}

#[tracing::instrument(name = "http.delete_avatar", skip_all)]
pub(super) async fn delete_avatar(
    State(state): State<Arc<AppState>>,
    user: Option<Extension<AuthenticatedUser>>,
    headers: HeaderMap,
) -> Response {
    let Some(Extension(user)) = user else {
        return api_error_response(
            StatusCode::UNAUTHORIZED,
            ApiErrorCode::Unauthenticated,
            "Authentication required",
        );
    };
    if from_another_origin(&headers) {
        return api_error_response(
            StatusCode::FORBIDDEN,
            ApiErrorCode::Forbidden,
            "Cross-origin request forbidden",
        );
    }
    let existing = match state
        .dependencies
        .user_repository
        .get_user_by_id(user.user_id)
        .await
    {
        Ok(Some(account)) => account,
        Ok(None) => {
            return api_error_response(
                StatusCode::UNAUTHORIZED,
                ApiErrorCode::Unauthenticated,
                "Authentication required",
            );
        }
        Err(error) => {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                "Failed to load user for avatar removal"
            );
            return internal_error();
        }
    };
    if existing.oidc_managed {
        return api_error_response(
            StatusCode::FORBIDDEN,
            ApiErrorCode::Forbidden,
            OIDC_MANAGED_MESSAGE,
        );
    }
    let next_profile = UserProfile {
        first_name: existing.profile.first_name.clone(),
        last_name: existing.profile.last_name.clone(),
        avatar_url: None,
    };
    if existing.profile != next_profile {
        if let Err(error) = state
            .dependencies
            .user_repository
            .set_user_profile(existing.id, &next_profile)
            .await
        {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                "Failed to clear user avatar"
            );
            return internal_error();
        }
        tracing::info!(
            target: "audit",
            event = "user.updated",
            actor_id = %existing.id,
            user_id = %existing.id,
            username = %existing.username,
            avatar_changed = true,
            "Removed user avatar"
        );
    }
    let mut summary = existing.summary();
    summary.profile = next_profile;
    (StatusCode::OK, Json(summary)).into_response()
}

#[tracing::instrument(name = "http.download_avatar", skip_all)]
pub(super) async fn download_avatar(
    State(state): State<Arc<AppState>>,
    user: Option<Extension<AuthenticatedUser>>,
    Path(file): Path<String>,
    headers: HeaderMap,
) -> Response {
    let Some(Extension(current)) = user else {
        return api_error_response(
            StatusCode::UNAUTHORIZED,
            ApiErrorCode::Unauthenticated,
            "Authentication required",
        );
    };
    let Some((stem, ext, media_type)) = parse_avatar_file(&file) else {
        return not_found();
    };
    let Some(key) = BlobKey::parse(stem) else {
        return not_found();
    };
    let expected_url = format!("{AVATAR_URL_PREFIX}{stem}.{ext}");
    let users = match state
        .dependencies
        .user_repository
        .list_users_including_deleted()
        .await
    {
        Ok(users) => users,
        Err(error) => {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                "Failed to list users for avatar download"
            );
            return internal_error();
        }
    };
    let matching: Vec<_> = users
        .iter()
        .filter(|record| {
            record.summary.profile.avatar_url.as_deref() == Some(expected_url.as_str())
        })
        .collect();
    if matching.is_empty() {
        return not_found();
    }
    let mut allowed = matching
        .iter()
        .any(|record| record.summary.id == current.user_id);
    if !allowed {
        let principal = AccessPrincipal::from_user(&current).with_relations_memo();
        let is_admin = match can_manage_workspace(&state, &principal).await {
            Ok(is_admin) => is_admin,
            Err(error) => {
                tracing::error!(
                    error = &error as &dyn std::error::Error,
                    "Failed to check administrator access for avatar download"
                );
                return internal_error();
            }
        };
        if is_admin {
            allowed = true;
        } else {
            let member_ids: HashSet<_> = match state
                .dependencies
                .access_repository
                .list_workspace_member_ids(WORKSPACE_FOLDER)
                .await
            {
                Ok(ids) => ids.into_iter().collect(),
                Err(error) => {
                    tracing::error!(
                        error = &error as &dyn std::error::Error,
                        "Failed to load workspace members for avatar download"
                    );
                    return internal_error();
                }
            };
            allowed = matching.iter().any(|record| {
                record
                    .summary
                    .groups
                    .iter()
                    .any(|group| group == ADMIN_GROUP)
                    || member_ids.contains(&record.summary.id)
            });
        }
    }
    if !allowed {
        return not_found();
    }

    let tag = entity_tag(&key);
    if matches_if_none_match(&headers, &tag) {
        let mut response = StatusCode::NOT_MODIFIED.into_response();
        insert_header(&mut response, ETAG, &tag);
        insert_header(&mut response, CACHE_CONTROL, BLOB_CACHE_CONTROL);
        protect_blob_response(&mut response);
        return response;
    }

    let stored = match state.dependencies.blob_store.get(&key).await {
        Ok(Some(stored)) => stored,
        Ok(None) => return not_found(),
        Err(error) => {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                "Failed to open an avatar blob"
            );
            return internal_error();
        }
    };

    let mut response = Body::from_stream(stored.body).into_response();
    insert_header(&mut response, CONTENT_TYPE, media_type);
    insert_header(&mut response, CONTENT_LENGTH, &stored.size.to_string());
    insert_header(&mut response, ETAG, &tag);
    insert_header(&mut response, CACHE_CONTROL, BLOB_CACHE_CONTROL);
    protect_blob_response(&mut response);
    insert_header(
        &mut response,
        CONTENT_SECURITY_POLICY,
        BLOB_CONTENT_SECURITY_POLICY,
    );
    insert_header(&mut response, CONTENT_DISPOSITION, "inline");
    response
}

#[cfg(test)]
mod tests {
    use super::detect_avatar_image;

    #[test]
    fn detects_supported_raster_image_formats_and_rejects_others() {
        assert_eq!(
            detect_avatar_image(b"\x89PNG\r\n\x1a\nrest"),
            Some(("png", "image/png"))
        );
        assert_eq!(
            detect_avatar_image(&[0xFF, 0xD8, 0xFF, 0xE0]),
            Some(("jpg", "image/jpeg"))
        );
        assert_eq!(
            detect_avatar_image(b"GIF89a..."),
            Some(("gif", "image/gif"))
        );
        assert_eq!(
            detect_avatar_image(b"RIFF\x10\x00\x00\x00WEBPVP8 "),
            Some(("webp", "image/webp"))
        );
        assert_eq!(
            detect_avatar_image(b"\x00\x00\x00\x14ftypavif\x00\x00\x00\x00mif1"),
            Some(("avif", "image/avif"))
        );
        assert_eq!(
            detect_avatar_image(b"\x00\x00\x00\x18ftypmif1\x00\x00\x00\x00mif1avif"),
            Some(("avif", "image/avif"))
        );
        assert_eq!(detect_avatar_image(b"<svg></svg>"), None);
        assert_eq!(detect_avatar_image(b"<html></html>"), None);
        assert_eq!(detect_avatar_image(b""), None);
    }
}
