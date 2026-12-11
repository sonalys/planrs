use std::cell::Cell;
use std::collections::BTreeMap;

use planrs_richtext::expression::{NotUnderstood, ValueAt, ValueNode};
use serde_json::{Value, json};

use crate::plugins::{NOTES_ID, PluginAnswers, WEATHER_ID, fixture};
use crate::*;

const PAGE: &str = "11111111-1111-4111-8111-111111111111";
const P_TITLE: &str = "0190a000-0000-7000-8000-00000000b001";
const P_OUT: &str = "0190a000-0000-7000-8000-00000000b002";
const P_COPY: &str = "0190a000-0000-7000-8000-00000000b003";
const P_A: &str = "0190a000-0000-7000-8000-00000000b004";
const P_B: &str = "0190a000-0000-7000-8000-00000000b005";
const P_COUNT: &str = "0190a000-0000-7000-8000-00000000b006";
const P_FLAG: &str = "0190a000-0000-7000-8000-00000000b007";
const P_PLACE: &str = "0190a000-0000-7000-8000-00000000b008";
const P_SUMMARY: &str = "0190a000-0000-7000-8000-00000000b009";

fn prop_xml(id: &str) -> String {
    format!(r#"<value doc="{PAGE}" property="{id}"/>"#)
}

fn code_xml(inner: &str) -> String {
    format!(r#"<expression v="1">{inner}</expression>"#)
}

fn target_prop(id: &str) -> Value {
    json!({ "value": { "doc": PAGE, "property": id } })
}

fn lookup_props<'a>(
    props: &'a BTreeMap<&'a str, (&'a str, Value)>,
) -> impl Fn(&ValueNode) -> Lookup + 'a {
    move |node| {
        if node.doc != PAGE {
            return Lookup::Gone;
        }
        let ValueAt::Property { property } = &node.at else {
            return Lookup::Gone;
        };
        props
            .get(property.as_str())
            .map_or(Lookup::Gone, |(name, stored)| {
                Lookup::Found(property_handle(name, None, stored))
            })
    }
}

fn stored_map(props: &BTreeMap<&str, (&str, Value)>) -> BTreeMap<Location, Value> {
    props
        .values()
        .map(|(name, v)| (Location::property(None, (*name).to_owned()), v.clone()))
        .collect()
}

// FR-AUTO-289: RuleAction::Let executes pure transforms once, hides `_nX` from
// Rhai listings, labels inputs/errors without leaking `_nX`, and rejects commands.
#[test]
fn let_binding_traces_cleanly_and_inlines_in_listing() {
    let props = BTreeMap::from([
        (
            P_TITLE,
            ("Title", json!({ "type": "string", "value": "hello" })),
        ),
        (P_OUT, ("Out", json!({ "type": "string", "value": "" }))),
        (P_COPY, ("Copy", json!({ "type": "string", "value": "" }))),
    ]);
    let raw = json!({
        "name": "Uppercase fan-out",
        "rules": [{
            "on": code_xml(&format!("{}.changed", prop_xml(P_TITLE))),
            "trigger_nodes": [{ "node_id": "t1", "label": "Title changed" }],
            "then": [
                {
                    "kind": "let",
                    "as": "_n2",
                    "value": code_xml(&format!("{}.to_upper()", prop_xml(P_TITLE))),
                    "trace": { "node_id": "n2", "kind": "transform", "label": "Uppercase" }
                },
                {
                    "kind": "set",
                    "target": target_prop(P_OUT),
                    "value": code_xml("_n2"),
                    "trace": { "node_id": "n3", "label": "Write Out" }
                },
                {
                    "kind": "set",
                    "target": target_prop(P_COPY),
                    "value": code_xml("_n2 + \"!\""),
                    "trace": { "node_id": "n4", "label": "Write Copy" }
                }
            ]
        }]
    });
    let automation = parse_with(&raw, PAGE, &lookup_props(&props)).unwrap();
    analyze(&automation).unwrap();

    // User-visible Rhai listing omits `let _n2` and inlines the transform cleanly.
    let labels = labels_of(&automation);
    let rhai = listing_with(&automation, &labels);
    assert!(
        !rhai.contains("_n2"),
        "synthetic _n2 leaked into listing:\n{rhai}"
    );
    assert!(rhai.contains("#Out = #Title.to_upper();"), "{rhai}");
    assert!(
        rhai.contains("#Copy = #Title.to_upper() + \"!\";"),
        "{rhai}"
    );

    let stored = stored_map(&props);
    let previous = BTreeMap::from([(
        Location::property(None, "Title".to_owned()),
        Some(json!({ "type": "string", "value": "old" })),
    )]);
    let fired = fired(&automation, &stored, &previous).unwrap();

    let ticks = Cell::new(100_u64);
    let clock = || {
        let now = ticks.get();
        ticks.set(now + 25);
        now
    };
    let traced = run_in_traced(
        &automation,
        &stored,
        &previous,
        &Members::new(),
        &Members::new(),
        &fired,
        1_700_000_000_000,
        Some(&clock),
        Some(&labels),
    )
    .unwrap();

    assert!(traced.duration_us > 0);
    assert_eq!(traced.steps.len(), 4);
    assert_eq!(traced.steps[0].kind, TraceStepKind::Trigger);
    assert_eq!(traced.steps[0].node_id.as_deref(), Some("t1"));
    assert_eq!(traced.steps[1].kind, TraceStepKind::Transform);
    assert_eq!(traced.steps[1].node_id.as_deref(), Some("n2"));
    assert_eq!(traced.steps[1].label, "Uppercase");
    assert_eq!(traced.steps[1].output, Some(json!("HELLO")));
    assert_eq!(traced.steps[2].kind, TraceStepKind::Set);
    assert_eq!(traced.steps[2].node_id.as_deref(), Some("n3"));
    assert_eq!(
        traced.steps[2].input,
        Some(json!({ "Uppercase": "HELLO" })),
        "downstream step input should label _n2 as Uppercase"
    );
    assert_eq!(traced.steps[3].node_id.as_deref(), Some("n4"));
    assert_eq!(traced.steps[3].input, Some(json!({ "Uppercase": "HELLO" })));
}

// FR-AUTO-289: Formula mode supports RuleAction::Let and catches transitive
// read-after-write conflicts through Let bindings.
#[test]
fn formula_mode_supports_let_and_checks_transitive_reads() {
    let props = BTreeMap::from([
        (P_A, ("A", json!({ "type": "integer", "value": 4 }))),
        (P_B, ("B", json!({ "type": "integer", "value": 0 }))),
    ]);
    let ok_formula = json!({
        "name": "Double",
        "rules": [{
            "then": [
                {
                    "kind": "let",
                    "as": "_n1",
                    "value": code_xml(&format!("{} * 2", prop_xml(P_A))),
                    "trace": { "node_id": "n1", "kind": "transform", "label": "Multiply" }
                },
                {
                    "kind": "set",
                    "target": target_prop(P_B),
                    "value": code_xml("_n1 + 1"),
                    "trace": { "node_id": "n2" }
                }
            ]
        }]
    });
    let automation = parse_with(&ok_formula, PAGE, &lookup_props(&props)).unwrap();
    analyze(&automation).unwrap();
    let rhai = listing_with(&automation, &labels_of(&automation));
    assert!(rhai.contains("#B = (#A * 2) + 1;"), "{rhai}");

    let stored = stored_map(&props);
    let previous = BTreeMap::from([(
        Location::property(None, "A".to_owned()),
        Some(json!({ "type": "integer", "value": 1 })),
    )]);
    let fired = fired(&automation, &stored, &previous).unwrap();
    assert_eq!(
        trigger_kind_for(&automation, &fired),
        TraceTriggerKind::Formula
    );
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
    assert_eq!(status_for_outcome(&traced.outcome), TraceStatus::Ran);
    assert_eq!(traced.steps[1].output, Some(json!(8)));

    // Transitive cycle: Set B reads _n1 which reads A, while another Set writes A.
    let bad_formula = json!({
        "name": "Cyclic",
        "rules": [{
            "then": [
                {
                    "kind": "let",
                    "as": "_n1",
                    "value": code_xml(&format!("{} * 2", prop_xml(P_A)))
                },
                {
                    "kind": "set",
                    "target": target_prop(P_B),
                    "value": code_xml("_n1 + 1")
                },
                {
                    "kind": "set",
                    "target": target_prop(P_A),
                    "value": code_xml("10")
                }
            ]
        }]
    });
    let bad = parse_with(&bad_formula, PAGE, &lookup_props(&props)).unwrap();
    let errs = analyze(&bad).unwrap_err();
    assert!(
        errs.iter()
            .any(|p| p.message.contains("another assignment writes")),
        "{errs:?}"
    );
}

// FR-AUTO-289: Traced boolean ConditionExpr trees evaluate with strict
// short-circuiting, emit Condition + LogicGate steps, rewrite doc ids, and
// report unknown op variants as Newer (FR-AUTO-208).
#[test]
fn condition_expr_short_circuits_traces_and_rewrites() {
    let props = BTreeMap::from([
        (P_COUNT, ("Count", json!({ "type": "integer", "value": 0 }))),
        (
            P_FLAG,
            ("Flag", json!({ "type": "boolean", "value": true })),
        ),
        (P_OUT, ("Out", json!({ "type": "string", "value": "" }))),
    ]);
    // Second branch divides by zero (1 / Count) — strict short-circuit on AND
    // must NOT evaluate it when Count > 0 is false!
    let raw = json!({
        "name": "Guarded gate",
        "rules": [{
            "on": code_xml(&format!("{}.changed", prop_xml(P_COUNT))),
            "if": [{
                "op": "and",
                "node_id": "g1",
                "label": "Both hold",
                "items": [
                    {
                        "op": "leaf",
                        "node_id": "c1",
                        "label": "Positive count",
                        "expr": code_xml(&format!("{} &gt; 0", prop_xml(P_COUNT)))
                    },
                    {
                        "op": "leaf",
                        "node_id": "c2",
                        "label": "Safe divide",
                        "expr": code_xml(&format!("(10 / {}) &gt; 1", prop_xml(P_COUNT)))
                    }
                ]
            }],
            "then": [{
                "kind": "set",
                "target": target_prop(P_OUT),
                "value": code_xml("\"ok\""),
                "trace": { "node_id": "s1" }
            }]
        }]
    });
    let automation = parse_with(&raw, PAGE, &lookup_props(&props)).unwrap();
    analyze(&automation).unwrap();
    let rhai = listing_with(&automation, &labels_of(&automation));
    assert!(
        rhai.contains("if (#Count > 0) && ((10 / #Count) > 1)"),
        "{rhai}"
    );

    let stored = stored_map(&props);
    let previous = BTreeMap::from([(
        Location::property(None, "Count".to_owned()),
        Some(json!({ "type": "integer", "value": 2 })),
    )]);
    let fired = fired(&automation, &stored, &previous).unwrap();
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
    assert_eq!(status_for_outcome(&traced.outcome), TraceStatus::Skipped);
    // Only trigger, c1, and g1 ran; c2 was short-circuited and s1 was skipped.
    let node_ids: Vec<Option<&str>> = traced.steps.iter().map(|s| s.node_id.as_deref()).collect();
    assert_eq!(node_ids, vec![None, Some("c1"), Some("g1")]);
    assert_eq!(traced.steps[1].kind, TraceStepKind::Condition);
    assert_eq!(traced.steps[1].branch, Some(TraceBranch::False));
    assert_eq!(traced.steps[2].kind, TraceStepKind::LogicGate);
    assert_eq!(traced.steps[2].branch, Some(TraceBranch::False));
    assert_eq!(traced.steps[2].output, Some(json!(false)));

    // rewrite_ids updates doc IDs inside nested ConditionExpr trees.
    let copy_id = "22222222-2222-4222-8222-222222222222";
    let rewritten = rewrite_ids(
        &raw,
        &BTreeMap::from([(PAGE.to_owned(), copy_id.to_owned())]),
    );
    let rewritten_str = serde_json::to_string(&rewritten).unwrap();
    assert!(!rewritten_str.contains(PAGE), "{rewritten_str}");
    assert!(rewritten_str.contains(copy_id), "{rewritten_str}");

    // Unknown op variant reports NotUnderstood::Newer (FR-AUTO-208).
    let newer = json!({
        "name": "Future gate",
        "rules": [{
            "on": code_xml(&format!("{}.changed", prop_xml(P_COUNT))),
            "if": [{
                "op": "xor",
                "node_id": "g1",
                "items": []
            }],
            "then": [{
                "kind": "set",
                "target": target_prop(P_OUT),
                "value": code_xml("\"ok\"")
            }]
        }]
    });
    let err = unread(&newer).unwrap();
    assert_eq!(err.why, NotUnderstood::Newer);
}

// FR-AUTO-289: Multi-round NeedsCall discards partial traces on Needs and adds
// measured server plugin latencies into monotonic Gantt offsets on terminal round.
#[test]
fn multi_round_plugin_calls_account_server_latency_in_waterfall() {
    let catalog = fixture();
    let props = BTreeMap::from([
        (
            P_PLACE,
            (
                "Place",
                json!({ "type": "coordinates", "value": { "lat": 48.85, "lng": 2.35 } }),
            ),
        ),
        (
            P_SUMMARY,
            ("Summary", json!({ "type": "string", "value": "" })),
        ),
    ]);
    let raw = json!({
        "name": "Weather note",
        "rules": [{
            "on": code_xml("every(time.hour)"),
            "trigger_nodes": [{ "node_id": "t_sched", "label": "Every hour" }],
            "then": [
                {
                    "kind": "let",
                    "as": "_n_weather",
                    "value": code_xml(&format!(r#"<plugin id="{WEATHER_ID}"/>.current({})"#, prop_xml(P_PLACE))),
                    "trace": { "node_id": "n_weather", "kind": "plugin_query", "label": "Fetch weather" }
                },
                {
                    "kind": "call",
                    "as": "note",
                    "value": code_xml(&format!(r#"<plugin id="{NOTES_ID}"/>.add(_n_weather.summary)"#)),
                    "trace": { "node_id": "n_note", "label": "Add note" }
                },
                {
                    "kind": "set",
                    "target": target_prop(P_SUMMARY),
                    "value": code_xml("_n_weather.summary"),
                    "trace": { "node_id": "n_set", "label": "Save summary" }
                }
            ]
        }]
    });
    let automation = parse_with(&raw, PAGE, &lookup_props(&props)).unwrap();
    analyze_with(&automation, &catalog).unwrap();
    let stored = stored_map(&props);
    let previous = BTreeMap::new();

    // Round 1: Needs Weather.current — partial trace discarded!
    let mut answers = PluginAnswers::new();
    let r1 = run_answered_traced(
        &automation,
        &stored,
        &previous,
        &Members::new(),
        &Members::new(),
        &Fired::Schedule,
        1_700_000_000_000,
        Answers {
            catalog: &catalog,
            answers: &answers,
        },
        None,
        None,
    )
    .unwrap();
    let Round::Needs { call: c1, .. } = r1.round else {
        panic!("expected Needs for Weather.current");
    };
    assert!(
        r1.steps.is_empty(),
        "intermediate Needs round must emit no steps"
    );
    answers.insert_timed(
        c1,
        Ok(json!({
            "temperature": 21.5,
            "summary": "Sunny",
            "observed_at": 1_700_000_000_000_i64
        })),
        120_000,
    );

    // Round 2: Needs Notes.add — partial trace still discarded!
    let r2 = run_answered_traced(
        &automation,
        &stored,
        &previous,
        &Members::new(),
        &Members::new(),
        &Fired::Schedule,
        1_700_000_000_000,
        Answers {
            catalog: &catalog,
            answers: &answers,
        },
        None,
        None,
    )
    .unwrap();
    let Round::Needs { call: c2, .. } = r2.round else {
        panic!("expected Needs for Notes.add");
    };
    assert!(r2.steps.is_empty());
    answers.insert_timed(c2, Ok(json!({ "id": 42 })), 80_000);

    // Round 3: Terminal round — Gantt waterfall includes 120ms + 80ms plugin latencies!
    let ticks = Cell::new(0_u64);
    let clock = || {
        let v = ticks.get();
        ticks.set(v + 10);
        v
    };
    let r3 = run_answered_traced(
        &automation,
        &stored,
        &previous,
        &Members::new(),
        &Members::new(),
        &Fired::Schedule,
        1_700_000_000_000,
        Answers {
            catalog: &catalog,
            answers: &answers,
        },
        Some(&clock),
        None,
    )
    .unwrap();
    assert!(matches!(r3.round, Round::Done { .. }));
    assert_eq!(r3.steps.len(), 4);
    assert_eq!(r3.steps[1].kind, TraceStepKind::PluginQuery);
    assert_eq!(r3.steps[1].node_id.as_deref(), Some("n_weather"));
    assert!(r3.steps[1].duration_us >= 120_000);
    assert_eq!(
        r3.steps[1].input,
        Some(json!({ "at": { "lat": 48.85, "lng": 2.35 } }))
    );

    assert_eq!(r3.steps[2].kind, TraceStepKind::Call);
    assert_eq!(r3.steps[2].node_id.as_deref(), Some("n_note"));
    assert!(
        r3.steps[2].started_offset_us >= r3.steps[1].started_offset_us + r3.steps[1].duration_us,
        "step 2 must start after step 1 completes: {:?}",
        r3.steps
    );
    assert!(r3.steps[2].duration_us >= 80_000);
    assert_eq!(r3.steps[2].input, Some(json!({ "text": "Sunny" })));
    assert_eq!(r3.steps[2].output, Some(json!({ "id": 42 })));

    assert_eq!(r3.steps[3].kind, TraceStepKind::Set);
    assert!(
        r3.steps[3].started_offset_us >= r3.steps[2].started_offset_us + r3.steps[2].duration_us
    );
    assert!(r3.duration_us >= 200_000);
}

// FR-AUTO-289: Invoke helper branch traces Ran + AlreadyRan and combine errors
// attribute directly to the producing Set step's node_id.
#[test]
fn invoke_and_combine_failure_trace_attribution() {
    let props = BTreeMap::from([
        (
            P_FLAG,
            ("Flag", json!({ "type": "boolean", "value": true })),
        ),
        (P_COUNT, ("Count", json!({ "type": "integer", "value": 1 }))),
    ]);
    let raw = json!({
        "name": "Shared branch",
        "functions": [{
            "name": "branch_1",
            "then": [{
                "kind": "set",
                "target": target_prop(P_COUNT),
                "value": code_xml("42"),
                "trace": { "node_id": "n_set" }
            }]
        }],
        "rules": [{
            "on": code_xml(&format!("{}.changed", prop_xml(P_FLAG))),
            "then": [
                { "kind": "invoke", "function": "branch_1", "trace": { "node_id": "n_inv1", "label": "Shared" } },
                { "kind": "invoke", "function": "branch_1", "trace": { "node_id": "n_inv2", "label": "Shared again" } }
            ]
        }]
    });
    let automation = parse_with(&raw, PAGE, &lookup_props(&props)).unwrap();
    analyze(&automation).unwrap();
    let stored = stored_map(&props);
    let previous = BTreeMap::from([(
        Location::property(None, "Flag".to_owned()),
        Some(json!({ "type": "boolean", "value": false })),
    )]);
    let fired = fired(&automation, &stored, &previous).unwrap();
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
    let invokes: Vec<_> = traced
        .steps
        .iter()
        .filter(|s| s.kind == TraceStepKind::Invoke)
        .collect();
    assert_eq!(invokes.len(), 2);
    assert_eq!(invokes[0].branch, Some(TraceBranch::Ran));
    assert_eq!(invokes[1].branch, Some(TraceBranch::AlreadyRan));
    assert_eq!(invokes[1].status, TraceStepStatus::Skipped);

    // Combine validation failure marks the producing Set step as Error with its node_id.
    let bad = json!({
        "name": "Unsafe integer on write",
        "rules": [{
            "on": code_xml(&format!("{}.changed", prop_xml(P_FLAG))),
            "then": [{
                "kind": "set",
                "target": target_prop(P_COUNT),
                "value": code_xml("9007199254740992"),
                "trace": { "node_id": "n_bad_set", "label": "Set Count" }
            }]
        }]
    });
    let bad_auto = parse_with(&bad, PAGE, &lookup_props(&props)).unwrap();
    let fired = crate::fired(&bad_auto, &stored, &previous).unwrap();
    let err = run_in_traced(
        &bad_auto,
        &stored,
        &previous,
        &Members::new(),
        &Members::new(),
        &fired,
        1_700_000_000_000,
        None,
        None,
    )
    .unwrap_err();
    let failed_step = err
        .steps
        .iter()
        .find(|s| s.node_id.as_deref() == Some("n_bad_set"))
        .expect("n_bad_set step recorded");
    assert_eq!(failed_step.status, TraceStepStatus::Error);
    assert!(failed_step.error.is_some());
}

// NFR-AUTO-003: Value truncation and normalize_trace enforce all depth,
// collection, string, JS-safe integer, step-count, and 32 KiB ceilings.
#[test]
fn trace_budgets_and_summary_projection() {
    let deep = json!({ "a": { "b": { "c": { "d": { "e": "too deep" } } } } });
    let (bounded_deep, trunc) = truncate_trace_value(&deep);
    assert!(trunc);
    assert!(bounded_deep["a"]["b"]["c"]["d"].is_string());

    let big_arr = Value::Array((0..40).map(|i| json!(i)).collect());
    let (bounded_arr, trunc) = truncate_trace_value(&big_arr);
    assert!(trunc);
    assert_eq!(bounded_arr.as_array().unwrap().len(), MAX_TRACE_ARRAY_ITEMS);

    let big_str = Value::String("🦀".repeat(300));
    let (bounded_str, trunc) = truncate_trace_value(&big_str);
    assert!(trunc);
    assert!(bounded_str.as_str().unwrap().len() <= MAX_TRACE_STRING_BYTES);

    let unsafe_int = json!(i64::MAX);
    let (bounded_int, trunc) = truncate_trace_value(&unsafe_int);
    assert!(trunc);
    assert_eq!(bounded_int, Value::String(i64::MAX.to_string()));

    // Huge trace with 200 steps + big payloads shrinks below 32 KiB and keeps the final Error step.
    let mut steps: Vec<TraceStep> = (0..199)
        .map(|i| TraceStep {
            index: i,
            node_id: Some(format!("n{i}")),
            kind: TraceStepKind::Transform,
            label: format!("Step {i}"),
            status: TraceStepStatus::Ok,
            branch: None,
            started_offset_us: u64::from(i) * 10,
            duration_us: 10,
            input: Some(json!({ "blob": "x".repeat(450) })),
            output: Some(json!({ "blob": "y".repeat(450) })),
            error: None,
        })
        .collect();
    steps.push(TraceStep {
        index: 199,
        node_id: Some("n_boom".to_owned()),
        kind: TraceStepKind::Set,
        label: "Failing write".to_owned(),
        status: TraceStepStatus::Error,
        branch: None,
        started_offset_us: 2_000,
        duration_us: 15,
        input: None,
        output: None,
        error: Some("division by zero".to_owned()),
    });
    let mut huge = AutomationTrace {
        v: 0,
        run_id: "r1".to_owned(),
        automation_id: "a1".to_owned(),
        origin: TraceOrigin::Client,
        trigger_kind: TraceTriggerKind::Change,
        status: TraceStatus::Failed,
        started_at: 1_700_000_000_000,
        duration_us: 2_015,
        error: Some("division by zero".to_owned()),
        truncated: false,
        steps,
    };
    normalize_trace(&mut huge);
    assert_eq!(huge.v, TRACE_SCHEMA_VERSION);
    assert!(huge.truncated);
    assert!(huge.steps.len() <= MAX_TRACE_STEPS);
    assert!(serde_json::to_vec(&huge).unwrap().len() <= MAX_TRACE_BYTES);
    assert_eq!(
        huge.steps.last().unwrap().node_id.as_deref(),
        Some("n_boom")
    );
    assert_eq!(huge.steps.last().unwrap().status, TraceStepStatus::Error);

    // Summary projection orders newest first, caps at 10, derives last_run_errored from traces[0].
    let traces: Vec<AutomationTrace> = (0..12)
        .map(|i| AutomationTrace {
            v: 1,
            run_id: format!("run-{i:02}"),
            automation_id: "auto-1".to_owned(),
            origin: TraceOrigin::Server,
            trigger_kind: TraceTriggerKind::Schedule,
            status: if i == 11 {
                TraceStatus::Failed
            } else {
                TraceStatus::Ran
            },
            started_at: 1_000 + i,
            duration_us: 50,
            error: (i == 11).then(|| "boom".to_owned()),
            truncated: false,
            steps: Vec::new(),
        })
        .collect();
    let summary = AutomationTraceSummary::from_traces("auto-1".to_owned(), traces);
    assert_eq!(summary.traces.len(), MAX_TRACES_PER_AUTOMATION);
    assert_eq!(summary.last_run_at, Some(1_011));
    assert!(summary.last_run_errored);
    assert_eq!(summary.last_status, Some(TraceStatus::Failed));
    assert_eq!(summary.last_error.as_deref(), Some("boom"));
    assert_eq!(summary.traces[0].run_id, "run-11");
    assert_eq!(summary.traces[9].run_id, "run-02");

    // NFR-AUTO-003: oversized automation_id / run_id are bounded unconditionally
    // so serialized_len(trace) <= MAX_TRACE_BYTES always holds.
    let mut oversized_ids = AutomationTrace {
        v: 1,
        run_id: "r".repeat(64 * 1024),
        automation_id: "a".repeat(64 * 1024),
        origin: TraceOrigin::Client,
        trigger_kind: TraceTriggerKind::Change,
        status: TraceStatus::Ran,
        started_at: 1_700_000_000_000,
        duration_us: 10,
        error: Some("e".repeat(64 * 1024)),
        truncated: false,
        steps: Vec::new(),
    };
    normalize_trace(&mut oversized_ids);
    assert!(oversized_ids.truncated);
    assert!(oversized_ids.automation_id.len() <= MAX_TRACE_NODE_ID_BYTES);
    assert!(oversized_ids.run_id.len() <= MAX_TRACE_NODE_ID_BYTES);
    assert!(serde_json::to_vec(&oversized_ids).unwrap().len() <= MAX_TRACE_BYTES);
}

// NFR-AUTO-002: 32-step doubling synthetic `Let` diamond does not OOM in listing.
#[test]
fn listing_bounds_exponential_synthetic_let_diamond() {
    let props = BTreeMap::from([
        (P_COUNT, ("Count", json!({ "type": "number", "value": 1 }))),
        (P_OUT, ("Out", json!({ "type": "number", "value": 0 }))),
    ]);
    let mut then: Vec<Value> = Vec::with_capacity(33);
    then.push(json!({
        "kind": "let",
        "as": "_n1",
        "value": code_xml(&format!("{} + {}", prop_xml(P_COUNT), prop_xml(P_COUNT))),
        "trace": { "node_id": "n1", "kind": "transform" }
    }));
    for idx in 2..=32 {
        let prev = format!("_n{}", idx - 1);
        then.push(json!({
            "kind": "let",
            "as": format!("_n{idx}"),
            "value": code_xml(&format!("{prev} + {prev}")),
            "trace": { "node_id": format!("n{idx}"), "kind": "transform" }
        }));
    }
    then.push(json!({
        "kind": "set",
        "target": target_prop(P_OUT),
        "value": code_xml("_n32"),
        "trace": { "node_id": "n_set" }
    }));
    let raw = json!({
        "name": "Diamond",
        "rules": [{
            "on": code_xml(&format!("{}.changed", prop_xml(P_COUNT))),
            "then": then
        }]
    });
    let mut automation = parse(&raw).unwrap();
    resolve(&mut automation, PAGE, &lookup_props(&props));
    let labels = labels_of(&automation);
    let text = listing_with(&automation, &labels);
    assert!(
        text.len() < 64 * 1024,
        "diamond listing must remain bounded, got {} bytes",
        text.len()
    );
    assert!(
        text.contains("let _n"),
        "exceeding inline cap must fall back to explicit `let _nX = ...;` bindings:\n{text}"
    );
}

// NFR-AUTO-002: multi-byte UTF-8 escape sequences (`\é`) inside string and
// template literals never panic in listing substitution or parens analysis.
#[test]
fn listing_handles_multibyte_utf8_escapes_with_inlined_bindings() {
    let props = BTreeMap::from([
        (
            P_TITLE,
            ("Title", json!({ "type": "string", "value": "hi" })),
        ),
        (P_OUT, ("Out", json!({ "type": "string", "value": "" }))),
        (P_COPY, ("Copy", json!({ "type": "string", "value": "" }))),
    ]);
    let raw = json!({
        "name": "Utf8 Escapes",
        "rules": [{
            "on": code_xml(&format!("{}.changed", prop_xml(P_TITLE))),
            "then": [
                {
                    "kind": "let",
                    "as": "_n1",
                    "value": code_xml(&format!(r#""caf\é" + {}"#, prop_xml(P_TITLE))),
                    "trace": { "node_id": "n_str", "kind": "transform" }
                },
                {
                    "kind": "set",
                    "target": target_prop(P_OUT),
                    "value": r#"<expression v="1"><template>pre \é <code>_n1</code> post</template></expression>"#,
                    "trace": { "node_id": "n_tpl" }
                },
                {
                    "kind": "set",
                    "target": target_prop(P_COPY),
                    "value": code_xml(r#""\é" + _n1"#),
                    "trace": { "node_id": "n_set" }
                }
            ]
        }]
    });
    let mut automation = parse(&raw).unwrap();
    resolve(&mut automation, PAGE, &lookup_props(&props));
    let labels = labels_of(&automation);
    let text = listing_with(&automation, &labels);
    assert!(text.contains(r#""caf\é""#), "listing: {text}");
    assert!(text.contains(r"\é"), "listing: {text}");
    assert!(!text.contains("_n1"), "listing should inline _n1:\n{text}");
}

// FR-AUTO-289: Trace waterfall anchors steps[0].started_offset_us == 0 even when
// the clock advances during setup, and non-plugin Condition/Let/Set steps
// preserve their real elapsed duration_us > 0.
#[test]
fn trace_waterfall_starts_at_zero_and_preserves_non_plugin_step_durations() {
    let props = BTreeMap::from([(P_COUNT, ("Count", json!(5))), (P_OUT, ("Out", json!(0)))]);
    let raw = json!({
        "name": "Timing check",
        "rules": [{
            "on": code_xml(&format!("{}.changed", prop_xml(P_COUNT))),
            "trigger_nodes": [{ "node_id": "n_trig", "label": "Count changed" }],
            "if": [{
                "op": "leaf",
                "node_id": "n_cond",
                "expr": code_xml(&format!("{} > 0", prop_xml(P_COUNT))),
                "label": "Count > 0"
            }],
            "then": [
                {
                    "kind": "let",
                    "as": "_n1",
                    "value": code_xml(&format!("{} * 2", prop_xml(P_COUNT))),
                    "trace": { "node_id": "n_tx", "kind": "transform", "label": "Double" }
                },
                {
                    "kind": "set",
                    "target": target_prop(P_OUT),
                    "value": code_xml("_n1 + 1"),
                    "trace": { "node_id": "n_set", "label": "Set Out" }
                }
            ]
        }]
    });
    let mut automation = parse(&raw).unwrap();
    resolve(&mut automation, PAGE, &lookup_props(&props));
    let stored = stored_map(&props);
    let previous = BTreeMap::from([(Location::property(None, "Count".to_owned()), Some(json!(1)))]);

    // Mock clock starts at 25_000 µs (simulating cold-start) and ticks +17 µs per read.
    let tick = Cell::new(25_000_u64);
    let clock = || {
        let now = tick.get();
        tick.set(now + 17);
        now
    };
    let traced = run_in_traced(
        &automation,
        &stored,
        &previous,
        &BTreeMap::new(),
        &BTreeMap::new(),
        &Fired::Rules { rules: vec![0] },
        1_700_000_000_000,
        Some(&clock),
        None,
    )
    .unwrap();
    assert_eq!(traced.steps.len(), 4);
    assert_eq!(
        traced.steps[0].started_offset_us, 0,
        "first execution step must start at offset 0 (no cold-start void)"
    );
    let cond = traced
        .steps
        .iter()
        .find(|s| s.node_id.as_deref() == Some("n_cond"))
        .unwrap();
    let tx = traced
        .steps
        .iter()
        .find(|s| s.node_id.as_deref() == Some("n_tx"))
        .unwrap();
    let set = traced
        .steps
        .iter()
        .find(|s| s.node_id.as_deref() == Some("n_set"))
        .unwrap();
    assert!(
        cond.duration_us > 0,
        "non-plugin Condition must preserve elapsed CPU duration_us"
    );
    assert!(
        tx.duration_us > 0,
        "non-plugin Let/Transform must preserve elapsed CPU duration_us"
    );
    assert!(
        set.duration_us > 0,
        "non-plugin Set must preserve elapsed CPU duration_us"
    );

    // Shape-1 legacy run also anchors steps[0].started_offset_us == 0.
    let legacy: Automation = serde_json::from_value(json!({
        "name": "Legacy timing",
        "context": {
            "count": { "kind": "property", "name": "Count", "type": "integer" },
            "out": { "kind": "property", "name": "Out", "type": "integer" }
        },
        "when": [{ "kind": "changed", "handle": "count" }],
        "if": ["count > 0"],
        "then": [{ "kind": "set", "handle": "out", "value": "count + 1" }]
    }))
    .unwrap();
    let tick2 = Cell::new(50_000_u64);
    let clock2 = || {
        let now = tick2.get();
        tick2.set(now + 13);
        now
    };
    let legacy_traced = run_in_traced(
        &legacy,
        &stored,
        &previous,
        &BTreeMap::new(),
        &BTreeMap::new(),
        &Fired::Changed {
            handle: "count".to_owned(),
        },
        1_700_000_000_000,
        Some(&clock2),
        None,
    )
    .unwrap();
    assert_eq!(legacy_traced.steps[0].started_offset_us, 0);
    assert!(legacy_traced.steps[1].duration_us > 0);
    assert!(legacy_traced.steps[2].duration_us > 0);
}

// FR-AUTO-136, FR-AUTO-289: Repeating an identical cached plugin call in one
// round charges server latency only on the first reach (no double-counting).
#[test]
fn repeated_identical_plugin_call_charges_latency_once() {
    let catalog = fixture();
    let props = BTreeMap::from([
        (
            P_PLACE,
            (
                "Home",
                json!({ "type": "coordinates", "value": { "lat": 48.85, "lng": 2.35 } }),
            ),
        ),
        (
            P_SUMMARY,
            ("Summary", json!({ "type": "string", "value": "" })),
        ),
        (P_COPY, ("Copy", json!({ "type": "string", "value": "" }))),
    ]);
    let plugin_call_xml = code_xml(&format!(
        r#"<plugin id="{WEATHER_ID}"/>.current({})"#,
        prop_xml(P_PLACE)
    ));
    let raw = json!({
        "name": "Duplicate Weather",
        "rules": [{
            "on": code_xml("every(time.hour)"),
            "then": [
                {
                    "kind": "let",
                    "as": "_n1",
                    "value": plugin_call_xml,
                    "trace": { "node_id": "n_w1", "kind": "plugin_query", "label": "Weather 1" }
                },
                {
                    "kind": "let",
                    "as": "_n2",
                    "value": plugin_call_xml,
                    "trace": { "node_id": "n_w2", "kind": "plugin_query", "label": "Weather 2" }
                },
                {
                    "kind": "set",
                    "target": target_prop(P_SUMMARY),
                    "value": code_xml("_n1.summary"),
                    "trace": { "node_id": "n_s1" }
                },
                {
                    "kind": "set",
                    "target": target_prop(P_COPY),
                    "value": code_xml("_n2.summary"),
                    "trace": { "node_id": "n_s2" }
                }
            ]
        }]
    });
    let mut automation = parse(&raw).unwrap();
    resolve(&mut automation, PAGE, &lookup_props(&props));
    let stored = stored_map(&props);

    let mut answers = PluginAnswers::new();
    let round1 = run_answered_traced(
        &automation,
        &stored,
        &BTreeMap::new(),
        &BTreeMap::new(),
        &BTreeMap::new(),
        &Fired::Schedule,
        1_700_000_000_000,
        Answers {
            catalog: &catalog,
            answers: &answers,
        },
        None,
        None,
    )
    .unwrap();
    let Round::Needs { call, .. } = round1.round else {
        panic!("expected Needs on first round");
    };
    answers.insert_timed(
        call,
        Ok(json!({ "temperature": 19.0, "summary": "Clear" })),
        25_000,
    );

    let tick = Cell::new(0_u64);
    let clock = || {
        let now = tick.get();
        tick.set(now + 5);
        now
    };
    let round2 = run_answered_traced(
        &automation,
        &stored,
        &BTreeMap::new(),
        &BTreeMap::new(),
        &BTreeMap::new(),
        &Fired::Schedule,
        1_700_000_000_000,
        Answers {
            catalog: &catalog,
            answers: &answers,
        },
        Some(&clock),
        None,
    )
    .unwrap();
    assert!(matches!(round2.round, Round::Done { .. }));
    let w1 = round2
        .steps
        .iter()
        .find(|s| s.node_id.as_deref() == Some("n_w1"))
        .unwrap();
    let w2 = round2
        .steps
        .iter()
        .find(|s| s.node_id.as_deref() == Some("n_w2"))
        .unwrap();
    assert!(
        w1.duration_us >= 25_000,
        "first reach must charge server latency: {w1:?}"
    );
    assert!(
        w2.duration_us < 1_000,
        "repeat cache hit must not double-count server latency: {w2:?}"
    );
    assert!(
        round2.duration_us >= 25_000 && round2.duration_us < 40_000,
        "total duration should include plugin latency once, got {}",
        round2.duration_us
    );
}

// FR-AUTO-286, FR-AUTO-289: A client-side run hitting a server-only plugin call
// preserves all prior steps and attributes the failure to the failing node_id.
#[test]
fn client_run_hitting_server_only_plugin_preserves_prior_steps_and_node_id() {
    let catalog = fixture();
    let props = BTreeMap::from([
        (
            P_PLACE,
            (
                "Home",
                json!({ "type": "coordinates", "value": { "lat": 48.85, "lng": 2.35 } }),
            ),
        ),
        (P_COUNT, ("Count", json!(3))),
        (
            P_SUMMARY,
            ("Summary", json!({ "type": "string", "value": "" })),
        ),
    ]);
    let raw = json!({
        "name": "Client hits plugin",
        "rules": [{
            "on": code_xml("every(time.hour)"),
            "trigger_nodes": [{ "node_id": "n_trig", "label": "Every hour" }],
            "if": [{
                "op": "leaf",
                "node_id": "n_cond",
                "expr": code_xml(&format!("{} > 0", prop_xml(P_COUNT))),
                "label": "Positive"
            }],
            "then": [
                {
                    "kind": "let",
                    "as": "_n1",
                    "value": code_xml(&format!("{} + 1", prop_xml(P_COUNT))),
                    "trace": { "node_id": "n_prep", "kind": "transform", "label": "Prepare" }
                },
                {
                    "kind": "let",
                    "as": "_n2",
                    "value": code_xml(&format!(r#"<plugin id="{WEATHER_ID}"/>.current({})"#, prop_xml(P_PLACE))),
                    "trace": { "node_id": "n_weather", "kind": "plugin_query", "label": "Fetch weather" }
                },
                {
                    "kind": "set",
                    "target": target_prop(P_SUMMARY),
                    "value": code_xml("_n2.summary"),
                    "trace": { "node_id": "n_set" }
                }
            ]
        }]
    });
    let mut automation = parse(&raw).unwrap();
    resolve(&mut automation, PAGE, &lookup_props(&props));
    let stored = stored_map(&props);
    let previous = BTreeMap::new();

    let err = run::run_in_traced_with(
        &automation,
        &stored,
        &previous,
        &BTreeMap::new(),
        &BTreeMap::new(),
        &Fired::Schedule,
        1_700_000_000_000,
        &catalog,
        None,
        None,
    )
    .unwrap_err();

    let node_ids: Vec<Option<&str>> = err.steps.iter().map(|s| s.node_id.as_deref()).collect();
    assert_eq!(
        node_ids,
        vec![
            Some("n_trig"),
            Some("n_cond"),
            Some("n_prep"),
            Some("n_weather"),
        ],
        "prior steps and failing plugin node_id must be preserved: {:?}",
        err.steps
    );
    let failing = err.steps.last().unwrap();
    assert_eq!(failing.kind, TraceStepKind::PluginQuery);
    assert_eq!(failing.status, TraceStepStatus::Error);
    assert!(
        failing
            .error
            .as_deref()
            .is_some_and(|m| m.contains("called only by the server")),
        "expected server-only error message, got {:?}",
        failing.error
    );
    assert!(
        failing.input.is_some(),
        "failing plugin step should retain evaluated parameter preview"
    );
}

// FR-AUTO-289: Legacy Shape-1 `ForEach` and `Call` early errors record a failed
// trace step before returning `Err`.
#[test]
fn shape1_foreach_and_call_early_errors_record_failed_trace_step() {
    let catalog = fixture();
    let stored = BTreeMap::from([
        (Location::property(None, "Done".to_owned()), json!(true)),
        (
            Location::field("e1".to_owned(), "checked".to_owned()),
            Value::Bool(false),
        ),
    ]);
    let mut members: Members = BTreeMap::new();
    let mut entry = BTreeMap::new();
    entry.insert(
        "checked".to_owned(),
        serde_json::from_value(json!({
            "name": "checked",
            "block": "e1",
            "type": "boolean"
        }))
        .unwrap(),
    );
    members.insert("tasks".to_owned(), vec![entry]);

    // Shape-1 ForEach hitting runtime error inside loop records a failed ForEach step.
    let foreach_auto: Automation = serde_json::from_value(json!({
        "name": "Legacy ForEach runtime error",
        "context": {
            "done": { "kind": "property", "name": "Done", "type": "boolean" },
            "tasks": {
                "kind": "list",
                "block": "cl1",
                "fields": { "checked": { "name": "checked", "type": "boolean" } }
            }
        },
        "when": [{ "kind": "changed", "handle": "done" }],
        "then": [{
            "kind": "for_each",
            "list": "tasks",
            "item": "task",
            "then": [{ "kind": "set", "handle": "task.checked", "value": "1 / 0 == 0" }]
        }]
    }))
    .unwrap();
    let err = run_answered_traced(
        &foreach_auto,
        &stored,
        &BTreeMap::new(),
        &members,
        &members,
        &Fired::Changed {
            handle: "done".to_owned(),
        },
        1_700_000_000_000,
        Answers {
            catalog: &catalog,
            answers: &PluginAnswers::new(),
        },
        None,
        None,
    )
    .unwrap_err();
    let last = err.steps.last().unwrap();
    assert_eq!(last.kind, TraceStepKind::ForEach);
    assert_eq!(last.status, TraceStepStatus::Error);
    assert!(last.error.is_some());

    // Shape-1 Call hitting runtime plugin error records a failed Call step.
    let notes = format!("v_plugin_{}", NOTES_ID.replace('-', "_"));
    let call_auto: Automation = serde_json::from_value(json!({
        "name": "Legacy Call error",
        "context": {},
        "when": [{ "kind": "schedule", "every_minutes": 60 }],
        "then": [{
            "kind": "call",
            "value": format!("{notes}.add(\"hello\")")
        }]
    }))
    .unwrap();
    let mut answers = PluginAnswers::new();
    let round1 = run_answered_traced(
        &call_auto,
        &stored,
        &BTreeMap::new(),
        &BTreeMap::new(),
        &BTreeMap::new(),
        &Fired::Schedule,
        1_700_000_000_000,
        Answers {
            catalog: &catalog,
            answers: &answers,
        },
        None,
        None,
    )
    .unwrap();
    let Round::Needs { call, .. } = round1.round else {
        panic!("expected Needs for Call");
    };
    answers.insert_timed(call, Err("upstream error".to_owned()), 1_200);
    let err = run_answered_traced(
        &call_auto,
        &stored,
        &BTreeMap::new(),
        &BTreeMap::new(),
        &BTreeMap::new(),
        &Fired::Schedule,
        1_700_000_000_000,
        Answers {
            catalog: &catalog,
            answers: &answers,
        },
        None,
        None,
    )
    .unwrap_err();
    let last = err.steps.last().unwrap();
    assert_eq!(last.kind, TraceStepKind::Call);
    assert_eq!(last.status, TraceStepStatus::Error);
    assert!(
        last.error
            .as_deref()
            .is_some_and(|e| e.contains("upstream error")),
        "expected Call error, got {:?}",
        last.error
    );
}

// FR-AUTO-296: Flow reference reads record timed `TraceStepKind::Read` steps
// for references actually read along the taken path and omit unread references
// from untaken branches.
#[test]
fn flow_reference_reads_emit_timed_read_steps_for_taken_branch_only() {
    let props = BTreeMap::from([
        (
            P_TITLE,
            ("Title", json!({ "type": "string", "value": "go" })),
        ),
        (P_OUT, ("Out", json!({ "type": "string", "value": "" }))),
        (
            P_COPY,
            ("Copy", json!({ "type": "string", "value": "unused" })),
        ),
    ]);
    let raw = json!({
        "name": "Timed read flow",
        "rules": [{
            "on": code_xml(&format!("{}.changed", prop_xml(P_TITLE))),
            "trigger_nodes": [{ "node_id": "t1", "kind": "trigger" }],
            "if": [{
                "op": "leaf",
                "node_id": "c1",
                "expr": code_xml(&format!("{} == \"go\"", prop_xml(P_TITLE)))
            }],
            "then": [{
                "kind": "if",
                "condition": {
                    "op": "leaf",
                    "node_id": "c2",
                    "expr": code_xml("true")
                },
                "then": [{
                    "kind": "set",
                    "target": target_prop(P_OUT),
                    "value": code_xml(&prop_xml(P_TITLE)),
                    "trace": { "node_id": "a1", "label": "Write Out" }
                }],
                "else": [{
                    "kind": "set",
                    "target": target_prop(P_OUT),
                    "value": code_xml(&prop_xml(P_COPY)),
                    "trace": { "node_id": "a2", "label": "Write Fallback" }
                }]
            }]
        }],
        "flow": {
            "v": 1,
            "mode": "rules",
            "nodes": [
                {
                    "id": "v_title",
                    "kind": "value_source",
                    "pos": { "x": 40, "y": 40 },
                    "data": {
                        "ref": {
                            "kind": "page_value",
                            "attrs": { "doc": PAGE, "property": P_TITLE }
                        }
                    }
                },
                {
                    "id": "v_copy",
                    "kind": "value_source",
                    "pos": { "x": 40, "y": 140 },
                    "data": {
                        "ref": {
                            "kind": "page_value",
                            "attrs": { "doc": PAGE, "property": P_COPY }
                        }
                    }
                },
                { "id": "t1", "kind": "trigger", "pos": { "x": 40, "y": 240 }, "data": {} },
                { "id": "c1", "kind": "condition", "pos": { "x": 320, "y": 40 }, "data": {} },
                { "id": "a1", "kind": "set", "pos": { "x": 600, "y": 40 }, "data": {} },
                { "id": "a2", "kind": "set", "pos": { "x": 600, "y": 140 }, "data": {} }
            ],
            "edges": [
                { "id": "e1", "kind": "data", "fromNodeId": "v_title", "fromPortId": "out", "toNodeId": "c1", "toPortId": "left" },
                { "id": "e2", "kind": "data", "fromNodeId": "v_title", "fromPortId": "out", "toNodeId": "a1", "toPortId": "value" },
                { "id": "e3", "kind": "data", "fromNodeId": "v_copy", "fromPortId": "out", "toNodeId": "a2", "toPortId": "value" }
            ]
        }
    });
    let automation = parse_with(&raw, PAGE, &lookup_props(&props)).unwrap();
    analyze(&automation).unwrap();
    let labels = labels_of(&automation);
    let stored = stored_map(&props);
    let previous = BTreeMap::from([(
        Location::property(None, "Title".to_owned()),
        Some(json!({ "type": "string", "value": "stop" })),
    )]);
    let fired = fired(&automation, &stored, &previous).unwrap();

    let ticks = Cell::new(100_u64);
    let clock = || {
        let now = ticks.get();
        ticks.set(now + 7);
        now
    };
    let traced = run_in_traced(
        &automation,
        &stored,
        &previous,
        &Members::new(),
        &Members::new(),
        &fired,
        1_700_000_000_000,
        Some(&clock),
        Some(&labels),
    )
    .unwrap();

    let read_steps: Vec<&TraceStep> = traced
        .steps
        .iter()
        .filter(|s| s.kind == TraceStepKind::Read)
        .collect();
    assert_eq!(
        read_steps.len(),
        1,
        "only taken-branch reference should emit a Read step: {read_steps:?}"
    );
    assert_eq!(read_steps[0].node_id.as_deref(), Some("v_title"));
    assert_eq!(read_steps[0].status, TraceStepStatus::Ok);
    assert!(
        read_steps[0].duration_us >= 7,
        "expected measured read duration, got {}",
        read_steps[0].duration_us
    );
    assert_eq!(read_steps[0].output, Some(json!("go")));
    assert!(
        traced
            .steps
            .iter()
            .all(|s| s.node_id.as_deref() != Some("v_copy")),
        "unread reference from untaken else branch must not appear in trace"
    );
}

// FR-AUTO-296: Write-only reference cards, legacy `target` wires, and untaken-branch
// duplicate `value_source` cards for the same property must never emit `Read` steps,
// while `logic_gate` predicates, `map_list` inner reads, and projected dict paths do.
#[test]
fn flow_read_index_excludes_write_only_and_untaken_duplicates_and_projects_paths() {
    const P_META: &str = "01950000-0000-7000-8000-000000000105";
    const P_TAGS: &str = "01950000-0000-7000-8000-000000000106";
    let props = BTreeMap::from([
        (
            P_TITLE,
            ("Title", json!({ "type": "string", "value": "go" })),
        ),
        (P_OUT, ("Out", json!({ "type": "string", "value": "" }))),
        (
            P_META,
            (
                "Meta",
                json!({
                    "type": "dict",
                    "value": { "owner": { "type": "string", "value": "ada" } }
                }),
            ),
        ),
        (
            P_TAGS,
            (
                "Tags",
                json!({
                    "type": "list",
                    "item_type": "string",
                    "value": ["a", "b"]
                }),
            ),
        ),
    ]);
    let raw = json!({
        "name": "Scoped read attribution",
        "rules": [{
            "on": code_xml(&format!("{}.changed", prop_xml(P_TITLE))),
            "trigger_nodes": [{ "node_id": "t1", "kind": "trigger" }],
            "if": [{
                "op": "leaf",
                "node_id": "c_title",
                "expr": code_xml(&format!("{} == \"go\"", prop_xml(P_TITLE)))
            }],
            "then": [
                {
                    "kind": "let",
                    "name": "_cond_val",
                    "value": code_xml(&format!(
                        "if {} == \"go\" {{ {}.owner }} else {{ \"none\" }}",
                        prop_xml(P_TITLE),
                        prop_xml(P_META)
                    )),
                    "trace": { "node_id": "tx_cond", "kind": "transform", "label": "Choose owner" }
                },
                {
                    "kind": "let",
                    "name": "_mapped",
                    "value": code_xml(&format!(
                        "map({}, |item| item + \"-\" + {})",
                        prop_xml(P_TAGS),
                        prop_xml(P_TITLE)
                    )),
                    "trace": { "node_id": "map_1", "kind": "transform", "label": "Map tags" }
                },
                {
                    "kind": "set",
                    "target": target_prop(P_OUT),
                    "value": code_xml("_cond_val"),
                    "trace": { "node_id": "v_out_write", "label": "Set Out" }
                },
                {
                    "kind": "if",
                    "condition": {
                        "op": "leaf",
                        "node_id": "c_never",
                        "expr": code_xml("false")
                    },
                    "then": [{
                        "kind": "set",
                        "target": target_prop(P_OUT),
                        "value": code_xml(&prop_xml(P_TITLE)),
                        "trace": { "node_id": "a_untaken", "label": "Untaken write" }
                    }]
                }
            ]
        }],
        "flow": {
            "v": 1,
            "mode": "rules",
            "nodes": [
                { "id": "t1", "kind": "trigger", "pos": { "x": 0, "y": 0 }, "data": {} },
                {
                    "id": "v_title_taken",
                    "kind": "value_source",
                    "pos": { "x": 0, "y": 100 },
                    "data": { "ref": { "kind": "page_value", "attrs": { "doc": PAGE, "property": P_TITLE } } }
                },
                {
                    "id": "v_title_untaken",
                    "kind": "value_source",
                    "pos": { "x": 0, "y": 200 },
                    "data": { "ref": { "kind": "page_value", "attrs": { "doc": PAGE, "property": P_TITLE } } }
                },
                {
                    "id": "v_title_legacy_target",
                    "kind": "value_source",
                    "pos": { "x": 0, "y": 300 },
                    "data": { "ref": { "kind": "page_value", "attrs": { "doc": PAGE, "property": P_TITLE } } }
                },
                {
                    "id": "v_meta_owner",
                    "kind": "value_source",
                    "pos": { "x": 0, "y": 400 },
                    "data": {
                        "ref": {
                            "kind": "page_value",
                            "attrs": { "doc": PAGE, "property": P_META },
                            "path": ["owner"]
                        }
                    }
                },
                {
                    "id": "v_tags",
                    "kind": "value_source",
                    "pos": { "x": 0, "y": 500 },
                    "data": { "ref": { "kind": "page_value", "attrs": { "doc": PAGE, "property": P_TAGS } } }
                },
                {
                    "id": "v_inner_title",
                    "kind": "value_source",
                    "pos": { "x": 40, "y": 40 },
                    "parentLoopId": "map_1",
                    "data": { "ref": { "kind": "page_value", "attrs": { "doc": PAGE, "property": P_TITLE } } }
                },
                {
                    "id": "v_out_write",
                    "kind": "value_source",
                    "pos": { "x": 600, "y": 100 },
                    "data": { "ref": { "kind": "page_value", "attrs": { "doc": PAGE, "property": P_OUT } } }
                },
                { "id": "c_title", "kind": "condition", "pos": { "x": 200, "y": 0 }, "data": {} },
                { "id": "gate_and", "kind": "logic_gate", "pos": { "x": 360, "y": 0 }, "data": { "op": "and" } },
                { "id": "tx_cond", "kind": "transform", "pos": { "x": 520, "y": 0 }, "data": {} },
                { "id": "map_1", "kind": "map_list", "pos": { "x": 520, "y": 240 }, "data": {} },
                { "id": "inner_end", "kind": "loop_end", "pos": { "x": 260, "y": 40 }, "parentLoopId": "map_1", "data": {} },
                { "id": "c_never", "kind": "condition", "pos": { "x": 200, "y": 240 }, "data": {} },
                { "id": "a_untaken", "kind": "set", "pos": { "x": 700, "y": 240 }, "data": {} }
            ],
            "edges": [
                { "id": "e1", "kind": "data", "fromNodeId": "v_title_taken", "fromPortId": "out", "toNodeId": "c_title", "toPortId": "left" },
                { "id": "e2", "kind": "bool", "fromNodeId": "c_title", "fromPortId": "out", "toNodeId": "gate_and", "toPortId": "in:0" },
                { "id": "e3", "kind": "bool", "fromNodeId": "gate_and", "fromPortId": "out", "toNodeId": "tx_cond", "toPortId": "when" },
                { "id": "e4", "kind": "data", "fromNodeId": "v_meta_owner", "fromPortId": "out", "toNodeId": "tx_cond", "toPortId": "then_val" },
                { "id": "e5", "kind": "data", "fromNodeId": "v_tags", "fromPortId": "out", "toNodeId": "map_1", "toPortId": "list" },
                { "id": "e6", "kind": "data", "fromNodeId": "v_inner_title", "fromPortId": "out", "toNodeId": "inner_end", "toPortId": "result" },
                { "id": "e7", "kind": "data", "fromNodeId": "tx_cond", "fromPortId": "out", "toNodeId": "v_out_write", "toPortId": "set" },
                { "id": "e8", "kind": "data", "fromNodeId": "v_title_untaken", "fromPortId": "out", "toNodeId": "a_untaken", "toPortId": "value" },
                { "id": "e9", "kind": "data", "fromNodeId": "v_title_legacy_target", "fromPortId": "out", "toNodeId": "a_untaken", "toPortId": "target" }
            ]
        }
    });
    let automation = parse_with(&raw, PAGE, &lookup_props(&props)).unwrap();
    analyze(&automation).unwrap();
    let labels = labels_of(&automation);
    let stored = stored_map(&props);
    let previous = BTreeMap::from([(
        Location::property(None, "Title".to_owned()),
        Some(json!({ "type": "string", "value": "stop" })),
    )]);
    let fired = fired(&automation, &stored, &previous).unwrap();
    let traced = run_in_traced(
        &automation,
        &stored,
        &previous,
        &Members::new(),
        &Members::new(),
        &fired,
        1_700_000_000_000,
        None,
        Some(&labels),
    )
    .unwrap();

    let read_ids: BTreeMap<&str, Option<&Value>> = traced
        .steps
        .iter()
        .filter(|s| s.kind == TraceStepKind::Read)
        .filter_map(|s| s.node_id.as_deref().map(|id| (id, s.output.as_ref())))
        .collect();

    assert!(read_ids.contains_key("v_title_taken"), "{read_ids:?}");
    assert!(read_ids.contains_key("v_meta_owner"), "{read_ids:?}");
    assert!(read_ids.contains_key("v_tags"), "{read_ids:?}");
    assert!(read_ids.contains_key("v_inner_title"), "{read_ids:?}");
    assert_eq!(
        read_ids.get("v_meta_owner").copied().flatten(),
        Some(&json!("ada")),
        "dict path projection should record projected value, not entire dict"
    );
    assert!(
        !read_ids.contains_key("v_title_untaken"),
        "untaken-branch duplicate value_source must not emit Read"
    );
    assert!(
        !read_ids.contains_key("v_title_legacy_target"),
        "legacy toPortId==target card must not emit Read"
    );
    assert!(
        !read_ids.contains_key("v_out_write"),
        "write-only value_source card must not emit Read"
    );
}
