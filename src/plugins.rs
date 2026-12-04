//! The server's WebAssembly plugins (DR-0072, `plugins.spec.md`): the
//! indexes an administrator trusts, the store, inspecting and installing a
//! plugin, changing and removing an installation, loading every enabled one
//! when the server starts, the catalog automations read, and calling a
//! function.
//!
//! The sandbox, signatures, secrets, and the network guard live in
//! `planrs-plugins`; what is kept lives behind [`PluginRepository`]. This
//! module decides what an administrator may save, when an installation is
//! loaded or turned off, and what its log says. The endpoints
//! (`controller::plugins`) only translate HTTP to the calls and the views
//! here.

#[cfg(test)]
pub(crate) mod tests;

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::panic::AssertUnwindSafe;
use std::sync::{Arc, LazyLock, PoisonError, RwLock};
use std::time::Duration;

use chrono::{DateTime, Utc};
use futures_util::{FutureExt as _, StreamExt as _, future::join_all, stream};
use planrs_automation::plugins::{
    CatalogPlugin, PluginAnswer, PluginCatalog, PluginFunction, set_catalog,
};
use planrs_link_preview::Url;
use planrs_plugins::index::{IndexError, MAX_INDEX_BYTES};
use planrs_plugins::manifest::SettingKind;
use planrs_plugins::runtime::{RuntimeError, STOPPED_WHILE_LOADING};
use planrs_plugins::{
    Grant, HttpFailure, HttpMethod, HttpRequest, Index, IndexVersion, Inspected, Limits, LoadError,
    LoadSpec, LoadStep, Loaded, LogLevel, LogLine, LogSource, Manifest, Runtime, SecretKey,
    Transport, TransportLimits, check_settings, read_manifest, requested_grants,
    settings_with_defaults, sha256_hex, verify_index,
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use uuid::Uuid;

use crate::ports::{
    error::RepositoryError,
    plugins::{
        DisabledReason, Installation, LogQuery, NewLogLine, PluginIndexRecord, PluginRepository,
        SecretChange, StorageChange, StoredLoadError, StoredLogLine,
    },
};

/// The target every plugin log line is also traced under (DR-0072).
pub const LOG_TARGET: &str = "planrs::plugin";
/// How many installations load at once when the server starts
/// (`NFR-PLUGIN-002`).
pub const LOAD_CONCURRENCY: usize = 4;
/// The most log lines one page gives (`FR-PLUGIN-064`).
pub const MAX_LOG_PAGE: usize = 500;
/// The longest alias (`FR-PLUGIN-014`).
pub const MAX_ALIAS_CHARS: usize = 32;
/// The largest plugin file downloaded.
pub const MAX_PLUGIN_BYTES: usize = 32 * 1024 * 1024;
/// The largest index signature read.
const MAX_SIGNATURE_BYTES: usize = 4 * 1024;
/// How long one download may take.
const FETCH_TIMEOUT: Duration = Duration::from_secs(30);

/// Names an alias may not be: Rhai's keywords and the names every
/// expression already has (as the automation language's own list).
const RESERVED_NAMES: &[&str] = &[
    "time", "old", "true", "false", "let", "const", "if", "else", "switch", "do", "while", "loop",
    "until", "for", "in", "continue", "break", "return", "throw", "try", "catch", "fn", "private",
    "import", "export", "as", "global", "this", "Fn", "call", "curry", "eval", "now", "today",
    "trigger", "user", "null", "nothing",
];

/// The names of the automation language's built-in functions, and the first
/// part of each dotted one (`time` of `time.since`).
static BUILT_IN_NAMES: LazyLock<BTreeSet<String>> = LazyLock::new(|| {
    planrs_automation::dsl::functions()
        .iter()
        .filter_map(|function| serde_json::to_value(function).ok())
        .filter_map(|function| function.get("name")?.as_str().map(str::to_owned))
        .flat_map(|name| {
            let first = name.split('.').next().unwrap_or_default().to_owned();
            [name, first]
        })
        .collect()
});

// ---------------------------------------------------------------------------
// Errors and requests
// ---------------------------------------------------------------------------

/// A problem with what an administrator sent, by field (`settings.level`,
/// `secrets.token`, `alias`, `grants[0]`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Problem {
    pub field: String,
    pub message: String,
}

impl Problem {
    pub fn new(field: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            field: field.into(),
            message: message.into(),
        }
    }
}

/// Why an administrator's request failed.
#[derive(Debug, thiserror::Error)]
pub enum PluginError {
    /// No such installation or index.
    #[error("not found")]
    NotFound,
    /// What was sent cannot be saved; each problem names its field.
    #[error("the request cannot be saved")]
    Invalid(Vec<Problem>),
    /// The store failed; its text is not for the client.
    #[error(transparent)]
    Storage(#[from] RepositoryError),
}

/// `POST /api/admin/plugins/indexes`.
#[derive(Debug, Clone, Deserialize)]
pub struct AddIndexRequest {
    pub url: String,
    pub public_key: String,
}

/// `POST /api/admin/plugins/inspect`.
#[derive(Debug, Clone, Deserialize)]
pub struct InspectRequest {
    pub index_id: Uuid,
    pub plugin_id: String,
    pub version: String,
}

/// Limits as an administrator sends them; each one not sent keeps its
/// current value (the manifest's request when installing).
#[derive(Debug, Clone, Copy, Default, Deserialize)]
pub struct LimitsRequest {
    pub memory_mib: Option<u32>,
    pub call_timeout_ms: Option<u64>,
    pub requests_per_call: Option<u32>,
    pub storage_bytes: Option<u64>,
}

impl LimitsRequest {
    /// `base` with the limits sent, capped at the server's maximum
    /// (`FR-PLUGIN-016`).
    pub fn over(self, base: Limits) -> Limits {
        Limits {
            memory_mib: self.memory_mib.unwrap_or(base.memory_mib),
            call_timeout_ms: self.call_timeout_ms.unwrap_or(base.call_timeout_ms),
            requests_per_call: self.requests_per_call.unwrap_or(base.requests_per_call),
            storage_bytes: self.storage_bytes.unwrap_or(base.storage_bytes),
        }
        .clamped()
    }
}

fn enabled_by_default() -> bool {
    true
}

/// `POST /api/admin/plugins`.
#[derive(Debug, Clone, Deserialize)]
pub struct InstallRequest {
    pub index_id: Uuid,
    pub plugin_id: String,
    pub version: String,
    pub alias: String,
    #[serde(default)]
    pub settings: Map<String, Value>,
    /// Secret settings by key; an empty one is not set.
    #[serde(default)]
    pub secrets: BTreeMap<String, String>,
    /// The destinations granted; the manifest's request when not sent.
    #[serde(default)]
    pub grants: Option<Vec<Grant>>,
    #[serde(default)]
    pub limits: Option<LimitsRequest>,
    #[serde(default = "enabled_by_default")]
    pub enabled: bool,
}

/// `PATCH /api/admin/plugins/{id}`: each field sent replaces the current
/// one; a secret sent as `null` or empty is cleared.
#[derive(Debug, Clone, Default, Deserialize)]
pub struct UpdateRequest {
    #[serde(default)]
    pub settings: Option<Map<String, Value>>,
    #[serde(default)]
    pub secrets: Option<BTreeMap<String, Option<String>>>,
    #[serde(default)]
    pub grants: Option<Vec<Grant>>,
    #[serde(default)]
    pub limits: Option<LimitsRequest>,
    #[serde(default)]
    pub enabled: Option<bool>,
}

/// `GET /api/admin/plugins/{id}/logs?after=&before=&level=&limit=`.
#[derive(Debug, Clone, Copy, Default, Deserialize)]
pub struct LogsRequest {
    pub after: Option<i64>,
    pub before: Option<i64>,
    pub level: Option<LogLevel>,
    pub limit: Option<usize>,
}

/// Where a call comes from, for its log lines.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct CallContext {
    pub automation_id: Option<String>,
    pub document_id: Option<Uuid>,
}

