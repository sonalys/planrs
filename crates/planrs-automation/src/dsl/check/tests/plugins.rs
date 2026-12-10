use std::collections::BTreeMap;

use super::super::{Checked, ONE_COMMAND, OWN_NAME, Plugins, check_with, read, to_run_with};
use crate::dsl::document::plugin_name;
use crate::dsl::{Env, Type};
use crate::plugins::{NOTES_ID, PluginCatalog, PluginFunctionKind, WEATHER_ID, fixture};

const MISSING_PLUGIN_ID: &str = "0190a000-0000-7000-8000-00000000ffff";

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

// FR-AUTO-130, FR-AUTO-282
#[test]
fn a_plugin_call_is_typed_by_the_catalog() {
    let weather = plugin_name(WEATHER_ID);
    let found = checked(&format!("{weather}.current(home).temperature > 30"));
    assert_eq!(found.diagnostics, []);
    assert_eq!(found.ty, Type::Boolean);
    assert_eq!(
        checked(&format!("{weather}.current(home).observed_at")).ty,
        Type::Time
    );
    assert_eq!(
        checked(&format!("{weather}.forecast(home, 3).map(|day| day.high)")).ty,
        Type::List {
            item: Some(Box::new(Type::Float))
        }
    );
    for clean in [
        format!("{weather}.current(#{{ lat: 1.5, lng: 2 }}).summary"),
        format!("`${{{weather}.current(home).summary}}`"),
        format!("{weather}.since(home, \"2026-12-01\") > 0.5"),
    ] {
        assert_eq!(checked(&clean).diagnostics, [], "{clean}");
    }
}

// FR-AUTO-130, FR-AUTO-282, FR-AUTO-283
#[test]
fn what_the_catalog_does_not_hold_or_take_is_a_problem_where_it_is() {
    let weather = plugin_name(WEATHER_ID);
    let missing = plugin_name(MISSING_PLUGIN_ID);
    for (expression, message) in [
        (
            format!("{weather}.current(status)"),
            "‘Weather.current’ takes a place; got text",
        ),
        (
            format!("{weather}.forecast(home)"),
            "‘Weather.forecast’ takes a place, a whole number; got a place",
        ),
        (
            format!("{weather}.current(home).wind"),
            "This object has no ‘wind’; its fields are observed_at, summary, temperature",
        ),
        (
            format!("{weather}.now()"),
            "The plugin ‘Weather’ has no ‘now’; it has current, forecast, since",
        ),
        (
            format!("{missing}.now()"),
            "This plugin is not installed or is turned off",
        ),
        (
            weather.clone(),
            "‘Weather’ is a plugin: call one of its functions after a ‘.’",
        ),
        (
            format!("{weather}.current"),
            "‘Weather.current’ is a plugin's function: call it, as Weather.current(…)",
        ),
    ] {
        assert_eq!(messages(&expression), [message], "{expression}");
    }
    let expr = format!("1 + {weather}.current(status).temperature");
    let found = checked(&expr);
    let expected_end = 4 + weather.len() + ".current(status)".len();
    assert_eq!(
        (found.diagnostics[0].from, found.diagnostics[0].to),
        (4, expected_end)
    );
    // With an empty catalog, the writer is told clearly that the plugin is missing/off
    // without exposing raw `v_plugin_` identifiers (FR-AUTO-283).
    let found = check_with(
        &format!("{weather}.current(home)"),
        &env(),
        None,
        &PluginCatalog::default(),
    );
    assert_eq!(
        found.diagnostics[0].message,
        "This plugin is not installed or is turned off"
    );
    assert!(!found.diagnostics[0].message.contains("v_plugin_"));
    // FR-AUTO-282: renaming the plugin immediately updates diagnostics without changing the expression.
    let mut renamed = fixture();
    renamed.plugins[0].name = "Office Weather".to_owned();
    let found = check_with(&format!("{weather}.now()"), &env(), None, &renamed);
    assert_eq!(
        found.diagnostics[0].message,
        "The plugin ‘Office Weather’ has no ‘now’; it has current, forecast, since"
    );
    // DR-0095 (FR-PLUGIN-014 withdrawn): a plain value named `weather` has no collision with plugins.
    let mut named = env();
    named.insert("weather".to_owned(), Type::String);
    assert_eq!(
        check_with("weather", &named, None, &fixture()).diagnostics,
        []
    );
}

