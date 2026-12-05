//! What an input reads as in the format, and the strict validator of a
//! stored tree (DR-0068 (b), (g)).

use serde_json::Value;

use crate::WALK_DEPTH;
use crate::read::{self, Unit, block_units, inline_text, text_nodes, text_of};
use crate::tree::{Attrs, Element, Marks, Node, merge_runs};
use crate::vocab::{self, Holds, Role, Spec};
use crate::xml::{is_forbidden, without_forbidden};

/// Where a stored tree lies, for [`is_canonical_v1`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Scope {
    /// A rich-text value: blocks (what a `section` or a `doc` holds).
    Value,
    /// A page's body root: `section` and `widget`.
    Body,
    /// A page's labels root: `label`, each holding one `doc`.
    Labels,
}

impl Scope {
    /// The scope a fixture's `scope` names (DR-0068 (i)): `value`, `body`,
    /// or `labels`; any other name names none.
    pub fn named(name: &str) -> Option<Self> {
        match name {
            "value" => Some(Self::Value),
            "body" => Some(Self::Body),
            "labels" => Some(Self::Labels),
            _ => None,
        }
    }
}

/// What a value reads as in the format, as the core writes it
/// (FR-COLLAB-052, FR-COLLAB-063, FR-COLLAB-064): an element the format
/// does not list becomes its text, an attribute or a mark it does not list
/// is dropped, a known attribute or mark of the wrong type reads as its
/// default, `<mark>--<suffix>` reads as `<mark>`, inline nodes between
/// blocks become a paragraph, a block other than a `li` in a list reads as
/// its text, and the content rules hold. The result is canonical
/// ([`is_canonical_v1`]) and reads as the same mentions and references,
/// and as the same plain text but where a list item does not start with a
/// paragraph, a heading, or a code block: the empty paragraph it is given
/// reads as one more line.
pub fn conform(nodes: &[Node]) -> Vec<Node> {
    conform_blocks(nodes, 0)
}

pub(crate) fn conform_blocks(nodes: &[Node], depth: usize) -> Vec<Node> {
    let mut out = Vec::new();
    if depth > WALK_DEPTH {
        return out;
    }
    for unit in block_units(nodes) {
        out.extend(conform_unit(&unit, depth));
    }
    out
}

/// One block of a sequence of blocks as the format holds it: one block, the
/// blocks of a `li` outside a list, or nothing when it reads as nothing.
pub(crate) fn conform_unit(unit: &Unit<'_>, depth: usize) -> Vec<Node> {
    crate::cost::charge(1);
    let Some(element) = unit.element() else {
        if unit.is_blank() {
            return Vec::new();
        }
        return vec![paragraph(conform_inline(unit.nodes, depth))];
    };
    let children = &element.children;
    let node = match element.name.as_str() {
        "p" => Node::element(
            "p",
            known_attrs(element),
            conform_inline(children, depth + 1),
        ),
        "h" => Node::element(
            "h",
            known_attrs(element),
            conform_inline(children, depth + 1),
        ),
        "pre" => {
            let mut text = String::new();
            inline_text(children, depth + 1, &mut text);
            Node::element(
                "pre",
                known_attrs(element),
                text_nodes(&text, &Marks::new(), true),
            )
        }
        "ul" | "ol" => Node::element(
            element.name.clone(),
            known_attrs(element),
            conform_items(children, depth + 1),
        ),
        // Outside a list, a list item reads as its blocks.
        "li" => return conform_blocks(children, depth + 1),
        "quote" => Node::element("quote", Attrs::new(), conform_blocks(children, depth + 1)),
        "hr" => Node::element("hr", Attrs::new(), Vec::new()),
        _ => {
            let text = text_of(children, depth + 1);
            if text.is_empty() {
                return Vec::new();
            }
            paragraph(text_nodes(&text, &Marks::new(), false))
        }
    };
    vec![node]
}

fn paragraph(children: Vec<Node>) -> Node {
    Node::element("p", Attrs::new(), children)
}

/// The items of a list: each `li`, and anything else wrapped in one.
pub(crate) fn conform_items(nodes: &[Node], depth: usize) -> Vec<Node> {
    let mut out = Vec::new();
    if depth > WALK_DEPTH {
        return out;
    }
    for unit in block_units(nodes) {
        if let Some(node) = conform_item_unit(&unit, depth) {
            out.push(node);
        }
    }
    out
}

