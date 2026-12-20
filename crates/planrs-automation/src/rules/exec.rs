use std::collections::{BTreeMap, BTreeSet, HashSet, VecDeque};

use planrs_richtext::expression::{
    Expression, ItemField, Of, Part as TemplatePart, Piece, ValueAt, ValueNode,
};
use serde_json::{Value, json};

use crate::analysis::Problem;
use crate::dsl::Rewrite;
use crate::dsl::document::{Generated, RunError, column_name, generate, value_name, within_limits};
use crate::dsl::header::{HeaderContext, check_header};
use crate::dsl::rewrite_in;
use crate::dsl::scope::{Part as ScopePart, Rule as ScopeRule, origin_of};
use crate::dsl::{Env, Plugins, Type};
use crate::engine::{self, Bindings, Item, change_name, dynamic_preview};
use crate::model::{
    Automation, BlockEventKind, ConditionExpr, Handle, Location, MAX_ACTION_DEPTH, Members,
    NotificationLink, Part, Rule, RuleAction, RuleFunction, Slot, StoredFlowGraph, Target,
    TraceMeta, Trigger,
};
use crate::plugins::{
    PluginCatalog, PluginTriggerSubscriptionKey, RecordedPluginCall, canonical_trigger_inputs,
};
use crate::run::{
    Combined, EmittedNotification, Failure, Fired, MAX_NOTIFICATION_ACTION_LABEL_CHARS,
    MAX_NOTIFICATION_BODY_CHARS, MAX_NOTIFICATION_TITLE_CHARS, Outcome, PlannedTarget, RuleRun,
    Values, combine_write, eval_block_event_payload, gained, items_of, trigger_matches_change,
};
use crate::trace::{StepRecord, TraceBranch, TraceCollector, TraceStepKind, TraceStepStatus};
use crate::triggers::{
    AutomationTriggerSubscription, FiredTriggerPayload, TriggerMatchScope, TriggerOwnerKind,
    TriggerRegistry,
};

use super::check::derive_function_scopes;
use super::env_of;
use super::loop_trace::{LoopTraceIndex, exec_root_loop_plan, verify_loop_plan};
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
type MemberList<'a> = &'a [BTreeMap<String, Slot>];
fn lists_of<'a>(
    (members, before): (&'a Members, &'a Members),
    name: &str,
) -> (MemberList<'a>, MemberList<'a>) {
    let now = members.get(name).map_or(&[][..], Vec::as_slice);
    let was = before.get(name).map_or(now, Vec::as_slice);
    (now, was)
}
#[derive(Clone, Copy, Default)]
struct ScopeMask(u8);

impl ScopeMask {
    const WHOLE: u8 = 1 << 0;
    const OLD: u8 = 1 << 1;
    const ADDED: u8 = 1 << 2;
    const REMOVED: u8 = 1 << 3;
    const EDITED: u8 = 1 << 4;

    const fn bit(part: ScopePart) -> u8 {
        match part {
            ScopePart::Whole => Self::WHOLE,
            ScopePart::Old => Self::OLD,
            ScopePart::Added => Self::ADDED,
            ScopePart::Removed => Self::REMOVED,
            ScopePart::Edited => Self::EDITED,
        }
    }

    const fn insert(&mut self, part: ScopePart) {
        self.0 |= Self::bit(part);
    }

    const fn contains(self, part: ScopePart) -> bool {
        (self.0 & Self::bit(part)) != 0
    }

    const fn is_empty(self) -> bool {
        self.0 == 0
    }

    const fn difference(self, other: Self) -> Self {
        Self(self.0 & !other.0)
    }
}

fn scan_pieces_for_scope(pieces: &[Piece], target: &str, mask: &mut ScopeMask) {
    let mut has_old = false;
    let mut has_added = false;
    let mut has_removed = false;
    let mut has_edited = false;
    let mut saw_bare_target = false;
    for piece in pieces {
        match piece {
            Piece::Text(text) => {
                if text.contains("old") {
                    has_old = true;
                }
                if text.contains("added") {
                    has_added = true;
                }
                if text.contains("removed") {
                    has_removed = true;
                }
                if text.contains("edited") {
                    has_edited = true;
                }
                if text.contains(target) {
                    saw_bare_target = true;
                }
            }
            Piece::Value(node) if value_name(node) == target => match node.of {
                None => saw_bare_target = true,
                Some(Of::Old) => mask.insert(ScopePart::Old),
                Some(Of::Added) => mask.insert(ScopePart::Added),
                Some(Of::Removed) => mask.insert(ScopePart::Removed),
                Some(Of::Edited) => mask.insert(ScopePart::Edited),
            },
            _ => {}
        }
    }
    if saw_bare_target {
        mask.insert(ScopePart::Whole);
        if has_old {
            mask.insert(ScopePart::Old);
        }
        if has_added {
            mask.insert(ScopePart::Added);
        }
        if has_removed {
            mask.insert(ScopePart::Removed);
        }
        if has_edited {
            mask.insert(ScopePart::Edited);
        }
    }
}

fn scan_expr_for_scope(expr: &Expression, target: &str, mask: &mut ScopeMask) {
    match expr {
        Expression::Code(pieces) => scan_pieces_for_scope(pieces, target, mask),
        Expression::Template(parts) => {
            for part in parts {
                match part {
                    TemplatePart::Value(node) if value_name(node) == target => match node.of {
                        None => mask.insert(ScopePart::Whole),
                        Some(Of::Old) => mask.insert(ScopePart::Old),
                        Some(Of::Added) => mask.insert(ScopePart::Added),
                        Some(Of::Removed) => mask.insert(ScopePart::Removed),
                        Some(Of::Edited) => mask.insert(ScopePart::Edited),
                    },
                    TemplatePart::Code(pieces) => scan_pieces_for_scope(pieces, target, mask),
                    _ => {}
                }
            }
        }
    }
}

fn scan_condition_for_scope(condition: &ConditionExpr, target: &str, mask: &mut ScopeMask) {
    match condition {
        ConditionExpr::Expr { expr, .. } => scan_expr_for_scope(expr, target, mask),
        ConditionExpr::And { items, .. } | ConditionExpr::Or { items, .. } => {
            for item in items {
                scan_condition_for_scope(item, target, mask);
            }
        }
        ConditionExpr::Not { item, .. } => scan_condition_for_scope(item, target, mask),
    }
}

