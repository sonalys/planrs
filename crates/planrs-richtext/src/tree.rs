use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::WALK_DEPTH;
pub type Attrs = BTreeMap<String, Value>;
pub type Marks = BTreeMap<String, Value>;
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum Node {
    Element(Element),
    Text(Text),
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Element {
    #[serde(rename = "element")]
    pub name: String,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub attrs: Attrs,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub children: Vec<Node>,
}
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Text {
    #[serde(rename = "text")]
    pub runs: Vec<Run>,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Run {
    #[serde(rename = "insert")]
    pub text: String,
    #[serde(
        default,
        skip_serializing_if = "BTreeMap::is_empty",
        rename = "attributes"
    )]
    pub marks: Marks,
}

impl Text {
    pub fn len(&self) -> usize {
        self.runs.iter().map(|run| run.text.len()).sum()
    }
    pub fn is_empty(&self) -> bool {
        self.runs.iter().all(|run| run.text.is_empty())
    }
}

impl Node {
    pub fn text(text: impl Into<String>) -> Self {
        Self::marked(text, Marks::new())
    }
    pub fn marked(text: impl Into<String>, marks: Marks) -> Self {
        Self::Text(Text {
            runs: vec![Run {
                text: text.into(),
                marks,
            }],
        })
    }
    pub fn element(name: impl Into<String>, attrs: Attrs, children: Vec<Self>) -> Self {
        Self::Element(Element {
            name: name.into(),
            attrs,
            children,
        })
    }
    pub(crate) fn width(&self) -> usize {
        match self {
            Self::Element(_) => 1,
            Self::Text(text) => text.len(),
        }
    }
    pub fn as_element(&self) -> Option<&Element> {
        match self {
            Self::Element(element) => Some(element),
            Self::Text(_) => None,
        }
    }
    pub fn name(&self) -> Option<&str> {
        self.as_element().map(|element| element.name.as_str())
    }
}
pub(crate) fn width(nodes: &[Node]) -> usize {
    nodes.iter().map(Node::width).sum()
}
pub fn depth(nodes: &[Node]) -> usize {
    let mut deepest = 0;
    let mut stack: Vec<(&[Node], usize)> = vec![(nodes, 1)];
    while let Some((level, at)) = stack.pop() {
        crate::cost::charge(level.len());
        for node in level {
            deepest = deepest.max(at);
            if let Node::Element(element) = node {
                stack.push((&element.children, at + 1));
            }
        }
    }
    deepest
}
pub fn normalize(nodes: &mut Vec<Node>) {
    normalize_at(nodes, 0);
}

fn normalize_at(nodes: &mut Vec<Node>, depth: usize) {
    merge_runs(nodes);
    if depth >= WALK_DEPTH {
        return;
    }
    for node in nodes.iter_mut() {
        if let Node::Element(element) = node {
            normalize_at(&mut element.children, depth + 1);
        }
    }
}
pub(crate) fn merge_runs(nodes: &mut Vec<Node>) {
    let mut merged: Vec<Node> = Vec::with_capacity(nodes.len());
    for node in nodes.drain(..) {
        match node {
            Node::Text(text) => {
                if !matches!(merged.last(), Some(Node::Text(_))) {
                    merged.push(Node::Text(Text::default()));
                }
                let Some(Node::Text(at)) = merged.last_mut() else {
                    continue;
                };
                for run in text.runs {
                    if run.text.is_empty() {
                        continue;
                    }
                    match at.runs.last_mut() {
                        Some(last) if last.marks == run.marks => last.text.push_str(&run.text),
                        _ => at.runs.push(run),
                    }
                }
                if at.runs.is_empty() {
                    merged.pop();
                }
            }
            element @ Node::Element(_) => merged.push(element),
        }
    }
    *nodes = merged;
}
