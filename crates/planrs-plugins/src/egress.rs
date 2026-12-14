use std::fmt;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

use planrs_net::is_public_address;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use url::Url;

use crate::manifest::SandboxRequest;
const DROPPED_HEADERS: &[&str] = &["host", "connection", "content-length", "transfer-encoding"];
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Grant {
    pub scheme: String,
    pub host: String,
    #[serde(default)]
    pub port: Option<u16>,
    #[serde(default)]
    pub allow_private: bool,
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Denied {
    pub host: String,
    pub rule: &'static str,
}

impl fmt::Display for Denied {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        if self.host.is_empty() {
            write!(formatter, "the request was refused: {}", self.rule)
        } else {
            write!(formatter, "{} is refused: {}", self.host, self.rule)
        }
    }
}

impl std::error::Error for Denied {}

impl Grant {
    pub fn for_origin(url: &Url) -> Option<Self> {
        let host = url.host_str()?.trim_end_matches('.').to_ascii_lowercase();
        let port = url
            .port()
            .filter(|port| Some(*port) != default_port(url.scheme()));
        Some(Self {
            scheme: url.scheme().to_owned(),
            host,
            port,
            allow_private: false,
        })
    }
    pub fn parse_origin(text: &str) -> Result<Self, &'static str> {
        let trimmed = text.trim();
        let Some((scheme, rest)) = trimmed.split_once("://") else {
            return Err("is not a URL.");
        };
        let scheme_lower = scheme.to_ascii_lowercase();
        if !matches!(scheme_lower.as_str(), "http" | "https") {
            return Err("must be `https` or `http`.");
        }
        if rest.contains('?') || rest.contains('#') || rest.contains('@') {
            return Err(
                "must be an origin, such as `https://api.example.com`, `https://*.example.com`, or `https://*`.",
            );
        }
        let (authority, path) = match rest.split_once('/') {
            Some((authority, path)) => (authority, path),
            None => (rest, ""),
        };
        if !path.is_empty() {
            return Err(
                "must be an origin, such as `https://api.example.com`, `https://*.example.com`, or `https://*`.",
            );
        }
        if authority.is_empty() {
            return Err("has no host.");
        }
        let (raw_host, raw_port) = if authority.starts_with('[') {
            let Some(close) = authority.find(']') else {
                return Err("is not a URL.");
            };
            let host = &authority[..=close];
            let tail = &authority[close + 1..];
            if tail.is_empty() {
                (host, None)
            } else if let Some(port_str) = tail.strip_prefix(':') {
                (host, Some(port_str))
            } else {
                return Err("is not a URL.");
            }
        } else if let Some((host, port_str)) = authority.rsplit_once(':') {
            (host, Some(port_str))
        } else {
            (authority, None)
        };
        let port = match raw_port {
            None => None,
            Some("") => return Err("is not a URL."),
            Some(port_str) => {
                let parsed: u16 = port_str.parse().map_err(|_| "is not a URL.")?;
                if parsed == 0 {
                    return Err("is not a URL.");
                }
                Some(parsed).filter(|p| Some(*p) != default_port(&scheme_lower))
            }
        };
        let host = if raw_host == "*" {
            "*".to_owned()
        } else if let Some(rest) = raw_host.strip_prefix("*.") {
            let domain = rest.trim_end_matches('.').to_ascii_lowercase();
            if domain.is_empty() {
                return Err(
                    "A grant's host is a lower-case name or address, `*.` and a domain, or `*`.",
                );
            }
            format!("*.{domain}")
        } else {
            raw_host.trim_end_matches('.').to_ascii_lowercase()
        };
        if host.is_empty() {
            return Err("has no host.");
        }
        let grant = Self {
            scheme: scheme_lower,
            host,
            port,
            allow_private: false,
        };
        if let Some(problem) = grant.problem() {
            return Err(problem);
        }
        Ok(grant)
    }
    pub fn problem(&self) -> Option<&'static str> {
        if !matches!(self.scheme.as_str(), "https" | "http") {
            return Some("A grant's scheme is `https` or `http`.");
        }
        if self.host == "*" {
            return None;
        }
        if self.host.contains('*') && !self.host.starts_with("*.") {
            return Some("A grant's host may only be `*` or start with `*.`.");
        }
        let host = self.host.strip_prefix("*.").unwrap_or(&self.host);
        let valid = !host.is_empty()
            && host.len() <= 253
            && !host.starts_with('.')
            && !host.ends_with('.')
            && !host.contains("..")
            && host.chars().all(|c| {
                c.is_ascii_lowercase()
                    || c.is_ascii_digit()
                    || matches!(c, '.' | '-' | ':' | '[' | ']')
            });
        if !valid {
            return Some(
                "A grant's host is a lower-case name or address, `*.` and a domain, or `*`.",
            );
        }
        None
    }
    pub fn matches(&self, url: &Url) -> bool {
        let Some(host) = url.host_str() else {
            return false;
        };
        let host = host.trim_end_matches('.').to_ascii_lowercase();
        let host_matches = if self.host == "*" {
            !host.is_empty()
        } else if let Some(domain) = self.host.strip_prefix("*.") {
            host == domain
                || host
                    .strip_suffix(domain)
                    .is_some_and(|rest| rest.len() > 1 && rest.ends_with('.'))
        } else {
            host == self.host
        };
        let port = url.port_or_known_default();
        let wanted_port = self.port.or_else(|| default_port(&self.scheme));
        url.scheme() == self.scheme && host_matches && port.is_some() && port == wanted_port
    }
}

