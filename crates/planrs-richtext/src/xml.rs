use std::collections::{BTreeMap, BTreeSet};
use std::fmt::Write as _;

use serde_json::{Map, Value};

use crate::Limits;
use crate::canonical::{conform, known_attrs};
use crate::cost::value_size;
use crate::number::{javascript_number_text, javascript_numbers};
use crate::tree::{Element, Marks, Node, Run, Text, depth};
use crate::vocab;
use crate::xml_layer::{Cursor, Malformed, StartTag, XmlSink, decode, escape_into, write_attr};
pub(crate) use crate::xml_layer::{is_forbidden, is_xml_whitespace, without_forbidden};

const ROOT: &str = "rich-text";
const MARK_PREFIX: &str = "_-";
const JSON_MARK_PREFIX: &str = "_--";

const JSON_ATTR: &str = "json";
pub const MARK_COPY_FACTOR: usize = 16;
pub const MARK_OVERHEAD: usize = 16;
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Parsed {
    RichText(Vec<Node>),
    Literal(String),
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct TooLarge;
pub fn parse(input: &str, limits: Limits) -> Result<Parsed, TooLarge> {
    parse_counting(input, limits).0
}
#[doc(hidden)]
pub fn parse_work(input: &str, limits: Limits) -> usize {
    parse_counting(input, limits).1
}

fn parse_counting(input: &str, limits: Limits) -> (Result<Parsed, TooLarge>, usize) {
    if input.len() > limits.max_bytes {
        return (Err(TooLarge), 0);
    }
    let mut parser = Parser::new(input, limits);
    let outcome = parser.run();
    let mut work = parser.work;
    let literal = || Ok(Parsed::Literal(without_forbidden(input)));
    let result = match outcome {
        Err(Malformed) => literal(),
        Ok(_) if parser.copied > parser.budget => Err(TooLarge),
        Ok(nodes) => {
            let spelled = serialize(&nodes).len();
            work += spelled;
            if spelled > limits.max_bytes {
                Err(TooLarge)
            } else {
                let (deep, checked) =
                    crate::cost::diff_work(|| depth(&conform(&nodes)) > limits.max_depth);
                work += checked;
                if deep {
                    literal()
                } else {
                    Ok(Parsed::RichText(nodes))
                }
            }
        }
    };
    (result, work)
}
struct ByteCounter {
    len: usize,
    max: usize,
}

impl XmlSink for ByteCounter {
    fn push_str(&mut self, text: &str) {
        self.len = self.len.saturating_add(text.len());
    }
    fn push(&mut self, c: char) {
        self.len = self.len.saturating_add(c.len_utf8());
    }
    fn exceeded(&self) -> bool {
        self.len > self.max
    }
}

pub(crate) fn serialized_len_exceeds(nodes: &[Node], max_bytes: usize) -> bool {
    let mut counter = ByteCounter {
        len: 0,
        max: max_bytes,
    };
    counter.push_str("<rich-text v=\"1\"");
    if has_content(nodes) {
        counter.push('>');
        write_nodes(&mut counter, nodes, true);
        if counter.exceeded() {
            return true;
        }
        counter.push_str("</rich-text>");
    } else {
        counter.push_str("/>");
    }
    counter.exceeded()
}

pub(crate) fn normalize_element_attrs(name: &str, raw: crate::tree::Attrs) -> crate::tree::Attrs {
    let spec = vocab::spec(name);
    if raw.is_empty()
        && spec.is_none_or(|spec| spec.attrs.iter().all(|attr| attr.default.is_none()))
    {
        return raw;
    }
    let had_forbidden_known = spec.is_some_and(|spec| {
        spec.attrs.iter().any(|listed| {
            raw.get(listed.name)
                .and_then(Value::as_str)
                .is_some_and(|text| text.chars().any(is_forbidden))
        })
    });
    let element = Element {
        name: name.to_owned(),
        attrs: raw,
        children: Vec::new(),
    };
    let mut normalized = known_attrs(&element);
    if had_forbidden_known {
        let cleaned = Element {
            name: element.name.clone(),
            attrs: normalized,
            children: Vec::new(),
        };
        normalized = known_attrs(&cleaned);
    }
    for (attr, value) in element.attrs {
        if !spec.is_some_and(|spec| spec.attrs.iter().any(|listed| listed.name == attr)) {
            normalized.insert(attr, Value::String(without_forbidden(&spell_value(&value))));
        }
    }
    normalized
}

pub(crate) fn normalize_marks(raw: Marks) -> Marks {
    if raw.is_empty() {
        return raw;
    }
    let mut out = Marks::new();
    for (key, value) in raw {
        if vocab::is_mark(&key) {
            let Some(read) = vocab::read_mark(&key, &value) else {
                continue;
            };
            if vocab::mark_keys(&key).is_empty() {
                out.insert(key, read);
                continue;
            }
            let mut cleaned = Map::new();
            if let Some(object) = read.as_object() {
                for (attr_name, attr_val) in object {
                    if !attr_val.is_null() {
                        cleaned.insert(
                            attr_name.clone(),
                            Value::String(without_forbidden(&spell_value(attr_val))),
                        );
                    }
                }
            }
            if let Some(final_val) = vocab::read_mark(&key, &Value::Object(cleaned)) {
                out.insert(key, final_val);
            }
        } else if is_object_of_strings(&value) {
            let mut cleaned = Map::new();
            if let Some(object) = value.as_object() {
                for (attr_name, attr_val) in object {
                    if let Some(text) = attr_val.as_str() {
                        cleaned.insert(attr_name.clone(), Value::String(without_forbidden(text)));
                    }
                }
            }
            out.insert(key, Value::Object(cleaned));
        } else {
            let mut normalized = value;
            javascript_numbers(&mut normalized);
            out.insert(key, normalized);
        }
    }
    out
}

pub(crate) fn mark_cost_of(marks: &Marks) -> usize {
    marks.iter().fold(0usize, |total, (key, value)| {
        total.saturating_add(mark_cost(key, value))
    })
}

pub fn serialize(nodes: &[Node]) -> String {
    let mut out = String::from("<rich-text v=\"1\"");
    if has_content(nodes) {
        out.push('>');
        write_nodes(&mut out, nodes, true);
        out.push_str("</rich-text>");
    } else {
        out.push_str("/>");
    }
    out
}
pub(crate) fn spell(nodes: &[Node]) -> String {
    let mut out = String::new();
    write_nodes(&mut out, nodes, true);
    out
}
fn is_plain(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'-'
}
fn escape_name(out: &mut String, name: &str, escape_first: bool) {
    for (index, byte) in name.bytes().enumerate() {
        let leading = index == 0;
        let plain = is_plain(byte) && !(leading && (escape_first || !byte.is_ascii_alphabetic()));
        if plain {
            out.push(char::from(byte));
        } else {
            let _ = write!(out, "_{byte:02X}");
        }
    }
}
fn spell_name(name: &str, element: bool) -> String {
    if name.is_empty() {
        return "_".to_owned();
    }
    let reserved = name.len() >= 3 && name.as_bytes()[..3].eq_ignore_ascii_case(b"xml");
    let mut out = String::with_capacity(name.len());
    escape_name(
        &mut out,
        name,
        reserved || (element && vocab::is_mark(name)),
    );
    out
}
fn is_object_of_strings(value: &Value) -> bool {
    value
        .as_object()
        .is_some_and(|object| object.values().all(Value::is_string))
}
fn spell_mark_tag(key: &str, value: &Value) -> String {
    if vocab::is_mark(key) {
        return key.to_owned();
    }
    unlisted_mark_tag(key, value)
}
fn unlisted_mark_tag(key: &str, value: &Value) -> String {
    let mut out = String::from(if is_object_of_strings(value) {
        MARK_PREFIX
    } else {
        JSON_MARK_PREFIX
    });
    escape_name(&mut out, key, false);
    out
}
fn unescape(spelled: &str) -> Result<String, Malformed> {
    if spelled == "_" {
        return Ok(String::new());
    }
    let mut bytes = Vec::with_capacity(spelled.len());
    let mut rest = spelled.as_bytes();
    while let Some((&byte, after)) = rest.split_first() {
        if byte == b'_' {
            let hex = after.get(..2).ok_or(Malformed)?;
            let digit = |b: u8| match b {
                b'0'..=b'9' => Ok(b - b'0'),
                b'A'..=b'F' => Ok(b - b'A' + 10),
                _ => Err(Malformed),
            };
            let (high, low) = (digit(hex[0])?, digit(hex[1])?);
            bytes.push(high * 16 + low);
            rest = after.get(2..).unwrap_or(&[]);
        } else {
            bytes.push(byte);
            rest = after;
        }
    }
    String::from_utf8(bytes).map_err(|_| Malformed)
}
fn holds_blocks(name: &str) -> bool {
    vocab::spec(name)
        .is_some_and(|spec| !matches!(spec.holds, vocab::Holds::Inline | vocab::Holds::Text))
}
fn has_content(nodes: &[Node]) -> bool {
    nodes.iter().any(|node| match node {
        Node::Element(_) => true,
        Node::Text(text) => text
            .runs
            .iter()
            .any(|run| run.text.chars().any(|c| !is_forbidden(c))),
    })
}

struct ElementFrame {
    tag: String,
    name: String,
    attrs: crate::tree::Attrs,
    children: Vec<Node>,
    holds_blocks: bool,
}

struct MarkFrame {
    tag: String,
    set: Option<(String, Option<Value>)>,
    added: usize,
    removed: usize,
}
enum Open {
    Element,
    Mark,
}

struct Parser<'a> {
    cursor: Cursor<'a>,
    max_depth: usize,
    work: usize,
    copied: usize,
    budget: usize,
}
fn mark_cost(key: &str, value: &Value) -> usize {
    MARK_OVERHEAD + key.len() + value_size(value)
}

