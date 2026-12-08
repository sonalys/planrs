//! Document automations (DR-0062): WHEN a trigger fires, IF every condition
//! holds, THEN write. Conditions and written values are Rhai expressions;
//! the rest is data, so what an automation watches and writes is known
//! without running it.
//!
//! The crate is pure and shared: the core runs it in the browser's WASM for
//! changes a device makes, offline too, and natively on the server for
//! schedules. See `automations.spec.md` (`FR-AUTO`).

mod analysis;
pub mod dsl;
mod engine;
mod listing;
mod model;
pub mod plugins;
mod rules;
mod run;
pub mod schedule;
mod values;

pub use analysis::{
    Analysis, MAX_ACTIONS, MAX_CONDITIONS, MAX_EXPRESSION_BYTES, MAX_HANDLES, MAX_NAME_BYTES,
    MAX_TRIGGERS, Problem, analyze, analyze_stored, analyze_with, conflicts,
};
pub use engine::{MAX_OPERATIONS, MAX_RUN_OPERATIONS};
pub use listing::{listing, listing_with};
pub use model::{
    Action, Automation, BLOCK_KEYS, ENTRY_FIELDS, FLOW_FIELD, FLOW_SCHEMA_VERSION, FUNCTIONS_FIELD,
    FlowNodeData, FlowUi, Handle, Location, MAX_ACTION_DEPTH, MAX_EXPANDED_ACTIONS, MAX_FLOW_EDGES,
    MAX_FLOW_JSON_BYTES, MAX_FLOW_NODES, MAX_FUNCTIONS, MAX_MEMBERS, MAX_UI_COORD,
    MAX_UI_NODE_KEY_BYTES, MAX_UI_NODES, MIN_UI_COORD, Members, NodePosition, Part, RULES_FIELD,
    Rule, RuleAction, RuleFunction, Slot, StoredFlowEdge, StoredFlowGraph, StoredFlowNode, Target,
    Trigger, UI_FIELD, Unread, ValueType, has_rules, split_path,
};
pub use rules::{
    Lookup, MAX_RULES, TableColumn, checklist_handle, entry_field_handle, entry_handle, labels_of,
    parse_with, property_handle, resolve, rewrite_ids, rule_values, table_cell_handle,
    table_handle, table_row_handle,
};
pub use run::{
    Answers, Failure, Fired, Outcome, Round, RuleRun, Write, fired, fired_in, fired_with, run,
    run_answered, run_in, run_with,
};
pub use schedule::{MAX_SCHEDULE_MINUTES, MIN_SCHEDULE_MINUTES, Schedule};

/// NFR-AUTO-002: runs automation code that reads what a member wrote, and
/// turns a panic in it (a defect the robustness tests did not find) into an
/// error, so what calls it goes on. The server calls every automation entry
/// point through it; in the browser's WASM, where a panic aborts, the
/// robustness tests (`tests/robustness.rs`) are the guard.
pub fn contained<T>(body: impl FnOnce() -> T) -> Result<T, String> {
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(body))
        .map_err(|_| "the automation stopped unexpectedly".to_owned())
}

/// Reads an automation from its stored value. A value this version does not
/// understand (a trigger or action a newer client added) is an error, so it
/// is never run half understood.
///
/// One stored with rules (stored shape 2, told by its `rules` key) has
/// each expression read as a document (DR-0074), its WHEN derived and its
/// values left out until [`resolve`] finds them; one stored with WHEN, IF, and
/// THEN (shape 1) is read as stored, until DR-0074's package P4 removes it.
///
/// # Errors
///
/// What is not read, as a message.
pub fn parse(value: &serde_json::Value) -> Result<Automation, String> {
    if has_rules(value) {
        let mut automation = model::read_rules(value).map_err(|unread| unread.message)?;
        // Its WHEN, its schedules included, with no value found yet and
        // its page not known: nothing of it runs so.
        resolve(&mut automation, "", &|_| Lookup::Gone);
        return Ok(automation);
    }
    Automation::deserialize(value).map_err(|error| error.to_string())
}

/// `problems` with each value's and column's generated name in their
/// messages written as the writer knows it (DR-0074 decision 9, decision 7
/// of its delivery plan): an analysis's, a run's failure, a header's or a
/// rule's document's, where the app hands the core the names.
#[must_use]
pub fn labelled_problems(problems: Vec<Problem>, labels: &dsl::document::Labels) -> Vec<Problem> {
    problems
        .into_iter()
        .map(|problem| Problem {
            message: dsl::document::labelled(&problem.message, labels),
            ..problem
        })
        .collect()
}

/// Why an automation stored with rules is not read: written by a newer
/// version of the app (`FR-AUTO-208`) or damaged (`FR-AUTO-215`); none
/// when it is read, or is stored with WHEN, IF, and THEN.
#[must_use]
pub fn unread(value: &serde_json::Value) -> Option<Unread> {
    has_rules(value)
        .then(|| model::read_rules(value).err())
        .flatten()
}

use serde::Deserialize as _;

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use serde_json::{Value, json};

    use super::*;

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

    /// A property of the automation's own document.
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

    // FR-AUTO-004, FR-AUTO-005, FR-AUTO-006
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

    // FR-AUTO-010, FR-AUTO-011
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
                    },
                ]
            }
        );
    }

    // FR-AUTO-010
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

    // FR-AUTO-012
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

    // FR-AUTO-003: only bounded expressions; nothing loops, recurses, or
    // evaluates code.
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

    // FR-AUTO-003
    #[test]
    fn a_run_is_bounded_in_operations_and_size() {
        let mut automation = mark_done();
        automation.when.truncate(1);
        automation.conditions = vec!["range(0, 100000000).len() > 0".to_owned()];
        // Building a huge array is stopped by the limits rather than run.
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

    // FR-AUTO-003: the language core is not there: nothing sleeps, exits,
    // or reads JSON, also when named as a string; the run fails at once.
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

    // FR-AUTO-011: a value that is no finite number fails the run instead of
    // being stored as nothing.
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

    // FR-AUTO-003: a chain of calls as long as an expression may be is
    // refused or ends.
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

    /// A chip of a property of a document (DR-0070).
    const STATUS_CHIP: &str = "v_0190a000_0000_7000_8000_00000000d0c1_prop_\
                               0190a000_0000_7000_8000_00000000a001";

    // DR-0070: until the automation's values are derived from its chips
    // (package 2), a chip would read nothing, so a chip or a call of `old`
    // is refused wherever it is; `old.x` and a chip in text are not.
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

    // FR-AUTO-124 (DR-0070): a chip counts as written toward an
    // expression's 2,048 bytes, measured before anything scans it.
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
        // An action's value, and the list a For each goes through, alike:
        // told once, nothing more read of it.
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

    // FR-AUTO-007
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

    // FR-AUTO-074 (DR-0065): a lambda applied to itself, the one way to
    // recurse without names, is refused when it is saved; run on the engine
    // anyway, its limits end it, and soon.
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

    // NFR-AUTO-002, DR-0065: a lambda that reads the value its list
    // function goes through fails at once, as an error: Rhai is built
    // without `sync`, which would wait for the value with
    // `std::thread::sleep`, a panic in WASM.
    #[test]
    fn a_lambda_reading_what_it_goes_through_fails_at_once() {
        let names = ["tags", "status", "row"];
        let typed = |name: &str| match name {
            "tags" => (json!(["a", "b"]), dsl::Type::List { item: None }),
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
            // Refused when saved, too.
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
            // Without `sync`, a shared value is an `Rc`, not an `Arc`.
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

    // NFR-AUTO-002: a panic in what the server calls is an error it goes
    // on from.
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

    // FR-AUTO-002: an unknown field anywhere is not understood either.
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

    // FR-AUTO-069: a schedule that is two rules, or one the server could not
    // read, is a problem of its trigger.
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

    // FR-AUTO-007: a NUL character, which the server's store cannot hold,
    // keeps an automation from running.
    #[test]
    fn a_nul_character_is_a_problem() {
        let mut automation = mark_done();
        automation.name = "Mark\0done".into();
        assert_eq!(analyze(&automation).unwrap_err()[0].part, Part::Definition);
        let mut automation = mark_done();
        automation.conditions = vec!["status != \"a\0b\"".into()];
        assert!(analyze(&automation).is_err());
    }

    /// Mark a table row done when its Status cell says so: the cell and the
    /// tick are properties of the row's document, the count one of the page.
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

    // FR-AUTO-040, FR-AUTO-041: a value may be a property of another
    // document; it is read and written where it is.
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
                    },
                    Write {
                        document: None,
                        block: None,
                        property: "Done rows".into(),
                        value: Some(json!({ "type": "integer", "value": 1 })),
                        append_entry: false,
                        replace_checklist: false,
                    },
                ]
            }
        );
        // The same property of the page itself is another value.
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

    /// A checklist entry as one variable with two fields, both properties
    /// of the entry's document, and a counter on the page.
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

    // FR-AUTO-063, FR-AUTO-248 (DR-0079): a single rule modifying and writing
    // back to a value it watches is allowed (running once per user edit under
    // FR-AUTO-013 with zero re-triggering), while cross-rule watch/write
    // overlaps inside one automation and cross-automation conflicts remain refused.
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
        // Reading what it writes is no loop.
        assert!(conflicts("a1", &mark_done(), &[]).is_empty());
    }

    // FR-AUTO-064: no automation of a document watches what another enabled
    // one writes; the trigger or the action that would meet it is named.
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

        // Itself, a disabled one, and a disabled automation meet nothing.
        assert!(conflicts("a1", &mark_done(), &others).is_empty());
        let mut off = mark_done();
        off.enabled = false;
        assert!(conflicts("a2", &watcher, &[("a1".to_owned(), off)]).is_empty());
        let mut watcher_off = watcher;
        watcher_off.enabled = false;
        assert!(conflicts("a2", &watcher_off, &others).is_empty());
    }

    /// A dictionary property `Meta` with a stage and an owner's email.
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

    // FR-AUTO-076, FR-AUTO-077 (DR-0065): a value inside a dictionary is a
    // variable of its own: it fires when it changes and not when another
    // entry does, `old` reads it as it was, and a write replaces it there,
    // keeping the dictionary's other entries.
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
        // Only the stage changed: the owner's email is as it was.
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

        // A whole dictionary reads as its entries' values (FR-AUTO-078).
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

        // Through an entry that is no dictionary, the run writes nothing.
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

    // FR-AUTO-079, FR-AUTO-248: a value inside a property overlaps the property
    // and whatever lies inside it, not the property's other entries. Single-rule
    // in-place updates are allowed, while another automation writing the whole
    // dictionary still conflicts with the watcher (FR-AUTO-064).
    #[test]
    fn a_value_inside_a_property_overlaps_the_property() {
        // Watching the owner's email and writing the stage is no loop.
        assert!(conflicts("a1", &owner_watcher(), &[]).is_empty());
        // Single-rule in-place update on the watched dictionary is allowed (FR-AUTO-248).
        let mut itself = owner_watcher();
        itself.context.insert(
            "meta".into(),
            serde_json::from_value(json!({ "kind": "property", "name": "Meta" })).unwrap(),
        );
        itself.when = vec![Trigger::Changed {
            handle: "meta".into(),
        }];
        assert!(conflicts("a1", &itself, &[]).is_empty());
        // Another automation writing the whole dictionary meets the watcher.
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

    /// A checklist whole: its entries' tick and label.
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

    /// The entries of the checklist, each a document of its own.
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

    // FR-AUTO-081, FR-AUTO-082 (DR-0065): a whole checklist is a list of
    // its entries' objects, looked up when it runs; a change to a field of
    // any entry is a change to the list; the list's values are its
    // members'.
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
        // A tick of an entry fires it; a new label does not.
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
        // A list given no members is empty.
        let Outcome::Ran { writes } =
            run_with(&automation, &stored, &ticked, &Members::new(), &fired_by, 0).unwrap()
        else {
            panic!("did not run");
        };
        assert_eq!(
            writes[0].value,
            Some(json!({ "type": "integer", "value": 0 }))
        );
        // `old` reads each member as it was.
        let mut was = automation;
        was.then[0] = Action::Set {
            handle: "progress".into(),
            value: "old.tasks.count(|t| t.checked)".into(),
        };
        let Outcome::Ran { writes } =
            run_with(&was, &stored, &ticked, &members, &fired_by, 0).unwrap()
        else {
            panic!("did not run");
        };
        assert_eq!(
            writes[0].value,
            Some(json!({ "type": "integer", "value": 1 }))
        );
    }

    // FR-AUTO-102: in a run, a sum the checker types as a duration is no
    // time over an empty checklist, so a condition comparing it and a value
    // reading its hours hold and give 0, never a failed run; over entries,
    // their durations added.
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

    // FR-AUTO-081: members that are not the list's, too many, a schedule
    // with a list, and a write to a list or its field are refused.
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
        scheduled.when = vec![
            serde_json::from_value(json!({ "kind": "schedule", "every_minutes": 5 })).unwrap(),
        ];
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

    // FR-AUTO-074: a native list function charges the list it goes
    // through by its length, a stored list longer than the engine's own cap
    // too, so nested list work, and a lambda over budget inside sort_by,
    // sum, or percentile, stops with too many operations, soon.
    #[test]
    fn native_list_work_is_charged_by_the_lists_length() {
        let list = |count: i64| {
            (
                json!((0..count).rev().collect::<Vec<_>>()),
                dsl::Type::List {
                    item: Some(Box::new(dsl::Type::Integer)),
                },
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
            // 5,000 items charged as 5,000, 25 times over.
            "a.take(25).map(|x| big.take(1).count())",
            "a.take(25).map(|x| big.max())",
            // FR-AUTO-139–FR-AUTO-141: each copies or reads every item.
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
        // Within the limit, the same work runs.
        assert_eq!(
            evaluate("a.take(10).map(|x| big.take(1).count()).count()"),
            Ok(json!(10))
        );
        assert_eq!(evaluate("big.max()"), Ok(json!(4_999)));
        // A list longer than the engine's cap is charged when sorted, and
        // what sorting gives is past the cap (DR-0065): an error, at once.
        let failed = evaluate("big.sort().count()").unwrap_err();
        assert!(failed.contains("Size of array"), "{failed}");
        assert_eq!(evaluate("b.sort().first()"), Ok(json!(0)));
        // FR-AUTO-139, FR-AUTO-140: appending to a list at the cap, or to
        // a stored list past it, fails with the engine's size error.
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
        // FR-AUTO-144: four items over 1,000 calls, charged their lookups,
        // stay within the limit, and soon.
        let started = std::time::Instant::now();
        assert_eq!(
            evaluate("a.map(|x| [].append(x, x, x, x).count()).sum()"),
            Ok(json!(4_000))
        );
        assert!(started.elapsed() < std::time::Duration::from_secs(1));
    }

    // DR-0065, NFR-AUTO-002: one run's expressions share a budget, so a
    // For each over many items cannot take long whatever its writes do;
    // an over-budget run writes nothing.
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
        // One expression stops at its own limit, its lambdas' operations
        // counted: 400 × 400 calls.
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
        // A few items run within it.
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

    // FR-AUTO-064, FR-AUTO-083: a For each writing what another watches is
    // named by the write, in each item.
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

    // FR-AUTO-079: a list overlaps each of its entries, whichever documents
    // they are: watching the list and another writing an entry meet.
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

    /// Ticks every open entry when Reset turns on, and logs each label.
    fn close_open_tasks() -> Automation {
        let mut automation = progress_of_tasks();
        automation.name = "Close open tasks".into();
        automation.context.insert(
            "reset".into(),
            serde_json::from_value(
                json!({ "kind": "property", "name": "Reset", "type": "boolean" }),
            )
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

    // FR-AUTO-083 (DR-0065): For each writes in each item its list keeps,
    // in order, its values reading the item; the writes build on each other
    // and land in each item's own document.
    #[test]
    fn for_each_writes_in_each_item_it_keeps() {
        let automation = close_open_tasks();
        let analysis = analyze(&automation).unwrap();
        assert!(analysis.writes.contains(&Location {
            list: Some("b1".into()),
            ..here("done")
        }));
        assert!(analysis.writes.contains(&here("Log")));
        assert!(listing(&automation).contains(
            "for task in tasks.filter(|t| !t.checked) {\n        task.checked = true;\n"
        ));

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
        // Nothing kept, nothing written.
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

    // FR-AUTO-083: what a For each goes through, calls its item, and
    // writes is checked when it is saved; watching what it writes is a
    // loop (FR-AUTO-063).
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
        // The method form only, as the editor reads it.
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

        // Single-rule in-place checklist update watching `tasks.checked` is allowed (FR-AUTO-248).
        let mut itself = close_open_tasks();
        itself.when = vec![Trigger::Changed {
            handle: "tasks.checked".into(),
        }];
        assert!(conflicts("a1", &itself, &[]).is_empty());
    }

    // FR-AUTO-045: a variable may be an object; expressions navigate its
    // fields, and triggers and actions name a field by its path.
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
                    },
                    Write {
                        document: Some("e1".into()),
                        block: None,
                        property: "title".into(),
                        value: Some(json!("Write spec (done)")),
                        append_entry: false,
                        replace_checklist: false,
                    },
                ]
            }
        );

        // Naming the object whole watches every field of it; an action
        // needs one value.
        let mut whole = automation;
        whole.when = vec![Trigger::Changed {
            handle: "task".into(),
        }];
        // Watching the whole entry and updating its label in the same rule is allowed (FR-AUTO-248).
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

    // FR-AUTO-053: `old.<name>` is the value before the change that runs
    // the automation; for a value the change left alone, the value itself.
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
                }]
            }
        );
        // A value that was not there before is nothing; with no change
        // known, old is the value itself.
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
        // `old` is the language's word, and its fields are typed.
        let mut wrong = automation;
        wrong.conditions = vec!["old.status > 3".into()];
        assert_eq!(analyze(&wrong).unwrap_err()[0].part, Part::Condition(0));
        wrong.conditions = vec!["old.missing == 1".into()];
        assert!(analyze(&wrong).is_err());
    }

    // FR-AUTO-046: a boolean that is not there is false, so and, or,
    // and not never fail on it.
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

    // FR-AUTO-056: a list that gets or loses an item, and a dictionary a
    // key, fire their own triggers, which say what was added and removed.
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
        // Bob was there once: one more bob, and ann, were added.
        let people = BTreeMap::from([(here("People"), Some(list(json!(["bob"]))))]);
        assert_eq!(
            fired(&automation, &stored, &people),
            Some(Fired::Added {
                handle: "people".into(),
                items: vec![json!("ann"), json!("bob")],
            })
        );
        // Reordered, or only shortened: nothing was added.
        for before in [
            json!(["bob", "ann", "bob"]),
            json!(["ann", "bob", "bob", "cid"]),
        ] {
            let previous = BTreeMap::from([(here("People"), Some(list(before)))]);
            assert_eq!(fired(&automation, &stored, &previous), None);
        }
        // A list that was not there got all its items.
        let created = BTreeMap::from([(here("People"), None)]);
        assert!(matches!(
            fired(&automation, &stored, &created),
            Some(Fired::Added { items, .. }) if items.len() == 3
        ));
        // A key that is gone; a changed value under a kept key is neither.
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
        // A change to another value fires none of them.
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

        // Only a list or a dictionary gets and loses items.
        let mut wrong = automation;
        wrong.when = vec![Trigger::Added {
            handle: "note".into(),
        }];
        assert_eq!(analyze(&wrong).unwrap_err()[0].part, Part::Trigger(0));
    }

    // FR-AUTO-058: a date is a time, with Go's methods; a duration comes
    // from `time`; a time written to a date keeps its day, and a duration
    // is not stored. `now`, `today`, and `time.now()` are the one moment.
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
                Some(
                    json!({ "type": "string", "value": "Tue Dec 1, 2026 / 2026-12-03T12:00:00Z" })
                ),
                Some(json!({ "type": "float", "value": 60.0 })),
            ]
        );
        // A duration is not stored, and is refused when written.
        let mut wrong = automation;
        wrong.then = vec![Action::Set {
            handle: "late".into(),
            value: "now.sub(due)".into(),
        }];
        assert_eq!(analyze(&wrong).unwrap_err()[0].part, Part::Action(0));
        // A time is no number.
        wrong.then = vec![Action::Set {
            handle: "late".into(),
            value: "today + 3".into(),
        }];
        assert!(analyze(&wrong).is_err());
    }

    // FR-AUTO-042: the server runs schedules on the automation's own
    // document only.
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

    // FR-AUTO-043: what the editor picked a value as is kept with the
    // automation and changes nothing of what it does.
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

    // FR-AUTO-007: a word Rhai keeps for itself is no name for a value.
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

    // FR-AUTO-002: an automation this version does not understand is not run.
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

    /// `automation` run on a schedule with Progress at `progress`.
    fn ran(automation: &Automation, progress: i64) -> Result<Outcome, Failure> {
        run(
            automation,
            &stored(progress, "Doing"),
            &BTreeMap::new(),
            &Fired::Schedule,
            NOON_2026_12_03,
        )
    }

    // FR-AUTO-011, FR-AUTO-047, FR-AUTO-189 (DR-0071): a condition is any
    // value, read as true unless it is its zero value, and saved without a
    // problem; one that fails, or gives a number that is not finite, fails
    // the run, its error placed on the condition as written.
    #[test]
    fn a_condition_is_any_value_and_one_that_fails_fails_the_run() {
        let mut automation = mark_done();
        automation.conditions = vec!["progress".to_owned()];
        assert!(analyze(&automation).is_ok());
        assert!(matches!(ran(&automation, 100), Ok(Outcome::Ran { .. })));
        assert_eq!(ran(&automation, 0), Ok(Outcome::Skipped { condition: 0 }));
        // At the root, values no write could store: a duration, true unless
        // it is no time, and the `time` package, true.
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
        // `!truthy(status)` runs; the error is where `/` is as written.
        automation.conditions = vec!["!status || progress / 0 > 1".to_owned()];
        let failure = ran(&automation, 100).unwrap_err();
        assert!(
            failure.problems[0]
                .message
                .ends_with("(line 1, position 21)"),
            "{failure:?}"
        );
    }

    // FR-AUTO-047, DR-0071 decision 11: what Rhai refuses on saving is
    // placed on the condition as written, not on what runs (`nope` runs as
    // `truthy(nope)`, 15 characters further on).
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

    // FR-AUTO-191 (DR-0071): a condition in Rhai the checker does not read
    // runs unchecked, and the run reads the value it gives as true or false
    // rather than fail when it is no boolean.
    #[test]
    fn a_condition_the_checker_cannot_read_is_read_by_its_value() {
        let mut automation = mark_done();
        automation.conditions = vec!["progress % 2".to_owned()];
        assert!(analyze(&automation).is_ok());
        assert!(matches!(ran(&automation, 101), Ok(Outcome::Ran { .. })));
        assert_eq!(ran(&automation, 100), Ok(Outcome::Skipped { condition: 0 }));
        // Text that is not empty is true, "0" too.
        automation.conditions = vec!["`${progress % 2}`".to_owned()];
        assert!(matches!(ran(&automation, 100), Ok(Outcome::Ran { .. })));
    }

    // FR-AUTO-008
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

    // -----------------------------------------------------------------------
    // The page's own blocks (DR-0066): an entry of the page is a field of a
    // block of the page, a checklist of the page a list of its blocks.
    // -----------------------------------------------------------------------

    /// A field of a block of the page.
    fn field(block: &str, name: &str) -> Location {
        Location::field(block.to_owned(), name.to_owned())
    }

    /// An entry of the page as one variable: its tick and label, fields of
    /// the entry's block, and a counter on the page.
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

    /// A checklist of the page whole: its entries are blocks inside `c1`.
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

    /// The entries of a checklist of the page, as members of `list`: each
    /// one's tick and label, fields of its block.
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

    /// The fields of three entries as stored: Plan ticked, Build ticked,
    /// Ship not.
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

    // FR-AUTO-040, FR-AUTO-041 (DR-0066): an entry of the page is read and
    // written as fields of its block, in the page; a write names the block,
    // and stores the field's bare value.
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
        // The same field of another block, or a property of that name, is
        // another value.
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
                    },
                    Write {
                        document: None,
                        block: Some("e1".into()),
                        property: "label".into(),
                        value: Some(json!("Plan (done)")),
                        append_entry: false,
                        replace_checklist: false,
                    },
                ]
            }
        );
        // A write's block reads back as stored.
        let write: Write =
            serde_json::from_value(json!({ "block": "e1", "property": "checked", "value": true }))
                .unwrap();
        assert_eq!(write.block.as_deref(), Some("e1"));
    }

    // FR-AUTO-084 (DR-0066): a write to a block's field keeps the field's
    // kind: `()`, another kind, and an addition fail the run, which writes
    // nothing; a value of its kind is stored bare.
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
        // `()` removes no field, and text is no tick: nothing is written,
        // the note before it neither.
        assert!(fails(&with("()", untyped.clone()), &stored).contains("() cannot remove"));
        let wrong = fails(&with("\"yes\"", untyped.clone()), &stored);
        assert!(wrong.contains("holds a boolean"), "{wrong}");
        // The kind the editor saw counts before what is stored.
        let typed =
            json!({ "kind": "property", "name": "indent", "block": "e1", "type": "integer" });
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
            }
        );
        // An addition is refused when saved, also in each item of a list
        // of the page.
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

    // FR-AUTO-089 (DR-0066): a block's field is named by its block alone:
    // no document beside it, an id, no path inside it, and none of what a
    // block holds besides its fields.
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
            let (_, message) =
                refused(json!({ "kind": "property", "name": reserved, "block": "e1" }))
                    .expect("refused");
            assert!(message.contains("no field of a block"), "{message}");
        }
    }

    // FR-AUTO-081, FR-AUTO-085 (DR-0066): a checklist of the page whole
    // fires when it reads otherwise: a field of an entry, an entry added
    // or removed, or their order; `tasks.checked` when an entry's tick does,
    // an entry added or removed counting; an entry when any of its fields
    // does, or it is removed. What the list does not hold (an entry's
    // indent) fires nothing.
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
        // Nothing changed: nothing fires.
        assert!(!fires(&whole, &[], &all, &all, &stored));
        // A tick: the list, its ticks, and the entry.
        let ticked = [(field("e1", "checked"), Some(json!(false)))];
        assert!(fires(&whole, &ticked, &all, &all, &stored));
        assert!(fires(&ticks, &ticked, &all, &all, &stored));
        assert!(fires(&entry, &ticked, &all, &all, &stored));
        // A label: the list and the entry, not its ticks.
        let relabelled = [(field("e1", "label"), Some(json!("Draft")))];
        assert!(fires(&whole, &relabelled, &all, &all, &stored));
        assert!(!fires(&ticks, &relabelled, &all, &all, &stored));
        assert!(fires(&entry, &relabelled, &all, &all, &stored));
        // The indent is none of their values.
        let indented = [(field("e1", "indent"), Some(json!(1)))];
        for automation in [&whole, &ticks, &entry] {
            assert!(!fires(automation, &indented, &all, &all, &stored));
        }
        // An entry added: the list and its ticks, its first tick counting.
        let added = [(field("e3", "checked"), None), (field("e3", "label"), None)];
        assert!(fires(&whole, &added, &all, &["e1", "e2"], &stored));
        assert!(fires(&ticks, &added, &all, &["e1", "e2"], &stored));
        // An entry removed: its fields are gone with it, and were there.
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
        // Reordered: the list whole only.
        let reordered = ["e2", "e1", "e3"];
        assert!(fires(&whole, &[], &reordered, &all, &stored));
        assert!(!fires(&ticks, &[], &reordered, &all, &stored));
        // An entry whose tick was not there when it was added reads none
        // before or after: its ticks are as they were.
        let mut unticked = stored.clone();
        unticked.remove(&field("e3", "checked"));
        assert!(!fires(&ticks, &added[1..], &all, &["e1", "e2"], &unticked));
        // A list run reads its members as they are.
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

    /// A checklist of the page `c1` with ticks and labels, the entry `e1`'s
    /// tick, and properties an action sets `handle` to `value` of, run when
    /// `when` fires.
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

    // FR-AUTO-091, FR-AUTO-046 (DR-0067): a field of a block, and a list's
    // member's value, holding another type than the automation gives it
    // reads as not there: false for a tick, nothing otherwise. A block's
    // field is read bare: one holding `{ type, value }` is no tick. One
    // malformed member does not fail the run over its list.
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
        // A tick changing from one malformed value to another reads as no
        // change of the ticks.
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

    // FR-AUTO-092 (DR-0067): the members a list gained and lost are found
    // by a set; above the cap a trigger on the list fires without comparing
    // its members, and the run fails with why. The same members now and
    // before fire neither added nor removed.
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
                    Fired::Schedule | Fired::Rules { .. } => false,
                },
                "{when}: {fired:?}"
            );
            let failure = run_in(&automation, &stored, &none, &now, &was, &fired, 0).unwrap_err();
            assert!(failure.to_string().contains("more than 1000"), "{failure}");
            assert!(fired_in(&automation, &stored, &none, &now, &now).is_none());
        }
        // Below the cap the entry added is told, the others found by a set.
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

    // FR-AUTO-086 (DR-0066): a checklist of the page gets and loses
    // entries: `trigger.added` and `trigger.removed` hold each as an object
    // of the list's fields, a removed one as it was; an entry moved within
    // it is neither, and one moved to another checklist is removed from one
    // and added to the other.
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
        // Added: the new entry, as it is.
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
        // Removed: the entry as it was, its fields gone with it.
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
        // Reordered: neither.
        assert_eq!(
            fired_by(
                BTreeMap::new(),
                &stored,
                lists(&["e3", "e1", "e2"], &[]),
                lists(&["e1", "e2", "e3"], &[]),
            ),
            None
        );
        // Moved to the other checklist: removed from one, added to the
        // other, each trigger by itself.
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
        // A list of other pages gets and loses nothing here.
        let mut other_pages = automation.clone();
        if let Some(Handle::List { in_page, .. }) = other_pages.context.get_mut("tasks") {
            *in_page = false;
        }
        assert_eq!(analyze(&other_pages).unwrap_err()[0].part, Part::Trigger(0));
    }

    // FR-AUTO-053, FR-AUTO-085 (DR-0066): `old` reads a list's members as
    // the list held them before the change, each as it was.
    #[test]
    fn old_reads_the_members_a_list_held_before() {
        let mut automation = page_tasks();
        automation.then[0] = Action::Set {
            handle: "progress".into(),
            value: "old.tasks.len() * 100 + old.tasks.count(|t| t.checked) * 10 + tasks.len()"
                .into(),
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
        // Three before, all ticked (e3 then); two now.
        assert_eq!(
            writes[0].value,
            Some(json!({ "type": "integer", "value": 332 }))
        );
    }

    // FR-AUTO-079 (DR-0066): a block's field overlaps itself, and the same
    // field of any list (whose members are not known before it runs);
    // another block's, another field, a property, and a list's members
    // overlap it not.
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

        // Watching the list and another writing an entry of the page meet.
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
        // Watching for entries added, and writing their ticks, is no loop.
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

    // FR-AUTO-042 (DR-0066): a schedule may use the page's own entries and
    // checklists, which the server reads in the page; not another page's.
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
        // A list of other pages, or a value of another page, needs the
        // device.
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
}

