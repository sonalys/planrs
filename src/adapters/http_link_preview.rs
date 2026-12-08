//! The guarded HTTP fetcher of link previews (DR-0047, `FR-UNFURL-010`–
//! `FR-UNFURL-013`, `FR-UNFURL-030`, `NFR-UNFURL-001`–`NFR-UNFURL-004`).
//!
//! The client resolves every host name itself and refuses an answer with any
//! address that is not public; it then connects only to the addresses it
//! checked, so a second lookup cannot swap them. It ignores proxy settings,
//! keeps no cookies, and follows redirects by hand, each to a previewable
//! link that is resolved and checked again. Nothing here logs a link, a
//! host, or an address (`NFR-UNFURL-003`).

use crate::ports::link_preview::{
    FetchedImage, FetchedPreview, LinkPreviewError, LinkPreviewFetcher,
};
use bytes::BytesMut;
use planrs_link_preview::{
    MAX_IMAGE_BYTES, MAX_REDIRECTS, MetadataReader, PageMetadata, PreviewableLink, ReadProgress,
    Url, is_html_media_type, is_public_address, sniff_image_media_type,
};
use reqwest::{
    Client, Response, StatusCode,
    dns::{Addrs, Name, Resolve, Resolving},
    header::{ACCEPT, CONTENT_TYPE, LOCATION},
    redirect::Policy,
};
use std::{error::Error as _, net::SocketAddr, sync::Arc, time::Duration};
use tokio::{
    sync::Semaphore,
    time::{Instant, timeout_at},
};

/// How long one preview may take, page and image (`NFR-UNFURL-001`).
const PREVIEW_TIMEOUT: Duration = Duration::from_secs(10);
/// How long one connection attempt may take (`NFR-UNFURL-001`).
const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
/// How many previews are fetched at once across the server
/// (`NFR-UNFURL-002`).
const MAX_CONCURRENT_PREVIEWS: usize = 8;
/// Says honestly what is asking.
const USER_AGENT: &str = "planrs-link-preview/1.0";
const PAGE_ACCEPT: &str = "text/html,application/xhtml+xml";
const IMAGE_ACCEPT: &str = "image/*";
/// [`MAX_IMAGE_BYTES`] as a declared length.
const MAX_IMAGE_LENGTH: u64 = MAX_IMAGE_BYTES as u64;

/// A name resolved to an address that is not public, or to none. Says
/// nothing about which name (`NFR-UNFURL-003`).
#[derive(Debug, thiserror::Error)]
#[error("The name resolved to an address that is not public, or to none")]
struct AddressRefused;

/// The addresses of an answer when every one of them is public
/// (`FR-UNFURL-011`).
fn public_only(
    addresses: impl IntoIterator<Item = SocketAddr>,
) -> Result<Vec<SocketAddr>, AddressRefused> {
    let addresses = addresses.into_iter().collect::<Vec<_>>();
    if addresses.is_empty()
        || addresses
            .iter()
            .any(|address| !is_public_address(address.ip()))
    {
        return Err(AddressRefused);
    }
    Ok(addresses)
}

/// Resolves host names with the system resolver and refuses any answer with
/// an address that is not public (`FR-UNFURL-011`).
#[derive(Default)]
struct GuardedResolver {
    /// Tests answer every name themselves.
    #[cfg(test)]
    fake: Option<FakeLookup>,
}

/// What a test's resolver answers, and whether the answer is checked.
#[cfg(test)]
#[derive(Clone)]
struct FakeLookup {
    addresses: Vec<std::net::IpAddr>,
    /// Lets the local test site, on a loopback address, through.
    unchecked: bool,
}