pub(crate) fn conform_item_unit(unit: &Unit<'_>, depth: usize) -> Option<Node> {
    if let Some(element) = unit.element()
        && element.name == "li"
    {
        return Some(conform_item(element, depth));
    }
    let blocks = conform_unit(unit, depth);
    if let [block] = blocks.as_slice()
        && block.name() == Some("p")
    {
        return Some(Node::element("li", Attrs::new(), blocks));
    }
    // Any other block cannot stand in a list: there it reads as its text,
    // or as nothing when it holds none.
    let leaves = read::leaves(&blocks);
    if leaves.is_empty() {
        return None;
    }
    let text: Vec<&str> = leaves.iter().map(|leaf| leaf.text.as_str()).collect();
    Some(Node::element(
        "li",
        Attrs::new(),
        vec![paragraph(text_nodes(
            &text.join("\n"),
            &Marks::new(),
            false,
        ))],
    ))
}

fn conform_item(item: &Element, depth: usize) -> Node {
    Node::element(
        "li",
        Attrs::new(),
        first_paragraph(conform_blocks(&item.children, depth + 1)),
    )
}

/// Blocks that start with a `p`, as a list item's do: a heading or a code
/// block first becomes a paragraph of the same text; before anything else
/// an empty paragraph is added.
fn first_paragraph(mut blocks: Vec<Node>) -> Vec<Node> {
    let Some(Node::Element(first)) = blocks.first_mut() else {
        blocks.insert(0, paragraph(Vec::new()));
        return blocks;
    };
    match first.name.as_str() {
        "p" => {}
        "h" => {
            "p".clone_into(&mut first.name);
            first.attrs.remove("level");
        }
        "pre" => {
            let mut text = String::new();
            inline_text(&first.children, 0, &mut text);
            *first = Element {
                name: "p".to_owned(),
                attrs: Attrs::new(),
                children: text_nodes(&text, &Marks::new(), false),
            };
        }
        _ => blocks.insert(0, paragraph(Vec::new())),
    }
    blocks
}

/// The attributes the format lists for an element, each of the right type,
/// with the default of an always-stored one that is missing or of the
/// wrong type.
pub(crate) fn known_attrs(element: &Element) -> Attrs {
    let mut attrs = Attrs::new();
    let Some(spec) = vocab::spec(&element.name) else {
        return attrs;
    };
    for attr in spec.attrs {
        match element.attrs.get(attr.name) {
            Some(value)
                if vocab::fits(attr.kind, value)
                    && !vocab::is_absent(attr, value)
                    && value.as_str().is_none_or(read::readable) =>
            {
                let value = match (vocab::as_integer(value), value.as_str()) {
                    (Some(integer), _) if matches!(attr.kind, vocab::Kind::Integer { .. }) => {
                        Value::from(integer)
                    }
                    (_, Some(text)) => Value::from(without_forbidden(text)),
                    _ => value.clone(),
                };
                attrs.insert(attr.name.to_owned(), value);
            }
            _ => {
                if let Some(default) = attr.default {
                    attrs.insert(attr.name.to_owned(), default.value());
                }
            }
        }
    }
    attrs
}

/// Inline nodes as the format holds them in a `p` or an `h`.
pub(crate) fn conform_inline(nodes: &[Node], depth: usize) -> Vec<Node> {
    let mut out = Vec::new();
    if depth > WALK_DEPTH {
        return out;
    }
    for node in nodes {
        match node {
            Node::Text(text) => {
                for run in &text.runs {
                    crate::cost::charge(1 + run.text.len());
                    let clean = without_forbidden(&run.text);
                    if !clean.is_empty() {
                        out.push(Node::marked(clean, conform_marks(&run.marks)));
                    }
                }
            }
            Node::Element(element) => match vocab::spec(&element.name) {
                Some(spec)
                    if spec.role == Role::Inline
                        || (spec.role == Role::Atom && required_attrs_read(element, spec)) =>
                {
                    out.push(Node::element(spec.name, known_attrs(element), Vec::new()));
                }
                _ => {
                    let mut text = String::new();
                    inline_text(std::slice::from_ref(node), depth, &mut text);
                    out.extend(text_nodes(&text, &Marks::new(), false));
                }
            },
        }
    }
    merge_runs(&mut out);
    out
}

/// Whether every required attribute of an element reads: of its type, and
/// a string holding a character readers keep. An atom without one (a
/// `mention` without its member, a `ref` without its page) reads as its
/// text, as `read::mentioned` and `read::referenced` read it.
fn required_attrs_read(element: &Element, spec: &Spec) -> bool {
    spec.attrs.iter().filter(|attr| attr.required).all(|attr| {
        element.attrs.get(attr.name).is_some_and(|value| {
            vocab::fits(attr.kind, value) && value.as_str().is_none_or(read::readable)
        })
    })
}

/// The marks a run reads as: the format's marks with values of the right
/// type, complete; `<mark>--<suffix>` as `<mark>` when `<mark>` itself
/// reads as nothing; only `code` when `code` is among them.
pub(crate) fn conform_marks(marks: &Marks) -> Marks {
    let mut out = read_marks_all(marks);
    if out.contains_key("code") {
        out.retain(|key, _| key == "code");
    }
    out
}

