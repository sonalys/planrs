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
async fn postgres_contract_documents_crud_and_fenced_append() {
    with_database(|database| async move {
        let backend = PostgresBackend(&database.repository);
        documents_contract::crud_and_fenced_append_contract(&backend).await;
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
async fn postgres_contract_notifications_trashed_document() {
    with_database(|database| async move {
        let backend = PostgresBackend(&database.repository);
        notifications_contract::trashed_document_notifications_contract(&backend).await;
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

#[tokio::test]
async fn postgres_update_document_properties_syncs_crdt_and_survives_subsequent_append() {
    with_database(|database| async move {
        let repo = &database.repository;
        repo.ensure_group("member").await.unwrap();
        let actor = User::new("crdt_sync_actor".to_string(), "hash:sync".to_string());
        repo.create_user(&actor).await.unwrap();

        let page = repo
            .create_document(&json!({
                "content_type": "page",
                "folder": "work",
                "title": "Initial",
            }))
            .await
            .unwrap();

        repo.update_document_properties(
            page.id,
            &json!({
                "content_type": "page",
                "folder": "work",
                "title": "GraphQL Updated",
                "Summary": { "type": "string", "value": "Synced into CRDT" },
            }),
        )
        .await
        .unwrap()
        .unwrap();

        let loaded = repo.load_document(page.id).await.unwrap().unwrap();
        assert_eq!(
            loaded.snapshot_epoch, 1,
            "direct update_document_properties must bump snapshot_epoch when syncing CRDT"
        );
        let mut crdt = loaded.into_document();
        let synced_props = crdt.get_properties().unwrap();
        assert_eq!(synced_props.get("title"), Some(&json!("GraphQL Updated")));
        assert_eq!(
            synced_props.get("Summary"),
            Some(&json!({ "type": "string", "value": "Synced into CRDT" }))
        );

        let sv = crdt.state_vector();
        crdt.add_block(
            &json!({
                "id": "blk-after-update",
                "type": "paragraph",
                "content": [{ "type": "text", "text": "Follow-up edit" }]
            }),
            None,
            None,
        )
        .unwrap();
        let delta = crdt.encode_state_since(&sv);
        assert!(matches!(
            repo.append_update_fenced(page.id, actor.id, &delta, None, Some(0))
                .await,
            Err(planrs::ports::repository::RepositoryError::SnapshotEpochMismatch)
        ));
        repo.append_update_fenced(page.id, actor.id, &delta, None, Some(1))
            .await
            .unwrap()
            .unwrap();

        let summary = repo.get_document_summary(page.id).await.unwrap().unwrap();
        assert_eq!(
            summary.properties.get("title"),
            Some(&json!("GraphQL Updated"))
        );
        assert_eq!(
            summary.properties.get("Summary"),
            Some(&json!({ "type": "string", "value": "Synced into CRDT" }))
        );
        let search_title: String = sqlx::query_scalar(
            "SELECT title_text FROM document_search_index WHERE document_id = $1",
        )
        .bind(page.id.as_uuid())
        .fetch_one(&database.pool)
        .await
        .unwrap();
        assert_eq!(search_title, "GraphQL Updated");

        let mut expected = serde_json::Map::new();
        expected.insert("folder".to_string(), json!("moved"));
        let mut revert = std::collections::BTreeMap::new();
        revert.insert("folder".to_string(), Some(json!("work")));
        assert!(
            !repo
                .revert_document_properties_if_matching(page.id, &expected, &revert)
                .await
                .unwrap(),
            "CAS revert must not overwrite when current structural value differs"
        );
        repo.update_document_properties(page.id, &json!({ "folder": "moved" }))
            .await
            .unwrap()
            .unwrap();
        assert!(
            repo.revert_document_properties_if_matching(page.id, &expected, &revert)
                .await
                .unwrap(),
            "CAS revert must revert when current structural value matches expected"
        );
        let reverted = repo.get_document_summary(page.id).await.unwrap().unwrap();
        assert_eq!(reverted.properties.get("folder"), Some(&json!("work")));
    })
    .await;
}

#[tokio::test]
async fn postgres_long_custom_string_property_over_2704_bytes_succeeds_and_queries_via_prefix_index()
 {
    use planrs::ports::repository::RepoDocumentQuery;
    use planrs_api::{
        CollectionFilterGroup, CollectionFilterOperator, CollectionFilterRule, CollectionMatchMode,
        QueryOrdering, SortDirection,
    };

    with_database(|database| async move {
        let repo = &database.repository;
        repo.ensure_group("member").await.unwrap();
        let actor = User::new("long_prop_actor".to_string(), "hash:long".to_string());
        repo.create_user(&actor).await.unwrap();

        let shared_prefix = "a".repeat(256);
        let long_a = format!("{shared_prefix}{}", "x".repeat(6632));
        let long_b = format!("{shared_prefix}{}", "y".repeat(6632));
        assert_eq!(long_a.len(), 6888);
        assert_eq!(long_b.len(), 6888);

        let doc_a = repo
            .create_document(&json!({
                "content_type": "page",
                "folder": "work",
                "title": "Doc A",
                "Summary": { "type": "string", "value": long_a },
            }))
            .await
            .unwrap();

        let doc_b = repo
            .create_document(&json!({
                "content_type": "page",
                "folder": "work",
                "title": "Doc B",
            }))
            .await
            .unwrap();
        repo.update_document_properties(
            doc_b.id,
            &json!({
                "content_type": "page",
                "folder": "work",
                "title": "Doc B",
                "Summary": { "type": "string", "value": long_b },
            }),
        )
        .await
        .unwrap()
        .unwrap();

        let doc_c = repo
            .create_document(&json!({
                "content_type": "page",
                "folder": "work",
                "title": "Doc C",
            }))
            .await
            .unwrap();
        {
            let page_c = doc_c.id.to_string();
            let mut crdt = repo
                .load_document(doc_c.id)
                .await
                .unwrap()
                .unwrap()
                .into_document();
            crdt.declare_page(&page_c).unwrap();
            let sv = crdt.state_vector();
            crdt.create_property(
                &page_c,
                "Summary",
                &json!({ "type": "string", "value": long_a }),
                1,
            )
            .unwrap();
            repo.append_update(doc_c.id, actor.id, &crdt.encode_state_since(&sv))
                .await
                .unwrap()
                .unwrap();
        }

        let matched = repo
            .query_documents(&RepoDocumentQuery {
                folder: Some("work".to_string()),
                filter: Some(CollectionFilterGroup {
                    match_mode: CollectionMatchMode::All,
                    rules: vec![CollectionFilterRule {
                        id: "r1".to_string(),
                        property: "Summary".to_string(),
                        property_type: Some("string".to_string()),
                        operator: CollectionFilterOperator::Equals,
                        value: Some(long_a.clone()),
                    }],
                    refine: Vec::new(),
                }),
                search: None,
                ordering: QueryOrdering::Name(SortDirection::Asc),
                cursor: None,
                limit: 10,
            })
            .await
            .unwrap();
        let matched_ids: Vec<_> = matched.into_iter().map(|d| d.id).collect();
        assert_eq!(matched_ids, vec![doc_a.id, doc_c.id]);

        let not_matched = repo
            .query_documents(&RepoDocumentQuery {
                folder: Some("work".to_string()),
                filter: Some(CollectionFilterGroup {
                    match_mode: CollectionMatchMode::All,
                    rules: vec![CollectionFilterRule {
                        id: "r2".to_string(),
                        property: "Summary".to_string(),
                        property_type: Some("string".to_string()),
                        operator: CollectionFilterOperator::NotEquals,
                        value: Some(long_a),
                    }],
                    refine: Vec::new(),
                }),
                search: None,
                ordering: QueryOrdering::Name(SortDirection::Asc),
                cursor: None,
                limit: 10,
            })
            .await
            .unwrap();
        let not_matched_ids: Vec<_> = not_matched.into_iter().map(|d| d.id).collect();
        assert_eq!(
            not_matched_ids,
            vec![doc_b.id],
            "NotEquals must distinguish >256-char strings sharing the same 256-char prefix"
        );

        sqlx::query("CREATE INDEX tmp_54000_test_idx ON documents ((properties->>'huge_raw'))")
            .execute(&database.pool)
            .await
            .unwrap();
        let mut state: u64 = 0x9e37_79b9_7f4a_7c15;
        let mut huge_incompressible = String::with_capacity(4500);
        for _ in 0..4500 {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            let ch = (b'!' + (state % 90) as u8) as char;
            huge_incompressible.push(ch);
        }
        let pg_54000_err = repo
            .update_document_properties(
                doc_a.id,
                &json!({
                    "content_type": "page",
                    "folder": "work",
                    "huge_raw": huge_incompressible,
                }),
            )
            .await;
        sqlx::query("DROP INDEX IF EXISTS tmp_54000_test_idx")
            .execute(&database.pool)
            .await
            .unwrap();
        assert!(
            matches!(
                pg_54000_err,
                Err(planrs::ports::repository::RepositoryError::InvalidUpdate(_))
            ),
            "SQLSTATE 54000 must map to non-retryable InvalidUpdate, got {pg_54000_err:?}"
        );

        let text_idx_def: String = sqlx::query_scalar(
            "SELECT indexdef FROM pg_indexes \
             WHERE schemaname = current_schema() AND indexname = 'dpv_name_text_idx'",
        )
        .fetch_one(&database.pool)
        .await
        .unwrap();
        assert!(
            text_idx_def.contains("left") && text_idx_def.contains("(text_val_lower, 256)"),
            "{text_idx_def}"
        );
        let ref_idx_def: String = sqlx::query_scalar(
            "SELECT indexdef FROM pg_indexes \
             WHERE schemaname = current_schema() AND indexname = 'dpv_name_ref_idx'",
        )
        .fetch_one(&database.pool)
        .await
        .unwrap();
        assert!(
            ref_idx_def.contains("left") && ref_idx_def.contains("(ref_val, 256)"),
            "{ref_idx_def}"
        );
        let due_idx_def: String = sqlx::query_scalar(
            "SELECT indexdef FROM pg_indexes \
             WHERE schemaname = current_schema() AND indexname = 'document_triggers_due_idx'",
        )
        .fetch_one(&database.pool)
        .await
        .unwrap();
        assert!(
            due_idx_def.contains("occurrence_key IS NOT NULL")
                && due_idx_def.contains("last_fired_at IS NULL"),
            "{due_idx_def}"
        );
    })
    .await;
}
