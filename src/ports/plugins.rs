use std::collections::BTreeMap;

use chrono::{DateTime, Utc};
use planrs_automation::plugins::{PluginFunction, PluginTrigger};
use planrs_plugins::{Grant, Limits, LogLevel, LogSource, Manifest, secrets::Sealed};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use uuid::Uuid;

use super::error::RepositoryResult;
pub const KEPT_LOG_LINES: i64 = 50_000;
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PluginIndexRecord {
    pub id: Uuid,
    pub url: String,
    pub name: String,
    pub added_by: Option<Uuid>,
    pub added_at: DateTime<Utc>,
    pub last_error: Option<String>,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DisabledReason {
    Admin,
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
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StoredLoadError {
    pub step: String,
    pub message: String,
    pub at: DateTime<Utc>,
}
#[derive(Debug, Clone, PartialEq)]
pub struct Installation {
    pub id: Uuid,
    pub name: String,
    pub index_id: Option<Uuid>,
    pub plugin_id: String,
    pub version: String,
    pub sha256: String,
    pub public_key: String,
    pub manifest: Manifest,
    pub functions: Vec<PluginFunction>,
    pub triggers: Vec<PluginTrigger>,
    pub settings: Map<String, Value>,
    pub grants: Vec<Grant>,
    pub limits: Limits,
    pub enabled: bool,
    pub disabled_reason: Option<DisabledReason>,
    pub load_error: Option<StoredLoadError>,
    pub revision: i64,
    pub created_by: Option<Uuid>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    pub secret_keys: Vec<String>,
    pub storage_used: u64,
}
pub type SecretChange = (String, Option<Sealed>);
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BackgroundStatus {
    Running,
    Restarting,
    Stopped,
    Failed,
    Disabled,
    NotGranted,
}

impl BackgroundStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Running => "running",
            Self::Restarting => "restarting",
            Self::Stopped => "stopped",
            Self::Failed => "failed",
            Self::Disabled => "disabled",
            Self::NotGranted => "not_granted",
        }
    }

    pub fn parse(text: &str) -> Option<Self> {
        match text {
            "running" => Some(Self::Running),
            "restarting" => Some(Self::Restarting),
            "stopped" => Some(Self::Stopped),
            "failed" => Some(Self::Failed),
            "disabled" => Some(Self::Disabled),
            "not_granted" => Some(Self::NotGranted),
            _ => None,
        }
    }
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BackgroundStateRecord {
    pub installation_id: Uuid,
    pub owner_id: Option<Uuid>,
    pub lease_until: Option<DateTime<Utc>>,
    pub status: BackgroundStatus,
    pub started_at: Option<DateTime<Utc>>,
    pub last_heartbeat_at: Option<DateTime<Utc>>,
    pub last_event_at: Option<DateTime<Utc>>,
    pub events_emitted: u64,
    pub restarts: u32,
    pub last_error: Option<String>,
    pub updated_at: DateTime<Utc>,
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InstallationState {
    pub id: Uuid,
    pub name: String,
    pub revision: i64,
    pub enabled: bool,
}
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct StorageChange {
    pub set: BTreeMap<String, Vec<u8>>,
    pub removed: Vec<String>,
}

impl StorageChange {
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
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NewLogLine {
    pub level: LogLevel,
    pub source: LogSource,
    pub message: String,
    pub call_id: Option<Uuid>,
    pub automation_id: Option<String>,
    pub document_id: Option<Uuid>,
}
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
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LogQuery {
    pub after: Option<i64>,
    pub before: Option<i64>,
    pub level: Option<LogLevel>,
    pub limit: usize,
}
pub fn level_text(level: LogLevel) -> &'static str {
    match level {
        LogLevel::Debug => "debug",
        LogLevel::Info => "info",
        LogLevel::Warn => "warn",
        LogLevel::Error => "error",
    }
}
pub fn level_from_text(text: &str) -> Option<LogLevel> {
    match text {
        "debug" => Some(LogLevel::Debug),
        "info" => Some(LogLevel::Info),
        "warn" => Some(LogLevel::Warn),
        "error" => Some(LogLevel::Error),
        _ => None,
    }
}
pub fn source_text(source: LogSource) -> &'static str {
    match source {
        LogSource::Plugin => "plugin",
        LogSource::Host => "host",
    }
}
pub fn source_from_text(text: &str) -> Option<LogSource> {
    match text {
        "plugin" => Some(LogSource::Plugin),
        "host" => Some(LogSource::Host),
        _ => None,
    }
}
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
pub fn storage_bytes(entries: &BTreeMap<String, Vec<u8>>) -> u64 {
    entries
        .iter()
        .map(|(key, value)| (key.len() + value.len()) as u64)
        .sum()
}

