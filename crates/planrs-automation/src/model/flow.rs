use std::collections::{BTreeMap, BTreeSet};

use planrs_richtext::expression::NotUnderstood;
use serde::{Deserialize, Serialize};

use super::Unread;
pub const UI_FIELD: &str = "ui";
pub const FLOW_FIELD: &str = "flow";
pub const MAX_UI_NODES: usize = 256;
pub const MAX_UI_NODE_KEY_BYTES: usize = 128;
pub const MIN_UI_COORD: f64 = -100_000.0;
pub const MAX_UI_COORD: f64 = 100_000.0;
pub const FLOW_SCHEMA_VERSION: u32 = 1;
pub const MAX_FLOW_NODES: usize = 256;
pub const MAX_FLOW_EDGES: usize = 512;
pub const MAX_FLOW_JSON_BYTES: usize = 256 * 1024;
pub const MAX_FLOW_NESTING_DEPTH: usize = 6;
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
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct FlowUi {
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub nodes: BTreeMap<String, NodePosition>,
}
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(transparent)]
pub struct FlowNodeData(pub serde_json::Value);

impl Eq for FlowNodeData {}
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
    !key.trim().is_empty()
        && key.len() <= MAX_UI_NODE_KEY_BYTES
        && !key.chars().any(char::is_control)
}

fn normalized_coord(value: &serde_json::Value) -> Option<f64> {
    let n = value.as_f64()?;
    if !n.is_finite() || !(MIN_UI_COORD..=MAX_UI_COORD).contains(&n) {
        return None;
    }
    let rounded = (n * 10.0).round() / 10.0;
    Some(if rounded == 0.0 { 0.0 } else { rounded })
}

#[must_use]
pub fn sanitize_flow_ui(raw: &serde_json::Value) -> Option<FlowUi> {
    let nodes_obj = raw.as_object()?.get("nodes")?.as_object()?;
    let mut nodes = BTreeMap::new();
    for (key, entry) in nodes_obj {
        if nodes.len() >= MAX_UI_NODES {
            break;
        }
        if !valid_flow_key(key) {
            continue;
        }
        let Some(pos) = entry.as_object() else {
            continue;
        };
        let (Some(x), Some(y)) = (
            pos.get("x").and_then(normalized_coord),
            pos.get("y").and_then(normalized_coord),
        ) else {
            continue;
        };
        nodes.insert(key.clone(), NodePosition { x, y });
    }
    (!nodes.is_empty()).then_some(FlowUi { nodes })
}

