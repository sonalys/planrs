//! WebSocket awareness and presence relay tests.

use std::collections::BTreeMap;

use base64::{Engine, engine::general_purpose::STANDARD as BASE64};
use serde_json::{Value, json};
use yrs::{
    ClientID,
    sync::awareness::{AwarenessUpdate, AwarenessUpdateEntry},
    updates::{decoder::Decode, encoder::Encode},
};

use super::*;
use crate::controller::{
    events::{AwarenessEvent, subscribe_awareness},
    ws_session::process_ws_message,
};

#[tokio::test]
async fn websocket_awareness_updates_are_relayed() {
    let state = test_state();
    let document = state
        .dependencies
        .document_repository
        .create_document(&serde_json::json!({"content_type": "page"}))
        .await
        .unwrap();
    let mut receiver = subscribe_awareness(&state, document.id);

    let message = command(
        document.id,
        serde_json::json!({
            "type": "awareness",
            "update": "AQIDBA=="
        }),
    );
    process_ws_message(
        &state,
        "session",
        document.id,
        message,
        Some(UserId::new()),
        true,
    )
    .await
    .unwrap();
    let event = receiver.recv().await.unwrap();
    let AwarenessEvent::Update(frame) = event else {
        panic!("expected an awareness update");
    };
    // FR-WS-006: relayed as the raw bytes it arrived as.
    assert_eq!(
        decode_server_frame(&frame).unwrap(),
        [WsServerMessage::Awareness {
            document_id: document.id,
            update: bytes::Bytes::from_static(&[1, 2, 3, 4]),
        }]
    );

    let request = command(
        document.id,
        serde_json::json!({"type": "awareness_request"}),
    );
    process_ws_message(
        &state,
        "session",
        document.id,
        request,
        Some(UserId::new()),
        true,
    )
    .await
    .unwrap();
    let event = receiver.recv().await.unwrap();
    assert!(matches!(event, AwarenessEvent::Request));
}

#[tokio::test]
async fn read_only_subscribers_share_awareness_without_write_access() {
    let server = TestServer::start().await;
    let (viewer_id, viewer_token) = server.session("viewer", "member").await;
    let (editor_id, editor_token) = server.session("editor", "member").await;
    let page = server
        .document(json!({
            "content_type": "page",
            "folder": WORKSPACE_FOLDER,
            "title": "Shared page"
        }))
        .await;
    server
        .grant(
            &SubjectId::user(viewer_id),
            "document",
            &page.id.to_string(),
            "viewer",
        )
        .await;
    server
        .grant(
            &SubjectId::user(editor_id),
            "document",
            &page.id.to_string(),
            "editor",
        )
        .await;

    let mut viewer = server.connect(&viewer_token).await;
    consume_initial_access(&mut viewer).await;
    let subscribed = subscribe_outcome(
        &mut viewer,
        page.id,
        json!({"kind": "sections", "sections": ["title"]}),
    )
    .await;
    assert_eq!(subscribed["type"], json!("subscribed"));

    let mut editor = server.connect(&editor_token).await;
    consume_initial_access(&mut editor).await;
    let _initial_update = subscribe_stream(&mut editor, page.id).await;

    // The editor's selection reaches the read-only viewer even though the
    // viewer only has a section subscription.
    send_json(
        &mut editor,
        json!({
            "type": "awareness",
            "document_id": page.id,
            "update": "AQIDBA=="
        }),
    )
    .await;
    let awareness = next_text_of_type(&mut viewer, "awareness").await;
    assert_eq!(awareness["document_id"], json!(page.id));
    assert_eq!(awareness["update"], json!("AQIDBA=="));

    // A read-only viewer can ask for and publish its own awareness.
    send_json(
        &mut viewer,
        json!({"type": "awareness_request", "document_id": page.id}),
    )
    .await;
    let request = next_text_of_type(&mut editor, "awareness_request").await;
    assert_eq!(request["document_id"], json!(page.id));

    send_json(
        &mut viewer,
        json!({
            "type": "awareness",
            "document_id": page.id,
            "update": "BQYHCA=="
        }),
    )
    .await;
    let awareness = next_text_of_type(&mut editor, "awareness").await;
    assert_eq!(awareness["document_id"], json!(page.id));
    assert_eq!(awareness["update"], json!("BQYHCA=="));

    // Sharing presence must not accidentally grant content writes.
    send_json(
        &mut viewer,
        json!({
            "type": "set_section",
            "document_id": page.id,
            "operation": { "section": "title", "value": "Hacked" }
        }),
    )
    .await;
    assert_eq!(
        expect_error(&mut viewer).await["message"],
        json!("Forbidden")
    );

    // FR-COLLAB-018: without a stream or document subscription the update
    // is refused, and may be sent again once the client subscribes.
    send_binary_frame(&mut viewer, page.id, &[1, 2, 3]).await;
    let rejected = expect_update_rejected(&mut viewer).await;
    assert_eq!(rejected["message"], json!("No writable subscription"));
    assert_eq!(rejected["retry"], json!(true));
}

