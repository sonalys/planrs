use planrs_auth::{AUTH_MODEL, AccessControl, AccessLevel, AccessRelation, DocumentMeta, Role};

fn relation(relation: &str, object_type: &str, object_id: &str) -> AccessRelation {
    AccessRelation {
        subject_id: "user-1".to_string(),
        object_type: object_type.to_string(),
        object_id: object_id.to_string(),
        relation: relation.to_string(),
    }
}

fn document(
    id: &str,
    content_type: &str,
    folder: Option<&str>,
    parent: Option<&str>,
) -> DocumentMeta {
    DocumentMeta {
        id: id.to_string(),
        content_type: content_type.to_string(),
        folder: folder.map(ToString::to_string),
        parent: parent.map(ToString::to_string),
    }
}

fn member(relations: Vec<AccessRelation>, documents: Vec<DocumentMeta>) -> AccessControl {
    AccessControl::new(Role::Member, relations, documents)
}

#[test]
fn model_declares_the_expected_relations() {
    for fragment in [
        "type user",
        "type folder",
        "type document",
        "define can_read:",
        "define can_write:",
        "parent->can_read",
        "parent->can_write",
        "but not blocked",
        "define blocked: [user]",
    ] {
        assert!(
            AUTH_MODEL.contains(fragment),
            "authorization model is missing {fragment}"
        );
    }
}

#[test]
fn roles_expose_admin_capabilities() {
    let admin = AccessControl::new(Role::Admin, vec![], []);
    assert!(admin.is_admin());
    assert!(admin.can_manage_users());
    assert!(admin.can_manage_folders());
    assert!(admin.can_share());
    assert!(admin.can_read_folder("workspace"));
    assert!(admin.can_write_folder("workspace"));
    assert!(admin.can_read_document(&document("page", "page", None, None)));
    assert!(admin.can_write_document(&document("page", "page", None, None)));

    let member = member(vec![], vec![]);
    assert!(!member.is_admin());
    assert!(!member.can_manage_users());
    assert!(!member.can_manage_folders());
    assert!(!member.can_share());
    assert_eq!(member.folder_access("workspace"), AccessLevel::None);
}

#[test]
fn folder_relations_inherit_to_descendants() {
    let doc = document("page", "page", Some("workspace/projects"), None);

    let viewer = member(
        vec![relation("viewer", "folder", "workspace")],
        vec![doc.clone()],
    );
    assert_eq!(
        viewer.folder_access("workspace/projects"),
        AccessLevel::Read
    );
    assert!(viewer.can_read_document(&doc));
    assert!(!viewer.can_write_document(&doc));

    let editor = member(
        vec![relation("editor", "folder", "workspace/projects")],
        vec![doc.clone()],
    );
    assert!(editor.can_read_document(&doc));
    assert!(editor.can_write_document(&doc));

    let blocked = member(
        vec![
            relation("editor", "folder", "workspace"),
            relation("blocked", "folder", "workspace/projects"),
        ],
        vec![doc.clone()],
    );
    assert!(!blocked.can_read_document(&doc));
    assert!(!blocked.can_write_document(&doc));
}

#[test]
fn document_relations_override_inherited_folder_access() {
    let doc = document("page", "page", Some("workspace/projects"), None);

    let downgraded = member(
        vec![
            relation("editor", "folder", "workspace"),
            relation("viewer", "document", "page"),
        ],
        vec![doc.clone()],
    );
    assert_eq!(
        downgraded.document_access(&doc),
        AccessLevel::Read,
        "a direct viewer should override inherited editor access"
    );

    let upgraded = member(
        vec![
            relation("blocked", "folder", "workspace"),
            relation("editor", "document", "page"),
        ],
        vec![doc.clone()],
    );
    assert_eq!(upgraded.document_access(&doc), AccessLevel::Write);

    let blocked = member(
        vec![
            relation("editor", "folder", "workspace"),
            relation("blocked", "document", "page"),
        ],
        vec![doc.clone()],
    );
    assert_eq!(blocked.document_access(&doc), AccessLevel::None);
}

