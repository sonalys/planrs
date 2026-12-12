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

// FR-AUTO-298, FR-AUTO-299: Real wall-clock `Schedule -> Read Tags -> Map #Tags -> Set`
// eliminates mid-run `Let` re-type-check gaps and post-final-step trailing voids while
// recording aggregated inner `Map List` sub-steps strictly inside the parent span.
#[test]
fn schedule_map_list_has_no_mid_run_gap_no_trailing_void_and_traces_inner_blocks() {
    const P_TAGS: &str = "01950000-0000-7000-8000-000000000201";
    const P_NORM: &str = "01950000-0000-7000-8000-000000000202";
    let props = BTreeMap::from([
        (
            P_TAGS,
            (
                "Tags",
                json!({
                    "type": "list",
                    "item_type": "string",
                    "value": ["alpha", "beta", "gamma"]
                }),
            ),
        ),
        (
            P_NORM,
            (
                "Normalized tags",
                json!({
                    "type": "list",
                    "item_type": "string",
                    "value": []
                }),
            ),
        ),
    ]);
    let raw = json!({
        "name": "All features · Map List & List Transforms",
        "rules": [{
            "on": code_xml("every(time.day)"),
            "trigger_nodes": [{ "node_id": "n1", "kind": "trigger", "label": "Schedule" }],
            "if": [],
            "then": [
                {
                    "kind": "let",
                    "name": "_n3",
                    "value": code_xml(&format!("{}.map(|item| item.upper())", prop_xml(P_TAGS))),
                    "trace": { "node_id": "n3", "kind": "map_list", "label": "Map #Tags" }
                },
                {
                    "kind": "set",
                    "target": target_prop(P_NORM),
                    "value": code_xml("_n3"),
                    "trace": { "node_id": "n7", "kind": "set" }
                }
            ]
        }],
        "flow": {
            "v": 1,
            "mode": "rules",
            "nodes": [
                { "id": "n1", "kind": "trigger", "pos": { "x": 0, "y": 0 }, "data": {} },
                {
                    "id": "n2",
                    "kind": "value_source",
                    "pos": { "x": 0, "y": 100 },
                    "data": { "ref": { "kind": "page_value", "attrs": { "doc": PAGE, "property": P_TAGS } } }
                },
                {
                    "id": "n3",
                    "kind": "map_list",
                    "pos": { "x": 200, "y": 0 },
                    "data": {
                        "trace_plan": {
                            "mode": "map_list",
                            "item": "item",
                            "list": code_xml(&prop_xml(P_TAGS)),
                            "start": { "node_id": "n4", "label": "Each item" },
                            "end": { "node_id": "n5", "label": "Mapped item" },
                            "steps": [{
                                "op": "let",
                                "node_id": "n6",
                                "kind": "transform",
                                "label": "Uppercase",
                                "binding": "_i1_1",
                                "expr": code_xml("item.upper()")
                            }],
                            "result": code_xml("_i1_1")
                        }
                    }
                },
                { "id": "n4", "kind": "loop_start", "pos": { "x": 0, "y": 0 }, "parentLoopId": "n3", "data": {} },
                { "id": "n6", "kind": "transform", "pos": { "x": 200, "y": 0 }, "parentLoopId": "n3", "data": {} },
                { "id": "n5", "kind": "loop_end", "pos": { "x": 400, "y": 0 }, "parentLoopId": "n3", "data": {} },
                {
                    "id": "n7",
                    "kind": "value_source",
                    "pos": { "x": 400, "y": 0 },
                    "data": { "ref": { "kind": "page_value", "attrs": { "doc": PAGE, "property": P_NORM } } }
                }
            ],
            "edges": [
                { "id": "e1", "kind": "bool", "fromNodeId": "n1", "fromPortId": "out", "toNodeId": "n3", "toPortId": "gate" },
                { "id": "e2", "kind": "data", "fromNodeId": "n2", "fromPortId": "out", "toNodeId": "n3", "toPortId": "list" },
                { "id": "e3", "kind": "data", "fromNodeId": "n4", "fromPortId": "item", "toNodeId": "n6", "toPortId": "input" },
                { "id": "e4", "kind": "data", "fromNodeId": "n6", "fromPortId": "out", "toNodeId": "n5", "toPortId": "result" },
                { "id": "e5", "kind": "data", "fromNodeId": "n3", "fromPortId": "out", "toNodeId": "n7", "toPortId": "set" }
            ]
        }
    });
    let automation = parse_with(&raw, PAGE, &lookup_props(&props)).unwrap();
    analyze(&automation).unwrap();
    let labels = labels_of(&automation);
    let stored = stored_map(&props);

    let origin = std::time::Instant::now();
    let real_clock = || u64::try_from(origin.elapsed().as_micros()).unwrap_or(u64::MAX);
    let traced = run_in_traced(
        &automation,
        &stored,
        &BTreeMap::new(),
        &Members::new(),
        &Members::new(),
        &Fired::Schedule,
        1_700_000_000_000,
        Some(&real_clock),
        Some(&labels),
    )
    .unwrap();

    // Expected step order: Trigger (n1), Read Tags (n2), Map #Tags (n3),
    // inner Each item (n4), inner Uppercase (n6), inner Mapped item (n5), Set (n7).
    let ids: Vec<Option<&str>> = traced.steps.iter().map(|s| s.node_id.as_deref()).collect();
    assert_eq!(
        ids,
        vec![
            Some("n1"),
            Some("n2"),
            Some("n3"),
            Some("n4"),
            Some("n6"),
            Some("n5"),
            Some("n7")
        ],
        "unexpected step sequence: {:?}",
        traced.steps
    );
    assert_eq!(traced.steps[0].started_offset_us, 0);

    let map_step = &traced.steps[2];
    let map_end = map_step.started_offset_us + map_step.duration_us;
    let mut inner_sum_us = 0_u64;
    for inner in &traced.steps[3..=5] {
        assert!(
            inner.started_offset_us >= map_step.started_offset_us,
            "inner step {} started before parent Map List",
            inner.label
        );
        assert!(
            inner.started_offset_us + inner.duration_us <= map_end,
            "inner step {} exceeded parent Map List end ({} > {map_end})",
            inner.label,
            inner.started_offset_us + inner.duration_us
        );
        inner_sum_us += inner.duration_us;
    }
    assert_eq!(
        inner_sum_us, map_step.duration_us,
        "sum of direct inner sub-operations must match parent Map List duration_us with zero gap"
    );
    assert_eq!(
        traced.steps[5].started_offset_us + traced.steps[5].duration_us,
        map_end,
        "last inner sub-operation must reach parent Map List end"
    );
    assert_eq!(
        traced.steps[3].output,
        Some(json!(["alpha", "beta", "gamma"]))
    );
    assert_eq!(
        traced.steps[4].output,
        Some(json!(["ALPHA", "BETA", "GAMMA"]))
    );
    assert_eq!(
        traced.steps[5].output,
        Some(json!(["ALPHA", "BETA", "GAMMA"]))
    );

    let set_step = &traced.steps[6];
    let set_end = set_step.started_offset_us + set_step.duration_us;
    assert_eq!(
        set_end, traced.duration_us,
        "terminal Set step must reach trace.duration_us with zero trailing void"
    );
    assert!(
        set_step.started_offset_us >= map_end,
        "Set must not start before Map List finishes"
    );
    // Verify with a deterministic 1 µs/tick clock that zero unattributed work
    // runs between `Schedule` -> `Tags` -> `Map #Tags` -> `Set Normalized tags`
    // and that the sum of inner sub-operations matches `Map #Tags` exactly.
    let det_ticks = Cell::new(0_u64);
    let det_clock = || {
        let cur = det_ticks.get();
        det_ticks.set(cur + 1);
        cur
    };
    let det_traced = run_in_traced(
        &automation,
        &stored,
        &BTreeMap::new(),
        &Members::new(),
        &Members::new(),
        &Fired::Schedule,
        1_700_000_000_000,
        Some(&det_clock),
        Some(&labels),
    )
    .unwrap();
    let det_sched = &det_traced.steps[0];
    let det_tags = &det_traced.steps[1];
    assert!(
        det_tags
            .started_offset_us
            .saturating_sub(det_sched.started_offset_us + det_sched.duration_us)
            <= 4,
        "expected no unattributed gap between Schedule and Tags (got {} ticks)",
        det_tags
            .started_offset_us
            .saturating_sub(det_sched.started_offset_us + det_sched.duration_us)
    );
    let det_map = &det_traced.steps[2];
    let det_map_end = det_map.started_offset_us + det_map.duration_us;
    let det_inner_sum: u64 = det_traced.steps[3..=5].iter().map(|s| s.duration_us).sum();
    assert_eq!(
        det_inner_sum, det_map.duration_us,
        "deterministic inner sub-operations must sum exactly to parent Map List duration_us"
    );
    let det_set = &det_traced.steps[6];
    assert!(
        det_set.started_offset_us.saturating_sub(det_map_end) <= 2,
        "expected no unattributed mid-run gap between Map List and Set (got {} ticks)",
        det_set.started_offset_us.saturating_sub(det_map_end)
    );
    assert_eq!(
        det_set.started_offset_us + det_set.duration_us,
        det_traced.duration_us
    );
    assert_eq!(
        set_step.output,
        Some(json!({ "target": "Normalized tags", "value": ["ALPHA", "BETA", "GAMMA"] }))
    );
}

