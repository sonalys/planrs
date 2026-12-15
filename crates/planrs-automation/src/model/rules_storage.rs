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
        match self {
            Self::Expr { expr, .. } => out.push(expr),
            Self::And { items, .. } | Self::Or { items, .. } => {
                for item in items {
                    item.expressions(out);
                }
            }
            Self::Not { item, .. } => item.expressions(out),
        }
    }
    #[must_use]
    pub(crate) fn holds_nul(&self) -> bool {
        match self {
            Self::Expr { trace, .. } => trace.as_ref().is_some_and(trace_meta_holds_nul),
            Self::And { trace, items } | Self::Or { trace, items } => {
                trace_meta_holds_nul(trace) || items.iter().any(Self::holds_nul)
            }
            Self::Not { trace, item } => trace_meta_holds_nul(trace) || item.holds_nul(),
        }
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

fn read_condition(
    stored: &StoredCondition,
    fallback_trace: Option<&TraceMeta>,
    depth: usize,
    at: &dyn Fn() -> String,
) -> Result<ConditionExpr, Unread> {
    if depth > MAX_CONDITION_DEPTH {
        return Err(Unread {
            why: NotUnderstood::Damaged,
            message: format!("{} exceeds maximum depth of {MAX_CONDITION_DEPTH}", at()),
        });
    }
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
                let parsed = items
                    .iter()
                    .enumerate()
                    .map(|(idx, child)| {
                        read_condition(child, None, depth + 1, &|| {
                            format!("{} item {}", at(), idx + 1)
                        })
                    })
                    .collect::<Result<Vec<_>, _>>()?;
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
                let parsed = read_condition(item, None, depth + 1, &|| format!("{} inner", at()))?;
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
    at: &dyn Fn(usize) -> String,
) -> Result<Vec<RuleAction>, Unread> {
    if depth > MAX_ACTION_DEPTH {
        return Err(Unread {
            why: NotUnderstood::Damaged,
            message: format!("nested actions exceed maximum depth of {MAX_ACTION_DEPTH}"),
        });
    }
    stored
        .iter()
        .enumerate()
        .map(|(index, action)| {
            let at = || at(index);
            Ok(match action {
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
                    then: rule_actions(then, depth + 1, &|inner| {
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
                } => RuleAction::If {
                    condition: read_condition(condition, None, 1, &|| {
                        format!("{}'s condition", at())
                    })?,
                    then: rule_actions(then, depth + 1, &|inner| {
                        format!("{}'s then action {}", at(), inner + 1)
                    })?,
                    else_then: rule_actions(else_then, depth + 1, &|inner| {
                        format!("{}'s else action {}", at(), inner + 1)
                    })?,
                    trace: trace
                        .as_ref()
                        .map(|meta| validate_trace_meta(meta, at))
                        .transpose()?,
                },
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
            })
        })
        .collect()
}
pub(crate) fn read_rules(value: &serde_json::Value) -> Result<Automation, Unread> {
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
    let rules = stored
        .rules
        .iter()
        .enumerate()
        .map(|(number, rule)| {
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
            let conditions = rule
                .conditions
                .iter()
                .enumerate()
                .map(|(index, condition)| {
                    let fallback = condition_nodes.get(index).and_then(Option::as_ref);
                    read_condition(condition, fallback, 1, &|| {
                        where_in(number, &format!("condition {}", index + 1))
                    })
                })
                .collect::<Result<Vec<_>, _>>()?;
            Ok(Rule {
                on: rule
                    .on
                    .as_deref()
                    .map(|on| document(on, || where_in(number, "header")))
                    .transpose()?,
                conditions,
                then: rule_actions(&rule.then, 1, &|index| {
                    where_in(number, &format!("action {}", index + 1))
                })?,
                triggers: Vec::new(),
                trigger_nodes,
                condition_nodes,
            })
        })
        .collect::<Result<_, Unread>>()?;
    let functions = stored
        .functions
        .iter()
        .enumerate()
        .map(|(number, func)| {
            let label = if func.name.trim().is_empty() {
                format!("function {}", number + 1)
            } else {
                format!("function '{}'", func.name.trim())
            };
            Ok(RuleFunction {
                name: func.name.clone(),
                then: rule_actions(&func.then, 1, &|index| {
                    format!("{label}'s action {}", index + 1)
                })?,
            })
        })
        .collect::<Result<_, Unread>>()?;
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
