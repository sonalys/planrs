use std::collections::{BTreeMap, HashSet};

use super::{
    ContractBackend, member,
    planrs::{
        crdt::CrdtDocument,
        ports::repository::{
            BlobKindFilter, DocumentId, RepoDocumentQuery, RepoDocumentSearchQuery,
            RepositoryError, SubjectId, UpdateOutcome, UploadedBlobsQuery,
        },
    },
};
use planrs_api::{
    CollectionFilterGroup, CollectionFilterOperator, CollectionFilterRule, CollectionMatchMode,
    PropertySchemaEntry, PropertyType, QueryOrdering, SortDirection, cursor_for_document,
    parse_document_search_query,
};
use serde_json::{Value, json};

fn page_text_update(state: &[u8], block_id: &str, text: &str) -> Vec<u8> {
    let mut doc = if state.is_empty() {
        CrdtDocument::new()
    } else {
        CrdtDocument::rebuild(state)
    };
    let before = doc.state_vector();
    doc.insert_page_block(
        0,
        &json!({
            "id": block_id,
            "type": "text",
            "value": format!("<p>{text}</p>"),
        }),
    )
    .unwrap();
    doc.encode_state_since(&before)
}

pub(crate) async fn crud_clone_and_fenced_append_contract(backend: &dyn ContractBackend) {
    let docs = backend.documents();
    let users = backend.users();
    let access = backend.access();
    users.ensure_group("member").await.unwrap();
    let actor = member("doc_crud_actor");
    users.create_user(&actor).await.unwrap();

    let id = DocumentId::new();
    let created = docs
        .create_document_with_id(
            id,
            &json!({
                "content_type": "page",
                "folder": "work",
                "title": "Alpha Spec",
            }),
        )
        .await
        .unwrap();
    assert_eq!(created.id, id);
    assert_eq!(created.properties["title"], json!("Alpha Spec"));

    let fetched = docs
        .get_document_summary(id)
        .await
        .unwrap()
        .expect("document exists");
    assert_eq!(fetched.id, id);
    assert_eq!(
        docs.get_document_summaries(&[id, id]).await.unwrap().len(),
        1
    );

    let loaded = docs.load_document(id).await.unwrap().expect("doc loads");
    let gen_before = access.permission_generation().await.unwrap();
    let update1 = page_text_update(loaded.state(), "blk-1", "unique zebra content");
    let stored = docs
        .append_update_fenced(id, actor.id, &update1, Some(gen_before))
        .await
        .unwrap()
        .expect("fenced append stored");
    assert!(matches!(stored, UpdateOutcome::Stored(_)));

    access
        .set_relation(
            &SubjectId::user(actor.id),
            "document",
            &id.to_string(),
            "editor",
        )
        .await
        .unwrap();
    let gen_after = access.permission_generation().await.unwrap();
    assert!(gen_after > gen_before);

    let reloaded = docs.load_document(id).await.unwrap().unwrap();
    let update2 = page_text_update(reloaded.state(), "blk-2", "second paragraph");
    assert!(matches!(
        docs.append_update_fenced(id, actor.id, &update2, Some(gen_before))
            .await,
        Err(RepositoryError::PermissionGenerationChanged)
    ));

    let retried = docs
        .append_update_fenced(id, actor.id, &update2, Some(gen_after))
        .await
        .unwrap()
        .expect("fenced retry succeeds");
    assert!(matches!(retried, UpdateOutcome::Stored(_)));

    let cloned_id = DocumentId::new();
    let cloned = docs
        .clone_document_with_id(
            id,
            cloned_id,
            &json!({
                "content_type": "page",
                "folder": "work",
                "title": "Cloned Spec",
            }),
        )
        .await
        .unwrap()
        .expect("clone succeeds");
    assert_eq!(cloned.id, cloned_id);
    assert_eq!(cloned.properties["title"], json!("Cloned Spec"));
    let cloned_loaded = docs.load_document(cloned_id).await.unwrap().unwrap();
    assert!(!cloned_loaded.state().is_empty());

    assert!(
        docs.clone_document_with_id(
            DocumentId::new(),
            DocumentId::new(),
            &json!({ "content_type": "page" }),
        )
        .await
        .unwrap()
        .is_none()
    );
}

