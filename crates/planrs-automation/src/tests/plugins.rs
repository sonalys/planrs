//! Automations that call plugins (DR-0073), with the catalog given, never
//! the one set last.

use std::collections::BTreeMap;

use serde_json::{Value, json};

use crate::plugins::{PluginAnswers, PluginCall, PluginCatalog, fixture};
use crate::*;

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
                    replace_table: false,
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
