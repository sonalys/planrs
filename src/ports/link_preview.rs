//! Fetching a linked page for its preview (DR-0047, `FR-UNFURL`). The
//! adapter decides how the page is reached; the rules for what it may reach
//! and how the page is read live in `planrs-link-preview`.

use bytes::Bytes;
use planrs_link_preview::{PageMetadata, PreviewableLink};
use std::fmt;

/// An image that was kept: at most the image limit, and a PNG, JPEG, GIF, or
/// WebP image by its own bytes (`FR-UNFURL-030`).
#[derive(Clone)]
pub struct FetchedImage {
    pub bytes: Bytes,
    /// The media type the bytes show.
    pub media_type: &'static str,
}

impl fmt::Debug for FetchedImage {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("FetchedImage")
            .field("size", &self.bytes.len())
            .field("media_type", &self.media_type)
            .finish()
    }
}

/// A page that can be previewed, and its image when one was kept.
#[derive(Clone, Debug)]
pub struct FetchedPreview {
    pub metadata: PageMetadata,
    pub image: Option<FetchedImage>,
}

/// Why a page could not be previewed. The member is told the same for every
/// reason (`FR-UNFURL-013`); the reason names no link, host, or address, so
/// it may be logged (`NFR-UNFURL-003`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, thiserror::Error)]
#[non_exhaustive]
pub enum LinkPreviewError {
    /// A name resolved to an address that is not public, or did not resolve.
    #[error("the site's address is not public or could not be resolved")]
    Address,
    /// The connection or the request failed.
    #[error("the site could not be reached")]
    Unreachable,
    /// The preview took longer than it may.
    #[error("the site did not answer in time")]
    Timeout,
    /// More redirects than allowed, or one to a link that is not previewable.
    #[error("the site redirected too often or to a link that cannot be previewed")]
    Redirect,
    /// An answer other than `2xx`.
    #[error("the site answered with an error")]
    Status,
    /// An answer that is not an HTML page.
    #[error("the site's answer is not an HTML page")]
    NotHtml,
    /// The page has no title.
    #[error("the page has no title")]
    NoTitle,
}

#[async_trait::async_trait]
pub trait LinkPreviewFetcher: Send + Sync {
    /// Fetches `link`'s page and its image (`FR-UNFURL-010`–`FR-UNFURL-030`).
    /// A failure fetching the image gives a preview without one; any failure
    /// fetching the page is an error.
    async fn fetch(&self, link: &PreviewableLink) -> Result<FetchedPreview, LinkPreviewError>;
}
