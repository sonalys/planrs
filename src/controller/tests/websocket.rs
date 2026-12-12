//! WebSocket CRDT sync, commands, chunk reassembly, and update acknowledgement tests.

use std::collections::BTreeMap;

use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio_tungstenite::tungstenite::Message as ClientMessage;
use yrs::updates::decoder::Decode;

use super::*;
use crate::{
    controller::{
        error::{HandlerError, INTERNAL_ERROR_MESSAGE},
        events::{
            HubEvent, access_document_key, publish_update, subscribe_access_events,
            subscribe_awareness, subscribe_updates,
        },
        router::with_web_dir,
        ws_protocol::{
            UpdateAssembler, UpdateRefusal, WsReply, WsSubscriptionMode, assemble_update,
            ends_update,
        },
        ws_session::{
            Subscription, initial_section_values, persist_update, process_ws_message,
            spawn_subscription_task,
        },
    },
    crdt::CrdtDocument,
    ports::repository::{DocumentUpdate, RepositoryError},
};

/// The 16-byte document id that starts a test's binary message.
const DOCUMENT_ID_BYTES: usize = 16;

// FR-COLLAB-017
#[tokio::test]
async fn a_subscription_relays_only_updates_after_its_first_state() {
    let state = test_state();
    let document_id = DocumentId::new();
    let (events_tx, mut events) = tokio::sync::mpsc::channel(8);
    // The subscriber listens first, then reads a state that holds every
    // update up to 5.
    let task = spawn_subscription_task(
        events_tx,
        document_id,
        WsSubscriptionMode::Stream,
        5,
        subscribe_updates(&state, document_id),
        subscribe_awareness(&state, document_id),
        subscribe_access_events(&state, access_document_key(document_id)),
    );
    for id in [4, 5, 6] {
        publish_update(
            &state,
            document_id,
            DocumentUpdate {
                id,
                actor_id: UserId::new(),
                created_at: chrono::Utc::now(),
                update: Vec::new(),
                section_changes: Vec::new(),
            },
        );
    }
    let Some(HubEvent::Update { event, .. }) = events.recv().await else {
        panic!("an update is relayed");
    };
    assert_eq!(event.id, 6);
    task.abort();
}

// FR-COLLAB-017
#[tokio::test]
async fn a_resync_moves_the_point_a_subscription_relays_from() {
    let mut subscription = Subscription::for_test(5);
    assert!(subscription.already_holds(5));
    assert!(!subscription.already_holds(6));
    // A resync sent the state through 10; updates the relay queued while it
    // lagged are older and are skipped.
    subscription.holds_through(10);
    for queued in 6..=10 {
        assert!(subscription.already_holds(queued));
    }
    assert!(!subscription.already_holds(11));
    // An older resync never lowers it.
    subscription.holds_through(8);
    assert!(subscription.already_holds(10));
}

async fn document_snapshot(
    documents: &InMemoryDocumentRepository,
    document_id: DocumentId,
) -> crate::crdt::CrdtSnapshot {
    documents
        .load_document(document_id)
        .await
        .unwrap()
        .unwrap()
        .document()
        .snapshot()
        .unwrap()
}

fn text_with_reference(section_id: &str, target_id: &str, label: &str) -> Value {
    json!({
        "id": section_id,
        "type": "text",
        "value": format!(
            "<p>See <span data-doc-ref=\"{target_id}\" data-doc-property=\"title\" class=\"document-reference\">{label}</span></p>"
        )
    })
}

// Requirement: after a binary update is persisted, the sending socket
// receives `{"type":"update_ack","document_id":...,"id":<event-id>}` so
// clients can clear queued offline updates; an update that was not stored
// gets `update_rejected` (FR-COLLAB-018). Invalid commands are returned as
// `{"type":"error","document_id":...,"message":"..."}`.
#[tokio::test]
async fn websocket_commands_are_persisted_as_incremental_updates() {
    let state = test_state();
    let document = state
        .dependencies
        .document_repository
        .create_document(&serde_json::json!({"content_type": "page"}))
        .await
        .unwrap();

    let request = serde_json::json!({
        "type": "define_shape",
        "name": "note",
        "sections": { "title": "string" }
    });
    {
        let message = command(document.id, request);
        assert!(matches!(
            process_ws_message(
                &state,
                "session",
                document.id,
                message,
                Some(UserId::new()),
                true
            )
            .await,
            Ok(WsReply::BroadcastUpdate)
        ));
    }

    let message = command(
        document.id,
        serde_json::json!({
            "type": "set_section",
            "operation": {
                "section": "title",
                "value": "hello"
            }
        }),
    );
    assert!(matches!(
        process_ws_message(
            &state,
            "session",
            document.id,
            message,
            Some(UserId::new()),
            true
        )
        .await,
        Ok(WsReply::BroadcastUpdate)
    ));

    let message = command(
        document.id,
        serde_json::json!({
            "type": "get_section",
            "section": "title"
        }),
    );
    let Ok(WsReply::Direct(WsServerMessage::Section { value, .. })) = process_ws_message(
        &state,
        "session",
        document.id,
        message,
        Some(UserId::new()),
        true,
    )
    .await
    else {
        panic!("expected a section response");
    };
    assert_eq!(value, Some(serde_json::json!("hello")));
    assert_eq!(
        state
            .dependencies
            .document_repository
            .list_updates(document.id, None, 10)
            .await
            .unwrap()
            .unwrap()
            .len(),
        2
    );
}

// Requirement: FR-COLLAB-011 — re-subscribing to the same document and
// mode on one transport still acknowledges the subscription and replays
// the current state. A logical socket may re-subscribe after closing a
// previous one before the server processes its unsubscribe.
#[tokio::test]
async fn websocket_duplicate_stream_subscribe_replays_initial_state() {
    let server = TestServer::start().await;
    let (_editor_id, token) = server.session("editor", "admin").await;
    let page = server
        .document(json!({
            "content_type": "page",
            "folder": WORKSPACE_FOLDER,
            "title": "Repeated subscription"
        }))
        .await;
    let mut socket = server.connect(&token).await;
    consume_initial_access(&mut socket).await;

    let first = subscribe_stream(&mut socket, page.id).await;
    assert!(!first.is_empty(), "first subscription state");

    let second = subscribe_stream(&mut socket, page.id).await;
    assert_eq!(
        second, first,
        "a duplicate subscription must replay the full current state"
    );
}

