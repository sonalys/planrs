//! Visual flow canvas layout metadata (`DR-0076`, `FR-AUTO-231`) and
//! persisted Graph-First flow documents (`DR-0077`, `FR-AUTO-237`), plus
//! structural bounds validation.

use std::collections::{BTreeMap, BTreeSet};

use planrs_richtext::expression::NotUnderstood;
use serde::{Deserialize, Serialize};

use super::Unread;

/// The key of stored shape 2 that holds optional visual canvas layout
/// metadata ([`crate::Automation::ui`], DR-0076).
pub const UI_FIELD: &str = "ui";

/// The key of stored shape 2 that holds the optional Graph-First visual flow
/// document ([`crate::Automation::flow`], DR-0077, `FR-AUTO-237`).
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
/// Maximum allowed recursive nesting depth of `map_list` blocks (`FR-AUTO-261`, DR-0087).
pub const MAX_FLOW_NESTING_DEPTH: usize = 6;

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

fn valid_flow_key(key: &str) -> bool {
    !key.trim().is_empty() && key.len() <= MAX_UI_NODE_KEY_BYTES && !key.contains('\0')
}

pub(super) fn validate_ui(ui: FlowUi) -> Result<FlowUi, Unread> {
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

pub(super) fn validate_flow(mut flow: StoredFlowGraph) -> Result<StoredFlowGraph, Unread> {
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

    let mut node_ids = BTreeSet::new();
    let mut map_containers = BTreeSet::new();
    let mut parent_by_id = BTreeMap::new();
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
        if node.kind == "for_each" {
            return Err(Unread {
                why: NotUnderstood::Damaged,
                message: format!("flow node '{}' uses retired kind 'for_each'", node.id),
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
        if let Some(pid) = &node.parent_loop_id {
            if !valid_flow_key(pid) || pid == &node.id {
                return Err(Unread {
                    why: NotUnderstood::Damaged,
                    message: format!("flow node '{}' has an invalid parentLoopId", node.id),
                });
            }
            parent_by_id.insert(node.id.clone(), pid.clone());
        } else if matches!(node.kind.as_str(), "loop_start" | "loop_end" | "map_input") {
            return Err(Unread {
                why: NotUnderstood::Damaged,
                message: format!("flow node '{}' requires a parentLoopId", node.id),
            });
        }
        if matches!(node.kind.as_str(), "map_list" | "filter_list") {
            map_containers.insert(node.id.clone());
        }
        if !node.data.0.is_object() && !node.data.0.is_null() {
            return Err(Unread {
                why: NotUnderstood::Damaged,
                message: format!("flow node '{}' data must be an object", node.id),
            });
        }
    }
    for node in &flow.nodes {
        let Some(first_parent) = &node.parent_loop_id else {
            continue;
        };
        if !map_containers.contains(first_parent) {
            return Err(Unread {
                why: NotUnderstood::Damaged,
                message: format!(
                    "flow node '{}' references invalid parent map '{first_parent}'",
                    node.id
                ),
            });
        }
        // Walk ancestors to refuse cycles and enforce bounded `map_list` nesting
        // (`FR-AUTO-261`, DR-0087).
        let mut seen = BTreeSet::new();
        seen.insert(node.id.as_str());
        let mut current = first_parent.as_str();
        let mut ancestors: usize = 0;
        loop {
            if !seen.insert(current) {
                return Err(Unread {
                    why: NotUnderstood::Damaged,
                    message: format!("flow node '{}' has a cyclic parentLoopId chain", node.id),
                });
            }
            if !map_containers.contains(current) {
                return Err(Unread {
                    why: NotUnderstood::Damaged,
                    message: format!(
                        "flow node '{}' references invalid parent map '{current}'",
                        node.id
                    ),
                });
            }
            ancestors += 1;
            if matches!(node.kind.as_str(), "map_list" | "filter_list")
                && ancestors >= MAX_FLOW_NESTING_DEPTH
            {
                return Err(Unread {
                    why: NotUnderstood::Damaged,
                    message: format!(
                        "flow {} '{}' exceeds maximum nesting depth {MAX_FLOW_NESTING_DEPTH}",
                        node.kind, node.id
                    ),
                });
            }
            match parent_by_id.get(current) {
                Some(next) => current = next.as_str(),
                None => break,
            }
        }
    }

    let mut edge_ids = BTreeSet::new();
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
