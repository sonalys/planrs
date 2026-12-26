use std::collections::{BTreeMap, BTreeSet};

use chrono::SecondsFormat;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::model::{MAX_MEMBERS, RECURRING_TASK_WRITABLE_FIELDS};
use crate::normalize_uuid;
use crate::schedule::{Schedule, next_occurrence};

const MAX_ROTATE_AFTER: u64 = 1_000;
const MAX_SCHEDULE_MINUTES: u32 = 525_600;
pub const MAX_RECURRING_TITLE_CHARS: usize = 200;
pub const MAX_RECURRING_ASSIGNEES: usize = 200;
pub const RECURRING_REMINDER_TITLE: &str = "Task Reminder";

#[must_use]
pub fn format_recurring_due_body(task_title: &str) -> String {
    let trimmed = task_title.trim();
    if trimmed.is_empty() {
        return "Recurring task is due".to_owned();
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower == "task"
        || lower.ends_with(" task")
        || lower.ends_with("-task")
        || lower.ends_with("_task")
    {
        format!("{trimmed} is due")
    } else {
        format!("{trimmed} task is due")
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RecurringCompletionRecord {
    pub id: String,
    pub count: u64,
    pub completed_by: String,
    pub completed_at: String,
    pub completed_at_ms: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scheduled_for: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scheduled_for_ms: Option<i64>,
    pub conflict_count: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RecurringTaskRecord {
    pub id: String,
    pub block_id: String,
    pub title: String,
    pub schedule: Schedule,
    pub schedule_mode: String,
    pub rotation_mode: String,
    pub pool_mode: String,
    pub assignees: Vec<String>,
    pub assignee_groups: Vec<String>,
    pub rotate_after: u64,
    pub rotation_seed: u32,
    pub created_at: String,
    pub created_at_ms: i64,
    pub next_due_at: Option<String>,
    pub next_due_at_ms: Option<i64>,
    pub next_due_count: Option<u64>,
    pub next_assignee: Option<String>,
    pub next_assignee_count: Option<u64>,
    pub completions: Vec<RecurringCompletionRecord>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RecurringTaskIndexMetadata {
    pub title: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub schedule_summary: String,
    pub schedule_mode: String,
    pub rotation_mode: String,
    pub pool_mode: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub assignees: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub assignee_groups: Vec<String>,
    pub rotate_after: u64,
    pub rotation_seed: u32,
    pub completed_count: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub due_at_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub actor_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub actor_order: Vec<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_completion_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_completed_by: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_assignee: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_assignee_count: Option<u64>,
}

impl RecurringTaskIndexMetadata {
    #[must_use]
    pub fn from_task(task: &RecurringTaskRecord, eval: &RecurringTaskEvaluation) -> Self {
        let mut actor_ids: Vec<String> = Vec::new();
        let mut actor_order: Vec<u32> = Vec::new();
        if task.rotation_mode == "rotate" && !task.completions.is_empty() {
            let mut actor_index: BTreeMap<&str, u32> = BTreeMap::new();
            for completion in &task.completions {
                let idx = if let Some(&existing) = actor_index.get(completion.completed_by.as_str())
                {
                    existing
                } else {
                    let next = u32::try_from(actor_ids.len()).unwrap_or(u32::MAX);
                    actor_ids.push(completion.completed_by.clone());
                    actor_index.insert(completion.completed_by.as_str(), next);
                    next
                };
                actor_order.push(idx);
            }
        }
        Self {
            title: task.title.clone(),
            schedule_summary: format_recurring_schedule_summary(&task.schedule),
            schedule_mode: task.schedule_mode.clone(),
            rotation_mode: task.rotation_mode.clone(),
            pool_mode: task.pool_mode.clone(),
            assignees: task.assignees.clone(),
            assignee_groups: task.assignee_groups.clone(),
            rotate_after: task.rotate_after,
            rotation_seed: task.rotation_seed,
            completed_count: eval.completed_count,
            due_at_ms: eval.due_at_ms,
            actor_ids,
            actor_order,
            last_completion_id: task.completions.last().map(|entry| entry.id.clone()),
            last_completed_by: eval.last_completed_by.clone(),
            next_assignee: task.next_assignee.clone(),
            next_assignee_count: task.next_assignee_count,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EligibleAssignees {
    pub eligible: Vec<String>,
    pub ineligible: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RecurringAssigneeResolution {
    pub current_assignee: Option<String>,
    pub next_assignee: Option<String>,
    pub turn_index: u64,
    pub turn_total: u64,
    pub eligible_assignees: Vec<String>,
    pub ineligible_assignees: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RecurringGroupUser {
    pub id: String,
    #[serde(default)]
    pub groups: Vec<String>,
    #[serde(default)]
    pub deleted_at: Option<String>,
}

#[must_use]
pub fn group_members_from_users(users: &[RecurringGroupUser]) -> BTreeMap<String, Vec<String>> {
    let mut by_group: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    for user in users {
        let deleted = user
            .deleted_at
            .as_deref()
            .is_some_and(|raw| !raw.trim().is_empty());
        if deleted {
            continue;
        }
        let id = user.id.trim();
        if id.is_empty() {
            continue;
        }
        by_group
            .entry("member".to_owned())
            .or_default()
            .insert(id.to_owned());
        for raw_group in &user.groups {
            let normalized = raw_group.trim().to_ascii_lowercase();
            if !normalized.is_empty() {
                by_group
                    .entry(normalized)
                    .or_default()
                    .insert(id.to_owned());
            }
        }
    }
    by_group
        .into_iter()
        .map(|(group, members)| (group, members.into_iter().collect()))
        .collect()
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RecurringTaskEvaluation {
    pub task_id: String,
    pub block_id: String,
    pub title: String,
    pub status: &'static str,
    pub assignee: Option<String>,
    pub next_assignee: Option<String>,
    pub turn_index: u64,
    pub turn_total: u64,
    pub eligible_assignees: Vec<String>,
    pub ineligible_assignees: Vec<String>,
    pub assignee_groups: Vec<String>,
    pub due_at_ms: Option<i64>,
    pub due_at: String,
    pub trigger_due_at_ms: Option<i64>,
    pub completed_count: u64,
    pub next_count: u64,
    pub last_completed_by: Option<String>,
    pub last_completed_at: String,
    pub schedule_summary: String,
    pub schedule_mode: String,
    pub rotation_mode: String,
    pub rotate_after: u64,
}

fn weekday_short(day: u8) -> &'static str {
    match day {
        1 => "Mon",
        2 => "Tue",
        3 => "Wed",
        4 => "Thu",
        5 => "Fri",
        6 => "Sat",
        _ => "Sun",
    }
}

fn parse_cron_weekdays(raw: &str) -> Option<Vec<u8>> {
    let mut days = BTreeSet::new();
    for part in raw.split(',') {
        let token = part.trim();
        if token.is_empty() {
            return None;
        }
        if let Some((start_raw, end_raw)) = token.split_once('-') {
            let start: u8 = start_raw.trim().parse().ok()?;
            let end: u8 = end_raw.trim().parse().ok()?;
            if start > 7 || end > 7 || start > end {
                return None;
            }
            for d in start..=end {
                days.insert(if d == 7 { 0 } else { d });
            }
        } else {
            let d: u8 = token.parse().ok()?;
            if d > 7 {
                return None;
            }
            days.insert(if d == 7 { 0 } else { d });
        }
    }
    if days.is_empty() {
        return None;
    }
    let ordered: Vec<u8> = [1, 2, 3, 4, 5, 6, 0]
        .into_iter()
        .filter(|d| days.contains(d))
        .collect();
    Some(ordered)
}

#[must_use]
pub fn format_recurring_schedule_summary(schedule: &Schedule) -> String {
    const WEEK_MINUTES: u32 = 10_080;
    const DAY_MINUTES: u32 = 1_440;
    if let Some(minutes) = schedule.every_minutes {
        if minutes.is_multiple_of(WEEK_MINUTES) {
            let weeks = minutes / WEEK_MINUTES;
            return if weeks == 1 {
                "Every week".to_owned()
            } else {
                format!("Every {weeks} weeks")
            };
        }
        if minutes.is_multiple_of(DAY_MINUTES) {
            let days = minutes / DAY_MINUTES;
            return if days == 1 {
                "Every day".to_owned()
            } else {
                format!("Every {days} days")
            };
        }
        if minutes.is_multiple_of(60) {
            let hours = minutes / 60;
            return if hours == 1 {
                "Every hour".to_owned()
            } else {
                format!("Every {hours} hours")
            };
        }
        return if minutes == 1 {
            "Every minute".to_owned()
        } else {
            format!("Every {minutes} min")
        };
    }
    if let Some(cron) = schedule.cron.as_deref() {
        let trimmed = cron.trim();
        let parts: Vec<&str> = trimmed.split_whitespace().collect();
        if parts.len() == 5
            && let (Ok(minute), Ok(hour)) = (parts[0].parse::<u8>(), parts[1].parse::<u8>())
            && minute < 60
            && hour < 24
            && parts[3] == "*"
        {
            let time = format!("{hour:02}:{minute:02}");
            let dom = parts[2];
            let dow = parts[4];
            if dom == "*" && dow == "*" {
                return format!("Daily · {time}");
            }
            if dom == "*"
                && let Some(days) = parse_cron_weekdays(dow)
            {
                let label = if days == [1, 2, 3, 4, 5] {
                    "Weekdays".to_owned()
                } else if days.len() == 7 {
                    "Daily".to_owned()
                } else {
                    days.into_iter()
                        .map(weekday_short)
                        .collect::<Vec<_>>()
                        .join(", ")
                };
                return format!("{label} · {time}");
            }
            if dow == "*" {
                if dom.eq_ignore_ascii_case("L") {
                    return format!("Last day monthly · {time}");
                }
                if let Ok(day) = dom.parse::<u8>()
                    && (1..=31).contains(&day)
                {
                    return format!("Monthly (day {day}) · {time}");
                }
            }
        }
        if !trimmed.is_empty() {
            return trimmed.to_owned();
        }
    }
    "Scheduled".to_owned()
}

#[must_use]
pub fn format_utc_millis(ms: i64) -> String {
    chrono::DateTime::from_timestamp_millis(ms)
        .map_or_default(|dt| dt.to_rfc3339_opts(SecondsFormat::Millis, true))
}

fn parse_rfc3339_ms(raw: &str) -> Option<(String, i64)> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let ms = chrono::DateTime::parse_from_rfc3339(trimmed)
        .ok()?
        .timestamp_millis();
    Some((trimmed.to_owned(), ms))
}

#[must_use]
pub fn deterministic_hash(input: &str) -> u32 {
    let mut hash: u32 = 0x811c_9dc5;
    for unit in input.encode_utf16() {
        hash ^= u32::from(unit);
        hash = hash.wrapping_mul(0x0100_0193);
    }
    hash
}

fn parse_schedule(raw: &Value) -> Option<Schedule> {
    let object = raw.as_object()?;
    let every_minutes = object.get("every_minutes").filter(|v| !v.is_null());
    let cron = object.get("cron").filter(|v| !v.is_null());
    let time_zone = object.get("time_zone").filter(|v| !v.is_null());
    if let Some(raw_minutes) = every_minutes {
        if cron.is_some() || time_zone.is_some() {
            return None;
        }
        let minutes = raw_minutes.as_u64().and_then(|n| u32::try_from(n).ok())?;
        if (1..=MAX_SCHEDULE_MINUTES).contains(&minutes) {
            return Some(Schedule::every(minutes));
        }
        return None;
    }
    let cron = cron.and_then(Value::as_str)?.trim();
    if cron.is_empty() {
        return None;
    }
    let zone = match time_zone {
        None => "UTC",
        Some(Value::String(z)) => {
            let trimmed = z.trim();
            if trimmed.is_empty() { "UTC" } else { trimmed }
        }
        Some(_) => return None,
    };
    let schedule = Schedule {
        cron: Some(cron.to_owned()),
        time_zone: Some(zone.to_owned()),
        ..Schedule::default()
    };
    schedule.rule().ok()?;
    Some(schedule)
}

#[must_use]
pub fn parse_completion_block(block: &Value) -> Option<RecurringCompletionRecord> {
    let object = block.as_object()?;
    if object.get("type").and_then(Value::as_str) != Some("recurring_completion") {
        return None;
    }
    let id = object
        .get("id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())?
        .to_owned();
    let count = object
        .get("count")
        .and_then(Value::as_u64)
        .filter(|count| *count >= 1)?;
    let completed_by = object
        .get("completedBy")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())?
        .to_owned();
    let (completed_at, completed_at_ms) = object
        .get("completedAt")
        .and_then(Value::as_str)
        .and_then(parse_rfc3339_ms)?;
    let scheduled = object
        .get("scheduledFor")
        .and_then(Value::as_str)
        .and_then(parse_rfc3339_ms);
    Some(RecurringCompletionRecord {
        id,
        count,
        completed_by,
        completed_at,
        completed_at_ms,
        scheduled_for: scheduled.as_ref().map(|(iso, _)| iso.clone()),
        scheduled_for_ms: scheduled.map(|(_, ms)| ms),
        conflict_count: 0,
    })
}

fn fww_earlier(
    candidate: &RecurringCompletionRecord,
    incumbent: &RecurringCompletionRecord,
) -> bool {
    (candidate.completed_at_ms, candidate.id.as_str())
        < (incumbent.completed_at_ms, incumbent.id.as_str())
}

#[must_use]
pub fn resolve_completions(blocks: &[Value]) -> Vec<RecurringCompletionRecord> {
    let mut winners: BTreeMap<u64, RecurringCompletionRecord> = BTreeMap::new();
    for block in blocks {
        let Some(candidate) = parse_completion_block(block) else {
            continue;
        };
        match winners.get_mut(&candidate.count) {
            Some(incumbent) => {
                if fww_earlier(&candidate, incumbent) {
                    let conflict_count = incumbent.conflict_count.saturating_add(1);
                    *incumbent = RecurringCompletionRecord {
                        conflict_count,
                        ..candidate
                    };
                } else {
                    incumbent.conflict_count = incumbent.conflict_count.saturating_add(1);
                }
            }
            None => {
                winners.insert(candidate.count, candidate);
            }
        }
    }
    winners.into_values().collect()
}

#[must_use]
pub fn parse_recurring_task_block(
    block: &Value,
    block_id: &str,
    completion_blocks: &[Value],
) -> Option<RecurringTaskRecord> {
    let object = block.as_object()?;
    if object.get("type").and_then(Value::as_str) != Some("recurring_task") {
        return None;
    }
    let id = object
        .get("id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())?
        .to_owned();
    let title = object
        .get("title")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())?
        .to_owned();
    let schedule = object.get("schedule").and_then(parse_schedule)?;
    let schedule_mode = match object.get("scheduleMode").and_then(Value::as_str) {
        Some("after_completion") => "after_completion".to_owned(),
        _ => "fixed".to_owned(),
    };
    let rotation_mode = match object.get("rotationMode").and_then(Value::as_str) {
        Some("rotate") => "rotate".to_owned(),
        Some("random") => "random".to_owned(),
        _ => "unassigned".to_owned(),
    };
    let pool_mode = match object.get("poolMode").and_then(Value::as_str) {
        Some("exclude") => "exclude".to_owned(),
        _ => "include".to_owned(),
    };
    let mut seen_assignees = BTreeSet::new();
    let mut assignees = Vec::new();
    if let Some(items) = object.get("assignees").and_then(Value::as_array) {
        for item in items {
            if let Some(user_id) = item
                .as_str()
                .map(str::trim)
                .filter(|value| !value.is_empty())
                && seen_assignees.insert(user_id.to_owned())
            {
                assignees.push(user_id.to_owned());
            }
        }
    }
    let mut seen_groups = BTreeSet::new();
    let mut assignee_groups = Vec::new();
    if let Some(items) = object.get("assigneeGroups").and_then(Value::as_array) {
        for item in items {
            if assignee_groups.len() >= MAX_RECURRING_ASSIGNEES {
                break;
            }
            if let Some(group) = item
                .as_str()
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .map(str::to_ascii_lowercase)
                && seen_groups.insert(group.clone())
            {
                assignee_groups.push(group);
            }
        }
    }
    let rotate_after = object
        .get("rotateAfter")
        .and_then(Value::as_u64)
        .map_or(1, |value| value.clamp(1, MAX_ROTATE_AFTER));
    let rotation_seed = object
        .get("rotationSeed")
        .and_then(Value::as_u64)
        .and_then(|value| u32::try_from(value).ok())
        .unwrap_or_else(|| deterministic_hash(&id));
    let (created_at, created_at_ms) = object
        .get("createdAt")
        .and_then(Value::as_str)
        .and_then(parse_rfc3339_ms)?;
    let (next_due_at, next_due_at_ms, next_due_count) = match object
        .get("nextDueAt")
        .and_then(Value::as_str)
        .and_then(parse_rfc3339_ms)
    {
        Some((iso, ms)) => {
            let count = object
                .get("nextDueCount")
                .and_then(Value::as_u64)
                .filter(|count| *count >= 1)
                .unwrap_or(1);
            (Some(iso), Some(ms), Some(count))
        }
        None => (None, None, None),
    };
    let (next_assignee, next_assignee_count) = match object
        .get("nextAssignee")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        Some(user_id) => {
            let count = object
                .get("nextAssigneeCount")
                .and_then(Value::as_u64)
                .filter(|count| *count >= 1)
                .unwrap_or(1);
            (Some(user_id.to_owned()), Some(count))
        }
        None => (None, None),
    };
    let completions = resolve_completions(completion_blocks);
    Some(RecurringTaskRecord {
        id,
        block_id: block_id.to_owned(),
        title,
        schedule,
        schedule_mode,
        rotation_mode,
        pool_mode,
        assignees,
        assignee_groups,
        rotate_after,
        rotation_seed,
        created_at,
        created_at_ms,
        next_due_at,
        next_due_at_ms,
        next_due_count,
        next_assignee,
        next_assignee_count,
        completions,
    })
}

fn expand_group_members(
    assignee_groups: &[String],
    group_members: Option<&BTreeMap<String, Vec<String>>>,
) -> Vec<String> {
    let Some(groups) = group_members else {
        return Vec::new();
    };
    let mut seen = BTreeSet::new();
    let mut out = Vec::new();
    for raw_group in assignee_groups {
        let needle = raw_group.trim().to_ascii_lowercase();
        if needle.is_empty() {
            continue;
        }
        let members = groups.get(&needle).or_else(|| {
            groups
                .iter()
                .find(|(key, _)| key.trim().eq_ignore_ascii_case(&needle))
                .map(|(_, value)| value)
        });
        let Some(members) = members else {
            continue;
        };
        let mut sorted: Vec<&str> = members
            .iter()
            .map(String::as_str)
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .collect();
        sorted.sort_unstable();
        for id in sorted {
            if seen.insert(id.to_owned()) {
                out.push(id.to_owned());
            }
        }
    }
    out
}

#[must_use]
pub fn resolve_eligible_assignees(
    rotation_mode: &str,
    pool_mode: &str,
    assignees: &[String],
    assignee_groups: &[String],
    writable_user_ids: Option<&[String]>,
    group_members: Option<&BTreeMap<String, Vec<String>>>,
) -> EligibleAssignees {
    resolve_eligible_assignees_from_parts(
        rotation_mode,
        pool_mode,
        assignees,
        assignee_groups,
        writable_user_ids,
        group_members,
    )
}

fn resolve_eligible_assignees_from_parts(
    rotation_mode: &str,
    pool_mode: &str,
    assignees: &[String],
    assignee_groups: &[String],
    writable_user_ids: Option<&[String]>,
    group_members: Option<&BTreeMap<String, Vec<String>>>,
) -> EligibleAssignees {
    if rotation_mode == "unassigned" {
        if assignee_groups.is_empty() {
            return EligibleAssignees {
                eligible: Vec::new(),
                ineligible: Vec::new(),
            };
        }
        let group_targets = expand_group_members(assignee_groups, group_members);
        let Some(writers) = writable_user_ids else {
            return EligibleAssignees {
                eligible: group_targets,
                ineligible: Vec::new(),
            };
        };
        let writable_set: BTreeSet<&str> = writers.iter().map(String::as_str).collect();
        let mut eligible = Vec::new();
        let mut ineligible = Vec::new();
        for id in group_targets {
            if writable_set.contains(id.as_str()) {
                eligible.push(id);
            } else {
                ineligible.push(id);
            }
        }
        return EligibleAssignees {
            eligible,
            ineligible,
        };
    }
    let group_targets = expand_group_members(assignee_groups, group_members);
    let has_explicit_targets = !assignees.is_empty() || !assignee_groups.is_empty();
    let mut combined_targets = Vec::with_capacity(assignees.len() + group_targets.len());
    let mut seen_targets = BTreeSet::new();
    for id in assignees {
        if seen_targets.insert(id.as_str()) {
            combined_targets.push(id.clone());
        }
    }
    for id in &group_targets {
        if seen_targets.insert(id.as_str()) {
            combined_targets.push(id.clone());
        }
    }
    let Some(writers) = writable_user_ids else {
        if pool_mode == "exclude" {
            return EligibleAssignees {
                eligible: Vec::new(),
                ineligible: Vec::new(),
            };
        }
        return EligibleAssignees {
            eligible: combined_targets,
            ineligible: Vec::new(),
        };
    };
    let writable_set: BTreeSet<&str> = writers.iter().map(String::as_str).collect();
    if pool_mode == "exclude" {
        let eligible = writable_set
            .into_iter()
            .filter(|id| !seen_targets.contains(*id))
            .map(str::to_owned)
            .collect();
        return EligibleAssignees {
            eligible,
            ineligible: Vec::new(),
        };
    }
    if !has_explicit_targets {
        return EligibleAssignees {
            eligible: writable_set.into_iter().map(str::to_owned).collect(),
            ineligible: Vec::new(),
        };
    }
    let mut eligible = Vec::new();
    let mut ineligible = Vec::new();
    for id in combined_targets {
        if writable_set.contains(id.as_str()) {
            eligible.push(id);
        } else {
            ineligible.push(id);
        }
    }
    EligibleAssignees {
        eligible,
        ineligible,
    }
}

#[must_use]
#[expect(
    clippy::too_many_arguments,
    reason = "evaluates recurring rotation and random selection from explicit task fields"
)]
pub fn resolve_task_assignee<'a>(
    task_id: &str,
    rotation_mode: &str,
    pool_mode: &str,
    assignees: &[String],
    assignee_groups: &[String],
    rotate_after: u64,
    rotation_seed: u32,
    completed_count: u64,
    completion_actors: impl Iterator<Item = &'a str>,
    writable_user_ids: Option<&[String]>,
    group_members: Option<&BTreeMap<String, Vec<String>>>,
) -> RecurringAssigneeResolution {
    resolve_assignees_from_parts(
        task_id,
        rotation_mode,
        pool_mode,
        assignees,
        assignee_groups,
        rotate_after,
        rotation_seed,
        completed_count,
        completion_actors,
        writable_user_ids,
        group_members,
        None,
    )
}

#[must_use]
#[expect(
    clippy::too_many_arguments,
    reason = "evaluates recurring rotation and random selection with an optional next-assignee override"
)]
pub fn resolve_task_assignee_with_override<'a>(
    task_id: &str,
    rotation_mode: &str,
    pool_mode: &str,
    assignees: &[String],
    assignee_groups: &[String],
    rotate_after: u64,
    rotation_seed: u32,
    completed_count: u64,
    completion_actors: impl Iterator<Item = &'a str>,
    writable_user_ids: Option<&[String]>,
    group_members: Option<&BTreeMap<String, Vec<String>>>,
    override_assignee: Option<&str>,
) -> RecurringAssigneeResolution {
    resolve_assignees_from_parts(
        task_id,
        rotation_mode,
        pool_mode,
        assignees,
        assignee_groups,
        rotate_after,
        rotation_seed,
        completed_count,
        completion_actors,
        writable_user_ids,
        group_members,
        override_assignee,
    )
}

#[expect(
    clippy::too_many_arguments,
    reason = "evaluates recurring rotation and random selection from indexed or parsed task fields"
)]
fn resolve_assignees_from_parts<'a>(
    task_id: &str,
    rotation_mode: &str,
    pool_mode: &str,
    assignees: &[String],
    assignee_groups: &[String],
    rotate_after: u64,
    rotation_seed: u32,
    completed_count: u64,
    completion_actors: impl Iterator<Item = &'a str>,
    writable_user_ids: Option<&[String]>,
    group_members: Option<&BTreeMap<String, Vec<String>>>,
    override_assignee: Option<&str>,
) -> RecurringAssigneeResolution {
    let EligibleAssignees {
        eligible: pool,
        ineligible,
    } = resolve_eligible_assignees_from_parts(
        rotation_mode,
        pool_mode,
        assignees,
        assignee_groups,
        writable_user_ids,
        group_members,
    );
    if rotation_mode == "unassigned" || pool.is_empty() {
        return RecurringAssigneeResolution {
            current_assignee: None,
            next_assignee: None,
            turn_index: 0,
            turn_total: 0,
            eligible_assignees: pool,
            ineligible_assignees: ineligible,
        };
    }
    let rotate_after = rotate_after.max(1);
    if rotation_mode == "rotate" {
        let mut completion_actors = completion_actors.peekable();
        let (mut queue, mut streak) = if completion_actors.peek().is_some() {
            let mut queue = pool;
            let mut streak: u64 = 0;
            for actor_id in completion_actors {
                let Some(pos) = queue.iter().position(|id| id == actor_id) else {
                    continue;
                };
                if pos == 0 {
                    streak = streak.saturating_add(1);
                    if streak >= rotate_after {
                        let head = queue.remove(0);
                        queue.push(head);
                        streak = 0;
                    }
                } else {
                    let actor = queue.remove(pos);
                    if streak > 0 {
                        let interrupted = queue.remove(0);
                        queue.push(interrupted);
                    }
                    queue.insert(0, actor);
                    streak = 1;
                    if streak >= rotate_after {
                        let head = queue.remove(0);
                        queue.push(head);
                        streak = 0;
                    }
                }
            }
            (queue, streak)
        } else {
            let len = pool.len() as u64;
            let slot = completed_count / rotate_after;
            let streak = completed_count % rotate_after;
            let start = usize::try_from(slot % len).unwrap_or(0);
            let mut ordered = Vec::with_capacity(pool.len());
            ordered.extend_from_slice(&pool[start..]);
            ordered.extend_from_slice(&pool[..start]);
            (ordered, streak)
        };
        if let Some(target_id) = override_assignee
            && let Some(pos) = queue.iter().position(|id| id == target_id)
            && pos > 0
        {
            let target = queue.remove(pos);
            if streak > 0 {
                let interrupted = queue.remove(0);
                queue.push(interrupted);
            }
            queue.insert(0, target);
            streak = 0;
        }
        let current = queue.first().cloned();
        let next = if streak.saturating_add(1) < rotate_after {
            current.clone()
        } else {
            queue.get(1).or_else(|| queue.first()).cloned()
        };
        return RecurringAssigneeResolution {
            current_assignee: current,
            next_assignee: next,
            turn_index: streak.saturating_add(1),
            turn_total: rotate_after,
            eligible_assignees: queue,
            ineligible_assignees: ineligible,
        };
    }
    let len = pool.len() as u64;
    let slot = completed_count / rotate_after;
    let next_slot = completed_count.saturating_add(1) / rotate_after;
    let turn_index = (completed_count % rotate_after).saturating_add(1);
    let pick = |target_slot: u64| -> Option<String> {
        let key = format!("{task_id}:{rotation_seed}:{target_slot}");
        let hash = u64::from(deterministic_hash(&key));
        usize::try_from(hash % len)
            .ok()
            .and_then(|i| pool.get(i))
            .cloned()
    };
    let current_assignee = override_assignee
        .and_then(|target_id| pool.iter().find(|id| id.as_str() == target_id).cloned())
        .or_else(|| pick(slot));
    RecurringAssigneeResolution {
        current_assignee,
        next_assignee: pick(next_slot),
        turn_index,
        turn_total: rotate_after,
        eligible_assignees: pool,
        ineligible_assignees: ineligible,
    }
}

