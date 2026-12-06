//! SPIKE for DR-0074 ("Automation expressions are stored as documents"),
//! not for production: throwaway code kept as the record's evidence, as
//! `web/src/lib/collab/labelsUndo.spike.test.ts` was for DR-0068. Nothing
//! outside this test module uses it. Package E1 replaces it with the
//! expression format in `planrs-richtext` and `dsl/service/document.rs`,
//! and deletes this file.
//!
//! It answers the record's questions with the crate's own checker,
//! scanner, and engine:
//!
//! - (a) a document of Rhai text, value chips, a user, an old value, and a
//!   template generates Rhai that the checker accepts and the engine runs;
//! - (b) the span map puts a problem inside text on its characters, and one
//!   at a node on the node, also inside a template's `code`, which settles
//!   how a `code` is counted (two edges and its content, as `ProseMirror`
//!   counts an inline node that holds content); a node inside a string or
//!   a comment is found; a run's error maps back too;
//! - (c) importing the generated Rhai gives back the document, and Rhai
//!   with chips in strings and comments imports with those left as text.
//!
//! The XML reader here reads only what the writer writes (double quotes,
//! the five named references, `&#xD;`); the format's total, bounded reader
//! is package E1's.

use std::collections::BTreeMap;
use std::ops::Range;

use serde_json::{Value as Json, json};

use super::check::{Rewrite, check, rewrite};
use super::scan::{Address, At, Place, What, names, place, scan};
use super::tokens::Chars;
use crate::dsl::{Env, Severity, Type};
use crate::engine::{self, Bindings};

/// The change's value a `value` node reads: `of` (DR-0074 decision 1).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Of {
    Old,
    Added,
    Removed,
    Edited,
}

impl Of {
    const ALL: [Self; 4] = [Self::Old, Self::Added, Self::Removed, Self::Edited];

    const fn name(self) -> &'static str {
        match self {
            Self::Old => "old",
            Self::Added => "added",
            Self::Removed => "removed",
            Self::Edited => "edited",
        }
    }

    fn read(name: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|of| of.name() == name)
    }
}

/// A `value` node: a chip's ids, and the change's value of it.
#[derive(Debug, Clone, PartialEq, Eq)]
struct ValueNode {
    address: Address,
    of: Option<Of>,
}

/// What code holds: Rhai text and nodes.
#[derive(Debug, Clone, PartialEq, Eq)]
enum Piece {
    Text(String),
    Value(ValueNode),
    Column(String),
    User(String),
}

/// What a `template` holds: literal text, values, and code.
#[derive(Debug, Clone, PartialEq, Eq)]
enum Part {
    Text(String),
    Value(ValueNode),
    Code(Vec<Piece>),
}

/// An expression document: code, or one template.
#[derive(Debug, Clone, PartialEq, Eq)]
enum Document {
    Code(Vec<Piece>),
    Template(Vec<Part>),
}

// ---------------------------------------------------------------- XML

fn escape(text: &str, out: &mut String) {
    for c in text.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\r' => out.push_str("&#xD;"),
            c => out.push(c),
        }
    }
}

/// A value node's attributes, in the order of their names.
fn value_attrs(value: &ValueNode) -> BTreeMap<&'static str, String> {
    let mut attrs = BTreeMap::from([("doc", value.address.document.clone())]);
    match &value.address.at {
        At::Property { property } => {
            attrs.insert("property", property.clone());
        }
        At::Block { block } => {
            attrs.insert("block", block.clone());
        }
        At::Field { block, field } => {
            attrs.insert("block", block.clone());
            attrs.insert("field", field.clone());
        }
        At::Row { block, row } => {
            attrs.insert("block", block.clone());
            attrs.insert("row", row.clone());
        }
        At::Cell { block, row, column } => {
            attrs.insert("block", block.clone());
            attrs.insert("row", row.clone());
            attrs.insert("column", column.clone());
        }
    }
    if let Some(of) = value.of {
        attrs.insert("of", of.name().to_owned());
    }
    attrs
}

fn write_element(name: &str, attrs: &BTreeMap<&str, String>, out: &mut String) {
    out.push('<');
    out.push_str(name);
    for (key, value) in attrs {
        out.push(' ');
        out.push_str(key);
        out.push_str("=\"");
        escape(value, out);
        out.push('"');
    }
    out.push_str("/>");
}

fn write_pieces(pieces: &[Piece], out: &mut String) {
    for piece in pieces {
        match piece {
            Piece::Text(text) => escape(text, out),
            Piece::Value(value) => write_element("value", &value_attrs(value), out),
            Piece::Column(id) => {
                write_element("column", &BTreeMap::from([("id", id.clone())]), out);
            }
            Piece::User(id) => write_element("user", &BTreeMap::from([("id", id.clone())]), out),
        }
    }
}

/// The canonical XML of a document.
fn write(document: &Document) -> String {
    let mut inner = String::new();
    match document {
        Document::Code(pieces) => write_pieces(pieces, &mut inner),
        Document::Template(parts) if parts.is_empty() => inner.push_str("<template/>"),
        Document::Template(parts) => {
            inner.push_str("<template>");
            for part in parts {
                match part {
                    Part::Text(text) => escape(text, &mut inner),
                    Part::Value(value) => write_element("value", &value_attrs(value), &mut inner),
                    Part::Code(pieces) if pieces.is_empty() => inner.push_str("<code/>"),
                    Part::Code(pieces) => {
                        inner.push_str("<code>");
                        write_pieces(pieces, &mut inner);
                        inner.push_str("</code>");
                    }
                }
            }
            inner.push_str("</template>");
        }
    }
    if inner.is_empty() {
        "<expression v=\"1\"/>".to_owned()
    } else {
        format!("<expression v=\"1\">{inner}</expression>")
    }
}