// FR-AUTO-131
#[test]
fn a_command_is_only_the_whole_value_of_a_call_action() {
    let weather = plugin_name(WEATHER_ID);
    let notes = plugin_name(NOTES_ID);
    assert_eq!(
        messages(&format!("{notes}.add(status).id > 0")),
        ["‘Notes.add’ acts: use it as a Call action"]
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
    assert_eq!(
        action(&format!("{notes}.add(status)")),
        Vec::<String>::new()
    );
    assert_eq!(
        action(&format!("{notes}.add({weather}.current(home).summary)")),
        Vec::<String>::new()
    );
    assert_eq!(
        action(&format!("{weather}.current(home)")),
        ["‘Weather.current’ only reads: a Call action makes a command; read it in a value instead"]
    );
    assert_eq!(action("status"), [ONE_COMMAND]);
    assert_eq!(
        action(&format!("{notes}.add(status).id")),
        ["‘Notes.add’ acts: use it as a Call action", ONE_COMMAND]
    );
}

// FR-AUTO-021, FR-AUTO-137, FR-AUTO-283: read as stored, a plugin UUID the
// catalog lacks is no problem; the call is still found.
#[test]
fn leniently_a_plugin_the_catalog_lacks_is_no_problem() {
    let missing = plugin_name(MISSING_PLUGIN_ID);
    let catalog = PluginCatalog::default();
    let plugins = Plugins {
        catalog: &catalog,
        lenient: true,
    };
    let found = read(
        &format!("{missing}.now(home).x > 1"),
        &env(),
        None,
        plugins,
        false,
    );
    assert_eq!(found.checked.diagnostics, []);
    let calls: Vec<(&str, &str, Option<PluginFunctionKind>)> = found
        .calls
        .iter()
        .map(|call| {
            (
                call.installation_id.as_str(),
                call.function.as_str(),
                call.kind,
            )
        })
        .collect();
    assert_eq!(calls, [(MISSING_PLUGIN_ID, "now", None)]);
}

// DR-0073: what a run calls a plugin by is no name a writer writes.
#[test]
fn no_expression_names_what_a_run_calls_a_plugin_by() {
    for expression in [
        format!("__plugin(\"{NOTES_ID}\", \"add\", [\"x\"])"),
        format!("\"{NOTES_ID}\".__plugin(\"add\", [\"x\"])"),
        format!("__plugin(\"{NOTES_ID}\", \"add\", [\"x\"]) == () || 1 % 2 == 0"),
    ] {
        assert_eq!(messages(&expression), [OWN_NAME], "{expression}");
    }
}

// FR-AUTO-189, DR-0073, DR-0095: a plugin's call read for truth is wrapped
// around the call the run answers, whatever it gives: its answer may be
// nothing.
#[test]
fn a_plugin_call_read_for_truth_is_wrapped() {
    let weather = plugin_name(WEATHER_ID);
    let catalog = fixture();
    let run = |expression: &str| to_run_with(expression, &env(), &catalog);
    assert_eq!(
        checked(&format!("!{weather}.since(home, now)")).diagnostics,
        []
    );
    assert_eq!(
        run(&format!("!{weather}.since(home, now)")),
        format!("!truthy(__plugin(\"{WEATHER_ID}\", \"since\", [home, now]))")
    );
    assert_eq!(
        run(&format!(
            "if {weather}.forecast(home, 3) {{ 1 }} else {{ 2 }}"
        )),
        format!(
            "if truthy(__plugin(\"{WEATHER_ID}\", \"forecast\", [home, 3])) {{ 1 }} else {{ 2 }}"
        )
    );
}

// FR-AUTO-135, DR-0095
#[test]
fn a_run_calls_a_plugin_by_the_call_it_answers() {
    let weather = plugin_name(WEATHER_ID);
    let notes = plugin_name(NOTES_ID);
    let missing = plugin_name(MISSING_PLUGIN_ID);
    let catalog = fixture();
    let run = |expression: &str| to_run_with(expression, &env(), &catalog);
    assert_eq!(
        run(&format!("{weather}.current(home).temperature > 30")),
        format!("__plugin(\"{WEATHER_ID}\", \"current\", [home]).temperature > 30")
    );
    assert_eq!(
        run(&format!("{weather} . forecast ( home, 3 ).len()")),
        format!("__plugin(\"{WEATHER_ID}\", \"forecast\", [ home, 3 ]).len()")
    );
    assert_eq!(
        run(&format!(
            "{notes}.add(`${{{weather}.current(home).summary}}`)"
        )),
        format!(
            "__plugin(\"{NOTES_ID}\", \"add\", [`${{__plugin(\"{WEATHER_ID}\", \"current\", [home]).summary}}`])"
        )
    );
    assert_eq!(run("status.len()"), "status.len()");
    // One the catalog lacks too: the run fails at it.
    assert_eq!(
        run(&format!("{missing}.now()")),
        format!("__plugin(\"{MISSING_PLUGIN_ID}\", \"now\", [])")
    );
}
