use super::*;
use planrs_api::{DocumentSummary as ApiDocumentSummary, SubjectId};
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
fn edit(document: &mut CrdtDocument, edit: impl FnOnce(&mut CrdtDocument)) -> Vec<u8> {
    document.enable_update_recording();
    document.take_recorded_update().unwrap();
    edit(document);
    document.take_recorded_update().unwrap()
}
#[test]
fn a_property_removed_leaves_the_row() {
    let page = DocumentId::new();
    let mut core = imported(&[document(page, "page")]);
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
        crdt.define_shape("page".into(), BTreeMap::new()).unwrap();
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
        crdt.define_shape("page".into(), BTreeMap::new()).unwrap();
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

    let snap = core.snapshot().unwrap();
    let mut restored = WorkspaceCore::new();
    restored.pages_by_id = true;
    assert!(restored.restore(&snap));
    assert!(restored.documents.is_empty());
    let state_bytes = crdt.encode_state();
    restored
        .apply_update(&page.to_string(), &state_bytes)
        .unwrap();
    restored
        .apply_update(&table.to_string(), &state_bytes)
        .unwrap();
    assert!(restored.documents[&page.to_string()].reads_properties_by_id());
    assert!(!restored.documents[&table.to_string()].reads_properties_by_id());
    let mut dark = WorkspaceCore::new();
    dark.pages_by_id = false;
    assert!(dark.restore(&snap));
    dark.apply_update(&page.to_string(), &state_bytes).unwrap();
    assert!(!dark.documents[&page.to_string()].reads_properties_by_id());
}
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
    let raw_docs: Vec<RawDocumentImport> =
        serde_json::from_str(&serde_json::to_string(&docs).unwrap()).unwrap();
    let kept = filter_document_indices(&raw_docs, &[leaf.to_string()], false);
    let kept_ids: HashSet<DocumentId> = kept.iter().map(|&idx| raw_docs[idx].id).collect();
    assert_eq!(kept_ids.len(), MAX_ANCESTORS + 1);
    for &id in &ids[1..] {
        assert!(kept_ids.contains(&id), "missing ancestor {id}");
    }
    assert!(!kept_ids.contains(&ids[0]));
}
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
    assert!(core.can_write(&page_id.to_string()));
    assert!(!core.can_read(&blob_id.to_string()));
    let add_ref = core.execute(
        "mutation($b: String!, $d: String!) { addBlobReference(blobId: $b, documentId: $d) }",
        &json!({ "b": blob_id.to_string(), "d": page_id.to_string() }).to_string(),
    );
    assert!(add_ref.contains("\"addBlobReference\":true"), "{add_ref}");
    assert!(core.can_read(&blob_id.to_string()));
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
    let mut bad_snap = snap;
    assert!(bad_snap.starts_with(CORE_SNAPSHOT_MAGIC));
    let version_offset = CORE_SNAPSHOT_MAGIC.len();
    assert_eq!(bad_snap[version_offset], 7);
    bad_snap[version_offset] = 6;
    let mut restored = WorkspaceCore::new();
    assert!(!restored.restore(&bad_snap));
}

