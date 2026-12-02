//! Link previews without a network (`FR-UNFURL` in
//! `src/controller/link_previews.spec.md`, DR-0047).
//!
//! This crate decides which links may be fetched ([`PreviewableLink`]) and
//! which addresses may be connected to ([`is_public_address`]), reads a
//! page's title, description, site name, and image link from its head
//! ([`MetadataReader`]), and tells an image by its bytes
//! ([`sniff_image_media_type`]). It never opens a connection: the server's
//! fetcher brings the bytes.

mod address;
mod image;
mod link;
mod media_type;
mod metadata;
mod text;

pub use address::is_public_address;
pub use image::sniff_image_media_type;
pub use link::{LinkError, MAX_LINK_CHARS, PreviewableLink};
pub use media_type::{charset, is_html_media_type};
pub use metadata::{MetadataReader, PageMetadata, ReadProgress};
pub use text::{MAX_DESCRIPTION_CHARS, MAX_SITE_CHARS, MAX_TITLE_CHARS, clean_text};
pub use url::Url;

/// The most of a page that is read: 1000 KiB (`FR-UNFURL-020`).
pub const MAX_HTML_BYTES: usize = 1_024_000;
/// The largest image that is kept: 2 MiB (`FR-UNFURL-030`).
pub const MAX_IMAGE_BYTES: usize = 2_097_152;
/// The most redirects one fetch follows (`FR-UNFURL-012`).
pub const MAX_REDIRECTS: usize = 5;
