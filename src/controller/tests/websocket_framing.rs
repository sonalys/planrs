//! WebSocket wire protocol versioning, batched frames, subscriptions, and write-check windows.

use std::time::Instant;

use axum::http::header::COOKIE;
use futures_util::{SinkExt, StreamExt};
use serde_json::json;
use tokio_tungstenite::{
    connect_async,
    tungstenite::{Message as ClientMessage, client::IntoClientRequest},
};

use super::*;
use crate::controller::{
    error::INTERNAL_ERROR_MESSAGE,
    ws_protocol::{WIRE_VERSION, WsSubscriptionMode, testing::client_frame},
    ws_session::{
        MAX_SUBSCRIBE_BATCH, MAX_WRITE_CHECK_BATCH, Subscription, process_ws_message,
        write_check_batch,
    },
};

fn message_types(messages: &[WsServerMessage]) -> Vec<String> {
    messages
        .iter()
        .map(|message| {
            serde_json::to_value(message).unwrap()["type"]
                .as_str()
                .unwrap()
                .to_string()
        })
        .collect()
}

// FR-WS-002
#[tokio::test]
async fn websocket_with_another_wire_version_is_closed() {
    let server = TestServer::start().await;
    let (_, token) = server.session("alice", "member").await;
    for url in [
        server.url.clone(),
        format!("{}?wire={}", server.url, WIRE_VERSION + 1),
        format!("{}?wire=latest", server.url),
    ] {
        let mut request = url.as_str().into_client_request().unwrap();
        request
            .headers_mut()
            .insert(COOKIE, format!("session={token}").parse().unwrap());
        let (mut socket, _) = connect_async(request).await.unwrap();
        // Nothing comes before the close, not even the access snapshot.
        match timeout(Duration::from_secs(5), socket.next())
            .await
            .unwrap()
        {
            Some(Ok(ClientMessage::Close(Some(frame)))) => {
                assert_eq!(u16::from(frame.code), 4426, "{url}");
            }
            other => panic!("expected a 4426 close for {url}, got {other:?}"),
        }
    }
}

// FR-WS-005
#[tokio::test]
async fn malformed_frames_get_an_error_and_keep_the_connection() {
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

    // A message with an unknown tag, followed by one that is skipped.
    let mut unknown = vec![99];
    unknown.extend_from_slice(page.id.as_bytes());
    unknown.extend_from_slice(&client_frame(&WsClientMessage::AwarenessRequest {
        document_id: page.id,
    }));
    for frame in [
        ClientMessage::Text(json!({ "type": "awareness_request" }).to_string().into()),
        ClientMessage::Binary(unknown.into()),
        ClientMessage::Binary(vec![1, 2, 3].into()),
    ] {
        socket.raw().send(frame).await.unwrap();
        let error = expect_error(&mut socket).await;
        assert!(error.get("document_id").is_none(), "{error}");
        assert!(
            error["message"]
                .as_str()
                .unwrap()
                .starts_with("Invalid message"),
            "{error}"
        );
    }

    // The connection and its subscription are still open.
    let update = queued_title_update(&server.state, page.id, "Still here").await;
    send_binary_frame(&mut socket, page.id, &update).await;
    assert_eq!(
        next_update_answer(&mut socket).await["type"],
        json!("update_ack")
    );
}

