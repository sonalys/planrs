//! Request and response DTOs for the Themes service and HTTP API (DR-0105).

use std::collections::BTreeMap;

use chrono::{DateTime, Utc};
use planrs_themes::{
    ContrastReport, ThemeCompatibilityReport, ThemeManifest, ThemePreview, ThemeProblem,
    ThemeSchemes, key_fingerprint,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use uuid::Uuid;

use crate::ports::themes::{ThemeIndexRecord, ThemeInstallation, ThemeSelection};

#[derive(Debug, Clone, Deserialize)]
pub struct AddThemeIndexRequest {
    pub url: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct InspectThemeRequest {
    pub index_id: Uuid,
    pub theme_id: String,
    pub version: String,
    #[serde(default)]
    pub expected_public_key: Option<String>,
}

/// Installs either a signed store theme (`index_id` + `theme_id` + `version`)
/// or a directly uploaded/imported `.planrstheme.json` manifest (`manifest`).
#[derive(Debug, Clone, Deserialize)]
pub struct InstallThemeRequest {
    #[serde(default)]
    pub index_id: Option<Uuid>,
    #[serde(default)]
    pub theme_id: Option<String>,
    #[serde(default)]
    pub version: Option<String>,
    #[serde(default)]
    pub expected_public_key: Option<String>,
    #[serde(default)]
    pub manifest: Option<Value>,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub is_workspace_default: bool,
}

const fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Deserialize)]
pub struct UpdateThemeRequest {
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub enabled: Option<bool>,
    #[serde(default)]
    pub is_workspace_default: Option<bool>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct InspectThemeUpdateRequest {
    pub index_id: Uuid,
    pub version: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct UpgradeThemeRequest {
    pub index_id: Uuid,
    pub version: String,
    #[serde(default)]
    pub acknowledge_breaking: bool,
}

/// Three-state JSON patch field distinguishing omitted, explicit `null`, and a
/// concrete value.
#[derive(Debug, Clone, Default)]
pub enum PatchOption<T> {
    #[default]
    Keep,
    Clear,
    Set(T),
}

fn deserialize_patch_option<'de, D, T>(deserializer: D) -> Result<PatchOption<T>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    Ok(match Option::<T>::deserialize(deserializer)? {
        Some(value) => PatchOption::Set(value),
        None => PatchOption::Clear,
    })
}

