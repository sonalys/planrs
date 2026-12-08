//! What an automation is (DR-0062): a name, the values it reads (its
//! context), when it runs, the conditions that must hold, and what it
//! writes. Stored as one plain value of a document's `map:automations`
//! register, keyed by the automation's id.

use std::collections::BTreeMap;

use planrs_richtext::expression::{Expression, ItemField, NotUnderstood, ReadError, ValueNode};
use serde::{Deserialize, Serialize};

use crate::dsl::{Env, Type};

/// One automation: WHEN any trigger fires, IF every condition holds, THEN
/// every action runs, in order.
/// Unknown fields are refused here and in every part, so an automation a
/// newer client wrote is never run half understood (FR-AUTO-002).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Automation {
    /// What people call it.
    pub name: String,
    /// A disabled automation is kept but never runs.
    #[serde(default = "enabled")]
    pub enabled: bool,
    /// The values the automation reads and writes, by the name its
    /// expressions use: its scope.
    #[serde(default)]
    pub context: BTreeMap<String, Handle>,
    /// WHEN: any of these runs it.
    #[serde(default)]
    pub when: Vec<Trigger>,
    /// IF: Rhai expressions that must all be `true`.
    #[serde(default, rename = "if")]
    pub conditions: Vec<String>,
    /// THEN: what it writes, in order.
    #[serde(default)]
    pub then: Vec<Action>,
    /// Its rules, when it is stored with them (stored shape 2, DR-0071
    /// decision 1, DR-0074 decision 8); empty for one stored with WHEN,
    /// IF, and THEN (shape 1). For one with rules, `context` and `when`
    /// are derived from them (DR-0070 decision 4, [`crate::resolve`]) and
    /// `conditions` and `then` are empty.
    #[serde(skip)]
    pub rules: Vec<Rule>,
    /// Named non-recursive helper functions called from rule bodies via
    /// [`RuleAction::Invoke`] (DR-0078, `FR-AUTO-241`); empty when unused.
    #[serde(skip)]
    pub functions: Vec<RuleFunction>,
    /// The id of its page, for one stored with rules once resolved
    /// (`crate::resolve`): a header names its values only (`FR-AUTO-155`).
    #[serde(skip)]
    pub page: String,
    /// The generated names of the properties of pages other than
    /// [`Self::page`] its rules name that the lookup did not load
    /// (`crate::resolve`), mapped to their placeholder location (their page
    /// and property id): a page's document holds none of another's, so it
    /// reads and writes each as a value of any type, and the device, which
    /// reads that page, checks and runs it (`FR-AUTO-044`, `FR-AUTO-222`).
    #[serde(skip)]
    pub other_page_values: BTreeMap<String, Location>,
    /// Optional visual flow canvas layout metadata (`FR-AUTO-043`,
    /// `FR-AUTO-231`, DR-0076): kept for the editor alone; nothing that
    /// checks, analyzes, or runs an automation depends on it.
    #[serde(skip)]
    pub ui: Option<FlowUi>,
    /// Optional Graph-First visual flow document (`FR-AUTO-043`,
    /// `FR-AUTO-237`, DR-0077): explicit nodes with stable IDs and canvas
    /// coordinates plus explicit port-to-port edges, stored alongside the
    /// compiled `rules` that check, analyze, schedule, and run it.
    #[serde(skip)]
    pub flow: Option<StoredFlowGraph>,
}

const fn enabled() -> bool {
    true
}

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

/// The key of stored shape 2 that holds optional visual canvas layout
/// metadata ([`Automation::ui`], DR-0076).
pub const UI_FIELD: &str = "ui";

/// The key of stored shape 2 that holds the optional Graph-First visual flow
/// document ([`Automation::flow`], DR-0077, `FR-AUTO-237`).
pub const FLOW_FIELD: &str = "flow";

/// Bounds on stored visual flow canvas metadata (`FR-AUTO-231`, `FR-AUTO-237`).
pub const MAX_UI_NODES: usize = 256;
pub const MAX_UI_NODE_KEY_BYTES: usize = 128;
pub const MIN_UI_COORD: f64 = -100_000.0;
pub const MAX_UI_COORD: f64 = 100_000.0;
pub const FLOW_SCHEMA_VERSION: u32 = 1;
pub const MAX_FLOW_NODES: usize = 256;
pub const MAX_FLOW_EDGES: usize = 512;
pub const MAX_FLOW_JSON_BYTES: usize = 256 * 1024;

/// One node's manual coordinates on the visual flow canvas (`FR-AUTO-231`,
/// DR-0076).
#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NodePosition {
    pub x: f64,
    pub y: f64,
}

