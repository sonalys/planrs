//! Automations stored with rules (stored shape 2; DR-0070 decision 4,
//! DR-0071 decisions 1 and 5, DR-0074 package E4a): the values derived
//! from the documents' value nodes and the targets, each once, as handles
//! by their generated names, and the derived WHEN, the union of the
//! headers' events, so what reads `context` and `when` keeps working.

use std::collections::{BTreeMap, BTreeSet};

use planrs_richtext::expression::{Expression, ValueAt, ValueNode};
use serde_json::Value;

use planrs_richtext::expression::ItemField;

use crate::analysis::{
    Analysis, Problem, RESERVED_NAMES, answer_name_problem, block_append, expected_value,
    is_identifier,
};
use crate::dsl::Rewrite;
use crate::dsl::document::{Generated, RunError};
use crate::dsl::document::{
    check_rule_document_in, column_name, generate, is_item_name, value_name, values, within_limits,
};
use crate::dsl::header::{Event, HeaderContext, Timing, When, check_header};
use crate::dsl::reads::reads_document;
use crate::dsl::rewrite_in;
use crate::dsl::scope::{Rule as ScopeRule, origin_of};
use crate::dsl::{Env, PluginUse, Plugins, Severity, Type};
use crate::engine::{self, Bindings, Item, change_name};
use crate::model::{
    Automation, ENTRY_FIELDS, Handle, Location, MAX_ACTION_DEPTH, MAX_EXPANDED_ACTIONS,
    MAX_FUNCTIONS, Members, Part, Rule, RuleAction, RuleFunction, Slot, Target, Trigger, ValueType,
};
use crate::plugins::PluginCatalog;
use crate::run::{
    Combined, Failure, Fired, Outcome, Planned, PlannedTarget, RuleRun, Values, combine, gained,
    items_of,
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
fn action_documents<'a>(then: &'a [RuleAction], out: &mut Vec<&'a Expression>) {
    for action in then {
        match action {
            RuleAction::Set { value, .. }
            | RuleAction::Append { value, .. }
            | RuleAction::Call { value, .. } => out.push(value),
            RuleAction::ForEach { list, then, .. } => {
                out.push(list);
                action_documents(then, out);
            }
            RuleAction::If {
                condition,
                then,
                else_then,
            } => {
                out.push(condition);
                action_documents(then, out);
                action_documents(else_then, out);
            }
            RuleAction::Invoke { .. } => {}
        }
    }
}

/// Every document of a rule: its header, its conditions, and its actions'.
fn documents(rule: &Rule) -> Vec<&Expression> {
    let mut out: Vec<&Expression> = rule.on.iter().chain(&rule.conditions).collect();
    action_documents(&rule.then, &mut out);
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

/// The most rules an automation holds (`FR-AUTO-152`).
pub const MAX_RULES: usize = 16;

/// The most distinct schedules over an automation's headers until
/// DR-0071's package T3 runs several (question 12, `FR-AUTO-152`).
const MAX_SCHEDULES_UNTIL_T3: usize = 1;

/// Who owns a checked action list: either a top-level rule or a named helper
/// function (DR-0078).
#[derive(Clone, Copy)]
enum CheckOwner<'a> {
    Rule(usize),
    Function(&'a str),
}

impl CheckOwner<'_> {
    fn problem(self, part: Part, message: impl Into<String>) -> Problem {
        match self {
            Self::Rule(rule) => Problem::in_rule(rule, part, message),
            Self::Function(name) => Problem::in_function(name, part, message),
        }
    }

    fn origin_fn(self) -> Option<String> {
        match self {
            Self::Rule(_) => None,
            Self::Function(name) => Some(name.to_owned()),
        }
    }
}

/// Where a rule's checks report: the rule, and the plugin calls found.
struct Checking<'a> {
    automation: &'a Automation,
    env: Env,
    plugins: Plugins<'a>,
    problems: Vec<Problem>,
    calls: Vec<PluginUse>,
}

/// One write of a rule or helper function: where, whether it sets (rather than
/// adds), whether its target resolved to a known property name (rather than an
/// unloaded other-page placeholder id), the top-level action index, and the
/// helper function that owns the write site when invoked via `Invoke`
/// (`FR-AUTO-242`).
#[derive(Clone)]
struct Written {
    action: usize,
    location: Location,
    sets: bool,
    resolved: bool,
    name: String,
    origin_fn: Option<String>,
}

/// Whether `name` is a valid helper function identifier (`FR-AUTO-241`).
fn is_valid_function_name(name: &str) -> bool {
    is_identifier(name)
        && !RESERVED_NAMES.contains(&name)
        && !matches!(name, "on" | "null")
        && !name.starts_with("__")
        && engine::usable_name(name)
}

/// Collects every `Invoke` call in `actions`, tagging each with its top-level
/// action index.
fn action_invokes(actions: &[RuleAction], outer: Option<usize>, out: &mut Vec<(usize, String)>) {
    for (index, action) in actions.iter().enumerate() {
        let at = outer.unwrap_or(index);
        match action {
            RuleAction::Invoke { function } => out.push((at, function.clone())),
            RuleAction::ForEach { then, .. } => action_invokes(then, Some(at), out),
            RuleAction::If {
                then, else_then, ..
            } => {
                action_invokes(then, Some(at), out);
                action_invokes(else_then, Some(at), out);
            }
            RuleAction::Set { .. } | RuleAction::Append { .. } | RuleAction::Call { .. } => {}
        }
    }
}

/// Maximum syntactic nesting depth of `actions` (bounded by `MAX_ACTION_DEPTH`).
fn max_action_depth(actions: &[RuleAction]) -> usize {
    actions
        .iter()
        .map(|action| match action {
            RuleAction::Set { .. }
            | RuleAction::Append { .. }
            | RuleAction::Call { .. }
            | RuleAction::Invoke { .. } => 1,
            RuleAction::ForEach { then, .. } => 1 + max_action_depth(then),
            RuleAction::If {
                then, else_then, ..
            } => 1 + max_action_depth(then).max(max_action_depth(else_then)),
        })
        .max()
        .unwrap_or(0)
}

/// Collects every helper function transitively reachable from `actions`.
/// Terminates even on cyclic call graphs via `visited`.
fn collect_reachable_functions<'a>(
    actions: &[RuleAction],
    fn_map: &BTreeMap<&'a str, &'a RuleFunction>,
    visited: &mut BTreeSet<&'a str>,
) {
    let mut invokes = Vec::new();
    action_invokes(actions, None, &mut invokes);
    for (_, callee) in invokes {
        if let Some((&key, func)) = fn_map.get_key_value(callee.as_str())
            && visited.insert(key)
        {
            collect_reachable_functions(&func.then, fn_map, visited);
        }
    }
}

/// Derives each helper function's effective trigger scope as the intersection
/// of all rules that transitively invoke it (`FR-AUTO-242`).
fn derive_function_scopes(
    automation: &Automation,
    rule_scopes: &[Option<ScopeRule>],
) -> BTreeMap<String, ScopeRule> {
    let mut fn_map: BTreeMap<&str, &RuleFunction> = BTreeMap::new();
    for func in &automation.functions {
        fn_map.entry(func.name.as_str()).or_insert(func);
    }
    let mut callers: BTreeMap<&str, Vec<&ScopeRule>> = BTreeMap::new();
    for (index, rule) in automation.rules.iter().enumerate() {
        let Some(Some(scope)) = rule_scopes.get(index) else {
            continue;
        };
        let mut reachable = BTreeSet::new();
        collect_reachable_functions(&rule.then, &fn_map, &mut reachable);
        for name in reachable {
            callers.entry(name).or_default().push(scope);
        }
    }
    let mut out = BTreeMap::new();
    for func in &automation.functions {
        let scope = match callers.get(func.name.as_str()) {
            None => ScopeRule::default(),
            Some(list) if list.is_empty() => ScopeRule::default(),
            Some(list) => {
                let first_scope = list[0].scope.as_deref();
                let shared_scope = first_scope
                    .filter(|target| list.iter().all(|s| s.scope.as_deref() == Some(*target)))
                    .map(str::to_owned);
                ScopeRule {
                    scope: shared_scope,
                    schedule: list.iter().any(|s| s.schedule),
                    zoned: list.iter().any(|s| s.zoned),
                    item: None,
                    formula: false,
                }
            }
        };
        out.insert(func.name.clone(), scope);
    }
    out
}

/// Computes static expanded action count and call-chain depth of `actions`
/// against already-computed acyclic function costs (`FR-AUTO-241`).
fn expanded_stats(
    actions: &[RuleAction],
    fn_stats: &BTreeMap<&str, (usize, usize)>,
) -> (usize, usize) {
    let mut total_cost: usize = 0;
    let mut max_depth: usize = 0;
    for action in actions {
        let (cost, depth) = match action {
            RuleAction::Set { .. } | RuleAction::Append { .. } | RuleAction::Call { .. } => (1, 1),
            RuleAction::ForEach { then, .. } => {
                let (c, d) = expanded_stats(then, fn_stats);
                (1_usize.saturating_add(c), 1_usize.saturating_add(d))
            }
            RuleAction::If {
                then, else_then, ..
            } => {
                let (c1, d1) = expanded_stats(then, fn_stats);
                let (c2, d2) = expanded_stats(else_then, fn_stats);
                (
                    1_usize.saturating_add(c1).saturating_add(c2),
                    1_usize.saturating_add(d1.max(d2)),
                )
            }
            RuleAction::Invoke { function } => match fn_stats.get(function.as_str()) {
                Some(&(fc, fd)) => (1_usize.saturating_add(fc), 1_usize.saturating_add(fd)),
                None => (1, 1),
            },
        };
        total_cost = total_cost.saturating_add(cost);
        max_depth = max_depth.max(depth);
    }
    (total_cost, max_depth)
}

