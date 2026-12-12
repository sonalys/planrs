//! GraphQL queries/mutations, `ReBAC` relations, sharing, and workspace backend tests.

use std::collections::BTreeMap;

use axum::{
    Json,
    body::to_bytes,
    extract::{Path, State},
    http::StatusCode,
};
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
        users::{
            CreateUserRequest, UpdateUserRequest, create_user, delete_user, list_users, update_user,
        },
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

    assert_eq!(
        list_users(State(state.clone()), None).await.status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        create_user(
            State(state.clone()),
            None,
            Json(CreateUserRequest {
                username: "eve".to_string(),
                password: "password".to_string(),
                groups: None,
            }),
        )
        .await
        .status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        delete_user(State(state.clone()), None, Path(member.id))
            .await
            .status(),
        StatusCode::UNAUTHORIZED
    );

    assert_eq!(
        list_users(State(state.clone()), member_caller.clone())
            .await
            .status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        create_user(
            State(state.clone()),
            member_caller.clone(),
            Json(CreateUserRequest {
                username: "eve".to_string(),
                password: "password".to_string(),
                groups: None,
            }),
        )
        .await
        .status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        delete_user(State(state.clone()), member_caller.clone(), Path(member.id))
            .await
            .status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        update_user(
            State(state.clone()),
            member_caller.clone(),
            None,
            Path(admin.id),
            Json(UpdateUserRequest {
                username: Some("root".to_string()),
                password: None,
                groups: None,
            }),
        )
        .await
        .status(),
        StatusCode::FORBIDDEN
    );
    // Members may change their own password, but not their own groups.
    assert_eq!(
        update_user(
            State(state.clone()),
            member_caller.clone(),
            None,
            Path(member.id),
            Json(UpdateUserRequest {
                username: None,
                password: Some("new-password".to_string()),
                groups: None,
            }),
        )
        .await
        .status(),
        StatusCode::OK
    );
    assert_eq!(
        update_user(
            State(state.clone()),
            member_caller.clone(),
            None,
            Path(member.id),
            Json(UpdateUserRequest {
                username: None,
                password: None,
                groups: Some(vec!["admin".to_string()]),
            }),
        )
        .await
        .status(),
        StatusCode::FORBIDDEN
    );

    assert_eq!(
        list_users(State(state.clone()), admin_caller.clone())
            .await
            .status(),
        StatusCode::OK
    );
    assert_eq!(
        create_user(
            State(state.clone()),
            admin_caller.clone(),
            Json(CreateUserRequest {
                username: "eve".to_string(),
                password: "password".to_string(),
                groups: None,
            }),
        )
        .await
        .status(),
        StatusCode::CREATED
    );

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
