use planrs_api::{DocumentId, ObjectId, SubjectId, UserId};
use planrs_auth::{AUTH_MODEL, AccessControl, AccessLevel, AccessRelation, DocumentMeta, Role};

fn relation(relation: &str, object_type: &str, object_id: &str) -> AccessRelation {
    AccessRelation {
        subject_id: SubjectId::user(UserId::new()),
        object_type: object_type.to_string(),
        object_id: ObjectId::from(object_id),
        relation: relation.to_string(),
    }
}

fn document(
    id: DocumentId,
    content_type: &str,
    folder: Option<&str>,
    parent: Option<DocumentId>,
) -> DocumentMeta {
    DocumentMeta {
        id,
        content_type: content_type.to_string(),
        folder: folder.map(ToString::to_string),
        parent: parent.map(|id| id.to_string()),
        private: false,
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
    assert!(admin.can_read_document(&document(DocumentId::new(), "page", None, None)));
    assert!(admin.can_write_document(&document(DocumentId::new(), "page", None, None)));

    let member = member(vec![], vec![]);
    assert!(!member.is_admin());
    assert!(!member.can_manage_users());
    assert!(!member.can_manage_folders());
    assert!(!member.can_share());
    assert_eq!(member.folder_access("workspace"), AccessLevel::None);
}

#[test]
fn folder_relations_inherit_to_descendants() {
    let doc = document(DocumentId::new(), "page", Some("workspace/projects"), None);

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
    let doc = document(DocumentId::new(), "page", Some("workspace/projects"), None);
    let document_id = doc.id.to_string();

    let downgraded = member(
        vec![
            relation("editor", "folder", "workspace"),
            relation("viewer", "document", &document_id),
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
            relation("editor", "document", &document_id),
        ],
        vec![doc.clone()],
    );
    assert_eq!(upgraded.document_access(&doc), AccessLevel::Write);

    let blocked = member(
        vec![
            relation("editor", "folder", "workspace"),
            relation("blocked", "document", &document_id),
        ],
        vec![doc.clone()],
    );
    assert_eq!(blocked.document_access(&doc), AccessLevel::None);
}

#[test]
fn parent_document_relations_inherit_to_child_documents() {
    let page_id = DocumentId::new();
    let page = document(page_id, "page", Some("workspace"), None);
    let child = document(DocumentId::new(), "checklist", None, Some(page_id));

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
        vec![relation("blocked", "document", &page_id.to_string())],
        vec![page.clone(), child.clone()],
    );
    assert!(!blocked_parent.can_read_document(&child));
}

#[test]
fn parent_cycles_terminate_without_access() {
    let left_id = DocumentId::new();
    let right_id = DocumentId::new();
    let left = document(left_id, "page", None, Some(right_id));
    let right = document(right_id, "page", None, Some(left_id));
    let control = member(
        vec![relation("viewer", "folder", "workspace")],
        vec![left.clone(), right.clone()],
    );
    assert_eq!(control.document_access(&left), AccessLevel::None);
    assert_eq!(control.document_access(&right), AccessLevel::None);
}

