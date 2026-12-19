use axum::{Json, body::to_bytes, extract::State, http::StatusCode};
use planrs_api::{ListItemType, PropertySchemaEntry, PropertyType};
use planrs_crdt::{NewBlock, skim_property_schema_versions};
use serde_json::{Value, json};

use super::*;
use crate::{
    controller::{
        error::ServiceError,
        graphql::{GraphqlRequest, execute_graphql},
    },
    services::{
        documents::{
            clone_document_service, create_document_service, delete_document_service,
            restore_document_service, update_document_properties_service,
        },
        property_schemas::{
            get_folder_property_schema_service, set_folder_property_schema_service,
        },
    },
};

async fn graphql_call(
    state: &Arc<AppState>,
    user: Option<Extension<AuthenticatedUser>>,
    query: &str,
    variables: Option<Value>,
) -> Value {
    let response = execute_graphql(
        State(state.clone()),
        user,
        Json(GraphqlRequest {
            query: query.to_string(),
            variables,
            operation_name: None,
        }),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    serde_json::from_slice(&to_bytes(response.into_body(), usize::MAX).await.unwrap()).unwrap()
}

fn enum_entry(name: &str, options: &[&str]) -> PropertySchemaEntry {
    PropertySchemaEntry {
        name: name.to_string(),
        property_type: PropertyType::Enum,
        item_type: None,
        options: Some(options.iter().map(|s| (*s).to_string()).collect()),
        default_value: None,
    }
}

fn simple_entry(name: &str, property_type: PropertyType) -> PropertySchemaEntry {
    PropertySchemaEntry {
        name: name.to_string(),
        property_type,
        item_type: (property_type == PropertyType::List).then_some(ListItemType::String),
        options: None,
        default_value: None,
    }
}

#[tokio::test]
async fn workspace_and_child_schemas_enforce_inheritance_enums_and_mandatory_structural_properties()
{
    let state = test_state();
    grant_admin_relations(&state).await;
    let admin_id = UserId::new();
    let member_id = UserId::new();
    let admin = admin_principal(admin_id);
    let member = member_principal(member_id);
    let admin_ext = authenticated(admin_id, "admin", "admin");
    let member_ext = authenticated(member_id, "member", "member");

    let workspace_initial = get_folder_property_schema_service(&state, &admin, WORKSPACE_FOLDER)
        .await
        .unwrap();
    for structural_key in [
        "content_type",
        "folder",
        "parent",
        "title",
        "source",
        "path",
        "width",
    ] {
        assert!(
            workspace_initial
                .inherited_entries
                .iter()
                .any(|entry| entry.name == structural_key && entry.structural && entry.inherited),
            "expected structural property {structural_key} on workspace root"
        );
    }
    let width_schema = workspace_initial
        .inherited_entries
        .iter()
        .find(|entry| entry.name == "width")
        .unwrap();
    assert_eq!(width_schema.property_type, PropertyType::Enum);
    assert_eq!(
        width_schema.options.as_deref(),
        Some(&["thin".to_string(), "wide".to_string(), "full".to_string()][..])
    );
    assert_eq!(
        width_schema.default_value,
        Some(json!({ "type": "enum", "value": "thin" }))
    );

    let overwrite_structural = set_folder_property_schema_service(
        &state,
        &admin,
        WORKSPACE_FOLDER,
        vec![simple_entry("title", PropertyType::Integer)],
    )
    .await;
    assert!(overwrite_structural.is_err());

    let member_attempt = set_folder_property_schema_service(
        &state,
        &member,
        WORKSPACE_FOLDER,
        vec![simple_entry("Owner", PropertyType::String)],
    )
    .await;
    assert!(matches!(member_attempt, Err(ServiceError::Forbidden)));

    let ws_graphql = graphql_call(
        &state,
        admin_ext.clone(),
        "mutation($folderKey: String!, $entriesJson: String!) { setFolderPropertySchema(folderKey: $folderKey, entriesJson: $entriesJson) { folderKey version effectiveVersion ownEntriesJson inheritedEntriesJson } }",
        Some(json!({
            "folderKey": WORKSPACE_FOLDER,
            "entriesJson": serde_json::to_string(&vec![
                enum_entry("Status", &["todo", "doing", "done"]),
                simple_entry("Owner", PropertyType::String),
            ]).unwrap()
        })),
    )
    .await;
    assert!(
        ws_graphql["errors"].as_array().is_none_or(Vec::is_empty),
        "{ws_graphql}"
    );
    let ws_version: u64 = ws_graphql["data"]["setFolderPropertySchema"]["effectiveVersion"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap();
    assert!(ws_version >= 1);

    let child_override = set_folder_property_schema_service(
        &state,
        &admin,
        PROJECTS_FOLDER,
        vec![simple_entry("Status", PropertyType::String)],
    )
    .await;
    assert!(child_override.is_err());

    let child_override_structural = set_folder_property_schema_service(
        &state,
        &admin,
        PROJECTS_FOLDER,
        vec![simple_entry("folder", PropertyType::String)],
    )
    .await;
    assert!(child_override_structural.is_err());

    let child_extended = set_folder_property_schema_service(
        &state,
        &admin,
        PROJECTS_FOLDER,
        vec![PropertySchemaEntry {
            name: "Priority".to_string(),
            property_type: PropertyType::Integer,
            item_type: None,
            options: None,
            default_value: Some(json!({ "type": "integer", "value": 2 })),
        }],
    )
    .await
    .unwrap();
    assert_eq!(child_extended.own_entries.len(), 1);
    assert!(
        child_extended
            .inherited_entries
            .iter()
            .any(|e| e.name == "Status" && e.property_type == PropertyType::Enum)
    );
    assert!(
        child_extended
            .effective_entries
            .iter()
            .any(|e| e.name == "Priority" && !e.inherited)
    );

    let invalid_enum_create = create_document_service(
        &state,
        &admin,
        json!({
            "content_type": "page",
            "folder": PROJECTS_FOLDER,
            "title": "Bad Enum",
            "Status": { "type": "enum", "value": "invalid" }
        }),
    )
    .await;
    assert!(invalid_enum_create.is_err());

    let created = create_document_service(
        &state,
        &admin,
        json!({
            "content_type": "page",
            "folder": PROJECTS_FOLDER,
            "title": "Valid Page",
            "Status": { "type": "enum", "value": "doing" }
        }),
    )
    .await
    .unwrap();
    assert_eq!(
        created.properties.get("Status"),
        Some(&json!({ "type": "enum", "value": "doing" }))
    );
    assert_eq!(
        created.properties.get("Owner"),
        Some(&json!({ "type": "string", "value": "" }))
    );
    assert_eq!(
        created.properties.get("Priority"),
        Some(&json!({ "type": "integer", "value": 2 }))
    );

    let loaded = state
        .dependencies
        .document_repository
        .load_document(created.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        loaded
            .document()
            .property_schema_version_for(PROJECTS_FOLDER),
        child_extended.effective_version
    );

    let member_read = graphql_call(
        &state,
        member_ext.clone(),
        "{ folderPropertySchemas { folderKey version } }",
        None,
    )
    .await;
    assert!(
        member_read["errors"].as_array().is_none_or(Vec::is_empty),
        "{member_read}"
    );
    assert_eq!(
        member_read["data"]["folderPropertySchemas"]
            .as_array()
            .unwrap()
            .len(),
        1
    );

    state
        .dependencies
        .access_repository
        .set_relation(
            &SubjectId::user(member_id),
            "folder",
            PROJECTS_FOLDER,
            "viewer",
        )
        .await
        .unwrap();

    let member_read_after_grant = graphql_call(
        &state,
        member_ext,
        "{ folderPropertySchemas { folderKey version } }",
        None,
    )
    .await;
    assert!(
        member_read_after_grant["errors"]
            .as_array()
            .is_none_or(Vec::is_empty),
        "{member_read_after_grant}"
    );
    assert_eq!(
        member_read_after_grant["data"]["folderPropertySchemas"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
}

#[tokio::test]
async fn changing_folder_schema_requires_empty_folder_subtree_and_restoring_applies_new_schema() {
    let state = test_state();
    grant_admin_relations(&state).await;
    let admin = admin_principal(UserId::new());

    set_folder_property_schema_service(
        &state,
        &admin,
        PROJECTS_ARCHIVE_FOLDER,
        vec![
            simple_entry("Score", PropertyType::String),
            simple_entry("ArchiveNote", PropertyType::String),
        ],
    )
    .await
    .unwrap();

    set_folder_property_schema_service(
        &state,
        &admin,
        PROJECTS_FOLDER,
        vec![simple_entry("Score", PropertyType::Integer)],
    )
    .await
    .unwrap();

    let archive_after_parent_set =
        get_folder_property_schema_service(&state, &admin, PROJECTS_ARCHIVE_FOLDER)
            .await
            .unwrap();
    assert_eq!(
        archive_after_parent_set
            .own_entries
            .iter()
            .map(|e| e.name.as_str())
            .collect::<Vec<_>>(),
        vec!["ArchiveNote"]
    );

    let grandchild_page = create_document_service(
        &state,
        &admin,
        json!({
            "content_type": "page",
            "folder": PROJECTS_ARCHIVE_FOLDER,
            "title": "Grandchild Page",
            "Score": { "type": "integer", "value": 42 },
            "ArchiveNote": { "type": "string", "value": "Keep Me" }
        }),
    )
    .await
    .unwrap();

    let modify_non_empty_child = set_folder_property_schema_service(
        &state,
        &admin,
        PROJECTS_ARCHIVE_FOLDER,
        vec![simple_entry("Extra", PropertyType::Boolean)],
    )
    .await;
    assert!(matches!(
        modify_non_empty_child,
        Err(ServiceError::BadRequest(_))
    ));

    let modify_non_empty_parent = set_folder_property_schema_service(
        &state,
        &admin,
        PROJECTS_FOLDER,
        vec![simple_entry("Score", PropertyType::String)],
    )
    .await;
    assert!(matches!(
        modify_non_empty_parent,
        Err(ServiceError::BadRequest(_))
    ));

    delete_document_service(&state, &admin, grandchild_page.id)
        .await
        .unwrap();

    set_folder_property_schema_service(
        &state,
        &admin,
        PROJECTS_FOLDER,
        vec![
            simple_entry("Score", PropertyType::String),
            enum_entry("Stage", &["alpha", "beta"]),
        ],
    )
    .await
    .unwrap();

    let restored = restore_document_service(&state, &admin, grandchild_page.id)
        .await
        .unwrap();
    assert_eq!(
        restored.properties.get("Score"),
        Some(&json!({ "type": "string", "value": "" }))
    );
    assert_eq!(
        restored.properties.get("Stage"),
        Some(&json!({ "type": "enum", "value": "alpha" }))
    );
    assert_eq!(
        restored.properties.get("ArchiveNote"),
        Some(&json!({ "type": "string", "value": "Keep Me" }))
    );
}

#[tokio::test]
async fn moving_document_into_folder_requires_write_access_to_both_and_applies_schema() {
    let server = TestServer::start().await;
    let (admin_id, admin_token) = server.session("admin", "admin").await;
    let admin = admin_principal(admin_id);
    let (alice_id, _alice_token) = server.session("alice", "member").await;
    let alice = member_principal(alice_id);

    let target_schema = set_folder_property_schema_service(
        &server.state,
        &admin,
        PROJECTS_FOLDER,
        vec![
            simple_entry("KeepText", PropertyType::String),
            simple_entry("Score", PropertyType::Integer),
            enum_entry("Stage", &["a", "c"]),
            simple_entry("Done", PropertyType::Boolean),
        ],
    )
    .await
    .unwrap();

    let page = create_document_service(
        &server.state,
        &admin,
        json!({
            "content_type": "page",
            "folder": RESOURCES_FOLDER,
            "title": "Movable Page",
            "KeepText": { "type": "string", "value": "Preserve Me" },
            "Score": { "type": "string", "value": "wrong-type" },
            "Stage": { "type": "enum", "value": "b" }
        }),
    )
    .await
    .unwrap();

    let alice_subject = SubjectId::user(alice_id);
    server
        .grant(&alice_subject, "folder", RESOURCES_FOLDER, "editor")
        .await;
    server
        .grant(&alice_subject, "folder", PROJECTS_FOLDER, "viewer")
        .await;

    let move_without_folder_write = update_document_properties_service(
        &server.state,
        &alice,
        page.id,
        json!({ "folder": PROJECTS_FOLDER }),
    )
    .await;
    assert!(matches!(
        move_without_folder_write,
        Err(ServiceError::Forbidden)
    ));

    server
        .grant(&alice_subject, "folder", RESOURCES_FOLDER, "viewer")
        .await;
    server
        .grant(&alice_subject, "folder", PROJECTS_FOLDER, "editor")
        .await;
    alice.invalidate_relations();

    let move_without_doc_write = update_document_properties_service(
        &server.state,
        &alice,
        page.id,
        json!({ "folder": PROJECTS_FOLDER }),
    )
    .await;
    assert!(matches!(
        move_without_doc_write,
        Err(ServiceError::Forbidden)
    ));

    server
        .grant(&alice_subject, "folder", RESOURCES_FOLDER, "editor")
        .await;
    alice.invalidate_relations();

    let mut ws = server.connect(&admin_token).await;
    consume_initial_access(&mut ws).await;
    let _initial = subscribe_stream(&mut ws, page.id).await;

    let moved = update_document_properties_service(
        &server.state,
        &alice,
        page.id,
        json!({ "folder": PROJECTS_FOLDER }),
    )
    .await
    .unwrap();

    assert_eq!(
        moved.properties.get("KeepText"),
        Some(&json!({ "type": "string", "value": "Preserve Me" }))
    );
    assert_eq!(
        moved.properties.get("Score"),
        Some(&json!({ "type": "integer", "value": null }))
    );
    assert_eq!(
        moved.properties.get("Stage"),
        Some(&json!({ "type": "enum", "value": "a" }))
    );
    assert_eq!(
        moved.properties.get("Done"),
        Some(&json!({ "type": "boolean", "value": false }))
    );

    let mut broadcast_update = None;
    for _ in 0..5 {
        for message in next_frame(&mut ws).await {
            if let WsServerMessage::Update {
                document_id,
                payload,
                ..
            } = message
                && document_id == page.id
            {
                broadcast_update = Some(payload);
                break;
            }
        }
        if broadcast_update.is_some() {
            break;
        }
    }
    let broadcast_update = broadcast_update.expect("expected schema reconciliation broadcast");
    let skimmed = skim_property_schema_versions(&broadcast_update).unwrap();
    assert!(
        skimmed
            .iter()
            .any(|(folder, version)| folder == PROJECTS_FOLDER
                && *version >= target_schema.effective_version),
        "expected paired folder version in move broadcast update, got {skimmed:?}"
    );
}

#[tokio::test]
async fn websocket_crdt_updates_enforce_inherited_and_enum_schemas_and_pair_version() {
    let server = TestServer::start().await;
    let (admin_id, admin_token) = server.session("admin", "admin").await;
    let admin = admin_principal(admin_id);

    let schema = set_folder_property_schema_service(
        &server.state,
        &admin,
        WORKSPACE_FOLDER,
        vec![enum_entry("Status", &["open", "closed"])],
    )
    .await
    .unwrap();

    let page = create_document_service(
        &server.state,
        &admin,
        json!({
            "content_type": "page",
            "folder": PROJECTS_FOLDER,
            "title": "WS Page"
        }),
    )
    .await
    .unwrap();
    assert_eq!(
        page.properties.get("Status"),
        Some(&json!({ "type": "enum", "value": "open" }))
    );

    let mut ws = server.connect(&admin_token).await;
    consume_initial_access(&mut ws).await;
    let initial_frame = subscribe_stream(&mut ws, page.id).await;
    let initial = &initial_frame[16..];

    let mut client = crate::crdt::CrdtDocument::new();
    client.declare_page(&page.id.to_string()).unwrap();
    client.apply_update(initial).unwrap();
    assert_eq!(
        client.property_schema_version_for(PROJECTS_FOLDER),
        schema.effective_version
    );
    let status_id = client
        .properties_by_id()
        .unwrap()
        .into_iter()
        .find(|prop| prop.name == "Status")
        .unwrap()
        .id;

    let mut delete_client = crate::crdt::CrdtDocument::new();
    delete_client.declare_page(&page.id.to_string()).unwrap();
    delete_client.apply_update(initial).unwrap();
    let before = delete_client.state_vector();
    delete_client.remove_property_by_id(&status_id).unwrap();
    let delete_update = delete_client.encode_state_since(&before);
    send_update(&mut ws, page.id, &delete_update).await;
    let rejected = expect_update_rejected(&mut ws).await;
    assert_eq!(rejected["retry"], json!(false));

    let mut wrong_enum_client = crate::crdt::CrdtDocument::new();
    wrong_enum_client
        .declare_page(&page.id.to_string())
        .unwrap();
    wrong_enum_client.apply_update(initial).unwrap();
    let before = wrong_enum_client.state_vector();
    wrong_enum_client
        .set_property_value(&status_id, &json!({ "type": "enum", "value": "pending" }))
        .unwrap();
    let wrong_enum_update = wrong_enum_client.encode_state_since(&before);
    send_update(&mut ws, page.id, &wrong_enum_update).await;
    let rejected = expect_update_rejected(&mut ws).await;
    assert_eq!(rejected["retry"], json!(false));

    let mut valid_client = crate::crdt::CrdtDocument::new();
    valid_client.declare_page(&page.id.to_string()).unwrap();
    valid_client.apply_update(initial).unwrap();
    valid_client.set_property_schema_context(Some(PROJECTS_FOLDER), schema.effective_version + 1);
    let before = valid_client.state_vector();
    valid_client
        .set_property_value(&status_id, &json!({ "type": "enum", "value": "closed" }))
        .unwrap();
    let valid_update = valid_client.encode_state_since(&before);
    assert_eq!(
        skim_property_schema_versions(&valid_update).unwrap(),
        vec![(PROJECTS_FOLDER.to_string(), schema.effective_version + 1)]
    );
    send_update(&mut ws, page.id, &valid_update).await;
    let answer = next_update_answer(&mut ws).await;
    assert_eq!(answer["type"], json!("update_ack"), "{answer}");

    let stored = server
        .state
        .dependencies
        .document_repository
        .load_document(page.id)
        .await
        .unwrap()
        .unwrap()
        .document()
        .get_properties()
        .unwrap();
    assert_eq!(
        stored.get("Status"),
        Some(&json!({ "type": "enum", "value": "closed" }))
    );

    let cloned = clone_document_service(
        &server.state,
        &admin,
        page.id,
        json!({ "folder": RESOURCES_FOLDER }),
    )
    .await
    .unwrap();
    assert_eq!(
        cloned.properties.get("Status"),
        Some(&json!({ "type": "enum", "value": "closed" }))
    );
}

#[tokio::test]
async fn moving_folder_in_workspace_index_rejects_own_schema_and_incompatible_non_empty_moves() {
    let server = TestServer::start().await;
    let (admin_id, admin_token) = server.session("admin", "admin").await;
    let admin = admin_principal(admin_id);

    let index_doc = create_document_service(
        &server.state,
        &admin,
        json!({
            "content_type": "workspace-index",
            "title": "planrs"
        }),
    )
    .await
    .unwrap();

    let ws_block = DocumentId::new().to_string();
    let projects_block = DocumentId::new().to_string();
    let resources_block = DocumentId::new().to_string();
    let empty_block = DocumentId::new().to_string();
    let empty_leaf = DocumentId::new().to_string();
    let empty_folder_key = format!("{WORKSPACE_FOLDER}/{empty_leaf}");
    let rebased_empty_key = format!("{PROJECTS_FOLDER}/{empty_leaf}");

    let mut seed_client = crate::crdt::CrdtDocument::new();
    seed_client
        .add_blocks(&[
            NewBlock {
                block: json!({
                    "id": ws_block,
                    "type": "folder",
                    "name": "Workspace",
                    "filter": { "folder": WORKSPACE_FOLDER }
                }),
                parent: None,
                before: None,
                label: None,
            },
            NewBlock {
                block: json!({
                    "id": projects_block,
                    "type": "folder",
                    "name": "Projects",
                    "filter": { "folder": PROJECTS_FOLDER }
                }),
                parent: Some(ws_block.clone()),
                before: None,
                label: None,
            },
            NewBlock {
                block: json!({
                    "id": resources_block,
                    "type": "folder",
                    "name": "Resources",
                    "filter": { "folder": RESOURCES_FOLDER }
                }),
                parent: Some(ws_block.clone()),
                before: None,
                label: None,
            },
            NewBlock {
                block: json!({
                    "id": empty_block,
                    "type": "folder",
                    "name": "Scratch",
                    "filter": { "folder": empty_folder_key }
                }),
                parent: Some(ws_block.clone()),
                before: None,
                label: None,
            },
        ])
        .unwrap();

    let mut ws = server.connect(&admin_token).await;
    consume_initial_access(&mut ws).await;
    let _initial = subscribe_stream(&mut ws, index_doc.id).await;
    send_update(&mut ws, index_doc.id, &seed_client.encode_state()).await;
    let seeded_ack = next_update_answer(&mut ws).await;
    assert_eq!(seeded_ack["type"], json!("update_ack"), "{seeded_ack}");

    set_folder_property_schema_service(
        &server.state,
        &admin,
        PROJECTS_FOLDER,
        vec![enum_entry("Status", &["todo", "done"])],
    )
    .await
    .unwrap();

    create_document_service(
        &server.state,
        &admin,
        json!({
            "content_type": "page",
            "folder": RESOURCES_FOLDER,
            "title": "Existing Resource"
        }),
    )
    .await
    .unwrap();

    let current_state = server
        .state
        .dependencies
        .document_repository
        .load_document(index_doc.id)
        .await
        .unwrap()
        .unwrap()
        .document()
        .encode_state();

    let mut move_own_schema_client = crate::crdt::CrdtDocument::new();
    move_own_schema_client.apply_update(&current_state).unwrap();
    let sv = move_own_schema_client.state_vector();
    move_own_schema_client
        .move_blocks(
            std::slice::from_ref(&projects_block),
            Some(&resources_block),
            None,
        )
        .unwrap();
    send_update(
        &mut ws,
        index_doc.id,
        &move_own_schema_client.encode_state_since(&sv),
    )
    .await;
    let rejected_own = expect_update_rejected(&mut ws).await;
    assert_eq!(rejected_own["retry"], json!(false));

    let mut move_non_empty_client = crate::crdt::CrdtDocument::new();
    move_non_empty_client.apply_update(&current_state).unwrap();
    let sv = move_non_empty_client.state_vector();
    move_non_empty_client
        .move_blocks(
            std::slice::from_ref(&resources_block),
            Some(&projects_block),
            None,
        )
        .unwrap();
    send_update(
        &mut ws,
        index_doc.id,
        &move_non_empty_client.encode_state_since(&sv),
    )
    .await;
    let rejected_non_empty = expect_update_rejected(&mut ws).await;
    assert_eq!(rejected_non_empty["retry"], json!(false));

    let mut reorder_same_parent_client = crate::crdt::CrdtDocument::new();
    reorder_same_parent_client
        .apply_update(&current_state)
        .unwrap();
    let sv = reorder_same_parent_client.state_vector();
    reorder_same_parent_client
        .move_blocks(
            std::slice::from_ref(&resources_block),
            Some(&ws_block),
            Some(&projects_block),
        )
        .unwrap();
    send_update(
        &mut ws,
        index_doc.id,
        &reorder_same_parent_client.encode_state_since(&sv),
    )
    .await;
    let reorder_ack = next_update_answer(&mut ws).await;
    assert_eq!(reorder_ack["type"], json!("update_ack"), "{reorder_ack}");

    let current_state = server
        .state
        .dependencies
        .document_repository
        .load_document(index_doc.id)
        .await
        .unwrap()
        .unwrap()
        .document()
        .encode_state();
    let mut move_empty_client = crate::crdt::CrdtDocument::new();
    move_empty_client.apply_update(&current_state).unwrap();
    let sv = move_empty_client.state_vector();
    move_empty_client
        .move_blocks(
            std::slice::from_ref(&empty_block),
            Some(&projects_block),
            None,
        )
        .unwrap();
    move_empty_client
        .patch_block(
            &empty_block,
            &json!({ "filter": { "folder": rebased_empty_key } }),
        )
        .unwrap();
    send_update(
        &mut ws,
        index_doc.id,
        &move_empty_client.encode_state_since(&sv),
    )
    .await;
    let empty_ack = next_update_answer(&mut ws).await;
    assert_eq!(empty_ack["type"], json!("update_ack"), "{empty_ack}");

    set_folder_property_schema_service(
        &server.state,
        &admin,
        &rebased_empty_key,
        vec![simple_entry("Tag", PropertyType::String)],
    )
    .await
    .unwrap();
    let schemas_before = server
        .state
        .dependencies
        .document_repository
        .list_folder_property_schemas()
        .await
        .unwrap();
    assert!(
        schemas_before
            .iter()
            .any(|record| record.folder_key == rebased_empty_key)
    );

    let current_state = server
        .state
        .dependencies
        .document_repository
        .load_document(index_doc.id)
        .await
        .unwrap()
        .unwrap()
        .document()
        .encode_state();
    let mut delete_folder_client = crate::crdt::CrdtDocument::new();
    delete_folder_client.apply_update(&current_state).unwrap();
    let sv = delete_folder_client.state_vector();
    delete_folder_client
        .remove_blocks(std::slice::from_ref(&empty_block))
        .unwrap();
    send_update(
        &mut ws,
        index_doc.id,
        &delete_folder_client.encode_state_since(&sv),
    )
    .await;
    let delete_ack = next_update_answer(&mut ws).await;
    assert_eq!(delete_ack["type"], json!("update_ack"), "{delete_ack}");

    let schemas_after = server
        .state
        .dependencies
        .document_repository
        .list_folder_property_schemas()
        .await
        .unwrap();
    assert!(
        !schemas_after
            .iter()
            .any(|record| record.folder_key == rebased_empty_key)
    );
    assert!(
        schemas_after
            .iter()
            .any(|record| record.folder_key == PROJECTS_FOLDER)
    );
}
