//! The XML text form (DR-0068 (b)): `<rich-text v="1">…</rich-text>`, a
//! 1:1 spelling of the stored tree.
//!
//! - Elements are the stored elements and attributes the stored attributes,
//!   typed by the vocabulary (`level="2"` is the integer 2); an always
//!   stored attribute left out is supplied with its default.
//! - Marks are elements around text, nested outermost first in the order of
//!   [`crate::MARK_ORDER`]; a mark key the format does not list is spelled
//!   `<mark:KEY …>`, so it is never taken for an element.
//! - The canonical form spells every attribute the tree stores in name
//!   order, merges adjacent runs with equal marks, closes an element with no
//!   children as `<x/>`, and escapes `&`, `<`, `>`, and `"`.
//! - Whitespace between blocks (text of only spaces, tabs, and line breaks
//!   in an element that holds no text) is formatting and is not read; a
//!   stored run of only whitespace there is spelled as character
//!   references, which are read.
//!
//! The parser is total and all-or-nothing: anything that is not such a
//! document, and any malformed or too deep document, reads whole as literal
//! text. It walks the input once with a stack of its own.

use std::collections::BTreeSet;
use std::fmt::Write as _;

use serde_json::{Map, Value};

use crate::tree::{Attrs, Element, Marks, Node, Text};
use crate::vocab;
use crate::{Limits, MAX_MARK_NESTING};

const ROOT: &str = "rich-text";

/// How a mark key the format does not list is spelled: `<mark:KEY>`.
const MARK_PREFIX: &str = "mark:";

/// What a string reads as.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Parsed {
    /// A `<rich-text v="1">` document, and the value it spells.
    RichText(Vec<Node>),
    /// Anything else: the string is literal text, its characters as they
    /// are, markup included.
    Literal,
}

/// The input is larger than the limit: a writer refuses it, and nothing is
/// stored, as markup or as text.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct TooLarge;

/// Reads a string as rich text when it is a well-formed
/// `<rich-text v="1">` document that fits `limits.max_depth`, and as
/// literal text otherwise. Time is linear in the input; nothing recurses.
pub fn parse(input: &str, limits: Limits) -> Result<Parsed, TooLarge> {
    if input.len() > limits.max_bytes {
        return Err(TooLarge);
    }
    Ok(Parser::new(input, limits.max_depth)
        .run()
        .map_or(Parsed::Literal, Parsed::RichText))
}

/// How much work the parser does on an input, counted as the parser
/// counts it; zero for input over the size limit. For the test that
/// parsing is linear in its input (NFR-RELIABILITY-032), not an API.
#[doc(hidden)]
pub fn parse_work(input: &str, limits: Limits) -> usize {
    if input.len() > limits.max_bytes {
        return 0;
    }
    let mut parser = Parser::new(input, limits.max_depth);
    // Only the work matters here, not what the input reads as.
    let _ = parser.run();
    parser.work
}

/// The XML text form of a value: canonical when the value is.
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

/// The spelling of a sequence of blocks, without the document around it.
pub(crate) fn spell(nodes: &[Node]) -> String {
    let mut out = String::new();
    write_nodes(&mut out, nodes, true);
    out
}

pub(crate) fn is_xml_whitespace(c: char) -> bool {
    matches!(c, ' ' | '\t' | '\n' | '\r')
}

fn is_name_start(c: char) -> bool {
    c.is_alphabetic() || c == '_'
}

fn is_name_char(c: char) -> bool {
    c.is_alphanumeric() || matches!(c, '_' | '-' | '.' | ':')
}

fn is_name(text: &str) -> bool {
    let mut chars = text.chars();
    chars.next().is_some_and(is_name_start) && chars.all(is_name_char)
}

/// An element the XML can spell under its own name.
fn is_spellable_element(name: &str) -> bool {
    is_name(name) && !vocab::is_mark(name) && !name.starts_with(MARK_PREFIX)
}

/// Whether an element holds blocks rather than text, for the whitespace
/// between them.
fn holds_blocks(name: &str) -> bool {
    vocab::spec(name).is_some_and(|spec| !matches!(spec.name, "p" | "h" | "pre"))
}

fn has_content(nodes: &[Node]) -> bool {
    nodes.iter().any(|node| match node {
        Node::Element(_) => true,
        Node::Text(text) => !text.text.is_empty(),
    })
}

