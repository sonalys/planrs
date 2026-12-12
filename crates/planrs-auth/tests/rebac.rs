//! Requirements for the workspace authorization model.
//!
//! Groups: built-in `admin` is the sole administrator group (`DR-0094`), with
//! full read/write plus user, folder, group, and sharing management. Built-in
//! `member` and all custom groups carry only relationship grants. Users may
//! belong to multiple groups and receive the union of all their group grants.
//!
//! Relations are `(subject, relation, object)` tuples on a document or a folder
//! key (a path of UUID segments). `viewer` grants read; `editor` adds write and
//! create in a folder and its descendants; `owner` adds sharing control and is
//! mandatory; `none` explicitly revokes inherited access for a subject (or
//! breaks parent inheritance when paired with the `inherit` policy subject,
//! `DR-0103`); `admin` on the workspace system resource carries workspace admin
//! grants for `group:admin`. Subjects may be users, workspace groups
//! (`group:member`, `group:admin`, `group:<custom>`), the public wildcard `*`,
//! or `inherit`.
//!
//! Resolution rules:
//!
//! 1. A direct user, group, or link relation (`viewer`, `editor`, or `none`) on
//!    a document or subfolder takes precedence over inherited access for that
//!    subject, even when the inherited grant is stronger. A direct user
//!    relation also overrides inherited group/folder grants, and direct user
//!    `none` blocks same-object group grants too, while revoking one group
//!    never blocks other unrevoked groups.
//! 2. `inherit = none` on a document or subfolder breaks all parent inheritance
//!    (including workspace admin folder inheritance and future members), so
//!    only the document owner and explicit direct grants apply.
//! 2. Folder access inherits to descendants through the UUID folder path
//!    (`<root-uuid>/<folder-uuid>` inherits from `<root-uuid>`). Folder `editor`
//!    is also the create capability for that folder and every descendant,
//!    including the workspace root folder. `viewer` grants read without
//!    creation.
//! 3. The `owner` relation always grants write access. Every document has
//!    exactly one owner, who can transfer ownership; deleting the owner
//!    relation is rejected.
//! 4. Admins are ordinary relation subjects: `group:admin` holds one `admin`
//!    tuple on the workspace system resource (`system:workspace`). `admin`
//!    there also writes the workspace tree and the workspace index, which are
//!    linked to the system resource. No other group may hold `system:workspace#admin`.
//! 5. Checklist pages with a `parent` document id inherit that page's access.
//!    Legacy checklist documents without a parent stay readable/writable for
//!    authenticated users.
//! 6. The workspace index document is readable by every authenticated user;
//!    writing it requires an explicit editor or owner grant, or `admin` on the
//!    workspace.
//! 7. Public principals are capped at read, even when an editor grant addresses
//!    the public wildcard; public principals never write or create.
//!
//! Lists and page filtering use this same engine offline and online; the server
//! remains authoritative and reloads the tuples from PostgreSQL.
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::print_stdout,
    clippy::print_stderr,
    reason = "test support code reports and fails loudly"
)]

use planrs_api::{DocumentId, ObjectId, SubjectId, UserId};
use planrs_auth::{
    ADMIN_GROUP, AUTH_MODEL, AccessControl, AccessLevel, AccessRelation, BLOB_CONTENT_TYPE,
    DocumentMeta, MEMBER_GROUP, Principal, WORKSPACE_SYSTEM, principal_relevant_folder_breaks,
    resolve_inherited_relations,
};

const ROOT_FOLDER: &str = "0190a000-0000-7000-8000-000000000001";
const PROJECTS_FOLDER: &str = concat!(
    "0190a000-0000-7000-8000-000000000001",
    "/0190a000-0000-7000-8000-000000000002"
);
const PROJECTS_ARCHIVE_FOLDER: &str = concat!(
    "0190a000-0000-7000-8000-000000000001",
    "/0190a000-0000-7000-8000-000000000002",
    "/0190a000-0000-7000-8000-000000000011"
);
const RESOURCES_FOLDER: &str = concat!(
    "0190a000-0000-7000-8000-000000000001",
    "/0190a000-0000-7000-8000-000000000003"
);
const PUBLIC_FOLDER: &str = concat!(
    "0190a000-0000-7000-8000-000000000001",
    "/0190a000-0000-7000-8000-000000000006"
);
const NOTES_FOLDER: &str = concat!(
    "0190a000-0000-7000-8000-000000000001",
    "/0190a000-0000-7000-8000-00000000000d"
);
const SLASHED_ROOT_FOLDER: &str = concat!("/", "0190a000-0000-7000-8000-000000000001", "/");

fn relation(relation: &str, object_type: &str, object_id: &str) -> AccessRelation {
    AccessRelation {
        subject_id: SubjectId::user(UserId::new()),
        object_type: object_type.to_string(),
        object_id: ObjectId::from(object_id),
        relation: relation.to_string(),
    }
}

fn group_relation(
    group: &str,
    relation: &str,
    object_type: &str,
    object_id: &str,
) -> AccessRelation {
    AccessRelation {
        subject_id: SubjectId::group(group),
        object_type: object_type.to_string(),
        object_id: ObjectId::from(object_id),
        relation: relation.to_string(),
    }
}

fn inherit_break(object_type: &str, object_id: &str) -> AccessRelation {
    AccessRelation {
        subject_id: SubjectId::inherit(),
        object_type: object_type.to_string(),
        object_id: ObjectId::from(object_id),
        relation: "none".to_string(),
    }
}

fn public_relation(relation: &str, object_type: &str, object_id: &str) -> AccessRelation {
    AccessRelation {
        subject_id: SubjectId::public(),
        object_type: object_type.to_string(),
        object_id: ObjectId::from(object_id),
        relation: relation.to_string(),
    }
}

fn groups(names: &[&str]) -> Vec<String> {
    names.iter().map(|name| (*name).to_string()).collect()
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
        referrers: Vec::new(),
    }
}

/// A blob document read through `referrers` (`FR-BLOB-022`).
fn blob(id: DocumentId, referrers: &[DocumentId]) -> DocumentMeta {
    DocumentMeta {
        referrers: referrers.to_vec(),
        ..document(id, BLOB_CONTENT_TYPE, None, None)
    }
}

fn member(relations: Vec<AccessRelation>, documents: Vec<DocumentMeta>) -> AccessControl {
    AccessControl::new(&groups(&[MEMBER_GROUP]), relations, documents)
}

/// Admins are ordinary relation subjects: one `admin` tuple for `group:admin`
/// on the workspace (FR-ACCESS-005, DR-0094). There is no bypass in the
/// resolver.
fn admin_relations() -> Vec<AccessRelation> {
    vec![group_relation(ADMIN_GROUP, "admin", "system", "workspace")]
}

fn admin(documents: Vec<DocumentMeta>) -> AccessControl {
    AccessControl::new(&groups(&[ADMIN_GROUP]), admin_relations(), documents)
}

// FR-ACCESS-001, FR-ACCESS-004, FR-ACCESS-017, FR-ACCESS-018
#[test]
fn model_declares_the_expected_relations() {
    for fragment in [
        "type user",
        "type system",
        "type folder",
        "type document",
        "define owner: [user]",
        "define admin: [user]",
        "define none: [user]",
        "define can_read:",
        "define can_write:",
        "define can_create:",
        "parent->can_read",
        "parent->can_write",
        "parent->can_create",
        "but not direct",
        "but not (none or user_blocked)",
    ] {
        assert!(
            AUTH_MODEL.contains(fragment),
            "authorization model is missing {fragment}"
        );
    }
    assert!(
        !AUTH_MODEL.contains("private"),
        "document access must come from relations, not a property flag"
    );
}

