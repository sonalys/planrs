//! WebAssembly bindings for [`planrs_automation`] schedules, analysis, runs,
//! DSL checking/completion, and plugin catalogs.

use std::collections::{BTreeMap, BTreeSet, HashMap};

use planrs_crdt::{automation_field_value, keep_changed_labels};
use wasm_bindgen::prelude::*;

use crate::js_error;

/// FR-AUTO-070 (DR-0064): the next `count` times a schedule trigger runs
/// after `now` (ms), as `{ next: [ms…] }`, or why it cannot as
/// `{ error }`: the same function the server runs it by, offline too.
#[wasm_bindgen(js_name = scheduleNextRuns)]
pub fn schedule_next_runs(trigger_json: &str, now: f64, count: u32) -> String {
    #[allow(
        clippy::cast_possible_truncation,
        reason = "Date.now() is a whole number of ms"
    )]
    let now = now as i64;
    let result = serde_json::from_str::<planrs_automation::Trigger>(trigger_json)
        .map_err(|error| error.to_string())
        .and_then(|trigger| match trigger {
            planrs_automation::Trigger::Schedule(schedule) => {
                planrs_automation::schedule::next_runs(&schedule, now, count.clamp(1, 20) as usize)
            }
            _ => Err("is not a schedule".to_owned()),
        });
    match result {
        Ok(next) => serde_json::json!({ "next": next }),
        Err(error) => serde_json::json!({ "error": error }),
    }
    .to_string()
}

/// FR-AUTO-025, FR-AUTO-071 (DR-0064): when the server runs an
/// automation next after `now`, its intervals counted from `anchor`,
/// when the server learnt it, after `due`, when it was last due (ms), by
/// the server's own function: `{ next: ms | null }`, or `{ error }`. The
/// list shows it once the time the server last said has passed, until
/// the server says again.
#[wasm_bindgen(js_name = automationNextRun)]
pub fn automation_next_run(
    automation_json: &str,
    anchor: Option<f64>,
    due: Option<f64>,
    now: f64,
) -> String {
    #[allow(clippy::cast_possible_truncation, reason = "times are whole ms")]
    let ms = |value: f64| value as i64;
    let result = serde_json::from_str::<serde_json::Value>(automation_json)
        .map_err(|error| error.to_string())
        .and_then(|value| planrs_automation::parse(&value))
        .and_then(|automation| {
            planrs_automation::schedule::next_run(&automation, anchor.map(ms), due.map(ms), ms(now))
        });
    match result {
        Ok(next) => serde_json::json!({ "next": next }),
        Err(error) => serde_json::json!({ "error": error }),
    }
    .to_string()
}

/// What an automation does and whether it can run, without a document
/// (FR-AUTO-004–FR-AUTO-008): `{ analysis, problems, listing }`, where
/// `analysis` is `null` when there are problems and `listing` is `null`
/// when the value is no automation at all.
#[wasm_bindgen(js_name = analyzeAutomation)]
#[expect(
    clippy::needless_pass_by_value,
    reason = "wasm-bindgen hands an optional string over by value"
)]
pub fn analyze_automation(
    value_json: &str,
    page: &str,
    handles_json: &str,
    labels_json: &str,
    checked_json: Option<String>,
) -> Result<String, JsValue> {
    let value: serde_json::Value = serde_json::from_str(value_json).map_err(js_error)?;
    let labels: BTreeMap<String, String> = serde_json::from_str(labels_json).map_err(js_error)?;
    let checked: BTreeSet<String> = match checked_json.as_deref() {
        Some(json) if !json.is_empty() => serde_json::from_str(json).map_err(js_error)?,
        _ => BTreeSet::new(),
    };
    // FR-AUTO-208, FR-AUTO-215: one stored with rules not read is newer
    // or damaged, kept as stored and never run.
    if let Some(unread) = planrs_automation::unread(&value) {
        let why = match unread.why {
            planrs_richtext::expression::NotUnderstood::Newer => "newer",
            planrs_richtext::expression::NotUnderstood::Damaged => "damaged",
        };
        let report = serde_json::json!({
            "analysis": null,
            "problems": [{ "part": "definition", "message": unread.message }],
            "listing": null,
            "unread": why,
        });
        return serde_json::to_string(&report).map_err(js_error);
    }
    let report = match handed_automation(&value, page, handles_json, Some(&checked)) {
        Err(error) => serde_json::json!({
            "analysis": null,
            "problems": [{ "part": "definition", "message": error }],
            "listing": null,
        }),
        Ok(automation) => {
            let mut names = planrs_automation::labels_of(&automation);
            names.extend(labels);
            let labels = names;
            let listing = planrs_automation::listing_with(&automation, &labels);
            match planrs_automation::analyze(&automation) {
                Ok(analysis) => serde_json::json!({
                    "analysis": analysis,
                    "problems": [],
                    "listing": listing,
                }),
                Err(problems) => serde_json::json!({
                    "analysis": null,
                    "problems": planrs_automation::labelled_problems(problems, &labels),
                    "listing": listing,
                }),
            }
        }
    };
    serde_json::to_string(&report).map_err(js_error)
}