impl NodePosition {
    fn canonical(value: f64) -> u64 {
        if value == 0.0 {
            0.0_f64.to_bits()
        } else {
            value.to_bits()
        }
    }

    fn normalized(self) -> Self {
        Self {
            x: if self.x == 0.0 { 0.0 } else { self.x },
            y: if self.y == 0.0 { 0.0 } else { self.y },
        }
    }
}

impl PartialEq for NodePosition {
    fn eq(&self, other: &Self) -> bool {
        Self::canonical(self.x) == Self::canonical(other.x)
            && Self::canonical(self.y) == Self::canonical(other.y)
    }
}

impl Eq for NodePosition {}

/// Optional visual flow canvas layout metadata (`FR-AUTO-043`, `FR-AUTO-231`,
/// DR-0076): manual node positions stored for the editor alone.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct FlowUi {
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub nodes: BTreeMap<String, NodePosition>,
}

/// Structured node payload inside a persisted Graph-First flow node (`DR-0077`).
/// `serde_json::Number` cannot represent NaN or infinity, so `Eq` holds strictly.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(transparent)]
pub struct FlowNodeData(pub serde_json::Value);

impl Eq for FlowNodeData {}

/// One persisted node in a Graph-First automation flow (`DR-0077`, `FR-AUTO-237`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StoredFlowNode {
    pub id: String,
    pub kind: String,
    pub pos: NodePosition,
    #[serde(
        default,
        rename = "parentLoopId",
        skip_serializing_if = "Option::is_none"
    )]
    pub parent_loop_id: Option<String>,
    #[serde(default)]
    pub data: FlowNodeData,
}

/// One persisted explicit port-to-port wire in a Graph-First flow (`DR-0077`, `FR-AUTO-237`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StoredFlowEdge {
    pub id: String,
    pub kind: String,
    #[serde(rename = "fromNodeId")]
    pub from_node_id: String,
    #[serde(rename = "fromPortId")]
    pub from_port_id: String,
    #[serde(rename = "toNodeId")]
    pub to_node_id: String,
    #[serde(rename = "toPortId")]
    pub to_port_id: String,
}

/// Bounded persisted Graph-First visual flow document (`DR-0077`, `FR-AUTO-237`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StoredFlowGraph {
    pub v: u32,
    pub mode: String,
    #[serde(default)]
    pub nodes: Vec<StoredFlowNode>,
    #[serde(default)]
    pub edges: Vec<StoredFlowEdge>,
}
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
    use planrs_richtext::expression::{Piece, from_tree_json};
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

fn valid_flow_key(key: &str) -> bool {
    !key.trim().is_empty() && key.len() <= MAX_UI_NODE_KEY_BYTES && !key.contains('\0')
}

fn validate_ui(ui: FlowUi) -> Result<FlowUi, Unread> {
    if ui.nodes.len() > MAX_UI_NODES {
        return Err(Unread {
            why: NotUnderstood::Damaged,
            message: format!("ui holds more than {MAX_UI_NODES} node positions"),
        });
    }
    let mut normalized = BTreeMap::new();
    for (key, pos) in ui.nodes {
        if !valid_flow_key(&key) {
            return Err(Unread {
                why: NotUnderstood::Damaged,
                message: "ui holds an invalid node key".to_owned(),
            });
        }
        if !pos.x.is_finite()
            || !pos.y.is_finite()
            || !(MIN_UI_COORD..=MAX_UI_COORD).contains(&pos.x)
            || !(MIN_UI_COORD..=MAX_UI_COORD).contains(&pos.y)
        {
            return Err(Unread {
                why: NotUnderstood::Damaged,
                message: format!("ui node '{key}' has out-of-range coordinates"),
            });
        }
        normalized.insert(key, pos.normalized());
    }
    Ok(FlowUi { nodes: normalized })
}