#[derive(Debug)]
enum Token {
    Open {
        name: String,
        attrs: BTreeMap<String, String>,
        empty: bool,
    },
    Close(String),
    Text(String),
}

fn unescape(text: &str) -> Option<String> {
    let mut out = String::new();
    let mut rest = text;
    while let Some(at) = rest.find('&') {
        out.push_str(&rest[..at]);
        let end = rest[at..].find(';')? + at;
        out.push(match &rest[at + 1..end] {
            "amp" => '&',
            "lt" => '<',
            "gt" => '>',
            "quot" => '"',
            "apos" => '\'',
            "#xD" => '\r',
            _ => return None,
        });
        rest = &rest[end + 1..];
    }
    out.push_str(rest);
    Some(out)
}

fn tokens(xml: &str) -> Option<Vec<Token>> {
    let mut tokens = Vec::new();
    let mut rest = xml;
    while !rest.is_empty() {
        if let Some(tag) = rest.strip_prefix('<') {
            let end = tag.find('>')?;
            let inside = &tag[..end];
            rest = &tag[end + 1..];
            if let Some(name) = inside.strip_prefix('/') {
                tokens.push(Token::Close(name.to_owned()));
                continue;
            }
            let (inside, empty) = inside
                .strip_suffix('/')
                .map_or((inside, false), |inside| (inside, true));
            let (name, mut attrs_text) = inside.split_once(' ').unwrap_or((inside, ""));
            let mut attrs = BTreeMap::new();
            while let Some((key, after)) = attrs_text.trim_start().split_once("=\"") {
                let close = after.find('"')?;
                attrs.insert(key.to_owned(), unescape(&after[..close])?);
                attrs_text = &after[close + 1..];
            }
            tokens.push(Token::Open {
                name: name.to_owned(),
                attrs,
                empty,
            });
        } else {
            let end = rest.find('<').unwrap_or(rest.len());
            tokens.push(Token::Text(unescape(&rest[..end])?));
            rest = &rest[end..];
        }
    }
    Some(tokens)
}

fn read_value(attrs: &BTreeMap<String, String>) -> Option<ValueNode> {
    let get = |name: &str| attrs.get(name).cloned();
    let at = if let Some(property) = get("property") {
        At::Property { property }
    } else {
        let block = get("block")?;
        match (get("field"), get("row"), get("column")) {
            (Some(field), None, None) => At::Field { block, field },
            (None, Some(row), None) => At::Row { block, row },
            (None, Some(row), Some(column)) => At::Cell { block, row, column },
            (None, None, None) => At::Block { block },
            _ => return None,
        }
    };
    let of = match attrs.get("of") {
        Some(name) => Some(Of::read(name)?),
        None => None,
    };
    Some(ValueNode {
        address: Address {
            document: get("doc")?,
            at,
        },
        of,
    })
}

/// Code's pieces from `tokens`, up to the `</{close}>` that ends them.
fn read_pieces(tokens: &mut std::slice::Iter<'_, Token>, close: &str) -> Option<Vec<Piece>> {
    let mut pieces = Vec::new();
    loop {
        match tokens.next()? {
            Token::Text(text) => pieces.push(Piece::Text(text.clone())),
            Token::Open {
                name,
                attrs,
                empty: true,
            } => pieces.push(match name.as_str() {
                "value" => Piece::Value(read_value(attrs)?),
                "column" => Piece::Column(attrs.get("id")?.clone()),
                "user" => Piece::User(attrs.get("id")?.clone()),
                _ => return None,
            }),
            Token::Close(name) if name == close => return Some(pieces),
            _ => return None,
        }
    }
}

/// The document an `<expression v="1">` holds; none for anything else (the
/// spike reads only what [`write`] writes).
fn read(xml: &str) -> Option<Document> {
    let tokens = tokens(xml)?;
    let mut tokens = tokens.iter();
    match tokens.next()? {
        Token::Open { name, attrs, empty }
            if name == "expression" && attrs.get("v").map(String::as_str) == Some("1") =>
        {
            if *empty {
                return Some(Document::Code(Vec::new()));
            }
        }
        _ => return None,
    }
    let rest: Vec<&Token> = tokens.clone().collect();
    if let Some(Token::Open { name, empty, .. }) = rest.first()
        && name == "template"
    {
        tokens.next();
        let mut parts = Vec::new();
        if !*empty {
            loop {
                match tokens.next()? {
                    Token::Text(text) => parts.push(Part::Text(text.clone())),
                    Token::Open {
                        name,
                        attrs,
                        empty: true,
                    } if name == "value" => parts.push(Part::Value(read_value(attrs)?)),
                    Token::Open { name, empty, .. } if name == "code" => {
                        parts.push(Part::Code(if *empty {
                            Vec::new()
                        } else {
                            read_pieces(&mut tokens, "code")?
                        }));
                    }
                    Token::Close(name) if name == "template" => break,
                    _ => return None,
                }
            }
        }
        return match tokens.next()? {
            Token::Close(name) if name == "expression" => Some(Document::Template(parts)),
            _ => None,
        };
    }
    read_pieces(&mut tokens, "expression").map(Document::Code)
}

