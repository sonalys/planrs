use std::collections::BTreeMap;

use serde_json::{Value, json};

use crate::*;

fn automation(value: Value) -> Automation {
    serde_json::from_value(value).unwrap()
}

fn mark_done() -> Automation {
    automation(json!({
        "name": "Mark done when complete",
        "context": {
            "progress": { "kind": "property", "name": "Progress" },
            "status": { "kind": "property", "name": "Status" },
            "log": { "kind": "property", "name": "Log" }
        },
        "when": [
            { "kind": "changed", "handle": "progress" },
            { "kind": "schedule", "every_minutes": 60 }
        ],
        "if": ["progress >= 100", "status != \"Done\""],
        "then": [
            { "kind": "set", "handle": "status", "value": "\"Done\"" },
            { "kind": "append", "handle": "log", "value": "today" },
            { "kind": "append", "handle": "log", "value": "`done at ${progress}%`" }
        ]
    }))
}
fn here(property: &str) -> Location {
    Location::property(None, property.to_owned())
}

fn stored(progress: i64, status: &str) -> BTreeMap<Location, Value> {
    BTreeMap::from([
        (
            here("Progress"),
            json!({ "type": "integer", "value": progress }),
        ),
        (here("Status"), json!({ "type": "string", "value": status })),
    ])
}

const NOON_2026_12_03: i64 = 1_796_299_200_000;
#[test]
fn an_automation_says_what_it_watches_reads_writes_and_where_it_runs() {
    let analysis = analyze(&mark_done()).unwrap();
    assert!(!analysis.runs_offline);
    assert!(analysis.needs_server);
    assert_eq!(analysis.every_minutes, Some(60));
    assert_eq!(analysis.watches, [here("Progress")].into());
    assert_eq!(analysis.writes, [here("Log"), here("Status")].into());
    assert!(analysis.documents.is_empty());

    let mut offline = mark_done();
    offline.when.truncate(1);
    let analysis = analyze(&offline).unwrap();
    assert!(analysis.runs_offline);
    assert!(!analysis.needs_server);
}
#[test]
fn conditions_that_hold_run_every_action_in_order() {
    let outcome = run(
        &mark_done(),
        &stored(100, "Doing"),
        &BTreeMap::new(),
        &Fired::Changed {
            handle: "progress".into(),
        },
        NOON_2026_12_03,
    )
    .unwrap();
    assert_eq!(
        outcome,
        Outcome::Ran {
            writes: vec![
                Write {
                    document: None,
                    block: None,
                    property: "Status".into(),
                    value: Some(json!({ "type": "string", "value": "Done" })),
                    append_entry: false,
                    replace_checklist: false,
                    replace_table: false,
                    append_comment: false,
                    set_poll_closed: false,
                    append_recurring_task: false,
                },
                Write {
                    document: None,
                    block: None,
                    property: "Log".into(),
                    value: Some(json!({
                        "type": "list",
                        "item_type": "string",
                        "value": ["2026-12-03", "done at 100%"]
                    })),
                    append_entry: false,
                    replace_checklist: false,
                    replace_table: false,
                    append_comment: false,
                    set_poll_closed: false,
                    append_recurring_task: false,
                },
            ]
        }
    );
}
#[test]
fn a_condition_that_does_not_hold_writes_nothing() {
    let outcome = run(
        &mark_done(),
        &stored(40, "Doing"),
        &BTreeMap::new(),
        &Fired::Schedule,
        NOON_2026_12_03,
    )
    .unwrap();
    assert_eq!(outcome, Outcome::Skipped { condition: 0 });
}
#[test]
fn expressions_read_the_trigger_and_the_time() {
    let automation = automation(json!({
        "name": "Stamp",
        "context": { "stamp": { "kind": "property", "name": "Stamp" } },
        "when": [{ "kind": "schedule", "every_minutes": 1 }],
        "then": [{ "kind": "set", "handle": "stamp", "value": "`${trigger.kind} ${today} ${now}`" }]
    }));
    let Outcome::Ran { writes } = run(
        &automation,
        &BTreeMap::new(),
        &BTreeMap::new(),
        &Fired::Schedule,
        NOON_2026_12_03,
    )
    .unwrap() else {
        panic!("ran");
    };
    assert_eq!(
        writes[0].value,
        Some(json!({ "type": "string", "value": "schedule 2026-12-03 2026-12-03T12:00:00Z" }))
    );
}
#[test]
fn statements_loops_functions_and_eval_are_refused() {
    for expression in [
        "loop { }",
        "while true { }",
        "for x in 0..10 { x }",
        "let x = 1",
        "progress = 3",
        "fn f() { f() }",
        "eval(\"1\")",
        "{ let x = 1; x }",
        "print(1)",
        "|x| x + 1",
        "undefined_name > 1",
    ] {
        let mut automation = mark_done();
        automation.conditions = vec![expression.to_owned()];
        let problems = analyze(&automation).unwrap_err();
        assert_eq!(
            problems[0].part,
            Part::Condition(0),
            "{expression} was accepted"
        );
    }
}
#[test]
fn a_run_is_bounded_in_operations_and_size() {
    let mut automation = mark_done();
    automation.when.truncate(1);
    automation.conditions = vec!["range(0, 100000000).len() > 0".to_owned()];
    let failure = run(
        &automation,
        &stored(100, "Doing"),
        &BTreeMap::new(),
        &Fired::Schedule,
        NOON_2026_12_03,
    )
    .unwrap_err();
    assert_eq!(failure.problems[0].part, Part::Condition(0));

    automation.conditions = vec!["\"x\".pad(1000000, \"y\") != \"\"".to_owned()];
    assert!(
        run(
            &automation,
            &stored(100, "Doing"),
            &BTreeMap::new(),
            &Fired::Schedule,
            NOON_2026_12_03
        )
        .is_err()
    );
}
#[test]
fn no_expression_sleeps_exits_or_calls_by_name() {
    let started = std::time::Instant::now();
    for expression in [
        "sleep(5) == ()",
        "sleep(5.0) == ()",
        "exit(true)",
        "parse_json(\"1\") == 1",
        "is_def_fn(\"f\", 0)",
        "[1, 2].map(\"sleep\").len() == 2",
    ] {
        let mut automation = mark_done();
        automation.when.truncate(1);
        automation.conditions = vec![expression.to_owned()];
        let failed = run(
            &automation,
            &stored(100, "Doing"),
            &BTreeMap::new(),
            &Fired::Schedule,
            NOON_2026_12_03,
        );
        assert!(failed.is_err(), "{expression} ran");
    }
    assert!(started.elapsed() < std::time::Duration::from_secs(1));
}
#[test]
fn a_value_that_is_no_finite_number_fails_the_run() {
    for value in ["0.0 / 0.0", "1.0 / 0.0", "[1.0, -1.0 / 0.0]"] {
        let mut automation = mark_done();
        automation.when.truncate(1);
        automation.then = vec![Action::Set {
            handle: "status".into(),
            value: value.into(),
        }];
        let failure = run(
            &automation,
            &stored(100, "Doing"),
            &BTreeMap::new(),
            &Fired::Schedule,
            NOON_2026_12_03,
        )
        .unwrap_err();
        assert_eq!(failure.problems[0].part, Part::Action(0), "{value}");
    }
}
#[test]
fn a_long_chain_of_calls_ends() {
    let mut expression = String::from("\"a\"");
    while expression.len() + ".to_upper()".len() + " != \"\"".len() <= MAX_EXPRESSION_BYTES {
        expression.push_str(".to_upper()");
    }
    expression.push_str(" != \"\"");
    let mut automation = mark_done();
    automation.when.truncate(1);
    automation.conditions = vec![expression];
    let _ = run(
        &automation,
        &stored(100, "Doing"),
        &BTreeMap::new(),
        &Fired::Schedule,
        NOON_2026_12_03,
    );
}

const NOT_YET: &str = "values written in place cannot be saved yet: pick the value under \
                       What and use its name";
const STATUS_CHIP: &str = "v_0190a000_0000_7000_8000_00000000d0c1_prop_\
                           0190a000_0000_7000_8000_00000000a001";
