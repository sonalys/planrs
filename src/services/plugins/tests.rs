//! The plugin service (`plugins.spec.md`) with the in-memory store, a fake
//! transport serving a signed index of the test plugin, and the example
//! index read from disk. No test reaches the network.

#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests fail loudly")]

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use planrs_plugins::index::{
    INDEX_VERSION, IndexPlugin, IndexVersion, generate_keypair, sign_artifact,
};
use planrs_plugins::{
    Grant, HttpFailure, HttpRequest, HttpResponse, Index, SecretKey, Transport, TransportLimits,
    pack, sha256_hex,
};
use serde_json::{Value, json};

use super::*;
use crate::adapters::memory::plugins::InMemoryPluginRepository;

/// The test plugin, packed (`make plugins`).
pub(crate) const FIXTURE: &[u8] = include_bytes!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/plugins/fixture/dist/fixture.wasm"
));
/// The deterministic background test plugin, packed (`make plugins`).
pub(crate) const FIXTURE_BACKGROUND: &[u8] = include_bytes!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/plugins/fixture-background/dist/fixture-background.wasm"
));
/// The example healthcheck monitor plugin, packed (`make plugins`).
const HEALTHCHECK: &[u8] = include_bytes!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/plugins/index/healthcheck-0.1.0.wasm"
));
pub(crate) const INDEX_URL: &str = "https://plugins.test/index.json";
const FIXTURE_URL: &str = "https://plugins.test/fixture.wasm";
/// The example developer secret key committed for tests (`plugins/index/dev-signing-key.txt`).
pub(crate) const DEV_SIGNING_KEY: &str = "2qKWUbcrZ53+bsxmVuIj9x22K30JwjAqzJibR9UC588=";
/// The public key of the example developer (`plugins/index/README.md`).
pub(crate) const EXAMPLE_KEY: &str = "Un4lRyYh1lzMznsIjsxfSdPGgTKPN65NlK6vogh8nrk=";
pub(crate) const SECRET: &str = "s3cret-token-value";

/// Serves files by URL, or by the start of their URL; anything else is a
/// 404. Keeps every URL asked for.
#[derive(Default)]
pub(crate) struct FakeTransport {
    files: Mutex<HashMap<String, Vec<u8>>>,
    prefixes: Mutex<Vec<(String, Vec<u8>)>>,
    asked: Mutex<Vec<String>>,
}

impl FakeTransport {
    pub(crate) fn put(&self, url: &str, bytes: impl Into<Vec<u8>>) {
        self.files
            .lock()
            .unwrap()
            .insert(url.to_owned(), bytes.into());
    }

    /// Answers every URL starting with `prefix` with `bytes`.
    pub(crate) fn put_prefix(&self, prefix: &str, bytes: impl Into<Vec<u8>>) {
        self.prefixes
            .lock()
            .unwrap()
            .push((prefix.to_owned(), bytes.into()));
    }

    fn remove(&self, url: &str) {
        self.files.lock().unwrap().remove(url);
    }

    pub(crate) fn asked(&self) -> Vec<String> {
        self.asked.lock().unwrap().clone()
    }
}

#[async_trait]
impl Transport for FakeTransport {
    async fn send(
        &self,
        request: HttpRequest,
        _grant: &Grant,
        _limits: &TransportLimits,
    ) -> Result<HttpResponse, HttpFailure> {
        let url = request.url.to_string();
        self.asked.lock().unwrap().push(url.clone());
        let body = self.files.lock().unwrap().get(&url).cloned().or_else(|| {
            self.prefixes
                .lock()
                .unwrap()
                .iter()
                .find(|(prefix, _)| url.starts_with(prefix.as_str()))
                .map(|(_, body)| body.clone())
        });
        Ok(match body {
            Some(body) => HttpResponse {
                status: 200,
                headers: Vec::new(),
                body,
            },
            None => HttpResponse {
                status: 404,
                headers: Vec::new(),
                body: Vec::new(),
            },
        })
    }
}

/// An index of the test plugin whose file has `sha256` and developer signature.
pub(crate) fn index_bytes(sha256: &str) -> Vec<u8> {
    fixture_index(sha256).to_json()
}

/// [`index_bytes`], before it is written.
fn fixture_index(sha256: &str) -> Index {
    let signature = sign_artifact(FIXTURE, DEV_SIGNING_KEY).unwrap();
    Index {
        version: INDEX_VERSION,
        name: "Test plugins".to_owned(),
        description: "Test store index.".to_owned(),
        plugins: vec![IndexPlugin {
            id: "planrs-test.fixture".to_owned(),
            name: "Fixture".to_owned(),
            summary: "The test plugin.".to_owned(),
            publisher: "planrs tests".to_owned(),
            homepage: String::new(),
            license: "MIT".to_owned(),
            public_key: EXAMPLE_KEY.to_owned(),
            icon: None,
            capabilities: vec!["automations".to_owned()],
            versions: vec![IndexVersion {
                version: "0.1.0".to_owned(),
                url: "fixture.wasm".to_owned(),
                sha256: sha256.to_owned(),
                size: FIXTURE.len() as u64,
                host: "planrs:plugin@0.1.0".to_owned(),
                signature,
            }],
        }],
    }
}

/// Strips the trailing `planrs-plugin` custom section from [`FIXTURE`] and
/// repacks it with a modified TOML manifest for upgrade tests.
fn repack_fixture(manifest_toml: &str) -> Vec<u8> {
    let marker = b"\x0dplanrs-plugin";
    let pos = FIXTURE
        .windows(marker.len())
        .rposition(|window| window == marker)
        .expect("fixture has a planrs-plugin custom section");
    // Walk back over the custom section id (0x00) and LEB128 section length.
    let mut start = pos - 1;
    while start > 0 && FIXTURE[start] != 0x00 {
        start -= 1;
    }
    let raw_component = &FIXTURE[..start];
    let wit_dir = std::path::Path::new(concat!(env!("CARGO_MANIFEST_DIR"), "/plugins/fixture/wit"));
    pack(raw_component, manifest_toml, wit_dir).unwrap()
}

struct World {
    plugins: Plugins,
    repository: Arc<InMemoryPluginRepository>,
    transport: Arc<FakeTransport>,
    secret_key: Option<String>,
}

impl World {
    /// A server with a format-v2 index of the developer-signed test plugin at
    /// [`INDEX_URL`].
    fn new(with_secret_key: bool, file_indexes: bool) -> Self {
        let transport = Arc::new(FakeTransport::default());
        let index = index_bytes(&sha256_hex(FIXTURE));
        transport.put(INDEX_URL, index);
        transport.put(FIXTURE_URL, FIXTURE);
        let secret_key = with_secret_key.then(SecretKey::generate_base64);
        let repository = Arc::new(InMemoryPluginRepository::new());
        let plugins = Self::server(&repository, &transport, secret_key.as_deref(), file_indexes);
        Self {
            plugins,
            repository,
            transport,
            secret_key,
        }
    }

    /// Serves at [`INDEX_URL`] the test plugin's index as `change` makes it.
    fn serve_index(&self, change: impl FnOnce(&mut Index)) {
        let mut index = fixture_index(&sha256_hex(FIXTURE));
        change(&mut index);
        self.transport.put(INDEX_URL, index.to_json());
    }

