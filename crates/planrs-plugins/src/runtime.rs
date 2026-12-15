mod host;

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fmt;
use std::panic::AssertUnwindSafe;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock, PoisonError};
use std::time::{Duration, Instant};

use futures_util::FutureExt as _;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use sha2::{Digest as _, Sha256};
use tokio::sync::{Mutex as AsyncMutex, Semaphore, watch};
use wasmtime::component::{
    Component, ComponentExportIndex, HasSelf, InstancePre, Linker, ResourceTable, Val,
};
use wasmtime::{Config, Engine, Store, Trap, UpdateDeadline};
use wasmtime_wasi::WasiCtx;

use self::host::{
    BackgroundRuntime, CallRecord, CallState, Captured, ConfigValue, ConfigValues, LogBook,
    MemoryLimiter, Network, RollingWindow, SharedRecord, Storage, add_background_to_linker,
    add_triggers_to_linker,
};
use crate::egress::Grant;
use crate::inspect::{Inspected, inspect_steps};
use crate::manifest::{
    Manifest, SandboxRequest, SettingKind, SettingProblem, check_settings, settings_with_defaults,
};
use crate::shape::Signature;
use crate::transport::{NoNetwork, Transport};
use crate::value;
const EPOCH_TICK: Duration = Duration::from_millis(10);
const COMPONENT_CACHE_CAPACITY: usize = 64;
pub const MAX_CONCURRENT_CALLS: usize = 8;
pub const VALIDATION_TIMEOUT: Duration = Duration::from_secs(5);
pub const LOAD_TIMEOUT: Duration = Duration::from_secs(60);
pub const STOPPED_WHILE_LOADING: &str = "The plugin stopped unexpectedly while loading.";
pub const HOSTCALL_FUEL: usize = 4 * 1024 * 1024;
pub const DEFAULT_REQUEST_TIMEOUT_MS: u64 = 5_000;
pub const DEFAULT_BACKGROUND_REQUESTS_PER_MINUTE: u32 = 30;
pub const DEFAULT_BACKGROUND_EVENTS_PER_MINUTE: u32 = 30;
pub const MAX_BACKGROUND_REQUESTS_PER_MINUTE: u32 = 300;
pub const MAX_BACKGROUND_EVENTS_PER_MINUTE: u32 = 300;
pub const DEFAULT_MIN_BACKGROUND_SLEEP: Duration = Duration::from_millis(100);

fn default_request_timeout_ms() -> u64 {
    DEFAULT_REQUEST_TIMEOUT_MS
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Limits {
    pub memory_mib: u32,
    pub call_timeout_ms: u64,
    #[serde(default = "default_request_timeout_ms")]
    pub request_timeout_ms: u64,
    pub requests_per_call: u32,
    pub storage_bytes: u64,
    pub background_allowed: bool,
    pub background_requests_per_minute: u32,
    pub background_events_per_minute: u32,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            memory_mib: 32,
            call_timeout_ms: 10_000,
            request_timeout_ms: DEFAULT_REQUEST_TIMEOUT_MS,
            requests_per_call: 4,
            storage_bytes: 64 * 1024,
            background_allowed: false,
            background_requests_per_minute: DEFAULT_BACKGROUND_REQUESTS_PER_MINUTE,
            background_events_per_minute: DEFAULT_BACKGROUND_EVENTS_PER_MINUTE,
        }
    }
}

impl Limits {
    pub const MIN: Self = Self {
        memory_mib: 1,
        call_timeout_ms: 100,
        request_timeout_ms: 100,
        requests_per_call: 0,
        storage_bytes: 0,
        background_allowed: false,
        background_requests_per_minute: 0,
        background_events_per_minute: 0,
    };
    pub const MAX: Self = Self {
        memory_mib: 256,
        call_timeout_ms: 60_000,
        request_timeout_ms: 30_000,
        requests_per_call: 32,
        storage_bytes: 10 * 1024 * 1024,
        background_allowed: true,
        background_requests_per_minute: MAX_BACKGROUND_REQUESTS_PER_MINUTE,
        background_events_per_minute: MAX_BACKGROUND_EVENTS_PER_MINUTE,
    };
    #[must_use]
    pub fn clamped(self) -> Self {
        Self {
            memory_mib: self
                .memory_mib
                .clamp(Self::MIN.memory_mib, Self::MAX.memory_mib),
            call_timeout_ms: self
                .call_timeout_ms
                .clamp(Self::MIN.call_timeout_ms, Self::MAX.call_timeout_ms),
            request_timeout_ms: self
                .request_timeout_ms
                .clamp(Self::MIN.request_timeout_ms, Self::MAX.request_timeout_ms),
            requests_per_call: self
                .requests_per_call
                .clamp(Self::MIN.requests_per_call, Self::MAX.requests_per_call),
            storage_bytes: self
                .storage_bytes
                .clamp(Self::MIN.storage_bytes, Self::MAX.storage_bytes),
            background_allowed: self.background_allowed,
            background_requests_per_minute: self.background_requests_per_minute.clamp(
                Self::MIN.background_requests_per_minute,
                Self::MAX.background_requests_per_minute,
            ),
            background_events_per_minute: self.background_events_per_minute.clamp(
                Self::MIN.background_events_per_minute,
                Self::MAX.background_events_per_minute,
            ),
        }
    }
    pub fn from_request(request: &SandboxRequest) -> Self {
        let defaults = Self::default();
        let bg = request.background.as_ref();
        Self {
            memory_mib: request.memory_mib.unwrap_or(defaults.memory_mib),
            call_timeout_ms: request.call_timeout_ms.unwrap_or(defaults.call_timeout_ms),
            request_timeout_ms: request
                .request_timeout_ms
                .unwrap_or(defaults.request_timeout_ms),
            requests_per_call: request
                .requests_per_call
                .unwrap_or(defaults.requests_per_call),
            storage_bytes: request.storage_bytes.unwrap_or(defaults.storage_bytes),
            background_allowed: bg.is_some(),
            background_requests_per_minute: bg
                .and_then(|bg| bg.requests_per_minute)
                .unwrap_or(defaults.background_requests_per_minute),
            background_events_per_minute: bg
                .and_then(|bg| bg.events_per_minute)
                .unwrap_or(defaults.background_events_per_minute),
        }
        .clamped()
    }

