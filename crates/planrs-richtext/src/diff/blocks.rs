//! Block-level rich-text diffing and plain-text leaf edits.

use crate::canonical::{conform_item_unit, conform_unit, known_attrs};
use crate::cost::charge;
use crate::read::{self, Leaf, LeafKind, block_units, inline_text, text_nodes};
use crate::tree::{Attrs, Element, Marks, Node, Run, Text, merge_runs, width};
use crate::vocab;
use crate::xml::spell;
use crate::{MAX_EDITS, WALK_DEPTH};

use super::align::{align, common_ends};
use super::apply::{children_width, locate_flat};
use super::inline::{
    PlainKind, PlainUnit, byte_at, diff_inline, marks_before, marks_in_runs, plain_units,
};
use super::{Flat, Path, child_path};

// ---------------------------------------------------------------------------
// Rich text over rich text.

pub(super) fn diff_blocks(
    old: &[Node],
    new: &[Node],
    parent: &[usize],
    items: bool,
    depth: usize,
    edits: &mut Vec<Flat>,
) {
    let mut visible = Vec::new();
    let mut old_keys = Vec::new();
    for unit in block_units(old) {
        let read = if items {
            conform_item_unit(&unit, depth).into_iter().collect()
        } else {
            conform_unit(&unit, depth)
        };
        // A block that reads as nothing is not aligned, and stays.
        if !read.is_empty() {
            let key = spell(&read);
            charge(key.len());
            old_keys.push(key);
            visible.push(unit);
        }
    }
    let new_keys: Vec<String> = new
        .iter()
        .map(|node| {
            let key = spell(std::slice::from_ref(node));
            charge(key.len());
            key
        })
        .collect();
    let (pairs, capped) = align(&old_keys, &new_keys, MAX_EDITS);
    let total = width(old);
    let mut gaps = Vec::new();
    let (mut old_at, mut new_at) = (0, 0);
    for &(old_match, new_match) in pairs
        .iter()
        .chain(std::iter::once(&(visible.len(), new.len())))
    {
        if old_match > old_at || new_match > new_at {
            gaps.push((old_at, old_match.max(old_at), new_at, new_match.max(new_at)));
        }
        old_at = old_match + 1;
        new_at = new_match + 1;
    }
    for &(old_from, old_to, new_from, new_to) in gaps.iter().rev() {
        let paired = if capped {
            0
        } else {
            old_to
                .saturating_sub(old_from)
                .min(new_to.saturating_sub(new_from))
        };
        let extra = old_from + paired;
        let insert_at = visible.get(extra).map_or(total, |unit| unit.pos);
        if extra < old_to
            && let (Some(first), Some(last)) = (visible.get(extra), visible.get(old_to - 1))
        {
            delete_keeping_unknown(old, parent, first.pos, last.pos + last.width, edits);
        }
        if new_from + paired < new_to {
            edits.push(Flat::Insert {
                parent: parent.to_vec(),
                at: insert_at,
                nodes: new.get(new_from + paired..new_to).unwrap_or(&[]).to_vec(),
            });
        }
        for offset in (0..paired).rev() {
            if let (Some(unit), Some(node)) =
                (visible.get(old_from + offset), new.get(new_from + offset))
            {
                pair(unit, node, parent, depth, edits);
            }
        }
    }
}

/// An unknown block: it is never removed by a diff (FR-COLLAB-050).
fn is_unknown(node: &Node) -> bool {
    node.name().is_some_and(vocab::is_unknown_block)
}

/// Removes flat positions `[from, to)` of `children` (those of the element
/// at `parent`), but for the elements the format does not list there:
/// those are emptied, so they read as nothing, and kept.
fn delete_keeping_unknown(
    children: &[Node],
    parent: &[usize],
    from: usize,
    to: usize,
    edits: &mut Vec<Flat>,
) {
    let mut end = to;
    let mut at = width(children);
    for node in children.iter().rev() {
        let start = at - node.width();
        at = start;
        if start >= to {
            continue;
        }
        if start < from {
            break;
        }
        if let Node::Element(element) = node
            && is_unknown(node)
        {
            if end > start + 1 {
                edits.push(Flat::Delete {
                    parent: parent.to_vec(),
                    at: start + 1,
                    len: end - start - 1,
                });
            }
            let held = width(&element.children);
            if held > 0 {
                edits.push(Flat::Delete {
                    parent: child_path(parent, start),
                    at: 0,
                    len: held,
                });
            }
            end = start;
        }
    }
    if end > from {
        edits.push(Flat::Delete {
            parent: parent.to_vec(),
            at: from,
            len: end - from,
        });
    }
}

