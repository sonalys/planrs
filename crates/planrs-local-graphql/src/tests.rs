use serde_json::json;

use super::*;

fn document(id: &str, content_type: &str, folder: &str, deleted: bool) -> DocumentInput {
    DocumentInput {
        id: id.to_string(),
        created_at: "2026-11-26T00:00:00Z".to_string(),
        updated_at: "2026-11-26T00:00:00Z".to_string(),
        deleted_at: deleted.then(|| "2026-11-26T01:00:00Z".to_string()),
        deleted_by: deleted.then(|| "admin".to_string()),
        properties: json!({
            "title": format!("Title {id}"),
            "content_type": content_type,
            "folder": folder
        })
        .to_string(),
    }
}

#[test]
fn graphql_round_trips_documents_relations_and_pagination() {
    let local = LocalGraphql::new();
    let execute = |query: &str, variables: &str, operation: Option<&str>| {
        local.execute(query, variables, operation)
    };
    let reset = execute("mutation { reset }", "", None);
    assert!(reset.contains("\"reset\":true"), "{reset}");

    let documents = vec![
        document(
            "doc-a",
            "page",
            "0190a000-0000-7000-8000-000000000001",
            false,
        ),
        document(
            "doc-b",
            "page",
            "0190a000-0000-7000-8000-000000000001/0190a000-0000-7000-8000-000000000002",
            false,
        ),
        document(
            "doc-c",
            "table",
            "0190a000-0000-7000-8000-000000000001",
            false,
        ),
        document(
            "doc-d",
            "page",
            "0190a000-0000-7000-8000-000000000001",
            true,
        ),
    ];
    let upsert = execute(
        "mutation($documents: [DocumentInput!]!) { replaceDocuments(documents: $documents) }",
        &json!({ "documents": documents }).to_string(),
        None,
    );
    assert!(upsert.contains("\"replaceDocuments\":true"), "{upsert}");

    let pages = execute(
        "{ documents(filterJson: \"{\\\"content_type\\\":\\\"page\\\"}\", limit: 10) { items { id title contentType } nextCursor } }",
        "",
        None,
    );
    assert!(pages.contains("doc-a"), "{pages}");
    assert!(pages.contains("doc-b"), "{pages}");
    assert!(!pages.contains("doc-c"), "{pages}");
    assert!(!pages.contains("doc-d"), "{pages}");

    let first = execute(
        "{ documents(filterJson: \"{\\\"content_type\\\":\\\"page\\\"}\", limit: 1) { items { id } nextCursor } }",
        "",
        None,
    );
    assert!(first.contains("\"id\":\"doc-b\""), "{first}");
    assert!(first.contains("\"nextCursor\":\"doc-b\""), "{first}");
    let second = execute(
        "{ documents(filterJson: \"{\\\"content_type\\\":\\\"page\\\"}\", before: \"doc-b\", limit: 1) { items { id } } }",
        "",
        None,
    );
    assert!(second.contains("\"id\":\"doc-a\""), "{second}");

    let trashed = execute("{ documents(trashed: true) { items { id } } }", "", None);
    assert!(trashed.contains("doc-d"), "{trashed}");

    let single = execute("{ document(id: \"doc-a\") { id title folder } }", "", None);
    assert!(
        single.contains("\"folder\":\"0190a000-0000-7000-8000-000000000001\""),
        "{single}"
    );

    let set = execute(
        "mutation { setRelation(subjectId: \"user-1\", objectType: \"document\", objectId: \"doc-a\", relation: \"viewer\") }",
        "",
        None,
    );
    assert!(set.contains("\"setRelation\":true"), "{set}");
    let relations = execute(
        "{ relations(subjectId: \"user-1\", objectId: \"doc-a\") { subjectId objectType objectId relation } }",
        "",
        None,
    );
    assert!(relations.contains("\"relation\":\"viewer\""), "{relations}");

    let folder_a = "0190a000-0000-7000-8000-000000000001";
    let folder_b = "0190a000-0000-7000-8000-000000000001/0190a000-0000-7000-8000-000000000002";
    let upsert_folders = execute(
        "mutation($relations: [RelationInput!]!) { upsertRelations(relations: $relations) }",
        &json!({
            "relations": [
                {
                    "subjectId": "user-1",
                    "objectType": "folder",
                    "objectId": folder_a,
                    "relation": "viewer"
                },
                {
                    "subjectId": "user-2",
                    "objectType": "folder",
                    "objectId": folder_b,
                    "relation": "editor"
                },
                {
                    "subjectId": "user-3",
                    "objectType": "document",
                    "objectId": "doc-a",
                    "relation": "viewer"
                }
            ]
        })
        .to_string(),
        None,
    );
    assert!(
        upsert_folders.contains("\"upsertRelations\":true"),
        "{upsert_folders}"
    );
    let folder_relations = execute(
        "query($keys: [String!]!) { folderRelations(keys: $keys) { subjectId objectType objectId relation } }",
        &json!({ "keys": [folder_a, folder_b] }).to_string(),
        None,
    );
    assert!(
        folder_relations.contains("\"user-1\""),
        "{folder_relations}"
    );
    assert!(
        folder_relations.contains("\"user-2\""),
        "{folder_relations}"
    );
    assert!(
        !folder_relations.contains("\"user-3\""),
        "{folder_relations}"
    );

    let owner = execute(
        "mutation { setRelation(subjectId: \"user-1\", objectType: \"document\", objectId: \"doc-a\", relation: \"owner\") }",
        "",
        None,
    );
    assert!(owner.contains("\"setRelation\":true"), "{owner}");
    let transfer = execute(
        "mutation { setRelation(subjectId: \"user-2\", objectType: \"document\", objectId: \"doc-a\", relation: \"owner\") }",
        "",
        None,
    );
    assert!(transfer.contains("\"setRelation\":true"), "{transfer}");
    let owners = execute(
        "{ relations(objectId: \"doc-a\") { subjectId relation } }",
        "",
        None,
    );
    assert!(!owners.contains("\"user-1\""), "{owners}");
    assert_eq!(
        owners.matches("\"relation\":\"owner\"").count(),
        1,
        "{owners}"
    );
    let remove_owner = execute(
        "mutation { setRelation(subjectId: \"user-2\", objectType: \"document\", objectId: \"doc-a\", relation: \"\") }",
        "",
        None,
    );
    assert!(
        remove_owner.contains("Transfer ownership"),
        "{remove_owner}"
    );

    let snapshot = local.snapshot().unwrap();
    assert_ne!(snapshot, [] as [u8; 0]);
    let restored = LocalGraphql::restore(&snapshot).unwrap();
    let pages = restored.execute(
        "{ documents(filterJson: \"{\\\"content_type\\\":\\\"page\\\"}\") { items { id } } }",
        "",
        None,
    );
    assert!(pages.contains("doc-a"), "{pages}");
}