// ---------------------------------------------------------- Generation

/// DR-0070's name of a value's ids.
fn chip_name(address: &Address) -> String {
    let id = |id: &str| id.replace('-', "_");
    let doc = id(&address.document);
    match &address.at {
        At::Property { property } => format!("v_{doc}_prop_{}", id(property)),
        At::Block { block } => format!("v_{doc}_blk_{}", id(block)),
        At::Field { block, field } => format!("v_{doc}_blk_{}_f_{field}", id(block)),
        At::Row { block, row } => format!("v_{doc}_blk_{}_row_{}", id(block), id(row)),
        At::Cell { block, row, column } => format!(
            "v_{doc}_blk_{}_row_{}_col_{}",
            id(block),
            id(row),
            id(column)
        ),
    }
}

fn value_rhai(value: &ValueNode) -> String {
    let name = chip_name(&value.address);
    value
        .of
        .map_or_else(|| name.clone(), |of| format!("{}({name})", of.name()))
}

fn user_rhai(id: &str) -> String {
    format!("user(\"{id}\")")
}

/// One entry of the span map: a range of the generated Rhai (UTF-16
/// units) and the positions it stands for; `linear` when one unit is one
/// position (verbatim text), `node` when it is a node's.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Span {
    rhai: Range<usize>,
    doc: Range<usize>,
    linear: bool,
    node: bool,
}

#[derive(Debug)]
struct Generated {
    rhai: String,
    spans: Vec<Span>,
}

/// Appends Rhai and records what it stands for, counting positions as
/// `ProseMirror` counts the field's document.
struct Writer {
    rhai: String,
    units: usize,
    position: usize,
    spans: Vec<Span>,
}

impl Writer {
    /// Verbatim text: one UTF-16 unit is one position.
    fn linear(&mut self, text: &str) {
        if text.is_empty() {
            return;
        }
        let width = text.encode_utf16().count();
        self.push(text, width, true, false);
    }

    /// Rhai standing for `width` positions whole: a node, an escape, or an
    /// element's edge.
    fn whole(&mut self, text: &str, width: usize, node: bool) {
        self.push(text, width, false, node);
    }

    fn push(&mut self, text: &str, width: usize, linear: bool, node: bool) {
        let units = text.encode_utf16().count();
        self.rhai.push_str(text);
        self.spans.push(Span {
            rhai: self.units..self.units + units,
            doc: self.position..self.position + width,
            linear,
            node,
        });
        self.units += units;
        self.position += width;
    }

    fn pieces(&mut self, pieces: &[Piece]) {
        for piece in pieces {
            match piece {
                Piece::Text(text) => self.linear(text),
                Piece::Value(value) => self.whole(&value_rhai(value), 1, true),
                Piece::Column(id) => {
                    self.whole(&format!("v_col_{}", id.replace('-', "_")), 1, true);
                }
                Piece::User(id) => self.whole(&user_rhai(id), 1, true),
            }
        }
    }

    /// A template's text that is only text: a string literal's body.
    fn string_text(&mut self, text: &str) {
        let mut run = String::new();
        for c in text.chars() {
            let escaped = match c {
                '\\' => "\\\\",
                '"' => "\\\"",
                '\n' => "\\n",
                '\r' => "\\r",
                '\t' => "\\t",
                _ => {
                    run.push(c);
                    continue;
                }
            };
            self.linear(&std::mem::take(&mut run));
            self.whole(escaped, 1, false);
        }
        self.linear(&run);
    }

    /// A template's text before a node (`before_node`) or its end.
    fn template_text(&mut self, text: &str, before_node: bool) {
        let chars: Vec<char> = text.chars().collect();
        let mut run = String::new();
        let mut index = 0;
        while let Some(&c) = chars.get(index) {
            let next = chars.get(index + 1).copied();
            let last = index + 1 == chars.len();
            let escape = match (c, next) {
                ('`', _) => Some(("``", 1, 1)),
                ('$', Some('{')) => Some(("\\${", 2, 2)),
                ('\\', _) if last && before_node => Some(("${\"\\\\\"}", 1, 1)),
                _ => None,
            };
            if let Some((rhai, width, step)) = escape {
                self.linear(&std::mem::take(&mut run));
                self.whole(rhai, width, false);
                index += step;
            } else {
                run.push(c);
                index += 1;
            }
        }
        self.linear(&run);
    }
}

/// The Rhai a document generates, and its span map.
fn generate(document: &Document) -> Generated {
    let mut writer = Writer {
        rhai: String::new(),
        units: 0,
        // The field's document: `doc` then `paragraph` or `template`, whose
        // content starts at 1.
        position: 0,
        spans: Vec::new(),
    };
    match document {
        Document::Code(pieces) => {
            writer.position = 1;
            writer.pieces(pieces);
        }
        Document::Template(parts) if parts.iter().all(|part| matches!(part, Part::Text(_))) => {
            writer.whole("\"", 1, false);
            for part in parts {
                if let Part::Text(text) = part {
                    writer.string_text(text);
                }
            }
            writer.whole("\"", 1, false);
        }
        Document::Template(parts) => {
            writer.whole("`", 1, false);
            for (index, part) in parts.iter().enumerate() {
                match part {
                    Part::Text(text) => {
                        let before_node = parts.get(index + 1).is_some();
                        writer.template_text(text, before_node);
                    }
                    Part::Value(value) => {
                        writer.whole(&format!("${{{}}}", value_rhai(value)), 1, true);
                    }
                    Part::Code(pieces) => {
                        writer.whole("${", 1, false);
                        writer.pieces(pieces);
                        writer.whole("}", 1, false);
                    }
                }
            }
            writer.whole("`", 1, false);
        }
    }
    Generated {
        rhai: writer.rhai,
        spans: writer.spans,
    }
}

