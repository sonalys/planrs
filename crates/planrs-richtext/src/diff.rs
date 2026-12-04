//! Every write is diffed into minimal edits (DR-0068 (f)), and the edits
//! performed on a tree.
//!
//! An [`Edit`] addresses a node as Yrs does: a [`Path`] of child indexes
//! from the value's top, where a Yjs text is one child of its element
//! however many runs it holds, and a UTF-8 byte offset inside a text, the
//! offset unit of the core's Yrs documents (`OffsetKind::Bytes`); no offset
//! falls inside a character. The edits of one diff are performed in order,
//! each addressed in the tree the edits before it left.
//!
//! Characters inserted where a text ends join that text; where a text
//! starts and none ends, they go at its start; anywhere else (between
//! elements, into an empty `p`) they make a new text. An element inserted
//! inside a text splits it: the text keeps what lies before, and what
//! follows moves to a new text after the inserted nodes.
//!
//! The diff works in flat positions (a text counts its bytes, an element
//! one); each flat change is translated into edits against the tree the
//! edits before it left.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::canonical::{
    conform, conform_inline, conform_item_unit, conform_marks, conform_unit, known_attrs,
    read_marks_all,
};
use crate::cost::{charge, marks_size};
use crate::read::{self, Leaf, LeafKind, block_units, inline_text, text_nodes};
use crate::tree::{Attrs, Element, Marks, Node, Run, Text, merge_runs, width};
use crate::vocab::{self, MARK_ORDER};
use crate::xml::{is_forbidden, spell, without_forbidden};
use crate::{MAX_EDITS, WALK_DEPTH};

/// The child indexes of a node, from the value's top down, as Yjs counts
/// an element's children (a text is one child).
pub type Path = Vec<usize>;

/// Marks set (`Some`) or removed (`None`) by key.
pub type MarkChanges = BTreeMap<String, Option<Value>>;

/// One change of a stored value, addressed as Yrs addresses nodes.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase")]
pub enum Edit {
    /// Inserts nodes among the children of the element at `parent` (the
    /// value's top when empty), before child `index`.
    InsertNodes {
        parent: Path,
        index: usize,
        nodes: Vec<Node>,
    },
    /// Removes `count` children of the element at `parent` from `index`.
    RemoveNodes {
        parent: Path,
        index: usize,
        count: usize,
    },
    /// Inserts characters with marks into the text at `text`, at byte `at`.
    InsertText {
        text: Path,
        at: usize,
        insert: String,
        marks: Marks,
    },
    /// Removes `len` bytes of the text at `text` from byte `at`.
    DeleteText { text: Path, at: usize, len: usize },
    /// Sets and removes marks on `len` bytes of the text at `text` from
    /// byte `at`.
    Format {
        text: Path,
        at: usize,
        len: usize,
        marks: MarkChanges,
    },
    /// Sets an attribute of the element at `node`.
    SetAttr {
        node: Path,
        name: String,
        value: Value,
    },
    /// Removes an attribute of the element at `node`.
    RemoveAttr { node: Path, name: String },
}

/// A change in flat positions: a path of flat positions to an element,
/// and a place among its children where a text counts its bytes and an
/// element one.
#[derive(Clone, Debug)]
enum Flat {
    Insert {
        parent: Path,
        at: usize,
        nodes: Vec<Node>,
    },
    Delete {
        parent: Path,
        at: usize,
        len: usize,
    },
    Format {
        parent: Path,
        at: usize,
        len: usize,
        marks: MarkChanges,
    },
    SetAttr {
        node: Path,
        name: String,
        value: Value,
    },
    RemoveAttr {
        node: Path,
        name: String,
    },
}

/// An edit does not fit the tree it is performed on.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ApplyError {
    /// No node of the kind the edit needs lies at a path.
    NoSuchNode,
    /// An index lies past the end of an element's children, or an offset
    /// past the end of a text or inside a character.
    OutOfRange,
}

/// The characters of a text, each with the run it lies in.
fn characters(text: &Text) -> impl Iterator<Item = (&Run, char)> {
    text.runs
        .iter()
        .flat_map(|run| run.text.chars().map(move |c| (run, c)))
}

/// The edits that make a stored value read as `new` (FR-COLLAB-048): `new`
/// as the format holds it ([`conform`]), and only what differs. Blocks are
/// aligned by a shortest edit script capped at [`MAX_EDITS`]; paired blocks
/// of one name get the attributes that differ, a paired text block is
/// diffed by characters, a container recursively; a block of another name
/// is replaced. An element the format does not list is matched by its text
/// and kept (FR-COLLAB-050).
pub fn diff_rich(old: &[Node], new: &[Node]) -> Result<Vec<Edit>, ApplyError> {
    let new = conform(new);
    let mut edits = Vec::new();
    diff_blocks(old, &new, &[], false, 0, &mut edits);
    addressed(old, edits)
}

/// The edits that make a stored value's plain text `new` (FR-COLLAB-049):
/// only the changed range is edited. Characters outside it keep their
/// marks and elements; inserted characters take the marks of the character
/// before them; a line break inserted in a block is a `br`; a range across
/// a block boundary removes the blocks it covers and joins the rest into
/// the first; a range that changes what a `mention` or a `ref` shows
/// removes it whole and stores the new characters as text (FR-COLLAB-060).
pub fn diff_plain(old: &[Node], new: &str) -> Result<Vec<Edit>, ApplyError> {
    addressed(old, plain_edits(old, &without_forbidden(new)))
}

