//! GraphQL queries/mutations, `ReBAC` relations, sharing, and workspace backend tests.

use std::collections::BTreeMap;

use axum::{Json, body::to_bytes, extract::State, http::StatusCode};
use planrs_api::{
    DeleteRelationInput, DocumentFilter, DocumentsQuery, ObjectId, SetRelationInput, UserPageQuery,
    WorkspaceBackend, WorkspaceError,
};
use serde_json::{Value, json};

use super::*;
use crate::{
    auth::AccessLevel,
    controller::{
        access::document_access,
        error::ServiceError,
        graphql::{GraphqlRequest, execute_graphql},
        router::app_with_state,
    },
    crdt::CrdtDocument,
    services::{
        documents::{
            create_document_service, restore_document_service, update_document_properties_service,
        },
        workspace::ServerWorkspaceBackend,
    },
};

async fn graphql_call(
    state: &Arc<AppState>,
    user: Option<Extension<AuthenticatedUser>>,
    query: String,
) -> Value {
    let response = execute_graphql(
        State(state.clone()),
        user,
        Json(GraphqlRequest {
            query,
            variables: None,
            operation_name: None,
        }),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    serde_json::from_slice(&to_bytes(response.into_body(), usize::MAX).await.unwrap()).unwrap()
}

#[tokio::test]
async fn set_relation_rejects_missing_documents() {
    let state = test_state();
    grant_admin_relations(&state).await;
    let admin_id = UserId::new();
    let admin = admin_principal(admin_id);
    let backend = ServerWorkspaceBackend {
        state: &state,
        principal: &admin,
    };
    let member_id = UserId::new();

    assert!(matches!(
        backend
            .set_relation(SetRelationInput {
                subject_id: SubjectId::user(member_id),
                object_type: "document".to_string(),
                object_id: ObjectId::document(DocumentId::new()),
                relation: "viewer".to_string(),
            })
            .await,
        Err(WorkspaceError::Invalid { .. })
    ));
    assert!(matches!(
        backend
            .set_relation(SetRelationInput {
                subject_id: SubjectId::user(member_id),
                object_type: "document".to_string(),
                object_id: ObjectId::folder("not-a-document"),
                relation: "viewer".to_string(),
            })
            .await,
        Err(WorkspaceError::Invalid { .. })
    ));
}

// Requirement: the public workspace API is `POST /api/graphql` (Juniper).
// Queries cover documents with property filters and pagination, trash,
// document activity and history, access relations, member activity and
// created pages, `me`, and the workspace user directory. `userActivity`
// and `userDocuments` are independent cursor-paginated fields. Activity is
// maintained per member/document, ordered by the newest event, filtered by
// the caller's access, and limited to workspace-indexed pages
// (`content_type: "page"` with a `folder` property).
#[tokio::test]
async fn graphql_serves_documents_and_relations() {
    let state = test_state();
    grant_admin_relations(&state).await;
    let document = state
        .dependencies
        .document_repository
        .create_document(&serde_json::json!({
            "content_type": "page",
            "folder": WORKSPACE_FOLDER,
            "title": "Contract page"
        }))
        .await
        .unwrap();
    let user_id = UserId::new();
    let user = Some(Extension(AuthenticatedUser {
        user_id,
        username: "alice".to_string(),
        groups: vec!["admin".to_string()],
    }));
    let response = execute_graphql(
            State(state.clone()),
            user.clone(),
            Json(GraphqlRequest {
                query: "{ documents(filterJson: \"{\\\"content_type\\\":\\\"page\\\"}\", limit: 10) { items { id } } }".to_string(),
                variables: None,
                operation_name: None,
            }),
        )
        .await;
    assert_eq!(response.status(), StatusCode::OK);
    let body: Value =
        serde_json::from_slice(&to_bytes(response.into_body(), usize::MAX).await.unwrap()).unwrap();
    assert_eq!(
        body["data"]["documents"]["items"][0]["id"],
        document.id.to_string()
    );

    let response = execute_graphql(
            State(state.clone()),
            user.clone(),
            Json(GraphqlRequest {
                query: format!(
                    "mutation {{ setRelation(subjectId: \"{user_id}\", objectType: \"document\", objectId: \"{}\", relation: \"editor\") }}",
                    document.id
                ),
                variables: None,
                operation_name: None,
            }),
        )
        .await;
    assert_eq!(response.status(), StatusCode::OK);

    let response = execute_graphql(
        State(state.clone()),
        user.clone(),
        Json(GraphqlRequest {
            query: "{ relations { subjectId objectType objectId relation } }".to_string(),
            variables: None,
            operation_name: None,
        }),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    let body: Value =
        serde_json::from_slice(&to_bytes(response.into_body(), usize::MAX).await.unwrap()).unwrap();
    let relations = body["data"]["relations"].as_array().unwrap();
    assert!(relations.iter().any(|relation| {
        relation["subjectId"] == user_id.to_string() && relation["relation"] == "editor"
    }));

    let response = execute_graphql(
            State(state.clone()),
            user.clone(),
            Json(GraphqlRequest {
                query: format!(
                    "mutation {{ deleteRelation(subjectId: \"{user_id}\", objectType: \"document\", objectId: \"{}\") }}",
                    document.id
                ),
                variables: None,
                operation_name: None,
            }),
        )
        .await;
    assert_eq!(response.status(), StatusCode::OK);

    let response = execute_graphql(
        State(state.clone()),
        user,
        Json(GraphqlRequest {
            query: "{ relations { subjectId } }".to_string(),
            variables: None,
            operation_name: None,
        }),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    let body: Value =
        serde_json::from_slice(&to_bytes(response.into_body(), usize::MAX).await.unwrap()).unwrap();
    let relations = body["data"]["relations"].as_array().unwrap();
    assert!(
        relations
            .iter()
            .all(|relation| relation["subjectId"] != user_id.to_string())
    );
}

// FR-GRAPHQL-060
#[test]
fn graphql_request_accepts_both_operation_name_styles() {
    for value in [
        serde_json::json!({
            "query": "{ status }",
            "operationName": "Status"
        }),
        serde_json::json!({
            "query": "{ status }",
            "operation_name": "Status"
        }),
    ] {
        let request: GraphqlRequest = serde_json::from_value(value).unwrap();
        assert_eq!(request.operation_name.as_deref(), Some("Status"));
    }
}

// FR-GRAPHQL-050
#[tokio::test]
async fn graphql_applies_relation_change_batches() {
    let state = test_state();
    grant_admin_relations(&state).await;
    let document = state
        .dependencies
        .document_repository
        .create_document(&serde_json::json!({
            "content_type": "page",
            "folder": WORKSPACE_FOLDER,
            "title": "Batch shared page"
        }))
        .await
        .unwrap();
    let user_id = UserId::new();
    let user = Some(Extension(AuthenticatedUser {
        user_id: UserId::new(),
        username: "alice".to_string(),
        groups: vec!["admin".to_string()],
    }));
    let response = execute_graphql(
            State(state.clone()),
            user,
            Json(GraphqlRequest {
                query: format!(
                    "mutation {{ applyRelationChanges(changes: [{{subjectId: \"{user_id}\", objectType: \"document\", objectId: \"{}\", relation: \"viewer\"}}]) }}",
                    document.id
                ),
                variables: None,
                operation_name: None,
            }),
        )
        .await;
    assert_eq!(response.status(), StatusCode::OK);
    let body: Value =
        serde_json::from_slice(&to_bytes(response.into_body(), usize::MAX).await.unwrap()).unwrap();
    assert_eq!(body["data"]["applyRelationChanges"], true);
    assert!(
        state
            .dependencies
            .access_repository
            .get_relation(
                &SubjectId::user(user_id),
                "document",
                &document.id.to_string()
            )
            .await
            .unwrap()
            .is_some()
    );
}

#[tokio::test]
async fn rebac_relations_are_inherited_and_combined() {
    let state = test_state();
    let page = state
        .dependencies
        .document_repository
        .create_document(&serde_json::json!({
            "content_type": "page",
            "folder": PROJECTS_FOLDER
        }))
        .await
        .unwrap();
    let member =
        AccessPrincipal::authenticated(SubjectId::user(UserId::new()), vec!["member".to_string()]);
    let admin =
        AccessPrincipal::authenticated(SubjectId::user(UserId::new()), vec!["admin".to_string()]);
    grant_admin_relations(&state).await;

    assert_eq!(
        document_access(&state, &member, &page).await.unwrap(),
        AccessLevel::None
    );
    assert_eq!(
        document_access(&state, &admin, &page).await.unwrap(),
        AccessLevel::Write
    );

    state
        .dependencies
        .access_repository
        .set_relation(&member.subject_id, "folder", WORKSPACE_FOLDER, "viewer")
        .await
        .unwrap();
    assert_eq!(
        document_access(&state, &member, &page).await.unwrap(),
        AccessLevel::Read
    );

    state
        .dependencies
        .access_repository
        .set_relation(&member.subject_id, "folder", PROJECTS_FOLDER, "editor")
        .await
        .unwrap();
    assert_eq!(
        document_access(&state, &member, &page).await.unwrap(),
        AccessLevel::Write
    );
}

// FR-MEMBER-012, FR-ACCESS-005
#[tokio::test]
async fn dynamic_group_relations_apply_across_multiple_groups() {
    let state = test_state();
    let page = state
        .dependencies
        .document_repository
        .create_document(&serde_json::json!({
            "content_type": "page",
            "folder": PROJECTS_FOLDER
        }))
        .await
        .unwrap();
    let member = AccessPrincipal::authenticated(
        SubjectId::user(UserId::new()),
        vec!["auditor".to_string(), "engineering".to_string()],
    );

    assert_eq!(
        document_access(&state, &member, &page).await.unwrap(),
        AccessLevel::None
    );

    state
        .dependencies
        .access_repository
        .set_relation(
            &SubjectId::group("auditor"),
            "folder",
            WORKSPACE_FOLDER,
            "viewer",
        )
        .await
        .unwrap();
    assert_eq!(
        document_access(&state, &member, &page).await.unwrap(),
        AccessLevel::Read
    );

    state
        .dependencies
        .access_repository
        .set_relation(
            &SubjectId::group("engineering"),
            "folder",
            PROJECTS_FOLDER,
            "editor",
        )
        .await
        .unwrap();
    assert_eq!(
        document_access(&state, &member, &page).await.unwrap(),
        AccessLevel::Write
    );

    // User and group grants are combined; the higher grant wins.
    state
        .dependencies
        .access_repository
        .set_relation(&member.subject_id, "folder", PROJECTS_FOLDER, "viewer")
        .await
        .unwrap();
    assert_eq!(
        document_access(&state, &member, &page).await.unwrap(),
        AccessLevel::Write
    );
}

#[tokio::test]
async fn public_relations_apply_to_anonymous_principals() {
    let state = test_state();
    let page = state
        .dependencies
        .document_repository
        .create_document(&serde_json::json!({
            "content_type": "page",
            "folder": PUBLIC_FOLDER
        }))
        .await
        .unwrap();
    let anonymous = AccessPrincipal::from_extension(None);

    assert_eq!(
        document_access(&state, &anonymous, &page).await.unwrap(),
        AccessLevel::None
    );

    state
        .dependencies
        .access_repository
        .set_relation(&SubjectId::public(), "folder", WORKSPACE_FOLDER, "viewer")
        .await
        .unwrap();
    assert_eq!(
        document_access(&state, &anonymous, &page).await.unwrap(),
        AccessLevel::Read
    );

    state
        .dependencies
        .access_repository
        .set_relation(&SubjectId::public(), "folder", PUBLIC_FOLDER, "editor")
        .await
        .unwrap();
    // FR-AUTH-005: a public editor grant is capped at read, including
    // every write path that uses the shared access model.
    assert_eq!(
        document_access(&state, &anonymous, &page).await.unwrap(),
        AccessLevel::Read
    );
    assert!(matches!(
        update_document_properties_service(
            &state,
            &anonymous,
            page.id,
            json!({ "title": "Hacked" })
        )
        .await,
        Err(ServiceError::Forbidden)
    ));
    assert!(matches!(
        restore_document_service(&state, &anonymous, page.id).await,
        Err(ServiceError::Forbidden)
    ));
    assert!(matches!(
        create_document_service(
            &state,
            &anonymous,
            json!({ "content_type": "page", "folder": PUBLIC_FOLDER })
        )
        .await,
        Err(ServiceError::Forbidden)
    ));

    // FR-GRAPHQL-006: public links cannot be granted write access.
    grant_admin_relations(&state).await;
    let admin = admin_principal(UserId::new());
    let backend = ServerWorkspaceBackend {
        state: &state,
        principal: &admin,
    };
    assert!(matches!(
        backend
            .set_relation(SetRelationInput {
                subject_id: SubjectId::public(),
                object_type: "folder".to_string(),
                object_id: ObjectId::folder(PUBLIC_FOLDER),
                relation: "editor".to_string(),
            })
            .await,
        Err(WorkspaceError::Invalid { .. })
    ));
    assert!(
        backend
            .set_relation(SetRelationInput {
                subject_id: SubjectId::public(),
                object_type: "folder".to_string(),
                object_id: ObjectId::folder(PUBLIC_FOLDER),
                relation: "viewer".to_string(),
            })
            .await
            .is_ok()
    );

    // A legacy public owner tuple cannot let an anonymous principal
    // manage sharing.
    state
        .dependencies
        .access_repository
        .set_relation(
            &SubjectId::public(),
            "document",
            &page.id.to_string(),
            "owner",
        )
        .await
        .unwrap();
    let anonymous_backend = ServerWorkspaceBackend {
        state: &state,
        principal: &anonymous,
    };
    assert!(matches!(
        anonymous_backend
            .delete_relation(DeleteRelationInput {
                subject_id: SubjectId::user(UserId::new()),
                object_type: "document".to_string(),
                object_id: ObjectId::document(page.id),
            })
            .await,
        Err(WorkspaceError::Unauthorized)
    ));
}

#[tokio::test]
async fn document_owners_can_manage_sharing_without_admin() {
    let state = test_state();
    let author_id = UserId::new();
    let other_id = UserId::new();
    let author = member_principal(author_id);
    let other = member_principal(other_id);

    state
        .dependencies
        .access_repository
        .set_relation(
            &SubjectId::user(author_id),
            "folder",
            WORKSPACE_FOLDER,
            "editor",
        )
        .await
        .unwrap();

    let document = create_document_service(
        &state,
        &author,
        json!({
            "content_type": "page",
            "folder": WORKSPACE_FOLDER,
            "title": "Owned notes"
        }),
    )
    .await
    .unwrap();

    assert_eq!(
        document_access(&state, &author, &document).await.unwrap(),
        AccessLevel::Write
    );
    assert_eq!(
        document_access(&state, &other, &document).await.unwrap(),
        AccessLevel::None
    );

    let author_backend = ServerWorkspaceBackend {
        state: &state,
        principal: &author,
    };
    let other_backend = ServerWorkspaceBackend {
        state: &state,
        principal: &other,
    };

    // The owner can inspect and change sharing even though they are not an
    // admin. Everyone else still needs an admin.
    assert!(
        author_backend
            .object_relations("document", &document.id.to_string())
            .await
            .unwrap()
            .iter()
            .any(|relation| relation.relation == "owner")
    );
    assert!(matches!(
        other_backend
            .object_relations("document", &document.id.to_string())
            .await,
        Err(WorkspaceError::Unauthorized)
    ));

    author_backend
        .set_relation(SetRelationInput {
            subject_id: SubjectId::user(other_id),
            object_type: "document".to_string(),
            object_id: ObjectId::document(document.id),
            relation: "viewer".to_string(),
        })
        .await
        .unwrap();
    assert_eq!(
        document_access(&state, &other, &document).await.unwrap(),
        AccessLevel::Read
    );
    assert!(matches!(
        other_backend
            .set_relation(SetRelationInput {
                subject_id: SubjectId::user(other_id),
                object_type: "document".to_string(),
                object_id: ObjectId::document(document.id),
                relation: "editor".to_string(),
            })
            .await,
        Err(WorkspaceError::Unauthorized)
    ));

    author_backend
        .set_relation(SetRelationInput {
            subject_id: SubjectId::user(other_id),
            object_type: "document".to_string(),
            object_id: ObjectId::document(document.id),
            relation: "editor".to_string(),
        })
        .await
        .unwrap();
    assert_eq!(
        document_access(&state, &other, &document).await.unwrap(),
        AccessLevel::Write
    );
}

#[tokio::test]
async fn document_ownership_can_be_transferred_but_not_removed() {
    let state = test_state();
    grant_admin_relations(&state).await;
    let author_id = UserId::new();
    let author = member_principal(author_id);
    let admin = admin_principal(UserId::new());
    let user = test_user("new-owner".to_string(), "new-owner-password");
    state
        .dependencies
        .user_repository
        .create_user(&user)
        .await
        .unwrap();
    // The repository generated its own id; use the stored one.
    let target_id = user.id;
    let target = member_principal(target_id);
    state
        .dependencies
        .access_repository
        .set_relation(
            &SubjectId::user(author_id),
            "folder",
            WORKSPACE_FOLDER,
            "editor",
        )
        .await
        .unwrap();
    let document = create_document_service(
        &state,
        &author,
        json!({
            "content_type": "page",
            "folder": WORKSPACE_FOLDER,
            "title": "Owned page"
        }),
    )
    .await
    .unwrap();
    let admin_backend = ServerWorkspaceBackend {
        state: &state,
        principal: &admin,
    };
    let author_backend = ServerWorkspaceBackend {
        state: &state,
        principal: &author,
    };

    // An admin cannot demote the author's owner grant to viewer/editor.
    assert!(matches!(
        admin_backend
            .set_relation(SetRelationInput {
                subject_id: SubjectId::user(author_id),
                object_type: "document".to_string(),
                object_id: ObjectId::document(document.id),
                relation: "viewer".to_string(),
            })
            .await,
        Err(WorkspaceError::Unauthorized)
    ));
    // Or remove it altogether.
    assert!(matches!(
        admin_backend
            .delete_relation(DeleteRelationInput {
                subject_id: SubjectId::user(author_id),
                object_type: "document".to_string(),
                object_id: ObjectId::document(document.id),
            })
            .await,
        Err(WorkspaceError::Unauthorized)
    ));

    // The author can hand ownership to another existing user.
    author_backend
        .set_relation(SetRelationInput {
            subject_id: SubjectId::user(target_id),
            object_type: "document".to_string(),
            object_id: ObjectId::document(document.id),
            relation: "owner".to_string(),
        })
        .await
        .unwrap();
    let owners = state
        .dependencies
        .access_repository
        .list_object_relations("document", &document.id.to_string())
        .await
        .unwrap()
        .into_iter()
        .filter(|relation| relation.relation == "owner")
        .map(|relation| relation.subject_id)
        .collect::<Vec<_>>();
    assert_eq!(owners, vec![SubjectId::user(target_id)]);
    assert_eq!(
        document_access(&state, &target, &document).await.unwrap(),
        AccessLevel::Write
    );
}

/// Stores an update, as `actor`, that registers `member` among the members
/// the document tags.
async fn tag_member(state: &AppState, id: DocumentId, actor: UserId, member: UserId) {
    let loaded = state
        .dependencies
        .document_repository
        .load_document(id)
        .await
        .unwrap()
        .unwrap();
    let before = loaded.document().state_vector();
    let mut document = CrdtDocument::restore(&loaded.document().encode_state(), &[]).unwrap();
    document.set_mention(&member.to_string()).unwrap();
    state
        .dependencies
        .document_repository
        .append_update(id, actor, &document.encode_state_since(&before))
        .await
        .unwrap()
        .unwrap();
}

// FR-COLLAB-031, FR-PROFILE-005: the documents that tag a member are
// listed most recently tagged first, only those the caller may read and
// that are not in trash, a page at a time; GraphQL serves the same list.
#[tokio::test]
async fn a_profile_lists_the_documents_that_tag_a_member_and_the_caller_may_read() {
    let state = test_state();
    grant_admin_relations(&state).await;
    let member_id = UserId::new();
    let tagged = UserId::new();
    let member = member_principal(member_id);
    let page = |folder: &str, title: &str| json!({ "content_type": "page", "folder": folder, "title": title });
    let repository = &state.dependencies.document_repository;
    let first = repository
        .create_document(&page(READABLE_FOLDER, "First"))
        .await
        .unwrap();
    let hidden = repository
        .create_document(&page(HIDDEN_FOLDER, "Hidden"))
        .await
        .unwrap();
    let trashed = repository
        .create_document(&page(READABLE_FOLDER, "Trashed"))
        .await
        .unwrap();
    let latest = repository
        .create_document(&page(READABLE_FOLDER, "Latest"))
        .await
        .unwrap();
    let untagged = repository
        .create_document(&page(READABLE_FOLDER, "Untagged"))
        .await
        .unwrap();
    for document in [&first, &hidden, &trashed, &latest] {
        tag_member(&state, document.id, member_id, tagged).await;
    }
    // Another member tagged elsewhere is not listed for this one.
    tag_member(&state, untagged.id, member_id, UserId::new()).await;
    repository
        .delete_document(trashed.id, member_id)
        .await
        .unwrap();
    state
        .dependencies
        .access_repository
        .set_relation(
            &SubjectId::user(member_id),
            "folder",
            READABLE_FOLDER,
            "viewer",
        )
        .await
        .unwrap();
    let backend = ServerWorkspaceBackend {
        state: &state,
        principal: &member,
    };
    let query = |before: Option<String>, limit: u32| UserPageQuery {
        user_id: tagged,
        before,
        limit: Some(limit),
    };

    let all = backend.user_mentions(query(None, 50)).await.unwrap();
    assert_eq!(
        all.items
            .iter()
            .map(|entry| entry.document.id)
            .collect::<Vec<_>>(),
        [latest.id, first.id]
    );
    assert!(all.next_cursor.is_none());

    let one = backend.user_mentions(query(None, 1)).await.unwrap();
    assert_eq!(one.items.len(), 1);
    assert_eq!(one.items[0].document.id, latest.id);
    let rest = backend
        .user_mentions(query(one.next_cursor.clone(), 1))
        .await
        .unwrap();
    assert_eq!(rest.items[0].document.id, first.id);
    assert!(matches!(
        backend
            .user_mentions(query(Some("not a cursor".into()), 1))
            .await,
        Err(WorkspaceError::Invalid { .. })
    ));

    let response = execute_graphql(
        State(state.clone()),
        Some(Extension(AuthenticatedUser {
            user_id: member_id,
            username: "member".to_string(),
            groups: vec!["member".to_string()],
        })),
        Json(GraphqlRequest {
            query: format!(
                "{{ userMentions(userId: \"{tagged}\", limit: 10) {{ items {{ document {{ id }} mentionedAt }} nextCursor }} }}"
            ),
            variables: None,
            operation_name: None,
        }),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    let body: Value =
        serde_json::from_slice(&to_bytes(response.into_body(), usize::MAX).await.unwrap()).unwrap();
    let items = body["data"]["userMentions"]["items"].as_array().unwrap();
    assert_eq!(
        items
            .iter()
            .map(|item| item["document"]["id"].as_str().unwrap().to_string())
            .collect::<Vec<_>>(),
        [latest.id.to_string(), first.id.to_string()]
    );
    assert!(items[0]["mentionedAt"].as_str().is_some());
}

async fn comment_member(state: &AppState, id: DocumentId, actor: UserId, member: UserId) {
    let loaded = state
        .dependencies
        .document_repository
        .load_document(id)
        .await
        .unwrap()
        .unwrap();
    let before = loaded.document().state_vector();
    let mut document = CrdtDocument::restore(&loaded.document().encode_state(), &[]).unwrap();
    document.set_commenter(&member.to_string()).unwrap();
    state
        .dependencies
        .document_repository
        .append_update(id, actor, &document.encode_state_since(&before))
        .await
        .unwrap()
        .unwrap();
}

// FR-COLLAB-089, FR-PROFILE-007: the documents where a member has an active
// comment are listed most recently commented first, only those the caller may
// read and that are not in trash, a page at a time; GraphQL serves the same
// list.
#[tokio::test]
async fn a_profile_lists_the_documents_where_a_member_commented_and_the_caller_may_read() {
    let state = test_state();
    grant_admin_relations(&state).await;
    let member_id = UserId::new();
    let commenter = UserId::new();
    let member = member_principal(member_id);
    let page = |folder: &str, title: &str| json!({ "content_type": "page", "folder": folder, "title": title });
    let repository = &state.dependencies.document_repository;
    let first = repository
        .create_document(&page(READABLE_FOLDER, "First"))
        .await
        .unwrap();
    let hidden = repository
        .create_document(&page(HIDDEN_FOLDER, "Hidden"))
        .await
        .unwrap();
    let trashed = repository
        .create_document(&page(READABLE_FOLDER, "Trashed"))
        .await
        .unwrap();
    let latest = repository
        .create_document(&page(READABLE_FOLDER, "Latest"))
        .await
        .unwrap();
    let other = repository
        .create_document(&page(READABLE_FOLDER, "Other"))
        .await
        .unwrap();
    for document in [&first, &hidden, &trashed, &latest] {
        comment_member(&state, document.id, member_id, commenter).await;
    }
    // Another member commenting elsewhere is not listed for this one.
    comment_member(&state, other.id, member_id, UserId::new()).await;
    repository
        .delete_document(trashed.id, member_id)
        .await
        .unwrap();
    state
        .dependencies
        .access_repository
        .set_relation(
            &SubjectId::user(member_id),
            "folder",
            READABLE_FOLDER,
            "viewer",
        )
        .await
        .unwrap();
    let backend = ServerWorkspaceBackend {
        state: &state,
        principal: &member,
    };
    let query = |before: Option<String>, limit: u32| UserPageQuery {
        user_id: commenter,
        before,
        limit: Some(limit),
    };

    let all = backend.user_comments(query(None, 50)).await.unwrap();
    assert_eq!(
        all.items
            .iter()
            .map(|entry| entry.document.id)
            .collect::<Vec<_>>(),
        [latest.id, first.id]
    );
    assert!(all.next_cursor.is_none());

    let one = backend.user_comments(query(None, 1)).await.unwrap();
    assert_eq!(one.items.len(), 1);
    assert_eq!(one.items[0].document.id, latest.id);
    let rest = backend
        .user_comments(query(one.next_cursor.clone(), 1))
        .await
        .unwrap();
    assert_eq!(rest.items[0].document.id, first.id);
    assert!(matches!(
        backend
            .user_comments(query(Some("not a cursor".into()), 1))
            .await,
        Err(WorkspaceError::Invalid { .. })
    ));

    let response = execute_graphql(
        State(state.clone()),
        Some(Extension(AuthenticatedUser {
            user_id: member_id,
            username: "member".to_string(),
            groups: vec!["member".to_string()],
        })),
        Json(GraphqlRequest {
            query: format!(
                "{{ userComments(userId: \"{commenter}\", limit: 10) {{ items {{ document {{ id }} commentedAt }} nextCursor }} }}"
            ),
            variables: None,
            operation_name: None,
        }),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    let body: Value =
        serde_json::from_slice(&to_bytes(response.into_body(), usize::MAX).await.unwrap()).unwrap();
    let items = body["data"]["userComments"]["items"].as_array().unwrap();
    assert_eq!(
        items
            .iter()
            .map(|item| item["document"]["id"].as_str().unwrap().to_string())
            .collect::<Vec<_>>(),
        [latest.id.to_string(), first.id.to_string()]
    );
    assert!(items[0]["commentedAt"].as_str().is_some());

    // Invalid userId and invalid before cursor return GraphQL BAD_REQUEST.
    let bad_user = execute_graphql(
        State(state.clone()),
        Some(Extension(AuthenticatedUser {
            user_id: member_id,
            username: "member".to_string(),
            groups: vec!["member".to_string()],
        })),
        Json(GraphqlRequest {
            query: "{ userComments(userId: \"not-a-uuid\") { items { commentedAt } } }".to_string(),
            variables: None,
            operation_name: None,
        }),
    )
    .await;
    assert_eq!(bad_user.status(), StatusCode::OK);
    let bad_user_body: Value =
        serde_json::from_slice(&to_bytes(bad_user.into_body(), usize::MAX).await.unwrap()).unwrap();
    assert_eq!(
        bad_user_body["errors"][0]["extensions"]["code"],
        "BAD_REQUEST"
    );

    let bad_cursor = execute_graphql(
        State(state.clone()),
        Some(Extension(AuthenticatedUser {
            user_id: member_id,
            username: "member".to_string(),
            groups: vec!["member".to_string()],
        })),
        Json(GraphqlRequest {
            query: format!(
                "{{ userComments(userId: \"{commenter}\", before: \"bad-cursor\") {{ items {{ commentedAt }} }} }}"
            ),
            variables: None,
            operation_name: None,
        }),
    )
    .await;
    assert_eq!(bad_cursor.status(), StatusCode::OK);
    let bad_cursor_body: Value =
        serde_json::from_slice(&to_bytes(bad_cursor.into_body(), usize::MAX).await.unwrap())
            .unwrap();
    assert_eq!(
        bad_cursor_body["errors"][0]["extensions"]["code"],
        "BAD_REQUEST"
    );

    // An anonymous caller only sees publicly readable commented documents,
    // never private workspace ones.
    let public_doc = repository
        .create_document(&page(PUBLIC_FOLDER, "Public thread"))
        .await
        .unwrap();
    comment_member(&state, public_doc.id, member_id, commenter).await;
    state
        .dependencies
        .access_repository
        .set_relation(&SubjectId::public(), "folder", PUBLIC_FOLDER, "viewer")
        .await
        .unwrap();
    let anon_response = execute_graphql(
        State(state.clone()),
        None,
        Json(GraphqlRequest {
            query: format!(
                "{{ userComments(userId: \"{commenter}\", limit: 10) {{ items {{ document {{ id }} commentedAt }} }} }}"
            ),
            variables: None,
            operation_name: None,
        }),
    )
    .await;
    assert_eq!(anon_response.status(), StatusCode::OK);
    let anon_body: Value = serde_json::from_slice(
        &to_bytes(anon_response.into_body(), usize::MAX)
            .await
            .unwrap(),
    )
    .unwrap();
    let anon_items = anon_body["data"]["userComments"]["items"]
        .as_array()
        .unwrap();
    assert_eq!(
        anon_items
            .iter()
            .map(|item| item["document"]["id"].as_str().unwrap().to_string())
            .collect::<Vec<_>>(),
        [public_doc.id.to_string()]
    );
}

#[tokio::test]
async fn workspace_backend_filters_reads_and_requires_admin_for_relations() {
    let state = test_state();
    grant_admin_relations(&state).await;
    let member_id = UserId::new();
    let admin_id = UserId::new();
    let member = member_principal(member_id);
    let admin = admin_principal(admin_id);
    let readable = state
        .dependencies
        .document_repository
        .create_document(&json!({
            "content_type": "page",
            "folder": READABLE_FOLDER,
            "title": "Readable"
        }))
        .await
        .unwrap();
    let hidden = state
        .dependencies
        .document_repository
        .create_document(&json!({
            "content_type": "page",
            "folder": HIDDEN_FOLDER,
            "title": "Hidden"
        }))
        .await
        .unwrap();
    state
        .dependencies
        .access_repository
        .set_relation(
            &SubjectId::user(member_id),
            "folder",
            READABLE_FOLDER,
            "viewer",
        )
        .await
        .unwrap();

    let member_backend = ServerWorkspaceBackend {
        state: &state,
        principal: &member,
    };
    let admin_backend = ServerWorkspaceBackend {
        state: &state,
        principal: &admin,
    };
    let query = || DocumentsQuery {
        filter: DocumentFilter(BTreeMap::new()),
        before: None,
        limit: Some(50),
        trashed: false,
    };

    let visible = member_backend.documents(query()).await.unwrap();
    let visible_ids = visible
        .items
        .iter()
        .map(|document| document.id)
        .collect::<Vec<_>>();
    assert!(visible_ids.contains(&readable.id));
    assert!(!visible_ids.contains(&hidden.id));
    assert!(member_backend.document(hidden.id).await.unwrap().is_none());
    assert!(
        member_backend
            .document(readable.id)
            .await
            .unwrap()
            .is_some()
    );

    let all = admin_backend.documents(query()).await.unwrap();
    assert!(all.items.iter().any(|document| document.id == hidden.id));

    assert!(matches!(
        member_backend
            .set_relation(SetRelationInput {
                subject_id: SubjectId::user(member_id),
                object_type: "folder".to_string(),
                object_id: ObjectId::folder(HIDDEN_FOLDER),
                relation: "viewer".to_string(),
            })
            .await,
        Err(WorkspaceError::Unauthorized)
    ));
    assert_eq!(
        state
            .dependencies
            .access_repository
            .list_subject_relations(&SubjectId::user(member_id))
            .await
            .unwrap()
            .len(),
        1
    );
    assert!(matches!(
        member_backend
            .delete_relation(DeleteRelationInput {
                subject_id: SubjectId::user(member_id),
                object_type: "folder".to_string(),
                object_id: ObjectId::folder(READABLE_FOLDER),
            })
            .await,
        Err(WorkspaceError::Unauthorized)
    ));
    assert!(matches!(
        member_backend
            .object_relations("document", &readable.id.to_string())
            .await,
        Err(WorkspaceError::Unauthorized)
    ));

    admin_backend
        .set_relation(SetRelationInput {
            subject_id: SubjectId::user(member_id),
            object_type: "document".to_string(),
            object_id: ObjectId::document(readable.id),
            relation: "viewer".to_string(),
        })
        .await
        .unwrap();
    let relations = admin_backend
        .object_relations("document", &readable.id.to_string())
        .await
        .unwrap();
    assert!(
        relations
            .iter()
            .any(|relation| relation.subject_id == SubjectId::user(member_id))
    );

    // Malformed relation requests are rejected before touching storage.
    assert!(matches!(
        admin_backend
            .set_relation(SetRelationInput {
                subject_id: SubjectId::user(member_id),
                object_type: "user".to_string(),
                object_id: ObjectId::folder(HIDDEN_FOLDER),
                relation: "viewer".to_string(),
            })
            .await,
        Err(WorkspaceError::Invalid { .. })
    ));
    assert!(matches!(
        admin_backend
            .set_relation(SetRelationInput {
                subject_id: SubjectId::user(member_id),
                object_type: "folder".to_string(),
                object_id: ObjectId::folder(HIDDEN_FOLDER),
                relation: "owner".to_string(),
            })
            .await,
        Err(WorkspaceError::Invalid { .. })
    ));
}

// FR-GRAPHQL-020
#[tokio::test]
async fn folder_relations_reads_an_ancestor_chain_in_one_call() {
    let state = test_state();
    grant_admin_relations(&state).await;
    let member_id = UserId::new();
    let member = member_principal(member_id);
    let admin = admin_principal(UserId::new());
    state
        .dependencies
        .access_repository
        .set_relation(
            &SubjectId::user(member_id),
            "folder",
            PROJECTS_FOLDER,
            "viewer",
        )
        .await
        .unwrap();
    // A grant on the root of the chain, addressed to a group.
    state
        .dependencies
        .access_repository
        .set_relation(
            &SubjectId::group("member"),
            "folder",
            WORKSPACE_FOLDER,
            "viewer",
        )
        .await
        .unwrap();

    let admin_backend = ServerWorkspaceBackend {
        state: &state,
        principal: &admin,
    };
    let relations = admin_backend
        .folder_relations(&[WORKSPACE_FOLDER.to_string(), PROJECTS_FOLDER.to_string()])
        .await
        .unwrap();
    assert!(relations.iter().any(|relation| {
        relation.subject_id == SubjectId::user(member_id)
            && relation.object_id.as_str() == PROJECTS_FOLDER
            && relation.relation == "viewer"
    }));
    assert!(relations.iter().any(|relation| {
        relation.subject_id == SubjectId::group("member")
            && relation.object_id.as_str() == WORKSPACE_FOLDER
    }));

    let member_backend = ServerWorkspaceBackend {
        state: &state,
        principal: &member,
    };
    assert!(matches!(
        member_backend
            .folder_relations(&[WORKSPACE_FOLDER.to_string()])
            .await,
        Err(WorkspaceError::Unauthorized)
    ));
    assert!(matches!(
        admin_backend
            .folder_relations(&["workspace/projects".to_string()])
            .await,
        Err(WorkspaceError::Invalid { .. })
    ));
}

#[tokio::test]
async fn user_and_relation_endpoints_require_admin_privileges() {
    let state = test_state();
    grant_admin_relations(&state).await;
    let admin = test_user("admin".to_string(), "admin-password").with_groups(["admin"]);
    let member = test_user("bob".to_string(), "bob-password").with_groups(["member"]);
    for user in [&admin, &member] {
        state
            .dependencies
            .user_repository
            .create_user(user)
            .await
            .unwrap();
    }
    let admin_caller = authenticated(admin.id, "admin", "admin");
    let member_caller = authenticated(member.id, "bob", "member");

    let code_of = |body: &Value| {
        body["errors"]
            .as_array()
            .and_then(|errors| errors.first())
            .and_then(|error| error["extensions"]["code"].as_str())
            .map(str::to_string)
    };

    assert_eq!(
        code_of(&graphql_call(&state, None, "{ users { id } }".to_string()).await).as_deref(),
        Some("FORBIDDEN")
    );
    assert_eq!(
        code_of(
            &graphql_call(
                &state,
                None,
                r#"mutation { createUser(username: "eve", password: "password") { id } }"#
                    .to_string(),
            )
            .await
        )
        .as_deref(),
        Some("FORBIDDEN")
    );
    assert_eq!(
        code_of(
            &graphql_call(
                &state,
                None,
                format!("mutation {{ deleteUser(id: \"{}\") }}", member.id),
            )
            .await
        )
        .as_deref(),
        Some("FORBIDDEN")
    );

    // Members may read the workspace user directory (FR-GRAPHQL-030: workspace
    // members/admins only, while admins see all accounts per FR-GRAPHQL-032),
    // while user administration and invitations stay admin-only.
    let member_users = graphql_call(
        &state,
        member_caller.clone(),
        "{ users { id } }".to_string(),
    )
    .await;
    assert_eq!(code_of(&member_users), None);
    assert_eq!(member_users["data"]["users"].as_array().unwrap().len(), 1);
    assert_eq!(
        code_of(
            &graphql_call(
                &state,
                member_caller.clone(),
                "{ invitations { id } }".to_string()
            )
            .await
        )
        .as_deref(),
        Some("FORBIDDEN")
    );
    assert_eq!(
        code_of(
            &graphql_call(
                &state,
                member_caller.clone(),
                r#"mutation { createUser(username: "eve", password: "password") { id } }"#
                    .to_string(),
            )
            .await
        )
        .as_deref(),
        Some("FORBIDDEN")
    );
    assert_eq!(
        code_of(
            &graphql_call(
                &state,
                member_caller.clone(),
                format!("mutation {{ deleteUser(id: \"{}\") }}", member.id),
            )
            .await
        )
        .as_deref(),
        Some("FORBIDDEN")
    );
    assert_eq!(
        code_of(
            &graphql_call(
                &state,
                member_caller.clone(),
                format!(
                    "mutation {{ updateUser(id: \"{}\", username: \"root\") {{ id }} }}",
                    admin.id
                ),
            )
            .await
        )
        .as_deref(),
        Some("FORBIDDEN")
    );
    // Members may change their own password, but not their own groups.
    let self_pw = graphql_call(
        &state,
        member_caller.clone(),
        format!(
            "mutation {{ updateUser(id: \"{}\", password: \"new-password\") {{ id }} }}",
            member.id
        ),
    )
    .await;
    assert_eq!(code_of(&self_pw), None, "{self_pw}");
    assert_eq!(
        code_of(
            &graphql_call(
                &state,
                member_caller.clone(),
                format!(
                    "mutation {{ updateUser(id: \"{}\", groups: [\"admin\"]) {{ id }} }}",
                    member.id
                ),
            )
            .await
        )
        .as_deref(),
        Some("FORBIDDEN")
    );

    let admin_users =
        graphql_call(&state, admin_caller.clone(), "{ users { id } }".to_string()).await;
    assert_eq!(code_of(&admin_users), None);
    assert_eq!(admin_users["data"]["users"].as_array().unwrap().len(), 2);
    let created = graphql_call(
        &state,
        admin_caller.clone(),
        r#"mutation { createUser(username: "eve", password: "password") { id username } }"#
            .to_string(),
    )
    .await;
    assert_eq!(code_of(&created), None, "{created}");
    assert_eq!(created["data"]["createUser"]["username"], "eve");

    // GraphQL relation mutations follow the same admin-only rule.
    let denied = graphql_call(
            &state,
            member_caller.clone(),
            format!(
                "mutation {{ setRelation(subjectId: \"{}\", objectType: \"folder\", objectId: \"{}\", relation: \"viewer\") }}",
                member.id, HIDDEN_FOLDER
            ),
        )
        .await;
    assert!(denied["data"]["setRelation"].is_null());
    assert_eq!(
        denied["errors"][0]["message"],
        json!("You do not have access to this data.")
    );
    assert_eq!(
        denied["errors"][0]["extensions"]["code"],
        json!("FORBIDDEN")
    );

    let denied = graphql_call(
            &state,
            member_caller.clone(),
            format!(
                "{{ objectRelations(objectType: \"folder\", objectId: \"{WORKSPACE_FOLDER}\") {{ relation }} }}"
            ),
        )
        .await;
    assert_eq!(
        denied["errors"][0]["message"],
        json!("You do not have access to this data.")
    );

    let allowed = graphql_call(
            &state,
            admin_caller.clone(),
            format!(
                "mutation {{ setRelation(subjectId: \"{}\", objectType: \"folder\", objectId: \"{}\", relation: \"viewer\") }}",
                member.id, HIDDEN_FOLDER
            ),
        )
        .await;
    assert_eq!(allowed["data"]["setRelation"], json!(true));
    assert!(allowed["errors"].as_array().unwrap().is_empty());

    let allowed = graphql_call(
            &state,
            admin_caller,
            format!(
                "{{ objectRelations(objectType: \"folder\", objectId: \"{HIDDEN_FOLDER}\") {{ relation }} }}"
            ),
        )
        .await;
    assert!(allowed["errors"].as_array().unwrap().is_empty());
    assert_eq!(
        allowed["data"]["objectRelations"][0]["relation"],
        json!("viewer")
    );
}

// FR-WORKSPACE-005, FR-WORKSPACE-007, FR-GRAPHQL-005: folder relation keys are
// trimmed before storage and lookup, malformed/empty/over-deep keys are
// rejected across set, delete, and read operations.
#[tokio::test]
async fn folder_relation_keys_are_normalized_and_validated() {
    let state = test_state();
    grant_admin_relations(&state).await;
    let admin = admin_principal(UserId::new());
    let member_id = UserId::new();
    let backend = ServerWorkspaceBackend {
        state: &state,
        principal: &admin,
    };

    // Slashed folder key is stored trimmed and visible under canonical lookup.
    let slashed = format!("/{PROJECTS_FOLDER}/");
    backend
        .set_relation(SetRelationInput {
            subject_id: SubjectId::user(member_id),
            object_type: "folder".to_string(),
            object_id: ObjectId::folder(&slashed),
            relation: "viewer".to_string(),
        })
        .await
        .unwrap();
    assert_eq!(
        state
            .dependencies
            .access_repository
            .get_relation(&SubjectId::user(member_id), "folder", PROJECTS_FOLDER)
            .await
            .unwrap()
            .as_deref(),
        Some("viewer")
    );
    assert!(
        state
            .dependencies
            .access_repository
            .get_relation(&SubjectId::user(member_id), "folder", &slashed)
            .await
            .unwrap()
            .is_none()
    );

    // `object_relations` and `folder_relations` find the grant using either
    // canonical or slashed spelling.
    let via_canonical = backend
        .object_relations("folder", PROJECTS_FOLDER)
        .await
        .unwrap();
    let via_slashed = backend.object_relations("folder", &slashed).await.unwrap();
    let via_chain = backend
        .folder_relations(std::slice::from_ref(&slashed))
        .await
        .unwrap();
    assert_eq!(via_canonical.len(), 1);
    assert_eq!(via_slashed.len(), 1);
    assert_eq!(via_chain.len(), 1);
    assert_eq!(via_canonical[0].object_id.as_str(), PROJECTS_FOLDER);

    // `delete_relation` normalizes folder keys and rejects invalid/empty ones.
    backend
        .delete_relation(DeleteRelationInput {
            subject_id: SubjectId::user(member_id),
            object_type: "folder".to_string(),
            object_id: ObjectId::folder(&slashed),
        })
        .await
        .unwrap();
    assert!(
        state
            .dependencies
            .access_repository
            .get_relation(&SubjectId::user(member_id), "folder", PROJECTS_FOLDER)
            .await
            .unwrap()
            .is_none()
    );

    let mut deep_segments = vec![WORKSPACE_FOLDER.to_string()];
    for _ in 0..crate::auth::MAX_ANCESTORS {
        deep_segments.push(DocumentId::new().to_string());
    }
    let too_deep = deep_segments.join("/");
    for bad in ["", "   ", "workspace/projects", &too_deep] {
        assert!(matches!(
            backend
                .delete_relation(DeleteRelationInput {
                    subject_id: SubjectId::user(member_id),
                    object_type: "folder".to_string(),
                    object_id: ObjectId::folder(bad),
                })
                .await,
            Err(WorkspaceError::Invalid { .. })
        ));
        assert!(matches!(
            backend
                .set_relation(SetRelationInput {
                    subject_id: SubjectId::user(member_id),
                    object_type: "folder".to_string(),
                    object_id: ObjectId::folder(bad),
                    relation: "viewer".to_string(),
                })
                .await,
            Err(WorkspaceError::Invalid { .. })
        ));
    }
    assert!(matches!(
        backend.folder_relations(&[too_deep]).await,
        Err(WorkspaceError::Invalid { .. })
    ));
}

// FR-GRAPHQL-050, FR-ACCESS-006: `applyRelationChanges` coalesces subject
// broadcasts and role relation updates skip offline users without listeners.
#[tokio::test]
async fn relation_broadcasts_coalesce_and_skip_offline_role_members() {
    let server = TestServer::start().await;
    let (bob_id, bob_token) = server.session("bob", "member").await;
    let (_offline_id, _) = server.session("charlie", "member").await;
    let (admin_id, _) = server.session("admin", "admin").await;
    let doc1 = server
        .document(json!({ "content_type": "page", "folder": PROJECTS_FOLDER }))
        .await;
    let doc2 = server
        .document(json!({ "content_type": "page", "folder": PROJECTS_FOLDER }))
        .await;

    let mut socket = server.connect(&bob_token).await;
    consume_initial_access(&mut socket).await;

    let admin_caller = Some(Extension(AuthenticatedUser {
        user_id: admin_id,
        username: "admin".to_string(),
        groups: vec!["admin".to_string()],
    }));
    let before_reads = server.access.subject_reads();
    let response = graphql_call(
        &server.state,
        admin_caller.clone(),
        format!(
            "mutation {{ applyRelationChanges(changes: [\
                {{subjectId: \"{bob_id}\", objectType: \"document\", objectId: \"{}\", relation: \"viewer\"}},\
                {{subjectId: \"{bob_id}\", objectType: \"document\", objectId: \"{}\", relation: \"editor\"}}\
            ]) }}",
            doc1.id, doc2.id
        ),
    )
    .await;
    assert_eq!(response["data"]["applyRelationChanges"], json!(true));
    // Two changes for Bob produce one coalesced `access_changed` snapshot.
    let snapshot = next_text_of_type(&mut socket, "access_changed").await;
    assert_eq!(snapshot["relations"].as_array().unwrap().len(), 2);
    assert_eq!(server.access.subject_reads() - before_reads, 1);

    // A group grant queries grants once for connected group members (skipping
    // offline Charlie).
    let before_group_reads = server.access.subject_reads();
    let response = graphql_call(
        &server.state,
        admin_caller,
        format!(
            "mutation {{ setRelation(subjectId: \"group:member\", objectType: \"folder\", objectId: \"{PROJECTS_FOLDER}\", relation: \"viewer\") }}"
        ),
    )
    .await;
    assert_eq!(response["data"]["setRelation"], json!(true));
    let group_snapshot = next_text_of_type(&mut socket, "access_changed").await;
    assert_eq!(group_snapshot["relations"].as_array().unwrap().len(), 3);
    assert_eq!(server.access.subject_reads() - before_group_reads, 1);
}

// FR-ACCESS-003, FR-GRAPHQL-004: atomic repository operations prevent demoting
// or deleting an owner and return the previous owner on transfer.
#[tokio::test]
async fn atomic_owner_protection_blocks_demotion_and_deletion() {
    let state = test_state();
    let owner = SubjectId::user(UserId::new());
    let next_owner = SubjectId::user(UserId::new());
    let doc_id = DocumentId::new().to_string();
    let repo = state.dependencies.access_repository.as_ref();

    repo.set_relation(&owner, "document", &doc_id, "owner")
        .await
        .unwrap();
    assert!(
        !repo
            .set_non_owner_relation(&owner, "document", &doc_id, "viewer")
            .await
            .unwrap()
    );
    assert_eq!(
        repo.delete_non_owner_relation(&owner, "document", &doc_id)
            .await
            .unwrap(),
        crate::ports::repository::DeleteRelationOutcome::ProtectedOwner
    );
    assert_eq!(
        repo.get_relation(&owner, "document", &doc_id)
            .await
            .unwrap()
            .as_deref(),
        Some("owner")
    );

    let previous = repo
        .transfer_owner("document", &doc_id, &next_owner)
        .await
        .unwrap();
    assert_eq!(previous, vec![owner.clone()]);
    assert!(
        repo.set_non_owner_relation(&owner, "document", &doc_id, "viewer")
            .await
            .unwrap()
    );
    assert_eq!(
        repo.delete_non_owner_relation(&owner, "document", &doc_id)
            .await
            .unwrap(),
        crate::ports::repository::DeleteRelationOutcome::Deleted
    );
    assert_eq!(
        repo.delete_non_owner_relation(&owner, "document", &doc_id)
            .await
            .unwrap(),
        crate::ports::repository::DeleteRelationOutcome::NotFound
    );
}

#[tokio::test]
async fn graphql_memoizes_effective_relations_per_request_and_invalidates_on_mutation() {
    let server = TestServer::start().await;
    let (bob_id, _) = server.session("bob", "member").await;
    let doc1 = server
        .document(json!({ "content_type": "page", "folder": PROJECTS_FOLDER }))
        .await;
    let doc2 = server
        .document(json!({ "content_type": "page", "folder": PROJECTS_FOLDER }))
        .await;
    server
        .grant(
            &SubjectId::user(bob_id),
            "document",
            &doc1.id.to_string(),
            "viewer",
        )
        .await;
    server
        .grant(
            &SubjectId::user(bob_id),
            "document",
            &doc2.id.to_string(),
            "owner",
        )
        .await;

    let bob_caller = Some(Extension(AuthenticatedUser {
        user_id: bob_id,
        username: "bob".to_string(),
        groups: vec!["member".to_string()],
    }));

    // Multi-field GraphQL query sharing one request principal coalesces
    // `effective_relations` into a single `list_subjects_relations` read.
    let before = server.access.subject_reads();
    let response = graphql_call(
        &server.state,
        bob_caller.clone(),
        format!(
            "query {{ \
                documents {{ items {{ id }} }} \
                relations {{ objectId relation }} \
                d1: document(id: \"{}\") {{ id }} \
                d2: document(id: \"{}\") {{ id }} \
            }}",
            doc1.id, doc2.id
        ),
    )
    .await;
    assert_eq!(response["errors"], json!([]));
    assert_eq!(
        response["data"]["documents"]["items"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    assert_eq!(response["data"]["relations"].as_array().unwrap().len(), 2);
    assert_eq!(
        server.access.subject_reads() - before,
        1,
        "all four query fields should share one memoized relation load"
    );

    // A principal with per-request memoization drops cached relations after a
    // mutation, so subsequent reads observe newly created or revoked grants.
    let principal = member_principal(bob_id).with_relations_memo();
    let before_memo = server.access.subject_reads();
    let first = crate::controller::access::effective_relations(&server.state, &principal)
        .await
        .unwrap();
    let second = crate::controller::access::effective_relations(&server.state, &principal)
        .await
        .unwrap();
    assert_eq!(first.len(), 2);
    assert_eq!(second.len(), 2);
    assert_eq!(server.access.subject_reads() - before_memo, 1);

    let backend = ServerWorkspaceBackend {
        state: &server.state,
        principal: &principal,
    };
    backend
        .set_relation(SetRelationInput {
            subject_id: SubjectId::user(bob_id),
            object_type: "document".to_string(),
            object_id: doc2.id.to_string().into(),
            relation: "viewer".to_string(),
        })
        .await
        .unwrap_err();
    // Creating a new document writes an owner relation and invalidates the memo.
    let created = crate::services::documents::create_document_with_id_service(
        &server.state,
        &principal,
        json!({ "content_type": "page", "parent": doc2.id.to_string() }),
        None,
    )
    .await
    .unwrap();
    let after_create = crate::controller::access::effective_relations(&server.state, &principal)
        .await
        .unwrap();
    assert!(
        after_create
            .iter()
            .any(|relation| relation.object_id.as_str() == created.id.to_string()),
        "invalidated memo should reflect newly created owner grant"
    );
    assert_eq!(server.access.subject_reads() - before_memo, 2);
}

// FR-ACCESS-017, FR-ACCESS-018, FR-ACCESS-019, FR-GRAPHQL-002, FR-GRAPHQL-006,
// FR-GRAPHQL-007, FR-GRAPHQL-027, FR-GRAPHQL-028, FR-GRAPHQL-052, FR-GRAPHQL-053
#[tokio::test]
async fn private_documents_revocation_and_inherited_relations_enforce_dr0103() {
    let state = test_state();
    grant_admin_relations(&state).await;

    let owner_id = UserId::new();
    let member_id = UserId::new();
    let admin_id = UserId::new();
    let owner = member_principal(owner_id);
    let member = member_principal(member_id);
    let admin = admin_principal(admin_id);
    let anonymous = AccessPrincipal::public();

    // Seed workspace grants matching a normal workspace: members view root,
    // owner can edit PROJECTS_FOLDER, and public links can view PROJECTS_FOLDER.
    for (subject, folder, rel) in [
        (SubjectId::user(owner_id), WORKSPACE_FOLDER, "viewer"),
        (SubjectId::user(member_id), WORKSPACE_FOLDER, "viewer"),
        (SubjectId::user(owner_id), PROJECTS_FOLDER, "editor"),
        (SubjectId::public(), PROJECTS_FOLDER, "viewer"),
    ] {
        state
            .dependencies
            .access_repository
            .set_relation(&subject, "folder", folder, rel)
            .await
            .unwrap();
    }

    let doc = create_document_service(
        &state,
        &owner,
        json!({
            "content_type": "page",
            "folder": PROJECTS_FOLDER,
            "title": "Secret plan"
        }),
    )
    .await
    .unwrap();

    let owner_backend = ServerWorkspaceBackend {
        state: &state,
        principal: &owner,
    };
    let member_backend = ServerWorkspaceBackend {
        state: &state,
        principal: &member,
    };
    let admin_backend = ServerWorkspaceBackend {
        state: &state,
        principal: &admin,
    };
    let anon_backend = ServerWorkspaceBackend {
        state: &state,
        principal: &anonymous,
    };

    // Before making the document private, member, admin, and anonymous can read it.
    assert!(member_backend.document(doc.id).await.unwrap().is_some());
    assert!(admin_backend.document(doc.id).await.unwrap().is_some());
    assert!(anon_backend.document(doc.id).await.unwrap().is_some());

    // FR-GRAPHQL-027, FR-GRAPHQL-028: non-admin document owner can query
    // `inheritedRelations` (including reachable `group:admin`), while
    // `folderRelations` stays admin-only.
    let owner_caller = Some(Extension(AuthenticatedUser {
        user_id: owner_id,
        username: "owner".to_string(),
        groups: vec!["member".to_string()],
    }));
    let member_caller = Some(Extension(AuthenticatedUser {
        user_id: member_id,
        username: "member".to_string(),
        groups: vec!["member".to_string()],
    }));
    let admin_caller = Some(Extension(AuthenticatedUser {
        user_id: admin_id,
        username: "admin".to_string(),
        groups: vec!["admin".to_string()],
    }));

    let inherited_res = graphql_call(
        &state,
        owner_caller.clone(),
        format!(
            "{{ inheritedRelations(objectType: \"document\", objectId: \"{}\") {{ subjectId objectType objectId relation }} }}",
            doc.id
        ),
    )
    .await;
    assert_eq!(inherited_res["errors"], json!([]));
    let inherited = inherited_res["data"]["inheritedRelations"]
        .as_array()
        .unwrap();
    assert!(inherited.iter().any(|row| {
        row["subjectId"] == json!(member_id.to_string())
            && row["objectId"] == json!(WORKSPACE_FOLDER)
            && row["relation"] == json!("viewer")
    }));
    assert!(inherited.iter().any(|row| {
        row["subjectId"] == json!("group:admin")
            && row["objectId"] == json!(WORKSPACE_FOLDER)
            && row["relation"] == json!("editor")
    }));
    assert!(inherited.iter().any(|row| {
        row["subjectId"] == json!("*")
            && row["objectId"] == json!(PROJECTS_FOLDER)
            && row["relation"] == json!("viewer")
    }));

    // Non-admin owner still cannot call `folderRelations`.
    let denied_folders = graphql_call(
        &state,
        owner_caller.clone(),
        format!("{{ folderRelations(keys: [\"{WORKSPACE_FOLDER}\"]) {{ subjectId relation }} }}"),
    )
    .await;
    assert_eq!(
        denied_folders["errors"][0]["extensions"]["code"],
        json!("FORBIDDEN")
    );
    // Non-owner member cannot call `inheritedRelations`.
    let denied_inherited = graphql_call(
        &state,
        member_caller.clone(),
        format!(
            "{{ inheritedRelations(objectType: \"document\", objectId: \"{}\") {{ subjectId }} }}",
            doc.id
        ),
    )
    .await;
    assert_eq!(
        denied_inherited["errors"][0]["extensions"]["code"],
        json!("FORBIDDEN")
    );

    // Validation: `inherit` rejects non-`none` and `WORKSPACE_FOLDER` rejects `inherit = none`.
    assert!(matches!(
        owner_backend
            .set_relation(SetRelationInput {
                subject_id: SubjectId::inherit(),
                object_type: "document".to_string(),
                object_id: ObjectId::document(doc.id),
                relation: "viewer".to_string(),
            })
            .await,
        Err(WorkspaceError::Invalid { .. })
    ));
    assert!(matches!(
        admin_backend
            .set_relation(SetRelationInput {
                subject_id: SubjectId::inherit(),
                object_type: "folder".to_string(),
                object_id: ObjectId::folder(WORKSPACE_FOLDER),
                relation: "none".to_string(),
            })
            .await,
        Err(WorkspaceError::Invalid { .. })
    ));
    // Owner cannot be revoked with `none`.
    assert!(matches!(
        owner_backend
            .set_relation(SetRelationInput {
                subject_id: SubjectId::user(owner_id),
                object_type: "document".to_string(),
                object_id: ObjectId::document(doc.id),
                relation: "none".to_string(),
            })
            .await,
        Err(WorkspaceError::Unauthorized)
    ));
    // Public `*` rejects `editor` and accepts `none`.
    assert!(matches!(
        owner_backend
            .set_relation(SetRelationInput {
                subject_id: SubjectId::public(),
                object_type: "document".to_string(),
                object_id: ObjectId::document(doc.id),
                relation: "editor".to_string(),
            })
            .await,
        Err(WorkspaceError::Invalid { .. })
    ));

    // FR-ACCESS-017, FR-ACCESS-019, FR-GRAPHQL-002: owner makes document
    // private (`inherit = none`), hiding it from members, public, and admins.
    owner_backend
        .set_relation(SetRelationInput {
            subject_id: SubjectId::inherit(),
            object_type: "document".to_string(),
            object_id: ObjectId::document(doc.id),
            relation: "none".to_string(),
        })
        .await
        .unwrap();

    assert!(owner_backend.document(doc.id).await.unwrap().is_some());
    assert!(member_backend.document(doc.id).await.unwrap().is_none());
    assert!(admin_backend.document(doc.id).await.unwrap().is_none());
    assert!(anon_backend.document(doc.id).await.unwrap().is_none());

    let list_query = || DocumentsQuery {
        filter: DocumentFilter(BTreeMap::new()),
        before: None,
        limit: Some(50),
        trashed: false,
    };
    assert!(
        !admin_backend
            .documents(list_query())
            .await
            .unwrap()
            .items
            .iter()
            .any(|item| item.id == doc.id)
    );
    assert!(
        !member_backend
            .documents(list_query())
            .await
            .unwrap()
            .items
            .iter()
            .any(|item| item.id == doc.id)
    );

    // Excluded admin cannot inspect or mutate sharing on the private document.
    assert!(matches!(
        admin_backend
            .object_relations("document", &doc.id.to_string())
            .await,
        Err(WorkspaceError::Unauthorized)
    ));
    assert!(matches!(
        admin_backend
            .inherited_relations("document", &doc.id.to_string())
            .await,
        Err(WorkspaceError::Unauthorized)
    ));
    assert!(matches!(
        admin_backend
            .set_relation(SetRelationInput {
                subject_id: SubjectId::user(admin_id),
                object_type: "document".to_string(),
                object_id: ObjectId::document(doc.id),
                relation: "editor".to_string(),
            })
            .await,
        Err(WorkspaceError::Unauthorized)
    ));

    // FR-ACCESS-019: `relations()` includes `inherit = none` for the owner
    // (direct positive grant) and NEVER discloses `doc.id` to unauthorized users.
    let owner_rels = owner_backend.relations().await.unwrap();
    assert!(owner_rels.iter().any(|rel| {
        rel.subject_id == SubjectId::inherit()
            && rel.object_id.as_str() == doc.id.to_string()
            && rel.relation == "none"
    }));
    for unauthorized in [&member_backend, &admin_backend, &anon_backend] {
        let rels = unauthorized.relations().await.unwrap();
        assert!(
            rels.iter()
                .all(|rel| rel.object_id.as_str() != doc.id.to_string()),
            "private document id must not leak in unauthorized relation snapshots"
        );
    }

    // Cloning a private document mirrors `inherit = none` so the clone stays private.
    let cloned = crate::services::documents::clone_document_service(
        &state,
        &owner,
        doc.id,
        json!({ "folder": PROJECTS_FOLDER, "title": "Secret clone" }),
    )
    .await
    .unwrap();
    assert!(owner_backend.document(cloned.id).await.unwrap().is_some());
    assert!(admin_backend.document(cloned.id).await.unwrap().is_none());
    assert!(member_backend.document(cloned.id).await.unwrap().is_none());

    // FR-ACCESS-018, FR-GRAPHQL-052, FR-GRAPHQL-053: restore inheritance and
    // apply per-subject revokes/downgrades in one `applyRelationChanges` batch.
    let batch_res = graphql_call(
        &state,
        owner_caller.clone(),
        format!(
            "mutation {{ applyRelationChanges(changes: [\
                {{subjectId: \"inherit\", objectType: \"document\", objectId: \"{}\", relation: null}},\
                {{subjectId: \"{member_id}\", objectType: \"document\", objectId: \"{}\", relation: \"none\"}},\
                {{subjectId: \"{admin_id}\", objectType: \"document\", objectId: \"{}\", relation: \"viewer\"}},\
                {{subjectId: \"*\", objectType: \"document\", objectId: \"{}\", relation: \"none\"}}\
            ]) }}",
            doc.id, doc.id, doc.id, doc.id
        ),
    )
    .await;
    assert_eq!(batch_res["errors"], json!([]));
    assert_eq!(batch_res["data"]["applyRelationChanges"], json!(true));

    assert!(member_backend.document(doc.id).await.unwrap().is_none());
    assert!(anon_backend.document(doc.id).await.unwrap().is_none());
    // Admin downgraded to `viewer` can read the document, cannot write, and
    // cannot manage its relations (`FR-GRAPHQL-002`).
    assert_eq!(
        document_access(&state, &admin, &doc).await.unwrap(),
        AccessLevel::Read
    );
    assert!(matches!(
        admin_backend
            .object_relations("document", &doc.id.to_string())
            .await,
        Err(WorkspaceError::Unauthorized)
    ));

    // Subfolder `inherit = none` stops inheritance from `WORKSPACE_FOLDER`
    // (including for admins and `can_create_in_folder`), and `inheritedRelations`
    // on a child subfolder reflects the cut.
    let sub_doc = state
        .dependencies
        .document_repository
        .create_document(&json!({
            "content_type": "page",
            "folder": PROJECTS_ARCHIVE_FOLDER,
            "title": "Archived"
        }))
        .await
        .unwrap();
    admin_backend
        .set_relation(SetRelationInput {
            subject_id: SubjectId::inherit(),
            object_type: "folder".to_string(),
            object_id: ObjectId::folder(PROJECTS_FOLDER),
            relation: "none".to_string(),
        })
        .await
        .unwrap();
    assert!(member_backend.document(sub_doc.id).await.unwrap().is_none());
    assert!(admin_backend.document(sub_doc.id).await.unwrap().is_none());
    let archive_inherited = graphql_call(
        &state,
        admin_caller.clone(),
        format!(
            "{{ inheritedRelations(objectType: \"folder\", objectId: \"{PROJECTS_ARCHIVE_FOLDER}\") {{ subjectId objectId relation }} }}"
        ),
    )
    .await;
    assert_eq!(archive_inherited["errors"], json!([]));
    let archive_rows = archive_inherited["data"]["inheritedRelations"]
        .as_array()
        .unwrap();
    // Only `PROJECTS_FOLDER` grants survive (`owner` editor and `*` viewer);
    // `WORKSPACE_FOLDER` grants (`member`, `group:admin`) were cut off.
    assert!(
        archive_rows
            .iter()
            .all(|row| row["objectId"] == json!(PROJECTS_FOLDER))
    );
    assert!(
        archive_rows
            .iter()
            .all(|row| row["subjectId"] != json!("group:admin"))
    );

    // `WORKSPACE_FOLDER` itself has no parent folder, so `inheritedRelations` is empty.
    let root_inherited = graphql_call(
        &state,
        admin_caller,
        format!(
            "{{ inheritedRelations(objectType: \"folder\", objectId: \"{WORKSPACE_FOLDER}\") {{ subjectId }} }}"
        ),
    )
    .await;
    assert_eq!(root_inherited["errors"], json!([]));
    assert_eq!(root_inherited["data"]["inheritedRelations"], json!([]));

    // FR-GRAPHQL-007 & UUID canonicalization: uppercase WORKSPACE_FOLDER is
    // still rejected for `inherit = none`, and uppercase document UUIDs store
    // canonical lowercase rows that enforce `inherit = none` and owner guards.
    assert!(matches!(
        admin_backend
            .set_relation(SetRelationInput {
                subject_id: SubjectId::inherit(),
                object_type: "folder".to_string(),
                object_id: ObjectId::folder(&WORKSPACE_FOLDER.to_uppercase()),
                relation: "none".to_string(),
            })
            .await,
        Err(WorkspaceError::Invalid { .. })
    ));
    // Grant owner write access on WORKSPACE_FOLDER so owner can create/clone there.
    state
        .dependencies
        .access_repository
        .set_relation(
            &SubjectId::user(owner_id),
            "folder",
            WORKSPACE_FOLDER,
            "editor",
        )
        .await
        .unwrap();
    let upper_doc = create_document_service(
        &state,
        &owner,
        json!({
            "content_type": "page",
            "folder": WORKSPACE_FOLDER,
            "title": "Uppercase UUID check"
        }),
    )
    .await
    .unwrap();
    let upper_id = upper_doc.id.to_string().to_uppercase();
    assert!(matches!(
        owner_backend
            .set_relation(SetRelationInput {
                subject_id: SubjectId::user(owner_id),
                object_type: "document".to_string(),
                object_id: ObjectId::folder(&upper_id),
                relation: "none".to_string(),
            })
            .await,
        Err(WorkspaceError::Unauthorized)
    ));
    owner_backend
        .set_relation(SetRelationInput {
            subject_id: SubjectId::inherit(),
            object_type: "document".to_string(),
            object_id: ObjectId::folder(&upper_id),
            relation: "none".to_string(),
        })
        .await
        .unwrap();
    assert!(
        admin_backend
            .document(upper_doc.id)
            .await
            .unwrap()
            .is_none()
    );
    assert!(
        member_backend
            .document(upper_doc.id)
            .await
            .unwrap()
            .is_none()
    );

    // FR-ACCESS-017: creating or moving a page into a private (`inherit = none`)
    // subfolder is denied for an admin without a direct folder grant, and blobs
    // referencing a private page are hidden from unauthorized readers.
    assert!(matches!(
        create_document_service(
            &state,
            &admin,
            json!({
                "content_type": "page",
                "folder": PROJECTS_ARCHIVE_FOLDER,
                "title": "Blocked create"
            }),
        )
        .await,
        Err(ServiceError::Forbidden)
    ));
    let movable = create_document_service(
        &state,
        &admin,
        json!({
            "content_type": "page",
            "folder": WORKSPACE_FOLDER,
            "title": "Movable"
        }),
    )
    .await
    .unwrap();
    assert!(matches!(
        update_document_properties_service(
            &state,
            &admin,
            movable.id,
            json!({ "folder": PROJECTS_ARCHIVE_FOLDER }),
        )
        .await,
        Err(ServiceError::Forbidden)
    ));
    let blob_ref = state
        .dependencies
        .document_repository
        .create_document(&json!({
            "content_type": "blob",
            "referrers": [upper_doc.id.to_string()],
            "state": "stored",
            "path": "blobs/test.png"
        }))
        .await
        .unwrap();
    assert_eq!(
        document_access(&state, &owner, &blob_ref).await.unwrap(),
        AccessLevel::Read
    );
    assert_eq!(
        document_access(&state, &admin, &blob_ref).await.unwrap(),
        AccessLevel::None
    );

    // Batch clone & replay (`apply_document_batch_service`) mirrors `inherit = none`
    // atomically and preserves privacy on replay (`FR-ACCESS-017`, `FR-SYNC-014`).
    let batch_clone_id = DocumentId::new();
    let make_batch_ops = || {
        vec![crate::services::documents::DocumentBatchOperation {
            id: batch_clone_id,
            source_id: Some(upper_doc.id),
            properties: json!({ "folder": WORKSPACE_FOLDER, "title": "Batch private clone" }),
            update: None,
        }]
    };
    let batched =
        crate::services::documents::apply_document_batch_service(&state, &owner, make_batch_ops())
            .await
            .unwrap();
    assert_eq!(batched[0].id, batch_clone_id);
    assert!(
        owner_backend
            .document(batch_clone_id)
            .await
            .unwrap()
            .is_some()
    );
    assert!(
        admin_backend
            .document(batch_clone_id)
            .await
            .unwrap()
            .is_none()
    );
    // Idempotent replay succeeds for the owner and keeps the clone private.
    let replayed =
        crate::services::documents::apply_document_batch_service(&state, &owner, make_batch_ops())
            .await
            .unwrap();
    assert_eq!(replayed[0].id, batch_clone_id);
    assert!(
        admin_backend
            .document(batch_clone_id)
            .await
            .unwrap()
            .is_none()
    );
}

// FR-GRAPHQL-032, FR-GRAPHQL-034, FR-GRAPHQL-035, FR-GRAPHQL-036,
// FR-GRAPHQL-037, FR-GRAPHQL-038, FR-GRAPHQL-057, FR-THEME-023,
// FR-PLUGIN-108, FR-BLOB-041, FR-AUTO-311: server GraphQL parity for users,
// groups, themes, appearance, plugin catalog, document automations, and blob
// references.
#[tokio::test]
async fn graphql_parity_directories_themes_plugins_automations_and_blobs() {
    use std::collections::BTreeMap as StdBTreeMap;

    use crate::{
        adapters::memory::themes::InMemoryThemeRepository,
        ports::themes::{NewThemeInstallation, ThemeRepository},
        services::{plugins::tests::FakeTransport, themes::Themes},
    };
    use planrs_themes::{ThemeManifest, ThemeSchemes, ThemeVariant, ThemeVariants};

    let documents = Arc::new(InMemoryDocumentRepository::default());
    let users_repo = Arc::new(InMemoryUserRepository::new());
    let access_repo = Arc::new(InMemoryAccessRepository::sharing(&users_repo));
    let themes_repo = Arc::new(InMemoryThemeRepository::new());
    let themes_service = Arc::new(Themes::new(
        themes_repo.clone(),
        Arc::new(FakeTransport::default()),
        false,
    ));
    let state = Arc::new(AppState::new(Dependencies {
        user_repository: users_repo.clone(),
        document_repository: documents.clone(),
        session_repository: Arc::new(InMemorySessionRepository::with_users(users_repo.clone())),
        access_repository: access_repo.clone(),
        onboarding_repository: Arc::new(InMemoryOnboardingRepository::with_users(
            users_repo.clone(),
        )),
        invitation_repository: Arc::new(InMemoryInvitationRepository::default()),
        document_batch_writer: Arc::new(InMemoryDocumentBatchWriter::new(
            documents.clone(),
            access_repo.clone(),
        )),
        oidc: None,
        blob_store: test_blob_store(),
        link_previews: None,
        plugins: None,
        themes: Some(themes_service),
        pool_demand: None,
    }));
    grant_admin_relations(&state).await;

    // Seed users across admin, member, and a custom-only group plus an empty custom group.
    users_repo.ensure_group("admin").await.unwrap();
    users_repo.ensure_group("member").await.unwrap();
    users_repo.create_group("contractors").await.unwrap();
    users_repo.create_group("empty-team").await.unwrap();
    let admin_user = test_user("admin".to_string(), "pw").with_groups(["admin"]);
    users_repo.create_user(&admin_user).await.unwrap();
    let member_user = test_user("member".to_string(), "pw").with_groups(["member"]);
    users_repo.create_user(&member_user).await.unwrap();
    access_repo
        .set_relation(
            &SubjectId::user(member_user.id),
            "folder",
            PROJECTS_FOLDER,
            "viewer",
        )
        .await
        .unwrap();
    let contractor = test_user("contractor".to_string(), "pw").with_groups(["contractors"]);
    users_repo.create_user(&contractor).await.unwrap();

    let admin_ext = Some(Extension(AuthenticatedUser {
        user_id: admin_user.id,
        username: "admin".to_string(),
        groups: vec!["admin".to_string()],
    }));
    let member_ext = Some(Extension(AuthenticatedUser {
        user_id: member_user.id,
        username: "member".to_string(),
        groups: vec!["member".to_string()],
    }));

    // FR-GRAPHQL-032: admin sees all live accounts; member sees members + admins; anon rejected.
    let admin_users = graphql_call(
        &state,
        admin_ext.clone(),
        "{ users { username groups } }".to_string(),
    )
    .await;
    let admin_names: Vec<&str> = admin_users["data"]["users"]
        .as_array()
        .unwrap()
        .iter()
        .map(|u| u["username"].as_str().unwrap())
        .collect();
    assert!(admin_names.contains(&"admin"), "{admin_users}");
    assert!(admin_names.contains(&"member"), "{admin_users}");
    assert!(admin_names.contains(&"contractor"), "{admin_users}");

    let member_users = graphql_call(
        &state,
        member_ext.clone(),
        "{ users { username groups } }".to_string(),
    )
    .await;
    let member_names: Vec<&str> = member_users["data"]["users"]
        .as_array()
        .unwrap()
        .iter()
        .map(|u| u["username"].as_str().unwrap())
        .collect();
    assert!(member_names.contains(&"admin"), "{member_users}");
    assert!(member_names.contains(&"member"), "{member_users}");
    assert!(!member_names.contains(&"contractor"), "{member_users}");

    let anon_users = graphql_call(&state, None, "{ users { username } }".to_string()).await;
    assert_eq!(anon_users["errors"][0]["extensions"]["code"], "FORBIDDEN");

    // FR-GRAPHQL-034: any signed-in user sees built-in + custom (including empty) groups.
    let member_groups = graphql_call(
        &state,
        member_ext.clone(),
        "{ groups { name builtin } }".to_string(),
    )
    .await;
    let group_rows = member_groups["data"]["groups"].as_array().unwrap();
    assert!(
        group_rows
            .iter()
            .any(|g| g["name"] == "empty-team" && g["builtin"] == false),
        "{member_groups}"
    );
    assert!(
        group_rows
            .iter()
            .any(|g| g["name"] == "admin" && g["builtin"] == true),
        "{member_groups}"
    );
    let anon_groups = graphql_call(&state, None, "{ groups { name } }".to_string()).await;
    assert_eq!(anon_groups["errors"][0]["extensions"]["code"], "FORBIDDEN");

    // FR-GRAPHQL-035, FR-GRAPHQL-036, FR-THEME-023: themeCatalog & myAppearance & updateMyAppearance.
    let make_manifest = |id: &str, name: &str| ThemeManifest {
        schema: "planrs:theme@1".to_string(),
        id: id.to_string(),
        name: name.to_string(),
        version: "1.0.0".to_string(),
        summary: String::new(),
        publisher: String::new(),
        homepage: String::new(),
        license: String::new(),
        public_key: String::new(),
        icon: None,
        schemes: ThemeSchemes::Both,
        tags: Vec::new(),
        options: Vec::new(),
        variants: ThemeVariants {
            light: Some(ThemeVariant {
                tokens: StdBTreeMap::from([("--bg".to_string(), "#ffffff".to_string())]),
            }),
            dark: Some(ThemeVariant {
                tokens: StdBTreeMap::from([("--bg".to_string(), "#0f172a".to_string())]),
            }),
        },
    };
    let default_theme_id = Uuid::now_v7();
    let other_theme_id = Uuid::now_v7();
    let default_manifest = make_manifest("planrs-test.default", "Default Glass");
    let other_manifest = make_manifest("planrs-test.second", "Second Theme");
    themes_repo
        .create_installation(NewThemeInstallation {
            id: default_theme_id,
            name: "Default Glass".to_string(),
            index_id: None,
            theme_id: "planrs-test.default".to_string(),
            version: "1.0.0".to_string(),
            artifact_sha256: "a".repeat(64),
            artifact_bytes: serde_json::to_vec(&default_manifest).unwrap(),
            public_key: None,
            manifest: default_manifest,
            enabled: true,
            is_workspace_default: true,
            created_by: Some(admin_user.id.into_uuid()),
        })
        .await
        .unwrap();
    themes_repo
        .create_installation(NewThemeInstallation {
            id: other_theme_id,
            name: "Second Theme".to_string(),
            index_id: None,
            theme_id: "planrs-test.second".to_string(),
            version: "1.0.0".to_string(),
            artifact_sha256: "b".repeat(64),
            artifact_bytes: serde_json::to_vec(&other_manifest).unwrap(),
            public_key: None,
            manifest: other_manifest,
            enabled: true,
            is_workspace_default: false,
            created_by: Some(admin_user.id.into_uuid()),
        })
        .await
        .unwrap();

    let authed_catalog = graphql_call(
        &state,
        member_ext.clone(),
        "{ themeCatalog { workspaceDefaultId themesJson } }".to_string(),
    )
    .await;
    assert_eq!(
        authed_catalog["data"]["themeCatalog"]["workspaceDefaultId"],
        default_theme_id.to_string()
    );
    let authed_themes: Value = serde_json::from_str(
        authed_catalog["data"]["themeCatalog"]["themesJson"]
            .as_str()
            .unwrap(),
    )
    .unwrap();
    assert_eq!(authed_themes.as_array().unwrap().len(), 2);

    // Public catalog returns ONLY the enabled workspace default theme (FR-THEME-020).
    let public_catalog = graphql_call(
        &state,
        None,
        "{ themeCatalog { workspaceDefaultId themesJson } }".to_string(),
    )
    .await;
    let public_themes: Value = serde_json::from_str(
        public_catalog["data"]["themeCatalog"]["themesJson"]
            .as_str()
            .unwrap(),
    )
    .unwrap();
    assert_eq!(public_themes.as_array().unwrap().len(), 1);
    assert_eq!(public_themes[0]["id"], default_theme_id.to_string());

    // Signed-in updateMyAppearance supports 3-state custom_theme & returns structured problems on invalid input.
    let valid_custom =
        serde_json::to_value(make_manifest("planrs-test.custom", "My Theme")).unwrap();
    let patch_set = json!({
        "theme_selection": "custom",
        "custom_theme": valid_custom
    })
    .to_string();
    let resp_set = execute_graphql(
        State(state.clone()),
        member_ext.clone(),
        Json(GraphqlRequest {
            query: "mutation($p: String!) { updateMyAppearance(patchJson: $p) { themeSelection customThemeJson } }".to_string(),
            variables: Some(json!({ "p": patch_set })),
            operation_name: None,
        }),
    )
    .await;
    let body_set: Value =
        serde_json::from_slice(&to_bytes(resp_set.into_body(), usize::MAX).await.unwrap()).unwrap();
    assert_eq!(
        body_set["data"]["updateMyAppearance"]["themeSelection"],
        "custom"
    );
    assert!(body_set["data"]["updateMyAppearance"]["customThemeJson"].is_string());

    // Clearing custom_theme with null returns to default cleanly.
    let patch_clear = json!({
        "theme_selection": "default",
        "custom_theme": null
    })
    .to_string();
    let resp_clear = execute_graphql(
        State(state.clone()),
        member_ext.clone(),
        Json(GraphqlRequest {
            query: "mutation($p: String!) { updateMyAppearance(patchJson: $p) { themeSelection customThemeJson } }".to_string(),
            variables: Some(json!({ "p": patch_clear })),
            operation_name: None,
        }),
    )
    .await;
    let body_clear: Value =
        serde_json::from_slice(&to_bytes(resp_clear.into_body(), usize::MAX).await.unwrap())
            .unwrap();
    assert!(body_clear["data"]["updateMyAppearance"]["customThemeJson"].is_null());

    // Invalid selection returns BAD_REQUEST with `extensions.problems`.
    let resp_invalid = execute_graphql(
        State(state.clone()),
        member_ext.clone(),
        Json(GraphqlRequest {
            query: "mutation($p: String!) { updateMyAppearance(patchJson: $p) { themeSelection } }"
                .to_string(),
            variables: Some(json!({ "p": json!({ "theme_selection": "installed" }).to_string() })),
            operation_name: None,
        }),
    )
    .await;
    let body_invalid: Value = serde_json::from_slice(
        &to_bytes(resp_invalid.into_body(), usize::MAX)
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(
        body_invalid["errors"][0]["extensions"]["code"],
        "UNPROCESSABLE_ENTITY"
    );
    assert!(
        !body_invalid["errors"][0]["extensions"]["problems"]
            .as_array()
            .unwrap()
            .is_empty(),
        "{body_invalid}"
    );

    let anon_app = graphql_call(
        &state,
        None,
        "{ myAppearance { themeSelection } }".to_string(),
    )
    .await;
    assert_eq!(anon_app["errors"][0]["extensions"]["code"], "FORBIDDEN");

    // FR-GRAPHQL-037, FR-PLUGIN-108: pluginCatalog returns empty list when plugins disabled, rejects anon.
    let authed_plugins = graphql_call(
        &state,
        member_ext.clone(),
        "{ pluginCatalog { pluginsJson } }".to_string(),
    )
    .await;
    assert_eq!(authed_plugins["data"]["pluginCatalog"]["pluginsJson"], "[]");
    let anon_plugins = graphql_call(
        &state,
        None,
        "{ pluginCatalog { pluginsJson } }".to_string(),
    )
    .await;
    assert_eq!(anon_plugins["errors"][0]["extensions"]["code"], "FORBIDDEN");

    // FR-GRAPHQL-038, FR-AUTO-311: documentAutomations enforces read access.
    let page_a = documents
        .create_document(&json!({
            "content_type": "page",
            "folder": WORKSPACE_FOLDER,
            "title": "Page A"
        }))
        .await
        .unwrap();
    let page_b = documents
        .create_document(&json!({
            "content_type": "page",
            "folder": PRIVATE_FOLDER,
            "title": "Page B"
        }))
        .await
        .unwrap();
    access_repo
        .set_relation(
            &SubjectId::user(member_user.id),
            "document",
            &page_a.id.to_string(),
            "editor",
        )
        .await
        .unwrap();
    let readable_autos = graphql_call(
        &state,
        member_ext.clone(),
        format!(
            "{{ documentAutomations(id: \"{}\") {{ automation }} }}",
            page_a.id
        ),
    )
    .await;
    assert_eq!(readable_autos["data"]["documentAutomations"], json!([]));
    let unreadable_autos = graphql_call(
        &state,
        member_ext.clone(),
        format!(
            "{{ documentAutomations(id: \"{}\") {{ automation }} }}",
            page_b.id
        ),
    )
    .await;
    assert_eq!(
        unreadable_autos["errors"][0]["extensions"]["code"],
        "NOT_FOUND"
    );

    // FR-GRAPHQL-057, FR-BLOB-041: addBlobReference enforces blob read + target write, idempotency, and 64-referrer CONFLICT.
    let blob = documents
        .create_document(&json!({
            "content_type": "blob",
            "referrers": [page_a.id.to_string()],
            "state": "stored",
            "path": "blobs/sample.png"
        }))
        .await
        .unwrap();
    access_repo
        .set_relation(
            &SubjectId::user(member_user.id),
            "document",
            &page_b.id.to_string(),
            "editor",
        )
        .await
        .unwrap();
    let ref_ok = graphql_call(
        &state,
        member_ext.clone(),
        format!(
            "mutation {{ addBlobReference(blobId: \"{}\", documentId: \"{}\") }}",
            blob.id, page_b.id
        ),
    )
    .await;
    assert_eq!(ref_ok["data"]["addBlobReference"], json!(true), "{ref_ok}");
    let updated_blob = documents
        .get_document_summary(blob.id)
        .await
        .unwrap()
        .unwrap();
    let referrers = updated_blob.properties["referrers"].as_array().unwrap();
    assert_eq!(referrers.len(), 2);

    // Anonymous caller rejected with FORBIDDEN.
    let ref_anon = graphql_call(
        &state,
        None,
        format!(
            "mutation {{ addBlobReference(blobId: \"{}\", documentId: \"{}\") }}",
            blob.id, page_b.id
        ),
    )
    .await;
    assert_eq!(ref_anon["errors"][0]["extensions"]["code"], "FORBIDDEN");

    // Missing blob rejected with NOT_FOUND.
    let ref_missing = graphql_call(
        &state,
        member_ext.clone(),
        format!(
            "mutation {{ addBlobReference(blobId: \"{}\", documentId: \"{}\") }}",
            DocumentId::new(),
            page_b.id
        ),
    )
    .await;
    assert_eq!(ref_missing["errors"][0]["extensions"]["code"], "NOT_FOUND");

    // Exceeding 64 referrers returns CONFLICT.
    let mut full_referrers: Vec<String> = (0..64).map(|_| DocumentId::new().to_string()).collect();
    full_referrers[0] = page_a.id.to_string();
    let full_blob = documents
        .create_document(&json!({
            "content_type": "blob",
            "referrers": full_referrers,
            "state": "stored",
            "path": "blobs/full.png"
        }))
        .await
        .unwrap();
    let ref_conflict = graphql_call(
        &state,
        member_ext.clone(),
        format!(
            "mutation {{ addBlobReference(blobId: \"{}\", documentId: \"{}\") }}",
            full_blob.id, page_b.id
        ),
    )
    .await;
    assert_eq!(
        ref_conflict["errors"][0]["extensions"]["code"], "CONFLICT",
        "{ref_conflict}"
    );

    // Idempotency at 64 referrers: re-adding an already-referenced document succeeds.
    let ref_idempotent = graphql_call(
        &state,
        member_ext.clone(),
        format!(
            "mutation {{ addBlobReference(blobId: \"{}\", documentId: \"{}\") }}",
            full_blob.id, page_a.id
        ),
    )
    .await;
    assert_eq!(
        ref_idempotent["data"]["addBlobReference"],
        json!(true),
        "{ref_idempotent}"
    );

    // Read-only target returns FORBIDDEN; unreadable target / blob / non-blob return NOT_FOUND; malformed ID returns BAD_REQUEST.
    let readonly_page = documents
        .create_document(&json!({
            "content_type": "page",
            "folder": PRIVATE_FOLDER,
            "title": "Readonly Page"
        }))
        .await
        .unwrap();
    access_repo
        .set_relation(
            &SubjectId::user(member_user.id),
            "document",
            &readonly_page.id.to_string(),
            "viewer",
        )
        .await
        .unwrap();
    let ref_readonly = graphql_call(
        &state,
        member_ext.clone(),
        format!(
            "mutation {{ addBlobReference(blobId: \"{}\", documentId: \"{}\") }}",
            blob.id, readonly_page.id
        ),
    )
    .await;
    assert_eq!(
        ref_readonly["errors"][0]["extensions"]["code"], "FORBIDDEN",
        "{ref_readonly}"
    );

    let private_page = documents
        .create_document(&json!({
            "content_type": "page",
            "folder": PRIVATE_FOLDER,
            "title": "Secret Page"
        }))
        .await
        .unwrap();
    let ref_unreadable_target = graphql_call(
        &state,
        member_ext.clone(),
        format!(
            "mutation {{ addBlobReference(blobId: \"{}\", documentId: \"{}\") }}",
            blob.id, private_page.id
        ),
    )
    .await;
    assert_eq!(
        ref_unreadable_target["errors"][0]["extensions"]["code"], "NOT_FOUND",
        "{ref_unreadable_target}"
    );

    let private_blob = documents
        .create_document(&json!({
            "content_type": "blob",
            "referrers": [private_page.id.to_string()],
            "state": "stored",
            "path": "blobs/secret.png"
        }))
        .await
        .unwrap();
    let ref_unreadable_blob = graphql_call(
        &state,
        member_ext.clone(),
        format!(
            "mutation {{ addBlobReference(blobId: \"{}\", documentId: \"{}\") }}",
            private_blob.id, page_b.id
        ),
    )
    .await;
    assert_eq!(
        ref_unreadable_blob["errors"][0]["extensions"]["code"], "NOT_FOUND",
        "{ref_unreadable_blob}"
    );

    let ref_non_blob = graphql_call(
        &state,
        member_ext.clone(),
        format!(
            "mutation {{ addBlobReference(blobId: \"{}\", documentId: \"{}\") }}",
            page_a.id, page_b.id
        ),
    )
    .await;
    assert_eq!(
        ref_non_blob["errors"][0]["extensions"]["code"], "NOT_FOUND",
        "{ref_non_blob}"
    );

    let ref_malformed = graphql_call(
        &state,
        member_ext.clone(),
        format!(
            "mutation {{ addBlobReference(blobId: \"{}\", documentId: \"not-a-uuid\") }}",
            blob.id
        ),
    )
    .await;
    assert_eq!(
        ref_malformed["errors"][0]["extensions"]["code"], "BAD_REQUEST",
        "{ref_malformed}"
    );

    // FR-GRAPHQL-056: updateMyAppearance rejects anonymous, preserves omitted custom_theme, rejects malformed JSON.
    let anon_update = graphql_call(
        &state,
        None,
        r#"mutation { updateMyAppearance(patchJson: "{\"theme_selection\":\"default\"}") { themeSelection } }"#
            .to_string(),
    )
    .await;
    assert_eq!(
        anon_update["errors"][0]["extensions"]["code"], "FORBIDDEN",
        "{anon_update}"
    );

    let keep_manifest = serde_json::to_value(make_manifest("planrs-test.keep", "Keep Me")).unwrap();
    let set_custom = execute_graphql(
        State(state.clone()),
        member_ext.clone(),
        Json(GraphqlRequest {
            query: "mutation($p: String!) { updateMyAppearance(patchJson: $p) { themeSelection customThemeJson } }".to_string(),
            variables: Some(json!({
                "p": json!({
                    "theme_selection": "custom",
                    "custom_theme": keep_manifest
                }).to_string()
            })),
            operation_name: None,
        }),
    )
    .await;
    let set_custom_body: Value =
        serde_json::from_slice(&to_bytes(set_custom.into_body(), usize::MAX).await.unwrap())
            .unwrap();
    assert!(set_custom_body["data"]["updateMyAppearance"]["customThemeJson"].is_string());

    let keep_custom = execute_graphql(
        State(state.clone()),
        member_ext.clone(),
        Json(GraphqlRequest {
            query: "mutation($p: String!) { updateMyAppearance(patchJson: $p) { themeSelection customThemeJson } }".to_string(),
            variables: Some(json!({
                "p": json!({ "theme_selection": "default" }).to_string()
            })),
            operation_name: None,
        }),
    )
    .await;
    let keep_custom_body: Value =
        serde_json::from_slice(&to_bytes(keep_custom.into_body(), usize::MAX).await.unwrap())
            .unwrap();
    assert_eq!(
        keep_custom_body["data"]["updateMyAppearance"]["themeSelection"],
        "default"
    );
    assert!(
        keep_custom_body["data"]["updateMyAppearance"]["customThemeJson"]
            .as_str()
            .unwrap()
            .contains("Keep Me"),
        "omitting custom_theme must preserve stored custom theme: {keep_custom_body}"
    );

    let malformed_patch = graphql_call(
        &state,
        member_ext.clone(),
        r#"mutation { updateMyAppearance(patchJson: "{bad") { themeSelection } }"#.to_string(),
    )
    .await;
    assert_eq!(
        malformed_patch["errors"][0]["extensions"]["code"], "BAD_REQUEST",
        "{malformed_patch}"
    );

    // FR-GRAPHQL-038: documentAutomations invalid ID -> BAD_REQUEST; public visitor on public vs private doc.
    let bad_auto = graphql_call(
        &state,
        member_ext.clone(),
        r#"{ documentAutomations(id: "not-a-uuid") { automation } }"#.to_string(),
    )
    .await;
    assert_eq!(
        bad_auto["errors"][0]["extensions"]["code"], "BAD_REQUEST",
        "{bad_auto}"
    );
    let public_page = documents
        .create_document(&json!({
            "content_type": "page",
            "folder": WORKSPACE_FOLDER,
            "title": "Public Page"
        }))
        .await
        .unwrap();
    access_repo
        .set_relation(
            &SubjectId::public(),
            "document",
            &public_page.id.to_string(),
            "viewer",
        )
        .await
        .unwrap();
    let pub_autos = graphql_call(
        &state,
        None,
        format!(
            "{{ documentAutomations(id: \"{}\") {{ automation }} }}",
            public_page.id
        ),
    )
    .await;
    assert_eq!(pub_autos["data"]["documentAutomations"], json!([]));
    let priv_autos = graphql_call(
        &state,
        None,
        format!(
            "{{ documentAutomations(id: \"{}\") {{ automation }} }}",
            page_a.id
        ),
    )
    .await;
    assert_eq!(priv_autos["errors"][0]["extensions"]["code"], "NOT_FOUND");

    // Auth is checked before ID parsing on admin/user mutations.
    for query in [
        r#"mutation { deleteUser(id: "not-a-uuid") }"#,
        r#"mutation { revokeInvitation(id: "not-a-uuid") }"#,
        r#"mutation { archiveInvitation(id: "not-a-uuid") }"#,
        r#"mutation { updateUser(id: "not-a-uuid", password: "secret") { id } }"#,
    ] {
        let anon_denied = graphql_call(&state, None, query.to_string()).await;
        assert_eq!(
            anon_denied["errors"][0]["extensions"]["code"], "FORBIDDEN",
            "{query}: {anon_denied}"
        );
    }
    for query in [
        r#"mutation { deleteUser(id: "not-a-uuid") }"#,
        r#"mutation { revokeInvitation(id: "not-a-uuid") }"#,
        r#"mutation { archiveInvitation(id: "not-a-uuid") }"#,
    ] {
        let member_denied = graphql_call(&state, member_ext.clone(), query.to_string()).await;
        assert_eq!(
            member_denied["errors"][0]["extensions"]["code"], "FORBIDDEN",
            "{query}: {member_denied}"
        );
    }

    // FR-GRAPHQL-066: cross-site browser requests are rejected with 403 before JSON parsing.
    let app = app_with_state(state.clone());
    let cross_site = axum::http::Request::builder()
        .method("POST")
        .uri("/api/graphql")
        .header("sec-fetch-site", "cross-site")
        .header(axum::http::header::CONTENT_TYPE, "text/plain")
        .body(axum::body::Body::from("not-json"))
        .unwrap();
    let cross_resp = tower::ServiceExt::oneshot(app.clone(), cross_site)
        .await
        .unwrap();
    assert_eq!(cross_resp.status(), StatusCode::FORBIDDEN);

    // FR-GRAPHQL-061..066: legacy JSON REST endpoints are removed and return 404.
    for (method, uri) in [
        ("GET", "/api/themes/catalog"),
        ("GET", "/api/me/appearance"),
        ("PATCH", "/api/me/appearance"),
        ("GET", "/api/plugins/catalog"),
        ("GET", "/api/users"),
        ("POST", "/api/users"),
        ("GET", "/api/groups"),
        ("POST", "/api/groups"),
        ("GET", "/api/invitations"),
        ("POST", "/api/invitations"),
        ("POST", "/api/link-previews"),
        ("GET", "/api/admin/plugins"),
        ("GET", "/api/admin/themes"),
        ("GET", &format!("/api/documents/{}/automations", page_a.id)),
        (
            "PUT",
            &format!("/api/blobs/{}/references/{}", blob.id, page_b.id),
        ),
    ] {
        let req = axum::http::Request::builder()
            .method(method)
            .uri(uri)
            .body(axum::body::Body::empty())
            .unwrap();
        let resp = tower::ServiceExt::oneshot(app.clone(), req).await.unwrap();
        assert_eq!(resp.status(), StatusCode::NOT_FOUND, "{method} {uri}");
    }
}