// ---------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------

/// How much an installation's store holds, and its limit (`FR-PLUGIN-058`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct StorageView {
    pub used: u64,
    pub limit: u64,
}

/// An installation as an administrator sees it: never a secret's value
/// (`FR-PLUGIN-033`), only whether each is set (`FR-PLUGIN-031`).
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct InstallationView {
    pub id: Uuid,
    pub alias: String,
    pub plugin_id: String,
    pub name: String,
    pub summary: String,
    pub version: String,
    pub sha256: String,
    pub enabled: bool,
    pub disabled_reason: Option<DisabledReason>,
    pub load_error: Option<StoredLoadError>,
    pub revision: i64,
    pub settings: Map<String, Value>,
    pub secrets: BTreeMap<String, bool>,
    pub grants: Vec<Grant>,
    pub limits: Limits,
    pub storage: StorageView,
    pub manifest: Manifest,
    pub functions: Vec<PluginFunction>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

impl From<Installation> for InstallationView {
    fn from(installation: Installation) -> Self {
        let secrets = installation
            .manifest
            .config
            .iter()
            .filter(|setting| setting.kind == SettingKind::Secret)
            .map(|setting| {
                (
                    setting.key.clone(),
                    installation.secret_keys.contains(&setting.key),
                )
            })
            .collect();
        Self {
            id: installation.id,
            alias: installation.alias,
            plugin_id: installation.plugin_id,
            name: installation.manifest.plugin.name.clone(),
            summary: installation.manifest.plugin.summary.clone(),
            version: installation.version,
            sha256: installation.sha256,
            enabled: installation.enabled,
            disabled_reason: installation.disabled_reason,
            load_error: installation.load_error,
            revision: installation.revision,
            settings: installation.settings,
            secrets,
            grants: installation.grants,
            limits: installation.limits,
            storage: StorageView {
                used: installation.storage_used,
                limit: installation.limits.storage_bytes,
            },
            manifest: installation.manifest,
            functions: installation.functions,
            created_at: installation.created_at,
            updated_at: installation.updated_at,
        }
    }
}

/// `GET /api/admin/plugins`.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct InstallationsView {
    /// Whether `PLANRS_SECRET_KEY` is set, so secrets can be saved.
    pub secret_key: bool,
    pub installations: Vec<InstallationView>,
}

/// An index an administrator added.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct IndexView {
    pub id: Uuid,
    pub url: String,
    pub public_key: String,
    pub name: String,
    pub added_at: DateTime<Utc>,
    pub last_error: Option<String>,
}

impl From<PluginIndexRecord> for IndexView {
    fn from(record: PluginIndexRecord) -> Self {
        Self {
            id: record.id,
            url: record.url,
            public_key: record.public_key,
            name: record.name,
            added_at: record.added_at,
            last_error: record.last_error,
        }
    }
}

/// One version of a plugin in the store.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct StoreVersionView {
    pub version: String,
    pub sha256: String,
    pub size: u64,
    pub host: String,
}

/// One plugin in the store, with the aliases that install it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct StorePluginView {
    pub id: String,
    pub name: String,
    pub summary: String,
    pub publisher: String,
    pub homepage: String,
    pub license: String,
    pub versions: Vec<StoreVersionView>,
    pub installed: Vec<String>,
}

/// One index in the store: its plugins, or why it cannot be read.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct StoreIndexView {
    pub id: Uuid,
    pub url: String,
    pub name: String,
    pub error: Option<String>,
    pub plugins: Vec<StorePluginView>,
}

/// `GET /api/admin/plugins/store` (`FR-PLUGIN-004`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct StoreView {
    pub indexes: Vec<StoreIndexView>,
}

/// `POST /api/admin/plugins/inspect` (`FR-PLUGIN-010`).
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct InspectView {
    pub sha256: String,
    pub manifest: Option<Manifest>,
    pub functions: Vec<PluginFunction>,
    /// Every problem that stops it from being installed.
    pub problems: Vec<String>,
}

/// How loading every enabled installation went.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct LoadSummary {
    pub loaded: usize,
    pub failed: usize,
}

// ---------------------------------------------------------------------------
// The service
// ---------------------------------------------------------------------------

/// Why an installation did not load: its own fault, which turns it off, or
/// the store's, which does not.
enum LoadFailure {
    Load(LoadError),
    Storage(RepositoryError),
}

impl From<RepositoryError> for LoadFailure {
    fn from(error: RepositoryError) -> Self {
        Self::Storage(error)
    }
}

/// A plugin file downloaded and checked against its index, or why not.
enum Download {
    File { bytes: Vec<u8>, sha256: String },
    Refused { sha256: String, problem: Problem },
}

/// The plugins of this server.
pub struct Plugins {
    runtime: Runtime,
    repository: Arc<dyn PluginRepository>,
    transport: Arc<dyn Transport>,
    secret_key: Option<SecretKey>,
    file_indexes: bool,
    publish_catalog: bool,
    /// The catalog read last ([`Plugins::refresh_catalog`]).
    catalog: RwLock<Arc<PluginCatalog>>,
    /// The installations loaded on this server, by id; each knows its
    /// revision (`FR-PLUGIN-024`).
    loaded: RwLock<HashMap<Uuid, Arc<Loaded>>>,
}

impl std::fmt::Debug for Plugins {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("Plugins")
            .field("file_indexes", &self.file_indexes)
            .field("secret_key", &self.secret_key.is_some())
            .finish_non_exhaustive()
    }
}