fn plain_edits(old: &[Node], new: &str) -> Vec<Flat> {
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

/// How long the common start and end of two sequences are; together never
/// longer than the shorter one.
fn common_ends<A, B>(old: &[A], new: &[B], same: impl Fn(&A, &B) -> bool) -> (usize, usize) {
    let shorter = old.len().min(new.len());
    let same = |a: &A, b: &B| {
        charge(1);
        same(a, b)
    };
    let prefix = old.iter().zip(new).take_while(|(a, b)| same(a, b)).count();
    let suffix = old
        .iter()
        .rev()
        .zip(new.iter().rev())
        .take(shorter - prefix)
        .take_while(|(a, b)| same(a, b))
        .count();
    (prefix, suffix)
}

/// The leaf a position of the joined text lies in, and its offset there.
fn locate(starts: &[usize], at: usize) -> (usize, usize) {
    let index = starts
        .partition_point(|start| *start <= at)
        .saturating_sub(1);
    let start = starts.get(index).copied().unwrap_or(0);
    (index, at.saturating_sub(start))
}

fn child_path(parent: &[usize], at: usize) -> Path {
    let mut path = parent.to_vec();
    path.push(at);
    path
}

fn chars_between(chars: &[char], from: usize, to: usize) -> String {
    chars.get(from..to).unwrap_or(&[]).iter().collect()
}

// ---------------------------------------------------------------------------
// The shortest edit script.

/// [`align`] over bytes, for the test that it keeps a longest common
/// subsequence. Not an API.
#[doc(hidden)]
pub fn align_bytes(old: &[u8], new: &[u8], cap: usize) -> (Vec<(usize, usize)>, bool) {
    align(old, new, cap)
}

/// The pairs `(old, new)` a shortest edit script keeps, and whether the
/// script passed `cap` edits; then only the common start and end are kept.
fn align<T: PartialEq>(old: &[T], new: &[T], cap: usize) -> (Vec<(usize, usize)>, bool) {
    let (prefix, suffix) = common_ends(old, new, |a, b| a == b);
    let old_middle = old.get(prefix..old.len() - suffix).unwrap_or(&[]);
    let new_middle = new.get(prefix..new.len() - suffix).unwrap_or(&[]);
    let mut pairs: Vec<(usize, usize)> = (0..prefix).map(|index| (index, index)).collect();
    let middle = myers(old_middle, new_middle, cap);
    let capped = middle.is_none();
    for (a, b) in middle.unwrap_or_default() {
        pairs.push((a + prefix, b + prefix));
    }
    let old_end = old.len() - suffix;
    let new_end = new.len() - suffix;
    pairs.extend((0..suffix).map(|index| (old_end + index, new_end + index)));
    (pairs, capped)
}

/// Myers' O(ND) shortest edit script: the matched pairs, or `None` when it
/// needs more than `cap` edits. Memory is O(D²) for the trace.
fn myers<T: PartialEq>(old: &[T], new: &[T], cap: usize) -> Option<Vec<(usize, usize)>> {
    let old_len = isize::try_from(old.len()).ok()?;
    let new_len = isize::try_from(new.len()).ok()?;
    let most = isize::try_from((old.len() + new.len()).min(cap)).ok()?;
    let offset = most + 1;
    let slot = |diagonal: isize| usize::try_from(diagonal + offset).unwrap_or(0);
    let mut frontier = vec![0isize; usize::try_from(2 * most + 3).ok()?];
    let mut trace: Vec<Vec<isize>> = Vec::new();
    for edits in 0..=most {
        let window = frontier
            .get(slot(-edits - 1)..=slot(edits + 1))
            .map_or_else(Vec::new, <[isize]>::to_vec);
        trace.push(window);
        let mut diagonal = -edits;
        while diagonal <= edits {
            let left = frontier.get(slot(diagonal - 1)).copied().unwrap_or(0);
            let right = frontier.get(slot(diagonal + 1)).copied().unwrap_or(0);
            let down = diagonal == -edits || (diagonal != edits && left < right);
            let mut x = if down { right } else { left + 1 };
            let mut y = x - diagonal;
            while x < old_len
                && y < new_len
                && y >= 0
                && old.get(usize::try_from(x).ok()?) == new.get(usize::try_from(y).ok()?)
            {
                charge(1);
                x += 1;
                y += 1;
            }
            charge(1);
            if let Some(cell) = frontier.get_mut(slot(diagonal)) {
                *cell = x;
            }
            if x >= old_len && y >= new_len {
                return Some(backtrack(&trace, old_len, new_len));
            }
            diagonal += 2;
        }
    }
    None
}

fn backtrack(trace: &[Vec<isize>], old_len: isize, new_len: isize) -> Vec<(usize, usize)> {
    let mut pairs = Vec::new();
    let mut x = old_len;
    let mut y = new_len;
    for (edits, window) in trace.iter().enumerate().rev() {
        let Ok(edits) = isize::try_from(edits) else {
            break;
        };
        let at = |diagonal: isize| {
            usize::try_from(diagonal + edits + 1)
                .ok()
                .and_then(|index| window.get(index))
                .copied()
                .unwrap_or(0)
        };
        let diagonal = x - y;
        let previous =
            if diagonal == -edits || (diagonal != edits && at(diagonal - 1) < at(diagonal + 1)) {
                diagonal + 1
            } else {
                diagonal - 1
            };
        let previous_x = at(previous);
        let previous_y = previous_x - previous;
        while x > previous_x && y > previous_y {
            x -= 1;
            y -= 1;
            if let (Ok(a), Ok(b)) = (usize::try_from(x), usize::try_from(y)) {
                pairs.push((a, b));
            }
        }
        if edits == 0 {
            break;
        }
        x = previous_x;
        y = previous_y;
    }
    pairs.reverse();
    pairs
}

// ---------------------------------------------------------------------------
// Rich text over rich text.

fn diff_blocks(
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

/// An element the format does not list: it is never removed by a diff
/// (FR-COLLAB-050).
fn is_unknown(node: &Node) -> bool {
    node.name().is_some_and(|name| vocab::spec(name).is_none())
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
        && vocab::spec(&old.name).is_none()
        && !vocab::is_inline(&old.name)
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
    let unknown = vocab::spec(&element.name).is_none() && !vocab::is_inline(&element.name);
    if !unknown || !read::only_clean_runs(&element.children) {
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

#[derive(Clone, PartialEq, Eq)]
enum Content {
    Char(char),
    Atom(String),
}

/// A position of a stored text block, as it reads.
struct OldUnit<'a> {
    pos: usize,
    /// The bytes it takes: among the block's children for a character of
    /// the block's own runs, inside its owner for a character of an
    /// element the format does not list; an atom takes one.
    size: usize,
    content: Content,
    /// The marks of a character of a run of the block itself.
    marks: Option<&'a Marks>,
    /// The element the format does not list this character is the text of.
    owner: Option<usize>,
}

/// An element the format does not list, read as its text.
struct Owner {
    pos: usize,
    first: usize,
    end: usize,
    /// It holds only runs, so its text is edited inside it.
    editable: bool,
}

struct NewUnit<'a> {
    content: Content,
    marks: Option<&'a Marks>,
    node: &'a Node,
}

fn diff_inline(
    old: &[Node],
    new: &[Node],
    path: &[usize],
    pre: bool,
    depth: usize,
    edits: &mut Vec<Flat>,
) {
    let mut units: Vec<OldUnit<'_>> = Vec::new();
    let mut owners: Vec<Owner> = Vec::new();
    let mut pos = 0;
    for node in old {
        match node {
            Node::Text(text) => {
                for (run, c) in characters(text) {
                    // A character readers leave out is no unit: it stays
                    // unless the change around it removes it.
                    if !is_forbidden(c) {
                        units.push(OldUnit {
                            pos,
                            size: c.len_utf8(),
                            content: Content::Char(c),
                            marks: Some(&run.marks),
                            owner: None,
                        });
                    }
                    pos += c.len_utf8();
                }
            }
            Node::Element(element) => {
                let read = if pre {
                    let mut text = String::new();
                    inline_text(std::slice::from_ref(node), depth, &mut text);
                    text_nodes(&text, &Marks::new(), true)
                } else {
                    conform_inline(std::slice::from_ref(node), depth)
                };
                if let (false, [atom @ Node::Element(_)]) = (pre, read.as_slice()) {
                    units.push(OldUnit {
                        pos,
                        size: 1,
                        content: Content::Atom(spell(std::slice::from_ref(atom))),
                        marks: None,
                        owner: None,
                    });
                } else {
                    let first = units.len();
                    for part in &read {
                        match part {
                            Node::Text(text) => {
                                for (_, c) in characters(text) {
                                    units.push(OldUnit {
                                        pos,
                                        size: c.len_utf8(),
                                        content: Content::Char(c),
                                        marks: None,
                                        owner: Some(owners.len()),
                                    });
                                }
                            }
                            Node::Element(_) => units.push(OldUnit {
                                pos,
                                size: 1,
                                content: Content::Atom(spell(std::slice::from_ref(part))),
                                marks: None,
                                owner: Some(owners.len()),
                            }),
                        }
                    }
                    if units.len() > first {
                        owners.push(Owner {
                            pos,
                            first,
                            end: units.len(),
                            editable: !vocab::is_inline(&element.name)
                                && read::only_clean_runs(&element.children),
                        });
                    }
                }
                pos += 1;
            }
        }
    }
    let total = pos;
    let mut fresh: Vec<NewUnit<'_>> = Vec::new();
    for node in new {
        match node {
            Node::Text(text) => {
                for (run, c) in characters(text) {
                    fresh.push(NewUnit {
                        content: Content::Char(c),
                        marks: Some(&run.marks),
                        node,
                    });
                }
            }
            Node::Element(_) => fresh.push(NewUnit {
                content: Content::Atom(spell(std::slice::from_ref(node))),
                marks: None,
                node,
            }),
        }
    }
    charge(units.len() + fresh.len());
    // A character of an element the format does not list reads without
    // marks, so it matches only a character without marks.
    let (prefix, suffix) = common_ends(&units, &fresh, |a, b| {
        a.content == b.content && (a.owner.is_none() || b.marks.is_none_or(Marks::is_empty))
    });
    let mut old_from = prefix;
    let mut old_to = units.len() - suffix;
    let mut new_from = prefix;
    let mut new_to = fresh.len() - suffix;
    let owner_of = |index: usize| units.get(index).and_then(|unit| unit.owner);
    let strictly_inside = old_from > 0
        && owner_of(old_from).is_some()
        && owner_of(old_from) == owner_of(old_from - 1);
    let mut middle = Vec::new();
    if old_from < old_to || new_from < new_to {
        let touched = if old_from < old_to {
            owner_of(old_from)
                .filter(|owner| (old_from..old_to).all(|index| owner_of(index) == Some(*owner)))
        } else if strictly_inside {
            owner_of(old_from)
        } else {
            None
        };
        let inside = touched.and_then(|owner| owners.get(owner)).filter(|owner| {
            owner.editable
                && fresh
                    .get(new_from..new_to)
                    .unwrap_or(&[])
                    .iter()
                    .all(|unit| {
                        matches!(unit.content, Content::Char(c) if c != '\n')
                            && unit.marks.is_none_or(Marks::is_empty)
                    })
        });
        if let Some(owner) = inside {
            let inner = child_path(path, owner.pos);
            let bytes = |from: usize, to: usize| -> usize {
                units
                    .get(from..to)
                    .unwrap_or(&[])
                    .iter()
                    .map(|unit| unit.size)
                    .sum()
            };
            let at = bytes(owner.first, old_from);
            if old_to > old_from {
                middle.push(Flat::Delete {
                    parent: inner.clone(),
                    at,
                    len: bytes(old_from, old_to),
                });
            }
            let nodes = runs(fresh.get(new_from..new_to).unwrap_or(&[]));
            if !nodes.is_empty() {
                middle.push(Flat::Insert {
                    parent: inner,
                    at,
                    nodes,
                });
            }
        } else {
            let (mut start, mut end) = (old_from, old_to);
            if old_from < old_to {
                if let Some(owner) = owner_of(old_from).and_then(|owner| owners.get(owner)) {
                    start = owner.first;
                }
                if let Some(owner) = owner_of(old_to - 1).and_then(|owner| owners.get(owner)) {
                    end = owner.end;
                }
            } else if strictly_inside
                && let Some(owner) = owner_of(old_from).and_then(|owner| owners.get(owner))
            {
                start = owner.first;
                end = owner.end;
            }
            new_from -= old_from - start;
            new_to += end - old_to;
            old_from = start;
            old_to = end;
            let at = units.get(old_from).map_or(total, |unit| unit.pos);
            let until = if old_to > old_from {
                units.get(old_to - 1).map_or(at, |unit| {
                    unit.pos + if unit.owner.is_some() { 1 } else { unit.size }
                })
            } else {
                at
            };
            if until > at {
                middle.push(Flat::Delete {
                    parent: path.to_vec(),
                    at,
                    len: until - at,
                });
            }
            let nodes = runs(fresh.get(new_from..new_to).unwrap_or(&[]));
            if !nodes.is_empty() {
                middle.push(Flat::Insert {
                    parent: path.to_vec(),
                    at,
                    nodes,
                });
            }
        }
    }
    let kept_before = units.iter().zip(&fresh).take(old_from);
    let kept_after = units.iter().skip(old_to).zip(fresh.iter().skip(new_to));
    edits.extend(formats(kept_after, path));
    edits.extend(middle);
    edits.extend(formats(kept_before, path));
}

/// New units as nodes: runs of characters with equal marks, and elements.
/// Characters of one source run share its marks, so marks are compared and
/// copied once per run, not once per character.
fn runs(units: &[NewUnit<'_>]) -> Vec<Node> {
    let mut nodes: Vec<Node> = Vec::new();
    let mut source: Option<&Marks> = None;
    for unit in units {
        charge(1);
        let (Content::Char(c), Some(marks)) = (&unit.content, unit.marks) else {
            nodes.push(unit.node.clone());
            source = None;
            continue;
        };
        if let Some(Node::Text(last)) = nodes.last_mut() {
            let same_source = source.is_some_and(|source| std::ptr::eq(source, marks));
            match last.runs.last_mut() {
                Some(run)
                    if same_source || {
                        charge(marks_size(marks));
                        run.marks == *marks
                    } =>
                {
                    run.text.push(*c);
                }
                _ => {
                    charge(marks_size(marks));
                    last.runs.push(Run {
                        text: c.to_string(),
                        marks: marks.clone(),
                    });
                }
            }
            source = Some(marks);
            continue;
        }
        charge(marks_size(marks));
        nodes.push(Node::marked(c.to_string(), marks.clone()));
        source = Some(marks);
    }
    nodes
}

/// The formatting that makes kept characters carry the new marks: one
/// edit per run of positions with the same change. The change is worked
/// out once per span of characters that share their stored and their new
/// marks.
fn formats<'o, 'n>(
    pairs: impl Iterator<Item = (&'o OldUnit<'o>, &'n NewUnit<'n>)>,
    path: &[usize],
) -> Vec<Flat> {
    let mut spans: Vec<(&Marks, &Marks, usize, usize)> = Vec::new();
    for (old, new) in pairs {
        charge(1);
        let (Some(stored), Some(wanted), None) = (old.marks, new.marks, old.owner) else {
            continue;
        };
        if let Some((last_stored, last_wanted, at, len)) = spans.last_mut()
            && std::ptr::eq(*last_stored, stored)
            && std::ptr::eq(*last_wanted, wanted)
            && *at + *len == old.pos
        {
            *len += old.size;
            continue;
        }
        spans.push((stored, wanted, old.pos, old.size));
    }
    let mut out: Vec<Flat> = Vec::new();
    // How a stored run's marks read, once per run however many spans it
    // meets.
    let mut read: Option<(&Marks, StoredMarks)> = None;
    for (stored, wanted, at, len) in spans {
        if !read
            .as_ref()
            .is_some_and(|(last, _)| std::ptr::eq(*last, stored))
        {
            read = Some((stored, StoredMarks::new(stored)));
        }
        let Some((_, reading)) = &read else {
            continue;
        };
        let changes = mark_changes(reading, wanted);
        if changes.is_empty() {
            continue;
        }
        if let Some(Flat::Format {
            at: last_at,
            len: last_len,
            marks,
            ..
        }) = out.last_mut()
            && *last_at + *last_len == at
            && *marks == changes
        {
            *last_len += len;
            continue;
        }
        out.push(Flat::Format {
            parent: path.to_vec(),
            at,
            len,
            marks: changes,
        });
    }
    out.reverse();
    out
}

/// How a stored run's marks read: every mark of the format they hold with
/// a value of the right type (what shows once a `code` among them is
/// gone), and the stored keys of each mark, suffixed ones included.
struct StoredMarks {
    read: Marks,
    keys: BTreeMap<&'static str, Vec<String>>,
}

impl StoredMarks {
    fn new(stored: &Marks) -> Self {
        let mut keys: BTreeMap<&'static str, Vec<String>> = BTreeMap::new();
        for key in stored.keys() {
            if let Some(mark) = vocab::mark_base(key) {
                keys.entry(mark).or_default().push(key.clone());
            }
        }
        Self {
            read: read_marks_all(stored),
            keys,
        }
    }
}

/// What to set and remove so stored marks read as `wanted`; a key the
/// format does not list is left as it is. With `code` wanted, it is set
/// and the marks that showed until then are removed; otherwise
/// each mark is set or removed (every stored key that reads as it, and a
/// `code` that hid it) so what then shows is what is wanted. Nothing
/// changes when it already reads so. The stored marks are read once, by
/// [`StoredMarks`], however many spans they meet.
fn mark_changes(stored: &StoredMarks, wanted: &Marks) -> MarkChanges {
    charge(MARK_ORDER.len());
    let mut changes = MarkChanges::new();
    if let Some(code) = wanted.get("code") {
        // Only `code` shows: set it, and remove the marks that showed until
        // now (the ones a stored `code` already hid stay as stored).
        if stored.read.get("code") == Some(code) {
            return changes;
        }
        let hidden = stored.read.contains_key("code");
        for mark in MARK_ORDER {
            if mark != "code" && !hidden && stored.read.contains_key(mark) {
                for key in stored.keys.get(mark).into_iter().flatten() {
                    changes.insert(key.clone(), None);
                }
            }
        }
        changes.insert("code".to_owned(), Some(code.clone()));
        return changes;
    }
    for mark in MARK_ORDER {
        match (stored.read.get(mark), wanted.get(mark)) {
            (now, then) if now == then => {}
            (_, Some(value)) => {
                charge(crate::cost::value_size(value));
                changes.insert(mark.to_owned(), Some(value.clone()));
            }
            (Some(_), None) => {
                for key in stored.keys.get(mark).into_iter().flatten() {
                    changes.insert(key.clone(), None);
                }
            }
            (None, None) => {}
        }
    }
    changes
}

// ---------------------------------------------------------------------------
// Plain text over rich text.

/// A position of a text block, and the characters of the plain text it
/// reads as.
struct PlainUnit<'a> {
    pos: usize,
    /// The marks of a character of the block's own runs.
    marks: Option<&'a Marks>,
    /// The bytes it takes among the block's children.
    size: usize,
    from: usize,
    len: usize,
    kind: PlainKind,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum PlainKind {
    Char,
    Atom,
    /// An element the format does not list that holds only runs.
    Inside {
        child: usize,
    },
}

impl PlainUnit<'_> {
    fn to(&self) -> usize {
        self.from + self.len
    }

    /// Whether changing `[from, to)` of the plain text changes what this
    /// unit shows.
    fn overlaps(&self, from: usize, to: usize) -> bool {
        if self.len == 0 {
            from < self.from && self.from < to
        } else if from == to {
            self.from < from && from < self.to()
        } else {
            from < self.to() && self.from < to
        }
    }
}

fn plain_units(element: &Element) -> Vec<PlainUnit<'_>> {
    let mut units = Vec::new();
    let (mut pos, mut from) = (0, 0);
    for (child, node) in element.children.iter().enumerate() {
        match node {
            Node::Text(text) => {
                for (run, c) in characters(text) {
                    if !is_forbidden(c) {
                        units.push(PlainUnit {
                            pos,
                            marks: Some(&run.marks),
                            size: c.len_utf8(),
                            from,
                            len: 1,
                            kind: PlainKind::Char,
                        });
                        from += 1;
                    }
                    pos += c.len_utf8();
                }
            }
            Node::Element(inner) => {
                let mut text = String::new();
                inline_text(std::slice::from_ref(node), 1, &mut text);
                let len = text.chars().count();
                let only_runs =
                    !vocab::is_inline(&inner.name) && read::only_clean_runs(&inner.children);
                units.push(PlainUnit {
                    pos,
                    marks: None,
                    size: 1,
                    from,
                    len,
                    kind: if only_runs {
                        PlainKind::Inside { child }
                    } else {
                        PlainKind::Atom
                    },
                });
                pos += 1;
                from += len;
            }
        }
    }
    units
}

/// The marks a character inserted after unit `index - 1` takes.
fn marks_before(units: &[PlainUnit<'_>], index: usize) -> Marks {
    index
        .checked_sub(1)
        .and_then(|index| units.get(index))
        .and_then(|unit| unit.marks)
        .map_or_else(Marks::new, conform_marks)
}

/// The byte offset of character `chars` of a text.
fn byte_at(text: &str, chars: usize) -> usize {
    text.char_indices()
        .nth(chars)
        .map_or(text.len(), |(byte, _)| byte)
}

/// The marks of the character before byte `at` of runs.
fn marks_in_runs(children: &[Node], at: usize) -> Marks {
    let mut seen = 0;
    for node in children {
        if let Node::Text(text) = node {
            for run in &text.runs {
                seen += run.text.len();
                if at > 0 && seen >= at {
                    return conform_marks(&run.marks);
                }
            }
        }
    }
    Marks::new()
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

// ---------------------------------------------------------------------------
// Edits as Yrs addresses nodes.

/// Translates flat changes, in order, into edits addressed as Yrs
/// addresses nodes, performing each on a copy of the tree so the next is
/// read against what the earlier ones left. A parent's place and spans are
/// read once and kept while nothing changes them, and formatting is
/// performed a text at a time, so the work is linear in the changes and
/// what they touch. A change that does not fit the tree is an error, never
/// left out.
fn addressed(old: &[Node], flat: Vec<Flat>) -> Result<Vec<Edit>, ApplyError> {
    let mut tree = old.to_vec();
    let mut locator = Locator::default();
    let mut out = Vec::new();
    let mut pending = 0;
    for change in flat {
        if let Flat::Format { .. } = change {
            out.extend(translate(&tree, &mut locator, change)?);
            continue;
        }
        apply(&mut tree, out.get(pending..).unwrap_or(&[]))?;
        let touched = match &change {
            Flat::Insert { parent, at, .. } | Flat::Delete { parent, at, .. } => {
                Some((parent.clone(), *at))
            }
            _ => None,
        };
        let edits = translate(&tree, &mut locator, change)?;
        apply(&mut tree, &edits)?;
        if let Some((parent, at)) = touched {
            locator.invalidate(&parent, at);
        }
        out.extend(edits);
        pending = out.len();
    }
    Ok(out)
}

/// The index of the element at flat position `pos` among nodes.
fn element_index(children: &[Node], pos: usize) -> Option<usize> {
    let mut at = 0;
    for (index, node) in children.iter().enumerate() {
        if at == pos && matches!(node, Node::Element(_)) {
            return Some(index);
        }
        at += node.width();
        if at > pos {
            break;
        }
    }
    None
}

/// The child indexes of the element at a flat path, and its children.
fn locate_flat<'a>(nodes: &'a [Node], flat: &[usize]) -> Option<(Path, &'a [Node])> {
    let mut path = Vec::with_capacity(flat.len());
    let mut current = nodes;
    for &pos in flat {
        let index = element_index(current, pos)?;
        path.push(index);
        current = &current.get(index)?.as_element()?.children;
    }
    Some((path, current))
}

/// How many flat positions the children of the element at `path` take.
fn children_width(nodes: &[Node], path: &[usize]) -> usize {
    locate_flat(nodes, path).map_or(0, |(_, children)| width(children))
}

/// The children of the element at a path of child indexes.
fn children_at<'a>(nodes: &'a [Node], path: &[usize]) -> Option<&'a [Node]> {
    let mut current = nodes;
    for &index in path {
        current = &current.get(index)?.as_element()?.children;
    }
    Some(current)
}

