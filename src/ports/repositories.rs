use async_trait::async_trait;
use chrono::{DateTime, Utc};
use uuid::Uuid;

use super::error::RepositoryResult;

pub const DEFAULT_REPOSITORY_ID: Uuid = Uuid::from_u128(0x0190_0000_0000_7000_8000_0000_0000_0001);
pub const DEFAULT_REPOSITORY_URL: &str =
    "https://raw.githubusercontent.com/sonalys/planrs/main/repository/index.json";
pub const DEFAULT_REPOSITORY_NAME: &str = "planrs";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoreRepositoryRecord {
    pub id: Uuid,
    pub url: String,
    pub name: String,
    pub added_by: Option<Uuid>,
    pub added_at: DateTime<Utc>,
    pub last_error: Option<String>,
}

#[async_trait]
pub trait StoreRepositoryStore: Send + Sync {
    async fn list_repositories(&self) -> RepositoryResult<Vec<StoreRepositoryRecord>>;
    async fn get_repository(&self, id: Uuid) -> RepositoryResult<Option<StoreRepositoryRecord>>;
    async fn add_repository(&self, record: &StoreRepositoryRecord) -> RepositoryResult<()>;
    async fn set_repository_status(
        &self,
        id: Uuid,
        name: Option<&str>,
        last_error: Option<&str>,
    ) -> RepositoryResult<()>;
    async fn delete_repository(&self, id: Uuid) -> RepositoryResult<bool>;
}
