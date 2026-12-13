use super::*;
use planrs_api::{SubjectId, UserId};
use serde_json::json;

const ROOT_FOLDER: &str = "0190a000-0000-7000-8000-000000000001";
const PROJECTS_FOLDER: &str = concat!(
    "0190a000-0000-7000-8000-000000000001",
    "/0190a000-0000-7000-8000-000000000002"
);

fn document(id: DocumentId, content_type: &str) -> ApiDocumentSummary {
    ApiDocumentSummary {
        id,
        created_at: "2026-11-26T00:00:00Z".to_string(),
        updated_at: "2026-11-26T00:00:00Z".to_string(),
        deleted_at: None,
        deleted_by: None,
        properties: json!({
            "title": format!("Title {id}"),
            "content_type": content_type,
            "folder": ROOT_FOLDER
        }),
    }
}

// FR-SYNC-003
#[test]
fn core_imports_a_workspace_whose_relations_include_a_system_grant() {
    let mut core = WorkspaceCore::new();
    let page = DocumentId::new();
    let documents = vec![document(page, "page")];
    let admin = SubjectId::user(UserId::new());
    let relations = vec![
        ApiAccessRelation {
            subject_id: admin.clone(),
            object_type: "system".to_string(),
            object_id: "planrs".into(),
            relation: "admin".to_string(),
        },
        // A relation kind this build does not know.
        ApiAccessRelation {
            subject_id: admin.clone(),
            object_type: "folder".to_string(),
            object_id: ROOT_FOLDER.into(),
            relation: "commenter".to_string(),
        },
        ApiAccessRelation {
            subject_id: admin,
            object_type: "document".to_string(),
            object_id: page.to_string().as_str().into(),
            relation: "owner".to_string(),
        },
    ];

    core.import_workspace(
        &serde_json::to_string(&documents).unwrap(),
        &serde_json::to_string(&relations).unwrap(),
        r#"["admin"]"#,
        "[]",
    )
    .unwrap();

    assert!(core.can_write(&page.to_string()));
}

#[test]
fn core_exposes_folder_create_permission() {
    let mut core = WorkspaceCore::new();
    let documents = vec![document(DocumentId::new(), "page")];
    let relations = vec![ApiAccessRelation {
        subject_id: SubjectId::user(UserId::new()),
        object_type: "folder".to_string(),
        object_id: ROOT_FOLDER.into(),
        relation: "editor".to_string(),
    }];
    core.import_workspace(
        &serde_json::to_string(&documents).unwrap(),
        &serde_json::to_string(&relations).unwrap(),
        r#"["member"]"#,
        "[]",
    )
    .unwrap();

    assert!(core.can_create_folder(ROOT_FOLDER));
    assert!(core.can_create_folder(PROJECTS_FOLDER));
    assert!(!core.can_create_folder(""));
}

