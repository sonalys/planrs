use super::*;
use planrs_automation::plugins::PluginAnswers;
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
    let self_trim = json!({
        "name": "Trim note",
        "context": { "note": { "kind": "property", "name": "Note", "type": "string" } },
        "when": [{ "kind": "changed", "handle": "note" }],
        "then": [{ "kind": "set", "handle": "note", "value": "note.trim()" }]
    });
    document.set_automation("a3", &self_trim).unwrap();
}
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
    assert_eq!(property(&document, "Flag"), None);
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
    assert!(document.run_triggered_automations(NOW).is_empty());
}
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
#[test]
fn an_update_from_elsewhere_runs_no_automation() {
    let mut device = automated_document();
    let mut other = CrdtDocument::restore(&device.encode_state(), &[]).unwrap();
    other.enable_update_recording();
    other
        .set_property("Progress", &json!({ "type": "integer", "value": 100 }))
        .unwrap();
    let update = other.take_recorded_update().unwrap();
    device.apply_update(&update).unwrap();
    assert!(device.run_triggered_automations(NOW).is_empty());
    assert_eq!(property(&device, "Status"), None);
}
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
    let a_year_later = NOW + 365 * 24 * 60 * 60 * 1000;
    let mut replayed = CrdtDocument::restore(&[], &[saved.clone(), changed.clone()]).unwrap();
    assert_eq!(property(&replayed, "Stamp"), stamp);
    assert!(replayed.run_triggered_automations(a_year_later).is_empty());
    assert_eq!(property(&replayed, "Stamp"), stamp);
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
#[test]
fn two_writers_change_two_automations_and_both_stay() {
    let mut left = automated_document();
    let mut right = CrdtDocument::restore(&left.encode_state(), &[]).unwrap();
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
    left.set_automation("a1", &template).unwrap();
}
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
#[test]
fn a_scheduled_run_writes_and_triggers_nothing() {
    let mut document = automated_document();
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
    let update = device.take_recorded_update().unwrap();
    let mut other = CrdtDocument::restore(&before, &[]).unwrap();
    other.apply_update(&update).unwrap();
    assert_eq!(field_of(&other, "e1", "checked"), Some(json!(true)));
    assert_eq!(property(&other, "Progress"), Some(integer(66)));
    assert_eq!(device.take_local_changes(), LocalChanges::default());
    assert!(device.run_triggered_automations(NOW).is_empty());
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
#[test]
fn for_each_writes_the_pages_entries_in_the_changes_update() {
    let mut device = checklist_device(&three_entries(), &[("a1", close_all())]);
    let before = device.encode_state();
    device
        .set_property("Done", &json!({ "type": "boolean", "value": true }))
        .unwrap();
    let runs = device.run_triggered_automations(NOW);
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
            append_recurring_task: false,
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
#[cfg(feature = "server")]
fn view_block(id: &str) -> Value {
    json!({ "id": id, "type": "view", "view": { "$ref": "source", "block": "list" } })
}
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
    assert!(delta.is_some());
    assert!(!device.take_properties_changed());
    assert!(device.take_traces_changed());
    assert!(device.automation_trace_summary("s1").last_run_errored);
    assert_eq!(property(&device, "Count"), Some(integer(3)));
}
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
    assert!(delta.is_some());
    assert!(!device.take_properties_changed());
    assert!(device.take_traces_changed());
    assert!(device.automation_trace_summary("s1").last_run_errored);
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
    assert_eq!(changes.labels.get("e4"), Some(&None));
    let runs = device.run_automations_for(&mut changes, NOW);
    assert_eq!(fired(&runs), ["a1", "a2", "a3"]);
    assert_eq!(note(&device).as_deref(), Some("added Review"));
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
    device
        .move_blocks(&["e3".to_owned()], Some("list"), Some("e1"))
        .unwrap();
    let runs = device.run_triggered_automations(NOW);
    assert_eq!(fired(&runs), ["a2"]);
    assert_eq!(inside_ids(&device, "list"), ["e3", "e1", "e4"]);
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
    let mut history = yrs::UndoManager::new();
    history.expand_scope(&editor, &blocks);
    history.expand_scope(&editor, &order);
    history.expand_scope(&editor, &parents);
    history.expand_scope(&editor, &fields);
    history.expand_scope(&editor, &labels);
    (editor, history)
}
fn edited(editor: &Doc, edit: impl FnOnce()) -> Vec<u8> {
    let known = editor.transact().state_vector();
    edit();
    editor.transact().encode_state_as_update_v1(&known)
}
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
        remove_labels(&mut txn, &std::iter::once("e3").collect());
    });
    device.merge_local_update(&removal).unwrap();
    device.clear_recorded_updates();
    let runs = device.run_triggered_automations(NOW);
    assert_eq!(runs, [ran("a1", "Welcome", &["Note"])]);
    assert_eq!(note(&device).as_deref(), Some("removed Ship"));
    let written = device.take_recorded_update().unwrap();
    assert!(!adds_nothing(&written));

    twin.merge_trusted_update(&removal).unwrap();
    assert!(twin.run_triggered_automations(NOW).is_empty());
    assert_eq!(inside_ids(&twin, "list"), ["e1", "e2"]);
    let undo = edited(&editor, || {
        assert!(history.undo_blocking());
    });
    device.merge_local_update(&undo).unwrap();
    assert_eq!(inside_ids(&device, "list"), ["e1", "e2", "e3"]);
    let runs = device.run_triggered_automations(NOW);
    assert_eq!(runs, [ran("a1", "Welcome", &["Note"])]);
    assert_eq!(note(&device).as_deref(), Some("added Ship"));
}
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
#[test]
fn undoing_an_automations_write_fires_what_watches_it() {
    let mut device = checklist_device(&three_entries(), &[("a1", close_all())]);
    device
        .set_property("Done", &json!({ "type": "boolean", "value": true }))
        .unwrap();
    assert_eq!(device.run_triggered_automations(NOW).len(), 1);
    assert_eq!(field_of(&device, "e1", "checked"), Some(json!(true)));
    assert!(device.remove_automation("a1"));
    device.set_automation("a2", &progress()).unwrap();
    assert!(device.run_triggered_automations(NOW).is_empty());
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
        append_recurring_task: false,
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
        append_recurring_task: false,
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
        append_recurring_task: false,
    };
    assert_eq!(
        doc.write_automation_properties(&[clear], NOW + 5000)
            .unwrap(),
        vec![0]
    );
    assert!(doc.blocks_inside(LIST).unwrap().is_empty());
}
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
    assert_eq!(
        doc.get_properties().unwrap()["last_event"],
        json!(format!("comment:{ALICE}:Hello world & team"))
    );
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
    doc.set_block_fields(C1, &json!({ format!("react:🔥:{ALICE}"): true }))
        .unwrap();
    let mut changes = doc.take_local_changes();
    let _ = doc.run_automations_for(&mut changes, NOW + 500);
    assert_eq!(
        doc.get_properties().unwrap()["last_react"],
        json!(format!("reaction:🔥:{ALICE}"))
    );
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
        append_recurring_task: false,
    };
    assert!(
        doc.write_automation_properties(std::slice::from_ref(&append_reply), NOW)
            .is_err()
    );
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
        append_recurring_task: false,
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
        append_recurring_task: false,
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
        append_recurring_task: false,
    };
    assert!(
        doc.write_automation_properties(&[bad_write], NOW + 4000)
            .is_err()
    );
}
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
    doc.set_block_fields(OPT1, &json!({ format!("vote:{ALICE}"): true }))
        .unwrap();
    let mut changes = doc.take_local_changes();
    let _ = doc.run_automations_for(&mut changes, NOW + 100);
    assert_eq!(
        doc.get_properties().unwrap()["vote_in"],
        json!(format!("Pizza:{ALICE}:1"))
    );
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
        append_recurring_task: false,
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
    assert!(
        doc.write_automation_properties(&[close_write], NOW + 650)
            .unwrap()
            .is_empty()
    );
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
        append_recurring_task: false,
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
    let mut ext_props = BTreeMap::new();
    let mut ref_map = serde_json::Map::new();
    ref_map.insert(
        "launch".to_owned(),
        json!({ "type": "dict", "value": { "cutoff": "2026-12-12T12:00:00.000Z" } }),
    );
    ext_props.insert(REF_DOC.to_owned(), ref_map);
    let derived = doc.derive_triggers(&planrs_automation::TriggerDerivationContext {
        now_ms: NOW,
        document_id: Some(PAGE),
        writers: None,
        external_properties: Some(&ext_props),
    });
    assert_eq!(derived.triggers.len(), 1);
    assert_eq!(derived.triggers[0].trigger_kind, "poll.deadline");
    let expected_occ = derived.triggers[0].occurrence_key.clone().unwrap();
    let due_ms = derived.triggers[0].fire_at_ms.unwrap();

    let catalog = planrs_automation::plugins::PluginCatalog::default();
    let answers = PluginAnswers::default();
    let run = doc
        .run_trigger_automation_with(
            "deadline_auto",
            TriggerInvocation::BlockScheduled {
                owner_kind: planrs_automation::TriggerOwnerKind::Block,
                owner_id: POLL,
                trigger_kind: "poll.deadline",
                slot_key: "",
                expected_occurrence_key: Some(&expected_occ),
                writers: None,
                external_properties: Some(&ext_props),
            },
            Some(AUTHOR),
            due_ms + 5000,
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
        .run_trigger_automation_with(
            "deadline_auto",
            TriggerInvocation::BlockScheduled {
                owner_kind: planrs_automation::TriggerOwnerKind::Block,
                owner_id: POLL,
                trigger_kind: "poll.deadline",
                slot_key: "",
                expected_occurrence_key: Some("deadline:9999999999"),
                writers: None,
                external_properties: Some(&ext_props),
            },
            Some(AUTHOR),
            due_ms + 6000,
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
        .run_trigger_automation_with(
            "deadline_auto",
            TriggerInvocation::BlockScheduled {
                owner_kind: planrs_automation::TriggerOwnerKind::Block,
                owner_id: POLL,
                trigger_kind: "poll.deadline",
                slot_key: "",
                expected_occurrence_key: Some(&expected_occ),
                writers: None,
                external_properties: None,
            },
            Some(AUTHOR),
            due_ms + 7000,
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
    #[cfg(feature = "server")]
    {
        let mut replica_a = CrdtDocument::restore(&doc.encode_state(), &[]).unwrap();
        let mut replica_b = CrdtDocument::restore(&doc.encode_state(), &[]).unwrap();
        let _ = replica_a.take_page_blocks_changed();
        let _ = replica_b.take_page_blocks_changed();
        let sv_a = replica_a.state_vector();
        replica_a.remove_block(POLL).unwrap();
        let del_update = replica_a.encode_state_since(&sv_a);
        let _ = replica_b.take_page_blocks_changed();
        replica_b.apply_update(&del_update).unwrap();
        assert!(replica_b.take_page_blocks_changed());
    }
}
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
#[test]
fn recurring_task_completed_and_due_automations_end_to_end() {
    const PAGE: &str = "11111111-1111-4111-8111-111111111170";
    const RECURRING: &str = "22222222-2222-4222-8222-222222222270";
    const TASK: &str = "33333333-3333-4333-8333-333333333370";
    const COMP_1: &str = "44444444-4444-4444-8444-444444444471";
    const COMP_2: &str = "44444444-4444-4444-8444-444444444472";
    const ALICE: &str = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const BOB: &str = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const CREATED_MS: i64 = 1_797_321_600_000;
    const DUE_1_MS: i64 = CREATED_MS + 60 * 60 * 1000;

    let mut doc = CrdtDocument::new();
    doc.enable_update_recording();
    doc.declare_page(PAGE).unwrap();
    doc.set_page_id(PAGE);
    doc.set_document_writers(Some(vec![ALICE.to_owned(), BOB.to_owned()]));

    let list_log_id = doc
        .create_property(
            PAGE,
            "ListLog",
            &json!({ "type": "string", "value": "" }),
            1,
        )
        .unwrap();
    let task_log_id = doc
        .create_property(
            PAGE,
            "TaskLog",
            &json!({ "type": "string", "value": "" }),
            2,
        )
        .unwrap();
    let due_log_id = doc
        .create_property(PAGE, "DueLog", &json!({ "type": "string", "value": "" }), 3)
        .unwrap();

    doc.add_blocks(&[
        NewBlock {
            block: json!({
                "id": RECURRING,
                "type": "recurring",
                "recurring": { "title": "Cat Care" }
            }),
            parent: None,
            before: None,
            label: None,
        },
        NewBlock {
            block: json!({
                "id": TASK,
                "type": "recurring_task",
                "title": "Clean cat bowl",
                "schedule": { "every_minutes": 60 },
                "scheduleMode": "fixed",
                "rotationMode": "rotate",
                "poolMode": "include",
                "assignees": [],
                "rotateAfter": 1,
                "rotationSeed": 1,
                "createdAt": "2026-12-15T08:00:00.000Z"
            }),
            parent: Some(RECURRING.to_owned()),
            before: None,
            label: None,
        },
    ])
    .unwrap();

    let recurring_xml = format!(r#"<value doc="{PAGE}" block="{RECURRING}"/>"#);
    let task_xml = format!(r#"<value doc="{PAGE}" block="{TASK}"/>"#);
    let task_assignee_xml = format!(r#"<value doc="{PAGE}" block="{TASK}" field="assignee"/>"#);

    doc.set_automation(
        "list_completed",
        &json!({
            "name": "Log any task completion",
            "enabled": true,
            "rules": [{
                "on": format!(r#"<expression v="1">{recurring_xml}.task_completed</expression>"#),
                "then": [{
                    "kind": "set",
                    "target": { "value": { "doc": PAGE, "property": list_log_id } },
                    "value": r#"<expression v="1">trigger.task_title + "|" + trigger.completed_by + "|" + trigger.was_assigned_to + "|" + trigger.assignee + "|" + to_string(trigger.count)</expression>"#
                }]
            }]
        }),
    )
    .unwrap();
    doc.set_automation(
        "single_completed",
        &json!({
            "name": "Watch bowl task",
            "enabled": true,
            "rules": [{
                "on": format!(r#"<expression v="1">{task_xml}.task_completed</expression>"#),
                "then": [{
                    "kind": "set",
                    "target": { "value": { "doc": PAGE, "property": task_log_id } },
                    "value": format!(r#"<expression v="1">trigger.completed_by + "-&gt;" + {task_assignee_xml}</expression>"#)
                }]
            }]
        }),
    )
    .unwrap();
    doc.set_automation(
        "task_due_auto",
        &json!({
            "name": "Remind on due",
            "enabled": true,
            "rules": [{
                "on": format!(r#"<expression v="1">{recurring_xml}.task_due</expression>"#),
                "then": [{
                    "kind": "set",
                    "target": { "value": { "doc": PAGE, "property": due_log_id } },
                    "value": r#"<expression v="1">trigger.task_title + "|" + trigger.assignee + "|" + trigger.status</expression>"#
                }]
            }]
        }),
    )
    .unwrap();

    let derived_rec = doc.derive_triggers(&planrs_automation::TriggerDerivationContext {
        now_ms: CREATED_MS,
        document_id: Some(PAGE),
        writers: Some(&[ALICE.to_owned(), BOB.to_owned()]),
        external_properties: None,
    });
    assert_eq!(derived_rec.triggers.len(), 1);
    assert_eq!(derived_rec.triggers[0].owner.id, TASK);
    assert_eq!(derived_rec.triggers[0].fire_at_ms, Some(DUE_1_MS));
    let due_1_occ = derived_rec.triggers[0].occurrence_key.clone().unwrap();

    let catalog = planrs_automation::plugins::PluginCatalog::default();
    let answers = PluginAnswers::new();
    let due_run = doc
        .run_trigger_automation_with(
            "task_due_auto",
            TriggerInvocation::BlockScheduled {
                owner_kind: planrs_automation::TriggerOwnerKind::Block,
                owner_id: TASK,
                trigger_kind: "recurring.task_due",
                slot_key: "",
                expected_occurrence_key: Some(&due_1_occ),
                writers: Some(&[ALICE.to_owned(), BOB.to_owned()]),
                external_properties: None,
            },
            Some(ALICE),
            DUE_1_MS,
            planrs_automation::Answers {
                catalog: &catalog,
                answers: &answers,
            },
        )
        .unwrap();
    assert!(
        matches!(due_run.result, AutomationResult::Rules { .. }),
        "{due_run:?}"
    );
    assert_eq!(
        doc.get_properties().unwrap()["DueLog"]["value"],
        json!(format!("Clean cat bowl|{ALICE}|due"))
    );

    let _ = doc.take_local_changes();
    doc.add_blocks(&[NewBlock {
        block: json!({
            "id": COMP_1,
            "type": "recurring_completion",
            "count": 1,
            "completedBy": BOB,
            "completedAt": "2026-12-15T09:05:00.000Z",
            "scheduledFor": "2026-12-15T09:00:00.000Z"
        }),
        parent: Some(TASK.to_owned()),
        before: None,
        label: None,
    }])
    .unwrap();
    let mut changes = doc.take_local_changes();
    let runs = doc.run_automations_for(&mut changes, DUE_1_MS + 300_000);
    assert_eq!(
        runs.len(),
        2,
        "expected both completed automations: {runs:?}"
    );
    assert_eq!(
        doc.get_properties().unwrap()["ListLog"]["value"],
        json!(format!("Clean cat bowl|{BOB}|{ALICE}|{ALICE}|1"))
    );
    assert_eq!(
        doc.get_properties().unwrap()["TaskLog"]["value"],
        json!(format!("{BOB}->{ALICE}"))
    );

    let stale_due = doc
        .run_trigger_automation_with(
            "task_due_auto",
            TriggerInvocation::BlockScheduled {
                owner_kind: planrs_automation::TriggerOwnerKind::Block,
                owner_id: TASK,
                trigger_kind: "recurring.task_due",
                slot_key: "",
                expected_occurrence_key: Some(&due_1_occ),
                writers: Some(&[ALICE.to_owned(), BOB.to_owned()]),
                external_properties: None,
            },
            Some(ALICE),
            DUE_1_MS + 300_000,
            planrs_automation::Answers {
                catalog: &catalog,
                answers: &answers,
            },
        )
        .unwrap();
    assert!(matches!(stale_due.result, AutomationResult::Skipped { .. }));

    let _ = doc.take_local_changes();
    doc.add_blocks(&[NewBlock {
        block: json!({
            "id": COMP_2,
            "type": "recurring_completion",
            "count": 2,
            "completedBy": ALICE,
            "completedAt": "2026-12-15T10:05:00.000Z",
            "scheduledFor": "2026-12-15T10:00:00.000Z"
        }),
        parent: Some(TASK.to_owned()),
        before: None,
        label: None,
    }])
    .unwrap();
    let mut changes2 = doc.take_local_changes();
    let runs2 = doc.run_automations_for(&mut changes2, DUE_1_MS + 3_900_000);
    assert_eq!(runs2.len(), 2);
    assert_eq!(
        doc.get_properties().unwrap()["ListLog"]["value"],
        json!(format!("Clean cat bowl|{ALICE}|{ALICE}|{BOB}|2"))
    );

    let _ = doc.take_local_changes();
    doc.remove_block_trees(&[COMP_2.to_owned()]).unwrap();
    let mut undo_changes = doc.take_local_changes();
    let undo_runs = doc.run_automations_for(&mut undo_changes, DUE_1_MS + 3_960_000);
    assert!(
        undo_runs.is_empty(),
        "undoing completion must not fire task_completed: {undo_runs:?}"
    );
}
#[test]
fn recurring_task_history_append_and_edit_end_to_end() {
    const PAGE: &str = "11111111-1111-4111-8111-111111111111";
    const RECURRING: &str = "22222222-2222-4222-8222-222222222222";
    const TASK: &str = "33333333-3333-4333-8333-333333333333";
    const COMP_1: &str = "44444444-4444-4444-8444-444444444444";
    const ALICE: &str = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const BOB: &str = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const CAROL: &str = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const NOW_MS: i64 = 1_797_325_500_000;

    let mut doc = CrdtDocument::new();
    doc.enable_update_recording();
    doc.declare_page(PAGE).unwrap();
    doc.set_page_id(PAGE);
    doc.set_document_writers(Some(vec![
        ALICE.to_owned(),
        BOB.to_owned(),
        CAROL.to_owned(),
    ]));
    let trigger_prop_id = doc
        .create_property(
            PAGE,
            "Trigger",
            &json!({ "type": "string", "value": "idle" }),
            1,
        )
        .unwrap();
    let history_summary_id = doc
        .create_property(
            PAGE,
            "HistorySummary",
            &json!({ "type": "string", "value": "" }),
            2,
        )
        .unwrap();

    doc.add_blocks(&[NewBlock {
        block: json!({
            "id": RECURRING,
            "type": "recurring",
            "recurring": { "title": "Cat Care" }
        }),
        parent: None,
        before: None,
        label: None,
    }])
    .unwrap();
    doc.add_blocks(&[NewBlock {
        block: json!({
            "id": TASK,
            "type": "recurring_task",
            "title": "Clean cat bowl",
            "schedule": { "every_minutes": 60 },
            "scheduleMode": "fixed",
            "rotationMode": "rotate",
            "poolMode": "include",
            "assignees": [ALICE, BOB],
            "rotateAfter": 1,
            "rotationSeed": 1,
            "createdAt": "2026-12-15T08:00:00.000Z"
        }),
        parent: Some(RECURRING.to_owned()),
        before: None,
        label: None,
    }])
    .unwrap();
    doc.add_blocks(&[NewBlock {
        block: json!({
            "id": COMP_1,
            "type": "recurring_completion",
            "count": 1,
            "completedBy": ALICE,
            "completedAt": "2026-12-15T09:05:00.000Z",
            "scheduledFor": "2026-12-15T09:00:00.000Z"
        }),
        parent: Some(TASK.to_owned()),
        before: None,
        label: None,
    }])
    .unwrap();

    let trigger_xml = format!(r#"<value doc="{PAGE}" property="{trigger_prop_id}"/>"#);
    let history_xml = format!(r#"<value doc="{PAGE}" block="{TASK}" field="history"/>"#);
    doc.set_automation(
        "manage_tasks",
        &json!({
            "name": "Read history, add and edit recurring tasks",
            "enabled": true,
            "rules": [{
                "on": format!(r#"<expression v="1">{trigger_xml}.changed</expression>"#),
                "then": [
                    {
                        "kind": "set",
                        "target": { "value": { "doc": PAGE, "property": history_summary_id } },
                        "value": format!(r#"<expression v="1">to_string(len({history_xml})) + "|" + {history_xml}[0]["completed_by"] + "|" + to_string({history_xml}[0]["count"])</expression>"#)
                    },
                    {
                        "kind": "append",
                        "target": { "value": { "doc": PAGE, "block": RECURRING } },
                        "value": format!(r#"<expression v="1">#{{ title: "Trim claws", schedule: #{{ every_minutes: 10080 }}, schedule_mode: "after_completion", assignees: [<user id="{ALICE}"/>, <user id="{CAROL}"/>], rotate_after: 2 }}</expression>"#)
                    },
                    {
                        "kind": "set",
                        "target": { "value": { "doc": PAGE, "block": TASK, "field": "title" } },
                        "value": r#"<expression v="1">"Wash cat bowl"</expression>"#
                    },
                    {
                        "kind": "set",
                        "target": { "value": { "doc": PAGE, "block": TASK, "field": "schedule" } },
                        "value": r#"<expression v="1">"0 8 * * 1,4"</expression>"#
                    },
                    {
                        "kind": "append",
                        "target": { "value": { "doc": PAGE, "block": TASK, "field": "assignees" } },
                        "value": format!(r#"<expression v="1"><user id="{CAROL}"/></expression>"#)
                    },
                    {
                        "kind": "set",
                        "target": { "value": { "doc": PAGE, "block": TASK, "field": "rotate_after" } },
                        "value": r#"<expression v="1">2</expression>"#
                    }
                ]
            }]
        }),
    )
    .unwrap();

    let _ = doc.take_local_changes();
    doc.set_property_value(
        &trigger_prop_id,
        &json!({ "type": "string", "value": "go" }),
    )
    .unwrap();
    let mut changes = doc.take_local_changes();
    let runs = doc.run_automations_for(&mut changes, NOW_MS);
    assert_eq!(runs.len(), 1, "{runs:?}");
    assert!(
        matches!(runs[0].result, AutomationResult::Rules { .. }),
        "{runs:?}"
    );
    assert_eq!(
        doc.get_properties().unwrap()["HistorySummary"]["value"],
        json!(format!("1|{ALICE}|1"))
    );

    let tasks = doc.blocks_inside(RECURRING).unwrap();
    assert_eq!(tasks.len(), 2, "{tasks:?}");
    let edited = tasks.iter().find(|b| b["id"] == json!(TASK)).unwrap();
    assert_eq!(edited["title"], json!("Wash cat bowl"));
    assert_eq!(
        edited["schedule"],
        json!({ "cron": "0 8 * * 1,4", "time_zone": "UTC" })
    );
    assert_eq!(edited["assignees"], json!([ALICE, BOB, CAROL]));
    assert_eq!(edited["rotateAfter"], json!(2));

    let added = tasks.iter().find(|b| b["id"] != json!(TASK)).unwrap();
    assert_eq!(added["type"], json!("recurring_task"));
    assert_eq!(added["title"], json!("Trim claws"));
    assert_eq!(added["schedule"], json!({ "every_minutes": 10_080 }));
    assert_eq!(added["scheduleMode"], json!("after_completion"));
    assert_eq!(added["rotationMode"], json!("rotate"));
    assert_eq!(added["poolMode"], json!("include"));
    assert_eq!(added["assignees"], json!([ALICE, CAROL]));
    assert_eq!(added["rotateAfter"], json!(2));
}

#[test]
fn string_template_users_resolve_to_mentions_in_rich_targets_and_usernames_in_plain_targets() {
    const PAGE: &str = "11111111-1111-4111-8111-111111111111";
    const RECURRING: &str = "22222222-2222-4222-8222-222222222222";
    const TASK: &str = "33333333-3333-4333-8333-333333333333";
    const COMP1: &str = "44444444-4444-4444-8444-444444444444";
    const COMMENTS: &str = "55555555-5555-4555-8555-555555555555";
    const CHECKLIST: &str = "66666666-6666-4666-8666-666666666666";
    const ENTRY: &str = "77777777-7777-4777-8777-777777777777";
    const ALICE: &str = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const BOB: &str = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const NOW_MS: i64 = 1_797_325_500_000;

    let mut doc = CrdtDocument::new();
    doc.enable_update_recording();
    doc.declare_page(PAGE).unwrap();
    doc.set_page_id(PAGE);
    doc.set_actor_id(Some(ALICE));
    doc.set_automation_users(BTreeMap::from([
        (ALICE.to_owned(), "alice".to_owned()),
        (BOB.to_owned(), "bob".to_owned()),
    ]));
    let log_prop_id = doc
        .create_property(
            PAGE,
            "LastLog",
            &json!({ "type": "string", "value": "" }),
            1,
        )
        .unwrap();

    doc.add_block(
        &json!({ "id": RECURRING, "type": "recurring", "recurring": { "title": "Chores" } }),
        None,
        None,
    )
    .unwrap();
    doc.add_block(
        &json!({
            "id": TASK,
            "type": "recurring_task",
            "title": "Clean cat bowl",
            "schedule": { "cron": "0 9 * * 1,4", "time_zone": "UTC" },
            "scheduleMode": "fixed",
            "rotationMode": "rotate",
            "poolMode": "include",
            "assignees": [ALICE, BOB],
            "rotateAfter": 1,
            "rotationSeed": 1,
            "createdAt": "2026-12-01T00:00:00.000Z"
        }),
        None,
        Some(RECURRING),
    )
    .unwrap();
    doc.add_block(
        &json!({ "id": COMMENTS, "type": "comments", "comments": { "title": "Discussion" } }),
        None,
        None,
    )
    .unwrap();
    doc.add_block(&json!({ "id": CHECKLIST, "type": "checklist" }), None, None)
        .unwrap();
    doc.add_block(
        &json!({ "id": ENTRY, "type": "entry", "checked": false, "label": "Pending", "indent": 0 }),
        None,
        Some(CHECKLIST),
    )
    .unwrap();

    doc.set_automation(
        "template_users",
        &json!({
            "name": "Template users",
            "rules": [{
                "on": format!(r#"<expression v="1"><value doc="{PAGE}" block="{RECURRING}"/>.task_completed</expression>"#),
                "then": [
                    {
                        "kind": "let",
                        "as": "_msg",
                        "value": r#"<expression v="1"><template>Completed by <code>trigger.completed_by</code></template></expression>"#
                    },
                    {
                        "kind": "set",
                        "target": { "value": { "doc": PAGE, "property": log_prop_id } },
                        "value": r#"<expression v="1">_msg</expression>"#
                    },
                    {
                        "kind": "append",
                        "target": { "value": { "doc": PAGE, "block": COMMENTS } },
                        "value": r#"<expression v="1">_msg</expression>"#
                    },
                    {
                        "kind": "append",
                        "target": { "value": { "doc": PAGE, "block": CHECKLIST } },
                        "value": r#"<expression v="1">#{ label: _msg, checked: false }</expression>"#
                    },
                    {
                        "kind": "set",
                        "target": { "value": { "doc": PAGE, "block": ENTRY, "field": "label" } },
                        "value": r#"<expression v="1">_msg</expression>"#
                    }
                ]
            }]
        }),
    )
    .unwrap();

    let _ = doc.take_local_changes();
    doc.add_block(
        &json!({
            "id": COMP1,
            "type": "recurring_completion",
            "count": 1,
            "completedBy": ALICE,
            "completedAt": "2026-12-15T09:05:00.000Z"
        }),
        None,
        Some(TASK),
    )
    .unwrap();
    let mut changes = doc.take_local_changes();
    let runs = doc.run_automations_for(&mut changes, NOW_MS);
    assert_eq!(runs.len(), 1, "{runs:?}");
    assert!(
        matches!(runs[0].result, AutomationResult::Rules { .. }),
        "{runs:?}"
    );

    assert_eq!(
        doc.get_properties().unwrap()["LastLog"]["value"],
        json!("Completed by alice")
    );

    let comments = doc.blocks_inside(COMMENTS).unwrap();
    assert_eq!(comments.len(), 1, "{comments:?}");
    assert_eq!(
        comments[0]["body"],
        json!(format!(
            r#"<p>Completed by <span class="user-mention" data-user-id="{ALICE}">@alice</span></p>"#
        ))
    );

    let entries = doc.blocks_inside(CHECKLIST).unwrap();
    assert_eq!(entries.len(), 2, "{entries:?}");
    let txn = doc.doc.transact();
    for entry in &entries {
        let entry_id = entry["id"].as_str().unwrap();
        let xml = crate::labels::label_xml(&txn, entry_id).unwrap();
        assert!(
            xml.contains(&format!(r#"<mention label="alice" user="{ALICE}"/>"#)),
            "expected mention XML in checklist entry {entry_id}: {xml}"
        );
    }
    drop(txn);

    assert!(doc.mentions().contains(&ALICE.to_owned()));
    assert!(doc.mentioned_members().contains(ALICE));
    doc.reconcile_mentions();
    assert!(doc.mentions().contains(&ALICE.to_owned()));
}

#[test]
fn triggers_dirty_tracks_only_trigger_relevant_changes_and_lists_capable_blocks() {
    const PAGE: &str = "11111111-1111-4111-8111-111111111191";
    const POLL: &str = "22222222-2222-4222-8222-222222222291";
    const CHECKLIST: &str = "33333333-3333-4333-8333-333333333391";
    const RECURRING: &str = "44444444-4444-4444-8444-444444444491";
    const TASK: &str = "55555555-5555-4555-8555-555555555591";
    const COMMENTS: &str = "66666666-6666-4666-8666-666666666691";

    let mut doc = CrdtDocument::new();
    doc.declare_page(PAGE).unwrap();
    doc.set_page_id(PAGE);
    let _ = doc.take_triggers_dirty();

    doc.add_block(&json!({ "id": CHECKLIST, "type": "checklist" }), None, None)
        .unwrap();
    assert!(!doc.take_triggers_dirty());
    assert!(doc.trigger_capable_blocks().is_empty());

    doc.add_block(
        &json!({
            "id": POLL,
            "type": "poll",
            "poll": { "question": "Lunch?", "deadline": "2026-12-20T12:00:00Z" }
        }),
        None,
        None,
    )
    .unwrap();
    assert!(doc.take_triggers_dirty());
    assert!(!doc.take_triggers_dirty());

    doc.add_block(
        &json!({ "id": RECURRING, "type": "recurring", "recurring": { "title": "Chores" } }),
        None,
        None,
    )
    .unwrap();
    doc.add_block(
        &json!({
            "id": TASK,
            "type": "recurring_task",
            "title": "Water plants",
            "schedule": { "every_minutes": 1440 },
            "createdAt": "2026-12-15T08:00:00.000Z"
        }),
        None,
        Some(RECURRING),
    )
    .unwrap();
    assert!(doc.take_triggers_dirty());

    doc.add_block(
        &json!({ "id": COMMENTS, "type": "comments", "comments": { "title": "Notes" } }),
        None,
        None,
    )
    .unwrap();
    let _ = doc.take_triggers_dirty();

    let capable = doc.trigger_capable_blocks();
    let ids: Vec<&str> = capable.iter().map(|b| b.id.as_str()).collect();
    assert!(ids.contains(&POLL));
    assert!(ids.contains(&RECURRING));
    assert!(ids.contains(&TASK));
    assert!(ids.contains(&COMMENTS));
    assert!(!ids.contains(&CHECKLIST));

    doc.remove_block(POLL).unwrap();
    assert!(doc.take_triggers_dirty());
}
#[test]
fn crdt_enforces_automation_and_trace_entry_size_bounds_and_rolls_back() {
    const FLOW_PAGE: &str = "11111111-1111-4111-8111-111111111199";
    let mut doc = CrdtDocument::with_client_id(1);
    doc.set_property("X", &json!({ "type": "integer", "value": 1 }))
        .unwrap();
    doc.set_property("Y", &json!({ "type": "integer", "value": 0 }))
        .unwrap();
    let valid_auto = json!({
        "name": "Copy X",
        "context": {
            "x": { "kind": "property", "name": "X", "type": "integer" },
            "y": { "kind": "property", "name": "Y", "type": "integer" }
        },
        "when": [{ "kind": "changed", "handle": "x" }],
        "then": [{ "kind": "set", "handle": "y", "value": "x" }]
    });
    doc.set_automation("a1", &valid_auto).unwrap();
    #[cfg(feature = "server")]
    let baseline = doc.encode_state();
    let baseline_sv = doc.state_vector();
    let assert_unchanged = |d: &CrdtDocument| {
        assert_eq!(d.state_vector(), baseline_sv);
        assert_eq!(d.automations(), vec![("a1".to_owned(), valid_auto.clone())]);
        assert_eq!(d.automation_traces.len(&d.doc.transact()), 0);
    };

    let spam_auto = peer_writes(
        &doc,
        AUTOMATIONS_ROOT,
        &[(
            "spam",
            Any::String("x".repeat(MAX_AUTOMATION_ENTRY_BYTES + 1).into()),
        )],
    );
    assert!(doc.apply_update(&spam_auto).is_err());
    assert_unchanged(&doc);

    let spam_1mb = peer_writes(
        &doc,
        AUTOMATIONS_ROOT,
        &[("spam_1mb", Any::String("x".repeat(1024 * 1024).into()))],
    );
    assert!(doc.apply_update(&spam_1mb).is_err());
    assert_unchanged(&doc);

    let spam_trace = peer_writes(
        &doc,
        AUTOMATION_TRACES_ROOT,
        &[(
            "a1|spam",
            Any::String("t".repeat(MAX_AUTOMATION_TRACE_ENTRY_BYTES + 1).into()),
        )],
    );
    assert!(doc.apply_update(&spam_trace).is_err());
    assert_unchanged(&doc);

    let spam_trace_1mb = peer_writes(
        &doc,
        AUTOMATION_TRACES_ROOT,
        &[("a1|1mb", Any::String("t".repeat(1024 * 1024).into()))],
    );
    assert!(doc.apply_update(&spam_trace_1mb).is_err());
    assert_unchanged(&doc);

    let long_key = "k".repeat(MAX_AUTOMATION_KEY_BYTES + 1);
    let bad_auto_key = peer_writes(
        &doc,
        AUTOMATIONS_ROOT,
        &[(long_key.as_str(), Any::String("ok".into()))],
    );
    assert!(doc.apply_update(&bad_auto_key).is_err());
    assert_unchanged(&doc);

    let bad_trace_key = peer_writes(
        &doc,
        AUTOMATION_TRACES_ROOT,
        &[(long_key.as_str(), Any::String("ok".into()))],
    );
    assert!(doc.apply_update(&bad_trace_key).is_err());
    assert_unchanged(&doc);

    let bigint_auto = peer_writes(
        &doc,
        AUTOMATIONS_ROOT,
        &[("big", Any::Number(Number::Int(9_007_199_254_740_993)))],
    );
    assert!(doc.apply_update(&bigint_auto).is_err());
    assert_unchanged(&doc);

    let bigint_trace = peer_writes(
        &doc,
        AUTOMATION_TRACES_ROOT,
        &[("a1|big", Any::Number(Number::Int(9_007_199_254_740_993)))],
    );
    assert!(doc.apply_update(&bigint_trace).is_err());
    assert_unchanged(&doc);

    let rogue_snapshot = CrdtDocument::with_client_id(9);
    rogue_snapshot.automations.insert(
        &mut rogue_snapshot.doc.transact_mut(),
        "spam",
        Any::String("x".repeat(MAX_AUTOMATION_ENTRY_BYTES + 1).into()),
    );
    assert!(CrdtDocument::restore(&rogue_snapshot.encode_state(), &[]).is_err());

    let rogue_trace_snapshot = CrdtDocument::with_client_id(10);
    rogue_trace_snapshot.automation_traces.insert(
        &mut rogue_trace_snapshot.doc.transact_mut(),
        "a1|spam",
        Any::String("t".repeat(MAX_AUTOMATION_TRACE_ENTRY_BYTES + 1).into()),
    );
    assert!(CrdtDocument::restore(&rogue_trace_snapshot.encode_state(), &[]).is_err());

    let mut deep_any = Any::Number(Number::Int(1));
    for _ in 0..=update_skim::MAX_VALUE_DEPTH {
        deep_any = Any::Array(vec![deep_any].into());
    }
    let deep_auto_update = peer_writes(&doc, AUTOMATIONS_ROOT, &[("deep", deep_any.clone())]);
    assert!(doc.apply_update(&deep_auto_update).is_err());
    assert_unchanged(&doc);

    let deep_trace_update = peer_writes(
        &doc,
        AUTOMATION_TRACES_ROOT,
        &[("a1|deep", deep_any.clone())],
    );
    assert!(doc.apply_update(&deep_trace_update).is_err());
    assert_unchanged(&doc);

    let deep_auto_snapshot = CrdtDocument::with_client_id(14);
    deep_auto_snapshot.automations.insert(
        &mut deep_auto_snapshot.doc.transact_mut(),
        "deep",
        deep_any.clone(),
    );
    assert!(CrdtDocument::restore(&deep_auto_snapshot.encode_state(), &[]).is_err());

    let deep_trace_snapshot = CrdtDocument::with_client_id(15);
    deep_trace_snapshot.automation_traces.insert(
        &mut deep_trace_snapshot.doc.transact_mut(),
        "a1|deep",
        deep_any,
    );
    assert!(CrdtDocument::restore(&deep_trace_snapshot.encode_state(), &[]).is_err());

    let mut deep_json = json!(1);
    for _ in 0..=update_skim::MAX_VALUE_DEPTH {
        deep_json = json!([deep_json]);
    }
    let deep_local_auto = json!({
        "name": "Deep local",
        "context": {
            "x": { "kind": "property", "name": "X", "type": "integer", "source": { "nest": deep_json } },
            "y": { "kind": "property", "name": "Y", "type": "integer" }
        },
        "when": [{ "kind": "changed", "handle": "x" }],
        "then": [{ "kind": "set", "handle": "y", "value": "x" }]
    });
    assert!(doc.set_automation("deep_local", &deep_local_auto).is_err());

    assert!(doc.set_automation(&long_key, &valid_auto).is_err());

    #[cfg(feature = "server")]
    {
        let mut server = CrdtDocument::restore(&baseline, &[]).unwrap();
        let bad_auto_cu = decode_update(&spam_1mb).unwrap();
        assert!(server.apply_update_and_encode_delta(bad_auto_cu).is_err());

        let mut server2 = CrdtDocument::restore(&baseline, &[]).unwrap();
        let bad_trace_cu = decode_update(&spam_trace_1mb).unwrap();
        assert!(server2.apply_update_and_encode_delta(bad_trace_cu).is_err());
    }

    let mut flow_doc = CrdtDocument::with_client_id(11);
    flow_doc.declare_page(FLOW_PAGE).unwrap();
    flow_doc.set_page_id(FLOW_PAGE);
    let x_id = flow_doc
        .create_property(
            FLOW_PAGE,
            "X",
            &json!({ "type": "integer", "value": 1 }),
            NOW,
        )
        .unwrap();
    let y_id = flow_doc
        .create_property(
            FLOW_PAGE,
            "Y",
            &json!({ "type": "integer", "value": 0 }),
            NOW,
        )
        .unwrap();
    let pad = "p".repeat(600);
    let flow_nodes: Vec<Value> = (0..planrs_automation::MAX_FLOW_NODES)
        .map(|i| {
            json!({
                "id": format!("n{i}"),
                "kind": if i == 0 { "trigger" } else { "value_source" },
                "pos": { "x": f64::from(u32::try_from(i).unwrap()) * 10.0, "y": 0.0 },
                "data": { "pad": pad }
            })
        })
        .collect();
    let flow_edges: Vec<Value> = (0..planrs_automation::MAX_FLOW_EDGES)
        .map(|i| {
            let from = i % (planrs_automation::MAX_FLOW_NODES - 1);
            let to = (from + 1 + (i / (planrs_automation::MAX_FLOW_NODES - 1)))
                .min(planrs_automation::MAX_FLOW_NODES - 1);
            json!({
                "id": format!("e{i}"),
                "kind": "data",
                "fromNodeId": format!("n{from}"),
                "fromPortId": "out",
                "toNodeId": format!("n{to}"),
                "toPortId": "in"
            })
        })
        .collect();
    let large_flow = json!({
        "name": "Large legitimate flow",
        "rules": [{
            "on": format!("<expression v=\"1\"><value doc=\"{FLOW_PAGE}\" property=\"{x_id}\"/>.changed</expression>"),
            "if": [],
            "then": [{
                "kind": "set",
                "target": { "value": { "doc": FLOW_PAGE, "property": y_id } },
                "value": format!("<expression v=\"1\"><value doc=\"{FLOW_PAGE}\" property=\"{x_id}\"/> + 1</expression>")
            }]
        }],
        "flow": {
            "v": 1,
            "mode": "rules",
            "nodes": flow_nodes,
            "edges": flow_edges
        }
    });
    assert!(serde_json::to_vec(&large_flow).unwrap().len() > 200 * 1024);
    flow_doc.set_automation("big_valid", &large_flow).unwrap();
    let large_state = flow_doc.encode_state();
    let mut peer = CrdtDocument::with_client_id(12);
    peer.apply_update(&large_state).unwrap();
    assert_eq!(peer.automations().len(), 1);
    assert!(CrdtDocument::restore(&large_state, &[]).is_ok());

    let auto_only_update = peer_writes(&doc, AUTOMATIONS_ROOT, &[("a2", any(&valid_auto))]);
    let mut trusted = CrdtDocument::with_client_id(13);
    assert!(
        !trusted.merge_trusted_update(&auto_only_update).unwrap(),
        "automation-only update must not set structure_changed"
    );

    let mut left = CrdtDocument::with_client_id(21);
    let mut right = CrdtDocument::with_client_id(22);
    for i in 0..40 {
        left.set_automation(&format!("left-{i}"), &valid_auto)
            .unwrap();
        right
            .set_automation(&format!("right-{i}"), &valid_auto)
            .unwrap();
    }
    let left_state = left.encode_state();
    let right_state = right.encode_state();
    left.apply_update(&right_state).unwrap();
    right.apply_update(&left_state).unwrap();
    assert_eq!(left.automations().len(), 80);
    assert_eq!(left.automations(), right.automations());
}
#[test]
fn prepare_for_clone_rewrites_self_references_clears_traces_and_runs_cloned_automations() {
    const SRC_PAGE: &str = "0190a000-0000-7000-8000-00000000aa01";
    const CLONE_PAGE: &str = "0190a000-0000-7000-8000-00000000bb02";
    const OTHER_PAGE: &str = "0190a000-0000-7000-8000-00000000cc03";

    let mut src = CrdtDocument::with_client_id(1);
    src.declare_page(SRC_PAGE).unwrap();
    src.set_page_id(SRC_PAGE);
    src.enable_update_recording();
    let score_id = src
        .create_property(
            SRC_PAGE,
            "Score",
            &json!({ "type": "integer", "value": 10 }),
            NOW,
        )
        .unwrap();
    let summary_id = src
        .create_property(
            SRC_PAGE,
            "Summary",
            &json!({ "type": "string", "value": "" }),
            NOW,
        )
        .unwrap();
    let status_id = src
        .create_property(
            SRC_PAGE,
            "Status",
            &json!({ "type": "string", "value": "Open" }),
            NOW,
        )
        .unwrap();
    let prop_xml = |doc: &str, id: &str| format!("<value doc=\"{doc}\" property=\"{id}\"/>");
    let auto_trigger = json!({
        "name": "All features · Score Summary",
        "rules": [{
            "on": format!("<expression v=\"1\">{}.changed</expression>", prop_xml(SRC_PAGE, &score_id)),
            "if": [{
                "op": "leaf",
                "node_id": "c1",
                "expr": format!("<expression v=\"1\">{} &gt;= 80</expression>", prop_xml(SRC_PAGE, &score_id))
            }],
            "then": [
                {
                    "kind": "set",
                    "target": { "value": { "doc": SRC_PAGE, "property": summary_id } },
                    "value": format!("<expression v=\"1\">`Score ${{{}}}`</expression>", prop_xml(SRC_PAGE, &score_id))
                },
                {
                    "kind": "notify",
                    "title": "<expression v=\"1\">&quot;High score&quot;</expression>",
                    "link": { "$ref": SRC_PAGE, "property": summary_id }
                }
            ]
        }],
        "flow": {
            "v": 1,
            "mode": "rules",
            "nodes": [
                {
                    "id": "n1",
                    "kind": "trigger",
                    "pos": { "x": 0.0, "y": 0.0 },
                    "data": {
                        "events": [{
                            "kind": "value_change",
                            "attrs": { "doc": SRC_PAGE, "property": score_id },
                            "event": "changed"
                        }]
                    }
                },
                {
                    "id": "n2",
                    "kind": "value_source",
                    "pos": { "x": 160.0, "y": 0.0 },
                    "data": {
                        "ref": { "kind": "page_value", "attrs": { "doc": SRC_PAGE, "property": summary_id } }
                    }
                }
            ],
            "edges": [{
                "id": "e1",
                "kind": "exec",
                "fromNodeId": "n1",
                "fromPortId": "out",
                "toNodeId": "n2",
                "toPortId": "in"
            }]
        }
    });
    let auto_cross = json!({
        "name": "All features · Cross Link",
        "rules": [{
            "on": format!("<expression v=\"1\">{}.changed</expression>", prop_xml(SRC_PAGE, &status_id)),
            "if": [],
            "then": [{
                "kind": "notify",
                "title": "<expression v=\"1\">&quot;Ping&quot;</expression>",
                "link": { "$ref": OTHER_PAGE, "property": status_id }
            }]
        }]
    });
    src.set_automation("a1", &auto_trigger).unwrap();
    src.set_automation("a2", &auto_cross).unwrap();
    let _ = src.take_local_changes();
    src.set_property_value(&score_id, &json!({ "type": "integer", "value": 90 }))
        .unwrap();
    let src_runs = src.run_triggered_automations(NOW);
    assert_eq!(src_runs.len(), 1);
    assert_eq!(src.automation_trace_summary("a1").traces.len(), 1);

    let cloned_state = src.encode_state();

    let mut unrewritten = CrdtDocument::restore(&cloned_state, &[]).unwrap();
    unrewritten.declare_page(CLONE_PAGE).unwrap();
    unrewritten.set_page_id(CLONE_PAGE);
    let (_, raw_auto) = &unrewritten.automations()[0];
    let parsed_bad = unrewritten.parse_automation(raw_auto).unwrap();
    let bad_problems = planrs_automation::analyze(&parsed_bad).unwrap_err();
    assert!(
        bad_problems
            .iter()
            .any(|p| p.message.contains("another page's")),
        "{bad_problems:?}"
    );

    let mut cloned = CrdtDocument::restore(&cloned_state, &[]).unwrap();
    assert!(cloned.prepare_for_clone(SRC_PAGE, CLONE_PAGE).unwrap());
    assert!(!cloned.prepare_for_clone(SRC_PAGE, CLONE_PAGE).unwrap());
    cloned.declare_page(CLONE_PAGE).unwrap();
    cloned.set_page_id(CLONE_PAGE);
    assert!(cloned.automation_traces().is_empty());

    let cloned_autos = cloned.automations();
    assert_eq!(cloned_autos.len(), 2);
    for (_, val) in &cloned_autos {
        let serialized = val.to_string();
        assert!(
            !serialized.contains(SRC_PAGE),
            "source page id leaked into cloned automation: {serialized}"
        );
        assert!(serialized.contains(CLONE_PAGE));
        let parsed = cloned.parse_automation(val).unwrap();
        assert!(
            planrs_automation::analyze(&parsed).is_ok(),
            "cloned automation failed analysis: {:?}",
            planrs_automation::analyze(&parsed)
        );
    }
    assert!(
        cloned_autos[1].1.to_string().contains(OTHER_PAGE),
        "cross-page reference must be preserved on clone"
    );

    cloned.enable_update_recording();
    let _ = cloned.take_local_changes();
    cloned
        .set_property_value(&score_id, &json!({ "type": "integer", "value": 95 }))
        .unwrap();
    let cloned_runs = cloned.run_triggered_automations(NOW + 1_000);
    assert_eq!(cloned_runs.len(), 1);
    assert!(matches!(
        cloned_runs[0].result,
        AutomationResult::Rules { .. }
    ));
    assert_eq!(
        cloned.get_properties().unwrap().get("Summary"),
        Some(&json!({ "type": "string", "value": "Score 95" }))
    );
}
#[test]
fn has_block_dependent_plugin_trigger_detects_and_caches_with_invalidation() {
    use std::sync::atomic::Ordering;

    const PAGE: &str = "0190a000-0000-7000-8000-00000000aa11";
    const PLUGIN: &str = "0190a000-0000-7000-8000-00000000bb22";
    const BLK: &str = "0190a000-0000-7000-8000-00000000cc33";
    const ENTRY: &str = "0190a000-0000-7000-8000-00000000cc34";
    const TBL: &str = "0190a000-0000-7000-8000-00000000dd44";
    const ROW: &str = "0190a000-0000-7000-8000-00000000dd45";
    const COL: &str = "0190a000-0000-7000-8000-00000000dd46";

    let catalog: planrs_automation::plugins::PluginCatalog = serde_json::from_value(json!({
        "plugins": [{
            "id": PLUGIN,
            "name": "Healthcheck",
            "functions": [],
            "triggers": [{
                "name": "health_changed",
                "wit_name": "health-changed",
                "params": [{ "name": "target", "type": { "type": "string" } }],
                "payload": {
                    "type": "record",
                    "fields": { "healthy": { "type": "boolean" } }
                }
            }]
        }]
    }))
    .unwrap();

    let mut doc = CrdtDocument::with_client_id(1);
    doc.declare_page(PAGE).unwrap();
    let url_prop = doc
        .create_property(
            PAGE,
            "URL",
            &json!({ "type": "string", "value": "https://example.com" }),
            NOW,
        )
        .unwrap();
    let status_prop = doc
        .create_property(
            PAGE,
            "Status",
            &json!({ "type": "string", "value": "ok" }),
            NOW,
        )
        .unwrap();
    doc.add_block(&json!({ "id": BLK, "type": "checklist" }), None, None)
        .unwrap();
    doc.add_block(&json!({ "id": ENTRY, "type": "entry" }), None, Some(BLK))
        .unwrap();
    doc.set_block_fields(ENTRY, &json!({ "label": "https://entry.example.com" }))
        .unwrap();
    doc.add_block(&json!({ "id": TBL, "type": "table" }), None, None)
        .unwrap();
    doc.add_block(
        &json!({ "id": COL, "type": "column", "name": "Host", "columnType": "string" }),
        None,
        Some(TBL),
    )
    .unwrap();
    let mut row_block = serde_json::Map::new();
    row_block.insert("id".to_owned(), json!(ROW));
    row_block.insert("type".to_owned(), json!("row"));
    row_block.insert(
        COL.to_owned(),
        json!({ "type": "string", "value": "api.example.com" }),
    );
    doc.add_block(&Value::Object(row_block), None, Some(TBL))
        .unwrap();

    assert_eq!(
        doc.block_dependent_plugin_trigger_cache
            .load(Ordering::Relaxed),
        crate::automations::BLOCK_PLUGIN_TRIGGER_UNKNOWN
    );
    assert!(!doc.has_block_dependent_plugin_trigger());
    assert_ne!(
        doc.block_dependent_plugin_trigger_cache
            .load(Ordering::Relaxed),
        crate::automations::BLOCK_PLUGIN_TRIGGER_UNKNOWN
    );

    let make_rule = |enabled: bool, on_expr: String| {
        json!({
            "name": "Monitor",
            "enabled": enabled,
            "rules": [{
                "on": format!("<expression v=\"1\">{on_expr}</expression>"),
                "then": [{
                    "kind": "set",
                    "target": { "value": { "doc": PAGE, "property": status_prop } },
                    "value": "<expression v=\"1\">&quot;down&quot;</expression>"
                }]
            }]
        })
    };

    doc.set_automation_with(
        "lit",
        &make_rule(
            true,
            format!("<plugin id=\"{PLUGIN}\"/>.health_changed(&quot;https://example.com&quot;)"),
        ),
        &catalog,
    )
    .unwrap();
    assert_eq!(
        doc.block_dependent_plugin_trigger_cache
            .load(Ordering::Relaxed),
        crate::automations::BLOCK_PLUGIN_TRIGGER_UNKNOWN
    );
    assert!(!doc.has_block_dependent_plugin_trigger());

    doc.set_automation_with(
        "prop_only",
        &make_rule(
            true,
            format!(
                "<plugin id=\"{PLUGIN}\"/>.health_changed(<value doc=\"{PAGE}\" property=\"{url_prop}\"/>)"
            ),
        ),
        &catalog,
    )
    .unwrap();
    assert!(!doc.has_block_dependent_plugin_trigger());

    let cached_before_block_edit = doc
        .block_dependent_plugin_trigger_cache
        .load(Ordering::Relaxed);
    doc.set_block_fields(ENTRY, &json!({ "checked": true }))
        .unwrap();
    doc.set_block_fields(ENTRY, &json!({ "label": "https://updated.example.com" }))
        .unwrap();
    assert_eq!(
        doc.block_dependent_plugin_trigger_cache
            .load(Ordering::Relaxed),
        cached_before_block_edit
    );

    doc.set_automation_with(
        "field_dep",
        &make_rule(
            true,
            format!(
                "<plugin id=\"{PLUGIN}\"/>.health_changed(<value doc=\"{PAGE}\" block=\"{ENTRY}\" field=\"label\"/>)"
            ),
        ),
        &catalog,
    )
    .unwrap();
    assert_eq!(
        doc.block_dependent_plugin_trigger_cache
            .load(Ordering::Relaxed),
        crate::automations::BLOCK_PLUGIN_TRIGGER_UNKNOWN
    );
    assert!(doc.has_block_dependent_plugin_trigger());

    let restored = CrdtDocument::restore(&doc.encode_state(), &[]).unwrap();
    assert_eq!(
        restored
            .block_dependent_plugin_trigger_cache
            .load(Ordering::Relaxed),
        crate::automations::BLOCK_PLUGIN_TRIGGER_UNKNOWN
    );
    assert!(restored.has_block_dependent_plugin_trigger());

    let rebuilt = CrdtDocument::rebuild(&doc.encode_state());
    assert!(rebuilt.has_block_dependent_plugin_trigger());

    doc.set_automation_with(
        "field_dep",
        &make_rule(
            false,
            format!(
                "<plugin id=\"{PLUGIN}\"/>.health_changed(<value doc=\"{PAGE}\" block=\"{ENTRY}\" field=\"label\"/>)"
            ),
        ),
        &catalog,
    )
    .unwrap();
    assert!(!doc.has_block_dependent_plugin_trigger());

    doc.set_automation_with(
        "cell_dep",
        &make_rule(
            true,
            format!(
                "<plugin id=\"{PLUGIN}\"/>.health_changed(`https://${{<value doc=\"{PAGE}\" block=\"{TBL}\" row=\"{ROW}\" column=\"{COL}\"/>}}/health`)"
            ),
        ),
        &catalog,
    )
    .unwrap();
    assert!(doc.has_block_dependent_plugin_trigger());
    assert!(doc.remove_automation("cell_dep"));
    assert!(!doc.has_block_dependent_plugin_trigger());

    doc.set_automation_with(
        "legacy_prop",
        &json!({
            "name": "Legacy Prop",
            "enabled": true,
            "context": {
                "url": { "kind": "property", "name": "URL" },
                "status": { "kind": "property", "name": "Status" }
            },
            "when": [{ "kind": "plugin", "installation_id": PLUGIN, "trigger": "health_changed", "args": ["url"] }],
            "then": [{ "kind": "set", "handle": "status", "value": "\"down\"" }]
        }),
        &catalog,
    )
    .unwrap();
    assert!(!doc.has_block_dependent_plugin_trigger());

    doc.set_automation_with(
        "legacy_blk",
        &json!({
            "name": "Legacy Block",
            "enabled": true,
            "context": {
                "target": { "kind": "property", "name": "label", "block": ENTRY },
                "status": { "kind": "property", "name": "Status" }
            },
            "when": [{ "kind": "plugin", "installation_id": PLUGIN, "trigger": "health_changed", "args": ["target"] }],
            "then": [{ "kind": "set", "handle": "status", "value": "\"down\"" }]
        }),
        &catalog,
    )
    .unwrap();
    assert!(doc.has_block_dependent_plugin_trigger());

    let mut peer = CrdtDocument::restore(&doc.encode_state(), &[]).unwrap();
    assert!(peer.has_block_dependent_plugin_trigger());
    let sv = doc.state_vector();
    assert!(doc.remove_automation("legacy_blk"));
    let update = doc.encode_state_since(&sv);
    peer.apply_update(&update).unwrap();
    assert_eq!(
        peer.block_dependent_plugin_trigger_cache
            .load(Ordering::Relaxed),
        crate::automations::BLOCK_PLUGIN_TRIGGER_UNKNOWN
    );
    assert!(!peer.has_block_dependent_plugin_trigger());
}

#[test]
fn prepare_for_clone_rewrites_flow_templates_and_poll_deadlines() {
    const OLD_DOC: &str = "0190a000-0000-7000-8000-000000000001";
    const OTHER_DOC: &str = "0190a000-0000-7000-8000-000000000002";
    const NEW_DOC: &str = "0190a000-0000-7000-8000-00000000ffff";
    const POLL_A: &str = "0190a000-0000-7000-8000-000000000051";
    const POLL_B: &str = "0190a000-0000-7000-8000-000000000052";
    const POLL_C: &str = "0190a000-0000-7000-8000-000000000053";

    let mut doc = CrdtDocument::with_client_id(1);
    doc.set_page_id(OLD_DOC);
    let px = doc
        .create_property(
            OLD_DOC,
            "x",
            &json!({ "type": "integer", "value": 1 }),
            1000,
        )
        .unwrap();
    let auto_def = json!({
        "name": "CloneTemplate",
        "enabled": true,
        "rules": [{
            "on": format!("<expression v=\"1\"><value doc=\"{OLD_DOC}\" property=\"{px}\"/>.changed</expression>"),
            "if": [],
            "then": [{
                "kind": "notify",
                "title": "<expression v=\"1\">\"hi\"</expression>",
                "body": format!("<expression v=\"1\"><template>hi <value doc=\"{OLD_DOC}\" property=\"{px}\"/></template></expression>")
            }]
        }],
        "functions": [],
        "flow": {
            "v": 1,
            "mode": "rules",
            "nodes": [{
                "id": "n1",
                "kind": "notify",
                "pos": { "x": 0, "y": 0 },
                "data": {
                    "body": {
                        "kind": "expr",
                        "xml": format!("<template v=\"1\">hi <value doc=\"{OLD_DOC}\" property=\"{px}\"/> / <value doc=\"{OTHER_DOC}\" property=\"{px}\"/></template>")
                    }
                }
            }],
            "edges": []
        }
    });
    doc.set_automation("a_clone", &auto_def).unwrap();
    doc.insert_page_block(
        0,
        &json!({
            "id": POLL_A,
            "type": "poll",
            "poll": {
                "question": "Q1?",
                "deadline": { "kind": "ref", "documentId": OLD_DOC, "property": px }
            }
        }),
    )
    .unwrap();
    doc.insert_page_block(
        1,
        &json!({
            "id": POLL_B,
            "type": "poll",
            "poll": {
                "question": "Q2?",
                "deadlineRef": { "$ref": OLD_DOC, "property": "cutoff" }
            }
        }),
    )
    .unwrap();
    doc.insert_page_block(
        2,
        &json!({
            "id": POLL_C,
            "type": "poll",
            "poll": {
                "question": "Q3?",
                "deadlineRef": { "$ref": OTHER_DOC, "property": "cutoff" }
            }
        }),
    )
    .unwrap();

    assert!(doc.prepare_for_clone(OLD_DOC, NEW_DOC).unwrap());
    assert!(!doc.prepare_for_clone(OLD_DOC, NEW_DOC).unwrap());

    let cloned_auto = &doc.automations()[0].1;
    let flow_body = cloned_auto["flow"]["nodes"][0]["data"]["body"]["xml"]
        .as_str()
        .unwrap();
    assert!(!flow_body.contains(OLD_DOC));
    assert!(flow_body.contains(NEW_DOC));
    assert!(flow_body.contains(OTHER_DOC));

    let poll_a = doc.block(POLL_A).unwrap().unwrap();
    assert_eq!(poll_a["poll"]["deadline"]["documentId"], json!(NEW_DOC));
    let poll_b = doc.block(POLL_B).unwrap().unwrap();
    assert_eq!(poll_b["poll"]["deadlineRef"]["$ref"], json!(NEW_DOC));
    let poll_c = doc.block(POLL_C).unwrap().unwrap();
    assert_eq!(poll_c["poll"]["deadlineRef"]["$ref"], json!(OTHER_DOC));
}

#[test]
fn run_scheduled_automation_enforces_same_sorted_max_automations_cap() {
    const PAGE: &str = "0190a000-0000-7000-8000-000000000001";
    let mut left = CrdtDocument::with_client_id(1);
    left.set_page_id(PAGE);
    let pout = left
        .create_property(PAGE, "out", &json!({ "type": "integer", "value": 0 }), 1000)
        .unwrap();
    let base = left.encode_state();
    let mut right = CrdtDocument::with_client_id(2);
    right.set_page_id(PAGE);
    right.apply_update(&base).unwrap();

    let sched_auto = |name: &str, val: usize| {
        json!({
            "name": name,
            "enabled": true,
            "rules": [{
                "on": "<expression v=\"1\">every(time.hour)</expression>",
                "if": [],
                "then": [{
                    "kind": "set",
                    "target": { "value": { "doc": PAGE, "property": pout } },
                    "value": format!("<expression v=\"1\">{val}</expression>")
                }]
            }],
            "functions": []
        })
    };
    for i in 0..40 {
        left.set_automation(&format!("auto_a_{i:02}"), &sched_auto(&format!("A{i}"), i))
            .unwrap();
        right
            .set_automation(
                &format!("auto_b_{i:02}"),
                &sched_auto(&format!("B{i}"), 100 + i),
            )
            .unwrap();
    }
    left.apply_update(&right.encode_state()).unwrap();
    assert_eq!(left.automations().len(), 80);

    let answers = PluginAnswers::default();
    assert!(
        left.run_scheduled_automation("auto_a_00", 1_766_232_000_000, &answers)
            .is_ok()
    );
    assert!(
        left.run_scheduled_automation("auto_b_23", 1_766_232_000_000, &answers)
            .is_ok()
    );
    assert!(matches!(
        left.run_scheduled_automation("auto_b_24", 1_766_232_000_000, &answers),
        Err(CrdtError::InvalidAutomation(msg)) if msg.contains("no automation")
    ));
}
