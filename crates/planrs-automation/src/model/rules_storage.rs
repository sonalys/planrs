//! Stored shape 2 (`rules` and optional `functions`, DR-0071, DR-0074,
//! DR-0078): rule AST types and deserialization/parsing of stored rule
//! documents.

use std::collections::BTreeMap;

use planrs_richtext::expression::{
    Expression, ItemField, NotUnderstood, Piece, ReadError, ValueNode, from_tree_json,
};
use serde::Deserialize;

use super::flow::{FlowUi, StoredFlowGraph, validate_flow, validate_ui};
use super::{Automation, ConcurrencyPolicy, enabled};

/// The key of stored shape 2 that holds the rules.
pub const RULES_FIELD: &str = "rules";

/// The key of stored shape 2 that holds optional shared helper functions
/// ([`Automation::functions`], DR-0078, `FR-AUTO-241`).
pub const FUNCTIONS_FIELD: &str = "functions";

/// Bounds on structured rule actions and helper functions (`FR-AUTO-240`,
/// `FR-AUTO-241`, `NFR-AUTO-002`).
pub const MAX_FUNCTIONS: usize = 16;
pub const MAX_ACTION_DEPTH: usize = 16;
pub const MAX_EXPANDED_ACTIONS: usize = 256;

/// One rule of an automation stored with rules (DR-0071 decision 1):
/// WHEN its header names a change or a firing, IF every condition holds,
/// THEN every action runs. Each expression is a document (DR-0074).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Rule {
    /// Its header; none for a formula's one rule.
    pub on: Option<Expression>,
    /// IF: expressions read by their truthiness (`FR-AUTO-189`).
    pub conditions: Vec<Expression>,
    /// THEN: what it writes, in order.
    pub then: Vec<RuleAction>,
    /// The indices in the automation's derived WHEN of its header's
    /// events, or of a formula's watched values (`crate::resolve`).
    pub triggers: Vec<usize>,
}

/// What an action of a rule writes to: a value by its ids, or a field of
/// a For each's item (`FR-AUTO-217`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Target {
    /// A value, by its node's attributes but `of`.
    Value(ValueNode),
    /// A field of the For each's item: a checklist entry's by its name, a
    /// table row's by its column's id.
    Item(ItemField),
}

/// One named non-recursive helper function in an automation stored with
/// rules (DR-0078, `FR-AUTO-241`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RuleFunction {
    /// Unique valid identifier (`^[A-Za-z_][A-Za-z0-9_]{0,63}$`, not reserved).
    pub name: String,
    /// Actions run in order when invoked.
    pub then: Vec<RuleAction>,
}

/// THEN of a rule: one write, a For each, a plugin's command, a conditional
/// branch, or a helper function invocation, each expression a document.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RuleAction {
    Set {
        target: Target,
        value: Expression,
    },
    Append {
        target: Target,
        value: Expression,
    },
    ForEach {
        list: Expression,
        item: String,
        then: Vec<Self>,
    },
    Call {
        value: Expression,
        name: Option<String>,
    },
    /// Conditional branch inside a rule, helper function, or For each
    /// (DR-0078, `FR-AUTO-240`).
    If {
        condition: Expression,
        then: Vec<Self>,
        else_then: Vec<Self>,
    },
    /// Invokes a named helper function in [`Automation::functions`]
    /// (DR-0078, `FR-AUTO-241`).
    Invoke {
        function: String,
    },
}

/// Stored shape 2, as stored (DR-0074 decision 8, DR-0076, DR-0078).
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
    /// Legacy sidecar stored before DR-0060 stage 3: tolerated and ignored so
    /// previously stored automations still parse cleanly (`FR-AUTO-223`).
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
    conditions: Vec<String>,
    #[serde(default)]
    then: Vec<StoredAction>,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