#[test]
fn core_owns_crdt_storage_access_and_graphql() {
    let mut core = WorkspaceCore::new();
    let doc_a = DocumentId::new();
    let doc_b = DocumentId::new();
    let documents = vec![document(doc_a, "page"), document(doc_b, "table")];
    let relations = vec![ApiAccessRelation {
        subject_id: SubjectId::user(UserId::new()),
        object_type: "document".to_string(),
        object_id: doc_a.to_string().into(),
        relation: "viewer".to_string(),
    }];
    core.import_workspace(
        &serde_json::to_string(&documents).unwrap(),
        &serde_json::to_string(&relations).unwrap(),
        r#"["member"]"#,
        "[]",
    )
    .unwrap();

    assert!(core.can_read(&doc_a.to_string()));
    assert!(!core.can_write(&doc_a.to_string()));
    assert!(!core.can_read(&doc_b.to_string()));

    let listed = core.execute("{ documents { items { id } } }", "");
    assert!(listed.contains(&doc_a.to_string()), "{listed}");
    assert!(listed.contains(&doc_b.to_string()), "{listed}");

    let mut crdt = CrdtDocument::default();
    crdt.set_property("title", &json!("Updated title")).unwrap();
    core.apply_update(&doc_a.to_string(), &crdt.encode_state())
        .unwrap();
    let document_query = format!("{{ document(id: \"{doc_a}\") {{ title }} }}");
    let updated = core.execute(&document_query, "");
    assert!(updated.contains("Updated title"), "{updated}");

    let snapshot = core.snapshot().unwrap();
    let mut restored = WorkspaceCore::new();
    assert!(restored.restore(&snapshot));
    let updated = restored.execute(&document_query, "");
    assert!(updated.contains("Updated title"), "{updated}");
    assert!(restored.can_read(&doc_a.to_string()));
    assert!(!restored.can_read(&doc_b.to_string()));

    // Bytes in any other layout are refused and leave the core as it was:
    // an empty blob, a snapshot of an earlier format (no magic prefix),
    // and a truncated one.
    for foreign in [
        &[][..],
        &[1, 0, 0, 0, 9, 9][..],
        &snapshot[..snapshot.len() / 2],
    ] {
        assert!(!restored.restore(foreign));
        assert!(restored.can_read(&doc_a.to_string()));
    }

    let offline = vec![document(doc_a, "page"), document(doc_b, "page")];
    let mut scoped = WorkspaceCore::new();
    let offline_set = serde_json::to_string(&[doc_a.to_string()]).unwrap();
    scoped
        .import_workspace(
            &serde_json::to_string(&offline).unwrap(),
            "[]",
            r#"["member"]"#,
            &offline_set,
        )
        .unwrap();
    let listed = scoped.execute("{ documents { items { id } } }", "");
    assert!(listed.contains(&doc_a.to_string()), "{listed}");
    assert!(!listed.contains(&doc_b.to_string()), "{listed}");

    // Re-importing the server projection drops local CRDT state for
    // documents that no longer exist (for example after a trash purge).
    let mut pruned = WorkspaceCore::new();
    pruned
        .import_workspace(
            &serde_json::to_string(&documents).unwrap(),
            "[]",
            r#"["member"]"#,
            "[]",
        )
        .unwrap();
    let mut crdt_b = CrdtDocument::default();
    crdt_b
        .set_property("title", &json!("Removed later"))
        .unwrap();
    pruned
        .apply_update(&doc_b.to_string(), &crdt_b.encode_state())
        .unwrap();
    assert!(pruned.documents.contains_key(&doc_b.to_string()));
    let mut crdt_a = CrdtDocument::default();
    crdt_a.set_property("title", &json!("Kept")).unwrap();
    pruned
        .apply_update(&doc_a.to_string(), &crdt_a.encode_state())
        .unwrap();
    pruned
        .import_workspace(
            &serde_json::to_string(&[document(doc_a, "page")]).unwrap(),
            "[]",
            r#"["member"]"#,
            "[]",
        )
        .unwrap();
    assert!(pruned.documents.contains_key(&doc_a.to_string()));
    assert!(!pruned.documents.contains_key(&doc_b.to_string()));
}

fn row(core: &WorkspaceCore, id: DocumentId) -> Value {
    serde_json::from_str(
        &core
            .graphql
            .document(&id.to_string())
            .unwrap()
            .unwrap()
            .properties,
    )
    .unwrap()
}

fn imported(documents: &[ApiDocumentSummary]) -> WorkspaceCore {
    let mut core = WorkspaceCore::new();
    core.import_workspace(
        &serde_json::to_string(documents).unwrap(),
        "[]",
        r#"["member"]"#,
        "[]",
    )
    .unwrap();
    core
}

/// The update `edit` makes on `document`.
fn edit(document: &mut CrdtDocument, edit: impl FnOnce(&mut CrdtDocument)) -> Vec<u8> {
    document.enable_update_recording();
    document.take_recorded_update().unwrap();
    edit(document);
    document.take_recorded_update().unwrap()
}

// FR-SYNC-003 (DR-0068 6a-3a): a change of the properties rebuilds the
// row from the keys only it holds and the properties the document
// reads, so a property removed leaves the row; an update that changes
// no property leaves the row as it is.
#[test]
fn a_property_removed_leaves_the_row() {
    let page = DocumentId::new();
    let mut core = imported(&[document(page, "page")]);
    // Properties by name: a page read by id is the test below.
    core.pages_by_id = false;
    let mut crdt = CrdtDocument::default();
    crdt.set_property("title", &json!("Plan")).unwrap();
    crdt.set_property("Status", &json!("Open")).unwrap();
    core.apply_update(&page.to_string(), &crdt.encode_state())
        .unwrap();
    assert_eq!(
        row(&core, page),
        json!({
            "title": "Plan",
            "Status": "Open",
            "content_type": "page",
            "folder": ROOT_FOLDER
        })
    );
    let update = edit(&mut crdt, |crdt| crdt.remove_property("Status").unwrap());
    core.apply_update(&page.to_string(), &update).unwrap();
    assert_eq!(
        row(&core, page),
        json!({ "title": "Plan", "content_type": "page", "folder": ROOT_FOLDER })
    );
    let update = edit(&mut crdt, |crdt| {
        crdt.define_shape("page".into(), std::collections::BTreeMap::new())
            .unwrap();
    });
    core.graphql
        .upsert_document(DocumentInput {
            id: page.to_string(),
            created_at: "2026-11-26T00:00:00Z".into(),
            updated_at: "2026-11-26T00:00:00Z".into(),
            deleted_at: None,
            deleted_by: None,
            properties: json!({ "title": "Kept", "content_type": "page" }).to_string(),
        })
        .unwrap();
    core.apply_update(&page.to_string(), &update).unwrap();
    assert_eq!(
        row(&core, page),
        json!({ "title": "Kept", "content_type": "page" })
    );
}