/// The input is not a well-formed document of the format.
struct Malformed;

/// A start tag as written: its name, its attributes in order, and whether
/// it closes itself.
struct StartTag {
    name: String,
    attrs: Vec<(String, String)>,
    empty: bool,
}

enum Frame {
    Element {
        name: String,
        attrs: Attrs,
        children: Vec<Node>,
        holds_blocks: bool,
    },
    Mark {
        tag: String,
        key: String,
        previous: Option<Value>,
        /// The bytes of its start tag: what each run it covers copies.
        cost: usize,
    },
}

struct Parser<'a> {
    input: &'a str,
    at: usize,
    max_depth: usize,
    /// A count of the parser's work, for the test that it is linear in the
    /// input (NFR-RELIABILITY-032): every token, every byte passed over,
    /// every frame of the stack looked at, every mark copied onto a run,
    /// and every attribute typed.
    work: usize,
    /// The bytes of mark values the runs read so far carry, all told, and
    /// how many they may carry: [`MARK_COPY_FACTOR`] times the input plus
    /// [`MARK_COPY_SLACK`].
    copied: usize,
    budget: usize,
}

/// How many times its own size the mark values a parsed value's runs carry
/// may be, all told. A mark covering many runs is copied onto each; past
/// this budget the input reads as literal text, so parsing, the canonical
/// form, and every reader stay linear in the input (NFR-RELIABILITY-032).
pub const MARK_COPY_FACTOR: usize = 16;

/// What the mark budget allows beyond [`MARK_COPY_FACTOR`] times the input.
pub const MARK_COPY_SLACK: usize = 64 * 1024;

impl<'a> Parser<'a> {
    fn new(input: &'a str, max_depth: usize) -> Self {
        Self {
            input: input.trim_matches(is_xml_whitespace),
            at: 0,
            max_depth,
            work: 0,
            copied: 0,
            budget: input
                .len()
                .saturating_mul(MARK_COPY_FACTOR)
                .saturating_add(MARK_COPY_SLACK),
        }
    }