/// A parent's child indexes and the flat positions its first children
/// span (as many as lookups have needed).
struct Located {
    path: Path,
    spans: Vec<(usize, usize)>,
}

/// Where flat parents lie and what their children span, read as far as a
/// change needs and kept while no change touches it. Changes come right to
/// left, so after a change at a position the spans before it still hold.
#[derive(Default)]
struct Locator {
    known: BTreeMap<Path, Located>,
}

impl Locator {
    /// The parent at a flat path, its spans read through every child that
    /// starts at or before `upto`.
    fn ensure(&mut self, tree: &[Node], flat: &[usize], upto: usize) -> Option<&Located> {
        if !self.known.contains_key(flat) {
            let path = match flat.split_last() {
                None => Vec::new(),
                Some((&pos, parent)) => {
                    let up = self.ensure(tree, parent, pos)?;
                    let mut path = up.path.clone();
                    path.push(element_at(children_at(tree, &up.path)?, &up.spans, pos)?);
                    path
                }
            };
            self.known.insert(
                flat.to_vec(),
                Located {
                    path,
                    spans: Vec::new(),
                },
            );
        }
        let located = self.known.get_mut(flat)?;
        let children = children_at(tree, &located.path)?;
        loop {
            let next = located.spans.last().map_or(0, |(_, stop)| *stop);
            let Some(node) = children.get(located.spans.len()) else {
                break;
            };
            if next > upto {
                break;
            }
            charge(1);
            located.spans.push((next, next + node.width()));
        }
        self.known.get(flat)
    }