// FR-WS-008, FR-WS-009, FR-WS-010
#[tokio::test]
async fn subscription_replies_and_relays_share_frames() {
    let server = TestServer::start().await;
    let (bob_id, bob_token) = server.session("bob", "member").await;
    let page = server
        .document(json!({"content_type": "page", "folder": WORKSPACE_FOLDER, "title": "Page"}))
        .await;
    process_ws_message(
        &server.state,
        "session",
        page.id,
        command(
            page.id,
            json!({
                "type": "define_shape",
                "name": "page",
                "sections": { "title": "string", "subtitle": "string" }
            }),
        ),
        Some(bob_id),
        true,
    )
    .await
    .unwrap();
    server
        .grant(
            &SubjectId::user(bob_id),
            "document",
            &page.id.to_string(),
            "editor",
        )
        .await;

    let mut stream = server.connect(&bob_token).await;
    let mut document = server.connect(&bob_token).await;
    let mut sections = server.connect(&bob_token).await;
    let modes = [
        json!({ "kind": "stream" }),
        json!({ "kind": "document" }),
        json!({ "kind": "sections", "sections": ["title", "subtitle"] }),
    ];
    let expected = [
        vec!["subscribed", "update"],
        vec!["subscribed", "update"],
        vec!["subscribed", "section_event", "section_event"],
    ];
    for ((socket, mode), expected) in [&mut stream, &mut document, &mut sections]
        .into_iter()
        .zip(modes)
        .zip(expected)
    {
        consume_initial_access(socket).await;
        send_json(
            socket,
            json!({ "type": "subscribe", "document_id": page.id, "mode": mode }),
        )
        .await;
        // FR-WS-008: the acknowledgement and the first state or values.
        assert_eq!(message_types(&next_frame(socket).await), expected);
    }

    // One update that changes both sections.
    let mut copy = server
        .state
        .dependencies
        .document_repository
        .load_document(page.id)
        .await
        .unwrap()
        .unwrap()
        .into_document();
    let before = copy.state_vector();
    for (section, value) in [("title", "New title"), ("subtitle", "New subtitle")] {
        copy.set_section(&SetSection {
            section: section.into(),
            value: json!(value),
        })
        .unwrap();
    }
    let update = copy.encode_state_since(&before);
    send_binary_frame(&mut stream, page.id, &update).await;

    // FR-WS-009: the event travels with its update.
    let frame = next_frame(&mut document).await;
    assert_eq!(message_types(&frame), ["document_event", "update"]);
    assert!(
        matches!(&frame[1], WsServerMessage::Update { payload, .. } if payload[..] == update[..])
    );
    // FR-WS-010: both section events in one frame.
    let frame = next_frame(&mut sections).await;
    assert_eq!(message_types(&frame), ["section_event", "section_event"]);
}

/// Sends `messages` in one frame, as the browser sends what one step makes
/// (FR-WS-013).
async fn send_together(socket: &mut ClientSocket, messages: &[WsClientMessage]) {
    let mut frame = Vec::new();
    for message in messages {
        frame.extend_from_slice(&client_frame(message));
    }
    socket
        .raw()
        .send(ClientMessage::Binary(frame.into()))
        .await
        .unwrap();
}

/// The messages of the frames the server sends next, until `count` came,
/// and how many frames they took.
async fn next_messages(socket: &mut ClientSocket, count: usize) -> (Vec<WsServerMessage>, usize) {
    let mut messages = Vec::new();
    let mut frames = 0;
    while messages.len() < count {
        messages.extend(next_frame(socket).await);
        frames += 1;
    }
    assert_eq!(
        messages.len(),
        count,
        "{}",
        message_types(&messages).join(", ")
    );
    (messages, frames)
}

fn title_sections() -> WsSubscriptionMode {
    WsSubscriptionMode::Sections {
        sections: vec!["title".to_string()],
    }
}

fn subscribe(document_id: DocumentId, mode: WsSubscriptionMode) -> WsClientMessage {
    WsClientMessage::Subscribe {
        document_id,
        mode,
        state_vector: bytes::Bytes::new(),
    }
}