// FR-GRAPHQL-006
#[test]
fn public_link_grants_are_read_only() {
    let local = LocalGraphql::new();
    let execute = |query: &str, variables: &str, operation: Option<&str>| {
        local.execute(query, variables, operation)
    };
    let reset = execute("mutation { reset }", "", None);
    assert!(reset.contains("\"reset\":true"), "{reset}");

    let editor = execute(
        "mutation { setRelation(subjectId: \"*\", objectType: \"document\", objectId: \"doc-a\", relation: \"editor\") }",
        "",
        None,
    );
    assert!(
        editor.contains("Public link access is read-only"),
        "{editor}"
    );

    let viewer = execute(
        "mutation { setRelation(subjectId: \"*\", objectType: \"document\", objectId: \"doc-a\", relation: \"viewer\") }",
        "",
        None,
    );
    assert!(viewer.contains("\"setRelation\":true"), "{viewer}");

    // Snapshot imports keep working when the server still has a legacy
    // public editor grant; it is stored as a read-only viewer grant.
    let replace = execute(
        "mutation { replaceRelations(relations: [{subjectId: \"*\", objectType: \"document\", objectId: \"doc-a\", relation: \"editor\"}]) }",
        "",
        None,
    );
    assert!(replace.contains("\"replaceRelations\":true"), "{replace}");
    let stored = execute(
        "{ relations(objectId: \"doc-a\") { subjectId relation } }",
        "",
        None,
    );
    assert!(!stored.contains("\"relation\":\"editor\""), "{stored}");
    assert!(stored.contains("\"relation\":\"viewer\""), "{stored}");
}

// FR-ACCESS-003, FR-GRAPHQL-004
#[test]
fn owner_cannot_be_demoted_to_viewer_or_editor() {
    let local = LocalGraphql::new();
    let execute = |query: &str, variables: &str| local.execute(query, variables, None);

    let set_owner = execute(
        "mutation { setRelation(subjectId: \"user-1\", objectType: \"document\", objectId: \"doc-a\", relation: \"owner\") }",
        "",
    );
    assert!(set_owner.contains("\"setRelation\":true"), "{set_owner}");

    for demotion in ["viewer", "editor", ""] {
        let query = format!(
            "mutation {{ setRelation(subjectId: \"user-1\", objectType: \"document\", objectId: \"doc-a\", relation: \"{demotion}\") }}"
        );
        let response = execute(&query, "");
        assert!(
            response.contains("Transfer ownership"),
            "expected demotion to '{demotion}' to be rejected: {response}"
        );
    }

    // Re-setting the existing owner stays idempotent, and ownership transfer works.
    let same_owner = execute(
        "mutation { setRelation(subjectId: \"user-1\", objectType: \"document\", objectId: \"doc-a\", relation: \"owner\") }",
        "",
    );
    assert!(same_owner.contains("\"setRelation\":true"), "{same_owner}");

    let stored = execute(
        "{ relations(objectId: \"doc-a\") { subjectId relation } }",
        "",
    );
    assert!(stored.contains("\"subjectId\":\"user-1\""), "{stored}");
    assert!(stored.contains("\"relation\":\"owner\""), "{stored}");
}

