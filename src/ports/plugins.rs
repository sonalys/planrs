//! What the server keeps of WebAssembly plugins (DR-0072, `FR-PLUGIN`): the
//! indexes an administrator trusts, the plugin files, the installations with
//! their settings, sealed secrets, grants, limits, state, and revision, each
//! installation's store, and its log.
//!
//! The database is the only thing servers share (DR-0072): every change to
//! an installation raises its revision, and a server reads the revision and
//! the state before each call (`FR-PLUGIN-024`).

use std::collections::BTreeMap;

use chrono::{DateTime, Utc};
use planrs_automation::plugins::PluginFunction;
use planrs_plugins::{Grant, Limits, LogLevel, LogSource, Manifest, secrets::Sealed};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use uuid::Uuid;

use super::error::RepositoryResult;

/// The most log lines an installation keeps (`FR-PLUGIN-062`).
pub const KEPT_LOG_LINES: i64 = 50_000;

/// An index an administrator added (`FR-PLUGIN-002`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PluginIndexRecord {
    pub id: Uuid,
    pub url: String,
    /// The name the index gave itself when it was last read.
    pub name: String,
    pub added_by: Option<Uuid>,
    pub added_at: DateTime<Utc>,
    /// Why the index could not be read the last time.
    pub last_error: Option<String>,
}

/// Why an installation is off (`FR-PLUGIN-023`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DisabledReason {
    /// An administrator turned it off.
    Admin,
    /// It failed to load (`FR-PLUGIN-021`).
    LoadFailed,
}

impl DisabledReason {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Admin => "admin",
            Self::LoadFailed => "load_failed",
        }
    }

    pub fn parse(text: &str) -> Option<Self> {
        match text {
            "admin" => Some(Self::Admin),
            "load_failed" => Some(Self::LoadFailed),
            _ => None,
        }
    }
}

/// The last load that failed: its step, why (secrets replaced), and when
/// (`FR-PLUGIN-021`, `FR-PLUGIN-023`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StoredLoadError {
    pub step: String,
    pub message: String,
    pub at: DateTime<Utc>,
}

/// One installation of one plugin version under an alias.
#[derive(Debug, Clone, PartialEq)]
pub struct Installation {
    pub id: Uuid,
    pub alias: String,
    /// The index it was installed from; `None` once the index is removed
    /// (`FR-PLUGIN-005`).
    pub index_id: Option<Uuid>,
    pub plugin_id: String,
    pub version: String,
    /// The SHA-256 of its plugin file.
    pub sha256: String,
    /// The developer's base64 ed25519 public key pinned at install time (`FR-PLUGIN-080`).
    pub public_key: String,
    pub manifest: Manifest,
    pub functions: Vec<PluginFunction>,
    /// The settings, without the secrets.
    pub settings: Map<String, Value>,
    pub grants: Vec<Grant>,
    pub limits: Limits,
    pub enabled: bool,
    pub disabled_reason: Option<DisabledReason>,
    pub load_error: Option<StoredLoadError>,
    /// Raised by every change (`FR-PLUGIN-018`).
    pub revision: i64,
    pub created_by: Option<Uuid>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    /// The keys of the secrets that are set; read only.
    pub secret_keys: Vec<String>,
    /// How many bytes its store holds, keys and values; read only.
    pub storage_used: u64,
}

/// A secret's new value, sealed, or `None` to clear it.
pub type SecretChange = (String, Option<Sealed>);

/// The revision and the state a server reads before a call
/// (`FR-PLUGIN-024`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct InstallationState {
    pub id: Uuid,
    pub revision: i64,
    pub enabled: bool,
}

/// What a call changed in its installation's store: the keys it set and
/// the keys it removed, against the store it was given (`FR-PLUGIN-057`).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct StorageChange {
    pub set: BTreeMap<String, Vec<u8>>,
    pub removed: Vec<String>,
}

impl StorageChange {
    /// The change from `before` to `after`.
    pub fn between(before: &BTreeMap<String, Vec<u8>>, after: &BTreeMap<String, Vec<u8>>) -> Self {
        Self {
            set: after
                .iter()
                .filter(|(key, value)| before.get(*key) != Some(*value))
                .map(|(key, value)| (key.clone(), value.clone()))
                .collect(),
            removed: before
                .keys()
                .filter(|key| !after.contains_key(*key))
                .cloned()
                .collect(),
        }
    }

