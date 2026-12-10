//! Where a plugin's requests may go: grants, address rules, and the guarded
//! transport (FR-PLUGIN-040–043, FR-PLUGIN-045).

use std::net::{IpAddr, Ipv4Addr};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use planrs_plugins::egress::header_allowed;
use planrs_plugins::{
    Grant, GuardedTransport, HttpFailure, HttpMethod, HttpRequest, Transport, TransportLimits,
    address_allowed, match_grant, read_manifest, requested_grants, settings_with_defaults,
};
use serde_json::json;
use tokio::net::TcpListener;
use url::Url;

use super::common::FIXTURE;

fn grant(scheme: &str, host: &str, port: Option<u16>, allow_private: bool) -> Grant {
    Grant {
        scheme: scheme.to_owned(),
        host: host.to_owned(),
        port,
        allow_private,
    }
}

fn allowed(url: &str, grants: &[Grant]) -> bool {
    match_grant(&Url::parse(url).unwrap(), grants).is_ok()
}

// FR-PLUGIN-040
#[test]
fn a_request_goes_only_where_a_grant_names_its_scheme_host_and_port() {
    let grants = [grant("https", "api.example.com", None, false)];
    assert!(allowed("https://api.example.com/v1/items?q=1", &grants));
    assert!(allowed("https://API.example.com./v1", &grants));
    assert!(allowed("https://api.example.com:443/", &grants));
    assert!(!allowed("https://api.example.com:8443/", &grants));
    assert!(!allowed("http://api.example.com/", &grants));
    assert!(!allowed("https://other.example.com/", &grants));
    assert!(!allowed("https://api.example.com.evil.net/", &grants));
    assert!(!allowed("ftp://api.example.com/", &grants));

    let grants = [
        grant("https", "*.example.com", None, false),
        grant("http", "intranet.local", Some(8080), true),
    ];
    assert!(allowed("https://a.example.com/", &grants));
    assert!(allowed("https://b.a.example.com/", &grants));
    // FR-PLUGIN-048: `*.example.com` matches both apex domain and subdomains, never lookalikes.
    assert!(allowed("https://example.com/", &grants));
    assert!(!allowed("https://evilexample.com/", &grants));
    assert!(!allowed("https://example.com.evil.net/", &grants));
    assert!(!allowed("http://example.com/", &grants));
    assert!(allowed("http://intranet.local:8080/", &grants));
    assert!(!allowed("http://intranet.local/", &grants));
    assert!(!allowed("https://intranet.local:8080/", &grants));
}

// FR-PLUGIN-048
#[test]
fn wildcard_domain_and_subdomain_grants_parse_validate_and_match() {
    let any_https = Grant::parse_origin("https://*").unwrap();
    assert_eq!(any_https, grant("https", "*", None, false));
    assert_eq!(any_https.problem(), None);
    let any_https_grants = std::slice::from_ref(&any_https);
    assert!(allowed("https://example.com/health", any_https_grants));
    assert!(allowed(
        "https://api.v2.service.example.org/status",
        any_https_grants
    ));
    assert!(!allowed("http://example.com/health", any_https_grants));
    assert!(!allowed(
        "https://example.com:8443/health",
        any_https_grants
    ));

    let sub_and_apex = Grant::parse_origin("https://*.example.com").unwrap();
    assert_eq!(sub_and_apex, grant("https", "*.example.com", None, false));
    assert_eq!(sub_and_apex.problem(), None);
    let sub_grants = std::slice::from_ref(&sub_and_apex);
    assert!(allowed("https://example.com/", sub_grants));
    assert!(allowed("https://api.example.com/", sub_grants));
    assert!(allowed("https://deep.sub.example.com/", sub_grants));
    assert!(!allowed("https://other.com/", sub_grants));
    assert!(!allowed("https://evilexample.com/", sub_grants));

    let with_port = Grant::parse_origin("http://*.internal.example:8080/").unwrap();
    assert_eq!(
        with_port,
        grant("http", "*.internal.example", Some(8080), false)
    );
    let port_grants = std::slice::from_ref(&with_port);
    assert!(allowed("http://internal.example:8080/", port_grants));
    assert!(allowed(
        "http://svc.internal.example:8080/ready",
        port_grants
    ));
    assert!(!allowed("http://internal.example/", port_grants));

    // Invalid wildcard shapes are rejected.
    for bad in [
        "https://*.",
        "https://*..",
        "https://foo.*.example.com",
        "https://*.example.com/path",
        "ftp://*",
    ] {
        assert!(Grant::parse_origin(bad).is_err(), "{bad} should fail");
    }
    assert!(grant("https", "*.", None, false).problem().is_some());
    assert!(
        grant("https", "*..example.com", None, false)
            .problem()
            .is_some()
    );
    assert!(
        grant("https", "api.*.example.com", None, false)
            .problem()
            .is_some()
    );
}

