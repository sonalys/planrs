use std::collections::HashSet;

use super::*;

fn add_body_mention_paragraph(
    doc: &CrdtDocument,
    prefix: &str,
    mentions: &[(&str, Option<&str>)],
    suffix: &str,
) {
    use yrs::{Text as _, Xml as _, XmlElementPrelim, XmlFragment as _, XmlTextPrelim};
    let mut txn = doc.doc.transact_mut();
    let body = txn.get_or_insert_xml_fragment(BODY_ROOT);
    let at = body.len(&txn);
    let p = body.insert(&mut txn, at, XmlElementPrelim::empty("p"));
    let mut idx = 0u32;
    if !prefix.is_empty() {
        let t = p.insert(&mut txn, idx, XmlTextPrelim::new(""));
        t.insert(&mut txn, 0, prefix);
        idx += 1;
    }
    for (user_id, label) in mentions {
        let m = p.insert(&mut txn, idx, XmlElementPrelim::empty("mention"));
        m.insert_attribute(&mut txn, "user", *user_id);
        if let Some(label) = label {
            m.insert_attribute(&mut txn, "label", *label);
        }
        idx += 1;
    }
    if !suffix.is_empty() {
        let t = p.insert(&mut txn, idx, XmlTextPrelim::new(""));
        t.insert(&mut txn, 0, suffix);
    }
}

fn add_comment(
    doc: &mut CrdtDocument,
    parent: &str,
    id: &str,
    author: &str,
    body: &str,
    created_at: &str,
    reply_to: Option<&str>,
) {
    let mut block = json!({
        "id": id,
        "type": "comment",
        "author": author,
        "body": body,
        "createdAt": created_at,
    });
    if let Some(reply_to) = reply_to {
        block["replyTo"] = json!(reply_to);
    }
    doc.add_block(&block, None, Some(parent)).unwrap();
}

#[test]
fn body_mentions_extract_user_group_and_excerpt() {
    use yrs::{Text as _, Xml as _, XmlElementPrelim, XmlFragment as _, XmlTextPrelim};

    let doc = CrdtDocument::new();
    add_body_mention_paragraph(
        &doc,
        "Hello \x07  ",
        &[
            ("u1", Some("Alice")),
            ("u2", None),
            ("group:eng", None),
            ("group:ops", Some("Ops")),
            ("", Some("Empty")),
        ],
        "  world",
    );
    {
        let mut txn = doc.doc.transact_mut();
        let body = txn.get_or_insert_xml_fragment(BODY_ROOT);
        let at = body.len(&txn);
        let p = body.insert(&mut txn, at, XmlElementPrelim::empty("p"));
        let r = p.insert(&mut txn, 0, XmlElementPrelim::empty("ref"));
        r.insert_attribute(&mut txn, "label", "SpecDoc");
        let _br = p.insert(&mut txn, 1, XmlElementPrelim::empty("br"));
        let m = p.insert(&mut txn, 2, XmlElementPrelim::empty("mention"));
        m.insert_attribute(&mut txn, "user", "u3");
        let long_text = "x".repeat(250);
        let t = p.insert(&mut txn, 3, XmlTextPrelim::new(""));
        t.insert(&mut txn, 0, long_text.as_str());
    }

    let snap = doc.notification_snapshot();
    assert_eq!(snap.mentions.len(), 5);

    let u1 = snap.mentions.values().find(|m| m.user_id == "u1").unwrap();
    assert!(u1.source_key.starts_with("body:"));
    assert!(u1.block_id.is_none());
    assert!(u1.property.is_none());
    assert_eq!(u1.excerpt, "Hello @Alice@[user:u2]@eng@Ops@Empty world");

    let u3 = snap.mentions.values().find(|m| m.user_id == "u3").unwrap();
    assert!(u3.excerpt.starts_with("SpecDoc @[user:u3]"));
    assert_eq!(u3.excerpt.chars().count(), 200);

    let detected = diff_notification_snapshots(&NotificationSnapshot::default(), &snap, "doc-1");
    assert_eq!(detected.len(), 5);
    assert!(detected.iter().all(|item| match item {
        DetectedDocumentNotification::Mention { dedup_key, .. } => {
            dedup_key.starts_with("mention:doc-1:text:")
        }
        DetectedDocumentNotification::CommentReply { .. } => false,
    }));
}