impl Plugins {
    /// Starts the sandbox. `transport` sends every download and every
    /// plugin request (the guarded client in production); `secret_key`
    /// encrypts secrets (`FR-PLUGIN-032`); `file_indexes` allows `file:`
    /// indexes (`FR-PLUGIN-003`).
    pub fn new(
        repository: Arc<dyn PluginRepository>,
        transport: Arc<dyn Transport>,
        secret_key: Option<SecretKey>,
        file_indexes: bool,
    ) -> Result<Self, RuntimeError> {
        Ok(Self {
            runtime: Runtime::new()?,
            repository,
            transport,
            secret_key,
            file_indexes,
            publish_catalog: true,
            catalog: RwLock::default(),
            loaded: RwLock::new(HashMap::new()),
        })
    }

    /// Whether [`Plugins::refresh_catalog`] makes the catalog the one every
    /// automation reads (on by default). Tests that run side by side turn
    /// it off, since that catalog is the process's.
    #[must_use]
    pub fn publishing_catalog(mut self, publish: bool) -> Self {
        self.publish_catalog = publish;
        self
    }

    /// Whether secrets can be saved.
    pub fn has_secret_key(&self) -> bool {
        self.secret_key.is_some()
    }

    // Loading (FR-PLUGIN-020–024).

    /// Loads every enabled installation, a few at a time, each within the
    /// runtime's limit, turning off each that fails (`FR-PLUGIN-020`,
    /// `FR-PLUGIN-021`, `NFR-PLUGIN-002`). Never fails: a store that cannot
    /// list them loads none.
    pub async fn load_all(&self) -> LoadSummary {
        let installations = match self.repository.list_installations().await {
            Ok(installations) => installations,
            Err(error) => {
                tracing::error!(
                    target: LOG_TARGET,
                    error = &error as &dyn std::error::Error,
                    "Failed to list plugin installations; none is loaded"
                );
                return LoadSummary::default();
            }
        };
        let results: Vec<bool> = stream::iter(
            installations
                .iter()
                .filter(|installation| installation.enabled),
        )
        .map(|installation| {
            // A panic while turning one off, or writing its log, stops
            // neither the others nor the server (`FR-PLUGIN-021`).
            AssertUnwindSafe(self.load_or_turn_off(installation))
                .catch_unwind()
                .map(|loaded| {
                    loaded.unwrap_or_else(|_| {
                        tracing::error!(
                            target: LOG_TARGET,
                            plugin = installation.alias,
                            "A plugin installation stopped unexpectedly while loading"
                        );
                        false
                    })
                })
        })
        .buffer_unordered(LOAD_CONCURRENCY)
        .collect()
        .await;
        let loaded = results.iter().filter(|loaded| **loaded).count();
        LoadSummary {
            loaded,
            failed: results.len() - loaded,
        }
    }

    /// The catalog of the enabled installations, from what the store keeps
    /// of their functions (`FR-PLUGIN-070`).
    pub async fn catalog_from_db(&self) -> Result<PluginCatalog, PluginError> {
        let installations = self.repository.list_installations().await?;
        Ok(PluginCatalog {
            plugins: installations
                .into_iter()
                .filter(|installation| installation.enabled)
                .map(|installation| CatalogPlugin {
                    alias: installation.alias,
                    name: installation.manifest.plugin.name,
                    summary: installation.manifest.plugin.summary,
                    functions: installation.functions,
                })
                .collect(),
        })
    }

    /// [`Plugins::catalog_from_db`], kept as [`Plugins::catalog`] and made
    /// the catalog every automation on this server reads (DR-0073).
    pub async fn refresh_catalog(&self) -> Result<PluginCatalog, PluginError> {
        let catalog = self.catalog_from_db().await?;
        *self.catalog.write().unwrap_or_else(PoisonError::into_inner) = Arc::new(catalog.clone());
        if self.publish_catalog {
            set_catalog(catalog.clone());
        }
        Ok(catalog)
    }

    /// The catalog read last by [`Plugins::refresh_catalog`]; empty before.
    pub fn catalog(&self) -> Arc<PluginCatalog> {
        Arc::clone(&self.catalog.read().unwrap_or_else(PoisonError::into_inner))
    }

    /// Loads `installation` and keeps it, or turns it off with why; true
    /// when it loaded.
    async fn load_or_turn_off(&self, installation: &Installation) -> bool {
        match self.load(installation).await {
            Ok(_) => {
                self.host_line(
                    installation,
                    LogLevel::Info,
                    format!("Loaded revision {}.", installation.revision),
                )
                .await;
                true
            }
            Err(LoadFailure::Load(error)) => {
                self.turn_off_failed(installation, &error).await;
                false
            }
            Err(LoadFailure::Storage(error)) => {
                tracing::error!(
                    target: LOG_TARGET,
                    plugin = installation.alias,
                    error = &error as &dyn std::error::Error,
                    "Failed to read a plugin installation to load it"
                );
                false
            }
        }
    }

    /// Loads `installation` as it is kept, and keeps it loaded. A panic
    /// while loading fails this load only, as the `start` step when the
    /// runtime did not name its own (`FR-PLUGIN-021`).
    async fn load(&self, installation: &Installation) -> Result<Arc<Loaded>, LoadFailure> {
        AssertUnwindSafe(self.load_kept(installation))
            .catch_unwind()
            .await
            .unwrap_or_else(|_| {
                Err(LoadFailure::Load(LoadError {
                    step: LoadStep::Start,
                    message: STOPPED_WHILE_LOADING.to_owned(),
                }))
            })
    }

    async fn load_kept(&self, installation: &Installation) -> Result<Arc<Loaded>, LoadFailure> {
        let fail = |step, message: &str| {
            LoadFailure::Load(LoadError {
                step,
                message: message.to_owned(),
            })
        };
        let bytes = self
            .repository
            .get_artifact(&installation.sha256)
            .await?
            .ok_or_else(|| fail(LoadStep::File, "The plugin file is missing."))?;
        let sealed = self.repository.secrets(installation.id).await?;
        let mut secrets = BTreeMap::new();
        if !sealed.is_empty() {
            let Some(key) = &self.secret_key else {
                return Err(fail(
                    LoadStep::Secrets,
                    "PLANRS_SECRET_KEY is not set, so its secrets cannot be decrypted.",
                ));
            };
            let id = installation.id.to_string();
            for (name, sealed) in sealed {
                let value = key
                    .decrypt(&id, &name, &sealed)
                    .map_err(|error| fail(LoadStep::Secrets, &format!("`{name}`: {error}")))?;
                secrets.insert(name, value);
            }
        }
        let loaded = self
            .runtime
            .load(LoadSpec {
                installation_id: installation.id.to_string(),
                revision: installation.revision,
                bytes: Arc::from(bytes),
                sha256: Some(installation.sha256.clone()),
                settings: installation.settings.clone(),
                secrets,
                grants: installation.grants.clone(),
                limits: installation.limits,
            })
            .await
            .map(Arc::new)
            .map_err(LoadFailure::Load)?;
        self.loaded
            .write()
            .unwrap_or_else(PoisonError::into_inner)
            .insert(installation.id, loaded.clone());
        Ok(loaded)
    }