/// The positions a range of the generated Rhai (UTF-16 units) stands for:
/// inside verbatim text at the same offset, inside anything else at its
/// start for a start and its end for an end.
fn to_positions(spans: &[Span], range: Range<usize>) -> Range<usize> {
    let start = spans
        .iter()
        .find(|span| span.rhai.start <= range.start && range.start < span.rhai.end)
        .map_or_else(
            || spans.last().map_or(0, |span| span.doc.end),
            |span| {
                if span.linear {
                    span.doc.start + (range.start - span.rhai.start)
                } else {
                    span.doc.start
                }
            },
        );
    if range.is_empty() {
        return start..start;
    }
    let end = spans
        .iter()
        .find(|span| span.rhai.start < range.end && range.end <= span.rhai.end)
        .map_or(start, |span| {
            if span.linear {
                span.doc.start + (range.end - span.rhai.start)
            } else {
                span.doc.end
            }
        });
    start..end
}

/// For each node, in order, its positions and whether it lands in code
/// (DR-0074 decision 4): the place just before its Rhai's last character.
fn nodes_in_code(generated: &Generated) -> Vec<(Range<usize>, bool)> {
    let chars = Chars::new(&generated.rhai);
    generated
        .spans
        .iter()
        .filter(|span| span.node)
        .map(|span| {
            let last = chars.index(span.rhai.end - 1);
            let before = Chars::new(&chars.chars[..last].iter().collect::<String>());
            let code = matches!(place(&before), Place::Code | Place::Interpolation { .. });
            (span.doc.clone(), code)
        })
        .collect()
}

/// The text bytes and the nodes a document holds (DR-0074 decision 5).
fn counted(document: &Document) -> (usize, usize) {
    let pieces = |pieces: &[Piece]| {
        pieces
            .iter()
            .fold((0, 0), |(bytes, nodes), piece| match piece {
                Piece::Text(text) => (bytes + text.len(), nodes),
                _ => (bytes, nodes + 1),
            })
    };
    match document {
        Document::Code(code) => pieces(code),
        Document::Template(parts) => parts
            .iter()
            .fold((0, 0), |(bytes, nodes), part| match part {
                Part::Text(text) => (bytes + text.len(), nodes),
                Part::Value(_) => (bytes, nodes + 1),
                Part::Code(code) => {
                    let (more, inner) = pieces(code);
                    (bytes + more, nodes + 1 + inner)
                }
            }),
    }
}

// -------------------------------------------------------------- Import

fn is_uuid(text: &str) -> bool {
    text.len() == 36
        && text.bytes().enumerate().all(|(index, byte)| match index {
            8 | 13 | 18 | 23 => byte == b'-',
            _ => matches!(byte, b'0'..=b'9' | b'a'..=b'f'),
        })
}

/// Code's pieces from Rhai text, read once by the scanner: each value
/// chip, column chip, `user("<id>")`, and change's call around a chip alone,
/// in code, lifted into its node; the rest left as text (DR-0074 decision 6).
fn import_code(rhai: &str) -> Vec<Piece> {
    let mut lifts: Vec<(Range<usize>, Piece)> = Vec::new();
    for found in scan(rhai) {
        match found.what {
            What::Value(address) => {
                let bytes = found.bytes;
                let after = rhai[bytes.end..].starts_with(')');
                let call = Of::ALL.into_iter().find(|of| {
                    rhai[..bytes.start].ends_with(&format!("{}(", of.name()))
                        && after
                        && !rhai[..bytes.start - of.name().len() - 1]
                            .ends_with(|c: char| c == '.' || c == '_' || c.is_alphanumeric())
                });
                let (range, of) = call.map_or_else(
                    || (bytes.clone(), None),
                    |of| (bytes.start - of.name().len() - 1..bytes.end + 1, Some(of)),
                );
                lifts.push((range, Piece::Value(ValueNode { address, of })));
            }
            What::Column { column } => lifts.push((found.bytes, Piece::Column(column))),
            What::Old { .. } => {}
        }
    }
    let chars = Chars::new(rhai);
    let mut byte_at = Vec::with_capacity(chars.chars.len() + 1);
    let mut byte = 0;
    for c in &chars.chars {
        byte_at.push(byte);
        byte += c.len_utf8();
    }
    byte_at.push(byte);
    names(&chars, |start, end| {
        let (from, to) = (byte_at[start], byte_at[end]);
        if &rhai[from..to] != "user" || rhai[..from].trim_end().ends_with('.') {
            return;
        }
        let Some(id) = rhai[to..]
            .strip_prefix("(\"")
            .and_then(|rest| rest.get(..36))
            .filter(|id| is_uuid(id) && rhai[to + 38..].starts_with("\")"))
        else {
            return;
        };
        lifts.push((from..to + 40, Piece::User(id.to_owned())));
    });
    lifts.sort_by_key(|(range, _)| range.start);
    let mut pieces = Vec::new();
    let mut last = 0;
    for (range, piece) in lifts {
        if range.start > last {
            pieces.push(Piece::Text(rhai[last..range.start].to_owned()));
        }
        pieces.push(piece);
        last = range.end;
    }
    if last < rhai.len() {
        pieces.push(Piece::Text(rhai[last..].to_owned()));
    }
    pieces
}