#[test]
fn parent_document_relations_inherit_to_child_documents() {
    let page = document("page", "page", Some("workspace"), None);
    let child = document("item", "checklist", None, Some("page"));

    let viewer = member(
        vec![relation("viewer", "folder", "workspace")],
        vec![page.clone(), child.clone()],
    );
    assert!(viewer.can_read_document(&child));
    assert!(!viewer.can_write_document(&child));

    let editor = member(
        vec![relation("editor", "folder", "workspace")],
        vec![page.clone(), child.clone()],
    );
    assert!(editor.can_read_document(&child));
    assert!(editor.can_write_document(&child));

    let blocked_parent = member(
        vec![relation("blocked", "document", "page")],
        vec![page.clone(), child.clone()],
    );
    assert!(!blocked_parent.can_read_document(&child));
}

#[test]
fn parent_cycles_terminate_without_access() {
    let left = document("left", "page", None, Some("right"));
    let right = document("right", "page", None, Some("left"));
    let control = member(
        vec![relation("viewer", "folder", "workspace")],
        vec![left.clone(), right.clone()],
    );
    assert_eq!(control.document_access(&left), AccessLevel::None);
    assert_eq!(control.document_access(&right), AccessLevel::None);
}

#[test]
fn index_and_legacy_checklist_rules_are_preserved() {
    let index = document("index", "workspace-index", None, None);
    let legacy_item = document("legacy-item", "checklist", None, None);

    let control = member(vec![], vec![index.clone(), legacy_item.clone()]);
    assert_eq!(control.document_access(&index), AccessLevel::Read);
    assert_eq!(control.document_access(&legacy_item), AccessLevel::Write);

    let admin = AccessControl::new(Role::Admin, vec![], vec![]);
    assert_eq!(admin.document_access(&index), AccessLevel::Write);

    let public = AccessControl::new(
        Role::Public,
        vec![],
        vec![index.clone(), legacy_item.clone()],
    );
    assert_eq!(public.document_access(&index), AccessLevel::None);
    assert_eq!(public.document_access(&legacy_item), AccessLevel::None);
}

#[test]
fn public_wildcard_subject_uses_the_same_model() {
    let doc = document("page", "page", Some("workspace/public"), None);
    let public_relation = |relation: &str, object_type: &str, object_id: &str| AccessRelation {
        subject_id: planrs_auth::PUBLIC_SUBJECT.to_string(),
        object_type: object_type.to_string(),
        object_id: object_id.to_string(),
        relation: relation.to_string(),
    };

    let viewer = AccessControl::new(
        Role::Member,
        vec![public_relation("viewer", "folder", "workspace")],
        vec![doc.clone()],
    );
    assert!(viewer.can_read_document(&doc));
    assert!(!viewer.can_write_document(&doc));

    let editor = AccessControl::new(
        Role::Member,
        vec![public_relation("editor", "folder", "workspace/public")],
        vec![doc.clone()],
    );
    assert!(editor.can_write_document(&doc));

    let blocked = AccessControl::new(
        Role::Member,
        vec![
            public_relation("editor", "folder", "workspace"),
            public_relation("blocked", "folder", "workspace/public"),
        ],
        vec![doc.clone()],
    );
    assert!(!blocked.can_read_document(&doc));
    assert!(!blocked.can_write_document(&doc));
}

#[test]
fn document_metadata_is_read_from_properties() {
    let meta = DocumentMeta::from_properties(
        "page-id",
        &serde_json::json!({
            "content_type": "page",
            "folder": "workspace/projects",
            "parent": "parent-id"
        }),
    );
    assert_eq!(meta.id, "page-id");
    assert_eq!(meta.content_type, "page");
    assert_eq!(meta.folder.as_deref(), Some("workspace/projects"));
    assert_eq!(meta.parent.as_deref(), Some("parent-id"));

    let empty = DocumentMeta::from_properties("empty", &serde_json::json!({}));
    assert_eq!(empty.content_type, "");
    assert_eq!(empty.folder, None);
    assert_eq!(empty.parent, None);
}

#[test]
fn local_offline_credentials_are_salted_and_verifiable() {
    let salt = "device-salt";
    let verifier = planrs_auth::local_credential_verifier("correct horse", salt);
    assert_eq!(
        verifier,
        planrs_auth::local_credential_verifier("correct horse", salt)
    );
    assert!(planrs_auth::verify_local_credential(
        "correct horse",
        salt,
        &verifier
    ));
    assert!(!planrs_auth::verify_local_credential(
        "wrong horse",
        salt,
        &verifier
    ));
    assert!(!planrs_auth::verify_local_credential(
        "correct horse",
        "other-salt",
        &verifier
    ));
}
