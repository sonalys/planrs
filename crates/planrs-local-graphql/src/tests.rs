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