fn scan_actions_for_scope<'a>(
    actions: &'a [RuleAction],
    functions: &'a [RuleFunction],
    target: &str,
    seen_fns: &mut HashSet<&'a str>,
    mask: &mut ScopeMask,
) {
    for action in actions {
        match action {
            RuleAction::Set { value, .. }
            | RuleAction::Append { value, .. }
            | RuleAction::Call { value, .. }
            | RuleAction::Let { value, .. } => scan_expr_for_scope(value, target, mask),
            RuleAction::ForEach { list, then, .. } => {
                scan_expr_for_scope(list, target, mask);
                scan_actions_for_scope(then, functions, target, seen_fns, mask);
            }
            RuleAction::If {
                condition,
                then,
                else_then,
                ..
            } => {
                scan_condition_for_scope(condition, target, mask);
                scan_actions_for_scope(then, functions, target, seen_fns, mask);
                scan_actions_for_scope(else_then, functions, target, seen_fns, mask);
            }
            RuleAction::Invoke { function, .. } => {
                if seen_fns.insert(function.as_str())
                    && let Some(found) = functions.iter().find(|item| item.name == *function)
                {
                    scan_actions_for_scope(&found.then, functions, target, seen_fns, mask);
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
                scan_expr_for_scope(title, target, mask);
                if let Some(expr) = body {
                    scan_expr_for_scope(expr, target, mask);
                }
                if let Some(expr) = recipient {
                    scan_expr_for_scope(expr, target, mask);
                }
                if let Some(expr) = action_label {
                    scan_expr_for_scope(expr, target, mask);
                }
                if let Some(NotificationLink::Expression(expr)) = link {
                    scan_expr_for_scope(expr, target, mask);
                }
            }
        }
    }
}

fn needed_parts_in_conditions(conditions: &[ConditionExpr], target: &str) -> ScopeMask {
    let mut mask = ScopeMask::default();
    for condition in conditions {
        scan_condition_for_scope(condition, target, &mut mask);
    }
    mask
}

fn needed_parts_in_actions(
    actions: &[RuleAction],
    functions: &[RuleFunction],
    target: &str,
) -> ScopeMask {
    let mut mask = ScopeMask::default();
    let mut seen_fns = HashSet::new();
    scan_actions_for_scope(actions, functions, target, &mut seen_fns, &mut mask);
    mask
}

fn items(
    values: &Values<'_>,
    lists: (&Members, &Members),
    name: &str,
    part: ScopePart,
    scoped: bool,
) -> Vec<(BTreeMap<String, Slot>, Item)> {
    let (now, was) = lists_of(lists, name);
    let same_members = std::ptr::eq(now, was);
    let plain = |now: Value| Item { now, was: None };
    match part {
        ScopePart::Whole => {
            if !scoped {
                return now
                    .iter()
                    .map(|member| (member.clone(), plain(values.member(member, false))))
                    .collect();
            }
            if same_members {
                return now
                    .iter()
                    .map(|member| {
                        (
                            member.clone(),
                            Item {
                                now: values.member(member, false),
                                was: Some(values.member(member, true)),
                            },
                        )
                    })
                    .collect();
            }
            let was_set: HashSet<&BTreeMap<String, Slot>> = was.iter().collect();
            now.iter()
                .map(|member| {
                    (
                        member.clone(),
                        Item {
                            now: values.member(member, false),
                            was: was_set
                                .contains(member)
                                .then(|| values.member(member, true)),
                        },
                    )
                })
                .collect()
        }
        ScopePart::Old => was
            .iter()
            .map(|member| (member.clone(), plain(values.member(member, true))))
            .collect(),
        ScopePart::Added => {
            if same_members {
                return Vec::new();
            }
            let was_set: HashSet<&BTreeMap<String, Slot>> = was.iter().collect();
            now.iter()
                .filter(|member| !was_set.contains(*member))
                .map(|member| (member.clone(), plain(values.member(member, false))))
                .collect()
        }
        ScopePart::Removed => {
            if same_members {
                return Vec::new();
            }
            let now_set: HashSet<&BTreeMap<String, Slot>> = now.iter().collect();
            was.iter()
                .filter(|member| !now_set.contains(*member))
                .map(|member| (member.clone(), plain(values.member(member, true))))
                .collect()
        }
        ScopePart::Edited => {
            let was_set: Option<HashSet<&BTreeMap<String, Slot>>> =
                (!same_members).then(|| was.iter().collect());
            let mut out = Vec::new();
            for member in now {
                if was_set.as_ref().is_some_and(|set| !set.contains(member)) {
                    continue;
                }
                let now_val = values.member(member, false);
                let was_val = values.member(member, true);
                if now_val != was_val {
                    out.push((
                        member.clone(),
                        Item {
                            now: now_val,
                            was: Some(was_val),
                        },
                    ));
                }
            }
            out
        }
    }
}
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
enum Held {
    Value(Value),
    Items(Vec<Item>),
}
fn change_values(
    values: &Values<'_>,
    lists: (&Members, &Members),
    name: &str,
    handle: &Handle,
    mask: ScopeMask,
) -> Vec<(String, Held)> {
    let mut out = Vec::new();
    if mask.is_empty() {
        return out;
    }
    if matches!(handle, Handle::List { .. }) {
        for part in [
            ScopePart::Whole,
            ScopePart::Old,
            ScopePart::Added,
            ScopePart::Removed,
            ScopePart::Edited,
        ] {
            if !mask.contains(part) {
                continue;
            }
            let held = items(values, lists, name, part, true)
                .into_iter()
                .map(|(_, item)| item)
                .collect();
            out.push((part_name(part, name), Held::Items(held)));
        }
        return out;
    }
    let need_old = mask.contains(ScopePart::Old);
    let need_added = mask.contains(ScopePart::Added);
    let need_removed = mask.contains(ScopePart::Removed);
    if !need_old && !need_added && !need_removed {
        return out;
    }
    let old = variable(values, lists, name, handle, true);
    if need_added || need_removed {
        let now = variable(values, lists, name, handle, false);
        let (added, removed) = match (&old, &now) {
            (Value::Object(was), Value::Object(is)) => {
                let only = |a: &serde_json::Map<String, Value>,
                            b: &serde_json::Map<String, Value>| {
                    Value::Object(
                        a.iter()
                            .filter(|(key, _)| !b.contains_key(*key))
                            .map(|(key, value)| (key.clone(), value.clone()))
                            .collect(),
                    )
                };
                (
                    need_added.then(|| only(is, was)),
                    need_removed.then(|| only(was, is)),
                )
            }
            _ => (
                need_added.then(|| Value::Array(gained(&items_of(&old), &items_of(&now)))),
                need_removed.then(|| Value::Array(gained(&items_of(&now), &items_of(&old)))),
            ),
        };
        if need_old {
            out.push((part_name(ScopePart::Old, name), Held::Value(old)));
        }
        if let Some(added) = added {
            out.push((part_name(ScopePart::Added, name), Held::Value(added)));
        }
        if let Some(removed) = removed {
            out.push((part_name(ScopePart::Removed, name), Held::Value(removed)));
        }
    } else {
        out.push((part_name(ScopePart::Old, name), Held::Value(old)));
    }
    out
}
pub(super) struct RunDoc {
    pub(super) generated: Generated,
    pub(super) ran: Rewrite,
    ast: rhai::AST,
}

impl RunDoc {
    pub(super) fn new(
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

    pub(super) fn value(&self, bindings: &mut Bindings) -> Result<rhai::Dynamic, RunError> {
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
fn failed(rule: usize, function: Option<&str>, part: Part, error: RunError) -> Failure {
    Failure {
        problems: vec![Problem {
            positions: error.positions,
            function: function.map(str::to_owned),
            ..Problem::in_rule(rule, part, error.message)
        }],
    }
}
#[derive(Debug, Clone)]
pub(super) struct FlowReadNode {
    pub(super) node_id: String,
    pub(super) parent_loop_id: Option<String>,
    base_var: String,
    of: Option<String>,
    path: Vec<String>,
    column: Option<String>,
    field: Option<String>,
}

impl FlowReadNode {
    fn matches(&self, base_var: &str, of: Option<&str>) -> bool {
        self.base_var == base_var && self.of.as_deref() == of
    }
    pub(super) fn project_preview(&self, preview: Value) -> Value {
        if !self.path.is_empty() {
            let mut cur = &preview;
            let mut ok = true;
            for key in &self.path {
                if let Some(next) = cur.as_object().and_then(|obj| obj.get(key)) {
                    cur = next;
                } else {
                    ok = false;
                    break;
                }
            }
            if ok {
                return cur.clone();
            }
            return preview;
        }
        let key = self.column.as_deref().or(self.field.as_deref());
        if let Some(key) = key {
            match &preview {
                Value::Array(items) => {
                    let projected: Vec<Value> = items
                        .iter()
                        .map(|item| {
                            item.as_object()
                                .and_then(|obj| obj.get(key))
                                .cloned()
                                .unwrap_or(Value::Null)
                        })
                        .collect();
                    return Value::Array(projected);
                }
                Value::Object(obj) => {
                    if let Some(found) = obj.get(key) {
                        return found.clone();
                    }
                }
                _ => {}
            }
        }
        preview
    }
}
#[derive(Debug, Default)]
pub(super) struct FlowReadIndex {
    nodes: Vec<FlowReadNode>,
    node_by_id: BTreeMap<String, usize>,
    inputs_by_target: BTreeMap<String, Vec<(String, String)>>,
    children_by_loop: BTreeMap<String, Vec<String>>,
}

impl FlowReadIndex {
    fn from_flow(flow: Option<&StoredFlowGraph>) -> Self {
        let Some(flow) = flow else {
            return Self::default();
        };
        let mut read_source_ids: BTreeSet<&str> = BTreeSet::new();
        for edge in &flow.edges {
            if edge.kind == "data" && edge.from_port_id == "out" && edge.to_port_id != "target" {
                read_source_ids.insert(edge.from_node_id.as_str());
            }
        }
        let mut index = Self::default();
        let mut node_kinds: BTreeMap<&str, &str> = BTreeMap::new();
        for node in &flow.nodes {
            node_kinds.insert(node.id.as_str(), node.kind.as_str());
            if let Some(parent_id) = node.parent_loop_id.as_deref().filter(|s| !s.is_empty()) {
                index
                    .children_by_loop
                    .entry(parent_id.to_owned())
                    .or_default()
                    .push(node.id.clone());
            }
            if node.kind != "value_source" || !read_source_ids.contains(node.id.as_str()) {
                continue;
            }
            if node.data.0.get("value").is_some_and(|v| !v.is_null()) {
                continue;
            }
            let Some(ref_obj) = node.data.0.get("ref").and_then(Value::as_object) else {
                continue;
            };
            if ref_obj.get("kind").and_then(Value::as_str) != Some("page_value") {
                continue;
            }
            let Some(attrs) = ref_obj.get("attrs").and_then(Value::as_object) else {
                continue;
            };
            let Some(doc) = attrs
                .get("doc")
                .or_else(|| attrs.get("document"))
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            else {
                continue;
            };
            let at = if let Some(property) = attrs
                .get("property")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            {
                ValueAt::Property {
                    property: property.to_owned(),
                }
            } else if let Some(block) = attrs
                .get("block")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            {
                match (
                    attrs
                        .get("row")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty()),
                    attrs
                        .get("column")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty()),
                    attrs
                        .get("field")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty()),
                ) {
                    (Some(row), Some(column), _) => ValueAt::Cell {
                        block: block.to_owned(),
                        row: row.to_owned(),
                        column: column.to_owned(),
                    },
                    (Some(row), None, _) => ValueAt::Row {
                        block: block.to_owned(),
                        row: row.to_owned(),
                    },
                    (None, None, Some(field)) => ValueAt::Field {
                        block: block.to_owned(),
                        field: field.to_owned(),
                    },
                    _ => ValueAt::Block {
                        block: block.to_owned(),
                    },
                }
            } else {
                continue;
            };
            let base_var = value_name(&ValueNode {
                doc: doc.to_owned(),
                at,
                of: None,
            });
            let of = ref_obj
                .get("of")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            let path = ref_obj
                .get("path")
                .and_then(Value::as_array)
                .map_or_default(|items| {
                    items
                        .iter()
                        .filter_map(Value::as_str)
                        .filter(|s| !s.is_empty())
                        .map(str::to_owned)
                        .collect()
                });
            let column = ref_obj
                .get("column")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            let field = ref_obj
                .get("field")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            let parsed = FlowReadNode {
                node_id: node.id.clone(),
                parent_loop_id: node.parent_loop_id.clone().filter(|s| !s.is_empty()),
                base_var,
                of,
                path,
                column,
                field,
            };
            let idx = index.nodes.len();
            index.node_by_id.insert(parsed.node_id.clone(), idx);
            index.nodes.push(parsed);
        }
        if index.nodes.is_empty() {
            return index;
        }
        for edge in &flow.edges {
            let is_data_read = edge.kind == "data" && edge.to_port_id != "target";
            let is_predicate_bool = edge.kind == "bool"
                && (edge.to_port_id == "when"
                    || node_kinds.get(edge.to_node_id.as_str()).copied() == Some("logic_gate"));
            if is_data_read || is_predicate_bool {
                index
                    .inputs_by_target
                    .entry(edge.to_node_id.clone())
                    .or_default()
                    .push((edge.from_node_id.clone(), edge.from_port_id.clone()));
            }
        }
        index
    }

    pub(super) const fn is_empty(&self) -> bool {
        self.nodes.is_empty()
    }

    pub(super) fn matching_nodes(
        &self,
        step_node_id: Option<&str>,
        base_var: &str,
        of: Option<&str>,
        include_loop_children: bool,
    ) -> Vec<&FlowReadNode> {
        let mut matched: Vec<&FlowReadNode> = Vec::new();
        let mut matched_ids: BTreeSet<&str> = BTreeSet::new();
        let Some(target_id) = step_node_id else {
            return matched;
        };
        let mut visited: BTreeSet<String> = BTreeSet::new();
        let mut queue: VecDeque<String> = VecDeque::new();
        visited.insert(target_id.to_owned());
        queue.push_back(target_id.to_owned());
        while let Some(cur) = queue.pop_front() {
            if include_loop_children && let Some(children) = self.children_by_loop.get(&cur) {
                for child_id in children {
                    if visited.insert(child_id.clone()) {
                        queue.push_back(child_id.clone());
                    }
                }
            }
            if let Some(in_edges) = self.inputs_by_target.get(&cur) {
                for (from_id, from_port) in in_edges {
                    if let Some(&idx) = self.node_by_id.get(from_id) {
                        let node = &self.nodes[idx];
                        if from_port == "out"
                            && node.matches(base_var, of)
                            && matched_ids.insert(node.node_id.as_str())
                        {
                            matched.push(node);
                        }
                        continue;
                    }
                    if visited.insert(from_id.clone()) {
                        queue.push_back(from_id.clone());
                    }
                }
            }
        }
        matched
    }
}
struct RuleInputs<'a> {
    automation: &'a Automation,
    values: Values<'a>,
    lists: (&'a Members, &'a Members),
    catalog: &'a PluginCatalog,
    fn_map: BTreeMap<&'a str, &'a RuleFunction>,
    fn_scopes: BTreeMap<String, ScopeRule>,
    flow_reads: FlowReadIndex,
    loop_traces: LoopTraceIndex,
    read_durations: BTreeMap<String, u64>,
}
enum CompiledLoopCondition {
    Expr(Box<RunDoc>),
    And(Vec<Self>),
    Or(Vec<Self>),
    Not(Box<Self>),
}

fn compile_loop_condition(
    condition: &ConditionExpr,
    (item, item_env, inner_scope): (&str, &Env, &ScopeRule),
    catalog: &PluginCatalog,
    bindings: &Bindings,
) -> Result<CompiledLoopCondition, RunError> {
    match condition {
        ConditionExpr::Expr { expr, .. } => Ok(CompiledLoopCondition::Expr(Box::new(RunDoc::new(
            expr,
            (Some(item), item_env, inner_scope),
            catalog,
            bindings,
        )?))),
        ConditionExpr::And { items, .. } => Ok(CompiledLoopCondition::And(
            items
                .iter()
                .map(|child| {
                    compile_loop_condition(child, (item, item_env, inner_scope), catalog, bindings)
                })
                .collect::<Result<Vec<_>, _>>()?,
        )),
        ConditionExpr::Or { items, .. } => Ok(CompiledLoopCondition::Or(
            items
                .iter()
                .map(|child| {
                    compile_loop_condition(child, (item, item_env, inner_scope), catalog, bindings)
                })
                .collect::<Result<Vec<_>, _>>()?,
        )),
        ConditionExpr::Not { item: inner, .. } => Ok(CompiledLoopCondition::Not(Box::new(
            compile_loop_condition(inner, (item, item_env, inner_scope), catalog, bindings)?,
        ))),
    }
}