/// Runs an automation against values gathered from the documents it
/// names (FR-AUTO-044): `stored_json` is `[{ document?, block?, property,
/// value, changed?, old? }]` (`block` with `property` a field of a block
/// of the automation's document, DR-0066; `changed` with `old`, the value before the change
/// that fired it, `null` for none: FR-AUTO-053),
/// `members_json` the members of its lists by the list's name, each a
/// member's fields (`{ tasks: [{ checked: { name, document, type } }] }`,
/// DR-0065; `{}` for none), `members_before_json` the members each list
/// held before the change, which a list gets and loses members by and
/// `old` reads (DR-0066; a list it does not name held what it holds
/// now, `{}` for all),
/// `fired_json` `{ kind: "schedule" }` for a schedule; for a change
/// anything else, and the trigger it fires is told from the changed
/// values (FR-AUTO-056). An entry's label is the plain text of its
/// label in `text:labels`, as the core reads it (FR-AUTO-040). Returns `{ outcome: "ran", writes }`,
/// `{ outcome: "skipped", condition }`, `{ outcome: "failed", problems }`,
/// or `{ outcome: "idle" }` when the change fires none of its triggers;
/// nothing is written.
#[wasm_bindgen(js_name = runAutomation)]
#[expect(
    clippy::too_many_arguments,
    reason = "a WASM export takes each input as its own JSON string or number"
)]
pub fn run_automation(
    definition_json: &str,
    stored_json: &str,
    members_json: &str,
    members_before_json: &str,
    fired_json: &str,
    now: f64,
    page: &str,
    handles_json: &str,
    labels_json: &str,
) -> Result<String, JsValue> {
    #[derive(serde::Deserialize)]
    struct Stored {
        #[serde(default)]
        document: Option<String>,
        /// A block of the automation's document whose field `property`
        /// is (DR-0066).
        #[serde(default)]
        block: Option<String>,
        property: String,
        value: serde_json::Value,
        #[serde(default)]
        changed: bool,
        #[serde(default)]
        old: serde_json::Value,
    }
    let definition: serde_json::Value = serde_json::from_str(definition_json).map_err(js_error)?;
    let automation = handed_automation(&definition, page, handles_json, None)
        .map_err(|error| JsValue::from_str(&error))?;
    let labels: BTreeMap<String, String> = serde_json::from_str(labels_json).map_err(js_error)?;
    let members: planrs_automation::Members =
        serde_json::from_str(members_json).map_err(js_error)?;
    let before: planrs_automation::Members =
        serde_json::from_str(members_before_json).map_err(js_error)?;
    let mut block_types: HashMap<String, String> = HashMap::new();
    for (handle_name, handle) in &automation.context {
        match handle {
            planrs_automation::Handle::Property {
                block: Some(id), ..
            } if handle.source_kind() == Some("cell") => {
                block_types.insert(id.clone(), "row".to_owned());
            }
            planrs_automation::Handle::Object { fields, .. }
                if handle.source_kind() == Some("row") =>
            {
                for slot in fields.values() {
                    if let Some(id) = &slot.block {
                        block_types.insert(id.clone(), "row".to_owned());
                    }
                }
            }
            planrs_automation::Handle::List { .. } if handle.source_kind() == Some("table") => {
                for list in [members.get(handle_name), before.get(handle_name)]
                    .into_iter()
                    .flatten()
                {
                    for row in list {
                        for slot in row.values() {
                            if let Some(id) = &slot.block {
                                block_types.insert(id.clone(), "row".to_owned());
                            }
                        }
                    }
                }
            }
            planrs_automation::Handle::List { .. } if handle.is_comments_in_page() => {
                for list in [members.get(handle_name), before.get(handle_name)]
                    .into_iter()
                    .flatten()
                {
                    for comment in list {
                        for slot in comment.values() {
                            if let Some(id) = &slot.block {
                                block_types.insert(id.clone(), "comment".to_owned());
                            }
                        }
                    }
                }
            }
            _ => {
                if let Some(poll_id) = handle.poll_block() {
                    block_types.insert(poll_id.to_owned(), "poll".to_owned());
                }
            }
        }
    }
    let stored: Vec<Stored> = serde_json::from_str(stored_json).map_err(js_error)?;
    let mut values = BTreeMap::new();
    let mut previous = BTreeMap::new();
    for entry in stored {
        // A block's field as a run reads it: an entry's label as plain
        // text from `whole_block`; a table row's typed cell untouched.
        let block_type = entry
            .block
            .as_deref()
            .and_then(|id| block_types.get(id).map(String::as_str));
        let read = |value: serde_json::Value| match &entry.block {
            Some(_) => automation_field_value(block_type, &entry.property, value)
                .unwrap_or(serde_json::Value::Null),
            None => value,
        };
        let old = read(entry.old);
        let value = read(entry.value);
        let location = match entry.block {
            Some(block) => planrs_automation::Location::field(block, entry.property),
            None => planrs_automation::Location::property(entry.document, entry.property),
        };
        if entry.changed {
            previous.insert(location.clone(), (!old.is_null()).then_some(old));
        }
        if !value.is_null() {
            values.insert(location, value);
        }
    }
    keep_changed_labels(&values, &mut previous, &block_types);
    let fired: serde_json::Value = serde_json::from_str(fired_json).map_err(js_error)?;
    let scheduled = fired.get("kind").and_then(serde_json::Value::as_str) == Some("schedule");
    let fired = if scheduled {
        planrs_automation::Fired::Schedule
    } else if let Some(fired) =
        planrs_automation::fired_in(&automation, &values, &previous, &members, &before)
    {
        fired
    } else {
        return Ok(r#"{"outcome":"idle"}"#.to_owned());
    };
    #[expect(
        clippy::cast_possible_truncation,
        reason = "milliseconds since the epoch fit an i64 for millions of years"
    )]
    let now = now as i64;
    let mut names = planrs_automation::labels_of(&automation);
    names.extend(labels);
    let clock = crate::monotonic_now_us;
    let trigger_kind = planrs_automation::trigger_kind_for(&automation, &fired);
    let run_id = planrs_crdt::generate_trace_run_id(now).unwrap_or_default();
    let report = match planrs_automation::run_in_traced(
        &automation,
        &values,
        &previous,
        &members,
        &before,
        &fired,
        now,
        Some(&clock),
        Some(&names),
    ) {
        Ok(traced) => {
            let status = planrs_automation::status_for_outcome(&traced.outcome);
            let mut trace = planrs_automation::AutomationTrace {
                v: planrs_automation::TRACE_SCHEMA_VERSION,
                run_id,
                automation_id: String::new(),
                origin: planrs_automation::TraceOrigin::Client,
                trigger_kind,
                status,
                started_at: now,
                duration_us: traced.duration_us,
                error: None,
                truncated: traced.truncated,
                steps: traced.steps,
            };
            planrs_automation::normalize_trace(&mut trace);
            let mut value = serde_json::to_value(traced.outcome).map_err(js_error)?;
            if let serde_json::Value::Object(ref mut map) = value {
                map.insert(
                    "trace".to_owned(),
                    serde_json::to_value(&trace).map_err(js_error)?,
                );
            }
            value
        }
        Err(traced) => {
            let problems = planrs_automation::labelled_problems(traced.failure.problems, &names);
            let error_msg = planrs_automation::Failure {
                problems: problems.clone(),
            }
            .to_string();
            let mut trace = planrs_automation::AutomationTrace {
                v: planrs_automation::TRACE_SCHEMA_VERSION,
                run_id,
                automation_id: String::new(),
                origin: planrs_automation::TraceOrigin::Client,
                trigger_kind,
                status: planrs_automation::TraceStatus::Failed,
                started_at: now,
                duration_us: traced.duration_us,
                error: Some(error_msg),
                truncated: traced.truncated,
                steps: traced.steps,
            };
            planrs_automation::normalize_trace(&mut trace);
            serde_json::json!({
                "outcome": "failed",
                "problems": problems,
                "trace": trace,
            })
        }
    };
    serde_json::to_string(&report).map_err(js_error)
}

