#[cfg(feature = "server")]
use planrs_automation::plugins::{PluginAnswers, PluginCatalog};
use planrs_automation::{
    AutomationTrace, MAX_TRACES_PER_AUTOMATION, TRACE_SCHEMA_VERSION, TraceOrigin, TraceStatus,
    TraceStep, TraceStepKind, TraceStepStatus, TraceTriggerKind,
};
use serde_json::json;
use yrs::{Any, Map, Transact};

use super::*;

fn sample_trace(
    automation_id: &str,
    run_id: &str,
    origin: TraceOrigin,
    status: TraceStatus,
    started_at: i64,
    error: Option<&str>,
) -> AutomationTrace {
    AutomationTrace {
        v: TRACE_SCHEMA_VERSION,
        run_id: run_id.to_owned(),
        automation_id: automation_id.to_owned(),
        origin,
        trigger_kind: match origin {
            TraceOrigin::Client => TraceTriggerKind::Change,
            TraceOrigin::Server => TraceTriggerKind::Schedule,
        },
        status,
        started_at,
        duration_us: 120,
        error: error.map(str::to_owned),
        truncated: false,
        steps: vec![TraceStep {
            index: 0,
            node_id: Some("n1".to_owned()),
            kind: TraceStepKind::Trigger,
            label: "Trigger".to_owned(),
            status: if status == TraceStatus::Failed {
                TraceStepStatus::Error
            } else {
                TraceStepStatus::Ok
            },
            branch: None,
            started_offset_us: 0,
            duration_us: 120,
            input: None,
            output: Some(json!({ "ok": true })),
            error: error.map(str::to_owned),
        }],
    }
}

fn raw_trace_key_count(doc: &CrdtDocument, automation_id: &str) -> usize {
    let txn = doc.doc.transact();
    let prefix = format!("{automation_id}|");
    doc.automation_traces
        .iter(&txn)
        .filter(|(k, _)| k.starts_with(&prefix))
        .count()
}

// FR-AUTO-284, FR-AUTO-288: Recording > 10 runs prunes older keys to 10,
// projects newest-first order, and derives last_run_at & last_run_errored from traces[0].
#[test]
fn trace_ledger_retains_ten_newest_and_projects_last_run_status() {
    let mut doc = CrdtDocument::new();
    for i in 0..14_i64 {
        let trace = sample_trace(
            "auto-1",
            "",
            TraceOrigin::Client,
            if i == 13 {
                TraceStatus::Failed
            } else {
                TraceStatus::Ran
            },
            NOW + i * 1_000,
            (i == 13).then_some("write failed"),
        );
        doc.record_automation_trace("auto-1", &trace).unwrap();
    }
    assert_eq!(
        raw_trace_key_count(&doc, "auto-1"),
        MAX_TRACES_PER_AUTOMATION
    );

    let summary = doc.automation_trace_summary("auto-1");
    assert_eq!(summary.traces.len(), MAX_TRACES_PER_AUTOMATION);
    assert_eq!(summary.last_run_at, Some(NOW + 13_000));
    assert!(summary.last_run_errored);
    assert_eq!(summary.last_status, Some(TraceStatus::Failed));
    assert_eq!(summary.last_error.as_deref(), Some("write failed"));
    assert_eq!(summary.traces[0].started_at, NOW + 13_000);
    assert_eq!(summary.traces[9].started_at, NOW + 4_000);

    // Subsequent successful run clears last_run_errored immediately.
    let ok = sample_trace(
        "auto-1",
        "",
        TraceOrigin::Server,
        TraceStatus::Ran,
        NOW + 14_000,
        None,
    );
    doc.record_automation_trace("auto-1", &ok).unwrap();
    let summary = doc.automation_trace_summary("auto-1");
    assert_eq!(summary.last_run_at, Some(NOW + 14_000));
    assert!(!summary.last_run_errored);
    assert_eq!(summary.last_status, Some(TraceStatus::Ran));
    assert_eq!(summary.last_error, None);
}