// FR-SYNC-003 (DR-0068 6a-3a): a blob's `referrers` and `path`, which
// only its row holds, stay when its properties change.
#[test]
fn a_rebuilt_row_keeps_the_keys_only_the_row_holds() {
    let blob = DocumentId::new();
    let mut summary = document(blob, "blob");
    summary.properties["referrers"] = json!([ROOT_FOLDER]);
    summary.properties["path"] = json!("ab12");
    summary.properties["media_type"] = json!("image/png");
    summary.properties["size"] = json!(3);
    let mut core = imported(&[summary]);
    let mut crdt = CrdtDocument::default();
    crdt.set_property("title", &json!("photo.png")).unwrap();
    core.apply_update(&blob.to_string(), &crdt.encode_state())
        .unwrap();
    assert_eq!(
        row(&core, blob),
        json!({
            "title": "photo.png",
            "content_type": "blob",
            "folder": ROOT_FOLDER,
            "referrers": [ROOT_FOLDER],
            "path": "ab12",
            "media_type": "image/png",
            "size": 3
        })
    );
}

// FR-SYNC-003 (DR-0068 6a-3a): another document's row keeps only the
// structural keys, so a `path` its document removed leaves the row.
#[test]
fn a_rebuilt_row_keeps_a_blobs_keys_only_for_a_blob() {
    let page = DocumentId::new();
    let mut summary = document(page, "page");
    summary.properties["path"] = json!("stale");
    summary.properties["referrers"] = json!([ROOT_FOLDER]);
    let mut core = imported(&[summary]);
    let mut crdt = CrdtDocument::default();
    crdt.set_property("path", &json!("a/b")).unwrap();
    core.apply_update(&page.to_string(), &crdt.encode_state())
        .unwrap();
    assert_eq!(row(&core, page)["path"], json!("a/b"));
    assert!(row(&core, page).get("referrers").is_none());
    let update = edit(&mut crdt, |crdt| crdt.remove_property("path").unwrap());
    core.apply_update(&page.to_string(), &update).unwrap();
    assert_eq!(
        row(&core, page),
        json!({ "content_type": "page", "folder": ROOT_FOLDER })
    );
}

// FR-SYNC-003 (DR-0068 6a-3a): an import replaces the rows of the
// documents the core holds; the next update of one rebuilds its row
// from the document, even one that changes no property.
#[test]
fn an_import_makes_the_next_update_rebuild_the_row() {
    let page = DocumentId::new();
    let mut core = imported(&[document(page, "page")]);
    core.pages_by_id = false;
    let mut crdt = CrdtDocument::default();
    crdt.set_property("title", &json!("Plan")).unwrap();
    crdt.set_property("Status", &json!("Open")).unwrap();
    core.apply_update(&page.to_string(), &crdt.encode_state())
        .unwrap();
    let mut stale = document(page, "page");
    stale.properties["Gone"] = json!("x");
    core.import_workspace(
        &serde_json::to_string(&[stale]).unwrap(),
        "[]",
        r#"["member"]"#,
        "[]",
    )
    .unwrap();
    assert_eq!(row(&core, page)["Gone"], json!("x"));
    let update = edit(&mut crdt, |crdt| {
        crdt.define_shape("page".into(), std::collections::BTreeMap::new())
            .unwrap();
    });
    core.apply_update(&page.to_string(), &update).unwrap();
    let rebuilt = json!({
        "title": "Plan",
        "Status": "Open",
        "content_type": "page",
        "folder": ROOT_FOLDER
    });
    assert_eq!(row(&core, page), rebuilt);
    assert!(core.rows_replaced.is_empty());
}

