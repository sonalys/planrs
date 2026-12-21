use std::sync::Arc;

use crate as contract_planrs;
use crate::{
    adapters::memory::{
        InMemoryAccessRepository, InMemoryDocumentRepository, InMemoryInvitationRepository,
        InMemoryOnboardingRepository, InMemorySessionRepository, InMemoryUserRepository,
    },
    ports::repository::{
        AccessRepository, DocumentRepository, InvitationRepository, OnboardingRepository,
        SessionRepository, UserRepository,
    },
};

#[path = "mod.rs"]
mod repository_contract;

use repository_contract::{
    ContractBackend, access_contract, accounts_sessions_contract, documents_contract,
    notifications_contract,
};

struct MemoryBackend {
    users: Arc<InMemoryUserRepository>,
    access: InMemoryAccessRepository,
    documents: InMemoryDocumentRepository,
    sessions: InMemorySessionRepository,
    onboarding: InMemoryOnboardingRepository,
    invitations: InMemoryInvitationRepository,
}

impl MemoryBackend {
    fn new() -> Self {
        let users = Arc::new(InMemoryUserRepository::new());
        let access = InMemoryAccessRepository::sharing(&users);
        let documents = InMemoryDocumentRepository::default()
            .with_permission_generation(access.generation_counter())
            .with_users(&users);
        let sessions = InMemorySessionRepository::with_users(users.clone());
        let onboarding = InMemoryOnboardingRepository::with_users(users.clone());
        let invitations = InMemoryInvitationRepository::default();
        Self {
            users,
            access,
            documents,
            sessions,
            onboarding,
            invitations,
        }
    }
}

impl ContractBackend for MemoryBackend {
    fn documents(&self) -> &dyn DocumentRepository {
        &self.documents
    }

    fn users(&self) -> &dyn UserRepository {
        self.users.as_ref()
    }

    fn access(&self) -> &dyn AccessRepository {
        &self.access
    }

    fn sessions(&self) -> &dyn SessionRepository {
        &self.sessions
    }

    fn onboarding(&self) -> &dyn OnboardingRepository {
        &self.onboarding
    }

    fn invitations(&self) -> &dyn InvitationRepository {
        &self.invitations
    }
}

#[tokio::test]
async fn memory_documents_crud_and_fenced_append() {
    let backend = MemoryBackend::new();
    documents_contract::crud_and_fenced_append_contract(&backend).await;
}

#[tokio::test]
async fn memory_documents_query_search_and_property_transitions() {
    let backend = MemoryBackend::new();
    documents_contract::query_search_and_property_transitions_contract(&backend).await;
}

#[tokio::test]
async fn memory_documents_soft_delete_restore_and_descendants() {
    let backend = MemoryBackend::new();
    documents_contract::soft_delete_restore_and_descendants_contract(&backend).await;
}

#[tokio::test]
async fn memory_documents_folder_schemas_and_blobs() {
    let backend = MemoryBackend::new();
    documents_contract::folder_property_schemas_and_blobs_contract(&backend).await;
}

#[tokio::test]
async fn memory_documents_snapshots() {
    let backend = MemoryBackend::new();
    documents_contract::document_snapshots_contract(&backend).await;
}

#[tokio::test]
async fn memory_documents_snapshot_restore_reprojects_all_indexes() {
    let backend = MemoryBackend::new();
    documents_contract::document_snapshot_restore_reprojects_all_indexes_contract(&backend).await;
}

#[tokio::test]
async fn memory_notifications_dedup_and_keyset_pagination() {
    let backend = MemoryBackend::new();
    notifications_contract::dedup_and_keyset_pagination_contract(&backend).await;
}

#[tokio::test]
async fn memory_notifications_monotonic_read_cursor() {
    let backend = MemoryBackend::new();
    notifications_contract::monotonic_read_cursor_contract(&backend).await;
}

#[tokio::test]
async fn memory_notifications_trashed_document() {
    let backend = MemoryBackend::new();
    notifications_contract::trashed_document_notifications_contract(&backend).await;
}

#[tokio::test]
async fn memory_access_generation_bumps_and_owner_protection() {
    let backend = MemoryBackend::new();
    access_contract::generation_bumps_and_owner_protection_contract(&backend).await;
}

#[tokio::test]
async fn memory_access_inheritance_breaks_and_workspace_members() {
    let backend = MemoryBackend::new();
    access_contract::inheritance_breaks_and_workspace_members_contract(&backend).await;
}

#[tokio::test]
async fn memory_accounts_onboarding_groups_and_users() {
    let backend = MemoryBackend::new();
    accounts_sessions_contract::onboarding_groups_and_users_contract(&backend).await;
}

#[tokio::test]
async fn memory_accounts_invitations_sessions_and_preferences() {
    let backend = MemoryBackend::new();
    accounts_sessions_contract::invitations_sessions_and_preferences_contract(&backend).await;
}