impl<'a> Parser<'a> {
    fn new(input: &'a str, limits: Limits) -> Self {
        Self {
            cursor: Cursor::new(input.trim_matches(is_xml_whitespace)),
            max_depth: limits.max_depth,
            work: 0,
            copied: 0,
            budget: limits.max_bytes.saturating_mul(MARK_COPY_FACTOR),
        }
    }

    fn rest(&self) -> &'a str {
        self.cursor.rest()
    }

    fn building(&self) -> bool {
        self.copied <= self.budget
    }

    fn run(&mut self) -> Result<Vec<Node>, Malformed> {
        self.work += self.cursor.input.len();
        if !self.rest().starts_with('<') || self.cursor.input.chars().any(is_forbidden) {
            return Err(Malformed);
        }
        self.cursor.at += 1;
        let root = self.cursor.start_tag()?;
        let versioned = root.attrs.len() == 1
            && root
                .attrs
                .first()
                .is_some_and(|(name, value)| name == "v" && value == "1");
        if root.name != ROOT || !versioned {
            return Err(Malformed);
        }
        if root.empty {
            return if self.rest().is_empty() {
                Ok(Vec::new())
            } else {
                Err(Malformed)
            };
        }
        let mut elements = vec![ElementFrame {
            tag: root.name.clone(),
            name: root.name,
            attrs: crate::tree::Attrs::new(),
            children: Vec::new(),
            holds_blocks: true,
        }];
        let mut marks_open: Vec<MarkFrame> = Vec::new();
        let mut order = vec![Open::Element];
        let mut marks = Marks::new();
        let mut cost = 0usize;
        let mut counted = self.cursor.at;
        loop {
            self.work += 1 + self.cursor.at.saturating_sub(counted);
            counted = self.cursor.at;
            let rest = self.rest();
            if rest.is_empty() {
                return Err(Malformed);
            }
            if rest.starts_with("</") {
                self.cursor.at += 2;
                let name = self.cursor.name()?;
                self.cursor.skip_whitespace();
                self.cursor.expect('>')?;
                match order.pop().ok_or(Malformed)? {
                    Open::Mark => {
                        let frame = marks_open.pop().ok_or(Malformed)?;
                        if frame.tag != name {
                            return Err(Malformed);
                        }
                        if let Some((key, previous)) = frame.set {
                            match previous {
                                Some(value) => marks.insert(key, value),
                                None => marks.remove(&key),
                            };
                        }
                        cost = cost.saturating_sub(frame.added) + frame.removed;
                    }
                    Open::Element => {
                        let frame = elements.pop().ok_or(Malformed)?;
                        if frame.tag != name {
                            return Err(Malformed);
                        }
                        let Some(parent) = elements.last_mut() else {
                            return if self.rest().is_empty() {
                                Ok(frame.children)
                            } else {
                                Err(Malformed)
                            };
                        };
                        if self.building() {
                            parent.children.push(Node::Element(Element {
                                name: frame.name,
                                attrs: frame.attrs,
                                children: frame.children,
                            }));
                        }
                    }
                }
            } else if rest.starts_with('<') {
                self.cursor.at += 1;
                let tag = self.cursor.start_tag()?;
                self.work += tag.attrs.len() + 1;
                if let Some((key, value)) = Self::mark(&tag)? {
                    if tag.empty {
                        continue;
                    }
                    let (set, added, removed) = match value {
                        Some(value) => {
                            let added = mark_cost(&key, &value);
                            let previous = marks.insert(key.clone(), value);
                            let removed = previous
                                .as_ref()
                                .map_or(0, |previous| mark_cost(&key, previous));
                            (Some((key, previous)), added, removed)
                        }
                        None => (None, 0, 0),
                    };
                    cost = cost.saturating_sub(removed) + added;
                    marks_open.push(MarkFrame {
                        tag: tag.name,
                        set,
                        added,
                        removed,
                    });
                    order.push(Open::Mark);
                } else {
                    if elements.len() > self.max_depth {
                        return Err(Malformed);
                    }
                    let name = unescape(&tag.name)?;
                    if spell_name(&name, true) != tag.name {
                        return Err(Malformed);
                    }
                    let attrs = typed_attrs(&name, tag.attrs)?;
                    if tag.empty {
                        if self.building()
                            && let Some(parent) = elements.last_mut()
                        {
                            parent.children.push(Node::Element(Element {
                                name,
                                attrs,
                                children: Vec::new(),
                            }));
                        }
                    } else {
                        elements.push(ElementFrame {
                            holds_blocks: holds_blocks(&name),
                            tag: tag.name,
                            name,
                            attrs,
                            children: Vec::new(),
                        });
                        order.push(Open::Element);
                    }
                }
            } else {
                let length = rest.find('<').unwrap_or(rest.len());
                let raw = rest.get(..length).unwrap_or("");
                self.cursor.at += length;
                let blocks = elements.last().is_none_or(|frame| frame.holds_blocks);
                if blocks && raw.chars().all(is_xml_whitespace) {
                    continue;
                }
                let text = decode(raw, false)?;
                if text.is_empty() {
                    continue;
                }
                if elements.len() > self.max_depth {
                    return Err(Malformed);
                }
                if !self.building() {
                    continue;
                }
                self.copied = self.copied.saturating_add(cost);
                self.work += cost;
                if self.building()
                    && let Some(parent) = elements.last_mut()
                {
                    match parent.children.last_mut() {
                        Some(Node::Text(last)) => match last.runs.last_mut() {
                            Some(run) if run.marks == marks => run.text.push_str(&text),
                            _ => last.runs.push(Run {
                                text,
                                marks: marks.clone(),
                            }),
                        },
                        _ => parent.children.push(Node::Text(Text {
                            runs: vec![Run {
                                text,
                                marks: marks.clone(),
                            }],
                        })),
                    }
                }
            }
        }
    }
    fn mark(tag: &StartTag) -> Result<Option<(String, Option<Value>)>, Malformed> {
        if vocab::is_mark(&tag.name) {
            let mut object = Map::new();
            for (name, value) in named(tag.attrs.clone())? {
                object.insert(name, Value::from(value));
            }
            let value = vocab::read_mark(&tag.name, &Value::Object(object));
            return Ok(Some((tag.name.clone(), value)));
        }
        let (body, json) = if let Some(body) = tag.name.strip_prefix(JSON_MARK_PREFIX) {
            (body, true)
        } else if let Some(body) = tag.name.strip_prefix(MARK_PREFIX) {
            (body, false)
        } else {
            return Ok(None);
        };
        let key = if body.is_empty() {
            String::new()
        } else {
            unescape(body)?
        };
        let value = if json {
            match tag.attrs.as_slice() {
                [(name, text)] if name == JSON_ATTR => {
                    let mut value = serde_json::from_str::<Value>(text).map_err(|_| Malformed)?;
                    javascript_numbers(&mut value);
                    value
                }
                _ => return Err(Malformed),
            }
        } else {
            let mut object = Map::new();
            for (name, value) in named(tag.attrs.clone())? {
                object.insert(name, Value::from(value));
            }
            Value::Object(object)
        };
        if unlisted_mark_tag(&key, &value) != tag.name {
            return Err(Malformed);
        }
        if vocab::is_mark(&key) {
            let read = vocab::read_mark(&key, &value);
            return Ok(Some((key, read)));
        }
        Ok(Some((key, Some(value))))
    }
}
fn named(attrs: Vec<(String, String)>) -> Result<Vec<(String, String)>, Malformed> {
    let mut seen = BTreeSet::new();
    let mut named = Vec::with_capacity(attrs.len());
    for (spelled, value) in attrs {
        let name = unescape(&spelled)?;
        if spell_name(&name, false) != spelled || !seen.insert(name.clone()) {
            return Err(Malformed);
        }
        named.push((name, value));
    }
    Ok(named)
}
fn typed_attrs(name: &str, attrs: Vec<(String, String)>) -> Result<crate::tree::Attrs, Malformed> {
    let mut written = crate::tree::Attrs::new();
    for (attr, value) in named(attrs)? {
        let value = match parse_integer(&value) {
            Some(integer) if vocab::is_number(name, &attr) => Value::from(integer),
            _ => Value::from(value),
        };
        written.insert(attr, value);
    }
    let Some(spec) = vocab::spec(name) else {
        return Ok(written);
    };
    let element = Element {
        name: name.to_owned(),
        attrs: written,
        children: Vec::new(),
    };
    let mut typed = known_attrs(&element);
    for (attr, value) in element.attrs {
        if !spec.attrs.iter().any(|listed| listed.name == attr) {
            typed.insert(attr, value);
        }
    }
    Ok(typed)
}
fn parse_integer(text: &str) -> Option<i64> {
    let (sign, digits) = match text.strip_prefix('-') {
        Some(digits) => ("-", digits),
        None => ("", text),
    };
    if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let significant = digits.trim_start_matches('0');
    if significant.len() > 19 {
        return None;
    }
    if significant.is_empty() {
        return Some(0);
    }
    format!("{sign}{significant}").parse().ok()
}
fn spell_value(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        Value::Number(number) => javascript_number_text(number),
        _ => {
            let mut out = String::new();
            write_json(&mut out, value);
            out
        }
    }
}
fn write_attrs<S: XmlSink>(out: &mut S, element: &Element) {
    if element.attrs.is_empty()
        && vocab::spec(&element.name)
            .is_none_or(|spec| spec.attrs.iter().all(|attr| attr.default.is_none()))
    {
        return;
    }
    let mut spelled: BTreeMap<&str, (String, String)> = BTreeMap::new();
    let known = known_attrs(element);
    let listed = |name: &str| {
        vocab::spec(&element.name)
            .is_some_and(|spec| spec.attrs.iter().any(|attr| attr.name == name))
    };
    for (name, value) in &known {
        spelled.insert(name, (name.clone(), spell_value(value)));
    }
    for (name, value) in &element.attrs {
        if !listed(name) {
            spelled.insert(name, (spell_name(name, false), spell_value(value)));
        }
    }
    for (name, text) in spelled.values() {
        write_attr(out, name, text);
    }
}
fn spelled_marks(marks: &Marks) -> Vec<(String, String)> {
    let mut spelled: Vec<(usize, &String, String, String)> = Vec::new();
    for (key, value) in marks {
        let tag = spell_mark_tag(key, value);
        let mut start = format!("<{tag}");
        let rank = match vocab::MARK_ORDER.iter().position(|mark| mark == key) {
            Some(rank) => {
                let Some(read) = vocab::read_mark(key, value) else {
                    continue;
                };
                write_object(&mut start, &read);
                rank
            }
            None if is_object_of_strings(value) => {
                write_object(&mut start, value);
                vocab::MARK_ORDER.len()
            }
            None => {
                write_attr(&mut start, JSON_ATTR, &json_text(value));
                vocab::MARK_ORDER.len()
            }
        };
        start.push('>');
        spelled.push((rank, key, tag, start));
    }
    spelled.sort_unstable_by(|a, b| (a.0, a.1).cmp(&(b.0, b.1)));
    spelled
        .into_iter()
        .map(|(_, _, tag, start)| (start, tag))
        .collect()
}
fn json_text(value: &Value) -> String {
    let mut json = String::new();
    write_json(&mut json, value);
    if json.contains(['\u{FFFE}', '\u{FFFF}']) {
        json.replace('\u{FFFE}', "\\ufffe")
            .replace('\u{FFFF}', "\\uffff")
    } else {
        json
    }
}
fn write_json(out: &mut String, value: &Value) {
    match value {
        Value::Object(object) => {
            let mut keys: Vec<&String> = object.keys().collect();
            keys.sort_unstable();
            out.push('{');
            for (index, key) in keys.into_iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                out.push_str(&serde_json::to_string(key).unwrap_or_default());
                out.push(':');
                if let Some(item) = object.get(key) {
                    write_json(out, item);
                }
            }
            out.push('}');
        }
        Value::Array(items) => {
            out.push('[');
            for (index, item) in items.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                write_json(out, item);
            }
            out.push(']');
        }
        Value::Number(number) => out.push_str(&javascript_number_text(number)),
        scalar => out.push_str(&serde_json::to_string(scalar).unwrap_or_default()),
    }
}
fn write_object(out: &mut String, value: &Value) {
    let Some(object) = value.as_object() else {
        return;
    };
    let mut keys: Vec<&String> = object.keys().collect();
    keys.sort();
    for name in keys {
        if let Some(value) = object.get(name)
            && !value.is_null()
        {
            write_attr(out, &spell_name(name, false), &spell_value(value));
        }
    }
}