// FR-PLUGIN-046
#[test]
fn a_refusal_names_the_host_and_the_rule_never_the_path() {
    let url = Url::parse("https://other.example.org/secret/path?token=x").unwrap();
    let denied = match_grant(&url, &[]).unwrap_err();
    assert_eq!(denied.host, "other.example.org");
    let text = denied.to_string();
    assert!(text.contains("other.example.org"), "{text}");
    assert!(
        !text.contains("secret") && !text.contains("token"),
        "{text}"
    );
}

// FR-PLUGIN-040
#[test]
fn the_destinations_a_plugin_asks_for_become_grants() {
    let manifest = read_manifest(FIXTURE).unwrap();
    let settings = settings_with_defaults(
        &manifest,
        json!({ "base": "http://10.0.0.5:8080/api/v2" })
            .as_object()
            .unwrap(),
    );
    assert_eq!(
        requested_grants(&manifest.sandbox, &settings),
        [
            grant("https", "api.example.com", None, false),
            grant("http", "10.0.0.5", Some(8080), false),
        ]
    );
    // An unset link asks for nothing.
    assert_eq!(
        requested_grants(&manifest.sandbox, &serde_json::Map::new()),
        [grant("https", "api.example.com", None, false)]
    );
}

fn ip(text: &str) -> IpAddr {
    text.parse().unwrap()
}

// FR-PLUGIN-041, FR-PLUGIN-042
#[test]
fn private_addresses_need_a_grant_that_allows_them_and_some_are_never_allowed() {
    let public = grant("https", "api.example.com", None, false);
    let private = grant("https", "api.example.com", None, true);
    for address in ["93.184.215.14", "2606:4700:4700::1111"] {
        assert!(address_allowed(ip(address), &public), "{address}");
        assert!(address_allowed(ip(address), &private), "{address}");
    }
    for address in [
        "10.0.0.1",
        "192.168.1.20",
        "172.16.0.1",
        "100.64.0.1",
        "fd12::1",
    ] {
        assert!(!address_allowed(ip(address), &public), "{address}");
        assert!(address_allowed(ip(address), &private), "{address}");
    }
    for address in [
        // Loopback.
        "127.0.0.1",
        "127.1.2.3",
        "::1",
        "::ffff:127.0.0.1",
        "64:ff9b::7f00:1",
        // Link-local.
        "169.254.1.1",
        "fe80::1",
        // Unspecified.
        "0.0.0.0",
        "::",
        // Cloud metadata and host services, also IPv4-mapped and NAT64.
        "169.254.169.254",
        "::ffff:169.254.169.254",
        "64:ff9b::a9fe:a9fe",
        "fd00:ec2::254",
        "100.100.100.200",
        "::ffff:100.100.100.200",
        "64:ff9b::6464:64c8",
        "192.0.0.192",
        "::ffff:192.0.0.192",
        "64:ff9b::c000:c0",
        "168.63.129.16",
        "::ffff:168.63.129.16",
        "64:ff9b::a83f:8110",
    ] {
        assert!(!address_allowed(ip(address), &public), "{address}");
        assert!(!address_allowed(ip(address), &private), "{address}");
    }
}

// FR-PLUGIN-045
#[test]
fn headers_a_plugin_may_not_set() {
    for name in [
        "Host",
        "connection",
        "Content-Length",
        "transfer-encoding",
        "proxy-authorization",
        "Proxy-Connection",
    ] {
        assert!(!header_allowed(name), "{name}");
    }
    for name in ["accept", "authorization", "x-api-key", "content-type"] {
        assert!(header_allowed(name), "{name}");
    }
}

/// A listener on a loopback port that counts the connections it accepts.
async fn listener() -> (u16, Arc<AtomicUsize>) {
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let accepted = Arc::new(AtomicUsize::new(0));
    let counted = accepted.clone();
    tokio::spawn(async move {
        while listener.accept().await.is_ok() {
            counted.fetch_add(1, Ordering::SeqCst);
        }
    });
    (port, accepted)
}

// FR-PLUGIN-041, FR-PLUGIN-042, FR-PLUGIN-043
#[tokio::test]
async fn the_guarded_transport_never_connects_to_loopback_even_when_private_is_allowed() {
    let (port, accepted) = listener().await;
    let transport = GuardedTransport::new().unwrap();
    for host in ["localhost", "127.0.0.1", "[::1]"] {
        let request = HttpRequest {
            method: HttpMethod::Get,
            url: Url::parse(&format!("http://{host}:{port}/path")).unwrap(),
            headers: Vec::new(),
            body: None,
        };
        let failure = transport
            .send(
                request,
                &grant("http", host, Some(port), true),
                &TransportLimits::default(),
            )
            .await
            .unwrap_err();
        let HttpFailure::Denied(why) = failure else {
            panic!("{host}: {failure:?}");
        };
        assert!(why.contains(host) && !why.contains("path"), "{why}");
    }
    assert_eq!(accepted.load(Ordering::SeqCst), 0);
}