fn eval_loop_condition(
    condition: &CompiledLoopCondition,
    bindings: &mut Bindings,
) -> Result<bool, RunError> {
    match condition {
        CompiledLoopCondition::Expr(doc) => {
            let value = doc.value(bindings)?;
            if value.as_float().is_ok_and(|number| !number.is_finite()) {
                return Err(RunError {
                    message: "is not a finite number".to_owned(),
                    positions: None,
                });
            }
            Ok(crate::dsl::truthy(&value))
        }
        CompiledLoopCondition::And(items) => {
            for child in items {
                if !eval_loop_condition(child, bindings)? {
                    return Ok(false);
                }
            }
            Ok(true)
        }
        CompiledLoopCondition::Or(items) => {
            for child in items {
                if eval_loop_condition(child, bindings)? {
                    return Ok(true);
                }
            }
            Ok(false)
        }
        CompiledLoopCondition::Not(inner) => Ok(!eval_loop_condition(inner, bindings)?),
    }
}
enum CompiledLoopAction<'a> {
    Write {
        target: &'a Target,
        append: bool,
        doc: Box<RunDoc>,
    },
    If {
        condition: CompiledLoopCondition,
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
            RuleAction::Set { target, value, .. } | RuleAction::Append { target, value, .. } => {
                let doc = RunDoc::new(
                    value,
                    (Some(item), item_env, inner_scope),
                    catalog,
                    bindings,
                )?;
                Ok(CompiledLoopAction::Write {
                    target,
                    append: matches!(inner, RuleAction::Append { .. }),
                    doc: Box::new(doc),
                })
            }
            RuleAction::If {
                condition,
                then,
                else_then,
                ..
            } => {
                let condition = compile_loop_condition(
                    condition,
                    (item, item_env, inner_scope),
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
                if eval_loop_condition(condition, bindings)? {
                    eval_loop_actions(then, bindings, out)?;
                } else {
                    eval_loop_actions(else_then, bindings, out)?;
                }
            }
        }
    }
    Ok(())
}
fn insert_input_entry(map: &mut serde_json::Map<String, Value>, base_key: String, value: Value) {
    if !map.contains_key(&base_key) {
        map.insert(base_key, value);
        return;
    }
    let mut suffix = 2_u32;
    loop {
        let candidate = format!("{base_key} ({suffix})");
        if !map.contains_key(&candidate) {
            map.insert(candidate, value);
            return;
        }
        suffix = suffix.saturating_add(1);
    }
}
pub(super) fn collect_value_nodes<'a>(doc: &'a Expression, out: &mut Vec<&'a ValueNode>) {
    fn scan_pieces<'a>(pieces: &'a [Piece], out: &mut Vec<&'a ValueNode>) {
        for piece in pieces {
            if let Piece::Value(val) = piece {
                out.push(val);
            }
        }
    }
    match doc {
        Expression::Code(pieces) => scan_pieces(pieces, out),
        Expression::Template(parts) => {
            for part in parts {
                match part {
                    TemplatePart::Value(val) => out.push(val),
                    TemplatePart::Code(pieces) => scan_pieces(pieces, out),
                    TemplatePart::Text(_) | TemplatePart::Item(_) => {}
                }
            }
        }
    }
}
fn record_doc_reads(
    inputs: &RuleInputs<'_>,
    step_node_id: Option<&str>,
    doc: &Expression,
    bindings: &Bindings,
    collector: &mut TraceCollector<'_>,
) {
    record_doc_reads_in(inputs, step_node_id, doc, bindings, collector, true);
}