fn pair(unit: &read::Unit<'_>, new: &Node, parent: &[usize], depth: usize, edits: &mut Vec<Flat>) {
    // An element the format does not list is never removed by a diff
    // (FR-COLLAB-050): one that holds only runs takes a paragraph of one
    // line of plain text inside; otherwise it is emptied, and the new block
    // follows it.
    if let Some(old) = unit.element()
        && vocab::is_unknown_block(&old.name)
    {
        let path = child_path(parent, unit.pos);
        let inside = match (only_runs(old), new) {
            (Some(text), Node::Element(new_element)) => plain_paragraph(new_element)
                .filter(|wanted| !wanted.is_empty() && !wanted.contains('\n'))
                .map(|wanted| (text, wanted)),
            _ => None,
        };
        if let Some((text, wanted)) = inside {
            edit_runs(&text, &wanted, &path, edits);
            return;
        }
        let held = width(&old.children);
        if held > 0 {
            edits.push(Flat::Delete {
                parent: path,
                at: 0,
                len: held,
            });
        }
        edits.push(Flat::Insert {
            parent: parent.to_vec(),
            at: unit.pos + 1,
            nodes: vec![new.clone()],
        });
        return;
    }
    let same = match (unit.element(), new) {
        (Some(old), Node::Element(new)) if old.name == new.name && depth < WALK_DEPTH => {
            Some((old, new))
        }
        _ => None,
    };
    let Some((old, new_element)) = same else {
        edits.push(Flat::Delete {
            parent: parent.to_vec(),
            at: unit.pos,
            len: unit.width,
        });
        edits.push(Flat::Insert {
            parent: parent.to_vec(),
            at: unit.pos,
            nodes: vec![new.clone()],
        });
        return;
    };
    let path = child_path(parent, unit.pos);
    match old.name.as_str() {
        "p" | "h" => diff_inline(
            &old.children,
            &new_element.children,
            &path,
            false,
            depth + 1,
            edits,
        ),
        "pre" => diff_inline(
            &old.children,
            &new_element.children,
            &path,
            true,
            depth + 1,
            edits,
        ),
        "ul" | "ol" => diff_blocks(
            &old.children,
            &new_element.children,
            &path,
            true,
            depth + 1,
            edits,
        ),
        "li" | "quote" => diff_blocks(
            &old.children,
            &new_element.children,
            &path,
            false,
            depth + 1,
            edits,
        ),
        _ => {}
    }
    let read = known_attrs(old);
    if let Some(spec) = vocab::spec(&old.name) {
        for attr in spec.attrs {
            let wanted = new_element.attrs.get(attr.name);
            if read.get(attr.name) == wanted {
                continue;
            }
            edits.push(match wanted {
                Some(value) => Flat::SetAttr {
                    node: path.clone(),
                    name: attr.name.to_owned(),
                    value: value.clone(),
                },
                None => Flat::RemoveAttr {
                    node: path.clone(),
                    name: attr.name.to_owned(),
                },
            });
        }
    }
}

/// The text of an element the format does not list that holds only runs.
fn only_runs(element: &Element) -> Option<String> {
    if !vocab::is_unknown_block(&element.name) || !read::only_clean_runs(&element.children) {
        return None;
    }
    let mut text = String::new();
    inline_text(&element.children, 1, &mut text);
    Some(text)
}