#[must_use]
pub fn sanitize_flow_graph(raw: &serde_json::Value) -> Option<StoredFlowGraph> {
    let obj = raw.as_object()?;
    if obj.get("v")?.as_u64() != Some(u64::from(FLOW_SCHEMA_VERSION)) {
        return None;
    }
    let mode = obj.get("mode")?.as_str()?;
    if mode != "rules" && mode != "formula" {
        return None;
    }
    let raw_nodes = obj.get("nodes")?.as_array()?;
    let raw_edges = obj.get("edges")?.as_array()?;

    let mut nodes = Vec::new();
    let mut node_ids = BTreeSet::new();
    for entry in raw_nodes {
        if nodes.len() >= MAX_FLOW_NODES {
            break;
        }
        let Some(entry_obj) = entry.as_object() else {
            continue;
        };
        let Some(id) = entry_obj
            .get("id")
            .and_then(serde_json::Value::as_str)
            .filter(|s| valid_flow_key(s))
        else {
            continue;
        };
        let Some(kind) = entry_obj
            .get("kind")
            .and_then(serde_json::Value::as_str)
            .filter(|s| valid_flow_key(s))
        else {
            continue;
        };
        if node_ids.contains(id) {
            continue;
        }
        let Some(pos_obj) = entry_obj.get("pos").and_then(serde_json::Value::as_object) else {
            continue;
        };
        let (Some(x), Some(y)) = (
            pos_obj.get("x").and_then(normalized_coord),
            pos_obj.get("y").and_then(normalized_coord),
        ) else {
            continue;
        };
        let parent_loop_id = match entry_obj.get("parentLoopId") {
            None => None,
            Some(serde_json::Value::String(pid)) if valid_flow_key(pid) && pid != id => {
                Some(pid.clone())
            }
            Some(_) => continue,
        };
        let data = entry_obj
            .get("data")
            .filter(|d| d.is_object())
            .cloned()
            .unwrap_or_else(|| serde_json::Value::Object(serde_json::Map::new()));
        node_ids.insert(id.to_owned());
        nodes.push(StoredFlowNode {
            id: id.to_owned(),
            kind: kind.to_owned(),
            pos: NodePosition { x, y },
            parent_loop_id,
            data: FlowNodeData(data),
        });
    }

    let valid_nodes: Vec<StoredFlowNode> =
        nodes.into_iter().filter(|n| n.kind != "for_each").collect();
    let is_sub_canvas_container = |kind: &str| matches!(kind, "map_list" | "filter_list");
    let map_ids: BTreeSet<String> = valid_nodes
        .iter()
        .filter(|n| is_sub_canvas_container(&n.kind))
        .map(|n| n.id.clone())
        .collect();
    let mut parent_by_id = BTreeMap::new();
    for node in &valid_nodes {
        if let Some(pid) = &node.parent_loop_id
            && map_ids.contains(pid)
        {
            parent_by_id.insert(node.id.clone(), pid.clone());
        }
    }

    let clean_nodes: Vec<StoredFlowNode> = valid_nodes
        .into_iter()
        .filter(|node| {
            let Some(first_parent) = &node.parent_loop_id else {
                return !matches!(node.kind.as_str(), "loop_start" | "loop_end" | "map_input");
            };
            if !map_ids.contains(first_parent) {
                return false;
            }
            let mut seen = BTreeSet::new();
            seen.insert(node.id.as_str());
            let mut current = Some(first_parent.as_str());
            let mut ancestors = 0_usize;
            while let Some(cur) = current {
                if !seen.insert(cur) || !map_ids.contains(cur) {
                    return false;
                }
                ancestors += 1;
                if is_sub_canvas_container(&node.kind) && ancestors >= MAX_FLOW_NESTING_DEPTH {
                    return false;
                }
                current = parent_by_id.get(cur).map(String::as_str);
            }
            true
        })
        .collect();

    let clean_node_ids: BTreeSet<&str> = clean_nodes.iter().map(|n| n.id.as_str()).collect();
    let mut edges = Vec::new();
    let mut edge_ids = BTreeSet::new();
    for entry in raw_edges {
        if edges.len() >= MAX_FLOW_EDGES {
            break;
        }
        let Some(entry_obj) = entry.as_object() else {
            continue;
        };
        let (
            Some(id),
            Some(kind),
            Some(from_node_id),
            Some(from_port_id),
            Some(to_node_id),
            Some(to_port_id),
        ) = (
            entry_obj
                .get("id")
                .and_then(serde_json::Value::as_str)
                .filter(|s| valid_flow_key(s)),
            entry_obj.get("kind").and_then(serde_json::Value::as_str),
            entry_obj
                .get("fromNodeId")
                .and_then(serde_json::Value::as_str)
                .filter(|s| valid_flow_key(s)),
            entry_obj
                .get("fromPortId")
                .and_then(serde_json::Value::as_str)
                .filter(|s| valid_flow_key(s)),
            entry_obj
                .get("toNodeId")
                .and_then(serde_json::Value::as_str)
                .filter(|s| valid_flow_key(s)),
            entry_obj
                .get("toPortId")
                .and_then(serde_json::Value::as_str)
                .filter(|s| valid_flow_key(s)),
        )
        else {
            continue;
        };
        if !matches!(kind, "exec" | "bool" | "data") {
            continue;
        }
        if !edge_ids.insert(id.to_owned()) {
            continue;
        }
        if from_node_id == to_node_id {
            continue;
        }
        if !clean_node_ids.contains(from_node_id) || !clean_node_ids.contains(to_node_id) {
            continue;
        }
        edges.push(StoredFlowEdge {
            id: id.to_owned(),
            kind: kind.to_owned(),
            from_node_id: from_node_id.to_owned(),
            from_port_id: from_port_id.to_owned(),
            to_node_id: to_node_id.to_owned(),
            to_port_id: to_port_id.to_owned(),
        });
    }

    let result = StoredFlowGraph {
        v: FLOW_SCHEMA_VERSION,
        mode: mode.to_owned(),
        nodes: clean_nodes,
        edges,
    };
    let encoded_len = serde_json::to_string(&result).ok()?.len();
    if encoded_len + result.nodes.len() * 4 > MAX_FLOW_JSON_BYTES {
        return None;
    }
    Some(result)
}