#[test]
fn workspace_core_indexes_content_for_fuzzy_search_and_restricts_offline_only() {
    let doc_offline = DocumentId::new();
    let doc_remote_only = DocumentId::new();

    let mut summary_offline = document(doc_offline, "page");
    summary_offline.properties["title"] = json!("Q4 Engineering Plan");

    let mut summary_remote = document(doc_remote_only, "page");
    summary_remote.properties["title"] = json!("Q4 Budget Remote Only");

    let mut core = WorkspaceCore::new();
    core.import_workspace(
        &serde_json::to_string(&[summary_offline, summary_remote]).unwrap(),
        "[]",
        r#"["member"]"#,
        "[]",
    )
    .unwrap();

    let mut crdt = CrdtDocument::new();
    crdt.enable_update_recording();
    crdt.set_property("title", &json!("Q4 Engineering Plan"))
        .unwrap();
    crdt.add_block(
        &json!({
            "id": "b1",
            "type": "text",
            "value": "Implement trigram indexing for quarterly budget forecasting."
        }),
        None,
        None,
    )
    .unwrap();
    crdt.add_block(
        &json!({
            "id": "b2",
            "type": "text",
            "value": "Secondary block mentioning obsidian monolith."
        }),
        None,
        None,
    )
    .unwrap();
    let initial = crdt.take_recorded_update().unwrap();
    core.apply_update(&doc_offline.to_string(), &initial)
        .unwrap();

    let synced: Value = serde_json::from_str(&core.execute(
        "mutation($ids: [String!]!) { syncOfflineAvailableDocuments(documentIds: $ids) }",
        &json!({ "ids": [doc_offline.to_string()] }).to_string(),
    ))
    .unwrap();
    assert_eq!(synced["data"]["syncOfflineAvailableDocuments"], json!([]));

    let offline_hits: Value = serde_json::from_str(&core.execute(
        "query($q: String!) { searchDocuments(query: $q, offlineOnly: true) { document { id } snippet matchedInTitle matchedInContent score } }",
        &json!({ "q": "quaterly budgt" }).to_string(),
    ))
    .unwrap();
    let hits = offline_hits["data"]["searchDocuments"].as_array().unwrap();
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0]["document"]["id"], doc_offline.to_string());
    assert_eq!(hits[0]["matchedInContent"], true);
    assert!(
        hits[0]["snippet"]
            .as_str()
            .unwrap()
            .contains("quarterly budget")
    );

    let offline_dir: Value = serde_json::from_str(&core.execute(
        "query($f: String, $s: String) { queryDocuments(folder: $f, search: $s, offlineOnly: true) { items { id } } }",
        &json!({ "f": ROOT_FOLDER, "s": "Remote Only" }).to_string(),
    ))
    .unwrap();
    assert_eq!(offline_dir["data"]["queryDocuments"]["items"], json!([]));

    crdt.patch_block(
        "b2",
        &json!({ "value": "Updated block with amethyst prism telemetry." }),
    )
    .unwrap();
    let block_patch = crdt.take_recorded_update().unwrap();
    core.apply_update(&doc_offline.to_string(), &block_patch)
        .unwrap();

    let old_term: Value = serde_json::from_str(&core.execute(
        "query($q: String!) { searchDocuments(query: $q, offlineOnly: true) { document { id } } }",
        &json!({ "q": "obsidian monolith" }).to_string(),
    ))
    .unwrap();
    assert_eq!(old_term["data"]["searchDocuments"], json!([]));

    let patched_term: Value = serde_json::from_str(&core.execute(
        "query($q: String!) { searchDocuments(query: $q, offlineOnly: true) { document { id } } }",
        &json!({ "q": "amethyst prism" }).to_string(),
    ))
    .unwrap();
    assert_eq!(
        patched_term["data"]["searchDocuments"][0]["document"]["id"],
        doc_offline.to_string()
    );

    let untouched_block: Value = serde_json::from_str(&core.execute(
        "query($q: String!) { searchDocuments(query: $q, offlineOnly: true) { document { id } } }",
        &json!({ "q": "trigrm" }).to_string(),
    ))
    .unwrap();
    assert_eq!(
        untouched_block["data"]["searchDocuments"][0]["document"]["id"],
        doc_offline.to_string()
    );

    crdt.remove_block("b2").unwrap();
    let block_delete = crdt.take_recorded_update().unwrap();
    core.apply_update(&doc_offline.to_string(), &block_delete)
        .unwrap();

    let deleted_term: Value = serde_json::from_str(&core.execute(
        "query($q: String!) { searchDocuments(query: $q, offlineOnly: true) { document { id } } }",
        &json!({ "q": "amethyst prism" }).to_string(),
    ))
    .unwrap();
    assert_eq!(deleted_term["data"]["searchDocuments"], json!([]));

    let snapshot = core.snapshot().unwrap();
    let mut restored = WorkspaceCore::new();
    assert!(restored.restore(&snapshot));
    let restored_hits: Value = serde_json::from_str(&restored.execute(
        "query($q: String!) { searchDocuments(query: $q, offlineOnly: true) { document { id } } }",
        &json!({ "q": "trigrm" }).to_string(),
    ))
    .unwrap();
    assert_eq!(
        restored_hits["data"]["searchDocuments"][0]["document"]["id"],
        doc_offline.to_string()
    );
}

