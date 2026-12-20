#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    reason = "test fakes fail loudly"
)]

use std::collections::{BTreeMap, HashMap};
use std::sync::Mutex;

use chrono::{DateTime, Utc};
use planrs_plugins::secrets::Sealed;
use uuid::Uuid;

use crate::ports::{
    error::{RepositoryError, RepositoryResult},
    plugins::{
        BackgroundStateRecord, BackgroundStatus, DisabledReason, Installation, InstallationState,
        LogQuery, NewLogLine, PluginRepository, SecretChange, StorageChange, StoredLoadError,
        StoredLogLine, storage_bytes,
    },
};

#[derive(Default)]
struct Tables {
    artifacts: HashMap<String, Vec<u8>>,
    installations: Vec<Installation>,
    secrets: BTreeMap<(Uuid, String), Sealed>,
    storage: HashMap<Uuid, BTreeMap<String, Vec<u8>>>,
    background: HashMap<Uuid, BackgroundStateRecord>,
    logs: Vec<(Uuid, StoredLogLine)>,
    next_log: i64,
}

impl Tables {
    fn read(&self, installation: &Installation) -> Installation {
        let mut read = installation.clone();
        read.secret_keys = self
            .secrets
            .keys()
            .filter(|(id, _)| *id == installation.id)
            .map(|(_, key)| key.clone())
            .collect();
        read.storage_used = self.storage.get(&installation.id).map_or(0, storage_bytes);
        read
    }

    fn installation_mut(&mut self, id: Uuid) -> Option<&mut Installation> {
        self.installations
            .iter_mut()
            .find(|installation| installation.id == id)
    }
}

#[cfg(test)]
pub(crate) enum NextStorageConflict {
    WriteThenConflict(String, Vec<u8>),
    ApplyChangeThenConflict,
}

#[derive(Default)]
pub struct InMemoryPluginRepository {
    tables: Mutex<Tables>,
    panicking_secrets: Mutex<Vec<Uuid>>,
    #[cfg(test)]
    next_storage_conflict: Mutex<Option<NextStorageConflict>>,
}

impl InMemoryPluginRepository {
    pub fn new() -> Self {
        Self::default()
    }
    #[cfg(test)]
    pub(crate) fn clear_background_lease_until(&self, id: Uuid) {
        if let Some(record) = self.tables.lock().unwrap().background.get_mut(&id) {
            record.lease_until = None;
        }
    }
    #[cfg(test)]
    pub(crate) fn inject_next_storage_conflict(&self, conflict: NextStorageConflict) {
        *self.next_storage_conflict.lock().unwrap() = Some(conflict);
    }
    pub fn panic_reading_secrets_of(&self, id: Uuid) {
        self.panicking_secrets.lock().unwrap().push(id);
    }
    pub fn corrupt_artifact(&self, sha256: &str, bytes: Vec<u8>) {
        self.tables
            .lock()
            .unwrap()
            .artifacts
            .insert(sha256.to_owned(), bytes);
    }
    pub fn log_count(&self, id: Uuid) -> usize {
        self.tables
            .lock()
            .unwrap()
            .logs
            .iter()
            .filter(|(owner, _)| *owner == id)
            .count()
    }
    pub fn artifact_count(&self) -> usize {
        self.tables.lock().unwrap().artifacts.len()
    }
    fn commit_storage_inner(
        &self,
        id: Uuid,
        lease_owner: Option<(Uuid, DateTime<Utc>)>,
        change: &StorageChange,
        quota: u64,
    ) -> RepositoryResult<()> {
        if change.is_empty() {
            return Ok(());
        }
        let mut tables = self.tables.lock().unwrap();
        if let Some((owner_id, now)) = lease_owner {
            let valid = tables.background.get(&id).is_some_and(|record| {
                record.owner_id == Some(owner_id)
                    && record.lease_until.is_some_and(|until| until > now)
            });
            if !valid {
                return Err(RepositoryError::PluginLeaseLost);
            }
        }
        let mut store = tables.storage.get(&id).cloned().unwrap_or_default();
        #[cfg(test)]
        if let Some(conflict) = self.next_storage_conflict.lock().unwrap().take() {
            match conflict {
                NextStorageConflict::WriteThenConflict(key, value) => {
                    store.insert(key, value);
                    tables.storage.insert(id, store);
                }
                NextStorageConflict::ApplyChangeThenConflict => {
                    for key in &change.removed {
                        store.remove(key);
                    }
                    for (key, value) in &change.set {
                        store.insert(key.clone(), value.clone());
                    }
                    tables.storage.insert(id, store);
                }
            }
            return Err(RepositoryError::PluginStorageConflict);
        }
        for (key, expected) in &change.expected {
            if store.get(key) != expected.as_ref() {
                return Err(RepositoryError::PluginStorageConflict);
            }
        }
        for key in &change.removed {
            store.remove(key);
        }
        for (key, value) in &change.set {
            store.insert(key.clone(), value.clone());
        }
        if !change.set.is_empty() && storage_bytes(&store) > quota {
            return Err(RepositoryError::PluginStorageFull);
        }
        tables.storage.insert(id, store);
        Ok(())
    }
}

