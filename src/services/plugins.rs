pub mod background;
mod dto;
mod store;
#[cfg(test)]
pub(crate) mod tests;
#[cfg(test)]
use crate::ports::plugins::StoredLogLine;
#[cfg(test)]
use planrs_plugins::Limits;

pub use self::background::{
    PluginBackgroundHandle, PluginBackgroundSupervisor, SupervisorConfig, TriggerDispatcher,
};
pub use self::dto::{
    AvailableUpdateView, BackgroundStatusView, CallContext, InspectRequest, InspectUpdateRequest,
    InspectUpdateView, InspectView, InstallRequest, InstallationView, InstallationsView,
    LimitsRequest, LoadSummary, LogsRequest, PluginError, Problem, StorageView, StoreInstalledView,
    StorePluginView, StoreRepositoryView, StoreVersionView, StoreView, UpdateRequest,
    UpgradeRequest,
};

use std::collections::{BTreeMap, HashMap};
use std::panic::AssertUnwindSafe;
use std::sync::{Arc, PoisonError, RwLock};
use std::time::Duration;

use chrono::Utc;
use futures_util::{FutureExt as _, StreamExt as _, stream};
use planrs_automation::plugins::{CatalogPlugin, PluginAnswer, PluginCatalog, set_catalog};
use planrs_plugins::runtime::{RuntimeError, STOPPED_WHILE_LOADING};
use planrs_plugins::{
    LoadError, LoadSpec, LoadStep, Loaded, LogLevel, LogLine, LogSource, Runtime, SecretKey,
    Transport,
};
use serde_json::Value;
use uuid::Uuid;

use crate::ports::{
    error::RepositoryError,
    plugins::{
        DisabledReason, Installation, NewLogLine, PluginRepository, StorageChange, StoredLoadError,
    },
};
use crate::services::repositories::Repositories;
pub const LOG_TARGET: &str = "planrs::plugin";
pub const LOAD_CONCURRENCY: usize = 4;
pub const MAX_LOG_PAGE: usize = 500;
pub const MAX_NAME_CHARS: usize = 80;
pub const MAX_PLUGIN_BYTES: usize = 32 * 1024 * 1024;
const MAX_STORAGE_CAS_ATTEMPTS: usize = 3;
enum LoadFailure {
    Load(LoadError),
    Storage(RepositoryError),
}

impl From<RepositoryError> for LoadFailure {
    fn from(error: RepositoryError) -> Self {
        Self::Storage(error)
    }
}
pub struct Plugins {
    runtime: Runtime,
    repository: Arc<dyn PluginRepository>,
    repositories: Arc<Repositories>,
    transport: Arc<dyn Transport>,
    secret_key: Option<SecretKey>,
    publish_catalog: bool,
    catalog: RwLock<Arc<PluginCatalog>>,
    loaded: RwLock<HashMap<Uuid, Arc<Loaded>>>,
    background_notify: Arc<tokio::sync::Notify>,
}

impl std::fmt::Debug for Plugins {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("Plugins")
            .field("repositories", &self.repositories)
            .field("secret_key", &self.secret_key.is_some())
            .finish_non_exhaustive()
    }
}

impl Plugins {
    pub fn new(
        repository: Arc<dyn PluginRepository>,
        repositories: Arc<Repositories>,
        transport: Arc<dyn Transport>,
        secret_key: Option<SecretKey>,
    ) -> Result<Self, RuntimeError> {
        Ok(Self {
            runtime: Runtime::new()?,
            repository,
            repositories,
            transport,
            secret_key,
            publish_catalog: true,
            catalog: RwLock::default(),
            loaded: RwLock::new(HashMap::new()),
            background_notify: Arc::new(tokio::sync::Notify::new()),
        })
    }

    pub(crate) fn notify_background(&self) {
        self.background_notify.notify_one();
    }

    pub(crate) fn background_notifier(&self) -> Arc<tokio::sync::Notify> {
        Arc::clone(&self.background_notify)
    }

    pub(crate) fn repository(&self) -> &Arc<dyn PluginRepository> {
        &self.repository
    }

