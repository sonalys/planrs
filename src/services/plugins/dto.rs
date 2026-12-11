//! Request, view, context, and error types for the server plugin service.

use std::collections::BTreeMap;

use chrono::{DateTime, Utc};
use planrs_automation::plugins::{PluginFunction, PluginTrigger};
use planrs_plugins::manifest::SettingKind;
use planrs_plugins::{CompatibilityReport, Grant, Limits, LogLevel, Manifest, key_fingerprint};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use uuid::Uuid;

use crate::ports::{
    error::RepositoryError,
    plugins::{
        BackgroundStateRecord, BackgroundStatus, DisabledReason, Installation, PluginIndexRecord,
        StoredLoadError,
    },
};

// ---------------------------------------------------------------------------
// Errors and requests
// ---------------------------------------------------------------------------

/// A problem with what an administrator sent, by field (`settings.level`,
/// `secrets.token`, `name`, `grants[0]`, `acknowledge_breaking`).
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

/// `POST /api/admin/plugins/indexes` (`FR-PLUGIN-002`: URL only).
#[derive(Debug, Clone, Deserialize)]
pub struct AddIndexRequest {
    pub url: String,
}

/// `POST /api/admin/plugins/inspect` (`FR-PLUGIN-010`, `FR-PLUGIN-080`).
#[derive(Debug, Clone, Deserialize)]
pub struct InspectRequest {
    pub index_id: Uuid,
    pub plugin_id: String,
    pub version: String,
    /// Optional expected developer public key to compare against (`FR-PLUGIN-080`).
    #[serde(default)]
    pub expected_public_key: Option<String>,
}

/// `POST /api/admin/plugins/{id}/inspect-update` (`FR-PLUGIN-083`).
#[derive(Debug, Clone, Deserialize)]
pub struct InspectUpdateRequest {
    pub index_id: Uuid,
    pub version: String,
}

/// Limits as an administrator sends them; each one not sent keeps its
/// current value (the manifest's request when installing).
#[derive(Debug, Clone, Copy, Default, Deserialize)]
pub struct LimitsRequest {
    pub memory_mib: Option<u32>,
    pub call_timeout_ms: Option<u64>,
    pub request_timeout_ms: Option<u64>,
    pub requests_per_call: Option<u32>,
    pub storage_bytes: Option<u64>,
    pub background_allowed: Option<bool>,
    pub background_requests_per_minute: Option<u32>,
    pub background_events_per_minute: Option<u32>,
}