    fn rest(&self) -> &'a str {
        self.input.get(self.at..).unwrap_or("")
    }

    fn run(&mut self) -> Result<Vec<Node>, Malformed> {
        if !self.rest().starts_with('<') {
            return Err(Malformed);
        }
        self.at += 1;
        let root = self.start_tag()?;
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
        let mut stack = vec![Frame::Element {
            name: root.name,
            attrs: Attrs::new(),
            children: Vec::new(),
            holds_blocks: true,
        }];
        let mut marks = Marks::new();
        let mut elements = 0usize;
        let mut nested_marks = 0usize;
        let mut mark_cost = 0usize;
        let mut counted = self.at;
        loop {
            self.work += 1 + self.at.saturating_sub(counted);
            counted = self.at;
            let rest = self.rest();
            if rest.is_empty() {
                return Err(Malformed);
            }
            if rest.starts_with("</") {
                self.at += 2;
                let name = self.name()?;
                self.skip_whitespace();
                self.expect('>')?;
                match stack.pop().ok_or(Malformed)? {
                    Frame::Mark {
                        tag,
                        key,
                        previous,
                        cost,
                    } => {
                        if tag != name {
                            return Err(Malformed);
                        }
                        mark_cost = mark_cost.saturating_sub(cost);
                        match previous {
                            Some(value) => marks.insert(key, value),
                            None => marks.remove(&key),
                        };
                        nested_marks = nested_marks.saturating_sub(1);
                    }
                    Frame::Element {
                        name: open,
                        attrs,
                        children,
                        ..
                    } => {
                        if open != name {
                            return Err(Malformed);
                        }
                        if stack.is_empty() {
                            return if self.rest().is_empty() {
                                Ok(children)
                            } else {
                                Err(Malformed)
                            };
                        }
                        elements = elements.saturating_sub(1);
                        self.work += nested_marks + 1;
                        push_child(
                            &mut stack,
                            Node::Element(Element {
                                name: open,
                                attrs,
                                children,
                            }),
                        )?;
                    }
                }
            } else if rest.starts_with('<') {
                let tag_start = self.at;
                self.at += 1;
                let tag = self.start_tag()?;
                if tag.name == MARK_PREFIX {
                    return Err(Malformed);
                }
                if let Some(key) = mark_key(&tag.name) {
                    if tag.empty {
                        continue;
                    }
                    nested_marks += 1;
                    if nested_marks > MAX_MARK_NESTING {
                        return Err(Malformed);
                    }
                    let value = mark_value(&key, tag.attrs);
                    let previous = marks.insert(key.clone(), value);
                    let cost = self.at - tag_start;
                    mark_cost += cost;
                    stack.push(Frame::Mark {
                        tag: tag.name,
                        key,
                        previous,
                        cost,
                    });
                } else {
                    if elements + 1 > self.max_depth {
                        return Err(Malformed);
                    }
                    self.work += tag.attrs.len() + 1;
                    let attrs = typed_attrs(&tag.name, tag.attrs);
                    if tag.empty {
                        self.work += nested_marks + 1;
                        push_child(
                            &mut stack,
                            Node::Element(Element {
                                name: tag.name,
                                attrs,
                                children: Vec::new(),
                            }),
                        )?;
                    } else {
                        elements += 1;
                        stack.push(Frame::Element {
                            holds_blocks: holds_blocks(&tag.name),
                            name: tag.name,
                            attrs,
                            children: Vec::new(),
                        });
                    }
                }
            } else {
                let length = rest.find('<').unwrap_or(rest.len());
                let raw = rest.get(..length).unwrap_or("");
                self.at += length;
                self.work += nested_marks + 1;
                if innermost_holds_blocks(&stack) && raw.chars().all(is_xml_whitespace) {
                    continue;
                }
                let text = decode(raw)?;
                if text.is_empty() {
                    continue;
                }
                if elements + 1 > self.max_depth {
                    return Err(Malformed);
                }
                self.copied = self.copied.saturating_add(mark_cost);
                if self.copied > self.budget {
                    return Err(Malformed);
                }
                self.work += nested_marks + 1 + mark_cost;
                push_child(
                    &mut stack,
                    Node::Text(Text {
                        text,
                        marks: marks.clone(),
                    }),
                )?;
            }
        }
    }

    fn skip_whitespace(&mut self) -> bool {
        let rest = self.rest();
        let trimmed = rest.trim_start_matches(is_xml_whitespace);
        self.at += rest.len() - trimmed.len();
        rest.len() != trimmed.len()
    }

    fn expect(&mut self, wanted: char) -> Result<(), Malformed> {
        if self.rest().starts_with(wanted) {
            self.at += wanted.len_utf8();
            Ok(())
        } else {
            Err(Malformed)
        }
    }

    fn name(&mut self) -> Result<String, Malformed> {
        let rest = self.rest();
        let mut chars = rest.char_indices();
        match chars.next() {
            Some((_, first)) if is_name_start(first) => {}
            _ => return Err(Malformed),
        }
        let end = chars
            .find(|(_, c)| !is_name_char(*c))
            .map_or(rest.len(), |(index, _)| index);
        self.at += end;
        Ok(rest.get(..end).unwrap_or("").to_owned())
    }

    /// A start tag, after its `<`.
    fn start_tag(&mut self) -> Result<StartTag, Malformed> {
        let name = self.name()?;
        let mut attrs = Vec::new();
        let mut seen = BTreeSet::new();
        loop {
            let spaced = self.skip_whitespace();
            let rest = self.rest();
            if rest.starts_with('>') {
                self.at += 1;
                return Ok(StartTag {
                    name,
                    attrs,
                    empty: false,
                });
            }
            if rest.starts_with("/>") {
                self.at += 2;
                return Ok(StartTag {
                    name,
                    attrs,
                    empty: true,
                });
            }
            if !spaced {
                return Err(Malformed);
            }
            let attr = self.name()?;
            self.skip_whitespace();
            self.expect('=')?;
            self.skip_whitespace();
            let rest = self.rest();
            let Some(quote @ ('"' | '\'')) = rest.chars().next() else {
                return Err(Malformed);
            };
            let inside = rest.get(1..).unwrap_or("");
            let length = inside.find(quote).ok_or(Malformed)?;
            let raw = inside.get(..length).unwrap_or("");
            if raw.contains('<') {
                return Err(Malformed);
            }
            let value = decode(raw)?;
            self.at += 1 + length + 1;
            if !seen.insert(attr.clone()) {
                return Err(Malformed);
            }
            attrs.push((attr, value));
        }
    }
}