// Requirement: FR-COLLAB-007 — a `document` subscription event carries the
// actor and server timestamp of the persisted update it announces.
#[tokio::test]
async fn websocket_document_events_carry_actor_and_timestamp() {
    let server = TestServer::start().await;
    let (editor_id, editor_token) = server.session("editor", "admin").await;
    let page = server
        .document(json!({
            "content_type": "page",
            "folder": WORKSPACE_FOLDER,
            "title": "Activity"
        }))
        .await;
    let mut socket = server.connect(&editor_token).await;
    consume_initial_access(&mut socket).await;
    let subscribed = subscribe_outcome(&mut socket, page.id, json!({"kind": "document"})).await;
    assert_eq!(subscribed["type"], json!("subscribed"));
    let _initial = receive_binary(&mut socket).await;

    send_json(
        &mut socket,
        json!({
            "type": "define_shape",
            "document_id": page.id,
            "name": "page",
            "sections": { "title": "string" }
        }),
    )
    .await;
    let _shape_event = next_text_of_type(&mut socket, "document_event").await;
    let _shape_update = receive_binary(&mut socket).await;

    send_json(
        &mut socket,
        json!({
            "type": "set_section",
            "document_id": page.id,
            "operation": { "section": "title", "value": "Changed" }
        }),
    )
    .await;

    let event = next_text_of_type(&mut socket, "document_event").await;
    assert_eq!(event["document_id"], json!(page.id));
    assert_eq!(event["actor_id"], json!(editor_id.to_string()));
    assert_eq!(event["resync"], json!(false));
    let created_at = event["created_at"].as_str().expect("event timestamp");
    assert!(
        chrono::DateTime::parse_from_rfc3339(created_at).is_ok(),
        "{created_at}"
    );
    assert!(!receive_binary(&mut socket).await.is_empty());
}

// NFR-RELIABILITY-018: section commands sent over the WebSocket are made on
// the repository's own copy of the document, so two of them are stored under
// one CRDT client; a subscriber still receives each change.
#[tokio::test]
async fn websocket_section_commands_are_stored_under_one_crdt_client() {
    let server = TestServer::start().await;
    let (_, editor_token) = server.session("editor", "admin").await;
    let page = server
        .document(json!({
            "content_type": "page",
            "folder": WORKSPACE_FOLDER,
            "title": "Clients"
        }))
        .await;
    let mut editor = server.connect(&editor_token).await;
    consume_initial_access(&mut editor).await;
    let subscribed = subscribe_outcome(&mut editor, page.id, json!({"kind": "document"})).await;
    assert_eq!(subscribed["type"], json!("subscribed"));
    let _initial = receive_binary(&mut editor).await;
    send_json(
        &mut editor,
        json!({
            "type": "define_shape",
            "document_id": page.id,
            "name": "page",
            "sections": { "title": "string" }
        }),
    )
    .await;
    let _shape_event = next_text_of_type(&mut editor, "document_event").await;
    let _shape_update = receive_binary(&mut editor).await;

    let mut watcher = server.connect(&editor_token).await;
    consume_initial_access(&mut watcher).await;
    let subscribed = subscribe_outcome(
        &mut watcher,
        page.id,
        json!({"kind": "sections", "sections": ["title"]}),
    )
    .await;
    assert_eq!(subscribed["type"], json!("subscribed"));
    let initial = next_text_of_type(&mut watcher, "section_event").await;
    assert_eq!(initial["section"], json!("title"));

    for title in ["One", "Two"] {
        send_json(
            &mut editor,
            json!({
                "type": "set_section",
                "document_id": page.id,
                "operation": { "section": "title", "value": title }
            }),
        )
        .await;
        let _event = next_text_of_type(&mut editor, "document_event").await;
        assert!(!receive_binary(&mut editor).await.is_empty());
        let change = next_text_of_type(&mut watcher, "section_event").await;
        assert_eq!(change["section"], json!("title"), "{change}");
        assert_eq!(change["value"], json!(title), "{change}");
    }

    let events = server
        .documents
        .list_updates(page.id, None, 2)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(events.len(), 2);
    let clients = events
        .iter()
        .map(|event| {
            crate::crdt::decode_update(&event.update)
                .unwrap()
                .insertions(true)
                .iter()
                .map(|(client, _)| client.get())
                .collect::<std::collections::BTreeSet<_>>()
        })
        .collect::<Vec<_>>();
    assert_eq!(clients[0].len(), 1, "{clients:?}");
    assert_eq!(clients[0], clients[1], "one client made both commands");
}