fn record_doc_reads_in(
    inputs: &RuleInputs<'_>,
    step_node_id: Option<&str>,
    doc: &Expression,
    bindings: &Bindings,
    collector: &mut TraceCollector<'_>,
    include_loop_children: bool,
) {
    if inputs.flow_reads.is_empty() {
        return;
    }
    let mut nodes = Vec::new();
    collect_value_nodes(doc, &mut nodes);
    if nodes.is_empty() {
        return;
    }
    let pending = collector.exclude_overhead(|collector| {
        let mut pending = Vec::new();
        for vn in &nodes {
            let base = value_name(vn);
            let of = vn.of.map(Of::name);
            let var_name = match of {
                Some(part) => change_name(part, &base),
                None => base.clone(),
            };
            let matching =
                inputs
                    .flow_reads
                    .matching_nodes(step_node_id, &base, of, include_loop_children);
            for read_node in matching {
                if !include_loop_children && read_node.parent_loop_id.is_some() {
                    continue;
                }
                if !collector.mark_read_node(&read_node.node_id) {
                    continue;
                }
                let read_us = inputs
                    .read_durations
                    .get(&var_name)
                    .or_else(|| inputs.read_durations.get(&base))
                    .copied()
                    .unwrap_or(0);
                let label = match of {
                    Some(part) => format!("{part}({})", collector.label_for(&base)),
                    None => collector.label_for(&base).to_owned(),
                };
                let output = bindings
                    .preview(&var_name)
                    .map(|preview| read_node.project_preview(preview));
                pending.push((read_node.node_id.clone(), label, output, read_us));
            }
        }
        pending
    });
    for (node_id, label, output, read_us) in pending {
        let start = collector.begin_step();
        collector.finish_step(
            start,
            StepRecord {
                node_id: Some(node_id),
                kind: TraceStepKind::Read,
                label,
                status: TraceStepStatus::Ok,
                branch: None,
                input: None,
                output,
                error: None,
                extra_plugin_us: read_us,
            },
        );
    }
}
pub(super) fn extract_doc_inputs(
    doc: &Expression,
    rhai: &str,
    env: &Env,
    bindings: &Bindings,
    collector: &TraceCollector<'_>,
) -> Option<Value> {
    let mut map = serde_json::Map::new();
    let mut seen_vars: BTreeSet<String> = BTreeSet::new();

    let mut nodes = Vec::new();
    collect_value_nodes(doc, &mut nodes);
    for node in nodes {
        let base = value_name(node);
        let (var_name, label) = match node.of {
            Some(of) => (
                change_name(of.name(), &base),
                format!("{}({})", of.name(), collector.label_for(&base)),
            ),
            None => (base.clone(), collector.label_for(&base).to_owned()),
        };
        if seen_vars.insert(var_name.clone())
            && let Some(preview) = bindings.preview(&var_name)
        {
            insert_input_entry(&mut map, label, preview);
        }
    }
    let bytes = rhai.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if b == b'"' {
            i += 1;
            while i < bytes.len() {
                if bytes[i] == b'\\' {
                    i = rhai[i + 1..]
                        .chars()
                        .next()
                        .map_or(bytes.len(), |ch| i + 1 + ch.len_utf8());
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
            if preceded_by_dot {
                continue;
            }
            let ident = &rhai[start..i];
            if ident.starts_with("v_")
                || ident.starts_with("__")
                || matches!(
                    ident,
                    "now" | "today" | "time" | "old" | "true" | "false" | "null"
                )
            {
                continue;
            }
            if (ident == "trigger" || env.contains_key(ident))
                && seen_vars.insert(ident.to_owned())
                && let Some(preview) = bindings.preview(ident)
            {
                let label = collector.label_for(ident).to_owned();
                insert_input_entry(&mut map, label, preview);
            }
            continue;
        }
        i += 1;
    }

    (!map.is_empty()).then_some(Value::Object(map))
}
fn record_inline_plugin_calls(collector: &mut TraceCollector<'_>, calls: Vec<RecordedPluginCall>) {
    for call in calls {
        let start = collector.begin_step();
        let input =
            (!call.params.is_empty()).then(|| Value::Object(call.params.into_iter().collect()));
        let status = if call.error.is_some() {
            TraceStepStatus::Error
        } else {
            TraceStepStatus::Ok
        };
        collector.finish_step(
            start,
            StepRecord {
                node_id: None,
                kind: TraceStepKind::PluginQuery,
                label: call.display_name,
                status,
                branch: None,
                input,
                output: call.output,
                error: call.error,
                extra_plugin_us: call.duration_us,
            },
        );
    }
}
#[expect(
    clippy::too_many_arguments,
    clippy::too_many_lines,
    reason = "evaluates Leaf/And/Or/Not conditions with short-circuiting and per-node tracing"
)]
fn eval_condition_expr(
    inputs: &RuleInputs<'_>,
    index: usize,
    owner_fn: Option<&str>,
    part: Part,
    condition: &ConditionExpr,
    fallback_trace: Option<&TraceMeta>,
    is_if_root: bool,
    (scope, env): (&ScopeRule, &Env),
    bindings: &mut Bindings,
    collector: &mut TraceCollector<'_>,
) -> Result<(bool, String), Failure> {
    let fail = |error| failed(index, owner_fn, part, error);
    let branch_for = |held: bool| {
        Some(if is_if_root {
            if held {
                TraceBranch::Then
            } else {
                TraceBranch::Else
            }
        } else if held {
            TraceBranch::True
        } else {
            TraceBranch::False
        })
    };
    match condition {
        ConditionExpr::Expr { expr, trace } => {
            let meta = trace.as_ref().or(fallback_trace);
            let node_id = meta.map(|m| m.node_id.clone());
            let label = meta
                .and_then(|m| m.label.clone())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| {
                    let rendered = crate::listing::document_text(expr, "", collector.labels());
                    if rendered.is_empty() {
                        "Condition".to_owned()
                    } else {
                        rendered
                    }
                });
            record_doc_reads(inputs, node_id.as_deref(), expr, bindings, collector);
            let start = collector.begin_step();
            crate::plugins::clear_step_calls();
            let document = match RunDoc::new(expr, (None, env, scope), inputs.catalog, bindings) {
                Ok(doc) => doc,
                Err(error) => {
                    let calls = crate::plugins::take_step_calls();
                    let plugin_us = calls
                        .iter()
                        .map(|c| c.duration_us)
                        .fold(0_u64, u64::saturating_add);
                    collector.finish_step(
                        start,
                        StepRecord {
                            node_id,
                            kind: TraceStepKind::Condition,
                            label,
                            status: TraceStepStatus::Error,
                            branch: None,
                            input: None,
                            output: None,
                            error: Some(error.message.clone()),
                            extra_plugin_us: plugin_us,
                        },
                    );
                    return Err(fail(error));
                }
            };
            let step_input =
                extract_doc_inputs(expr, &document.generated.rhai, env, bindings, collector);
            let evaluated = document.value(bindings);
            let calls = crate::plugins::take_step_calls();
            match evaluated {
                Err(error) => {
                    let plugin_us = calls
                        .iter()
                        .map(|c| c.duration_us)
                        .fold(0_u64, u64::saturating_add);
                    collector.finish_step(
                        start,
                        StepRecord {
                            node_id,
                            kind: TraceStepKind::Condition,
                            label,
                            status: TraceStepStatus::Error,
                            branch: None,
                            input: step_input,
                            output: None,
                            error: Some(error.message.clone()),
                            extra_plugin_us: plugin_us,
                        },
                    );
                    Err(fail(error))
                }
                Ok(value) => {
                    let had_inline_calls = !calls.is_empty();
                    if had_inline_calls {
                        record_inline_plugin_calls(collector, calls);
                    }
                    let step_start = if had_inline_calls {
                        collector.begin_step()
                    } else {
                        start
                    };
                    if value.as_float().is_ok_and(|number| !number.is_finite()) {
                        let msg = "is not a finite number".to_owned();
                        collector.finish_step(
                            step_start,
                            StepRecord {
                                node_id,
                                kind: TraceStepKind::Condition,
                                label,
                                status: TraceStepStatus::Error,
                                branch: None,
                                input: step_input,
                                output: Some(dynamic_preview(&value)),
                                error: Some(msg.clone()),
                                extra_plugin_us: 0,
                            },
                        );
                        return Err(Failure {
                            problems: vec![Problem {
                                function: owner_fn.map(str::to_owned),
                                ..Problem::in_rule(index, part, msg)
                            }],
                        });
                    }
                    let held = crate::dsl::truthy(&value);
                    let output = if value.is_bool() {
                        Value::Bool(held)
                    } else {
                        json!({
                            "value": dynamic_preview(&value),
                            "truthy": held,
                        })
                    };
                    collector.finish_step(
                        step_start,
                        StepRecord {
                            node_id,
                            kind: TraceStepKind::Condition,
                            label: label.clone(),
                            status: TraceStepStatus::Ok,
                            branch: branch_for(held),
                            input: step_input,
                            output: Some(output),
                            error: None,
                            extra_plugin_us: 0,
                        },
                    );
                    Ok((held, label))
                }
            }
        }
        ConditionExpr::And { trace, items } | ConditionExpr::Or { trace, items } => {
            let is_and = matches!(condition, ConditionExpr::And { .. });
            let label = trace
                .label
                .clone()
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| if is_and { "AND" } else { "OR" }.to_owned());
            let mut gate_inputs = serde_json::Map::new();
            let mut result = is_and;
            for child in items {
                let (child_held, child_label) = eval_condition_expr(
                    inputs,
                    index,
                    owner_fn,
                    part,
                    child,
                    None,
                    false,
                    (scope, env),
                    bindings,
                    collector,
                )?;
                insert_input_entry(&mut gate_inputs, child_label, Value::Bool(child_held));
                if is_and && !child_held {
                    result = false;
                    break;
                }
                if !is_and && child_held {
                    result = true;
                    break;
                }
            }
            let gate_start = collector.begin_step();
            collector.finish_step(
                gate_start,
                StepRecord {
                    node_id: Some(trace.node_id.clone()),
                    kind: TraceStepKind::LogicGate,
                    label: label.clone(),
                    status: TraceStepStatus::Ok,
                    branch: branch_for(result),
                    input: (!gate_inputs.is_empty()).then_some(Value::Object(gate_inputs)),
                    output: Some(Value::Bool(result)),
                    error: None,
                    extra_plugin_us: 0,
                },
            );
            Ok((result, label))
        }
        ConditionExpr::Not { trace, item } => {
            let label = trace
                .label
                .clone()
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "NOT".to_owned());
            let (child_held, child_label) = eval_condition_expr(
                inputs,
                index,
                owner_fn,
                part,
                item,
                None,
                false,
                (scope, env),
                bindings,
                collector,
            )?;
            let result = !child_held;
            let gate_start = collector.begin_step();
            let mut gate_inputs = serde_json::Map::new();
            gate_inputs.insert(child_label, Value::Bool(child_held));
            collector.finish_step(
                gate_start,
                StepRecord {
                    node_id: Some(trace.node_id.clone()),
                    kind: TraceStepKind::LogicGate,
                    label: label.clone(),
                    status: TraceStepStatus::Ok,
                    branch: branch_for(result),
                    input: Some(Value::Object(gate_inputs)),
                    output: Some(Value::Bool(result)),
                    error: None,
                    extra_plugin_us: 0,
                },
            );
            Ok((result, label))
        }
    }
}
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
#[expect(
    clippy::too_many_arguments,
    clippy::too_many_lines,
    reason = "recursively executes every RuleAction kind on the shared snapshot with tracing"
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
    combined: &mut Combined,
    touched: &mut BTreeSet<Location>,
    collector: &mut TraceCollector<'_>,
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
            RuleAction::Set {
                target,
                value,
                trace,
            }
            | RuleAction::Append {
                target,
                value,
                trace,
            } => {
                let append = matches!(action, RuleAction::Append { .. });
                let step_kind = if append {
                    TraceStepKind::Append
                } else {
                    TraceStepKind::Set
                };
                let node_id = trace.as_ref().map(|m| m.node_id.clone());
                let Target::Value(target) = target else {
                    let start = collector.begin_step();
                    collector.finish_step(
                        start,
                        StepRecord {
                            node_id,
                            kind: step_kind,
                            label: trace.as_ref().and_then(|m| m.label.clone()).unwrap_or_else(
                                || if append { "Append" } else { "Set" }.to_owned(),
                            ),
                            status: TraceStepStatus::Error,
                            branch: None,
                            input: None,
                            output: None,
                            error: Some("names no value".to_owned()),
                            extra_plugin_us: 0,
                        },
                    );
                    return Err(names_no_value());
                };
                record_doc_reads(inputs, node_id.as_deref(), value, bindings, collector);
                let start = collector.begin_step();
                let target_name = value_name(target);
                let target_label = collector.label_for(&target_name).to_owned();
                let label = trace
                    .as_ref()
                    .and_then(|m| m.label.clone())
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| {
                        if append {
                            format!("Append to {target_label}")
                        } else {
                            format!("Set {target_label}")
                        }
                    });
                crate::plugins::clear_step_calls();
                let document = match RunDoc::new(value, (None, env, scope), catalog, bindings) {
                    Ok(doc) => doc,
                    Err(error) => {
                        let calls = crate::plugins::take_step_calls();
                        let plugin_us = calls
                            .iter()
                            .map(|c| c.duration_us)
                            .fold(0_u64, u64::saturating_add);
                        collector.finish_step(
                            start,
                            StepRecord {
                                node_id,
                                kind: step_kind,
                                label,
                                status: TraceStepStatus::Error,
                                branch: None,
                                input: None,
                                output: None,
                                error: Some(error.message.clone()),
                                extra_plugin_us: plugin_us,
                            },
                        );
                        return Err(fail(error));
                    }
                };
                let step_input =
                    extract_doc_inputs(value, &document.generated.rhai, env, bindings, collector);
                let evaluated = document.json(bindings);
                let calls = crate::plugins::take_step_calls();
                let had_inline_calls = !calls.is_empty();
                let value = match evaluated {
                    Ok(val) => {
                        if had_inline_calls {
                            record_inline_plugin_calls(collector, calls);
                        }
                        val
                    }
                    Err(error) => {
                        let plugin_us = calls
                            .iter()
                            .map(|c| c.duration_us)
                            .fold(0_u64, u64::saturating_add);
                        collector.finish_step(
                            start,
                            StepRecord {
                                node_id,
                                kind: step_kind,
                                label,
                                status: TraceStepStatus::Error,
                                branch: None,
                                input: step_input,
                                output: None,
                                error: Some(error.message.clone()),
                                extra_plugin_us: plugin_us,
                            },
                        );
                        return Err(fail(error));
                    }
                };
                let step_start = if had_inline_calls {
                    collector.begin_step()
                } else {
                    start
                };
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
                } else if append
                    && let Some(list) = automation.context.get(&target_name)
                    && let Some(block) = list.comments_block()
                    && let Some(location) = list.members_location()
                {
                    PlannedTarget::CommentAppend {
                        block: block.to_owned(),
                        location,
                    }
                } else if append
                    && let Some(list) = automation.context.get(&target_name)
                    && let Some(block) = list.recurring_block()
                    && let Some(location) = list.members_location()
                {
                    PlannedTarget::RecurringTaskAppend {
                        block: block.to_owned(),
                        location,
                    }
                } else if !append
                    && let Some(handle) = automation.context.get(&target_name)
                    && handle.is_writable_poll_closed()
                    && let Some(block) = handle.poll_block()
                    && let Some(slot) = automation.slot_at(&target_name)
                {
                    PlannedTarget::PollClosed {
                        block: block.to_owned(),
                        location: slot.location(),
                    }
                } else if let Some(handle) = automation.context.get(&target_name)
                    && handle.is_writable_recurring_task_field()
                    && let Some(block) = handle.recurring_task_block()
                    && let Some(slot) = automation.slot_at(&target_name)
                {
                    PlannedTarget::RecurringTaskField {
                        block: block.to_owned(),
                        field: slot.name.trim().to_owned(),
                        location: slot.location(),
                    }
                } else if let Some(slot) = automation.slot_at(&target_name) {
                    PlannedTarget::Slot(slot)
                } else {
                    collector.finish_step(
                        step_start,
                        StepRecord {
                            node_id,
                            kind: step_kind,
                            label,
                            status: TraceStepStatus::Error,
                            branch: None,
                            input: step_input,
                            output: Some(value),
                            error: Some("names no value".to_owned()),
                            extra_plugin_us: 0,
                        },
                    );
                    return Err(names_no_value());
                };
                if let Err(msg) = combine_write(
                    automation,
                    inputs.values.stored,
                    planned_target,
                    append,
                    value.clone(),
                    combined,
                    touched,
                ) {
                    collector.finish_step(
                        step_start,
                        StepRecord {
                            node_id,
                            kind: step_kind,
                            label,
                            status: TraceStepStatus::Error,
                            branch: None,
                            input: step_input,
                            output: Some(value),
                            error: Some(msg.clone()),
                            extra_plugin_us: 0,
                        },
                    );
                    return Err(make_problem(part, &msg));
                }
                collector.finish_step(
                    step_start,
                    StepRecord {
                        node_id,
                        kind: step_kind,
                        label,
                        status: TraceStepStatus::Ok,
                        branch: None,
                        input: step_input,
                        output: Some(json!({ "target": target_label, "value": value })),
                        error: None,
                        extra_plugin_us: 0,
                    },
                );
            }
            RuleAction::ForEach {
                list,
                item,
                then,
                trace,
            } => {
                let node_id = trace.as_ref().map(|m| m.node_id.clone());
                record_doc_reads(inputs, node_id.as_deref(), list, bindings, collector);
                let start = collector.begin_step();
                let default_label = trace
                    .as_ref()
                    .and_then(|m| m.label.clone())
                    .filter(|s| !s.is_empty());
                let record_loop_error = |collector: &mut TraceCollector<'_>,
                                         label: String,
                                         input: Option<Value>,
                                         msg: &str,
                                         plugin_us: u64| {
                    collector.finish_step(
                        start,
                        StepRecord {
                            node_id: node_id.clone(),
                            kind: TraceStepKind::ForEach,
                            label,
                            status: TraceStepStatus::Error,
                            branch: None,
                            input,
                            output: None,
                            error: Some(msg.to_owned()),
                            extra_plugin_us: plugin_us,
                        },
                    );
                };
                let document = match RunDoc::new(list, (None, env, scope), catalog, bindings) {
                    Ok(doc) => doc,
                    Err(error) => {
                        record_loop_error(
                            collector,
                            default_label.unwrap_or_else(|| "For each".to_owned()),
                            None,
                            &error.message,
                            0,
                        );
                        return Err(fail(error));
                    }
                };
                let message = |message: &str| make_problem(part, message);
                let Some(origin) = origin_of(&document.generated.rhai) else {
                    record_loop_error(
                        collector,
                        default_label.unwrap_or_else(|| "For each".to_owned()),
                        None,
                        "goes through no list",
                        0,
                    );
                    return Err(message("goes through no list"));
                };
                let list_label = collector.label_for(&origin.value).to_owned();
                let label = default_label.unwrap_or_else(|| format!("For each in {list_label}"));
                let Some(list_handle @ Handle::List { fields, .. }) =
                    automation.context.get(&origin.value)
                else {
                    record_loop_error(
                        collector,
                        label,
                        Some(json!({ "list": list_label })),
                        "goes through no list",
                        0,
                    );
                    return Err(message("goes through no list"));
                };
                let is_recurring_list = list_handle.is_recurring_in_page();
                let item_type = Type::Record {
                    fields: fields
                        .iter()
                        .map(|(name, slot)| (name.clone(), slot.ty()))
                        .collect(),
                };
                let list_type = list_handle.ty();
                let inner_scope = ScopeRule {
                    item: Some(origin.clone()),
                    ..scope.clone()
                };
                let mut item_env = env.clone();
                item_env.insert(item.clone(), item_type.clone());
                let compiled = match bindings.with_name(item, |bindings| {
                    compile_loop_actions(
                        then,
                        (item, &item_env, &inner_scope),
                        catalog,
                        bindings,
                        depth + 1,
                    )
                }) {
                    Ok(compiled) => compiled,
                    Err(error) => {
                        record_loop_error(
                            collector,
                            label,
                            Some(json!({ "list": list_label })),
                            &error.message,
                            0,
                        );
                        return Err(fail(error));
                    }
                };
                let root = part_name(origin.part, &origin.value);
                let scoped = scope.scope.as_deref() == Some(origin.value.as_str());
                let list_items = items(
                    &inputs.values,
                    inputs.lists,
                    &origin.value,
                    origin.part,
                    scoped,
                );
                let item_count = list_items.len();
                let mut matched_count: usize = 0;
                let mut write_count: usize = 0;
                let mut loop_plugin_us: u64 = 0;
                let loop_input = Some(json!({ "list": list_label, "item_count": item_count }));
                let entries: Vec<Item> =
                    list_items.iter().map(|(_, entry)| entry.clone()).collect();
                crate::plugins::clear_step_calls();
                let mark = bindings.mark();
                let narrowed_res =
                    bindings
                        .items_indexed(&entries, &list_type)
                        .map(|(value, index_by_tag)| {
                            bindings.bind(&root, value);
                            document
                                .value(bindings)
                                .map(|result| (result, index_by_tag))
                        });
                bindings.rewind(mark);
                let calls = crate::plugins::take_step_calls();
                loop_plugin_us = loop_plugin_us.saturating_add(
                    calls
                        .iter()
                        .map(|c| c.duration_us)
                        .fold(0_u64, u64::saturating_add),
                );
                let selected_indices = match narrowed_res {
                    Ok(Ok((val, index_by_tag))) => match val.try_cast::<rhai::Array>() {
                        Some(kept) => kept
                            .into_iter()
                            .filter_map(|elem| index_by_tag.get(&elem.tag()).copied())
                            .collect::<Vec<_>>(),
                        None => Vec::new(),
                    },
                    Ok(Err(error)) => {
                        record_loop_error(
                            collector,
                            label,
                            loop_input,
                            &error.message,
                            loop_plugin_us,
                        );
                        return Err(fail(error));
                    }
                    Err(error) => {
                        record_loop_error(collector, label, loop_input, &error, loop_plugin_us);
                        return Err(message(&error));
                    }
                };
                for number in selected_indices {
                    let (member, entry) = &list_items[number];
                    let at = |error: String| message(&format!("item {}: {error}", number + 1));
                    matched_count += 1;
                    crate::plugins::clear_step_calls();
                    let written_res = bindings.with_bound(
                        item,
                        |bindings| bindings.item(entry, &item_type),
                        |bindings| {
                            let mut results = Vec::new();
                            Ok(eval_loop_actions(&compiled, bindings, &mut results)
                                .map(|()| results))
                        },
                    );
                    let calls = crate::plugins::take_step_calls();
                    loop_plugin_us = loop_plugin_us.saturating_add(
                        calls
                            .iter()
                            .map(|c| c.duration_us)
                            .fold(0_u64, u64::saturating_add),
                    );
                    let written = match written_res {
                        Ok(Ok(val)) => val,
                        Ok(Err(error)) => {
                            record_loop_error(
                                collector,
                                label,
                                loop_input,
                                &error.message,
                                loop_plugin_us,
                            );
                            return Err(fail(error));
                        }
                        Err(error) => {
                            record_loop_error(
                                collector,
                                label,
                                loop_input,
                                &format!("item {}: {error}", number + 1),
                                loop_plugin_us,
                            );
                            return Err(at(error));
                        }
                    };
                    for (target, append, value) in written {
                        let planned_target = match target {
                            Target::Item(field) => {
                                let Some(slot) = member
                                    .get(&match field {
                                        ItemField::Field(field) => field.clone(),
                                        ItemField::Column(column) => column_name(column),
                                    })
                                    .cloned()
                                else {
                                    record_loop_error(
                                        collector,
                                        label,
                                        loop_input,
                                        "names no value",
                                        loop_plugin_us,
                                    );
                                    return Err(names_no_value());
                                };
                                if is_recurring_list && let Some(block) = slot.block.clone() {
                                    PlannedTarget::RecurringTaskField {
                                        block,
                                        field: slot.name.trim().to_owned(),
                                        location: slot.location(),
                                    }
                                } else {
                                    PlannedTarget::Slot(slot)
                                }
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
                                } else if append
                                    && let Some(list) = automation.context.get(&target_name)
                                    && let Some(block) = list.comments_block()
                                    && let Some(location) = list.members_location()
                                {
                                    PlannedTarget::CommentAppend {
                                        block: block.to_owned(),
                                        location,
                                    }
                                } else if append
                                    && let Some(list) = automation.context.get(&target_name)
                                    && let Some(block) = list.recurring_block()
                                    && let Some(location) = list.members_location()
                                {
                                    PlannedTarget::RecurringTaskAppend {
                                        block: block.to_owned(),
                                        location,
                                    }
                                } else if !append
                                    && let Some(handle) = automation.context.get(&target_name)
                                    && handle.is_writable_poll_closed()
                                    && let Some(block) = handle.poll_block()
                                    && let Some(slot) = automation.slot_at(&target_name)
                                {
                                    PlannedTarget::PollClosed {
                                        block: block.to_owned(),
                                        location: slot.location(),
                                    }
                                } else if let Some(handle) = automation.context.get(&target_name)
                                    && handle.is_writable_recurring_task_field()
                                    && let Some(block) = handle.recurring_task_block()
                                    && let Some(slot) = automation.slot_at(&target_name)
                                {
                                    PlannedTarget::RecurringTaskField {
                                        block: block.to_owned(),
                                        field: slot.name.trim().to_owned(),
                                        location: slot.location(),
                                    }
                                } else {
                                    let Some(slot) = automation.slot_at(&target_name) else {
                                        record_loop_error(
                                            collector,
                                            label,
                                            loop_input,
                                            "names no value",
                                            loop_plugin_us,
                                        );
                                        return Err(names_no_value());
                                    };
                                    PlannedTarget::Slot(slot)
                                }
                            }
                        };
                        if let Err(msg) = combine_write(
                            automation,
                            inputs.values.stored,
                            planned_target,
                            append,
                            value,
                            combined,
                            touched,
                        ) {
                            record_loop_error(collector, label, loop_input, &msg, loop_plugin_us);
                            return Err(make_problem(part, &msg));
                        }
                        write_count += 1;
                    }
                }
                collector.finish_step(
                    start,
                    StepRecord {
                        node_id,
                        kind: TraceStepKind::ForEach,
                        label,
                        status: TraceStepStatus::Ok,
                        branch: None,
                        input: loop_input,
                        output: Some(json!({
                            "matched_count": matched_count,
                            "write_count": write_count,
                        })),
                        error: None,
                        extra_plugin_us: loop_plugin_us,
                    },
                );
            }
            RuleAction::Call { value, name, trace } => {
                let node_id = trace.as_ref().map(|m| m.node_id.clone());
                record_doc_reads(inputs, node_id.as_deref(), value, bindings, collector);
                let start = collector.begin_step();
                let explicit_label = trace
                    .as_ref()
                    .and_then(|m| m.label.clone())
                    .filter(|s| !s.is_empty());
                crate::plugins::clear_step_calls();
                let document = match RunDoc::new(value, (None, env, scope), catalog, bindings) {
                    Ok(doc) => doc,
                    Err(error) => {
                        let calls = crate::plugins::take_step_calls();
                        let plugin_us = calls
                            .iter()
                            .map(|c| c.duration_us)
                            .fold(0_u64, u64::saturating_add);
                        collector.finish_step(
                            start,
                            StepRecord {
                                node_id,
                                kind: TraceStepKind::Call,
                                label: explicit_label
                                    .unwrap_or_else(|| "Plugin command".to_owned()),
                                status: TraceStepStatus::Error,
                                branch: None,
                                input: None,
                                output: None,
                                error: Some(error.message.clone()),
                                extra_plugin_us: plugin_us,
                            },
                        );
                        return Err(fail(error));
                    }
                };
                let evaluated = crate::plugins::in_call_action(|| document.value(bindings));
                let calls = crate::plugins::take_step_calls();
                let plugin_us = calls
                    .iter()
                    .map(|c| c.duration_us)
                    .fold(0_u64, u64::saturating_add);
                let label = explicit_label
                    .or_else(|| calls.first().map(|c| c.display_name.clone()))
                    .unwrap_or_else(|| {
                        crate::listing::document_text(value, "", collector.labels())
                    });
                let step_input = calls
                    .first()
                    .filter(|c| !c.params.is_empty())
                    .map(|c| Value::Object(c.params.clone().into_iter().collect()))
                    .or_else(|| {
                        extract_doc_inputs(
                            value,
                            &document.generated.rhai,
                            env,
                            bindings,
                            collector,
                        )
                    });
                match evaluated {
                    Err(error) => {
                        collector.finish_step(
                            start,
                            StepRecord {
                                node_id,
                                kind: TraceStepKind::Call,
                                label,
                                status: TraceStepStatus::Error,
                                branch: None,
                                input: step_input,
                                output: None,
                                error: Some(error.message.clone()),
                                extra_plugin_us: plugin_us,
                            },
                        );
                        return Err(fail(error));
                    }
                    Ok(answer) => {
                        let output_preview = calls
                            .first()
                            .and_then(|c| c.output.clone())
                            .unwrap_or_else(|| dynamic_preview(&answer));
                        if let Some(name) = name {
                            if name.starts_with('_') {
                                collector.register_label(name.clone(), label.clone());
                            }
                            bindings.bind(name, answer);
                            env.insert(name.clone(), document.ran.ty);
                        }
                        collector.finish_step(
                            start,
                            StepRecord {
                                node_id,
                                kind: TraceStepKind::Call,
                                label,
                                status: TraceStepStatus::Ok,
                                branch: None,
                                input: step_input,
                                output: Some(output_preview),
                                error: None,
                                extra_plugin_us: plugin_us,
                            },
                        );
                    }
                }
            }
            RuleAction::Let { name, value, trace } => {
                let node_id = trace.as_ref().map(|m| m.node_id.clone());
                let step_kind = trace
                    .as_ref()
                    .and_then(|m| m.kind.as_deref())
                    .and_then(TraceStepKind::from_hint)
                    .unwrap_or(TraceStepKind::Transform);
                let explicit_label = trace
                    .as_ref()
                    .and_then(|m| m.label.clone())
                    .filter(|s| !s.is_empty());
                let default_label = |collector: &TraceCollector<'_>| {
                    let rendered = crate::listing::document_text(value, "", collector.labels());
                    if rendered.is_empty() {
                        match step_kind {
                            TraceStepKind::Read => "Read value".to_owned(),
                            TraceStepKind::PluginQuery => "Plugin query".to_owned(),
                            TraceStepKind::MapList => "Map list".to_owned(),
                            TraceStepKind::FilterList => "Filter list".to_owned(),
                            _ => "Transform".to_owned(),
                        }
                    } else {
                        rendered
                    }
                };
                let verified_loop = if matches!(
                    step_kind,
                    TraceStepKind::MapList | TraceStepKind::FilterList
                ) && let Some(nid) = node_id.as_deref()
                    && let Some(plan) = inputs.loop_traces.get(nid)
                    && within_limits(value).is_ok()
                {
                    collector.exclude_overhead(|_| {
                        let generated = generate(value, None);
                        if generated.problems_in(true).is_empty()
                            && verify_loop_plan(plan, &generated.rhai)
                        {
                            Some((nid, plan, generated))
                        } else {
                            None
                        }
                    })
                } else {
                    None
                };
                if let Some((nid, plan, generated)) = verified_loop {
                    record_doc_reads_in(inputs, Some(nid), value, bindings, collector, false);
                    let start = collector.begin_step();
                    let label = explicit_label.unwrap_or_else(|| default_label(collector));
                    if let Err(error) = exec_root_loop_plan(
                        nid,
                        name,
                        &label,
                        value,
                        &generated.rhai,
                        plan,
                        (env, scope),
                        catalog,
                        &inputs.flow_reads,
                        &inputs.read_durations,
                        bindings,
                        collector,
                        start,
                    ) {
                        return Err(fail(error));
                    }
                    continue;
                }
                record_doc_reads(inputs, node_id.as_deref(), value, bindings, collector);
                let start = collector.begin_step();
                crate::plugins::clear_step_calls();
                let document = match RunDoc::new(value, (None, env, scope), catalog, bindings) {
                    Ok(doc) => doc,
                    Err(error) => {
                        let calls = crate::plugins::take_step_calls();
                        let plugin_us = calls
                            .iter()
                            .map(|c| c.duration_us)
                            .fold(0_u64, u64::saturating_add);
                        collector.finish_step(
                            start,
                            StepRecord {
                                node_id,
                                kind: step_kind,
                                label: explicit_label.unwrap_or_else(|| default_label(collector)),
                                status: TraceStepStatus::Error,
                                branch: None,
                                input: None,
                                output: None,
                                error: Some(error.message.clone()),
                                extra_plugin_us: plugin_us,
                            },
                        );
                        return Err(fail(error));
                    }
                };
                let doc_input =
                    extract_doc_inputs(value, &document.generated.rhai, env, bindings, collector);
                let evaluated = document.value(bindings);
                let calls = crate::plugins::take_step_calls();
                let plugin_us = calls
                    .iter()
                    .map(|c| c.duration_us)
                    .fold(0_u64, u64::saturating_add);
                let is_plugin_step = step_kind == TraceStepKind::PluginQuery;
                let label = explicit_label
                    .or_else(|| {
                        is_plugin_step
                            .then(|| calls.first().map(|c| c.display_name.clone()))
                            .flatten()
                    })
                    .unwrap_or_else(|| default_label(collector));
                let step_input = if is_plugin_step {
                    calls
                        .first()
                        .filter(|c| !c.params.is_empty())
                        .map(|c| Value::Object(c.params.clone().into_iter().collect()))
                        .or(doc_input)
                } else {
                    doc_input
                };
                match evaluated {
                    Err(error) => {
                        collector.finish_step(
                            start,
                            StepRecord {
                                node_id,
                                kind: step_kind,
                                label,
                                status: TraceStepStatus::Error,
                                branch: None,
                                input: step_input,
                                output: None,
                                error: Some(error.message.clone()),
                                extra_plugin_us: plugin_us,
                            },
                        );
                        return Err(fail(error));
                    }
                    Ok(val) => {
                        let had_inline_calls = !calls.is_empty();
                        if !is_plugin_step && had_inline_calls {
                            record_inline_plugin_calls(collector, calls);
                        }
                        let step_start = if !is_plugin_step && had_inline_calls {
                            collector.begin_step()
                        } else {
                            start
                        };
                        let output_preview = dynamic_preview(&val);
                        if name.starts_with('_') {
                            collector.register_label(name.clone(), label.clone());
                        }
                        bindings.bind(name, val);
                        env.insert(name.clone(), document.ran.ty.clone());
                        collector.finish_step(
                            step_start,
                            StepRecord {
                                node_id,
                                kind: step_kind,
                                label,
                                status: TraceStepStatus::Ok,
                                branch: None,
                                input: step_input,
                                output: Some(output_preview),
                                error: None,
                                extra_plugin_us: if is_plugin_step { plugin_us } else { 0 },
                            },
                        );
                    }
                }
            }
            RuleAction::If {
                condition,
                then,
                else_then,
                trace,
            } => {
                let (held, _) = eval_condition_expr(
                    inputs,
                    index,
                    owner_fn,
                    part,
                    condition,
                    trace.as_ref(),
                    true,
                    (scope, env),
                    bindings,
                    collector,
                )?;
                let branch = if held { then } else { else_then };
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
                        combined,
                        touched,
                        collector,
                        depth + 1,
                    );
                    bindings.rewind(mark);
                    res?;
                }
            }
            RuleAction::Invoke { function, trace } => {
                let start = collector.begin_step();
                let node_id = trace.as_ref().map(|m| m.node_id.clone());
                let label = trace
                    .as_ref()
                    .and_then(|m| m.label.clone())
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| format!("Branch {function}"));
                if ran_functions.contains(function) {
                    collector.finish_step(
                        start,
                        StepRecord {
                            node_id,
                            kind: TraceStepKind::Invoke,
                            label,
                            status: TraceStepStatus::Skipped,
                            branch: Some(TraceBranch::AlreadyRan),
                            input: None,
                            output: None,
                            error: None,
                            extra_plugin_us: 0,
                        },
                    );
                    continue;
                }
                let Some(func) = inputs.fn_map.get(function.as_str()) else {
                    let msg = format!("calls unknown function '{function}'");
                    collector.finish_step(
                        start,
                        StepRecord {
                            node_id,
                            kind: TraceStepKind::Invoke,
                            label,
                            status: TraceStepStatus::Error,
                            branch: None,
                            input: None,
                            output: None,
                            error: Some(msg.clone()),
                            extra_plugin_us: 0,
                        },
                    );
                    return Err(make_problem(part, &msg));
                };
                ran_functions.insert(function.clone());
                let invoke_step = collector.open_container_step(
                    start.started_offset_us,
                    StepRecord {
                        node_id,
                        kind: TraceStepKind::Invoke,
                        label,
                        status: TraceStepStatus::Ok,
                        branch: Some(TraceBranch::Ran),
                        input: None,
                        output: None,
                        error: None,
                        extra_plugin_us: 0,
                    },
                );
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
                    combined,
                    touched,
                    collector,
                    depth + 1,
                );
                bindings.rewind(mark);
                if let Some(step_idx) = invoke_step {
                    collector.update_span(step_idx, start.started_offset_us, res.is_err());
                }
                res?;
            }
            RuleAction::Notify {
                title,
                body,
                recipient,
                action_label,
                link,
                trace,
            } => {
                let node_id = trace.as_ref().map(|m| m.node_id.clone());
                record_doc_reads(inputs, node_id.as_deref(), title, bindings, collector);
                if let Some(body) = body {
                    record_doc_reads(inputs, node_id.as_deref(), body, bindings, collector);
                }
                if let Some(recipient) = recipient {
                    record_doc_reads(inputs, node_id.as_deref(), recipient, bindings, collector);
                }
                if let Some(action_label) = action_label {
                    record_doc_reads(
                        inputs,
                        node_id.as_deref(),
                        action_label,
                        bindings,
                        collector,
                    );
                }
                if let Some(NotificationLink::Expression(link_expr)) = link {
                    record_doc_reads(inputs, node_id.as_deref(), link_expr, bindings, collector);
                }
                let start = collector.begin_step();
                let label = trace
                    .as_ref()
                    .and_then(|m| m.label.clone())
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| "Send notification".to_owned());
                let eval_expr =
                    |expr: &Expression, bindings: &mut Bindings| -> Result<Value, RunError> {
                        let doc = RunDoc::new(expr, (None, env, scope), catalog, bindings)?;
                        doc.json(bindings)
                    };
                let title_val = match eval_expr(title, bindings) {
                    Ok(v) => v,
                    Err(error) => {
                        collector.finish_step(
                            start,
                            StepRecord {
                                node_id,
                                kind: TraceStepKind::Notify,
                                label,
                                status: TraceStepStatus::Error,
                                branch: None,
                                input: None,
                                output: None,
                                error: Some(error.message.clone()),
                                extra_plugin_us: 0,
                            },
                        );
                        return Err(fail(error));
                    }
                };
                let body_val = match body {
                    Some(expr) => match eval_expr(expr, bindings) {
                        Ok(v) => Some(v),
                        Err(error) => {
                            collector.finish_step(
                                start,
                                StepRecord {
                                    node_id,
                                    kind: TraceStepKind::Notify,
                                    label,
                                    status: TraceStepStatus::Error,
                                    branch: None,
                                    input: None,
                                    output: None,
                                    error: Some(error.message.clone()),
                                    extra_plugin_us: 0,
                                },
                            );
                            return Err(fail(error));
                        }
                    },
                    None => None,
                };
                let recipient_val = match recipient {
                    Some(expr) => match eval_expr(expr, bindings) {
                        Ok(v) => Some(v),
                        Err(error) => {
                            collector.finish_step(
                                start,
                                StepRecord {
                                    node_id,
                                    kind: TraceStepKind::Notify,
                                    label,
                                    status: TraceStepStatus::Error,
                                    branch: None,
                                    input: None,
                                    output: None,
                                    error: Some(error.message.clone()),
                                    extra_plugin_us: 0,
                                },
                            );
                            return Err(fail(error));
                        }
                    },
                    None => None,
                };
                let action_label_val = match action_label {
                    Some(expr) => match eval_expr(expr, bindings) {
                        Ok(v) => Some(v),
                        Err(error) => {
                            collector.finish_step(
                                start,
                                StepRecord {
                                    node_id,
                                    kind: TraceStepKind::Notify,
                                    label,
                                    status: TraceStepStatus::Error,
                                    branch: None,
                                    input: None,
                                    output: None,
                                    error: Some(error.message.clone()),
                                    extra_plugin_us: 0,
                                },
                            );
                            return Err(fail(error));
                        }
                    },
                    None => None,
                };
                let resolved_link = match link {
                    Some(NotificationLink::Target(target)) => Some((
                        target.document_id.clone(),
                        target.section.clone(),
                        target.property.clone(),
                    )),
                    Some(NotificationLink::Expression(expr)) => match eval_expr(expr, bindings) {
                        Ok(v) => extract_notification_link(&v),
                        Err(error) => {
                            collector.finish_step(
                                start,
                                StepRecord {
                                    node_id,
                                    kind: TraceStepKind::Notify,
                                    label,
                                    status: TraceStepStatus::Error,
                                    branch: None,
                                    input: None,
                                    output: None,
                                    error: Some(error.message.clone()),
                                    extra_plugin_us: 0,
                                },
                            );
                            return Err(fail(error));
                        }
                    },
                    None => None,
                };
                let mut rendered_title =
                    render_notification_text(&title_val, MAX_NOTIFICATION_TITLE_CHARS);
                let rendered_body = body_val
                    .as_ref()
                    .map_or_default(|v| render_notification_text(v, MAX_NOTIFICATION_BODY_CHARS));
                let rendered_action_label = action_label_val
                    .as_ref()
                    .map(|v| render_notification_text(v, MAX_NOTIFICATION_ACTION_LABEL_CHARS))
                    .filter(|text| !text.is_empty());
                if rendered_title.is_empty() {
                    if rendered_body.is_empty() {
                        let msg = "notification needs a title or message";
                        collector.finish_step(
                            start,
                            StepRecord {
                                node_id,
                                kind: TraceStepKind::Notify,
                                label,
                                status: TraceStepStatus::Error,
                                branch: None,
                                input: None,
                                output: None,
                                error: Some(msg.to_owned()),
                                extra_plugin_us: 0,
                            },
                        );
                        return Err(make_problem(part, msg));
                    }
                    let fallback = automation.name.trim();
                    rendered_title = if fallback.is_empty() {
                        "Notification".to_owned()
                    } else {
                        fallback
                            .chars()
                            .take(MAX_NOTIFICATION_TITLE_CHARS)
                            .collect()
                    };
                }
                let recipients = recipient_val
                    .as_ref()
                    .map_or_default(extract_notification_recipients);
                let default_document_id =
                    (!automation.page.trim().is_empty()).then(|| automation.page.trim().to_owned());
                let (document_id, block_id, property) = match resolved_link {
                    Some((doc_id, blk_id, prop)) => (Some(doc_id), blk_id, prop),
                    None => (default_document_id, combined.trigger_block_id.clone(), None),
                };
                let emitted = EmittedNotification {
                    title: rendered_title,
                    body: rendered_body,
                    recipients,
                    document_id,
                    block_id,
                    property,
                    action_label: rendered_action_label,
                };
                let mut step_input_map = serde_json::Map::new();
                step_input_map.insert("title".to_owned(), json!(emitted.title));
                step_input_map.insert("body".to_owned(), json!(emitted.body));
                step_input_map.insert("recipients".to_owned(), json!(emitted.recipients));
                if let Some(cta) = &emitted.action_label {
                    step_input_map.insert("action_label".to_owned(), json!(cta));
                }
                if let Some(doc_id) = &emitted.document_id {
                    step_input_map.insert("document_id".to_owned(), json!(doc_id));
                }
                if let Some(blk_id) = &emitted.block_id {
                    step_input_map.insert("block_id".to_owned(), json!(blk_id));
                }
                if let Some(prop) = &emitted.property {
                    step_input_map.insert("property".to_owned(), json!(prop));
                }
                let step_input = Value::Object(step_input_map);
                if let Err(msg) = combined.push_notification(emitted) {
                    collector.finish_step(
                        start,
                        StepRecord {
                            node_id,
                            kind: TraceStepKind::Notify,
                            label,
                            status: TraceStepStatus::Error,
                            branch: None,
                            input: Some(step_input),
                            output: None,
                            error: Some(msg.clone()),
                            extra_plugin_us: 0,
                        },
                    );
                    return Err(make_problem(part, &msg));
                }
                collector.finish_step(
                    start,
                    StepRecord {
                        node_id,
                        kind: TraceStepKind::Notify,
                        label,
                        status: TraceStepStatus::Ok,
                        branch: None,
                        input: Some(step_input),
                        output: Some(Value::Bool(true)),
                        error: None,
                        extra_plugin_us: 0,
                    },
                );
            }
        }
    }
    Ok(())
}

