//! In-memory repository fakes for tests (DR-0033, DR-0082).
//!
//! Mirrors the aggregate layout of `adapters::postgres` and
//! `ports::repository`: [`accounts`], [`access`], [`documents`], and
//! [`plugins`].

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    reason = "test fakes fail loudly"
)]

mod access;
mod accounts;
mod documents;
pub mod plugins;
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

/// Access tuples keyed by `(subject, object type, object id)`, like the
/// `access_relations` primary key.
type RelationStore = std::sync::Arc<Mutex<HashMap<(String, String, String), String>>>;

/// A request the fake cannot serve, shaped like a store failure.
fn rejected(context: &'static str) -> RepositoryError {
    RepositoryError::storage::<&str>(context)("in-memory repository")
}
