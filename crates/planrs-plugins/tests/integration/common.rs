//! What the plugin tests share: the packed test plugins, components built
//! from inline WIT, loading a plugin, and a transport that answers without
//! a network.

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Mutex;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use async_trait::async_trait;
use planrs_plugins::manifest::{Manifest, SECTION};
use planrs_plugins::{
    CallContext, Grant, HttpFailure, HttpRequest, HttpResponse, Limits, LoadSpec, Loaded, LogLine,
    Runtime, Transport, TransportLimits,
};
use serde_json::Map;
use wit_component::{ComponentEncoder, StringEncoding, dummy_module, embed_component_metadata};
use wit_parser::{ManglingAndAbi, Resolve};

/// The test plugin, packed (`make plugins`).
pub(crate) const FIXTURE: &[u8] = include_bytes!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../plugins/fixture/dist/fixture.wasm"
));

/// The example weather plugin, packed, as the example index names it.
pub(crate) const WEATHER: &[u8] = include_bytes!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../plugins/index/weather-0.1.0.wasm"
));

/// The example healthcheck monitor plugin, packed (`make plugins`).
pub(crate) const HEALTHCHECK: &[u8] = include_bytes!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../plugins/index/healthcheck-0.1.0.wasm"
));

/// The deterministic background fixture plugin, packed (`make plugins`).
pub(crate) const FIXTURE_BACKGROUND: &[u8] = include_bytes!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../plugins/fixture-background/dist/fixture-background.wasm"
));

/// The host package (`0.1.0`, including background activity support).
pub(crate) const HOST_WIT: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../wit/planrs-plugin/host.wit"
));

/// A manifest with nothing but what it must have.
pub(crate) const MANIFEST: &str = r#"
[plugin]
id = "planrs-test.inline"
name = "Inline"
version = "0.1.0"
host = "planrs:plugin@0.1.0"
"#;

/// A manifest declaring a single persistent background activity.
pub(crate) const MANIFEST_BG: &str = r#"
[plugin]
id = "planrs-test.inline-bg"
name = "Inline Background"
version = "0.1.0"
host = "planrs:plugin@0.1.0"

[sandbox.background]
summary = "Polls an endpoint and emits status changes."
requests_per_minute = 10
events_per_minute = 5
"#;