#[cfg(test)]
mod plugin_tests {
    //! Automations that call plugins (DR-0073), with the catalog given, never
    //! the one set last.

    use std::collections::BTreeMap;

    use serde_json::{Value, json};

    use super::*;
    use crate::plugins::{PluginAnswers, PluginCall, PluginCatalog, fixture};

    /// 2026-12-03 12:00 UTC.
    const NOON: i64 = 1_796_299_200_000;

    fn automation(value: Value) -> Automation {
        serde_json::from_value(value).unwrap()
    }

    /// Every hour, when it is warm at home: add a note, and write what the
    /// note and the weather say.
    fn warm() -> Automation {
        automation(json!({
            "name": "Warm",
            "context": {
                "home": { "kind": "property", "name": "Home", "type": "coordinates" },
                "report": { "kind": "property", "name": "Report", "type": "string" }
            },
            "when": [{ "kind": "schedule", "every_minutes": 60 }],
            "if": ["weather.current(home).temperature > 20"],
            "then": [
                { "kind": "call", "value": "notes.add(weather.current(home).summary)", "as": "note" },
                {
                    "kind": "set",
                    "handle": "report",
                    "value": "`${note.id} ${weather.current(home).summary} ${weather.current(home).observed_at}`"
                }
            ]
        }))
    }

    fn round(
        automation: &Automation,
        catalog: &PluginCatalog,
        answers: &PluginAnswers,
    ) -> Result<Round, Failure> {
        let stored = BTreeMap::from([(
            Location::property(None, "Home".to_owned()),
            json!({ "type": "coordinates", "value": { "lat": 1.5, "lng": 2.5, "name": "Home" } }),
        )]);
        run_answered(
            automation,
            &stored,
            &BTreeMap::new(),
            &Members::new(),
            &Members::new(),
            &Fired::Schedule,
            NOON,
            Answers { catalog, answers },
        )
    }

    fn call(alias: &str, function: &str, args: Vec<Value>) -> PluginCall {
        PluginCall {
            alias: alias.to_owned(),
            function: function.to_owned(),
            args,
        }
    }

    fn current() -> PluginCall {
        call(
            "weather",
            "current",
            vec![json!({ "lat": 1.5, "lng": 2.5 })],
        )
    }

    fn add() -> PluginCall {
        call("notes", "add", vec![json!("Sunny")])
    }

    fn weather(temperature: f64) -> Value {
        json!({ "temperature": temperature, "summary": "Sunny", "observed_at": NOON })
    }

    fn problem(part: Part, message: &str) -> Problem {
        Problem {
            part,
            message: message.to_owned(),
            rule: None,
            function: None,
            positions: None,
        }
    }

    // FR-AUTO-133
    #[test]
    fn an_automation_that_calls_a_plugin_runs_on_the_server_on_a_schedule() {
        let analysis = analyze_with(&warm(), &fixture()).unwrap();
        assert!(analysis.needs_server);
        assert!(!analysis.runs_offline);
        assert_eq!(
            analysis.plugins,
            [
                ("notes".to_owned(), "add".to_owned()),
                ("weather".to_owned(), "current".to_owned())
            ]
            .into()
        );
        let mut changed = warm();
        changed.when.push(Trigger::Changed {
            handle: "home".into(),
        });
        let problems = analyze_with(&changed, &fixture()).unwrap_err();
        assert_eq!(
            problems,
            [problem(
                Part::Trigger(1),
                "calls notes.add: a plugin can only be used on a schedule"
            )]
        );
        // Read as stored, refused alike, whatever is installed.
        assert_eq!(analyze_stored(&changed).unwrap_err(), problems);
    }

    // FR-AUTO-130, FR-AUTO-021, FR-AUTO-137
    #[test]
    fn a_plugin_not_installed_is_a_problem_to_the_writer_and_fails_the_run_at_the_call() {
        let problems = analyze_with(&warm(), &PluginCatalog::default()).unwrap_err();
        assert!(
            problems.iter().any(|found| found
                .message
                .contains("no plugin is installed as ‘weather’")),
            "{problems:?}"
        );
        // The server keeps it scheduled while the plugin is off.
        assert!(analyze_stored(&warm()).unwrap().needs_server);
        let failure = round(&warm(), &PluginCatalog::default(), &PluginAnswers::new()).unwrap_err();
        assert_eq!(
            failure.problems,
            [problem(
                Part::Condition(0),
                "weather.current: weather is not installed or is off"
            )]
        );
    }

    // FR-AUTO-131, FR-AUTO-132
    #[test]
    fn a_command_is_made_by_a_call_action_whose_answer_the_next_actions_read() {
        let refused = |automation: &Automation, part: Part, message: &str| {
            let problems = analyze_with(automation, &fixture()).unwrap_err();
            assert!(
                problems
                    .iter()
                    .any(|found| found.part == part && found.message == message),
                "{message}: {problems:?}"
            );
        };
        let mut acting = warm();
        acting.conditions = vec!["notes.add(\"x\").id > 0".into()];
        refused(
            &acting,
            Part::Condition(0),
            "‘notes.add’ acts: use it as a Call action",
        );
        let mut reading = warm();
        reading.then[0] = Action::Call {
            value: "weather.current(home)".into(),
            name: Some("note".into()),
        };
        refused(
            &reading,
            Part::Action(0),
            "‘weather.current’ only reads: a Call action makes a command; read it in a value instead",
        );
        for (name, message) in [
            (
                "home",
                "'home' is a name this automation has; call the answer something else",
            ),
            (
                "weather",
                "'weather' is the name of a plugin; call the answer something else",
            ),
            (
                "1x",
                "'1x' is no name for the answer: letters, digits, and _, not first a digit",
            ),
            ("time", "'time' is a reserved word"),
        ] {
            let mut named = warm();
            named.then[0] = Action::Call {
                value: "notes.add(\"x\")".into(),
                name: Some(name.into()),
            };
            refused(&named, Part::Action(0), message);
        }
        // The answer is of the command's result's type.
        let mut typed = warm();
        typed.then[1] = Action::Set {
            handle: "report".into(),
            value: "note.title".into(),
        };
        refused(
            &typed,
            Part::Action(1),
            "This object has no ‘title’; its fields are id",
        );
        // Stored and listed as written.
        assert_eq!(
            serde_json::to_value(&warm().then[0]).unwrap(),
            json!({ "kind": "call", "value": "notes.add(weather.current(home).summary)", "as": "note" })
        );
        assert!(
            listing(&warm()).contains("    let note = notes.add(weather.current(home).summary);\n")
        );
    }

    // FR-AUTO-135, FR-AUTO-136, FR-AUTO-138
    #[test]
    fn a_run_stops_at_each_call_it_has_no_answer_for_then_runs_with_the_answers() {
        let catalog = fixture();
        let mut answers = PluginAnswers::new();
        assert_eq!(
            round(&warm(), &catalog, &answers).unwrap(),
            Round::Needs {
                call: current(),
                part: Part::Condition(0)
            }
        );
        answers.insert(current(), Ok(weather(25.0)));
        assert_eq!(
            round(&warm(), &catalog, &answers).unwrap(),
            Round::Needs {
                call: add(),
                part: Part::Action(0)
            }
        );
        answers.insert(add(), Ok(json!({ "id": 7 })));
        // The weather is read three times and called once.
        assert_eq!(
            round(&warm(), &catalog, &answers).unwrap(),
            Round::Done {
                outcome: Outcome::Ran {
                    writes: vec![Write {
                        document: None,
                        block: None,
                        property: "Report".into(),
                        value: Some(json!({
                            "type": "string",
                            "value": "7 Sunny 2026-12-03T12:00:00Z"
                        })),
                        append_entry: false,
                        replace_checklist: false,
                    }]
                },
                made: vec![add()],
            }
        );
    }

    // FR-AUTO-138
    #[test]
    fn a_run_skipped_after_a_command_was_made_names_it() {
        let mut answers = PluginAnswers::new();
        answers.insert(current(), Ok(weather(10.0)));
        answers.insert(add(), Ok(json!({ "id": 7 })));
        assert_eq!(
            round(&warm(), &fixture(), &answers).unwrap(),
            Round::Done {
                outcome: Outcome::Skipped { condition: 0 },
                made: vec![add()],
            }
        );
    }

    // FR-AUTO-137
    #[test]
    fn a_failed_call_fails_the_run_naming_the_function() {
        let mut answers = PluginAnswers::new();
        answers.insert(current(), Err("the service is down".into()));
        let failure = round(&warm(), &fixture(), &answers).unwrap_err();
        assert_eq!(
            failure.problems,
            [problem(
                Part::Condition(0),
                "weather.current: the service is down"
            )]
        );
    }

    // FR-AUTO-136
    #[test]
    fn a_run_makes_at_most_eight_distinct_calls() {
        let mut many = warm();
        let sum = (1..=9)
            .map(|days| format!("weather.forecast(home, {days}).len()"))
            .collect::<Vec<_>>()
            .join(" + ");
        many.conditions = vec![format!("{sum} >= 0")];
        let mut answers = PluginAnswers::new();
        for days in 1..=8 {
            answers.insert(
                call(
                    "weather",
                    "forecast",
                    vec![json!({ "lat": 1.5, "lng": 2.5 }), json!(days)],
                ),
                Ok(json!([])),
            );
        }
        let failure = round(&many, &fixture(), &answers).unwrap_err();
        assert_eq!(
            failure.problems,
            [problem(
                Part::Condition(0),
                "a run makes at most 8 plugin calls"
            )]
        );
    }

    // FR-AUTO-135: a time is given as milliseconds since the Unix epoch, a
    // place as its lat and lng.
    #[test]
    fn a_call_is_given_its_arguments_as_json() {
        let mut since = warm();
        since.conditions = vec!["weather.since(home, today) > 0".into()];
        let Round::Needs { call, .. } = round(&since, &fixture(), &PluginAnswers::new()).unwrap()
        else {
            panic!("needs a call");
        };
        assert_eq!(
            call.args,
            [
                json!({ "lat": 1.5, "lng": 2.5 }),
                json!(NOON - 12 * 3_600_000)
            ]
        );
    }
}

#[cfg(test)]
mod rules_tests {
    //! Automations stored with rules (stored shape 2, DR-0071, DR-0074):
    //! read, listed, resolved, checked, and run.

    use std::collections::BTreeMap;

    use planrs_richtext::expression::NotUnderstood;
    use serde_json::{Value, json};

    use super::*;

    const DOC: &str = "0190a000-0000-7000-8000-00000000d0c1";
    const STATUS: &str = "0190a000-0000-7000-8000-00000000a001";
    const COMPLETED: &str = "0190a000-0000-7000-8000-00000000a002";
    const TASKS: &str = "0190a000-0000-7000-8000-0000000b10c1";

    fn property(id: &str) -> String {
        format!("<value doc=\"{DOC}\" property=\"{id}\"/>")
    }

    fn block(id: &str) -> String {
        format!("<value block=\"{id}\" doc=\"{DOC}\"/>")
    }

    fn document(inner: &str) -> String {
        format!("<expression v=\"1\">{inner}</expression>")
    }

    /// DR-0071's first example, stored as DR-0074 decision 8 stores it.
    fn close_when_done() -> Value {
        json!({
            "name": "Close when done",
            "rules": [{
                "on": document(&format!("{}.changed", block(TASKS))),
                "if": [document(&format!(
                    "{} != &quot;Done&quot; &amp;&amp; {}.all(|t| t.checked)",
                    property(STATUS),
                    block(TASKS)
                ))],
                "then": [
                    {
                        "kind": "set",
                        "target": { "value": { "doc": DOC, "property": STATUS } },
                        "value": document("<template>Done</template>")
                    },
                    {
                        "kind": "set",
                        "target": { "value": { "doc": DOC, "property": COMPLETED } },
                        "value": document("today")
                    },
                    {
                        "kind": "for_each",
                        "list": document(&block(TASKS)),
                        "item": "t",
                        "then": [{
                            "kind": "set",
                            "target": { "item": { "field": "checked" } },
                            "value": document("true")
                        }]
                    }
                ]
            }]
        })
    }

    fn labels() -> BTreeMap<String, String> {
        let name = |inner: &str| {
            let Ok(planrs_richtext::expression::Expression::Code(pieces)) =
                planrs_richtext::expression::read(&document(inner))
            else {
                unreachable!()
            };
            let [planrs_richtext::expression::Piece::Value(value)] = pieces.as_slice() else {
                unreachable!()
            };
            dsl::document::value_name(value)
        };
        BTreeMap::from([
            (name(&property(STATUS)), "Status".to_owned()),
            (name(&property(COMPLETED)), "Completed".to_owned()),
            (name(&block(TASKS)), "Tasks".to_owned()),
        ])
    }

    // FR-AUTO-150, FR-AUTO-206, FR-AUTO-217, FR-AUTO-008
    #[test]
    fn rules_are_read_as_documents_and_listed_as_written() {
        let automation = parse(&close_when_done()).unwrap();
        assert_eq!(automation.rules.len(), 1);
        let rule = &automation.rules[0];
        assert!(rule.on.is_some());
        assert_eq!(rule.conditions.len(), 1);
        assert!(matches!(
            &rule.then[0],
            RuleAction::Set { target: Target::Value(value), .. } if value.doc == DOC
        ));
        assert!(matches!(
            &rule.then[2],
            RuleAction::ForEach { then, .. }
                if matches!(&then[0], RuleAction::Set { target: Target::Item(_), .. })
        ));
        // Its WHEN is derived as read; its values are found by resolve.
        assert!(automation.context.is_empty() && automation.when.len() == 1);
        assert_eq!(unread(&close_when_done()), None);
        assert_eq!(
            listing_with(&automation, &labels()),
            "// Close when done\n\
             on #Tasks.changed {\n  \
             if #Status != \"Done\" && #Tasks.all(|t| t.checked) {\n    \
             #Status = `Done`;\n    \
             #Completed = today;\n    \
             for t in #Tasks {\n      \
             t.checked = true;\n    \
             }\n  \
             }\n\
             }\n"
        );
    }

    const PROGRESS: &str = "0190a000-0000-7000-8000-00000000a004";
    const TABLE: &str = "0190a000-0000-7000-8000-0000000b10c2";
    const ROW: &str = "0190a000-0000-7000-8000-000000000a01";
    const COLUMN: &str = "0190a000-0000-7000-8000-00000000c011";
    const META: &str = "0190a000-0000-7000-8000-00000000a005";

