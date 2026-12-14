use std::collections::HashMap;
use std::sync::Arc;

use planrs_richtext::{
    ApplyError, Attrs, Edit, Element, Embeds, MAX_TYPE_DEPTH, MAX_VALUE_NESTING, Marks, Node, Run,
    StoredError, Text, apply, depth, diff_plain, diff_rich, javascript_number,
};
use serde_json::{Map as JsonMap, Value};
use yrs::types::text::YChange;
use yrs::{
    Any, Array, ArrayRef, GetString as _, Number, Out, ReadTxn, Text as _, TextRef, TransactionMut,
    Xml as _, XmlElementPrelim, XmlElementRef, XmlFragment as _, XmlFragmentRef, XmlOut,
    XmlTextPrelim, XmlTextRef,
};

use crate::update_skim::MAX_VALUE_DEPTH;
#[derive(Clone)]
pub(crate) struct Unit {
    holder: XmlFragmentRef,
    depth: usize,
}

impl Unit {
    #[cfg_attr(
        not(test),
        expect(
            dead_code,
            reason = "no root is written whole until the body's writers (DR-0068 packages 4 and 8)"
        )
    )]
    pub(crate) fn root(root: XmlFragmentRef) -> Self {
        Self {
            holder: root,
            depth: 0,
        }
    }
    pub(crate) fn element(element: &XmlElementRef) -> Self {
        let mut depth = 1_usize;
        let mut parent = element.parent();
        loop {
            match parent {
                Some(XmlOut::Element(above)) => {
                    depth = depth.saturating_add(1);
                    parent = above.parent();
                }
                Some(XmlOut::Fragment(fragment))
                    if matches!(
                        AsRef::<yrs::branch::Branch>::as_ref(&fragment).id(),
                        yrs::BranchID::Root(_)
                    ) =>
                {
                    break;
                }
                Some(_) => {
                    depth = MAX_TYPE_DEPTH;
                    break;
                }
                None => break,
            }
        }
        Self {
            holder: AsRef::<XmlFragmentRef>::as_ref(element).clone(),
            depth,
        }
    }
    fn allowed_depth(&self) -> usize {
        MAX_TYPE_DEPTH.saturating_sub(self.depth)
    }
}
pub(crate) fn children_of<T: ReadTxn>(holder: &XmlFragmentRef, txn: &T) -> Vec<Out> {
    AsRef::<ArrayRef>::as_ref(holder).iter(txn).collect()
}
pub(crate) fn read<T: ReadTxn>(
    txn: &T,
    unit: &Unit,
    embeds: Embeds,
) -> Result<Vec<Node>, StoredError> {
    struct Frame {
        element: Option<Element>,
        pending: std::vec::IntoIter<Out>,
        read: Vec<Node>,
        depth: usize,
    }
    let mut stack = vec![Frame {
        element: None,
        pending: children_of(&unit.holder, txn).into_iter(),
        read: Vec::new(),
        depth: 1,
    }];
    loop {
        let Some(frame) = stack.last_mut() else {
            return Ok(Vec::new());
        };
        if let Some(child) = frame.pending.next() {
            if frame.depth > MAX_TYPE_DEPTH {
                return Err(StoredError::TooDeep);
            }
            match child {
                Out::YXmlElement(element) => {
                    let attrs = attributes(txn, &element, embeds)?;
                    let depth = frame.depth + 1;
                    let pending = children_of(AsRef::<XmlFragmentRef>::as_ref(&element), txn);
                    stack.push(Frame {
                        element: Some(Element {
                            name: element.tag().to_string(),
                            attrs,
                            children: Vec::new(),
                        }),
                        pending: pending.into_iter(),
                        read: Vec::new(),
                        depth,
                    });
                }
                Out::YXmlText(text) => {
                    let text = read_text(txn, &text, embeds)?;
                    frame.read.push(Node::Text(text));
                }
                _ if embeds == Embeds::Refuse => return Err(StoredError::Malformed),
                _ => {}
            }
            continue;
        }
        let Some(done) = stack.pop() else {
            return Ok(Vec::new());
        };
        let Some(mut element) = done.element else {
            return Ok(done.read);
        };
        element.children = done.read;
        if let Some(parent) = stack.last_mut() {
            parent.read.push(Node::Element(element));
        }
    }
}
fn attributes<T: ReadTxn>(
    txn: &T,
    element: &XmlElementRef,
    embeds: Embeds,
) -> Result<Attrs, StoredError> {
    let mut attrs = Attrs::new();
    for (name, value) in element.attributes(txn) {
        let Out::Any(value) = value else {
            if embeds == Embeds::Refuse {
                return Err(StoredError::Malformed);
            }
            continue;
        };
        match read_value(&value) {
            Some(value) => {
                attrs.insert(name.to_owned(), value);
            }
            None if embeds == Embeds::Refuse => return Err(StoredError::TooDeep),
            None => {}
        }
    }
    Ok(attrs)
}
fn read_text<T: ReadTxn>(txn: &T, text: &XmlTextRef, embeds: Embeds) -> Result<Text, StoredError> {
    let mut runs: Vec<Run> = Vec::new();
    let mut bytes = 0_usize;
    for chunk in text.diff(txn, YChange::identity) {
        let Out::Any(Any::String(insert)) = chunk.insert else {
            if embeds == Embeds::Refuse {
                return Err(StoredError::Embed);
            }
            continue;
        };
        if insert.is_empty() {
            continue;
        }
        let mut marks = Marks::new();
        for (key, value) in chunk
            .attributes
            .iter()
            .flat_map(|attributes| attributes.iter())
        {
            match read_value(value) {
                Some(Value::Null) => {}
                Some(value) => {
                    marks.insert(key.to_string(), value);
                }
                None if embeds == Embeds::Refuse => return Err(StoredError::TooDeep),
                None => {}
            }
        }
        bytes += insert.len();
        match runs.last_mut() {
            Some(last) if last.marks == marks => last.text.push_str(&insert),
            _ => runs.push(Run {
                text: insert.to_string(),
                marks,
            }),
        }
    }
    if embeds == Embeds::Refuse {
        let length = usize::try_from(text.len(txn)).unwrap_or(usize::MAX);
        let strings = AsRef::<TextRef>::as_ref(text).get_string(txn).len();
        if bytes != length || strings != length {
            return Err(StoredError::Embed);
        }
    }
    Ok(Text { runs })
}
fn read_value(value: &Any) -> Option<Value> {
    enum Open<'a> {
        List(std::slice::Iter<'a, Any>, Vec<Value>),
        Map(
            std::collections::hash_map::Iter<'a, String, Any>,
            JsonMap<String, Value>,
            String,
        ),
    }
    let mut stack: Vec<Open<'_>> = Vec::new();
    let mut next = Some(value);
    loop {
        let mut done = match next.take() {
            Some(Any::Array(items)) => {
                stack.push(Open::List(items.iter(), Vec::with_capacity(items.len())));
                None
            }
            Some(Any::Map(entries)) => {
                stack.push(Open::Map(entries.iter(), JsonMap::new(), String::new()));
                None
            }
            Some(leaf) => Some(leaf_value(leaf)),
            None => None,
        };
        if stack.len() > MAX_VALUE_NESTING {
            return None;
        }
        loop {
            let Some(open) = stack.last_mut() else {
                return done;
            };
            if let Some(value) = done.take() {
                match open {
                    Open::List(_, items) => items.push(value),
                    Open::Map(_, entries, key) => {
                        entries.insert(std::mem::take(key), value);
                    }
                }
            }
            match open {
                Open::List(items, _) => {
                    if let Some(item) = items.next() {
                        next = Some(item);
                        break;
                    }
                }
                Open::Map(entries, _, key) => {
                    if let Some((name, item)) = entries.next() {
                        key.clone_from(name);
                        next = Some(item);
                        break;
                    }
                }
            }
            done = match stack.pop() {
                Some(Open::List(_, items)) => Some(Value::Array(items)),
                Some(Open::Map(_, entries, _)) => Some(Value::Object(entries)),
                None => None,
            };
        }
    }
}
fn leaf_value(value: &Any) -> Value {
    match value {
        Any::Null | Any::Undefined | Any::Array(_) | Any::Map(_) => Value::Null,
        Any::Bool(value) => Value::Bool(*value),
        Any::Number(Number::Int(value)) => javascript_number(&(*value).into()),
        Any::Number(Number::Float(value)) => serde_json::Number::from_f64(*value)
            .map_or(Value::Null, |number| javascript_number(&number)),
        Any::String(value) => Value::String(value.to_string()),
        Any::Buffer(bytes) => Value::Array(bytes.iter().map(|byte| Value::from(*byte)).collect()),
    }
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum WriteError {
    Misfit(StoredError),
    Unfit(ApplyError),
    #[cfg_attr(
        not(test),
        expect(
            dead_code,
            reason = "told by write_edits, which no writer calls until DR-0068 package 4"
        )
    )]
    Stale,
    TooDeep,
    Broken,
}
#[cfg_attr(
    not(test),
    expect(
        dead_code,
        reason = "no writer hands edits until DR-0068 package 4 (Repair)"
    )
)]
pub(crate) fn write_edits(
    txn: &mut TransactionMut<'_>,
    unit: &Unit,
    base: &[Node],
    edits: &[Edit],
) -> Result<(), WriteError> {
    let stored = read(txn, unit, Embeds::Refuse).map_err(WriteError::Misfit)?;
    if stored != base {
        return Err(WriteError::Stale);
    }
    checked_write(txn, unit, stored, edits)
}
pub(crate) fn write_tree(
    txn: &mut TransactionMut<'_>,
    unit: &Unit,
    tree: &[Node],
) -> Result<(), WriteError> {
    let stored = read(txn, unit, Embeds::Refuse).map_err(WriteError::Misfit)?;
    let edits = diff_rich(&stored, tree).map_err(WriteError::Unfit)?;
    checked_write(txn, unit, stored, &edits)
}
pub(crate) fn write_plain(
    txn: &mut TransactionMut<'_>,
    unit: &Unit,
    text: &str,
) -> Result<(), WriteError> {
    let stored = read(txn, unit, Embeds::Refuse).map_err(WriteError::Misfit)?;
    let edits = diff_plain(&stored, text).map_err(WriteError::Unfit)?;
    checked_write(txn, unit, stored, &edits)
}
fn checked_write(
    txn: &mut TransactionMut<'_>,
    unit: &Unit,
    mut stored: Vec<Node>,
    edits: &[Edit],
) -> Result<(), WriteError> {
    check_depths(unit, edits)?;
    apply(&mut stored, edits).map_err(WriteError::Unfit)?;
    for edit in edits {
        perform(txn, unit, edit).map_err(|_| WriteError::Broken)?;
    }
    Ok(())
}
fn check_depths(unit: &Unit, edits: &[Edit]) -> Result<(), WriteError> {
    let allowed = unit.allowed_depth();
    let fits = |value: &Value| !nests_deeper(value, MAX_VALUE_DEPTH);
    for edit in edits {
        let fit = match edit {
            Edit::InsertNodes { parent, nodes, .. } => {
                parent.len().saturating_add(depth(nodes)) <= allowed
                    && nodes_values_fit(nodes, &fits)
            }
            Edit::InsertText { marks, .. } => marks.values().all(fits),
            Edit::Format { marks, .. } => marks.values().flatten().all(fits),
            Edit::SetAttr { value, .. } => fits(value),
            Edit::RemoveNodes { .. } | Edit::DeleteText { .. } | Edit::RemoveAttr { .. } => true,
        };
        if !fit {
            return Err(WriteError::TooDeep);
        }
    }
    Ok(())
}
fn nodes_values_fit(nodes: &[Node], fits: &impl Fn(&Value) -> bool) -> bool {
    let mut stack: Vec<&[Node]> = vec![nodes];
    while let Some(level) = stack.pop() {
        for node in level {
            match node {
                Node::Element(element) => {
                    if !element.attrs.values().all(fits) {
                        return false;
                    }
                    stack.push(&element.children);
                }
                Node::Text(text) => {
                    if !text.runs.iter().all(|run| run.marks.values().all(fits)) {
                        return false;
                    }
                }
            }
        }
    }
    true
}
fn nests_deeper(value: &Value, most: usize) -> bool {
    let mut stack = vec![(value, 0_usize)];
    while let Some((value, depth)) = stack.pop() {
        let children: Box<dyn Iterator<Item = &Value>> = match value {
            Value::Array(items) => Box::new(items.iter()),
            Value::Object(entries) => Box::new(entries.values()),
            _ => continue,
        };
        if depth + 1 > most {
            return true;
        }
        stack.extend(children.map(|child| (child, depth + 1)));
    }
    false
}
fn holder_at<T: ReadTxn>(txn: &T, unit: &Unit, path: &[usize]) -> Option<XmlFragmentRef> {
    let mut holder = unit.holder.clone();
    for &index in path {
        match holder.get(txn, u32::try_from(index).ok()?)? {
            XmlOut::Element(element) => holder = AsRef::<XmlFragmentRef>::as_ref(&element).clone(),
            XmlOut::Fragment(_) | XmlOut::Text(_) => return None,
        }
    }
    Some(holder)
}
fn node_at<T: ReadTxn>(txn: &T, unit: &Unit, path: &[usize]) -> Option<XmlOut> {
    let (last, parent) = path.split_last()?;
    holder_at(txn, unit, parent)?.get(txn, u32::try_from(*last).ok()?)
}

