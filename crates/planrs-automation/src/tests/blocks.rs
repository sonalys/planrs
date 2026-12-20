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
    Fired, Location, Lookup, Members, Outcome, PollDeadlineSource, TraceTriggerKind, Trigger,
    analyze, analyze_with, comment_body_plain_text, comments_handle, conflicts, fired_in,
    format_poll_deadline_utc, parse_poll_deadline_ms, parse_poll_deadline_source, parse_with,
    poll_field_handle, poll_handle, recurring_handle, recurring_task_field_handle,
    recurring_task_handle, resolve_poll_deadline_from_properties, run_in_traced, trigger_kind_for,
};

const PAGE_ID: &str = "11111111-1111-4111-8111-111111111111";
const COMMENTS_ID: &str = "22222222-2222-4222-8222-222222222222";
const POLL_ID: &str = "33333333-3333-4333-8333-333333333333";
const CHECKLIST_ID: &str = "88888888-8888-4888-8888-888888888888";
const ENTRY_ID: &str = "99999999-9999-4999-8999-999999999999";
const RECURRING_ID: &str = "66666666-6666-4666-8666-666666666666";
const RECURRING_TASK_ID: &str = "77777777-7777-4777-8777-777777777777";
const PROP_STATUS_ID: &str = "55555555-5555-4555-8555-555555555555";
const PROP_TRIGGER_ID: &str = "56565656-5656-4565-8565-565656565656";
const OTHER_PAGE_ID: &str = "44444444-4444-4444-8444-444444444444";
const USER_ALICE: &str = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const USER_BOB: &str = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const USER_CAROL: &str = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