// FR-GRAPHQL-005
#[test]
fn folder_relations_and_mutations_validate_uuid_folder_keys() {
    let local = LocalGraphql::new();
    let execute = |query: &str, variables: &str| local.execute(query, variables, None);
    let root = "0190a000-0000-7000-8000-000000000001";

    let invalid_query = execute(
        "query($keys: [String!]!) { folderRelations(keys: $keys) { subjectId objectId relation } }",
        &json!({ "keys": ["folder-a"] }).to_string(),
    );
    assert!(
        invalid_query.contains("Invalid folder key"),
        "{invalid_query}"
    );

    let mixed_query = execute(
        "query($keys: [String!]!) { folderRelations(keys: $keys) { subjectId objectId relation } }",
        &json!({ "keys": [root, "not-a-uuid"] }).to_string(),
    );
    assert!(mixed_query.contains("Invalid folder key"), "{mixed_query}");

    let too_deep = vec![root; 26].join("/");
    let deep_query = execute(
        "query($keys: [String!]!) { folderRelations(keys: $keys) { subjectId objectId relation } }",
        &json!({ "keys": [too_deep] }).to_string(),
    );
    assert!(deep_query.contains("Invalid folder key"), "{deep_query}");

    let invalid_mutation = execute(
        "mutation { setRelation(subjectId: \"user-1\", objectType: \"folder\", objectId: \"legacy-folder\", relation: \"viewer\") }",
        "",
    );
    assert!(
        invalid_mutation.contains("Invalid folder key"),
        "{invalid_mutation}"
    );

    // Trimmed leading/trailing slashes normalize cleanly on valid UUID keys.
    let padded_mutation = execute(
        &format!(
            "mutation {{ setRelation(subjectId: \"user-1\", objectType: \"folder\", objectId: \"/{root}/\", relation: \"editor\") }}"
        ),
        "",
    );
    assert!(
        padded_mutation.contains("\"setRelation\":true"),
        "{padded_mutation}"
    );
    let stored = execute(
        "query($keys: [String!]!) { folderRelations(keys: $keys) { subjectId objectId relation } }",
        &json!({ "keys": [root] }).to_string(),
    );
    assert!(stored.contains("\"user-1\""), "{stored}");
    assert!(
        stored.contains(&format!("\"objectId\":\"{root}\"")),
        "{stored}"
    );
}

// FR-ACCESS-016
#[test]
fn replace_relations_preserves_system_workspace_grants_while_set_relation_rejects_them() {
    let local = LocalGraphql::new();
    let execute = |query: &str, variables: &str| local.execute(query, variables, None);

    let direct_mutation = execute(
        "mutation { setRelation(subjectId: \"group:admin\", objectType: \"system\", objectId: \"workspace\", relation: \"admin\") }",
        "",
    );
    assert!(
        direct_mutation.contains("Invalid object type"),
        "{direct_mutation}"
    );

    let replace = execute(
        "mutation { replaceRelations(relations: [\
            {subjectId: \"group:admin\", objectType: \"system\", objectId: \"workspace\", relation: \"admin\"},\
            {subjectId: \"user-1\", objectType: \"document\", objectId: \"doc-a\", relation: \"owner\"}\
        ]) }",
        "",
    );
    assert!(replace.contains("\"replaceRelations\":true"), "{replace}");

    let all = execute(
        "{ relations { subjectId objectType objectId relation } }",
        "",
    );
    assert!(all.contains("\"objectType\":\"system\""), "{all}");
    assert!(all.contains("\"objectId\":\"workspace\""), "{all}");
    assert!(all.contains("\"relation\":\"admin\""), "{all}");
    assert!(all.contains("\"subjectId\":\"group:admin\""), "{all}");

    let root = "0190a000-0000-7000-8000-000000000001";
    let folders = execute(
        "query($keys: [String!]!) { folderRelations(keys: $keys) { objectType objectId } }",
        &json!({ "keys": [root] }).to_string(),
    );
    assert!(!folders.contains("\"system\""), "{folders}");
}