    /// Another server on the same store, as after a restart.
    fn server(
        repository: &Arc<InMemoryPluginRepository>,
        transport: &Arc<FakeTransport>,
        secret_key: Option<&str>,
        file_indexes: bool,
    ) -> Plugins {
        Plugins::new(
            repository.clone(),
            transport.clone(),
            secret_key.map(|key| SecretKey::from_base64(key).unwrap()),
            file_indexes,
        )
        .unwrap()
        .publishing_catalog(false)
    }

    fn restart(&self) -> Plugins {
        Self::server(
            &self.repository,
            &self.transport,
            self.secret_key.as_deref(),
            false,
        )
    }

    async fn add_index(&self) -> IndexView {
        self.plugins
            .add_index(
                AddIndexRequest {
                    url: INDEX_URL.to_owned(),
                },
                None,
            )
            .await
            .unwrap()
    }

    /// Installs the test plugin with display `name`, with `extra` fields.
    async fn install(
        &self,
        index: &IndexView,
        name: &str,
        extra: Value,
    ) -> Result<InstallationView, PluginError> {
        let mut request = json!({
            "index_id": index.id,
            "plugin_id": "planrs-test.fixture",
            "version": "0.1.0",
            "name": name,
        });
        for (key, value) in extra.as_object().unwrap() {
            request[key] = value.clone();
        }
        self.plugins
            .install(serde_json::from_value(request).unwrap(), None)
            .await
    }

    async fn installed(&self, name: &str) -> (IndexView, InstallationView) {
        let index = self.add_index().await;
        let installation = self.install(&index, name, json!({})).await.unwrap();
        (index, installation)
    }

    async fn log(&self, id: Uuid) -> Vec<StoredLogLine> {
        self.plugins.logs(id, LogsRequest::default()).await.unwrap()
    }
}

fn problems(error: PluginError) -> Vec<Problem> {
    match error {
        PluginError::Invalid(problems) => problems,
        other => panic!("expected problems, got {other:?}"),
    }
}

fn fields(error: PluginError) -> Vec<String> {
    problems(error)
        .into_iter()
        .map(|problem| problem.field)
        .collect()
}

fn none() -> CallContext {
    CallContext::default()
}

// FR-PLUGIN-002
#[tokio::test]
async fn an_index_is_added_by_url_only_when_it_is_valid_format_v2() {
    let world = World::new(true, false);
    let add = |url: &str| {
        world.plugins.add_index(
            AddIndexRequest {
                url: url.to_owned(),
            },
            None,
        )
    };

    // Invalid URL and legacy format 1 are refused.
    assert_eq!(fields(add("not a url").await.unwrap_err()), ["url"]);
    world.transport.put(
        "https://plugins.test/v1.json",
        br#"{"version":1,"name":"Legacy","plugins":[]}"#.to_vec(),
    );
    let legacy_err = problems(add("https://plugins.test/v1.json").await.unwrap_err());
    assert_eq!(legacy_err[0].field, "url");
    assert!(legacy_err[0].message.contains("format 1"), "{legacy_err:?}");

    // Broken JSON is refused.
    world
        .transport
        .put("https://plugins.test/broken.json", b"{".to_vec());
    assert_eq!(
        fields(add("https://plugins.test/broken.json").await.unwrap_err()),
        ["url"]
    );

    let added = add(INDEX_URL).await.unwrap();
    assert_eq!(added.name, "Test plugins");
    assert_eq!(world.plugins.indexes().await.unwrap(), [added]);
    // Duplicate URL is refused.
    assert_eq!(fields(add(INDEX_URL).await.unwrap_err()), ["url"]);
}

// FR-PLUGIN-003, FR-PLUGIN-010, FR-PLUGIN-080, FR-PLUGIN-081
#[tokio::test]
async fn a_file_index_is_read_only_when_allowed() {
    let url = format!(
        "file://{}/plugins/index/index.json",
        env!("CARGO_MANIFEST_DIR")
    );
    let request = || AddIndexRequest { url: url.clone() };
    let off = World::new(true, false);
    let refused = problems(off.plugins.add_index(request(), None).await.unwrap_err());
    assert_eq!(refused[0].field, "url");
    assert!(
        refused[0].message.contains("PLANRS_PLUGIN_FILE_INDEXES"),
        "{refused:?}"
    );

    let on = World::new(true, true);
    let index = on.plugins.add_index(request(), None).await.unwrap();
    assert_eq!(index.name, "planrs examples");
    let inspected = on
        .plugins
        .inspect(InspectRequest {
            index_id: index.id,
            plugin_id: "planrs-examples.weather".to_owned(),
            version: "0.1.0".to_owned(),
            expected_public_key: Some(EXAMPLE_KEY.to_owned()),
        })
        .await
        .unwrap();
    assert_eq!(inspected.problems, Vec::<String>::new());
    assert!(inspected.signature_verified);
    assert_eq!(inspected.public_key, EXAMPLE_KEY);
    assert!(!inspected.public_key_fingerprint.is_empty());
    let manifest = inspected.manifest.unwrap();
    assert_eq!(manifest.plugin.name, "Weather");
    assert!(manifest.plugin.icon.is_some());
    assert!(!inspected.functions.is_empty());
    assert!(on.transport.asked().is_empty(), "nothing was downloaded");
}

// FR-PLUGIN-004, FR-PLUGIN-005
#[tokio::test]
async fn the_store_lists_each_plugin_and_its_installations() {
    let world = World::new(true, false);
    let (index, installation) = world.installed("Fixture").await;

    let store = world.plugins.store().await.unwrap();
    assert_eq!(store.indexes.len(), 1);
    let listed = &store.indexes[0];
    assert_eq!(listed.error, None);
    assert_eq!(listed.plugins[0].id, "planrs-test.fixture");
    assert_eq!(
        listed.plugins[0].installed,
        [StoreInstalledView {
            id: installation.id,
            name: "Fixture".to_owned(),
        }]
    );
    assert_eq!(listed.plugins[0].versions[0].sha256, sha256_hex(FIXTURE));

    world.transport.remove(INDEX_URL);
    let store = world.plugins.store().await.unwrap();
    let error = store.indexes[0].error.clone().unwrap();
    assert!(error.contains("404"), "{error}");
    assert!(store.indexes[0].plugins.is_empty());

    world.plugins.remove_index(index.id).await.unwrap();
    let kept = world.plugins.installations().await.unwrap().installations;
    assert_eq!(kept.len(), 1, "removing an index keeps its installations");
}

// FR-PLUGIN-010, FR-PLUGIN-011, FR-PLUGIN-012
#[tokio::test]
async fn inspecting_types_the_functions_and_refuses_a_changed_file() {
    let world = World::new(true, false);
    let index = world.add_index().await;
    let request = || InspectRequest {
        index_id: index.id,
        plugin_id: "planrs-test.fixture".to_owned(),
        version: "0.1.0".to_owned(),
        expected_public_key: None,
    };
    let inspected = world.plugins.inspect(request()).await.unwrap();
    assert_eq!(inspected.problems, Vec::<String>::new());
    assert_eq!(inspected.sha256, sha256_hex(FIXTURE));
    let names: Vec<&str> = inspected
        .functions
        .iter()
        .map(|function| function.name.as_str())
        .collect();
    assert!(
        names.contains(&"fetch_many") && names.contains(&"count"),
        "{names:?}"
    );
    assert_eq!(world.repository.artifact_count(), 1, "kept on the server");

    // Another file at the URL the index names.
    let other = World::new(true, false);
    let index = other.add_index().await;
    let mut changed = FIXTURE.to_vec();
    changed.push(0);
    other.transport.put(FIXTURE_URL, changed);
    let refused = other
        .plugins
        .inspect(InspectRequest {
            index_id: index.id,
            plugin_id: "planrs-test.fixture".to_owned(),
            version: "0.1.0".to_owned(),
            expected_public_key: None,
        })
        .await
        .unwrap();
    assert!(refused.manifest.is_none());
    assert!(refused.problems[0].contains("SHA-256"), "{refused:?}");
    assert_eq!(other.repository.artifact_count(), 0);
    let error = other
        .install(&index, "fixture", json!({}))
        .await
        .unwrap_err();
    assert_eq!(fields(error), ["plugin"]);
}