    /// Turns `installation` off after it failed to load, keeping the step
    /// and the reason (secrets already replaced) and writing them to its
    /// log (`FR-PLUGIN-021`). Only while it is still at the revision that
    /// failed: a newer one saved meanwhile is left as it is. True when it
    /// was turned off.
    async fn turn_off_failed(&self, installation: &Installation, error: &LoadError) -> bool {
        self.forget_up_to(installation.id, installation.revision);
        let stored = StoredLoadError {
            step: error.step.as_str().to_owned(),
            message: error.message.clone(),
            at: Utc::now(),
        };
        let turned_off = match self
            .repository
            .turn_off(
                installation.id,
                Some(installation.revision),
                DisabledReason::LoadFailed,
                Some(&stored),
            )
            .await
        {
            Ok(turned_off) => turned_off,
            Err(failure) => {
                tracing::error!(
                    target: LOG_TARGET,
                    plugin = installation.alias,
                    error = &failure as &dyn std::error::Error,
                    "Failed to turn off a plugin that cannot load"
                );
                false
            }
        };
        let message = if turned_off {
            format!(
                "Failed to load at the {} step and turned off: {}",
                error.step, error.message
            )
        } else {
            format!(
                "Revision {} failed to load at the {} step and was not turned off, \
                 since it changed meanwhile: {}",
                installation.revision, error.step, error.message
            )
        };
        self.host_line(installation, LogLevel::Error, message).await;
        turned_off
    }

    /// The loaded installation `id` at `revision`, if this server has it.
    fn current(&self, id: Uuid, revision: i64) -> Option<Arc<Loaded>> {
        self.loaded
            .read()
            .unwrap_or_else(PoisonError::into_inner)
            .get(&id)
            .filter(|loaded| loaded.revision() == revision)
            .cloned()
    }

    fn forget(&self, id: Uuid) {
        self.loaded
            .write()
            .unwrap_or_else(PoisonError::into_inner)
            .remove(&id);
    }

    /// Forgets the installation `id` when this server has it loaded at
    /// `revision` or an older one, keeping a newer one.
    fn forget_up_to(&self, id: Uuid, revision: i64) {
        let mut loaded = self.loaded.write().unwrap_or_else(PoisonError::into_inner);
        if loaded
            .get(&id)
            .is_some_and(|loaded| loaded.revision() <= revision)
        {
            loaded.remove(&id);
        }
    }

    /// Writes one line of the server's about `installation` to its log,
    /// and traces it.
    async fn host_line(&self, installation: &Installation, level: LogLevel, message: String) {
        let line = NewLogLine {
            level,
            source: LogSource::Host,
            message,
            call_id: None,
            automation_id: None,
            document_id: None,
        };
        self.append(installation.id, &installation.alias, &[line])
            .await;
    }

    /// Appends `lines` to the log of `id` and traces them; a failure to
    /// write is traced, never the caller's.
    async fn append(&self, id: Uuid, alias: &str, lines: &[NewLogLine]) {
        for line in lines {
            trace_line(alias, line);
        }
        if let Err(error) = self.repository.append_logs(id, lines).await {
            tracing::error!(
                target: LOG_TARGET,
                plugin = alias,
                error = &error as &dyn std::error::Error,
                "Failed to write a plugin's log"
            );
        }
    }

    // Calls (FR-PLUGIN-024, FR-PLUGIN-050–061).

    /// Calls `alias.function(args)`: reads the installation's revision and
    /// state first, loads a newer revision, refuses one that is off
    /// (`FR-PLUGIN-024`), gives the call its store, keeps the call's writes
    /// only when it succeeds (`FR-PLUGIN-057`), and writes its log lines and
    /// one line of the server's about it (`FR-PLUGIN-060`). Never fails the
    /// server (`NFR-PLUGIN-001`): every failure is the answer's, with its
    /// secrets replaced (`FR-PLUGIN-034`).
    pub async fn call(
        &self,
        alias: &str,
        function: &str,
        args: Vec<Value>,
        context: &CallContext,
    ) -> PluginAnswer {
        let unreachable = |error: &RepositoryError| {
            tracing::error!(
                target: LOG_TARGET,
                plugin = alias,
                error = error as &dyn std::error::Error,
                "Failed to read a plugin installation for a call"
            );
            format!("{alias} cannot be reached now")
        };
        let state = match self.repository.revision_and_state(alias).await {
            Ok(Some(state)) => state,
            Ok(None) => return Err(format!("{alias} is not installed")),
            Err(error) => return Err(unreachable(&error)),
        };
        if !state.enabled {
            self.forget(state.id);
            return Err(format!("{alias} is off"));
        }
        let loaded = if let Some(loaded) = self.current(state.id, state.revision) {
            loaded
        } else {
            let installation = match self.repository.get_installation(state.id).await {
                Ok(Some(installation)) => installation,
                Ok(None) => return Err(format!("{alias} is not installed")),
                Err(error) => return Err(unreachable(&error)),
            };
            if !installation.enabled {
                return Err(format!("{alias} is off"));
            }
            match self.load(&installation).await {
                Ok(loaded) => {
                    self.host_line(
                        &installation,
                        LogLevel::Info,
                        format!("Loaded revision {}.", installation.revision),
                    )
                    .await;
                    loaded
                }
                Err(LoadFailure::Load(error)) => {
                    return Err(if self.turn_off_failed(&installation, &error).await {
                        format!(
                            "{alias} is off: it failed to load at the {} step",
                            error.step
                        )
                    } else {
                        format!("{alias} failed to load at the {} step", error.step)
                    });
                }
                Err(LoadFailure::Storage(error)) => return Err(unreachable(&error)),
            }
        };
        let before = match self.repository.storage(state.id).await {
            Ok(storage) => storage,
            Err(error) => return Err(unreachable(&error)),
        };
        let outcome = loaded
            .call(
                function,
                args,
                planrs_plugins::CallContext {
                    storage: before.clone(),
                    transport: self.transport.clone(),
                },
            )
            .await;

        let call_id = Uuid::now_v7();
        let line = |line: LogLine| NewLogLine {
            level: line.level,
            source: line.source,
            message: line.message,
            call_id: Some(call_id),
            automation_id: context.automation_id.clone(),
            document_id: context.document_id,
        };
        let mut lines: Vec<NewLogLine> = outcome.logs.into_iter().map(line).collect();
        let mut answer = outcome.answer;
        if answer.is_ok()
            && let Some(after) = outcome.storage
        {
            let change = StorageChange::between(&before, &after);
            match self
                .repository
                .commit_storage(state.id, &change, loaded.limits().storage_bytes)
                .await
            {
                Ok(()) => {}
                Err(RepositoryError::PluginStorageFull) => {
                    let why =
                        "The plugin's store is full (quota-exceeded): its writes were not kept.";
                    lines.push(line(LogLine {
                        level: LogLevel::Error,
                        source: LogSource::Host,
                        message: why.to_owned(),
                    }));
                    answer = Err(why.to_owned());
                }
                Err(error) => {
                    tracing::error!(
                        target: LOG_TARGET,
                        plugin = alias,
                        error = &error as &dyn std::error::Error,
                        "Failed to write a plugin's store"
                    );
                    answer = Err("The plugin's store cannot be written now.".to_owned());
                }
            }
        }
        let caller = context
            .automation_id
            .as_deref()
            .map_or_else(String::new, |id| format!(" by automation {id}"));
        let ended = match &answer {
            Ok(_) => "succeeded".to_owned(),
            Err(why) => format!("failed: {why}"),
        };
        lines.push(line(LogLine {
            level: if answer.is_ok() {
                LogLevel::Info
            } else {
                LogLevel::Warn
            },
            source: LogSource::Host,
            message: format!(
                "{function} called{caller} took {} ms and {ended}",
                outcome.duration.as_millis()
            ),
        }));
        self.append(state.id, alias, &lines).await;
        answer
    }