impl Resolve for GuardedResolver {
    fn resolve(&self, name: Name) -> Resolving {
        #[cfg(test)]
        if let Some(fake) = self.fake.clone() {
            return Box::pin(async move {
                let addresses = fake
                    .addresses
                    .into_iter()
                    .map(|address| SocketAddr::new(address, 0));
                let addresses = if fake.unchecked {
                    addresses.collect()
                } else {
                    public_only(addresses)?
                };
                Ok(Box::new(addresses.into_iter()) as Addrs)
            });
        }
        let host = name.as_str().to_string();
        Box::pin(async move {
            // The lookup's own error could name the host; it is not kept.
            let addresses = tokio::net::lookup_host((host.as_str(), 0))
                .await
                .map_err(|_| AddressRefused)?;
            Ok(Box::new(public_only(addresses)?.into_iter()) as Addrs)
        })
    }
}

/// The only client the previews use. `https_only` is off for the local test
/// site alone.
fn client(
    resolver: GuardedResolver,
    https_only: bool,
    timeout: Duration,
) -> reqwest::Result<Client> {
    Client::builder()
        .dns_resolver(Arc::new(resolver))
        .no_proxy()
        .redirect(Policy::none())
        .referer(false)
        .https_only(https_only)
        .connect_timeout(CONNECT_TIMEOUT)
        // No idle connections are kept: each request connects again to
        // addresses the resolver has just checked, and no member can leave
        // sockets open between previews (NFR-UNFURL-002).
        .pool_max_idle_per_host(0)
        .timeout(timeout)
        .user_agent(USER_AGENT)
        .build()
}

/// The status codes of a redirect that names where to go next.
fn is_followed_redirect(status: StatusCode) -> bool {
    matches!(
        status,
        StatusCode::MOVED_PERMANENTLY
            | StatusCode::FOUND
            | StatusCode::SEE_OTHER
            | StatusCode::TEMPORARY_REDIRECT
            | StatusCode::PERMANENT_REDIRECT
    )
}

/// Why a request failed, without its link (`NFR-UNFURL-003`).
fn request_error(error: &reqwest::Error) -> LinkPreviewError {
    let mut source = error.source();
    while let Some(cause) = source {
        if cause.is::<AddressRefused>() {
            return LinkPreviewError::Address;
        }
        source = cause.source();
    }
    if error.is_timeout() {
        LinkPreviewError::Timeout
    } else {
        LinkPreviewError::Unreachable
    }
}

/// Fetches previews over HTTPS from the public internet only.
pub struct HttpLinkPreviewFetcher {
    client: Client,
    permits: Semaphore,
    timeout: Duration,
    /// The port of a plain HTTP test site that every host name stands for.
    #[cfg(test)]
    test_site: Option<u16>,
}

impl HttpLinkPreviewFetcher {
    pub fn new() -> reqwest::Result<Self> {
        Ok(Self {
            client: client(GuardedResolver::default(), true, PREVIEW_TIMEOUT)?,
            permits: Semaphore::new(MAX_CONCURRENT_PREVIEWS),
            timeout: PREVIEW_TIMEOUT,
            #[cfg(test)]
            test_site: None,
        })
    }

    /// A fetcher whose host names all resolve to `fake`, and that speaks
    /// plain HTTP to `port` instead of HTTPS to 443. The link rules still
    /// apply to every link it is given or redirected to.
    #[cfg(test)]
    fn for_test_site(port: u16, fake: FakeLookup, timeout: Duration) -> Self {
        Self {
            client: client(GuardedResolver { fake: Some(fake) }, false, timeout).unwrap(),
            permits: Semaphore::new(MAX_CONCURRENT_PREVIEWS),
            timeout,
            test_site: Some(port),
        }
    }

