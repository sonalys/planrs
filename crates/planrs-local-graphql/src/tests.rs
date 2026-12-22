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

#[test]
fn folders_support_ownership_transfer_and_protect_folder_owners() {
    let local = LocalGraphql::new();
    let execute = |query: &str, variables: &str| local.execute(query, variables, None);
    let root = "0190a000-0000-7000-8000-000000000001";
    let projects = "0190a000-0000-7000-8000-000000000001/0190a000-0000-7000-8000-000000000002";

    let root_owner = execute(
        &format!(
            "mutation {{ setRelation(subjectId: \"user-1\", objectType: \"folder\", objectId: \"{root}\", relation: \"owner\") }}"
        ),
        "",
    );
    assert!(
        root_owner.contains("The workspace root folder cannot have an owner"),
        "{root_owner}"
    );
    let group_owner = execute(
        &format!(
            "mutation {{ setRelation(subjectId: \"group:admin\", objectType: \"folder\", objectId: \"{projects}\", relation: \"owner\") }}"
        ),
        "",
    );
    assert!(
        group_owner.contains("A folder owner must be a user"),
        "{group_owner}"
    );

    let set_owner = execute(
        &format!(
            "mutation {{ setRelation(subjectId: \"user-1\", objectType: \"folder\", objectId: \"{projects}\", relation: \"owner\") }}"
        ),
        "",
    );
    assert!(set_owner.contains("\"setRelation\":true"), "{set_owner}");
    let demote = execute(
        &format!(
            "mutation {{ setRelation(subjectId: \"user-1\", objectType: \"folder\", objectId: \"{projects}\", relation: \"viewer\") }}"
        ),
        "",
    );
    assert!(demote.contains("Transfer ownership"), "{demote}");
    let remove = execute(
        &format!(
            "mutation {{ setRelation(subjectId: \"user-1\", objectType: \"folder\", objectId: \"{projects}\", relation: \"\") }}"
        ),
        "",
    );
    assert!(remove.contains("Transfer ownership"), "{remove}");
    let transfer = execute(
        &format!(
            "mutation {{ setRelation(subjectId: \"user-2\", objectType: \"folder\", objectId: \"{projects}\", relation: \"owner\") }}"
        ),
        "",
    );
    assert!(transfer.contains("\"setRelation\":true"), "{transfer}");
    let stored = execute(
        &format!(
            "{{ relations(objectType: \"folder\", objectId: \"{projects}\") {{ subjectId relation }} }}"
        ),
        "",
    );
    assert!(!stored.contains("\"user-1\""), "{stored}");
    assert!(stored.contains("\"user-2\""), "{stored}");
    assert!(stored.contains("\"relation\":\"owner\""), "{stored}");

    let clear_to_inherited = execute(
        &format!(
            "mutation {{ setRelation(subjectId: \"inherit\", objectType: \"folder\", objectId: \"{projects}\", relation: \"owner\") }}"
        ),
        "",
    );
    assert!(
        clear_to_inherited.contains("\"setRelation\":true"),
        "{clear_to_inherited}"
    );
    let cleared = execute(
        &format!(
            "{{ relations(objectType: \"folder\", objectId: \"{projects}\") {{ subjectId relation }} }}"
        ),
        "",
    );
    assert!(!cleared.contains("\"relation\":\"owner\""), "{cleared}");

    let mark_private = execute(
        &format!(
            "mutation {{ setRelation(subjectId: \"inherit\", objectType: \"folder\", objectId: \"{projects}\", relation: \"none\") }}"
        ),
        "",
    );
    assert!(
        mark_private.contains("\"setRelation\":true"),
        "{mark_private}"
    );
    let clear_private = execute(
        &format!(
            "mutation {{ setRelation(subjectId: \"inherit\", objectType: \"folder\", objectId: \"{projects}\", relation: \"owner\") }}"
        ),
        "",
    );
    assert!(
        clear_private.contains("Private items must have an explicit owner"),
        "{clear_private}"
    );
    let restore_inherit = execute(
        &format!(
            "mutation {{ setRelation(subjectId: \"inherit\", objectType: \"folder\", objectId: \"{projects}\", relation: \"\") }}"
        ),
        "",
    );
    assert!(
        restore_inherit.contains("\"setRelation\":true"),
        "{restore_inherit}"
    );

    let replaced = execute(
        "mutation($relations: [RelationInput!]!) { replaceRelations(relations: $relations) }",
        &json!({
            "relations": [
                { "subjectId": "user-2", "objectType": "folder", "objectId": projects, "relation": "owner" }
            ]
        })
        .to_string(),
    );
    assert!(replaced.contains("\"replaceRelations\":true"), "{replaced}");
}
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
#[test]
fn replace_relations_handles_post_transfer_duplicates_and_validates_atomically() {
    let local = LocalGraphql::new();
    let execute = |query: &str, variables: &str| local.execute(query, variables, None);
    let initial = execute(
        "mutation { replaceRelations(relations: [\
            {subjectId: \"group:admin\", objectType: \"system\", objectId: \"workspace\", relation: \"admin\"},\
            {subjectId: \"user-a\", objectType: \"document\", objectId: \"doc-1\", relation: \"owner\"}\
        ]) }",
        "",
    );
    assert!(initial.contains("\"replaceRelations\":true"), "{initial}");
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
    let imgs = execute(
        list_query,
        json!({ "ownerId": "u-ada", "kind": "image", "q": "100%_final WEBP" }),
    );
    let img_items = imgs["data"]["uploadedBlobs"]["items"].as_array().unwrap();
    assert_eq!(img_items.len(), 1);
    assert_eq!(img_items[0]["id"], json!(b3));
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
    for invalid_vars in [
        json!({ "ownerId": "u-ada", "kind": "video" }),
        json!({ "ownerId": "u-ada", "before": "not-a-cursor" }),
        json!({ "ownerId": "u-ada", "q": "a".repeat(201) }),
        json!({ "ownerId": "u-ada", "q": "bad\nquery" }),
    ] {
        let err = execute(list_query, invalid_vars);
        assert!(!err["errors"].as_array().unwrap().is_empty(), "{err}");
    }
    let old_snapshot = postcard::to_allocvec(&(3_u32, Vec::<u8>::new())).unwrap();
    assert!(LocalGraphql::restore(&old_snapshot).is_err());
}
#[test]
fn local_graphql_parity_caches_mutations_snapshot_and_prune() {
    let local = LocalGraphql::new();
    let execute = |query: &str, variables: &str| local.execute(query, variables, None);
    assert!(
        execute(
            "mutation($users: [DirectoryUserInput!]!) { replaceUsers(users: $users) }",
            &json!({
                "users": [
                    { "id": "u-1", "username": "ada", "groups": ["admin", "design"], "firstName": "Ada", "lastName": "Lovelace", "avatarUrl": null },
                    { "id": "u-2", "username": "bob", "groups": ["member"], "firstName": null, "lastName": null, "avatarUrl": null }
                ]
            })
            .to_string(),
        )
        .contains("\"replaceUsers\":true")
    );
    assert!(
        execute(
            "mutation($groups: [GroupSummaryInput!]!) { replaceGroups(groups: $groups) }",
            &json!({
                "groups": [
                    { "name": "admin", "builtin": true },
                    { "name": "member", "builtin": true },
                    { "name": "empty-team", "builtin": false }
                ]
            })
            .to_string(),
        )
        .contains("\"replaceGroups\":true")
    );
    let users_res: serde_json::Value = serde_json::from_str(&execute(
        "{ users { id username groups firstName } groups { name builtin } }",
        "",
    ))
    .unwrap();
    assert_eq!(users_res["data"]["users"].as_array().unwrap().len(), 2);
    assert!(
        users_res["data"]["groups"]
            .as_array()
            .unwrap()
            .iter()
            .any(|g| g["name"] == "empty-team" && g["builtin"] == false)
    );
    assert!(
        execute(
            "mutation($defaultId: String, $themesJson: String!) { setThemeCatalog(workspaceDefaultId: $defaultId, themesJson: $themesJson) }",
            &json!({
                "defaultId": "theme-1",
                "themesJson": json!([{ "id": "theme-1", "name": "Ocean" }]).to_string()
            })
            .to_string(),
        )
        .contains("\"setThemeCatalog\":true")
    );
    let updated_app: serde_json::Value = serde_json::from_str(&execute(
        "mutation($patch: String!) { updateMyAppearance(patchJson: $patch) { themeSelection themeInstallationId themeOptionsJson customThemeJson } }",
        &json!({
            "patch": json!({
                "theme_selection": "custom",
                "custom_theme": { "schema": "planrs:theme@1", "id": "custom", "name": "Mine" }
            }).to_string()
        })
        .to_string(),
    ))
    .unwrap();
    assert_eq!(
        updated_app["data"]["updateMyAppearance"]["themeSelection"],
        "custom"
    );
    assert!(
        updated_app["data"]["updateMyAppearance"]["customThemeJson"]
            .as_str()
            .unwrap()
            .contains("\"Mine\"")
    );
    let kept_app: serde_json::Value = serde_json::from_str(&execute(
        "mutation($patch: String!) { updateMyAppearance(patchJson: $patch) { themeSelection themeOptionsJson customThemeJson } }",
        &json!({
            "patch": json!({ "theme_options": { "custom": { "density": "compact" } } }).to_string()
        })
        .to_string(),
    ))
    .unwrap();
    assert!(kept_app["data"]["updateMyAppearance"]["customThemeJson"].is_string());
    let cleared_app: serde_json::Value = serde_json::from_str(&execute(
        "mutation($patch: String!) { updateMyAppearance(patchJson: $patch) { themeSelection customThemeJson } }",
        &json!({
            "patch": json!({ "theme_selection": "default", "custom_theme": null }).to_string()
        })
        .to_string(),
    ))
    .unwrap();
    assert!(cleared_app["data"]["updateMyAppearance"]["customThemeJson"].is_null());
    assert!(
        execute(
            "mutation($pluginsJson: String!) { setPluginCatalog(pluginsJson: $pluginsJson) }",
            &json!({ "pluginsJson": json!([{ "id": "p-1", "name": "Weather" }]).to_string() })
                .to_string(),
        )
        .contains("\"setPluginCatalog\":true")
    );
    let root = "0190a000-0000-7000-8000-000000000001";
    let dest = "0190a000-0000-7000-8000-000000000002";
    let doc_id = "0190a000-0000-7000-8000-0000000000aa";
    let trashed_id = "0190a000-0000-7000-8000-0000000000bb";
    let blob_id = "0190a000-0000-7000-8000-0000000000cc";
    assert!(
        execute(
            "mutation($docs: [DocumentInput!]!) { replaceDocuments(documents: $docs) }",
            &json!({
                "docs": [
                    {
                        "id": doc_id,
                        "createdAt": "2026-12-01T00:00:00Z",
                        "updatedAt": "2026-12-01T00:00:00Z",
                        "deletedAt": null,
                        "deletedBy": null,
                        "properties": json!({ "content_type": "page", "title": "Spec", "folder": root }).to_string()
                    },
                    {
                        "id": trashed_id,
                        "createdAt": "2026-12-01T00:00:00Z",
                        "updatedAt": "2026-12-01T00:00:00Z",
                        "deletedAt": "2026-12-02T00:00:00Z",
                        "deletedBy": "u-1",
                        "properties": json!({ "content_type": "page", "title": "Old", "folder": root }).to_string()
                    },
                    {
                        "id": blob_id,
                        "createdAt": "2026-12-01T00:00:00Z",
                        "updatedAt": "2026-12-01T00:00:00Z",
                        "deletedAt": null,
                        "deletedBy": null,
                        "properties": json!({ "content_type": "blob", "referrers": [] }).to_string()
                    }
                ]
            })
            .to_string(),
        )
        .contains("\"replaceDocuments\":true")
    );
    let moved: serde_json::Value = serde_json::from_str(&execute(
        "mutation($id: String!, $props: String!) { updateDocumentProperties(id: $id, propertiesJson: $props) { id folder width properties } }",
        &json!({ "id": doc_id, "props": json!({ "folder": format!("/{dest}/"), "width": "wide" }).to_string() }).to_string(),
    ))
    .unwrap();
    assert_eq!(moved["data"]["updateDocumentProperties"]["folder"], dest);
    assert_eq!(moved["data"]["updateDocumentProperties"]["width"], "wide");
    assert!(
        moved["data"]["updateDocumentProperties"]["properties"]
            .as_str()
            .unwrap()
            .contains("\"title\":\"Spec\"")
    );
    let invalid_width = execute(
        "mutation($id: String!, $props: String!) { updateDocumentProperties(id: $id, propertiesJson: $props) { id } }",
        &json!({ "id": doc_id, "props": json!({ "width": "huge" }).to_string() }).to_string(),
    );
    assert!(
        invalid_width.contains("Invalid document width"),
        "{invalid_width}"
    );
    let trashed_err = execute(
        "mutation($id: String!, $props: String!) { updateDocumentProperties(id: $id, propertiesJson: $props) { id } }",
        &json!({ "id": trashed_id, "props": json!({ "folder": dest }).to_string() }).to_string(),
    );
    assert!(trashed_err.contains("Not found"), "{trashed_err}");
    assert!(
        execute(
            "mutation($b: String!, $d: String!) { addBlobReference(blobId: $b, documentId: $d) }",
            &json!({ "b": blob_id, "d": doc_id }).to_string(),
        )
        .contains("\"addBlobReference\":true")
    );
    let blob_after: serde_json::Value = serde_json::from_str(&execute(
        &format!("{{ document(id: \"{blob_id}\") {{ properties }} }}"),
        "",
    ))
    .unwrap();
    assert!(
        blob_after["data"]["document"]["properties"]
            .as_str()
            .unwrap()
            .contains(doc_id)
    );
    assert!(
        execute(
            "mutation($id: String!, $statuses: String!) { setDocumentAutomations(id: $id, statusesJson: $statuses) }",
            &json!({
                "id": doc_id,
                "statuses": json!([{
                    "automation": "auto-1",
                    "every_minutes": 15,
                    "next_run_at": "2026-12-13T15:00:00Z",
                    "schedule_error": null,
                    "anchor_at": null,
                    "last_run_at": "2026-12-13T14:45:00Z",
                    "last_result_json": "{\"result\":\"ok\"}",
                    "plugin_triggers": ["weather.alert"]
                }]).to_string()
            })
            .to_string(),
        )
        .contains("\"setDocumentAutomations\":true")
    );
    assert!(
        execute(
            "mutation($id: String!, $activity: String!) { setDocumentActivity(id: $id, activityJson: $activity) }",
            &json!({
                "id": doc_id,
                "activity": json!({
                    "author": { "id": "u-1", "username": "ada" },
                    "author_at": "2026-12-01T00:00:00Z",
                    "last_editor": { "id": "u-2", "username": "bob" },
                    "last_editor_at": "2026-12-02T00:00:00Z",
                    "deleted_by": null,
                    "deleted_at": null
                }).to_string()
            })
            .to_string(),
        )
        .contains("\"setDocumentActivity\":true")
    );
    let doc_json = json!({
        "id": doc_id,
        "created_at": "2026-12-01T00:00:00Z",
        "updated_at": "2026-12-01T00:00:00Z",
        "deleted_at": null,
        "deleted_by": null,
        "properties": "{}",
        "title": "Spec",
        "content_type": "page",
        "folder": dest,
        "parent": null
    });
    assert!(
        execute(
            "mutation($uid: String!, $before: String, $page: String!) { setUserActivityPage(userId: $uid, before: $before, pageJson: $page) }",
            &json!({
                "uid": "u-1",
                "before": null,
                "page": json!({
                    "items": [{ "document": doc_json, "last_activity_at": "2026-12-02T00:00:00Z", "activity_count": 3 }],
                    "next_cursor": "cursor-1"
                }).to_string()
            })
            .to_string(),
        )
        .contains("\"setUserActivityPage\":true")
    );
    assert!(
        execute(
            "mutation($uid: String!, $before: String, $page: String!) { setUserActivityPage(userId: $uid, before: $before, pageJson: $page) }",
            &json!({
                "uid": "u-1",
                "before": "cursor-1",
                "page": json!({
                    "items": [{ "document": doc_json, "last_activity_at": "2026-12-01T00:00:00Z", "activity_count": 1 }],
                    "next_cursor": null
                }).to_string()
            })
            .to_string(),
        )
        .contains("\"setUserActivityPage\":true")
    );
    let bytes = local.snapshot().unwrap();
    let restored = LocalGraphql::restore(&bytes).unwrap();
    let snapshot_read: serde_json::Value = serde_json::from_str(&restored.execute(
        &format!(
            "{{ users {{ username }} groups {{ name }} themeCatalog {{ workspaceDefaultId }} pluginCatalog {{ pluginsJson }} documentAutomations(id: \"{doc_id}\") {{ automation everyMinutes pluginTriggers }} documentActivity(id: \"{doc_id}\") {{ author {{ username }} }} page2: userActivity(userId: \"u-1\", before: \"cursor-1\") {{ items {{ activityCount }} nextCursor }} }}"
        ),
        "",
        None,
    ))
    .unwrap();
    assert_eq!(
        snapshot_read["data"]["themeCatalog"]["workspaceDefaultId"],
        "theme-1"
    );
    assert!(
        snapshot_read["data"]["pluginCatalog"]["pluginsJson"]
            .as_str()
            .unwrap()
            .contains("Weather")
    );
    assert_eq!(
        snapshot_read["data"]["documentAutomations"][0]["automation"],
        "auto-1"
    );
    assert_eq!(
        snapshot_read["data"]["documentActivity"]["author"]["username"],
        "ada"
    );
    assert_eq!(
        snapshot_read["data"]["page2"]["items"][0]["activityCount"],
        1
    );
    assert!(
        restored
            .execute(
                "mutation($keep: [String!], $del: [String!]) { pruneCaches(keepDocumentIds: $keep, deletedUserIds: $del) }",
                &json!({ "keep": [], "del": ["u-1"] }).to_string(),
                None,
            )
            .contains("\"pruneCaches\":true")
    );
    let after_prune: serde_json::Value = serde_json::from_str(&restored.execute(
        &format!("{{ users {{ id }} allUsers: users(includeDeleted: true) {{ id username deletedAt groups }} documentAutomations(id: \"{doc_id}\") {{ automation }} }}"),
        "",
        None,
    ))
    .unwrap();
    assert_eq!(after_prune["data"]["users"].as_array().unwrap().len(), 1);
    assert_eq!(after_prune["data"]["users"][0]["id"], "u-2");
    let all_users = after_prune["data"]["allUsers"].as_array().unwrap();
    assert_eq!(all_users.len(), 2);
    let deleted_entry = all_users.iter().find(|entry| entry["id"] == "u-1").unwrap();
    assert_eq!(deleted_entry["username"], "ada");
    assert!(deleted_entry["deletedAt"].is_string());
    assert_eq!(deleted_entry["groups"], json!([]));
    assert!(
        after_prune["data"]["documentAutomations"]
            .as_array()
            .unwrap()
            .is_empty()
    );
    let pruned_activity = restored.execute(
        &format!("{{ documentActivity(id: \"{doc_id}\") {{ authorAt }} }}"),
        "",
        None,
    );
    assert!(pruned_activity.contains("not cached"), "{pruned_activity}");
}
#[test]
fn local_graphql_parity_edge_cases_and_snapshot_version() {
    let local = LocalGraphql::new();
    let execute = |query: &str, variables: &str| local.execute(query, variables, None);
    assert!(
        execute(
            "mutation($groups: [GroupSummaryInput!]!) { replaceGroups(groups: $groups) }",
            &json!({
                "groups": [
                    { "name": "zeta", "builtin": false },
                    { "name": "member", "builtin": true },
                    { "name": "alpha", "builtin": false },
                    { "name": "admin", "builtin": true }
                ]
            })
            .to_string(),
        )
        .contains("\"replaceGroups\":true")
    );
    let groups_res: serde_json::Value =
        serde_json::from_str(&execute("{ groups { name builtin } }", "")).unwrap();
    let names: Vec<&str> = groups_res["data"]["groups"]
        .as_array()
        .unwrap()
        .iter()
        .map(|g| g["name"].as_str().unwrap())
        .collect();
    assert_eq!(names, vec!["admin", "member", "alpha", "zeta"]);
    let set_installed: serde_json::Value = serde_json::from_str(&execute(
        "mutation($patch: String!) { updateMyAppearance(patchJson: $patch) { themeSelection themeInstallationId themeOptionsJson } }",
        &json!({
            "patch": json!({
                "theme_selection": "installed",
                "theme_installation_id": "inst-1",
                "theme_options": { "inst-1": { "accent": "blue" } }
            }).to_string()
        })
        .to_string(),
    ))
    .unwrap();
    assert_eq!(
        set_installed["data"]["updateMyAppearance"]["themeSelection"],
        "installed"
    );
    assert_eq!(
        set_installed["data"]["updateMyAppearance"]["themeInstallationId"],
        "inst-1"
    );
    let keep_on_null: serde_json::Value = serde_json::from_str(&execute(
        "mutation($patch: String!) { updateMyAppearance(patchJson: $patch) { themeSelection themeInstallationId themeOptionsJson } }",
        &json!({
            "patch": json!({
                "theme_selection": null,
                "theme_installation_id": null,
                "theme_options": null
            }).to_string()
        })
        .to_string(),
    ))
    .unwrap();
    assert_eq!(
        keep_on_null["data"]["updateMyAppearance"]["themeSelection"],
        "installed"
    );
    assert_eq!(
        keep_on_null["data"]["updateMyAppearance"]["themeInstallationId"],
        "inst-1"
    );
    assert!(
        keep_on_null["data"]["updateMyAppearance"]["themeOptionsJson"]
            .as_str()
            .unwrap()
            .contains("\"blue\"")
    );
    let clear_on_default: serde_json::Value = serde_json::from_str(&execute(
        "mutation($patch: String!) { updateMyAppearance(patchJson: $patch) { themeSelection themeInstallationId } }",
        &json!({ "patch": json!({ "theme_selection": "default" }).to_string() }).to_string(),
    ))
    .unwrap();
    assert_eq!(
        clear_on_default["data"]["updateMyAppearance"]["themeSelection"],
        "default"
    );
    assert!(clear_on_default["data"]["updateMyAppearance"]["themeInstallationId"].is_null());
    let doc_a = json!({
        "id": "0190a000-0000-7000-8000-000000000001",
        "created_at": "2026-12-01T00:00:00Z",
        "updated_at": "2026-12-01T00:00:00Z",
        "deleted_at": null,
        "deleted_by": null,
        "properties": "{}",
        "title": "A",
        "content_type": "page",
        "folder": "0190a000-0000-7000-8000-0000000000f0",
        "parent": null
    });
    let doc_b = json!({
        "id": "0190a000-0000-7000-8000-000000000002",
        "created_at": "2026-12-02T00:00:00Z",
        "updated_at": "2026-12-02T00:00:00Z",
        "deleted_at": null,
        "deleted_by": null,
        "properties": "{}",
        "title": "B",
        "content_type": "page",
        "folder": "0190a000-0000-7000-8000-0000000000f0",
        "parent": null
    });
    assert!(
        execute(
            "mutation($uid: String!, $before: String, $page: String!) { setUserDocumentsPage(userId: $uid, before: $before, pageJson: $page) }",
            &json!({
                "uid": "u-1",
                "before": null,
                "page": json!({ "items": [doc_a, doc_b], "next_cursor": "c1" }).to_string()
            })
            .to_string(),
        )
        .contains("\"setUserDocumentsPage\":true")
    );
    assert!(
        execute(
            "mutation($uid: String!, $before: String, $page: String!) { setUserDocumentsPage(userId: $uid, before: $before, pageJson: $page) }",
            &json!({
                "uid": "u-1",
                "before": "c1",
                "page": json!({ "items": [doc_b], "next_cursor": null }).to_string()
            })
            .to_string(),
        )
        .contains("\"setUserDocumentsPage\":true")
    );
    let truncated: serde_json::Value = serde_json::from_str(&execute(
        "{ userDocuments(userId: \"u-1\", limit: 1) { items { id } nextCursor } }",
        "",
    ))
    .unwrap();
    assert_eq!(
        truncated["data"]["userDocuments"]["items"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert!(truncated["data"]["userDocuments"]["nextCursor"].is_null());
    assert!(
        execute(
            "mutation($uid: String!, $before: String, $page: String!) { setUserDocumentsPage(userId: $uid, before: $before, pageJson: $page) }",
            &json!({
                "uid": "u-1",
                "before": null,
                "page": json!({ "items": [doc_a], "next_cursor": null }).to_string()
            })
            .to_string(),
        )
        .contains("\"setUserDocumentsPage\":true")
    );
    let stale_page2 = execute(
        "{ userDocuments(userId: \"u-1\", before: \"c1\") { items { id } } }",
        "",
    );
    assert!(stale_page2.contains("not cached"), "{stale_page2}");
    let blob_id = "0190a000-0000-7000-8000-0000000000bb";
    let existing_ref = "0190a000-0000-7000-8000-000000000001";
    let refs_64: Vec<String> = (1..=64)
        .map(|i| format!("0190a000-0000-7000-8000-{i:012x}"))
        .collect();
    assert!(
        execute(
            "mutation($docs: [DocumentInput!]!) { replaceDocuments(documents: $docs) }",
            &json!({
                "docs": [{
                    "id": blob_id,
                    "createdAt": "2026-12-01T00:00:00Z",
                    "updatedAt": "2026-12-01T00:00:00Z",
                    "deletedAt": null,
                    "deletedBy": null,
                    "properties": json!({ "content_type": "blob", "referrers": refs_64 }).to_string()
                }]
            })
            .to_string(),
        )
        .contains("\"replaceDocuments\":true")
    );
    assert!(
        execute(
            "mutation($b: String!, $d: String!) { addBlobReference(blobId: $b, documentId: $d) }",
            &json!({ "b": blob_id, "d": existing_ref }).to_string(),
        )
        .contains("\"addBlobReference\":true")
    );
    let overflow = execute(
        "mutation($b: String!, $d: String!) { addBlobReference(blobId: $b, documentId: $d) }",
        &json!({ "b": blob_id, "d": "0190a000-0000-7000-8000-0000000000ff" }).to_string(),
    );
    assert!(overflow.contains("64"), "{overflow}");
    assert!(
        execute(
            "mutation($rels: [RelationInput!]!) { replaceRelations(relations: $rels) }",
            &json!({
                "rels": [
                    { "subjectId": "u-del", "objectType": "document", "objectId": existing_ref, "relation": "editor" },
                    { "subjectId": "u-keep", "objectType": "document", "objectId": existing_ref, "relation": "viewer" }
                ]
            })
            .to_string(),
        )
        .contains("\"replaceRelations\":true")
    );
    assert!(
        execute(
            "mutation($id: String!, $activity: String!) { setDocumentActivity(id: $id, activityJson: $activity) }",
            &json!({
                "id": existing_ref,
                "activity": json!({
                    "author": { "id": "u-del", "username": "gone" },
                    "author_at": "2026-12-01T00:00:00Z",
                    "last_editor": { "id": "u-keep", "username": "still-here" },
                    "last_editor_at": "2026-12-02T00:00:00Z",
                    "deleted_by": null,
                    "deleted_at": null
                }).to_string()
            })
            .to_string(),
        )
        .contains("\"setDocumentActivity\":true")
    );
    assert!(
        execute(
            "mutation($keep: [String!], $del: [String!]) { pruneCaches(keepDocumentIds: $keep, deletedUserIds: $del) }",
            &json!({ "keep": [existing_ref.to_uppercase()], "del": ["u-del"] }).to_string(),
        )
        .contains("\"pruneCaches\":true")
    );
    let scrubbed: serde_json::Value = serde_json::from_str(&execute(
        &format!(
            "{{ relations {{ subjectId }} documentActivity(id: \"{existing_ref}\") {{ author {{ id username }} lastEditor {{ id username }} }} }}"
        ),
        "",
    ))
    .unwrap();
    assert_eq!(
        scrubbed["data"]["relations"],
        json!([{ "subjectId": "u-keep" }])
    );
    assert_eq!(
        scrubbed["data"]["documentActivity"]["author"]["username"],
        "gone"
    );
    assert_eq!(
        scrubbed["data"]["documentActivity"]["lastEditor"]["username"],
        "still-here"
    );
    let mut snapshot = local.snapshot().unwrap();
    snapshot[0] = 5;
    assert!(LocalGraphql::restore(&snapshot).is_err());
    snapshot[0] = 4;
    assert!(LocalGraphql::restore(&snapshot).is_err());
    snapshot[0] = 3;
    assert!(LocalGraphql::restore(&snapshot).is_err());
}

#[test]
fn restore_roundtrips_pure_rust_snapshot_and_rejects_stale_versions() {
    let local = LocalGraphql::new();
    local
        .upsert_document(DocumentInput {
            id: "doc-snap".to_string(),
            created_at: "2026-12-01T00:00:00Z".to_string(),
            updated_at: "2026-12-01T00:00:00Z".to_string(),
            deleted_at: None,
            deleted_by: None,
            properties: r#"{"title":"Kept"}"#.to_string(),
        })
        .unwrap();
    let encoded = local.snapshot().unwrap();
    let restored = LocalGraphql::restore(&encoded).unwrap();
    let doc = restored.document("doc-snap").unwrap().unwrap();
    assert_eq!(doc.id, "doc-snap");
    assert!(doc.properties.contains("Kept"), "{}", doc.properties);

    let mut wrong_version = encoded.clone();
    wrong_version[0] = u8::try_from(SNAPSHOT_VERSION - 1).unwrap();
    assert!(LocalGraphql::restore(&wrong_version).is_err());
    assert!(LocalGraphql::restore(&encoded[..encoded.len() / 2]).is_err());
}

#[test]
fn local_graphql_query_documents_favorites_and_view_preferences() {
    let local = LocalGraphql::new();
    let execute = |query: &str, variables: serde_json::Value| -> serde_json::Value {
        serde_json::from_str(&local.execute(query, &variables.to_string(), None)).unwrap()
    };

    let folder_a = "0190a000-0000-7000-8000-000000000001";
    let folder_b = "0190a000-0000-7000-8000-000000000002";

    let docs = vec![
        json!({
            "id": "0190a000-0000-7000-8000-000000000101",
            "createdAt": "2026-12-01T10:00:00Z",
            "updatedAt": "2026-12-03T10:00:00Z",
            "properties": json!({
                "content_type": "page",
                "folder": folder_a,
                "title": "Beta Spec",
                "Status": "Active",
                "Priority": 2,
                "Done": false,
                "Tags": ["backend", "urgent"],
                "Due": "2026-12-20"
            }).to_string()
        }),
        json!({
            "id": "0190a000-0000-7000-8000-000000000102",
            "createdAt": "2026-12-02T10:00:00Z",
            "updatedAt": "2026-12-05T10:00:00Z",
            "properties": json!({
                "content_type": "page",
                "folder": folder_a,
                "title": "  alpha Plan",
                "Status": "Done",
                "Priority": 5,
                "Done": true,
                "Tags": ["frontend"],
                "Due": "2026-12-10"
            }).to_string()
        }),
        json!({
            "id": "0190a000-0000-7000-8000-000000000103",
            "createdAt": "2026-12-03T10:00:00Z",
            "updatedAt": "2026-12-04T10:00:00Z",
            "properties": json!({
                "content_type": "page",
                "folder": folder_b,
                "title": "123 Launch",
                "Status": "Active",
                "Priority": 1,
                "Done": false,
                "Tags": ["backend", "release"]
            }).to_string()
        }),
        json!({
            "id": "0190a000-0000-7000-8000-000000000104",
            "createdAt": "2026-12-04T10:00:00Z",
            "updatedAt": "2026-12-06T10:00:00Z",
            "properties": json!({
                "content_type": "page",
                "folder": folder_a,
                "parent": "0190a000-0000-7000-8000-000000000101",
                "source": "block-1",
                "title": "Row page",
                "Status": "Active"
            }).to_string()
        }),
        json!({
            "id": "0190a000-0000-7000-8000-000000000105",
            "createdAt": "2026-12-04T10:00:00Z",
            "updatedAt": "2026-12-06T10:00:00Z",
            "deletedAt": "2026-12-07T00:00:00Z",
            "deletedBy": "admin",
            "properties": json!({
                "content_type": "page",
                "folder": folder_a,
                "title": "Trashed Active",
                "Status": "Active"
            }).to_string()
        }),
    ];
    let seeded = execute(
        "mutation($documents: [DocumentInput!]!) { replaceDocuments(documents: $documents) }",
        json!({ "documents": docs }),
    );
    assert_eq!(seeded["data"]["replaceDocuments"], json!(true), "{seeded}");

    let by_name = execute(
        "query($folder: String, $sortBy: String, $sortDir: String) {
            queryDocuments(folder: $folder, sortBy: $sortBy, sortDir: $sortDir) {
                items { id title }
                nextCursor
            }
        }",
        json!({ "folder": folder_a, "sortBy": "name", "sortDir": "asc" }),
    );
    let ids: Vec<&str> = by_name["data"]["queryDocuments"]["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|item| item["id"].as_str().unwrap())
        .collect();
    assert_eq!(
        ids,
        vec![
            "0190a000-0000-7000-8000-000000000102",
            "0190a000-0000-7000-8000-000000000101"
        ],
        "{by_name}"
    );
    assert!(by_name["data"]["queryDocuments"]["nextCursor"].is_null());

    let page1 = execute(
        "query($groupBy: String, $sortBy: String, $sortDir: String, $limit: Int) {
            queryDocuments(groupBy: $groupBy, sortBy: $sortBy, sortDir: $sortDir, limit: $limit) {
                items { id title }
                nextCursor
            }
        }",
        json!({ "groupBy": "name", "sortBy": "updated_at", "sortDir": "desc", "limit": 2 }),
    );
    let page1_ids: Vec<&str> = page1["data"]["queryDocuments"]["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|item| item["id"].as_str().unwrap())
        .collect();
    assert_eq!(
        page1_ids,
        vec![
            "0190a000-0000-7000-8000-000000000103",
            "0190a000-0000-7000-8000-000000000102"
        ],
        "{page1}"
    );
    let cursor = page1["data"]["queryDocuments"]["nextCursor"]
        .as_str()
        .expect("nextCursor");
    let page2 = execute(
        "query($groupBy: String, $sortBy: String, $sortDir: String, $cursor: String, $limit: Int) {
            queryDocuments(groupBy: $groupBy, sortBy: $sortBy, sortDir: $sortDir, cursor: $cursor, limit: $limit) {
                items { id title }
                nextCursor
            }
        }",
        json!({ "groupBy": "name", "sortBy": "updated_at", "sortDir": "desc", "cursor": cursor, "limit": 2 }),
    );
    let page2_ids: Vec<&str> = page2["data"]["queryDocuments"]["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|item| item["id"].as_str().unwrap())
        .collect();
    assert_eq!(
        page2_ids,
        vec!["0190a000-0000-7000-8000-000000000101"],
        "{page2}"
    );
    assert!(page2["data"]["queryDocuments"]["nextCursor"].is_null());

    let active_backend = execute(
        "query($filterRulesJson: String) {
            queryDocuments(filterRulesJson: $filterRulesJson, sortBy: \"created_at\", sortDir: \"asc\") {
                items { id }
            }
        }",
        json!({
            "filterRulesJson": json!({
                "match": "all",
                "rules": [
                    { "property": "Status", "operator": "equals", "value": "active" },
                    { "property": "Tags", "operator": "includes", "value": "backend" }
                ]
            }).to_string()
        }),
    );
    let active_ids: Vec<&str> = active_backend["data"]["queryDocuments"]["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|item| item["id"].as_str().unwrap())
        .collect();
    assert_eq!(
        active_ids,
        vec![
            "0190a000-0000-7000-8000-000000000101",
            "0190a000-0000-7000-8000-000000000103"
        ],
        "{active_backend}"
    );

    let empty_rules = execute(
        "query($filterRulesJson: String) { queryDocuments(filterRulesJson: $filterRulesJson) { items { id } } }",
        json!({ "filterRulesJson": json!({ "match": "all", "rules": [] }).to_string() }),
    );
    assert_eq!(
        empty_rules["data"]["queryDocuments"]["items"],
        json!([]),
        "{empty_rules}"
    );

    let set_favs = execute(
        "mutation($items: [UserFavoriteInput!]!) {
            setMyFavorites(items: $items) { targetType targetId position }
        }",
        json!({
            "items": [
                { "targetType": "folder", "targetId": folder_a },
                { "targetType": "document", "targetId": "0190a000-0000-7000-8000-000000000101" },
                { "targetType": "folder", "targetId": folder_a },
                { "targetType": "collection", "targetId": "col-1" }
            ]
        }),
    );
    assert_eq!(
        set_favs["data"]["setMyFavorites"],
        json!([
            { "targetType": "folder", "targetId": folder_a, "position": 0 },
            { "targetType": "document", "targetId": "0190a000-0000-7000-8000-000000000101", "position": 1 },
            { "targetType": "collection", "targetId": "col-1", "position": 2 }
        ]),
        "{set_favs}"
    );

    let set_pref = execute(
        "mutation($input: UserViewPreferenceInput!) {
            setMyViewPreference(input: $input) { scopeKey viewMode sortBy sortDir groupBy }
        }",
        json!({
            "input": {
                "scopeKey": format!("folder:{folder_a}"),
                "viewMode": "card",
                "sortBy": "name",
                "sortDir": "asc",
                "groupBy": "name"
            }
        }),
    );
    assert_eq!(
        set_pref["data"]["setMyViewPreference"],
        json!({
            "scopeKey": format!("folder:{folder_a}"),
            "viewMode": "card",
            "sortBy": "name",
            "sortDir": "asc",
            "groupBy": "name"
        }),
        "{set_pref}"
    );

    let replaced = execute(
        "mutation ReplaceMyViewPreferences($items: [UserViewPreferenceInput!]!) {
            replaceMyViewPreferences(items: $items)
        }",
        json!({
            "items": [
                {
                    "scopeKey": format!("folder:{folder_a}"),
                    "viewMode": "grid",
                    "sortBy": "updated_at",
                    "sortDir": "desc",
                    "groupBy": "none"
                },
                {
                    "scopeKey": format!("folder:{folder_a}"),
                    "viewMode": "card",
                    "sortBy": "name",
                    "sortDir": "asc",
                    "groupBy": "name"
                },
                {
                    "scopeKey": "collection:col-1",
                    "viewMode": "table",
                    "sortBy": "created_at",
                    "sortDir": "desc",
                    "groupBy": "created_at"
                }
            ]
        }),
    );
    assert_eq!(
        replaced["data"]["replaceMyViewPreferences"],
        json!(true),
        "{replaced}"
    );
    let listed_after_replace = execute(
        "{ myViewPreferences { scopeKey viewMode sortBy sortDir groupBy } }",
        json!({}),
    );
    assert_eq!(
        listed_after_replace["data"]["myViewPreferences"],
        json!([
            {
                "scopeKey": "collection:col-1",
                "viewMode": "table",
                "sortBy": "created_at",
                "sortDir": "desc",
                "groupBy": "created_at"
            },
            {
                "scopeKey": format!("folder:{folder_a}"),
                "viewMode": "card",
                "sortBy": "name",
                "sortDir": "asc",
                "groupBy": "name"
            }
        ]),
        "{listed_after_replace}"
    );

    let snap = local.snapshot().unwrap();
    assert_eq!(snap[0], u8::try_from(SNAPSHOT_VERSION).unwrap());
    let restored = LocalGraphql::restore(&snap).unwrap();
    let restored_check: serde_json::Value = serde_json::from_str(&restored.execute(
        "{ myFavorites { targetType targetId position } myViewPreferences { scopeKey viewMode sortBy sortDir groupBy } }",
        "",
        None,
    ))
    .unwrap();
    assert_eq!(
        restored_check["data"]["myFavorites"]
            .as_array()
            .unwrap()
            .len(),
        3
    );
    assert_eq!(
        restored_check["data"]["myViewPreferences"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    assert_eq!(
        restored_check["data"]["myViewPreferences"][1]["viewMode"],
        json!("card")
    );

    local.clear_private_caches(true, &HashSet::new()).unwrap();
    let after_clear = execute(
        "{ myFavorites { targetId } myViewPreferences { scopeKey } }",
        json!({}),
    );
    assert_eq!(after_clear["data"]["myFavorites"], json!([]));
    assert_eq!(after_clear["data"]["myViewPreferences"], json!([]));
}

#[test]
fn folder_property_schemas_resolve_structural_inherited_and_own_across_snapshots() {
    let local = LocalGraphql::new();
    let workspace = "0190a000-0000-7000-8000-000000000001";
    let child = "0190a000-0000-7000-8000-000000000001/0190a000-0000-7000-8000-000000000002";
    let execute = |query: &str, vars: serde_json::Value| -> serde_json::Value {
        serde_json::from_str(&local.execute(query, &vars.to_string(), None)).unwrap()
    };

    let replaced = execute(
        "mutation($schemas: [FolderPropertySchemaInput!]!) { replaceFolderPropertySchemas(schemas: $schemas) }",
        json!({
            "schemas": [
                {
                    "folderKey": workspace,
                    "entriesJson": json!([
                        { "name": "Status", "type": "enum", "options": ["todo", "doing", "done"] }
                    ]).to_string(),
                    "version": "4",
                    "updatedAt": "2026-12-14T00:00:00Z"
                },
                {
                    "folderKey": child,
                    "entriesJson": json!([
                        { "name": "Priority", "type": "integer" }
                    ]).to_string(),
                    "version": "2",
                    "updatedAt": "2026-12-14T00:01:00Z"
                }
            ]
        }),
    );
    assert_eq!(
        replaced["data"]["replaceFolderPropertySchemas"],
        json!(true),
        "{replaced}"
    );

    let resolved = execute(
        "query($folderKey: String!) { folderPropertySchema(folderKey: $folderKey) { folderKey version effectiveVersion ownEntriesJson inheritedEntriesJson effectiveEntriesJson } }",
        json!({ "folderKey": child }),
    );
    let data = &resolved["data"]["folderPropertySchema"];
    assert_eq!(data["folderKey"], json!(child));
    assert_eq!(data["version"], json!("2"));
    assert_eq!(data["effectiveVersion"], json!("4"));

    let inherited: serde_json::Value =
        serde_json::from_str(data["inheritedEntriesJson"].as_str().unwrap()).unwrap();
    let inherited_arr = inherited.as_array().unwrap();
    assert!(
        inherited_arr
            .iter()
            .any(|e| e["name"] == "title" && e["structural"] == true)
    );
    assert!(
        inherited_arr
            .iter()
            .any(|e| e["name"] == "Status" && e["type"] == "enum" && e["inherited"] == true)
    );

    let own: serde_json::Value =
        serde_json::from_str(data["ownEntriesJson"].as_str().unwrap()).unwrap();
    assert_eq!(own.as_array().unwrap().len(), 1);
    assert_eq!(own[0]["name"], json!("Priority"));

    let snap = local.snapshot().unwrap();
    let restored = LocalGraphql::restore(&snap).unwrap();
    let listed: serde_json::Value = serde_json::from_str(&restored.execute(
        "{ folderPropertySchemas { folderKey version } }",
        "",
        None,
    ))
    .unwrap();
    assert_eq!(
        listed["data"]["folderPropertySchemas"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
}

#[test]
fn search_index_bulk_writes_fuzzy_title_and_snapshot_round_trip() {
    let gql = LocalGraphql::new();
    let folder = "workspace/0190a000-0000-7000-8000-000000000001";
    let d1 = "0190a000-0000-7000-8000-000000000011";
    let d2 = "0190a000-0000-7000-8000-000000000012";
    gql.replace_documents(vec![
        DocumentInput {
            id: d1.to_string(),
            created_at: "2026-01-01T00:00:00Z".to_string(),
            updated_at: "2026-01-02T00:00:00Z".to_string(),
            deleted_at: None,
            deleted_by: None,
            properties: json!({
                "title": "Q4 Roadmap Strategy",
                "content_type": "page",
                "folder": folder
            })
            .to_string(),
        },
        DocumentInput {
            id: d2.to_string(),
            created_at: "2026-01-01T00:00:00Z".to_string(),
            updated_at: "2026-01-02T00:00:00Z".to_string(),
            deleted_at: None,
            deleted_by: None,
            properties: json!({
                "title": "Weekly Sync Notes",
                "content_type": "page",
                "folder": folder
            })
            .to_string(),
        },
    ])
    .unwrap();
    gql.replace_document_search_chunks(
        d1,
        "Q4 Roadmap Strategy",
        &BTreeMap::from([("body".to_string(), "Detailed milestone plan".to_string())]),
        true,
    )
    .unwrap();
    gql.replace_document_search_chunks(
        d2,
        "Weekly Sync Notes",
        &BTreeMap::from([(
            "body".to_string(),
            "Real-time collaboration telemetry and trigram notes".to_string(),
        )]),
        true,
    )
    .unwrap();

    let search_q = "query($q: String!) { searchDocuments(query: $q, limit: 10) { document { id } matchedInTitle matchedInContent } }";
    let exact: serde_json::Value =
        serde_json::from_str(&gql.execute(search_q, r#"{"q":"roadmap"}"#, None)).unwrap();
    assert_eq!(
        exact["data"]["searchDocuments"].as_array().unwrap().len(),
        1
    );
    assert_eq!(exact["data"]["searchDocuments"][0]["document"]["id"], d1);
    assert_eq!(
        exact["data"]["searchDocuments"][0]["matchedInTitle"],
        json!(true)
    );
    assert_eq!(
        exact["data"]["searchDocuments"][0]["matchedInContent"],
        json!(false)
    );

    let subseq: serde_json::Value =
        serde_json::from_str(&gql.execute(search_q, r#"{"q":"q4r"}"#, None)).unwrap();
    assert_eq!(
        subseq["data"]["searchDocuments"].as_array().unwrap().len(),
        1
    );
    assert_eq!(subseq["data"]["searchDocuments"][0]["document"]["id"], d1);

    let body_hit: serde_json::Value =
        serde_json::from_str(&gql.execute(search_q, r#"{"q":"trigrm"}"#, None)).unwrap();
    assert_eq!(
        body_hit["data"]["searchDocuments"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert_eq!(body_hit["data"]["searchDocuments"][0]["document"]["id"], d2);

    gql.replace_document_search_chunks(
        d2,
        "Weekly Sync Notes",
        &BTreeMap::from([("body".to_string(), "Fresh content only".to_string())]),
        true,
    )
    .unwrap();
    let stale: serde_json::Value =
        serde_json::from_str(&gql.execute(search_q, r#"{"q":"trigrm"}"#, None)).unwrap();
    assert_eq!(stale["data"]["searchDocuments"], json!([]));

    let snap = gql.snapshot().unwrap();
    let restored = LocalGraphql::restore(&snap).unwrap();
    let restored_hit: serde_json::Value =
        serde_json::from_str(&restored.execute(search_q, r#"{"q":"Fresh"}"#, None)).unwrap();
    assert_eq!(
        restored_hit["data"]["searchDocuments"][0]["document"]["id"],
        d2
    );
    assert_eq!(restored.all_documents().unwrap().len(), 2);
}

#[test]
fn search_preserves_four_char_transpositions_stale_index_title_and_escaped_json() {
    let gql = LocalGraphql::new();
    let folder = "0194b1a0-0000-7000-8000-000000000900/0194b1a0-0000-7000-8000-000000000999";
    let d1 = "0194b1a0-0000-7000-8000-000000000201";
    let d2 = "0194b1a0-0000-7000-8000-000000000202";
    let d3 = "0194b1a0-0000-7000-8000-000000000203";
    let d4 = "0194b1a0-0000-7000-8000-000000000204";
    gql.replace_documents(vec![
        DocumentInput {
            id: d1.to_string(),
            created_at: "2026-01-01T00:00:00Z".to_string(),
            updated_at: "2026-01-01T00:00:00Z".to_string(),
            deleted_at: None,
            deleted_by: None,
            properties: json!({
                "title": "Sync Engine Design",
                "content_type": "page",
                "folder": folder
            })
            .to_string(),
        },
        DocumentInput {
            id: d2.to_string(),
            created_at: "2026-01-02T00:00:00Z".to_string(),
            updated_at: "2026-01-02T00:00:00Z".to_string(),
            deleted_at: None,
            deleted_by: None,
            properties: json!({
                "title": "Project Plan",
                "content_type": "page",
                "folder": folder
            })
            .to_string(),
        },
        DocumentInput {
            id: d3.to_string(),
            created_at: "2026-01-03T00:00:00Z".to_string(),
            updated_at: "2026-01-03T00:00:00Z".to_string(),
            deleted_at: None,
            deleted_by: None,
            properties: json!({
                "title": "Q4 Roadmap",
                "content_type": "page",
                "folder": folder
            })
            .to_string(),
        },
        DocumentInput {
            id: d4.to_string(),
            created_at: "2026-01-04T00:00:00Z".to_string(),
            updated_at: "2026-01-04T00:00:00Z".to_string(),
            deleted_at: None,
            deleted_by: None,
            properties:
                r#"{"title":"Q4 \"Escaped\" Spec","content_type":"page","folder":"0194b1a0-0000-7000-8000-000000000900\/0194b1a0-0000-7000-8000-000000000999"}"#
                    .to_string(),
        },
    ])
    .unwrap();
    gql.replace_document_search_chunks(
        d1,
        "Sync Engine Design",
        &BTreeMap::from([("body".to_string(), "Architecture overview".to_string())]),
        true,
    )
    .unwrap();
    gql.replace_document_search_chunks(
        d2,
        "Project Plan",
        &BTreeMap::from([(
            "body".to_string(),
            "Detailed plan for Q4 rollout".to_string(),
        )]),
        true,
    )
    .unwrap();
    gql.replace_document_search_chunks(
        d3,
        "",
        &BTreeMap::from([("body".to_string(), "Unrelated notes".to_string())]),
        true,
    )
    .unwrap();
    gql.replace_document_search_chunks(
        d4,
        "Q4 \"Escaped\" Spec",
        &BTreeMap::from([("body".to_string(), "Detailed plan notes".to_string())]),
        true,
    )
    .unwrap();

    let search_q = "query($q: String!, $folder: String) { searchDocuments(query: $q, folder: $folder, limit: 10) { document { id } matchedInTitle matchedInContent score snippet } }";

    let multi: serde_json::Value =
        serde_json::from_str(&gql.execute(search_q, r#"{"q":"snyc engine"}"#, None)).unwrap();
    assert_eq!(
        multi["data"]["searchDocuments"].as_array().unwrap().len(),
        1
    );
    assert_eq!(multi["data"]["searchDocuments"][0]["document"]["id"], d1);

    let transposed: serde_json::Value =
        serde_json::from_str(&gql.execute(search_q, r#"{"q":"paln"}"#, None)).unwrap();
    let hits = transposed["data"]["searchDocuments"].as_array().unwrap();
    assert_eq!(hits.len(), 2);
    let d2_hit = hits
        .iter()
        .find(|hit| hit["document"]["id"] == d2)
        .expect("d2 hit");
    assert_eq!(d2_hit["matchedInTitle"], json!(true));
    assert_eq!(d2_hit["matchedInContent"], json!(true));
    assert!(d2_hit["snippet"].as_str().is_some());
    let d4_hit = hits
        .iter()
        .find(|hit| hit["document"]["id"] == d4)
        .expect("d4 body-only hit");
    assert_eq!(d4_hit["matchedInContent"], json!(true));

    let stale_title: serde_json::Value =
        serde_json::from_str(&gql.execute(search_q, r#"{"q":"roadmap"}"#, None)).unwrap();
    assert_eq!(
        stale_title["data"]["searchDocuments"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert_eq!(
        stale_title["data"]["searchDocuments"][0]["document"]["id"],
        d3
    );

    let escaped: serde_json::Value = serde_json::from_str(&gql.execute(
        search_q,
        &json!({"q": "escaped", "folder": folder}).to_string(),
        None,
    ))
    .unwrap();
    assert_eq!(
        escaped["data"]["searchDocuments"].as_array().unwrap().len(),
        1
    );
    assert_eq!(escaped["data"]["searchDocuments"][0]["document"]["id"], d4);
}

#[test]
fn search_supports_immutable_mention_group_and_reference_tag_markers() {
    let gql = LocalGraphql::new();
    let folder = "0194b1a0-0000-7000-8000-000000000901";
    let bob_id = "0194b1a0-0000-7000-8000-000000000301";
    let roadmap_id = "0194b1a0-0000-7000-8000-000000000310";
    let notes_id = "0194b1a0-0000-7000-8000-000000000311";
    let bob = planrs_api::UserId::parse(bob_id).unwrap();
    let roadmap = DocumentId::parse(roadmap_id).unwrap();

    {
        let mut db = gql.database.lock().unwrap();
        db.replace_users(vec![DirectoryUserInput {
            id: bob_id.to_string(),
            username: "robert".to_string(),
            groups: vec!["engineering".to_string(), "member".to_string()],
            first_name: Some("Robert".to_string()),
            last_name: None,
            avatar_url: None,
            deleted_at: None,
        }]);
        db.replace_groups(vec![
            GroupSummaryInput {
                name: "member".to_string(),
                builtin: true,
            },
            GroupSummaryInput {
                name: "engineering".to_string(),
                builtin: false,
            },
        ]);
    }
    gql.replace_documents(vec![
        DocumentInput {
            id: roadmap_id.to_string(),
            created_at: "2026-01-01T00:00:00Z".to_string(),
            updated_at: "2026-01-01T00:00:00Z".to_string(),
            deleted_at: None,
            deleted_by: None,
            properties: json!({
                "title": "2027 Strategy",
                "content_type": "page",
                "folder": folder
            })
            .to_string(),
        },
        DocumentInput {
            id: notes_id.to_string(),
            created_at: "2026-01-02T00:00:00Z".to_string(),
            updated_at: "2026-01-02T00:00:00Z".to_string(),
            deleted_at: None,
            deleted_by: None,
            properties: json!({
                "title": "Kickoff Notes",
                "content_type": "page",
                "folder": folder
            })
            .to_string(),
        },
    ])
    .unwrap();
    gql.replace_document_search_chunks(
        roadmap_id,
        "2027 Strategy",
        &BTreeMap::from([("body".to_string(), "Long term goals".to_string())]),
        true,
    )
    .unwrap();
    let body_with_markers = format!(
        "Ping {} and review {} soon",
        planrs_api::format_user_search_marker(bob),
        planrs_api::format_doc_search_marker(roadmap)
    );
    gql.replace_document_search_chunks(
        notes_id,
        "Kickoff Notes",
        &BTreeMap::from([("body".to_string(), body_with_markers)]),
        true,
    )
    .unwrap();

    let search_q = "query($q: String!) { searchDocuments(query: $q, limit: 10) { document { id } snippet matchedInContent } }";

    let mention_hit: serde_json::Value =
        serde_json::from_str(&gql.execute(search_q, r#"{"q":"@robert"}"#, None)).unwrap();
    assert_eq!(
        mention_hit["data"]["searchDocuments"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert_eq!(
        mention_hit["data"]["searchDocuments"][0]["document"]["id"],
        notes_id
    );
    assert_eq!(
        mention_hit["data"]["searchDocuments"][0]["snippet"],
        json!("Ping @robert and review #2027 Strategy soon")
    );

    let ref_hit: serde_json::Value =
        serde_json::from_str(&gql.execute(search_q, r##"{"q":"#strategy"}"##, None)).unwrap();
    assert_eq!(
        ref_hit["data"]["searchDocuments"].as_array().unwrap().len(),
        1
    );
    assert_eq!(
        ref_hit["data"]["searchDocuments"][0]["document"]["id"],
        notes_id
    );
    assert_eq!(
        ref_hit["data"]["searchDocuments"][0]["snippet"],
        json!("Ping @robert and review #2027 Strategy soon")
    );

    let plain_token_hit: serde_json::Value =
        serde_json::from_str(&gql.execute(search_q, r#"{"q":"robert"}"#, None)).unwrap();
    assert_eq!(
        plain_token_hit["data"]["searchDocuments"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert_eq!(
        plain_token_hit["data"]["searchDocuments"][0]["document"]["id"],
        notes_id
    );
}

#[test]
fn search_trigram_threshold_avoids_union_false_positives_on_multi_token_queries() {
    let mut index = search_index::LocalSearchIndex::default();
    index.mark_loaded();
    for i in 0..200u32 {
        let doc_id = format!("0194b1a0-0000-7000-8000-{i:012}");
        let body = if i == 42 {
            "Distributed sync engine architecture and offline state".to_string()
        } else {
            format!("Some section state {i} done pipeline entry end one notes")
        };
        index.replace_doc(
            doc_id,
            format!("Doc {i}"),
            &BTreeMap::from([("body".to_string(), body)]),
            true,
        );
    }

    let query = planrs_api::parse_document_search_query(Some("sync engine"))
        .unwrap()
        .unwrap();
    let candidates = index.candidates(&query, false);
    let mut matched_full = 0usize;
    for slot in 0..200u32 {
        if candidates.classify(slot) == Some(search_index::CandidateKind::Full) {
            matched_full += 1;
        }
    }
    assert_eq!(matched_full, 1);
    assert_eq!(
        candidates.classify(42),
        Some(search_index::CandidateKind::Full)
    );

    let fuzzy = planrs_api::parse_document_search_query(Some("snyc engnie"))
        .unwrap()
        .unwrap();
    let fuzzy_cands = index.candidates(&fuzzy, false);
    assert_eq!(
        fuzzy_cands.classify(42),
        Some(search_index::CandidateKind::Full)
    );
}

#[test]
fn search_fuzzy_and_marker_queries_preserve_full_recall_and_precision() {
    let mut gql = LocalGraphql::new();
    let alice = planrs_api::UserId::parse("0194b1a0-0000-7000-8000-00000000aa01").unwrap();
    let alice_id = alice.to_string();
    let alice_marker = planrs_api::format_user_search_marker(alice);
    {
        let mut db = gql.database.lock().unwrap();
        db.replace_users(vec![DirectoryUserInput {
            id: alice_id,
            username: "alice".to_string(),
            groups: vec!["member".to_string()],
            first_name: Some("Alice".to_string()),
            last_name: Some("Ng".to_string()),
            avatar_url: None,
            deleted_at: None,
        }]);
        db.replace_groups(vec![GroupSummaryInput {
            name: "member".to_string(),
            builtin: true,
        }]);
    }

    let alpha_id = "0194b1a0-0000-7000-8000-000000000001";
    let beta_id = "0194b1a0-0000-7000-8000-000000000002";
    let gamma_id = "0194b1a0-0000-7000-8000-000000000003";
    gql.execute(
        "mutation($docs: [DocumentInput!]!) { replaceDocuments(documents: $docs) }",
        &json!({
            "docs": [
                {
                    "id": alpha_id,
                    "createdAt": "2026-12-01T00:00:00Z",
                    "updatedAt": "2026-12-01T00:00:00Z",
                    "deletedAt": null,
                    "properties": json!({ "content_type": "page", "folder": "root", "title": "Alpha" }).to_string()
                },
                {
                    "id": beta_id,
                    "createdAt": "2026-12-01T00:00:01Z",
                    "updatedAt": "2026-12-01T00:00:01Z",
                    "deletedAt": null,
                    "properties": json!({ "content_type": "page", "folder": "root", "title": "Beta" }).to_string()
                }
            ]
        })
        .to_string(),
        None,
    );

    let search_titles = |gql: &mut LocalGraphql, q: &str| -> Vec<String> {
        let res: serde_json::Value = serde_json::from_str(&gql.execute(
            "query($q: String!) { searchDocuments(query: $q) { document { title } } }",
            &json!({ "q": q }).to_string(),
            None,
        ))
        .unwrap();
        res["data"]["searchDocuments"]
            .as_array()
            .unwrap()
            .iter()
            .map(|hit| hit["document"]["title"].as_str().unwrap().to_owned())
            .collect()
    };

    let cases: [(&str, &str, &str, &[&str]); 6] = [
        ("baler", "table", "tbale", &["Beta", "Alpha"]),
        ("waxless", "table", "taxle", &["Beta", "Alpha"]),
        ("suncoat", "sync", "sunc", &["Alpha", "Beta"]),
        ("cat", "cot", "cat", &["Alpha", "Beta"]),
        ("sync baler", "sync table", "sync tbale", &["Beta", "Alpha"]),
        (
            "balers",
            &format!("table {alice_marker}"),
            "tbale @alice",
            &["Beta"],
        ),
    ];

    for (alpha_body, beta_body, query, expected) in cases {
        gql.replace_document_search_chunks(
            alpha_id,
            "Alpha",
            &BTreeMap::from([("body".to_string(), alpha_body.to_string())]),
            true,
        )
        .unwrap();
        gql.replace_document_search_chunks(
            beta_id,
            "Beta",
            &BTreeMap::from([("body".to_string(), beta_body.to_string())]),
            true,
        )
        .unwrap();
        let got = search_titles(&mut gql, query);
        let expected_vec: Vec<String> = expected.iter().map(|s| (*s).to_owned()).collect();
        assert_eq!(got, expected_vec, "query={query}");
    }

    gql.upsert_document(DocumentInput {
        id: gamma_id.to_string(),
        created_at: "2026-12-01T00:00:02Z".to_string(),
        updated_at: "2026-12-01T00:00:02Z".to_string(),
        deleted_at: None,
        deleted_by: None,
        properties: json!({
            "content_type": "page",
            "folder": "root",
            "title": "Sync Eng"
        })
        .to_string(),
    })
    .unwrap();
    gql.replace_document_search_chunks(
        gamma_id,
        "Sync Eng",
        &BTreeMap::from([("body".to_string(), "notes".to_string())]),
        true,
    )
    .unwrap();
    assert_eq!(
        search_titles(&mut gql, "syg notes"),
        vec!["Sync Eng".to_string()]
    );
}

#[test]
fn stored_document_escaped_properties_and_fast_rfc3339_timestamps() {
    let gql = LocalGraphql::new();
    let folder_key = "0190a000-0000-7000-8000-0000000000f0";
    let doc_leap = "0190a000-0000-7000-8000-00000000aa01";
    let doc_offset = "0190A000-0000-7000-8000-00000000AA02";
    let doc_invalid_props = "0190a000-0000-7000-8000-00000000aa03";

    gql.replace_documents(vec![
        DocumentInput {
            id: doc_leap.to_string(),
            created_at: "2024-02-29T23:59:59.999999999Z".to_string(),
            updated_at: "2024-02-29T23:59:59.999999999Z".to_string(),
            deleted_at: None,
            deleted_by: None,
            properties: json!({
                "content_type": "page",
                "folder": folder_key,
                "title": "Quoted \"Spec\" \\ Path"
            })
            .to_string(),
        },
        DocumentInput {
            id: doc_offset.to_string(),
            created_at: "2026-06-01T12:30:00+02:00".to_string(),
            updated_at: "2026-06-01T12:30:00+02:00".to_string(),
            deleted_at: None,
            deleted_by: None,
            properties: json!({
                "content_type": "page",
                "folder": folder_key,
                "title": "Offset Timestamp"
            })
            .to_string(),
        },
        DocumentInput {
            id: doc_invalid_props.to_string(),
            created_at: "2025-02-29T00:00:00Z".to_string(),
            updated_at: "2025-02-29T00:00:00Z".to_string(),
            deleted_at: None,
            deleted_by: None,
            properties: "not-json".to_string(),
        },
    ])
    .unwrap();

    let raw_page = gql
        .query_documents_summary_json(
            Some(folder_key),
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
        .unwrap();
    let parsed: serde_json::Value = serde_json::from_str(&raw_page).unwrap();
    let ids: Vec<&str> = parsed["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|item| item["id"].as_str().unwrap())
        .collect();
    assert_eq!(ids, vec![doc_offset, doc_leap]);
    assert_eq!(
        parsed["items"][1]["properties"]["title"],
        "Quoted \"Spec\" \\ Path"
    );

    let invalid_summary: serde_json::Value = serde_json::from_str(
        &gql.document_summary_json(doc_invalid_props)
            .unwrap()
            .unwrap(),
    )
    .unwrap();
    assert_eq!(invalid_summary["properties"], json!({}));

    let snap = gql.snapshot().unwrap();
    let restored = LocalGraphql::restore(&snap).unwrap();
    let restored_doc = restored.document(doc_leap).unwrap().unwrap();
    assert_eq!(
        restored_doc.title.as_deref(),
        Some("Quoted \"Spec\" \\ Path")
    );
    let restored_upper = restored.document(doc_offset).unwrap().unwrap();
    assert_eq!(restored_upper.title.as_deref(), Some("Offset Timestamp"));
}

#[allow(clippy::too_many_arguments)]
fn unindexed_query_ids(
    db: &LocalDatabase,
    folder: Option<&str>,
    filter_json: &str,
    sort_by: &str,
    sort_dir: &str,
    group_by: &str,
    cursor: Option<&str>,
    limit: i32,
) -> (Vec<String>, Option<String>) {
    let group = planrs_api::CollectionFilterGroup::parse_json(filter_json).unwrap();
    let sort_by = planrs_api::DocumentSortBy::parse(Some(sort_by)).unwrap();
    let sort_dir = planrs_api::SortDirection::parse(Some(sort_dir), sort_by).unwrap();
    let group_by = planrs_api::DocumentGroupBy::parse(Some(group_by)).unwrap();
    let ordering = planrs_api::QueryOrdering::resolve(group_by, sort_by, sort_dir);
    let parsed_cursor =
        cursor.map(|raw| planrs_api::DocumentQueryCursor::parse(raw, ordering).unwrap());
    let limit_usize = usize::try_from(planrs_api::clamp_query_limit(Some(limit))).unwrap();
    let mut rows = Vec::new();
    for doc in db.all_documents() {
        if doc.deleted_at.is_some() {
            continue;
        }
        if doc.content_type.as_deref() != Some("page") {
            continue;
        }
        if doc.parent.as_deref().is_some_and(|p| !p.is_empty()) {
            continue;
        }
        let Some(doc_folder) = doc.folder.as_deref().filter(|f| !f.is_empty()) else {
            continue;
        };
        if let Some(expected_folder) = folder
            && doc_folder != expected_folder
        {
            continue;
        }
        let Ok(id) = DocumentId::parse(&doc.id) else {
            continue;
        };
        let created_at = chrono::DateTime::parse_from_rfc3339(&doc.created_at)
            .map_or(chrono::DateTime::<chrono::Utc>::UNIX_EPOCH, |dt| {
                dt.with_timezone(&chrono::Utc)
            });
        let updated_at = chrono::DateTime::parse_from_rfc3339(&doc.updated_at)
            .map_or(chrono::DateTime::<chrono::Utc>::UNIX_EPOCH, |dt| {
                dt.with_timezone(&chrono::Utc)
            });
        let props: serde_json::Value =
            serde_json::from_str(&doc.properties).unwrap_or_else(|_| json!({}));
        if !planrs_api::matches_collection_filter(&props, created_at, updated_at, &group) {
            continue;
        }
        if let Some(cur) = &parsed_cursor
            && !planrs_api::is_after_cursor(
                ordering,
                cur,
                id,
                created_at,
                updated_at,
                doc.title.as_deref(),
            )
        {
            continue;
        }
        rows.push((doc.id, id, created_at, updated_at, doc.title));
    }
    rows.sort_by(|left, right| {
        planrs_api::compare_documents(
            ordering,
            left.1,
            left.2,
            left.3,
            left.4.as_deref(),
            right.1,
            right.2,
            right.3,
            right.4.as_deref(),
        )
    });
    let has_more = rows.len() > limit_usize;
    rows.truncate(limit_usize);
    let next_cursor = has_more
        .then(|| {
            rows.last().map(|last| {
                planrs_api::cursor_for_document(ordering, last.1, last.2, last.3, last.4.as_deref())
                    .format()
            })
        })
        .flatten();
    (rows.into_iter().map(|r| r.0).collect(), next_cursor)
}

fn prop_test_doc(seq: u32, ts_day: u32, props: &serde_json::Value, deleted: bool) -> DocumentInput {
    let id = format!("01930000-0000-7000-8000-{seq:012x}");
    let day = (ts_day % 28) + 1;
    let hour = seq % 24;
    let min = (seq * 7) % 60;
    let created = format!("2026-03-{day:02}T{hour:02}:{min:02}:00Z");
    let updated = format!("2026-04-{day:02}T{hour:02}:{min:02}:00Z");
    DocumentInput {
        id,
        created_at: created,
        updated_at: updated.clone(),
        deleted_at: deleted.then_some(updated),
        deleted_by: deleted.then(|| "admin".to_string()),
        properties: props.to_string(),
    }
}

fn assert_query_matches_unindexed(
    db: &mut LocalDatabase,
    folder: Option<&str>,
    filter: &serde_json::Value,
    sort_by: &str,
    sort_dir: &str,
    group_by: &str,
    limit: i32,
) {
    let filter_json = filter.to_string();
    let mut cursor: Option<String> = None;
    loop {
        let page = db
            .query_documents(
                folder,
                Some(&filter_json),
                None,
                false,
                Some(sort_by),
                Some(sort_dir),
                Some(group_by),
                cursor.as_deref(),
                Some(limit),
            )
            .unwrap();
        let got_ids: Vec<String> = page.items.into_iter().map(|d| d.id).collect();
        let (expected_ids, expected_cursor) = unindexed_query_ids(
            db,
            folder,
            &filter_json,
            sort_by,
            sort_dir,
            group_by,
            cursor.as_deref(),
            limit,
        );
        assert_eq!(
            got_ids, expected_ids,
            "filter={filter_json} sort={sort_by}/{sort_dir} group={group_by} cursor={cursor:?}"
        );
        assert_eq!(
            page.next_cursor, expected_cursor,
            "cursor mismatch filter={filter_json}"
        );
        if page.next_cursor.is_none() {
            break;
        }
        cursor = page.next_cursor;
    }
}

#[test]
fn property_index_matches_unindexed_filter_semantics_and_edge_cases() {
    let folder_a = "0190a000-0000-7000-8000-000000000010";
    let folder_b = "0190a000-0000-7000-8000-000000000020";
    let mut db = LocalDatabase::new();
    let docs = vec![
        prop_test_doc(
            1,
            1,
            &json!({
                "content_type": "page",
                "folder": folder_a,
                "title": "Alpha",
                "Status": { "type": "string", "value": "" },
                "status": { "type": "string", "value": " Active " },
                "Priority": { "type": "integer", "value": 1 },
                "Done": { "type": "boolean", "value": true },
                "Tags": { "type": "list", "item_type": "string", "value": ["Q4", "Backend"] },
                "Due": { "type": "date", "value": "2026-12-13T12:00:00Z" },
                "Content_Type": "custom-page",
                "EmptyDict": { "type": "dict", "value": {} }
            }),
            false,
        ),
        prop_test_doc(
            2,
            2,
            &json!({
                "content_type": "page",
                "folder": folder_a,
                "title": "Beta",
                "status": "active",
                "Priority": { "type": "float", "value": 1.000_000_000_000_5 },
                "Done": false,
                "Tags": "q4",
                "Due": { "type": "date", "value": "2026-12-20" },
                "Owner": { "type": "user", "value": { "$user": "0190A000-0000-7000-8000-000000000099" } },
                "EmptyVal": null
            }),
            false,
        ),
        prop_test_doc(
            3,
            3,
            &json!({
                "content_type": "page",
                "folder": folder_b,
                "title": "Gamma",
                "status": "in progress",
                "Priority": { "type": "float", "value": -0.0 },
                "Tags": [1, true, { "$ref": "DOC-XYZ" }, { "lat": 10, "lng": 20 }],
                "Due": { "type": "date", "value": "2026-12-01" },
                "Mixed": { "type": "date", "value": "2026-01-01" }
            }),
            false,
        ),
        prop_test_doc(
            4,
            4,
            &json!({
                "content_type": "page",
                "folder": folder_a,
                "title": "Delta",
                "status": "archived",
                "Mixed": 2,
                "Huge": { "type": "float", "value": "1e400" },
                "BadCoords": { "type": "coordinates", "value": { "lat": null, "lng": null } },
                "Priority": "1",
                "Notes": "x".repeat(1200)
            }),
            false,
        ),
        prop_test_doc(
            5,
            5,
            &json!({
                "content_type": "page",
                "folder": folder_a,
                "title": "Epsilon",
                "status": "active",
                "Priority": 3,
                "Tags": ["q4", "wasm"],
                "Due": { "type": "date", "value": "2026-12-15" }
            }),
            true,
        ),
        prop_test_doc(
            6,
            6,
            &json!({
                "content_type": "table",
                "folder": folder_a,
                "title": "Table Doc",
                "status": "active",
                "Priority": 1,
                "Tags": ["q4"]
            }),
            false,
        ),
    ];
    db.replace_documents(docs);

    let filters = vec![
        json!({ "match": "all", "rules": [{ "property": "status", "operator": "equals", "value": "ACTIVE" }] }),
        json!({ "match": "all", "rules": [{ "property": "Status", "operator": "equals", "value": "  active  " }] }),
        json!({ "match": "all", "rules": [{ "property": "Priority", "operator": "equals", "value": "1" }] }),
        json!({ "match": "all", "rules": [{ "property": "Priority", "operator": "equals", "value": "1.0" }] }),
        json!({ "match": "all", "rules": [{ "property": "Priority", "operator": "equals", "value": "0" }] }),
        json!({ "match": "all", "rules": [{ "property": "Done", "operator": "equals", "value": " TRUE " }] }),
        json!({ "match": "all", "rules": [{ "property": "Done", "operator": "equals", "value": "false" }] }),
        json!({ "match": "all", "rules": [{ "property": "Tags", "operator": "includes", "value": "q4" }] }),
        json!({ "match": "all", "rules": [{ "property": "Tags", "operator": "includes", "value": "doc-xyz" }] }),
        json!({ "match": "all", "rules": [{ "property": "Tags", "operator": "includes", "value": "10, 20" }] }),
        json!({ "match": "all", "rules": [{ "property": "Tags", "operator": "includes", "value": "   " }] }),
        json!({ "match": "all", "rules": [{ "property": "Due", "operator": "equals", "value": "2026-12-13T12:00:00Z" }] }),
        json!({ "match": "all", "rules": [{ "property": "Due", "operator": "equals", "value": "2026-12-13t12:00:00z" }] }),
        json!({ "match": "all", "rules": [{ "property": "Due", "operator": "gte", "value": "2026-12-13T12:00:00Z" }] }),
        json!({ "match": "all", "rules": [{ "property": "Due", "operator": "lt", "value": "2026-12-20" }] }),
        json!({ "match": "all", "rules": [{ "property": "Mixed", "operator": "lte", "value": "3" }] }),
        json!({ "match": "all", "rules": [{ "property": "Mixed", "operator": "gte", "value": "2026-01-01" }] }),
        json!({ "match": "all", "rules": [{ "property": "Owner", "operator": "equals", "value": "0190a000-0000-7000-8000-000000000099" }] }),
        json!({ "match": "all", "rules": [{ "property": "Content_Type", "operator": "equals", "value": "custom-page" }] }),
        json!({ "match": "all", "rules": [{ "property": "EmptyVal", "operator": "exists" }] }),
        json!({ "match": "all", "rules": [{ "property": "EmptyVal", "operator": "is_not_empty" }] }),
        json!({ "match": "all", "rules": [{ "property": "EmptyDict", "operator": "exists" }] }),
        json!({ "match": "all", "rules": [{ "property": "EmptyDict", "operator": "is_not_empty" }] }),
        json!({ "match": "all", "rules": [{ "property": "Huge", "operator": "is_empty" }] }),
        json!({ "match": "all", "rules": [{ "property": "BadCoords", "operator": "is_empty" }] }),
        json!({ "match": "all", "rules": [{ "property": "status", "operator": "equals", "value": "" }] }),
        json!({ "match": "all", "rules": [{ "property": "status", "operator": "not_equals", "value": "active" }] }),
        json!({ "match": "all", "rules": [{ "property": "title", "operator": "contains", "value": "al" }] }),
        json!({ "match": "all", "rules": [{ "property": "folder", "operator": "equals", "value": folder_a }] }),
        json!({ "match": "all", "rules": [{ "property": "status", "operator": "equals", "value": "active" }, { "property": "Priority", "operator": "lte", "value": "2" }, { "property": "Tags", "operator": "includes", "value": "q4" }] }),
        json!({
            "match": "any",
            "rules": [
                { "property": "status", "operator": "equals", "value": "archived" },
                { "property": "Tags", "operator": "includes", "value": "backend" }
            ]
        }),
        json!({
            "match": "any",
            "rules": [
                { "property": "status", "operator": "equals", "value": "archived" },
                { "property": "title", "operator": "contains", "value": "beta" }
            ],
            "refine": [
                { "property": "Priority", "operator": "lte", "value": "2" }
            ]
        }),
        json!({
            "match": "any",
            "rules": [
                { "property": "status", "operator": "equals", "value": "active" },
                { "property": "status", "operator": "equals", "value": "in progress" }
            ],
            "refine": [
                { "property": "Due", "operator": "gte", "value": "2026-12-01" }
            ]
        }),
    ];

    for filter in &filters {
        assert_query_matches_unindexed(&mut db, None, filter, "updated_at", "desc", "none", 2);
        assert_query_matches_unindexed(
            &mut db,
            Some(folder_a),
            filter,
            "created_at",
            "asc",
            "none",
            1,
        );
        assert_query_matches_unindexed(&mut db, None, filter, "name", "asc", "name", 2);
    }

    let snap = db.snapshot().unwrap();
    let mut restored = LocalDatabase::from_snapshot(&snap).unwrap();
    assert_query_matches_unindexed(
        &mut restored,
        None,
        &json!({ "match": "all", "rules": [{ "property": "status", "operator": "equals", "value": "active" }, { "property": "Tags", "operator": "includes", "value": "q4" }] }),
        "updated_at",
        "desc",
        "none",
        10,
    );
}

#[test]
fn property_index_tracks_mutations_lifecycle_and_randomized_parity() {
    let folder_a = "0190a000-0000-7000-8000-000000000100";
    let folder_b = "0190a000-0000-7000-8000-000000000200";
    let statuses = ["active", "in progress", "done", "blocked", "archived"];
    let tags_pool = ["q4", "wasm", "perf", "docs", "infra"];

    let mut db = LocalDatabase::new();
    let mut initial = Vec::new();
    for i in 0..80u32 {
        let folder = if i % 2 == 0 { folder_a } else { folder_b };
        let status = statuses[(i as usize) % statuses.len()];
        let props = json!({
            "content_type": if i % 11 == 0 { "table" } else { "page" },
            "folder": folder,
            "title": format!("Doc {i}"),
            "status": status,
            "Priority": (i % 5) + 1,
            "Done": status == "done",
            "Tags": [tags_pool[(i as usize) % tags_pool.len()], tags_pool[((i as usize) + 2) % tags_pool.len()]],
            "Due": format!("2026-{:02}-{:02}", (i % 12) + 1, (i % 28) + 1),
        });
        initial.push(prop_test_doc(i + 1, i, &props, i % 9 == 0));
    }
    db.replace_documents(initial);

    let main_filter = json!({
        "match": "all",
        "rules": [
            { "property": "status", "operator": "equals", "value": "active" },
            { "property": "Priority", "operator": "lte", "value": "3" },
            { "property": "Tags", "operator": "includes", "value": "q4" }
        ]
    });
    assert_query_matches_unindexed(&mut db, None, &main_filter, "updated_at", "desc", "none", 5);

    let id_1 = "01930000-0000-7000-8000-000000000003";
    db.update_document_properties(
        id_1,
        &json!({ "status": "done", "Priority": 5, "Tags": ["docs"] }).to_string(),
    )
    .unwrap();
    let id_2 = "01930000-0000-7000-8000-000000000002";
    db.update_document_properties(
        id_2,
        &json!({ "status": "active", "Priority": 1, "Tags": ["q4", "wasm"], "title": "Renamed Two" }).to_string(),
    )
    .unwrap();
    let mut ts_only = db.document(id_2).unwrap();
    ts_only.updated_at = "2026-09-01T00:00:00Z".to_string();
    db.upsert_document(DocumentInput {
        id: ts_only.id,
        created_at: ts_only.created_at,
        updated_at: ts_only.updated_at,
        deleted_at: ts_only.deleted_at,
        deleted_by: ts_only.deleted_by,
        properties: ts_only.properties,
    });
    let mut trashed = db.document("01930000-0000-7000-8000-000000000006").unwrap();
    trashed.deleted_at = Some("2026-09-02T00:00:00Z".to_string());
    db.upsert_document(DocumentInput {
        id: trashed.id,
        created_at: trashed.created_at,
        updated_at: trashed.updated_at,
        deleted_at: trashed.deleted_at,
        deleted_by: Some("admin".to_string()),
        properties: trashed.properties,
    });
    let mut untrashed = db.document("01930000-0000-7000-8000-00000000000a").unwrap();
    untrashed.deleted_at = None;
    db.upsert_document(DocumentInput {
        id: untrashed.id,
        created_at: untrashed.created_at,
        updated_at: untrashed.updated_at,
        deleted_at: None,
        deleted_by: None,
        properties: untrashed.properties,
    });
    db.update_document_properties(
        "01930000-0000-7000-8000-00000000000b",
        &json!({ "content_type": "table" }).to_string(),
    )
    .unwrap();
    db.update_document_properties(
        "01930000-0000-7000-8000-00000000000c",
        &json!({ "content_type": "page" }).to_string(),
    )
    .unwrap();
    db.delete_document("01930000-0000-7000-8000-000000000010");
    let keep = HashSet::from([id_2.to_string()]);
    db.prune_caches(Some(&keep), &HashSet::new());
    db.clear_private_caches(true, &keep);

    for filter in [
        main_filter.clone(),
        json!({ "match": "all", "rules": [{ "property": "status", "operator": "equals", "value": "done" }] }),
        json!({ "match": "all", "rules": [{ "property": "Priority", "operator": "gt", "value": "2" }, { "property": "Due", "operator": "lte", "value": "2026-08-15" }] }),
        json!({ "match": "all", "rules": [{ "property": "Tags", "operator": "includes", "value": "wasm" }] }),
        json!({ "match": "any", "rules": [{ "property": "status", "operator": "equals", "value": "active" }, { "property": "Priority", "operator": "equals", "value": "5" }] }),
        json!({ "match": "all", "rules": [{ "property": "title", "operator": "contains", "value": "renamed" }] }),
    ] {
        assert_query_matches_unindexed(&mut db, None, &filter, "updated_at", "desc", "none", 4);
        assert_query_matches_unindexed(
            &mut db,
            Some(folder_a),
            &filter,
            "created_at",
            "desc",
            "none",
            4,
        );
        assert_query_matches_unindexed(&mut db, Some(folder_b), &filter, "name", "asc", "none", 4);
    }

    db.replace_documents(vec![prop_test_doc(
        200,
        10,
        &json!({
            "content_type": "page",
            "folder": folder_a,
            "title": "Fresh Doc",
            "status": "active",
            "Priority": 1,
            "Tags": ["q4"]
        }),
        false,
    )]);
    assert_query_matches_unindexed(
        &mut db,
        None,
        &main_filter,
        "updated_at",
        "desc",
        "none",
        10,
    );
}
