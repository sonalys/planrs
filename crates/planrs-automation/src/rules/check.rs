use std::collections::{BTreeMap, BTreeSet};

use planrs_richtext::expression::{Expression, ItemField, ValueNode};

use crate::analysis::{
    Analysis, Problem, RESERVED_NAMES, answer_name_problem, block_append, expected_value,
    is_identifier,
};
use crate::dsl::document::{
    check_rule_document_in, column_name, generate, is_item_name, value_name, values, within_limits,
};
use crate::dsl::header::{Event, HeaderContext, When, check_header};
use crate::dsl::scope::{Rule as ScopeRule, origin_of};
use crate::dsl::{Env, PluginUse, Plugins, Severity, Type};
use crate::engine;
use crate::model::{
    Automation, COMMENT_WRITABLE_FIELDS, ConditionBoundError, ConditionExpr, ENTRY_FIELDS, Handle,
    Location, MAX_ACTION_DEPTH, MAX_AUTOMATION_CONDITION_NODES, MAX_CONDITION_DEPTH,
    MAX_CONDITION_NODES, MAX_EXPANDED_ACTIONS, MAX_FUNCTIONS, MAX_RULE_CONDITION_NODES, Part,
    RECURRING_TASK_WRITABLE_FIELDS, Rule, RuleAction, RuleFunction, Slot, Target, Trigger,
};

