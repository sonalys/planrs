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
        json!(format!(
            "recurring:{}:Task due: Backup DB:count:0@1797325200000",
            doc.id
        ))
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