    pub fn is_empty(&self) -> bool {
        self.set.is_empty() && self.removed.is_empty()
    }
}

/// A log line to append.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NewLogLine {
    pub level: LogLevel,
    pub source: LogSource,
    pub message: String,
    pub call_id: Option<Uuid>,
    pub automation_id: Option<String>,
    pub document_id: Option<Uuid>,
}

/// A stored log line (`FR-PLUGIN-064`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct StoredLogLine {
    pub id: i64,
    pub at: DateTime<Utc>,
    pub level: LogLevel,
    pub source: LogSource,
    pub message: String,
    pub call_id: Option<Uuid>,
    pub automation_id: Option<String>,
    pub document_id: Option<Uuid>,
}

/// Which lines of a log to read: after or before a line id, at least a
/// level, at most `limit`. Without `after`, the newest lines (before
/// `before` when given). Always oldest first.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LogQuery {
    pub after: Option<i64>,
    pub before: Option<i64>,
    pub level: Option<LogLevel>,
    pub limit: usize,
}

/// The text a level is stored as.
pub fn level_text(level: LogLevel) -> &'static str {
    match level {
        LogLevel::Debug => "debug",
        LogLevel::Info => "info",
        LogLevel::Warn => "warn",
        LogLevel::Error => "error",
    }
}

/// The level stored as `text`.
pub fn level_from_text(text: &str) -> Option<LogLevel> {
    match text {
        "debug" => Some(LogLevel::Debug),
        "info" => Some(LogLevel::Info),
        "warn" => Some(LogLevel::Warn),
        "error" => Some(LogLevel::Error),
        _ => None,
    }
}

/// The text a source is stored as.
pub fn source_text(source: LogSource) -> &'static str {
    match source {
        LogSource::Plugin => "plugin",
        LogSource::Host => "host",
    }
}

/// The source stored as `text`.
pub fn source_from_text(text: &str) -> Option<LogSource> {
    match text {
        "plugin" => Some(LogSource::Plugin),
        "host" => Some(LogSource::Host),
        _ => None,
    }
}

/// The levels at least `level`, as stored.
pub fn levels_from(level: Option<LogLevel>) -> Vec<&'static str> {
    [
        LogLevel::Debug,
        LogLevel::Info,
        LogLevel::Warn,
        LogLevel::Error,
    ]
    .into_iter()
    .filter(|candidate| level.is_none_or(|level| *candidate >= level))
    .map(level_text)
    .collect()
}

/// How many bytes a store holds: its keys' and values' bytes
/// (`FR-PLUGIN-056`).
pub fn storage_bytes(entries: &BTreeMap<String, Vec<u8>>) -> u64 {
    entries
        .iter()
        .map(|(key, value)| (key.len() + value.len()) as u64)
        .sum()
}

#[async_trait::async_trait]
pub trait PluginRepository: Send + Sync {
    // Indexes (FR-PLUGIN-002–005).

    async fn list_indexes(&self) -> RepositoryResult<Vec<PluginIndexRecord>>;
    async fn get_index(&self, id: Uuid) -> RepositoryResult<Option<PluginIndexRecord>>;
    /// Adds an index; [`RepositoryError::PluginIndexTaken`] when its URL is
    /// already added.
    ///
    /// [`RepositoryError::PluginIndexTaken`]: super::error::RepositoryError::PluginIndexTaken
    async fn add_index(&self, index: &PluginIndexRecord) -> RepositoryResult<()>;
    /// Keeps the name an index gave and why it could not be read, if not.
    async fn set_index_status(
        &self,
        id: Uuid,
        name: &str,
        last_error: Option<&str>,
    ) -> RepositoryResult<()>;
    /// Removes an index, keeping the installations made from it
    /// (`FR-PLUGIN-005`). False when there was none.
    async fn delete_index(&self, id: Uuid) -> RepositoryResult<bool>;

    // Plugin files (FR-PLUGIN-012).

    /// Keeps a plugin file under its SHA-256; one already kept stays.
    async fn put_artifact(&self, sha256: &str, bytes: &[u8]) -> RepositoryResult<()>;
    async fn get_artifact(&self, sha256: &str) -> RepositoryResult<Option<Vec<u8>>>;
    /// Removes the files no installation uses; how many.
    async fn delete_unreferenced_artifacts(&self) -> RepositoryResult<u64>;

