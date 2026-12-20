use std::collections::BTreeMap;

use axum::{Json, body::to_bytes, extract::State, http::StatusCode};
use planrs_api::{
    DocumentFilter, DocumentsQuery, ObjectId, SetRelationInput, WorkspaceBackend, WorkspaceError,
};
use serde_json::{Value, json};

use super::batches::batch_clone;
use super::*;
use crate::{
    auth::AccessLevel,
    controller::{
        access::{document_access, document_access_by_id},
        error::ServiceError,
        graphql::{GraphqlRequest, execute_graphql},
        ws_session::process_ws_message,
    },
    services::{
        documents::{
            apply_document_batch_service, clone_document_service, clone_document_with_id_service,
            create_document_service, create_document_with_id_service, delete_document_service,
            restore_document_service, update_document_properties_service,
        },
        workspace::{MAX_PAGE_SCANS, PageScan, ServerWorkspaceBackend},
    },
};
fn scan_page(rows: &[u32], limit: u32, before: Option<u32>) -> (Vec<u32>, Option<u32>, usize) {
    let mut scan = PageScan::new(limit, before);
    let mut fetches = 0;
    loop {
        fetches += 1;
        let batch: Vec<u32> = rows
            .iter()
            .copied()
            .filter(|row| scan.before().is_none_or(|before| *row > before))
            .take(usize::try_from(scan.batch()).unwrap())
            .collect();
        let readable = batch.iter().copied().filter(|row| row % 2 == 0).collect();
        if scan.absorb(batch.len(), batch.last().copied(), readable, |row| *row) {
            break;
        }
    }
    let (page, next) = scan.finish();
    (page, next, fetches)
}
#[test]
fn a_listing_page_fills_past_rows_the_principal_cannot_read() {
    let rows: Vec<u32> = (0..40)
        .map(|row| row * 2 + 1)
        .chain([100, 102, 104])
        .collect();
    let (page, next, fetches) = scan_page(&rows, 2, None);
    assert_eq!(page, [100, 102]);
    assert_eq!(next, Some(102));
    assert!(fetches > 1);
    assert_eq!(scan_page(&rows, 2, next), (vec![104], None, 1));
    let rows: Vec<u32> = (1..=20).collect();
    let mut seen = Vec::new();
    let mut before = None;
    loop {
        let (page, next, _) = scan_page(&rows, 5, before);
        seen.extend(page);
        before = next;
        if before.is_none() {
            break;
        }
    }
    assert_eq!(seen, (1..=10).map(|row| row * 2).collect::<Vec<_>>());
    let unreadable: Vec<u32> = (0..10_000).map(|row| row * 2 + 1).collect();
    let (page, next, fetches) = scan_page(&unreadable, 1, None);
    assert!(page.is_empty());
    assert_eq!(fetches, MAX_PAGE_SCANS);
    assert!(next.is_some());
}
#[tokio::test]
async fn graphql_documents_can_be_created_updated_trashed_and_restored() {
    let state = test_state();
    grant_admin_relations(&state).await;
    let user = Some(Extension(AuthenticatedUser {
        user_id: UserId::new(),
        username: "alice".to_string(),
        groups: vec!["admin".to_string()],
    }));

    let response = execute_graphql(
            State(state.clone()),
            user.clone(),
            Json(GraphqlRequest {
                query: r#"mutation { createDocument(propertiesJson: "{\"content_type\":\"page\",\"folder\":\"0190a000-0000-7000-8000-000000000001\",\"title\":\"Lifecycle\"}") { id title properties } }"#.to_string(),
                variables: None,
                operation_name: None,
            }),
        )
        .await;
    assert_eq!(response.status(), StatusCode::OK);
    let body: Value =
        serde_json::from_slice(&to_bytes(response.into_body(), usize::MAX).await.unwrap()).unwrap();
    let document_id = body["data"]["createDocument"]["id"]
        .as_str()
        .unwrap()
        .to_string();
    assert_eq!(body["data"]["createDocument"]["title"], "Lifecycle");

    let response = execute_graphql(
            State(state.clone()),
            user.clone(),
            Json(GraphqlRequest {
                query: format!(
                    "mutation {{ updateDocumentProperties(id: \"{document_id}\", propertiesJson: \"{{\\\"title\\\":\\\"Updated\\\"}}\") {{ id title }} }}"
                ),
                variables: None,
                operation_name: None,
            }),
        )
        .await;
    assert_eq!(response.status(), StatusCode::OK);
    let body: Value =
        serde_json::from_slice(&to_bytes(response.into_body(), usize::MAX).await.unwrap()).unwrap();
    assert_eq!(body["data"]["updateDocumentProperties"]["title"], "Updated");

    let response = execute_graphql(
            State(state.clone()),
            user.clone(),
            Json(GraphqlRequest {
                query: format!(
                    "{{ documentActivity(id: \"{document_id}\") {{ author {{ id }} lastEditor {{ id }} deletedAt }} documentEvents(id: \"{document_id}\") {{ items {{ id }} nextCursor }} }}"
                ),
                variables: None,
                operation_name: None,
            }),
        )
        .await;
    assert_eq!(response.status(), StatusCode::OK);
    let body: Value =
        serde_json::from_slice(&to_bytes(response.into_body(), usize::MAX).await.unwrap()).unwrap();
    assert!(body["data"]["documentActivity"]["deletedAt"].is_null());
    assert_eq!(
        body["data"]["documentEvents"]["items"]
            .as_array()
            .unwrap()
            .len(),
        1
    );

    let response = execute_graphql(
        State(state.clone()),
        user.clone(),
        Json(GraphqlRequest {
            query: format!("mutation {{ deleteDocument(id: \"{document_id}\") }}"),
            variables: None,
            operation_name: None,
        }),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    let body: Value =
        serde_json::from_slice(&to_bytes(response.into_body(), usize::MAX).await.unwrap()).unwrap();
    assert_eq!(body["data"]["deleteDocument"], true);

    let response = execute_graphql(
            State(state.clone()),
            user.clone(),
            Json(GraphqlRequest {
                query: format!(
                    "{{ document(id: \"{document_id}\") {{ id title deletedAt }} documents(filterJson: \"{{\\\"content_type\\\":\\\"page\\\"}}\", trashed: true) {{ items {{ id deletedAt }} }} }}"
                ),
                variables: None,
                operation_name: None,
            }),
        )
        .await;
    assert_eq!(response.status(), StatusCode::OK);
    let body: Value =
        serde_json::from_slice(&to_bytes(response.into_body(), usize::MAX).await.unwrap()).unwrap();
    assert!(body["data"]["document"]["deletedAt"].is_string());
    assert_eq!(body["data"]["documents"]["items"][0]["id"], document_id);

    let response = execute_graphql(
        State(state.clone()),
        user,
        Json(GraphqlRequest {
            query: format!(
                "mutation {{ restoreDocument(id: \"{document_id}\") {{ id deletedAt }} }}"
            ),
            variables: None,
            operation_name: None,
        }),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    let body: Value =
        serde_json::from_slice(&to_bytes(response.into_body(), usize::MAX).await.unwrap()).unwrap();
    assert!(body["data"]["restoreDocument"]["deletedAt"].is_null());
}

#[tokio::test]
async fn created_documents_inherit_folder_authorizations() {
    let state = test_state();
    let author_id = UserId::new();
    let viewer_id = UserId::new();
    let author = member_principal(author_id);
    let viewer = member_principal(viewer_id);
    state
        .dependencies
        .access_repository
        .set_relation(
            &SubjectId::user(author_id),
            "folder",
            PROJECTS_FOLDER,
            "editor",
        )
        .await
        .unwrap();
    state
        .dependencies
        .access_repository
        .set_relation(
            &SubjectId::user(viewer_id),
            "folder",
            WORKSPACE_FOLDER,
            "viewer",
        )
        .await
        .unwrap();

    let document = create_document_service(
        &state,
        &author,
        json!({
            "content_type": "page",
            "folder": PROJECTS_FOLDER,
            "title": "New project page"
        }),
    )
    .await
    .unwrap();
    assert_eq!(
        document_access(&state, &viewer, &document).await.unwrap(),
        AccessLevel::Read
    );
    state
        .dependencies
        .access_repository
        .set_relation(
            &SubjectId::user(viewer_id),
            "folder",
            WORKSPACE_FOLDER,
            "editor",
        )
        .await
        .unwrap();
    assert_eq!(
        document_access(&state, &viewer, &document).await.unwrap(),
        AccessLevel::Write
    );

    state
        .dependencies
        .access_repository
        .delete_relation(&SubjectId::user(viewer_id), "folder", WORKSPACE_FOLDER)
        .await
        .unwrap();
    assert_eq!(
        document_access(&state, &viewer, &document).await.unwrap(),
        AccessLevel::None
    );
}
#[tokio::test]
async fn documents_can_be_created_and_cloned_under_client_chosen_ids() {
    let state = test_state();
    grant_admin_relations(&state).await;
    let author_id = UserId::new();
    let other_id = UserId::new();
    let author = member_principal(author_id);
    let other = member_principal(other_id);
    for user in [author_id, other_id] {
        state
            .dependencies
            .access_repository
            .set_relation(&SubjectId::user(user), "folder", PROJECTS_FOLDER, "editor")
            .await
            .unwrap();
    }
    let properties = json!({ "content_type": "page", "folder": PROJECTS_FOLDER });

    let chosen = DocumentId::new();
    let created =
        create_document_with_id_service(&state, &author, properties.clone(), Some(chosen))
            .await
            .unwrap();
    assert_eq!(created.id, chosen);
    let replayed =
        create_document_with_id_service(&state, &author, properties.clone(), Some(chosen))
            .await
            .unwrap();
    assert_eq!(replayed.id, chosen);
    assert_eq!(replayed.created_at, created.created_at);
    assert!(matches!(
        create_document_with_id_service(&state, &other, properties.clone(), Some(chosen)).await,
        Err(ServiceError::Forbidden)
    ));
    let random = DocumentId::parse("3f2b1c9e-7a44-4d0e-9c1b-5a6d7e8f9a0b").unwrap();
    assert!(matches!(
        create_document_with_id_service(&state, &author, properties.clone(), Some(random)).await,
        Err(ServiceError::BadRequest(_))
    ));

    let clone_id = DocumentId::new();
    let child = json!({ "content_type": "page", "parent": chosen.to_string() });
    let clone =
        clone_document_with_id_service(&state, &author, chosen, child.clone(), Some(clone_id))
            .await
            .unwrap();
    assert_eq!(clone.id, clone_id);
    let again = clone_document_with_id_service(&state, &author, chosen, child, Some(clone_id))
        .await
        .unwrap();
    assert_eq!(again.id, clone_id);
    assert_eq!(again.created_at, clone.created_at);
}

#[tokio::test]
async fn cloning_preserves_source_author_and_direct_relations() {
    let state = test_state();
    grant_admin_relations(&state).await;
    let author_id = UserId::new();
    let reader_id = UserId::new();
    let author = member_principal(author_id);
    let reader = member_principal(reader_id);
    state
        .dependencies
        .access_repository
        .set_relation(
            &SubjectId::user(author_id),
            "folder",
            PROJECTS_FOLDER,
            "editor",
        )
        .await
        .unwrap();

    let source = create_document_service(
        &state,
        &author,
        json!({ "content_type": "page", "folder": PROJECTS_FOLDER, "title": "Source" }),
    )
    .await
    .unwrap();
    for request in [
        json!({
            "type": "define_shape",
            "name": "page",
            "sections": { "scratch": "string" }
        }),
        json!({
            "type": "set_section",
            "operation": { "section": "scratch", "value": "copied" }
        }),
    ] {
        let message = command(source.id, request);
        process_ws_message(&state, "session", source.id, message, Some(author_id), true)
            .await
            .unwrap();
    }
    let container = create_document_service(
        &state,
        &author,
        json!({ "content_type": "page", "folder": PROJECTS_FOLDER, "title": "Container" }),
    )
    .await
    .unwrap();
    state
        .dependencies
        .access_repository
        .set_relation(
            &SubjectId::user(reader_id),
            "document",
            &container.id.to_string(),
            "editor",
        )
        .await
        .unwrap();
    assert!(matches!(
        clone_document_service(
            &state,
            &reader,
            source.id,
            json!({ "content_type": "page", "parent": container.id.to_string() }),
        )
        .await,
        Err(ServiceError::NotFound)
    ));

    state
        .dependencies
        .access_repository
        .set_relation(
            &SubjectId::user(reader_id),
            "document",
            &source.id.to_string(),
            "viewer",
        )
        .await
        .unwrap();
    let clone = clone_document_service(
        &state,
        &reader,
        source.id,
        json!({ "content_type": "page", "parent": container.id.to_string() }),
    )
    .await
    .unwrap();

    let activity = state
        .dependencies
        .document_repository
        .get_document_activity(clone.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(activity.author_id, Some(author_id));
    assert_eq!(activity.last_editor_id, Some(author_id));

    let relations = state
        .dependencies
        .access_repository
        .list_object_relations("document", &clone.id.to_string())
        .await
        .unwrap();
    assert!(relations.iter().any(|relation| {
        relation.subject_id == SubjectId::user(author_id) && relation.relation == "owner"
    }));
    assert!(relations.iter().any(|relation| {
        relation.subject_id == SubjectId::user(reader_id) && relation.relation == "viewer"
    }));
    assert!(!relations.iter().any(|relation| {
        relation.subject_id == SubjectId::user(reader_id) && relation.relation == "owner"
    }));

    let copied = state
        .dependencies
        .document_repository
        .load_document(clone.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        copied.document().get_section("scratch").unwrap(),
        Some(json!("copied"))
    );
}
#[tokio::test]
async fn trashed_documents_are_read_only_but_visitable() {
    let state = test_state();
    let page = state
        .dependencies
        .document_repository
        .create_document(&serde_json::json!({
            "content_type": "page",
            "folder": WORKSPACE_FOLDER
        }))
        .await
        .unwrap();
    let admin =
        AccessPrincipal::authenticated(SubjectId::user(UserId::new()), vec!["admin".to_string()]);
    grant_admin_relations(&state).await;
    assert_eq!(
        document_access(&state, &admin, &page).await.unwrap(),
        AccessLevel::Write
    );

    let message = command(
        page.id,
        serde_json::json!({
            "type": "define_shape",
            "name": "page",
            "sections": { "title": "string" }
        }),
    );
    let author = UserId::new();
    process_ws_message(&state, "session", page.id, message, Some(author), true)
        .await
        .unwrap();
    let message = command(
        page.id,
        serde_json::json!({
            "type": "set_section",
            "operation": { "section": "title", "value": "hello" }
        }),
    );
    let editor = UserId::new();
    process_ws_message(&state, "session", page.id, message, Some(editor), true)
        .await
        .unwrap();

    state
        .dependencies
        .document_repository
        .delete_document(page.id, UserId::new())
        .await
        .unwrap();
    let trashed = state
        .dependencies
        .document_repository
        .get_document_summary(page.id)
        .await
        .unwrap()
        .unwrap();
    assert!(trashed.deleted_at.is_some());
    assert_eq!(
        document_access(&state, &admin, &trashed).await.unwrap(),
        AccessLevel::Read
    );

    assert_eq!(
        document_access_by_id(&state, &admin, page.id)
            .await
            .unwrap()
            .unwrap(),
        AccessLevel::Read
    );
    let activity = state
        .dependencies
        .document_repository
        .get_document_activity(page.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(activity.author_id, Some(author));
    assert_eq!(activity.last_editor_id, Some(editor));
    assert!(trashed.deleted_by.is_some());
    assert!(trashed.deleted_at.is_some());

    restore_document_service(&state, &admin, page.id)
        .await
        .unwrap();
    let restored = state
        .dependencies
        .document_repository
        .get_document_summary(page.id)
        .await
        .unwrap()
        .unwrap();
    assert!(restored.deleted_at.is_none());
    assert_eq!(
        document_access(&state, &admin, &restored).await.unwrap(),
        AccessLevel::Write
    );
}
#[tokio::test]
async fn public_principals_never_list_or_read_trashed_documents() {
    let state = test_state();
    grant_admin_relations(&state).await;
    let admin = admin_principal(UserId::new());
    let viewer =
        AccessPrincipal::authenticated(SubjectId::user(UserId::new()), vec!["member".to_string()]);
    let anonymous = AccessPrincipal::from_extension(None);

    let live_public = state
        .dependencies
        .document_repository
        .create_document(&json!({
            "content_type": "page",
            "folder": PUBLIC_FOLDER,
            "title": "Live Public"
        }))
        .await
        .unwrap();
    let trashed_in_public_folder = state
        .dependencies
        .document_repository
        .create_document(&json!({
            "content_type": "page",
            "folder": PUBLIC_FOLDER,
            "title": "Deleted Secret"
        }))
        .await
        .unwrap();
    let trashed_direct_public = state
        .dependencies
        .document_repository
        .create_document(&json!({
            "content_type": "page",
            "folder": WORKSPACE_FOLDER,
            "title": "Deleted Direct"
        }))
        .await
        .unwrap();
    for (subject, object_type, object_id) in [
        (SubjectId::public(), "folder", PUBLIC_FOLDER.to_string()),
        (
            SubjectId::public(),
            "document",
            trashed_direct_public.id.to_string(),
        ),
        (
            viewer.subject_id.clone(),
            "folder",
            PUBLIC_FOLDER.to_string(),
        ),
    ] {
        state
            .dependencies
            .access_repository
            .set_relation(&subject, object_type, &object_id, "viewer")
            .await
            .unwrap();
    }
    for id in [trashed_in_public_folder.id, trashed_direct_public.id] {
        state
            .dependencies
            .document_repository
            .delete_document(id, UserId::new())
            .await
            .unwrap();
    }

    let trashed_folder_summary = state
        .dependencies
        .document_repository
        .get_document_summary(trashed_in_public_folder.id)
        .await
        .unwrap()
        .unwrap();
    let trashed_direct_summary = state
        .dependencies
        .document_repository
        .get_document_summary(trashed_direct_public.id)
        .await
        .unwrap()
        .unwrap();
    let anon_backend = ServerWorkspaceBackend {
        state: &state,
        principal: &anonymous,
    };
    let anon_trash = anon_backend
        .documents(DocumentsQuery {
            filter: DocumentFilter::default(),
            before: None,
            limit: Some(50),
            trashed: true,
        })
        .await
        .unwrap();
    assert!(anon_trash.items.is_empty());
    assert!(anon_trash.next_cursor.is_none());

    let anon_live = anon_backend
        .documents(DocumentsQuery {
            filter: DocumentFilter::default(),
            before: None,
            limit: Some(50),
            trashed: false,
        })
        .await
        .unwrap();
    let live_ids: Vec<DocumentId> = anon_live.items.iter().map(|doc| doc.id).collect();
    assert_eq!(live_ids, vec![live_public.id]);

    assert!(
        anon_backend
            .document(trashed_in_public_folder.id)
            .await
            .unwrap()
            .is_none()
    );
    assert!(
        anon_backend
            .document(trashed_direct_public.id)
            .await
            .unwrap()
            .is_none()
    );
    assert_eq!(
        document_access(&state, &anonymous, &trashed_folder_summary)
            .await
            .unwrap(),
        AccessLevel::None
    );
    assert_eq!(
        document_access(&state, &anonymous, &trashed_direct_summary)
            .await
            .unwrap(),
        AccessLevel::None
    );
    let response = execute_graphql(
        State(state.clone()),
        None,
        Json(GraphqlRequest {
            query: format!(
                "{{ documents(trashed: true) {{ items {{ id }} }} document(id: \"{}\") {{ id }} }}",
                trashed_in_public_folder.id
            ),
            variables: None,
            operation_name: None,
        }),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    let body: Value =
        serde_json::from_slice(&to_bytes(response.into_body(), usize::MAX).await.unwrap()).unwrap();
    assert_eq!(
        body["data"]["documents"]["items"].as_array().map(Vec::len),
        Some(0)
    );
    assert!(body["data"]["document"].is_null());

    let activity_response = execute_graphql(
        State(state.clone()),
        None,
        Json(GraphqlRequest {
            query: format!(
                "{{ documentActivity(id: \"{}\") {{ deletedAt }} }}",
                trashed_in_public_folder.id
            ),
            variables: None,
            operation_name: None,
        }),
    )
    .await;
    assert_eq!(activity_response.status(), StatusCode::OK);
    let activity_body: Value = serde_json::from_slice(
        &to_bytes(activity_response.into_body(), usize::MAX)
            .await
            .unwrap(),
    )
    .unwrap();
    assert!(
        activity_body["errors"]
            .as_array()
            .is_some_and(|errors| !errors.is_empty())
    );
    let admin_backend = ServerWorkspaceBackend {
        state: &state,
        principal: &admin,
    };
    let admin_trash = admin_backend
        .documents(DocumentsQuery {
            filter: DocumentFilter::default(),
            before: None,
            limit: Some(50),
            trashed: true,
        })
        .await
        .unwrap();
    let admin_trash_ids: std::collections::HashSet<DocumentId> =
        admin_trash.items.iter().map(|doc| doc.id).collect();
    assert!(admin_trash_ids.contains(&trashed_in_public_folder.id));
    assert!(admin_trash_ids.contains(&trashed_direct_public.id));

    assert_eq!(
        document_access(&state, &viewer, &trashed_folder_summary)
            .await
            .unwrap(),
        AccessLevel::Read
    );
    assert!(matches!(
        restore_document_service(&state, &viewer, trashed_in_public_folder.id).await,
        Err(ServiceError::Forbidden)
    ));
}
#[tokio::test]
async fn inaccessible_documents_look_missing() {
    let state = test_state();
    let page = state
        .dependencies
        .document_repository
        .create_document(&serde_json::json!({
            "content_type": "page",
            "folder": WORKSPACE_FOLDER
        }))
        .await
        .unwrap();
    let member = Some(Extension(AuthenticatedUser {
        user_id: UserId::new(),
        username: "bob".to_string(),
        groups: vec!["member".to_string()],
    }));

    let principal = AccessPrincipal::from_extension(member.as_ref());
    assert!(matches!(
        document_access_by_id(&state, &principal, page.id)
            .await
            .unwrap(),
        Some(AccessLevel::None)
    ));
    assert!(
        document_access_by_id(&state, &principal, DocumentId::new())
            .await
            .unwrap()
            .is_none()
    );
}

#[tokio::test]
async fn document_mutations_require_write_access_on_target_and_folder() {
    let state = test_state();
    grant_admin_relations(&state).await;
    let member_id = UserId::new();
    let admin_id = UserId::new();
    let member = member_principal(member_id);
    let admin = admin_principal(admin_id);
    let page = state
        .dependencies
        .document_repository
        .create_document(&json!({
            "content_type": "page",
            "folder": PRIVATE_FOLDER,
            "title": "Secret"
        }))
        .await
        .unwrap();
    assert!(matches!(
        update_document_properties_service(&state, &member, page.id, json!({ "title": "Hacked" }))
            .await,
        Err(ServiceError::NotFound)
    ));
    assert!(matches!(
        delete_document_service(&state, &member, page.id).await,
        Err(ServiceError::NotFound)
    ));
    assert!(matches!(
        create_document_service(
            &state,
            &member,
            json!({ "content_type": "page", "parent": page.id.to_string() })
        )
        .await,
        Err(ServiceError::NotFound)
    ));
    assert!(matches!(
        create_document_service(
            &state,
            &member,
            json!({ "content_type": "page", "folder": PRIVATE_FOLDER })
        )
        .await,
        Err(ServiceError::Forbidden)
    ));
    assert!(matches!(
        create_document_service(&state, &member, json!({ "content_type": "page" })).await,
        Err(ServiceError::Forbidden)
    ));
    state
        .dependencies
        .access_repository
        .set_relation(
            &SubjectId::user(member_id),
            "folder",
            PRIVATE_FOLDER,
            "viewer",
        )
        .await
        .unwrap();
    assert!(matches!(
        update_document_properties_service(&state, &member, page.id, json!({ "title": "Hacked" }))
            .await,
        Err(ServiceError::Forbidden)
    ));
    assert!(matches!(
        delete_document_service(&state, &member, page.id).await,
        Err(ServiceError::Forbidden)
    ));
    assert!(matches!(
        create_document_service(
            &state,
            &member,
            json!({ "content_type": "page", "folder": PRIVATE_FOLDER })
        )
        .await,
        Err(ServiceError::Forbidden)
    ));
    assert!(matches!(
        create_document_service(
            &state,
            &member,
            json!({ "content_type": "page", "parent": page.id.to_string() })
        )
        .await,
        Err(ServiceError::Forbidden)
    ));
    state
        .dependencies
        .document_repository
        .delete_document(page.id, admin_id)
        .await
        .unwrap();
    assert!(matches!(
        update_document_properties_service(&state, &member, page.id, json!({ "title": "Hacked" }))
            .await,
        Err(ServiceError::Forbidden)
    ));
    assert!(matches!(
        delete_document_service(&state, &member, page.id).await,
        Err(ServiceError::Forbidden)
    ));
    assert!(matches!(
        restore_document_service(&state, &member, page.id).await,
        Err(ServiceError::Forbidden)
    ));
    state
        .dependencies
        .access_repository
        .set_relation(
            &SubjectId::user(member_id),
            "folder",
            PRIVATE_FOLDER,
            "editor",
        )
        .await
        .unwrap();
    assert!(
        restore_document_service(&state, &member, page.id)
            .await
            .is_ok()
    );
    assert!(
        update_document_properties_service(&state, &member, page.id, json!({ "title": "Updated" }))
            .await
            .is_ok()
    );
    assert!(
        create_document_service(
            &state,
            &member,
            json!({ "content_type": "page", "folder": PRIVATE_FOLDER })
        )
        .await
        .is_ok()
    );
    assert!(
        create_document_service(
            &state,
            &member,
            json!({ "content_type": "page", "parent": page.id.to_string() })
        )
        .await
        .is_ok()
    );
    assert!(matches!(
        update_document_properties_service(
            &state,
            &member,
            page.id,
            json!({ "folder": OTHER_FOLDER })
        )
        .await,
        Err(ServiceError::Forbidden)
    ));
    assert!(matches!(
        create_document_service(
            &state,
            &member,
            json!({ "content_type": "workspace-index", "folder": PRIVATE_FOLDER })
        )
        .await,
        Err(ServiceError::Forbidden)
    ));
    assert!(
        create_document_service(
            &state,
            &admin,
            json!({ "content_type": "workspace-index", "folder": PRIVATE_FOLDER })
        )
        .await
        .is_ok()
    );
}
#[tokio::test]
async fn a_property_update_cannot_widen_access_through_structure() {
    let state = test_state();
    grant_admin_relations(&state).await;
    let admin = admin_principal(UserId::new());
    let editor_id = UserId::new();
    let editor = member_principal(editor_id);
    state
        .dependencies
        .access_repository
        .set_relation(
            &SubjectId::user(editor_id),
            "folder",
            PROJECTS_FOLDER,
            "editor",
        )
        .await
        .unwrap();
    let page = create_document_service(
        &state,
        &editor,
        json!({ "content_type": "page", "folder": PROJECTS_FOLDER }),
    )
    .await
    .unwrap()
    .id;
    let private = create_document_service(
        &state,
        &admin,
        json!({ "content_type": "page", "folder": WORKSPACE_FOLDER }),
    )
    .await
    .unwrap()
    .id;

    let update = async |principal: &AccessPrincipal, properties: Value| {
        update_document_properties_service(&state, principal, page, properties).await
    };
    assert!(matches!(
        update(&editor, json!({ "content_type": "workspace-index" })).await,
        Err(ServiceError::Forbidden)
    ));
    assert!(matches!(
        update(&editor, json!({ "folder": null })).await,
        Err(ServiceError::Forbidden)
    ));
    assert!(matches!(
        update(
            &editor,
            json!({ "folder": null, "content_type": "checklist" })
        )
        .await,
        Err(ServiceError::Forbidden)
    ));
    assert!(matches!(
        update(&editor, json!({ "parent": private.to_string() })).await,
        Err(ServiceError::NotFound)
    ));
    assert!(matches!(
        update(&editor, json!({ "parent": page.to_string() })).await,
        Err(ServiceError::BadRequest(_))
    ));
    assert!(matches!(
        update(&editor, json!({ "parent": "not-a-document" })).await,
        Err(ServiceError::BadRequest(_))
    ));
    let sibling = create_document_service(
        &state,
        &editor,
        json!({ "content_type": "page", "folder": PROJECTS_FOLDER }),
    )
    .await
    .unwrap()
    .id;
    assert!(
        update(&editor, json!({ "content_type": "note" }))
            .await
            .is_ok()
    );
    assert!(
        update(&editor, json!({ "folder": PROJECTS_ARCHIVE_FOLDER }))
            .await
            .is_ok()
    );
    assert!(
        update(
            &editor,
            json!({ "folder": null, "parent": sibling.to_string() })
        )
        .await
        .is_ok()
    );
    assert!(
        update(&admin, json!({ "parent": null })).await.is_ok(),
        "an administrator makes a root document"
    );
}
#[tokio::test]
async fn a_property_update_cannot_place_a_document_inside_itself() {
    let state = test_state();
    grant_admin_relations(&state).await;
    let admin = admin_principal(UserId::new());
    let create = async |properties: Value| {
        create_document_service(&state, &admin, properties)
            .await
            .unwrap()
            .id
    };
    let page = create(json!({ "content_type": "page", "folder": WORKSPACE_FOLDER })).await;
    let child = create(json!({ "content_type": "page", "parent": page.to_string() })).await;
    let grandchild = create(json!({ "content_type": "page", "parent": child.to_string() })).await;
    let sibling = create(json!({ "content_type": "page", "folder": WORKSPACE_FOLDER })).await;

    for inside in [child, grandchild] {
        assert!(
            matches!(
                update_document_properties_service(
                    &state,
                    &admin,
                    page,
                    json!({ "parent": inside.to_string() }),
                )
                .await,
                Err(ServiceError::BadRequest(_))
            ),
            "{inside} is inside the page"
        );
    }
    assert!(
        update_document_properties_service(
            &state,
            &admin,
            page,
            json!({ "parent": sibling.to_string() }),
        )
        .await
        .is_ok()
    );
}
#[tokio::test]
async fn a_copy_of_a_system_document_needs_an_administrator() {
    let state = test_state();
    grant_admin_relations(&state).await;
    let admin = admin_principal(UserId::new());
    let member_id = UserId::new();
    let member = member_principal(member_id);
    state
        .dependencies
        .access_repository
        .set_relation(
            &SubjectId::user(member_id),
            "folder",
            PROJECTS_FOLDER,
            "editor",
        )
        .await
        .unwrap();
    let system = create_document_service(
        &state,
        &admin,
        json!({ "content_type": "access-index", "folder": WORKSPACE_FOLDER }),
    )
    .await
    .unwrap()
    .id;
    state
        .dependencies
        .access_repository
        .set_relation(
            &SubjectId::user(member_id),
            "document",
            &system.to_string(),
            "viewer",
        )
        .await
        .unwrap();
    let placement = json!({ "folder": PROJECTS_FOLDER });
    assert!(matches!(
        clone_document_service(&state, &member, system, placement.clone()).await,
        Err(ServiceError::Forbidden)
    ));
    assert!(matches!(
        apply_document_batch_service(
            &state,
            &member,
            vec![batch_clone(DocumentId::new(), system, placement.clone())],
        )
        .await,
        Err(ServiceError::Forbidden)
    ));
    let page = create_document_service(
        &state,
        &admin,
        json!({ "content_type": "page", "folder": PROJECTS_FOLDER }),
    )
    .await
    .unwrap()
    .id;
    assert!(
        clone_document_service(&state, &member, page, placement)
            .await
            .is_ok()
    );
}

#[tokio::test]
async fn folder_editors_can_create_pages_in_root_and_subfolders() {
    let state = test_state();
    grant_admin_relations(&state).await;
    let root_editor_id = UserId::new();
    let nested_editor_id = UserId::new();
    let viewer_id = UserId::new();
    let root_editor = member_principal(root_editor_id);
    let nested_editor = member_principal(nested_editor_id);
    let viewer = member_principal(viewer_id);
    state
        .dependencies
        .access_repository
        .set_relation(
            &SubjectId::user(root_editor_id),
            "folder",
            WORKSPACE_FOLDER,
            "editor",
        )
        .await
        .unwrap();

    for properties in [
        json!({ "content_type": "page", "folder": WORKSPACE_FOLDER }),
        json!({ "content_type": "page", "folder": PROJECTS_FOLDER }),
        json!({ "content_type": "page", "folder": PROJECTS_ARCHIVE_FOLDER }),
    ] {
        assert!(
            create_document_service(&state, &root_editor, properties)
                .await
                .is_ok()
        );
    }
    state
        .dependencies
        .access_repository
        .set_relation(
            &SubjectId::user(nested_editor_id),
            "folder",
            PROJECTS_FOLDER,
            "editor",
        )
        .await
        .unwrap();
    assert!(
        create_document_service(
            &state,
            &nested_editor,
            json!({ "content_type": "page", "folder": PROJECTS_FOLDER })
        )
        .await
        .is_ok()
    );
    assert!(
        create_document_service(
            &state,
            &nested_editor,
            json!({ "content_type": "page", "folder": PROJECTS_ARCHIVE_FOLDER })
        )
        .await
        .is_ok()
    );
    assert!(matches!(
        create_document_service(
            &state,
            &nested_editor,
            json!({ "content_type": "page", "folder": WORKSPACE_FOLDER })
        )
        .await,
        Err(ServiceError::Forbidden)
    ));
    assert!(matches!(
        create_document_service(
            &state,
            &nested_editor,
            json!({ "content_type": "page", "folder": RESOURCES_FOLDER })
        )
        .await,
        Err(ServiceError::Forbidden)
    ));
    state
        .dependencies
        .access_repository
        .set_relation(
            &SubjectId::user(viewer_id),
            "folder",
            WORKSPACE_FOLDER,
            "viewer",
        )
        .await
        .unwrap();
    assert!(matches!(
        create_document_service(
            &state,
            &viewer,
            json!({ "content_type": "page", "folder": WORKSPACE_FOLDER })
        )
        .await,
        Err(ServiceError::Forbidden)
    ));
}

#[tokio::test]
async fn folder_keys_must_be_uuid_paths() {
    let state = test_state();
    grant_admin_relations(&state).await;
    let admin_id = UserId::new();
    let admin = admin_principal(admin_id);

    for folder in [
        "workspace".to_string(),
        "workspace/projects".to_string(),
        format!("{WORKSPACE_FOLDER}/not-a-uuid"),
    ] {
        assert!(matches!(
            create_document_service(
                &state,
                &admin,
                json!({ "content_type": "page", "folder": folder })
            )
            .await,
            Err(ServiceError::BadRequest(_))
        ));
    }
    let document = create_document_service(
        &state,
        &admin,
        json!({ "content_type": "page", "folder": PROJECTS_FOLDER }),
    )
    .await
    .unwrap();
    assert!(matches!(
        update_document_properties_service(
            &state,
            &admin,
            document.id,
            json!({ "folder": "workspace" })
        )
        .await,
        Err(ServiceError::BadRequest(_))
    ));
    let backend = ServerWorkspaceBackend {
        state: &state,
        principal: &admin,
    };
    let member_id = UserId::new();
    for folder in [
        "workspace".to_string(),
        "workspace/projects".to_string(),
        format!("{WORKSPACE_FOLDER}/not-a-uuid"),
    ] {
        assert!(matches!(
            backend
                .set_relation(SetRelationInput {
                    subject_id: SubjectId::user(member_id),
                    object_type: "folder".to_string(),
                    object_id: ObjectId::folder(&folder),
                    relation: "viewer".to_string(),
                })
                .await,
            Err(WorkspaceError::Invalid { .. })
        ));
    }
    assert!(
        backend
            .set_relation(SetRelationInput {
                subject_id: SubjectId::user(member_id),
                object_type: "folder".to_string(),
                object_id: ObjectId::folder(PROJECTS_FOLDER),
                relation: "viewer".to_string(),
            })
            .await
            .is_ok()
    );
}
#[tokio::test]
async fn trashed_parent_never_grants_public_read_to_live_child() {
    let state = test_state();
    let parent = state
        .dependencies
        .document_repository
        .create_document(&json!({
            "content_type": "page",
            "folder": PUBLIC_FOLDER,
            "title": "Public parent"
        }))
        .await
        .unwrap();
    let child = state
        .dependencies
        .document_repository
        .create_document(&json!({
            "content_type": "checklist",
            "parent": parent.id.to_string(),
            "title": "Child"
        }))
        .await
        .unwrap();
    state
        .dependencies
        .access_repository
        .set_relation(&SubjectId::public(), "folder", PUBLIC_FOLDER, "viewer")
        .await
        .unwrap();
    let member_id = UserId::new();
    let member = member_principal(member_id);
    state
        .dependencies
        .access_repository
        .set_relation(&member.subject_id, "folder", PUBLIC_FOLDER, "viewer")
        .await
        .unwrap();
    let public = AccessPrincipal::public();

    assert_eq!(
        document_access(&state, &public, &child).await.unwrap(),
        AccessLevel::Read
    );
    state
        .dependencies
        .document_repository
        .delete_document(parent.id, UserId::new())
        .await
        .unwrap();
    let live_child = state
        .dependencies
        .document_repository
        .restore_document(child.id)
        .await
        .unwrap()
        .unwrap();
    assert!(live_child.deleted_at.is_none());

    assert_eq!(
        document_access(&state, &public, &live_child).await.unwrap(),
        AccessLevel::None
    );
    let public_backend = ServerWorkspaceBackend {
        state: &state,
        principal: &public,
    };
    assert!(
        public_backend
            .document(live_child.id)
            .await
            .unwrap()
            .is_none()
    );
    let listed = public_backend
        .documents(DocumentsQuery {
            filter: DocumentFilter(BTreeMap::from([(
                "content_type".to_string(),
                "checklist".to_string(),
            )])),
            limit: Some(50),
            before: None,
            trashed: false,
        })
        .await
        .unwrap();
    assert!(listed.items.is_empty());
    assert_eq!(
        document_access(&state, &member, &live_child).await.unwrap(),
        AccessLevel::Read
    );
}
#[tokio::test]
async fn filter_readable_documents_preserves_parent_inherited_documents() {
    let documents = Arc::new(InMemoryDocumentRepository::default());
    let state = test_state_with(documents);
    let member_id = UserId::new();
    let member = member_principal(member_id);
    state
        .dependencies
        .access_repository
        .set_relation(&member.subject_id, "folder", PROJECTS_FOLDER, "viewer")
        .await
        .unwrap();

    let readable_parent = state
        .dependencies
        .document_repository
        .create_document(&json!({
            "content_type": "page",
            "folder": PROJECTS_FOLDER
        }))
        .await
        .unwrap();
    let hidden_parent = state
        .dependencies
        .document_repository
        .create_document(&json!({
            "content_type": "page",
            "folder": PRIVATE_FOLDER
        }))
        .await
        .unwrap();
    let readable_child = state
        .dependencies
        .document_repository
        .create_document(&json!({
            "content_type": "checklist",
            "parent": readable_parent.id.to_string()
        }))
        .await
        .unwrap();
    let readable_grandchild = state
        .dependencies
        .document_repository
        .create_document(&json!({
            "content_type": "checklist",
            "parent": readable_child.id.to_string()
        }))
        .await
        .unwrap();
    let hidden_child = state
        .dependencies
        .document_repository
        .create_document(&json!({
            "content_type": "checklist",
            "parent": hidden_parent.id.to_string()
        }))
        .await
        .unwrap();

    let filtered = crate::controller::access::filter_readable_documents(
        &state,
        &member,
        vec![
            readable_child.clone(),
            readable_grandchild.clone(),
            hidden_child.clone(),
        ],
    )
    .await
    .unwrap();
    let ids: Vec<DocumentId> = filtered.into_iter().map(|doc| doc.id).collect();
    assert_eq!(ids, vec![readable_child.id, readable_grandchild.id]);

    let backend = ServerWorkspaceBackend {
        state: &state,
        principal: &member,
    };
    let page = backend
        .documents(DocumentsQuery {
            filter: DocumentFilter(BTreeMap::from([(
                "content_type".to_string(),
                "checklist".to_string(),
            )])),
            limit: Some(50),
            before: None,
            trashed: false,
        })
        .await
        .unwrap();
    let page_ids: std::collections::HashSet<DocumentId> =
        page.items.into_iter().map(|doc| doc.id).collect();
    assert_eq!(
        page_ids,
        std::collections::HashSet::from([readable_child.id, readable_grandchild.id])
    );
}
#[tokio::test]
async fn folder_property_validation_and_trashed_property_update_guard() {
    let state = test_state();
    grant_admin_relations(&state).await;
    let admin = admin_principal(UserId::new());
    let doc = create_document_service(
        &state,
        &admin,
        json!({ "content_type": "page", "folder": format!("/{PROJECTS_FOLDER}/") }),
    )
    .await
    .unwrap();
    assert_eq!(doc.properties["folder"], json!(PROJECTS_FOLDER));

    for bad_folder in [json!(123), json!(true), json!([]), json!({})] {
        assert!(matches!(
            create_document_service(
                &state,
                &admin,
                json!({ "content_type": "page", "folder": bad_folder })
            )
            .await,
            Err(ServiceError::BadRequest(_))
        ));
        assert!(matches!(
            update_document_properties_service(
                &state,
                &admin,
                doc.id,
                json!({ "folder": bad_folder })
            )
            .await,
            Err(ServiceError::BadRequest(_))
        ));
    }
    let mut deep_segments = vec![WORKSPACE_FOLDER.to_string()];
    for _ in 0..crate::auth::MAX_ANCESTORS {
        deep_segments.push(DocumentId::new().to_string());
    }
    let too_deep = deep_segments.join("/");
    assert!(matches!(
        create_document_service(
            &state,
            &admin,
            json!({ "content_type": "page", "folder": too_deep })
        )
        .await,
        Err(ServiceError::BadRequest(_))
    ));
    assert!(matches!(
        update_document_properties_service(&state, &admin, doc.id, json!({ "folder": too_deep }))
            .await,
        Err(ServiceError::BadRequest(_))
    ));
    state
        .dependencies
        .document_repository
        .delete_document(doc.id, UserId::new())
        .await
        .unwrap();
    assert!(
        state
            .dependencies
            .document_repository
            .update_document_properties(doc.id, &json!({ "title": "After trash" }))
            .await
            .unwrap()
            .is_none()
    );
}
#[tokio::test]
async fn cloned_documents_normalize_folder_keys_across_service_and_batch() {
    let state = test_state();
    grant_admin_relations(&state).await;
    let admin = admin_principal(UserId::new());
    let slashed = format!("/{PROJECTS_FOLDER}/");
    let source = create_document_service(
        &state,
        &admin,
        json!({ "content_type": "page", "folder": PRIVATE_FOLDER, "title": "Source" }),
    )
    .await
    .unwrap();
    let cloned = clone_document_with_id_service(
        &state,
        &admin,
        source.id,
        json!({ "folder": slashed }),
        None,
    )
    .await
    .unwrap();
    assert_eq!(cloned.properties["folder"], json!(PROJECTS_FOLDER));
    let legacy_source = state
        .dependencies
        .document_repository
        .create_document(&json!({
            "content_type": "page",
            "folder": slashed,
            "title": "Legacy"
        }))
        .await
        .unwrap();
    let inherited_clone = clone_document_with_id_service(
        &state,
        &admin,
        legacy_source.id,
        json!({ "title": "Inherited" }),
        None,
    )
    .await
    .unwrap();
    assert_eq!(inherited_clone.properties["folder"], json!(PROJECTS_FOLDER));
    let batch_override_id = DocumentId::new();
    let batch_inherited_id = DocumentId::new();
    let batch_created_id = DocumentId::new();
    let batch_chained_id = DocumentId::new();
    let batch_docs = apply_document_batch_service(
        &state,
        &admin,
        vec![
            batch_clone(batch_override_id, source.id, json!({ "folder": slashed })),
            batch_clone(
                batch_inherited_id,
                legacy_source.id,
                json!({ "title": "Batch inherited" }),
            ),
            crate::services::documents::DocumentBatchOperation {
                id: batch_created_id,
                source_id: None,
                properties: json!({
                    "content_type": "page",
                    "folder": slashed,
                    "title": "Batch created"
                }),
                update: None,
            },
            batch_clone(
                batch_chained_id,
                batch_created_id,
                json!({ "title": "Batch chained" }),
            ),
        ],
    )
    .await
    .unwrap();
    for doc in &batch_docs {
        assert_eq!(doc.properties["folder"], json!(PROJECTS_FOLDER));
    }

    let backend = ServerWorkspaceBackend {
        state: &state,
        principal: &admin,
    };
    let listed = backend
        .documents(DocumentsQuery {
            filter: DocumentFilter(BTreeMap::from([(
                "folder".to_string(),
                PROJECTS_FOLDER.to_string(),
            )])),
            limit: Some(50),
            before: None,
            trashed: false,
        })
        .await
        .unwrap();
    let listed_ids: std::collections::HashSet<DocumentId> =
        listed.items.into_iter().map(|doc| doc.id).collect();
    for expected in [
        cloned.id,
        inherited_clone.id,
        batch_override_id,
        batch_inherited_id,
        batch_created_id,
        batch_chained_id,
    ] {
        assert!(listed_ids.contains(&expected));
    }
}
#[tokio::test]
async fn restore_document_hides_trashed_public_documents_from_public_callers() {
    let state = test_state();
    grant_admin_relations(&state).await;
    let admin = admin_principal(UserId::new());
    let viewer = member_principal(UserId::new());
    let editor = member_principal(UserId::new());
    let public = AccessPrincipal::from_extension(None);

    state
        .dependencies
        .access_repository
        .set_relation(&SubjectId::public(), "folder", PROJECTS_FOLDER, "viewer")
        .await
        .unwrap();
    state
        .dependencies
        .access_repository
        .set_relation(&viewer.subject_id, "folder", PROJECTS_FOLDER, "viewer")
        .await
        .unwrap();
    state
        .dependencies
        .access_repository
        .set_relation(&editor.subject_id, "folder", PROJECTS_FOLDER, "editor")
        .await
        .unwrap();

    let page = create_document_service(
        &state,
        &admin,
        json!({ "content_type": "page", "folder": PROJECTS_FOLDER, "title": "Public" }),
    )
    .await
    .unwrap();
    assert!(matches!(
        restore_document_service(&state, &public, page.id).await,
        Err(ServiceError::Forbidden)
    ));

    delete_document_service(&state, &admin, page.id)
        .await
        .unwrap();
    assert!(matches!(
        restore_document_service(&state, &public, page.id).await,
        Err(ServiceError::NotFound)
    ));
    assert!(matches!(
        restore_document_service(&state, &public, DocumentId::new()).await,
        Err(ServiceError::NotFound)
    ));

    let response = execute_graphql(
        State(state.clone()),
        None,
        Json(GraphqlRequest {
            query: format!(
                r#"mutation {{ restoreDocument(id: "{}") {{ id }} }}"#,
                page.id
            ),
            variables: None,
            operation_name: None,
        }),
    )
    .await;
    let body = to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
    let payload: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(
        payload["errors"][0]["extensions"]["code"],
        json!("NOT_FOUND")
    );
    assert!(matches!(
        restore_document_service(&state, &viewer, page.id).await,
        Err(ServiceError::Forbidden)
    ));
    let restored = restore_document_service(&state, &editor, page.id)
        .await
        .unwrap();
    assert!(restored.deleted_at.is_none());
}
#[tokio::test]
async fn filter_readable_documents_prefetches_blob_referrers_and_respects_public_trash() {
    let documents = Arc::new(InMemoryDocumentRepository::default());
    let state = test_state_with(documents);
    let member = member_principal(UserId::new());
    let public = AccessPrincipal::from_extension(None);
    state
        .dependencies
        .access_repository
        .set_relation(&member.subject_id, "folder", PROJECTS_FOLDER, "viewer")
        .await
        .unwrap();
    state
        .dependencies
        .access_repository
        .set_relation(&SubjectId::public(), "folder", PROJECTS_FOLDER, "viewer")
        .await
        .unwrap();

    let parent_page = state
        .dependencies
        .document_repository
        .create_document(&json!({
            "content_type": "page",
            "folder": PROJECTS_FOLDER
        }))
        .await
        .unwrap();
    let child_page = state
        .dependencies
        .document_repository
        .create_document(&json!({
            "content_type": "page",
            "parent": parent_page.id.to_string()
        }))
        .await
        .unwrap();
    let hidden_page = state
        .dependencies
        .document_repository
        .create_document(&json!({
            "content_type": "page",
            "folder": PRIVATE_FOLDER
        }))
        .await
        .unwrap();

    let readable_blob = state
        .dependencies
        .document_repository
        .create_document(&json!({
            "content_type": "blob",
            "state": "stored",
            "referrers": [child_page.id.to_string()]
        }))
        .await
        .unwrap();
    let hidden_blob = state
        .dependencies
        .document_repository
        .create_document(&json!({
            "content_type": "blob",
            "state": "stored",
            "referrers": [hidden_page.id.to_string()]
        }))
        .await
        .unwrap();
    let member_filtered = crate::controller::access::filter_readable_documents(
        &state,
        &member,
        vec![readable_blob.clone(), hidden_blob.clone()],
    )
    .await
    .unwrap();
    assert_eq!(
        member_filtered.iter().map(|doc| doc.id).collect::<Vec<_>>(),
        vec![readable_blob.id]
    );

    let backend = ServerWorkspaceBackend {
        state: &state,
        principal: &member,
    };
    let blob_page = backend
        .documents(DocumentsQuery {
            filter: DocumentFilter(BTreeMap::from([(
                "content_type".to_string(),
                "blob".to_string(),
            )])),
            limit: Some(50),
            before: None,
            trashed: false,
        })
        .await
        .unwrap();
    assert_eq!(
        blob_page.items.iter().map(|doc| doc.id).collect::<Vec<_>>(),
        vec![readable_blob.id]
    );
    let public_live = crate::controller::access::filter_readable_documents(
        &state,
        &public,
        vec![readable_blob.clone(), hidden_blob.clone()],
    )
    .await
    .unwrap();
    assert_eq!(
        public_live.iter().map(|doc| doc.id).collect::<Vec<_>>(),
        vec![readable_blob.id]
    );
    state
        .dependencies
        .document_repository
        .delete_document(parent_page.id, UserId::new())
        .await
        .unwrap();
    let public_trashed = crate::controller::access::filter_readable_documents(
        &state,
        &public,
        vec![readable_blob.clone(), hidden_blob.clone()],
    )
    .await
    .unwrap();
    assert!(public_trashed.is_empty());

    let member_trashed = crate::controller::access::filter_readable_documents(
        &state,
        &member,
        vec![readable_blob.clone(), hidden_blob.clone()],
    )
    .await
    .unwrap();
    assert_eq!(
        member_trashed.iter().map(|doc| doc.id).collect::<Vec<_>>(),
        vec![readable_blob.id]
    );
}

#[tokio::test]
async fn graphql_snapshot_histories_can_be_listed_inspected_restored_and_purged() {
    let state = test_state();
    grant_admin_relations(&state).await;
    let admin_id = UserId::new();
    let admin = Some(Extension(AuthenticatedUser {
        user_id: admin_id,
        username: "hist_admin".to_string(),
        groups: vec!["admin".to_string()],
    }));
    let viewer_id = UserId::new();
    let viewer = Some(Extension(AuthenticatedUser {
        user_id: viewer_id,
        username: "hist_viewer".to_string(),
        groups: vec!["member".to_string()],
    }));

    let page = create_document_service(
        &state,
        &admin_principal(admin_id),
        json!({ "content_type": "page", "title": "Version 1" }),
    )
    .await
    .unwrap();
    state
        .dependencies
        .access_repository
        .set_relation(
            &SubjectId::user(viewer_id),
            "document",
            &page.id.to_string(),
            "viewer",
        )
        .await
        .unwrap();

    let loaded = state
        .dependencies
        .document_repository
        .load_document(page.id)
        .await
        .unwrap()
        .unwrap();
    let mut crdt = crate::crdt::CrdtDocument::restore(loaded.state(), &[]).unwrap();
    crdt.declare_page(&page.id.to_string()).unwrap();
    crdt.enable_update_recording();
    crdt.set_property("title", &json!("Version 1")).unwrap();
    let note_id = crdt
        .create_property(&page.id.to_string(), "note", &json!("initial"), 1000)
        .unwrap();
    let v1_update = crdt.take_recorded_update().unwrap();
    state
        .dependencies
        .document_repository
        .append_update(page.id, admin_id, &v1_update)
        .await
        .unwrap();
    let archived_v1 = state
        .dependencies
        .document_repository
        .archive_document_snapshot(page.id, Some(admin_id))
        .await
        .unwrap()
        .unwrap();

    crdt.set_property("title", &json!("Version 2")).unwrap();
    crdt.set_property_value(&note_id, &json!("edited")).unwrap();
    let v2_update = crdt.take_recorded_update().unwrap();
    state
        .dependencies
        .document_repository
        .append_update(page.id, admin_id, &v2_update)
        .await
        .unwrap();

    let list_response = execute_graphql(
        State(state.clone()),
        viewer.clone(),
        Json(GraphqlRequest {
            query: format!(
                "query {{ documentSnapshotHistories(id: \"{}\", limit: 10) {{ items {{ id eventId actorId sizeBytes }} nextCursor }} }}",
                page.id
            ),
            variables: None,
            operation_name: None,
        }),
    )
    .await;
    assert_eq!(list_response.status(), StatusCode::OK);
    let list_body: Value = serde_json::from_slice(
        &to_bytes(list_response.into_body(), usize::MAX)
            .await
            .unwrap(),
    )
    .unwrap();
    let items = list_body["data"]["documentSnapshotHistories"]["items"]
        .as_array()
        .unwrap();
    assert_eq!(items.len(), 1);
    assert_eq!(items[0]["id"], json!(archived_v1.id.to_string()));
    assert!(items[0]["sizeBytes"].as_i64().unwrap() > 0);

    let detail_response = execute_graphql(
        State(state.clone()),
        viewer.clone(),
        Json(GraphqlRequest {
            query: format!(
                "query {{ documentSnapshotHistory(id: \"{}\", historyId: \"{}\") {{ id snapshotBase64 }} }}",
                page.id, archived_v1.id
            ),
            variables: None,
            operation_name: None,
        }),
    )
    .await;
    let detail_body: Value = serde_json::from_slice(
        &to_bytes(detail_response.into_body(), usize::MAX)
            .await
            .unwrap(),
    )
    .unwrap();
    assert!(
        !detail_body["data"]["documentSnapshotHistory"]["snapshotBase64"]
            .as_str()
            .unwrap()
            .is_empty()
    );

    let viewer_restore = execute_graphql(
        State(state.clone()),
        viewer,
        Json(GraphqlRequest {
            query: format!(
                "mutation {{ restoreDocumentSnapshotHistory(id: \"{}\", historyId: \"{}\") {{ id }} }}",
                page.id, archived_v1.id
            ),
            variables: None,
            operation_name: None,
        }),
    )
    .await;
    let viewer_restore_body: Value = serde_json::from_slice(
        &to_bytes(viewer_restore.into_body(), usize::MAX)
            .await
            .unwrap(),
    )
    .unwrap();
    assert!(viewer_restore_body["errors"].is_array());

    let restore_response = execute_graphql(
        State(state.clone()),
        admin.clone(),
        Json(GraphqlRequest {
            query: format!(
                "mutation {{ restoreDocumentSnapshotHistory(id: \"{}\", historyId: \"{}\") {{ id eventId }} }}",
                page.id, archived_v1.id
            ),
            variables: None,
            operation_name: None,
        }),
    )
    .await;
    let restore_body: Value = serde_json::from_slice(
        &to_bytes(restore_response.into_body(), usize::MAX)
            .await
            .unwrap(),
    )
    .unwrap();
    let pre_restore_id = restore_body["data"]["restoreDocumentSnapshotHistory"]["id"]
        .as_str()
        .unwrap()
        .to_string();
    assert_ne!(pre_restore_id, archived_v1.id.to_string());

    let after_restore = state
        .dependencies
        .document_repository
        .load_document(page.id)
        .await
        .unwrap()
        .unwrap();
    let restored_props = after_restore.document().get_properties().unwrap();
    assert_eq!(restored_props.get("title"), Some(&json!("Version 1")));
    assert_eq!(restored_props.get("note"), Some(&json!("initial")));

    let purged = state
        .dependencies
        .document_repository
        .purge_snapshot_histories_before(chrono::Utc::now() + chrono::Duration::seconds(1), 1)
        .await
        .unwrap();
    assert_eq!(purged, 1);
    let remaining = state
        .dependencies
        .document_repository
        .list_snapshot_histories(page.id, None, 10)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(remaining.len(), 1);
    assert_eq!(remaining[0].id.to_string(), pre_restore_id);
}

#[tokio::test]
async fn user_profile_document_lifecycle_and_strict_self_write_access() {
    let state = test_state();
    grant_admin_relations(&state).await;
    let owner_id = UserId::new();
    let other_id = UserId::new();
    let admin_id = UserId::new();
    let owner_ext = Some(Extension(AuthenticatedUser {
        user_id: owner_id,
        username: "profile_owner".to_string(),
        groups: vec!["member".to_string()],
    }));
    let other_ext = Some(Extension(AuthenticatedUser {
        user_id: other_id,
        username: "profile_viewer".to_string(),
        groups: vec!["member".to_string()],
    }));
    let admin_ext = Some(Extension(AuthenticatedUser {
        user_id: admin_id,
        username: "profile_admin".to_string(),
        groups: vec!["admin".to_string(), "member".to_string()],
    }));
    let owner_principal =
        AccessPrincipal::authenticated(SubjectId::user(owner_id), vec!["member".to_string()]);
    let other_principal =
        AccessPrincipal::authenticated(SubjectId::user(other_id), vec!["member".to_string()]);
    let admin_principal = AccessPrincipal::authenticated(
        SubjectId::user(admin_id),
        vec!["admin".to_string(), "member".to_string()],
    );
    let public_principal = AccessPrincipal::public();

    let run_gql = |user: Option<Extension<AuthenticatedUser>>, query: String| {
        let state = state.clone();
        async move {
            let response = execute_graphql(
                State(state),
                user,
                Json(GraphqlRequest {
                    query,
                    variables: None,
                    operation_name: None,
                }),
            )
            .await;
            serde_json::from_slice::<Value>(
                &to_bytes(response.into_body(), usize::MAX).await.unwrap(),
            )
            .unwrap()
        }
    };

    let before = run_gql(
        other_ext.clone(),
        format!("query {{ userProfileDocument(userId: \"{owner_id}\") {{ id }} }}"),
    )
    .await;
    assert_eq!(before["data"]["userProfileDocument"], Value::Null);

    let public_attempt = run_gql(
        None,
        format!("query {{ userProfileDocument(userId: \"{owner_id}\") {{ id }} }}"),
    )
    .await;
    assert!(public_attempt["errors"].is_array());

    let created = run_gql(
        owner_ext.clone(),
        "mutation { ensureUserProfileDocument { id properties } }".to_string(),
    )
    .await;
    let doc_id_str = created["data"]["ensureUserProfileDocument"]["id"]
        .as_str()
        .unwrap()
        .to_string();
    let doc_id = DocumentId::parse(&doc_id_str).unwrap();
    let props: Value = serde_json::from_str(
        created["data"]["ensureUserProfileDocument"]["properties"]
            .as_str()
            .unwrap(),
    )
    .unwrap();
    assert_eq!(props["content_type"], json!("user-profile"));
    assert_eq!(props["owner_user_id"], json!(owner_id.to_string()));

    let ensured_again = run_gql(
        owner_ext.clone(),
        "mutation { ensureUserProfileDocument { id } }".to_string(),
    )
    .await;
    assert_eq!(
        ensured_again["data"]["ensureUserProfileDocument"]["id"],
        json!(doc_id_str)
    );

    let queried = run_gql(
        other_ext.clone(),
        format!("query {{ userProfileDocument(userId: \"{owner_id}\") {{ id }} }}"),
    )
    .await;
    assert_eq!(
        queried["data"]["userProfileDocument"]["id"],
        json!(doc_id_str)
    );

    let loaded = state
        .dependencies
        .document_repository
        .load_document(doc_id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        loaded
            .document()
            .snapshot()
            .unwrap()
            .shape
            .map(|shape| shape.name),
        Some("page".to_string())
    );

    let summary = state
        .dependencies
        .document_repository
        .get_document_summary(doc_id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        document_access(&state, &owner_principal, &summary)
            .await
            .unwrap(),
        AccessLevel::Write
    );
    assert_eq!(
        document_access(&state, &other_principal, &summary)
            .await
            .unwrap(),
        AccessLevel::Read
    );
    assert_eq!(
        document_access(&state, &admin_principal, &summary)
            .await
            .unwrap(),
        AccessLevel::Read
    );
    assert_eq!(
        document_access(&state, &public_principal, &summary)
            .await
            .unwrap(),
        AccessLevel::None
    );

    let manual_create = create_document_service(
        &state,
        &admin_principal,
        json!({ "content_type": "user-profile", "owner_user_id": other_id.to_string() }),
    )
    .await;
    assert!(matches!(manual_create, Err(ServiceError::Forbidden)));

    let delete_attempt = delete_document_service(&state, &owner_principal, doc_id).await;
    assert!(matches!(delete_attempt, Err(ServiceError::Forbidden)));

    let owner_edit = update_document_properties_service(
        &state,
        &owner_principal,
        doc_id,
        json!({ "bio": "Builds distributed planners" }),
    )
    .await
    .unwrap();
    assert_eq!(owner_edit.properties["content_type"], json!("user-profile"));
    assert_eq!(
        owner_edit.properties["owner_user_id"],
        json!(owner_id.to_string())
    );
    assert_eq!(
        owner_edit.properties["bio"],
        json!("Builds distributed planners")
    );

    let admin_edit = update_document_properties_service(
        &state,
        &admin_principal,
        doc_id,
        json!({ "bio": "Admin overwrite" }),
    )
    .await;
    assert!(matches!(admin_edit, Err(ServiceError::Forbidden)));

    let after_edit = run_gql(
        other_ext.clone(),
        format!("query {{ userProfileDocument(userId: \"{owner_id}\") {{ id }} }}"),
    )
    .await;
    assert_eq!(
        after_edit["data"]["userProfileDocument"]["id"],
        json!(doc_id_str)
    );

    let structural_update = update_document_properties_service(
        &state,
        &owner_principal,
        doc_id,
        json!({ "owner_user_id": other_id.to_string() }),
    )
    .await;
    assert!(matches!(structural_update, Err(ServiceError::Forbidden)));

    let owner_backend = ServerWorkspaceBackend {
        state: &state,
        principal: &owner_principal,
    };
    let share_attempt = owner_backend
        .set_relation(SetRelationInput {
            subject_id: SubjectId::user(other_id),
            object_type: "document".to_string(),
            object_id: ObjectId::document(doc_id),
            relation: "editor".to_string(),
        })
        .await;
    assert!(matches!(share_attempt, Err(WorkspaceError::Unauthorized)));

    let admin_delete = run_gql(
        admin_ext,
        format!("mutation {{ deleteDocument(id: \"{doc_id}\") }}"),
    )
    .await;
    assert!(admin_delete["errors"].is_array());

    let activity = owner_backend
        .user_activity(planrs_api::UserPageQuery {
            user_id: owner_id,
            before: None,
            limit: Some(20),
        })
        .await
        .unwrap();
    assert!(activity.items.is_empty());

    let created_docs = owner_backend
        .user_documents(planrs_api::UserPageQuery {
            user_id: owner_id,
            before: None,
            limit: Some(20),
        })
        .await
        .unwrap();
    assert!(created_docs.items.is_empty());
}

#[tokio::test]
async fn document_width_structural_property_defaults_validates_and_persists_across_crdt_updates() {
    let state = test_state();
    let admin_id = UserId::new();
    let admin = admin_principal(admin_id);
    grant_admin_relations(&state).await;

    let created = create_document_service(
        &state,
        &admin,
        json!({ "content_type": "page", "folder": PROJECTS_FOLDER, "title": "Width test" }),
    )
    .await
    .unwrap();
    assert_eq!(created.properties["width"], json!("thin"));

    let wide_created = create_document_service(
        &state,
        &admin,
        json!({ "content_type": "page", "folder": PROJECTS_FOLDER, "width": "wide" }),
    )
    .await
    .unwrap();
    assert_eq!(wide_created.properties["width"], json!("wide"));

    let invalid_create = create_document_service(
        &state,
        &admin,
        json!({ "content_type": "page", "folder": PROJECTS_FOLDER, "width": "huge" }),
    )
    .await;
    assert!(matches!(invalid_create, Err(ServiceError::BadRequest(_))));

    let updated =
        update_document_properties_service(&state, &admin, created.id, json!({ "width": "full" }))
            .await
            .unwrap();
    assert_eq!(updated.properties["width"], json!("full"));

    let invalid_update = update_document_properties_service(
        &state,
        &admin,
        created.id,
        json!({ "width": "narrow" }),
    )
    .await;
    assert!(matches!(invalid_update, Err(ServiceError::BadRequest(_))));

    let null_update = update_document_properties_service(
        &state,
        &admin,
        created.id,
        json!({ "width": Value::Null }),
    )
    .await;
    assert!(matches!(null_update, Err(ServiceError::BadRequest(_))));

    let cloned = clone_document_service(&state, &admin, updated.id, json!({}))
        .await
        .unwrap();
    assert_eq!(cloned.properties["width"], json!("full"));

    let mut crdt = crate::crdt::CrdtDocument::new();
    crdt.set_property("title", &json!("Renamed")).unwrap();
    let title_update = crdt.encode_state();
    state
        .dependencies
        .document_repository
        .append_update(updated.id, admin_id, &title_update)
        .await
        .unwrap();
    let after_crdt = state
        .dependencies
        .document_repository
        .get_document_summary(updated.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(after_crdt.properties["width"], json!("full"));
    assert_eq!(after_crdt.properties["title"], json!("Renamed"));

    let crdt_width = crdt.set_property("width", &json!("thin"));
    assert!(matches!(
        crdt_width,
        Err(crate::crdt::CrdtError::StructuralProperty(ref key)) if key == "width"
    ));

    let index_doc =
        create_document_service(&state, &admin, json!({ "content_type": "workspace-index" }))
            .await
            .unwrap();
    assert!(index_doc.properties.get("width").is_none());
}

#[tokio::test]
async fn graphql_document_snapshots_create_list_view_restore_and_fast_forward() {
    let state = test_state();
    grant_admin_relations(&state).await;
    let admin_id = UserId::new();
    let admin = Some(Extension(AuthenticatedUser {
        user_id: admin_id,
        username: "snap_admin".to_string(),
        groups: vec!["admin".to_string()],
    }));
    let viewer_id = UserId::new();
    let viewer = Some(Extension(AuthenticatedUser {
        user_id: viewer_id,
        username: "snap_viewer".to_string(),
        groups: vec!["member".to_string()],
    }));
    let outsider_id = UserId::new();
    let outsider = Some(Extension(AuthenticatedUser {
        user_id: outsider_id,
        username: "snap_outsider".to_string(),
        groups: vec!["member".to_string()],
    }));

    let page = create_document_service(
        &state,
        &admin_principal(admin_id),
        json!({ "content_type": "page", "title": "V1" }),
    )
    .await
    .unwrap();
    state
        .dependencies
        .access_repository
        .set_relation(
            &SubjectId::user(viewer_id),
            "document",
            &page.id.to_string(),
            "viewer",
        )
        .await
        .unwrap();

    let loaded = state
        .dependencies
        .document_repository
        .load_document(page.id)
        .await
        .unwrap()
        .unwrap();
    let mut crdt = crate::crdt::CrdtDocument::restore(loaded.state(), &[]).unwrap();
    crdt.declare_page(&page.id.to_string()).unwrap();
    crdt.enable_update_recording();
    crdt.set_property("title", &json!("V1")).unwrap();
    let u1 = crdt.take_recorded_update().unwrap();
    state
        .dependencies
        .document_repository
        .append_update(page.id, admin_id, &u1)
        .await
        .unwrap();

    let viewer_take = execute_graphql(
        State(state.clone()),
        viewer.clone(),
        Json(GraphqlRequest {
            query: format!(
                "mutation {{ createDocumentSnapshot(id: \"{}\") {{ id counter }} }}",
                page.id
            ),
            variables: None,
            operation_name: None,
        }),
    )
    .await;
    let viewer_take_body: Value =
        serde_json::from_slice(&to_bytes(viewer_take.into_body(), usize::MAX).await.unwrap())
            .unwrap();
    assert!(
        viewer_take_body["errors"]
            .as_array()
            .is_some_and(|e| !e.is_empty())
    );

    let take1 = execute_graphql(
        State(state.clone()),
        admin.clone(),
        Json(GraphqlRequest {
            query: format!(
                "mutation {{ createDocumentSnapshot(id: \"{}\") {{ id counter sizeBytes createdAt actor {{ id username }} }} }}",
                page.id
            ),
            variables: None,
            operation_name: None,
        }),
    )
    .await;
    let take1_body: Value =
        serde_json::from_slice(&to_bytes(take1.into_body(), usize::MAX).await.unwrap()).unwrap();
    let snap1 = &take1_body["data"]["createDocumentSnapshot"];
    assert_eq!(snap1["counter"], json!(1));
    assert!(snap1["sizeBytes"].as_i64().unwrap() > 0);
    let snap1_id = snap1["id"].as_str().unwrap().to_string();

    crdt.set_property("title", &json!("V2")).unwrap();
    let u2 = crdt.take_recorded_update().unwrap();
    state
        .dependencies
        .document_repository
        .append_update(page.id, admin_id, &u2)
        .await
        .unwrap();

    let take2 = execute_graphql(
        State(state.clone()),
        admin.clone(),
        Json(GraphqlRequest {
            query: format!(
                "mutation {{ createDocumentSnapshot(id: \"{}\") {{ id counter sizeBytes createdAt }} }}",
                page.id
            ),
            variables: None,
            operation_name: None,
        }),
    )
    .await;
    let take2_body: Value =
        serde_json::from_slice(&to_bytes(take2.into_body(), usize::MAX).await.unwrap()).unwrap();
    let snap2 = &take2_body["data"]["createDocumentSnapshot"];
    assert_eq!(snap2["counter"], json!(2));
    let snap2_id = snap2["id"].as_str().unwrap().to_string();

    let viewer_list = execute_graphql(
        State(state.clone()),
        viewer.clone(),
        Json(GraphqlRequest {
            query: format!(
                "query {{ documentSnapshots(id: \"{}\", limit: 10) {{ items {{ id counter sizeBytes createdAt actor {{ id username }} }} nextCursor }} }}",
                page.id
            ),
            variables: None,
            operation_name: None,
        }),
    )
    .await;
    let viewer_list_body: Value =
        serde_json::from_slice(&to_bytes(viewer_list.into_body(), usize::MAX).await.unwrap())
            .unwrap();
    let listed = viewer_list_body["data"]["documentSnapshots"]["items"]
        .as_array()
        .unwrap();
    assert_eq!(listed.len(), 2);
    assert_eq!(listed[0]["counter"], json!(2));
    assert_eq!(listed[1]["counter"], json!(1));

    let viewer_read = execute_graphql(
        State(state.clone()),
        viewer.clone(),
        Json(GraphqlRequest {
            query: format!(
                "query {{ documentSnapshot(id: \"{}\", snapshotId: \"{}\") {{ id counter snapshotBase64 }} }}",
                page.id, snap1_id
            ),
            variables: None,
            operation_name: None,
        }),
    )
    .await;
    let viewer_read_body: Value =
        serde_json::from_slice(&to_bytes(viewer_read.into_body(), usize::MAX).await.unwrap())
            .unwrap();
    assert!(
        !viewer_read_body["data"]["documentSnapshot"]["snapshotBase64"]
            .as_str()
            .unwrap()
            .is_empty()
    );

    let outsider_list = execute_graphql(
        State(state.clone()),
        outsider,
        Json(GraphqlRequest {
            query: format!(
                "query {{ documentSnapshots(id: \"{}\", limit: 10) {{ items {{ id }} }} }}",
                page.id
            ),
            variables: None,
            operation_name: None,
        }),
    )
    .await;
    let outsider_body: Value = serde_json::from_slice(
        &to_bytes(outsider_list.into_body(), usize::MAX)
            .await
            .unwrap(),
    )
    .unwrap();
    assert!(
        outsider_body["errors"]
            .as_array()
            .is_some_and(|e| !e.is_empty())
    );

    let viewer_restore = execute_graphql(
        State(state.clone()),
        viewer,
        Json(GraphqlRequest {
            query: format!(
                "mutation {{ restoreDocumentSnapshot(id: \"{}\", snapshotId: \"{}\") {{ id counter }} }}",
                page.id, snap1_id
            ),
            variables: None,
            operation_name: None,
        }),
    )
    .await;
    let viewer_restore_body: Value = serde_json::from_slice(
        &to_bytes(viewer_restore.into_body(), usize::MAX)
            .await
            .unwrap(),
    )
    .unwrap();
    assert!(
        viewer_restore_body["errors"]
            .as_array()
            .is_some_and(|e| !e.is_empty())
    );

    let restore1 = execute_graphql(
        State(state.clone()),
        admin.clone(),
        Json(GraphqlRequest {
            query: format!(
                "mutation {{ restoreDocumentSnapshot(id: \"{}\", snapshotId: \"{}\") {{ id counter }} }}",
                page.id, snap1_id
            ),
            variables: None,
            operation_name: None,
        }),
    )
    .await;
    let restore1_body: Value =
        serde_json::from_slice(&to_bytes(restore1.into_body(), usize::MAX).await.unwrap()).unwrap();
    assert_eq!(
        restore1_body["data"]["restoreDocumentSnapshot"]["counter"],
        json!(1)
    );

    let after_restore1 = state
        .dependencies
        .document_repository
        .load_document(page.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(after_restore1.snapshot_epoch, 1);
    assert_eq!(
        crate::crdt::CrdtDocument::rebuild(after_restore1.state())
            .snapshot()
            .unwrap()
            .properties
            .get("title"),
        Some(&json!("V1"))
    );

    let after_restore_list = execute_graphql(
        State(state.clone()),
        admin.clone(),
        Json(GraphqlRequest {
            query: format!(
                "query {{ documentSnapshots(id: \"{}\", limit: 10) {{ items {{ counter }} }} }}",
                page.id
            ),
            variables: None,
            operation_name: None,
        }),
    )
    .await;
    let after_restore_list_body: Value = serde_json::from_slice(
        &to_bytes(after_restore_list.into_body(), usize::MAX)
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(
        after_restore_list_body["data"]["documentSnapshots"]["items"],
        json!([{ "counter": 2 }, { "counter": 1 }])
    );

    let fast_forward = execute_graphql(
        State(state.clone()),
        admin.clone(),
        Json(GraphqlRequest {
            query: format!(
                "mutation {{ restoreDocumentSnapshot(id: \"{}\", snapshotId: \"{}\") {{ id counter }} }}",
                page.id, snap2_id
            ),
            variables: None,
            operation_name: None,
        }),
    )
    .await;
    let ff_body: Value = serde_json::from_slice(
        &to_bytes(fast_forward.into_body(), usize::MAX)
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(
        ff_body["data"]["restoreDocumentSnapshot"]["counter"],
        json!(2)
    );
    let after_ff = state
        .dependencies
        .document_repository
        .load_document(page.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(after_ff.snapshot_epoch, 2);
    assert_eq!(
        crate::crdt::CrdtDocument::rebuild(after_ff.state())
            .snapshot()
            .unwrap()
            .properties
            .get("title"),
        Some(&json!("V2"))
    );
}

#[tokio::test]
async fn graphql_clone_document_preserves_override_props_in_crdt_and_after_subsequent_edit() {
    let state = test_state();
    grant_admin_relations(&state).await;
    let author_id = UserId::new();
    let cloner_id = UserId::new();
    for (id, username) in [(author_id, "author"), (cloner_id, "cloner")] {
        state
            .dependencies
            .user_repository
            .create_user(&User {
                id,
                username: username.to_string(),
                password_hash: "hash".to_string(),
                groups: vec!["member".to_string()],
                profile: crate::ports::repository::UserProfile::default(),
            })
            .await
            .unwrap();
        state
            .dependencies
            .access_repository
            .set_relation(&SubjectId::user(id), "folder", PROJECTS_FOLDER, "editor")
            .await
            .unwrap();
    }
    let author = member_principal(author_id);
    let source = create_document_service(
        &state,
        &author,
        json!({ "content_type": "page", "folder": PROJECTS_FOLDER, "title": "Original Title" }),
    )
    .await
    .unwrap();
    let mut seed = crate::crdt::CrdtDocument::new();
    seed.declare_page(&source.id.to_string()).unwrap();
    seed.set_property("title", &json!("Original Title"))
        .unwrap();
    seed.create_property(
        &source.id.to_string(),
        "Status",
        &json!({ "type": "string", "value": "draft" }),
        1,
    )
    .unwrap();
    state
        .dependencies
        .document_repository
        .append_update(source.id, author_id, &seed.encode_state())
        .await
        .unwrap()
        .unwrap();

    let cloner_auth = Some(Extension(AuthenticatedUser {
        user_id: cloner_id,
        username: "cloner".to_string(),
        groups: vec!["member".to_string()],
    }));
    let clone_resp = execute_graphql(
        State(state.clone()),
        cloner_auth,
        Json(GraphqlRequest {
            query: format!(
                "mutation {{ cloneDocument(sourceId: \"{}\", propertiesJson: \"{{\\\"title\\\":\\\"QA5 Auto Lab\\\",\\\"folder\\\":\\\"{}\\\",\\\"Status\\\":{{\\\"type\\\":\\\"string\\\",\\\"value\\\":\\\"active\\\"}}}}\") {{ id title properties }} }}",
                source.id, PROJECTS_FOLDER
            ),
            variables: None,
            operation_name: None,
        }),
    )
    .await;
    let clone_body: Value =
        serde_json::from_slice(&to_bytes(clone_resp.into_body(), usize::MAX).await.unwrap())
            .unwrap();
    assert!(
        clone_body["errors"].as_array().is_none_or(Vec::is_empty),
        "{clone_body}"
    );
    let copy_id =
        DocumentId::parse(clone_body["data"]["cloneDocument"]["id"].as_str().unwrap()).unwrap();
    assert_eq!(
        clone_body["data"]["cloneDocument"]["title"],
        json!("QA5 Auto Lab")
    );

    let loaded = state
        .dependencies
        .document_repository
        .load_document(copy_id)
        .await
        .unwrap()
        .unwrap();
    let crdt_props = loaded.document().get_properties().unwrap();
    assert_eq!(crdt_props.get("title"), Some(&json!("QA5 Auto Lab")));
    assert_eq!(
        crdt_props.get("Status"),
        Some(&json!({ "type": "string", "value": "active" }))
    );

    let mut crdt = crate::crdt::CrdtDocument::restore(loaded.state(), &[]).unwrap();
    let copy_id_str = copy_id.to_string();
    crdt.declare_page(&copy_id_str).unwrap();
    let sv = crdt.state_vector();
    crdt.create_property(
        &copy_id_str,
        "Notes",
        &json!({ "type": "string", "value": "first edit" }),
        2,
    )
    .unwrap();
    state
        .dependencies
        .document_repository
        .append_update(copy_id, cloner_id, &crdt.encode_state_since(&sv))
        .await
        .unwrap()
        .unwrap();
    let after_edit = state
        .dependencies
        .document_repository
        .get_document_summary(copy_id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        after_edit.properties.get("title"),
        Some(&json!("QA5 Auto Lab"))
    );
    let activity = state
        .dependencies
        .document_repository
        .get_document_activity(copy_id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(activity.author_id, Some(author_id));
}

#[tokio::test]
async fn graphql_restore_document_snapshot_preserves_title_and_author_without_page_content_type() {
    let state = test_state();
    grant_admin_relations(&state).await;
    let admin_id = UserId::new();
    let editor_id = UserId::new();
    for (id, username, group) in [
        (admin_id, "admin", "admin"),
        (editor_id, "qa_editor", "member"),
    ] {
        state
            .dependencies
            .user_repository
            .create_user(&User {
                id,
                username: username.to_string(),
                password_hash: "hash".to_string(),
                groups: vec![group.to_string()],
                profile: crate::ports::repository::UserProfile::default(),
            })
            .await
            .unwrap();
    }
    let admin = Some(Extension(AuthenticatedUser {
        user_id: admin_id,
        username: "admin".to_string(),
        groups: vec!["admin".to_string()],
    }));
    let editor = Some(Extension(AuthenticatedUser {
        user_id: editor_id,
        username: "qa_editor".to_string(),
        groups: vec!["member".to_string()],
    }));

    let created_resp = execute_graphql(
        State(state.clone()),
        admin.clone(),
        Json(GraphqlRequest {
            query: format!(
                "mutation {{ createDocument(propertiesJson: \"{{\\\"title\\\":\\\"QA5 Untyped Doc\\\",\\\"folder\\\":\\\"{PROJECTS_FOLDER}\\\"}}\") {{ id title }} }}"
            ),
            variables: None,
            operation_name: None,
        }),
    )
    .await;
    let created_body: Value = serde_json::from_slice(
        &to_bytes(created_resp.into_body(), usize::MAX)
            .await
            .unwrap(),
    )
    .unwrap();
    let doc_id = created_body["data"]["createDocument"]["id"]
        .as_str()
        .unwrap()
        .to_string();
    assert_eq!(
        created_body["data"]["createDocument"]["title"],
        json!("QA5 Untyped Doc")
    );

    state
        .dependencies
        .access_repository
        .set_relation(&SubjectId::user(editor_id), "document", &doc_id, "editor")
        .await
        .unwrap();

    let snap_resp = execute_graphql(
        State(state.clone()),
        admin.clone(),
        Json(GraphqlRequest {
            query: format!(
                "mutation {{ createDocumentSnapshot(id: \"{doc_id}\") {{ id counter }} }}"
            ),
            variables: None,
            operation_name: None,
        }),
    )
    .await;
    let snap_body: Value =
        serde_json::from_slice(&to_bytes(snap_resp.into_body(), usize::MAX).await.unwrap())
            .unwrap();
    let snap_id = snap_body["data"]["createDocumentSnapshot"]["id"]
        .as_str()
        .unwrap()
        .to_string();

    let restore_resp = execute_graphql(
        State(state.clone()),
        editor,
        Json(GraphqlRequest {
            query: format!(
                "mutation {{ restoreDocumentSnapshot(id: \"{doc_id}\", snapshotId: \"{snap_id}\") {{ id counter }} }}"
            ),
            variables: None,
            operation_name: None,
        }),
    )
    .await;
    let restore_body: Value = serde_json::from_slice(
        &to_bytes(restore_resp.into_body(), usize::MAX)
            .await
            .unwrap(),
    )
    .unwrap();
    assert!(
        restore_body["errors"].as_array().is_none_or(Vec::is_empty),
        "{restore_body}"
    );

    let check_resp = execute_graphql(
        State(state.clone()),
        admin,
        Json(GraphqlRequest {
            query: format!(
                "query {{ document(id: \"{doc_id}\") {{ id title }} documentActivity(id: \"{doc_id}\") {{ author {{ id username }} lastEditor {{ id username }} }} }}"
            ),
            variables: None,
            operation_name: None,
        }),
    )
    .await;
    let check_body: Value =
        serde_json::from_slice(&to_bytes(check_resp.into_body(), usize::MAX).await.unwrap())
            .unwrap();
    assert_eq!(
        check_body["data"]["document"]["title"],
        json!("QA5 Untyped Doc")
    );
    assert_eq!(
        check_body["data"]["documentActivity"]["author"]["username"],
        json!("admin")
    );
    assert_eq!(
        check_body["data"]["documentActivity"]["lastEditor"]["username"],
        json!("qa_editor")
    );
}

#[tokio::test]
async fn graphql_document_properties_reject_nul_bytes_and_overlong_titles() {
    let state = test_state();
    grant_admin_relations(&state).await;
    let admin = Some(Extension(AuthenticatedUser {
        user_id: UserId::new(),
        username: "admin".to_string(),
        groups: vec!["admin".to_string()],
    }));

    for bad_props in [
        json!({ "content_type": "page", "folder": PROJECTS_FOLDER, "title": "Bad\0Title" }),
        json!({
            "content_type": "page",
            "folder": PROJECTS_FOLDER,
            "title": "Ok",
            "nested": { "items": ["ok", "inner\0nul"] }
        }),
        json!({
            "content_type": "page",
            "folder": PROJECTS_FOLDER,
            "bad\0key": "val"
        }),
        json!({
            "content_type": "page",
            "folder": PROJECTS_FOLDER,
            "title": "a".repeat(1025)
        }),
        json!({
            "content_type": "page",
            "folder": PROJECTS_FOLDER,
            "title": "x".repeat(100_000)
        }),
        json!({
            "content_type": "page",
            "folder": PROJECTS_FOLDER,
            "title": ["not", "a", "string"]
        }),
        json!({
            "content_type": "page",
            "folder": PROJECTS_FOLDER,
            "title": { "nested": "object" }
        }),
        json!({
            "content_type": "page",
            "folder": PROJECTS_FOLDER,
            "title": 42
        }),
        json!({
            "content_type": "page",
            "folder": PROJECTS_FOLDER,
            "title": true
        }),
    ] {
        let resp = execute_graphql(
            State(state.clone()),
            admin.clone(),
            Json(GraphqlRequest {
                query:
                    "mutation($props: String!) { createDocument(propertiesJson: $props) { id } }"
                        .to_string(),
                variables: Some(json!({ "props": serde_json::to_string(&bad_props).unwrap() })),
                operation_name: None,
            }),
        )
        .await;
        let body: Value =
            serde_json::from_slice(&to_bytes(resp.into_body(), usize::MAX).await.unwrap()).unwrap();
        assert_eq!(
            body["errors"][0]["extensions"]["code"],
            json!("BAD_REQUEST"),
            "expected BAD_REQUEST for {bad_props}: {body}"
        );
    }

    let null_title_resp = execute_graphql(
        State(state.clone()),
        admin.clone(),
        Json(GraphqlRequest {
            query:
                "mutation($props: String!) { createDocument(propertiesJson: $props) { id title } }"
                    .to_string(),
            variables: Some(json!({
                "props": serde_json::to_string(&json!({
                    "content_type": "page",
                    "folder": PROJECTS_FOLDER,
                    "title": Value::Null
                })).unwrap()
            })),
            operation_name: None,
        }),
    )
    .await;
    let null_title_body: Value = serde_json::from_slice(
        &to_bytes(null_title_resp.into_body(), usize::MAX)
            .await
            .unwrap(),
    )
    .unwrap();
    assert!(
        null_title_body["errors"]
            .as_array()
            .is_none_or(Vec::is_empty),
        "{null_title_body}"
    );

    let ok_title = "b".repeat(1024);
    let ok_resp = execute_graphql(
        State(state.clone()),
        admin.clone(),
        Json(GraphqlRequest {
            query:
                "mutation($props: String!) { createDocument(propertiesJson: $props) { id title } }"
                    .to_string(),
            variables: Some(json!({
                "props": serde_json::to_string(&json!({
                    "content_type": "page",
                    "folder": PROJECTS_FOLDER,
                    "title": ok_title
                })).unwrap()
            })),
            operation_name: None,
        }),
    )
    .await;
    let ok_body: Value =
        serde_json::from_slice(&to_bytes(ok_resp.into_body(), usize::MAX).await.unwrap()).unwrap();
    assert!(
        ok_body["errors"].as_array().is_none_or(Vec::is_empty),
        "{ok_body}"
    );
    let doc_id = ok_body["data"]["createDocument"]["id"]
        .as_str()
        .unwrap()
        .to_string();

    for bad_update in [
        json!({ "nested": { "value": "has\0nul" } }),
        json!({ "title": "z".repeat(1025) }),
        json!({ "title": ["array"] }),
        json!({ "title": { "k": "v" } }),
    ] {
        let resp = execute_graphql(
            State(state.clone()),
            admin.clone(),
            Json(GraphqlRequest {
                query: "mutation($id: String!, $props: String!) { updateDocumentProperties(id: $id, propertiesJson: $props) { id } }"
                    .to_string(),
                variables: Some(json!({
                    "id": doc_id,
                    "props": serde_json::to_string(&bad_update).unwrap()
                })),
                operation_name: None,
            }),
        )
        .await;
        let body: Value =
            serde_json::from_slice(&to_bytes(resp.into_body(), usize::MAX).await.unwrap()).unwrap();
        assert_eq!(
            body["errors"][0]["extensions"]["code"],
            json!("BAD_REQUEST"),
            "expected BAD_REQUEST for update {bad_update}: {body}"
        );
    }

    for bad_clone in [
        json!({ "folder": PROJECTS_FOLDER, "title": "bad\0clone" }),
        json!({ "folder": PROJECTS_FOLDER, "nested": { "v": "nul\0here" } }),
        json!({ "folder": PROJECTS_FOLDER, "title": "c".repeat(1025) }),
        json!({ "folder": PROJECTS_FOLDER, "title": ["bad"] }),
    ] {
        let resp = execute_graphql(
            State(state.clone()),
            admin.clone(),
            Json(GraphqlRequest {
                query: "mutation($src: String!, $props: String!) { cloneDocument(sourceId: $src, propertiesJson: $props) { id } }"
                    .to_string(),
                variables: Some(json!({
                    "src": doc_id,
                    "props": serde_json::to_string(&bad_clone).unwrap()
                })),
                operation_name: None,
            }),
        )
        .await;
        let body: Value =
            serde_json::from_slice(&to_bytes(resp.into_body(), usize::MAX).await.unwrap()).unwrap();
        assert_eq!(
            body["errors"][0]["extensions"]["code"],
            json!("BAD_REQUEST"),
            "expected BAD_REQUEST for clone {bad_clone}: {body}"
        );
    }

    for (source_id, bad_batch_props) in [
        (
            None,
            json!({ "content_type": "page", "folder": PROJECTS_FOLDER, "nested": ["nul\0"] }),
        ),
        (
            None,
            json!({ "content_type": "page", "folder": PROJECTS_FOLDER, "title": "d".repeat(1025) }),
        ),
        (
            None,
            json!({ "content_type": "page", "folder": PROJECTS_FOLDER, "title": { "bad": true } }),
        ),
        (
            Some(doc_id.as_str()),
            json!({ "folder": PROJECTS_FOLDER, "nested": { "k": "nul\0" } }),
        ),
        (
            Some(doc_id.as_str()),
            json!({ "folder": PROJECTS_FOLDER, "title": "e".repeat(1025) }),
        ),
        (
            Some(doc_id.as_str()),
            json!({ "folder": PROJECTS_FOLDER, "title": ["bad"] }),
        ),
    ] {
        let op = match source_id {
            Some(src) => json!({
                "id": DocumentId::new().to_string(),
                "sourceId": src,
                "propertiesJson": serde_json::to_string(&bad_batch_props).unwrap()
            }),
            None => json!({
                "id": DocumentId::new().to_string(),
                "propertiesJson": serde_json::to_string(&bad_batch_props).unwrap()
            }),
        };
        let resp = execute_graphql(
            State(state.clone()),
            admin.clone(),
            Json(GraphqlRequest {
                query: "mutation($ops: [DocumentBatchOperation!]!) { applyDocumentBatch(operations: $ops) { id } }"
                    .to_string(),
                variables: Some(json!({ "ops": [op] })),
                operation_name: None,
            }),
        )
        .await;
        let body: Value =
            serde_json::from_slice(&to_bytes(resp.into_body(), usize::MAX).await.unwrap()).unwrap();
        assert_eq!(
            body["errors"][0]["extensions"]["code"],
            json!("BAD_REQUEST"),
            "expected BAD_REQUEST for batch {bad_batch_props}: {body}"
        );
    }
}

#[tokio::test]
async fn graphql_clone_document_handles_null_override_and_padded_or_bom_keys() {
    let state = test_state();
    grant_admin_relations(&state).await;
    let admin_id = UserId::new();
    let admin = Some(Extension(AuthenticatedUser {
        user_id: admin_id,
        username: "admin".to_string(),
        groups: vec!["admin".to_string()],
    }));
    let source = create_document_service(
        &state,
        &admin_principal(admin_id),
        json!({ "content_type": "page", "folder": PROJECTS_FOLDER, "title": "Source Title" }),
    )
    .await
    .unwrap();
    let mut seed = crate::crdt::CrdtDocument::new();
    let source_page = source.id.to_string();
    seed.declare_page(&source_page).unwrap();
    seed.set_property("title", &json!("Source Title")).unwrap();
    seed.create_property(
        &source_page,
        "Status",
        &json!({ "type": "string", "value": "draft" }),
        1,
    )
    .unwrap();
    state
        .dependencies
        .document_repository
        .append_update(source.id, admin_id, &seed.encode_state())
        .await
        .unwrap()
        .unwrap();

    let null_resp = execute_graphql(
        State(state.clone()),
        admin.clone(),
        Json(GraphqlRequest {
            query: "mutation($src: String!, $props: String!) { cloneDocument(sourceId: $src, propertiesJson: $props) { id title properties } }"
                .to_string(),
            variables: Some(json!({
                "src": source.id.to_string(),
                "props": serde_json::to_string(&json!({
                    "folder": PROJECTS_FOLDER,
                    "title": Value::Null,
                    "Status": Value::Null
                })).unwrap()
            })),
            operation_name: None,
        }),
    )
    .await;
    let null_body: Value =
        serde_json::from_slice(&to_bytes(null_resp.into_body(), usize::MAX).await.unwrap())
            .unwrap();
    assert!(
        null_body["errors"].as_array().is_none_or(Vec::is_empty),
        "{null_body}"
    );
    let null_copy_id =
        DocumentId::parse(null_body["data"]["cloneDocument"]["id"].as_str().unwrap()).unwrap();
    assert!(null_body["data"]["cloneDocument"]["title"].is_null());
    let null_loaded = state
        .dependencies
        .document_repository
        .load_document(null_copy_id)
        .await
        .unwrap()
        .unwrap();
    let null_crdt_props = null_loaded.document().get_properties().unwrap();
    assert_eq!(null_crdt_props.get("title"), Some(&Value::Null));
    assert_eq!(null_crdt_props.get("Status"), Some(&Value::Null));

    let padded_resp = execute_graphql(
        State(state.clone()),
        admin,
        Json(GraphqlRequest {
            query: "mutation($src: String!, $props: String!) { cloneDocument(sourceId: $src, propertiesJson: $props) { id title properties } }"
                .to_string(),
            variables: Some(json!({
                "src": source.id.to_string(),
                "props": serde_json::to_string(&json!({
                    "  folder  ": PROJECTS_FOLDER,
                    "  title  ": "Trimmed Clone",
                    "\u{FEFF}Status": { "type": "string", "value": "bom-updated" }
                })).unwrap()
            })),
            operation_name: None,
        }),
    )
    .await;
    let padded_body: Value =
        serde_json::from_slice(&to_bytes(padded_resp.into_body(), usize::MAX).await.unwrap())
            .unwrap();
    assert!(
        padded_body["errors"].as_array().is_none_or(Vec::is_empty),
        "{padded_body}"
    );
    let padded_copy_id =
        DocumentId::parse(padded_body["data"]["cloneDocument"]["id"].as_str().unwrap()).unwrap();
    assert_eq!(
        padded_body["data"]["cloneDocument"]["title"],
        json!("Trimmed Clone")
    );
    let padded_loaded = state
        .dependencies
        .document_repository
        .load_document(padded_copy_id)
        .await
        .unwrap()
        .unwrap();
    let padded_crdt_props = padded_loaded.document().get_properties().unwrap();
    assert_eq!(
        padded_crdt_props.get("title"),
        Some(&json!("Trimmed Clone"))
    );
    assert_eq!(
        padded_crdt_props.get("Status"),
        Some(&json!({ "type": "string", "value": "bom-updated" }))
    );
    assert!(padded_crdt_props.get("folder").is_none());
    assert!(padded_crdt_props.get("  folder  ").is_none());
    assert_eq!(
        padded_loaded
            .document()
            .properties_by_id()
            .unwrap()
            .iter()
            .filter(|prop| prop.name == "Status")
            .count(),
        1
    );
}

#[tokio::test]
async fn clone_with_padded_parent_or_folder_enforces_placement_and_prevents_dual_placement() {
    let state = test_state();
    grant_admin_relations(&state).await;
    let admin_id = UserId::new();
    let member_id = UserId::new();
    let admin = admin_principal(admin_id);
    let member = member_principal(member_id);
    state
        .dependencies
        .access_repository
        .set_relation(
            &SubjectId::user(member_id),
            "folder",
            PROJECTS_FOLDER,
            "editor",
        )
        .await
        .unwrap();

    let victim_doc = create_document_service(
        &state,
        &admin,
        json!({ "content_type": "page", "folder": RESOURCES_FOLDER, "title": "Private Victim" }),
    )
    .await
    .unwrap();
    let folder_source = create_document_service(
        &state,
        &member,
        json!({ "content_type": "page", "folder": PROJECTS_FOLDER, "title": "Folder Source" }),
    )
    .await
    .unwrap();

    let hijack = clone_document_service(
        &state,
        &member,
        folder_source.id,
        json!({ "  parent  ": victim_doc.id.to_string() }),
    )
    .await;
    assert!(
        matches!(
            hijack,
            Err(ServiceError::NotFound | ServiceError::Forbidden)
        ),
        "cloning with padded unreadable parent must be rejected: {hijack:?}"
    );

    state
        .dependencies
        .access_repository
        .set_relation(
            &SubjectId::user(member_id),
            "document",
            &victim_doc.id.to_string(),
            "viewer",
        )
        .await
        .unwrap();
    let read_only_parent = clone_document_service(
        &state,
        &member,
        folder_source.id,
        json!({ "  parent  ": victim_doc.id.to_string() }),
    )
    .await;
    assert!(
        matches!(read_only_parent, Err(ServiceError::Forbidden)),
        "cloning with padded read-only parent must be forbidden: {read_only_parent:?}"
    );

    let duplicate = clone_document_service(
        &state,
        &member,
        folder_source.id,
        json!({ "folder": PROJECTS_FOLDER, "  folder  ": RESOURCES_FOLDER }),
    )
    .await;
    assert!(
        matches!(duplicate, Err(ServiceError::BadRequest(_))),
        "duplicate normalized keys must be rejected: {duplicate:?}"
    );

    let parent_container = create_document_service(
        &state,
        &member,
        json!({ "content_type": "page", "folder": PROJECTS_FOLDER, "title": "Parent" }),
    )
    .await
    .unwrap();
    let child_source = create_document_service(
        &state,
        &member,
        json!({ "content_type": "page", "parent": parent_container.id.to_string(), "title": "Child" }),
    )
    .await
    .unwrap();
    let moved_to_folder = clone_document_service(
        &state,
        &member,
        child_source.id,
        json!({ "  folder  ": PROJECTS_FOLDER }),
    )
    .await
    .unwrap();
    assert_eq!(moved_to_folder.properties["folder"], json!(PROJECTS_FOLDER));
    assert!(
        moved_to_folder.properties.get("parent").is_none(),
        "cloning parent-placed doc with padded folder must strip parent: {}",
        moved_to_folder.properties
    );
}

#[tokio::test]
async fn update_document_properties_syncs_crdt_and_survives_subsequent_ws_edit() {
    let state = test_state();
    grant_admin_relations(&state).await;
    let admin_id = UserId::new();
    let admin = admin_principal(admin_id);
    let page = create_document_service(
        &state,
        &admin,
        json!({
            "content_type": "page",
            "folder": PROJECTS_FOLDER,
            "title": "Initial Title"
        }),
    )
    .await
    .unwrap();

    let updated = update_document_properties_service(
        &state,
        &admin,
        page.id,
        json!({
            "title": "Synced Title",
            "Summary": { "type": "string", "value": "Must survive WS edit" }
        }),
    )
    .await
    .unwrap();
    assert_eq!(updated.properties["title"], json!("Synced Title"));
    assert_eq!(
        updated.properties["Summary"],
        json!({ "type": "string", "value": "Must survive WS edit" })
    );

    let loaded = state
        .dependencies
        .document_repository
        .load_document(page.id)
        .await
        .unwrap()
        .unwrap();
    let mut crdt = loaded.into_document();
    let crdt_props = crdt.get_properties().unwrap();
    assert_eq!(crdt_props.get("title"), Some(&json!("Synced Title")));
    assert_eq!(
        crdt_props.get("Summary"),
        Some(&json!({ "type": "string", "value": "Must survive WS edit" }))
    );

    let sv = crdt.state_vector();
    crdt.add_block(
        &json!({ "id": "b1", "type": "paragraph", "text": "Hello" }),
        None,
        None,
    )
    .unwrap();
    let delta = crdt.encode_state_since(&sv);
    state
        .dependencies
        .document_repository
        .append_update(page.id, admin_id, &delta)
        .await
        .unwrap();

    let after_edit = state
        .dependencies
        .document_repository
        .get_document_summary(page.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(after_edit.properties["title"], json!("Synced Title"));
    assert_eq!(
        after_edit.properties["Summary"],
        json!({ "type": "string", "value": "Must survive WS edit" })
    );

    let cleared = update_document_properties_service(
        &state,
        &admin,
        page.id,
        json!({ "Summary": Value::Null }),
    )
    .await
    .unwrap();
    assert_eq!(cleared.properties["Summary"], Value::Null);
    assert_eq!(cleared.properties["title"], json!("Synced Title"));
}

#[tokio::test]
async fn structural_property_json_types_are_validated() {
    let state = test_state();
    grant_admin_relations(&state).await;
    let admin = admin_principal(UserId::new());
    let page = create_document_service(
        &state,
        &admin,
        json!({ "content_type": "page", "folder": PROJECTS_FOLDER, "title": "Valid" }),
    )
    .await
    .unwrap();

    for bad in [
        json!({ "content_type": 123, "folder": PROJECTS_FOLDER }),
        json!({ "content_type": "", "folder": PROJECTS_FOLDER }),
        json!({ "content_type": null, "folder": PROJECTS_FOLDER }),
        json!({ "content_type": "page", "parent": 123 }),
        json!({ "content_type": "page", "parent": "not-a-uuid" }),
        json!({ "content_type": "page", "folder": PROJECTS_FOLDER, "referrers": "not-array" }),
        json!({ "content_type": "page", "folder": PROJECTS_FOLDER, "referrers": [123] }),
        json!({ "content_type": "page", "folder": PROJECTS_FOLDER, "referrers": ["not-a-uuid"] }),
        json!({ "content_type": "workspace-index", "folder": 123 }),
    ] {
        assert!(
            matches!(
                create_document_service(&state, &admin, bad.clone()).await,
                Err(ServiceError::BadRequest(_))
            ),
            "createDocument must reject malformed structural property: {bad}"
        );
    }

    for bad_patch in [
        json!({ "content_type": 42 }),
        json!({ "content_type": "" }),
        json!({ "content_type": null }),
        json!({ "parent": 42 }),
        json!({ "parent": [] }),
        json!({ "referrers": "bad" }),
        json!({ "referrers": ["bad-uuid"] }),
    ] {
        assert!(
            matches!(
                update_document_properties_service(&state, &admin, page.id, bad_patch.clone())
                    .await,
                Err(ServiceError::BadRequest(_))
            ),
            "updateDocumentProperties must reject malformed structural property: {bad_patch}"
        );
    }

    assert!(
        update_document_properties_service(&state, &admin, page.id, json!({ "parent": null }))
            .await
            .is_ok()
    );
}

#[tokio::test]
async fn update_document_properties_does_not_resurrect_deleted_crdt_property_and_is_atomic_on_failure()
 {
    let state = test_state();
    grant_admin_relations(&state).await;
    let actor = UserId::new();
    let admin = admin_principal(actor);
    let page = create_document_service(
        &state,
        &admin,
        json!({
            "content_type": "page",
            "folder": PROJECTS_FOLDER,
            "title": "Start",
            "Temp": { "type": "string", "value": "ephemeral" },
        }),
    )
    .await
    .unwrap();

    let mut crdt = state
        .dependencies
        .document_repository
        .load_document(page.id)
        .await
        .unwrap()
        .unwrap()
        .into_document();
    let sv = crdt.state_vector();
    let temp_id = crate::crdt::derived_property_id(&page.id.to_string(), "Temp").unwrap();
    crdt.remove_property_by_id(&temp_id).unwrap();
    state
        .dependencies
        .document_repository
        .append_update(page.id, actor, &crdt.encode_state_since(&sv))
        .await
        .unwrap()
        .unwrap();

    let updated = update_document_properties_service(
        &state,
        &admin,
        page.id,
        json!({ "Status": { "type": "string", "value": "active" } }),
    )
    .await
    .unwrap();
    assert_eq!(
        updated.properties.get("Status"),
        Some(&json!({ "type": "string", "value": "active" }))
    );
    assert!(
        updated.properties.get("Temp").is_none(),
        "deleted CRDT property must not be resurrected by updateDocumentProperties"
    );

    let failed = update_document_properties_service(
        &state,
        &admin,
        page.id,
        json!({
            "folder": RESOURCES_FOLDER,
            "BadInt": { "type": "number", "value": 9_007_199_254_740_993_i64 },
        }),
    )
    .await;
    assert!(matches!(failed, Err(ServiceError::BadRequest(_))));
    let after_fail = state
        .dependencies
        .document_repository
        .get_document_summary(page.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        after_fail.properties.get("folder"),
        Some(&json!(PROJECTS_FOLDER)),
        "failed CRDT property patch must not leave a partial folder move"
    );
}

#[tokio::test]
async fn failed_crdt_rollback_reverts_matching_structural_move_and_does_not_clobber_concurrent_move()
 {
    use tokio::sync::Barrier;

    let docs = Arc::new(InMemoryDocumentRepository::default());
    let state = test_state_with(Arc::clone(&docs));
    grant_admin_relations(&state).await;
    let actor = UserId::new();
    let admin = admin_principal(actor);
    let page = create_document_service(
        &state,
        &admin,
        json!({
            "content_type": "page",
            "folder": PROJECTS_FOLDER,
            "title": "Race Doc",
        }),
    )
    .await
    .unwrap();

    let archive_folder =
        "0190a000-0000-7000-8000-000000000001/0190a000-0000-7000-8000-000000000004";
    let barrier = Arc::new(Barrier::new(2));
    docs.set_apply_command_barrier(Some(Arc::clone(&barrier)));

    let state_task = Arc::clone(&state);
    let admin_task = admin.clone();
    let page_id = page.id;
    let update_handle = tokio::spawn(async move {
        update_document_properties_service(
            &state_task,
            &admin_task,
            page_id,
            json!({
                "folder": RESOURCES_FOLDER,
                "Note": { "type": "string", "value": "should fail" },
            }),
        )
        .await
    });

    let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    loop {
        let current = docs.get_document_summary(page.id).await.unwrap().unwrap();
        if current.properties.get("folder") == Some(&json!(RESOURCES_FOLDER)) {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for structural_patch to commit before barrier"
        );
        tokio::time::sleep(Duration::from_millis(5)).await;
    }

    docs.update_document_properties(page.id, &json!({ "folder": archive_folder }))
        .await
        .unwrap()
        .unwrap();
    docs.fail_next_apply_command_with(crate::ports::repository::RepositoryError::DocumentTooLarge);
    barrier.wait().await;
    docs.set_apply_command_barrier(None);

    assert!(update_handle.await.unwrap().is_err());
    let after_race = docs.get_document_summary(page.id).await.unwrap().unwrap();
    assert_eq!(
        after_race.properties.get("folder"),
        Some(&json!(archive_folder)),
        "CAS rollback must not clobber a concurrent structural move to archive"
    );

    docs.fail_next_apply_command_with(crate::ports::repository::RepositoryError::DocumentTooLarge);
    let failed_uncontested = update_document_properties_service(
        &state,
        &admin,
        page.id,
        json!({
            "folder": RESOURCES_FOLDER,
            "Note": { "type": "string", "value": "also fails" },
        }),
    )
    .await;
    assert!(failed_uncontested.is_err());
    let after_reverted = docs.get_document_summary(page.id).await.unwrap().unwrap();
    assert_eq!(
        after_reverted.properties.get("folder"),
        Some(&json!(archive_folder)),
        "uncontested structural move must revert cleanly when CRDT apply fails"
    );
}