fn default_port(scheme: &str) -> Option<u16> {
    match scheme {
        "https" => Some(443),
        "http" => Some(80),
        _ => None,
    }
}
pub fn requested_grants(request: &SandboxRequest, settings: &Map<String, Value>) -> Vec<Grant> {
    let mut grants: Vec<Grant> = Vec::new();
    for destination in &request.network {
        let grant = match (&destination.url, &destination.from_config) {
            (Some(url), _) => Grant::parse_origin(url).ok(),
            (None, Some(key)) => settings.get(key).and_then(Value::as_str).and_then(|link| {
                Url::parse(link)
                    .ok()
                    .filter(|url| matches!(url.scheme(), "http" | "https"))
                    .and_then(|url| Grant::for_origin(&url))
                    .or_else(|| Grant::parse_origin(link).ok())
            }),
            (None, None) => None,
        };
        if let Some(grant) = grant
            && !grants.contains(&grant)
        {
            grants.push(grant);
        }
    }
    grants
}
pub fn match_grant<'g>(url: &Url, grants: &'g [Grant]) -> Result<&'g Grant, Denied> {
    let host = url.host_str().unwrap_or_default().to_owned();
    if !matches!(url.scheme(), "https" | "http") {
        return Err(Denied {
            host,
            rule: "a plugin sends only http and https requests",
        });
    }
    grants
        .iter()
        .find(|grant| grant.matches(url))
        .ok_or(Denied {
            host,
            rule: "no grant of this installation names this scheme, host, and port",
        })
}
pub fn address_allowed(address: IpAddr, grant: &Grant) -> bool {
    address_allowed_with(address, grant.allow_private)
}
pub(crate) fn address_allowed_with(address: IpAddr, allow_private: bool) -> bool {
    if always_refused(address) {
        return false;
    }
    is_public_address(address) || allow_private
}
fn always_refused(address: IpAddr) -> bool {
    match address {
        IpAddr::V4(v4) => refused_v4(v4),
        IpAddr::V6(v6) => {
            if let Some(v4) = v6.to_ipv4_mapped() {
                return refused_v4(v4);
            }
            let segments = v6.segments();
            if segments[..6] == [0x64, 0xff9b, 0, 0, 0, 0] {
                let [a, b] = segments[6].to_be_bytes();
                let [c, d] = segments[7].to_be_bytes();
                return refused_v4(Ipv4Addr::new(a, b, c, d));
            }
            v6.is_loopback()
                || v6.is_unspecified()
                || (segments[0] & 0xffc0) == 0xfe80
                || v6 == Ipv6Addr::new(0xfd00, 0xec2, 0, 0, 0, 0, 0, 0x254)
        }
    }
}
const METADATA_V4: [Ipv4Addr; 3] = [
    Ipv4Addr::new(100, 100, 100, 200),
    Ipv4Addr::new(192, 0, 0, 192),
    Ipv4Addr::new(168, 63, 129, 16),
];

fn refused_v4(address: Ipv4Addr) -> bool {
    address.octets()[0] == 0
        || address.is_loopback()
        || address.is_link_local()
        || METADATA_V4.contains(&address)
}
pub fn header_allowed(name: &str) -> bool {
    let name = name.to_ascii_lowercase();
    !DROPPED_HEADERS.contains(&name.as_str()) && !name.starts_with("proxy-")
}
