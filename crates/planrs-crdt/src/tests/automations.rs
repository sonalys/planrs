use super::*;
use planrs_automation::plugins::PluginAnswers;

/// A document holding automations: `mark_done` watches Progress and
/// sets Status; `flag_status` watches Status and sets Flag. One device
/// refuses the second beside the first (FR-AUTO-064), so each is saved on
/// a device of its own, offline, and the two merge: what one automation
/// writes must still run no other (FR-AUTO-013).
fn automated_document() -> CrdtDocument {
    let mut document = CrdtDocument::new();
    document.enable_update_recording();
    let mut mine = CrdtDocument::new();
    mine.set_automation(
        "a1",
        &json!({
            "name": "Mark done",
            "context": {
                "progress": { "kind": "property", "name": "Progress" },
                "status": { "kind": "property", "name": "Status" }
            },
            "when": [{ "kind": "changed", "handle": "progress" }],
            "if": ["progress >= 100"],
            "then": [{ "kind": "set", "handle": "status", "value": "\"Done\"" }]
        }),
    )
    .unwrap();
    let mut elsewhere = CrdtDocument::new();
    elsewhere.set_automation("a2", &flag_status()).unwrap();
    document.apply_update(&mine.encode_state()).unwrap();
    document.apply_update(&elsewhere.encode_state()).unwrap();
    document.take_recorded_update().unwrap();
    document
}

fn flag_status() -> Value {
    json!({
        "name": "Flag status",
        "context": {
            "status": { "kind": "property", "name": "Status" },
            "flag": { "kind": "property", "name": "Flag" }
        },
        "when": [{ "kind": "changed", "handle": "status" }],
        "then": [{ "kind": "set", "handle": "flag", "value": "true" }]
    })
}

// FR-AUTO-063, FR-AUTO-248 (DR-0079): a single-rule automation that
// modifies and writes back to a value it watches is accepted, runs once
// per user edit, its own write runs nothing (FR-AUTO-013), and it can be
// turned off.
#[test]
fn a_stored_automation_that_watches_what_it_writes_still_runs() {
    let mut document = CrdtDocument::new();
    let in_place = json!({
        "name": "Count",
        "context": { "n": { "kind": "property", "name": "N", "type": "integer" } },
        "when": [{ "kind": "changed", "handle": "n" }],
        "then": [{ "kind": "set", "handle": "n", "value": "n + 1" }]
    });
    document.set_automation("a1", &in_place).unwrap();
    document
        .set_property("N", &json!({ "type": "integer", "value": 1 }))
        .unwrap();
    let runs = document.run_triggered_automations(NOW);
    assert_eq!(runs.len(), 1);
    assert!(matches!(runs[0].result, AutomationResult::Ran { .. }));
    assert_eq!(
        property(&document, "N"),
        Some(json!({ "type": "integer", "value": 2 }))
    );
    assert!(document.run_triggered_automations(NOW).is_empty());
    let mut off = in_place;
    off["enabled"] = json!(false);
    document.set_automation("a1", &off).unwrap();
}

// FR-AUTO-064, FR-AUTO-248: the document refuses an automation that
// watches what another enabled one writes (and a disabled one is kept,
// enabling refused while the other is on), while single-rule in-place
// modification on an independent property is accepted.
#[test]
fn an_automation_that_would_run_another_is_refused() {
    let mut document = CrdtDocument::new();
    document
        .set_automation(
            "a1",
            &json!({
                "name": "Mark done",
                "context": {
                    "progress": { "kind": "property", "name": "Progress" },
                    "status": { "kind": "property", "name": "Status" }
                },
                "when": [{ "kind": "changed", "handle": "progress" }],
                "then": [{ "kind": "set", "handle": "status", "value": "\"Done\"" }]
            }),
        )
        .unwrap();
    let refused = document.set_automation("a2", &flag_status()).unwrap_err();
    assert!(
        refused.to_string().contains("“Mark done” writes"),
        "{refused}"
    );
    assert_eq!(document.automations().len(), 1);

    let mut off = flag_status();
    off["enabled"] = json!(false);
    document.set_automation("a2", &off).unwrap();
    assert!(document.set_automation("a2", &flag_status()).is_err());

    // Single-rule in-place update on an unrelated property is allowed (FR-AUTO-248).
    let self_trim = json!({
        "name": "Trim note",
        "context": { "note": { "kind": "property", "name": "Note", "type": "string" } },
        "when": [{ "kind": "changed", "handle": "note" }],
        "then": [{ "kind": "set", "handle": "note", "value": "note.trim()" }]
    });
    document.set_automation("a3", &self_trim).unwrap();
}

// FR-AUTO-010, FR-AUTO-013, FR-AUTO-014: a change the device makes runs
// the automations that watch it, in the same update, and what they
// write runs nothing more.
#[test]
fn a_change_the_device_makes_runs_the_automations_that_watch_it() {
    let mut document = automated_document();
    document
        .set_property("Progress", &json!({ "type": "integer", "value": 100 }))
        .unwrap();
    let runs = document.run_triggered_automations(NOW);
    assert_eq!(
        runs,
        [AutomationRun {
            automation: "a1".into(),
            name: "Mark done".into(),
            result: AutomationResult::Ran {
                changed: vec!["Status".into()],
                made: vec![],
            },
        }]
    );
    assert_eq!(
        property(&document, "Status"),
        Some(json!({ "type": "string", "value": "Done" }))
    );
    // The automation that watches Status did not run: what an
    // automation writes triggers nothing.
    assert_eq!(property(&document, "Flag"), None);

    // One update carries the change and what it ran.
    let update = document.take_recorded_update().unwrap();
    let mut peer = CrdtDocument::new();
    peer.apply_update(&document.encode_state()).unwrap();
    let mut from_update = automated_document();
    from_update.apply_update(&update).unwrap();
    assert_eq!(property(&from_update, "Status"), property(&peer, "Status"));
    assert_eq!(
        property(&from_update, "Progress"),
        property(&peer, "Progress")
    );

    // Nothing is left to run.
    assert!(document.run_triggered_automations(NOW).is_empty());
}

// FR-AUTO-010: a condition that does not hold writes nothing; an
// unchanged value runs nothing; a disabled automation never runs.
#[test]
fn only_a_change_that_meets_the_conditions_writes() {
    let mut document = automated_document();
    document
        .set_property("Progress", &json!({ "type": "integer", "value": 40 }))
        .unwrap();
    let runs = document.run_triggered_automations(NOW);
    assert_eq!(
        runs[0].result,
        AutomationResult::Skipped {
            condition: 0,
            made: vec![]
        }
    );
    assert_eq!(property(&document, "Status"), None);

    document
        .set_property("Progress", &json!({ "type": "integer", "value": 40 }))
        .unwrap();
    assert!(document.run_triggered_automations(NOW).is_empty());

    let mut disabled = document.automations()[0].1.clone();
    disabled["enabled"] = json!(false);
    document.set_automation("a1", &disabled).unwrap();
    document
        .set_property("Progress", &json!({ "type": "integer", "value": 100 }))
        .unwrap();
    assert!(document.run_triggered_automations(NOW).is_empty());
    assert_eq!(property(&document, "Status"), None);
}

// FR-AUTO-012: an update merged from another device runs nothing here;
// the device that made it already did.
#[test]
fn an_update_from_elsewhere_runs_no_automation() {
    let mut device = automated_document();
    let mut other = CrdtDocument::restore(&device.encode_state(), &[]).unwrap();
    other.enable_update_recording();
    other
        .set_property("Progress", &json!({ "type": "integer", "value": 100 }))
        .unwrap();
    // The other copy never ran its automations: its update holds the
    // change alone.
    let update = other.take_recorded_update().unwrap();
    device.apply_update(&update).unwrap();
    assert!(device.run_triggered_automations(NOW).is_empty());
    assert_eq!(property(&device, "Status"), None);
}

// FR-AUTO-016: two devices that change one document offline, each
// running its automations, end at the same document once each holds
// the other's updates; nothing runs again on the merge.
#[test]
fn automations_run_offline_on_two_devices_converge() {
    let mut left = automated_document();
    let mut right = CrdtDocument::restore(&left.encode_state(), &[]).unwrap();
    right.enable_update_recording();
    left.set_property("Progress", &json!({ "type": "integer", "value": 100 }))
        .unwrap();
    assert_eq!(left.run_triggered_automations(NOW).len(), 1);
    right
        .set_property("Status", &json!({ "type": "string", "value": "Blocked" }))
        .unwrap();
    // The right device's own change to Status runs `a2` there.
    assert_eq!(right.run_triggered_automations(NOW).len(), 1);
    sync(&mut left, &mut right);
    assert!(left.run_triggered_automations(NOW).is_empty());
    assert!(right.run_triggered_automations(NOW).is_empty());
    assert_eq!(
        left.get_properties().unwrap(),
        right.get_properties().unwrap()
    );
    assert_eq!(
        property(&left, "Flag"),
        Some(json!({ "type": "boolean", "value": true }))
    );
}

// FR-AUTO-007: an automation that cannot run is refused when written.
#[test]
fn an_automation_that_cannot_run_is_refused() {
    let mut document = CrdtDocument::new();
    let refused = document.set_automation(
        "bad",
        &json!({
            "name": "Loops",
            "context": { "x": { "kind": "property", "name": "X" } },
            "when": [{ "kind": "changed", "handle": "x" }],
            "if": ["loop { }"],
            "then": [{ "kind": "set", "handle": "x", "value": "1" }]
        }),
    );
    assert!(matches!(refused, Err(CrdtError::InvalidAutomation(_))));
    assert!(matches!(
        document.set_automation(
            "bad",
            &json!({ "name": "?", "when": [{ "kind": "webhook" }] })
        ),
        Err(CrdtError::InvalidAutomation(_))
    ));
    assert!(document.automations().is_empty());
}

// FR-AUTO-053: an automation reads the value its trigger's change
// replaced as `old`, the first of several changes before it runs.
#[test]
fn the_core_hands_on_the_value_before_a_change() {
    let mut document = CrdtDocument::new();
    document
        .set_property("Status", &json!({ "type": "string", "value": "Draft" }))
        .unwrap();
    document.take_local_changes();
    document
        .set_automation(
            "a1",
            &json!({
                "name": "Note the step",
                "context": {
                    "status": { "kind": "property", "name": "Status", "type": "string" },
                    "note": { "kind": "property", "name": "Note", "type": "string" }
                },
                "when": [{ "kind": "changed", "handle": "status" }],
                "if": ["old.status != status"],
                "then": [{ "kind": "set", "handle": "note", "value": "old.status + \" → \" + status" }]
            }),
        )
        .unwrap();
    for value in ["Review", "Ready"] {
        document
            .set_property("Status", &json!({ "type": "string", "value": value }))
            .unwrap();
    }
    let runs = document.run_triggered_automations(NOW);
    assert!(matches!(runs[0].result, AutomationResult::Ran { .. }));
    assert_eq!(
        property(&document, "Note"),
        Some(json!({ "type": "string", "value": "Draft → Ready" }))
    );
}

// FR-AUTO-055: what an automation wrote is data. Replaying the stored
// updates, at any later time, gives the same document and runs nothing:
// `today` and `now` are when the change was made, never when it is read.
#[test]
fn replaying_the_updates_gives_what_the_automation_wrote_then() {
    let mut device = CrdtDocument::new();
    device.enable_update_recording();
    device
        .set_automation(
            "a1",
            &json!({
                "name": "Stamp",
                "context": {
                    "status": { "kind": "property", "name": "Status", "type": "string" },
                    "stamp": { "kind": "property", "name": "Stamp" }
                },
                "when": [{ "kind": "changed", "handle": "status" }],
                "then": [{ "kind": "set", "handle": "stamp", "value": "today" }]
            }),
        )
        .unwrap();
    let saved = device.take_recorded_update().unwrap();
    device
        .set_property("Status", &json!({ "type": "string", "value": "Ready" }))
        .unwrap();
    assert_eq!(device.run_triggered_automations(NOW).len(), 1);
    let changed = device.take_recorded_update().unwrap();
    let stamp = property(&device, "Stamp");
    assert_eq!(
        stamp,
        Some(json!({ "type": "string", "value": "2026-12-03" }))
    );

    // The server's log, read back a year later, on another copy.
    let a_year_later = NOW + 365 * 24 * 60 * 60 * 1000;
    let mut replayed = CrdtDocument::restore(&[], &[saved.clone(), changed.clone()]).unwrap();
    assert_eq!(property(&replayed, "Stamp"), stamp);
    assert!(replayed.run_triggered_automations(a_year_later).is_empty());
    assert_eq!(property(&replayed, "Stamp"), stamp);
    // In any order of arrival, and again: the same document.
    let mut merged = CrdtDocument::new();
    for update in [&changed, &saved, &changed] {
        let _ = merged.apply_update(update);
    }
    let _ = merged.apply_update(&saved);
    let _ = merged.apply_update(&changed);
    assert!(merged.run_triggered_automations(a_year_later).is_empty());
    assert_eq!(
        merged.get_properties().unwrap(),
        replayed.get_properties().unwrap()
    );
}

// FR-AUTO-001: two writers who change two automations offline both
// keep their change; a document holds a bounded number of them.
#[test]
fn two_writers_change_two_automations_and_both_stay() {
    let mut left = automated_document();
    let mut right = CrdtDocument::restore(&left.encode_state(), &[]).unwrap();
    // Each turns its own off, which the other being on does not refuse
    // (FR-AUTO-064).
    let mut renamed = left.automations()[0].1.clone();
    renamed["name"] = json!("Mark done, renamed");
    renamed["enabled"] = json!(false);
    left.set_automation("a1", &renamed).unwrap();
    let mut disabled = right.automations()[1].1.clone();
    disabled["enabled"] = json!(false);
    right.set_automation("a2", &disabled).unwrap();
    sync(&mut left, &mut right);
    assert_eq!(left.automations(), right.automations());
    assert_eq!(left.automations()[0].1["name"], json!("Mark done, renamed"));
    assert_eq!(left.automations()[1].1["enabled"], json!(false));

    let template = left.automations()[0].1.clone();
    for index in left.automations().len()..MAX_AUTOMATIONS {
        left.set_automation(&format!("more-{index}"), &template)
            .unwrap();
    }
    assert!(matches!(
        left.set_automation("one-too-many", &template),
        Err(CrdtError::InvalidAutomation(_))
    ));
    // Changing one it holds is still allowed.
    left.set_automation("a1", &template).unwrap();
}