// FR-PROP-094, FR-PROP-101 (DR-0068 6a-3a): with pages read by id, a
// page's document is declared from its row's content type, here and
// when restored, and its row holds the projection; any other
// document keeps its properties by name. On since the switch (6a-3c).
#[test]
fn a_page_is_declared_from_its_row_and_its_row_holds_the_projection() {
    let page = DocumentId::new();
    let table = DocumentId::new();
    let mut core = imported(&[document(page, "page"), document(table, "table")]);
    assert!(core.pages_by_id);
    let mut crdt = CrdtDocument::default();
    crdt.set_property("title", &json!("Plan")).unwrap();
    crdt.set_property("Old", &json!("by name")).unwrap();
    crdt.declare_page(&page.to_string()).unwrap();
    let id = crdt
        .create_property(&page.to_string(), "Status", &json!("Open"), 1)
        .unwrap();
    core.apply_update(&page.to_string(), &crdt.encode_state())
        .unwrap();
    core.apply_update(&table.to_string(), &crdt.encode_state())
        .unwrap();
    assert_eq!(
        row(&core, page),
        json!({
            "title": "Plan",
            "Status": "Open",
            "content_type": "page",
            "folder": ROOT_FOLDER
        })
    );
    assert_eq!(row(&core, table)["Old"], json!("by name"));
    let update = edit(&mut crdt, |crdt| {
        crdt.rename_property(&id, "State").unwrap();
    });
    core.apply_update(&page.to_string(), &update).unwrap();
    assert_eq!(row(&core, page)["State"], json!("Open"));
    assert!(row(&core, page).get("Status").is_none());

    let mut restored = WorkspaceCore::new();
    restored.pages_by_id = true;
    assert!(restored.restore(&core.snapshot().unwrap()));
    assert!(restored.documents[&page.to_string()].reads_properties_by_id());
    assert!(!restored.documents[&table.to_string()].reads_properties_by_id());
    let mut dark = WorkspaceCore::new();
    dark.pages_by_id = false;
    assert!(dark.restore(&core.snapshot().unwrap()));
    assert!(!dark.documents[&page.to_string()].reads_properties_by_id());
}

// FR-PROP-094, FR-PROP-101 (DR-0068 6a-3b): an import that changes a
// held document's content type declares it again from its row as it is
// now, keeping its state; its next update rebuilds the row from it.
#[test]
fn an_import_that_changes_a_content_type_declares_the_document_again() {
    let id = DocumentId::new();
    let page_id = id.to_string();
    let mut core = WorkspaceCore::new();
    core.pages_by_id = true;
    let import = |core: &mut WorkspaceCore, content_type: &str| {
        core.import_workspace(
            &serde_json::to_string(&[document(id, content_type)]).unwrap(),
            "[]",
            r#"["member"]"#,
            "[]",
        )
        .unwrap();
    };
    import(&mut core, "note");
    let mut device = CrdtDocument::default();
    device.declare_page(&page_id).unwrap();
    let status = device
        .create_property(&page_id, "Status", &json!("Open"), 10)
        .unwrap();
    core.apply_update(&page_id, &device.encode_state()).unwrap();
    assert!(!core.documents[&page_id].reads_properties_by_id());
    assert!(row(&core, id).get("Status").is_none());

    import(&mut core, "page");
    assert!(core.documents[&page_id].reads_properties_by_id());
    let update = edit(&mut device, |device| {
        device.set_property_value(&status, &json!("Done")).unwrap();
    });
    core.apply_update(&page_id, &update).unwrap();
    assert_eq!(row(&core, id)["Status"], json!("Done"));

    import(&mut core, "note");
    assert!(!core.documents[&page_id].reads_properties_by_id());
}