fn innermost_holds_blocks(stack: &[Frame]) -> bool {
    stack
        .iter()
        .rev()
        .find_map(|frame| match frame {
            Frame::Element { holds_blocks, .. } => Some(*holds_blocks),
            Frame::Mark { .. } => None,
        })
        .unwrap_or(true)
}

fn push_child(stack: &mut [Frame], node: Node) -> Result<(), Malformed> {
    for frame in stack.iter_mut().rev() {
        if let Frame::Element { children, .. } = frame {
            children.push(node);
            return Ok(());
        }
    }
    Err(Malformed)
}

/// The mark a tag spells, if it spells one.
fn mark_key(tag: &str) -> Option<String> {
    if vocab::is_mark(tag) {
        return Some(tag.to_owned());
    }
    tag.strip_prefix(MARK_PREFIX)
        .filter(|key| !key.is_empty())
        .map(str::to_owned)
}

/// A mark's value from its tag's attributes: an object of strings, every
/// key the format lists for the mark present (`null` when left out).
fn mark_value(key: &str, attrs: Vec<(String, String)>) -> Value {
    let mut object: Map<String, Value> = attrs
        .into_iter()
        .map(|(name, value)| (name, Value::from(value)))
        .collect();
    for listed in vocab::mark_keys(key) {
        object.entry(*listed).or_insert(Value::Null);
    }
    Value::Object(object)
}

/// An element's attributes, typed by the vocabulary, with the default of
/// every always-stored attribute the tag leaves out.
fn typed_attrs(name: &str, attrs: Vec<(String, String)>) -> Attrs {
    let mut typed = Attrs::new();
    for (attr, value) in attrs {
        let value = match parse_integer(&value) {
            Some(integer) if vocab::is_number(name, &attr) => Value::from(integer),
            _ => Value::from(value),
        };
        typed.insert(attr, value);
    }
    if let Some(spec) = vocab::spec(name) {
        for attr in spec.attrs {
            if let Some(default) = attr.default {
                typed
                    .entry(attr.name.to_owned())
                    .or_insert_with(|| default.value());
            }
        }
    }
    typed
}

/// An integer written as `-?[0-9]+`.
fn parse_integer(text: &str) -> Option<i64> {
    let digits = text.strip_prefix('-').unwrap_or(text);
    if digits.is_empty() || digits.len() > 19 || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    text.parse().ok()
}

/// Text with its character references replaced: the five named ones and
/// numeric ones (`&#10;`, `&#xA;`). Any other `&` is malformed.
fn decode(raw: &str) -> Result<String, Malformed> {
    if !raw.contains('&') {
        return Ok(raw.to_owned());
    }
    let mut out = String::with_capacity(raw.len());
    let mut rest = raw;
    while let Some(amp) = rest.find('&') {
        out.push_str(rest.get(..amp).unwrap_or(""));
        let after = rest.get(amp + 1..).unwrap_or("");
        let end = after
            .bytes()
            .take(11)
            .position(|byte| byte == b';')
            .ok_or(Malformed)?;
        let entity = after.get(..end).unwrap_or("");
        let c = match entity {
            "amp" => '&',
            "lt" => '<',
            "gt" => '>',
            "quot" => '"',
            "apos" => '\'',
            _ => {
                let number = entity.strip_prefix('#').ok_or(Malformed)?;
                let code = match number.strip_prefix('x') {
                    Some(hex) if !hex.is_empty() && hex.bytes().all(|b| b.is_ascii_hexdigit()) => {
                        u32::from_str_radix(hex, 16).map_err(|_| Malformed)?
                    }
                    None if !number.is_empty() && number.bytes().all(|b| b.is_ascii_digit()) => {
                        number.parse::<u32>().map_err(|_| Malformed)?
                    }
                    Some(_) | None => return Err(Malformed),
                };
                char::from_u32(code).ok_or(Malformed)?
            }
        };
        out.push(c);
        rest = after.get(end + 1..).unwrap_or("");
    }
    out.push_str(rest);
    Ok(out)
}

fn escape_into(out: &mut String, text: &str) {
    for c in text.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            _ => out.push(c),
        }
    }
}