// FR-AUTO-284: Concurrent offline client runs and server runs use distinct
// `<automation_id>|<run_id>` keys, converge without LWW loss, project <= 10,
// and prune cleanly on next write.
#[test]
fn concurrent_offline_and_server_traces_merge_without_lww_loss() {
    let mut client = CrdtDocument::with_client_id(1);
    let mut server = CrdtDocument::with_client_id(2);

    // Client records 6 offline runs at even timestamps; server records 6 at odd timestamps.
    for i in 0..6_i64 {
        let ct = sample_trace(
            "a1",
            "",
            TraceOrigin::Client,
            TraceStatus::Ran,
            NOW + i * 2_000,
            None,
        );
        client.record_automation_trace("a1", &ct).unwrap();

        let st = sample_trace(
            "a1",
            "",
            TraceOrigin::Server,
            TraceStatus::Ran,
            NOW + i * 2_000 + 1_000,
            None,
        );
        server.record_automation_trace("a1", &st).unwrap();
    }

    sync(&mut client, &mut server);
    // Both replicas immediately project the exact same 10 newest runs across client + server.
    let left_summary = client.automation_trace_summary("a1");
    let right_summary = server.automation_trace_summary("a1");
    assert_eq!(left_summary, right_summary);
    assert_eq!(left_summary.traces.len(), MAX_TRACES_PER_AUTOMATION);
    assert_eq!(left_summary.traces[0].origin, TraceOrigin::Server);
    assert_eq!(left_summary.traces[1].origin, TraceOrigin::Client);
    assert_eq!(left_summary.traces[0].started_at, NOW + 11_000);
    assert_eq!(left_summary.traces[9].started_at, NOW + 2_000);

    // Before next write there are 12 raw keys; recording one more prunes stored keys back to 10.
    assert_eq!(raw_trace_key_count(&client, "a1"), 12);
    let next = sample_trace(
        "a1",
        "",
        TraceOrigin::Client,
        TraceStatus::Ran,
        NOW + 12_000,
        None,
    );
    client.record_automation_trace("a1", &next).unwrap();
    assert_eq!(
        raw_trace_key_count(&client, "a1"),
        MAX_TRACES_PER_AUTOMATION
    );
}

// FR-AUTO-285: Removing an automation deletes its trace keys in the same
// transaction without touching other automations; clear_automation_traces
// empties the ledger for cloned documents.
#[test]
fn remove_automation_and_clear_traces_clean_up_ledger() {
    let mut doc = CrdtDocument::new();
    let auto_def = json!({
        "name": "Copy",
        "context": {
            "x": { "kind": "property", "name": "X", "type": "integer" },
            "y": { "kind": "property", "name": "Y", "type": "integer" }
        },
        "when": [{ "kind": "changed", "handle": "x" }],
        "then": [{ "kind": "set", "handle": "y", "value": "x" }]
    });
    doc.set_automation("a1", &auto_def).unwrap();
    doc.record_automation_trace(
        "a1",
        &sample_trace("a1", "", TraceOrigin::Client, TraceStatus::Ran, NOW, None),
    )
    .unwrap();
    doc.record_automation_trace(
        "a2",
        &sample_trace("a2", "", TraceOrigin::Server, TraceStatus::Ran, NOW, None),
    )
    .unwrap();

    assert!(doc.remove_automation("a1"));
    assert_eq!(raw_trace_key_count(&doc, "a1"), 0);
    assert!(doc.automation_trace_summary("a1").traces.is_empty());
    assert_eq!(doc.automation_trace_summary("a2").traces.len(), 1);

    assert!(doc.clear_automation_traces());
    assert!(doc.automation_traces().is_empty());
    assert!(!doc.clear_automation_traces());
}

