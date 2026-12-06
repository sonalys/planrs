//! Automations stored with rules (stored shape 2; DR-0070 decision 4,
//! DR-0071 decisions 1 and 5, DR-0074 package E4a): the values derived
//! from the documents' value nodes and the targets, each once, as handles
//! by their generated names, and the derived WHEN, the union of the
//! headers' events, so what reads `context` and `when` keeps working.

use std::collections::{BTreeMap, BTreeSet};

use planrs_richtext::expression::{Expression, ValueAt, ValueNode};
use serde_json::Value;

use crate::dsl::document::{value_name, values};
use crate::dsl::header::{Event, HeaderContext, Timing, When, check_header};
use crate::dsl::reads::reads_document;
use crate::dsl::Env;
use crate::model::{Automation, Handle, Rule, RuleAction, Slot, Target, Trigger, ValueType};
use crate::schedule::Schedule;

/// What the documents hold of a value node's ids ([`resolve`]).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Lookup {
    /// The value, as a handle.
    Found(Handle),
    /// A table's value (the table, a row, a cell): until DR-0060 stage 3
    /// only the device knows which document holds each cell, so it is
    /// read from the handles the device stored ([`Automation::tables`]).
    Table,
    /// Nothing the documents hold (`FR-AUTO-123`), or a page not loaded.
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

use serde::Deserialize as _;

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
        source: None,
    }
}

/// The fields of a checklist's entry: its tick and its label (DR-0066).
fn entry_fields(block: Option<&str>) -> BTreeMap<String, Slot> {
    [("checked", ValueType::Boolean), ("label", ValueType::String)]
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
        source: None,
    })
}

/// Every document of a rule: its header, its conditions, and its actions'.
fn documents(rule: &Rule) -> Vec<&Expression> {
    fn actions<'a>(then: &'a [RuleAction], out: &mut Vec<&'a Expression>) {
        for action in then {
            match action {
                RuleAction::Set { value, .. }
                | RuleAction::Append { value, .. }
                | RuleAction::Call { value, .. } => out.push(value),
                RuleAction::ForEach { list, then, .. } => {
                    out.push(list);
                    actions(then, out);
                }
            }
        }
    }
    let mut out: Vec<&Expression> = rule.on.iter().chain(&rule.conditions).collect();
    actions(&rule.then, &mut out);
    out
}

/// The values a rule's targets write, each once.
fn targets(then: &[RuleAction], out: &mut Vec<ValueNode>) {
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
            _ => {}
        }
    }
}

/// The values an automation's rules name (`FR-AUTO-218`): each value
/// node of its documents and each target, once, `of` left out, in the
/// order first named.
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
    out
}

/// A value of a table: a row, or a cell; a table itself is told by the
/// documents ([`Lookup::Table`]).
const fn is_table_value(value: &ValueNode) -> bool {
    matches!(value.at, ValueAt::Row { .. } | ValueAt::Cell { .. })
}

/// The schedule a header's timing names, as DR-0064 stores one.
fn schedule(timing: &Timing) -> Schedule {
    let zone = timing.zone.clone();
    match &timing.when {
        When::Cron(pattern) => Schedule {
            cron: Some(pattern.clone()),
            time_zone: zone,
            ..Schedule::default()
        },
        When::Every(minutes) => Schedule {
            every_minutes: Some(*minutes),
            time_zone: zone,
            ..Schedule::default()
        },
        When::At(local) => Schedule {
            at: Some(local.clone()),
            time_zone: zone,
            ..Schedule::default()
        },
    }
}

/// The trigger an event of a header is: a value's path (`<name>`,
/// `<name>.<field>`, `<name>.<key>.<key>`), or a schedule.
fn trigger(event: &Event) -> Trigger {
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
    }
}

/// The values each name stands for, as an expression reads them.
fn env_of(context: &BTreeMap<String, Handle>) -> Env {
    context
        .iter()
        .map(|(name, handle)| (name.clone(), handle.ty()))
        .collect()
}

/// The page's own values a formula watches (DR-0071 decision 7,
/// `FR-AUTO-183`): what its assignments read, less what they write, at
/// the grain a change is told at; another page's values never.
fn formula_triggers(rule: &Rule, page: &str) -> Vec<Trigger> {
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
            if watch.whole {
                triggers.push(Trigger::Changed {
                    handle: name.clone(),
                });
                continue;
            }
            if watch.entries {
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
/// decision 4, DR-0071 decision 5): each value its rules name
/// ([`rule_values`]) as `lookup` finds it by its ids, a table's from the
/// handles the device stored ([`Automation::tables`]), into `context` by
/// its generated name; a value found nowhere is left out, a missing value
/// the checker tells at its node (`FR-AUTO-123`), and a table's value with
/// no stored handle noted in [`Automation::unresolved_tables`]. `when` is
/// the union of the headers' events, a formula's watched values its own,
/// and each rule notes the indices of its own. `page` is the automation's
/// page's id. Does nothing to one stored with WHEN, IF, and THEN.
pub fn resolve(automation: &mut Automation, page: &str, lookup: &dyn Fn(&ValueNode) -> Lookup) {
    if automation.rules.is_empty() {
        return;
    }
    let mut context = BTreeMap::new();
    let mut unresolved = BTreeSet::new();
    for value in rule_values(automation) {
        let name = value_name(&value);
        let found = if is_table_value(&value) {
            Lookup::Table
        } else {
            lookup(&value)
        };
        match found {
            Lookup::Found(handle) => {
                context.insert(name, handle);
            }
            Lookup::Table => match automation.tables.get(&name) {
                Some(handle) => {
                    context.insert(name, handle.clone());
                }
                None => {
                    unresolved.insert(name);
                }
            },
            Lookup::Gone => {}
        }
    }
    let env = env_of(&context);
    let header_context = HeaderContext {
        env: &env,
        page,
        now: 0,
    };
    let mut when: Vec<Trigger> = Vec::new();
    for rule in &mut automation.rules {
        let triggers = match &rule.on {
            Some(on) => check_header(on, header_context)
                .header
                .map(|header| header.events.iter().map(trigger).collect())
                .unwrap_or_default(),
            None => formula_triggers(rule, page),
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
    automation.unresolved_tables = unresolved;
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