    /// Forgets what a change at position `at` of a parent may have moved:
    /// the spans of its children from the one that ends at `at` on, and
    /// the parents below it at or after `at`.
    fn invalidate(&mut self, flat: &[usize], at: usize) {
        if let Some(located) = self.known.get_mut(flat) {
            let keep = located.spans.partition_point(|(_, stop)| *stop < at);
            located.spans.truncate(keep);
        }
        let stale: Vec<Path> = self
            .known
            .range(flat.to_vec()..)
            .take_while(|(key, _)| key.starts_with(flat))
            .filter(|(key, _)| key.get(flat.len()).is_some_and(|pos| *pos >= at))
            .map(|(key, _)| key.clone())
            .collect();
        for key in stale {
            self.known.remove(&key);
        }
    }
}

/// The child indexes of the element at a flat path.
fn element_path(tree: &[Node], locator: &mut Locator, flat: &[usize]) -> Option<Path> {
    let (&pos, parent) = flat.split_last()?;
    let up = locator.ensure(tree, parent, pos)?;
    let index = element_at(children_at(tree, &up.path)?, &up.spans, pos)?;
    let mut path = up.path.clone();
    path.push(index);
    Some(path)
}

/// The index of the element at flat position `pos`, by binary search.
fn element_at(children: &[Node], spans: &[(usize, usize)], pos: usize) -> Option<usize> {
    let from = spans.partition_point(|(start, _)| *start < pos);
    (from..children.len())
        .take_while(|index| spans.get(*index).is_some_and(|(start, _)| *start == pos))
        .find(|index| matches!(children.get(*index), Some(Node::Element(_))))
}