/// The text of a paragraph that holds only text without marks and no
/// attributes.
fn plain_paragraph(element: &Element) -> Option<String> {
    if element.name != "p" || !element.attrs.is_empty() {
        return None;
    }
    let mut text = String::new();
    for node in &element.children {
        let Node::Text(runs) = node else {
            return None;
        };
        for run in &runs.runs {
            if !run.marks.is_empty() {
                return None;
            }
            text.push_str(&run.text);
        }
    }
    Some(text)
}

/// Rewrites an element the format does not list that holds only runs
/// (text `old`, at position `start` of `parent`) so that it, and a
/// paragraph after it when needed, read as `text` followed by `rest`,
/// without removing it (FR-COLLAB-050). When all of it is one line of
/// plain text, it is written inside; otherwise the element keeps the text
/// before the first line break (or is emptied, when there is none) and a
/// `p` after it takes what follows.
fn rewrite_runs(
    old: &str,
    text: &str,
    rest: Vec<Node>,
    parent: &[usize],
    start: usize,
    edits: &mut Vec<Flat>,
) {
    let path = child_path(parent, start);
    let mut rest_text = String::new();
    let plain_rest = rest.iter().all(|node| match node {
        Node::Text(runs) => runs.runs.iter().all(|run| {
            rest_text.push_str(&run.text);
            run.marks.is_empty()
        }),
        Node::Element(_) => false,
    });
    let whole = format!("{text}{rest_text}");
    if plain_rest && !whole.is_empty() && !whole.contains('\n') {
        edit_runs(old, &whole, &path, edits);
        return;
    }
    let (head, after) = match text.split_once('\n') {
        Some((head, after)) if !head.is_empty() => (head, after),
        _ => ("", text),
    };
    edit_runs(old, head, &path, edits);
    let mut inline = text_nodes(after, &Marks::new(), false);
    inline.extend(rest);
    merge_runs(&mut inline);
    edits.push(Flat::Insert {
        parent: parent.to_vec(),
        at: start + 1,
        nodes: vec![Node::element("p", Attrs::new(), inline)],
    });
}

/// Edits runs, whose text is `old`, so that it reads `new`: the common
/// start and end kept, the rest removed and inserted without marks.
fn edit_runs(old: &str, new: &str, path: &[usize], edits: &mut Vec<Flat>) {
    let old_chars: Vec<char> = old.chars().collect();
    let new_chars: Vec<char> = new.chars().collect();
    let (prefix, suffix) = common_ends(&old_chars, &new_chars, |a, b| a == b);
    let at = byte_at(old, prefix);
    let until = byte_at(old, old_chars.len() - suffix);
    if until > at {
        edits.push(Flat::Delete {
            parent: path.to_vec(),
            at,
            len: until - at,
        });
    }
    let inserted = chars_between(&new_chars, prefix, new_chars.len() - suffix);
    if !inserted.is_empty() {
        edits.push(Flat::Insert {
            parent: path.to_vec(),
            at,
            nodes: vec![Node::text(inserted)],
        });
    }
}

// ---------------------------------------------------------------------------
// Plain text over rich text.

pub(super) fn plain_edits(old: &[Node], new: &str) -> Vec<Flat> {
    let leaves = read::leaves(old);
    let new_chars: Vec<char> = new.chars().collect();
    let mut old_chars: Vec<char> = Vec::new();
    let mut starts = Vec::with_capacity(leaves.len());
    for (index, leaf) in leaves.iter().enumerate() {
        if index > 0 {
            old_chars.push('\n');
        }
        starts.push(old_chars.len());
        old_chars.extend(leaf.text.chars());
    }
    if old_chars == new_chars {
        return Vec::new();
    }
    if leaves.is_empty() {
        return vec![Flat::Insert {
            parent: Vec::new(),
            at: width(old),
            nodes: read::literal(new),
        }];
    }
    let (prefix, suffix) = common_ends(&old_chars, &new_chars, |a, b| a == b);
    let start = prefix;
    let end = old_chars.len() - suffix;
    let middle: String = new_chars
        .get(prefix..new_chars.len() - suffix)
        .unwrap_or(&[])
        .iter()
        .collect();
    let (first, from) = locate(&starts, start);
    let (last, to) = locate(&starts, end);
    let (Some(first_leaf), Some(last_leaf)) = (leaves.get(first), leaves.get(last)) else {
        return Vec::new();
    };
    if first == last {
        edit_leaf(first_leaf, from, to, &middle)
    } else {
        join_leaves(old, first_leaf, from, last_leaf, to, &middle)
    }
}