/// Every mark of the format a run's marks hold with a value of the right
/// type, `<mark>--<suffix>` as `<mark>`, the first valid in key order;
/// what shows once a `code` among them is gone.
pub(crate) fn read_marks_all(marks: &Marks) -> Marks {
    crate::cost::charge(1 + crate::cost::marks_size(marks));
    let mut out = Marks::new();
    for (key, value) in marks {
        let Some(mark) = vocab::mark_base(key) else {
            continue;
        };
        if out.contains_key(mark) {
            continue;
        }
        if let Some(read) = vocab::read_mark(mark, value) {
            out.insert(mark.to_owned(), read);
        }
    }
    out
}

/// Whether a stored tree is planrs's format, version 1, exactly
/// (FR-COLLAB-043): only listed names; every required and always-stored
/// attribute present with its pinned type and no other; complete mark
/// values and no suffixed mark key; a `li` starts with a `p`, a heading
/// `section` holds one `h`, a `pre` holds unmarked text, and `code`
/// excludes every other mark. Adjacent and empty runs are allowed.
pub fn is_canonical_v1(nodes: &[Node], scope: Scope) -> bool {
    match scope {
        Scope::Value => blocks_ok(nodes, 0),
        Scope::Body => nodes.iter().all(|node| match node {
            Node::Element(element) if element.name == "section" => {
                attrs_ok(element)
                    && blocks_ok(&element.children, 1)
                    && (read::attr_str(element, "kind") != Some("heading")
                        || matches!(element.children.as_slice(), [Node::Element(h)] if h.name == "h"))
            }
            Node::Element(element) if element.name == "widget" => {
                attrs_ok(element) && element.children.is_empty()
            }
            _ => false,
        }),
        Scope::Labels => nodes.iter().all(|node| match node {
            Node::Element(label) if label.name == "label" => {
                attrs_ok(label)
                    && matches!(label.children.as_slice(),
                        [Node::Element(doc)] if doc.name == "doc"
                            && doc.attrs.is_empty()
                            && blocks_ok(&doc.children, 2))
            }
            _ => false,
        }),
    }
}

/// Every attribute is listed for the element, of its type, and every
/// required or always-stored one is present.
fn attrs_ok(element: &Element) -> bool {
    let Some(spec) = vocab::spec(&element.name) else {
        return false;
    };
    let listed = element
        .attrs
        .keys()
        .all(|name| spec.attrs.iter().any(|attr| attr.name == name));
    listed
        && spec
            .attrs
            .iter()
            .all(|attr| match element.attrs.get(attr.name) {
                Some(value) => vocab::is_canonical_value(attr, value),
                None => !attr.required && attr.default.is_none(),
            })
}

fn blocks_ok(nodes: &[Node], depth: usize) -> bool {
    depth <= WALK_DEPTH
        && nodes.iter().all(|node| match node {
            Node::Element(element) if vocab::is_block(&element.name) && element.name != "li" => {
                block_ok(element, depth + 1)
            }
            _ => false,
        })
}

fn block_ok(element: &Element, depth: usize) -> bool {
    if !attrs_ok(element) {
        return false;
    }
    let Some(spec) = vocab::spec(&element.name) else {
        return false;
    };
    let children = &element.children;
    match spec.holds {
        Holds::Inline => children.iter().all(inline_ok),
        Holds::Text => children.iter().all(|node| {
            matches!(node, Node::Text(text)
                    if text.runs.iter().all(|run| run.marks.is_empty() && clean(&run.text)))
        }),
        Holds::Blocks => blocks_ok(children, depth),
        Holds::Items => children.iter().all(|node| match node {
            Node::Element(item) if item.name == "li" => {
                attrs_ok(item)
                    && item.children.first().and_then(Node::name) == Some("p")
                    && blocks_ok(&item.children, depth + 1)
            }
            _ => false,
        }),
        Holds::Nothing => children.is_empty(),
        Holds::Item | Holds::Doc => false,
    }
}

fn inline_ok(node: &Node) -> bool {
    match node {
        Node::Text(text) => text
            .runs
            .iter()
            .all(|run| marks_ok(&run.marks) && clean(&run.text)),
        Node::Element(element) => {
            vocab::is_inline(&element.name) && attrs_ok(element) && element.children.is_empty()
        }
    }
}

/// A text without a character XML forbids.
fn clean(text: &str) -> bool {
    !text.chars().any(is_forbidden)
}

fn marks_ok(marks: &Marks) -> bool {
    let complete = marks.iter().all(|(key, value)| {
        vocab::is_mark(key) && vocab::read_mark(key, value).as_ref() == Some(value)
    });
    complete && (!marks.contains_key("code") || marks.len() == 1)
}
