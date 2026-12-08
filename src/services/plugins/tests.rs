//! The plugin service (`plugins.spec.md`) with the in-memory store, a fake
//! transport serving a signed index of the test plugin, and the example
//! index read from disk. No test reaches the network.

#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests fail loudly")]

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use planrs_plugins::index::{
    INDEX_VERSION, IndexPlugin, IndexVersion, generate_keypair, sign_index,
};
use planrs_plugins::{
    Grant, HttpFailure, HttpRequest, HttpResponse, Index, SecretKey, Transport, TransportLimits,
    sha256_hex,
};
use serde_json::{Value, json};

use super::*;
use crate::adapters::memory::plugins::InMemoryPluginRepository;

/// The test plugin, packed (`make plugins`).
pub(crate) const FIXTURE: &[u8] = include_bytes!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/plugins/fixture/dist/fixture.wasm"
));
pub(crate) const INDEX_URL: &str = "https://plugins.test/index.json";
const FIXTURE_URL: &str = "https://plugins.test/fixture.wasm";
/// The public key of the example index (`plugins/index/README.md`).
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

/// An index of the test plugin whose file has `sha256`.
pub(crate) fn index_bytes(sha256: &str) -> Vec<u8> {
    fixture_index(sha256).to_json()
}

/// [`index_bytes`], before it is written.
fn fixture_index(sha256: &str) -> Index {
    Index {
        version: INDEX_VERSION,
        name: "Test plugins".to_owned(),
        plugins: vec![IndexPlugin {
            id: "planrs-test.fixture".to_owned(),
            name: "Fixture".to_owned(),
            summary: "The test plugin.".to_owned(),
            publisher: "planrs tests".to_owned(),
            homepage: String::new(),
            license: "MIT".to_owned(),
            versions: vec![IndexVersion {
                version: "0.1.0".to_owned(),
                url: "fixture.wasm".to_owned(),
                sha256: sha256.to_owned(),
                size: FIXTURE.len() as u64,
                host: "planrs:plugin@0.1.0".to_owned(),
            }],
        }],
    }
}

struct World {
    plugins: Plugins,
    repository: Arc<InMemoryPluginRepository>,
    transport: Arc<FakeTransport>,
    signing_key: String,
    public_key: String,
    secret_key: Option<String>,
}

impl World {
    /// A server with a signed index of the test plugin at [`INDEX_URL`].
    fn new(with_secret_key: bool, file_indexes: bool) -> Self {
        let transport = Arc::new(FakeTransport::default());
        let (signing_key, public_key) = generate_keypair();
        let index = index_bytes(&sha256_hex(FIXTURE));
        let signature = sign_index(&index, &signing_key).unwrap();
        transport.put(INDEX_URL, index);
        transport.put(&format!("{INDEX_URL}.sig"), signature);
        transport.put(FIXTURE_URL, FIXTURE);
        let secret_key = with_secret_key.then(SecretKey::generate_base64);
        let repository = Arc::new(InMemoryPluginRepository::new());
        let plugins = Self::server(&repository, &transport, secret_key.as_deref(), file_indexes);
        Self {
            plugins,
            repository,
            transport,
            signing_key,
            public_key,
            secret_key,
        }
    }

    /// Serves at [`INDEX_URL`] the test plugin's index as `change` makes
    /// it, signed.
    fn serve_index(&self, change: impl FnOnce(&mut Index)) {
        let mut index = fixture_index(&sha256_hex(FIXTURE));
        change(&mut index);
        let bytes = index.to_json();
        let signature = sign_index(&bytes, &self.signing_key).unwrap();
        self.transport.put(INDEX_URL, bytes);
        self.transport.put(&format!("{INDEX_URL}.sig"), signature);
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
                    public_key: self.public_key.clone(),
                },
                None,
            )
            .await
            .unwrap()
    }

    /// Installs the test plugin as `alias`, with `extra` fields.
    async fn install(
        &self,
        index: &IndexView,
        alias: &str,
        extra: Value,
    ) -> Result<InstallationView, PluginError> {
        let mut request = json!({
            "index_id": index.id,
            "plugin_id": "planrs-test.fixture",
            "version": "0.1.0",
            "alias": alias,
        });
        for (key, value) in extra.as_object().unwrap() {
            request[key] = value.clone();
        }
        self.plugins
            .install(serde_json::from_value(request).unwrap(), None)
            .await
    }

    async fn installed(&self, alias: &str) -> (IndexView, InstallationView) {
        let index = self.add_index().await;
        let installation = self.install(&index, alias, json!({})).await.unwrap();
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
async fn an_index_is_added_only_when_its_signature_verifies() {
    let world = World::new(true, false);
    let add = |public_key: &str| {
        world.plugins.add_index(
            AddIndexRequest {
                url: INDEX_URL.to_owned(),
                public_key: public_key.to_owned(),
            },
            None,
        )
    };

    let (_, other_key) = generate_keypair();
    let refused = problems(add(&other_key).await.unwrap_err());
    assert_eq!(refused[0].field, "public_key");
    assert!(
        refused[0].message.contains("does not verify"),
        "{refused:?}"
    );
    assert_eq!(fields(add("not a key").await.unwrap_err()), ["public_key"]);

    // One byte changed after signing.
    let mut changed = index_bytes(&sha256_hex(FIXTURE));
    let last = changed.len() - 2;
    changed[last] = b' ';
    world.transport.put(INDEX_URL, changed);
    assert_eq!(
        fields(add(&world.public_key).await.unwrap_err()),
        ["public_key"]
    );
    world
        .transport
        .put(INDEX_URL, index_bytes(&sha256_hex(FIXTURE)));

    let added = add(&world.public_key).await.unwrap();
    assert_eq!(added.name, "Test plugins");
    assert_eq!(world.plugins.indexes().await.unwrap(), [added]);
    assert_eq!(fields(add(&world.public_key).await.unwrap_err()), ["url"]);
}

// FR-PLUGIN-003, FR-PLUGIN-010
#[tokio::test]
async fn a_file_index_is_read_only_when_allowed() {
    let url = format!(
        "file://{}/plugins/index/index.json",
        env!("CARGO_MANIFEST_DIR")
    );
    let request = || AddIndexRequest {
        url: url.clone(),
        public_key: EXAMPLE_KEY.to_owned(),
    };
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
        })
        .await
        .unwrap();
    assert_eq!(inspected.problems, Vec::<String>::new());
    assert_eq!(inspected.manifest.unwrap().plugin.name, "Weather");
    assert!(!inspected.functions.is_empty());
    assert!(on.transport.asked().is_empty(), "nothing was downloaded");
}

