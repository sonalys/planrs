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
mod tests {
    use super::*;
    use axum::{
        Router,
        body::{Body, Bytes},
        extract::{Path, Request, State},
        http::{HeaderMap, Method, header::SET_COOKIE},
        middleware::{Next, from_fn_with_state},
        response::{IntoResponse, Response as AxumResponse},
        routing::get,
    };
    use futures_util::stream;
    use std::{
        net::{IpAddr, Ipv4Addr},
        sync::{
            Mutex,
            atomic::{AtomicUsize, Ordering},
        },
    };
    use tokio::net::TcpListener;

    const PNG: &[u8] = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR not really a picture";
    /// Filler for an image body that never ends.
    static ZEROES: [u8; 64 * 1024] = [0; 64 * 1024];

    /// What the local site saw.
    #[derive(Default)]
    struct Seen {
        requests: Mutex<Vec<(Method, String, HeaderMap)>>,
        active: AtomicUsize,
        most_active: AtomicUsize,
        /// Bytes an endless body produced.
        produced: AtomicUsize,
    }

    type Site = Arc<Seen>;

    fn html(body: &'static str) -> AxumResponse {
        ([(CONTENT_TYPE, "text/html; charset=utf-8")], body).into_response()
    }

    fn redirect(location: &str) -> AxumResponse {
        (StatusCode::FOUND, [(LOCATION, location.to_string())]).into_response()
    }

    /// A body of `filler` repeated without end, counting what it produced.
    fn endless(site: &Site, start: &'static [u8], filler: &'static [u8]) -> Body {
        let site = site.clone();
        let first = stream::once(async move { Ok::<_, std::io::Error>(Bytes::from_static(start)) });
        let rest = stream::repeat_with(move || {
            site.produced.fetch_add(filler.len(), Ordering::Relaxed);
            Ok(Bytes::from_static(filler))
        });
        Body::from_stream(futures_util::StreamExt::chain(first, rest))
    }

    /// Notes every request the site receives.
    async fn record(State(site): State<Site>, request: Request, next: Next) -> AxumResponse {
        site.requests.lock().unwrap().push((
            request.method().clone(),
            request.uri().path().to_string(),
            request.headers().clone(),
        ));
        next.run(request).await
    }