#[test]
fn values_in_place_are_refused_until_they_are_derived() {
    let column = ".v_col_0190a000_0000_7000_8000_00000000c011";
    for (index, condition) in [
        format!("{STATUS_CHIP} != \"Done\""),
        format!("old({STATUS_CHIP}) == status"),
        "old(status) == status".to_owned(),
        format!("{STATUS_CHIP}.len() % 2 == 0"),
        format!("`${{{STATUS_CHIP}}}` != \"\""),
        format!("status{column} == 1"),
    ]
    .into_iter()
    .enumerate()
    {
        let mut automation = mark_done();
        automation.conditions = vec![condition.clone()];
        let problems = analyze(&automation).unwrap_err();
        assert_eq!(
            (problems[0].part, problems[0].message.as_str()),
            (Part::Condition(0), NOT_YET),
            "{index}: {condition}"
        );
    }
    let mut automation = mark_done();
    automation.conditions = vec![format!(
        "old.status != status && \"{STATUS_CHIP}\" != status // {STATUS_CHIP}"
    )];
    assert!(analyze(&automation).is_ok());
}
#[test]
fn a_chip_counts_as_written() {
    let with = |condition: String| {
        let mut automation = mark_done();
        automation.conditions = vec![condition];
        analyze(&automation).unwrap_err()
    };
    let room = MAX_EXPRESSION_BYTES - " != \"\"".len() - STATUS_CHIP.len();
    let fits = with(format!("{STATUS_CHIP} != \"{}\"", "a".repeat(room)));
    assert_eq!(fits[0].message, NOT_YET);
    let over = with(format!("{STATUS_CHIP} != \"{}\"", "a".repeat(room + 1)));
    assert_eq!(over[0].message, "an expression holds at most 2048 bytes");
    let long = with(format!("{} == \"\"", "#".repeat(100_000)));
    assert_eq!(long[0].message, "an expression holds at most 2048 bytes");
    let too_long = format!("{STATUS_CHIP} + \"{}\"", "a".repeat(MAX_EXPRESSION_BYTES));
    for action in [
        Action::Set {
            handle: "status".to_owned(),
            value: too_long,
        },
        Action::ForEach {
            list: format!("{}.filter(|t| t.checked)", "#".repeat(100_000)),
            item: "t".to_owned(),
            then: vec![Action::Set {
                handle: "t.checked".to_owned(),
                value: "true".to_owned(),
            }],
        },
    ] {
        let mut automation = mark_done();
        automation.then = vec![action];
        let problems = analyze(&automation).unwrap_err();
        let messages: Vec<&str> = problems
            .iter()
            .filter(|problem| problem.part == Part::Action(0))
            .map(|problem| problem.message.as_str())
            .collect();
        assert_eq!(messages, ["an expression holds at most 2048 bytes"]);
    }
}
#[test]
fn problems_are_all_reported() {
    let automation = automation(json!({
        "name": " ",
        "context": {
            "1bad": { "kind": "property", "name": "X" },
            "now": { "kind": "property", "name": "Y" },
            "folder": { "kind": "property", "name": "folder" }
        },
        "when": [
            { "kind": "changed", "handle": "missing" },
            { "kind": "schedule", "every_minutes": 0 }
        ],
        "if": ["1 +"],
        "then": [{ "kind": "set", "handle": "missing", "value": "1" }]
    }));
    let problems = analyze(&automation).unwrap_err();
    let parts: Vec<Part> = problems.iter().map(|problem| problem.part).collect();
    assert_eq!(
        parts,
        [
            Part::Definition,
            Part::Context(0),
            Part::Context(1),
            Part::Context(2),
            Part::Trigger(0),
            Part::Trigger(1),
            Part::Condition(0),
            Part::Action(0),
        ]
    );
}
#[test]
fn every_expression_ends() {
    let looping =
        "[|g| [g].filter(g).count() > 0].filter(|g| [g].filter(g).count() > 0).count() > 0";
    let mut automation = mark_done();
    automation.conditions = vec![looping.to_owned()];
    let problems = analyze(&automation).unwrap_err();
    assert!(
        problems
            .iter()
            .any(|problem| problem.part == Part::Condition(0)),
        "{problems:?}"
    );

    let ast = engine::compile(&engine::Bindings::names([]), looping).unwrap();
    let mut values =
        engine::Bindings::values([], 0, &Value::Null, (Value::Null, dsl::Type::Any)).unwrap();
    let started = std::time::Instant::now();
    assert!(engine::evaluate(&mut values, &ast).is_err());
    assert!(started.elapsed() < std::time::Duration::from_secs(1));
}
#[test]
fn a_lambda_reading_what_it_goes_through_fails_at_once() {
    let names = ["tags", "status", "row"];
    let typed = |name: &str| match name {
        "tags" => (json!(["a", "b"]), dsl::Type::list(None)),
        "status" => (json!("a"), dsl::Type::String),
        _ => (json!({ "tags": ["a"], "owner": "a" }), dsl::Type::Dict),
    };
    for expression in [
        "tags.filter(|t| tags.len() > 1)",
        "old.tags.filter(|t| t != old.status)",
        "row.tags.any(|t| t == row.owner)",
        "tags.map(|t| t).filter(|t| tags.len() > 1)",
        "tags.filter(|t| tags[0] != t)",
    ] {
        let ast = engine::compile(&engine::Bindings::names(names), expression).unwrap();
        let mut values = engine::Bindings::values(
            names.map(|name| {
                let (value, ty) = typed(name);
                (name.to_owned(), value, ty)
            }),
            0,
            &Value::Null,
            (
                json!({ "tags": ["a", "b"], "status": "a" }),
                dsl::Type::Dict,
            ),
        )
        .unwrap();
        let mut automation = automation(json!({
            "name": "Race",
            "context": {
                "tags": { "kind": "property", "name": "Tags", "type": "list", "item_type": "string" },
                "status": { "kind": "property", "name": "Status", "type": "string" },
                "row": {
                    "kind": "object",
                    "fields": {
                        "tags": { "name": "Tags", "document": "r1", "type": "list", "item_type": "string" },
                        "owner": { "name": "Owner", "document": "r1", "type": "string" }
                    }
                }
            },
            "when": [{ "kind": "changed", "handle": "status" }],
            "then": [{ "kind": "set", "handle": "status", "value": "\"x\"" }]
        }));
        automation.conditions = vec![format!("({expression}) != ()")];
        let problems = analyze(&automation).unwrap_err();
        assert!(
            problems
                .iter()
                .any(|problem| problem.message.contains("which it goes through")
                    || problem.message.starts_with("A function is written only")),
            "{expression}: {problems:?}"
        );
        let started = std::time::Instant::now();
        let result = engine::evaluate(&mut values, &ast);
        let _: std::rc::Rc<()> = rhai::Shared::new(());
        assert!(
            started.elapsed() < std::time::Duration::from_millis(40),
            "{expression} waited"
        );
        assert!(
            result.is_err_and(|error| error.contains("Data race")),
            "{expression}"
        );
    }
}
#[test]
fn a_panic_is_contained_as_an_error() {
    let previous = std::panic::take_hook();
    std::panic::set_hook(Box::new(|_| {}));
    let caught: Result<(), String> = contained(|| panic!("a defect"));
    std::panic::set_hook(previous);
    assert_eq!(
        caught,
        Err("the automation stopped unexpectedly".to_owned())
    );
    assert_eq!(contained(|| 2 + 2), Ok(4));
}
#[test]
fn an_unknown_field_is_not_understood() {
    for value in [
        json!({ "name": "x", "later": true }),
        json!({ "name": "x", "context": { "a": { "kind": "property", "name": "A", "row": "b" } } }),
        json!({ "name": "x", "when": [{ "kind": "schedule", "every_minutes": 1, "on": "09:00" }] }),
        json!({ "name": "x", "then": [{ "kind": "set", "handle": "a", "value": "1", "to": "d" }] }),
    ] {
        assert!(parse(&value).is_err(), "{value}");
    }
}
#[test]
fn a_schedule_the_server_could_not_read_is_a_problem() {
    for when in [
        json!({ "kind": "schedule", "every_minutes": 1, "at": "2027-01-15T10:00" }),
        json!({ "kind": "schedule", "cron": "0 9 * *", "time_zone": "UTC" }),
        json!({ "kind": "schedule", "cron": "0 9 * * *" }),
        json!({ "kind": "schedule", "at": "tomorrow", "time_zone": "UTC" }),
    ] {
        let automation = parse(&json!({
            "name": "x",
            "context": { "log": { "kind": "property", "name": "Log" } },
            "when": [when],
            "then": [{ "kind": "append", "handle": "log", "value": "today" }]
        }))
        .unwrap();
        let problems = analyze(&automation).unwrap_err();
        assert_eq!(problems[0].part, Part::Trigger(0), "{problems:?}");
    }
    let weekdays = parse(&json!({
        "name": "x",
        "context": { "log": { "kind": "property", "name": "Log" } },
        "when": [{ "kind": "schedule", "cron": "0 9 * * 1-5", "time_zone": "Europe/Berlin" }],
        "then": [{ "kind": "append", "handle": "log", "value": "today" }]
    }))
    .unwrap();
    let analysis = analyze(&weekdays).unwrap();
    assert!(analysis.needs_server && !analysis.runs_offline);
    assert_eq!(analysis.every_minutes, None);
    assert!(listing(&weekdays).contains("// WHEN cron \"0 9 * * 1-5\" in Europe/Berlin"));
}
#[test]
fn a_nul_character_is_a_problem() {
    let mut automation = mark_done();
    automation.name = "Mark\0done".into();
    assert_eq!(analyze(&automation).unwrap_err()[0].part, Part::Definition);
    let mut automation = mark_done();
    automation.conditions = vec!["status != \"a\0b\"".into()];
    assert!(analyze(&automation).is_err());
}
fn row_done() -> Automation {
    automation(json!({
        "name": "Row done",
        "context": {
            "status": {
                "kind": "property", "document": "row-1", "name": "Status",
                "source": { "kind": "cell", "table": "t1", "row": "row-1", "column": "c1", "type": "string" }
            },
            "done": { "kind": "property", "document": "row-1", "name": "Done" },
            "count": { "kind": "property", "name": "Done rows" }
        },
        "when": [{ "kind": "changed", "handle": "status" }],
        "if": ["status == \"Done\""],
        "then": [
            { "kind": "set", "handle": "done", "value": "true" },
            { "kind": "set", "handle": "count", "value": "(count ?? 0) + 1" }
        ]
    }))
}

fn there(document: &str, property: &str) -> Location {
    Location::property(Some(document.to_owned()), property.to_owned())
}
#[test]
fn values_of_other_documents_are_read_and_written_where_they_are() {
    let automation = row_done();
    let analysis = analyze(&automation).unwrap();
    assert_eq!(analysis.documents, ["row-1".to_owned()].into());
    assert_eq!(analysis.watches, [there("row-1", "Status")].into());
    assert_eq!(
        analysis.writes,
        [there("row-1", "Done"), here("Done rows")].into()
    );
    let stored = BTreeMap::from([(
        there("row-1", "Status"),
        json!({ "type": "string", "value": "Done" }),
    )]);
    let outcome = run(
        &automation,
        &stored,
        &BTreeMap::new(),
        &Fired::Changed {
            handle: "status".into(),
        },
        NOON_2026_12_03,
    )
    .unwrap();
    assert_eq!(
        outcome,
        Outcome::Ran {
            writes: vec![
                Write {
                    document: Some("row-1".into()),
                    block: None,
                    property: "Done".into(),
                    value: Some(json!({ "type": "boolean", "value": true })),
                    append_entry: false,
                    replace_checklist: false,
                    replace_table: false,
                    append_comment: false,
                    set_poll_closed: false,
                    append_recurring_task: false,
                },
                Write {
                    document: None,
                    block: None,
                    property: "Done rows".into(),
                    value: Some(json!({ "type": "integer", "value": 1 })),
                    append_entry: false,
                    replace_checklist: false,
                    replace_table: false,
                    append_comment: false,
                    set_poll_closed: false,
                    append_recurring_task: false,
                },
            ]
        }
    );
    let stored = BTreeMap::from([(here("Status"), json!("Done"))]);
    assert_eq!(
        run(
            &automation,
            &stored,
            &BTreeMap::new(),
            &Fired::Schedule,
            NOON_2026_12_03
        )
        .unwrap(),
        Outcome::Skipped { condition: 0 }
    );
}
fn entry_done() -> Automation {
    automation(json!({
        "name": "Count ticks",
        "context": {
            "task": {
                "kind": "object",
                "fields": {
                    "checked": { "name": "done", "document": "e1", "type": "boolean" },
                    "label": { "name": "title", "document": "e1", "type": "string" }
                },
                "source": { "kind": "entry", "label": "Launch › Write spec" }
            },
            "count": { "kind": "property", "name": "Ticked", "type": "integer" }
        },
        "when": [{ "kind": "changed", "handle": "task.checked" }],
        "if": ["task.checked && task.label != \"\""],
        "then": [
            { "kind": "set", "handle": "count", "value": "(count ?? 0) + 1" },
            { "kind": "set", "handle": "task.label", "value": "task.label + \" (done)\"" }
        ]
    }))
}
#[test]
fn an_automation_never_watches_what_it_writes() {
    let mut itself = mark_done();
    itself.when.push(Trigger::Changed {
        handle: "status".into(),
    });
    assert!(conflicts("a1", &itself, &[]).is_empty());
    assert!(analyze(&itself).is_ok());

    let mut entry = entry_done();
    entry.when = vec![Trigger::Changed {
        handle: "task".into(),
    }];
    assert!(conflicts("a1", &entry, &[]).is_empty());
    assert!(conflicts("a1", &mark_done(), &[]).is_empty());
}
#[test]
fn no_automation_watches_what_another_writes() {
    let others = vec![("a1".to_owned(), mark_done())];
    let watcher = automation(json!({
        "name": "Note the status",
        "context": {
            "status": { "kind": "property", "name": "Status" },
            "note": { "kind": "property", "name": "Note" }
        },
        "when": [{ "kind": "changed", "handle": "status" }],
        "then": [{ "kind": "set", "handle": "note", "value": "status" }]
    }));
    let problems = conflicts("a2", &watcher, &others);
    assert_eq!(problems.len(), 1);
    assert_eq!(problems[0].part, Part::Trigger(0));
    assert!(
        problems[0]
            .message
            .contains("“Mark done when complete” writes")
    );

    let writer = automation(json!({
        "name": "Push progress",
        "context": {
            "note": { "kind": "property", "name": "Note" },
            "progress": { "kind": "property", "name": "Progress" }
        },
        "when": [{ "kind": "changed", "handle": "note" }],
        "then": [{ "kind": "set", "handle": "progress", "value": "100" }]
    }));
    let problems = conflicts("a2", &writer, &others);
    assert_eq!(problems.len(), 1);
    assert_eq!(problems[0].part, Part::Action(0));
    assert!(problems[0].message.contains("watches"));
    assert!(conflicts("a1", &mark_done(), &others).is_empty());
    let mut off = mark_done();
    off.enabled = false;
    assert!(conflicts("a2", &watcher, &[("a1".to_owned(), off)]).is_empty());
    let mut watcher_off = watcher;
    watcher_off.enabled = false;
    assert!(conflicts("a2", &watcher_off, &others).is_empty());
}
fn meta(stage: &str, email: &str) -> Value {
    json!({
        "type": "dict",
        "value": {
            "stage": { "type": "string", "value": stage },
            "owner": { "type": "dict", "value": { "email": email } }
        }
    })
}

