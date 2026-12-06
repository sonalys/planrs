//! Automations stored with rules (stored shape 2; DR-0070 decision 4,
//! DR-0071 decisions 1 and 5, DR-0074 package E4a): the values derived
//! from the documents' value nodes and the targets, each once, as handles
//! by their generated names, and the derived WHEN, the union of the
//! headers' events, so what reads `context` and `when` keeps working.

use std::collections::{BTreeMap, BTreeSet};

use planrs_richtext::expression::{Expression, ValueAt, ValueNode};
use serde_json::Value;

use planrs_richtext::expression::ItemField;

use crate::analysis::{Analysis, Problem, answer_name_problem, block_append, expected_value};
use crate::dsl::document::{
    check_rule_document, column_name, generate, is_item_name, value_name, values, within_limits,
};
use crate::dsl::header::{Event, HeaderContext, Timing, When, check_header};
use crate::dsl::reads::reads_document;
use crate::dsl::scope::{Rule as ScopeRule, origin_of};
use crate::dsl::{Env, PluginUse, Plugins, Severity, Type};
use crate::model::{
    Automation, Handle, Location, Part, Rule, RuleAction, Slot, Target, Trigger, ValueType,
};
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
    page.clone_into(&mut automation.page);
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

/// The most rules an automation holds (`FR-AUTO-152`).
pub const MAX_RULES: usize = 16;

/// The most distinct schedules over an automation's headers until
/// DR-0071's package T3 runs several (question 12, `FR-AUTO-152`).
const MAX_SCHEDULES_UNTIL_T3: usize = 1;

/// Where a rule's checks report: the rule, and the plugin calls found.
struct Checking<'a> {
    automation: &'a Automation,
    env: Env,
    plugins: Plugins<'a>,
    problems: Vec<Problem>,
    calls: Vec<PluginUse>,
}

/// One write of a rule: where, whether it sets (rather than adds), and
/// the action it is.
struct Written {
    action: usize,
    location: Location,
    sets: bool,
    name: String,
}