// Requirement: open one authenticated WebSocket at `/api/ws` and subscribe
// with `mode`:
//   {"kind":"stream"}                       binary Yrs updates
//   {"kind":"document"}                     document_event before each delta
//   {"kind":"sections","sections":[...]}    section_event for those sections
// The server replies `{"type":"subscribed",...}` and then the initial state
// (full Yrs state, or the selected section values). Repeated subscriptions
// to the same document and mode are refcounted by the client hub.
#[tokio::test]
async fn websocket_subscriptions_emit_document_and_selected_section_events() {
    let state = test_state();
    let document = state
        .dependencies
        .document_repository
        .create_document(&serde_json::json!({"content_type": "page"}))
        .await
        .unwrap();
    for request in [
        serde_json::json!({
            "type": "define_shape",
            "name": "profile",
            "sections": { "displayName": "string" }
        }),
        serde_json::json!({
            "type": "set_section",
            "operation": {
                "section": "displayName",
                "value": "Alice"
            }
        }),
    ] {
        let message = command(document.id, request);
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
    }

    let loaded = state
        .dependencies
        .document_repository
        .load_document(document.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(loaded.last_event_id, 2);
    let initial_values =
        initial_section_values(loaded.document(), &["displayName".to_string()]).unwrap();
    assert_eq!(initial_values.len(), 1);
    assert_eq!(initial_values[0].value, Some(serde_json::json!("Alice")));

    let mut copy = state
        .dependencies
        .document_repository
        .load_document(document.id)
        .await
        .unwrap()
        .unwrap()
        .into_document();
    let before = copy.state_vector();
    copy.set_section(&SetSection {
        section: "displayName".into(),
        value: serde_json::json!("Bob"),
    })
    .unwrap();
    let update = copy.encode_state_since(&before);
    let persisted = persist_update(&state, document.id, UserId::new(), &update)
        .await
        .unwrap();
    let event = persisted.stored().expect("stored");
    assert_eq!(event.section_changes.len(), 1);
    assert_eq!(event.section_changes[0].section, "displayName");
    assert_eq!(
        event.section_changes[0].value,
        Some(serde_json::json!("Bob"))
    );
}

#[tokio::test]
async fn two_websocket_sessions_share_inline_reference_updates() {
    let users = Arc::new(InMemoryUserRepository::new());
    let documents = Arc::new(InMemoryDocumentRepository::default());
    let sessions = Arc::new(InMemorySessionRepository::with_users(users.clone()));
    let access = Arc::new(InMemoryAccessRepository::default());

    let alice = test_user("alice".to_string(), "alice-password");
    let bob = test_user("bob".to_string(), "bob-password");
    for user in [&alice, &bob] {
        users.create_user(user).await.unwrap();
    }
    let alice_token = "alice-session-token";
    let bob_token = "bob-session-token";
    for (token, user) in [(alice_token, &alice), (bob_token, &bob)] {
        sessions
            .create_session(&hash_session_token(token), user.id, &user.password_hash)
            .await
            .unwrap();
    }

    let document = documents
        .create_document(&serde_json::json!({
            "content_type": "page",
            "folder": WORKSPACE_FOLDER,
            "title": "Shared page"
        }))
        .await
        .unwrap();
    for user in [&alice, &bob] {
        access
            .set_relation(
                &SubjectId::user(user.id),
                "document",
                &document.id.to_string(),
                "editor",
            )
            .await
            .unwrap();
    }

    let section_id = planrs_api::PageSectionId::new().to_string();
    let reference_target = DocumentId::new().to_string();
    let mut initial = CrdtDocument::new();
    initial
        .define_shape(
            "page".into(),
            BTreeMap::from([
                ("checklist".into(), SectionType::Array),
                ("scratch".into(), SectionType::String),
            ]),
        )
        .unwrap();
    initial
        .set_page_blocks(&json!([text_with_reference(
            &section_id,
            &reference_target,
            "Cached title"
        )]))
        .unwrap();
    let initial_state = initial.encode_state();
    let initial_state_vector = initial.state_vector();
    documents
        .append_update(document.id, alice.id, &initial_state)
        .await
        .unwrap();

    let app = with_web_dir(
        Dependencies {
            user_repository: users,
            document_repository: documents.clone(),
            session_repository: sessions,
            access_repository: access.clone(),
            onboarding_repository: Arc::new(InMemoryOnboardingRepository::new()),
            invitation_repository: Arc::new(InMemoryInvitationRepository::default()),
            document_batch_writer: Arc::new(InMemoryDocumentBatchWriter::new(
                documents.clone(),
                access,
            )),
            oidc: None,
            blob_store: test_blob_store(),
            link_previews: None,
            plugins: None,
            themes: None,
            pool_demand: None,
        },
        std::env::temp_dir().join(format!("planrs-ws-{}", Uuid::now_v7())),
    );
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let url = format!("ws://{address}/api/ws");

    let mut alice_socket = connect_client(&url, alice_token).await;
    let mut bob_socket = connect_client(&url, bob_token).await;
    let alice_initial_update = subscribe_stream(&mut alice_socket, document.id).await;
    let bob_initial_update = subscribe_stream(&mut bob_socket, document.id).await;
    for bytes in [&alice_initial_update, &bob_initial_update] {
        let mut replica = CrdtDocument::new();
        replica.apply_update(&bytes[DOCUMENT_ID_BYTES..]).unwrap();
        assert_eq!(
            replica.snapshot().unwrap().blocks[0]["value"],
            text_with_reference(&section_id, &reference_target, "Cached title")["value"]
        );
    }

    let mut alice_document = CrdtDocument::new();
    alice_document.apply_update(&initial_state).unwrap();
    alice_document
        .set_page_block(
            0,
            &text_with_reference(&section_id, &reference_target, "Resolved title"),
        )
        .unwrap();
    let update = alice_document.encode_state_since(&initial_state_vector);
    let mut frame = document.id.as_uuid().as_bytes().to_vec();
    frame.extend_from_slice(&update);
    alice_socket
        .send(ClientMessage::Binary(frame.into()))
        .await
        .unwrap();

    let alice_update = receive_binary(&mut alice_socket).await;
    let bob_update = receive_binary(&mut bob_socket).await;
    assert_eq!(alice_update, bob_update);
    assert_eq!(
        &alice_update[..DOCUMENT_ID_BYTES],
        document.id.as_uuid().as_bytes()
    );
    for update in [&alice_update, &bob_update] {
        let mut replica = CrdtDocument::new();
        replica.apply_update(&initial_state).unwrap();
        replica.apply_update(&update[DOCUMENT_ID_BYTES..]).unwrap();
        let snapshot = replica.snapshot().unwrap();
        assert_eq!(
            snapshot.blocks[0]["value"],
            text_with_reference(&section_id, &reference_target, "Resolved title")["value"]
        );
    }

    let upstream = document_snapshot(&documents, document.id).await;
    assert_eq!(
        upstream.blocks[0]["value"],
        text_with_reference(&section_id, &reference_target, "Resolved title")["value"]
    );

    server.abort();
}

#[tokio::test]
async fn websocket_persists_and_recovers_binary_yrs_updates() {
    let state = test_state();
    let document = state
        .dependencies
        .document_repository
        .create_document(&serde_json::json!({"content_type": "page"}))
        .await
        .unwrap();
    let mut client = CrdtDocument::default();
    client
        .define_shape(
            "note".into(),
            [("title".into(), SectionType::String)].into(),
        )
        .unwrap();

    persist_update(&state, document.id, UserId::new(), &client.encode_state())
        .await
        .unwrap();
    let loaded = state
        .dependencies
        .document_repository
        .load_document(document.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        loaded.document().snapshot().unwrap().shape.unwrap().name,
        "note"
    );
}

// Requirement: every binary frame starts with the 16-byte document UUID.
// The rest is a raw Yrs update or a `YRSCHNK1` chunk: 8-byte magic,
// 16-byte transfer UUID, zero-based chunk index (u32 big-endian), chunk
// count (u32), total update length (u64), then up to 256 KiB of payload.
// Transfers are limited to 256 MiB; the hub routes by document id and
// reassembles chunks per document.
#[test]
fn chunk_assembler_reassembles_large_yrs_updates() {
    let transfer_id = Uuid::now_v7();
    let update = vec![7; WS_CHUNK_SIZE + 12];
    let chunk_count = 2_u32;
    let mut assembler = UpdateAssembler::default();
    let mut result = None;
    for (index, chunk) in update.chunks(WS_CHUNK_SIZE).enumerate() {
        let mut frame = Vec::new();
        frame.extend_from_slice(WS_CHUNK_MAGIC);
        frame.extend_from_slice(transfer_id.as_bytes());
        frame.extend_from_slice(&u32::try_from(index).unwrap().to_be_bytes());
        frame.extend_from_slice(&chunk_count.to_be_bytes());
        frame.extend_from_slice(&(update.len() as u64).to_be_bytes());
        frame.extend_from_slice(chunk);
        result = assembler.push(&frame).unwrap().or(result);
    }
    assert_eq!(result, Some(update));
}

#[test]
fn chunk_assembler_rejects_out_of_order_chunks() {
    let id = Uuid::now_v7();
    let mut assembler = UpdateAssembler::default();
    let mut frame = Vec::new();
    frame.extend_from_slice(WS_CHUNK_MAGIC);
    frame.extend_from_slice(id.as_bytes());
    frame.extend_from_slice(&1_u32.to_be_bytes());
    frame.extend_from_slice(&2_u32.to_be_bytes());
    frame.extend_from_slice(&((WS_CHUNK_SIZE + 1) as u64).to_be_bytes());
    frame.push(1);
    assert!(assembler.push(&frame).is_err());
}

// FR-COLLAB-018: a connection holds a document's transfer only while it is
// in progress, so frames naming any number of documents leave nothing behind.
#[test]
fn a_connection_keeps_only_transfers_in_progress() {
    let mut assemblers = std::collections::HashMap::new();
    for _ in 0..1_000 {
        let update = assemble_update(&mut assemblers, DocumentId::new(), &[0, 0]).unwrap();
        assert_eq!(update, Some(vec![0, 0]));
    }
    assert!(assemblers.is_empty());

    // A chunked transfer is kept until its last chunk, and not after.
    let document = DocumentId::new();
    let transfer = Uuid::now_v7();
    let total = WS_CHUNK_SIZE as u64 + 1;
    let first = chunk_frame(transfer, 0, 2, total, &vec![1; WS_CHUNK_SIZE]);
    assert_eq!(
        assemble_update(&mut assemblers, document, &first).unwrap(),
        None
    );
    assert_eq!(assemblers.len(), 1);
    let last = chunk_frame(transfer, 1, 2, total, &[1]);
    assert!(
        assemble_update(&mut assemblers, document, &last)
            .unwrap()
            .is_some()
    );
    assert!(assemblers.is_empty());

    // Nor does a transfer that breaks off.
    assert_eq!(
        assemble_update(&mut assemblers, document, &first).unwrap(),
        None
    );
    let stray = chunk_frame(Uuid::now_v7(), 1, 2, total, &[1]);
    assert!(assemble_update(&mut assemblers, document, &stray).is_err());
    assert!(assemblers.is_empty());
}

/// The id an answer names an update by (FR-COLLAB-018).
fn update_id_of(update: &[u8]) -> Value {
    json!(crate::crdt::update_id(update).unwrap())
}

/// Two title edits made one after the other on a copy of the server's
/// state, as a client sends them.
async fn consecutive_title_updates(
    state: &AppState,
    document_id: DocumentId,
    first: &str,
    second: &str,
) -> (Vec<u8>, Vec<u8>) {
    let mut document = state
        .dependencies
        .document_repository
        .load_document(document_id)
        .await
        .unwrap()
        .unwrap()
        .into_document();
    let mut edit = |value: &str| {
        let before = document.state_vector();
        document
            .set_section(&SetSection {
                section: "title".into(),
                value: json!(value),
            })
            .unwrap();
        document.encode_state_since(&before)
    };
    (edit(first), edit(second))
}

// FR-COLLAB-018
#[tokio::test]
async fn binary_updates_get_one_answer_each_in_order() {
    let server = TestServer::start().await;
    let (bob_id, bob_token) = server.session("bob", "member").await;
    let page = server
        .document(json!({"content_type": "page", "folder": WORKSPACE_FOLDER, "title": "Page"}))
        .await;
    let notes = server
        .document(json!({"content_type": "page", "folder": WORKSPACE_FOLDER, "title": "Notes"}))
        .await;
    seed_page_shape(&server.state, page.id, "Original").await;
    seed_page_shape(&server.state, notes.id, "Read only").await;
    let bob = SubjectId::user(bob_id);
    server
        .grant(&bob, "document", &page.id.to_string(), "editor")
        .await;
    server
        .grant(&bob, "document", &notes.id.to_string(), "viewer")
        .await;

    let mut socket = server.connect(&bob_token).await;
    consume_initial_access(&mut socket).await;
    let _page_state = subscribe_stream(&mut socket, page.id).await;
    let _notes_state = subscribe_stream(&mut socket, notes.id).await;

    // A stored update, one the member may not make, and another stored
    // one, sent back to back on one connection.
    let (first, second) = consecutive_title_updates(&server.state, page.id, "One", "Two").await;
    let refused = queued_title_update(&server.state, notes.id, "Hacked").await;
    send_binary_frame(&mut socket, page.id, &first).await;
    send_binary_frame(&mut socket, notes.id, &refused).await;
    send_binary_frame(&mut socket, page.id, &second).await;

    let answers = [
        next_update_answer(&mut socket).await,
        next_update_answer(&mut socket).await,
        next_update_answer(&mut socket).await,
    ];
    // Each answer names its update by the id computed from its bytes.
    assert_eq!(answers[0]["type"], json!("update_ack"), "{}", answers[0]);
    assert_eq!(answers[0]["document_id"], json!(page.id));
    assert_eq!(answers[0]["update_id"], update_id_of(&first));
    assert_eq!(
        answers[1],
        json!({
            "type": "update_rejected",
            "document_id": notes.id,
            "update_id": update_id_of(&refused),
            "message": "Forbidden",
            "retry": false
        })
    );
    assert_eq!(answers[2]["type"], json!("update_ack"), "{}", answers[2]);
    assert_eq!(answers[2]["document_id"], json!(page.id));
    assert_eq!(answers[2]["update_id"], update_id_of(&second));
    assert_ne!(answers[0]["update_id"], answers[2]["update_id"]);
    assert!(answers[0]["id"].as_i64().unwrap() < answers[2]["id"].as_i64().unwrap());
    assert_eq!(
        server.snapshot_section(page.id, "title").await,
        Some(json!("Two"))
    );
    assert_eq!(
        server.snapshot_section(notes.id, "title").await,
        Some(json!("Read only"))
    );

    // The refusal left the subscription open: a later update of the
    // document still reaches the connection.
    let later = queued_title_update(&server.state, notes.id, "Edited elsewhere").await;
    persist_update(&server.state, notes.id, UserId::new(), &later)
        .await
        .unwrap();
    loop {
        // Echoes of the page's own updates may come first.
        let frame = receive_binary(&mut socket).await;
        if frame[..DOCUMENT_ID_BYTES] == *notes.id.as_uuid().as_bytes() {
            break;
        }
    }
}

// FR-COLLAB-018
#[tokio::test]
async fn update_rejected_says_whether_to_retry() {
    let server = TestServer::start().await;
    let (bob_id, bob_token) = server.session("bob", "member").await;
    let bob = SubjectId::user(bob_id);
    let mut documents = Vec::new();
    for (title, relation) in [
        ("Editable", "editor"),
        ("Readable", "viewer"),
        ("Trashed", "editor"),
        ("Watched", "editor"),
        ("Unsubscribed", "editor"),
    ] {
        let document = server
            .document(json!({"content_type": "page", "folder": WORKSPACE_FOLDER, "title": title}))
            .await;
        seed_page_shape(&server.state, document.id, "Original").await;
        server
            .grant(&bob, "document", &document.id.to_string(), relation)
            .await;
        documents.push(document.id);
    }
    let [editable, readable, trashed, watched, unsubscribed]: [DocumentId; 5] =
        documents.try_into().unwrap();

    let mut socket = server.connect(&bob_token).await;
    consume_initial_access(&mut socket).await;
    for document_id in [editable, readable, trashed] {
        let _state = subscribe_stream(&mut socket, document_id).await;
    }
    let watching = subscribe_outcome(
        &mut socket,
        watched,
        json!({"kind": "sections", "sections": ["title"]}),
    )
    .await;
    assert_eq!(watching["type"], json!("subscribed"));
    let refusal = |answer: Value| (answer["message"].clone(), answer["retry"].clone());

    // Final: the member may only read the document.
    let update = queued_title_update(&server.state, readable, "Hacked").await;
    send_binary_frame(&mut socket, readable, &update).await;
    let rejected = expect_update_rejected(&mut socket).await;
    assert_eq!(rejected["update_id"], update_id_of(&update));
    assert_eq!(refusal(rejected), (json!("Forbidden"), json!(false)));

    // Final: the update cannot be applied. Bytes that are no update are
    // named by their hash.
    send_binary_frame(&mut socket, editable, &[1, 2, 3]).await;
    let rejected = expect_update_rejected(&mut socket).await;
    assert_eq!(
        rejected["update_id"],
        json!(crate::crdt::update_hash_id(&[1, 2, 3]))
    );
    let (message, retry) = refusal(rejected);
    assert!(
        message
            .as_str()
            .unwrap()
            .starts_with("Invalid document update"),
        "{message}"
    );
    assert_eq!(retry, json!(false));

    // Final: the document is in the trash. Depending on whether the
    // connection rechecked its grant first, the server says so or that the
    // member may no longer write.
    let update = queued_title_update(&server.state, trashed, "Too late").await;
    assert!(
        server
            .state
            .dependencies
            .document_repository
            .delete_document(trashed, bob_id)
            .await
            .unwrap()
    );
    send_binary_frame(&mut socket, trashed, &update).await;
    let (message, retry) = refusal(expect_update_rejected(&mut socket).await);
    assert!(
        message == json!("Document is in the trash") || message == json!("Forbidden"),
        "{message}"
    );
    assert_eq!(retry, json!(false));

    // Retryable: the connection holds no stream or document subscription
    // to the document, whatever the member's grant.
    for document_id in [watched, unsubscribed] {
        let update = queued_title_update(&server.state, document_id, "Early").await;
        send_binary_frame(&mut socket, document_id, &update).await;
        assert_eq!(
            refusal(expect_update_rejected(&mut socket).await),
            (json!("No writable subscription"), json!(true))
        );
    }

    // A refused chunked transfer is collected to its last chunk and
    // answered once, then, naming the whole update.
    let long_title = "x".repeat(WS_CHUNK_SIZE + 1024);
    let large = queued_title_update(&server.state, readable, &long_title).await;
    assert!(large.len() > WS_CHUNK_SIZE);
    send_update(&mut socket, readable, &large).await;
    let rejected = expect_update_rejected(&mut socket).await;
    assert_eq!(rejected["update_id"], update_id_of(&large));
    assert_eq!(refusal(rejected), (json!("Forbidden"), json!(false)));
    // And a stored one is acknowledged by the same id.
    let large = queued_title_update(&server.state, editable, &long_title).await;
    send_update(&mut socket, editable, &large).await;
    let answer = next_update_answer(&mut socket).await;
    assert_eq!(answer["type"], json!("update_ack"), "{answer}");
    assert_eq!(answer["update_id"], update_id_of(&large));
    let total = WS_CHUNK_SIZE as u64 + 1;

    // Final: a transfer over the size limit.
    let over_limit = 256 * 1024 * 1024 + 1_u64;
    let chunk_count = u32::try_from(over_limit.div_ceil(WS_CHUNK_SIZE as u64)).unwrap();
    let transfer = Uuid::now_v7();
    send_binary_frame(
        &mut socket,
        editable,
        &chunk_frame(transfer, 0, chunk_count, over_limit, &[0]),
    )
    .await;
    send_binary_frame(
        &mut socket,
        editable,
        &chunk_frame(transfer, chunk_count - 1, chunk_count, over_limit, &[0]),
    )
    .await;
    // No complete update arrived: there is no id to name it by.
    let rejected = expect_update_rejected(&mut socket).await;
    assert_eq!(rejected["update_id"], Value::Null);
    let (message, retry) = refusal(rejected);
    assert!(
        message.as_str().unwrap().contains("transfer limit"),
        "{message}"
    );
    assert_eq!(retry, json!(false));

    // Retryable: a chunked transfer that broke off.
    send_binary_frame(
        &mut socket,
        editable,
        &chunk_frame(Uuid::now_v7(), 1, 2, total, &[0]),
    )
    .await;
    let rejected = expect_update_rejected(&mut socket).await;
    assert_eq!(rejected["update_id"], Value::Null);
    assert_eq!(
        refusal(rejected),
        (
            json!("Yrs transfer did not start with the first chunk"),
            json!(true)
        )
    );

    // Each refusal above was the only answer to its update: the next
    // answer belongs to the next update.
    let update = queued_title_update(&server.state, editable, "Stored").await;
    send_binary_frame(&mut socket, editable, &update).await;
    let answer = next_update_answer(&mut socket).await;
    assert_eq!(answer["type"], json!("update_ack"), "{answer}");
    assert_eq!(answer["document_id"], json!(editable));
    assert_eq!(answer["update_id"], update_id_of(&update));

    // Retryable: the server could not store the update. Final: the
    // document is gone or the update was refused for what it is.
    let storage = RepositoryError::storage::<String>("Failed to append update")("disk full".into());
    assert_eq!(
        UpdateRefusal::from_error(storage.into()),
        UpdateRefusal::for_now(INTERNAL_ERROR_MESSAGE)
    );
    assert_eq!(
        UpdateRefusal::from_error(RepositoryError::DocumentTrashed.into()),
        UpdateRefusal::of_update("Document is in the trash")
    );
    assert_eq!(
        UpdateRefusal::from_error(HandlerError::from("Document not found".to_string())),
        UpdateRefusal::of_update("Document not found")
    );
    assert!(
        !UpdateRefusal::from_error(RepositoryError::InvalidUpdate("truncated".into()).into()).retry
    );
    // Only the frame that ends an update is answered.
    assert!(ends_update(&[1, 2, 3]));
    assert!(!ends_update(&chunk_frame(transfer, 0, 2, total, &[])));
    assert!(ends_update(&chunk_frame(transfer, 1, 2, total, &[])));
}

/// The ids of a document's stored events, newest first.
async fn stored_event_ids(state: &AppState, document_id: DocumentId) -> Vec<i64> {
    state
        .dependencies
        .document_repository
        .list_updates(document_id, None, 100)
        .await
        .unwrap()
        .unwrap()
        .into_iter()
        .map(|event| event.id)
        .collect()
}

// FR-COLLAB-020
#[tokio::test]
async fn a_replayed_update_is_acknowledged_without_being_stored_or_relayed() {
    let server = TestServer::start().await;
    let (bob_id, bob_token) = server.session("bob", "member").await;
    let (carol_id, carol_token) = server.session("carol", "member").await;
    let page = server
        .document(json!({"content_type": "page", "folder": WORKSPACE_FOLDER, "title": "Page"}))
        .await;
    seed_page_shape(&server.state, page.id, "Original").await;
    for (user_id, relation) in [(bob_id, "editor"), (carol_id, "viewer")] {
        server
            .grant(
                &SubjectId::user(user_id),
                "document",
                &page.id.to_string(),
                relation,
            )
            .await;
    }

    let mut socket = server.connect(&bob_token).await;
    consume_initial_access(&mut socket).await;
    let _state = subscribe_stream(&mut socket, page.id).await;
    let mut watcher = server.connect(&carol_token).await;
    consume_initial_access(&mut watcher).await;
    let _state = subscribe_stream(&mut watcher, page.id).await;

    let (first, second) = consecutive_title_updates(&server.state, page.id, "One", "Two").await;
    for update in [&first, &second] {
        send_binary_frame(&mut socket, page.id, update).await;
        let answer = next_update_answer(&mut socket).await;
        assert_eq!(answer["type"], json!("update_ack"), "{answer}");
    }
    let stored = stored_event_ids(&server.state, page.id).await;

    // The first update again, as a client that missed its acknowledgement
    // sends it: acknowledged by its own id with the document's newest
    // event, and stored nowhere.
    send_binary_frame(&mut socket, page.id, &first).await;
    assert_eq!(
        next_update_answer(&mut socket).await,
        json!({
            "type": "update_ack",
            "document_id": page.id,
            "update_id": update_id_of(&first),
            "id": stored[0]
        })
    );
    assert_eq!(stored_event_ids(&server.state, page.id).await, stored);
    assert_eq!(
        server.snapshot_section(page.id, "title").await,
        Some(json!("Two"))
    );

    // The other subscriber was sent each stored update and nothing for the
    // replay: the update stored after it is the next frame it receives.
    let marker = queued_title_update(&server.state, page.id, "Three").await;
    send_binary_frame(&mut socket, page.id, &marker).await;
    let answer = next_update_answer(&mut socket).await;
    assert_eq!(answer["type"], json!("update_ack"), "{answer}");
    let mut relayed = server
        .state
        .dependencies
        .document_repository
        .list_updates(page.id, None, 3)
        .await
        .unwrap()
        .unwrap();
    relayed.reverse();
    assert_eq!(relayed.len(), 3);
    assert_eq!(json!(relayed[2].id), answer["id"]);
    for event in relayed {
        let frame = receive_binary(&mut watcher).await;
        assert_eq!(
            frame[..DOCUMENT_ID_BYTES],
            *page.id.as_uuid().as_bytes(),
            "event {}",
            event.id
        );
        assert_eq!(
            frame[DOCUMENT_ID_BYTES..],
            event.update,
            "event {}",
            event.id
        );
    }
}

// FR-COLLAB-021
#[tokio::test]
async fn an_update_missing_its_predecessors_is_rejected_for_now() {
    let server = TestServer::start().await;
    let (bob_id, bob_token) = server.session("bob", "member").await;
    let page = server
        .document(json!({"content_type": "page", "folder": WORKSPACE_FOLDER, "title": "Page"}))
        .await;
    seed_page_shape(&server.state, page.id, "Original").await;
    server
        .grant(
            &SubjectId::user(bob_id),
            "document",
            &page.id.to_string(),
            "editor",
        )
        .await;

    let mut socket = server.connect(&bob_token).await;
    consume_initial_access(&mut socket).await;
    let _state = subscribe_stream(&mut socket, page.id).await;
    let stored = stored_event_ids(&server.state, page.id).await;

    // The second of two edits arrives without the first.
    let (first, second) = consecutive_title_updates(&server.state, page.id, "One", "Two").await;
    send_binary_frame(&mut socket, page.id, &second).await;
    assert_eq!(
        expect_update_rejected(&mut socket).await,
        json!({
            "type": "update_rejected",
            "document_id": page.id,
            "update_id": update_id_of(&second),
            "message": "The update depends on changes the server does not have",
            "retry": true
        })
    );
    assert_eq!(stored_event_ids(&server.state, page.id).await, stored);
    assert_eq!(
        server.snapshot_section(page.id, "title").await,
        Some(json!("Original"))
    );
    assert!(
        UpdateRefusal::from_error(RepositoryError::MissingPredecessors.into()).retry,
        "it may be stored once what it depends on arrives"
    );

    // Sent again after what it depends on, it is stored.
    for update in [&first, &second] {
        send_binary_frame(&mut socket, page.id, update).await;
        let answer = next_update_answer(&mut socket).await;
        assert_eq!(answer["type"], json!("update_ack"), "{answer}");
        assert_eq!(answer["update_id"], update_id_of(update));
    }
    assert_eq!(
        server.snapshot_section(page.id, "title").await,
        Some(json!("Two"))
    );
}

// FR-COLLAB-024
#[tokio::test]
async fn an_update_under_another_members_crdt_client_is_refused() {
    /// An update that sets a property, written under `client` on `state`.
    fn edit_as(client: u64, state: &[u8], name: &str) -> Vec<u8> {
        use yrs::{Map as _, ReadTxn as _, Transact as _};
        let peer = yrs::Doc::with_client_id(client);
        let properties = peer.get_or_insert_map(crate::crdt::PROPERTIES_ROOT);
        peer.transact_mut()
            .apply_update(yrs::Update::decode_v1(state).unwrap())
            .unwrap();
        let before = peer.transact().state_vector();
        properties.insert(&mut peer.transact_mut(), name, "x");
        peer.transact().encode_state_as_update_v1(&before)
    }

    let server = TestServer::start().await;
    let (ann_id, ann_token) = server.session("ann", "member").await;
    let (bob_id, bob_token) = server.session("bob", "member").await;
    let page = server
        .document(json!({"content_type": "page", "folder": WORKSPACE_FOLDER, "title": "Page"}))
        .await;
    seed_page_shape(&server.state, page.id, "Original").await;
    for member in [ann_id, bob_id] {
        server
            .grant(
                &SubjectId::user(member),
                "document",
                &page.id.to_string(),
                "editor",
            )
            .await;
    }
    let mut ann = server.connect(&ann_token).await;
    consume_initial_access(&mut ann).await;
    let state = subscribe_stream(&mut ann, page.id).await[16..].to_vec();
    let mut bob = server.connect(&bob_token).await;
    consume_initial_access(&mut bob).await;
    let _ = subscribe_stream(&mut bob, page.id).await;

    // Ann writes under client 41.
    let first = edit_as(41, &state, "ann");
    send_binary_frame(&mut ann, page.id, &first).await;
    assert_eq!(
        next_update_answer(&mut ann).await["type"],
        json!("update_ack")
    );
    next_relayed_update(&mut bob, page.id).await;
    let stored = stored_event_ids(&server.state, page.id).await;

    // Bob writing under it, as her next clocks, is refused finally, and
    // the subscription stays.
    let mut held = CrdtDocument::restore(&state, &[]).unwrap();
    held.apply_update(&first).unwrap();
    let spoofed = edit_as(41, &held.encode_state(), "bob");
    send_binary_frame(&mut bob, page.id, &spoofed).await;
    let rejected = expect_update_rejected(&mut bob).await;
    assert_eq!(rejected["retry"], json!(false), "{rejected}");
    assert_eq!(rejected["update_id"], update_id_of(&spoofed));
    assert_eq!(
        rejected["message"],
        json!("The update writes under another editing session's identity")
    );
    assert_eq!(stored_event_ids(&server.state, page.id).await, stored);

    // Under a client of his own it is stored, and Ann goes on under hers.
    send_binary_frame(&mut bob, page.id, &edit_as(42, &held.encode_state(), "bob")).await;
    assert_eq!(
        next_update_answer(&mut bob).await["type"],
        json!("update_ack")
    );
    send_binary_frame(
        &mut ann,
        page.id,
        &edit_as(41, &held.encode_state(), "more"),
    )
    .await;
    assert_eq!(
        next_update_answer(&mut ann).await["type"],
        json!("update_ack")
    );
}

// FR-COLLAB-023
#[tokio::test]
async fn a_subscription_naming_what_the_device_holds_gets_only_the_rest() {
    use base64::Engine as _;
    use yrs::updates::encoder::Encode as _;

    let server = TestServer::start().await;
    let (bob_id, bob_token) = server.session("bob", "member").await;
    let page = server
        .document(json!({"content_type": "page", "folder": WORKSPACE_FOLDER, "title": "Page"}))
        .await;
    seed_page_shape(&server.state, page.id, "Original").await;
    server
        .grant(
            &SubjectId::user(bob_id),
            "document",
            &page.id.to_string(),
            "editor",
        )
        .await;
    let mut socket = server.connect(&bob_token).await;
    consume_initial_access(&mut socket).await;

    // The device takes the whole state once.
    let whole = subscribe_stream(&mut socket, page.id).await[16..].to_vec();
    let device = CrdtDocument::restore(&whole, &[]).unwrap();
    let held = base64::engine::general_purpose::STANDARD.encode(device.state_vector().encode_v1());
    send_json(
        &mut socket,
        json!({"type": "unsubscribe", "document_id": page.id, "mode": {"kind": "stream"}}),
    )
    .await;

    // Someone edits; the device subscribes again, naming what it holds.
    let (first, _) = consecutive_title_updates(&server.state, page.id, "One", "Two").await;
    persist_update(&server.state, page.id, bob_id, &first)
        .await
        .unwrap();
    let subscribe_since = |vector: &str| {
        json!({
            "type": "subscribe",
            "document_id": page.id,
            "mode": {"kind": "stream"},
            "state_vector": vector,
        })
    };
    send_json(&mut socket, subscribe_since(&held)).await;
    let subscribed = next_text_of_type(&mut socket, "subscribed").await;
    assert_eq!(subscribed["since"], json!(true), "{subscribed}");
    let rest = receive_binary(&mut socket).await;
    let rest = &rest[16..];
    assert!(
        rest.len() * 2 < whole.len(),
        "{} bytes for one edit, {} for the document",
        rest.len(),
        whole.len()
    );
    // What it held plus the rest is what the server holds.
    let mut merged = CrdtDocument::restore(&whole, &[]).unwrap();
    merged.apply_update(rest).unwrap();
    assert_eq!(
        merged.get_section("title").unwrap(),
        server.snapshot_section(page.id, "title").await
    );
    assert_eq!(merged.get_section("title").unwrap(), Some(json!("One")));

    // Bytes that are no state vector are answered the whole state.
    send_json(
        &mut socket,
        json!({"type": "unsubscribe", "document_id": page.id, "mode": {"kind": "stream"}}),
    )
    .await;
    // So is a vector that holds nothing of the document, and one that
    // holds what the server never stored: a difference would leave that on
    // the device unnoticed.
    let mut ahead = CrdtDocument::restore(&whole, &[]).unwrap();
    ahead.set_property("local", &json!("only")).unwrap();
    let ahead = base64::engine::general_purpose::STANDARD.encode(ahead.state_vector().encode_v1());
    for vector in ["/////w==", "AA==", ahead.as_str()] {
        send_json(&mut socket, subscribe_since(vector)).await;
        let subscribed = next_text_of_type(&mut socket, "subscribed").await;
        assert_eq!(subscribed["since"], json!(false), "{vector}: {subscribed}");
        let state = receive_binary(&mut socket).await;
        let fresh = CrdtDocument::restore(&state[16..], &[]).unwrap();
        assert_eq!(fresh.get_section("title").unwrap(), Some(json!("One")));
        send_json(
            &mut socket,
            json!({"type": "unsubscribe", "document_id": page.id, "mode": {"kind": "stream"}}),
        )
        .await;
    }
}

// NFR-RELIABILITY-022
#[tokio::test]
async fn an_update_nested_too_deep_is_refused_and_the_connection_goes_on() {
    let server = TestServer::start().await;
    let (bob_id, bob_token) = server.session("bob", "member").await;
    let page = server
        .document(json!({"content_type": "page", "folder": WORKSPACE_FOLDER, "title": "Page"}))
        .await;
    seed_page_shape(&server.state, page.id, "Original").await;
    server
        .grant(
            &SubjectId::user(bob_id),
            "document",
            &page.id.to_string(),
            "editor",
        )
        .await;
    let mut socket = server.connect(&bob_token).await;
    consume_initial_access(&mut socket).await;
    let _state = subscribe_stream(&mut socket, page.id).await;
    let stored = stored_event_ids(&server.state, page.id).await;

    // One value of 50,000 nested lists: a decoder that recurses would
    // overflow its stack, and the process with it.
    let mut deep = vec![1, 1, 1, 0, 8 | 0x20, 1, 10];
    deep.extend_from_slice(b"properties");
    deep.extend([1, b'k', 1]);
    deep.extend(std::iter::repeat_n([117, 1], 50_000).flatten());
    deep.extend([126, 0]);
    send_binary_frame(&mut socket, page.id, &deep).await;
    let rejected = expect_update_rejected(&mut socket).await;
    assert_eq!(rejected["retry"], json!(false), "{rejected}");
    assert_eq!(
        rejected["update_id"],
        json!(crate::crdt::update_hash_id(&deep)),
        "named by its bytes: it was never decoded"
    );
    assert_eq!(stored_event_ids(&server.state, page.id).await, stored);

    // The connection, its subscription, and the document still work.
    let (first, _) = consecutive_title_updates(&server.state, page.id, "One", "Two").await;
    send_binary_frame(&mut socket, page.id, &first).await;
    let answer = next_update_answer(&mut socket).await;
    assert_eq!(answer["type"], json!("update_ack"), "{answer}");
    assert_eq!(
        server.snapshot_section(page.id, "title").await,
        Some(json!("One"))
    );
}

// NFR-RELIABILITY-043
#[tokio::test]
async fn websocket_pool_demand_tracks_live_sessions_only() {
    use crate::ports::pool_demand::PoolDemand;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio_tungstenite::connect_async;

    #[derive(Default)]
    struct RecordingDemand {
        active: AtomicUsize,
        opened: AtomicUsize,
        closed: AtomicUsize,
    }

    impl PoolDemand for RecordingDemand {
        fn session_opened(&self) {
            self.active.fetch_add(1, Ordering::AcqRel);
            self.opened.fetch_add(1, Ordering::AcqRel);
        }

        fn session_closed(&self) {
            self.active.fetch_sub(1, Ordering::AcqRel);
            self.closed.fetch_add(1, Ordering::AcqRel);
        }
    }

    let demand = Arc::new(RecordingDemand::default());
    let users = Arc::new(InMemoryUserRepository::new());
    let documents = Arc::new(InMemoryDocumentRepository::default());
    let access = Arc::new(InMemoryAccessRepository::sharing(&users));
    let sessions = Arc::new(InMemorySessionRepository::with_users(users.clone()));
    let alice = User::new("alice".into(), "hash".into()).with_role("member");
    users.create_user(&alice).await.unwrap();
    let alice_token = "demand-alice-token";
    sessions
        .create_session(
            &hash_session_token(alice_token),
            alice.id,
            &alice.password_hash,
        )
        .await
        .unwrap();

    let state = Arc::new(AppState::new(Dependencies {
        user_repository: users.clone(),
        document_repository: documents.clone(),
        session_repository: sessions,
        access_repository: access.clone(),
        onboarding_repository: Arc::new(InMemoryOnboardingRepository::with_users(users)),
        invitation_repository: Arc::new(InMemoryInvitationRepository::default()),
        document_batch_writer: Arc::new(InMemoryDocumentBatchWriter::new(documents, access)),
        oidc: None,
        blob_store: test_blob_store(),
        link_previews: None,
        plugins: None,
        themes: None,
        pool_demand: Some(demand.clone()),
    }));
    let app = app_with_state(state);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let url = format!("ws://{address}/api/ws");

    // Wire-version mismatch closes immediately without triggering pool demand.
    let (mut mismatch_socket, _) = connect_async(format!("{url}?wire=999")).await.unwrap();
    let mismatch_frame = timeout(Duration::from_secs(5), mismatch_socket.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert!(matches!(
        mismatch_frame,
        ClientMessage::Close(Some(ref frame))
            if u16::from(frame.code) == crate::controller::ws_protocol::WIRE_MISMATCH_CLOSE_CODE
    ));
    assert_eq!(demand.opened.load(Ordering::Acquire), 0);
    assert_eq!(demand.active.load(Ordering::Acquire), 0);

    // An ended/unknown session cookie is rejected before entering a live WS
    // session and does not trigger pool demand.
    let mut ended_socket = connect_client(&url, "revoked-or-unknown-token").await;
    let ended_frame = timeout(Duration::from_secs(5), ended_socket.raw().next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert!(matches!(
        ended_frame,
        ClientMessage::Close(Some(ref frame))
            if u16::from(frame.code) == crate::controller::session::ENDED_SESSION_CLOSE_CODE
    ));
    assert_eq!(demand.opened.load(Ordering::Acquire), 0);
    assert_eq!(demand.active.load(Ordering::Acquire), 0);

    // Valid upgraded sessions increment demand on open and decrement on close.
    let mut first = connect_client(&url, alice_token).await;
    consume_initial_access(&mut first).await;
    assert_eq!(demand.opened.load(Ordering::Acquire), 1);
    assert_eq!(demand.active.load(Ordering::Acquire), 1);

    let mut second = connect_client(&url, alice_token).await;
    consume_initial_access(&mut second).await;
    assert_eq!(demand.opened.load(Ordering::Acquire), 2);
    assert_eq!(demand.active.load(Ordering::Acquire), 2);

    first.raw().close(None).await.unwrap();
    drop(first);
    timeout(Duration::from_secs(5), async {
        while demand.active.load(Ordering::Acquire) != 1 {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("first WS close should decrement active demand");
    assert_eq!(demand.closed.load(Ordering::Acquire), 1);

    second.raw().close(None).await.unwrap();
    drop(second);
    timeout(Duration::from_secs(5), async {
        while demand.active.load(Ordering::Acquire) != 0 {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("second WS close should return active demand to zero");
    assert_eq!(demand.closed.load(Ordering::Acquire), 2);

    server.abort();
}
