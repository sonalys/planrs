use std::collections::HashSet;

use chrono::{DateTime, Utc};
use serde_json::json;

use super::{
    ContractBackend, member,
    planrs::ports::repository::{
        DocumentId, NewUserNotification, NotificationAction, NotificationKind, UserId,
    },
    ts,
};

fn notification(
    user_id: UserId,
    actor_id: Option<UserId>,
    document_id: Option<DocumentId>,
    title: &str,
    dedup_key: Option<&str>,
    created_at: DateTime<Utc>,
) -> NewUserNotification {
    NewUserNotification {
        user_id,
        kind: NotificationKind::Mention,
        title: title.to_string(),
        body: format!("body:{title}"),
        actor_id,
        document_id,
        action: NotificationAction::Redirect {
            document_id: document_id.unwrap_or_default().to_string(),
            block_id: Some("block-1".to_string()),
            property: None,
            label: Some(title.to_string()),
        },
        dedup_key: dedup_key.map(str::to_string),
        created_at: Some(created_at),
    }
}

pub(crate) async fn dedup_and_keyset_pagination_contract(backend: &dyn ContractBackend) {
    let users = backend.users();
    let docs = backend.documents();
    users.ensure_group("member").await.unwrap();
    let alice = member("notif_alice");
    let bob = member("notif_bob");
    users.create_user(&alice).await.unwrap();
    users.create_user(&bob).await.unwrap();
    let doc = docs
        .create_document(&json!({ "content_type": "page", "title": "Spec" }))
        .await
        .unwrap();

    let empty = users.insert_user_notifications(&[]).await.unwrap();
    assert!(empty.is_empty());

    let t1 = ts(1_700_000_001, 100_000);
    let t2 = ts(1_700_000_002, 200_000);
    let t3 = ts(1_700_000_003, 300_000);
    let t4 = ts(1_700_000_004, 400_000);

    let batch = vec![
        notification(alice.id, Some(bob.id), Some(doc.id), "no-dedup-a", None, t1),
        notification(alice.id, Some(bob.id), Some(doc.id), "no-dedup-b", None, t2),
        notification(
            alice.id,
            Some(bob.id),
            Some(doc.id),
            "dedup-first",
            Some("mention:spec:1"),
            t3,
        ),
        notification(
            alice.id,
            Some(bob.id),
            Some(doc.id),
            "dedup-duplicate-same-batch",
            Some("mention:spec:1"),
            t3,
        ),
        notification(
            bob.id,
            Some(alice.id),
            Some(doc.id),
            "dedup-other-user",
            Some("mention:spec:1"),
            t3,
        ),
    ];
    let inserted = users.insert_user_notifications(&batch).await.unwrap();
    assert_eq!(inserted.len(), 4);
    let titles: Vec<&str> = inserted.iter().map(|n| n.title.as_str()).collect();
    assert_eq!(
        titles,
        vec![
            "no-dedup-a",
            "no-dedup-b",
            "dedup-first",
            "dedup-other-user"
        ]
    );

    let second = users
        .insert_user_notifications(&[
            notification(
                alice.id,
                Some(bob.id),
                Some(doc.id),
                "dedup-duplicate-later",
                Some("mention:spec:1"),
                t4,
            ),
            notification(
                alice.id,
                Some(bob.id),
                Some(doc.id),
                "same-ts-a",
                Some("mention:spec:2"),
                t4,
            ),
            notification(
                alice.id,
                Some(bob.id),
                Some(doc.id),
                "same-ts-b",
                Some("mention:spec:3"),
                t4,
            ),
        ])
        .await
        .unwrap();
    assert_eq!(second.len(), 2);

    assert!(
        users
            .list_user_notifications(alice.id, None, 0)
            .await
            .unwrap()
            .is_empty()
    );

    let mut collected = Vec::new();
    let mut cursor = None;
    loop {
        let page = users
            .list_user_notifications(alice.id, cursor, 2)
            .await
            .unwrap();
        if page.is_empty() {
            break;
        }
        assert!(page.len() <= 2);
        let last = page.last().unwrap();
        let last_ts = DateTime::parse_from_rfc3339(&last.created_at)
            .unwrap()
            .with_timezone(&Utc);
        let last_id = uuid::Uuid::parse_str(&last.id).unwrap();
        cursor = Some((last_ts, last_id));
        collected.extend(page);
    }

    assert_eq!(collected.len(), 5);
    let unique_ids: HashSet<&str> = collected.iter().map(|n| n.id.as_str()).collect();
    assert_eq!(unique_ids.len(), 5);

    for pair in collected.windows(2) {
        let left_ts = DateTime::parse_from_rfc3339(&pair[0].created_at)
            .unwrap()
            .with_timezone(&Utc);
        let right_ts = DateTime::parse_from_rfc3339(&pair[1].created_at)
            .unwrap()
            .with_timezone(&Utc);
        let left_id = uuid::Uuid::parse_str(&pair[0].id).unwrap();
        let right_id = uuid::Uuid::parse_str(&pair[1].id).unwrap();
        assert!((left_ts, left_id) > (right_ts, right_id));
    }

    let bob_items = users
        .list_user_notifications(bob.id, None, 10)
        .await
        .unwrap();
    assert_eq!(bob_items.len(), 1);
    assert_eq!(bob_items[0].title, "dedup-other-user");

    let target_id = uuid::Uuid::parse_str(&collected[0].id).unwrap();
    assert!(
        users
            .mark_user_notification_read(bob.id, target_id)
            .await
            .unwrap()
            .is_none()
    );
    let marked = users
        .mark_user_notification_read(alice.id, target_id)
        .await
        .unwrap()
        .expect("alice notification marked read");
    let first_read_at = marked.read_at.clone().expect("read_at populated");
    let marked_again = users
        .mark_user_notification_read(alice.id, target_id)
        .await
        .unwrap()
        .expect("idempotent mark read");
    assert_eq!(marked_again.read_at, Some(first_read_at));
}

