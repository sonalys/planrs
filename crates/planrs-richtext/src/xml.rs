//! The XML text form (DR-0068 (b)): `<rich-text v="1">…</rich-text>`, a
//! spelling of the stored tree that any XML 1.0 parser reads.
//!
//! - Elements are the stored elements and attributes the stored attributes,
//!   typed by the vocabulary (`level="2"` is the integer 2). An attribute
//!   the format lists reads as it does in the tree: one of the wrong type
//!   as its default, or as absent when optional, as is an optional `""`;
//!   an always-stored one left out takes its default.
//! - Marks are elements around text, nested outermost first in the order of
//!   [`crate::MARK_ORDER`]; a known mark reads as its value does (one of
//!   the wrong type as no mark). Marks are spelled around text only: a
//!   mark stays open across a `br`, and every other element, an atom
//!   included, is spelled outside every mark, since an element holds none.
//! - Names are ASCII. A name is spelled as it is when it holds only ASCII
//!   letters, digits, and `-`, starts with a letter, and does not start with
//!   `xml` (in any case); any other byte is `_` and two upper-case hex
//!   digits (`_2B` for `+`), the first byte of a name that does not start
//!   as a plain name included, and the empty name is `_`. An element named
//!   like a mark has its first byte escaped (`_62` is an element `b`). A
//!   mark key the format does not list is `_-` and its escaped bytes when
//!   its value is an object of strings (`<_-b--aB3_2B_2Fx_3DQ>`), and `_--`
//!   and its escaped bytes with the value's JSON in a `json` attribute
//!   otherwise. Only the canonical spelling of a name is read; an end tag
//!   is the start tag's name as written.
//! - Text escapes `&`, `<`, `>`, `"`, and a carriage return; an attribute
//!   value also a tab and a line break. Characters XML 1.0 forbids are
//!   never spelled. Input is normalized as XML normalizes it: a carriage
//!   return (with the line break after it) in text is a line break, and a
//!   tab, line break, or carriage return in an attribute value is a space.
//! - Whitespace between blocks is formatting and is not read; a stored run
//!   of only whitespace there is spelled as character references.
//!
//! The parser is total and all-or-nothing: anything that is not such a
//! document, a malformed one, one holding a character XML 1.0 forbids, or
//! one deeper than its place allows as written or as it reads, reads whole
//! as literal text, the forbidden characters removed. A well-formed one
//! whose runs would carry more mark bytes than the mark budget, or whose
//! canonical form is larger than the size limit, is refused, unless it is
//! too deep as written (seen first). It walks the input once with stacks of
//! its own.

use std::collections::{BTreeMap, BTreeSet};
use std::fmt::Write as _;

use serde_json::{Map, Value};

use crate::Limits;
use crate::canonical::{conform, known_attrs};
use crate::cost::value_size;
use crate::tree::{Element, Marks, Node, Run, Text, depth};
use crate::vocab;

const ROOT: &str = "rich-text";

/// How the spelling of a mark key the format does not list starts, when
/// its value is an object of strings.
const MARK_PREFIX: &str = "_-";

/// How it starts otherwise: the value's JSON is the `json` attribute.
const JSON_MARK_PREFIX: &str = "_--";

const JSON_ATTR: &str = "json";

/// How many times the size limit the marks of a value may carry, all told:
/// each text the parser reads between two tags is charged its marks' keys
/// and values, with [`MARK_OVERHEAD`] bytes for each mark, whether or not
/// it joins the run before it. That bounds the work of building the runs,
/// which compares each text's marks with the run's before it. A canonical
/// form spells each run as one such text, so it is charged no more than
/// any spelling that reads as the same value and reads back; a well-formed
/// input past the budget is refused, and every reader of the value stays
/// within a fixed multiple of the size limit.
pub const MARK_COPY_FACTOR: usize = 16;

/// What one mark on one run counts beside the bytes of its key and value.
pub const MARK_OVERHEAD: usize = 16;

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

/// The input is larger than the size limit, or is a well-formed document
/// whose value is larger than the limits allow (its marks past the mark
/// budget, or its canonical form past the size limit): a writer refuses
/// it, and nothing is stored, as markup or as text.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct TooLarge;