    fn router(site: Site) -> Router {
        Router::new()
            .route(
                "/page",
                get(|| async {
                    html(
                        r#"<!doctype html><html><head>
                        <title>The page</title>
                        <meta property="og:description" content="What it is about">
                        <meta property="og:image" content="/image.png">
                        </head><body>Text</body></html>"#,
                    )
                }),
            )
            .route(
                "/image.png",
                get(|| async { ([(CONTENT_TYPE, "image/png")], PNG) }),
            )
            .route(
                "/redirect/{count}",
                get(|Path(count): Path<usize>| async move {
                    let next = if count <= 1 {
                        "/page".to_string()
                    } else {
                        format!("/redirect/{}", count - 1)
                    };
                    let mut response = redirect(&next);
                    response
                        .headers_mut()
                        .insert(SET_COOKIE, "tracker=1; Path=/".parse().unwrap());
                    response
                }),
            )
            .route(
                "/elsewhere",
                get(|| async { redirect("https://other.example.org/page#top") }),
            )
            .route(
                "/to-http",
                get(|| async { redirect("http://site.example.com/page") }),
            )
            .route(
                "/to-ip",
                get(|| async { redirect("https://127.0.0.1/page") }),
            )
            .route(
                "/to-port",
                get(|| async { redirect("https://site.example.com:8443/page") }),
            )
            .route(
                "/to-localhost",
                get(|| async { redirect("https://localhost/page") }),
            )
            .route("/missing", get(|| async { StatusCode::NOT_FOUND }))
            .route(
                "/json",
                get(|| async {
                    (
                        [(CONTENT_TYPE, "application/json")],
                        r#"{"title":"no"}"#,
                    )
                }),
            )
            .route(
                "/untyped",
                get(|| async { Body::from("<title>No type</title>") }),
            )
            .route(
                "/untitled",
                get(|| async { html("<html><head></head><body><h1>Hi</h1></body></html>") }),
            )
            .route(
                "/endless-after-head",
                get(|State(site): State<Site>| async move {
                    (
                        [(CONTENT_TYPE, "text/html")],
                        endless(&site, b"<head><title>Endless</title></head><body>", b"<p>more</p>"),
                    )
                }),
            )
            .route(
                "/endless-head",
                get(|State(site): State<Site>| async move {
                    (
                        [(CONTENT_TYPE, "text/html")],
                        endless(&site, b"<head><!--", &[b'x'; 16 * 1024]),
                    )
                }),
            )
            .route(
                "/image-page/{name}",
                get(|Path(name): Path<String>| async move {
                    let page = format!(
                        r#"<title>Has an image</title><meta property="og:image" content="/images/{name}">"#
                    );
                    ([(CONTENT_TYPE, "text/html")], page)
                }),
            )
            .route(
                "/images/{name}",
                get(|State(site): State<Site>, Path(name): Path<String>| async move {
                    let png = |bytes: Vec<u8>| {
                        ([(CONTENT_TYPE, "image/png")], bytes).into_response()
                    };
                    let limit = MAX_IMAGE_BYTES;
                    match name.as_str() {
                        "largest.png" => {
                            let mut bytes = PNG.to_vec();
                            bytes.resize(limit, 0);
                            png(bytes)
                        }
                        "declared-too-large.png" => {
                            let mut bytes = PNG.to_vec();
                            bytes.resize(limit + 1, 0);
                            png(bytes)
                        }
                        // No length: only counting the bytes tells.
                        "streamed-too-large.png" => (
                            [(CONTENT_TYPE, "image/png")],
                            endless(&site, PNG, &ZEROES),
                        )
                            .into_response(),
                        "html.png" => png(b"<!doctype html><title>x</title>".to_vec()),
                        "svg.png" => png(b"<svg xmlns=\"http://www.w3.org/2000/svg\"/>".to_vec()),
                        "gif-as-text.txt" => (
                            [(CONTENT_TYPE, "text/plain")],
                            b"GIF89a\x01\0\x01\0".to_vec(),
                        )
                            .into_response(),
                        "redirected.png" => redirect("/image.png"),
                        "slow.png" => {
                            tokio::time::sleep(Duration::from_secs(30)).await;
                            png(PNG.to_vec())
                        }
                        _ => StatusCode::NOT_FOUND.into_response(),
                    }
                }),
            )
            .route(
                "/slow",
                get(|| async {
                    tokio::time::sleep(Duration::from_secs(30)).await;
                    html("<title>Too late</title>")
                }),
            )
            .route(
                "/busy",
                get(|State(site): State<Site>| async move {
                    let now = site.active.fetch_add(1, Ordering::SeqCst) + 1;
                    site.most_active.fetch_max(now, Ordering::SeqCst);
                    tokio::time::sleep(Duration::from_millis(150)).await;
                    site.active.fetch_sub(1, Ordering::SeqCst);
                    html("<title>Busy</title>")
                }),
            )
            .layer(from_fn_with_state(site.clone(), record))
            .with_state(site)
    }

    /// A local site on a loopback port, and a fetcher whose every host name
    /// is that site.
    async fn site_with(fake: FakeLookup, timeout: Duration) -> (Site, HttpLinkPreviewFetcher) {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let site = Site::default();
        let app = router(site.clone());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        (
            site,
            HttpLinkPreviewFetcher::for_test_site(port, fake, timeout),
        )
    }

    async fn site() -> (Site, HttpLinkPreviewFetcher) {
        site_with(
            FakeLookup {
                addresses: vec![IpAddr::V4(Ipv4Addr::LOCALHOST)],
                unchecked: true,
            },
            Duration::from_secs(5),
        )
        .await
    }

    fn link(path: &str) -> PreviewableLink {
        PreviewableLink::parse(&format!("https://site.example.com{path}")).unwrap()
    }