// FR-WS-015, FR-COLLAB-011, FR-SYNC-040: the subscriptions of one frame are
// each answered as if they came alone, in order, in shared frames; an
// unknown or unreadable document and an invalid request get their own
// error, and a key asked for twice keeps one subscription.
#[tokio::test]
async fn subscriptions_in_one_frame_are_answered_together() {
    let server = TestServer::start().await;
    let (bob_id, bob_token) = server.session("bob", "member").await;
    let mut pages = Vec::new();
    for title in ["First", "Second", "Third"] {
        let page = server
            .document(json!({"content_type": "page", "folder": WORKSPACE_FOLDER, "title": title}))
            .await;
        seed_page_shape(&server.state, page.id, title).await;
        server
            .grant(
                &SubjectId::user(bob_id),
                "document",
                &page.id.to_string(),
                "viewer",
            )
            .await;
        pages.push(page.id);
    }
    let hidden = server
        .document(json!({"content_type": "page", "folder": WORKSPACE_FOLDER}))
        .await
        .id;
    let unknown = DocumentId::new();
    let mut socket = server.connect(&bob_token).await;
    consume_initial_access(&mut socket).await;

    let requests = [
        subscribe(pages[0], title_sections()),
        subscribe(pages[1], title_sections()),
        subscribe(pages[2], WsSubscriptionMode::Stream),
        subscribe(unknown, title_sections()),
        subscribe(pages[0], title_sections()),
        subscribe(hidden, title_sections()),
        subscribe(
            pages[1],
            WsSubscriptionMode::Sections {
                sections: Vec::new(),
            },
        ),
    ];
    send_together(&mut socket, &requests).await;
    let (messages, frames) = next_messages(&mut socket, 11).await;
    assert!(frames < requests.len(), "{frames} frames");
    assert_eq!(
        message_types(&messages),
        [
            "subscribed",
            "section_event",
            "subscribed",
            "section_event",
            "subscribed",
            "update",
            "error",
            "subscribed",
            "section_event",
            "error",
            "error",
        ]
    );
    let messages: Vec<Value> = messages
        .iter()
        .map(|message| serde_json::to_value(message).unwrap())
        .collect();
    let named: Vec<&Value> = messages
        .iter()
        .map(|message| &message["document_id"])
        .collect();
    let expected: Vec<Value> = [
        pages[0], pages[0], pages[1], pages[1], pages[2], pages[2], unknown, pages[0], pages[0],
        hidden, pages[1],
    ]
    .iter()
    .map(|id| json!(id))
    .collect();
    assert_eq!(named, expected.iter().collect::<Vec<_>>());
    assert_eq!(messages[1]["value"], json!("First"));
    assert_eq!(messages[3]["value"], json!("Second"));
    assert_eq!(messages[8]["value"], json!("First"));
    for (index, text) in [
        (6, "Document not found"),
        (9, "Document not found"),
        (10, "At least one section is required"),
    ] {
        assert_eq!(
            messages[index]["message"],
            json!(text),
            "{}",
            messages[index]
        );
    }

    // The key asked for twice has one subscription: each change reaches it
    // once.
    for title in ["Renamed", "Renamed again"] {
        process_ws_message(
            &server.state,
            "session",
            pages[0],
            command(
                pages[0],
                json!({
                    "type": "set_section",
                    "operation": { "section": "title", "value": title }
                }),
            ),
            Some(UserId::new()),
            true,
        )
        .await
        .unwrap();
        let frame = next_frame(&mut socket).await;
        assert_eq!(message_types(&frame), ["section_event"]);
        assert_eq!(
            serde_json::to_value(&frame[0]).unwrap()["value"],
            json!(title)
        );
    }
}

// NFR-WS-005: a frame of 3 subscriptions and one of 30, to entries under the
// same chain of ancestors, read summaries, grants, and documents the same
// number of times.
#[tokio::test]
async fn a_frame_of_subscriptions_reads_storage_a_fixed_number_of_times() {
    let server = TestServer::start().await;
    let (bob_id, bob_token) = server.session("bob", "member").await;
    let page = server
        .document(json!({"content_type": "page", "folder": WORKSPACE_FOLDER}))
        .await
        .id;
    let list = server
        .document(json!({"content_type": "page", "parent": page}))
        .await
        .id;
    server
        .grant(
            &SubjectId::user(bob_id),
            "document",
            &page.to_string(),
            "viewer",
        )
        .await;
    let mut entries = Vec::new();
    for index in 0..33 {
        let entry = server
            .document(json!({"content_type": "page", "parent": list}))
            .await
            .id;
        seed_page_shape(&server.state, entry, &format!("Entry {index}")).await;
        entries.push(entry);
    }
    let mut socket = server.connect(&bob_token).await;
    consume_initial_access(&mut socket).await;

    let reads = || {
        (
            server.documents.summary_reads(),
            server.access.subject_reads(),
            server.documents.document_loads(),
        )
    };
    let mut costs = Vec::new();
    for batch in [&entries[..3], &entries[3..]] {
        let before = reads();
        let requests: Vec<WsClientMessage> = batch
            .iter()
            .map(|entry| subscribe(*entry, title_sections()))
            .collect();
        send_together(&mut socket, &requests).await;
        let (messages, _) = next_messages(&mut socket, 2 * batch.len()).await;
        assert!(
            message_types(&messages)
                .iter()
                .all(|kind| kind == "subscribed" || kind == "section_event"),
            "{}",
            message_types(&messages).join(", ")
        );
        let after = reads();
        costs.push((after.0 - before.0, after.1 - before.1, after.2 - before.2));
    }
    assert_eq!(costs[0], costs[1], "3 and 30 subscriptions");
    // The entries' summaries and one recursive ancestor read (the list and
    // the page together); the member's and role's grants in one query; one
    // load.
    assert_eq!(costs[1], (2, 1, 1));
}

