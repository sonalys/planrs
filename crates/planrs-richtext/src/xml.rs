//! The XML text form (DR-0068 (b)): `<rich-text v="1">…</rich-text>`, a
//! spelling of the stored tree that any XML 1.0 parser reads.
//!
//! - Elements are the stored elements and attributes the stored attributes,
//!   typed by the vocabulary (`level="2"` is the integer 2); an always
//!   stored attribute left out is supplied with its default. An attribute
//!   the format lists is spelled as it reads: one of the wrong type as its
//!   default, or not at all when optional, as is an optional `""`.
//! - Marks are elements around text, nested outermost first in the order of
//!   [`crate::MARK_ORDER`], and spelled as they read (a known mark of the
//!   wrong type is not spelled); a mark stays open across an element with
//!   nothing inside.
//! - Names are ASCII. A name is spelled as it is when it holds only ASCII
//!   letters, digits, and `-`, and starts with a letter; any other byte is
//!   `_` and two upper-case hex digits (`_2B` for `+`), a leading digit or
//!   `-` included, and the empty name is `_`. An element named like a mark
//!   has its first byte escaped (`_62` is an element `b`). A mark key the
//!   format does not list is `_-` and its escaped bytes
//!   (`_-b--aB3_2B_2Fx_3DQ`), which no element name spells.
//! - Text escapes `&`, `<`, `>`, `"`, and a carriage return; an attribute
//!   value also a tab and a line break. Characters XML 1.0 forbids are
//!   never spelled.
//! - Whitespace between blocks is formatting and is not read; a stored run
//!   of only whitespace there is spelled as character references.
//!
//! The parser is total and all-or-nothing: anything that is not such a
//! document, a malformed one, one holding a character XML 1.0 forbids, one
//! deeper than its place allows as written or as it reads, or one whose
//! runs would carry more mark bytes than its budget, reads whole as
//! literal text, the forbidden characters removed. It walks the input once
//! with a stack of its own.

use std::collections::{BTreeMap, BTreeSet};
use std::fmt::Write as _;

use serde_json::{Map, Value};

use crate::canonical::{conform, known_attrs};
use crate::tree::{Attrs, Element, Marks, Node, Run, Text, depth};
use crate::vocab;
use crate::{Limits, MAX_MARK_NESTING};

const ROOT: &str = "rich-text";

/// How the spelling of a mark key the format does not list starts.
const MARK_PREFIX: &str = "_-";

/// How many times its own size the mark values a parsed value's runs carry
/// may be, all told. A mark covering many runs is copied onto each; past
/// this budget the input reads as literal text, so parsing, the canonical
/// form, and every reader stay linear in the input (NFR-RELIABILITY-032).
pub const MARK_COPY_FACTOR: usize = 16;

/// What the mark budget allows beyond [`MARK_COPY_FACTOR`] times the input.
pub const MARK_COPY_SLACK: usize = 64 * 1024;

/// What a string reads as.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Parsed {
    /// A `<rich-text v="1">` document, and the value it spells.
    RichText(Vec<Node>),
    /// Anything else: the string is literal text, its characters as they
    /// are, markup included, but for the characters XML 1.0 forbids, which
    /// are removed.
    Literal(String),
}

/// The input is larger than the limit: a writer refuses it, and nothing is
/// stored, as markup or as text.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct TooLarge;

/// Reads a string as rich text when it is a well-formed
/// `<rich-text v="1">` document that fits `limits.max_depth`, as written
/// and as it reads, and as literal text otherwise. Time is linear in the
/// input; nothing recurses.
pub fn parse(input: &str, limits: Limits) -> Result<Parsed, TooLarge> {
    if input.len() > limits.max_bytes {
        return Err(TooLarge);
    }
    let mut parser = Parser::new(input, limits.max_depth);
    Ok(match parser.run() {
        Ok(nodes) if depth(&conform(&nodes)) <= limits.max_depth => Parsed::RichText(nodes),
        _ => Parsed::Literal(without_forbidden(input)),
    })
}