// FR-PROP-094, FR-PROP-092, FR-PROP-101 (DR-0068 6a-3b): the cases the
// server's PostgreSQL tests prove, here for parity: with pages read by
// id, a rename moves the row's key, a removal drops it, of two
// properties carrying one name the oldest is in the row, and a table
// row keeps its properties by name.
#[test]
fn a_page_read_by_id_holds_the_projection_in_its_row_as_the_server_lists_it() {
    let page = DocumentId::new();
    let table_row = DocumentId::new();
    let mut core = WorkspaceCore::new();
    core.pages_by_id = true;
    core.import_workspace(
        &serde_json::to_string(&[document(page, "page"), document(table_row, "page")]).unwrap(),
        "[]",
        r#"["member"]"#,
        "[]",
    )
    .unwrap();
    let page_id = page.to_string();
    let mut device = CrdtDocument::default();
    device.set_property("title", &json!("Plan")).unwrap();
    device.declare_page(&page_id).unwrap();
    let status = device
        .create_property(&page_id, "Status", &json!("Open"), 10)
        .unwrap();
    core.apply_update(&page_id, &device.encode_state()).unwrap();
    assert_eq!(row(&core, page)["Status"], json!("Open"));

    let update = edit(&mut device, |device| {
        device.rename_property(&status, "State").unwrap();
    });
    core.apply_update(&page_id, &update).unwrap();
    assert_eq!(row(&core, page)["State"], json!("Open"));
    assert!(row(&core, page).get("Status").is_none());

    let update = edit(&mut device, |device| {
        device.remove_property_by_id(&status).unwrap();
    });
    core.apply_update(&page_id, &update).unwrap();
    assert!(row(&core, page).get("State").is_none());

    let mut other = CrdtDocument::restore(&device.encode_state(), &[]).unwrap();
    other.declare_page(&page_id).unwrap();
    let newer = edit(&mut device, |device| {
        device
            .create_property(&page_id, "Due", &json!("newer"), 30)
            .unwrap();
    });
    let older = edit(&mut other, |other| {
        let was = other
            .create_property(&page_id, "Was", &json!("older"), 20)
            .unwrap();
        other.rename_property(&was, "Due").unwrap();
    });
    core.apply_update(&page_id, &newer).unwrap();
    core.apply_update(&page_id, &older).unwrap();
    assert_eq!(row(&core, page)["Due"], json!("older"));
    assert_eq!(
        row(&core, page),
        json!({
            "title": "Plan",
            "Due": "older",
            "content_type": "page",
            "folder": ROOT_FOLDER
        })
    );

    let mut table_device = CrdtDocument::default();
    table_device
        .set_property("source", &json!(ROOT_FOLDER))
        .unwrap();
    table_device.set_property("Done", &json!(true)).unwrap();
    core.apply_update(&table_row.to_string(), &table_device.encode_state())
        .unwrap();
    assert_eq!(row(&core, table_row)["Done"], json!(true));
}

// FR-ACCESS-016: offline fallback preserves `system:workspace` admin grants
// across `import_workspace`, local GraphQL `relations`, and snapshot restore.
#[test]
fn core_preserves_system_workspace_relations_across_import_query_and_restore() {
    let mut core = WorkspaceCore::new();
    let page = DocumentId::new();
    let documents = vec![document(page, "page")];
    let admin_group = SubjectId::parse("group:admin").unwrap();
    let relations = vec![
        ApiAccessRelation {
            subject_id: admin_group,
            object_type: "system".to_string(),
            object_id: "workspace".into(),
            relation: "admin".to_string(),
        },
        ApiAccessRelation {
            subject_id: SubjectId::user(UserId::new()),
            object_type: "document".to_string(),
            object_id: page.to_string().into(),
            relation: "viewer".to_string(),
        },
    ];

    core.import_workspace(
        &serde_json::to_string(&documents).unwrap(),
        &serde_json::to_string(&relations).unwrap(),
        r#"["admin"]"#,
        "[]",
    )
    .unwrap();

    let query = "{ relations { subjectId objectType objectId relation } }";
    let listed = core.execute(query, "");
    assert!(listed.contains("\"subjectId\":\"group:admin\""), "{listed}");
    assert!(listed.contains("\"objectType\":\"system\""), "{listed}");
    assert!(listed.contains("\"objectId\":\"workspace\""), "{listed}");
    assert!(listed.contains("\"relation\":\"admin\""), "{listed}");
    assert!(core.can_create_folder(ROOT_FOLDER));

    let snapshot = core.snapshot().unwrap();
    let mut restored = WorkspaceCore::new();
    assert!(restored.restore(&snapshot));
    let restored_listed = restored.execute(query, "");
    assert!(
        restored_listed.contains("\"objectType\":\"system\""),
        "{restored_listed}"
    );
    assert!(
        restored_listed.contains("\"objectId\":\"workspace\""),
        "{restored_listed}"
    );
    assert!(
        restored_listed.contains("\"relation\":\"admin\""),
        "{restored_listed}"
    );
    assert!(restored.can_create_folder(ROOT_FOLDER));
}

