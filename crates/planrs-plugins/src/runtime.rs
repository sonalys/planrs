//! The sandbox (DR-0072, DR-0093, FR-PLUGIN-021, FR-PLUGIN-050–057,
//! FR-PLUGIN-061, FR-PLUGIN-090–095, NFR-PLUGIN-001, NFR-PLUGIN-003).
//!
//! One [`Runtime`] per server: a Wasmtime engine with epoch interruption,
//! a thread that advances its epoch, and a limit on how many on-demand calls
//! run at once. [`Runtime::load`] turns an installation into a [`Loaded`]
//! plugin, step by step, naming the step that failed. [`Loaded::call`] runs
//! one function in a fresh instance, and [`Loaded::run_background`] runs the
//! installation's single persistent `background.run` activity in a dedicated
//! long-lived sandboxed instance. Nothing a plugin does fails more than its
//! own call or background activity.

mod host;

use std::collections::{BTreeMap, BTreeSet};
use std::fmt;
use std::panic::AssertUnwindSafe;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

use futures_util::FutureExt as _;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use tokio::sync::{Semaphore, watch};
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
use crate::inspect::{Inspected, inspect_steps, sha256_hex};
use crate::manifest::{
    Manifest, SandboxRequest, SettingKind, SettingProblem, check_settings, settings_with_defaults,
};
use crate::shape::Signature;
use crate::transport::{NoNetwork, Transport};
use crate::value;

/// How often the engine's epoch advances; a call's or background turn's time
/// is checked this often while it runs.
const EPOCH_TICK: Duration = Duration::from_millis(10);
/// The most on-demand plugin calls run at once on a server (FR-PLUGIN-055).
pub const MAX_CONCURRENT_CALLS: usize = 8;
/// Maximum time a plugin's `validation.validate-settings` hook may take
/// (`FR-PLUGIN-035`).
pub const VALIDATION_TIMEOUT: Duration = Duration::from_secs(5);
/// The longest loading an installation may take (FR-PLUGIN-021).
pub const LOAD_TIMEOUT: Duration = Duration::from_secs(60);
/// Why a load that panicked failed (FR-PLUGIN-021).
pub const STOPPED_WHILE_LOADING: &str = "The plugin stopped unexpectedly while loading.";
/// The most bytes a plugin may hand the server at once (NFR-PLUGIN-001):
/// the arguments of one host call (`http.send`'s headers and body, a
/// `storage.set`, or a trigger payload) or the answer of the function called.
pub const HOSTCALL_FUEL: usize = 4 * 1024 * 1024;
/// Default per-request HTTP timeout in milliseconds (`FR-PLUGIN-103`).
pub const DEFAULT_REQUEST_TIMEOUT_MS: u64 = 5_000;
/// Default rolling HTTP request limit per minute for a background activity
/// (`FR-PLUGIN-092`).
pub const DEFAULT_BACKGROUND_REQUESTS_PER_MINUTE: u32 = 30;
/// Default rolling trigger event limit per minute for a background activity
/// (`FR-PLUGIN-092`).
pub const DEFAULT_BACKGROUND_EVENTS_PER_MINUTE: u32 = 30;
/// Maximum rolling HTTP request limit per minute for a background activity
/// (`FR-PLUGIN-092`, `FR-PLUGIN-103`).
pub const MAX_BACKGROUND_REQUESTS_PER_MINUTE: u32 = 300;
/// Maximum rolling trigger event limit per minute for a background activity
/// (`FR-PLUGIN-092`, `FR-PLUGIN-103`).
pub const MAX_BACKGROUND_EVENTS_PER_MINUTE: u32 = 300;
/// Default minimum cooperative sleep interval in production (`NFR-PLUGIN-003`).
pub const DEFAULT_MIN_BACKGROUND_SLEEP: Duration = Duration::from_millis(100);

fn default_request_timeout_ms() -> u64 {
    DEFAULT_REQUEST_TIMEOUT_MS
}