#[async_trait::async_trait]
impl PluginRepository for InMemoryPluginRepository {
    async fn put_artifact(&self, sha256: &str, bytes: &[u8]) -> RepositoryResult<()> {
        self.tables
            .lock()
            .unwrap()
            .artifacts
            .entry(sha256.to_owned())
            .or_insert_with(|| bytes.to_vec());
        Ok(())
    }

    async fn get_artifact(&self, sha256: &str) -> RepositoryResult<Option<Vec<u8>>> {
        Ok(self.tables.lock().unwrap().artifacts.get(sha256).cloned())
    }

    async fn delete_unreferenced_artifacts(&self) -> RepositoryResult<u64> {
        let mut tables = self.tables.lock().unwrap();
        let used: Vec<String> = tables
            .installations
            .iter()
            .map(|installation| installation.sha256.clone())
            .collect();
        let before = tables.artifacts.len();
        tables.artifacts.retain(|sha256, _| used.contains(sha256));
        Ok((before - tables.artifacts.len()) as u64)
    }

    async fn list_installations(&self) -> RepositoryResult<Vec<Installation>> {
        let tables = self.tables.lock().unwrap();
        let mut installations: Vec<Installation> = tables
            .installations
            .iter()
            .map(|installation| tables.read(installation))
            .collect();
        installations.sort_by(|a, b| {
            a.name
                .to_lowercase()
                .cmp(&b.name.to_lowercase())
                .then_with(|| a.created_at.cmp(&b.created_at))
                .then_with(|| a.id.cmp(&b.id))
        });
        Ok(installations)
    }

    async fn get_installation(&self, id: Uuid) -> RepositoryResult<Option<Installation>> {
        let tables = self.tables.lock().unwrap();
        Ok(tables
            .installations
            .iter()
            .find(|installation| installation.id == id)
            .map(|installation| tables.read(installation)))
    }

    async fn create_installation(
        &self,
        installation: &Installation,
        secrets: &[(String, Sealed)],
    ) -> RepositoryResult<()> {
        let mut tables = self.tables.lock().unwrap();
        tables.installations.push(installation.clone());
        for (key, sealed) in secrets {
            tables
                .secrets
                .insert((installation.id, key.clone()), sealed.clone());
        }
        Ok(())
    }

    async fn update_installation(
        &self,
        installation: &Installation,
        secrets: &[SecretChange],
    ) -> RepositoryResult<Option<Installation>> {
        let mut tables = self.tables.lock().unwrap();
        let Some(kept) = tables.installation_mut(installation.id) else {
            return Ok(None);
        };
        kept.name.clone_from(&installation.name);
        kept.settings.clone_from(&installation.settings);
        kept.grants.clone_from(&installation.grants);
        kept.limits = installation.limits;
        kept.enabled = installation.enabled;
        kept.disabled_reason = installation.disabled_reason;
        kept.load_error.clone_from(&installation.load_error);
        kept.revision += 1;
        kept.updated_at = Utc::now();
        for (key, sealed) in secrets {
            match sealed {
                Some(sealed) => {
                    tables
                        .secrets
                        .insert((installation.id, key.clone()), sealed.clone());
                }
                None => {
                    tables.secrets.remove(&(installation.id, key.clone()));
                }
            }
        }
        let kept = tables
            .installations
            .iter()
            .find(|kept| kept.id == installation.id)
            .unwrap();
        Ok(Some(tables.read(kept)))
    }