    /// What the documents hold: the page's properties, Tasks a checklist
    /// of it, and Table a table.
    fn lookup(value: &planrs_richtext::expression::ValueNode) -> Lookup {
        use planrs_richtext::expression::ValueAt;
        let named = |name: &str, stored: Value| Lookup::Found(property_handle(name, None, &stored));
        match &value.at {
            ValueAt::Property { property } if property == STATUS => {
                named("Status", json!({ "type": "string", "value": "Open" }))
            }
            ValueAt::Property { property } if property == COMPLETED => {
                named("Completed", json!({ "type": "date", "value": null }))
            }
            ValueAt::Property { property } if property == PROGRESS => named("Progress", json!(3)),
            ValueAt::Property { property } if property == META => named(
                "Meta",
                json!({ "type": "dict", "value": { "owner": "Ada" } }),
            ),
            ValueAt::Block { block } if block == TASKS => Lookup::Found(checklist_handle(TASKS)),
            ValueAt::Block { block } if block == TABLE => Lookup::Found(table_handle(
                TABLE,
                &[TableColumn {
                    id: COLUMN.to_owned(),
                    name: "Points".to_owned(),
                    value_type: ValueType::Integer,
                    item_type: None,
                }],
            )),
            ValueAt::Row { block, row } if block == TABLE && row == ROW => {
                Lookup::Found(table_row_handle(
                    ROW,
                    &[TableColumn {
                        id: COLUMN.to_owned(),
                        name: "Points".to_owned(),
                        value_type: ValueType::Integer,
                        item_type: None,
                    }],
                ))
            }
            ValueAt::Cell { block, row, column }
                if block == TABLE && row == ROW && column == COLUMN =>
            {
                Lookup::Found(table_cell_handle(
                    ROW,
                    &TableColumn {
                        id: COLUMN.to_owned(),
                        name: "Points".to_owned(),
                        value_type: ValueType::Integer,
                        item_type: None,
                    },
                ))
            }
            _ => Lookup::Gone,
        }
    }

    fn name_of(inner: &str) -> String {
        let Ok(planrs_richtext::expression::Expression::Code(pieces)) =
            planrs_richtext::expression::read(&document(inner))
        else {
            unreachable!()
        };
        let [planrs_richtext::expression::Piece::Value(value)] = pieces.as_slice() else {
            unreachable!()
        };
        dsl::document::value_name(value)
    }

    // FR-AUTO-218, FR-AUTO-158
    #[test]
    fn values_and_when_are_derived_from_the_nodes_each_once() {
        let automation = parse_with(&close_when_done(), DOC, &lookup).unwrap();
        let tasks = name_of(&block(TASKS));
        assert_eq!(
            automation.context.keys().cloned().collect::<Vec<_>>(),
            [
                name_of(&property(STATUS)),
                name_of(&property(COMPLETED)),
                tasks.clone()
            ]
            .into_iter()
            .collect::<std::collections::BTreeSet<_>>()
            .into_iter()
            .collect::<Vec<_>>()
        );
        assert_eq!(automation.context[&tasks], checklist_handle(TASKS));
        assert_eq!(automation.when, [Trigger::Changed { handle: tasks }]);
        assert_eq!(automation.rules[0].triggers, [0]);
    }

    // FR-AUTO-218, FR-AUTO-223: a table's values resolve natively through
    // `lookup`, and any legacy stored `tables` sidecar is tolerated and ignored.
    #[test]
    fn a_tables_values_resolve_natively_and_legacy_tables_field_is_tolerated() {
        let cell =
            format!("<value block=\"{TABLE}\" column=\"{COLUMN}\" doc=\"{DOC}\" row=\"{ROW}\"/>");
        let mut stored = close_when_done();
        stored["rules"][0]["if"] = json!([document(&format!("{cell} == 1"))]);
        let cell_name = name_of(&cell);
        let expected_handle = table_cell_handle(
            ROW,
            &TableColumn {
                id: COLUMN.to_owned(),
                name: "Points".to_owned(),
                value_type: ValueType::Integer,
                item_type: None,
            },
        );
        let native = parse_with(&stored, DOC, &lookup).unwrap();
        assert_eq!(native.context[&cell_name], expected_handle);
        // Legacy stored `tables` sidecar is tolerated without error and ignored
        // in favor of native resolution.
        stored["tables"] = json!({
            cell_name.clone(): property_handle("Stale", Some(ROW), &json!({ "type": "string" }))
        });
        let with_legacy = parse_with(&stored, DOC, &lookup).unwrap();
        assert_eq!(with_legacy.context[&cell_name], expected_handle);
    }

    // FR-AUTO-183, FR-AUTO-205: a formula watches what it reads, less what
    // it writes; a header on a value inside a dictionary watches it there.
    #[test]
    fn a_formula_watches_what_it_reads_and_a_key_is_watched_inside_its_value() {
        let formula = json!({
            "name": "Progress",
            "rules": [{
                "then": [{
                    "kind": "set",
                    "target": { "value": { "doc": DOC, "property": PROGRESS } },
                    "value": document(&format!(
                        "{}.count(|t| t.checked) + {}",
                        block(TASKS),
                        property(PROGRESS)
                    ))
                }]
            }]
        });
        let automation = parse_with(&formula, DOC, &lookup).unwrap();
        let tasks = name_of(&block(TASKS));
        assert!(automation.when.contains(&Trigger::Changed {
            handle: format!("{tasks}.checked")
        }));
        assert!(automation.when.iter().all(|trigger| !matches!(
            trigger,
            Trigger::Changed { handle } if handle.contains("_prop_")
        )));
        let mut keyed = close_when_done();
        keyed["rules"][0]["on"] = json!(document(&format!("{}.owner.changed", property(META))));
        let automation = parse_with(&keyed, DOC, &lookup).unwrap();
        let status = name_of(&property(META));
        assert_eq!(
            automation.when,
            [Trigger::Changed {
                handle: format!("{status}.owner")
            }]
        );
        assert_eq!(
            automation.locations_at(&format!("{status}.owner")).unwrap()[0].path,
            ["owner"]
        );
    }

    /// A rule of `on` (a header's inner XML), no condition, and `then`.
    fn rule(on: Option<&str>, then: &Value) -> Value {
        let mut rule = json!({ "then": then });
        if let Some(on) = on {
            rule["on"] = json!(document(on));
        }
        rule
    }

    fn set(id: &str, value: &str) -> Value {
        json!({
            "kind": "set",
            "target": { "value": { "doc": DOC, "property": id } },
            "value": document(value)
        })
    }

    fn rules(rules: &Value) -> Automation {
        parse_with(&json!({ "name": "Rules", "rules": rules }), DOC, &lookup).unwrap()
    }

    /// Each problem as `(rule, part, message)`.
    fn problems_of(automation: &Automation) -> Vec<(Option<usize>, Part, String)> {
        analyze(automation)
            .err()
            .unwrap_or_default()
            .into_iter()
            .map(|problem| (problem.rule, problem.part, problem.message))
            .collect()
    }

    // FR-AUTO-151, FR-AUTO-152, FR-AUTO-198, FR-AUTO-182
    #[test]
    fn rules_are_refused_by_rule_and_part() {
        let tasks_changed = format!("{}.changed", block(TASKS));
        let analysis = analyze(&parse_with(&close_when_done(), DOC, &lookup).unwrap()).unwrap();
        assert!(analysis.runs_offline && !analysis.needs_server);
        assert_eq!(analysis.writes.len(), 3);

        // FR-AUTO-151: no rule; a header beside none; two formulas.
        assert!(
            problems_of(&rules(&json!([])))
                .iter()
                .any(|(rule, part, _)| rule.is_none() && *part == Part::Definition)
        );
        let mixed = rules(&json!([
            rule(
                Some(&tasks_changed),
                &json!([set(STATUS, "<template>a</template>")])
            ),
            rule(None, &json!([set(PROGRESS, "1")]))
        ]));
        assert!(
            problems_of(&mixed)
                .iter()
                .any(|(rule, _, message)| *rule == Some(1) && message.contains("no header"))
        );
        let two = rules(&json!([
            rule(None, &json!([set(PROGRESS, "1")])),
            rule(None, &json!([set(STATUS, "<template>a</template>")]))
        ]));
        assert!(
            problems_of(&two)
                .iter()
                .any(|(rule, _, message)| *rule == Some(1) && message.contains("one rule"))
        );

        // Question 12: one schedule, and no zone on every, until T3.
        let schedules = rules(&json!([
            rule(
                Some("every(time.hour)"),
                &json!([set(STATUS, "<template>a</template>")])
            ),
            rule(
                Some("schedule(&quot;0 9 * * *&quot;)"),
                &json!([set(PROGRESS, "1")])
            )
        ]));
        assert!(
            problems_of(&schedules)
                .iter()
                .any(|(rule, part, _)| *rule == Some(1) && *part == Part::Header)
        );
        let zoned = rules(&json!([rule(
            Some("every(time.hour, &quot;Europe/Paris&quot;)"),
            &json!([set(STATUS, "<template>a</template>")])
        )]));
        assert!(
            problems_of(&zoned)
                .iter()
                .any(|(_, part, message)| *part == Part::Header && message.contains("zone"))
        );

        // Question 3: two rules setting one value.
        let twice = rules(&json!([
            rule(
                Some(&tasks_changed),
                &json!([set(STATUS, "<template>a</template>")])
            ),
            rule(
                Some(&format!("{}.changed", property(PROGRESS))),
                &json!([set(STATUS, "<template>b</template>")])
            )
        ]));
        assert_eq!(
            problems_of(&twice),
            [(
                Some(1),
                Part::Action(0),
                format!(
                    "writes {}, which rule 1 writes too: rules read one snapshot, so the later \
                     would replace the earlier; write it in one rule",
                    name_of(&property(STATUS))
                )
            )]
        );

        // FR-AUTO-182: a formula is assignments only, none reading another's target.
        let formula = rules(&json!([{
            "if": [document("true")],
            "then": [
                set(PROGRESS, &format!("{}.count()", block(TASKS))),
                set(STATUS, &format!("text({})", property(PROGRESS)))
            ]
        }]));
        let found = problems_of(&formula);
        assert!(
            found
                .iter()
                .any(|(_, part, message)| *part == Part::Condition(0)
                    && message.contains("inside the value"))
        );
        assert!(
            found
                .iter()
                .any(|(_, part, message)| *part == Part::Action(1)
                    && message.contains(&format!("write ({}.count())", name_of(&block(TASKS)))))
        );
    }

    // FR-AUTO-123, FR-AUTO-175, FR-AUTO-155
    #[test]
    fn missing_values_loops_and_other_pages_are_refused() {
        let gone = "0190a000-0000-7000-8000-00000000dead";
        let missing = rules(&json!([rule(
            Some(&format!("{}.changed", block(TASKS))),
            &json!([set(gone, "1")])
        )]));
        assert!(
            problems_of(&missing)
                .iter()
                .any(|(rule, _, message)| *rule == Some(0) && message.contains("a missing value"))
        );
        // FR-AUTO-248 (DR-0079): same-rule in-place update is allowed (runs once
        // under FR-AUTO-013), while a cross-rule watch/write cycle between two
        // rules in the same automation is refused at each conflicting header.
        let same_rule = rules(&json!([rule(
            Some(&format!("{}.changed", property(STATUS))),
            &json!([set(STATUS, "<template>a</template>")])
        )]));
        assert!(conflicts("a", &same_rule, &[]).is_empty());
        let cross_rule_cycle = rules(&json!([
            rule(
                Some(&format!("{}.changed", property(STATUS))),
                &json!([set(PROGRESS, "1")])
            ),
            rule(
                Some(&format!("{}.changed", property(PROGRESS))),
                &json!([set(STATUS, "<template>Done</template>")])
            )
        ]));
        let cross_conflicts = conflicts("a", &cross_rule_cycle, &[]);
        assert_eq!(cross_conflicts.len(), 2, "{cross_conflicts:?}");
        assert_eq!(
            (cross_conflicts[0].rule, cross_conflicts[0].part),
            (Some(0), Part::Header)
        );
        assert!(cross_conflicts[0].message.contains("rule 2 writes"));
        assert_eq!(
            (cross_conflicts[1].rule, cross_conflicts[1].part),
            (Some(1), Part::Header)
        );
        assert!(cross_conflicts[1].message.contains("rule 1 writes"));
        // A header on another page's value is refused at the event.
        let other = "0190a000-0000-7000-8000-00000000d0c2";
        let elsewhere = rules(&json!([rule(
            Some(&format!(
                "<value doc=\"{other}\" property=\"{STATUS}\"/>.changed"
            )),
            &json!([set(PROGRESS, "1")])
        )]));
        assert!(
            problems_of(&elsewhere)
                .iter()
                .any(|(rule, part, _)| *rule == Some(0) && *part == Part::Header)
        );
        // DR-0074 decision 8: a header holds no change's value, user, or item.
        let old = rules(&json!([rule(
            Some(&format!(
                "<value doc=\"{DOC}\" of=\"old\" property=\"{STATUS}\"/>.changed"
            )),
            &json!([set(PROGRESS, "1")])
        )]));
        assert!(
            problems_of(&old)
                .iter()
                .any(|(rule, part, message)| *rule == Some(0)
                    && *part == Part::Header
                    && message.starts_with("A header names a value, never old(…)"))
        );
    }

    // The T1 review's low items: a path on a value whose type is not
    // known, and a list function called as a function keeps its items.
    #[test]
    fn untyped_values_take_paths_and_list_functions_keep_items_either_way() {
        use dsl::header::{Event, HeaderContext, read_header};
        use dsl::scope::{Part as Of, origin_of};
        let tasks = name_of(&block(TASKS));
        for ty in [dsl::Type::Any, dsl::Type::List { item: None }] {
            let env = dsl::Env::from([(tasks.clone(), ty)]);
            let context = HeaderContext {
                env: &env,
                page: DOC,
                now: 0,
            };
            let read = read_header(
                &format!("{tasks}.checked.changed, {tasks}.a.b.changed"),
                context,
            );
            assert_eq!(
                read.header.map(|header| header.events),
                Some(vec![
                    Event::Changed {
                        value: tasks.clone(),
                        field: Some("checked".to_owned()),
                        keys: Vec::new()
                    },
                    Event::Changed {
                        value: tasks.clone(),
                        field: None,
                        keys: vec!["a".to_owned(), "b".to_owned()]
                    }
                ]),
                "{:?}",
                read.diagnostics
            );
        }
        let origin = origin_of(&format!("filter(edited({tasks}), |t| t.checked)")).unwrap();
        assert_eq!((origin.value, origin.part), (tasks, Of::Edited));
    }

    // FR-AUTO-129: a copy's automations name the copy and its copied rows;
    // another page's values, and the text, stay as they are.
    #[test]
    fn a_copy_names_the_copy_and_its_rows() {
        const COPY: &str = "0190a000-0000-7000-8000-00000000c0b1";
        const ROW_COPY: &str = "0190a000-0000-7000-8000-000000000b01";
        const OTHER: &str = "0190a000-0000-7000-8000-00000000d0c2";
        let cell =
            format!("<value block=\"{TABLE}\" column=\"{COLUMN}\" doc=\"{DOC}\" row=\"{ROW}\"/>");
        let mut stored = close_when_done();
        stored["rules"][0]["if"] = json!([document(&format!(
            "{cell} == 1 &amp;&amp; <value doc=\"{OTHER}\" property=\"{STATUS}\"/> != 2"
        ))]);
        let ids = BTreeMap::from([
            (DOC.to_owned(), COPY.to_owned()),
            (ROW.to_owned(), ROW_COPY.to_owned()),
        ]);
        let copied = rewrite_ids(&stored, &ids);
        let automation = parse(&copied).unwrap();
        let values = rule_values(&automation);
        let pages: std::collections::BTreeSet<String> =
            values.iter().map(|value| value.doc.clone()).collect();
        assert_eq!(pages, [COPY.to_owned(), OTHER.to_owned()].into());
        assert!(values.iter().any(|value| {
            value.doc == COPY
                && matches!(
                    &value.at,
                    planrs_richtext::expression::ValueAt::Cell { block, row, column }
                        if block == TABLE && row == ROW_COPY && column == COLUMN
                )
        }));
        assert_eq!(
            copied["rules"][0]["then"][0]["target"]["value"]["doc"],
            json!(COPY)
        );
        // Shape 1 is given back as it is.
        let legacy = json!({ "name": "x", "when": [], "context": { "a": { "kind": "property", "name": DOC } } });
        assert_eq!(rewrite_ids(&legacy, &ids), legacy);
    }

    // The T1 review's test cases: a header's edge cases, the change's
    // functions out of scope in each kind of rule, and a lambda's item
    // shadowing another.
    #[test]
    fn t1_review_cases() {
        use dsl::document::{check_rule_document, import};
        use dsl::header::{Event, HeaderContext, When, read_header};
        use dsl::scope::{FORMULA, Rule as Scope};
        let tasks = name_of(&block(TASKS));
        let status = name_of(&property(STATUS));
        let env = dsl::Env::from([
            (tasks.clone(), checklist_handle(TASKS).ty()),
            (status.clone(), dsl::Type::String),
        ]);
        let context = HeaderContext {
            env: &env,
            page: DOC,
            now: 0,
        };
        let read = |header: &str| read_header(header, context);
        // The stored form of an `at` is read.
        assert_eq!(
            read("at(\"2027-01-01T09:00\")")
                .header
                .map(|header| header.events),
            Some(vec![Event::Schedule(dsl::header::Timing {
                when: When::At("2027-01-01T09:00".to_owned()),
                zone: None,
            })])
        );
        for refused in [
            "schedule(\"0 9 * * *\", zone)",
            "schedule(\"0 9 * * *\", \"\")",
            "schedule(\"0 9 * * *\", \"UTC\", \"x\")",
            "every(600000 * time.minute)",
        ] {
            assert!(read(refused).header.is_none(), "{refused}");
        }
        // The change's functions out of scope: a header with a schedule, a
        // header on two values, a formula.
        let catalog = plugins::PluginCatalog::default();
        let refused = |rhai: &str, rule: &Scope| {
            let document = import(rhai, None).unwrap();
            check_rule_document(&document, None, &env, None, &catalog, rule)
                .diagnostics
                .iter()
                .any(|diagnostic| diagnostic.severity == dsl::Severity::Error)
        };
        let scheduled = Scope {
            schedule: true,
            ..Scope::default()
        };
        for call in ["added", "removed", "edited", "old"] {
            let rhai = format!("{call}({tasks})");
            for rule in [&scheduled, &Scope::default(), &FORMULA] {
                assert!(refused(&rhai, rule), "{rhai} in {rule:?}");
            }
        }
        // A lambda's item never shadows another, so `old(t.checked)` names
        // one item only: the inner `t` is refused.
        let scoped = Scope {
            scope: Some(tasks.clone()),
            ..Scope::default()
        };
        let document = import(
            &format!("added({tasks}).any(|t| {status} != \"\" && [1].any(|t| old(t.checked)))"),
            None,
        )
        .unwrap();
        let found = check_rule_document(&document, None, &env, None, &catalog, &scoped);
        assert!(
            found
                .diagnostics
                .iter()
                .any(|diagnostic| diagnostic.message.contains("call the item something else")),
            "{found:?}"
        );
    }

    // DR-0074 decision 9 (decision 7 of its delivery plan): a rule's
    // document's and a header's problems name values as the writer knows
    // them, never by their ids.
    #[test]
    fn a_rules_problems_name_values_by_their_labels() {
        use dsl::document::{check_rule_document_with, import};
        use dsl::header::{HeaderContext, check_header_with};
        let status = name_of(&property(STATUS));
        let labels = BTreeMap::from([(status.clone(), "Status".to_owned())]);
        let env = dsl::Env::from([(status.clone(), dsl::Type::String)]);
        let catalog = plugins::PluginCatalog::default();
        let document = import(&format!("old({status}) != {status}"), None).unwrap();
        let found = check_rule_document_with(
            &document,
            (None, &env, None),
            &catalog,
            &dsl::scope::Rule::default(),
            &labels,
        );
        assert!(!found.diagnostics.is_empty());
        assert!(
            found
                .diagnostics
                .iter()
                .all(|diagnostic| !diagnostic.message.contains("v_"))
        );
        assert!(
            found
                .diagnostics
                .iter()
                .any(|diagnostic| diagnostic.message.contains("Status"))
        );
        let header = import(&format!("{status}.added"), None).unwrap();
        let context = HeaderContext {
            env: &env,
            page: DOC,
            now: 0,
        };
        let read = check_header_with(&header, context, &labels);
        assert!(read.header.is_none());
        assert!(
            read.diagnostics
                .iter()
                .all(|diagnostic| !diagnostic.message.contains("v_"))
        );
    }

    // FR-AUTO-208, FR-AUTO-215, FR-AUTO-002
    #[test]
    fn a_rule_not_understood_is_newer_or_damaged_and_never_read() {
        let with = |path: &str, value: Value| {
            let mut stored = close_when_done();
            *stored.pointer_mut(path).unwrap() = value;
            stored
        };
        let newer = with("/rules/0/if/0", json!("<expression v=\"2\">x</expression>"));
        let unread_newer = unread(&newer).unwrap();
        assert_eq!(unread_newer.why, NotUnderstood::Newer);
        assert_eq!(
            unread_newer.message,
            "rule 1's condition 1 is written by a newer version of the app"
        );
        assert!(parse(&newer).is_err());
        let damaged = with("/rules/0/then/1/value", json!("today"));
        assert_eq!(unread(&damaged).unwrap().why, NotUnderstood::Damaged);
        let target = with("/rules/0/then/0/target", json!({ "value": { "doc": DOC } }));
        assert_eq!(
            unread(&target).unwrap().message,
            "rule 1's action 1's target is damaged"
        );
        let mut field = close_when_done();
        field["rules"][0]["unless"] = json!([]);
        assert_eq!(unread(&field).unwrap().why, NotUnderstood::Newer);
        let kind = with("/rules/0/then/1/kind", json!("toggle"));
        assert_eq!(unread(&kind).unwrap().why, NotUnderstood::Newer);
        // Shape 1 is never told so: it has no rules.
        assert_eq!(unread(&json!({ "name": "x", "when": [] })), None);
    }
}

#[cfg(test)]
mod worked_examples {
    //! DR-0071's worked examples, rewritten against the real model from the
    //! proof of concept's table test (branch `planrs-poc-scopes`,
    //! `2e50b104`, `poc/tests.rs`): each stored as rules, each step a change
    //! of the page and what the run came to, rule by rule.

    use std::collections::BTreeMap;

    use serde_json::{Value, json};

    use super::*;