// FR-WS-015, NFR-WS-005: a frame of more subscriptions than one batch takes
// is answered in full and in order, a batch of at most 256 at a time: what
// it reads from storage grows by one batch's reads per 256 subscriptions.
#[tokio::test]
async fn a_frame_of_more_subscriptions_than_a_batch_is_answered_a_batch_at_a_time() {
    let server = TestServer::start().await;
    let (bob_id, bob_token) = server.session("bob", "member").await;
    let page = server
        .document(json!({"content_type": "page", "folder": WORKSPACE_FOLDER}))
        .await
        .id;
    let list = server
        .document(json!({"content_type": "page", "parent": page}))
        .await
        .id;
    server
        .grant(
            &SubjectId::user(bob_id),
            "document",
            &page.to_string(),
            "viewer",
        )
        .await;
    let mut entries = Vec::new();
    for _ in 0..300 {
        entries.push(
            server
                .document(json!({"content_type": "page", "parent": list}))
                .await
                .id,
        );
    }
    let batches = entries.len().div_ceil(MAX_SUBSCRIBE_BATCH);
    assert_eq!(batches, 2);
    let mut socket = server.connect(&bob_token).await;
    consume_initial_access(&mut socket).await;

    let reads = || {
        (
            server.documents.summary_reads(),
            server.access.subject_reads(),
            server.documents.document_loads(),
        )
    };
    let before = reads();
    let requests: Vec<WsClientMessage> = entries
        .iter()
        .map(|entry| subscribe(*entry, WsSubscriptionMode::Stream))
        .collect();
    send_together(&mut socket, &requests).await;
    let (messages, _) = next_messages(&mut socket, 2 * entries.len()).await;
    let after = reads();

    let expected_types: Vec<&str> = entries
        .iter()
        .flat_map(|_| ["subscribed", "update"])
        .collect();
    assert_eq!(message_types(&messages), expected_types);
    let named: Vec<Value> = messages
        .iter()
        .map(|message| serde_json::to_value(message).unwrap()["document_id"].clone())
        .collect();
    let expected: Vec<Value> = entries
        .iter()
        .flat_map(|entry| [json!(entry), json!(entry)])
        .collect();
    assert_eq!(named, expected, "answered in order");
    // Per batch: the entries' summaries and one recursive ancestor read;
    // the member's and role's grants in one query; one load.
    assert_eq!(
        (after.0 - before.0, after.1 - before.1, after.2 - before.2),
        (2 * batches, batches, batches)
    );
}