#[test]
fn label_mentions_capture_entry_block_id_and_excerpt() {
    use yrs::{Text as _, Xml as _, XmlElementPrelim, XmlFragment as _, XmlTextPrelim};

    let (doc, _) = checklist_pair(&[entry("e1", "", false)]);
    let before = doc.notification_snapshot();
    assert!(before.mentions.is_empty());

    {
        let mut txn = doc.doc.transact_mut();
        let label_el = label_element(&txn, "e1").unwrap();
        let doc_el = label_doc(&txn, &label_el).unwrap();
        let len = doc_el.len(&txn);
        if len > 0 {
            doc_el.remove_range(&mut txn, 0, len);
        }
        let p = doc_el.insert(&mut txn, 0, XmlElementPrelim::empty("p"));
        let t = p.insert(&mut txn, 0, XmlTextPrelim::new(""));
        t.insert(&mut txn, 0, "Review ");
        let m1 = p.insert(&mut txn, 1, XmlElementPrelim::empty("mention"));
        m1.insert_attribute(&mut txn, "user", "u1");
        m1.insert_attribute(&mut txn, "label", "Alice");
        let m2 = p.insert(&mut txn, 2, XmlElementPrelim::empty("mention"));
        m2.insert_attribute(&mut txn, "user", "group:design");
    }

    let after = doc.notification_snapshot();
    assert_eq!(after.mentions.len(), 2);
    let m1 = after
        .mentions
        .get(&("u1".into(), "label:e1".into()))
        .unwrap();
    assert_eq!(m1.block_id.as_deref(), Some("e1"));
    assert_eq!(m1.excerpt, "Review @Alice@design");

    let m2 = after
        .mentions
        .get(&("group:design".into(), "label:e1".into()))
        .unwrap();
    assert_eq!(m2.block_id.as_deref(), Some("e1"));

    let detected = diff_notification_snapshots(&before, &after, "doc-2");
    assert_eq!(detected.len(), 2);
}

#[test]
fn comment_mentions_group_mentions_and_html_stripping() {
    let mut doc = CrdtDocument::new();
    doc.set_page_blocks(&json!([
        { "id": "cs1", "type": "comments" },
        { "id": "other", "type": "checklist" }
    ]))
    .unwrap();
    doc.add_block(
        &json!({ "id": "nested_cs", "type": "comments" }),
        None,
        Some("other"),
    )
    .unwrap();

    let u2 = "00000000-0000-7000-8000-000000000002";
    let u9 = "00000000-0000-7000-8000-000000000009";
    add_comment(
        &mut doc,
        "cs1",
        "c1",
        "alice",
        &format!(
            "<p>Hi <span data-user-id=\"{u2}\">@</span> &amp; <span data-user-id=\"group:devs\"></span> <span data-user-id=\"group:BadCaps\"></span> &lt;ok&gt;&nbsp;&quot;&#39;</p>"
        ),
        "2026-06-01T10:00:00Z",
        None,
    );
    add_comment(
        &mut doc,
        "cs1",
        "c_no_author",
        "  ",
        "<p>hi</p>",
        "2026-06-01T10:00:00Z",
        None,
    );
    add_comment(
        &mut doc,
        "cs1",
        "c_empty_body",
        "alice",
        "   ",
        "2026-06-01T10:00:00Z",
        None,
    );
    add_comment(
        &mut doc,
        "cs1",
        "c_bad_date",
        "alice",
        "<p>hi</p>",
        "not-a-date",
        None,
    );
    add_comment(
        &mut doc,
        "nested_cs",
        "c_nested",
        "alice",
        &format!("<p><span data-user-id=\"{u9}\">@u9</span></p>"),
        "2026-06-01T10:00:00Z",
        None,
    );

    let snap = doc.notification_snapshot();
    assert_eq!(snap.comments.len(), 1);
    let c1 = snap.comments.get("c1").unwrap();
    assert_eq!(c1.parent_block_id, "cs1");
    assert_eq!(c1.author, "alice");
    assert_eq!(
        c1.body_plain,
        format!("Hi @[user:{u2}] & @devs @BadCaps <ok> \"'")
    );

    assert_eq!(snap.mentions.len(), 2);
    assert!(
        snap.mentions
            .contains_key(&(u2.into(), "comment:c1".into()))
    );
    assert!(
        snap.mentions
            .contains_key(&("group:devs".into(), "comment:c1".into()))
    );
    assert!(
        !snap
            .mentions
            .contains_key(&("group:BadCaps".into(), "comment:c1".into()))
    );

    let detected = diff_notification_snapshots(&NotificationSnapshot::default(), &snap, "doc-x");
    assert_eq!(detected.len(), 2);
    for item in &detected {
        assert!(item.dedup_key().starts_with("mention:comment:"));
        assert!(!item.dedup_key().contains("doc-x"));
    }
}

