//! Runtime execution of automations stored with rules (`DR-0071`, `DR-0074`,
//! `DR-0078`): compiling rule documents on one shared snapshot, evaluating
//! change values, running `ForEach` / `If` / `Invoke` / `Call` actions, and
//! combining writes.

use std::collections::{BTreeMap, BTreeSet};

use planrs_richtext::expression::{Expression, ItemField};
use serde_json::Value;

use crate::analysis::Problem;
use crate::dsl::Rewrite;
use crate::dsl::document::{Generated, RunError, column_name, generate, value_name, within_limits};
use crate::dsl::header::{HeaderContext, check_header};
use crate::dsl::rewrite_in;
use crate::dsl::scope::{Part as ScopePart, Rule as ScopeRule, origin_of};
use crate::dsl::{Env, Plugins, Type};
use crate::engine::{self, Bindings, Item, change_name};
use crate::model::{
    Automation, Handle, Location, MAX_ACTION_DEPTH, Members, Part, Rule, RuleAction, RuleFunction,
    Slot, Target, Trigger,
};
use crate::plugins::{PluginCatalog, PluginTriggerSubscriptionKey, canonical_trigger_inputs};
use crate::run::{
    Combined, Failure, Fired, Outcome, Planned, PlannedTarget, RuleRun, Values, combine, gained,
    items_of,
};

use super::check::derive_function_scopes;
use super::env_of;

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

/// The members of a list, each its fields.
type MemberList<'a> = &'a [BTreeMap<String, Slot>];

/// A list's members now and before the change, by its name.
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
    part: ScopePart,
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
        ScopePart::Whole => pick(now, &|_| true, &|member| {
            if scoped {
                carrying(member)
            } else {
                plain(values.member(member, false))
            }
        }),
        ScopePart::Old => pick(was, &|_| true, &|member| plain(values.member(member, true))),
        ScopePart::Added => pick(now, &|member| !held(member, was), &|member| {
            plain(values.member(member, false))
        }),
        ScopePart::Removed => pick(was, &|member| !held(member, now), &|member| {
            plain(values.member(member, true))
        }),
        ScopePart::Edited => pick(
            now,
            &|member| {
                held(member, was) && values.member(member, false) != values.member(member, true)
            },
            &carrying,
        ),
    }
}

