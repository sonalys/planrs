use std::collections::BTreeMap;

use axum::{Json, body::to_bytes, extract::State, http::StatusCode};
use base64::{Engine, engine::general_purpose::STANDARD as BASE64};
use serde_json::{Value, json};

use super::*;
use crate::{
    controller::{
        error::ServiceError,
        graphql::{GraphqlRequest, execute_graphql},
    },
    crdt::CrdtDocument,
    services::documents::{
        DocumentBatchOperation, MAX_DOCUMENT_BATCH_OPERATIONS, apply_document_batch_service,
        create_document_service,
    },
};

fn batch_create(id: DocumentId, properties: Value) -> DocumentBatchOperation {
    DocumentBatchOperation {
        id,
        properties,
        update: None,
    }
}
fn titled_update(title: &str) -> Vec<u8> {
    let mut document = CrdtDocument::new();
    document
        .define_shape("page".into(), BTreeMap::new())
        .unwrap();
    document.set_property("title", &json!(title)).unwrap();
    document.encode_state()
}

async fn stored_document_count(state: &AppState) -> usize {
    state
        .dependencies
        .document_repository
        .list_documents(None, 10_000, &BTreeMap::new(), false)
        .await
        .unwrap()
        .len()
}

async fn document_relations(state: &AppState, id: DocumentId) -> Vec<crate::auth::AccessRelation> {
    state
        .dependencies
        .access_repository
        .list_object_relations("document", &id.to_string())
        .await
        .unwrap()
}