/// A base64 Yjs awareness update with `(client id, clock, JSON state)`
/// entries, as a browser sends it.
fn awareness_update(entries: &[(u64, u32, &str)]) -> String {
    let clients = entries
        .iter()
        .map(|&(client_id, clock, json)| {
            (
                ClientID::new(client_id),
                AwarenessUpdateEntry {
                    clock,
                    json: json.into(),
                },
            )
        })
        .collect();
    BASE64.encode(AwarenessUpdate { clients }.encode_v1())
}

/// The entries of a relayed awareness message, by client id.
fn awareness_entries(message: &Value) -> BTreeMap<u64, (u32, String)> {
    let bytes = BASE64.decode(message["update"].as_str().unwrap()).unwrap();
    AwarenessUpdate::decode_v1(&bytes)
        .unwrap()
        .clients
        .into_iter()
        .map(|(client_id, entry)| (client_id.get(), (entry.clock, entry.json.to_string())))
        .collect()
}

async fn send_awareness(socket: &mut ClientSocket, document_id: DocumentId, update: String) {
    send_json(
        socket,
        json!({ "type": "awareness", "document_id": document_id, "update": update }),
    )
    .await;
}

/// A page and two connections subscribed to it: the one that will leave and
/// the one that watches.
async fn awareness_pair(server: &TestServer) -> (DocumentId, String, ClientSocket, ClientSocket) {
    let (_editor_id, token) = server.session("editor", "admin").await;
    let page = server
        .document(json!({
            "content_type": "page",
            "folder": WORKSPACE_FOLDER,
            "title": "Shared page"
        }))
        .await;
    let mut leaving = server.connect(&token).await;
    consume_initial_access(&mut leaving).await;
    let _initial = subscribe_stream(&mut leaving, page.id).await;
    let mut watching = server.connect(&token).await;
    consume_initial_access(&mut watching).await;
    let _initial = subscribe_stream(&mut watching, page.id).await;
    (page.id, token, leaving, watching)
}

const ADA: &str = r#"{"user":{"name":"Ada"}}"#;

// FR-PRESENCE-016
#[tokio::test]
async fn closing_a_connection_removes_its_awareness_clients() {
    let server = TestServer::start().await;
    let (page_id, _token, mut leaving, mut watching) = awareness_pair(&server).await;

    send_awareness(&mut leaving, page_id, awareness_update(&[(42, 3, ADA)])).await;
    let published = next_text_of_type(&mut watching, "awareness").await;
    assert_eq!(
        awareness_entries(&published),
        BTreeMap::from([(42, (3, ADA.to_string()))])
    );

    leaving.close(None).await.unwrap();
    let removal = next_text_of_type(&mut watching, "awareness").await;
    assert_eq!(removal["document_id"], json!(page_id));
    assert_eq!(
        awareness_entries(&removal),
        BTreeMap::from([(42, (3, "null".to_string()))])
    );
    assert_eq!(server.state.awareness_owners.len(), 0);
}

// FR-PRESENCE-016
#[tokio::test]
async fn unsubscribing_removes_the_connections_awareness_clients() {
    let server = TestServer::start().await;
    let (page_id, _token, mut leaving, mut watching) = awareness_pair(&server).await;

    send_awareness(&mut leaving, page_id, awareness_update(&[(42, 3, ADA)])).await;
    next_text_of_type(&mut watching, "awareness").await;

    send_json(
        &mut leaving,
        json!({ "type": "unsubscribe", "document_id": page_id, "mode": { "kind": "stream" } }),
    )
    .await;
    let removal = next_text_of_type(&mut watching, "awareness").await;
    assert_eq!(removal["document_id"], json!(page_id));
    assert_eq!(
        awareness_entries(&removal),
        BTreeMap::from([(42, (3, "null".to_string()))])
    );
}

// FR-PRESENCE-016
#[tokio::test]
async fn a_client_that_moved_to_another_connection_keeps_its_presence() {
    let server = TestServer::start().await;
    let (page_id, token, mut leaving, mut watching) = awareness_pair(&server).await;

    // The old connection publishes client 42 and client 7.
    send_awareness(
        &mut leaving,
        page_id,
        awareness_update(&[(42, 3, ADA), (7, 1, "{}")]),
    )
    .await;
    next_text_of_type(&mut watching, "awareness").await;

    // The tab behind client 42 reconnects and publishes it again.
    let mut reconnected = server.connect(&token).await;
    consume_initial_access(&mut reconnected).await;
    let _initial = subscribe_stream(&mut reconnected, page_id).await;
    send_awareness(&mut reconnected, page_id, awareness_update(&[(42, 4, ADA)])).await;
    let moved = next_text_of_type(&mut watching, "awareness").await;
    assert_eq!(
        awareness_entries(&moved),
        BTreeMap::from([(42, (4, ADA.to_string()))])
    );

    // The old connection's close removes only the client it still owns.
    leaving.close(None).await.unwrap();
    let removal = next_text_of_type(&mut watching, "awareness").await;
    assert_eq!(
        awareness_entries(&removal),
        BTreeMap::from([(7, (1, "null".to_string()))])
    );

    // And nothing removes client 42 after that.
    send_awareness(
        &mut reconnected,
        page_id,
        awareness_update(&[(43, 1, "{}")]),
    )
    .await;
    let next = next_text_of_type(&mut watching, "awareness").await;
    assert_eq!(
        awareness_entries(&next),
        BTreeMap::from([(43, (1, "{}".to_string()))])
    );
}