/// Reads a string as rich text when it is a well-formed
/// `<rich-text v="1">` document that fits `limits.max_depth`, as written
/// and as it reads, and as literal text otherwise; refuses input past the
/// size limit and a document past the mark budget or whose canonical form
/// is past the size limit. Of a document both too deep and too large, one
/// too deep as written reads as literal text, and one too deep only as it
/// reads is refused. What it reads spells back as itself: `parse(serialize(value))`
/// is `value`. Nothing recurses.
pub fn parse(input: &str, limits: Limits) -> Result<Parsed, TooLarge> {
    parse_counting(input, limits).0
}

/// How much work [`parse`] does on an input: the parser's own count (every
/// token, every byte passed over, every attribute typed, every byte of
/// marks a run carries), with the reading of the value as conform does for
/// the depth check and the length of its canonical form. For the test that
/// parsing is linear in its input (NFR-RELIABILITY-032), not an API.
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
    // Too deep as written is seen while parsing, and reads as literal text;
    // the sizes are seen next, and refuse the input; too deep as it reads
    // is seen last, and reads as literal text.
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

/// Appends a name's bytes, each byte that is not plain as `_HH`, and the
/// first one too when `escape_first` is set or it is no letter.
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

/// How an element's or an attribute's name is spelled.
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

/// Whether a mark's value is spelled as attributes: an object of strings.
fn is_object_of_strings(value: &Value) -> bool {
    value
        .as_object()
        .is_some_and(|object| object.values().all(Value::is_string))
}

/// How a mark's tag is spelled: a mark of the format by its key, any other
/// key as `_-` (or `_--`, for a value that is not an object of strings) and
/// its escaped bytes.
fn spell_mark_tag(key: &str, value: &Value) -> String {
    if vocab::is_mark(key) {
        return key.to_owned();
    }
    unlisted_mark_tag(key, value)
}

/// How a mark key the format does not list is spelled: `_-` (or `_--`,
/// for a value that is not an object of strings) and its escaped bytes.
/// A key the format lists later keeps this spelling readable: it reads as
/// that listed mark ([`Parser::mark`]).
fn unlisted_mark_tag(key: &str, value: &Value) -> String {
    let mut out = String::from(if is_object_of_strings(value) {
        MARK_PREFIX
    } else {
        JSON_MARK_PREFIX
    });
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
/// Every element the format lists but those whose `holds` is inline or
/// text; an element it does not list keeps its whitespace as text.
fn holds_blocks(name: &str) -> bool {
    vocab::spec(name)
        .is_some_and(|spec| !matches!(spec.holds, vocab::Holds::Inline | vocab::Holds::Text))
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

struct ElementFrame {
    /// The tag as written, which its end tag must repeat.
    tag: String,
    name: String,
    attrs: crate::tree::Attrs,
    children: Vec<Node>,
    holds_blocks: bool,
}

struct MarkFrame {
    tag: String,
    /// The key it set and what that key held before, when it reads as a
    /// mark; the count of the marks it changed.
    set: Option<(String, Option<Value>)>,
    added: usize,
    removed: usize,
}

/// What a start tag opened, in order, for its end tag.
enum Open {
    Element,
    Mark,
}

struct Parser<'a> {
    input: &'a str,
    at: usize,
    max_depth: usize,
    /// A count of the parser's work, for the test that it is linear in the
    /// input (NFR-RELIABILITY-032): every token, every byte passed over,
    /// every attribute typed, and every byte of marks a run carries.
    work: usize,
    /// The bytes of mark values the runs read so far carry, all told, and
    /// how many they may carry. Past the budget, runs are no longer built,
    /// and the input is only checked to be well-formed.
    copied: usize,
    budget: usize,
}

/// What one mark counts on one run.
fn mark_cost(key: &str, value: &Value) -> usize {
    MARK_OVERHEAD + key.len() + value_size(value)
}

impl<'a> Parser<'a> {
    fn new(input: &'a str, limits: Limits) -> Self {
        Self {
            input: input.trim_matches(is_xml_whitespace),
            at: 0,
            max_depth: limits.max_depth,
            work: 0,
            copied: 0,
            budget: limits.max_bytes.saturating_mul(MARK_COPY_FACTOR),
        }
    }

    fn rest(&self) -> &'a str {
        self.input.get(self.at..).unwrap_or("")
    }

    fn building(&self) -> bool {
        self.copied <= self.budget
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
                self.at += 1;
                let tag = self.start_tag()?;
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
                self.at += length;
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
                    // Runs with equal marks are one run, as the spelling
                    // reads them back.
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

    /// The mark a start tag opens: its key, and its value when it reads as
    /// one (a known mark of the wrong type reads as none); nothing for an
    /// element. Only the canonical spelling of a mark is read.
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
                    js_numbers(&mut value);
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
        // A key the format lists, spelled as it was before it was listed,
        // reads as that listed mark, as its value reads; the canonical
        // form spells it as listed.
        if vocab::is_mark(&key) {
            let read = vocab::read_mark(&key, &value);
            return Ok(Some((key, read)));
        }
        Ok(Some((key, Some(value))))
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
            let value = decode(raw, true)?;
            self.at += 1 + length + 1;
            attrs.push((attr, value));
        }
    }
}

