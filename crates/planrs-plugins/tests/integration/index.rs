//! Format-v2 plugin store indexes, per-plugin developer signatures, bundled
//! icons, and version URL resolution (DR-0084, `FR-PLUGIN-002`, `FR-PLUGIN-003`,
//! `FR-PLUGIN-011`, `FR-PLUGIN-080`, `FR-PLUGIN-081`).

use planrs_plugins::index::{
    Index, generate_keypair, key_fingerprint, public_key_of, resolve_artifact_url, sign_artifact,
    verify_artifact,
};
use planrs_plugins::{IndexError, read_manifest, sha256_hex};

use super::common::WEATHER;

const INDEX: &[u8] = include_bytes!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../plugins/index/index.json"
));
const WEATHER_SIG: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../plugins/index/weather-0.1.0.wasm.sig"
));
const README: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../plugins/index/README.md"
));
/// The example weather developer's public key, as its README gives it.
const DEV_PUBLIC_KEY: &str = "Un4lRyYh1lzMznsIjsxfSdPGgTKPN65NlK6vogh8nrk=";

const PUBLISHED_INDEX: &[u8] = include_bytes!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../plugins/published/index.json"
));
const PUBLISHED_README: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../plugins/published/README.md"
));
const REPOSITORY_README: &str =
    include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../README.md"));
/// Where the README installs the published index from.
const PUBLISHED_URL: &str =
    "https://raw.githubusercontent.com/sonalys/planrs/main/plugins/published/index.json";

// FR-PLUGIN-080
#[test]
fn an_artifact_signature_verifies_only_with_its_developer_key_and_exact_bytes() {
    let (secret, public) = generate_keypair();
    assert_eq!(public_key_of(&secret).unwrap(), public);
    let fp = key_fingerprint(&public).unwrap();
    assert_eq!(fp.len(), 19);
    let payload = b"wasm-plugin-artifact-bytes";
    let signature = sign_artifact(payload, &secret).unwrap();
    verify_artifact(payload, &format!("  {signature}\n"), &public).unwrap();

    // One byte changed.
    let mut tampered = payload.to_vec();
    tampered[0] ^= 0xff;
    assert_eq!(
        verify_artifact(&tampered, &signature, &public),
        Err(IndexError::NotVerified)
    );
    // Another developer key.
    let (_, other) = generate_keypair();
    assert_eq!(
        verify_artifact(payload, &signature, &other),
        Err(IndexError::NotVerified)
    );
    // Malformed signature and key.
    assert_eq!(
        verify_artifact(payload, "bm9wZQ==", &public),
        Err(IndexError::Signature)
    );
    assert_eq!(
        verify_artifact(payload, &signature, "not a key"),
        Err(IndexError::PublicKey)
    );
}

// FR-PLUGIN-002, FR-PLUGIN-081
#[test]
fn a_legacy_or_invalid_index_is_refused() {
    let legacy = r#"{"version":1,"name":"Old","plugins":[]}"#;
    assert_eq!(
        Index::from_json(legacy.as_bytes()),
        Err(IndexError::Version(1))
    );

    let future = r#"{"version":3,"name":"Later","plugins":[]}"#;
    assert_eq!(
        Index::from_json(future.as_bytes()),
        Err(IndexError::Version(3))
    );

    assert!(matches!(Index::from_json(b"{"), Err(IndexError::Json(_))));

    // External icon URL in index is refused (FR-PLUGIN-081).
    let (_, public) = generate_keypair();
    let bad_icon = format!(
        r#"{{"version":2,"name":"Bad","plugins":[{{"id":"a.b","name":"B","public_key":"{public}","icon":"https://evil.example/icon.png","versions":[]}}]}}"#
    );
    assert!(matches!(
        Index::from_json(bad_icon.as_bytes()),
        Err(IndexError::InvalidPlugin(id, _)) if id == "a.b"
    ));
}

// FR-PLUGIN-002, FR-PLUGIN-011, FR-PLUGIN-080, FR-PLUGIN-081
#[test]
fn the_example_index_parses_and_verifies_the_weather_developer_signature_and_icon() {
    assert!(README.contains(DEV_PUBLIC_KEY));
    let index = Index::from_json(INDEX).unwrap();
    let (plugin, version) = index.version("planrs-examples.weather", "0.1.0").unwrap();
    assert_eq!(plugin.name, "Weather");
    assert_eq!(plugin.public_key, DEV_PUBLIC_KEY);
    assert_eq!(plugin.capabilities, vec!["automations"]);
    assert!(
        plugin
            .icon
            .as_deref()
            .is_some_and(|icon| icon.starts_with("data:image/svg+xml;base64,"))
    );
    assert_eq!(version.url, "weather-0.1.0.wasm");
    assert_eq!(version.host, "planrs:plugin@0.1.0");
    assert_eq!(version.sha256, sha256_hex(WEATHER));
    assert_eq!(version.size, WEATHER.len() as u64);
    assert_eq!(version.signature, WEATHER_SIG.trim());

    verify_artifact(WEATHER, &version.signature, &plugin.public_key).unwrap();
    let manifest = read_manifest(WEATHER).unwrap();
    assert_eq!(manifest.plugin.public_key, plugin.public_key);
    assert_eq!(manifest.plugin.icon, plugin.icon);
    assert_ne!(version.sha256, sha256_hex(&WEATHER[1..]));
}

// FR-PLUGIN-002, FR-PLUGIN-011, FR-PLUGIN-080: the published index requires no
// index key in README, names the weather file over https, and verifies the
// weather file with the weather developer's key.
#[test]
fn the_published_index_verifies_and_names_the_weather_file_over_https() {
    assert!(PUBLISHED_README.contains(DEV_PUBLIC_KEY));
    assert!(REPOSITORY_README.contains(PUBLISHED_URL));
    let index = Index::from_json(PUBLISHED_INDEX).unwrap();
    let (plugin, version) = index.version("planrs-examples.weather", "0.1.0").unwrap();
    assert_eq!(plugin.public_key, DEV_PUBLIC_KEY);
    verify_artifact(WEATHER, &version.signature, &plugin.public_key).unwrap();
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