// FR-ACCESS-003, FR-ACCESS-016: bulk snapshot replacement supersedes earlier
// owner duplicates (e.g. merged offline caches after an owner transfer) and
// validates every row before wiping existing grants on failure.
#[test]
fn replace_relations_handles_post_transfer_duplicates_and_validates_atomically() {
    let local = LocalGraphql::new();
    let execute = |query: &str, variables: &str| local.execute(query, variables, None);

    // Seed an initial valid snapshot including system:workspace#admin.
    let initial = execute(
        "mutation { replaceRelations(relations: [\
            {subjectId: \"group:admin\", objectType: \"system\", objectId: \"workspace\", relation: \"admin\"},\
            {subjectId: \"user-a\", objectType: \"document\", objectId: \"doc-1\", relation: \"owner\"}\
        ]) }",
        "",
    );
    assert!(initial.contains("\"replaceRelations\":true"), "{initial}");

    // A failing replaceRelations must NOT wipe the previously stored rows.
    let invalid = execute(
        "mutation { replaceRelations(relations: [\
            {subjectId: \"user-b\", objectType: \"document\", objectId: \"doc-1\", relation: \"viewer\"},\
            {subjectId: \"user-c\", objectType: \"bogus\", objectId: \"doc-1\", relation: \"viewer\"}\
        ]) }",
        "",
    );
    assert!(invalid.contains("Invalid object type"), "{invalid}");
    let after_failed = execute(
        "{ relations { subjectId objectType objectId relation } }",
        "",
    );
    assert!(
        after_failed.contains("\"objectType\":\"system\""),
        "{after_failed}"
    );
    assert!(
        after_failed.contains("\"subjectId\":\"user-a\""),
        "{after_failed}"
    );
    assert!(
        !after_failed.contains("\"subjectId\":\"user-b\""),
        "{after_failed}"
    );

    // Merged snapshot after an ownership transfer (`[user-a:owner, user-a:editor, user-b:owner]`)
    // succeeds with user-a as editor and user-b as the sole owner.
    let transferred = execute(
        "mutation { replaceRelations(relations: [\
            {subjectId: \"group:admin\", objectType: \"system\", objectId: \"workspace\", relation: \"admin\"},\
            {subjectId: \"user-a\", objectType: \"document\", objectId: \"doc-1\", relation: \"owner\"},\
            {subjectId: \"user-a\", objectType: \"document\", objectId: \"doc-1\", relation: \"editor\"},\
            {subjectId: \"user-b\", objectType: \"document\", objectId: \"doc-1\", relation: \"owner\"}\
        ]) }",
        "",
    );
    assert!(
        transferred.contains("\"replaceRelations\":true"),
        "{transferred}"
    );
    let stored: serde_json::Value = serde_json::from_str(&execute(
        "{ relations(objectId: \"doc-1\") { subjectId relation } }",
        "",
    ))
    .unwrap();
    assert_eq!(
        stored["data"]["relations"],
        json!([
            { "subjectId": "user-a", "relation": "editor" },
            { "subjectId": "user-b", "relation": "owner" }
        ]),
        "{stored}"
    );
}