/// Attributes as named: each name unescaped from its canonical spelling,
/// each once.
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

/// An element's attributes as the tree holds them: the ones the format
/// lists as they read (typed, the default of an always-stored one supplied,
/// one of the wrong type read as its default or as absent), any other as
/// written.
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

/// An integer written as `-?[0-9]+`.
/// Leading zeros are trimmed before the length is checked, as a
/// character reference's are, so any number of them reads.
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

/// Text with XML's normalization and its character references replaced.
/// A carriage return, with a line break after it, is a line break; in an
/// attribute value a tab, a line break, or a carriage return is a space.
/// References are the five named ones and numeric ones of a character XML
/// allows, with any number of leading zeros; any other `&` is malformed.
fn decode(raw: &str, attribute: bool) -> Result<String, Malformed> {
    let mut out = String::with_capacity(raw.len());
    let mut chars = raw.char_indices().peekable();
    while let Some((at, c)) = chars.next() {
        match c {
            '\r' => {
                if chars.peek().is_some_and(|(_, next)| *next == '\n') {
                    chars.next();
                }
                out.push(if attribute { ' ' } else { '\n' });
            }
            '\t' | '\n' if attribute => out.push(' '),
            '&' => {
                let after = raw.get(at + 1..).unwrap_or("");
                let end = after.find(';').ok_or(Malformed)?;
                let entity = after.get(..end).unwrap_or("");
                out.push(reference(entity)?);
                // Skip the reference and its `;`.
                for _ in 0..=entity.chars().count() {
                    chars.next();
                }
            }
            _ => out.push(c),
        }
    }
    Ok(out)
}

/// The character a reference names, between its `&` and `;`.
fn reference(entity: &str) -> Result<char, Malformed> {
    Ok(match entity {
        "amp" => '&',
        "lt" => '<',
        "gt" => '>',
        "quot" => '"',
        "apos" => '\'',
        _ => {
            let number = entity.strip_prefix('#').ok_or(Malformed)?;
            let (digits, radix, longest) = match number.strip_prefix('x') {
                Some(hex) => (hex, 16, 8),
                None => (number, 10, 10),
            };
            if digits.is_empty() || !digits.chars().all(|c| c.is_digit(radix)) {
                return Err(Malformed);
            }
            let significant = digits.trim_start_matches('0');
            if significant.len() > longest {
                return Err(Malformed);
            }
            let code = if significant.is_empty() {
                0
            } else {
                u32::from_str_radix(significant, radix).map_err(|_| Malformed)?
            };
            char::from_u32(code)
                .filter(|c| !is_forbidden(*c))
                .ok_or(Malformed)?
        }
    })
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
/// ones the format lists as they read, any other as stored.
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

/// The marks of a run as the XML spells them, outermost first: start tag
/// and tag name, in the canonical order (the format's marks first, in their
/// order and as they read, then the others by key, as attributes are by
/// name, and as stored).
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
    // Keys are unique, so the rank and the key order them.
    spelled.sort_unstable_by(|a, b| (a.0, a.1).cmp(&(b.0, b.1)));
    spelled
        .into_iter()
        .map(|(_, _, tag, start)| (start, tag))
        .collect()
}

/// A value's JSON with U+FFFE and U+FFFF, which XML forbids and which JSON
/// writes as they are, as JSON escapes, so the value spells back. Either
/// can only stand in a string of the JSON, where the escape reads as it.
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

/// A value's JSON, compact, with the keys of every object in the order of
/// their bytes, whatever order the value's map keeps.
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
        Value::Number(number) => match js_number(number) {
            Value::Number(held) if held.is_f64() => {
                out.push_str(&ecmascript_number(held.as_f64().unwrap_or(0.0)));
            }
            held => out.push_str(&held.to_string()),
        },
        scalar => out.push_str(&serde_json::to_string(scalar).unwrap_or_default()),
    }
}

/// The largest integer a JavaScript number holds exactly.
const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

