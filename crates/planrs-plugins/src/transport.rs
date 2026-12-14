use std::error::Error as _;
use std::net::{IpAddr, SocketAddr};
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use reqwest::dns::{Addrs, Name, Resolve, Resolving};
use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
use reqwest::redirect::Policy;
use reqwest::{Client, Method};
use url::Url;

use crate::egress::{Grant, address_allowed_with, header_allowed};
pub const MAX_RESPONSE_BYTES: usize = 1024 * 1024;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(30);
const USER_AGENT: &str = "planrs-plugin/0.1";
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HttpMethod {
    Get,
    Post,
    Put,
    Patch,
    Delete,
    Head,
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HttpRequest {
    pub method: HttpMethod,
    pub url: Url,
    pub headers: Vec<(String, String)>,
    pub body: Option<Vec<u8>>,
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HttpResponse {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HttpFailure {
    Denied(String),
    Timeout,
    TooLarge,
    Failed(String),
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TransportLimits {
    pub timeout: Duration,
    pub max_body_bytes: usize,
}

impl Default for TransportLimits {
    fn default() -> Self {
        Self {
            timeout: Duration::from_millis(crate::runtime::DEFAULT_REQUEST_TIMEOUT_MS),
            max_body_bytes: MAX_RESPONSE_BYTES,
        }
    }
}
#[async_trait]
pub trait Transport: Send + Sync {
    async fn send(
        &self,
        request: HttpRequest,
        grant: &Grant,
        limits: &TransportLimits,
    ) -> Result<HttpResponse, HttpFailure>;
}
#[derive(Debug, Clone, Copy, Default)]
pub struct NoNetwork;

#[async_trait]
impl Transport for NoNetwork {
    async fn send(
        &self,
        request: HttpRequest,
        _grant: &Grant,
        _limits: &TransportLimits,
    ) -> Result<HttpResponse, HttpFailure> {
        Err(HttpFailure::Denied(format!(
            "{} is refused: no request is sent outside a call",
            request.url.host_str().unwrap_or_default()
        )))
    }
}
#[derive(Debug, thiserror::Error)]
#[error("the host resolves to an address this installation may not reach")]
struct AddressRefused;
fn allowed_only(
    addresses: impl IntoIterator<Item = SocketAddr>,
    allow_private: bool,
) -> Result<Vec<SocketAddr>, AddressRefused> {
    let addresses = addresses.into_iter().collect::<Vec<_>>();
    if addresses.is_empty()
        || addresses
            .iter()
            .any(|address| !address_allowed_with(address.ip(), allow_private))
    {
        return Err(AddressRefused);
    }
    Ok(addresses)
}
struct GuardedResolver {
    allow_private: bool,
    #[cfg(test)]
    fake: Option<Vec<IpAddr>>,
}

impl Resolve for GuardedResolver {
    fn resolve(&self, name: Name) -> Resolving {
        let allow_private = self.allow_private;
        #[cfg(test)]
        if let Some(fake) = self.fake.clone() {
            return Box::pin(async move {
                let addresses = fake.into_iter().map(|ip| SocketAddr::new(ip, 0));
                Ok(Box::new(addresses.collect::<Vec<_>>().into_iter()) as Addrs)
            });
        }
        let host = name.as_str().to_owned();
        Box::pin(async move {
            let addresses = tokio::net::lookup_host((host.as_str(), 0))
                .await
                .map_err(|_| AddressRefused)?;
            Ok(Box::new(allowed_only(addresses, allow_private)?.into_iter()) as Addrs)
        })
    }
}

fn client(resolver: GuardedResolver) -> reqwest::Result<Client> {
    Client::builder()
        .dns_resolver(Arc::new(resolver))
        .no_proxy()
        .redirect(Policy::none())
        .referer(false)
        .connect_timeout(CONNECT_TIMEOUT)
        .pool_max_idle_per_host(0)
        .user_agent(USER_AGENT)
        .build()
}
pub struct GuardedTransport {
    public: Client,
    private: Client,
}

impl GuardedTransport {
    pub fn new() -> reqwest::Result<Self> {
        Ok(Self {
            public: client(GuardedResolver {
                allow_private: false,
                #[cfg(test)]
                fake: None,
            })?,
            private: client(GuardedResolver {
                allow_private: true,
                #[cfg(test)]
                fake: None,
            })?,
        })
    }
    #[cfg(test)]
    fn resolving_to(addresses: &[IpAddr]) -> Self {
        let resolver = || GuardedResolver {
            allow_private: false,
            fake: Some(addresses.to_vec()),
        };
        Self {
            public: client(resolver()).unwrap(),
            private: client(resolver()).unwrap(),
        }
    }

    async fn send_checked(
        &self,
        request: HttpRequest,
        grant: &Grant,
        limits: &TransportLimits,
    ) -> Result<HttpResponse, HttpFailure> {
        let host = request.url.host_str().unwrap_or_default().to_owned();
        let literal = host
            .trim_start_matches('[')
            .trim_end_matches(']')
            .parse::<IpAddr>();
        if let Ok(address) = literal
            && !address_allowed_with(address, grant.allow_private)
        {
            return Err(HttpFailure::Denied(format!(
                "{host} is refused: this installation may not reach this address"
            )));
        }

        let mut headers = HeaderMap::new();
        for (name, value) in &request.headers {
            if !header_allowed(name) {
                continue;
            }
            let name = HeaderName::from_bytes(name.as_bytes())
                .map_err(|_| HttpFailure::Failed(format!("`{name}` is not a header name")))?;
            let value = HeaderValue::from_str(value).map_err(|_| {
                HttpFailure::Failed(format!(
                    "the header `{name}` has a value that cannot be sent"
                ))
            })?;
            headers.append(name, value);
        }
        let method = match request.method {
            HttpMethod::Get => Method::GET,
            HttpMethod::Post => Method::POST,
            HttpMethod::Put => Method::PUT,
            HttpMethod::Patch => Method::PATCH,
            HttpMethod::Delete => Method::DELETE,
            HttpMethod::Head => Method::HEAD,
        };
        let client = if grant.allow_private {
            &self.private
        } else {
            &self.public
        };
        let mut builder = client.request(method, request.url).headers(headers);
        if let Some(body) = request.body {
            builder = builder.body(body);
        }
        let mut response = builder
            .send()
            .await
            .map_err(|error| failure(&error, &host))?;

        let status = response.status().as_u16();
        let headers = response
            .headers()
            .iter()
            .map(|(name, value)| {
                (
                    name.as_str().to_owned(),
                    String::from_utf8_lossy(value.as_bytes()).into_owned(),
                )
            })
            .collect();
        let limit = limits.max_body_bytes;
        if response
            .content_length()
            .is_some_and(|length| length > u64::try_from(limit).unwrap_or(u64::MAX))
        {
            return Err(HttpFailure::TooLarge);
        }
        let mut body = Vec::new();
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|error| failure(&error, &host))?
        {
            if body.len() + chunk.len() > limit {
                return Err(HttpFailure::TooLarge);
            }
            body.extend_from_slice(&chunk);
        }
        Ok(HttpResponse {
            status,
            headers,
            body,
        })
    }
}

#[async_trait]
impl Transport for GuardedTransport {
    async fn send(
        &self,
        request: HttpRequest,
        grant: &Grant,
        limits: &TransportLimits,
    ) -> Result<HttpResponse, HttpFailure> {
        tokio::time::timeout(limits.timeout, self.send_checked(request, grant, limits))
            .await
            .unwrap_or(Err(HttpFailure::Timeout))
    }
}
fn failure(error: &reqwest::Error, host: &str) -> HttpFailure {
    let mut source = error.source();
    while let Some(cause) = source {
        if cause.is::<AddressRefused>() {
            return HttpFailure::Denied(format!("{host} is refused: {AddressRefused}"));
        }
        source = cause.source();
    }
    if error.is_timeout() {
        HttpFailure::Timeout
    } else if error.is_connect() {
        HttpFailure::Failed(format!("could not connect to {host}"))
    } else if error.is_body() || error.is_decode() {
        HttpFailure::Failed(format!("the answer of {host} could not be read"))
    } else {
        HttpFailure::Failed(format!("the request to {host} failed"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::Ipv4Addr;
    use std::sync::Mutex;
    use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
    use tokio::net::TcpListener;
    async fn site(answer: Vec<u8>) -> (u16, Arc<Mutex<Vec<String>>>) {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let seen = Arc::new(Mutex::new(Vec::new()));
        let kept = seen.clone();
        tokio::spawn(async move {
            loop {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut request = Vec::new();
                let mut buffer = [0_u8; 4096];
                loop {
                    let read = socket.read(&mut buffer).await.unwrap();
                    request.extend_from_slice(&buffer[..read]);
                    if read == 0 || request.windows(4).any(|window| window == b"\r\n\r\n") {
                        break;
                    }
                }
                kept.lock()
                    .unwrap()
                    .push(String::from_utf8_lossy(&request).into_owned());
                let _ = socket.write_all(&answer).await;
                let _ = socket.shutdown().await;
            }
        });
        (port, seen)
    }

    fn request(port: u16, headers: &[(&str, &str)]) -> HttpRequest {
        HttpRequest {
            method: HttpMethod::Get,
            url: Url::parse(&format!("http://api.example.com:{port}/path?key=hidden")).unwrap(),
            headers: headers
                .iter()
                .map(|(name, value)| ((*name).to_owned(), (*value).to_owned()))
                .collect(),
            body: None,
        }
    }

    fn grant(port: u16) -> Grant {
        Grant {
            scheme: "http".to_owned(),
            host: "api.example.com".to_owned(),
            port: Some(port),
            allow_private: false,
        }
    }
    #[tokio::test]
    async fn headers_a_plugin_may_not_set_are_dropped_and_redirects_are_answers() {
        let (port, seen) = site(
            b"HTTP/1.1 302 Found\r\nlocation: https://elsewhere.example.com/\r\ncontent-length: 2\r\n\r\nhi"
                .to_vec(),
        )
        .await;
        let transport = GuardedTransport::resolving_to(&[IpAddr::V4(Ipv4Addr::LOCALHOST)]);
        let response = transport
            .send(
                request(
                    port,
                    &[
                        ("x-plugin", "kept"),
                        ("Host", "evil.example.com"),
                        ("connection", "upgrade"),
                        ("content-length", "99"),
                        ("transfer-encoding", "chunked"),
                        ("proxy-authorization", "Basic x"),
                    ],
                ),
                &grant(port),
                &TransportLimits::default(),
            )
            .await
            .unwrap();
        assert_eq!(response.status, 302);
        assert_eq!(response.body, b"hi");
        assert!(
            response.headers.iter().any(
                |(name, value)| name == "location" && value == "https://elsewhere.example.com/"
            )
        );
        let seen = seen.lock().unwrap();
        assert_eq!(seen.len(), 1, "the redirect was not followed");
        let received = seen[0].to_ascii_lowercase();
        assert!(received.contains("x-plugin: kept"));
        assert!(received.contains(&format!("host: api.example.com:{port}")));
        for dropped in [
            "evil.example.com",
            "connection: upgrade",
            "content-length: 99",
            "transfer-encoding",
            "proxy-authorization",
        ] {
            assert!(!received.contains(dropped), "{dropped}");
        }
    }
    #[tokio::test]
    async fn a_body_past_the_limit_is_too_large() {
        let mut answer = b"HTTP/1.1 200 OK\r\n\r\n".to_vec();
        answer.extend(std::iter::repeat_n(b'x', 4096));
        let (port, _) = site(answer).await;
        let transport = GuardedTransport::resolving_to(&[IpAddr::V4(Ipv4Addr::LOCALHOST)]);
        let limits = TransportLimits {
            timeout: Duration::from_secs(5),
            max_body_bytes: 1024,
        };
        let failure = transport
            .send(request(port, &[]), &grant(port), &limits)
            .await
            .unwrap_err();
        assert_eq!(failure, HttpFailure::TooLarge);
    }
    #[test]
    fn an_answer_with_any_address_not_allowed_is_refused() {
        let public = SocketAddr::from(([93, 184, 215, 14], 0));
        let private = SocketAddr::from(([10, 0, 0, 1], 0));
        let loopback = SocketAddr::from(([127, 0, 0, 1], 0));
        assert!(allowed_only([public], false).is_ok());
        assert!(allowed_only(Vec::new(), false).is_err());
        assert!(allowed_only([public, private], false).is_err());
        assert!(allowed_only([public, private], true).is_ok());
        assert!(allowed_only([private, loopback], true).is_err());
    }
}