fn resolve_assignees(
    task: &RecurringTaskRecord,
    completed_count: u64,
    writable_user_ids: Option<&[String]>,
    group_members: Option<&BTreeMap<String, Vec<String>>>,
) -> RecurringAssigneeResolution {
    let next_count = completed_count.saturating_add(1);
    let active_override = task
        .next_assignee
        .as_deref()
        .filter(|_| task.next_assignee_count.unwrap_or(1) == next_count);
    resolve_assignees_from_parts(
        &task.id,
        &task.rotation_mode,
        &task.pool_mode,
        &task.assignees,
        &task.assignee_groups,
        task.rotate_after,
        task.rotation_seed,
        completed_count,
        task.completions
            .iter()
            .map(|entry| entry.completed_by.as_str()),
        writable_user_ids,
        group_members,
        active_override,
    )
}

#[must_use]
pub fn recurring_eval_targets_user(
    eval: &RecurringTaskEvaluation,
    user_id: &str,
    user_can_write: bool,
) -> bool {
    match eval.assignee.as_deref() {
        Some(assignee) => assignee == user_id,
        None => {
            eval.rotation_mode == "unassigned"
                && user_can_write
                && (eval.assignee_groups.is_empty()
                    || eval.eligible_assignees.iter().any(|id| id == user_id))
        }
    }
}