/// The children of `spans` that overlap `[at, end)`, and those of no width
/// at its start.
fn overlapping(spans: &[(usize, usize)], at: usize, end: usize) -> std::ops::Range<usize> {
    let first = spans.partition_point(|(_, stop)| *stop < at);
    let last = spans.partition_point(|(start, _)| *start < end);
    first..last.max(first)
}

fn translate(tree: &[Node], locator: &mut Locator, change: Flat) -> Result<Vec<Edit>, ApplyError> {
    let missing = ApplyError::NoSuchNode;
    Ok(match change {
        Flat::SetAttr { node, name, value } => vec![Edit::SetAttr {
            node: element_path(tree, locator, &node).ok_or(missing)?,
            name,
            value,
        }],
        Flat::RemoveAttr { node, name } => vec![Edit::RemoveAttr {
            node: element_path(tree, locator, &node).ok_or(missing)?,
            name,
        }],
        Flat::Delete { parent, at, len } => {
            let located = locator.ensure(tree, &parent, at + len).ok_or(missing)?;
            let children = children_at(tree, &located.path).ok_or(missing)?;
            let path = &located.path;
            let end = at + len;
            let mut edits = Vec::new();
            // From the last child back, so earlier indexes hold.
            let mut whole: Option<(usize, usize)> = None;
            for index in overlapping(&located.spans, at, end).rev() {
                let &(start, stop) = located.spans.get(index).ok_or(missing)?;
                let full = match children.get(index).ok_or(missing)? {
                    Node::Element(_) => at <= start && start < end,
                    Node::Text(_) if start == stop => at <= start && start < end,
                    Node::Text(_) => at <= start && stop <= end,
                };
                if full {
                    whole = Some(match whole {
                        Some((first, count)) if first == index + 1 => (index, count + 1),
                        Some((first, count)) => {
                            edits.push(remove(path, first, count));
                            (index, 1)
                        }
                        None => (index, 1),
                    });
                    continue;
                }
                let (from, to) = (at.max(start), end.min(stop));
                if from < to {
                    if let Some((first, count)) = whole.take() {
                        edits.push(remove(path, first, count));
                    }
                    edits.push(Edit::DeleteText {
                        text: child(path, index),
                        at: from - start,
                        len: to - from,
                    });
                }
            }
            if let Some((first, count)) = whole {
                edits.push(remove(path, first, count));
            }
            edits
        }
        Flat::Format {
            parent,
            at,
            len,
            marks,
        } => {
            let located = locator.ensure(tree, &parent, at + len).ok_or(missing)?;
            let children = children_at(tree, &located.path).ok_or(missing)?;
            let end = at + len;
            let mut edits = Vec::new();
            for index in overlapping(&located.spans, at, end) {
                let &(start, stop) = located.spans.get(index).ok_or(missing)?;
                let (from, to) = (at.max(start), end.min(stop));
                if from < to && matches!(children.get(index), Some(Node::Text(_))) {
                    edits.push(Edit::Format {
                        text: child(&located.path, index),
                        at: from - start,
                        len: to - from,
                        marks: marks.clone(),
                    });
                }
            }
            edits
        }
        Flat::Insert { parent, at, nodes } => {
            let located = locator.ensure(tree, &parent, at).ok_or(missing)?;
            let children = children_at(tree, &located.path).ok_or(missing)?;
            insert_at(&located.path, children, &located.spans, at, nodes)
        }
    })
}