/// How much work the parser does on an input, counted as the parser
/// counts it, with the work of reading the value as conform does for the
/// depth check; zero for input over the size limit. For the test that
/// parsing is linear in its input (NFR-RELIABILITY-032), not an API.
#[doc(hidden)]
pub fn parse_work(input: &str, limits: Limits) -> usize {
    if input.len() > limits.max_bytes {
        return 0;
    }
    let mut parser = Parser::new(input, limits.max_depth);
    let Ok(nodes) = parser.run() else {
        return parser.work;
    };
    // The depth check of `parse` reads the value as conform does.
    let (_, checked) = crate::cost::diff_work(|| depth(&conform(&nodes)));
    parser.work + checked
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

/// A character XML 1.0 does not allow in a document: a control character
/// other than a tab, a line break, or a carriage return, and U+FFFE and
/// U+FFFF. planrs never stores one, and readers leave them out.
pub(crate) fn is_forbidden(c: char) -> bool {
    matches!(c, '\u{0}'..='\u{8}' | '\u{B}' | '\u{C}' | '\u{E}'..='\u{1F}' | '\u{FFFE}' | '\u{FFFF}')
}

/// A text without the characters XML 1.0 forbids.
pub(crate) fn without_forbidden(text: &str) -> String {
    if text.chars().any(is_forbidden) {
        text.chars().filter(|c| !is_forbidden(*c)).collect()
    } else {
        text.to_owned()
    }
}

fn is_name_start(byte: u8) -> bool {
    byte.is_ascii_alphabetic() || byte == b'_'
}

fn is_name_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-'
}

/// A byte a name spells as it is.
fn is_plain(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'-'
}

/// Appends a name's bytes, each byte that is not plain (and a first one
/// that is no letter, when `first` is set) as `_HH`.
fn escape_name(out: &mut String, name: &str, first: bool) {
    for (index, byte) in name.bytes().enumerate() {
        let leading = first && index == 0;
        if is_plain(byte) && (!leading || byte.is_ascii_alphabetic()) {
            out.push(char::from(byte));
        } else {
            let _ = write!(out, "_{byte:02X}");
        }
    }
}

/// How an element's or an attribute's name is spelled.
fn spell_name(name: &str, element: bool) -> String {
    if name.is_empty() {
        return "_".to_owned();
    }
    let mut out = String::with_capacity(name.len());
    if element && vocab::is_mark(name) {
        // A mark's name spells the mark; the element's first byte is escaped.
        let (first, rest) = name.split_at(1);
        let _ = write!(
            out,
            "_{:02X}",
            first.as_bytes().first().copied().unwrap_or(0)
        );
        escape_name(&mut out, rest, false);
    } else {
        escape_name(&mut out, name, true);
    }
    out
}

/// How a mark's tag is spelled: a mark of the format by its key, any other
/// key as `_-` and its escaped bytes.
fn spell_mark_tag(key: &str) -> String {
    if vocab::is_mark(key) {
        return key.to_owned();
    }
    let mut out = String::from(MARK_PREFIX);
    escape_name(&mut out, key, false);
    out
}

/// A spelled name's bytes, `_HH` read as the byte; `_` alone is the empty
/// name. Malformed when an escape is not two upper-case hex digits or the
/// bytes are not UTF-8.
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

/// Whether an element holds blocks rather than text, for the whitespace
/// between them.
fn holds_blocks(name: &str) -> bool {
    vocab::spec(name).is_some_and(|spec| !matches!(spec.name, "p" | "h" | "pre"))
}