fn owner_watcher() -> Automation {
    automation(json!({
        "name": "Review on a new owner",
        "context": {
            "email": { "kind": "property", "name": "Meta", "path": ["owner", "email"], "type": "string" },
            "stage": { "kind": "property", "name": "Meta", "path": ["stage"], "type": "string" },
            "note": { "kind": "property", "name": "Note", "type": "string" }
        },
        "when": [{ "kind": "changed", "handle": "email" }],
        "then": [
            { "kind": "set", "handle": "stage", "value": "\"review\"" },
            { "kind": "set", "handle": "note", "value": "old.email + \" → \" + email" }
        ]
    }))
}
#[test]
fn a_value_inside_a_dictionary_is_read_watched_and_written_there() {
    let automation = owner_watcher();
    let analysis = analyze(&automation).unwrap();
    let at = |keys: &[&str]| Location {
        path: keys.iter().map(|key| (*key).to_owned()).collect(),
        ..here("Meta")
    };
    assert_eq!(analysis.watches, [at(&["owner", "email"])].into());
    assert_eq!(analysis.writes, [at(&["stage"]), here("Note")].into());

    let stored = BTreeMap::from([(here("Meta"), meta("beta", "b@x"))]);
    let stage_only = BTreeMap::from([(here("Meta"), Some(meta("alpha", "b@x")))]);
    assert_eq!(fired(&automation, &stored, &stage_only), None);
    let new_owner = BTreeMap::from([(here("Meta"), Some(meta("beta", "a@x")))]);
    let fired_by = fired(&automation, &stored, &new_owner).unwrap();
    assert_eq!(
        fired_by,
        Fired::Changed {
            handle: "email".into()
        }
    );
    let Outcome::Ran { writes } =
        run(&automation, &stored, &new_owner, &fired_by, NOON_2026_12_03).unwrap()
    else {
        panic!("did not run");
    };
    assert_eq!(writes.len(), 2);
    assert_eq!(writes[0].property, "Meta");
    assert_eq!(writes[0].value, Some(meta("review", "b@x")));
    assert_eq!(
        writes[1].value,
        Some(json!({ "type": "string", "value": "a@x → b@x" }))
    );
    let whole = automation_with_meta_whole();
    let Outcome::Ran { writes } = run(
        &whole,
        &stored,
        &BTreeMap::new(),
        &Fired::Schedule,
        NOON_2026_12_03,
    )
    .unwrap() else {
        panic!("did not run");
    };
    assert_eq!(
        writes[0].value,
        Some(json!({ "type": "string", "value": "beta b@x" }))
    );
    let flat = BTreeMap::from([(
        here("Meta"),
        json!({ "type": "dict", "value": { "owner": "ann" } }),
    )]);
    let failed = run(
        &automation_writing_inside_text(),
        &flat,
        &BTreeMap::new(),
        &Fired::Schedule,
        0,
    )
    .unwrap_err();
    assert!(
        failed
            .to_string()
            .contains("'Meta › owner › email › x' holds no dictionary to hold 'email'"),
        "{failed}"
    );
}

fn automation_with_meta_whole() -> Automation {
    automation(json!({
        "name": "Copy",
        "context": {
            "meta": { "kind": "property", "name": "Meta", "type": "dict" },
            "note": { "kind": "property", "name": "Note", "type": "string" }
        },
        "when": [{ "kind": "schedule", "every_minutes": 5 }],
        "then": [{ "kind": "set", "handle": "note", "value": "meta.stage + \" \" + meta.owner.email" }]
    }))
}