// FR-PLUGIN-011, FR-PLUGIN-013
#[tokio::test]
async fn a_file_that_is_not_the_one_its_index_entry_names_is_refused() {
    struct Case {
        change: fn(&mut Index),
        plugin_id: &'static str,
        version: &'static str,
        field: &'static str,
        mentions: &'static str,
    }
    let cases = [
        Case {
            change: |index| index.plugins[0].versions[0].size += 1,
            plugin_id: "planrs-test.fixture",
            version: "0.1.0",
            field: "plugin",
            mentions: "bytes",
        },
        Case {
            change: |index| index.plugins[0].versions[0].host = "planrs:plugin@0.2.0".to_owned(),
            plugin_id: "planrs-test.fixture",
            version: "0.1.0",
            field: "plugin",
            mentions: "host",
        },
        // Another plugin's file, or another version's.
        Case {
            change: |index| index.plugins[0].id = "planrs-test.other".to_owned(),
            plugin_id: "planrs-test.other",
            version: "0.1.0",
            field: "plugin",
            mentions: "planrs-test.other",
        },
        Case {
            change: |index| index.plugins[0].versions[0].version = "0.2.0".to_owned(),
            plugin_id: "planrs-test.fixture",
            version: "0.2.0",
            field: "version",
            mentions: "0.2.0",
        },
    ];
    for case in cases {
        let world = World::new(true, false);
        world.serve_index(case.change);
        let index = world.add_index().await;
        let refused = world
            .plugins
            .inspect(InspectRequest {
                index_id: index.id,
                plugin_id: case.plugin_id.to_owned(),
                version: case.version.to_owned(),
                expected_public_key: None,
            })
            .await
            .unwrap();
        assert!(refused.manifest.is_none(), "{refused:?}");
        assert_eq!(refused.problems.len(), 1, "{refused:?}");
        assert!(
            refused.problems[0].contains(case.mentions),
            "{:?} does not mention {}",
            refused.problems,
            case.mentions
        );
        assert_eq!(world.repository.artifact_count(), 0);
        let error = world
            .install(
                &index,
                "fixture",
                json!({ "plugin_id": case.plugin_id, "version": case.version }),
            )
            .await
            .unwrap_err();
        assert_eq!(fields(error), [case.field]);
    }

    // The same index as the test plugin's file says installs.
    let world = World::new(true, false);
    world.serve_index(|_| {});
    world.installed("fixture").await;
}

// FR-PLUGIN-002
#[tokio::test]
async fn an_index_url_with_a_query_is_fetched_directly() {
    let world = World::new(true, false);
    let url = format!("{INDEX_URL}?token=abc");
    let index = index_bytes(&sha256_hex(FIXTURE));
    world.transport.put(&url, index);
    let added = world
        .plugins
        .add_index(AddIndexRequest { url: url.clone() }, None)
        .await
        .unwrap();
    assert_eq!(added.name, "Test plugins");
    assert_eq!(world.transport.asked(), [url]);
}

