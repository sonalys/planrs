//! The tree as stored (DR-0068 (a)), shaped as Yjs holds it: an element
//! holds elements and texts, and a text holds runs of characters, each with
//! its marks (the formatting attributes of a Yjs text's delta).

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::WALK_DEPTH;

/// The attributes of an element, by name. A value is what Yjs stores: the
/// vocabulary pins a number for an integer and a string for text.
pub type Attrs = BTreeMap<String, Value>;

/// The marks of a run of text: a mark's key and its value, a complete
/// object holding every key the format lists for it.
pub type Marks = BTreeMap<String, Value>;

/// One node of a rich-text value: an element, or a text. A value is a
/// sequence of nodes, each one child of what holds it, as Yjs counts them
/// (a text is one child, however many runs it holds).
///
/// Offsets inside a text count its UTF-8 bytes, the offset unit of the
/// core's Yrs documents (`OffsetKind::Bytes`); no offset falls inside a
/// character.
///
/// `Deserialize` reads trusted JSON only (the frozen fixtures' trees): it
/// bounds no depth or size, and reads numbers as written, not as
/// JavaScript holds them ([`crate::javascript_numbers`]). Input from a member goes through
/// [`crate::parse`], [`crate::from_pm_json`], or [`crate::from_stored_json`],
/// which do.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum Node {
    Element(Element),
    Text(Text),
}

/// An element: its name, its attributes, and its children.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Element {
    #[serde(rename = "element")]
    pub name: String,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub attrs: Attrs,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub children: Vec<Node>,
}

/// A Yjs text: its runs, in order. Adjacent runs with equal marks, empty
/// runs, adjacent texts, and empty texts carry no meaning: readers merge
/// and skip them, and the canonical form has none.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Text {
    #[serde(rename = "text")]
    pub runs: Vec<Run>,
}

/// A run of characters and the marks every one of them carries.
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
    /// How many bytes the text holds: the offsets an edit may name in it
    /// run from 0 to this.
    pub fn len(&self) -> usize {
        self.runs.iter().map(|run| run.text.len()).sum()
    }

    /// Whether the text holds no character.
    pub fn is_empty(&self) -> bool {
        self.runs.iter().all(|run| run.text.is_empty())
    }
}

impl Node {
    /// A text of one run without marks.
    pub fn text(text: impl Into<String>) -> Self {
        Self::marked(text, Marks::new())
    }

    /// A text of one run with marks.
    pub fn marked(text: impl Into<String>, marks: Marks) -> Self {
        Self::Text(Text {
            runs: vec![Run {
                text: text.into(),
                marks,
            }],
        })
    }

    /// An element.
    pub fn element(name: impl Into<String>, attrs: Attrs, children: Vec<Self>) -> Self {
        Self::Element(Element {
            name: name.into(),
            attrs,
            children,
        })
    }

    /// How many flat positions the node takes: a text its bytes, an element
    /// one. The diff works in these and addresses its edits as Yjs does.
    pub(crate) fn width(&self) -> usize {
        match self {
            Self::Element(_) => 1,
            Self::Text(text) => text.len(),
        }
    }

    /// The element, when the node is one.
    pub fn as_element(&self) -> Option<&Element> {
        match self {
            Self::Element(element) => Some(element),
            Self::Text(_) => None,
        }
    }

    /// The element's name, when the node is one.
    pub fn name(&self) -> Option<&str> {
        self.as_element().map(|element| element.name.as_str())
    }
}

/// How many flat positions a sequence of nodes takes.
pub(crate) fn width(nodes: &[Node]) -> usize {
    nodes.iter().map(Node::width).sum()
}

/// How deep a value's shared types nest, as `MAX_TYPE_DEPTH` counts them:
/// an element at the top is at depth 1, a text inside it at depth 2.
/// Walked with a stack of its own, however deep the tree.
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

/// Merges adjacent texts and adjacent runs with equal marks and drops
/// empty runs and texts, at every level: what a value reads as is
/// unchanged, and the canonical form has none of them.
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

/// Merges adjacent texts and adjacent runs with equal marks and drops
/// empty runs and texts, at this level only.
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