fn element_at<T: ReadTxn>(
    txn: &T,
    unit: &Unit,
    path: &[usize],
) -> Result<XmlElementRef, ApplyError> {
    match node_at(txn, unit, path) {
        Some(XmlOut::Element(element)) => Ok(element),
        _ => Err(ApplyError::NoSuchNode),
    }
}

fn text_at<T: ReadTxn>(txn: &T, unit: &Unit, path: &[usize]) -> Result<XmlTextRef, ApplyError> {
    match node_at(txn, unit, path) {
        Some(XmlOut::Text(text)) => Ok(text),
        _ => Err(ApplyError::NoSuchNode),
    }
}

fn offset(at: usize) -> Result<u32, ApplyError> {
    u32::try_from(at).map_err(|_| ApplyError::OutOfRange)
}
fn formatting<'a>(
    marks: impl Iterator<Item = (&'a String, Option<&'a Value>)>,
) -> yrs::types::Attrs {
    marks
        .map(|(key, value)| {
            (
                Arc::<str>::from(key.as_str()),
                value.map_or(Any::Null, write_value),
            )
        })
        .collect()
}
fn perform(txn: &mut TransactionMut<'_>, unit: &Unit, edit: &Edit) -> Result<(), ApplyError> {
    match edit {
        Edit::InsertNodes {
            parent,
            index,
            nodes,
        } => {
            let holder = holder_at(txn, unit, parent).ok_or(ApplyError::NoSuchNode)?;
            insert_nodes(txn, &holder, offset(*index)?, nodes);
        }
        Edit::RemoveNodes {
            parent,
            index,
            count,
        } => {
            let holder = holder_at(txn, unit, parent).ok_or(ApplyError::NoSuchNode)?;
            holder.remove_range(txn, offset(*index)?, offset(*count)?);
        }
        Edit::InsertText {
            text,
            at,
            insert,
            marks,
        } => {
            let attributes = formatting(marks.iter().map(|(key, value)| (key, Some(value))));
            text_at(txn, unit, text)?.insert_with_attributes(txn, offset(*at)?, insert, attributes);
        }
        Edit::DeleteText { text, at, len } => {
            text_at(txn, unit, text)?.remove_range(txn, offset(*at)?, offset(*len)?);
        }
        Edit::Format {
            text,
            at,
            len,
            marks,
        } => {
            let attributes = formatting(marks.iter().map(|(key, value)| (key, value.as_ref())));
            text_at(txn, unit, text)?.format(txn, offset(*at)?, offset(*len)?, attributes);
        }
        Edit::SetAttr { node, name, value } => {
            element_at(txn, unit, node)?.insert_attribute(txn, name.as_str(), write_value(value));
        }
        Edit::RemoveAttr { node, name } => {
            element_at(txn, unit, node)?.remove_attribute(txn, name);
        }
    }
    Ok(())
}
fn insert_nodes(txn: &mut TransactionMut<'_>, holder: &XmlFragmentRef, index: u32, nodes: &[Node]) {
    let mut stack: Vec<(XmlFragmentRef, u32, &Node)> = Vec::new();
    push_reversed(&mut stack, holder, index, nodes);
    while let Some((holder, at, node)) = stack.pop() {
        match node {
            Node::Element(element) => {
                let inserted =
                    holder.insert(txn, at, XmlElementPrelim::empty(element.name.as_str()));
                for (name, value) in &element.attrs {
                    inserted.insert_attribute(txn, name.as_str(), write_value(value));
                }
                let inner = AsRef::<XmlFragmentRef>::as_ref(&inserted).clone();
                push_reversed(&mut stack, &inner, 0, &element.children);
            }
            Node::Text(text) => {
                let inserted = holder.insert(txn, at, XmlTextPrelim::new(""));
                let mut end = 0_u32;
                for run in text.runs.iter().filter(|run| !run.text.is_empty()) {
                    let attributes =
                        formatting(run.marks.iter().map(|(key, value)| (key, Some(value))));
                    inserted.insert_with_attributes(txn, end, &run.text, attributes);
                    end = end.saturating_add(u32::try_from(run.text.len()).unwrap_or(u32::MAX));
                }
            }
        }
    }
}
fn push_reversed<'a>(
    stack: &mut Vec<(XmlFragmentRef, u32, &'a Node)>,
    holder: &XmlFragmentRef,
    from: u32,
    nodes: &'a [Node],
) {
    for (offset, node) in nodes.iter().enumerate().rev() {
        let at = from.saturating_add(u32::try_from(offset).unwrap_or(u32::MAX));
        stack.push((holder.clone(), at, node));
    }
}
fn write_value(value: &Value) -> Any {
    enum Open<'a> {
        List(std::slice::Iter<'a, Value>, Vec<Any>),
        Map(serde_json::map::Iter<'a>, HashMap<String, Any>, String),
    }
    let mut stack: Vec<Open<'_>> = Vec::new();
    let mut next = Some(value);
    loop {
        let mut done = match next.take() {
            Some(Value::Array(items)) => {
                stack.push(Open::List(items.iter(), Vec::with_capacity(items.len())));
                None
            }
            Some(Value::Object(entries)) => {
                stack.push(Open::Map(entries.iter(), HashMap::new(), String::new()));
                None
            }
            Some(Value::Null) => Some(Any::Null),
            Some(Value::Bool(value)) => Some(Any::Bool(*value)),
            Some(Value::Number(number)) => Some(match javascript_number(number) {
                Value::Number(held) => match held.as_i64() {
                    Some(integer) => Any::Number(Number::Int(integer)),
                    None => Any::Number(Number::Float(held.as_f64().unwrap_or(0.0))),
                },
                _ => Any::Null,
            }),
            Some(Value::String(text)) => Some(Any::String(text.as_str().into())),
            None => None,
        };
        loop {
            let Some(open) = stack.last_mut() else {
                return done.unwrap_or(Any::Null);
            };
            if let Some(value) = done.take() {
                match open {
                    Open::List(_, items) => items.push(value),
                    Open::Map(_, entries, key) => {
                        entries.insert(std::mem::take(key), value);
                    }
                }
            }
            match open {
                Open::List(items, _) => {
                    if let Some(item) = items.next() {
                        next = Some(item);
                        break;
                    }
                }
                Open::Map(entries, _, key) => {
                    if let Some((name, item)) = entries.next() {
                        key.clone_from(name);
                        next = Some(item);
                        break;
                    }
                }
            }
            done = match stack.pop() {
                Some(Open::List(_, items)) => Some(Any::Array(items.into())),
                Some(Open::Map(_, entries, _)) => Some(Any::Map(Arc::new(entries))),
                None => None,
            };
        }
    }
}

#[cfg(test)]
mod tests;