fn automation_writing_inside_text() -> Automation {
    automation(json!({
        "name": "Write",
        "context": {
            "inner": { "kind": "property", "name": "Meta", "path": ["owner", "email", "x"] }
        },
        "when": [{ "kind": "schedule", "every_minutes": 5 }],
        "then": [{ "kind": "set", "handle": "inner", "value": "1" }]
    }))
}
#[test]
fn a_value_inside_a_property_overlaps_the_property() {
    assert!(conflicts("a1", &owner_watcher(), &[]).is_empty());
    let mut itself = owner_watcher();
    itself.context.insert(
        "meta".into(),
        serde_json::from_value(json!({ "kind": "property", "name": "Meta" })).unwrap(),
    );
    itself.when = vec![Trigger::Changed {
        handle: "meta".into(),
    }];
    assert!(conflicts("a1", &itself, &[]).is_empty());
    let writer = automation(json!({
        "name": "Reset",
        "context": {
            "meta": { "kind": "property", "name": "Meta", "type": "dict" },
            "reset": { "kind": "property", "name": "Reset" }
        },
        "when": [{ "kind": "changed", "handle": "reset" }],
        "then": [{ "kind": "set", "handle": "meta", "value": "#{}" }]
    }));
    let problems = conflicts("a2", &owner_watcher(), &[("a1".to_owned(), writer)]);
    assert_eq!(problems[0].part, Part::Trigger(0));
}
fn progress_of_tasks() -> Automation {
    automation(json!({
        "name": "Progress",
        "context": {
            "tasks": {
                "kind": "list",
                "block": "b1",
                "fields": {
                    "checked": { "name": "done", "type": "boolean" },
                    "label": { "name": "title", "type": "string" }
                }
            },
            "progress": { "kind": "property", "name": "Progress", "type": "integer" }
        },
        "when": [{ "kind": "changed", "handle": "tasks.checked" }],
        "then": [{
            "kind": "set",
            "handle": "progress",
            "value": "tasks.count(|t| t.checked) * 100 / max(tasks.count(), 1)"
        }]
    }))
}
fn task_members(documents: &[&str]) -> Members {
    let slot = |document: &str, property: &str, value_type: ValueType| Slot {
        name: property.to_owned(),
        document: Some(document.to_owned()),
        block: None,
        value_type: Some(value_type),
        item_type: None,
        path: Vec::new(),
        typed: false,
    };
    Members::from([(
        "tasks".to_owned(),
        documents
            .iter()
            .map(|document| {
                BTreeMap::from([
                    (
                        "checked".to_owned(),
                        slot(document, "done", ValueType::Boolean),
                    ),
                    (
                        "label".to_owned(),
                        slot(document, "title", ValueType::String),
                    ),
                ])
            })
            .collect(),
    )])
}
#[test]
fn a_whole_checklist_is_a_list_of_its_entries() {
    let automation = progress_of_tasks();
    let analysis = analyze(&automation).unwrap();
    assert!(analysis.runs_offline);
    assert_eq!(analysis.lists, ["b1".to_owned()].into());
    let in_list = |property: &str| Location {
        list: Some("b1".into()),
        ..here(property)
    };
    assert_eq!(analysis.watches, [in_list("done")].into());
    assert!(analysis.reads.contains(&in_list("title")));
    assert!(automation.uses_other_documents());

    let members = task_members(&["e1", "e2", "e3"]);
    let stored = BTreeMap::from([
        (there("e1", "done"), json!(true)),
        (there("e2", "done"), json!(true)),
        (there("e3", "done"), json!(false)),
        (there("e1", "title"), json!("Plan")),
    ]);
    let ticked = BTreeMap::from([(there("e2", "done"), Some(json!(false)))]);
    let relabelled = BTreeMap::from([(there("e2", "title"), Some(json!("Old")))]);
    assert_eq!(
        fired_with(&automation, &stored, &relabelled, &members),
        None
    );
    let fired_by = fired_with(&automation, &stored, &ticked, &members).unwrap();
    let Outcome::Ran { writes } =
        run_with(&automation, &stored, &ticked, &members, &fired_by, 0).unwrap()
    else {
        panic!("did not run");
    };
    assert_eq!(
        writes[0].value,
        Some(json!({ "type": "integer", "value": 66 }))
    );
    let Outcome::Ran { writes } =
        run_with(&automation, &stored, &ticked, &Members::new(), &fired_by, 0).unwrap()
    else {
        panic!("did not run");
    };
    assert_eq!(
        writes[0].value,
        Some(json!({ "type": "integer", "value": 0 }))
    );
    let mut was = automation;
    was.then[0] = Action::Set {
        handle: "progress".into(),
        value: "old.tasks.count(|t| t.checked)".into(),
    };
    let Outcome::Ran { writes } = run_with(&was, &stored, &ticked, &members, &fired_by, 0).unwrap()
    else {
        panic!("did not run");
    };
    assert_eq!(
        writes[0].value,
        Some(json!({ "type": "integer", "value": 1 }))
    );
}
#[test]
fn an_empty_sum_of_durations_is_no_time_in_a_run() {
    let automation = automation(json!({
        "name": "Hours",
        "context": {
            "tasks": {
                "kind": "list",
                "block": "b1",
                "fields": {
                    "checked": { "name": "done", "type": "boolean" },
                    "due": { "name": "due", "type": "date" }
                }
            },
            "hours": { "kind": "property", "name": "Hours", "type": "float" }
        },
        "when": [{ "kind": "changed", "handle": "tasks.checked" }],
        "if": ["tasks.sum(|t| t.due - today) >= time.hour * 0"],
        "then": [{
            "kind": "set",
            "handle": "hours",
            "value": "tasks.sum(|t| t.due - today).hours()"
        }]
    }));
    assert!(analyze(&automation).is_ok());
    let fired = Fired::Changed {
        handle: "tasks.checked".into(),
    };
    let ran = |members: &Members, stored: &BTreeMap<Location, Value>| {
        let Outcome::Ran { writes } =
            run_with(&automation, stored, &BTreeMap::new(), members, &fired, 0).unwrap()
        else {
            panic!("did not run");
        };
        writes[0].value.clone()
    };
    assert_eq!(
        ran(&Members::new(), &BTreeMap::new()),
        Some(json!({ "type": "float", "value": 0.0 }))
    );
    let slot = |property: &str, value_type: ValueType| Slot {
        name: property.to_owned(),
        document: Some("e1".to_owned()),
        block: None,
        value_type: Some(value_type),
        item_type: None,
        path: Vec::new(),
        typed: false,
    };
    let members = Members::from([(
        "tasks".to_owned(),
        vec![BTreeMap::from([
            ("checked".to_owned(), slot("done", ValueType::Boolean)),
            ("due".to_owned(), slot("due", ValueType::Date)),
        ])],
    )]);
    let stored = BTreeMap::from([
        (there("e1", "done"), json!(false)),
        (there("e1", "due"), json!("1970-01-02")),
    ]);
    assert_eq!(
        ran(&members, &stored),
        Some(json!({ "type": "float", "value": 24.0 }))
    );
}
#[test]
fn a_list_is_read_whole_and_never_written_whole() {
    let automation = progress_of_tasks();
    let mut members = task_members(&["e1"]);
    members.get_mut("tasks").unwrap()[0].remove("label");
    let failed = run_with(
        &automation,
        &BTreeMap::new(),
        &BTreeMap::new(),
        &members,
        &Fired::Schedule,
        0,
    )
    .unwrap_err();
    assert_eq!(failed.problems[0].part, Part::Context(1));
    let too_many = task_members(&vec!["e"; MAX_MEMBERS + 1]);
    assert!(
        run_with(
            &automation,
            &BTreeMap::new(),
            &BTreeMap::new(),
            &too_many,
            &Fired::Schedule,
            0
        )
        .is_err()
    );

    let mut scheduled = progress_of_tasks();
    scheduled.when =
        vec![serde_json::from_value(json!({ "kind": "schedule", "every_minutes": 5 })).unwrap()];
    assert!(
        analyze(&scheduled).unwrap_err()[0]
            .message
            .contains("a schedule can use only")
    );

    for handle in ["tasks", "tasks.checked"] {
        let mut writes = progress_of_tasks();
        writes.then = vec![Action::Set {
            handle: handle.into(),
            value: "true".into(),
        }];
        let problems = analyze(&writes).unwrap_err();
        assert!(
            problems[0].message.contains("does not name as one value"),
            "{problems:?}"
        );
    }
}
#[test]
fn native_list_work_is_charged_by_the_lists_length() {
    let list = |count: i64| {
        (
            json!((0..count).rev().collect::<Vec<_>>()),
            dsl::Type::list(Some(dsl::Type::Integer)),
        )
    };
    let names = ["a", "b", "big"];
    let evaluate = |expression: &str| {
        let ast = engine::compile(&engine::Bindings::names(names), expression).unwrap();
        let mut values = engine::Bindings::values(
            names.map(|name| {
                let (value, ty) = list(if name == "big" { 5_000 } else { 1_000 });
                (name.to_owned(), value, ty)
            }),
            0,
            &Value::Null,
            (Value::Null, dsl::Type::Any),
        )
        .unwrap();
        let started = std::time::Instant::now();
        let given = engine::run_budget(|| engine::evaluate(&mut values, &ast));
        assert!(
            started.elapsed() < std::time::Duration::from_secs(5),
            "{expression}"
        );
        given
    };
    for expression in [
        "a.map(|x| b.sort().count())",
        "a.sort_by(|x| b.sort().count())",
        "a.sum(|x| b.sort().count())",
        "a.percentile(50, |x| b.sort().count())",
        "a.map(|x| b.unique().count())",
        "a.map(|x| b.reverse().count())",
        "a.map(|x| b.skip(999).count())",
        "a.take(25).map(|x| big.take(1).count())",
        "a.take(25).map(|x| big.max())",
        "a.map(|x| b.take(999).append(x).count())",
        "a.map(|x| b.take(500).append_all(b.take(499)).count())",
        "a.map(|x| b.map(|y| \"\").join(\"\").len())",
    ] {
        let failed = evaluate(expression).unwrap_err();
        assert!(
            failed.contains("too many operations"),
            "{expression}: {failed}"
        );
    }
    assert_eq!(
        evaluate("a.take(10).map(|x| big.take(1).count()).count()"),
        Ok(json!(10))
    );
    assert_eq!(evaluate("big.max()"), Ok(json!(4_999)));
    let failed = evaluate("big.sort().count()").unwrap_err();
    assert!(failed.contains("Size of array"), "{failed}");
    assert_eq!(evaluate("b.sort().first()"), Ok(json!(0)));
    for expression in [
        "b.append(1)",
        "big.append(1)",
        "b.append_all([1])",
        "[1].append_all(big)",
    ] {
        let failed = evaluate(expression).unwrap_err();
        assert!(failed.contains("Size of array"), "{expression}: {failed}");
    }
    assert_eq!(evaluate("b.take(999).append(7).last()"), Ok(json!(7)));
    let started = std::time::Instant::now();
    assert_eq!(
        evaluate("a.map(|x| [].append(x, x, x, x).count()).sum()"),
        Ok(json!(4_000))
    );
    assert!(started.elapsed() < std::time::Duration::from_secs(1));
}
#[test]
fn a_run_takes_at_most_its_budget_of_operations() {
    let mut automation = close_open_tasks();
    automation.context.insert(
        "tags".into(),
        serde_json::from_value(
            json!({ "kind": "property", "name": "Tags", "type": "list", "item_type": "string" }),
        )
        .unwrap(),
    );
    automation.then = vec![
        serde_json::from_value(json!({
            "kind": "for_each",
            "list": "tasks",
            "item": "task",
            "then": [{
                "kind": "set",
                "handle": "task.checked",
                "value": "tags.reduce(|n, t| n + t.len(), 0) > 0"
            }]
        }))
        .unwrap(),
    ];
    assert!(analyze(&automation).is_ok());
    let tags: Vec<String> = (0..400).map(|n| format!("tag {n}")).collect();
    let stored = BTreeMap::from([
        (
            here("Tags"),
            json!({ "type": "list", "item_type": "string", "value": tags }),
        ),
        (here("Reset"), json!({ "type": "boolean", "value": true })),
    ]);
    let documents: Vec<String> = (0..MAX_MEMBERS).map(|n| format!("e{n}")).collect();
    let documents: Vec<&str> = documents.iter().map(String::as_str).collect();
    let started = std::time::Instant::now();
    let failed = run_with(
        &automation,
        &stored,
        &BTreeMap::new(),
        &task_members(&documents),
        &Fired::Schedule,
        0,
    )
    .unwrap_err();
    assert!(
        failed
            .to_string()
            .contains("the run takes too many operations"),
        "{failed}"
    );
    assert!(started.elapsed() < std::time::Duration::from_secs(10));
    let mut nested = automation.clone();
    nested.conditions = vec!["tags.all(|x| log.all(|y| y != x))".into()];
    let stored = {
        let mut stored = stored;
        stored.insert(
            here("Log"),
            json!({ "type": "list", "item_type": "string", "value": (0..400).map(|n| format!("log {n}")).collect::<Vec<_>>() }),
        );
        stored
    };
    let failed = run_with(
        &nested,
        &stored,
        &BTreeMap::new(),
        &Members::new(),
        &Fired::Schedule,
        0,
    )
    .unwrap_err();
    assert_eq!(failed.problems[0].part, Part::Condition(0));
    assert!(
        failed
            .to_string()
            .contains("the expression takes too many operations"),
        "{failed}"
    );
    assert!(matches!(
        run_with(
            &automation,
            &stored,
            &BTreeMap::new(),
            &task_members(&["e1", "e2"]),
            &Fired::Schedule,
            0
        ),
        Ok(Outcome::Ran { .. })
    ));
}
#[test]
fn a_for_each_writing_what_another_watches_is_named_by_its_write() {
    let problems = conflicts(
        "a2",
        &close_open_tasks(),
        &[("a1".to_owned(), progress_of_tasks())],
    );
    assert_eq!(problems.len(), 1, "{problems:?}");
    assert_eq!(
        problems[0].message,
        "writes 'task.checked' in each item, which “Progress” watches: one automation would run another"
    );
}
#[test]
fn a_list_overlaps_each_of_its_entries() {
    let mut entry_writer = entry_done();
    entry_writer.when = vec![Trigger::Changed {
        handle: "count".into(),
    }];
    entry_writer.conditions.clear();
    entry_writer.then = vec![Action::Set {
        handle: "task.checked".into(),
        value: "true".into(),
    }];
    let problems = conflicts(
        "a2",
        &progress_of_tasks(),
        &[("a1".to_owned(), entry_writer)],
    );
    assert_eq!(problems.len(), 1, "{problems:?}");
    assert_eq!(problems[0].part, Part::Trigger(0));
}
fn close_open_tasks() -> Automation {
    let mut automation = progress_of_tasks();
    automation.name = "Close open tasks".into();
    automation.context.insert(
        "reset".into(),
        serde_json::from_value(json!({ "kind": "property", "name": "Reset", "type": "boolean" }))
            .unwrap(),
    );
    automation.context.insert(
        "log".into(),
        serde_json::from_value(
            json!({ "kind": "property", "name": "Log", "type": "list", "item_type": "string" }),
        )
        .unwrap(),
    );
    automation.when = vec![Trigger::Changed {
        handle: "reset".into(),
    }];
    automation.conditions = vec!["reset".into()];
    automation.then = vec![
        serde_json::from_value(json!({
            "kind": "for_each",
            "list": "tasks.filter(|t| !t.checked)",
            "item": "task",
            "then": [
                { "kind": "set", "handle": "task.checked", "value": "true" },
                { "kind": "append", "handle": "log", "value": "task.label + \" closed\"" }
            ]
        }))
        .unwrap(),
    ];
    automation
}
#[test]
fn for_each_writes_in_each_item_it_keeps() {
    let automation = close_open_tasks();
    let analysis = analyze(&automation).unwrap();
    assert!(analysis.writes.contains(&Location {
        list: Some("b1".into()),
        ..here("done")
    }));
    assert!(analysis.writes.contains(&here("Log")));
    assert!(
        listing(&automation)
            .contains("for task in tasks.filter(|t| !t.checked) {\n        task.checked = true;\n")
    );

    let members = task_members(&["e1", "e2", "e3"]);
    let stored = BTreeMap::from([
        (there("e1", "done"), json!(true)),
        (there("e2", "done"), json!(false)),
        (there("e1", "title"), json!("Plan")),
        (there("e2", "title"), json!("Build")),
        (there("e3", "title"), json!("Ship")),
        (here("Reset"), json!({ "type": "boolean", "value": true })),
    ]);
    let Outcome::Ran { writes } = run_with(
        &automation,
        &stored,
        &BTreeMap::new(),
        &members,
        &Fired::Schedule,
        0,
    )
    .unwrap() else {
        panic!("did not run");
    };
    let written: Vec<(Option<&str>, &str, Option<&Value>)> = writes
        .iter()
        .map(|write| {
            (
                write.document.as_deref(),
                write.property.as_str(),
                write.value.as_ref(),
            )
        })
        .collect();
    assert_eq!(
        written,
        [
            (
                Some("e2"),
                "done",
                Some(&json!({ "type": "boolean", "value": true }))
            ),
            (
                None,
                "Log",
                Some(&json!({
                    "type": "list",
                    "item_type": "string",
                    "value": ["Build closed", "Ship closed"]
                }))
            ),
            (
                Some("e3"),
                "done",
                Some(&json!({ "type": "boolean", "value": true }))
            ),
        ]
    );
    let all_done = task_members(&["e1"]);
    let Outcome::Ran { writes } = run_with(
        &automation,
        &stored,
        &BTreeMap::new(),
        &all_done,
        &Fired::Schedule,
        0,
    )
    .unwrap() else {
        panic!("did not run");
    };
    assert!(writes.is_empty());
}
#[test]
fn a_for_each_goes_through_a_list_and_writes_its_items() {
    let with = |change: &dyn Fn(&mut Value)| {
        let mut each = serde_json::to_value(&close_open_tasks().then[0]).unwrap();
        change(&mut each);
        let mut automation = close_open_tasks();
        automation.then = vec![serde_json::from_value(each).unwrap()];
        analyze(&automation)
            .err()
            .map(|problems| problems[0].message.clone())
    };
    assert_eq!(with(&|_| {}), None);
    assert!(
        with(&|each| each["list"] = json!("tasks.map(|t| t)"))
            .unwrap()
            .contains("no list of this automation or what filter keeps of one")
    );
    assert!(
        with(&|each| each["list"] = json!("log"))
            .unwrap()
            .contains("no list")
    );
    assert!(
        with(&|each| each["list"] = json!("filter(tasks, |t| !t.checked)"))
            .unwrap()
            .contains("no list")
    );
    assert!(
        with(&|each| each["item"] = json!(" task "))
            .unwrap()
            .contains("no name for the item")
    );
    assert!(
        with(&|each| each["item"] = json!("reset"))
            .unwrap()
            .contains("call the item something else")
    );
    assert_eq!(
        with(&|each| each["then"][0]["handle"] = json!("task.nope")).unwrap(),
        "in each item, 'task.nope' is neither a field of 'task' nor one value of this automation"
    );
    assert_eq!(
        with(&|each| each["then"][0]["value"] = json!("task.label")).unwrap(),
        "in each item, This gives text; a boolean is needed"
    );
    assert!(
        with(&|each| each["then"][0] =
            json!({ "kind": "for_each", "list": "tasks", "item": "x", "then": [] }))
        .unwrap()
        .contains("one cannot hold another")
    );
    assert_eq!(
        with(&|each| each["then"] = json!([])).unwrap(),
        "writes nothing in each item"
    );
    let mut itself = close_open_tasks();
    itself.when = vec![Trigger::Changed {
        handle: "tasks.checked".into(),
    }];
    assert!(conflicts("a1", &itself, &[]).is_empty());
}
#[test]
fn an_object_variable_is_read_by_field_and_written_by_path() {
    let automation = entry_done();
    let analysis = analyze(&automation).unwrap();
    assert_eq!(analysis.watches, [there("e1", "done")].into());
    assert_eq!(
        analysis.writes,
        [there("e1", "title"), here("Ticked")].into()
    );
    assert_eq!(
        automation.env()["task"],
        dsl::Type::Record {
            fields: [
                ("checked".to_owned(), dsl::Type::Boolean),
                ("label".to_owned(), dsl::Type::String),
            ]
            .into()
        }
    );
    let stored = BTreeMap::from([
        (
            there("e1", "done"),
            json!({ "type": "boolean", "value": true }),
        ),
        (there("e1", "title"), json!("Write spec")),
    ]);
    let fired = Fired::Changed {
        handle: "task.checked".into(),
    };
    assert_eq!(
        run(
            &automation,
            &stored,
            &BTreeMap::new(),
            &fired,
            NOON_2026_12_03
        )
        .unwrap(),
        Outcome::Ran {
            writes: vec![
                Write {
                    document: None,
                    block: None,
                    property: "Ticked".into(),
                    value: Some(json!({ "type": "integer", "value": 1 })),
                    append_entry: false,
                    replace_checklist: false,
                    replace_table: false,
                    append_comment: false,
                    set_poll_closed: false,
                    append_recurring_task: false,
                },
                Write {
                    document: Some("e1".into()),
                    block: None,
                    property: "title".into(),
                    value: Some(json!("Write spec (done)")),
                    append_entry: false,
                    replace_checklist: false,
                    replace_table: false,
                    append_comment: false,
                    set_poll_closed: false,
                    append_recurring_task: false,
                },
            ]
        }
    );
    let mut whole = automation;
    whole.when = vec![Trigger::Changed {
        handle: "task".into(),
    }];
    assert!(conflicts("a1", &whole, &[]).is_empty());
    whole.then.truncate(1);
    assert!(conflicts("a1", &whole, &[]).is_empty());
    assert_eq!(
        analyze(&whole).unwrap().watches,
        [there("e1", "done"), there("e1", "title")].into()
    );
    whole.then = vec![Action::Set {
        handle: "task".into(),
        value: "1".into(),
    }];
    assert_eq!(analyze(&whole).unwrap_err()[0].part, Part::Action(0));
    whole.then = vec![Action::Set {
        handle: "task.missing".into(),
        value: "1".into(),
    }];
    assert_eq!(analyze(&whole).unwrap_err()[0].part, Part::Action(0));
}
#[test]
fn expressions_read_the_value_before_the_change() {
    let automation = automation(json!({
        "name": "Note the step",
        "context": {
            "status": { "kind": "property", "name": "Status", "type": "string" },
            "note": { "kind": "property", "name": "Note", "type": "string" },
            "task": { "kind": "object", "fields": {
                "checked": { "name": "done", "document": "e1", "type": "boolean" }
            } }
        },
        "when": [{ "kind": "changed", "handle": "status" }],
        "if": ["old.status != status && old.status == \"Draft\" && old.task.checked == task.checked"],
        "then": [{ "kind": "set", "handle": "note", "value": "old.status + \" → \" + status + old.note" }]
    }));
    assert!(analyze(&automation).is_ok());
    let stored = BTreeMap::from([(here("Status"), json!("Ready"))]);
    let fired = Fired::Changed {
        handle: "status".into(),
    };
    let previous = BTreeMap::from([(here("Status"), Some(json!("Draft")))]);
    assert_eq!(
        run(&automation, &stored, &previous, &fired, NOON_2026_12_03).unwrap(),
        Outcome::Ran {
            writes: vec![Write {
                document: None,
                block: None,
                property: "Note".into(),
                value: Some(json!({ "type": "string", "value": "Draft → Ready" })),
                append_entry: false,
                replace_checklist: false,
                replace_table: false,
                append_comment: false,
                set_poll_closed: false,
                append_recurring_task: false,
            }]
        }
    );
    let created = BTreeMap::from([(here("Status"), None)]);
    assert_eq!(
        run(&automation, &stored, &created, &fired, NOON_2026_12_03).unwrap(),
        Outcome::Skipped { condition: 0 }
    );
    assert_eq!(
        run(
            &automation,
            &stored,
            &BTreeMap::new(),
            &fired,
            NOON_2026_12_03
        )
        .unwrap(),
        Outcome::Skipped { condition: 0 }
    );
    let mut wrong = automation;
    wrong.conditions = vec!["old.status > 3".into()];
    assert_eq!(analyze(&wrong).unwrap_err()[0].part, Part::Condition(0));
    wrong.conditions = vec!["old.missing == 1".into()];
    assert!(analyze(&wrong).is_err());
}
#[test]
fn a_missing_yes_or_no_is_no() {
    let mut automation = entry_done();
    automation.conditions =
        vec!["!task.checked && (task.checked || true) && !old.task.checked".into()];
    automation.then.truncate(1);
    let outcome = run(
        &automation,
        &BTreeMap::new(),
        &BTreeMap::new(),
        &Fired::Schedule,
        NOON_2026_12_03,
    )
    .unwrap();
    assert!(matches!(outcome, Outcome::Ran { .. }));
}
#[test]
fn a_list_and_a_dictionary_fire_on_what_they_get_and_lose() {
    let automation = automation(json!({
        "name": "Welcome",
        "context": {
            "people": { "kind": "property", "name": "People", "type": "list", "item_type": "string" },
            "meta": { "kind": "property", "name": "Meta", "type": "dict" },
            "note": { "kind": "property", "name": "Note", "type": "string" }
        },
        "when": [
            { "kind": "added", "handle": "people" },
            { "kind": "removed", "handle": "meta" }
        ],
        "then": [{ "kind": "set", "handle": "note", "value": "trigger.kind + \": \" + trigger.added.len() + \"/\" + trigger.removed.len()" }]
    }));
    assert!(analyze(&automation).is_ok());
    let list = |items: Value| json!({ "type": "list", "item_type": "string", "value": items });
    let stored = BTreeMap::from([
        (here("People"), list(json!(["ann", "bob", "bob"]))),
        (
            here("Meta"),
            json!({ "type": "dict", "value": { "stage": "beta" } }),
        ),
    ]);
    let people = BTreeMap::from([(here("People"), Some(list(json!(["bob"]))))]);
    assert_eq!(
        fired(&automation, &stored, &people),
        Some(Fired::Added {
            handle: "people".into(),
            items: vec![json!("ann"), json!("bob")],
        })
    );
    for before in [
        json!(["bob", "ann", "bob"]),
        json!(["ann", "bob", "bob", "cid"]),
    ] {
        let previous = BTreeMap::from([(here("People"), Some(list(before)))]);
        assert_eq!(fired(&automation, &stored, &previous), None);
    }
    let created = BTreeMap::from([(here("People"), None)]);
    assert!(matches!(
        fired(&automation, &stored, &created),
        Some(Fired::Added { items, .. }) if items.len() == 3
    ));
    let meta = |value: Value| {
        BTreeMap::from([(
            here("Meta"),
            Some(json!({ "type": "dict", "value": value })),
        )])
    };
    let key_gone = fired(
        &automation,
        &stored,
        &meta(json!({ "stage": "alpha", "owner": "ann" })),
    );
    assert_eq!(
        key_gone,
        Some(Fired::Removed {
            handle: "meta".into(),
            items: vec![json!("owner")],
        })
    );
    assert_eq!(
        fired(&automation, &stored, &meta(json!({ "stage": "alpha" }))),
        None
    );
    let other = BTreeMap::from([(here("Note"), None)]);
    assert_eq!(fired(&automation, &stored, &other), None);

    let ran = run(
        &automation,
        &stored,
        &people,
        &key_gone.unwrap(),
        NOON_2026_12_03,
    )
    .unwrap();
    assert!(matches!(ran, Outcome::Ran { writes } if writes[0].value
        == Some(json!({ "type": "string", "value": "removed: 0/1" }))));
    let mut wrong = automation;
    wrong.when = vec![Trigger::Added {
        handle: "note".into(),
    }];
    assert_eq!(analyze(&wrong).unwrap_err()[0].part, Part::Trigger(0));
}
#[test]
fn dates_are_times_with_durations_between_them() {
    let automation = automation(json!({
        "name": "Follow up",
        "context": {
            "due": { "kind": "property", "name": "Due", "type": "date" },
            "next": { "kind": "property", "name": "Next", "type": "date" },
            "note": { "kind": "property", "name": "Note", "type": "string" },
            "late": { "kind": "property", "name": "Late", "type": "float" }
        },
        "when": [{ "kind": "changed", "handle": "due" }],
        "if": [
            "due.before(today) && due < \"2026-12-31\" && time.since(due) > 36 * time.hour",
            "time.now().equal(now) && today.add(12 * time.hour).equal(now)"
        ],
        "then": [
            { "kind": "set", "handle": "next", "value": "due.add(time.week).add(90 * time.minute)" },
            { "kind": "set", "handle": "note", "value": "due.format(\"Mon Jan 2, 2006\") + \" / \" + now" },
            { "kind": "set", "handle": "late", "value": "now.sub(due).hours()" }
        ]
    }));
    assert_eq!(analyze(&automation), analyze(&automation));
    assert!(analyze(&automation).is_ok(), "{:?}", analyze(&automation));
    let stored = BTreeMap::from([
        (
            here("Due"),
            json!({ "type": "date", "value": "2026-12-01" }),
        ),
        (
            here("Next"),
            json!({ "type": "date", "value": "2026-01-01" }),
        ),
    ]);
    let fired = Fired::Changed {
        handle: "due".into(),
    };
    let Outcome::Ran { writes } = run(
        &automation,
        &stored,
        &BTreeMap::new(),
        &fired,
        NOON_2026_12_03,
    )
    .unwrap() else {
        panic!("ran");
    };
    assert_eq!(
        writes
            .iter()
            .map(|write| write.value.clone())
            .collect::<Vec<_>>(),
        [
            Some(json!({ "type": "date", "value": "2026-12-08" })),
            Some(json!({ "type": "string", "value": "Tue Dec 1, 2026 / 2026-12-03T12:00:00Z" })),
            Some(json!({ "type": "float", "value": 60.0 })),
        ]
    );
    let mut wrong = automation;
    wrong.then = vec![Action::Set {
        handle: "late".into(),
        value: "now.sub(due)".into(),
    }];
    assert_eq!(analyze(&wrong).unwrap_err()[0].part, Part::Action(0));
    wrong.then = vec![Action::Set {
        handle: "late".into(),
        value: "today + 3".into(),
    }];
    assert!(analyze(&wrong).is_err());
}
#[test]
fn a_schedule_uses_only_its_own_documents_values() {
    let mut automation = row_done();
    automation.when.push(Trigger::Schedule(Schedule::every(5)));
    let problems = analyze(&automation).unwrap_err();
    assert_eq!(
        problems
            .iter()
            .map(|problem| problem.part)
            .collect::<Vec<_>>(),
        [Part::Trigger(1)]
    );
}
#[test]
fn the_editors_source_is_kept_and_read_by_nothing_else() {
    let automation = row_done();
    let stored = serde_json::to_value(&automation).unwrap();
    assert_eq!(stored["context"]["status"]["source"]["kind"], json!("cell"));
    assert_eq!(parse(&stored).unwrap(), automation);
    let mut without = automation.clone();
    if let Some(Handle::Property { source, .. }) = without.context.get_mut("status") {
        *source = None;
    }
    assert_eq!(analyze(&without).unwrap(), analyze(&automation).unwrap());
}
#[test]
fn a_reserved_word_is_no_name() {
    for name in ["default", "match", "null", "is", "new", "module", "now"] {
        let automation = automation(json!({
            "name": "x",
            "context": { name: { "kind": "property", "name": "A" } },
            "when": [{ "kind": "schedule", "every_minutes": 1 }],
            "then": [{ "kind": "set", "handle": name, "value": "1" }]
        }));
        let problems = analyze(&automation).unwrap_err();
        assert_eq!(problems[0].part, Part::Context(0), "{name}");
    }
}
#[test]
fn an_unknown_trigger_or_action_is_not_understood() {
    assert!(
        parse(&json!({
            "name": "Later",
            "when": [{ "kind": "webhook" }],
            "then": []
        }))
        .is_err()
    );
}
fn ran(automation: &Automation, progress: i64) -> Result<Outcome, Failure> {
    run(
        automation,
        &stored(progress, "Doing"),
        &BTreeMap::new(),
        &Fired::Schedule,
        NOON_2026_12_03,
    )
}
#[test]
fn a_condition_is_any_value_and_one_that_fails_fails_the_run() {
    let mut automation = mark_done();
    automation.conditions = vec!["progress".to_owned()];
    assert!(analyze(&automation).is_ok());
    assert!(matches!(ran(&automation, 100), Ok(Outcome::Ran { .. })));
    assert_eq!(ran(&automation, 0), Ok(Outcome::Skipped { condition: 0 }));
    for (condition, holds) in [
        ("time.hour", true),
        ("time.duration(\"0s\")", false),
        ("time", true),
    ] {
        automation.conditions = vec![condition.to_owned()];
        assert!(analyze(&automation).is_ok(), "{condition}");
        let outcome = ran(&automation, 100).unwrap();
        assert_eq!(
            matches!(outcome, Outcome::Ran { .. }),
            holds,
            "{condition}: {outcome:?}"
        );
    }
    for failing in ["progress / 0 > 1", "0.0 / 0.0"] {
        automation.conditions = vec![failing.to_owned()];
        let failure = ran(&automation, 100).unwrap_err();
        assert_eq!(failure.problems[0].part, Part::Condition(0), "{failing}");
    }
    automation.conditions = vec!["!status || progress / 0 > 1".to_owned()];
    let failure = ran(&automation, 100).unwrap_err();
    assert!(
        failure.problems[0]
            .message
            .ends_with("(line 1, position 21)"),
        "{failure:?}"
    );
}
#[test]
fn a_refusal_on_saving_names_its_place_as_written() {
    let mut automation = mark_done();
    automation.conditions = vec!["!status || nope".to_owned()];
    let problems = analyze(&automation).unwrap_err();
    assert_eq!(problems[0].part, Part::Condition(0));
    assert!(
        problems[0].message.ends_with("(line 1, position 12)"),
        "{problems:?}"
    );
}
#[test]
fn a_condition_the_checker_cannot_read_is_read_by_its_value() {
    let mut automation = mark_done();
    automation.conditions = vec!["progress % 2".to_owned()];
    assert!(analyze(&automation).is_ok());
    assert!(matches!(ran(&automation, 101), Ok(Outcome::Ran { .. })));
    assert_eq!(ran(&automation, 100), Ok(Outcome::Skipped { condition: 0 }));
    automation.conditions = vec!["`${progress % 2}`".to_owned()];
    assert!(matches!(ran(&automation, 100), Ok(Outcome::Ran { .. })));
}
#[test]
fn the_listing_reads_as_one_script() {
    assert_eq!(
        listing(&mark_done()),
        "// Mark done when complete\n\
         // WHEN progress changes (on the device that changes it, offline too)\n\
         // WHEN every 60 minutes (on the server)\n\
         let log = property(\"Log\");\n\
         let progress = property(\"Progress\");\n\
         let status = property(\"Status\");\n\
         if (progress >= 100) && (status != \"Done\") {\n    \
         status = \"Done\";\n    \
         log.push(today);\n    \
         log.push(`done at ${progress}%`);\n\
         }\n"
    );
}
fn field(block: &str, name: &str) -> Location {
    Location::field(block.to_owned(), name.to_owned())
}
fn page_entry_done() -> Automation {
    automation(json!({
        "name": "Count ticks",
        "context": {
            "task": {
                "kind": "object",
                "fields": {
                    "checked": { "name": "checked", "block": "e1", "type": "boolean" },
                    "label": { "name": "label", "block": "e1", "type": "string" }
                }
            },
            "count": { "kind": "property", "name": "Ticked", "type": "integer" }
        },
        "when": [{ "kind": "changed", "handle": "task.checked" }],
        "if": ["task.checked"],
        "then": [
            { "kind": "set", "handle": "count", "value": "(count ?? 0) + 1" },
            { "kind": "set", "handle": "task.label", "value": "task.label + \" (done)\"" }
        ]
    }))
}
fn page_tasks() -> Automation {
    automation(json!({
        "name": "Progress",
        "context": {
            "tasks": {
                "kind": "list",
                "block": "c1",
                "in_page": true,
                "fields": {
                    "checked": { "name": "checked", "type": "boolean" },
                    "label": { "name": "label", "type": "string" }
                }
            },
            "progress": { "kind": "property", "name": "Progress", "type": "integer" }
        },
        "when": [{ "kind": "changed", "handle": "tasks" }],
        "then": [{
            "kind": "set",
            "handle": "progress",
            "value": "tasks.count(|t| t.checked) * 100 / max(tasks.count(), 1)"
        }]
    }))
}
fn entries(list: &str, ids: &[&str]) -> Members {
    let slot = |block: &str, name: &str, value_type: ValueType| Slot {
        name: name.to_owned(),
        document: None,
        block: Some(block.to_owned()),
        value_type: Some(value_type),
        item_type: None,
        path: Vec::new(),
        typed: false,
    };
    Members::from([(
        list.to_owned(),
        ids.iter()
            .map(|id| {
                BTreeMap::from([
                    (
                        "checked".to_owned(),
                        slot(id, "checked", ValueType::Boolean),
                    ),
                    ("label".to_owned(), slot(id, "label", ValueType::String)),
                ])
            })
            .collect(),
    )])
}
fn entry_fields() -> BTreeMap<Location, Value> {
    BTreeMap::from([
        (field("e1", "checked"), json!(true)),
        (field("e1", "label"), json!("Plan")),
        (field("e1", "indent"), json!(0)),
        (field("e2", "checked"), json!(true)),
        (field("e2", "label"), json!("Build")),
        (field("e3", "checked"), json!(false)),
        (field("e3", "label"), json!("Ship")),
    ])
}
#[test]
fn an_entry_of_the_page_is_read_and_written_as_fields_of_its_block() {
    let automation = page_entry_done();
    let analysis = analyze(&automation).unwrap();
    assert_eq!(analysis.watches, [field("e1", "checked")].into());
    assert_eq!(
        analysis.writes,
        [field("e1", "label"), here("Ticked")].into()
    );
    assert_eq!(analysis.blocks, ["e1".to_owned()].into());
    assert!(analysis.documents.is_empty());
    assert!(!automation.uses_other_documents());
    assert!(listing(&automation).contains("checked: field(\"e1\", \"checked\")"));

    let stored = entry_fields();
    let previous = BTreeMap::from([(field("e1", "checked"), Some(json!(false)))]);
    let fired_by = fired(&automation, &stored, &previous).unwrap();
    for other in [field("e2", "checked"), here("checked")] {
        let previous = BTreeMap::from([(other, Some(json!(false)))]);
        assert_eq!(fired(&automation, &stored, &previous), None);
    }
    assert_eq!(
        run(&automation, &stored, &previous, &fired_by, NOON_2026_12_03).unwrap(),
        Outcome::Ran {
            writes: vec![
                Write {
                    document: None,
                    block: None,
                    property: "Ticked".into(),
                    value: Some(json!({ "type": "integer", "value": 1 })),
                    append_entry: false,
                    replace_checklist: false,
                    replace_table: false,
                    append_comment: false,
                    set_poll_closed: false,
                    append_recurring_task: false,
                },
                Write {
                    document: None,
                    block: Some("e1".into()),
                    property: "label".into(),
                    value: Some(json!("Plan (done)")),
                    append_entry: false,
                    replace_checklist: false,
                    replace_table: false,
                    append_comment: false,
                    set_poll_closed: false,
                    append_recurring_task: false,
                },
            ]
        }
    );
    let write: Write =
        serde_json::from_value(json!({ "block": "e1", "property": "checked", "value": true }))
            .unwrap();
    assert_eq!(write.block.as_deref(), Some("e1"));
}
#[test]
fn a_write_to_a_blocks_field_keeps_its_kind() {
    let with = |value: &str, slot: Value| {
        automation(json!({
            "name": "Write",
            "context": {
                "flag": { "kind": "property", "name": "Flag" },
                "target": slot,
                "note": { "kind": "property", "name": "Note" }
            },
            "when": [{ "kind": "changed", "handle": "flag" }],
            "then": [
                { "kind": "set", "handle": "note", "value": "\"written\"" },
                { "kind": "set", "handle": "target", "value": value }
            ]
        }))
    };
    let untyped = json!({ "kind": "property", "name": "checked", "block": "e1" });
    let fired_by = Fired::Changed {
        handle: "flag".into(),
    };
    let fails = |automation: &Automation, stored: &BTreeMap<Location, Value>| {
        run(automation, stored, &BTreeMap::new(), &fired_by, 0)
            .unwrap_err()
            .to_string()
    };
    let stored = entry_fields();
    assert!(fails(&with("()", untyped.clone()), &stored).contains("() cannot remove"));
    let wrong = fails(&with("\"yes\"", untyped.clone()), &stored);
    assert!(wrong.contains("holds a boolean"), "{wrong}");
    let typed = json!({ "kind": "property", "name": "indent", "block": "e1", "type": "integer" });
    let text = BTreeMap::from([(here("Flag"), json!("x"))]);
    let wrong = fails(&with("flag", typed.clone()), &text);
    assert!(wrong.contains("holds a whole number"), "{wrong}");
    let Outcome::Ran { writes } =
        run(&with("3", typed), &stored, &BTreeMap::new(), &fired_by, 0).unwrap()
    else {
        panic!("did not run");
    };
    assert_eq!(
        writes[1],
        Write {
            document: None,
            block: Some("e1".into()),
            property: "indent".into(),
            value: Some(json!(3)),
            append_entry: false,
            replace_checklist: false,
            replace_table: false,
            append_comment: false,
            set_poll_closed: false,
            append_recurring_task: false,
        }
    );
    let mut adds = with("true", untyped);
    adds.then[1] = Action::Append {
        handle: "target".into(),
        value: "true".into(),
    };
    let problems = analyze(&adds).unwrap_err();
    assert_eq!(problems[0].part, Part::Action(1));
    assert!(problems[0].message.contains("a field of a block"));
    let mut each = page_tasks();
    each.when = vec![Trigger::Changed {
        handle: "progress".into(),
    }];
    each.then = vec![
        serde_json::from_value(json!({
            "kind": "for_each", "list": "tasks", "item": "task",
            "then": [{ "kind": "append", "handle": "task.label", "value": "\"!\"" }]
        }))
        .unwrap(),
    ];
    assert!(
        analyze(&each).unwrap_err()[0]
            .message
            .contains("a field of a block")
    );
}
#[test]
fn a_blocks_field_is_named_by_its_block_alone() {
    let refused = |handle: Value| {
        let automation = automation(json!({
            "name": "x",
            "context": { "a": handle, "flag": { "kind": "property", "name": "Flag" } },
            "when": [{ "kind": "changed", "handle": "flag" }],
            "then": [{ "kind": "set", "handle": "flag", "value": "1" }]
        }));
        analyze(&automation)
            .err()
            .map(|problems| (problems[0].part, problems[0].message.clone()))
    };
    assert_eq!(
        refused(json!({ "kind": "property", "name": "checked", "block": "e1" })),
        None
    );
    for (handle, says) in [
        (
            json!({ "kind": "property", "name": "checked", "block": "e1", "document": "d1" }),
            "a block and a document",
        ),
        (
            json!({ "kind": "property", "name": "checked", "block": "  " }),
            "a block with no id",
        ),
        (
            json!({ "kind": "property", "name": "label", "block": "e1", "path": ["x"] }),
            "holds no dictionary",
        ),
        (
            json!({ "kind": "object", "fields": { "x": { "name": "page", "block": "e1" } } }),
            "'page' is no field",
        ),
        (
            json!({ "kind": "list", "block": "c1", "in_page": true, "fields": {
                "x": { "name": "checked", "block": "e1" } } }),
            "each item is its own",
        ),
        (
            json!({ "kind": "list", "block": "c1", "in_page": true, "fields": {
                "x": { "name": "label", "path": ["a"] } } }),
            "holds no dictionary",
        ),
    ] {
        let (part, message) = refused(handle.clone()).expect("refused");
        assert_eq!(part, Part::Context(0), "{handle}");
        assert!(message.contains(says), "{handle}: {message}");
    }
    for reserved in BLOCK_KEYS {
        let (_, message) = refused(json!({ "kind": "property", "name": reserved, "block": "e1" }))
            .expect("refused");
        assert!(message.contains("no field of a block"), "{message}");
    }
}
#[test]
fn a_checklist_of_the_page_fires_on_what_it_reads() {
    let whole = page_tasks();
    let analysis = analyze(&whole).unwrap();
    assert!(!whole.uses_other_documents());
    assert!(analysis.runs_offline);
    let mut ticks = page_tasks();
    ticks.when = vec![Trigger::Changed {
        handle: "tasks.checked".into(),
    }];
    let mut entry = page_entry_done();
    entry.when = vec![Trigger::Changed {
        handle: "task".into(),
    }];
    let stored = entry_fields();
    let fires = |automation: &Automation,
                 previous: &[(Location, Option<Value>)],
                 now: &[&str],
                 was: &[&str],
                 stored: &BTreeMap<Location, Value>| {
        fired_in(
            automation,
            stored,
            &previous.iter().cloned().collect(),
            &entries("tasks", now),
            &entries("tasks", was),
        )
        .is_some()
    };
    let all = ["e1", "e2", "e3"];
    assert!(!fires(&whole, &[], &all, &all, &stored));
    let ticked = [(field("e1", "checked"), Some(json!(false)))];
    assert!(fires(&whole, &ticked, &all, &all, &stored));
    assert!(fires(&ticks, &ticked, &all, &all, &stored));
    assert!(fires(&entry, &ticked, &all, &all, &stored));
    let relabelled = [(field("e1", "label"), Some(json!("Draft")))];
    assert!(fires(&whole, &relabelled, &all, &all, &stored));
    assert!(!fires(&ticks, &relabelled, &all, &all, &stored));
    assert!(fires(&entry, &relabelled, &all, &all, &stored));
    let indented = [(field("e1", "indent"), Some(json!(1)))];
    for automation in [&whole, &ticks, &entry] {
        assert!(!fires(automation, &indented, &all, &all, &stored));
    }
    let added = [(field("e3", "checked"), None), (field("e3", "label"), None)];
    assert!(fires(&whole, &added, &all, &["e1", "e2"], &stored));
    assert!(fires(&ticks, &added, &all, &["e1", "e2"], &stored));
    let mut without_e1 = stored.clone();
    without_e1.retain(|location, _| location.block.as_deref() != Some("e1"));
    let removed = [
        (field("e1", "checked"), Some(json!(true))),
        (field("e1", "label"), Some(json!("Plan"))),
        (field("e1", "indent"), Some(json!(0))),
    ];
    let rest = ["e2", "e3"];
    assert!(fires(&whole, &removed, &rest, &all, &without_e1));
    assert!(fires(&ticks, &removed, &rest, &all, &without_e1));
    assert!(fires(&entry, &removed, &rest, &all, &without_e1));
    let reordered = ["e2", "e1", "e3"];
    assert!(fires(&whole, &[], &reordered, &all, &stored));
    assert!(!fires(&ticks, &[], &reordered, &all, &stored));
    let mut unticked = stored.clone();
    unticked.remove(&field("e3", "checked"));
    assert!(!fires(&ticks, &added[1..], &all, &["e1", "e2"], &unticked));
    let fired_by = fired_in(
        &whole,
        &stored,
        &ticked.iter().cloned().collect(),
        &entries("tasks", &all),
        &entries("tasks", &all),
    )
    .unwrap();
    let Outcome::Ran { writes } = run_in(
        &whole,
        &stored,
        &ticked.iter().cloned().collect(),
        &entries("tasks", &all),
        &entries("tasks", &all),
        &fired_by,
        0,
    )
    .unwrap() else {
        panic!("did not run");
    };
    assert_eq!(
        writes[0].value,
        Some(json!({ "type": "integer", "value": 66 }))
    );
}
fn checklist_note(when: &Value, handle: &str, value: &str) -> Automation {
    automation(json!({
        "name": "Note",
        "context": {
            "tasks": {
                "kind": "list", "block": "c1", "in_page": true,
                "fields": {
                    "checked": { "name": "checked", "type": "boolean" },
                    "label": { "name": "label", "type": "string" }
                }
            },
            "first": { "kind": "property", "name": "checked", "block": "e1", "type": "boolean" },
            "note": { "kind": "property", "name": "Note", "type": "string" },
            "count": { "kind": "property", "name": "Count", "type": "integer" },
            "flag": { "kind": "property", "name": "Flag", "type": "boolean" },
            "labels": { "kind": "property", "name": "Labels", "type": "list", "item_type": "string" }
        },
        "when": [when],
        "then": [{ "kind": "set", "handle": handle, "value": value }]
    }))
}
#[test]
fn a_field_of_another_kind_reads_as_not_there() {
    let changed = json!({ "kind": "changed", "handle": "tasks" });
    let stored = BTreeMap::from([
        (field("e1", "checked"), json!("yes")),
        (field("e1", "label"), json!("Plan")),
        (field("e2", "checked"), json!(true)),
        (field("e2", "label"), json!(7)),
        (
            field("e3", "checked"),
            json!({ "type": "boolean", "value": true }),
        ),
        (field("e3", "label"), json!(["Ship"])),
    ]);
    let members = entries("tasks", &["e1", "e2", "e3"]);
    let written = |handle: &str, value: &str| {
        let automation = checklist_note(&changed, handle, value);
        let Outcome::Ran { writes } = run_in(
            &automation,
            &stored,
            &BTreeMap::new(),
            &members,
            &members,
            &Fired::Changed {
                handle: "tasks".into(),
            },
            0,
        )
        .unwrap() else {
            panic!("did not run");
        };
        writes[0].value.as_ref().unwrap()["value"].clone()
    };
    assert_eq!(written("count", "tasks.count(|t| t.checked)"), json!(1));
    assert_eq!(written("flag", "first"), json!(false));
    assert_eq!(
        written("labels", "tasks.map(|t| t.label)"),
        json!(["Plan", null, null])
    );
    let ticks = checklist_note(
        &json!({ "kind": "changed", "handle": "tasks.checked" }),
        "note",
        "\"x\"",
    );
    let previous = BTreeMap::from([(field("e1", "checked"), Some(json!("no")))]);
    assert!(fired_in(&ticks, &stored, &previous, &members, &members).is_none());
    let previous = BTreeMap::from([(field("e2", "checked"), Some(json!("no")))]);
    assert!(fired_in(&ticks, &stored, &previous, &members, &members).is_some());
}
#[test]
fn a_list_above_the_cap_fails_without_comparing_members() {
    let ids: Vec<String> = (0..=MAX_MEMBERS).map(|n| format!("e{n}")).collect();
    let ids: Vec<&str> = ids.iter().map(String::as_str).collect();
    let stored = BTreeMap::new();
    let none = BTreeMap::new();
    for when in ["added", "removed", "changed"] {
        let automation =
            checklist_note(&json!({ "kind": when, "handle": "tasks" }), "note", "\"x\"");
        let (now, was) = if when == "removed" {
            (entries("tasks", &ids[1..]), entries("tasks", &ids))
        } else {
            (entries("tasks", &ids), entries("tasks", &ids[1..]))
        };
        let fired = fired_in(&automation, &stored, &none, &now, &was).unwrap();
        assert!(
            match &fired {
                Fired::Added { items, .. } | Fired::Removed { items, .. } => items.is_empty(),
                Fired::Changed { .. } => when == "changed",
                Fired::Schedule
                | Fired::Rules { .. }
                | Fired::Plugin { .. }
                | Fired::BlockTrigger { .. } => false,
            },
            "{when}: {fired:?}"
        );
        let failure = run_in(&automation, &stored, &none, &now, &was, &fired, 0).unwrap_err();
        assert!(failure.to_string().contains("more than 1000"), "{failure}");
        assert!(fired_in(&automation, &stored, &none, &now, &now).is_none());
    }
    let below = &ids[..MAX_MEMBERS];
    let automation = checklist_note(
        &json!({ "kind": "added", "handle": "tasks" }),
        "note",
        "\"x\"",
    );
    let fired = fired_in(
        &automation,
        &stored,
        &none,
        &entries("tasks", below),
        &entries("tasks", &below[1..]),
    )
    .unwrap();
    assert!(matches!(&fired, Fired::Added { items, .. } if items.len() == 1));
}
#[test]
fn a_checklist_of_the_page_gets_and_loses_entries() {
    let automation = automation(json!({
        "name": "Welcome",
        "context": {
            "tasks": {
                "kind": "list", "block": "c1", "in_page": true,
                "fields": {
                    "checked": { "name": "checked", "type": "boolean" },
                    "label": { "name": "label", "type": "string" }
                }
            },
            "later": {
                "kind": "list", "block": "c2", "in_page": true,
                "fields": {
                    "checked": { "name": "checked", "type": "boolean" },
                    "label": { "name": "label", "type": "string" }
                }
            },
            "note": { "kind": "property", "name": "Note", "type": "string" }
        },
        "when": [
            { "kind": "added", "handle": "tasks" },
            { "kind": "removed", "handle": "tasks" },
            { "kind": "added", "handle": "later" }
        ],
        "then": [{
            "kind": "set",
            "handle": "note",
            "value": "`${trigger.kind} ${trigger.handle} ${trigger.added.len()}/${trigger.removed.len()} ${(trigger.added + trigger.removed)[0].label}`"
        }]
    }));
    let analysis = analyze(&automation).unwrap();
    let membership = automation.context["tasks"].members_location().unwrap();
    assert_eq!(membership.list.as_deref(), Some("c1"));
    assert!(analysis.watches.contains(&membership));
    let lists = |tasks: &[&str], later: &[&str]| {
        let mut members = entries("tasks", tasks);
        members.extend(entries("later", later));
        members
    };
    let stored = entry_fields();
    let fired_by =
        |previous: BTreeMap<Location, Option<Value>>,
         stored: &BTreeMap<Location, Value>,
         now: Members,
         was: Members| { fired_in(&automation, stored, &previous, &now, &was) };
    let added = fired_by(
        BTreeMap::from([(field("e3", "checked"), None), (field("e3", "label"), None)]),
        &stored,
        lists(&["e1", "e2", "e3"], &[]),
        lists(&["e1", "e2"], &[]),
    )
    .unwrap();
    assert_eq!(
        added,
        Fired::Added {
            handle: "tasks".into(),
            items: vec![json!({ "checked": false, "label": "Ship" })],
        }
    );
    let mut without_e2 = stored.clone();
    without_e2.retain(|location, _| location.block.as_deref() != Some("e2"));
    let previous = BTreeMap::from([
        (field("e2", "checked"), Some(json!(true))),
        (field("e2", "label"), Some(json!("Build"))),
    ]);
    let removed = fired_by(
        previous.clone(),
        &without_e2,
        lists(&["e1", "e3"], &[]),
        lists(&["e1", "e2", "e3"], &[]),
    )
    .unwrap();
    assert_eq!(
        removed,
        Fired::Removed {
            handle: "tasks".into(),
            items: vec![json!({ "checked": true, "label": "Build" })],
        }
    );
    let Outcome::Ran { writes } = run_in(
        &automation,
        &without_e2,
        &previous,
        &lists(&["e1", "e3"], &[]),
        &lists(&["e1", "e2", "e3"], &[]),
        &removed,
        0,
    )
    .unwrap() else {
        panic!("did not run");
    };
    assert_eq!(
        writes[0].value,
        Some(json!({ "type": "string", "value": "removed tasks 0/1 Build" }))
    );
    assert_eq!(
        fired_by(
            BTreeMap::new(),
            &stored,
            lists(&["e3", "e1", "e2"], &[]),
            lists(&["e1", "e2", "e3"], &[]),
        ),
        None
    );
    let (now, was) = (
        lists(&["e1", "e3"], &["e2"]),
        lists(&["e1", "e2", "e3"], &[]),
    );
    assert!(matches!(
        fired_by(BTreeMap::new(), &stored, now.clone(), was.clone()),
        Some(Fired::Removed { handle, .. }) if handle == "tasks"
    ));
    let mut only_later = automation.clone();
    only_later.when.drain(..2);
    assert_eq!(
        fired_in(&only_later, &stored, &BTreeMap::new(), &now, &was),
        Some(Fired::Added {
            handle: "later".into(),
            items: vec![json!({ "checked": true, "label": "Build" })],
        })
    );
    let mut other_pages = automation.clone();
    if let Some(Handle::List { in_page, .. }) = other_pages.context.get_mut("tasks") {
        *in_page = false;
    }
    assert_eq!(analyze(&other_pages).unwrap_err()[0].part, Part::Trigger(0));
}
#[test]
fn old_reads_the_members_a_list_held_before() {
    let mut automation = page_tasks();
    automation.then[0] = Action::Set {
        handle: "progress".into(),
        value: "old.tasks.len() * 100 + old.tasks.count(|t| t.checked) * 10 + tasks.len()".into(),
    };
    let mut stored = entry_fields();
    stored.retain(|location, _| location.block.as_deref() != Some("e2"));
    let previous = BTreeMap::from([
        (field("e2", "checked"), Some(json!(true))),
        (field("e2", "label"), Some(json!("Build"))),
        (field("e3", "checked"), Some(json!(true))),
    ]);
    let (now, was) = (
        entries("tasks", &["e1", "e3"]),
        entries("tasks", &["e1", "e2", "e3"]),
    );
    let fired_by = fired_in(&automation, &stored, &previous, &now, &was).unwrap();
    let Outcome::Ran { writes } =
        run_in(&automation, &stored, &previous, &now, &was, &fired_by, 0).unwrap()
    else {
        panic!("did not run");
    };
    assert_eq!(
        writes[0].value,
        Some(json!({ "type": "integer", "value": 332 }))
    );
}
#[test]
fn a_blocks_field_overlaps_itself_and_its_lists() {
    let in_list = |list: &str, property: &str| Location {
        list: Some(list.to_owned()),
        ..here(property)
    };
    let checked = field("e1", "checked");
    assert!(checked.overlaps(&checked));
    assert!(checked.overlaps(&in_list("c1", "checked")));
    assert!(in_list("c1", "checked").overlaps(&checked));
    for other in [
        field("e2", "checked"),
        field("e1", "label"),
        here("checked"),
        there("e1", "checked"),
        in_list("c1", "label"),
    ] {
        assert!(!checked.overlaps(&other), "{other:?}");
    }
    assert!(!in_list("c1", "checked").overlaps(&here("checked")));
    assert!(!in_list("c1", "checked").overlaps(&in_list("c2", "checked")));
    let members = page_tasks().context["tasks"].members_location().unwrap();
    assert!(!members.overlaps(&in_list("c1", "checked")));
    assert!(!members.overlaps(&checked));
    let mut writer = page_entry_done();
    writer.when = vec![Trigger::Changed {
        handle: "count".into(),
    }];
    writer.conditions.clear();
    writer.then = vec![Action::Set {
        handle: "task.checked".into(),
        value: "true".into(),
    }];
    let problems = conflicts("a2", &page_tasks(), &[("a1".to_owned(), writer)]);
    assert_eq!(problems.len(), 1, "{problems:?}");
    assert_eq!(problems[0].part, Part::Trigger(0));
    let mut ticks_new = page_tasks();
    ticks_new.context.insert(
        "reset".into(),
        serde_json::from_value(json!({ "kind": "property", "name": "Reset" })).unwrap(),
    );
    ticks_new.when = vec![Trigger::Added {
        handle: "tasks".into(),
    }];
    ticks_new.then = vec![
        serde_json::from_value(json!({
            "kind": "for_each", "list": "tasks", "item": "task",
            "then": [{ "kind": "set", "handle": "task.checked", "value": "false" }]
        }))
        .unwrap(),
    ];
    assert!(analyze(&ticks_new).is_ok());
    assert!(conflicts("a1", &ticks_new, &[]).is_empty());
}
#[test]
fn a_schedule_uses_the_pages_own_entries() {
    for mut automation in [page_tasks(), page_entry_done()] {
        automation.when = vec![Trigger::Schedule(Schedule::every(60))];
        let analysis = analyze(&automation).unwrap();
        assert!(analysis.needs_server);
    }
    let mut scheduled = page_tasks();
    scheduled.when = vec![Trigger::Schedule(Schedule::every(60))];
    let Outcome::Ran { writes } = run_with(
        &scheduled,
        &entry_fields(),
        &BTreeMap::new(),
        &entries("tasks", &["e1", "e2", "e3"]),
        &Fired::Schedule,
        0,
    )
    .unwrap() else {
        panic!("did not run");
    };
    assert_eq!(
        writes[0].value,
        Some(json!({ "type": "integer", "value": 66 }))
    );
    let mut other_pages = scheduled;
    if let Some(Handle::List { in_page, .. }) = other_pages.context.get_mut("tasks") {
        *in_page = false;
    }
    assert!(other_pages.uses_other_documents());
    assert!(
        analyze(&other_pages).unwrap_err()[0]
            .message
            .contains("a schedule can use only")
    );
}