/// An attribute's value as text: a string as it is, an integer in
/// decimal, anything else as its JSON.
fn spell_value(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        Value::Number(number) => vocab::as_integer(value)
            .map_or_else(|| number.to_string(), |integer| integer.to_string()),
        _ => serde_json::to_string(value).unwrap_or_default(),
    }
}

fn write_attr(out: &mut String, name: &str, value: &Value) {
    out.push(' ');
    out.push_str(name);
    out.push_str("=\"");
    escape_into(out, &spell_value(value));
    out.push('"');
}

/// A mark as the XML spells it: its start tag and its tag's name, ranked in
/// the canonical order (the format's marks first, then the others by key).
fn spelled_marks(marks: &Marks) -> Vec<(String, String)> {
    let mut spelled: Vec<(usize, String, String)> = Vec::new();
    for (key, value) in marks {
        let (rank, tag) = if let Some(rank) = vocab::MARK_ORDER.iter().position(|mark| mark == key)
        {
            (rank, key.clone())
        } else if !key.is_empty() && key.chars().all(is_name_char) {
            (vocab::MARK_ORDER.len(), format!("{MARK_PREFIX}{key}"))
        } else {
            continue;
        };
        let mut start = format!("<{tag}");
        if let Some(object) = value.as_object() {
            let mut keys: Vec<&String> = object.keys().collect();
            keys.sort();
            for name in keys {
                if let Some(value) = object.get(name)
                    && !value.is_null()
                    && is_name(name)
                {
                    write_attr(&mut start, name, value);
                }
            }
        }
        start.push('>');
        spelled.push((rank, tag, start));
    }
    spelled.sort();
    spelled
        .into_iter()
        .map(|(_, tag, start)| (start, tag))
        .collect()
}

struct Level<'a> {
    nodes: &'a [Node],
    next: usize,
    /// The marks open at this level: start tag and name, outermost first.
    marks: Vec<(String, String)>,
    close: Option<&'a str>,
    blocks: bool,
}

fn close_marks(out: &mut String, marks: &mut Vec<(String, String)>, keep: usize) {
    while marks.len() > keep {
        if let Some((_, tag)) = marks.pop() {
            out.push_str("</");
            out.push_str(&tag);
            out.push('>');
        }
    }
}

/// Spells nodes with a stack of its own, however deep they nest.
fn write_nodes(out: &mut String, nodes: &[Node], blocks: bool) {
    let mut stack = vec![Level {
        nodes,
        next: 0,
        marks: Vec::new(),
        close: None,
        blocks,
    }];
    while let Some(level) = stack.last_mut() {
        let Some(node) = level.nodes.get(level.next) else {
            close_marks(out, &mut level.marks, 0);
            if let Some(name) = level.close {
                out.push_str("</");
                out.push_str(name);
                out.push('>');
            }
            stack.pop();
            continue;
        };
        level.next += 1;
        match node {
            Node::Text(text) => {
                if text.text.is_empty() {
                    continue;
                }
                let wanted = spelled_marks(&text.marks);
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
                if level.blocks && text.text.chars().all(is_xml_whitespace) {
                    for c in text.text.chars() {
                        let _ = write!(out, "&#x{:X};", u32::from(c));
                    }
                } else {
                    escape_into(out, &text.text);
                }
            }
            Node::Element(element) => {
                // Marks lie on text only, so they stay open across an
                // element with nothing inside: a mark over many runs that
                // elements part is spelled once.
                if has_content(&element.children) || !is_spellable_element(&element.name) {
                    close_marks(out, &mut level.marks, 0);
                }
                let blocks = level.blocks;
                if !is_spellable_element(&element.name) {
                    stack.push(Level {
                        nodes: &element.children,
                        next: 0,
                        marks: Vec::new(),
                        close: None,
                        blocks,
                    });
                    continue;
                }
                out.push('<');
                out.push_str(&element.name);
                for (name, value) in &element.attrs {
                    if is_name(name) {
                        write_attr(out, name, value);
                    }
                }
                if has_content(&element.children) {
                    out.push('>');
                    stack.push(Level {
                        nodes: &element.children,
                        next: 0,
                        marks: Vec::new(),
                        close: Some(&element.name),
                        blocks: holds_blocks(&element.name),
                    });
                } else {
                    out.push_str("/>");
                }
            }
        }
    }
}