    // Indexes (FR-PLUGIN-002–005).

    /// The indexes added.
    pub async fn indexes(&self) -> Result<Vec<IndexView>, PluginError> {
        Ok(self
            .repository
            .list_indexes()
            .await?
            .into_iter()
            .map(IndexView::from)
            .collect())
    }

    /// Adds an index when it and its signature can be fetched and the
    /// signature verifies with `public_key` (`FR-PLUGIN-002`); a `file:`
    /// one only when allowed (`FR-PLUGIN-003`).
    pub async fn add_index(
        &self,
        request: AddIndexRequest,
        added_by: Option<Uuid>,
    ) -> Result<IndexView, PluginError> {
        let url = request.url.trim().to_owned();
        let public_key = request.public_key.trim().to_owned();
        if planrs_plugins::index::verifying_key(&public_key).is_err() {
            return Err(PluginError::Invalid(vec![Problem::new(
                "public_key",
                IndexError::PublicKey.to_string(),
            )]));
        }
        let index = self
            .fetch_index(&url, &public_key)
            .await
            .map_err(|problem| PluginError::Invalid(vec![problem]))?;
        let record = PluginIndexRecord {
            id: Uuid::now_v7(),
            url,
            public_key,
            name: index.name,
            added_by,
            added_at: Utc::now(),
            last_error: None,
        };
        match self.repository.add_index(&record).await {
            Ok(()) => Ok(record.into()),
            Err(RepositoryError::PluginIndexTaken) => {
                Err(PluginError::Invalid(vec![Problem::new(
                    "url",
                    "This index is already added.",
                )]))
            }
            Err(error) => Err(error.into()),
        }
    }

    /// Removes an index, keeping the installations made from it
    /// (`FR-PLUGIN-005`).
    pub async fn remove_index(&self, id: Uuid) -> Result<(), PluginError> {
        if self.repository.delete_index(id).await? {
            Ok(())
        } else {
            Err(PluginError::NotFound)
        }
    }

    /// Every index read again: its plugins and the aliases installing each,
    /// or why it cannot be read or verified (`FR-PLUGIN-004`).
    pub async fn store(&self) -> Result<StoreView, PluginError> {
        let records = self.repository.list_indexes().await?;
        let installations = self.repository.list_installations().await?;
        let fetched = join_all(
            records
                .iter()
                .map(|record| self.fetch_index(&record.url, &record.public_key)),
        )
        .await;
        let mut indexes = Vec::with_capacity(records.len());
        for (record, fetched) in records.into_iter().zip(fetched) {
            let view = match fetched {
                Ok(index) => {
                    self.repository
                        .set_index_status(record.id, &index.name, None)
                        .await?;
                    StoreIndexView {
                        id: record.id,
                        url: record.url,
                        name: index.name,
                        error: None,
                        plugins: index
                            .plugins
                            .into_iter()
                            .map(|plugin| StorePluginView {
                                installed: installations
                                    .iter()
                                    .filter(|installation| installation.plugin_id == plugin.id)
                                    .map(|installation| installation.alias.clone())
                                    .collect(),
                                versions: plugin
                                    .versions
                                    .into_iter()
                                    .map(|version| StoreVersionView {
                                        version: version.version,
                                        sha256: version.sha256,
                                        size: version.size,
                                        host: version.host,
                                    })
                                    .collect(),
                                id: plugin.id,
                                name: plugin.name,
                                summary: plugin.summary,
                                publisher: plugin.publisher,
                                homepage: plugin.homepage,
                                license: plugin.license,
                            })
                            .collect(),
                    }
                }
                Err(problem) => {
                    self.repository
                        .set_index_status(record.id, &record.name, Some(&problem.message))
                        .await?;
                    StoreIndexView {
                        id: record.id,
                        url: record.url,
                        name: record.name,
                        error: Some(problem.message),
                        plugins: Vec::new(),
                    }
                }
            };
            indexes.push(view);
        }
        Ok(StoreView { indexes })
    }

    /// The index at `url`, verified with `public_key`, or the problem.
    async fn fetch_index(&self, url: &str, public_key: &str) -> Result<Index, Problem> {
        let parsed =
            Url::parse(url).map_err(|_| Problem::new("url", "The index's URL is not a URL."))?;
        let bytes = self
            .fetch(&parsed, MAX_INDEX_BYTES)
            .await
            .map_err(|why| Problem::new("url", format!("The index cannot be read: {why}.")))?;
        let signature_url = signature_url(&parsed);
        let signature = self
            .fetch(&signature_url, MAX_SIGNATURE_BYTES)
            .await
            .map_err(|why| {
                Problem::new(
                    "url",
                    format!("The index's signature cannot be read: {why}."),
                )
            })?;
        let signature = String::from_utf8(signature)
            .map_err(|_| Problem::new("public_key", IndexError::Signature.to_string()))?;
        verify_index(&bytes, &signature, public_key).map_err(|error| {
            let field = match error {
                IndexError::PublicKey | IndexError::Signature | IndexError::NotVerified => {
                    "public_key"
                }
                _ => "url",
            };
            Problem::new(field, error.to_string())
        })
    }

    /// The bytes at `url`, at most `max`: over `https` through the
    /// transport, to public addresses only; from a `file:` URL only when
    /// allowed (`FR-PLUGIN-003`).
    async fn fetch(&self, url: &Url, max: usize) -> Result<Vec<u8>, String> {
        let bytes = match url.scheme() {
            "https" => {
                let grant = Grant::for_origin(url).ok_or("the URL names no host")?;
                let response = self
                    .transport
                    .send(
                        HttpRequest {
                            method: HttpMethod::Get,
                            url: url.clone(),
                            headers: Vec::new(),
                            body: None,
                        },
                        &grant,
                        &TransportLimits {
                            timeout: FETCH_TIMEOUT,
                            max_body_bytes: max,
                        },
                    )
                    .await
                    .map_err(|failure| match failure {
                        HttpFailure::Denied(why) | HttpFailure::Failed(why) => why,
                        HttpFailure::Timeout => "it took too long".to_owned(),
                        HttpFailure::TooLarge => format!("it is larger than {max} bytes"),
                    })?;
                if !(200..300).contains(&response.status) {
                    return Err(format!("the server answered {}", response.status));
                }
                response.body
            }
            "file" if self.file_indexes => {
                let path = url
                    .to_file_path()
                    .map_err(|()| "the URL is not a file's".to_owned())?;
                tokio::fs::read(&path)
                    .await
                    .map_err(|_| "the file cannot be read".to_owned())?
            }
            "file" => {
                return Err(
                    "a file: URL is read only when PLANRS_PLUGIN_FILE_INDEXES is on".to_owned(),
                );
            }
            _ => return Err("an index and its plugins are read over https".to_owned()),
        };
        if bytes.len() > max {
            return Err(format!("it is larger than {max} bytes"));
        }
        Ok(bytes)
    }