/// An installation's sandbox limits (FR-PLUGIN-052–056, FR-PLUGIN-092, FR-PLUGIN-103).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Limits {
    pub memory_mib: u32,
    pub call_timeout_ms: u64,
    /// Per-request outbound HTTP timeout in milliseconds (`FR-PLUGIN-103`).
    #[serde(default = "default_request_timeout_ms")]
    pub request_timeout_ms: u64,
    pub requests_per_call: u32,
    pub storage_bytes: u64,
    /// Whether the administrator allows this installation to run its declared
    /// persistent background activity (`FR-PLUGIN-092`).
    pub background_allowed: bool,
    /// Rolling HTTP requests per minute allowed inside the background activity.
    pub background_requests_per_minute: u32,
    /// Rolling trigger events per minute allowed from the background activity.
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
    /// The least an administrator may set (`FR-PLUGIN-103`).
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

    /// The most an administrator may set (`FR-PLUGIN-103`).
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

    /// Each limit within what the server allows (`Limits::MIN`..=`Limits::MAX`).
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

    /// The limits a manifest asks for, the defaults where it asks for none,
    /// clamped.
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

/// The step of loading that failed (FR-PLUGIN-021).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LoadStep {
    /// The file is missing, or its SHA-256 is not the installation's.
    File,
    /// The manifest is missing or unreadable, or needs another host.
    Manifest,
    /// A function's or trigger's types do not map, or the exports are not a
    /// plugin's.
    Types,
    /// The settings do not fit the manifest.
    Settings,
    /// A secret cannot be decrypted (the server decrypts before loading),
    /// or is not one of the manifest's.
    Secrets,
    /// Wasmtime cannot compile the component.
    Compile,
    /// The component imports something the host does not provide.
    Link,
    /// Instantiating it failed.
    Start,
    /// Loading took longer than [`LOAD_TIMEOUT`].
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

/// Why an installation did not load: the step and the reason, with its
/// secrets replaced.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("{step}: {message}")]
pub struct LoadError {
    pub step: LoadStep,
    pub message: String,
}

/// Why the runtime could not start.
#[derive(Debug, thiserror::Error)]
pub enum RuntimeError {
    #[error("the WebAssembly engine cannot start: {0}")]
    Engine(String),
    #[error("the epoch thread cannot start: {0}")]
    Thread(#[from] std::io::Error),
}

/// An installation to load.
#[derive(Debug, Clone)]
pub struct LoadSpec {
    pub installation_id: String,
    pub revision: i64,
    /// The plugin file.
    pub bytes: Arc<[u8]>,
    /// The SHA-256 the installation recorded, checked when given.
    pub sha256: Option<String>,
    /// The settings (not the secrets), as saved; defaults are applied.
    pub settings: Map<String, Value>,
    /// The secrets, decrypted, by key.
    pub secrets: BTreeMap<String, String>,
    pub grants: Vec<Grant>,
    pub limits: Limits,
}

/// What a call is given besides its arguments.
#[derive(Clone)]
pub struct CallContext {
    /// The installation's store as it is now.
    pub storage: BTreeMap<String, Vec<u8>>,
    /// Where its web requests go.
    pub transport: Arc<dyn Transport>,
}

/// Who wrote a log line.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LogSource {
    /// The plugin: `log`, standard output and error.
    Plugin,
    /// The server, about the plugin.
    Host,
}

/// How much a log line matters.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LogLevel {
    Debug,
    Info,
    Warn,
    Error,
}

/// One line of an installation's log, its secrets already replaced.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LogLine {
    pub level: LogLevel,
    pub source: LogSource,
    pub message: String,
}

/// How a call ended.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CallOutcome {
    /// Its value as JSON, or why it failed (secrets replaced).
    pub answer: Result<Value, String>,
    /// Its log lines, capped (FR-PLUGIN-061).
    pub logs: Vec<LogLine>,
    /// The whole new store, when the call succeeded and changed it
    /// (FR-PLUGIN-057).
    pub storage: Option<BTreeMap<String, Vec<u8>>>,
    pub duration: Duration,
    /// The web requests it tried to send.
    pub requests: u32,
}