    async fn rename_installation(
        &self,
        id: Uuid,
        name: &str,
    ) -> RepositoryResult<Option<Installation>> {
        let mut tables = self.tables.lock().unwrap();
        let Some(kept) = tables.installation_mut(id) else {
            return Ok(None);
        };
        name.clone_into(&mut kept.name);
        kept.updated_at = Utc::now();
        let kept = tables
            .installations
            .iter()
            .find(|kept| kept.id == id)
            .unwrap();
        Ok(Some(tables.read(kept)))
    }

    async fn upgrade_installation(
        &self,
        installation: &Installation,
        secrets: &[SecretChange],
    ) -> RepositoryResult<Option<Installation>> {
        let mut tables = self.tables.lock().unwrap();
        let Some(kept) = tables.installation_mut(installation.id) else {
            return Ok(None);
        };
        kept.repository_id = installation.repository_id;
        kept.version.clone_from(&installation.version);
        kept.sha256.clone_from(&installation.sha256);
        kept.manifest.clone_from(&installation.manifest);
        kept.functions.clone_from(&installation.functions);
        kept.triggers.clone_from(&installation.triggers);
        kept.settings.clone_from(&installation.settings);
        kept.grants.clone_from(&installation.grants);
        kept.limits = installation.limits;
        kept.enabled = installation.enabled;
        kept.disabled_reason = installation.disabled_reason;
        kept.load_error.clone_from(&installation.load_error);
        kept.revision += 1;
        kept.updated_at = Utc::now();
        for (key, sealed) in secrets {
            match sealed {
                Some(sealed) => {
                    tables
                        .secrets
                        .insert((installation.id, key.clone()), sealed.clone());
                }
                None => {
                    tables.secrets.remove(&(installation.id, key.clone()));
                }
            }
        }
        let kept = tables
            .installations
            .iter()
            .find(|kept| kept.id == installation.id)
            .unwrap();
        Ok(Some(tables.read(kept)))
    }

    async fn delete_installation(&self, id: Uuid) -> RepositoryResult<bool> {
        let mut tables = self.tables.lock().unwrap();
        let before = tables.installations.len();
        tables
            .installations
            .retain(|installation| installation.id != id);
        if tables.installations.len() == before {
            return Ok(false);
        }
        tables.secrets.retain(|(owner, _), _| *owner != id);
        tables.storage.remove(&id);
        tables.background.remove(&id);
        tables.logs.retain(|(owner, _)| *owner != id);
        Ok(true)
    }

    async fn secrets(&self, id: Uuid) -> RepositoryResult<Vec<(String, Sealed)>> {
        assert!(
            !self.panicking_secrets.lock().unwrap().contains(&id),
            "reading the secrets of {id} panicked, as the test asked"
        );
        Ok(self
            .tables
            .lock()
            .unwrap()
            .secrets
            .iter()
            .filter(|((owner, _), _)| *owner == id)
            .map(|((_, key), sealed)| (key.clone(), sealed.clone()))
            .collect())
    }

    async fn turn_off(
        &self,
        id: Uuid,
        revision: Option<i64>,
        reason: DisabledReason,
        load_error: Option<&StoredLoadError>,
    ) -> RepositoryResult<bool> {
        let mut tables = self.tables.lock().unwrap();
        let Some(installation) = tables
            .installation_mut(id)
            .filter(|installation| revision.is_none_or(|at| installation.revision == at))
        else {
            return Ok(false);
        };
        installation.enabled = false;
        installation.disabled_reason = Some(reason);
        if let Some(error) = load_error {
            installation.load_error = Some(error.clone());
        }
        installation.revision += 1;
        installation.updated_at = Utc::now();
        Ok(true)
    }

    async fn turn_on(&self, id: Uuid) -> RepositoryResult<()> {
        let mut tables = self.tables.lock().unwrap();
        if let Some(installation) = tables.installation_mut(id) {
            installation.enabled = true;
            installation.disabled_reason = None;
            installation.load_error = None;
            installation.revision += 1;
            installation.updated_at = Utc::now();
        }
        Ok(())
    }

    async fn revision_and_state(&self, id: Uuid) -> RepositoryResult<Option<InstallationState>> {
        Ok(self
            .tables
            .lock()
            .unwrap()
            .installations
            .iter()
            .find(|installation| installation.id == id)
            .map(|installation| InstallationState {
                id: installation.id,
                name: installation.name.clone(),
                revision: installation.revision,
                enabled: installation.enabled,
            }))
    }