#[must_use]
pub fn evaluate_indexed_recurring_task(
    task_id: &str,
    block_id: &str,
    fire_at_ms: i64,
    meta: &RecurringTaskIndexMetadata,
    now_ms: i64,
    writable_user_ids: Option<&[String]>,
) -> RecurringTaskEvaluation {
    evaluate_indexed_recurring_task_with_groups(
        task_id,
        block_id,
        fire_at_ms,
        meta,
        now_ms,
        writable_user_ids,
        None,
    )
}

#[must_use]
pub fn evaluate_indexed_recurring_task_with_groups(
    task_id: &str,
    block_id: &str,
    fire_at_ms: i64,
    meta: &RecurringTaskIndexMetadata,
    now_ms: i64,
    writable_user_ids: Option<&[String]>,
    group_members: Option<&BTreeMap<String, Vec<String>>>,
) -> RecurringTaskEvaluation {
    const MINUTE_MS: i64 = 60_000;
    let next_count = meta.completed_count.saturating_add(1);
    let active_override = meta
        .next_assignee
        .as_deref()
        .filter(|_| meta.next_assignee_count.unwrap_or(1) == next_count);
    let resolution = resolve_assignees_from_parts(
        task_id,
        &meta.rotation_mode,
        &meta.pool_mode,
        &meta.assignees,
        &meta.assignee_groups,
        meta.rotate_after,
        meta.rotation_seed,
        meta.completed_count,
        meta.actor_order
            .iter()
            .filter_map(|&idx| {
                usize::try_from(idx)
                    .ok()
                    .and_then(|i| meta.actor_ids.get(i))
            })
            .map(String::as_str),
        writable_user_ids,
        group_members,
        active_override,
    );
    let ms = meta.due_at_ms.unwrap_or(fire_at_ms);
    let status = if now_ms < ms {
        if meta.completed_count == 0 {
            "upcoming"
        } else {
            "done"
        }
    } else if now_ms.saturating_sub(ms) >= MINUTE_MS {
        "overdue"
    } else {
        "due"
    };
    let due_at_ms = Some(ms);
    let due_at = due_at_ms.map_or_default(format_utc_millis);
    RecurringTaskEvaluation {
        task_id: task_id.to_owned(),
        block_id: block_id.to_owned(),
        title: meta.title.clone(),
        status,
        assignee: resolution.current_assignee,
        next_assignee: resolution.next_assignee,
        turn_index: resolution.turn_index,
        turn_total: resolution.turn_total,
        eligible_assignees: resolution.eligible_assignees,
        ineligible_assignees: resolution.ineligible_assignees,
        assignee_groups: meta.assignee_groups.clone(),
        due_at_ms,
        due_at,
        trigger_due_at_ms: Some(fire_at_ms),
        completed_count: meta.completed_count,
        next_count,
        last_completed_by: meta.last_completed_by.clone(),
        last_completed_at: String::new(),
        schedule_summary: meta.schedule_summary.clone(),
        schedule_mode: meta.schedule_mode.clone(),
        rotation_mode: meta.rotation_mode.clone(),
        rotate_after: meta.rotate_after,
    }
}

