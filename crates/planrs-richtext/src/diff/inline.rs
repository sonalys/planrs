//! Inline text diffing, mark-change calculation, and plain-text unit scanning.

use std::collections::BTreeMap;

use crate::canonical::{conform_inline, conform_marks, read_marks_all};
use crate::cost::{charge, marks_size};
use crate::read::{self, inline_text, text_nodes};
use crate::tree::{Element, Marks, Node, Run, Text};
use crate::vocab::{self, MARK_ORDER};
use crate::xml::{is_forbidden, spell};

use super::align::common_ends;
use super::{Flat, MarkChanges, child_path};

/// The characters of a text, each with the run it lies in.
fn characters(text: &Text) -> impl Iterator<Item = (&Run, char)> {
    text.runs
        .iter()
        .flat_map(|run| run.text.chars().map(move |c| (run, c)))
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

pub(super) fn diff_inline(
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
// Plain-text units inside an inline text block.

/// A position of a text block, and the characters of the plain text it
/// reads as.
pub(super) struct PlainUnit<'a> {
    pub(super) pos: usize,
    /// The marks of a character of the block's own runs.
    marks: Option<&'a Marks>,
    /// The bytes it takes among the block's children.
    pub(super) size: usize,
    pub(super) from: usize,
    pub(super) len: usize,
    pub(super) kind: PlainKind,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum PlainKind {
    Char,
    Atom,
    /// An element the format does not list that holds only runs.
    Inside {
        child: usize,
    },
}

impl PlainUnit<'_> {
    pub(super) fn to(&self) -> usize {
        self.from + self.len
    }

    /// Whether changing `[from, to)` of the plain text changes what this
    /// unit shows.
    pub(super) fn overlaps(&self, from: usize, to: usize) -> bool {
        if self.len == 0 {
            from < self.from && self.from < to
        } else if from == to {
            self.from < from && from < self.to()
        } else {
            from < self.to() && self.from < to
        }
    }
}

pub(super) fn plain_units(element: &Element) -> Vec<PlainUnit<'_>> {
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
pub(super) fn marks_before(units: &[PlainUnit<'_>], index: usize) -> Marks {
    index
        .checked_sub(1)
        .and_then(|index| units.get(index))
        .and_then(|unit| unit.marks)
        .map_or_else(Marks::new, conform_marks)
}

/// The byte offset of character `chars` of a text.
pub(super) fn byte_at(text: &str, chars: usize) -> usize {
    text.char_indices()
        .nth(chars)
        .map_or(text.len(), |(byte, _)| byte)
}

/// The marks of the character before byte `at` of runs.
pub(super) fn marks_in_runs(children: &[Node], at: usize) -> Marks {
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