fn child(parent: &[usize], index: usize) -> Path {
    let mut path = parent.to_vec();
    path.push(index);
    path
}

fn remove(parent: &[usize], index: usize, count: usize) -> Edit {
    Edit::RemoveNodes {
        parent: parent.to_vec(),
        index,
        count,
    }
}

fn insert_runs(edits: &mut Vec<Edit>, text: &Path, at: usize, runs: Vec<Run>) {
    let mut offset = at;
    for run in runs {
        if run.text.is_empty() {
            continue;
        }
        let size = run.text.len();
        edits.push(Edit::InsertText {
            text: text.clone(),
            at: offset,
            insert: run.text,
            marks: run.marks,
        });
        offset += size;
    }
}

/// The edits that insert nodes at flat position `at` among children, by
/// the rule of the module: characters join the text that ends there, else
/// the one that starts there, else make a text; an element inside a text
/// splits it.
fn insert_at(
    path: &Path,
    children: &[Node],
    spans: &[(usize, usize)],
    at: usize,
    nodes: Vec<Node>,
) -> Vec<Edit> {
    let mut nodes = nodes;
    merge_runs(&mut nodes);
    // The leading runs, the elements and what lies between them, and the
    // trailing runs.
    let mut middle: std::collections::VecDeque<Node> = nodes.into();
    let lead = match middle.front() {
        Some(Node::Text(_)) => match middle.pop_front() {
            Some(Node::Text(text)) => text.runs,
            _ => Vec::new(),
        },
        _ => Vec::new(),
    };
    let trail = match middle.back() {
        Some(Node::Text(_)) => match middle.pop_back() {
            Some(Node::Text(text)) => text.runs,
            _ => Vec::new(),
        },
        _ => Vec::new(),
    };
    let middle: Vec<Node> = middle.into();
    let mut edits = Vec::new();
    // Strictly inside a text: the last child that starts before `at`.
    let before_at = spans.partition_point(|(start, _)| *start < at);
    if let Some(index) = before_at.checked_sub(1)
        && let Some(&(start, stop)) = spans.get(index)
        && start < at
        && at < stop
        && matches!(children.get(index), Some(Node::Text(_)))
    {
        let text = child(path, index);
        let offset = at - start;
        let lead_len: usize = lead.iter().map(|run| run.text.len()).sum();
        if middle.is_empty() {
            let mut runs = lead;
            runs.extend(trail);
            insert_runs(&mut edits, &text, offset, runs);
            return edits;
        }
        insert_runs(&mut edits, &text, offset, lead);
        let kept = match children.get(index) {
            Some(Node::Text(old)) => slice_text(old, offset, stop - start),
            _ => Vec::new(),
        };
        if stop - start > offset {
            edits.push(Edit::DeleteText {
                text,
                at: offset + lead_len,
                len: stop - start - offset,
            });
        }
        let mut inserted = middle;
        let mut runs = trail;
        runs.extend(kept);
        if !runs.is_empty() {
            inserted.push(Node::Text(Text { runs }));
        }
        edits.push(Edit::InsertNodes {
            parent: path.clone(),
            index: index + 1,
            nodes: inserted,
        });
        return edits;
    }
    // At a boundary: the first child at or after `at`.
    let index = before_at;
    let before = index
        .checked_sub(1)
        .filter(|before| matches!(children.get(*before), Some(Node::Text(_))));
    let after = Some(index).filter(|after| matches!(children.get(*after), Some(Node::Text(_))));
    if middle.is_empty() {
        let mut runs = lead;
        runs.extend(trail);
        if let Some(before) = before {
            let end = spans.get(before).map_or(0, |(start, stop)| stop - start);
            insert_runs(&mut edits, &child(path, before), end, runs);
        } else if let Some(after) = after {
            insert_runs(&mut edits, &child(path, after), 0, runs);
        } else if !runs.is_empty() {
            edits.push(Edit::InsertNodes {
                parent: path.clone(),
                index,
                nodes: vec![Node::Text(Text { runs })],
            });
        }
        return edits;
    }
    let mut inserted = Vec::new();
    match after {
        Some(after) if !trail.is_empty() => insert_runs(&mut edits, &child(path, after), 0, trail),
        _ => {
            if !trail.is_empty() {
                inserted.push(Node::Text(Text { runs: trail }));
            }
        }
    }
    let mut leading = Vec::new();
    match before {
        Some(before) if !lead.is_empty() => {
            let end = spans.get(before).map_or(0, |(start, stop)| stop - start);
            insert_runs(&mut edits, &child(path, before), end, lead);
        }
        _ => {
            if !lead.is_empty() {
                leading.push(Node::Text(Text { runs: lead }));
            }
        }
    }
    leading.extend(middle);
    leading.extend(inserted);
    edits.push(Edit::InsertNodes {
        parent: path.clone(),
        index,
        nodes: leading,
    });
    edits
}