// FR-PLUGIN-004, FR-PLUGIN-005
#[tokio::test]
async fn the_store_lists_each_plugin_and_the_aliases_installing_it() {
    let world = World::new(true, false);
    let (index, _) = world.installed("fixture").await;

    let store = world.plugins.store().await.unwrap();
    assert_eq!(store.indexes.len(), 1);
    let listed = &store.indexes[0];
    assert_eq!(listed.error, None);
    assert_eq!(listed.plugins[0].id, "planrs-test.fixture");
    assert_eq!(listed.plugins[0].installed, ["fixture"]);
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
async fn an_index_signature_is_read_beside_an_index_url_with_a_query() {
    let world = World::new(true, false);
    let url = format!("{INDEX_URL}?token=abc");
    let signature_url = format!("{INDEX_URL}.sig?token=abc");
    let index = index_bytes(&sha256_hex(FIXTURE));
    world.transport.put(
        &signature_url,
        sign_index(&index, &world.signing_key).unwrap(),
    );
    world.transport.put(&url, index);
    let added = world
        .plugins
        .add_index(
            AddIndexRequest {
                url,
                public_key: world.public_key.clone(),
            },
            None,
        )
        .await
        .unwrap();
    assert_eq!(added.name, "Test plugins");
    assert!(
        world.transport.asked().contains(&signature_url),
        "{:?}",
        world.transport.asked()
    );
}

// FR-PLUGIN-014, FR-PLUGIN-015, FR-PLUGIN-016
#[tokio::test]
async fn installing_checks_the_alias_settings_and_grants() {
    let world = World::new(true, false);
    let (index, installed) = world.installed("fixture").await;
    assert_eq!(installed.limits.memory_mib, 16, "the manifest's request");

    for alias in ["Fixture", "9lives", "a-b", "", &"x".repeat(33)] {
        let error = world.install(&index, alias, json!({})).await.unwrap_err();
        assert_eq!(fields(error), ["alias"], "{alias}");
    }
    for reserved in ["now", "time", "if", "trigger", "contains"] {
        let error = world
            .install(&index, reserved, json!({}))
            .await
            .unwrap_err();
        let found = problems(error);
        assert!(
            found[0].message.contains("reserves"),
            "{reserved}: {found:?}"
        );
    }
    let taken = problems(
        world
            .install(&index, "fixture", json!({}))
            .await
            .unwrap_err(),
    );
    assert!(
        taken[0].message.contains("Another installation"),
        "{taken:?}"
    );

    let error = world
        .install(
            &index,
            "backup",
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
            "backup",
            json!({ "grants": [{ "scheme": "ftp", "host": "x.test" }] }),
        )
        .await
        .unwrap_err();
    assert_eq!(fields(error), ["grants[0]"]);

    let capped = world
        .install(
            &index,
            "backup",
            json!({ "limits": { "memory_mib": 4096, "call_timeout_ms": 1000 } }),
        )
        .await
        .unwrap();
    assert_eq!(capped.limits.memory_mib, Limits::MAX.memory_mib);
    assert_eq!(capped.limits.call_timeout_ms, 1000);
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
        .call("fixture", "leak", Vec::new(), &none())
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
        .call("fixture", "count", Vec::new(), &none())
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
            .call("fixture", "count", Vec::new(), &none())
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
        restarted.call("other", "count", Vec::new(), &none()).await,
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
            .call("fixture", "setting", vec![json!("level")], &none())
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
            .call("fixture", "setting", vec![json!("level")], &none())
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
            .call("fixture", "setting", vec![json!("level")], &none())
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
            .call("fixture", "setting", vec![json!("level")], &none())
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
                .call("fixture", "count", Vec::new(), &from)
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
        .call("fixture", "fail", vec![json!("broken")], &from)
        .await;
    assert!(failed.is_err());
    assert_eq!(
        world
            .plugins
            .call("fixture", "stored", vec![json!("failed")], &from)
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
            .call("fixture", "count", Vec::new(), &from)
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
            "fixture",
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
    let (index, installed) = world.installed("fixture").await;
    world
        .install(&index, "spare", json!({ "enabled": false }))
        .await
        .unwrap();
    let catalog = world.plugins.refresh_catalog().await.unwrap();
    assert_eq!(catalog.plugins.len(), 1);
    let plugin = catalog.plugin("fixture").unwrap();
    assert_eq!(plugin.name, "Fixture");
    assert!(catalog.function("fixture", "count").is_some());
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
            .call("fixture", "count", Vec::new(), &none())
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
            .call("fixture", "count", Vec::new(), &none())
            .await,
        Err("fixture is not installed".to_owned())
    );
    assert!(matches!(
        world.plugins.remove(installed.id).await,
        Err(PluginError::NotFound)
    ));
}
