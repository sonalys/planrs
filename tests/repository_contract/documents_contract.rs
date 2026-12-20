use std::collections::{BTreeMap, HashMap, HashSet};

use super::{
    ContractBackend, member,
    planrs::{
        crdt::CrdtDocument,
        ports::repository::{
            BlobKindFilter, DocumentId, KnownDocumentState, RepoDocumentQuery,
            RepoDocumentSearchQuery, RepositoryError, SubjectId, UpdateOutcome, UploadedBlobsQuery,
        },
    },
};
use planrs_api::{
    CollectionFilterGroup, CollectionFilterOperator, CollectionFilterRule, CollectionMatchMode,
    PropertySchemaEntry, PropertyType, QueryOrdering, SortDirection, cursor_for_document,
    parse_document_search_query,
};
use serde_json::{Value, json};
use yrs::updates::encoder::Encode;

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
        .append_update_fenced(id, actor.id, &update1, Some(gen_before), Some(0))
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
        docs.append_update_fenced(id, actor.id, &update2, Some(gen_before), Some(0))
            .await,
        Err(RepositoryError::PermissionGenerationChanged)
    ));

    let retried = docs
        .append_update_fenced(id, actor.id, &update2, Some(gen_after), Some(0))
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
                "status": "cloned",
            }),
        )
        .await
        .unwrap()
        .expect("clone succeeds");
    assert_eq!(cloned.id, cloned_id);
    assert_eq!(cloned.properties["title"], json!("Cloned Spec"));
    let cloned_loaded = docs.load_document(cloned_id).await.unwrap().unwrap();
    assert!(!cloned_loaded.state().is_empty());
    let cloned_crdt_props = cloned_loaded.document().get_properties().unwrap();
    assert_eq!(cloned_crdt_props.get("title"), Some(&json!("Cloned Spec")));
    assert_eq!(cloned_crdt_props.get("status"), Some(&json!("cloned")));

    let search_query = parse_document_search_query(Some("Cloned Spec"))
        .unwrap()
        .unwrap();
    let search_hits = docs
        .search_documents(&RepoDocumentSearchQuery {
            query: search_query,
            folder: Some("work".to_string()),
            include_subfolders: false,
            exclude_ids: Vec::new(),
            limit: 10,
        })
        .await
        .unwrap();
    assert!(
        search_hits.iter().any(|hit| hit.document.id == cloned_id),
        "cloned override title must be indexed for search"
    );

    let mut cloned_crdt = CrdtDocument::rebuild(cloned_loaded.state());
    let cloned_page_id = cloned_id.to_string();
    cloned_crdt.declare_page(&cloned_page_id).unwrap();
    let sv_before_edit = cloned_crdt.state_vector();
    cloned_crdt
        .create_property(&cloned_page_id, "AfterClone", &json!("edited"), 100)
        .unwrap();
    let follow_up = cloned_crdt.encode_state_since(&sv_before_edit);
    assert!(matches!(
        docs.append_update(cloned_id, actor.id, &follow_up)
            .await
            .unwrap(),
        Some(UpdateOutcome::Stored(_))
    ));
    let cloned_after_edit = docs.get_document_summary(cloned_id).await.unwrap().unwrap();
    assert_eq!(cloned_after_edit.properties["title"], json!("Cloned Spec"));
    let cloned_activity = docs
        .get_document_activity(cloned_id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(cloned_activity.author_id, Some(actor.id));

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

pub(crate) async fn document_snapshots_contract(backend: &dyn ContractBackend) {
    let docs = backend.documents();
    let users = backend.users();
    users.ensure_group("member").await.unwrap();
    let alice = member("snap_alice");
    let bob = member("snap_bob");
    users.create_user(&alice).await.unwrap();
    users.create_user(&bob).await.unwrap();

    let page = docs
        .create_document(&json!({
            "content_type": "page",
            "folder": "workspace",
            "title": "Draft",
        }))
        .await
        .unwrap();

    let blob_id = DocumentId::new();
    let blob_hash = "b".repeat(64);
    docs.create_document_with_id(
        blob_id,
        &json!({
            "content_type": "blob",
            "state": "stored",
            "path": blob_hash,
            "sha256": blob_hash,
            "media_type": "image/png",
            "name": "snapshot-asset.png",
            "size": 128,
            "referrers": [page.id],
        }),
    )
    .await
    .unwrap();

    let pending_blob_id = DocumentId::new();
    docs.create_document_with_id(
        pending_blob_id,
        &json!({
            "content_type": "blob",
            "state": "pending",
            "referrers": [page.id],
        }),
    )
    .await
    .unwrap();

    let mut crdt =
        CrdtDocument::rebuild(docs.load_document(page.id).await.unwrap().unwrap().state());
    crdt.declare_page(&page.id.to_string()).unwrap();
    let sv0 = crdt.state_vector();
    crdt.set_property("title", &json!("State 1")).unwrap();
    crdt.insert_page_block(
        0,
        &json!({ "id": "b1", "type": "image", "blob": blob_id.to_string() }),
    )
    .unwrap();
    crdt.insert_page_block(
        1,
        &json!({ "id": "b2", "type": "file", "blob": pending_blob_id.to_string() }),
    )
    .unwrap();
    let u1 = crdt.encode_state_since(&sv0);
    docs.append_update_fenced(page.id, alice.id, &u1, None, Some(0))
        .await
        .unwrap();

    let snap1 = docs
        .create_document_snapshot(page.id, alice.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(snap1.counter, 1);
    assert_eq!(snap1.actor_id, Some(alice.id));
    assert!(snap1.size_bytes > 0);

    let mut bob_crdt =
        CrdtDocument::rebuild(docs.load_document(page.id).await.unwrap().unwrap().state());
    let sv1 = bob_crdt.state_vector();
    bob_crdt.set_property("title", &json!("State 2")).unwrap();
    bob_crdt.remove_page_block(1).unwrap();
    bob_crdt.remove_page_block(0).unwrap();
    let u2 = bob_crdt.encode_state_since(&sv1);
    docs.append_update_fenced(page.id, bob.id, &u2, None, Some(0))
        .await
        .unwrap();

    let snap2 = docs
        .create_document_snapshot(page.id, bob.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(snap2.counter, 2);
    assert_eq!(snap2.actor_id, Some(bob.id));

    let mut alice_crdt2 =
        CrdtDocument::rebuild(docs.load_document(page.id).await.unwrap().unwrap().state());
    let sv2 = alice_crdt2.state_vector();
    alice_crdt2
        .set_property("title", &json!("State 3"))
        .unwrap();
    let u3 = alice_crdt2.encode_state_since(&sv2);
    docs.append_update_fenced(page.id, alice.id, &u3, None, Some(0))
        .await
        .unwrap();

    let snap3 = docs
        .create_document_snapshot(page.id, alice.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(snap3.counter, 3);

    let first_page = docs
        .list_document_snapshots(page.id, None, 2)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        first_page.iter().map(|s| s.counter).collect::<Vec<_>>(),
        vec![3, 2]
    );
    let second_page = docs
        .list_document_snapshots(page.id, Some(2), 2)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        second_page.iter().map(|s| s.counter).collect::<Vec<_>>(),
        vec![1]
    );

    let fetched1 = docs
        .get_document_snapshot(page.id, snap1.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(fetched1.counter, 1);
    assert_eq!(
        i64::try_from(fetched1.snapshot.len()).unwrap(),
        snap1.size_bytes
    );

    let mut offline_crdt = CrdtDocument::rebuild(&fetched1.snapshot);
    let offline_sv = offline_crdt.state_vector();
    offline_crdt
        .set_property("title", &json!("Stale Offline Title"))
        .unwrap();
    let stale_update = offline_crdt.encode_state_since(&offline_sv);

    let restored = docs
        .restore_document_snapshot(page.id, snap1.id, bob.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(restored.snapshot.id, snap1.id);
    assert_eq!(restored.snapshot_epoch, 1);

    let after_restore = docs.load_document(page.id).await.unwrap().unwrap();
    assert_eq!(after_restore.snapshot_epoch, 1);
    let restored_doc = CrdtDocument::rebuild(after_restore.state());
    assert_eq!(
        restored_doc.snapshot().unwrap().properties.get("title"),
        Some(&json!("State 1"))
    );

    let stale_err = docs
        .append_update_fenced(page.id, alice.id, &stale_update, None, Some(0))
        .await
        .unwrap_err();
    assert!(matches!(stale_err, RepositoryError::SnapshotEpochMismatch));

    let still_restored = docs.load_document(page.id).await.unwrap().unwrap();
    let still_doc = CrdtDocument::rebuild(still_restored.state());
    assert_eq!(
        still_doc.snapshot().unwrap().properties.get("title"),
        Some(&json!("State 1"))
    );

    let stale_since = docs
        .load_documents_since(
            &[page.id],
            &HashMap::from([(
                page.id,
                KnownDocumentState {
                    state_vector: offline_sv.encode_v1(),
                    snapshot_epoch: 0,
                },
            )]),
        )
        .await
        .unwrap();
    let loaded_stale = stale_since.get(&page.id).unwrap().as_ref().unwrap();
    assert!(!loaded_stale.is_since());
    assert_eq!(loaded_stale.snapshot_epoch, 1);

    let current_since = docs
        .load_documents_since(
            &[page.id],
            &HashMap::from([(
                page.id,
                KnownDocumentState {
                    state_vector: restored_doc.state_vector().encode_v1(),
                    snapshot_epoch: 1,
                },
            )]),
        )
        .await
        .unwrap();
    let loaded_current = current_since.get(&page.id).unwrap().as_ref().unwrap();
    assert!(loaded_current.is_since());
    assert_eq!(loaded_current.snapshot_epoch, 1);

    let all_after_restore = docs
        .list_document_snapshots(page.id, None, 10)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        all_after_restore
            .iter()
            .map(|s| s.counter)
            .collect::<Vec<_>>(),
        vec![3, 2, 1]
    );

    let fast_forwarded = docs
        .restore_document_snapshot(page.id, snap3.id, alice.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(fast_forwarded.snapshot_epoch, 2);
    let ff_loaded = docs.load_document(page.id).await.unwrap().unwrap();
    let ff_doc = CrdtDocument::rebuild(ff_loaded.state());
    assert_eq!(
        ff_doc.snapshot().unwrap().properties.get("title"),
        Some(&json!("State 3"))
    );

    let mut post_ff = CrdtDocument::rebuild(ff_loaded.state());
    let post_sv = post_ff.state_vector();
    post_ff.set_property("title", &json!("State 4")).unwrap();
    let post_update = post_ff.encode_state_since(&post_sv);
    assert!(matches!(
        docs.append_update_fenced(page.id, alice.id, &post_update, None, Some(2))
            .await
            .unwrap(),
        Some(UpdateOutcome::Stored(_))
    ));

    assert_eq!(
        docs.list_snapshot_referrer_document_ids(blob_id)
            .await
            .unwrap(),
        vec![page.id]
    );

    docs.update_document_properties(
        blob_id,
        &json!({
            "content_type": "blob",
            "state": "stored",
            "path": blob_hash,
            "sha256": blob_hash,
            "media_type": "image/png",
            "name": "snapshot-asset.png",
            "size": 128,
            "referrers": [],
        }),
    )
    .await
    .unwrap();
    docs.update_document_properties(
        pending_blob_id,
        &json!({
            "content_type": "blob",
            "state": "pending",
            "referrers": [],
        }),
    )
    .await
    .unwrap();

    let future = chrono::Utc::now() + chrono::Duration::days(1);
    let purged_unreferenced = docs.purge_unreferenced_blobs(future).await.unwrap();
    assert_eq!(purged_unreferenced, 0);
    assert!(docs.get_document_summary(blob_id).await.unwrap().is_some());

    let purged_pending = docs.purge_pending_blobs(future).await.unwrap();
    assert_eq!(purged_pending, 0);
    assert!(
        docs.get_document_summary(pending_blob_id)
            .await
            .unwrap()
            .is_some()
    );

    docs.delete_document(page.id, alice.id).await.unwrap();
    docs.purge_trashed_before(future).await.unwrap();
    assert!(
        docs.list_snapshot_referrer_document_ids(blob_id)
            .await
            .unwrap()
            .is_empty()
    );
    let purged_pending_after = docs.purge_pending_blobs(future).await.unwrap();
    assert_eq!(purged_pending_after, 1);
    assert!(
        docs.get_document_summary(pending_blob_id)
            .await
            .unwrap()
            .is_none()
    );
    let purged_after_delete = docs.purge_unreferenced_blobs(future).await.unwrap();
    assert_eq!(purged_after_delete, 1);
    assert!(docs.get_document_summary(blob_id).await.unwrap().is_none());

    let untyped = docs
        .create_document(&json!({
            "folder": "work",
            "title": "Untyped Snapshot Doc",
        }))
        .await
        .unwrap();
    let untyped_snap = docs
        .create_document_snapshot(untyped.id, alice.id)
        .await
        .unwrap()
        .unwrap();
    docs.restore_document_snapshot(untyped.id, untyped_snap.id, bob.id)
        .await
        .unwrap()
        .unwrap();
    let untyped_after = docs
        .get_document_summary(untyped.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        untyped_after.properties.get("title"),
        Some(&json!("Untyped Snapshot Doc"))
    );
    let untyped_activity = docs
        .get_document_activity(untyped.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(untyped_activity.author_id, Some(alice.id));
    assert_eq!(untyped_activity.last_editor_id, Some(bob.id));

    let reverse_doc = docs
        .create_document(&json!({
            "content_type": "page",
            "folder": "work",
        }))
        .await
        .unwrap();
    let reverse_snap = docs
        .create_document_snapshot(reverse_doc.id, alice.id)
        .await
        .unwrap()
        .unwrap();
    let mut reverse_crdt = CrdtDocument::new();
    reverse_crdt
        .declare_page(&reverse_doc.id.to_string())
        .unwrap();
    reverse_crdt.set_property("title", &json!("New")).unwrap();
    docs.append_update(reverse_doc.id, alice.id, &reverse_crdt.encode_state())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        docs.get_document_summary(reverse_doc.id)
            .await
            .unwrap()
            .unwrap()
            .properties
            .get("title"),
        Some(&json!("New"))
    );
    docs.restore_document_snapshot(reverse_doc.id, reverse_snap.id, bob.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        docs.get_document_summary(reverse_doc.id)
            .await
            .unwrap()
            .unwrap()
            .properties
            .get("title"),
        None,
        "restoring earlier no-title snapshot must clear CRDT-set title"
    );

    let custom_doc = docs
        .create_document(&json!({
            "folder": "work",
            "title": "SQL Only Title",
        }))
        .await
        .unwrap();
    let mut custom_crdt = CrdtDocument::new();
    custom_crdt.set_property("note", &json!("v1")).unwrap();
    docs.append_update(custom_doc.id, alice.id, &custom_crdt.encode_state())
        .await
        .unwrap()
        .unwrap();
    docs.update_document_properties(custom_doc.id, &json!({ "title": "SQL Only Title" }))
        .await
        .unwrap()
        .unwrap();
    let custom_snap = docs
        .create_document_snapshot(custom_doc.id, alice.id)
        .await
        .unwrap()
        .unwrap();
    let mut custom_crdt_bob = CrdtDocument::rebuild(&custom_crdt.encode_state());
    let sv_custom = custom_crdt_bob.state_vector();
    custom_crdt_bob.set_property("note", &json!("v2")).unwrap();
    docs.append_update(
        custom_doc.id,
        bob.id,
        &custom_crdt_bob.encode_state_since(&sv_custom),
    )
    .await
    .unwrap()
    .unwrap();
    docs.update_document_properties(custom_doc.id, &json!({ "title": "SQL Only Title" }))
        .await
        .unwrap()
        .unwrap();
    docs.restore_document_snapshot(custom_doc.id, custom_snap.id, bob.id)
        .await
        .unwrap()
        .unwrap();
    let custom_after = docs
        .get_document_summary(custom_doc.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(custom_after.properties.get("note"), Some(&json!("v1")));
    assert_eq!(
        custom_after.properties.get("title"),
        Some(&json!("SQL Only Title"))
    );
}

#[allow(clippy::too_many_lines)]
pub(crate) async fn document_snapshot_restore_reprojects_all_indexes_contract(
    backend: &dyn ContractBackend,
) {
    const OWN_POLL_V1: &str = "33333333-3333-4333-8333-333333333301";
    const OWN_POLL_V2: &str = "33333333-3333-4333-8333-333333333302";
    const DEP_POLL: &str = "33333333-3333-4333-8333-333333333399";

    let docs = backend.documents();
    let users = backend.users();
    users.ensure_group("member").await.unwrap();
    let alice = member("snap_reproject_alice");
    let bob = member("snap_reproject_bob");
    users.create_user(&alice).await.unwrap();
    users.create_user(&bob).await.unwrap();

    let source_page = docs
        .create_document(&json!({
            "content_type": "page",
            "folder": "work",
            "title": "Seed",
        }))
        .await
        .unwrap();
    let source_id_str = source_page.id.to_string();

    let dependent_page = docs
        .create_document(&json!({
            "content_type": "page",
            "folder": "work",
            "title": "Dependent",
        }))
        .await
        .unwrap();
    let dep_id_str = dependent_page.id.to_string();

    let loaded0 = docs.load_document(source_page.id).await.unwrap().unwrap();
    let mut src_crdt = CrdtDocument::rebuild(loaded0.state());
    src_crdt.declare_page(&source_id_str).unwrap();
    let sv0 = src_crdt.state_vector();
    src_crdt
        .set_property("title", &json!("Alpha Snapshot"))
        .unwrap();
    let status_prop_id = src_crdt
        .create_property(
            &source_id_str,
            "status",
            &json!({ "type": "string", "value": "open" }),
            1,
        )
        .unwrap();
    let cutoff_prop_id = src_crdt
        .create_property(
            &source_id_str,
            "cutoff",
            &json!({ "type": "date", "value": "2030-07-10" }),
            2,
        )
        .unwrap();
    src_crdt
        .add_block(
            &json!({
                "id": "blk-v1",
                "type": "text",
                "value": "<p>aurora lantern checkpoint</p>",
            }),
            None,
            None,
        )
        .unwrap();
    src_crdt
        .add_block(
            &json!({
                "id": OWN_POLL_V1,
                "type": "poll",
                "poll": {
                    "question": "V1 vote",
                    "deadline": "2030-08-01"
                }
            }),
            None,
            None,
        )
        .unwrap();
    src_crdt.set_mention(&alice.id.to_string()).unwrap();
    src_crdt.set_commenter(&alice.id.to_string()).unwrap();
    let keep_def = json!({
        "name": "Keep Schedule",
        "enabled": true,
        "rules": [{
            "on": "<expression v=\"1\">every(time.hour)</expression>",
            "then": [{
                "kind": "set",
                "target": { "value": { "doc": source_id_str, "property": status_prop_id } },
                "value": "<expression v=\"1\">\"open\"</expression>"
            }]
        }]
    });
    let poll_v1_chip = format!(r#"<value block="{OWN_POLL_V1}" doc="{source_id_str}"/>"#);
    let v1_auto_def = json!({
        "name": "V1 Poll Auto",
        "enabled": true,
        "rules": [{
            "on": format!(r#"<expression v="1">{poll_v1_chip}.deadline</expression>"#),
            "then": [{
                "kind": "set",
                "target": { "value": { "doc": source_id_str, "property": status_prop_id } },
                "value": "<expression v=\"1\">\"done\"</expression>"
            }]
        }]
    });
    src_crdt.set_automation("auto_keep", &keep_def).unwrap();
    src_crdt.set_automation("auto_v1", &v1_auto_def).unwrap();
    let u1 = src_crdt.encode_state_since(&sv0);
    docs.append_update_fenced(source_page.id, alice.id, &u1, None, Some(0))
        .await
        .unwrap();

    let dep_loaded0 = docs
        .load_document(dependent_page.id)
        .await
        .unwrap()
        .unwrap();
    let mut dep_crdt = CrdtDocument::rebuild(dep_loaded0.state());
    dep_crdt.declare_page(&dep_id_str).unwrap();
    let dep_sv0 = dep_crdt.state_vector();
    let dep_log_id = dep_crdt
        .create_property(
            &dep_id_str,
            "log",
            &json!({ "type": "string", "value": "" }),
            1,
        )
        .unwrap();
    dep_crdt
        .add_block(
            &json!({
                "id": DEP_POLL,
                "type": "poll",
                "poll": {
                    "question": "Follow source cutoff",
                    "deadlineRef": { "$ref": source_id_str, "property": "cutoff" }
                }
            }),
            None,
            None,
        )
        .unwrap();
    let dep_poll_chip = format!(r#"<value block="{DEP_POLL}" doc="{dep_id_str}"/>"#);
    dep_crdt
        .set_automation(
            "dep_auto",
            &json!({
                "name": "Dependent Deadline",
                "enabled": true,
                "rules": [{
                    "on": format!(r#"<expression v="1">{dep_poll_chip}.deadline</expression>"#),
                    "then": [{
                        "kind": "set",
                        "target": { "value": { "doc": dep_id_str, "property": dep_log_id } },
                        "value": r#"<expression v="1">trigger.deadline</expression>"#
                    }]
                }]
            }),
        )
        .unwrap();
    let dep_u1 = dep_crdt.encode_state_since(&dep_sv0);
    docs.append_update_fenced(dependent_page.id, alice.id, &dep_u1, None, Some(0))
        .await
        .unwrap();

    let dep_before_snap = docs
        .list_document_automations(dependent_page.id)
        .await
        .unwrap();
    assert_eq!(dep_before_snap[0].scheduled_triggers.len(), 1);
    assert_eq!(
        dep_before_snap[0].scheduled_triggers[0]
            .fire_at
            .to_rfc3339(),
        "2030-07-11T00:00:00+00:00"
    );

    let keep_before = docs
        .list_document_automations(source_page.id)
        .await
        .unwrap()
        .into_iter()
        .find(|auto| auto.automation == "auto_keep")
        .expect("auto_keep projected");

    let snap1 = docs
        .create_document_snapshot(source_page.id, alice.id)
        .await
        .unwrap()
        .unwrap();

    let sv1 = src_crdt.state_vector();
    src_crdt.set_property("title", &json!("Beta Live")).unwrap();
    src_crdt
        .set_property_value(
            &status_prop_id,
            &json!({ "type": "string", "value": "closed" }),
        )
        .unwrap();
    src_crdt
        .set_property_value(
            &cutoff_prop_id,
            &json!({ "type": "date", "value": "2030-07-20" }),
        )
        .unwrap();
    src_crdt
        .create_property(
            &source_id_str,
            "extra",
            &json!({ "type": "string", "value": "live-only" }),
            3,
        )
        .unwrap();
    src_crdt.remove_block("blk-v1").unwrap();
    src_crdt
        .add_block(
            &json!({
                "id": "blk-v2",
                "type": "text",
                "value": "<p>zephyr lighthouse override</p>",
            }),
            None,
            None,
        )
        .unwrap();
    src_crdt.remove_block(OWN_POLL_V1).unwrap();
    src_crdt
        .add_block(
            &json!({
                "id": OWN_POLL_V2,
                "type": "poll",
                "poll": {
                    "question": "V2 vote",
                    "deadline": "2030-09-15"
                }
            }),
            None,
            None,
        )
        .unwrap();
    src_crdt.remove_mention(&alice.id.to_string());
    src_crdt.set_mention(&bob.id.to_string()).unwrap();
    src_crdt.remove_commenter(&alice.id.to_string());
    src_crdt.set_commenter(&bob.id.to_string()).unwrap();
    src_crdt.remove_automation("auto_v1");
    let poll_v2_chip = format!(r#"<value block="{OWN_POLL_V2}" doc="{source_id_str}"/>"#);
    src_crdt
        .set_automation(
            "auto_v2",
            &json!({
                "name": "V2 Poll Auto",
                "enabled": true,
                "rules": [{
                    "on": format!(r#"<expression v="1">{poll_v2_chip}.deadline</expression>"#),
                    "then": [{
                        "kind": "set",
                        "target": { "value": { "doc": source_id_str, "property": status_prop_id } },
                        "value": "<expression v=\"1\">\"done\"</expression>"
                    }]
                }]
            }),
        )
        .unwrap();
    let u2 = src_crdt.encode_state_since(&sv1);
    docs.append_update_fenced(source_page.id, alice.id, &u2, None, Some(0))
        .await
        .unwrap();

    let dep_live = docs
        .list_document_automations(dependent_page.id)
        .await
        .unwrap();
    assert_eq!(
        dep_live[0].scheduled_triggers[0].fire_at.to_rfc3339(),
        "2030-07-21T00:00:00+00:00"
    );

    let ordering = QueryOrdering::Name(SortDirection::Asc);
    let query_by_status = |expected: &str| RepoDocumentQuery {
        folder: Some("work".to_string()),
        filter: Some(CollectionFilterGroup {
            match_mode: CollectionMatchMode::All,
            rules: vec![CollectionFilterRule {
                id: "r-status".to_string(),
                property: "status".to_string(),
                property_type: Some("string".to_string()),
                operator: CollectionFilterOperator::Equals,
                value: Some(expected.to_string()),
            }],
            refine: Vec::new(),
        }),
        search: None,
        ordering,
        cursor: None,
        limit: 20,
    };

    assert_eq!(
        docs.query_documents(&query_by_status("closed"))
            .await
            .unwrap()
            .into_iter()
            .map(|doc| doc.id)
            .collect::<Vec<_>>(),
        vec![source_page.id]
    );
    assert!(
        docs.query_documents(&query_by_status("open"))
            .await
            .unwrap()
            .is_empty()
    );

    let restored = docs
        .restore_document_snapshot(source_page.id, snap1.id, bob.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(restored.snapshot_epoch, 1);
    assert!(
        restored
            .section_changes
            .iter()
            .any(|change| change.section == "properties"
                && change.value.as_ref().and_then(|value| value.get("title"))
                    == Some(&json!("Alpha Snapshot")))
    );

    let summary = docs
        .get_document_summary(source_page.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(summary.properties["content_type"], json!("page"));
    assert_eq!(summary.properties["folder"], json!("work"));
    assert_eq!(summary.properties["title"], json!("Alpha Snapshot"));
    assert_eq!(
        summary.properties["status"],
        json!({ "type": "string", "value": "open" })
    );
    assert!(summary.properties.get("extra").is_none());

    assert_eq!(
        docs.query_documents(&query_by_status("open"))
            .await
            .unwrap()
            .into_iter()
            .map(|doc| doc.id)
            .collect::<Vec<_>>(),
        vec![source_page.id]
    );
    assert!(
        docs.query_documents(&query_by_status("closed"))
            .await
            .unwrap()
            .is_empty()
    );
    assert!(
        docs.query_documents(&RepoDocumentQuery {
            folder: Some("work".to_string()),
            filter: Some(CollectionFilterGroup {
                match_mode: CollectionMatchMode::All,
                rules: vec![CollectionFilterRule {
                    id: "r-extra".to_string(),
                    property: "extra".to_string(),
                    property_type: Some("string".to_string()),
                    operator: CollectionFilterOperator::IsNotEmpty,
                    value: None,
                }],
                refine: Vec::new(),
            }),
            search: None,
            ordering,
            cursor: None,
            limit: 20,
        })
        .await
        .unwrap()
        .is_empty()
    );

    let search_ids = |query: &str| {
        let parsed = parse_document_search_query(Some(query)).unwrap().unwrap();
        async move {
            docs.search_documents(&RepoDocumentSearchQuery {
                query: parsed,
                folder: Some("work".to_string()),
                include_subfolders: false,
                exclude_ids: Vec::new(),
                limit: 20,
            })
            .await
            .unwrap()
            .into_iter()
            .map(|hit| hit.document.id)
            .collect::<Vec<_>>()
        }
    };
    assert_eq!(search_ids("aurora").await, vec![source_page.id]);
    assert_eq!(search_ids("Alpha Snapshot").await, vec![source_page.id]);
    assert!(search_ids("zephyr").await.is_empty());
    assert!(search_ids("Beta Live").await.is_empty());

    assert_eq!(
        docs.list_documents_mentioning(alice.id, None, 20)
            .await
            .unwrap()
            .into_iter()
            .map(|entry| entry.document.id)
            .collect::<Vec<_>>(),
        vec![source_page.id]
    );
    assert!(
        docs.list_documents_mentioning(bob.id, None, 20)
            .await
            .unwrap()
            .is_empty()
    );

    assert_eq!(
        docs.list_documents_commented_by(alice.id, None, 20)
            .await
            .unwrap()
            .into_iter()
            .map(|entry| entry.document.id)
            .collect::<Vec<_>>(),
        vec![source_page.id]
    );
    assert!(
        docs.list_documents_commented_by(bob.id, None, 20)
            .await
            .unwrap()
            .is_empty()
    );

    let autos_after = docs
        .list_document_automations(source_page.id)
        .await
        .unwrap();
    let auto_ids: Vec<&str> = autos_after
        .iter()
        .map(|auto| auto.automation.as_str())
        .collect();
    assert_eq!(auto_ids, vec!["auto_keep", "auto_v1"]);
    assert_eq!(autos_after[0].anchor_at, keep_before.anchor_at);
    assert_eq!(autos_after[1].scheduled_triggers.len(), 1);
    assert_eq!(
        autos_after[1].scheduled_triggers[0].fire_at.to_rfc3339(),
        "2030-08-02T00:00:00+00:00"
    );

    let dep_after = docs
        .list_document_automations(dependent_page.id)
        .await
        .unwrap();
    assert_eq!(dep_after[0].scheduled_triggers.len(), 1);
    assert_eq!(
        dep_after[0].scheduled_triggers[0].fire_at.to_rfc3339(),
        "2030-07-11T00:00:00+00:00"
    );

    let activity = docs
        .get_document_activity(source_page.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(activity.author_id, Some(alice.id));
    assert_eq!(activity.last_editor_id, Some(bob.id));
    assert_eq!(
        docs.list_user_activity(bob.id, None, 20)
            .await
            .unwrap()
            .into_iter()
            .map(|entry| entry.document.id)
            .collect::<Vec<_>>(),
        vec![source_page.id]
    );
}