#[test]
fn admin_capabilities_come_from_relations() {
    let admin = admin(vec![]);
    assert!(admin.is_admin());
    assert!(admin.can_manage_users());
    assert!(admin.can_manage_folders());
    assert!(admin.can_share());
    assert!(admin.can_read_folder(ROOT_FOLDER));
    assert!(admin.can_write_folder(ROOT_FOLDER));
    let page = document(DocumentId::new(), "page", Some(ROOT_FOLDER), None);
    assert!(admin.can_read_document(&page));
    assert!(admin.can_write_document(&page));

    // The group label alone grants nothing.
    let group_only = AccessControl::new(&groups(&[ADMIN_GROUP]), vec![], []);
    assert!(!group_only.is_admin());
    assert!(!group_only.can_manage_users());
    assert_eq!(group_only.folder_access(ROOT_FOLDER), AccessLevel::None);

    let member = member(vec![], vec![]);
    assert!(!member.is_admin());
    assert!(!member.can_manage_users());
    assert!(!member.can_manage_folders());
    assert!(!member.can_share());
    assert_eq!(member.folder_access(ROOT_FOLDER), AccessLevel::None);
}

// FR-ACCESS-005, FR-WORKSPACE-006, FR-MEMBER-013
#[test]
fn one_workspace_admin_tuple_writes_the_tree_and_the_index() {
    let index = document(DocumentId::new(), "workspace-index", None, None);
    let page = document(
        DocumentId::new(),
        "page",
        Some(PROJECTS_ARCHIVE_FOLDER),
        None,
    );
    let child = document(DocumentId::new(), "checklist", None, Some(page.id));
    let documents = vec![index.clone(), page.clone(), child.clone()];

    // A user belonging to built-in `admin` (plus another group) gets workspace admin.
    let workspace_admin = AccessControl::new(
        &groups(&[ADMIN_GROUP, "engineering"]),
        vec![group_relation(
            ADMIN_GROUP,
            "admin",
            "system",
            WORKSPACE_SYSTEM,
        )],
        documents.clone(),
    );
    assert!(workspace_admin.is_admin());
    for folder in [ROOT_FOLDER, PROJECTS_FOLDER, PROJECTS_ARCHIVE_FOLDER] {
        assert_eq!(
            workspace_admin.folder_access(folder),
            AccessLevel::Write,
            "{folder}"
        );
        assert!(workspace_admin.can_create_folder(folder), "{folder}");
    }
    for document in [&index, &page, &child] {
        assert_eq!(
            workspace_admin.document_access(document),
            AccessLevel::Write
        );
    }
    // A direct grant still takes precedence over the inherited write.
    let restricted = AccessControl::new(
        &groups(&[ADMIN_GROUP]),
        vec![
            group_relation(ADMIN_GROUP, "admin", "system", WORKSPACE_SYSTEM),
            relation("viewer", "document", &page.id.to_string()),
        ],
        documents.clone(),
    );
    assert_eq!(restricted.document_access(&page), AccessLevel::Read);

    // Only built-in `admin` may carry `system:workspace#admin` (DR-0094): a
    // custom group tuple on `system:workspace` is ignored even if present.
    let forged_custom = AccessControl::new(
        &groups(&["steward"]),
        vec![group_relation(
            "steward",
            "admin",
            "system",
            WORKSPACE_SYSTEM,
        )],
        documents.clone(),
    );
    assert!(!forged_custom.is_admin());
    assert_eq!(forged_custom.folder_access(ROOT_FOLDER), AccessLevel::None);
    assert_eq!(forged_custom.document_access(&page), AccessLevel::None);
    assert_eq!(forged_custom.document_access(&index), AccessLevel::Read);

    // Multi-group fan-out: a user holding multiple groups receives the union
    // of every group's grants, while grants for unheld groups are ignored.
    let multi = AccessControl::new(
        &groups(&[MEMBER_GROUP, "engineering", "design"]),
        vec![
            group_relation("engineering", "editor", "folder", PROJECTS_FOLDER),
            group_relation("design", "viewer", "folder", RESOURCES_FOLDER),
            group_relation("finance", "editor", "folder", NOTES_FOLDER),
        ],
        documents,
    );
    assert!(!multi.is_admin());
    assert_eq!(multi.folder_access(PROJECTS_FOLDER), AccessLevel::Write);
    assert_eq!(multi.document_access(&page), AccessLevel::Write);
    assert_eq!(multi.folder_access(RESOURCES_FOLDER), AccessLevel::Read);
    assert_eq!(multi.folder_access(NOTES_FOLDER), AccessLevel::None);
}

// FR-ACCESS-005, FR-WORKSPACE-005
#[test]
fn workspace_admin_reaches_only_the_workspace_tree() {
    let stray = document(
        DocumentId::new(),
        "page",
        Some("0190a000-0000-7000-8000-0000000000ff/0190a000-0000-7000-8000-0000000000fe"),
        None,
    );
    let named = document(DocumentId::new(), "page", Some("elsewhere/notes"), None);
    let admin = admin(vec![stray.clone(), named.clone()]);
    assert_eq!(admin.document_access(&stray), AccessLevel::None);
    assert_eq!(admin.document_access(&named), AccessLevel::None);
    assert_eq!(
        admin.folder_access("0190a000-0000-7000-8000-0000000000ff"),
        AccessLevel::None
    );
}

// FR-AUTH-005
#[test]
fn public_principals_never_hold_workspace_capabilities() {
    let page = document(DocumentId::new(), "page", Some(PROJECTS_FOLDER), None);
    let public = AccessControl::public(
        vec![AccessRelation {
            subject_id: SubjectId::public(),
            object_type: "system".to_string(),
            object_id: ObjectId::from(WORKSPACE_SYSTEM),
            relation: "admin".to_string(),
        }],
        vec![page.clone()],
    );
    assert!(!public.is_admin());
    assert_eq!(public.folder_access(ROOT_FOLDER), AccessLevel::None);
    assert_eq!(public.document_access(&page), AccessLevel::None);
}

#[test]
fn folder_relations_inherit_to_descendants() {
    let doc = document(DocumentId::new(), "page", Some(PROJECTS_FOLDER), None);

    let viewer = member(
        vec![relation("viewer", "folder", ROOT_FOLDER)],
        vec![doc.clone()],
    );
    assert_eq!(viewer.folder_access(PROJECTS_FOLDER), AccessLevel::Read);
    assert!(viewer.can_read_document(&doc));
    assert!(!viewer.can_write_document(&doc));

    let editor = member(
        vec![relation("editor", "folder", PROJECTS_FOLDER)],
        vec![doc.clone()],
    );
    assert!(editor.can_read_document(&doc));
    assert!(editor.can_write_document(&doc));
}

#[test]
fn folder_editor_can_create_and_create_inherits_to_descendants() {
    // The workspace root folder is an ordinary folder key and the first
    // segment of every descendant path.
    let root_editor = member(vec![relation("editor", "folder", ROOT_FOLDER)], vec![]);
    assert!(root_editor.can_create_folder(ROOT_FOLDER));
    assert!(root_editor.can_create_folder(PROJECTS_FOLDER));
    assert!(root_editor.can_create_folder(PROJECTS_ARCHIVE_FOLDER));

    // A folder editor also inherits create into child folders.
    let nested_editor = member(vec![relation("editor", "folder", PROJECTS_FOLDER)], vec![]);
    assert!(nested_editor.can_create_folder(PROJECTS_FOLDER));
    assert!(nested_editor.can_create_folder(PROJECTS_ARCHIVE_FOLDER));
    assert!(!nested_editor.can_create_folder(ROOT_FOLDER));
    assert!(!nested_editor.can_create_folder(RESOURCES_FOLDER));

    // Viewers read but cannot create.
    let viewer = member(vec![relation("viewer", "folder", ROOT_FOLDER)], vec![]);
    assert!(viewer.can_read_folder(PROJECTS_FOLDER));
    assert!(!viewer.can_create_folder(PROJECTS_FOLDER));

    // The group label alone and public mode grant nothing.
    let group_only = AccessControl::new(&groups(&[ADMIN_GROUP]), vec![], []);
    assert!(!group_only.can_create_folder(ROOT_FOLDER));
    let public = AccessControl::public(vec![], []);
    assert!(!public.can_create_folder(ROOT_FOLDER));
}

