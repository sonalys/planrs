use std::sync::Mutex;

use async_trait::async_trait;
use uuid::Uuid;

use crate::ports::{
    error::{RepositoryError, RepositoryResult},
    repositories::{StoreRepositoryRecord, StoreRepositoryStore},
};

#[derive(Default)]
pub struct InMemoryStoreRepositoryStore {
    repositories: Mutex<Vec<StoreRepositoryRecord>>,
}

impl InMemoryStoreRepositoryStore {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }
}

#[async_trait]
impl StoreRepositoryStore for InMemoryStoreRepositoryStore {
    async fn list_repositories(&self) -> RepositoryResult<Vec<StoreRepositoryRecord>> {
        Ok(self.repositories.lock().unwrap().clone())
    }

    async fn get_repository(&self, id: Uuid) -> RepositoryResult<Option<StoreRepositoryRecord>> {
        Ok(self
            .repositories
            .lock()
            .unwrap()
            .iter()
            .find(|entry| entry.id == id)
            .cloned())
    }

    async fn add_repository(&self, record: &StoreRepositoryRecord) -> RepositoryResult<()> {
        let mut guard = self.repositories.lock().unwrap();
        if guard.iter().any(|entry| entry.url == record.url) {
            return Err(RepositoryError::RepositoryTaken);
        }
        guard.push(record.clone());
        Ok(())
    }

    async fn set_repository_status(
        &self,
        id: Uuid,
        name: Option<&str>,
        last_error: Option<&str>,
    ) -> RepositoryResult<()> {
        let mut guard = self.repositories.lock().unwrap();
        if let Some(entry) = guard.iter_mut().find(|entry| entry.id == id) {
            if let Some(name) = name {
                name.clone_into(&mut entry.name);
            }
            entry.last_error = last_error.map(str::to_owned);
        }
        Ok(())
    }

    async fn delete_repository(&self, id: Uuid) -> RepositoryResult<bool> {
        let mut guard = self.repositories.lock().unwrap();
        let before = guard.len();
        guard.retain(|entry| entry.id != id);
        Ok(guard.len() < before)
    }
}