/// A template from Rhai that is one string literal or one template; none
/// otherwise (DR-0074 decision 6, the field's switch back to text).
fn import_template(rhai: &str) -> Option<Vec<Part>> {
    let mut parts: Vec<Part> = Vec::new();
    let mut text = String::new();
    if let Some(inner) = rhai
        .strip_prefix('"')
        .and_then(|rest| rest.strip_suffix('"'))
    {
        let mut chars = inner.chars();
        while let Some(c) = chars.next() {
            match c {
                '"' => return None,
                '\\' => text.push(match chars.next()? {
                    'n' => '\n',
                    'r' => '\r',
                    't' => '\t',
                    other => other,
                }),
                c => text.push(c),
            }
        }
        if !text.is_empty() {
            parts.push(Part::Text(text));
        }
        return Some(parts);
    }
    let inner: Vec<char> = rhai
        .strip_prefix('`')
        .and_then(|rest| rest.strip_suffix('`'))?
        .chars()
        .collect();
    let mut index = 0;
    while let Some(&c) = inner.get(index) {
        let next = inner.get(index + 1).copied();
        match (c, next) {
            ('`', Some('`')) => {
                text.push('`');
                index += 2;
            }
            ('`', _) => return None,
            ('\\', Some('$')) if inner.get(index + 2) == Some(&'{') => {
                text.push_str("${");
                index += 3;
            }
            ('$', Some('{')) => {
                // The interpolation's code, to its own closing brace.
                let start = index + 2;
                let mut depth = 1;
                let mut at = start;
                let mut string = false;
                while depth > 0 {
                    let c = *inner.get(at)?;
                    if string {
                        if c == '\\' {
                            at += 1;
                        } else if c == '"' {
                            string = false;
                        }
                    } else {
                        match c {
                            '"' => string = true,
                            '{' => depth += 1,
                            '}' => depth -= 1,
                            _ => {}
                        }
                    }
                    at += 1;
                }
                let code: String = inner[start..at - 1].iter().collect();
                index = at;
                if code == "\"\\\\\"" {
                    text.push('\\');
                    continue;
                }
                if !text.is_empty() {
                    parts.push(Part::Text(std::mem::take(&mut text)));
                }
                let pieces = import_code(&code);
                parts.push(match pieces.as_slice() {
                    [Piece::Value(value)] => Part::Value(value.clone()),
                    _ => Part::Code(pieces),
                });
            }
            (c, _) => {
                text.push(c);
                index += 1;
            }
        }
    }
    if !text.is_empty() {
        parts.push(Part::Text(text));
    }
    Some(parts)
}

// --------------------------------------------------------------- Tests

/// 2026-12-03 12:00 UTC.
const NOON: i64 = 1_796_299_200_000;
const DOC: &str = "0190a000-0000-7000-8000-00000000d0c1";
const STATUS: &str = "0190a000-0000-7000-8000-00000000a001";
const ASSIGNEES: &str = "0190a000-0000-7000-8000-00000000a002";
const NOTES: &str = "0190a000-0000-7000-8000-00000000a003";
const PROGRESS: &str = "0190a000-0000-7000-8000-00000000a004";
const TASKS: &str = "0190a000-0000-7000-8000-0000000b10c1";
const COLUMN: &str = "0190a000-0000-7000-8000-00000000c011";
const ANA: &str = "0190a000-0000-7000-8000-0000000000a1";

fn property(id: &str) -> ValueNode {
    ValueNode {
        address: Address {
            document: DOC.to_owned(),
            at: At::Property {
                property: id.to_owned(),
            },
        },
        of: None,
    }
}

fn old(value: ValueNode) -> ValueNode {
    ValueNode {
        of: Some(Of::Old),
        ..value
    }
}

fn text(text: &str) -> Piece {
    Piece::Text(text.to_owned())
}

fn name(id: &str) -> String {
    chip_name(&property(id).address)
}

/// The types the documents give each value the spike's documents name.
fn env() -> Env {
    Env::from([
        (name(STATUS), Type::String),
        (name(NOTES), Type::String),
        (name(PROGRESS), Type::Integer),
        (
            name(ASSIGNEES),
            Type::List {
                item: Some(Box::new(Type::User)),
            },
        ),
        (
            "row".to_owned(),
            Type::Record {
                fields: BTreeMap::from([(
                    format!("v_col_{}", COLUMN.replace('-', "_")),
                    Type::String,
                )]),
            },
        ),
    ])
}

/// `to_run`'s rewrite of generated Rhai (a `sum`'s zero, a plugin call,
/// and, since DR-0071's package L1, `truthy(…)` around a value read where a
/// boolean is needed), with where each piece of it comes from.
fn rewritten(rhai: &str, env: &Env) -> Rewrite {
    rewrite(rhai, env, &crate::plugins::catalog())
}

