//! The sandbox (DR-0072, FR-PLUGIN-021, FR-PLUGIN-050–057, FR-PLUGIN-061,
//! NFR-PLUGIN-001).
//!
//! One [`Runtime`] per server: a Wasmtime engine with epoch interruption,
//! a thread that advances its epoch, the linker of what a plugin may import,
//! and a limit on how many calls run at once. [`Runtime::load`] turns an
//! installation into a [`Loaded`] plugin, step by step, naming the step that
//! failed. [`Loaded::call`] runs one function in a new instance, with its
//! memory, time, request, and storage limits, and gives back its answer, its
//! log lines, and its new store. Nothing a plugin does fails more than its
//! own call.

mod host;

use std::collections::{BTreeMap, BTreeSet};
use std::fmt;
use std::panic::AssertUnwindSafe;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

use futures_util::FutureExt as _;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use tokio::sync::Semaphore;
use wasmtime::component::{
    Component, ComponentExportIndex, HasSelf, InstancePre, Linker, ResourceTable, Val,
};
use wasmtime::{Config, Engine, Store, Trap, UpdateDeadline};
use wasmtime_wasi::WasiCtx;

use self::host::bindings::planrs::plugin::config::Value as ConfigValue;
use self::host::{
    CallRecord, CallState, Captured, ConfigValues, LogBook, MemoryLimiter, Network, SharedRecord,
    Storage,
};
use crate::egress::Grant;
use crate::inspect::{Inspected, inspect_steps, sha256_hex};
use crate::manifest::{
    Manifest, SandboxRequest, SettingKind, check_settings, settings_with_defaults,
};
use crate::shape::Signature;
use crate::transport::{NoNetwork, Transport};
use crate::value;

/// How often the engine's epoch advances; a call's time is checked this
/// often while it runs.
const EPOCH_TICK: Duration = Duration::from_millis(10);
/// The most plugin calls run at once on a server (FR-PLUGIN-055).
pub const MAX_CONCURRENT_CALLS: usize = 8;
/// The longest loading an installation may take (FR-PLUGIN-021).
pub const LOAD_TIMEOUT: Duration = Duration::from_secs(60);
/// Why a load that panicked failed (FR-PLUGIN-021).
pub const STOPPED_WHILE_LOADING: &str = "The plugin stopped unexpectedly while loading.";
/// The most bytes a plugin may hand the server at once (NFR-PLUGIN-001):
/// the arguments of one host call (`http.send`'s headers and body, a
/// `storage.set`) or the answer of the function called. Wasmtime's
/// "hostcall fuel": lifting a guest's strings and lists into host values
/// spends it, and a call that would spend more traps instead of making the
/// server allocate what the guest asks (Wasmtime's own default is 128 MiB).
pub const HOSTCALL_FUEL: usize = 4 * 1024 * 1024;

/// A call's limits (FR-PLUGIN-052–056).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Limits {
    pub memory_mib: u32,
    pub call_timeout_ms: u64,
    pub requests_per_call: u32,
    pub storage_bytes: u64,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            memory_mib: 32,
            call_timeout_ms: 10_000,
            requests_per_call: 4,
            storage_bytes: 64 * 1024,
        }
    }
}

impl Limits {
    /// The most an administrator may set.
    pub const MAX: Self = Self {
        memory_mib: 64,
        call_timeout_ms: 30_000,
        requests_per_call: 16,
        storage_bytes: 1024 * 1024,
    };

    /// Each limit within what the server allows: memory and time at least
    /// 1, none above [`Limits::MAX`].
    #[must_use]
    pub fn clamped(self) -> Self {
        Self {
            memory_mib: self.memory_mib.clamp(1, Self::MAX.memory_mib),
            call_timeout_ms: self.call_timeout_ms.clamp(1, Self::MAX.call_timeout_ms),
            requests_per_call: self.requests_per_call.min(Self::MAX.requests_per_call),
            storage_bytes: self.storage_bytes.min(Self::MAX.storage_bytes),
        }
    }

    /// The limits a manifest asks for, the defaults where it asks for none,
    /// clamped.
    pub fn from_request(request: &SandboxRequest) -> Self {
        let defaults = Self::default();
        Self {
            memory_mib: request.memory_mib.unwrap_or(defaults.memory_mib),
            call_timeout_ms: request.call_timeout_ms.unwrap_or(defaults.call_timeout_ms),
            requests_per_call: request
                .requests_per_call
                .unwrap_or(defaults.requests_per_call),
            storage_bytes: request.storage_bytes.unwrap_or(defaults.storage_bytes),
        }
        .clamped()
    }