    async fn bump_revision(&self, id: Uuid) -> RepositoryResult<bool> {
        let mut tables = self.tables.lock().unwrap();
        let Some(installation) = tables.installation_mut(id) else {
            return Ok(false);
        };
        installation.revision += 1;
        installation.updated_at = Utc::now();
        Ok(true)
    }

    async fn get_background_state(
        &self,
        id: Uuid,
    ) -> RepositoryResult<Option<BackgroundStateRecord>> {
        Ok(self.tables.lock().unwrap().background.get(&id).cloned())
    }

    async fn list_background_states(&self) -> RepositoryResult<Vec<BackgroundStateRecord>> {
        Ok(self
            .tables
            .lock()
            .unwrap()
            .background
            .values()
            .cloned()
            .collect())
    }

    async fn claim_background_lease(
        &self,
        installation_id: Uuid,
        owner_id: Uuid,
        now: DateTime<Utc>,
        lease_until: DateTime<Utc>,
    ) -> RepositoryResult<bool> {
        let mut tables = self.tables.lock().unwrap();
        if !tables
            .installations
            .iter()
            .any(|installation| installation.id == installation_id)
        {
            return Ok(false);
        }
        let entry = tables.background.entry(installation_id);
        match entry {
            std::collections::hash_map::Entry::Vacant(vacant) => {
                vacant.insert(BackgroundStateRecord {
                    installation_id,
                    owner_id: Some(owner_id),
                    lease_until: Some(lease_until),
                    status: BackgroundStatus::Running,
                    started_at: Some(now),
                    last_heartbeat_at: Some(now),
                    last_event_at: None,
                    events_emitted: 0,
                    restarts: 0,
                    last_error: None,
                    updated_at: now,
                });
                Ok(true)
            }
            std::collections::hash_map::Entry::Occupied(mut occupied) => {
                let record = occupied.get_mut();
                let claimable = record.owner_id.is_none()
                    || record.owner_id == Some(owner_id)
                    || record.lease_until.is_none_or(|until| until <= now);
                if !claimable {
                    return Ok(false);
                }
                record.owner_id = Some(owner_id);
                record.lease_until = Some(lease_until);
                record.status = BackgroundStatus::Running;
                record.started_at = Some(now);
                record.last_heartbeat_at = Some(now);
                record.updated_at = now;
                Ok(true)
            }
        }
    }

    async fn renew_background_lease(
        &self,
        installation_id: Uuid,
        owner_id: Uuid,
        now: DateTime<Utc>,
        lease_until: DateTime<Utc>,
    ) -> RepositoryResult<bool> {
        let mut tables = self.tables.lock().unwrap();
        let Some(record) = tables.background.get_mut(&installation_id) else {
            return Ok(false);
        };
        if record.owner_id != Some(owner_id) {
            return Ok(false);
        }
        record.lease_until = Some(lease_until);
        record.last_heartbeat_at = Some(now);
        record.updated_at = now;
        Ok(true)
    }

    async fn release_background_lease(
        &self,
        installation_id: Uuid,
        owner_id: Uuid,
        status: BackgroundStatus,
        restarts: Option<u32>,
        last_error: Option<&str>,
        now: DateTime<Utc>,
    ) -> RepositoryResult<()> {
        let mut tables = self.tables.lock().unwrap();
        if let Some(record) = tables.background.get_mut(&installation_id)
            && record.owner_id == Some(owner_id)
        {
            record.owner_id = None;
            record.lease_until = None;
            record.status = status;
            if let Some(count) = restarts {
                record.restarts = count;
            }
            record.last_error = last_error.map(str::to_owned);
            record.updated_at = now;
        }
        Ok(())
    }

    async fn record_background_event(
        &self,
        installation_id: Uuid,
        at: DateTime<Utc>,
    ) -> RepositoryResult<()> {
        let mut tables = self.tables.lock().unwrap();
        if let Some(record) = tables.background.get_mut(&installation_id) {
            record.last_event_at = Some(at);
            record.events_emitted += 1;
            record.updated_at = at;
        }
        Ok(())
    }

    async fn mark_background_healthy(
        &self,
        installation_id: Uuid,
        owner_id: Uuid,
        now: DateTime<Utc>,
    ) -> RepositoryResult<()> {
        let mut tables = self.tables.lock().unwrap();
        if let Some(record) = tables.background.get_mut(&installation_id)
            && record.owner_id == Some(owner_id)
        {
            record.restarts = 0;
            record.last_error = None;
            record.updated_at = now;
        }
        Ok(())
    }

