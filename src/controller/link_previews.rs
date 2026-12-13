//! GraphQL `Mutation.previewLink`: the preview of a link a member adds to a
//! document (`FR-UNFURL`, `FR-GRAPHQL-063`, DR-0047, DR-0111).
//!
//! The page is fetched through the [`LinkPreviewFetcher`] port, which decides
//! how it may be reached. This module decides who may ask, for which document,
//! and which links; and it keeps the page's image as a blob of that document,
//! exactly as an upload would. The link is never logged (`NFR-UNFURL-003`).
//!
//! [`LinkPreviewFetcher`]: crate::ports::link_preview::LinkPreviewFetcher

use super::access::AccessPrincipal;
use super::blobs::{CreateBlobError, create_blob, require_writable};
use super::error::{ApiOpError, INTERNAL_ERROR_MESSAGE};
use super::router::AppState;
use super::session::AuthenticatedUser;
use crate::ports::{
    blob_store::BlobStream,
    link_preview::{FetchedImage, FetchedPreview},
    repository::DocumentId,
};
use futures_util::stream;
use planrs_link_preview::{MAX_IMAGE_BYTES, PreviewableLink};
use std::io;

/// [`MAX_IMAGE_BYTES`] as the blob store's limit.
const MAX_THUMBNAIL_BYTES: u64 = MAX_IMAGE_BYTES as u64;
/// What the member is told for every page that cannot be previewed, so the
/// endpoint cannot map what the server reaches (`FR-UNFURL-013`).
const CANNOT_PREVIEW: &str = "This link cannot be previewed";

pub(super) struct LinkPreviewImageResult {
    pub(super) id: DocumentId,
    pub(super) media_type: String,
    pub(super) size: u64,
}

pub(super) struct LinkPreviewResult {
    pub(super) url: String,
    pub(super) title: String,
    pub(super) description: Option<String>,
    pub(super) site: String,
    pub(super) image: Option<LinkPreviewImageResult>,
}

/// The thumbnail's blob document as the answer names it (`FR-UNFURL-001`).
async fn thumbnail(
    state: &AppState,
    principal: &AccessPrincipal,
    document: DocumentId,
    image: FetchedImage,
) -> Result<LinkPreviewImageResult, ApiOpError> {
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
        Ok(created) => Ok(LinkPreviewImageResult {
            id: created.id,
            media_type: media_type.to_string(),
            size: created.size,
        }),
        // Nothing of the request is left but bytes no document names, which
        // blob maintenance removes (`FR-UNFURL-032`, `FR-BLOB-030`).
        Err(CreateBlobError::Store(error)) => {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                "Failed to store a link preview's image"
            );
            Err(ApiOpError::Internal(INTERNAL_ERROR_MESSAGE.to_string()))
        }
        Err(CreateBlobError::Service(error)) => Err(error.into()),
    }
}

/// Fetches a link's page and returns its preview (`FR-UNFURL-001`–`005`,
/// `FR-UNFURL-013`, `FR-UNFURL-030`–`032`, `FR-UNFURL-040`, `FR-GRAPHQL-063`).
pub(super) async fn preview_link_op(
    state: &AppState,
    user: Option<&AuthenticatedUser>,
    document_id: &str,
    url: &str,
) -> Result<LinkPreviewResult, ApiOpError> {
    // Turned off, the operation answers NOT_FOUND (`FR-UNFURL-040`).
    let Some(fetcher) = state.dependencies.link_previews.clone() else {
        return Err(ApiOpError::NotFound(
            "Link previews are turned off".to_string(),
        ));
    };
    let Some(user) = user else {
        return Err(ApiOpError::Forbidden("Unauthorized".to_string()));
    };
    let principal = AccessPrincipal::from_user(user);
    if document_id.trim().is_empty() {
        return Err(ApiOpError::BadRequest(
            "Name the document the link belongs to".to_string(),
        ));
    }
    let Ok(document) = DocumentId::parse(document_id) else {
        return Err(ApiOpError::BadRequest("Invalid document".to_string()));
    };
    // Decided before anything is fetched (`FR-UNFURL-003`).
    require_writable(state, &principal, document).await?;
    let link =
        PreviewableLink::parse(url).map_err(|error| ApiOpError::BadRequest(error.to_string()))?;

    let FetchedPreview { metadata, image } = match fetcher.fetch(&link).await {
        Ok(preview) => preview,
        Err(reason) => {
            // The reason names no link, host, or address (`NFR-UNFURL-003`).
            tracing::info!(%reason, "A link could not be previewed");
            return Err(ApiOpError::UnprocessableEntity(CANNOT_PREVIEW.to_string()));
        }
    };
    let image = match image {
        // Access is decided again before the blob document is created
        // (`FR-UNFURL-003`, `FR-UNFURL-031`).
        Some(image) => Some(thumbnail(state, &principal, document, image).await?),
        None => None,
    };
    Ok(LinkPreviewResult {
        url: link.as_str().to_string(),
        title: metadata.title,
        description: metadata.description,
        site: metadata.site,
        image,
    })
}