#[async_trait::async_trait]
pub trait PluginRepository: Send + Sync {
    async fn list_indexes(&self) -> RepositoryResult<Vec<PluginIndexRecord>>;
    async fn get_index(&self, id: Uuid) -> RepositoryResult<Option<PluginIndexRecord>>;
    async fn add_index(&self, index: &PluginIndexRecord) -> RepositoryResult<()>;
    async fn set_index_status(
        &self,
        id: Uuid,
        name: &str,
        last_error: Option<&str>,
    ) -> RepositoryResult<()>;
    async fn delete_index(&self, id: Uuid) -> RepositoryResult<bool>;
    async fn put_artifact(&self, sha256: &str, bytes: &[u8]) -> RepositoryResult<()>;
    async fn get_artifact(&self, sha256: &str) -> RepositoryResult<Option<Vec<u8>>>;
    async fn delete_unreferenced_artifacts(&self) -> RepositoryResult<u64>;

    async fn list_installations(&self) -> RepositoryResult<Vec<Installation>>;
    async fn get_installation(&self, id: Uuid) -> RepositoryResult<Option<Installation>>;
    async fn create_installation(
        &self,
        installation: &Installation,
        secrets: &[(String, Sealed)],
    ) -> RepositoryResult<()>;
    async fn update_installation(
        &self,
        installation: &Installation,
        secrets: &[SecretChange],
    ) -> RepositoryResult<Option<Installation>>;
    async fn rename_installation(
        &self,
        id: Uuid,
        name: &str,
    ) -> RepositoryResult<Option<Installation>>;
    async fn upgrade_installation(
        &self,
        installation: &Installation,
        secrets: &[SecretChange],
    ) -> RepositoryResult<Option<Installation>>;
    async fn delete_installation(&self, id: Uuid) -> RepositoryResult<bool>;
    async fn secrets(&self, id: Uuid) -> RepositoryResult<Vec<(String, Sealed)>>;
    async fn turn_off(
        &self,
        id: Uuid,
        revision: Option<i64>,
        reason: DisabledReason,
        load_error: Option<&StoredLoadError>,
    ) -> RepositoryResult<bool>;
    async fn turn_on(&self, id: Uuid) -> RepositoryResult<()>;
    async fn revision_and_state(&self, id: Uuid) -> RepositoryResult<Option<InstallationState>>;
    async fn bump_revision(&self, id: Uuid) -> RepositoryResult<bool>;

    async fn get_background_state(
        &self,
        id: Uuid,
    ) -> RepositoryResult<Option<BackgroundStateRecord>>;
    async fn list_background_states(&self) -> RepositoryResult<Vec<BackgroundStateRecord>>;
    async fn claim_background_lease(
        &self,
        installation_id: Uuid,
        owner_id: Uuid,
        now: DateTime<Utc>,
        lease_until: DateTime<Utc>,
    ) -> RepositoryResult<bool>;
    async fn renew_background_lease(
        &self,
        installation_id: Uuid,
        owner_id: Uuid,
        now: DateTime<Utc>,
        lease_until: DateTime<Utc>,
    ) -> RepositoryResult<bool>;
    async fn release_background_lease(
        &self,
        installation_id: Uuid,
        owner_id: Uuid,
        status: BackgroundStatus,
        restarts: Option<u32>,
        last_error: Option<&str>,
        now: DateTime<Utc>,
    ) -> RepositoryResult<()>;
    async fn record_background_event(
        &self,
        installation_id: Uuid,
        at: DateTime<Utc>,
    ) -> RepositoryResult<()>;
    async fn mark_background_healthy(
        &self,
        installation_id: Uuid,
        owner_id: Uuid,
        now: DateTime<Utc>,
    ) -> RepositoryResult<()>;
    async fn reset_background_state(
        &self,
        installation_id: Uuid,
        status: BackgroundStatus,
        now: DateTime<Utc>,
    ) -> RepositoryResult<()>;
    async fn storage(&self, id: Uuid) -> RepositoryResult<BTreeMap<String, Vec<u8>>>;
    async fn storage_get(&self, id: Uuid, key: &str) -> RepositoryResult<Option<Vec<u8>>>;
    async fn storage_keys(&self, id: Uuid) -> RepositoryResult<Vec<String>>;
    async fn commit_storage(
        &self,
        id: Uuid,
        change: &StorageChange,
        quota: u64,
    ) -> RepositoryResult<()>;
    async fn clear_storage(&self, id: Uuid) -> RepositoryResult<()>;
    async fn storage_used(&self, id: Uuid) -> RepositoryResult<u64>;

    async fn append_logs(&self, id: Uuid, lines: &[NewLogLine]) -> RepositoryResult<()>;
    async fn log_page(&self, id: Uuid, query: &LogQuery) -> RepositoryResult<Vec<StoredLogLine>>;
    async fn trim_logs(&self, before: DateTime<Utc>, keep_newest: i64) -> RepositoryResult<u64>;
}
