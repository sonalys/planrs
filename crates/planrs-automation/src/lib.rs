//! Document automations (DR-0062): WHEN a trigger fires, IF every condition
//! holds, THEN write. Conditions and written values are Rhai expressions;
//! the rest is data, so what an automation watches and writes is known
//! without running it.
//!
//! The crate is pure and shared: the core runs it in the browser's WASM for
//! changes a device makes, offline too, and natively on the server for
//! schedules. See `automations.spec.md` (`FR-AUTO`).

mod analysis;
mod engine;
mod listing;
mod model;
mod run;
mod values;

pub use analysis::{
    Analysis, MAX_ACTIONS, MAX_CONDITIONS, MAX_EXPRESSION_BYTES, MAX_HANDLES, MAX_NAME_BYTES,
    MAX_SCHEDULE_MINUTES, MAX_TRIGGERS, MIN_SCHEDULE_MINUTES, Problem, analyze,
};
pub use engine::MAX_OPERATIONS;
pub use listing::listing;
pub use model::{Action, Automation, Handle, Part, Trigger};
pub use run::{Failure, Fired, Outcome, Write, run};

/// Reads an automation from its stored value. A value this version does not
/// understand (a trigger or action a newer client added) is an error, so it
/// is never run half understood.
pub fn parse(value: &serde_json::Value) -> Result<Automation, String> {
    Automation::deserialize(value).map_err(|error| error.to_string())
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

    fn stored(progress: i64, status: &str) -> BTreeMap<String, Value> {
        BTreeMap::from([
            (
                "Progress".to_owned(),
                json!({ "type": "integer", "value": progress }),
            ),
            (
                "Status".to_owned(),
                json!({ "type": "string", "value": status }),
            ),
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
        assert_eq!(analysis.watches, ["Progress".to_owned()].into());
        assert_eq!(
            analysis.writes,
            ["Log".to_owned(), "Status".to_owned()].into()
        );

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
                        property: "Status".into(),
                        value: Some(json!({ "type": "string", "value": "Done" })),
                    },
                    Write {
                        property: "Log".into(),
                        value: Some(json!({
                            "type": "list",
                            "item_type": "string",
                            "value": ["2026-12-03", "done at 100%"]
                        })),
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
            &Fired::Schedule,
            NOON_2026_12_03,
        )
        .unwrap() else {
            panic!("ran");
        };
        assert_eq!(
            writes[0].value,
            Some(json!({ "type": "string", "value": "schedule 2026-12-03 1796299200000" }))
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
            &Fired::Schedule,
            NOON_2026_12_03,
        );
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

    // FR-AUTO-002: an unknown field anywhere is not understood either.
    #[test]
    fn an_unknown_field_is_not_understood() {
        for value in [
            json!({ "name": "x", "later": true }),
            json!({ "name": "x", "context": { "a": { "kind": "property", "name": "A", "document": "d" } } }),
            json!({ "name": "x", "when": [{ "kind": "schedule", "every_minutes": 1, "at": "09:00" }] }),
            json!({ "name": "x", "then": [{ "kind": "set", "handle": "a", "value": "1", "to": "d" }] }),
        ] {
            assert!(parse(&value).is_err(), "{value}");
        }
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

    // FR-AUTO-011: a condition that is not a truth value fails the run.
    #[test]
    fn a_condition_must_be_true_or_false() {
        let mut automation = mark_done();
        automation.conditions = vec!["progress".to_owned()];
        let failure = run(
            &automation,
            &stored(100, "Doing"),
            &Fired::Schedule,
            NOON_2026_12_03,
        )
        .unwrap_err();
        assert_eq!(failure.problems[0].part, Part::Condition(0));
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
}
