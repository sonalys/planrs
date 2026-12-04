//! Every write is diffed into minimal edits (DR-0068 (f)), and the edits
//! performed on a tree.
//!
//! An [`Edit`] addresses an element by a [`Path`] of positions from the
//! value's top, and a place among its children by position: a run counts
//! its UTF-8 bytes, the offset unit of the core's Yrs documents
//! (`OffsetKind::Bytes`), and an element counts one. The bridge to Yrs
//! finds the Yjs text a position lies in by walking the children; no
//! position falls inside a character.
//! The edits of one diff are performed in order; each one's positions hold
//! in the tree the edits before it left.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::canonical::{
    conform, conform_inline, conform_item_unit, conform_marks, conform_unit, known_attrs,
};
use crate::cost::{charge, marks_size};
use crate::read::{self, Leaf, LeafKind, block_units, inline_text, text_nodes};
use crate::tree::{Attrs, Element, Marks, Node, Text, merge_runs, width};
use crate::vocab::{self, MARK_ORDER};
use crate::xml::{is_forbidden, spell};
use crate::{MAX_EDITS, WALK_DEPTH};

/// The positions of an element, from the value's top down.
pub type Path = Vec<usize>;

/// Marks set (`Some`) or removed (`None`) by key.
pub type MarkChanges = BTreeMap<String, Option<Value>>;

