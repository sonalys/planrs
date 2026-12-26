use std::collections::BTreeMap;

use planrs_automation::{
    RecurringCompletionRecord, RecurringGroupUser, RecurringTaskRecord, Schedule,
    deterministic_hash, evaluate_recurring_task_with_groups, format_recurring_due_body,
    format_recurring_schedule_summary, group_members_from_users, recurring_eval_targets_user,
    resolve_completions, resolve_eligible_assignees, resolve_task_assignee_with_override,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use wasm_bindgen::prelude::*;

use crate::js_error;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct JsUser {
    id: String,
    #[serde(default)]
    groups: Option<Vec<String>>,
    #[serde(default, alias = "deleted_at")]
    deleted_at: Option<String>,
}

fn convert_users(users: Option<Vec<JsUser>>) -> Option<BTreeMap<String, Vec<String>>> {
    let users = users?;
    let mapped: Vec<RecurringGroupUser> = users
        .into_iter()
        .map(|u| RecurringGroupUser {
            id: u.id,
            groups: u.groups.unwrap_or_default(),
            deleted_at: u.deleted_at,
        })
        .collect();
    Some(group_members_from_users(&mapped))
}

#[derive(Deserialize)]
struct JsSchedule {
    #[serde(default)]
    every_minutes: Option<u32>,
    #[serde(default)]
    cron: Option<String>,
    #[serde(default)]
    time_zone: Option<String>,
}

impl From<JsSchedule> for Schedule {
    fn from(s: JsSchedule) -> Self {
        Self {
            every_minutes: s.every_minutes,
            cron: s.cron,
            time_zone: s.time_zone,
            ..Self::default()
        }
    }
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct JsCompletion {
    id: String,
    count: u64,
    completed_by: String,
    completed_at: String,
    completed_at_ms: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    scheduled_for: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    scheduled_for_ms: Option<i64>,
    #[serde(default)]
    conflict_count: usize,
}

impl From<RecurringCompletionRecord> for JsCompletion {
    fn from(entry: RecurringCompletionRecord) -> Self {
        Self {
            id: entry.id,
            count: entry.count,
            completed_by: entry.completed_by,
            completed_at: entry.completed_at,
            completed_at_ms: entry.completed_at_ms,
            scheduled_for: entry.scheduled_for,
            scheduled_for_ms: entry.scheduled_for_ms,
            conflict_count: entry.conflict_count,
        }
    }
}

impl From<JsCompletion> for RecurringCompletionRecord {
    fn from(entry: JsCompletion) -> Self {
        Self {
            id: entry.id,
            count: entry.count,
            completed_by: entry.completed_by,
            completed_at: entry.completed_at,
            completed_at_ms: entry.completed_at_ms,
            scheduled_for: entry.scheduled_for,
            scheduled_for_ms: entry.scheduled_for_ms,
            conflict_count: entry.conflict_count,
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct JsCompletionActor {
    completed_by: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct EligibleInput {
    rotation_mode: String,
    #[serde(default)]
    pool_mode: Option<String>,
    #[serde(default)]
    assignees: Vec<String>,
    #[serde(default)]
    assignee_groups: Vec<String>,
    #[serde(default)]
    writable_user_ids: Option<Vec<String>>,
    #[serde(default)]
    users: Option<Vec<JsUser>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AssigneeInput {
    id: String,
    rotation_mode: String,
    #[serde(default)]
    pool_mode: Option<String>,
    #[serde(default)]
    assignees: Vec<String>,
    #[serde(default)]
    assignee_groups: Vec<String>,
    #[serde(default = "default_rotate_after")]
    rotate_after: u64,
    #[serde(default)]
    rotation_seed: u32,
    #[serde(default)]
    completed_count: u64,
    #[serde(default)]
    completions: Vec<JsCompletionActor>,
    #[serde(default)]
    writable_user_ids: Option<Vec<String>>,
    #[serde(default)]
    users: Option<Vec<JsUser>>,
    #[serde(default)]
    next_assignee: Option<String>,
    #[serde(default)]
    next_assignee_count: Option<u64>,
}

const fn default_rotate_after() -> u64 {
    1
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct JsAssigneeOutput {
    current_assignee: Option<String>,
    next_assignee: Option<String>,
    turn_index: u64,
    turn_total: u64,
    eligible_assignees: Vec<String>,
    ineligible_assignees: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct JsTaskInput {
    id: String,
    #[serde(default)]
    title: String,
    schedule: JsSchedule,
    #[serde(default)]
    schedule_mode: String,
    #[serde(default)]
    rotation_mode: String,
    #[serde(default)]
    pool_mode: Option<String>,
    #[serde(default)]
    assignees: Vec<String>,
    #[serde(default)]
    assignee_groups: Vec<String>,
    #[serde(default = "default_rotate_after")]
    rotate_after: u64,
    #[serde(default)]
    rotation_seed: u32,
    #[serde(default)]
    created_at: String,
    #[serde(default)]
    created_at_ms: i64,
    #[serde(default)]
    next_due_at: Option<String>,
    #[serde(default)]
    next_due_at_ms: Option<i64>,
    #[serde(default)]
    next_due_count: Option<u64>,
    #[serde(default)]
    next_assignee: Option<String>,
    #[serde(default)]
    next_assignee_count: Option<u64>,
    #[serde(default)]
    completions: Vec<JsCompletion>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct EvaluateInput {
    task: JsTaskInput,
    now_ms: f64,
    #[serde(default)]
    writable_user_ids: Option<Vec<String>>,
    #[serde(default)]
    users: Option<Vec<JsUser>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct JsEvaluationOutput {
    current_assignee: Option<String>,
    next_assignee: Option<String>,
    turn_index: u64,
    turn_total: u64,
    eligible_assignees: Vec<String>,
    ineligible_assignees: Vec<String>,
    completed_count: u64,
    next_count: u64,
    last_completion: Option<JsCompletion>,
    due_at_ms: Option<i64>,
    status: &'static str,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TargetsUserInput {
    rotation_mode: String,
    #[serde(default)]
    assignee_groups: Vec<String>,
    #[serde(default)]
    current_assignee: Option<String>,
    #[serde(default)]
    eligible_assignees: Vec<String>,
    user_id: String,
}

#[wasm_bindgen(js_name = formatRecurringDueBody)]
#[must_use]
pub fn format_recurring_due_body_wasm(task_title: &str) -> String {
    format_recurring_due_body(task_title)
}

#[wasm_bindgen(js_name = deterministicRecurringHash)]
#[must_use]
pub fn deterministic_recurring_hash_wasm(input: &str) -> u32 {
    deterministic_hash(input)
}

#[wasm_bindgen(js_name = formatRecurringScheduleSummary)]
pub fn format_recurring_schedule_summary_wasm(schedule_json: &str) -> Result<String, JsValue> {
    let parsed: JsSchedule = serde_json::from_str(schedule_json).map_err(js_error)?;
    let schedule: Schedule = parsed.into();
    Ok(format_recurring_schedule_summary(&schedule))
}

#[wasm_bindgen(js_name = resolveRecurringCompletions)]
pub fn resolve_recurring_completions_wasm(blocks_json: &str) -> Result<String, JsValue> {
    let blocks: Vec<Value> = serde_json::from_str(blocks_json).map_err(js_error)?;
    let resolved: Vec<JsCompletion> = resolve_completions(&blocks)
        .into_iter()
        .map(JsCompletion::from)
        .collect();
    serde_json::to_string(&resolved).map_err(js_error)
}

#[wasm_bindgen(js_name = resolveRecurringEligibleAssignees)]
pub fn resolve_recurring_eligible_assignees_wasm(input_json: &str) -> Result<String, JsValue> {
    let input: EligibleInput = serde_json::from_str(input_json).map_err(js_error)?;
    let group_members = convert_users(input.users);
    let pool_mode = input.pool_mode.as_deref().unwrap_or("include");
    let result = resolve_eligible_assignees(
        &input.rotation_mode,
        pool_mode,
        &input.assignees,
        &input.assignee_groups,
        input.writable_user_ids.as_deref(),
        group_members.as_ref(),
    );
    serde_json::to_string(&result).map_err(js_error)
}

#[wasm_bindgen(js_name = resolveRecurringTaskAssignee)]
pub fn resolve_recurring_task_assignee_wasm(input_json: &str) -> Result<String, JsValue> {
    let input: AssigneeInput = serde_json::from_str(input_json).map_err(js_error)?;
    let group_members = convert_users(input.users);
    let pool_mode = input.pool_mode.as_deref().unwrap_or("include");
    let next_count = input.completed_count.saturating_add(1);
    let active_override = input
        .next_assignee
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .filter(|_| input.next_assignee_count.unwrap_or(1) == next_count);
    let res = resolve_task_assignee_with_override(
        &input.id,
        &input.rotation_mode,
        pool_mode,
        &input.assignees,
        &input.assignee_groups,
        input.rotate_after,
        input.rotation_seed,
        input.completed_count,
        input
            .completions
            .iter()
            .map(|entry| entry.completed_by.as_str()),
        input.writable_user_ids.as_deref(),
        group_members.as_ref(),
        active_override,
    );
    let out = JsAssigneeOutput {
        current_assignee: res.current_assignee,
        next_assignee: res.next_assignee,
        turn_index: res.turn_index,
        turn_total: res.turn_total,
        eligible_assignees: res.eligible_assignees,
        ineligible_assignees: res.ineligible_assignees,
    };
    serde_json::to_string(&out).map_err(js_error)
}

#[wasm_bindgen(js_name = evaluateRecurringTask)]
pub fn evaluate_recurring_task_wasm(input_json: &str) -> Result<String, JsValue> {
    let input: EvaluateInput = serde_json::from_str(input_json).map_err(js_error)?;
    let group_members = convert_users(input.users);
    let pool_mode = if input.task.rotation_mode == "unassigned" {
        "include".to_owned()
    } else if input.task.pool_mode.as_deref() == Some("exclude") {
        "exclude".to_owned()
    } else {
        "include".to_owned()
    };
    let schedule_mode = if input.task.schedule_mode == "after_completion" {
        "after_completion".to_owned()
    } else {
        "fixed".to_owned()
    };
    let completions: Vec<RecurringCompletionRecord> = input
        .task
        .completions
        .into_iter()
        .map(RecurringCompletionRecord::from)
        .collect();
    let last_completion = completions.last().cloned().map(JsCompletion::from);
    let next_assignee = input
        .task
        .next_assignee
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned);
    let next_assignee_count = next_assignee.as_ref().map(|_| {
        input
            .task
            .next_assignee_count
            .filter(|c| *c >= 1)
            .unwrap_or(1)
    });
    let record = RecurringTaskRecord {
        id: input.task.id,
        block_id: String::new(),
        title: input.task.title,
        schedule: input.task.schedule.into(),
        schedule_mode,
        rotation_mode: input.task.rotation_mode,
        pool_mode,
        assignees: input.task.assignees,
        assignee_groups: input.task.assignee_groups,
        rotate_after: input.task.rotate_after.max(1),
        rotation_seed: input.task.rotation_seed,
        created_at: input.task.created_at,
        created_at_ms: input.task.created_at_ms,
        next_due_at: input.task.next_due_at,
        next_due_at_ms: input.task.next_due_at_ms,
        next_due_count: input.task.next_due_count,
        next_assignee,
        next_assignee_count,
        completions,
    };
    #[expect(
        clippy::cast_possible_truncation,
        reason = "JS timestamps fit i64 milliseconds"
    )]
    let now_ms = input.now_ms as i64;
    let eval = evaluate_recurring_task_with_groups(
        &record,
        now_ms,
        input.writable_user_ids.as_deref(),
        group_members.as_ref(),
    );
    let out = JsEvaluationOutput {
        current_assignee: eval.assignee,
        next_assignee: eval.next_assignee,
        turn_index: eval.turn_index,
        turn_total: eval.turn_total,
        eligible_assignees: eval.eligible_assignees,
        ineligible_assignees: eval.ineligible_assignees,
        completed_count: eval.completed_count,
        next_count: eval.next_count,
        last_completion,
        due_at_ms: eval.due_at_ms,
        status: eval.status,
    };
    serde_json::to_string(&out).map_err(js_error)
}

#[wasm_bindgen(js_name = recurringTaskTargetsUser)]
pub fn recurring_task_targets_user_wasm(input_json: &str) -> Result<bool, JsValue> {
    let input: TargetsUserInput = serde_json::from_str(input_json).map_err(js_error)?;
    let eval = planrs_automation::RecurringTaskEvaluation {
        task_id: String::new(),
        block_id: String::new(),
        title: String::new(),
        status: "upcoming",
        assignee: input.current_assignee,
        next_assignee: None,
        turn_index: 0,
        turn_total: 0,
        eligible_assignees: input.eligible_assignees,
        ineligible_assignees: Vec::new(),
        assignee_groups: input.assignee_groups,
        due_at_ms: None,
        due_at: String::new(),
        trigger_due_at_ms: None,
        completed_count: 0,
        next_count: 1,
        last_completed_by: None,
        last_completed_at: String::new(),
        schedule_summary: String::new(),
        schedule_mode: "fixed".to_owned(),
        rotation_mode: input.rotation_mode,
        rotate_after: 1,
    };
    Ok(recurring_eval_targets_user(&eval, &input.user_id, true))
}