    /// The file of a plugin version, as its index names it: kept already,
    /// or downloaded and checked against its SHA-256; either way checked
    /// against the entry's size, plugin, version, and host
    /// (`FR-PLUGIN-011`, `FR-PLUGIN-013`).
    async fn download(
        &self,
        index_id: Uuid,
        plugin_id: &str,
        version: &str,
    ) -> Result<Download, PluginError> {
        let refused = |sha256: &str, field: &str, message: String| Download::Refused {
            sha256: sha256.to_owned(),
            problem: Problem::new(field, message),
        };
        let Some(record) = self.repository.get_index(index_id).await? else {
            return Ok(refused(
                "",
                "index_id",
                "There is no such index.".to_owned(),
            ));
        };
        let index = match self.fetch_index(&record.url, &record.public_key).await {
            Ok(index) => index,
            Err(problem) => return Ok(refused("", "index_id", problem.message)),
        };
        let Some((_, entry)) = index.version(plugin_id, version) else {
            return Ok(refused(
                "",
                "version",
                format!("The index has no version {version} of {plugin_id}."),
            ));
        };
        let expected = entry.sha256.to_ascii_lowercase();
        let kept = match self.repository.get_artifact(&expected).await? {
            Some(bytes) => sha256_blocking(bytes)
                .await
                .filter(|(_, actual)| *actual == expected)
                .map(|(bytes, _)| bytes),
            None => None,
        };
        let bytes = if let Some(bytes) = kept {
            bytes
        } else {
            let url = match planrs_plugins::index::resolve_artifact_url(&record.url, &entry.url) {
                Ok(url) => url,
                Err(error) => return Ok(refused(&expected, "plugin", error.to_string())),
            };
            let bytes = match self.fetch(&url, MAX_PLUGIN_BYTES).await {
                Ok(bytes) => bytes,
                Err(why) => {
                    return Ok(refused(
                        &expected,
                        "plugin",
                        format!("The plugin file cannot be downloaded: {why}."),
                    ));
                }
            };
            let Some((bytes, actual)) = sha256_blocking(bytes).await else {
                return Ok(refused(
                    &expected,
                    "plugin",
                    "The plugin file cannot be read.".to_owned(),
                ));
            };
            if actual != expected {
                return Ok(refused(
                    &expected,
                    "plugin",
                    format!(
                        "The plugin file's SHA-256 is {actual}, not the {expected} its index names."
                    ),
                ));
            }
            bytes
        };
        if let Some(problem) = entry_problem(plugin_id, version, entry, &bytes) {
            return Ok(Download::Refused {
                sha256: expected,
                problem,
            });
        }
        Ok(Download::File {
            bytes,
            sha256: expected,
        })
    }

    // Installing (FR-PLUGIN-010–018).

    /// Downloads a plugin version and shows its manifest and typed
    /// functions, or every problem that stops it from being installed
    /// (`FR-PLUGIN-010`–`013`). Keeps the file when it can be installed.
    pub async fn inspect(&self, request: InspectRequest) -> Result<InspectView, PluginError> {
        match self
            .download(request.index_id, &request.plugin_id, &request.version)
            .await?
        {
            Download::Refused { sha256, problem } => Ok(InspectView {
                sha256,
                manifest: None,
                functions: Vec::new(),
                problems: vec![problem.message],
            }),
            Download::File { bytes, sha256 } => match inspect_blocking(&bytes).await {
                Ok(inspected) => {
                    self.repository.put_artifact(&sha256, &bytes).await?;
                    Ok(InspectView {
                        sha256,
                        manifest: Some(inspected.manifest),
                        functions: inspected.functions,
                        problems: Vec::new(),
                    })
                }
                Err(problems) => Ok(InspectView {
                    sha256,
                    manifest: read_manifest(&bytes).ok(),
                    functions: Vec::new(),
                    problems,
                }),
            },
        }
    }

    /// Why `alias` cannot be an installation's, if it cannot
    /// (`FR-PLUGIN-014`).
    async fn alias_problem(&self, alias: &str) -> Result<Option<String>, PluginError> {
        let identifier = alias.chars().count() <= MAX_ALIAS_CHARS
            && alias.chars().next().is_some_and(|c| c.is_ascii_lowercase())
            && alias
                .chars()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_');
        if !identifier {
            return Ok(Some(format!(
                "An alias is a lower-case identifier of at most {MAX_ALIAS_CHARS} characters: \
                 a letter, then letters, digits, or `_`."
            )));
        }
        if RESERVED_NAMES.contains(&alias) || BUILT_IN_NAMES.contains(alias) {
            return Ok(Some(format!(
                "`{alias}` is a name the automation language reserves."
            )));
        }
        if self
            .repository
            .get_installation_by_alias(alias)
            .await?
            .is_some()
        {
            return Ok(Some("Another installation has this alias.".to_owned()));
        }
        Ok(None)
    }