pub(crate) async fn query_search_and_property_transitions_contract(backend: &dyn ContractBackend) {
    let docs = backend.documents();
    let users = backend.users();
    users.ensure_group("member").await.unwrap();
    let actor = member("doc_query_actor");
    users.create_user(&actor).await.unwrap();

    let p1 = docs
        .create_document(&json!({
            "content_type": "page",
            "folder": "work",
            "parent": "",
            "title": "Bravo Roadmap",
            "status": "open",
            "priority": 10,
        }))
        .await
        .unwrap();
    let p2 = docs
        .create_document(&json!({
            "content_type": "page",
            "folder": "work",
            "title": "Alpha Roadmap",
            "status": "open",
            "priority": 30,
        }))
        .await
        .unwrap();
    let p3 = docs
        .create_document(&json!({
            "content_type": "page",
            "folder": "work/sub",
            "title": "Charlie Subpage",
            "status": "closed",
            "priority": 20,
        }))
        .await
        .unwrap();
    let child = docs
        .create_document(&json!({
            "content_type": "page",
            "folder": "work",
            "parent": p1.id.to_string(),
            "title": "Child Note",
            "status": "open",
            "priority": 50,
        }))
        .await
        .unwrap();
    let _other = docs
        .create_document(&json!({
            "content_type": "page",
            "folder": "personal",
            "title": "Personal Errands",
            "status": "open",
        }))
        .await
        .unwrap();

    let loaded_p1 = docs.load_document(p1.id).await.unwrap().unwrap();
    let body_update = page_text_update(loaded_p1.state(), "blk-search", "quasar nebula telescope");
    docs.append_update(p1.id, actor.id, &body_update)
        .await
        .unwrap()
        .unwrap();
    docs.update_document_properties(
        p1.id,
        &json!({
            "content_type": "page",
            "folder": "work",
            "parent": "",
            "title": "Bravo Roadmap",
            "status": "open",
            "priority": 10,
        }),
    )
    .await
    .unwrap()
    .unwrap();

    let filter = CollectionFilterGroup {
        match_mode: CollectionMatchMode::All,
        rules: vec![CollectionFilterRule {
            id: "r1".to_string(),
            property: "status".to_string(),
            property_type: Some("string".to_string()),
            operator: CollectionFilterOperator::Equals,
            value: Some("open".to_string()),
        }],
        refine: Vec::new(),
    };
    let ordering = QueryOrdering::Name(SortDirection::Asc);
    let mut walked = Vec::new();
    let mut cursor = None;
    loop {
        let page = docs
            .query_documents(&RepoDocumentQuery {
                folder: Some("work".to_string()),
                filter: Some(filter.clone()),
                search: None,
                ordering,
                cursor: cursor.clone(),
                limit: 1,
            })
            .await
            .unwrap();
        if page.is_empty() {
            break;
        }
        assert_eq!(page.len(), 1);
        cursor = Some(cursor_for_document(
            ordering,
            page[0].id,
            page[0].created_at,
            page[0].updated_at,
            page[0].properties.get("title").and_then(Value::as_str),
        ));
        walked.push(page[0].id);
    }
    assert_eq!(walked, vec![p2.id, p1.id]);

    docs.update_document_properties(
        p1.id,
        &json!({
            "content_type": "page",
            "folder": "work",
            "parent": "",
            "title": "Bravo Renamed",
            "status": "open",
            "priority": 10,
        }),
    )
    .await
    .unwrap()
    .expect("structural title update succeeds");

    let after_title = docs
        .query_documents(&RepoDocumentQuery {
            folder: Some("work".to_string()),
            filter: Some(filter.clone()),
            search: None,
            ordering,
            cursor: None,
            limit: 10,
        })
        .await
        .unwrap();
    let ids: Vec<DocumentId> = after_title.iter().map(|d| d.id).collect();
    assert_eq!(ids, vec![p2.id, p1.id]);

    docs.update_document_properties(
        p1.id,
        &json!({
            "content_type": "page",
            "folder": "work",
            "parent": p2.id.to_string(),
            "title": "Bravo Renamed",
            "status": "open",
            "priority": 10,
        }),
    )
    .await
    .unwrap()
    .unwrap();
    let after_reparent = docs
        .query_documents(&RepoDocumentQuery {
            folder: Some("work".to_string()),
            filter: Some(filter.clone()),
            search: None,
            ordering,
            cursor: None,
            limit: 10,
        })
        .await
        .unwrap();
    let ids: Vec<DocumentId> = after_reparent.iter().map(|d| d.id).collect();
    assert_eq!(ids, vec![p2.id]);

    docs.update_document_properties(
        p1.id,
        &json!({
            "content_type": "page",
            "folder": "work",
            "parent": "",
            "title": "Bravo Renamed",
            "status": "done",
            "priority": 10,
        }),
    )
    .await
    .unwrap()
    .unwrap();
    let after_status = docs
        .query_documents(&RepoDocumentQuery {
            folder: Some("work".to_string()),
            filter: Some(CollectionFilterGroup {
                match_mode: CollectionMatchMode::All,
                rules: vec![CollectionFilterRule {
                    id: "r-done".to_string(),
                    property: "status".to_string(),
                    property_type: Some("string".to_string()),
                    operator: CollectionFilterOperator::Equals,
                    value: Some("done".to_string()),
                }],
                refine: Vec::new(),
            }),
            search: None,
            ordering,
            cursor: None,
            limit: 10,
        })
        .await
        .unwrap();
    assert_eq!(after_status.len(), 1);
    assert_eq!(after_status[0].id, p1.id);

    let title_query = parse_document_search_query(Some("Bravo Renamed"))
        .unwrap()
        .unwrap();
    let title_hits = docs
        .search_documents(&RepoDocumentSearchQuery {
            query: title_query,
            folder: Some("work".to_string()),
            include_subfolders: false,
            exclude_ids: Vec::new(),
            limit: 10,
        })
        .await
        .unwrap();
    assert!(title_hits.iter().any(|hit| hit.document.id == p1.id));

    let body_query = parse_document_search_query(Some("quasar"))
        .unwrap()
        .unwrap();
    let body_hits = docs
        .search_documents(&RepoDocumentSearchQuery {
            query: body_query.clone(),
            folder: Some("work".to_string()),
            include_subfolders: false,
            exclude_ids: Vec::new(),
            limit: 10,
        })
        .await
        .unwrap();
    assert!(body_hits.iter().any(|hit| hit.document.id == p1.id));

    let excluded_hits = docs
        .search_documents(&RepoDocumentSearchQuery {
            query: body_query,
            folder: Some("work".to_string()),
            include_subfolders: false,
            exclude_ids: vec![p1.id],
            limit: 10,
        })
        .await
        .unwrap();
    assert!(excluded_hits.is_empty());

    let sub_query = parse_document_search_query(Some("Charlie"))
        .unwrap()
        .unwrap();
    let without_sub = docs
        .search_documents(&RepoDocumentSearchQuery {
            query: sub_query.clone(),
            folder: Some("work".to_string()),
            include_subfolders: false,
            exclude_ids: Vec::new(),
            limit: 10,
        })
        .await
        .unwrap();
    assert!(!without_sub.iter().any(|hit| hit.document.id == p3.id));
    let with_sub = docs
        .search_documents(&RepoDocumentSearchQuery {
            query: sub_query,
            folder: Some("work".to_string()),
            include_subfolders: true,
            exclude_ids: Vec::new(),
            limit: 10,
        })
        .await
        .unwrap();
    assert!(with_sub.iter().any(|hit| hit.document.id == p3.id));
    assert!(docs.get_document_summary(child.id).await.unwrap().is_some());
}