// FR-AUTO-011: a run that cannot store one of its writes writes none.
#[test]
fn a_failed_run_writes_nothing() {
    let mut document = CrdtDocument::new();
    document
        .set_automation(
            "a1",
            &json!({
                "name": "Half",
                "context": {
                    "x": { "kind": "property", "name": "X" },
                    "y": { "kind": "property", "name": "Y" },
                    "title": { "kind": "property", "name": "title" }
                },
                "when": [{ "kind": "changed", "handle": "y" }],
                "then": [
                    { "kind": "set", "handle": "x", "value": "y + 1" },
                    { "kind": "set", "handle": "title", "value": "3" }
                ]
            }),
        )
        .unwrap();
    document
        .set_property("Y", &json!({ "type": "integer", "value": 1 }))
        .unwrap();
    let runs = document.run_triggered_automations(NOW);
    assert!(matches!(runs[0].result, AutomationResult::Failed { .. }));
    assert_eq!(property(&document, "X"), None);
}

// FR-AUTO-020: a scheduled run writes once, under the copy that runs
// it, and triggers nothing; one without a schedule is refused.
#[test]
fn a_scheduled_run_writes_and_triggers_nothing() {
    let mut document = automated_document();
    // `a2` watches the Status this writes: saved on a device of its own
    // and merged, as `automated_document` does (FR-AUTO-064).
    let mut elsewhere = CrdtDocument::new();
    elsewhere
        .set_automation(
            "a3",
            &json!({
                "name": "Log every hour",
                "context": {
                    "log": { "kind": "property", "name": "Log" },
                    "status": { "kind": "property", "name": "Status" }
                },
                "when": [{ "kind": "schedule", "every_minutes": 60 }],
                "then": [
                    { "kind": "append", "handle": "log", "value": "today" },
                    { "kind": "set", "handle": "status", "value": "\"Checked\"" }
                ]
            }),
        )
        .unwrap();
    document.apply_update(&elsewhere.encode_state()).unwrap();
    let run = document
        .run_scheduled_automation("a3", NOW, &PluginAnswers::new())
        .unwrap();
    assert_eq!(
        run.result,
        AutomationResult::Ran {
            changed: vec!["Log".into(), "Status".into()],
            made: vec![],
        }
    );
    assert_eq!(
        property(&document, "Log"),
        Some(json!({ "type": "list", "item_type": "string", "value": ["2026-12-03"] }))
    );
    // `a2` watches Status, but a scheduled write triggers nothing.
    assert!(document.run_triggered_automations(NOW).is_empty());
    assert_eq!(property(&document, "Flag"), None);
    assert!(matches!(
        document.run_scheduled_automation("a1", NOW, &PluginAnswers::new()),
        Err(CrdtError::InvalidAutomation(_))
    ));
    assert!(matches!(
        document.run_scheduled_automation("missing", NOW, &PluginAnswers::new()),
        Err(CrdtError::InvalidAutomation(_))
    ));
}

const WEATHER_ID: &str = "0190a000-0000-7000-8000-00000000f001";

/// A catalog of one plugin, `Weather` ([`WEATHER_ID`]), whose query is
/// `current(at: place) -> { temperature: number, summary: text }` (DR-0073, DR-0095).
fn weather_catalog() -> planrs_automation::plugins::PluginCatalog {
    serde_json::from_value(json!({ "plugins": [{
        "id": WEATHER_ID,
        "name": "Weather",
        "functions": [{
            "name": "current",
            "wit_name": "current",
            "kind": "query",
            "params": [{ "name": "at", "type": { "type": "coordinates" } }],
            "returns": { "type": "record", "fields": {
                "temperature": { "type": "float" },
                "summary": { "type": "string" }
            } }
        }],
        "triggers": []
    }] }))
    .unwrap()
}

// FR-AUTO-021, FR-AUTO-133, FR-AUTO-135, FR-AUTO-282: the server schedules an
// automation that calls a plugin whatever plugins it loaded; its run
// stops at the call, writing nothing, then writes with the answer.
#[test]
fn a_scheduled_run_stops_at_a_plugin_call_then_writes_with_its_answer() {
    use planrs_automation::dsl::document::plugin_name;
    use planrs_automation::plugins::PluginCall;
    let catalog = weather_catalog();
    let weather = plugin_name(WEATHER_ID);
    let mut document = CrdtDocument::new();
    document
        .set_property(
            "Home",
            &json!({ "type": "coordinates", "value": { "lat": 1.5, "lng": 2.5 } }),
        )
        .unwrap();
    document
        .set_automation_with(
            "w",
            &json!({
                "name": "Weather report",
                "context": {
                    "home": { "kind": "property", "name": "Home", "type": "coordinates" },
                    "report": { "kind": "property", "name": "Report", "type": "string" }
                },
                "when": [{ "kind": "schedule", "every_minutes": 60 }],
                "if": [format!("{weather}.current(home).temperature > 20")],
                "then": [{ "kind": "set", "handle": "report", "value": format!("{weather}.current(home).summary") }]
            }),
            &catalog,
        )
        .unwrap();
    let (_, definition) = document
        .automations()
        .into_iter()
        .find(|(id, _)| id == "w")
        .unwrap();
    let automation = document.parse_automation(&definition).unwrap();
    let analysis = planrs_automation::analyze_stored(&automation).unwrap();
    assert!(automation.enabled && analysis.needs_server);
    let call = PluginCall {
        installation_id: WEATHER_ID.into(),
        function: "current".into(),
        args: vec![json!({ "lat": 1.5, "lng": 2.5 })],
    };
    let mut answers = PluginAnswers::new();
    let run = document
        .run_scheduled_automation_with(
            "w",
            NOW,
            planrs_automation::Answers {
                catalog: &catalog,
                answers: &answers,
            },
        )
        .unwrap();
    assert_eq!(
        run.result,
        AutomationResult::NeedsCall {
            call: call.clone(),
            part: planrs_automation::Part::Condition(0),
        }
    );
    assert_eq!(property(&document, "Report"), None);
    answers.insert(call, Ok(json!({ "temperature": 25.0, "summary": "Sunny" })));
    let run = document
        .run_scheduled_automation_with(
            "w",
            NOW,
            planrs_automation::Answers {
                catalog: &catalog,
                answers: &answers,
            },
        )
        .unwrap();
    assert_eq!(
        run.result,
        AutomationResult::Ran {
            changed: vec!["Report".into()],
            made: vec![],
        }
    );
    assert_eq!(
        property(&document, "Report"),
        Some(json!({ "type": "string", "value": "Sunny" }))
    );
}

// -----------------------------------------------------------------------
// The page's own blocks (DR-0066): an entry of the page is a field of a
// block, a checklist of the page a list of its blocks, both read and
// written inside the page's own update, by the device's own changes.
// -----------------------------------------------------------------------

/// Ticks every entry when Done becomes true.
fn close_all() -> Value {
    json!({
        "name": "Close all",
        "context": {
            "tasks": tasks_list(),
            "done": { "kind": "property", "name": "Done", "type": "boolean" }
        },
        "when": [{ "kind": "changed", "handle": "done" }],
        "if": ["done"],
        "then": [{
            "kind": "for_each", "list": "tasks", "item": "task",
            "then": [{ "kind": "set", "handle": "task.checked", "value": "true" }]
        }]
    })
}

const RULES_PAGE: &str = "0190a000-0000-7000-8000-00000000d0c1";

const RULES_LIST: &str = "0190a000-0000-7000-8000-0000000b10c1";

/// A device's copy of a page, `RULES_PAGE`, with the checklist
/// `RULES_LIST` of two entries and `automations` stored with rules.
fn rules_device(automations: &[(&str, Value)]) -> CrdtDocument {
    let (mut device, _) = synced_pair(&json!([{ "id": RULES_LIST, "type": "checklist" }]));
    let entries = [
        entry("0190a000-0000-7000-8000-0000000e0001", "Plan", false),
        entry("0190a000-0000-7000-8000-0000000e0002", "Ship", true),
    ];
    device
        .add_blocks(
            &entries
                .iter()
                .map(|block| NewBlock {
                    block: block.clone(),
                    parent: Some(RULES_LIST.into()),
                    before: None,
                    label: None,
                })
                .collect::<Vec<_>>(),
        )
        .unwrap();
    device.set_page_id(RULES_PAGE);
    for (id, automation) in automations {
        device.set_automation(id, automation).unwrap();
    }
    let mut device = CrdtDocument::restore(&device.encode_state(), &[]).unwrap();
    device.set_page_id(RULES_PAGE);
    device.enable_update_recording();
    device
}

/// A rule of `on`, the condition `condition`, renaming every entry.
fn rename_all(on: &str, condition: &str) -> Value {
    let list = format!("<value block=\"{RULES_LIST}\" doc=\"{RULES_PAGE}\"/>");
    let document = |text: &str| {
        format!(
            "<expression v=\"1\">{}</expression>",
            text.replace("#Tasks", &list)
        )
    };
    json!({
        "name": "Rename all",
        "rules": [{
            "on": document(on),
            "if": [document(condition)],
            "then": [{
                "kind": "for_each",
                "list": document("#Tasks"),
                "item": "t",
                "then": [{
                    "kind": "set",
                    "target": { "item": { "field": "label" } },
                    "value": document("&quot;Done&quot;")
                }]
            }]
        }]
    })
}

// DR-0074 package E4a (FR-AUTO-010, FR-AUTO-158, FR-AUTO-202): a rule
// on a checklist of the page runs inside the tick, its members read
// through the derived values, reported by rule; on a schedule the
// server's run reads the page the same way.
#[test]
fn rules_run_on_a_change_and_on_a_schedule() {
    let mut device = rules_device(&[(
        "r1",
        rename_all("#Tasks.checked.changed", "#Tasks.all(|t| t.checked)"),
    )]);
    device
        .set_block_fields(
            "0190a000-0000-7000-8000-0000000e0001",
            &json!({ "checked": true }),
        )
        .unwrap();
    let mut changes = device.take_local_changes();
    let runs = device.run_automations_for(&mut changes, NOW);
    assert_eq!(runs.len(), 1, "{runs:?}");
    let AutomationResult::Rules { rules, changed, .. } = &runs[0].result else {
        panic!("{runs:?}");
    };
    assert_eq!((rules.len(), rules[0].skipped), (1, None));
    assert_eq!(changed.len(), 2, "{changed:?}");
    assert!(
        changed.iter().all(|label| !label.contains("v_")),
        "{changed:?}"
    );

    let mut server = rules_device(&[("s1", rename_all("schedule(&quot;0 9 * * *&quot;)", "true"))]);
    let run = server
        .run_scheduled_automation("s1", NOW, &PluginAnswers::new())
        .unwrap();
    assert!(
        matches!(run.result, AutomationResult::Rules { .. }),
        "{run:?}"
    );
}

// FR-AUTO-044, FR-AUTO-222 (DR-0074 package P2d): a rule reading a
// value of another page is left to the device, which reads that page,
// however this page's document finds the value: never run inside the
// write, where it would fail as reading a missing value.
#[test]
fn a_rule_reading_another_pages_value_is_left_to_the_device() {
    let theirs = "<value doc=\"0190a000-0000-7000-8000-00000000f001\" \
                  property=\"0190a000-0000-7000-8000-00000000f0a1\"/>";
    let mut device = rules_device(&[(
        "o1",
        rename_all("#Tasks.checked.changed", &format!("{theirs} == 1")),
    )]);
    device
        .set_block_fields(
            "0190a000-0000-7000-8000-0000000e0001",
            &json!({ "checked": true }),
        )
        .unwrap();
    let mut changes = device.take_local_changes();
    let runs = device.run_automations_for(&mut changes, NOW);
    assert!(runs.is_empty(), "{runs:?}");
    assert_eq!(changes.automations, BTreeSet::from(["o1".to_owned()]));
    // FR-AUTO-042: the server, which runs a schedule, reads none of
    // another page's values, found here or not.
    let refused = device.set_automation(
        "s1",
        &rename_all("schedule(&quot;0 9 * * *&quot;)", &format!("{theirs} == 1")),
    );
    assert!(
        matches!(&refused, Err(CrdtError::InvalidAutomation(message))
            if message.contains("a schedule can use only")),
        "{refused:?}"
    );
}

// FR-AUTO-044, FR-AUTO-222, FR-AUTO-042, FR-AUTO-198 (DR-0074 package P2d):
// a rule writing another page's property is saved and left to the device;
// duplicate writes across rules, schedules touching it, and another page's
// blocks/entries are refused on save.
#[test]
fn a_rule_writing_another_pages_property_is_saved_and_left_to_the_device() {
    let other = "0190a000-0000-7000-8000-00000000f001";
    let theirs = "0190a000-0000-7000-8000-00000000f0a1";
    let list = format!("<value block=\"{RULES_LIST}\" doc=\"{RULES_PAGE}\"/>");
    let write_other = json!({
        "name": "Mark ready",
        "rules": [{
            "on": format!("<expression v=\"1\">{list}.checked.changed</expression>"),
            "if": [],
            "then": [{
                "kind": "set",
                "target": { "value": { "doc": other, "property": theirs } },
                "value": "<expression v=\"1\">true</expression>",
            }],
        }],
    });
    let mut device = rules_device(&[("w1", write_other)]);
    device
        .set_block_fields(
            "0190a000-0000-7000-8000-0000000e0001",
            &json!({ "checked": true }),
        )
        .unwrap();
    let mut changes = device.take_local_changes();
    let runs = device.run_automations_for(&mut changes, NOW);
    assert!(runs.is_empty(), "{runs:?}");
    assert_eq!(changes.automations, BTreeSet::from(["w1".to_owned()]));

    // Two rules setting the same property on another page are refused (FR-AUTO-198).
    let duplicate = json!({
        "name": "Duplicate write",
        "rules": [
            {
                "on": format!("<expression v=\"1\">{list}.checked.changed</expression>"),
                "if": [],
                "then": [{
                    "kind": "set",
                    "target": { "value": { "doc": other, "property": theirs } },
                    "value": "<expression v=\"1\">true</expression>",
                }],
            },
            {
                "on": format!("<expression v=\"1\">{list}.checked.changed</expression>"),
                "if": [],
                "then": [{
                    "kind": "set",
                    "target": { "value": { "doc": other, "property": theirs } },
                    "value": "<expression v=\"1\">false</expression>",
                }],
            },
        ],
    });
    let dup = device.set_automation("d1", &duplicate);
    assert!(
        matches!(&dup, Err(CrdtError::InvalidAutomation(message))
            if message.contains("rule 1 writes")),
        "{dup:?}"
    );

    // A rule reading another page's block is refused on save (FR-AUTO-044).
    let other_block =
        format!("<value block=\"0190a000-0000-7000-8000-00000000b001\" doc=\"{other}\"/>");
    let refused_block = device.set_automation(
        "b1",
        &rename_all(
            "#Tasks.checked.changed",
            &format!("{other_block}.count() > 0"),
        ),
    );
    assert!(
        matches!(&refused_block, Err(CrdtError::InvalidAutomation(_))),
        "{refused_block:?}"
    );
}

