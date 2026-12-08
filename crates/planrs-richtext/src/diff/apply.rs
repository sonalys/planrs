//! Translating flat changes into Yrs-addressed [`Edit`]s and applying them.

use std::collections::{BTreeMap, VecDeque};

use crate::cost::charge;
use crate::tree::{Element, Node, Run, Text, merge_runs, width};

use super::{ApplyError, Edit, Flat, Path};

// ---------------------------------------------------------------------------
// Edits as Yrs addresses nodes.

/// Translates flat changes, in order, into edits addressed as Yrs
/// addresses nodes, performing each on a copy of the tree so the next is
/// read against what the earlier ones left. A parent's place and spans are
/// read once and kept while nothing changes them, and formatting is
/// performed a text at a time, so the work is linear in the changes and
/// what they touch. A change that does not fit the tree is an error, never
/// left out.
pub(super) fn addressed(old: &[Node], flat: Vec<Flat>) -> Result<Vec<Edit>, ApplyError> {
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
pub(super) fn locate_flat<'a>(nodes: &'a [Node], flat: &[usize]) -> Option<(Path, &'a [Node])> {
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
pub(super) fn children_width(nodes: &[Node], path: &[usize]) -> usize {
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
    let mut middle: VecDeque<Node> = nodes.into();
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
