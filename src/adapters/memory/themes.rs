//! In-memory [`ThemeRepository`] fake for unit and controller tests (DR-0105).

use std::collections::{BTreeMap, HashMap};

use async_trait::async_trait;
use chrono::Utc;
use tokio::sync::Mutex;
use uuid::Uuid;

use crate::ports::{
    error::{RepositoryError, RepositoryResult},
    themes::{
        NewThemeInstallation, ThemeIndexRecord, ThemeInstallation, ThemeInstallationPatch,
        ThemeRepository, UpgradeThemeInstallation, UserAppearanceRecord,
    },
};

#[derive(Default)]
struct State {
    indexes: Vec<ThemeIndexRecord>,
    artifacts: HashMap<String, Vec<u8>>,
    installations: Vec<ThemeInstallation>,
    appearances: BTreeMap<Uuid, UserAppearanceRecord>,
}

/// In-memory test fake for [`ThemeRepository`].
#[derive(Default)]
pub struct InMemoryThemeRepository {
    state: Mutex<State>,
}

impl InMemoryThemeRepository {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }
}

#[async_trait]
impl ThemeRepository for InMemoryThemeRepository {
    async fn list_indexes(&self) -> RepositoryResult<Vec<ThemeIndexRecord>> {
        Ok(self.state.lock().await.indexes.clone())
    }

    async fn get_index(&self, id: Uuid) -> RepositoryResult<Option<ThemeIndexRecord>> {
        Ok(self
            .state
            .lock()
            .await
            .indexes
            .iter()
            .find(|entry| entry.id == id)
            .cloned())
    }

    async fn add_index(
        &self,
        id: Uuid,
        url: &str,
        name: &str,
        added_by: Option<Uuid>,
    ) -> RepositoryResult<ThemeIndexRecord> {
        let mut guard = self.state.lock().await;
        if guard.indexes.iter().any(|entry| entry.url == url) {
            return Err(RepositoryError::ThemeIndexTaken);
        }
        let record = ThemeIndexRecord {
            id,
            url: url.to_owned(),
            name: name.to_owned(),
            added_by,
            added_at: Utc::now(),
            last_error: None,
        };
        guard.indexes.push(record.clone());
        Ok(record)
    }

    async fn set_index_status(
        &self,
        id: Uuid,
        name: Option<&str>,
        last_error: Option<&str>,
    ) -> RepositoryResult<()> {
        let mut guard = self.state.lock().await;
        if let Some(entry) = guard.indexes.iter_mut().find(|entry| entry.id == id) {
            if let Some(name) = name {
                entry.name = name.to_owned();
            }
            entry.last_error = last_error.map(str::to_owned);
        }
        Ok(())
    }

    async fn delete_index(&self, id: Uuid) -> RepositoryResult<bool> {
        let mut guard = self.state.lock().await;
        let before = guard.indexes.len();
        guard.indexes.retain(|entry| entry.id != id);
        if guard.indexes.len() < before {
            for inst in &mut guard.installations {
                if inst.index_id == Some(id) {
                    inst.index_id = None;
                }
            }
            return Ok(true);
        }
        Ok(false)
    }

    async fn get_artifact(&self, sha256: &str) -> RepositoryResult<Option<Vec<u8>>> {
        Ok(self.state.lock().await.artifacts.get(sha256).cloned())
    }

    async fn delete_unreferenced_artifacts(&self) -> RepositoryResult<u64> {
        let mut guard = self.state.lock().await;
        let referenced: Vec<String> = guard
            .installations
            .iter()
            .map(|inst| inst.artifact_sha256.clone())
            .collect();
        let before = guard.artifacts.len();
        guard
            .artifacts
            .retain(|sha, _| referenced.iter().any(|used| used == sha));
        Ok(u64::try_from(before.saturating_sub(guard.artifacts.len())).unwrap_or(0))
    }

    async fn list_installations(&self) -> RepositoryResult<Vec<ThemeInstallation>> {
        Ok(self.state.lock().await.installations.clone())
    }