#[test]
fn list_column_label_does_not_steal_unrelated_block_slot_label() {
    let mut auto = Automation::default();
    auto.context.insert(
        "a_table".to_owned(),
        Handle::List {
            block: "tbl-1".to_owned(),
            in_page: true,
            fields: BTreeMap::from([(
                "v_col_1".to_owned(),
                Slot {
                    name: "title".to_owned(),
                    document: None,
                    block: None,
                    value_type: Some(ValueType::String),
                    item_type: None,
                    path: Vec::new(),
                    typed: true,
                },
            )]),
            source: Some(json!({ "kind": "table", "fields": { "v_col_1": "Table Title" } })),
        },
    );
    auto.context.insert(
        "z_block".to_owned(),
        Handle::Property {
            name: "title".to_owned(),
            document: None,
            block: Some("blk-2".to_owned()),
            value_type: Some(ValueType::String),
            item_type: None,
            path: Vec::new(),
            typed: false,
            source: Some(json!({ "kind": "field", "label": "Block Title" })),
        },
    );
    assert_eq!(
        auto.location_label(&Location::field("blk-2".to_owned(), "title".to_owned())),
        "Block Title"
    );
    assert_eq!(
        auto.location_label(&Location {
            list: Some("tbl-1".to_owned()),
            ..here("title")
        }),
        "Table Title"
    );
}