fn next_due_ms(schedule: &Schedule, anchor_ms: i64, after_ms: i64) -> Option<i64> {
    next_occurrence(schedule, anchor_ms, after_ms).ok()?
}

#[must_use]
pub fn evaluate_recurring_task(
    task: &RecurringTaskRecord,
    now_ms: i64,
    writable_user_ids: Option<&[String]>,
) -> RecurringTaskEvaluation {
    evaluate_recurring_task_with_groups(task, now_ms, writable_user_ids, None)
}

#[must_use]
pub fn evaluate_recurring_task_with_groups(
    task: &RecurringTaskRecord,
    now_ms: i64,
    writable_user_ids: Option<&[String]>,
    group_members: Option<&BTreeMap<String, Vec<String>>>,
) -> RecurringTaskEvaluation {
    const MINUTE_MS: i64 = 60_000;
    let last_completion = task.completions.last();
    let completed_count = last_completion.map_or(0, |entry| entry.count);
    let next_count = completed_count.saturating_add(1);
    let resolution = resolve_assignees(task, completed_count, writable_user_ids, group_members);
    let last_completed_by = last_completion.map(|entry| entry.completed_by.clone());
    let last_completed_at = last_completion.map_or_default(|entry| entry.completed_at.clone());

    let has_active_override = task
        .next_due_at_ms
        .zip(task.next_due_count)
        .is_some_and(|(_, target_count)| target_count == next_count);

    let due_at_ms = if has_active_override {
        task.next_due_at_ms
    } else if task.schedule_mode == "after_completion" {
        let anchor_ms = last_completion.map_or(task.created_at_ms, |last| last.completed_at_ms);
        next_due_ms(&task.schedule, anchor_ms, anchor_ms)
    } else {
        let anchor_ms = task
            .next_due_at_ms
            .zip(task.next_due_count)
            .filter(|(_, target_count)| *target_count <= completed_count)
            .map_or(task.created_at_ms, |(ms, _)| ms);
        match last_completion {
            None => next_due_ms(&task.schedule, anchor_ms, anchor_ms),
            Some(last) => {
                let baseline_ms = last
                    .completed_at_ms
                    .max(last.scheduled_for_ms.unwrap_or(last.completed_at_ms));
                next_due_ms(&task.schedule, anchor_ms, baseline_ms)
            }
        }
    };

    let status = match due_at_ms {
        None => {
            if last_completion.is_some() {
                "done"
            } else {
                "due"
            }
        }
        Some(ms) if now_ms < ms => {
            if last_completion.is_some() {
                "done"
            } else {
                "upcoming"
            }
        }
        Some(ms) => {
            if now_ms.saturating_sub(ms) >= MINUTE_MS {
                "overdue"
            } else {
                "due"
            }
        }
    };
    let trigger_due_at_ms = due_at_ms;

    let due_at = due_at_ms.map_or_default(format_utc_millis);

    RecurringTaskEvaluation {
        task_id: task.id.clone(),
        block_id: task.block_id.clone(),
        title: task.title.clone(),
        status,
        assignee: resolution.current_assignee,
        next_assignee: resolution.next_assignee,
        turn_index: resolution.turn_index,
        turn_total: resolution.turn_total,
        eligible_assignees: resolution.eligible_assignees,
        ineligible_assignees: resolution.ineligible_assignees,
        assignee_groups: task.assignee_groups.clone(),
        due_at_ms,
        due_at,
        trigger_due_at_ms,
        completed_count,
        next_count,
        last_completed_by,
        last_completed_at,
        schedule_summary: format_recurring_schedule_summary(&task.schedule),
        schedule_mode: task.schedule_mode.clone(),
        rotation_mode: task.rotation_mode.clone(),
        rotate_after: task.rotate_after,
    }
}

#[must_use]
pub fn serialize_recurring_schedule(schedule: &Schedule) -> Value {
    if let Some(minutes) = schedule.every_minutes {
        return serde_json::json!({ "every_minutes": minutes });
    }
    let cron = schedule
        .cron
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("0 9 * * 1,4");
    let zone = schedule
        .time_zone
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("UTC");
    serde_json::json!({
        "cron": cron,
        "time_zone": zone,
    })
}

#[must_use]
pub fn format_recurring_history(completions: &[RecurringCompletionRecord]) -> Value {
    let start = completions.len().saturating_sub(MAX_MEMBERS);
    Value::Array(
        completions[start..]
            .iter()
            .map(|entry| {
                serde_json::json!({
                    "id": entry.id,
                    "count": entry.count,
                    "completed_by": entry.completed_by,
                    "completed_at": entry.completed_at,
                    "scheduled_for": entry.scheduled_for.clone().unwrap_or_default(),
                    "conflict_count": entry.conflict_count,
                })
            })
            .collect(),
    )
}

#[must_use]
pub fn recurring_task_crdt_field(field: &str) -> Option<&'static str> {
    match field {
        "title" => Some("title"),
        "schedule" => Some("schedule"),
        "schedule_mode" => Some("scheduleMode"),
        "rotation_mode" => Some("rotationMode"),
        "pool_mode" => Some("poolMode"),
        "assignees" => Some("assignees"),
        "rotate_after" => Some("rotateAfter"),
        _ => None,
    }
}

fn validate_recurring_title(value: &Value) -> Result<String, String> {
    let Some(raw) = value.as_str() else {
        return Err("task 'title' must be text".to_owned());
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("task 'title' cannot be blank".to_owned());
    }
    if trimmed.chars().count() > MAX_RECURRING_TITLE_CHARS {
        return Err(format!(
            "task 'title' cannot exceed {MAX_RECURRING_TITLE_CHARS} characters"
        ));
    }
    Ok(trimmed.to_owned())
}

fn validate_recurring_schedule_value(value: &Value) -> Result<Value, String> {
    let schedule = match value {
        Value::String(raw) => {
            let cron = raw.trim();
            if cron.is_empty() {
                return Err("task 'schedule' cron cannot be blank".to_owned());
            }
            Schedule {
                cron: Some(cron.to_owned()),
                time_zone: Some("UTC".to_owned()),
                ..Schedule::default()
            }
        }
        Value::Object(map) => {
            for key in map.keys() {
                if !matches!(key.as_str(), "every_minutes" | "cron" | "time_zone") {
                    return Err(format!(
                        "task 'schedule' has no field '{key}' (use every_minutes or cron + time_zone)"
                    ));
                }
            }
            if let Some(raw_minutes) = map.get("every_minutes") {
                if map.contains_key("cron") || map.contains_key("time_zone") {
                    return Err(
                        "task 'schedule' cannot combine every_minutes with cron or time_zone"
                            .to_owned(),
                    );
                }
                let minutes = raw_minutes
                    .as_u64()
                    .and_then(|n| u32::try_from(n).ok())
                    .filter(|n| (1..=MAX_SCHEDULE_MINUTES).contains(n))
                    .ok_or_else(|| {
                        format!(
                            "task 'schedule.every_minutes' must be a whole number from 1 to {MAX_SCHEDULE_MINUTES}"
                        )
                    })?;
                Schedule::every(minutes)
            } else if let Some(raw_cron) = map.get("cron") {
                let cron = raw_cron
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| "task 'schedule.cron' must be non-empty text".to_owned())?;
                let zone = match map.get("time_zone") {
                    None | Some(Value::Null) => "UTC",
                    Some(Value::String(z)) => {
                        let trimmed = z.trim();
                        if trimmed.is_empty() { "UTC" } else { trimmed }
                    }
                    Some(_) => {
                        return Err("task 'schedule.time_zone' must be text".to_owned());
                    }
                };
                Schedule {
                    cron: Some(cron.to_owned()),
                    time_zone: Some(zone.to_owned()),
                    ..Schedule::default()
                }
            } else {
                return Err("task 'schedule' needs either 'every_minutes' or 'cron'".to_owned());
            }
        }
        _ => {
            return Err(
                "task 'schedule' must be a cron string or object ({ every_minutes } or { cron, time_zone? })"
                    .to_owned(),
            );
        }
    };
    schedule
        .rule()
        .map_err(|err| format!("invalid task schedule: {err}"))?;
    Ok(serialize_recurring_schedule(&schedule))
}