#[derive(Debug, Clone, Deserialize)]
pub struct UpdateAppearanceRequest {
    #[serde(default)]
    pub theme_selection: Option<ThemeSelection>,
    #[serde(default)]
    pub theme_installation_id: Option<Uuid>,
    #[serde(default)]
    pub theme_options: Option<BTreeMap<String, BTreeMap<String, Value>>>,
    /// Distinguishes omitted (keep), explicit `null` (clear), and a manifest.
    #[serde(default, deserialize_with = "deserialize_patch_option")]
    pub custom_theme: PatchOption<Value>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ThemeIndexView {
    pub id: Uuid,
    pub url: String,
    pub name: String,
    pub added_at: DateTime<Utc>,
    pub last_error: Option<String>,
}

impl From<ThemeIndexRecord> for ThemeIndexView {
    fn from(record: ThemeIndexRecord) -> Self {
        Self {
            id: record.id,
            url: record.url,
            name: record.name,
            added_at: record.added_at,
            last_error: record.last_error,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct ThemeInstallationsView {
    pub installations: Vec<ThemeInstallationView>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ThemeInstallationView {
    pub id: Uuid,
    pub name: String,
    pub theme_name: String,
    pub index_id: Option<Uuid>,
    pub theme_id: String,
    pub summary: String,
    pub version: String,
    pub sha256: String,
    pub public_key: Option<String>,
    pub public_key_fingerprint: Option<String>,
    pub icon: Option<String>,
    pub schemes: ThemeSchemes,
    pub tags: Vec<String>,
    pub preview: ThemePreview,
    pub enabled: bool,
    pub is_workspace_default: bool,
    pub revision: i64,
    pub manifest: ThemeManifest,
    pub contrast: ContrastReport,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

impl From<ThemeInstallation> for ThemeInstallationView {
    fn from(inst: ThemeInstallation) -> Self {
        let preview = inst.manifest.preview();
        let contrast = planrs_themes::audit_theme_contrast(&inst.manifest);
        let fp = inst
            .public_key
            .as_deref()
            .and_then(|pk| key_fingerprint(pk).ok());
        Self {
            id: inst.id,
            name: inst.name,
            theme_name: inst.manifest.name.clone(),
            index_id: inst.index_id,
            theme_id: inst.theme_id,
            summary: inst.manifest.summary.clone(),
            version: inst.version,
            sha256: inst.artifact_sha256,
            public_key: inst.public_key,
            public_key_fingerprint: fp,
            icon: inst.manifest.icon.clone(),
            schemes: inst.manifest.schemes,
            tags: inst.manifest.tags.clone(),
            preview,
            enabled: inst.enabled,
            is_workspace_default: inst.is_workspace_default,
            revision: inst.revision,
            manifest: inst.manifest,
            contrast,
            created_at: inst.created_at,
            updated_at: inst.updated_at,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct ThemeStoreView {
    pub indexes: Vec<ThemeStoreIndexView>,
    pub updates: Vec<AvailableThemeUpdateView>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ThemeStoreIndexView {
    pub id: Uuid,
    pub url: String,
    pub name: String,
    pub description: String,
    pub error: Option<String>,
    pub themes: Vec<ThemeStoreThemeView>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ThemeStoreThemeView {
    pub id: String,
    pub name: String,
    pub summary: String,
    pub publisher: String,
    pub homepage: String,
    pub license: String,
    pub public_key: String,
    pub public_key_fingerprint: String,
    pub icon: Option<String>,
    pub schemes: ThemeSchemes,
    pub tags: Vec<String>,
    pub preview: Option<ThemePreview>,
    pub versions: Vec<ThemeStoreVersionView>,
    pub installed: Vec<ThemeStoreInstalledView>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ThemeStoreVersionView {
    pub version: String,
    pub sha256: String,
    pub size: u64,
    pub schema: String,
    pub signature: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct ThemeStoreInstalledView {
    pub id: Uuid,
    pub name: String,
}

#[derive(Debug, Clone, Serialize)]
#[allow(
    clippy::struct_excessive_bools,
    reason = "JSON wire DTO mirroring AvailableUpdateView"
)]
pub struct AvailableThemeUpdateView {
    pub installation_id: Uuid,
    pub name: String,
    pub theme_id: String,
    pub current_version: String,
    pub latest_version: String,
    pub index_id: Uuid,
    pub index_name: String,
    pub major_bump: bool,
    pub schema_changed: bool,
    pub schema_unsupported: bool,
    pub key_mismatch: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct InspectThemeView {
    pub sha256: String,
    pub public_key: String,
    pub public_key_fingerprint: String,
    pub signature_verified: bool,
    pub manifest: Option<ThemeManifest>,
    pub preview: Option<ThemePreview>,
    pub contrast: Option<ContrastReport>,
    pub problems: Vec<ThemeProblem>,
}

#[derive(Debug, Clone, Serialize)]
pub struct InspectThemeUpdateView {
    pub sha256: String,
    pub public_key: String,
    pub public_key_fingerprint: String,
    pub signature_verified: bool,
    pub manifest: Option<ThemeManifest>,
    pub preview: Option<ThemePreview>,
    pub contrast: Option<ContrastReport>,
    pub compatibility: Option<ThemeCompatibilityReport>,
    pub problems: Vec<ThemeProblem>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ThemeCatalogView {
    pub workspace_default_id: Option<Uuid>,
    pub themes: Vec<CatalogThemeView>,
}

#[derive(Debug, Clone, Serialize)]
pub struct CatalogThemeView {
    pub id: Uuid,
    pub name: String,
    pub theme_id: String,
    pub version: String,
    pub summary: String,
    pub publisher: String,
    pub icon: Option<String>,
    pub schemes: ThemeSchemes,
    pub tags: Vec<String>,
    pub preview: ThemePreview,
    pub contrast: ContrastReport,
    pub is_workspace_default: bool,
    pub revision: i64,
    pub manifest: ThemeManifest,
}

impl From<ThemeInstallation> for CatalogThemeView {
    fn from(inst: ThemeInstallation) -> Self {
        let preview = inst.manifest.preview();
        let contrast = planrs_themes::audit_theme_contrast(&inst.manifest);
        Self {
            id: inst.id,
            name: inst.name,
            theme_id: inst.theme_id,
            version: inst.version,
            summary: inst.manifest.summary.clone(),
            publisher: inst.manifest.publisher.clone(),
            icon: inst.manifest.icon.clone(),
            schemes: inst.manifest.schemes,
            tags: inst.manifest.tags.clone(),
            preview,
            contrast,
            is_workspace_default: inst.is_workspace_default,
            revision: inst.revision,
            manifest: inst.manifest,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct UserAppearanceView {
    pub theme_selection: ThemeSelection,
    pub theme_installation_id: Option<Uuid>,
    pub theme_options: BTreeMap<String, BTreeMap<String, Value>>,
    pub custom_theme: Option<ThemeManifest>,
}