// FR-WS-015: a document of a frame's subscriptions whose stored state does
// not decode is answered with the error a lone subscription to it gets,
// naming it; the other requests of the frame are served.
#[tokio::test]
async fn a_document_that_does_not_decode_fails_alone_in_a_frame_of_subscriptions() {
    let server = TestServer::start().await;
    let (bob_id, bob_token) = server.session("bob", "member").await;
    let mut pages = Vec::new();
    for title in ["First", "Second", "Third"] {
        let page = server
            .document(json!({"content_type": "page", "folder": WORKSPACE_FOLDER, "title": title}))
            .await;
        seed_page_shape(&server.state, page.id, title).await;
        server
            .grant(
                &SubjectId::user(bob_id),
                "document",
                &page.id.to_string(),
                "viewer",
            )
            .await;
        pages.push(page.id);
    }
    server.documents.corrupt_document(pages[1]).await;
    let mut socket = server.connect(&bob_token).await;
    consume_initial_access(&mut socket).await;

    send_together(&mut socket, &[subscribe(pages[1], title_sections())]).await;
    let (alone, _) = next_messages(&mut socket, 1).await;
    assert_eq!(message_types(&alone), ["error"]);
    let alone = serde_json::to_value(&alone[0]).unwrap();
    assert_eq!(alone["document_id"], json!(pages[1]));
    assert_eq!(alone["message"], json!(INTERNAL_ERROR_MESSAGE));

    send_together(
        &mut socket,
        &[
            subscribe(pages[0], title_sections()),
            subscribe(pages[1], title_sections()),
            subscribe(pages[2], WsSubscriptionMode::Stream),
        ],
    )
    .await;
    let (messages, _) = next_messages(&mut socket, 5).await;
    assert_eq!(
        message_types(&messages),
        [
            "subscribed",
            "section_event",
            "error",
            "subscribed",
            "update"
        ]
    );
    let messages: Vec<Value> = messages
        .iter()
        .map(|message| serde_json::to_value(message).unwrap())
        .collect();
    assert_eq!(messages[1]["value"], json!("First"));
    assert_eq!(messages[2], alone, "the error a lone subscription gets");
    assert_eq!(messages[3]["document_id"], json!(pages[2]));
}

// FR-COLLAB-019: storing a content update makes neither its writer nor the
// document's other subscribers check access again: what access depends on
// is not in the CRDT.
#[tokio::test]
async fn a_content_update_makes_no_subscriber_check_access_again() {
    let server = TestServer::start().await;
    let (bob_id, bob_token) = server.session("bob", "member").await;
    let page = server
        .document(json!({"content_type": "page", "folder": WORKSPACE_FOLDER}))
        .await
        .id;
    seed_page_shape(&server.state, page, "Page").await;
    server
        .grant(
            &SubjectId::user(bob_id),
            "document",
            &page.to_string(),
            "editor",
        )
        .await;
    let mut writer = server.connect(&bob_token).await;
    consume_initial_access(&mut writer).await;
    let mut reader = server.connect(&bob_token).await;
    consume_initial_access(&mut reader).await;
    send_together(&mut writer, &[subscribe(page, WsSubscriptionMode::Stream)]).await;
    next_messages(&mut writer, 2).await;
    send_together(&mut reader, &[subscribe(page, WsSubscriptionMode::Stream)]).await;
    next_messages(&mut reader, 2).await;

    let reads = || {
        (
            server.documents.summary_reads(),
            server.access.subject_reads(),
        )
    };
    let before = reads();
    for title in ["One", "Two", "Three"] {
        let update = edit_update(&server.state, page, "title", json!(title)).await;
        send_update(&mut writer, page, &update).await;
        assert_eq!(
            next_update_answer(&mut writer).await["type"],
            json!("update_ack")
        );
        next_relayed_update(&mut reader, page).await;
    }
    // Room for a check the relay would have started.
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(reads(), before);
}