#[test]
fn direct_document_relations_override_inherited_access() {
    let doc = document(DocumentId::new(), "page", Some(PROJECTS_FOLDER), None);
    let document_id = doc.id.to_string();

    // A direct document grant wins over inherited folder access, even when the
    // inherited grant is stronger.
    let overridden = member(
        vec![
            relation("editor", "folder", ROOT_FOLDER),
            relation("viewer", "document", &document_id),
        ],
        vec![doc.clone()],
    );
    assert_eq!(overridden.document_access(&doc), AccessLevel::Read);

    // The reverse direction: a direct editor keeps write access even though
    // the folder only grants read.
    let elevated = member(
        vec![
            relation("viewer", "folder", ROOT_FOLDER),
            relation("editor", "document", &document_id),
        ],
        vec![doc.clone()],
    );
    assert_eq!(elevated.document_access(&doc), AccessLevel::Write);

    // With no direct grant, folder access still applies.
    let inherited = member(
        vec![relation("editor", "folder", ROOT_FOLDER)],
        vec![doc.clone()],
    );
    assert_eq!(inherited.document_access(&doc), AccessLevel::Write);

    let viewer = member(
        vec![relation("viewer", "document", &document_id)],
        vec![doc.clone()],
    );
    assert_eq!(viewer.document_access(&doc), AccessLevel::Read);
}

#[test]
fn parent_document_relations_inherit_to_child_documents() {
    let page_id = DocumentId::new();
    let page = document(page_id, "page", Some(ROOT_FOLDER), None);
    let child = document(DocumentId::new(), "checklist", None, Some(page_id));

    let viewer = member(
        vec![relation("viewer", "folder", ROOT_FOLDER)],
        vec![page.clone(), child.clone()],
    );
    assert!(viewer.can_read_document(&child));
    assert!(!viewer.can_write_document(&child));

    let editor = member(
        vec![relation("editor", "folder", ROOT_FOLDER)],
        vec![page, child.clone()],
    );
    assert!(editor.can_read_document(&child));
    assert!(editor.can_write_document(&child));
}