/// An automation read for a device's analysis or run (DR-0074 package
/// E4a, P2d): one stored with rules resolved against `handles_json`, the
/// handles the device found for its values by their generated names
/// (`automationHandles` of each document it holds), on the page `page`.
/// When `checked_other` is `Some`, an other-page property absent from
/// `handles_json` is missing (`Lookup::Gone`, `FR-AUTO-123`) once its
/// name was asked of that page (`checked_other`), and unloaded
/// (`Lookup::Unloaded`, `FR-AUTO-222`) until then; when `None` (a run),
/// every absent value is missing.
fn handed_automation(
    value: &serde_json::Value,
    page: &str,
    handles_json: &str,
    checked_other: Option<&BTreeSet<String>>,
) -> Result<planrs_automation::Automation, String> {
    let handles: BTreeMap<String, planrs_automation::Handle> =
        serde_json::from_str(handles_json).map_err(|error| error.to_string())?;
    let mut automation = planrs_automation::parse(value)?;
    planrs_automation::resolve(&mut automation, page, &|node| {
        let name = planrs_automation::dsl::document::value_name(node);
        if let Some(handle) = handles.get(&name) {
            return planrs_automation::Lookup::Found(handle.clone());
        }
        if let Some(checked) = checked_other
            && !page.is_empty()
            && node.doc != page
            && !node.doc.is_empty()
            && matches!(
                node.at,
                planrs_richtext::expression::ValueAt::Property { .. }
            )
            && !checked.contains(&name)
        {
            planrs_automation::Lookup::Unloaded
        } else {
            planrs_automation::Lookup::Gone
        }
    });
    Ok(automation)
}

