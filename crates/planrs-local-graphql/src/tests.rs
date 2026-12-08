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

    let upsert_folders = execute(
        "mutation($relations: [RelationInput!]!) { upsertRelations(relations: $relations) }",
        &json!({
            "relations": [
                {
                    "subjectId": "user-1",
                    "objectType": "folder",
                    "objectId": "folder-a",
                    "relation": "viewer"
                },
                {
                    "subjectId": "user-2",
                    "objectType": "folder",
                    "objectId": "folder-b",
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
        &json!({ "keys": ["folder-a", "folder-b"] }).to_string(),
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