impl Checking<'_> {
    /// The errors of a document of rule `rule`'s `part`, read in `scope`,
    /// in the For each whose item is `item`, giving `expected`; its plugin
    /// calls noted.
    fn document(
        &mut self,
        (rule, part): (usize, Part),
        document: &Expression,
        (scope, item, env): (&ScopeRule, Option<&str>, &Env),
        expected: Option<&Type>,
        call: bool,
    ) {
        let checked =
            check_rule_document(document, item, env, expected, self.plugins.catalog, scope);
        self.problems.extend(
            checked
                .diagnostics
                .into_iter()
                .filter(|diagnostic| diagnostic.severity == Severity::Error)
                .map(|diagnostic| Problem::in_rule(rule, part, diagnostic.message)),
        );
        if within_limits(document).is_ok() {
            let generated = generate(document, item);
            if generated.problems_in(true).is_empty() {
                let read = crate::dsl::read(&generated.rhai, env, expected, self.plugins, call);
                self.calls.extend(read.calls);
            }
        }
    }

    /// The single value a target names, or why it names none.
    fn target(&self, value: &ValueNode) -> Result<(String, Slot), String> {
        let name = value_name(value);
        match self.automation.context.get(&name) {
            None => Err(format!("writes {name}, a missing value")),
            Some(Handle::Property { .. }) => self
                .automation
                .slot_at(&name)
                .map(|slot| (name.clone(), slot))
                .ok_or_else(|| format!("writes {name}, which holds no value")),
            Some(_) => Err(format!(
                "writes {name}, which holds several values: write one of its values"
            )),
        }
    }

    /// Checks the actions `then` of rule `rule` (at `actions`, the index
    /// of its first in the rule), in `scope`, in the For each over
    /// `list`'s items named `item` when given; notes their writes.
    #[expect(
        clippy::too_many_lines,
        reason = "each kind of action and target, as analysis.rs checks shape 1's"
    )]
    fn actions(
        &mut self,
        rule: usize,
        then: &[RuleAction],
        (scope, each): (&ScopeRule, Option<(usize, &str, &Handle)>),
        written: &mut Vec<Written>,
    ) {
        let formula = scope.formula;
        for (index, action) in then.iter().enumerate() {
            let at = each.map_or(index, |(outer, _, _)| outer);
            let part = Part::Action(at);
            let env = match each {
                Some((_, item, list)) => {
                    let mut env = self.env.clone();
                    if let Type::List { item: Some(ty) } = list.ty() {
                        env.insert(item.to_owned(), *ty);
                    }
                    env
                }
                None => self.env.clone(),
            };
            let item = each.map(|(_, item, _)| item);
            match action {
                RuleAction::Set { target, value } | RuleAction::Append { target, value } => {
                    let append = matches!(action, RuleAction::Append { .. });
                    if formula && append {
                        self.problems.push(Problem::in_rule(
                            rule,
                            part,
                            "A formula holds assignments only: adding to a list is a rule's \
                             (on … { … })",
                        ));
                    }
                    let (name, location, ty, block_field) = match target {
                        Target::Value(target) => match self.target(target) {
                            Ok((name, slot)) => {
                                let ty = slot.ty();
                                (name, vec![slot.location()], ty, slot.is_block_field())
                            }
                            Err(why) => {
                                self.problems.push(Problem::in_rule(rule, part, why));
                                self.document((rule, part), value, (scope, item, &env), None, false);
                                continue;
                            }
                        },
                        Target::Item(field) => {
                            let Some((_, item_name, list)) = each else {
                                self.problems.push(Problem::in_rule(
                                    rule,
                                    part,
                                    "An item's field is written only in a For each",
                                ));
                                continue;
                            };
                            if let Some(why) = scope.item_write() {
                                self.problems.push(Problem::in_rule(rule, part, why));
                            }
                            let key = match field {
                                ItemField::Field(field) => field.clone(),
                                ItemField::Column(column) => column_name(column),
                            };
                            let Some(locations) = list.list_locations(Some(&key)) else {
                                continue;
                            };
                            if locations.is_empty() {
                                self.problems.push(Problem::in_rule(
                                    rule,
                                    part,
                                    format!("writes {item_name}.{key}, which its items do not have"),
                                ));
                                continue;
                            }
                            let ty = match list.ty() {
                                Type::List {
                                    item: Some(record),
                                } => match *record {
                                    Type::Record { fields } => {
                                        fields.get(&key).cloned().unwrap_or(Type::Any)
                                    }
                                    _ => Type::Any,
                                },
                                _ => Type::Any,
                            };
                            let in_page = list.is_list_in_page();
                            (format!("{item_name}.{key}"), locations, ty, in_page)
                        }
                    };
                    if append && block_field {
                        self.problems
                            .push(Problem::in_rule(rule, part, block_append(&name)));
                    }
                    let expected = expected_value(append, &name, ty).unwrap_or_else(|why| {
                        self.problems.push(Problem::in_rule(rule, part, why));
                        None
                    });
                    self.document(
                        (rule, part),
                        value,
                        (scope, item, &env),
                        expected.as_ref(),
                        false,
                    );
                    for location in location {
                        written.push(Written {
                            action: at,
                            location,
                            sets: !append,
                            name: name.clone(),
                        });
                    }
                }
                RuleAction::ForEach {
                    list,
                    item: name,
                    then,
                } => {
                    if formula {
                        self.problems.push(Problem::in_rule(
                            rule,
                            part,
                            "A formula holds assignments only: a For each is a rule's",
                        ));
                    }
                    if each.is_some() {
                        self.problems.push(Problem::in_rule(
                            rule,
                            part,
                            "A For each is never inside another",
                        ));
                        continue;
                    }
                    if !is_item_name(name) {
                        self.problems.push(Problem::in_rule(
                            rule,
                            part,
                            format!("'{name}' is no name for an item: letters, digits, and _"),
                        ));
                        continue;
                    }
                    self.document((rule, part), list, (scope, None, &env), None, false);
                    let origin = (within_limits(list).is_ok())
                        .then(|| generate(list, None))
                        .filter(|generated| generated.problems_in(true).is_empty())
                        .and_then(|generated| origin_of(&generated.rhai));
                    let Some(origin) = origin else {
                        self.problems.push(Problem::in_rule(
                            rule,
                            part,
                            "goes through no list: start it with a checklist or a table",
                        ));
                        continue;
                    };
                    let Some(handle @ Handle::List { .. }) =
                        self.automation.context.get(&origin.value)
                    else {
                        self.problems.push(Problem::in_rule(
                            rule,
                            part,
                            format!("goes through {}, which is no list", origin.value),
                        ));
                        continue;
                    };
                    let inner = ScopeRule {
                        item: Some(origin.clone()),
                        ..scope.clone()
                    };
                    self.actions(rule, then, (&inner, Some((at, name, handle))), written);
                }
                RuleAction::Call { value, name } => {
                    self.document((rule, part), value, (scope, item, &env), None, true);
                    if let Some(name) = name {
                        if let Some(why) = answer_name_problem(name, &self.env, self.plugins) {
                            self.problems.push(Problem::in_rule(rule, part, why));
                        } else if within_limits(value).is_ok() {
                            let rhai = generate(value, None).rhai;
                            let ty = crate::dsl::typed_with(&rhai, &self.env, self.plugins.catalog);
                            self.env.insert(name.clone(), ty);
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

/// Checks an automation stored with rules (DR-0071, DR-0074 package
/// E4a), into `analysis` and `problems`: its mode (`FR-AUTO-151`), its
/// limits (`FR-AUTO-152`, one schedule until T3, question 12), each
/// rule's header, conditions, and actions read in its scope, the values
/// they write, two rules setting one value (question 3, `FR-AUTO-198`),
/// a formula's refusals (`FR-AUTO-182`), and a table's value with no
/// stored handle.
pub(crate) fn check_rules(
    automation: &Automation,
    plugins: Plugins<'_>,
    analysis: &mut Analysis,
    problems: &mut Vec<Problem>,
) {
    let rules = &automation.rules;
    if rules.len() > MAX_RULES {
        problems.push(Problem::new(
            Part::Definition,
            format!("holds at most {MAX_RULES} rules"),
        ));
    }
    let formula = rules.iter().all(|rule| rule.on.is_none());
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
    for name in &automation.unresolved_tables {
        problems.push(Problem::new(
            Part::Definition,
            format!("reads {name}, a table's value this automation was not saved with: save the automation again"),
        ));
    }
    let mut checking = Checking {
        automation,
        env: env_of(&automation.context),
        plugins,
        problems: Vec::new(),
        calls: Vec::new(),
    };
    let mut schedules: Vec<Trigger> = Vec::new();
    let mut writes: Vec<Vec<Written>> = Vec::new();
    for (index, rule) in rules.iter().enumerate() {
        let env = checking.env.clone();
        let scope = match &rule.on {
            None => crate::dsl::scope::FORMULA,
            Some(on) => {
                let header = check_header(
                    on,
                    HeaderContext {
                        env: &env,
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
                let Some(header) = header.header else {
                    continue;
                };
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
                header.rule()
            }
        };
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
            checking.document((index, part), condition, (&scope, None, &env), None, false);
        }
        let mut written = Vec::new();
        checking.actions(index, &rule.then, (&scope, None), &mut written);
        if rule.then.is_empty() {
            checking.problems.push(Problem::in_rule(
                index,
                Part::Definition,
                "needs an action",
            ));
        }
        if scope.formula {
            formula_reads(rule, &mut checking.problems);
        }
        // FR-AUTO-042: a rule the server runs on a schedule reads and
        // writes this page's values only.
        if scope.schedule
            && rule_values(&Automation {
                rules: vec![rule.clone()],
                ..Automation::default()
            })
            .iter()
            .filter_map(|value| automation.context.get(&value_name(value)))
            .any(|handle| {
                matches!(handle, Handle::List { in_page: false, .. })
                    || handle
                        .slots()
                        .iter()
                        .any(|(_, slot)| slot.location().document.is_some())
            })
        {
            checking.problems.push(Problem::in_rule(
                index,
                Part::Header,
                "a schedule can use only this page's own values, not another page's (a table's \
                 cells, a linked entry)",
            ));
        }
        analysis
            .writes
            .extend(written.iter().map(|write| write.location.clone()));
        writes.push(written);
    }
    // Question 3 (FR-AUTO-198): with one snapshot, a later set would
    // replace an earlier rule's write.
    for (later, theirs) in writes.iter().enumerate() {
        for (earlier, ours) in writes.iter().enumerate().take(later) {
            if let Some(write) = theirs.iter().find(|write| {
                ours.iter().any(|other| {
                    (write.sets || other.sets) && write.location.overlaps(&other.location)
                })
            }) {
                checking.problems.push(Problem::in_rule(
                    later,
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
    if automation.rules.is_empty() {
        return problem;
    }
    match problem.part {
        Part::Trigger(trigger) => automation
            .rules
            .iter()
            .position(|rule| rule.triggers.contains(&trigger))
            .map_or(
                Problem {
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
