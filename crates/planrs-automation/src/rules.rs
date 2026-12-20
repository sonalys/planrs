mod check;
mod exec;
mod loop_trace;
mod rewrite;

pub use check::MAX_RULES;
pub(crate) use check::{check_rules, trigger_problem};
pub(crate) use exec::run_rules;
pub use exec::{automation_trigger_subscriptions, plugin_trigger_subscriptions};
pub use rewrite::{labels_of, rewrite_document_id, rewrite_ids};

use std::collections::{BTreeMap, BTreeSet};

use planrs_richtext::expression::{Expression, ValueAt, ValueNode};
use serde::Deserialize as _;
use serde_json::Value;

use crate::dsl::document::{column_name, value_name, values};
use crate::dsl::header::{Event, HeaderContext, Timing, When, check_header};
use crate::dsl::reads::reads_document;
use crate::dsl::{Env, Type};
use crate::model::{
    Automation, Handle, Location, Rule, RuleAction, Slot, Target, Trigger, ValueType,
};
use crate::schedule::Schedule;
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Lookup {
    Found(Handle),
    Unloaded,
    Gone,
}
fn stored_type(stored: &Value) -> (Option<ValueType>, Option<ValueType>) {
    let typed = |key: &str| {
        stored
            .get(key)
            .and_then(|kind| ValueType::deserialize(kind).ok())
    };
    if let Some(kind) = typed("type") {
        return (Some(kind), typed("item_type"));
    }
    let bare = match stored {
        Value::String(_) => Some(ValueType::String),
        Value::Bool(_) => Some(ValueType::Boolean),
        Value::Number(number) if number.is_f64() => Some(ValueType::Float),
        Value::Number(_) => Some(ValueType::Integer),
        Value::Array(_) => Some(ValueType::List),
        Value::Object(_) => Some(ValueType::Dict),
        Value::Null => None,
    };
    (bare, None)
}
#[must_use]
pub fn property_handle(name: &str, document: Option<&str>, stored: &Value) -> Handle {
    let (value_type, item_type) = stored_type(stored);
    Handle::Property {
        name: name.to_owned(),
        document: document.map(str::to_owned),
        block: None,
        value_type,
        item_type,
        path: Vec::new(),
        typed: false,
        source: None,
    }
}
fn entry_fields(block: Option<&str>) -> BTreeMap<String, Slot> {
    [
        ("checked", ValueType::Boolean),
        ("label", ValueType::String),
    ]
    .into_iter()
    .map(|(field, value_type)| {
        (
            field.to_owned(),
            Slot {
                name: field.to_owned(),
                document: None,
                block: block.map(str::to_owned),
                value_type: Some(value_type),
                item_type: None,
                path: Vec::new(),
                typed: false,
            },
        )
    })
    .collect()
}
#[must_use]
pub fn checklist_handle(block: &str) -> Handle {
    Handle::List {
        block: block.to_owned(),
        in_page: true,
        fields: entry_fields(None),
        source: None,
    }
}
#[must_use]
pub fn entry_handle(block: &str) -> Handle {
    Handle::Object {
        fields: entry_fields(Some(block)),
        source: None,
    }
}
#[must_use]
pub fn entry_field_handle(block: &str, field: &str) -> Option<Handle> {
    let slot = entry_fields(Some(block)).remove(field)?;
    Some(Handle::Property {
        name: slot.name,
        document: None,
        block: slot.block,
        value_type: slot.value_type,
        item_type: None,
        path: Vec::new(),
        typed: false,
        source: None,
    })
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TableColumn {
    pub id: String,
    pub name: String,
    pub value_type: ValueType,
    pub item_type: Option<ValueType>,
}
fn table_fields(row: Option<&str>, columns: &[TableColumn]) -> BTreeMap<String, Slot> {
    columns
        .iter()
        .map(|column| {
            (
                column_name(&column.id),
                Slot {
                    name: column.id.clone(),
                    document: None,
                    block: row.map(str::to_owned),
                    value_type: Some(column.value_type),
                    item_type: column.item_type,
                    path: Vec::new(),
                    typed: true,
                },
            )
        })
        .collect()
}
fn table_field_labels(columns: &[TableColumn]) -> serde_json::Map<String, Value> {
    columns
        .iter()
        .map(|column| (column_name(&column.id), Value::String(column.name.clone())))
        .collect()
}
#[must_use]
pub fn table_handle(block: &str, columns: &[TableColumn]) -> Handle {
    let field_labels = table_field_labels(columns);
    let col_ids: serde_json::Map<String, Value> = columns
        .iter()
        .map(|column| (column_name(&column.id), Value::String(column.id.clone())))
        .collect();
    Handle::List {
        block: block.to_owned(),
        in_page: true,
        fields: table_fields(None, columns),
        source: Some(serde_json::json!({
            "kind": "table",
            "label": "Table",
            "fields": field_labels,
            "columns": col_ids,
        })),
    }
}
#[must_use]
pub fn table_row_handle(row: &str, columns: &[TableColumn]) -> Handle {
    Handle::Object {
        fields: table_fields(Some(row), columns),
        source: Some(serde_json::json!({
            "kind": "row",
            "label": "Row",
            "fields": table_field_labels(columns),
        })),
    }
}
fn comment_fields(block: Option<&str>) -> BTreeMap<String, Slot> {
    let slot = |name: &str, value_type: ValueType, item_type: Option<ValueType>| Slot {
        name: name.to_owned(),
        document: None,
        block: block.map(str::to_owned),
        value_type: Some(value_type),
        item_type,
        path: Vec::new(),
        typed: false,
    };
    BTreeMap::from([
        (
            "id".to_owned(),
            slot("_comment_id", ValueType::String, None),
        ),
        ("author".to_owned(), slot("author", ValueType::User, None)),
        ("body".to_owned(), slot("body", ValueType::String, None)),
        (
            "created_at".to_owned(),
            slot("created_at", ValueType::String, None),
        ),
        (
            "edited_at".to_owned(),
            slot("edited_at", ValueType::String, None),
        ),
        (
            "resolved".to_owned(),
            slot("resolved", ValueType::Boolean, None),
        ),
        (
            "reply_to".to_owned(),
            slot("reply_to", ValueType::String, None),
        ),
        (
            "likes".to_owned(),
            slot("likes", ValueType::List, Some(ValueType::User)),
        ),
        (
            "dislikes".to_owned(),
            slot("dislikes", ValueType::List, Some(ValueType::User)),
        ),
        (
            "like_count".to_owned(),
            slot("like_count", ValueType::Integer, None),
        ),
        (
            "dislike_count".to_owned(),
            slot("dislike_count", ValueType::Integer, None),
        ),
        (
            "reactions".to_owned(),
            slot("reactions", ValueType::Dict, None),
        ),
        (
            "reaction_count".to_owned(),
            slot("reaction_count", ValueType::Integer, None),
        ),
    ])
}
#[must_use]
pub fn comments_handle(block: &str, title: Option<&str>) -> Handle {
    let label = title
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("Comments");
    Handle::List {
        block: block.to_owned(),
        in_page: true,
        fields: comment_fields(None),
        source: Some(serde_json::json!({
            "kind": "comments",
            "label": label,
            "block": block,
            "fields": {
                "id": "ID",
                "author": "Author",
                "body": "Body",
                "created_at": "Created at",
                "edited_at": "Edited at",
                "resolved": "Resolved",
                "reply_to": "Reply to",
                "likes": "Likes",
                "dislikes": "Dislikes",
                "like_count": "Like count",
                "dislike_count": "Dislike count",
                "reactions": "Reactions",
                "reaction_count": "Reaction count",
            },
        })),
    }
}
fn poll_fields(block: &str) -> BTreeMap<String, Slot> {
    let slot = |name: &str, value_type: ValueType, item_type: Option<ValueType>| Slot {
        name: name.to_owned(),
        document: None,
        block: Some(block.to_owned()),
        value_type: Some(value_type),
        item_type,
        path: Vec::new(),
        typed: false,
    };
    BTreeMap::from([
        (
            "question".to_owned(),
            slot("question", ValueType::String, None),
        ),
        (
            "multiple".to_owned(),
            slot("multiple", ValueType::Boolean, None),
        ),
        (
            "deadline".to_owned(),
            slot("deadline", ValueType::String, None),
        ),
        (
            "closed".to_owned(),
            slot("closed", ValueType::Boolean, None),
        ),
        (
            "total_votes".to_owned(),
            slot("total_votes", ValueType::Integer, None),
        ),
        (
            "voter_count".to_owned(),
            slot("voter_count", ValueType::Integer, None),
        ),
        (
            "voters".to_owned(),
            slot("voters", ValueType::List, Some(ValueType::User)),
        ),
        (
            "options".to_owned(),
            slot("options", ValueType::List, Some(ValueType::Dict)),
        ),
    ])
}

fn poll_field_display_label(field: &str) -> Option<&'static str> {
    match field {
        "question" => Some("Question"),
        "multiple" => Some("Multiple choice"),
        "deadline" => Some("Deadline"),
        "closed" => Some("Closed"),
        "total_votes" => Some("Total votes"),
        "voter_count" => Some("Voter count"),
        "voters" => Some("Voters"),
        "options" => Some("Options"),
        _ => None,
    }
}
#[must_use]
pub fn poll_handle(block: &str, question: Option<&str>) -> Handle {
    let label = question
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("Poll");
    Handle::Object {
        fields: poll_fields(block),
        source: Some(serde_json::json!({
            "kind": "poll",
            "label": label,
            "block": block,
            "fields": {
                "question": "Question",
                "multiple": "Multiple choice",
                "deadline": "Deadline",
                "closed": "Closed",
                "total_votes": "Total votes",
                "voter_count": "Voter count",
                "voters": "Voters",
                "options": "Options",
            },
        })),
    }
}
#[must_use]
pub fn poll_field_handle(block: &str, field: &str, question: Option<&str>) -> Option<Handle> {
    let slot = poll_fields(block).remove(field)?;
    let field_label = poll_field_display_label(field)?;
    let poll_label = question
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("Poll");
    Some(Handle::Property {
        name: slot.name,
        document: None,
        block: slot.block,
        value_type: slot.value_type,
        item_type: slot.item_type,
        path: Vec::new(),
        typed: false,
        source: Some(serde_json::json!({
            "kind": "poll_field",
            "label": format!("{poll_label} › {field_label}"),
            "block": block,
        })),
    })
}
fn recurring_task_fields(block: Option<&str>) -> BTreeMap<String, Slot> {
    let slot = |name: &str, value_type: ValueType, item_type: Option<ValueType>| Slot {
        name: name.to_owned(),
        document: None,
        block: block.map(str::to_owned),
        value_type: Some(value_type),
        item_type,
        path: Vec::new(),
        typed: false,
    };
    BTreeMap::from([
        ("id".to_owned(), slot("_task_id", ValueType::String, None)),
        (
            "block_id".to_owned(),
            slot("_recurring_block_id", ValueType::String, None),
        ),
        ("title".to_owned(), slot("title", ValueType::String, None)),
        ("status".to_owned(), slot("status", ValueType::String, None)),
        (
            "assignee".to_owned(),
            slot("assignee", ValueType::User, None),
        ),
        (
            "next_assignee".to_owned(),
            slot("next_assignee", ValueType::User, None),
        ),
        ("due_at".to_owned(), slot("due_at", ValueType::String, None)),
        (
            "completed_count".to_owned(),
            slot("completed_count", ValueType::Integer, None),
        ),
        (
            "last_completed_by".to_owned(),
            slot("last_completed_by", ValueType::User, None),
        ),
        (
            "last_completed_at".to_owned(),
            slot("last_completed_at", ValueType::String, None),
        ),
        (
            "schedule".to_owned(),
            slot("schedule", ValueType::Dict, None),
        ),
        (
            "schedule_mode".to_owned(),
            slot("schedule_mode", ValueType::String, None),
        ),
        (
            "rotation_mode".to_owned(),
            slot("rotation_mode", ValueType::String, None),
        ),
        (
            "pool_mode".to_owned(),
            slot("pool_mode", ValueType::String, None),
        ),
        (
            "assignees".to_owned(),
            slot("assignees", ValueType::List, Some(ValueType::User)),
        ),
        (
            "rotate_after".to_owned(),
            slot("rotate_after", ValueType::Integer, None),
        ),
        (
            "history".to_owned(),
            slot("history", ValueType::List, Some(ValueType::Dict)),
        ),
    ])
}
fn recurring_task_field_display_label(field: &str) -> Option<&'static str> {
    match field {
        "id" => Some("ID"),
        "block_id" => Some("Block ID"),
        "title" => Some("Title"),
        "status" => Some("Status"),
        "assignee" => Some("Assignee"),
        "next_assignee" => Some("Next assignee"),
        "due_at" => Some("Due at"),
        "completed_count" => Some("Completed count"),
        "last_completed_by" => Some("Last completed by"),
        "last_completed_at" => Some("Last completed at"),
        "schedule" => Some("Schedule"),
        "schedule_mode" => Some("Schedule mode"),
        "rotation_mode" => Some("Rotation mode"),
        "pool_mode" => Some("Pool mode"),
        "assignees" => Some("Assignees"),
        "rotate_after" => Some("Rotate after"),
        "history" => Some("History"),
        _ => None,
    }
}
fn recurring_task_field_labels() -> Value {
    serde_json::json!({
        "id": "ID",
        "block_id": "Block ID",
        "title": "Title",
        "status": "Status",
        "assignee": "Assignee",
        "next_assignee": "Next assignee",
        "due_at": "Due at",
        "completed_count": "Completed count",
        "last_completed_by": "Last completed by",
        "last_completed_at": "Last completed at",
        "schedule": "Schedule",
        "schedule_mode": "Schedule mode",
        "rotation_mode": "Rotation mode",
        "pool_mode": "Pool mode",
        "assignees": "Assignees",
        "rotate_after": "Rotate after",
        "history": "History",
    })
}
#[must_use]
pub fn recurring_handle(block: &str, title: Option<&str>) -> Handle {
    let label = title
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("Recurring tasks");
    Handle::List {
        block: block.to_owned(),
        in_page: true,
        fields: recurring_task_fields(None),
        source: Some(serde_json::json!({
            "kind": "recurring",
            "label": label,
            "block": block,
            "fields": recurring_task_field_labels(),
        })),
    }
}
#[must_use]
pub fn recurring_task_handle(block: &str, title: Option<&str>) -> Handle {
    let label = title
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("Recurring task");
    Handle::Object {
        fields: recurring_task_fields(Some(block)),
        source: Some(serde_json::json!({
            "kind": "recurring_task",
            "label": label,
            "block": block,
            "fields": recurring_task_field_labels(),
        })),
    }
}
#[must_use]
pub fn recurring_task_field_handle(
    block: &str,
    field: &str,
    title: Option<&str>,
) -> Option<Handle> {
    let slot = recurring_task_fields(Some(block)).remove(field)?;
    let field_label = recurring_task_field_display_label(field)?;
    let task_label = title
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("Recurring task");
    Some(Handle::Property {
        name: slot.name,
        document: None,
        block: slot.block,
        value_type: slot.value_type,
        item_type: slot.item_type,
        path: Vec::new(),
        typed: false,
        source: Some(serde_json::json!({
            "kind": "recurring_task_field",
            "label": format!("{task_label} › {field_label}"),
            "block": block,
        })),
    })
}
#[must_use]
pub fn table_cell_handle(row: &str, column: &TableColumn) -> Handle {
    Handle::Property {
        name: column.id.clone(),
        document: None,
        block: Some(row.to_owned()),
        value_type: Some(column.value_type),
        item_type: column.item_type,
        path: Vec::new(),
        typed: true,
        source: Some(serde_json::json!({
            "kind": "cell",
            "label": column.name,
        })),
    }
}
pub(super) fn action_documents<'a>(then: &'a [RuleAction], out: &mut Vec<&'a Expression>) {
    for action in then {
        match action {
            RuleAction::Set { value, .. }
            | RuleAction::Append { value, .. }
            | RuleAction::Call { value, .. }
            | RuleAction::Let { value, .. } => out.push(value),
            RuleAction::ForEach { list, then, .. } => {
                out.push(list);
                action_documents(then, out);
            }
            RuleAction::If {
                condition,
                then,
                else_then,
                ..
            } => {
                condition.expressions(out);
                action_documents(then, out);
                action_documents(else_then, out);
            }
            RuleAction::Invoke { .. } => {}
            RuleAction::Notify {
                title,
                body,
                recipient,
                action_label,
                link,
                ..
            } => {
                out.push(title);
                if let Some(body) = body {
                    out.push(body);
                }
                if let Some(recipient) = recipient {
                    out.push(recipient);
                }
                if let Some(action_label) = action_label {
                    out.push(action_label);
                }
                if let Some(crate::model::NotificationLink::Expression(link_expr)) = link {
                    out.push(link_expr);
                }
            }
        }
    }
}
pub(super) fn documents(rule: &Rule) -> Vec<&Expression> {
    let mut out: Vec<&Expression> = rule.on.iter().collect();
    for condition in &rule.conditions {
        condition.expressions(&mut out);
    }
    action_documents(&rule.then, &mut out);
    out
}
pub(super) fn targets(then: &[RuleAction], out: &mut Vec<ValueNode>) {
    for action in then {
        match action {
            RuleAction::Set {
                target: Target::Value(value),
                ..
            }
            | RuleAction::Append {
                target: Target::Value(value),
                ..
            } => out.push(value.clone()),
            RuleAction::ForEach { then, .. } => targets(then, out),
            RuleAction::If {
                then, else_then, ..
            } => {
                targets(then, out);
                targets(else_then, out);
            }
            _ => {}
        }
    }
}
#[must_use]
pub fn rule_values(automation: &Automation) -> Vec<ValueNode> {
    let mut seen = BTreeSet::new();
    let mut out = Vec::new();
    for rule in &automation.rules {
        let mut named: Vec<ValueNode> = documents(rule).into_iter().flat_map(values).collect();
        targets(&rule.then, &mut named);
        for value in named {
            if seen.insert(value_name(&value)) {
                out.push(value);
            }
        }
    }
    for func in &automation.functions {
        let mut docs = Vec::new();
        action_documents(&func.then, &mut docs);
        let mut named: Vec<ValueNode> = docs.into_iter().flat_map(values).collect();
        targets(&func.then, &mut named);
        for value in named {
            if seen.insert(value_name(&value)) {
                out.push(value);
            }
        }
    }
    out
}
fn schedule(timing: &Timing) -> Schedule {
    let zone = timing.zone.clone();
    let zoned = || Some(zone.clone().unwrap_or_else(|| "UTC".to_owned()));
    match &timing.when {
        When::Cron(pattern) => Schedule {
            cron: Some(pattern.clone()),
            time_zone: zoned(),
            ..Schedule::default()
        },
        When::Every(minutes) => Schedule {
            every_minutes: Some(*minutes),
            time_zone: zone,
            ..Schedule::default()
        },
        When::At(local) => Schedule {
            at: Some(local.clone()),
            time_zone: zoned(),
            ..Schedule::default()
        },
    }
}
pub(super) fn trigger(event: &Event) -> Trigger {
    match event {
        Event::Changed { value, field, keys } => Trigger::Changed {
            handle: std::iter::once(value.as_str())
                .chain(field.as_deref())
                .chain(keys.iter().map(String::as_str))
                .collect::<Vec<_>>()
                .join("."),
        },
        Event::Added { value } => Trigger::Added {
            handle: value.clone(),
        },
        Event::Removed { value } => Trigger::Removed {
            handle: value.clone(),
        },
        Event::Schedule(timing) => Trigger::Schedule(schedule(timing)),
        Event::Plugin {
            installation_id,
            trigger,
            args,
        } => Trigger::Plugin {
            installation_id: installation_id.clone(),
            trigger: trigger.clone(),
            args: args.clone(),
        },
        Event::BlockTrigger {
            value,
            trigger_kind,
            args,
            ..
        } => {
            let block = match crate::dsl::value_chip(value) {
                Some(crate::dsl::Address {
                    at: crate::dsl::At::Block { block },
                    ..
                }) => block,
                _ => String::new(),
            };
            Trigger::BlockTrigger {
                handle: value.clone(),
                block,
                trigger_kind: trigger_kind.clone(),
                slot_key: String::new(),
                args: args.clone(),
            }
        }
    }
}
pub(super) fn env_of(context: &BTreeMap<String, Handle>) -> Env {
    context
        .iter()
        .map(|(name, handle)| (name.clone(), handle.ty()))
        .collect()
}
fn formula_triggers(rule: &Rule, page: &str, context: &BTreeMap<String, Handle>) -> Vec<Trigger> {
    let mut written = Vec::new();
    targets(&rule.then, &mut written);
    let written: BTreeSet<String> = written.iter().map(value_name).collect();
    let own = format!("v_{}_", page.replace('-', "_"));
    let mut triggers = Vec::new();
    for document in documents(rule) {
        for (name, watch) in reads_document(document, None, None) {
            if written.contains(&name) || !name.starts_with(&own) {
                continue;
            }
            let list = matches!(context.get(&name), Some(Handle::List { .. }));
            if watch.whole || watch.truth && !list {
                triggers.push(Trigger::Changed { handle: name });
                continue;
            }
            if watch.entries || watch.truth {
                triggers.push(Trigger::Added {
                    handle: name.clone(),
                });
                triggers.push(Trigger::Removed {
                    handle: name.clone(),
                });
            }
            for field in &watch.fields {
                triggers.push(Trigger::Changed {
                    handle: format!("{name}.{field}"),
                });
            }
            for keys in &watch.keys {
                if list && keys.len() == 1 {
                    triggers.push(Trigger::Added {
                        handle: name.clone(),
                    });
                    triggers.push(Trigger::Removed {
                        handle: name.clone(),
                    });
                }
                triggers.push(Trigger::Changed {
                    handle: std::iter::once(name.clone())
                        .chain(keys.iter().cloned())
                        .collect::<Vec<_>>()
                        .join("."),
                });
            }
        }
    }
    triggers
}
pub fn resolve(automation: &mut Automation, page: &str, lookup: &dyn Fn(&ValueNode) -> Lookup) {
    if automation.rules.is_empty() && automation.functions.is_empty() {
        return;
    }
    page.clone_into(&mut automation.page);
    let mut context = BTreeMap::new();
    let mut other_page_values = BTreeMap::new();
    for value in rule_values(automation) {
        let name = value_name(&value);
        match lookup(&value) {
            Lookup::Found(handle) => {
                context.insert(name, handle);
            }
            Lookup::Unloaded => {
                if !page.is_empty()
                    && value.doc != page
                    && !value.doc.is_empty()
                    && let ValueAt::Property { property } = &value.at
                {
                    other_page_values.insert(
                        name,
                        Location::property(Some(value.doc.clone()), property.clone()),
                    );
                }
            }
            Lookup::Gone => {}
        }
    }
    let mut env = env_of(&context);
    for rule in &automation.rules {
        for value in rule.on.iter().flat_map(values) {
            env.entry(value_name(&value)).or_insert(Type::Any);
        }
    }
    let header_context = HeaderContext {
        env: &env,
        page,
        now: 0,
        plugins: None,
        lenient_plugins: true,
    };
    let mut when: Vec<Trigger> = Vec::new();
    for rule in &mut automation.rules {
        let triggers = match &rule.on {
            Some(on) => check_header(on, header_context)
                .header
                .map_or_default(|header| header.events.iter().map(trigger).collect()),
            None => formula_triggers(rule, page, &context),
        };
        rule.triggers = triggers
            .into_iter()
            .map(|trigger| {
                when.iter()
                    .position(|known| *known == trigger)
                    .unwrap_or_else(|| {
                        when.push(trigger);
                        when.len() - 1
                    })
            })
            .collect::<BTreeSet<_>>()
            .into_iter()
            .collect();
    }
    automation.context = context;
    automation.when = when;
    automation.other_page_values = other_page_values;
}
pub fn parse_with(
    value: &Value,
    page: &str,
    lookup: &dyn Fn(&ValueNode) -> Lookup,
) -> Result<Automation, String> {
    let mut automation = crate::parse(value)?;
    resolve(&mut automation, page, lookup);
    Ok(automation)
}