#[test]
fn comment_replies_notify_root_and_prior_repliers_without_duplicate_mention() {
    let mut doc = CrdtDocument::new();
    doc.set_page_blocks(&json!([{ "id": "cs1", "type": "comments" }]))
        .unwrap();
    let alice = "00000000-0000-7000-8000-000000000001";
    let bob = "00000000-0000-7000-8000-000000000002";
    let carol = "00000000-0000-7000-8000-000000000003";
    let dave = "00000000-0000-7000-8000-000000000004";
    add_comment(
        &mut doc,
        "cs1",
        "c1",
        alice,
        "<p>Root question</p>",
        "2026-06-01T10:00:00Z",
        None,
    );
    add_comment(
        &mut doc,
        "cs1",
        "c2",
        bob,
        "<p>First reply</p>",
        "2026-06-01T10:01:00Z",
        Some("c1"),
    );
    let before = doc.notification_snapshot();

    add_comment(
        &mut doc,
        "cs1",
        "c3",
        carol,
        &format!(
            "<p><span data-user-id=\"{alice}\">@Alice</span> <span data-user-id=\"{bob}\">@Bob</span> <span data-user-id=\"{dave}\">@Dave</span></p>"
        ),
        "2026-06-01T10:02:00Z",
        Some("c1"),
    );
    let after = doc.notification_snapshot();
    let detected = diff_notification_snapshots(&before, &after, "doc-r");

    assert_eq!(detected.len(), 3);
    assert!(matches!(
        &detected[0],
        DetectedDocumentNotification::CommentReply {
            recipient_id,
            comment_id,
            root_comment_id,
            ..
        } if recipient_id == alice && comment_id == "c3" && root_comment_id == "c1"
    ));
    assert!(matches!(
        &detected[1],
        DetectedDocumentNotification::CommentReply {
            recipient_id,
            comment_id,
            root_comment_id,
            ..
        } if recipient_id == bob && comment_id == "c3" && root_comment_id == "c1"
    ));
    assert!(matches!(
        &detected[2],
        DetectedDocumentNotification::Mention {
            recipient_id,
            block_id,
            ..
        } if recipient_id == dave && block_id.as_deref() == Some("c3")
    ));
}

#[test]
fn field_mentions_and_canonical_content_key() {
    let mut doc = CrdtDocument::new();
    doc.set_page_blocks(&json!([
        { "id": "tbl", "type": "table" },
        { "id": "rec", "type": "recurring" }
    ]))
    .unwrap();
    doc.add_block(
        &json!({
            "id": "r1",
            "type": "row",
            "title": "Task A",
            "assignee": { "$user": "u1" },
            "reviewers": [{ "$user": "u2" }]
        }),
        None,
        Some("tbl"),
    )
    .unwrap();
    doc.add_block(
        &json!({
            "id": "rt1",
            "type": "recurring_task",
            "assignee": { "$user": "u3" }
        }),
        None,
        Some("rec"),
    )
    .unwrap();

    let snap1 = doc.notification_snapshot();
    assert_eq!(snap1.mentions.len(), 2);
    let m1 = snap1
        .mentions
        .get(&("u1".into(), "field:r1:assignee".into()))
        .unwrap();
    assert_eq!(m1.block_id.as_deref(), Some("r1"));
    assert_eq!(m1.excerpt, "");
    assert!(
        snap1
            .mentions
            .contains_key(&("u2".into(), "field:r1:reviewers".into()))
    );
    assert!(!snap1.mentions.values().any(|m| m.user_id == "u3"));

    doc.set_block(
        &json!({
            "id": "r1",
            "type": "row",
            "title": "Task B",
            "assignee": { "$user": "u1" },
            "reviewers": [{ "$user": "u2" }]
        }),
        None,
    )
    .unwrap();
    let snap2 = doc.notification_snapshot();
    let m1_after = snap2
        .mentions
        .get(&("u1".into(), "field:r1:assignee".into()))
        .unwrap();
    assert_ne!(m1.content_key, m1_after.content_key);
}