pub(crate) async fn monotonic_read_cursor_contract(backend: &dyn ContractBackend) {
    let users = backend.users();
    users.ensure_group("member").await.unwrap();
    let alice = member("cursor_alice");
    let bob = member("cursor_bob");
    users.create_user(&alice).await.unwrap();
    users.create_user(&bob).await.unwrap();

    assert!(
        users
            .get_notification_read_cursor(alice.id)
            .await
            .unwrap()
            .is_none()
    );

    let t1 = ts(1_700_000_010, 0);
    let t2 = ts(1_700_000_020, 500_000);
    let t3 = ts(1_700_000_030, 250_000);
    let id_a = "01900000-0000-7000-8000-00000000000a";
    let id_b = "01900000-0000-7000-8000-00000000000b";
    let id_f = "01900000-0000-7000-8000-00000000000f";
    let id_1 = "01900000-0000-7000-8000-000000000001";

    let c1 = users
        .advance_notification_read_cursor(alice.id, t2, Some(id_b))
        .await
        .unwrap();
    assert_eq!(
        DateTime::parse_from_rfc3339(&c1.read_at)
            .unwrap()
            .with_timezone(&Utc),
        t2
    );
    assert_eq!(c1.notification_id.as_deref(), Some(id_b));

    let c2 = users
        .advance_notification_read_cursor(alice.id, t1, Some("zzzz"))
        .await
        .unwrap();
    assert_eq!(
        DateTime::parse_from_rfc3339(&c2.read_at)
            .unwrap()
            .with_timezone(&Utc),
        t2
    );
    assert_eq!(c2.notification_id.as_deref(), Some(id_b));

    let c3 = users
        .advance_notification_read_cursor(alice.id, t2, Some(id_a))
        .await
        .unwrap();
    assert_eq!(c3.notification_id.as_deref(), Some(id_b));

    let c4 = users
        .advance_notification_read_cursor(alice.id, t2, Some(id_f))
        .await
        .unwrap();
    assert_eq!(c4.notification_id.as_deref(), Some(id_f));

    let c5 = users
        .advance_notification_read_cursor(alice.id, t2, None)
        .await
        .unwrap();
    assert_eq!(
        DateTime::parse_from_rfc3339(&c5.read_at)
            .unwrap()
            .with_timezone(&Utc),
        t2
    );
    assert_eq!(c5.notification_id, None);

    let c6 = users
        .advance_notification_read_cursor(alice.id, t2, Some("zzzz"))
        .await
        .unwrap();
    assert_eq!(c6.notification_id, None);

    let c7 = users
        .advance_notification_read_cursor(alice.id, t3, Some(id_1))
        .await
        .unwrap();
    assert_eq!(
        DateTime::parse_from_rfc3339(&c7.read_at)
            .unwrap()
            .with_timezone(&Utc),
        t3
    );
    assert_eq!(c7.notification_id.as_deref(), Some(id_1));

    let fetched = users
        .get_notification_read_cursor(alice.id)
        .await
        .unwrap()
        .expect("cursor persisted");
    assert_eq!(fetched, c7);
    assert!(
        users
            .get_notification_read_cursor(bob.id)
            .await
            .unwrap()
            .is_none()
    );
}