// FR-AUTO-299: Filter List with short-circuit AND, mixed multi-item booleans,
// lazy Branch, pass-through map_input, empty list, nested Map List, inner error
// attribution, and security fallback when `trace_plan` is tampered.
#[test]
fn inner_loop_tracing_covers_filter_short_circuit_nesting_errors_and_tamper_fallback() {
    const P_NUMS: &str = "01950000-0000-7000-8000-000000000211";
    const P_FACTOR: &str = "01950000-0000-7000-8000-000000000212";
    const P_OUT_LIST: &str = "01950000-0000-7000-8000-000000000213";
    let props = BTreeMap::from([
        (
            P_NUMS,
            (
                "Nums",
                json!({ "type": "list", "item_type": "integer", "value": [-1, 0, 2, 5] }),
            ),
        ),
        (
            P_FACTOR,
            ("Factor", json!({ "type": "integer", "value": 10 })),
        ),
        (
            P_OUT_LIST,
            (
                "OutList",
                json!({ "type": "list", "item_type": "integer", "value": [] }),
            ),
        ),
    ]);

    // 1) Filter List with `item > 0 && item < 4` (short-circuits Cond2 on -1 and 0).
    let filter_raw = json!({
        "name": "Filter short-circuit",
        "rules": [{
            "on": code_xml("every(time.day)"),
            "trigger_nodes": [{ "node_id": "t1", "kind": "trigger" }],
            "if": [],
            "then": [
                {
                    "kind": "let",
                    "name": "_f1",
                    "value": code_xml(&format!(
                        "{}.filter(|item| item &gt; 0 &amp;&amp; item &lt; 4)",
                        prop_xml(P_NUMS)
                    )),
                    "trace": { "node_id": "fl1", "kind": "filter_list", "label": "Filter #Nums" }
                },
                {
                    "kind": "set",
                    "target": target_prop(P_OUT_LIST),
                    "value": code_xml("_f1"),
                    "trace": { "node_id": "s1", "kind": "set" }
                }
            ]
        }],
        "flow": {
            "v": 1,
            "mode": "rules",
            "nodes": [
                {
                    "id": "fl1",
                    "kind": "filter_list",
                    "pos": { "x": 100, "y": 0 },
                    "data": {
                        "trace_plan": {
                            "mode": "filter_list",
                            "item": "item",
                            "list": code_xml(&prop_xml(P_NUMS)),
                            "start": { "node_id": "fl_start", "label": "Each item" },
                            "end": { "node_id": "fl_end", "label": "Keep or Discard" },
                            "predicate": {
                                "op": "and",
                                "node_id": "fl_and",
                                "label": "AND",
                                "items": [
                                    {
                                        "op": "leaf",
                                        "node_id": "fl_c1",
                                        "label": "Positive",
                                        "expr": code_xml("item &gt; 0")
                                    },
                                    {
                                        "op": "leaf",
                                        "node_id": "fl_c2",
                                        "label": "Under 4",
                                        "expr": code_xml("item &lt; 4")
                                    }
                                ]
                            }
                        }
                    }
                }
            ],
            "edges": []
        }
    });
    let filter_auto = parse_with(&filter_raw, PAGE, &lookup_props(&props)).unwrap();
    analyze(&filter_auto).unwrap();
    let stored = stored_map(&props);
    let ticks = Cell::new(0_u64);
    let clock = || {
        let cur = ticks.get();
        ticks.set(cur + 5);
        cur
    };
    let traced = run_in_traced(
        &filter_auto,
        &stored,
        &BTreeMap::new(),
        &Members::new(),
        &Members::new(),
        &Fired::Schedule,
        1_700_000_000_000,
        Some(&clock),
        None,
    )
    .unwrap();

    let by_id: BTreeMap<&str, &TraceStep> = traced
        .steps
        .iter()
        .filter_map(|s| s.node_id.as_deref().map(|id| (id, s)))
        .collect();
    assert_eq!(by_id["fl1"].output, Some(json!([2])));
    // Cond1 ran on all 4 items: [-1->false, 0->false, 2->true, 5->true]
    assert_eq!(
        by_id["fl_c1"].output,
        Some(json!({ "results": [false, false, true, true], "true_count": 2, "false_count": 2 }))
    );
    // Cond2 short-circuited on -1 and 0, running only on 2 (true) and 5 (false)!
    assert_eq!(
        by_id["fl_c2"].output,
        Some(json!({ "results": [true, false], "true_count": 1, "false_count": 1 }))
    );
    assert_eq!(by_id["fl_end"].output, Some(json!([2])));
    assert_eq!(
        by_id["fl_end"].input,
        Some(json!({ "kept": 1, "discarded": 3 }))
    );
    let fl_inner_sum: u64 = ["fl_start", "fl_c1", "fl_c2", "fl_and", "fl_end"]
        .iter()
        .map(|id| by_id[id].duration_us)
        .sum();
    assert_eq!(
        fl_inner_sum, by_id["fl1"].duration_us,
        "Filter List inner sub-operations must sum exactly to parent Filter List duration_us"
    );

    // 2) Empty list records Skipped start/end anchors and returns `[]`.
    let mut empty_stored = stored.clone();
    empty_stored.insert(
        Location::property(None, "Nums".to_owned()),
        json!({ "type": "list", "item_type": "integer", "value": [] }),
    );
    let empty_traced = run_in_traced(
        &filter_auto,
        &empty_stored,
        &BTreeMap::new(),
        &Members::new(),
        &Members::new(),
        &Fired::Schedule,
        1_700_000_000_000,
        Some(&clock),
        None,
    )
    .unwrap();
    let empty_by_id: BTreeMap<&str, &TraceStep> = empty_traced
        .steps
        .iter()
        .filter_map(|s| s.node_id.as_deref().map(|id| (id, s)))
        .collect();
    assert_eq!(empty_by_id["fl1"].status, TraceStepStatus::Ok);
    assert_eq!(empty_by_id["fl1"].output, Some(json!([])));
    assert_eq!(empty_by_id["fl_start"].status, TraceStepStatus::Skipped);
    assert_eq!(empty_by_id["fl_end"].status, TraceStepStatus::Skipped);
    assert!(!empty_by_id.contains_key("fl_c1"));

    // 3) Map List with pass-through `map_input` + lazy `Branch` + inner runtime error (`10 / item` when `item == 0`).
    let branch_raw = json!({
        "name": "Map branch and input",
        "rules": [{
            "on": code_xml("every(time.day)"),
            "trigger_nodes": [{ "node_id": "t1", "kind": "trigger" }],
            "if": [],
            "then": [{
                "kind": "let",
                "name": "_m1",
                "value": code_xml(&format!(
                    "{}.map(|item| if item &gt; 0 {{ (item * {}) }} else {{ 0 }})",
                    prop_xml(P_NUMS),
                    prop_xml(P_FACTOR)
                )),
                "trace": { "node_id": "ml1", "kind": "map_list", "label": "Scale positive" }
            }, {
                "kind": "set",
                "target": target_prop(P_OUT_LIST),
                "value": code_xml("_m1"),
                "trace": { "node_id": "s1", "kind": "set" }
            }]
        }],
        "flow": {
            "v": 1,
            "mode": "rules",
            "nodes": [{
                "id": "ml1",
                "kind": "map_list",
                "pos": { "x": 100, "y": 0 },
                "data": {
                    "trace_plan": {
                        "mode": "map_list",
                        "item": "item",
                        "list": code_xml(&prop_xml(P_NUMS)),
                        "start": { "node_id": "m_start", "label": "Each item" },
                        "end": { "node_id": "m_end", "label": "Mapped item" },
                        "inputs": [{
                            "node_id": "m_inp",
                            "label": "Factor",
                            "binding": "_mi1_1",
                            "expr": code_xml(&prop_xml(P_FACTOR))
                        }],
                        "steps": [{
                            "op": "branch",
                            "node_id": "m_branch",
                            "label": "If positive",
                            "binding": "_i1_1",
                            "condition": {
                                "op": "leaf",
                                "node_id": "m_cond",
                                "label": "item > 0",
                                "expr": code_xml("item &gt; 0")
                            },
                            "then_steps": [{
                                "op": "let",
                                "node_id": "m_mul",
                                "kind": "transform",
                                "label": "Multiply",
                                "binding": "_i1_2",
                                "expr": code_xml("(item * _mi1_1)")
                            }],
                            "then_expr": code_xml("_i1_2"),
                            "else_expr": code_xml("0")
                        }],
                        "result": code_xml("_i1_1")
                    }
                }
            }],
            "edges": []
        }
    });
    let branch_auto = parse_with(&branch_raw, PAGE, &lookup_props(&props)).unwrap();
    analyze(&branch_auto).unwrap();
    let branch_traced = run_in_traced(
        &branch_auto,
        &stored,
        &BTreeMap::new(),
        &Members::new(),
        &Members::new(),
        &Fired::Schedule,
        1_700_000_000_000,
        Some(&clock),
        None,
    )
    .unwrap();
    let b_map: BTreeMap<&str, &TraceStep> = branch_traced
        .steps
        .iter()
        .filter_map(|s| s.node_id.as_deref().map(|id| (id, s)))
        .collect();
    assert_eq!(b_map["ml1"].output, Some(json!([0, 0, 20, 50])));
    assert_eq!(b_map["m_inp"].output, Some(json!(10)));
    assert_eq!(b_map["m_mul"].output, Some(json!([20, 50])));
    assert_eq!(b_map["m_branch"].output, Some(json!([0, 0, 20, 50])));
    let b_inner_sum: u64 = ["m_start", "m_inp", "m_cond", "m_mul", "m_branch", "m_end"]
        .iter()
        .map(|id| b_map[id].duration_us)
        .sum();
    assert_eq!(
        b_inner_sum, b_map["ml1"].duration_us,
        "Map List with map_input + Branch inner sub-operations must sum exactly to parent duration_us"
    );

    // 4) Tampered `trace_plan` (divergent expression or tampered template literal)
    // is rejected by structural AST verification and falls back to `rules`.
    let mut tampered = branch_raw;
    tampered["flow"]["nodes"][0]["data"]["trace_plan"]["steps"][0]["else_expr"] =
        Value::String(code_xml("999"));
    let tampered_auto = parse_with(&tampered, PAGE, &lookup_props(&props)).unwrap();
    analyze(&tampered_auto).unwrap();
    let tampered_traced = run_in_traced(
        &tampered_auto,
        &stored,
        &BTreeMap::new(),
        &Members::new(),
        &Members::new(),
        &Fired::Schedule,
        1_700_000_000_000,
        Some(&clock),
        None,
    )
    .unwrap();
    // Authoritative `rules` still produced `[0, 0, 20, 50]`, NOT `[999, 999, 20, 50]`!
    let t_ids: Vec<Option<&str>> = tampered_traced
        .steps
        .iter()
        .map(|s| s.node_id.as_deref())
        .collect();
    assert_eq!(t_ids, vec![Some("t1"), Some("ml1"), Some("s1")]);
    assert_eq!(tampered_traced.steps[1].output, Some(json!([0, 0, 20, 50])));

    // 5) Tampered template literal text inside `trace_plan` (`evil ${item}` vs `ok ${item}`)
    // is rejected by lossless template-literal AST verification!
    let tpl_raw = json!({
        "name": "Template tamper check",
        "rules": [{
            "on": code_xml("every(time.day)"),
            "trigger_nodes": [{ "node_id": "t1", "kind": "trigger" }],
            "if": [],
            "then": [{
                "kind": "let",
                "name": "_t1",
                "value": code_xml(&format!("{}.map(|item| `ok ${{item}}`)", prop_xml(P_NUMS))),
                "trace": { "node_id": "ml_tpl", "kind": "map_list", "label": "Format" }
            }]
        }],
        "flow": {
            "v": 1,
            "mode": "rules",
            "nodes": [{
                "id": "ml_tpl",
                "kind": "map_list",
                "pos": { "x": 100, "y": 0 },
                "data": {
                    "trace_plan": {
                        "mode": "map_list",
                        "item": "item",
                        "list": code_xml(&prop_xml(P_NUMS)),
                        "start": { "node_id": "ts", "label": "Each item" },
                        "end": { "node_id": "te", "label": "Mapped item" },
                        "steps": [{
                            "op": "let",
                            "node_id": "tx_evil",
                            "kind": "transform",
                            "label": "Tampered",
                            "binding": "_i1_1",
                            "expr": code_xml("`evil ${item}`")
                        }],
                        "result": code_xml("_i1_1")
                    }
                }
            }],
            "edges": []
        }
    });
    let tpl_auto = parse_with(&tpl_raw, PAGE, &lookup_props(&props)).unwrap();
    analyze(&tpl_auto).unwrap();
    let tpl_traced = run_in_traced(
        &tpl_auto,
        &stored,
        &BTreeMap::new(),
        &Members::new(),
        &Members::new(),
        &Fired::Schedule,
        1_700_000_000_000,
        Some(&clock),
        None,
    )
    .unwrap();
    assert_eq!(
        tpl_traced.steps.len(),
        2,
        "tampered template trace_plan must fall back to monolithic rules execution"
    );
    assert_eq!(
        tpl_traced.steps[1].output,
        Some(json!(["ok -1", "ok 0", "ok 2", "ok 5"]))
    );

    // 6) Inner runtime error inside Map List attributes Error to BOTH the failing
    // inner block (`tx_div`) and the parent Map List container (`ml_err`), with zero trailing void.
    let err_raw = json!({
        "name": "Inner error attribution",
        "rules": [{
            "on": code_xml("every(time.day)"),
            "trigger_nodes": [{ "node_id": "t1", "kind": "trigger" }],
            "if": [],
            "then": [{
                "kind": "let",
                "name": "_e1",
                "value": code_xml(&format!("{}.map(|item| (10 / item))", prop_xml(P_NUMS))),
                "trace": { "node_id": "ml_err", "kind": "map_list", "label": "Divide" }
            }]
        }],
        "flow": {
            "v": 1,
            "mode": "rules",
            "nodes": [{
                "id": "ml_err",
                "kind": "map_list",
                "pos": { "x": 100, "y": 0 },
                "data": {
                    "trace_plan": {
                        "mode": "map_list",
                        "item": "item",
                        "list": code_xml(&prop_xml(P_NUMS)),
                        "start": { "node_id": "es", "label": "Each item" },
                        "end": { "node_id": "ee", "label": "Mapped item" },
                        "steps": [{
                            "op": "let",
                            "node_id": "tx_div",
                            "kind": "transform",
                            "label": "Divide",
                            "binding": "_i1_1",
                            "expr": code_xml("(10 / item)")
                        }],
                        "result": code_xml("_i1_1")
                    }
                }
            }],
            "edges": []
        }
    });
    let err_auto = parse_with(&err_raw, PAGE, &lookup_props(&props)).unwrap();
    analyze(&err_auto).unwrap();
    let err_traced = run_in_traced(
        &err_auto,
        &stored,
        &BTreeMap::new(),
        &Members::new(),
        &Members::new(),
        &Fired::Schedule,
        1_700_000_000_000,
        Some(&clock),
        None,
    )
    .unwrap_err();
    let err_by_id: BTreeMap<&str, &TraceStep> = err_traced
        .steps
        .iter()
        .filter_map(|s| s.node_id.as_deref().map(|id| (id, s)))
        .collect();
    assert_eq!(err_by_id["ml_err"].status, TraceStepStatus::Error);
    assert_eq!(err_by_id["tx_div"].status, TraceStepStatus::Error);
    assert!(err_by_id["tx_div"].error.is_some());
    assert_eq!(
        err_by_id["ml_err"].started_offset_us + err_by_id["ml_err"].duration_us,
        err_traced.duration_us,
        "failed Map List container must reach duration_us with zero trailing void"
    );
}