fn render_notification_text(value: &Value, max_chars: usize) -> String {
    let raw = match value {
        Value::Null => String::new(),
        Value::String(text) => text.clone(),
        Value::Bool(flag) => flag.to_string(),
        Value::Number(num) => num.to_string(),
        Value::Object(map) => map
            .get("$user")
            .and_then(Value::as_str)
            .map_or_else(|| value.to_string(), str::to_owned),
        Value::Array(_) => value.to_string(),
    };
    raw.trim().chars().take(max_chars).collect()
}

fn extract_notification_link(value: &Value) -> Option<(String, Option<String>, Option<String>)> {
    match value {
        Value::String(text) => {
            let trimmed = text.trim();
            (!trimmed.is_empty()).then(|| (trimmed.to_owned(), None, None))
        }
        Value::Object(map) => {
            let doc = map
                .get("$ref")
                .or_else(|| map.get("document_id"))
                .or_else(|| map.get("doc"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())?;
            let block = map
                .get("section")
                .or_else(|| map.get("block_id"))
                .or_else(|| map.get("block"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            let property = map
                .get("property")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            Some((doc.to_owned(), block, property))
        }
        _ => None,
    }
}

fn extract_notification_recipients(value: &Value) -> Vec<String> {
    let mut out = Vec::new();
    let mut seen = BTreeSet::new();
    let mut push_id = |raw: &str| {
        let trimmed = raw.trim();
        if !trimmed.is_empty() && seen.insert(trimmed.to_owned()) {
            out.push(trimmed.to_owned());
        }
    };
    match value {
        Value::String(text) => push_id(text),
        Value::Object(map) => {
            if let Some(id) = map.get("$user").and_then(Value::as_str) {
                push_id(id);
            }
        }
        Value::Array(items) => {
            for item in items {
                match item {
                    Value::String(text) => push_id(text),
                    Value::Object(map) => {
                        if let Some(id) = map.get("$user").and_then(Value::as_str) {
                            push_id(id);
                        }
                    }
                    _ => {}
                }
            }
        }
        _ => {}
    }
    out
}

fn payload_block_id(payload: &Value) -> Option<String> {
    for key in ["comment_id", "task_id", "block_id"] {
        if let Some(id) = payload.get(key).and_then(Value::as_str) {
            let trimmed = id.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_owned());
            }
        }
    }
    None
}

fn fired_block_id(fired: &Fired) -> Option<String> {
    if let Fired::BlockTrigger { fired, .. } = fired {
        if let Some(id) = payload_block_id(&fired.payload) {
            return Some(id);
        }
        let owner = fired.owner_id.trim();
        if !owner.is_empty() {
            return Some(owner.to_owned());
        }
    }
    None
}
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
fn bind_scope_parts(
    inputs: &RuleInputs<'_>,
    index: usize,
    scope: &ScopeRule,
    mask: ScopeMask,
    bindings: &mut Bindings,
) -> Result<(), Failure> {
    if mask.is_empty() {
        return Ok(());
    }
    if let Some(value) = &scope.scope
        && let Some(handle) = inputs.automation.context.get(value)
    {
        let ty = handle.ty();
        for (name, held) in change_values(&inputs.values, inputs.lists, value, handle, mask) {
            match held {
                Held::Value(held) => bindings.bind_value(&name, &held, &ty),
                Held::Items(items) => bindings
                    .items(&items, &ty)
                    .map(|items| bindings.bind(&name, items)),
            }
            .map_err(|error| Failure {
                problems: vec![Problem::in_rule(index, Part::Header, error)],
            })?;
        }
    }
    Ok(())
}

fn bind_rule_scope_env(
    inputs: &RuleInputs<'_>,
    index: usize,
    rule: &Rule,
    scope: &ScopeRule,
    bindings: &mut Bindings,
    base: &Env,
) -> Result<(Env, ScopeMask), Failure> {
    let mut env = base.clone();
    insert_change_env_names(&mut env, inputs.automation, scope);
    let cond_mask = scope
        .scope
        .as_deref()
        .map_or_else(ScopeMask::default, |value| {
            needed_parts_in_conditions(&rule.conditions, value)
        });
    bind_scope_parts(inputs, index, scope, cond_mask, bindings)?;
    Ok((env, cond_mask))
}
#[expect(
    clippy::too_many_arguments,
    clippy::too_many_lines,
    reason = "attributes trigger nodes and rule-scope bindings monotonically"
)]
fn record_rule_triggers(
    inputs: &RuleInputs<'_>,
    index: usize,
    rule: &Rule,
    scope: &ScopeRule,
    fired: &Fired,
    now: i64,
    snapshot: &[(String, Value, Type)],
    bindings: &mut Bindings,
    base: &Env,
    collector: &mut TraceCollector<'_>,
) -> Result<(Env, ScopeMask), Failure> {
    let automation = inputs.automation;
    let emit = |collector: &mut TraceCollector<'_>,
                start: crate::trace::StepStart,
                meta: Option<&TraceMeta>,
                fallback_label: String,
                input: Option<Value>,
                output: Option<Value>| {
        collector.finish_step(
            start,
            StepRecord {
                node_id: meta.map(|m| m.node_id.clone()),
                kind: TraceStepKind::Trigger,
                label: meta
                    .and_then(|m| m.label.clone())
                    .filter(|s| !s.is_empty())
                    .unwrap_or(fallback_label),
                status: TraceStepStatus::Ok,
                branch: None,
                input,
                output,
                error: None,
                extra_plugin_us: 0,
            },
        );
    };
    let emit_err = |collector: &mut TraceCollector<'_>,
                    start: crate::trace::StepStart,
                    meta: Option<&TraceMeta>,
                    fallback_label: String,
                    failure: &Failure| {
        let msg = failure
            .problems
            .first()
            .map_or_else(|| failure.to_string(), |p| p.message.clone());
        collector.finish_step(
            start,
            StepRecord {
                node_id: meta.map(|m| m.node_id.clone()),
                kind: TraceStepKind::Trigger,
                label: meta
                    .and_then(|m| m.label.clone())
                    .filter(|s| !s.is_empty())
                    .unwrap_or(fallback_label),
                status: TraceStepStatus::Error,
                branch: None,
                input: None,
                output: None,
                error: Some(msg),
                extra_plugin_us: 0,
            },
        );
    };
    if rule.on.is_none() {
        let start = collector.begin_step();
        let meta = rule.trigger_nodes.first();
        let env = match bind_rule_scope_env(inputs, index, rule, scope, bindings, base) {
            Ok(env) => env,
            Err(failure) => {
                emit_err(collector, start, meta, "Formula".to_owned(), &failure);
                return Err(failure);
            }
        };
        let mut before_map = serde_json::Map::new();
        let mut after_map = serde_json::Map::new();
        for (name, handle) in &automation.context {
            let now_val = variable(&inputs.values, inputs.lists, name, handle, false);
            let old_val = variable(&inputs.values, inputs.lists, name, handle, true);
            if now_val != old_val {
                let label = collector.label_for(name).to_owned();
                before_map.insert(label.clone(), old_val);
                after_map.insert(label, now_val);
            }
        }
        emit(
            collector,
            start,
            meta,
            "Formula".to_owned(),
            (!before_map.is_empty()).then_some(Value::Object(before_map)),
            (!after_map.is_empty()).then_some(Value::Object(after_map)),
        );
        return Ok(env);
    }
    match fired {
        Fired::Schedule => {
            let start = collector.begin_step();
            let matching_meta = rule
                .triggers
                .iter()
                .enumerate()
                .find_map(|(pos, trig_idx)| {
                    matches!(automation.when.get(*trig_idx), Some(Trigger::Schedule(_)))
                        .then(|| rule.trigger_nodes.get(pos))
                        .flatten()
                })
                .or_else(|| rule.trigger_nodes.first());
            let env = match bind_rule_scope_env(inputs, index, rule, scope, bindings, base) {
                Ok(env) => env,
                Err(failure) => {
                    emit_err(
                        collector,
                        start,
                        matching_meta,
                        "Schedule".to_owned(),
                        &failure,
                    );
                    return Err(failure);
                }
            };
            emit(
                collector,
                start,
                matching_meta,
                "Schedule".to_owned(),
                None,
                Some(json!({ "kind": "schedule", "now": now })),
            );
            Ok(env)
        }
        Fired::Plugin {
            installation_id,
            trigger,
            inputs_json,
            payload,
        } => {
            let plugin_name = inputs
                .catalog
                .plugin(installation_id)
                .map_or("plugin", |p| p.name.as_str());
            let fallback = format!("{plugin_name}.{trigger}");
            let matching_meta = rule
                .triggers
                .iter()
                .enumerate()
                .find_map(|(pos, trig_idx)| {
                    let Some(
                        t @ Trigger::Plugin {
                            installation_id: id,
                            trigger: tr,
                            ..
                        },
                    ) = automation.when.get(*trig_idx)
                    else {
                        return None;
                    };
                    (id == installation_id
                        && tr == trigger
                        && evaluate_plugin_trigger_inputs(t, base, snapshot, inputs.catalog)
                            .is_some_and(|evaluated| evaluated == *inputs_json))
                    .then(|| rule.trigger_nodes.get(pos))
                    .flatten()
                })
                .or_else(|| rule.trigger_nodes.first());
            if let (Some(on_doc), Some(meta)) = (rule.on.as_ref(), matching_meta) {
                record_doc_reads(
                    inputs,
                    Some(meta.node_id.as_str()),
                    on_doc,
                    bindings,
                    collector,
                );
            }
            let start = collector.begin_step();
            let env = match bind_rule_scope_env(inputs, index, rule, scope, bindings, base) {
                Ok(env) => env,
                Err(failure) => {
                    emit_err(collector, start, matching_meta, fallback, &failure);
                    return Err(failure);
                }
            };
            emit(
                collector,
                start,
                matching_meta,
                fallback,
                None,
                Some(payload.clone()),
            );
            Ok(env)
        }
        Fired::BlockTrigger {
            fired: fired_trigger,
            ..
        } => {
            let start = collector.begin_step();
            let matching_meta = rule
                .triggers
                .iter()
                .enumerate()
                .find_map(|(pos, trig_idx)| {
                    automation
                        .when
                        .get(*trig_idx)
                        .is_some_and(|t| block_trigger_matches(t, fired_trigger))
                        .then(|| rule.trigger_nodes.get(pos))
                        .flatten()
                })
                .or_else(|| rule.trigger_nodes.first());
            let step_label = scheduled_trigger_step_label(&fired_trigger.trigger_kind);
            let env = match bind_rule_scope_env(inputs, index, rule, scope, bindings, base) {
                Ok(env) => env,
                Err(failure) => {
                    emit_err(collector, start, matching_meta, step_label, &failure);
                    return Err(failure);
                }
            };
            let payload_ty = TriggerRegistry::global()
                .find_by_trigger_kind(&fired_trigger.trigger_kind)
                .map_or(Type::Dict, |(_, desc)| desc.payload.clone());
            if let Err(error) =
                bindings.bind_value(engine::TRIGGER, &fired_trigger.payload, &payload_ty)
            {
                let failure = Failure {
                    problems: vec![Problem::in_rule(index, Part::Header, error)],
                };
                emit_err(collector, start, matching_meta, step_label, &failure);
                return Err(failure);
            }
            emit(
                collector,
                start,
                matching_meta,
                step_label,
                None,
                Some(fired_trigger.payload.clone()),
            );
            Ok(env)
        }
        _ => {
            let mut first_start = Some(collector.begin_step());
            let env = match bind_rule_scope_env(inputs, index, rule, scope, bindings, base) {
                Ok(env) => env,
                Err(failure) => {
                    let step_start = first_start.take().unwrap_or_else(|| collector.begin_step());
                    emit_err(
                        collector,
                        step_start,
                        rule.trigger_nodes.first(),
                        "Trigger".to_owned(),
                        &failure,
                    );
                    return Err(failure);
                }
            };
            let mut matched_positions = Vec::new();
            let mut first_block_payload: Option<(Value, Type)> = None;
            for (pos, trig_idx) in rule.triggers.iter().enumerate() {
                if let Some(trig) = automation.when.get(*trig_idx) {
                    if let Trigger::BlockTrigger {
                        handle,
                        trigger_kind,
                        ..
                    } = trig
                    {
                        if let Some(event) = BlockEventKind::from_trigger_kind(trigger_kind)
                            && let Some(payload) = eval_block_event_payload(
                                automation,
                                inputs.values.stored,
                                inputs.values.previous,
                                inputs.lists.0,
                                inputs.lists.1,
                                handle,
                                event,
                            )
                        {
                            if first_block_payload.is_none() {
                                let payload_ty = TriggerRegistry::global()
                                    .find_by_trigger_kind(trigger_kind)
                                    .map_or_else(
                                        || event.payload_type(),
                                        |(_, d)| d.payload.clone(),
                                    );
                                first_block_payload = Some((payload, payload_ty));
                            }
                            matched_positions.push((pos, trig));
                        }
                    } else if trigger_matches_change(
                        automation,
                        inputs.values.stored,
                        inputs.values.previous,
                        inputs.lists.0,
                        inputs.lists.1,
                        trig,
                    ) {
                        matched_positions.push((pos, trig));
                    }
                }
            }
            if let Some((ref payload, ref payload_ty)) = first_block_payload
                && let Err(error) = bindings.bind_value(engine::TRIGGER, payload, payload_ty)
            {
                let failure = Failure {
                    problems: vec![Problem::in_rule(index, Part::Header, error)],
                };
                let step_start = first_start.take().unwrap_or_else(|| collector.begin_step());
                emit_err(
                    collector,
                    step_start,
                    rule.trigger_nodes.first(),
                    "Trigger".to_owned(),
                    &failure,
                );
                return Err(failure);
            }
            let (default_in, default_out) = if let Some((ref payload, _)) = first_block_payload {
                (None, Some(payload.clone()))
            } else if let Some(val_name) = &scope.scope
                && let Some(handle) = automation.context.get(val_name)
            {
                let label = collector.label_for(val_name).to_owned();
                let old_val = variable(&inputs.values, inputs.lists, val_name, handle, true);
                let now_val = variable(&inputs.values, inputs.lists, val_name, handle, false);
                (
                    Some(json!({ label.clone(): old_val })),
                    Some(json!({ label: now_val })),
                )
            } else {
                (None, None)
            };
            if rule.trigger_nodes.len() == rule.triggers.len() && !matched_positions.is_empty() {
                for (pos, trig) in matched_positions {
                    let step_start = first_start.take().unwrap_or_else(|| collector.begin_step());
                    let meta = rule.trigger_nodes.get(pos);
                    let (t_in, t_out, fallback) = match trig {
                        Trigger::Changed { handle }
                        | Trigger::Added { handle }
                        | Trigger::Removed { handle } => {
                            let (base_name, _) = crate::model::split_path(handle);
                            let label = collector.label_for(base_name).to_owned();
                            if let Some(h) = automation.context.get(base_name) {
                                let old_v =
                                    variable(&inputs.values, inputs.lists, base_name, h, true);
                                let now_v =
                                    variable(&inputs.values, inputs.lists, base_name, h, false);
                                (
                                    Some(json!({ label.clone(): old_v })),
                                    Some(json!({ label.clone(): now_v })),
                                    format!("When {label} changes"),
                                )
                            } else {
                                (
                                    default_in.clone(),
                                    default_out.clone(),
                                    format!("When {label} changes"),
                                )
                            }
                        }
                        Trigger::BlockTrigger {
                            handle,
                            trigger_kind,
                            ..
                        } => {
                            let label = collector.label_for(handle).to_owned();
                            let payload =
                                BlockEventKind::from_trigger_kind(trigger_kind).and_then(|event| {
                                    eval_block_event_payload(
                                        automation,
                                        inputs.values.stored,
                                        inputs.values.previous,
                                        inputs.lists.0,
                                        inputs.lists.1,
                                        handle,
                                        event,
                                    )
                                });
                            let suffix = TriggerRegistry::global()
                                .find_by_trigger_kind(trigger_kind)
                                .map_or(trigger_kind.as_str(), |(_, d)| d.summary_label.as_str());
                            (
                                None,
                                payload.or_else(|| default_out.clone()),
                                format!("When {label} {suffix}"),
                            )
                        }
                        _ => (
                            default_in.clone(),
                            default_out.clone(),
                            "Trigger".to_owned(),
                        ),
                    };
                    emit(collector, step_start, meta, fallback, t_in, t_out);
                }
            } else {
                let fallback = rule.on.as_ref().map_or_else(
                    || "Trigger".to_owned(),
                    |on| {
                        let rendered = crate::listing::document_text(on, "", collector.labels());
                        if rendered.is_empty() {
                            "Trigger".to_owned()
                        } else {
                            format!("When {rendered}")
                        }
                    },
                );
                let step_start = first_start.take().unwrap_or_else(|| collector.begin_step());
                emit(
                    collector,
                    step_start,
                    rule.trigger_nodes.first(),
                    fallback,
                    default_in,
                    default_out,
                );
            }
            Ok(env)
        }
    }
}
#[expect(
    clippy::too_many_arguments,
    reason = "carries snapshot, fired trigger, and trace collector"
)]
fn run_rule(
    inputs: &RuleInputs<'_>,
    index: usize,
    scope: &ScopeRule,
    fired: &Fired,
    now: i64,
    snapshot: &[(String, Value, Type)],
    bindings: &mut Bindings,
    base: &Env,
    ran_functions: &mut BTreeSet<String>,
    combined: &mut Combined,
    collector: &mut TraceCollector<'_>,
) -> Result<RuleRun, Failure> {
    let automation = inputs.automation;
    let rule = &automation.rules[index];
    collector.clear_recorded_reads();
    let (mut env, bound_mask) = record_rule_triggers(
        inputs, index, rule, scope, fired, now, snapshot, bindings, base, collector,
    )?;
    combined.trigger_block_id = fired_block_id(fired).or_else(|| {
        bindings
            .preview(engine::TRIGGER)
            .and_then(|val| payload_block_id(&val))
    });
    for (number, condition) in rule.conditions.iter().enumerate() {
        let part = Part::Condition(number);
        let fallback_meta = rule.condition_nodes.get(number).and_then(Option::as_ref);
        let (held, _) = eval_condition_expr(
            inputs,
            index,
            None,
            part,
            condition,
            fallback_meta,
            false,
            (scope, &env),
            bindings,
            collector,
        )?;
        if !held {
            return Ok(RuleRun {
                rule: index,
                skipped: Some(number),
                writes: Vec::new(),
                notifications: Vec::new(),
            });
        }
    }
    if let Some(value) = scope.scope.as_deref() {
        let action_mask = needed_parts_in_actions(&rule.then, &automation.functions, value)
            .difference(bound_mask);
        bind_scope_parts(inputs, index, scope, action_mask, bindings)?;
    }
    let mut touched = BTreeSet::new();
    let entry_start = combined.appended_entry_count();
    let notif_start = combined.notification_count();
    exec_actions(
        inputs,
        index,
        None,
        None,
        &rule.then,
        scope,
        &mut env,
        base,
        bindings,
        ran_functions,
        combined,
        &mut touched,
        collector,
        1,
    )?;
    let entry_end = combined.appended_entry_count();
    let notif_end = combined.notification_count();
    Ok(RuleRun {
        rule: index,
        skipped: None,
        writes: combined.writes(Some(&touched), Some(entry_start..entry_end)),
        notifications: combined.notifications(Some(notif_start..notif_end)),
    })
}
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
fn block_trigger_matches(trigger: &Trigger, fired: &FiredTriggerPayload) -> bool {
    let Trigger::BlockTrigger {
        block,
        trigger_kind,
        slot_key,
        ..
    } = trigger
    else {
        return false;
    };
    if trigger_kind != &fired.trigger_kind {
        return false;
    }
    if !slot_key.is_empty() && slot_key != &fired.slot_key {
        return false;
    }
    block == &fired.owner_id
        || fired
            .parent_block_id
            .as_deref()
            .is_some_and(|parent| parent == block)
}