/// An automation as a device's run gathers its values (DR-0074 package
/// E4a): its values (`context`) and WHEN, derived from its rules and
/// the handles the device found (`handles_json`), as JSON in the shape
/// of one stored with WHEN, IF, and THEN; one stored so as it is.
#[wasm_bindgen(js_name = resolveAutomation)]
pub fn resolve_automation(
    definition_json: &str,
    page: &str,
    handles_json: &str,
) -> Result<String, JsValue> {
    let definition: serde_json::Value = serde_json::from_str(definition_json).map_err(js_error)?;
    let automation = handed_automation(&definition, page, handles_json, None)
        .map_err(|error| JsValue::from_str(&error))?;
    serde_json::to_string(&automation).map_err(js_error)
}

/// DR-0074 package P2d (`FR-AUTO-222`): the pages other than `page` an
/// automation's rules name values of, each with those values' generated
/// names, as JSON `{ <page>: [<name>, …] }`; the device resolves each
/// from that page's own document (`automationHandles`).
#[wasm_bindgen(js_name = automationOtherPages)]
pub fn automation_other_pages(definition_json: &str, page: &str) -> Result<String, JsValue> {
    crate::expression::other_pages(definition_json, page)
        .map(|pages| pages.to_string())
        .map_err(|error| JsValue::from_str(&error))
}