/// Collects every `ValueNode` referenced by `rule` and every helper function
/// transitively invoked by `rule` (for `FR-AUTO-042` own-page schedule checks).
fn rule_and_invoked_values(rule: &Rule, fn_map: &BTreeMap<&str, &RuleFunction>) -> Vec<ValueNode> {
    let mut seen = BTreeSet::new();
    let mut out = Vec::new();
    let mut push_all = |named: Vec<ValueNode>| {
        for value in named {
            if seen.insert(value_name(&value)) {
                out.push(value);
            }
        }
    };
    let mut named: Vec<ValueNode> = documents(rule).into_iter().flat_map(values).collect();
    targets(&rule.then, &mut named);
    push_all(named);
    let mut reachable = BTreeSet::new();
    collect_reachable_functions(&rule.then, fn_map, &mut reachable);
    for fn_name in reachable {
        if let Some(func) = fn_map.get(fn_name) {
            let mut docs = Vec::new();
            action_documents(&func.then, &mut docs);
            let mut fn_named: Vec<ValueNode> = docs.into_iter().flat_map(values).collect();
            targets(&func.then, &mut fn_named);
            push_all(fn_named);
        }
    }
    out
}

impl Checking<'_> {
    /// The errors of a document of `owner`'s `part`, read in `scope`,
    /// in the For each whose item is `item`, giving `expected`; its plugin
    /// calls noted.
    fn document(
        &mut self,
        (owner, part): (CheckOwner<'_>, Part),
        document: &Expression,
        (scope, item, env): (&ScopeRule, Option<&str>, &Env),
        expected: Option<&Type>,
        call: bool,
    ) {
        let checked =
            check_rule_document_in(document, item, env, expected, self.plugins, call, scope);
        self.problems.extend(
            checked
                .diagnostics
                .into_iter()
                .filter(|diagnostic| diagnostic.severity == Severity::Error)
                .map(|diagnostic| owner.problem(part, diagnostic.message)),
        );
        if within_limits(document).is_ok() {
            let generated = generate(document, item);
            if generated.problems_in(true).is_empty() {
                let read = crate::dsl::read(&generated.rhai, env, expected, self.plugins, call);
                self.calls.extend(read.calls);
            }
        }
    }

    /// The single value a target names, and whether it resolved to a known
    /// handle (rather than an unloaded other-page property, `FR-AUTO-222`),
    /// or why it names none.
    fn target(&self, value: &ValueNode) -> Result<(String, Slot, bool), String> {
        let name = value_name(value);
        match self.automation.context.get(&name) {
            None => match self.automation.other_page_values.get(&name) {
                Some(location) => Ok((
                    name,
                    Slot {
                        name: location.property.clone(),
                        document: location.document.clone(),
                        block: None,
                        value_type: None,
                        item_type: None,
                        path: Vec::new(),
                        typed: false,
                    },
                    false,
                )),
                None => Err(format!("writes {name}, a missing value")),
            },
            Some(Handle::Property { .. }) => self
                .automation
                .slot_at(&name)
                .map(|slot| (name.clone(), slot, true))
                .ok_or_else(|| format!("writes {name}, which holds no value")),
            Some(_) => Err(format!(
                "writes {name}, which holds several values: write one of its values"
            )),
        }
    }

    /// Checks the actions `then` of `owner` (rule or helper function), in
    /// `scope`, in the For each over `list`'s items named `item` when given;
    /// notes their writes.
    #[expect(
        clippy::too_many_lines,
        reason = "each kind of action and target, as analysis.rs checks shape 1's"
    )]
    fn actions(
        &mut self,
        owner: CheckOwner<'_>,
        then: &[RuleAction],
        (scope, each, outer_action, rule_env): (
            &ScopeRule,
            Option<(&str, &Handle)>,
            Option<usize>,
            &mut Env,
        ),
        (fn_map, fn_writes): (
            &BTreeMap<&str, &RuleFunction>,
            &BTreeMap<String, Vec<Written>>,
        ),
        written: &mut Vec<Written>,
        depth: usize,
    ) {
        if depth > MAX_ACTION_DEPTH {
            return;
        }
        let formula = scope.formula;
        for (index, action) in then.iter().enumerate() {
            let at = outer_action.unwrap_or(index);
            let part = Part::Action(at);
            let env = match each {
                Some((item, list)) => {
                    let mut env = rule_env.clone();
                    if let Type::List { item: Some(ty) } = list.ty() {
                        env.insert(item.to_owned(), *ty);
                    }
                    env
                }
                None => rule_env.clone(),
            };
            let item = each.map(|(item, _)| item);
            match action {
                RuleAction::Set { target, value } | RuleAction::Append { target, value } => {
                    let append = matches!(action, RuleAction::Append { .. });
                    if formula && append {
                        self.problems.push(owner.problem(
                            part,
                            "A formula holds assignments only: adding to a list is a rule's \
                             (on … { … })",
                        ));
                    }
                    let (name, location, ty, entry_field, resolved) = match target {
                        Target::Value(target) => {
                            let target_name = value_name(target);
                            if let Some(list) = self.automation.context.get(&target_name)
                                && list.is_checklist_in_page()
                                && let Some(members_loc) = list.members_location()
                            {
                                // FR-AUTO-238 (append) and FR-AUTO-248 (whole-checklist set):
                                // setting a checklist writes every entry field and membership.
                                let locations = if append {
                                    vec![members_loc]
                                } else {
                                    let mut locs = list.list_locations(None).unwrap_or_default();
                                    locs.push(members_loc);
                                    locs
                                };
                                (target_name, locations, list.ty(), false, true)
                            } else {
                                match self.target(target) {
                                    Ok((name, slot, resolved)) => {
                                        let ty = slot.ty();
                                        (
                                            name,
                                            vec![slot.location()],
                                            ty,
                                            slot.is_entry_field(),
                                            resolved,
                                        )
                                    }
                                    Err(why) => {
                                        self.problems.push(owner.problem(part, why));
                                        self.document(
                                            (owner, part),
                                            value,
                                            (scope, item, &env),
                                            None,
                                            false,
                                        );
                                        continue;
                                    }
                                }
                            }
                        }
                        Target::Item(field) => {
                            let Some((item_name, list)) = each else {
                                self.problems.push(owner.problem(
                                    part,
                                    "An item's field is written only in a For each",
                                ));
                                continue;
                            };
                            if let Some(why) = scope.item_write() {
                                self.problems.push(owner.problem(part, why));
                            }
                            let key = match field {
                                ItemField::Field(field) => field.clone(),
                                ItemField::Column(column) => column_name(column),
                            };
                            let Some(locations) = list.list_locations(Some(&key)) else {
                                continue;
                            };
                            if locations.is_empty() {
                                self.problems.push(owner.problem(
                                    part,
                                    format!(
                                        "writes {item_name}.{key}, which its items do not have"
                                    ),
                                ));
                                continue;
                            }
                            let ty = match list.ty() {
                                Type::List { item: Some(record) } => match *record {
                                    Type::Record { fields } => {
                                        fields.get(&key).cloned().unwrap_or(Type::Any)
                                    }
                                    _ => Type::Any,
                                },
                                _ => Type::Any,
                            };
                            let is_entry = matches!(
                                list,
                                Handle::List {
                                    in_page: true,
                                    fields,
                                    ..
                                } if fields
                                    .get(&key)
                                    .is_some_and(|slot| {
                                        !slot.typed && ENTRY_FIELDS.contains(&slot.name.trim())
                                    })
                            );
                            (format!("{item_name}.{key}"), locations, ty, is_entry, true)
                        }
                    };
                    if append && entry_field {
                        self.problems.push(owner.problem(part, block_append(&name)));
                    }
                    let expected = expected_value(append, &name, ty).unwrap_or_else(|why| {
                        self.problems.push(owner.problem(part, why));
                        None
                    });
                    self.document(
                        (owner, part),
                        value,
                        (scope, item, &env),
                        expected.as_ref(),
                        false,
                    );
                    let origin_fn = owner.origin_fn();
                    for location in location {
                        written.push(Written {
                            action: at,
                            location,
                            sets: !append,
                            resolved,
                            name: name.clone(),
                            origin_fn: origin_fn.clone(),
                        });
                    }
                }
                RuleAction::ForEach {
                    list,
                    item: name,
                    then,
                } => {
                    if formula {
                        self.problems.push(owner.problem(
                            part,
                            "A formula holds assignments only: a For each is a rule's",
                        ));
                    }
                    if each.is_some() {
                        self.problems
                            .push(owner.problem(part, "A For each is never inside another"));
                        continue;
                    }
                    if !is_item_name(name) {
                        self.problems.push(owner.problem(
                            part,
                            format!("'{name}' is no name for an item: letters, digits, and _"),
                        ));
                        continue;
                    }
                    self.document((owner, part), list, (scope, None, &env), None, false);
                    let origin = (within_limits(list).is_ok())
                        .then(|| generate(list, None))
                        .filter(|generated| generated.problems_in(true).is_empty())
                        .and_then(|generated| origin_of(&generated.rhai));
                    let Some(origin) = origin else {
                        self.problems.push(owner.problem(
                            part,
                            "goes through no list: start it with a checklist or a table",
                        ));
                        continue;
                    };
                    let Some(handle @ Handle::List { .. }) =
                        self.automation.context.get(&origin.value)
                    else {
                        self.problems.push(owner.problem(
                            part,
                            format!("goes through {}, which is no list", origin.value),
                        ));
                        continue;
                    };
                    let inner = ScopeRule {
                        item: Some(origin.clone()),
                        ..scope.clone()
                    };
                    let mut loop_env = rule_env.clone();
                    self.actions(
                        owner,
                        then,
                        (&inner, Some((name, handle)), Some(at), &mut loop_env),
                        (fn_map, fn_writes),
                        written,
                        depth + 1,
                    );
                }
                RuleAction::Call { value, name } => {
                    if formula {
                        self.problems.push(owner.problem(
                            part,
                            "A formula holds assignments only: calling a plugin is a rule's",
                        ));
                        continue;
                    }
                    if each.is_some() {
                        self.problems.push(owner.problem(
                            part,
                            "A Call is never inside a For each: a plugin's command is not made in each item yet",
                        ));
                        continue;
                    }
                    self.document((owner, part), value, (scope, item, &env), None, true);
                    if let Some(name) = name {
                        if let Some(why) = answer_name_problem(name, rule_env, self.plugins) {
                            self.problems.push(owner.problem(part, why));
                        } else if within_limits(value).is_ok() {
                            let rhai = generate(value, None).rhai;
                            let ty = crate::dsl::typed_with(&rhai, rule_env, self.plugins.catalog);
                            rule_env.insert(name.clone(), ty);
                        }
                    }
                }
                RuleAction::If {
                    condition,
                    then,
                    else_then,
                } => {
                    if formula {
                        self.problems.push(owner.problem(
                            part,
                            "A formula holds assignments only: conditional branches belong in a \
                             rule (on … { … })",
                        ));
                        continue;
                    }
                    self.document((owner, part), condition, (scope, item, &env), None, false);
                    let mut then_env = rule_env.clone();
                    self.actions(
                        owner,
                        then,
                        (scope, each, Some(at), &mut then_env),
                        (fn_map, fn_writes),
                        written,
                        depth + 1,
                    );
                    let mut else_env = rule_env.clone();
                    self.actions(
                        owner,
                        else_then,
                        (scope, each, Some(at), &mut else_env),
                        (fn_map, fn_writes),
                        written,
                        depth + 1,
                    );
                }
                RuleAction::Invoke { function } => {
                    if formula {
                        self.problems.push(owner.problem(
                            part,
                            "A formula holds assignments only: helper functions belong in a rule \
                             (on … { … })",
                        ));
                        continue;
                    }
                    if each.is_some() {
                        self.problems.push(
                            owner.problem(
                                part,
                                "A helper function cannot be called inside a For each",
                            ),
                        );
                        continue;
                    }
                    if !fn_map.contains_key(function.as_str()) {
                        self.problems.push(
                            owner.problem(part, format!("calls unknown function '{function}'")),
                        );
                        continue;
                    }
                    if let Some(callee_writes) = fn_writes.get(function.as_str()) {
                        for write in callee_writes {
                            written.push(Written {
                                action: at,
                                ..write.clone()
                            });
                        }
                    }
                }
            }
        }
    }
}