fn validate_flow(mut flow: StoredFlowGraph) -> Result<StoredFlowGraph, Unread> {
    if flow.v != FLOW_SCHEMA_VERSION {
        return Err(Unread {
            why: NotUnderstood::Newer,
            message: format!("flow graph version {} is from a newer app", flow.v),
        });
    }
    if flow.mode != "rules" && flow.mode != "formula" {
        return Err(Unread {
            why: NotUnderstood::Newer,
            message: format!("flow graph mode '{}' is not understood", flow.mode),
        });
    }
    if flow.nodes.len() > MAX_FLOW_NODES {
        return Err(Unread {
            why: NotUnderstood::Damaged,
            message: format!("flow holds more than {MAX_FLOW_NODES} nodes"),
        });
    }
    if flow.edges.len() > MAX_FLOW_EDGES {
        return Err(Unread {
            why: NotUnderstood::Damaged,
            message: format!("flow holds more than {MAX_FLOW_EDGES} edges"),
        });
    }
    let encoded_len = serde_json::to_string(&flow)
        .map_err(|_| Unread {
            why: NotUnderstood::Damaged,
            message: "flow graph could not be encoded".to_owned(),
        })?
        .len();
    if encoded_len > MAX_FLOW_JSON_BYTES {
        return Err(Unread {
            why: NotUnderstood::Damaged,
            message: format!("flow graph exceeds {MAX_FLOW_JSON_BYTES} bytes"),
        });
    }

    let mut node_ids = std::collections::BTreeSet::new();
    let mut top_level_loops = std::collections::BTreeSet::new();
    for node in &mut flow.nodes {
        if !valid_flow_key(&node.id) || !valid_flow_key(&node.kind) {
            return Err(Unread {
                why: NotUnderstood::Damaged,
                message: "flow holds an invalid node id or kind".to_owned(),
            });
        }
        if !node_ids.insert(node.id.clone()) {
            return Err(Unread {
                why: NotUnderstood::Damaged,
                message: format!("flow holds duplicate node id '{}'", node.id),
            });
        }
        if !node.pos.x.is_finite()
            || !node.pos.y.is_finite()
            || !(MIN_UI_COORD..=MAX_UI_COORD).contains(&node.pos.x)
            || !(MIN_UI_COORD..=MAX_UI_COORD).contains(&node.pos.y)
        {
            return Err(Unread {
                why: NotUnderstood::Damaged,
                message: format!("flow node '{}' has out-of-range coordinates", node.id),
            });
        }
        node.pos = node.pos.normalized();
        if let Some(pid) = &node.parent_loop_id
            && (!valid_flow_key(pid) || pid == &node.id)
        {
            return Err(Unread {
                why: NotUnderstood::Damaged,
                message: format!("flow node '{}' has an invalid parentLoopId", node.id),
            });
        }
        if matches!(node.kind.as_str(), "for_each" | "map_list") {
            if node.parent_loop_id.is_some() {
                return Err(Unread {
                    why: NotUnderstood::Damaged,
                    message: format!(
                        "flow loop container '{}' cannot be nested inside another loop",
                        node.id
                    ),
                });
            }
            top_level_loops.insert(node.id.clone());
        }
        if !node.data.0.is_object() && !node.data.0.is_null() {
            return Err(Unread {
                why: NotUnderstood::Damaged,
                message: format!("flow node '{}' data must be an object", node.id),
            });
        }
    }
    for node in &flow.nodes {
        if let Some(pid) = &node.parent_loop_id
            && !top_level_loops.contains(pid)
        {
            return Err(Unread {
                why: NotUnderstood::Damaged,
                message: format!(
                    "flow node '{}' references invalid parent loop '{pid}'",
                    node.id
                ),
            });
        }
    }

    let mut edge_ids = std::collections::BTreeSet::new();
    for edge in &flow.edges {
        if !valid_flow_key(&edge.id)
            || !valid_flow_key(&edge.from_node_id)
            || !valid_flow_key(&edge.from_port_id)
            || !valid_flow_key(&edge.to_node_id)
            || !valid_flow_key(&edge.to_port_id)
        {
            return Err(Unread {
                why: NotUnderstood::Damaged,
                message: "flow holds an invalid edge identifier".to_owned(),
            });
        }
        if !matches!(edge.kind.as_str(), "exec" | "bool" | "data") {
            return Err(Unread {
                why: NotUnderstood::Newer,
                message: format!("flow edge kind '{}' is from a newer app", edge.kind),
            });
        }
        if !edge_ids.insert(edge.id.clone()) {
            return Err(Unread {
                why: NotUnderstood::Damaged,
                message: format!("flow holds duplicate edge id '{}'", edge.id),
            });
        }
        if edge.from_node_id == edge.to_node_id {
            return Err(Unread {
                why: NotUnderstood::Damaged,
                message: format!("flow edge '{}' cannot self-loop", edge.id),
            });
        }
        if !node_ids.contains(&edge.from_node_id) || !node_ids.contains(&edge.to_node_id) {
            return Err(Unread {
                why: NotUnderstood::Damaged,
                message: format!("flow edge '{}' references a missing node", edge.id),
            });
        }
    }

    Ok(flow)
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

/// The type of a stored value: a property type (FR-PROP).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ValueType {
    String,
    Url,
    Reference,
    User,
    Integer,
    Float,
    Boolean,
    Date,
    List,
    Dict,
    Coordinates,
    Color,
}