async fn stored_title(state: &AppState, id: DocumentId) -> Option<Value> {
    state
        .dependencies
        .document_repository
        .load_document(id)
        .await
        .unwrap()
        .unwrap()
        .document()
        .get_properties()
        .unwrap()
        .get("title")
        .cloned()
}
async fn batch_fixture(state: &AppState, author_id: UserId, caller_id: UserId) -> DocumentSummary {
    grant_admin_relations(state).await;
    let author = member_principal(author_id);
    let access = &state.dependencies.access_repository;
    access
        .set_relation(
            &SubjectId::user(author_id),
            "folder",
            PROJECTS_FOLDER,
            "editor",
        )
        .await
        .unwrap();
    let page = create_document_service(
        state,
        &author,
        json!({ "content_type": "page", "folder": PROJECTS_FOLDER, "title": "Page" }),
    )
    .await
    .unwrap();
    access
        .set_relation(
            &SubjectId::user(caller_id),
            "document",
            &page.id.to_string(),
            "editor",
        )
        .await
        .unwrap();
    page
}
#[tokio::test]
async fn document_batch_creates_a_list_and_entries_into_it() {
    let state = test_state();
    let author_id = UserId::new();
    let caller_id = UserId::new();
    let caller = member_principal(caller_id);
    let page = batch_fixture(&state, author_id, caller_id).await;

    let list_id = DocumentId::new();
    let entry_ids = [DocumentId::new(), DocumentId::new()];
    let mut list = batch_create(
        list_id,
        json!({ "content_type": "checklist", "parent": page.id.to_string() }),
    );
    list.update = Some(titled_update("Groceries"));
    let mut first_entry = batch_create(
        entry_ids[0],
        json!({ "content_type": "checklist-item", "parent": list_id.to_string() }),
    );
    first_entry.update = Some(titled_update("Milk"));
    let mut second_entry = batch_create(
        entry_ids[1],
        json!({ "content_type": "checklist-item", "parent": list_id.to_string() }),
    );
    second_entry.update = Some(titled_update("Bread"));
    let documents =
        apply_document_batch_service(&state, &caller, vec![list, first_entry, second_entry])
            .await
            .unwrap();

    assert_eq!(
        documents
            .iter()
            .map(|document| document.id)
            .collect::<Vec<_>>(),
        vec![list_id, entry_ids[0], entry_ids[1]]
    );
    let repository = &state.dependencies.document_repository;
    for document in &documents {
        let stored = repository
            .get_document_summary(document.id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(stored.properties, document.properties);
    }
    assert_eq!(
        stored_title(&state, list_id).await,
        Some(json!("Groceries"))
    );
    assert_eq!(documents[0].properties["title"], json!("Groceries"));
    assert_eq!(documents[0].properties["content_type"], json!("checklist"));
    assert_eq!(
        documents[0].properties["parent"],
        json!(page.id.to_string())
    );
    assert!(documents[0].updated_at >= documents[0].created_at);
    let events = repository
        .list_updates(list_id, None, 10)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].actor_id, caller_id);
    let activity = repository
        .get_document_activity(list_id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(activity.author_id, Some(caller_id));

    let list_relations = document_relations(&state, list_id).await;
    assert_eq!(list_relations.len(), 1);
    assert_eq!(list_relations[0].subject_id, SubjectId::user(caller_id));
    assert_eq!(list_relations[0].relation, "owner");

    for (entry_id, title) in entry_ids.iter().zip(["Milk", "Bread"]) {
        let entry = repository
            .get_document_summary(*entry_id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(entry.properties["parent"], json!(list_id.to_string()));
        assert_eq!(entry.properties["content_type"], json!("checklist-item"));
        assert_eq!(entry.properties["title"], json!(title));
        assert_eq!(stored_title(&state, *entry_id).await, Some(json!(title)));
        let activity = repository
            .get_document_activity(*entry_id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(activity.author_id, Some(caller_id));
        assert_eq!(activity.last_editor_id, Some(caller_id));
        let relations = document_relations(&state, *entry_id).await;
        assert_eq!(relations.len(), 1);
        assert_eq!(relations[0].subject_id, SubjectId::user(caller_id));
        assert_eq!(relations[0].relation, "owner");
    }
}
#[tokio::test]
async fn document_batch_stores_nothing_when_an_operation_is_refused() {
    let state = test_state();
    let author_id = UserId::new();
    let caller_id = UserId::new();
    let caller = member_principal(caller_id);
    let page = batch_fixture(&state, author_id, caller_id).await;
    let hidden = create_document_service(
        &state,
        &member_principal(author_id),
        json!({ "content_type": "page", "folder": PROJECTS_FOLDER, "title": "Hidden" }),
    )
    .await
    .unwrap();

    let documents_before = stored_document_count(&state).await;
    let relations_before = state
        .dependencies
        .access_repository
        .list_subject_relations(&SubjectId::user(caller_id))
        .await
        .unwrap()
        .len();

    let list_id = DocumentId::new();
    let item_id = DocumentId::new();
    let tail_id = DocumentId::new();
    let refused = [
        (
            batch_create(
                tail_id,
                json!({ "content_type": "checklist-item", "parent": hidden.id.to_string() }),
            ),
            "Not found",
        ),
        (
            batch_create(
                tail_id,
                json!({ "content_type": "page", "folder": PROJECTS_FOLDER }),
            ),
            "Forbidden",
        ),
        (
            DocumentBatchOperation {
                id: tail_id,
                properties: json!({
                    "content_type": "checklist-item",
                    "parent": list_id.to_string()
                }),
                update: Some(vec![0xff, 0xff, 0xff, 0xff, 0xff]),
            },
            "Invalid update for operation 2",
        ),
    ];
    for (last, expected) in refused {
        let mut list = batch_create(
            list_id,
            json!({ "content_type": "checklist", "parent": page.id.to_string() }),
        );
        list.update = Some(titled_update("Groceries"));
        let item = batch_create(
            item_id,
            json!({ "content_type": "checklist-item", "parent": list_id.to_string() }),
        );
        let message = apply_document_batch_service(&state, &caller, vec![list, item, last])
            .await
            .unwrap_err()
            .message();
        assert!(
            message.starts_with(expected),
            "expected {expected}, got {message}"
        );

        for id in [list_id, item_id, tail_id] {
            assert!(
                state
                    .dependencies
                    .document_repository
                    .get_document_summary(id)
                    .await
                    .unwrap()
                    .is_none(),
                "document {id} was stored by a refused batch"
            );
            assert!(document_relations(&state, id).await.is_empty());
        }
        assert_eq!(stored_document_count(&state).await, documents_before);
        assert_eq!(
            state
                .dependencies
                .access_repository
                .list_subject_relations(&SubjectId::user(caller_id))
                .await
                .unwrap()
                .len(),
            relations_before
        );
    }
}
#[tokio::test]
async fn replaying_a_document_batch_returns_the_stored_documents() {
    async fn stored_event_count(state: &AppState, id: DocumentId) -> usize {
        state
            .dependencies
            .document_repository
            .list_updates(id, None, 100)
            .await
            .unwrap()
            .unwrap()
            .len()
    }
    async fn relation_count(state: &AppState, user_id: UserId) -> usize {
        state
            .dependencies
            .access_repository
            .list_subject_relations(&SubjectId::user(user_id))
            .await
            .unwrap()
            .len()
    }
    let state = test_state();
    let author_id = UserId::new();
    let caller_id = UserId::new();
    let caller = member_principal(caller_id);
    let page = batch_fixture(&state, author_id, caller_id).await;

    let list_id = DocumentId::new();
    let entry_id = DocumentId::new();
    let batch = || {
        let mut list = batch_create(
            list_id,
            json!({ "content_type": "checklist", "parent": page.id.to_string() }),
        );
        list.update = Some(titled_update("Groceries"));
        let mut entry = batch_create(
            entry_id,
            json!({ "content_type": "checklist-item", "parent": list_id.to_string() }),
        );
        entry.update = Some(titled_update("Milk"));
        vec![list, entry]
    };
    let first = apply_document_batch_service(&state, &caller, batch())
        .await
        .unwrap();

    let documents_before = stored_document_count(&state).await;
    let events_before = [
        stored_event_count(&state, list_id).await,
        stored_event_count(&state, entry_id).await,
    ];
    let relations_before = [
        relation_count(&state, caller_id).await,
        relation_count(&state, author_id).await,
    ];

    let replayed = apply_document_batch_service(&state, &caller, batch())
        .await
        .unwrap();
    assert_eq!(replayed.len(), first.len());
    for (again, original) in replayed.iter().zip(&first) {
        assert_eq!(again.id, original.id);
        assert_eq!(again.created_at, original.created_at);
        assert_eq!(again.updated_at, original.updated_at);
        assert_eq!(again.properties, original.properties);
    }
    assert_eq!(stored_document_count(&state).await, documents_before);
    assert_eq!(
        [
            stored_event_count(&state, list_id).await,
            stored_event_count(&state, entry_id).await,
        ],
        events_before
    );
    assert_eq!(
        [
            relation_count(&state, caller_id).await,
            relation_count(&state, author_id).await,
        ],
        relations_before
    );
    let other_id = UserId::new();
    state
        .dependencies
        .access_repository
        .set_relation(
            &SubjectId::user(other_id),
            "document",
            &page.id.to_string(),
            "editor",
        )
        .await
        .unwrap();
    assert!(matches!(
        apply_document_batch_service(&state, &member_principal(other_id), batch()).await,
        Err(ServiceError::Forbidden)
    ));
    let mut longer = batch();
    longer.push(batch_create(
        DocumentId::new(),
        json!({ "content_type": "checklist-item", "parent": list_id.to_string() }),
    ));
    assert!(matches!(
        apply_document_batch_service(&state, &caller, longer).await,
        Err(ServiceError::Forbidden)
    ));
    assert_eq!(stored_document_count(&state).await, documents_before);
}
#[tokio::test]
async fn document_batch_rejects_malformed_requests() {
    let state = test_state();
    grant_admin_relations(&state).await;
    let caller_id = UserId::new();
    let caller = member_principal(caller_id);
    state
        .dependencies
        .access_repository
        .set_relation(
            &SubjectId::user(caller_id),
            "folder",
            PROJECTS_FOLDER,
            "editor",
        )
        .await
        .unwrap();
    let properties = json!({ "content_type": "page", "folder": PROJECTS_FOLDER });

    assert!(
        apply_document_batch_service(&state, &caller, Vec::new())
            .await
            .unwrap()
            .is_empty()
    );

    let public = AccessPrincipal::from_extension(None);
    assert!(matches!(
        apply_document_batch_service(
            &state,
            &public,
            vec![batch_create(DocumentId::new(), properties.clone())],
        )
        .await,
        Err(ServiceError::Forbidden)
    ));

    let duplicate = DocumentId::new();
    let random = DocumentId::parse("3f2b1c9e-7a44-4d0e-9c1b-5a6d7e8f9a0b").unwrap();
    let mut undecodable = batch_create(DocumentId::new(), properties.clone());
    undecodable.update = Some(vec![0xff, 0xff, 0xff, 0xff, 0xff]);
    let malformed = [
        vec![
            batch_create(duplicate, properties.clone()),
            batch_create(duplicate, properties.clone()),
        ],
        vec![
            batch_create(DocumentId::new(), properties.clone()),
            batch_create(random, properties.clone()),
        ],
        vec![
            batch_create(DocumentId::new(), properties.clone()),
            undecodable,
        ],
        (0..=MAX_DOCUMENT_BATCH_OPERATIONS)
            .map(|_| batch_create(DocumentId::new(), properties.clone()))
            .collect(),
    ];
    for operations in malformed {
        let result = apply_document_batch_service(&state, &caller, operations).await;
        assert!(
            matches!(result, Err(ServiceError::BadRequest(_))),
            "expected a bad request, got {result:?}"
        );
    }
    assert_eq!(stored_document_count(&state).await, 0);
    let documents = apply_document_batch_service(
        &state,
        &caller,
        (0..MAX_DOCUMENT_BATCH_OPERATIONS)
            .map(|_| batch_create(DocumentId::new(), properties.clone()))
            .collect(),
    )
    .await
    .unwrap();
    assert_eq!(documents.len(), MAX_DOCUMENT_BATCH_OPERATIONS);
}
#[tokio::test]
async fn graphql_applies_a_document_batch() {
    let state = test_state();
    grant_admin_relations(&state).await;
    let user = Some(Extension(AuthenticatedUser {
        user_id: UserId::new(),
        username: "alice".to_string(),
        groups: vec!["admin".to_string()],
    }));
    let page_id = DocumentId::new();
    let child_id = DocumentId::new();
    let query = "mutation Batch($operations: [DocumentBatchOperation!]!) { \
                     applyDocumentBatch(operations: $operations) { id title properties } }";
    let request = |update: &str| GraphqlRequest {
        query: query.to_string(),
        variables: Some(json!({
            "operations": [
                {
                    "id": page_id.to_string(),
                    "propertiesJson": json!({
                        "content_type": "page",
                        "folder": PROJECTS_FOLDER
                    })
                    .to_string(),
                    "updateBase64": update
                },
                {
                    "id": child_id.to_string(),
                    "propertiesJson": json!({
                        "content_type": "checklist-item",
                        "parent": page_id.to_string(),
                        "title": "Child item"
                    })
                    .to_string()
                }
            ]
        })),
        operation_name: None,
    };

    let response = execute_graphql(
        State(state.clone()),
        user.clone(),
        Json(request("not base64!")),
    )
    .await;
    let body: Value =
        serde_json::from_slice(&to_bytes(response.into_body(), usize::MAX).await.unwrap()).unwrap();
    assert_eq!(
        body["errors"][0]["message"],
        "Invalid update: not valid base64"
    );
    assert_eq!(body["errors"][0]["extensions"]["code"], "BAD_REQUEST");
    assert_eq!(stored_document_count(&state).await, 0);

    let response = execute_graphql(
        State(state.clone()),
        user.clone(),
        Json(request(&BASE64.encode(titled_update("Batch page")))),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    let body: Value =
        serde_json::from_slice(&to_bytes(response.into_body(), usize::MAX).await.unwrap()).unwrap();
    assert_eq!(body["errors"], json!([]), "{body}");
    let documents = body["data"]["applyDocumentBatch"].as_array().unwrap();
    assert_eq!(documents.len(), 2);
    assert_eq!(documents[0]["id"], page_id.to_string());
    assert_eq!(documents[0]["title"], "Batch page");
    assert_eq!(documents[1]["id"], child_id.to_string());
    assert_eq!(documents[1]["title"], "Child item");
    assert_eq!(stored_document_count(&state).await, 2);
}
#[tokio::test]
async fn apply_document_batch_authorizes_in_fixed_queries() {
    let server = TestServer::start().await;
    let (alice_id, _) = server.session("alice", "member").await;
    let alice = member_principal(alice_id);
    server
        .grant(
            &SubjectId::user(alice_id),
            "folder",
            PROJECTS_FOLDER,
            "editor",
        )
        .await;
    let root = server
        .document(json!({ "content_type": "page", "folder": PROJECTS_FOLDER }))
        .await;
    let parent = server
        .document(json!({ "content_type": "page", "parent": root.id.to_string() }))
        .await;
    let operations: Vec<DocumentBatchOperation> = (0..25)
        .map(|index| {
            batch_create(
                DocumentId::new(),
                json!({
                    "content_type": "checklist",
                    "parent": parent.id.to_string(),
                    "title": format!("Item {index}")
                }),
            )
        })
        .collect();

    let before_subjects = server.access.subject_reads();
    let before_summaries = server.documents.summary_reads();
    let created = apply_document_batch_service(&server.state, &alice, operations)
        .await
        .unwrap();
    assert_eq!(created.len(), 25);
    assert_eq!(server.access.subject_reads() - before_subjects, 1);
    assert_eq!(server.documents.summary_reads() - before_summaries, 2);
}

#[tokio::test]
async fn apply_document_batch_with_padded_parent_preloads_placement_cache() {
    let state = test_state();
    grant_admin_relations(&state).await;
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

    let parent = create_document_service(
        &state,
        &member,
        json!({ "content_type": "page", "folder": PROJECTS_FOLDER, "title": "Target Parent" }),
    )
    .await
    .unwrap();

    let child_id = DocumentId::new();
    let created = apply_document_batch_service(
        &state,
        &member,
        vec![DocumentBatchOperation {
            id: child_id,
            properties: json!({
                "content_type": "page",
                "  parent  ": parent.id.to_string(),
                "  title  ": "Nested Page"
            }),
            update: None,
        }],
    )
    .await
    .unwrap();
    assert_eq!(created.len(), 1);
    assert_eq!(created[0].id, child_id);
    assert_eq!(
        created[0].properties["parent"],
        json!(parent.id.to_string())
    );
    assert_eq!(created[0].properties["title"], json!("Nested Page"));
}