// FR-AUTO-222 (DR-0074 package P2d): querying another page with
// automation_handles resolves only that page's own properties and never
// leaks table handles stored beside the automation, even when that page is
// also a table row.
#[test]
fn automation_handles_for_another_page_returns_only_its_properties() {
    let other_id = "0190a000-0000-7000-8000-00000000f002";
    let mut other = CrdtDocument::new();
    other.declare_page(other_id).unwrap();
    let ready_id = other
        .create_property(
            other_id,
            "Ready",
            &json!({ "type": "boolean", "value": true }),
            NOW,
        )
        .unwrap();
    let table = "0190a000-0000-7000-8000-00000000b009";
    let column = "0190a000-0000-7000-8000-00000000c009";
    let cell_name = format!(
        "v_{}_cell_{}_{}_{}",
        RULES_PAGE.replace('-', "_"),
        table.replace('-', "_"),
        other_id.replace('-', "_"),
        column.replace('-', "_"),
    );
    let ready_name = format!(
        "v_{}_prop_{}",
        other_id.replace('-', "_"),
        ready_id.replace('-', "_"),
    );
    let definition = json!({
        "name": "Mixed",
        "rules": [{
            "on": format!("<expression v=\"1\"><value block=\"{RULES_LIST}\" doc=\"{RULES_PAGE}\"/>.changed</expression>"),
            "if": [format!(
                "<expression v=\"1\"><value doc=\"{other_id}\" property=\"{ready_id}\"/> &amp;&amp; <value block=\"{table}\" column=\"{column}\" doc=\"{RULES_PAGE}\" row=\"{other_id}\"/> == 1</expression>"
            )],
            "then": [{
                "kind": "set",
                "target": { "value": { "doc": other_id, "property": ready_id } },
                "value": "<expression v=\"1\">false</expression>",
            }],
        }],
        "tables": {
            cell_name: {
                "kind": "property",
                "name": "Score",
                "document": other_id,
                "type": "integer",
            },
        },
    });
    let handles = other
        .automation_handles(&definition, other_id, RULES_PAGE)
        .unwrap();
    assert_eq!(
        handles.keys().cloned().collect::<Vec<_>>(),
        vec![ready_name.clone()]
    );
    assert_eq!(
        handles[&ready_name],
        planrs_automation::property_handle("Ready", Some(other_id), &json!({ "type": "boolean" }))
    );
}

// FR-AUTO-010, FR-AUTO-014, FR-AUTO-041, FR-AUTO-082, FR-AUTO-087
// (DR-0066): ticking an entry of the page is this device's change of a
// field of its block; the automation counting the checklist's ticks runs
// inside the write, and one update carries the tick and what it wrote.
#[test]
fn a_tick_and_what_its_automation_writes_are_one_update() {
    let mut device = checklist_device(&three_entries(), &[("a1", progress())]);
    assert_eq!(device.take_local_changes(), LocalChanges::default());
    let before = device.encode_state();
    device
        .set_block_fields("e1", &json!({ "checked": true }))
        .unwrap();
    let mut changes = device.take_local_changes();
    assert_eq!(
        changes.fields,
        BTreeMap::from([(
            "e1".to_owned(),
            BTreeMap::from([("checked".to_owned(), Some(json!(false)))])
        )])
    );
    assert!(changes.properties.is_empty() && changes.inside.is_empty());
    let runs = device.run_automations_for(&mut changes, NOW);
    assert_eq!(runs, [ran("a1", "Progress", &["Progress"])]);
    assert!(changes.automations.is_empty());
    assert_eq!(property(&device, "Progress"), Some(integer(66)));

    // One update: another copy that applies it holds both.
    let update = device.take_recorded_update().unwrap();
    let mut other = CrdtDocument::restore(&before, &[]).unwrap();
    other.apply_update(&update).unwrap();
    assert_eq!(field_of(&other, "e1", "checked"), Some(json!(true)));
    assert_eq!(property(&other, "Progress"), Some(integer(66)));
    // What the automation wrote is no change of the device's.
    assert_eq!(device.take_local_changes(), LocalChanges::default());
    assert!(device.run_triggered_automations(NOW).is_empty());

    // The indent is none of the list's values, and a tick written back
    // to what it was changed nothing: neither runs it.
    device
        .set_block_fields("e2", &json!({ "indent": 1 }))
        .unwrap();
    device
        .set_block_fields("e3", &json!({ "checked": true }))
        .unwrap();
    device
        .set_block_fields("e3", &json!({ "checked": false }))
        .unwrap();
    let mut changes = device.take_local_changes();
    assert_eq!(changes.fields.keys().collect::<Vec<_>>(), ["e2"]);
    assert!(device.run_automations_for(&mut changes, NOW).is_empty());
}

// FR-AUTO-083, FR-AUTO-084 (DR-0066): a For each over a checklist of the
// page writes each entry it keeps as a field of its block, in the
// change's own update, told by the entry's place; a write to a block
// the page no longer shows, of another kind, or that removes a field,
// fails the run, which writes nothing.
#[test]
fn for_each_writes_the_pages_entries_in_the_changes_update() {
    let mut device = checklist_device(&three_entries(), &[("a1", close_all())]);
    let before = device.encode_state();
    device
        .set_property("Done", &json!({ "type": "boolean", "value": true }))
        .unwrap();
    let runs = device.run_triggered_automations(NOW);
    // Build was ticked already: only what changed is told.
    assert_eq!(
        runs,
        [ran(
            "a1",
            "Close all",
            &["Tasks › Entry 1 › checked", "Tasks › Entry 3 › checked"]
        )]
    );
    let update = device.take_recorded_update().unwrap();
    let mut other = CrdtDocument::restore(&before, &[]).unwrap();
    other.apply_update(&update).unwrap();
    for id in ["e1", "e2", "e3"] {
        assert_eq!(field_of(&other, id, "checked"), Some(json!(true)), "{id}");
    }
    assert_eq!(
        property(&other, "Done"),
        Some(json!({ "type": "boolean", "value": true }))
    );

    // Every write is checked before any is made.
    let write =
        |block: Option<&str>, property: &str, value: Option<Value>| planrs_automation::Write {
            document: None,
            block: block.map(str::to_owned),
            property: property.into(),
            value,
            append_entry: false,
            replace_checklist: false,
            replace_table: false,
            append_comment: false,
            set_poll_closed: false,
        };
    let note = write(
        None,
        "Note",
        Some(json!({ "type": "string", "value": "x" })),
    );
    let mut named_document = write(Some("e1"), "checked", Some(json!(false)));
    named_document.document = Some("other".into());
    for (refused, says) in [
        (
            write(Some("gone"), "checked", Some(json!(false))),
            "no longer shows",
        ),
        (write(Some("e1"), "checked", Some(json!("no"))), "a boolean"),
        (write(Some("e1"), "checked", None), "never removed"),
        (
            write(Some("list"), "checked", Some(json!(false))),
            "no field",
        ),
        (named_document, "a document and a block"),
    ] {
        let error = device
            .write_automation_properties(&[note.clone(), refused], 0)
            .unwrap_err()
            .to_string();
        assert!(error.contains(says), "{error}");
        assert_eq!(property(&device, "Note"), None);
    }
    assert_eq!(field_of(&device, "e1", "checked"), Some(json!(true)));
    assert!(adds_nothing(&device.take_recorded_update().unwrap()));
}

fn adds_nothing(update: &[u8]) -> bool {
    update == EMPTY_UPDATE
}

// FR-AUTO-084, FR-AUTO-090 (DR-0066): an automation whose entry the page
// no longer shows fails, writing nothing and saying why, as a list whose
// checklist is gone does.
#[test]
fn a_write_to_an_entry_the_page_no_longer_shows_fails_the_run() {
    let label_e1 = json!({
        "name": "Label",
        "context": {
            "task": { "kind": "object", "fields": {
                "label": { "name": "label", "block": "e1", "type": "string" }
            } },
            "flag": { "kind": "property", "name": "Flag", "type": "boolean" },
            "note": { "kind": "property", "name": "Note", "type": "string" }
        },
        "when": [{ "kind": "changed", "handle": "flag" }],
        "then": [
            { "kind": "set", "handle": "note", "value": "\"labelled\"" },
            { "kind": "set", "handle": "task.label", "value": "\"Flagged\"" }
        ]
    });
    let mut device = checklist_device(&three_entries(), &[("a1", label_e1)]);
    device.remove_block_trees(&["e1".to_owned()]).unwrap();
    device.run_triggered_automations(NOW);
    device
        .set_property("Flag", &json!({ "type": "boolean", "value": true }))
        .unwrap();
    let runs = device.run_triggered_automations(NOW);
    let AutomationResult::Failed { message } = &runs[0].result else {
        panic!("{runs:?}");
    };
    assert!(
        message.contains("‘task’ is no longer on this page"),
        "{message}"
    );
    assert_eq!(property(&device, "Note"), None);
}

/// A view, of id `id`, of the checklist `list` of the page `source`: a
/// pointer to a block of another page.
#[cfg(feature = "server")]
fn view_block(id: &str) -> Value {
    json!({ "id": id, "type": "view", "view": { "$ref": "source", "block": "list" } })
}

/// Sets Count to how many entries the checklist holds when Flag
/// changes, or, `scheduled`, every hour.
#[cfg(feature = "server")]
fn count_tasks(scheduled: bool) -> Value {
    json!({
        "name": "Count",
        "context": {
            "tasks": tasks_list(),
            "flag": { "kind": "property", "name": "Flag", "type": "boolean" },
            "count": { "kind": "property", "name": "Count", "type": "integer" }
        },
        "when": [if scheduled {
            json!({ "kind": "schedule", "every_minutes": 60 })
        } else {
            json!({ "kind": "changed", "handle": "flag" })
        }],
        "then": [{ "kind": "set", "handle": "count", "value": "tasks.count()" }]
    })
}

#[cfg(feature = "server")]
fn flag(value: bool) -> Value {
    json!({ "type": "boolean", "value": value })
}

// FR-AUTO-090 (DR-0066): a view only points at a block of another page
// and is never a value of this one. The checklist `list` turned back
// into a view of the same id (an unlink undone) is no list an automation
// reads, its entries still inside it or not: a run over it fails,
// writing nothing and saying why, on a change and on a schedule.
#[cfg(feature = "server")]
#[test]
fn a_list_whose_checklist_became_a_view_fails_on_a_change_and_on_a_schedule() {
    let mut device = checklist_device(
        &three_entries(),
        &[("a1", count_tasks(false)), ("s1", count_tasks(true))],
    );
    device.set_property("Flag", &flag(true)).unwrap();
    assert_eq!(
        device.run_triggered_automations(NOW),
        [ran("a1", "Count", &["Count"])]
    );
    assert_eq!(property(&device, "Count"), Some(integer(3)));

    device.set_block(&view_block("list"), None).unwrap();
    assert_eq!(inside_ids(&device, "list"), ["e1", "e2", "e3"]);
    assert!(device.run_triggered_automations(NOW).is_empty());
    device.set_property("Flag", &flag(false)).unwrap();
    let runs = device.run_triggered_automations(NOW);
    let AutomationResult::Failed { message } = &runs[0].result else {
        panic!("{runs:?}");
    };
    assert!(
        message.contains("‘Tasks’ names no checklist of this page"),
        "{message}"
    );
    assert_eq!(property(&device, "Count"), Some(integer(3)));

    // Empty, as an undone unlink leaves it: still no list of the page.
    device
        .remove_block_trees(&["e1".to_owned(), "e2".to_owned(), "e3".to_owned()])
        .unwrap();
    assert!(device.run_triggered_automations(NOW).is_empty());
    let (run, delta) = device.edit_and_encode_delta(|document| {
        document.run_scheduled_automation("s1", NOW, &PluginAnswers::new())
    });
    let AutomationResult::Failed { message } = run.unwrap().result else {
        panic!("ran");
    };
    assert!(
        message.contains("‘Tasks’ names no checklist of this page"),
        "{message}"
    );
    // FR-AUTO-011, FR-AUTO-287: failed run writes no content while emitting its failed trace delta.
    assert!(delta.is_some());
    assert!(!device.take_properties_changed());
    assert!(device.take_traces_changed());
    assert!(device.automation_trace_summary("s1").last_run_errored);
    assert_eq!(property(&device, "Count"), Some(integer(3)));
}

/// Sets Note when Flag changes, or, `scheduled`, every hour, naming the
/// tick of the block `block` as the entry Task.
#[cfg(feature = "server")]
fn note_with_entry(block: &str, scheduled: bool) -> Value {
    json!({
        "name": "Mark",
        "context": {
            "task": {
                "kind": "object",
                "fields": {
                    "checked": { "name": "checked", "block": block, "type": "boolean" }
                },
                "source": { "kind": "entry", "label": "Task" }
            },
            "flag": { "kind": "property", "name": "Flag", "type": "boolean" },
            "note": { "kind": "property", "name": "Note", "type": "string" }
        },
        "when": [if scheduled {
            json!({ "kind": "schedule", "every_minutes": 60 })
        } else {
            json!({ "kind": "changed", "handle": "flag" })
        }],
        "then": [{ "kind": "set", "handle": "note", "value": "\"marked\"" }]
    })
}