fn validate_recurring_schedule_mode(value: &Value) -> Result<String, String> {
    match value.as_str().map(str::trim) {
        Some("fixed") => Ok("fixed".to_owned()),
        Some("after_completion") => Ok("after_completion".to_owned()),
        _ => Err("task 'schedule_mode' must be 'fixed' or 'after_completion'".to_owned()),
    }
}

fn validate_recurring_rotation_mode(value: &Value) -> Result<String, String> {
    match value.as_str().map(str::trim) {
        Some("unassigned") => Ok("unassigned".to_owned()),
        Some("rotate") => Ok("rotate".to_owned()),
        Some("random") => Ok("random".to_owned()),
        _ => Err("task 'rotation_mode' must be 'unassigned', 'rotate', or 'random'".to_owned()),
    }
}

fn validate_recurring_pool_mode(value: &Value) -> Result<String, String> {
    match value.as_str().map(str::trim) {
        Some("include") => Ok("include".to_owned()),
        Some("exclude") => Ok("exclude".to_owned()),
        _ => Err("task 'pool_mode' must be 'include' or 'exclude'".to_owned()),
    }
}

fn validate_recurring_rotate_after(value: &Value) -> Result<u64, String> {
    let raw = value
        .as_u64()
        .or_else(|| value.as_i64().and_then(|n| u64::try_from(n).ok()))
        .ok_or_else(|| {
            format!("task 'rotate_after' must be a whole number from 1 to {MAX_ROTATE_AFTER}")
        })?;
    if !(1..=MAX_ROTATE_AFTER).contains(&raw) {
        return Err(format!(
            "task 'rotate_after' must be between 1 and {MAX_ROTATE_AFTER}"
        ));
    }
    Ok(raw)
}

fn validate_recurring_user_id(value: &Value) -> Result<String, String> {
    let Some(raw) = value.as_str() else {
        return Err("task assignee must be a user id".to_owned());
    };
    normalize_uuid(raw).ok_or_else(|| format!("'{raw}' is not a valid user id"))
}

fn validate_recurring_assignees(value: &Value) -> Result<Vec<String>, String> {
    let items = match value {
        Value::Array(items) => items.as_slice(),
        Value::Null => &[],
        _ => return Err("task 'assignees' must be a list of user ids".to_owned()),
    };
    if items.len() > MAX_RECURRING_ASSIGNEES {
        return Err(format!(
            "task 'assignees' cannot hold more than {MAX_RECURRING_ASSIGNEES} users"
        ));
    }
    let mut seen = BTreeSet::new();
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        let uid = validate_recurring_user_id(item)?;
        if seen.insert(uid.clone()) {
            out.push(uid);
        }
    }
    Ok(out)
}

pub fn validate_recurring_task_field_write(
    field: &str,
    value: &Value,
    current: Option<&Value>,
    append: bool,
) -> Result<(&'static str, Value), String> {
    if !RECURRING_TASK_WRITABLE_FIELDS.contains(&field) {
        return Err(format!("'{field}' is read-only and cannot be written"));
    }
    if append && field != "assignees" {
        return Err(format!("'{field}' is set, not added to"));
    }
    match field {
        "title" => Ok(("title", Value::String(validate_recurring_title(value)?))),
        "schedule" => Ok(("schedule", validate_recurring_schedule_value(value)?)),
        "schedule_mode" => Ok((
            "scheduleMode",
            Value::String(validate_recurring_schedule_mode(value)?),
        )),
        "rotation_mode" => Ok((
            "rotationMode",
            Value::String(validate_recurring_rotation_mode(value)?),
        )),
        "pool_mode" => Ok((
            "poolMode",
            Value::String(validate_recurring_pool_mode(value)?),
        )),
        "rotate_after" => Ok((
            "rotateAfter",
            Value::from(validate_recurring_rotate_after(value)?),
        )),
        "assignees" => {
            if append {
                let mut list = match current {
                    Some(Value::Array(existing)) => existing
                        .iter()
                        .filter_map(Value::as_str)
                        .filter_map(normalize_uuid)
                        .collect::<Vec<_>>(),
                    _ => Vec::new(),
                };
                let uid = validate_recurring_user_id(value)?;
                if !list.contains(&uid) {
                    if list.len() >= MAX_RECURRING_ASSIGNEES {
                        return Err(format!(
                            "task 'assignees' cannot hold more than {MAX_RECURRING_ASSIGNEES} users"
                        ));
                    }
                    list.push(uid);
                }
                Ok((
                    "assignees",
                    Value::Array(list.into_iter().map(Value::String).collect()),
                ))
            } else {
                let list = validate_recurring_assignees(value)?;
                Ok((
                    "assignees",
                    Value::Array(list.into_iter().map(Value::String).collect()),
                ))
            }
        }
        _ => Err(format!("'{field}' is read-only and cannot be written")),
    }
}