    const DOC: &str = "0190a000-0000-7000-8000-00000000d0c1";
    const TASKS: &str = "0190a000-0000-7000-8000-0000000b10c1";
    const RELEASES: &str = "0190a000-0000-7000-8000-0000000b10c2";
    const COL_STATUS: &str = "0190a000-0000-7000-8000-00000000c001";
    const COL_TAGS: &str = "0190a000-0000-7000-8000-00000000c002";
    const OTHER_PAGE: &str = "0190a000-0000-7000-8000-00000000d0c2";
    /// 2026-12-03 12:00 UTC.
    const NOON: i64 = 1_796_299_200_000;

    fn release_columns() -> Vec<TableColumn> {
        vec![
            TableColumn {
                id: COL_STATUS.to_owned(),
                name: "Status".to_owned(),
                value_type: ValueType::String,
                item_type: None,
            },
            TableColumn {
                id: COL_TAGS.to_owned(),
                name: "Tags".to_owned(),
                value_type: ValueType::List,
                item_type: Some(ValueType::String),
            },
        ]
    }

    /// The page's properties: name, id, type.
    const PROPERTIES: [(&str, &str, &str); 8] = [
        ("Status", "0190a000-0000-7000-8000-00000000a001", "string"),
        ("Completed", "0190a000-0000-7000-8000-00000000a002", "date"),
        (
            "Progress",
            "0190a000-0000-7000-8000-00000000a003",
            "integer",
        ),
        ("Activity", "0190a000-0000-7000-8000-00000000a004", "string"),
        ("Due", "0190a000-0000-7000-8000-00000000a005", "date"),
        ("Log", "0190a000-0000-7000-8000-00000000a006", "list"),
        ("Newly", "0190a000-0000-7000-8000-00000000a007", "integer"),
        ("Flag", "0190a000-0000-7000-8000-00000000a008", "string"),
    ];

    fn node(name: &str, of: Option<&str>) -> String {
        let of = of.map_or_else(String::new, |of| format!(" of=\"{of}\""));
        if name == "Tasks" {
            return format!("<value block=\"{TASKS}\" doc=\"{DOC}\"{of}/>");
        }
        if name == "Releases" {
            return format!("<value block=\"{RELEASES}\" doc=\"{DOC}\"{of}/>");
        }
        let (_, id, _) = PROPERTIES
            .iter()
            .find(|(named, ..)| *named == name)
            .unwrap();
        format!("<value doc=\"{DOC}\"{of} property=\"{id}\"/>")
    }

    /// A document of `text`, each `#Name` a value's node, `old(#Name)` (and
    /// `added`, `removed`, `edited`) its change's, and `.#ColStatus` /
    /// `.#ColTags` column chips.
    fn doc(text: &str) -> String {
        let mut xml = text
            .replace('&', "&amp;")
            .replace('<', "&lt;")
            .replace('>', "&gt;")
            .replace('"', "&quot;");
        // Another page's value, read and never watched (FR-AUTO-155).
        xml = xml.replace(
            "#Other",
            &format!(
                "<value doc=\"{OTHER_PAGE}\" property=\"{}\"/>",
                PROPERTIES[0].1
            ),
        );
        xml = xml
            .replace(".#ColStatus", &format!(".<column id=\"{COL_STATUS}\"/>"))
            .replace(".#ColTags", &format!(".<column id=\"{COL_TAGS}\"/>"));
        for name in ["Tasks", "Releases"]
            .into_iter()
            .chain(PROPERTIES.iter().map(|(name, ..)| *name))
        {
            for of in ["old", "added", "removed", "edited"] {
                xml = xml.replace(&format!("{of}(#{name})"), &node(name, Some(of)));
            }
            xml = xml.replace(&format!("#{name}"), &node(name, None));
        }
        format!("<expression v=\"1\">{xml}</expression>")
    }

    fn target(name: &str) -> Value {
        let (_, id, _) = PROPERTIES
            .iter()
            .find(|(named, ..)| *named == name)
            .unwrap();
        json!({ "value": { "doc": DOC, "property": id } })
    }

    /// `#Name = value` or `#Name += value` (an addition to a list).
    fn write(line: &str) -> Value {
        let (append, (name, value)) = match line.split_once(" += ") {
            Some(split) => (true, split),
            None => (false, line.split_once(" = ").unwrap()),
        };
        json!({
            "kind": if append { "append" } else { "set" },
            "target": target(name.trim_start_matches('#')),
            "value": doc(value)
        })
    }

    /// A rule: its header (none for a formula), its conditions, its writes.
    fn rule(on: Option<&str>, conditions: &[&str], then: &[Value]) -> Value {
        let mut rule = json!({
            "if": conditions.iter().map(|condition| doc(condition)).collect::<Vec<_>>(),
            "then": then
        });
        if let Some(on) = on {
            rule["on"] = json!(doc(on));
        }
        rule
    }

    fn lookup(value: &planrs_richtext::expression::ValueNode) -> Lookup {
        use planrs_richtext::expression::ValueAt;
        match &value.at {
            ValueAt::Block { block } if block == TASKS => Lookup::Found(checklist_handle(TASKS)),
            ValueAt::Block { block } if block == RELEASES => {
                Lookup::Found(table_handle(RELEASES, &release_columns()))
            }
            ValueAt::Property { property } => PROPERTIES
                .iter()
                .find(|(_, id, _)| id == property)
                .map_or(Lookup::Gone, |(name, _, ty)| {
                    Lookup::Found(property_handle(name, None, &json!({ "type": ty })))
                }),
            _ => Lookup::Gone,
        }
    }

    /// The page at one moment: its properties' values, its checklist entries
    /// (`id`, ticked, label), and its Releases table rows (`id`, status, tags).
    #[derive(Clone, Default)]
    struct Page {
        properties: BTreeMap<&'static str, Value>,
        entries: Vec<(&'static str, bool, &'static str)>,
        rows: Vec<(&'static str, &'static str, Vec<&'static str>)>,
    }

    impl Page {
        fn with(&self, name: &'static str, value: Value) -> Self {
            let mut page = self.clone();
            page.properties.insert(name, value);
            page
        }

        fn entries(&self, entries: &[(&'static str, bool, &'static str)]) -> Self {
            Self {
                entries: entries.to_vec(),
                ..self.clone()
            }
        }