/// The runs of a text in bytes `[from, to)`.
fn slice_text(text: &Text, from: usize, to: usize) -> Vec<Run> {
    let mut runs = Vec::new();
    let mut offset = 0;
    for run in &text.runs {
        let (start, end) = (from.max(offset), to.min(offset + run.text.len()));
        if start < end {
            runs.push(Run {
                text: run
                    .text
                    .get(start - offset..end - offset)
                    .unwrap_or("")
                    .to_owned(),
                marks: run.marks.clone(),
            });
        }
        offset += run.text.len();
    }
    runs
}

// ---------------------------------------------------------------------------
// Performing edits.

/// Performs edits on a tree, in order. Runs are cut where an offset falls
/// inside one; adjacent runs and texts are left for [`crate::normalize`].
pub fn apply(nodes: &mut Vec<Node>, edits: &[Edit]) -> Result<(), ApplyError> {
    let mut index = 0;
    while let Some(edit) = edits.get(index) {
        // Formatting of one text, edit after edit, is done in one pass.
        if let Edit::Format { text, .. } = edit {
            let batch = edits
                .get(index..)
                .unwrap_or(&[])
                .iter()
                .take_while(
                    |next| matches!(next, Edit::Format { text: other, .. } if other == text),
                )
                .count();
            format_text(
                text_mut(nodes, text)?,
                edits.get(index..index + batch).unwrap_or(&[]),
            )?;
            index += batch.max(1);
            continue;
        }
        apply_one(nodes, edit)?;
        index += 1;
    }
    Ok(())
}

/// Performs Format edits of one text in one pass: every offset checked
/// first, so a refused batch changes nothing, the runs cut at every offset
/// in one sweep, and each edit's runs found by binary search.
fn format_text(text: &mut Text, formats: &[Edit]) -> Result<(), ApplyError> {
    let mut cuts = Vec::with_capacity(formats.len() * 2);
    for edit in formats {
        if let Edit::Format { at, len, .. } = edit {
            cuts.push(*at);
            cuts.push(at.checked_add(*len).ok_or(ApplyError::OutOfRange)?);
        }
    }
    cuts.sort_unstable();
    cuts.dedup();
    charge(text.runs.len() + cuts.len());
    // Check every cut: within the text, and not inside a character.
    let mut offset = 0;
    let mut next = cuts.iter().peekable();
    for run in &text.runs {
        let end = offset + run.text.len();
        while let Some(&&cut) = next.peek() {
            if cut > end {
                break;
            }
            if !run.text.is_char_boundary(cut - offset) {
                return Err(ApplyError::OutOfRange);
            }
            next.next();
        }
        offset = end;
    }
    if next.peek().is_some_and(|cut| **cut > offset) {
        return Err(ApplyError::OutOfRange);
    }
    // Cut the runs at every cut.
    let mut runs = Vec::with_capacity(text.runs.len() + cuts.len());
    let mut starts = Vec::with_capacity(runs.capacity());
    let mut offset = 0;
    let mut cut = cuts.iter().peekable();
    for mut run in std::mem::take(&mut text.runs) {
        let end = offset + run.text.len();
        while let Some(&&at) = cut.peek() {
            if at >= end {
                break;
            }
            cut.next();
            if at <= offset {
                continue;
            }
            let tail = Run {
                text: run.text.split_off(at - offset),
                marks: run.marks.clone(),
            };
            starts.push(offset);
            runs.push(run);
            run = tail;
            offset = at;
        }
        starts.push(offset);
        runs.push(run);
        offset = end;
    }
    for edit in formats {
        if let Edit::Format { at, len, marks, .. } = edit {
            let first = starts.partition_point(|start| start < at);
            let last = starts.partition_point(|start| *start < at + len);
            for run in runs.get_mut(first..last).unwrap_or(&mut []) {
                for (key, value) in marks {
                    match value {
                        Some(value) => run.marks.insert(key.clone(), value.clone()),
                        None => run.marks.remove(key),
                    };
                }
            }
        }
    }
    text.runs = runs;
    Ok(())
}