    /// Installs a plugin version under an alias, with its settings, secrets
    /// (encrypted, `FR-PLUGIN-032`), grants, and limits (capped,
    /// `FR-PLUGIN-016`), and loads it when enabled. One that fails to load
    /// is kept, off, with why (`FR-PLUGIN-021`).
    pub async fn install(
        &self,
        request: InstallRequest,
        created_by: Option<Uuid>,
    ) -> Result<InstallationView, PluginError> {
        let mut problems = Vec::new();
        if let Some(why) = self.alias_problem(&request.alias).await? {
            problems.push(Problem::new("alias", why));
        }
        let (bytes, sha256) = match self
            .download(request.index_id, &request.plugin_id, &request.version)
            .await?
        {
            Download::File { bytes, sha256 } => (bytes, sha256),
            Download::Refused { problem, .. } => {
                problems.push(problem);
                return Err(PluginError::Invalid(problems));
            }
        };
        let inspected = match inspect_blocking(&bytes).await {
            Ok(inspected) => inspected,
            Err(found) => {
                problems.extend(found.into_iter().map(|why| Problem::new("plugin", why)));
                return Err(PluginError::Invalid(problems));
            }
        };
        let manifest = inspected.manifest;
        let settings = without_nulls(request.settings);
        let secrets: BTreeMap<String, String> = request
            .secrets
            .into_iter()
            .filter(|(_, value)| !value.is_empty())
            .collect();
        let secret_keys = secrets.keys().cloned().collect();
        problems.extend(setting_problems(&manifest, &settings, &secret_keys));
        if self.secret_key.is_none() {
            problems.extend(secrets.keys().map(|key| {
                Problem::new(
                    format!("secrets.{key}"),
                    "A secret cannot be saved: PLANRS_SECRET_KEY is not set.",
                )
            }));
        }
        let grants = request.grants.unwrap_or_else(|| {
            requested_grants(
                &manifest.sandbox,
                &settings_with_defaults(&manifest, &settings),
            )
        });
        problems.extend(grant_problems(&grants));
        let limits = request
            .limits
            .unwrap_or_default()
            .over(Limits::from_request(&manifest.sandbox));
        if !problems.is_empty() {
            return Err(PluginError::Invalid(problems));
        }

        let id = Uuid::now_v7();
        let sealed = self.seal(id, secrets)?;
        self.repository.put_artifact(&sha256, &bytes).await?;
        let now = Utc::now();
        let installation = Installation {
            id,
            alias: request.alias,
            index_id: Some(request.index_id),
            plugin_id: manifest.plugin.id.clone(),
            version: manifest.plugin.version.clone(),
            sha256,
            manifest,
            functions: inspected.functions,
            settings,
            grants,
            limits,
            enabled: request.enabled,
            disabled_reason: (!request.enabled).then_some(DisabledReason::Admin),
            load_error: None,
            revision: 1,
            created_by,
            created_at: now,
            updated_at: now,
            secret_keys: Vec::new(),
            storage_used: 0,
        };
        match self
            .repository
            .create_installation(&installation, &sealed)
            .await
        {
            Ok(()) => {}
            Err(RepositoryError::PluginAliasTaken) => {
                return Err(PluginError::Invalid(vec![Problem::new(
                    "alias",
                    "Another installation has this alias.",
                )]));
            }
            Err(error) => return Err(error.into()),
        }
        self.host_line(
            &installation,
            LogLevel::Info,
            format!(
                "Installed {} {} as {}{}.",
                installation.plugin_id,
                installation.version,
                installation.alias,
                if installation.enabled {
                    ""
                } else {
                    ", turned off"
                }
            ),
        )
        .await;
        if installation.enabled {
            self.load_or_turn_off(&installation).await;
        }
        self.refresh_catalog().await?;
        self.installation(id).await
    }

    /// Encrypts each secret for the installation `id`.
    fn seal(
        &self,
        id: Uuid,
        secrets: BTreeMap<String, String>,
    ) -> Result<Vec<(String, planrs_plugins::secrets::Sealed)>, PluginError> {
        if secrets.is_empty() {
            return Ok(Vec::new());
        }
        let Some(key) = &self.secret_key else {
            return Err(PluginError::Invalid(
                secrets
                    .keys()
                    .map(|name| {
                        Problem::new(
                            format!("secrets.{name}"),
                            "A secret cannot be saved: PLANRS_SECRET_KEY is not set.",
                        )
                    })
                    .collect(),
            ));
        };
        let installation = id.to_string();
        secrets
            .into_iter()
            .map(
                |(name, value)| match key.encrypt(&installation, &name, &value) {
                    Ok(sealed) => Ok((name, sealed)),
                    Err(error) => Err(PluginError::Invalid(vec![Problem::new(
                        format!("secrets.{name}"),
                        error.to_string(),
                    )])),
                },
            )
            .collect()
    }

    /// Every installation, for administrators.
    pub async fn installations(&self) -> Result<InstallationsView, PluginError> {
        Ok(InstallationsView {
            secret_key: self.has_secret_key(),
            installations: self
                .repository
                .list_installations()
                .await?
                .into_iter()
                .map(InstallationView::from)
                .collect(),
        })
    }

    /// One installation, for administrators.
    pub async fn installation(&self, id: Uuid) -> Result<InstallationView, PluginError> {
        self.repository
            .get_installation(id)
            .await?
            .map(InstallationView::from)
            .ok_or(PluginError::NotFound)
    }

    /// Changes an installation's settings, secrets, grants, limits, or
    /// state, raising its revision (`FR-PLUGIN-018`); turning one on loads
    /// it and keeps it off with the new reason when that fails
    /// (`FR-PLUGIN-022`).
    pub async fn update(
        &self,
        id: Uuid,
        request: UpdateRequest,
    ) -> Result<InstallationView, PluginError> {
        let current = self
            .repository
            .get_installation(id)
            .await?
            .ok_or(PluginError::NotFound)?;
        let mut next = current.clone();
        let mut problems = Vec::new();
        let mut lines = Vec::new();
        if let Some(settings) = request.settings {
            next.settings = without_nulls(settings);
            lines.push("Its settings were changed.".to_owned());
        }
        let mut secret_keys: BTreeSet<String> = current.secret_keys.iter().cloned().collect();
        let mut changes: Vec<SecretChange> = Vec::new();
        if let Some(secrets) = request.secrets {
            let mut set = BTreeMap::new();
            for (key, value) in secrets {
                if let Some(value) = value.filter(|value| !value.is_empty()) {
                    secret_keys.insert(key.clone());
                    set.insert(key, value);
                } else {
                    secret_keys.remove(&key);
                    changes.push((key, None));
                }
            }
            match self.seal(id, set) {
                Ok(sealed) => {
                    changes.extend(sealed.into_iter().map(|(key, sealed)| (key, Some(sealed))));
                }
                Err(PluginError::Invalid(found)) => problems.extend(found),
                Err(error) => return Err(error),
            }
            lines.push("Its secrets were changed.".to_owned());
        }
        problems.extend(setting_problems(
            &next.manifest,
            &next.settings,
            &secret_keys,
        ));
        if let Some(grants) = request.grants {
            problems.extend(grant_problems(&grants));
            let hosts = grants
                .iter()
                .map(|grant| format!("{}://{}", grant.scheme, grant.host))
                .collect::<Vec<_>>();
            lines.push(if hosts.is_empty() {
                "Its grants were changed: none.".to_owned()
            } else {
                format!("Its grants were changed: {}.", hosts.join(", "))
            });
            next.grants = grants;
        }
        if let Some(limits) = request.limits {
            next.limits = limits.over(current.limits);
            lines.push("Its limits were changed.".to_owned());
        }
        match request.enabled {
            Some(true) => {
                next.enabled = true;
                next.disabled_reason = None;
                next.load_error = None;
                lines.push("Turned on by an administrator.".to_owned());
            }
            Some(false) => {
                next.enabled = false;
                next.disabled_reason = Some(DisabledReason::Admin);
                lines.push("Turned off by an administrator.".to_owned());
            }
            None => {}
        }
        if !problems.is_empty() {
            return Err(PluginError::Invalid(problems));
        }
        let saved = self
            .repository
            .update_installation(&next, &changes)
            .await?
            .ok_or(PluginError::NotFound)?;
        self.forget(id);
        for message in lines {
            self.host_line(&saved, LogLevel::Info, message).await;
        }
        if saved.enabled {
            self.load_or_turn_off(&saved).await;
        }
        self.refresh_catalog().await?;
        self.installation(id).await
    }