// FR-TRASH-001, FR-TRASH-005: trashed documents are read-only for
// authenticated readers and completely unreadable (including via blob
// referrers) for public principals, both after import and after restore.
#[test]
fn trashed_documents_follow_server_effective_access_semantics() {
    let page = DocumentId::new();
    let blob = DocumentId::new();
    let mut trashed_page = document(page, "page");
    trashed_page.deleted_at = Some("2026-12-01T00:00:00Z".to_string());
    let mut blob_doc = document(blob, "blob");
    blob_doc.properties["referrers"] = json!([page.to_string()]);
    blob_doc
        .properties
        .as_object_mut()
        .unwrap()
        .remove("folder");

    // Authenticated editor: trashed page is readable, never writable.
    let mut member_core = WorkspaceCore::new();
    let member_relations = vec![ApiAccessRelation {
        subject_id: SubjectId::user(UserId::new()),
        object_type: "folder".to_string(),
        object_id: ROOT_FOLDER.into(),
        relation: "editor".to_string(),
    }];
    member_core
        .import_workspace(
            &serde_json::to_string(&[trashed_page.clone(), blob_doc.clone()]).unwrap(),
            &serde_json::to_string(&member_relations).unwrap(),
            r#"["member"]"#,
            "[]",
        )
        .unwrap();
    assert!(member_core.can_read(&page.to_string()));
    assert!(!member_core.can_write(&page.to_string()));

    let snapshot = member_core.snapshot().unwrap();
    let mut restored_member = WorkspaceCore::new();
    assert!(restored_member.restore(&snapshot));
    assert!(restored_member.can_read(&page.to_string()));
    assert!(!restored_member.can_write(&page.to_string()));

    // Public principal: trashed page and any blob referenced only by it are unreadable.
    let mut public_core = WorkspaceCore::new();
    let public_relations = vec![ApiAccessRelation {
        subject_id: SubjectId::public(),
        object_type: "document".to_string(),
        object_id: page.to_string().into(),
        relation: "viewer".to_string(),
    }];
    public_core
        .import_workspace(
            &serde_json::to_string(&[trashed_page, blob_doc]).unwrap(),
            &serde_json::to_string(&public_relations).unwrap(),
            "null",
            "[]",
        )
        .unwrap();
    assert!(!public_core.can_read(&page.to_string()));
    assert!(!public_core.can_write(&page.to_string()));
    assert!(!public_core.can_read(&blob.to_string()));

    let public_snapshot = public_core.snapshot().unwrap();
    let mut restored_public = WorkspaceCore::new();
    assert!(restored_public.restore(&public_snapshot));
    assert!(!restored_public.can_read(&page.to_string()));
    assert!(!restored_public.can_read(&blob.to_string()));
}

#[test]
fn offline_set_filter_follows_up_to_max_ancestors_hops() {
    // Build a 26-hop parent chain (27 documents: root..leaf). Selecting only
    // the leaf keeps the leaf plus its 25 nearest ancestors (MAX_ANCESTORS = 25),
    // exceeding the former hardcoded limit of 16.
    let ids: Vec<DocumentId> = (0..=26).map(|_| DocumentId::new()).collect();
    let mut docs = Vec::with_capacity(ids.len());
    for (index, &id) in ids.iter().enumerate() {
        let mut doc = document(id, "page");
        if index > 0 {
            doc.properties["parent"] = json!(ids[index - 1].to_string());
        }
        docs.push(doc);
    }

    let leaf = ids[26];
    let kept = filter_documents(&docs, &[leaf.to_string()], false);
    let kept_ids: HashSet<DocumentId> = kept.iter().map(|doc| doc.id).collect();
    assert_eq!(kept_ids.len(), MAX_ANCESTORS + 1);
    for &id in &ids[1..] {
        assert!(kept_ids.contains(&id), "missing ancestor {id}");
    }
    assert!(!kept_ids.contains(&ids[0]));
}

// FR-ACCESS-017, FR-ACCESS-018, FR-REL-043: WorkspaceCore preserves `none`
// and `inherit = none` through import, snapshot/restore, and local GraphQL.
#[test]
fn workspace_core_preserves_inheritance_breaks_and_revocations() {
    let root = "0190a000-0000-7000-8000-000000000001";
    let private_folder = format!("{root}/0190a000-0000-7000-8000-000000000099");
    let doc_id = DocumentId::new();
    let mut doc = document(doc_id, "page");
    doc.properties["folder"] = json!(private_folder);
    let user = SubjectId::user(UserId::new());
    let relations = vec![
        ApiAccessRelation {
            subject_id: SubjectId::group("admin"),
            object_type: "system".to_string(),
            object_id: "workspace".into(),
            relation: "admin".to_string(),
        },
        ApiAccessRelation {
            subject_id: user,
            object_type: "folder".to_string(),
            object_id: root.into(),
            relation: "viewer".to_string(),
        },
        ApiAccessRelation {
            subject_id: SubjectId::inherit(),
            object_type: "folder".to_string(),
            object_id: private_folder.as_str().into(),
            relation: "none".to_string(),
        },
    ];

    let mut core = WorkspaceCore::new();
    core.import_workspace(
        &serde_json::to_string(&[doc]).unwrap(),
        &serde_json::to_string(&relations).unwrap(),
        r#"["admin"]"#,
        "[]",
    )
    .unwrap();
    assert!(core.can_read_folder(root));
    assert!(!core.can_read_folder(&private_folder));
    assert!(!core.can_read(&doc_id.to_string()));

    let snapshot = core.snapshot().unwrap();
    let mut restored = WorkspaceCore::new();
    assert!(restored.restore(&snapshot));
    assert!(!restored.can_read_folder(&private_folder));
    assert!(!restored.can_read(&doc_id.to_string()));

    let inherited = restored.execute(
        &format!(
            "{{ inheritedRelations(objectType: \"document\", objectId: \"{doc_id}\") {{ subjectId relation }} }}"
        ),
        "",
    );
    assert!(
        inherited.contains("\"inheritedRelations\":[]"),
        "{inherited}"
    );
}