/// Runs generated Rhai as a run does: `to_run`'s rewrite, then the engine
/// with every value of `env` bound.
fn run(rhai: &str, env: &Env, values: &[(String, Json)]) -> Result<Json, String> {
    let rewritten = rewritten(rhai, env);
    let ast = engine::compile(
        &Bindings::names(values.iter().map(|(name, _)| name.as_str())),
        &rewritten.text,
    )?;
    let mut bindings = Bindings::values(
        values
            .iter()
            .map(|(name, value)| (name.clone(), value.clone(), env[name].clone())),
        NOON,
        &json!({ "kind": "schedule", "handle": "" }),
        (json!({}), Type::Dict),
    )?;
    engine::run_budget(|| engine::evaluate(&mut bindings, &ast))
}

/// A run's error, and the positions of the document it lands on (DR-0074
/// decision 9): Rhai's line and character in the text the run compiled, the
/// character of the generated Rhai it comes from through `to_run`'s
/// rewrite, its UTF-16 offset there, then the span map.
fn error_positions(generated: &Generated, env: &Env) -> (String, Range<usize>) {
    let rewritten = rewritten(&generated.rhai, env);
    let error = run(&generated.rhai, env, &values()).unwrap_err();
    let (line, column) = error
        .rsplit_once("(line ")
        .and_then(|(_, place)| place.trim_end_matches(')').split_once(", position "))
        .and_then(|(line, column)| {
            Some((line.parse::<usize>().ok()?, column.parse::<usize>().ok()?))
        })
        .unwrap_or_else(|| panic!("no place in {error:?}"));
    // Rhai's lines end at a line feed; its positions count characters from 1.
    let run: Vec<char> = rewritten.text.chars().collect();
    let mut index = 0;
    let mut at = (1, 1);
    while index < run.len() && at != (line, column) {
        at = if run[index] == '\n' {
            (at.0 + 1, 1)
        } else {
            (at.0, at.1 + 1)
        };
        index += 1;
    }
    let written = rewritten.written_at(index);
    let chars = Chars::new(&generated.rhai);
    let units = chars.offset(written)..chars.offset(written + 1);
    (error, to_positions(&generated.spans, units))
}

fn values() -> Vec<(String, Json)> {
    vec![
        (name(STATUS), json!("Done")),
        (name(NOTES), json!("N")),
        (name(PROGRESS), json!(40)),
        (name(ASSIGNEES), json!([ANA])),
        (
            "row".to_owned(),
            json!({ format!("v_col_{}", COLUMN.replace('-', "_")): "Blocked" }),
        ),
    ]
}

/// A condition: text, a chip, an old value, a user, and a Rhai template
/// holding a chip.
fn condition() -> Document {
    Document::Code(vec![
        Piece::Value(property(STATUS)),
        text(" != "),
        Piece::Value(old(property(STATUS))),
        text(" && "),
        Piece::Value(property(ASSIGNEES)),
        text(".contains("),
        Piece::User(ANA.to_owned()),
        text(") && `Status: ${"),
        Piece::Value(property(STATUS)),
        text("}` == \"Status: Done\""),
    ])
}

/// A text value typed as text: a chip, an old value, the escapes, and an
/// interpolation of code holding a row's field.
fn shipped() -> Document {
    Document::Template(vec![
        Part::Text("Shipped: ".to_owned()),
        Part::Value(property(NOTES)),
        Part::Text(" (was ".to_owned()),
        Part::Value(old(property(STATUS))),
        Part::Text(") `q` ${lit} \\".to_owned()),
        Part::Code(vec![text("row."), Piece::Column(COLUMN.to_owned())]),
    ])
}

/// The canonical XML of [`shipped`], which the web spike
/// (`expressionDocument.spike.test.ts`) reads too.
const SHIPPED_XML: &str = concat!(
    "<expression v=\"1\"><template>Shipped: ",
    "<value doc=\"0190a000-0000-7000-8000-00000000d0c1\" property=\"0190a000-0000-7000-8000-00000000a003\"/>",
    " (was ",
    "<value doc=\"0190a000-0000-7000-8000-00000000d0c1\" of=\"old\" property=\"0190a000-0000-7000-8000-00000000a001\"/>",
    ") `q` ${lit} \\<code>row.<column id=\"0190a000-0000-7000-8000-00000000c011\"/></code>",
    "</template></expression>",
);

