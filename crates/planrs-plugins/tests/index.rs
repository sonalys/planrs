//! Signed indexes: signatures, the example index, and where a version's
//! file is (FR-PLUGIN-002, FR-PLUGIN-003, FR-PLUGIN-011).

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    reason = "test helpers fail the test on an unexpected value"
)]

mod common;

use common::WEATHER;
use planrs_plugins::index::{
    Index, generate_keypair, public_key_of, resolve_artifact_url, sign_index,
};
use planrs_plugins::{IndexError, sha256_hex, verify_index};

const INDEX: &[u8] = include_bytes!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../plugins/index/index.json"
));
const SIGNATURE: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../plugins/index/index.json.sig"
));
const README: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../plugins/index/README.md"
));
/// The example index's public key, as its README gives it.
const PUBLIC_KEY: &str = "Un4lRyYh1lzMznsIjsxfSdPGgTKPN65NlK6vogh8nrk=";

const SMALL_INDEX: &str = r#"{"version":1,"name":"Test","plugins":[]}"#;

const PUBLISHED_INDEX: &[u8] = include_bytes!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../plugins/published/index.json"
));
const PUBLISHED_SIGNATURE: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../plugins/published/index.json.sig"
));
const PUBLISHED_README: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../plugins/published/README.md"
));
const REPOSITORY_README: &str =
    include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../README.md"));
/// The published index's public key, as both READMEs give it; its secret
/// half is in no repository (plugins/published/README.md).
const PUBLISHED_KEY: &str = "WP1LmZgzrSb081L6fT3Akc/Q4V7q1D8u17up+wwBGl4=";
/// Where the README installs the published index from.
const PUBLISHED_URL: &str =
    "https://raw.githubusercontent.com/sonalys/planrs/main/plugins/published/index.json";

// FR-PLUGIN-002
#[test]
fn an_index_verifies_only_with_its_key_and_its_exact_bytes() {
    let (secret, public) = generate_keypair();
    assert_eq!(public_key_of(&secret).unwrap(), public);
    let signature = sign_index(SMALL_INDEX.as_bytes(), &secret).unwrap();
    let index = verify_index(SMALL_INDEX.as_bytes(), &format!("  {signature}\n"), &public).unwrap();
    assert_eq!(index.name, "Test");

    // One byte changed.
    let changed = SMALL_INDEX.replace("Test", "Tess");
    assert_eq!(
        verify_index(changed.as_bytes(), &signature, &public),
        Err(IndexError::NotVerified)
    );
    // Another key.
    let (_, other) = generate_keypair();
    assert_eq!(
        verify_index(SMALL_INDEX.as_bytes(), &signature, &other),
        Err(IndexError::NotVerified)
    );
    // Malformed signature and key.
    assert_eq!(
        verify_index(SMALL_INDEX.as_bytes(), "bm9wZQ==", &public),
        Err(IndexError::Signature)
    );
    assert_eq!(
        verify_index(SMALL_INDEX.as_bytes(), &signature, "not a key"),
        Err(IndexError::PublicKey)
    );
}

// FR-PLUGIN-002
#[test]
fn a_signed_index_in_another_format_is_refused() {
    let (secret, public) = generate_keypair();
    let future = r#"{"version":2,"name":"Later","plugins":[]}"#;
    let signature = sign_index(future.as_bytes(), &secret).unwrap();
    assert_eq!(
        verify_index(future.as_bytes(), &signature, &public),
        Err(IndexError::Version(2))
    );
    let broken = "{";
    let signature = sign_index(broken.as_bytes(), &secret).unwrap();
    assert!(matches!(
        verify_index(broken.as_bytes(), &signature, &public),
        Err(IndexError::Json(_))
    ));
}

// FR-PLUGIN-002, FR-PLUGIN-011
#[test]
fn the_example_index_verifies_and_names_the_weather_files_digest() {
    assert!(README.contains(PUBLIC_KEY));
    let index = verify_index(INDEX, SIGNATURE, PUBLIC_KEY).unwrap();
    assert_eq!(index, Index::from_json(INDEX).unwrap());
    let (plugin, version) = index.version("planrs-examples.weather", "0.1.0").unwrap();
    assert_eq!(plugin.name, "Weather");
    assert_eq!(version.url, "weather-0.1.0.wasm");
    assert_eq!(version.host, "planrs:plugin@0.1.0");
    assert_eq!(version.sha256, sha256_hex(WEATHER));
    assert_eq!(version.size, WEATHER.len() as u64);
    assert_ne!(version.sha256, sha256_hex(&WEATHER[1..]));
}

// FR-PLUGIN-002, FR-PLUGIN-011: the index the README installs the weather
// plugin from verifies with the key both READMEs give, and its version names
// the weather file the repository holds, at an https address next to it. A
// rebuild that is not signed again (`make plugins-publish`) fails here.
#[test]
fn the_published_index_verifies_and_names_the_weather_file_over_https() {
    assert!(PUBLISHED_README.contains(PUBLISHED_KEY));
    assert!(REPOSITORY_README.contains(PUBLISHED_KEY));
    assert!(REPOSITORY_README.contains(PUBLISHED_URL));
    let index = verify_index(PUBLISHED_INDEX, PUBLISHED_SIGNATURE, PUBLISHED_KEY).unwrap();
    assert!(verify_index(PUBLISHED_INDEX, PUBLISHED_SIGNATURE, PUBLIC_KEY).is_err());
    let (_, version) = index.version("planrs-examples.weather", "0.1.0").unwrap();
    assert_eq!(version.sha256, sha256_hex(WEATHER));
    assert_eq!(version.size, WEATHER.len() as u64);
    assert_eq!(
        resolve_artifact_url(PUBLISHED_URL, &version.url)
            .unwrap()
            .as_str(),
        "https://raw.githubusercontent.com/sonalys/planrs/main/plugins/index/weather-0.1.0.wasm"
    );
}

// FR-PLUGIN-003
#[test]
fn a_versions_url_is_read_relative_to_its_index() {
    let url = |index: &str, version: &str| {
        resolve_artifact_url(index, version).map(|url| url.to_string())
    };
    assert_eq!(
        url(
            "https://plugins.example.com/v1/index.json",
            "weather-0.1.0.wasm"
        )
        .unwrap(),
        "https://plugins.example.com/v1/weather-0.1.0.wasm"
    );
    assert_eq!(
        url(
            "https://plugins.example.com/v1/index.json",
            "../files/w.wasm"
        )
        .unwrap(),
        "https://plugins.example.com/files/w.wasm"
    );
    assert_eq!(
        url(
            "https://plugins.example.com/index.json",
            "https://cdn.example.net/w.wasm"
        )
        .unwrap(),
        "https://cdn.example.net/w.wasm"
    );
    assert_eq!(
        url("file:///srv/index/index.json", "weather-0.1.0.wasm").unwrap(),
        "file:///srv/index/weather-0.1.0.wasm"
    );
    for (index, version) in [
        (
            "https://plugins.example.com/index.json",
            "file:///etc/passwd",
        ),
        (
            "https://plugins.example.com/index.json",
            "http://plugins.example.com/w.wasm",
        ),
        (
            "https://plugins.example.com/index.json",
            "ftp://plugins.example.com/w.wasm",
        ),
        ("not a url", "w.wasm"),
    ] {
        assert!(
            matches!(url(index, version), Err(IndexError::Url(..))),
            "{index} {version}"
        );
    }
}