// FR-AUTO-090 (DR-0066): an entry that names a view of the page, or an
// entry no longer inside a checklist (its checklist turned into a view),
// is no entry of the page: the run fails, writing nothing and saying
// why, on a change and on a schedule; an entry of a checklist runs.
#[cfg(feature = "server")]
#[test]
fn an_entry_naming_a_view_fails_the_run() {
    let mut device = checklist_device(
        &three_entries(),
        &[
            ("a1", note_with_entry("v1", false)),
            ("a2", note_with_entry("e1", false)),
            ("s1", note_with_entry("v1", true)),
            ("s2", note_with_entry("e1", true)),
        ],
    );
    device.add_block(&view_block("v1"), None, None).unwrap();
    assert!(device.run_triggered_automations(NOW).is_empty());
    device.set_property("Flag", &flag(true)).unwrap();
    let runs = device.run_triggered_automations(NOW);
    assert_eq!(fired(&runs), ["a1", "a2"]);
    let AutomationResult::Failed { message } = &runs[0].result else {
        panic!("{runs:?}");
    };
    assert!(
        message.contains("‘Task’ names no entry of a checklist of this page"),
        "{message}"
    );
    assert_eq!(runs[1], ran("a2", "Mark", &["Note"]));
    let (run, delta) = device.edit_and_encode_delta(|document| {
        document.run_scheduled_automation("s1", NOW, &PluginAnswers::new())
    });
    let AutomationResult::Failed { message } = run.unwrap().result else {
        panic!("ran");
    };
    assert!(
        message.contains("‘Task’ names no entry of a checklist of this page"),
        "{message}"
    );
    // FR-AUTO-011, FR-AUTO-287: failed run writes no content while emitting its failed trace delta.
    assert!(delta.is_some());
    assert!(!device.take_properties_changed());
    assert!(device.take_traces_changed());
    assert!(device.automation_trace_summary("s1").last_run_errored);

    // Its checklist turned into a view: the entry is in no checklist.
    device.remove_property("Note").unwrap();
    device.set_block(&view_block("list"), None).unwrap();
    assert!(device.run_triggered_automations(NOW).is_empty());
    device.set_property("Flag", &flag(false)).unwrap();
    let runs = device.run_triggered_automations(NOW);
    assert_eq!(fired(&runs), ["a1", "a2"]);
    for run in runs {
        let AutomationResult::Failed { message } = &run.result else {
            panic!("{run:?}");
        };
        assert!(
            message.contains("names no entry of a checklist"),
            "{message}"
        );
    }
    let (run, delta) = device.edit_and_encode_delta(|document| {
        document.run_scheduled_automation("s2", NOW, &PluginAnswers::new())
    });
    let AutomationResult::Failed { message } = run.unwrap().result else {
        panic!("ran");
    };
    assert!(
        message.contains("‘Task’ names no entry of a checklist of this page"),
        "{message}"
    );
    assert!(delta.is_some());
    assert!(!device.take_properties_changed());
    assert!(device.take_traces_changed());
    assert!(device.automation_trace_summary("s2").last_run_errored);
    assert_eq!(property(&device, "Note"), None);
}

// FR-AUTO-012, FR-AUTO-087: a tick, an entry added, and an entry
// removed on another device reach this one and run nothing here, by
// whichever way they are merged.
#[test]
fn a_change_of_the_pages_blocks_from_elsewhere_runs_nothing() {
    let welcome = json!({
        "name": "Welcome",
        "context": {
            "tasks": tasks_list(),
            "note": { "kind": "property", "name": "Note", "type": "string" }
        },
        "when": [
            { "kind": "added", "handle": "tasks" },
            { "kind": "removed", "handle": "tasks" }
        ],
        "then": [{ "kind": "set", "handle": "note", "value": "trigger.kind" }]
    });
    let mut device = checklist_device(&three_entries(), &[("a1", progress()), ("a2", welcome)]);
    let mut other = CrdtDocument::restore(&device.encode_state(), &[]).unwrap();
    other.enable_update_recording();
    other
        .set_block_fields("e1", &json!({ "checked": true }))
        .unwrap();
    other
        .add_block(&entry("e4", "Review", false), None, Some("list"))
        .unwrap();
    other.remove_block_trees(&["e2".to_owned()]).unwrap();
    let update = other.take_recorded_update().unwrap();
    let mut trusted = CrdtDocument::restore(&device.encode_state(), &[]).unwrap();
    trusted.enable_update_recording();
    device.apply_update(&update).unwrap();
    trusted.merge_trusted_update(&update).unwrap();
    for copy in [&mut device, &mut trusted] {
        assert_eq!(copy.take_local_changes(), LocalChanges::default());
        assert!(copy.run_triggered_automations(NOW).is_empty());
        assert_eq!(property(copy, "Progress"), None);
        assert_eq!(property(copy, "Note"), None);
        assert_eq!(inside_ids(copy, "list"), ["e1", "e3", "e4"]);
    }
    // A change of the device's own after them is compared to them.
    device.remove_block_trees(&["e4".to_owned()]).unwrap();
    let changes = device.take_local_changes();
    assert_eq!(
        changes.inside["list"]
            .iter()
            .map(|entry| entry.id.as_str())
            .collect::<Vec<_>>(),
        ["e1", "e3", "e4"]
    );
}

// FR-AUTO-013 (DR-0066): what an automation writes in the page's blocks
// runs no other automation: a For each ticking every entry does not run
// the one counting ticks, each saved on a device of its own and merged
// (FR-AUTO-064 refuses the two side by side).
#[test]
fn what_an_automation_writes_in_the_pages_blocks_runs_nothing() {
    let mut device = checklist_device(&three_entries(), &[("a1", close_all())]);
    let mut elsewhere = CrdtDocument::new();
    elsewhere.set_automation("a2", &progress()).unwrap();
    device.apply_update(&elsewhere.encode_state()).unwrap();
    device
        .set_property("Done", &json!({ "type": "boolean", "value": true }))
        .unwrap();
    let runs = device.run_triggered_automations(NOW);
    assert_eq!(runs.len(), 1, "{runs:?}");
    assert_eq!(runs[0].automation, "a1");
    assert_eq!(field_of(&device, "e3", "checked"), Some(json!(true)));
    assert_eq!(property(&device, "Progress"), None);
    assert_eq!(device.take_local_changes(), LocalChanges::default());
}

/// An entry stored before FR-CHECK-091 that points at the page `page`,
/// ticked as a field of its own block, with no label of its own.
#[cfg(feature = "server")]
fn pointing_entry(id: &str, page: &str) -> Value {
    json!({
        "id": id,
        "type": "entry",
        "page": { "$ref": page, "label": "title", "done": "done" },
        "checked": true,
        "indent": 0
    })
}

// FR-CHECK-092, FR-AUTO-044 (DR-0068): a checklist of the page holding
// an entry stored pointing at a page is the page's own: a scheduled run
// over it counts the stored entry's own tick and writes this page only,
// and a tick of another entry runs its automation inside the write,
// handing nothing to the device. Nothing reads the page it pointed at.
#[cfg(feature = "server")]
#[test]
fn an_entry_that_pointed_at_a_page_runs_inside_the_write() {
    let mut scheduled = progress();
    scheduled["name"] = json!("Hourly progress");
    scheduled["when"] = json!([{ "kind": "schedule", "every_minutes": 60 }]);
    let mut device = checklist_device(
        &[entry("e1", "Plan", false), pointing_entry("e2", "page-q")],
        &[("a1", progress())],
    );
    let mut elsewhere = CrdtDocument::new();
    elsewhere.set_automation("s1", &scheduled).unwrap();
    device.apply_update(&elsewhere.encode_state()).unwrap();
    assert_eq!(device.block("e2").unwrap().unwrap().get("page"), None);
    assert_eq!(field_of(&device, "e2", "checked"), Some(json!(true)));

    let (run, delta) = device.edit_and_encode_delta(|document| {
        document.run_scheduled_automation("s1", NOW, &PluginAnswers::new())
    });
    assert_eq!(run.unwrap(), ran("s1", "Hourly progress", &["Progress"]));
    assert!(delta.is_some());
    assert_eq!(property(&device, "Progress"), Some(integer(50)));

    device
        .set_block_fields("e1", &json!({ "checked": true }))
        .unwrap();
    let mut changes = device.take_local_changes();
    let runs = device.run_automations_for(&mut changes, NOW);
    assert_eq!(runs, [ran("a1", "Progress", &["Progress"])]);
    assert!(changes.automations.is_empty());
    assert_eq!(property(&device, "Progress"), Some(integer(100)));
}

// FR-AUTO-042, FR-AUTO-020 (DR-0066): a scheduled run reads and writes
// the page's own checklist: it counts its ticks, and a For each unticks
// them, each in one update.
#[cfg(feature = "server")]
#[test]
fn a_scheduled_run_over_the_pages_checklist_writes_one_update() {
    let mut hourly = progress();
    hourly["when"] = json!([{ "kind": "schedule", "every_minutes": 60 }]);
    let mut reset = close_all();
    reset["name"] = json!("Reset");
    reset["when"] = json!([{ "kind": "schedule", "every_minutes": 1440 }]);
    reset["if"] = json!([]);
    reset["then"][0]["then"][0]["value"] = json!("false");
    let (mut server, _) = checklist_pair(&three_entries());
    server.set_automation("s1", &hourly).unwrap();
    server.set_automation("s2", &reset).unwrap();
    let mut reader = CrdtDocument::restore(&server.encode_state(), &[]).unwrap();

    let (run, delta) = server.edit_and_encode_delta(|document| {
        document.run_scheduled_automation("s1", NOW, &PluginAnswers::new())
    });
    assert_eq!(run.unwrap(), ran("s1", "Progress", &["Progress"]));
    reader.apply_update(&delta.unwrap()).unwrap();
    assert_eq!(property(&reader, "Progress"), Some(integer(33)));

    let (run, delta) = server.edit_and_encode_delta(|document| {
        document.run_scheduled_automation("s2", NOW, &PluginAnswers::new())
    });
    assert_eq!(
        run.unwrap(),
        ran("s2", "Reset", &["Tasks › Entry 2 › checked"])
    );
    reader.apply_update(&delta.unwrap()).unwrap();
    for id in ["e1", "e2", "e3"] {
        assert_eq!(field_of(&reader, id, "checked"), Some(json!(false)), "{id}");
    }
}

// FR-AUTO-091, FR-AUTO-224: a field holding another kind than an entry
// declares is not there; a field no entry declares is read as stored; a
// row block never applies entry rules.
#[test]
fn a_field_of_another_kind_is_not_read() {
    assert_eq!(
        automation_field_value(None, "checked", json!("<b>x</b>")),
        None
    );
    assert_eq!(automation_field_value(None, "indent", json!("2")), None);
    assert_eq!(
        automation_field_value(Some("entry"), "checked", json!("<b>x</b>")),
        None
    );
    assert_eq!(
        automation_field_value(Some("entry"), "label", json!(3)),
        None
    );
    assert_eq!(
        automation_field_value(Some("entry"), "note", json!("<b>x</b>")),
        Some(json!("<b>x</b>"))
    );
    assert_eq!(
        automation_field_value(
            Some("row"),
            "label",
            json!({ "type": "string", "value": "<b>x</b>" })
        ),
        Some(json!({ "type": "string", "value": "<b>x</b>" }))
    );
    assert_eq!(
        automation_field_value(
            Some("row"),
            "checked",
            json!({ "type": "string", "value": "not-a-bool" })
        ),
        Some(json!({ "type": "string", "value": "not-a-bool" }))
    );
    assert_eq!(
        automation_field_value(
            Some("row"),
            "indent",
            json!({ "type": "string", "value": "2" })
        ),
        Some(json!({ "type": "string", "value": "2" }))
    );
}

/// Counts its runs in `property` when the checklist, or its ticks,
/// read otherwise.
fn counter(property: &str, handle: &str) -> Value {
    json!({
        "name": property,
        "context": {
            "tasks": tasks_list(),
            "n": { "kind": "property", "name": property, "type": "integer" }
        },
        "when": [{ "kind": "changed", "handle": handle }],
        "then": [{ "kind": "set", "handle": "n", "value": "(n ?? 0) + 1" }]
    })
}

fn fired(runs: &[AutomationRun]) -> Vec<&str> {
    runs.iter().map(|run| run.automation.as_str()).collect()
}

// FR-AUTO-085, FR-AUTO-086, FR-AUTO-087 (DR-0066): the device's own
// entries added, removed with their fields, moved to another checklist,
// and reordered: added and removed give each entry as an object, a
// removed one as it was; a reorder fires the list whole only; the
// changes name each checklist whose entries changed with those it held.
#[test]
fn entries_added_removed_moved_and_reordered_fire_as_they_read() {
    let mut device = checklist_device(
        &three_entries(),
        &[
            ("a1", welcome()),
            ("a2", counter("Whole", "tasks")),
            ("a3", counter("Ticks", "tasks.checked")),
        ],
    );
    device
        .add_block(&entry("e4", "Review", false), None, Some("list"))
        .unwrap();
    let mut changes = device.take_local_changes();
    assert_eq!(changes.inside["list"].len(), 3);
    assert_eq!(
        changes.fields["e4"],
        BTreeMap::from([("checked".to_owned(), None), ("indent".to_owned(), None)])
    );
    // Its label is made in the labels root with it (FR-CHECK-085).
    assert_eq!(changes.labels.get("e4"), Some(&None));
    let runs = device.run_automations_for(&mut changes, NOW);
    assert_eq!(fired(&runs), ["a1", "a2", "a3"]);
    assert_eq!(note(&device).as_deref(), Some("added Review"));

    // Removed with its fields and its label: read as it was.
    device.remove_block_trees(&["e2".to_owned()]).unwrap();
    let mut changes = device.take_local_changes();
    assert_eq!(
        changes.labels.get("e2"),
        Some(&Some("Build".to_owned())),
        "{changes:?}"
    );
    assert_eq!(
        fired(&device.run_automations_for(&mut changes, NOW)),
        ["a1", "a2", "a3"]
    );
    assert_eq!(note(&device).as_deref(), Some("removed Build"));

    // Reordered: the list whole only.
    device
        .move_blocks(&["e3".to_owned()], Some("list"), Some("e1"))
        .unwrap();
    let runs = device.run_triggered_automations(NOW);
    assert_eq!(fired(&runs), ["a2"]);
    assert_eq!(inside_ids(&device, "list"), ["e3", "e1", "e4"]);

    // Moved to another checklist: removed from this one, and both
    // checklists' entries before are named.
    device
        .add_block(&json!({ "id": "later", "type": "checklist" }), None, None)
        .unwrap();
    device.run_triggered_automations(NOW);
    device
        .move_blocks(&["e1".to_owned()], Some("later"), None)
        .unwrap();
    let mut changes = device.take_local_changes();
    assert_eq!(changes.inside.keys().collect::<Vec<_>>(), ["later", "list"]);
    assert!(changes.inside["later"].is_empty());
    assert!(changes.fields.is_empty());
    device.run_automations_for(&mut changes, NOW);
    assert_eq!(note(&device).as_deref(), Some("removed Plan"));

    // Removing the checklist whole: its list is no longer on the page,
    // and the run says so.
    device.remove_block_trees(&["list".to_owned()]).unwrap();
    let runs = device.run_triggered_automations(NOW);
    let AutomationResult::Failed { message } = &runs[0].result else {
        panic!("{runs:?}");
    };
    assert!(
        message.contains("‘Tasks’ is no longer on this page"),
        "{message}"
    );
}

/// The page's editor bound to `device`: a Y document holding what the
/// device holds, the page's blocks in the scope of its history.
fn editor_of(device: &CrdtDocument) -> (Doc, yrs::UndoManager) {
    let editor = Doc::new();
    let blocks = editor.get_or_insert_map(PAGE_BLOCKS_ROOT);
    let order = editor.get_or_insert_array(PAGE_BLOCK_ORDER_ROOT);
    let parents = editor.get_or_insert_map(BLOCK_PARENTS_ROOT);
    let fields = editor.get_or_insert_map(FIELDS_ROOT);
    let labels = editor.get_or_insert_xml_fragment(LABELS_ROOT);
    editor
        .transact_mut()
        .apply_update(Update::decode_v1(&device.encode_state()).unwrap())
        .unwrap();
    // The page editor's history holds the labels root (DR-0068 5d-1).
    let mut history = yrs::UndoManager::new();
    history.expand_scope(&editor, &blocks);
    history.expand_scope(&editor, &order);
    history.expand_scope(&editor, &parents);
    history.expand_scope(&editor, &fields);
    history.expand_scope(&editor, &labels);
    (editor, history)
}