    /// Removes an installation with its settings, secrets, store, and log
    /// (`FR-PLUGIN-017`), and the plugin file when nothing else uses it.
    pub async fn remove(&self, id: Uuid) -> Result<(), PluginError> {
        if !self.repository.delete_installation(id).await? {
            return Err(PluginError::NotFound);
        }
        self.forget(id);
        self.repository.delete_unreferenced_artifacts().await?;
        self.refresh_catalog().await?;
        Ok(())
    }

    /// Empties an installation's store (`FR-PLUGIN-058`).
    pub async fn clear_storage(&self, id: Uuid) -> Result<(), PluginError> {
        let installation = self
            .repository
            .get_installation(id)
            .await?
            .ok_or(PluginError::NotFound)?;
        self.repository.clear_storage(id).await?;
        self.host_line(
            &installation,
            LogLevel::Info,
            "Its store was emptied by an administrator.".to_owned(),
        )
        .await;
        Ok(())
    }

    /// A page of an installation's log, oldest first (`FR-PLUGIN-064`).
    pub async fn logs(
        &self,
        id: Uuid,
        request: LogsRequest,
    ) -> Result<Vec<StoredLogLine>, PluginError> {
        if self.repository.get_installation(id).await?.is_none() {
            return Err(PluginError::NotFound);
        }
        let query = LogQuery {
            after: request.after,
            before: request.before,
            level: request.level,
            limit: request.limit.unwrap_or(MAX_LOG_PAGE).clamp(1, MAX_LOG_PAGE),
        };
        Ok(self.repository.log_page(id, &query).await?)
    }
}

/// The SHA-256 of `bytes` with the bytes, hashed on a blocking thread (a
/// plugin file is up to [`MAX_PLUGIN_BYTES`]); `None` when hashing stopped.
async fn sha256_blocking(bytes: Vec<u8>) -> Option<(Vec<u8>, String)> {
    tokio::task::spawn_blocking(move || {
        let digest = sha256_hex(&bytes);
        (bytes, digest)
    })
    .await
    .ok()
}

/// [`planrs_plugins::inspect`] on a blocking thread: reading a component's
/// types takes a while. A panic while reading it is a problem like any
/// other (`FR-PLUGIN-013`).
async fn inspect_blocking(bytes: &[u8]) -> Result<Inspected, Vec<String>> {
    let bytes: Arc<[u8]> = Arc::from(bytes);
    tokio::task::spawn_blocking(move || planrs_plugins::inspect(&bytes))
        .await
        .unwrap_or_else(|_| Err(vec![STOPPED_WHILE_LOADING.to_owned()]))
}

/// The URL of the signature of the index at `url`: `.sig` appended to its
/// path, its query kept (`FR-PLUGIN-002`).
fn signature_url(url: &Url) -> Url {
    let mut signature = url.clone();
    signature.set_path(&format!("{}.sig", url.path()));
    signature
}

/// Why a plugin file is not the one its index entry names, if it is not:
/// another size, another plugin or version in its manifest, or another host
/// than the entry's (`FR-PLUGIN-011`, `FR-PLUGIN-013`). A manifest that
/// cannot be read is left to inspecting, which says why.
fn entry_problem(
    plugin_id: &str,
    version: &str,
    entry: &IndexVersion,
    bytes: &[u8],
) -> Option<Problem> {
    if u64::try_from(bytes.len()).ok() != Some(entry.size) {
        return Some(Problem::new(
            "plugin",
            format!(
                "The plugin file is {} bytes, not the {} its index names.",
                bytes.len(),
                entry.size
            ),
        ));
    }
    let manifest = read_manifest(bytes).ok()?;
    let plugin = &manifest.plugin;
    if plugin.id != plugin_id {
        return Some(Problem::new(
            "plugin",
            format!(
                "The plugin file is {}, not the {plugin_id} its index names.",
                plugin.id
            ),
        ));
    }
    if plugin.version != version {
        return Some(Problem::new(
            "version",
            format!(
                "The plugin file is version {}, not the {version} its index names.",
                plugin.version
            ),
        ));
    }
    if plugin.host != entry.host {
        return Some(Problem::new(
            "plugin",
            format!(
                "The plugin file needs the host `{}`, not the `{}` its index names.",
                plugin.host, entry.host
            ),
        ));
    }
    None
}

/// `settings` without the keys set to `null`.
fn without_nulls(settings: Map<String, Value>) -> Map<String, Value> {
    settings
        .into_iter()
        .filter(|(_, value)| !value.is_null())
        .collect()
}

/// The problems of `settings` and the secrets set against the manifest,
/// each under `settings.<key>` or `secrets.<key>` (`FR-PLUGIN-015`).
fn setting_problems(
    manifest: &Manifest,
    settings: &Map<String, Value>,
    secret_keys: &BTreeSet<String>,
) -> Vec<Problem> {
    check_settings(manifest, settings, secret_keys)
        .into_iter()
        .map(|problem| {
            let secret = secret_keys.contains(&problem.key)
                || manifest
                    .setting(&problem.key)
                    .is_some_and(|setting| setting.kind == SettingKind::Secret);
            let group = if secret { "secrets" } else { "settings" };
            Problem::new(format!("{group}.{}", problem.key), problem.message)
        })
        .collect()
}

/// The problems of `grants`, each under `grants[<n>]`.
fn grant_problems(grants: &[Grant]) -> Vec<Problem> {
    grants
        .iter()
        .enumerate()
        .filter_map(|(n, grant)| {
            grant
                .problem()
                .map(|why| Problem::new(format!("grants[{n}]"), why))
        })
        .collect()
}

/// Traces a log line under [`LOG_TARGET`].
fn trace_line(alias: &str, line: &NewLogLine) {
    let source = match line.source {
        LogSource::Plugin => "plugin",
        LogSource::Host => "host",
    };
    let message = &line.message;
    let call_id = line.call_id.map(|id| id.to_string());
    let automation_id = line.automation_id.as_deref();
    match line.level {
        LogLevel::Debug => {
            tracing::debug!(target: LOG_TARGET, plugin = alias, source, call_id, automation_id, "{message}");
        }
        LogLevel::Info => {
            tracing::info!(target: LOG_TARGET, plugin = alias, source, call_id, automation_id, "{message}");
        }
        LogLevel::Warn => {
            tracing::warn!(target: LOG_TARGET, plugin = alias, source, call_id, automation_id, "{message}");
        }
        LogLevel::Error => {
            tracing::error!(target: LOG_TARGET, plugin = alias, source, call_id, automation_id, "{message}");
        }
    }
}