pub(crate) async fn soft_delete_restore_and_descendants_contract(backend: &dyn ContractBackend) {
    let docs = backend.documents();
    let users = backend.users();
    users.ensure_group("member").await.unwrap();
    let actor = member("doc_trash_actor");
    users.create_user(&actor).await.unwrap();

    let root = docs
        .create_document(&json!({ "content_type": "page", "title": "Root" }))
        .await
        .unwrap()
        .id;
    let child = docs
        .create_document(&json!({
            "content_type": "page",
            "title": "Child",
            "parent": root.to_string(),
        }))
        .await
        .unwrap()
        .id;
    let grandchild = docs
        .create_document(&json!({
            "content_type": "page",
            "title": "Grandchild",
            "parent": child.to_string(),
        }))
        .await
        .unwrap()
        .id;

    let descendants: HashSet<DocumentId> = docs
        .list_descendant_ids(root)
        .await
        .unwrap()
        .into_iter()
        .collect();
    assert_eq!(descendants, HashSet::from([child, grandchild]));

    let deleted: HashSet<DocumentId> = docs
        .delete_document_returning_ids(root, actor.id)
        .await
        .unwrap()
        .into_iter()
        .collect();
    assert_eq!(deleted, HashSet::from([root, child, grandchild]));

    let empty_props = BTreeMap::new();
    let active = docs
        .list_documents(None, 20, &empty_props, false)
        .await
        .unwrap();
    assert!(!active.iter().any(|d| deleted.contains(&d.id)));
    let trashed = docs
        .list_documents(None, 20, &empty_props, true)
        .await
        .unwrap();
    let trashed_ids: HashSet<DocumentId> = trashed.iter().map(|d| d.id).collect();
    assert!(deleted.is_subset(&trashed_ids));

    let dummy_update = page_text_update(&[], "blk-t", "cannot write trashed");
    assert!(matches!(
        docs.append_update(root, actor.id, &dummy_update).await,
        Err(RepositoryError::DocumentTrashed)
    ));

    let (restored_summary, restored_ids) = docs
        .restore_document_returning_ids(root)
        .await
        .unwrap()
        .expect("restore succeeds");
    assert_eq!(restored_summary.id, root);
    let restored_set: HashSet<DocumentId> = restored_ids.into_iter().collect();
    assert_eq!(restored_set, HashSet::from([root, child, grandchild]));

    let active_after = docs
        .list_documents(None, 20, &empty_props, false)
        .await
        .unwrap();
    let active_ids: HashSet<DocumentId> = active_after.iter().map(|d| d.id).collect();
    assert!(deleted.is_subset(&active_ids));
    assert!(
        docs.append_update(root, actor.id, &dummy_update)
            .await
            .unwrap()
            .is_some()
    );
}