/// The leaf a position of the joined text lies in, and its offset there.
fn locate(starts: &[usize], at: usize) -> (usize, usize) {
    let index = starts
        .partition_point(|start| *start <= at)
        .saturating_sub(1);
    let start = starts.get(index).copied().unwrap_or(0);
    (index, at.saturating_sub(start))
}

fn chars_between(chars: &[char], from: usize, to: usize) -> String {
    chars.get(from..to).unwrap_or(&[]).iter().collect()
}

fn edit_leaf(leaf: &Leaf<'_>, from: usize, to: usize, middle: &str) -> Vec<Flat> {
    let chars: Vec<char> = leaf.text.chars().collect();
    let text = format!(
        "{}{middle}{}",
        chars_between(&chars, 0, from),
        chars_between(&chars, to, chars.len())
    );
    // An element the format does not list is edited inside, and never
    // removed (FR-COLLAB-050).
    if matches!(leaf.kind, LeafKind::Runs) {
        let mut edits = Vec::new();
        rewrite_runs(
            &leaf.text,
            &text,
            Vec::new(),
            &leaf.parent,
            leaf.start,
            &mut edits,
        );
        return edits;
    }
    let LeafKind::Editable { element, pre } = leaf.kind else {
        return replace_opaque(leaf, &text, Vec::new());
    };
    let path = child_path(&leaf.parent, leaf.start);
    let units = plain_units(element);
    let touched: Vec<&PlainUnit<'_>> = units
        .iter()
        .filter(|unit| !matches!(unit.kind, PlainKind::Char) && unit.overlaps(from, to))
        .collect();
    if let [unit] = touched.as_slice()
        && let PlainKind::Inside { child } = unit.kind
        && unit.from <= from
        && to <= unit.to()
        && !middle.contains('\n')
    {
        let inner = child_path(&path, unit.pos);
        let Some(Node::Element(owner)) = element.children.get(child) else {
            return Vec::new();
        };
        // The owner holds only runs: a character offset of its text is a
        // byte offset among its children.
        let mut text = String::new();
        inline_text(&owner.children, 1, &mut text);
        let at = byte_at(&text, from - unit.from);
        let mut edits = Vec::new();
        if to > from {
            edits.push(Flat::Delete {
                parent: inner.clone(),
                at,
                len: byte_at(&text, to - unit.from) - at,
            });
        }
        if !middle.is_empty() {
            let marks = marks_in_runs(&owner.children, at);
            edits.push(Flat::Insert {
                parent: inner,
                at,
                nodes: vec![Node::marked(middle, marks)],
            });
        }
        return edits;
    }
    let start = touched
        .iter()
        .map(|unit| unit.from)
        .chain([from])
        .min()
        .unwrap_or(from);
    let end = touched
        .iter()
        .map(|unit| unit.to())
        .chain([to])
        .max()
        .unwrap_or(to);
    let removed: Vec<usize> = units
        .iter()
        .enumerate()
        .filter(|(_, unit)| {
            if unit.len == 0 {
                start < unit.from && unit.from < end
            } else {
                start <= unit.from && unit.to() <= end
            }
        })
        .map(|(index, _)| index)
        .collect();
    let first = removed.first().copied().unwrap_or_else(|| {
        units
            .iter()
            .position(|unit| unit.from >= start)
            .unwrap_or(units.len())
    });
    let at = units
        .get(first)
        .map_or_else(|| width(&element.children), |unit| unit.pos);
    let until = removed
        .last()
        .and_then(|index| units.get(*index))
        .map_or(at, |unit| unit.pos + unit.size);
    let text = format!(
        "{}{middle}{}",
        chars_between(&chars, start, from),
        chars_between(&chars, to, end)
    );
    let marks = if pre {
        Marks::new()
    } else {
        marks_before(&units, first)
    };
    let mut edits = Vec::new();
    if until > at {
        edits.push(Flat::Delete {
            parent: path.clone(),
            at,
            len: until - at,
        });
    }
    let nodes = text_nodes(&text, &marks, pre);
    if !nodes.is_empty() {
        edits.push(Flat::Insert {
            parent: path,
            at,
            nodes,
        });
    }
    edits
}