// (a) A document generates Rhai the checker accepts and the engine runs,
// and its XML reads back as itself.
#[test]
fn a_document_generates_rhai_the_checker_accepts_and_the_engine_runs() {
    let env = env();
    let condition = generate(&condition());
    let s = name(STATUS);
    let a = name(ASSIGNEES);
    assert_eq!(
        condition.rhai,
        format!(
            "{s} != old({s}) && {a}.contains(user(\"{ANA}\")) && `Status: ${{{s}}}` == \"Status: Done\""
        )
    );
    let checked = check(&condition.rhai, &env, Some(&Type::Boolean));
    assert_eq!(checked.diagnostics, []);
    assert!(checked.understood);
    // Every operand of `&&` is a boolean, so `to_run` writes no `truthy(…)`
    // (DR-0071 L1), and `old(<chip>)` runs as nothing until DR-0070's
    // package 2 binds it, so `"Done" != ()` holds.
    assert_eq!(rewritten(&condition.rhai, &env).text, condition.rhai);
    assert_eq!(run(&condition.rhai, &env, &values()), Ok(json!(true)));

    let shipped_doc = shipped();
    let shipped = generate(&shipped_doc);
    let n = name(NOTES);
    let col = format!("v_col_{}", COLUMN.replace('-', "_"));
    assert_eq!(
        shipped.rhai,
        format!(
            "`Shipped: ${{{n}}} (was ${{old({s})}}) ``q`` \\${{lit}} ${{\"\\\\\"}}${{row.{col}}}`"
        )
    );
    let checked = check(&shipped.rhai, &env, Some(&Type::String));
    assert_eq!(checked.diagnostics, []);
    assert!(checked.understood);
    assert_eq!(
        run(&shipped.rhai, &env, &values()),
        Ok(json!("Shipped: N (was ) `q` ${lit} \\Blocked"))
    );

    // A template of text only is a string literal.
    let plain = generate(&Document::Template(vec![Part::Text(
        "Done \"now\"\n\tok \\".to_owned(),
    )]));
    assert_eq!(plain.rhai, "\"Done \\\"now\\\"\\n\\tok \\\\\"");
    assert_eq!(
        run(&plain.rhai, &env, &values()),
        Ok(json!("Done \"now\"\n\tok \\"))
    );

    // One document, one Rhai; the XML is canonical and reads back.
    assert_eq!(generate(&shipped_doc).rhai, shipped.rhai);
    assert_eq!(write(&shipped_doc), SHIPPED_XML);
    assert_eq!(read(SHIPPED_XML), Some(shipped_doc));
    assert_eq!(
        read(&write(&condition_doc_with_xml_text())),
        Some(condition_doc_with_xml_text())
    );
    assert_eq!(
        read("<expression v=\"1\"/>"),
        Some(Document::Code(Vec::new()))
    );
}

/// A condition whose Rhai holds what XML escapes: `<`, `&&`, `"`, and a
/// carriage return.
fn condition_doc_with_xml_text() -> Document {
    Document::Code(vec![
        Piece::Value(property(PROGRESS)),
        text(" < 3 && \"a\" != \"b\"\r\n// done"),
    ])
}

// (b) Problems and errors land on the node or the characters they come
// from; positions are the field's (`ProseMirror`'s).
#[test]
fn problems_map_to_the_node_or_the_text_they_come_from() {
    let env = env();
    let positions = |document: &Document, expected: Option<&Type>| {
        let generated = generate(document);
        check(&generated.rhai, &env, expected)
            .diagnostics
            .iter()
            .map(|diagnostic| {
                (
                    to_positions(&generated.spans, diagnostic.from..diagnostic.to),
                    diagnostic.severity,
                )
            })
            .collect::<Vec<_>>()
    };

    // A type error inside a text run lands on its characters: the text
    // " > 0 && " is positions 2–10, so `1 - "a"` is 10–17.
    let in_text = Document::Code(vec![
        Piece::Value(property(PROGRESS)),
        text(" > 0 && 1 - \"a\" > 0"),
    ]);
    assert_eq!(positions(&in_text, None), [(10..17, Severity::Error)]);

    // A missing value is told at its node, position 1 whole.
    let gone = "0190a000-0000-7000-8000-00000000ffff";
    let missing = Document::Code(vec![Piece::Value(property(gone)), text(" == \"a\"")]);
    assert_eq!(positions(&missing, None), [(1..2, Severity::Error)]);

    // A wrong type at a node: the problem covers the node and the text.
    let at_node = Document::Code(vec![Piece::Value(property(STATUS)), text(" * 2")]);
    assert_eq!(
        positions(&at_node, Some(&Type::Integer)),
        [(1..6, Severity::Error)]
    );

    // Inside a template's `code`: counted as two edges and its content,
    // the column is position 37, inside the code at 32–39. Counted as one
    // atom, it could only be told on the whole code.
    let shipped = generate(&shipped());
    let node_positions: Vec<Range<usize>> = shipped
        .spans
        .iter()
        .filter(|span| span.node)
        .map(|span| span.doc.clone())
        .collect();
    assert_eq!(node_positions, [10..11, 17..18, 37..38]);
    // The ASCII Rhai's UTF-16 units are its bytes.
    let code_edges: Vec<Range<usize>> = shipped
        .spans
        .iter()
        .filter(|span| matches!(&shipped.rhai[span.rhai.clone()], "${" | "}"))
        .map(|span| span.doc.clone())
        .collect();
    assert_eq!(code_edges, [32..33, 38..39]);
    let mut no_column = env.clone();
    no_column.insert(
        "row".to_owned(),
        Type::Record {
            fields: BTreeMap::new(),
        },
    );
    let found = check(&shipped.rhai, &no_column, None);
    let mapped: Vec<Range<usize>> = found
        .diagnostics
        .iter()
        .map(|diagnostic| to_positions(&shipped.spans, diagnostic.from..diagnostic.to))
        .collect();
    assert_eq!(mapped, vec![37..38]);

    // A node inside a string or a comment of the Rhai around it reads
    // nothing: one look at the generated Rhai finds it.
    let in_string = Document::Code(vec![
        text("\"hello "),
        Piece::Value(property(STATUS)),
        text("\" == \"x\" && 1 /* "),
        Piece::User(ANA.to_owned()),
        text(" */ == 1 && "),
        Piece::Value(property(STATUS)),
        text(" == \"a\""),
    ]);
    assert_eq!(
        nodes_in_code(&generate(&in_string)),
        [(8..9, false), (26..27, false), (39..40, true)]
    );
    assert!(
        nodes_in_code(&generate(&condition()))
            .iter()
            .all(|(_, code)| *code)
    );
    assert!(nodes_in_code(&shipped).iter().all(|(_, code)| *code));

    // A run's error: Rhai says where in the text it ran (its line and
    // character), which maps back onto the text it comes from. No rewrite
    // here (indexing is Rhai the checker does not read, so `to_run` leaves
    // it as written): Rhai points at the index `5`, and " > [1, 2][5]"
    // starts at position 2.
    let failing = Document::Code(vec![Piece::Value(property(PROGRESS)), text(" > [1, 2][5]")]);
    let generated = generate(&failing);
    assert_eq!(rewritten(&generated.rhai, &env).text, generated.rhai);
    let (error, at) = error_positions(&generated, &env);
    assert_eq!(at, 12..13, "{error}");
    // On a second line, after a character of two UTF-16 units, and after
    // the `truthy(` `to_run` writes before it (Notes is text read by `&&`):
    // Rhai says "(line 2, position 18)", counting the emoji as one
    // character, and the `/` is UTF-16 unit 22 of the text, which starts
    // at position 2.
    let failing = Document::Code(vec![
        Piece::Value(property(NOTES)),
        text(" &&\n  \"\u{1F600}\" != \"\" && 1 / 0 > 0"),
    ]);
    let generated = generate(&failing);
    assert!(rewritten(&generated.rhai, &env).text.starts_with("truthy("));
    let (error, at) = error_positions(&generated, &env);
    assert!(error.contains("(line 2, "), "{error}");
    assert_eq!(at, 24..25, "{error}");
}

