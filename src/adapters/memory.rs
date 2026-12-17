#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    reason = "test fakes fail loudly"
)]

mod access;
mod accounts;
mod documents;
pub mod plugins;
pub mod repositories;
#[cfg(test)]
mod tests;
pub mod themes;

use std::collections::HashMap;

use tokio::sync::Mutex;

use crate::ports::repository::RepositoryError;

pub use self::access::InMemoryAccessRepository;
pub use self::accounts::{
    InMemoryInvitationRepository, InMemoryOnboardingRepository, InMemorySessionRepository,
    InMemoryUserRepository,
};
pub use self::documents::{InMemoryDocumentBatchWriter, InMemoryDocumentRepository};
type RelationStore = std::sync::Arc<Mutex<HashMap<(String, String, String), String>>>;
fn rejected(context: &'static str) -> RepositoryError {
    RepositoryError::storage::<&str>(context)("in-memory repository")
}
