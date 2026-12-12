//! Unit tests for Comments & Poll block automations (`DR-0102`,
//! `FR-AUTO-300`–`FR-AUTO-308`).

use std::collections::BTreeMap;

use planrs_richtext::expression::{Expression, Piece, ValueAt, ValueNode};
use serde_json::{Value, json};

use crate::dsl::document::value_name;
use crate::dsl::header::{Event, HeaderContext, check_header};
use crate::dsl::{Env, Type};
use crate::plugins::{
    CatalogPlugin, PluginCatalog, PluginFunction, PluginFunctionKind, PluginParam, PluginTrigger,
};
use crate::{
    BlockEventKind, Fired, Location, Lookup, Members, Outcome, PollDeadlineSource,
    TraceTriggerKind, Trigger, analyze, analyze_with, comment_body_plain_text, comments_handle,
    conflicts, fired_in, format_poll_deadline_utc, parse_poll_deadline_ms,
    parse_poll_deadline_source, parse_with, poll_field_handle, poll_handle,
    resolve_poll_deadline_from_properties, run_in_traced, trigger_kind_for,
};

const PAGE_ID: &str = "11111111-1111-4111-8111-111111111111";
const COMMENTS_ID: &str = "22222222-2222-4222-8222-222222222222";
const POLL_ID: &str = "33333333-3333-4333-8333-333333333333";
const PROP_STATUS_ID: &str = "55555555-5555-4555-8555-555555555555";
const OTHER_PAGE_ID: &str = "44444444-4444-4444-8444-444444444444";
const USER_ALICE: &str = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const USER_BOB: &str = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

fn block_xml(block_id: &str) -> String {
    format!(r#"<value doc="{PAGE_ID}" block="{block_id}"/>"#)
}

fn field_xml(block_id: &str, field: &str) -> String {
    format!(r#"<value doc="{PAGE_ID}" block="{block_id}" field="{field}"/>"#)
}

fn lookup_page(node: &ValueNode) -> Lookup {
    if node.doc != PAGE_ID {
        return Lookup::Gone;
    }
    match &node.at {
        ValueAt::Block { block } if block == COMMENTS_ID => {
            Lookup::Found(comments_handle(COMMENTS_ID, Some("Discussion")))
        }
        ValueAt::Block { block } if block == POLL_ID => {
            Lookup::Found(poll_handle(POLL_ID, Some("Lunch?")))
        }
        ValueAt::Field { block, field } if block == POLL_ID => {
            poll_field_handle(POLL_ID, field, Some("Lunch?")).map_or(Lookup::Gone, Lookup::Found)
        }
        ValueAt::Property { property } if property == PROP_STATUS_ID => {
            Lookup::Found(crate::property_handle(
                "status",
                None,
                &json!({ "type": "string", "value": "open" }),
            ))
        }
        _ => Lookup::Gone,
    }
}

fn comment_member(comment_id: &str) -> BTreeMap<String, crate::Slot> {
    let crate::Handle::List { fields, .. } = comments_handle(COMMENTS_ID, Some("Discussion"))
    else {
        unreachable!()
    };
    fields
        .into_iter()
        .map(|(k, mut slot)| {
            slot.block = Some(comment_id.to_owned());
            (k, slot)
        })
        .collect()
}

#[expect(
    clippy::too_many_arguments,
    reason = "concise test fixture helper for comment fields"
)]
fn insert_comment_stored(
    stored: &mut BTreeMap<Location, Value>,
    comment_id: &str,
    author: &str,
    body: &str,
    reply_to: Option<&str>,
    likes: &[&str],
    dislikes: &[&str],
    reactions: Value,
) {
    let mut put = |field: &str, val: Value| {
        stored.insert(
            Location::field(comment_id.to_owned(), field.to_owned()),
            val,
        );
    };
    put("_comment_id", json!(comment_id));
    put("author", json!(author));
    put("body", json!(body));
    put("created_at", json!("2026-12-12T10:00:00.000Z"));
    put("resolved", json!(false));
    if let Some(parent) = reply_to {
        put("reply_to", json!(parent));
    }
    put("likes", json!(likes));
    put("dislikes", json!(dislikes));
    put("like_count", json!(likes.len()));
    put("dislike_count", json!(dislikes.len()));
    let react_count: usize = reactions.as_object().map_or(0, |m| {
        m.values().filter_map(Value::as_array).map(Vec::len).sum()
    });
    put("reactions", reactions);
    put("reaction_count", json!(react_count));
}