#[test]
fn property_mentions_extract_user_refs() {
    let mut doc = CrdtDocument::new();
    doc.set_property("owner", &json!({ "$user": "u1" }))
        .unwrap();
    doc.set_property("team", &json!([{ "$user": "u2" }, { "$user": "u3" }]))
        .unwrap();
    doc.set_property("title", &json!("Plain")).unwrap();

    let snap = doc.notification_snapshot();
    assert_eq!(snap.mentions.len(), 3);
    let owner = snap
        .mentions
        .get(&("u1".into(), "prop:owner".into()))
        .unwrap();
    assert_eq!(owner.property.as_deref(), Some("owner"));
    assert!(owner.block_id.is_none());
    assert_eq!(owner.excerpt, "Assigned in owner");
    assert_eq!(owner.content_key, "prop:owner");

    let detected = diff_notification_snapshots(&NotificationSnapshot::default(), &snap, "doc-p");
    assert!(detected.iter().any(|item| matches!(
        item,
        DetectedDocumentNotification::Mention {
            recipient_id,
            property,
            dedup_key,
            ..
        } if recipient_id == "u1"
            && property.as_deref() == Some("owner")
            && dedup_key == "mention:doc-p:prop:owner:u1"
    )));
}

#[test]
fn diff_with_seen_suppresses_redacted_and_readded_notifications() {
    let mut doc = CrdtDocument::new();
    doc.set_property("title", &json!("Start")).unwrap();
    let s0 = doc.notification_snapshot();
    let mut seen = HashSet::new();

    doc.set_property("owner", &json!({ "$user": "u1" }))
        .unwrap();
    let s1 = doc.notification_snapshot();
    let first = diff_notification_snapshots_with_seen(&s0, &s1, "doc-s", &mut seen);
    assert_eq!(first.len(), 1);
    assert!(seen.contains(first[0].dedup_key()));

    doc.remove_property("owner").unwrap();
    let s2 = doc.notification_snapshot();
    assert!(s2.mentions.is_empty());
    let redacted = diff_notification_snapshots_with_seen(&s1, &s2, "doc-s", &mut seen);
    assert!(redacted.is_empty());

    doc.set_property("owner", &json!({ "$user": "u1" }))
        .unwrap();
    let s3 = doc.notification_snapshot();
    let readded = diff_notification_snapshots_with_seen(&s2, &s3, "doc-s", &mut seen);
    assert!(readded.is_empty());
}

#[cfg(feature = "server")]
#[test]
fn dirty_gated_incremental_snapshot_matches_full_snapshot_across_mutations() {
    let u1 = "00000000-0000-7000-8000-000000000001";
    let u2 = "00000000-0000-7000-8000-000000000002";
    let u3 = "00000000-0000-7000-8000-000000000003";

    let mut doc = CrdtDocument::new();
    doc.set_page_blocks(&json!([
        { "id": "list", "type": "checklist" },
        { "id": "tbl", "type": "table" },
        { "id": "cs1", "type": "comments" }
    ]))
    .unwrap();
    doc.add_block(&entry("e1", "Task 1", false), None, Some("list"))
        .unwrap();
    doc.add_block(
        &json!({ "id": "r1", "type": "row", "title": "Row 1" }),
        None,
        Some("tbl"),
    )
    .unwrap();

    let mut cached = doc.notification_snapshot();
    let mut seen_inc = HashSet::new();
    let mut seen_full = HashSet::new();
    cached.seed_seen_keys("doc-inc", &mut seen_inc);
    let _ = doc.take_notifications_dirty();

    let assert_step = |doc: &CrdtDocument,
                       cached: &mut NotificationSnapshot,
                       seen_inc: &mut HashSet<String>,
                       seen_full: &mut HashSet<String>,
                       expect_affected: bool| {
        let dirty = doc.take_notifications_dirty();
        assert_eq!(dirty.affects(cached), expect_affected);
        let full = doc.notification_snapshot();
        let expected = diff_notification_snapshots_with_seen(cached, &full, "doc-inc", seen_full);
        let got = if dirty.affects(cached) {
            let mut next = cached.clone();
            doc.refresh_notification_snapshot(&mut next, &dirty);
            assert_eq!(next, full);
            let detected =
                diff_notification_snapshots_incremental(cached, &next, "doc-inc", seen_inc);
            *cached = next;
            detected
        } else {
            assert_eq!(*cached, full);
            Vec::new()
        };
        assert_eq!(got, expected);
        assert_eq!(seen_inc, seen_full);
    };

    doc.set_block(&entry("e1", "Task 1", true), None).unwrap();
    assert_step(&doc, &mut cached, &mut seen_inc, &mut seen_full, false);

    doc.set_block(
        &json!({ "id": "r1", "type": "row", "title": "Row 1 edited" }),
        None,
    )
    .unwrap();
    assert_step(&doc, &mut cached, &mut seen_inc, &mut seen_full, false);

    doc.set_block(
        &json!({ "id": "r1", "type": "row", "title": "Row 1 edited", "assignee": { "$user": u1 } }),
        None,
    )
    .unwrap();
    assert_step(&doc, &mut cached, &mut seen_inc, &mut seen_full, true);

    doc.set_block(
        &json!({ "id": "r1", "type": "row", "title": "Row 1 edited 2", "assignee": { "$user": u1 } }),
        None,
    )
    .unwrap();
    assert_step(&doc, &mut cached, &mut seen_inc, &mut seen_full, true);

    doc.set_block(&entry("e1", "Task 1", false), None).unwrap();
    assert_step(&doc, &mut cached, &mut seen_inc, &mut seen_full, false);

    add_body_mention_paragraph(&doc, "Hey ", &[(u2, Some("Bob"))], "");
    assert_step(&doc, &mut cached, &mut seen_inc, &mut seen_full, true);

    add_comment(
        &mut doc,
        "cs1",
        "c1",
        u1,
        "<p>Root</p>",
        "2026-06-01T10:00:00Z",
        None,
    );
    assert_step(&doc, &mut cached, &mut seen_inc, &mut seen_full, true);

    add_comment(
        &mut doc,
        "cs1",
        "c2",
        u2,
        &format!("<p>Reply <span data-user-id=\"{u3}\">@C</span></p>"),
        "2026-06-01T10:01:00Z",
        Some("c1"),
    );
    assert_step(&doc, &mut cached, &mut seen_inc, &mut seen_full, true);

    doc.set_block(&entry("e1", "Task 1", true), None).unwrap();
    assert_step(&doc, &mut cached, &mut seen_inc, &mut seen_full, false);

    doc.set_property("owner", &json!({ "$user": u3 })).unwrap();
    assert_step(&doc, &mut cached, &mut seen_inc, &mut seen_full, true);
}