/// The page values a formula's assignment reads that another assignment
/// writes (DR-0071 question 11, `FR-AUTO-182`): each refused at the
/// assignment that reads it, the other's expression written as the hint.
fn formula_reads(rule: &Rule, problems: &mut Vec<Problem>) {
    let assignments: Vec<(usize, String, &Expression)> = rule
        .then
        .iter()
        .enumerate()
        .filter_map(|(index, action)| match action {
            RuleAction::Set {
                target: Target::Value(target),
                value,
            } => Some((index, value_name(target), value)),
            _ => None,
        })
        .collect();
    for (index, _, value) in &assignments {
        let read: BTreeSet<String> = values(value).iter().map(value_name).collect();
        for (other, target, written) in &assignments {
            if other == index || !read.contains(target) {
                continue;
            }
            let hint = if within_limits(written).is_ok() {
                generate(written, None).rhai
            } else {
                String::new()
            };
            problems.push(Problem::in_rule(
                0,
                Part::Action(*index),
                format!(
                    "reads {target}, which another assignment writes: every assignment reads \
                     the values as they were before the run, so write ({hint}) in its place"
                ),
            ));
        }
    }
}

/// DFS cycle detection and callee-first topological sort over helper functions (`FR-AUTO-241`).
fn dfs_fn<'a>(
    name: &'a str,
    fn_map: &BTreeMap<&'a str, &'a RuleFunction>,
    visit_state: &mut BTreeMap<&'a str, u8>,
    topo_order: &mut Vec<&'a str>,
    problems: &mut Vec<Problem>,
    has_cycle: &mut bool,
) {
    visit_state.insert(name, 1);
    if let Some(func) = fn_map.get(name) {
        let mut invokes = Vec::new();
        action_invokes(&func.then, None, &mut invokes);
        for (at, callee) in invokes {
            let Some((&callee_key, _)) = fn_map.get_key_value(callee.as_str()) else {
                continue;
            };
            match visit_state.get(callee_key).copied().unwrap_or(0) {
                1 => {
                    *has_cycle = true;
                    problems.push(Problem::in_function(
                        name,
                        Part::Action(at),
                        format!("recursive function call to '{callee_key}' is not allowed"),
                    ));
                }
                0 => dfs_fn(
                    callee_key,
                    fn_map,
                    visit_state,
                    topo_order,
                    problems,
                    has_cycle,
                ),
                _ => {}
            }
        }
    }
    visit_state.insert(name, 2);
    topo_order.push(name);
}