impl ValueType {
    /// The property type name stored in `{ "type": … }` (`FR-PROP`).
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::String => "string",
            Self::Url => "url",
            Self::Reference => "reference",
            Self::User => "user",
            Self::Integer => "integer",
            Self::Float => "float",
            Self::Boolean => "boolean",
            Self::Date => "date",
            Self::List => "list",
            Self::Dict => "dict",
            Self::Coordinates => "coordinates",
            Self::Color => "color",
        }
    }
}

/// The bare fields a checklist entry block declares (DR-0060 stage 2, DR-0066):
/// stored as bare scalars, never removed by `()` and never added to. Every
/// other block field (a table row's cell, DR-0060 stage 3) holds a typed
/// property object (`{ "type": …, "value": …, "item_type"?: … }`), may be
/// cleared by `()`, and may be appended to when list-typed (`FR-AUTO-224`).
pub const ENTRY_FIELDS: [&str; 3] = ["checked", "label", "indent"];

/// One stored value: a property of a document, or a field of a block of
/// the automation's own document, and its type when the editor knew it.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Slot {
    /// The property's name, or the field's for a block's.
    pub name: String,
    /// Another document (a table row, a checklist entry; DR-0063); none
    /// for the automation's own.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub document: Option<String>,
    /// A block of the automation's own document whose field `name` is
    /// (DR-0060 stage 2, DR-0066): a checklist entry's `checked`. Never
    /// with `document` or `path`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub block: Option<String>,
    /// The type of the value, as the editor saw it. What is stored may have
    /// changed since: it tells the checker what to expect, not the run.
    #[serde(default, rename = "type", skip_serializing_if = "Option::is_none")]
    pub value_type: Option<ValueType>,
    /// The type of a list's items.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub item_type: Option<ValueType>,
    /// The keys, from the property in, of a value inside dictionaries
    /// (DR-0065): `["owner", "email"]` is the property's `owner` entry's
    /// `email` entry. None for the property itself.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub path: Vec<String>,
    /// Whether this block field stores a typed property object (a table row's
    /// cell, DR-0060 stage 3, `FR-AUTO-224`) rather than a bare checklist
    /// entry field, so a column whose id collides with `ENTRY_FIELDS` under
    /// DR-0067 is still treated as a typed cell.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub typed: bool,
}

impl Slot {
    /// Where the value is.
    #[must_use]
    pub fn location(&self) -> Location {
        let id = |id: &Option<String>| {
            id.as_deref()
                .map(str::trim)
                .filter(|id| !id.is_empty())
                .map(str::to_owned)
        };
        Location {
            list: None,
            document: id(&self.document),
            // A block is named by its id as the page holds it, spaces and
            // all: the core names members by the ids it reads (DR-0067).
            block: self.block.clone().filter(|block| !block.trim().is_empty()),
            property: self.name.trim().to_owned(),
            // A key is the dictionary's as written, spaces too.
            path: self.path.clone(),
        }
    }

    /// Whether it is a field of a block of the automation's own document.
    #[must_use]
    pub fn is_block_field(&self) -> bool {
        self.block.is_some()
    }

    /// Whether it is a bare declared field of a checklist entry (`checked`,
    /// `label`, `indent`), stored bare and never cleared by `()` or added to.
    #[must_use]
    pub fn is_entry_field(&self) -> bool {
        self.is_block_field() && !self.typed && ENTRY_FIELDS.contains(&self.name.trim())
    }

    /// Whether it is a typed cell field of a table row block (DR-0060 stage 3,
    /// `FR-AUTO-224`).
    #[must_use]
    pub fn is_typed_cell(&self) -> bool {
        self.is_block_field() && (self.typed || !ENTRY_FIELDS.contains(&self.name.trim()))
    }

    /// The type an expression reads it as.
    #[must_use]
    pub fn ty(&self) -> Type {
        self.value_type
            .map_or(Type::Any, |value_type| Type::of(value_type, self.item_type))
    }
}