    pub(crate) fn transport(&self) -> &Arc<dyn Transport> {
        &self.transport
    }
    pub(crate) async fn ensure_loaded(
        &self,
        installation: &Installation,
    ) -> Result<Arc<Loaded>, String> {
        if let Some(loaded) = self.current(installation.id, installation.revision) {
            return Ok(loaded);
        }
        match self.load(installation).await {
            Ok(loaded) => {
                self.host_line(
                    installation,
                    LogLevel::Info,
                    format!("Loaded revision {}.", installation.revision),
                )
                .await;
                Ok(loaded)
            }
            Err(LoadFailure::Load(error)) => {
                self.turn_off_failed(installation, &error).await;
                Err(format!(
                    "{} failed to load at the {} step: {}",
                    installation.name, error.step, error.message
                ))
            }
            Err(LoadFailure::Storage(error)) => Err(format!(
                "Failed to read {} from storage: {error}",
                installation.name
            )),
        }
    }
    #[must_use]
    pub fn publishing_catalog(mut self, publish: bool) -> Self {
        self.publish_catalog = publish;
        self
    }
    pub fn has_secret_key(&self) -> bool {
        self.secret_key.is_some()
    }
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
            AssertUnwindSafe(self.load_or_turn_off(installation))
                .catch_unwind()
                .map(|loaded| {
                    loaded.unwrap_or_else(|_| {
                        tracing::error!(
                            target: LOG_TARGET,
                            installation_id = %installation.id,
                            plugin = installation.name,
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
        self.notify_background();
        LoadSummary {
            loaded,
            failed: results.len() - loaded,
        }
    }
    pub async fn catalog_from_db(&self) -> Result<PluginCatalog, PluginError> {
        let installations = self.repository.list_installations().await?;
        Ok(PluginCatalog {
            plugins: installations
                .into_iter()
                .filter(|installation| installation.enabled)
                .map(|installation| CatalogPlugin {
                    id: installation.id.to_string(),
                    name: installation.name,
                    summary: installation.manifest.plugin.summary,
                    functions: installation.functions,
                    triggers: if installation.limits.background_allowed {
                        installation.triggers
                    } else {
                        Vec::new()
                    },
                })
                .collect(),
        })
    }
    pub async fn refresh_catalog(&self) -> Result<PluginCatalog, PluginError> {
        let catalog = self.catalog_from_db().await?;
        *self.catalog.write().unwrap_or_else(PoisonError::into_inner) = Arc::new(catalog.clone());
        if self.publish_catalog {
            set_catalog(catalog.clone());
        }
        Ok(catalog)
    }
    pub fn catalog(&self) -> Arc<PluginCatalog> {
        Arc::clone(&self.catalog.read().unwrap_or_else(PoisonError::into_inner))
    }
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
                    installation_id = %installation.id,
                    plugin = installation.name,
                    error = &error as &dyn std::error::Error,
                    "Failed to read a plugin installation to load it"
                );
                false
            }
        }
    }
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
                    installation_id = %installation.id,
                    plugin = installation.name,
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
    fn forget_up_to(&self, id: Uuid, revision: i64) {
        let mut loaded = self.loaded.write().unwrap_or_else(PoisonError::into_inner);
        if loaded
            .get(&id)
            .is_some_and(|loaded| loaded.revision() <= revision)
        {
            loaded.remove(&id);
        }
    }
    async fn host_line(&self, installation: &Installation, level: LogLevel, message: String) {
        let line = NewLogLine {
            level,
            source: LogSource::Host,
            message,
            call_id: None,
            automation_id: None,
            document_id: None,
        };
        self.append(installation.id, &installation.name, &[line])
            .await;
    }
    async fn append(&self, id: Uuid, plugin_name: &str, lines: &[NewLogLine]) {
        for line in lines {
            trace_line(id, plugin_name, line);
        }
        if let Err(error) = self.repository.append_logs(id, lines).await {
            tracing::error!(
                target: LOG_TARGET,
                installation_id = %id,
                plugin = plugin_name,
                error = &error as &dyn std::error::Error,
                "Failed to write a plugin's log"
            );
        }
    }
    pub async fn call(
        &self,
        installation_id: Uuid,
        function: &str,
        args: Vec<Value>,
        context: &CallContext,
    ) -> PluginAnswer {
        self.call_timed(installation_id, function, args, context)
            .await
            .0
    }
    pub async fn call_timed(
        &self,
        installation_id: Uuid,
        function: &str,
        args: Vec<Value>,
        context: &CallContext,
    ) -> (PluginAnswer, Duration) {
        let started = std::time::Instant::now();
        let unreachable = |label: &str, error: &RepositoryError| {
            tracing::error!(
                target: LOG_TARGET,
                installation_id = %installation_id,
                plugin = label,
                error = error as &dyn std::error::Error,
                "Failed to read a plugin installation for a call"
            );
            format!("{label} cannot be reached now")
        };
        let state = match self.repository.revision_and_state(installation_id).await {
            Ok(Some(state)) => state,
            Ok(None) => {
                return (
                    Err("this plugin is not installed".to_owned()),
                    started.elapsed(),
                );
            }
            Err(error) => return (Err(unreachable("this plugin", &error)), started.elapsed()),
        };
        let label = state.name.clone();
        if !state.enabled {
            self.forget(state.id);
            return (Err(format!("{label} is off")), started.elapsed());
        }
        let loaded = if let Some(loaded) = self.current(state.id, state.revision) {
            loaded
        } else {
            let installation = match self.repository.get_installation(state.id).await {
                Ok(Some(installation)) => installation,
                Ok(None) => return (Err(format!("{label} is not installed")), started.elapsed()),
                Err(error) => return (Err(unreachable(&label, &error)), started.elapsed()),
            };
            if !installation.enabled {
                return (Err(format!("{label} is off")), started.elapsed());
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
                    return (
                        Err(if self.turn_off_failed(&installation, &error).await {
                            format!(
                                "{label} is off: it failed to load at the {} step",
                                error.step
                            )
                        } else {
                            format!("{label} failed to load at the {} step", error.step)
                        }),
                        started.elapsed(),
                    );
                }
                Err(LoadFailure::Storage(error)) => {
                    return (Err(unreachable(&label, &error)), started.elapsed());
                }
            }
        };
        let call_id = Uuid::now_v7();
        let line = |line: LogLine| NewLogLine {
            level: line.level,
            source: line.source,
            message: line.message,
            call_id: Some(call_id),
            automation_id: context.automation_id.clone(),
            document_id: context.document_id,
        };
        let mut lines: Vec<NewLogLine> = Vec::new();
        let mut total_duration = Duration::ZERO;
        let mut answer = Err(
            "The plugin's store changed while the call was running: its writes were not kept."
                .to_owned(),
        );

