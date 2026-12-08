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