// FR-GRAPHQL-006, FR-GRAPHQL-007, FR-GRAPHQL-028, FR-REL-043
#[test]
fn local_graphql_supports_none_inherit_and_inherited_relations() {
    let local = LocalGraphql::new();
    let execute = |query: &str, variables: &str| local.execute(query, variables, None);
    let root = "0190a000-0000-7000-8000-000000000001";
    let projects = format!("{root}/0190a000-0000-7000-8000-000000000002");
    let sub = format!("{projects}/0190a000-0000-7000-8000-000000000003");
    let alice = "0190a000-0000-7000-8000-000000000101";
    let bob = "0190a000-0000-7000-8000-000000000102";
    let page = "0190a000-0000-7000-8000-000000000201";

    // Reject invalid `inherit` relations and root-folder `inherit = none`.
    let bad_inherit_rel = execute(
        &format!(
            "mutation {{ setRelation(subjectId: \"inherit\", objectType: \"document\", objectId: \"{page}\", relation: \"viewer\") }}"
        ),
        "",
    );
    assert!(
        bad_inherit_rel.contains("Inheritance override only accepts 'none'"),
        "{bad_inherit_rel}"
    );
    let root_inherit = execute(
        &format!(
            "mutation {{ setRelation(subjectId: \"inherit\", objectType: \"folder\", objectId: \"{root}\", relation: \"none\") }}"
        ),
        "",
    );
    assert!(
        root_inherit.contains("workspace root folder"),
        "{root_inherit}"
    );

    // Owner cannot be set to `none`.
    assert!(
        execute(
            &format!(
                "mutation {{ setRelation(subjectId: \"{alice}\", objectType: \"document\", objectId: \"{page}\", relation: \"owner\") }}"
            ),
            "",
        )
        .contains("\"setRelation\":true")
    );
    let demote_owner = execute(
        &format!(
            "mutation {{ setRelation(subjectId: \"{alice}\", objectType: \"document\", objectId: \"{page}\", relation: \"none\") }}"
        ),
        "",
    );
    assert!(
        demote_owner.contains("Transfer ownership"),
        "{demote_owner}"
    );

    // Public `*` accepts `none` as well as `viewer`, never `editor`.
    assert!(
        execute(
            &format!(
                "mutation {{ setRelation(subjectId: \"*\", objectType: \"document\", objectId: \"{page}\", relation: \"none\") }}"
            ),
            "",
        )
        .contains("\"setRelation\":true")
    );
    assert!(
        execute(
            &format!(
                "mutation {{ setRelation(subjectId: \"*\", objectType: \"document\", objectId: \"{page}\", relation: \"editor\") }}"
            ),
            "",
        )
        .contains("Public link access is read-only")
    );

    // Upsert a page in `sub` and relations along `root -> projects -> sub`.
    let upsert_doc = execute(
        "mutation($doc: DocumentInput!) { upsertDocument(document: $doc) }",
        &json!({
            "doc": {
                "id": page,
                "createdAt": "2026-12-12T00:00:00Z",
                "updatedAt": "2026-12-12T00:00:00Z",
                "properties": json!({ "content_type": "page", "folder": sub }).to_string(),
            }
        })
        .to_string(),
    );
    assert!(
        upsert_doc.contains("\"upsertDocument\":true"),
        "{upsert_doc}"
    );

    let replace = execute(
        "mutation($relations: [RelationInput!]!) { replaceRelations(relations: $relations) }",
        &json!({
            "relations": [
                { "subjectId": "group:admin", "objectType": "system", "objectId": "workspace", "relation": "admin" },
                { "subjectId": alice, "objectType": "folder", "objectId": root, "relation": "editor" },
                { "subjectId": bob, "objectType": "folder", "objectId": root, "relation": "viewer" },
                { "subjectId": alice, "objectType": "folder", "objectId": projects, "relation": "viewer" },
                { "subjectId": bob, "objectType": "folder", "objectId": projects, "relation": "none" },
                { "subjectId": "*", "objectType": "folder", "objectId": sub, "relation": "viewer" },
            ]
        })
        .to_string(),
    );
    assert!(replace.contains("\"replaceRelations\":true"), "{replace}");

    let inherited: serde_json::Value = serde_json::from_str(&execute(
        &format!(
            "{{ inheritedRelations(objectType: \"document\", objectId: \"{page}\") {{ subjectId objectType objectId relation }} }}"
        ),
        "",
    ))
    .unwrap();
    let rows = inherited["data"]["inheritedRelations"].as_array().unwrap();
    assert_eq!(rows.len(), 3, "{inherited}");
    assert!(rows.iter().any(|row| {
        row["subjectId"] == "group:admin" && row["objectId"] == root && row["relation"] == "editor"
    }));
    assert!(rows.iter().any(|row| {
        row["subjectId"] == alice && row["objectId"] == projects && row["relation"] == "viewer"
    }));
    assert!(rows.iter().any(|row| {
        row["subjectId"] == "*" && row["objectId"] == sub && row["relation"] == "viewer"
    }));
    assert!(!rows.iter().any(|row| row["subjectId"] == bob));

    // Breaking inheritance on `projects` stops `group:admin` from reaching `sub` and `page`.
    assert!(
        execute(
            &format!(
                "mutation {{ setRelation(subjectId: \"inherit\", objectType: \"folder\", objectId: \"{projects}\", relation: \"none\") }}"
            ),
            "",
        )
        .contains("\"setRelation\":true")
    );
    let after_break: serde_json::Value = serde_json::from_str(&execute(
        &format!(
            "{{ inheritedRelations(objectType: \"folder\", objectId: \"{sub}\") {{ subjectId objectId relation }} }}"
        ),
        "",
    ))
    .unwrap();
    let sub_rows = after_break["data"]["inheritedRelations"]
        .as_array()
        .unwrap();
    assert_eq!(
        sub_rows,
        &vec![json!({
            "subjectId": alice,
            "objectId": projects,
            "relation": "viewer"
        })],
        "{after_break}"
    );
}