        for attempt in 0..MAX_STORAGE_CAS_ATTEMPTS {
            let before = match self.repository.storage(state.id).await {
                Ok(storage) => storage,
                Err(error) => return (Err(unreachable(&label, &error)), started.elapsed()),
            };
            let outcome = loaded
                .call(
                    function,
                    args.clone(),
                    planrs_plugins::CallContext {
                        storage: before.clone(),
                        transport: self.transport.clone(),
                    },
                )
                .await;
            total_duration += outcome.duration;
            lines = outcome.logs.into_iter().map(line).collect();
            answer = outcome.answer;
            let Some(after) = outcome.storage else {
                break;
            };
            if answer.is_err() {
                break;
            }
            let change = StorageChange::between(&before, &after);
            match self
                .repository
                .commit_storage(state.id, &change, loaded.limits().storage_bytes)
                .await
            {
                Ok(()) => break,
                Err(RepositoryError::PluginStorageFull) => {
                    let why =
                        "The plugin's store is full (quota-exceeded): its writes were not kept.";
                    lines.push(line(LogLine {
                        level: LogLevel::Error,
                        source: LogSource::Host,
                        message: why.to_owned(),
                    }));
                    answer = Err(why.to_owned());
                    break;
                }
                Err(RepositoryError::PluginStorageConflict) => {
                    if outcome.requests == 0 && attempt + 1 < MAX_STORAGE_CAS_ATTEMPTS {
                        continue;
                    }
                    if outcome.requests > 0
                        && let Ok(current) = self.repository.storage(state.id).await
                    {
                        let already_converged = change
                            .set
                            .iter()
                            .all(|(key, value)| current.get(key) == Some(value))
                            && change.removed.iter().all(|key| !current.contains_key(key));
                        if already_converged {
                            break;
                        }
                    }
                    let why = "The plugin's store changed while the call was running: its writes were not kept.";
                    lines.push(line(LogLine {
                        level: LogLevel::Warn,
                        source: LogSource::Host,
                        message: why.to_owned(),
                    }));
                    answer = Err(why.to_owned());
                    break;
                }
                Err(error) => {
                    tracing::error!(
                        target: LOG_TARGET,
                        installation_id = %state.id,
                        plugin = label,
                        error = &error as &dyn std::error::Error,
                        "Failed to write a plugin's store"
                    );
                    answer = Err("The plugin's store cannot be written now.".to_owned());
                    break;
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
                total_duration.as_millis()
            ),
        }));
        self.append(state.id, &label, &lines).await;
        (answer, total_duration)
    }
}
fn trace_line(installation_id: Uuid, plugin_name: &str, line: &NewLogLine) {
    let source = match line.source {
        LogSource::Plugin => "plugin",
        LogSource::Host => "host",
    };
    let message = &line.message;
    let call_id = line.call_id.map(|id| id.to_string());
    let automation_id = line.automation_id.as_deref();
    match line.level {
        LogLevel::Debug => {
            tracing::debug!(target: LOG_TARGET, installation_id = %installation_id, plugin = plugin_name, source, call_id, automation_id, "{message}");
        }
        LogLevel::Info => {
            tracing::info!(target: LOG_TARGET, installation_id = %installation_id, plugin = plugin_name, source, call_id, automation_id, "{message}");
        }
        LogLevel::Warn => {
            tracing::warn!(target: LOG_TARGET, installation_id = %installation_id, plugin = plugin_name, source, call_id, automation_id, "{message}");
        }
        LogLevel::Error => {
            tracing::error!(target: LOG_TARGET, installation_id = %installation_id, plugin = plugin_name, source, call_id, automation_id, "{message}");
        }
    }
}