/// A variable of an automation: what its expressions read by a name, and
/// its triggers and actions name by a path (`status`, `task.checked`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum Handle {
    /// One value: a property of the page, a cell of a table. Its fields
    /// are a [`Slot`]'s.
    Property {
        name: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        document: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        block: Option<String>,
        #[serde(default, rename = "type", skip_serializing_if = "Option::is_none")]
        value_type: Option<ValueType>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        item_type: Option<ValueType>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        path: Vec<String>,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        typed: bool,
        /// What the editor picked it as, for the editor alone: nothing that
        /// checks or runs an automation reads it.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        source: Option<serde_json::Value>,
    },
    /// An object with named values: a checklist entry (`checked`, `label`),
    /// a table row (a field a column). Expressions read `name.field`.
    Object {
        fields: BTreeMap<String, Slot>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        source: Option<serde_json::Value>,
    },
    /// A whole checklist or table (DR-0065): a list of objects, one a
    /// member (an entry, a row). Its members are looked up when it runs
    /// ([`Members`]); `fields` gives each field's property, or a block's
    /// field, and type in a member.
    List {
        /// The block whose members it holds.
        block: String,
        /// Whether its members are blocks inside `block` in the
        /// automation's own document, each field a field of the member
        /// (DR-0066): a checklist of the page, whose entries the core reads
        /// inside the write. Otherwise each member is a document of its own,
        /// looked up on the device.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        in_page: bool,
        fields: BTreeMap<String, Slot>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        source: Option<serde_json::Value>,
    },
}

/// The members of an automation's lists when it runs, by the list's name:
/// each member's fields, where each is stored (DR-0065). A list not given is
/// empty.
pub type Members = BTreeMap<String, Vec<BTreeMap<String, Slot>>>;

/// The most members a list holds in a run: the engine's array cap.
pub const MAX_MEMBERS: usize = 1_000;

/// The names a block's field may not have: what a block read whole holds
/// besides its fields (DR-0060), and an entry's page.
pub const BLOCK_KEYS: [&str; 4] = ["id", "type", "parent", "page"];

/// Where a value is: a property of the automation's own document
/// (`document` none) or of another, or a value inside it (`path`, the keys
/// of dictionaries from the property in; DR-0065); a field of a block of
/// the automation's own document (`block`, DR-0066); or the property or
/// field in every member of a list (`list`), whichever they are. A list's
/// own place, with no property, is what it holds: its members, which a
/// trigger may watch get and lose one (FR-AUTO-056).
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub struct Location {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub document: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub block: Option<String>,
    pub property: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub path: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub list: Option<String>,
}

impl Location {
    /// A property, whole.
    #[must_use]
    pub const fn property(document: Option<String>, property: String) -> Self {
        Self {
            document,
            block: None,
            property,
            path: Vec::new(),
            list: None,
        }
    }

    /// A field of a block of the automation's own document (DR-0066).
    #[must_use]
    pub const fn field(block: String, field: String) -> Self {
        Self {
            document: None,
            block: Some(block),
            property: field,
            path: Vec::new(),
            list: None,
        }
    }

    /// The property or field the value is in, whole: where it is stored.
    #[must_use]
    pub fn whole(&self) -> Self {
        Self {
            path: Vec::new(),
            ..self.clone()
        }
    }

    /// Whether a write to one changes the other: the same value, or one
    /// inside the other. A list's members are not known before it runs, so
    /// its field overlaps the same field of its list and the same property
    /// or field of any other document or block (FR-AUTO-079).
    #[must_use]
    pub fn overlaps(&self, other: &Self) -> bool {
        let same_place = match (&self.list, &other.list) {
            (Some(mine), Some(theirs)) => mine == theirs,
            (Some(_), None) => other.document.is_some() || other.block.is_some(),
            (None, Some(_)) => self.document.is_some() || self.block.is_some(),
            (None, None) => self.document == other.document && self.block == other.block,
        };
        same_place
            && self.property == other.property
            && self
                .path
                .iter()
                .zip(&other.path)
                .all(|(mine, theirs)| mine == theirs)
    }

    /// How a writer reads it: `Meta › owner › email`.
    #[must_use]
    pub fn label(&self) -> String {
        std::iter::once(self.property.as_str())
            .chain(self.path.iter().map(String::as_str))
            .collect::<Vec<_>>()
            .join(" › ")
    }
}