/// Checks an automation stored with rules (DR-0071, DR-0074 package
/// E4a), into `analysis` and `problems`: its mode (`FR-AUTO-151`), its
/// limits (`FR-AUTO-152`, one schedule until T3, question 12), each
/// rule's header, conditions, and actions read in its scope, the values
/// they write, two rules setting one value (question 3, `FR-AUTO-198`),
/// a formula's refusals (`FR-AUTO-182`), and a table's value with no
/// stored handle.
#[expect(
    clippy::too_many_lines,
    reason = "checks rules, helper function DAG invariants, transitive scopes, and FR-AUTO-198 conflicts"
)]
pub(crate) fn check_rules(
    automation: &Automation,
    plugins: Plugins<'_>,
    analysis: &mut Analysis,
    problems: &mut Vec<Problem>,
) {
    let rules = &automation.rules;
    let functions = &automation.functions;
    if rules.is_empty() && !functions.is_empty() {
        problems.push(Problem::new(Part::Definition, "needs at least one rule"));
    }
    if rules.len() > MAX_RULES {
        problems.push(Problem::new(
            Part::Definition,
            format!("holds at most {MAX_RULES} rules"),
        ));
    }
    if functions.len() > MAX_FUNCTIONS {
        problems.push(Problem::new(
            Part::Definition,
            format!("holds at most {MAX_FUNCTIONS} functions"),
        ));
    }
    let formula = !rules.is_empty() && rules.iter().all(|rule| rule.on.is_none());
    if formula && !functions.is_empty() {
        problems.push(Problem::new(
            Part::Definition,
            "A formula holds assignments only: helper functions belong in rules (on … { … })",
        ));
    }
    for (index, rule) in rules.iter().enumerate() {
        if formula && index > 0 {
            problems.push(Problem::in_rule(
                index,
                Part::Definition,
                "A formula is one rule of assignments: give this rule a header (on …), or \
                 move its assignments into the first",
            ));
        } else if !formula && rule.on.is_none() {
            problems.push(Problem::in_rule(
                index,
                Part::Definition,
                "This rule has no header beside rules with one: write the events it starts \
                 on (on …)",
            ));
        }
    }
    let mut env = env_of(&automation.context);
    // Another page's property this caller has not loaded is of a type not
    // known here (FR-AUTO-222): the device that reads it checks it.
    for name in automation.other_page_values.keys() {
        env.entry(name.clone()).or_insert(Type::Any);
    }
    let mut checking = Checking {
        automation,
        env,
        plugins,
        problems: Vec::new(),
        calls: Vec::new(),
    };

    // Pass 1: validate helper function names and uniqueness, and build lookup map.
    let mut fn_map: BTreeMap<&str, &RuleFunction> = BTreeMap::new();
    for func in functions {
        if !is_valid_function_name(&func.name) {
            checking.problems.push(Problem::in_function(
                &func.name,
                Part::Definition,
                format!(
                    "'{}' is no name for a function: letters, digits, and _, not first a digit or \
                     reserved word",
                    func.name
                ),
            ));
        } else if !plugins.lenient && plugins.catalog.is_alias(&func.name) {
            checking.problems.push(Problem::in_function(
                &func.name,
                Part::Definition,
                format!(
                    "'{}' is the name of a plugin; call the function something else",
                    func.name
                ),
            ));
        }
        if fn_map.contains_key(func.name.as_str()) {
            checking.problems.push(Problem::in_function(
                &func.name,
                Part::Definition,
                format!("duplicate function '{}'", func.name),
            ));
        } else {
            fn_map.insert(func.name.as_str(), func);
        }
        if max_action_depth(&func.then) > MAX_ACTION_DEPTH {
            checking.problems.push(Problem::in_function(
                &func.name,
                Part::Definition,
                format!("nested actions exceed maximum depth of {MAX_ACTION_DEPTH}"),
            ));
        }
    }
    for (index, rule) in rules.iter().enumerate() {
        if max_action_depth(&rule.then) > MAX_ACTION_DEPTH {
            checking.problems.push(Problem::in_rule(
                index,
                Part::Definition,
                format!("nested actions exceed maximum depth of {MAX_ACTION_DEPTH}"),
            ));
        }
    }

    // Pass 2: DFS cycle detection over helper functions + callee-first topological order (`FR-AUTO-241`).
    let mut visit_state: BTreeMap<&str, u8> = BTreeMap::new(); // 1 = visiting, 2 = visited
    let mut topo_order: Vec<&str> = Vec::new();
    let mut has_cycle = false;
    for func in functions {
        let key = func.name.as_str();
        if fn_map
            .get(key)
            .is_some_and(|first| std::ptr::eq(*first, func))
            && visit_state.get(key).copied().unwrap_or(0) == 0
        {
            dfs_fn(
                key,
                &fn_map,
                &mut visit_state,
                &mut topo_order,
                &mut checking.problems,
                &mut has_cycle,
            );
        }
    }

    // Pass 3: static call-chain depth & expanded action cap (`FR-AUTO-241`, `NFR-AUTO-002`).
    if !has_cycle {
        let mut fn_stats: BTreeMap<&str, (usize, usize)> = BTreeMap::new();
        for &name in &topo_order {
            if let Some(func) = fn_map.get(name) {
                let metrics = expanded_stats(&func.then, &fn_stats);
                if metrics.1 > MAX_ACTION_DEPTH {
                    checking.problems.push(Problem::in_function(
                        name,
                        Part::Definition,
                        format!(
                            "nested actions and function calls exceed maximum depth of {MAX_ACTION_DEPTH}"
                        ),
                    ));
                }
                fn_stats.insert(name, metrics);
            }
        }
        let mut total_expanded: usize = 0;
        let mut called_fns: BTreeSet<&str> = BTreeSet::new();
        for (index, rule) in rules.iter().enumerate() {
            let (cost, depth) = expanded_stats(&rule.then, &fn_stats);
            if depth > MAX_ACTION_DEPTH {
                checking.problems.push(Problem::in_rule(
                    index,
                    Part::Definition,
                    format!(
                        "nested actions and function calls exceed maximum depth of {MAX_ACTION_DEPTH}"
                    ),
                ));
            }
            total_expanded = total_expanded.saturating_add(cost);
            collect_reachable_functions(&rule.then, &fn_map, &mut called_fns);
        }
        for &name in &topo_order {
            if !called_fns.contains(name)
                && let Some(&(cost, _)) = fn_stats.get(name)
            {
                total_expanded = total_expanded.saturating_add(cost);
            }
        }
        if total_expanded > MAX_EXPANDED_ACTIONS {
            checking.problems.push(Problem::new(
                Part::Definition,
                format!("expanded actions exceed limit of {MAX_EXPANDED_ACTIONS}"),
            ));
        }
    }

    // Pass 4: check every rule header to derive scopes & schedules.
    let mut schedules: Vec<Trigger> = Vec::new();
    let mut rule_scopes: Vec<Option<ScopeRule>> = Vec::with_capacity(rules.len());
    for (index, rule) in rules.iter().enumerate() {
        let scope = match &rule.on {
            None => Some(crate::dsl::scope::FORMULA),
            Some(on) => {
                let header = check_header(
                    on,
                    HeaderContext {
                        env: &checking.env,
                        page: &automation.page,
                        now: 0,
                    },
                );
                checking.problems.extend(
                    header
                        .diagnostics
                        .iter()
                        .filter(|diagnostic| diagnostic.severity == Severity::Error)
                        .map(|diagnostic| {
                            Problem::in_rule(index, Part::Header, diagnostic.message.clone())
                        }),
                );
                if let Some(header) = header.header {
                    for event in &header.events {
                        let Event::Schedule(timing) = event else {
                            continue;
                        };
                        if matches!(timing.when, When::Every(_)) && timing.zone.is_some() {
                            checking.problems.push(Problem::in_rule(
                                index,
                                Part::Header,
                                "every(…) runs from the time it was saved until several schedules \
                                 are supported: leave out its zone, or write schedule(\"<pattern>\", \
                                 \"<zone>\")",
                            ));
                        }
                        let schedule = trigger(event);
                        if !schedules.contains(&schedule) {
                            schedules.push(schedule);
                            if schedules.len() > MAX_SCHEDULES_UNTIL_T3 {
                                checking.problems.push(Problem::in_rule(
                                    index,
                                    Part::Header,
                                    "An automation's rules share one schedule until several are \
                                     supported: use the same schedule, or another automation",
                                ));
                            }
                        }
                    }
                    Some(header.rule())
                } else {
                    None
                }
            }
        };
        rule_scopes.push(scope);
    }

    // Pass 5: derive transitive scopes for helper functions and check them callee-first (`FR-AUTO-242`).
    let fn_scopes = derive_function_scopes(automation, &rule_scopes);
    let mut fn_writes: BTreeMap<String, Vec<Written>> = BTreeMap::new();
    for &name in &topo_order {
        let Some(func) = fn_map.get(name) else {
            continue;
        };
        if func.then.is_empty() {
            checking.problems.push(Problem::in_function(
                name,
                Part::Definition,
                "needs an action",
            ));
        }
        let scope = fn_scopes.get(name).cloned().unwrap_or_default();
        let mut func_env = checking.env.clone();
        let mut written = Vec::new();
        checking.actions(
            CheckOwner::Function(name),
            &func.then,
            (&scope, None, None, &mut func_env),
            (&fn_map, &fn_writes),
            &mut written,
            1,
        );
        fn_writes.insert(name.to_owned(), written);
    }

    // Pass 6: check every rule's conditions, actions, formula constraints, and schedule own-page rule.
    let mut writes: Vec<(usize, Vec<Written>)> = Vec::new();
    for (index, rule) in rules.iter().enumerate() {
        let Some(scope) = rule_scopes[index].as_ref() else {
            analysis.rule_writes.push(BTreeSet::new());
            continue;
        };
        let mut env = checking.env.clone();
        for (number, condition) in rule.conditions.iter().enumerate() {
            let part = Part::Condition(number);
            if scope.formula {
                checking.problems.push(Problem::in_rule(
                    index,
                    part,
                    "A formula holds assignments only: write the condition inside the value \
                     (if … { … } else { … })",
                ));
            }
            checking.document(
                (CheckOwner::Rule(index), part),
                condition,
                (scope, None, &env),
                None,
                false,
            );
        }
        let mut written = Vec::new();
        checking.actions(
            CheckOwner::Rule(index),
            &rule.then,
            (scope, None, None, &mut env),
            (&fn_map, &fn_writes),
            &mut written,
            1,
        );
        if rule.then.is_empty() {
            checking
                .problems
                .push(Problem::in_rule(index, Part::Definition, "needs an action"));
        }
        if scope.formula {
            formula_reads(rule, &mut checking.problems);
        }
        // FR-AUTO-042 & FR-AUTO-242: a rule the server runs on a schedule reads
        // and writes this page's values only, including inside invoked functions.
        if scope.schedule
            && rule_and_invoked_values(rule, &fn_map).iter().any(|value| {
                let name = value_name(value);
                (!automation.page.is_empty() && value.doc != automation.page)
                    || automation.other_page_values.contains_key(&name)
                    || automation.context.get(&name).is_some_and(|handle| {
                        matches!(handle, Handle::List { in_page: false, .. })
                            || handle
                                .slots()
                                .iter()
                                .any(|(_, slot)| slot.location().document.is_some())
                    })
            })
        {
            checking.problems.push(Problem::in_rule(
                index,
                Part::Header,
                "a schedule can use only this page's own values, not another page's",
            ));
        }
        let rule_written: BTreeSet<Location> = written
            .iter()
            .filter(|write| write.resolved)
            .map(|write| write.location.clone())
            .collect();
        analysis.writes.extend(rule_written.iter().cloned());
        analysis.rule_writes.push(rule_written);
        writes.push((index, written));
    }

    // Question 3 (FR-AUTO-198) & FR-AUTO-242: with one snapshot, a later set
    // would replace an earlier rule's write — except when both rules invoke the
    // exact same helper function (which executes at most once per snapshot).
    for (pos, (later, theirs)) in writes.iter().enumerate() {
        for (earlier, ours) in writes.iter().take(pos) {
            if let Some(write) = theirs.iter().find(|write| {
                ours.iter().any(|other| {
                    let same_function =
                        write.origin_fn.is_some() && write.origin_fn == other.origin_fn;
                    !same_function
                        && (write.sets || other.sets)
                        && write.location.overlaps(&other.location)
                })
            }) {
                checking.problems.push(Problem::in_rule(
                    *later,
                    Part::Action(write.action),
                    format!(
                        "writes {}, which rule {} writes too: rules read one snapshot, so the \
                         later would replace the earlier; write it in one rule",
                        write.name,
                        earlier + 1
                    ),
                ));
            }
        }
    }
    analysis.plugins.extend(
        checking
            .calls
            .iter()
            .map(|call| (call.alias.clone(), call.function.clone())),
    );
    problems.extend(checking.problems);
}