/// What `edit` does to the editor's document, as the update it makes.
fn edited(editor: &Doc, edit: impl FnOnce()) -> Vec<u8> {
    let known = editor.transact().state_vector();
    edit();
    editor.transact().encode_state_as_update_v1(&known)
}

// FR-AUTO-087 (DR-0066): the page editor's own change, merged into the
// core as this device's (a deletion across sections taking an entry
// with it), runs what it fires, its undo too; the same update merged as
// another device's runs nothing.
#[test]
fn the_editors_own_change_and_its_undo_are_the_devices_own() {
    let mut device = checklist_device(&three_entries(), &[("a1", welcome())]);
    let mut twin = CrdtDocument::restore(&device.encode_state(), &[]).unwrap();
    twin.enable_update_recording();
    let (editor, mut history) = editor_of(&device);
    let removal = edited(&editor, || {
        let blocks = editor.get_or_insert_map(PAGE_BLOCKS_ROOT);
        let order = editor.get_or_insert_array(PAGE_BLOCK_ORDER_ROOT);
        let parents = editor.get_or_insert_map(BLOCK_PARENTS_ROOT);
        let fields = editor.get_or_insert_map(FIELDS_ROOT);
        let mut txn = editor.transact_mut();
        let place = order
            .iter(&txn)
            .position(|id| matches!(id, yrs::Out::Any(Any::String(id)) if &*id == "e3"))
            .unwrap();
        order.remove(&mut txn, u32::try_from(place).unwrap());
        blocks.remove(&mut txn, "e3");
        parents.remove(&mut txn, "e3");
        for field in ["checked", "indent"] {
            fields.remove(&mut txn, &field_key("e3", field));
        }
        // Its label goes with it, as the editor's deletion removes it.
        remove_labels(&mut txn, &std::iter::once("e3").collect());
    });
    device.merge_local_update(&removal).unwrap();
    // The editor holds it and sends it: only what the run writes is
    // this copy's to send.
    device.clear_recorded_updates();
    let runs = device.run_triggered_automations(NOW);
    assert_eq!(runs, [ran("a1", "Welcome", &["Note"])]);
    assert_eq!(note(&device).as_deref(), Some("removed Ship"));
    let written = device.take_recorded_update().unwrap();
    assert!(!adds_nothing(&written));

    twin.merge_trusted_update(&removal).unwrap();
    assert!(twin.run_triggered_automations(NOW).is_empty());
    assert_eq!(inside_ids(&twin, "list"), ["e1", "e2"]);

    // The editor's undo puts the entry back as it was: added.
    let undo = edited(&editor, || {
        assert!(history.undo_blocking());
    });
    device.merge_local_update(&undo).unwrap();
    assert_eq!(inside_ids(&device, "list"), ["e1", "e2", "e3"]);
    let runs = device.run_triggered_automations(NOW);
    assert_eq!(runs, [ran("a1", "Welcome", &["Note"])]);
    assert_eq!(note(&device).as_deref(), Some("added Ship"));
}

// FR-AUTO-016, FR-AUTO-055 (DR-0066): two devices that change one
// checklist of the page offline, each running its automations inside
// its writes, end at one document once each holds the other's updates,
// running nothing on the merge; the stored updates replayed in another
// order, and twice, give that document and run nothing.
#[test]
fn entries_changed_offline_on_two_devices_converge_and_replay() {
    let mut left = checklist_device(&three_entries(), &[("a1", progress())]);
    let saved = left.encode_state();
    let mut right = CrdtDocument::restore(&saved, &[]).unwrap();
    right.enable_update_recording();
    left.set_block_fields("e1", &json!({ "checked": true }))
        .unwrap();
    assert_eq!(left.run_triggered_automations(NOW).len(), 1);
    let from_left = left.take_recorded_update().unwrap();
    right
        .add_block(&entry("e4", "Review", false), None, Some("list"))
        .unwrap();
    right.remove_block_trees(&["e2".to_owned()]).unwrap();
    assert_eq!(right.run_triggered_automations(NOW).len(), 1);
    let from_right = right.take_recorded_update().unwrap();

    left.apply_update(&from_right).unwrap();
    right.apply_update(&from_left).unwrap();
    for copy in [&mut left, &mut right] {
        assert_eq!(copy.take_local_changes(), LocalChanges::default());
        assert!(copy.run_triggered_automations(NOW).is_empty());
    }
    assert_eq!(left.snapshot().unwrap(), right.snapshot().unwrap());
    assert_eq!(inside_ids(&left, "list"), ["e1", "e3", "e4"]);

    let a_year_later = NOW + 365 * 24 * 60 * 60 * 1000;
    let mut replayed = CrdtDocument::restore(
        &saved,
        &[from_right.clone(), from_left.clone(), from_right.clone()],
    )
    .unwrap();
    replayed.enable_update_recording();
    let mut merged = CrdtDocument::new();
    merged.enable_update_recording();
    for update in [&from_left, &saved, &from_right, &from_left] {
        merged.apply_update(update).unwrap();
    }
    for copy in [&mut replayed, &mut merged] {
        assert_eq!(copy.take_local_changes(), LocalChanges::default());
        assert!(copy.run_triggered_automations(a_year_later).is_empty());
        assert_eq!(copy.snapshot().unwrap(), left.snapshot().unwrap());
    }
}

// FR-AUTO-084, FR-COLLAB-038 (DR-0067): a tick holding text, which the
// document accepts from a peer, is written by an automation as true or
// false, never as text: the kind its block's type declares, whatever the
// editor saw or the field holds.
#[test]
fn an_automation_write_keeps_the_declared_kind_of_a_field() {
    let with_text = |automations: &[(&str, Value)]| {
        let mut device = checklist_device(&three_entries(), automations);
        let update = peer_writes(&device, FIELDS_ROOT, &[("e1|checked", any(&json!("yes")))]);
        device.merge_trusted_update(&update).unwrap();
        device
            .set_property("Done", &json!({ "type": "boolean", "value": true }))
            .unwrap();
        device
    };
    let mut device = with_text(&[("a1", close_all())]);
    let runs = device.run_triggered_automations(NOW);
    assert!(
        matches!(&runs[0].result, AutomationResult::Ran { .. }),
        "{runs:?}"
    );
    assert_eq!(field_of(&device, "e1", "checked"), Some(json!(true)));
    let untyped = |value: &str| {
        json!({
            "name": "Untyped",
            "context": {
                "first": { "kind": "property", "name": "checked", "block": "e1" },
                "done": { "kind": "property", "name": "Done", "type": "boolean" }
            },
            "when": [{ "kind": "changed", "handle": "done" }],
            "then": [{ "kind": "set", "handle": "first", "value": value }]
        })
    };
    let mut device = with_text(&[("a1", untyped("true"))]);
    let runs = device.run_triggered_automations(NOW);
    assert!(
        matches!(&runs[0].result, AutomationResult::Ran { .. }),
        "{runs:?}"
    );
    assert_eq!(field_of(&device, "e1", "checked"), Some(json!(true)));
    let mut device = with_text(&[("a1", untyped("\"no\""))]);
    let runs = device.run_triggered_automations(NOW);
    assert!(
        matches!(&runs[0].result, AutomationResult::Failed { message } if message.contains("a boolean")),
        "{runs:?}"
    );
    assert!(stores_text(&device, "e1|checked", "yes"));
}

// FR-AUTO-087 (DR-0067): undoing what an automation wrote is the
// device's own change: the editor's undo, merged as local, runs what
// watches the values it restores.
#[test]
fn undoing_an_automations_write_fires_what_watches_it() {
    let mut device = checklist_device(&three_entries(), &[("a1", close_all())]);
    device
        .set_property("Done", &json!({ "type": "boolean", "value": true }))
        .unwrap();
    assert_eq!(device.run_triggered_automations(NOW).len(), 1);
    assert_eq!(field_of(&device, "e1", "checked"), Some(json!(true)));
    // The automation is replaced by one that counts the ticks.
    assert!(device.remove_automation("a1"));
    device.set_automation("a2", &progress()).unwrap();
    assert!(device.run_triggered_automations(NOW).is_empty());
    // The editor's undo of the tick the automation wrote.
    let mut editor = CrdtDocument::restore(&device.encode_state(), &[]).unwrap();
    editor.enable_update_recording();
    editor
        .set_block_fields("e1", &json!({ "checked": false }))
        .unwrap();
    let undo = editor.take_recorded_update().unwrap();
    device.merge_local_update(&undo).unwrap();
    assert_eq!(
        device.run_triggered_automations(NOW),
        [ran("a2", "Progress", &["Progress"])]
    );
    assert_eq!(property(&device, "Progress"), Some(integer(66)));
}

// FR-AUTO-013, FR-AUTO-087 (DR-0067): the core's own update merged back
// as local (the editor echoing it) changes nothing, runs nothing, and
// keeps what the device recorded since.
#[test]
fn the_cores_own_write_echoed_runs_nothing() {
    let mut device = checklist_device(&three_entries(), &[("a1", progress())]);
    let start = device.encode_state();
    device
        .set_block_fields("e1", &json!({ "checked": true }))
        .unwrap();
    assert_eq!(device.run_triggered_automations(NOW).len(), 1);
    let own = device.take_recorded_update().unwrap();
    device
        .set_block_fields("e3", &json!({ "checked": true }))
        .unwrap();
    assert!(!device.merge_local_update(&own).unwrap());
    let changes = device.take_local_changes();
    assert_eq!(changes.fields.keys().collect::<Vec<_>>(), ["e3"]);
    assert!(changes.properties.is_empty() && changes.inside.is_empty());
    let pending = device.take_recorded_update().unwrap();
    let mut other = CrdtDocument::restore(&start, &[]).unwrap();
    other.apply_update(&own).unwrap();
    other.apply_update(&pending).unwrap();
    assert_eq!(field_of(&other, "e3", "checked"), Some(json!(true)));
    assert!(device.merge_local_update(&own).is_ok());
    assert!(device.run_triggered_automations(NOW).is_empty());
}

// FR-AUTO-086, FR-AUTO-087 (DR-0067): an update the device refuses
// rebuilds its copy with the changes its own writes made and the
// entries a list held before them, so a local add and remove still
// fire.
#[test]
fn a_refused_update_rebuilds_with_the_devices_pending_changes() {
    let mut device = checklist_device(&three_entries(), &[("a1", welcome())]);
    device
        .add_block(&entry("e4", "Four", false), None, Some("list"))
        .unwrap();
    let refused = peer_writes(
        &device,
        FIELDS_ROOT,
        &[(
            "e1|label",
            Any::String("x".repeat(MAX_FIELD_BYTES + 1).into()),
        )],
    );
    assert!(device.apply_update(&refused).is_err());
    device.remove_block_trees(&["e2".into()]).unwrap();
    let mut changes = device.take_local_changes();
    assert_eq!(
        changes.inside["list"]
            .iter()
            .map(|entry| entry.id.as_str())
            .collect::<Vec<_>>(),
        ["e1", "e2", "e3"]
    );
    let runs = device.run_automations_for(&mut changes, NOW);
    assert_eq!(runs, [ran("a1", "Welcome", &["Note"])]);
    assert_eq!(
        property(&device, "Note").unwrap()["value"],
        json!("added Four")
    );
}

// FR-AUTO-010, FR-AUTO-044 (DR-0067): an automation that uses only the
// page runs inside the write and leaves nothing to the device.
#[test]
fn a_page_only_run_leaves_nothing_to_the_device() {
    let mut device = checklist_device(&three_entries(), &[("a1", progress())]);
    device
        .set_block_fields("e3", &json!({ "checked": true }))
        .unwrap();
    let mut changes = device.take_local_changes();
    let runs = device.run_automations_for(&mut changes, NOW);
    assert_eq!(runs, [ran("a1", "Progress", &["Progress"])]);
    assert!(changes.automations.is_empty());
}

// FR-AUTO-091 (DR-0067): one entry whose tick holds text is no tick, and
// does not fail the run over its list, inside the write and on a
// schedule.
#[test]
fn a_malformed_entry_does_not_fail_a_run_over_its_list() {
    let mut device = checklist_device(&three_entries(), &[("a1", progress())]);
    let update = peer_writes(&device, FIELDS_ROOT, &[("e2|checked", any(&json!("yes")))]);
    device.merge_trusted_update(&update).unwrap();
    device
        .set_block_fields("e1", &json!({ "checked": true }))
        .unwrap();
    assert_eq!(
        device.run_triggered_automations(NOW),
        [ran("a1", "Progress", &["Progress"])]
    );
    assert_eq!(property(&device, "Progress"), Some(integer(33)));
    let mut server = CrdtDocument::restore(&device.encode_state(), &[]).unwrap();
    assert!(server.remove_automation("a1"));
    let mut hourly = progress();
    hourly["when"] = json!([{ "kind": "schedule", "every_minutes": 60 }]);
    server.set_automation("s1", &hourly).unwrap();
    server
        .set_block_fields("e3", &json!({ "checked": true }))
        .unwrap();
    let run = server
        .run_scheduled_automation("s1", NOW, &PluginAnswers::new())
        .unwrap();
    assert!(
        matches!(run.result, AutomationResult::Ran { .. }),
        "{run:?}"
    );
    assert_eq!(property(&server, "Progress"), Some(integer(66)));
}

// FR-AUTO-092 (DR-0067): a checklist of more than 1,000 entries that
// gets or loses one fails its added or removed trigger with the run's
// reason, without comparing its members.
#[test]
fn a_list_above_the_cap_fails_without_comparing_members() {
    let entries: Vec<Value> = (0..=1_000)
        .map(|index| entry(&format!("e{index}"), "Task", false))
        .collect();
    let mut device = checklist_device(&entries, &[("a1", welcome())]);
    device
        .add_block(&entry("new", "New", false), None, Some("list"))
        .unwrap();
    let fails = |runs: &[AutomationRun]| matches!(runs, [run] if matches!(&run.result, AutomationResult::Failed { message } if message.contains("more than 1000")));
    let runs = device.run_triggered_automations(NOW);
    assert!(fails(&runs), "{runs:?}");
    device.remove_block_trees(&["e0".into()]).unwrap();
    let runs = device.run_triggered_automations(NOW);
    assert!(fails(&runs), "{runs:?}");
    assert_eq!(property(&device, "Note"), None);
}