impl Automation {
    /// How a writer reads `location`: resolves table column UUIDs to their
    /// display label from `self.context` (`source.label` / `source.fields`),
    /// falling back to `"Column"` for unnamed columns so error messages never
    /// leak raw column IDs (`FR-AUTO-225`).
    #[must_use]
    pub fn location_label(&self, location: &Location) -> String {
        let with_path = |head: &str| {
            std::iter::once(head)
                .chain(location.path.iter().map(String::as_str))
                .collect::<Vec<_>>()
                .join(" › ")
        };
        if location.block.is_some() || location.list.is_some() {
            for handle in self.context.values() {
                match handle {
                    Handle::Property {
                        document,
                        block,
                        name,
                        typed,
                        ..
                    } if *document == location.document
                        && *block == location.block
                        && *name == location.property =>
                    {
                        if let Some(label) = handle.label().filter(|label| !label.is_empty()) {
                            return with_path(label);
                        }
                        if *typed || handle.source_kind() == Some("cell") {
                            return with_path("Column");
                        }
                    }
                    Handle::Object { fields, source, .. } => {
                        if let Some((field_key, slot)) = fields.iter().find(|(_, slot)| {
                            slot.block == location.block && slot.name == location.property
                        }) {
                            if let Some(label) = source
                                .as_ref()
                                .and_then(|s| s.get("fields"))
                                .and_then(|f| f.get(field_key))
                                .and_then(serde_json::Value::as_str)
                                .filter(|label| !label.is_empty())
                            {
                                return with_path(label);
                            }
                            if slot.typed
                                || handle.source_kind() == Some("row")
                                || field_key.starts_with("v_col_")
                            {
                                return with_path("Column");
                            }
                        }
                    }
                    Handle::List {
                        block,
                        fields,
                        source,
                        ..
                    } if location.list.as_deref() == Some(block.trim())
                        && location.property.is_empty() =>
                    {
                        if let Some(label) = handle.label().filter(|label| !label.is_empty()) {
                            return with_path(label);
                        }
                        return with_path(if handle.is_checklist_in_page() {
                            "Checklist"
                        } else {
                            "List"
                        });
                    }
                    Handle::List {
                        block,
                        fields,
                        source,
                        ..
                    } if location.list.as_deref() == Some(block.trim())
                        || location.block.is_some() =>
                    {
                        if let Some((field_key, slot)) = fields
                            .iter()
                            .find(|(_, slot)| slot.name == location.property)
                        {
                            if let Some(label) = source
                                .as_ref()
                                .and_then(|s| s.get("fields"))
                                .and_then(|f| f.get(field_key))
                                .and_then(serde_json::Value::as_str)
                                .filter(|label| !label.is_empty())
                            {
                                return with_path(label);
                            }
                            if slot.typed
                                || handle.source_kind() == Some("table")
                                || field_key.starts_with("v_col_")
                            {
                                return with_path("Column");
                            }
                        }
                    }
                    _ => {}
                }
            }
        }
        location.label()
    }
}

impl Handle {
    /// Every value the handle holds: one for a property, one a field for
    /// an object (with the field's name).
    #[must_use]
    pub fn slots(&self) -> Vec<(Option<&str>, Slot)> {
        match self {
            Self::Property {
                name,
                document,
                block,
                value_type,
                item_type,
                path,
                typed,
                ..
            } => vec![(
                None,
                Slot {
                    name: name.clone(),
                    document: document.clone(),
                    block: block.clone(),
                    value_type: *value_type,
                    item_type: *item_type,
                    path: path.clone(),
                    typed: *typed,
                },
            )],
            Self::Object { fields, .. } => fields
                .iter()
                .map(|(name, slot)| (Some(name.as_str()), slot.clone()))
                .collect(),
            // Its values are its members', known when it runs.
            Self::List { .. } => Vec::new(),
        }
    }

    /// The value `field` names: the property itself for none, an object's
    /// field for one.
    #[must_use]
    pub fn slot(&self, field: Option<&str>) -> Option<Slot> {
        self.slots()
            .into_iter()
            .find_map(|(name, slot)| (name == field).then_some(slot))
    }

    /// The type an expression reads the variable as.
    #[must_use]
    pub fn ty(&self) -> Type {
        match self {
            Self::Property { .. } => self.slot(None).map_or(Type::Any, |slot| slot.ty()),
            Self::Object { fields, .. } => Type::Record {
                fields: fields
                    .iter()
                    .map(|(name, slot)| (name.clone(), slot.ty()))
                    .collect(),
            },
            Self::List { fields, .. } => Type::List {
                item: Some(Box::new(Type::Record {
                    fields: fields
                        .iter()
                        .map(|(name, slot)| (name.clone(), slot.ty()))
                        .collect(),
                })),
            },
        }
    }

    /// What the editor called it, when it said.
    #[must_use]
    pub fn label(&self) -> Option<&str> {
        let (Self::Property { source, .. }
        | Self::Object { source, .. }
        | Self::List { source, .. }) = self;
        source.as_ref()?.get("label")?.as_str()
    }