    fn call_timeout(self) -> Duration {
        Duration::from_millis(self.call_timeout_ms)
    }

    fn request_timeout(self) -> Duration {
        Duration::from_millis(self.request_timeout_ms)
    }
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LoadStep {
    File,
    Manifest,
    Types,
    Settings,
    Secrets,
    Compile,
    Link,
    Start,
    Timeout,
}

impl LoadStep {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::File => "file",
            Self::Manifest => "manifest",
            Self::Types => "types",
            Self::Settings => "settings",
            Self::Secrets => "secrets",
            Self::Compile => "compile",
            Self::Link => "link",
            Self::Start => "start",
            Self::Timeout => "timeout",
        }
    }
}

impl fmt::Display for LoadStep {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(self.as_str())
    }
}
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("{step}: {message}")]
pub struct LoadError {
    pub step: LoadStep,
    pub message: String,
}
#[derive(Debug, thiserror::Error)]
pub enum RuntimeError {
    #[error("the WebAssembly engine cannot start: {0}")]
    Engine(String),
    #[error("the epoch thread cannot start: {0}")]
    Thread(#[from] std::io::Error),
}
#[derive(Debug, Clone)]
pub struct LoadSpec {
    pub installation_id: String,
    pub revision: i64,
    pub bytes: Arc<[u8]>,
    pub sha256: Option<String>,
    pub settings: Map<String, Value>,
    pub secrets: BTreeMap<String, String>,
    pub grants: Vec<Grant>,
    pub limits: Limits,
}
#[derive(Clone)]
pub struct CallContext {
    pub storage: BTreeMap<String, Vec<u8>>,
    pub transport: Arc<dyn Transport>,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LogSource {
    Plugin,
    Host,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LogLevel {
    Debug,
    Info,
    Warn,
    Error,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LogLine {
    pub level: LogLevel,
    pub source: LogSource,
    pub message: String,
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CallOutcome {
    pub answer: Result<Value, String>,
    pub logs: Vec<LogLine>,
    pub storage: Option<BTreeMap<String, Vec<u8>>>,
    pub duration: Duration,
    pub requests: u32,
}
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub struct TriggerSubscription {
    pub trigger: String,
    pub inputs_json: String,
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EmittedTrigger {
    pub trigger: String,
    pub inputs_json: String,
    pub payload: Value,
}
#[async_trait::async_trait]
pub trait BackgroundHost: Send + Sync {
    async fn storage_get(&self, key: &str) -> Option<Vec<u8>>;
    async fn storage_set(&self, key: String, value: Vec<u8>, quota: u64) -> Result<(), (u64, u64)>;
    async fn storage_remove(&self, key: &str);
    async fn storage_keys(&self) -> Vec<String>;
    async fn log_line(&self, line: LogLine);
    async fn emit_trigger(&self, event: EmittedTrigger);
    async fn subscriptions(&self) -> Vec<TriggerSubscription> {
        Vec::new()
    }
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BackgroundExit {
    Stopped,
    Completed,
    Failed(String),
}
struct ComponentCacheEntry {
    component: Component,
    last_used: u64,
}

struct InFlightEntry {
    lock: Arc<AsyncMutex<()>>,
    waiters: usize,
}

#[derive(Default)]
struct ComponentCache {
    entries: HashMap<[u8; 32], ComponentCacheEntry>,
    in_flight: HashMap<[u8; 32], InFlightEntry>,
    clock: u64,
}

impl ComponentCache {
    fn get(&mut self, key: &[u8; 32]) -> Option<Component> {
        self.clock = self.clock.wrapping_add(1);
        let tick = self.clock;
        self.entries.get_mut(key).map(|entry| {
            entry.last_used = tick;
            entry.component.clone()
        })
    }

    fn insert(&mut self, key: [u8; 32], component: Component, capacity: usize) {
        if capacity == 0 {
            return;
        }
        self.clock = self.clock.wrapping_add(1);
        let tick = self.clock;
        if let Some(entry) = self.entries.get_mut(&key) {
            entry.component = component;
            entry.last_used = tick;
            return;
        }
        while self.entries.len() >= capacity {
            let Some(oldest_key) = self
                .entries
                .iter()
                .min_by_key(|(_, entry)| entry.last_used)
                .map(|(&key, _)| key)
            else {
                break;
            };
            self.entries.remove(&oldest_key);
        }
        self.entries.insert(
            key,
            ComponentCacheEntry {
                component,
                last_used: tick,
            },
        );
    }
}

struct InFlightGuard {
    cache: Arc<Mutex<ComponentCache>>,
    key: [u8; 32],
    lock: Arc<AsyncMutex<()>>,
}

impl Drop for InFlightGuard {
    fn drop(&mut self) {
        let mut cache = self.cache.lock().unwrap_or_else(PoisonError::into_inner);
        let remove = if let Some(entry) = cache.in_flight.get_mut(&self.key)
            && Arc::ptr_eq(&entry.lock, &self.lock)
        {
            entry.waiters = entry.waiters.saturating_sub(1);
            entry.waiters == 0
        } else {
            false
        };
        if remove {
            cache.in_flight.remove(&self.key);
        }
    }
}

struct SharedEngine {
    engine: Engine,
    components: Arc<Mutex<ComponentCache>>,
}

static SHARED_ENGINE: OnceLock<Arc<SharedEngine>> = OnceLock::new();
static SHARED_ENGINE_INIT: Mutex<()> = Mutex::new(());

fn shared_engine() -> Result<Arc<SharedEngine>, RuntimeError> {
    if let Some(shared) = SHARED_ENGINE.get() {
        return Ok(Arc::clone(shared));
    }
    let _init_guard = SHARED_ENGINE_INIT
        .lock()
        .unwrap_or_else(PoisonError::into_inner);
    if let Some(shared) = SHARED_ENGINE.get() {
        return Ok(Arc::clone(shared));
    }
    let mut config = Config::new();
    config.epoch_interruption(true);
    config.wasm_component_model(true);
    let engine = Engine::new(&config).map_err(|error| RuntimeError::Engine(error.to_string()))?;
    let weak = engine.weak();
    std::thread::Builder::new()
        .name("planrs-plugin-epoch".to_owned())
        .spawn(move || {
            while let Some(engine) = weak.upgrade() {
                engine.increment_epoch();
                drop(engine);
                std::thread::sleep(EPOCH_TICK);
            }
        })?;
    let shared = Arc::new(SharedEngine {
        engine,
        components: Arc::new(Mutex::new(ComponentCache::default())),
    });
    let _ = SHARED_ENGINE.set(Arc::clone(&shared));
    Ok(shared)
}

fn sha256_digest(bytes: &[u8]) -> [u8; 32] {
    Sha256::digest(bytes).into()
}

enum CompileFailure {
    Join,
    Compile(wasmtime::Error),
}

pub struct Runtime {
    engine: Engine,
    components: Arc<Mutex<ComponentCache>>,
    permits: Arc<Semaphore>,
}

impl fmt::Debug for Runtime {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.debug_struct("Runtime").finish_non_exhaustive()
    }
}

impl Runtime {
    pub fn new() -> Result<Self, RuntimeError> {
        let shared = shared_engine()?;
        Ok(Self {
            engine: shared.engine.clone(),
            components: Arc::clone(&shared.components),
            permits: Arc::new(Semaphore::new(MAX_CONCURRENT_CALLS)),
        })
    }

    async fn compile_component(
        &self,
        bytes: Arc<[u8]>,
        digest: Option<[u8; 32]>,
    ) -> Result<Component, CompileFailure> {
        let key = if let Some(digest) = digest {
            digest
        } else {
            let bytes_for_hash = Arc::clone(&bytes);
            tokio::task::spawn_blocking(move || sha256_digest(&bytes_for_hash))
                .await
                .map_err(|_| CompileFailure::Join)?
        };
        let flight = {
            let mut cache = self
                .components
                .lock()
                .unwrap_or_else(PoisonError::into_inner);
            if let Some(component) = cache.get(&key) {
                return Ok(component);
            }
            let entry = cache.in_flight.entry(key).or_insert_with(|| InFlightEntry {
                lock: Arc::new(AsyncMutex::new(())),
                waiters: 0,
            });
            entry.waiters += 1;
            InFlightGuard {
                cache: Arc::clone(&self.components),
                key,
                lock: Arc::clone(&entry.lock),
            }
        };
        let _flight_guard = flight.lock.lock().await;
        {
            let mut cache = self
                .components
                .lock()
                .unwrap_or_else(PoisonError::into_inner);
            if let Some(component) = cache.get(&key) {
                return Ok(component);
            }
        }
        let engine = self.engine.clone();
        let component = tokio::task::spawn_blocking(move || Component::new(&engine, &bytes))
            .await
            .map_err(|_| CompileFailure::Join)?
            .map_err(CompileFailure::Compile)?;
        {
            let mut cache = self
                .components
                .lock()
                .unwrap_or_else(PoisonError::into_inner);
            cache.insert(key, component.clone(), COMPONENT_CACHE_CAPACITY);
        }
        Ok(component)
    }

    fn build_linker(&self, inspected: &Inspected) -> Result<Linker<CallState>, LoadError> {
        let fail = |error: wasmtime::Error| LoadError {
            step: LoadStep::Link,
            message: format!("{error:#}"),
        };
        let mut linker = Linker::<CallState>::new(&self.engine);
        wasmtime_wasi::p2::add_to_linker_async(&mut linker).map_err(&fail)?;
        host::bindings::Imports::add_to_linker::<_, HasSelf<_>>(&mut linker, |state| state)
            .map_err(&fail)?;
        add_background_to_linker(&mut linker).map_err(&fail)?;
        add_triggers_to_linker(&mut linker, &inspected.trigger_signatures).map_err(fail)?;
        Ok(linker)
    }
    pub async fn load(&self, spec: LoadSpec) -> Result<Loaded, LoadError> {
        let secrets = secret_values(&spec.secrets);
        let steps = AssertUnwindSafe(self.load_steps(spec))
            .catch_unwind()
            .map(|ended| ended.unwrap_or_else(|_| Err(stopped(LoadStep::Start))));
        tokio::time::timeout(LOAD_TIMEOUT, steps)
            .await
            .unwrap_or_else(|_| {
                Err(LoadError {
                    step: LoadStep::Timeout,
                    message: format!(
                        "Loading took longer than {} seconds.",
                        LOAD_TIMEOUT.as_secs()
                    ),
                })
            })
            .map_err(|error| LoadError {
                step: error.step,
                message: crate::secrets::redact(&error.message, &secrets),
            })
    }

    async fn load_steps(&self, spec: LoadSpec) -> Result<Loaded, LoadError> {
        let fail = |step, message: String| LoadError { step, message };
        let digest = if let Some(expected) = &spec.sha256 {
            let bytes = spec.bytes.clone();
            let (digest, actual) = tokio::task::spawn_blocking(move || {
                let digest = sha256_digest(&bytes);
                let hex = sha256_hex_from_digest(&digest);
                (digest, hex)
            })
            .await
            .map_err(|_| stopped(LoadStep::File))?;
            if !actual.eq_ignore_ascii_case(expected) {
                return Err(fail(
                    LoadStep::File,
                    format!("The file's SHA-256 is {actual}, not the installation's {expected}."),
                ));
            }
            Some(digest)
        } else {
            None
        };
        let bytes = spec.bytes.clone();
        let inspected = tokio::task::spawn_blocking(move || inspect_steps(&bytes))
            .await
            .map_err(|_| stopped(LoadStep::Types))?;
        let inspected = inspected.map_err(|problems| {
            let step = problems
                .first()
                .map_or(LoadStep::Types, |problem| problem.step);
            let message = problems
                .into_iter()
                .filter(|problem| problem.step == step)
                .map(|problem| problem.message)
                .collect::<Vec<_>>()
                .join(" ");
            fail(step, message)
        })?;
        let manifest = &inspected.manifest;

        let secrets_set = spec.secrets.keys().cloned().collect::<BTreeSet<_>>();
        let (secret_problems, setting_problems): (Vec<_>, Vec<_>) =
            check_settings(manifest, &spec.settings, &secrets_set)
                .into_iter()
                .partition(|problem| {
                    secrets_set.contains(&problem.key)
                        || manifest
                            .setting(&problem.key)
                            .is_some_and(|setting| setting.kind == SettingKind::Secret)
                });
        if !setting_problems.is_empty() {
            return Err(fail(LoadStep::Settings, join_problems(&setting_problems)));
        }
        if !secret_problems.is_empty() {
            return Err(fail(LoadStep::Secrets, join_problems(&secret_problems)));
        }
        let config = Arc::new(config_values(manifest, &spec.settings, &spec.secrets));

        let component = self
            .compile_component(spec.bytes.clone(), digest)
            .await
            .map_err(|error| match error {
                CompileFailure::Join => stopped(LoadStep::Compile),
                CompileFailure::Compile(error) => fail(LoadStep::Compile, format!("{error:#}")),
            })?;
        let linker = self.build_linker(&inspected)?;
        let pre = std::panic::catch_unwind(AssertUnwindSafe(|| linker.instantiate_pre(&component)))
            .map_err(|_| stopped(LoadStep::Link))?
            .map_err(|error| fail(LoadStep::Link, format!("{error:#}")))?;

        let mut exports = BTreeMap::new();
        for signature in &inspected.signatures {
            let index = component
                .get_export_index(None, &signature.interface)
                .and_then(|interface| {
                    component.get_export_index(Some(&interface), &signature.wit_name)
                })
                .ok_or_else(|| {
                    fail(
                        LoadStep::Link,
                        format!("The function `{}` is not exported.", signature.wit_name),
                    )
                })?;
            exports.insert(signature.name.clone(), (signature.clone(), index));
        }

        let background_export = match &inspected.background_interface {
            Some(interface_name) => {
                let index = component
                    .get_export_index(None, interface_name)
                    .and_then(|interface| component.get_export_index(Some(&interface), "run"))
                    .ok_or_else(|| {
                        fail(
                            LoadStep::Link,
                            format!(
                                "The background entrypoint `run` on `{interface_name}` is not exported."
                            ),
                        )
                    })?;
                Some(index)
            }
            None => None,
        };

        let validation_export = match &inspected.validation_interface {
            Some(interface_name) => {
                let index = component
                    .get_export_index(None, interface_name)
                    .and_then(|interface| {
                        component.get_export_index(Some(&interface), "validate-settings")
                    })
                    .ok_or_else(|| {
                        fail(
                            LoadStep::Link,
                            format!(
                                "The validation entrypoint `validate-settings` on `{interface_name}` is not exported."
                            ),
                        )
                    })?;
                Some(index)
            }
            None => None,
        };

        let loaded = Loaded {
            installation_id: spec.installation_id,
            revision: spec.revision,
            inspected,
            pre,
            exports,
            background_export,
            validation_export,
            config,
            secrets: secret_values(&spec.secrets),
            grants: spec.grants.into(),
            limits: spec.limits.clamped(),
            permits: self.permits.clone(),
        };
        loaded
            .start()
            .await
            .map_err(|message| fail(LoadStep::Start, message))?;
        if loaded.validation_export.is_some() {
            let validation_problems = loaded
                .validate_settings(&spec.settings, &spec.secrets)
                .await
                .map_err(|message| fail(LoadStep::Settings, message))?;
            if !validation_problems.is_empty() {
                return Err(fail(
                    LoadStep::Settings,
                    join_problems(&validation_problems),
                ));
            }
        }
        Ok(loaded)
    }
    pub async fn validate_settings(
        &self,
        bytes: Vec<u8>,
        settings: Map<String, Value>,
        secrets: BTreeMap<String, String>,
        limits: Limits,
    ) -> Result<Vec<SettingProblem>, String> {
        let secret_list = secret_values(&secrets);
        let bytes: Arc<[u8]> = bytes.into();
        let bytes_for_inspect = Arc::clone(&bytes);
        let (inspected, digest) = tokio::task::spawn_blocking(move || {
            let digest = sha256_digest(&bytes_for_inspect);
            let inspected = inspect_steps(&bytes_for_inspect);
            (inspected, digest)
        })
        .await
        .map_err(|_| STOPPED_WHILE_LOADING.to_owned())?;
        let inspected = inspected.map_err(|problems| {
            problems
                .into_iter()
                .map(|problem| problem.message)
                .collect::<Vec<_>>()
                .join(" ")
        })?;
        let Some(interface_name) = inspected.validation_interface.clone() else {
            return Ok(Vec::new());
        };
        let component = self
            .compile_component(bytes, Some(digest))
            .await
            .map_err(|error| match error {
                CompileFailure::Join => STOPPED_WHILE_LOADING.to_owned(),
                CompileFailure::Compile(error) => {
                    format!("The plugin could not be compiled for validation: {error:#}")
                }
            })?;
        let linker = self
            .build_linker(&inspected)
            .map_err(|error| error.message)?;
        let pre = std::panic::catch_unwind(AssertUnwindSafe(|| linker.instantiate_pre(&component)))
            .map_err(|_| STOPPED_WHILE_LOADING.to_owned())?
            .map_err(|error| format!("The plugin could not be linked for validation: {error:#}"))?;
        let index = component
            .get_export_index(None, &interface_name)
            .and_then(|interface| component.get_export_index(Some(&interface), "validate-settings"))
            .ok_or_else(|| {
                format!(
                    "The validation entrypoint `validate-settings` on `{interface_name}` is not exported."
                )
            })?;
        let config = Arc::new(config_values(&inspected.manifest, &settings, &secrets));
        run_validation_call(
            &pre,
            index,
            config,
            secret_list,
            limits.clamped(),
            &self.permits,
        )
        .await
    }
}
fn sha256_hex_from_digest(digest: &[u8; 32]) -> String {
    use std::fmt::Write as _;
    let mut hex = String::with_capacity(64);
    for byte in digest {
        let _ = write!(hex, "{byte:02x}");
    }
    hex
}

fn stopped(step: LoadStep) -> LoadError {
    LoadError {
        step,
        message: STOPPED_WHILE_LOADING.to_owned(),
    }
}

fn join_problems(problems: &[SettingProblem]) -> String {
    problems
        .iter()
        .map(|problem| {
            if problem.key.is_empty() {
                problem.message.clone()
            } else {
                format!("`{}`: {}", problem.key, problem.message)
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

fn secret_values(secrets: &BTreeMap<String, String>) -> Arc<[String]> {
    secrets.values().cloned().collect()
}
fn config_values(
    manifest: &Manifest,
    settings: &Map<String, Value>,
    secrets: &BTreeMap<String, String>,
) -> ConfigValues {
    let settings = settings_with_defaults(manifest, settings);
    let mut values = ConfigValues::new();
    for setting in &manifest.config {
        let key = &setting.key;
        let value = match setting.kind {
            SettingKind::Secret => secrets.get(key).cloned().map(ConfigValue::Text),
            SettingKind::Text | SettingKind::Link | SettingKind::Choice => settings
                .get(key)
                .and_then(Value::as_str)
                .map(|text| ConfigValue::Text(text.to_owned())),
            SettingKind::Integer => settings
                .get(key)
                .and_then(Value::as_i64)
                .map(ConfigValue::Integer),
            SettingKind::Number => settings
                .get(key)
                .and_then(Value::as_f64)
                .map(ConfigValue::Number),
            SettingKind::Boolean => settings
                .get(key)
                .and_then(Value::as_bool)
                .map(ConfigValue::Boolean),
            SettingKind::Texts => settings.get(key).and_then(Value::as_array).map(|items| {
                ConfigValue::Texts(
                    items
                        .iter()
                        .filter_map(Value::as_str)
                        .map(str::to_owned)
                        .collect(),
                )
            }),
        };
        if let Some(value) = value {
            values.insert(key.clone(), value);
        }
    }
    values
}
pub struct Loaded {
    installation_id: String,
    revision: i64,
    inspected: Inspected,
    pre: InstancePre<CallState>,
    exports: BTreeMap<String, (Signature, ComponentExportIndex)>,
    background_export: Option<ComponentExportIndex>,
    validation_export: Option<ComponentExportIndex>,
    config: Arc<ConfigValues>,
    secrets: Arc<[String]>,
    grants: Arc<[Grant]>,
    limits: Limits,
    permits: Arc<Semaphore>,
}

impl fmt::Debug for Loaded {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("Loaded")
            .field("installation_id", &self.installation_id)
            .field("revision", &self.revision)
            .field("plugin", &self.inspected.manifest.plugin.id)
            .field("has_background", &self.background_export.is_some())
            .field("limits", &self.limits)
            .finish_non_exhaustive()
    }
}
enum Ended {
    Returned(Vec<Val>),
    Failed(wasmtime::Error),
}

impl Loaded {
    pub fn installation_id(&self) -> &str {
        &self.installation_id
    }

    pub fn revision(&self) -> i64 {
        self.revision
    }
    pub fn inspected(&self) -> &Inspected {
        &self.inspected
    }
    pub const fn has_background(&self) -> bool {
        self.background_export.is_some()
    }
    pub const fn has_validation(&self) -> bool {
        self.validation_export.is_some()
    }
    pub async fn validate_settings(
        &self,
        settings: &Map<String, Value>,
        secrets: &BTreeMap<String, String>,
    ) -> Result<Vec<SettingProblem>, String> {
        let Some(index) = self.validation_export else {
            return Ok(Vec::new());
        };
        let config = Arc::new(config_values(&self.inspected.manifest, settings, secrets));
        let secret_list = secret_values(secrets);
        run_validation_call(
            &self.pre,
            index,
            config,
            secret_list,
            self.limits,
            &self.permits,
        )
        .await
    }

    pub fn limits(&self) -> Limits {
        self.limits
    }

    pub fn grants(&self) -> &[Grant] {
        &self.grants
    }
    fn store(
        &self,
        storage: BTreeMap<String, Vec<u8>>,
        transport: Arc<dyn Transport>,
        deadline: Instant,
        record: SharedRecord,
        stdout: &Captured,
        stderr: &Captured,
    ) -> Store<CallState> {
        let wasi = locked_wasi(stdout, stderr);
        let memory_bytes =
            usize::try_from(u64::from(self.limits.memory_mib) * 1024 * 1024).unwrap_or(usize::MAX);
        let state = CallState {
            wasi,
            table: ResourceTable::new(),
            limiter: MemoryLimiter::new(memory_bytes),
            config: self.config.clone(),
            storage: Storage::new(storage, self.limits.storage_bytes),
            network: Network {
                transport,
                grants: self.grants.clone(),
                requests_per_call: self.limits.requests_per_call,
                deadline,
                request_timeout: self.limits.request_timeout(),
            },
            record,
            background: None,
        };
        let mut store = Store::new(self.pre.engine(), state);
        store.limiter(|state| &mut state.limiter);
        store.set_hostcall_fuel(HOSTCALL_FUEL);
        store.set_epoch_deadline(1);
        store.epoch_deadline_callback(move |_| {
            if Instant::now() >= deadline {
                Ok(UpdateDeadline::Interrupt)
            } else {
                Ok(UpdateDeadline::Yield(1))
            }
        });
        store
    }
    fn background_store(
        &self,
        transport: Arc<dyn Transport>,
        host: Arc<dyn BackgroundHost>,
        stop_rx: watch::Receiver<bool>,
        stop_flag: Arc<AtomicBool>,
        min_sleep: Duration,
    ) -> Store<CallState> {
        let (stdout, stderr) = (Captured::default(), Captured::default());
        let wasi = locked_wasi(&stdout, &stderr);
        let memory_bytes =
            usize::try_from(u64::from(self.limits.memory_mib) * 1024 * 1024).unwrap_or(usize::MAX);
        let call_timeout = self.limits.call_timeout();
        let turn_deadline = Arc::new(Mutex::new(Instant::now() + call_timeout));
        let deadline_for_epoch = Arc::clone(&turn_deadline);
        let stop_for_epoch = Arc::clone(&stop_flag);
        let record = Arc::new(Mutex::new(CallRecord {
            logs: LogBook::new(self.secrets.clone()),
            requests: 0,
        }));
        let state = CallState {
            wasi,
            table: ResourceTable::new(),
            limiter: MemoryLimiter::new(memory_bytes),
            config: self.config.clone(),
            storage: Storage::new(BTreeMap::new(), self.limits.storage_bytes),
            network: Network {
                transport,
                grants: self.grants.clone(),
                requests_per_call: self.limits.requests_per_call,
                deadline: Instant::now() + call_timeout,
                request_timeout: self.limits.request_timeout(),
            },
            record,
            background: Some(BackgroundRuntime {
                host,
                secrets: self.secrets.clone(),
                stop_flag,
                stop_rx,
                turn_deadline,
                call_timeout,
                min_sleep,
                http_window: RollingWindow::new(
                    self.limits.background_requests_per_minute as usize,
                ),
                event_window: RollingWindow::new(self.limits.background_events_per_minute as usize),
                log_window: RollingWindow::new(host::MAX_CALL_LINES),
                stdout,
                stderr,
            }),
        };
        let mut store = Store::new(self.pre.engine(), state);
        store.limiter(|state| &mut state.limiter);
        store.set_hostcall_fuel(HOSTCALL_FUEL);
        store.set_epoch_deadline(1);
        store.epoch_deadline_callback(move |_| {
            if stop_for_epoch.load(Ordering::Relaxed) {
                return Ok(UpdateDeadline::Interrupt);
            }
            let deadline = *deadline_for_epoch
                .lock()
                .unwrap_or_else(PoisonError::into_inner);
            if Instant::now() >= deadline {
                Ok(UpdateDeadline::Interrupt)
            } else {
                Ok(UpdateDeadline::Yield(1))
            }
        });
        store
    }
    async fn start(&self) -> Result<(), String> {
        let deadline = Instant::now() + self.limits.call_timeout();
        let record = Arc::new(Mutex::new(CallRecord {
            logs: LogBook::new(self.secrets.clone()),
            requests: 0,
        }));
        let (stdout, stderr) = (Captured::default(), Captured::default());
        let mut store = self.store(
            BTreeMap::new(),
            Arc::new(NoNetwork),
            deadline,
            record,
            &stdout,
            &stderr,
        );
        let instantiated = tokio::time::timeout(
            self.limits.call_timeout(),
            self.pre.instantiate_async(&mut store),
        )
        .await;
        match instantiated {
            Ok(Ok(_)) => Ok(()),
            Ok(Err(error)) => Err(self.failure(&error, store.data().limiter.exceeded)),
            Err(_) => Err(self.timed_out()),
        }
    }
    pub async fn run_background(
        &self,
        transport: Arc<dyn Transport>,
        host: Arc<dyn BackgroundHost>,
        stop: watch::Receiver<bool>,
        min_sleep: Duration,
    ) -> BackgroundExit {
        let Some(index) = self.background_export else {
            return BackgroundExit::Failed(
                "This plugin does not export a background activity.".to_owned(),
            );
        };
        let secrets = self.secrets.clone();
        let outcome =
            AssertUnwindSafe(self.run_background_inner(index, transport, host, stop, min_sleep))
                .catch_unwind()
                .await;
        match outcome {
            Ok(exit) => exit,
            Err(_) => BackgroundExit::Failed(crate::secrets::redact(
                "The plugin background activity stopped unexpectedly.",
                &secrets,
            )),
        }
    }

    async fn run_background_inner(
        &self,
        index: ComponentExportIndex,
        transport: Arc<dyn Transport>,
        host: Arc<dyn BackgroundHost>,
        stop: watch::Receiver<bool>,
        min_sleep: Duration,
    ) -> BackgroundExit {
        if *stop.borrow() {
            return BackgroundExit::Stopped;
        }
        let stop_flag = Arc::new(AtomicBool::new(false));
        let stop_flag_watch = Arc::clone(&stop_flag);
        let mut stop_for_task = stop.clone();
        let watcher = tokio::spawn(async move {
            if *stop_for_task.borrow() {
                stop_flag_watch.store(true, Ordering::Relaxed);
                return;
            }
            while stop_for_task.changed().await.is_ok() {
                if *stop_for_task.borrow() {
                    stop_flag_watch.store(true, Ordering::Relaxed);
                    return;
                }
            }
            stop_flag_watch.store(true, Ordering::Relaxed);
        });

        let mut store = self.background_store(
            transport,
            host,
            stop.clone(),
            Arc::clone(&stop_flag),
            min_sleep,
        );

        let ended = match self.pre.instantiate_async(&mut store).await {
            Ok(instance) => match instance.get_func(&mut store, index) {
                Some(func) => {
                    let mut results = vec![Val::Bool(false); func.ty(&store).results().len()];
                    match func.call_async(&mut store, &[], &mut results).await {
                        Ok(()) => Ended::Returned(results),
                        Err(error) => Ended::Failed(error),
                    }
                }
                None => Ended::Failed(wasmtime::Error::msg(
                    "the background `run` entrypoint is not exported",
                )),
            },
            Err(error) => Ended::Failed(error),
        };
        watcher.abort();

        let mut state = store.into_data();
        if let Some(bg) = state.background.as_mut() {
            bg.drain_stdio().await;
        }
        let stopping = stop_flag.load(Ordering::Relaxed) || *stop.borrow();
        let _ = stop.has_changed();
        match ended {
            Ended::Returned(results) => match value::background_result(&results) {
                Ok(()) => {
                    if stopping {
                        BackgroundExit::Stopped
                    } else {
                        BackgroundExit::Completed
                    }
                }
                Err(why) => {
                    if stopping {
                        BackgroundExit::Stopped
                    } else {
                        BackgroundExit::Failed(crate::secrets::redact(&why, &self.secrets))
                    }
                }
            },
            Ended::Failed(error) => {
                if stopping && matches!(error.downcast_ref::<Trap>(), Some(Trap::Interrupt)) {
                    BackgroundExit::Stopped
                } else {
                    let msg = self.background_failure(&error, state.limiter.exceeded);
                    BackgroundExit::Failed(crate::secrets::redact(&msg, &self.secrets))
                }
            }
        }
    }
    pub async fn call(&self, function: &str, args: Vec<Value>, ctx: CallContext) -> CallOutcome {
        let started = Instant::now();
        let deadline = started + self.limits.call_timeout();
        let record: SharedRecord = Arc::new(Mutex::new(CallRecord {
            logs: LogBook::new(self.secrets.clone()),
            requests: 0,
        }));
        let (stdout, stderr) = (Captured::default(), Captured::default());

        let (answer, storage) = self
            .run(function, &args, ctx, deadline, &record, &stdout, &stderr)
            .await;

        let mut call = record.lock().unwrap_or_else(PoisonError::into_inner);
        stdout.drain_into(&mut call.logs, LogLevel::Info, "standard output");
        stderr.drain_into(&mut call.logs, LogLevel::Warn, "standard error");
        let answer = answer.map_err(|why| {
            call.logs.push(LogLevel::Error, LogSource::Host, &why);
            call.logs.redact(&why)
        });
        let requests = call.requests;
        let logs = std::mem::replace(&mut call.logs, LogBook::new(Arc::from([]))).finish();
        drop(call);
        CallOutcome {
            storage: storage.filter(|_| answer.is_ok()),
            answer,
            logs,
            duration: started.elapsed(),
            requests,
        }
    }

    #[expect(
        clippy::too_many_arguments,
        reason = "one call's pieces, kept apart for the caller"
    )]
    async fn run(
        &self,
        function: &str,
        args: &[Value],
        ctx: CallContext,
        deadline: Instant,
        record: &SharedRecord,
        stdout: &Captured,
        stderr: &Captured,
    ) -> (Result<Value, String>, Option<BTreeMap<String, Vec<u8>>>) {
        let Some((signature, index)) = self.exports.get(function) else {
            return (
                Err(format!("The plugin has no function `{function}`.")),
                None,
            );
        };
        let params = match value::arguments(&signature.params, args) {
            Ok(params) => params,
            Err(why) => return (Err(why), None),
        };
        let tokio_deadline = tokio::time::Instant::from_std(deadline);
        let Ok(Ok(_permit)) =
            tokio::time::timeout_at(tokio_deadline, self.permits.clone().acquire_owned()).await
        else {
            return (Err(self.timed_out()), None);
        };

        let mut store = self.store(
            ctx.storage,
            ctx.transport,
            deadline,
            record.clone(),
            stdout,
            stderr,
        );
        let run = async {
            let ended = match self.pre.instantiate_async(&mut store).await {
                Ok(instance) => match instance.get_func(&mut store, index) {
                    Some(func) => {
                        let mut results = vec![Val::Bool(false); func.ty(&store).results().len()];
                        match func.call_async(&mut store, &params, &mut results).await {
                            Ok(()) => Ended::Returned(results),
                            Err(error) => Ended::Failed(error),
                        }
                    }
                    None => Ended::Failed(wasmtime::Error::msg("the function is not exported")),
                },
                Err(error) => Ended::Failed(error),
            };
            (ended, store.into_data())
        };
        match tokio::time::timeout_at(tokio_deadline, run).await {
            Err(_) => (Err(self.timed_out()), None),
            Ok((Ended::Failed(error), state)) => {
                (Err(self.failure(&error, state.limiter.exceeded)), None)
            }
            Ok((Ended::Returned(results), state)) => {
                let answer = value::answer(&signature.returns, &results);
                let storage = state.storage.changed.then_some(state.storage.entries);
                (answer, storage)
            }
        }
    }

    fn timed_out(&self) -> String {
        format!(
            "The call took longer than its limit of {} ms.",
            self.limits.call_timeout_ms
        )
    }
    fn failure(&self, error: &wasmtime::Error, memory_exceeded: bool) -> String {
        if memory_exceeded {
            return format!(
                "The call used more memory than its limit of {} MiB.",
                self.limits.memory_mib
            );
        }
        match error.downcast_ref::<Trap>() {
            Some(Trap::Interrupt) => self.timed_out(),
            Some(Trap::HostcallFuelExhausted) => format!(
                "The plugin handed the server more than {} MiB at once.",
                HOSTCALL_FUEL / (1024 * 1024)
            ),
            Some(trap) => format!("The plugin failed: {trap}."),
            None => format!("The plugin failed: {error}."),
        }
    }
    fn background_failure(&self, error: &wasmtime::Error, memory_exceeded: bool) -> String {
        if memory_exceeded {
            return format!(
                "The background activity used more memory than its limit of {} MiB.",
                self.limits.memory_mib
            );
        }
        match error.downcast_ref::<Trap>() {
            Some(Trap::Interrupt) => format!(
                "The background activity ran longer than {} ms without sleeping or yielding.",
                self.limits.call_timeout_ms
            ),
            Some(Trap::HostcallFuelExhausted) => format!(
                "The background activity handed the server more than {} MiB at once.",
                HOSTCALL_FUEL / (1024 * 1024)
            ),
            Some(trap) => format!("The background activity failed: {trap}."),
            None => format!("The background activity failed: {error}."),
        }
    }
}
async fn run_validation_call(
    pre: &InstancePre<CallState>,
    index: ComponentExportIndex,
    config: Arc<ConfigValues>,
    secrets: Arc<[String]>,
    limits: Limits,
    permits: &Arc<Semaphore>,
) -> Result<Vec<SettingProblem>, String> {
    let timeout = limits.call_timeout().min(VALIDATION_TIMEOUT);
    let started = Instant::now();
    let deadline = started + timeout;
    let tokio_deadline = tokio::time::Instant::from_std(deadline);
    let Ok(Ok(_permit)) =
        tokio::time::timeout_at(tokio_deadline, permits.clone().acquire_owned()).await
    else {
        return Err(format!(
            "Settings validation took longer than its limit of {} ms.",
            timeout.as_millis()
        ));
    };

    let secrets_for_panic = Arc::clone(&secrets);
    let outcome = AssertUnwindSafe(async move {
        let (stdout, stderr) = (Captured::default(), Captured::default());
        let wasi = locked_wasi(&stdout, &stderr);
        let memory_bytes =
            usize::try_from(u64::from(limits.memory_mib) * 1024 * 1024).unwrap_or(usize::MAX);
        let record = Arc::new(Mutex::new(CallRecord {
            logs: LogBook::new(Arc::clone(&secrets)),
            requests: 0,
        }));
        let state = CallState {
            wasi,
            table: ResourceTable::new(),
            limiter: MemoryLimiter::new(memory_bytes),
            config,
            storage: Storage::new(BTreeMap::new(), limits.storage_bytes),
            network: Network {
                transport: Arc::new(NoNetwork),
                grants: Arc::from([]),
                requests_per_call: 0,
                deadline,
                request_timeout: timeout,
            },
            record,
            background: None,
        };
        let mut store = Store::new(pre.engine(), state);
        store.limiter(|state| &mut state.limiter);
        store.set_hostcall_fuel(HOSTCALL_FUEL);
        store.set_epoch_deadline(1);
        store.epoch_deadline_callback(move |_| {
            if Instant::now() >= deadline {
                Ok(UpdateDeadline::Interrupt)
            } else {
                Ok(UpdateDeadline::Yield(1))
            }
        });

        let run = async {
            let ended = match pre.instantiate_async(&mut store).await {
                Ok(instance) => match instance.get_func(&mut store, index) {
                    Some(func) => {
                        let mut results = vec![Val::Bool(false); func.ty(&store).results().len()];
                        match func.call_async(&mut store, &[], &mut results).await {
                            Ok(()) => Ended::Returned(results),
                            Err(error) => Ended::Failed(error),
                        }
                    }
                    None => Ended::Failed(wasmtime::Error::msg(
                        "the validation function `validate-settings` is not exported",
                    )),
                },
                Err(error) => Ended::Failed(error),
            };
            (ended, store.into_data())
        };
        match tokio::time::timeout_at(tokio_deadline, run).await {
            Err(_) => Err(format!(
                "Settings validation took longer than its limit of {} ms.",
                timeout.as_millis()
            )),
            Ok((Ended::Failed(error), state)) => {
                let message = if state.limiter.exceeded {
                    format!(
                        "Settings validation used more memory than its limit of {} MiB.",
                        limits.memory_mib
                    )
                } else {
                    match error.downcast_ref::<Trap>() {
                        Some(Trap::Interrupt) => format!(
                            "Settings validation took longer than its limit of {} ms.",
                            timeout.as_millis()
                        ),
                        Some(Trap::HostcallFuelExhausted) => format!(
                            "Settings validation handed the server more than {} MiB at once.",
                            HOSTCALL_FUEL / (1024 * 1024)
                        ),
                        Some(trap) => format!("Settings validation failed: {trap}."),
                        None => format!("Settings validation failed: {error}."),
                    }
                };
                Err(crate::secrets::redact(&message, &secrets))
            }
            Ok((Ended::Returned(results), _state)) => value::validation_result(&results)
                .map(|problems| {
                    problems
                        .into_iter()
                        .map(|problem| SettingProblem {
                            key: problem.key,
                            message: crate::secrets::redact(&problem.message, &secrets),
                        })
                        .collect()
                })
                .map_err(|why| crate::secrets::redact(&why, &secrets)),
        }
    })
    .catch_unwind()
    .await;

    match outcome {
        Ok(result) => result,
        Err(_) => Err(crate::secrets::redact(
            "Plugin settings validation stopped unexpectedly.",
            &secrets_for_panic,
        )),
    }
}
fn locked_wasi(stdout: &Captured, stderr: &Captured) -> WasiCtx {
    WasiCtx::builder()
        .stdout(stdout.clone())
        .stderr(stderr.clone())
        .allow_tcp(false)
        .allow_udp(false)
        .allow_ip_name_lookup(false)
        .socket_addr_check(|_, _| Box::pin(async { false }))
        .build()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn component_cache_bounds_entries_by_lru() {
        let shared = shared_engine().unwrap();
        let dummy_wasm = wat::parse_str("(component)").unwrap();
        let component = Component::new(&shared.engine, &dummy_wasm).unwrap();
        let mut cache = ComponentCache::default();
        let k1 = [1u8; 32];
        let k2 = [2u8; 32];
        let k3 = [3u8; 32];
        cache.insert(k1, component.clone(), 2);
        cache.insert(k2, component.clone(), 2);
        assert!(cache.get(&k1).is_some());
        cache.insert(k3, component, 2);
        assert_eq!(cache.entries.len(), 2);
        assert!(cache.get(&k1).is_some());
        assert!(cache.get(&k3).is_some());
        assert!(cache.get(&k2).is_none());
    }

    #[test]
    fn in_flight_guard_evicts_by_waiter_count_not_arc_strong_count() {
        let cache = Arc::new(Mutex::new(ComponentCache::default()));
        let key = [7u8; 32];
        let acquire = || {
            let mut guard = cache.lock().unwrap();
            let entry = guard.in_flight.entry(key).or_insert_with(|| InFlightEntry {
                lock: Arc::new(AsyncMutex::new(())),
                waiters: 0,
            });
            entry.waiters += 1;
            InFlightGuard {
                cache: Arc::clone(&cache),
                key,
                lock: Arc::clone(&entry.lock),
            }
        };
        let first = acquire();
        let second = acquire();
        let external_arc_ref = Arc::clone(&first.lock);
        assert!(Arc::ptr_eq(&first.lock, &second.lock));
        assert_eq!(cache.lock().unwrap().in_flight.len(), 1);
        drop(first);
        assert_eq!(cache.lock().unwrap().in_flight.len(), 1);
        drop(second);
        assert_eq!(cache.lock().unwrap().in_flight.len(), 0);
        drop(external_arc_ref);
    }
}
