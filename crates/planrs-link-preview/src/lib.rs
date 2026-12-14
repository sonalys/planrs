mod image;
mod link;
mod media_type;
mod metadata;
mod text;

pub use image::sniff_image_media_type;
pub use link::{LinkError, MAX_LINK_CHARS, PreviewableLink};
pub use media_type::{charset, is_html_media_type};
pub use metadata::{MetadataReader, PageMetadata, ReadProgress};
pub use planrs_net::is_public_address;
pub use text::{MAX_DESCRIPTION_CHARS, MAX_SITE_CHARS, MAX_TITLE_CHARS, clean_text};
pub use url::Url;
pub const MAX_HTML_BYTES: usize = 1_024_000;
pub const MAX_IMAGE_BYTES: usize = 2_097_152;
pub const MAX_REDIRECTS: usize = 5;