/// The rule a problem of `part` about the derived WHEN's trigger
/// `trigger` is in: the first whose header holds it, its header the part.
pub(crate) fn trigger_problem(automation: &Automation, problem: Problem) -> Problem {
    if automation.rules.is_empty() && automation.functions.is_empty() {
        return problem;
    }
    match problem.part {
        Part::Trigger(trigger) => automation
            .rules
            .iter()
            .position(|rule| rule.triggers.contains(&trigger))
            .map_or_else(
                || Problem {
                    part: Part::Definition,
                    ..problem.clone()
                },
                |rule| Problem::in_rule(rule, Part::Header, problem.message.clone()),
            ),
        // A derived value is no part of what is stored.
        Part::Context(_) => Problem {
            part: Part::Definition,
            ..problem
        },
        _ => problem,
    }
}

/// What a value is read as in a run: a property its value, an object its
/// fields, a list each of its members, as they are or as they were.
fn variable(
    values: &Values<'_>,
    (members, before): (&Members, &Members),
    name: &str,
    handle: &Handle,
    old: bool,
) -> Value {
    let object = |fields: &BTreeMap<String, Slot>, member: bool| {
        Value::Object(
            fields
                .iter()
                .map(|(field, slot)| (field.clone(), values.read(slot, old, member)))
                .collect(),
        )
    };
    match handle {
        Handle::Property { .. } => handle
            .slot(None)
            .map_or(Value::Null, |slot| values.read(&slot, old, false)),
        Handle::Object { fields, .. } => object(fields, false),
        Handle::List { .. } => {
            let now = members.get(name);
            let held = if old { before.get(name).or(now) } else { now };
            Value::Array(
                held.into_iter()
                    .flatten()
                    .map(|member| object(member, true))
                    .collect(),
            )
        }
    }
}

/// A list's members now and before the change, by its name.
/// The members of a list, each its fields.
type MemberList<'a> = &'a [BTreeMap<String, Slot>];

fn lists_of<'a>(
    (members, before): (&'a Members, &'a Members),
    name: &str,
) -> (MemberList<'a>, MemberList<'a>) {
    let now = members.get(name).map_or(&[][..], Vec::as_slice);
    let was = before.get(name).map_or(now, Vec::as_slice);
    (now, was)
}

/// The items of a list a For each goes through, or a change's value
/// reads, with the member each is: `part` of the list `name`, an item of
/// the whole list carrying what it was when `scoped` and one of `edited`
/// always; one the change added was nothing (DR-0071 decision 4).
fn items(
    values: &Values<'_>,
    lists: (&Members, &Members),
    name: &str,
    part: Part2,
    scoped: bool,
) -> Vec<(BTreeMap<String, Slot>, Item)> {
    let (now, was) = lists_of(lists, name);
    let held =
        |member: &BTreeMap<String, Slot>, among: &[BTreeMap<String, Slot>]| among.contains(member);
    let pick = |members: &[BTreeMap<String, Slot>],
                keep: &dyn Fn(&BTreeMap<String, Slot>) -> bool,
                read: &dyn Fn(&BTreeMap<String, Slot>) -> Item| {
        members
            .iter()
            .filter(|member| keep(member))
            .map(|member| (member.clone(), read(member)))
            .collect::<Vec<_>>()
    };
    let plain = |now: Value| Item { now, was: None };
    let carrying = |member: &BTreeMap<String, Slot>| Item {
        now: values.member(member, false),
        was: held(member, was).then(|| values.member(member, true)),
    };
    match part {
        Part2::Whole => pick(now, &|_| true, &|member| {
            if scoped {
                carrying(member)
            } else {
                plain(values.member(member, false))
            }
        }),
        Part2::Old => pick(was, &|_| true, &|member| plain(values.member(member, true))),
        Part2::Added => pick(now, &|member| !held(member, was), &|member| {
            plain(values.member(member, false))
        }),
        Part2::Removed => pick(was, &|member| !held(member, now), &|member| {
            plain(values.member(member, true))
        }),
        Part2::Edited => pick(
            now,
            &|member| {
                held(member, was) && values.member(member, false) != values.member(member, true)
            },
            &carrying,
        ),
    }
}

use crate::dsl::scope::Part as Part2;

/// The name a change's part of a value runs as: the value's own for the
/// whole, the hidden one otherwise.
fn part_name(part: Part2, value: &str) -> String {
    let call = match part {
        Part2::Whole => return value.to_owned(),
        Part2::Old => "old",
        Part2::Added => "added",
        Part2::Removed => "removed",
        Part2::Edited => "edited",
    };
    change_name(call, value)
}

/// What a change's value of a rule is bound to: a value, or a list's
/// items, each carrying what it was if it was anything.
enum Held {
    Value(Value),
    Items(Vec<Item>),
}

/// The change's values of `name` a rule scoped to it reads (DR-0071
/// decision 4, `FR-AUTO-163`–`FR-AUTO-165`), each by the name it runs as;
/// a list's own items then carry what they were.
fn change_values(
    values: &Values<'_>,
    lists: (&Members, &Members),
    name: &str,
    handle: &Handle,
) -> Vec<(String, Held)> {
    let mut out = Vec::new();
    if matches!(handle, Handle::List { .. }) {
        for part in [
            Part2::Whole,
            Part2::Old,
            Part2::Added,
            Part2::Removed,
            Part2::Edited,
        ] {
            let held = items(values, lists, name, part, true)
                .into_iter()
                .map(|(_, item)| item)
                .collect();
            out.push((part_name(part, name), Held::Items(held)));
        }
        return out;
    }
    let now = variable(values, lists, name, handle, false);
    let old = variable(values, lists, name, handle, true);
    let (added, removed) = match (&old, &now) {
        (Value::Object(was), Value::Object(is)) => {
            let only = |a: &serde_json::Map<String, Value>, b: &serde_json::Map<String, Value>| {
                Value::Object(
                    a.iter()
                        .filter(|(key, _)| !b.contains_key(*key))
                        .map(|(key, value)| (key.clone(), value.clone()))
                        .collect(),
                )
            };
            (only(is, was), only(was, is))
        }
        _ => (
            Value::Array(gained(&items_of(&old), &items_of(&now))),
            Value::Array(gained(&items_of(&now), &items_of(&old))),
        ),
    };
    out.push((part_name(Part2::Old, name), Held::Value(old)));
    out.push((part_name(Part2::Added, name), Held::Value(added)));
    out.push((part_name(Part2::Removed, name), Held::Value(removed)));
    out
}

/// A document of a rule compiled for a run, with what places its errors
/// on the document (DR-0074 decision 9).
struct RunDoc {
    generated: Generated,
    ran: Rewrite,
    ast: rhai::AST,
}

impl RunDoc {
    fn new(
        document: &Expression,
        (item, env, scope): (Option<&str>, &Env, &ScopeRule),
        catalog: &PluginCatalog,
        bindings: &Bindings,
    ) -> Result<Self, RunError> {
        if let Err(limit) = within_limits(document) {
            return Err(RunError {
                message: limit.message(),
                positions: None,
            });
        }
        let generated = generate(document, item);
        if let Some(problem) = generated.problems_in(true).first() {
            return Err(RunError {
                message: problem.kind.message(),
                positions: Some(problem.from..problem.to),
            });
        }
        let ran = rewrite_in(&generated.rhai, env, catalog, Some(scope), item);
        match engine::compile_placed(bindings, &ran.text) {
            Ok(ast) => Ok(Self {
                generated,
                ran,
                ast,
            }),
            Err(error) => Err(placed(&generated, &ran, error)),
        }
    }

    fn value(&self, bindings: &mut Bindings) -> Result<rhai::Dynamic, RunError> {
        engine::evaluate_value_placed(bindings, &self.ast)
            .map_err(|error| placed(&self.generated, &self.ran, error))
    }