fn insert_poll_stored(
    stored: &mut BTreeMap<Location, Value>,
    closed: bool,
    deadline: Option<&str>,
    options: Value,
) {
    let mut total_votes: i64 = 0;
    let mut voters = std::collections::BTreeSet::new();
    if let Some(arr) = options.as_array() {
        for opt in arr {
            if let Some(vs) = opt.get("votes").and_then(Value::as_array) {
                total_votes += i64::try_from(vs.len()).unwrap_or(i64::MAX);
                for v in vs.iter().filter_map(Value::as_str) {
                    voters.insert(v.to_owned());
                }
            }
        }
    }
    let mut put = |field: &str, val: Value| {
        stored.insert(Location::field(POLL_ID.to_owned(), field.to_owned()), val);
    };
    put("question", json!("Lunch?"));
    put("multiple", json!(false));
    if let Some(d) = deadline {
        put("deadline", json!(d));
    }
    put("closed", json!(closed));
    put("total_votes", json!(total_votes));
    put(
        "voter_count",
        json!(i64::try_from(voters.len()).unwrap_or(i64::MAX)),
    );
    put("voters", json!(voters.into_iter().collect::<Vec<_>>()));
    put("options", options);
}

// FR-AUTO-306
#[test]
fn poll_deadline_parser_matches_utc_expiry_rules() {
    // Date-only expires at end of UTC day: (YYYY-MM-DD + 1 day)T00:00:00.000Z.
    let dec20 = parse_poll_deadline_ms("2026-12-20").unwrap();
    assert_eq!(
        format_poll_deadline_utc(dec20).as_deref(),
        Some("2026-12-21T00:00:00.000Z")
    );
    // Leap day rolls over to March 1.
    let leap = parse_poll_deadline_ms("2024-02-29").unwrap();
    assert_eq!(
        format_poll_deadline_utc(leap).as_deref(),
        Some("2024-03-01T00:00:00.000Z")
    );
    // Non-leap Feb 29 rejected.
    assert_eq!(parse_poll_deadline_ms("2026-02-29"), None);
    assert_eq!(parse_poll_deadline_ms("2026-02-30"), None);

    // Timezone-aware RFC3339 with offset converts to exact UTC ms.
    let offset = parse_poll_deadline_ms("2026-12-20T17:30:45.987654+02:00").unwrap();
    assert_eq!(
        format_poll_deadline_utc(offset).as_deref(),
        Some("2026-12-20T15:30:45.987Z")
    );
    let neg_offset = parse_poll_deadline_ms("2026-12-20 10:00-05:30").unwrap();
    assert_eq!(
        format_poll_deadline_utc(neg_offset).as_deref(),
        Some("2026-12-20T15:30:00.000Z")
    );

    // Timezone-naive ISO datetime interpreted deterministically as UTC.
    let naive_t = parse_poll_deadline_ms("2026-12-20T15:30").unwrap();
    let naive_space = parse_poll_deadline_ms("2026-12-20 15:30:00").unwrap();
    assert_eq!(naive_t, naive_space);
    assert_eq!(
        format_poll_deadline_utc(naive_t).as_deref(),
        Some("2026-12-20T15:30:00.000Z")
    );

    // Malformed strings return None.
    assert_eq!(parse_poll_deadline_ms(""), None);
    assert_eq!(parse_poll_deadline_ms("2026-12-20T25:00:00Z"), None);
    assert_eq!(parse_poll_deadline_ms("not a date"), None);
}

// FR-AUTO-306
#[test]
fn poll_deadline_source_precedence_and_nested_property_resolution() {
    // Valid deadlineRef takes strict precedence over static deadline.
    let cfg = json!({
        "question": "Ship?",
        "deadline": "2026-12-10T10:00:00.000Z",
        "deadlineRef": { "$ref": OTHER_PAGE_ID, "property": "Schedule.Cutoff" },
        "closed": false
    });
    let (source, closed) = parse_poll_deadline_source(&cfg);
    assert!(!closed);
    assert_eq!(
        source,
        PollDeadlineSource::Ref {
            document_id: OTHER_PAGE_ID.to_owned(),
            property: "Schedule.Cutoff".to_owned(),
        }
    );

    // Malformed deadlineRef is dropped tolerantly and falls back to static deadline.
    let malformed = json!({
        "question": "Ship?",
        "deadline": "2026-12-20",
        "deadlineRef": { "$ref": "not-a-uuid", "property": "Due" },
        "closed": true
    });
    let (source, closed) = parse_poll_deadline_source(&malformed);
    assert!(closed);
    assert_eq!(
        source,
        PollDeadlineSource::Static(parse_poll_deadline_ms("2026-12-20").unwrap())
    );

    // Nested typed dict dot-path property resolution.
    let props = json!({
        "Schedule": {
            "type": "dict",
            "value": {
                "Cutoff": { "type": "date", "value": "2026-12-25" }
            }
        }
    });
    let resolved =
        resolve_poll_deadline_from_properties(props.as_object().unwrap(), "Schedule.Cutoff")
            .unwrap();
    assert_eq!(
        format_poll_deadline_utc(resolved).as_deref(),
        Some("2026-12-26T00:00:00.000Z")
    );
}