/// Replaces a leaf that is not a text block with a paragraph of `text`
/// followed by `rest` (a list item's paragraph inside a list).
fn replace_opaque(leaf: &Leaf<'_>, text: &str, rest: Vec<Node>) -> Vec<Flat> {
    let mut inline = text_nodes(text, &Marks::new(), false);
    inline.extend(rest);
    merge_runs(&mut inline);
    let mut node = Node::element("p", Attrs::new(), inline);
    if matches!(leaf.kind, LeafKind::Opaque { list: true, .. }) {
        node = Node::element("li", Attrs::new(), vec![node]);
    }
    // An element the format does not list is emptied and kept, with the
    // paragraph after it (FR-COLLAB-050).
    if let LeafKind::Opaque {
        element: Some(element),
        ..
    } = leaf.kind
    {
        let mut edits = Vec::new();
        let held = width(&element.children);
        if held > 0 {
            edits.push(Flat::Delete {
                parent: child_path(&leaf.parent, leaf.start),
                at: 0,
                len: held,
            });
        }
        edits.push(Flat::Insert {
            parent: leaf.parent.clone(),
            at: leaf.start + 1,
            nodes: vec![node],
        });
        return edits;
    }
    vec![
        Flat::Delete {
            parent: leaf.parent.clone(),
            at: leaf.start,
            len: leaf.width,
        },
        Flat::Insert {
            parent: leaf.parent.clone(),
            at: leaf.start,
            nodes: vec![node],
        },
    ]
}

fn join_leaves(
    old: &[Node],
    first: &Leaf<'_>,
    from: usize,
    last: &Leaf<'_>,
    to: usize,
    middle: &str,
) -> Vec<Flat> {
    let first_chars: Vec<char> = first.text.chars().collect();
    let last_chars: Vec<char> = last.text.chars().collect();
    // What the last leaf keeps after the range, and the characters the
    // range takes from it beyond `to` (the rest of an atom it cuts).
    let (tail, rest) = match last.kind {
        LeafKind::Editable { element, .. } => {
            let units = plain_units(element);
            let end = units
                .iter()
                .filter(|unit| {
                    !matches!(unit.kind, PlainKind::Char) && unit.from < to && to < unit.to()
                })
                .map(PlainUnit::to)
                .max()
                .unwrap_or(to);
            let keep = units
                .iter()
                .find(|unit| unit.from >= end)
                .map_or_else(|| width(&element.children), |unit| unit.pos);
            (
                chars_between(&last_chars, to, end),
                slice(&element.children, keep, width(&element.children)),
            )
        }
        LeafKind::Opaque { .. } | LeafKind::Runs => {
            (chars_between(&last_chars, to, last_chars.len()), Vec::new())
        }
    };
    let mut edits = removal(old, first, last);
    match first.kind {
        LeafKind::Editable { element, pre } => {
            let units = plain_units(element);
            let start = units
                .iter()
                .filter(|unit| {
                    !matches!(unit.kind, PlainKind::Char) && unit.from < from && from < unit.to()
                })
                .map(|unit| unit.from)
                .min()
                .unwrap_or(from);
            let index = units
                .iter()
                .position(|unit| unit.from > start || (unit.from == start && unit.len > 0))
                .unwrap_or(units.len());
            let total = width(&element.children);
            let at = units.get(index).map_or(total, |unit| unit.pos);
            let text = format!("{}{middle}{tail}", chars_between(&first_chars, start, from));
            let nodes = if pre {
                let mut joined = text;
                inline_text(&rest, 1, &mut joined);
                text_nodes(&joined, &Marks::new(), true)
            } else {
                let mut nodes = text_nodes(&text, &marks_before(&units, index), false);
                nodes.extend(rest);
                merge_runs(&mut nodes);
                nodes
            };
            let path = child_path(&first.parent, first.start);
            if total > at {
                edits.push(Flat::Delete {
                    parent: path.clone(),
                    at,
                    len: total - at,
                });
            }
            if !nodes.is_empty() {
                edits.push(Flat::Insert {
                    parent: path,
                    at,
                    nodes,
                });
            }
        }
        LeafKind::Runs => {
            let text = format!("{}{middle}{tail}", chars_between(&first_chars, 0, from));
            rewrite_runs(
                &first.text,
                &text,
                rest,
                &first.parent,
                first.start,
                &mut edits,
            );
        }
        LeafKind::Opaque { .. } => {
            let text = format!("{}{middle}{tail}", chars_between(&first_chars, 0, from));
            edits.extend(replace_opaque(first, &text, rest));
        }
    }
    edits
}