    async fn get_installation(&self, id: Uuid) -> RepositoryResult<Option<ThemeInstallation>> {
        Ok(self
            .state
            .lock()
            .await
            .installations
            .iter()
            .find(|entry| entry.id == id)
            .cloned())
    }

    async fn create_installation(
        &self,
        new: NewThemeInstallation,
    ) -> RepositoryResult<ThemeInstallation> {
        let mut guard = self.state.lock().await;
        guard
            .artifacts
            .entry(new.artifact_sha256.clone())
            .or_insert(new.artifact_bytes);
        let effective_default = new.enabled && new.is_workspace_default;
        if effective_default {
            for inst in &mut guard.installations {
                inst.is_workspace_default = false;
            }
        }
        let now = Utc::now();
        let record = ThemeInstallation {
            id: new.id,
            name: new.name,
            index_id: new.index_id,
            theme_id: new.theme_id,
            version: new.version,
            artifact_sha256: new.artifact_sha256,
            public_key: new.public_key,
            manifest: new.manifest,
            enabled: new.enabled,
            is_workspace_default: effective_default,
            revision: 1,
            created_by: new.created_by,
            created_at: now,
            updated_at: now,
        };
        guard.installations.push(record.clone());
        Ok(record)
    }

    async fn update_installation(
        &self,
        id: Uuid,
        patch: ThemeInstallationPatch,
    ) -> RepositoryResult<Option<ThemeInstallation>> {
        let mut guard = self.state.lock().await;
        let Some(pos) = guard.installations.iter().position(|entry| entry.id == id) else {
            return Ok(None);
        };
        let next_enabled = patch.enabled.unwrap_or(guard.installations[pos].enabled);
        let next_default = if next_enabled {
            patch
                .is_workspace_default
                .unwrap_or(guard.installations[pos].is_workspace_default)
        } else {
            false
        };
        if next_default {
            for inst in &mut guard.installations {
                inst.is_workspace_default = false;
            }
        }
        let target = &mut guard.installations[pos];
        if let Some(name) = patch.name {
            target.name = name;
        }
        target.enabled = next_enabled;
        target.is_workspace_default = next_default;
        target.revision += 1;
        target.updated_at = Utc::now();
        Ok(Some(target.clone()))
    }

    async fn upgrade_installation(
        &self,
        upgrade: UpgradeThemeInstallation,
    ) -> RepositoryResult<Option<ThemeInstallation>> {
        let mut guard = self.state.lock().await;
        guard
            .artifacts
            .entry(upgrade.artifact_sha256.clone())
            .or_insert(upgrade.artifact_bytes);
        let Some(target) = guard
            .installations
            .iter_mut()
            .find(|entry| entry.id == upgrade.id)
        else {
            return Ok(None);
        };
        if let Some(index_id) = upgrade.index_id {
            target.index_id = Some(index_id);
        }
        target.version = upgrade.version;
        target.artifact_sha256 = upgrade.artifact_sha256;
        target.manifest = upgrade.manifest;
        target.revision += 1;
        target.updated_at = Utc::now();
        Ok(Some(target.clone()))
    }

    async fn delete_installation(&self, id: Uuid) -> RepositoryResult<bool> {
        let mut guard = self.state.lock().await;
        let before = guard.installations.len();
        guard.installations.retain(|entry| entry.id != id);
        if guard.installations.len() < before {
            for pref in guard.appearances.values_mut() {
                if pref.theme_installation_id == Some(id) {
                    pref.theme_installation_id = None;
                }
            }
            return Ok(true);
        }
        Ok(false)
    }

    async fn get_user_appearance(
        &self,
        user_id: Uuid,
    ) -> RepositoryResult<Option<UserAppearanceRecord>> {
        Ok(self.state.lock().await.appearances.get(&user_id).cloned())
    }

    async fn save_user_appearance(
        &self,
        record: &UserAppearanceRecord,
    ) -> RepositoryResult<UserAppearanceRecord> {
        let mut next = record.clone();
        next.updated_at = Utc::now();
        self.state
            .lock()
            .await
            .appearances
            .insert(next.user_id, next.clone());
        Ok(next)
    }
}