    /// What kind of value the handle came from (`"table"`, `"row"`, `"cell"`,
    /// `"checklist"`, etc.), when `source` says.
    #[must_use]
    pub fn source_kind(&self) -> Option<&str> {
        let (Self::Property { source, .. }
        | Self::Object { source, .. }
        | Self::List { source, .. }) = self;
        source.as_ref()?.get("kind")?.as_str()
    }

    /// Where a field of a list is in each of its members: its property or
    /// field, in every member of the block (DR-0065). None for a value that
    /// is no list.
    #[must_use]
    pub fn list_locations(&self, field: Option<&str>) -> Option<Vec<Location>> {
        let Self::List { block, fields, .. } = self else {
            return None;
        };
        let place = |slot: &Slot| Location {
            list: Some(block.trim().to_owned()),
            document: None,
            block: None,
            ..slot.location()
        };
        match field {
            None => Some(fields.values().map(place).collect()),
            Some(field) => fields.get(field).map(|slot| vec![place(slot)]),
        }
    }

    /// What a list holds, as a place a trigger watches get and lose a
    /// member (FR-AUTO-056, DR-0066): its own, with no property, which no
    /// write reaches. None for a value that is no list.
    #[must_use]
    pub fn members_location(&self) -> Option<Location> {
        let Self::List { block, .. } = self else {
            return None;
        };
        Some(Location {
            list: Some(block.trim().to_owned()),
            ..Location::property(None, String::new())
        })
    }

    /// Whether it is a list of blocks of the automation's own document
    /// (DR-0066).
    #[must_use]
    pub const fn is_list_in_page(&self) -> bool {
        matches!(self, Self::List { in_page: true, .. })
    }

    /// Whether it is a checklist block of the automation's own document
    /// (entries carrying bare `checked` and `label` fields rather than a
    /// typed table's columns; `FR-AUTO-238`).
    #[must_use]
    pub fn is_checklist_in_page(&self) -> bool {
        matches!(
            self,
            Self::List {
                in_page: true,
                fields,
                ..
            } if fields.get("label").is_some_and(|slot| !slot.typed)
                && fields.get("checked").is_some_and(|slot| !slot.typed)
        )
    }

    /// The block id of an own-page checklist handle, or none otherwise
    /// (`FR-AUTO-238`).
    #[must_use]
    pub fn checklist_block(&self) -> Option<&str> {
        if !self.is_checklist_in_page() {
            return None;
        }
        let Self::List { block, .. } = self else {
            return None;
        };
        let id = block.trim();
        (!id.is_empty()).then_some(id)
    }
}

/// Splits a path (`status`, `task.checked`) into the variable's name and
/// the field of it.
#[must_use]
pub fn split_path(path: &str) -> (&str, Option<&str>) {
    match path.split_once('.') {
        Some((name, field)) => (name.trim(), Some(field.trim())),
        None => (path.trim(), None),
    }
}

impl Automation {
    /// The values a path names: one for a property or a field, every field
    /// for an object named whole. None when the context has no such path.
    #[must_use]
    pub fn slots_at(&self, path: &str) -> Option<Vec<Slot>> {
        let (name, field) = split_path(path);
        let handle = self.context.get(name)?;
        match (handle, field) {
            (Handle::Object { fields, .. }, None) => Some(fields.values().cloned().collect()),
            // A value inside a dictionary, by its keys after the chip
            // (DR-0071 decision 2, `#Meta.owner.changed`).
            (Handle::Property { .. }, Some(keys))
                if !self.rules.is_empty() || !self.functions.is_empty() =>
            {
                handle.slot(None).map(|mut slot| {
                    slot.path.extend(keys.split('.').map(str::to_owned));
                    vec![slot]
                })
            }
            _ => handle.slot(field).map(|slot| vec![slot]),
        }
    }

    /// The one value a path names; none for an object named whole.
    #[must_use]
    pub fn slot_at(&self, path: &str) -> Option<Slot> {
        let (name, field) = split_path(path);
        self.context.get(name)?.slot(field)
    }

    /// The names its expressions may use, with their types.
    #[must_use]
    pub fn env(&self) -> Env {
        let mut env: Env = self
            .context
            .iter()
            .map(|(name, handle)| (name.clone(), handle.ty()))
            .collect();
        // `old.<name>`: each variable as it was before the change that
        // runs the automation (FR-AUTO-053).
        let old = Type::Record {
            fields: env.clone(),
        };
        env.insert("old".to_owned(), old);
        env
    }