#[test]
fn workspace_core_bounds_in_memory_crdt_lru_and_omits_crdts_from_snapshot() {
    let mut core = WorkspaceCore::new();
    let ids: Vec<DocumentId> = (0..(MAX_CACHED_DOCUMENTS + 8))
        .map(|_| DocumentId::new())
        .collect();
    let summaries: Vec<ApiDocumentSummary> = ids.iter().map(|&id| document(id, "page")).collect();
    core.import_workspace(
        &serde_json::to_string(&summaries).unwrap(),
        "[]",
        r#"["member"]"#,
        "[]",
    )
    .unwrap();

    for (idx, &id) in ids.iter().enumerate() {
        let mut crdt = CrdtDocument::new();
        crdt.set_property("title", &json!(format!("Doc {idx}")))
            .unwrap();
        crdt.add_block(
            &json!({ "id": "b1", "type": "text", "value": "payload ".repeat(200) }),
            None,
            None,
        )
        .unwrap();
        core.apply_update(&id.to_string(), &crdt.encode_state())
            .unwrap();
    }

    assert_eq!(core.documents.len(), MAX_CACHED_DOCUMENTS);
    assert!(!core.documents.contains_key(&ids[0].to_string()));
    assert!(core.documents.contains_key(&ids[ids.len() - 1].to_string()));

    let snapshot = core.snapshot().unwrap();
    let mut restored = WorkspaceCore::new();
    assert!(restored.restore(&snapshot));
    assert!(restored.documents.is_empty());
    let found = restored.execute(
        &format!("{{ document(id: \"{}\") {{ title }} }}", ids[0]),
        "",
    );
    assert!(found.contains("Doc 0"), "{found}");
}

#[test]
fn workspace_core_restore_rejects_corrupt_crdt_bytes() {
    let mut core = WorkspaceCore::new();
    let doc_id = DocumentId::new();
    core.import_workspace(
        &serde_json::to_string(&[document(doc_id, "page")]).unwrap(),
        "[]",
        r#"["member"]"#,
        "[]",
    )
    .unwrap();
    let valid_snapshot = core.snapshot().unwrap();
    let payload = valid_snapshot.strip_prefix(CORE_SNAPSHOT_MAGIC).unwrap();
    let (mut parsed, rest): (CoreSnapshotHeader, &[u8]) =
        postcard::take_from_bytes(payload).unwrap();
    parsed
        .documents
        .push((doc_id.to_string(), vec![0xff, 0xfe, 0xfd, 0x01, 0x02]));
    let mut tampered = CORE_SNAPSHOT_MAGIC.to_vec();
    tampered.extend_from_slice(&postcard::to_allocvec(&parsed).unwrap());
    tampered.extend_from_slice(rest);

    let mut restored = WorkspaceCore::new();
    assert!(!restored.restore(&tampered));
}

fn unpack_search_deltas(packed: &[u8]) -> (Vec<(String, Vec<u8>)>, Vec<String>) {
    if packed.len() < 8 {
        return (Vec::new(), Vec::new());
    }
    let mut offset = 0usize;
    let read_u32 = |buf: &[u8], pos: &mut usize| -> usize {
        let v = u32::from_le_bytes(buf[*pos..*pos + 4].try_into().unwrap()) as usize;
        *pos += 4;
        v
    };
    let upsert_count = read_u32(packed, &mut offset);
    let mut upserts = Vec::with_capacity(upsert_count);
    for _ in 0..upsert_count {
        let id_len = read_u32(packed, &mut offset);
        let id = std::str::from_utf8(&packed[offset..offset + id_len])
            .unwrap()
            .to_owned();
        offset += id_len;
        let bytes_len = read_u32(packed, &mut offset);
        let bytes = packed[offset..offset + bytes_len].to_vec();
        offset += bytes_len;
        upserts.push((id, bytes));
    }
    let delete_count = read_u32(packed, &mut offset);
    let mut deletes = Vec::with_capacity(delete_count);
    for _ in 0..delete_count {
        let id_len = read_u32(packed, &mut offset);
        let id = std::str::from_utf8(&packed[offset..offset + id_len])
            .unwrap()
            .to_owned();
        offset += id_len;
        deletes.push(id);
    }
    (upserts, deletes)
}

