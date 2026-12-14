use bytes::Bytes;
use planrs_link_preview::{PageMetadata, PreviewableLink};
use std::fmt;
#[derive(Clone)]
pub struct FetchedImage {
    pub bytes: Bytes,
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
#[derive(Clone, Debug)]
pub struct FetchedPreview {
    pub metadata: PageMetadata,
    pub image: Option<FetchedImage>,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, thiserror::Error)]
#[non_exhaustive]
pub enum LinkPreviewError {
    #[error("the site's address is not public or could not be resolved")]
    Address,
    #[error("the site could not be reached")]
    Unreachable,
    #[error("the site did not answer in time")]
    Timeout,
    #[error("the site redirected too often or to a link that cannot be previewed")]
    Redirect,
    #[error("the site answered with an error")]
    Status,
    #[error("the site's answer is not an HTML page")]
    NotHtml,
    #[error("the page has no title")]
    NoTitle,
}

#[async_trait::async_trait]
pub trait LinkPreviewFetcher: Send + Sync {
    async fn fetch(&self, link: &PreviewableLink) -> Result<FetchedPreview, LinkPreviewError>;
}