fn prop_xml(prop_id: &str) -> String {
    format!(r#"<value doc="{PAGE_ID}" property="{prop_id}"/>"#)
}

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
        ValueAt::Block { block } if block == CHECKLIST_ID => {
            Lookup::Found(crate::checklist_handle(CHECKLIST_ID))
        }
        ValueAt::Field { block, field } if block == ENTRY_ID => {
            crate::entry_field_handle(ENTRY_ID, field).map_or(Lookup::Gone, Lookup::Found)
        }
        ValueAt::Block { block } if block == POLL_ID => {
            Lookup::Found(poll_handle(POLL_ID, Some("Lunch?")))
        }
        ValueAt::Field { block, field } if block == POLL_ID => {
            poll_field_handle(POLL_ID, field, Some("Lunch?")).map_or(Lookup::Gone, Lookup::Found)
        }
        ValueAt::Block { block } if block == RECURRING_ID => {
            Lookup::Found(recurring_handle(RECURRING_ID, Some("Cat Care")))
        }
        ValueAt::Block { block } if block == RECURRING_TASK_ID => Lookup::Found(
            recurring_task_handle(RECURRING_TASK_ID, Some("Clean cat bowl")),
        ),
        ValueAt::Field { block, field } if block == RECURRING_TASK_ID => {
            recurring_task_field_handle(RECURRING_TASK_ID, field, Some("Clean cat bowl"))
                .map_or(Lookup::Gone, Lookup::Found)
        }
        ValueAt::Property { property } if property == PROP_STATUS_ID => {
            Lookup::Found(crate::property_handle(
                "status",
                None,
                &json!({ "type": "string", "value": "open" }),
            ))
        }
        ValueAt::Property { property } if property == PROP_TRIGGER_ID => {
            Lookup::Found(crate::property_handle(
                "trigger_flag",
                None,
                &json!({ "type": "string", "value": "idle" }),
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
#[test]
fn poll_deadline_parser_matches_utc_expiry_rules() {
    let dec20 = parse_poll_deadline_ms("2026-12-20").unwrap();
    assert_eq!(
        format_poll_deadline_utc(dec20).as_deref(),
        Some("2026-12-21T00:00:00.000Z")
    );
    let leap = parse_poll_deadline_ms("2024-02-29").unwrap();
    assert_eq!(
        format_poll_deadline_utc(leap).as_deref(),
        Some("2024-03-01T00:00:00.000Z")
    );
    assert_eq!(parse_poll_deadline_ms("2026-02-29"), None);
    assert_eq!(parse_poll_deadline_ms("2026-02-30"), None);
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
    let naive_t = parse_poll_deadline_ms("2026-12-20T15:30").unwrap();
    let naive_space = parse_poll_deadline_ms("2026-12-20 15:30:00").unwrap();
    assert_eq!(naive_t, naive_space);
    assert_eq!(
        format_poll_deadline_utc(naive_t).as_deref(),
        Some("2026-12-20T15:30:00.000Z")
    );
    assert_eq!(parse_poll_deadline_ms(""), None);
    assert_eq!(parse_poll_deadline_ms("2026-12-20T25:00:00Z"), None);
    assert_eq!(parse_poll_deadline_ms("not a date"), None);
}
#[test]
fn poll_deadline_source_precedence_and_nested_property_resolution() {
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
#[test]
fn comment_body_plain_text_strips_html_and_decodes_entities() {
    assert_eq!(comment_body_plain_text("  Hello world  "), "Hello world");
    assert_eq!(
        comment_body_plain_text("<p>Hello <b>Alice &amp; Bob</b> &lt;3&gt;</p>"),
        "Hello Alice & Bob <3>"
    );
    assert_eq!(comment_body_plain_text("a <b and c > d"), "a <b and c > d");
    assert_eq!(
        comment_body_plain_text("<p>a <b and c > d</p>"),
        "a <b and c > d"
    );
    assert_eq!(
        comment_body_plain_text("<!-- hidden --><span class=\"m\">hi</span><br/>there"),
        "hithere"
    );
    let repeated_unclosed = "<!--".repeat(10_000);
    assert_eq!(
        comment_body_plain_text(&repeated_unclosed),
        repeated_unclosed
    );
    assert_eq!(
        comment_body_plain_text(&format!("<!-- ok -->{repeated_unclosed}")),
        repeated_unclosed
    );
}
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
    assert!(!conflicts("a1", &automation, &[]).is_empty());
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
    let empty_members = Members::from([(c_handle, vec![])]);
    assert_eq!(
        fired_in(&automation, &stored, &previous, &empty_members, &members),
        None
    );
}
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
    assert!(analysis.trigger_subscriptions.iter().any(|sub| {
        sub.target_owner_kind == crate::TriggerOwnerKind::Block
            && sub.target_owner_id == POLL_ID
            && sub.trigger_kind == "poll.deadline"
    }));

    let mut stored = BTreeMap::new();
    insert_poll_stored(
        &mut stored,
        false,
        Some("2026-12-21T00:00:00.000Z"),
        json!([{ "id": "opt1", "label": "Pizza", "votes": [USER_ALICE], "vote_count": 1 }]),
    );
    let fired = Fired::BlockTrigger {
        handle: None,
        fired: Box::new(crate::FiredTriggerPayload {
            trigger_kind: "poll.deadline".to_owned(),
            owner_kind: crate::TriggerOwnerKind::Block,
            owner_id: POLL_ID.to_owned(),
            parent_block_id: None,
            slot_key: String::new(),
            occurrence_key: Some("deadline:1797811200000".to_owned()),
            fired_at_ms: Some(1_797_811_200_000),
            payload: json!({
                "kind": "deadline",
                "block_id": POLL_ID,
                "question": "Lunch?",
                "closed": false,
                "deadline": "2026-12-21T00:00:00.000Z",
                "total_votes": 1,
                "voter_count": 1,
                "voters": [USER_ALICE],
                "options": [{ "id": "opt1", "label": "Pizza", "votes": [USER_ALICE], "vote_count": 1 }],
            }),
            notification: None,
        }),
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
        Some([Event::BlockTrigger { trigger_kind, .. }]) if trigger_kind == "poll.deadline"
    ));
    assert!(matches!(
        auto.when.iter().find(|t| matches!(t, Trigger::BlockTrigger { trigger_kind, .. } if trigger_kind == "poll.deadline")),
        Some(Trigger::BlockTrigger { block, .. }) if block == POLL_ID
    ));
    assert!(matches!(
        auto.when
            .iter()
            .find(|t| matches!(t, Trigger::BlockTrigger { trigger_kind, .. } if trigger_kind == "poll.closed")),
        Some(Trigger::BlockTrigger { .. })
    ));
    let _ = field_xml(POLL_ID, "closed");
}
#[test]
fn comments_reaction_events_do_not_conflict_with_append_and_property_path_guards() {
    let comments_node = block_xml(COMMENTS_ID);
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
    assert!(
        append_analysis
            .writes
            .iter()
            .any(|w| comment_analysis.watches.contains(w))
    );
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
fn recurring_task_member(task_id: &str) -> BTreeMap<String, crate::Slot> {
    let crate::Handle::List { fields, .. } = recurring_handle(RECURRING_ID, Some("Cat Care"))
    else {
        unreachable!()
    };
    fields
        .into_iter()
        .map(|(k, mut slot)| {
            slot.block = Some(task_id.to_owned());
            (k, slot)
        })
        .collect()
}
#[expect(
    clippy::too_many_arguments,
    reason = "concise test fixture helper for recurring task fields"
)]
fn insert_recurring_task_stored(
    stored: &mut BTreeMap<Location, Value>,
    task_id: &str,
    title: &str,
    completed_count: i64,
    assignee: &str,
    next_assignee: &str,
    last_completed_by: &str,
    last_completed_at: &str,
    due_at: &str,
    status: &str,
) {
    let mut put = |field: &str, val: Value| {
        stored.insert(Location::field(task_id.to_owned(), field.to_owned()), val);
    };
    put("_task_id", json!(task_id));
    put("_recurring_block_id", json!(RECURRING_ID));
    put("title", json!(title));
    put("status", json!(status));
    put("assignee", json!(assignee));
    put("next_assignee", json!(next_assignee));
    put("due_at", json!(due_at));
    put("completed_count", json!(completed_count));
    put("last_completed_by", json!(last_completed_by));
    put("last_completed_at", json!(last_completed_at));
    put("schedule", json!({ "every_minutes": 60 }));
    put("schedule_mode", json!("fixed"));
    put("rotation_mode", json!("rotate"));
    put("pool_mode", json!("include"));
    put("assignees", json!([USER_ALICE, USER_BOB]));
    put("rotate_after", json!(1));
    put(
        "history",
        if completed_count > 0 {
            json!([{
                "id": "comp-1",
                "count": completed_count,
                "completed_by": last_completed_by,
                "completed_at": last_completed_at,
                "scheduled_for": "",
                "conflict_count": 0,
            }])
        } else {
            json!([])
        },
    );
}
#[test]
fn recurring_task_completed_fires_on_list_and_individual_task_with_typed_payload() {
    let recurring_node = block_xml(RECURRING_ID);
    let task_node = block_xml(RECURRING_TASK_ID);
    let list_auto_json = json!({
        "name": "Log recurring completion",
        "rules": [{
            "on": format!(r#"<expression v="1">{recurring_node}.task_completed</expression>"#),
            "then": [{
                "kind": "set",
                "target": { "value": { "doc": PAGE_ID, "property": PROP_STATUS_ID } },
                "value": r#"<expression v="1">trigger.task_title + ":" + trigger.completed_by + ":" + trigger.was_assigned_to + ":" + trigger.assignee + ":" + to_string(trigger.count)</expression>"#
            }]
        }]
    });
    let list_auto = parse_with(&list_auto_json, PAGE_ID, &lookup_page).unwrap();
    let list_analysis = analyze(&list_auto).unwrap();
    assert!(list_analysis.runs_offline);
    assert!(!list_analysis.needs_server);

    let list_var = value_name(&ValueNode {
        doc: PAGE_ID.to_owned(),
        at: ValueAt::Block {
            block: RECURRING_ID.to_owned(),
        },
        of: None,
    });
    let mut members = Members::new();
    members.insert(list_var, vec![recurring_task_member(RECURRING_TASK_ID)]);
    let before = members.clone();

    let mut stored = BTreeMap::new();
    insert_recurring_task_stored(
        &mut stored,
        RECURRING_TASK_ID,
        "Clean cat bowl",
        1,
        USER_BOB,
        USER_ALICE,
        USER_ALICE,
        "2026-12-15T09:05:00.000Z",
        "2026-12-17T09:00:00.000Z",
        "done",
    );
    let mut previous = BTreeMap::new();
    previous.insert(
        Location::field(RECURRING_TASK_ID.to_owned(), "completed_count".to_owned()),
        Some(json!(0)),
    );
    previous.insert(
        Location::field(RECURRING_TASK_ID.to_owned(), "assignee".to_owned()),
        Some(json!(USER_ALICE)),
    );

    let fired = fired_in(&list_auto, &stored, &previous, &members, &before).unwrap();
    let traced = run_in_traced(
        &list_auto,
        &stored,
        &previous,
        &members,
        &before,
        &fired,
        1_797_325_500_000,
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
        Some(json!({
            "type": "string",
            "value": format!("Clean cat bowl:{USER_ALICE}:{USER_ALICE}:{USER_BOB}:1")
        }))
    );

    let mut undo_prev = BTreeMap::new();
    undo_prev.insert(
        Location::field(RECURRING_TASK_ID.to_owned(), "completed_count".to_owned()),
        Some(json!(2)),
    );
    assert!(fired_in(&list_auto, &stored, &undo_prev, &members, &before).is_none());

    let single_auto_json = json!({
        "name": "Watch single recurring task",
        "rules": [{
            "on": format!(r#"<expression v="1">{task_node}.task_completed</expression>"#),
            "then": [{
                "kind": "set",
                "target": { "value": { "doc": PAGE_ID, "property": PROP_STATUS_ID } },
                "value": r#"<expression v="1">trigger.completed_by + "->" + trigger.assignee</expression>"#
            }]
        }]
    });
    let single_auto = parse_with(&single_auto_json, PAGE_ID, &lookup_page).unwrap();
    let single_fired = fired_in(
        &single_auto,
        &stored,
        &previous,
        &Members::new(),
        &Members::new(),
    )
    .unwrap();
    let single_traced = run_in_traced(
        &single_auto,
        &stored,
        &previous,
        &Members::new(),
        &Members::new(),
        &single_fired,
        1_797_325_500_000,
        None,
        None,
    )
    .unwrap();
    let Outcome::Rules { writes, .. } = single_traced.outcome else {
        panic!("expected rules outcome");
    };
    assert_eq!(
        writes[0].value,
        Some(json!({
            "type": "string",
            "value": format!("{USER_ALICE}->{USER_BOB}")
        }))
    );
}
#[test]
fn recurring_task_due_runs_on_server_and_rejects_writes_to_recurring_fields() {
    let task_node = block_xml(RECURRING_TASK_ID);
    let due_auto_json = json!({
        "name": "Remind assignee",
        "rules": [{
            "on": format!(r#"<expression v="1">{task_node}.task_due</expression>"#),
            "then": [{
                "kind": "set",
                "target": { "value": { "doc": PAGE_ID, "property": PROP_STATUS_ID } },
                "value": r#"<expression v="1">trigger.task_title + ":" + trigger.assignee + ":" + trigger.due_at</expression>"#
            }]
        }]
    });
    let auto = parse_with(&due_auto_json, PAGE_ID, &lookup_page).unwrap();
    let analysis = analyze(&auto).unwrap();
    assert!(analysis.needs_server);
    assert!(!analysis.runs_offline);
    assert!(analysis.trigger_subscriptions.iter().any(|sub| {
        sub.target_owner_kind == crate::TriggerOwnerKind::Block
            && sub.target_owner_id == RECURRING_TASK_ID
            && sub.trigger_kind == "recurring.task_due"
    }));

    let fired = Fired::BlockTrigger {
        handle: None,
        fired: Box::new(crate::FiredTriggerPayload {
            trigger_kind: "recurring.task_due".to_owned(),
            owner_kind: crate::TriggerOwnerKind::Block,
            owner_id: RECURRING_TASK_ID.to_owned(),
            parent_block_id: Some(RECURRING_ID.to_owned()),
            slot_key: String::new(),
            occurrence_key: Some("count:1@1797498000000".to_owned()),
            fired_at_ms: Some(1_797_498_000_000),
            payload: json!({
                "kind": "task_due",
                "block_id": RECURRING_ID,
                "task_id": RECURRING_TASK_ID,
                "task_title": "Clean cat bowl",
                "assignee": USER_ALICE,
                "next_assignee": USER_BOB,
                "due_at": "2026-12-17T09:00:00.000Z",
                "status": "due",
                "completed_count": 0,
                "last_completed_by": "",
                "last_completed_at": "",
            }),
            notification: None,
        }),
    };
    assert_eq!(
        trigger_kind_for(&auto, &fired),
        TraceTriggerKind::RecurringDue
    );
    let traced = run_in_traced(
        &auto,
        &BTreeMap::new(),
        &BTreeMap::new(),
        &Members::new(),
        &Members::new(),
        &fired,
        1_797_498_000_000,
        None,
        None,
    )
    .unwrap();
    let Outcome::Rules { writes, .. } = traced.outcome else {
        panic!("expected rules outcome");
    };
    assert_eq!(
        writes[0].value,
        Some(json!({
            "type": "string",
            "value": format!("Clean cat bowl:{USER_ALICE}:2026-12-17T09:00:00.000Z")
        }))
    );

    let read_only_field = json!({
        "name": "Try write recurring assignee",
        "rules": [{
            "on": format!(r#"<expression v="1">{}.changed</expression>"#, field_xml(RECURRING_TASK_ID, "assignee")),
            "then": [{
                "kind": "set",
                "target": { "value": { "doc": PAGE_ID, "block": RECURRING_TASK_ID, "field": "assignee" } },
                "value": format!(r#"<expression v="1"><user id="{USER_BOB}"/></expression>"#)
            }]
        }]
    });
    let ro_auto = parse_with(&read_only_field, PAGE_ID, &lookup_page).unwrap();
    let problems = analyze(&ro_auto).unwrap_err();
    assert!(
        problems.iter().any(|p| p.message.contains("read-only")),
        "{problems:?}"
    );
}
#[test]
fn recurring_task_history_append_and_edit_actions_check_and_run() {
    let recurring_node = block_xml(RECURRING_ID);
    let history_field = field_xml(RECURRING_TASK_ID, "history");
    let status_prop = prop_xml(PROP_STATUS_ID);

    let history_auto_json = json!({
        "name": "Read task history",
        "rules": [{
            "on": format!(r#"<expression v="1">{recurring_node}.task_completed</expression>"#),
            "then": [{
                "kind": "set",
                "target": { "value": { "doc": PAGE_ID, "property": PROP_STATUS_ID } },
                "value": format!(r#"<expression v="1">to_string(len(trigger.history)) + ":" + to_string(len({history_field})) + ":" + trigger.history[0]["completed_by"]</expression>"#)
            }]
        }]
    });
    let history_auto = parse_with(&history_auto_json, PAGE_ID, &lookup_page).unwrap();
    analyze(&history_auto).unwrap();

    let list_var = value_name(&ValueNode {
        doc: PAGE_ID.to_owned(),
        at: ValueAt::Block {
            block: RECURRING_ID.to_owned(),
        },
        of: None,
    });
    let mut members = Members::new();
    members.insert(list_var, vec![recurring_task_member(RECURRING_TASK_ID)]);
    let before = members.clone();
    let mut stored = BTreeMap::new();
    insert_recurring_task_stored(
        &mut stored,
        RECURRING_TASK_ID,
        "Clean cat bowl",
        1,
        USER_ALICE,
        USER_BOB,
        USER_ALICE,
        "2026-12-15T09:05:00.000Z",
        "2026-12-17T09:00:00.000Z",
        "done",
    );
    let mut previous = BTreeMap::new();
    previous.insert(
        Location::field(RECURRING_TASK_ID.to_owned(), "completed_count".to_owned()),
        Some(json!(0)),
    );
    let fired = fired_in(&history_auto, &stored, &previous, &members, &before).unwrap();
    let traced = run_in_traced(
        &history_auto,
        &stored,
        &previous,
        &members,
        &before,
        &fired,
        1_797_325_500_000,
        None,
        None,
    )
    .unwrap();
    let Outcome::Rules { writes, .. } = traced.outcome else {
        panic!("expected rules outcome");
    };
    assert_eq!(
        writes[0].value,
        Some(json!({ "type": "string", "value": format!("1:1:{USER_ALICE}") }))
    );

    let trigger_prop = prop_xml(PROP_TRIGGER_ID);
    let append_and_edit_json = json!({
        "name": "Add and edit recurring tasks",
        "rules": [{
            "on": format!(r#"<expression v="1">{trigger_prop}.changed</expression>"#),
            "then": [
                {
                    "kind": "append",
                    "target": { "value": { "doc": PAGE_ID, "block": RECURRING_ID } },
                    "value": format!(r#"<expression v="1">#{{ title: "Refill treats", schedule: "0 10 * * 1", schedule_mode: "after_completion", assignees: [<user id="{USER_ALICE}"/>, <user id="{USER_BOB}"/>], rotate_after: 2 }}</expression>"#)
                },
                {
                    "kind": "set",
                    "target": { "value": { "doc": PAGE_ID, "block": RECURRING_TASK_ID, "field": "title" } },
                    "value": r#"<expression v="1">"Clean cat bowls"</expression>"#
                },
                {
                    "kind": "set",
                    "target": { "value": { "doc": PAGE_ID, "block": RECURRING_TASK_ID, "field": "schedule" } },
                    "value": r#"<expression v="1">"0 8 * * 1,4"</expression>"#
                },
                {
                    "kind": "append",
                    "target": { "value": { "doc": PAGE_ID, "block": RECURRING_TASK_ID, "field": "assignees" } },
                    "value": format!(r#"<expression v="1"><user id="{USER_CAROL}"/></expression>"#)
                },
                {
                    "kind": "for_each",
                    "list": format!(r#"<expression v="1">{recurring_node}</expression>"#),
                    "item": "task",
                    "then": [{
                        "kind": "set",
                        "target": { "item": { "field": "rotate_after" } },
                        "value": r#"<expression v="1">3</expression>"#
                    }]
                }
            ]
        }]
    });
    let write_auto = parse_with(&append_and_edit_json, PAGE_ID, &lookup_page).unwrap();
    analyze(&write_auto).unwrap();
    let cascade = conflicts(
        "write_tasks",
        &write_auto,
        &[("history_reader".to_owned(), history_auto.clone())],
    );
    assert!(
        cascade.is_empty(),
        "adding/editing recurring tasks must not conflict with task_completed watcher: {cascade:?}"
    );
    let reverse_cascade = conflicts(
        "history_reader",
        &history_auto,
        &[("write_tasks".to_owned(), write_auto.clone())],
    );
    assert!(
        reverse_cascade.is_empty(),
        "task_completed watcher must not conflict with recurring task writer: {reverse_cascade:?}"
    );
    stored.insert(
        Location::property(None, "trigger_flag".to_owned()),
        json!({ "type": "string", "value": "go" }),
    );
    let mut status_prev = BTreeMap::new();
    status_prev.insert(
        Location::property(None, "trigger_flag".to_owned()),
        Some(json!({ "type": "string", "value": "idle" })),
    );
    let write_fired = fired_in(&write_auto, &stored, &status_prev, &members, &before).unwrap();
    let write_traced = run_in_traced(
        &write_auto,
        &stored,
        &status_prev,
        &members,
        &before,
        &write_fired,
        1_797_325_500_000,
        None,
        None,
    )
    .unwrap();
    let Outcome::Rules { writes, .. } = write_traced.outcome else {
        panic!("expected rules outcome");
    };
    assert_eq!(writes.len(), 5);
    assert!(writes.iter().any(|w| w.append_recurring_task
        && w.block.as_deref() == Some(RECURRING_ID)
        && w.value.as_ref().and_then(|v| v.get("title")) == Some(&json!("Refill treats"))
        && w.value.as_ref().and_then(|v| v.get("rotationMode")) == Some(&json!("rotate"))
        && w.value.as_ref().and_then(|v| v.get("rotateAfter")) == Some(&json!(2))));
    assert!(
        writes
            .iter()
            .any(|w| w.block.as_deref() == Some(RECURRING_TASK_ID)
                && w.property == "title"
                && w.value == Some(json!("Clean cat bowls")))
    );
    assert!(
        writes
            .iter()
            .any(|w| w.block.as_deref() == Some(RECURRING_TASK_ID)
                && w.property == "schedule"
                && w.value == Some(json!({ "cron": "0 8 * * 1,4", "time_zone": "UTC" })))
    );
    assert!(
        writes
            .iter()
            .any(|w| w.block.as_deref() == Some(RECURRING_TASK_ID)
                && w.property == "assignees"
                && w.value == Some(json!([USER_ALICE, USER_BOB, USER_CAROL])))
    );
    assert!(
        writes
            .iter()
            .any(|w| w.block.as_deref() == Some(RECURRING_TASK_ID)
                && w.property == "rotate_after"
                && w.value == Some(json!(3)))
    );

    let bad_replace = json!({
        "name": "Reject wholesale recurring replace",
        "rules": [{
            "on": format!(r#"<expression v="1">{status_prop}.changed</expression>"#),
            "then": [{
                "kind": "set",
                "target": { "value": { "doc": PAGE_ID, "block": RECURRING_ID } },
                "value": r#"<expression v="1">[]</expression>"#
            }]
        }]
    });
    let bad_auto = parse_with(&bad_replace, PAGE_ID, &lookup_page).unwrap();
    let problems = analyze(&bad_auto).unwrap_err();
    assert!(
        problems
            .iter()
            .any(|p| p.message.contains("Add item (append)")),
        "{problems:?}"
    );

    let bad_history_write = json!({
        "name": "Reject history write",
        "rules": [{
            "on": format!(r#"<expression v="1">{status_prop}.changed</expression>"#),
            "then": [{
                "kind": "set",
                "target": { "value": { "doc": PAGE_ID, "block": RECURRING_TASK_ID, "field": "history" } },
                "value": r#"<expression v="1">[]</expression>"#
            }]
        }]
    });
    let bad_hist_auto = parse_with(&bad_history_write, PAGE_ID, &lookup_page).unwrap();
    let hist_problems = analyze(&bad_hist_auto).unwrap_err();
    assert!(
        hist_problems
            .iter()
            .any(|p| p.message.contains("read-only")),
        "{hist_problems:?}"
    );
}

#[test]
fn string_templates_resolve_users_to_references_or_usernames() {
    let recurring_node = block_xml(RECURRING_ID);
    let comments_node = block_xml(COMMENTS_ID);
    let checklist_node = block_xml(CHECKLIST_ID);
    let entry_label_node = field_xml(ENTRY_ID, "label");
    let def = json!({
        "name": "Log completion everywhere",
        "rules": [{
            "on": format!(r#"<expression v="1">{recurring_node}.task_completed</expression>"#),
            "then": [
                {
                    "kind": "let",
                    "as": "_msg",
                    "value": r#"<expression v="1"><template>Done &lt;ok&gt; by <code>trigger.completed_by</code> -&gt; <code>trigger.next_assignee</code></template></expression>"#
                },
                {
                    "kind": "set",
                    "target": { "value": { "doc": PAGE_ID, "property": PROP_STATUS_ID } },
                    "value": r#"<expression v="1">_msg + " (" + to_string(length(_msg)) + ":" + to_string(contains(_msg, "alice")) + ")"</expression>"#
                },
                {
                    "kind": "set",
                    "target": { "value": { "doc": PAGE_ID, "property": PROP_TRIGGER_ID } },
                    "value": r#"<expression v="1">_msg</expression>"#
                },
                {
                    "kind": "append",
                    "target": { "value": { "doc": PAGE_ID, "block": COMMENTS_ID } },
                    "value": r#"<expression v="1">_msg</expression>"#
                },
                {
                    "kind": "append",
                    "target": { "value": { "doc": PAGE_ID, "block": CHECKLIST_ID } },
                    "value": r#"<expression v="1">#{ label: _msg, checked: false }</expression>"#
                },
                {
                    "kind": "set",
                    "target": { "value": { "doc": PAGE_ID, "block": ENTRY_ID, "field": "label" } },
                    "value": r#"<expression v="1">_msg</expression>"#
                }
            ]
        }]
    });
    let _ = (comments_node, checklist_node, entry_label_node);
    let automation = parse_with(&def, PAGE_ID, &lookup_page).unwrap();
    analyze(&automation).unwrap();

    let list_var = value_name(&ValueNode {
        doc: PAGE_ID.to_owned(),
        at: ValueAt::Block {
            block: RECURRING_ID.to_owned(),
        },
        of: None,
    });
    let mut members = Members::new();
    members.insert(list_var, vec![recurring_task_member(RECURRING_TASK_ID)]);
    let before = members.clone();
    let mut stored = BTreeMap::new();
    insert_recurring_task_stored(
        &mut stored,
        RECURRING_TASK_ID,
        "Clean cat bowl",
        1,
        USER_ALICE,
        USER_BOB,
        USER_ALICE,
        "2026-12-15T09:05:00.000Z",
        "2026-12-17T09:00:00.000Z",
        "done",
    );
    let mut previous = BTreeMap::new();
    previous.insert(
        Location::field(RECURRING_TASK_ID.to_owned(), "completed_count".to_owned()),
        Some(json!(0)),
    );
    let fired = fired_in(&automation, &stored, &previous, &members, &before).unwrap();
    let users = BTreeMap::from([
        (USER_ALICE.to_owned(), "alice".to_owned()),
        (USER_BOB.to_owned(), "bob".to_owned()),
    ]);
    let traced = crate::with_user_names(&users, || {
        run_in_traced(
            &automation,
            &stored,
            &previous,
            &members,
            &before,
            &fired,
            1_797_325_500_000,
            None,
            None,
        )
    })
    .unwrap();
    let Outcome::Rules { writes, .. } = traced.outcome else {
        panic!("expected rules outcome");
    };
    let expected_plain = "Done <ok> by alice -> bob";
    let status_write = writes
        .iter()
        .find(|w| w.block.is_none() && w.property == "status")
        .unwrap();
    assert_eq!(
        status_write.value,
        Some(json!({
            "type": "string",
            "value": format!("{expected_plain} ({}:true)", expected_plain.chars().count())
        }))
    );
    let plain_write = writes
        .iter()
        .find(|w| w.block.is_none() && w.property == "trigger_flag")
        .unwrap();
    assert_eq!(
        plain_write.value,
        Some(json!({ "type": "string", "value": expected_plain }))
    );
    let comment_write = writes.iter().find(|w| w.append_comment).unwrap();
    assert_eq!(
        comment_write.value,
        Some(json!({
            "body": format!(
                r#"<p>Done &lt;ok&gt; by <span class="user-mention" data-user-id="{USER_ALICE}">@alice</span> -&gt; <span class="user-mention" data-user-id="{USER_BOB}">@bob</span></p>"#
            )
        }))
    );
    let checklist_write = writes.iter().find(|w| w.append_entry).unwrap();
    let entry_label = checklist_write.value.as_ref().unwrap()["label"]
        .as_str()
        .unwrap();
    assert!(entry_label.starts_with("<rich-text "), "{entry_label}");
    assert!(
        entry_label.contains(&format!(r#"user="{USER_ALICE}""#)),
        "{entry_label}"
    );
    assert!(
        entry_label.contains(&format!(r#"user="{USER_BOB}""#)),
        "{entry_label}"
    );
    assert!(entry_label.contains(r#"label="alice""#), "{entry_label}");
    assert!(entry_label.contains(r#"label="bob""#), "{entry_label}");
    let entry_slot_write = writes
        .iter()
        .find(|w| w.block.as_deref() == Some(ENTRY_ID) && w.property == "label")
        .unwrap();
    assert_eq!(entry_slot_write.value, Some(json!(entry_label)));

    stored.insert(
        Location::field(RECURRING_TASK_ID.to_owned(), "next_assignee".to_owned()),
        Value::Null,
    );
    let fallback_traced = crate::with_user_names(&BTreeMap::new(), || {
        run_in_traced(
            &automation,
            &stored,
            &previous,
            &members,
            &before,
            &fired,
            1_797_325_500_000,
            None,
            None,
        )
    })
    .unwrap();
    let Outcome::Rules {
        writes: fallback_writes,
        ..
    } = fallback_traced.outcome
    else {
        panic!("expected rules outcome");
    };
    let fallback_plain = fallback_writes
        .iter()
        .find(|w| w.block.is_none() && w.property == "trigger_flag")
        .unwrap();
    assert_eq!(
        fallback_plain.value,
        Some(json!({ "type": "string", "value": format!("Done <ok> by {USER_ALICE} -> ") }))
    );
    let fallback_comment = fallback_writes.iter().find(|w| w.append_comment).unwrap();
    assert_eq!(
        fallback_comment.value,
        Some(json!({
            "body": format!(
                r#"<p>Done &lt;ok&gt; by <span class="user-mention" data-user-id="{USER_ALICE}">@{USER_ALICE}</span> -&gt;</p>"#
            )
        }))
    );
}