/// One deduplicated active trigger subscription given to a plugin's persistent
/// background activity via `planrs:plugin/background.subscriptions`
/// (`DR-0093`, `FR-PLUGIN-099`).
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub struct TriggerSubscription {
    /// Automation trigger name (`snake_case`, e.g. `health_changed`).
    pub trigger: String,
    /// Canonical JSON object mapping each trigger input parameter (`snake_case`)
    /// to its evaluated value (e.g. `{"target":"https://example.com"}`).
    pub inputs_json: String,
}

/// One typed trigger event emitted by a plugin's persistent background
/// activity (`DR-0093`, `FR-PLUGIN-090`, `FR-PLUGIN-095`, `FR-PLUGIN-099`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EmittedTrigger {
    /// Automation trigger name (`snake_case`, e.g. `health_changed`).
    pub trigger: String,
    /// Canonical JSON object of the trigger's declared input parameters
    /// (`"{}"` for 0-input triggers).
    pub inputs_json: String,
    /// Typed record payload as JSON (`snake_case` keys).
    pub payload: Value,
}

/// Live async host bridge given to a running persistent background activity
/// (`FR-PLUGIN-095`, `FR-PLUGIN-099`).
#[async_trait::async_trait]
pub trait BackgroundHost: Send + Sync {
    async fn storage_get(&self, key: &str) -> Option<Vec<u8>>;
    async fn storage_set(&self, key: String, value: Vec<u8>, quota: u64) -> Result<(), (u64, u64)>;
    async fn storage_remove(&self, key: &str);
    async fn storage_keys(&self) -> Vec<String>;
    async fn log_line(&self, line: LogLine);
    async fn emit_trigger(&self, event: EmittedTrigger);
    /// Returns the deduplicated active trigger subscriptions for this
    /// installation across enabled automations (`FR-PLUGIN-099`).
    async fn subscriptions(&self) -> Vec<TriggerSubscription> {
        Vec::new()
    }
}

/// How a persistent background activity run ended (`FR-PLUGIN-096`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BackgroundExit {
    /// Exited cleanly after the host requested shutdown.
    Stopped,
    /// Returned `Ok(())` on its own before shutdown was requested.
    Completed,
    /// Returned `Err(msg)` or trapped (memory, CPU turn timeout, panic);
    /// secrets already redacted.
    Failed(String),
}

/// The server's plugin runtime.
pub struct Runtime {
    engine: Engine,
    permits: Arc<Semaphore>,
}

impl fmt::Debug for Runtime {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.debug_struct("Runtime").finish_non_exhaustive()
    }
}