fn scheduled_trigger_step_label(trigger_kind: &str) -> String {
    match trigger_kind {
        crate::triggers::providers::poll::POLL_DEADLINE_KIND => "Poll deadline".to_owned(),
        crate::triggers::providers::recurring::RECURRING_TASK_DUE_KIND => {
            "Recurring task due".to_owned()
        }
        kind => TriggerRegistry::global()
            .find_by_trigger_kind(kind)
            .map_or_else(|| kind.to_owned(), |(_, d)| d.label.clone()),
    }
}

#[must_use]
pub fn automation_trigger_subscriptions(
    automation: &Automation,
    stored: &BTreeMap<Location, Value>,
    members: &Members,
    catalog: &PluginCatalog,
) -> Vec<AutomationTriggerSubscription> {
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
    let registry = TriggerRegistry::global();
    let mut out = BTreeSet::new();
    for trigger in &automation.when {
        match trigger {
            Trigger::Plugin {
                installation_id,
                trigger: trigger_name,
                ..
            } => {
                if let Some(inputs_json) =
                    evaluate_plugin_trigger_inputs(trigger, &env, &snapshot, catalog)
                {
                    out.insert(AutomationTriggerSubscription {
                        target_owner_kind: TriggerOwnerKind::Plugin,
                        target_owner_id: installation_id.clone(),
                        trigger_kind: trigger_name.clone(),
                        match_scope: TriggerMatchScope::Exact,
                        inputs_json,
                    });
                }
            }
            Trigger::BlockTrigger {
                handle,
                block,
                trigger_kind,
                ..
            } => {
                let Some((_, desc)) = registry.find_by_trigger_kind(trigger_kind) else {
                    continue;
                };
                if desc.locality.runs_on_device() {
                    continue;
                }
                let found_handle = automation.context.get(handle.trim());
                let resolved_block = found_handle
                    .and_then(Handle::trigger_block_id)
                    .map(str::to_owned)
                    .or_else(|| (!block.trim().is_empty()).then(|| block.trim().to_owned()));
                let Some(block_id) = resolved_block else {
                    continue;
                };
                let match_scope =
                    found_handle.map_or(TriggerMatchScope::Exact, Handle::trigger_match_scope);
                out.insert(AutomationTriggerSubscription {
                    target_owner_kind: TriggerOwnerKind::Block,
                    target_owner_id: block_id,
                    trigger_kind: trigger_kind.clone(),
                    match_scope,
                    inputs_json: "{}".to_owned(),
                });
            }
            _ => {}
        }
    }
    out.into_iter().collect()
}