// FR-AUTO-091, FR-AUTO-054 (DR-0067): the entries a checklist held
// before a change name each block's type; a block inside it that is no
// entry is no member, so adding or removing one fires nothing, and an
// entry's place counts entries only.
#[test]
fn a_block_inside_a_checklist_that_is_no_entry_is_no_member() {
    let mut device = checklist_device(&three_entries(), &[("a1", welcome())]);
    device
        .add_block(
            &json!({ "id": "x", "type": "text", "value": "t" }),
            Some("e1"),
            Some("list"),
        )
        .unwrap();
    let mut changes = device.take_local_changes();
    assert_eq!(
        changes.inside["list"]
            .iter()
            .map(|block| (block.id.as_str(), block.block_type.as_str()))
            .collect::<Vec<_>>(),
        [("e1", "entry"), ("e2", "entry"), ("e3", "entry")]
    );
    assert!(device.run_automations_for(&mut changes, NOW).is_empty());
    assert!(device.remove_automation("a1"));
    device.set_automation("a2", &close_all()).unwrap();
    device
        .set_property("Done", &json!({ "type": "boolean", "value": true }))
        .unwrap();
    assert_eq!(
        device.run_triggered_automations(NOW),
        [ran(
            "a2",
            "Close all",
            &["Tasks › Entry 1 › checked", "Tasks › Entry 3 › checked"]
        )]
    );
    device.remove_block_trees(&["x".into()]).unwrap();
    let changes = device.take_local_changes();
    assert!(
        changes.inside["list"]
            .iter()
            .any(|block| block.id == "x" && block.block_type == "text")
    );
}

// FR-AUTO-041 (DR-0067): an entry whose id has spaces around it is read
// and written by the id the page holds, never a trimmed one.
#[test]
fn an_entry_whose_id_has_spaces_is_read_by_that_id() {
    let mut device = checklist_device(
        &[entry(" e1 ", "Spaced", false), entry("e2", "Two", true)],
        &[("a1", progress())],
    );
    device
        .set_block_fields(" e1 ", &json!({ "checked": true }))
        .unwrap();
    assert_eq!(
        device.run_triggered_automations(NOW),
        [ran("a1", "Progress", &["Progress"])]
    );
    assert_eq!(property(&device, "Progress"), Some(integer(100)));
}

// -----------------------------------------------------------------------
// DR-0068 packages 5c and 5d-2: an entry's label lives only in
// `text:labels`.
// -----------------------------------------------------------------------

// FR-AUTO-238: appending an entry matching the checklist entry shape
// (`#{ label, checked }`) to an own-page checklist creates a new entry
// block at the end of that checklist with its label in LABELS_ROOT,
// without triggering another automation run (FR-AUTO-013).
#[test]
fn automation_appends_entry_to_page_checklist() {
    const PAGE: &str = "0190a000-0000-7000-8000-0000000000a1";
    const LIST: &str = "0190a000-0000-7000-8000-0000000000c1";
    const NOW: i64 = 1_760_000_000_000;

    let mut doc = CrdtDocument::new();
    doc.set_page_id(PAGE);
    doc.declare_page(PAGE).unwrap();
    doc.enable_update_recording();
    doc.add_blocks(&[
        NewBlock {
            block: json!({ "id": LIST, "type": "checklist", "title": "Tasks" }),
            parent: None,
            before: None,
            label: None,
        },
        NewBlock {
            block: json!({ "id": "e1", "type": "entry", "checked": false, "label": "Existing", "indent": 0 }),
            parent: Some(LIST.into()),
            before: None,
            label: None,
        },
    ])
    .unwrap();
    doc.create_property(
        PAGE,
        "Status",
        &json!({ "type": "string", "value": "Open" }),
        NOW,
    )
    .unwrap();
    let status_id = doc
        .properties_by_id()
        .unwrap()
        .into_iter()
        .find(|p| p.name == "Status")
        .unwrap()
        .id;
    let auto = json!({
        "name": "Add checklist follow-up",
        "rules": [{
            "on": format!("<expression v=\"1\"><value doc=\"{PAGE}\" property=\"{status_id}\"/>.changed</expression>"),
            "if": [],
            "then": [
                {
                    "kind": "append",
                    "target": { "value": { "doc": PAGE, "block": LIST } },
                    "value": format!("<expression v=\"1\">#{{ label: <value doc=\"{PAGE}\" property=\"{status_id}\"/>, checked: false }}</expression>")
                },
                {
                    "kind": "append",
                    "target": { "value": { "doc": PAGE, "block": LIST } },
                    "value": "<expression v=\"1\">#{ label: &quot;Already done&quot;, checked: true }</expression>"
                }
            ]
        }]
    });
    doc.set_automation("add-task", &auto).unwrap();
    let _ = doc.take_local_changes();
    doc.set_property_value(
        &status_id,
        &json!({ "type": "string", "value": "Ship release" }),
    )
    .unwrap();

    let runs = doc.run_triggered_automations(NOW + 2000);
    assert_eq!(runs.len(), 1, "{runs:?}");
    assert!(
        matches!(runs[0].result, AutomationResult::Rules { .. }),
        "{runs:?}"
    );
    let inside = doc.blocks_inside(LIST).unwrap();
    assert_eq!(inside.len(), 3, "{inside:?}");
    assert_eq!(inside[0]["label"], "Existing");
    assert_eq!(inside[1]["label"], "Ship release");
    assert_eq!(inside[1]["checked"], false);
    assert_eq!(inside[1]["indent"], 0);
    assert_eq!(inside[1]["type"], "entry");
    assert_eq!(inside[2]["label"], "Already done");
    assert_eq!(inside[2]["checked"], true);

    // FR-AUTO-248 (DR-0079): cross-rule watch/write cycle between two rules
    // in the same automation is refused, while a single rule modifying and
    // saving back to its own checklist (`#Checklist = #Checklist.map(...)`)
    // runs once without re-triggering, preserves existing entry IDs/indent,
    // and also handles growing, shrinking, and clearing entries cleanly.
    let cross_cycle = json!({
        "name": "Cross-rule checklist cycle",
        "rules": [
            {
                "on": format!("<expression v=\"1\"><value doc=\"{PAGE}\" block=\"{LIST}\"/>.added</expression>"),
                "if": [],
                "then": [{
                    "kind": "set",
                    "target": { "value": { "doc": PAGE, "property": status_id } },
                    "value": "<expression v=\"1\">&quot;Added&quot;</expression>"
                }]
            },
            {
                "on": format!("<expression v=\"1\"><value doc=\"{PAGE}\" property=\"{status_id}\"/>.changed</expression>"),
                "if": [],
                "then": [{
                    "kind": "append",
                    "target": { "value": { "doc": PAGE, "block": LIST } },
                    "value": "<expression v=\"1\">#{ label: &quot;Loop&quot;, checked: false }</expression>"
                }]
            }
        ]
    });
    assert!(
        doc.set_automation("loop-task", &cross_cycle).is_err(),
        "expected cross-rule checklist cycle to be refused"
    );
}

// FR-AUTO-248 (DR-0079): modify all entries in a checklist and check them
// all by writing the mapped list back to the same checklist block — both
// when triggered by that checklist itself (runs once, no loop under
// FR-AUTO-013) and when growing/shrinking/clearing the entry list.
#[test]
fn automation_replaces_page_checklist_in_place_and_without_looping() {
    const PAGE: &str = "0190a000-0000-7000-8000-00000000a248";
    const LIST: &str = "0190a000-0000-7000-8000-000000000248";
    const E1: &str = "e-one";
    const E2: &str = "e-two";
    const E3: &str = "e-three";

    let mut doc = CrdtDocument::new();
    doc.set_page_id(PAGE);
    doc.declare_page(PAGE).unwrap();
    doc.enable_update_recording();
    doc.add_blocks(&[
        NewBlock {
            block: json!({ "id": LIST, "type": "checklist", "title": "Tasks" }),
            parent: None,
            before: None,
            label: None,
        },
        NewBlock {
            block: json!({ "id": E1, "type": "entry", "checked": false, "label": "First", "indent": 0 }),
            parent: Some(LIST.into()),
            before: None,
            label: None,
        },
        NewBlock {
            block: json!({ "id": E2, "type": "entry", "checked": false, "label": "Second", "indent": 1 }),
            parent: Some(LIST.into()),
            before: None,
            label: None,
        },
        NewBlock {
            block: json!({ "id": E3, "type": "entry", "checked": false, "label": "Third", "indent": 0 }),
            parent: Some(LIST.into()),
            before: None,
            label: None,
        },
    ])
    .unwrap();

    let check_all = json!({
        "name": "Check all checklist entries",
        "rules": [{
            "on": format!("<expression v=\"1\"><value doc=\"{PAGE}\" block=\"{LIST}\"/>.changed</expression>"),
            "if": [],
            "then": [{
                "kind": "set",
                "target": { "value": { "doc": PAGE, "block": LIST } },
                "value": format!("<expression v=\"1\"><value doc=\"{PAGE}\" block=\"{LIST}\"/>.map(|entry| (entry + #{{ checked: true }}))</expression>")
            }]
        }]
    });
    doc.set_automation("check-all", &check_all).unwrap();
    let _ = doc.take_local_changes();

    // User ticks the first entry -> automation runs ONCE and checks every entry
    // in place (preserving IDs, labels, and indent) with zero re-triggering.
    doc.set_block_fields(E1, &json!({ "checked": true }))
        .unwrap();
    let runs = doc.run_triggered_automations(NOW + 1000);
    assert_eq!(runs.len(), 1, "{runs:?}");
    assert!(
        matches!(runs[0].result, AutomationResult::Rules { .. }),
        "{runs:?}"
    );
    assert!(
        doc.run_triggered_automations(NOW + 2000).is_empty(),
        "in-place checklist write must never re-trigger itself (FR-AUTO-013)"
    );

    let inside = doc.blocks_inside(LIST).unwrap();
    assert_eq!(inside.len(), 3, "{inside:?}");
    assert_eq!(inside[0]["id"], E1);
    assert_eq!(inside[0]["checked"], true);
    assert_eq!(inside[0]["label"], "First");
    assert_eq!(inside[1]["id"], E2);
    assert_eq!(inside[1]["checked"], true);
    assert_eq!(inside[1]["label"], "Second");
    assert_eq!(inside[1]["indent"], 1);
    assert_eq!(inside[2]["id"], E3);
    assert_eq!(inside[2]["checked"], true);
    assert_eq!(inside[2]["label"], "Third");

    // Shrinking removes surplus entries while preserving kept IDs; growing
    // appends new entries; clearing (`[]`) empties the checklist.
    let shrink = planrs_automation::Write {
        document: None,
        block: Some(LIST.into()),
        property: String::new(),
        value: Some(json!([
            { "label": "First updated", "checked": false }
        ])),
        append_entry: false,
        replace_checklist: true,
        replace_table: false,
        append_comment: false,
        set_poll_closed: false,
    };
    assert_eq!(
        doc.write_automation_properties(&[shrink], NOW + 3000)
            .unwrap(),
        vec![0]
    );
    let after_shrink = doc.blocks_inside(LIST).unwrap();
    assert_eq!(after_shrink.len(), 1, "{after_shrink:?}");
    assert_eq!(after_shrink[0]["id"], E1);
    assert_eq!(after_shrink[0]["label"], "First updated");
    assert_eq!(after_shrink[0]["checked"], false);

    let grow = planrs_automation::Write {
        document: None,
        block: Some(LIST.into()),
        property: String::new(),
        value: Some(json!([
            { "label": "First updated", "checked": false },
            { "label": "Added item", "checked": true }
        ])),
        append_entry: false,
        replace_checklist: true,
        replace_table: false,
        append_comment: false,
        set_poll_closed: false,
    };
    assert_eq!(
        doc.write_automation_properties(&[grow], NOW + 4000)
            .unwrap(),
        vec![0]
    );
    let after_grow = doc.blocks_inside(LIST).unwrap();
    assert_eq!(after_grow.len(), 2, "{after_grow:?}");
    assert_eq!(after_grow[0]["id"], E1);
    assert_eq!(after_grow[1]["label"], "Added item");
    assert_eq!(after_grow[1]["checked"], true);

    let clear = planrs_automation::Write {
        document: None,
        block: Some(LIST.into()),
        property: String::new(),
        value: Some(json!([])),
        append_entry: false,
        replace_checklist: true,
        replace_table: false,
        append_comment: false,
        set_poll_closed: false,
    };
    assert_eq!(
        doc.write_automation_properties(&[clear], NOW + 5000)
            .unwrap(),
        vec![0]
    );
    assert!(doc.blocks_inside(LIST).unwrap().is_empty());
}