#[test]
fn workspace_core_split_snapshot_core_lazy_relations_and_fast_methods() {
    let mut core = WorkspaceCore::new();
    let doc_a = DocumentId::new();
    let doc_b = DocumentId::new();
    let user = UserId::new();
    let documents = vec![document(doc_a, "page"), document(doc_b, "page")];
    let relations = vec![
        ApiAccessRelation {
            subject_id: SubjectId::user(user),
            object_type: "folder".to_string(),
            object_id: ROOT_FOLDER.into(),
            relation: "editor".to_string(),
        },
        ApiAccessRelation {
            subject_id: SubjectId::user(user),
            object_type: "document".to_string(),
            object_id: doc_a.to_string().into(),
            relation: "owner".to_string(),
        },
    ];
    core.import_workspace(
        &serde_json::to_string(&documents).unwrap(),
        &serde_json::to_string(&relations).unwrap(),
        r#"["member"]"#,
        "[]",
    )
    .unwrap();

    core.replace_document_search_chunks_fast(
        &doc_a.to_string(),
        "Alpha Spec",
        &json!({ "b1": "distributed postcard snapshot benchmark" }).to_string(),
        true,
    )
    .unwrap();
    core.replace_document_search_chunks_fast(
        &doc_b.to_string(),
        "Beta Spec",
        &json!({ "b1": "incremental search delta verification" }).to_string(),
        true,
    )
    .unwrap();

    assert!(core.take_core_dirty());
    assert!(!core.take_core_dirty());
    let core_bytes = core.snapshot_core().unwrap();
    let packed = core.take_dirty_search_changes_packed().unwrap();
    let (upserts, deletes) = unpack_search_deltas(&packed);
    assert_eq!(upserts.len(), 2);
    assert!(deletes.is_empty());
    assert!(core.take_dirty_search_changes_packed().unwrap().is_empty());

    let mut restored = WorkspaceCore::new();
    assert!(restored.restore(&core_bytes));
    for (id, bytes) in &upserts {
        assert!(restored.restore_search_doc(id, bytes));
    }

    let search_json = restored
        .search_documents_fast("postcard", None, true, true, Some(10))
        .unwrap();
    let hits: Value = serde_json::from_str(&search_json).unwrap();
    assert_eq!(hits.as_array().unwrap().len(), 1);
    assert_eq!(hits[0]["document"]["id"], doc_a.to_string());

    let rels_graphql: Value = serde_json::from_str(&restored.execute(
        "{ relations { subjectId objectType objectId relation } }",
        "",
    ))
    .unwrap();
    assert_eq!(
        rels_graphql["data"]["relations"].as_array().unwrap().len(),
        2
    );
    assert!(restored.can_write(&doc_a.to_string()));
    assert!(restored.can_read(&doc_b.to_string()));

    let updated_json = restored
        .update_document_properties_fast(
            &doc_a.to_string(),
            &json!({
                "content_type": "page",
                "folder": ROOT_FOLDER,
                "title": "Renamed \"Quoted\" Title"
            })
            .to_string(),
        )
        .unwrap();
    let updated: Value = serde_json::from_str(&updated_json).unwrap();
    assert_eq!(updated["properties"]["title"], "Renamed \"Quoted\" Title");
    let (title_upserts, title_deletes) =
        unpack_search_deltas(&restored.take_dirty_search_changes_packed().unwrap());
    assert_eq!(title_upserts.len(), 1);
    assert_eq!(title_upserts[0].0, doc_a.to_string());
    assert!(title_deletes.is_empty());

    let _ = restored
        .update_document_properties_fast(
            &doc_b.to_string(),
            &json!({
                "content_type": "page",
                "folder": "0190a000-0000-7000-8000-000000009999",
                "title": "Moved Out"
            })
            .to_string(),
        )
        .unwrap();
    assert!(!restored.can_read(&doc_b.to_string()));

    let listed: Value =
        serde_json::from_str(&restored.documents_fast("{}", None, 10, false).unwrap()).unwrap();
    assert_eq!(listed["items"].as_array().unwrap().len(), 2);
    let single: Value =
        serde_json::from_str(&restored.document_fast(&doc_a.to_string()).unwrap().unwrap())
            .unwrap();
    assert_eq!(single["id"], doc_a.to_string());
    let queried: Value = serde_json::from_str(
        &restored
            .query_documents_fast(
                Some(ROOT_FOLDER),
                None,
                None,
                false,
                Some("updated_at"),
                Some("desc"),
                None,
                None,
                Some(10),
                false,
                false,
                None,
            )
            .unwrap(),
    )
    .unwrap();
    assert_eq!(queried["items"].as_array().unwrap().len(), 1);
    assert_eq!(queried["items"][0]["id"], doc_a.to_string());

    let pref: Value = serde_json::from_str(
        &restored
            .set_my_view_preference_fast(
                format!("folder:{ROOT_FOLDER}"),
                "table".to_string(),
                "updated_at".to_string(),
                "desc".to_string(),
                "none".to_string(),
            )
            .unwrap(),
    )
    .unwrap();
    assert_eq!(pref["view_mode"], "table");

    let favs: Value = serde_json::from_str(
        &restored
            .set_my_favorites_fast(
                &json!([{ "targetType": "document", "targetId": doc_a.to_string() }]).to_string(),
            )
            .unwrap(),
    )
    .unwrap();
    assert_eq!(favs.as_array().unwrap().len(), 1);
    assert!(restored.theme_catalog_fast().is_ok());
    assert!(restored.my_appearance_fast().is_ok());
    assert!(restored.plugin_catalog_fast().is_ok());
    assert!(restored.folder_property_schemas_fast().is_ok());
    assert!(
        restored
            .document_activity_fast(&doc_a.to_string())
            .unwrap()
            .is_none()
    );
    assert_eq!(
        restored
            .document_automations_fast(&doc_a.to_string())
            .unwrap(),
        "[]"
    );

    restored.execute(
        &format!("mutation {{ deleteDocumentSearchIndex(documentId: \"{doc_b}\") }}"),
        "",
    );
    let (after_del_upserts, after_del_deletes) =
        unpack_search_deltas(&restored.take_dirty_search_changes_packed().unwrap());
    assert!(after_del_upserts.is_empty());
    assert_eq!(after_del_deletes, vec![doc_b.to_string()]);
}

