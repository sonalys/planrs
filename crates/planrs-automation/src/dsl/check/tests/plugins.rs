use std::collections::BTreeMap;

use super::super::{Checked, ONE_COMMAND, OWN_NAME, Plugins, check_with, read, to_run_with};
use crate::dsl::{Env, Type};
use crate::plugins::{PluginCatalog, PluginFunctionKind, fixture};

fn env() -> Env {
    BTreeMap::from([
        ("home".to_owned(), Type::Coordinates),
        ("status".to_owned(), Type::String),
    ])
}

fn checked(expression: &str) -> Checked {
    check_with(expression, &env(), None, &fixture())
}

fn messages(expression: &str) -> Vec<String> {
    checked(expression)
        .diagnostics
        .into_iter()
        .map(|diagnostic| diagnostic.message)
        .collect()
}

// FR-AUTO-130
#[test]
fn a_plugin_call_is_typed_by_the_catalog() {
    let found = checked("weather.current(home).temperature > 30");
    assert_eq!(found.diagnostics, []);
    assert_eq!(found.ty, Type::Boolean);
    assert_eq!(checked("weather.current(home).observed_at").ty, Type::Time);
    assert_eq!(
        checked("weather.forecast(home, 3).map(|day| day.high)").ty,
        Type::List {
            item: Some(Box::new(Type::Float))
        }
    );
    for clean in [
        "weather.current(#{ lat: 1.5, lng: 2 }).summary",
        "`${weather.current(home).summary}`",
        "weather.since(home, \"2026-12-01\") > 0.5",
    ] {
        assert_eq!(checked(clean).diagnostics, [], "{clean}");
    }
}

// FR-AUTO-130
#[test]
fn what_the_catalog_does_not_hold_or_take_is_a_problem_where_it_is() {
    for (expression, message) in [
        (
            "weather.current(status)",
            "‘weather.current’ takes a place; got text",
        ),
        (
            "weather.forecast(home)",
            "‘weather.forecast’ takes a place, a whole number; got a place",
        ),
        (
            "weather.current(home).wind",
            "This object has no ‘wind’; its fields are observed_at, summary, temperature",
        ),
        (
            "weather.now()",
            "The plugin ‘weather’ has no ‘now’; it has current, forecast, since",
        ),
        (
            "sky.now()",
            "‘sky’ is not a value of this automation, and no plugin is installed as ‘sky’",
        ),
        (
            "weather",
            "‘weather’ is a plugin: call one of its functions, as weather.function(…)",
        ),
        (
            "weather.current",
            "‘weather.current’ is a plugin's function: call it, as weather.current(…)",
        ),
    ] {
        assert_eq!(messages(expression), [message], "{expression}");
    }
    let found = checked("1 + weather.current(status).temperature");
    assert_eq!(
        (found.diagnostics[0].from, found.diagnostics[0].to),
        (4, 27)
    );
    // With no catalog, the writer is told no such plugin is installed.
    let found = check_with(
        "weather.current(home)",
        &env(),
        None,
        &PluginCatalog::default(),
    );
    assert_eq!(
        found.diagnostics[0].message,
        "‘weather’ is not a value of this automation, and no plugin is installed as ‘weather’"
    );
    // An alias is no value's name.
    let mut named = env();
    named.insert("weather".to_owned(), Type::String);
    let found = check_with("weather", &named, None, &fixture());
    assert_eq!(
        found.diagnostics[0].message,
        "‘weather’ is the name of a plugin: call this value something else"
    );
}

// FR-AUTO-131
#[test]
fn a_command_is_only_the_whole_value_of_a_call_action() {
    assert_eq!(
        messages("notes.add(status).id > 0"),
        ["‘notes.add’ acts: use it as a Call action"]
    );
    let catalog = fixture();
    let plugins = Plugins {
        catalog: &catalog,
        lenient: false,
    };
    let action = |expression: &str| -> Vec<String> {
        read(expression, &env(), None, plugins, true)
            .checked
            .diagnostics
            .into_iter()
            .map(|diagnostic| diagnostic.message)
            .collect()
    };
    assert_eq!(action("notes.add(status)"), Vec::<String>::new());
    assert_eq!(
        action("notes.add(weather.current(home).summary)"),
        Vec::<String>::new()
    );
    assert_eq!(
        action("weather.current(home)"),
        ["‘weather.current’ only reads: a Call action makes a command; read it in a value instead"]
    );
    assert_eq!(action("status"), [ONE_COMMAND]);
    assert_eq!(
        action("notes.add(status).id"),
        ["‘notes.add’ acts: use it as a Call action", ONE_COMMAND]
    );
}

// FR-AUTO-021, FR-AUTO-137: read as stored, a plugin the catalog lacks
// is no problem; the call is still found.
#[test]
fn leniently_a_plugin_the_catalog_lacks_is_no_problem() {
    let catalog = PluginCatalog::default();
    let plugins = Plugins {
        catalog: &catalog,
        lenient: true,
    };
    let found = read("sky.now(home).x > 1", &env(), None, plugins, false);
    assert_eq!(found.checked.diagnostics, []);
    let calls: Vec<(&str, &str, Option<PluginFunctionKind>)> = found
        .calls
        .iter()
        .map(|call| (call.alias.as_str(), call.function.as_str(), call.kind))
        .collect();
    assert_eq!(calls, [("sky", "now", None)]);
}

// DR-0073: what a run calls a plugin by is no name a writer writes.
#[test]
fn no_expression_names_what_a_run_calls_a_plugin_by() {
    for expression in [
        "__plugin(\"notes\", \"add\", [\"x\"])",
        "\"notes\".__plugin(\"add\", [\"x\"])",
        "__plugin(\"notes\", \"add\", [\"x\"]) == () || 1 % 2 == 0",
    ] {
        assert_eq!(messages(expression), [OWN_NAME], "{expression}");
    }
}

// FR-AUTO-189, DR-0073: a plugin's call read for truth is wrapped
// around the call the run answers, whatever it gives: its answer may be
// nothing.
#[test]
fn a_plugin_call_read_for_truth_is_wrapped() {
    let catalog = fixture();
    let run = |expression: &str| to_run_with(expression, &env(), &catalog);
    assert_eq!(checked("!weather.since(home, now)").diagnostics, []);
    assert_eq!(
        run("!weather.since(home, now)"),
        "!truthy(__plugin(\"weather\", \"since\", [home, now]))"
    );
    assert_eq!(
        run("if weather.forecast(home, 3) { 1 } else { 2 }"),
        "if truthy(__plugin(\"weather\", \"forecast\", [home, 3])) { 1 } else { 2 }"
    );
}

// FR-AUTO-135
#[test]
fn a_run_calls_a_plugin_by_the_call_it_answers() {
    let catalog = fixture();
    let run = |expression: &str| to_run_with(expression, &env(), &catalog);
    assert_eq!(
        run("weather.current(home).temperature > 30"),
        "__plugin(\"weather\", \"current\", [home]).temperature > 30"
    );
    assert_eq!(
        run("weather . forecast ( home, 3 ).len()"),
        "__plugin(\"weather\", \"forecast\", [ home, 3 ]).len()"
    );
    assert_eq!(
        run("notes.add(`${weather.current(home).summary}`)"),
        "__plugin(\"notes\", \"add\", [`${__plugin(\"weather\", \"current\", [home]).summary}`])"
    );
    assert_eq!(run("status.len()"), "status.len()");
    // One the catalog lacks too: the run fails at it.
    assert_eq!(run("sky.now()"), "__plugin(\"sky\", \"now\", [])");
}
