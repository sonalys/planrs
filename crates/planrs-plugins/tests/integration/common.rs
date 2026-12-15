use std::collections::BTreeMap;
use std::io::ErrorKind;
use std::ops::Deref;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use async_trait::async_trait;
use planrs_plugins::manifest::{Manifest, SECTION};
use planrs_plugins::{
    CallContext, Grant, HttpFailure, HttpRequest, HttpResponse, Limits, LoadSpec, Loaded, LogLine,
    Runtime, Transport, TransportLimits,
};
use serde_json::Map;
use wit_component::{ComponentEncoder, StringEncoding, dummy_module, embed_component_metadata};
use wit_parser::{ManglingAndAbi, Resolve};
pub(crate) const FIXTURE: &[u8] = include_bytes!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../plugins/fixture/dist/fixture.wasm"
));
pub(crate) const WEATHER: &[u8] = include_bytes!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../plugins/index/weather-0.1.0.wasm"
));
pub(crate) const HEALTHCHECK: &[u8] = include_bytes!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../plugins/index/healthcheck-0.1.0.wasm"
));
pub(crate) const FIXTURE_BACKGROUND: &[u8] = include_bytes!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../plugins/fixture-background/dist/fixture-background.wasm"
));
pub(crate) const HOST_WIT: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../wit/planrs-plugin/host.wit"
));
pub(crate) const MANIFEST: &str = r#"
[plugin]
id = "planrs-test.inline"
name = "Inline"
version = "0.1.0"
host = "planrs:plugin@0.1.0"
"#;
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
pub(crate) struct TempDir(PathBuf);

impl TempDir {
    fn new(name: &str) -> Self {
        static COUNT: AtomicUsize = AtomicUsize::new(0);
        let root = std::env::temp_dir();
        std::fs::create_dir_all(&root).unwrap();
        let pid = std::process::id();
        loop {
            let nanos = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos();
            let seq = COUNT.fetch_add(1, Ordering::Relaxed);
            let dir = root.join(format!("planrs-plugins-{name}-{pid}-{nanos}-{seq}"));
            match std::fs::create_dir(&dir) {
                Ok(()) => return Self(dir),
                Err(err) if err.kind() == ErrorKind::AlreadyExists => {}
                Err(err) => panic!("failed to create {}: {err}", dir.display()),
            }
        }
    }
}

impl Deref for TempDir {
    type Target = Path;

    fn deref(&self) -> &Self::Target {
        &self.0
    }
}

impl AsRef<Path> for TempDir {
    fn as_ref(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

pub(crate) fn wit_dir(world: &str, deps: &[(&str, &str)]) -> TempDir {
    let dir = TempDir::new("wit");
    std::fs::write(dir.join("world.wit"), world).unwrap();
    for (name, wit) in [("planrs-plugin", HOST_WIT)].iter().chain(deps) {
        let dep = dir.join("deps").join(name);
        std::fs::create_dir_all(&dep).unwrap();
        std::fs::write(dep.join(format!("{name}.wit")), wit).unwrap();
    }
    dir
}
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
pub(crate) fn https(host: &str) -> Grant {
    Grant {
        scheme: "https".to_owned(),
        host: host.to_owned(),
        port: None,
        allow_private: false,
    }
}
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
pub(crate) fn shared_runtime() -> &'static Runtime {
    static RUNTIME: OnceLock<Runtime> = OnceLock::new();
    RUNTIME.get_or_init(|| Runtime::new().unwrap())
}

pub(crate) async fn default_fixture() -> &'static Loaded {
    static LOADED: tokio::sync::OnceCell<Loaded> = tokio::sync::OnceCell::const_new();
    LOADED
        .get_or_init(|| async { fixture(shared_runtime(), Limits::default()).await })
        .await
}

pub(crate) async fn fixture(runtime: &Runtime, limits: Limits) -> Loaded {
    runtime
        .load(LoadSpec {
            limits,
            ..spec(FIXTURE)
        })
        .await
        .unwrap()
}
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
pub(crate) fn context(transport: std::sync::Arc<dyn Transport>) -> CallContext {
    CallContext {
        storage: BTreeMap::new(),
        transport,
    }
}
pub(crate) fn quiet() -> CallContext {
    context(std::sync::Arc::new(FakeTransport::new(200, "{}")))
}
pub(crate) fn messages(logs: &[LogLine]) -> Vec<String> {
    logs.iter().map(|line| line.message.clone()).collect()
}

#[test]
fn temp_dir_cleans_up_on_drop() {
    let dir = TempDir::new("cleanup");
    let path = dir.to_path_buf();
    std::fs::write(path.join("probe"), b"ok").unwrap();
    assert!(path.exists());
    drop(dir);
    assert!(!path.exists());
}