impl Runtime {
    /// Starts the engine and its epoch thread.
    pub fn new() -> Result<Self, RuntimeError> {
        let mut config = Config::new();
        config.epoch_interruption(true);
        config.wasm_component_model(true);
        let engine =
            Engine::new(&config).map_err(|error| RuntimeError::Engine(error.to_string()))?;

        // The thread ends once the engine and everything compiled with it
        // are dropped.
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

        Ok(Self {
            engine,
            permits: Arc::new(Semaphore::new(MAX_CONCURRENT_CALLS)),
        })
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

    /// Loads an installation (FR-PLUGIN-021): checks the file, reads its
    /// manifest and types, checks its settings and secrets, compiles,
    /// links, and instantiates it once without calling anything, all within
    /// [`LOAD_TIMEOUT`].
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
        if let Some(expected) = &spec.sha256 {
            let bytes = spec.bytes.clone();
            let actual = tokio::task::spawn_blocking(move || sha256_hex(&bytes))
                .await
                .map_err(|_| stopped(LoadStep::File))?;
            if !actual.eq_ignore_ascii_case(expected) {
                return Err(fail(
                    LoadStep::File,
                    format!("The file's SHA-256 is {actual}, not the installation's {expected}."),
                ));
            }
        }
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

        let engine = self.engine.clone();
        let bytes = spec.bytes.clone();
        let component = tokio::task::spawn_blocking(move || Component::new(&engine, &bytes))
            .await
            .map_err(|_| stopped(LoadStep::Compile))?
            .map_err(|error| fail(LoadStep::Compile, format!("{error:#}")))?;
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

    /// Validates candidate settings and secrets against a component's optional
    /// `planrs:plugin/validation@0.1.0` export in a pure, offline, read-only
    /// sandbox (`FR-PLUGIN-035`). Returns an empty list immediately without
    /// compiling when the component does not export `validation`.
    pub async fn validate_settings(
        &self,
        bytes: Vec<u8>,
        settings: Map<String, Value>,
        secrets: BTreeMap<String, String>,
        limits: Limits,
    ) -> Result<Vec<SettingProblem>, String> {
        let secret_list = secret_values(&secrets);
        let inspected = tokio::task::spawn_blocking(move || {
            let inspected = inspect_steps(&bytes);
            (inspected, bytes)
        })
        .await
        .map_err(|_| STOPPED_WHILE_LOADING.to_owned())?;
        let (inspected, bytes) = inspected;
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
        let engine = self.engine.clone();
        let component = tokio::task::spawn_blocking(move || Component::new(&engine, &bytes))
            .await
            .map_err(|_| STOPPED_WHILE_LOADING.to_owned())?
            .map_err(|error| {
                format!("The plugin could not be compiled for validation: {error:#}")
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

/// A load that panicked at `step`.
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

/// What `config.get` gives for each setting, defaults included; a secret
/// reads as text.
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

/// An installation ready to be called (and optionally run its single
/// persistent background activity).
pub struct Loaded {
    installation_id: String,
    revision: i64,
    inspected: Inspected,
    pre: InstancePre<CallState>,
    /// The functions by automation name.
    exports: BTreeMap<String, (Signature, ComponentExportIndex)>,
    /// The single exported `background.run` entrypoint, if declared.
    background_export: Option<ComponentExportIndex>,
    /// The optional exported `planrs:plugin/validation.validate-settings`
    /// entrypoint (`FR-PLUGIN-035`).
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

/// How a run in a store ended, before its answer is read.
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

    /// The file's SHA-256, manifest, typed functions, and typed triggers.
    pub fn inspected(&self) -> &Inspected {
        &self.inspected
    }

    /// Whether this loaded plugin exports a persistent background activity.
    pub const fn has_background(&self) -> bool {
        self.background_export.is_some()
    }

    /// Whether this loaded plugin exports `planrs:plugin/validation@0.1.0`.
    pub const fn has_validation(&self) -> bool {
        self.validation_export.is_some()
    }

    /// Validates candidate settings and secrets using this installation's
    /// already-compiled component in a pure, offline, read-only sandbox
    /// (`FR-PLUGIN-035`).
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

    /// A store for one ephemeral call.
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

    /// A store for the single persistent background activity (`FR-PLUGIN-095`,
    /// `NFR-PLUGIN-003`).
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

    /// Instantiates the plugin once without calling anything (the load's
    /// `start` step).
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

    /// Runs the plugin's single persistent background activity (`background.run`)
    /// until `stop` becomes `true`, the plugin returns, or it traps
    /// (`FR-PLUGIN-094`, `FR-PLUGIN-095`, `NFR-PLUGIN-001`, `NFR-PLUGIN-003`).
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
            // Sender dropped: stop the activity cleanly.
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

    /// Calls the function `function` (its automation name) with `args`
    /// (FR-PLUGIN-050–057). Never panics and never fails the server: every
    /// trap, limit, or timeout is the call's error (NFR-PLUGIN-001).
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

    /// Why a run failed, as a writer reads it.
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

    /// Why a background activity run failed.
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

/// Executes `planrs:plugin/validation.validate-settings` in an offline,
/// read-only sandbox (`FR-PLUGIN-035`, `FR-PLUGIN-034`, `NFR-PLUGIN-001`):
/// no network grants, no persisted storage writes, no background/trigger
/// hostcalls, bounded memory and timeout, and secret-redacted messages.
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

/// Builds a locked-down WASI context (no args, env, directories, or sockets;
/// empty stdin; stdout/stderr captured; `FR-PLUGIN-051`).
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