enum StoredAction {
    Set {
        target: serde_json::Value,
        value: String,
    },
    Append {
        target: serde_json::Value,
        value: String,
    },
    ForEach {
        list: String,
        item: String,
        then: Vec<Self>,
    },
    Call {
        value: String,
        #[serde(default, rename = "as")]
        name: Option<String>,
    },
    If {
        condition: String,
        #[serde(default)]
        then: Vec<Self>,
        #[serde(default, rename = "else")]
        else_then: Vec<Self>,
    },
    Invoke {
        function: String,
    },
}

/// Why a stored automation is not read, and what of it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Unread {
    /// Whether it is newer or damaged (`FR-AUTO-208`, `FR-AUTO-215`).
    pub why: NotUnderstood,
    pub message: String,
}

/// Where an expression of a stored rule is, for a message.
fn where_in(rule: usize, what: &str) -> String {
    format!("rule {}'s {what}", rule + 1)
}

/// One stored expression, read as a document of this version.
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

/// A stored target: `{ "value": { <attributes> } }` or `{ "item": {
/// "field" | "column": … } }`, as a node's attributes (DR-0074 decision 8);
/// `of` is none of a target's.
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
                StoredAction::Set { target: to, value } => RuleAction::Set {
                    target: target(to, at)?,
                    value: document(value, || format!("{}'s value", at()))?,
                },
                StoredAction::Append { target: to, value } => RuleAction::Append {
                    target: target(to, at)?,
                    value: document(value, || format!("{}'s value", at()))?,
                },
                StoredAction::ForEach { list, item, then } => RuleAction::ForEach {
                    list: document(list, || format!("{}'s list", at()))?,
                    item: item.clone(),
                    then: rule_actions(then, depth + 1, &|inner| {
                        format!("{}'s action {}", at(), inner + 1)
                    })?,
                },
                StoredAction::Call { value, name } => RuleAction::Call {
                    value: document(value, || format!("{}'s value", at()))?,
                    name: name.clone(),
                },
                StoredAction::If {
                    condition,
                    then,
                    else_then,
                } => RuleAction::If {
                    condition: document(condition, || format!("{}'s condition", at()))?,
                    then: rule_actions(then, depth + 1, &|inner| {
                        format!("{}'s then action {}", at(), inner + 1)
                    })?,
                    else_then: rule_actions(else_then, depth + 1, &|inner| {
                        format!("{}'s else action {}", at(), inner + 1)
                    })?,
                },
                StoredAction::Invoke { function } => RuleAction::Invoke {
                    function: function.clone(),
                },
            })
        })
        .collect()
}

/// Reads an automation stored with rules (stored shape 2): every
/// expression a document of this version, every target a node's
/// attributes, and optional bounded `ui` layout metadata (`FR-AUTO-231`).
/// Its context and WHEN are left to [`crate::resolve`].
///
/// # Errors
///
/// [`Unread`]: newer when a document is of another version or holds what
/// version 1 does not list, or its shape has a field or a kind this
/// version does not know; damaged otherwise.
pub(crate) fn read_rules(value: &serde_json::Value) -> Result<Automation, Unread> {
    let stored = StoredRules::deserialize(value).map_err(|error| {
        let message = error.to_string();
        // A field or a kind this version does not know was written by a
        // newer one (FR-AUTO-002).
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
            Ok(Rule {
                on: rule
                    .on
                    .as_deref()
                    .map(|on| document(on, || where_in(number, "header")))
                    .transpose()?,
                conditions: rule
                    .conditions
                    .iter()
                    .enumerate()
                    .map(|(index, condition)| {
                        document(condition, || {
                            where_in(number, &format!("condition {}", index + 1))
                        })
                    })
                    .collect::<Result<_, _>>()?,
                then: rule_actions(&rule.then, 1, &|index| {
                    where_in(number, &format!("action {}", index + 1))
                })?,
                triggers: Vec::new(),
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

/// Whether `value` is stored with rules (stored shape 2).
#[must_use]
pub fn has_rules(value: &serde_json::Value) -> bool {
    value.get(RULES_FIELD).is_some()
}
