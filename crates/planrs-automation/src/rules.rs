//! Automations stored with rules (stored shape 2; DR-0070 decision 4,
//! DR-0071 decisions 1 and 5, DR-0074 package E4a): the values derived
//! from the documents' value nodes and the targets, each once, as handles
//! by their generated names, and the derived WHEN, the union of the
//! headers' events, so what reads `context` and `when` keeps working.

mod check;
mod exec;
mod loop_trace;
mod rewrite;

pub use check::MAX_RULES;
pub(crate) use check::{check_rules, trigger_problem};
pub use exec::plugin_trigger_subscriptions;
pub(crate) use exec::run_rules;
pub use rewrite::{labels_of, rewrite_ids};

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

/// What the documents hold of a value node's ids ([`resolve`]).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Lookup {
    /// The value, as a handle.
    Found(Handle),
    /// A property of another page that this caller does not hold (the
    /// page's own document, or a device that has not read that page yet):
    /// read and written as a value of any type until the device reads that
    /// page (`FR-AUTO-044`, `FR-AUTO-222`).
    Unloaded,
    /// Nothing the documents hold (`FR-AUTO-123`): a missing value.
    Gone,
}

/// The type a stored property value is read as (`{ type, value,
/// item_type? }`, or a bare value), and its items' for a list.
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

/// A property of a page by its current name, typed from what it holds
/// (`stored`): of another document when `document` is given.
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

/// The fields of a checklist's entry: its tick and its label (DR-0066).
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

/// A checklist of the page whose entries are its blocks (DR-0066), as a
/// list of its entries.
#[must_use]
pub fn checklist_handle(block: &str) -> Handle {
    Handle::List {
        block: block.to_owned(),
        in_page: true,
        fields: entry_fields(None),
        source: None,
    }
}

/// An entry of a checklist of the page, as an object of its fields.
#[must_use]
pub fn entry_handle(block: &str) -> Handle {
    Handle::Object {
        fields: entry_fields(Some(block)),
        source: None,
    }
}

/// One field of an entry of the page (`checked`, `label`); none for a
/// field an entry does not have.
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

/// One column of a table of the page (DR-0060 stage 3, `FR-AUTO-223`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TableColumn {
    pub id: String,
    pub name: String,
    pub value_type: ValueType,
    pub item_type: Option<ValueType>,
}

/// The fields of a table's row, keyed by each column's generated identifier
/// (`v_col_<id>`), with `Slot.name` set to the raw column id (`map:fields`
/// key).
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

/// A table's `source.fields` map (`v_col_<id>` -> display name).
fn table_field_labels(columns: &[TableColumn]) -> serde_json::Map<String, Value> {
    columns
        .iter()
        .map(|column| (column_name(&column.id), Value::String(column.name.clone())))
        .collect()
}

/// A table of the page whose rows are its blocks (DR-0060 stage 3,
/// `FR-AUTO-223`), as a list of its rows.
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

/// One row of a table of the page, as an object of its column cells
/// (`FR-AUTO-223`).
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

/// The fields of a `comment` block inside an own-page `comments` block
/// (`DR-0102`, `FR-AUTO-300`).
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

/// An own-page `comments` block as a list of its active child `comment` blocks
/// (`DR-0102`, `FR-AUTO-300`).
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

/// The fields of an own-page `poll` block (`DR-0102`, `FR-AUTO-303`).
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

/// An own-page `poll` block as an object of its metadata and vote aggregates
/// (`DR-0102`, `FR-AUTO-303`).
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

/// One field of an own-page `poll` block (`closed`, `question`, `deadline`,
/// `total_votes`, `voter_count`, `voters`, `options`, `multiple`; `FR-AUTO-303`).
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

/// One cell of a row of a table of the page (`FR-AUTO-223`).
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

/// Every expression document inside a slice of rule actions (recursing into
/// `ForEach` and `If` branches).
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
        }
    }
}

/// Every document of a rule: its header, its conditions, and its actions'.
pub(super) fn documents(rule: &Rule) -> Vec<&Expression> {
    let mut out: Vec<&Expression> = rule.on.iter().collect();
    for condition in &rule.conditions {
        condition.expressions(&mut out);
    }
    action_documents(&rule.then, &mut out);
    out
}

/// The values a rule's targets write, each once.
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

/// The values an automation's rules and helper functions name (`FR-AUTO-218`,
/// `FR-AUTO-242`): each value node of its documents and each target, once,
/// `of` left out, in the order first named.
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

/// The schedule a header's timing names, as DR-0064 stores one.
fn schedule(timing: &Timing) -> Schedule {
    // A pattern and a date are read in a zone (DR-0064), UTC when the
    // header names none (`FR-AUTO-176`); an interval in none until T3.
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

/// The trigger an event of a header is: a value's path (`<name>`,
/// `<name>.<field>`, `<name>.<key>.<key>`), or a schedule.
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
        Event::BlockEvent { value, event } => Trigger::BlockEvent {
            handle: value.clone(),
            event: *event,
        },
        Event::PollDeadline { value } => {
            let block = match crate::dsl::value_chip(value) {
                Some(crate::dsl::Address {
                    at: crate::dsl::At::Block { block },
                    ..
                }) => block,
                _ => String::new(),
            };
            Trigger::PollDeadline {
                handle: value.clone(),
                block,
            }
        }
    }
}

/// The values each name stands for, as an expression reads them.
pub(super) fn env_of(context: &BTreeMap<String, Handle>) -> Env {
    context
        .iter()
        .map(|(name, handle)| (name.clone(), handle.ty()))
        .collect()
}

/// The page's own values a formula watches (DR-0071 decision 7,
/// `FR-AUTO-183`): what its assignments read, less what they write, at
/// the grain a change is told at; another page's values never.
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
            // A single value read for its truth is read whole.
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

/// Derives an automation stored with rules' values and WHEN (DR-0070
/// decision 4, DR-0071 decision 5, `FR-AUTO-223`): each value its rules name
/// ([`rule_values`]) as `lookup` finds it by its ids into `context` by its
/// generated name; a value found nowhere is left out, a missing value the
/// checker tells at its node (`FR-AUTO-123`). `when` is the union of the
/// headers' events, a formula's watched values its own, and each rule notes
/// the indices of its own. `page` is the automation's page's id. Does nothing
/// to one stored with WHEN, IF, and THEN.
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
            // Another page's property this caller does not hold yet: the
            // device reads it from that page (FR-AUTO-222). Only properties
            // of another page are resolved there (not blocks or entries),
            // and none when this page is not known.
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
    // The headers' events are derived whatever their values are found as:
    // one missing is read as a value of any type, so a schedule beside it
    // is projected; checking tells the missing value (FR-AUTO-123).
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

/// [`crate::parse`] and [`resolve`] in one.
///
/// # Errors
///
/// What is not read, as a message.
pub fn parse_with(
    value: &Value,
    page: &str,
    lookup: &dyn Fn(&ValueNode) -> Lookup,
) -> Result<Automation, String> {
    let mut automation = crate::parse(value)?;
    resolve(&mut automation, page, lookup);
    Ok(automation)
}