pub(crate) async fn trashed_document_notifications_contract(backend: &dyn ContractBackend) {
    let users = backend.users();
    let docs = backend.documents();
    users.ensure_group("member").await.unwrap();
    let alice = member("trash_notif_alice");
    let bob = member("trash_notif_bob");
    users.create_user(&alice).await.unwrap();
    users.create_user(&bob).await.unwrap();

    let owned_doc = docs
        .create_document(&json!({ "content_type": "page", "title": "Owned" }))
        .await
        .unwrap();
    let target_doc = docs
        .create_document(&json!({ "content_type": "page", "title": "Target" }))
        .await
        .unwrap();
    let live_doc = docs
        .create_document(&json!({ "content_type": "page", "title": "Live" }))
        .await
        .unwrap();

    let created = users
        .insert_user_notifications(&[
            NewUserNotification {
                user_id: alice.id,
                kind: NotificationKind::Mention,
                title: "Owned mention".to_owned(),
                body: "Will cascade on soft delete".to_owned(),
                actor_id: Some(bob.id),
                document_id: Some(owned_doc.id),
                action: NotificationAction::Redirect {
                    document_id: owned_doc.id.to_string(),
                    block_id: Some("blk-1".to_owned()),
                    property: None,
                    label: None,
                },
                dedup_key: Some("trash-contract:owned".to_owned()),
                created_at: None,
            },
            NewUserNotification {
                user_id: bob.id,
                kind: NotificationKind::Automation,
                title: "Cross-doc redirect".to_owned(),
                body: "Target will be trashed".to_owned(),
                actor_id: Some(alice.id),
                document_id: Some(live_doc.id),
                action: NotificationAction::Redirect {
                    document_id: target_doc.id.to_string(),
                    block_id: Some("blk-target".to_owned()),
                    property: Some("secret_prop".to_owned()),
                    label: Some("Open Target".to_owned()),
                },
                dedup_key: Some("trash-contract:cross".to_owned()),
                created_at: None,
            },
        ])
        .await
        .unwrap();
    assert_eq!(created.len(), 2);

    let deleted_owned = docs
        .delete_document_subtree(owned_doc.id, bob.id)
        .await
        .unwrap();
    assert_eq!(deleted_owned.document_ids, vec![owned_doc.id]);
    assert_eq!(deleted_owned.notified_user_ids, vec![alice.id]);
    assert!(
        users
            .list_user_notifications(alice.id, None, 10)
            .await
            .unwrap()
            .is_empty()
    );

    let late_trashed = users
        .insert_user_notifications(&[NewUserNotification {
            user_id: alice.id,
            kind: NotificationKind::Mention,
            title: "Late mention on trashed doc".to_owned(),
            body: "Must be skipped".to_owned(),
            actor_id: Some(bob.id),
            document_id: Some(owned_doc.id),
            action: NotificationAction::Redirect {
                document_id: owned_doc.id.to_string(),
                block_id: None,
                property: None,
                label: None,
            },
            dedup_key: Some("trash-contract:late".to_owned()),
            created_at: None,
        }])
        .await
        .unwrap();
    assert!(late_trashed.is_empty());

    let deleted_target = docs
        .delete_document_subtree(target_doc.id, alice.id)
        .await
        .unwrap();
    assert_eq!(deleted_target.document_ids, vec![target_doc.id]);
    assert_eq!(deleted_target.notified_user_ids, vec![bob.id]);

    let bob_items = users
        .list_user_notifications(bob.id, None, 10)
        .await
        .unwrap();
    assert_eq!(bob_items.len(), 1);
    assert_eq!(
        bob_items[0].action,
        NotificationAction::Redirect {
            document_id: live_doc.id.to_string(),
            block_id: None,
            property: None,
            label: None,
        }
    );

    let inserted_with_trashed_target = users
        .insert_user_notifications(&[NewUserNotification {
            user_id: bob.id,
            kind: NotificationKind::Automation,
            title: "Inserted pointing at trashed target".to_owned(),
            body: "Sanitized on insert".to_owned(),
            actor_id: Some(alice.id),
            document_id: Some(live_doc.id),
            action: NotificationAction::Redirect {
                document_id: target_doc.id.to_string(),
                block_id: Some("blk-target".to_owned()),
                property: Some("prop".to_owned()),
                label: Some("Label".to_owned()),
            },
            dedup_key: Some("trash-contract:insert-trashed-target".to_owned()),
            created_at: None,
        }])
        .await
        .unwrap();
    assert_eq!(inserted_with_trashed_target.len(), 1);
    assert_eq!(
        inserted_with_trashed_target[0].action,
        NotificationAction::Redirect {
            document_id: live_doc.id.to_string(),
            block_id: None,
            property: None,
            label: None,
        }
    );

    docs.restore_document(owned_doc.id).await.unwrap();
    assert!(
        users
            .list_user_notifications(alice.id, None, 10)
            .await
            .unwrap()
            .is_empty(),
        "restoring a document must not resurrect deleted notifications"
    );
}