// (c) The generated Rhai imports back as the document; Rhai written by
// hand imports with only code lifted.
#[test]
fn importing_the_generated_rhai_gives_the_document_back() {
    let Document::Code(pieces) = condition() else {
        unreachable!()
    };
    assert_eq!(import_code(&generate(&condition()).rhai), pieces);
    let Document::Template(parts) = shipped() else {
        unreachable!()
    };
    assert_eq!(import_template(&generate(&shipped()).rhai), Some(parts));
    let plain = vec![Part::Text("Done \"now\"\n\tok \\".to_owned())];
    assert_eq!(
        import_template(&generate(&Document::Template(plain.clone())).rhai),
        Some(plain)
    );
    // The change's other values lift as `old` does.
    let added = vec![
        Piece::Value(ValueNode {
            address: Address {
                document: DOC.to_owned(),
                at: At::Block {
                    block: TASKS.to_owned(),
                },
            },
            of: Some(Of::Added),
        }),
        text(".count() > 0"),
    ];
    assert_eq!(
        import_code(&generate(&Document::Code(added.clone())).rhai),
        added
    );

    // By hand: a chip in a string and in a comment, and a method named
    // `user`, stay text; what is lifted generates the same Rhai.
    let s = name(STATUS);
    let written = format!(
        "{s} == \"{s}\" /* {s} */ && x.user(\"{ANA}\") == user(\"{ANA}\") && old ({s}) == 1"
    );
    let imported = import_code(&written);
    assert_eq!(
        imported,
        [
            Piece::Value(property(STATUS)),
            text(&format!(" == \"{s}\" /* {s} */ && x.user(\"{ANA}\") == ")),
            Piece::User(ANA.to_owned()),
            text(" && old ("),
            Piece::Value(property(STATUS)),
            text(") == 1"),
        ]
    );
    assert_eq!(generate(&Document::Code(imported)).rhai, written);
    // Only one literal or one template is a template.
    assert_eq!(import_template(&format!("`a` + {s}")), None);
}

// The limits are counted on the document: 64 values and 136 bytes of text
// generate Rhai of more than twice the 2,048 bytes `FR-AUTO-124` counts
// today. Rhai's own nesting limit still applies to what the text writes:
// the same 64 values joined by 63 `+` are refused as too complex.
#[test]
fn limits_count_the_document_not_the_generated_rhai() {
    let listed = |separator: &str, open: &str, close: &str| {
        let mut pieces = vec![text(open)];
        for index in 0..64 {
            if index > 0 {
                pieces.push(text(separator));
            }
            pieces.push(Piece::Value(property(PROGRESS)));
        }
        pieces.push(text(close));
        Document::Code(pieces)
    };
    let document = listed(", ", "[", "].count()");
    assert_eq!(counted(&document), (136, 64));
    assert_eq!(counted(&shipped()), (33, 4));
    let generated = generate(&document);
    assert!(generated.rhai.len() > 2 * crate::MAX_EXPRESSION_BYTES);
    assert_eq!(
        check(&generated.rhai, &env(), Some(&Type::Integer)).diagnostics,
        []
    );
    let sum = generate(&listed(" + ", "", ""));
    let found = check(&sum.rhai, &env(), Some(&Type::Integer)).diagnostics;
    assert_eq!(
        found
            .iter()
            .map(|diagnostic| diagnostic.message.as_str())
            .collect::<Vec<_>>(),
        ["Expression exceeds maximum complexity"]
    );
}