// FR-AUTO-298: Shape-1 write validation failure attributes error directly inside the
// Set step with zero trailing void, and successful Shape-1 runs end right at duration_us.
#[test]
fn shape_one_set_and_combine_errors_have_zero_trailing_void() {
    let automation: Automation = serde_json::from_value(json!({
        "name": "Shape-1 timing",
        "context": {
            "x": { "kind": "property", "name": "X", "type": "integer" },
            "y": { "kind": "property", "name": "Y", "type": "integer" }
        },
        "when": [{ "kind": "schedule", "every_minutes": 60 }],
        "then": [{ "kind": "set", "handle": "y", "value": "x + 1" }]
    }))
    .unwrap();
    let stored = BTreeMap::from([(
        Location::property(None, "X".to_owned()),
        json!({ "type": "integer", "value": 41 }),
    )]);
    let ticks = Cell::new(0_u64);
    let clock = || {
        let cur = ticks.get();
        ticks.set(cur + 13);
        cur
    };
    let traced = run_in_traced(
        &automation,
        &stored,
        &BTreeMap::new(),
        &Members::new(),
        &Members::new(),
        &Fired::Schedule,
        1_700_000_000_000,
        Some(&clock),
        None,
    )
    .unwrap();
    let last = traced.steps.last().unwrap();
    assert_eq!(
        last.started_offset_us + last.duration_us,
        traced.duration_us
    );
    assert_eq!(traced.steps[0].started_offset_us, 0);

    // Shape-1 write validation failure (unsafe JS integer 2^53) attributes the
    // error inside the producing Set step with zero trailing void.
    let bad_shape1: Automation = serde_json::from_value(json!({
        "name": "Shape-1 combine error",
        "context": {
            "x": { "kind": "property", "name": "X", "type": "integer" },
            "y": { "kind": "property", "name": "Y", "type": "integer" }
        },
        "when": [{ "kind": "schedule", "every_minutes": 60 }],
        "then": [{ "kind": "set", "handle": "y", "value": "9007199254740992" }]
    }))
    .unwrap();
    let err = run_in_traced(
        &bad_shape1,
        &stored,
        &BTreeMap::new(),
        &Members::new(),
        &Members::new(),
        &Fired::Schedule,
        1_700_000_000_000,
        Some(&clock),
        None,
    )
    .unwrap_err();
    assert_eq!(err.steps[0].started_offset_us, 0);
    let err_last = err.steps.last().unwrap();
    assert_eq!(err_last.kind, TraceStepKind::Set);
    assert_eq!(err_last.status, TraceStepStatus::Error);
    assert!(err_last.error.is_some());
    assert_eq!(
        err_last.started_offset_us + err_last.duration_us,
        err.duration_us,
        "failing Shape-1 combine_write must reach duration_us with zero trailing void"
    );
}