    async fn reset_background_state(
        &self,
        installation_id: Uuid,
        status: BackgroundStatus,
        now: DateTime<Utc>,
    ) -> RepositoryResult<()> {
        let mut tables = self.tables.lock().unwrap();
        if let Some(record) = tables.background.get_mut(&installation_id) {
            record.restarts = 0;
            record.last_error = None;
            if record.owner_id.is_none() || record.lease_until.is_none_or(|until| until <= now) {
                record.status = status;
            }
            record.updated_at = now;
        }
        Ok(())
    }

    async fn storage(&self, id: Uuid) -> RepositoryResult<BTreeMap<String, Vec<u8>>> {
        Ok(self
            .tables
            .lock()
            .unwrap()
            .storage
            .get(&id)
            .cloned()
            .unwrap_or_default())
    }

    async fn storage_get(&self, id: Uuid, key: &str) -> RepositoryResult<Option<Vec<u8>>> {
        Ok(self
            .tables
            .lock()
            .unwrap()
            .storage
            .get(&id)
            .and_then(|store| store.get(key).cloned()))
    }

    async fn storage_keys(&self, id: Uuid) -> RepositoryResult<Vec<String>> {
        Ok(self
            .tables
            .lock()
            .unwrap()
            .storage
            .get(&id)
            .map_or_default(|store| store.keys().cloned().collect()))
    }

    async fn commit_storage(
        &self,
        id: Uuid,
        change: &StorageChange,
        quota: u64,
    ) -> RepositoryResult<()> {
        self.commit_storage_inner(id, None, change, quota)
    }

    async fn commit_background_storage(
        &self,
        id: Uuid,
        owner_id: Uuid,
        now: DateTime<Utc>,
        change: &StorageChange,
        quota: u64,
    ) -> RepositoryResult<()> {
        self.commit_storage_inner(id, Some((owner_id, now)), change, quota)
    }

    async fn clear_storage(&self, id: Uuid) -> RepositoryResult<()> {
        self.tables.lock().unwrap().storage.remove(&id);
        Ok(())
    }

    async fn storage_used(&self, id: Uuid) -> RepositoryResult<u64> {
        Ok(self
            .tables
            .lock()
            .unwrap()
            .storage
            .get(&id)
            .map_or(0, storage_bytes))
    }

    async fn append_logs(&self, id: Uuid, lines: &[NewLogLine]) -> RepositoryResult<()> {
        let mut tables = self.tables.lock().unwrap();
        for line in lines {
            tables.next_log += 1;
            let stored = StoredLogLine {
                id: tables.next_log,
                at: Utc::now(),
                level: line.level,
                source: line.source,
                message: line.message.clone(),
                call_id: line.call_id,
                automation_id: line.automation_id.clone(),
                document_id: line.document_id,
            };
            tables.logs.push((id, stored));
        }
        Ok(())
    }

    async fn log_page(&self, id: Uuid, query: &LogQuery) -> RepositoryResult<Vec<StoredLogLine>> {
        let tables = self.tables.lock().unwrap();
        let lines = tables
            .logs
            .iter()
            .filter(|(owner, line)| {
                *owner == id
                    && query.level.is_none_or(|level| line.level >= level)
                    && query.after.is_none_or(|after| line.id > after)
                    && query.before.is_none_or(|before| line.id < before)
            })
            .map(|(_, line)| line.clone());
        Ok(if query.after.is_some() {
            lines.take(query.limit).collect()
        } else {
            let mut newest: Vec<StoredLogLine> = lines.rev().take(query.limit).collect();
            newest.reverse();
            newest
        })
    }

    async fn trim_logs(&self, before: DateTime<Utc>, keep_newest: i64) -> RepositoryResult<u64> {
        let mut tables = self.tables.lock().unwrap();
        let count = tables.logs.len();
        tables.logs.retain(|(_, line)| line.at >= before);
        let keep = usize::try_from(keep_newest).unwrap_or(0);
        let mut seen: HashMap<Uuid, usize> = HashMap::new();
        let mut kept = Vec::new();
        for (owner, line) in tables.logs.drain(..).rev() {
            let n = seen.entry(owner).or_default();
            *n += 1;
            if *n <= keep {
                kept.push((owner, line));
            }
        }
        kept.reverse();
        tables.logs = kept;
        Ok((count - tables.logs.len()) as u64)
    }
}