/// One change of a stored value.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase")]
pub enum Edit {
    /// Inserts nodes among the children of `parent` at position `at`.
    Insert {
        parent: Path,
        at: usize,
        nodes: Vec<Node>,
    },
    /// Removes `len` positions of the children of `parent` from `at`.
    Delete { parent: Path, at: usize, len: usize },
    /// Sets and removes marks on the text in `len` positions of the
    /// children of `parent` from `at`; elements there are left as they are.
    Format {
        parent: Path,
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

/// An edit does not fit the tree it is performed on.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ApplyError {
    /// No element lies at a path.
    NoSuchElement,
    /// A position lies past the end of an element's children, or inside
    /// a character.
    OutOfRange,
}

/// The edits that make a stored value read as `new` (FR-COLLAB-048): `new`
/// as the format holds it ([`conform`]), and only what differs. Blocks are
/// aligned by a shortest edit script capped at [`MAX_EDITS`]; paired blocks
/// of one name get the attributes that differ, a paired text block is
/// diffed by characters, a container recursively; a block of another name
/// is replaced. An element the format does not list is matched by its text
/// and kept (FR-COLLAB-050).
pub fn diff_rich(old: &[Node], new: &[Node]) -> Vec<Edit> {
    let new = conform(new);
    let mut edits = Vec::new();
    diff_blocks(old, &new, &[], false, 0, &mut edits);
    edits
}

/// The edits that make a stored value's plain text `new` (FR-COLLAB-049):
/// only the changed range is edited. Characters outside it keep their
/// marks and elements; inserted characters take the marks of the character
/// before them; a line break inserted in a block is a `br`; a range across
/// a block boundary removes the blocks it covers and joins the rest into
/// the first; a range that changes what a `mention` or a `ref` shows
/// removes it whole and stores the new characters as text (FR-COLLAB-060).
pub fn diff_plain(old: &[Node], new: &str) -> Vec<Edit> {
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
        return vec![Edit::Insert {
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
    edits: &mut Vec<Edit>,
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
            edits.push(Edit::Delete {
                parent: parent.to_vec(),
                at: first.pos,
                len: last.pos + last.width - first.pos,
            });
        }
        if new_from + paired < new_to {
            edits.push(Edit::Insert {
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

fn pair(unit: &read::Unit<'_>, new: &Node, parent: &[usize], depth: usize, edits: &mut Vec<Edit>) {
    // An element the format does not list that holds only runs reads as a
    // paragraph of their text: a paragraph of plain text in its place is
    // written inside it, so it is never replaced (FR-COLLAB-050).
    if let (Some(old), Node::Element(new_element)) = (unit.element(), new)
        && let Some(text) = only_runs(old)
        && let Some(wanted) = plain_paragraph(new_element)
        && !wanted.is_empty()
        && !wanted.contains('\n')
    {
        edit_runs(&text, &wanted, &child_path(parent, unit.pos), edits);
        return;
    }
    let same = match (unit.element(), new) {
        (Some(old), Node::Element(new)) if old.name == new.name && depth < WALK_DEPTH => {
            Some((old, new))
        }
        _ => None,
    };
    let Some((old, new_element)) = same else {
        edits.push(Edit::Delete {
            parent: parent.to_vec(),
            at: unit.pos,
            len: unit.width,
        });
        edits.push(Edit::Insert {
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
                Some(value) => Edit::SetAttr {
                    node: path.clone(),
                    name: attr.name.to_owned(),
                    value: value.clone(),
                },
                None => Edit::RemoveAttr {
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
        match node {
            Node::Text(run) if run.marks.is_empty() => text.push_str(&run.text),
            _ => return None,
        }
    }
    Some(text)
}

/// Edits runs, whose text is `old`, so that it reads `new`: the common
/// start and end kept, the rest removed and inserted without marks.
fn edit_runs(old: &str, new: &str, path: &[usize], edits: &mut Vec<Edit>) {
    let old_chars: Vec<char> = old.chars().collect();
    let new_chars: Vec<char> = new.chars().collect();
    let (prefix, suffix) = common_ends(&old_chars, &new_chars, |a, b| a == b);
    let at = byte_at(old, prefix);
    let until = byte_at(old, old_chars.len() - suffix);
    if until > at {
        edits.push(Edit::Delete {
            parent: path.to_vec(),
            at,
            len: until - at,
        });
    }
    let inserted = chars_between(&new_chars, prefix, new_chars.len() - suffix);
    if !inserted.is_empty() {
        edits.push(Edit::Insert {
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
    edits: &mut Vec<Edit>,
) {
    let mut units: Vec<OldUnit<'_>> = Vec::new();
    let mut owners: Vec<Owner> = Vec::new();
    let mut pos = 0;
    for node in old {
        match node {
            Node::Text(text) => {
                for c in text.text.chars() {
                    // A character readers leave out is no unit: it stays
                    // unless the change around it removes it.
                    if !is_forbidden(c) {
                        units.push(OldUnit {
                            pos,
                            size: c.len_utf8(),
                            content: Content::Char(c),
                            marks: Some(&text.marks),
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
                                for c in text.text.chars() {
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
                for c in text.text.chars() {
                    fresh.push(NewUnit {
                        content: Content::Char(c),
                        marks: Some(&text.marks),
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
                middle.push(Edit::Delete {
                    parent: inner.clone(),
                    at,
                    len: bytes(old_from, old_to),
                });
            }
            let nodes = runs(fresh.get(new_from..new_to).unwrap_or(&[]));
            if !nodes.is_empty() {
                middle.push(Edit::Insert {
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
                middle.push(Edit::Delete {
                    parent: path.to_vec(),
                    at,
                    len: until - at,
                });
            }
            let nodes = runs(fresh.get(new_from..new_to).unwrap_or(&[]));
            if !nodes.is_empty() {
                middle.push(Edit::Insert {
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
            if same_source || {
                charge(marks_size(marks));
                last.marks == *marks
            } {
                last.text.push(*c);
                source = Some(marks);
                continue;
            }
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
) -> Vec<Edit> {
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
    let mut out: Vec<Edit> = Vec::new();
    for (stored, wanted, at, len) in spans {
        let changes = mark_changes(stored, wanted);
        if changes.is_empty() {
            continue;
        }
        if let Some(Edit::Format {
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
        out.push(Edit::Format {
            parent: path.to_vec(),
            at,
            len,
            marks: changes,
        });
    }
    out.reverse();
    out
}

/// What to set and remove so stored marks read as `wanted`; a key the
/// format does not list is left as it is. Removing one mark can show
/// another it hid (`code` hides every other, a suffixed key stands in for
/// its mark), so the changes are checked against what they leave until it
/// reads as wanted. Nothing changes when it already does.
fn mark_changes(stored: &Marks, wanted: &Marks) -> MarkChanges {
    charge(marks_size(stored) + marks_size(wanted));
    let mut changes = MarkChanges::new();
    let mut after = stored.clone();
    for _ in 0..=MARK_ORDER.len() {
        let read = conform_marks(&after);
        if &read == wanted {
            break;
        }
        for mark in MARK_ORDER {
            match (read.get(mark), wanted.get(mark)) {
                (now, then) if now == then => {}
                (_, Some(value)) => {
                    changes.insert(mark.to_owned(), Some(value.clone()));
                    after.insert(mark.to_owned(), value.clone());
                }
                (Some(_), None) => {
                    let keys: Vec<String> = after
                        .keys()
                        .filter(|key| vocab::mark_base(key) == Some(mark))
                        .cloned()
                        .collect();
                    for key in keys {
                        after.remove(&key);
                        changes.insert(key, None);
                    }
                }
                (None, None) => {}
            }
        }
    }
    changes
}

// ---------------------------------------------------------------------------
// Plain text over rich text.

/// A position of a text block, and the characters of the plain text it
/// reads as.
struct PlainUnit {
    pos: usize,
    /// The bytes it takes among the block's children.
    size: usize,
    from: usize,
    len: usize,
    kind: PlainKind,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum PlainKind {
    Char {
        child: usize,
    },
    Atom,
    /// An element the format does not list that holds only runs.
    Inside {
        child: usize,
    },
}

impl PlainUnit {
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

fn plain_units(element: &Element) -> Vec<PlainUnit> {
    let mut units = Vec::new();
    let (mut pos, mut from) = (0, 0);
    for (child, node) in element.children.iter().enumerate() {
        match node {
            Node::Text(text) => {
                for c in text.text.chars() {
                    if !is_forbidden(c) {
                        units.push(PlainUnit {
                            pos,
                            size: c.len_utf8(),
                            from,
                            len: 1,
                            kind: PlainKind::Char { child },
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
fn marks_before(element: &Element, units: &[PlainUnit], index: usize) -> Marks {
    let before = index.checked_sub(1).and_then(|index| units.get(index));
    match before.map(|unit| unit.kind) {
        Some(PlainKind::Char { child }) => match element.children.get(child) {
            Some(Node::Text(text)) => conform_marks(&text.marks),
            _ => Marks::new(),
        },
        _ => Marks::new(),
    }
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
            seen += text.text.len();
            if at > 0 && seen >= at {
                return conform_marks(&text.marks);
            }
        }
    }
    Marks::new()
}

fn edit_leaf(leaf: &Leaf<'_>, from: usize, to: usize, middle: &str) -> Vec<Edit> {
    let chars: Vec<char> = leaf.text.chars().collect();
    let text = format!(
        "{}{middle}{}",
        chars_between(&chars, 0, from),
        chars_between(&chars, to, chars.len())
    );
    // An element the format does not list is edited inside, unless the
    // change breaks a line or leaves it without text (it would read as no
    // line at all): then a paragraph takes its place.
    if matches!(leaf.kind, LeafKind::Runs) && !middle.contains('\n') && !text.is_empty() {
        let mut edits = Vec::new();
        edit_runs(
            &leaf.text,
            &text,
            &child_path(&leaf.parent, leaf.start),
            &mut edits,
        );
        return edits;
    }
    let LeafKind::Editable { element, pre } = leaf.kind else {
        return replace_opaque(leaf, &text, Vec::new());
    };
    let path = child_path(&leaf.parent, leaf.start);
    let units = plain_units(element);
    let touched: Vec<&PlainUnit> = units
        .iter()
        .filter(|unit| !matches!(unit.kind, PlainKind::Char { .. }) && unit.overlaps(from, to))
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
            edits.push(Edit::Delete {
                parent: inner.clone(),
                at,
                len: byte_at(&text, to - unit.from) - at,
            });
        }
        if !middle.is_empty() {
            let marks = marks_in_runs(&owner.children, at);
            edits.push(Edit::Insert {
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
        marks_before(element, &units, first)
    };
    let mut edits = Vec::new();
    if until > at {
        edits.push(Edit::Delete {
            parent: path.clone(),
            at,
            len: until - at,
        });
    }
    let nodes = text_nodes(&text, &marks, pre);
    if !nodes.is_empty() {
        edits.push(Edit::Insert {
            parent: path,
            at,
            nodes,
        });
    }
    edits
}

/// Replaces a leaf that is not a text block with a paragraph of `text`
/// followed by `rest` (a list item's paragraph inside a list).
fn replace_opaque(leaf: &Leaf<'_>, text: &str, rest: Vec<Node>) -> Vec<Edit> {
    let mut inline = text_nodes(text, &Marks::new(), false);
    inline.extend(rest);
    merge_runs(&mut inline);
    let mut node = Node::element("p", Attrs::new(), inline);
    if matches!(leaf.kind, LeafKind::Opaque { list: true }) {
        node = Node::element("li", Attrs::new(), vec![node]);
    }
    vec![
        Edit::Delete {
            parent: leaf.parent.clone(),
            at: leaf.start,
            len: leaf.width,
        },
        Edit::Insert {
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
) -> Vec<Edit> {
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
                    !matches!(unit.kind, PlainKind::Char { .. }) && unit.from < to && to < unit.to()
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
                    !matches!(unit.kind, PlainKind::Char { .. })
                        && unit.from < from
                        && from < unit.to()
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
                let mut nodes = text_nodes(&text, &marks_before(element, &units, index), false);
                nodes.extend(rest);
                merge_runs(&mut nodes);
                nodes
            };
            let path = child_path(&first.parent, first.start);
            if total > at {
                edits.push(Edit::Delete {
                    parent: path.clone(),
                    at,
                    len: total - at,
                });
            }
            if !nodes.is_empty() {
                edits.push(Edit::Insert {
                    parent: path,
                    at,
                    nodes,
                });
            }
        }
        LeafKind::Opaque { .. } | LeafKind::Runs => {
            let text = format!("{}{middle}{tail}", chars_between(&first_chars, 0, from));
            edits.extend(replace_opaque(first, &text, rest));
        }
    }
    edits
}

/// The removals of everything between two leaves, the last included: the
/// blocks the range covers. An ancestor of the last leaf that holds more
/// after it is kept, with what it holds before the leaf removed.
fn removal(old: &[Node], first: &Leaf<'_>, last: &Leaf<'_>) -> Vec<Edit> {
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
        if to > from {
            edits.push(Edit::Delete {
                parent,
                at: from,
                len: to - from,
            });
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

/// How many positions the children of the element at `path` take.
fn children_width(nodes: &[Node], path: &[usize]) -> usize {
    let mut current = nodes;
    for &pos in path {
        match element_index(current, pos).and_then(|index| current.get(index)) {
            Some(Node::Element(element)) => current = &element.children,
            _ => return 0,
        }
    }
    width(current)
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
                Node::Text(text) => out.push(Node::marked(
                    text.text.get(start - at..end - at).unwrap_or(""),
                    text.marks.clone(),
                )),
                Node::Element(_) => out.push(node.clone()),
            }
        }
        at += size;
    }
    out
}

// ---------------------------------------------------------------------------
// Performing edits.

/// Performs edits on a tree, in order. A run is cut where an edit's
/// position falls inside it; adjacent runs are left for [`crate::normalize`].
pub fn apply(nodes: &mut Vec<Node>, edits: &[Edit]) -> Result<(), ApplyError> {
    for edit in edits {
        apply_one(nodes, edit)?;
    }
    Ok(())
}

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

fn children_mut<'a>(
    nodes: &'a mut Vec<Node>,
    path: &[usize],
) -> Result<&'a mut Vec<Node>, ApplyError> {
    let mut current = nodes;
    for &pos in path {
        let index = element_index(current, pos).ok_or(ApplyError::NoSuchElement)?;
        current = match current.get_mut(index) {
            Some(Node::Element(element)) => &mut element.children,
            _ => return Err(ApplyError::NoSuchElement),
        };
    }
    Ok(current)
}

fn element_mut<'a>(
    nodes: &'a mut Vec<Node>,
    path: &[usize],
) -> Result<&'a mut Element, ApplyError> {
    let (last, parent) = path.split_last().ok_or(ApplyError::NoSuchElement)?;
    let children = children_mut(nodes, parent)?;
    let index = element_index(children, *last).ok_or(ApplyError::NoSuchElement)?;
    match children.get_mut(index) {
        Some(Node::Element(element)) => Ok(element),
        _ => Err(ApplyError::NoSuchElement),
    }
}

/// The index of the first child at position `pos`, cutting the run that
/// spans it.
fn split(children: &mut Vec<Node>, pos: usize) -> Result<usize, ApplyError> {
    let mut at = 0;
    let mut index = 0;
    while let Some(node) = children.get_mut(index) {
        if at == pos {
            return Ok(index);
        }
        let size = node.width();
        if at + size > pos {
            let Node::Text(text) = node else {
                return Err(ApplyError::OutOfRange);
            };
            let byte = pos - at;
            if !text.text.is_char_boundary(byte) {
                return Err(ApplyError::OutOfRange);
            }
            let tail = Text {
                text: text.text.split_off(byte),
                marks: text.marks.clone(),
            };
            children.insert(index + 1, Node::Text(tail));
            return Ok(index + 1);
        }
        at += size;
        index += 1;
    }
    if at == pos {
        Ok(children.len())
    } else {
        Err(ApplyError::OutOfRange)
    }
}

fn apply_one(nodes: &mut Vec<Node>, edit: &Edit) -> Result<(), ApplyError> {
    match edit {
        Edit::Insert {
            parent,
            at,
            nodes: inserted,
        } => {
            let children = children_mut(nodes, parent)?;
            let index = split(children, *at)?;
            children.splice(index..index, inserted.iter().cloned());
        }
        Edit::Delete { parent, at, len } => {
            let children = children_mut(nodes, parent)?;
            let end = at.checked_add(*len).ok_or(ApplyError::OutOfRange)?;
            let first = split(children, *at)?;
            let last = split(children, end)?;
            if last > first {
                children.drain(first..last);
            }
        }
        Edit::Format {
            parent,
            at,
            len,
            marks,
        } => {
            let children = children_mut(nodes, parent)?;
            let end = at.checked_add(*len).ok_or(ApplyError::OutOfRange)?;
            let first = split(children, *at)?;
            let last = split(children, end)?;
            for node in children.get_mut(first..last).unwrap_or(&mut []) {
                if let Node::Text(text) = node {
                    for (key, value) in marks {
                        match value {
                            Some(value) => text.marks.insert(key.clone(), value.clone()),
                            None => text.marks.remove(key),
                        };
                    }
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