/// Whether nodes spell anything: an element, or a character XML allows.
fn has_content(nodes: &[Node]) -> bool {
    nodes.iter().any(|node| match node {
        Node::Element(_) => true,
        Node::Text(text) => text
            .runs
            .iter()
            .any(|run| run.text.chars().any(|c| !is_forbidden(c))),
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
    /// every frame of the stack looked at, every byte of marks copied onto
    /// a run, and every attribute typed.
    work: usize,
    /// The bytes of mark values the runs read so far carry, all told, and
    /// how many they may carry.
    copied: usize,
    budget: usize,
}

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
        self.work += self.input.len();
        if !self.rest().starts_with('<') || self.input.chars().any(is_forbidden) {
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
                        if stack.is_empty() {
                            return if open == name && self.rest().is_empty() {
                                Ok(children)
                            } else {
                                Err(Malformed)
                            };
                        }
                        if spell_name(&open, true) != name {
                            return Err(Malformed);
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
                let mark = if vocab::is_mark(&tag.name) {
                    Some(tag.name.clone())
                } else if let Some(body) = tag.name.strip_prefix(MARK_PREFIX) {
                    Some(if body.is_empty() {
                        String::new()
                    } else {
                        unescape(body)?
                    })
                } else {
                    None
                };
                self.work += tag.attrs.len() + 1;
                if let Some(key) = mark {
                    if tag.empty {
                        continue;
                    }
                    nested_marks += 1;
                    if nested_marks > MAX_MARK_NESTING {
                        return Err(Malformed);
                    }
                    let value = mark_value(&key, tag.attrs)?;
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
                    let name = unescape(&tag.name)?;
                    let attrs = typed_attrs(&name, tag.attrs)?;
                    if tag.empty {
                        self.work += nested_marks + 1;
                        push_child(
                            &mut stack,
                            Node::Element(Element {
                                name,
                                attrs,
                                children: Vec::new(),
                            }),
                        )?;
                    } else {
                        elements += 1;
                        stack.push(Frame::Element {
                            holds_blocks: holds_blocks(&name),
                            name,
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
                push_run(
                    &mut stack,
                    Run {
                        text,
                        marks: marks.clone(),
                    },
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

    /// An ASCII name as written: a letter or `_`, then letters, digits,
    /// `_`, and `-`.
    fn name(&mut self) -> Result<String, Malformed> {
        let rest = self.rest();
        if !rest.bytes().next().is_some_and(is_name_start) {
            return Err(Malformed);
        }
        let end = rest
            .bytes()
            .position(|byte| !is_name_byte(byte))
            .unwrap_or(rest.len());
        self.at += end;
        Ok(rest.get(..end).unwrap_or("").to_owned())
    }

    /// A start tag, after its `<`.
    fn start_tag(&mut self) -> Result<StartTag, Malformed> {
        let name = self.name()?;
        let mut attrs = Vec::new();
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

/// Adds a run to the text the innermost element ends with, or to a new
/// text there: the runs between two elements are one Yjs text.
fn push_run(stack: &mut [Frame], run: Run) -> Result<(), Malformed> {
    for frame in stack.iter_mut().rev() {
        if let Frame::Element { children, .. } = frame {
            match children.last_mut() {
                Some(Node::Text(text)) => text.runs.push(run),
                _ => children.push(Node::Text(Text { runs: vec![run] })),
            }
            return Ok(());
        }
    }
    Err(Malformed)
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

/// Attributes as named: each name unescaped, each once.
fn named(attrs: Vec<(String, String)>) -> Result<Vec<(String, String)>, Malformed> {
    let mut seen = BTreeSet::new();
    let mut named = Vec::with_capacity(attrs.len());
    for (spelled, value) in attrs {
        let name = unescape(&spelled)?;
        if !seen.insert(name.clone()) {
            return Err(Malformed);
        }
        named.push((name, value));
    }
    Ok(named)
}

/// A mark's value from its tag's attributes: an object of strings, every
/// key the format lists for the mark present (`null` when left out).
fn mark_value(key: &str, attrs: Vec<(String, String)>) -> Result<Value, Malformed> {
    let mut object: Map<String, Value> = named(attrs)?
        .into_iter()
        .map(|(name, value)| (name, Value::from(value)))
        .collect();
    for listed in vocab::mark_keys(key) {
        object.entry(*listed).or_insert(Value::Null);
    }
    Ok(Value::Object(object))
}

/// An element's attributes, typed by the vocabulary, with the default of
/// every always-stored attribute the tag leaves out.
fn typed_attrs(name: &str, attrs: Vec<(String, String)>) -> Result<Attrs, Malformed> {
    let mut typed = Attrs::new();
    for (attr, value) in named(attrs)? {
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
    Ok(typed)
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
/// numeric ones (`&#10;`, `&#xA;`) of a character XML allows. Any other
/// `&` is malformed.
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
                char::from_u32(code)
                    .filter(|c| !is_forbidden(*c))
                    .ok_or(Malformed)?
            }
        };
        out.push(c);
        rest = after.get(end + 1..).unwrap_or("");
    }
    out.push_str(rest);
    Ok(out)
}

/// Appends text escaped for XML: `&`, `<`, `>`, `"`, and a carriage
/// return (which XML would read as a line break) always; a tab and a line
/// break too in an attribute value (which XML would read as spaces). A
/// character XML forbids is left out.
fn escape_into(out: &mut String, text: &str, attribute: bool) {
    for c in text.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\r' => out.push_str("&#xD;"),
            '\t' if attribute => out.push_str("&#x9;"),
            '\n' if attribute => out.push_str("&#xA;"),
            _ if is_forbidden(c) => {}
            _ => out.push(c),
        }
    }
}

/// A value as attribute text: a string as it is, an integer in decimal,
/// anything else as its JSON.
fn spell_value(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        Value::Number(number) => vocab::as_integer(value)
            .map_or_else(|| number.to_string(), |integer| integer.to_string()),
        _ => serde_json::to_string(value).unwrap_or_default(),
    }
}

fn write_attr(out: &mut String, spelled_name: &str, text: &str) {
    out.push(' ');
    out.push_str(spelled_name);
    out.push_str("=\"");
    escape_into(out, text, true);
    out.push('"');
}

/// An element's attributes as spelled, in the order of their names: the
/// ones the format lists as they read (one of the wrong type as its
/// default, or left out when optional), any other as stored.
fn write_attrs(out: &mut String, element: &Element) {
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

/// The marks of a run as the XML spells them: start tag and tag name,
/// ranked in the canonical order (the format's marks first, as they read,
/// then the others by key, as stored).
fn spelled_marks(marks: &Marks) -> Vec<(String, String)> {
    let mut spelled: Vec<(usize, String, String)> = Vec::new();
    for (key, value) in marks {
        let tag = spell_mark_tag(key);
        let (rank, value) = match vocab::MARK_ORDER.iter().position(|mark| mark == key) {
            Some(rank) => match vocab::read_mark(key, value) {
                Some(read) => (rank, read),
                None => continue,
            },
            None => (vocab::MARK_ORDER.len(), value.clone()),
        };
        let mut start = format!("<{tag}");
        if let Some(object) = value.as_object() {
            let mut keys: Vec<&String> = object.keys().collect();
            keys.sort();
            for name in keys {
                if let Some(value) = object.get(name)
                    && !value.is_null()
                {
                    write_attr(&mut start, &spell_name(name, false), &spell_value(value));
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
    /// The next run of the text at `next - 1`, while one is being spelled.
    run: usize,
    /// The marks open at this level: start tag and name, outermost first.
    marks: Vec<(String, String)>,
    close: Option<String>,
    blocks: bool,
}

/// What the serializer spells next: a run of a text, or an element.
enum Spelled<'a> {
    Run(&'a Run),
    Element(&'a Element),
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
        run: 0,
        marks: Vec::new(),
        close: None,
        blocks,
    }];
    while let Some(level) = stack.last_mut() {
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
                if level.blocks && clean.chars().all(is_xml_whitespace) {
                    for c in clean.chars() {
                        let _ = write!(out, "&#x{:X};", u32::from(c));
                    }
                } else {
                    escape_into(out, &clean, false);
                }
            }
            Spelled::Element(element) => {
                // Marks lie on text only, so they stay open across an
                // element with nothing inside: a mark over many runs that
                // elements part is spelled once.
                let content = has_content(&element.children);
                if content {
                    close_marks(out, &mut level.marks, 0);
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
                    });
                } else {
                    out.push_str("/>");
                }
            }
        }
    }
}