// NFR-AUTO-004, DR-0067: Trace writes never pollute mentions, never trigger
// automations, never set structure/properties/automations_changed, and
// malformed trace entries are silently ignored.
#[test]
fn trace_writes_are_isolated_from_mentions_structure_and_automations() {
    let mut doc = CrdtDocument::new();
    doc.enable_update_recording();
    let watch_x = json!({
        "name": "Watch X",
        "context": {
            "x": { "kind": "property", "name": "X", "type": "string" },
            "y": { "kind": "property", "name": "Y", "type": "string" }
        },
        "when": [{ "kind": "changed", "handle": "x" }],
        "then": [{ "kind": "set", "handle": "y", "value": "x" }]
    });
    doc.set_automation("a1", &watch_x).unwrap();
    let _ = doc.take_recorded_update().unwrap();
    let _ = doc.take_local_changes();
    let _ = doc.take_properties_changed();
    let _ = doc.take_traces_changed();
    #[cfg(feature = "server")]
    {
        let _ = doc.take_automations_changed();
        let _ = doc.take_mentions_changed();
        let _ = doc.take_commenters_changed();
        let _ = doc.take_references_changed();
    }

    let base_state = doc.encode_state();
    // Trace payload contains a `$user` object that would otherwise trigger mention extraction.
    let mut trace = sample_trace("a1", "", TraceOrigin::Client, TraceStatus::Ran, NOW, None);
    trace.steps[0].input = Some(json!({
        "assignee": { "$user": "user-should-not-mention" }
    }));
    doc.record_automation_trace("a1", &trace).unwrap();

    assert!(doc.take_traces_changed());
    assert!(!doc.take_traces_changed());
    assert!(!doc.take_properties_changed());
    assert!(doc.take_local_changes().is_empty());
    assert!(doc.run_triggered_automations(NOW).is_empty());
    assert!(
        !doc.mentioned_members().contains("user-should-not-mention"),
        "trace payloads must never leak into mentioned_members()"
    );
    assert!(!doc.reconcile_mentions());
    assert!(!doc.reconcile_commenters());
    #[cfg(feature = "server")]
    {
        assert!(!doc.take_automations_changed());
        assert!(!doc.take_mentions_changed());
        assert!(!doc.take_commenters_changed());
        assert!(!doc.take_references_changed());
    }

    // Applying a trace-only update on a peer does not mark structural change (DR-0096).
    let update = doc.take_recorded_update().unwrap();
    let mut peer = CrdtDocument::new();
    let structural = peer.merge_trusted_update(&update).unwrap();
    assert!(
        !structural,
        "trace-only update must not set structure_changed"
    );
    assert!(peer.take_traces_changed());
    assert_eq!(peer.automation_trace_summary("a1").traces.len(), 1);

    // Server accepts the client trace update through decode_update + apply_update_and_encode_delta.
    #[cfg(feature = "server")]
    {
        let mut server = CrdtDocument::restore(&base_state, &[]).unwrap();
        let client_update = decode_update(&update).unwrap();
        let delta = server.apply_update_and_encode_delta(client_update).unwrap();
        assert!(delta.is_some());
        assert!(server.take_traces_changed());
        assert!(!server.take_automations_changed());
        assert!(!server.take_properties_changed());
        assert_eq!(server.automation_trace_summary("a1").traces.len(), 1);
    }
    #[cfg(not(feature = "server"))]
    let _ = base_state;

    // Tolerant reading (DR-0067): malformed entries are skipped without losing valid traces.
    let bad_update = peer_writes(
        &peer,
        AUTOMATION_TRACES_ROOT,
        &[
            ("a1|bad-string", Any::String("not an object".into())),
            (
                "a1|bad-version",
                any(&json!({ "v": 99, "run_id": "bad-version", "automation_id": "a1" })),
            ),
            ("bad-key-without-pipe", any(&json!({ "v": 1 }))),
            (
                "a1|spoofed-id",
                any(&serde_json::to_value(sample_trace(
                    "other",
                    "spoofed-id",
                    TraceOrigin::Client,
                    TraceStatus::Ran,
                    NOW + 500,
                    None,
                ))
                .unwrap()),
            ),
        ],
    );
    peer.apply_update(&bad_update).unwrap();
    assert_eq!(peer.automation_trace_summary("a1").traces.len(), 1);
    assert!(peer.automation_trace_summary("other").traces.is_empty());
}