    fn call_timeout(self) -> Duration {
        Duration::from_millis(self.call_timeout_ms)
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
    /// A function's types do not map, or the exports are not a plugin's.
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

/// The server's plugin runtime.
pub struct Runtime {
    engine: Engine,
    linker: Arc<Linker<CallState>>,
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

        let mut linker = Linker::<CallState>::new(&engine);
        wasmtime_wasi::p2::add_to_linker_async(&mut linker)
            .map_err(|error| RuntimeError::Engine(error.to_string()))?;
        host::bindings::Imports::add_to_linker::<_, HasSelf<_>>(&mut linker, |state| state)
            .map_err(|error| RuntimeError::Engine(error.to_string()))?;
        Ok(Self {
            engine,
            linker: Arc::new(linker),
            permits: Arc::new(Semaphore::new(MAX_CONCURRENT_CALLS)),
        })
    }

    /// Loads an installation (FR-PLUGIN-021): checks the file, reads its
    /// manifest and types, checks its settings and secrets, compiles,
    /// links, and instantiates it once without calling anything, all within
    /// [`LOAD_TIMEOUT`].
    ///
    /// A panic while loading (in the parsers or the compiler) fails this
    /// load only: the step it happened at, with [`STOPPED_WHILE_LOADING`].
    /// Hashing, reading the types, and compiling run on blocking threads.
    pub async fn load(&self, spec: LoadSpec) -> Result<Loaded, LoadError> {
        let secrets = secret_values(&spec.secrets);
        // A panic not caught at its own step happened while instantiating.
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

        // Problems with secrets (a required one not set, one the manifest
        // does not declare) are the `secrets` step's; the others are the
        // `settings` step's.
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
        let pre =
            std::panic::catch_unwind(AssertUnwindSafe(|| self.linker.instantiate_pre(&component)))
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

        let loaded = Loaded {
            installation_id: spec.installation_id,
            revision: spec.revision,
            inspected,
            pre,
            exports,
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
        Ok(loaded)
    }
}

/// A load that panicked at `step`.
fn stopped(step: LoadStep) -> LoadError {
    LoadError {
        step,
        message: STOPPED_WHILE_LOADING.to_owned(),
    }
}

fn join_problems(problems: &[crate::manifest::SettingProblem]) -> String {
    problems
        .iter()
        .map(|problem| format!("`{}`: {}", problem.key, problem.message))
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

/// An installation ready to be called.
pub struct Loaded {
    installation_id: String,
    revision: i64,
    inspected: Inspected,
    pre: InstancePre<CallState>,
    /// The functions by automation name.
    exports: BTreeMap<String, (Signature, ComponentExportIndex)>,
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

    /// The file's SHA-256, manifest, and typed functions.
    pub fn inspected(&self) -> &Inspected {
        &self.inspected
    }

    pub fn limits(&self) -> Limits {
        self.limits
    }

    pub fn grants(&self) -> &[Grant] {
        &self.grants
    }

    /// A store for one run, with the call's state.
    fn store(
        &self,
        storage: BTreeMap<String, Vec<u8>>,
        transport: Arc<dyn Transport>,
        deadline: Instant,
        record: SharedRecord,
        stdout: &Captured,
        stderr: &Captured,
    ) -> Store<CallState> {
        // No arguments, environment, directory, or socket; standard input
        // empty (FR-PLUGIN-051).
        let wasi = WasiCtx::builder()
            .stdout(stdout.clone())
            .stderr(stderr.clone())
            .allow_tcp(false)
            .allow_udp(false)
            .allow_ip_name_lookup(false)
            .socket_addr_check(|_, _| Box::pin(async { false }))
            .build();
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
            },
            record,
        };
        let mut store = Store::new(self.pre.engine(), state);
        store.limiter(|state| &mut state.limiter);
        store.set_hostcall_fuel(HOSTCALL_FUEL);
        // Checked at every epoch tick: past the deadline the call traps;
        // before it, the call yields so a long one does not hold a thread
        // (FR-PLUGIN-053).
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
        // Waiting for a turn counts against the call's own time
        // (FR-PLUGIN-055).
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
}