// FR-AUTO-300
#[test]
fn comment_body_plain_text_strips_html_and_decodes_entities() {
    assert_eq!(comment_body_plain_text("  Hello world  "), "Hello world");
    assert_eq!(
        comment_body_plain_text("<p>Hello <b>Alice &amp; Bob</b> &lt;3&gt;</p>"),
        "Hello Alice & Bob <3>"
    );
}

// FR-AUTO-300, FR-AUTO-301
#[test]
fn comment_added_and_reply_added_triggers_and_append_write() {
    let comments_node = block_xml(COMMENTS_ID);
    let def = json!({
        "name": "Auto reply to new comments",
        "rules": [
            {
                "on": format!(r#"<expression v="1">{comments_node}.comment_added</expression>"#),
                "then": [
                    {
                        "kind": "append",
                        "target": { "value": { "doc": PAGE_ID, "block": COMMENTS_ID } },
                        "value": r#"<expression v="1">#{ body: "Thanks: " + trigger.body, reply_to: trigger.comment_id }</expression>"#
                    }
                ]
            },
            {
                "on": format!(r#"<expression v="1">{comments_node}.reply_added</expression>"#),
                "then": [
                    {
                        "kind": "set",
                        "target": { "value": { "doc": PAGE_ID, "property": PROP_STATUS_ID } },
                        "value": r#"<expression v="1">"replied:" + trigger.thread_id</expression>"#
                    }
                ]
            }
        ]
    });
    let automation = parse_with(&def, PAGE_ID, &lookup_page).unwrap();
    let analysis = analyze(&automation).unwrap();
    assert!(analysis.runs_offline);
    assert!(!analysis.needs_server);
    // FR-AUTO-175: Rule 1 watches `#Comments.reply_added`, which overlaps Rule 0's
    // append write to `#Comments`, so `conflicts` catches the cross-rule cycle.
    assert!(!conflicts("a1", &automation, &[]).is_empty());

    // Same-rule in-place reply (`comment_added` -> `Append #Comments`) has no conflict.
    let single_rule = json!({
        "name": "Same-rule auto reply",
        "rules": [
            {
                "on": format!(r#"<expression v="1">{comments_node}.comment_added</expression>"#),
                "then": [
                    {
                        "kind": "append",
                        "target": { "value": { "doc": PAGE_ID, "block": COMMENTS_ID } },
                        "value": r#"<expression v="1">#{ body: "Thanks: " + trigger.body, reply_to: trigger.comment_id }</expression>"#
                    }
                ]
            }
        ]
    });
    let auto_single = parse_with(&single_rule, PAGE_ID, &lookup_page).unwrap();
    assert!(conflicts("a1", &auto_single, &[]).is_empty());

    let c_handle = value_name(&ValueNode {
        doc: PAGE_ID.to_owned(),
        at: ValueAt::Block {
            block: COMMENTS_ID.to_owned(),
        },
        of: None,
    });
    let mut stored = BTreeMap::new();
    let previous = BTreeMap::new();
    insert_comment_stored(
        &mut stored,
        "c1",
        USER_ALICE,
        "Hello team",
        None,
        &[],
        &[],
        json!({}),
    );
    let members = Members::from([(c_handle.clone(), vec![comment_member("c1")])]);
    let before = Members::from([(c_handle.clone(), vec![])]);

    // Adding top-level comment fires rule 0 (comment_added) only, NOT rule 1 (reply_added).
    let fired = fired_in(&automation, &stored, &previous, &members, &before).unwrap();
    assert_eq!(fired, Fired::Rules { rules: vec![0] });
    let traced = run_in_traced(
        &automation,
        &stored,
        &previous,
        &members,
        &before,
        &fired,
        1_700_000_000_000,
        None,
        None,
    )
    .unwrap();
    let Outcome::Rules { writes, .. } = traced.outcome else {
        panic!("expected rules outcome");
    };
    assert_eq!(writes.len(), 1);
    assert!(writes[0].append_comment);
    assert_eq!(writes[0].block.as_deref(), Some(COMMENTS_ID));
    assert_eq!(
        writes[0].value,
        Some(json!({ "body": "Thanks: Hello team", "reply_to": "c1" }))
    );

    // Adding reply fires rule 1 (reply_added) only, NOT rule 0 (comment_added).
    insert_comment_stored(
        &mut stored,
        "c2",
        USER_BOB,
        "Sounds good",
        Some("c1"),
        &[],
        &[],
        json!({}),
    );
    let members_after_reply =
        Members::from([(c_handle, vec![comment_member("c1"), comment_member("c2")])]);
    let fired2 = fired_in(
        &automation,
        &stored,
        &previous,
        &members_after_reply,
        &members,
    )
    .unwrap();
    assert_eq!(fired2, Fired::Rules { rules: vec![1] });
    let traced2 = run_in_traced(
        &automation,
        &stored,
        &previous,
        &members_after_reply,
        &members,
        &fired2,
        1_700_000_000_000,
        None,
        None,
    )
    .unwrap();
    let Outcome::Rules { writes, .. } = traced2.outcome else {
        panic!("expected rules outcome");
    };
    assert_eq!(writes.len(), 1);
    assert_eq!(writes[0].property, "status");
    assert_eq!(
        writes[0].value,
        Some(json!({ "type": "string", "value": "replied:c1" }))
    );
}

// FR-AUTO-300
#[test]
fn comments_refuse_whole_set_and_readonly_fields_and_allow_foreach_resolved() {
    let comments_node = block_xml(COMMENTS_ID);
    let whole_set = json!({
        "name": "Invalid set comments",
        "rules": [{
            "on": format!(r#"<expression v="1">{comments_node}.comment_added</expression>"#),
            "then": [{
                "kind": "set",
                "target": { "value": { "doc": PAGE_ID, "block": COMMENTS_ID } },
                "value": r#"<expression v="1">[]</expression>"#
            }]
        }]
    });
    let auto_set = parse_with(&whole_set, PAGE_ID, &lookup_page).unwrap();
    assert!(analyze(&auto_set).is_err());

    let readonly_field = json!({
        "name": "Invalid edit body",
        "rules": [{
            "on": format!(r#"<expression v="1">{comments_node}.comment_added</expression>"#),
            "then": [{
                "kind": "for_each",
                "list": format!(r#"<expression v="1">{comments_node}</expression>"#),
                "item": "c",
                "then": [{
                    "kind": "set",
                    "target": { "item": { "field": "body" } },
                    "value": r#"<expression v="1">"edited"</expression>"#
                }]
            }]
        }]
    });
    let auto_ro = parse_with(&readonly_field, PAGE_ID, &lookup_page).unwrap();
    assert!(analyze(&auto_ro).is_err());

    let resolve_ok = json!({
        "name": "Resolve matching comments",
        "rules": [{
            "on": format!(r#"<expression v="1">{comments_node}.comment_added</expression>"#),
            "then": [{
                "kind": "for_each",
                "list": format!(r#"<expression v="1">{comments_node}</expression>"#),
                "item": "c",
                "then": [{
                    "kind": "set",
                    "target": { "item": { "field": "resolved" } },
                    "value": r#"<expression v="1">true</expression>"#
                }]
            }]
        }]
    });
    let auto_ok = parse_with(&resolve_ok, PAGE_ID, &lookup_page).unwrap();
    assert!(analyze(&auto_ok).is_ok());
}

// FR-AUTO-302
#[test]
fn reactions_likes_dislikes_atomic_switch_and_delete_suppression() {
    let comments_node = block_xml(COMMENTS_ID);
    let def = json!({
        "name": "Reactions",
        "rules": [
            {
                "on": format!(r#"<expression v="1">{comments_node}.like_removed</expression>"#),
                "then": [{
                    "kind": "set",
                    "target": { "value": { "doc": PAGE_ID, "property": PROP_STATUS_ID } },
                    "value": r#"<expression v="1">trigger.kind + ":" + trigger.action</expression>"#
                }]
            },
            {
                "on": format!(r#"<expression v="1">{comments_node}.dislike_added</expression>"#),
                "then": [{
                    "kind": "append",
                    "target": { "value": { "doc": PAGE_ID, "block": COMMENTS_ID } },
                    "value": r#"<expression v="1">"disliked by " + trigger.user</expression>"#
                }]
            }
        ]
    });
    let automation = parse_with(&def, PAGE_ID, &lookup_page).unwrap();
    assert!(analyze(&automation).is_ok());

    let c_handle = value_name(&ValueNode {
        doc: PAGE_ID.to_owned(),
        at: ValueAt::Block {
            block: COMMENTS_ID.to_owned(),
        },
        of: None,
    });
    // Atomic like -> dislike switch for USER_ALICE on comment c1.
    let mut stored = BTreeMap::new();
    insert_comment_stored(
        &mut stored,
        "c1",
        USER_BOB,
        "Idea",
        None,
        &[],
        &[USER_ALICE],
        json!({}),
    );
    let mut previous = BTreeMap::new();
    previous.insert(
        Location::field("c1".to_owned(), "likes".to_owned()),
        Some(json!([USER_ALICE])),
    );
    previous.insert(
        Location::field("c1".to_owned(), "dislikes".to_owned()),
        Some(json!([])),
    );
    let members = Members::from([(c_handle.clone(), vec![comment_member("c1")])]);

    let fired = fired_in(&automation, &stored, &previous, &members, &members).unwrap();
    assert_eq!(fired, Fired::Rules { rules: vec![0, 1] });
    let traced = run_in_traced(
        &automation,
        &stored,
        &previous,
        &members,
        &members,
        &fired,
        1_700_000_000_000,
        None,
        None,
    )
    .unwrap();
    let Outcome::Rules { writes, .. } = traced.outcome else {
        panic!("expected rules outcome");
    };
    assert_eq!(writes.len(), 2);
    assert_eq!(
        writes[0].value,
        Some(json!({ "type": "string", "value": "like:removed" }))
    );
    assert!(writes[1].append_comment);

    // Deleting comment c1 must NOT fire like_removed / reaction_removed.
    let empty_members = Members::from([(c_handle, vec![])]);
    assert_eq!(
        fired_in(&automation, &stored, &previous, &empty_members, &members),
        None
    );
}

// FR-AUTO-303, FR-AUTO-304, FR-AUTO-305
#[test]
fn poll_vote_switch_manual_closure_and_close_action() {
    let poll_node = block_xml(POLL_ID);
    let def = json!({
        "name": "Poll vote & closure",
        "rules": [
            {
                "on": format!(r#"<expression v="1">{poll_node}.vote_added</expression>"#),
                "if": [r#"<expression v="1">trigger.total_votes >= 2</expression>"#],
                "then": [{
                    "kind": "set",
                    "target": { "value": { "doc": PAGE_ID, "block": POLL_ID, "field": "closed" } },
                    "value": r#"<expression v="1">true</expression>"#
                }]
            },
            {
                "on": format!(r#"<expression v="1">{poll_node}.vote_removed</expression>"#),
                "then": [{
                    "kind": "set",
                    "target": { "value": { "doc": PAGE_ID, "property": PROP_STATUS_ID } },
                    "value": r#"<expression v="1">"left:" + trigger.option_label</expression>"#
                }]
            }
        ]
    });
    let automation = parse_with(&def, PAGE_ID, &lookup_page).unwrap();
    assert!(analyze(&automation).is_ok());

    // Single-choice vote switch: Alice moves vote from Pizza -> Sushi while Bob already voted Sushi.
    let mut stored = BTreeMap::new();
    insert_poll_stored(
        &mut stored,
        false,
        None,
        json!([
            { "id": "opt1", "label": "Pizza", "votes": [], "vote_count": 0 },
            { "id": "opt2", "label": "Sushi", "votes": [USER_ALICE, USER_BOB], "vote_count": 2 }
        ]),
    );
    let mut previous = BTreeMap::new();
    previous.insert(
        Location::field(POLL_ID.to_owned(), "options".to_owned()),
        Some(json!([
            { "id": "opt1", "label": "Pizza", "votes": [USER_ALICE], "vote_count": 1 },
            { "id": "opt2", "label": "Sushi", "votes": [USER_BOB], "vote_count": 1 }
        ])),
    );

    let fired = fired_in(
        &automation,
        &stored,
        &previous,
        &Members::new(),
        &Members::new(),
    )
    .unwrap();
    assert_eq!(fired, Fired::Rules { rules: vec![0, 1] });
    let traced = run_in_traced(
        &automation,
        &stored,
        &previous,
        &Members::new(),
        &Members::new(),
        &fired,
        1_700_000_000_000,
        None,
        None,
    )
    .unwrap();
    let Outcome::Rules { writes, .. } = traced.outcome else {
        panic!("expected rules outcome");
    };
    assert_eq!(writes.len(), 2);
    assert!(writes[0].set_poll_closed);
    assert_eq!(writes[0].value, Some(json!(true)));
    assert_eq!(
        writes[1].value,
        Some(json!({ "type": "string", "value": "left:Pizza" }))
    );

    // Read-only poll field write must be refused.
    let bad_write = json!({
        "name": "Bad write to total_votes",
        "rules": [{
            "on": format!(r#"<expression v="1">{poll_node}.closed</expression>"#),
            "then": [{
                "kind": "set",
                "target": { "value": { "doc": PAGE_ID, "block": POLL_ID, "field": "total_votes" } },
                "value": r#"<expression v="1">99</expression>"#
            }]
        }]
    });
    let auto_bad = parse_with(&bad_write, PAGE_ID, &lookup_page).unwrap();
    assert!(analyze(&auto_bad).is_err());

    // Manual closure fires false -> true, not true -> false.
    let closed_def = json!({
        "name": "On closed",
        "rules": [{
            "on": format!(r#"<expression v="1">{poll_node}.closed</expression>"#),
            "then": [{
                "kind": "set",
                "target": { "value": { "doc": PAGE_ID, "property": PROP_STATUS_ID } },
                "value": r#"<expression v="1">trigger.kind + ":" + trigger.question</expression>"#
            }]
        }]
    });
    let closed_auto = parse_with(&closed_def, PAGE_ID, &lookup_page).unwrap();
    let mut s_closed = BTreeMap::new();
    insert_poll_stored(&mut s_closed, true, None, json!([]));
    let mut p_open = BTreeMap::new();
    p_open.insert(
        Location::field(POLL_ID.to_owned(), "closed".to_owned()),
        Some(json!(false)),
    );
    assert!(
        fired_in(
            &closed_auto,
            &s_closed,
            &p_open,
            &Members::new(),
            &Members::new()
        )
        .is_some()
    );

    // Reopening (true -> false) must NOT fire #Poll.closed.
    let mut s_open = BTreeMap::new();
    insert_poll_stored(&mut s_open, false, None, json!([]));
    let mut p_closed = BTreeMap::new();
    p_closed.insert(
        Location::field(POLL_ID.to_owned(), "closed".to_owned()),
        Some(json!(true)),
    );
    assert!(
        fired_in(
            &closed_auto,
            &s_open,
            &p_closed,
            &Members::new(),
            &Members::new()
        )
        .is_none()
    );
}

// FR-AUTO-306, FR-AUTO-308
#[test]
fn poll_deadline_trigger_shares_payload_with_closed_and_allows_server_plugins() {
    let poll_node = block_xml(POLL_ID);
    let combined = json!({
        "name": "Announce poll end",
        "rules": [{
            "on": format!(r#"<expression v="1">{poll_node}.closed, {poll_node}.deadline</expression>"#),
            "then": [{
                "kind": "set",
                "target": { "value": { "doc": PAGE_ID, "property": PROP_STATUS_ID } },
                "value": r#"<expression v="1">trigger.kind + ":" + trigger.question + ":" + trigger.deadline</expression>"#
            }]
        }]
    });
    let auto = parse_with(&combined, PAGE_ID, &lookup_page).unwrap();
    let analysis = analyze(&auto).unwrap();
    assert!(analysis.needs_server);
    assert!(!analysis.runs_offline);
    assert!(analysis.poll_deadlines.contains(POLL_ID));

    let mut stored = BTreeMap::new();
    insert_poll_stored(
        &mut stored,
        false,
        Some("2026-12-21T00:00:00.000Z"),
        json!([{ "id": "opt1", "label": "Pizza", "votes": [USER_ALICE], "vote_count": 1 }]),
    );
    let fired = Fired::PollDeadline {
        block_id: POLL_ID.to_owned(),
        deadline: "2026-12-21T00:00:00.000Z".to_owned(),
    };
    assert_eq!(
        trigger_kind_for(&auto, &fired),
        TraceTriggerKind::PollDeadline
    );
    let traced = run_in_traced(
        &auto,
        &stored,
        &BTreeMap::new(),
        &Members::new(),
        &Members::new(),
        &fired,
        1_797_811_200_000,
        None,
        None,
    )
    .unwrap();
    let Outcome::Rules { writes, .. } = traced.outcome else {
        panic!("expected rules outcome");
    };
    assert_eq!(writes.len(), 1);
    assert_eq!(
        writes[0].value,
        Some(json!({ "type": "string", "value": "deadline:Lunch?:2026-12-21T00:00:00.000Z" }))
    );

    // Pure #Poll.deadline automation is allowed to call a server plugin command (`FR-AUTO-306`).
    let plugin_id = "99999999-9999-4999-8999-999999999999";
    let catalog = PluginCatalog {
        plugins: vec![CatalogPlugin {
            id: plugin_id.to_owned(),
            name: "Notifier".to_owned(),
            summary: String::new(),
            functions: vec![PluginFunction {
                name: "send".to_owned(),
                wit_name: "send".to_owned(),
                kind: PluginFunctionKind::Command,
                about: String::new(),
                params: vec![PluginParam {
                    name: "text".to_owned(),
                    about: String::new(),
                    ty: Type::String,
                }],
                returns: Type::Nothing,
                fields: BTreeMap::new(),
            }],
            triggers: Vec::<PluginTrigger>::new(),
        }],
    };
    let deadline_plugin = json!({
        "name": "Notify on deadline",
        "rules": [{
            "on": format!(r#"<expression v="1">{poll_node}.deadline</expression>"#),
            "then": [{
                "kind": "call",
                "value": format!(r#"<expression v="1"><plugin id="{plugin_id}"/>.send(trigger.question)</expression>"#)
            }]
        }]
    });
    let auto_plugin = parse_with(&deadline_plugin, PAGE_ID, &lookup_page).unwrap();
    assert!(analyze_with(&auto_plugin, &catalog).is_ok());

    // Header validation rejects mismatched block events (#Poll.comment_added, #Comments.deadline).
    let mut env = Env::new();
    let p_var = value_name(&ValueNode {
        doc: PAGE_ID.to_owned(),
        at: ValueAt::Block {
            block: POLL_ID.to_owned(),
        },
        of: None,
    });
    let c_var = value_name(&ValueNode {
        doc: PAGE_ID.to_owned(),
        at: ValueAt::Block {
            block: COMMENTS_ID.to_owned(),
        },
        of: None,
    });
    env.insert(p_var, poll_handle(POLL_ID, None).ty());
    env.insert(c_var, comments_handle(COMMENTS_ID, None).ty());

    let bad_hdr = Expression::Code(vec![
        Piece::Value(ValueNode {
            doc: PAGE_ID.to_owned(),
            at: ValueAt::Block {
                block: POLL_ID.to_owned(),
            },
            of: None,
        }),
        Piece::Text(".comment_added".to_owned()),
    ]);
    let checked = check_header(
        &bad_hdr,
        HeaderContext {
            env: &env,
            page: PAGE_ID,
            now: 0,
            plugins: None,
            lenient_plugins: false,
        },
    );
    assert!(checked.header.is_none());

    let ok_hdr = Expression::Code(vec![
        Piece::Value(ValueNode {
            doc: PAGE_ID.to_owned(),
            at: ValueAt::Block {
                block: POLL_ID.to_owned(),
            },
            of: None,
        }),
        Piece::Text(".deadline".to_owned()),
    ]);
    let checked_ok = check_header(
        &ok_hdr,
        HeaderContext {
            env: &env,
            page: PAGE_ID,
            now: 0,
            plugins: None,
            lenient_plugins: false,
        },
    );
    assert!(matches!(
        checked_ok.header.as_ref().map(|h| h.events.as_slice()),
        Some([Event::PollDeadline { .. }])
    ));
    assert!(matches!(
        auto.when.iter().find(|t| matches!(t, Trigger::PollDeadline { .. })),
        Some(Trigger::PollDeadline { block, .. }) if block == POLL_ID
    ));
    assert!(matches!(
        auto.when
            .iter()
            .find(|t| matches!(t, Trigger::BlockEvent { .. })),
        Some(Trigger::BlockEvent {
            event: BlockEventKind::Closed,
            ..
        })
    ));
    let _ = field_xml(POLL_ID, "closed");
}

// FR-AUTO-064, FR-AUTO-300, FR-AUTO-302, FR-AUTO-306
#[test]
fn comments_reaction_events_do_not_conflict_with_append_and_property_path_guards() {
    let comments_node = block_xml(COMMENTS_ID);

    // A rule listening to `#Comments.like_added` or `.reaction_added` does NOT conflict
    // with appending a comment to `#Comments` (posting a comment cannot trigger reactions).
    let like_rule = json!({
        "name": "On like",
        "rules": [{
            "on": format!(r#"<expression v="1">{comments_node}.like_added</expression>"#),
            "then": [{
                "kind": "set",
                "target": { "value": { "doc": PAGE_ID, "property": PROP_STATUS_ID } },
                "value": r#"<expression v="1">"liked"</expression>"#
            }]
        }]
    });
    let status_chip = format!(r#"<value doc="{PAGE_ID}" property="{PROP_STATUS_ID}"/>"#);
    let append_rule = json!({
        "name": "Post comment",
        "rules": [{
            "on": format!(r#"<expression v="1">{status_chip}.changed</expression>"#),
            "then": [{
                "kind": "append",
                "target": { "value": { "doc": PAGE_ID, "block": COMMENTS_ID } },
                "value": r#"<expression v="1">"status updated"</expression>"#
            }]
        }]
    });
    let comment_rule = json!({
        "name": "On comment",
        "rules": [{
            "on": format!(r#"<expression v="1">{comments_node}.comment_added</expression>"#),
            "then": [{
                "kind": "set",
                "target": { "value": { "doc": PAGE_ID, "property": PROP_STATUS_ID } },
                "value": r#"<expression v="1">"commented"</expression>"#
            }]
        }]
    });
    let like_auto = parse_with(&like_rule, PAGE_ID, &lookup_page).unwrap();
    let append_auto = parse_with(&append_rule, PAGE_ID, &lookup_page).unwrap();
    let comment_auto = parse_with(&comment_rule, PAGE_ID, &lookup_page).unwrap();
    let like_analysis = analyze(&like_auto).unwrap();
    let append_analysis = analyze(&append_auto).unwrap();
    let comment_analysis = analyze(&comment_auto).unwrap();

    // `like_added` + `append` writes status -> append watches status, like watches likes: NO cycle on comments!
    assert!(
        like_analysis
            .watches
            .iter()
            .all(|loc| loc.property == "likes")
    );
    assert!(
        !append_analysis
            .writes
            .iter()
            .any(|w| like_analysis.watches.contains(w))
    );
    // Whereas `comment_added` watches `members_location`, which DOES intersect `append` writes!
    assert!(
        append_analysis
            .writes
            .iter()
            .any(|w| comment_analysis.watches.contains(w))
    );

    // `property_value_at_path` rejects `.value` traversal through non-`dict` typed property wrappers.
    let props = json!({
        "due": { "type": "date", "value": "2026-12-20" },
        "meta": {
            "type": "dict",
            "value": {
                "cutoff": { "type": "date", "value": "2026-12-22" }
            }
        }
    });
    let props_map = props.as_object().unwrap();
    assert!(
        crate::poll_deadline::property_value_at_path(props_map, "due.value").is_none(),
        "must not traverse into non-dict typed property wrapper"
    );
    assert_eq!(
        resolve_poll_deadline_from_properties(props_map, "meta.cutoff"),
        parse_poll_deadline_ms("2026-12-22")
    );

    // Non-block property chip with `.deadline` is rejected even when its env type is `Type::Any`.
    let mut env = Env::new();
    let prop_var = value_name(&ValueNode {
        doc: PAGE_ID.to_owned(),
        at: ValueAt::Property {
            property: PROP_STATUS_ID.to_owned(),
        },
        of: None,
    });
    env.insert(prop_var, Type::Any);
    let bad_prop_deadline = Expression::Code(vec![
        Piece::Value(ValueNode {
            doc: PAGE_ID.to_owned(),
            at: ValueAt::Property {
                property: PROP_STATUS_ID.to_owned(),
            },
            of: None,
        }),
        Piece::Text(".deadline".to_owned()),
    ]);
    let checked = check_header(
        &bad_prop_deadline,
        HeaderContext {
            env: &env,
            page: PAGE_ID,
            now: 0,
            plugins: None,
            lenient_plugins: false,
        },
    );
    assert!(checked.header.is_none());
}