fn children_mut<'a>(
    nodes: &'a mut Vec<Node>,
    path: &[usize],
) -> Result<&'a mut Vec<Node>, ApplyError> {
    let mut current = nodes;
    for &index in path {
        current = match current.get_mut(index) {
            Some(Node::Element(element)) => &mut element.children,
            _ => return Err(ApplyError::NoSuchNode),
        };
    }
    Ok(current)
}

fn node_mut<'a>(nodes: &'a mut Vec<Node>, path: &[usize]) -> Result<&'a mut Node, ApplyError> {
    let (last, parent) = path.split_last().ok_or(ApplyError::NoSuchNode)?;
    children_mut(nodes, parent)?
        .get_mut(*last)
        .ok_or(ApplyError::NoSuchNode)
}

fn text_mut<'a>(nodes: &'a mut Vec<Node>, path: &[usize]) -> Result<&'a mut Text, ApplyError> {
    match node_mut(nodes, path)? {
        Node::Text(text) => Ok(text),
        Node::Element(_) => Err(ApplyError::NoSuchNode),
    }
}

fn element_mut<'a>(
    nodes: &'a mut Vec<Node>,
    path: &[usize],
) -> Result<&'a mut Element, ApplyError> {
    match node_mut(nodes, path)? {
        Node::Element(element) => Ok(element),
        Node::Text(_) => Err(ApplyError::NoSuchNode),
    }
}

/// Whether byte `at` is an offset of a text: at most its length, and not
/// inside a character.
fn is_offset(text: &Text, at: usize) -> bool {
    charge(text.runs.len());
    let mut offset = 0;
    for run in &text.runs {
        if at < offset + run.text.len() {
            return run.text.is_char_boundary(at - offset);
        }
        offset += run.text.len();
    }
    at == offset
}

/// A text and the end of `[at, at + len)` in it, both offsets checked
/// before anything is cut, so a refused edit changes nothing.
fn text_range<'a>(
    nodes: &'a mut Vec<Node>,
    path: &[usize],
    at: usize,
    len: usize,
) -> Result<(&'a mut Text, usize), ApplyError> {
    let text = text_mut(nodes, path)?;
    let end = at.checked_add(len).ok_or(ApplyError::OutOfRange)?;
    if is_offset(text, at) && is_offset(text, end) {
        Ok((text, end))
    } else {
        Err(ApplyError::OutOfRange)
    }
}

/// The index of the first run at byte `at` of a text, cutting the run that
/// spans it.
fn split_run(text: &mut Text, at: usize) -> Result<usize, ApplyError> {
    let mut offset = 0;
    let mut index = 0;
    while let Some(run) = text.runs.get_mut(index) {
        if offset == at {
            return Ok(index);
        }
        let size = run.text.len();
        if offset + size > at {
            let cut = at - offset;
            if !run.text.is_char_boundary(cut) {
                return Err(ApplyError::OutOfRange);
            }
            let tail = Run {
                text: run.text.split_off(cut),
                marks: run.marks.clone(),
            };
            text.runs.insert(index + 1, tail);
            return Ok(index + 1);
        }
        offset += size;
        index += 1;
    }
    if offset == at {
        Ok(text.runs.len())
    } else {
        Err(ApplyError::OutOfRange)
    }
}

fn apply_one(nodes: &mut Vec<Node>, edit: &Edit) -> Result<(), ApplyError> {
    charge(1);
    match edit {
        Edit::InsertNodes {
            parent,
            index,
            nodes: inserted,
        } => {
            let children = children_mut(nodes, parent)?;
            charge(children.len() + inserted.len());
            if *index > children.len() {
                return Err(ApplyError::OutOfRange);
            }
            children.splice(*index..*index, inserted.iter().cloned());
        }
        Edit::RemoveNodes {
            parent,
            index,
            count,
        } => {
            let children = children_mut(nodes, parent)?;
            charge(children.len());
            let end = index.checked_add(*count).ok_or(ApplyError::OutOfRange)?;
            if end > children.len() {
                return Err(ApplyError::OutOfRange);
            }
            children.drain(*index..end);
        }
        Edit::InsertText {
            text,
            at,
            insert,
            marks,
        } => {
            let (text, _) = text_range(nodes, text, *at, 0)?;
            let index = split_run(text, *at)?;
            text.runs.insert(
                index,
                Run {
                    text: insert.clone(),
                    marks: marks.clone(),
                },
            );
        }
        Edit::DeleteText { text, at, len } => {
            let (text, end) = text_range(nodes, text, *at, *len)?;
            let first = split_run(text, *at)?;
            let last = split_run(text, end)?;
            text.runs.drain(first..last);
        }
        Edit::Format {
            text,
            at,
            len,
            marks,
        } => {
            let (text, end) = text_range(nodes, text, *at, *len)?;
            let first = split_run(text, *at)?;
            let last = split_run(text, end)?;
            for run in text.runs.get_mut(first..last).unwrap_or(&mut []) {
                for (key, value) in marks {
                    match value {
                        Some(value) => run.marks.insert(key.clone(), value.clone()),
                        None => run.marks.remove(key),
                    };
                }
            }
        }
        Edit::SetAttr { node, name, value } => {
            element_mut(nodes, node)?
                .attrs
                .insert(name.clone(), value.clone());
        }
        Edit::RemoveAttr { node, name } => {
            element_mut(nodes, node)?.attrs.remove(name);
        }
    }
    Ok(())
}