// FR-AUTO-300, FR-AUTO-301, FR-AUTO-302: comments triggers fire for top-level
// comments, replies, likes, dislikes (including atomic like<->dislike switch),
// and emoji reactions, while deleting a comment emits no reaction removals.
#[test]
fn comments_triggers_fire_on_comment_reply_like_dislike_and_reaction() {
    const PAGE: &str = "11111111-1111-4111-8111-111111111111";
    const SECTION: &str = "22222222-2222-4222-8222-222222222222";
    const C1: &str = "33333333-3333-4333-8333-333333333333";
    const R1: &str = "44444444-4444-4444-8444-444444444444";
    const ALICE: &str = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const BOB: &str = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const PROP_LAST: &str = "55555555-5555-4555-8555-555555555555";
    const PROP_DISLIKE: &str = "66666666-6666-4666-8666-666666666666";
    const PROP_UNLIKE: &str = "77777777-7777-4777-8777-777777777777";
    const PROP_REACT: &str = "88888888-8888-4888-8888-888888888888";

    let mut doc = CrdtDocument::new();
    doc.enable_update_recording();
    doc.declare_page(PAGE).unwrap();
    doc.set_page_id(PAGE);
    doc.create_property(PAGE, "last_event", &json!(""), NOW)
        .unwrap();
    doc.create_property(PAGE, "last_reply", &json!(""), NOW)
        .unwrap();
    doc.create_property(PAGE, "last_dislike", &json!(""), NOW)
        .unwrap();
    doc.create_property(PAGE, "last_unlike", &json!(""), NOW)
        .unwrap();
    doc.create_property(PAGE, "last_react", &json!(""), NOW)
        .unwrap();
    // Look up actual property ids so Shape-2 value nodes reference them.
    let prop_id = |doc: &CrdtDocument, name: &str| {
        doc.properties_by_id()
            .unwrap()
            .into_iter()
            .find(|p| p.name == name)
            .unwrap()
            .id
    };
    let p_last = prop_id(&doc, "last_event");
    let p_reply = prop_id(&doc, "last_reply");
    let p_dislike = prop_id(&doc, "last_dislike");
    let p_unlike = prop_id(&doc, "last_unlike");
    let p_react = prop_id(&doc, "last_react");
    let _ = (PROP_LAST, PROP_DISLIKE, PROP_UNLIKE, PROP_REACT);

    doc.add_block(
        &json!({ "id": SECTION, "type": "comments", "comments": { "title": "Discussion" } }),
        None,
        None,
    )
    .unwrap();

    let block_chip = format!(r#"<value block="{SECTION}" doc="{PAGE}"/>"#);
    let set_prop = |pid: &str, expr: &str| {
        json!({
            "kind": "set",
            "target": { "value": { "doc": PAGE, "property": pid } },
            "value": format!(r#"<expression v="1">{expr}</expression>"#),
        })
    };

    doc.set_automation(
        "comments_watch",
        &json!({
            "name": "Comments Watch",
            "enabled": true,
            "rules": [
                {
                    "on": format!(r#"<expression v="1">{block_chip}.comment_added</expression>"#),
                    "then": [set_prop(&p_last, "&quot;comment:&quot; + trigger.author + &quot;:&quot; + trigger.body")]
                },
                {
                    "on": format!(r#"<expression v="1">{block_chip}.reply_added</expression>"#),
                    "then": [set_prop(&p_reply, "&quot;reply:&quot; + trigger.reply_to + &quot;:&quot; + trigger.body")]
                },
                {
                    "on": format!(r#"<expression v="1">{block_chip}.dislike_added</expression>"#),
                    "then": [set_prop(&p_dislike, "trigger.kind + &quot;:&quot; + trigger.action + &quot;:&quot; + trigger.user")]
                },
                {
                    "on": format!(r#"<expression v="1">{block_chip}.like_removed</expression>"#),
                    "then": [set_prop(&p_unlike, "trigger.kind + &quot;:&quot; + trigger.action + &quot;:&quot; + trigger.user")]
                },
                {
                    "on": format!(r#"<expression v="1">{block_chip}.reaction_added</expression>"#),
                    "then": [set_prop(&p_react, "trigger.kind + &quot;:&quot; + trigger.emoji + &quot;:&quot; + trigger.user")]
                }
            ]
        }),
    )
    .unwrap();
    let _ = doc.take_local_changes();

    // 1. Top-level comment with HTML body triggers comment_added with stripped plain text.
    doc.add_block(
        &json!({
            "id": C1,
            "type": "comment",
            "author": ALICE,
            "body": "<p>Hello <strong>world</strong> &amp; team</p>",
            "createdAt": "2026-12-12T10:00:00.000Z"
        }),
        None,
        Some(SECTION),
    )
    .unwrap();
    let mut changes = doc.take_local_changes();
    let runs = doc.run_automations_for(&mut changes, NOW + 100);
    assert_eq!(runs.len(), 1, "{runs:?}");
    assert_eq!(
        doc.get_properties().unwrap()["last_event"],
        json!(format!("comment:{ALICE}:Hello world & team"))
    );

    // 2. Reply triggers reply_added (not comment_added).
    doc.add_block(
        &json!({
            "id": R1,
            "type": "comment",
            "author": BOB,
            "body": "Sounds good!",
            "createdAt": "2026-12-12T10:01:00.000Z",
            "replyTo": C1
        }),
        None,
        Some(SECTION),
    )
    .unwrap();
    let mut changes = doc.take_local_changes();
    let runs = doc.run_automations_for(&mut changes, NOW + 200);
    assert_eq!(runs.len(), 1, "{runs:?}");
    assert_eq!(
        doc.get_properties().unwrap()["last_reply"],
        json!(format!("reply:{C1}:Sounds good!"))
    );
    // Top-level comment_added must NOT have fired for the reply.
    assert_eq!(
        doc.get_properties().unwrap()["last_event"],
        json!(format!("comment:{ALICE}:Hello world & team"))
    );

    // 3. Add a like, then atomically switch like -> dislike in one transaction.
    doc.set_block_fields(C1, &json!({ format!("like:{BOB}"): true }))
        .unwrap();
    let mut changes = doc.take_local_changes();
    let _ = doc.run_automations_for(&mut changes, NOW + 300);

    doc.set_block_fields(
        C1,
        &json!({
            format!("like:{BOB}"): null,
            format!("dislike:{BOB}"): true
        }),
    )
    .unwrap();
    let mut changes = doc.take_local_changes();
    let runs = doc.run_automations_for(&mut changes, NOW + 400);
    assert_eq!(runs.len(), 1, "{runs:?}");
    let props = doc.get_properties().unwrap();
    assert_eq!(props["last_unlike"], json!(format!("like:removed:{BOB}")));
    assert_eq!(props["last_dislike"], json!(format!("dislike:added:{BOB}")));

    // 4. Add an emoji reaction.
    doc.set_block_fields(C1, &json!({ format!("react:🔥:{ALICE}"): true }))
        .unwrap();
    let mut changes = doc.take_local_changes();
    let _ = doc.run_automations_for(&mut changes, NOW + 500);
    assert_eq!(
        doc.get_properties().unwrap()["last_react"],
        json!(format!("reaction:🔥:{ALICE}"))
    );

    // 5. Deleting a comment that still has dislike/reaction must NOT emit removals.
    doc.set_property_value(&p_unlike, &json!("sentinel"))
        .unwrap();
    let _ = doc.take_local_changes();
    doc.remove_blocks(&[C1.to_owned()]).unwrap();
    let mut changes = doc.take_local_changes();
    let runs = doc.run_automations_for(&mut changes, NOW + 600);
    assert!(
        runs.is_empty(),
        "deleting comment should not fire reaction/like removals: {runs:?}"
    );
    assert_eq!(
        doc.get_properties().unwrap()["last_unlike"],
        json!("sentinel")
    );
}

// FR-AUTO-300, FR-COMMENT-011, FR-COMMENT-014, FR-COMMENT-016, FR-COLLAB-088:
// posting comments/replies via automation attributes author, flattens replies
// to root, syncs map:commenters, and toggles resolved (removing on false).
#[test]
fn comment_actions_post_flattened_reply_sync_commenters_and_toggle_resolved() {
    const PAGE: &str = "11111111-1111-4111-8111-111111111112";
    const SECTION: &str = "22222222-2222-4222-8222-222222222223";
    const C1: &str = "33333333-3333-4333-8333-333333333334";
    const R1: &str = "44444444-4444-4444-8444-444444444445";
    const ALICE: &str = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaab";
    const BOT: &str = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

    let mut doc = CrdtDocument::new();
    doc.enable_update_recording();
    doc.declare_page(PAGE).unwrap();
    doc.set_page_id(PAGE);
    doc.add_block(
        &json!({ "id": SECTION, "type": "comments", "comments": { "title": "Notes" } }),
        None,
        None,
    )
    .unwrap();
    doc.add_block(
        &json!({
            "id": C1,
            "type": "comment",
            "author": ALICE,
            "body": "Root question",
            "createdAt": "2026-12-12T10:00:00.000Z"
        }),
        None,
        Some(SECTION),
    )
    .unwrap();
    doc.add_block(
        &json!({
            "id": R1,
            "type": "comment",
            "author": ALICE,
            "body": "First reply",
            "createdAt": "2026-12-12T10:01:00.000Z",
            "replyTo": C1
        }),
        None,
        Some(SECTION),
    )
    .unwrap();

    // Without actor id, posting a comment is refused atomically.
    let append_reply = planrs_automation::Write {
        document: None,
        block: Some(SECTION.into()),
        property: String::new(),
        value: Some(json!({ "body": "Automated follow-up", "reply_to": R1 })),
        append_entry: false,
        replace_checklist: false,
        replace_table: false,
        append_comment: true,
        set_poll_closed: false,
    };
    assert!(
        doc.write_automation_properties(std::slice::from_ref(&append_reply), NOW)
            .is_err()
    );

    // With valid UUID actor, reply_to: R1 flattens to root C1 and registers BOT in map:commenters.
    doc.set_actor_id(Some(BOT));
    let changed = doc
        .write_automation_properties(&[append_reply], NOW + 1000)
        .unwrap();
    assert_eq!(changed, vec![0]);
    let inside = doc.blocks_inside(SECTION).unwrap();
    assert_eq!(inside.len(), 3, "{inside:?}");
    let posted = &inside[2];
    assert_eq!(posted["type"], "comment");
    assert_eq!(posted["author"], BOT);
    assert_eq!(posted["body"], "Automated follow-up");
    assert_eq!(
        posted["replyTo"], C1,
        "reply to a reply must flatten to root"
    );
    assert!(
        doc.commenters().contains(&BOT.to_owned()),
        "map:commenters synced"
    );

    // Set comment.resolved = true, then false (must remove field, not store false).
    let resolve = planrs_automation::Write {
        document: None,
        block: Some(C1.into()),
        property: "resolved".into(),
        value: Some(json!(true)),
        append_entry: false,
        replace_checklist: false,
        replace_table: false,
        append_comment: false,
        set_poll_closed: false,
    };
    assert_eq!(
        doc.write_automation_properties(&[resolve], NOW + 2000)
            .unwrap(),
        vec![0]
    );
    assert_eq!(doc.block(C1).unwrap().unwrap()["resolved"], json!(true));

    let unresolve = planrs_automation::Write {
        document: None,
        block: Some(C1.into()),
        property: "resolved".into(),
        value: Some(json!(false)),
        append_entry: false,
        replace_checklist: false,
        replace_table: false,
        append_comment: false,
        set_poll_closed: false,
    };
    assert_eq!(
        doc.write_automation_properties(&[unresolve], NOW + 3000)
            .unwrap(),
        vec![0]
    );
    assert!(
        doc.block(C1).unwrap().unwrap().get("resolved").is_none(),
        "resolved=false must remove the field per FR-COMMENT-011"
    );

    // Direct write to read-only comment field is refused.
    let bad_write = planrs_automation::Write {
        document: None,
        block: Some(C1.into()),
        property: "body".into(),
        value: Some(json!("hijacked")),
        append_entry: false,
        replace_checklist: false,
        replace_table: false,
        append_comment: false,
        set_poll_closed: false,
    };
    assert!(
        doc.write_automation_properties(&[bad_write], NOW + 4000)
            .is_err()
    );
}

// FR-AUTO-303, FR-AUTO-304, FR-AUTO-305: poll vote_added/vote_removed (including atomic
// single-choice switch and option-deletion suppression), poll_closed on
// false->true only, and Set Poll.closed action without re-triggering.
#[test]
fn poll_vote_and_closure_triggers_and_close_reopen_actions() {
    const PAGE: &str = "11111111-1111-4111-8111-111111111113";
    const POLL: &str = "22222222-2222-4222-8222-222222222224";
    const OPT1: &str = "33333333-3333-4333-8333-333333333335";
    const OPT2: &str = "44444444-4444-4444-8444-444444444446";
    const ALICE: &str = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaac";

    let mut doc = CrdtDocument::new();
    doc.enable_update_recording();
    doc.declare_page(PAGE).unwrap();
    doc.set_page_id(PAGE);
    doc.create_property(PAGE, "vote_in", &json!(""), NOW)
        .unwrap();
    doc.create_property(PAGE, "vote_out", &json!(""), NOW)
        .unwrap();
    doc.create_property(PAGE, "closed_msg", &json!(""), NOW)
        .unwrap();
    let prop_id = |doc: &CrdtDocument, name: &str| {
        doc.properties_by_id()
            .unwrap()
            .into_iter()
            .find(|p| p.name == name)
            .unwrap()
            .id
    };
    let p_in = prop_id(&doc, "vote_in");
    let p_out = prop_id(&doc, "vote_out");
    let p_closed = prop_id(&doc, "closed_msg");

    doc.add_blocks(&[
        NewBlock {
            block: json!({ "id": POLL, "type": "poll", "poll": { "question": "Lunch?" } }),
            parent: None,
            before: None,
            label: None,
        },
        NewBlock {
            block: json!({ "id": OPT1, "type": "poll_option", "label": "Pizza" }),
            parent: Some(POLL.into()),
            before: None,
            label: None,
        },
        NewBlock {
            block: json!({ "id": OPT2, "type": "poll_option", "label": "Sushi" }),
            parent: Some(POLL.into()),
            before: None,
            label: None,
        },
    ])
    .unwrap();

    let poll_chip = format!(r#"<value block="{POLL}" doc="{PAGE}"/>"#);
    let set_prop = |pid: &str, expr: &str| {
        json!({
            "kind": "set",
            "target": { "value": { "doc": PAGE, "property": pid } },
            "value": format!(r#"<expression v="1">{expr}</expression>"#),
        })
    };
    doc.set_automation(
        "poll_watch",
        &json!({
            "name": "Poll Watch",
            "enabled": true,
            "rules": [
                {
                    "on": format!(r#"<expression v="1">{poll_chip}.vote_added</expression>"#),
                    "then": [set_prop(&p_in, "trigger.option_label + &quot;:&quot; + trigger.voter + &quot;:&quot; + text(trigger.total_votes)")]
                },
                {
                    "on": format!(r#"<expression v="1">{poll_chip}.vote_removed</expression>"#),
                    "then": [set_prop(&p_out, "trigger.option_label + &quot;:&quot; + trigger.voter")]
                },
                {
                    "on": format!(r#"<expression v="1">{poll_chip}.closed</expression>"#),
                    "then": [set_prop(&p_closed, "trigger.question + &quot;:&quot; + text(trigger.total_votes)")]
                }
            ]
        }),
    )
    .unwrap();
    let _ = doc.take_local_changes();

    // 1. Alice votes Pizza.
    doc.set_block_fields(OPT1, &json!({ format!("vote:{ALICE}"): true }))
        .unwrap();
    let mut changes = doc.take_local_changes();
    let _ = doc.run_automations_for(&mut changes, NOW + 100);
    assert_eq!(
        doc.get_properties().unwrap()["vote_in"],
        json!(format!("Pizza:{ALICE}:1"))
    );

    // 2. Single-choice switch Pizza -> Sushi in one transaction fires both vote_added and vote_removed.
    doc.set_blocks_fields(&[
        (OPT1.into(), [(format!("vote:{ALICE}"), json!(null))].into()),
        (OPT2.into(), [(format!("vote:{ALICE}"), json!(true))].into()),
    ])
    .unwrap();
    let mut changes = doc.take_local_changes();
    let _ = doc.run_automations_for(&mut changes, NOW + 200);
    let props = doc.get_properties().unwrap();
    assert_eq!(props["vote_in"], json!(format!("Sushi:{ALICE}:1")));
    assert_eq!(props["vote_out"], json!(format!("Pizza:{ALICE}")));

    // 3. Deleting an option with votes must NOT fire vote_removed.
    doc.set_property_value(&p_out, &json!("sentinel")).unwrap();
    let _ = doc.take_local_changes();
    doc.remove_blocks(&[OPT2.to_owned()]).unwrap();
    let mut changes = doc.take_local_changes();
    let runs = doc.run_automations_for(&mut changes, NOW + 300);
    assert!(
        runs.is_empty(),
        "deleting option must not fire vote_removed: {runs:?}"
    );
    assert_eq!(doc.get_properties().unwrap()["vote_out"], json!("sentinel"));

    // 4. Closing poll manually triggers poll_closed; reopening does NOT.
    doc.patch_block(
        POLL,
        &json!({ "poll": { "question": "Lunch?", "closed": true } }),
    )
    .unwrap();
    let mut changes = doc.take_local_changes();
    let _ = doc.run_automations_for(&mut changes, NOW + 400);
    assert_eq!(
        doc.get_properties().unwrap()["closed_msg"],
        json!("Lunch?:0")
    );

    doc.set_property_value(&p_closed, &json!("reset")).unwrap();
    let _ = doc.take_local_changes();
    doc.patch_block(POLL, &json!({ "poll": { "question": "Lunch?" } }))
        .unwrap();
    let mut changes = doc.take_local_changes();
    let runs = doc.run_automations_for(&mut changes, NOW + 500);
    assert!(
        runs.is_empty(),
        "reopening poll must not fire poll_closed: {runs:?}"
    );

    // 5. Automation write sets poll.closed = true without re-triggering, then false removes closed key.
    let close_write = planrs_automation::Write {
        document: None,
        block: Some(POLL.into()),
        property: "closed".into(),
        value: Some(json!(true)),
        append_entry: false,
        replace_checklist: false,
        replace_table: false,
        append_comment: false,
        set_poll_closed: true,
    };
    assert_eq!(
        doc.write_automation_properties(std::slice::from_ref(&close_write), NOW + 600)
            .unwrap(),
        vec![0]
    );
    assert_eq!(
        doc.block(POLL).unwrap().unwrap()["poll"]["closed"],
        json!(true)
    );
    // Re-closing is a no-op.
    assert!(
        doc.write_automation_properties(&[close_write], NOW + 650)
            .unwrap()
            .is_empty()
    );
    // Automation writes do not leave local changes to re-trigger poll_closed.
    assert!(doc.take_local_changes().is_empty());

    let reopen_write = planrs_automation::Write {
        document: None,
        block: Some(POLL.into()),
        property: "closed".into(),
        value: Some(json!(false)),
        append_entry: false,
        replace_checklist: false,
        replace_table: false,
        append_comment: false,
        set_poll_closed: true,
    };
    assert_eq!(
        doc.write_automation_properties(&[reopen_write], NOW + 700)
            .unwrap(),
        vec![0]
    );
    assert!(
        doc.block(POLL).unwrap().unwrap()["poll"]
            .get("closed")
            .is_none()
    );
}

// FR-AUTO-306: poll deadline info parsing (including strict deadlineRef
// precedence) and server-side run_poll_deadline_automation_with closing poll +
// posting summary comment attributed to actor_id with PollDeadline trace kind.
#[test]
fn poll_deadline_server_run_closes_poll_and_posts_comment() {
    const PAGE: &str = "11111111-1111-4111-8111-111111111114";
    const REF_DOC: &str = "99999999-9999-4999-8999-999999999999";
    const POLL: &str = "22222222-2222-4222-8222-222222222225";
    const COMMENTS: &str = "33333333-3333-4333-8333-333333333336";
    const AUTHOR: &str = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

    let mut doc = CrdtDocument::new();
    doc.enable_update_recording();
    doc.declare_page(PAGE).unwrap();
    doc.set_page_id(PAGE);
    doc.add_blocks(&[
        NewBlock {
            block: json!({
                "id": POLL,
                "type": "poll",
                "poll": {
                    "question": "Release date?",
                    "deadline": "2026-12-10T10:00:00Z",
                    "deadlineRef": { "$ref": REF_DOC, "property": "launch.cutoff" }
                }
            }),
            parent: None,
            before: None,
            label: None,
        },
        NewBlock {
            block: json!({ "id": COMMENTS, "type": "comments", "comments": {} }),
            parent: None,
            before: None,
            label: None,
        },
    ])
    .unwrap();

    // deadlineRef takes strict precedence over static deadline.
    let (source, closed) = doc.poll_deadline_info(POLL);
    assert!(!closed);
    assert_eq!(
        source,
        planrs_automation::PollDeadlineSource::Ref {
            document_id: REF_DOC.to_owned(),
            property: "launch.cutoff".to_owned(),
        }
    );

    let poll_chip = format!(r#"<value block="{POLL}" doc="{PAGE}"/>"#);
    doc.set_automation(
        "deadline_auto",
        &json!({
            "name": "Close on Deadline",
            "enabled": true,
            "rules": [
                {
                    "on": format!(r#"<expression v="1">{poll_chip}.deadline</expression>"#),
                    "then": [
                        {
                            "kind": "set",
                            "target": { "value": { "doc": PAGE, "block": POLL, "field": "closed" } },
                            "value": r#"<expression v="1">true</expression>"#
                        },
                        {
                            "kind": "append",
                            "target": { "value": { "doc": PAGE, "block": COMMENTS } },
                            "value": r#"<expression v="1">&quot;Poll closed at &quot; + trigger.deadline + &quot; (&quot; + trigger.question + &quot;)&quot;</expression>"#
                        }
                    ]
                }
            ]
        }),
    )
    .unwrap();
    assert!(doc.has_poll_deadline_triggers());

    let catalog = planrs_automation::plugins::PluginCatalog::default();
    let answers = PluginAnswers::default();
    let run = doc
        .run_poll_deadline_automation_with(
            "deadline_auto",
            POLL,
            "2026-12-12T12:00:00.000Z",
            Some((REF_DOC, "launch.cutoff")),
            Some(AUTHOR),
            NOW + 5000,
            planrs_automation::Answers {
                catalog: &catalog,
                answers: &answers,
            },
        )
        .unwrap();
    assert!(
        matches!(run.result, AutomationResult::Rules { .. }),
        "expected Rules outcome: {run:?}"
    );
    assert_eq!(
        doc.block(POLL).unwrap().unwrap()["poll"]["closed"],
        json!(true)
    );
    let comments = doc.blocks_inside(COMMENTS).unwrap();
    assert_eq!(comments.len(), 1);
    assert_eq!(comments[0]["author"], AUTHOR);
    assert_eq!(
        comments[0]["body"],
        "Poll closed at 2026-12-12T12:00:00.000Z (Release date?)"
    );
    assert!(doc.commenters().contains(&AUTHOR.to_owned()));
    let traces = doc.automation_traces();
    let latest = &traces["deadline_auto"].traces[0];
    assert_eq!(
        latest.trigger_kind,
        planrs_automation::TraceTriggerKind::PollDeadline
    );
    assert_eq!(latest.origin, planrs_automation::TraceOrigin::Server);

    // Reopen poll and verify stale claim races return `Skipped` without writing:
    // (a) linked deadlineRef mismatch (repointed or static claim against ref poll)
    doc.patch_block(
        POLL,
        &json!({
            "poll": {
                "question": "Release date?",
                "closed": false,
                "deadline": "2026-12-10T10:00:00Z",
                "deadlineRef": { "$ref": REF_DOC, "property": "launch.cutoff" }
            }
        }),
    )
    .unwrap();
    let mismatch = doc
        .run_poll_deadline_automation_with(
            "deadline_auto",
            POLL,
            "2026-12-12T12:00:00.000Z",
            Some((REF_DOC, "other_prop")),
            Some(AUTHOR),
            NOW + 6000,
            planrs_automation::Answers {
                catalog: &catalog,
                answers: &answers,
            },
        )
        .unwrap();
    assert!(matches!(mismatch.result, AutomationResult::Skipped { .. }));
    assert_eq!(
        doc.block(POLL).unwrap().unwrap()["poll"]["closed"],
        json!(false)
    );
    // (b) static deadline extended to the future after claim returns `Skipped`
    doc.patch_block(
        POLL,
        &json!({
            "poll": {
                "question": "Release date?",
                "closed": false,
                "deadline": "2035-01-01T00:00:00Z"
            }
        }),
    )
    .unwrap();
    let extended = doc
        .run_poll_deadline_automation_with(
            "deadline_auto",
            POLL,
            "2026-12-12T12:00:00.000Z",
            None,
            Some(AUTHOR),
            NOW + 7000,
            planrs_automation::Answers {
                catalog: &catalog,
                answers: &answers,
            },
        )
        .unwrap();
    assert!(matches!(extended.result, AutomationResult::Skipped { .. }));
    assert_eq!(
        doc.block(POLL).unwrap().unwrap()["poll"]["closed"],
        json!(false)
    );
    // (c) concurrent CRDT delete-vs-edit removing POLL from `page_block_order`
    // while another replica keeps its `map:blocks` entry still marks `page_blocks_changed`.
    #[cfg(feature = "server")]
    {
        let mut replica_a = CrdtDocument::restore(&doc.encode_state(), &[]).unwrap();
        let mut replica_b = CrdtDocument::restore(&doc.encode_state(), &[]).unwrap();
        let _ = replica_a.take_page_blocks_changed();
        let _ = replica_b.take_page_blocks_changed();
        let sv_a = replica_a.state_vector();
        replica_a.remove_block(POLL).unwrap();
        let del_update = replica_a.encode_state_since(&sv_a);
        // Applying delete onto replica_b removes POLL from display order and flags `page_blocks_changed`.
        let _ = replica_b.take_page_blocks_changed();
        replica_b.apply_update(&del_update).unwrap();
        assert!(replica_b.take_page_blocks_changed());
    }
}

// FR-AUTO-303, FR-AUTO-306: editing a same-page property referenced by
// `poll.deadlineRef` propagates old and new UTC deadlines to own-page
// `#Poll › Deadline` change triggers, and marks cross-page `deadlineRef` polls
// for the device runner when the poll block changes.
#[test]
fn same_page_poll_deadline_ref_change_triggers_deadline_watchers() {
    const PAGE: &str = "11111111-1111-4111-8111-111111111160";
    const OTHER: &str = "11111111-1111-4111-8111-111111111161";
    const POLL: &str = "22222222-2222-4222-8222-222222222260";
    const CROSS_POLL: &str = "22222222-2222-4222-8222-222222222261";
    const NOW: i64 = 1_765_400_000_000;

    let mut doc = CrdtDocument::new();
    doc.enable_update_recording();
    doc.declare_page(PAGE).unwrap();
    doc.set_page_id(PAGE);
    let cutoff_id = doc
        .create_property(
            PAGE,
            "cutoff",
            &json!({ "type": "date", "value": "2030-05-10" }),
            1,
        )
        .unwrap();
    let log_id = doc
        .create_property(
            PAGE,
            "DeadlineLog",
            &json!({ "type": "string", "value": "" }),
            2,
        )
        .unwrap();
    let cross_log_id = doc
        .create_property(
            PAGE,
            "CrossLog",
            &json!({ "type": "string", "value": "" }),
            3,
        )
        .unwrap();
    doc.add_blocks(&[
        NewBlock {
            block: json!({
                "id": POLL,
                "type": "poll",
                "poll": {
                    "question": "Same-page deadline?",
                    "deadlineRef": { "$ref": PAGE, "property": "cutoff" }
                }
            }),
            parent: None,
            before: None,
            label: None,
        },
        NewBlock {
            block: json!({
                "id": CROSS_POLL,
                "type": "poll",
                "poll": {
                    "question": "Cross-page deadline?",
                    "deadlineRef": { "$ref": OTHER, "property": "cutoff" }
                }
            }),
            parent: None,
            before: None,
            label: None,
        },
    ])
    .unwrap();

    let poll_dl = format!(r#"<value block="{POLL}" doc="{PAGE}" field="deadline"/>"#);
    let poll_dl_old = format!(r#"<value block="{POLL}" doc="{PAGE}" field="deadline" of="old"/>"#);
    let cross_dl = format!(r#"<value block="{CROSS_POLL}" doc="{PAGE}" field="deadline"/>"#);
    doc.set_automation(
        "watch_same_dl",
        &json!({
            "name": "Watch Same-Page Ref Deadline",
            "enabled": true,
            "rules": [{
                "on": format!(r#"<expression v="1">{poll_dl}.changed</expression>"#),
                "then": [{
                    "kind": "set",
                    "target": { "value": { "doc": PAGE, "property": log_id } },
                    "value": format!(r#"<expression v="1">{poll_dl_old} + &quot;-&gt;&quot; + {poll_dl}</expression>"#)
                }]
            }]
        }),
    )
    .unwrap();
    doc.set_automation(
        "watch_cross_dl",
        &json!({
            "name": "Watch Cross-Page Ref Deadline",
            "enabled": true,
            "rules": [{
                "on": format!(r#"<expression v="1">{cross_dl}.changed</expression>"#),
                "then": [{
                    "kind": "set",
                    "target": { "value": { "doc": PAGE, "property": cross_log_id } },
                    "value": format!(r#"<expression v="1">{cross_dl}</expression>"#)
                }]
            }]
        }),
    )
    .unwrap();
    let _ = doc.take_local_changes();

    // 1. Editing the referenced same-page property fires the `#Poll › Deadline` trigger with exact old -> new UTC values.
    doc.set_property_value(
        &cutoff_id,
        &json!({ "type": "date", "value": "2030-05-12" }),
    )
    .unwrap();
    let mut changes = doc.take_local_changes();
    let runs = doc.run_automations_for(&mut changes, NOW);
    assert_eq!(runs.len(), 1, "expected watch_same_dl to run: {runs:?}");
    assert_eq!(runs[0].automation, "watch_same_dl");
    assert_eq!(
        doc.get_properties().unwrap()["DeadlineLog"]["value"],
        json!("2030-05-11T00:00:00.000Z->2030-05-13T00:00:00.000Z")
    );

    // 2. Patching the cross-page poll block delegates `watch_cross_dl` to the device runner via `changes.automations`.
    let _ = doc.take_local_changes();
    doc.patch_block(
        CROSS_POLL,
        &json!({
            "poll": {
                "question": "Cross-page deadline?",
                "deadlineRef": { "$ref": OTHER, "property": "cutoff_v2" }
            }
        }),
    )
    .unwrap();
    let mut cross_changes = doc.take_local_changes();
    let cross_runs = doc.run_automations_for(&mut cross_changes, NOW + 1000);
    assert!(cross_runs.is_empty());
    assert!(
        cross_changes.automations.contains("watch_cross_dl"),
        "expected cross-page deadlineRef poll watcher to be handed to device runner: {:?}",
        cross_changes.automations
    );
}
