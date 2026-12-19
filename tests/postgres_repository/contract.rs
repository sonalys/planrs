use planrs::{
    adapters::postgres::PostgresRepository,
    ports::repository::{
        AccessRepository, DocumentRepository, InvitationRepository, OnboardingRepository,
        SessionRepository, User, UserRepository,
    },
};
use serde_json::json;

use super::{
    harness::with_database,
    repository_contract::{
        ContractBackend, access_contract, accounts_sessions_contract, documents_contract,
        notifications_contract,
    },
};

struct PostgresBackend<'a>(&'a PostgresRepository);

impl ContractBackend for PostgresBackend<'_> {
    fn documents(&self) -> &dyn DocumentRepository {
        self.0
    }

    fn users(&self) -> &dyn UserRepository {
        self.0
    }

    fn access(&self) -> &dyn AccessRepository {
        self.0
    }

    fn sessions(&self) -> &dyn SessionRepository {
        self.0
    }

    fn onboarding(&self) -> &dyn OnboardingRepository {
        self.0
    }

    fn invitations(&self) -> &dyn InvitationRepository {
        self.0
    }
}

#[tokio::test]
async fn postgres_contract_documents_crud_clone_and_fenced_append() {
    with_database(|database| async move {
        let backend = PostgresBackend(&database.repository);
        documents_contract::crud_clone_and_fenced_append_contract(&backend).await;
    })
    .await;
}

#[tokio::test]
async fn postgres_contract_documents_query_search_and_property_transitions() {
    with_database(|database| async move {
        let backend = PostgresBackend(&database.repository);
        documents_contract::query_search_and_property_transitions_contract(&backend).await;
    })
    .await;
}

#[tokio::test]
async fn postgres_contract_documents_soft_delete_restore_and_descendants() {
    with_database(|database| async move {
        let backend = PostgresBackend(&database.repository);
        documents_contract::soft_delete_restore_and_descendants_contract(&backend).await;
    })
    .await;
}

#[tokio::test]
async fn postgres_contract_documents_folder_schemas_and_blobs() {
    with_database(|database| async move {
        let backend = PostgresBackend(&database.repository);
        documents_contract::folder_property_schemas_and_blobs_contract(&backend).await;
    })
    .await;
}

#[tokio::test]
async fn postgres_contract_documents_snapshots() {
    with_database(|database| async move {
        let backend = PostgresBackend(&database.repository);
        documents_contract::document_snapshots_contract(&backend).await;
    })
    .await;
}

#[tokio::test]
async fn postgres_contract_documents_snapshot_restore_reprojects_all_indexes() {
    with_database(|database| async move {
        let backend = PostgresBackend(&database.repository);
        documents_contract::document_snapshot_restore_reprojects_all_indexes_contract(&backend)
            .await;
    })
    .await;
}

#[tokio::test]
async fn postgres_contract_notifications_dedup_and_keyset_pagination() {
    with_database(|database| async move {
        let backend = PostgresBackend(&database.repository);
        notifications_contract::dedup_and_keyset_pagination_contract(&backend).await;
    })
    .await;
}

#[tokio::test]
async fn postgres_contract_notifications_monotonic_read_cursor() {
    with_database(|database| async move {
        let backend = PostgresBackend(&database.repository);
        notifications_contract::monotonic_read_cursor_contract(&backend).await;
    })
    .await;
}

#[tokio::test]
async fn postgres_contract_access_generation_bumps_and_owner_protection() {
    with_database(|database| async move {
        let backend = PostgresBackend(&database.repository);
        access_contract::generation_bumps_and_owner_protection_contract(&backend).await;
    })
    .await;
}

#[tokio::test]
async fn postgres_contract_access_inheritance_breaks_and_workspace_members() {
    with_database(|database| async move {
        let backend = PostgresBackend(&database.repository);
        access_contract::inheritance_breaks_and_workspace_members_contract(&backend).await;
    })
    .await;
}

#[tokio::test]
async fn postgres_contract_accounts_onboarding_groups_and_users() {
    with_database(|database| async move {
        let backend = PostgresBackend(&database.repository);
        accounts_sessions_contract::onboarding_groups_and_users_contract(&backend).await;
    })
    .await;
}

#[tokio::test]
async fn postgres_contract_accounts_invitations_sessions_and_preferences() {
    with_database(|database| async move {
        let backend = PostgresBackend(&database.repository);
        accounts_sessions_contract::invitations_sessions_and_preferences_contract(&backend).await;
    })
    .await;
}

#[tokio::test]
async fn postgres_document_property_values_and_search_title_trigger_transitions() {
    with_database(|database| async move {
        let repo = &database.repository;
        repo.ensure_group("member").await.unwrap();
        let actor = User::new("trigger_actor".to_string(), "hash:trigger".to_string());
        repo.create_user(&actor).await.unwrap();

        let parent_page = repo
            .create_document(&json!({
                "content_type": "page",
                "folder": "work",
                "title": "Container Page",
            }))
            .await
            .unwrap();

        let page = repo
            .create_document(&json!({
                "content_type": "page",
                "folder": "work",
                "parent": "",
                "title": "Initial Title",
                "status": "open",
                "priority": 7,
            }))
            .await
            .unwrap();

        let prop_count = async |doc_id: planrs::ports::repository::DocumentId| -> i64 {
            sqlx::query_scalar(
                "SELECT COUNT(*) FROM document_property_values WHERE document_id = $1",
            )
            .bind(doc_id.as_uuid())
            .fetch_one(&database.pool)
            .await
            .unwrap()
        };
        let search_title = async |doc_id: planrs::ports::repository::DocumentId| -> String {
            sqlx::query_scalar(
                "SELECT title_text FROM document_search_index WHERE document_id = $1",
            )
            .bind(doc_id.as_uuid())
            .fetch_one(&database.pool)
            .await
            .unwrap()
        };

        assert_eq!(prop_count(page.id).await, 2);
        assert_eq!(search_title(page.id).await, "Initial Title");

        repo.update_document_properties(
            page.id,
            &json!({
                "content_type": "page",
                "folder": "work",
                "parent": "",
                "title": "Renamed Title",
                "status": "open",
                "priority": 7,
            }),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(prop_count(page.id).await, 2);
        assert_eq!(search_title(page.id).await, "Renamed Title");

        repo.update_document_properties(
            page.id,
            &json!({
                "content_type": "page",
                "folder": "work",
                "parent": parent_page.id.to_string(),
                "title": "Renamed Title",
                "status": "open",
                "priority": 7,
            }),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(prop_count(page.id).await, 0);

        repo.update_document_properties(
            page.id,
            &json!({
                "content_type": "page",
                "folder": "work",
                "parent": "",
                "title": "Renamed Title",
                "status": "done",
                "priority": null,
            }),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(prop_count(page.id).await, 2);
        let status_val: String = sqlx::query_scalar(
            "SELECT text_val FROM document_property_values \
             WHERE document_id = $1 AND prop_name = 'status'",
        )
        .bind(page.id.as_uuid())
        .fetch_one(&database.pool)
        .await
        .unwrap();
        assert_eq!(status_val, "done");

        assert!(repo.delete_document(page.id, actor.id).await.unwrap());
        assert_eq!(prop_count(page.id).await, 0);

        assert!(repo.restore_document(page.id).await.unwrap().is_some());
        assert_eq!(prop_count(page.id).await, 2);
    })
    .await;
}
