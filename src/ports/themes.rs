use std::collections::BTreeMap;

use async_trait::async_trait;
use chrono::{DateTime, Utc};
use planrs_themes::ThemeManifest;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use uuid::Uuid;

use super::error::RepositoryResult;
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ThemeIndexRecord {
    pub id: Uuid,
    pub url: String,
    pub name: String,
    pub added_by: Option<Uuid>,
    pub added_at: DateTime<Utc>,
    pub last_error: Option<String>,
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ThemeInstallation {
    pub id: Uuid,
    pub name: String,
    pub index_id: Option<Uuid>,
    pub theme_id: String,
    pub version: String,
    pub artifact_sha256: String,
    pub public_key: Option<String>,
    pub manifest: ThemeManifest,
    pub enabled: bool,
    pub is_workspace_default: bool,
    pub revision: i64,
    pub created_by: Option<Uuid>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}
#[derive(Debug, Clone)]
pub struct NewThemeInstallation {
    pub id: Uuid,
    pub name: String,
    pub index_id: Option<Uuid>,
    pub theme_id: String,
    pub version: String,
    pub artifact_sha256: String,
    pub artifact_bytes: Vec<u8>,
    pub public_key: Option<String>,
    pub manifest: ThemeManifest,
    pub enabled: bool,
    pub is_workspace_default: bool,
    pub created_by: Option<Uuid>,
}
#[derive(Debug, Clone, Default)]
pub struct ThemeInstallationPatch {
    pub name: Option<String>,
    pub enabled: Option<bool>,
    pub is_workspace_default: Option<bool>,
}
#[derive(Debug, Clone)]
pub struct UpgradeThemeInstallation {
    pub id: Uuid,
    pub index_id: Option<Uuid>,
    pub version: String,
    pub artifact_sha256: String,
    pub artifact_bytes: Vec<u8>,
    pub manifest: ThemeManifest,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ThemeSelection {
    Default,
    Installed,
    Custom,
}

impl ThemeSelection {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Default => "default",
            Self::Installed => "installed",
            Self::Custom => "custom",
        }
    }

    #[must_use]
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "default" => Some(Self::Default),
            "installed" => Some(Self::Installed),
            "custom" => Some(Self::Custom),
            _ => None,
        }
    }
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UserAppearanceRecord {
    pub user_id: Uuid,
    pub theme_selection: ThemeSelection,
    pub theme_installation_id: Option<Uuid>,
    pub theme_options: BTreeMap<String, BTreeMap<String, Value>>,
    pub custom_theme: Option<ThemeManifest>,
    pub updated_at: DateTime<Utc>,
}

impl UserAppearanceRecord {
    #[must_use]
    pub fn default_for(user_id: Uuid) -> Self {
        Self {
            user_id,
            theme_selection: ThemeSelection::Default,
            theme_installation_id: None,
            theme_options: BTreeMap::new(),
            custom_theme: None,
            updated_at: Utc::now(),
        }
    }
}
#[async_trait]
pub trait ThemeRepository: Send + Sync {
    async fn list_indexes(&self) -> RepositoryResult<Vec<ThemeIndexRecord>>;
    async fn get_index(&self, id: Uuid) -> RepositoryResult<Option<ThemeIndexRecord>>;
    async fn add_index(
        &self,
        id: Uuid,
        url: &str,
        name: &str,
        added_by: Option<Uuid>,
    ) -> RepositoryResult<ThemeIndexRecord>;
    async fn set_index_status(
        &self,
        id: Uuid,
        name: Option<&str>,
        last_error: Option<&str>,
    ) -> RepositoryResult<()>;
    async fn delete_index(&self, id: Uuid) -> RepositoryResult<bool>;

    async fn get_artifact(&self, sha256: &str) -> RepositoryResult<Option<Vec<u8>>>;
    async fn delete_unreferenced_artifacts(&self) -> RepositoryResult<u64>;

    async fn list_installations(&self) -> RepositoryResult<Vec<ThemeInstallation>>;
    async fn get_installation(&self, id: Uuid) -> RepositoryResult<Option<ThemeInstallation>>;
    async fn create_installation(
        &self,
        new: NewThemeInstallation,
    ) -> RepositoryResult<ThemeInstallation>;
    async fn update_installation(
        &self,
        id: Uuid,
        patch: ThemeInstallationPatch,
    ) -> RepositoryResult<Option<ThemeInstallation>>;
    async fn upgrade_installation(
        &self,
        upgrade: UpgradeThemeInstallation,
    ) -> RepositoryResult<Option<ThemeInstallation>>;
    async fn delete_installation(&self, id: Uuid) -> RepositoryResult<bool>;

    async fn get_user_appearance(
        &self,
        user_id: Uuid,
    ) -> RepositoryResult<Option<UserAppearanceRecord>>;
    async fn save_user_appearance(
        &self,
        record: &UserAppearanceRecord,
    ) -> RepositoryResult<UserAppearanceRecord>;
}