    // FR-UNFURL-001, FR-UNFURL-021, FR-UNFURL-023, FR-UNFURL-030
    #[tokio::test]
    async fn a_page_and_its_image_are_fetched() {
        let (_, fetcher) = site().await;
        let preview = fetcher.fetch(&link("/page")).await.unwrap();
        assert_eq!(preview.metadata.title, "The page");
        assert_eq!(
            preview.metadata.description.as_deref(),
            Some("What it is about")
        );
        assert_eq!(preview.metadata.site, "site.example.com");
        assert_eq!(
            preview.metadata.image.as_ref().unwrap().as_str(),
            "https://site.example.com/image.png"
        );
        let image = preview.image.unwrap();
        assert_eq!(image.media_type, "image/png");
        assert_eq!(&image.bytes[..], PNG);
    }

    // FR-UNFURL-010
    #[tokio::test]
    async fn requests_are_plain_gets_without_cookies_or_credentials() {
        let (site, fetcher) = site().await;
        // The redirects set a cookie; it is never sent back.
        let preview = fetcher.fetch(&link("/redirect/2")).await.unwrap();
        assert_eq!(preview.metadata.title, "The page");
        fetcher.fetch(&link("/redirect/1")).await.unwrap();

        let requests = site.requests.lock().unwrap();
        let paths = requests
            .iter()
            .map(|(_, path, _)| path.as_str())
            .collect::<Vec<_>>();
        assert_eq!(
            paths,
            [
                "/redirect/2",
                "/redirect/1",
                "/page",
                "/image.png",
                "/redirect/1",
                "/page",
                "/image.png"
            ]
        );
        for (method, path, headers) in requests.iter() {
            assert_eq!(method, Method::GET);
            let header = |name: &str| headers.get(name).map(|value| value.to_str().unwrap());
            assert_eq!(header("user-agent"), Some("planrs-link-preview/1.0"));
            let accept = if path == "/image.png" {
                "image/*"
            } else {
                "text/html,application/xhtml+xml"
            };
            assert_eq!(header("accept"), Some(accept));
            for absent in ["cookie", "authorization", "referer", "proxy-authorization"] {
                assert_eq!(header(absent), None, "{absent}");
            }
        }
    }

    // FR-UNFURL-011
    #[tokio::test]
    async fn the_resolver_refuses_names_with_any_address_that_is_not_public() {
        assert!(public_only([SocketAddr::from(([93, 184, 215, 14], 0))]).is_ok());
        assert!(public_only(Vec::new()).is_err());
        assert!(public_only([SocketAddr::from(([127, 0, 0, 1], 0))]).is_err());
        assert!(
            public_only([
                SocketAddr::from(([93, 184, 215, 14], 0)),
                SocketAddr::from(([10, 0, 0, 1], 0)),
            ])
            .is_err()
        );

        // The system resolver's answer is checked too.
        let resolver = GuardedResolver::default();
        let refused = resolver.resolve("localhost".parse().unwrap()).await;
        assert!(matches!(refused, Err(ref error) if error.is::<AddressRefused>()));

        for addresses in [
            vec![IpAddr::V4(Ipv4Addr::LOCALHOST)],
            vec![
                "93.184.215.14".parse().unwrap(),
                "169.254.169.254".parse().unwrap(),
            ],
            vec!["::ffff:10.0.0.1".parse().unwrap()],
            vec![],
        ] {
            let (site, fetcher) = site_with(
                FakeLookup {
                    addresses: addresses.clone(),
                    unchecked: false,
                },
                Duration::from_secs(5),
            )
            .await;
            let refused = fetcher.fetch(&link("/page")).await;
            assert_eq!(
                refused.unwrap_err(),
                LinkPreviewError::Address,
                "{addresses:?}"
            );
            assert!(site.requests.lock().unwrap().is_empty());
        }
    }

    // FR-UNFURL-012
    #[tokio::test]
    async fn at_most_five_redirects_are_followed() {
        let (_, fetcher) = site().await;
        let preview = fetcher.fetch(&link("/redirect/5")).await.unwrap();
        assert_eq!(preview.metadata.title, "The page");
        assert_eq!(
            fetcher.fetch(&link("/redirect/6")).await.unwrap_err(),
            LinkPreviewError::Redirect
        );
    }