// FR-BLOB-050, FR-BLOB-051, FR-BLOB-052, FR-IMAGE-068, FR-IMAGE-069, DR-0110
#[test]
fn uploaded_blobs_query_reconcile_and_snapshot_match_server_contract() {
    let local = LocalGraphql::new();
    let execute = |query: &str, variables: serde_json::Value| -> serde_json::Value {
        serde_json::from_str(&local.execute(query, &variables.to_string(), None)).unwrap()
    };

    let b1 = "0190a000-0000-7000-8000-00000000b101";
    let b2 = "0190a000-0000-7000-8000-00000000b102";
    let b3 = "0190a000-0000-7000-8000-00000000b103";
    let bob_blob = "0190a000-0000-7000-8000-00000000b104";

    let upsert = execute(
        "mutation($blobs: [UploadedBlobInput!]!) { upsertUploadedBlobs(blobs: $blobs) }",
        json!({
            "blobs": [
                {
                    "id": b1,
                    "ownerId": "u-ada",
                    "name": "Architecture Diagram.png",
                    "mediaType": "image/png",
                    "size": 1024,
                    "sha256": "11",
                    "createdAt": "2026-06-01T10:00:00Z",
                    "width": 800,
                    "height": 600
                },
                {
                    "id": b2,
                    "ownerId": "u-ada",
                    "name": "Quarterly Report.pdf",
                    "mediaType": "application/pdf",
                    "size": 2048,
                    "sha256": "22",
                    "createdAt": "2026-06-02T10:00:00Z"
                },
                {
                    "id": b3,
                    "ownerId": "u-ada",
                    "name": "100%_final.webp",
                    "mediaType": "image/webp",
                    "size": 512,
                    "sha256": "33",
                    "createdAt": "2026-06-03T10:00:00Z"
                },
                {
                    "id": bob_blob,
                    "ownerId": "u-bob",
                    "name": "Bob Private.png",
                    "mediaType": "image/png",
                    "size": 999,
                    "sha256": "44",
                    "createdAt": "2026-06-04T10:00:00Z"
                }
            ]
        }),
    );
    assert_eq!(
        upsert["data"]["upsertUploadedBlobs"],
        json!(true),
        "{upsert}"
    );

    // Upserting server metadata without dimensions preserves previously saved width/height.
    let preserve = execute(
        "mutation($blobs: [UploadedBlobInput!]!) { upsertUploadedBlobs(blobs: $blobs) }",
        json!({
            "blobs": [{
                "id": b1,
                "ownerId": "u-ada",
                "name": "Architecture Diagram.png",
                "mediaType": "image/png",
                "size": 1024,
                "sha256": "11",
                "createdAt": "2026-06-01T10:00:00Z"
            }]
        }),
    );
    assert_eq!(preserve["data"]["upsertUploadedBlobs"], json!(true));

    let meta = execute(
        "query($id: String!) { uploadedBlobMeta(id: $id) { id ownerId width height } }",
        json!({ "id": b1 }),
    );
    assert_eq!(
        meta["data"]["uploadedBlobMeta"],
        json!({ "id": b1, "ownerId": "u-ada", "width": 800, "height": 600 })
    );

    // Query with ownerId + keyset pagination matches newest-first order.
    let list_query = "query($q: String, $kind: String, $before: String, $limit: Int, $ownerId: String) { \
        uploadedBlobs(q: $q, kind: $kind, before: $before, limit: $limit, ownerId: $ownerId) { \
            items { id name mediaType size sha256 createdAt } \
            nextCursor \
        } \
    }";
    let page1 = execute(list_query, json!({ "ownerId": "u-ada", "limit": 2 }));
    let items1 = page1["data"]["uploadedBlobs"]["items"].as_array().unwrap();
    assert_eq!(items1.len(), 2);
    assert_eq!(items1[0]["id"], json!(b3));
    assert_eq!(items1[1]["id"], json!(b2));
    let cursor = page1["data"]["uploadedBlobs"]["nextCursor"]
        .as_str()
        .unwrap()
        .to_string();

    let page2 = execute(
        list_query,
        json!({ "ownerId": "u-ada", "before": cursor, "limit": 2 }),
    );
    let items2 = page2["data"]["uploadedBlobs"]["items"].as_array().unwrap();
    assert_eq!(items2.len(), 1);
    assert_eq!(items2[0]["id"], json!(b1));
    assert_eq!(page2["data"]["uploadedBlobs"]["nextCursor"], json!(null));

    // Kind filter + multi-token case-insensitive substring search.
    let imgs = execute(
        list_query,
        json!({ "ownerId": "u-ada", "kind": "image", "q": "100%_final WEBP" }),
    );
    let img_items = imgs["data"]["uploadedBlobs"]["items"].as_array().unwrap();
    assert_eq!(img_items.len(), 1);
    assert_eq!(img_items[0]["id"], json!(b3));

    // Snapshot & restore preserves `uploaded_blobs` rows and cached dimensions.
    let bytes = local.snapshot().unwrap();
    let restored = LocalGraphql::restore(&bytes).unwrap();
    let restored_meta: serde_json::Value = serde_json::from_str(&restored.execute(
        "query($id: String!) { uploadedBlobMeta(id: $id) { id ownerId width height } }",
        &json!({ "id": b1 }).to_string(),
        None,
    ))
    .unwrap();
    assert_eq!(
        restored_meta["data"]["uploadedBlobMeta"],
        json!({ "id": b1, "ownerId": "u-ada", "width": 800, "height": 600 })
    );

    // Authoritative reconciliation prunes missing rows within head window while
    // leaving another owner's rows untouched.
    let reconcile = execute(
        "mutation($ownerId: String, $kind: String, $blobs: [UploadedBlobInput!]!, $hasMore: Boolean!) { \
            reconcileUploadedBlobs(ownerId: $ownerId, kind: $kind, blobs: $blobs, hasMore: $hasMore) \
        }",
        json!({
            "ownerId": "u-ada",
            "kind": "all",
            "hasMore": false,
            "blobs": [{
                "id": b3,
                "ownerId": "u-ada",
                "name": "100%_final.webp",
                "mediaType": "image/webp",
                "size": 512,
                "sha256": "33",
                "createdAt": "2026-06-03T10:00:00Z"
            }]
        }),
    );
    assert_eq!(reconcile["data"]["reconcileUploadedBlobs"], json!(true));

    let after = execute(list_query, json!({ "ownerId": "u-ada" }));
    assert_eq!(
        after["data"]["uploadedBlobs"]["items"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    let bob_after = execute(list_query, json!({ "ownerId": "u-bob" }));
    assert_eq!(
        bob_after["data"]["uploadedBlobs"]["items"]
            .as_array()
            .unwrap()
            .len(),
        1
    );

    // Missing/empty ownerId returns empty without leaking any owner's rows,
    // and rows without an ownerId never leak to a concrete owner.
    let ownerless_id = "0190a000-0000-7000-8000-000000000909";
    let upsert_ownerless = execute(
        "mutation($blobs: [UploadedBlobInput!]!) { upsertUploadedBlobs(blobs: $blobs) }",
        json!({
            "blobs": [{
                "id": ownerless_id,
                "ownerId": null,
                "name": "Ownerless.png",
                "mediaType": "image/png",
                "size": 10,
                "sha256": "99",
                "createdAt": "2026-06-05T10:00:00Z"
            }]
        }),
    );
    assert_eq!(upsert_ownerless["data"]["upsertUploadedBlobs"], json!(true));
    for empty_owner in [
        json!({}),
        json!({ "ownerId": null }),
        json!({ "ownerId": "" }),
    ] {
        let res = execute(list_query, empty_owner);
        assert_eq!(
            res["data"]["uploadedBlobs"]["items"]
                .as_array()
                .unwrap()
                .len(),
            0
        );
    }
    let ada_no_leak = execute(list_query, json!({ "ownerId": "u-ada" }));
    assert!(
        ada_no_leak["data"]["uploadedBlobs"]["items"]
            .as_array()
            .unwrap()
            .iter()
            .all(|item| item["id"] != json!(ownerless_id))
    );
    // Reconcile with null ownerId is a no-op and never deletes concrete owners' rows.
    let noop_reconcile = execute(
        "mutation($ownerId: String, $kind: String, $blobs: [UploadedBlobInput!]!, $hasMore: Boolean!) { \
            reconcileUploadedBlobs(ownerId: $ownerId, kind: $kind, blobs: $blobs, hasMore: $hasMore) \
        }",
        json!({ "ownerId": null, "kind": "all", "hasMore": false, "blobs": [] }),
    );
    assert_eq!(
        noop_reconcile["data"]["reconcileUploadedBlobs"],
        json!(true)
    );
    assert_eq!(
        execute(list_query, json!({ "ownerId": "u-bob" }))["data"]["uploadedBlobs"]["items"]
            .as_array()
            .unwrap()
            .len(),
        1
    );

    // Same-timestamp keyset tie-breaking (`id DESC`), duplicate batch upsert
    // dimension preservation, and `hasMore: true` + `kind: "image"` reconcile.
    let tie_a = "0190a000-0000-7000-8000-000000000910";
    let tie_b = "0190a000-0000-7000-8000-000000000911";
    let older_pdf = "0190a000-0000-7000-8000-000000000912";
    let older_img = "0190a000-0000-7000-8000-000000000913";
    let dup_batch = execute(
        "mutation($blobs: [UploadedBlobInput!]!) { upsertUploadedBlobs(blobs: $blobs) }",
        json!({
            "blobs": [
                {
                    "id": tie_a,
                    "ownerId": "u-ada",
                    "name": "Tie A.png",
                    "mediaType": "image/png",
                    "size": 100,
                    "sha256": "aa",
                    "createdAt": "2026-06-10T10:00:00Z",
                    "width": 320,
                    "height": 240
                },
                {
                    "id": tie_a,
                    "ownerId": "u-ada",
                    "name": "Tie A.png",
                    "mediaType": "image/png",
                    "size": 100,
                    "sha256": "aa",
                    "createdAt": "2026-06-10T10:00:00Z"
                },
                {
                    "id": tie_b,
                    "ownerId": "u-ada",
                    "name": "Tie B.png",
                    "mediaType": "image/png",
                    "size": 100,
                    "sha256": "bb",
                    "createdAt": "2026-06-10T10:00:00Z"
                },
                {
                    "id": older_pdf,
                    "ownerId": "u-ada",
                    "name": "Older.pdf",
                    "mediaType": "application/pdf",
                    "size": 100,
                    "sha256": "cc",
                    "createdAt": "2026-06-09T10:00:00Z"
                },
                {
                    "id": older_img,
                    "ownerId": "u-ada",
                    "name": "Older.png",
                    "mediaType": "image/png",
                    "size": 100,
                    "sha256": "dd",
                    "createdAt": "2026-06-01T00:00:00Z"
                }
            ]
        }),
    );
    assert_eq!(dup_batch["data"]["upsertUploadedBlobs"], json!(true));
    let tie_meta = execute(
        "query($id: String!) { uploadedBlobMeta(id: $id) { id ownerId width height } }",
        json!({ "id": tie_a }),
    );
    assert_eq!(
        tie_meta["data"]["uploadedBlobMeta"],
        json!({ "id": tie_a, "ownerId": "u-ada", "width": 320, "height": 240 })
    );

    let tie_page1 = execute(list_query, json!({ "ownerId": "u-ada", "limit": 1 }));
    assert_eq!(
        tie_page1["data"]["uploadedBlobs"]["items"][0]["id"],
        json!(tie_b)
    );
    let tie_cursor = tie_page1["data"]["uploadedBlobs"]["nextCursor"]
        .as_str()
        .unwrap()
        .to_string();
    let tie_page2 = execute(
        list_query,
        json!({ "ownerId": "u-ada", "before": tie_cursor, "limit": 1 }),
    );
    assert_eq!(
        tie_page2["data"]["uploadedBlobs"]["items"][0]["id"],
        json!(tie_a)
    );

    // `reconcileUploadedBlobs` with `kind: "image"` and `hasMore: true` prunes
    // `tie_b` inside the head window (`>= oldest`) while keeping `older_img`
    // below `oldest` and keeping non-image `older_pdf`.
    let head_reconcile = execute(
        "mutation($ownerId: String, $kind: String, $blobs: [UploadedBlobInput!]!, $hasMore: Boolean!) { \
            reconcileUploadedBlobs(ownerId: $ownerId, kind: $kind, blobs: $blobs, hasMore: $hasMore) \
        }",
        json!({
            "ownerId": "u-ada",
            "kind": "image",
            "hasMore": true,
            "blobs": [{
                "id": tie_a,
                "ownerId": "u-ada",
                "name": "Tie A.png",
                "mediaType": "image/png",
                "size": 100,
                "sha256": "aa",
                "createdAt": "2026-06-10T10:00:00Z"
            }]
        }),
    );
    assert_eq!(
        head_reconcile["data"]["reconcileUploadedBlobs"],
        json!(true)
    );
    let ids_after_head: Vec<String> =
        execute(list_query, json!({ "ownerId": "u-ada" }))["data"]["uploadedBlobs"]["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|item| item["id"].as_str().unwrap().to_string())
            .collect();
    assert!(ids_after_head.contains(&tie_a.to_string()));
    assert!(!ids_after_head.contains(&tie_b.to_string()));
    assert!(ids_after_head.contains(&older_pdf.to_string()));
    assert!(ids_after_head.contains(&older_img.to_string()));

    // Input validation parity (`kind`, `before`, `q` length, control chars).
    for invalid_vars in [
        json!({ "ownerId": "u-ada", "kind": "video" }),
        json!({ "ownerId": "u-ada", "before": "not-a-cursor" }),
        json!({ "ownerId": "u-ada", "q": "a".repeat(201) }),
        json!({ "ownerId": "u-ada", "q": "bad\nquery" }),
    ] {
        let err = execute(list_query, invalid_vars);
        assert!(!err["errors"].as_array().unwrap().is_empty(), "{err}");
    }

    // Prior SNAPSHOT_VERSION (v3) snapshots are rejected cleanly.
    let old_snapshot = postcard::to_allocvec(&(3_u32, Vec::<u8>::new())).unwrap();
    assert!(LocalGraphql::restore(&old_snapshot).is_err());
}