// FR-REL-050, FR-TRASH-005: authenticated import retains trashed documents even
// when offline_set narrows active documents; public import omits them.
#[test]
fn workspace_core_keeps_trashed_documents_for_authenticated_principals_only() {
    let kept_active = DocumentId::new();
    let other_active = DocumentId::new();
    let trashed_id = DocumentId::new();
    let mut trashed = document(trashed_id, "page");
    trashed.deleted_at = Some("2026-12-13T10:00:00Z".to_string());
    let docs = vec![
        document(kept_active, "page"),
        document(other_active, "page"),
        trashed,
    ];
    let user = SubjectId::user(UserId::new());
    let relations = vec![
        ApiAccessRelation {
            subject_id: user,
            object_type: "folder".to_string(),
            object_id: ROOT_FOLDER.into(),
            relation: "editor".to_string(),
        },
        ApiAccessRelation {
            subject_id: SubjectId::public(),
            object_type: "folder".to_string(),
            object_id: ROOT_FOLDER.into(),
            relation: "viewer".to_string(),
        },
    ];

    let mut authed = WorkspaceCore::new();
    authed
        .import_workspace(
            &serde_json::to_string(&docs).unwrap(),
            &serde_json::to_string(&relations).unwrap(),
            r#"["member"]"#,
            &serde_json::to_string(&[kept_active.to_string()]).unwrap(),
        )
        .unwrap();
    let trashed_res = authed.execute(
        "{ documents(trashed: true) { items { id deletedAt } nextCursor } }",
        "",
    );
    assert!(
        trashed_res.contains(&trashed_id.to_string()),
        "authenticated trashed query should include trashed doc: {trashed_res}"
    );

    let mut public = WorkspaceCore::new();
    public
        .import_workspace(
            &serde_json::to_string(&docs).unwrap(),
            &serde_json::to_string(&relations).unwrap(),
            "null",
            &serde_json::to_string(&[kept_active.to_string()]).unwrap(),
        )
        .unwrap();
    let public_trashed = public.execute(
        "{ documents(trashed: true) { items { id } nextCursor } }",
        "",
    );
    assert!(
        public_trashed.contains("\"items\":[]"),
        "public trashed query must omit trashed docs: {public_trashed}"
    );
}