pub(crate) async fn folder_property_schemas_and_blobs_contract(backend: &dyn ContractBackend) {
    let docs = backend.documents();
    let users = backend.users();
    users.ensure_group("member").await.unwrap();
    let owner = member("blob_schema_owner");
    users.create_user(&owner).await.unwrap();

    let status_entry = PropertySchemaEntry {
        name: "status".to_string(),
        property_type: PropertyType::String,
        item_type: None,
        options: Some(vec!["open".to_string(), "done".to_string()]),
        default_value: Some(json!("open")),
    };
    let priority_entry = PropertySchemaEntry {
        name: "priority".to_string(),
        property_type: PropertyType::Integer,
        item_type: None,
        options: None,
        default_value: Some(json!(1)),
    };

    let v1 = docs
        .upsert_folder_property_schema("proj", std::slice::from_ref(&status_entry), &[])
        .await
        .unwrap();
    assert_eq!(v1.folder_key, "proj");
    assert_eq!(v1.version, 1);
    assert_eq!(v1.entries, vec![status_entry.clone()]);

    let nested_v1 = docs
        .upsert_folder_property_schema(
            "proj/nested",
            &[status_entry.clone(), priority_entry.clone()],
            &[],
        )
        .await
        .unwrap();
    assert_eq!(nested_v1.folder_key, "proj/nested");
    assert_eq!(nested_v1.version, 2);

    let v2 = docs
        .upsert_folder_property_schema(
            "proj",
            &[status_entry.clone(), priority_entry.clone()],
            &[("proj/nested".to_string(), vec![priority_entry.clone()])],
        )
        .await
        .unwrap();
    assert_eq!(v2.version, 3);

    let fetched = docs
        .get_folder_property_schemas(&["proj".to_string(), "proj/nested".to_string()])
        .await
        .unwrap();
    assert_eq!(fetched.len(), 2);

    let descendants = docs
        .list_descendant_folder_property_schemas("proj")
        .await
        .unwrap();
    assert_eq!(descendants.len(), 1);
    assert_eq!(descendants[0].folder_key, "proj/nested");
    assert_eq!(descendants[0].version, 3);
    assert_eq!(descendants[0].entries, vec![priority_entry.clone()]);

    let all_schemas = docs.list_folder_property_schemas().await.unwrap();
    assert!(all_schemas.len() >= 2);

    let page_root = docs
        .create_document(&json!({
            "content_type": "page",
            "folder": "proj",
            "title": "Root Page",
        }))
        .await
        .unwrap();
    let page_nested = docs
        .create_document(&json!({
            "content_type": "page",
            "folder": "proj/nested",
            "title": "Nested Page",
        }))
        .await
        .unwrap();
    let subtree = docs.list_pages_in_folder_subtree("proj").await.unwrap();
    let subtree_ids: HashSet<DocumentId> = subtree.iter().map(|(id, _)| *id).collect();
    assert_eq!(subtree_ids, HashSet::from([page_root.id, page_nested.id]));

    let pending_blob = docs
        .create_document(&json!({
            "content_type": "blob",
            "state": "pending",
            "referrers": [page_root.id],
        }))
        .await
        .unwrap();
    let hash_path = "a".repeat(64);
    let stored_payload = json!({
        "state": "stored",
        "path": hash_path,
        "sha256": hash_path,
        "media_type": "image/png",
        "name": "diagram-hero.png",
        "size": 4096,
    });
    assert!(
        docs.fill_pending_blob(pending_blob.id, owner.id, &stored_payload)
            .await
            .unwrap()
    );
    assert!(
        !docs
            .fill_pending_blob(pending_blob.id, owner.id, &stored_payload)
            .await
            .unwrap()
    );

    let paths = docs.blob_paths().await.unwrap();
    assert!(paths.contains(&hash_path));

    let uploaded = docs
        .list_uploaded_blobs(&UploadedBlobsQuery {
            owner_id: owner.id,
            kind: BlobKindFilter::Image,
            search_tokens: vec!["diagram".to_string()],
            before: None,
            limit: 10,
        })
        .await
        .unwrap();
    assert_eq!(uploaded.len(), 1);
    assert_eq!(uploaded[0].id, pending_blob.id);

    assert!(
        docs.add_blob_referrer(pending_blob.id, page_nested.id, 2)
            .await
            .unwrap()
    );
    assert!(
        !docs
            .add_blob_referrer(pending_blob.id, DocumentId::new(), 2)
            .await
            .unwrap()
    );
    let referencing = docs
        .list_referencing_blob_ids(&[page_nested.id])
        .await
        .unwrap();
    assert_eq!(referencing, vec![pending_blob.id]);
}
