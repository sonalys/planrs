//! Readers of a value (DR-0068 (b), (g)): plain text, mentions, and
//! references, read from the tree as the core reads it.
//!
//! - A `br` and the end of a block between blocks are a line break; a
//!   `mention` reads as `@` and its `label`, a `ref` as its `label`; `hr`
//!   reads as nothing.
//! - An element the format does not list reads as its text, and holds no
//!   mention or reference; an unknown attribute or mark is ignored.
//! - Text between blocks (outside any `p`) reads as a paragraph of its own.

use std::collections::BTreeSet;

use serde::{Deserialize, Serialize};

use crate::WALK_DEPTH;
use crate::tree::{Element, Node};
use crate::vocab;
use crate::xml::{is_forbidden, without_forbidden};

/// A reference held by a `ref`: the page, and the block or property in it,
/// and the value inside that property its `path` names.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub struct Reference {
    /// The page's id.
    pub doc: String,
    /// The block's id.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub section: Option<String>,
    /// The property's id (DR-0068 (l)).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub property: Option<String>,
    /// The `path` as written (FR-COLLAB-069): none when empty, and none
    /// without a `property`, beside which alone it is read. See
    /// [`Reference::keys`] for what it names.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
}

impl Reference {
    /// The dictionary keys the `path` names below the property (DR-0068
    /// (l)), outermost first: none for the whole value (no `path`). The
    /// path is a JSON Pointer (RFC 6901) of dictionary keys: each `/`-led
    /// segment is one key, `~1` read as `/` and `~0` as `~`.
    ///
    /// `None` when the path is malformed: non-empty without a leading `/`,
    /// holding a `~` followed by anything but `0` or `1` (a `~i` segment,
    /// which names a list item in a value path, included), or of more than
    /// [`crate::MAX_PATH_SEGMENTS`] segments. Such a path names no value,
    /// and the reference reads as missing, as one to a key the value lacks
    /// does.
    pub fn keys(&self) -> Option<Vec<String>> {
        self.path.as_deref().map_or(Some(Vec::new()), path_keys)
    }
}

/// The keys a JSON Pointer of dictionary keys names; see
/// [`Reference::keys`].
fn path_keys(path: &str) -> Option<Vec<String>> {
    if path.is_empty() {
        return Some(Vec::new());
    }
    let rest = path.strip_prefix('/')?;
    let mut keys = Vec::new();
    for segment in rest.split('/') {
        if keys.len() == vocab::MAX_PATH_SEGMENTS {
            return None;
        }
        let mut key = String::with_capacity(segment.len());
        let mut chars = segment.chars();
        while let Some(c) = chars.next() {
            if c == '~' {
                match chars.next() {
                    Some('0') => key.push('~'),
                    Some('1') => key.push('/'),
                    _ => return None,
                }
            } else {
                key.push(c);
            }
        }
        keys.push(key);
    }
    Some(keys)
}

/// One block of a sequence of blocks: an element, or the inline nodes that
/// lie between blocks.
#[derive(Clone, Copy, Debug)]
pub(crate) struct Unit<'a> {
    pub(crate) nodes: &'a [Node],
    /// The unit's first position among its siblings.
    pub(crate) pos: usize,
    pub(crate) width: usize,
    /// Inline nodes between blocks, rather than one element.
    pub(crate) group: bool,
}

impl<'a> Unit<'a> {
    pub(crate) fn element(&self) -> Option<&'a Element> {
        if self.group {
            None
        } else {
            self.nodes.first().and_then(Node::as_element)
        }
    }

    /// Inline nodes that hold nothing: only texts without a character
    /// readers keep.
    pub(crate) fn is_blank(&self) -> bool {
        self.group
            && self
                .nodes
                .iter()
                .all(|node| matches!(node, Node::Text(text) if !text.runs.iter().any(|run| readable(&run.text))))
    }
}

/// A run of text, `br`, `mention`, or `ref`.
pub(crate) fn is_inline_node(node: &Node) -> bool {
    match node {
        Node::Text(_) => true,
        Node::Element(element) => vocab::is_inline(&element.name),
    }
}

/// The blocks of a sequence of nodes read as blocks: each element is one,
/// and each run of inline nodes between them is one.
pub(crate) fn block_units(nodes: &[Node]) -> Vec<Unit<'_>> {
    let mut units = Vec::new();
    let mut index = 0;
    let mut pos = 0;
    while let Some(node) = nodes.get(index) {
        if is_inline_node(node) {
            let start = index;
            let mut width = 0;
            while let Some(node) = nodes.get(index).filter(|node| is_inline_node(node)) {
                width += node.width();
                index += 1;
            }
            units.push(Unit {
                nodes: nodes.get(start..index).unwrap_or(&[]),
                pos,
                width,
                group: true,
            });
            pos += width;
        } else {
            units.push(Unit {
                nodes: nodes.get(index..=index).unwrap_or(&[]),
                pos,
                width: 1,
                group: false,
            });
            pos += 1;
            index += 1;
        }
    }
    units
}

