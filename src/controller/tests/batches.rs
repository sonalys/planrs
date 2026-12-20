use std::collections::BTreeMap;

use axum::{Json, body::to_bytes, extract::State, http::StatusCode};
use base64::{Engine, engine::general_purpose::STANDARD as BASE64};
use serde_json::{Value, json};

use super::*;
use crate::{
    controller::{
        access::document_access_by_id,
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
        source_id: None,
        properties,
        update: None,
    }
}

pub(super) fn batch_clone(
    id: DocumentId,
    source_id: DocumentId,
    properties: Value,
) -> DocumentBatchOperation {
    DocumentBatchOperation {
        id,
        source_id: Some(source_id),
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
async fn batch_fixture(
    state: &AppState,
    author_id: UserId,
    caller_id: UserId,
) -> (DocumentSummary, [DocumentSummary; 2]) {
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
    let library = create_document_service(
        state,
        &author,
        json!({ "content_type": "page", "folder": PROJECTS_FOLDER, "title": "Library" }),
    )
    .await
    .unwrap();
    let mut entries = Vec::new();
    for title in ["Milk", "Bread"] {
        let entry = create_document_service(
            state,
            &author,
            json!({ "content_type": "checklist-item", "parent": library.id.to_string() }),
        )
        .await
        .unwrap();
        state
            .dependencies
            .document_repository
            .append_update(entry.id, author_id, &titled_update(title))
            .await
            .unwrap()
            .unwrap();
        access
            .set_relation(
                &SubjectId::user(caller_id),
                "document",
                &entry.id.to_string(),
                "viewer",
            )
            .await
            .unwrap();
        entries.push(entry);
    }
    (page, entries.try_into().unwrap())
}
#[tokio::test]
async fn document_batch_creates_a_list_and_clones_entries_into_it() {
    let state = test_state();
    let author_id = UserId::new();
    let caller_id = UserId::new();
    let caller = member_principal(caller_id);
    let (page, entries) = batch_fixture(&state, author_id, caller_id).await;

    let list_id = DocumentId::new();
    let clone_ids = [DocumentId::new(), DocumentId::new()];
    let mut list = batch_create(
        list_id,
        json!({ "content_type": "checklist", "parent": page.id.to_string() }),
    );
    list.update = Some(titled_update("Groceries"));
    let documents = apply_document_batch_service(
        &state,
        &caller,
        vec![
            list,
            batch_clone(
                clone_ids[0],
                entries[0].id,
                json!({ "parent": list_id.to_string() }),
            ),
            batch_clone(
                clone_ids[1],
                entries[1].id,
                json!({ "parent": list_id.to_string() }),
            ),
        ],
    )
    .await
    .unwrap();

    assert_eq!(
        documents
            .iter()
            .map(|document| document.id)
            .collect::<Vec<_>>(),
        vec![list_id, clone_ids[0], clone_ids[1]]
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

    for ((clone_id, source), title) in clone_ids.iter().zip(&entries).zip(["Milk", "Bread"]) {
        let clone = repository
            .get_document_summary(*clone_id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(clone.properties["parent"], json!(list_id.to_string()));
        assert_eq!(clone.properties["content_type"], json!("checklist-item"));
        assert_eq!(clone.properties["title"], json!(title));
        assert_eq!(stored_title(&state, *clone_id).await, Some(json!(title)));
        let activity = repository
            .get_document_activity(*clone_id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(activity.author_id, Some(author_id));
        assert_eq!(activity.last_editor_id, Some(author_id));
        let mut mirrored = document_relations(&state, *clone_id)
            .await
            .into_iter()
            .map(|relation| (relation.subject_id.to_string(), relation.relation))
            .collect::<Vec<_>>();
        let mut expected = document_relations(&state, source.id)
            .await
            .into_iter()
            .map(|relation| (relation.subject_id.to_string(), relation.relation))
            .collect::<Vec<_>>();
        mirrored.sort();
        expected.sort();
        assert_eq!(mirrored, expected);
        assert!(mirrored.contains(&(author_id.to_string(), "owner".to_string())));
        assert!(mirrored.contains(&(caller_id.to_string(), "viewer".to_string())));
    }
}
#[tokio::test]
async fn document_batch_clones_an_earlier_operation() {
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

    let template_id = DocumentId::new();
    let copy_id = DocumentId::new();
    let child_id = DocumentId::new();
    let mut template = batch_create(
        template_id,
        json!({ "content_type": "page", "folder": PROJECTS_FOLDER }),
    );
    template.update = Some(titled_update("Template"));
    let documents = apply_document_batch_service(
        &state,
        &caller,
        vec![
            template,
            batch_clone(
                copy_id,
                template_id,
                json!({ "parent": template_id.to_string() }),
            ),
            batch_create(
                child_id,
                json!({ "content_type": "checklist-item", "parent": copy_id.to_string() }),
            ),
        ],
    )
    .await
    .unwrap();
    assert_eq!(documents[1].id, copy_id);
    assert_eq!(documents[1].properties["title"], json!("Template"));
    assert_eq!(documents[1].properties["content_type"], json!("page"));
    assert_eq!(
        documents[1].properties["parent"],
        json!(template_id.to_string())
    );
    assert!(documents[1].properties.get("folder").is_none());
    assert_eq!(stored_title(&state, copy_id).await, Some(json!("Template")));
    let activity = state
        .dependencies
        .document_repository
        .get_document_activity(copy_id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(activity.author_id, Some(caller_id));
    let relations = document_relations(&state, copy_id).await;
    assert_eq!(relations.len(), 1);
    assert_eq!(relations[0].subject_id, SubjectId::user(caller_id));
    assert_eq!(relations[0].relation, "owner");
    assert_eq!(documents[2].id, child_id);
}
#[tokio::test]
async fn document_batch_stores_nothing_when_an_operation_is_refused() {
    let state = test_state();
    let author_id = UserId::new();
    let caller_id = UserId::new();
    let caller = member_principal(caller_id);
    let (page, entries) = batch_fixture(&state, author_id, caller_id).await;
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
    let clone_id = DocumentId::new();
    let tail_id = DocumentId::new();
    let refused = [
        (
            batch_clone(tail_id, hidden.id, json!({ "parent": list_id.to_string() })),
            "Not found",
        ),
        (
            batch_create(
                tail_id,
                json!({ "content_type": "checklist-item", "parent": clone_id.to_string() }),
            ),
            "Forbidden",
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
                source_id: None,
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
        let message = apply_document_batch_service(
            &state,
            &caller,
            vec![
                list,
                batch_clone(
                    clone_id,
                    entries[0].id,
                    json!({ "parent": list_id.to_string() }),
                ),
                last,
            ],
        )
        .await
        .unwrap_err()
        .message();
        assert!(
            message.starts_with(expected),
            "expected {expected}, got {message}"
        );

        for id in [list_id, clone_id, tail_id] {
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
struct PageWithParts {
    page: DocumentId,
    list: DocumentId,
    entries: [DocumentId; 2],
    row: DocumentId,
}

impl PageWithParts {
    fn ids(&self) -> [DocumentId; 5] {
        [
            self.page,
            self.list,
            self.entries[0],
            self.entries[1],
            self.row,
        ]
    }
}
async fn read_only_page_fixture(
    state: &AppState,
    author_id: UserId,
    reader_id: UserId,
) -> PageWithParts {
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
    access
        .set_relation(
            &SubjectId::user(reader_id),
            "folder",
            RESOURCES_FOLDER,
            "editor",
        )
        .await
        .unwrap();
    let mut ids = Vec::new();
    for (content_type, parent, title) in [
        ("page", None, "Page"),
        ("checklist", Some(0), "Groceries"),
        ("checklist-item", Some(1), "Milk"),
        ("checklist-item", Some(1), "Bread"),
        ("table-row", Some(0), "Row"),
    ] {
        let placement: (&str, String) = match parent {
            Some(parent) => ("parent", DocumentId::to_string(&ids[parent])),
            None => ("folder", PROJECTS_FOLDER.to_string()),
        };
        let document = create_document_service(
            state,
            &author,
            json!({ "content_type": content_type, placement.0: placement.1 }),
        )
        .await
        .unwrap();
        state
            .dependencies
            .document_repository
            .append_update(document.id, author_id, &titled_update(title))
            .await
            .unwrap()
            .unwrap();
        access
            .set_relation(
                &SubjectId::user(reader_id),
                "document",
                &document.id.to_string(),
                "viewer",
            )
            .await
            .unwrap();
        ids.push(document.id);
    }
    let reader = member_principal(reader_id);
    for id in &ids {
        let access = document_access_by_id(state, &reader, *id)
            .await
            .unwrap()
            .unwrap();
        assert!(access.can_read() && !access.can_write());
    }
    PageWithParts {
        page: ids[0],
        list: ids[1],
        entries: [ids[2], ids[3]],
        row: ids[4],
    }
}
#[tokio::test]
async fn document_batch_deep_copies_a_read_only_page() {
    let state = test_state();
    let author_id = UserId::new();
    let reader_id = UserId::new();
    let reader = member_principal(reader_id);
    let source = read_only_page_fixture(&state, author_id, reader_id).await;
    let copy = PageWithParts {
        page: DocumentId::new(),
        list: DocumentId::new(),
        entries: [DocumentId::new(), DocumentId::new()],
        row: DocumentId::new(),
    };
    let page_parts = json!([copy.list.to_string(), copy.row.to_string()]);
    let list_entries = json!([copy.entries[0].to_string(), copy.entries[1].to_string()]);
    let mut page = batch_clone(
        copy.page,
        source.page,
        json!({ "folder": RESOURCES_FOLDER }),
    );
    page.update = Some(edit_update(&state, source.page, "parts", page_parts.clone()).await);
    let mut list = batch_clone(
        copy.list,
        source.list,
        json!({ "parent": copy.page.to_string() }),
    );
    list.update = Some(edit_update(&state, source.list, "entries", list_entries.clone()).await);
    let documents = apply_document_batch_service(
        &state,
        &reader,
        vec![
            page,
            list,
            batch_clone(
                copy.entries[0],
                source.entries[0],
                json!({ "parent": copy.list.to_string() }),
            ),
            batch_clone(
                copy.entries[1],
                source.entries[1],
                json!({ "parent": copy.list.to_string() }),
            ),
            batch_clone(
                copy.row,
                source.row,
                json!({ "parent": copy.page.to_string() }),
            ),
        ],
    )
    .await
    .unwrap();
    assert_eq!(
        documents
            .iter()
            .map(|document| document.id)
            .collect::<Vec<_>>(),
        copy.ids()
    );
    assert_eq!(documents[0].properties["folder"], json!(RESOURCES_FOLDER));
    assert!(documents[0].properties.get("parent").is_none());
    for (document, parent) in documents[1..]
        .iter()
        .zip([copy.page, copy.list, copy.list, copy.page])
    {
        assert_eq!(document.properties["parent"], json!(parent.to_string()));
    }

    let repository = &state.dependencies.document_repository;
    for (copy_id, source_id) in copy.ids().into_iter().zip(source.ids()) {
        let pairs = |relations: Vec<crate::auth::AccessRelation>| {
            let mut pairs = relations
                .into_iter()
                .map(|relation| (relation.subject_id.to_string(), relation.relation))
                .collect::<Vec<_>>();
            pairs.sort();
            pairs
        };
        let mirrored = pairs(document_relations(&state, copy_id).await);
        assert_eq!(mirrored, pairs(document_relations(&state, source_id).await));
        let mut expected = vec![
            (author_id.to_string(), "owner".to_string()),
            (reader_id.to_string(), "viewer".to_string()),
        ];
        expected.sort();
        assert_eq!(mirrored, expected);
        let access = document_access_by_id(&state, &reader, copy_id)
            .await
            .unwrap()
            .unwrap();
        assert!(access.can_read() && !access.can_write(), "{copy_id}");
        let activity = repository
            .get_document_activity(copy_id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(activity.author_id, Some(author_id));
    }
    for (copy_id, title, name, value) in [
        (copy.page, "Page", "parts", &page_parts),
        (copy.list, "Groceries", "entries", &list_entries),
    ] {
        let stored = repository
            .load_document(copy_id)
            .await
            .unwrap()
            .unwrap()
            .document()
            .get_properties()
            .unwrap();
        assert_eq!(stored.get("title"), Some(&json!(title)));
        assert_eq!(stored.get(name), Some(value));
        let events = repository
            .list_updates(copy_id, None, 10)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            events
                .iter()
                .rev()
                .map(|event| event.actor_id)
                .collect::<Vec<_>>(),
            vec![author_id, reader_id]
        );
    }
    assert_eq!(documents[0].properties["parts"], page_parts);
    assert_eq!(
        stored_title(&state, copy.entries[1]).await,
        Some(json!("Bread"))
    );
    let original = repository
        .load_document(source.page)
        .await
        .unwrap()
        .unwrap()
        .document()
        .get_properties()
        .unwrap();
    assert_eq!(original.get("title"), Some(&json!("Page")));
    assert!(original.get("parts").is_none());
    assert_eq!(
        repository
            .list_updates(source.page, None, 10)
            .await
            .unwrap()
            .unwrap()
            .len(),
        1
    );
}
#[tokio::test]
async fn document_batch_refuses_a_creation_under_a_read_only_copy() {
    let state = test_state();
    let author_id = UserId::new();
    let reader_id = UserId::new();
    let reader = member_principal(reader_id);
    let source = read_only_page_fixture(&state, author_id, reader_id).await;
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
        .list_subject_relations(&SubjectId::user(reader_id))
        .await
        .unwrap()
        .len();

    let page_copy = DocumentId::new();
    let list_copy = DocumentId::new();
    let last = DocumentId::new();
    let item = |parent: DocumentId| json!({ "content_type": "checklist-item", "parent": parent.to_string() });
    let refused = [
        (batch_create(last, item(page_copy)), "Forbidden"),
        (batch_create(last, item(list_copy)), "Forbidden"),
        (
            batch_clone(last, hidden.id, json!({ "parent": page_copy.to_string() })),
            "Not found",
        ),
        (
            batch_clone(
                last,
                source.entries[0],
                json!({ "parent": source.list.to_string() }),
            ),
            "Forbidden",
        ),
    ];
    for (last_operation, expected) in refused {
        let error = apply_document_batch_service(
            &state,
            &reader,
            vec![
                batch_clone(
                    page_copy,
                    source.page,
                    json!({ "folder": RESOURCES_FOLDER }),
                ),
                batch_clone(
                    list_copy,
                    source.list,
                    json!({ "parent": page_copy.to_string() }),
                ),
                last_operation,
            ],
        )
        .await
        .unwrap_err();
        assert_eq!(error.message(), expected);

        for id in [page_copy, list_copy, last] {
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
                .list_subject_relations(&SubjectId::user(reader_id))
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
    let (page, entries) = batch_fixture(&state, author_id, caller_id).await;

    let list_id = DocumentId::new();
    let clone_id = DocumentId::new();
    let batch = || {
        let mut list = batch_create(
            list_id,
            json!({ "content_type": "checklist", "parent": page.id.to_string() }),
        );
        list.update = Some(titled_update("Groceries"));
        vec![
            list,
            batch_clone(
                clone_id,
                entries[0].id,
                json!({ "parent": list_id.to_string() }),
            ),
        ]
    };
    let first = apply_document_batch_service(&state, &caller, batch())
        .await
        .unwrap();

    let documents_before = stored_document_count(&state).await;
    let events_before = [
        stored_event_count(&state, list_id).await,
        stored_event_count(&state, clone_id).await,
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
            stored_event_count(&state, clone_id).await,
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
    let copy_id = DocumentId::new();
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
                    "id": copy_id.to_string(),
                    "sourceId": page_id.to_string(),
                    "propertiesJson": json!({ "parent": page_id.to_string() }).to_string()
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
    assert_eq!(documents[1]["id"], copy_id.to_string());
    assert_eq!(documents[1]["title"], "Batch page");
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
async fn apply_document_batch_clone_with_block_only_and_noop_updates_preserves_property_overrides()
{
    let state = test_state();
    grant_admin_relations(&state).await;
    let author_id = UserId::new();
    let author = member_principal(author_id);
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
        json!({ "content_type": "page", "folder": PROJECTS_FOLDER, "title": "Source Page" }),
    )
    .await
    .unwrap();
    let mut seed = CrdtDocument::new();
    let source_page = source.id.to_string();
    seed.declare_page(&source_page).unwrap();
    seed.set_property("title", &json!("Source Page")).unwrap();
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
        .append_update(source.id, author_id, &seed.encode_state())
        .await
        .unwrap()
        .unwrap();

    let loaded_src = state
        .dependencies
        .document_repository
        .load_document(source.id)
        .await
        .unwrap()
        .unwrap();

    let mut block_client = CrdtDocument::restore(loaded_src.state(), &[]).unwrap();
    let sv_block = block_client.state_vector();
    let block_id = Uuid::now_v7().to_string();
    block_client
        .add_blocks(&[crate::crdt::NewBlock {
            block: json!({
                "id": block_id,
                "type": "heading",
                "level": 1,
                "value": "Block Only Edit"
            }),
            parent: None,
            before: None,
            label: None,
        }])
        .unwrap();
    let block_only_delta = block_client.encode_state_since(&sv_block);

    let noop_client = CrdtDocument::restore(loaded_src.state(), &[]).unwrap();
    let noop_update = noop_client.encode_state_since(&noop_client.state_vector());

    let mut title_client = CrdtDocument::restore(loaded_src.state(), &[]).unwrap();
    let sv_title = title_client.state_vector();
    title_client
        .set_property("title", &json!("Update Wins Title"))
        .unwrap();
    let title_update_delta = title_client.encode_state_since(&sv_title);

    let block_copy_id = DocumentId::new();
    let noop_copy_id = DocumentId::new();
    let title_copy_id = DocumentId::new();
    let results = apply_document_batch_service(
        &state,
        &author,
        vec![
            DocumentBatchOperation {
                id: block_copy_id,
                source_id: Some(source.id),
                properties: json!({
                    "folder": PROJECTS_FOLDER,
                    "title": "Block Copy Title",
                    "Status": { "type": "string", "value": "published" }
                }),
                update: Some(block_only_delta),
            },
            DocumentBatchOperation {
                id: noop_copy_id,
                source_id: Some(source.id),
                properties: json!({
                    "folder": PROJECTS_FOLDER,
                    "title": "Noop Copy Title",
                    "Status": { "type": "string", "value": "archived" }
                }),
                update: Some(noop_update),
            },
            DocumentBatchOperation {
                id: title_copy_id,
                source_id: Some(source.id),
                properties: json!({
                    "folder": PROJECTS_FOLDER,
                    "title": "Should Yield To Update",
                    "Status": { "type": "string", "value": "review" }
                }),
                update: Some(title_update_delta),
            },
        ],
    )
    .await
    .unwrap();

    assert_eq!(results[0].properties["title"], json!("Block Copy Title"));
    assert_eq!(
        results[0].properties["Status"],
        json!({ "type": "string", "value": "published" })
    );
    let block_loaded = state
        .dependencies
        .document_repository
        .load_document(block_copy_id)
        .await
        .unwrap()
        .unwrap();
    let block_props = block_loaded.document().get_properties().unwrap();
    assert_eq!(block_props.get("title"), Some(&json!("Block Copy Title")));
    assert_eq!(
        block_props.get("Status"),
        Some(&json!({ "type": "string", "value": "published" }))
    );
    assert!(
        block_loaded
            .document()
            .extract_search_text()
            .contains("Block Only Edit")
    );
    assert!(
        block_loaded
            .document()
            .extract_search_text()
            .contains("published")
    );

    assert_eq!(results[1].properties["title"], json!("Noop Copy Title"));
    let noop_loaded = state
        .dependencies
        .document_repository
        .load_document(noop_copy_id)
        .await
        .unwrap()
        .unwrap();
    let noop_props = noop_loaded.document().get_properties().unwrap();
    assert_eq!(noop_props.get("title"), Some(&json!("Noop Copy Title")));
    assert_eq!(
        noop_props.get("Status"),
        Some(&json!({ "type": "string", "value": "archived" }))
    );

    assert_eq!(results[2].properties["title"], json!("Update Wins Title"));
    assert_eq!(
        results[2].properties["Status"],
        json!({ "type": "string", "value": "review" })
    );
    let title_loaded = state
        .dependencies
        .document_repository
        .load_document(title_copy_id)
        .await
        .unwrap()
        .unwrap();
    let title_props = title_loaded.document().get_properties().unwrap();
    assert_eq!(title_props.get("title"), Some(&json!("Update Wins Title")));
    assert_eq!(
        title_props.get("Status"),
        Some(&json!({ "type": "string", "value": "review" }))
    );
}

#[tokio::test]
async fn apply_document_batch_clone_with_padded_parent_preloads_placement_cache() {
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

    let source = create_document_service(
        &state,
        &member,
        json!({ "content_type": "page", "folder": PROJECTS_FOLDER, "title": "Root Source" }),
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

    let copy_id = DocumentId::new();
    let cloned = apply_document_batch_service(
        &state,
        &member,
        vec![DocumentBatchOperation {
            id: copy_id,
            source_id: Some(source.id),
            properties: json!({
                "  parent  ": parent.id.to_string(),
                "  title  ": "Nested Copy"
            }),
            update: None,
        }],
    )
    .await
    .unwrap();
    assert_eq!(cloned.len(), 1);
    assert_eq!(cloned[0].id, copy_id);
    assert_eq!(cloned[0].properties["parent"], json!(parent.id.to_string()));
    assert!(
        cloned[0].properties.get("folder").is_none(),
        "batch clone with padded parent must strip source folder: {}",
        cloned[0].properties
    );
    assert_eq!(cloned[0].properties["title"], json!("Nested Copy"));
}