        fn rows(&self, rows: &[(&'static str, &'static str, &[&'static str])]) -> Self {
            Self {
                rows: rows
                    .iter()
                    .map(|(id, status, tags)| (*id, *status, tags.to_vec()))
                    .collect(),
                ..self.clone()
            }
        }

        fn stored(&self) -> BTreeMap<Location, Value> {
            let mut stored: BTreeMap<Location, Value> = self
                .properties
                .iter()
                .map(|(name, value)| {
                    let (_, _, ty) = PROPERTIES.iter().find(|(named, ..)| named == name).unwrap();
                    (
                        Location::property(None, (*name).to_owned()),
                        json!({ "type": ty, "value": value }),
                    )
                })
                .collect();
            for (id, checked, label) in &self.entries {
                stored.insert(
                    Location::field(entry(id), "checked".to_owned()),
                    json!(checked),
                );
                stored.insert(Location::field(entry(id), "label".to_owned()), json!(label));
            }
            for (id, status, tags) in &self.rows {
                stored.insert(
                    Location::field(row_id(id), COL_STATUS.to_owned()),
                    json!({ "type": "string", "value": status }),
                );
                stored.insert(
                    Location::field(row_id(id), COL_TAGS.to_owned()),
                    json!({ "type": "list", "item_type": "string", "value": tags }),
                );
            }
            stored
        }

        fn members(&self) -> Vec<BTreeMap<String, Slot>> {
            self.entries
                .iter()
                .map(|(id, ..)| {
                    let Handle::Object { fields, .. } = entry_handle(&entry(id)) else {
                        unreachable!()
                    };
                    fields
                })
                .collect()
        }

        fn row_members(&self) -> Vec<BTreeMap<String, Slot>> {
            let columns = release_columns();
            self.rows
                .iter()
                .map(|(id, ..)| {
                    let Handle::Object { fields, .. } = table_row_handle(&row_id(id), &columns)
                    else {
                        unreachable!()
                    };
                    fields
                })
                .collect()
        }
    }

    fn entry(id: &str) -> String {
        format!("0190a000-0000-7000-8000-0000000e00{id}")
    }

    fn row_id(id: &str) -> String {
        format!("0190a000-0000-7000-8000-0000000f00{id}")
    }

    /// One step: the page before and after a change, or a schedule due.
    enum Step {
        Change(Page, Page),
        Due(Page),
    }

    /// What a step came to, as the proof of concept's report prints it.
    fn outcome(automation: &Automation, step: &Step) -> String {
        let lists = |page: &Page| -> Members {
            automation
                .context
                .iter()
                .filter_map(|(name, handle)| match handle {
                    Handle::List { block, .. } if block == TASKS => {
                        Some((name.clone(), page.members()))
                    }
                    Handle::List { block, .. } if block == RELEASES => {
                        Some((name.clone(), page.row_members()))
                    }
                    _ => None,
                })
                .collect()
        };
        let (after, previous, before, fired) = match step {
            Step::Change(was, is) => {
                let stored = is.stored();
                let old = was.stored();
                let previous: BTreeMap<Location, Option<Value>> = stored
                    .keys()
                    .chain(old.keys())
                    .filter(|location| stored.get(*location) != old.get(*location))
                    .map(|location| (location.clone(), old.get(location).cloned()))
                    .collect();
                let fired = fired_in(automation, &stored, &previous, &lists(is), &lists(was));
                (is, previous, lists(was), fired)
            }
            Step::Due(page) => (page, BTreeMap::new(), lists(page), Some(Fired::Schedule)),
        };
        let Some(fired) = fired else {
            return "—".to_owned();
        };
        match run_in(
            automation,
            &after.stored(),
            &previous,
            &lists(after),
            &before,
            &fired,
            NOON,
        ) {
            Err(failure) => {
                let problem = &failure.problems[0];
                let message = problem.message.lines().next().unwrap_or_default();
                format!("failed: rule {}: {message}", problem.rule.unwrap_or(0) + 1)
            }
            Ok(Outcome::Rules { rules, .. }) => rules
                .iter()
                .map(|run| match run.skipped {
                    Some(condition) => {
                        format!(
                            "rule {} skipped (if {} is false)",
                            run.rule + 1,
                            condition + 1
                        )
                    }
                    None if run.writes.is_empty() => {
                        format!("rule {} ran, wrote nothing", run.rule + 1)
                    }
                    None => format!(
                        "rule {} ran: {}",
                        run.rule + 1,
                        run.writes
                            .iter()
                            .map(|write| {
                                let value = write.value.as_ref().map_or(Value::Null, |value| {
                                    value.get("value").cloned().unwrap_or_else(|| value.clone())
                                });
                                let place =
                                    write.block.as_deref().map_or_else(String::new, |block| {
                                        let kind = if block.contains("000f00") {
                                            "row"
                                        } else {
                                            "entry"
                                        };
                                        format!("{kind} {}.", &block[block.len() - 2..])
                                    });
                                let property = match write.property.as_str() {
                                    COL_STATUS => "Status",
                                    COL_TAGS => "Tags",
                                    other => other,
                                };
                                format!("{place}{property} = {value}")
                            })
                            .collect::<Vec<_>>()
                            .join("; ")
                    ),
                })
                .collect::<Vec<_>>()
                .join(" | "),
            Ok(other) => format!("{other:?}"),
        }
    }

    struct Case {
        id: &'static str,
        rules: Value,
        steps: Vec<(Step, &'static str)>,
    }

    fn cases() -> Vec<Case> {
        let open = Page::default()
            .with("Status", json!("Open"))
            .with("Activity", json!("Log"))
            .with("Log", json!([]))
            .entries(&[("01", false, "Write docs"), ("02", false, "Ship")]);
        let one = open.entries(&[("01", true, "Write docs"), ("02", false, "Ship")]);
        let both = open.entries(&[("01", true, "Write docs"), ("02", true, "Ship")]);
        let done = both.with("Status", json!("Done"));
        let added = done.entries(&[
            ("01", true, "Write docs"),
            ("02", true, "Ship"),
            ("03", false, "Hotfix"),
        ]);
        vec![
            // 1. Close when done.
            Case {
                id: "1",
                rules: json!([rule(
                    Some("#Tasks.changed"),
                    &["#Status != \"Done\" && #Tasks.all(|t| t.checked)"],
                    &[write("#Status = `Done`"), write("#Completed = today")]
                )]),
                steps: vec![
                    (
                        Step::Change(open.clone(), one.clone()),
                        "rule 1 skipped (if 1 is false)",
                    ),
                    (
                        Step::Change(one.clone(), both.clone()),
                        "rule 1 ran: Status = \"Done\"; Completed = \"2026-12-03\"",
                    ),
                    (
                        Step::Change(done.clone(), done.with("Progress", json!(1))),
                        "—",
                    ),
                ],
            },
            // 2. Reopen when something new comes in.
            Case {
                id: "2",
                rules: json!([rule(
                    Some("#Tasks.changed"),
                    &["#Status == \"Done\" && (added(#Tasks) || !#Tasks.all(|t| t.checked))"],
                    &[write("#Status = \"In progress\"")]
                )]),
                steps: vec![
                    (
                        Step::Change(done.clone(), added.clone()),
                        "rule 1 ran: Status = \"In progress\"",
                    ),
                    (
                        Step::Change(open.clone(), one.clone()),
                        "rule 1 skipped (if 1 is false)",
                    ),
                ],
            },
            // 3. Progress, a formula: it watches the ticks and the entries.
            Case {
                id: "3",
                rules: json!([rule(
                    None,
                    &[],
                    &[write(
                        "#Progress = if #Tasks { #Tasks.count(|t| t.checked) * 100 / #Tasks.count() } else { 0 }"
                    )]
                )]),
                steps: vec![
                    (
                        Step::Change(open.clone(), one.clone()),
                        "rule 1 ran: Progress = 50",
                    ),
                    // `if #Tasks` reads only which entries there are, so a
                    // label's change runs nothing (DR-0071 decision 7).
                    (
                        Step::Change(
                            one.clone(),
                            one.entries(&[("01", true, "Docs v2"), ("02", false, "Ship")]),
                        ),
                        "—",
                    ),
                    (
                        Step::Change(both, open.entries(&[])),
                        "rule 1 ran: Progress = 0",
                    ),
                ],
            },
            // 4. A log of what was added and removed.
            Case {
                id: "4",
                rules: json!([rule(
                    Some("#Tasks.added, #Tasks.removed"),
                    &[],
                    &[write(
                        "#Activity = #Activity + \"\\nAdded: \" + added(#Tasks).map(|t| t.label).join(\", \") + \"\\nRemoved: \" + removed(#Tasks).map(|t| t.label).join(\", \")"
                    )]
                )]),
                steps: vec![
                    (
                        Step::Change(done.clone(), added.clone()),
                        "rule 1 ran: Activity = \"Log\\nAdded: Hotfix\\nRemoved: \"",
                    ),
                    (Step::Change(open.clone(), one.clone()), "—"),
                ],
            },
            // 5. Overdue: on its date, and every day at midnight.
            Case {
                id: "5",
                rules: json!([rule(
                    Some("#Due.changed, schedule(\"0 0 * * *\")"),
                    &["#Due < today && #Status != \"Done\""],
                    &[write("#Status = \"Overdue\"")]
                )]),
                steps: vec![
                    (
                        Step::Change(open.clone(), open.with("Due", json!("2026-12-24"))),
                        "rule 1 skipped (if 1 is false)",
                    ),
                    (
                        Step::Due(open.with("Due", json!("2026-12-01"))),
                        "rule 1 ran: Status = \"Overdue\"",
                    ),
                ],
            },
            // 8b. Newly ticked, through an item read as it was: an entry the
            // change added was not ticked before (the T1 review, item 3).
            Case {
                id: "8b",
                rules: json!([rule(
                    Some("#Tasks.checked.changed"),
                    &[],
                    &[write(
                        "#Newly = #Tasks.count(|t| t.checked && !old(t.checked))"
                    )]
                )]),
                steps: vec![
                    (
                        Step::Change(open.clone(), one.clone()),
                        "rule 1 ran: Newly = 1",
                    ),
                    (
                        Step::Change(
                            one.clone(),
                            one.entries(&[
                                ("01", true, "Write docs"),
                                ("02", false, "Ship"),
                                ("03", true, "Hotfix"),
                            ]),
                        ),
                        "rule 1 ran: Newly = 1",
                    ),
                ],
            },
            // 8c. An item that carries what it was is compared, found, made
            // unique, and written as text as it is now (FR-AUTO-221).
            Case {
                id: "8c",
                rules: json!([rule(
                    Some("#Tasks.checked.changed"),
                    &[],
                    &[write(
                        "#Flag = text(#Tasks.unique().count()) \
                         + \" \" + text(#Tasks.has(#{ checked: false, label: \"Same\" })) \
                         + \" \" + text(#Tasks.find(|t| t.label == \"Ship\") == #{ checked: true, label: \"Ship\" }) \
                         + \" \" + text(#Tasks.count(|t| old(t.checked))) \
                         + \" \" + text(#Tasks.find(|t| t.label == \"Ship\"))"
                    )]
                )]),
                steps: vec![(
                    Step::Change(
                        open.entries(&[
                            ("01", true, "Same"),
                            ("02", false, "Same"),
                            ("03", false, "Ship"),
                        ]),
                        open.entries(&[
                            ("01", false, "Same"),
                            ("02", false, "Same"),
                            ("03", true, "Ship"),
                        ]),
                    ),
                    r#"rule 1 ran: Flag = "2 true true 1 #{\"checked\": true, \"label\": \"Ship\"}""#,
                )],
            },
            // 8d. A For each's item likewise (FR-AUTO-221), and as it was
            // (FR-AUTO-167).
            Case {
                id: "8d",
                rules: json!([{
                    "on": doc("#Tasks.checked.changed"),
                    "if": [],
                    "then": [{
                        "kind": "for_each",
                        "list": doc("#Tasks"),
                        "item": "t",
                        "then": [{
                            "kind": "set",
                            "target": { "item": { "field": "label" } },
                            "value": "<expression v=\"1\">text(<item field=\"checked\" of=\"old\"/>) \
                                      + &quot; &quot; + text(t == #{ checked: <item field=\"checked\"/>, \
                                      label: <item field=\"label\"/> }) + &quot; &quot; + text(t)</expression>"
                        }]
                    }]
                }]),
                steps: vec![(
                    Step::Change(open.clone(), one.clone()),
                    "rule 1 ran: \
                     entry 01.label = \"false true #{\\\"checked\\\": true, \\\"label\\\": \\\"Write docs\\\"}\"; \
                     entry 02.label = \"false true #{\\\"checked\\\": false, \\\"label\\\": \\\"Ship\\\"}\"",
                )],
            },
            // A For each writes each entry's field.
            Case {
                id: "for each",
                rules: json!([{
                    "on": doc("#Status.changed"),
                    "if": [doc("#Status == \"Done\"")],
                    "then": [{
                        "kind": "for_each",
                        "list": doc("#Tasks"),
                        "item": "t",
                        "then": [{
                            "kind": "set",
                            "target": { "item": { "field": "checked" } },
                            "value": doc("true")
                        }]
                    }]
                }]),
                steps: vec![(
                    Step::Change(open.clone(), open.with("Status", json!("Done"))),
                    "rule 1 ran: entry 01.checked = true; entry 02.checked = true",
                )],
            },
            // 11. Two rules adding to one list both add (FR-AUTO-197), each
            // reading the one snapshot (FR-AUTO-172).
            Case {
                id: "11",
                rules: json!([
                    rule(Some("#Tasks.added"), &[], &[write("#Log += `added`")]),
                    rule(
                        Some("#Tasks.changed"),
                        &["#Log.count() == 0"],
                        &[write("#Log += `changed`")]
                    )
                ]),
                steps: vec![(
                    Step::Change(done, added),
                    "rule 1 ran: Log = [\"added\"] | rule 2 ran: Log = [\"added\",\"changed\"]",
                )],
            },
            // 7. A morning flag on weekdays, on the server's schedule.
            Case {
                id: "7",
                rules: json!([rule(
                    Some("schedule(\"0 9 * * 1-5\")"),
                    &[],
                    &[write(
                        "#Flag = text(#Tasks.count(|t| !t.checked)) + \" open tasks\""
                    )]
                )]),
                steps: vec![(
                    Step::Due(one.clone()),
                    "rule 1 ran: Flag = \"1 open tasks\"",
                )],
            },
            // 8. Tag rows that become blocked, through edited(#Releases): a row
            // added already Blocked is missed (DR-0071 question 2, FR-AUTO-225).
            Case {
                id: "8",
                rules: json!([{
                    "on": doc("#Releases.#ColStatus.changed"),
                    "if": [],
                    "then": [{
                        "kind": "for_each",
                        "list": doc("edited(#Releases).filter(|r| r.#ColStatus == \"Blocked\" && old(r.#ColStatus) != \"Blocked\")"),
                        "item": "row",
                        "then": [{
                            "kind": "set",
                            "target": { "item": { "column": COL_TAGS } },
                            "value": format!(
                                "<expression v=\"1\"><item column=\"{COL_TAGS}\"/>.append(&quot;blocked&quot;)</expression>"
                            )
                        }]
                    }]
                }]),
                steps: vec![
                    (
                        Step::Change(
                            open.rows(&[("01", "Open", &[])]),
                            open.rows(&[("01", "Blocked", &[])]),
                        ),
                        "rule 1 ran: row 01.Tags = [\"blocked\"]",
                    ),
                    (
                        Step::Change(
                            open.rows(&[("01", "Blocked", &["blocked"])]),
                            open.rows(&[("01", "Blocked", &["blocked"]), ("02", "Blocked", &[])]),
                        ),
                        "rule 1 ran, wrote nothing",
                    ),
                ],
            },
            // 8 (whole list): through #Releases with old(r.#ColStatus), catches
            // both edited and newly added Blocked rows, using Append on a list
            // column (DR-0071 question 2, FR-AUTO-224, FR-AUTO-225).
            Case {
                id: "8-all",
                rules: json!([{
                    "on": doc("#Releases.#ColStatus.changed"),
                    "if": [],
                    "then": [{
                        "kind": "for_each",
                        "list": doc("#Releases.filter(|r| r.#ColStatus == \"Blocked\" && old(r.#ColStatus) != \"Blocked\")"),
                        "item": "row",
                        "then": [{
                            "kind": "append",
                            "target": { "item": { "column": COL_TAGS } },
                            "value": doc("\"blocked\"")
                        }]
                    }]
                }]),
                steps: vec![
                    (
                        Step::Change(
                            open.rows(&[("01", "Open", &[])]),
                            open.rows(&[("01", "Blocked", &[])]),
                        ),
                        "rule 1 ran: row 01.Tags = [\"blocked\"]",
                    ),
                    (
                        Step::Change(
                            open.rows(&[("01", "Blocked", &["blocked"])]),
                            open.rows(&[("01", "Blocked", &["blocked"]), ("02", "Blocked", &[])]),
                        ),
                        "rule 1 ran: row 02.Tags = [\"blocked\"]",
                    ),
                ],
            },
            // R11 (settled by DR-0071 Q1 as ALLOWED, FR-AUTO-225): a table's
            // `.added` and `added(#Releases)` trigger and run natively.
            Case {
                id: "R11-allowed",
                rules: json!([rule(
                    Some("#Releases.added"),
                    &[],
                    &[write("#Flag = added(#Releases).#ColStatus.join(\", \")")]
                )]),
                steps: vec![
                    (
                        Step::Change(
                            open.rows(&[("01", "Open", &[])]),
                            open.rows(&[("01", "Open", &[]), ("02", "Blocked", &[])]),
                        ),
                        "rule 1 ran: Flag = \"Blocked\"",
                    ),
                    (
                        Step::Change(
                            open.rows(&[("01", "Open", &[])]),
                            open.rows(&[("01", "Done", &[])]),
                        ),
                        "—",
                    ),
                ],
            },
            // Example 6 (a wake-up when a time is reached) waits for DR-0071's
            // package T3b.
            // All or nothing (FR-AUTO-173): the second rule fails, so the
            // run writes nothing, and says which rule and why.
            Case {
                id: "all or nothing",
                rules: json!([
                    rule(Some("#Tasks.changed"), &[], &[write("#Status = `Doing`")]),
                    rule(
                        Some("#Tasks.checked.changed"),
                        &[],
                        &[write("#Progress = [1].reduce(|a, b| a / 0, 1)")]
                    )
                ]),
                steps: vec![(
                    Step::Change(open, one),
                    "failed: rule 2: Division by zero: 1 / 0",
                )],
            },
        ]
    }

    /// The proof of concept's refusals the model holds now, each with what
    /// its problem says; R11 is allowed since DR-0071 Q1 + DR-0060 stage 3
    /// (tested in `cases()` as `R11-allowed`).
    fn refusals() -> Vec<(&'static str, Value, &'static str)> {
        let nine: Vec<String> = (0..9)
            .map(|minute| format!("schedule(\"{minute} * * * *\")"))
            .collect();
        vec![
            (
                "R1 old out of scope: the header names two values",
                json!([rule(
                    Some("#Status.changed, #Due.changed"),
                    &["old(#Status) != #Status"],
                    &[write("#Flag = `x`")]
                )]),
                "needs a rule that starts only on",
            ),
            (
                "R2 a header on another page's value",
                json!([rule(
                    Some("#Tasks.changed, #Other.changed"),
                    &[],
                    &[write("#Flag = `x`")]
                )]),
                "only on values of its own page",
            ),
            (
                "R3 mixed modes",
                json!([
                    rule(Some("#Tasks.changed"), &[], &[write("#Flag = `x`")]),
                    rule(None, &[], &[write("#Progress = 1")])
                ]),
                "no header beside",
            ),
            (
                "R4 a schedule outside a header",
                json!([rule(
                    None,
                    &[],
                    &[write(
                        "#Flag = if schedule(\"0 9 * * *\") { `a` } else { `b` }"
                    )]
                )]),
                "",
            ),
            (
                "R5 a schedule in the header puts the change's parts out of scope",
                json!([rule(
                    Some("#Tasks.changed, every(time.hour)"),
                    &["added(#Tasks)"],
                    &[write("#Flag = `x`")]
                )]),
                "needs a rule that starts only on",
            ),
            (
                "R6 old of an added entry",
                json!([rule(
                    Some("#Tasks.added"),
                    &[],
                    &[write(
                        "#Flag = added(#Tasks).map(|e| old(e.label)).join(\", \")"
                    )]
                )]),
                "",
            ),
            (
                "R7 a formula with old",
                json!([rule(
                    None,
                    &[],
                    &[write(
                        "#Flag = if #Status != old(#Status) { `moved` } else { #Flag }"
                    )]
                )]),
                "",
            ),
            (
                "R8 writing a removed table row's cell",
                json!([{
                    "on": doc("#Releases.removed"),
                    "if": [],
                    "then": [{
                        "kind": "for_each",
                        "list": doc("removed(#Releases)"),
                        "item": "row",
                        "then": [{
                            "kind": "set",
                            "target": { "item": { "column": COL_STATUS } },
                            "value": doc("\"Archived\"")
                        }]
                    }]
                }]),
                "are gone: their fields are read, never written",
            ),
            (
                "R9 a header's event written as a list's member",
                json!([rule(
                    Some("#Tasks.changed"),
                    &["#Tasks.added"],
                    &[write("#Flag = `x`")]
                )]),
                "",
            ),
            (
                "R10 nine events in one header",
                json!([rule(Some(&nine.join(", ")), &[], &[write("#Flag = `x`")])]),
                "at most 8 events",
            ),
            (
                "R12 an empty header",
                json!([rule(Some(" "), &[], &[write("#Flag = `x`")])]),
                "at least one event",
            ),
            (
                "R13 a formula with an IF list",
                json!([rule(
                    None,
                    &["#Tasks"],
                    &[write("#Progress = #Tasks.count()")]
                )]),
                "inside the value",
            ),
            (
                "R14 a formula that adds to a list",
                json!([rule(None, &[], &[write("#Log += `again`")])]),
                "adding to a list is a rule's",
            ),
        ]
    }

    // FR-AUTO-151–FR-AUTO-157, FR-AUTO-162, FR-AUTO-168, FR-AUTO-182: the
    // proof of concept's refusals, each refused saying why.
    #[test]
    fn the_proof_of_concepts_refusals_are_refused() {
        let mut failures = Vec::new();
        for (id, rules, says) in refusals() {
            let stored = json!({ "name": id, "rules": rules });
            let problems = parse_with(&stored, DOC, &lookup).map_or_else(
                |error| vec![error],
                |automation| {
                    analyze(&automation)
                        .err()
                        .unwrap_or_default()
                        .into_iter()
                        .map(|problem| problem.message)
                        .collect()
                },
            );
            if problems.is_empty() || !problems.iter().any(|message| message.contains(says)) {
                failures.push(format!("{id}: {problems:?}"));
            }
        }
        assert!(failures.is_empty(), "{}", failures.join("\n"));
    }

    // FR-AUTO-158, FR-AUTO-163–FR-AUTO-165, FR-AUTO-167, FR-AUTO-171–
    // FR-AUTO-173, FR-AUTO-183, FR-AUTO-197, FR-AUTO-202, FR-AUTO-221
    #[test]
    fn the_worked_examples_come_to_what_the_design_says() {
        let mut failures = Vec::new();
        for case in cases() {
            let stored = json!({ "name": case.id, "rules": case.rules });
            let automation = match parse_with(&stored, DOC, &lookup) {
                Ok(automation) => automation,
                Err(error) => {
                    failures.push(format!("{}: not read: {error}", case.id));
                    continue;
                }
            };
            if let Err(problems) = analyze(&automation) {
                failures.push(format!("{}: refused: {problems:?}", case.id));
                continue;
            }
            for (number, (step, expected)) in case.steps.iter().enumerate() {
                let got = outcome(&automation, step);
                if got != *expected {
                    failures.push(format!(
                        "{} step {}: expected {expected:?}, got {got:?}",
                        case.id,
                        number + 1
                    ));
                }
            }
        }
        assert!(failures.is_empty(), "{}", failures.join("\n"));
    }

    // FR-AUTO-222, FR-AUTO-042, FR-AUTO-122, FR-AUTO-123, FR-AUTO-198
    // (DR-0074 package P2d): unloaded properties of another page are typed
    // as any for reads and writes, count toward MAX_HANDLES and documents,
    // keep raw ids out of analysis.writes, enforce FR-AUTO-198 and
    // FR-AUTO-042, never admit blocks/fields of another page, and report
    // missing once the lookup says Lookup::Gone.
    #[test]
    fn other_page_properties_are_unloaded_reads_and_writes_and_checked_when_gone() {
        use planrs_richtext::expression::ValueAt;

        let other = "0190a000-0000-7000-8000-00000000f001";
        let ready = "0190a000-0000-7000-8000-00000000f0a1";
        let log = "0190a000-0000-7000-8000-00000000f0a2";
        let their_ready = format!("<value doc=\"{other}\" property=\"{ready}\"/>");
        let unloaded_lookup = |value: &planrs_richtext::expression::ValueNode| {
            if value.doc == DOC {
                lookup(value)
            } else {
                Lookup::Unloaded
            }
        };

        // Read + Set + Append targeting another page's unloaded properties.
        let stored = json!({
            "name": "Sync other",
            "rules": [{
                "on": doc("#Status.changed"),
                "if": [format!("<expression v=\"1\">{their_ready} == true</expression>")],
                "then": [
                    {
                        "kind": "set",
                        "target": { "value": { "doc": other, "property": ready } },
                        "value": doc("false"),
                    },
                    {
                        "kind": "append",
                        "target": { "value": { "doc": other, "property": log } },
                        "value": doc("#Status"),
                    },
                ],
            }],
        });
        let automation = parse_with(&stored, DOC, &unloaded_lookup).unwrap();
        assert!(automation.uses_other_documents());
        let analysis = analyze(&automation).unwrap();
        assert!(analysis.documents.contains(other));
        assert!(analysis.writes.is_empty(), "{:?}", analysis.writes);

        // Once the other page was read and lacks the property (Lookup::Gone),
        // both read and write target are refused as missing (FR-AUTO-123).
        let gone = parse_with(&stored, DOC, &|value| {
            if value.doc == DOC {
                lookup(value)
            } else {
                Lookup::Gone
            }
        })
        .unwrap();
        assert!(!gone.uses_other_documents());
        let problems = analyze(&gone).unwrap_err();
        assert!(
            problems
                .iter()
                .any(|problem| problem.part == Part::Condition(0)),
            "{problems:?}"
        );
        assert!(
            problems
                .iter()
                .any(|problem| problem.part == Part::Action(0)
                    && problem.message.contains("a missing value")),
            "{problems:?}"
        );

        // FR-AUTO-198: two rules setting the same unloaded other-page property.
        let duplicate = json!({
            "name": "Two writes",
            "rules": [
                {
                    "on": doc("#Status.changed"),
                    "if": [],
                    "then": [{
                        "kind": "set",
                        "target": { "value": { "doc": other, "property": ready } },
                        "value": doc("true"),
                    }],
                },
                {
                    "on": doc("#Status.changed"),
                    "if": [],
                    "then": [{
                        "kind": "set",
                        "target": { "value": { "doc": other, "property": ready } },
                        "value": doc("false"),
                    }],
                },
            ],
        });
        let dup_auto = parse_with(&duplicate, DOC, &unloaded_lookup).unwrap();
        let dup_problems = analyze(&dup_auto).unwrap_err();
        assert!(
            dup_problems
                .iter()
                .any(|problem| problem.rule == Some(1) && problem.message.contains("rule 1 writes")),
            "{dup_problems:?}"
        );

        // Blocks and entry fields on another page are never unloaded properties.
        let other_block =
            format!("<value block=\"0190a000-0000-7000-8000-00000000b001\" doc=\"{other}\"/>");
        let block_rule = json!({
            "name": "Other block",
            "rules": [{
                "on": doc("#Status.changed"),
                "if": [format!("<expression v=\"1\">{other_block}.count() > 0</expression>")],
                "then": [write("#Progress = 1")],
            }],
        });
        let block_auto = parse_with(&block_rule, DOC, &unloaded_lookup).unwrap();
        assert!(block_auto.other_page_values.is_empty());
        assert!(analyze(&block_auto).is_err());

        // FR-AUTO-042: scheduled rule naming another page's property is refused
        // whether unloaded or already known missing.
        let scheduled = json!({
            "name": "Morning sync",
            "rules": [{
                "on": doc("schedule(\"0 9 * * *\")"),
                "if": [],
                "then": [{
                    "kind": "set",
                    "target": { "value": { "doc": other, "property": ready } },
                    "value": doc("true"),
                }],
            }],
        });
        for missing in [false, true] {
            let sched_auto = parse_with(&scheduled, DOC, &|value| {
                if value.doc == DOC {
                    lookup(value)
                } else if missing {
                    Lookup::Gone
                } else {
                    Lookup::Unloaded
                }
            })
            .unwrap();
            let errs = analyze(&sched_auto).unwrap_err();
            assert!(
                errs.iter()
                    .any(|problem| problem.message.contains("a schedule can use only")),
                "missing={missing}: {errs:?}"
            );
        }

        // FR-AUTO-122: MAX_HANDLES counts own + unloaded other-page values together.
        let conditions: Vec<String> = (0..=MAX_HANDLES)
            .map(|i| {
                format!(
                    "<expression v=\"1\"><value doc=\"{other}\" property=\"0190a000-0000-7000-8000-00000000{:04x}\"/> == 1</expression>",
                    i + 1
                )
            })
            .collect();
        let too_many = json!({
            "name": "Too many",
            "rules": [{
                "on": doc("#Status.changed"),
                "if": conditions,
                "then": [write("#Progress = 1")],
            }],
        });
        let capped = parse_with(&too_many, DOC, &|value| {
            if value.doc != DOC && matches!(value.at, ValueAt::Property { .. }) {
                Lookup::Unloaded
            } else {
                lookup(value)
            }
        })
        .unwrap();
        let cap_errs = analyze(&capped).unwrap_err();
        assert!(
            cap_errs
                .iter()
                .any(|problem| problem.message.contains("holds at most 32 values")),
            "{cap_errs:?}"
        );
    }

    // FR-AUTO-043, FR-AUTO-231: optional bounded `ui` layout metadata on stored shape-2 rules
    // is parsed, validated, preserved across page duplication (`rewrite_ids`), and strictly
    // ignored by check, analysis, listing, and run.
    #[test]
    fn rules_ui_layout_is_bounded_and_ignored_by_check_and_run() {
        const DOC: &str = "0190a000-0000-7000-8000-000000000001";
        const COPY: &str = "0190a000-0000-7000-8000-000000000002";
        const STATUS: &str = "0190a000-0000-7000-8000-000000000010";
        const PROGRESS: &str = "0190a000-0000-7000-8000-000000000011";

        let lookup = |value: &planrs_richtext::expression::ValueNode| {
            use planrs_richtext::expression::ValueAt;
            if value.doc != DOC {
                return Lookup::Gone;
            }
            match &value.at {
                ValueAt::Property { property } if property == STATUS => {
                    Lookup::Found(property_handle(
                        "Status",
                        None,
                        &json!({ "type": "string", "value": "Open" }),
                    ))
                }
                ValueAt::Property { property } if property == PROGRESS => Lookup::Found(
                    property_handle("Progress", None, &json!({ "type": "integer", "value": 0 })),
                ),
                _ => Lookup::Gone,
            }
        };

        let base = json!({
            "name": "Mark done",
            "rules": [{
                "on": format!("<expression v=\"1\"><value doc=\"{DOC}\" property=\"{STATUS}\"/>.changed</expression>"),
                "if": [format!("<expression v=\"1\"><value doc=\"{DOC}\" property=\"{STATUS}\"/> == \"Done\"</expression>")],
                "then": [{
                    "kind": "set",
                    "target": { "value": { "doc": DOC, "property": PROGRESS } },
                    "value": "<expression v=\"1\">100</expression>",
                }],
            }],
        });

        let mut with_ui = base.clone();
        with_ui["ui"] = json!({
            "nodes": {
                "r0:trigger": { "x": 48.0, "y": 48.0 },
                "r0:cond:0": { "x": 400.5, "y": 64.0 },
                "r0:act:0": { "x": 760, "y": -0.0 },
            }
        });

        let plain = parse_with(&base, DOC, &lookup).unwrap();
        let laid_out = parse_with(&with_ui, DOC, &lookup).unwrap();
        assert_eq!(plain.ui, None);
        let parsed_ui = laid_out.ui.as_ref().expect("ui parsed");
        assert_eq!(parsed_ui.nodes.len(), 3);
        assert_eq!(
            parsed_ui.nodes.get("r0:act:0"),
            Some(&NodePosition { x: 760.0, y: 0.0 })
        );

        // Analysis, listing, and run result are identical with or without `ui` (FR-AUTO-043).
        assert_eq!(analyze(&plain).unwrap(), analyze(&laid_out).unwrap());
        assert_eq!(listing(&plain), listing(&laid_out));
        let now = BTreeMap::from([
            (Location::property(None, "Status".to_owned()), json!("Done")),
            (Location::property(None, "Progress".to_owned()), json!(0)),
        ]);
        let before = BTreeMap::from([(
            Location::property(None, "Status".to_owned()),
            Some(json!("Open")),
        )]);
        let trigger = Fired::Rules { rules: vec![0] };
        let out_plain = run(&plain, &now, &before, &trigger, 0);
        let out_ui = run(&laid_out, &now, &before, &trigger, 0);
        assert_eq!(out_plain, out_ui);
        assert!(matches!(out_ui, Ok(Outcome::Rules { .. })), "{out_ui:?}");

        // FR-AUTO-129: page duplication preserves `ui` intact while rewriting doc ids in rules.
        let ids = BTreeMap::from([(DOC.to_owned(), COPY.to_owned())]);
        let duplicated = rewrite_ids(&with_ui, &ids);
        assert_eq!(duplicated["ui"], with_ui["ui"]);
        assert!(
            duplicated["rules"][0]["on"]
                .as_str()
                .unwrap()
                .contains(COPY)
        );

        // Bounds & strictness: unknown fields in `ui` => Newer; out-of-range / too many / empty key => Damaged.
        let mut unknown_ui = base.clone();
        unknown_ui["ui"] = json!({ "nodes": {}, "zoom": 1.5 });
        let err = unread(&unknown_ui).expect("unknown ui field rejected");
        assert_eq!(err.why, planrs_richtext::expression::NotUnderstood::Newer);

        let mut bad_coord = base.clone();
        bad_coord["ui"] = json!({ "nodes": { "r0:trigger": { "x": 200_000.0, "y": 0.0 } } });
        let err = unread(&bad_coord).expect("out-of-range coord rejected");
        assert_eq!(err.why, planrs_richtext::expression::NotUnderstood::Damaged);

        let mut empty_key = base.clone();
        empty_key["ui"] = json!({ "nodes": { "   ": { "x": 0.0, "y": 0.0 } } });
        let err = unread(&empty_key).expect("empty node key rejected");
        assert_eq!(err.why, planrs_richtext::expression::NotUnderstood::Damaged);

        let mut long_key = base.clone();
        long_key["ui"] =
            json!({ "nodes": { "x".repeat(MAX_UI_NODE_KEY_BYTES + 1): { "x": 0.0, "y": 0.0 } } });
        let err = unread(&long_key).expect("overlong node key rejected");
        assert_eq!(err.why, planrs_richtext::expression::NotUnderstood::Damaged);

        let mut nul_key = base.clone();
        nul_key["ui"] = json!({ "nodes": { "r0:trigger\0bad": { "x": 0.0, "y": 0.0 } } });
        let err = unread(&nul_key).expect("NUL node key rejected");
        assert_eq!(err.why, planrs_richtext::expression::NotUnderstood::Damaged);

        let mut too_many_nodes = base;
        let nodes: serde_json::Map<String, Value> = (0..=MAX_UI_NODES)
            .map(|i| (format!("n{i}"), json!({ "x": i, "y": 0.0 })))
            .collect();
        too_many_nodes["ui"] = json!({ "nodes": nodes });
        let err = unread(&too_many_nodes).expect("too many ui nodes rejected");
        assert_eq!(err.why, planrs_richtext::expression::NotUnderstood::Damaged);
    }

    // FR-AUTO-043, FR-AUTO-129, FR-AUTO-237: bounded `flow` graph document on stored shape-2 rules
    // is parsed, validated, rewritten across page duplication (`rewrite_ids`), and strictly ignored
    // by check, analysis, listing, and run.
    #[test]
    fn rules_flow_graph_is_bounded_rewritten_and_ignored_by_check_and_run() {
        const DOC: &str = "0190a000-0000-7000-8000-000000000001";
        const COPY: &str = "0190a000-0000-7000-8000-000000000002";
        const STATUS: &str = "0190a000-0000-7000-8000-000000000010";
        const PROGRESS: &str = "0190a000-0000-7000-8000-000000000011";

        let lookup = |value: &planrs_richtext::expression::ValueNode| {
            use planrs_richtext::expression::ValueAt;
            if value.doc != DOC {
                return Lookup::Gone;
            }
            match &value.at {
                ValueAt::Property { property } if property == STATUS => {
                    Lookup::Found(property_handle(
                        "Status",
                        None,
                        &json!({ "type": "string", "value": "Open" }),
                    ))
                }
                ValueAt::Property { property } if property == PROGRESS => Lookup::Found(
                    property_handle("Progress", None, &json!({ "type": "integer", "value": 0 })),
                ),
                _ => Lookup::Gone,
            }
        };

        let base = json!({
            "name": "Mark done",
            "rules": [{
                "on": format!("<expression v=\"1\"><value doc=\"{DOC}\" property=\"{STATUS}\"/>.changed</expression>"),
                "if": [format!("<expression v=\"1\"><value doc=\"{DOC}\" property=\"{STATUS}\"/> == \"Done\"</expression>")],
                "then": [{
                    "kind": "set",
                    "target": { "value": { "doc": DOC, "property": PROGRESS } },
                    "value": "<expression v=\"1\">100</expression>",
                }],
            }],
        });

        let mut with_flow = base.clone();
        with_flow["flow"] = json!({
            "v": 1,
            "mode": "rules",
            "nodes": [
                {
                    "id": "n1",
                    "kind": "trigger",
                    "pos": { "x": 40, "y": 40 },
                    "data": { "events": [{ "kind": "value", "attrs": { "doc": DOC, "property": STATUS }, "event": "changed" }] }
                },
                {
                    "id": "n2",
                    "kind": "value_source",
                    "pos": { "x": 40, "y": 160 },
                    "data": { "ref": { "kind": "page_value", "attrs": { "doc": DOC, "property": STATUS } } }
                },
                {
                    "id": "n3",
                    "kind": "condition",
                    "pos": { "x": 340, "y": 160 },
                    "data": { "mode": "compare", "operator": "eq", "right": { "kind": "literal", "valueType": "string", "value": "Done" }, "exprXml": format!("<expression v=\"1\"><value doc=\"{DOC}\" property=\"{STATUS}\"/> == \"Done\"</expression>") }
                },
                {
                    "id": "n4",
                    "kind": "set",
                    "pos": { "x": 680, "y": -0.0 },
                    "data": { "target": { "doc": DOC, "property": PROGRESS }, "value": { "kind": "literal", "valueType": "integer", "value": 100 } }
                },
                {
                    "id": "n5",
                    "kind": "value_source",
                    "pos": { "x": 40, "y": 300 },
                    "data": { "ref": { "kind": "clock", "which": "today" } }
                }
            ],
            "edges": [
                { "id": "e1", "kind": "exec", "fromNodeId": "n1", "fromPortId": "exec", "toNodeId": "n4", "toPortId": "exec" },
                { "id": "e2", "kind": "data", "fromNodeId": "n2", "fromPortId": "out", "toNodeId": "n3", "toPortId": "left" },
                { "id": "e3", "kind": "bool", "fromNodeId": "n3", "fromPortId": "out", "toNodeId": "n4", "toPortId": "gate" }
            ]
        });

        let plain = parse_with(&base, DOC, &lookup).unwrap();
        let graphed = parse_with(&with_flow, DOC, &lookup).unwrap();
        assert_eq!(plain.flow, None);
        let parsed_flow = graphed.flow.as_ref().expect("flow parsed");
        assert_eq!(parsed_flow.v, 1);
        assert_eq!(parsed_flow.nodes.len(), 5);
        assert_eq!(parsed_flow.edges.len(), 3);
        assert_eq!(parsed_flow.nodes[3].pos, NodePosition { x: 680.0, y: 0.0 });

        // Analysis, listing, and run result are identical with or without `flow` (FR-AUTO-043).
        assert_eq!(analyze(&plain).unwrap(), analyze(&graphed).unwrap());
        assert_eq!(listing(&plain), listing(&graphed));
        let now = BTreeMap::from([
            (Location::property(None, "Status".to_owned()), json!("Done")),
            (Location::property(None, "Progress".to_owned()), json!(0)),
        ]);
        let before = BTreeMap::from([(
            Location::property(None, "Status".to_owned()),
            Some(json!("Open")),
        )]);
        let trigger = Fired::Rules { rules: vec![0] };
        assert_eq!(
            run(&plain, &now, &before, &trigger, 0),
            run(&graphed, &now, &before, &trigger, 0)
        );

        // FR-AUTO-129: page duplication rewrites `doc` and `row` UUIDs inside `flow` nodes AND XML strings!
        let row = "0190a000-0000-7000-8000-000000000088";
        let row_copy = "0190a000-0000-7000-8000-000000000089";
        let mut with_row_flow = with_flow.clone();
        with_row_flow["flow"]["nodes"][1]["data"]["ref"]["attrs"]["row"] = json!(row);
        let ids = BTreeMap::from([
            (DOC.to_owned(), COPY.to_owned()),
            (row.to_owned(), row_copy.to_owned()),
        ]);
        let duplicated = rewrite_ids(&with_row_flow, &ids);
        let dup_flow = &duplicated["flow"];
        assert_eq!(
            dup_flow["nodes"][0]["data"]["events"][0]["attrs"]["doc"],
            COPY
        );
        assert_eq!(dup_flow["nodes"][1]["data"]["ref"]["attrs"]["doc"], COPY);
        assert_eq!(
            dup_flow["nodes"][1]["data"]["ref"]["attrs"]["row"],
            row_copy
        );
        assert!(
            dup_flow["nodes"][2]["data"]["exprXml"]
                .as_str()
                .unwrap()
                .contains(COPY)
        );
        assert_eq!(dup_flow["nodes"][3]["data"]["target"]["doc"], COPY);

        // Strictness: unknown version / unknown field (root, node, edge) / unknown edge kind => Newer.
        let mut newer_v = with_flow.clone();
        newer_v["flow"]["v"] = json!(2);
        assert_eq!(
            unread(&newer_v).unwrap().why,
            planrs_richtext::expression::NotUnderstood::Newer
        );

        let mut unknown_field = with_flow.clone();
        unknown_field["flow"]["extra"] = json!(true);
        assert_eq!(
            unread(&unknown_field).unwrap().why,
            planrs_richtext::expression::NotUnderstood::Newer
        );

        let mut unknown_node_field = with_flow.clone();
        unknown_node_field["flow"]["nodes"][0]["future"] = json!(1);
        assert_eq!(
            unread(&unknown_node_field).unwrap().why,
            planrs_richtext::expression::NotUnderstood::Newer
        );

        let mut unknown_edge_field = with_flow.clone();
        unknown_edge_field["flow"]["edges"][0]["future"] = json!(1);
        assert_eq!(
            unread(&unknown_edge_field).unwrap().why,
            planrs_richtext::expression::NotUnderstood::Newer
        );

        let mut unknown_edge_kind = with_flow.clone();
        unknown_edge_kind["flow"]["edges"][0]["kind"] = json!("stream");
        assert_eq!(
            unread(&unknown_edge_kind).unwrap().why,
            planrs_richtext::expression::NotUnderstood::Newer
        );

        // Bounds & integrity: dangling edge / self-loop / bad parentLoopId / duplicate ids / NUL key /
        // out-of-range coord / too many nodes / too many edges / > 256 KiB payload => Damaged.
        let mut dangling = with_flow.clone();
        dangling["flow"]["edges"][0]["toNodeId"] = json!("missing");
        assert_eq!(
            unread(&dangling).unwrap().why,
            planrs_richtext::expression::NotUnderstood::Damaged
        );

        let mut self_loop = with_flow.clone();
        self_loop["flow"]["edges"][0]["toNodeId"] = json!("n1");
        assert_eq!(
            unread(&self_loop).unwrap().why,
            planrs_richtext::expression::NotUnderstood::Damaged
        );

        let mut non_loop_parent = with_flow.clone();
        non_loop_parent["flow"]["nodes"][3]["parentLoopId"] = json!("n1");
        assert_eq!(
            unread(&non_loop_parent).unwrap().why,
            planrs_richtext::expression::NotUnderstood::Damaged
        );

        let mut dup_node = with_flow.clone();
        dup_node["flow"]["nodes"][1]["id"] = json!("n1");
        assert_eq!(
            unread(&dup_node).unwrap().why,
            planrs_richtext::expression::NotUnderstood::Damaged
        );

        let mut dup_edge = with_flow.clone();
        dup_edge["flow"]["edges"][1]["id"] = json!("e1");
        assert_eq!(
            unread(&dup_edge).unwrap().why,
            planrs_richtext::expression::NotUnderstood::Damaged
        );

        let mut nul_key = with_flow.clone();
        nul_key["flow"]["nodes"][0]["id"] = json!("n1\0bad");
        assert_eq!(
            unread(&nul_key).unwrap().why,
            planrs_richtext::expression::NotUnderstood::Damaged
        );

        let mut bad_coord = with_flow.clone();
        bad_coord["flow"]["nodes"][0]["pos"]["x"] = json!(200_000.0);
        assert_eq!(
            unread(&bad_coord).unwrap().why,
            planrs_richtext::expression::NotUnderstood::Damaged
        );

        let mut too_many = base.clone();
        let nodes: Vec<_> = (0..=MAX_FLOW_NODES)
            .map(|i| json!({ "id": format!("n{i}"), "kind": "trigger", "pos": { "x": 0, "y": 0 }, "data": {} }))
            .collect();
        too_many["flow"] = json!({ "v": 1, "mode": "rules", "nodes": nodes, "edges": [] });
        assert_eq!(
            unread(&too_many).unwrap().why,
            planrs_richtext::expression::NotUnderstood::Damaged
        );

        let mut too_many_edges = base.clone();
        let edges: Vec<_> = (0..=MAX_FLOW_EDGES)
            .map(|i| {
                json!({
                    "id": format!("e{i}"),
                    "kind": "exec",
                    "fromNodeId": "n1",
                    "fromPortId": "exec",
                    "toNodeId": "n2",
                    "toPortId": "exec"
                })
            })
            .collect();
        too_many_edges["flow"] = json!({
            "v": 1,
            "mode": "rules",
            "nodes": [
                { "id": "n1", "kind": "trigger", "pos": { "x": 0, "y": 0 }, "data": {} },
                { "id": "n2", "kind": "set", "pos": { "x": 200, "y": 0 }, "data": {} }
            ],
            "edges": edges
        });
        assert_eq!(
            unread(&too_many_edges).unwrap().why,
            planrs_richtext::expression::NotUnderstood::Damaged
        );

        let mut oversized = base;
        let big_str = "x".repeat(MAX_FLOW_JSON_BYTES + 128);
        oversized["flow"] = json!({
            "v": 1,
            "mode": "rules",
            "nodes": [
                { "id": "n1", "kind": "trigger", "pos": { "x": 0, "y": 0 }, "data": { "pad": big_str } }
            ],
            "edges": []
        });
        assert_eq!(
            unread(&oversized).unwrap().why,
            planrs_richtext::expression::NotUnderstood::Damaged
        );
    }

    // FR-AUTO-254: StoredFlowGraph accepts top-level `map_list` containers with
    // `loop_start`, transform, and `loop_end` children referencing `parentLoopId`,
    // round-trips cleanly through JSON, and rejects nested `map_list`/`for_each`
    // containers as well as children pointing `parentLoopId` at a non-loop node.
    #[test]
    fn rules_flow_graph_accepts_map_list_and_rejects_nested_loop_containers() {
        const DOC: &str = "0190a000-0000-7000-8000-000000000001";
        const TAGS: &str = "0190a000-0000-7000-8000-000000000010";
        const UPPER_TAGS: &str = "0190a000-0000-7000-8000-000000000011";

        let lookup = |value: &planrs_richtext::expression::ValueNode| {
            use planrs_richtext::expression::ValueAt;
            if value.doc != DOC {
                return Lookup::Gone;
            }
            match &value.at {
                ValueAt::Property { property } if property == TAGS => {
                    Lookup::Found(property_handle(
                        "Tags",
                        None,
                        &json!({ "type": "list", "item_type": "string", "value": ["alpha", "beta"] }),
                    ))
                }
                ValueAt::Property { property } if property == UPPER_TAGS => {
                    Lookup::Found(property_handle(
                        "UpperTags",
                        None,
                        &json!({ "type": "list", "item_type": "string", "value": [] }),
                    ))
                }
                _ => Lookup::Gone,
            }
        };

        let valid = json!({
            "name": "Uppercase tags",
            "rules": [{
                "on": format!("<expression v=\"1\"><value doc=\"{DOC}\" property=\"{TAGS}\"/>.changed</expression>"),
                "if": [],
                "then": [{
                    "kind": "set",
                    "target": { "value": { "doc": DOC, "property": UPPER_TAGS } },
                    "value": format!("<expression v=\"1\"><value doc=\"{DOC}\" property=\"{TAGS}\"/>.map(|item| item.upper())</expression>"),
                }],
            }],
            "flow": {
                "v": 1,
                "mode": "rules",
                "nodes": [
                    {
                        "id": "n1",
                        "kind": "trigger",
                        "pos": { "x": 40, "y": 40 },
                        "data": { "events": [{ "kind": "value", "attrs": { "doc": DOC, "property": TAGS }, "event": "changed" }] }
                    },
                    {
                        "id": "n2",
                        "kind": "value_source",
                        "pos": { "x": 40, "y": 160 },
                        "data": { "ref": { "kind": "page_value", "attrs": { "doc": DOC, "property": TAGS } } }
                    },
                    {
                        "id": "m1",
                        "kind": "map_list",
                        "pos": { "x": 300, "y": 140 },
                        "data": { "itemName": "item", "bodyNodeIds": ["m1_start", "m1_tx", "m1_end"] }
                    },
                    {
                        "id": "m1_start",
                        "kind": "loop_start",
                        "pos": { "x": 320, "y": 180 },
                        "parentLoopId": "m1",
                        "data": {}
                    },
                    {
                        "id": "m1_tx",
                        "kind": "transform",
                        "pos": { "x": 540, "y": 180 },
                        "parentLoopId": "m1",
                        "data": { "config": { "kind": "string_op", "op": "upper" } }
                    },
                    {
                        "id": "m1_end",
                        "kind": "loop_end",
                        "pos": { "x": 760, "y": 180 },
                        "parentLoopId": "m1",
                        "data": {}
                    },
                    {
                        "id": "n_set",
                        "kind": "set",
                        "pos": { "x": 1020, "y": 140 },
                        "data": { "target": { "doc": DOC, "property": UPPER_TAGS } }
                    }
                ],
                "edges": [
                    { "id": "e1", "kind": "exec", "fromNodeId": "n1", "fromPortId": "exec", "toNodeId": "n_set", "toPortId": "exec" },
                    { "id": "e2", "kind": "data", "fromNodeId": "n2", "fromPortId": "out", "toNodeId": "m1", "toPortId": "list" },
                    { "id": "e3", "kind": "data", "fromNodeId": "m1_start", "fromPortId": "item", "toNodeId": "m1_tx", "toPortId": "input" },
                    { "id": "e4", "kind": "data", "fromNodeId": "m1_tx", "fromPortId": "out", "toNodeId": "m1_end", "toPortId": "result" },
                    { "id": "e5", "kind": "data", "fromNodeId": "m1", "fromPortId": "out", "toNodeId": "n_set", "toPortId": "value" }
                ]
            }
        });

        let parsed = parse_with(&valid, DOC, &lookup).unwrap();
        let parsed_flow = parsed.flow.as_ref().expect("map_list flow parsed");
        assert_eq!(parsed_flow.nodes.len(), 7);
        assert_eq!(parsed_flow.nodes[2].kind, "map_list");
        assert_eq!(parsed_flow.nodes[2].parent_loop_id, None);
        assert_eq!(parsed_flow.nodes[3].kind, "loop_start");
        assert_eq!(parsed_flow.nodes[3].parent_loop_id.as_deref(), Some("m1"));
        assert_eq!(parsed_flow.nodes[4].kind, "transform");
        assert_eq!(parsed_flow.nodes[4].parent_loop_id.as_deref(), Some("m1"));
        assert_eq!(parsed_flow.nodes[5].kind, "loop_end");
        assert_eq!(parsed_flow.nodes[5].parent_loop_id.as_deref(), Some("m1"));
        analyze(&parsed).unwrap();

        // JSON round-trip preserves map_list and child parentLoopId links identically.
        let mut roundtrip = valid.clone();
        roundtrip["flow"] = serde_json::to_value(parsed_flow).unwrap();
        let reparsed = parse_with(&roundtrip, DOC, &lookup).unwrap();
        assert_eq!(reparsed.flow.as_ref(), Some(parsed_flow));

        // Nested map_list inside map_list fails validation.
        let mut nested_map_in_map = valid.clone();
        nested_map_in_map["flow"]["nodes"]
            .as_array_mut()
            .unwrap()
            .push(json!({
                "id": "m_nested",
                "kind": "map_list",
                "pos": { "x": 540, "y": 260 },
                "parentLoopId": "m1",
                "data": {}
            }));
        assert_eq!(
            unread(&nested_map_in_map).unwrap().why,
            planrs_richtext::expression::NotUnderstood::Damaged
        );

        // Nested for_each inside map_list fails validation.
        let mut nested_loop_in_map = valid.clone();
        nested_loop_in_map["flow"]["nodes"]
            .as_array_mut()
            .unwrap()
            .push(json!({
                "id": "l_nested",
                "kind": "for_each",
                "pos": { "x": 540, "y": 260 },
                "parentLoopId": "m1",
                "data": {}
            }));
        assert_eq!(
            unread(&nested_loop_in_map).unwrap().why,
            planrs_richtext::expression::NotUnderstood::Damaged
        );

        // Nested for_each and nested map_list inside a top-level for_each both fail validation.
        let mut with_top_loop = valid.clone();
        with_top_loop["flow"]["nodes"]
            .as_array_mut()
            .unwrap()
            .push(json!({
                "id": "l1",
                "kind": "for_each",
                "pos": { "x": 300, "y": 420 },
                "data": {}
            }));
        let mut nested_loop_in_loop = with_top_loop.clone();
        nested_loop_in_loop["flow"]["nodes"]
            .as_array_mut()
            .unwrap()
            .push(json!({
                "id": "l2",
                "kind": "for_each",
                "pos": { "x": 340, "y": 460 },
                "parentLoopId": "l1",
                "data": {}
            }));
        assert_eq!(
            unread(&nested_loop_in_loop).unwrap().why,
            planrs_richtext::expression::NotUnderstood::Damaged
        );

        let mut nested_map_in_loop = with_top_loop;
        nested_map_in_loop["flow"]["nodes"]
            .as_array_mut()
            .unwrap()
            .push(json!({
                "id": "m2",
                "kind": "map_list",
                "pos": { "x": 340, "y": 460 },
                "parentLoopId": "l1",
                "data": {}
            }));
        assert_eq!(
            unread(&nested_map_in_loop).unwrap().why,
            planrs_richtext::expression::NotUnderstood::Damaged
        );

        // Child node pointing parentLoopId at a non-loop node fails validation.
        let mut non_loop_parent = valid;
        non_loop_parent["flow"]["nodes"][4]["parentLoopId"] = json!("n2");
        assert_eq!(
            unread(&non_loop_parent).unwrap().why,
            planrs_richtext::expression::NotUnderstood::Damaged
        );
    }

    // FR-AUTO-131, FR-AUTO-132, FR-AUTO-133, FR-AUTO-021: shape-2 RuleAction::Call checks
    // plugin commands with call-action scope, binds its `as` answer only within the same rule,
    // refuses commands in non-Call actions / change-triggered rules / formulas, and tolerates
    // missing plugins leniently under `analyze_stored`.
    #[test]
    fn rules_call_action_checks_plugin_command_and_binds_answer() {
        const DOC: &str = "0190a000-0000-7000-8000-000000000001";
        const STATUS: &str = "0190a000-0000-7000-8000-000000000010";
        const REPORT: &str = "0190a000-0000-7000-8000-000000000011";

        let lookup = |value: &planrs_richtext::expression::ValueNode| {
            use planrs_richtext::expression::ValueAt;
            if value.doc != DOC {
                return Lookup::Gone;
            }
            match &value.at {
                ValueAt::Property { property } if property == STATUS => {
                    Lookup::Found(property_handle(
                        "Status",
                        None,
                        &json!({ "type": "string", "value": "Open" }),
                    ))
                }
                ValueAt::Property { property } if property == REPORT => Lookup::Found(
                    property_handle("NoteId", None, &json!({ "type": "integer", "value": 0 })),
                ),
                _ => Lookup::Gone,
            }
        };

        let catalog = plugins::fixture();

        // 1. Valid scheduled shape-2 rule with Call + `as` answer read by subsequent Set.
        let scheduled = parse_with(
            &json!({
                "name": "Morning note",
                "rules": [{
                    "on": "<expression v=\"1\">every(time.day)</expression>",
                    "if": [],
                    "then": [
                        {
                            "kind": "call",
                            "value": "<expression v=\"1\">notes.add(&quot;Daily check&quot;)</expression>",
                            "as": "note",
                        },
                        {
                            "kind": "set",
                            "target": { "value": { "doc": DOC, "property": REPORT } },
                            "value": "<expression v=\"1\">note.id</expression>",
                        },
                    ],
                }],
            }),
            DOC,
            &lookup,
        )
        .unwrap();

        let analysis = analyze_with(&scheduled, &catalog).expect("scheduled Call passes");
        assert!(analysis.needs_server);
        assert!(!analysis.runs_offline);
        assert!(
            analysis
                .plugins
                .contains(&("notes".to_owned(), "add".to_owned()))
        );

        // 2. Stored-mode analysis stays lenient when catalog is empty (FR-AUTO-021).
        let stored_analysis =
            analyze_stored(&scheduled).expect("analyze_stored accepts stored Call leniently");
        assert!(stored_analysis.needs_server);

        // 3. Same Call on a value-change trigger is refused (FR-AUTO-133).
        let on_change = parse_with(
            &json!({
                "name": "Bad value plugin",
                "rules": [{
                    "on": format!("<expression v=\"1\"><value doc=\"{DOC}\" property=\"{STATUS}\"/>.changed</expression>"),
                    "if": [],
                    "then": [{
                        "kind": "call",
                        "value": "<expression v=\"1\">notes.add(&quot;Nope&quot;)</expression>",
                    }],
                }],
            }),
            DOC,
            &lookup,
        )
        .unwrap();
        let errs = analyze_with(&on_change, &catalog).unwrap_err();
        assert!(
            errs.iter()
                .any(|p| p.message.contains("only be used on a schedule")),
            "{errs:?}"
        );

        // 4. Using a command inside a Set action is still refused (FR-AUTO-131).
        let command_in_set = parse_with(
            &json!({
                "name": "Bad command in set",
                "rules": [{
                    "on": "<expression v=\"1\">every(time.day)</expression>",
                    "if": [],
                    "then": [{
                        "kind": "set",
                        "target": { "value": { "doc": DOC, "property": REPORT } },
                        "value": "<expression v=\"1\">notes.add(&quot;Nope&quot;).id</expression>",
                    }],
                }],
            }),
            DOC,
            &lookup,
        )
        .unwrap();
        let errs = analyze_with(&command_in_set, &catalog).unwrap_err();
        assert!(
            errs.iter()
                .any(|p| p.message.contains("use it as a Call action")),
            "{errs:?}"
        );

        // 5. Rule 0's Call `as` binding does not leak into Rule 1.
        let leaky = parse_with(
            &json!({
                "name": "Isolated rule env",
                "rules": [
                    {
                        "on": "<expression v=\"1\">every(time.day)</expression>",
                        "if": [],
                        "then": [{
                            "kind": "call",
                            "value": "<expression v=\"1\">notes.add(&quot;Hi&quot;)</expression>",
                            "as": "note",
                        }],
                    },
                    {
                        "on": "<expression v=\"1\">every(time.day)</expression>",
                        "if": [],
                        "then": [{
                            "kind": "set",
                            "target": { "value": { "doc": DOC, "property": REPORT } },
                            "value": "<expression v=\"1\">note.id</expression>",
                        }],
                    },
                ],
            }),
            DOC,
            &lookup,
        )
        .unwrap();
        let errs = analyze_with(&leaky, &catalog).unwrap_err();
        assert!(
            errs.iter().any(|p| p.rule == Some(1)),
            "expected rule 1 to reject rule 0's Call binding: {errs:?}"
        );
    }

    // FR-AUTO-228: a formula using `#Table.#Col.sum()` and chained `.filter()`
    // auto-watches `Added`, `Removed`, and each referenced column, ignoring
    // edits to unrelated columns.
    #[test]
    fn formula_watching_column_projections_and_aggregations() {
        const COL_AMOUNT: &str = "0190a000-0000-7000-8000-00000000c003";
        const COL_NOTES: &str = "0190a000-0000-7000-8000-00000000c004";
        let cols = vec![
            TableColumn {
                id: COL_STATUS.to_owned(),
                name: "Status".to_owned(),
                value_type: ValueType::String,
                item_type: None,
            },
            TableColumn {
                id: COL_AMOUNT.to_owned(),
                name: "Amount".to_owned(),
                value_type: ValueType::Integer,
                item_type: None,
            },
            TableColumn {
                id: COL_NOTES.to_owned(),
                name: "Notes".to_owned(),
                value_type: ValueType::String,
                item_type: None,
            },
        ];
        let table_lookup = |value: &planrs_richtext::expression::ValueNode| {
            if let planrs_richtext::expression::ValueAt::Block { block } = &value.at
                && block == RELEASES
            {
                return Lookup::Found(table_handle(RELEASES, &cols));
            }
            lookup(value)
        };
        let formula = json!({
            "name": "Total",
            "rules": [{
                "then": [{
                    "kind": "set",
                    "target": target("Progress"),
                    "value": format!(
                        "<expression v=\"1\"><value block=\"{RELEASES}\" doc=\"{DOC}\"/>.filter(|r| r.<column id=\"{COL_STATUS}\"/> == &quot;Open&quot;).<column id=\"{COL_AMOUNT}\"/>.sum()</expression>"
                    )
                }]
            }]
        });
        let automation = parse_with(&formula, DOC, &table_lookup).unwrap();
        assert!(analyze(&automation).is_ok());
        let releases = format!(
            "v_{}_blk_{}",
            DOC.replace('-', "_"),
            RELEASES.replace('-', "_")
        );
        let status_key = dsl::document::column_name(COL_STATUS);
        let amount_key = dsl::document::column_name(COL_AMOUNT);
        let notes_key = dsl::document::column_name(COL_NOTES);
        assert!(automation.when.contains(&Trigger::Added {
            handle: releases.clone()
        }));
        assert!(automation.when.contains(&Trigger::Removed {
            handle: releases.clone()
        }));
        assert!(automation.when.contains(&Trigger::Changed {
            handle: format!("{releases}.{status_key}")
        }));
        assert!(automation.when.contains(&Trigger::Changed {
            handle: format!("{releases}.{amount_key}")
        }));
        assert!(!automation.when.contains(&Trigger::Changed {
            handle: format!("{releases}.{notes_key}")
        }));
    }

    // FR-AUTO-224: table cell writes wrap typed values (including empty cells
    // of user/reference/url/date/list columns), clear on `()`, append to list
    // columns, and reject mismatched types.
    #[test]
    fn table_cell_value_wrapping_clearing_and_list_appending() {
        use crate::values::{cell_appended_value, cell_value};

        assert_eq!(
            cell_value(Some(ValueType::Integer), None, None, json!(42)),
            Ok(Some(json!({ "type": "integer", "value": 42 })))
        );
        assert_eq!(
            cell_value(Some(ValueType::Integer), None, None, Value::Null),
            Ok(None)
        );
        assert_eq!(
            cell_value(Some(ValueType::User), None, None, json!("u1")),
            Ok(Some(json!({ "type": "user", "value": { "$user": "u1" } })))
        );
        assert_eq!(
            cell_value(Some(ValueType::Reference), None, None, json!("p1")),
            Ok(Some(
                json!({ "type": "reference", "value": { "$ref": "p1" } })
            ))
        );
        assert_eq!(
            cell_value(
                Some(ValueType::Url),
                None,
                None,
                json!("https://planrs.dev")
            ),
            Ok(Some(
                json!({ "type": "url", "value": { "href": "https://planrs.dev" } })
            ))
        );
        assert_eq!(
            cell_value(
                Some(ValueType::Date),
                None,
                None,
                json!("2026-12-03T12:00:00Z")
            ),
            Ok(Some(json!({ "type": "date", "value": "2026-12-03" })))
        );
        assert!(cell_value(Some(ValueType::Integer), None, None, json!("bad")).is_err());
        assert!(cell_value(Some(ValueType::Url), None, None, json!("not-a-url")).is_err());

        assert_eq!(
            cell_appended_value(
                Some(ValueType::List),
                Some(ValueType::String),
                None,
                json!("a")
            ),
            Ok(json!({ "type": "list", "item_type": "string", "value": ["a"] }))
        );
        let existing = json!({ "type": "list", "item_type": "string", "value": ["a"] });
        assert_eq!(
            cell_appended_value(
                Some(ValueType::List),
                Some(ValueType::String),
                Some(&existing),
                json!("b"),
            ),
            Ok(json!({ "type": "list", "item_type": "string", "value": ["a", "b"] }))
        );
        assert!(cell_appended_value(Some(ValueType::String), None, None, json!("a")).is_err());

        // 1st + 2nd append on user, reference, date, and url lists (including
        // when the stored list lacks `item_type`), rejecting invalid URLs on
        // both 1st and 2nd appends.
        let users_1 = cell_appended_value(
            Some(ValueType::List),
            Some(ValueType::User),
            None,
            json!("u1"),
        )
        .unwrap();
        assert_eq!(
            users_1,
            json!({ "type": "list", "item_type": "user", "value": [{ "$user": "u1" }] })
        );
        assert_eq!(
            cell_appended_value(
                Some(ValueType::List),
                Some(ValueType::User),
                Some(&users_1),
                json!("u2"),
            ),
            Ok(json!({
                "type": "list",
                "item_type": "user",
                "value": [{ "$user": "u1" }, { "$user": "u2" }]
            }))
        );
        let users_untyped = json!({ "type": "list", "value": [{ "$user": "u1" }] });
        assert_eq!(
            cell_appended_value(
                Some(ValueType::List),
                Some(ValueType::User),
                Some(&users_untyped),
                json!("u2"),
            ),
            Ok(json!({
                "type": "list",
                "item_type": "user",
                "value": [{ "$user": "u1" }, { "$user": "u2" }]
            }))
        );
        let refs_1 = cell_appended_value(
            Some(ValueType::List),
            Some(ValueType::Reference),
            None,
            json!("p1"),
        )
        .unwrap();
        assert_eq!(
            cell_appended_value(
                Some(ValueType::List),
                Some(ValueType::Reference),
                Some(&refs_1),
                json!("p2"),
            ),
            Ok(json!({
                "type": "list",
                "item_type": "reference",
                "value": [{ "$ref": "p1" }, { "$ref": "p2" }]
            }))
        );
        let dates_1 = cell_appended_value(
            Some(ValueType::List),
            Some(ValueType::Date),
            None,
            json!("2026-12-03T12:00:00Z"),
        )
        .unwrap();
        assert_eq!(
            cell_appended_value(
                Some(ValueType::List),
                Some(ValueType::Date),
                Some(&dates_1),
                json!("2026-12-04T09:30:00Z"),
            ),
            Ok(json!({
                "type": "list",
                "item_type": "date",
                "value": ["2026-12-03", "2026-12-04"]
            }))
        );
        assert!(
            cell_appended_value(
                Some(ValueType::List),
                Some(ValueType::Url),
                None,
                json!("not-a-url"),
            )
            .is_err()
        );
        let urls_1 = cell_appended_value(
            Some(ValueType::List),
            Some(ValueType::Url),
            None,
            json!("https://planrs.dev"),
        )
        .unwrap();
        assert_eq!(
            urls_1,
            json!({
                "type": "list",
                "item_type": "url",
                "value": [{ "href": "https://planrs.dev" }]
            })
        );
        assert!(
            cell_appended_value(
                Some(ValueType::List),
                Some(ValueType::Url),
                Some(&urls_1),
                json!("not-a-url"),
            )
            .is_err()
        );

        // Nested dict-path writes (`Set` + `Append`) on a table row dict cell,
        // including when the column id collides with `ENTRY_FIELDS` (`"checked"`
        // and `"label"`) under DR-0067.
        let dict_col = TableColumn {
            id: "checked".into(),
            name: "Meta".into(),
            value_type: ValueType::Dict,
            item_type: None,
        };
        let list_col = TableColumn {
            id: "label".into(),
            name: "Tags".into(),
            value_type: ValueType::List,
            item_type: Some(ValueType::String),
        };
        let mut dict_owner = table_cell_handle("r1", &dict_col);
        if let Handle::Property {
            value_type, path, ..
        } = &mut dict_owner
        {
            *value_type = Some(ValueType::String);
            *path = vec!["owner".into()];
        }
        let mut dict_tags = table_cell_handle("r1", &dict_col);
        if let Handle::Property {
            value_type,
            item_type,
            path,
            ..
        } = &mut dict_tags
        {
            *value_type = Some(ValueType::List);
            *item_type = Some(ValueType::String);
            *path = vec!["tags".into()];
        }
        let list_cell = table_cell_handle("r1", &list_col);
        assert!(list_cell.slot(None).unwrap().is_typed_cell());
        assert!(!list_cell.slot(None).unwrap().is_entry_field());
        let trigger_prop = Handle::Property {
            name: "Flag".into(),
            document: None,
            block: None,
            value_type: Some(ValueType::Boolean),
            item_type: None,
            path: Vec::new(),
            typed: false,
            source: None,
        };
        let automation = Automation {
            name: "Dict path & DR-0067 collision".into(),
            enabled: true,
            context: BTreeMap::from([
                ("flag".into(), trigger_prop),
                ("owner".into(), dict_owner),
                ("dict_tags".into(), dict_tags),
                ("tags".into(), list_cell),
            ]),
            when: vec![Trigger::Changed {
                handle: "flag".into(),
            }],
            conditions: Vec::new(),
            then: vec![
                Action::Set {
                    handle: "owner".into(),
                    value: "\"Ada\"".into(),
                },
                Action::Append {
                    handle: "dict_tags".into(),
                    value: "\"urgent\"".into(),
                },
                Action::Append {
                    handle: "tags".into(),
                    value: "\"p0\"".into(),
                },
            ],
            page: String::new(),
            rules: Vec::new(),
            functions: Vec::new(),
            other_page_values: BTreeMap::new(),
            ui: None,
            flow: None,
        };
        assert!(analyze(&automation).is_ok(), "{:?}", analyze(&automation));
        let stored = BTreeMap::from([
            (
                Location::property(None, "Flag".into()),
                json!({ "type": "boolean", "value": true }),
            ),
            (
                Location::field("r1".into(), "checked".into()),
                json!({
                    "type": "dict",
                    "value": {
                        "owner": { "type": "string", "value": "Old" },
                        "tags": { "type": "list", "item_type": "string", "value": ["base"] }
                    }
                }),
            ),
        ]);
        let previous = BTreeMap::from([(
            Location::property(None, "Flag".into()),
            Some(json!({ "type": "boolean", "value": false })),
        )]);
        let outcome = run_in(
            &automation,
            &stored,
            &previous,
            &Members::new(),
            &Members::new(),
            &Fired::Changed {
                handle: "flag".into(),
            },
            0,
        )
        .unwrap();
        let Outcome::Ran { writes } = outcome else {
            panic!("expected Ran, got {outcome:?}");
        };
        assert_eq!(writes.len(), 2, "{writes:?}");
        assert_eq!(writes[0].block.as_deref(), Some("r1"));
        assert_eq!(writes[0].property, "checked");
        assert_eq!(
            writes[0].value,
            Some(json!({
                "type": "dict",
                "value": {
                    "owner": { "type": "string", "value": "Ada" },
                    "tags": { "type": "list", "item_type": "string", "value": ["base", "urgent"] }
                }
            }))
        );
        assert_eq!(writes[1].block.as_deref(), Some("r1"));
        assert_eq!(writes[1].property, "label");
        assert_eq!(
            writes[1].value,
            Some(json!({ "type": "list", "item_type": "string", "value": ["p0"] }))
        );
    }

    // FR-AUTO-238: appending to an own-page checklist typechecks against the
    // checklist entry record shape `{ checked: boolean, label: string }`,
    // emits `append_entry` writes in order (including inside For each), and
    // records membership writes so self-watching cycles are detected.
    #[test]
    fn rules_append_to_checklist_checks_entry_shape_and_runs() {
        const PAGE: &str = "0190a000-0000-7000-8000-000000000001";
        const LIST: &str = "0190a000-0000-7000-8000-0000000000c1";
        const OTHER_LIST: &str = "0190a000-0000-7000-8000-0000000000c2";
        const PROP_STATUS: &str = "0190a000-0000-7000-8000-000000000010";

        use planrs_richtext::expression::{ValueAt, ValueNode};

        let lookup = |value: &ValueNode| match &value.at {
            ValueAt::Property { property } if property == PROP_STATUS => {
                Lookup::Found(Handle::Property {
                    name: "Status".into(),
                    document: None,
                    block: None,
                    value_type: Some(ValueType::String),
                    item_type: None,
                    path: Vec::new(),
                    typed: false,
                    source: None,
                })
            }
            ValueAt::Block { block } if block == LIST => Lookup::Found(checklist_handle(LIST)),
            ValueAt::Block { block } if block == OTHER_LIST => {
                Lookup::Found(checklist_handle(OTHER_LIST))
            }
            _ => Lookup::Gone,
        };

        let make = |value_xml: &str| {
            let mut auto = model::read_rules(&json!({
                "name": "Checklist append",
                "rules": [{
                    "on": format!("<expression v=\"1\"><value doc=\"{PAGE}\" property=\"{PROP_STATUS}\"/>.changed</expression>"),
                    "if": [],
                    "then": [{
                        "kind": "append",
                        "target": { "value": { "doc": PAGE, "block": LIST } },
                        "value": value_xml,
                    }]
                }]
            }))
            .unwrap();
            resolve(&mut auto, PAGE, &lookup);
            auto
        };

        // 1. Valid object matching `{ label, checked }` passes analysis & produces append_entry write.
        let valid = make(
            "<expression v=\"1\">#{ label: &quot;Follow up&quot;, checked: false }</expression>",
        );
        let analysis = analyze(&valid).unwrap();
        let members_loc = valid
            .context
            .values()
            .find_map(Handle::members_location)
            .unwrap();
        assert!(analysis.writes.contains(&members_loc));
        let stored = BTreeMap::from([(
            Location::property(None, "Status".into()),
            json!({ "type": "string", "value": "Done" }),
        )]);
        let previous = BTreeMap::from([(
            Location::property(None, "Status".into()),
            Some(json!({ "type": "string", "value": "Open" })),
        )]);
        let outcome = run_in(
            &valid,
            &stored,
            &previous,
            &Members::new(),
            &Members::new(),
            &Fired::Rules { rules: vec![0] },
            0,
        )
        .unwrap();
        let Outcome::Rules { writes, .. } = outcome else {
            panic!("expected Outcome::Rules, got {outcome:?}");
        };
        assert_eq!(
            writes,
            vec![Write {
                document: None,
                block: Some(LIST.into()),
                property: String::new(),
                value: Some(json!({ "label": "Follow up", "checked": false })),
                append_entry: true,
                replace_checklist: false,
            }]
        );

        // 2. Partial entry `#{ label: "Only label" }` fits & defaults `checked: false`.
        let partial = make("<expression v=\"1\">#{ label: &quot;Only label&quot; }</expression>");
        assert!(analyze(&partial).is_ok());
        let Outcome::Rules { writes, .. } = run_in(
            &partial,
            &stored,
            &previous,
            &Members::new(),
            &Members::new(),
            &Fired::Rules { rules: vec![0] },
            0,
        )
        .unwrap() else {
            panic!("expected Outcome::Rules");
        };
        assert_eq!(
            writes[0].value,
            Some(json!({ "label": "Only label", "checked": false }))
        );

        // 3. Plain string, wrong field type, or unknown field are all refused by typechecker.
        assert!(
            analyze(&make(
                "<expression v=\"1\">&quot;Plain text&quot;</expression>"
            ))
            .is_err()
        );
        assert!(analyze(&make("<expression v=\"1\">#{ label: &quot;Bad&quot;, checked: &quot;yes&quot; }</expression>")).is_err());
        assert!(
            analyze(&make(
                "<expression v=\"1\">#{ title: &quot;Wrong field&quot; }</expression>"
            ))
            .is_err()
        );

        // 4. Appending an entry from another checklist via For each works end-to-end.
        let mut copy_auto = model::read_rules(&json!({
            "name": "Copy entries",
            "rules": [{
                "on": format!("<expression v=\"1\"><value doc=\"{PAGE}\" block=\"{OTHER_LIST}\"/>.added</expression>"),
                "if": [],
                "then": [{
                    "kind": "for_each",
                    "list": format!("<expression v=\"1\"><value doc=\"{PAGE}\" of=\"added\" block=\"{OTHER_LIST}\"/></expression>"),
                    "item": "entry",
                    "then": [{
                        "kind": "append",
                        "target": { "value": { "doc": PAGE, "block": LIST } },
                        "value": "<expression v=\"1\">entry</expression>"
                    }]
                }]
            }]
        }))
        .unwrap();
        resolve(&mut copy_auto, PAGE, &lookup);
        assert!(analyze(&copy_auto).is_ok(), "{:?}", analyze(&copy_auto));

        // 5. FR-AUTO-248: `Set` targeting an own-page checklist accepts a list of
        // `{ label, checked }` records (e.g., `#Checklist.map(|e| (e + #{ checked: true }))`),
        // allows same-rule self-modification without conflict, emits `replace_checklist`,
        // accepts `[]` / `()`, and refuses wrong shapes & foreign checklists.
        let mut check_all = model::read_rules(&json!({
            "name": "Check all entries",
            "rules": [{
                "on": format!("<expression v=\"1\"><value doc=\"{PAGE}\" block=\"{LIST}\"/>.changed</expression>"),
                "if": [],
                "then": [{
                    "kind": "set",
                    "target": { "value": { "doc": PAGE, "block": LIST } },
                    "value": format!("<expression v=\"1\"><value doc=\"{PAGE}\" block=\"{LIST}\"/>.map(|entry| (entry + #{{ checked: true }}))</expression>")
                }]
            }]
        }))
        .unwrap();
        resolve(&mut check_all, PAGE, &lookup);
        let set_analysis = analyze(&check_all).unwrap();
        assert!(set_analysis.writes.contains(&members_loc));
        assert!(conflicts("check-all", &check_all, &[]).is_empty());

        let list_name = check_all
            .context
            .iter()
            .find_map(|(k, h)| (h.checklist_block() == Some(LIST)).then(|| k.clone()))
            .unwrap();
        let entry_slot = |entry_id: &str, field: &str| Slot {
            name: field.to_owned(),
            document: None,
            block: Some(entry_id.to_owned()),
            path: Vec::new(),
            value_type: if field == "checked" {
                Some(ValueType::Boolean)
            } else {
                Some(ValueType::String)
            },
            item_type: None,
            typed: false,
        };
        let members = Members::from([(
            list_name,
            vec![
                BTreeMap::from([
                    ("checked".into(), entry_slot("e1", "checked")),
                    ("label".into(), entry_slot("e1", "label")),
                ]),
                BTreeMap::from([
                    ("checked".into(), entry_slot("e2", "checked")),
                    ("label".into(), entry_slot("e2", "label")),
                ]),
            ],
        )]);
        let checklist_stored = BTreeMap::from([
            (entry_slot("e1", "checked").location(), json!(false)),
            (entry_slot("e1", "label").location(), json!("First")),
            (entry_slot("e2", "checked").location(), json!(true)),
            (entry_slot("e2", "label").location(), json!("Second")),
        ]);
        let Outcome::Rules { writes, .. } = run_in(
            &check_all,
            &checklist_stored,
            &BTreeMap::new(),
            &members,
            &members,
            &Fired::Rules { rules: vec![0] },
            0,
        )
        .unwrap() else {
            panic!("expected Outcome::Rules");
        };
        assert_eq!(
            writes,
            vec![Write {
                document: None,
                block: Some(LIST.into()),
                property: String::new(),
                value: Some(json!([
                    { "label": "First", "checked": true },
                    { "label": "Second", "checked": true },
                ])),
                append_entry: false,
                replace_checklist: true,
            }]
        );

        // Wrong element shape or non-list value is refused when setting a checklist.
        let mut bad_set = model::read_rules(&json!({
            "name": "Bad checklist set",
            "rules": [{
                "on": format!("<expression v=\"1\"><value doc=\"{PAGE}\" property=\"{PROP_STATUS}\"/>.changed</expression>"),
                "if": [],
                "then": [{
                    "kind": "set",
                    "target": { "value": { "doc": PAGE, "block": LIST } },
                    "value": "<expression v=\"1\">[&quot;plain text&quot;]</expression>"
                }]
            }]
        }))
        .unwrap();
        resolve(&mut bad_set, PAGE, &lookup);
        assert!(analyze(&bad_set).is_err());

        // Cross-rule conflict: Rule 1 sets `#Checklist`, Rule 2 watches `#Checklist.changed`.
        let mut cross_checklist = model::read_rules(&json!({
            "name": "Cross-rule checklist conflict",
            "rules": [
                {
                    "on": format!("<expression v=\"1\"><value doc=\"{PAGE}\" property=\"{PROP_STATUS}\"/>.changed</expression>"),
                    "if": [],
                    "then": [{
                        "kind": "set",
                        "target": { "value": { "doc": PAGE, "block": LIST } },
                        "value": "<expression v=\"1\">[]</expression>"
                    }]
                },
                {
                    "on": format!("<expression v=\"1\"><value doc=\"{PAGE}\" block=\"{LIST}\"/>.changed</expression>"),
                    "if": [],
                    "then": [{
                        "kind": "set",
                        "target": { "value": { "doc": PAGE, "property": PROP_STATUS } },
                        "value": "<expression v=\"1\">&quot;Done&quot;</expression>"
                    }]
                }
            ]
        }))
        .unwrap();
        resolve(&mut cross_checklist, PAGE, &lookup);
        let cross_problems = conflicts("cross", &cross_checklist, &[]);
        assert_eq!(cross_problems.len(), 2, "{cross_problems:?}");
    }

    #[test]
    fn listing_groups_rules_sharing_one_schedule_header() {
        const PROP_A: &str = "0190a000-0000-7000-8000-00000000a001";
        const PROP_B: &str = "0190a000-0000-7000-8000-00000000a002";
        let auto = model::read_rules(&json!({
            "name": "Forked schedule",
            "rules": [
                {
                    "on": "<expression v=\"1\">schedule(&quot;0 9 * * *&quot;, &quot;Europe/Berlin&quot;)</expression>",
                    "if": ["<expression v=\"1\">today == today</expression>"],
                    "then": [{
                        "kind": "set",
                        "target": { "value": { "doc": DOC, "property": PROP_A } },
                        "value": "<expression v=\"1\">&quot;A&quot;</expression>"
                    }]
                },
                {
                    "on": "<expression v=\"1\">schedule(&quot;0 9 * * *&quot;, &quot;Europe/Berlin&quot;)</expression>",
                    "if": ["<expression v=\"1\">true</expression>"],
                    "then": [{
                        "kind": "set",
                        "target": { "value": { "doc": DOC, "property": PROP_B } },
                        "value": "<expression v=\"1\">today</expression>"
                    }]
                }
            ]
        }))
        .unwrap();
        let label_for = |prop: &str| {
            let Ok(planrs_richtext::expression::Expression::Code(pieces)) =
                planrs_richtext::expression::read(&format!(
                    "<expression v=\"1\"><value doc=\"{DOC}\" property=\"{prop}\"/></expression>"
                ))
            else {
                unreachable!()
            };
            let [planrs_richtext::expression::Piece::Value(value)] = pieces.as_slice() else {
                unreachable!()
            };
            dsl::document::value_name(value)
        };
        let labels = BTreeMap::from([
            (label_for(PROP_A), "Status".to_owned()),
            (label_for(PROP_B), "Completed".to_owned()),
        ]);
        let text = listing_with(&auto, &labels);
        assert_eq!(
            text.matches("on schedule(\"0 9 * * *\", \"Europe/Berlin\") {")
                .count(),
            1,
            "expected forked rules sharing a schedule to list under one schedule block:\n{text}"
        );
        assert!(text.contains("  if today == today {\n    #Status = \"A\";\n  }\n"));
        assert!(text.contains("  if true {\n    #Completed = today;\n  }\n"));
    }

    // FR-AUTO-240, FR-AUTO-243: structured If/else inside rules and ForEach, formula refusal, depth cap.
    #[test]
    fn structured_if_else_checks_runs_lists_and_enforces_bounds() {
        const PAGE: &str = "0190a000-0000-7000-8000-00000000b000";
        const PROP_SCORE: &str = "0190a000-0000-7000-8000-00000000b001";
        const PROP_GRADE: &str = "0190a000-0000-7000-8000-00000000b002";
        const CHECKLIST: &str = "0190a000-0000-7000-8000-00000000b003";

        let lookup = |value: &planrs_richtext::expression::ValueNode| match &value.at {
            planrs_richtext::expression::ValueAt::Property { property }
                if property == PROP_SCORE =>
            {
                Lookup::Found(property_handle(
                    "Score",
                    None,
                    &json!({ "type": "integer", "value": 0 }),
                ))
            }
            planrs_richtext::expression::ValueAt::Property { property }
                if property == PROP_GRADE =>
            {
                Lookup::Found(property_handle(
                    "Grade",
                    None,
                    &json!({ "type": "string", "value": "" }),
                ))
            }
            planrs_richtext::expression::ValueAt::Block { block } if block == CHECKLIST => {
                Lookup::Found(checklist_handle(CHECKLIST))
            }
            _ => Lookup::Gone,
        };

        let score_chip = format!("<value doc=\"{PAGE}\" property=\"{PROP_SCORE}\"/>");
        let grade_target = json!({ "value": { "doc": PAGE, "property": PROP_GRADE } });
        let stored = json!({
            "name": "Grade bands",
            "rules": [{
                "on": format!("<expression v=\"1\">{score_chip}.changed</expression>"),
                "if": [],
                "then": [{
                    "kind": "if",
                    "condition": format!("<expression v=\"1\">{score_chip} &gt;= 90</expression>"),
                    "then": [{
                        "kind": "set",
                        "target": grade_target,
                        "value": "<expression v=\"1\">&quot;A&quot;</expression>"
                    }],
                    "else": [{
                        "kind": "if",
                        "condition": format!("<expression v=\"1\">{score_chip} &gt;= 70</expression>"),
                        "then": [{
                            "kind": "set",
                            "target": grade_target,
                            "value": "<expression v=\"1\">&quot;B&quot;</expression>"
                        }],
                        "else": [{
                            "kind": "set",
                            "target": grade_target,
                            "value": "<expression v=\"1\">&quot;C&quot;</expression>"
                        }]
                    }]
                }]
            }]
        });
        let auto = parse_with(&stored, PAGE, &lookup).unwrap();
        assert!(analyze(&auto).is_ok(), "{:?}", analyze(&auto));

        // Listing prints clean `if ... else if ... else ...` under one `on` block.
        let listed = listing_with(&auto, &labels_of(&auto));
        assert!(
            listed.contains(
                "on #Score.changed {\n  if #Score >= 90 {\n    #Grade = \"A\";\n  } else if #Score >= 70 {\n    #Grade = \"B\";\n  } else {\n    #Grade = \"C\";\n  }\n}\n"
            ),
            "unexpected listing:\n{listed}"
        );

        // Runs `then`, `else if`, and `else` accurately.
        for (score, expected) in [(95, "A"), (75, "B"), (40, "C")] {
            let stored_vals = BTreeMap::from([
                (
                    Location::property(None, "Score".into()),
                    json!({ "type": "integer", "value": score }),
                ),
                (
                    Location::property(None, "Grade".into()),
                    json!({ "type": "string", "value": "" }),
                ),
            ]);
            let Outcome::Rules { writes, .. } = run_in(
                &auto,
                &stored_vals,
                &BTreeMap::new(),
                &BTreeMap::new(),
                &BTreeMap::new(),
                &Fired::Rules { rules: vec![0] },
                0,
            )
            .unwrap() else {
                panic!("expected Outcome::Rules");
            };
            assert_eq!(writes.len(), 1);
            assert_eq!(
                writes[0].value,
                Some(json!({ "type": "string", "value": expected }))
            );
        }

        // If inside ForEach runs selectively per checklist item.
        let loop_stored = json!({
            "name": "Conditional loop",
            "rules": [{
                "on": format!("<expression v=\"1\">{score_chip}.changed</expression>"),
                "if": [],
                "then": [{
                    "kind": "for_each",
                    "list": format!("<expression v=\"1\"><value doc=\"{PAGE}\" block=\"{CHECKLIST}\"/></expression>"),
                    "item": "entry",
                    "then": [{
                        "kind": "if",
                        "condition": "<expression v=\"1\"><item field=\"label\"/> == &quot;Ship&quot;</expression>",
                        "then": [{
                            "kind": "set",
                            "target": { "item": { "field": "checked" } },
                            "value": "<expression v=\"1\">true</expression>"
                        }]
                    }]
                }]
            }]
        });
        let loop_auto = parse_with(&loop_stored, PAGE, &lookup).unwrap();
        assert!(analyze(&loop_auto).is_ok(), "{:?}", analyze(&loop_auto));
        let checklist_name = loop_auto
            .context
            .iter()
            .find_map(|(k, h)| matches!(h, Handle::List { .. }).then(|| k.clone()))
            .unwrap();
        let entry_slot = |block: &str, field: &str, value_type: ValueType| Slot {
            name: field.into(),
            document: None,
            block: Some(block.into()),
            value_type: Some(value_type),
            item_type: None,
            path: Vec::new(),
            typed: false,
        };
        let members = BTreeMap::from([(
            checklist_name,
            vec![
                BTreeMap::from([
                    ("label".into(), entry_slot("e1", "label", ValueType::String)),
                    (
                        "checked".into(),
                        entry_slot("e1", "checked", ValueType::Boolean),
                    ),
                ]),
                BTreeMap::from([
                    ("label".into(), entry_slot("e2", "label", ValueType::String)),
                    (
                        "checked".into(),
                        entry_slot("e2", "checked", ValueType::Boolean),
                    ),
                ]),
            ],
        )]);
        let loop_vals = BTreeMap::from([
            (Location::field("e1".into(), "label".into()), json!("Ship")),
            (Location::field("e1".into(), "checked".into()), json!(false)),
            (Location::field("e2".into(), "label".into()), json!("Keep")),
            (Location::field("e2".into(), "checked".into()), json!(false)),
        ]);
        let Outcome::Rules { writes, .. } = run_in(
            &loop_auto,
            &loop_vals,
            &BTreeMap::new(),
            &members,
            &BTreeMap::new(),
            &Fired::Rules { rules: vec![0] },
            0,
        )
        .unwrap() else {
            panic!("expected Outcome::Rules");
        };
        assert_eq!(writes.len(), 1);
        assert_eq!(writes[0].block.as_deref(), Some("e1"));
        assert_eq!(writes[0].property, "checked");
        assert_eq!(writes[0].value, Some(json!(true)));

        // If inside a formula is refused.
        let formula_if = parse_with(
            &json!({
                "name": "Bad formula",
                "rules": [{
                    "if": [],
                    "then": [{
                        "kind": "if",
                        "condition": "<expression v=\"1\">true</expression>",
                        "then": [{
                            "kind": "set",
                            "target": grade_target,
                            "value": "<expression v=\"1\">&quot;A&quot;</expression>"
                        }]
                    }]
                }]
            }),
            PAGE,
            &lookup,
        )
        .unwrap();
        assert!(analyze(&formula_if).is_err());

        // Nesting beyond MAX_ACTION_DEPTH is refused at parse time (NFR-AUTO-002).
        let mut deep = json!({
            "kind": "set",
            "target": grade_target,
            "value": "<expression v=\"1\">&quot;Deep&quot;</expression>"
        });
        for _ in 0..=MAX_ACTION_DEPTH {
            deep = json!({
                "kind": "if",
                "condition": "<expression v=\"1\">true</expression>",
                "then": [deep]
            });
        }
        let deep_stored = json!({
            "name": "Too deep",
            "rules": [{
                "on": format!("<expression v=\"1\">{score_chip}.changed</expression>"),
                "if": [],
                "then": [deep]
            }]
        });
        assert!(parse(&deep_stored).is_err());
    }

    // FR-AUTO-241, FR-AUTO-242, FR-AUTO-243: acyclic shared functions, run-once memoization,
    // refined FR-AUTO-198, transitive scopes, recursion/cycle refusal, and rewrite_ids.
    #[test]
    fn shared_functions_run_once_enforce_acyclic_bounds_and_transitive_scopes() {
        const PAGE: &str = "0190a000-0000-7000-8000-00000000c000";
        const COPIED_PAGE: &str = "0190a000-0000-7000-8000-00000000d000";
        const OTHER_PAGE: &str = "0190a000-0000-7000-8000-00000000c999";
        const PROP_A: &str = "0190a000-0000-7000-8000-00000000c001";
        const PROP_B: &str = "0190a000-0000-7000-8000-00000000c002";
        const PROP_OUT: &str = "0190a000-0000-7000-8000-00000000c003";
        const PROP_LOG: &str = "0190a000-0000-7000-8000-00000000c004";
        const PROP_EXT: &str = "0190a000-0000-7000-8000-00000000c005";

        let lookup = |value: &planrs_richtext::expression::ValueNode| match &value.at {
            planrs_richtext::expression::ValueAt::Property { property } if property == PROP_A => {
                Lookup::Found(property_handle(
                    "Alpha",
                    None,
                    &json!({ "type": "integer", "value": 0 }),
                ))
            }
            planrs_richtext::expression::ValueAt::Property { property } if property == PROP_B => {
                Lookup::Found(property_handle(
                    "Beta",
                    None,
                    &json!({ "type": "integer", "value": 0 }),
                ))
            }
            planrs_richtext::expression::ValueAt::Property { property } if property == PROP_OUT => {
                Lookup::Found(property_handle(
                    "Out",
                    None,
                    &json!({ "type": "string", "value": "" }),
                ))
            }
            planrs_richtext::expression::ValueAt::Property { property } if property == PROP_LOG => {
                Lookup::Found(property_handle(
                    "Log",
                    None,
                    &json!({ "type": "list", "item_type": "string", "value": [] }),
                ))
            }
            planrs_richtext::expression::ValueAt::Property { property }
                if property == PROP_EXT && value.doc == OTHER_PAGE =>
            {
                Lookup::Found(property_handle(
                    "Remote",
                    Some(OTHER_PAGE),
                    &json!({ "type": "string", "value": "" }),
                ))
            }
            _ => Lookup::Gone,
        };

        let a_chip = format!("<value doc=\"{PAGE}\" property=\"{PROP_A}\"/>");
        let b_chip = format!("<value doc=\"{PAGE}\" property=\"{PROP_B}\"/>");
        let out_target = json!({ "value": { "doc": PAGE, "property": PROP_OUT } });
        let log_target = json!({ "value": { "doc": PAGE, "property": PROP_LOG } });

        // 1. Two triggers sharing `branch_1` pass FR-AUTO-198 and execute `branch_1` ONCE per snapshot!
        let shared_stored = json!({
            "name": "Shared branch",
            "functions": [
                {
                    "name": "branch_outer",
                    "then": [{ "kind": "invoke", "function": "branch_1" }]
                },
                {
                    "name": "branch_1",
                    "then": [
                        {
                            "kind": "set",
                            "target": out_target,
                            "value": "<expression v=\"1\">&quot;Shared&quot;</expression>"
                        },
                        {
                            "kind": "append",
                            "target": log_target,
                            "value": "<expression v=\"1\">&quot;hit&quot;</expression>"
                        }
                    ]
                }
            ],
            "rules": [
                {
                    "on": format!("<expression v=\"1\">{a_chip}.changed</expression>"),
                    "if": [],
                    "then": [{
                        "kind": "if",
                        "condition": format!("<expression v=\"1\">{a_chip} &gt; 0</expression>"),
                        "then": [{ "kind": "invoke", "function": "branch_outer" }]
                    }]
                },
                {
                    "on": format!("<expression v=\"1\">{b_chip}.changed</expression>"),
                    "if": [],
                    "then": [{
                        "kind": "if",
                        "condition": format!("<expression v=\"1\">{b_chip} &gt; 0</expression>"),
                        "then": [{ "kind": "invoke", "function": "branch_1" }]
                    }]
                }
            ]
        });
        let shared = parse_with(&shared_stored, PAGE, &lookup).unwrap();
        let analysis = analyze(&shared).unwrap();
        assert!(
            analysis
                .writes
                .contains(&Location::property(None, "Out".into()))
        );
        assert!(
            analysis
                .writes
                .contains(&Location::property(None, "Log".into()))
        );

        // Callee-first topological ordering in listing: `branch_1` appears BEFORE `branch_outer`.
        let listed = listing_with(&shared, &labels_of(&shared));
        let pos_inner = listed.find("fn branch_1() {").expect("fn branch_1");
        let pos_outer = listed.find("fn branch_outer() {").expect("fn branch_outer");
        let pos_on = listed
            .find("on #Alpha.changed {")
            .expect("on #Alpha.changed");
        assert!(
            pos_inner < pos_outer && pos_outer < pos_on,
            "listing:\n{listed}"
        );
        assert!(listed.contains("branch_outer();"), "listing:\n{listed}");
        assert!(listed.contains("branch_1();"), "listing:\n{listed}");

        // Both rules fire in one update -> `branch_1` runs ONCE, so Log gets only one `"hit"`.
        let vals = BTreeMap::from([
            (
                Location::property(None, "Alpha".into()),
                json!({ "type": "integer", "value": 5 }),
            ),
            (
                Location::property(None, "Beta".into()),
                json!({ "type": "integer", "value": 9 }),
            ),
            (
                Location::property(None, "Out".into()),
                json!({ "type": "string", "value": "" }),
            ),
            (
                Location::property(None, "Log".into()),
                json!({ "type": "list", "item_type": "string", "value": [] }),
            ),
        ]);
        let Outcome::Rules { writes, .. } = run_in(
            &shared,
            &vals,
            &BTreeMap::new(),
            &BTreeMap::new(),
            &BTreeMap::new(),
            &Fired::Rules { rules: vec![0, 1] },
            0,
        )
        .unwrap() else {
            panic!("expected Outcome::Rules");
        };
        let log_write = writes.iter().find(|w| w.property == "Log").unwrap();
        assert_eq!(
            log_write.value,
            Some(json!({ "type": "list", "item_type": "string", "value": ["hit"] }))
        );

        // 2. Distinct writers across rules STILL collide under FR-AUTO-198.
        let conflict_stored = json!({
            "name": "Conflicting writers",
            "functions": [{
                "name": "branch_1",
                "then": [{
                    "kind": "set",
                    "target": out_target,
                    "value": "<expression v=\"1\">&quot;One&quot;</expression>"
                }]
            }],
            "rules": [
                {
                    "on": format!("<expression v=\"1\">{a_chip}.changed</expression>"),
                    "if": [],
                    "then": [{ "kind": "invoke", "function": "branch_1" }]
                },
                {
                    "on": format!("<expression v=\"1\">{b_chip}.changed</expression>"),
                    "if": [],
                    "then": [{
                        "kind": "set",
                        "target": out_target,
                        "value": "<expression v=\"1\">&quot;Two&quot;</expression>"
                    }]
                }
            ]
        });
        let conflict = parse_with(&conflict_stored, PAGE, &lookup).unwrap();
        let problems = analyze(&conflict).unwrap_err();
        assert!(
            problems
                .iter()
                .any(|p| p.rule == Some(1) && p.message.contains("which rule 1 writes too")),
            "expected FR-AUTO-198 refusal: {problems:?}"
        );

        // 3. Direct self-recursion & mutual recursion are refused (FR-AUTO-241).
        let self_rec = parse_with(
            &json!({
                "name": "Self rec",
                "functions": [{
                    "name": "loop_me",
                    "then": [{ "kind": "invoke", "function": "loop_me" }]
                }],
                "rules": [{
                    "on": format!("<expression v=\"1\">{a_chip}.changed</expression>"),
                    "if": [],
                    "then": [{ "kind": "invoke", "function": "loop_me" }]
                }]
            }),
            PAGE,
            &lookup,
        )
        .unwrap();
        assert!(
            analyze(&self_rec)
                .unwrap_err()
                .iter()
                .any(|p| p.message.contains("recursive")),
            "expected direct recursion refusal"
        );

        let mutual_rec = parse_with(
            &json!({
                "name": "Mutual rec",
                "functions": [
                    { "name": "f1", "then": [{ "kind": "invoke", "function": "f2" }] },
                    { "name": "f2", "then": [{ "kind": "invoke", "function": "f1" }] }
                ],
                "rules": [{
                    "on": format!("<expression v=\"1\">{a_chip}.changed</expression>"),
                    "if": [],
                    "then": [{ "kind": "invoke", "function": "f1" }]
                }]
            }),
            PAGE,
            &lookup,
        )
        .unwrap();
        assert!(
            analyze(&mutual_rec)
                .unwrap_err()
                .iter()
                .any(|p| p.message.contains("recursive")),
            "expected mutual recursion refusal"
        );

        // 4. Unknown function & exponential DAG expansion > MAX_EXPANDED_ACTIONS are refused.
        let unknown_fn = parse_with(
            &json!({
                "name": "Unknown callee",
                "rules": [{
                    "on": format!("<expression v=\"1\">{a_chip}.changed</expression>"),
                    "if": [],
                    "then": [{ "kind": "invoke", "function": "missing_fn" }]
                }]
            }),
            PAGE,
            &lookup,
        )
        .unwrap();
        assert!(
            analyze(&unknown_fn)
                .unwrap_err()
                .iter()
                .any(|p| p.message.contains("unknown function")),
            "expected unknown function refusal"
        );

        let mut exp_fns = Vec::new();
        for i in 0..9 {
            exp_fns.push(json!({
                "name": format!("f{i}"),
                "then": [
                    { "kind": "invoke", "function": format!("f{}", i + 1) },
                    { "kind": "invoke", "function": format!("f{}", i + 1) }
                ]
            }));
        }
        exp_fns.push(json!({
            "name": "f9",
            "then": [{
                "kind": "set",
                "target": out_target,
                "value": "<expression v=\"1\">&quot;x&quot;</expression>"
            }]
        }));
        let exp_dag = parse_with(
            &json!({
                "name": "Exponential DAG",
                "functions": exp_fns,
                "rules": [{
                    "on": format!("<expression v=\"1\">{a_chip}.changed</expression>"),
                    "if": [],
                    "then": [{ "kind": "invoke", "function": "f0" }]
                }]
            }),
            PAGE,
            &lookup,
        )
        .unwrap();
        assert!(
            analyze(&exp_dag)
                .unwrap_err()
                .iter()
                .any(|p| p.message.contains("expanded actions")),
            "expected MAX_EXPANDED_ACTIONS refusal"
        );

        // 5. Transitive single-value scope (old(#Alpha)) & transitive FR-AUTO-042 (schedule own-page).
        let old_chip = format!("<value doc=\"{PAGE}\" of=\"old\" property=\"{PROP_A}\"/>");
        let single_caller_old = parse_with(
            &json!({
                "name": "Single caller old",
                "functions": [{
                    "name": "branch_old",
                    "then": [{
                        "kind": "set",
                        "target": out_target,
                        "value": format!("<expression v=\"1\">`was ${{{old_chip}}}`</expression>")
                    }]
                }],
                "rules": [{
                    "on": format!("<expression v=\"1\">{a_chip}.changed</expression>"),
                    "if": [],
                    "then": [{ "kind": "invoke", "function": "branch_old" }]
                }]
            }),
            PAGE,
            &lookup,
        )
        .unwrap();
        assert!(
            analyze(&single_caller_old).is_ok(),
            "{:?}",
            analyze(&single_caller_old)
        );

        let multi_caller_old = parse_with(
            &json!({
                "name": "Multi caller old",
                "functions": [{
                    "name": "branch_old",
                    "then": [{
                        "kind": "set",
                        "target": out_target,
                        "value": format!("<expression v=\"1\">`was ${{{old_chip}}}`</expression>")
                    }]
                }],
                "rules": [
                    {
                        "on": format!("<expression v=\"1\">{a_chip}.changed</expression>"),
                        "if": [],
                        "then": [{ "kind": "invoke", "function": "branch_old" }]
                    },
                    {
                        "on": format!("<expression v=\"1\">{b_chip}.changed</expression>"),
                        "if": [],
                        "then": [{ "kind": "invoke", "function": "branch_old" }]
                    }
                ]
            }),
            PAGE,
            &lookup,
        )
        .unwrap();
        assert!(
            analyze(&multi_caller_old).is_err(),
            "old(#Alpha) in function called by both #Alpha and #Beta must be refused"
        );

        let schedule_remote = parse_with(
            &json!({
                "name": "Schedule remote fn",
                "functions": [{
                    "name": "branch_remote",
                    "then": [{
                        "kind": "set",
                        "target": out_target,
                        "value": format!("<expression v=\"1\"><value doc=\"{OTHER_PAGE}\" property=\"{PROP_EXT}\"/></expression>")
                    }]
                }],
                "rules": [{
                    "on": "<expression v=\"1\">schedule(&quot;0 9 * * *&quot;, &quot;UTC&quot;)</expression>",
                    "if": [],
                    "then": [{ "kind": "invoke", "function": "branch_remote" }]
                }]
            }),
            PAGE,
            &lookup,
        )
        .unwrap();
        assert!(
            analyze(&schedule_remote)
                .unwrap_err()
                .iter()
                .any(|p| p.message.contains("own values")),
            "scheduled rule invoking function reading another page must be refused (FR-AUTO-042)"
        );

        // 6. rewrite_ids rewrites doc IDs inside functions[] and If condition/then/else (FR-AUTO-129).
        let rewritten = rewrite_ids(
            &shared_stored,
            &BTreeMap::from([(PAGE.to_owned(), COPIED_PAGE.to_owned())]),
        );
        let rewritten_text = rewritten.to_string();
        assert!(
            !rewritten_text.contains(PAGE),
            "old page ID leaked after rewrite_ids:\n{rewritten_text}"
        );
        assert!(
            rewritten_text.contains(COPIED_PAGE),
            "copied page ID missing after rewrite_ids"
        );
    }
}