/// The string value of an attribute, when it is one.
pub(crate) fn attr_str<'a>(element: &'a Element, name: &str) -> Option<&'a str> {
    element.attrs.get(name).and_then(|value| value.as_str())
}

/// A `mention`'s or `ref`'s label: the text it shows.
pub(crate) fn label(element: &Element) -> &str {
    attr_str(element, "label").unwrap_or("")
}

/// The text an element the format does not list reads as: its blocks'
/// text when it holds a block, its inline text otherwise.
pub(crate) fn text_of(children: &[Node], depth: usize) -> String {
    let holds_block = children
        .iter()
        .any(|node| node.name().is_some_and(vocab::is_block));
    if holds_block {
        let mut found = Vec::new();
        collect_leaves(children, &mut Vec::new(), depth, false, &mut found);
        join(&found)
    } else {
        let mut out = String::new();
        inline_text(children, depth, &mut out);
        out
    }
}

/// Appends text without the characters XML 1.0 forbids, which readers
/// leave out.
fn push_clean(out: &mut String, text: &str) {
    out.extend(text.chars().filter(|c| !is_forbidden(*c)));
}

/// Nodes that are only runs, without a character readers leave out: their
/// text and their positions agree byte for byte.
pub(crate) fn only_clean_runs(nodes: &[Node]) -> bool {
    nodes.iter().all(|node| {
        matches!(node, Node::Text(text)
                if text.runs.iter().all(|run| !run.text.chars().any(is_forbidden)))
    })
}

/// Whether a stored string holds a character readers keep.
pub(crate) fn readable(text: &str) -> bool {
    text.chars().any(|c| !is_forbidden(c))
}

/// The text of inline nodes.
pub(crate) fn inline_text(nodes: &[Node], depth: usize, out: &mut String) {
    if depth > WALK_DEPTH {
        return;
    }
    for node in nodes {
        match node {
            Node::Text(text) => {
                for run in &text.runs {
                    push_clean(out, &run.text);
                }
            }
            Node::Element(element) => match element.name.as_str() {
                "br" => out.push('\n'),
                "mention" => {
                    out.push('@');
                    push_clean(out, label(element));
                }
                "ref" => push_clean(out, label(element)),
                _ => out.push_str(&text_of(&element.children, depth + 1)),
            },
        }
    }
}

/// A block that holds text, in the order the plain text reads it.
pub(crate) struct Leaf<'a> {
    /// The path of the element whose children hold it.
    pub(crate) parent: Vec<usize>,
    /// Its first position among those children, and how many it takes.
    pub(crate) start: usize,
    pub(crate) width: usize,
    pub(crate) text: String,
    pub(crate) kind: LeafKind<'a>,
}

pub(crate) enum LeafKind<'a> {
    /// A `p`, `h`, or `pre`, whose text is edited where it lies.
    Editable { element: &'a Element, pre: bool },
    /// Inline nodes between blocks, or an element the format does not
    /// list: replaced whole when its text changes. `list` when it lies in
    /// a `ul` or an `ol`.
    Opaque {
        list: bool,
        element: Option<&'a Element>,
    },
    /// An element the format does not list that holds only runs: its text
    /// is edited inside it, where a change keeps to one line.
    Runs,
}

/// The blocks of a value that hold text, in order.
pub(crate) fn leaves(nodes: &[Node]) -> Vec<Leaf<'_>> {
    let mut found = Vec::new();
    collect_leaves(nodes, &mut Vec::new(), 0, false, &mut found);
    found
}

fn join(leaves: &[Leaf<'_>]) -> String {
    let texts: Vec<&str> = leaves.iter().map(|leaf| leaf.text.as_str()).collect();
    texts.join("\n")
}

fn collect_leaves<'a>(
    nodes: &'a [Node],
    parent: &mut Vec<usize>,
    depth: usize,
    list: bool,
    out: &mut Vec<Leaf<'a>>,
) {
    if depth > WALK_DEPTH {
        return;
    }
    for unit in block_units(nodes) {
        let Some(element) = unit.element() else {
            if !unit.is_blank() {
                let mut text = String::new();
                inline_text(unit.nodes, depth, &mut text);
                out.push(Leaf {
                    parent: parent.clone(),
                    start: unit.pos,
                    width: unit.width,
                    text,
                    kind: LeafKind::Opaque {
                        list,
                        element: None,
                    },
                });
            }
            continue;
        };
        match element.name.as_str() {
            "p" | "h" | "pre" => {
                let mut text = String::new();
                inline_text(&element.children, depth + 1, &mut text);
                out.push(Leaf {
                    parent: parent.clone(),
                    start: unit.pos,
                    width: 1,
                    text,
                    kind: LeafKind::Editable {
                        element,
                        pre: element.name == "pre",
                    },
                });
            }
            "ul" | "ol" | "li" | "quote" => {
                parent.push(unit.pos);
                let list = matches!(element.name.as_str(), "ul" | "ol");
                collect_leaves(&element.children, parent, depth + 1, list, out);
                parent.pop();
            }
            "hr" => {}
            _ => {
                let text = text_of(&element.children, depth + 1);
                let runs = !element.children.is_empty() && only_clean_runs(&element.children);
                if !text.is_empty() {
                    out.push(Leaf {
                        parent: parent.clone(),
                        start: unit.pos,
                        width: 1,
                        text,
                        kind: if runs && !list {
                            LeafKind::Runs
                        } else {
                            LeafKind::Opaque {
                                list,
                                element: Some(element),
                            }
                        },
                    });
                }
            }
        }
    }
}