pub fn validate_recurring_task_append(value: &Value) -> Result<Value, String> {
    let default_schedule = serde_json::json!({ "every_minutes": 1_440 });
    match value {
        Value::String(_) => {
            let title = validate_recurring_title(value)?;
            Ok(serde_json::json!({
                "title": title,
                "schedule": default_schedule,
                "scheduleMode": "fixed",
                "rotationMode": "unassigned",
                "poolMode": "include",
                "assignees": [],
                "rotateAfter": 1,
            }))
        }
        Value::Object(map) => {
            let mut title: Option<String> = None;
            let mut schedule: Option<Value> = None;
            let mut schedule_mode: Option<String> = None;
            let mut rotation_mode: Option<String> = None;
            let mut pool_mode: Option<String> = None;
            let mut assignees: Option<Vec<String>> = None;
            let mut rotate_after: Option<u64> = None;
            for (key, field_val) in map {
                match key.as_str() {
                    "title" => title = Some(validate_recurring_title(field_val)?),
                    "schedule" => {
                        if !field_val.is_null() {
                            schedule = Some(validate_recurring_schedule_value(field_val)?);
                        }
                    }
                    "schedule_mode" | "scheduleMode" => {
                        if !field_val.is_null() {
                            schedule_mode = Some(validate_recurring_schedule_mode(field_val)?);
                        }
                    }
                    "rotation_mode" | "rotationMode" => {
                        if !field_val.is_null() {
                            rotation_mode = Some(validate_recurring_rotation_mode(field_val)?);
                        }
                    }
                    "pool_mode" | "poolMode" => {
                        if !field_val.is_null() {
                            pool_mode = Some(validate_recurring_pool_mode(field_val)?);
                        }
                    }
                    "assignees" => {
                        if !field_val.is_null() {
                            assignees = Some(validate_recurring_assignees(field_val)?);
                        }
                    }
                    "rotate_after" | "rotateAfter" => {
                        if !field_val.is_null() {
                            rotate_after = Some(validate_recurring_rotate_after(field_val)?);
                        }
                    }
                    other => {
                        return Err(format!(
                            "a recurring task write has no field '{other}' (expected title and optional schedule, schedule_mode, rotation_mode, pool_mode, assignees, rotate_after)"
                        ));
                    }
                }
            }
            let Some(title) = title else {
                return Err("a recurring task write requires a 'title' text field".to_owned());
            };
            let assignees = assignees.unwrap_or_default();
            let rotation_mode = rotation_mode.unwrap_or_else(|| {
                if assignees.is_empty() {
                    "unassigned".to_owned()
                } else {
                    "rotate".to_owned()
                }
            });
            Ok(serde_json::json!({
                "title": title,
                "schedule": schedule.unwrap_or(default_schedule),
                "scheduleMode": schedule_mode.unwrap_or_else(|| "fixed".to_owned()),
                "rotationMode": rotation_mode,
                "poolMode": pool_mode.unwrap_or_else(|| "include".to_owned()),
                "assignees": assignees,
                "rotateAfter": rotate_after.unwrap_or(1),
            }))
        }
        _ => Err(
            "adding a recurring task needs a title text or object ({ title, schedule?, schedule_mode?, rotation_mode?, pool_mode?, assignees?, rotate_after? })"
                .to_owned(),
        ),
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn resolves_fww_earliest_timestamp_and_moves_non_scheduled_pool_completer_to_back() {
        let task_block = json!({
            "id": "t-1",
            "type": "recurring_task",
            "title": "Clean cat bowl",
            "schedule": { "every_minutes": 4320 },
            "scheduleMode": "after_completion",
            "rotationMode": "rotate",
            "poolMode": "include",
            "assignees": ["alice", "bob", "carol"],
            "rotateAfter": 1,
            "rotationSeed": 7,
            "createdAt": "2026-12-01T09:00:00.000Z"
        });
        let completions = vec![
            json!({
                "id": "c-late",
                "type": "recurring_completion",
                "count": 1,
                "completedBy": "alice",
                "completedAt": "2026-12-02T09:05:00.000Z"
            }),
            json!({
                "id": "c-early",
                "type": "recurring_completion",
                "count": 1,
                "completedBy": "bob",
                "completedAt": "2026-12-02T09:01:00.000Z"
            }),
        ];
        let task = parse_recurring_task_block(&task_block, "r-1", &completions).unwrap();
        assert_eq!(task.completions.len(), 1);
        assert_eq!(task.completions[0].completed_by, "bob");
        assert_eq!(task.completions[0].conflict_count, 1);

        let writers = vec!["alice".to_owned(), "bob".to_owned(), "carol".to_owned()];
        let early_ms = chrono::DateTime::parse_from_rfc3339("2026-12-02T09:01:00.000Z")
            .unwrap()
            .timestamp_millis();
        let eval = evaluate_recurring_task(&task, early_ms + 60_000, Some(&writers));
        assert_eq!(eval.status, "done");
        assert_eq!(eval.completed_count, 1);
        assert_eq!(eval.last_completed_by.as_deref(), Some("bob"));
        assert_eq!(eval.assignee.as_deref(), Some("alice"));
        assert_eq!(eval.next_assignee.as_deref(), Some("carol"));
        assert_eq!(eval.due_at_ms, Some(early_ms + 3 * 86_400_000));
    }

    #[test]
    fn empty_pool_and_exclude_pool_respect_document_writers() {
        let writers = vec!["alice".to_owned(), "bob".to_owned(), "carol".to_owned()];
        let exclude_task = json!({
            "id": "t-2",
            "type": "recurring_task",
            "title": "Clean water fountain",
            "schedule": { "every_minutes": 10080 },
            "scheduleMode": "fixed",
            "rotationMode": "rotate",
            "poolMode": "exclude",
            "assignees": ["bob"],
            "rotateAfter": 2,
            "rotationSeed": 11,
            "createdAt": "2026-12-01T09:00:00.000Z"
        });
        let task = parse_recurring_task_block(&exclude_task, "r-1", &[]).unwrap();
        let eval = evaluate_recurring_task(
            &task,
            chrono::DateTime::parse_from_rfc3339("2026-12-02T09:00:00.000Z")
                .unwrap()
                .timestamp_millis(),
            Some(&writers),
        );
        assert_eq!(eval.status, "upcoming");
        assert_eq!(eval.assignee.as_deref(), Some("alice"));
        assert_eq!(eval.next_assignee.as_deref(), Some("alice"));
    }

    #[test]
    fn extreme_counts_and_timestamps_do_not_panic_or_overflow() {
        let meta = RecurringTaskIndexMetadata {
            title: "T".to_owned(),
            schedule_summary: "Every hour".to_owned(),
            schedule_mode: "fixed".to_owned(),
            rotation_mode: "rotate".to_owned(),
            pool_mode: "include".to_owned(),
            assignees: vec!["u1".to_owned()],
            assignee_groups: vec![],
            rotate_after: 1,
            rotation_seed: 0,
            completed_count: u64::MAX,
            due_at_ms: Some(1_000_000),
            actor_ids: vec![],
            actor_order: vec![],
            last_completion_id: None,
            last_completed_by: None,
            next_assignee: None,
            next_assignee_count: None,
        };
        let eval1 = evaluate_indexed_recurring_task("t1", "b1", 1_000_000, &meta, 2_000_000, None);
        assert_eq!(eval1.next_count, u64::MAX);
        assert_eq!(eval1.status, "overdue");

        let meta2 = RecurringTaskIndexMetadata {
            completed_count: 0,
            due_at_ms: Some(i64::MIN),
            ..meta
        };
        let eval2 = evaluate_indexed_recurring_task("t1", "b1", i64::MIN, &meta2, 1_000, None);
        assert_eq!(eval2.status, "overdue");

        let rec = RecurringTaskRecord {
            id: "r1".to_owned(),
            block_id: "b1".to_owned(),
            title: "T".to_owned(),
            schedule: Schedule::every(60),
            schedule_mode: "fixed".to_owned(),
            rotation_mode: "none".to_owned(),
            pool_mode: "include".to_owned(),
            assignees: vec!["u1".to_owned()],
            assignee_groups: vec![],
            rotate_after: 1,
            rotation_seed: 0,
            created_at: "2026-01-01T00:00:00Z".to_owned(),
            created_at_ms: i64::MIN,
            next_due_at: None,
            next_due_at_ms: None,
            next_due_count: None,
            next_assignee: None,
            next_assignee_count: None,
            completions: vec![],
        };
        let eval3 = evaluate_recurring_task(&rec, i64::MAX, None);
        assert_eq!(eval3.status, "overdue");
    }

    #[test]
    fn after_completion_starts_upcoming_and_custom_next_due_applies_and_reanchors() {
        let created_ms = chrono::DateTime::parse_from_rfc3339("2026-12-01T09:00:00.000Z")
            .unwrap()
            .timestamp_millis();
        let two_weeks_ms = 14 * 86_400_000_i64;
        let after_comp_json = json!({
            "id": "t-biweekly-ac",
            "type": "recurring_task",
            "title": "Replace filter",
            "schedule": { "every_minutes": 20_160 },
            "scheduleMode": "after_completion",
            "rotationMode": "unassigned",
            "assignees": [],
            "createdAt": "2026-12-01T09:00:00.000Z"
        });
        let task = parse_recurring_task_block(&after_comp_json, "r-1", &[]).unwrap();
        let on_create = evaluate_recurring_task(&task, created_ms, None);
        assert_eq!(on_create.status, "upcoming");
        assert_eq!(on_create.due_at_ms, Some(created_ms + two_weeks_ms));
        assert_eq!(on_create.trigger_due_at_ms, Some(created_ms + two_weeks_ms));

        let overdue =
            evaluate_recurring_task(&task, created_ms + two_weeks_ms + 3 * 86_400_000, None);
        assert_eq!(overdue.status, "overdue");
        assert_eq!(overdue.due_at_ms, Some(created_ms + two_weeks_ms));

        let custom_due_iso = "2026-12-05T14:00:00.000Z";
        let custom_due_ms = chrono::DateTime::parse_from_rfc3339(custom_due_iso)
            .unwrap()
            .timestamp_millis();
        let fixed_custom_json = json!({
            "id": "t-fixed-custom",
            "type": "recurring_task",
            "title": "Wash sheets",
            "schedule": { "every_minutes": 20_160 },
            "scheduleMode": "fixed",
            "rotationMode": "unassigned",
            "assignees": [],
            "createdAt": "2026-12-01T09:00:00.000Z",
            "nextDueAt": custom_due_iso,
            "nextDueCount": 1
        });
        let fixed_task = parse_recurring_task_block(&fixed_custom_json, "r-1", &[]).unwrap();
        let before_first = evaluate_recurring_task(&fixed_task, created_ms + 86_400_000, None);
        assert_eq!(before_first.status, "upcoming");
        assert_eq!(before_first.due_at_ms, Some(custom_due_ms));

        let comp_1 = vec![json!({
            "id": "c-1",
            "type": "recurring_completion",
            "count": 1,
            "completedBy": "alice",
            "completedAt": "2026-12-05T14:10:00.000Z",
            "scheduledFor": custom_due_iso
        })];
        let after_first_task =
            parse_recurring_task_block(&fixed_custom_json, "r-1", &comp_1).unwrap();
        let after_first =
            evaluate_recurring_task(&after_first_task, custom_due_ms + 3_600_000, None);
        assert_eq!(after_first.status, "done");
        assert_eq!(after_first.due_at_ms, Some(custom_due_ms + two_weeks_ms));

        let edited_for_second_json = json!({
            "id": "t-fixed-custom",
            "type": "recurring_task",
            "title": "Wash sheets",
            "schedule": { "every_minutes": 20_160 },
            "scheduleMode": "after_completion",
            "rotationMode": "unassigned",
            "assignees": [],
            "createdAt": "2026-12-01T09:00:00.000Z",
            "nextDueAt": "2026-12-10T10:00:00.000Z",
            "nextDueCount": 2
        });
        let edited_task =
            parse_recurring_task_block(&edited_for_second_json, "r-1", &comp_1).unwrap();
        let edited_due_ms = chrono::DateTime::parse_from_rfc3339("2026-12-10T10:00:00.000Z")
            .unwrap()
            .timestamp_millis();
        let eval_edited = evaluate_recurring_task(&edited_task, custom_due_ms + 3_600_000, None);
        assert_eq!(eval_edited.status, "done");
        assert_eq!(eval_edited.due_at_ms, Some(edited_due_ms));
    }

    #[test]
    fn malformed_created_at_and_invalid_schedules_are_rejected() {
        for bad in [
            json!({
                "id": "t-bad-date",
                "type": "recurring_task",
                "title": "Bad date",
                "schedule": { "every_minutes": 60 },
                "createdAt": "not-rfc3339"
            }),
            json!({
                "id": "t-no-date",
                "type": "recurring_task",
                "title": "No date",
                "schedule": { "every_minutes": 60 }
            }),
            json!({
                "id": "t-zero",
                "type": "recurring_task",
                "title": "Zero interval",
                "schedule": { "every_minutes": 0 },
                "createdAt": "2026-12-01T09:00:00Z"
            }),
            json!({
                "id": "t-neg",
                "type": "recurring_task",
                "title": "Negative interval",
                "schedule": { "every_minutes": -5 },
                "createdAt": "2026-12-01T09:00:00Z"
            }),
            json!({
                "id": "t-bad-cron",
                "type": "recurring_task",
                "title": "Bad cron",
                "schedule": { "cron": "0 0 31 2 *", "time_zone": "UTC" },
                "createdAt": "2026-12-01T09:00:00Z"
            }),
            json!({
                "id": "t-bad-tz",
                "type": "recurring_task",
                "title": "Bad tz",
                "schedule": { "cron": "0 9 * * *", "time_zone": "Mars/Olympus" },
                "createdAt": "2026-12-01T09:00:00Z"
            }),
            json!({
                "id": "t-mixed",
                "type": "recurring_task",
                "title": "Mixed",
                "schedule": { "every_minutes": 60, "cron": "0 9 * * *" },
                "createdAt": "2026-12-01T09:00:00Z"
            }),
        ] {
            assert!(
                parse_recurring_task_block(&bad, "r-1", &[]).is_none(),
                "{bad}"
            );
        }

        let null_cron_every = json!({
            "id": "t-every-nulls",
            "type": "recurring_task",
            "title": "Every with nulls",
            "schedule": { "every_minutes": 60, "cron": null, "time_zone": null },
            "createdAt": "2026-12-01T09:00:00Z"
        });
        assert_eq!(
            parse_recurring_task_block(&null_cron_every, "r-1", &[])
                .expect("explicit null optional keys must be ignored")
                .schedule,
            Schedule::every(60)
        );
        let null_every_cron = json!({
            "id": "t-cron-nulls",
            "type": "recurring_task",
            "title": "Cron with nulls",
            "schedule": { "every_minutes": null, "cron": "0 9 * * 1", "time_zone": null },
            "createdAt": "2026-12-01T09:00:00Z"
        });
        let parsed = parse_recurring_task_block(&null_every_cron, "r-1", &[])
            .expect("explicit null every_minutes must fall through to cron");
        assert_eq!(parsed.schedule.cron.as_deref(), Some("0 9 * * 1"));
        assert_eq!(parsed.schedule.time_zone.as_deref(), Some("UTC"));
    }

    #[test]
    fn resolves_group_targets_across_unassigned_rotate_and_exclude_pools() {
        let mut group_members = BTreeMap::new();
        group_members.insert("admin".to_owned(), vec!["alice".to_owned()]);
        group_members.insert(
            "member".to_owned(),
            vec!["alice".to_owned(), "bob".to_owned(), "carol".to_owned()],
        );
        group_members.insert("ops".to_owned(), vec!["carol".to_owned()]);
        let writers = vec!["alice".to_owned(), "bob".to_owned()];
        let now_ms = chrono::DateTime::parse_from_rfc3339("2026-12-02T09:00:00.000Z")
            .unwrap()
            .timestamp_millis();

        let admin_unassigned = parse_recurring_task_block(
            &json!({
                "id": "t-admin-shared",
                "type": "recurring_task",
                "title": "Rotate keys",
                "schedule": { "every_minutes": 1440 },
                "scheduleMode": "fixed",
                "rotationMode": "unassigned",
                "assignees": [],
                "assigneeGroups": [" Admin ", "admin"],
                "createdAt": "2026-12-01T09:00:00.000Z"
            }),
            "r-1",
            &[],
        )
        .unwrap();
        assert_eq!(admin_unassigned.assignee_groups, vec!["admin"]);
        let eval_shared = evaluate_recurring_task_with_groups(
            &admin_unassigned,
            now_ms,
            Some(&writers),
            Some(&group_members),
        );
        assert_eq!(eval_shared.assignee, None);
        assert_eq!(eval_shared.eligible_assignees, vec!["alice"]);
        assert!(recurring_eval_targets_user(&eval_shared, "alice", true));
        assert!(!recurring_eval_targets_user(&eval_shared, "bob", true));
        assert!(!recurring_eval_targets_user(&eval_shared, "alice", false));

        let member_rotate = parse_recurring_task_block(
            &json!({
                "id": "t-member-rotate",
                "type": "recurring_task",
                "title": "Water plants",
                "schedule": { "every_minutes": 1440 },
                "scheduleMode": "fixed",
                "rotationMode": "rotate",
                "poolMode": "include",
                "assignees": [],
                "assigneeGroups": ["member"],
                "createdAt": "2026-12-01T09:00:00.000Z"
            }),
            "r-1",
            &[],
        )
        .unwrap();
        let eval_member = evaluate_recurring_task_with_groups(
            &member_rotate,
            now_ms,
            Some(&writers),
            Some(&group_members),
        );
        assert_eq!(eval_member.eligible_assignees, vec!["alice", "bob"]);
        assert_eq!(eval_member.assignee.as_deref(), Some("alice"));
        assert_eq!(eval_member.next_assignee.as_deref(), Some("bob"));

        let exclude_admin = parse_recurring_task_block(
            &json!({
                "id": "t-exclude-admin",
                "type": "recurring_task",
                "title": "Empty trash",
                "schedule": { "every_minutes": 1440 },
                "scheduleMode": "fixed",
                "rotationMode": "rotate",
                "poolMode": "exclude",
                "assignees": [],
                "assigneeGroups": ["admin"],
                "createdAt": "2026-12-01T09:00:00.000Z"
            }),
            "r-1",
            &[],
        )
        .unwrap();
        let eval_exclude = evaluate_recurring_task_with_groups(
            &exclude_admin,
            now_ms,
            Some(&writers),
            Some(&group_members),
        );
        assert_eq!(eval_exclude.eligible_assignees, vec!["bob"]);
        assert_eq!(eval_exclude.assignee.as_deref(), Some("bob"));

        let no_writer_group = parse_recurring_task_block(
            &json!({
                "id": "t-ops-only",
                "type": "recurring_task",
                "title": "Deploy",
                "schedule": { "every_minutes": 1440 },
                "scheduleMode": "fixed",
                "rotationMode": "rotate",
                "poolMode": "include",
                "assignees": [],
                "assigneeGroups": ["ops"],
                "createdAt": "2026-12-01T09:00:00.000Z"
            }),
            "r-1",
            &[],
        )
        .unwrap();
        let eval_empty = evaluate_recurring_task_with_groups(
            &no_writer_group,
            now_ms,
            Some(&writers),
            Some(&group_members),
        );
        assert!(eval_empty.eligible_assignees.is_empty());
        assert_eq!(eval_empty.assignee, None);
    }

    #[test]
    fn mid_streak_takeover_resets_counter_to_taker_and_moves_interrupted_to_back() {
        let pool = vec!["alice".to_owned(), "bob".to_owned(), "carol".to_owned()];

        let after_bob_mid_streak = resolve_task_assignee(
            "t-takeover",
            "rotate",
            "include",
            &pool,
            &[],
            2,
            7,
            2,
            ["alice", "bob"].into_iter(),
            Some(&pool),
            None,
        );
        assert_eq!(
            after_bob_mid_streak.current_assignee.as_deref(),
            Some("bob")
        );
        assert_eq!(after_bob_mid_streak.next_assignee.as_deref(), Some("carol"));
        assert_eq!(after_bob_mid_streak.turn_index, 2);
        assert_eq!(after_bob_mid_streak.turn_total, 2);
        assert_eq!(
            after_bob_mid_streak.eligible_assignees,
            vec!["bob", "carol", "alice"]
        );

        let after_bob_finishes = resolve_task_assignee(
            "t-takeover",
            "rotate",
            "include",
            &pool,
            &[],
            2,
            7,
            3,
            ["alice", "bob", "bob"].into_iter(),
            Some(&pool),
            None,
        );
        assert_eq!(
            after_bob_finishes.current_assignee.as_deref(),
            Some("carol")
        );
        assert_eq!(after_bob_finishes.next_assignee.as_deref(), Some("carol"));
        assert_eq!(after_bob_finishes.turn_index, 1);
        assert_eq!(after_bob_finishes.turn_total, 2);
        assert_eq!(
            after_bob_finishes.eligible_assignees,
            vec!["carol", "alice", "bob"]
        );

        let after_chained_takeover = resolve_task_assignee(
            "t-takeover",
            "rotate",
            "include",
            &pool,
            &[],
            3,
            7,
            3,
            ["alice", "bob", "carol"].into_iter(),
            Some(&pool),
            None,
        );
        assert_eq!(
            after_chained_takeover.current_assignee.as_deref(),
            Some("carol")
        );
        assert_eq!(
            after_chained_takeover.next_assignee.as_deref(),
            Some("carol")
        );
        assert_eq!(after_chained_takeover.turn_index, 2);
        assert_eq!(after_chained_takeover.turn_total, 3);
        assert_eq!(
            after_chained_takeover.eligible_assignees,
            vec!["carol", "alice", "bob"]
        );

        let before_streak_started = resolve_task_assignee(
            "t-takeover",
            "rotate",
            "include",
            &pool,
            &[],
            2,
            7,
            1,
            ["bob"].into_iter(),
            Some(&pool),
            None,
        );
        assert_eq!(
            before_streak_started.current_assignee.as_deref(),
            Some("bob")
        );
        assert_eq!(
            before_streak_started.next_assignee.as_deref(),
            Some("alice")
        );
        assert_eq!(before_streak_started.turn_index, 2);
        assert_eq!(
            before_streak_started.eligible_assignees,
            vec!["bob", "alice", "carol"]
        );

        let two_person = vec!["alice".to_owned(), "bob".to_owned()];
        let two_person_takeover = resolve_task_assignee(
            "t-two",
            "rotate",
            "include",
            &two_person,
            &[],
            3,
            7,
            1,
            ["bob"].into_iter(),
            Some(&two_person),
            None,
        );
        assert_eq!(two_person_takeover.current_assignee.as_deref(), Some("bob"));
        assert_eq!(two_person_takeover.next_assignee.as_deref(), Some("bob"));
        assert_eq!(two_person_takeover.turn_index, 2);
        assert_eq!(two_person_takeover.eligible_assignees, vec!["bob", "alice"]);

        let two_person_mid = resolve_task_assignee(
            "t-two",
            "rotate",
            "include",
            &two_person,
            &[],
            2,
            7,
            2,
            ["alice", "bob"].into_iter(),
            Some(&two_person),
            None,
        );
        assert_eq!(two_person_mid.current_assignee.as_deref(), Some("bob"));
        assert_eq!(two_person_mid.next_assignee.as_deref(), Some("alice"));
        assert_eq!(two_person_mid.turn_index, 2);
        assert_eq!(two_person_mid.eligible_assignees, vec!["bob", "alice"]);
    }

    #[test]
    fn non_pool_completers_do_not_advance_streak_or_reorder_rotation_queue() {
        let pool = vec!["alice".to_owned(), "bob".to_owned(), "carol".to_owned()];

        let outsider_before_turn = resolve_task_assignee(
            "t-outsider",
            "rotate",
            "include",
            &pool,
            &[],
            2,
            7,
            2,
            ["dave", "eve"].into_iter(),
            Some(&pool),
            None,
        );
        assert_eq!(
            outsider_before_turn.current_assignee.as_deref(),
            Some("alice")
        );
        assert_eq!(outsider_before_turn.next_assignee.as_deref(), Some("alice"));
        assert_eq!(outsider_before_turn.turn_index, 1);
        assert_eq!(outsider_before_turn.eligible_assignees, pool);

        let outsider_mid_streak = resolve_task_assignee(
            "t-outsider",
            "rotate",
            "include",
            &pool,
            &[],
            2,
            7,
            2,
            ["alice", "dave"].into_iter(),
            Some(&pool),
            None,
        );
        assert_eq!(
            outsider_mid_streak.current_assignee.as_deref(),
            Some("alice")
        );
        assert_eq!(outsider_mid_streak.next_assignee.as_deref(), Some("bob"));
        assert_eq!(outsider_mid_streak.turn_index, 2);
        assert_eq!(outsider_mid_streak.eligible_assignees, pool);

        let writers_after_removal = vec!["alice".to_owned(), "carol".to_owned()];
        let removed_member_history = resolve_task_assignee(
            "t-outsider",
            "rotate",
            "include",
            &pool,
            &[],
            2,
            7,
            2,
            ["alice", "bob"].into_iter(),
            Some(&writers_after_removal),
            None,
        );
        assert_eq!(
            removed_member_history.current_assignee.as_deref(),
            Some("alice")
        );
        assert_eq!(
            removed_member_history.next_assignee.as_deref(),
            Some("carol")
        );
        assert_eq!(removed_member_history.turn_index, 2);
        assert_eq!(removed_member_history.ineligible_assignees, vec!["bob"]);
    }

    #[test]
    fn random_pool_combined_targets_single_member_and_unknown_writers() {
        let pool = vec!["alice".to_owned(), "bob".to_owned(), "carol".to_owned()];
        let slot0_a = resolve_task_assignee(
            "t-rand",
            "random",
            "include",
            &pool,
            &[],
            2,
            777,
            0,
            std::iter::empty(),
            Some(&pool),
            None,
        );
        let slot0_b = resolve_task_assignee(
            "t-rand",
            "random",
            "include",
            &pool,
            &[],
            2,
            777,
            1,
            std::iter::empty(),
            Some(&pool),
            None,
        );
        let slot1 = resolve_task_assignee(
            "t-rand",
            "random",
            "include",
            &pool,
            &[],
            2,
            777,
            2,
            std::iter::empty(),
            Some(&pool),
            None,
        );
        assert_eq!(slot0_a.current_assignee, slot0_b.current_assignee);
        assert_eq!(slot0_a.turn_index, 1);
        assert_eq!(slot0_b.turn_index, 2);
        assert_eq!(slot0_b.next_assignee, slot1.current_assignee);
        assert_eq!(slot1.turn_index, 1);

        let users = vec![
            RecurringGroupUser {
                id: "alice".to_owned(),
                groups: vec!["admin".to_owned()],
                deleted_at: None,
            },
            RecurringGroupUser {
                id: "bob".to_owned(),
                groups: vec!["ops".to_owned()],
                deleted_at: None,
            },
            RecurringGroupUser {
                id: "carol".to_owned(),
                groups: vec!["ops".to_owned()],
                deleted_at: None,
            },
            RecurringGroupUser {
                id: "dave".to_owned(),
                groups: vec!["admin".to_owned()],
                deleted_at: Some("2026-12-01T00:00:00Z".to_owned()),
            },
        ];
        let groups = group_members_from_users(&users);
        let writers = vec!["alice".to_owned(), "bob".to_owned(), "carol".to_owned()];

        let combined_include = resolve_eligible_assignees(
            "rotate",
            "include",
            &["carol".to_owned()],
            &["admin".to_owned(), "ops".to_owned()],
            Some(&writers),
            Some(&groups),
        );
        assert_eq!(combined_include.eligible, vec!["carol", "alice", "bob"]);
        assert!(combined_include.ineligible.is_empty());

        let combined_exclude = resolve_eligible_assignees(
            "rotate",
            "exclude",
            &["bob".to_owned()],
            &["admin".to_owned()],
            Some(&writers),
            Some(&groups),
        );
        assert_eq!(combined_exclude.eligible, vec!["carol"]);

        let exclude_unknown_writers = resolve_eligible_assignees(
            "rotate",
            "exclude",
            &["bob".to_owned()],
            &[],
            None,
            Some(&groups),
        );
        assert!(exclude_unknown_writers.eligible.is_empty());

        let single = vec!["alice".to_owned()];
        let single_res = resolve_task_assignee(
            "t-one",
            "rotate",
            "include",
            &single,
            &[],
            3,
            1,
            2,
            ["alice", "alice"].into_iter(),
            Some(&single),
            None,
        );
        assert_eq!(single_res.current_assignee.as_deref(), Some("alice"));
        assert_eq!(single_res.next_assignee.as_deref(), Some("alice"));
        assert_eq!(single_res.turn_index, 3);
        assert_eq!(single_res.turn_total, 3);
    }

    #[test]
    fn next_assignee_override_applies_across_modes_and_expires_on_completion() {
        let writers = vec!["alice".to_owned(), "bob".to_owned(), "carol".to_owned()];
        let created = "2026-12-01T09:00:00.000Z";
        let now_ms = chrono::DateTime::parse_from_rfc3339("2026-12-01T10:00:00.000Z")
            .unwrap()
            .timestamp_millis();

        let initial_override = json!({
            "id": "t-override-1",
            "type": "recurring_task",
            "title": "Clean bowl",
            "schedule": { "every_minutes": 1440 },
            "scheduleMode": "after_completion",
            "rotationMode": "rotate",
            "assignees": ["alice", "bob", "carol"],
            "rotateAfter": 1,
            "createdAt": created,
            "nextAssignee": "carol",
            "nextAssigneeCount": 1
        });
        let parsed = parse_recurring_task_block(&initial_override, "r-1", &[]).unwrap();
        let eval_first = evaluate_recurring_task(&parsed, now_ms, Some(&writers));
        assert_eq!(eval_first.assignee.as_deref(), Some("carol"));
        assert_eq!(eval_first.next_assignee.as_deref(), Some("alice"));
        assert_eq!(eval_first.eligible_assignees, vec!["carol", "alice", "bob"]);

        let comp_1 = vec![json!({
            "id": "c-1",
            "type": "recurring_completion",
            "count": 1,
            "completedBy": "carol",
            "completedAt": "2026-12-02T09:00:00.000Z"
        })];
        let after_first = parse_recurring_task_block(&initial_override, "r-1", &comp_1).unwrap();
        let eval_after_first = evaluate_recurring_task(&after_first, now_ms, Some(&writers));
        assert_eq!(eval_after_first.assignee.as_deref(), Some("alice"));
        assert_eq!(eval_after_first.next_assignee.as_deref(), Some("bob"));

        let done_override = json!({
            "id": "t-override-2",
            "type": "recurring_task",
            "title": "Clean bowl",
            "schedule": { "every_minutes": 1440 },
            "scheduleMode": "after_completion",
            "rotationMode": "rotate",
            "assignees": ["alice", "bob", "carol"],
            "rotateAfter": 2,
            "createdAt": created,
            "nextAssignee": "carol",
            "nextAssigneeCount": 2
        });
        let comp_alice = vec![json!({
            "id": "c-1",
            "type": "recurring_completion",
            "count": 1,
            "completedBy": "alice",
            "completedAt": "2026-12-01T09:30:00.000Z"
        })];
        let parsed_multi = parse_recurring_task_block(&done_override, "r-1", &comp_alice).unwrap();
        let eval_multi = evaluate_recurring_task(&parsed_multi, now_ms, Some(&writers));
        assert_eq!(eval_multi.status, "done");
        assert_eq!(eval_multi.assignee.as_deref(), Some("carol"));
        assert_eq!(eval_multi.next_assignee.as_deref(), Some("carol"));
        assert_eq!(eval_multi.turn_index, 1);
        assert_eq!(eval_multi.turn_total, 2);

        let comp_two = vec![
            comp_alice[0].clone(),
            json!({
                "id": "c-2",
                "type": "recurring_completion",
                "count": 2,
                "completedBy": "carol",
                "completedAt": "2026-12-02T09:30:00.000Z"
            }),
        ];
        let after_multi = parse_recurring_task_block(&done_override, "r-1", &comp_two).unwrap();
        let eval_after_multi = evaluate_recurring_task(&after_multi, now_ms, Some(&writers));
        assert_eq!(eval_after_multi.assignee.as_deref(), Some("carol"));
        assert_eq!(eval_after_multi.next_assignee.as_deref(), Some("bob"));
        assert_eq!(eval_after_multi.turn_index, 2);
        assert_eq!(eval_after_multi.turn_total, 2);

        let restricted_writers = vec!["alice".to_owned(), "bob".to_owned()];
        let eval_ineligible = evaluate_recurring_task(&parsed, now_ms, Some(&restricted_writers));
        assert_eq!(eval_ineligible.assignee.as_deref(), Some("alice"));

        let random_base = json!({
            "id": "t-override-random",
            "type": "recurring_task",
            "title": "Random chore",
            "schedule": { "every_minutes": 1440 },
            "scheduleMode": "after_completion",
            "rotationMode": "random",
            "assignees": ["alice", "bob", "carol"],
            "rotateAfter": 1,
            "rotationSeed": 99,
            "createdAt": created
        });
        let random_auto = parse_recurring_task_block(&random_base, "r-1", &[]).unwrap();
        let eval_random_auto = evaluate_recurring_task(&random_auto, now_ms, Some(&writers));
        let different_user = writers
            .iter()
            .find(|id| Some(id.as_str()) != eval_random_auto.assignee.as_deref())
            .unwrap()
            .clone();
        let mut random_override_json = random_base;
        random_override_json["nextAssignee"] = json!(different_user);
        random_override_json["nextAssigneeCount"] = json!(1);
        let random_override =
            parse_recurring_task_block(&random_override_json, "r-1", &[]).unwrap();
        let eval_random_override =
            evaluate_recurring_task(&random_override, now_ms, Some(&writers));
        assert_eq!(
            eval_random_override.assignee.as_deref(),
            Some(different_user.as_str())
        );
        assert_eq!(
            eval_random_override.next_assignee,
            eval_random_auto.next_assignee
        );
    }
}