struct Level<'a> {
    nodes: &'a [Node],
    next: usize,
    run: usize,
    marks: Vec<(String, String)>,
    close: Option<String>,
    blocks: bool,
    decided: usize,
}
enum Spelled<'a> {
    Run(&'a Run),
    Element(&'a Element),
}

fn close_marks<S: XmlSink>(out: &mut S, marks: &mut Vec<(String, String)>, keep: usize) {
    while marks.len() > keep {
        if let Some((_, tag)) = marks.pop() {
            out.push_str("</");
            out.push_str(&tag);
            out.push('>');
        }
    }
}
fn kept_across_breaks(level: &Level<'_>) -> (usize, usize) {
    let mut index = level.next;
    while let Some(node) = level.nodes.get(index) {
        match node {
            Node::Element(element)
                if vocab::is_line_break(&element.name) && !has_content(&element.children) => {}
            Node::Element(_) => return (0, index),
            Node::Text(text) => {
                if let Some(run) = text
                    .runs
                    .iter()
                    .find(|run| run.text.chars().any(|c| !is_forbidden(c)))
                {
                    let wanted = spelled_marks(&run.marks);
                    let keep = level
                        .marks
                        .iter()
                        .zip(&wanted)
                        .take_while(|(open, want)| open.0 == want.0)
                        .count();
                    return (keep, index);
                }
            }
        }
        index += 1;
    }
    (0, index)
}
fn write_nodes<S: XmlSink>(out: &mut S, nodes: &[Node], blocks: bool) {
    let mut stack = vec![Level {
        nodes,
        next: 0,
        run: 0,
        marks: Vec::new(),
        close: None,
        blocks,
        decided: 0,
    }];
    while let Some(level) = stack.last_mut() {
        if out.exceeded() {
            return;
        }
        let Some(node) = level.nodes.get(level.next) else {
            close_marks(out, &mut level.marks, 0);
            if let Some(name) = &level.close {
                out.push_str("</");
                out.push_str(name);
                out.push('>');
            }
            stack.pop();
            continue;
        };
        let node = match node {
            Node::Text(text) => {
                let Some(run) = text.runs.get(level.run) else {
                    level.next += 1;
                    level.run = 0;
                    continue;
                };
                level.run += 1;
                Spelled::Run(run)
            }
            Node::Element(element) => {
                level.next += 1;
                Spelled::Element(element)
            }
        };
        match node {
            Spelled::Run(run) => {
                let clean = without_forbidden(&run.text);
                if clean.is_empty() {
                    continue;
                }
                if run.marks.is_empty() {
                    close_marks(out, &mut level.marks, 0);
                } else {
                    let wanted = spelled_marks(&run.marks);
                    let keep = level
                        .marks
                        .iter()
                        .zip(&wanted)
                        .take_while(|(open, want)| open.0 == want.0)
                        .count();
                    close_marks(out, &mut level.marks, keep);
                    for mark in wanted.into_iter().skip(keep) {
                        out.push_str(&mark.0);
                        level.marks.push(mark);
                    }
                }
                if level.blocks && clean.chars().all(is_xml_whitespace) {
                    for c in clean.chars() {
                        match c {
                            ' ' => out.push_str("&#x20;"),
                            '\t' => out.push_str("&#x9;"),
                            '\n' => out.push_str("&#xA;"),
                            '\r' => out.push_str("&#xD;"),
                            _ => {}
                        }
                    }
                } else {
                    escape_into(out, &clean, false);
                }
            }
            Spelled::Element(element) => {
                let content = has_content(&element.children);
                if content || !vocab::is_line_break(&element.name) {
                    close_marks(out, &mut level.marks, 0);
                } else if level.next > level.decided {
                    let (keep, decided) = kept_across_breaks(level);
                    close_marks(out, &mut level.marks, keep);
                    level.decided = decided;
                }
                let name = spell_name(&element.name, true);
                out.push('<');
                out.push_str(&name);
                write_attrs(out, element);
                if content {
                    out.push('>');
                    stack.push(Level {
                        nodes: &element.children,
                        next: 0,
                        run: 0,
                        marks: Vec::new(),
                        blocks: holds_blocks(&element.name),
                        close: Some(name),
                        decided: 0,
                    });
                } else {
                    out.push_str("/>");
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tree::{Attrs, Marks, Run, Text};

    #[test]
    fn serialize_emits_default_attrs_when_attrs_map_is_empty() {
        let heading = vec![Node::element(
            "h",
            Attrs::new(),
            vec![Node::Text(Text {
                runs: vec![Run {
                    text: "Hi".to_owned(),
                    marks: Marks::new(),
                }],
            })],
        )];
        assert_eq!(
            serialize(&heading),
            r#"<rich-text v="1"><h level="1">Hi</h></rich-text>"#
        );
        let list = vec![Node::element("ol", Attrs::new(), Vec::new())];
        assert_eq!(
            serialize(&list),
            r#"<rich-text v="1"><ol start="1"/></rich-text>"#
        );
    }
}