    /// Where a request for `link` goes.
    #[cfg_attr(
        not(test),
        expect(clippy::unused_self, reason = "tests point it at their local site")
    )]
    fn request_url(&self, link: &PreviewableLink) -> Url {
        #[cfg(test)]
        if let Some(port) = self.test_site {
            let mut url = link.as_url().clone();
            // Both always succeed for an https URL with a host.
            let _ = url.set_scheme("http");
            let _ = url.set_port(Some(port));
            return url;
        }
        link.as_url().clone()
    }

    /// `GET`s `link`, following at most [`MAX_REDIRECTS`] redirects, each to
    /// a previewable link (`FR-UNFURL-010`, `FR-UNFURL-012`). Returns the
    /// final link and its answer.
    async fn get(
        &self,
        link: &PreviewableLink,
        accept: &'static str,
    ) -> Result<(PreviewableLink, Response), LinkPreviewError> {
        let mut current = link.clone();
        let mut redirects = 0;
        loop {
            let response = self
                .client
                .get(self.request_url(&current))
                .header(ACCEPT, accept)
                .send()
                .await
                .map_err(|error| request_error(&error))?;
            let location = response
                .headers()
                .get(LOCATION)
                .filter(|_| is_followed_redirect(response.status()));
            let Some(location) = location else {
                return Ok((current, response));
            };
            if redirects == MAX_REDIRECTS {
                return Err(LinkPreviewError::Redirect);
            }
            redirects += 1;
            current = location
                .to_str()
                .ok()
                .and_then(|location| current.join(location).ok())
                .ok_or(LinkPreviewError::Redirect)?;
        }
    }

    /// The page's metadata, read from at most the HTML limit of it
    /// (`FR-UNFURL-013`, `FR-UNFURL-020`).
    async fn page(&self, link: &PreviewableLink) -> Result<PageMetadata, LinkPreviewError> {
        let (page, mut response) = self.get(link, PAGE_ACCEPT).await?;
        if !response.status().is_success() {
            return Err(LinkPreviewError::Status);
        }
        let content_type = response
            .headers()
            .get(CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .map(str::to_string);
        if !content_type.as_deref().is_some_and(is_html_media_type) {
            return Err(LinkPreviewError::NotHtml);
        }
        let mut reader = MetadataReader::new(content_type.as_deref());
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|error| request_error(&error))?
        {
            if reader.write(&chunk) == ReadProgress::Done {
                break;
            }
        }
        // The rest of the page is never read.
        drop(response);
        reader.finish(&page).ok_or(LinkPreviewError::NoTitle)
    }

    /// The image at `link`, when it is answered `2xx`, fits the image limit,
    /// and is a PNG, JPEG, GIF, or WebP image by its bytes (`FR-UNFURL-030`).
    async fn image(&self, link: &PreviewableLink) -> Option<FetchedImage> {
        let (_, mut response) = self.get(link, IMAGE_ACCEPT).await.ok()?;
        if !response.status().is_success() {
            return None;
        }
        // A declared length decides early; the bytes are counted anyway.
        if response
            .content_length()
            .is_some_and(|length| length > MAX_IMAGE_LENGTH)
        {
            return None;
        }
        let mut bytes = BytesMut::new();
        while let Some(chunk) = response.chunk().await.ok()? {
            if bytes.len() + chunk.len() > MAX_IMAGE_BYTES {
                return None;
            }
            bytes.extend_from_slice(&chunk);
        }
        let bytes = bytes.freeze();
        let media_type = sniff_image_media_type(&bytes)?;
        Some(FetchedImage { bytes, media_type })
    }
}

#[async_trait::async_trait]
impl LinkPreviewFetcher for HttpLinkPreviewFetcher {
    async fn fetch(&self, link: &PreviewableLink) -> Result<FetchedPreview, LinkPreviewError> {
        // Waiting for a turn counts against the preview's own time
        // (`NFR-UNFURL-001`, `NFR-UNFURL-002`).
        let deadline = Instant::now() + self.timeout;
        let _permit = timeout_at(deadline, self.permits.acquire())
            .await
            .map_err(|_| LinkPreviewError::Timeout)?
            .map_err(|_| LinkPreviewError::Unreachable)?;
        let metadata = timeout_at(deadline, self.page(link))
            .await
            .map_err(|_| LinkPreviewError::Timeout)??;
        // An image that fails, or does not arrive in time, is left out
        // (`FR-UNFURL-030`).
        let image = match &metadata.image {
            Some(image) => timeout_at(deadline, self.image(image)).await.ok().flatten(),
            None => None,
        };
        Ok(FetchedPreview { metadata, image })
    }
}

#[cfg(test)]
mod tests;
