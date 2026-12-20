use std::collections::BTreeMap;

use planrs_richtext::expression::{
    Expression, ItemField, NotUnderstood, Piece, ReadError, ValueNode, from_tree_json,
};
use serde::de::value::MapAccessDeserializer;
use serde::de::{self, MapAccess, Visitor};
use serde::{Deserialize, Deserializer, Serialize};

use crate::analysis::{MAX_CONDITIONS, MAX_TRIGGERS};
use crate::trace::{MAX_TRACE_KIND_BYTES, MAX_TRACE_LABEL_BYTES, MAX_TRACE_NODE_ID_BYTES};

use super::flow::{FlowUi, StoredFlowGraph, validate_flow, validate_ui};
use super::{Automation, ConcurrencyPolicy, enabled};
pub const RULES_FIELD: &str = "rules";
pub const FUNCTIONS_FIELD: &str = "functions";
pub const MAX_FUNCTIONS: usize = 16;
pub const MAX_ACTION_DEPTH: usize = 16;
pub const MAX_EXPANDED_ACTIONS: usize = 512;
pub const MAX_CONDITION_DEPTH: usize = 16;
pub const MAX_CONDITION_ITEMS: usize = 32;
pub const MAX_CONDITION_NODES: usize = 128;
pub const MAX_RULE_CONDITION_NODES: usize = 256;
pub const MAX_AUTOMATION_CONDITION_NODES: usize = 1_024;
pub const MAX_RULES_JSON_DEPTH: usize = 96;
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ConditionBoundError {
    Depth,
    Nodes,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TraceMeta {
    pub node_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ConditionExpr {
    Expr {
        expr: Expression,
        trace: Option<TraceMeta>,
    },
    And {
        trace: TraceMeta,
        items: Vec<Self>,
    },
    Or {
        trace: TraceMeta,
        items: Vec<Self>,
    },
    Not {
        trace: TraceMeta,
        item: Box<Self>,
    },
}

impl ConditionExpr {
    #[must_use]
    pub const fn plain(expr: Expression) -> Self {
        Self::Expr { expr, trace: None }
    }
    pub fn expressions<'a>(&'a self, out: &mut Vec<&'a Expression>) {
        let mut stack = vec![self];
        while let Some(node) = stack.pop() {
            match node {
                Self::Expr { expr, .. } => out.push(expr),
                Self::And { items, .. } | Self::Or { items, .. } => {
                    for item in items.iter().rev() {
                        stack.push(item);
                    }
                }
                Self::Not { item, .. } => stack.push(item),
            }
        }
    }
    #[must_use]
    pub fn node_count(&self) -> usize {
        let mut count = 0usize;
        let mut stack = vec![self];
        while let Some(node) = stack.pop() {
            count = count.saturating_add(1);
            match node {
                Self::Expr { .. } => {}
                Self::And { items, .. } | Self::Or { items, .. } => {
                    stack.extend(items.iter());
                }
                Self::Not { item, .. } => stack.push(item),
            }
        }
        count
    }
    #[must_use]
    pub fn max_depth(&self) -> usize {
        let mut max = 0usize;
        let mut stack = vec![(self, 1usize)];
        while let Some((node, depth)) = stack.pop() {
            max = max.max(depth);
            match node {
                Self::Expr { .. } => {}
                Self::And { items, .. } | Self::Or { items, .. } => {
                    for item in items {
                        stack.push((item, depth.saturating_add(1)));
                    }
                }
                Self::Not { item, .. } => stack.push((item, depth.saturating_add(1))),
            }
        }
        max
    }
    pub(crate) fn check_bounds(
        &self,
        max_depth: usize,
        max_nodes: usize,
    ) -> Result<usize, ConditionBoundError> {
        let mut count = 0usize;
        let mut stack = vec![(self, 1usize)];
        while let Some((node, depth)) = stack.pop() {
            if depth > max_depth {
                return Err(ConditionBoundError::Depth);
            }
            count = count.saturating_add(1);
            if count > max_nodes {
                return Err(ConditionBoundError::Nodes);
            }
            match node {
                Self::Expr { .. } => {}
                Self::And { items, .. } | Self::Or { items, .. } => {
                    if count
                        .saturating_add(stack.len())
                        .saturating_add(items.len())
                        > max_nodes
                    {
                        return Err(ConditionBoundError::Nodes);
                    }
                    for item in items.iter().rev() {
                        stack.push((item, depth.saturating_add(1)));
                    }
                }
                Self::Not { item, .. } => stack.push((item, depth.saturating_add(1))),
            }
        }
        Ok(count)
    }
    #[must_use]
    pub(crate) fn holds_nul(&self) -> bool {
        let mut stack = vec![self];
        while let Some(node) = stack.pop() {
            match node {
                Self::Expr { trace, .. } => {
                    if trace.as_ref().is_some_and(trace_meta_holds_nul) {
                        return true;
                    }
                }
                Self::And { trace, items } | Self::Or { trace, items } => {
                    if trace_meta_holds_nul(trace) {
                        return true;
                    }
                    stack.extend(items.iter());
                }
                Self::Not { trace, item } => {
                    if trace_meta_holds_nul(trace) {
                        return true;
                    }
                    stack.push(item);
                }
            }
        }
        false
    }
}

pub(crate) fn trace_meta_holds_nul(meta: &TraceMeta) -> bool {
    meta.node_id.contains('\0')
        || meta.kind.as_deref().is_some_and(|text| text.contains('\0'))
        || meta
            .label
            .as_deref()
            .is_some_and(|text| text.contains('\0'))
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Rule {
    pub on: Option<Expression>,
    pub conditions: Vec<ConditionExpr>,
    pub then: Vec<RuleAction>,
    pub triggers: Vec<usize>,
    pub trigger_nodes: Vec<TraceMeta>,
    pub condition_nodes: Vec<Option<TraceMeta>>,
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Target {
    Value(ValueNode),
    Item(ItemField),
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RuleFunction {
    pub name: String,
    pub then: Vec<RuleAction>,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NotificationLinkTarget {
    #[serde(rename = "$ref")]
    pub document_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub section: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub property: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum NotificationLink {
    Expression(Expression),
    Target(NotificationLinkTarget),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RuleAction {
    Set {
        target: Target,
        value: Expression,
        trace: Option<TraceMeta>,
    },
    Append {
        target: Target,
        value: Expression,
        trace: Option<TraceMeta>,
    },
    ForEach {
        list: Expression,
        item: String,
        then: Vec<Self>,
        trace: Option<TraceMeta>,
    },
    Call {
        value: Expression,
        name: Option<String>,
        trace: Option<TraceMeta>,
    },
    Let {
        name: String,
        value: Expression,
        trace: Option<TraceMeta>,
    },
    If {
        condition: ConditionExpr,
        then: Vec<Self>,
        else_then: Vec<Self>,
        trace: Option<TraceMeta>,
    },
    Invoke {
        function: String,
        trace: Option<TraceMeta>,
    },
    Notify {
        title: Expression,
        body: Option<Expression>,
        recipient: Option<Expression>,
        action_label: Option<Expression>,
        link: Option<NotificationLink>,
        trace: Option<TraceMeta>,
    },
}
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct StoredRules {
    name: String,
    #[serde(default = "enabled")]
    enabled: bool,
    #[serde(default)]
    concurrency: ConcurrencyPolicy,
    rules: Vec<StoredRule>,
    #[serde(default)]
    functions: Vec<StoredFunction>,
    #[serde(default, rename = "tables")]
    _tables: Option<serde_json::Value>,
    #[serde(default)]
    ui: Option<FlowUi>,
    #[serde(default)]
    flow: Option<StoredFlowGraph>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct StoredFunction {
    name: String,
    #[serde(default)]
    then: Vec<StoredAction>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct StoredRule {
    #[serde(default)]
    on: Option<String>,
    #[serde(default, rename = "if")]
    conditions: Vec<StoredCondition>,
    #[serde(default)]
    then: Vec<StoredAction>,
    #[serde(default)]
    trigger_nodes: Vec<TraceMeta>,
    #[serde(default)]
    condition_nodes: Vec<Option<TraceMeta>>,
}

#[derive(Debug)]
enum StoredCondition {
    Plain(String),
    Tree(StoredConditionTree),
}

impl<'de> Deserialize<'de> for StoredCondition {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        struct ConditionVisitor;

        impl<'de> Visitor<'de> for ConditionVisitor {
            type Value = StoredCondition;

            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("an expression string or a traced condition object")
            }

            fn visit_str<E>(self, value: &str) -> Result<Self::Value, E>
            where
                E: de::Error,
            {
                Ok(StoredCondition::Plain(value.to_owned()))
            }

            fn visit_string<E>(self, value: String) -> Result<Self::Value, E>
            where
                E: de::Error,
            {
                Ok(StoredCondition::Plain(value))
            }

            fn visit_map<A>(self, map: A) -> Result<Self::Value, A::Error>
            where
                A: MapAccess<'de>,
            {
                StoredConditionTree::deserialize(MapAccessDeserializer::new(map))
                    .map(StoredCondition::Tree)
            }
        }

        deserializer.deserialize_any(ConditionVisitor)
    }
}

#[derive(Debug, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
enum StoredConditionTree {
    Leaf {
        node_id: String,
        expr: String,
        #[serde(default)]
        label: Option<String>,
    },
    And {
        node_id: String,
        items: Vec<StoredCondition>,
        #[serde(default)]
        label: Option<String>,
    },
    Or {
        node_id: String,
        items: Vec<StoredCondition>,
        #[serde(default)]
        label: Option<String>,
    },
    Not {
        node_id: String,
        item: Box<StoredCondition>,
        #[serde(default)]
        label: Option<String>,
    },
}

#[derive(Debug, Deserialize)]
#[serde(untagged)]
enum StoredNotificationLink {
    Expression(String),
    Target(NotificationLinkTarget),
}

#[derive(Debug, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
enum StoredAction {
    Set {
        target: serde_json::Value,
        value: String,
        #[serde(default)]
        trace: Option<TraceMeta>,
    },
    Append {
        target: serde_json::Value,
        value: String,
        #[serde(default)]
        trace: Option<TraceMeta>,
    },
    ForEach {
        list: String,
        item: String,
        then: Vec<Self>,
        #[serde(default)]
        trace: Option<TraceMeta>,
    },
    Call {
        value: String,
        #[serde(default, rename = "as")]
        name: Option<String>,
        #[serde(default)]
        trace: Option<TraceMeta>,
    },
    Let {
        #[serde(rename = "as", alias = "name")]
        name: String,
        value: String,
        #[serde(default)]
        trace: Option<TraceMeta>,
    },
    If {
        condition: StoredCondition,
        #[serde(default)]
        then: Vec<Self>,
        #[serde(default, rename = "else")]
        else_then: Vec<Self>,
        #[serde(default)]
        trace: Option<TraceMeta>,
    },
    Invoke {
        function: String,
        #[serde(default)]
        trace: Option<TraceMeta>,
    },
    Notify {
        title: String,
        #[serde(default)]
        body: Option<String>,
        #[serde(default)]
        recipient: Option<String>,
        #[serde(default)]
        action_label: Option<String>,
        #[serde(default)]
        link: Option<StoredNotificationLink>,
        #[serde(default)]
        trace: Option<TraceMeta>,
    },
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Unread {
    pub why: NotUnderstood,
    pub message: String,
}
fn where_in(rule: usize, what: &str) -> String {
    format!("rule {}'s {what}", rule + 1)
}

fn validate_notification_link_target(
    target: &NotificationLinkTarget,
    at: impl FnOnce() -> String,
) -> Result<NotificationLinkTarget, Unread> {
    let damaged = |detail: &str| Unread {
        why: NotUnderstood::Damaged,
        message: format!("{}'s link {detail}", at()),
    };
    let doc = target.document_id.trim();
    if doc.is_empty() || doc.len() > 128 || doc.contains('\0') {
        return Err(damaged("must name a valid document reference"));
    }
    let section = match target.section.as_deref().map(str::trim) {
        Some("") | None => None,
        Some(value) if value.len() > 128 || value.contains('\0') => {
            return Err(damaged("has an invalid section reference"));
        }
        Some(value) => Some(value.to_owned()),
    };
    let property = match target.property.as_deref().map(str::trim) {
        Some("") | None => None,
        Some(value) if value.len() > 256 || value.contains('\0') => {
            return Err(damaged("has an invalid property reference"));
        }
        Some(value) => Some(value.to_owned()),
    };
    Ok(NotificationLinkTarget {
        document_id: doc.to_owned(),
        section,
        property,
    })
}

fn validate_trace_meta(meta: &TraceMeta, at: impl FnOnce() -> String) -> Result<TraceMeta, Unread> {
    let damaged = |detail: String| Unread {
        why: NotUnderstood::Damaged,
        message: format!("{}'s trace metadata {detail}", at()),
    };
    if meta.node_id.trim().is_empty()
        || meta.node_id.len() > MAX_TRACE_NODE_ID_BYTES
        || meta.node_id.contains('\0')
    {
        return Err(damaged("has an invalid node_id".to_owned()));
    }
    if let Some(kind) = &meta.kind
        && (kind.len() > MAX_TRACE_KIND_BYTES || kind.contains('\0'))
    {
        return Err(damaged("has an invalid kind".to_owned()));
    }
    if let Some(label) = &meta.label
        && (label.len() > MAX_TRACE_LABEL_BYTES || label.contains('\0'))
    {
        return Err(damaged("has an invalid label".to_owned()));
    }
    Ok(meta.clone())
}

struct ConditionBudget<'a> {
    owner_nodes: usize,
    total_nodes: &'a mut usize,
}

impl ConditionBudget<'_> {
    fn charge_node(
        &mut self,
        tree_nodes: &mut usize,
        at: &dyn Fn() -> String,
    ) -> Result<(), Unread> {
        *tree_nodes = tree_nodes.saturating_add(1);
        if *tree_nodes > MAX_CONDITION_NODES {
            return Err(Unread {
                why: NotUnderstood::Damaged,
                message: format!(
                    "{} exceeds maximum of {MAX_CONDITION_NODES} condition nodes",
                    at()
                ),
            });
        }
        self.owner_nodes = self.owner_nodes.saturating_add(1);
        if self.owner_nodes > MAX_RULE_CONDITION_NODES {
            return Err(Unread {
                why: NotUnderstood::Damaged,
                message: format!(
                    "{} exceeds maximum of {MAX_RULE_CONDITION_NODES} total condition nodes",
                    at()
                ),
            });
        }
        *self.total_nodes = self.total_nodes.saturating_add(1);
        if *self.total_nodes > MAX_AUTOMATION_CONDITION_NODES {
            return Err(Unread {
                why: NotUnderstood::Damaged,
                message: format!(
                    "{} exceeds maximum of {MAX_AUTOMATION_CONDITION_NODES} condition nodes in one automation",
                    at()
                ),
            });
        }
        Ok(())
    }
}

fn precheck_condition_value(
    root: &serde_json::Value,
    budget: &mut ConditionBudget<'_>,
    at: &dyn Fn() -> String,
) -> Result<(), Unread> {
    let mut tree_nodes = 0usize;
    let mut stack: Vec<(&serde_json::Value, usize)> = vec![(root, 1)];
    while let Some((node, depth)) = stack.pop() {
        if depth > MAX_CONDITION_DEPTH {
            return Err(Unread {
                why: NotUnderstood::Damaged,
                message: format!("{} exceeds maximum depth of {MAX_CONDITION_DEPTH}", at()),
            });
        }
        budget.charge_node(&mut tree_nodes, at)?;
        let Some(map) = node.as_object() else {
            continue;
        };
        let op = map.get("op").and_then(serde_json::Value::as_str);
        if let Some(items) = map.get("items").and_then(serde_json::Value::as_array) {
            if matches!(op, Some("and" | "or")) && items.len() > MAX_CONDITION_ITEMS {
                return Err(Unread {
                    why: NotUnderstood::Damaged,
                    message: format!(
                        "{} must hold between 1 and {MAX_CONDITION_ITEMS} items",
                        at()
                    ),
                });
            }
            if tree_nodes
                .saturating_add(stack.len())
                .saturating_add(items.len())
                > MAX_CONDITION_NODES
            {
                return Err(Unread {
                    why: NotUnderstood::Damaged,
                    message: format!(
                        "{} exceeds maximum of {MAX_CONDITION_NODES} condition nodes",
                        at()
                    ),
                });
            }
            for child in items.iter().rev() {
                stack.push((child, depth + 1));
            }
        }
        if let Some(item) = map.get("item") {
            stack.push((item, depth + 1));
        }
    }
    Ok(())
}

fn precheck_actions_value(
    actions: &[serde_json::Value],
    budget: &mut ConditionBudget<'_>,
    at: &dyn Fn(usize) -> String,
) -> Result<(), Unread> {
    struct ActionFrame<'a> {
        list: &'a [serde_json::Value],
        index: usize,
        depth: usize,
        root_index: Option<usize>,
    }

    let mut stack = vec![ActionFrame {
        list: actions,
        index: 0,
        depth: 1,
        root_index: None,
    }];
    while let Some(frame) = stack.last_mut() {
        if frame.depth > MAX_ACTION_DEPTH {
            return Err(Unread {
                why: NotUnderstood::Damaged,
                message: format!("nested actions exceed maximum depth of {MAX_ACTION_DEPTH}"),
            });
        }
        if frame.index >= frame.list.len() {
            stack.pop();
            continue;
        }
        let idx = frame.index;
        let depth = frame.depth;
        let root_index = frame.root_index.unwrap_or(idx);
        let action = &frame.list[idx];
        frame.index += 1;
        let Some(map) = action.as_object() else {
            continue;
        };
        if let Some(condition) = map.get("condition") {
            precheck_condition_value(condition, budget, &|| {
                format!("{}'s condition", at(root_index))
            })?;
        }
        if let Some(else_arr) = map.get("else").and_then(serde_json::Value::as_array)
            && !else_arr.is_empty()
        {
            stack.push(ActionFrame {
                list: else_arr.as_slice(),
                index: 0,
                depth: depth + 1,
                root_index: Some(root_index),
            });
        }
        if let Some(then_arr) = map.get("then").and_then(serde_json::Value::as_array)
            && !then_arr.is_empty()
        {
            stack.push(ActionFrame {
                list: then_arr.as_slice(),
                index: 0,
                depth: depth + 1,
                root_index: Some(root_index),
            });
        }
    }
    Ok(())
}

fn precheck_json_depth(root: &serde_json::Value) -> Result<(), Unread> {
    let mut stack: Vec<(&serde_json::Value, usize)> = vec![(root, 1)];
    while let Some((node, depth)) = stack.pop() {
        if depth > MAX_RULES_JSON_DEPTH {
            return Err(Unread {
                why: NotUnderstood::Damaged,
                message: format!(
                    "automation JSON exceeds maximum nesting depth of {MAX_RULES_JSON_DEPTH}"
                ),
            });
        }
        match node {
            serde_json::Value::Array(items) => {
                let next = depth + 1;
                for item in items {
                    if item.is_array() || item.is_object() {
                        stack.push((item, next));
                    } else if next > MAX_RULES_JSON_DEPTH {
                        return Err(Unread {
                            why: NotUnderstood::Damaged,
                            message: format!(
                                "automation JSON exceeds maximum nesting depth of {MAX_RULES_JSON_DEPTH}"
                            ),
                        });
                    }
                }
            }
            serde_json::Value::Object(entries) => {
                let next = depth + 1;
                for val in entries.values() {
                    if val.is_array() || val.is_object() {
                        stack.push((val, next));
                    } else if next > MAX_RULES_JSON_DEPTH {
                        return Err(Unread {
                            why: NotUnderstood::Damaged,
                            message: format!(
                                "automation JSON exceeds maximum nesting depth of {MAX_RULES_JSON_DEPTH}"
                            ),
                        });
                    }
                }
            }
            _ => {}
        }
    }
    Ok(())
}

fn precheck_rules_value(value: &serde_json::Value) -> Result<(), Unread> {
    let Some(root) = value.as_object() else {
        return precheck_json_depth(value);
    };
    let mut total_nodes = 0usize;
    if let Some(rules) = root.get(RULES_FIELD).and_then(serde_json::Value::as_array) {
        for (number, rule) in rules.iter().enumerate() {
            let Some(rule_obj) = rule.as_object() else {
                continue;
            };
            let mut budget = ConditionBudget {
                owner_nodes: 0,
                total_nodes: &mut total_nodes,
            };
            if let Some(conditions) = rule_obj.get("if").and_then(serde_json::Value::as_array) {
                for (index, condition) in conditions.iter().enumerate() {
                    precheck_condition_value(condition, &mut budget, &|| {
                        where_in(number, &format!("condition {}", index + 1))
                    })?;
                }
            }
            if let Some(then) = rule_obj.get("then").and_then(serde_json::Value::as_array) {
                precheck_actions_value(then, &mut budget, &|index| {
                    where_in(number, &format!("action {}", index + 1))
                })?;
            }
        }
    }
    if let Some(functions) = root
        .get(FUNCTIONS_FIELD)
        .and_then(serde_json::Value::as_array)
    {
        for (number, func) in functions.iter().enumerate() {
            let Some(func_obj) = func.as_object() else {
                continue;
            };
            let label = match func_obj
                .get("name")
                .and_then(serde_json::Value::as_str)
                .map(str::trim)
            {
                Some(name) if !name.is_empty() => format!("function '{name}'"),
                _ => format!("function {}", number + 1),
            };
            let mut budget = ConditionBudget {
                owner_nodes: 0,
                total_nodes: &mut total_nodes,
            };
            if let Some(then) = func_obj.get("then").and_then(serde_json::Value::as_array) {
                precheck_actions_value(then, &mut budget, &|index| {
                    format!("{label}'s action {}", index + 1)
                })?;
            }
        }
    }
    precheck_json_depth(value)
}

fn read_condition(
    stored: &StoredCondition,
    fallback_trace: Option<&TraceMeta>,
    depth: usize,
    tree_nodes: &mut usize,
    budget: &mut ConditionBudget<'_>,
    at: &dyn Fn() -> String,
) -> Result<ConditionExpr, Unread> {
    if depth > MAX_CONDITION_DEPTH {
        return Err(Unread {
            why: NotUnderstood::Damaged,
            message: format!("{} exceeds maximum depth of {MAX_CONDITION_DEPTH}", at()),
        });
    }
    budget.charge_node(tree_nodes, at)?;
    match stored {
        StoredCondition::Plain(text) => Ok(ConditionExpr::Expr {
            expr: document(text, at)?,
            trace: fallback_trace
                .map(|meta| validate_trace_meta(meta, at))
                .transpose()?,
        }),
        StoredCondition::Tree(tree) => match tree {
            StoredConditionTree::Leaf {
                node_id,
                expr,
                label,
            } => {
                let trace = validate_trace_meta(
                    &TraceMeta {
                        node_id: node_id.clone(),
                        kind: Some("condition".to_owned()),
                        label: label.clone(),
                    },
                    at,
                )?;
                Ok(ConditionExpr::Expr {
                    expr: document(expr, at)?,
                    trace: Some(trace),
                })
            }
            StoredConditionTree::And {
                node_id,
                items,
                label,
            }
            | StoredConditionTree::Or {
                node_id,
                items,
                label,
            } => {
                if items.is_empty() || items.len() > MAX_CONDITION_ITEMS {
                    return Err(Unread {
                        why: NotUnderstood::Damaged,
                        message: format!(
                            "{} must hold between 1 and {MAX_CONDITION_ITEMS} items",
                            at()
                        ),
                    });
                }
                let trace = validate_trace_meta(
                    &TraceMeta {
                        node_id: node_id.clone(),
                        kind: Some("logic_gate".to_owned()),
                        label: label.clone(),
                    },
                    at,
                )?;
                let mut parsed = Vec::with_capacity(items.len());
                for (idx, child) in items.iter().enumerate() {
                    parsed.push(read_condition(
                        child,
                        None,
                        depth + 1,
                        tree_nodes,
                        budget,
                        &|| format!("{} item {}", at(), idx + 1),
                    )?);
                }
                if matches!(tree, StoredConditionTree::And { .. }) {
                    Ok(ConditionExpr::And {
                        trace,
                        items: parsed,
                    })
                } else {
                    Ok(ConditionExpr::Or {
                        trace,
                        items: parsed,
                    })
                }
            }
            StoredConditionTree::Not {
                node_id,
                item,
                label,
            } => {
                let trace = validate_trace_meta(
                    &TraceMeta {
                        node_id: node_id.clone(),
                        kind: Some("logic_gate".to_owned()),
                        label: label.clone(),
                    },
                    at,
                )?;
                let parsed = read_condition(item, None, depth + 1, tree_nodes, budget, &|| {
                    format!("{} inner", at())
                })?;
                Ok(ConditionExpr::Not {
                    trace,
                    item: Box::new(parsed),
                })
            }
        },
    }
}
fn document(text: &str, at: impl FnOnce() -> String) -> Result<Expression, Unread> {
    planrs_richtext::expression::read(text).map_err(|error| {
        let why = match error {
            ReadError::NotUnderstood(why) => why,
            ReadError::TooLarge => NotUnderstood::Damaged,
        };
        let message = match error {
            ReadError::TooLarge => format!(
                "{} is larger than {} bytes",
                at(),
                planrs_richtext::expression::MAX_INPUT_BYTES
            ),
            ReadError::NotUnderstood(why) => format!("{} is {}", at(), why.wording()),
        };
        Unread { why, message }
    })
}
fn target(stored: &serde_json::Value, at: impl Fn() -> String) -> Result<Target, Unread> {
    let damaged = || Unread {
        why: NotUnderstood::Damaged,
        message: format!("{}'s target is damaged", at()),
    };
    let tree = serde_json::json!({ "code": [stored] });
    match from_tree_json(&tree).map_err(|_| damaged())? {
        Expression::Code(pieces) => match pieces.as_slice() {
            [Piece::Value(value)] if value.of.is_none() => Ok(Target::Value(value.clone())),
            [Piece::Item(item)] if !item.old => Ok(Target::Item(item.field.clone())),
            _ => Err(damaged()),
        },
        Expression::Template(_) => Err(damaged()),
    }
}

fn rule_actions(
    stored: &[StoredAction],
    depth: usize,
    budget: &mut ConditionBudget<'_>,
    at: &dyn Fn(usize) -> String,
) -> Result<Vec<RuleAction>, Unread> {
    if depth > MAX_ACTION_DEPTH {
        return Err(Unread {
            why: NotUnderstood::Damaged,
            message: format!("nested actions exceed maximum depth of {MAX_ACTION_DEPTH}"),
        });
    }
    let mut out = Vec::with_capacity(stored.len());
    for (index, action) in stored.iter().enumerate() {
        let at = || at(index);
        out.push(match action {
            StoredAction::Set {
                target: to,
                value,
                trace,
            } => RuleAction::Set {
                target: target(to, at)?,
                value: document(value, || format!("{}'s value", at()))?,
                trace: trace
                    .as_ref()
                    .map(|meta| validate_trace_meta(meta, at))
                    .transpose()?,
            },
            StoredAction::Append {
                target: to,
                value,
                trace,
            } => RuleAction::Append {
                target: target(to, at)?,
                value: document(value, || format!("{}'s value", at()))?,
                trace: trace
                    .as_ref()
                    .map(|meta| validate_trace_meta(meta, at))
                    .transpose()?,
            },
            StoredAction::ForEach {
                list,
                item,
                then,
                trace,
            } => RuleAction::ForEach {
                list: document(list, || format!("{}'s list", at()))?,
                item: item.clone(),
                then: rule_actions(then, depth + 1, budget, &|inner| {
                    format!("{}'s action {}", at(), inner + 1)
                })?,
                trace: trace
                    .as_ref()
                    .map(|meta| validate_trace_meta(meta, at))
                    .transpose()?,
            },
            StoredAction::Call { value, name, trace } => RuleAction::Call {
                value: document(value, || format!("{}'s value", at()))?,
                name: name.clone(),
                trace: trace
                    .as_ref()
                    .map(|meta| validate_trace_meta(meta, at))
                    .transpose()?,
            },
            StoredAction::Let { name, value, trace } => RuleAction::Let {
                name: name.clone(),
                value: document(value, || format!("{}'s value", at()))?,
                trace: trace
                    .as_ref()
                    .map(|meta| validate_trace_meta(meta, at))
                    .transpose()?,
            },
            StoredAction::If {
                condition,
                then,
                else_then,
                trace,
            } => {
                let mut tree_nodes = 0usize;
                let parsed_condition =
                    read_condition(condition, None, 1, &mut tree_nodes, budget, &|| {
                        format!("{}'s condition", at())
                    })?;
                RuleAction::If {
                    condition: parsed_condition,
                    then: rule_actions(then, depth + 1, budget, &|inner| {
                        format!("{}'s then action {}", at(), inner + 1)
                    })?,
                    else_then: rule_actions(else_then, depth + 1, budget, &|inner| {
                        format!("{}'s else action {}", at(), inner + 1)
                    })?,
                    trace: trace
                        .as_ref()
                        .map(|meta| validate_trace_meta(meta, at))
                        .transpose()?,
                }
            }
            StoredAction::Invoke { function, trace } => RuleAction::Invoke {
                function: function.clone(),
                trace: trace
                    .as_ref()
                    .map(|meta| validate_trace_meta(meta, at))
                    .transpose()?,
            },
            StoredAction::Notify {
                title,
                body,
                recipient,
                action_label,
                link,
                trace,
            } => RuleAction::Notify {
                title: document(title, || format!("{}'s title", at()))?,
                body: body
                    .as_deref()
                    .map(|raw| document(raw, || format!("{}'s body", at())))
                    .transpose()?,
                recipient: recipient
                    .as_deref()
                    .map(|raw| document(raw, || format!("{}'s recipient", at())))
                    .transpose()?,
                action_label: action_label
                    .as_deref()
                    .map(|raw| document(raw, || format!("{}'s action_label", at())))
                    .transpose()?,
                link: link
                    .as_ref()
                    .map(|raw| match raw {
                        StoredNotificationLink::Expression(expr) => {
                            document(expr, || format!("{}'s link", at()))
                                .map(NotificationLink::Expression)
                        }
                        StoredNotificationLink::Target(target) => {
                            validate_notification_link_target(target, at)
                                .map(NotificationLink::Target)
                        }
                    })
                    .transpose()?,
                trace: trace
                    .as_ref()
                    .map(|meta| validate_trace_meta(meta, at))
                    .transpose()?,
            },
        });
    }
    Ok(out)
}
pub(crate) fn read_rules(value: &serde_json::Value) -> Result<Automation, Unread> {
    precheck_rules_value(value)?;
    let stored = StoredRules::deserialize(value).map_err(|error| {
        let message = error.to_string();
        let why = if message.starts_with("unknown field") || message.starts_with("unknown variant")
        {
            NotUnderstood::Newer
        } else {
            NotUnderstood::Damaged
        };
        Unread { why, message }
    })?;
    let ui = stored.ui.map(validate_ui).transpose()?;
    let flow = stored.flow.map(validate_flow).transpose()?;
    let mut total_condition_nodes = 0usize;
    let mut rules = Vec::with_capacity(stored.rules.len());
    for (number, rule) in stored.rules.iter().enumerate() {
        if rule.trigger_nodes.len() > MAX_TRIGGERS {
            return Err(Unread {
                why: NotUnderstood::Damaged,
                message: format!(
                    "{} holds more than {MAX_TRIGGERS} trigger_nodes",
                    where_in(number, "header")
                ),
            });
        }
        if rule.condition_nodes.len() > MAX_CONDITIONS {
            return Err(Unread {
                why: NotUnderstood::Damaged,
                message: format!(
                    "{} holds more than {MAX_CONDITIONS} condition_nodes",
                    where_in(number, "conditions")
                ),
            });
        }
        let trigger_nodes = rule
            .trigger_nodes
            .iter()
            .enumerate()
            .map(|(idx, meta)| {
                validate_trace_meta(meta, || where_in(number, &format!("trigger {}", idx + 1)))
            })
            .collect::<Result<Vec<_>, _>>()?;
        let condition_nodes = rule
            .condition_nodes
            .iter()
            .enumerate()
            .map(|(idx, meta)| {
                meta.as_ref()
                    .map(|m| {
                        validate_trace_meta(m, || {
                            where_in(number, &format!("condition {}", idx + 1))
                        })
                    })
                    .transpose()
            })
            .collect::<Result<Vec<_>, _>>()?;
        let mut budget = ConditionBudget {
            owner_nodes: 0,
            total_nodes: &mut total_condition_nodes,
        };
        let mut conditions = Vec::with_capacity(rule.conditions.len());
        for (index, condition) in rule.conditions.iter().enumerate() {
            let fallback = condition_nodes.get(index).and_then(Option::as_ref);
            let mut tree_nodes = 0usize;
            conditions.push(read_condition(
                condition,
                fallback,
                1,
                &mut tree_nodes,
                &mut budget,
                &|| where_in(number, &format!("condition {}", index + 1)),
            )?);
        }
        let then = rule_actions(&rule.then, 1, &mut budget, &|index| {
            where_in(number, &format!("action {}", index + 1))
        })?;
        rules.push(Rule {
            on: rule
                .on
                .as_deref()
                .map(|on| document(on, || where_in(number, "header")))
                .transpose()?,
            conditions,
            then,
            triggers: Vec::new(),
            trigger_nodes,
            condition_nodes,
        });
    }
    let mut functions = Vec::with_capacity(stored.functions.len());
    for (number, func) in stored.functions.iter().enumerate() {
        let label = if func.name.trim().is_empty() {
            format!("function {}", number + 1)
        } else {
            format!("function '{}'", func.name.trim())
        };
        let mut budget = ConditionBudget {
            owner_nodes: 0,
            total_nodes: &mut total_condition_nodes,
        };
        let then = rule_actions(&func.then, 1, &mut budget, &|index| {
            format!("{label}'s action {}", index + 1)
        })?;
        functions.push(RuleFunction {
            name: func.name.clone(),
            then,
        });
    }
    Ok(Automation {
        name: stored.name,
        enabled: stored.enabled,
        concurrency: stored.concurrency,
        context: BTreeMap::new(),
        when: Vec::new(),
        conditions: Vec::new(),
        then: Vec::new(),
        rules,
        functions,
        page: String::new(),
        other_page_values: BTreeMap::new(),
        ui,
        flow,
    })
}
#[must_use]
pub fn has_rules(value: &serde_json::Value) -> bool {
    value.get(RULES_FIELD).is_some()
}