// FR-PLUGIN-015, FR-PLUGIN-016, FR-PLUGIN-101, FR-PLUGIN-102
#[tokio::test]
async fn installing_checks_the_display_name_settings_and_grants_and_renaming_preserves_revision() {
    let world = World::new(true, false);
    let index = world.add_index().await;
    // Omitting `name` defaults to the manifest's plugin name (FR-PLUGIN-101).
    let defaulted = world
        .plugins
        .install(
            serde_json::from_value(json!({
                "index_id": index.id,
                "plugin_id": "planrs-test.fixture",
                "version": "0.1.0",
            }))
            .unwrap(),
            None,
        )
        .await
        .unwrap();
    assert_eq!(defaulted.name, "Fixture");
    assert_eq!(defaulted.plugin_name, "Fixture");
    assert_eq!(defaulted.limits.memory_mib, 16, "the manifest's request");

    // Multiple installations may share human-readable names, spaces, punctuation,
    // or words that used to be reserved aliases (FR-PLUGIN-101).
    let second = world
        .install(&index, "  Office Weather (EU)  ", json!({}))
        .await
        .unwrap();
    assert_eq!(second.name, "Office Weather (EU)");
    assert_ne!(second.id, defaulted.id);
    let duplicate_name = world.install(&index, "Fixture", json!({})).await.unwrap();
    assert_eq!(duplicate_name.name, "Fixture");
    assert_ne!(duplicate_name.id, defaulted.id);

    // Invalid display names are rejected on `name` (empty, > 80 chars, control chars).
    for bad in ["", "   ", &"x".repeat(81), "bad\nname"] {
        let error = world.install(&index, bad, json!({})).await.unwrap_err();
        assert_eq!(fields(error), ["name"], "{bad:?}");
    }

    // Renaming updates display name, refreshes catalog, writes host log, and
    // keeps `id` and `revision` unchanged (FR-PLUGIN-102).
    let renamed = world
        .plugins
        .update(
            defaulted.id,
            UpdateRequest {
                name: Some("  Primary Fixture  ".to_owned()),
                ..UpdateRequest::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(renamed.id, defaulted.id);
    assert_eq!(renamed.name, "Primary Fixture");
    assert_eq!(renamed.revision, defaulted.revision);
    let catalog = world.plugins.catalog_from_db().await.unwrap();
    assert_eq!(
        catalog.plugin(&defaulted.id.to_string()).unwrap().name,
        "Primary Fixture"
    );
    let log = world.log(defaulted.id).await;
    assert!(
        log.iter().any(|line| {
            line.source == LogSource::Host
                && line.message == "Renamed from \"Fixture\" to \"Primary Fixture\"."
        }),
        "{log:?}"
    );
    // Reject invalid rename without mutating.
    let bad_rename = world
        .plugins
        .update(
            defaulted.id,
            UpdateRequest {
                name: Some("   ".to_owned()),
                ..UpdateRequest::default()
            },
        )
        .await
        .unwrap_err();
    assert_eq!(fields(bad_rename), ["name"]);

    let error = world
        .install(
            &index,
            "Backup",
            json!({ "settings": { "level": 9, "nope": 1, "greeting": "HI" } }),
        )
        .await
        .unwrap_err();
    let mut found = fields(error);
    found.sort();
    assert_eq!(
        found,
        ["settings.greeting", "settings.level", "settings.nope"]
    );

    let error = world
        .install(
            &index,
            "Backup",
            json!({ "grants": [{ "scheme": "ftp", "host": "x.test" }] }),
        )
        .await
        .unwrap_err();
    assert_eq!(fields(error), ["grants[0]"]);

    let capped = world
        .install(
            &index,
            "Backup",
            json!({
                "limits": {
                    "memory_mib": 4096,
                    "call_timeout_ms": 1000,
                    "request_timeout_ms": 999_999
                }
            }),
        )
        .await
        .unwrap();
    assert_eq!(capped.limits.memory_mib, Limits::MAX.memory_mib);
    assert_eq!(capped.limits.call_timeout_ms, 1000);
    assert_eq!(
        capped.limits.request_timeout_ms,
        Limits::MAX.request_timeout_ms
    );

    // FR-PLUGIN-103: API install and PATCH update enforce `Limits::MIN` floors and persist `request_timeout_ms`.
    let floored = world
        .install(
            &index,
            "Floored",
            json!({
                "limits": {
                    "memory_mib": 0,
                    "call_timeout_ms": 1,
                    "request_timeout_ms": 1
                }
            }),
        )
        .await
        .unwrap();
    assert_eq!(floored.limits.memory_mib, Limits::MIN.memory_mib);
    assert_eq!(floored.limits.call_timeout_ms, Limits::MIN.call_timeout_ms);
    assert_eq!(
        floored.limits.request_timeout_ms,
        Limits::MIN.request_timeout_ms
    );

    let patched = world
        .plugins
        .update(
            floored.id,
            serde_json::from_value(json!({
                "limits": { "request_timeout_ms": 2500 }
            }))
            .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(patched.limits.request_timeout_ms, 2500);
}

// FR-PLUGIN-031, FR-PLUGIN-032, FR-PLUGIN-033, FR-PLUGIN-034
#[tokio::test]
async fn secrets_are_encrypted_never_answered_and_hidden_in_logs() {
    let world = World::new(true, false);
    let index = world.add_index().await;
    let installed = world
        .install(&index, "fixture", json!({ "secrets": { "token": SECRET } }))
        .await
        .unwrap();
    assert_eq!(
        installed.secrets,
        BTreeMap::from([("token".to_owned(), true)])
    );
    assert!(!serde_json::to_string(&installed).unwrap().contains(SECRET));
    let listed = world.plugins.installations().await.unwrap();
    assert!(listed.secret_key);
    assert!(!serde_json::to_string(&listed).unwrap().contains(SECRET));
    let sealed = world.repository.secrets(installed.id).await.unwrap();
    assert!(
        !sealed[0]
            .1
            .ciphertext
            .windows(SECRET.len())
            .any(|window| window == SECRET.as_bytes())
    );

    let answer = world
        .plugins
        .call(installed.id, "leak", Vec::new(), &none())
        .await
        .unwrap_err();
    assert!(
        answer.contains("[secret]") && !answer.contains(SECRET),
        "{answer}"
    );
    let log = world.log(installed.id).await;
    assert!(
        log.iter().all(|line| !line.message.contains(SECRET)),
        "{log:?}"
    );

    let cleared = world
        .plugins
        .update(
            installed.id,
            serde_json::from_value(json!({ "secrets": { "token": null } })).unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(
        cleared.secrets,
        BTreeMap::from([("token".to_owned(), false)])
    );

    let keyless = World::new(false, false);
    let index = keyless.add_index().await;
    let error = keyless
        .install(&index, "fixture", json!({ "secrets": { "token": SECRET } }))
        .await
        .unwrap_err();
    assert_eq!(fields(error), ["secrets.token"]);
    assert!(!keyless.plugins.installations().await.unwrap().secret_key);
}

// FR-PLUGIN-020, FR-PLUGIN-021, FR-PLUGIN-022, FR-PLUGIN-023, NFR-PLUGIN-002
#[tokio::test]
async fn a_plugin_that_cannot_load_is_turned_off_and_on_again() {
    let world = World::new(true, false);
    let (_, installed) = world.installed("fixture").await;

    world
        .repository
        .corrupt_artifact(&installed.sha256, b"not a plugin".to_vec());
    let restarted = world.restart();
    assert_eq!(
        restarted.load_all().await,
        LoadSummary {
            loaded: 0,
            failed: 1
        }
    );
    let off = restarted.installation(installed.id).await.unwrap();
    assert!(!off.enabled);
    assert_eq!(off.disabled_reason, Some(DisabledReason::LoadFailed));
    assert_eq!(off.load_error.as_ref().unwrap().step, "file");
    assert!(off.revision > installed.revision);
    let log = world.log(installed.id).await;
    assert!(
        log.iter()
            .any(|line| line.source == LogSource::Host && line.message.contains("file step")),
        "{log:?}"
    );
    assert!(
        restarted
            .catalog_from_db()
            .await
            .unwrap()
            .plugins
            .is_empty()
    );
    let refused = restarted
        .call(installed.id, "count", Vec::new(), &none())
        .await
        .unwrap_err();
    assert_eq!(refused, "fixture is off");

    // Still off with the new reason while the file is wrong.
    let still = restarted
        .update(
            installed.id,
            UpdateRequest {
                enabled: Some(true),
                ..UpdateRequest::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(still.disabled_reason, Some(DisabledReason::LoadFailed));

    world
        .repository
        .corrupt_artifact(&installed.sha256, FIXTURE.to_vec());
    let on = restarted
        .update(
            installed.id,
            UpdateRequest {
                enabled: Some(true),
                ..UpdateRequest::default()
            },
        )
        .await
        .unwrap();
    assert!(on.enabled);
    assert_eq!(on.load_error, None);
    assert_eq!(
        restarted
            .call(installed.id, "count", Vec::new(), &none())
            .await,
        Ok(json!(1))
    );
    assert_eq!(restarted.load_all().await.loaded, 1);
}

// FR-PLUGIN-021, NFR-PLUGIN-002
#[tokio::test]
async fn a_panic_while_loading_turns_off_that_installation_only() {
    let world = World::new(true, false);
    let (index, broken) = world.installed("fixture").await;
    let other = world.install(&index, "other", json!({})).await.unwrap();
    world.repository.panic_reading_secrets_of(broken.id);
    let restarted = world.restart();
    assert_eq!(
        restarted.load_all().await,
        LoadSummary {
            loaded: 1,
            failed: 1
        }
    );
    let off = restarted.installation(broken.id).await.unwrap();
    assert!(!off.enabled);
    assert_eq!(off.disabled_reason, Some(DisabledReason::LoadFailed));
    let error = off.load_error.unwrap();
    assert_eq!(
        (error.step.as_str(), error.message.as_str()),
        ("start", STOPPED_WHILE_LOADING)
    );
    assert!(restarted.installation(other.id).await.unwrap().enabled);
    assert_eq!(
        restarted.call(other.id, "count", Vec::new(), &none()).await,
        Ok(json!(1))
    );
}

// FR-PLUGIN-021, FR-PLUGIN-024
#[tokio::test]
async fn a_failed_load_turns_off_only_the_revision_that_failed() {
    let world = World::new(true, false);
    let (_, installed) = world.installed("fixture").await;
    let stale = world
        .repository
        .get_installation(installed.id)
        .await
        .unwrap()
        .unwrap();
    // A newer revision is saved, and loaded, while the old one is still
    // loading; then the old one fails.
    let changed = world
        .plugins
        .update(
            installed.id,
            serde_json::from_value(json!({ "settings": { "level": 4 } })).unwrap(),
        )
        .await
        .unwrap();
    let error = LoadError {
        step: LoadStep::Start,
        message: "It took too long.".to_owned(),
    };
    assert!(!world.plugins.turn_off_failed(&stale, &error).await);
    let still = world.plugins.installation(installed.id).await.unwrap();
    assert!(still.enabled);
    assert_eq!(still.revision, changed.revision);
    assert_eq!(still.load_error, None);
    assert_eq!(
        world
            .plugins
            .call(installed.id, "setting", vec![json!("level")], &none())
            .await,
        Ok(json!("integer 4"))
    );
    let log = world.log(installed.id).await;
    assert!(
        log.iter()
            .any(|line| line.message.contains("was not turned off")),
        "{log:?}"
    );

    // The revision that failed is turned off.
    let current = world
        .repository
        .get_installation(installed.id)
        .await
        .unwrap()
        .unwrap();
    assert!(world.plugins.turn_off_failed(&current, &error).await);
    let off = world.plugins.installation(installed.id).await.unwrap();
    assert!(!off.enabled);
    assert_eq!(off.disabled_reason, Some(DisabledReason::LoadFailed));
    assert_eq!(off.load_error.unwrap().step, "start");
}

// FR-PLUGIN-018, FR-PLUGIN-024
#[tokio::test]
async fn a_change_raises_the_revision_and_every_server_uses_it() {
    let world = World::new(true, false);
    let (_, installed) = world.installed("fixture").await;
    let other = world.restart();
    assert_eq!(
        world
            .plugins
            .call(installed.id, "setting", vec![json!("level")], &none())
            .await,
        Ok(json!("integer 3"))
    );
    let changed = other
        .update(
            installed.id,
            serde_json::from_value(json!({ "settings": { "level": 4 } })).unwrap(),
        )
        .await
        .unwrap();
    assert!(changed.revision > installed.revision);
    assert_eq!(
        world
            .plugins
            .call(installed.id, "setting", vec![json!("level")], &none())
            .await,
        Ok(json!("integer 4")),
        "the first server reloads the newer revision"
    );

    other
        .update(
            installed.id,
            UpdateRequest {
                enabled: Some(false),
                ..UpdateRequest::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(
        world
            .plugins
            .call(installed.id, "setting", vec![json!("level")], &none())
            .await,
        Err("fixture is off".to_owned())
    );
    let off = world.plugins.installation(installed.id).await.unwrap();
    assert_eq!(off.disabled_reason, Some(DisabledReason::Admin));
}

// FR-PLUGIN-057, FR-PLUGIN-058, FR-PLUGIN-060
#[tokio::test]
async fn a_call_keeps_its_writes_and_is_logged() {
    let world = World::new(true, false);
    let (_, installed) = world.installed("fixture").await;
    let from = CallContext {
        automation_id: Some("a1".to_owned()),
        document_id: Some(Uuid::now_v7()),
    };
    for expected in [1, 2] {
        assert_eq!(
            world
                .plugins
                .call(installed.id, "count", Vec::new(), &from)
                .await,
            Ok(json!(expected))
        );
    }
    let used = world
        .plugins
        .installation(installed.id)
        .await
        .unwrap()
        .storage;
    assert!(used.used > 0 && used.limit == 1024, "{used:?}");

    // A failing call keeps nothing it wrote.
    let failed = world
        .plugins
        .call(installed.id, "fail", vec![json!("broken")], &from)
        .await;
    assert!(failed.is_err());
    assert_eq!(
        world
            .plugins
            .call(installed.id, "stored", vec![json!("failed")], &from)
            .await,
        Ok(Value::Null)
    );

    let log = world.log(installed.id).await;
    let summary = log
        .iter()
        .find(|line| line.message.starts_with("count called by automation a1"))
        .unwrap();
    assert_eq!(summary.source, LogSource::Host);
    assert_eq!(summary.automation_id.as_deref(), Some("a1"));
    assert_eq!(summary.document_id, from.document_id);
    assert!(summary.call_id.is_some());

    world.plugins.clear_storage(installed.id).await.unwrap();
    assert_eq!(
        world
            .plugins
            .call(installed.id, "count", Vec::new(), &from)
            .await,
        Ok(json!(1))
    );
}

// FR-PLUGIN-040, FR-PLUGIN-046
#[tokio::test]
async fn a_request_without_a_grant_is_denied_and_logged_without_its_path() {
    let world = World::new(true, false);
    let (_, installed) = world.installed("fixture").await;
    let answer = world
        .plugins
        .call(
            installed.id,
            "fetch",
            vec![json!("https://elsewhere.test/private/path?key=1")],
            &none(),
        )
        .await;
    assert!(answer.is_err(), "{answer:?}");
    assert!(
        world
            .transport
            .asked()
            .iter()
            .all(|url| !url.contains("elsewhere.test")),
        "nothing was sent"
    );
    let log = world.log(installed.id).await;
    assert!(
        log.iter()
            .any(|line| line.source == LogSource::Host && line.message.contains("elsewhere.test")),
        "{log:?}"
    );
    assert!(
        log.iter()
            .all(|line| !line.message.contains("/private/path")),
        "{log:?}"
    );
}

// FR-PLUGIN-070
#[tokio::test]
async fn the_catalog_lists_the_enabled_installations() {
    let world = World::new(true, false);
    let (index, installed) = world.installed("My Fixture").await;
    world
        .install(&index, "Spare", json!({ "enabled": false }))
        .await
        .unwrap();
    let catalog = world.plugins.refresh_catalog().await.unwrap();
    assert_eq!(catalog.plugins.len(), 1);
    let installed_id = installed.id.to_string();
    let plugin = catalog.plugin(&installed_id).unwrap();
    assert_eq!(plugin.name, "My Fixture");
    assert!(catalog.function(&installed_id, "count").is_some());
    let text = serde_json::to_string(&catalog).unwrap();
    assert!(
        !text.contains("grants") && !text.contains("settings"),
        "{text}"
    );

    world
        .plugins
        .update(
            installed.id,
            UpdateRequest {
                enabled: Some(false),
                ..UpdateRequest::default()
            },
        )
        .await
        .unwrap();
    assert!(
        world
            .plugins
            .catalog_from_db()
            .await
            .unwrap()
            .plugins
            .is_empty()
    );
}

// FR-PLUGIN-017, FR-PLUGIN-064
#[tokio::test]
async fn removing_an_installation_removes_its_store_and_log() {
    let world = World::new(true, false);
    let (_, installed) = world.installed("fixture").await;
    for _ in 0..3 {
        world
            .plugins
            .call(installed.id, "count", Vec::new(), &none())
            .await
            .unwrap();
    }
    let newest = world
        .plugins
        .logs(
            installed.id,
            LogsRequest {
                limit: Some(2),
                ..LogsRequest::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(newest.len(), 2);
    assert!(newest[0].id < newest[1].id, "oldest first");
    let earlier = world
        .plugins
        .logs(
            installed.id,
            LogsRequest {
                before: Some(newest[0].id),
                limit: Some(1),
                ..LogsRequest::default()
            },
        )
        .await
        .unwrap();
    assert!(earlier[0].id < newest[0].id);

    world.plugins.remove(installed.id).await.unwrap();
    assert!(matches!(
        world.plugins.installation(installed.id).await,
        Err(PluginError::NotFound)
    ));
    assert_eq!(world.repository.log_count(installed.id), 0);
    assert_eq!(
        world.repository.storage_used(installed.id).await.unwrap(),
        0
    );
    assert_eq!(world.repository.artifact_count(), 0);
    assert_eq!(
        world
            .plugins
            .call(installed.id, "count", Vec::new(), &none())
            .await,
        Err("this plugin is not installed".to_owned())
    );
    assert!(matches!(
        world.plugins.remove(installed.id).await,
        Err(PluginError::NotFound)
    ));
}

// FR-PLUGIN-011, FR-PLUGIN-080: developer signature & expected key verification.
#[tokio::test]
async fn developer_signature_and_expected_key_are_enforced_on_inspect_and_install() {
    let world = World::new(true, false);
    let index = world.add_index().await;

    // Optional expected_public_key mismatch is refused on inspect and install.
    let (_, wrong_pub) = generate_keypair();
    let mismatch = world
        .plugins
        .inspect(InspectRequest {
            index_id: index.id,
            plugin_id: "planrs-test.fixture".to_owned(),
            version: "0.1.0".to_owned(),
            expected_public_key: Some(wrong_pub.clone()),
        })
        .await
        .unwrap();
    assert!(!mismatch.signature_verified);
    assert!(
        mismatch.problems[0].contains("expected public key"),
        "{mismatch:?}"
    );
    let err = world
        .install(
            &index,
            "fixture",
            json!({ "expected_public_key": wrong_pub }),
        )
        .await
        .unwrap_err();
    assert_eq!(fields(err), ["expected_public_key"]);

    // Wrong signature in index is refused.
    let (other_secret, _) = generate_keypair();
    let bad_sig = sign_artifact(FIXTURE, &other_secret).unwrap();
    world.serve_index(|idx| {
        idx.plugins[0].versions[0].signature = bad_sig;
    });
    let refused = world
        .plugins
        .inspect(InspectRequest {
            index_id: index.id,
            plugin_id: "planrs-test.fixture".to_owned(),
            version: "0.1.0".to_owned(),
            expected_public_key: None,
        })
        .await
        .unwrap();
    assert!(!refused.signature_verified);
    assert!(
        refused.problems[0].contains("signature verification failed"),
        "{refused:?}"
    );
}

// FR-PLUGIN-082, FR-PLUGIN-083, FR-PLUGIN-084: update detection, pinned
// developer key enforcement, breaking-change alert & acknowledgement, and
// in-place upgrade preserving id/name/storage/logs/key.
#[tokio::test]
async fn updates_detect_breaking_changes_enforce_pinned_key_and_upgrade_in_place() {
    let world = World::new(true, false);
    let (index, installed) = world.installed("Office Fixture").await;
    assert_eq!(installed.public_key, EXAMPLE_KEY);
    // Write to storage so we can prove upgrade preserves storage.
    world
        .plugins
        .call(installed.id, "count", Vec::new(), &none())
        .await
        .unwrap();
    let before_storage = world.repository.storage_used(installed.id).await.unwrap();
    assert!(before_storage > 0);

    // Build a v2.0.0 fixture with a new required setting (`region`) and a
    // removed capability / major bump -> guaranteed breaking changes!
    let v2_toml = include_str!("../../../plugins/fixture/planrs-plugin.toml")
        .replace(r#"version = "0.1.0""#, r#"version = "2.0.0""#)
        + r#"
[[config]]
key = "region"
kind = "text"
label = "Region"
required = true
"#;
    let v2_bytes = repack_fixture(&v2_toml);
    let v2_sha = sha256_hex(&v2_bytes);
    let v2_sig = sign_artifact(&v2_bytes, DEV_SIGNING_KEY).unwrap();
    world
        .transport
        .put("https://plugins.test/fixture-2.0.0.wasm", v2_bytes.clone());

    world.serve_index(|idx| {
        idx.plugins[0].versions.push(IndexVersion {
            version: "2.0.0".to_owned(),
            url: "fixture-2.0.0.wasm".to_owned(),
            sha256: v2_sha.clone(),
            size: v2_bytes.len() as u64,
            host: "planrs:plugin@0.1.0".to_owned(),
            signature: v2_sig.clone(),
        });
    });

    // Store detects the newer version automatically (FR-PLUGIN-082).
    let store = world.plugins.store().await.unwrap();
    assert_eq!(store.updates.len(), 1);
    assert_eq!(store.updates[0].installation_id, installed.id);
    assert_eq!(store.updates[0].current_version, "0.1.0");
    assert_eq!(store.updates[0].latest_version, "2.0.0");
    assert!(store.updates[0].major_bump);
    assert!(!store.updates[0].key_mismatch);

    // Inspecting the update verifies the signature and reports breaking changes (FR-PLUGIN-083).
    let preview = world
        .plugins
        .inspect_update(
            installed.id,
            InspectUpdateRequest {
                index_id: index.id,
                version: "2.0.0".to_owned(),
            },
        )
        .await
        .unwrap();
    assert!(preview.problems.is_empty(), "{preview:?}");
    assert!(preview.signature_verified);
    let compat = preview.compatibility.expect("compatibility report");
    assert!(compat.has_breaking);
    assert!(
        compat
            .changes
            .iter()
            .any(|c| c.code == "setting_added_required")
    );
    assert!(
        compat
            .changes
            .iter()
            .any(|c| c.code == "major_version_bump")
    );

    // Upgrading without acknowledge_breaking is refused (FR-PLUGIN-083).
    let unacked = world
        .plugins
        .upgrade(
            installed.id,
            UpgradeRequest {
                index_id: index.id,
                version: "2.0.0".to_owned(),
                settings: Some(json!({ "region": "eu" }).as_object().unwrap().clone()),
                secrets: None,
                grants: None,
                limits: None,
                acknowledge_breaking: false,
            },
        )
        .await
        .unwrap_err();
    assert_eq!(fields(unacked), ["acknowledge_breaking"]);

    // Key substitution in index is refused both in store update flags and inspect/upgrade (FR-PLUGIN-080, FR-PLUGIN-083).
    let (attacker_secret, attacker_pub) = generate_keypair();
    let attacker_toml = v2_toml.replace(EXAMPLE_KEY, &attacker_pub);
    let attacker_bytes = repack_fixture(&attacker_toml);
    let attacker_sig = sign_artifact(&attacker_bytes, &attacker_secret).unwrap();
    world
        .transport
        .put("https://plugins.test/attacker.wasm", attacker_bytes.clone());
    world.serve_index(|idx| {
        idx.plugins[0].public_key = attacker_pub.clone();
        idx.plugins[0].versions.push(IndexVersion {
            version: "2.0.0".to_owned(),
            url: "attacker.wasm".to_owned(),
            sha256: sha256_hex(&attacker_bytes),
            size: attacker_bytes.len() as u64,
            host: "planrs:plugin@0.1.0".to_owned(),
            signature: attacker_sig,
        });
    });
    let attacked_store = world.plugins.store().await.unwrap();
    assert!(attacked_store.updates[0].key_mismatch);
    let refused_update = world
        .plugins
        .inspect_update(
            installed.id,
            InspectUpdateRequest {
                index_id: index.id,
                version: "2.0.0".to_owned(),
            },
        )
        .await
        .unwrap();
    assert!(!refused_update.signature_verified);
    assert!(
        refused_update.problems[0].contains("different developer key"),
        "{refused_update:?}"
    );

    // Restore legitimate v2 index and confirm upgrade with acknowledge_breaking = true (FR-PLUGIN-084).
    world.serve_index(|idx| {
        idx.plugins[0].versions.push(IndexVersion {
            version: "2.0.0".to_owned(),
            url: "fixture-2.0.0.wasm".to_owned(),
            sha256: v2_sha.clone(),
            size: v2_bytes.len() as u64,
            host: "planrs:plugin@0.1.0".to_owned(),
            signature: v2_sig.clone(),
        });
    });
    let upgraded = world
        .plugins
        .upgrade(
            installed.id,
            UpgradeRequest {
                index_id: index.id,
                version: "2.0.0".to_owned(),
                settings: Some(json!({ "region": "eu" }).as_object().unwrap().clone()),
                secrets: None,
                grants: None,
                limits: None,
                acknowledge_breaking: true,
            },
        )
        .await
        .unwrap();
    assert_eq!(upgraded.id, installed.id);
    assert_eq!(upgraded.name, "Office Fixture");
    assert_eq!(upgraded.version, "2.0.0");
    assert_eq!(upgraded.public_key, EXAMPLE_KEY);
    assert_eq!(upgraded.revision, installed.revision + 1);
    assert_eq!(upgraded.settings["region"], "eu");
    assert_eq!(upgraded.storage.used, before_storage);
    assert!(upgraded.enabled);
    // Unreferenced v0.1.0 artifact was pruned.
    assert_eq!(world.repository.artifact_count(), 1);
    // Still callable after upgrade, preserving storage counter!
    let next_count = world
        .plugins
        .call(installed.id, "count", Vec::new(), &none())
        .await
        .unwrap();
    assert_eq!(next_count, json!(2));
}

#[derive(Default)]
struct RecordingDispatcher {
    events: Mutex<Vec<(Uuid, planrs_plugins::EmittedTrigger)>>,
    notify: tokio::sync::Notify,
}

impl RecordingDispatcher {
    fn count(&self) -> usize {
        self.events.lock().unwrap().len()
    }

    async fn wait_for(&self, min: usize, timeout: std::time::Duration) {
        let deadline = std::time::Instant::now() + timeout;
        loop {
            if self.count() >= min {
                return;
            }
            let remaining = deadline.saturating_duration_since(std::time::Instant::now());
            assert!(
                !remaining.is_zero(),
                "timed out waiting for {min} dispatched triggers"
            );
            let _ = tokio::time::timeout(remaining, self.notify.notified()).await;
        }
    }
}

#[async_trait]
impl TriggerDispatcher for RecordingDispatcher {
    async fn dispatch(&self, installation_id: Uuid, event: planrs_plugins::EmittedTrigger) {
        self.events.lock().unwrap().push((installation_id, event));
        self.notify.notify_waiters();
    }
}

pub(crate) fn background_index_bytes() -> Vec<u8> {
    let sha = sha256_hex(FIXTURE_BACKGROUND);
    let sig = sign_artifact(FIXTURE_BACKGROUND, DEV_SIGNING_KEY).unwrap();
    Index {
        version: INDEX_VERSION,
        name: "Background Test Index".to_owned(),
        description: "Background fixture index".to_owned(),
        plugins: vec![IndexPlugin {
            id: "planrs-test.fixture-background".to_owned(),
            name: "Background Fixture".to_owned(),
            summary: "Deterministic background fixture".to_owned(),
            publisher: "planrs tests".to_owned(),
            homepage: String::new(),
            license: "MIT".to_owned(),
            public_key: EXAMPLE_KEY.to_owned(),
            icon: None,
            capabilities: vec![
                "automations".to_owned(),
                "background".to_owned(),
                "triggers".to_owned(),
            ],
            versions: vec![IndexVersion {
                version: "0.1.0".to_owned(),
                url: "fixture-background.wasm".to_owned(),
                sha256: sha,
                size: FIXTURE_BACKGROUND.len() as u64,
                host: "planrs:plugin@0.1.0".to_owned(),
                signature: sig,
            }],
        }],
    }
    .to_json()
}

// FR-PLUGIN-092, FR-PLUGIN-094, FR-PLUGIN-096, FR-PLUGIN-097, NFR-PLUGIN-003
#[tokio::test]
async fn background_supervisor_enforces_single_lease_catalog_gating_circuit_breaker_and_restart() {
    use crate::ports::plugins::BackgroundStatus;
    use std::time::Duration;

    let repository = Arc::new(InMemoryPluginRepository::new());
    let transport = Arc::new(FakeTransport::default());
    transport.put(INDEX_URL, background_index_bytes());
    transport.put(
        "https://plugins.test/fixture-background.wasm",
        FIXTURE_BACKGROUND,
    );

    let key = SecretKey::parse(&SecretKey::generate_base64()).unwrap();
    let node_a = Arc::new(
        Plugins::new(
            repository.clone(),
            transport.clone(),
            Some(key.clone()),
            false,
        )
        .unwrap()
        .publishing_catalog(false),
    );
    let node_b = Arc::new(
        Plugins::new(repository.clone(), transport, Some(key), false)
            .unwrap()
            .publishing_catalog(false),
    );

    let index = node_a
        .add_index(
            AddIndexRequest {
                url: INDEX_URL.to_owned(),
            },
            None,
        )
        .await
        .unwrap();

    let installed = node_a
        .install(
            InstallRequest {
                index_id: index.id,
                plugin_id: "planrs-test.fixture-background".to_owned(),
                version: "0.1.0".to_owned(),
                name: Some("Background Monitor".to_owned()),
                expected_public_key: None,
                settings: json!({ "mode": "normal", "sleep_ms": 20 })
                    .as_object()
                    .unwrap()
                    .clone(),
                secrets: BTreeMap::new(),
                grants: None,
                limits: None,
                enabled: true,
            },
            None,
        )
        .await
        .unwrap();
    assert!(installed.limits.background_allowed);
    assert_eq!(installed.triggers.len(), 2);
    assert!(installed.background.is_some());

    // Member catalog exposes triggers while background_allowed is true (FR-PLUGIN-092, FR-PLUGIN-097).
    let catalog = node_a.catalog_from_db().await.unwrap();
    assert_eq!(catalog.plugins[0].triggers.len(), 2);

    let fast_config = SupervisorConfig {
        lease_ttl: Duration::from_secs(10),
        heartbeat_interval: Duration::from_millis(100),
        reconcile_interval: Duration::from_millis(40),
        min_sleep: Duration::from_millis(10),
        initial_backoff: Duration::from_millis(15),
        max_backoff: Duration::from_millis(30),
        healthy_reset_after: Duration::from_secs(60),
        max_consecutive_failures: 5,
        shutdown_wait: Duration::from_secs(2),
    };

    // Start two supervisors sharing the same DB: only one may claim the lease (FR-PLUGIN-094).
    let disp_a = Arc::new(RecordingDispatcher::default());
    let disp_b = Arc::new(RecordingDispatcher::default());
    let sup_a = PluginBackgroundSupervisor::spawn(node_a.clone(), disp_a.clone(), fast_config);
    disp_a.wait_for(2, Duration::from_secs(3)).await;

    let sup_b = PluginBackgroundSupervisor::spawn(node_b.clone(), disp_b.clone(), fast_config);
    tokio::time::sleep(Duration::from_millis(120)).await;
    assert_eq!(
        disp_b.count(),
        0,
        "second node must not run a duplicate background activity while node A holds the lease"
    );

    let view = node_a.installation(installed.id).await.unwrap();
    let bg = view.background.unwrap();
    assert_eq!(bg.status, BackgroundStatus::Running);
    assert!(bg.events_emitted >= 2);
    assert!(bg.last_event_at.is_some());

    // FR-PLUGIN-102: renaming while background activity is running keeps the
    // revision unchanged and does not restart or interrupt the background task.
    let renamed = node_a
        .update(
            installed.id,
            UpdateRequest {
                name: Some("Primary Monitor".to_owned()),
                ..UpdateRequest::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(renamed.name, "Primary Monitor");
    assert_eq!(renamed.revision, installed.revision);
    tokio::time::sleep(Duration::from_millis(100)).await;
    let after_rename_bg = node_a
        .installation(installed.id)
        .await
        .unwrap()
        .background
        .unwrap();
    assert_eq!(after_rename_bg.status, BackgroundStatus::Running);
    assert_eq!(after_rename_bg.started_at, bg.started_at);
    assert_eq!(
        after_rename_bg.restarts, 0,
        "pure rename must not restart the running background activity"
    );

    // Stop node A cleanly -> lease is released immediately and node B takes over (FR-PLUGIN-094).
    sup_a.stop().await;
    disp_b.wait_for(2, Duration::from_secs(3)).await;

    // Revoking background_allowed omits triggers from catalog and stops activity (FR-PLUGIN-092).
    let revoked = node_b
        .update(
            installed.id,
            UpdateRequest {
                limits: Some(LimitsRequest {
                    background_allowed: Some(false),
                    ..LimitsRequest::default()
                }),
                ..UpdateRequest::default()
            },
        )
        .await
        .unwrap();
    assert!(!revoked.limits.background_allowed);
    assert_eq!(
        revoked.background.unwrap().status,
        BackgroundStatus::NotGranted
    );
    let catalog_revoked = node_b.catalog_from_db().await.unwrap();
    assert!(catalog_revoked.plugins[0].triggers.is_empty());

    // Re-allow with `mode = "crash"` -> trips 5-failure circuit breaker (`BackgroundStatus::Failed`, FR-PLUGIN-096).
    node_b
        .update(
            installed.id,
            UpdateRequest {
                settings: Some(
                    json!({ "mode": "crash", "sleep_ms": 10 })
                        .as_object()
                        .unwrap()
                        .clone(),
                ),
                limits: Some(LimitsRequest {
                    background_allowed: Some(true),
                    ..LimitsRequest::default()
                }),
                ..UpdateRequest::default()
            },
        )
        .await
        .unwrap();

    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    loop {
        let view = node_b.installation(installed.id).await.unwrap();
        let bg = view.background.unwrap();
        if bg.status == BackgroundStatus::Failed {
            assert_eq!(bg.restarts, 5);
            assert!(
                bg.last_error
                    .as_deref()
                    .is_some_and(|e| e.contains("intentional crash")),
                "{bg:?}"
            );
            break;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "timed out waiting for circuit breaker; state={bg:?}"
        );
        tokio::time::sleep(Duration::from_millis(25)).await;
    }

    // Switch back to `mode = "normal"` and restart -> clears failure state and resumes running (FR-PLUGIN-096).
    node_b
        .update(
            installed.id,
            UpdateRequest {
                settings: Some(
                    json!({ "mode": "normal", "sleep_ms": 20 })
                        .as_object()
                        .unwrap()
                        .clone(),
                ),
                ..UpdateRequest::default()
            },
        )
        .await
        .unwrap();
    let restarted = node_b.restart_background(installed.id).await.unwrap();
    assert!(restarted.revision > installed.revision);

    let before_restart_events = disp_b.count();
    disp_b
        .wait_for(before_restart_events + 2, Duration::from_secs(3))
        .await;

    let resumed = node_b.installation(installed.id).await.unwrap();
    assert_eq!(
        resumed.background.unwrap().status,
        BackgroundStatus::Running
    );

    sup_b.stop().await;
    let after_stop = node_b.installation(installed.id).await.unwrap();
    assert_eq!(
        after_stop.background.unwrap().status,
        BackgroundStatus::Stopped
    );
}

// FR-PLUGIN-035, FR-PLUGIN-098: plugin-defined `planrs:plugin/validation`
// runs in an offline sandbox before saving on install and settings update,
// surfacing field-scoped problems under `settings.<key>` without mutating state.
#[tokio::test]
async fn plugin_validation_hook_blocks_invalid_settings_on_install_and_update() {
    let world = World::new(true, false);
    let hc_sha = sha256_hex(HEALTHCHECK);
    let hc_sig = sign_artifact(HEALTHCHECK, DEV_SIGNING_KEY).unwrap();
    world
        .transport
        .put("https://plugins.test/healthcheck-0.1.0.wasm", HEALTHCHECK);
    world.serve_index(|idx| {
        idx.plugins.push(IndexPlugin {
            id: "planrs-examples.healthcheck".to_owned(),
            name: "Healthcheck Monitor".to_owned(),
            summary: "Healthcheck monitor".to_owned(),
            publisher: "planrs examples".to_owned(),
            homepage: String::new(),
            license: "MIT".to_owned(),
            public_key: EXAMPLE_KEY.to_owned(),
            icon: None,
            capabilities: vec![
                "automations".to_owned(),
                "background".to_owned(),
                "triggers".to_owned(),
            ],
            versions: vec![IndexVersion {
                version: "0.1.0".to_owned(),
                url: "healthcheck-0.1.0.wasm".to_owned(),
                sha256: hc_sha.clone(),
                size: HEALTHCHECK.len() as u64,
                host: "planrs:plugin@0.1.0".to_owned(),
                signature: hc_sig.clone(),
            }],
        });
    });
    let index = world.add_index().await;

    // Install with invalid comma-separated status codes is refused before saving.
    let err = world
        .plugins
        .install(
            InstallRequest {
                index_id: index.id,
                plugin_id: "planrs-examples.healthcheck".to_owned(),
                version: "0.1.0".to_owned(),
                name: Some("Healthcheck".to_owned()),
                expected_public_key: None,
                settings: json!({ "expected_status": "200, nope" })
                    .as_object()
                    .unwrap()
                    .clone(),
                secrets: BTreeMap::new(),
                grants: None,
                limits: None,
                enabled: true,
            },
            None,
        )
        .await
        .unwrap_err();
    match &err {
        PluginError::Invalid(problems) => {
            assert_eq!(problems.len(), 1, "{problems:?}");
            assert_eq!(problems[0].field, "settings.expected_status");
            assert!(problems[0].message.contains("nope"), "{problems:?}");
        }
        other => panic!("expected Invalid, got {other:?}"),
    }
    assert!(
        world
            .plugins
            .installations()
            .await
            .unwrap()
            .installations
            .is_empty()
    );

    // Valid comma-separated status codes install cleanly.
    let installed = world
        .plugins
        .install(
            InstallRequest {
                index_id: index.id,
                plugin_id: "planrs-examples.healthcheck".to_owned(),
                version: "0.1.0".to_owned(),
                name: Some("Healthcheck".to_owned()),
                expected_public_key: None,
                settings: json!({ "expected_status": "200, 204" })
                    .as_object()
                    .unwrap()
                    .clone(),
                secrets: BTreeMap::new(),
                grants: None,
                limits: None,
                enabled: true,
            },
            None,
        )
        .await
        .unwrap();
    assert_eq!(installed.revision, 1);

    // Updating to an invalid status list is refused without bumping revision.
    let update_err = world
        .plugins
        .update(
            installed.id,
            UpdateRequest {
                settings: Some(
                    json!({ "expected_status": "200, 999" })
                        .as_object()
                        .unwrap()
                        .clone(),
                ),
                ..UpdateRequest::default()
            },
        )
        .await
        .unwrap_err();
    assert_eq!(fields(update_err), ["settings.expected_status"]);
    assert_eq!(
        world
            .plugins
            .installation(installed.id)
            .await
            .unwrap()
            .revision,
        1
    );

    // Updating to valid comma-separated status codes succeeds and bumps revision.
    let updated = world
        .plugins
        .update(
            installed.id,
            UpdateRequest {
                settings: Some(
                    json!({ "expected_status": "200, 201, 204" })
                        .as_object()
                        .unwrap()
                        .clone(),
                ),
                ..UpdateRequest::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(updated.revision, 2);
    assert_eq!(updated.settings["expected_status"], json!("200, 201, 204"));
}