/// The removals of everything between two leaves, the last included: the
/// blocks the range covers. An ancestor of the last leaf that holds more
/// after it is kept, with what it holds before the leaf removed.
fn removal(old: &[Node], first: &Leaf<'_>, last: &Leaf<'_>) -> Vec<Flat> {
    let first_path = child_path(&first.parent, first.start);
    let last_path = child_path(&last.parent, last.start);
    let Some(split) = first_path.iter().zip(&last_path).position(|(a, b)| a != b) else {
        return Vec::new();
    };
    let first_depth = first_path.len() - 1;
    let last_depth = last_path.len() - 1;
    let first_width = |level: usize| if level == first_depth { first.width } else { 1 };
    let last_width = |level: usize| if level == last_depth { last.width } else { 1 };
    let at = |path: &[usize], level: usize| path.get(level).copied().unwrap_or(0);
    let prefix = |path: &[usize], level: usize| path.get(..level).unwrap_or(&[]).to_vec();
    let ends = |level: usize| {
        at(&last_path, level) + last_width(level)
            == children_width(old, prefix(&last_path, level).as_slice())
    };
    let covered = (split..=last_depth)
        .find(|level| (level + 1..=last_depth).all(&ends))
        .unwrap_or(last_depth);
    let mut edits = Vec::new();
    let mut delete = |parent: Path, from: usize, to: usize| {
        if to > from
            && let Some((_, children)) = locate_flat(old, &parent)
        {
            delete_keeping_unknown(children, &parent, from, to, &mut edits);
        }
    };
    let after_first = at(&first_path, split) + first_width(split);
    if covered == split {
        delete(
            prefix(&last_path, split),
            after_first,
            at(&last_path, split) + last_width(split),
        );
    } else {
        delete(
            prefix(&last_path, covered),
            0,
            at(&last_path, covered) + last_width(covered),
        );
        for level in (split + 1..covered).rev() {
            delete(prefix(&last_path, level), 0, at(&last_path, level));
        }
        delete(
            prefix(&last_path, split),
            after_first,
            at(&last_path, split),
        );
    }
    for level in split + 1..=first_depth {
        let parent = prefix(&first_path, level);
        let total = children_width(old, &parent);
        delete(parent, at(&first_path, level) + first_width(level), total);
    }
    edits
}

/// The nodes in positions `[from, to)`, runs cut where they cross.
fn slice(nodes: &[Node], from: usize, to: usize) -> Vec<Node> {
    let mut out = Vec::new();
    let mut at = 0;
    for node in nodes {
        let size = node.width();
        let (start, end) = (from.max(at), to.min(at + size));
        if start < end {
            match node {
                Node::Text(text) => {
                    let mut runs = Vec::new();
                    let mut offset = at;
                    for run in &text.runs {
                        let (from, to) = (start.max(offset), end.min(offset + run.text.len()));
                        if from < to {
                            runs.push(Run {
                                text: run
                                    .text
                                    .get(from - offset..to - offset)
                                    .unwrap_or("")
                                    .to_owned(),
                                marks: run.marks.clone(),
                            });
                        }
                        offset += run.text.len();
                    }
                    out.push(Node::Text(Text { runs }));
                }
                Node::Element(_) => out.push(node.clone()),
            }
        }
        at += size;
    }
    out
}
