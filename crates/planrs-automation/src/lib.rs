mod analysis;
pub mod dsl;
mod engine;
mod listing;
mod model;
pub mod plugins;
pub mod poll_deadline;
pub mod recurring;
mod rules;
mod run;
pub mod schedule;
pub mod trace;
pub mod triggers;
mod values;

pub use analysis::{
    Analysis, MAX_ACTIONS, MAX_CONDITIONS, MAX_EXPRESSION_BYTES, MAX_HANDLES, MAX_NAME_BYTES,
    MAX_TRIGGERS, Problem, analyze, analyze_stored, analyze_with, conflicts,
};
pub use engine::{
    MAX_OPERATIONS, MAX_RUN_OPERATIONS, extract_comment_mention_ids, with_group_members,
    with_user_names,
};
pub use listing::{listing, listing_with};
pub use model::{
    Action, Automation, BLOCK_KEYS, BlockEventKind, COMMENT_SLOT_FIELDS, COMMENT_WRITABLE_FIELDS,
    ConcurrencyPolicy, ConditionExpr, ENTRY_FIELDS, FLOW_FIELD, FLOW_SCHEMA_VERSION,
    FUNCTIONS_FIELD, FlowNodeData, FlowUi, Handle, Location, MAX_ACTION_DEPTH,
    MAX_AUTOMATION_CONDITION_NODES, MAX_COMMENT_BODY_CHARS, MAX_COMMENT_HTML_CHARS,
    MAX_CONDITION_DEPTH, MAX_CONDITION_ITEMS, MAX_CONDITION_NODES, MAX_EXPANDED_ACTIONS,
    MAX_FLOW_EDGES, MAX_FLOW_JSON_BYTES, MAX_FLOW_NESTING_DEPTH, MAX_FLOW_NODES, MAX_FUNCTIONS,
    MAX_MEMBERS, MAX_RULE_CONDITION_NODES, MAX_RULES_JSON_DEPTH, MAX_UI_COORD,
    MAX_UI_NODE_KEY_BYTES, MAX_UI_NODES, MIN_UI_COORD, Members, NodePosition, POLL_SLOT_FIELDS,
    POLL_WRITABLE_FIELDS, Part, RECURRING_TASK_SLOT_FIELDS, RECURRING_TASK_WRITABLE_FIELDS,
    RULES_FIELD, Rule, RuleAction, RuleFunction, Slot, StoredFlowEdge, StoredFlowGraph,
    StoredFlowNode, Target, TraceMeta, Trigger, UI_FIELD, Unread, ValueType, flow_cycle_node_ids,
    has_rules, poll_deadline_payload_type, read_concurrency, recurring_due_payload_type,
    sanitize_flow_graph, sanitize_flow_ui, split_path,
};
pub use poll_deadline::{
    MAX_POLL_DEADLINE_PROPERTY_LEN, POLL_OPTION_BLOCK_TYPE, POLL_VOTE_FIELD_PREFIX,
    ParsedPollDeadline, PollBlockConfig, PollCalendarDate, PollDeadlineReference,
    PollDeadlineSource, PollOptionState, PollOptionTotals, PollTotals, comment_body_plain_text,
    effective_poll_deadline, format_poll_deadline_utc, is_poll_closed, normalize_poll_option,
    normalize_uuid, parse_poll_config, parse_poll_deadline, parse_poll_deadline_ms,
    parse_poll_deadline_reference, parse_poll_deadline_source, poll_options_from_blocks,
    poll_totals, property_value_at_path, resolve_poll_deadline_from_properties,
    resolve_poll_deadline_from_value,
};
pub use recurring::{
    EligibleAssignees, MAX_RECURRING_ASSIGNEES, MAX_RECURRING_TITLE_CHARS,
    RECURRING_REMINDER_TITLE, RecurringAssigneeResolution, RecurringCompletionRecord,
    RecurringGroupUser, RecurringTaskEvaluation, RecurringTaskIndexMetadata, RecurringTaskRecord,
    deterministic_hash, evaluate_indexed_recurring_task,
    evaluate_indexed_recurring_task_with_groups, evaluate_recurring_task,
    evaluate_recurring_task_with_groups, format_recurring_due_body, format_recurring_history,
    format_recurring_schedule_summary, format_utc_millis, group_members_from_users,
    parse_completion_block, parse_recurring_task_block, recurring_eval_targets_user,
    recurring_task_crdt_field, resolve_completions, resolve_eligible_assignees,
    resolve_task_assignee, resolve_task_assignee_with_override, serialize_recurring_schedule,
    validate_recurring_task_append, validate_recurring_task_field_write,
};
pub use rules::{
    Lookup, MAX_RULES, TableColumn, automation_trigger_subscriptions, checklist_handle,
    comments_handle, entry_field_handle, entry_handle, labels_of, parse_with,
    plugin_trigger_subscriptions, poll_field_handle, poll_handle, property_handle,
    recurring_handle, recurring_task_field_handle, recurring_task_handle, resolve, rule_values,
    table_cell_handle, table_handle, table_row_handle,
};
pub use run::{
    Answers, EmittedNotification, Failure, Fired, MAX_NOTIFICATION_ACTION_LABEL_CHARS,
    MAX_NOTIFICATION_BODY_CHARS, MAX_NOTIFICATION_TITLE_CHARS, MAX_RUN_NOTIFICATIONS, Outcome,
    Round, RuleRun, TraceClock, TracedFailure, TracedOutcome, TracedRound, Write, fired, fired_in,
    fired_with, run, run_answered, run_answered_traced, run_in, run_in_traced, run_with,
};
pub use schedule::{
    MAX_SCHEDULE_MINUTES, MIN_SCHEDULE_MINUTES, Schedule, ScheduleBlockInput,
    schedule_dst_shift_notice, validate_schedule_block,
};
pub use trace::{
    AutomationTrace, AutomationTraceSummary, MAX_JS_SAFE_INT, MAX_JS_SAFE_UINT,
    MAX_TRACE_ARRAY_ITEMS, MAX_TRACE_BYTES, MAX_TRACE_ERROR_BYTES, MAX_TRACE_KIND_BYTES,
    MAX_TRACE_LABEL_BYTES, MAX_TRACE_MAP_KEYS, MAX_TRACE_NODE_ID_BYTES, MAX_TRACE_STEPS,
    MAX_TRACE_STRING_BYTES, MAX_TRACE_VALUE_DEPTH, MAX_TRACES_PER_AUTOMATION, TRACE_SCHEMA_VERSION,
    TraceBranch, TraceOrigin, TraceStatus, TraceStep, TraceStepKind, TraceStepStatus,
    TraceTriggerKind, normalize_trace, status_for_outcome, trigger_kind_for, truncate_trace_value,
    truncate_utf8,
};
pub use triggers::{
    AutomationTriggerSubscription, BlockRecord, BlockTriggerCatalog, BlockTriggerDescriptor,
    DependencyRefreshResult, DerivedTrigger, DocumentTriggerProjection, DocumentTriggerView,
    ExecutionLocality, ExistingTriggerState, FiredTriggerPayload, MissedFirePolicy,
    PluginTriggerSourceDescriptor, RECURRING_TASK_DUE_KIND, ReconciledTriggerWrite,
    SubscriptionScope, TriggerCatalog, TriggerConfigParam, TriggerDependency,
    TriggerDerivationContext, TriggerEventContext, TriggerFireContext, TriggerKey,
    TriggerKindDescriptor, TriggerMatchScope, TriggerMode, TriggerNotificationSpec, TriggerOwner,
    TriggerOwnerKind, TriggerProvider, TriggerReconcilePlan, TriggerRecurrence, TriggerRegistry,
    advance_after_fire, apply_missed_policy_on_restore, compute_spec_hash,
    reconcile_dependency_refresh, reconcile_triggers,
};
pub fn contained<T>(body: impl FnOnce() -> T) -> Result<T, String> {
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(body))
        .map_err(|_| "the automation stopped unexpectedly".to_owned())
}
pub fn parse(value: &serde_json::Value) -> Result<Automation, String> {
    if has_rules(value) {
        let mut automation = model::read_rules(value).map_err(|unread| unread.message)?;
        resolve(&mut automation, "", &|_| Lookup::Gone);
        return Ok(automation);
    }
    Automation::deserialize(value).map_err(|error| error.to_string())
}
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
#[must_use]
pub fn unread(value: &serde_json::Value) -> Option<Unread> {
    has_rules(value)
        .then(|| model::read_rules(value).err())
        .flatten()
}

use serde::Deserialize as _;

#[cfg(test)]
mod tests;
