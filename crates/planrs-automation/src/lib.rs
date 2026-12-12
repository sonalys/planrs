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
pub mod poll_deadline;
mod rules;
mod run;
pub mod schedule;
pub mod trace;
mod values;

pub use analysis::{
    Analysis, MAX_ACTIONS, MAX_CONDITIONS, MAX_EXPRESSION_BYTES, MAX_HANDLES, MAX_NAME_BYTES,
    MAX_TRIGGERS, Problem, analyze, analyze_stored, analyze_with, conflicts,
};
pub use engine::{MAX_OPERATIONS, MAX_RUN_OPERATIONS};
pub use listing::{listing, listing_with};
pub use model::{
    Action, Automation, BLOCK_KEYS, BlockEventKind, COMMENT_SLOT_FIELDS, COMMENT_WRITABLE_FIELDS,
    ConcurrencyPolicy, ConditionExpr, ENTRY_FIELDS, FLOW_FIELD, FLOW_SCHEMA_VERSION,
    FUNCTIONS_FIELD, FlowNodeData, FlowUi, Handle, Location, MAX_ACTION_DEPTH,
    MAX_COMMENT_BODY_CHARS, MAX_CONDITION_DEPTH, MAX_CONDITION_ITEMS, MAX_EXPANDED_ACTIONS,
    MAX_FLOW_EDGES, MAX_FLOW_JSON_BYTES, MAX_FLOW_NESTING_DEPTH, MAX_FLOW_NODES, MAX_FUNCTIONS,
    MAX_MEMBERS, MAX_UI_COORD, MAX_UI_NODE_KEY_BYTES, MAX_UI_NODES, MIN_UI_COORD, Members,
    NodePosition, POLL_SLOT_FIELDS, POLL_WRITABLE_FIELDS, Part, RULES_FIELD, Rule, RuleAction,
    RuleFunction, Slot, StoredFlowEdge, StoredFlowGraph, StoredFlowNode, Target, TraceMeta,
    Trigger, UI_FIELD, Unread, ValueType, has_rules, poll_deadline_payload_type, read_concurrency,
    split_path,
};
pub use poll_deadline::{
    MAX_POLL_DEADLINE_PROPERTY_LEN, PollDeadlineSource, comment_body_plain_text,
    format_poll_deadline_utc, normalize_uuid, parse_poll_deadline_ms, parse_poll_deadline_source,
    property_value_at_path, resolve_poll_deadline_from_properties,
    resolve_poll_deadline_from_value,
};
pub use rules::{
    Lookup, MAX_RULES, TableColumn, checklist_handle, comments_handle, entry_field_handle,
    entry_handle, labels_of, parse_with, plugin_trigger_subscriptions, poll_field_handle,
    poll_handle, property_handle, resolve, rewrite_ids, rule_values, table_cell_handle,
    table_handle, table_row_handle,
};
pub use run::{
    Answers, Failure, Fired, Outcome, Round, RuleRun, TraceClock, TracedFailure, TracedOutcome,
    TracedRound, Write, fired, fired_in, fired_with, run, run_answered, run_answered_traced,
    run_in, run_in_traced, run_with,
};
pub use schedule::{MAX_SCHEDULE_MINUTES, MIN_SCHEDULE_MINUTES, Schedule};
pub use trace::{
    AutomationTrace, AutomationTraceSummary, MAX_JS_SAFE_INT, MAX_JS_SAFE_UINT,
    MAX_TRACE_ARRAY_ITEMS, MAX_TRACE_BYTES, MAX_TRACE_ERROR_BYTES, MAX_TRACE_KIND_BYTES,
    MAX_TRACE_LABEL_BYTES, MAX_TRACE_MAP_KEYS, MAX_TRACE_NODE_ID_BYTES, MAX_TRACE_STEPS,
    MAX_TRACE_STRING_BYTES, MAX_TRACE_VALUE_DEPTH, MAX_TRACES_PER_AUTOMATION, TRACE_SCHEMA_VERSION,
    TraceBranch, TraceOrigin, TraceStatus, TraceStep, TraceStepKind, TraceStepStatus,
    TraceTriggerKind, normalize_trace, status_for_outcome, trigger_kind_for, truncate_trace_value,
    truncate_utf8,
};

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
mod tests;