/// A new, empty directory of this test run.
pub(crate) fn temp_dir(name: &str) -> PathBuf {
    static COUNT: AtomicUsize = AtomicUsize::new(0);
    let dir = std::env::temp_dir().join(format!(
        "planrs-plugins-{name}-{}-{}",
        std::process::id(),
        COUNT.fetch_add(1, Ordering::Relaxed)
    ));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

/// A WIT directory: `world` as its package, the host package and `deps`
/// (`(name, wit)`) as its dependencies.
pub(crate) fn wit_dir(world: &str, deps: &[(&str, &str)]) -> PathBuf {
    let dir = temp_dir("wit");
    std::fs::write(dir.join("world.wit"), world).unwrap();
    for (name, wit) in [("planrs-plugin", HOST_WIT)].iter().chain(deps) {
        let dep = dir.join("deps").join(name);
        std::fs::create_dir_all(&dep).unwrap();
        std::fs::write(dep.join(format!("{name}.wit")), wit).unwrap();
    }
    dir
}

/// A component of the world `plugin` in `world`'s WIT, whose functions all
/// trap.
pub(crate) fn component(world: &str, deps: &[(&str, &str)]) -> Vec<u8> {
    let dir = wit_dir(world, deps);
    let mut resolve = Resolve::default();
    let (package, _) = resolve.push_dir(&dir).unwrap();
    let world = resolve.select_world(&[package], Some("plugin")).unwrap();
    let mut module = dummy_module(&resolve, world, ManglingAndAbi::Standard32);
    embed_component_metadata(&mut module, &resolve, world, StringEncoding::UTF8, false).unwrap();
    ComponentEncoder::default()
        .module(&module)
        .unwrap()
        .validate(true)
        .encode()
        .unwrap()
}

/// `component` with `manifest` in its `planrs-plugin` section, as `pack`
/// writes it but without its checks, so a test can build a file `pack`
/// would refuse.
pub(crate) fn with_manifest(mut component: Vec<u8>, manifest: &str) -> Vec<u8> {
    let data = Manifest::from_toml(manifest).unwrap().to_json();
    let mut body = Vec::new();
    leb128(&mut body, SECTION.len());
    body.extend_from_slice(SECTION.as_bytes());
    body.extend_from_slice(&data);
    component.push(0);
    leb128(&mut component, body.len());
    component.extend_from_slice(&body);
    component
}

fn leb128(out: &mut Vec<u8>, mut value: usize) {
    loop {
        let byte = u8::try_from(value & 0x7f).unwrap();
        value >>= 7;
        if value == 0 {
            out.push(byte);
            return;
        }
        out.push(byte | 0x80);
    }
}

/// The grant of an `https` origin.
pub(crate) fn https(host: &str) -> Grant {
    Grant {
        scheme: "https".to_owned(),
        host: host.to_owned(),
        port: None,
        allow_private: false,
    }
}

/// What to load, with the fixture's defaults.
pub(crate) fn spec(bytes: &[u8]) -> LoadSpec {
    LoadSpec {
        installation_id: "installation-1".to_owned(),
        revision: 1,
        bytes: bytes.into(),
        sha256: None,
        settings: Map::new(),
        secrets: BTreeMap::new(),
        grants: vec![https("api.example.com")],
        limits: Limits::default(),
    }
}

/// The fixture, loaded with `limits`.
pub(crate) async fn fixture(runtime: &Runtime, limits: Limits) -> Loaded {
    runtime
        .load(LoadSpec {
            limits,
            ..spec(FIXTURE)
        })
        .await
        .unwrap()
}

/// A transport that answers every request with `status` and `body` after
/// `delay`, keeping each request and how many were in flight at once.
pub(crate) struct FakeTransport {
    pub(crate) status: u16,
    pub(crate) body: Vec<u8>,
    pub(crate) delay: Duration,
    pub(crate) seen: Mutex<Vec<HttpRequest>>,
    in_flight: AtomicUsize,
    pub(crate) most_in_flight: AtomicUsize,
}

impl FakeTransport {
    pub(crate) fn new(status: u16, body: &str) -> Self {
        Self {
            status,
            body: body.as_bytes().to_vec(),
            delay: Duration::ZERO,
            seen: Mutex::new(Vec::new()),
            in_flight: AtomicUsize::new(0),
            most_in_flight: AtomicUsize::new(0),
        }
    }

    pub(crate) fn requests(&self) -> Vec<HttpRequest> {
        self.seen.lock().unwrap().clone()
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
        self.seen.lock().unwrap().push(request);
        let now = self.in_flight.fetch_add(1, Ordering::SeqCst) + 1;
        self.most_in_flight.fetch_max(now, Ordering::SeqCst);
        tokio::time::sleep(self.delay).await;
        self.in_flight.fetch_sub(1, Ordering::SeqCst);
        Ok(HttpResponse {
            status: self.status,
            headers: vec![("content-type".to_owned(), "application/json".to_owned())],
            body: self.body.clone(),
        })
    }
}

/// A call context with an empty store and `transport`.
pub(crate) fn context(transport: std::sync::Arc<dyn Transport>) -> CallContext {
    CallContext {
        storage: BTreeMap::new(),
        transport,
    }
}

/// A call context with an empty store and a transport answering `200 {}`.
pub(crate) fn quiet() -> CallContext {
    context(std::sync::Arc::new(FakeTransport::new(200, "{}")))
}

/// The messages of log lines.
pub(crate) fn messages(logs: &[LogLine]) -> Vec<String> {
    logs.iter().map(|line| line.message.clone()).collect()
}