#[cfg(feature = "server")]
#[test]
fn deleting_root_comment_updates_seen_keys_for_orphaned_replies() {
    let mut doc = CrdtDocument::new();
    let alice = "00000000-0000-0000-0000-000000000001";
    let bob = "00000000-0000-0000-0000-000000000002";
    let carol = "00000000-0000-0000-0000-000000000003";
    doc.add_block(&json!({ "id": "cs1", "type": "comments" }), None, None)
        .unwrap();
    add_comment(
        &mut doc,
        "cs1",
        "c1",
        alice,
        "<p>Root</p>",
        "2026-06-01T10:00:00Z",
        None,
    );
    add_comment(
        &mut doc,
        "cs1",
        "c2",
        bob,
        "<p>First reply</p>",
        "2026-06-01T10:01:00Z",
        Some("c1"),
    );
    add_comment(
        &mut doc,
        "cs1",
        "c3",
        carol,
        "<p>Second reply</p>",
        "2026-06-01T10:02:00Z",
        Some("c1"),
    );

    let s0 = doc.notification_snapshot();
    let mut seen_inc = HashSet::new();
    s0.seed_seen_keys("doc-r", &mut seen_inc);
    let mut seen_full = seen_inc.clone();

    doc.remove_block("c1").unwrap();
    let s1 = doc.notification_snapshot();
    let d1_inc = diff_notification_snapshots_incremental(&s0, &s1, "doc-r", &mut seen_inc);
    let d1_full = diff_notification_snapshots_with_seen(&s0, &s1, "doc-r", &mut seen_full);
    assert_eq!(d1_inc, d1_full);
    assert!(d1_inc.is_empty());

    doc.remove_block("c2").unwrap();
    let s2 = doc.notification_snapshot();
    let d2_inc = diff_notification_snapshots_incremental(&s1, &s2, "doc-r", &mut seen_inc);
    let d2_full = diff_notification_snapshots_with_seen(&s1, &s2, "doc-r", &mut seen_full);
    assert_eq!(d2_inc, d2_full);

    add_comment(
        &mut doc,
        "cs1",
        "c2",
        bob,
        "<p>First reply</p>",
        "2026-06-01T10:01:00Z",
        Some("c1"),
    );
    let s3 = doc.notification_snapshot();
    let d3_inc = diff_notification_snapshots_incremental(&s2, &s3, "doc-r", &mut seen_inc);
    let d3_full = diff_notification_snapshots_with_seen(&s2, &s3, "doc-r", &mut seen_full);
    assert_eq!(d3_inc, d3_full);
    assert!(d3_inc.is_empty());
}