/// The name a change's part of a value runs as: the value's own for the
/// whole, the hidden one otherwise.
fn part_name(part: ScopePart, value: &str) -> String {
    let call = match part {
        ScopePart::Whole => return value.to_owned(),
        ScopePart::Old => "old",
        ScopePart::Added => "added",
        ScopePart::Removed => "removed",
        ScopePart::Edited => "edited",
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
            ScopePart::Whole,
            ScopePart::Old,
            ScopePart::Added,
            ScopePart::Removed,
            ScopePart::Edited,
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
    out.push((part_name(ScopePart::Old, name), Held::Value(old)));
    out.push((part_name(ScopePart::Added, name), Held::Value(added)));
    out.push((part_name(ScopePart::Removed, name), Held::Value(removed)));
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
    let parts: &[ScopePart] = if matches!(handle, Handle::List { .. }) {
        &[
            ScopePart::Whole,
            ScopePart::Old,
            ScopePart::Added,
            ScopePart::Removed,
            ScopePart::Edited,
        ]
    } else {
        &[ScopePart::Old, ScopePart::Added, ScopePart::Removed]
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
                } else if !append
                    && let Some(list @ Handle::List { fields, .. }) =
                        automation.context.get(&target_name)
                    && let Some(block) = list.table_block()
                    && let Some(location) = list.members_location()
                {
                    PlannedTarget::TableReplace {
                        block: block.to_owned(),
                        location,
                        fields: fields.clone(),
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
                                } else if !append
                                    && let Some(list @ Handle::List { fields, .. }) =
                                        automation.context.get(&target_name)
                                    && let Some(block) = list.table_block()
                                    && let Some(location) = list.members_location()
                                {
                                    PlannedTarget::TableReplace {
                                        block: block.to_owned(),
                                        location,
                                        fields: fields.clone(),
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
fn scope_of(automation: &Automation, rule: &Rule, env: &Env, catalog: &PluginCatalog) -> ScopeRule {
    let plugins = Plugins {
        catalog,
        lenient: true,
    };
    rule.on.as_ref().map_or(crate::dsl::scope::FORMULA, |on| {
        check_header(
            on,
            HeaderContext {
                env,
                page: &automation.page,
                now: 0,
                plugins: Some(catalog),
                lenient_plugins: true,
            },
        )
        .header
        .map_or_else(ScopeRule::default, |header| header.rule_with(plugins))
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
    let scope = scope_of(automation, rule, base, inputs.catalog);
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

/// Evaluates one `Trigger::Plugin`'s declared input expressions against
/// `snapshot` and returns canonical `inputs_json` (or `None` when a
/// parameterized trigger's input cannot be evaluated or yields `null`).
fn evaluate_plugin_trigger_inputs(
    trigger: &Trigger,
    env: &Env,
    snapshot: &[(String, Value, Type)],
    catalog: &PluginCatalog,
) -> Option<String> {
    let Trigger::Plugin {
        installation_id,
        trigger: trigger_name,
        args,
    } = trigger
    else {
        return None;
    };
    if args.is_empty() {
        return Some("{}".to_owned());
    }
    let found = catalog.trigger(installation_id, trigger_name)?;
    if found.params.len() != args.len() {
        return None;
    }
    let mut bindings = Bindings::values(
        snapshot.to_vec(),
        0,
        &Value::Null,
        (Value::Object(serde_json::Map::new()), Type::Dict),
    )
    .ok()?;
    let scope = ScopeRule::default();
    let mut evaluated = BTreeMap::new();
    for (param, expr) in found.params.iter().zip(args.iter()) {
        let ran = rewrite_in(expr, env, catalog, Some(&scope), None);
        let ast = engine::compile_placed(&bindings, &ran.text).ok()?;
        let val = engine::evaluate_placed(&mut bindings, &ast).ok()?;
        if val.is_null() {
            return None;
        }
        evaluated.insert(param.name.clone(), val);
    }
    Some(canonical_trigger_inputs(&evaluated))
}

/// Evaluates all enabled plugin trigger subscriptions of `automation` against
/// the document's live values (`DR-0093`, `FR-PLUGIN-099`, `FR-AUTO-280`).
#[must_use]
pub fn plugin_trigger_subscriptions(
    automation: &Automation,
    stored: &BTreeMap<Location, Value>,
    members: &Members,
    catalog: &PluginCatalog,
) -> Vec<PluginTriggerSubscriptionKey> {
    let previous = BTreeMap::new();
    let values = Values {
        stored,
        previous: &previous,
    };
    let env = env_of(&automation.context);
    let lists = (members, members);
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
    let mut out = BTreeSet::new();
    for trigger in &automation.when {
        let Trigger::Plugin {
            installation_id,
            trigger: trigger_name,
            ..
        } = trigger
        else {
            continue;
        };
        if let Some(inputs_json) = evaluate_plugin_trigger_inputs(trigger, &env, &snapshot, catalog)
        {
            out.insert(PluginTriggerSubscriptionKey {
                installation_id: installation_id.clone(),
                trigger: trigger_name.clone(),
                inputs_json,
            });
        }
    }
    out.into_iter().collect()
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
        // FR-AUTO-275, FR-AUTO-276, FR-AUTO-280 (DR-0095): a plugin trigger
        // event starts each rule listening to that exact `(installation_id, trigger)`
        // whose live evaluated input parameters match `inputs_json`.
        Fired::Plugin {
            installation_id,
            trigger,
            inputs_json,
            ..
        } => automation
            .rules
            .iter()
            .enumerate()
            .filter(|(_, rule)| {
                rule.triggers.iter().any(|idx| {
                    let Some(
                        t @ Trigger::Plugin {
                            installation_id: id,
                            trigger: tr,
                            ..
                        },
                    ) = automation.when.get(*idx)
                    else {
                        return false;
                    };
                    if id != installation_id || tr != trigger {
                        return false;
                    }
                    evaluate_plugin_trigger_inputs(t, &env, &snapshot, catalog)
                        .is_some_and(|evaluated| evaluated == *inputs_json)
                })
            })
            .map(|(index, _)| index)
            .collect(),
        _ => Vec::new(),
    };
    let mut bindings = match fired {
        Fired::Plugin {
            installation_id,
            trigger,
            payload,
            ..
        } => {
            let payload_ty = catalog
                .trigger(installation_id, trigger)
                .map_or(Type::Dict, |found| found.payload.clone());
            let trigger_dynamic = crate::dsl::from_plugin(payload, &payload_ty)
                .map_err(|error| Failure::one(Part::Definition, error))?;
            Bindings::values_with_trigger(
                snapshot,
                now,
                trigger_dynamic,
                (Value::Object(serde_json::Map::new()), Type::Dict),
            )
            .map_err(|error| Failure::one(Part::Definition, error))?
        }
        _ => Bindings::values(
            snapshot,
            now,
            &fired.script_value(),
            (Value::Object(serde_json::Map::new()), Type::Dict),
        )
        .map_err(|error| Failure::one(Part::Definition, error))?,
    };
    let mut fn_map: BTreeMap<&str, &RuleFunction> = BTreeMap::new();
    for func in &automation.functions {
        fn_map.entry(func.name.as_str()).or_insert(func);
    }
    let rule_scopes: Vec<Option<ScopeRule>> = automation
        .rules
        .iter()
        .map(|rule| Some(scope_of(automation, rule, &env, catalog)))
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