impl LimitsRequest {
    /// `base` with the limits sent, clamped to server bounds
    /// (`FR-PLUGIN-016`, `FR-PLUGIN-092`, `FR-PLUGIN-103`).
    pub fn over(self, base: Limits) -> Limits {
        Limits {
            memory_mib: self.memory_mib.unwrap_or(base.memory_mib),
            call_timeout_ms: self.call_timeout_ms.unwrap_or(base.call_timeout_ms),
            request_timeout_ms: self.request_timeout_ms.unwrap_or(base.request_timeout_ms),
            requests_per_call: self.requests_per_call.unwrap_or(base.requests_per_call),
            storage_bytes: self.storage_bytes.unwrap_or(base.storage_bytes),
            background_allowed: self.background_allowed.unwrap_or(base.background_allowed),
            background_requests_per_minute: self
                .background_requests_per_minute
                .unwrap_or(base.background_requests_per_minute),
            background_events_per_minute: self
                .background_events_per_minute
                .unwrap_or(base.background_events_per_minute),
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
    /// Editable human-readable display name (`FR-PLUGIN-101`, `DR-0095`);
    /// defaults to the plugin manifest's `plugin.name` when omitted.
    #[serde(default)]
    pub name: Option<String>,
    /// Optional developer public key the administrator wants verified
    /// (`FR-PLUGIN-080`).
    #[serde(default)]
    pub expected_public_key: Option<String>,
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
/// one; a secret sent as `null` or empty is cleared; sending `name` renames
/// the installation without breaking existing automations (`FR-PLUGIN-102`).
#[derive(Debug, Clone, Default, Deserialize)]
pub struct UpdateRequest {
    #[serde(default)]
    pub name: Option<String>,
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

/// `POST /api/admin/plugins/{id}/upgrade` (`FR-PLUGIN-083`, `FR-PLUGIN-084`).
#[derive(Debug, Clone, Deserialize)]
pub struct UpgradeRequest {
    pub index_id: Uuid,
    pub version: String,
    #[serde(default)]
    pub settings: Option<Map<String, Value>>,
    #[serde(default)]
    pub secrets: Option<BTreeMap<String, Option<String>>>,
    #[serde(default)]
    pub grants: Option<Vec<Grant>>,
    #[serde(default)]
    pub limits: Option<LimitsRequest>,
    /// Must be `true` when the upgrade has breaking API/manifest changes.
    #[serde(default)]
    pub acknowledge_breaking: bool,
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

/// Live status and operational telemetry for an installation's single
/// persistent background activity (`FR-PLUGIN-097`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct BackgroundStatusView {
    pub status: BackgroundStatus,
    pub started_at: Option<DateTime<Utc>>,
    pub last_heartbeat_at: Option<DateTime<Utc>>,
    pub last_event_at: Option<DateTime<Utc>>,
    pub events_emitted: u64,
    pub restarts: u32,
    pub last_error: Option<String>,
}

/// An installation as an administrator sees it: never a secret's value
/// (`FR-PLUGIN-033`), only whether each is set (`FR-PLUGIN-031`).
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct InstallationView {
    pub id: Uuid,
    /// Editable display name of this installation (`FR-PLUGIN-101`, `FR-PLUGIN-102`).
    pub name: String,
    /// Original plugin name declared in the manifest.
    pub plugin_name: String,
    pub index_id: Option<Uuid>,
    pub plugin_id: String,
    pub summary: String,
    pub version: String,
    pub sha256: String,
    pub public_key: String,
    pub public_key_fingerprint: String,
    pub icon: Option<String>,
    pub capabilities: Vec<String>,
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
    pub triggers: Vec<PluginTrigger>,
    pub background: Option<BackgroundStatusView>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

impl InstallationView {
    pub fn from_installation(
        installation: Installation,
        state: Option<BackgroundStateRecord>,
    ) -> Self {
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
        let capabilities = installation.manifest.effective_capabilities_for(
            !installation.functions.is_empty(),
            !installation.triggers.is_empty(),
        );
        let public_key_fingerprint = key_fingerprint(&installation.public_key).unwrap_or_default();
        let background = installation.manifest.has_background().then(|| {
            let now = Utc::now();
            let status = if !installation.enabled {
                BackgroundStatus::Disabled
            } else if !installation.limits.background_allowed {
                BackgroundStatus::NotGranted
            } else if let Some(record) = &state {
                if record.status == BackgroundStatus::Running
                    && record.lease_until.is_some_and(|until| until <= now)
                {
                    BackgroundStatus::Stopped
                } else {
                    record.status
                }
            } else {
                BackgroundStatus::Stopped
            };
            BackgroundStatusView {
                status,
                started_at: state.as_ref().and_then(|record| record.started_at),
                last_heartbeat_at: state.as_ref().and_then(|record| record.last_heartbeat_at),
                last_event_at: state.as_ref().and_then(|record| record.last_event_at),
                events_emitted: state.as_ref().map_or(0, |record| record.events_emitted),
                restarts: state.as_ref().map_or(0, |record| record.restarts),
                last_error: state.and_then(|record| record.last_error),
            }
        });
        Self {
            id: installation.id,
            name: installation.name,
            plugin_name: installation.manifest.plugin.name.clone(),
            index_id: installation.index_id,
            plugin_id: installation.plugin_id,
            summary: installation.manifest.plugin.summary.clone(),
            version: installation.version,
            sha256: installation.sha256,
            public_key: installation.public_key,
            public_key_fingerprint,
            icon: installation.manifest.plugin.icon.clone(),
            capabilities,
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
            triggers: installation.triggers,
            background,
            created_at: installation.created_at,
            updated_at: installation.updated_at,
        }
    }
}

impl From<Installation> for InstallationView {
    fn from(installation: Installation) -> Self {
        Self::from_installation(installation, None)
    }
}

/// `GET /api/admin/plugins`.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct InstallationsView {
    /// Whether `PLANRS_SECRET_KEY` is set, so secrets can be saved.
    pub secret_key: bool,
    pub installations: Vec<InstallationView>,
}

/// An index an administrator added (`FR-PLUGIN-002`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct IndexView {
    pub id: Uuid,
    pub url: String,
    pub name: String,
    pub added_at: DateTime<Utc>,
    pub last_error: Option<String>,
}

impl From<PluginIndexRecord> for IndexView {
    fn from(record: PluginIndexRecord) -> Self {
        Self {
            id: record.id,
            url: record.url,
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
    pub signature: String,
}

/// One existing installation of a store plugin (`FR-PLUGIN-004`, `DR-0095`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct StoreInstalledView {
    pub id: Uuid,
    pub name: String,
}

/// One plugin in the store, with its developer key, bundled icon,
/// capabilities, and installed instances.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct StorePluginView {
    pub id: String,
    pub name: String,
    pub summary: String,
    pub publisher: String,
    pub homepage: String,
    pub license: String,
    pub public_key: String,
    pub public_key_fingerprint: String,
    pub icon: Option<String>,
    pub capabilities: Vec<String>,
    pub versions: Vec<StoreVersionView>,
    pub installed: Vec<StoreInstalledView>,
}

/// One index in the store: its plugins, or why it cannot be read.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct StoreIndexView {
    pub id: Uuid,
    pub url: String,
    pub name: String,
    pub description: String,
    pub error: Option<String>,
    pub plugins: Vec<StorePluginView>,
}

/// A newer version detected for an installed plugin (`FR-PLUGIN-082`, `DR-0095`).
#[allow(clippy::struct_excessive_bools)]
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct AvailableUpdateView {
    pub installation_id: Uuid,
    pub name: String,
    pub plugin_id: String,
    pub current_version: String,
    pub latest_version: String,
    pub index_id: Uuid,
    pub index_name: String,
    pub major_bump: bool,
    pub host_changed: bool,
    pub host_unsupported: bool,
    pub key_mismatch: bool,
}

/// `GET /api/admin/plugins/store` (`FR-PLUGIN-004`, `FR-PLUGIN-082`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct StoreView {
    pub indexes: Vec<StoreIndexView>,
    pub updates: Vec<AvailableUpdateView>,
}

/// `POST /api/admin/plugins/inspect` (`FR-PLUGIN-010`, `FR-PLUGIN-080`).
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct InspectView {
    pub sha256: String,
    pub public_key: String,
    pub public_key_fingerprint: String,
    pub signature_verified: bool,
    pub manifest: Option<Manifest>,
    pub functions: Vec<PluginFunction>,
    pub triggers: Vec<PluginTrigger>,
    pub capabilities: Vec<String>,
    /// Every problem that stops it from being installed.
    pub problems: Vec<String>,
}

/// `POST /api/admin/plugins/{id}/inspect-update` (`FR-PLUGIN-083`).
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct InspectUpdateView {
    pub sha256: String,
    pub public_key: String,
    pub public_key_fingerprint: String,
    pub signature_verified: bool,
    pub manifest: Option<Manifest>,
    pub functions: Vec<PluginFunction>,
    pub triggers: Vec<PluginTrigger>,
    pub capabilities: Vec<String>,
    pub compatibility: Option<CompatibilityReport>,
    /// Every problem that stops this update from being applied.
    pub problems: Vec<String>,
}

/// How loading every enabled installation went.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct LoadSummary {
    pub loaded: usize,
    pub failed: usize,
}
