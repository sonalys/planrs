use axum::{Json, body::to_bytes, extract::State, http::StatusCode};
use chrono::{TimeZone, Utc};
use planrs_automation::{EmittedNotification, TriggerNotificationSpec, TriggerOwnerKind};
use serde_json::{Value, json};

use super::*;
use crate::{
    controller::{
        graphql::{GraphqlRequest, execute_graphql},
        notifications::{dispatch_automation_notifications, dispatch_trigger_notification},
    },
    ports::repository::ClaimedTrigger,
};

async fn graphql_call(
    state: &Arc<AppState>,
    user: Option<Extension<AuthenticatedUser>>,
    query: String,
) -> Value {
    let response = execute_graphql(
        State(state.clone()),
        user,
        Json(GraphqlRequest {
            query,
            variables: None,
            operation_name: None,
        }),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    serde_json::from_slice(&to_bytes(response.into_body(), usize::MAX).await.unwrap()).unwrap()
}

#[tokio::test]
async fn mention_and_reply_notifications_dispatch_and_push_over_ws() {
    let server = TestServer::start().await;
    let (alice_id, alice_token) = server.session("alice", "member").await;
    let (bob_id, bob_token) = server.session("bob", "member").await;
    let (charlie_id, charlie_token) = server.session("charlie", "member").await;

    let doc = server
        .document(json!({ "title": "Roadmap", "folder": PROJECTS_FOLDER }))
        .await;
    server
        .grant(
            &SubjectId::group("member"),
            "document",
            &doc.id.to_string(),
            "editor",
        )
        .await;

    let mut alice_ws = server.connect(&alice_token).await;
    consume_initial_access(&mut alice_ws).await;
    let mut bob_ws = server.connect(&bob_token).await;
    consume_initial_access(&mut bob_ws).await;
    let mut charlie_ws = server.connect(&charlie_token).await;
    consume_initial_access(&mut charlie_ws).await;

    subscribe_outcome(&mut alice_ws, doc.id, json!({ "kind": "stream" })).await;
    subscribe_outcome(&mut charlie_ws, doc.id, json!({ "kind": "stream" })).await;

    let mut crdt = server
        .state
        .dependencies
        .document_repository
        .load_document(doc.id)
        .await
        .unwrap()
        .unwrap()
        .into_document();
    let before = crdt.state_vector();
    crdt.set_property("title", &json!("Roadmap")).unwrap();
    crdt.add_block(
        &json!({
            "id": "comments-1",
            "type": "comments",
            "comments": { "title": "Discussion" },
        }),
        None,
        None,
    )
    .unwrap();
    crdt.add_block(
        &json!({
            "id": "c-root",
            "type": "comment",
            "author": alice_id.to_string(),
            "body": format!("<p>Hey <span data-user-id=\"{bob_id}\" class=\"user-mention\">@</span> check this</p>"),
            "createdAt": "2026-12-15T10:00:00Z",
        }),
        None,
        Some("comments-1"),
    )
    .unwrap();
    let update = crdt.encode_state_since(&before);
    send_update(&mut alice_ws, doc.id, &update).await;

    let pushed = next_text_of_type(&mut bob_ws, "notifications_changed").await;
    assert_eq!(pushed["notification"]["kind"], json!("mention"));
    assert_eq!(
        pushed["notification"]["title"],
        json!("alice mentioned you in Roadmap")
    );
    assert_eq!(pushed["notification"]["body"], json!("Hey @bob check this"));
    assert_eq!(pushed["notification"]["action"]["kind"], json!("redirect"));
    assert_eq!(
        pushed["notification"]["action"]["document_id"],
        json!(doc.id.to_string())
    );
    assert_eq!(
        pushed["notification"]["action"]["block_id"],
        json!("c-root")
    );

    let mut charlie_crdt = server
        .state
        .dependencies
        .document_repository
        .load_document(doc.id)
        .await
        .unwrap()
        .unwrap()
        .into_document();
    let before_reply = charlie_crdt.state_vector();
    charlie_crdt
        .add_block(
            &json!({
                "id": "c-reply",
                "type": "comment",
                "author": charlie_id.to_string(),
                "body": format!("<p>Sounds good <span data-user-id=\"{alice_id}\">@alice</span>!</p>"),
                "createdAt": "2026-12-15T10:05:00Z",
                "replyTo": "c-root",
            }),
            None,
            Some("comments-1"),
        )
        .unwrap();
    let reply_update = charlie_crdt.encode_state_since(&before_reply);
    send_update(&mut charlie_ws, doc.id, &reply_update).await;

    let alice_push = next_text_of_type(&mut alice_ws, "notifications_changed").await;
    assert_eq!(alice_push["notification"]["kind"], json!("comment_reply"));
    assert_eq!(
        alice_push["notification"]["action"]["block_id"],
        json!("c-reply")
    );

    let alice_list = graphql_call(
        &server.state,
        authenticated(alice_id, "alice", "member"),
        "{ myNotifications { items { kind title body actionJson } } }".to_string(),
    )
    .await;
    let alice_items = alice_list["data"]["myNotifications"]["items"]
        .as_array()
        .unwrap();
    assert_eq!(alice_items.len(), 1);
    assert_eq!(alice_items[0]["kind"], json!("comment_reply"));

    let charlie_list = graphql_call(
        &server.state,
        authenticated(charlie_id, "charlie", "member"),
        "{ myNotifications { items { id } } }".to_string(),
    )
    .await;
    assert_eq!(
        charlie_list["data"]["myNotifications"]["items"]
            .as_array()
            .unwrap()
            .len(),
        0
    );
}

#[tokio::test]
async fn private_document_notifications_require_read_access() {
    let server = TestServer::start().await;
    let (alice_id, alice_token) = server.session("alice", "member").await;
    let (bob_id, _bob_token) = server.session("bob", "member").await;

    let doc = server
        .document(json!({ "name": "Secret", "folder": PRIVATE_FOLDER }))
        .await;
    server
        .grant(
            &SubjectId::user(alice_id),
            "document",
            &doc.id.to_string(),
            "owner",
        )
        .await;

    let mut alice_ws = server.connect(&alice_token).await;
    consume_initial_access(&mut alice_ws).await;
    subscribe_outcome(&mut alice_ws, doc.id, json!({ "kind": "stream" })).await;

    let update = edit_update(
        &server.state,
        doc.id,
        "Owner",
        json!({ "$user": bob_id.to_string() }),
    )
    .await;
    send_update(&mut alice_ws, doc.id, &update).await;
    let _ = next_text_of_type(&mut alice_ws, "update_ack").await;

    let bob_list = graphql_call(
        &server.state,
        authenticated(bob_id, "bob", "member"),
        "{ myNotifications { items { id } } }".to_string(),
    )
    .await;
    assert_eq!(
        bob_list["data"]["myNotifications"]["items"]
            .as_array()
            .unwrap()
            .len(),
        0
    );
}

#[tokio::test]
async fn notification_read_cursor_advances_monotonically_and_pushes() {
    let server = TestServer::start().await;
    let (alice_id, alice_token) = server.session("alice", "member").await;
    let mut alice_ws = server.connect(&alice_token).await;
    consume_initial_access(&mut alice_ws).await;

    let first = graphql_call(
        &server.state,
        authenticated(alice_id, "alice", "member"),
        "mutation { setMyNotificationReadCursor(readAt: \"2026-12-15T12:00:00Z\", notificationId: \"n-2\") { readAt notificationId } }".to_string(),
    )
    .await;
    assert_eq!(
        first["data"]["setMyNotificationReadCursor"]["notificationId"],
        json!("n-2")
    );

    let ws_push = next_text_of_type(&mut alice_ws, "notifications_changed").await;
    assert_eq!(ws_push["read_cursor"]["notification_id"], json!("n-2"));

    let older = graphql_call(
        &server.state,
        authenticated(alice_id, "alice", "member"),
        "mutation { setMyNotificationReadCursor(readAt: \"2026-12-15T11:00:00Z\", notificationId: \"n-1\") { readAt notificationId } }".to_string(),
    )
    .await;
    assert_eq!(
        older["data"]["setMyNotificationReadCursor"]["notificationId"],
        json!("n-2")
    );

    let same_ts_all = graphql_call(
        &server.state,
        authenticated(alice_id, "alice", "member"),
        "mutation { setMyNotificationReadCursor(readAt: \"2026-12-15T12:00:00Z\") { readAt notificationId } }".to_string(),
    )
    .await;
    assert_eq!(
        same_ts_all["data"]["setMyNotificationReadCursor"]["notificationId"],
        Value::Null
    );
}

#[tokio::test]
async fn notification_read_cursor_rejects_far_future_and_clamps_small_clock_skew() {
    let server = TestServer::start().await;
    let (alice_id, _alice_token) = server.session("alice", "member").await;

    let far_future = graphql_call(
        &server.state,
        authenticated(alice_id, "alice", "member"),
        "mutation { setMyNotificationReadCursor(readAt: \"2099-12-31T23:59:59Z\") { readAt notificationId } }".to_string(),
    )
    .await;
    assert_eq!(
        far_future["errors"][0]["extensions"]["code"],
        json!("BAD_REQUEST"),
        "{far_future}"
    );
    assert!(
        server
            .state
            .dependencies
            .user_repository
            .get_notification_read_cursor(alice_id)
            .await
            .unwrap()
            .is_none()
    );

    let slight_skew = (Utc::now() + chrono::Duration::seconds(30)).to_rfc3339();
    let clamped = graphql_call(
        &server.state,
        authenticated(alice_id, "alice", "member"),
        format!(
            "mutation {{ setMyNotificationReadCursor(readAt: \"{slight_skew}\", notificationId: \"n-skew\") {{ readAt notificationId }} }}"
        ),
    )
    .await;
    assert!(
        clamped["errors"].as_array().is_none_or(Vec::is_empty),
        "{clamped}"
    );
    let after = Utc::now();
    let stored_at = chrono::DateTime::parse_from_rfc3339(
        clamped["data"]["setMyNotificationReadCursor"]["readAt"]
            .as_str()
            .unwrap(),
    )
    .unwrap()
    .with_timezone(&Utc);
    assert!(
        stored_at <= after,
        "clamped readAt {stored_at} must not exceed server now {after}"
    );
    assert_eq!(
        clamped["data"]["setMyNotificationReadCursor"]["notificationId"],
        Value::Null
    );

    let (bob_id, _) = server.session("bob", "member").await;
    let non_utc_valid = graphql_call(
        &server.state,
        authenticated(bob_id, "bob", "member"),
        "mutation { setMyNotificationReadCursor(readAt: \"2026-12-15T17:00:00+05:00\", notificationId: \"n-tz\") { readAt notificationId } }".to_string(),
    )
    .await;
    assert!(
        non_utc_valid["errors"].as_array().is_none_or(Vec::is_empty),
        "{non_utc_valid}"
    );
    assert_eq!(
        non_utc_valid["data"]["setMyNotificationReadCursor"]["readAt"],
        json!("2026-12-15T12:00:00+00:00")
    );
    assert_eq!(
        non_utc_valid["data"]["setMyNotificationReadCursor"]["notificationId"],
        json!("n-tz")
    );

    for bad_read_at in ["2099-12-31T23:59:59+05:00", "not-a-timestamp", ""] {
        let rejected = graphql_call(
            &server.state,
            authenticated(bob_id, "bob", "member"),
            format!(
                "mutation {{ setMyNotificationReadCursor(readAt: \"{bad_read_at}\") {{ readAt }} }}"
            ),
        )
        .await;
        assert_eq!(
            rejected["errors"][0]["extensions"]["code"],
            json!("BAD_REQUEST"),
            "expected BAD_REQUEST for readAt={bad_read_at:?}: {rejected}"
        );
    }
}

#[tokio::test]
async fn trigger_and_automation_notifications_dispatch_with_dedup() {
    let server = TestServer::start().await;
    let (alice_id, _alice_token) = server.session("alice", "member").await;
    let doc = server
        .document(json!({ "name": "Ops", "folder": PROJECTS_FOLDER }))
        .await;
    server
        .grant(
            &SubjectId::user(alice_id),
            "document",
            &doc.id.to_string(),
            "editor",
        )
        .await;

    let fire_at = Utc.with_ymd_and_hms(2026, 12, 15, 9, 0, 0).unwrap();
    let claimed = ClaimedTrigger {
        document_id: doc.id,
        owner_kind: TriggerOwnerKind::Block,
        owner_id: "task-1".to_string(),
        trigger_kind: "recurring.task_due".to_string(),
        slot_key: String::new(),
        parent_block_id: Some("rec-1".to_string()),
        fire_at,
        occurrence_key: Some("count:0@1797325200000".to_string()),
        dependencies: Vec::new(),
        notification: Some(TriggerNotificationSpec {
            title: "Task due: Backup DB".to_string(),
            body: "Backup DB is now due.".to_string(),
            recipient_user_ids: vec![alice_id.to_string()],
            urgency: Some("normal".to_string()),
            tag: Some("recurring:task-1".to_string()),
            sound: None,
        }),
        automations: Vec::new(),
    };
    dispatch_trigger_notification(&server.state, &claimed).await;
    dispatch_trigger_notification(&server.state, &claimed).await;

    let linked_doc = server
        .document(json!({ "title": "Target Page", "folder": PROJECTS_FOLDER }))
        .await;
    server
        .grant(
            &SubjectId::user(alice_id),
            "document",
            &linked_doc.id.to_string(),
            "viewer",
        )
        .await;
    dispatch_automation_notifications(
        &server.state,
        doc.id,
        alice_id,
        "Alert rule",
        &[EmittedNotification {
            title: "Threshold exceeded".to_string(),
            body: "Check budget".to_string(),
            recipients: vec![],
            document_id: Some(linked_doc.id.to_string()),
            block_id: Some("blk-9".to_string()),
            property: Some("Budget".to_string()),
            action_label: Some("Review budget".to_string()),
        }],
    )
    .await;

    let page = graphql_call(
        &server.state,
        authenticated(alice_id, "alice", "member"),
        "{ myNotifications { items { kind title body dedupKey actionJson } } }".to_string(),
    )
    .await;
    let items = page["data"]["myNotifications"]["items"].as_array().unwrap();
    assert_eq!(items.len(), 2);
    assert_eq!(items[0]["kind"], json!("automation"));
    assert_eq!(items[0]["title"], json!("Threshold exceeded"));
    let action: serde_json::Value =
        serde_json::from_str(items[0]["actionJson"].as_str().unwrap()).unwrap();
    assert_eq!(
        action,
        json!({
            "kind": "redirect",
            "document_id": linked_doc.id.to_string(),
            "block_id": "blk-9",
            "property": "Budget",
            "label": "Review budget",
        })
    );
    assert_eq!(items[1]["kind"], json!("recurring_task_due"));
    assert_eq!(
        items[1]["dedupKey"],
        json!(format!("recurring:{}:task-1:count:0@1797325200000", doc.id))
    );
}

#[tokio::test]
async fn deduplicates_repeated_tags_cut_paste_and_delete_undo() {
    let server = TestServer::start().await;
    let (alice_id, alice_token) = server.session("alice", "member").await;
    let (bob_id, _) = server.session("bob", "member").await;
    let (charlie_id, charlie_token) = server.session("charlie", "member").await;

    let doc = server
        .document(json!({ "title": "Spec", "folder": PROJECTS_FOLDER }))
        .await;
    server
        .grant(
            &SubjectId::group("member"),
            "document",
            &doc.id.to_string(),
            "editor",
        )
        .await;

    let mut alice_ws = server.connect(&alice_token).await;
    consume_initial_access(&mut alice_ws).await;
    let mut charlie_ws = server.connect(&charlie_token).await;
    consume_initial_access(&mut charlie_ws).await;
    subscribe_outcome(&mut alice_ws, doc.id, json!({ "kind": "stream" })).await;
    subscribe_outcome(&mut charlie_ws, doc.id, json!({ "kind": "stream" })).await;

    let mut crdt = server
        .state
        .dependencies
        .document_repository
        .load_document(doc.id)
        .await
        .unwrap()
        .unwrap()
        .into_document();
    let before = crdt.state_vector();
    crdt.set_property("title", &json!("Spec")).unwrap();
    crdt.add_block(
        &json!({ "id": "comments-1", "type": "comments", "comments": { "title": "Discussion" } }),
        None,
        None,
    )
    .unwrap();
    crdt.add_block(
        &json!({
            "id": "c-multi",
            "type": "comment",
            "author": alice_id.to_string(),
            "body": format!(
                "<p>Ping <span data-user-id=\"{bob_id}\">@</span> and again <span data-user-id=\"{bob_id}\">@</span></p>"
            ),
            "createdAt": "2026-12-15T10:00:00Z",
        }),
        None,
        Some("comments-1"),
    )
    .unwrap();
    crdt.add_block(&json!({ "id": "list-1", "type": "checklist" }), None, None)
        .unwrap();
    crdt.add_blocks(&[crate::crdt::NewBlock {
        block: json!({
            "id": "entry-1",
            "type": "entry",
            "label": "",
            "checked": false,
        }),
        parent: Some("list-1".to_string()),
        before: None,
        label: Some(format!(
            r#"<rich-text v="1"><p>Review with <mention label="" user="{bob_id}"/></p></rich-text>"#
        )),
    }])
    .unwrap();
    send_update(&mut alice_ws, doc.id, &crdt.encode_state_since(&before)).await;
    next_text_of_type(&mut alice_ws, "update_ack").await;

    let mut charlie_crdt = server
        .state
        .dependencies
        .document_repository
        .load_document(doc.id)
        .await
        .unwrap()
        .unwrap()
        .into_document();
    let before_reply = charlie_crdt.state_vector();
    charlie_crdt
        .add_block(
            &json!({
                "id": "c-reply",
                "type": "comment",
                "author": charlie_id.to_string(),
                "body": format!(
                    "<p>Replying to <span data-user-id=\"{alice_id}\">@</span> and <span data-user-id=\"{alice_id}\">@</span></p>"
                ),
                "createdAt": "2026-12-15T10:05:00Z",
                "replyTo": "c-multi",
            }),
            None,
            Some("comments-1"),
        )
        .unwrap();
    send_update(
        &mut charlie_ws,
        doc.id,
        &charlie_crdt.encode_state_since(&before_reply),
    )
    .await;
    next_text_of_type(&mut charlie_ws, "update_ack").await;

    let bob_before = graphql_call(
        &server.state,
        authenticated(bob_id, "bob", "member"),
        "{ myNotifications { items { kind body } } }".to_string(),
    )
    .await;
    assert_eq!(
        bob_before["data"]["myNotifications"]["items"]
            .as_array()
            .unwrap()
            .len(),
        2
    );

    let alice_before = graphql_call(
        &server.state,
        authenticated(alice_id, "alice", "member"),
        "{ myNotifications { items { kind body } } }".to_string(),
    )
    .await;
    assert_eq!(
        alice_before["data"]["myNotifications"]["items"]
            .as_array()
            .unwrap()
            .len(),
        1
    );

    let mut cut_crdt = server
        .state
        .dependencies
        .document_repository
        .load_document(doc.id)
        .await
        .unwrap()
        .unwrap()
        .into_document();
    let before_cut = cut_crdt.state_vector();
    cut_crdt.remove_block("comments-1").unwrap();
    cut_crdt.remove_block("list-1").unwrap();
    send_update(
        &mut alice_ws,
        doc.id,
        &cut_crdt.encode_state_since(&before_cut),
    )
    .await;
    next_text_of_type(&mut alice_ws, "update_ack").await;

    let before_paste = cut_crdt.state_vector();
    cut_crdt
        .add_block(
            &json!({ "id": "comments-pasted", "type": "comments", "comments": { "title": "Discussion" } }),
            None,
            None,
        )
        .unwrap();
    cut_crdt
        .add_block(
            &json!({
                "id": "c-multi-pasted",
                "type": "comment",
                "author": alice_id.to_string(),
                "body": format!(
                    "<p>Ping <span data-user-id=\"{bob_id}\">@</span> and again <span data-user-id=\"{bob_id}\">@</span></p>"
                ),
                "createdAt": "2026-12-15T10:00:00Z",
            }),
            None,
            Some("comments-pasted"),
        )
        .unwrap();
    cut_crdt
        .add_block(
            &json!({
                "id": "c-reply-pasted",
                "type": "comment",
                "author": charlie_id.to_string(),
                "body": format!(
                    "<p>Replying to <span data-user-id=\"{alice_id}\">@</span> and <span data-user-id=\"{alice_id}\">@</span></p>"
                ),
                "createdAt": "2026-12-15T10:05:00Z",
                "replyTo": "c-multi-pasted",
            }),
            None,
            Some("comments-pasted"),
        )
        .unwrap();
    cut_crdt
        .add_block(
            &json!({ "id": "list-pasted", "type": "checklist" }),
            None,
            None,
        )
        .unwrap();
    cut_crdt
        .add_blocks(&[crate::crdt::NewBlock {
            block: json!({
                "id": "entry-pasted",
                "type": "entry",
                "label": "",
                "checked": false,
            }),
            parent: Some("list-pasted".to_string()),
            before: None,
            label: Some(format!(
                r#"<rich-text v="1"><p>Review with <mention label="" user="{bob_id}"/></p></rich-text>"#
            )),
        }])
        .unwrap();
    send_update(
        &mut alice_ws,
        doc.id,
        &cut_crdt.encode_state_since(&before_paste),
    )
    .await;
    next_text_of_type(&mut alice_ws, "update_ack").await;

    let before_del = cut_crdt.state_vector();
    cut_crdt.remove_block("entry-pasted").unwrap();
    send_update(
        &mut alice_ws,
        doc.id,
        &cut_crdt.encode_state_since(&before_del),
    )
    .await;
    next_text_of_type(&mut alice_ws, "update_ack").await;

    let before_undo = cut_crdt.state_vector();
    cut_crdt
        .add_blocks(&[crate::crdt::NewBlock {
            block: json!({
                "id": "entry-pasted",
                "type": "entry",
                "label": "",
                "checked": false,
            }),
            parent: Some("list-pasted".to_string()),
            before: None,
            label: Some(format!(
                r#"<rich-text v="1"><p>Review with <mention label="" user="{bob_id}"/></p></rich-text>"#
            )),
        }])
        .unwrap();
    send_update(
        &mut alice_ws,
        doc.id,
        &cut_crdt.encode_state_since(&before_undo),
    )
    .await;
    next_text_of_type(&mut alice_ws, "update_ack").await;

    let bob_after = graphql_call(
        &server.state,
        authenticated(bob_id, "bob", "member"),
        "{ myNotifications { items { kind body } } }".to_string(),
    )
    .await;
    assert_eq!(
        bob_after["data"]["myNotifications"]["items"]
            .as_array()
            .unwrap()
            .len(),
        2
    );

    let alice_after = graphql_call(
        &server.state,
        authenticated(alice_id, "alice", "member"),
        "{ myNotifications { items { kind body } } }".to_string(),
    )
    .await;
    assert_eq!(
        alice_after["data"]["myNotifications"]["items"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
}

#[tokio::test]
async fn tagging_a_group_notifies_every_readable_member_without_duplicates() {
    let server = TestServer::start().await;
    let (alice_id, alice_token) = server.session("alice", "member").await;
    let (bob_id, _) = server.session("bob", "member").await;
    let (carol_id, _) = server.session("carol", "member").await;
    let (dave_id, _) = server.session("dave", "member").await;
    let (eve_id, _) = server.session("eve", "member").await;

    server
        .state
        .dependencies
        .user_repository
        .create_group("engineering")
        .await
        .unwrap();

    for (uid, groups) in [
        (
            alice_id,
            vec!["member".to_string(), "engineering".to_string()],
        ),
        (
            bob_id,
            vec!["member".to_string(), "engineering".to_string()],
        ),
        (
            carol_id,
            vec!["member".to_string(), "engineering".to_string()],
        ),
        (
            dave_id,
            vec!["member".to_string(), "engineering".to_string()],
        ),
        (eve_id, vec!["member".to_string()]),
    ] {
        let user = server
            .state
            .dependencies
            .user_repository
            .get_user_by_id(uid)
            .await
            .unwrap()
            .unwrap();
        let summary = crate::ports::repository::UserSummary {
            id: user.id,
            groups,
            username: user.username,
            profile: user.profile,
        };
        server
            .state
            .dependencies
            .user_repository
            .update_user(&summary)
            .await
            .unwrap();
    }

    let doc = server
        .document(json!({ "title": "Release Plan", "folder": PROJECTS_FOLDER }))
        .await;
    for uid in [alice_id, bob_id, carol_id, eve_id] {
        server
            .grant(
                &SubjectId::user(uid),
                "document",
                &doc.id.to_string(),
                "editor",
            )
            .await;
    }

    let mut alice_ws = server.connect(&alice_token).await;
    consume_initial_access(&mut alice_ws).await;
    subscribe_outcome(&mut alice_ws, doc.id, json!({ "kind": "stream" })).await;

    let mut crdt = server
        .state
        .dependencies
        .document_repository
        .load_document(doc.id)
        .await
        .unwrap()
        .unwrap()
        .into_document();
    let initial_sv = crdt.state_vector();
    crdt.set_property("title", &json!("Release Plan")).unwrap();
    crdt.add_blocks(&[
        crate::crdt::NewBlock {
            block: json!({ "id": "comments-grp", "type": "comments" }),
            parent: None,
            before: None,
            label: None,
        },
        crate::crdt::NewBlock {
            block: json!({
                "id": "comment-grp-1",
                "type": "comment",
                "author": alice_id.to_string(),
                "body": format!(
                    "<p>Heads up <span data-user-id=\"{bob_id}\">@bob</span> and <span data-user-id=\"group:engineering\" class=\"user-mention group-mention\">@engineering</span>!</p>"
                ),
                "createdAt": "2026-12-15T19:00:00Z",
            }),
            parent: Some("comments-grp".to_string()),
            before: None,
            label: None,
        },
    ])
    .unwrap();
    send_update(&mut alice_ws, doc.id, &crdt.encode_state_since(&initial_sv)).await;
    next_text_of_type(&mut alice_ws, "update_ack").await;

    let alice_items = graphql_call(
        &server.state,
        authenticated(alice_id, "alice", "member"),
        "{ myNotifications { items { kind title body } } }".to_string(),
    )
    .await;
    assert_eq!(
        alice_items["data"]["myNotifications"]["items"]
            .as_array()
            .unwrap()
            .len(),
        0
    );

    let bob_items = graphql_call(
        &server.state,
        authenticated(bob_id, "bob", "member"),
        "{ myNotifications { items { kind title body } } }".to_string(),
    )
    .await;
    let bob_list = bob_items["data"]["myNotifications"]["items"]
        .as_array()
        .unwrap();
    assert_eq!(bob_list.len(), 1);
    assert_eq!(
        bob_list[0]["title"],
        json!("alice mentioned you in Release Plan")
    );

    let carol_items = graphql_call(
        &server.state,
        authenticated(carol_id, "carol", "member"),
        "{ myNotifications { items { kind title body } } }".to_string(),
    )
    .await;
    let carol_list = carol_items["data"]["myNotifications"]["items"]
        .as_array()
        .unwrap();
    assert_eq!(carol_list.len(), 1);
    assert_eq!(
        carol_list[0]["title"],
        json!("alice mentioned @engineering in Release Plan")
    );
    assert!(
        carol_list[0]["body"]
            .as_str()
            .unwrap()
            .contains("@engineering")
    );

    let dave_items = graphql_call(
        &server.state,
        authenticated(dave_id, "dave", "member"),
        "{ myNotifications { items { kind title body } } }".to_string(),
    )
    .await;
    assert_eq!(
        dave_items["data"]["myNotifications"]["items"]
            .as_array()
            .unwrap()
            .len(),
        0
    );

    let eve_items = graphql_call(
        &server.state,
        authenticated(eve_id, "eve", "member"),
        "{ myNotifications { items { kind title body } } }".to_string(),
    )
    .await;
    assert_eq!(
        eve_items["data"]["myNotifications"]["items"]
            .as_array()
            .unwrap()
            .len(),
        0
    );

    let bob_before = graphql_call(
        &server.state,
        authenticated(bob_id, "bob", "member"),
        "{ myNotifications { items { id readAt } } }".to_string(),
    )
    .await;
    let bob_notif_id = bob_before["data"]["myNotifications"]["items"][0]["id"]
        .as_str()
        .unwrap()
        .to_string();
    assert!(bob_before["data"]["myNotifications"]["items"][0]["readAt"].is_null());

    let marked = graphql_call(
        &server.state,
        authenticated(bob_id, "bob", "member"),
        format!("mutation {{ markMyNotificationRead(id: \"{bob_notif_id}\") {{ id readAt }} }}"),
    )
    .await;
    assert_eq!(
        marked["data"]["markMyNotificationRead"]["id"],
        json!(bob_notif_id)
    );
    assert!(
        marked["data"]["markMyNotificationRead"]["readAt"]
            .as_str()
            .is_some()
    );

    let bob_after = graphql_call(
        &server.state,
        authenticated(bob_id, "bob", "member"),
        "{ myNotifications { items { id readAt } } }".to_string(),
    )
    .await;
    assert!(
        bob_after["data"]["myNotifications"]["items"][0]["readAt"]
            .as_str()
            .is_some()
    );
}

#[tokio::test]
async fn all_alias_notifies_member_group_including_admin() {
    let server = TestServer::start().await;
    let (admin_id, _) = server.session("admin", "admin").await;
    let (bob_id, bob_token) = server.session("bob", "member").await;

    let doc = server
        .document(json!({ "title": "All Hands", "folder": PROJECTS_FOLDER }))
        .await;
    server
        .grant(
            &SubjectId::group("member"),
            "document",
            &doc.id.to_string(),
            "editor",
        )
        .await;

    let mut bob_ws = server.connect(&bob_token).await;
    consume_initial_access(&mut bob_ws).await;
    subscribe_outcome(&mut bob_ws, doc.id, json!({ "kind": "stream" })).await;

    let mut crdt = server
        .state
        .dependencies
        .document_repository
        .load_document(doc.id)
        .await
        .unwrap()
        .unwrap()
        .into_document();
    let initial_sv = crdt.state_vector();
    crdt.set_property("title", &json!("All Hands")).unwrap();
    crdt.add_blocks(&[
        crate::crdt::NewBlock {
            block: json!({ "id": "comments-all", "type": "comments" }),
            parent: None,
            before: None,
            label: None,
        },
        crate::crdt::NewBlock {
            block: json!({
                "id": "comment-all-1",
                "type": "comment",
                "author": bob_id.to_string(),
                "body": "<p>Sync time <span data-user-id=\"group:all\" class=\"user-mention group-mention\">@all</span></p>",
                "createdAt": "2026-12-15T19:30:00Z",
            }),
            parent: Some("comments-all".to_string()),
            before: None,
            label: None,
        },
    ])
    .unwrap();
    send_update(&mut bob_ws, doc.id, &crdt.encode_state_since(&initial_sv)).await;
    next_text_of_type(&mut bob_ws, "update_ack").await;

    let admin_items = graphql_call(
        &server.state,
        authenticated(admin_id, "admin", "admin"),
        "{ myNotifications { items { kind title } } }".to_string(),
    )
    .await;
    let list = admin_items["data"]["myNotifications"]["items"]
        .as_array()
        .unwrap();
    assert_eq!(list.len(), 1);
    assert_eq!(
        list[0]["title"],
        json!("bob mentioned @member in All Hands")
    );
}

#[tokio::test]
async fn web_push_subscribes_delivers_encrypted_notifications_and_prunes_gone_endpoints() {
    use crate::controller::push::drain_pending_pushes;
    use crate::controller::router::{AppState, Dependencies, app_with_state};
    use crate::services::web_push::{
        PushDeliveryOutcome, PushError, PushRequest, WebPushRuntime, WebPushTransport,
    };
    use axum::{body::to_bytes, http::StatusCode};
    use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
    use ring::{
        agreement::{ECDH_P256, EphemeralPrivateKey},
        rand::{SecureRandom as _, SystemRandom},
    };
    use std::sync::Mutex;

    struct RecordingPushTransport {
        requests: Mutex<Vec<PushRequest>>,
        outcome: Mutex<PushDeliveryOutcome>,
    }

    #[async_trait::async_trait]
    impl WebPushTransport for RecordingPushTransport {
        async fn send(&self, request: PushRequest) -> Result<PushDeliveryOutcome, PushError> {
            self.requests.lock().unwrap().push(request);
            Ok(*self.outcome.lock().unwrap())
        }
    }

    let transport = Arc::new(RecordingPushTransport {
        requests: Mutex::new(Vec::new()),
        outcome: Mutex::new(PushDeliveryOutcome::Delivered),
    });
    let users = Arc::new(InMemoryUserRepository::new());
    let documents = Arc::new(InMemoryDocumentRepository::default().with_users(&users));
    let sessions = Arc::new(InMemorySessionRepository::with_users(users.clone()));
    let access = Arc::new(InMemoryAccessRepository::sharing(&users));
    let state = Arc::new(AppState::with_web_push(
        Dependencies {
            user_repository: users.clone(),
            document_repository: documents.clone(),
            session_repository: sessions.clone(),
            access_repository: access.clone(),
            onboarding_repository: Arc::new(InMemoryOnboardingRepository::new()),
            invitation_repository: Arc::new(InMemoryInvitationRepository::default()),
            document_batch_writer: detached_batch_writer(),
            oidc: None,
            blob_store: test_blob_store(),
            link_previews: None,
            repositories: None,
            plugins: None,
            themes: None,
            pool_demand: None,
        },
        Arc::new(WebPushRuntime::with_transport(transport.clone(), true)),
    ));
    let app = app_with_state(state.clone());

    let alice = User::new("alice".to_string(), "hash".to_string()).with_groups(["member"]);
    users.create_user(&alice).await.unwrap();
    sessions
        .create_session(&hash_session_token("alice-tok"), alice.id, "hash")
        .await
        .unwrap();

    let unauth_cfg = tower::ServiceExt::oneshot(
        app.clone(),
        axum::http::Request::builder()
            .uri("/api/push/config")
            .body(axum::body::Body::empty())
            .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(unauth_cfg.status(), StatusCode::UNAUTHORIZED);

    let cfg_res = tower::ServiceExt::oneshot(
        app.clone(),
        axum::http::Request::builder()
            .uri("/api/push/config")
            .header("cookie", "session=alice-tok")
            .body(axum::body::Body::empty())
            .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(cfg_res.status(), StatusCode::OK);
    let cfg_json: serde_json::Value =
        serde_json::from_slice(&to_bytes(cfg_res.into_body(), usize::MAX).await.unwrap()).unwrap();
    assert_eq!(cfg_json["enabled"], json!(true));
    assert!(cfg_json["vapid_public_key"].as_str().unwrap().len() >= 80);

    let rng = SystemRandom::new();
    let ua_private = EphemeralPrivateKey::generate(&ECDH_P256, &rng).unwrap();
    let ua_pub_b64 = URL_SAFE_NO_PAD.encode(ua_private.compute_public_key().unwrap().as_ref());
    let mut auth_bytes = [0u8; 16];
    rng.fill(&mut auth_bytes).unwrap();
    let auth_b64 = URL_SAFE_NO_PAD.encode(auth_bytes);

    let bad_sub = tower::ServiceExt::oneshot(
        app.clone(),
        axum::http::Request::builder()
            .method("POST")
            .uri("/api/push/subscriptions")
            .header("cookie", "session=alice-tok")
            .header("content-type", "application/json")
            .body(axum::body::Body::from(
                json!({
                    "endpoint": "https://127.0.0.1/internal",
                    "p256dh": ua_pub_b64,
                    "auth": auth_b64,
                })
                .to_string(),
            ))
            .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(bad_sub.status(), StatusCode::BAD_REQUEST);

    let sub_endpoint = "https://fcm.googleapis.com/fcm/send/alice-device-1";
    let ok_sub = tower::ServiceExt::oneshot(
        app.clone(),
        axum::http::Request::builder()
            .method("POST")
            .uri("/api/push/subscriptions")
            .header("cookie", "session=alice-tok")
            .header("content-type", "application/json")
            .body(axum::body::Body::from(
                json!({
                    "endpoint": sub_endpoint,
                    "p256dh": ua_pub_b64,
                    "auth": auth_b64,
                })
                .to_string(),
            ))
            .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(ok_sub.status(), StatusCode::NO_CONTENT);

    let doc = documents
        .create_document(&json!({ "name": "Ops", "folder": PROJECTS_FOLDER }))
        .await
        .unwrap();
    access
        .set_relation(
            &SubjectId::user(alice.id),
            "document",
            &doc.id.to_string(),
            "editor",
        )
        .await
        .unwrap();

    let fire_at = Utc.with_ymd_and_hms(2026, 12, 16, 9, 0, 0).unwrap();
    let unassigned_claimed = ClaimedTrigger {
        document_id: doc.id,
        owner_kind: TriggerOwnerKind::Block,
        owner_id: "0190a000-0000-7000-8000-000000000801".to_string(),
        trigger_kind: "recurring.task_due".to_string(),
        slot_key: String::new(),
        parent_block_id: Some("rec-1".to_string()),
        fire_at,
        occurrence_key: Some("count:1@1797411600000".to_string()),
        dependencies: Vec::new(),
        notification: Some(TriggerNotificationSpec {
            title: "Task due: Check backups".to_string(),
            body: "Check backups is due.".to_string(),
            recipient_user_ids: Vec::new(),
            urgency: Some("high".to_string()),
            tag: Some("recurring:0190a000-0000-7000-8000-000000000801".to_string()),
            sound: None,
        }),
        automations: Vec::new(),
    };
    dispatch_trigger_notification(&state, &unassigned_claimed).await;
    drain_pending_pushes(&state).await;

    let sent = transport.requests.lock().unwrap().clone();
    assert_eq!(sent.len(), 1);
    assert_eq!(sent[0].endpoint, sub_endpoint);
    assert!(sent[0].authorization.starts_with("vapid t="));
    assert_eq!(sent[0].urgency, "high");
    assert!(sent[0].body.len() > 86);

    let dedup_key = format!(
        "recurring:{}:0190a000-0000-7000-8000-000000000801:count:1@1797411600000",
        doc.id
    );
    let mark_read = tower::ServiceExt::oneshot(
        app.clone(),
        axum::http::Request::builder()
            .method("POST")
            .uri("/api/push/read")
            .header("cookie", "session=alice-tok")
            .header("content-type", "application/json")
            .body(axum::body::Body::from(
                json!({ "dedup_key": dedup_key }).to_string(),
            ))
            .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(mark_read.status(), StatusCode::NO_CONTENT);

    let stored = users
        .list_user_notifications(alice.id, None, 10)
        .await
        .unwrap();
    assert_eq!(stored.len(), 1);
    assert!(stored[0].read_at.is_some());

    *transport.outcome.lock().unwrap() = PushDeliveryOutcome::Gone;
    let second_claimed = ClaimedTrigger {
        occurrence_key: Some("count:2@1797498000000".to_string()),
        ..unassigned_claimed
    };
    dispatch_trigger_notification(&state, &second_claimed).await;
    drain_pending_pushes(&state).await;
    assert!(
        users
            .list_user_push_subscriptions(alice.id)
            .await
            .unwrap()
            .is_empty()
    );
}

#[tokio::test]
async fn verify_due_recurring_confirms_due_tasks_and_suppresses_completed_ones() {
    use crate::controller::router::app_with_state;
    use axum::{body::to_bytes, http::StatusCode};

    let server = TestServer::start().await;
    let (alice_id, alice_token) = server.session("alice", "member").await;
    let (bob_id, bob_token) = server.session("bob", "member").await;
    let doc = server
        .document(json!({ "name": "Chores", "folder": PROJECTS_FOLDER }))
        .await;
    server
        .grant(
            &SubjectId::user(alice_id),
            "document",
            &doc.id.to_string(),
            "editor",
        )
        .await;

    let mut crdt = server
        .state
        .dependencies
        .document_repository
        .load_document(doc.id)
        .await
        .unwrap()
        .unwrap()
        .into_document();
    let initial_sv = crdt.state_vector();
    let created_at = (Utc::now() - chrono::Duration::hours(3)).to_rfc3339();
    let task_id = "0190a000-0000-7000-8000-000000000901";
    crdt.add_blocks(&[
        crate::crdt::NewBlock {
            block: json!({ "id": "rec-block-1", "type": "recurring" }),
            parent: None,
            before: None,
            label: None,
        },
        crate::crdt::NewBlock {
            block: json!({
                "id": task_id,
                "type": "recurring_task",
                "title": "Water plants",
                "schedule": { "every_minutes": 60 },
                "scheduleMode": "fixed",
                "rotationMode": "unassigned",
                "assignees": [],
                "createdAt": created_at,
            }),
            parent: Some("rec-block-1".to_string()),
            before: None,
            label: None,
        },
    ])
    .unwrap();
    server
        .state
        .dependencies
        .document_repository
        .append_update(doc.id, alice_id, &crdt.encode_state_since(&initial_sv))
        .await
        .unwrap();

    let app = app_with_state(server.state.clone());
    let req_body = json!({
        "candidates": [
            { "document_id": doc.id.to_string(), "task_id": task_id }
        ]
    })
    .to_string();

    let alice_res = tower::ServiceExt::oneshot(
        app.clone(),
        axum::http::Request::builder()
            .method("POST")
            .uri("/api/push/verify-due")
            .header("cookie", format!("session={alice_token}"))
            .header("content-type", "application/json")
            .body(axum::body::Body::from(req_body.clone()))
            .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(alice_res.status(), StatusCode::OK);
    let alice_json: serde_json::Value =
        serde_json::from_slice(&to_bytes(alice_res.into_body(), usize::MAX).await.unwrap())
            .unwrap();
    assert_eq!(alice_json["results"][0]["due"], json!(true));
    assert_eq!(alice_json["results"][0]["title"], json!("Task Reminder"));
    assert_eq!(
        alice_json["results"][0]["body"],
        json!("Water plants task is due")
    );

    let bob_res = tower::ServiceExt::oneshot(
        app.clone(),
        axum::http::Request::builder()
            .method("POST")
            .uri("/api/push/verify-due")
            .header("cookie", format!("session={bob_token}"))
            .header("content-type", "application/json")
            .body(axum::body::Body::from(req_body.clone()))
            .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(bob_res.status(), StatusCode::OK);
    let bob_json: serde_json::Value =
        serde_json::from_slice(&to_bytes(bob_res.into_body(), usize::MAX).await.unwrap()).unwrap();
    assert_eq!(bob_json["results"][0]["due"], json!(false));

    let sv2 = crdt.state_vector();
    crdt.add_blocks(&[crate::crdt::NewBlock {
        block: json!({
            "id": "0190a000-0000-7000-8000-000000000902",
            "type": "recurring_completion",
            "count": 1,
            "completedBy": alice_id.to_string(),
            "completedAt": Utc::now().to_rfc3339(),
        }),
        parent: Some(task_id.to_string()),
        before: None,
        label: None,
    }])
    .unwrap();
    server
        .state
        .dependencies
        .document_repository
        .append_update(doc.id, alice_id, &crdt.encode_state_since(&sv2))
        .await
        .unwrap();

    let after_complete = tower::ServiceExt::oneshot(
        app,
        axum::http::Request::builder()
            .method("POST")
            .uri("/api/push/verify-due")
            .header("cookie", format!("session={alice_token}"))
            .header("content-type", "application/json")
            .body(axum::body::Body::from(req_body))
            .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(after_complete.status(), StatusCode::OK);
    let after_json: serde_json::Value = serde_json::from_slice(
        &to_bytes(after_complete.into_body(), usize::MAX)
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(after_json["results"][0]["due"], json!(false));
    assert!(
        after_json["results"][0]["next_due_at_ms"].as_i64().unwrap()
            > Utc::now().timestamp_millis()
    );

    let mention_app = app_with_state(server.state.clone());
    crate::controller::notifications::dispatch_document_notifications(
        &server.state,
        doc.id,
        bob_id,
        &[crate::crdt::DetectedDocumentNotification::Mention {
            recipient_id: alice_id.to_string(),
            block_id: Some("0190a000-0000-7000-8000-000000000950".to_string()),
            property: None,
            excerpt: "Please review this".to_string(),
            dedup_key: "mention:doc-tag-1".to_string(),
        }],
    )
    .await;

    let tag_check = tower::ServiceExt::oneshot(
        mention_app.clone(),
        axum::http::Request::builder()
            .method("POST")
            .uri("/api/push/verify-due")
            .header("cookie", format!("session={alice_token}"))
            .header("content-type", "application/json")
            .body(axum::body::Body::from(
                json!({ "candidates": [] }).to_string(),
            ))
            .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(tag_check.status(), StatusCode::OK);
    let tag_json: serde_json::Value =
        serde_json::from_slice(&to_bytes(tag_check.into_body(), usize::MAX).await.unwrap())
            .unwrap();
    let unread = tag_json["unread_notifications"].as_array().unwrap();
    assert_eq!(unread.len(), 1);
    assert_eq!(unread[0]["kind"], json!("mention"));
    assert_eq!(unread[0]["tag"], json!("mention:doc-tag-1"));
    let mention_id = unread[0]["id"].as_str().unwrap().to_string();

    let mark_mention = tower::ServiceExt::oneshot(
        mention_app.clone(),
        axum::http::Request::builder()
            .method("POST")
            .uri("/api/push/read")
            .header("cookie", format!("session={alice_token}"))
            .header("content-type", "application/json")
            .body(axum::body::Body::from(
                json!({ "id": mention_id }).to_string(),
            ))
            .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(mark_mention.status(), StatusCode::NO_CONTENT);

    let after_read_check = tower::ServiceExt::oneshot(
        mention_app,
        axum::http::Request::builder()
            .method("POST")
            .uri("/api/push/verify-due")
            .header("cookie", format!("session={alice_token}"))
            .header("content-type", "application/json")
            .body(axum::body::Body::from(
                json!({ "candidates": [] }).to_string(),
            ))
            .unwrap(),
    )
    .await
    .unwrap();
    let after_read_json: serde_json::Value = serde_json::from_slice(
        &to_bytes(after_read_check.into_body(), usize::MAX)
            .await
            .unwrap(),
    )
    .unwrap();
    assert!(
        after_read_json["unread_notifications"]
            .as_array()
            .unwrap()
            .is_empty()
    );
}

#[tokio::test]
async fn notification_read_markers_sync_across_multiple_devices() {
    use crate::controller::router::app_with_state;
    use axum::{body::to_bytes, http::StatusCode};

    let server = TestServer::start().await;
    let (alice_id, alice_token) = server.session("alice", "member").await;
    let (bob_id, _bob_token) = server.session("bob", "member").await;

    let doc = server
        .document(json!({ "title": "Shared Plan", "folder": PROJECTS_FOLDER }))
        .await;
    server
        .grant(
            &SubjectId::group("member"),
            "document",
            &doc.id.to_string(),
            "editor",
        )
        .await;

    let mut crdt = server
        .state
        .dependencies
        .document_repository
        .load_document(doc.id)
        .await
        .unwrap()
        .unwrap()
        .into_document();
    let initial_sv = crdt.state_vector();
    let created_at = (Utc::now() - chrono::Duration::hours(3)).to_rfc3339();
    let task_id = "0190a000-0000-7000-8000-000000000977";
    crdt.add_blocks(&[
        crate::crdt::NewBlock {
            block: json!({ "id": "rec-sync-1", "type": "recurring" }),
            parent: None,
            before: None,
            label: None,
        },
        crate::crdt::NewBlock {
            block: json!({
                "id": task_id,
                "type": "recurring_task",
                "title": "Pay bills",
                "schedule": { "every_minutes": 60 },
                "scheduleMode": "fixed",
                "rotationMode": "unassigned",
                "assignees": [],
                "createdAt": created_at,
            }),
            parent: Some("rec-sync-1".to_string()),
            before: None,
            label: None,
        },
    ])
    .unwrap();
    server
        .state
        .dependencies
        .document_repository
        .append_update(doc.id, alice_id, &crdt.encode_state_since(&initial_sv))
        .await
        .unwrap();

    let mut device_a = server.connect(&alice_token).await;
    consume_initial_access(&mut device_a).await;
    let mut device_b = server.connect(&alice_token).await;
    consume_initial_access(&mut device_b).await;

    crate::controller::notifications::dispatch_document_notifications(
        &server.state,
        doc.id,
        bob_id,
        &[crate::crdt::DetectedDocumentNotification::Mention {
            recipient_id: alice_id.to_string(),
            block_id: Some("0190a000-0000-7000-8000-000000000978".to_string()),
            property: None,
            excerpt: "Sync check".to_string(),
            dedup_key: "mention:multi-device-1".to_string(),
        }],
    )
    .await;

    let created_a = next_text_of_type(&mut device_a, "notifications_changed").await;
    let created_b = next_text_of_type(&mut device_b, "notifications_changed").await;
    let mention_id = created_a["notification"]["id"]
        .as_str()
        .unwrap()
        .to_string();
    assert_eq!(created_b["notification"]["id"], json!(mention_id));
    assert!(created_b["notification"]["read_at"].is_null());

    let marked = graphql_call(
        &server.state,
        authenticated(alice_id, "alice", "member"),
        format!("mutation {{ markMyNotificationRead(id: \"{mention_id}\") {{ id readAt }} }}"),
    )
    .await;
    assert!(marked["data"]["markMyNotificationRead"]["readAt"].is_string());

    let read_push_a = next_text_of_type(&mut device_a, "notifications_changed").await;
    let read_push_b = next_text_of_type(&mut device_b, "notifications_changed").await;
    assert_eq!(read_push_a["notification"]["id"], json!(mention_id));
    assert!(read_push_a["notification"]["read_at"].is_string());
    assert_eq!(read_push_b["notification"]["id"], json!(mention_id));
    assert!(read_push_b["notification"]["read_at"].is_string());

    let app = app_with_state(server.state.clone());
    let verify_body = json!({
        "candidates": [
            { "document_id": doc.id.to_string(), "task_id": task_id }
        ]
    })
    .to_string();
    let due_before = tower::ServiceExt::oneshot(
        app.clone(),
        axum::http::Request::builder()
            .method("POST")
            .uri("/api/push/verify-due")
            .header("cookie", format!("session={alice_token}"))
            .header("content-type", "application/json")
            .body(axum::body::Body::from(verify_body.clone()))
            .unwrap(),
    )
    .await
    .unwrap();
    let due_before_json: serde_json::Value =
        serde_json::from_slice(&to_bytes(due_before.into_body(), usize::MAX).await.unwrap())
            .unwrap();
    assert_eq!(due_before_json["results"][0]["due"], json!(true));
    let recurring_dedup = due_before_json["results"][0]["dedup_key"]
        .as_str()
        .unwrap()
        .to_string();
    let occ_key = due_before_json["results"][0]["occurrence_key"]
        .as_str()
        .unwrap()
        .to_string();

    let claimed = ClaimedTrigger {
        document_id: doc.id,
        owner_kind: TriggerOwnerKind::Block,
        owner_id: task_id.to_string(),
        trigger_kind: "recurring.task_due".to_string(),
        slot_key: String::new(),
        parent_block_id: Some("rec-sync-1".to_string()),
        fire_at: Utc::now() - chrono::Duration::hours(1),
        occurrence_key: Some(occ_key),
        dependencies: Vec::new(),
        notification: Some(TriggerNotificationSpec {
            title: "Task due: Pay bills".to_string(),
            body: "Pay bills is now due.".to_string(),
            recipient_user_ids: vec![alice_id.to_string()],
            urgency: Some("high".to_string()),
            tag: Some(recurring_dedup.clone()),
            sound: None,
        }),
        automations: Vec::new(),
    };
    dispatch_trigger_notification(&server.state, &claimed).await;
    let rec_created_a = next_text_of_type(&mut device_a, "notifications_changed").await;
    let _rec_created_b = next_text_of_type(&mut device_b, "notifications_changed").await;
    let recurring_id = rec_created_a["notification"]["id"]
        .as_str()
        .unwrap()
        .to_string();

    let push_read = tower::ServiceExt::oneshot(
        app.clone(),
        axum::http::Request::builder()
            .method("POST")
            .uri("/api/push/read")
            .header("cookie", format!("session={alice_token}"))
            .header("content-type", "application/json")
            .body(axum::body::Body::from(
                json!({
                    "id": "0190a000-0000-7000-8000-000000000000",
                    "dedup_key": recurring_dedup,
                })
                .to_string(),
            ))
            .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(push_read.status(), StatusCode::NO_CONTENT);

    let rec_read_a = next_text_of_type(&mut device_a, "notifications_changed").await;
    let rec_read_b = next_text_of_type(&mut device_b, "notifications_changed").await;
    assert_eq!(rec_read_a["notification"]["id"], json!(recurring_id));
    assert!(rec_read_a["notification"]["read_at"].is_string());
    assert_eq!(rec_read_b["notification"]["id"], json!(recurring_id));
    assert!(rec_read_b["notification"]["read_at"].is_string());

    let due_after = tower::ServiceExt::oneshot(
        app,
        axum::http::Request::builder()
            .method("POST")
            .uri("/api/push/verify-due")
            .header("cookie", format!("session={alice_token}"))
            .header("content-type", "application/json")
            .body(axum::body::Body::from(verify_body))
            .unwrap(),
    )
    .await
    .unwrap();
    let due_after_json: serde_json::Value =
        serde_json::from_slice(&to_bytes(due_after.into_body(), usize::MAX).await.unwrap())
            .unwrap();
    assert_eq!(due_after_json["results"][0]["due"], json!(false));

    let _cursor = graphql_call(
        &server.state,
        authenticated(alice_id, "alice", "member"),
        "mutation { setMyNotificationReadCursor(readAt: \"2026-12-16T21:00:00Z\") { readAt notificationId } }".to_string(),
    )
    .await;
    let cursor_push_a = next_text_of_type(&mut device_a, "notifications_changed").await;
    let cursor_push_b = next_text_of_type(&mut device_b, "notifications_changed").await;
    assert_eq!(
        cursor_push_a["read_cursor"]["read_at"],
        json!("2026-12-16T21:00:00+00:00")
    );
    assert_eq!(
        cursor_push_b["read_cursor"]["read_at"],
        json!("2026-12-16T21:00:00+00:00")
    );
}

#[tokio::test]
async fn web_push_test_endpoint_delivers_prunes_gone_and_reports_rejections() {
    use crate::controller::router::{AppState, Dependencies, app_with_state};
    use crate::services::web_push::{
        PushDeliveryOutcome, PushError, PushRequest, WebPushRuntime, WebPushTransport,
    };
    use axum::{body::to_bytes, http::StatusCode};
    use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
    use ring::{
        agreement::{ECDH_P256, EphemeralPrivateKey},
        rand::{SecureRandom as _, SystemRandom},
    };
    use std::sync::Mutex;

    enum Mode {
        Delivered,
        Rejected,
        Gone,
    }

    struct ConfigurablePushTransport {
        requests: Mutex<Vec<PushRequest>>,
        mode: Mutex<Mode>,
    }

    #[async_trait::async_trait]
    impl WebPushTransport for ConfigurablePushTransport {
        async fn send(&self, request: PushRequest) -> Result<PushDeliveryOutcome, PushError> {
            self.requests.lock().unwrap().push(request);
            match *self.mode.lock().unwrap() {
                Mode::Delivered => Ok(PushDeliveryOutcome::Delivered),
                Mode::Gone => Ok(PushDeliveryOutcome::Gone),
                Mode::Rejected => Err(PushError::Rejected {
                    status: 401,
                    detail: "Invalid bearer token".to_owned(),
                }),
            }
        }
    }

    let transport = Arc::new(ConfigurablePushTransport {
        requests: Mutex::new(Vec::new()),
        mode: Mutex::new(Mode::Delivered),
    });
    let users = Arc::new(InMemoryUserRepository::new());
    let sessions = Arc::new(InMemorySessionRepository::with_users(users.clone()));
    let access = Arc::new(InMemoryAccessRepository::sharing(&users));
    let state = Arc::new(AppState::with_web_push(
        Dependencies {
            user_repository: users.clone(),
            document_repository: Arc::new(InMemoryDocumentRepository::default()),
            session_repository: sessions.clone(),
            access_repository: access,
            onboarding_repository: Arc::new(InMemoryOnboardingRepository::new()),
            invitation_repository: Arc::new(InMemoryInvitationRepository::default()),
            document_batch_writer: detached_batch_writer(),
            oidc: None,
            blob_store: test_blob_store(),
            link_previews: None,
            repositories: None,
            plugins: None,
            themes: None,
            pool_demand: None,
        },
        Arc::new(WebPushRuntime::with_transport(transport.clone(), true)),
    ));
    let app = app_with_state(state);

    let alice = User::new("alice".to_string(), "hash".to_string()).with_groups(["member"]);
    users.create_user(&alice).await.unwrap();
    sessions
        .create_session(&hash_session_token("alice-test-tok"), alice.id, "hash")
        .await
        .unwrap();

    let unauth = tower::ServiceExt::oneshot(
        app.clone(),
        axum::http::Request::builder()
            .method("POST")
            .uri("/api/push/test")
            .header("content-type", "application/json")
            .body(axum::body::Body::from("{}"))
            .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(unauth.status(), StatusCode::UNAUTHORIZED);

    let missing_sub = tower::ServiceExt::oneshot(
        app.clone(),
        axum::http::Request::builder()
            .method("POST")
            .uri("/api/push/test")
            .header("cookie", "session=alice-test-tok")
            .header("content-type", "application/json")
            .body(axum::body::Body::from("{}"))
            .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(missing_sub.status(), StatusCode::NOT_FOUND);

    let rng = SystemRandom::new();
    let ua_private = EphemeralPrivateKey::generate(&ECDH_P256, &rng).unwrap();
    let ua_pub_b64 = URL_SAFE_NO_PAD.encode(ua_private.compute_public_key().unwrap().as_ref());
    let mut auth_bytes = [0u8; 16];
    rng.fill(&mut auth_bytes).unwrap();
    let auth_b64 = URL_SAFE_NO_PAD.encode(auth_bytes);
    let endpoint = "https://updates.push.services.mozilla.com/wpush/v2/alice-ff-1";

    let sub_res = tower::ServiceExt::oneshot(
        app.clone(),
        axum::http::Request::builder()
            .method("POST")
            .uri("/api/push/subscriptions")
            .header("cookie", "session=alice-test-tok")
            .header("content-type", "application/json")
            .body(axum::body::Body::from(
                json!({
                    "endpoint": endpoint,
                    "p256dh": ua_pub_b64,
                    "auth": auth_b64,
                })
                .to_string(),
            ))
            .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(sub_res.status(), StatusCode::NO_CONTENT);

    let ok_res = tower::ServiceExt::oneshot(
        app.clone(),
        axum::http::Request::builder()
            .method("POST")
            .uri("/api/push/test")
            .header("cookie", "session=alice-test-tok")
            .header("content-type", "application/json")
            .body(axum::body::Body::from(
                json!({ "endpoint": endpoint }).to_string(),
            ))
            .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(ok_res.status(), StatusCode::OK);
    let ok_json: serde_json::Value =
        serde_json::from_slice(&to_bytes(ok_res.into_body(), usize::MAX).await.unwrap()).unwrap();
    assert_eq!(ok_json["delivered"], json!(1));
    assert_eq!(ok_json["gone"], json!(0));
    assert_eq!(ok_json["failed"], json!(0));
    assert_eq!(transport.requests.lock().unwrap().len(), 1);

    *transport.mode.lock().unwrap() = Mode::Rejected;
    let rej_res = tower::ServiceExt::oneshot(
        app.clone(),
        axum::http::Request::builder()
            .method("POST")
            .uri("/api/push/test")
            .header("cookie", "session=alice-test-tok")
            .header("content-type", "application/json")
            .body(axum::body::Body::from(
                json!({ "endpoint": endpoint }).to_string(),
            ))
            .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(rej_res.status(), StatusCode::OK);
    let rej_json: serde_json::Value =
        serde_json::from_slice(&to_bytes(rej_res.into_body(), usize::MAX).await.unwrap()).unwrap();
    assert_eq!(rej_json["delivered"], json!(0));
    assert_eq!(rej_json["failed"], json!(1));
    assert!(
        rej_json["detail"]
            .as_str()
            .is_some_and(|detail| detail.contains("401") && detail.contains("Invalid bearer token"))
    );

    *transport.mode.lock().unwrap() = Mode::Gone;
    let gone_res = tower::ServiceExt::oneshot(
        app,
        axum::http::Request::builder()
            .method("POST")
            .uri("/api/push/test")
            .header("cookie", "session=alice-test-tok")
            .header("content-type", "application/json")
            .body(axum::body::Body::from(
                json!({ "endpoint": endpoint }).to_string(),
            ))
            .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(gone_res.status(), StatusCode::OK);
    let gone_json: serde_json::Value =
        serde_json::from_slice(&to_bytes(gone_res.into_body(), usize::MAX).await.unwrap()).unwrap();
    assert_eq!(gone_json["gone"], json!(1));
    assert!(
        users
            .list_user_push_subscriptions(alice.id)
            .await
            .unwrap()
            .is_empty()
    );
}

#[tokio::test]
async fn push_read_persists_untracked_due_recurring_notification_and_syncs_across_devices() {
    use crate::controller::router::app_with_state;
    use axum::{body::to_bytes, http::StatusCode};

    let server = TestServer::start().await;
    let (alice_id, alice_token) = server.session("alice", "member").await;
    let (bob_id, _bob_token) = server.session("bob", "member").await;

    let doc = server
        .document(json!({ "title": "Chores", "folder": PROJECTS_FOLDER }))
        .await;
    server
        .grant(
            &SubjectId::group("member"),
            "document",
            &doc.id.to_string(),
            "editor",
        )
        .await;
    let private_doc = server
        .document(json!({ "title": "Secret", "folder": PROJECTS_FOLDER }))
        .await;
    server
        .grant(
            &SubjectId::user(bob_id),
            "document",
            &private_doc.id.to_string(),
            "owner",
        )
        .await;

    let mut crdt = server
        .state
        .dependencies
        .document_repository
        .load_document(doc.id)
        .await
        .unwrap()
        .unwrap()
        .into_document();
    let initial_sv = crdt.state_vector();
    let created_at = (Utc::now() - chrono::Duration::hours(3)).to_rfc3339();
    let task_id = "0190a000-0000-7000-8000-000000000991";
    crdt.add_blocks(&[
        crate::crdt::NewBlock {
            block: json!({ "id": "rec-untracked-1", "type": "recurring" }),
            parent: None,
            before: None,
            label: None,
        },
        crate::crdt::NewBlock {
            block: json!({
                "id": task_id,
                "type": "recurring_task",
                "title": "Water plants",
                "schedule": { "every_minutes": 60 },
                "scheduleMode": "fixed",
                "rotationMode": "unassigned",
                "assignees": [],
                "createdAt": created_at,
            }),
            parent: Some("rec-untracked-1".to_string()),
            before: None,
            label: None,
        },
    ])
    .unwrap();
    server
        .state
        .dependencies
        .document_repository
        .append_update(doc.id, alice_id, &crdt.encode_state_since(&initial_sv))
        .await
        .unwrap();

    let mut device_a = server.connect(&alice_token).await;
    consume_initial_access(&mut device_a).await;
    let mut device_b = server.connect(&alice_token).await;
    consume_initial_access(&mut device_b).await;

    let app = app_with_state(server.state.clone());
    let verify_body = json!({
        "candidates": [
            { "document_id": doc.id.to_string(), "task_id": task_id }
        ]
    })
    .to_string();
    let due_before = tower::ServiceExt::oneshot(
        app.clone(),
        axum::http::Request::builder()
            .method("POST")
            .uri("/api/push/verify-due")
            .header("cookie", format!("session={alice_token}"))
            .header("content-type", "application/json")
            .body(axum::body::Body::from(verify_body.clone()))
            .unwrap(),
    )
    .await
    .unwrap();
    let due_before_json: serde_json::Value =
        serde_json::from_slice(&to_bytes(due_before.into_body(), usize::MAX).await.unwrap())
            .unwrap();
    assert_eq!(due_before_json["results"][0]["due"], json!(true));
    let recurring_dedup = due_before_json["results"][0]["dedup_key"]
        .as_str()
        .unwrap()
        .to_string();
    let recurring_title = due_before_json["results"][0]["title"]
        .as_str()
        .unwrap()
        .to_string();
    let recurring_body = due_before_json["results"][0]["body"]
        .as_str()
        .unwrap()
        .to_string();

    let forbidden_res = tower::ServiceExt::oneshot(
        app.clone(),
        axum::http::Request::builder()
            .method("POST")
            .uri("/api/push/read")
            .header("cookie", format!("session={alice_token}"))
            .header("content-type", "application/json")
            .body(axum::body::Body::from(
                json!({
                    "id": null,
                    "dedup_key": "recurring:forbidden:Task due: Secret:count:1@1000",
                    "kind": "recurring_task_due",
                    "title": "Task due: Secret",
                    "body": "Secret is due.",
                    "document_id": private_doc.id.to_string(),
                })
                .to_string(),
            ))
            .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(forbidden_res.status(), StatusCode::NO_CONTENT);
    assert!(
        server
            .state
            .dependencies
            .user_repository
            .list_user_notifications(alice_id, None, 10)
            .await
            .unwrap()
            .is_empty()
    );

    let push_read = tower::ServiceExt::oneshot(
        app.clone(),
        axum::http::Request::builder()
            .method("POST")
            .uri("/api/push/read")
            .header("cookie", format!("session={alice_token}"))
            .header("content-type", "application/json")
            .body(axum::body::Body::from(
                json!({
                    "id": null,
                    "dedup_key": recurring_dedup,
                    "kind": "recurring_task_due",
                    "title": recurring_title,
                    "body": recurring_body,
                    "document_id": doc.id.to_string(),
                    "block_id": task_id,
                    "created_at": created_at,
                })
                .to_string(),
            ))
            .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(push_read.status(), StatusCode::NO_CONTENT);

    let rec_read_a = next_text_of_type(&mut device_a, "notifications_changed").await;
    let rec_read_b = next_text_of_type(&mut device_b, "notifications_changed").await;
    assert_eq!(
        rec_read_a["notification"]["dedup_key"],
        json!(recurring_dedup)
    );
    assert!(rec_read_a["notification"]["read_at"].is_string());
    assert_eq!(
        rec_read_b["notification"]["dedup_key"],
        json!(recurring_dedup)
    );
    assert!(rec_read_b["notification"]["read_at"].is_string());

    let listed = graphql_call(
        &server.state,
        authenticated(alice_id, "alice", "member"),
        "query { myNotifications(limit: 30) { items { id kind dedupKey readAt } } }".to_string(),
    )
    .await;
    let items = listed["data"]["myNotifications"]["items"]
        .as_array()
        .unwrap();
    assert_eq!(items.len(), 1);
    assert_eq!(items[0]["dedupKey"], json!(recurring_dedup));
    assert!(items[0]["readAt"].is_string());

    let due_after = tower::ServiceExt::oneshot(
        app.clone(),
        axum::http::Request::builder()
            .method("POST")
            .uri("/api/push/verify-due")
            .header("cookie", format!("session={alice_token}"))
            .header("content-type", "application/json")
            .body(axum::body::Body::from(verify_body))
            .unwrap(),
    )
    .await
    .unwrap();
    let due_after_json: serde_json::Value =
        serde_json::from_slice(&to_bytes(due_after.into_body(), usize::MAX).await.unwrap())
            .unwrap();
    assert_eq!(due_after_json["results"][0]["due"], json!(false));

    crate::controller::notifications::dispatch_document_notifications(
        &server.state,
        doc.id,
        bob_id,
        &[crate::crdt::DetectedDocumentNotification::Mention {
            recipient_id: alice_id.to_string(),
            block_id: Some("0190a000-0000-7000-8000-000000000992".to_string()),
            property: None,
            excerpt: "HTTP GraphQL read check".to_string(),
            dedup_key: "mention:http-gql-read-1".to_string(),
        }],
    )
    .await;
    let mention_a = next_text_of_type(&mut device_a, "notifications_changed").await;
    let _mention_b = next_text_of_type(&mut device_b, "notifications_changed").await;
    let mention_id = mention_a["notification"]["id"]
        .as_str()
        .unwrap()
        .to_string();

    let gql_res = tower::ServiceExt::oneshot(
        app,
        axum::http::Request::builder()
            .method("POST")
            .uri("/api/graphql")
            .header("cookie", format!("session={alice_token}"))
            .header("content-type", "application/json")
            .body(axum::body::Body::from(
                json!({
                    "query": "mutation MarkMyNotificationRead($id: String!) { markMyNotificationRead(id: $id) { id kind title body actorId documentId actionJson dedupKey createdAt readAt } }",
                    "variables": { "id": mention_id },
                })
                .to_string(),
            ))
            .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(gql_res.status(), StatusCode::OK);
    let gql_json: serde_json::Value =
        serde_json::from_slice(&to_bytes(gql_res.into_body(), usize::MAX).await.unwrap()).unwrap();
    assert!(
        gql_json["errors"].as_array().is_none_or(Vec::is_empty),
        "unexpected errors: {gql_json}"
    );
    assert_eq!(
        gql_json["data"]["markMyNotificationRead"]["id"],
        json!(mention_id)
    );
    assert!(gql_json["data"]["markMyNotificationRead"]["readAt"].is_string());

    let mention_read_a = next_text_of_type(&mut device_a, "notifications_changed").await;
    let mention_read_b = next_text_of_type(&mut device_b, "notifications_changed").await;
    assert_eq!(mention_read_a["notification"]["id"], json!(mention_id));
    assert!(mention_read_a["notification"]["read_at"].is_string());
    assert_eq!(mention_read_b["notification"]["id"], json!(mention_id));
    assert!(mention_read_b["notification"]["read_at"].is_string());
}

#[tokio::test]
async fn scheduled_recurring_tasks_push_in_background_for_default_and_exclude_pools() {
    use crate::controller::automations::run_due_automations;
    use crate::controller::push::drain_pending_pushes;
    use crate::controller::router::{AppState, Dependencies};
    use crate::ports::repository::{NotificationKind, PushSubscriptionInput};
    use crate::services::web_push::{
        PushDeliveryOutcome, PushError, PushRequest, WebPushRuntime, WebPushTransport,
    };
    use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
    use ring::{
        agreement::{ECDH_P256, EphemeralPrivateKey},
        rand::{SecureRandom as _, SystemRandom},
    };
    use std::sync::Mutex;

    struct RecordingPushTransport {
        requests: Mutex<Vec<PushRequest>>,
    }

    #[async_trait::async_trait]
    impl WebPushTransport for RecordingPushTransport {
        async fn send(&self, request: PushRequest) -> Result<PushDeliveryOutcome, PushError> {
            self.requests.lock().unwrap().push(request);
            Ok(PushDeliveryOutcome::Delivered)
        }
    }

    let transport = Arc::new(RecordingPushTransport {
        requests: Mutex::new(Vec::new()),
    });
    let users = Arc::new(InMemoryUserRepository::new());
    let documents = Arc::new(InMemoryDocumentRepository::default().with_users(&users));
    let sessions = Arc::new(InMemorySessionRepository::with_users(users.clone()));
    let access = Arc::new(InMemoryAccessRepository::sharing(&users));
    let state = Arc::new(AppState::with_web_push(
        Dependencies {
            user_repository: users.clone(),
            document_repository: documents.clone(),
            session_repository: sessions.clone(),
            access_repository: access.clone(),
            onboarding_repository: Arc::new(InMemoryOnboardingRepository::new()),
            invitation_repository: Arc::new(InMemoryInvitationRepository::default()),
            document_batch_writer: detached_batch_writer(),
            oidc: None,
            blob_store: test_blob_store(),
            link_previews: None,
            repositories: None,
            plugins: None,
            themes: None,
            pool_demand: None,
        },
        Arc::new(WebPushRuntime::with_transport(transport.clone(), true)),
    ));

    let alice = User::new("alice".to_string(), "hash".to_string()).with_groups(["member"]);
    let bob = User::new("bob".to_string(), "hash".to_string()).with_groups(["member"]);
    let charlie = User::new("charlie".to_string(), "hash".to_string()).with_groups(["member"]);
    users.create_user(&alice).await.unwrap();
    users.create_user(&bob).await.unwrap();
    users.create_user(&charlie).await.unwrap();

    let rng = SystemRandom::new();
    let register_sub = |uid: UserId, label: &str| {
        let priv_key = EphemeralPrivateKey::generate(&ECDH_P256, &rng).unwrap();
        let pub_key = URL_SAFE_NO_PAD.encode(priv_key.compute_public_key().unwrap().as_ref());
        let mut auth = [0u8; 16];
        rng.fill(&mut auth).unwrap();
        let auth_b64 = URL_SAFE_NO_PAD.encode(auth);
        let endpoint = format!("https://fcm.googleapis.com/fcm/send/{label}");
        let users = users.clone();
        async move {
            users
                .upsert_push_subscription(&PushSubscriptionInput {
                    user_id: uid,
                    endpoint: endpoint.clone(),
                    p256dh: pub_key,
                    auth: auth_b64,
                    user_agent: "test-browser".to_string(),
                })
                .await
                .unwrap();
            endpoint
        }
    };
    let alice_endpoint = register_sub(alice.id, "alice-sub").await;
    let bob_endpoint = register_sub(bob.id, "bob-sub").await;
    let charlie_endpoint = register_sub(charlie.id, "charlie-sub").await;

    let mut sorted_editors = [
        (alice.id, alice_endpoint.clone()),
        (bob.id, bob_endpoint.clone()),
    ];
    sorted_editors.sort_by_key(|(id, _)| id.to_string());
    let (first_editor_id, first_editor_endpoint) = sorted_editors[0].clone();
    let (second_editor_id, second_editor_endpoint) = sorted_editors[1].clone();

    let doc = documents
        .create_document(&json!({
            "name": "Chores",
            "folder": PROJECTS_FOLDER,
            "content_type": "page"
        }))
        .await
        .unwrap();
    access
        .set_relation(
            &SubjectId::user(alice.id),
            "document",
            &doc.id.to_string(),
            "editor",
        )
        .await
        .unwrap();
    access
        .set_relation(
            &SubjectId::user(bob.id),
            "document",
            &doc.id.to_string(),
            "editor",
        )
        .await
        .unwrap();

    let mut crdt = documents
        .load_document(doc.id)
        .await
        .unwrap()
        .unwrap()
        .into_document();
    let initial_sv = crdt.state_vector();
    let base_time = Utc::now();
    let created_at = base_time.to_rfc3339();
    let all_editors_task_id = "0190a000-0000-7000-8000-000000000a01";
    let exclude_task_id = "0190a000-0000-7000-8000-000000000a02";
    let completed_task_id = "0190a000-0000-7000-8000-000000000a03";
    let legacy_null_task_id = "0190a000-0000-7000-8000-000000000a04";
    crdt.add_blocks(&[
        crate::crdt::NewBlock {
            block: json!({ "id": "rec-bg-1", "type": "recurring" }),
            parent: None,
            before: None,
            label: None,
        },
        crate::crdt::NewBlock {
            block: json!({
                "id": all_editors_task_id,
                "type": "recurring_task",
                "title": "Water plants",
                "schedule": { "every_minutes": 10 },
                "scheduleMode": "fixed",
                "rotationMode": "rotate",
                "poolMode": "include",
                "assignees": [],
                "createdAt": created_at,
            }),
            parent: Some("rec-bg-1".to_string()),
            before: None,
            label: None,
        },
        crate::crdt::NewBlock {
            block: json!({
                "id": exclude_task_id,
                "type": "recurring_task",
                "title": "Take out trash",
                "schedule": { "every_minutes": 10 },
                "scheduleMode": "fixed",
                "rotationMode": "rotate",
                "poolMode": "exclude",
                "assignees": [first_editor_id.to_string()],
                "createdAt": created_at,
            }),
            parent: Some("rec-bg-1".to_string()),
            before: None,
            label: None,
        },
        crate::crdt::NewBlock {
            block: json!({
                "id": completed_task_id,
                "type": "recurring_task",
                "title": "Feed cat",
                "schedule": { "every_minutes": 10 },
                "scheduleMode": "fixed",
                "rotationMode": "rotate",
                "poolMode": "include",
                "assignees": [],
                "createdAt": created_at,
            }),
            parent: Some("rec-bg-1".to_string()),
            before: None,
            label: None,
        },
        crate::crdt::NewBlock {
            block: json!({
                "id": legacy_null_task_id,
                "type": "recurring_task",
                "title": "Legacy task",
                "schedule": { "every_minutes": 60 },
                "scheduleMode": "fixed",
                "rotationMode": "rotate",
                "poolMode": "include",
                "assignees": [],
                "createdAt": created_at,
            }),
            parent: Some("rec-bg-1".to_string()),
            before: None,
            label: None,
        },
    ])
    .unwrap();
    documents
        .append_update(doc.id, alice.id, &crdt.encode_state_since(&initial_sv))
        .await
        .unwrap();

    let after_create_sv = crdt.state_vector();
    let due_at_10m = base_time + chrono::Duration::minutes(10);
    crdt.add_blocks(&[crate::crdt::NewBlock {
        block: json!({
            "id": "0190a000-0000-7000-8000-000000000a99",
            "type": "recurring_completion",
            "count": 1,
            "completedBy": first_editor_id.to_string(),
            "completedAt": (base_time + chrono::Duration::minutes(5)).to_rfc3339(),
            "scheduledFor": due_at_10m.to_rfc3339(),
        }),
        parent: Some(completed_task_id.to_string()),
        before: None,
        label: None,
    }])
    .unwrap();
    documents
        .append_update(doc.id, alice.id, &crdt.encode_state_since(&after_create_sv))
        .await
        .unwrap();

    let fire_time = base_time + chrono::Duration::minutes(12);
    run_due_automations(&state, fire_time).await;
    drain_pending_pushes(&state).await;

    let first_notifs = users
        .list_user_notifications(first_editor_id, None, 10)
        .await
        .unwrap();
    assert_eq!(first_notifs.len(), 1);
    assert_eq!(first_notifs[0].title, "Task Reminder");
    assert_eq!(first_notifs[0].body, "Water plants task is due");
    assert_eq!(first_notifs[0].kind, NotificationKind::RecurringTaskDue);

    let second_notifs = users
        .list_user_notifications(second_editor_id, None, 10)
        .await
        .unwrap();
    assert_eq!(second_notifs.len(), 1);
    assert_eq!(second_notifs[0].title, "Task Reminder");
    assert_eq!(second_notifs[0].body, "Take out trash task is due");
    assert_eq!(second_notifs[0].kind, NotificationKind::RecurringTaskDue);

    let charlie_notifs = users
        .list_user_notifications(charlie.id, None, 10)
        .await
        .unwrap();
    assert!(charlie_notifs.is_empty());

    let pushed_endpoints: Vec<String> = transport
        .requests
        .lock()
        .unwrap()
        .iter()
        .map(|req| req.endpoint.clone())
        .collect();
    assert_eq!(pushed_endpoints.len(), 2);
    assert!(pushed_endpoints.contains(&first_editor_endpoint));
    assert!(pushed_endpoints.contains(&second_editor_endpoint));
    assert!(!pushed_endpoints.contains(&charlie_endpoint));

    transport.requests.lock().unwrap().clear();
    let legacy_due_ms = base_time.timestamp_millis() + 60 * 60 * 1000;
    let legacy_fire_at = chrono::DateTime::from_timestamp_millis(legacy_due_ms).unwrap();
    let legacy_claimed = ClaimedTrigger {
        document_id: doc.id,
        owner_kind: TriggerOwnerKind::Block,
        owner_id: legacy_null_task_id.to_string(),
        trigger_kind: planrs_automation::RECURRING_TASK_DUE_KIND.to_string(),
        slot_key: String::new(),
        parent_block_id: Some("rec-bg-1".to_string()),
        fire_at: legacy_fire_at,
        occurrence_key: Some(format!("count:1@{legacy_due_ms}")),
        dependencies: Vec::new(),
        notification: None,
        automations: Vec::new(),
    };
    dispatch_trigger_notification(&state, &legacy_claimed).await;
    drain_pending_pushes(&state).await;

    let legacy_pushed: Vec<String> = transport
        .requests
        .lock()
        .unwrap()
        .iter()
        .map(|req| req.endpoint.clone())
        .collect();
    assert_eq!(legacy_pushed, vec![first_editor_endpoint]);
    let first_notifs_after = users
        .list_user_notifications(first_editor_id, None, 10)
        .await
        .unwrap();
    assert!(
        first_notifs_after.iter().any(|record| {
            record.title == "Task Reminder" && record.body == "Legacy task is due"
        })
    );
}

#[tokio::test]
async fn complete_recurring_endpoint_persists_completion_and_enforces_access() {
    use crate::controller::router::app_with_state;
    use axum::{body::to_bytes, http::StatusCode};

    let server = TestServer::start().await;
    let (alice_id, alice_token) = server.session("alice", "member").await;
    let (viewer_id, viewer_token) = server.session("viewer", "member").await;
    let doc = server
        .document(json!({ "name": "Chores", "folder": PROJECTS_FOLDER }))
        .await;
    server
        .grant(
            &SubjectId::user(alice_id),
            "document",
            &doc.id.to_string(),
            "editor",
        )
        .await;
    server
        .grant(
            &SubjectId::user(viewer_id),
            "document",
            &doc.id.to_string(),
            "viewer",
        )
        .await;

    let mut crdt = server
        .state
        .dependencies
        .document_repository
        .load_document(doc.id)
        .await
        .unwrap()
        .unwrap()
        .into_document();
    let initial_sv = crdt.state_vector();
    let created_at = (Utc::now() - chrono::Duration::hours(3)).to_rfc3339();
    let task_id = "0190a000-0000-7000-8000-000000000951";
    crdt.add_blocks(&[
        crate::crdt::NewBlock {
            block: json!({ "id": "rec-block-complete", "type": "recurring" }),
            parent: None,
            before: None,
            label: None,
        },
        crate::crdt::NewBlock {
            block: json!({
                "id": task_id,
                "type": "recurring_task",
                "title": "Water plants",
                "schedule": { "every_minutes": 60 },
                "scheduleMode": "fixed",
                "rotationMode": "unassigned",
                "assignees": [],
                "createdAt": created_at,
            }),
            parent: Some("rec-block-complete".to_string()),
            before: None,
            label: None,
        },
    ])
    .unwrap();
    server
        .state
        .dependencies
        .document_repository
        .append_update(doc.id, alice_id, &crdt.encode_state_since(&initial_sv))
        .await
        .unwrap();

    let app = app_with_state(server.state.clone());

    let verify_res = tower::ServiceExt::oneshot(
        app.clone(),
        axum::http::Request::builder()
            .method("POST")
            .uri("/api/push/verify-due")
            .header("cookie", format!("session={alice_token}"))
            .header("content-type", "application/json")
            .body(axum::body::Body::from(
                json!({
                    "candidates": [
                        { "document_id": doc.id.to_string(), "task_id": task_id }
                    ]
                })
                .to_string(),
            ))
            .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(verify_res.status(), StatusCode::OK);
    let verify_json: serde_json::Value =
        serde_json::from_slice(&to_bytes(verify_res.into_body(), usize::MAX).await.unwrap())
            .unwrap();
    assert_eq!(
        verify_json["results"][0]["task_title"],
        json!("Water plants")
    );
    let initial_occ = verify_json["results"][0]["occurrence_key"]
        .as_str()
        .unwrap()
        .to_owned();
    let initial_due = verify_json["results"][0]["next_due_at_ms"]
        .as_i64()
        .unwrap();

    let complete_body = json!({
        "document_id": doc.id.to_string(),
        "task_id": task_id,
        "occurrence_key": initial_occ,
    })
    .to_string();

    let unauth_res = tower::ServiceExt::oneshot(
        app.clone(),
        axum::http::Request::builder()
            .method("POST")
            .uri("/api/push/complete-recurring")
            .header("content-type", "application/json")
            .body(axum::body::Body::from(complete_body.clone()))
            .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(unauth_res.status(), StatusCode::UNAUTHORIZED);

    let viewer_res = tower::ServiceExt::oneshot(
        app.clone(),
        axum::http::Request::builder()
            .method("POST")
            .uri("/api/push/complete-recurring")
            .header("cookie", format!("session={viewer_token}"))
            .header("content-type", "application/json")
            .body(axum::body::Body::from(complete_body.clone()))
            .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(viewer_res.status(), StatusCode::FORBIDDEN);

    let alice_res = tower::ServiceExt::oneshot(
        app.clone(),
        axum::http::Request::builder()
            .method("POST")
            .uri("/api/push/complete-recurring")
            .header("cookie", format!("session={alice_token}"))
            .header("content-type", "application/json")
            .body(axum::body::Body::from(complete_body.clone()))
            .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(alice_res.status(), StatusCode::OK);
    let alice_json: serde_json::Value =
        serde_json::from_slice(&to_bytes(alice_res.into_body(), usize::MAX).await.unwrap())
            .unwrap();
    assert_eq!(alice_json["completed"], json!(true));
    assert_eq!(alice_json["already_completed"], json!(false));
    assert_eq!(alice_json["title"], json!("Water plants"));
    let next_due = alice_json["next_due_at_ms"].as_i64().unwrap();
    assert!(next_due > initial_due);
    assert_ne!(
        alice_json["occurrence_key"].as_str(),
        Some(initial_occ.as_str())
    );

    let dup_res = tower::ServiceExt::oneshot(
        app.clone(),
        axum::http::Request::builder()
            .method("POST")
            .uri("/api/push/complete-recurring")
            .header("cookie", format!("session={alice_token}"))
            .header("content-type", "application/json")
            .body(axum::body::Body::from(complete_body))
            .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(dup_res.status(), StatusCode::OK);
    let dup_json: serde_json::Value =
        serde_json::from_slice(&to_bytes(dup_res.into_body(), usize::MAX).await.unwrap()).unwrap();
    assert_eq!(dup_json["completed"], json!(true));
    assert_eq!(dup_json["already_completed"], json!(true));
    assert_eq!(dup_json["next_due_at_ms"].as_i64(), Some(next_due));

    let reloaded = server
        .state
        .dependencies
        .document_repository
        .load_document(doc.id)
        .await
        .unwrap()
        .unwrap();
    let completions = reloaded
        .document()
        .snapshot()
        .unwrap()
        .inside
        .get(task_id)
        .cloned()
        .unwrap_or_default();
    assert_eq!(completions.len(), 1);
    assert_eq!(completions[0]["type"], json!("recurring_completion"));
    assert_eq!(completions[0]["count"], json!(1));
    assert_eq!(completions[0]["completedBy"], json!(alice_id.to_string()));
    assert!(completions[0]["scheduledFor"].is_string());
}

#[tokio::test]
async fn recurring_tasks_endpoint_lists_due_and_upcoming_for_user_without_loading_crdts() {
    use crate::controller::router::app_with_state;
    use axum::{body::to_bytes, http::StatusCode};

    let server = TestServer::start().await;
    let documents = server.documents.clone();
    let (alice_id, alice_token) = server.session("alice", "member").await;
    let (bob_id, bob_token) = server.session("bob", "member").await;
    let (viewer_id, viewer_token) = server.session("viewer", "member").await;

    let doc_a = server
        .document(json!({ "title": "Home Chores", "folder": PROJECTS_FOLDER }))
        .await;
    let doc_b = server
        .document(json!({ "title": "Office Tasks", "folder": PROJECTS_FOLDER }))
        .await;
    let doc_trashed = server
        .document(json!({ "title": "Old Chores", "folder": PROJECTS_FOLDER }))
        .await;
    for doc_id in [doc_a.id, doc_b.id, doc_trashed.id] {
        server
            .grant(
                &SubjectId::user(alice_id),
                "document",
                &doc_id.to_string(),
                "editor",
            )
            .await;
        server
            .grant(
                &SubjectId::user(bob_id),
                "document",
                &doc_id.to_string(),
                "editor",
            )
            .await;
        server
            .grant(
                &SubjectId::user(viewer_id),
                "document",
                &doc_id.to_string(),
                "viewer",
            )
            .await;
    }

    let due_created = (Utc::now() - chrono::Duration::minutes(150)).to_rfc3339();
    let upcoming_created = (Utc::now() - chrono::Duration::minutes(10)).to_rfc3339();
    let task_unassigned_due = "0190a000-0000-7000-8000-000000001001";
    let task_alice_rotate = "0190a000-0000-7000-8000-000000001002";
    let task_bob_only = "0190a000-0000-7000-8000-000000001003";
    let task_upcoming = "0190a000-0000-7000-8000-000000001004";
    let task_trashed = "0190a000-0000-7000-8000-000000001005";

    {
        let mut crdt = documents
            .load_document(doc_a.id)
            .await
            .unwrap()
            .unwrap()
            .into_document();
        let sv = crdt.state_vector();
        crdt.add_blocks(&[
            crate::crdt::NewBlock {
                block: json!({ "id": "rec-a", "type": "recurring" }),
                parent: None,
                before: None,
                label: None,
            },
            crate::crdt::NewBlock {
                block: json!({
                    "id": task_unassigned_due,
                    "type": "recurring_task",
                    "title": "Water plants",
                    "schedule": { "every_minutes": 60 },
                    "scheduleMode": "fixed",
                    "rotationMode": "unassigned",
                    "assignees": [],
                    "createdAt": due_created,
                }),
                parent: Some("rec-a".to_owned()),
                before: None,
                label: None,
            },
            crate::crdt::NewBlock {
                block: json!({
                    "id": task_alice_rotate,
                    "type": "recurring_task",
                    "title": "Take out trash",
                    "schedule": { "every_minutes": 60 },
                    "scheduleMode": "fixed",
                    "rotationMode": "rotate",
                    "poolMode": "include",
                    "assignees": [alice_id.to_string(), bob_id.to_string()],
                    "createdAt": due_created,
                }),
                parent: Some("rec-a".to_owned()),
                before: None,
                label: None,
            },
            crate::crdt::NewBlock {
                block: json!({
                    "id": task_bob_only,
                    "type": "recurring_task",
                    "title": "Bob chore",
                    "schedule": { "every_minutes": 60 },
                    "scheduleMode": "fixed",
                    "rotationMode": "rotate",
                    "poolMode": "exclude",
                    "assignees": [alice_id.to_string()],
                    "createdAt": due_created,
                }),
                parent: Some("rec-a".to_owned()),
                before: None,
                label: None,
            },
        ])
        .unwrap();
        documents
            .append_update(doc_a.id, alice_id, &crdt.encode_state_since(&sv))
            .await
            .unwrap();
        documents
            .update_document_properties(
                doc_a.id,
                &json!({ "title": "Home Chores", "folder": PROJECTS_FOLDER }),
            )
            .await
            .unwrap();
    }

    {
        let mut crdt = documents
            .load_document(doc_b.id)
            .await
            .unwrap()
            .unwrap()
            .into_document();
        let sv = crdt.state_vector();
        crdt.add_blocks(&[
            crate::crdt::NewBlock {
                block: json!({ "id": "rec-b", "type": "recurring" }),
                parent: None,
                before: None,
                label: None,
            },
            crate::crdt::NewBlock {
                block: json!({
                    "id": task_upcoming,
                    "type": "recurring_task",
                    "title": "Weekly report",
                    "schedule": { "every_minutes": 1440 },
                    "scheduleMode": "fixed",
                    "rotationMode": "unassigned",
                    "assignees": [],
                    "createdAt": upcoming_created,
                }),
                parent: Some("rec-b".to_owned()),
                before: None,
                label: None,
            },
        ])
        .unwrap();
        documents
            .append_update(doc_b.id, alice_id, &crdt.encode_state_since(&sv))
            .await
            .unwrap();
        documents
            .update_document_properties(
                doc_b.id,
                &json!({ "title": "Office Tasks", "folder": PROJECTS_FOLDER }),
            )
            .await
            .unwrap();
    }

    {
        let mut crdt = documents
            .load_document(doc_trashed.id)
            .await
            .unwrap()
            .unwrap()
            .into_document();
        let sv = crdt.state_vector();
        crdt.add_blocks(&[
            crate::crdt::NewBlock {
                block: json!({ "id": "rec-t", "type": "recurring" }),
                parent: None,
                before: None,
                label: None,
            },
            crate::crdt::NewBlock {
                block: json!({
                    "id": task_trashed,
                    "type": "recurring_task",
                    "title": "Trashed task",
                    "schedule": { "every_minutes": 60 },
                    "scheduleMode": "fixed",
                    "rotationMode": "unassigned",
                    "assignees": [],
                    "createdAt": due_created,
                }),
                parent: Some("rec-t".to_owned()),
                before: None,
                label: None,
            },
        ])
        .unwrap();
        documents
            .append_update(doc_trashed.id, alice_id, &crdt.encode_state_since(&sv))
            .await
            .unwrap();
        documents
            .delete_document(doc_trashed.id, alice_id)
            .await
            .unwrap();
    }

    let app = app_with_state(server.state.clone());

    let unauth = tower::ServiceExt::oneshot(
        app.clone(),
        axum::http::Request::builder()
            .method("GET")
            .uri("/api/push/recurring-tasks")
            .body(axum::body::Body::empty())
            .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(unauth.status(), StatusCode::UNAUTHORIZED);

    let loads_before = documents.document_loads();
    let alice_res = tower::ServiceExt::oneshot(
        app.clone(),
        axum::http::Request::builder()
            .method("GET")
            .uri("/api/push/recurring-tasks")
            .header("cookie", format!("session={alice_token}"))
            .body(axum::body::Body::empty())
            .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(alice_res.status(), StatusCode::OK);
    assert_eq!(
        documents.document_loads(),
        loads_before,
        "listing recurring tasks must not load CRDT documents"
    );
    let alice_json: serde_json::Value =
        serde_json::from_slice(&to_bytes(alice_res.into_body(), usize::MAX).await.unwrap())
            .unwrap();
    let alice_tasks = alice_json["tasks"].as_array().unwrap();
    let alice_task_ids: Vec<&str> = alice_tasks
        .iter()
        .map(|entry| entry["task_id"].as_str().unwrap())
        .collect();
    assert_eq!(
        alice_task_ids,
        vec![task_unassigned_due, task_alice_rotate, task_upcoming]
    );
    assert_eq!(alice_tasks[0]["document_title"], json!("Home Chores"));
    assert_eq!(alice_tasks[0]["due"], json!(true));
    assert_eq!(alice_tasks[0]["status"], json!("overdue"));
    assert_eq!(alice_tasks[0]["notification_title"], json!("Task Reminder"));
    assert_eq!(
        alice_tasks[0]["notification_body"],
        json!("Water plants task is due")
    );
    assert_eq!(alice_tasks[0]["schedule_summary"], json!("Every hour"));
    assert_eq!(alice_tasks[0]["schedule_mode"], json!("fixed"));
    assert_eq!(alice_tasks[0]["rotation_mode"], json!("unassigned"));
    assert_eq!(alice_tasks[0]["rotates_to_other"], json!(false));
    assert_eq!(alice_tasks[0]["assignee_pool_count"], json!(0));
    assert_eq!(alice_tasks[1]["schedule_summary"], json!("Every hour"));
    assert_eq!(alice_tasks[1]["rotation_mode"], json!("rotate"));
    assert_eq!(alice_tasks[1]["assignee_name"], json!("alice"));
    assert_eq!(alice_tasks[1]["next_assignee_name"], json!("bob"));
    assert_eq!(alice_tasks[1]["rotates_to_other"], json!(true));
    assert_eq!(alice_tasks[1]["assignee_pool"], json!(["alice", "bob"]));
    assert_eq!(alice_tasks[1]["assignee_pool_count"], json!(2));
    assert_eq!(alice_tasks[2]["document_title"], json!("Office Tasks"));
    assert_eq!(alice_tasks[2]["due"], json!(false));
    assert_eq!(alice_tasks[2]["status"], json!("upcoming"));
    assert_eq!(alice_tasks[2]["schedule_summary"], json!("Every day"));

    let viewer_res = tower::ServiceExt::oneshot(
        app.clone(),
        axum::http::Request::builder()
            .method("GET")
            .uri("/api/push/recurring-tasks")
            .header("cookie", format!("session={viewer_token}"))
            .body(axum::body::Body::empty())
            .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(viewer_res.status(), StatusCode::OK);
    let viewer_json: serde_json::Value =
        serde_json::from_slice(&to_bytes(viewer_res.into_body(), usize::MAX).await.unwrap())
            .unwrap();
    assert!(viewer_json["tasks"].as_array().unwrap().is_empty());

    let unassigned_occ = alice_tasks[0]["occurrence_key"]
        .as_str()
        .unwrap()
        .to_owned();
    let unassigned_complete_res = tower::ServiceExt::oneshot(
        app.clone(),
        axum::http::Request::builder()
            .method("POST")
            .uri("/api/push/complete-recurring")
            .header("cookie", format!("session={alice_token}"))
            .header("content-type", "application/json")
            .body(axum::body::Body::from(
                json!({
                    "document_id": doc_a.id.to_string(),
                    "task_id": task_unassigned_due,
                    "occurrence_key": unassigned_occ,
                })
                .to_string(),
            ))
            .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(unassigned_complete_res.status(), StatusCode::OK);
    let unassigned_complete_json: serde_json::Value = serde_json::from_slice(
        &to_bytes(unassigned_complete_res.into_body(), usize::MAX)
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(unassigned_complete_json["completed"], json!(true));
    assert_eq!(unassigned_complete_json["assigned_to_user"], json!(true));
    assert_eq!(unassigned_complete_json["status"], json!("done"));
    assert_eq!(
        unassigned_complete_json["schedule_summary"],
        json!("Every hour")
    );
    let unassigned_completion_id = unassigned_complete_json["completion_id"]
        .as_str()
        .unwrap()
        .to_owned();

    let rotate_occ = alice_tasks[1]["occurrence_key"]
        .as_str()
        .unwrap()
        .to_owned();
    let offline_completed_at_ms = (Utc::now() - chrono::Duration::minutes(5)).timestamp_millis();
    let complete_res = tower::ServiceExt::oneshot(
        app.clone(),
        axum::http::Request::builder()
            .method("POST")
            .uri("/api/push/complete-recurring")
            .header("cookie", format!("session={alice_token}"))
            .header("content-type", "application/json")
            .body(axum::body::Body::from(
                json!({
                    "document_id": doc_a.id.to_string(),
                    "task_id": task_alice_rotate,
                    "occurrence_key": rotate_occ,
                    "completed_at_ms": offline_completed_at_ms,
                })
                .to_string(),
            ))
            .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(complete_res.status(), StatusCode::OK);
    let complete_json: serde_json::Value = serde_json::from_slice(
        &to_bytes(complete_res.into_body(), usize::MAX)
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(complete_json["completed"], json!(true));
    assert_eq!(complete_json["already_completed"], json!(false));
    assert_eq!(complete_json["assigned_to_user"], json!(false));
    assert_eq!(complete_json["assignee_name"], json!("bob"));
    assert_eq!(complete_json["next_assignee_name"], json!("alice"));
    assert_eq!(complete_json["assignee_pool"], json!(["bob", "alice"]));
    assert_eq!(complete_json["assignee_pool_count"], json!(2));
    assert_eq!(complete_json["schedule_summary"], json!("Every hour"));
    assert_eq!(complete_json["completed_count"], json!(1));
    let completion_id = complete_json["completion_id"].as_str().unwrap().to_owned();

    let loads_after_complete = documents.document_loads();
    let bob_res = tower::ServiceExt::oneshot(
        app.clone(),
        axum::http::Request::builder()
            .method("GET")
            .uri("/api/push/recurring-tasks")
            .header("cookie", format!("session={bob_token}"))
            .body(axum::body::Body::empty())
            .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(bob_res.status(), StatusCode::OK);
    assert_eq!(documents.document_loads(), loads_after_complete);
    let bob_json: serde_json::Value =
        serde_json::from_slice(&to_bytes(bob_res.into_body(), usize::MAX).await.unwrap()).unwrap();
    let bob_tasks = bob_json["tasks"].as_array().unwrap();
    let bob_task_ids: Vec<&str> = bob_tasks
        .iter()
        .map(|entry| entry["task_id"].as_str().unwrap())
        .collect();
    assert!(bob_task_ids.contains(&task_alice_rotate));
    assert!(bob_task_ids.contains(&task_bob_only));
    assert!(bob_task_ids.contains(&task_unassigned_due));
    assert!(bob_task_ids.contains(&task_upcoming));
    let bob_rotated = bob_tasks
        .iter()
        .find(|entry| entry["task_id"] == json!(task_alice_rotate))
        .unwrap();
    assert_eq!(bob_rotated["status"], json!("upcoming"));
    assert_eq!(bob_rotated["assignee_name"], json!("bob"));
    assert_eq!(bob_rotated["next_assignee_name"], json!("alice"));
    assert_eq!(bob_rotated["rotates_to_other"], json!(true));

    let alice_after_res = tower::ServiceExt::oneshot(
        app.clone(),
        axum::http::Request::builder()
            .method("GET")
            .uri("/api/push/recurring-tasks")
            .header("cookie", format!("session={alice_token}"))
            .body(axum::body::Body::empty())
            .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(alice_after_res.status(), StatusCode::OK);
    assert_eq!(documents.document_loads(), loads_after_complete);
    let alice_after_json: serde_json::Value = serde_json::from_slice(
        &to_bytes(alice_after_res.into_body(), usize::MAX)
            .await
            .unwrap(),
    )
    .unwrap();
    let alice_after_tasks = alice_after_json["tasks"].as_array().unwrap();
    assert!(
        !alice_after_tasks
            .iter()
            .any(|entry| entry["task_id"] == json!(task_alice_rotate)),
        "rotated-away task drops from alice's list once online sync confirms bob is next"
    );
    let done_task = alice_after_tasks
        .iter()
        .find(|entry| entry["task_id"] == json!(task_unassigned_due))
        .expect("task still assigned to user stays visible as done until due again");
    assert_eq!(done_task["status"], json!("done"));
    assert_eq!(done_task["completed_count"], json!(1));
    assert_eq!(
        done_task["last_completion_id"],
        json!(unassigned_completion_id)
    );

    let viewer_undo = tower::ServiceExt::oneshot(
        app.clone(),
        axum::http::Request::builder()
            .method("POST")
            .uri("/api/push/undo-recurring")
            .header("cookie", format!("session={viewer_token}"))
            .header("content-type", "application/json")
            .body(axum::body::Body::from(
                json!({
                    "document_id": doc_a.id.to_string(),
                    "task_id": task_alice_rotate,
                    "completion_id": completion_id,
                })
                .to_string(),
            ))
            .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(viewer_undo.status(), StatusCode::FORBIDDEN);

    let undo_body = json!({
        "document_id": doc_a.id.to_string(),
        "task_id": task_alice_rotate,
        "completion_id": completion_id,
    })
    .to_string();
    let undo_res = tower::ServiceExt::oneshot(
        app.clone(),
        axum::http::Request::builder()
            .method("POST")
            .uri("/api/push/undo-recurring")
            .header("cookie", format!("session={alice_token}"))
            .header("content-type", "application/json")
            .body(axum::body::Body::from(undo_body.clone()))
            .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(undo_res.status(), StatusCode::OK);
    let undo_json: serde_json::Value =
        serde_json::from_slice(&to_bytes(undo_res.into_body(), usize::MAX).await.unwrap()).unwrap();
    assert_eq!(undo_json["undone"], json!(true));
    assert_eq!(undo_json["already_undone"], json!(false));
    assert_eq!(undo_json["assigned_to_user"], json!(true));
    assert_eq!(undo_json["assignee_name"], json!("alice"));
    assert_eq!(undo_json["next_assignee_name"], json!("bob"));
    assert_eq!(undo_json["rotates_to_other"], json!(true));
    assert_eq!(undo_json["status"], json!("overdue"));
    assert_eq!(undo_json["completed_count"], json!(0));
    assert_eq!(undo_json["last_completion_id"], json!(null));

    let undo_again = tower::ServiceExt::oneshot(
        app,
        axum::http::Request::builder()
            .method("POST")
            .uri("/api/push/undo-recurring")
            .header("cookie", format!("session={alice_token}"))
            .header("content-type", "application/json")
            .body(axum::body::Body::from(undo_body))
            .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(undo_again.status(), StatusCode::OK);
    let undo_again_json: serde_json::Value =
        serde_json::from_slice(&to_bytes(undo_again.into_body(), usize::MAX).await.unwrap())
            .unwrap();
    assert_eq!(undo_again_json["undone"], json!(true));
    assert_eq!(undo_again_json["already_undone"], json!(true));
}

#[tokio::test]
async fn push_read_refuses_fabrication_and_uses_stable_recurring_dedup_key() {
    use crate::controller::router::app_with_state;
    use axum::{body::to_bytes, http::StatusCode};

    let server = TestServer::start().await;
    let (alice_id, alice_token) = server.session("alice", "member").await;
    let doc = server
        .document(json!({ "title": "Chores", "folder": PROJECTS_FOLDER }))
        .await;
    server
        .grant(
            &SubjectId::user(alice_id),
            "document",
            &doc.id.to_string(),
            "editor",
        )
        .await;

    let mut crdt = server
        .state
        .dependencies
        .document_repository
        .load_document(doc.id)
        .await
        .unwrap()
        .unwrap()
        .into_document();
    let initial_sv = crdt.state_vector();
    let due_created = (Utc::now() - chrono::Duration::hours(3)).to_rfc3339();
    let future_created = (Utc::now() - chrono::Duration::minutes(5)).to_rfc3339();
    let due_task_id = "0190a000-0000-7000-8000-000000002001";
    let future_task_id = "0190a000-0000-7000-8000-000000002002";
    crdt.add_blocks(&[
        crate::crdt::NewBlock {
            block: json!({ "id": "rec-sec-1", "type": "recurring" }),
            parent: None,
            before: None,
            label: None,
        },
        crate::crdt::NewBlock {
            block: json!({
                "id": due_task_id,
                "type": "recurring_task",
                "title": "Original title",
                "schedule": { "every_minutes": 60 },
                "scheduleMode": "fixed",
                "rotationMode": "unassigned",
                "assignees": [],
                "createdAt": due_created,
            }),
            parent: Some("rec-sec-1".to_string()),
            before: None,
            label: None,
        },
        crate::crdt::NewBlock {
            block: json!({
                "id": future_task_id,
                "type": "recurring_task",
                "title": "Future task",
                "schedule": { "every_minutes": 1440 },
                "scheduleMode": "fixed",
                "rotationMode": "unassigned",
                "assignees": [],
                "createdAt": future_created,
            }),
            parent: Some("rec-sec-1".to_string()),
            before: None,
            label: None,
        },
    ])
    .unwrap();
    server
        .state
        .dependencies
        .document_repository
        .append_update(doc.id, alice_id, &crdt.encode_state_since(&initial_sv))
        .await
        .unwrap();

    let app = app_with_state(server.state.clone());
    for fabricated in [
        json!({
            "dedup_key": "mention:forged-1",
            "kind": "mention",
            "title": "Forged mention",
            "body": "Spoofed text",
            "document_id": doc.id.to_string(),
            "block_id": due_task_id,
        }),
        json!({
            "dedup_key": "automation:forged-2",
            "kind": "automation",
            "title": "Forged automation",
            "body": "Spoofed",
            "document_id": doc.id.to_string(),
            "block_id": due_task_id,
        }),
        json!({
            "dedup_key": format!("recurring:{}:{future_task_id}:count:1@9999999999999", doc.id),
            "kind": "recurring_task_due",
            "title": "Future task",
            "body": "Not due yet",
            "document_id": doc.id.to_string(),
            "block_id": future_task_id,
        }),
        json!({
            "dedup_key": format!("recurring:{}:{due_task_id}:count:99@1000", doc.id),
            "kind": "recurring_task_due",
            "title": "Wrong occurrence",
            "body": "Spoofed",
            "document_id": doc.id.to_string(),
            "block_id": due_task_id,
        }),
    ] {
        let res = tower::ServiceExt::oneshot(
            app.clone(),
            axum::http::Request::builder()
                .method("POST")
                .uri("/api/push/read")
                .header("cookie", format!("session={alice_token}"))
                .header("content-type", "application/json")
                .body(axum::body::Body::from(fabricated.to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
        assert_eq!(res.status(), StatusCode::NO_CONTENT);
    }
    assert!(
        server
            .state
            .dependencies
            .user_repository
            .list_user_notifications(alice_id, None, 20)
            .await
            .unwrap()
            .is_empty()
    );

    let verify_res = tower::ServiceExt::oneshot(
        app.clone(),
        axum::http::Request::builder()
            .method("POST")
            .uri("/api/push/verify-due")
            .header("cookie", format!("session={alice_token}"))
            .header("content-type", "application/json")
            .body(axum::body::Body::from(
                json!({
                    "candidates": [{ "document_id": doc.id.to_string(), "task_id": due_task_id }]
                })
                .to_string(),
            ))
            .unwrap(),
    )
    .await
    .unwrap();
    let verify_json: serde_json::Value =
        serde_json::from_slice(&to_bytes(verify_res.into_body(), usize::MAX).await.unwrap())
            .unwrap();
    let dedup_before_rename = verify_json["results"][0]["dedup_key"]
        .as_str()
        .unwrap()
        .to_string();
    assert!(dedup_before_rename.starts_with(&format!("recurring:{}:{due_task_id}:", doc.id)));
    assert!(!dedup_before_rename.contains("Original title"));

    let legit_read = tower::ServiceExt::oneshot(
        app.clone(),
        axum::http::Request::builder()
            .method("POST")
            .uri("/api/push/read")
            .header("cookie", format!("session={alice_token}"))
            .header("content-type", "application/json")
            .body(axum::body::Body::from(
                json!({
                    "dedup_key": dedup_before_rename,
                    "kind": "recurring_task_due",
                    "title": "ATTACKER SPOOFED TITLE",
                    "body": "ATTACKER SPOOFED BODY",
                    "document_id": doc.id.to_string(),
                    "block_id": due_task_id,
                    "created_at": "2000-01-01T00:00:00Z",
                })
                .to_string(),
            ))
            .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(legit_read.status(), StatusCode::NO_CONTENT);

    let stored = server
        .state
        .dependencies
        .user_repository
        .list_user_notifications(alice_id, None, 10)
        .await
        .unwrap();
    assert_eq!(stored.len(), 1);
    assert_eq!(stored[0].title, "Task Reminder");
    assert_eq!(stored[0].body, "Original title task is due");
    assert!(stored[0].read_at.is_some());
    assert!(!stored[0].created_at.starts_with("2000-01-01"));

    let rename_sv = crdt.state_vector();
    crdt.patch_block(due_task_id, &json!({ "title": "Renamed title" }))
        .unwrap();
    server
        .state
        .dependencies
        .document_repository
        .append_update(doc.id, alice_id, &crdt.encode_state_since(&rename_sv))
        .await
        .unwrap();

    let after_rename = tower::ServiceExt::oneshot(
        app,
        axum::http::Request::builder()
            .method("POST")
            .uri("/api/push/verify-due")
            .header("cookie", format!("session={alice_token}"))
            .header("content-type", "application/json")
            .body(axum::body::Body::from(
                json!({
                    "candidates": [{ "document_id": doc.id.to_string(), "task_id": due_task_id }]
                })
                .to_string(),
            ))
            .unwrap(),
    )
    .await
    .unwrap();
    let after_rename_json: serde_json::Value = serde_json::from_slice(
        &to_bytes(after_rename.into_body(), usize::MAX)
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(
        after_rename_json["results"][0]["dedup_key"],
        json!(dedup_before_rename)
    );
    assert_eq!(after_rename_json["results"][0]["due"], json!(false));
}

#[tokio::test]
async fn automation_notification_strips_unreadable_cross_document_redirect() {
    let server = TestServer::start().await;
    let (alice_id, _) = server.session("alice", "member").await;
    let (bob_id, _) = server.session("bob", "member").await;

    let shared_doc = server
        .document(json!({ "title": "Shared", "folder": PROJECTS_FOLDER }))
        .await;
    let secret_doc = server
        .document(json!({ "title": "Secret", "folder": PROJECTS_FOLDER }))
        .await;
    let revocable_doc = server
        .document(json!({ "title": "Revocable", "folder": PROJECTS_FOLDER }))
        .await;
    server
        .grant(
            &SubjectId::user(alice_id),
            "document",
            &shared_doc.id.to_string(),
            "editor",
        )
        .await;
    server
        .grant(
            &SubjectId::user(bob_id),
            "document",
            &secret_doc.id.to_string(),
            "owner",
        )
        .await;
    server
        .grant(
            &SubjectId::user(alice_id),
            "document",
            &revocable_doc.id.to_string(),
            "viewer",
        )
        .await;

    dispatch_automation_notifications(
        &server.state,
        shared_doc.id,
        alice_id,
        "Cross doc",
        &[
            EmittedNotification {
                title: "Secret redirect".to_string(),
                body: "Body".to_string(),
                recipients: vec![alice_id.to_string()],
                document_id: Some(secret_doc.id.to_string()),
                block_id: Some("secret-block".to_string()),
                property: Some("Salary".to_string()),
                action_label: Some("Open secret".to_string()),
            },
            EmittedNotification {
                title: "Revocable redirect".to_string(),
                body: "Body".to_string(),
                recipients: vec![alice_id.to_string()],
                document_id: Some(revocable_doc.id.to_string()),
                block_id: Some("rev-block".to_string()),
                property: Some("Status".to_string()),
                action_label: Some("Open revocable".to_string()),
            },
        ],
    )
    .await;

    let before_revoke = graphql_call(
        &server.state,
        authenticated(alice_id, "alice", "member"),
        "{ myNotifications { items { title actionJson } } }".to_string(),
    )
    .await;
    let items_before = before_revoke["data"]["myNotifications"]["items"]
        .as_array()
        .unwrap();
    let secret_item = items_before
        .iter()
        .find(|item| item["title"] == json!("Secret redirect"))
        .unwrap();
    let secret_action: serde_json::Value =
        serde_json::from_str(secret_item["actionJson"].as_str().unwrap()).unwrap();
    assert_eq!(
        secret_action,
        json!({
            "kind": "redirect",
            "document_id": shared_doc.id.to_string(),
        })
    );
    let revocable_item = items_before
        .iter()
        .find(|item| item["title"] == json!("Revocable redirect"))
        .unwrap();
    let revocable_action: serde_json::Value =
        serde_json::from_str(revocable_item["actionJson"].as_str().unwrap()).unwrap();
    assert_eq!(
        revocable_action["document_id"],
        json!(revocable_doc.id.to_string())
    );

    server
        .state
        .dependencies
        .document_repository
        .delete_document(revocable_doc.id, bob_id)
        .await
        .unwrap();

    let after_revoke = graphql_call(
        &server.state,
        authenticated(alice_id, "alice", "member"),
        "{ myNotifications { items { title actionJson } } }".to_string(),
    )
    .await;
    let items_after = after_revoke["data"]["myNotifications"]["items"]
        .as_array()
        .unwrap();
    let revocable_after = items_after
        .iter()
        .find(|item| item["title"] == json!("Revocable redirect"))
        .unwrap();
    let revocable_after_action: serde_json::Value =
        serde_json::from_str(revocable_after["actionJson"].as_str().unwrap()).unwrap();
    assert_eq!(
        revocable_after_action,
        json!({
            "kind": "redirect",
            "document_id": shared_doc.id.to_string(),
        })
    );
}

#[tokio::test]
async fn read_cursor_does_not_suppress_unnotified_overdue_recurring_tasks() {
    use crate::controller::router::app_with_state;
    use axum::{body::to_bytes, http::StatusCode};

    let server = TestServer::start().await;
    let (alice_id, alice_token) = server.session("alice", "member").await;
    let doc = server
        .document(json!({ "title": "Chores", "folder": PROJECTS_FOLDER }))
        .await;
    server
        .grant(
            &SubjectId::user(alice_id),
            "document",
            &doc.id.to_string(),
            "editor",
        )
        .await;

    server
        .state
        .dependencies
        .user_repository
        .advance_notification_read_cursor(alice_id, Utc::now(), None)
        .await
        .unwrap();

    let mut crdt = server
        .state
        .dependencies
        .document_repository
        .load_document(doc.id)
        .await
        .unwrap()
        .unwrap()
        .into_document();
    let sv = crdt.state_vector();
    let created_at = (Utc::now() - chrono::Duration::hours(3)).to_rfc3339();
    let task_id = "0190a000-0000-7000-8000-000000002101";
    crdt.add_blocks(&[
        crate::crdt::NewBlock {
            block: json!({ "id": "rec-cursor-1", "type": "recurring" }),
            parent: None,
            before: None,
            label: None,
        },
        crate::crdt::NewBlock {
            block: json!({
                "id": task_id,
                "type": "recurring_task",
                "title": "Overdue task",
                "schedule": { "every_minutes": 60 },
                "scheduleMode": "fixed",
                "rotationMode": "unassigned",
                "assignees": [],
                "createdAt": created_at,
            }),
            parent: Some("rec-cursor-1".to_string()),
            before: None,
            label: None,
        },
    ])
    .unwrap();
    server
        .state
        .dependencies
        .document_repository
        .append_update(doc.id, alice_id, &crdt.encode_state_since(&sv))
        .await
        .unwrap();

    let app = app_with_state(server.state.clone());
    let list_res = tower::ServiceExt::oneshot(
        app.clone(),
        axum::http::Request::builder()
            .method("GET")
            .uri("/api/push/recurring-tasks")
            .header("cookie", format!("session={alice_token}"))
            .body(axum::body::Body::empty())
            .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(list_res.status(), StatusCode::OK);
    let list_json: serde_json::Value =
        serde_json::from_slice(&to_bytes(list_res.into_body(), usize::MAX).await.unwrap()).unwrap();
    assert_eq!(list_json["tasks"][0]["due"], json!(true));
    let dedup_key = list_json["tasks"][0]["dedup_key"]
        .as_str()
        .unwrap()
        .to_string();
    let due_at_ms = list_json["tasks"][0]["due_at_ms"].as_i64().unwrap();

    let verify_res = tower::ServiceExt::oneshot(
        app.clone(),
        axum::http::Request::builder()
            .method("POST")
            .uri("/api/push/verify-due")
            .header("cookie", format!("session={alice_token}"))
            .header("content-type", "application/json")
            .body(axum::body::Body::from(
                json!({
                    "candidates": [{ "document_id": doc.id.to_string(), "task_id": task_id }]
                })
                .to_string(),
            ))
            .unwrap(),
    )
    .await
    .unwrap();
    let verify_json: serde_json::Value =
        serde_json::from_slice(&to_bytes(verify_res.into_body(), usize::MAX).await.unwrap())
            .unwrap();
    assert_eq!(verify_json["results"][0]["due"], json!(true));

    server
        .state
        .dependencies
        .user_repository
        .insert_user_notifications(&[crate::ports::repository::NewUserNotification {
            user_id: alice_id,
            kind: crate::ports::repository::NotificationKind::RecurringTaskDue,
            title: "Task Reminder".to_string(),
            body: "Overdue task is due".to_string(),
            actor_id: None,
            document_id: Some(doc.id),
            action: crate::ports::repository::NotificationAction::Redirect {
                document_id: doc.id.to_string(),
                block_id: Some(task_id.to_string()),
                property: None,
                label: None,
            },
            dedup_key: Some(dedup_key),
            created_at: chrono::DateTime::from_timestamp_millis(due_at_ms),
        }])
        .await
        .unwrap();

    let after_delivered = tower::ServiceExt::oneshot(
        app,
        axum::http::Request::builder()
            .method("GET")
            .uri("/api/push/recurring-tasks")
            .header("cookie", format!("session={alice_token}"))
            .body(axum::body::Body::empty())
            .unwrap(),
    )
    .await
    .unwrap();
    let after_json: serde_json::Value = serde_json::from_slice(
        &to_bytes(after_delivered.into_body(), usize::MAX)
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(after_json["tasks"][0]["due"], json!(false));
}

#[tokio::test]
async fn recurring_tasks_endpoint_scans_past_512_unreadable_triggers() {
    use crate::controller::router::app_with_state;
    use axum::{body::to_bytes, http::StatusCode};

    let server = TestServer::start().await;
    let (alice_id, _) = server.session("alice", "member").await;
    let (bob_id, bob_token) = server.session("bob", "member").await;

    let alice_doc = server
        .document(json!({ "title": "Alice Private", "folder": PROJECTS_FOLDER }))
        .await;
    let bob_doc = server
        .document(json!({ "title": "Bob Tasks", "folder": PROJECTS_FOLDER }))
        .await;
    server
        .grant(
            &SubjectId::user(alice_id),
            "document",
            &alice_doc.id.to_string(),
            "owner",
        )
        .await;
    server
        .grant(
            &SubjectId::user(bob_id),
            "document",
            &bob_doc.id.to_string(),
            "owner",
        )
        .await;

    {
        let mut crdt = server
            .documents
            .load_document(alice_doc.id)
            .await
            .unwrap()
            .unwrap()
            .into_document();
        let sv = crdt.state_vector();
        let earlier = (Utc::now() - chrono::Duration::hours(10)).to_rfc3339();
        let mut blocks = vec![crate::crdt::NewBlock {
            block: json!({ "id": "rec-alice-many", "type": "recurring" }),
            parent: None,
            before: None,
            label: None,
        }];
        for idx in 0..520usize {
            blocks.push(crate::crdt::NewBlock {
                block: json!({
                    "id": format!("0190a000-0000-7000-8000-{idx:012}"),
                    "type": "recurring_task",
                    "title": format!("Alice task {idx}"),
                    "schedule": { "every_minutes": 60 },
                    "scheduleMode": "fixed",
                    "rotationMode": "unassigned",
                    "assignees": [],
                    "createdAt": earlier,
                }),
                parent: Some("rec-alice-many".to_string()),
                before: None,
                label: None,
            });
        }
        crdt.add_blocks(&blocks).unwrap();
        server
            .documents
            .append_update(alice_doc.id, alice_id, &crdt.encode_state_since(&sv))
            .await
            .unwrap();
    }

    let bob_task_id = "0190a000-0000-7000-8000-000000009999";
    {
        let mut crdt = server
            .documents
            .load_document(bob_doc.id)
            .await
            .unwrap()
            .unwrap()
            .into_document();
        let sv = crdt.state_vector();
        let later = (Utc::now() - chrono::Duration::hours(2)).to_rfc3339();
        crdt.add_blocks(&[
            crate::crdt::NewBlock {
                block: json!({ "id": "rec-bob-1", "type": "recurring" }),
                parent: None,
                before: None,
                label: None,
            },
            crate::crdt::NewBlock {
                block: json!({
                    "id": bob_task_id,
                    "type": "recurring_task",
                    "title": "Bob due task",
                    "schedule": { "every_minutes": 60 },
                    "scheduleMode": "fixed",
                    "rotationMode": "unassigned",
                    "assignees": [],
                    "createdAt": later,
                }),
                parent: Some("rec-bob-1".to_string()),
                before: None,
                label: None,
            },
        ])
        .unwrap();
        server
            .documents
            .append_update(bob_doc.id, bob_id, &crdt.encode_state_since(&sv))
            .await
            .unwrap();
    }

    let app = app_with_state(server.state.clone());
    let bob_res = tower::ServiceExt::oneshot(
        app,
        axum::http::Request::builder()
            .method("GET")
            .uri("/api/push/recurring-tasks")
            .header("cookie", format!("session={bob_token}"))
            .body(axum::body::Body::empty())
            .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(bob_res.status(), StatusCode::OK);
    let bob_json: serde_json::Value =
        serde_json::from_slice(&to_bytes(bob_res.into_body(), usize::MAX).await.unwrap()).unwrap();
    let tasks = bob_json["tasks"].as_array().unwrap();
    assert_eq!(tasks.len(), 1);
    assert_eq!(tasks[0]["task_id"], json!(bob_task_id));
    assert_eq!(tasks[0]["due"], json!(true));
}

#[tokio::test]
async fn my_notifications_returns_continuation_cursor_beyond_five_unreadable_batches() {
    let server = TestServer::start().await;
    let (alice_id, _) = server.session("alice", "member").await;
    let (bob_id, _) = server.session("bob", "member").await;

    let readable_doc = server
        .document(json!({ "title": "Readable", "folder": PROJECTS_FOLDER }))
        .await;
    let private_doc = server
        .document(json!({ "title": "Private", "folder": PROJECTS_FOLDER }))
        .await;
    server
        .grant(
            &SubjectId::user(alice_id),
            "document",
            &readable_doc.id.to_string(),
            "viewer",
        )
        .await;
    server
        .grant(
            &SubjectId::user(bob_id),
            "document",
            &private_doc.id.to_string(),
            "owner",
        )
        .await;

    let base = Utc::now() - chrono::Duration::hours(2);
    let mut entries = vec![crate::ports::repository::NewUserNotification {
        user_id: alice_id,
        kind: crate::ports::repository::NotificationKind::Mention,
        title: "Older readable".to_string(),
        body: "Visible".to_string(),
        actor_id: Some(bob_id),
        document_id: Some(readable_doc.id),
        action: crate::ports::repository::NotificationAction::Redirect {
            document_id: readable_doc.id.to_string(),
            block_id: None,
            property: None,
            label: None,
        },
        dedup_key: Some("mention:older-readable".to_string()),
        created_at: Some(base),
    }];
    for idx in 1..=16i64 {
        entries.push(crate::ports::repository::NewUserNotification {
            user_id: alice_id,
            kind: crate::ports::repository::NotificationKind::Mention,
            title: format!("Unreadable {idx}"),
            body: "Hidden".to_string(),
            actor_id: Some(bob_id),
            document_id: Some(private_doc.id),
            action: crate::ports::repository::NotificationAction::Redirect {
                document_id: private_doc.id.to_string(),
                block_id: None,
                property: None,
                label: None,
            },
            dedup_key: Some(format!("mention:hidden-{idx}")),
            created_at: Some(base + chrono::Duration::seconds(idx)),
        });
    }
    server
        .state
        .dependencies
        .user_repository
        .insert_user_notifications(&entries)
        .await
        .unwrap();

    let page1 = graphql_call(
        &server.state,
        authenticated(alice_id, "alice", "member"),
        "{ myNotifications(limit: 2) { items { title } nextCursor } }".to_string(),
    )
    .await;
    assert_eq!(
        page1["data"]["myNotifications"]["items"]
            .as_array()
            .unwrap()
            .len(),
        0
    );
    let cursor = page1["data"]["myNotifications"]["nextCursor"]
        .as_str()
        .expect("continuation cursor required when scan cap hit")
        .to_string();

    let page2 = graphql_call(
        &server.state,
        authenticated(alice_id, "alice", "member"),
        format!(
            "{{ myNotifications(before: \"{cursor}\", limit: 2) {{ items {{ title }} nextCursor }} }}"
        ),
    )
    .await;
    let items2 = page2["data"]["myNotifications"]["items"]
        .as_array()
        .unwrap();
    assert_eq!(items2.len(), 1);
    assert_eq!(items2[0]["title"], json!("Older readable"));
    assert!(page2["data"]["myNotifications"]["nextCursor"].is_null());
}

#[tokio::test]
async fn complete_recurring_concurrent_deduplicates_and_undo_removes_single_completion() {
    use crate::controller::router::app_with_state;
    use axum::{body::to_bytes, http::StatusCode};

    let server = TestServer::start().await;
    let (alice_id, alice_token) = server.session("alice", "member").await;
    let (bob_id, bob_token) = server.session("bob", "member").await;
    let doc = server
        .document(json!({ "title": "Team Chores", "folder": PROJECTS_FOLDER }))
        .await;
    for uid in [alice_id, bob_id] {
        server
            .grant(
                &SubjectId::user(uid),
                "document",
                &doc.id.to_string(),
                "editor",
            )
            .await;
    }

    let task_id = "0190a000-0000-7000-8000-000000002201";
    let created_at = (Utc::now() - chrono::Duration::hours(3)).to_rfc3339();
    {
        let mut crdt = server
            .documents
            .load_document(doc.id)
            .await
            .unwrap()
            .unwrap()
            .into_document();
        let sv = crdt.state_vector();
        crdt.add_blocks(&[
            crate::crdt::NewBlock {
                block: json!({ "id": "rec-race-1", "type": "recurring" }),
                parent: None,
                before: None,
                label: None,
            },
            crate::crdt::NewBlock {
                block: json!({
                    "id": task_id,
                    "type": "recurring_task",
                    "title": "Check logs",
                    "schedule": { "every_minutes": 60 },
                    "scheduleMode": "fixed",
                    "rotationMode": "unassigned",
                    "assignees": [],
                    "createdAt": created_at,
                }),
                parent: Some("rec-race-1".to_string()),
                before: None,
                label: None,
            },
        ])
        .unwrap();
        server
            .documents
            .append_update(doc.id, alice_id, &crdt.encode_state_since(&sv))
            .await
            .unwrap();
    }

    let app = app_with_state(server.state.clone());
    let verify_res = tower::ServiceExt::oneshot(
        app.clone(),
        axum::http::Request::builder()
            .method("POST")
            .uri("/api/push/verify-due")
            .header("cookie", format!("session={alice_token}"))
            .header("content-type", "application/json")
            .body(axum::body::Body::from(
                json!({
                    "candidates": [{ "document_id": doc.id.to_string(), "task_id": task_id }]
                })
                .to_string(),
            ))
            .unwrap(),
    )
    .await
    .unwrap();
    let verify_json: serde_json::Value =
        serde_json::from_slice(&to_bytes(verify_res.into_body(), usize::MAX).await.unwrap())
            .unwrap();
    let occ = verify_json["results"][0]["occurrence_key"]
        .as_str()
        .unwrap()
        .to_string();

    let complete_body = json!({
        "document_id": doc.id.to_string(),
        "task_id": task_id,
        "occurrence_key": occ,
    })
    .to_string();
    let mut handles = Vec::new();
    for _ in 0..5 {
        let app = app.clone();
        let token = alice_token.clone();
        let body = complete_body.clone();
        handles.push(tokio::spawn(async move {
            let res = tower::ServiceExt::oneshot(
                app,
                axum::http::Request::builder()
                    .method("POST")
                    .uri("/api/push/complete-recurring")
                    .header("cookie", format!("session={token}"))
                    .header("content-type", "application/json")
                    .body(axum::body::Body::from(body))
                    .unwrap(),
            )
            .await
            .unwrap();
            assert_eq!(res.status(), StatusCode::OK);
            let json: serde_json::Value =
                serde_json::from_slice(&to_bytes(res.into_body(), usize::MAX).await.unwrap())
                    .unwrap();
            json["already_completed"].as_bool().unwrap()
        }));
    }
    let mut winners = 0usize;
    let mut losers = 0usize;
    for handle in handles {
        if handle.await.unwrap() {
            losers += 1;
        } else {
            winners += 1;
        }
    }
    assert_eq!(winners, 1);
    assert_eq!(losers, 4);

    let after_race = server
        .documents
        .load_document(doc.id)
        .await
        .unwrap()
        .unwrap()
        .document()
        .snapshot()
        .unwrap()
        .inside
        .get(task_id)
        .cloned()
        .unwrap_or_default();
    assert_eq!(after_race.len(), 1);

    let alice_comp_id = "0190a000-0000-7000-8000-0000000022aa";
    let bob_comp_id = "0190a000-0000-7000-8000-0000000022bb";
    {
        let mut crdt = server
            .documents
            .load_document(doc.id)
            .await
            .unwrap()
            .unwrap()
            .into_document();
        let sv = crdt.state_vector();
        let now_iso = Utc::now().to_rfc3339();
        crdt.add_blocks(&[
            crate::crdt::NewBlock {
                block: json!({
                    "id": alice_comp_id,
                    "type": "recurring_completion",
                    "count": 2,
                    "completedBy": alice_id.to_string(),
                    "completedAt": now_iso,
                }),
                parent: Some(task_id.to_string()),
                before: None,
                label: None,
            },
            crate::crdt::NewBlock {
                block: json!({
                    "id": bob_comp_id,
                    "type": "recurring_completion",
                    "count": 2,
                    "completedBy": bob_id.to_string(),
                    "completedAt": now_iso,
                }),
                parent: Some(task_id.to_string()),
                before: None,
                label: None,
            },
        ])
        .unwrap();
        server
            .documents
            .append_update(doc.id, bob_id, &crdt.encode_state_since(&sv))
            .await
            .unwrap();
    }

    let undo_res = tower::ServiceExt::oneshot(
        app,
        axum::http::Request::builder()
            .method("POST")
            .uri("/api/push/undo-recurring")
            .header("cookie", format!("session={bob_token}"))
            .header("content-type", "application/json")
            .body(axum::body::Body::from(
                json!({
                    "document_id": doc.id.to_string(),
                    "task_id": task_id,
                    "completion_id": bob_comp_id,
                })
                .to_string(),
            ))
            .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(undo_res.status(), StatusCode::OK);
    let remaining_ids: Vec<String> = server
        .documents
        .load_document(doc.id)
        .await
        .unwrap()
        .unwrap()
        .document()
        .snapshot()
        .unwrap()
        .inside
        .get(task_id)
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .filter_map(|block| block.get("id").and_then(Value::as_str).map(str::to_owned))
        .collect();
    assert!(!remaining_ids.contains(&bob_comp_id.to_string()));
    assert!(remaining_ids.contains(&alice_comp_id.to_string()));

    let omit_occ_task_id = "0190a000-0000-7000-8000-000000002202";
    {
        let mut crdt = server
            .documents
            .load_document(doc.id)
            .await
            .unwrap()
            .unwrap()
            .into_document();
        let sv = crdt.state_vector();
        crdt.add_blocks(&[crate::crdt::NewBlock {
            block: json!({
                "id": omit_occ_task_id,
                "type": "recurring_task",
                "title": "Omitted occ key task",
                "schedule": { "every_minutes": 60 },
                "scheduleMode": "fixed",
                "rotationMode": "unassigned",
                "assignees": [],
                "createdAt": created_at,
            }),
            parent: Some("rec-race-1".to_string()),
            before: None,
            label: None,
        }])
        .unwrap();
        server
            .documents
            .append_update(doc.id, alice_id, &crdt.encode_state_since(&sv))
            .await
            .unwrap();
    }
    let omit_body = json!({
        "document_id": doc.id.to_string(),
        "task_id": omit_occ_task_id,
    })
    .to_string();
    server
        .documents
        .set_apply_command_barrier(Some(Arc::new(tokio::sync::Barrier::new(5))));
    let app_omit = app_with_state(server.state.clone());
    let mut omit_handles = Vec::new();
    for _ in 0..5 {
        let app = app_omit.clone();
        let token = alice_token.clone();
        let body = omit_body.clone();
        omit_handles.push(tokio::spawn(async move {
            let res = tower::ServiceExt::oneshot(
                app,
                axum::http::Request::builder()
                    .method("POST")
                    .uri("/api/push/complete-recurring")
                    .header("cookie", format!("session={token}"))
                    .header("content-type", "application/json")
                    .body(axum::body::Body::from(body))
                    .unwrap(),
            )
            .await
            .unwrap();
            assert_eq!(res.status(), StatusCode::OK);
            let json: serde_json::Value =
                serde_json::from_slice(&to_bytes(res.into_body(), usize::MAX).await.unwrap())
                    .unwrap();
            json["already_completed"].as_bool().unwrap()
        }));
    }
    let mut omit_winners = 0usize;
    let mut omit_losers = 0usize;
    for handle in omit_handles {
        if handle.await.unwrap() {
            omit_losers += 1;
        } else {
            omit_winners += 1;
        }
    }
    server.documents.set_apply_command_barrier(None);
    assert_eq!(omit_winners, 1);
    assert_eq!(omit_losers, 4);
    let after_omit = server
        .documents
        .load_document(doc.id)
        .await
        .unwrap()
        .unwrap()
        .document()
        .snapshot()
        .unwrap()
        .inside
        .get(omit_occ_task_id)
        .cloned()
        .unwrap_or_default();
    assert_eq!(after_omit.len(), 1);
}

#[tokio::test]
async fn complete_recurring_task_returns_404_when_task_deleted_concurrently() {
    use crate::controller::router::app_with_state;
    use axum::http::StatusCode;

    let server = TestServer::start().await;
    let (alice_id, alice_token) = server.session("alice", "member").await;
    let doc = server
        .document(json!({ "title": "Ops", "folder": PROJECTS_FOLDER }))
        .await;
    server
        .grant(
            &SubjectId::user(alice_id),
            "document",
            &doc.id.to_string(),
            "editor",
        )
        .await;
    let task_id = "0190a000-0000-7000-8000-000000002301";
    let created_at = (Utc::now() - chrono::Duration::hours(3)).to_rfc3339();
    {
        let mut crdt = server
            .documents
            .load_document(doc.id)
            .await
            .unwrap()
            .unwrap()
            .into_document();
        let sv = crdt.state_vector();
        crdt.add_blocks(&[
            crate::crdt::NewBlock {
                block: json!({ "id": "rec-del-1", "type": "recurring" }),
                parent: None,
                before: None,
                label: None,
            },
            crate::crdt::NewBlock {
                block: json!({
                    "id": task_id,
                    "type": "recurring_task",
                    "title": "Vanishing task",
                    "schedule": { "every_minutes": 60 },
                    "scheduleMode": "fixed",
                    "rotationMode": "unassigned",
                    "assignees": [],
                    "createdAt": created_at,
                }),
                parent: Some("rec-del-1".to_string()),
                before: None,
                label: None,
            },
        ])
        .unwrap();
        server
            .documents
            .append_update(doc.id, alice_id, &crdt.encode_state_since(&sv))
            .await
            .unwrap();
    }

    server.documents.remove_block_before_next_command(task_id);
    let app = app_with_state(server.state.clone());
    let res = tower::ServiceExt::oneshot(
        app,
        axum::http::Request::builder()
            .method("POST")
            .uri("/api/push/complete-recurring")
            .header("cookie", format!("session={alice_token}"))
            .header("content-type", "application/json")
            .body(axum::body::Body::from(
                json!({
                    "document_id": doc.id.to_string(),
                    "task_id": task_id,
                })
                .to_string(),
            ))
            .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(res.status(), StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn push_unread_notifications_filter_unreadable_and_sanitize_cross_doc_redirects() {
    use crate::controller::router::app_with_state;
    use crate::ports::repository::{NewUserNotification, NotificationAction, NotificationKind};
    use axum::{body::to_bytes, http::StatusCode};

    let server = TestServer::start().await;
    let (alice_id, _alice_token) = server.session("alice", "member").await;
    let (bob_id, bob_token) = server.session("bob", "member").await;

    let shared_doc = server
        .document(json!({ "title": "Shared", "folder": PROJECTS_FOLDER }))
        .await;
    server
        .grant(
            &SubjectId::user(bob_id),
            "document",
            &shared_doc.id.to_string(),
            "editor",
        )
        .await;

    let secret_doc = server
        .document(json!({ "title": "Secret", "folder": PROJECTS_FOLDER }))
        .await;
    server
        .grant(
            &SubjectId::user(alice_id),
            "document",
            &secret_doc.id.to_string(),
            "owner",
        )
        .await;

    let trashed_doc = server
        .document(json!({ "title": "Trashed", "folder": PROJECTS_FOLDER }))
        .await;
    server
        .grant(
            &SubjectId::user(bob_id),
            "document",
            &trashed_doc.id.to_string(),
            "viewer",
        )
        .await;

    let secret_block_id = "0190a000-0000-7000-8000-000000003301";
    let shared_block_id = "0190a000-0000-7000-8000-000000003302";
    let created = server
        .state
        .dependencies
        .user_repository
        .insert_user_notifications(&[
            NewUserNotification {
                user_id: bob_id,
                kind: NotificationKind::Mention,
                title: "Unreadable doc".to_owned(),
                body: "Should be dropped".to_owned(),
                actor_id: Some(alice_id),
                document_id: Some(secret_doc.id),
                action: NotificationAction::Redirect {
                    document_id: secret_doc.id.to_string(),
                    block_id: Some(secret_block_id.to_owned()),
                    property: None,
                    label: None,
                },
                dedup_key: Some("push-filter-unreadable".to_owned()),
                created_at: None,
            },
            NewUserNotification {
                user_id: bob_id,
                kind: NotificationKind::Mention,
                title: "Trashed doc".to_owned(),
                body: "Should be dropped".to_owned(),
                actor_id: Some(alice_id),
                document_id: Some(trashed_doc.id),
                action: NotificationAction::Redirect {
                    document_id: trashed_doc.id.to_string(),
                    block_id: Some(secret_block_id.to_owned()),
                    property: None,
                    label: None,
                },
                dedup_key: Some("push-filter-trashed".to_owned()),
                created_at: None,
            },
            NewUserNotification {
                user_id: bob_id,
                kind: NotificationKind::Automation,
                title: "Cross-doc alert".to_owned(),
                body: "Redirect must be sanitized".to_owned(),
                actor_id: Some(alice_id),
                document_id: Some(shared_doc.id),
                action: NotificationAction::Redirect {
                    document_id: secret_doc.id.to_string(),
                    block_id: Some(secret_block_id.to_owned()),
                    property: Some("secret_prop".to_owned()),
                    label: Some("Secret Label".to_owned()),
                },
                dedup_key: Some("push-filter-cross-doc".to_owned()),
                created_at: None,
            },
            NewUserNotification {
                user_id: bob_id,
                kind: NotificationKind::Mention,
                title: "Readable mention".to_owned(),
                body: "Keep intact".to_owned(),
                actor_id: Some(alice_id),
                document_id: Some(shared_doc.id),
                action: NotificationAction::Redirect {
                    document_id: shared_doc.id.to_string(),
                    block_id: Some(shared_block_id.to_owned()),
                    property: None,
                    label: None,
                },
                dedup_key: Some("push-filter-readable".to_owned()),
                created_at: None,
            },
        ])
        .await
        .unwrap();
    let unreadable_notif = &created[0];
    let trashed_notif = &created[1];
    let cross_doc_notif = &created[2];
    let readable_notif = &created[3];

    server
        .documents
        .delete_document(trashed_doc.id, alice_id)
        .await
        .unwrap();
    let late_trashed = server
        .state
        .dependencies
        .user_repository
        .insert_user_notifications(&[NewUserNotification {
            user_id: bob_id,
            kind: NotificationKind::Mention,
            title: "Late trashed doc".to_owned(),
            body: "Rejected by live_documents".to_owned(),
            actor_id: Some(alice_id),
            document_id: Some(trashed_doc.id),
            action: NotificationAction::Redirect {
                document_id: trashed_doc.id.to_string(),
                block_id: Some(secret_block_id.to_owned()),
                property: None,
                label: None,
            },
            dedup_key: Some("push-filter-late-trashed".to_owned()),
            created_at: None,
        }])
        .await
        .unwrap();
    assert!(late_trashed.is_empty());

    let app = app_with_state(server.state.clone());
    let recurring_res = tower::ServiceExt::oneshot(
        app.clone(),
        axum::http::Request::builder()
            .method("GET")
            .uri("/api/push/recurring-tasks")
            .header("cookie", format!("session={bob_token}"))
            .body(axum::body::Body::empty())
            .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(recurring_res.status(), StatusCode::OK);
    let recurring_json: serde_json::Value = serde_json::from_slice(
        &to_bytes(recurring_res.into_body(), usize::MAX)
            .await
            .unwrap(),
    )
    .unwrap();

    let verify_res = tower::ServiceExt::oneshot(
        app,
        axum::http::Request::builder()
            .method("POST")
            .uri("/api/push/verify-due")
            .header("cookie", format!("session={bob_token}"))
            .header("content-type", "application/json")
            .body(axum::body::Body::from(
                json!({ "candidates": [] }).to_string(),
            ))
            .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(verify_res.status(), StatusCode::OK);
    let verify_json: serde_json::Value =
        serde_json::from_slice(&to_bytes(verify_res.into_body(), usize::MAX).await.unwrap())
            .unwrap();

    let expected_owner_url = format!("/#/p/{}", shared_doc.id);
    for payload in [&recurring_json, &verify_json] {
        let unread = payload["unread_notifications"].as_array().unwrap();
        let ids: Vec<&str> = unread
            .iter()
            .map(|item| item["id"].as_str().unwrap())
            .collect();
        assert!(!ids.contains(&unreadable_notif.id.as_str()));
        assert!(!ids.contains(&trashed_notif.id.as_str()));
        assert!(ids.contains(&cross_doc_notif.id.as_str()));
        assert!(ids.contains(&readable_notif.id.as_str()));

        let sanitized = unread
            .iter()
            .find(|item| item["id"].as_str() == Some(cross_doc_notif.id.as_str()))
            .unwrap();
        assert_eq!(sanitized["document_id"], json!(shared_doc.id.to_string()));
        assert_eq!(sanitized["block_id"], Value::Null);
        assert_eq!(sanitized["url"], json!(expected_owner_url));

        let intact = unread
            .iter()
            .find(|item| item["id"].as_str() == Some(readable_notif.id.as_str()))
            .unwrap();
        assert_eq!(intact["block_id"], json!(shared_block_id));
        assert_eq!(
            intact["url"],
            json!(format!("/#/p/{}/b/{}", shared_doc.id, shared_block_id))
        );
    }
}

#[tokio::test]
async fn undo_recurring_task_rejects_zero_count_and_mid_history_and_deduplicates_concurrent_bare_undo()
 {
    use crate::controller::router::app_with_state;
    use axum::{body::to_bytes, http::StatusCode};

    let server = TestServer::start().await;
    let (alice_id, alice_token) = server.session("alice", "member").await;
    let doc = server
        .document(json!({ "title": "Chores", "folder": PROJECTS_FOLDER }))
        .await;
    server
        .grant(
            &SubjectId::user(alice_id),
            "document",
            &doc.id.to_string(),
            "editor",
        )
        .await;

    let task_id = "0190a000-0000-7000-8000-000000004401";
    let comp_1 = "0190a000-0000-7000-8000-000000004411";
    let comp_2 = "0190a000-0000-7000-8000-000000004412";
    let comp_3 = "0190a000-0000-7000-8000-000000004413";
    let now = Utc::now();
    let created_at = (now - chrono::Duration::days(10)).to_rfc3339();
    {
        let mut crdt = server
            .documents
            .load_document(doc.id)
            .await
            .unwrap()
            .unwrap()
            .into_document();
        let sv = crdt.state_vector();
        crdt.add_blocks(&[
            crate::crdt::NewBlock {
                block: json!({ "id": "rec-undo-1", "type": "recurring" }),
                parent: None,
                before: None,
                label: None,
            },
            crate::crdt::NewBlock {
                block: json!({
                    "id": task_id,
                    "type": "recurring_task",
                    "title": "Water plants",
                    "schedule": { "every_minutes": 1440 },
                    "scheduleMode": "after_completion",
                    "rotationMode": "unassigned",
                    "assignees": [],
                    "createdAt": created_at,
                }),
                parent: Some("rec-undo-1".to_string()),
                before: None,
                label: None,
            },
            crate::crdt::NewBlock {
                block: json!({
                    "id": comp_1,
                    "type": "recurring_completion",
                    "count": 1,
                    "completedBy": alice_id.to_string(),
                    "completedAt": (now - chrono::Duration::minutes(30)).to_rfc3339(),
                }),
                parent: Some(task_id.to_string()),
                before: None,
                label: None,
            },
            crate::crdt::NewBlock {
                block: json!({
                    "id": comp_2,
                    "type": "recurring_completion",
                    "count": 2,
                    "completedBy": alice_id.to_string(),
                    "completedAt": (now - chrono::Duration::minutes(20)).to_rfc3339(),
                }),
                parent: Some(task_id.to_string()),
                before: None,
                label: None,
            },
            crate::crdt::NewBlock {
                block: json!({
                    "id": comp_3,
                    "type": "recurring_completion",
                    "count": 3,
                    "completedBy": alice_id.to_string(),
                    "completedAt": (now - chrono::Duration::minutes(10)).to_rfc3339(),
                }),
                parent: Some(task_id.to_string()),
                before: None,
                label: None,
            },
        ])
        .unwrap();
        server
            .documents
            .append_update(doc.id, alice_id, &crdt.encode_state_since(&sv))
            .await
            .unwrap();
    }

    let app = app_with_state(server.state.clone());

    for noop_body in [
        json!({ "document_id": doc.id.to_string(), "task_id": task_id, "completed_count": 0 }),
        json!({ "document_id": doc.id.to_string(), "task_id": task_id, "completion_id": comp_1 }),
        json!({ "document_id": doc.id.to_string(), "task_id": task_id, "completed_count": 1 }),
    ] {
        let res = tower::ServiceExt::oneshot(
            app.clone(),
            axum::http::Request::builder()
                .method("POST")
                .uri("/api/push/undo-recurring")
                .header("cookie", format!("session={alice_token}"))
                .header("content-type", "application/json")
                .body(axum::body::Body::from(noop_body.to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        let body: serde_json::Value =
            serde_json::from_slice(&to_bytes(res.into_body(), usize::MAX).await.unwrap()).unwrap();
        assert_eq!(body["already_undone"], json!(true), "{noop_body}");
        assert_eq!(body["completed_count"], json!(3), "{noop_body}");
    }

    let bare_body = json!({
        "document_id": doc.id.to_string(),
        "task_id": task_id,
    })
    .to_string();
    let mut bare_handles = Vec::new();
    for _ in 0..5 {
        let app_clone = app.clone();
        let token = alice_token.clone();
        let body = bare_body.clone();
        bare_handles.push(tokio::spawn(async move {
            let res = tower::ServiceExt::oneshot(
                app_clone,
                axum::http::Request::builder()
                    .method("POST")
                    .uri("/api/push/undo-recurring")
                    .header("cookie", format!("session={token}"))
                    .header("content-type", "application/json")
                    .body(axum::body::Body::from(body))
                    .unwrap(),
            )
            .await
            .unwrap();
            res.status()
        }));
    }
    for handle in bare_handles {
        assert_eq!(handle.await.unwrap(), StatusCode::BAD_REQUEST);
    }

    let blank_id_res = tower::ServiceExt::oneshot(
        app.clone(),
        axum::http::Request::builder()
            .method("POST")
            .uri("/api/push/undo-recurring")
            .header("cookie", format!("session={alice_token}"))
            .header("content-type", "application/json")
            .body(axum::body::Body::from(
                json!({
                    "document_id": doc.id.to_string(),
                    "task_id": task_id,
                    "completion_id": "   ",
                })
                .to_string(),
            ))
            .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(blank_id_res.status(), StatusCode::BAD_REQUEST);

    let after_bare_ids: Vec<String> = server
        .documents
        .load_document(doc.id)
        .await
        .unwrap()
        .unwrap()
        .document()
        .snapshot()
        .unwrap()
        .inside
        .get(task_id)
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .filter_map(|block| block.get("id").and_then(Value::as_str).map(str::to_owned))
        .collect();
    assert_eq!(after_bare_ids.len(), 3);
    assert!(after_bare_ids.contains(&comp_1.to_string()));
    assert!(after_bare_ids.contains(&comp_2.to_string()));
    assert!(after_bare_ids.contains(&comp_3.to_string()));

    let pinned_id_body = json!({
        "document_id": doc.id.to_string(),
        "task_id": task_id,
        "completion_id": comp_3,
    })
    .to_string();
    server
        .documents
        .set_apply_command_barrier(Some(Arc::new(tokio::sync::Barrier::new(5))));
    let mut id_handles = Vec::new();
    for _ in 0..5 {
        let app_clone = app.clone();
        let token = alice_token.clone();
        let body = pinned_id_body.clone();
        id_handles.push(tokio::spawn(async move {
            let res = tower::ServiceExt::oneshot(
                app_clone,
                axum::http::Request::builder()
                    .method("POST")
                    .uri("/api/push/undo-recurring")
                    .header("cookie", format!("session={token}"))
                    .header("content-type", "application/json")
                    .body(axum::body::Body::from(body))
                    .unwrap(),
            )
            .await
            .unwrap();
            assert_eq!(res.status(), StatusCode::OK);
            let parsed: serde_json::Value =
                serde_json::from_slice(&to_bytes(res.into_body(), usize::MAX).await.unwrap())
                    .unwrap();
            parsed["already_undone"].as_bool().unwrap()
        }));
    }
    let mut id_winners = 0usize;
    let mut id_noops = 0usize;
    for handle in id_handles {
        if handle.await.unwrap() {
            id_noops += 1;
        } else {
            id_winners += 1;
        }
    }
    server.documents.set_apply_command_barrier(None);
    assert_eq!(id_winners, 1);
    assert_eq!(id_noops, 4);

    let after_id_undo_ids: Vec<String> = server
        .documents
        .load_document(doc.id)
        .await
        .unwrap()
        .unwrap()
        .document()
        .snapshot()
        .unwrap()
        .inside
        .get(task_id)
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .filter_map(|block| block.get("id").and_then(Value::as_str).map(str::to_owned))
        .collect();
    assert_eq!(after_id_undo_ids.len(), 2);
    assert!(after_id_undo_ids.contains(&comp_1.to_string()));
    assert!(after_id_undo_ids.contains(&comp_2.to_string()));
    assert!(!after_id_undo_ids.contains(&comp_3.to_string()));

    let pinned_count_body = json!({
        "document_id": doc.id.to_string(),
        "task_id": task_id,
        "completed_count": 2,
    })
    .to_string();
    server
        .documents
        .set_apply_command_barrier(Some(Arc::new(tokio::sync::Barrier::new(5))));
    let mut count_handles = Vec::new();
    for _ in 0..5 {
        let app_clone = app.clone();
        let token = alice_token.clone();
        let body = pinned_count_body.clone();
        count_handles.push(tokio::spawn(async move {
            let res = tower::ServiceExt::oneshot(
                app_clone,
                axum::http::Request::builder()
                    .method("POST")
                    .uri("/api/push/undo-recurring")
                    .header("cookie", format!("session={token}"))
                    .header("content-type", "application/json")
                    .body(axum::body::Body::from(body))
                    .unwrap(),
            )
            .await
            .unwrap();
            assert_eq!(res.status(), StatusCode::OK);
            let parsed: serde_json::Value =
                serde_json::from_slice(&to_bytes(res.into_body(), usize::MAX).await.unwrap())
                    .unwrap();
            parsed["already_undone"].as_bool().unwrap()
        }));
    }
    let mut count_winners = 0usize;
    let mut count_noops = 0usize;
    for handle in count_handles {
        if handle.await.unwrap() {
            count_noops += 1;
        } else {
            count_winners += 1;
        }
    }
    server.documents.set_apply_command_barrier(None);
    assert_eq!(count_winners, 1);
    assert_eq!(count_noops, 4);

    let remaining_ids: Vec<String> = server
        .documents
        .load_document(doc.id)
        .await
        .unwrap()
        .unwrap()
        .document()
        .snapshot()
        .unwrap()
        .inside
        .get(task_id)
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .filter_map(|block| block.get("id").and_then(Value::as_str).map(str::to_owned))
        .collect();
    assert_eq!(remaining_ids.len(), 1);
    assert!(remaining_ids.contains(&comp_1.to_string()));
    assert!(!remaining_ids.contains(&comp_2.to_string()));
    assert!(!remaining_ids.contains(&comp_3.to_string()));
}

#[tokio::test]
async fn recurring_tasks_and_verify_due_acknowledge_past_100_notifications() {
    use crate::controller::router::app_with_state;
    use crate::ports::repository::{NewUserNotification, NotificationAction, NotificationKind};
    use axum::{body::to_bytes, http::StatusCode};

    let server = TestServer::start().await;
    let (alice_id, alice_token) = server.session("alice", "member").await;
    let doc = server
        .document(json!({ "title": "Chores", "folder": PROJECTS_FOLDER }))
        .await;
    server
        .grant(
            &SubjectId::user(alice_id),
            "document",
            &doc.id.to_string(),
            "editor",
        )
        .await;

    let task_id = "0190a000-0000-7000-8000-000000005501";
    let created_at = (Utc::now() - chrono::Duration::hours(3)).to_rfc3339();
    {
        let mut crdt = server
            .documents
            .load_document(doc.id)
            .await
            .unwrap()
            .unwrap()
            .into_document();
        let sv = crdt.state_vector();
        crdt.add_blocks(&[
            crate::crdt::NewBlock {
                block: json!({ "id": "rec-cap-1", "type": "recurring" }),
                parent: None,
                before: None,
                label: None,
            },
            crate::crdt::NewBlock {
                block: json!({
                    "id": task_id,
                    "type": "recurring_task",
                    "title": "Deep clean",
                    "schedule": { "every_minutes": 60 },
                    "scheduleMode": "fixed",
                    "rotationMode": "unassigned",
                    "assignees": [],
                    "createdAt": created_at,
                }),
                parent: Some("rec-cap-1".to_string()),
                before: None,
                label: None,
            },
        ])
        .unwrap();
        server
            .documents
            .append_update(doc.id, alice_id, &crdt.encode_state_since(&sv))
            .await
            .unwrap();
    }

    let app = app_with_state(server.state.clone());
    let first_res = tower::ServiceExt::oneshot(
        app.clone(),
        axum::http::Request::builder()
            .method("GET")
            .uri("/api/push/recurring-tasks")
            .header("cookie", format!("session={alice_token}"))
            .body(axum::body::Body::empty())
            .unwrap(),
    )
    .await
    .unwrap();
    let first_json: serde_json::Value =
        serde_json::from_slice(&to_bytes(first_res.into_body(), usize::MAX).await.unwrap())
            .unwrap();
    let task = &first_json["tasks"][0];
    assert_eq!(task["due"], json!(true));
    let dedup_key = task["dedup_key"].as_str().unwrap().to_owned();

    let base = Utc::now() - chrono::Duration::hours(2);
    server
        .state
        .dependencies
        .user_repository
        .insert_user_notifications(&[NewUserNotification {
            user_id: alice_id,
            kind: NotificationKind::RecurringTaskDue,
            title: "Task Reminder".to_owned(),
            body: "Deep clean task is due".to_owned(),
            actor_id: None,
            document_id: Some(doc.id),
            action: NotificationAction::Redirect {
                document_id: doc.id.to_string(),
                block_id: Some(task_id.to_owned()),
                property: None,
                label: None,
            },
            dedup_key: Some(dedup_key.clone()),
            created_at: Some(base),
        }])
        .await
        .unwrap();
    server
        .state
        .dependencies
        .user_repository
        .mark_user_notification_read_by_dedup_key(alice_id, &dedup_key)
        .await
        .unwrap();

    let mut filler = Vec::with_capacity(115);
    for idx in 0..115 {
        filler.push(NewUserNotification {
            user_id: alice_id,
            kind: NotificationKind::Mention,
            title: format!("Noise {idx}"),
            body: "Filler".to_owned(),
            actor_id: Some(alice_id),
            document_id: Some(doc.id),
            action: NotificationAction::Redirect {
                document_id: doc.id.to_string(),
                block_id: None,
                property: None,
                label: None,
            },
            dedup_key: Some(format!("noise:{idx}")),
            created_at: Some(base + chrono::Duration::seconds(idx + 1)),
        });
    }
    server
        .state
        .dependencies
        .user_repository
        .insert_user_notifications(&filler)
        .await
        .unwrap();

    let recurring_res = tower::ServiceExt::oneshot(
        app.clone(),
        axum::http::Request::builder()
            .method("GET")
            .uri("/api/push/recurring-tasks")
            .header("cookie", format!("session={alice_token}"))
            .body(axum::body::Body::empty())
            .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(recurring_res.status(), StatusCode::OK);
    let recurring_json: serde_json::Value = serde_json::from_slice(
        &to_bytes(recurring_res.into_body(), usize::MAX)
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(
        recurring_json["tasks"][0]["due"],
        json!(false),
        "acknowledged recurring notification older than 100 rows must remain acknowledged"
    );

    let verify_res = tower::ServiceExt::oneshot(
        app,
        axum::http::Request::builder()
            .method("POST")
            .uri("/api/push/verify-due")
            .header("cookie", format!("session={alice_token}"))
            .header("content-type", "application/json")
            .body(axum::body::Body::from(
                json!({
                    "candidates": [{
                        "document_id": doc.id.to_string(),
                        "task_id": task_id,
                    }]
                })
                .to_string(),
            ))
            .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(verify_res.status(), StatusCode::OK);
    let verify_json: serde_json::Value =
        serde_json::from_slice(&to_bytes(verify_res.into_body(), usize::MAX).await.unwrap())
            .unwrap();
    assert_eq!(
        verify_json["results"][0]["due"],
        json!(false),
        "verify-due must also recognize acknowledged notifications beyond the 100-row cap"
    );
}

#[tokio::test]
async fn deleting_recurring_task_block_dismisses_unread_due_notification_and_skips_trashed_spec_dispatch()
 {
    use crate::controller::automations::run_due_automations;
    use crate::controller::notifications::{
        dispatch_trigger_notification, drain_pending_notifications,
    };
    use crate::controller::ws_session::persist_update;

    let server = TestServer::start().await;
    let (alice_id, _alice_token) = server.session("alice", "member").await;
    let doc = server
        .document(json!({ "title": "Chores", "folder": PROJECTS_FOLDER }))
        .await;
    server
        .grant(
            &SubjectId::user(alice_id),
            "document",
            &doc.id.to_string(),
            "editor",
        )
        .await;

    let task_id = "0190a000-0000-7000-8000-000000006601";
    let base_time = Utc::now();
    {
        let mut crdt = server
            .documents
            .load_document(doc.id)
            .await
            .unwrap()
            .unwrap()
            .into_document();
        let sv = crdt.state_vector();
        crdt.add_blocks(&[
            crate::crdt::NewBlock {
                block: json!({ "id": "rec-rm-1", "type": "recurring" }),
                parent: None,
                before: None,
                label: None,
            },
            crate::crdt::NewBlock {
                block: json!({
                    "id": task_id,
                    "type": "recurring_task",
                    "title": "Delete me",
                    "schedule": { "every_minutes": 10 },
                    "scheduleMode": "fixed",
                    "rotationMode": "unassigned",
                    "assignees": [],
                    "createdAt": base_time.to_rfc3339(),
                }),
                parent: Some("rec-rm-1".to_string()),
                before: None,
                label: None,
            },
        ])
        .unwrap();
        server
            .documents
            .append_update(doc.id, alice_id, &crdt.encode_state_since(&sv))
            .await
            .unwrap();
    }

    run_due_automations(&server.state, base_time + chrono::Duration::minutes(12)).await;
    let before_delete = server
        .state
        .dependencies
        .user_repository
        .list_user_notifications(alice_id, None, 10)
        .await
        .unwrap();
    assert_eq!(before_delete.len(), 1);
    assert!(before_delete[0].read_at.is_none());

    let delete_delta = {
        let mut crdt = server
            .documents
            .load_document(doc.id)
            .await
            .unwrap()
            .unwrap()
            .into_document();
        let sv = crdt.state_vector();
        crdt.remove_block_trees(&[task_id.to_string()]).unwrap();
        crdt.encode_state_since(&sv)
    };
    persist_update(&server.state, doc.id, alice_id, &delete_delta)
        .await
        .unwrap();
    drain_pending_notifications(&server.state).await;

    let after_delete = server
        .state
        .dependencies
        .user_repository
        .list_user_notifications(alice_id, None, 10)
        .await
        .unwrap();
    assert_eq!(after_delete.len(), 1);
    assert!(
        after_delete[0].read_at.is_some(),
        "deleting a recurring task block must dismiss its unread due notification"
    );

    let trashed = server
        .document(json!({ "title": "Trashed", "folder": PROJECTS_FOLDER }))
        .await;
    server
        .grant(
            &SubjectId::user(alice_id),
            "document",
            &trashed.id.to_string(),
            "editor",
        )
        .await;
    server
        .documents
        .delete_document(trashed.id, alice_id)
        .await
        .unwrap();
    let claimed = ClaimedTrigger {
        document_id: trashed.id,
        owner_kind: TriggerOwnerKind::Block,
        owner_id: "blk-trashed".to_string(),
        trigger_kind: "custom.alert".to_string(),
        slot_key: String::new(),
        parent_block_id: None,
        fire_at: Utc::now(),
        occurrence_key: Some("once".to_string()),
        dependencies: Vec::new(),
        notification: Some(TriggerNotificationSpec {
            title: "Trashed Alert".to_string(),
            body: "Should not send".to_string(),
            recipient_user_ids: Vec::new(),
            urgency: None,
            tag: None,
            sound: None,
        }),
        automations: Vec::new(),
    };
    dispatch_trigger_notification(&server.state, &claimed).await;
    let after_trashed = server
        .state
        .dependencies
        .user_repository
        .list_user_notifications(alice_id, None, 10)
        .await
        .unwrap();
    assert_eq!(after_trashed.len(), 1);
}

#[tokio::test]
async fn dispatch_spec_trigger_notification_filters_unreadable_cross_doc_dependency_recipients() {
    use crate::controller::notifications::dispatch_trigger_notification;
    use crate::ports::repository::ClaimedTriggerDependency;

    let server = TestServer::start().await;
    let (alice_id, _) = server.session("alice", "member").await;
    let (bob_id, _) = server.session("bob", "member").await;

    let shared_doc = server
        .document(json!({ "title": "Shared", "folder": PROJECTS_FOLDER }))
        .await;
    let secret_doc = server
        .document(json!({ "title": "Secret", "folder": PROJECTS_FOLDER }))
        .await;
    server
        .grant(
            &SubjectId::user(alice_id),
            "document",
            &shared_doc.id.to_string(),
            "editor",
        )
        .await;
    server
        .grant(
            &SubjectId::user(bob_id),
            "document",
            &shared_doc.id.to_string(),
            "editor",
        )
        .await;
    server
        .grant(
            &SubjectId::user(alice_id),
            "document",
            &secret_doc.id.to_string(),
            "viewer",
        )
        .await;

    let claimed = ClaimedTrigger {
        document_id: shared_doc.id,
        owner_kind: TriggerOwnerKind::Block,
        owner_id: "poll-cross-doc".to_string(),
        trigger_kind: "poll.deadline".to_string(),
        slot_key: String::new(),
        parent_block_id: None,
        fire_at: Utc::now(),
        occurrence_key: Some("once-explicit".to_string()),
        dependencies: vec![ClaimedTriggerDependency {
            source_document_id: secret_doc.id,
            source_property: "cutoff".to_string(),
        }],
        notification: Some(TriggerNotificationSpec {
            title: "Deadline".to_string(),
            body: "Secret deadline reached".to_string(),
            recipient_user_ids: vec![alice_id.to_string(), bob_id.to_string()],
            urgency: None,
            tag: None,
            sound: None,
        }),
        automations: Vec::new(),
    };
    dispatch_trigger_notification(&server.state, &claimed).await;

    let alice_notifs = server
        .state
        .dependencies
        .user_repository
        .list_user_notifications(alice_id, None, 10)
        .await
        .unwrap();
    let bob_notifs = server
        .state
        .dependencies
        .user_repository
        .list_user_notifications(bob_id, None, 10)
        .await
        .unwrap();
    assert_eq!(alice_notifs.len(), 1);
    assert!(
        bob_notifs.is_empty(),
        "recipient without read access to cross-doc trigger dependency must be filtered out"
    );
}

#[tokio::test]
async fn dispatch_document_notifications_skips_soft_deleted_document() {
    use crate::controller::notifications::dispatch_document_notifications;
    use crate::crdt::DetectedDocumentNotification;

    let server = TestServer::start().await;
    let (alice_id, _) = server.session("alice", "member").await;
    let (bob_id, _) = server.session("bob", "member").await;
    let doc = server
        .document(json!({ "title": "Will Trash", "folder": PROJECTS_FOLDER }))
        .await;
    server
        .grant(
            &SubjectId::user(bob_id),
            "document",
            &doc.id.to_string(),
            "editor",
        )
        .await;
    server
        .documents
        .delete_document(doc.id, alice_id)
        .await
        .unwrap();

    dispatch_document_notifications(
        &server.state,
        doc.id,
        alice_id,
        &[DetectedDocumentNotification::Mention {
            recipient_id: bob_id.to_string(),
            block_id: Some("b1".to_owned()),
            property: None,
            excerpt: "hello".to_owned(),
            dedup_key: "mention:trashed:1".to_owned(),
        }],
    )
    .await;

    assert!(
        server
            .state
            .dependencies
            .user_repository
            .list_user_notifications(bob_id, None, 10)
            .await
            .unwrap()
            .is_empty()
    );
}

#[tokio::test]
async fn delete_document_service_broadcasts_notification_refresh_to_affected_users() {
    use crate::controller::access::AccessPrincipal;
    use crate::controller::events::{NotificationEvent, subscribe_notifications};
    use crate::ports::repository::{NewUserNotification, NotificationAction, NotificationKind};
    use crate::services::documents::delete_document_service;

    let server = TestServer::start().await;
    let (alice_id, _) = server.session("alice", "member").await;
    let (bob_id, _) = server.session("bob", "member").await;
    let doc = server
        .document(json!({ "title": "Notify Then Trash", "folder": PROJECTS_FOLDER }))
        .await;
    server
        .grant(
            &SubjectId::user(alice_id),
            "document",
            &doc.id.to_string(),
            "owner",
        )
        .await;
    server
        .grant(
            &SubjectId::user(bob_id),
            "document",
            &doc.id.to_string(),
            "viewer",
        )
        .await;
    server
        .state
        .dependencies
        .user_repository
        .insert_user_notifications(&[NewUserNotification {
            user_id: bob_id,
            kind: NotificationKind::Mention,
            title: "Mentioned".to_owned(),
            body: "Hi bob".to_owned(),
            actor_id: Some(alice_id),
            document_id: Some(doc.id),
            action: NotificationAction::Redirect {
                document_id: doc.id.to_string(),
                block_id: None,
                property: None,
                label: None,
            },
            dedup_key: Some("delete-refresh:bob".to_owned()),
            created_at: None,
        }])
        .await
        .unwrap();

    let mut bob_rx = subscribe_notifications(&server.state, bob_id);
    let alice_principal =
        AccessPrincipal::authenticated(SubjectId::user(alice_id), vec!["member".to_owned()]);
    assert!(
        delete_document_service(&server.state, &alice_principal, doc.id)
            .await
            .unwrap()
    );
    assert!(matches!(bob_rx.try_recv(), Ok(NotificationEvent::Refresh)));
    assert!(
        server
            .state
            .dependencies
            .user_repository
            .list_user_notifications(bob_id, None, 10)
            .await
            .unwrap()
            .is_empty()
    );
}

#[tokio::test]
async fn recurring_tasks_targeting_groups_route_push_and_notifications_to_group_members() {
    use crate::controller::notifications::dispatch_trigger_notification;

    let server = TestServer::start().await;
    let (admin_id, admin_token) = server.session("alice_admin", "admin").await;
    let (member_id, member_token) = server.session("bob_member", "member").await;

    let doc = server
        .document(json!({ "title": "Ops Chores", "folder": PROJECTS_FOLDER }))
        .await;
    for uid in [admin_id, member_id] {
        server
            .grant(
                &SubjectId::user(uid),
                "document",
                &doc.id.to_string(),
                "editor",
            )
            .await;
    }

    let task_admin_shared = "task-admin-shared";
    let task_exclude_admin = "task-exclude-admin";
    let task_member_rotate = "task-member-rotate";
    let due_created = (Utc::now() - chrono::Duration::hours(2)).to_rfc3339();
    {
        let mut crdt = server
            .documents
            .load_document(doc.id)
            .await
            .unwrap()
            .unwrap()
            .into_document();
        let sv = crdt.state_vector();
        crdt.add_blocks(&[
            crate::crdt::NewBlock {
                block: json!({ "id": "rec-groups", "type": "recurring" }),
                parent: None,
                before: None,
                label: None,
            },
            crate::crdt::NewBlock {
                block: json!({
                    "id": task_admin_shared,
                    "type": "recurring_task",
                    "title": "Audit admins",
                    "schedule": { "every_minutes": 60 },
                    "scheduleMode": "fixed",
                    "rotationMode": "unassigned",
                    "assignees": [],
                    "assigneeGroups": ["admin"],
                    "createdAt": due_created,
                }),
                parent: Some("rec-groups".to_owned()),
                before: None,
                label: None,
            },
            crate::crdt::NewBlock {
                block: json!({
                    "id": task_exclude_admin,
                    "type": "recurring_task",
                    "title": "Non-admin task",
                    "schedule": { "every_minutes": 60 },
                    "scheduleMode": "fixed",
                    "rotationMode": "rotate",
                    "poolMode": "exclude",
                    "assignees": [],
                    "assigneeGroups": ["admin"],
                    "createdAt": due_created,
                }),
                parent: Some("rec-groups".to_owned()),
                before: None,
                label: None,
            },
            crate::crdt::NewBlock {
                block: json!({
                    "id": task_member_rotate,
                    "type": "recurring_task",
                    "title": "All members task",
                    "schedule": { "every_minutes": 60 },
                    "scheduleMode": "fixed",
                    "rotationMode": "rotate",
                    "poolMode": "include",
                    "assignees": [],
                    "assigneeGroups": ["member"],
                    "createdAt": due_created,
                }),
                parent: Some("rec-groups".to_owned()),
                before: None,
                label: None,
            },
        ])
        .unwrap();
        server
            .documents
            .append_update(doc.id, admin_id, &crdt.encode_state_since(&sv))
            .await
            .unwrap();
    }

    let app = app_with_state(server.state.clone());

    let admin_res = tower::ServiceExt::oneshot(
        app.clone(),
        axum::http::Request::builder()
            .method("GET")
            .uri("/api/push/recurring-tasks")
            .header("cookie", format!("session={admin_token}"))
            .body(axum::body::Body::empty())
            .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(admin_res.status(), StatusCode::OK);
    let admin_json: serde_json::Value =
        serde_json::from_slice(&to_bytes(admin_res.into_body(), usize::MAX).await.unwrap())
            .unwrap();
    let admin_ids: Vec<&str> = admin_json["tasks"]
        .as_array()
        .unwrap()
        .iter()
        .map(|entry| entry["task_id"].as_str().unwrap())
        .collect();
    assert!(admin_ids.contains(&task_admin_shared));
    assert!(!admin_ids.contains(&task_exclude_admin));

    let member_res = tower::ServiceExt::oneshot(
        app.clone(),
        axum::http::Request::builder()
            .method("GET")
            .uri("/api/push/recurring-tasks")
            .header("cookie", format!("session={member_token}"))
            .body(axum::body::Body::empty())
            .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(member_res.status(), StatusCode::OK);
    let member_json: serde_json::Value =
        serde_json::from_slice(&to_bytes(member_res.into_body(), usize::MAX).await.unwrap())
            .unwrap();
    let member_ids: Vec<&str> = member_json["tasks"]
        .as_array()
        .unwrap()
        .iter()
        .map(|entry| entry["task_id"].as_str().unwrap())
        .collect();
    assert!(!member_ids.contains(&task_admin_shared));
    assert!(member_ids.contains(&task_exclude_admin));

    let first_member_assignee = if admin_id.to_string() < member_id.to_string() {
        (
            admin_ids.contains(&task_member_rotate),
            !member_ids.contains(&task_member_rotate),
        )
    } else {
        (
            !admin_ids.contains(&task_member_rotate),
            member_ids.contains(&task_member_rotate),
        )
    };
    assert_eq!(first_member_assignee, (true, true));

    let claimed = ClaimedTrigger {
        document_id: doc.id,
        owner_kind: TriggerOwnerKind::Block,
        owner_id: task_admin_shared.to_owned(),
        trigger_kind: planrs_automation::RECURRING_TASK_DUE_KIND.to_owned(),
        slot_key: String::new(),
        parent_block_id: Some("rec-groups".to_owned()),
        fire_at: Utc::now(),
        occurrence_key: None,
        dependencies: Vec::new(),
        notification: None,
        automations: Vec::new(),
    };
    dispatch_trigger_notification(&server.state, &claimed).await;

    let admin_notifs = server
        .state
        .dependencies
        .user_repository
        .list_user_notifications(admin_id, None, 10)
        .await
        .unwrap();
    let member_notifs = server
        .state
        .dependencies
        .user_repository
        .list_user_notifications(member_id, None, 10)
        .await
        .unwrap();
    assert_eq!(admin_notifs.len(), 1);
    assert_eq!(admin_notifs[0].body, "Audit admins task is due");
    assert!(member_notifs.is_empty());

    let verify_member = tower::ServiceExt::oneshot(
        app,
        axum::http::Request::builder()
            .method("POST")
            .uri("/api/push/verify-due")
            .header("cookie", format!("session={member_token}"))
            .header("content-type", "application/json")
            .body(axum::body::Body::from(
                serde_json::to_vec(&json!({
                    "candidates": [
                        { "document_id": doc.id.to_string(), "task_id": task_admin_shared },
                        { "document_id": doc.id.to_string(), "task_id": task_exclude_admin }
                    ]
                }))
                .unwrap(),
            ))
            .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(verify_member.status(), StatusCode::OK);
    let verify_json: serde_json::Value = serde_json::from_slice(
        &to_bytes(verify_member.into_body(), usize::MAX)
            .await
            .unwrap(),
    )
    .unwrap();
    let results = verify_json["results"].as_array().unwrap();
    assert_eq!(results[0]["due"], json!(false));
    assert_eq!(results[1]["due"], json!(true));
}

#[tokio::test]
async fn ws_session_pushes_initial_and_live_notifications_and_recurring_tasks() {
    use crate::services::documents::{delete_document_service, restore_document_service};

    let server = TestServer::start().await;
    let (alice_id, alice_token) = server.session("alice", "member").await;
    let (bob_id, bob_token) = server.session("bob", "member").await;

    let doc = server
        .document(json!({ "content_type": "page", "title": "Chores", "folder": PROJECTS_FOLDER }))
        .await;
    for uid in [alice_id, bob_id] {
        server
            .grant(
                &SubjectId::user(uid),
                "document",
                &doc.id.to_string(),
                "editor",
            )
            .await;
    }

    let due_created = (Utc::now() - chrono::Duration::hours(2)).to_rfc3339();
    let task_one_id = "task-ws-1";
    let task_two_id = "task-ws-2";
    {
        let mut crdt = server
            .documents
            .load_document(doc.id)
            .await
            .unwrap()
            .unwrap()
            .into_document();
        let sv = crdt.state_vector();
        crdt.add_blocks(&[
            crate::crdt::NewBlock {
                block: json!({ "id": "rec-ws", "type": "recurring" }),
                parent: None,
                before: None,
                label: None,
            },
            crate::crdt::NewBlock {
                block: json!({
                    "id": task_one_id,
                    "type": "recurring_task",
                    "title": "Water plants",
                    "schedule": { "every_minutes": 60 },
                    "scheduleMode": "fixed",
                    "rotationMode": "unassigned",
                    "assignees": [],
                    "createdAt": due_created,
                }),
                parent: Some("rec-ws".to_owned()),
                before: None,
                label: None,
            },
        ])
        .unwrap();
        server
            .documents
            .append_update(doc.id, alice_id, &crdt.encode_state_since(&sv))
            .await
            .unwrap();
    }

    crate::controller::notifications::dispatch_document_notifications(
        &server.state,
        doc.id,
        bob_id,
        &[crate::crdt::DetectedDocumentNotification::Mention {
            recipient_id: alice_id.to_string(),
            block_id: None,
            property: None,
            excerpt: "Check chores".to_owned(),
            dedup_key: "mention:ws-initial-1".to_owned(),
        }],
    )
    .await;

    let mut anon_ws = server.connect_anonymous().await;
    let anon_frame = next_frame(&mut anon_ws).await;
    assert_eq!(anon_frame.len(), 1);
    assert!(matches!(
        anon_frame[0],
        WsServerMessage::AccessChanged { .. }
    ));

    let mut alice_ws = server.connect(&alice_token).await;
    let (_, initial_notifs, initial_recurring) = consume_initial_session(&mut alice_ws).await;
    assert_eq!(initial_notifs["items"].as_array().unwrap().len(), 1);
    assert_eq!(
        initial_notifs["items"][0]["dedup_key"],
        json!("mention:ws-initial-1")
    );
    let initial_tasks = initial_recurring["tasks"].as_array().unwrap();
    assert_eq!(initial_tasks.len(), 1);
    assert_eq!(initial_tasks[0]["task_id"], json!(task_one_id));
    assert_eq!(initial_tasks[0]["due"], json!(true));

    let mut bob_ws = server.connect(&bob_token).await;
    let (_, _, bob_initial_recurring) = consume_initial_session(&mut bob_ws).await;
    assert_eq!(bob_initial_recurring["tasks"].as_array().unwrap().len(), 1);

    subscribe_outcome(&mut alice_ws, doc.id, json!({ "kind": "stream" })).await;
    {
        let mut crdt = server
            .documents
            .load_document(doc.id)
            .await
            .unwrap()
            .unwrap()
            .into_document();
        let sv = crdt.state_vector();
        crdt.add_blocks(&[crate::crdt::NewBlock {
            block: json!({
                "id": task_two_id,
                "type": "recurring_task",
                "title": "Take out trash",
                "schedule": { "every_minutes": 120 },
                "scheduleMode": "fixed",
                "rotationMode": "unassigned",
                "assignees": [],
                "createdAt": due_created,
            }),
            parent: Some("rec-ws".to_owned()),
            before: None,
            label: None,
        }])
        .unwrap();
        send_update(&mut alice_ws, doc.id, &crdt.encode_state_since(&sv)).await;
    }
    let pushed_tasks = next_text_of_type(&mut alice_ws, "recurring_tasks_changed").await;
    let pushed_ids: Vec<&str> = pushed_tasks["tasks"]
        .as_array()
        .unwrap()
        .iter()
        .map(|entry| entry["task_id"].as_str().unwrap())
        .collect();
    assert_eq!(pushed_ids.len(), 2);
    assert!(pushed_ids.contains(&task_one_id));
    assert!(pushed_ids.contains(&task_two_id));

    let bob_pushed = next_text_of_type(&mut bob_ws, "recurring_tasks_changed").await;
    assert_eq!(bob_pushed["tasks"].as_array().unwrap().len(), 2);

    server
        .access
        .delete_relation(&SubjectId::user(bob_id), "document", &doc.id.to_string())
        .await
        .unwrap();
    publish_subject_relations(&server.state, &SubjectId::user(bob_id))
        .await
        .unwrap();
    let _ = next_text_of_type(&mut bob_ws, "access_changed").await;
    let bob_revoked = next_text_of_type(&mut bob_ws, "recurring_tasks_changed").await;
    assert_eq!(bob_revoked["tasks"].as_array().unwrap().len(), 0);

    delete_document_service(&server.state, &member_principal(alice_id), doc.id)
        .await
        .unwrap();
    let mut saw_empty_notifs = false;
    let mut saw_empty_tasks = false;
    while !saw_empty_notifs || !saw_empty_tasks {
        let msg = next_text_message(&mut alice_ws).await;
        if msg["type"] == json!("notifications_snapshot") {
            assert_eq!(msg["items"].as_array().unwrap().len(), 0);
            saw_empty_notifs = true;
        } else if msg["type"] == json!("recurring_tasks_changed") {
            assert_eq!(msg["tasks"].as_array().unwrap().len(), 0);
            saw_empty_tasks = true;
        }
    }

    restore_document_service(&server.state, &member_principal(alice_id), doc.id)
        .await
        .unwrap();
    let restored_tasks = next_text_of_type(&mut alice_ws, "recurring_tasks_changed").await;
    assert_eq!(restored_tasks["tasks"].as_array().unwrap().len(), 2);

    send_json(&mut alice_ws, json!({ "type": "refresh_notifications" })).await;
    let refreshed_notifs = next_text_of_type(&mut alice_ws, "notifications_snapshot").await;
    assert_eq!(refreshed_notifs["items"].as_array().unwrap().len(), 0);
    let refreshed_tasks = next_text_of_type(&mut alice_ws, "recurring_tasks_changed").await;
    assert_eq!(refreshed_tasks["tasks"].as_array().unwrap().len(), 2);
}

#[tokio::test]
async fn recurring_push_payload_includes_occurrence_key_and_completing_stale_occurrence_marks_read()
{
    use crate::controller::push::{build_push_payload, extract_recurring_occurrence_key};

    assert_eq!(
        extract_recurring_occurrence_key("recurring:doc-1:task-1:count:3@1797523600000"),
        Some("count:3@1797523600000")
    );
    assert_eq!(
        extract_recurring_occurrence_key("recurring:doc-1:Task due: Check :count:foo:count:2@999"),
        Some("count:2@999")
    );
    assert_eq!(
        extract_recurring_occurrence_key("mention:doc-1:blk-1:user-1"),
        None
    );
    assert_eq!(
        extract_recurring_occurrence_key("recurring:doc-1:task-1:count:abc@123"),
        None
    );

    let server = TestServer::start().await;
    let (alice_id, alice_token) = server.session("alice", "member").await;
    let (bob_id, bob_token) = server.session("bob", "member").await;
    let doc = server
        .document(json!({ "content_type": "page", "title": "Chores", "folder": PROJECTS_FOLDER }))
        .await;
    for uid in [alice_id, bob_id] {
        server
            .grant(
                &SubjectId::user(uid),
                "document",
                &doc.id.to_string(),
                "editor",
            )
            .await;
    }

    let due_created = (Utc::now() - chrono::Duration::hours(2)).to_rfc3339();
    let task_id = "task-quick-action-1";
    {
        let mut crdt = server
            .documents
            .load_document(doc.id)
            .await
            .unwrap()
            .unwrap()
            .into_document();
        let sv = crdt.state_vector();
        crdt.add_blocks(&[
            crate::crdt::NewBlock {
                block: json!({ "id": "rec-quick", "type": "recurring" }),
                parent: None,
                before: None,
                label: None,
            },
            crate::crdt::NewBlock {
                block: json!({
                    "id": task_id,
                    "type": "recurring_task",
                    "title": "Water plants",
                    "schedule": { "every_minutes": 60 },
                    "scheduleMode": "fixed",
                    "rotationMode": "unassigned",
                    "assignees": [],
                    "createdAt": due_created,
                }),
                parent: Some("rec-quick".to_owned()),
                before: None,
                label: None,
            },
        ])
        .unwrap();
        server
            .documents
            .append_update(doc.id, alice_id, &crdt.encode_state_since(&sv))
            .await
            .unwrap();
    }

    let claimed = ClaimedTrigger {
        document_id: doc.id,
        owner_kind: TriggerOwnerKind::Block,
        owner_id: task_id.to_owned(),
        trigger_kind: planrs_automation::RECURRING_TASK_DUE_KIND.to_owned(),
        slot_key: String::new(),
        parent_block_id: Some("rec-quick".to_owned()),
        fire_at: Utc::now() - chrono::Duration::minutes(5),
        occurrence_key: None,
        dependencies: Vec::new(),
        notification: None,
        automations: Vec::new(),
    };
    dispatch_trigger_notification(&server.state, &claimed).await;

    let initial_notifs = server
        .state
        .dependencies
        .user_repository
        .list_user_notifications(alice_id, None, 10)
        .await
        .unwrap();
    assert_eq!(initial_notifs.len(), 1);
    let push_json: serde_json::Value =
        serde_json::from_slice(&build_push_payload(&initial_notifs[0])).unwrap();
    assert_eq!(push_json["kind"], json!("recurring_task_due"));
    assert_eq!(push_json["document_id"], json!(doc.id.to_string()));
    assert_eq!(push_json["block_id"], json!(task_id));
    let push_occ = push_json["occurrence_key"].as_str().unwrap().to_owned();
    assert!(push_occ.starts_with("count:1@"));

    let app = app_with_state(server.state.clone());
    let list_res = tower::ServiceExt::oneshot(
        app.clone(),
        axum::http::Request::builder()
            .method("GET")
            .uri("/api/push/recurring-tasks")
            .header("cookie", format!("session={alice_token}"))
            .body(axum::body::Body::empty())
            .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(list_res.status(), StatusCode::OK);
    let list_json: serde_json::Value =
        serde_json::from_slice(&to_bytes(list_res.into_body(), usize::MAX).await.unwrap()).unwrap();
    let unread = list_json["unread_notifications"].as_array().unwrap();
    assert_eq!(unread.len(), 1);
    let occ_key = unread[0]["occurrence_key"].as_str().unwrap().to_owned();
    assert!(occ_key.starts_with("count:1@"));

    let complete_body = serde_json::to_vec(&json!({
        "document_id": doc.id.to_string(),
        "task_id": task_id,
        "occurrence_key": occ_key,
    }))
    .unwrap();

    let bob_res = tower::ServiceExt::oneshot(
        app.clone(),
        axum::http::Request::builder()
            .method("POST")
            .uri("/api/push/complete-recurring")
            .header("cookie", format!("session={bob_token}"))
            .header("content-type", "application/json")
            .body(axum::body::Body::from(complete_body.clone()))
            .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(bob_res.status(), StatusCode::OK);
    let bob_json: serde_json::Value =
        serde_json::from_slice(&to_bytes(bob_res.into_body(), usize::MAX).await.unwrap()).unwrap();
    assert_eq!(bob_json["already_completed"], json!(false));

    let alice_res = tower::ServiceExt::oneshot(
        app.clone(),
        axum::http::Request::builder()
            .method("POST")
            .uri("/api/push/complete-recurring")
            .header("cookie", format!("session={alice_token}"))
            .header("content-type", "application/json")
            .body(axum::body::Body::from(complete_body))
            .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(alice_res.status(), StatusCode::OK);
    let alice_json: serde_json::Value =
        serde_json::from_slice(&to_bytes(alice_res.into_body(), usize::MAX).await.unwrap())
            .unwrap();
    assert_eq!(alice_json["completed"], json!(true));
    assert_eq!(alice_json["already_completed"], json!(true));
    assert_eq!(alice_json["completed_count"], json!(1));

    let alice_notifs = server
        .state
        .dependencies
        .user_repository
        .list_user_notifications(alice_id, None, 10)
        .await
        .unwrap();
    assert_eq!(alice_notifs.len(), 1);
    assert!(alice_notifs[0].read_at.is_some());
}

#[tokio::test]
async fn recurring_task_display_omits_next_assignee_when_same_as_current_assignee() {
    let server = TestServer::start().await;
    let (alice_id, alice_token) = server.session("alice", "member").await;
    let (bob_id, _bob_token) = server.session("bob", "member").await;
    let doc = server
        .document(json!({ "content_type": "page", "title": "Chores", "folder": PROJECTS_FOLDER }))
        .await;
    for uid in [alice_id, bob_id] {
        server
            .grant(
                &SubjectId::user(uid),
                "document",
                &doc.id.to_string(),
                "editor",
            )
            .await;
    }

    let due_created = (Utc::now() - chrono::Duration::hours(2)).to_rfc3339();
    let task_id = "task-multi-turn-1";
    {
        let mut crdt = server
            .documents
            .load_document(doc.id)
            .await
            .unwrap()
            .unwrap()
            .into_document();
        let sv = crdt.state_vector();
        crdt.add_blocks(&[
            crate::crdt::NewBlock {
                block: json!({ "id": "rec-multi", "type": "recurring" }),
                parent: None,
                before: None,
                label: None,
            },
            crate::crdt::NewBlock {
                block: json!({
                    "id": task_id,
                    "type": "recurring_task",
                    "title": "Clean kitchen",
                    "schedule": { "every_minutes": 1440 },
                    "scheduleMode": "after_completion",
                    "rotationMode": "rotate",
                    "assignees": [alice_id.to_string(), bob_id.to_string()],
                    "rotateAfter": 2,
                    "createdAt": due_created,
                }),
                parent: Some("rec-multi".to_owned()),
                before: None,
                label: None,
            },
        ])
        .unwrap();
        server
            .documents
            .append_update(doc.id, alice_id, &crdt.encode_state_since(&sv))
            .await
            .unwrap();
    }

    let app = app_with_state(server.state.clone());

    let list_res = tower::ServiceExt::oneshot(
        app.clone(),
        axum::http::Request::builder()
            .method("GET")
            .uri("/api/push/recurring-tasks")
            .header("cookie", format!("session={alice_token}"))
            .body(axum::body::Body::empty())
            .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(list_res.status(), StatusCode::OK);
    let list_json: serde_json::Value =
        serde_json::from_slice(&to_bytes(list_res.into_body(), usize::MAX).await.unwrap()).unwrap();
    let tasks = list_json["tasks"].as_array().unwrap();
    assert_eq!(tasks.len(), 1);
    assert_eq!(tasks[0]["assignee_name"], json!("alice"));
    assert!(tasks[0].get("next_assignee_name").is_none());
    assert_eq!(tasks[0]["rotates_to_other"], json!(false));
    assert_eq!(tasks[0]["assignee_pool_count"], json!(2));

    let occ = tasks[0]["occurrence_key"].as_str().unwrap().to_owned();
    let complete_res = tower::ServiceExt::oneshot(
        app.clone(),
        axum::http::Request::builder()
            .method("POST")
            .uri("/api/push/complete-recurring")
            .header("cookie", format!("session={alice_token}"))
            .header("content-type", "application/json")
            .body(axum::body::Body::from(
                json!({
                    "document_id": doc.id.to_string(),
                    "task_id": task_id,
                    "occurrence_key": occ,
                })
                .to_string(),
            ))
            .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(complete_res.status(), StatusCode::OK);
    let complete_json: serde_json::Value = serde_json::from_slice(
        &to_bytes(complete_res.into_body(), usize::MAX)
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(complete_json["assigned_to_user"], json!(true));
    assert_eq!(complete_json["assignee_name"], json!("alice"));
    assert_eq!(complete_json["next_assignee_name"], json!("bob"));
    assert_eq!(complete_json["rotates_to_other"], json!(true));
    let completion_id = complete_json["completion_id"].as_str().unwrap().to_owned();

    let undo_res = tower::ServiceExt::oneshot(
        app,
        axum::http::Request::builder()
            .method("POST")
            .uri("/api/push/undo-recurring")
            .header("cookie", format!("session={alice_token}"))
            .header("content-type", "application/json")
            .body(axum::body::Body::from(
                json!({
                    "document_id": doc.id.to_string(),
                    "task_id": task_id,
                    "completion_id": completion_id,
                })
                .to_string(),
            ))
            .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(undo_res.status(), StatusCode::OK);
    let undo_json: serde_json::Value =
        serde_json::from_slice(&to_bytes(undo_res.into_body(), usize::MAX).await.unwrap()).unwrap();
    assert_eq!(undo_json["assigned_to_user"], json!(true));
    assert_eq!(undo_json["assignee_name"], json!("alice"));
    assert!(undo_json.get("next_assignee_name").is_none());
    assert_eq!(undo_json["rotates_to_other"], json!(false));
}