/// A number as JavaScript holds it, since Yjs stores a mark's value as
/// JavaScript values: the `f64` nearest it, and a whole one of magnitude at
/// most [`MAX_SAFE_INTEGER`] as that integer (so `2.0` is 2, and `-0` is 0).
fn js_number(number: &serde_json::Number) -> Value {
    let Some(float) = number.as_f64() else {
        return Value::Number(number.clone());
    };
    if float.fract() == 0.0 && float.abs() <= MAX_SAFE_INTEGER {
        // Whole and in range: the conversion is exact.
        #[allow(clippy::cast_possible_truncation)]
        return Value::from(float as i64);
    }
    serde_json::Number::from_f64(float).map_or(Value::Null, Value::Number)
}

/// Reads every number of a `json` attribute's value as JavaScript holds it
/// ([`js_number`]), so what is read spells back as itself. The value's
/// nesting is bounded by the JSON reader's.
fn js_numbers(value: &mut Value) {
    match value {
        Value::Number(number) => *value = js_number(number),
        Value::Array(items) => items.iter_mut().for_each(js_numbers),
        Value::Object(object) => object.values_mut().for_each(js_numbers),
        _ => {}
    }
}

/// A number that is not a safe integer, as ECMAScript's `Number::toString`
/// (and so `JSON.stringify`) spells it: its shortest round-trip digits,
/// plainly from 1e-6 to below 1e21 (`0.000001`, `123456789012345680000`)
/// and in exponent form otherwise (`1e+300`, `1.5e-7`).
fn ecmascript_number(float: f64) -> String {
    if float == 0.0 || !float.is_finite() {
        return "0".to_owned();
    }
    let sign = if float < 0.0 { "-" } else { "" };
    // Rust spells a float's shortest round-trip digits, as ECMAScript picks
    // them: `d.ddd` and the exponent of the first digit.
    let scientific = format!("{:e}", float.abs());
    let (mantissa, exponent) = scientific.split_once('e').unwrap_or((&scientific, "0"));
    let digits: String = mantissa.chars().filter(char::is_ascii_digit).collect();
    let k = i64::try_from(digits.len()).unwrap_or(i64::MAX);
    // The value is 0.digits × 10^n.
    let n = exponent.parse::<i64>().unwrap_or(0) + 1;
    let at = |count: i64| usize::try_from(count).unwrap_or(0);
    let body = if k <= n && n <= 21 {
        format!("{digits}{}", "0".repeat(at(n - k)))
    } else if 0 < n && n <= 21 {
        format!("{}.{}", &digits[..at(n)], &digits[at(n)..])
    } else if -6 < n && n <= 0 {
        format!("0.{}{digits}", "0".repeat(at(-n)))
    } else {
        let power = n - 1;
        let power = if power >= 0 {
            format!("+{power}")
        } else {
            power.to_string()
        };
        if k == 1 {
            format!("{digits}e{power}")
        } else {
            format!("{}.{}e{power}", &digits[..1], &digits[1..])
        }
    };
    format!("{sign}{body}")
}

/// A mark's object as attributes, by key; a `null` is no attribute.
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
    /// The next run of the text at `next`, while one is being spelled.
    run: usize,
    /// The marks open at this level: start tag and name, outermost first.
    marks: Vec<(String, String)>,
    close: Option<String>,
    blocks: bool,
    /// Up to which node the marks a `br` keeps open are already decided:
    /// the `br`s before it keep what the first of them kept.
    decided: usize,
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

/// How many of the open marks an empty `br` keeps open: those the next text
/// that spells anything carries too, past the empty `br`s and the texts
/// that spell nothing on the way; none when an element or the parent's end
/// comes first. Also the index of that next node, before which every `br`
/// keeps the same.
fn kept_across_breaks(level: &Level<'_>) -> (usize, usize) {
    let mut index = level.next;
    while let Some(node) = level.nodes.get(index) {
        match node {
            Node::Element(element) if element.name == "br" && !has_content(&element.children) => {}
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

/// Spells nodes with a stack of its own, however deep they nest.
fn write_nodes(out: &mut String, nodes: &[Node], blocks: bool) {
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
                // Marks are attributes of text, and an element holds none:
                // an atom keeps the marks it was stored with (none), never
                // those of the text before it, so every element is spelled
                // outside the marks. Only an empty `br`, a line break in
                // the text, keeps open the marks the next text carries
                // too: a mark over many lines is spelled once.
                let content = has_content(&element.children);
                if content || element.name != "br" {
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