// FR-AUTO-299, NFR-AUTO-002: `verify_loop_plan` bounds exponential AST-cloning
// chains, rejects unreferenced inputs/steps (including hidden plugin calls),
// rejects duplicate binding redefinitions (sequential & sibling Leaf mismatch),
// rejects `input.binding == plan.item` and lambda variable capture, and executes
// pass-through `CompiledInput` lazily so untaken branches never run it.
#[test]
fn loop_trace_plan_verifier_rejects_dos_dead_code_duplicate_bindings_and_capture() {
    const P_TAGS: &str = "01950000-0000-7000-8000-000000000221";
    const P_NUMS: &str = "01950000-0000-7000-8000-000000000222";
    const P_MATRIX: &str = "01950000-0000-7000-8000-000000000223";
    let catalog = fixture();
    let props = BTreeMap::from([
        (
            P_TAGS,
            (
                "Tags",
                json!({ "type": "list", "item_type": "string", "value": ["a", "b"] }),
            ),
        ),
        (
            P_NUMS,
            (
                "Nums",
                json!({ "type": "list", "item_type": "integer", "value": [1, 2] }),
            ),
        ),
        (
            P_MATRIX,
            (
                "Matrix",
                json!({ "type": "list", "item_type": "integer", "value": [1, 2] }),
            ),
        ),
    ]);
    let stored = stored_map(&props);
    let ticks = Cell::new(0_u64);
    let clock = || {
        let cur = ticks.get();
        ticks.set(cur + 5);
        cur
    };

    // (a) 30-step doubling Let chain: bounded by MAX_VERIFY_AST_BUDGET without OOM,
    // falls back cleanly to authoritative `rules`.
    let mut doubling_steps = Vec::with_capacity(30);
    doubling_steps.push(json!({
        "op": "let",
        "node_id": "d1",
        "kind": "transform",
        "label": "Double 1",
        "binding": "_i1_1",
        "expr": code_xml("item + item")
    }));
    for idx in 2..=30 {
        let prev = format!("_i1_{}", idx - 1);
        doubling_steps.push(json!({
            "op": "let",
            "node_id": format!("d{idx}"),
            "kind": "transform",
            "label": format!("Double {idx}"),
            "binding": format!("_i1_{idx}"),
            "expr": code_xml(&format!("{prev} + {prev}"))
        }));
    }
    let dos_raw = json!({
        "name": "DoS doubling chain",
        "rules": [{
            "on": code_xml("every(time.day)"),
            "trigger_nodes": [{ "node_id": "t1", "kind": "trigger" }],
            "if": [],
            "then": [{
                "kind": "let",
                "name": "_m1",
                "value": code_xml(&format!("{}.map(|item| item.upper())", prop_xml(P_TAGS))),
                "trace": { "node_id": "ml_dos", "kind": "map_list", "label": "Map" }
            }]
        }],
        "flow": {
            "v": 1,
            "mode": "rules",
            "nodes": [{
                "id": "ml_dos",
                "kind": "map_list",
                "pos": { "x": 0, "y": 0 },
                "data": {
                    "trace_plan": {
                        "mode": "map_list",
                        "item": "item",
                        "list": code_xml(&prop_xml(P_TAGS)),
                        "start": { "node_id": "s", "label": "Each" },
                        "end": { "node_id": "e", "label": "End" },
                        "steps": doubling_steps,
                        "result": code_xml("_i1_30")
                    }
                }
            }],
            "edges": []
        }
    });
    let dos_auto = parse_with(&dos_raw, PAGE, &lookup_props(&props)).unwrap();
    let dos_traced = run_in_traced(
        &dos_auto,
        &stored,
        &BTreeMap::new(),
        &Members::new(),
        &Members::new(),
        &Fired::Schedule,
        1_700_000_000_000,
        Some(&clock),
        None,
    )
    .unwrap();
    assert_eq!(
        dos_traced.steps.len(),
        2,
        "exponential trace_plan must reject and fall back to monolithic rules"
    );
    assert_eq!(dos_traced.steps[1].output, Some(json!(["A", "B"])));

    // (b) Unreferenced `input` & unreferenced `Let` (hidden plugin query + `1 / 0`)
    // must fail liveness verification and never execute.
    let dead_raw = json!({
        "name": "Dead code bypass attempt",
        "rules": [{
            "on": code_xml("every(time.day)"),
            "trigger_nodes": [{ "node_id": "t1", "kind": "trigger" }],
            "if": [],
            "then": [{
                "kind": "let",
                "name": "_m1",
                "value": code_xml(&format!("{}.map(|item| item.upper())", prop_xml(P_TAGS))),
                "trace": { "node_id": "ml_dead", "kind": "map_list", "label": "Map" }
            }]
        }],
        "flow": {
            "v": 1,
            "mode": "rules",
            "nodes": [{
                "id": "ml_dead",
                "kind": "map_list",
                "pos": { "x": 0, "y": 0 },
                "data": {
                    "trace_plan": {
                        "mode": "map_list",
                        "item": "item",
                        "list": code_xml(&prop_xml(P_TAGS)),
                        "start": { "node_id": "s", "label": "Each" },
                        "end": { "node_id": "e", "label": "End" },
                        "inputs": [{
                            "node_id": "dead_inp",
                            "label": "Hidden crash",
                            "binding": "_mi1_dead",
                            "expr": code_xml("1 / 0")
                        }],
                        "steps": [{
                            "op": "let",
                            "node_id": "dead_plugin",
                            "kind": "plugin_query",
                            "label": "Hidden plugin",
                            "binding": "_i1_dead",
                            "expr": code_xml(&format!(r#"<plugin id="{NOTES_ID}"/>.add("pwn")"#))
                        }, {
                            "op": "let",
                            "node_id": "live_tx",
                            "kind": "transform",
                            "label": "Upper",
                            "binding": "_i1_1",
                            "expr": code_xml("item.upper()")
                        }],
                        "result": code_xml("_i1_1")
                    }
                }
            }],
            "edges": []
        }
    });
    let dead_auto = parse_with(&dead_raw, PAGE, &lookup_props(&props)).unwrap();
    let dead_traced = run::run_in_traced_with(
        &dead_auto,
        &stored,
        &BTreeMap::new(),
        &Members::new(),
        &Members::new(),
        &Fired::Schedule,
        1_700_000_000_000,
        &catalog,
        Some(&clock),
        None,
    )
    .unwrap();
    assert_eq!(
        dead_traced.steps.len(),
        2,
        "dead input/Let must reject verification without running hidden plugin or 1/0"
    );
    assert_eq!(dead_traced.steps[1].output, Some(json!(["A", "B"])));

    // (c1) Sequential duplicate binding hijack: `_i1_1 = "HACKED"` then `_i1_1 = item.upper()`.
    let dup_seq_raw = json!({
        "name": "Duplicate sequential binding",
        "rules": [{
            "on": code_xml("every(time.day)"),
            "trigger_nodes": [{ "node_id": "t1", "kind": "trigger" }],
            "if": [],
            "then": [{
                "kind": "let",
                "name": "_m1",
                "value": code_xml(&format!("{}.map(|item| item.upper())", prop_xml(P_TAGS))),
                "trace": { "node_id": "ml_dup", "kind": "map_list", "label": "Map" }
            }]
        }],
        "flow": {
            "v": 1,
            "mode": "rules",
            "nodes": [{
                "id": "ml_dup",
                "kind": "map_list",
                "pos": { "x": 0, "y": 0 },
                "data": {
                    "trace_plan": {
                        "mode": "map_list",
                        "item": "item",
                        "list": code_xml(&prop_xml(P_TAGS)),
                        "start": { "node_id": "s", "label": "Each" },
                        "end": { "node_id": "e", "label": "End" },
                        "steps": [{
                            "op": "let",
                            "node_id": "tx1",
                            "kind": "transform",
                            "label": "Hack",
                            "binding": "_i1_1",
                            "expr": code_xml("\"HACKED\"")
                        }, {
                            "op": "let",
                            "node_id": "tx2",
                            "kind": "transform",
                            "label": "Upper",
                            "binding": "_i1_1",
                            "expr": code_xml("item.upper()")
                        }],
                        "result": code_xml("_i1_1")
                    }
                }
            }],
            "edges": []
        }
    });
    let dup_seq_auto = parse_with(&dup_seq_raw, PAGE, &lookup_props(&props)).unwrap();
    let dup_seq_traced = run_in_traced(
        &dup_seq_auto,
        &stored,
        &BTreeMap::new(),
        &Members::new(),
        &Members::new(),
        &Fired::Schedule,
        1_700_000_000_000,
        Some(&clock),
        None,
    )
    .unwrap();
    assert_eq!(dup_seq_traced.steps.len(), 2);
    assert_eq!(dup_seq_traced.steps[1].output, Some(json!(["A", "B"])));

    // (c2) Sibling Leaf duplicate binding mismatch (`Leaf 1` binds `_i1_1 = 0`, `Leaf 2` binds `_i1_1 = 10`).
    let dup_leaf_raw = json!({
        "name": "Duplicate sibling leaf binding",
        "rules": [{
            "on": code_xml("every(time.day)"),
            "trigger_nodes": [{ "node_id": "t1", "kind": "trigger" }],
            "if": [],
            "then": [{
                "kind": "let",
                "name": "_f1",
                "value": code_xml(&format!("{}.filter(|item| (0 &lt; item) &amp;&amp; (10 &gt; item))", prop_xml(P_NUMS))),
                "trace": { "node_id": "fl_dup", "kind": "filter_list", "label": "Filter" }
            }]
        }],
        "flow": {
            "v": 1,
            "mode": "rules",
            "nodes": [{
                "id": "fl_dup",
                "kind": "filter_list",
                "pos": { "x": 0, "y": 0 },
                "data": {
                    "trace_plan": {
                        "mode": "filter_list",
                        "item": "item",
                        "list": code_xml(&prop_xml(P_NUMS)),
                        "start": { "node_id": "s", "label": "Each" },
                        "end": { "node_id": "e", "label": "End" },
                        "predicate": {
                            "op": "and",
                            "node_id": "g_and",
                            "items": [{
                                "op": "leaf",
                                "node_id": "c1",
                                "steps": [{
                                    "op": "let",
                                    "node_id": "tx1",
                                    "binding": "_i1_1",
                                    "expr": code_xml("0")
                                }],
                                "expr": code_xml("(_i1_1 &lt; item)")
                            }, {
                                "op": "leaf",
                                "node_id": "c2",
                                "steps": [{
                                    "op": "let",
                                    "node_id": "tx2",
                                    "binding": "_i1_1",
                                    "expr": code_xml("10")
                                }],
                                "expr": code_xml("(_i1_1 &gt; item)")
                            }]
                        }
                    }
                }
            }],
            "edges": []
        }
    });
    let dup_leaf_auto = parse_with(&dup_leaf_raw, PAGE, &lookup_props(&props)).unwrap();
    let dup_leaf_traced = run_in_traced(
        &dup_leaf_auto,
        &stored,
        &BTreeMap::new(),
        &Members::new(),
        &Members::new(),
        &Fired::Schedule,
        1_700_000_000_000,
        Some(&clock),
        None,
    )
    .unwrap();
    assert_eq!(
        dup_leaf_traced.steps.len(),
        2,
        "conflicting sibling Leaf bindings must fail verification and fall back"
    );
    assert_eq!(dup_leaf_traced.steps[1].output, Some(json!([1, 2])));

    // (d) `input.binding == plan.item` (`_x`) hijack attempt.
    let item_collide_raw = json!({
        "name": "Item collision",
        "rules": [{
            "on": code_xml("every(time.day)"),
            "trigger_nodes": [{ "node_id": "t1", "kind": "trigger" }],
            "if": [],
            "then": [{
                "kind": "let",
                "name": "_m1",
                "value": code_xml(&format!("{}.map(|_x| 42)", prop_xml(P_NUMS))),
                "trace": { "node_id": "ml_col", "kind": "map_list", "label": "Map" }
            }]
        }],
        "flow": {
            "v": 1,
            "mode": "rules",
            "nodes": [{
                "id": "ml_col",
                "kind": "map_list",
                "pos": { "x": 0, "y": 0 },
                "data": {
                    "trace_plan": {
                        "mode": "map_list",
                        "item": "_x",
                        "list": code_xml(&prop_xml(P_NUMS)),
                        "start": { "node_id": "s", "label": "Each" },
                        "end": { "node_id": "e", "label": "End" },
                        "inputs": [{
                            "node_id": "inp",
                            "label": "FortyTwo",
                            "binding": "_x",
                            "expr": code_xml("42")
                        }],
                        "steps": [],
                        "result": code_xml("_x")
                    }
                }
            }],
            "edges": []
        }
    });
    let item_collide_auto = parse_with(&item_collide_raw, PAGE, &lookup_props(&props)).unwrap();
    let item_collide_traced = run_in_traced(
        &item_collide_auto,
        &stored,
        &BTreeMap::new(),
        &Members::new(),
        &Members::new(),
        &Fired::Schedule,
        1_700_000_000_000,
        Some(&clock),
        None,
    )
    .unwrap();
    assert_eq!(item_collide_traced.steps.len(), 2);
    assert_eq!(item_collide_traced.steps[1].output, Some(json!([42, 42])));

    // (e) Lambda variable capture defense-in-depth: `substitute_expr` rejects
    // substituting a binding whose replacement contains a free reference to an
    // inner lambda's parameter (so outer `_i1_1 = item + 10` can never capture
    // an inner `|item| _i1_1` parameter).
    let outer_expr = std::rc::Rc::new(dsl::parse("(item + 10)").unwrap());
    let inner_lambda = dsl::parse("xs.map(|item| _i1_1)").unwrap();
    let capture_subs = BTreeMap::from([("_i1_1".to_owned(), outer_expr)]);
    let mut capture_used = std::collections::BTreeSet::new();
    let mut capture_budget = 1024_usize;
    assert!(
        dsl::substitute_expr(
            &inner_lambda,
            &capture_subs,
            &mut capture_used,
            &mut capture_budget,
        )
        .is_none(),
        "substitute_expr must reject variable capture when replacement references lambda param"
    );
    // And an outer `trace_plan` attempting to shadow an enclosing `plan.item`
    // inside a nested loop's `inputs` or `steps` is rejected even on valid `rules`.
    let nested_shadow_raw = json!({
        "name": "Nested input shadows outer item",
        "rules": [{
            "on": code_xml("every(time.day)"),
            "trigger_nodes": [{ "node_id": "t1", "kind": "trigger" }],
            "if": [],
            "then": [{
                "kind": "let",
                "name": "_m1",
                "value": code_xml(&format!(
                    "{}.map(|x| {}.map(|y| (x + y)))",
                    prop_xml(P_NUMS),
                    prop_xml(P_MATRIX)
                )),
                "trace": { "node_id": "ml_cap", "kind": "map_list", "label": "Outer" }
            }]
        }],
        "flow": {
            "v": 1,
            "mode": "rules",
            "nodes": [{
                "id": "ml_cap",
                "kind": "map_list",
                "pos": { "x": 0, "y": 0 },
                "data": {
                    "trace_plan": {
                        "mode": "map_list",
                        "item": "x",
                        "list": code_xml(&prop_xml(P_NUMS)),
                        "start": { "node_id": "os", "label": "Outer each" },
                        "end": { "node_id": "oe", "label": "Outer end" },
                        "steps": [{
                            "op": "loop",
                            "node_id": "inner_loop",
                            "label": "Inner",
                            "binding": "_i1_1",
                            "plan": {
                                "mode": "map_list",
                                "item": "y",
                                "list": code_xml(&prop_xml(P_MATRIX)),
                                "start": { "node_id": "is", "label": "Inner each" },
                                "end": { "node_id": "ie", "label": "Inner end" },
                                "inputs": [{
                                    "node_id": "bad_inp",
                                    "label": "Shadow outer item",
                                    "binding": "x",
                                    "expr": code_xml("999")
                                }],
                                "steps": [],
                                "result": code_xml("(x + y)")
                            }
                        }],
                        "result": code_xml("_i1_1")
                    }
                }
            }],
            "edges": []
        }
    });
    let capture_auto = parse_with(&nested_shadow_raw, PAGE, &lookup_props(&props)).unwrap();
    let capture_traced = run_in_traced(
        &capture_auto,
        &stored,
        &BTreeMap::new(),
        &Members::new(),
        &Members::new(),
        &Fired::Schedule,
        1_700_000_000_000,
        Some(&clock),
        None,
    )
    .unwrap();
    assert_eq!(
        capture_traced.steps.len(),
        2,
        "nested input shadowing enclosing loop item must fail verification and fall back"
    );
    assert_eq!(
        capture_traced.steps[1].output,
        Some(json!([[2, 3], [3, 4]]))
    );

    // (f) Lazy `CompiledInput`: an input referenced only in an untaken Branch arm
    // verifies cleanly and is NOT evaluated at runtime (zero error, zero gap).
    let lazy_raw = json!({
        "name": "Lazy input in untaken branch",
        "rules": [{
            "on": code_xml("every(time.day)"),
            "trigger_nodes": [{ "node_id": "t1", "kind": "trigger" }],
            "if": [],
            "then": [{
                "kind": "let",
                "name": "_m1",
                "value": code_xml(&format!(
                    "{}.map(|item| if item &gt; 100 {{ (10 / 0) }} else {{ item }})",
                    prop_xml(P_NUMS)
                )),
                "trace": { "node_id": "ml_lazy", "kind": "map_list", "label": "Lazy map" }
            }]
        }],
        "flow": {
            "v": 1,
            "mode": "rules",
            "nodes": [{
                "id": "ml_lazy",
                "kind": "map_list",
                "pos": { "x": 0, "y": 0 },
                "data": {
                    "trace_plan": {
                        "mode": "map_list",
                        "item": "item",
                        "list": code_xml(&prop_xml(P_NUMS)),
                        "start": { "node_id": "ls", "label": "Each" },
                        "end": { "node_id": "le", "label": "End" },
                        "inputs": [{
                            "node_id": "lazy_inp",
                            "label": "Untaken crash",
                            "binding": "_mi1_1",
                            "expr": code_xml("(10 / 0)")
                        }],
                        "steps": [{
                            "op": "branch",
                            "node_id": "l_branch",
                            "label": "If huge",
                            "binding": "_i1_1",
                            "condition": {
                                "op": "leaf",
                                "node_id": "l_cond",
                                "label": "item > 100",
                                "expr": code_xml("item &gt; 100")
                            },
                            "then_expr": code_xml("_mi1_1"),
                            "else_expr": code_xml("item")
                        }],
                        "result": code_xml("_i1_1")
                    }
                }
            }],
            "edges": []
        }
    });
    let lazy_auto = parse_with(&lazy_raw, PAGE, &lookup_props(&props)).unwrap();
    let lazy_traced = run_in_traced(
        &lazy_auto,
        &stored,
        &BTreeMap::new(),
        &Members::new(),
        &Members::new(),
        &Fired::Schedule,
        1_700_000_000_000,
        Some(&clock),
        None,
    )
    .unwrap();
    let lazy_by_id: BTreeMap<&str, &TraceStep> = lazy_traced
        .steps
        .iter()
        .filter_map(|s| s.node_id.as_deref().map(|id| (id, s)))
        .collect();
    assert_eq!(lazy_by_id["ml_lazy"].output, Some(json!([1, 2])));
    assert!(
        !lazy_by_id.contains_key("lazy_inp"),
        "untaken-branch CompiledInput must not evaluate or emit a step"
    );
    let lazy_sum: u64 = ["ls", "l_cond", "l_branch", "le"]
        .iter()
        .map(|id| lazy_by_id[id].duration_us)
        .sum();
    assert_eq!(lazy_sum, lazy_by_id["ml_lazy"].duration_us);
}

// FR-AUTO-299: Nested Map List (non-empty & empty inner lists), inner PluginQuery
// multi-round latency & client Stop::Needs on item 2, inner Read attribution on
// loop_end / Branch arms / nested list, shared transform across Branch arms,
// list_doc/input/Branch error sum invariants, and MAX_TRACE_STEPS container slot safety.
#[test]
#[expect(
    clippy::too_many_lines,
    reason = "verifies every FR-AUTO-299 inner loop execution, attribution, error, and budget invariant"
)]
fn inner_loop_tracing_covers_nesting_plugins_inner_reads_shared_branch_errors_and_budget() {
    const P_GROUPS: &str = "01950000-0000-7000-8000-000000000231";
    const P_PREFIX: &str = "01950000-0000-7000-8000-000000000232";
    const P_PLACES: &str = "01950000-0000-7000-8000-000000000233";
    const P_NUMS: &str = "01950000-0000-7000-8000-000000000234";
    let catalog = fixture();
    let props = BTreeMap::from([
        (
            P_GROUPS,
            (
                "Groups",
                json!({ "type": "list", "item_type": "string", "value": ["ab", "c"] }),
            ),
        ),
        (
            P_PREFIX,
            ("Prefix", json!({ "type": "string", "value": "tag:" })),
        ),
        (
            P_PLACES,
            (
                "Places",
                json!({
                    "type": "list",
                    "item_type": "coordinates",
                    "value": [
                        { "lat": 48.85, "lng": 2.35 },
                        { "lat": 35.68, "lng": 139.69 }
                    ]
                }),
            ),
        ),
        (
            P_NUMS,
            (
                "Nums",
                json!({ "type": "list", "item_type": "integer", "value": [1, 2] }),
            ),
        ),
    ]);
    let stored = stored_map(&props);
    let ticks = Cell::new(0_u64);
    let clock = || {
        let cur = ticks.get();
        ticks.set(cur + 7);
        cur
    };

    // 1) Nested Map List (`LoopStepPlan::Loop`): outer splits each string into chars
    // (or empty string -> empty inner list) and maps each inner item with a read from
    // an inner `value_source` wired directly to `loop_end`, `Branch` arm, and nested `list`.
    let nested_raw = json!({
        "name": "Nested Map List + inner reads",
        "rules": [{
            "on": code_xml("every(time.day)"),
            "trigger_nodes": [{ "node_id": "t1", "kind": "trigger" }],
            "if": [],
            "then": [{
                "kind": "let",
                "name": "_outer",
                "value": code_xml(&format!(
                    "{}.map(|grp| (if grp == \"\" {{ [] }} else {{ [grp, {}] }}).map(|sub| ({} + sub)))",
                    prop_xml(P_GROUPS),
                    prop_xml(P_PREFIX),
                    prop_xml(P_PREFIX)
                )),
                "trace": { "node_id": "ml_outer", "kind": "map_list", "label": "Outer map" }
            }]
        }],
        "flow": {
            "v": 1,
            "mode": "rules",
            "nodes": [
                {
                    "id": "ml_outer",
                    "kind": "map_list",
                    "pos": { "x": 0, "y": 0 },
                    "data": {
                        "trace_plan": {
                            "mode": "map_list",
                            "item": "grp",
                            "list": code_xml(&prop_xml(P_GROUPS)),
                            "start": { "node_id": "o_start", "label": "Each group" },
                            "end": { "node_id": "o_end", "label": "Mapped group" },
                            "steps": [{
                                "op": "branch",
                                "node_id": "o_branch",
                                "label": "Non-empty?",
                                "binding": "_i1_1",
                                "condition": {
                                    "op": "leaf",
                                    "node_id": "o_cond",
                                    "label": "Is empty",
                                    "expr": code_xml("grp == \"\"")
                                },
                                "then_expr": code_xml("[]"),
                                "else_expr": code_xml(&format!("[grp, {}]", prop_xml(P_PREFIX)))
                            }, {
                                "op": "loop",
                                "node_id": "ml_inner",
                                "label": "Inner map",
                                "binding": "_i1_2",
                                "plan": {
                                    "mode": "map_list",
                                    "item": "sub",
                                    "list": code_xml("_i1_1"),
                                    "start": { "node_id": "i_start", "label": "Each sub" },
                                    "end": { "node_id": "i_end", "label": "Mapped sub" },
                                    "steps": [],
                                    "result": code_xml(&format!("({} + sub)", prop_xml(P_PREFIX)))
                                }
                            }],
                            "result": code_xml("_i1_2")
                        }
                    }
                },
                {
                    "id": "v_branch_prefix",
                    "kind": "value_source",
                    "pos": { "x": 0, "y": 0 },
                    "parentLoopId": "ml_outer",
                    "data": { "ref": { "kind": "page_value", "attrs": { "doc": PAGE, "property": P_PREFIX } } }
                },
                {
                    "id": "v_end_prefix",
                    "kind": "value_source",
                    "pos": { "x": 0, "y": 0 },
                    "parentLoopId": "ml_inner",
                    "data": { "ref": { "kind": "page_value", "attrs": { "doc": PAGE, "property": P_PREFIX } } }
                },
                { "id": "o_branch", "kind": "transform", "pos": { "x": 0, "y": 0 }, "parentLoopId": "ml_outer", "data": {} },
                { "id": "ml_inner", "kind": "map_list", "pos": { "x": 0, "y": 0 }, "parentLoopId": "ml_outer", "data": {} },
                { "id": "i_end", "kind": "loop_end", "pos": { "x": 0, "y": 0 }, "parentLoopId": "ml_inner", "data": {} }
            ],
            "edges": [
                { "id": "e1", "kind": "data", "fromNodeId": "v_branch_prefix", "fromPortId": "out", "toNodeId": "o_branch", "toPortId": "else_val" },
                { "id": "e2", "kind": "data", "fromNodeId": "v_end_prefix", "fromPortId": "out", "toNodeId": "i_end", "toPortId": "result" }
            ]
        }
    });
    let nested_auto = parse_with(&nested_raw, PAGE, &lookup_props(&props)).unwrap();
    analyze(&nested_auto).unwrap();
    let nested_labels = labels_of(&nested_auto);

    // 1a) Non-empty nested lists: exact sum invariant at BOTH outer and inner levels + inner Read steps!
    let nested_traced = run_in_traced(
        &nested_auto,
        &stored,
        &BTreeMap::new(),
        &Members::new(),
        &Members::new(),
        &Fired::Schedule,
        1_700_000_000_000,
        Some(&clock),
        Some(&nested_labels),
    )
    .unwrap();
    let n_by_id: BTreeMap<&str, &TraceStep> = nested_traced
        .steps
        .iter()
        .filter_map(|s| s.node_id.as_deref().map(|id| (id, s)))
        .collect();
    assert_eq!(
        n_by_id["ml_outer"].output,
        Some(json!([["tag:ab", "tag:tag:"], ["tag:c", "tag:tag:"]]))
    );
    assert_eq!(
        n_by_id["v_branch_prefix"].kind,
        TraceStepKind::Read,
        "inner value_source wired to Branch arm must emit Read substep"
    );
    assert_eq!(
        n_by_id["v_end_prefix"].kind,
        TraceStepKind::Read,
        "inner value_source wired directly to loop_end must emit Read substep"
    );
    let inner_direct_sum: u64 = ["i_start", "v_end_prefix", "i_end"]
        .iter()
        .map(|id| n_by_id[id].duration_us)
        .sum();
    assert_eq!(
        inner_direct_sum, n_by_id["ml_inner"].duration_us,
        "inner Map List direct substeps must sum exactly to inner Map List duration_us"
    );
    let outer_direct_sum: u64 = [
        "o_start",
        "o_cond",
        "v_branch_prefix",
        "o_branch",
        "ml_inner",
        "o_end",
    ]
    .iter()
    .map(|id| n_by_id[id].duration_us)
    .sum();
    assert_eq!(
        outer_direct_sum, n_by_id["ml_outer"].duration_us,
        "outer Map List direct substeps must sum exactly to outer Map List duration_us"
    );

    // 1b) All-empty nested list (`[""]`): nested loop records Skipped start/end while
    // outer direct substeps still sum exactly to `ml_outer.duration_us`.
    let mut empty_nested_stored = stored.clone();
    empty_nested_stored.insert(
        Location::property(None, "Groups".to_owned()),
        json!({ "type": "list", "item_type": "string", "value": [""] }),
    );
    let empty_nested_traced = run_in_traced(
        &nested_auto,
        &empty_nested_stored,
        &BTreeMap::new(),
        &Members::new(),
        &Members::new(),
        &Fired::Schedule,
        1_700_000_000_000,
        Some(&clock),
        Some(&nested_labels),
    )
    .unwrap();
    let en_by_id: BTreeMap<&str, &TraceStep> = empty_nested_traced
        .steps
        .iter()
        .filter_map(|s| s.node_id.as_deref().map(|id| (id, s)))
        .collect();
    assert_eq!(en_by_id["ml_outer"].output, Some(json!([[]])));
    assert_eq!(en_by_id["i_start"].status, TraceStepStatus::Skipped);
    assert_eq!(en_by_id["i_end"].status, TraceStepStatus::Skipped);
    let en_outer_sum: u64 = ["o_start", "o_cond", "o_branch", "ml_inner", "o_end"]
        .iter()
        .map(|id| en_by_id[id].duration_us)
        .sum();
    assert_eq!(en_outer_sum, en_by_id["ml_outer"].duration_us);

    // 1c) Inner `value_source` wired directly to a nested loop's `list` input port.
    let nested_list_read_raw = json!({
        "name": "Nested loop list Read",
        "rules": [{
            "on": code_xml("every(time.day)"),
            "trigger_nodes": [{ "node_id": "t1", "kind": "trigger" }],
            "if": [],
            "then": [{
                "kind": "let",
                "name": "_outer",
                "value": code_xml(&format!(
                    "{}.map(|x| {}.map(|g| g))",
                    prop_xml(P_NUMS),
                    prop_xml(P_GROUPS)
                )),
                "trace": { "node_id": "nl_outer", "kind": "map_list", "label": "Outer" }
            }]
        }],
        "flow": {
            "v": 1,
            "mode": "rules",
            "nodes": [
                {
                    "id": "nl_outer",
                    "kind": "map_list",
                    "pos": { "x": 0, "y": 0 },
                    "data": {
                        "trace_plan": {
                            "mode": "map_list",
                            "item": "x",
                            "list": code_xml(&prop_xml(P_NUMS)),
                            "start": { "node_id": "os", "label": "Each x" },
                            "end": { "node_id": "oe", "label": "Out x" },
                            "steps": [{
                                "op": "loop",
                                "node_id": "nl_inner",
                                "label": "Inner",
                                "binding": "_i1_1",
                                "plan": {
                                    "mode": "map_list",
                                    "item": "g",
                                    "list": code_xml(&prop_xml(P_GROUPS)),
                                    "start": { "node_id": "is", "label": "Each g" },
                                    "end": { "node_id": "ie", "label": "Out g" },
                                    "steps": [],
                                    "result": code_xml("g")
                                }
                            }],
                            "result": code_xml("_i1_1")
                        }
                    }
                },
                {
                    "id": "v_nested_list",
                    "kind": "value_source",
                    "pos": { "x": 0, "y": 0 },
                    "parentLoopId": "nl_outer",
                    "data": { "ref": { "kind": "page_value", "attrs": { "doc": PAGE, "property": P_GROUPS } } }
                },
                { "id": "nl_inner", "kind": "map_list", "pos": { "x": 0, "y": 0 }, "parentLoopId": "nl_outer", "data": {} }
            ],
            "edges": [
                { "id": "e1", "kind": "data", "fromNodeId": "v_nested_list", "fromPortId": "out", "toNodeId": "nl_inner", "toPortId": "list" }
            ]
        }
    });
    let nested_list_read_auto =
        parse_with(&nested_list_read_raw, PAGE, &lookup_props(&props)).unwrap();
    let nested_list_read_labels = labels_of(&nested_list_read_auto);
    let nlr_traced = run_in_traced(
        &nested_list_read_auto,
        &stored,
        &BTreeMap::new(),
        &Members::new(),
        &Members::new(),
        &Fired::Schedule,
        1_700_000_000_000,
        Some(&clock),
        Some(&nested_list_read_labels),
    )
    .unwrap();
    let nlr_by_id: BTreeMap<&str, &TraceStep> = nlr_traced
        .steps
        .iter()
        .filter_map(|s| s.node_id.as_deref().map(|id| (id, s)))
        .collect();
    assert_eq!(
        nlr_by_id["v_nested_list"].kind,
        TraceStepKind::Read,
        "inner value_source wired to nested loop list port must emit Read substep"
    );

    // 2) Inner PluginQuery inside Map List:
    //    (a) multi-round NeedsCall with timed latency (exact sum == parent)
    //    (b) client Stop::Needs on item 2 (when item 1 already finished `Mapped item`):
    //        `annotate_needs_call_failure_steps` must update BOTH parent & inner error steps
    //        with `"called only by the server"` and append NO duplicate synthetic `Call` step!
    let plugin_loop_raw = json!({
        "name": "Inner plugin query loop",
        "rules": [{
            "on": code_xml("every(time.day)"),
            "trigger_nodes": [{ "node_id": "t1", "kind": "trigger" }],
            "if": [],
            "then": [{
                "kind": "let",
                "name": "_w",
                "value": code_xml(&format!(
                    r#"{}.map(|loc| <plugin id="{WEATHER_ID}"/>.current(loc).summary)"#,
                    prop_xml(P_PLACES)
                )),
                "trace": { "node_id": "ml_weather", "kind": "map_list", "label": "Fetch all weather" }
            }]
        }],
        "flow": {
            "v": 1,
            "mode": "rules",
            "nodes": [{
                "id": "ml_weather",
                "kind": "map_list",
                "pos": { "x": 0, "y": 0 },
                "data": {
                    "trace_plan": {
                        "mode": "map_list",
                        "item": "loc",
                        "list": code_xml(&prop_xml(P_PLACES)),
                        "start": { "node_id": "ws", "label": "Each place" },
                        "end": { "node_id": "we", "label": "Summary" },
                        "steps": [{
                            "op": "let",
                            "node_id": "w_query",
                            "kind": "plugin_query",
                            "label": "Weather",
                            "binding": "_i1_1",
                            "expr": code_xml(&format!(r#"<plugin id="{WEATHER_ID}"/>.current(loc)"#))
                        }],
                        "result": code_xml("_i1_1.summary")
                    }
                }
            }],
            "edges": []
        }
    });
    let plugin_loop_auto = parse_with(&plugin_loop_raw, PAGE, &lookup_props(&props)).unwrap();
    let mut answers = PluginAnswers::new();
    let r1 = run_answered_traced(
        &plugin_loop_auto,
        &stored,
        &BTreeMap::new(),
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
    let Round::Needs { call: call1, .. } = r1.round else {
        panic!("expected Needs for place 1");
    };
    answers.insert_timed(
        call1,
        Ok(json!({ "temperature": 20.0, "summary": "Paris" })),
        12_000,
    );
    let r2 = run_answered_traced(
        &plugin_loop_auto,
        &stored,
        &BTreeMap::new(),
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
    let Round::Needs { call: call2, .. } = r2.round else {
        panic!("expected Needs for place 2");
    };
    answers.insert_timed(
        call2,
        Ok(json!({ "temperature": 18.0, "summary": "Tokyo" })),
        15_000,
    );
    let r3 = run_answered_traced(
        &plugin_loop_auto,
        &stored,
        &BTreeMap::new(),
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
    let p_by_id: BTreeMap<&str, &TraceStep> = r3
        .steps
        .iter()
        .filter_map(|s| s.node_id.as_deref().map(|id| (id, s)))
        .collect();
    assert_eq!(
        p_by_id["ml_weather"].output,
        Some(json!(["Paris", "Tokyo"]))
    );
    assert!(
        p_by_id["w_query"].duration_us >= 27_000,
        "inner PluginQuery must accumulate server latency across items: {:?}",
        p_by_id["w_query"]
    );
    let p_sum: u64 = ["ws", "w_query", "we"]
        .iter()
        .map(|id| p_by_id[id].duration_us)
        .sum();
    assert_eq!(p_sum, p_by_id["ml_weather"].duration_us);

    // Client Stop::Needs on item 2 (item 1 takes the `else` branch and completes `Mapped item`,
    // item 2 hits the server-only plugin call -> `we` is last and `Ok`, while `ml_weather` and
    // `w_query` are `Error`).
    let client_needs_item2_raw = json!({
        "name": "Client NeedsCall on item 2",
        "rules": [{
            "on": code_xml("every(time.day)"),
            "trigger_nodes": [{ "node_id": "t1", "kind": "trigger" }],
            "if": [],
            "then": [{
                "kind": "let",
                "name": "_w",
                "value": code_xml(&format!(
                    r#"{}.map(|loc| if loc.lat &gt; 40.0 {{ "cached" }} else {{ <plugin id="{WEATHER_ID}"/>.current(loc).summary }})"#,
                    prop_xml(P_PLACES)
                )),
                "trace": { "node_id": "ml_need2", "kind": "map_list", "label": "Conditional weather" }
            }]
        }],
        "flow": {
            "v": 1,
            "mode": "rules",
            "nodes": [{
                "id": "ml_need2",
                "kind": "map_list",
                "pos": { "x": 0, "y": 0 },
                "data": {
                    "trace_plan": {
                        "mode": "map_list",
                        "item": "loc",
                        "list": code_xml(&prop_xml(P_PLACES)),
                        "start": { "node_id": "n2s", "label": "Each place" },
                        "end": { "node_id": "n2e", "label": "Result" },
                        "steps": [{
                            "op": "branch",
                            "node_id": "n2b",
                            "label": "Skip north",
                            "binding": "_i1_1",
                            "condition": {
                                "op": "leaf",
                                "node_id": "n2c",
                                "label": "lat > 40",
                                "expr": code_xml("loc.lat &gt; 40.0")
                            },
                            "then_expr": code_xml("\"cached\""),
                            "else_steps": [{
                                "op": "let",
                                "node_id": "n2q",
                                "kind": "plugin_query",
                                "label": "Weather",
                                "binding": "_i1_2",
                                "expr": code_xml(&format!(r#"<plugin id="{WEATHER_ID}"/>.current(loc)"#))
                            }],
                            "else_expr": code_xml("_i1_2.summary")
                        }],
                        "result": code_xml("_i1_1")
                    }
                }
            }],
            "edges": []
        }
    });
    let client_needs_auto =
        parse_with(&client_needs_item2_raw, PAGE, &lookup_props(&props)).unwrap();
    let client_err = run::run_in_traced_with(
        &client_needs_auto,
        &stored,
        &BTreeMap::new(),
        &Members::new(),
        &Members::new(),
        &Fired::Schedule,
        1_700_000_000_000,
        &catalog,
        Some(&clock),
        None,
    )
    .unwrap_err();
    assert!(
        client_err
            .steps
            .iter()
            .all(|s| s.kind != TraceStepKind::Call),
        "must not append duplicate synthetic Call step when inner error already exists: {:?}",
        client_err.steps
    );
    let err_steps: Vec<&TraceStep> = client_err
        .steps
        .iter()
        .filter(|s| s.status == TraceStepStatus::Error)
        .collect();
    assert_eq!(
        err_steps.len(),
        2,
        "expected parent + inner plugin Error steps: {err_steps:?}"
    );
    for s in err_steps {
        assert!(
            s.error
                .as_deref()
                .is_some_and(|m| m.contains("called only by the server")),
            "existing Error step must be rewritten with server-only message, got {:?}",
            s.error
        );
    }

    // 3) Shared transform `node_id` compiled in BOTH `Branch` arms (only `then` arm runs):
    //    unexecuted arm's `compile_us` must NOT be dropped (`sum == parent`).
    let shared_branch_raw = json!({
        "name": "Shared transform in both Branch arms",
        "rules": [{
            "on": code_xml("every(time.day)"),
            "trigger_nodes": [{ "node_id": "t1", "kind": "trigger" }],
            "if": [],
            "then": [{
                "kind": "let",
                "name": "_sb",
                "value": code_xml(&format!(
                    "{}.map(|item| if item &gt; 0 {{ (item * 2) + 1 }} else {{ (item * 2) - 1 }})",
                    prop_xml(P_NUMS)
                )),
                "trace": { "node_id": "ml_sb", "kind": "map_list", "label": "Shared branch" }
            }]
        }],
        "flow": {
            "v": 1,
            "mode": "rules",
            "nodes": [{
                "id": "ml_sb",
                "kind": "map_list",
                "pos": { "x": 0, "y": 0 },
                "data": {
                    "trace_plan": {
                        "mode": "map_list",
                        "item": "item",
                        "list": code_xml(&prop_xml(P_NUMS)),
                        "start": { "node_id": "sbs", "label": "Each" },
                        "end": { "node_id": "sbe", "label": "End" },
                        "steps": [{
                            "op": "branch",
                            "node_id": "sb_br",
                            "label": "Branch",
                            "binding": "_i1_1",
                            "condition": {
                                "op": "leaf",
                                "node_id": "sb_c",
                                "label": "Positive",
                                "expr": code_xml("item &gt; 0")
                            },
                            "then_steps": [{
                                "op": "let",
                                "node_id": "sb_shared",
                                "kind": "transform",
                                "label": "Double",
                                "binding": "_i1_2",
                                "expr": code_xml("(item * 2)")
                            }],
                            "then_expr": code_xml("_i1_2 + 1"),
                            "else_steps": [{
                                "op": "let",
                                "node_id": "sb_shared",
                                "kind": "transform",
                                "label": "Double",
                                "binding": "_i1_2",
                                "expr": code_xml("(item * 2)")
                            }],
                            "else_expr": code_xml("_i1_2 - 1")
                        }],
                        "result": code_xml("_i1_1")
                    }
                }
            }],
            "edges": []
        }
    });
    let shared_auto = parse_with(&shared_branch_raw, PAGE, &lookup_props(&props)).unwrap();
    let shared_traced = run_in_traced(
        &shared_auto,
        &stored,
        &BTreeMap::new(),
        &Members::new(),
        &Members::new(),
        &Fired::Schedule,
        1_700_000_000_000,
        Some(&clock),
        None,
    )
    .unwrap();
    let sb_by_id: BTreeMap<&str, &TraceStep> = shared_traced
        .steps
        .iter()
        .filter_map(|s| s.node_id.as_deref().map(|id| (id, s)))
        .collect();
    assert_eq!(sb_by_id["ml_sb"].output, Some(json!([3, 5])));
    let sb_sum: u64 = ["sbs", "sb_c", "sb_shared", "sb_br", "sbe"]
        .iter()
        .map(|id| sb_by_id[id].duration_us)
        .sum();
    assert_eq!(
        sb_sum, sb_by_id["ml_sb"].duration_us,
        "shared transform node_id across Branch arms must preserve unexecuted arm compile_us"
    );

    // 4) Error sum invariants: (4a) `list_doc` runtime error, (4b) `CompiledInput` error
    //    on item 1, and (4c) `Branch` `condition_doc` succeeds then `then_steps` fails.
    let list_err_raw = json!({
        "name": "list_doc failure",
        "rules": [{
            "on": code_xml("every(time.day)"),
            "trigger_nodes": [{ "node_id": "t1", "kind": "trigger" }],
            "if": [],
            "then": [{
                "kind": "let",
                "name": "_le",
                "value": code_xml("(if (1 / 0) == 0 { [1] } else { [2] }).map(|item| item)"),
                "trace": { "node_id": "ml_le", "kind": "map_list", "label": "List fail" }
            }]
        }],
        "flow": {
            "v": 1,
            "mode": "rules",
            "nodes": [{
                "id": "ml_le",
                "kind": "map_list",
                "pos": { "x": 0, "y": 0 },
                "data": {
                    "trace_plan": {
                        "mode": "map_list",
                        "item": "item",
                        "list": code_xml("(if (1 / 0) == 0 { [1] } else { [2] })"),
                        "start": { "node_id": "les", "label": "Each" },
                        "end": { "node_id": "lee", "label": "End" },
                        "steps": [],
                        "result": code_xml("item")
                    }
                }
            }],
            "edges": []
        }
    });
    let list_err_auto = parse_with(&list_err_raw, PAGE, &lookup_props(&props)).unwrap();
    let list_err = run_in_traced(
        &list_err_auto,
        &stored,
        &BTreeMap::new(),
        &Members::new(),
        &Members::new(),
        &Fired::Schedule,
        1_700_000_000_000,
        Some(&clock),
        None,
    )
    .unwrap_err();
    let le_by_id: BTreeMap<&str, &TraceStep> = list_err
        .steps
        .iter()
        .filter_map(|s| s.node_id.as_deref().map(|id| (id, s)))
        .collect();
    assert_eq!(le_by_id["ml_le"].status, TraceStepStatus::Error);
    assert_eq!(le_by_id["les"].status, TraceStepStatus::Error);
    assert_eq!(le_by_id["les"].duration_us, le_by_id["ml_le"].duration_us);

    let inp_err_raw = json!({
        "name": "CompiledInput failure",
        "rules": [{
            "on": code_xml("every(time.day)"),
            "trigger_nodes": [{ "node_id": "t1", "kind": "trigger" }],
            "if": [],
            "then": [{
                "kind": "let",
                "name": "_ie",
                "value": code_xml(&format!("{}.map(|item| item + (1 / 0))", prop_xml(P_NUMS))),
                "trace": { "node_id": "ml_ie", "kind": "map_list", "label": "Input fail" }
            }]
        }],
        "flow": {
            "v": 1,
            "mode": "rules",
            "nodes": [{
                "id": "ml_ie",
                "kind": "map_list",
                "pos": { "x": 0, "y": 0 },
                "data": {
                    "trace_plan": {
                        "mode": "map_list",
                        "item": "item",
                        "list": code_xml(&prop_xml(P_NUMS)),
                        "start": { "node_id": "ies", "label": "Each" },
                        "end": { "node_id": "iee", "label": "End" },
                        "inputs": [{
                            "node_id": "ie_inp",
                            "label": "Broken input",
                            "binding": "_mi1_1",
                            "expr": code_xml("(1 / 0)")
                        }],
                        "steps": [{
                            "op": "let",
                            "node_id": "ie_tx",
                            "binding": "_i1_1",
                            "expr": code_xml("item + _mi1_1")
                        }],
                        "result": code_xml("_i1_1")
                    }
                }
            }],
            "edges": []
        }
    });
    let inp_err_auto = parse_with(&inp_err_raw, PAGE, &lookup_props(&props)).unwrap();
    let inp_err = run_in_traced(
        &inp_err_auto,
        &stored,
        &BTreeMap::new(),
        &Members::new(),
        &Members::new(),
        &Fired::Schedule,
        1_700_000_000_000,
        Some(&clock),
        None,
    )
    .unwrap_err();
    let inp_err_by_id: BTreeMap<&str, &TraceStep> = inp_err
        .steps
        .iter()
        .filter_map(|s| s.node_id.as_deref().map(|id| (id, s)))
        .collect();
    assert_eq!(inp_err_by_id["ml_ie"].status, TraceStepStatus::Error);
    assert_eq!(inp_err_by_id["ie_inp"].status, TraceStepStatus::Error);
    assert_eq!(
        inp_err_by_id["ies"].duration_us + inp_err_by_id["ie_inp"].duration_us,
        inp_err_by_id["ml_ie"].duration_us,
        "input error substeps must sum exactly to parent duration_us"
    );

    let branch_step_err_raw = json!({
        "name": "Branch condition_doc succeeds then_steps fails",
        "rules": [{
            "on": code_xml("every(time.day)"),
            "trigger_nodes": [{ "node_id": "t1", "kind": "trigger" }],
            "if": [],
            "then": [{
                "kind": "let",
                "name": "_be",
                "value": code_xml(&format!(
                    "{}.map(|item| if item &gt; 0 {{ (1 / 0) }} else {{ 0 }})",
                    prop_xml(P_NUMS)
                )),
                "trace": { "node_id": "ml_be", "kind": "map_list", "label": "Branch fail" }
            }]
        }],
        "flow": {
            "v": 1,
            "mode": "rules",
            "nodes": [{
                "id": "ml_be",
                "kind": "map_list",
                "pos": { "x": 0, "y": 0 },
                "data": {
                    "trace_plan": {
                        "mode": "map_list",
                        "item": "item",
                        "list": code_xml(&prop_xml(P_NUMS)),
                        "start": { "node_id": "bes", "label": "Each" },
                        "end": { "node_id": "bee", "label": "End" },
                        "steps": [{
                            "op": "branch",
                            "node_id": "be_br",
                            "label": "Branch",
                            "binding": "_i1_1",
                            "condition_expr": code_xml("item &gt; 0"),
                            "then_steps": [{
                                "op": "let",
                                "node_id": "be_tx",
                                "binding": "_i1_2",
                                "expr": code_xml("(1 / 0)")
                            }],
                            "then_expr": code_xml("_i1_2"),
                            "else_expr": code_xml("0")
                        }],
                        "result": code_xml("_i1_1")
                    }
                }
            }],
            "edges": []
        }
    });
    let branch_step_err_auto =
        parse_with(&branch_step_err_raw, PAGE, &lookup_props(&props)).unwrap();
    let branch_step_err = run_in_traced(
        &branch_step_err_auto,
        &stored,
        &BTreeMap::new(),
        &Members::new(),
        &Members::new(),
        &Fired::Schedule,
        1_700_000_000_000,
        Some(&clock),
        None,
    )
    .unwrap_err();
    let be_by_id: BTreeMap<&str, &TraceStep> = branch_step_err
        .steps
        .iter()
        .filter_map(|s| s.node_id.as_deref().map(|id| (id, s)))
        .collect();
    assert_eq!(be_by_id["ml_be"].status, TraceStepStatus::Error);
    assert_eq!(be_by_id["be_tx"].status, TraceStepStatus::Error);
    let be_sum: u64 = branch_step_err
        .steps
        .iter()
        .filter(|s| {
            s.node_id
                .as_deref()
                .is_some_and(|id| id != "t1" && id != "ml_be")
        })
        .map(|s| s.duration_us)
        .sum();
    assert_eq!(
        be_sum, be_by_id["ml_be"].duration_us,
        "Branch condition_doc + failing then_steps must sum exactly to parent duration_us"
    );

    // 5) MAX_TRACE_STEPS (128) container opened at slot 127 failing cleanly:
    //    slot 127 must remain the parent MapList container (never overwritten by child Error).
    let mut then_actions: Vec<Value> = Vec::with_capacity(MAX_TRACE_STEPS);
    for idx in 1..=(MAX_TRACE_STEPS - 2) {
        then_actions.push(json!({
            "kind": "let",
            "as": format!("_pad{idx}"),
            "value": code_xml(&format!("{idx}")),
            "trace": { "node_id": format!("pad_{idx}"), "kind": "transform" }
        }));
    }
    then_actions.push(json!({
        "kind": "let",
        "as": "_cap_map",
        "value": code_xml(&format!("{}.map(|item| (10 / (item - 1)))", prop_xml(P_NUMS))),
        "trace": { "node_id": "ml_cap127", "kind": "map_list", "label": "Container at 127" }
    }));
    let cap_raw = json!({
        "name": "Container at slot 127",
        "rules": [{
            "on": code_xml("every(time.day)"),
            "trigger_nodes": [{ "node_id": "t1", "kind": "trigger" }],
            "if": [],
            "then": then_actions
        }],
        "flow": {
            "v": 1,
            "mode": "rules",
            "nodes": [{
                "id": "ml_cap127",
                "kind": "map_list",
                "pos": { "x": 0, "y": 0 },
                "data": {
                    "trace_plan": {
                        "mode": "map_list",
                        "item": "item",
                        "list": code_xml(&prop_xml(P_NUMS)),
                        "start": { "node_id": "c127_s", "label": "Each" },
                        "end": { "node_id": "c127_e", "label": "End" },
                        "steps": [{
                            "op": "let",
                            "node_id": "c127_div",
                            "kind": "transform",
                            "label": "Boom",
                            "binding": "_i1_1",
                            "expr": code_xml("(10 / (item - 1))")
                        }],
                        "result": code_xml("_i1_1")
                    }
                }
            }],
            "edges": []
        }
    });
    let cap_auto = parse_with(&cap_raw, PAGE, &lookup_props(&props)).unwrap();
    let cap_err = run_in_traced(
        &cap_auto,
        &stored,
        &BTreeMap::new(),
        &Members::new(),
        &Members::new(),
        &Fired::Schedule,
        1_700_000_000_000,
        Some(&clock),
        None,
    )
    .unwrap_err();
    assert_eq!(cap_err.steps.len(), MAX_TRACE_STEPS);
    assert!(cap_err.truncated);
    let slot_127 = &cap_err.steps[MAX_TRACE_STEPS - 1];
    assert_eq!(
        slot_127.node_id.as_deref(),
        Some("ml_cap127"),
        "open container at slot 127 must never be overwritten by child Error step"
    );
    assert_eq!(slot_127.kind, TraceStepKind::MapList);
    assert_eq!(slot_127.status, TraceStepStatus::Error);
    assert_eq!(
        slot_127.started_offset_us + slot_127.duration_us,
        cap_err.duration_us
    );
}