// FR-AUTO-286, FR-AUTO-287: Intermediate NeedsCall writes nothing to CRDT;
// terminal server run writes trace; own-page client run records trace atomically.
#[cfg(feature = "server")]
#[test]
fn needs_call_writes_nothing_and_discarded_guarded_write_still_records_failed_trace() {
    const WEATHER_ID: &str = "0190a000-0000-7000-8000-00000000f001";
    let catalog: PluginCatalog = serde_json::from_value(json!({
        "plugins": [{
            "id": WEATHER_ID,
            "name": "Weather",
            "functions": [{
                "name": "current",
                "wit_name": "current",
                "kind": "query",
                "params": [{ "name": "at", "type": { "type": "coordinates" } }],
                "returns": { "type": "record", "fields": { "summary": { "type": "string" } } }
            }],
            "triggers": []
        }]
    }))
    .unwrap();
    let weather = format!("v_plugin_{}", WEATHER_ID.replace('-', "_"));
    let mut doc = CrdtDocument::new();
    doc.set_property(
        "Home",
        &json!({ "type": "coordinates", "value": { "lat": 1.0, "lng": 2.0 } }),
    )
    .unwrap();
    doc.set_automation_with(
        "w",
        &json!({
            "name": "Weather",
            "context": {
                "home": { "kind": "property", "name": "Home", "type": "coordinates" },
                "report": { "kind": "property", "name": "Report", "type": "string" }
            },
            "when": [{ "kind": "schedule", "every_minutes": 60 }],
            "then": [{ "kind": "set", "handle": "report", "value": format!("{weather}.current(home).summary") }]
        }),
        &catalog,
    )
    .unwrap();

    // Round 1: NeedsCall -> delta is None and zero traces recorded!
    let mut answers = PluginAnswers::new();
    let (run1, delta1) = doc.edit_and_encode_delta(|d| {
        d.run_scheduled_automation_with(
            "w",
            NOW,
            planrs_automation::Answers {
                catalog: &catalog,
                answers: &answers,
            },
        )
    });
    let AutomationResult::NeedsCall { call, .. } = run1.unwrap().result else {
        panic!("expected NeedsCall");
    };
    assert_eq!(
        delta1, None,
        "intermediate NeedsCall round must emit no delta"
    );
    assert!(doc.automation_trace_summary("w").traces.is_empty());

    // Round 2: Terminal Ran -> delta includes Report write AND server trace with latency!
    answers.insert_timed(call, Ok(json!({ "summary": "Cloudy" })), 55_000);
    let (run2, delta2) = doc.edit_and_encode_delta(|d| {
        d.run_scheduled_automation_with(
            "w",
            NOW + 500,
            planrs_automation::Answers {
                catalog: &catalog,
                answers: &answers,
            },
        )
    });
    assert!(matches!(run2.unwrap().result, AutomationResult::Ran { .. }));
    assert!(delta2.is_some());
    let summary = doc.automation_trace_summary("w");
    assert_eq!(summary.traces.len(), 1);
    assert_eq!(summary.traces[0].origin, TraceOrigin::Server);
    assert_eq!(summary.traces[0].status, TraceStatus::Ran);
    assert!(summary.traces[0].duration_us >= 55_000);

    // EDIT_KEY preservation across discard_failed_write (DR-0096):
    // A guarded label write panic inside edit_and_encode_delta rolls back content
    // writes AND still captures the failed trace delta!
    let mut guarded_doc = checklist_device(
        &[entry("e1", "Old label", false)],
        &[(
            "s_label",
            json!({
                "name": "Rename entry",
                "context": {
                    "task": {
                        "kind": "object",
                        "fields": {
                            "label": { "name": "label", "block": "e1", "type": "string" }
                        },
                        "source": { "kind": "entry", "label": "Task" }
                    },
                    "note": { "kind": "property", "name": "Note", "type": "string" }
                },
                "when": [{ "kind": "schedule", "every_minutes": 60 }],
                "then": [
                    { "kind": "set", "handle": "note", "value": "\"should rollback\"" },
                    { "kind": "set", "handle": "task.label", "value": "\"New label\"" }
                ]
            }),
        )],
    );
    let mut replica = CrdtDocument::restore(&guarded_doc.encode_state(), &[]).unwrap();
    let client_id_before = guarded_doc.client_id();

    PANIC_WHILE_WRITING_LABEL.with(|flag| flag.set(true));
    let (res, delta) = guarded_doc.edit_and_encode_delta(|d| {
        d.run_scheduled_automation("s_label", NOW + 1_000, &PluginAnswers::new())
    });
    PANIC_WHILE_WRITING_LABEL.with(|flag| flag.set(false));

    assert!(
        matches!(res.unwrap().result, AutomationResult::Failed { .. }),
        "guarded label write failure must fail the run"
    );
    // NFR-RELIABILITY-018, FR-COLLAB-024: discard_failed_write preserves client_id.
    assert_eq!(
        guarded_doc.client_id(),
        client_id_before,
        "discard_failed_write must preserve the document's Yrs client_id"
    );
    // Zero content written!
    assert_eq!(property(&guarded_doc, "Note"), None);
    assert_eq!(
        field_of(&guarded_doc, "e1", "label"),
        Some(json!("Old label"))
    );
    // Failed trace WAS captured by EDIT_KEY and returned in delta!
    let delta =
        delta.expect("EDIT_KEY must survive discard_failed_write and emit failed trace delta");
    replica.apply_update(&delta).unwrap();
    assert_eq!(property(&replica, "Note"), None);
    let rep_summary = replica.automation_trace_summary("s_label");
    assert_eq!(rep_summary.traces.len(), 1);
    assert!(rep_summary.last_run_errored);
    assert_eq!(rep_summary.traces[0].status, TraceStatus::Failed);
}