    fn json(&self, bindings: &mut Bindings) -> Result<Value, RunError> {
        engine::evaluate_placed(bindings, &self.ast)
            .map_err(|error| placed(&self.generated, &self.ran, error))
    }
}

fn placed(generated: &Generated, ran: &Rewrite, error: engine::Placed) -> RunError {
    RunError {
        message: error.message,
        positions: error
            .at
            .map(|(line, column)| generated.run_positions(ran, line, column)),
    }
}

/// A run's failure in rule `rule`'s `part` (and optional helper `function`),
/// at its place.
fn failed(rule: usize, function: Option<&str>, part: Part, error: RunError) -> Failure {
    Failure {
        problems: vec![Problem {
            positions: error.positions,
            function: function.map(str::to_owned),
            ..Problem::in_rule(rule, part, error.message)
        }],
    }
}

/// What a run of one rule reads and writes into.
struct RuleInputs<'a> {
    automation: &'a Automation,
    values: Values<'a>,
    lists: (&'a Members, &'a Members),
    catalog: &'a PluginCatalog,
    fn_map: BTreeMap<&'a str, &'a RuleFunction>,
    fn_scopes: BTreeMap<String, ScopeRule>,
}

/// Pre-compiled tree of actions inside a `ForEach` body (`Set`, `Append`, and
/// nested `If` branches, `FR-AUTO-240`).
enum CompiledLoopAction<'a> {
    Write {
        target: &'a Target,
        append: bool,
        doc: RunDoc,
    },
    If {
        condition: RunDoc,
        then: Vec<Self>,
        else_then: Vec<Self>,
    },
}

fn compile_loop_actions<'a>(
    actions: &'a [RuleAction],
    (item, item_env, inner_scope): (&str, &Env, &ScopeRule),
    catalog: &PluginCatalog,
    bindings: &Bindings,
    depth: usize,
) -> Result<Vec<CompiledLoopAction<'a>>, RunError> {
    if depth > MAX_ACTION_DEPTH {
        return Err(RunError {
            message: format!("nested actions exceed maximum depth of {MAX_ACTION_DEPTH}"),
            positions: None,
        });
    }
    actions
        .iter()
        .map(|inner| match inner {
            RuleAction::Set { target, value } | RuleAction::Append { target, value } => {
                let doc = RunDoc::new(
                    value,
                    (Some(item), item_env, inner_scope),
                    catalog,
                    bindings,
                )?;
                Ok(CompiledLoopAction::Write {
                    target,
                    append: matches!(inner, RuleAction::Append { .. }),
                    doc,
                })
            }
            RuleAction::If {
                condition,
                then,
                else_then,
            } => {
                let condition = RunDoc::new(
                    condition,
                    (Some(item), item_env, inner_scope),
                    catalog,
                    bindings,
                )?;
                let then = compile_loop_actions(
                    then,
                    (item, item_env, inner_scope),
                    catalog,
                    bindings,
                    depth + 1,
                )?;
                let else_then = compile_loop_actions(
                    else_then,
                    (item, item_env, inner_scope),
                    catalog,
                    bindings,
                    depth + 1,
                )?;
                Ok(CompiledLoopAction::If {
                    condition,
                    then,
                    else_then,
                })
            }
            _ => Err(RunError {
                message: "A For each holds writes and conditions only".to_owned(),
                positions: None,
            }),
        })
        .collect()
}

fn eval_loop_actions<'a>(
    compiled: &'a [CompiledLoopAction<'a>],
    bindings: &mut Bindings,
    out: &mut Vec<(&'a Target, bool, Value)>,
) -> Result<(), RunError> {
    for action in compiled {
        match action {
            CompiledLoopAction::Write {
                target,
                append,
                doc,
            } => {
                let value = doc.json(bindings)?;
                out.push((*target, *append, value));
            }
            CompiledLoopAction::If {
                condition,
                then,
                else_then,
            } => {
                let value = condition.value(bindings)?;
                if value.as_float().is_ok_and(|number| !number.is_finite()) {
                    return Err(RunError {
                        message: "is not a finite number".to_owned(),
                        positions: None,
                    });
                }
                if crate::dsl::truthy(&value) {
                    eval_loop_actions(then, bindings, out)?;
                } else {
                    eval_loop_actions(else_then, bindings, out)?;
                }
            }
        }
    }
    Ok(())
}

/// Inserts a single-value change scope's derived variable names into `env`
/// (matching the names `run_rule` bound via [`change_values`]).
fn insert_change_env_names(env: &mut Env, automation: &Automation, scope: &ScopeRule) {
    let Some(value) = &scope.scope else {
        return;
    };
    let Some(handle) = automation.context.get(value) else {
        return;
    };
    let ty = handle.ty();
    let parts: &[Part2] = if matches!(handle, Handle::List { .. }) {
        &[
            Part2::Whole,
            Part2::Old,
            Part2::Added,
            Part2::Removed,
            Part2::Edited,
        ]
    } else {
        &[Part2::Old, Part2::Added, Part2::Removed]
    };
    for &part in parts {
        env.insert(part_name(part, value), ty.clone());
    }
}