#[test]
fn index_and_legacy_checklist_rules_are_preserved() {
    let index = document(DocumentId::new(), "workspace-index", None, None);
    let legacy_item = document(DocumentId::new(), "checklist", None, None);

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
    let doc = document(DocumentId::new(), "page", Some("workspace/public"), None);
    let public_relation = |relation: &str, object_type: &str, object_id: &str| AccessRelation {
        subject_id: SubjectId::public(),
        object_type: object_type.to_string(),
        object_id: ObjectId::from(object_id),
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
    let page_id = DocumentId::new();
    let parent_id = DocumentId::new();
    let meta = DocumentMeta::from_properties(
        page_id,
        &serde_json::json!({
            "content_type": "page",
            "folder": "workspace/projects",
            "parent": parent_id.to_string()
        }),
    );
    assert_eq!(meta.id, page_id);
    assert_eq!(meta.content_type, "page");
    assert_eq!(meta.folder.as_deref(), Some("workspace/projects"));
    let parent_value = parent_id.to_string();
    assert_eq!(meta.parent.as_deref(), Some(parent_value.as_str()));

    let empty = DocumentMeta::from_properties(DocumentId::new(), &serde_json::json!({}));
    assert_eq!(empty.content_type, "");
    assert_eq!(empty.folder, None);
    assert_eq!(empty.parent, None);
}

#[test]
fn nearest_folder_relation_wins() {
    let doc = document(DocumentId::new(), "page", Some("workspace/projects"), None);

    let viewer = member(
        vec![
            relation("editor", "folder", "workspace"),
            relation("viewer", "folder", "workspace/projects"),
        ],
        vec![doc.clone()],
    );
    assert_eq!(viewer.document_access(&doc), AccessLevel::Read);

    let editor = member(
        vec![
            relation("viewer", "folder", "workspace"),
            relation("editor", "folder", "workspace/projects"),
        ],
        vec![doc.clone()],
    );
    assert_eq!(editor.document_access(&doc), AccessLevel::Write);
}

#[test]
fn folder_access_precedes_parent_document_access() {
    let parent_id = DocumentId::new();
    let parent = document(parent_id, "page", None, None);
    let child = document(
        DocumentId::new(),
        "page",
        Some("workspace"),
        Some(parent_id),
    );

    let read_only_folder = member(
        vec![
            relation("viewer", "folder", "workspace"),
            relation("editor", "document", &parent_id.to_string()),
        ],
        vec![parent.clone(), child.clone()],
    );
    assert_eq!(read_only_folder.document_access(&child), AccessLevel::Read);

    // A blocked folder has no access level, so it falls through to the parent
    // document exactly as the previous resolver did.
    let blocked_folder = member(
        vec![
            relation("blocked", "folder", "workspace"),
            relation("editor", "document", &parent_id.to_string()),
        ],
        vec![parent, child.clone()],
    );
    assert_eq!(blocked_folder.document_access(&child), AccessLevel::Write);
}

#[test]
fn legacy_checklists_do_not_override_folder_access() {
    let item = document(DocumentId::new(), "checklist", Some("workspace"), None);

    let viewer = member(
        vec![relation("viewer", "folder", "workspace")],
        vec![item.clone()],
    );
    assert_eq!(viewer.document_access(&item), AccessLevel::Read);

    let blocked = member(
        vec![relation("blocked", "folder", "workspace")],
        vec![item.clone()],
    );
    assert_eq!(blocked.document_access(&item), AccessLevel::Write);
}

#[test]
fn workspace_index_ignores_explicit_relations_for_public() {
    let index = document(DocumentId::new(), "workspace-index", None, None);
    let public = AccessControl::new(
        Role::Public,
        vec![AccessRelation {
            subject_id: SubjectId::public(),
            object_type: "document".to_string(),
            object_id: ObjectId::from(index.id.to_string()),
            relation: "editor".to_string(),
        }],
        vec![index.clone()],
    );
    assert_eq!(public.document_access(&index), AccessLevel::None);
}

#[test]
fn folder_keys_with_reserved_characters_round_trip() {
    let doc = document(DocumentId::new(), "page", Some("workspace/#notes*"), None);

    let editor = member(
        vec![relation("editor", "folder", "workspace/#notes*")],
        vec![doc.clone()],
    );
    assert!(editor.can_write_document(&doc));
    assert!(editor.can_write_folder("workspace/#notes*"));

    let inherited = member(
        vec![relation("viewer", "folder", "workspace")],
        vec![doc.clone()],
    );
    assert!(inherited.can_read_document(&doc));
}

#[test]
fn private_documents_only_allow_the_owner_and_explicit_shares() {
    let id = DocumentId::new();
    let mut doc = document(id, "page", Some("workspace"), None);
    doc.private = true;

    let owner = member(
        vec![relation("owner", "document", &id.to_string())],
        vec![doc.clone()],
    );
    assert_eq!(owner.document_access(&doc), AccessLevel::Write);

    let inherited = member(
        vec![relation("editor", "folder", "workspace")],
        vec![doc.clone()],
    );
    assert_eq!(inherited.document_access(&doc), AccessLevel::None);

    let shared = member(
        vec![relation("viewer", "document", &id.to_string())],
        vec![doc.clone()],
    );
    assert_eq!(shared.document_access(&doc), AccessLevel::Read);
}

#[test]
fn private_owner_access_survives_a_blocked_folder() {
    let id = DocumentId::new();
    let mut doc = document(id, "page", Some("workspace"), None);
    doc.private = true;

    let owner = member(
        vec![
            relation("owner", "document", &id.to_string()),
            relation("blocked", "folder", "workspace"),
        ],
        vec![doc.clone()],
    );
    assert_eq!(owner.document_access(&doc), AccessLevel::Write);
}

#[test]
fn private_documents_do_not_inherit_from_parent_documents() {
    let parent_id = DocumentId::new();
    let parent = document(parent_id, "page", None, None);
    let mut child = document(DocumentId::new(), "page", None, Some(parent_id));
    child.private = true;

    let control = member(
        vec![relation("editor", "document", &parent_id.to_string())],
        vec![parent, child.clone()],
    );
    assert_eq!(control.document_access(&child), AccessLevel::None);
}

#[test]
fn document_metadata_reads_the_private_flag() {
    let private = DocumentMeta::from_properties(
        DocumentId::new(),
        &serde_json::json!({ "content_type": "page", "private": true }),
    );
    assert!(private.private);

    let public = DocumentMeta::from_properties(
        DocumentId::new(),
        &serde_json::json!({ "content_type": "page" }),
    );
    assert!(!public.private);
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