// NFR-AUTO-003: record_automation_trace & prepare_automation_trace reject NUL,
// pipe, and oversized automation_ids, regenerate oversized/untrimmed run_ids,
// and guarantee stored traces stay within MAX_TRACE_BYTES.
#[test]
fn record_automation_trace_rejects_invalid_ids_and_clamps_oversized_run_id() {
    let mut doc = CrdtDocument::new();
    let base = sample_trace(
        "a1",
        "run-1",
        TraceOrigin::Client,
        TraceStatus::Ran,
        NOW,
        None,
    );

    assert!(doc.record_automation_trace("", &base).is_err());
    assert!(doc.record_automation_trace("a1\0bad", &base).is_err());
    assert!(doc.record_automation_trace("a1|bad", &base).is_err());
    let too_long_auto = "a".repeat(planrs_automation::MAX_TRACE_NODE_ID_BYTES + 1);
    assert!(doc.record_automation_trace(&too_long_auto, &base).is_err());
    assert!(CrdtDocument::prepare_automation_trace(&too_long_auto, &base).is_err());
    assert!(doc.automation_traces().is_empty());

    // Oversized run_id (> 32 KiB) and whitespace-padded run_id are regenerated cleanly.
    let mut padded = base.clone();
    padded.run_id = "  run-padded  ".to_owned();
    let stored_padded = doc.record_automation_trace("a1", &padded).unwrap();
    assert_ne!(stored_padded, padded.run_id);
    assert_eq!(stored_padded, stored_padded.trim());

    let mut huge_run = base;
    huge_run.run_id = "r".repeat(40_000);
    let stored_huge = doc.record_automation_trace("a1", &huge_run).unwrap();
    assert!(stored_huge.len() <= planrs_automation::MAX_TRACE_NODE_ID_BYTES);

    let summary = doc.automation_trace_summary("a1");
    assert_eq!(summary.traces.len(), 2);
    for trace in &summary.traces {
        assert!(
            serde_json::to_vec(trace).unwrap().len() <= planrs_automation::MAX_TRACE_BYTES,
            "stored trace must stay within 32 KiB budget"
        );
    }

    // rebuild_with_client_id clears traces_changed and preserves client_id.
    let state = doc.encode_state();
    let rebuilt = CrdtDocument::rebuild_with_client_id(&state, 4242);
    assert_eq!(rebuilt.doc.client_id().get(), 4242);
    assert!(
        !rebuilt.take_traces_changed(),
        "rebuilding from backup state must not leave traces_changed dirty"
    );
}