/// Executes a slice of rule or helper-function actions recursively (`If` and
/// run-once-per-snapshot `Invoke`, DR-0078).
#[expect(
    clippy::too_many_arguments,
    clippy::too_many_lines,
    reason = "recursively executes every RuleAction kind on the shared snapshot"
)]
fn exec_actions(
    inputs: &RuleInputs<'_>,
    index: usize,
    owner_fn: Option<&str>,
    outer_part: Option<Part>,
    actions: &[RuleAction],
    scope: &ScopeRule,
    env: &mut Env,
    base: &Env,
    bindings: &mut Bindings,
    ran_functions: &mut BTreeSet<String>,
    planned: &mut Vec<Planned>,
    depth: usize,
) -> Result<(), Failure> {
    let automation = inputs.automation;
    let catalog = inputs.catalog;
    let make_problem = |part: Part, message: &str| Failure {
        problems: vec![Problem {
            function: owner_fn.map(str::to_owned),
            ..Problem::in_rule(index, part, message)
        }],
    };
    if depth > MAX_ACTION_DEPTH {
        return Err(make_problem(
            outer_part.unwrap_or(Part::Definition),
            &format!(
                "nested actions and function calls exceed maximum depth of {MAX_ACTION_DEPTH}"
            ),
        ));
    }
    for (number, action) in actions.iter().enumerate() {
        let part = outer_part.unwrap_or(Part::Action(number));
        let fail = |error| failed(index, owner_fn, part, error);
        let names_no_value = || make_problem(part, "names no value");
        match action {
            RuleAction::Set { target, value } | RuleAction::Append { target, value } => {
                let Target::Value(target) = target else {
                    return Err(names_no_value());
                };
                let append = matches!(action, RuleAction::Append { .. });
                let document =
                    RunDoc::new(value, (None, env, scope), catalog, bindings).map_err(fail)?;
                let value = document.json(bindings).map_err(fail)?;
                let target_name = value_name(target);
                let planned_target = if let Some(list) = automation.context.get(&target_name)
                    && let Some(block) = list.checklist_block()
                    && let Some(location) = list.members_location()
                {
                    if append {
                        PlannedTarget::ChecklistEntry {
                            block: block.to_owned(),
                            location,
                        }
                    } else {
                        PlannedTarget::ChecklistReplace {
                            block: block.to_owned(),
                            location,
                        }
                    }
                } else {
                    let slot = automation
                        .slot_at(&target_name)
                        .ok_or_else(names_no_value)?;
                    PlannedTarget::Slot(slot)
                };
                planned.push(Planned {
                    part,
                    target: planned_target,
                    append,
                    value,
                });
            }
            RuleAction::ForEach { list, item, then } => {
                let document =
                    RunDoc::new(list, (None, env, scope), catalog, bindings).map_err(fail)?;
                let message = |message: &str| make_problem(part, message);
                let origin = origin_of(&document.generated.rhai)
                    .ok_or_else(|| message("goes through no list"))?;
                let Some(Handle::List { fields, .. }) = automation.context.get(&origin.value)
                else {
                    return Err(message("goes through no list"));
                };
                let item_type = Type::Record {
                    fields: fields
                        .iter()
                        .map(|(name, slot)| (name.clone(), slot.ty()))
                        .collect(),
                };
                let list_type = Type::List {
                    item: Some(Box::new(item_type.clone())),
                };
                let inner_scope = ScopeRule {
                    item: Some(origin.clone()),
                    ..scope.clone()
                };
                let mut item_env = env.clone();
                item_env.insert(item.clone(), item_type.clone());
                let compiled = bindings
                    .with_name(item, |bindings| {
                        compile_loop_actions(
                            then,
                            (item, &item_env, &inner_scope),
                            catalog,
                            bindings,
                            depth + 1,
                        )
                    })
                    .map_err(fail)?;
                let root = part_name(origin.part, &origin.value);
                let scoped = scope.scope.as_deref() == Some(origin.value.as_str());
                for (number, (member, entry)) in items(
                    &inputs.values,
                    inputs.lists,
                    &origin.value,
                    origin.part,
                    scoped,
                )
                .into_iter()
                .enumerate()
                {
                    let at = |error: String| message(&format!("item {}: {error}", number + 1));
                    // The list narrowed to this item: kept when what it
                    // keeps of it is not empty.
                    let narrowed = bindings
                        .with_bound(
                            &root,
                            |bindings| bindings.items(std::slice::from_ref(&entry), &list_type),
                            |bindings| Ok(document.json(bindings)),
                        )
                        .map_err(at)?
                        .map_err(fail)?;
                    if !matches!(&narrowed, Value::Array(kept) if !kept.is_empty()) {
                        continue;
                    }
                    let written = bindings
                        .with_bound(
                            item,
                            |bindings| bindings.item(&entry, &item_type),
                            |bindings| {
                                let mut results = Vec::new();
                                Ok(eval_loop_actions(&compiled, bindings, &mut results)
                                    .map(|()| results))
                            },
                        )
                        .map_err(at)?
                        .map_err(fail)?;
                    for (target, append, value) in written {
                        let planned_target = match target {
                            Target::Item(field) => {
                                let slot = member
                                    .get(&match field {
                                        ItemField::Field(field) => field.clone(),
                                        ItemField::Column(column) => column_name(column),
                                    })
                                    .cloned()
                                    .ok_or_else(names_no_value)?;
                                PlannedTarget::Slot(slot)
                            }
                            Target::Value(target_val) => {
                                let target_name = value_name(target_val);
                                if let Some(list) = automation.context.get(&target_name)
                                    && let Some(block) = list.checklist_block()
                                    && let Some(location) = list.members_location()
                                {
                                    if append {
                                        PlannedTarget::ChecklistEntry {
                                            block: block.to_owned(),
                                            location,
                                        }
                                    } else {
                                        PlannedTarget::ChecklistReplace {
                                            block: block.to_owned(),
                                            location,
                                        }
                                    }
                                } else {
                                    let slot = automation
                                        .slot_at(&target_name)
                                        .ok_or_else(names_no_value)?;
                                    PlannedTarget::Slot(slot)
                                }
                            }
                        };
                        planned.push(Planned {
                            part,
                            target: planned_target,
                            append,
                            value,
                        });
                    }
                }
            }
            // FR-AUTO-132 (DR-0073): the command is made once its turn
            // comes; the actions after it read its answer by its name.
            RuleAction::Call { value, name } => {
                let document =
                    RunDoc::new(value, (None, env, scope), catalog, bindings).map_err(fail)?;
                let answer =
                    crate::plugins::in_call_action(|| document.value(bindings)).map_err(fail)?;
                if let Some(name) = name {
                    let ty = crate::dsl::typed_with(&document.generated.rhai, env, catalog);
                    bindings.bind(name, answer);
                    env.insert(name.clone(), ty);
                }
            }
            // FR-AUTO-240 (DR-0078): structured conditional branch inside a rule or function.
            RuleAction::If {
                condition,
                then,
                else_then,
            } => {
                let document =
                    RunDoc::new(condition, (None, env, scope), catalog, bindings).map_err(fail)?;
                let value = document.value(bindings).map_err(fail)?;
                if value.as_float().is_ok_and(|number| !number.is_finite()) {
                    return Err(make_problem(part, "is not a finite number"));
                }
                let branch = if crate::dsl::truthy(&value) {
                    then
                } else {
                    else_then
                };
                if !branch.is_empty() {
                    let mark = bindings.mark();
                    let mut branch_env = env.clone();
                    let res = exec_actions(
                        inputs,
                        index,
                        owner_fn,
                        Some(part),
                        branch,
                        scope,
                        &mut branch_env,
                        base,
                        bindings,
                        ran_functions,
                        planned,
                        depth + 1,
                    );
                    bindings.rewind(mark);
                    res?;
                }
            }
            // FR-AUTO-241, FR-AUTO-242 (DR-0078): invoke a named helper function
            // at most once per snapshot.
            RuleAction::Invoke { function } => {
                if ran_functions.contains(function) {
                    continue;
                }
                let Some(func) = inputs.fn_map.get(function.as_str()) else {
                    return Err(make_problem(
                        part,
                        &format!("calls unknown function '{function}'"),
                    ));
                };
                ran_functions.insert(function.clone());
                let fn_scope = inputs
                    .fn_scopes
                    .get(function.as_str())
                    .cloned()
                    .unwrap_or_default();
                let mut fn_env = base.clone();
                insert_change_env_names(&mut fn_env, automation, &fn_scope);
                let mark = bindings.mark();
                let res = exec_actions(
                    inputs,
                    index,
                    Some(&func.name),
                    None,
                    &func.then,
                    &fn_scope,
                    &mut fn_env,
                    base,
                    bindings,
                    ran_functions,
                    planned,
                    depth + 1,
                );
                bindings.rewind(mark);
                res?;
            }
        }
    }
    Ok(())
}

/// The rule a header's events start it in, or a formula's.
fn scope_of(automation: &Automation, rule: &Rule, env: &Env) -> ScopeRule {
    rule.on.as_ref().map_or(crate::dsl::scope::FORMULA, |on| {
        check_header(
            on,
            HeaderContext {
                env,
                page: &automation.page,
                now: 0,
            },
        )
        .header
        .map_or_else(ScopeRule::default, |header| header.rule())
    })
}

/// Runs rule `index` on the run's one snapshot (`bindings`), its writes
/// made on `combined` (DR-0071 decision 5, DR-0078).
fn run_rule(
    inputs: &RuleInputs<'_>,
    index: usize,
    bindings: &mut Bindings,
    base: &Env,
    ran_functions: &mut BTreeSet<String>,
    combined: &mut Combined,
) -> Result<RuleRun, Failure> {
    let automation = inputs.automation;
    let rule = &automation.rules[index];
    let scope = scope_of(automation, rule, base);
    let mut env = base.clone();
    if let Some(value) = &scope.scope
        && let Some(handle) = automation.context.get(value)
    {
        for (name, held) in change_values(&inputs.values, inputs.lists, value, handle) {
            let ty = handle.ty();
            match held {
                Held::Value(held) => bindings.bind_value(&name, &held, &ty),
                Held::Items(items) => bindings
                    .items(&items, &ty)
                    .map(|items| bindings.bind(&name, items)),
            }
            .map_err(|error| Failure {
                problems: vec![Problem::in_rule(index, Part::Header, error)],
            })?;
            env.insert(name, handle.ty());
        }
    }
    let catalog = inputs.catalog;
    for (number, condition) in rule.conditions.iter().enumerate() {
        let part = Part::Condition(number);
        let fail = |error| failed(index, None, part, error);
        let document =
            RunDoc::new(condition, (None, &env, &scope), catalog, bindings).map_err(fail)?;
        let value = document.value(bindings).map_err(fail)?;
        // FR-AUTO-011: a number that is not finite fails the run.
        if value.as_float().is_ok_and(|number| !number.is_finite()) {
            return Err(Failure {
                problems: vec![Problem::in_rule(index, part, "is not a finite number")],
            });
        }
        if !crate::dsl::truthy(&value) {
            return Ok(RuleRun {
                rule: index,
                skipped: Some(number),
                writes: Vec::new(),
            });
        }
    }
    let mut planned: Vec<Planned> = Vec::new();
    exec_actions(
        inputs,
        index,
        None,
        None,
        &rule.then,
        &scope,
        &mut env,
        base,
        bindings,
        ran_functions,
        &mut planned,
        1,
    )?;
    let (touched, entry_range) = combine(automation, inputs.values.stored, planned, combined)
        .map_err(|failure| Failure {
            problems: failure
                .problems
                .into_iter()
                .map(|problem| Problem {
                    rule: Some(index),
                    ..problem
                })
                .collect(),
        })?;
    Ok(RuleRun {
        rule: index,
        skipped: None,
        writes: combined.writes(Some(&touched), Some(entry_range)),
    })
}