    /// Whether it uses a value of another document: it then runs beside
    /// the write that triggers it, on the device, not inside it (DR-0063).
    /// A list's members are documents of their own (DR-0065), unless they
    /// are blocks of the page (DR-0066), which are the page's own, an entry
    /// stored pointing at a page among them (FR-CHECK-092).
    #[must_use]
    pub fn uses_other_documents(&self) -> bool {
        !self.other_page_values.is_empty()
            || self.context.values().any(|handle| {
                matches!(handle, Handle::List { in_page: false, .. })
                    || handle
                        .slots()
                        .iter()
                        .any(|(_, slot)| slot.location().document.is_some())
            })
    }

    /// Where the values a path names are (the value, or each field of an
    /// object or a list, a list's in every member): none when the context
    /// does not name it.
    #[must_use]
    pub fn locations_at(&self, path: &str) -> Option<Vec<Location>> {
        let (name, field) = split_path(path);
        let handle = self.context.get(name)?;
        if let Some(locations) = handle.list_locations(field) {
            return Some(locations);
        }
        self.slots_at(path)
            .map(|slots| slots.iter().map(Slot::location).collect())
    }
}

/// WHEN an automation runs.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum Trigger {
    /// A change a member's device makes to the value a handle names. Runs on
    /// the device that made the change, offline too.
    Changed { handle: String },
    /// A change a device makes that leaves the list a path names with an
    /// item it did not hold, or the dictionary with a key it did not have.
    Added { handle: String },
    /// The same for an item or a key that is gone.
    Removed { handle: String },
    /// A schedule (DR-0064): every so many minutes, a cron pattern, or a
    /// date and time. Only the server runs it, so it needs no member to be
    /// online, and it never runs offline.
    Schedule(crate::schedule::Schedule),
}

impl Trigger {
    /// Whether the writer's device runs it (offline too), rather than the
    /// server.
    #[must_use]
    pub const fn runs_on_device(&self) -> bool {
        !matches!(self, Self::Schedule { .. })
    }
}

/// THEN: one write. `value` is a Rhai expression.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum Action {
    /// Writes the expression's value to the handle; `()` removes it.
    Set { handle: String, value: String },
    /// Adds the expression's value at the end of the list the handle holds.
    Append { handle: String, value: String },
    /// Writes in each item of a list (DR-0065): `list` is a list variable,
    /// or what `filter` keeps of it; `then` sets or adds to the item's
    /// fields (`<item>.checked`) or other values, its values reading the
    /// item by the name `item`. Items in the list's order; no For each
    /// inside another.
    ForEach {
        list: String,
        item: String,
        then: Vec<Self>,
    },
    /// Calls a plugin's command (DR-0073, FR-AUTO-131, FR-AUTO-132):
    /// `value` is one call `alias.function(…)` of a command, made once its
    /// turn comes; the actions after it read its answer by the name `as`,
    /// typed as the command's result. Only on a schedule, by the server.
    Call {
        value: String,
        #[serde(default, rename = "as", skip_serializing_if = "Option::is_none")]
        name: Option<String>,
    },
}

impl Action {
    /// The handle a set or an addition writes; none for a For each.
    #[must_use]
    pub fn handle(&self) -> Option<&str> {
        match self {
            Self::Set { handle, .. } | Self::Append { handle, .. } => Some(handle),
            Self::ForEach { .. } | Self::Call { .. } => None,
        }
    }

    /// The expression of the value a set or an addition writes; none for a
    /// For each and a Call.
    #[must_use]
    pub fn value(&self) -> Option<&str> {
        match self {
            Self::Set { value, .. } | Self::Append { value, .. } => Some(value),
            Self::ForEach { .. } | Self::Call { .. } => None,
        }
    }

    /// Every text the action holds: handles, expressions, and a For each's
    /// list, item, and actions.
    pub(crate) fn texts(&self) -> Vec<&str> {
        match self {
            Self::Set { handle, value } | Self::Append { handle, value } => vec![handle, value],
            Self::ForEach { list, item, then } => [list.as_str(), item.as_str()]
                .into_iter()
                .chain(then.iter().flat_map(Self::texts))
                .collect(),
            Self::Call { value, name } => std::iter::once(value.as_str())
                .chain(name.as_deref())
                .collect(),
        }
    }
}

/// Which part of an automation something is about.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(tag = "part", content = "index", rename_all = "snake_case")]
pub enum Part {
    /// The automation as a whole: its name, its size, its shape.
    Definition,
    /// The handle at this position of the context, in name order.
    Context(usize),
    /// A rule's header (DR-0071 decision 2), the rule named by the
    /// problem.
    Header,
    /// The trigger at this index of `when`.
    Trigger(usize),
    /// The condition at this index of `if`.
    Condition(usize),
    /// The action at this index of `then`.
    Action(usize),
}