    // Installations (FR-PLUGIN-014–024).

    async fn list_installations(&self) -> RepositoryResult<Vec<Installation>>;
    async fn get_installation(&self, id: Uuid) -> RepositoryResult<Option<Installation>>;
    async fn get_installation_by_alias(
        &self,
        alias: &str,
    ) -> RepositoryResult<Option<Installation>>;
    /// Adds an installation and its secrets;
    /// [`RepositoryError::PluginAliasTaken`] when another has its alias.
    ///
    /// [`RepositoryError::PluginAliasTaken`]: super::error::RepositoryError::PluginAliasTaken
    async fn create_installation(
        &self,
        installation: &Installation,
        secrets: &[(String, Sealed)],
    ) -> RepositoryResult<()>;
    /// Saves an installation's settings, grants, limits, and state, and the
    /// secret changes, raising its revision; the installation as saved, or
    /// `None` when there is none.
    async fn update_installation(
        &self,
        installation: &Installation,
        secrets: &[SecretChange],
    ) -> RepositoryResult<Option<Installation>>;
    /// Upgrades an installation in place to a new verified artifact, manifest,
    /// functions, settings, grants, limits, and state, raising its revision
    /// while preserving id, alias, storage, logs, and pinned developer key
    /// (`FR-PLUGIN-084`).
    async fn upgrade_installation(
        &self,
        installation: &Installation,
        secrets: &[SecretChange],
    ) -> RepositoryResult<Option<Installation>>;
    /// Removes an installation with its secrets, store, and log
    /// (`FR-PLUGIN-017`). False when there was none.
    async fn delete_installation(&self, id: Uuid) -> RepositoryResult<bool>;
    /// An installation's secrets, sealed.
    async fn secrets(&self, id: Uuid) -> RepositoryResult<Vec<(String, Sealed)>>;
    /// Turns an installation off, keeping why, and raises its revision.
    /// With `revision`, only while the installation is still at it (the
    /// revision that failed to load), so a newer one saved meanwhile stays
    /// as it is. False when nothing was turned off.
    async fn turn_off(
        &self,
        id: Uuid,
        revision: Option<i64>,
        reason: DisabledReason,
        load_error: Option<&StoredLoadError>,
    ) -> RepositoryResult<bool>;
    /// Turns an installation on, clearing why it was off, and raises its
    /// revision.
    async fn turn_on(&self, id: Uuid) -> RepositoryResult<()>;
    /// The revision and the state of the installation `alias`
    /// (`FR-PLUGIN-024`).
    async fn revision_and_state(&self, alias: &str) -> RepositoryResult<Option<InstallationState>>;

    // The store (FR-PLUGIN-056–058).

    /// An installation's store as it is now.
    async fn storage(&self, id: Uuid) -> RepositoryResult<BTreeMap<String, Vec<u8>>>;
    /// Writes a call's changes all together, checking in the same
    /// transaction that the store stays within `quota` bytes;
    /// [`RepositoryError::PluginStorageFull`] and nothing written otherwise
    /// (`FR-PLUGIN-057`).
    ///
    /// [`RepositoryError::PluginStorageFull`]: super::error::RepositoryError::PluginStorageFull
    async fn commit_storage(
        &self,
        id: Uuid,
        change: &StorageChange,
        quota: u64,
    ) -> RepositoryResult<()>;
    async fn clear_storage(&self, id: Uuid) -> RepositoryResult<()>;
    async fn storage_used(&self, id: Uuid) -> RepositoryResult<u64>;

    // Logs (FR-PLUGIN-060–064).

    async fn append_logs(&self, id: Uuid, lines: &[NewLogLine]) -> RepositoryResult<()>;
    async fn log_page(&self, id: Uuid, query: &LogQuery) -> RepositoryResult<Vec<StoredLogLine>>;
    /// Removes every line older than `before`, and each installation's
    /// lines past its `keep_newest` newest (`FR-PLUGIN-062`); how many.
    async fn trim_logs(&self, before: DateTime<Utc>, keep_newest: i64) -> RepositoryResult<u64>;
}