/// The plain text of a value (FR-COLLAB-045): its blocks' text, one line
/// break between blocks.
pub fn plain_text(nodes: &[Node]) -> String {
    join(&leaves(nodes))
}

/// The value whose plain text is `text`, as a writer that hands literal
/// text stores it: one `p`, each line break a `br`; nothing for no text.
pub fn literal(text: &str) -> Vec<Node> {
    if text.is_empty() {
        Vec::new()
    } else {
        vec![Node::element(
            "p",
            crate::tree::Attrs::new(),
            text_nodes(&without_forbidden(text), &crate::tree::Marks::new(), false),
        )]
    }
}

/// Characters as inline nodes: runs with `marks`, each line break a `br`
/// (or, in a `pre`, one run without marks).
pub(crate) fn text_nodes(text: &str, marks: &crate::tree::Marks, pre: bool) -> Vec<Node> {
    if text.is_empty() {
        return Vec::new();
    }
    if pre {
        return vec![Node::text(text)];
    }
    let mut nodes = Vec::new();
    for (index, line) in text.split('\n').enumerate() {
        if index > 0 {
            nodes.push(Node::element("br", crate::tree::Attrs::new(), Vec::new()));
        }
        if !line.is_empty() {
            nodes.push(Node::marked(line, marks.clone()));
        }
    }
    nodes
}

/// Calls `found` with every `mention` and `ref` a value holds where the
/// format places them: in a paragraph or heading, or between blocks; never
/// in a code block or in an element the format does not list.
fn atoms<'a>(nodes: &'a [Node], depth: usize, found: &mut impl FnMut(&'a Element)) {
    if depth > WALK_DEPTH {
        return;
    }
    for unit in block_units(nodes) {
        let Some(element) = unit.element() else {
            unit.nodes
                .iter()
                .filter_map(Node::as_element)
                .for_each(&mut *found);
            continue;
        };
        match element.name.as_str() {
            "p" | "h" => element
                .children
                .iter()
                .filter_map(Node::as_element)
                .for_each(&mut *found),
            "ul" | "ol" | "li" | "quote" => atoms(&element.children, depth + 1, found),
            _ => {}
        }
    }
}

/// A `mention`'s member id, when it holds one.
pub(crate) fn mentioned(element: &Element) -> Option<String> {
    (element.name == "mention")
        .then(|| attr_str(element, "user"))
        .flatten()
        .filter(|user| readable(user))
        .map(without_forbidden)
}

/// An optional string attribute's value: none when absent, not a string,
/// or empty once the characters readers leave out are gone.
fn optional(element: &Element, name: &str) -> Option<String> {
    attr_str(element, name)
        .filter(|text| readable(text))
        .map(without_forbidden)
}

/// A `ref`'s reference, when it holds a page id. Its `path` is read only
/// beside a `property` (FR-COLLAB-078).
pub(crate) fn referenced(element: &Element) -> Option<Reference> {
    if element.name != "ref" {
        return None;
    }
    let property = optional(element, "property");
    Some(Reference {
        doc: optional(element, "doc")?,
        section: optional(element, "section"),
        path: property.as_ref().and_then(|_| optional(element, "path")),
        property,
    })
}

/// The members a value mentions (FR-COLLAB-045): the id of each `mention`,
/// never its label, once each, in order.
pub fn mentions(nodes: &[Node]) -> Vec<String> {
    let mut users: Vec<String> = Vec::new();
    let mut seen = BTreeSet::new();
    atoms(nodes, 0, &mut |element| {
        if let Some(user) = mentioned(element)
            && seen.insert(user.clone())
        {
            users.push(user);
        }
    });
    users
}

/// The references a value holds (FR-COLLAB-045, FR-COLLAB-077): each
/// `ref`'s page, block, property, and path, each distinct one once, in
/// order, so references to two keys of one property are two.
pub fn references(nodes: &[Node]) -> Vec<Reference> {
    let mut found: Vec<Reference> = Vec::new();
    let mut seen = BTreeSet::new();
    atoms(nodes, 0, &mut |element| {
        if let Some(reference) = referenced(element)
            && seen.insert(reference.clone())
        {
            found.push(reference);
        }
    });
    found
}
