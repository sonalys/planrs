//! `POST /api/link-previews?document=…`: the preview of a link a member adds
//! to a document (`FR-UNFURL`, DR-0047).
//!
//! The page is fetched through the [`LinkPreviewFetcher`] port, which decides
//! how it may be reached. This module decides who may ask, for which
//! document, and which links; and it keeps the page's image as a blob of
//! that document, exactly as an upload would. The link is never logged
//! (`NFR-UNFURL-003`).
//!
//! [`LinkPreviewFetcher`]: crate::ports::link_preview::LinkPreviewFetcher

use super::access::AccessPrincipal;
use super::blobs::{
    CreateBlobError, create_blob, from_another_origin, internal_error, plain, require_writable,
    service_error,
};
use super::router::AppState;
use super::session::AuthenticatedUser;
use crate::ports::{
    blob_store::BlobStream,
    link_preview::{FetchedImage, FetchedPreview},
    repository::DocumentId,
};
use axum::{
    Json,
    body::{Body, to_bytes},
    extract::{Extension, Query, State, rejection::QueryRejection},
    http::{HeaderMap, StatusCode, header::CONTENT_TYPE},
    response::{IntoResponse, Response},
};
use futures_util::stream;
use planrs_link_preview::{MAX_IMAGE_BYTES, PreviewableLink};
use serde_json::{Value, json};
use std::{io, sync::Arc};

/// The largest request body read: a link of at most 4096 characters, each
/// escaped as JSON may write it, and room for the rest of the object.
const MAX_REQUEST_BYTES: usize = 32 * 1024;
/// [`MAX_IMAGE_BYTES`] as the blob store's limit.
const MAX_THUMBNAIL_BYTES: u64 = MAX_IMAGE_BYTES as u64;
/// What the member is told for every page that cannot be previewed, so the
/// endpoint cannot map what the server reaches (`FR-UNFURL-013`).
const CANNOT_PREVIEW: &str = "This link cannot be previewed";

/// `POST /api/link-previews?document=…` (`FR-UNFURL-003`).
#[derive(Debug, Default, serde::Deserialize)]
pub(super) struct PreviewQuery {
    document: Option<String>,
}

/// The request body (`FR-UNFURL-001`).
#[derive(serde::Deserialize)]
struct PreviewRequest {
    url: String,
}

/// The link the body names, when the body is JSON `{ "url": <string> }` and
/// the link is previewable (`FR-UNFURL-005`).
async fn requested_link(headers: &HeaderMap, body: Body) -> Result<PreviewableLink, Box<Response>> {
    let bad_request = |message: &str| Box::new(plain(StatusCode::BAD_REQUEST, message));
    let json = headers
        .get(CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.split(';').next())
        .is_some_and(|essence| essence.trim().eq_ignore_ascii_case("application/json"));
    if !json {
        return Err(bad_request("Send the link as JSON"));
    }
    let Ok(body) = to_bytes(body, MAX_REQUEST_BYTES).await else {
        return Err(bad_request("Send the link as JSON"));
    };
    let Ok(PreviewRequest { url }) = serde_json::from_slice(&body) else {
        return Err(bad_request(r#"Send the link as { "url": <string> }"#));
    };
    PreviewableLink::parse(&url).map_err(|error| bad_request(&error.to_string()))
}

/// The thumbnail's blob document as the answer names it (`FR-UNFURL-001`).
async fn thumbnail(
    state: &AppState,
    principal: &AccessPrincipal,
    document: DocumentId,
    image: FetchedImage,
) -> Result<Value, Box<Response>> {
    let FetchedImage { bytes, media_type } = image;
    let body: BlobStream = Box::pin(stream::once(async move { Ok::<_, io::Error>(bytes) }));
    match create_blob(
        state,
        principal,
        document,
        media_type,
        None,
        body,
        MAX_THUMBNAIL_BYTES,
    )
    .await
    {
        Ok(created) => Ok(json!({
            "id": created.id,
            "media_type": media_type,
            "size": created.size,
        })),
        // Nothing of the request is left but bytes no document names, which
        // blob maintenance removes (`FR-UNFURL-032`, `FR-BLOB-030`).
        Err(CreateBlobError::Store(error)) => {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                "Failed to store a link preview's image"
            );
            Err(Box::new(internal_error()))
        }
        Err(CreateBlobError::Service(error)) => Err(Box::new(service_error(error))),
    }
}

/// `POST /api/link-previews?document=…` with `{ "url": <string> }`: fetches
/// the link's page and answers its preview (`FR-UNFURL-001`–`FR-UNFURL-005`,
/// `FR-UNFURL-013`, `FR-UNFURL-030`–`FR-UNFURL-032`, `FR-UNFURL-040`).
#[tracing::instrument(name = "http.preview_link", skip_all)]
pub(super) async fn preview_link(
    State(state): State<Arc<AppState>>,
    user: Option<Extension<AuthenticatedUser>>,
    query: Result<Query<PreviewQuery>, QueryRejection>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    // Turned off, the endpoint is not there (`FR-UNFURL-040`).
    let Some(fetcher) = state.dependencies.link_previews.clone() else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let Some(Extension(user)) = user else {
        return StatusCode::UNAUTHORIZED.into_response();
    };
    if from_another_origin(&headers) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let principal = AccessPrincipal::from_user(&user);
    let Ok(Query(query)) = query else {
        return plain(StatusCode::BAD_REQUEST, "Invalid query parameters");
    };
    let Some(document) = query.document.as_deref() else {
        return plain(
            StatusCode::BAD_REQUEST,
            "Name the document the link belongs to",
        );
    };
    let Ok(document) = DocumentId::parse(document) else {
        return plain(StatusCode::BAD_REQUEST, "Invalid document");
    };
    // Decided before anything is fetched (`FR-UNFURL-003`).
    if let Err(error) = require_writable(&state, &principal, document).await {
        return service_error(error);
    }
    let link = match requested_link(&headers, body).await {
        Ok(link) => link,
        Err(response) => return *response,
    };

    let FetchedPreview { metadata, image } = match fetcher.fetch(&link).await {
        Ok(preview) => preview,
        Err(reason) => {
            // The reason names no link, host, or address (`NFR-UNFURL-003`).
            tracing::info!(%reason, "A link could not be previewed");
            return plain(StatusCode::UNPROCESSABLE_ENTITY, CANNOT_PREVIEW);
        }
    };
    let image = match image {
        // Access is decided again before the blob document is created
        // (`FR-UNFURL-003`, `FR-UNFURL-031`).
        Some(image) => match thumbnail(&state, &principal, document, image).await {
            Ok(image) => image,
            Err(response) => return *response,
        },
        None => Value::Null,
    };
    Json(json!({
        "url": link.as_str(),
        "title": metadata.title,
        "description": metadata.description,
        "site": metadata.site,
        "image": image,
    }))
    .into_response()
}