// FR-REL-047, FR-REL-049, FR-REL-050, FR-SESSION-012:
// - `WorkspaceCore::execute` refreshes access graph immediately after mutations
// - trashed document cursor pagination (`before`, `limit`, `nextCursor`) works offline
// - public `import_workspace` clears authenticated caches while keeping public docs
// - older snapshot format versions are rejected by `WorkspaceCore::restore`
#[test]
fn workspace_core_refreshes_access_after_mutations_paginates_trash_and_clears_public_caches() {
    let other_folder = "0190a000-0000-7000-8000-0000000000f9";
    let page_id = DocumentId::new();
    let blob_id = DocumentId::new();
    let trash_1 = DocumentId::new();
    let trash_2 = DocumentId::new();
    let trash_3 = DocumentId::new();

    let mut blob = document(blob_id, "blob");
    blob.properties["referrers"] = json!([]);
    blob.properties.as_object_mut().unwrap().remove("folder");

    let mut t1 = document(trash_1, "page");
    t1.deleted_at = Some("2026-12-13T10:01:00Z".to_string());
    let mut t2 = document(trash_2, "page");
    t2.deleted_at = Some("2026-12-13T10:02:00Z".to_string());
    let mut t3 = document(trash_3, "page");
    t3.deleted_at = Some("2026-12-13T10:03:00Z".to_string());

    let user = SubjectId::user(UserId::new());
    let relations = vec![
        ApiAccessRelation {
            subject_id: user.clone(),
            object_type: "folder".to_string(),
            object_id: ROOT_FOLDER.into(),
            relation: "editor".to_string(),
        },
        ApiAccessRelation {
            subject_id: user,
            object_type: "folder".to_string(),
            object_id: other_folder.into(),
            relation: "viewer".to_string(),
        },
    ];

    let mut core = WorkspaceCore::new();
    core.import_workspace(
        &serde_json::to_string(&[document(page_id, "page"), blob, t1, t2, t3]).unwrap(),
        &serde_json::to_string(&relations).unwrap(),
        r#"["member"]"#,
        "[]",
    )
    .unwrap();

    // Initially page is writable (in ROOT_FOLDER) and unreferenced blob is unreadable.
    assert!(core.can_write(&page_id.to_string()));
    assert!(!core.can_read(&blob_id.to_string()));

    // Adding a blob reference via `execute` immediately makes the blob readable.
    let add_ref = core.execute(
        "mutation($b: String!, $d: String!) { addBlobReference(blobId: $b, documentId: $d) }",
        &json!({ "b": blob_id.to_string(), "d": page_id.to_string() }).to_string(),
    );
    assert!(add_ref.contains("\"addBlobReference\":true"), "{add_ref}");
    assert!(core.can_read(&blob_id.to_string()));

    // Moving the page to a viewer-only folder via `execute` immediately drops write access.
    let moved = core.execute(
        "mutation($id: String!, $props: String!) { updateDocumentProperties(id: $id, propertiesJson: $props) { id folder } }",
        &json!({
            "id": page_id.to_string(),
            "props": json!({ "folder": other_folder }).to_string()
        })
        .to_string(),
    );
    assert!(moved.contains(other_folder), "{moved}");
    assert!(core.can_read(&page_id.to_string()));
    assert!(!core.can_write(&page_id.to_string()));

    // Trashed cursor pagination returns 2 items + cursor, then the final item + null cursor.
    let page1: Value = serde_json::from_str(&core.execute(
        "{ documents(trashed: true, limit: 2) { items { id } nextCursor } }",
        "",
    ))
    .unwrap();
    let p1_items = page1["data"]["documents"]["items"].as_array().unwrap();
    assert_eq!(p1_items.len(), 2);
    let cursor = page1["data"]["documents"]["nextCursor"]
        .as_str()
        .expect("expected nextCursor")
        .to_string();
    let page2: Value = serde_json::from_str(&core.execute(
        "query($before: String) { documents(trashed: true, limit: 2, before: $before) { items { id } nextCursor } }",
        &json!({ "before": cursor }).to_string(),
    ))
    .unwrap();
    assert_eq!(
        page2["data"]["documents"]["items"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert!(page2["data"]["documents"]["nextCursor"].is_null());

    // Seed private caches then re-import as public principal -> private caches cleared.
    assert!(
        core.execute(
            "mutation($users: [DirectoryUserInput!]!) { replaceUsers(users: $users) }",
            &json!({ "users": [{ "id": "u-1", "username": "ada", "groups": ["member"] }] })
                .to_string(),
        )
        .contains("\"replaceUsers\":true")
    );
    assert!(
        core.execute(
            "mutation($p: String!) { setPluginCatalog(pluginsJson: $p) }",
            &json!({ "p": "[{\"id\":\"p1\"}]" }).to_string(),
        )
        .contains("\"setPluginCatalog\":true")
    );
    let snap = core.snapshot().unwrap();
    core.import_workspace("[]", "[]", "null", "[]").unwrap();
    let after_public: Value = serde_json::from_str(&core.execute(
        "{ users { id } groups { name } pluginCatalog { pluginsJson } }",
        "",
    ))
    .unwrap();
    assert_eq!(after_public["data"]["users"], json!([]));
    assert_eq!(after_public["data"]["groups"], json!([]));
    assert_eq!(after_public["data"]["pluginCatalog"]["pluginsJson"], "[]");

    // Older snapshot format versions (valid magic, version 4) are rejected.
    let mut bad_snap = snap;
    assert!(bad_snap.starts_with(CORE_SNAPSHOT_MAGIC));
    let version_offset = CORE_SNAPSHOT_MAGIC.len();
    assert_eq!(bad_snap[version_offset], 5);
    bad_snap[version_offset] = 4;
    let mut restored = WorkspaceCore::new();
    assert!(!restored.restore(&bad_snap));
}