#[test]
fn reset_document_state_reprojects_properties_filters_title_and_search_chunks() {
    let mut core = WorkspaceCore::new();
    let doc_id = DocumentId::new();
    let doc_id_str = doc_id.to_string();
    let documents = vec![ApiDocumentSummary {
        id: doc_id,
        created_at: "2026-04-01T00:00:00Z".to_string(),
        updated_at: "2026-04-01T00:00:00Z".to_string(),
        deleted_at: None,
        deleted_by: None,
        properties: json!({
            "content_type": "page",
            "folder": ROOT_FOLDER,
            "title": "Beta Live",
            "status": { "type": "string", "value": "closed" },
            "extra": { "type": "string", "value": "live-only" },
        }),
    }];
    let relations = vec![ApiAccessRelation {
        subject_id: SubjectId::group("member"),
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
    core.replace_document_search_chunks_fast(
        &doc_id_str,
        "Beta Live",
        &json!({ "b1": "zephyr lighthouse override" }).to_string(),
        true,
    )
    .unwrap();

    let mut snap = CrdtDocument::new();
    snap.declare_page(&doc_id_str).unwrap();
    snap.set_property("title", &json!("Alpha Snapshot"))
        .unwrap();
    snap.create_property(
        &doc_id_str,
        "status",
        &json!({ "type": "string", "value": "open" }),
        1,
    )
    .unwrap();
    snap.add_block(
        &json!({
            "id": "blk-1",
            "type": "text",
            "value": "<p>aurora lantern checkpoint</p>",
        }),
        None,
        None,
    )
    .unwrap();
    let snap_bytes = snap.encode_state();

    core.reset_document_state(&doc_id_str, &snap_bytes, true)
        .unwrap();

    let doc_json: Value =
        serde_json::from_str(&core.document_fast(&doc_id_str).unwrap().unwrap()).unwrap();
    assert_eq!(doc_json["properties"]["content_type"], "page");
    assert_eq!(doc_json["properties"]["folder"], ROOT_FOLDER);
    assert_eq!(doc_json["properties"]["title"], "Alpha Snapshot");
    assert_eq!(
        doc_json["properties"]["status"],
        json!({ "type": "string", "value": "open" })
    );
    assert!(doc_json["properties"].get("extra").is_none());

    let query_status = |core: &mut WorkspaceCore, value: &str| -> Vec<String> {
        let filter = json!({
            "match_mode": "all",
            "rules": [{
                "id": "r-status",
                "property": "status",
                "property_type": "string",
                "operator": "equals",
                "value": value,
            }]
        })
        .to_string();
        let out: Value = serde_json::from_str(
            &core
                .query_documents_fast(
                    Some(ROOT_FOLDER),
                    Some(&filter),
                    None,
                    false,
                    None,
                    None,
                    None,
                    None,
                    Some(20),
                    false,
                    false,
                    None,
                )
                .unwrap(),
        )
        .unwrap();
        out["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|item| item["id"].as_str().unwrap().to_string())
            .collect()
    };
    assert_eq!(query_status(&mut core, "open"), vec![doc_id_str.clone()]);
    assert!(query_status(&mut core, "closed").is_empty());

    let search = |core: &mut WorkspaceCore, query: &str| -> Vec<String> {
        let hits: Value = serde_json::from_str(
            &core
                .search_documents_fast(query, Some(ROOT_FOLDER), true, true, Some(20))
                .unwrap(),
        )
        .unwrap();
        hits.as_array()
            .unwrap()
            .iter()
            .map(|hit| hit["document"]["id"].as_str().unwrap().to_string())
            .collect()
    };
    assert_eq!(search(&mut core, "aurora"), vec![doc_id_str.clone()]);
    assert_eq!(
        search(&mut core, "Alpha Snapshot"),
        vec![doc_id_str.clone()]
    );
    assert!(search(&mut core, "zephyr").is_empty());
    assert!(search(&mut core, "Beta Live").is_empty());

    let empty_snap = CrdtDocument::new().encode_state();
    core.reset_document_state(&doc_id_str, &empty_snap, true)
        .unwrap();
    let cleared: Value =
        serde_json::from_str(&core.document_fast(&doc_id_str).unwrap().unwrap()).unwrap();
    assert_eq!(cleared["properties"]["content_type"], "page");
    assert_eq!(cleared["properties"]["folder"], ROOT_FOLDER);
    assert!(cleared["properties"].get("title").is_none());
    assert!(cleared["properties"].get("status").is_none());
    assert!(search(&mut core, "aurora").is_empty());
}

#[test]
fn workspace_core_import_accepts_folder_owner_relations() {
    let mut core = WorkspaceCore::new();
    let user = UserId::new();
    let folder = format!("{ROOT_FOLDER}/{}", DocumentId::new());
    let doc_id = DocumentId::new();
    let documents = vec![json!({
        "id": doc_id,
        "created_at": "2026-12-12T00:00:00Z",
        "updated_at": "2026-12-12T00:00:00Z",
        "properties": { "content_type": "page", "folder": folder, "title": "Private Folder Page" }
    })];
    let relations = vec![
        ApiAccessRelation {
            subject_id: SubjectId::user(user),
            object_type: "folder".to_string(),
            object_id: folder.clone().into(),
            relation: "owner".to_string(),
        },
        ApiAccessRelation {
            subject_id: SubjectId::inherit(),
            object_type: "folder".to_string(),
            object_id: folder.into(),
            relation: "none".to_string(),
        },
    ];
    core.import_workspace(
        &serde_json::to_string(&documents).unwrap(),
        &serde_json::to_string(&relations).unwrap(),
        r#"["member"]"#,
        "[]",
    )
    .unwrap();
    let loaded = core.document_fast(&doc_id.to_string()).unwrap();
    assert!(loaded.is_some());
}