/// Runs the rules `fired` starts of an automation stored with rules
/// (DR-0071 decision 5, DR-0078): each matching rule once, in order, on one
/// snapshot of the values (`FR-AUTO-172`), its writes made on the earlier
/// rules' (`FR-AUTO-197`), and each invoked helper function at most once per
/// snapshot (`FR-AUTO-242`); a failure anywhere fails the run, which writes
/// nothing (`FR-AUTO-173`), and names the rule, the part, and the place
/// (`FR-AUTO-174`); the report says each rule's outcome (`FR-AUTO-202`).
pub(crate) fn run_rules(
    automation: &Automation,
    (stored, previous): (
        &BTreeMap<Location, Value>,
        &BTreeMap<Location, Option<Value>>,
    ),
    lists: (&Members, &Members),
    fired: &Fired,
    now: i64,
    catalog: &PluginCatalog,
) -> Result<Outcome, Failure> {
    let matching: Vec<usize> = match fired {
        Fired::Rules { rules } => rules.clone(),
        // A minute due starts each rule whose header holds a schedule.
        Fired::Schedule => automation
            .rules
            .iter()
            .enumerate()
            .filter(|(_, rule)| {
                rule.triggers.iter().any(|trigger| {
                    matches!(automation.when.get(*trigger), Some(Trigger::Schedule(_)))
                })
            })
            .map(|(index, _)| index)
            .collect(),
        _ => Vec::new(),
    };
    let values = Values { stored, previous };
    let env = env_of(&automation.context);
    let snapshot: Vec<(String, Value, Type)> = automation
        .context
        .iter()
        .map(|(name, handle)| {
            (
                name.clone(),
                variable(&values, lists, name, handle, false),
                handle.ty(),
            )
        })
        .collect();
    let mut bindings = Bindings::values(
        snapshot,
        now,
        &fired.script_value(),
        (Value::Object(serde_json::Map::new()), Type::Dict),
    )
    .map_err(|error| Failure::one(Part::Definition, error))?;
    let mut fn_map: BTreeMap<&str, &RuleFunction> = BTreeMap::new();
    for func in &automation.functions {
        fn_map.entry(func.name.as_str()).or_insert(func);
    }
    let rule_scopes: Vec<Option<ScopeRule>> = automation
        .rules
        .iter()
        .map(|rule| Some(scope_of(automation, rule, &env)))
        .collect();
    let fn_scopes = derive_function_scopes(automation, &rule_scopes);
    let inputs = RuleInputs {
        automation,
        values,
        lists,
        catalog,
        fn_map,
        fn_scopes,
    };
    let mut ran_functions = BTreeSet::new();
    let mut combined = Combined::default();
    let mut runs = Vec::new();
    for index in matching {
        if index >= automation.rules.len() {
            continue;
        }
        let size = bindings.mark();
        let ran = run_rule(
            &inputs,
            index,
            &mut bindings,
            &env,
            &mut ran_functions,
            &mut combined,
        );
        bindings.rewind(size);
        runs.push(ran?);
    }
    Ok(Outcome::Rules {
        rules: runs,
        writes: combined.writes(None, None),
    })
}

/// Display name used when a table column has an empty or missing `name`
/// (DR-0067 zero value), so labels and diagnostics never leak raw column IDs.
const UNNAMED_COLUMN: &str = "Column";

/// Inserts display names for `v_col_<id>` fields from `source.fields`,
/// falling back to `"Column"` when `source.fields` carries no non-empty label
/// so raw column UUIDs are never exposed (`FR-AUTO-225`).
fn insert_column_labels(
    labels: &mut BTreeMap<String, String>,
    fields: &BTreeMap<String, Slot>,
    source: Option<&Value>,
) {
    let names = source
        .and_then(|source| source.get("fields"))
        .and_then(Value::as_object);
    for field in fields.keys() {
        if field.starts_with("v_col_") {
            let label = names
                .and_then(|map| map.get(field))
                .and_then(Value::as_str)
                .filter(|label| !label.is_empty())
                .unwrap_or(UNNAMED_COLUMN);
            labels.insert(field.clone(), label.to_owned());
        }
    }
}

/// The names a run's messages give the values of `automation`, by their
/// generated names (DR-0074 decision 9, `FR-AUTO-225`): a property's own
/// name, a list's or an entry's or a row's label, a table column's display
/// name (never its raw id); what the core knows of them where the app hands
/// it no names.
#[must_use]
pub fn labels_of(automation: &Automation) -> BTreeMap<String, String> {
    let mut labels = BTreeMap::new();
    for (name, handle) in &automation.context {
        let label = match handle {
            Handle::Property {
                name,
                path,
                block,
                typed,
                ..
            } => {
                if block.is_some() {
                    if let Some(label) = handle.label().filter(|label| !label.is_empty()) {
                        label.to_owned()
                    } else if *typed || handle.source_kind() == Some("cell") {
                        UNNAMED_COLUMN.to_owned()
                    } else {
                        std::iter::once(name.as_str())
                            .chain(path.iter().map(String::as_str))
                            .collect::<Vec<_>>()
                            .join(" › ")
                    }
                } else {
                    std::iter::once(name.as_str())
                        .chain(path.iter().map(String::as_str))
                        .collect::<Vec<_>>()
                        .join(" › ")
                }
            }
            Handle::Object { fields, source, .. } => {
                insert_column_labels(&mut labels, fields, source.as_ref());
                let fallback = if handle.source_kind() == Some("row") {
                    "a row"
                } else {
                    "an entry"
                };
                handle.label().unwrap_or(fallback).to_owned()
            }
            Handle::List { fields, source, .. } => {
                insert_column_labels(&mut labels, fields, source.as_ref());
                let fallback = if handle.source_kind() == Some("table") {
                    "the table"
                } else {
                    "the checklist"
                };
                handle.label().unwrap_or(fallback).to_owned()
            }
        };
        labels.insert(name.clone(), label);
    }
    labels
}

/// The value node `value` with its ids moved by `ids`: its page's, and a
/// table's row's.
fn moved(value: &mut ValueNode, ids: &BTreeMap<String, String>) {
    if let Some(to) = ids.get(&value.doc) {
        to.clone_into(&mut value.doc);
    }
    if let ValueAt::Row { row, .. } | ValueAt::Cell { row, .. } = &mut value.at
        && let Some(to) = ids.get(row.as_str())
    {
        to.clone_into(row);
    }
}

/// A stored document with its value nodes' ids moved by `ids`, written
/// back in its canonical form; one not read is left as it is.
fn moved_document(text: &str, ids: &BTreeMap<String, String>) -> String {
    use planrs_richtext::expression::{Part as TemplatePart, Piece, read, write};
    let Ok(mut document) = read(text) else {
        return text.to_owned();
    };
    let pieces = |pieces: &mut Vec<Piece>| {
        for piece in pieces {
            if let Piece::Value(value) = piece {
                moved(value, ids);
            }
        }
    };
    match &mut document {
        Expression::Code(code) => pieces(code),
        Expression::Template(parts) => {
            for part in parts {
                match part {
                    TemplatePart::Value(value) => moved(value, ids),
                    TemplatePart::Code(code) => pieces(code),
                    TemplatePart::Text(_) | TemplatePart::Item(_) => {}
                }
            }
        }
    }
    write(&document)
}

/// An automation stored with rules as a copy of its page holds it
/// (`FR-AUTO-129`, DR-0074 decision 8): each value node's and target's
/// `doc` and `row` attributes moved by `ids` (each original's id to its
/// copy's); never its text. A page's blocks (rows, columns, entries) keep
/// their ids in its copy. One stored with WHEN, IF, and THEN, or not read,
/// is given back as it is.
#[must_use]
pub fn rewrite_ids(stored: &Value, ids: &BTreeMap<String, String>) -> Value {
    fn actions(then: &mut Value, ids: &BTreeMap<String, String>) {
        let Some(then) = then.as_array_mut() else {
            return;
        };
        for action in then {
            for key in ["value", "list", "condition"] {
                if let Some(Value::String(text)) = action.get_mut(key) {
                    *text = moved_document(text, ids);
                }
            }
            if let Some(target) = action
                .get_mut("target")
                .and_then(|target| target.get_mut("value"))
            {
                for key in ["doc", "row"] {
                    if let Some(Value::String(id)) = target.get_mut(key)
                        && let Some(to) = ids.get(id.as_str())
                    {
                        to.clone_into(id);
                    }
                }
            }
            if let Some(inner) = action.get_mut("then") {
                actions(inner, ids);
            }
            if let Some(inner) = action.get_mut("else") {
                actions(inner, ids);
            }
        }
    }
    fn rewrite_flow_value(val: &mut Value, ids: &BTreeMap<String, String>) {
        match val {
            Value::String(text) => {
                if text.starts_with("<expression ") {
                    *text = moved_document(text, ids);
                }
            }
            Value::Array(items) => {
                for item in items {
                    rewrite_flow_value(item, ids);
                }
            }
            Value::Object(map) => {
                for key in ["doc", "row"] {
                    if let Some(Value::String(id)) = map.get_mut(key)
                        && let Some(to) = ids.get(id.as_str())
                    {
                        to.clone_into(id);
                    }
                }
                for child in map.values_mut() {
                    rewrite_flow_value(child, ids);
                }
            }
            _ => {}
        }
    }
    let mut stored = stored.clone();
    if !crate::model::has_rules(&stored) || crate::parse(&stored).is_err() {
        return stored;
    }
    if let Some(rules) = stored
        .get_mut(crate::model::RULES_FIELD)
        .and_then(Value::as_array_mut)
    {
        for rule in rules {
            if let Some(Value::String(on)) = rule.get_mut("on") {
                *on = moved_document(on, ids);
            }
            if let Some(conditions) = rule.get_mut("if").and_then(Value::as_array_mut) {
                for condition in conditions {
                    if let Value::String(text) = condition {
                        *text = moved_document(text, ids);
                    }
                }
            }
            if let Some(then) = rule.get_mut("then") {
                actions(then, ids);
            }
        }
    }
    if let Some(functions) = stored
        .get_mut(crate::model::FUNCTIONS_FIELD)
        .and_then(Value::as_array_mut)
    {
        for func in functions {
            if let Some(then) = func.get_mut("then") {
                actions(then, ids);
            }
        }
    }
    if let Some(flow) = stored.get_mut(crate::model::FLOW_FIELD) {
        rewrite_flow_value(flow, ids);
    }
    stored
}
