//! Document lifecycle, listing pagination, cloning, trash, and structure tests.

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

/// Pages through `rows` the way the listings do, reading only even ones.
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

// FR-DOC-014
#[test]
fn a_listing_page_fills_past_rows_the_principal_cannot_read() {
    // A long unreadable prefix, then readable rows: the first page used
    // to come back empty, without a cursor.
    let rows: Vec<u32> = (0..40)
        .map(|row| row * 2 + 1)
        .chain([100, 102, 104])
        .collect();
    let (page, next, fetches) = scan_page(&rows, 2, None);
    assert_eq!(page, [100, 102]);
    assert_eq!(next, Some(102));
    assert!(fetches > 1);
    assert_eq!(scan_page(&rows, 2, next), (vec![104], None, 1));

    // An exactly full last page has no cursor, and nothing is skipped or
    // repeated across pages.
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

    // A listing with nothing readable ends, with a cursor to resume from
    // once the scan budget is spent.
    let unreadable: Vec<u32> = (0..10_000).map(|row| row * 2 + 1).collect();
    let (page, next, fetches) = scan_page(&unreadable, 1, None);
    assert!(page.is_empty());
    assert_eq!(fetches, MAX_PAGE_SCANS);
    assert!(next.is_some());
}

// Requirement: create a document with properties (or no body for empty
// properties), and change structural metadata through
// `updateDocumentProperties`. Listing/reading is filtered to readable
// documents. Delete is a soft delete; trashed documents disappear from
// ordinary lists but remain in trash, and restore revives them.
#[tokio::test]
async fn graphql_documents_can_be_created_updated_trashed_and_restored() {
    let state = test_state();
    grant_admin_relations(&state).await;
    let user = Some(Extension(AuthenticatedUser {
        user_id: UserId::new(),
        username: "alice".to_string(),
        role: "admin".to_string(),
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
        0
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

    // The new document inherits the parent folder grant immediately.
    assert_eq!(
        document_access(&state, &viewer, &document).await.unwrap(),
        AccessLevel::Read
    );

    // Changing a grant higher in the folder tree applies recursively.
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

// Requirement: FR-ACCESS — a clone keeps the source author as its creator
// and copies the source's direct grants, so a reader cannot mint a copy
// they own.
// FR-SYNC-009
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

    // Replaying the queued creation returns the same document.
    let replayed =
        create_document_with_id_service(&state, &author, properties.clone(), Some(chosen))
            .await
            .unwrap();
    assert_eq!(replayed.id, chosen);
    assert_eq!(replayed.created_at, created.created_at);

    // Another user cannot take over an id that is in use.
    assert!(matches!(
        create_document_with_id_service(&state, &other, properties.clone(), Some(chosen)).await,
        Err(ServiceError::Forbidden)
    ));

    // Only time-ordered ids are accepted.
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

    // The reader may place a child under a container they can edit, but
    // cannot read the source yet.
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

// Requirement: trashed documents can still be fetched and read, so a stale
// link can show what was deleted, but every access check caps them at
// read-only until restored. Deleting a page also trashes table-row and
// checklist documents that declare it as `parent`; restoring the page
// revives descendants trashed in the same operation.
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
    let admin = AccessPrincipal {
        subject_id: SubjectId::user(UserId::new()),
        role: Role::Admin,
        role_name: Role::Admin.as_str().to_string(),
    };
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

// FR-TRASH-001, FR-TRASH-002, FR-TRASH-005: unauthenticated public-link
// principals never list or read trashed documents, even when they live in a
// publicly shared folder or carry a direct public grant. Authenticated members
// with read access keep read-only visibility and still cannot restore without
// write access.
#[tokio::test]
async fn public_principals_never_list_or_read_trashed_documents() {
    let state = test_state();
    grant_admin_relations(&state).await;
    let admin = admin_principal(UserId::new());
    let viewer = AccessPrincipal {
        subject_id: SubjectId::user(UserId::new()),
        role: Role::Member,
        role_name: Role::Member.as_str().to_string(),
    };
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

    // Share the public folder and the direct page with `*`, and grant an
    // authenticated viewer read access to the public folder.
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

    // Soft-delete both pages.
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

    // Public principal gets empty trash listing, only live pages in ordinary
    // listing, and None/AccessLevel::None for every trashed document.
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

    // GraphQL queries as anonymous see empty trash, null document, and Not
    // found on activity.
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

    // Authenticated admin and read-only viewer still see trashed documents per
    // FR-TRASH-001; viewer still cannot restore (FR-TRASH-002).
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

// Requirement: asking for a document the caller cannot read returns the
// same `404` as a missing document, so API responses do not reveal whether
// an unreadable page exists.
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
        role: "member".to_string(),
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

    // Without any grant mutations must look like a missing document.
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

    // A viewer can read but never mutate or create inside the folder.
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

    // Trashed pages stay readable for history but are read-only.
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

    // Editors can restore, update, and create children.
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

    // Moving a writable document into an unwritable folder is rejected.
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

    // Index documents stay admin-only even with folder write access.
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

// FR-DOC-012, FR-DOC-013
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
    // A page the editor can neither read nor write.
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

    // Every member reads the index, so becoming one publishes the page.
    assert!(matches!(
        update(&editor, json!({ "content_type": "workspace-index" })).await,
        Err(ServiceError::Forbidden)
    ));
    // A root document, and a parentless checklist every member writes.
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
    // A parent the editor cannot write, or that is not a document.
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

    // What the editor could have created stays allowed.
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
    // An administrator may do the rest.
    assert!(
        update(&admin, json!({ "parent": null })).await.is_ok(),
        "an administrator makes a root document"
    );
}

// FR-DOC-015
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
    // Moving under a document outside its own subtree is fine.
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

// FR-DOC-013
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

    // The request names only a folder the member may create in; the copy
    // would still be an access index.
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
    // A copy of a page there is the member's to make.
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

    // `editor` on the workspace root is the create permission for the root
    // folder and every descendant folder.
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

    // An editor on one folder can create there and below it, but not in
    // the root or a sibling folder.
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

    // Read access alone never allows creation.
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

    // Relation grants are validated at the same boundary so an old
    // name-based key cannot become a new folder permission.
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

// FR-TRASH-005: a trashed parent must not grant public read access to a live
// child restored beneath it across direct reads or paged listings.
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
    let public = AccessPrincipal {
        subject_id: SubjectId::public(),
        role: Role::Public,
        role_name: Role::Public.as_str().to_string(),
    };

    assert_eq!(
        document_access(&state, &public, &child).await.unwrap(),
        AccessLevel::Read
    );

    // Trash parent (cascading to child), then restore child alone.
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

    // Authenticated readers still retain read access per FR-TRASH-001.
    assert_eq!(
        document_access(&state, &member, &live_child).await.unwrap(),
        AccessLevel::Read
    );
}

// FR-DOC-014: filtering readable documents prefetches missing parent ancestors
// so parent-inherited documents are never dropped when their parent is absent
// from the current filter/page batch.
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

// FR-DOC-004, FR-TRASH-001, FR-WORKSPACE-007: non-string folder values and
// over-deep folder paths are rejected on create and update, and repository
// property updates refuse trashed documents.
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
    // Slashed folder keys are stored normalized.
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

    // Folder depth > MAX_ANCESTORS (25) is rejected.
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

    // Repository-level `update_document_properties` refuses trashed rows.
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

// FR-WORKSPACE-007: cloning a document (via service or batch) normalizes both
// requested and inherited slashed folder keys before persistence so exact
// folder filters keep matching.
#[tokio::test]
async fn cloned_documents_normalize_folder_keys_across_service_and_batch() {
    let state = test_state();
    grant_admin_relations(&state).await;
    let admin = admin_principal(UserId::new());
    let slashed = format!("/{PROJECTS_FOLDER}/");

    // 1. Direct clone with slashed requested folder.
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

    // 2. Direct clone inheriting a legacy slashed folder stored on the source.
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

    // 3. Batch clone with slashed override, batch clone of legacy slashed
    // source, and batch create+clone within the same batch.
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

// FR-TRASH-005, FR-DOC-006: restoring a trashed public document as a public
// visitor must return NotFound (not Forbidden) so trashed documents are
// indistinguishable from missing or private ones.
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

    // While live, public can read it, so restoring is Forbidden.
    assert!(matches!(
        restore_document_service(&state, &public, page.id).await,
        Err(ServiceError::Forbidden)
    ));

    delete_document_service(&state, &admin, page.id)
        .await
        .unwrap();

    // Once trashed, public must see NotFound — matching a missing document.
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

    // Authenticated viewer still observes read-only trash -> Forbidden; editor restores.
    assert!(matches!(
        restore_document_service(&state, &viewer, page.id).await,
        Err(ServiceError::Forbidden)
    ));
    let restored = restore_document_service(&state, &editor, page.id)
        .await
        .unwrap();
    assert!(restored.deleted_at.is_none());
}

// FR-DOC-014, FR-BLOB-022, FR-TRASH-005: `filter_readable_documents` prefetches
// off-page blob referrers (and their ancestor chains) so non-owner readers see
// blobs consistently across pages while public visitors never inherit access
// from trashed referrers or trashed referrer ancestors.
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

    // Neither `child_page` nor `parent_page` is in the input slice.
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

    // Public sees the blob while its off-page referrer chain is live.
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

    // Trashing the referrer's ancestor blocks public listing of the live blob
    // (FR-TRASH-005), while authenticated members retain read access (FR-TRASH-001).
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