/// DR-0070's name of a table row's field by its column's id
/// (`v_col_<id>`), which a row's stored handle keys its fields by.
#[wasm_bindgen(js_name = automationColumnName)]
#[must_use]
pub fn automation_column_name(id: &str) -> String {
    planrs_automation::dsl::document::column_name(id)
}

/// The DSL's functions and operators, each `[types in] -> name ->
/// [type out]`, as a JSON array (FR-AUTO-046).
#[wasm_bindgen(js_name = automationFunctions)]
pub fn automation_functions() -> Result<String, JsValue> {
    serde_json::to_string(planrs_automation::dsl::functions()).map_err(js_error)
}

fn dsl_env(env_json: &str) -> Result<planrs_automation::dsl::Env, JsValue> {
    serde_json::from_str(env_json).map_err(js_error)
}

fn dsl_expected(expected_json: &str) -> Result<Option<planrs_automation::dsl::Type>, JsValue> {
    if expected_json.is_empty() || expected_json == "null" {
        return Ok(None);
    }
    serde_json::from_str(expected_json)
        .map(Some)
        .map_err(js_error)
}

/// Makes `catalog_json`, the plugins' catalog (`GET
/// /api/plugins/catalog`: `{ plugins: [{ alias, name, summary?,
/// functions }] }`), the one every check, completion, and analysis of
/// this page reads, offline too (DR-0073, FR-AUTO-134).
#[wasm_bindgen(js_name = setPluginCatalog)]
pub fn set_plugin_catalog(catalog_json: &str) -> Result<(), JsValue> {
    let catalog: planrs_automation::plugins::PluginCatalog =
        serde_json::from_str(catalog_json).map_err(js_error)?;
    planrs_automation::plugins::set_catalog(catalog);
    Ok(())
}

/// Checks an expression against the types of the names it may use
/// (`env_json`: name to type) and the type it must give (`expected_json`,
/// `null` for any): `{ type, type_name, understood, diagnostics }`,
/// positions in UTF-16 code units (FR-AUTO-047). With `call` true, it is
/// a Call action's value, one call of a plugin's command, and
/// `expected_json` is not read (FR-AUTO-131).
#[wasm_bindgen(js_name = checkExpression)]
pub fn check_expression(
    expression: &str,
    env_json: &str,
    expected_json: &str,
    call: Option<bool>,
) -> Result<String, JsValue> {
    let env = dsl_env(env_json)?;
    let checked = if call == Some(true) {
        planrs_automation::dsl::check_call(expression, &env)
    } else {
        planrs_automation::dsl::check(expression, &env, dsl_expected(expected_json)?.as_ref())
    };
    let type_name = checked.ty.name();
    let mut report = serde_json::to_value(&checked).map_err(js_error)?;
    if let Some(report) = report.as_object_mut() {
        report.insert("type_name".to_owned(), type_name.into());
    }
    serde_json::to_string(&report).map_err(js_error)
}

/// What can be written at `cursor` (a UTF-16 offset) of an expression:
/// names, the fields of an object, and the functions that take the type
/// before a `.`, as a JSON array (FR-AUTO-048).
#[wasm_bindgen(js_name = completeExpression)]
pub fn complete_expression(
    expression: &str,
    cursor: usize,
    env_json: &str,
    expected_json: &str,
) -> Result<String, JsValue> {
    let completions = planrs_automation::dsl::complete(
        expression,
        cursor,
        &dsl_env(env_json)?,
        dsl_expected(expected_json)?.as_ref(),
    );
    serde_json::to_string(&completions).map_err(js_error)
}