#[test]
fn parent_cycles_terminate_without_access() {
    let left_id = DocumentId::new();
    let right_id = DocumentId::new();
    let left = document(left_id, "page", None, Some(right_id));
    let right = document(right_id, "page", None, Some(left_id));
    let control = member(
        vec![relation("viewer", "folder", ROOT_FOLDER)],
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

    let mut admin_relations = admin_relations();
    admin_relations.push(relation("editor", "document", &index.id.to_string()));
    let admin = AccessControl::new(
        &groups(&[ADMIN_GROUP]),
        admin_relations,
        vec![index.clone()],
    );
    assert_eq!(admin.document_access(&index), AccessLevel::Write);

    let public = AccessControl::public(vec![], vec![index.clone(), legacy_item.clone()]);
    assert_eq!(public.document_access(&index), AccessLevel::None);
    assert_eq!(public.document_access(&legacy_item), AccessLevel::None);
}

// FR-ACCESS-009
#[test]
fn the_index_neither_inherits_access_nor_passes_it_on() {
    let folder = ROOT_FOLDER;
    let index_id = DocumentId::new();
    // An index that carries placement properties still ignores them.
    let index = document(index_id, "workspace-index", Some(folder), None);
    let child = document(DocumentId::new(), "page", None, Some(index_id));

    let editor = member(
        vec![relation("editor", "folder", folder)],
        vec![index.clone(), child.clone()],
    );
    assert_eq!(editor.document_access(&index), AccessLevel::Read);

    // Every member reads the index; that is not a grant a child inherits.
    let outsider = member(vec![], vec![index.clone(), child.clone()]);
    assert_eq!(outsider.document_access(&index), AccessLevel::Read);
    assert_eq!(outsider.document_access(&child), AccessLevel::None);

    let public = AccessControl::public(
        vec![AccessRelation {
            subject_id: SubjectId::public(),
            object_type: "folder".to_string(),
            object_id: ObjectId::from(folder),
            relation: "viewer".to_string(),
        }],
        vec![index.clone()],
    );
    assert_eq!(public.document_access(&index), AccessLevel::None);
}

#[test]
fn public_wildcard_subject_uses_the_same_model() {
    let doc = document(DocumentId::new(), "page", Some(PUBLIC_FOLDER), None);
    let public_relation = |relation: &str, object_type: &str, object_id: &str| AccessRelation {
        subject_id: SubjectId::public(),
        object_type: object_type.to_string(),
        object_id: ObjectId::from(object_id),
        relation: relation.to_string(),
    };

    let viewer = AccessControl::new(
        &groups(&[MEMBER_GROUP]),
        vec![public_relation("viewer", "folder", ROOT_FOLDER)],
        vec![doc.clone()],
    );
    assert!(viewer.can_read_document(&doc));
    assert!(!viewer.can_write_document(&doc));

    let editor = AccessControl::new(
        &groups(&[MEMBER_GROUP]),
        vec![public_relation("editor", "folder", PUBLIC_FOLDER)],
        vec![doc.clone()],
    );
    assert!(editor.can_write_document(&doc));
}

// FR-AUTH-005
#[test]
fn public_principals_never_write_even_with_editor_grants() {
    let doc = document(DocumentId::new(), "page", Some(PUBLIC_FOLDER), None);
    let public_relation = |relation: &str, object_type: &str, object_id: &str| AccessRelation {
        subject_id: SubjectId::public(),
        object_type: object_type.to_string(),
        object_id: ObjectId::from(object_id),
        relation: relation.to_string(),
    };

    let control = AccessControl::public(
        vec![
            public_relation("editor", "folder", PUBLIC_FOLDER),
            public_relation("editor", "document", &doc.id.to_string()),
        ],
        vec![doc.clone()],
    );

    assert_eq!(control.document_access(&doc), AccessLevel::Read);
    assert!(!control.can_write_document(&doc));
    assert!(!control.can_write_folder(PUBLIC_FOLDER));
    assert!(!control.can_create_folder(PUBLIC_FOLDER));

    let viewer = AccessControl::public(
        vec![public_relation("viewer", "document", &doc.id.to_string())],
        vec![doc.clone()],
    );
    assert_eq!(viewer.document_access(&doc), AccessLevel::Read);

    let workspace_admin = AccessControl::public(
        vec![group_relation(
            ADMIN_GROUP,
            "admin",
            "system",
            WORKSPACE_SYSTEM,
        )],
        [],
    );
    assert!(!workspace_admin.is_admin());
    assert!(!workspace_admin.can_manage_users());
    assert!(!workspace_admin.can_manage_folders());
    assert!(!workspace_admin.can_share());
}

#[test]
fn document_metadata_is_read_from_properties() {
    let page_id = DocumentId::new();
    let parent_id = DocumentId::new();
    let meta = DocumentMeta::from_properties(
        page_id,
        &serde_json::json!({
            "content_type": "page",
            "folder": PROJECTS_FOLDER,
            "parent": parent_id.to_string()
        }),
    );
    assert_eq!(meta.id, page_id);
    assert_eq!(meta.content_type, "page");
    assert_eq!(meta.folder.as_deref(), Some(PROJECTS_FOLDER));
    let parent_value = parent_id.to_string();
    assert_eq!(meta.parent.as_deref(), Some(parent_value.as_str()));

    let empty = DocumentMeta::from_properties(DocumentId::new(), &serde_json::json!({}));
    assert_eq!(empty.content_type, "");
    assert_eq!(empty.folder, None);
    assert_eq!(empty.parent, None);
}

// FR-ACCESS-004, FR-ACCESS-018: direct subfolder grants/revocations override
// inherited parent folder grants uniformly with documents.
#[test]
fn subfolder_direct_relations_override_inherited_grants() {
    let doc = document(DocumentId::new(), "page", Some(PROJECTS_FOLDER), None);

    // A direct `viewer` on a subfolder downgrades an inherited `editor` from the parent.
    let downgraded = member(
        vec![
            relation("editor", "folder", ROOT_FOLDER),
            relation("viewer", "folder", PROJECTS_FOLDER),
        ],
        vec![doc.clone()],
    );
    assert_eq!(downgraded.folder_access(PROJECTS_FOLDER), AccessLevel::Read);
    assert!(!downgraded.can_create_folder(PROJECTS_FOLDER));
    assert_eq!(downgraded.document_access(&doc), AccessLevel::Read);

    // A direct `editor` on a subfolder elevates an inherited `viewer` from the parent.
    let elevated = member(
        vec![
            relation("viewer", "folder", ROOT_FOLDER),
            relation("editor", "folder", PROJECTS_FOLDER),
        ],
        vec![doc.clone()],
    );
    assert_eq!(elevated.folder_access(PROJECTS_FOLDER), AccessLevel::Write);
    assert!(elevated.can_create_folder(PROJECTS_FOLDER));
    assert_eq!(elevated.document_access(&doc), AccessLevel::Write);

    // A direct `none` on a subfolder revokes inherited access for the folder and descendants.
    let revoked = member(
        vec![
            relation("editor", "folder", ROOT_FOLDER),
            relation("none", "folder", PROJECTS_FOLDER),
        ],
        vec![doc.clone()],
    );
    assert_eq!(revoked.folder_access(PROJECTS_FOLDER), AccessLevel::None);
    assert!(!revoked.can_create_folder(PROJECTS_FOLDER));
    assert_eq!(revoked.document_access(&doc), AccessLevel::None);
}

#[test]
fn folder_and_parent_grants_are_combined() {
    let parent_id = DocumentId::new();
    let parent = document(parent_id, "page", None, None);
    let child = document(
        DocumentId::new(),
        "page",
        Some(ROOT_FOLDER),
        Some(parent_id),
    );

    let control = member(
        vec![
            relation("viewer", "folder", ROOT_FOLDER),
            relation("editor", "document", &parent_id.to_string()),
        ],
        vec![parent, child.clone()],
    );
    assert_eq!(control.document_access(&child), AccessLevel::Write);
}

#[test]
fn legacy_checklists_only_fill_in_without_folder_or_parent() {
    let with_folder = document(DocumentId::new(), "checklist", Some(ROOT_FOLDER), None);
    let viewer = member(
        vec![relation("viewer", "folder", ROOT_FOLDER)],
        vec![with_folder.clone()],
    );
    assert_eq!(viewer.document_access(&with_folder), AccessLevel::Read);

    let orphan = document(DocumentId::new(), "checklist", None, None);
    let orphan_control = member(vec![], vec![orphan.clone()]);
    assert_eq!(orphan_control.document_access(&orphan), AccessLevel::Write);
}

#[test]
fn name_based_folder_keys_are_never_authorized() {
    // Folder keys must be UUID paths. Legacy slugs are denied at the
    // authorization boundary so a stale cache or relation cannot grant access.
    let control = member(
        vec![relation("editor", "folder", "workspace/#notes*")],
        vec![],
    );
    assert_eq!(
        control.folder_access("workspace/#notes*"),
        AccessLevel::None
    );
    assert!(!control.can_write_folder("workspace/#notes*"));
    assert!(!control.can_create_folder("workspace/#notes*"));

    // UUID folder keys are normalized, so grants written with surrounding
    // slashes still resolve after lookups trim the key.
    let slashed = member(
        vec![relation("editor", "folder", SLASHED_ROOT_FOLDER)],
        vec![],
    );
    assert!(slashed.can_create_folder(ROOT_FOLDER));
    assert!(slashed.can_create_folder(SLASHED_ROOT_FOLDER));
}

#[test]
fn owners_keep_write_access_without_inherited_grants() {
    let id = DocumentId::new();
    let doc = document(id, "page", Some("elsewhere/notes"), None);

    let owner = member(
        vec![relation("owner", "document", &id.to_string())],
        vec![doc.clone()],
    );
    assert_eq!(owner.document_access(&doc), AccessLevel::Write);

    let shared = member(
        vec![relation("viewer", "document", &id.to_string())],
        vec![doc.clone()],
    );
    assert_eq!(shared.document_access(&doc), AccessLevel::Read);

    // The admin role carries no special bypass: without an owner or direct
    // grant, an admin is denied too.
    let admin = admin(vec![doc.clone()]);
    assert_eq!(admin.document_access(&doc), AccessLevel::None);
}

// FR-BLOB-020: a blob document is read-only for everyone, its owner and
// administrators included, while reading it still follows the usual grants.
#[test]
fn blob_documents_are_capped_at_read() {
    let page_id = DocumentId::new();
    let page = document(page_id, "page", Some(PROJECTS_FOLDER), None);
    let blob_id = DocumentId::new();
    let blob = blob(blob_id, &[page_id]);

    let owner = member(
        vec![
            relation("owner", "document", &blob_id.to_string()),
            relation("owner", "document", &page_id.to_string()),
        ],
        vec![page.clone(), blob.clone()],
    );
    assert_eq!(owner.document_access(&page), AccessLevel::Write);
    assert_eq!(owner.document_access(&blob), AccessLevel::Read);
    assert!(!owner.can_write_document_id(blob_id));

    let editor = member(
        vec![relation("editor", "document", &blob_id.to_string())],
        vec![blob.clone()],
    );
    assert_eq!(editor.document_access(&blob), AccessLevel::Read);

    let admin = admin(vec![document(
        blob_id,
        BLOB_CONTENT_TYPE,
        Some(ROOT_FOLDER),
        None,
    )]);
    assert_eq!(admin.document_access_by_id(blob_id), AccessLevel::Read);

    // The cap never grants: without a grant there is still no access.
    let stranger = member(Vec::new(), vec![page, blob.clone()]);
    assert_eq!(stranger.document_access(&blob), AccessLevel::None);
}

// FR-BLOB-022: whoever reads a document that refers to a blob reads the
// blob, and only reads it.
#[test]
fn blob_documents_are_read_through_their_referrers() {
    let first_id = DocumentId::new();
    let first = document(first_id, "page", Some(PROJECTS_FOLDER), None);
    let second_id = DocumentId::new();
    let second = document(second_id, "page", Some(RESOURCES_FOLDER), None);
    let blob_id = DocumentId::new();
    let shared = blob(blob_id, &[first_id, second_id]);
    let documents = || vec![first.clone(), second.clone(), shared.clone()];

    // A reader of either referrer reads the blob, by id and as metadata.
    for folder in [PROJECTS_FOLDER, RESOURCES_FOLDER] {
        let reader = member(vec![relation("viewer", "folder", folder)], documents());
        assert_eq!(
            reader.document_access(&shared),
            AccessLevel::Read,
            "{folder}"
        );
        assert_eq!(reader.document_access_by_id(blob_id), AccessLevel::Read);
    }
    // A writer of a referrer still only reads it.
    let writer = member(
        vec![relation("owner", "document", &first_id.to_string())],
        documents(),
    );
    assert_eq!(writer.document_access(&first), AccessLevel::Write);
    assert_eq!(writer.document_access(&shared), AccessLevel::Read);
    // A reader of no referrer reads nothing.
    let outsider = member(
        vec![relation("viewer", "folder", NOTES_FOLDER)],
        documents(),
    );
    assert_eq!(outsider.document_access(&shared), AccessLevel::None);
    // A referrer the snapshot does not hold cannot be resolved.
    let partial = member(
        vec![relation("viewer", "folder", RESOURCES_FOLDER)],
        vec![first.clone(), shared.clone()],
    );
    assert_eq!(partial.document_access(&shared), AccessLevel::None);
    // A direct grant on the blob takes precedence, as for any document.
    let direct = member(
        vec![
            relation("viewer", "folder", PROJECTS_FOLDER),
            relation("viewer", "document", &blob_id.to_string()),
        ],
        documents(),
    );
    assert_eq!(direct.document_access(&shared), AccessLevel::Read);
}

// FR-BLOB-022
#[test]
fn a_referrer_passes_on_the_access_it_inherits() {
    let page_id = DocumentId::new();
    let page = document(page_id, "page", Some(PROJECTS_FOLDER), None);
    let row_id = DocumentId::new();
    let row = document(row_id, "row", None, Some(page_id));
    let blob_id = DocumentId::new();
    let image = blob(blob_id, &[row_id]);

    let reader = member(
        vec![relation("viewer", "folder", ROOT_FOLDER)],
        vec![page.clone(), row.clone(), image.clone()],
    );
    assert_eq!(reader.document_access(&row), AccessLevel::Read);
    assert_eq!(reader.document_access(&image), AccessLevel::Read);

    let page_reader = member(
        vec![relation("viewer", "document", &page_id.to_string())],
        vec![page, row, image.clone()],
    );
    assert_eq!(page_reader.document_access(&image), AccessLevel::Read);

    let public = AccessControl::public(
        vec![AccessRelation {
            subject_id: SubjectId::public(),
            ..relation("viewer", "folder", PROJECTS_FOLDER)
        }],
        vec![
            document(page_id, "page", Some(PROJECTS_FOLDER), None),
            document(row_id, "row", None, Some(page_id)),
            image.clone(),
        ],
    );
    assert_eq!(public.document_access(&image), AccessLevel::Read);
}

// FR-BLOB-022: only a blob document is read through referrers. Any other
// document's properties are written by its editors, so a `referrers`
// property there must not open it to anyone.
#[test]
fn only_blob_documents_have_referrers() {
    let page_id = DocumentId::new();
    let page = document(page_id, "page", Some(PROJECTS_FOLDER), None);
    let target_id = DocumentId::new();
    let properties = serde_json::json!({
        "content_type": "page",
        "folder": NOTES_FOLDER,
        "referrers": [page_id.to_string()],
    });
    let target = DocumentMeta::from_properties(target_id, &properties);
    assert!(target.referrers.is_empty());
    // Not even when a caller fills the field itself.
    let forged = DocumentMeta {
        referrers: vec![page_id],
        ..target
    };
    let reader = member(
        vec![relation("viewer", "folder", PROJECTS_FOLDER)],
        vec![page.clone(), forged.clone()],
    );
    assert_eq!(reader.document_access(&forged), AccessLevel::None);
    assert_eq!(reader.document_access_by_id(target_id), AccessLevel::None);

    // A blob document's referrers are read from its properties, and the
    // workspace index passes nothing on.
    let index_id = DocumentId::new();
    let index = document(index_id, "workspace-index", None, None);
    let properties = serde_json::json!({
        "content_type": BLOB_CONTENT_TYPE,
        "referrers": [index_id.to_string(), "not-an-id", page_id.to_string()],
    });
    let image = DocumentMeta::from_properties(DocumentId::new(), &properties);
    assert_eq!(image.referrers, vec![index_id, page_id]);
    let member_only = member(Vec::new(), vec![index, image.clone()]);
    assert_eq!(member_only.document_access(&image), AccessLevel::None);
    let reader = member(
        vec![relation("viewer", "folder", PROJECTS_FOLDER)],
        vec![page, image.clone()],
    );
    assert_eq!(reader.document_access(&image), AccessLevel::Read);
}

#[test]
fn document_metadata_reads_folder_and_parent() {
    let parent = DocumentId::new();
    let meta = DocumentMeta::from_properties(
        DocumentId::new(),
        &serde_json::json!({
            "content_type": "page",
            "folder": NOTES_FOLDER,
            "parent": parent.to_string()
        }),
    );
    assert_eq!(meta.content_type, "page");
    assert_eq!(meta.folder.as_deref(), Some(NOTES_FOLDER));
    assert_eq!(meta.parent.as_deref(), Some(parent.to_string().as_str()));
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

/// Access of the last document in a chain of `ancestors` parents whose root
/// carries a direct grant.
fn access_below(ancestors: usize) -> AccessLevel {
    let root = DocumentId::new();
    let mut documents = vec![document(root, "page", None, None)];
    let mut parent = root;
    for _ in 0..ancestors {
        let id = DocumentId::new();
        documents.push(document(id, "page", None, Some(parent)));
        parent = id;
    }
    let leaf = documents.last().unwrap().clone();
    let control = member(
        vec![relation("viewer", "document", &root.to_string())],
        documents,
    );
    control.document_access(&leaf)
}

// The server loads `MAX_ANCESTORS` parents per check and the offline client
// holds them all; both must stop inheriting at the same depth.
#[test]
fn inheritance_stops_at_the_documented_depth() {
    assert_eq!(access_below(1), AccessLevel::Read);
    assert_eq!(access_below(planrs_auth::MAX_ANCESTORS), AccessLevel::Read);
    assert_eq!(
        access_below(planrs_auth::MAX_ANCESTORS + 1),
        AccessLevel::None
    );
}

// Stored session and invitation hashes are compared as text, so the form is
// part of the contract: lowercase hex of the SHA-256 digest.
#[test]
fn bearer_credentials_are_stored_as_lowercase_sha256_hex() {
    assert_eq!(
        planrs_auth::sha256_hex(b"abc"),
        "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    );
}

/// A chain of `ancestors` parents under a root that carries a direct viewer
/// grant, and the grant: the leaf is readable when `ancestors` is at most
/// `MAX_ANCESTORS`.
fn readable_chain(ancestors: usize) -> (Vec<DocumentMeta>, AccessRelation) {
    let root = DocumentId::new();
    let mut documents = vec![document(root, "page", None, None)];
    let mut parent = root;
    for _ in 0..ancestors {
        let id = DocumentId::new();
        documents.push(document(id, "page", None, Some(parent)));
        parent = id;
    }
    (documents, relation("viewer", "document", &root.to_string()))
}

// FR-BLOB-022: every referrer counts on its own. A referrer as deep as a
// document may be still passes on its readers, and one the engine cannot
// resolve does not hide the others.
#[test]
fn each_referrer_of_a_blob_is_resolved_on_its_own() {
    let (deep, grant) = readable_chain(planrs_auth::MAX_ANCESTORS);
    let deep_leaf = deep.last().unwrap().id;
    let blob_id = DocumentId::new();
    let mut documents = deep;
    documents.push(blob(blob_id, &[deep_leaf]));
    let reader = member(vec![grant], documents);
    assert_eq!(reader.document_access_by_id(deep_leaf), AccessLevel::Read);
    assert_eq!(reader.document_access_by_id(blob_id), AccessLevel::Read);

    let (too_deep, _) = readable_chain(planrs_auth::MAX_ANCESTORS + 1);
    let too_deep_leaf = too_deep.last().unwrap().id;
    let shallow = DocumentId::new();
    let blob_id = DocumentId::new();
    let mut documents = too_deep;
    documents.push(document(shallow, "page", Some(PROJECTS_FOLDER), None));
    documents.push(blob(blob_id, &[too_deep_leaf, shallow]));
    let reader = member(
        vec![relation("viewer", "folder", PROJECTS_FOLDER)],
        documents,
    );
    assert_eq!(reader.document_access_by_id(blob_id), AccessLevel::Read);
}

fn nested_folder_path(segments: usize) -> String {
    assert!(segments >= 1);
    let mut parts = Vec::with_capacity(segments);
    parts.push(ROOT_FOLDER.to_string());
    for _ in 1..segments {
        parts.push(DocumentId::new().to_string());
    }
    parts.join("/")
}

// FR-WORKSPACE-005, FR-WORKSPACE-007: deep folder paths up to MAX_ANCESTORS
// segments evaluate in linear time without duplicating stored tuples into
// contextual tuples, and deeper paths are rejected.
#[test]
fn deep_folder_checks_avoid_exponential_blowup_and_enforce_depth_cap() {
    let deep_24 = nested_folder_path(24);
    let doc = document(DocumentId::new(), "page", Some(&deep_24), None);

    // Denied check traverses the full 24-segment chain for both write and read;
    // with duplicated store+context tuples this triggered O(2^25) leaf calls.
    let denied = member(vec![], vec![doc.clone()]);
    let started = std::time::Instant::now();
    assert_eq!(denied.document_access(&doc), AccessLevel::None);
    assert!(!denied.can_read_document(&doc));
    assert!(!denied.can_write_document(&doc));
    assert_eq!(denied.folder_access(&deep_24), AccessLevel::None);
    assert!(!denied.can_create_folder(&deep_24));
    assert!(
        started.elapsed() < std::time::Duration::from_secs(1),
        "24-segment folder check took {:?}",
        started.elapsed()
    );

    // Root grant and workspace admin reach a 24-segment folder cleanly.
    let root_viewer = member(
        vec![relation("viewer", "folder", ROOT_FOLDER)],
        vec![doc.clone()],
    );
    assert_eq!(root_viewer.document_access(&doc), AccessLevel::Read);
    assert!(root_viewer.can_read_document(&doc));
    assert!(!root_viewer.can_write_document(&doc));

    let workspace_admin = admin(vec![doc.clone()]);
    assert_eq!(workspace_admin.document_access(&doc), AccessLevel::Write);
    assert_eq!(workspace_admin.folder_access(&deep_24), AccessLevel::Write);

    // External (not preloaded) document in the same deep folder also avoids
    // duplicating the already-stored folder chain.
    let external = document(DocumentId::new(), "page", Some(&deep_24), None);
    let started = std::time::Instant::now();
    assert_eq!(denied.document_access(&external), AccessLevel::None);
    assert_eq!(root_viewer.document_access(&external), AccessLevel::Read);
    assert!(
        started.elapsed() < std::time::Duration::from_secs(1),
        "external 24-segment folder check took {:?}",
        started.elapsed()
    );

    // 25 segments (MAX_ANCESTORS) is the upper bound; 26 segments is rejected.
    let deep_25 = nested_folder_path(planrs_auth::MAX_ANCESTORS);
    let too_deep = nested_folder_path(planrs_auth::MAX_ANCESTORS + 1);
    assert_eq!(
        planrs_auth::valid_folder_key(&format!("/{deep_25}/")),
        Some(deep_25.clone())
    );
    assert_eq!(planrs_auth::valid_folder_key(&too_deep), None);

    let doc_25 = document(DocumentId::new(), "page", Some(&deep_25), None);
    let doc_26 = document(DocumentId::new(), "page", Some(&too_deep), None);
    let root_editor = member(
        vec![relation("editor", "folder", ROOT_FOLDER)],
        vec![doc_25.clone(), doc_26.clone()],
    );
    assert_eq!(root_editor.folder_access(&deep_25), AccessLevel::Write);
    assert_eq!(root_editor.document_access(&doc_25), AccessLevel::Write);
    assert_eq!(root_editor.folder_access(&too_deep), AccessLevel::None);
    assert!(!root_editor.can_create_folder(&too_deep));
    assert_eq!(root_editor.document_access(&doc_26), AccessLevel::None);
}

// FR-WORKSPACE-005: legacy non-UUID folder grants never authorize documents
// either, matching folder_access.
#[test]
fn non_uuid_folder_grants_do_not_authorize_documents() {
    let legacy_doc = document(DocumentId::new(), "page", Some("workspace/#notes*"), None);
    let control = member(
        vec![relation("editor", "folder", "workspace/#notes*")],
        vec![legacy_doc.clone()],
    );
    assert_eq!(control.document_access(&legacy_doc), AccessLevel::None);
    assert!(!control.can_read_document(&legacy_doc));
    assert!(!control.can_write_document(&legacy_doc));
}

// FR-ACCESS-005, FR-ACCESS-017: `inherit = none` on a document isolates it
// from ancestor folders and parent documents, excluding even workspace admins
// unless explicitly granted, while preserving owner, direct grants, and
// private propagation to child documents and blobs.
#[test]
fn document_inheritance_break_creates_private_documents() {
    let page_id = DocumentId::new();
    let page = document(page_id, "page", Some(PROJECTS_FOLDER), None);
    let child_id = DocumentId::new();
    let child = document(child_id, "checklist", None, Some(page_id));
    let blob_id = DocumentId::new();
    let attachment = blob(blob_id, &[page_id]);
    let docs = || vec![page.clone(), child.clone(), attachment.clone()];

    // Owner keeps write on the private page, write on its child, and read on its blob.
    let owner = member(
        vec![
            relation("owner", "document", &page_id.to_string()),
            inherit_break("document", &page_id.to_string()),
        ],
        docs(),
    );
    assert_eq!(owner.document_access(&page), AccessLevel::Write);
    assert_eq!(owner.document_access(&child), AccessLevel::Write);
    assert_eq!(owner.document_access(&attachment), AccessLevel::Read);

    // Folder editor member loses all access to the private page, child, and blob.
    let folder_editor = member(
        vec![
            relation("editor", "folder", ROOT_FOLDER),
            inherit_break("document", &page_id.to_string()),
        ],
        docs(),
    );
    assert_eq!(folder_editor.document_access(&page), AccessLevel::None);
    assert_eq!(folder_editor.document_access(&child), AccessLevel::None);
    assert_eq!(
        folder_editor.document_access(&attachment),
        AccessLevel::None
    );

    // Workspace admin (including direct root viewer from setup.rs) also loses
    // inherited access when the page breaks inheritance, while keeping `is_admin()`.
    let mut admin_rels = admin_relations();
    admin_rels.push(relation("viewer", "folder", ROOT_FOLDER));
    admin_rels.push(inherit_break("document", &page_id.to_string()));
    let excluded_admin = AccessControl::new(&groups(&[ADMIN_GROUP]), admin_rels.clone(), docs());
    assert!(excluded_admin.is_admin());
    assert_eq!(excluded_admin.document_access(&page), AccessLevel::None);
    assert_eq!(excluded_admin.document_access(&child), AccessLevel::None);
    assert_eq!(
        excluded_admin.document_access(&attachment),
        AccessLevel::None
    );

    // Contextual (not preloaded) document check respects `inherit = none` too.
    let contextual_admin = AccessControl::new(&groups(&[ADMIN_GROUP]), admin_rels.clone(), vec![]);
    assert_eq!(contextual_admin.document_access(&page), AccessLevel::None);

    // Explicitly adding the admin (or another member) grants direct access again.
    admin_rels.push(relation("viewer", "document", &page_id.to_string()));
    let invited_admin = AccessControl::new(&groups(&[ADMIN_GROUP]), admin_rels, docs());
    assert_eq!(invited_admin.document_access(&page), AccessLevel::Read);
    assert_eq!(invited_admin.document_access(&child), AccessLevel::Read);
    assert_eq!(
        invited_admin.document_access(&attachment),
        AccessLevel::Read
    );

    // Public folder grant does not leak into a private document unless `*` is direct.
    let public_denied = AccessControl::public(
        vec![
            public_relation("viewer", "folder", PROJECTS_FOLDER),
            inherit_break("document", &page_id.to_string()),
        ],
        docs(),
    );
    assert_eq!(public_denied.document_access(&page), AccessLevel::None);
    assert_eq!(
        public_denied.document_access(&attachment),
        AccessLevel::None
    );

    // A private child document also ignores its parent document's grants.
    let private_child = member(
        vec![
            relation("editor", "document", &page_id.to_string()),
            inherit_break("document", &child_id.to_string()),
        ],
        docs(),
    );
    assert_eq!(private_child.document_access(&page), AccessLevel::Write);
    assert_eq!(private_child.document_access(&child), AccessLevel::None);
}

// FR-ACCESS-005, FR-ACCESS-017: `inherit = none` on a subfolder isolates that
// subfolder and all nested folders/documents from parent grants and admin
// folder inheritance, while root `WORKSPACE_FOLDER` ignores `inherit = none`.
#[test]
fn subfolder_inheritance_break_creates_private_subfolders() {
    let nested_doc = document(
        DocumentId::new(),
        "page",
        Some(PROJECTS_ARCHIVE_FOLDER),
        None,
    );
    let root_doc = document(DocumentId::new(), "page", Some(ROOT_FOLDER), None);

    // Admin cannot reach the private subfolder or its descendants without a direct grant.
    let mut admin_rels = admin_relations();
    admin_rels.push(relation("viewer", "folder", ROOT_FOLDER));
    admin_rels.push(inherit_break("folder", PROJECTS_FOLDER));
    let isolated_admin = AccessControl::new(
        &groups(&[ADMIN_GROUP]),
        admin_rels.clone(),
        vec![nested_doc.clone(), root_doc.clone()],
    );
    assert!(isolated_admin.is_admin());
    assert_eq!(
        isolated_admin.folder_access(ROOT_FOLDER),
        AccessLevel::Write
    );
    assert_eq!(
        isolated_admin.document_access(&root_doc),
        AccessLevel::Write
    );
    assert_eq!(
        isolated_admin.folder_access(PROJECTS_FOLDER),
        AccessLevel::None
    );
    assert!(!isolated_admin.can_create_folder(PROJECTS_FOLDER));
    assert_eq!(
        isolated_admin.folder_access(PROJECTS_ARCHIVE_FOLDER),
        AccessLevel::None
    );
    assert_eq!(
        isolated_admin.document_access(&nested_doc),
        AccessLevel::None
    );

    // Contextual subfolder checks (folder not preloaded) also stop at the break.
    let contextual_admin = AccessControl::new(&groups(&[ADMIN_GROUP]), admin_rels, vec![]);
    assert_eq!(
        contextual_admin.folder_access(PROJECTS_ARCHIVE_FOLDER),
        AccessLevel::None
    );
    assert_eq!(
        contextual_admin.document_access(&nested_doc),
        AccessLevel::None
    );

    // A group granted `editor` directly on the private subfolder reaches its subtree.
    let team_member = AccessControl::new(
        &groups(&[MEMBER_GROUP, "design"]),
        vec![
            relation("viewer", "folder", ROOT_FOLDER),
            inherit_break("folder", PROJECTS_FOLDER),
            group_relation("design", "editor", "folder", PROJECTS_FOLDER),
        ],
        vec![nested_doc.clone()],
    );
    assert_eq!(
        team_member.folder_access(PROJECTS_FOLDER),
        AccessLevel::Write
    );
    assert!(team_member.can_create_folder(PROJECTS_ARCHIVE_FOLDER));
    assert_eq!(team_member.document_access(&nested_doc), AccessLevel::Write);

    // `WORKSPACE_FOLDER` ignores `inherit = none` so admin root access stays intact.
    let mut root_break = admin_relations();
    root_break.push(inherit_break("folder", ROOT_FOLDER));
    let root_admin =
        AccessControl::new(&groups(&[ADMIN_GROUP]), root_break, vec![root_doc.clone()]);
    assert_eq!(root_admin.folder_access(ROOT_FOLDER), AccessLevel::Write);
    assert_eq!(root_admin.document_access(&root_doc), AccessLevel::Write);
}

// FR-ACCESS-004, FR-ACCESS-018: per-subject `none` revocations preserve
// multi-group independence while letting a concrete user rule override groups.
#[test]
fn per_subject_none_revocations_respect_multi_group_and_user_precedence() {
    let doc = document(DocumentId::new(), "page", Some(PROJECTS_FOLDER), None);
    let doc_id = doc.id.to_string();

    // Revoking `group:member` does not block `group:engineering` on the same document.
    let multi_group = AccessControl::new(
        &groups(&[MEMBER_GROUP, "engineering"]),
        vec![
            group_relation(MEMBER_GROUP, "viewer", "folder", ROOT_FOLDER),
            group_relation("engineering", "editor", "folder", ROOT_FOLDER),
            group_relation(MEMBER_GROUP, "none", "document", &doc_id),
        ],
        vec![doc.clone()],
    );
    assert_eq!(multi_group.document_access(&doc), AccessLevel::Write);

    // Revoking `group:member` with a direct user grant still lets the user read.
    let direct_user_rescue = AccessControl::new(
        &groups(&[MEMBER_GROUP]),
        vec![
            group_relation(MEMBER_GROUP, "editor", "folder", ROOT_FOLDER),
            group_relation(MEMBER_GROUP, "none", "document", &doc_id),
            relation("viewer", "document", &doc_id),
        ],
        vec![doc.clone()],
    );
    assert_eq!(direct_user_rescue.document_access(&doc), AccessLevel::Read);

    // Explicit user `none` blocks both inherited and same-object group grants.
    let user_blocked = AccessControl::new(
        &groups(&[MEMBER_GROUP, "engineering"]),
        vec![
            group_relation("engineering", "editor", "folder", ROOT_FOLDER),
            group_relation("engineering", "editor", "document", &doc_id),
            relation("none", "document", &doc_id),
        ],
        vec![doc.clone()],
    );
    assert_eq!(user_blocked.document_access(&doc), AccessLevel::None);

    // Explicit user `none` on a subfolder blocks inherited group grants down the tree,
    // while a deeper direct user grant re-enables access on a specific page.
    let subfolder_blocked = AccessControl::new(
        &groups(&["engineering"]),
        vec![
            group_relation("engineering", "editor", "folder", ROOT_FOLDER),
            relation("none", "folder", PROJECTS_FOLDER),
        ],
        vec![doc.clone()],
    );
    assert_eq!(
        subfolder_blocked.folder_access(PROJECTS_FOLDER),
        AccessLevel::None
    );
    assert_eq!(subfolder_blocked.document_access(&doc), AccessLevel::None);

    let regranted_page = AccessControl::new(
        &groups(&["engineering"]),
        vec![
            group_relation("engineering", "editor", "folder", ROOT_FOLDER),
            relation("none", "folder", PROJECTS_FOLDER),
            relation("viewer", "document", &doc_id),
        ],
        vec![doc.clone()],
    );
    assert_eq!(regranted_page.document_access(&doc), AccessLevel::Read);

    // Setup admin holding both `(user, WORKSPACE_FOLDER, viewer)` and
    // `(group:admin, system:workspace, admin)` keeps full Write across the tree.
    let mut setup_admin_rels = admin_relations();
    setup_admin_rels.push(relation("viewer", "folder", ROOT_FOLDER));
    let setup_admin =
        AccessControl::new(&groups(&[ADMIN_GROUP]), setup_admin_rels, vec![doc.clone()]);
    assert_eq!(setup_admin.folder_access(ROOT_FOLDER), AccessLevel::Write);
    assert_eq!(
        setup_admin.folder_access(PROJECTS_FOLDER),
        AccessLevel::Write
    );
    assert_eq!(setup_admin.document_access(&doc), AccessLevel::Write);

    // Revoking or downgrading `group:admin` on a subfolder or document overrides
    // `system:workspace#admin` inheritance without stripping `is_admin()`.
    let mut admin_revoked = admin_relations();
    admin_revoked.push(group_relation(
        ADMIN_GROUP,
        "none",
        "folder",
        PROJECTS_FOLDER,
    ));
    let revoked_admin =
        AccessControl::new(&groups(&[ADMIN_GROUP]), admin_revoked, vec![doc.clone()]);
    assert!(revoked_admin.is_admin());
    assert_eq!(
        revoked_admin.folder_access(PROJECTS_FOLDER),
        AccessLevel::None
    );
    assert_eq!(revoked_admin.document_access(&doc), AccessLevel::None);

    let mut admin_downgraded = admin_relations();
    admin_downgraded.push(group_relation(
        ADMIN_GROUP,
        "viewer",
        "folder",
        PROJECTS_FOLDER,
    ));
    let downgraded_admin =
        AccessControl::new(&groups(&[ADMIN_GROUP]), admin_downgraded, vec![doc.clone()]);
    assert_eq!(
        downgraded_admin.folder_access(PROJECTS_FOLDER),
        AccessLevel::Read
    );
    assert_eq!(downgraded_admin.document_access(&doc), AccessLevel::Read);

    // Revoking public `*` on a page inside a public folder blocks public visitors
    // while keeping authenticated folder viewers unaffected.
    let public_page = document(DocumentId::new(), "page", Some(PUBLIC_FOLDER), None);
    let public_page_id = public_page.id.to_string();
    let public_revoked = AccessControl::public(
        vec![
            public_relation("viewer", "folder", PUBLIC_FOLDER),
            public_relation("none", "document", &public_page_id),
        ],
        vec![public_page.clone()],
    );
    assert_eq!(
        public_revoked.document_access(&public_page),
        AccessLevel::None
    );
    let member_still_reads = member(
        vec![
            relation("viewer", "folder", ROOT_FOLDER),
            public_relation("none", "document", &public_page_id),
        ],
        vec![public_page.clone()],
    );
    assert_eq!(
        member_still_reads.document_access(&public_page),
        AccessLevel::Read
    );
}

// FR-GRAPHQL-028, FR-ACCESS-019: shared inherited-access resolver and
// zero-leakage folder-break filtering.
#[test]
fn resolve_inherited_relations_and_folder_break_filtering_match_model() {
    let alice = SubjectId::user(UserId::new());
    let bob = SubjectId::user(UserId::new());
    let chain = vec![
        PROJECTS_ARCHIVE_FOLDER.to_string(),
        PROJECTS_FOLDER.to_string(),
        ROOT_FOLDER.to_string(),
    ];
    let system_rels = admin_relations();

    // Nearer subfolder overrides win (`viewer` downgrades `editor`, `none` removes).
    let folder_rels = vec![
        AccessRelation {
            subject_id: alice.clone(),
            object_type: "folder".to_string(),
            object_id: ObjectId::folder(ROOT_FOLDER),
            relation: "editor".to_string(),
        },
        AccessRelation {
            subject_id: bob.clone(),
            object_type: "folder".to_string(),
            object_id: ObjectId::folder(ROOT_FOLDER),
            relation: "viewer".to_string(),
        },
        AccessRelation {
            subject_id: alice.clone(),
            object_type: "folder".to_string(),
            object_id: ObjectId::folder(PROJECTS_FOLDER),
            relation: "viewer".to_string(),
        },
        AccessRelation {
            subject_id: bob.clone(),
            object_type: "folder".to_string(),
            object_id: ObjectId::folder(PROJECTS_FOLDER),
            relation: "none".to_string(),
        },
        public_relation("editor", "folder", PROJECTS_ARCHIVE_FOLDER),
    ];
    let resolved = resolve_inherited_relations(&chain, &folder_rels, &system_rels);
    assert_eq!(resolved.len(), 3);
    assert!(resolved.iter().any(|entry| {
        entry.subject_id == alice
            && entry.object_id.as_str() == PROJECTS_FOLDER
            && entry.relation == "viewer"
    }));
    assert!(!resolved.iter().any(|entry| entry.subject_id == bob));
    assert!(resolved.iter().any(|entry| {
        entry.subject_id == SubjectId::group(ADMIN_GROUP)
            && entry.object_id.as_str() == ROOT_FOLDER
            && entry.relation == "editor"
    }));
    // Public editor is capped to viewer.
    assert!(resolved.iter().any(|entry| {
        entry.subject_id == SubjectId::public()
            && entry.object_id.as_str() == PROJECTS_ARCHIVE_FOLDER
            && entry.relation == "viewer"
    }));

    // An ancestor subfolder with `inherit = none` stops walking outer folders and admin.
    let mut with_break = folder_rels;
    with_break.push(inherit_break("folder", PROJECTS_FOLDER));
    let isolated = resolve_inherited_relations(&chain, &with_break, &system_rels);
    assert_eq!(isolated.len(), 2);
    assert!(
        !isolated
            .iter()
            .any(|entry| entry.subject_id == SubjectId::group(ADMIN_GROUP))
    );

    // `principal_relevant_folder_breaks` only exposes breaks strictly under
    // folders the principal holds grants on (no unrelated private folders for guests).
    let all_breaks = vec![
        inherit_break("folder", PROJECTS_ARCHIVE_FOLDER),
        inherit_break("folder", NOTES_FOLDER),
        inherit_break("folder", ROOT_FOLDER),
    ];
    let guest_breaks = principal_relevant_folder_breaks(
        &Principal::Public,
        &[public_relation("viewer", "folder", PROJECTS_FOLDER)],
        &all_breaks,
    );
    assert_eq!(guest_breaks.len(), 1);
    assert_eq!(guest_breaks[0].object_id.as_str(), PROJECTS_ARCHIVE_FOLDER);

    let admin_breaks = principal_relevant_folder_breaks(
        &Principal::authenticated([ADMIN_GROUP]),
        &system_rels,
        &all_breaks,
    );
    assert_eq!(admin_breaks.len(), 2);
    assert!(
        !admin_breaks
            .iter()
            .any(|entry| entry.object_id.as_str() == ROOT_FOLDER)
    );

    // FR-ACCESS-019: nested private subfolder breaks behind an outer private
    // folder are omitted unless the principal holds a grant inside the outer
    // private folder.
    let nested_breaks = vec![
        inherit_break("folder", PROJECTS_FOLDER),
        inherit_break("folder", PROJECTS_ARCHIVE_FOLDER),
    ];
    let root_only_breaks = principal_relevant_folder_breaks(
        &Principal::authenticated([ADMIN_GROUP]),
        &system_rels,
        &nested_breaks,
    );
    assert_eq!(root_only_breaks.len(), 1);
    assert_eq!(root_only_breaks[0].object_id.as_str(), PROJECTS_FOLDER);

    let inner_granted_breaks = principal_relevant_folder_breaks(
        &Principal::authenticated([MEMBER_GROUP]),
        &[
            relation("viewer", "folder", ROOT_FOLDER),
            relation("viewer", "folder", PROJECTS_FOLDER),
        ],
        &nested_breaks,
    );
    assert_eq!(inner_granted_breaks.len(), 2);

    // Direct user `system:workspace#admin` (non-`group:admin`) promotes on
    // `WORKSPACE_FOLDER` alongside a `viewer` row, respects `none` and
    // subfolder `inherit = none`, and resolves in `resolve_inherited_relations`.
    let direct_admin_id = SubjectId::user(UserId::new());
    let direct_sys = vec![AccessRelation {
        subject_id: direct_admin_id.clone(),
        object_type: "system".to_string(),
        object_id: ObjectId::parse(WORKSPACE_SYSTEM),
        relation: "admin".to_string(),
    }];
    let direct_folder_rels = vec![AccessRelation {
        subject_id: direct_admin_id.clone(),
        object_type: "folder".to_string(),
        object_id: ObjectId::folder(ROOT_FOLDER),
        relation: "viewer".to_string(),
    }];
    let direct_inherited = resolve_inherited_relations(
        &AccessControl::folder_chain(PROJECTS_FOLDER),
        &direct_folder_rels,
        &direct_sys,
    );
    assert_eq!(direct_inherited.len(), 1);
    assert_eq!(direct_inherited[0].subject_id, direct_admin_id);
    assert_eq!(direct_inherited[0].relation, "editor");

    let mut direct_admin_rels = direct_sys;
    direct_admin_rels.extend(direct_folder_rels);
    let doc = document(DocumentId::new(), "page", Some(PROJECTS_FOLDER), None);
    let direct_control = AccessControl::new(
        &groups(&[MEMBER_GROUP]),
        direct_admin_rels.clone(),
        vec![doc.clone()],
    );
    assert!(direct_control.is_admin());
    assert_eq!(
        direct_control.folder_access(ROOT_FOLDER),
        AccessLevel::Write
    );
    assert_eq!(direct_control.document_access(&doc), AccessLevel::Write);

    let mut direct_isolated = direct_admin_rels.clone();
    direct_isolated.push(inherit_break("folder", PROJECTS_FOLDER));
    let isolated_direct =
        AccessControl::new(&groups(&[MEMBER_GROUP]), direct_isolated, vec![doc.clone()]);
    assert_eq!(
        isolated_direct.folder_access(PROJECTS_FOLDER),
        AccessLevel::None
    );
    assert_eq!(isolated_direct.document_access(&doc), AccessLevel::None);

    let mut direct_blocked = direct_admin_rels;
    direct_blocked.push(AccessRelation {
        subject_id: direct_admin_id,
        object_type: "document".to_string(),
        object_id: ObjectId::document(doc.id),
        relation: "none".to_string(),
    });
    let blocked_direct =
        AccessControl::new(&groups(&[MEMBER_GROUP]), direct_blocked, vec![doc.clone()]);
    assert_eq!(blocked_direct.document_access(&doc), AccessLevel::None);

    // Uppercase folder UUID segments canonicalize to lowercase.
    assert_eq!(
        planrs_auth::valid_folder_key(&ROOT_FOLDER.to_uppercase()).as_deref(),
        Some(ROOT_FOLDER)
    );
}