use super::{action_documents, documents, env_of, targets, trigger};
pub const MAX_RULES: usize = 16;
const MAX_SCHEDULES_UNTIL_T3: usize = 1;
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
struct Checking<'a> {
    automation: &'a Automation,
    env: Env,
    plugins: Plugins<'a>,
    problems: Vec<Problem>,
    calls: Vec<PluginUse>,
    owner_condition_nodes: usize,
    total_condition_nodes: usize,
}
#[derive(Clone)]
struct Written {
    action: usize,
    location: Location,
    sets: bool,
    resolved: bool,
    name: String,
    origin_fn: Option<String>,
}
fn is_valid_function_name(name: &str) -> bool {
    is_identifier(name)
        && !RESERVED_NAMES.contains(&name)
        && !matches!(name, "on" | "null")
        && !name.starts_with("__")
        && engine::usable_name(name)
}
fn action_invokes(actions: &[RuleAction], outer: Option<usize>, out: &mut Vec<(usize, String)>) {
    for (index, action) in actions.iter().enumerate() {
        let at = outer.unwrap_or(index);
        match action {
            RuleAction::Invoke { function, .. } => out.push((at, function.clone())),
            RuleAction::ForEach { then, .. } => action_invokes(then, Some(at), out),
            RuleAction::If {
                then, else_then, ..
            } => {
                action_invokes(then, Some(at), out);
                action_invokes(else_then, Some(at), out);
            }
            RuleAction::Set { .. }
            | RuleAction::Append { .. }
            | RuleAction::Call { .. }
            | RuleAction::Let { .. }
            | RuleAction::Notify { .. } => {}
        }
    }
}
fn max_action_depth(actions: &[RuleAction]) -> usize {
    actions
        .iter()
        .map(|action| match action {
            RuleAction::Set { .. }
            | RuleAction::Append { .. }
            | RuleAction::Call { .. }
            | RuleAction::Let { .. }
            | RuleAction::Invoke { .. }
            | RuleAction::Notify { .. } => 1,
            RuleAction::ForEach { then, .. } => 1 + max_action_depth(then),
            RuleAction::If {
                then, else_then, ..
            } => 1 + max_action_depth(then).max(max_action_depth(else_then)),
        })
        .max()
        .unwrap_or(0)
}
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
pub(super) fn derive_function_scopes(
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
                let shared_payload = if list.iter().all(|s| s.trigger_payload.is_some()) {
                    let mut common: Option<BTreeMap<String, Type>> = None;
                    let mut all_records = true;
                    for s in list {
                        if let Some(Type::Record { fields }) = s.trigger_payload.as_ref() {
                            match &mut common {
                                None => common = Some(fields.clone()),
                                Some(shared) => {
                                    shared.retain(|k, ty| fields.get(k) == Some(ty));
                                }
                            }
                        } else {
                            all_records = false;
                            break;
                        }
                    }
                    Some(if all_records {
                        common.map_or(Type::Dict, |fields| Type::Record { fields })
                    } else {
                        Type::Dict
                    })
                } else {
                    None
                };
                let plugin_triggers = if shared_payload.is_some() {
                    list.iter()
                        .flat_map(|s| s.plugin_triggers.iter().cloned())
                        .collect()
                } else {
                    Vec::new()
                };
                ScopeRule {
                    scope: shared_scope,
                    schedule: list.iter().any(|s| s.schedule),
                    server: list.iter().any(|s| s.is_server()),
                    zoned: list.iter().any(|s| s.zoned),
                    item: None,
                    formula: false,
                    trigger_payload: shared_payload,
                    plugin_triggers,
                }
            }
        };
        out.insert(func.name.clone(), scope);
    }
    out
}
fn expanded_stats(
    actions: &[RuleAction],
    fn_stats: &BTreeMap<&str, (usize, usize)>,
) -> (usize, usize) {
    let mut total_cost: usize = 0;
    let mut max_depth: usize = 0;
    for action in actions {
        let (cost, depth) = match action {
            RuleAction::Set { .. }
            | RuleAction::Append { .. }
            | RuleAction::Call { .. }
            | RuleAction::Let { .. }
            | RuleAction::Notify { .. } => (1, 1),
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
            RuleAction::Invoke { function, .. } => match fn_stats.get(function.as_str()) {
                Some(&(fc, fd)) => (1_usize.saturating_add(fc), 1_usize.saturating_add(fd)),
                None => (1, 1),
            },
        };
        total_cost = total_cost.saturating_add(cost);
        max_depth = max_depth.max(depth);
    }
    (total_cost, max_depth)
}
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
    fn document(
        &mut self,
        (owner, part): (CheckOwner<'_>, Part),
        document: &Expression,
        (scope, item, env): (&ScopeRule, Option<&str>, &Env),
        expected: Option<&Type>,
        call: bool,
    ) -> Type {
        self.document_with_empty_hint(
            (owner, part),
            document,
            (scope, item, env),
            expected,
            call,
            None,
        )
    }
    fn write_value_document(
        &mut self,
        (owner, part): (CheckOwner<'_>, Part),
        document: &Expression,
        (scope, item, env): (&ScopeRule, Option<&str>, &Env),
        expected: Option<&Type>,
    ) -> Type {
        self.document_with_empty_hint(
            (owner, part),
            document,
            (scope, item, env),
            expected,
            false,
            Some("Connect a value to write"),
        )
    }
    fn document_with_empty_hint(
        &mut self,
        (owner, part): (CheckOwner<'_>, Part),
        document: &Expression,
        (scope, item, env): (&ScopeRule, Option<&str>, &Env),
        expected: Option<&Type>,
        call: bool,
        empty_hint: Option<&str>,
    ) -> Type {
        let checked =
            check_rule_document_in(document, item, env, expected, self.plugins, call, scope);
        let ty = checked.ty;
        self.problems.extend(
            checked
                .diagnostics
                .into_iter()
                .filter(|diagnostic| diagnostic.severity == Severity::Error)
                .map(|diagnostic| {
                    let message = if diagnostic.message == "Write an expression" {
                        empty_hint.map_or(diagnostic.message, str::to_owned)
                    } else {
                        diagnostic.message
                    };
                    owner.problem(part, message)
                }),
        );
        if within_limits(document).is_ok() {
            let generated = generate(document, item);
            if generated.problems_in(true).is_empty() {
                let read = crate::dsl::read_rule_with_calls(
                    &generated.rhai,
                    env,
                    expected,
                    self.plugins,
                    call,
                    scope,
                    item,
                );
                self.calls.extend(read.calls);
            }
        }
        ty
    }
    fn condition_expr(
        &mut self,
        (owner, part): (CheckOwner<'_>, Part),
        condition: &ConditionExpr,
        (scope, item, env): (&ScopeRule, Option<&str>, &Env),
    ) {
        match condition.check_bounds(MAX_CONDITION_DEPTH, MAX_CONDITION_NODES) {
            Ok(nodes) => {
                self.owner_condition_nodes = self.owner_condition_nodes.saturating_add(nodes);
                self.total_condition_nodes = self.total_condition_nodes.saturating_add(nodes);
                if self.owner_condition_nodes > MAX_RULE_CONDITION_NODES {
                    self.problems.push(owner.problem(
                        part,
                        format!(
                            "exceeds maximum of {MAX_RULE_CONDITION_NODES} total condition nodes"
                        ),
                    ));
                    return;
                }
                if self.total_condition_nodes > MAX_AUTOMATION_CONDITION_NODES {
                    self.problems.push(owner.problem(
                        part,
                        format!(
                            "exceeds maximum of {MAX_AUTOMATION_CONDITION_NODES} condition nodes in one automation"
                        ),
                    ));
                    return;
                }
            }
            Err(ConditionBoundError::Depth) => {
                self.problems.push(owner.problem(
                    part,
                    format!("exceeds maximum depth of {MAX_CONDITION_DEPTH}"),
                ));
                return;
            }
            Err(ConditionBoundError::Nodes) => {
                self.problems.push(owner.problem(
                    part,
                    format!("exceeds maximum of {MAX_CONDITION_NODES} condition nodes"),
                ));
                return;
            }
        }
        let mut docs = Vec::new();
        condition.expressions(&mut docs);
        for doc in docs {
            self.document_with_empty_hint(
                (owner, part),
                doc,
                (scope, item, env),
                None,
                false,
                Some("Connect a comparison value"),
            );
        }
    }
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
                    if let Type::List { item: Some(ty), .. } = list.ty() {
                        env.insert(item.to_owned(), *ty);
                    }
                    env
                }
                None => rule_env.clone(),
            };
            let item = each.map(|(item, _)| item);
            match action {
                RuleAction::Set { target, value, .. }
                | RuleAction::Append { target, value, .. } => {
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
                                let locations = if append {
                                    vec![members_loc]
                                } else {
                                    let mut locs = list.list_locations(None).unwrap_or_default();
                                    locs.push(members_loc);
                                    locs
                                };
                                (target_name, locations, list.ty(), false, true)
                            } else if !append
                                && let Some(list) = self.automation.context.get(&target_name)
                                && list.is_table_in_page()
                                && let Some(members_loc) = list.members_location()
                            {
                                let mut locs = list.list_locations(None).unwrap_or_default();
                                locs.push(members_loc);
                                (target_name, locs, list.ty(), false, true)
                            } else if let Some(list) = self.automation.context.get(&target_name)
                                && list.is_comments_in_page()
                                && let Some(members_loc) = list.members_location()
                            {
                                if !append {
                                    self.problems.push(owner.problem(
                                        part,
                                        format!(
                                            "cannot replace {target_name} wholesale: use Add item (append) to post a comment or reply"
                                        ),
                                    ));
                                    self.write_value_document(
                                        (owner, part),
                                        value,
                                        (scope, item, &env),
                                        None,
                                    );
                                    continue;
                                }
                                let value_ty = self.write_value_document(
                                    (owner, part),
                                    value,
                                    (scope, item, &env),
                                    None,
                                );
                                match &value_ty {
                                    Type::String | Type::Any | Type::Dict => {}
                                    Type::Record { fields } => {
                                        if let Some(body_ty) = fields.get("body") {
                                            if !matches!(body_ty, Type::String | Type::Any) {
                                                self.problems.push(owner.problem(
                                                    part,
                                                    format!(
                                                        "comment 'body' must be text, not {}",
                                                        body_ty.name()
                                                    ),
                                                ));
                                            }
                                        } else {
                                            self.problems.push(owner.problem(
                                                part,
                                                "a comment object needs a 'body' text field",
                                            ));
                                        }
                                        if let Some(reply_ty) = fields.get("reply_to")
                                            && !matches!(
                                                reply_ty,
                                                Type::String | Type::Nothing | Type::Any
                                            )
                                        {
                                            self.problems.push(owner.problem(
                                                part,
                                                format!(
                                                    "comment 'reply_to' must be text, not {}",
                                                    reply_ty.name()
                                                ),
                                            ));
                                        }
                                        for key in fields.keys() {
                                            if !matches!(key.as_str(), "body" | "reply_to") {
                                                self.problems.push(owner.problem(
                                                    part,
                                                    format!(
                                                        "a comment write has no field '{key}' (expected 'body' and optional 'reply_to')"
                                                    ),
                                                ));
                                            }
                                        }
                                    }
                                    other => {
                                        self.problems.push(owner.problem(
                                            part,
                                            format!(
                                                "posting to {target_name} needs text or {{ body, reply_to? }}, not {}",
                                                other.name()
                                            ),
                                        ));
                                    }
                                }
                                written.push(Written {
                                    action: at,
                                    location: members_loc,
                                    sets: false,
                                    resolved: true,
                                    name: target_name,
                                    origin_fn: owner.origin_fn(),
                                });
                                continue;
                            } else if let Some(handle) = self.automation.context.get(&target_name)
                                && handle.is_poll_field_in_page()
                            {
                                if !handle.is_writable_poll_closed() {
                                    self.problems.push(owner.problem(
                                        part,
                                        format!("{target_name} is read-only and cannot be written"),
                                    ));
                                    self.write_value_document(
                                        (owner, part),
                                        value,
                                        (scope, item, &env),
                                        None,
                                    );
                                    continue;
                                }
                                let Some(slot) = self.automation.slot_at(&target_name) else {
                                    continue;
                                };
                                (target_name, vec![slot.location()], slot.ty(), true, true)
                            } else if let Some(list) = self.automation.context.get(&target_name)
                                && list.is_recurring_in_page()
                                && let Some(members_loc) = list.members_location()
                            {
                                if !append {
                                    self.problems.push(owner.problem(
                                        part,
                                        format!(
                                            "cannot replace {target_name} wholesale: use Add item (append) to add a recurring task"
                                        ),
                                    ));
                                    self.write_value_document(
                                        (owner, part),
                                        value,
                                        (scope, item, &env),
                                        None,
                                    );
                                    continue;
                                }
                                let value_ty = self.write_value_document(
                                    (owner, part),
                                    value,
                                    (scope, item, &env),
                                    None,
                                );
                                match &value_ty {
                                    Type::String | Type::Any | Type::Dict => {}
                                    Type::Record { fields } => {
                                        if let Some(title_ty) = fields.get("title") {
                                            if !matches!(title_ty, Type::String | Type::Any) {
                                                self.problems.push(owner.problem(
                                                    part,
                                                    format!(
                                                        "recurring task 'title' must be text, not {}",
                                                        title_ty.name()
                                                    ),
                                                ));
                                            }
                                        } else {
                                            self.problems.push(owner.problem(
                                                part,
                                                "a recurring task object needs a 'title' text field",
                                            ));
                                        }
                                        if let Some(sched_ty) = fields.get("schedule")
                                            && !matches!(
                                                sched_ty,
                                                Type::Dict
                                                    | Type::Record { .. }
                                                    | Type::String
                                                    | Type::Nothing
                                                    | Type::Any
                                            )
                                        {
                                            self.problems.push(owner.problem(
                                                part,
                                                format!(
                                                    "recurring task 'schedule' must be a cron string or schedule object, not {}",
                                                    sched_ty.name()
                                                ),
                                            ));
                                        }
                                        for str_key in
                                            ["schedule_mode", "rotation_mode", "pool_mode"]
                                        {
                                            if let Some(ft) = fields.get(str_key)
                                                && !matches!(
                                                    ft,
                                                    Type::String | Type::Nothing | Type::Any
                                                )
                                            {
                                                self.problems.push(owner.problem(
                                                    part,
                                                    format!(
                                                        "recurring task '{str_key}' must be text, not {}",
                                                        ft.name()
                                                    ),
                                                ));
                                            }
                                        }
                                        if let Some(assignees_ty) = fields.get("assignees") {
                                            let valid = match assignees_ty {
                                                Type::Nothing | Type::Any => true,
                                                Type::List { item, .. } => {
                                                    item.as_ref().is_none_or(|inner| {
                                                        matches!(
                                                            inner.as_ref(),
                                                            Type::User | Type::String | Type::Any
                                                        )
                                                    })
                                                }
                                                _ => false,
                                            };
                                            if !valid {
                                                self.problems.push(owner.problem(
                                                    part,
                                                    format!(
                                                        "recurring task 'assignees' must be a list of users, not {}",
                                                        assignees_ty.name()
                                                    ),
                                                ));
                                            }
                                        }
                                        if let Some(rot_ty) = fields.get("rotate_after")
                                            && !matches!(
                                                rot_ty,
                                                Type::Integer
                                                    | Type::Float
                                                    | Type::Nothing
                                                    | Type::Any
                                            )
                                        {
                                            self.problems.push(owner.problem(
                                                part,
                                                format!(
                                                    "recurring task 'rotate_after' must be a whole number, not {}",
                                                    rot_ty.name()
                                                ),
                                            ));
                                        }
                                        for key in fields.keys() {
                                            if !RECURRING_TASK_WRITABLE_FIELDS
                                                .contains(&key.as_str())
                                            {
                                                self.problems.push(owner.problem(
                                                    part,
                                                    format!(
                                                        "a recurring task write has no field '{key}' (expected title and optional schedule, schedule_mode, rotation_mode, pool_mode, assignees, rotate_after)"
                                                    ),
                                                ));
                                            }
                                        }
                                    }
                                    other => {
                                        self.problems.push(owner.problem(
                                            part,
                                            format!(
                                                "adding a task to {target_name} needs text or {{ title, schedule?, schedule_mode?, rotation_mode?, pool_mode?, assignees?, rotate_after? }}, not {}",
                                                other.name()
                                            ),
                                        ));
                                    }
                                }
                                written.push(Written {
                                    action: at,
                                    location: members_loc,
                                    sets: false,
                                    resolved: true,
                                    name: target_name,
                                    origin_fn: owner.origin_fn(),
                                });
                                continue;
                            } else if let Some(handle) = self.automation.context.get(&target_name)
                                && handle.is_recurring_task_in_page()
                            {
                                self.problems.push(owner.problem(
                                    part,
                                    format!(
                                        "writes {target_name}, which holds several values: write one of its writable fields"
                                    ),
                                ));
                                self.write_value_document(
                                    (owner, part),
                                    value,
                                    (scope, item, &env),
                                    None,
                                );
                                continue;
                            } else if let Some(handle) = self.automation.context.get(&target_name)
                                && handle.is_recurring_task_field_in_page()
                            {
                                if !handle.is_writable_recurring_task_field() {
                                    self.problems.push(owner.problem(
                                        part,
                                        format!("{target_name} is read-only and cannot be written"),
                                    ));
                                    self.write_value_document(
                                        (owner, part),
                                        value,
                                        (scope, item, &env),
                                        None,
                                    );
                                    continue;
                                }
                                let Some(slot) = self.automation.slot_at(&target_name) else {
                                    continue;
                                };
                                if slot.name.trim() == "schedule" {
                                    if append {
                                        self.problems
                                            .push(owner.problem(part, block_append(&target_name)));
                                    }
                                    let value_ty = self.write_value_document(
                                        (owner, part),
                                        value,
                                        (scope, item, &env),
                                        None,
                                    );
                                    if !matches!(
                                        value_ty,
                                        Type::Dict | Type::Record { .. } | Type::String | Type::Any
                                    ) {
                                        self.problems.push(owner.problem(
                                            part,
                                            format!(
                                                "{target_name} needs a cron string or schedule object, not {}",
                                                value_ty.name()
                                            ),
                                        ));
                                    }
                                    written.push(Written {
                                        action: at,
                                        location: slot.location(),
                                        sets: !append,
                                        resolved: true,
                                        name: target_name,
                                        origin_fn: owner.origin_fn(),
                                    });
                                    continue;
                                }
                                let is_scalar = slot.name.trim() != "assignees";
                                (
                                    target_name,
                                    vec![slot.location()],
                                    slot.ty(),
                                    is_scalar,
                                    true,
                                )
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
                                        self.write_value_document(
                                            (owner, part),
                                            value,
                                            (scope, item, &env),
                                            None,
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
                            if list.is_comments_in_page()
                                && !COMMENT_WRITABLE_FIELDS.contains(&key.as_str())
                            {
                                self.problems.push(owner.problem(
                                    part,
                                    format!(
                                        "{item_name}.{key} is read-only (only 'resolved' can be set on comments)"
                                    ),
                                ));
                                self.write_value_document(
                                    (owner, part),
                                    value,
                                    (scope, item, &env),
                                    None,
                                );
                                continue;
                            }
                            if list.is_recurring_in_page() {
                                if !RECURRING_TASK_WRITABLE_FIELDS.contains(&key.as_str()) {
                                    self.problems.push(owner.problem(
                                        part,
                                        format!(
                                            "{item_name}.{key} is read-only (only title, schedule, schedule_mode, rotation_mode, pool_mode, assignees, rotate_after can be set)"
                                        ),
                                    ));
                                    self.write_value_document(
                                        (owner, part),
                                        value,
                                        (scope, item, &env),
                                        None,
                                    );
                                    continue;
                                }
                                if key == "schedule" {
                                    let target_label = format!("{item_name}.{key}");
                                    if append {
                                        self.problems
                                            .push(owner.problem(part, block_append(&target_label)));
                                    }
                                    let value_ty = self.write_value_document(
                                        (owner, part),
                                        value,
                                        (scope, item, &env),
                                        None,
                                    );
                                    if !matches!(
                                        value_ty,
                                        Type::Dict | Type::Record { .. } | Type::String | Type::Any
                                    ) {
                                        self.problems.push(owner.problem(
                                            part,
                                            format!(
                                                "{target_label} needs a cron string or schedule object, not {}",
                                                value_ty.name()
                                            ),
                                        ));
                                    }
                                    let origin_fn = owner.origin_fn();
                                    for loc in locations {
                                        written.push(Written {
                                            action: at,
                                            location: loc,
                                            sets: !append,
                                            resolved: true,
                                            name: target_label.clone(),
                                            origin_fn: origin_fn.clone(),
                                        });
                                    }
                                    continue;
                                }
                            }
                            let ty = match list.ty() {
                                Type::List {
                                    item: Some(record), ..
                                } => match *record {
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
                                        !slot.typed
                                            && (ENTRY_FIELDS.contains(&slot.name.trim())
                                                || COMMENT_WRITABLE_FIELDS
                                                    .contains(&slot.name.trim())
                                                || (RECURRING_TASK_WRITABLE_FIELDS
                                                    .contains(&slot.name.trim())
                                                    && slot.name.trim() != "assignees"))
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
                    self.write_value_document(
                        (owner, part),
                        value,
                        (scope, item, &env),
                        expected.as_ref(),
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
                    ..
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
                RuleAction::Call { value, name, .. } => {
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
                RuleAction::Let { name, value, .. } => {
                    if each.is_some() {
                        self.problems.push(
                            owner.problem(part, "A Let binding is not supported inside a For each"),
                        );
                        continue;
                    }
                    let ty = self.document((owner, part), value, (scope, item, &env), None, false);
                    if let Some(why) = answer_name_problem(name, rule_env, self.plugins) {
                        self.problems.push(owner.problem(part, why));
                    } else {
                        rule_env.insert(name.clone(), ty);
                    }
                }
                RuleAction::If {
                    condition,
                    then,
                    else_then,
                    ..
                } => {
                    if formula {
                        self.problems.push(owner.problem(
                            part,
                            "A formula holds assignments only: conditional branches belong in a \
                             rule (on … { … })",
                        ));
                        continue;
                    }
                    self.condition_expr((owner, part), condition, (scope, item, &env));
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
                RuleAction::Invoke { function, .. } => {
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
                RuleAction::Notify {
                    title,
                    body,
                    recipient,
                    action_label,
                    link,
                    ..
                } => {
                    if formula {
                        self.problems.push(owner.problem(
                            part,
                            "A formula holds assignments only: sending a notification belongs in a \
                             rule (on … { … })",
                        ));
                        continue;
                    }
                    if each.is_some() {
                        self.problems.push(
                            owner.problem(part, "A Notify action cannot run inside a For each"),
                        );
                        continue;
                    }
                    self.document_with_empty_hint(
                        (owner, part),
                        title,
                        (scope, item, &env),
                        None,
                        false,
                        Some("Enter or connect a notification title"),
                    );
                    if let Some(body) = body {
                        self.document((owner, part), body, (scope, item, &env), None, false);
                    }
                    if let Some(recipient) = recipient {
                        let expected_recipients = Type::list(Some(Type::User));
                        self.document(
                            (owner, part),
                            recipient,
                            (scope, item, &env),
                            Some(&expected_recipients),
                            false,
                        );
                    }
                    if let Some(action_label) = action_label {
                        self.document(
                            (owner, part),
                            action_label,
                            (scope, item, &env),
                            None,
                            false,
                        );
                    }
                    if let Some(crate::model::NotificationLink::Expression(link_expr)) = link {
                        self.document(
                            (owner, part),
                            link_expr,
                            (scope, item, &env),
                            Some(&Type::Reference),
                            false,
                        );
                    }
                }
            }
        }
    }
}
fn referenced_identifiers(rhai: &str) -> BTreeSet<&str> {
    let bytes = rhai.as_bytes();
    let mut out = BTreeSet::new();
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if b == b'"' {
            i += 1;
            while i < bytes.len() {
                if bytes[i] == b'\\' {
                    i += 2;
                } else if bytes[i] == b'"' {
                    i += 1;
                    break;
                } else {
                    i += 1;
                }
            }
            continue;
        }
        if b.is_ascii_alphabetic() || b == b'_' {
            let start = i;
            let preceded_by_dot = start > 0 && bytes[start - 1] == b'.';
            i += 1;
            while i < bytes.len() && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_') {
                i += 1;
            }
            if !preceded_by_dot {
                out.insert(&rhai[start..i]);
            }
            continue;
        }
        i += 1;
    }
    out
}
fn formula_reads(rule: &Rule, problems: &mut Vec<Problem>) {
    let mut let_reads: BTreeMap<&str, BTreeSet<String>> = BTreeMap::new();
    let expand_reads = |expr: &Expression, let_reads: &BTreeMap<&str, BTreeSet<String>>| {
        let mut read: BTreeSet<String> = values(expr).iter().map(value_name).collect();
        if !let_reads.is_empty() && within_limits(expr).is_ok() {
            let rhai = generate(expr, None).rhai;
            for ident in referenced_identifiers(&rhai) {
                if let Some(transitive) = let_reads.get(ident) {
                    read.extend(transitive.iter().cloned());
                }
            }
        }
        read
    };
    let mut assignments: Vec<(usize, String, &Expression, BTreeSet<String>)> = Vec::new();
    for (index, action) in rule.then.iter().enumerate() {
        match action {
            RuleAction::Let { name, value, .. } => {
                let reads = expand_reads(value, &let_reads);
                let_reads.insert(name.as_str(), reads);
            }
            RuleAction::Set {
                target: Target::Value(target),
                value,
                ..
            } => {
                let reads = expand_reads(value, &let_reads);
                assignments.push((index, value_name(target), value, reads));
            }
            _ => {}
        }
    }
    for (index, _, _, read) in &assignments {
        for (other, target, written, _) in &assignments {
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
    for name in automation.other_page_values.keys() {
        env.entry(name.clone()).or_insert(Type::Any);
    }
    let mut checking = Checking {
        automation,
        env,
        plugins,
        problems: Vec::new(),
        calls: Vec::new(),
        owner_condition_nodes: 0,
        total_condition_nodes: 0,
    };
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
    let mut visit_state: BTreeMap<&str, u8> = BTreeMap::new();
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
                        plugins: Some(checking.plugins.catalog),
                        lenient_plugins: checking.plugins.lenient,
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
                    Some(header.rule_with(checking.plugins))
                } else {
                    None
                }
            }
        };
        rule_scopes.push(scope);
    }
    let fn_scopes = derive_function_scopes(automation, &rule_scopes);
    let mut fn_writes: BTreeMap<String, Vec<Written>> = BTreeMap::new();
    let mut fn_calls: BTreeMap<String, Option<(String, String)>> = BTreeMap::new();
    for &name in &topo_order {
        let Some(func) = fn_map.get(name) else {
            continue;
        };
        checking.owner_condition_nodes = 0;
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
        let calls_start = checking.calls.len();
        checking.actions(
            CheckOwner::Function(name),
            &func.then,
            (&scope, None, None, &mut func_env),
            (&fn_map, &fn_writes),
            &mut written,
            1,
        );
        fn_calls.insert(
            name.to_owned(),
            checking
                .calls
                .get(calls_start)
                .map(|call| (call.installation_id.clone(), call.function.clone())),
        );
        fn_writes.insert(name.to_owned(), written);
    }
    let mut writes: Vec<(usize, Vec<Written>)> = Vec::new();
    for (index, rule) in rules.iter().enumerate() {
        let Some(scope) = rule_scopes[index].as_ref() else {
            analysis.rule_writes.push(BTreeSet::new());
            continue;
        };
        checking.owner_condition_nodes = 0;
        let mut env = checking.env.clone();
        let calls_start = checking.calls.len();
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
            checking.condition_expr(
                (CheckOwner::Rule(index), part),
                condition,
                (scope, None, &env),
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
        let first_plugin = checking
            .calls
            .get(calls_start)
            .map(|call| (call.installation_id.clone(), call.function.clone()))
            .or_else(|| {
                let mut reachable = BTreeSet::new();
                collect_reachable_functions(&rule.then, &fn_map, &mut reachable);
                reachable
                    .into_iter()
                    .find_map(|name| fn_calls.get(name).and_then(Clone::clone))
            });
        if let Some((installation_id, function)) = first_plugin
            && (scope.formula
                || rule.triggers.iter().any(|&idx| {
                    automation
                        .when
                        .get(idx)
                        .is_some_and(Trigger::runs_on_device)
                }))
        {
            let plugin_label = checking
                .plugins
                .catalog
                .plugin(&installation_id)
                .map_or("a missing plugin", |plugin| plugin.name.as_str());
            checking.problems.push(Problem::in_rule(
                index,
                Part::Header,
                format!(
                    "calls {plugin_label}.{function}: a plugin can only be used on a schedule or plugin trigger"
                ),
            ));
        }
        if rule.then.is_empty() {
            checking
                .problems
                .push(Problem::in_rule(index, Part::Definition, "needs an action"));
        }
        if scope.formula {
            formula_reads(rule, &mut checking.problems);
        }
        if scope.is_server()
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
            let subject = if scope.schedule {
                "a schedule"
            } else if !scope.plugin_triggers.is_empty() {
                "a plugin trigger"
            } else {
                "a scheduled block trigger"
            };
            checking.problems.push(Problem::in_rule(
                index,
                Part::Header,
                format!("{subject} can use only this page's own values, not another page's"),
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
            .map(|call| (call.installation_id.clone(), call.function.clone())),
    );
    problems.extend(checking.problems);
}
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
        Part::Context(_) => Problem {
            part: Part::Definition,
            ..problem
        },
        _ => problem,
    }
}