#[must_use]
pub fn flow_cycle_node_ids(node_ids: &[String], edges: &[(String, String)]) -> Vec<String> {
    let mut id_to_idx: BTreeMap<&str, usize> = BTreeMap::new();
    let mut ordered_ids: Vec<&str> = Vec::new();
    for id in node_ids {
        if !id_to_idx.contains_key(id.as_str()) {
            let idx = ordered_ids.len();
            id_to_idx.insert(id.as_str(), idx);
            ordered_ids.push(id.as_str());
        }
    }
    let count = ordered_ids.len();
    if count == 0 {
        return Vec::new();
    }
    let mut adj: Vec<Vec<usize>> = vec![Vec::new(); count];
    let mut self_loop = vec![false; count];
    for (from, to) in edges {
        if let (Some(&u), Some(&v)) = (id_to_idx.get(from.as_str()), id_to_idx.get(to.as_str())) {
            if u == v {
                self_loop[u] = true;
            } else {
                adj[u].push(v);
            }
        }
    }

    let mut next_index = 0_usize;
    let mut index: Vec<Option<usize>> = vec![None; count];
    let mut lowlink: Vec<usize> = vec![0; count];
    let mut on_stack = vec![false; count];
    let mut tarjan_stack: Vec<usize> = Vec::new();
    let mut in_cycle = vec![false; count];

    for start in 0..count {
        if index[start].is_some() {
            continue;
        }
        let mut call_stack: Vec<(usize, usize)> = vec![(start, 0)];
        index[start] = Some(next_index);
        lowlink[start] = next_index;
        next_index += 1;
        tarjan_stack.push(start);
        on_stack[start] = true;

        while let Some((v, edge_pos)) = call_stack.last_mut() {
            let node = *v;
            if *edge_pos < adj[node].len() {
                let w = adj[node][*edge_pos];
                *edge_pos += 1;
                if index[w].is_none() {
                    index[w] = Some(next_index);
                    lowlink[w] = next_index;
                    next_index += 1;
                    tarjan_stack.push(w);
                    on_stack[w] = true;
                    call_stack.push((w, 0));
                } else if on_stack[w]
                    && let Some(w_idx) = index[w]
                {
                    lowlink[node] = lowlink[node].min(w_idx);
                }
            } else {
                call_stack.pop();
                if let Some(&(parent, _)) = call_stack.last() {
                    lowlink[parent] = lowlink[parent].min(lowlink[node]);
                }
                if index[node] == Some(lowlink[node]) {
                    let mut component = Vec::new();
                    while let Some(member) = tarjan_stack.pop() {
                        on_stack[member] = false;
                        component.push(member);
                        if member == node {
                            break;
                        }
                    }
                    if component.len() > 1 {
                        for member in component {
                            in_cycle[member] = true;
                        }
                    } else if let Some(&only) = component.first()
                        && self_loop[only]
                    {
                        in_cycle[only] = true;
                    }
                }
            }
        }
    }

    let mut result: Vec<String> = ordered_ids
        .into_iter()
        .enumerate()
        .filter(|&(i, _)| in_cycle[i])
        .map(|(_, id)| id.to_owned())
        .collect();
    result.sort();
    result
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

    let all_nodes: Vec<String> = node_ids.into_iter().collect();
    let all_edges: Vec<(String, String)> = flow
        .edges
        .iter()
        .map(|edge| (edge.from_node_id.clone(), edge.to_node_id.clone()))
        .collect();
    if !flow_cycle_node_ids(&all_nodes, &all_edges).is_empty() {
        return Err(Unread {
            why: NotUnderstood::Damaged,
            message: "flow graph contains a cycle".to_owned(),
        });
    }

    Ok(flow)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn sanitize_flow_graph_enforces_limits_nesting_and_retired_kinds() {
        let too_many: Vec<_> = (1..=(MAX_FLOW_NODES + 5))
            .map(|i| {
                json!({
                    "id": format!("n{i}"),
                    "kind": "trigger",
                    "pos": { "x": i * 10, "y": -0.0 },
                    "data": {}
                })
            })
            .collect();
        let sanitized = sanitize_flow_graph(&json!({
            "v": 1,
            "mode": "rules",
            "nodes": too_many,
            "edges": []
        }))
        .unwrap();
        assert_eq!(sanitized.nodes.len(), MAX_FLOW_NODES);
        assert!(sanitized.nodes[0].pos.y.is_sign_positive());

        assert!(
            sanitize_flow_graph(&json!({
                "v": 2,
                "mode": "rules",
                "nodes": [],
                "edges": []
            }))
            .is_none()
        );

        let cleaned = sanitize_flow_graph(&json!({
            "v": 1,
            "mode": "rules",
            "nodes": [
                { "id": "m1", "kind": "map_list", "pos": { "x": 10.14, "y": 20.16 }, "data": {} },
                { "id": "retired", "kind": "for_each", "pos": { "x": 0, "y": 0 }, "data": {} },
                { "id": "orphan", "kind": "loop_start", "pos": { "x": 0, "y": 0 }, "data": {} },
                { "id": "ok_in", "kind": "map_input", "pos": { "x": 0, "y": 0 }, "parentLoopId": "m1", "data": {} }
            ],
            "edges": [
                { "id": "e1", "kind": "data", "fromNodeId": "m1", "fromPortId": "out", "toNodeId": "ok_in", "toPortId": "in" },
                { "id": "e2", "kind": "data", "fromNodeId": "m1", "fromPortId": "out", "toNodeId": "m1", "toPortId": "in" },
                { "id": "e3", "kind": "data", "fromNodeId": "m1", "fromPortId": "out", "toNodeId": "retired", "toPortId": "in" }
            ]
        }))
        .unwrap();
        assert_eq!(cleaned.nodes.len(), 2);
        assert_eq!(cleaned.nodes[0].pos.x, 10.1);
        assert_eq!(cleaned.nodes[0].pos.y, 20.2);
        assert_eq!(cleaned.edges.len(), 1);
        assert_eq!(cleaned.edges[0].id, "e1");
    }

    #[test]
    fn sanitize_flow_ui_rounds_and_filters_invalid_entries() {
        let ui = sanitize_flow_ui(&json!({
            "nodes": {
                "n1": { "x": 12.34, "y": -0.0 },
                "bad_coord": { "x": 999_999.0, "y": 0.0 },
                "  ": { "x": 1.0, "y": 1.0 }
            }
        }))
        .unwrap();
        assert_eq!(ui.nodes.len(), 1);
        assert_eq!(ui.nodes["n1"], NodePosition { x: 12.3, y: 0.0 });
        assert!(sanitize_flow_ui(&json!({ "nodes": {} })).is_none());
    }

    #[test]
    fn flow_cycle_node_ids_finds_exact_cycle_participants() {
        let nodes = vec!["a".into(), "b".into(), "c".into(), "d".into()];
        let edges = vec![
            ("a".into(), "b".into()),
            ("b".into(), "c".into()),
            ("c".into(), "b".into()),
            ("b".into(), "d".into()),
        ];
        assert_eq!(flow_cycle_node_ids(&nodes, &edges), vec!["b", "c"]);
        assert_eq!(
            flow_cycle_node_ids(&["x".into()], &[("x".into(), "x".into())]),
            vec!["x"]
        );
        assert!(
            flow_cycle_node_ids(&["a".into(), "b".into()], &[("a".into(), "b".into())]).is_empty()
        );
    }
}