// NFR-WS-005, FR-COLLAB-004: once the two-second window has passed, the
// first write checks access for every document of the connection whose
// check is due, in one batch; edits to the others in the window read
// nothing.
#[tokio::test]
async fn a_burst_of_edits_checks_write_access_once_per_window() {
    let server = TestServer::start().await;
    let (bob_id, bob_token) = server.session("bob", "member").await;
    let page = server
        .document(json!({"content_type": "page", "folder": WORKSPACE_FOLDER}))
        .await
        .id;
    let list = server
        .document(json!({"content_type": "page", "parent": page}))
        .await
        .id;
    server
        .grant(
            &SubjectId::user(bob_id),
            "document",
            &page.to_string(),
            "editor",
        )
        .await;
    let mut entries = Vec::new();
    for index in 0..20 {
        let entry = server
            .document(json!({"content_type": "page", "parent": list}))
            .await
            .id;
        seed_page_shape(&server.state, entry, &format!("Entry {index}")).await;
        entries.push(entry);
    }
    let mut socket = server.connect(&bob_token).await;
    consume_initial_access(&mut socket).await;
    let requests: Vec<WsClientMessage> = entries
        .iter()
        .map(|entry| subscribe(*entry, WsSubscriptionMode::Stream))
        .collect();
    send_together(&mut socket, &requests).await;
    next_messages(&mut socket, 2 * entries.len()).await;
    tokio::time::sleep(Duration::from_millis(2_100)).await;

    let reads = || {
        (
            server.documents.summary_reads(),
            server.access.subject_reads(),
        )
    };
    let before = reads();
    for (index, entry) in entries.iter().enumerate() {
        let update = edit_update(
            &server.state,
            *entry,
            "title",
            json!(format!("Edited {index}")),
        )
        .await;
        send_update(&mut socket, *entry, &update).await;
        assert_eq!(
            next_update_answer(&mut socket).await["type"],
            json!("update_ack")
        );
    }
    let after = reads();
    // One check for all twenty: their summaries, then the list and page in
    // one recursive ancestor read; the member's and role's grants in one query.
    assert_eq!((after.0 - before.0, after.1 - before.1), (2, 1));
}

// FR-COLLAB-004, NFR-WS-005: a write check covers the written document and
// at most 255 others whose check is due: those the connection can write
// first, then the longest unchecked. A document checked within the last two
// seconds is not among them, and a document is named once however many
// modes it is subscribed in.
#[tokio::test]
async fn a_write_check_covers_a_bounded_batch_of_due_documents() {
    let start = Instant::now();
    let at = |millis: u64| start + Duration::from_millis(millis);
    let now = at(100_000);
    let mut subscriptions = std::collections::HashMap::new();
    let mut add = |document_id: DocumentId, mode: WsSubscriptionMode, can_write, checked| {
        subscriptions.insert(
            (document_id, mode.clone()),
            Subscription::checked_for_test(document_id, mode, can_write, checked),
        );
    };
    let written = DocumentId::new();
    add(written, WsSubscriptionMode::Stream, true, at(0));
    add(written, title_sections(), true, at(0));
    // Writable and due, checked over the last 50 seconds.
    let writable: Vec<DocumentId> = (0..200).map(|_| DocumentId::new()).collect();
    for (index, id) in writable.iter().enumerate() {
        add(
            *id,
            WsSubscriptionMode::Stream,
            true,
            at(index as u64 * 250),
        );
    }
    // Read-only and due, all checked before the writable ones; the oldest
    // first.
    let read_only: Vec<DocumentId> = (0..100).map(|_| DocumentId::new()).collect();
    for (index, id) in read_only.iter().enumerate() {
        add(*id, title_sections(), false, at(index as u64));
    }
    // Writable but checked less than two seconds ago.
    let fresh: Vec<DocumentId> = (0..10).map(|_| DocumentId::new()).collect();
    for id in &fresh {
        add(*id, WsSubscriptionMode::Stream, true, at(99_000));
    }

    let batch = write_check_batch(&subscriptions, written, now);
    assert_eq!(batch.len(), MAX_WRITE_CHECK_BATCH);
    assert_eq!(batch[0], written);
    let others: std::collections::HashSet<DocumentId> = batch[1..].iter().copied().collect();
    assert_eq!(others.len(), batch.len() - 1, "each document once");
    let expected: std::collections::HashSet<DocumentId> = writable
        .iter()
        .chain(&read_only[..MAX_WRITE_CHECK_BATCH - 1 - writable.len()])
        .copied()
        .collect();
    assert_eq!(others, expected);

    // With fewer due than the cap, every due document is covered.
    // Due at 2.1 s: everything checked in the first 100 ms.
    let few = write_check_batch(&subscriptions, fresh[0], at(2_100));
    let mut covered = few[1..].to_vec();
    covered.sort_unstable();
    let mut due: Vec<DocumentId> = [written]
        .into_iter()
        .chain(read_only.iter().copied())
        .chain(writable[..1].iter().copied())
        .collect();
    due.sort_unstable();
    assert_eq!((few[0], covered), (fresh[0], due));
}