#[must_use]
pub fn plugin_trigger_subscriptions(
    automation: &Automation,
    stored: &BTreeMap<Location, Value>,
    members: &Members,
    catalog: &PluginCatalog,
) -> Vec<PluginTriggerSubscriptionKey> {
    automation_trigger_subscriptions(automation, stored, members, catalog)
        .into_iter()
        .filter(|sub| sub.target_owner_kind == TriggerOwnerKind::Plugin)
        .map(|sub| PluginTriggerSubscriptionKey {
            installation_id: sub.target_owner_id,
            trigger: sub.trigger_kind,
            inputs_json: sub.inputs_json,
        })
        .collect()
}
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
    collector: &mut TraceCollector<'_>,
) -> Result<Outcome, Failure> {
    let values = Values { stored, previous };
    let env = env_of(&automation.context);
    let flow_reads = FlowReadIndex::from_flow(automation.flow.as_ref());
    let loop_traces = LoopTraceIndex::from_flow(automation.flow.as_ref());
    let mut read_durations = BTreeMap::new();
    let mut snapshot: Vec<(String, Value, Type)> = Vec::with_capacity(automation.context.len());
    for (name, handle) in &automation.context {
        let val = if flow_reads.is_empty() {
            variable(&values, lists, name, handle, false)
        } else {
            let t0 = collector.raw_clock_us();
            let val = variable(&values, lists, name, handle, false);
            let elapsed = collector.raw_clock_us().saturating_sub(t0);
            read_durations.insert(name.clone(), elapsed);
            val
        };
        snapshot.push((name.clone(), val, handle.ty()));
    }
    let matching: Vec<usize> = match fired {
        Fired::Rules { rules } => rules.clone(),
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
        Fired::BlockTrigger {
            fired: fired_trigger,
            ..
        } => automation
            .rules
            .iter()
            .enumerate()
            .filter(|(_, rule)| {
                rule.triggers.iter().any(|trigger| {
                    automation
                        .when
                        .get(*trigger)
                        .is_some_and(|t| block_trigger_matches(t, fired_trigger))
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
                snapshot.clone(),
                now,
                trigger_dynamic,
                (Value::Object(serde_json::Map::new()), Type::Dict),
            )
            .map_err(|error| Failure::one(Part::Definition, error))?
        }
        _ => Bindings::values(
            snapshot.clone(),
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
        flow_reads,
        loop_traces,
        read_durations,
    };
    let default_scope = ScopeRule::default();
    let mut ran_functions = BTreeSet::new();
    let mut combined = Combined::default();
    let mut runs = Vec::new();
    engine::warm_engine();
    collector.reset_start();
    for index in matching {
        if index >= automation.rules.len() {
            continue;
        }
        let scope = rule_scopes
            .get(index)
            .and_then(Option::as_ref)
            .unwrap_or(&default_scope);
        let size = bindings.mark();
        let ran = run_rule(
            &inputs,
            index,
            scope,
            fired,
            now,
            &snapshot,
            &mut bindings,
            &env,
            &mut ran_functions,
            &mut combined,
            collector,
        );
        bindings.rewind(size);
        runs.push(ran?);
    }
    Ok(Outcome::Rules {
        rules: runs,
        writes: combined.writes(None, None),
        notifications: combined.notifications(None),
    })
}