    // FR-UNFURL-012, FR-UNFURL-023
    #[tokio::test]
    async fn redirects_go_only_to_previewable_links() {
        let (_, fetcher) = site().await;
        // Another previewable link, without its fragment; relative links in
        // the page resolve against where it ended up.
        let preview = fetcher.fetch(&link("/elsewhere")).await.unwrap();
        assert_eq!(
            preview.metadata.image.unwrap().as_str(),
            "https://other.example.org/image.png"
        );
        assert_eq!(preview.metadata.site, "other.example.org");
        for path in ["/to-http", "/to-ip", "/to-port", "/to-localhost"] {
            assert_eq!(
                fetcher.fetch(&link(path)).await.unwrap_err(),
                LinkPreviewError::Redirect,
                "{path}"
            );
        }
    }

    // FR-UNFURL-013
    #[tokio::test]
    async fn pages_that_cannot_be_previewed_fail() {
        let (_, fetcher) = site().await;
        for (path, error) in [
            ("/missing", LinkPreviewError::Status),
            ("/json", LinkPreviewError::NotHtml),
            ("/untyped", LinkPreviewError::NotHtml),
            ("/untitled", LinkPreviewError::NoTitle),
        ] {
            assert_eq!(
                fetcher.fetch(&link(path)).await.unwrap_err(),
                error,
                "{path}"
            );
        }
    }

    // FR-UNFURL-020, NFR-UNFURL-004
    #[tokio::test]
    async fn the_page_is_read_to_the_end_of_its_head_or_the_html_limit() {
        let (site, fetcher) = site().await;
        let preview = fetcher.fetch(&link("/endless-after-head")).await.unwrap();
        assert_eq!(preview.metadata.title, "Endless");

        // A head that never ends is read up to the limit, then dropped.
        assert_eq!(
            fetcher.fetch(&link("/endless-head")).await.unwrap_err(),
            LinkPreviewError::NoTitle
        );
        let produced = site.produced.load(Ordering::Relaxed);
        assert!(produced < 16 * 1024 * 1024, "{produced}");
    }

    // FR-UNFURL-030, NFR-UNFURL-004
    #[tokio::test]
    async fn only_images_within_the_limit_that_their_bytes_confirm_are_kept() {
        let (_, fetcher) = site().await;
        let image = |name: &'static str| {
            let fetcher = &fetcher;
            async move {
                fetcher
                    .fetch(&link(&format!("/image-page/{name}")))
                    .await
                    .unwrap()
                    .image
            }
        };
        let largest = image("largest.png").await.unwrap();
        assert_eq!(largest.bytes.len(), MAX_IMAGE_BYTES);
        assert_eq!(largest.media_type, "image/png");
        // The bytes decide, not the header.
        let gif = image("gif-as-text.txt").await.unwrap();
        assert_eq!(gif.media_type, "image/gif");
        assert_eq!(
            image("redirected.png").await.unwrap().media_type,
            "image/png"
        );
        for name in [
            "declared-too-large.png",
            "streamed-too-large.png",
            "html.png",
            "svg.png",
            "missing.png",
            "nothing-here.png",
        ] {
            assert!(image(name).await.is_none(), "{name}");
        }
    }

    // NFR-UNFURL-001
    #[tokio::test]
    async fn a_preview_has_a_time_limit_and_a_slow_image_is_left_out() {
        let (_, fetcher) = site_with(
            FakeLookup {
                addresses: vec![IpAddr::V4(Ipv4Addr::LOCALHOST)],
                unchecked: true,
            },
            Duration::from_millis(500),
        )
        .await;
        let started = std::time::Instant::now();
        assert_eq!(
            fetcher.fetch(&link("/slow")).await.unwrap_err(),
            LinkPreviewError::Timeout
        );
        let preview = fetcher.fetch(&link("/image-page/slow.png")).await.unwrap();
        assert_eq!(preview.metadata.title, "Has an image");
        assert!(preview.image.is_none());
        assert!(started.elapsed() < Duration::from_secs(5));
    }

    // NFR-UNFURL-002
    #[tokio::test]
    async fn at_most_eight_previews_are_fetched_at_once() {
        let (site, fetcher) = site().await;
        let busy = link("/busy");
        let previews = futures_util::future::join_all((0..12).map(|_| fetcher.fetch(&busy))).await;
        assert!(previews.iter().all(Result::is_ok));
        assert_eq!(
            site.most_active.load(Ordering::SeqCst),
            MAX_CONCURRENT_PREVIEWS
        );
    }
}
