//! Expressions as documents (DR-0074 decisions 4–6): the Rhai a document
//! of the expression format stands for, generated with a map of where
//! each part of it comes from; the limits counted on the document; the
//! check that its nodes and the Rhai's chips and calls agree both ways;
//! and the import of pasted Rhai into a document.
//!
//! - **Generation** is a pure function of the document and of the name of
//!   the For each's item it is read in, one pass: code text is copied, a
//!   `value` is DR-0070's name of its ids (`v_<doc>_prop_<property>`, its
//!   hyphens `_`) or the change's call around it (`old(v_…)`), a `column`
//!   `v_col_<id>`, a `user` `user("<id>")`, an `item` `<item>.<field>`
//!   (`old(<item>.<field>)`); a template of text only is a string literal,
//!   any other a Rhai template with its text escaped.
//! - **The span map** pairs each range of the generated Rhai (UTF-16
//!   units, as the checker counts) with the positions of the document it
//!   stands for (decision 3), linear for text and whole for a node, an
//!   escape, or the syntax a template or a `code` adds.
//! - **The two-way check**: one walk of the scanner over the generated
//!   Rhai; each node must be exactly one chip or call it finds (or, an
//!   `item`, names in code joined to nothing), and each chip or call it
//!   finds exactly one node (`FR-AUTO-212`, `FR-AUTO-213`).
//! - **Import** reads pasted Rhai once with the scanner, lifting what
//!   spells a node into the node and leaving the rest as text; text
//!   holding a character XML forbids is refused (`FR-AUTO-209`,
//!   `FR-AUTO-220`). It serves a paste and the lifting of text as the
//!   writer types, nothing stored. Text past [`MAX_IMPORT_BYTES`] and an
//!   item name that is none ([`is_item_name`]) are refused before
//!   anything is read.
//! - **Checking, completing, and running a document** (DR-0074 decisions
//!   7 and 9, package E2): [`check_document`] (the limits, the two-way
//!   check, and the checker, every problem in positions, and the values
//!   the document reads, [`values`]), [`complete_document`] (where the
//!   caret is, and the completer's offers in positions), and
//!   [`run_document`] (a run's error placed through decision 9's four
//!   steps: [`rhai_index`], `to_run`'s edits, UTF-16 units, the span map).

use std::collections::{BTreeMap, HashMap, HashSet};
use std::ops::Range;

use planrs_richtext::expression::{
    Expression, ItemField, ItemNode, MAX_INPUT_BYTES, Of, Part, Piece, ValueAt, ValueNode,
    is_field_name, is_forbidden,
};

use super::scan::{
    Address, At, Edge, EdgeAt, Name, What, charge, column_chip, scan_with_names, template_edges,
    value_chip,
};

use super::check::{Plugins, Rewrite, check_with, read_rule, rewrite};
use super::complete::{complete_rule_with_labels, complete_with_labels};
use super::header::placed;
pub use super::places::rhai_index;
use super::scan::{Place, place};
use super::scope::{Parts, Rule, called, unread};
use super::tokens::{Chars, is_name_char};
use crate::dsl::{Completion, CompletionKind, Diagnostic, Env, Severity, Type};
use crate::engine::{self, Bindings, Placed};
use crate::plugins::PluginCatalog;

/// How many bytes of text (code text and a template's text, in UTF-8) an
/// expression's document holds at most (DR-0074 decision 5); a node counts
/// none.
pub const MAX_TEXT_BYTES: usize = 2_048;

/// How many nodes (`value`, `column`, `user`, `item`, `code`) an
/// expression's document holds at most (DR-0074 decision 5).
pub const MAX_NODES: usize = 64;

/// A limit of DR-0074 decision 5 a document is past.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Limit {
    /// More than [`MAX_TEXT_BYTES`] bytes of text: how many.
    Text { bytes: usize },
    /// More than [`MAX_NODES`] nodes: how many.
    Nodes { count: usize },
}

impl Limit {
    /// How a writer is told (`FR-AUTO-211`).
    #[must_use]
    pub fn message(self) -> String {
        match self {
            Self::Text { .. } => {
                format!("an expression holds at most {MAX_TEXT_BYTES} bytes of text")
            }
            Self::Nodes { .. } => {
                format!(
                    "an expression holds at most {MAX_NODES} values, users, fields, and pieces of code"
                )
            }
        }
    }
}

/// Whether a document is within DR-0074 decision 5's limits, counted on
/// the document before anything else reads it.
///
/// # Errors
///
/// The first [`Limit`] it is past: its text, then its nodes.
pub fn within_limits(document: &Expression) -> Result<(), Limit> {
    let bytes = document.text_bytes();
    if bytes > MAX_TEXT_BYTES {
        return Err(Limit::Text { bytes });
    }
    let count = document.nodes();
    if count > MAX_NODES {
        return Err(Limit::Nodes { count });
    }
    Ok(())
}

// ------------------------------------------------------------ Names

fn underscored(id: &str) -> String {
    id.replace('-', "_")
}

/// DR-0070's name of a value's ids, which the checker, the runner's
/// bindings, and the header's grammar read: generated, never stored.
#[must_use]
pub fn value_name(value: &ValueNode) -> String {
    let doc = underscored(&value.doc);
    match &value.at {
        ValueAt::Property { property } => format!("v_{doc}_prop_{}", underscored(property)),
        ValueAt::Block { block } => format!("v_{doc}_blk_{}", underscored(block)),
        ValueAt::Field { block, field } => format!("v_{doc}_blk_{}_f_{field}", underscored(block)),
        ValueAt::Row { block, row } => {
            format!(
                "v_{doc}_blk_{}_row_{}",
                underscored(block),
                underscored(row)
            )
        }
        ValueAt::Cell { block, row, column } => format!(
            "v_{doc}_blk_{}_row_{}_col_{}",
            underscored(block),
            underscored(row),
            underscored(column)
        ),
    }
}

/// DR-0070's name of a row's field by its column's id.
#[must_use]
pub fn column_name(id: &str) -> String {
    format!("v_col_{}", underscored(id))
}

/// A `value`'s Rhai: its name, or the change's call around it.
fn value_rhai(value: &ValueNode) -> String {
    let name = value_name(value);
    value
        .of
        .map_or_else(|| name.clone(), |of| format!("{}({name})", of.name()))
}

fn user_rhai(id: &str) -> String {
    format!("user(\"{id}\")")
}

/// Whether `name` can be a For each's item name in the Rhai generation
/// writes and import reads: an ASCII name the scanner reads as one
/// (`[A-Za-z_][A-Za-z0-9_]*`), at most 64 bytes, as a field's name. Any
/// other is refused: generation reads its `item` nodes as outside a For
/// each, and import refuses the text ([`ImportError::ItemName`]), so no
/// item name is ever written into the Rhai but one.
#[must_use]
pub fn is_item_name(name: &str) -> bool {
    is_field_name(name)
}

/// An `item`'s Rhai, in the For each whose item is named `item`.
fn item_rhai(item: &str, node: &ItemNode) -> String {
    let field = match &node.field {
        ItemField::Field(field) => field.clone(),
        ItemField::Column(column) => column_name(column),
    };
    if node.old {
        format!("old({item}.{field})")
    } else {
        format!("{item}.{field}")
    }
}

/// The value a chip's ids name, with the change's value of it; none when
/// the format cannot hold it (a field's name it does not allow).
fn value_node(address: &Address, of: Option<Of>) -> Option<ValueNode> {
    let at = match &address.at {
        At::Property { property } => ValueAt::Property {
            property: property.clone(),
        },
        At::Block { block } => ValueAt::Block {
            block: block.clone(),
        },
        At::Field { block, field } => {
            if !is_field_name(field) {
                return None;
            }
            ValueAt::Field {
                block: block.clone(),
                field: field.clone(),
            }
        }
        At::Row { block, row } => ValueAt::Row {
            block: block.clone(),
            row: row.clone(),
        },
        At::Cell { block, row, column } => ValueAt::Cell {
            block: block.clone(),
            row: row.clone(),
            column: column.clone(),
        },
    };
    Some(ValueNode {
        doc: address.document.clone(),
        at,
        of,
    })
}

/// The change's value a call of the scanner's is of.
fn change(what: &What) -> Option<Of> {
    match what {
        What::Old { .. } => Some(Of::Old),
        What::Added { .. } => Some(Of::Added),
        What::Removed { .. } => Some(Of::Removed),
        What::Edited { .. } => Some(Of::Edited),
        _ => None,
    }
}

// ------------------------------------------------------- Generation

/// One entry of the span map: a range of the generated Rhai, in UTF-16
/// units, and the range of positions of the document it stands for.
/// `linear` when one unit is one position (code text, and a template's
/// text between escapes); whole otherwise (a node, an escape, the syntax a
/// template or a `code` adds).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Span {
    pub rhai: Range<usize>,
    pub positions: Range<usize>,
    pub linear: bool,
}

/// What a node is.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum NodeKind {
    Value,
    Column,
    User,
    Item,
}

/// A node of the document: its position, and the range of the generated
/// Rhai that is its own (without a template's `${` and `}` around it).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NodeAt {
    pub kind: NodeKind,
    pub position: usize,
    pub rhai: Range<usize>,
}

/// What the two-way check expects of a node's Rhai.
#[derive(Clone, Debug, PartialEq, Eq)]
enum Expect {
    /// A value chip, or a change's call around one.
    Value(Option<Of>),
    Column,
    User,
    /// The item's name (its UTF-16 length), a `.`, and the field.
    Item {
        name: usize,
        field: ItemField,
        old: bool,
    },
    /// An `item` outside a For each.
    Outside,
}

/// A template's `code`: its positions, from its opening edge past its
/// closing one, and its Rhai, from its `${` past its `}`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CodeAt {
    pub positions: Range<usize>,
    pub rhai: Range<usize>,
}

/// The Rhai a document stands for, its span map, and its nodes.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Generated {
    pub rhai: String,
    /// In order, covering the Rhai from its start to its end.
    pub spans: Vec<Span>,
    /// In order.
    pub nodes: Vec<NodeAt>,
    /// A template's `code`s, in order.
    pub codes: Vec<CodeAt>,
    expects: Vec<Expect>,
    /// The edges of a template's interpolations and its closing backtick,
    /// as generation writes them (UTF-16 units of the Rhai), in order: the
    /// scanner must read exactly these at the template's own depth.
    edges: Vec<(Edge, usize)>,
    /// The For each's item it is generated in, when it is a name.
    item: Option<String>,
}

/// What an `item` generates outside a For each: nothing it could read.
const NO_ITEM: &str = "()";

struct Writer<'a> {
    item: Option<&'a str>,
    rhai: String,
    units: usize,
    position: usize,
    spans: Vec<Span>,
    nodes: Vec<NodeAt>,
    expects: Vec<Expect>,
    codes: Vec<CodeAt>,
    edges: Vec<(Edge, usize)>,
}

/// One character of a template's text, or an escape standing for some.
enum Token {
    Char(char),
    Backslash,
    /// Its Rhai, the positions it stands for, and whether it is an
    /// interpolation (starts with `${`).
    Escape(&'static str, usize, bool),
}

impl Writer<'_> {
    fn push(&mut self, text: &str, width: usize, linear: bool) {
        let units: usize = text.encode_utf16().count();
        self.rhai.push_str(text);
        self.spans.push(Span {
            rhai: self.units..self.units + units,
            positions: self.position..self.position + width,
            linear,
        });
        self.units += units;
        self.position += width;
    }

    /// Text copied as it is: one unit is one position.
    fn linear(&mut self, text: &str) {
        if !text.is_empty() {
            self.push(text, text.encode_utf16().count(), true);
        }
    }

    /// Rhai standing for `width` positions whole.
    fn whole(&mut self, text: &str, width: usize) {
        self.push(text, width, false);
    }

    /// An interpolation of a template, `${…}`, standing for `width`
    /// positions whole: its edges noted where generation writes them.
    fn interpolation(&mut self, text: &str, width: usize) {
        self.edges.push((Edge::Code, self.units));
        self.whole(text, width);
        self.edges.push((Edge::Text, self.units - 1));
    }

    /// A node: `before`, its Rhai, and `after` (a template's `${` and `}`),
    /// one position.
    fn node(&mut self, (before, rhai, after): (&str, &str, &str), kind: NodeKind, expect: Expect) {
        let start = self.units + before.encode_utf16().count();
        self.nodes.push(NodeAt {
            kind,
            position: self.position,
            rhai: start..start + rhai.encode_utf16().count(),
        });
        self.expects.push(expect);
        let text = format!("{before}{rhai}{after}");
        if before.is_empty() {
            self.whole(&text, 1);
        } else {
            self.interpolation(&text, 1);
        }
    }

    fn value(&mut self, value: &ValueNode, wrap: (&str, &str)) {
        self.node(
            (wrap.0, &value_rhai(value), wrap.1),
            NodeKind::Value,
            Expect::Value(value.of),
        );
    }

    fn item(&mut self, node: &ItemNode, wrap: (&str, &str)) {
        let (rhai, expect) = match self.item {
            Some(item) => (
                item_rhai(item, node),
                Expect::Item {
                    name: item.encode_utf16().count(),
                    field: node.field.clone(),
                    old: node.old,
                },
            ),
            None => (NO_ITEM.to_owned(), Expect::Outside),
        };
        self.node((wrap.0, &rhai, wrap.1), NodeKind::Item, expect);
    }

    fn pieces(&mut self, pieces: &[Piece]) {
        for piece in pieces {
            match piece {
                Piece::Text(text) => self.linear(text),
                Piece::Value(value) => self.value(value, ("", "")),
                Piece::Column(id) => {
                    self.node(("", &column_name(id), ""), NodeKind::Column, Expect::Column);
                }
                Piece::User(id) => {
                    self.node(("", &user_rhai(id), ""), NodeKind::User, Expect::User);
                }
                Piece::Item(item) => self.item(item, ("", "")),
            }
        }
    }

    /// A string literal's body: `\` `"` and a line feed, carriage return,
    /// and tab escaped.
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
            self.whole(escaped, 1);
        }
        self.linear(&run);
    }

    /// A Rhai template's text, as Rhai reads it back: a backtick doubled,
    /// a `${` written `\${`, a carriage return (which Rhai drops before a
    /// line feed) and a line feed right after the opening backtick (which
    /// Rhai drops) written as interpolations of strings, and a `\` right
    /// before an interpolation (which would escape it) written `${"\\"}`.
    /// `at_start` when the text follows the opening backtick;
    /// `interpolation_after` when a node or a `code` follows it.
    fn template_text(&mut self, text: &str, at_start: bool, interpolation_after: bool) {
        let chars: Vec<char> = text.chars().collect();
        let mut tokens = Vec::with_capacity(chars.len());
        let mut index = 0;
        while let Some(&c) = chars.get(index) {
            let next = chars.get(index + 1).copied();
            tokens.push(match (c, next) {
                ('`', _) => Token::Escape("``", 1, false),
                ('$', Some('{')) => {
                    index += 1;
                    Token::Escape("\\${", 2, false)
                }
                ('\r', _) => Token::Escape("${\"\\r\"}", 1, true),
                ('\n', _) if at_start && index == 0 => Token::Escape("${\"\\n\"}", 1, true),
                ('\\', _) => Token::Backslash,
                (c, _) => Token::Char(c),
            });
            index += 1;
        }
        // Which backslashes come right before an interpolation, from the
        // end: one written `${"\\"}` is one too.
        let mut escaped = vec![false; tokens.len()];
        let mut before = interpolation_after;
        for (index, token) in tokens.iter().enumerate().rev() {
            before = match token {
                Token::Backslash => {
                    escaped[index] = before;
                    before
                }
                Token::Escape(_, _, interpolation) => *interpolation,
                Token::Char(_) => false,
            };
        }
        let mut run = String::new();
        for (token, escaped) in tokens.iter().zip(escaped) {
            match token {
                Token::Char(c) => run.push(*c),
                Token::Backslash if !escaped => run.push('\\'),
                Token::Backslash => {
                    self.linear(&std::mem::take(&mut run));
                    self.interpolation("${\"\\\\\"}", 1);
                }
                Token::Escape(rhai, width, interpolation) => {
                    self.linear(&std::mem::take(&mut run));
                    if *interpolation {
                        self.interpolation(rhai, *width);
                    } else {
                        self.whole(rhai, *width);
                    }
                }
            }
        }
        self.linear(&run);
    }
}

/// The Rhai a document stands for, with its span map (DR-0074 decision
/// 4), read in the actions of a For each whose item is named `item`, or
/// outside one. Positions are those of the document's canonical form. An
/// item name that is not one ([`is_item_name`]) is refused: the document
/// is read as outside a For each, each `item` a problem at its node.
#[must_use]
pub fn generate(document: &Expression, item: Option<&str>) -> Generated {
    let document = document.canonical();
    let mut writer = Writer {
        item: item.filter(|name| is_item_name(name)),
        rhai: String::new(),
        units: 0,
        position: 0,
        spans: Vec::new(),
        nodes: Vec::new(),
        expects: Vec::new(),
        codes: Vec::new(),
        edges: Vec::new(),
    };
    match &document {
        Expression::Code(pieces) => {
            // The field's `doc` holds a `paragraph`, whose content starts
            // at 1.
            writer.position = 1;
            writer.pieces(pieces);
        }
        Expression::Template(parts) if parts.iter().all(|part| matches!(part, Part::Text(_))) => {
            // The template's edges are positions 0 and past its content.
            writer.whole("\"", 1);
            for part in parts {
                if let Part::Text(text) = part {
                    writer.string_text(text);
                }
            }
            writer.whole("\"", 1);
        }
        Expression::Template(parts) => {
            writer.whole("`", 1);
            for (index, part) in parts.iter().enumerate() {
                match part {
                    Part::Text(text) => {
                        writer.template_text(text, index == 0, index + 1 < parts.len());
                    }
                    Part::Value(value) => writer.value(value, ("${", "}")),
                    Part::Item(node) => writer.item(node, ("${", "}")),
                    Part::Code(pieces) => {
                        let (units, position) = (writer.units, writer.position);
                        writer.edges.push((Edge::Code, units));
                        writer.whole("${", 1);
                        writer.pieces(pieces);
                        writer.edges.push((Edge::Text, writer.units));
                        writer.whole("}", 1);
                        writer.codes.push(CodeAt {
                            positions: position..writer.position,
                            rhai: units..writer.units,
                        });
                    }
                }
            }
            writer.edges.push((Edge::End, writer.units));
            writer.whole("`", 1);
        }
    }
    Generated {
        item: writer.item.map(str::to_owned),
        rhai: writer.rhai,
        spans: writer.spans,
        nodes: writer.nodes,
        codes: writer.codes,
        expects: writer.expects,
        edges: writer.edges,
    }
}

// --------------------------------------------------------- Positions

impl Generated {
    /// The position past the document's content.
    fn end(&self) -> usize {
        self.spans.last().map_or(1, |span| span.positions.end)
    }

    fn start_of(&self, at: usize) -> usize {
        let index = self.spans.partition_point(|span| span.rhai.end <= at);
        match self.spans.get(index) {
            Some(span) if span.rhai.start <= at => {
                if span.linear {
                    span.positions.start + (at - span.rhai.start)
                } else {
                    span.positions.start
                }
            }
            _ => self.end(),
        }
    }

    fn end_of(&self, at: usize) -> usize {
        let index = self.spans.partition_point(|span| span.rhai.end < at);
        match self.spans.get(index) {
            Some(span) if span.rhai.start < at => {
                if span.linear {
                    span.positions.start + (at - span.rhai.start)
                } else {
                    span.positions.end
                }
            }
            _ => self.end(),
        }
    }

    /// The positions a range of the generated Rhai (UTF-16 units) stands
    /// for (DR-0074 decision 4): inside a linear entry at the same offset,
    /// inside a whole one at its start for a start and its end for an end.
    /// A range that is exactly a node's maps to that node.
    #[must_use]
    pub fn positions(&self, range: Range<usize>) -> Range<usize> {
        let start = self.start_of(range.start);
        if range.end <= range.start {
            return start..start;
        }
        start..self.end_of(range.end).max(start)
    }
}

// ------------------------------------------------- The two-way check

/// What text spells without being the node it spells.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Spelled {
    /// A value's name of ids.
    Value,
    /// A column's name of ids.
    Column,
    /// `user("<id>")`.
    User,
    /// Another call of `old`, `added`, `removed`, `edited`, or `user`.
    Call(&'static str),
}

/// What is wrong with how a document's nodes and its Rhai agree.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ProblemKind {
    /// A node inside a string, a template's text, or a comment, or joined
    /// to a name beside it: nothing is read there (`FR-AUTO-212`).
    NothingRead,
    /// Text that spells a node without being one (`FR-AUTO-213`).
    Spelled(Spelled),
    /// An `item` outside a For each's actions (DR-0074 decision 1).
    ItemOutsideForEach,
    /// A template's `code` that does not close what it opens (a string, a
    /// comment, a bracket, or a template), so the template's text or nodes
    /// after it would be read as code, or its code as text (DR-0074,
    /// "Settled with package E2").
    Unclosed,
}

impl ProblemKind {
    /// How a writer is told.
    #[must_use]
    pub fn message(self) -> String {
        match self {
            Self::NothingRead => {
                "nothing is read here: a value in text or a comment, or joined to a name beside it, \
                 reads nothing"
                    .to_owned()
            }
            Self::Spelled(Spelled::Value) => "pick the value instead of writing its name".to_owned(),
            Self::Spelled(Spelled::Column) => {
                "pick the column instead of writing its name".to_owned()
            }
            Self::Spelled(Spelled::User | Spelled::Call("user")) => {
                "pick the user instead of writing user(…)".to_owned()
            }
            Self::Spelled(Spelled::Call(call)) => {
                format!("pick the value's {call} value instead of writing {call}(…)")
            }
            Self::ItemOutsideForEach => "an item's field is read only in its For each".to_owned(),
            Self::Unclosed => {
                "this code does not close what it opens (a string, a comment, a bracket, or a \
                 template), so what follows it in the text is read as code"
                    .to_owned()
            }
        }
    }
}

/// A problem at positions of the document.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Problem {
    pub from: usize,
    pub to: usize,
    pub kind: ProblemKind,
}

/// A chip or a call the scanner found in the generated Rhai, for the
/// two-way check: its whole range (a change's call around a chip, or
/// `user("<id>")`, to its `)`), what it spells, and whether it is the chip
/// inside a change's call around it.
struct Unit {
    range: Range<usize>,
    spelled: Spelled,
    inner: bool,
    consumed: bool,
}

/// The units of what the scanner found, in order.
fn units(found: &[super::scan::Found]) -> Vec<Unit> {
    let mut units = Vec::with_capacity(found.len());
    let mut index = 0;
    while let Some(each) = found.get(index) {
        let unit = |range: Range<usize>, spelled, inner| Unit {
            range,
            spelled,
            inner,
            consumed: false,
        };
        if each.what.is_change_chip()
            && let Some(chip) = found.get(index + 1)
            && matches!(chip.what, What::Value(_))
            && chip.from == each.to
        {
            let call = each.what.call().unwrap_or("old");
            units.push(unit(each.from..chip.to + 1, Spelled::Call(call), false));
            units.push(unit(chip.from..chip.to, Spelled::Value, true));
            index += 2;
            continue;
        }
        units.push(match &each.what {
            What::Value(_) => unit(each.from..each.to, Spelled::Value, false),
            What::Column { .. } => unit(each.from..each.to, Spelled::Column, false),
            // `user("` 36 characters `")`.
            What::User { user: Some(_) } => unit(each.from..each.from + 44, Spelled::User, false),
            what => unit(
                each.from..each.to,
                Spelled::Call(what.call().unwrap_or("old")),
                false,
            ),
        });
        index += 1;
    }
    units
}

/// A cursor over items in order of where they start: each look for one
/// starting at an offset past the last looked for.
struct Ordered<'a, T> {
    items: &'a [T],
    next: usize,
}

impl<'a, T> Ordered<'a, T> {
    /// The index of the item starting at `at`, its start told by `start`.
    fn at(&mut self, at: usize, start: impl Fn(&T) -> usize) -> Option<usize> {
        while self
            .items
            .get(self.next)
            .is_some_and(|item| start(item) < at)
        {
            self.next += 1;
        }
        self.items
            .get(self.next)
            .is_some_and(|item| start(item) == at)
            .then_some(self.next)
    }

    fn get(&self, index: usize) -> Option<&'a T> {
        self.items.get(index)
    }
}

impl Generated {
    /// Where the document's nodes and its Rhai disagree (DR-0074 decision
    /// 4), in positions, in order: each node that is not exactly one chip
    /// or call the scanner finds in code (an `item`: names in code joined
    /// to nothing), and each chip or call that is not exactly one node.
    /// One walk of the scanner.
    #[must_use]
    pub fn problems(&self) -> Vec<Problem> {
        self.problems_in(false)
    }

    /// [`Self::problems`] of an expression of a rule when `in_rule`
    /// (DR-0071 decision 4): there `old(<name>.<field>)` around a lambda's
    /// item spells no node, the checker's tree reads it; outside a rule it
    /// is a call of `old` that is no node, as any other (the T1 review).
    #[must_use]
    pub fn problems_in(&self, in_rule: bool) -> Vec<Problem> {
        let (found, names, edges) = scan_with_names(&self.rhai);
        let mut units = units(&found);
        let mut consumed: Vec<usize> = Vec::new();
        let mut problems = Vec::new();
        {
            let mut by_unit = Ordered {
                items: &units,
                next: 0,
            };
            let mut by_name = Ordered {
                items: &names,
                next: 0,
            };
            for (node, expect) in self.nodes.iter().zip(&self.expects) {
                let at = |problem| Problem {
                    from: node.position,
                    to: node.position + 1,
                    kind: problem,
                };
                let range = node.rhai.clone();
                // A chip inside a change's call written as text is still
                // a plain `value`'s: only the call around it spells a node.
                let mut unit = |at: usize, spelled: Spelled| {
                    by_unit
                        .at(at, |unit: &Unit| unit.range.start)
                        .filter(|index| {
                            by_unit.get(*index).is_some_and(|unit| {
                                unit.spelled == spelled
                                    && (!unit.inner || spelled == Spelled::Value)
                            })
                        })
                        .map(|index| (index, by_unit.get(index).map_or(0..0, |u| u.range.clone())))
                };
                let matched: Option<Vec<usize>> = match expect {
                    Expect::Outside => {
                        problems.push(at(ProblemKind::ItemOutsideForEach));
                        continue;
                    }
                    Expect::Value(None) => unit(range.start, Spelled::Value)
                        .filter(|(_, found)| *found == range)
                        .map(|(index, _)| vec![index]),
                    // The call and the chip inside it, which follows it.
                    Expect::Value(Some(of)) => unit(range.start, Spelled::Call(of.name()))
                        .filter(|(_, found)| *found == range)
                        .map(|(index, _)| vec![index, index + 1]),
                    Expect::Column => unit(range.start, Spelled::Column)
                        .filter(|(_, found)| *found == range)
                        .map(|(index, _)| vec![index]),
                    Expect::User => unit(range.start, Spelled::User)
                        .filter(|(_, found)| *found == range)
                        .map(|(index, _)| vec![index]),
                    Expect::Item { name, field, old } => {
                        let mut taken = Vec::new();
                        let mut start = range.start;
                        let mut end = range.end;
                        let mut sound = true;
                        if *old {
                            match unit(start, Spelled::Call("old")) {
                                Some((index, found)) if found == (start..start + 4) => {
                                    taken.push(index);
                                }
                                _ => sound = false,
                            }
                            start += 4;
                            end -= 1;
                        }
                        let item_named = by_name
                            .at(start, |name: &Name| name.from)
                            .and_then(|index| by_name.get(index))
                            .is_some_and(|found| found.to == start + name && !found.after_dot);
                        let field_start = start + name + 1;
                        let fielded = match field {
                            ItemField::Field(_) => by_name
                                .at(field_start, |name: &Name| name.from)
                                .and_then(|index| by_name.get(index))
                                .is_some_and(|found| found.to == end && found.after_dot),
                            ItemField::Column(_) => match unit(field_start, Spelled::Column) {
                                Some((index, found)) if found.end == end => {
                                    taken.push(index);
                                    true
                                }
                                _ => false,
                            },
                        };
                        (sound && item_named && fielded).then_some(taken)
                    }
                };
                match matched {
                    Some(indexes) => consumed.extend(indexes),
                    None => problems.push(at(ProblemKind::NothingRead)),
                }
            }
        }
        for index in consumed {
            if let Some(unit) = units.get_mut(index) {
                unit.consumed = true;
            }
        }
        for unit in &units {
            // DR-0071 (package T1): a lambda's item read as it was,
            // `old(r.<field>)`, spells no node; the checker's tree reads it.
            if !unit.consumed && !unit.inner && (!in_rule || !self.lambda_old(unit)) {
                let positions = self.positions(unit.range.clone());
                problems.push(Problem {
                    from: positions.start,
                    to: positions.end,
                    kind: ProblemKind::Spelled(unit.spelled),
                });
            }
        }
        problems.extend(self.unclosed(&edges));
        problems.sort_by_key(|problem| (problem.from, problem.to));
        problems
    }

    /// Whether `unit` is a call of `old` written exactly around a name other
    /// than the For each's item, a `.`, and a field's name or a column chip:
    /// a lambda's item read as it was (`FR-AUTO-167`), which no node is.
    fn lambda_old(&self, unit: &Unit) -> bool {
        if unit.spelled != Spelled::Call("old") {
            return false;
        }
        let chars = Chars::new(&self.rhai);
        let start = chars.index(unit.range.end);
        let from = chars.index(unit.range.start);
        // Written exactly `old(`, a function's call: not `old (`, `old!(`,
        // or a method's `y.old(`.
        let before = chars.chars.get(..from).unwrap_or_default();
        if chars.chars.get(from..start) != Some(&['o', 'l', 'd', '('][..])
            || before.iter().rev().find(|c| !c.is_whitespace()) == Some(&'.')
        {
            return false;
        }
        let rest = chars.chars.get(start..).unwrap_or_default();
        let name = |from: usize| {
            rest.get(from..).map_or(0, |rest| {
                rest.iter()
                    .enumerate()
                    .take_while(|(index, c)| {
                        c.is_ascii_alphabetic() || **c == '_' || *index > 0 && c.is_ascii_digit()
                    })
                    .count()
            })
        };
        let item = name(0);
        let field = name(item + 1);
        let written: String = rest.get(..item).unwrap_or_default().iter().collect();
        item > 0
            && rest.get(item) == Some(&'.')
            && field > 0
            && rest.get(item + 1 + field) == Some(&')')
            && self.item.as_deref() != Some(written.as_str())
            && value_chip(&written).is_none()
    }

    /// Each template `code` that does not keep to its `${…}` (DR-0074,
    /// "Settled with package E2"): the edges the scanner read at the
    /// template's own depth are compared with those generation wrote, and
    /// each place they differ is the fault of the `code` it lies in after
    /// its `${`, or of the last one before it, which left something open.
    /// A place with no `code` before it is the whole template's fault (E3):
    /// no edge goes unreported.
    fn unclosed(&self, read: &[EdgeAt]) -> Vec<Problem> {
        if self.edges.is_empty() {
            return Vec::new();
        }
        // A template at the top is at depth 2, its interpolations at 3.
        let read: Vec<(Edge, usize)> = read
            .iter()
            .filter(|edge| edge.depth <= 3)
            .map(|edge| (edge.edge, edge.at))
            .collect();
        let mut faulty = vec![false; self.codes.len()];
        let mut whole = false;
        let mut fault = |at: usize| {
            let before = self.codes.partition_point(|code| code.rhai.start < at);
            match before
                .checked_sub(1)
                .and_then(|index| faulty.get_mut(index))
            {
                Some(slot) => *slot = true,
                None => whole = true,
            }
        };
        let (mut written, mut seen) = (self.edges.iter().peekable(), read.iter().peekable());
        loop {
            match (written.peek(), seen.peek()) {
                (None, None) => break,
                (Some(wrote), Some(saw)) if wrote == saw => {
                    written.next();
                    seen.next();
                }
                (Some(wrote), Some(saw)) if saw.1 < wrote.1 => {
                    fault(saw.1);
                    seen.next();
                }
                (Some(wrote), _) => {
                    fault(wrote.1);
                    written.next();
                }
                (None, Some(saw)) => {
                    fault(saw.1);
                    seen.next();
                }
            }
        }
        // The template's edges are positions 0 and past its content.
        let template = whole.then(|| Problem {
            from: 0,
            to: self.end(),
            kind: ProblemKind::Unclosed,
        });
        template
            .into_iter()
            .chain(
                self.codes
                    .iter()
                    .zip(faulty)
                    .filter(|(_, faulty)| *faulty)
                    .map(|(code, _)| Problem {
                        from: code.positions.start,
                        to: code.positions.end,
                        kind: ProblemKind::Unclosed,
                    }),
            )
            .collect()
    }
}

/// Runs `run` and counts the characters the scanner walks in it: for the
/// test that import and the two-way check walk their text once, not an
/// API.
#[doc(hidden)]
pub fn walked<R>(run: impl FnOnce() -> R) -> (R, usize) {
    super::scan::walked(run)
}

/// Runs `run` and counts every step of work the scanner and what reads
/// its findings take in it, lookaheads and import's maps included: for
/// the test that import and the two-way check cost a bounded multiple of
/// their text, not an API.
#[doc(hidden)]
pub fn worked<R>(run: impl FnOnce() -> R) -> (R, usize) {
    super::scan::worked(run)
}

// ------------------------------------------------------------ Import

/// Text holding a character XML 1.0 forbids, which import refuses
/// (`FR-AUTO-220`): the character, and where it is, in UTF-16 units.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Forbidden {
    pub character: char,
    pub at: usize,
}

impl Forbidden {
    /// How a writer is told.
    #[must_use]
    pub fn message(self) -> String {
        format!(
            "the text holds a character an expression cannot hold (U+{:04X}): nothing was pasted",
            u32::from(self.character)
        )
    }
}

/// Why pasted Rhai is not imported: nothing is.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ImportError {
    /// Longer than [`MAX_IMPORT_BYTES`]: refused before it is read.
    TooLarge,
    /// The For each's item name is not one ([`is_item_name`]).
    ItemName,
    /// A character XML 1.0 forbids (`FR-AUTO-220`).
    Forbidden(Forbidden),
}

impl ImportError {
    /// How a writer is told.
    #[must_use]
    pub fn message(self) -> String {
        match self {
            Self::TooLarge => format!(
                "the text is longer than an expression can hold ({MAX_IMPORT_BYTES} bytes): \
                 nothing was pasted"
            ),
            Self::ItemName => "the For each's item has no name an expression can read".to_owned(),
            Self::Forbidden(forbidden) => forbidden.message(),
        }
    }
}

/// The longest Rhai import reads, in bytes: the stored document's own
/// bound (DR-0074 decision 2), which the Rhai of every document within
/// decision 5's limits fits (at most 7 bytes for each of 2,048 bytes of
/// text and 180 for each of 64 nodes).
pub const MAX_IMPORT_BYTES: usize = MAX_INPUT_BYTES;

/// What import refuses before it reads anything: text past
/// [`MAX_IMPORT_BYTES`], an item name that is none, and a character XML
/// 1.0 forbids.
fn refuse(text: &str, item: Option<&str>) -> Result<(), ImportError> {
    if text.len() > MAX_IMPORT_BYTES {
        return Err(ImportError::TooLarge);
    }
    if item.is_some_and(|name| !is_item_name(name)) {
        return Err(ImportError::ItemName);
    }
    let mut at = 0;
    for c in text.chars() {
        if is_forbidden(c) {
            return Err(ImportError::Forbidden(Forbidden { character: c, at }));
        }
        at += c.len_utf16();
    }
    Ok(())
}

/// The bytes of `user("` 36 characters `")`.
const USER_CALL: usize = 44;

/// Code's pieces from Rhai text, read once by the scanner (DR-0074
/// decision 6): each value chip in code a `value`, each column chip after
/// a `.` a `column`, each `user("<id>")` a `user`, each change's call
/// around a chip alone a `value` with `of`, and, in a For each whose item
/// is named `item`, each `<item>.checked`, `<item>.label`, and
/// `<item>.<column chip>` an `item` (`old(` around one too); the rest text,
/// nothing rewritten.
fn lift(rhai: &str, item: Option<&str>) -> Vec<Piece> {
    let (found, names, _) = scan_with_names(rhai);
    let mut lifts: Vec<(Range<usize>, Piece)> = Vec::new();
    let mut taken: HashSet<usize> = HashSet::new();
    if let Some(item) = item {
        // The maps of names and columns by where they start, each name
        // compared with the item's, and each looked up after its `.`.
        charge(2 * names.len() + found.len() + names.len() * item.len());
        let by_start: HashMap<usize, &Name> =
            names.iter().map(|name| (name.bytes.start, name)).collect();
        let columns: HashMap<usize, (usize, &str)> = found
            .iter()
            .filter_map(|each| match &each.what {
                What::Column { column } => {
                    Some((each.bytes.start, (each.bytes.end, column.as_str())))
                }
                _ => None,
            })
            .collect();
        for name in names
            .iter()
            .filter(|name| !name.after_dot && rhai.get(name.bytes.clone()) == Some(item))
        {
            if rhai.as_bytes().get(name.bytes.end) != Some(&b'.') {
                continue;
            }
            let after = name.bytes.end + 1;
            let (field, end) = if let Some(next) = by_start.get(&after).filter(|next| {
                next.after_dot && matches!(rhai.get(next.bytes.clone()), Some("checked" | "label"))
            }) {
                let field = rhai.get(next.bytes.clone()).unwrap_or_default().to_owned();
                (ItemField::Field(field), next.bytes.end)
            } else if let Some((end, column)) = columns.get(&after) {
                (ItemField::Column((*column).to_owned()), *end)
            } else {
                continue;
            };
            let old_start = name.bytes.start.checked_sub(4);
            let old = old_start.is_some_and(|start| {
                rhai.get(start..name.bytes.start) == Some("old(")
                    && by_start
                        .get(&start)
                        .is_some_and(|call| !call.after_dot && call.bytes.end == start + 3)
                    && rhai.as_bytes().get(end) == Some(&b')')
            });
            if matches!(field, ItemField::Column(_)) {
                taken.insert(after);
            }
            let range = match old_start {
                Some(start) if old => start..end + 1,
                _ => name.bytes.start..end,
            };
            lifts.push((range, Piece::Item(ItemNode { field, old })));
        }
    }
    let mut index = 0;
    while let Some(each) = found.get(index) {
        if each.what.is_change_chip()
            && let Some(chip) = found.get(index + 1)
            && let What::Value(address) = &chip.what
            && chip.bytes.start == each.bytes.end
        {
            if let Some(value) = value_node(address, change(&each.what)) {
                lifts.push((each.bytes.start..chip.bytes.end + 1, Piece::Value(value)));
            }
            index += 2;
            continue;
        }
        match &each.what {
            What::Value(address) => {
                if let Some(value) = value_node(address, None) {
                    lifts.push((each.bytes.clone(), Piece::Value(value)));
                }
            }
            What::Column { column } if !taken.contains(&each.bytes.start) => {
                lifts.push((each.bytes.clone(), Piece::Column(column.clone())));
            }
            What::User { user: Some(id) } => {
                let start = each.bytes.start;
                lifts.push((start..start + USER_CALL, Piece::User(id.clone())));
            }
            _ => {}
        }
        index += 1;
    }
    // What is lifted, sorted, and the text between copied.
    charge(found.len() + lifts.len() * lifts.len().bit_width() as usize);
    charge(rhai.len());
    lifts.sort_by_key(|(range, _)| range.start);
    let mut pieces = Vec::with_capacity(2 * lifts.len() + 1);
    let mut last = 0;
    for (range, piece) in lifts {
        if range.start < last {
            continue;
        }
        if range.start > last {
            pieces.push(Piece::Text(
                rhai.get(last..range.start).unwrap_or_default().to_owned(),
            ));
        }
        pieces.push(piece);
        last = range.end;
    }
    if last < rhai.len() {
        pieces.push(Piece::Text(rhai.get(last..).unwrap_or_default().to_owned()));
    }
    pieces
}

/// A document of code from pasted Rhai (DR-0074 decision 6,
/// `FR-AUTO-209`), in a For each whose item is named `item` or outside
/// one: what spells a node lifted into it, the rest text, in its canonical
/// form.
///
/// # Errors
///
/// [`ImportError`], before anything is read, when the text is past
/// [`MAX_IMPORT_BYTES`], the item name is none, or the text holds a
/// character XML 1.0 forbids (`FR-AUTO-220`): nothing is imported.
pub fn import(rhai: &str, item: Option<&str>) -> Result<Expression, ImportError> {
    refuse(rhai, item)?;
    Ok(Expression::Code(lift(rhai, item)).canonical())
}

/// A text value's document from Rhai that is one string literal or one
/// template (DR-0074 decision 6, the field's switch back to text,
/// `FR-AUTO-121`): its text as Rhai reads it, each `${…}` holding a value
/// alone (or one with `of`), or an item's field alone, that node, and each
/// other `${…}` a `code` of what it holds. None for anything else, a
/// string with an escape generation never writes included.
///
/// # Errors
///
/// [`ImportError`], as [`import`] refuses.
pub fn import_template(rhai: &str, item: Option<&str>) -> Result<Option<Expression>, ImportError> {
    refuse(rhai, item)?;
    let text = rhai.trim();
    Ok(if text.starts_with('"') {
        string_template(text)
    } else if text.starts_with('`') {
        backtick_template(text, item)
    } else {
        None
    })
}

/// A string literal's text, when `text` is exactly one: its escapes those
/// generation writes (`\\ \" \n \r \t`).
fn string_template(text: &str) -> Option<Expression> {
    let mut out = String::new();
    let mut chars = text.chars().skip(1);
    loop {
        match chars.next()? {
            '"' => break,
            '\\' => out.push(match chars.next()? {
                '\\' => '\\',
                '"' => '"',
                'n' => '\n',
                'r' => '\r',
                't' => '\t',
                _ => return None,
            }),
            '\n' => return None,
            c => out.push(c),
        }
    }
    if chars.next().is_some() {
        return None;
    }
    Some(Expression::Template(vec![Part::Text(out)]).canonical())
}

/// A Rhai template's text as Rhai reads it: a doubled backtick one, `\${`
/// a `${`, a carriage return before a line feed dropped, and, right after
/// the opening backtick, a line break dropped.
fn template_text(chars: &[char], at_start: bool, out: &mut String) {
    let mut index = 0;
    if at_start {
        match chars {
            ['\r', '\n', ..] => index = 2,
            ['\r' | '\n', ..] => index = 1,
            _ => {}
        }
    }
    while let Some(&c) = chars.get(index) {
        let next = chars.get(index + 1).copied();
        match (c, next) {
            ('`', Some('`')) => {
                out.push('`');
                index += 2;
            }
            ('\\', Some('$')) if chars.get(index + 2) == Some(&'{') => {
                out.push_str("${");
                index += 3;
            }
            ('\r', Some('\n')) => index += 1,
            (c, _) => {
                out.push(c);
                index += 1;
            }
        }
    }
}

/// The template `text` is, when it is exactly one.
fn backtick_template(text: &str, item: Option<&str>) -> Option<Expression> {
    let chars = Chars::new(text);
    let (edges, closed) = template_edges(&chars);
    let last = chars.chars.len().checked_sub(1)?;
    if !closed || last == 0 {
        return None;
    }
    let mut parts: Vec<Part> = Vec::new();
    let mut literal = String::new();
    // After the opening backtick, and where the open `${…}`'s code starts.
    let mut at = 1;
    let mut code = None;
    let mut ended = false;
    for (edge, index, depth) in edges {
        match (edge, depth) {
            (_, 2) if ended => return None,
            (Edge::End, 2) => {
                if index != last {
                    return None;
                }
                template_text(chars.chars.get(at..index)?, at == 1, &mut literal);
                ended = true;
            }
            (Edge::Code, 3) => {
                template_text(chars.chars.get(at..index)?, at == 1, &mut literal);
                code = Some(index + 2);
            }
            (Edge::Text, 3) => {
                let start = code.take()?;
                let inner: String = chars.chars.get(start..index)?.iter().collect();
                at = index + 1;
                match inner.as_str() {
                    "\"\\\\\"" => literal.push('\\'),
                    "\"\\r\"" => literal.push('\r'),
                    "\"\\n\"" => literal.push('\n'),
                    "" => return None,
                    _ => {
                        if !literal.is_empty() {
                            parts.push(Part::Text(std::mem::take(&mut literal)));
                        }
                        let pieces = Expression::Code(lift(&inner, item)).canonical();
                        let Expression::Code(pieces) = pieces else {
                            return None;
                        };
                        parts.push(match pieces.as_slice() {
                            [Piece::Value(value)] => Part::Value(value.clone()),
                            [Piece::Item(node)] => Part::Item(node.clone()),
                            _ => Part::Code(pieces),
                        });
                    }
                }
            }
            _ => {}
        }
    }
    if !ended {
        return None;
    }
    if !literal.is_empty() {
        parts.push(Part::Text(literal));
    }
    Some(Expression::Template(parts).canonical())
}

// ------------------------------------- Checking, completing, running

/// The values a document reads (DR-0074 decision 9, `FR-AUTO-218`): its
/// `value` nodes, each once, in the order they first appear, a value read
/// as the change's (`of`) counted as the value it is of.
#[must_use]
pub fn values(document: &Expression) -> Vec<ValueNode> {
    let mut seen = HashSet::new();
    let mut values = Vec::new();
    let mut note = |value: &ValueNode| {
        let value = ValueNode {
            of: None,
            ..value.clone()
        };
        if seen.insert(value.clone()) {
            values.push(value);
        }
    };
    let mut pieces = |pieces: &[Piece]| {
        for piece in pieces {
            if let Piece::Value(value) = piece {
                note(value);
            }
        }
    };
    match document {
        Expression::Code(code) => pieces(code),
        Expression::Template(parts) => {
            for part in parts {
                match part {
                    Part::Value(value) => pieces(&[Piece::Value(value.clone())]),
                    Part::Code(code) => pieces(code),
                    Part::Text(_) | Part::Item(_) => {}
                }
            }
        }
    }
    values
}

/// What checking a document found (DR-0074 decision 9), every place a
/// range of its positions (decision 3).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DocumentCheck {
    /// The type the document gives; anything when not known.
    pub ty: Type,
    /// Whether the checker read all of its Rhai.
    pub understood: bool,
    /// The limits', the two-way check's, and the checker's problems, in
    /// positions, in order.
    pub diagnostics: Vec<Diagnostic>,
    /// The values it reads ([`values`]).
    pub values: Vec<ValueNode>,
}

/// Whether two ranges of positions share a position, or are one place.
fn overlaps(a: &Range<usize>, b: &Range<usize>) -> bool {
    a.start < b.end && b.start < a.end || a == b
}

/// Checks a document (DR-0074 decision 9): its limits first, counted on
/// it, then its Rhai, generated in the For each whose item is named
/// `item` or outside one, by the two-way check of its nodes and by the
/// checker against `env` (each value by its generated name, as DR-0070
/// names it) and the type it must give, with the plugins of `catalog`.
/// Each problem is told in positions; a missing value at its node
/// (`FR-AUTO-123`). Where the two-way check finds a problem, what the
/// checker says of the same place is left out: it would tell the same
/// fault twice.
#[must_use]
pub fn check_document(
    document: &Expression,
    item: Option<&str>,
    env: &Env,
    expected: Option<&Type>,
    catalog: &PluginCatalog,
) -> DocumentCheck {
    let plugins = Plugins {
        catalog,
        lenient: false,
    };
    check_in(document, item, env, expected, plugins, false, None)
}

/// [`check_document`] for an expression of a rule (DR-0071 decision 4,
/// package T1), its body read in `rule` ([`Rule`], from its header,
/// [`super::header::Header::rule`], or [`super::scope::FORMULA`]): the
/// change's functions by its scope (`FR-AUTO-162`–`FR-AUTO-168`), on the
/// checker's tree and, where the checker does not read the Rhai, on the
/// document's nodes; a schedule refused (`FR-AUTO-157`); the time
/// warnings (`FR-AUTO-200`, `FR-AUTO-201`). Every problem in positions.
#[must_use]
pub fn check_rule_document(
    document: &Expression,
    item: Option<&str>,
    env: &Env,
    expected: Option<&Type>,
    catalog: &PluginCatalog,
    rule: &Rule,
) -> DocumentCheck {
    let plugins = Plugins {
        catalog,
        lenient: false,
    };
    check_in(document, item, env, expected, plugins, false, Some(rule))
}

/// [`check_rule_document`] with explicit `plugins` leniency and Call-action
/// flag (`FR-AUTO-131`, `FR-AUTO-021`).
pub(crate) fn check_rule_document_in(
    document: &Expression,
    item: Option<&str>,
    env: &Env,
    expected: Option<&Type>,
    plugins: Plugins<'_>,
    call: bool,
    rule: &Rule,
) -> DocumentCheck {
    check_in(document, item, env, expected, plugins, call, Some(rule))
}

/// [`check_rule_document`], each message of its final problems naming
/// values and columns as the writer knows them (`labels`, DR-0074
/// decision 9, decision 7 of its delivery plan).
#[must_use]
pub fn check_rule_document_with(
    document: &Expression,
    (item, env, expected): (Option<&str>, &Env, Option<&Type>),
    catalog: &PluginCatalog,
    rule: &Rule,
    labels: &Labels,
) -> DocumentCheck {
    let checked = check_rule_document(document, item, env, expected, catalog, rule);
    DocumentCheck {
        diagnostics: labelled_diagnostics(checked.diagnostics, labels),
        ..checked
    }
}

/// [`check_rule_document_with`] for a Call action's value (`FR-AUTO-131`):
/// one call of a plugin's command, in `rule`'s scope.
#[must_use]
pub fn check_rule_call_document_with(
    document: &Expression,
    (item, env): (Option<&str>, &Env),
    catalog: &PluginCatalog,
    rule: &Rule,
    labels: &Labels,
) -> DocumentCheck {
    let plugins = Plugins {
        catalog,
        lenient: false,
    };
    let checked = check_in(document, item, env, None, plugins, true, Some(rule));
    DocumentCheck {
        diagnostics: labelled_diagnostics(checked.diagnostics, labels),
        ..checked
    }
}

/// `diagnostics`, each message naming values and columns by `labels`
/// ([`labelled`]).
#[must_use]
pub fn labelled_diagnostics(diagnostics: Vec<Diagnostic>, labels: &Labels) -> Vec<Diagnostic> {
    diagnostics
        .into_iter()
        .map(|diagnostic| Diagnostic {
            message: labelled(&diagnostic.message, labels),
            ..diagnostic
        })
        .collect()
}

/// [`check_document`], in `rule` when given.
fn check_in(
    document: &Expression,
    item: Option<&str>,
    env: &Env,
    expected: Option<&Type>,
    plugins: Plugins<'_>,
    call: bool,
    rule: Option<&Rule>,
) -> DocumentCheck {
    if let Err(limit) = within_limits(document) {
        // Nothing past the limits is read, its values included.
        return DocumentCheck {
            ty: Type::Any,
            understood: false,
            diagnostics: vec![Diagnostic {
                from: 0,
                to: 0,
                severity: Severity::Error,
                message: limit.message(),
            }],
            values: Vec::new(),
        };
    }
    let values = values(document);
    let generated = generate(document, item);
    let mut diagnostics: Vec<Diagnostic> = generated
        .problems_in(rule.is_some())
        .into_iter()
        .map(|problem| Diagnostic {
            from: problem.from,
            to: problem.to,
            severity: Severity::Error,
            message: problem.kind.message(),
        })
        .collect();
    let checked = match rule {
        None => check_with(&generated.rhai, env, expected, plugins.catalog),
        Some(rule) => {
            let checked = read_rule(&generated.rhai, env, expected, plugins, call, rule, item);
            // What the scope rule says where the checker does not read the
            // Rhai, and a schedule wherever it is called.
            let mut found = called(&generated.rhai);
            if !checked.understood {
                found.extend(unread(&generated, env, rule));
            }
            let known = diagnostics.clone();
            diagnostics.extend(placed(&generated, found, &known));
            checked
        }
    };
    let faulty: Vec<Range<usize>> = diagnostics
        .iter()
        .map(|diagnostic| diagnostic.from..diagnostic.to)
        .collect();
    for diagnostic in checked.diagnostics {
        let at = generated.positions(diagnostic.from..diagnostic.to);
        if faulty.iter().any(|fault| overlaps(fault, &at)) {
            continue;
        }
        diagnostics.push(Diagnostic {
            from: at.start,
            to: at.end,
            ..diagnostic
        });
    }
    diagnostics.sort_by_key(|diagnostic| (diagnostic.from, diagnostic.to));
    DocumentCheck {
        ty: checked.ty,
        understood: checked.understood,
        diagnostics,
        values,
    }
}

/// Where a caret is in a document (DR-0074 decision 7): what a `#` or an
/// `@` typed there can pick.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CaretPlace {
    /// In code: a value, a column, a user, or an item's field can be
    /// picked, and names are completed.
    Code,
    /// In a text value's text: a value or an item's field can be picked.
    Template,
    /// In a string, a template's text, or a comment of code: nothing is
    /// read there (`FR-AUTO-212`), so nothing is picked.
    Text,
}

impl CaretPlace {
    /// Its name in the field's JSON.
    #[must_use]
    pub const fn name(self) -> &'static str {
        match self {
            Self::Code => "code",
            Self::Template => "template",
            Self::Text => "text",
        }
    }
}

/// What can be written at a caret of a document.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DocumentCompletions {
    pub place: CaretPlace,
    /// Each replacing its `from..to`, in positions.
    pub completions: Vec<Completion>,
}

impl Generated {
    /// The offset of the Rhai (UTF-16 units) a caret at `position` stands
    /// at: inside a linear entry at the same offset, at a whole entry's
    /// start or end at its start or end, inside one at its start.
    #[must_use]
    pub fn rhai_at(&self, position: usize) -> usize {
        let index = self
            .spans
            .partition_point(|span| span.positions.end < position);
        match self.spans.get(index) {
            Some(span) if span.positions.start <= position => {
                if span.linear {
                    span.rhai.start + (position - span.positions.start)
                } else if position == span.positions.end {
                    span.rhai.end
                } else {
                    span.rhai.start
                }
            }
            Some(span) => span.rhai.start,
            None => self.rhai.encode_utf16().count(),
        }
    }

    /// Whether a Rhai offset is inside a template's `code`, past its `${`
    /// and up to its `}`.
    fn in_code(&self, at: usize) -> bool {
        self.codes
            .iter()
            .any(|code| code.rhai.start + 2 <= at && at < code.rhai.end)
    }
}

/// What can be written at `position` of a document (DR-0074 decision 7),
/// read in the For each whose item is named `item` or outside one: where
/// the caret is, and, in code, the completer's offers for the Rhai there
/// against `env` and the type expected, each range in positions. Its
/// limits are counted first: past them nothing is read, and nothing is
/// offered or picked (the place is [`CaretPlace::Text`]).
#[must_use]
pub fn complete_document(
    document: &Expression,
    item: Option<&str>,
    position: usize,
    env: &Env,
    expected: Option<&Type>,
    catalog: &PluginCatalog,
) -> DocumentCompletions {
    complete_in(
        document,
        item,
        position,
        env,
        expected,
        catalog,
        None,
        &Labels::new(),
    )
}

/// [`complete_document`] with display labels (`FR-AUTO-228`), so dot-completion
/// after `#Table.` offers labelled table columns.
#[must_use]
pub fn complete_document_with(
    document: &Expression,
    item: Option<&str>,
    position: usize,
    env: &Env,
    expected: Option<&Type>,
    catalog: &PluginCatalog,
    labels: &Labels,
) -> DocumentCompletions {
    complete_in(
        document, item, position, env, expected, catalog, None, labels,
    )
}

/// What can be written at `position` of a rule's header (DR-0071, DR-0074
/// package P3, `FR-AUTO-226`): after a value and a `.`, the events its kind has
/// (`FR-AUTO-156`): `changed`; `added` and `removed` of a list, a table, or
/// a dictionary; a checklist entry's or a table row's field, to name its
/// `.changed`; after such a field, its `changed`; each matched against
/// what is typed as the writer reads it (`labels`: a column by its name).
/// Anywhere else, what [`complete_document`] offers. Each range in
/// positions.
#[must_use]
pub fn complete_header_document(
    document: &Expression,
    position: usize,
    env: &Env,
    catalog: &PluginCatalog,
    labels: &Labels,
) -> DocumentCompletions {
    let plain = complete_document_with(document, None, position, env, None, catalog, labels);
    if plain.place != CaretPlace::Code {
        return plain;
    }
    let generated = generate(document, None);
    let units: Vec<u16> = generated.rhai.encode_utf16().collect();
    let before = String::from_utf16_lossy(units.get(..generated.rhai_at(position)).unwrap_or(&[]));
    let is_name = |c: char| c.is_ascii_alphanumeric() || c == '_';
    // The word being typed, after a `.`.
    let word_start = before.trim_end_matches(is_name).len();
    let (head, word) = before.split_at(word_start);
    let Some(head) = head.strip_suffix('.') else {
        return plain;
    };
    // What stands before the `.`: a value chip, or a value chip's field/column
    // (FR-AUTO-226: check `value_chip(last)` so `v_col_<id>` is recognized as a
    // column field rather than a top-level value chip).
    let last_start = head.trim_end_matches(is_name).len();
    let (rest, last) = head.split_at(last_start);
    let (base, field) = if value_chip(last).is_some() {
        (last, None)
    } else if let Some(rest) = rest.strip_suffix('.') {
        (&rest[rest.trim_end_matches(is_name).len()..], Some(last))
    } else {
        return plain;
    };
    let Some(ty) = value_chip(base).and_then(|_| env.get(base)) else {
        return plain;
    };
    let parts = Parts::of(ty);
    let mut offers: Vec<(String, CompletionKind, &str, &str)> = Vec::new();
    let event = |name: &str, info: &'static str| {
        (name.to_owned(), CompletionKind::Keyword, "an event", info)
    };
    match field {
        Some(field) if parts == Parts::Entries => {
            let valid_field = match ty {
                Type::List { item: Some(item) } => match item.as_ref() {
                    Type::Record { fields } => fields.contains_key(field),
                    _ => false,
                },
                Type::Any => true,
                _ => false,
            };
            if !valid_field {
                return plain;
            }
            offers.push(event(
                "changed",
                "Runs when this field of an entry or row changes.",
            ));
        }
        Some(_) => return plain,
        None => {
            offers.push(event("changed", "Runs when it changes."));
            if parts != Parts::Single {
                offers.push(event("added", "Runs when something is added to it."));
                offers.push(event("removed", "Runs when something is removed from it."));
            }
            if let Type::List { item: Some(item) } = ty
                && let Type::Record { fields } = item.as_ref()
            {
                for name in fields.keys() {
                    if column_chip(name).is_some() && labels.get(name).is_none_or(String::is_empty)
                    {
                        continue;
                    }
                    offers.push((
                        name.clone(),
                        CompletionKind::Field,
                        "a field",
                        "Its .changed runs when this field of an entry or row changes.",
                    ));
                }
            }
        }
    }
    let word_units = word.encode_utf16().count();
    let from = position.saturating_sub(word_units);
    let dot_from = from.saturating_sub(1);
    DocumentCompletions {
        place: CaretPlace::Code,
        completions: offers
            .into_iter()
            // Matched as the writer reads it: a table's column by its name.
            .map(|(name, kind, detail, info)| (labelled(&name, labels), name, kind, detail, info))
            .filter(|(label, ..)| label.to_lowercase().starts_with(&word.to_lowercase()))
            .map(|(label, name, kind, detail, info)| {
                let is_column = column_chip(&name).is_some();
                Completion {
                    label,
                    kind,
                    detail: detail.to_owned(),
                    info: info.to_owned(),
                    insert: if is_column { format!(".{name}") } else { name },
                    from: if is_column { dot_from } else { from },
                    to: position,
                }
            })
            .collect(),
    }
}

/// [`complete_document`] for an expression of a rule (DR-0071,
/// `FR-AUTO-170`): `old(`, `added(`, `removed(`, and `edited(` offered only
/// where `rule`'s scope holds them, each only for a value with that part.
#[must_use]
pub fn complete_rule_document(
    document: &Expression,
    item: Option<&str>,
    position: usize,
    env: &Env,
    expected: Option<&Type>,
    catalog: &PluginCatalog,
    rule: &Rule,
) -> DocumentCompletions {
    complete_in(
        document,
        item,
        position,
        env,
        expected,
        catalog,
        Some(rule),
        &Labels::new(),
    )
}

/// [`complete_rule_document`] with display labels (`FR-AUTO-228`).
#[must_use]
#[expect(
    clippy::too_many_arguments,
    reason = "mirrors complete_rule_document with display labels"
)]
pub fn complete_rule_document_with(
    document: &Expression,
    item: Option<&str>,
    position: usize,
    env: &Env,
    expected: Option<&Type>,
    catalog: &PluginCatalog,
    rule: &Rule,
    labels: &Labels,
) -> DocumentCompletions {
    complete_in(
        document,
        item,
        position,
        env,
        expected,
        catalog,
        Some(rule),
        labels,
    )
}

/// [`complete_document`], in `rule` when given.
#[expect(
    clippy::too_many_arguments,
    reason = "shared document completion core taking rule and labels"
)]
fn complete_in(
    document: &Expression,
    item: Option<&str>,
    position: usize,
    env: &Env,
    expected: Option<&Type>,
    catalog: &PluginCatalog,
    rule: Option<&Rule>,
    labels: &Labels,
) -> DocumentCompletions {
    if within_limits(document).is_err() {
        return DocumentCompletions {
            place: CaretPlace::Text,
            completions: Vec::new(),
        };
    }
    let generated = generate(document, item);
    let at = generated.rhai_at(position);
    let template = matches!(document, Expression::Template(_));
    let place = if template && !generated.in_code(at) {
        CaretPlace::Template
    } else {
        let chars = Chars::new(&generated.rhai);
        let before: String = chars
            .chars
            .get(..chars.index(at).min(chars.chars.len()))
            .unwrap_or_default()
            .iter()
            .collect();
        match place(&Chars::new(&before)) {
            Place::Text => CaretPlace::Text,
            Place::Code | Place::Interpolation { .. } => CaretPlace::Code,
        }
    };
    let completions = if place == CaretPlace::Code {
        match rule {
            None => complete_with_labels(&generated.rhai, at, env, expected, catalog, labels),
            Some(rule) => {
                complete_rule_with_labels(&generated.rhai, at, env, expected, catalog, rule, labels)
            }
        }
        .into_iter()
        .map(|completion| {
            let at = generated.positions(completion.from..completion.to);
            Completion {
                from: at.start,
                to: at.end,
                ..completion
            }
        })
        .collect()
    } else {
        Vec::new()
    };
    DocumentCompletions { place, completions }
}

/// The names a writer knows values and columns by: each generated name
/// (DR-0070's, as [`value_name`] and [`column_name`] give it) to its
/// current name, which the app draws from the documents.
pub type Labels = BTreeMap<String, String>;

/// `text` (a problem's message, a completion's words) with each generated
/// name in it written as the writer knows it (DR-0074 decision 9): its
/// label, or, for a value or a column `labels` does not hold, "a missing
/// value" or "a missing column", never its ids. Only a generated name is
/// written so: a word of the message that is a key of `labels` but no
/// generated name (`is`, `value`) stays as it is. A generated name joined
/// to more name characters (`<name>_x`, as a hidden name of a run is
/// built) is written as its label and the rest, the rest left out when it
/// holds what may be an id (eight hex digits in a row). One pass over
/// `text`.
#[must_use]
pub fn labelled(text: &str, labels: &Labels) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(start) = rest.find(is_name_char) {
        let (before, from) = rest.split_at(start);
        out.push_str(before);
        let end = from.find(|c: char| !is_name_char(c)).unwrap_or(from.len());
        let (word, after) = from.split_at(end);
        match generated_prefix(word) {
            Some((name, missing)) => {
                out.push_str(labels.get(name).map_or(missing, String::as_str));
                let suffix = &word[name.len()..];
                if !holds_id(suffix) {
                    out.push_str(suffix);
                }
            }
            None => out.push_str(word),
        }
        rest = after;
    }
    out.push_str(rest);
    out
}

/// The lengths a generated name of ids may have: a cell's, a row's, a
/// property's, a block's, and a column's. A block's field's name runs to
/// the end of its word, so it is a word whole or nothing.
const GENERATED_LENGTHS: [usize; 5] = [161, 120, 80, 79, 42];

/// The generated name `word` is or starts with, and how a missing one is
/// told; none when it is no generated name and starts with none.
fn generated_prefix(word: &str) -> Option<(&str, &'static str)> {
    let told = |name: &str| {
        if value_chip(name).is_some() {
            Some("a missing value")
        } else if column_chip(name).is_some() {
            Some("a missing column")
        } else {
            None
        }
    };
    if !word.starts_with("v_") {
        return None;
    }
    if let Some(missing) = told(word) {
        return Some((word, missing));
    }
    GENERATED_LENGTHS.into_iter().find_map(|length| {
        let name = word.get(..length)?;
        told(name).map(|missing| (name, missing))
    })
}

/// Whether `text` holds what may be an id: eight hex digits in a row.
fn holds_id(text: &str) -> bool {
    let mut run = 0;
    for c in text.chars() {
        run = if c.is_ascii_hexdigit() { run + 1 } else { 0 };
        if run >= 8 {
            return true;
        }
    }
    false
}

/// A run's failure, at its place in the document (DR-0074 decision 9,
/// `FR-AUTO-174`): Rhai's message without its place, and the positions it
/// comes from; none when Rhai gives no place.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RunError {
    pub message: String,
    pub positions: Option<Range<usize>>,
}

impl Generated {
    /// The positions a place Rhai gives in `ran` (the text a run compiled
    /// for this Rhai: `to_run`'s rewrite of it) comes from, in decision
    /// 9's four steps, each its own unit: Rhai's line and column to a
    /// character of the text compiled, as Rhai's tokenizer counts them
    /// ([`rhai_index`]); `to_run`'s edits back to a character of the
    /// generated Rhai (`Rewrite::written_at`), which counts characters, so
    /// it comes before the next step; that character to UTF-16 units
    /// (`Chars`); and the span map to positions ([`Self::positions`]).
    pub(crate) fn run_positions(&self, ran: &Rewrite, line: usize, column: usize) -> Range<usize> {
        let index = rhai_index(&ran.text, line, column);
        let written = ran.written_at(index);
        let chars = Chars::new(&self.rhai);
        self.positions(chars.offset(written)..chars.offset(written + 1))
    }
}

/// Runs a document as a run runs an expression (DR-0074 decision 9), in
/// the For each whose item is named `item` or outside one: each of
/// `values` bound by its generated name (DR-0070's, as [`value_name`]
/// gives it) to its value read as its type, `now` (milliseconds since the
/// Unix epoch) as `now` and `today`, `trigger` as the change that fired
/// it, with the plugins of `catalog` and the run's budget. A document past
/// its limits, or whose nodes and Rhai disagree, is not run: half of it
/// would be read (`FR-AUTO-002`).
///
/// # Errors
///
/// [`RunError`], with its positions: the first limit or problem of a
/// document not run, Rhai's refusal, or the run's error.
pub fn run_document(
    document: &Expression,
    item: Option<&str>,
    values: &[(String, serde_json::Value, Type)],
    now: i64,
    trigger: &serde_json::Value,
    catalog: &PluginCatalog,
) -> Result<serde_json::Value, RunError> {
    if let Err(limit) = within_limits(document) {
        return Err(RunError {
            message: limit.message(),
            positions: None,
        });
    }
    let generated = generate(document, item);
    if let Some(problem) = generated.problems().first() {
        return Err(RunError {
            message: problem.kind.message(),
            positions: Some(problem.from..problem.to),
        });
    }
    let env: Env = values
        .iter()
        .map(|(name, _, ty)| (name.clone(), ty.clone()))
        .collect();
    let mut bindings = Bindings::values(
        values.iter().cloned(),
        now,
        trigger,
        (
            serde_json::Value::Object(serde_json::Map::new()),
            Type::Dict,
        ),
    )
    .map_err(|message| RunError {
        message,
        positions: None,
    })?;
    engine::run_budget(|| run_generated(&generated, &env, catalog, &mut bindings))
}

/// Runs a document's Rhai as a run does (DR-0074 decision 9): `to_run`'s
/// rewrite of it against `env` and `catalog` compiled and evaluated with
/// `bindings`, a refusal or an error placed on the document.
///
/// # Errors
///
/// [`RunError`]: Rhai's refusal or the run's error, with its positions.
pub(crate) fn run_generated(
    generated: &Generated,
    env: &Env,
    catalog: &PluginCatalog,
    bindings: &mut Bindings,
) -> Result<serde_json::Value, RunError> {
    let ran = rewrite(&generated.rhai, env, catalog);
    let placed = |error: Placed| RunError {
        message: error.message,
        positions: error
            .at
            .map(|(line, column)| generated.run_positions(&ran, line, column)),
    };
    let ast = engine::compile_placed(bindings, &ran.text).map_err(placed)?;
    engine::evaluate_placed(bindings, &ast).map_err(placed)
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;
    use std::fmt::Write as _;

    use planrs_richtext::expression::{read, write};
    use serde_json::{Value as Json, json};

    use super::*;
    use crate::dsl::service::check::{Rewrite, check, rewrite};
    use crate::dsl::{Env, Severity, Type};
    use crate::engine::{self, Bindings};

    /// 2026-12-03 12:00 UTC.
    const NOON: i64 = 1_796_299_200_000;
    const DOC: &str = "0190a000-0000-7000-8000-00000000d0c1";
    const STATUS: &str = "0190a000-0000-7000-8000-00000000a001";
    const ASSIGNEES: &str = "0190a000-0000-7000-8000-00000000a002";
    const NOTES: &str = "0190a000-0000-7000-8000-00000000a003";
    const PROGRESS: &str = "0190a000-0000-7000-8000-00000000a004";
    const TASKS: &str = "0190a000-0000-7000-8000-0000000b10c1";
    const ROW: &str = "0190a000-0000-7000-8000-000000000a01";
    const COLUMN: &str = "0190a000-0000-7000-8000-00000000c011";
    const ANA: &str = "0190a000-0000-7000-8000-0000000000a1";

    /// A property's `value` of the page, with `of` when given.
    fn value(id: &str, of: Option<&str>) -> String {
        let of = of.map_or_else(String::new, |of| format!(" of=\"{of}\""));
        format!("<value doc=\"{DOC}\"{of} property=\"{id}\"/>")
    }

    fn user(id: &str) -> String {
        format!("<user id=\"{id}\"/>")
    }

    fn column(id: &str) -> String {
        format!("<column id=\"{id}\"/>")
    }

    /// The document `inner` spells in a version 1 root.
    fn document(inner: &str) -> Expression {
        let xml = if inner.is_empty() {
            "<expression v=\"1\"/>".to_owned()
        } else {
            format!("<expression v=\"1\">{inner}</expression>")
        };
        read(&xml).unwrap_or_else(|error| panic!("{xml}: {error:?}"))
    }

    /// A property's DR-0070 name.
    fn name(id: &str) -> String {
        format!("v_{}_prop_{}", DOC.replace('-', "_"), id.replace('-', "_"))
    }

    fn column_rhai() -> String {
        column_name(COLUMN)
    }

    /// The spike's condition: a chip, an old value, a list holding a user,
    /// and a Rhai template holding a chip.
    fn condition() -> String {
        format!(
            "{} != {} &amp;&amp; {}.contains({}) &amp;&amp; `Status: ${{{}}}` == &quot;Status: Done&quot;",
            value(STATUS, None),
            value(STATUS, Some("old")),
            value(ASSIGNEES, None),
            user(ANA),
            value(STATUS, None)
        )
    }

    /// The spike's text value: a chip, an old value, the escapes, and a
    /// `code` holding a row's field.
    fn shipped() -> String {
        format!(
            "<template>Shipped: {} (was {}) `q` ${{lit}} \\<code>row.{}</code></template>",
            value(NOTES, None),
            value(STATUS, Some("old")),
            column(COLUMN)
        )
    }

    /// A text value's escapes: a line feed first, a backtick, a literal
    /// `${`, backslashes before nodes, a carriage return, a `$` before a
    /// node, and a backslash before the closing backtick.
    fn escapes() -> String {
        format!(
            "<template>\nfirst `q` ${{lit}} \\{} \\\\{}&#xD;\n${} end \\</template>",
            value(NOTES, None),
            value(STATUS, None),
            value(NOTES, None)
        )
    }

    /// The generation cases: name, document, and the For each's item.
    #[allow(clippy::too_many_lines)]
    fn generation_cases() -> Vec<(&'static str, String, Option<&'static str>)> {
        let status = value(STATUS, None);
        let col = column(COLUMN);
        let chip = name(STATUS);
        let added_chip = format!(
            "added(v_{}_blk_{})",
            DOC.replace('-', "_"),
            TASKS.replace('-', "_")
        );
        vec![
            ("a condition", condition(), None),
            ("a text value with a template", shipped(), None),
            (
                "a text value of text only",
                "<template>Done &quot;now&quot;\n\tok \\</template>".to_owned(),
                None,
            ),
            ("the empty expression", String::new(), None),
            ("an empty text value", "<template/>".to_owned(), None),
            (
                "Rhai that XML escapes",
                format!(
                    "{} &lt; 3 &amp;&amp; &quot;a&quot; != &quot;b&quot;&#xD;\n// done",
                    value(PROGRESS, None)
                ),
                None,
            ),
            (
                "text of two UTF-16 units before a node",
                format!(
                    "&quot;\u{1F600}&quot; + {} != &quot;\u{e9}&quot;",
                    value(NOTES, None)
                ),
                None,
            ),
            (
                "a value of each place, and the change's values",
                format!(
                    "[<value block=\"{TASKS}\" doc=\"{DOC}\"/>, <value block=\"{TASKS}\" doc=\"{DOC}\" field=\"checked\"/>, \
                     <value block=\"{TASKS}\" doc=\"{DOC}\" row=\"{ROW}\"/>, \
                     <value block=\"{TASKS}\" column=\"{COLUMN}\" doc=\"{DOC}\" row=\"{ROW}\"/>, \
                     <value block=\"{TASKS}\" doc=\"{DOC}\" of=\"added\"/>, <value block=\"{TASKS}\" doc=\"{DOC}\" of=\"removed\"/>, \
                     <value block=\"{TASKS}\" doc=\"{DOC}\" of=\"edited\"/>, {}]",
                    value(STATUS, Some("old"))
                ),
                None,
            ),
            (
                "a row's field after a dot",
                format!("row.{col} == &quot;Open&quot;"),
                None,
            ),
            (
                "an item's fields in a For each",
                format!(
                    "<item field=\"checked\"/> &amp;&amp; <item field=\"label\" of=\"old\"/> != <item field=\"label\"/> \
                     &amp;&amp; <item column=\"{COLUMN}\"/> != <item column=\"{COLUMN}\" of=\"old\"/>"
                ),
                Some("t"),
            ),
            (
                "an item outside a For each",
                "<item field=\"checked\"/> == true".to_owned(),
                None,
            ),
            (
                "a text value with an item and code",
                format!(
                    "<template>Task <item field=\"label\"/>: <code>{} + 1</code></template>",
                    value(PROGRESS, None)
                ),
                Some("t"),
            ),
            ("a text value's escapes", escapes(), None),
            // The exact-range rule (FR-AUTO-212, FR-AUTO-213).
            (
                "a node joined to a name before it",
                format!("x{status} == 1"),
                None,
            ),
            (
                "a node joined to a name after it",
                format!("{status}1 == 1"),
                None,
            ),
            (
                "a column after a dot, and one not",
                format!("row.{col} + {col}"),
                None,
            ),
            (
                "a node in a Rhai template's code, in its text, in a string, and in a comment",
                format!(
                    "`${{{status}}}` + `a {status}` + &quot;{status}&quot; /* {} */ + 1",
                    user(ANA)
                ),
                None,
            ),
            (
                "text spelling each node",
                format!(
                    "{chip} + row.{} + user(&quot;{ANA}&quot;) + old({status}) + {added_chip} + user(status) + x.user(&quot;{ANA}&quot;)",
                    column_rhai()
                ),
                None,
            ),
            (
                "an item joined to what is beside it",
                "x.<item field=\"checked\"/> + 1<item field=\"label\"/> + <item field=\"label\"/>y"
                    .to_owned(),
                Some("t"),
            ),
            // E2: a template's `code` keeps to its `${…}` (the E1 review).
            (
                "a template's code with a line comment",
                "<template>A<code>1 // x</code>\n}B</template>".to_owned(),
                None,
            ),
            (
                "a template's code opening a comment another closes",
                "<template><code>1 /* </code>text<code> */ + 2</code></template>".to_owned(),
                None,
            ),
            (
                "a template's code opening a string across a value",
                format!("<template><code>&quot;a</code>{status}<code>b&quot;</code></template>"),
                None,
            ),
            (
                "a template's code of a character's escape is the character",
                format!("<template>a<code>&quot;\\\\&quot;</code>{status}</template>"),
                None,
            ),
            // DR-0071 package T1: a lambda's item read as it was is code,
            // no node, in a rule (the checker's tree reads it); outside
            // one, as here, a call of old that is no node (the T1 review).
            // The For each's item written so is text spelling a node
            // (FR-AUTO-213).
            (
                "a lambda's item read as it was outside a rule is a call of old",
                format!(
                    "<value doc=\"{DOC}\" block=\"{TASKS}\"/>.any(|r| old(r.checked) != r.{col})"
                ),
                Some("t"),
            ),
            (
                "the For each's item read as it was in text spells a node",
                "old(t.checked) || old(r.label)".to_owned(),
                Some("t"),
            ),
            // DR-0071 package T1: a header, its events' nodes and its
            // schedule's arguments, for the header's field.
            (
                "a header",
                format!(
                    "<value doc=\"{DOC}\" block=\"{TASKS}\"/>.checked.changed, \
                     <value doc=\"{DOC}\" block=\"{TASKS}\"/>.{col}.changed, \
                     schedule(&quot;0 9 * * 1-5&quot;, &quot;Europe/Lisbon&quot;)"
                ),
                None,
            ),
        ]
    }

    /// The import cases: name, Rhai, the For each's item, and whether a
    /// template is asked for.
    fn import_cases() -> Vec<(&'static str, String, Option<&'static str>, bool)> {
        let s = name(STATUS);
        let col = column_rhai();
        let condition = generate(&document(&condition()), None).rhai;
        let shipped = generate(&document(&shipped()), None).rhai;
        let escapes = generate(&document(&escapes()), None).rhai;
        vec![
            ("a condition's generated Rhai", condition, None, false),
            (
                "a chip in a string and a comment, a method user, and old with a space",
                format!(
                    "{s} == \"{s}\" /* {s} */ && x.user(\"{ANA}\") == user(\"{ANA}\") && old ({s}) == 1"
                ),
                None,
                false,
            ),
            (
                "an item's fields in a For each",
                format!("t.checked && old(t.label) != t.label && t.{col} != old(t.{col})"),
                Some("t"),
                false,
            ),
            (
                "an item's fields spelled otherwise stay text",
                "t . checked && t.checkedx && x.t.label && old (t.label)".to_owned(),
                Some("t"),
                false,
            ),
            (
                "an item's fields outside a For each",
                format!("t.checked && t.{col}"),
                None,
                false,
            ),
            (
                "a chip whose field the format cannot hold stays text",
                format!(
                    "v_{}_blk_{}_f_1st",
                    DOC.replace('-', "_"),
                    TASKS.replace('-', "_")
                ),
                None,
                false,
            ),
            ("a text value's generated Rhai", shipped, None, true),
            ("a text value's escapes, generated", escapes, None, true),
            (
                "a string literal",
                "\"Done \\\"now\\\"\\n\\tok \\\\\"".to_owned(),
                None,
                true,
            ),
            (
                "a template of text only",
                "  `a ``b`` \\${c}`  ".to_owned(),
                None,
                true,
            ),
            (
                "a template as Rhai reads its line breaks",
                format!("`\r\nfirst\r\nsecond ${{{s}}}`"),
                None,
                true,
            ),
            (
                "a template with an item and code",
                format!("`Task ${{t.label}}: ${{{s} + 1}} ${{\"\\\\\"}}x`"),
                Some("t"),
                true,
            ),
            (
                "two templates are no template",
                format!("`a` + {s}"),
                None,
                true,
            ),
            (
                "an escape generation never writes",
                "\"\\x41\"".to_owned(),
                None,
                true,
            ),
            ("an empty interpolation", "`a ${}`".to_owned(), None, true),
            ("a template not closed", "`a ${b}".to_owned(), None, true),
            ("code is no template", s, None, true),
            (
                "a character XML forbids",
                "1 +\u{1} 2".to_owned(),
                None,
                false,
            ),
            (
                "a character XML forbids, in a template",
                "`a\u{b}`".to_owned(),
                None,
                true,
            ),
        ]
    }

    fn problem_kind(kind: ProblemKind) -> String {
        match kind {
            ProblemKind::NothingRead => "nothing-read".to_owned(),
            ProblemKind::ItemOutsideForEach => "item-outside-for-each".to_owned(),
            ProblemKind::Unclosed => "unclosed".to_owned(),
            ProblemKind::Spelled(Spelled::Value) => "spelled-value".to_owned(),
            ProblemKind::Spelled(Spelled::Column) => "spelled-column".to_owned(),
            ProblemKind::Spelled(Spelled::User) => "spelled-user".to_owned(),
            ProblemKind::Spelled(Spelled::Call(call)) => format!("spelled-call-{call}"),
        }
    }

    fn node_kind(kind: NodeKind) -> &'static str {
        match kind {
            NodeKind::Value => "value",
            NodeKind::Column => "column",
            NodeKind::User => "user",
            NodeKind::Item => "item",
        }
    }

    /// The vectors, as `tests/document-vectors.json` holds them: what
    /// generation and import give for each case.
    fn vectors() -> Json {
        let generation: Vec<Json> = generation_cases()
            .into_iter()
            .map(|(case, inner, item)| {
                let document = document(&inner);
                let generated = generate(&document, item);
                json!({
                    "name": case,
                    "xml": write(&document),
                    "item": item,
                    "rhai": generated.rhai,
                    "spans": generated.spans.iter().map(|span| json!([
                        span.rhai.start, span.rhai.end, span.positions.start, span.positions.end,
                        if span.linear { "linear" } else { "whole" }
                    ])).collect::<Vec<_>>(),
                    "nodes": generated.nodes.iter().map(|node| json!({
                        "kind": node_kind(node.kind),
                        "position": node.position,
                        "rhai": [node.rhai.start, node.rhai.end],
                    })).collect::<Vec<_>>(),
                    "problems": generated.problems().iter().map(|problem| json!({
                        "from": problem.from,
                        "to": problem.to,
                        "kind": problem_kind(problem.kind),
                    })).collect::<Vec<_>>(),
                })
            })
            .collect();
        let import: Vec<Json> = import_cases()
            .into_iter()
            .map(|(case, rhai, item, template)| {
                let outcome = if template {
                    import_template(&rhai, item)
                        .map(|document| document.map(|document| write(&document)))
                } else {
                    import(&rhai, item).map(|document| Some(write(&document)))
                };
                let mut entry =
                    json!({ "name": case, "rhai": rhai, "item": item, "template": template });
                match outcome {
                    Ok(xml) => entry["xml"] = json!(xml),
                    Err(ImportError::Forbidden(forbidden)) => {
                        entry["forbidden"] = json!(forbidden.at);
                    }
                    Err(ImportError::TooLarge) => entry["refused"] = json!("tooLarge"),
                    Err(ImportError::ItemName) => entry["refused"] = json!("itemName"),
                }
                entry
            })
            .collect();
        json!({
            "about": "DR-0074 package E1's shared vectors, pinning positions for packages E2 and E3: for each document (its canonical XML, read in a For each whose item is named item, or outside one), the Rhai it generates, its span map (each entry [rhai from, rhai to, position from, position to, linear or whole], the Rhai in UTF-16 units, positions as ProseMirror counts the field's document), its nodes (position, and the range of the Rhai that is its own), and the problems of the two-way exact-range rule (FR-AUTO-212, FR-AUTO-213), in positions; and for each Rhai text pasted, as code or as a text value (template), the document it imports as (its canonical XML; null when it is no template), or where the first character XML forbids is (FR-AUTO-220). Written by crates/planrs-automation/src/dsl/service/document.rs: UPDATE_DOCUMENT_VECTORS=1 scripts/cargo test -p planrs-automation --lib document::tests.",
            "generation": generation,
            "import": import,
        })
    }

    /// JSON as the vectors are written: two spaces, each entry of an
    /// array of spans, nodes, or problems on one line.
    fn vectors_text(value: &Json) -> String {
        fn write_value(out: &mut String, value: &Json, indent: usize, compact: bool) {
            let pad = |out: &mut String, depth: usize| {
                out.push('\n');
                out.push_str(&"  ".repeat(depth));
            };
            match value {
                _ if compact => out.push_str(&value.to_string()),
                Json::Object(object) if !object.is_empty() => {
                    out.push('{');
                    for (index, (key, item)) in object.iter().enumerate() {
                        if index > 0 {
                            out.push(',');
                        }
                        pad(out, indent + 1);
                        let _ = write!(out, "{}: ", Json::from(key.as_str()));
                        let compact = matches!(key.as_str(), "spans" | "nodes" | "problems");
                        if compact && item.as_array().is_some_and(|items| !items.is_empty()) {
                            out.push('[');
                            for (index, entry) in item.as_array().into_iter().flatten().enumerate()
                            {
                                if index > 0 {
                                    out.push(',');
                                }
                                pad(out, indent + 2);
                                write_value(out, entry, indent + 2, true);
                            }
                            pad(out, indent + 1);
                            out.push(']');
                        } else {
                            write_value(out, item, indent + 1, false);
                        }
                    }
                    pad(out, indent);
                    out.push('}');
                }
                Json::Array(items) if !items.is_empty() => {
                    out.push('[');
                    for (index, item) in items.iter().enumerate() {
                        if index > 0 {
                            out.push(',');
                        }
                        pad(out, indent + 1);
                        write_value(out, item, indent + 1, false);
                    }
                    pad(out, indent);
                    out.push(']');
                }
                other => out.push_str(&other.to_string()),
            }
        }
        let mut out = String::new();
        write_value(&mut out, value, 0, false);
        out.push('\n');
        out
    }

    // The T1 review: a lambda's item read as it was spells no node only in
    // a rule, and only written exactly `old(`, a function's call.
    #[test]
    fn a_lambdas_item_read_as_it_was_is_code_only_in_a_rule() {
        let tasks = format!("<value doc=\"{DOC}\" block=\"{TASKS}\"/>");
        for (call, in_rule) in [
            ("old(r.checked)", 0),
            ("old (r.checked)", 1),
            ("old!(r.checked)", 1),
            ("y.old(r.checked)", 1),
        ] {
            let generated = generate(&document(&format!("{tasks}.any(|r| {call})")), Some("t"));
            assert_eq!(generated.problems_in(true).len(), in_rule, "{call}");
            assert_eq!(generated.problems_in(false).len(), 1, "{call}");
        }
    }

    const VECTORS: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/document-vectors.json");

    // DR-0074 package E1: the shared vectors are what generation, the
    // span map, the two-way check, and import give, every case of them
    // (`UPDATE_DOCUMENT_VECTORS=1` writes them).
    #[test]
    fn the_vectors_are_what_the_crate_gives() {
        let text = vectors_text(&vectors());
        if std::env::var_os("UPDATE_DOCUMENT_VECTORS").is_some_and(|value| value == "1") {
            std::fs::write(VECTORS, &text).unwrap();
        }
        let stored = std::fs::read_to_string(VECTORS).unwrap();
        assert!(
            stored == text,
            "tests/document-vectors.json differs from what the crate gives (UPDATE_DOCUMENT_VECTORS=1 writes it)"
        );
        // Each span map covers its Rhai, in order, without a gap.
        for case in vectors()["generation"].as_array().unwrap() {
            let mut at = 0;
            for span in case["spans"].as_array().unwrap() {
                assert_eq!(span[0], at, "{}", case["name"]);
                at = span[1].as_u64().unwrap();
            }
            let units = case["rhai"].as_str().unwrap().encode_utf16().count();
            assert_eq!(at, units as u64, "{}", case["name"]);
        }
    }

    /// The types the documents give each value the tests' documents name.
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
                    fields: BTreeMap::from([(column_rhai(), Type::String)]),
                },
            ),
        ])
    }

    fn rewritten(rhai: &str, env: &Env) -> Rewrite {
        rewrite(rhai, env, &crate::plugins::catalog())
    }

    fn values() -> Vec<(String, Json)> {
        vec![
            (name(STATUS), json!("Done")),
            (name(NOTES), json!("N")),
            (name(PROGRESS), json!(40)),
            (name(ASSIGNEES), json!([ANA])),
            ("row".to_owned(), json!({ column_rhai(): "Blocked" })),
        ]
    }

    /// Runs generated Rhai as a run does: `to_run`'s rewrite, then the
    /// engine with every value of `env` bound.
    fn run(rhai: &str, env: &Env) -> Result<Json, String> {
        let values = values();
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

    // DR-0074 decision 4 (the spike's (a)): a document generates Rhai the
    // checker accepts and the engine runs, a text value's escapes read as
    // Rhai reads them, and one document gives one Rhai.
    #[test]
    fn generated_rhai_is_checked_and_run() {
        let env = env();
        let condition = generate(&document(&condition()), None);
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
        assert_eq!(run(&condition.rhai, &env), Ok(json!(true)));

        let shipped_doc = document(&shipped());
        let shipped = generate(&shipped_doc, None);
        let n = name(NOTES);
        let col = column_rhai();
        assert_eq!(
            shipped.rhai,
            format!(
                "`Shipped: ${{{n}}} (was ${{old({s})}}) ``q`` \\${{lit}} ${{\"\\\\\"}}${{row.{col}}}`"
            )
        );
        let checked = check(&shipped.rhai, &env, Some(&Type::String));
        assert_eq!(checked.diagnostics, []);
        assert_eq!(
            run(&shipped.rhai, &env),
            Ok(json!("Shipped: N (was ) `q` ${lit} \\Blocked"))
        );

        // Text only: a string literal.
        let plain = generate(
            &document("<template>Done &quot;now&quot;\n\tok \\</template>"),
            None,
        );
        assert_eq!(plain.rhai, "\"Done \\\"now\\\"\\n\\tok \\\\\"");
        assert_eq!(run(&plain.rhai, &env), Ok(json!("Done \"now\"\n\tok \\")));

        // Every escape of a template's text reads back as the text: a line
        // feed first, a carriage return before a line feed, backslashes
        // before nodes, a `$` before one, a backslash at the end.
        let escapes = generate(&document(&escapes()), None);
        assert_eq!(
            run(&escapes.rhai, &env),
            Ok(json!("\nfirst `q` ${lit} \\N \\\\Done\r\n$N end \\"))
        );
        // Each text of one character that Rhai's template reads apart,
        // before a node, after it, and alone.
        for text in [
            "\\", "\\\\", "$", "`", "\r", "\n", "\r\n", "${", "\\${", "$${", "\\\r", "\n\\",
        ] {
            let spelled = text.replace('&', "&amp;").replace('\r', "&#xD;");
            for (inner, expected) in [
                (
                    format!("<template>{spelled}{}</template>", value(NOTES, None)),
                    format!("{text}N"),
                ),
                (
                    format!("<template>{}{spelled}</template>", value(NOTES, None)),
                    format!("N{text}"),
                ),
                (
                    format!(
                        "<template>{spelled}{}{spelled}</template>",
                        value(NOTES, None)
                    ),
                    format!("{text}N{text}"),
                ),
                (format!("<template>{spelled}</template>"), text.to_owned()),
            ] {
                let generated = generate(&document(&inner), None);
                assert_eq!(
                    run(&generated.rhai, &env),
                    Ok(json!(expected)),
                    "{inner:?} → {}",
                    generated.rhai
                );
            }
        }
        // One document, one Rhai.
        assert_eq!(generate(&shipped_doc, None), shipped);
    }

    /// The problems the checker finds in a document's Rhai, in positions.
    fn checked_positions(
        inner: &str,
        env: &Env,
        expected: Option<&Type>,
    ) -> Vec<(Range<usize>, Severity)> {
        let generated = generate(&document(inner), None);
        check(&generated.rhai, env, expected)
            .diagnostics
            .iter()
            .map(|diagnostic| {
                (
                    generated.positions(diagnostic.from..diagnostic.to),
                    diagnostic.severity,
                )
            })
            .collect()
    }

    /// Each value of [`values`] with its type.
    fn typed_values() -> Vec<(String, Json, Type)> {
        let env = env();
        values()
            .into_iter()
            .map(|(name, value)| {
                let ty = env[&name].clone();
                (name, value, ty)
            })
            .collect()
    }

    /// A document run as a run runs it: its error, and the positions it
    /// lands on.
    fn run_error(inner: &str) -> RunError {
        run_document(
            &document(inner),
            None,
            &typed_values(),
            NOON,
            &json!({ "kind": "schedule", "handle": "" }),
            &crate::plugins::catalog(),
        )
        .unwrap_err()
    }

    // DR-0074 decisions 3, 4, and 9 (the spike's (b)): a problem in text
    // lands on its characters, one at a node on the node, one inside a
    // template's `code` on what it holds; a run's error lands too.
    #[test]
    fn problems_and_errors_land_on_the_document() {
        let env = env();
        // " > 0 && " is positions 2–10, so `1 - "a"` is 10–17.
        let in_text = format!(
            "{} &gt; 0 &amp;&amp; 1 - &quot;a&quot; &gt; 0",
            value(PROGRESS, None)
        );
        assert_eq!(
            checked_positions(&in_text, &env, None),
            [(10..17, Severity::Error)]
        );
        // A missing value at its node, 1–2.
        let gone = "0190a000-0000-7000-8000-00000000ffff";
        let missing = format!("{} == &quot;a&quot;", value(gone, None));
        assert_eq!(
            checked_positions(&missing, &env, None),
            [(1..2, Severity::Error)]
        );
        // A node with the text around it: both, 1–6.
        let at_node = format!("{} * 2", value(STATUS, None));
        assert_eq!(
            checked_positions(&at_node, &env, Some(&Type::Integer)),
            [(1..6, Severity::Error)]
        );
        // Inside a template's `code`: the column at 37, inside the code at
        // 32–39; the chips at 10 and 17; the template's content 38, 40 with
        // its edges.
        let shipped = generate(&document(&shipped()), None);
        let nodes: Vec<usize> = shipped.nodes.iter().map(|node| node.position).collect();
        assert_eq!(nodes, [10, 17, 37]);
        assert_eq!(
            shipped.spans.last().map(|span| span.positions.end),
            Some(40)
        );
        let edges: Vec<Range<usize>> = shipped
            .spans
            .iter()
            .filter(|span| matches!(&shipped.rhai[span.rhai.clone()], "${" | "}"))
            .map(|span| span.positions.clone())
            .collect();
        assert_eq!(edges, [32..33, 38..39]);
        let mut no_column = env;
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
            .map(|diagnostic| shipped.positions(diagnostic.from..diagnostic.to))
            .collect();
        assert_eq!(mapped, vec![37..38]);
        // The condition's nodes, as the web spike's editor counts them.
        let condition = generate(&document(&condition()), None);
        let nodes: Vec<usize> = condition.nodes.iter().map(|node| node.position).collect();
        assert_eq!(nodes, [1, 6, 11, 22, 39]);
        assert_eq!(
            condition.spans.last().map(|span| span.positions.end),
            Some(60)
        );
    }

    // DR-0074 decision 9 (E2): a document is checked from its nodes and
    // its Rhai, every problem in positions: the limits first, the two-way
    // check's problems without the checker telling the same place again,
    // the checker's in text and at nodes; its values are its nodes'.
    #[test]
    fn a_document_is_checked_in_positions() {
        let env = env();
        let checked = |inner: &str, expected: Option<&Type>| {
            check_document(
                &document(inner),
                None,
                &env,
                expected,
                &crate::plugins::catalog(),
            )
        };
        let places = |check: &DocumentCheck| -> Vec<(usize, usize)> {
            check
                .diagnostics
                .iter()
                .map(|diagnostic| (diagnostic.from, diagnostic.to))
                .collect()
        };
        // In text, at a node, and a missing value at its node.
        let in_text = checked(
            &format!(
                "{} &gt; 0 &amp;&amp; 1 - &quot;a&quot; &gt; 0",
                value(PROGRESS, None)
            ),
            None,
        );
        assert_eq!(places(&in_text), [(10, 17)]);
        let at_node = checked(&value(STATUS, None), Some(&Type::Integer));
        assert_eq!(places(&at_node), [(1, 2)]);
        let gone = "0190a000-0000-7000-8000-00000000ffff";
        let missing = checked(&format!("{} == &quot;a&quot;", value(gone, None)), None);
        assert_eq!(places(&missing), [(1, 2)]);
        assert!(missing.diagnostics[0].message.contains("missing"));
        // A node joined to a name: the two-way check says so, once.
        let joined = checked(&format!("x{} == 1", value(STATUS, None)), None);
        assert_eq!(places(&joined), [(2, 3)]);
        assert_eq!(
            joined.diagnostics[0].message,
            ProblemKind::NothingRead.message()
        );
        // A clean condition: its type, and its values, each once.
        let condition = checked(&condition(), Some(&Type::Boolean));
        assert_eq!(condition.diagnostics, []);
        assert_eq!(condition.ty, Type::Boolean);
        let named: Vec<String> = condition.values.iter().map(value_name).collect();
        assert_eq!(named, [name(STATUS), name(ASSIGNEES)]);
        assert!(condition.values.iter().all(|value| value.of.is_none()));
        // Past the limits: told first, nothing else read.
        let values: Vec<String> = (0..65).map(|_| value(PROGRESS, None)).collect();
        let over = checked(&values.join(" + "), None);
        assert_eq!(over.diagnostics.len(), 1);
        assert_eq!(
            over.diagnostics[0].message,
            Limit::Nodes { count: 65 }.message()
        );
        assert!(!over.understood);
        // E3: nor are its values.
        assert_eq!(over.values, []);
    }

    // DR-0074 decision 7 (E2): at a caret of a document, where it is, and
    // in code the completer's offers, their ranges in positions.
    #[test]
    fn a_document_is_completed_at_a_caret() {
        let env = env();
        let complete = |inner: &str, position: usize| {
            complete_document(
                &document(inner),
                None,
                position,
                &env,
                None,
                &crate::plugins::catalog(),
            )
        };
        // After a text value's `.le`: the node at 1, `.le` 2–5.
        let after = complete(&format!("{}.le", value(STATUS, None)), 5);
        assert_eq!(after.place, CaretPlace::Code);
        let len = after
            .completions
            .iter()
            .find(|completion| completion.label == "length")
            .unwrap_or_else(|| panic!("{after:?}"));
        assert_eq!((len.from, len.to), (3, 5));
        // In a text value's `code`: `a` 1, the code 2–8, its node 3, `.le`
        // 4–7.
        let inside = complete(
            &format!(
                "<template>a<code>{}.le</code></template>",
                value(STATUS, None)
            ),
            7,
        );
        assert_eq!(inside.place, CaretPlace::Code);
        let len = inside
            .completions
            .iter()
            .find(|completion| completion.label == "length")
            .unwrap_or_else(|| panic!("{inside:?}"));
        assert_eq!((len.from, len.to), (5, 7));
        // In a text value's text, and in a string of code.
        let text = complete(
            &format!(
                "<template>a b<code>{}.le</code></template>",
                value(STATUS, None)
            ),
            2,
        );
        assert_eq!(
            (text.place, text.completions.len()),
            (CaretPlace::Template, 0)
        );
        let string = complete("x + &quot;ab&quot;", 7);
        assert_eq!(
            (string.place, string.completions.len()),
            (CaretPlace::Text, 0)
        );
    }

    // DR-0074 decision 9 (E2): a run's error lands on the document through
    // the four steps, each where it can go wrong: Rhai's line and column
    // over several lines and past its tokenizer's quirks, `to_run`'s edits,
    // characters of two UTF-16 units, and the span map; its message holds
    // no place of the Rhai run.
    #[test]
    fn run_errors_land_on_the_document() {
        let env = env();
        // Rhai points at the index `5`; " > [1, 2][5]" starts at 2.
        let inner = format!("{} &gt; [1, 2][5]", value(PROGRESS, None));
        let failing = generate(&document(&inner), None);
        assert_eq!(rewritten(&failing.rhai, &env).text, failing.rhai);
        let error = run_error(&inner);
        assert_eq!(error.positions, Some(12..13), "{error:?}");
        assert!(!error.message.contains("(line "), "{error:?}");
        // On a second line, after a character of two UTF-16 units, and
        // after the `truthy(` `to_run` writes: the `/` is UTF-16 unit 22 of
        // the text, which starts at position 2.
        let inner = format!(
            "{} &amp;&amp;\n  &quot;\u{1F600}&quot; != &quot;&quot; &amp;&amp; 1 / 0 &gt; 0",
            value(NOTES, None)
        );
        let failing = generate(&document(&inner), None);
        assert!(rewritten(&failing.rhai, &env).text.starts_with("truthy("));
        let error = run_error(&inner);
        assert_eq!(error.positions, Some(24..25), "{error:?}");
        assert!(error.message.contains("zero"), "{error:?}");
        // A carriage return ends a `//` comment and starts Rhai's line 2:
        // the `/` is position 20.
        let error = run_error(&format!(
            "{} == &quot;x&quot; // a&#xD;|| 1 / 0 &gt; 0",
            value(NOTES, None)
        ));
        assert_eq!(error.positions, Some(20..21), "{error:?}");
        // A template's `\${` is a column short in Rhai's count: the `/` is
        // position 19.
        let error = run_error(&format!(
            "{} == `\\${{x}}` || 1 / 0 &gt; 0",
            value(NOTES, None)
        ));
        assert_eq!(error.positions, Some(19..20), "{error:?}");
        // Inside a text value's `code`, at 2–9: the index `3` at 7.
        let error = run_error("<template>a<code>[1][3]</code></template>");
        assert_eq!(error.positions, Some(7..8), "{error:?}");
        // A document whose nodes and Rhai disagree is not run.
        let error = run_error(&format!("x{}", value(NOTES, None)));
        assert_eq!(error.positions, Some(2..3), "{error:?}");
    }

    // DR-0074 decision 4, FR-AUTO-212, FR-AUTO-213: nodes and code agree
    // both ways, exactly.
    #[test]
    fn nodes_and_code_agree_exactly() {
        let problems = |inner: &str, item: Option<&str>| -> Vec<(Range<usize>, ProblemKind)> {
            generate(&document(inner), item)
                .problems()
                .into_iter()
                .map(|problem| (problem.from..problem.to, problem.kind))
                .collect()
        };
        let status = value(STATUS, None);
        let col = column(COLUMN);
        for (_, inner, item) in generation_cases().into_iter().take(13) {
            let expected: &[(Range<usize>, ProblemKind)] =
                if inner.starts_with("<item field=\"checked\"/> == true") {
                    &[(1..2, ProblemKind::ItemOutsideForEach)]
                } else {
                    &[]
                };
            assert_eq!(problems(&inner, item), expected, "{inner}");
        }
        // Joined to a name before it, or after it.
        assert_eq!(
            problems(&format!("x{status} == 1"), None),
            [(2..3, ProblemKind::NothingRead)]
        );
        assert_eq!(
            problems(&format!("{status}1 == 1"), None),
            [(1..2, ProblemKind::NothingRead)]
        );
        assert_eq!(
            problems(&format!("x.{status}"), None),
            [(3..4, ProblemKind::NothingRead)]
        );
        // A column after a `.`, and one not.
        assert_eq!(
            problems(&format!("row.{col} + {col}"), None),
            [(9..10, ProblemKind::NothingRead)]
        );
        // In a Rhai template's code it is read; in its text, a string, or
        // a comment, it is not.
        assert_eq!(
            problems(
                &format!(
                    "`${{{status}}}` + `a {status}` + &quot;{status}&quot; /* {} */ + 1",
                    user(ANA)
                ),
                None
            ),
            [
                (13..14, ProblemKind::NothingRead),
                (19..20, ProblemKind::NothingRead),
                (25..26, ProblemKind::NothingRead),
            ]
        );
        // Text spelling a node, and `old(` typed around a picked value.
        let spelled = problems(
            &format!(
                "{} + user(&quot;{ANA}&quot;) + old({status}) + user(status) + x.user(&quot;{ANA}&quot;)",
                name(STATUS)
            ),
            None,
        );
        let kinds: Vec<ProblemKind> = spelled.iter().map(|(_, kind)| *kind).collect();
        assert_eq!(
            kinds,
            [
                ProblemKind::Spelled(Spelled::Value),
                ProblemKind::Spelled(Spelled::User),
                ProblemKind::Spelled(Spelled::Call("old")),
                ProblemKind::Spelled(Spelled::Call("user")),
                ProblemKind::Spelled(Spelled::Call("user")),
            ]
        );
        // The chip's name is 80 characters, from position 1; `user("…")`
        // 44 at 84; `old(`, the node, and `)` cover 131–137.
        assert_eq!(spelled[0].0, 1..81);
        assert_eq!(spelled[1].0, 84..128);
        assert_eq!(spelled[2].0, 131..137);
        // An item joined to what is beside it.
        assert_eq!(
            problems(
                "x.<item field=\"checked\"/> + 1<item field=\"label\"/> + <item field=\"label\"/>y",
                Some("t")
            ),
            [
                (3..4, ProblemKind::NothingRead),
                (8..9, ProblemKind::NothingRead),
                (12..13, ProblemKind::NothingRead),
            ]
        );
    }

    // DR-0074 E2 (the E1 review): a template's `code` keeps to its
    // `${…}`. A comment, a string, a bracket, or a template it opens and
    // does not close would read the template's text as code; the edges the
    // scanner reads are compared with those generation wrote, and the
    // `code` that left something open is the problem.
    #[test]
    fn a_templates_code_keeps_to_its_interpolation() {
        let problems = |inner: &str| -> Vec<(Range<usize>, ProblemKind)> {
            generate(&document(inner), None)
                .problems()
                .into_iter()
                .map(|problem| (problem.from..problem.to, problem.kind))
                .collect()
        };
        let status = value(STATUS, None);
        // `A` is 1, the `code` 2–10 with its edges, `1 // x` 3–9.
        assert_eq!(
            problems("<template>A<code>1 // x</code>\n}B</template>"),
            [(2..10, ProblemKind::Unclosed)]
        );
        // The comment the first opens swallows `text` and the second's
        // `${`: only the first is at fault.
        assert_eq!(
            problems("<template><code>1 /* </code>text<code> */ + 2</code></template>"),
            [(1..8, ProblemKind::Unclosed)]
        );
        // A `}` that ends the interpolation early, and a template opened.
        assert_eq!(
            problems("<template><code>1 } + 2</code>x</template>"),
            [(1..10, ProblemKind::Unclosed)]
        );
        assert_eq!(
            problems("<template><code>`x</code>y</template>"),
            [(1..5, ProblemKind::Unclosed)]
        );
        // A string opened across a value: the code, and the value read in
        // the string.
        assert_eq!(
            problems(&format!(
                "<template><code>&quot;a</code>{status}<code>b&quot;</code></template>"
            )),
            [
                (1..5, ProblemKind::Unclosed),
                (5..6, ProblemKind::NothingRead)
            ]
        );
        // What a code opens and closes itself is no problem.
        assert_eq!(
            problems(&format!(
                "<template>a<code>`x ${{1}}` + &quot;}}&quot; + #{{b: 1}}.b /* }} */</code>{status}c</template>"
            )),
            []
        );
        // Code text that leaves a string or a comment open across a node:
        // the node is read in text (FR-AUTO-212).
        assert_eq!(
            problems(&format!("&quot;a {status} b&quot;")),
            [(4..5, ProblemKind::NothingRead)]
        );
        assert_eq!(
            problems(&format!("1 // {status}")),
            [(6..7, ProblemKind::NothingRead)]
        );
    }

    // DR-0074 E2 (the E1 review): an item name is an ASCII name the
    // scanner reads, or it is refused: generation reads the document as
    // outside a For each, and import refuses the text.
    #[test]
    fn an_item_name_is_an_ascii_name_or_refused() {
        let inner = "<item field=\"checked\"/> == true";
        for name in ["t", "_t", "task_2", &"t".repeat(64)] {
            assert!(is_item_name(name), "{name}");
            let generated = generate(&document(inner), Some(name));
            assert_eq!(generated.rhai, format!("{name}.checked == true"));
            assert_eq!(generated.problems(), []);
            assert!(import("t.checked", Some(name)).is_ok());
        }
        for name in [
            "",
            "1t",
            "t t",
            "t.x",
            "x) + y(",
            "tâche",
            "t\u{1F600}",
            "-t",
            &"t".repeat(65),
        ] {
            assert!(!is_item_name(name), "{name}");
            let generated = generate(&document(inner), Some(name));
            assert_eq!(generated.rhai, "() == true", "{name}");
            assert_eq!(
                generated.problems(),
                [Problem {
                    from: 1,
                    to: 2,
                    kind: ProblemKind::ItemOutsideForEach
                }],
                "{name}"
            );
            assert_eq!(import("t.checked", Some(name)), Err(ImportError::ItemName));
            assert_eq!(
                import_template("`${t.label}`", Some(name)),
                Err(ImportError::ItemName)
            );
        }
    }

    // DR-0074 E2 (the E1 review): import refuses text past its bound
    // before it reads it; the Rhai of the largest document fits it.
    #[test]
    fn import_is_bounded_before_it_reads() {
        let long = "x".repeat(MAX_IMPORT_BYTES + 1);
        assert_eq!(import(&long, None), Err(ImportError::TooLarge));
        assert_eq!(import_template(&long, None), Err(ImportError::TooLarge));
        let (_, walked_long) = walked(|| import(&long, None));
        assert_eq!(walked_long, 0);
        // 2,048 carriage returns before a node, each written `${"\r"}`.
        let returns = document(&format!(
            "<template>{}{}</template>",
            "&#xD;".repeat(MAX_TEXT_BYTES),
            value(STATUS, None)
        ));
        assert_eq!(within_limits(&returns), Ok(()));
        let rhai = generate(&returns, None).rhai;
        assert!(rhai.len() <= MAX_IMPORT_BYTES, "{}", rhai.len());
        assert_eq!(import_template(&rhai, None), Ok(Some(returns)));
    }

    // DR-0074 decision 6, FR-AUTO-209: the generated Rhai of every
    // document whose nodes agree with it imports as the document, and
    // Rhai imports as a document that generates it unchanged.
    #[test]
    fn import_gives_the_document_back() {
        for (case, inner, item) in generation_cases() {
            let document = document(&inner);
            let generated = generate(&document, item);
            if !generated.problems().is_empty() {
                continue;
            }
            let imported = if matches!(document, Expression::Template(_)) {
                import_template(&generated.rhai, item).unwrap()
            } else {
                Some(import(&generated.rhai, item).unwrap())
            };
            assert_eq!(imported, Some(document), "{case}: {}", generated.rhai);
        }
        for (case, rhai, item, template) in import_cases() {
            if template {
                continue;
            }
            if let Ok(imported) = import(&rhai, item) {
                assert_eq!(generate(&imported, item).rhai, rhai, "{case}");
            }
        }
        // FR-AUTO-220: refused, not stripped, where the character is.
        assert_eq!(
            import("a\u{1F600}\u{1}b", None),
            Err(ImportError::Forbidden(Forbidden {
                character: '\u{1}',
                at: 3
            }))
        );
        assert_eq!(
            import_template("`\u{FFFE}`", None).map(|_| ()),
            Err(ImportError::Forbidden(Forbidden {
                character: '\u{FFFE}',
                at: 1
            }))
        );
    }

    // DR-0074 decision 5, FR-AUTO-211: the limits are counted on the
    // document; Rhai's own nesting limit still applies to its Rhai.
    #[test]
    fn the_limits_count_the_document() {
        let listed = |count: usize, separator: &str, open: &str, close: &str| {
            let values: Vec<String> = (0..count).map(|_| value(PROGRESS, None)).collect();
            document(&format!("{open}{}{close}", values.join(separator)))
        };
        let list = listed(64, ", ", "[", "].count()");
        assert_eq!((list.text_bytes(), list.nodes()), (136, 64));
        assert_eq!(within_limits(&list), Ok(()));
        let generated = generate(&list, None);
        assert!(generated.rhai.len() > 2 * crate::MAX_EXPRESSION_BYTES);
        assert_eq!(
            check(&generated.rhai, &env(), Some(&Type::Integer)).diagnostics,
            []
        );
        assert_eq!(
            within_limits(&listed(65, ", ", "[", "].count()")),
            Err(Limit::Nodes { count: 65 })
        );
        let text = document(&"x".repeat(MAX_TEXT_BYTES));
        assert_eq!(within_limits(&text), Ok(()));
        assert_eq!(
            within_limits(&document(&format!(
                "{}\u{e9}",
                "x".repeat(MAX_TEXT_BYTES - 1)
            ))),
            Err(Limit::Text { bytes: 2_049 })
        );
        // A `code` counts as a node, beside what it holds.
        let code = document(&format!(
            "<template>a<code>{} + 1</code></template>",
            value(PROGRESS, None)
        ));
        assert_eq!((code.text_bytes(), code.nodes()), (5, 2));
        // 64 values joined by 63 `+` are refused by Rhai's nesting limit.
        let sum = generate(&listed(64, " + ", "", ""), None);
        let found = check(&sum.rhai, &env(), Some(&Type::Integer)).diagnostics;
        assert_eq!(
            found
                .iter()
                .map(|diagnostic| diagnostic.message.as_str())
                .collect::<Vec<_>>(),
            ["Expression exceeds maximum complexity"]
        );
        // The Rhai of the largest document stays within decision 4's bound:
        // twice the text and 180 bytes a node.
        let largest = document(&format!(
            "{}{}",
            "&quot;".repeat(MAX_TEXT_BYTES - 64 * 3),
            format!(
                "<value block=\"{TASKS}\" column=\"{COLUMN}\" doc=\"{DOC}\" of=\"edited\" row=\"{ROW}\"/> + "
            )
            .repeat(64)
        ));
        assert_eq!(within_limits(&largest), Ok(()));
        let generated = generate(&largest, None);
        assert!(generated.rhai.len() <= 2 * largest.text_bytes() + 180 * largest.nodes());
        // In a template, a carriage return, or a backslash before a node,
        // is written as an interpolation of seven bytes (DR-0074, "Settled
        // with package E1"): 2,048 of them before a node reach the bound of
        // seven times the text, and stay within it.
        for character in ["&#xD;", "\\"] {
            let worst = document(&format!(
                "<template>{}{}</template>",
                character.repeat(MAX_TEXT_BYTES),
                value(STATUS, None)
            ));
            assert_eq!(within_limits(&worst), Ok(()));
            assert_eq!((worst.text_bytes(), worst.nodes()), (MAX_TEXT_BYTES, 1));
            let rhai = generate(&worst, None).rhai;
            assert!(rhai.len() >= 7 * MAX_TEXT_BYTES, "{}", rhai.len());
            assert!(
                rhai.len() <= 7 * worst.text_bytes() + 180 * worst.nodes(),
                "{}",
                rhai.len()
            );
        }
    }

    // ------------------------------------------- DR-0074 E3 (the field)

    // DR-0074 decision 9 (E3): Rhai's compile refusals land on the
    // document too: one at the end of the input on an empty range past the
    // content, one after a template's `\${` (a column short in Rhai's
    // count) on the place Rhai names, not the character before it.
    #[test]
    fn compile_refusals_land_on_the_document() {
        // `1 +` is positions 1–4: the end is 4.
        let error = run_error("1 +");
        assert_eq!(error.positions, Some(4..4), "{error:?}");
        assert!(!error.message.contains("(line "), "{error:?}");
        // `${x}` is 1–5, the `code` 5–10 (`1 +` 6–9), its `}` at 9.
        let error = run_error("<template>${x}<code>1 +</code></template>");
        assert_eq!(error.positions, Some(9..10), "{error:?}");
        // The checker places the same refusals the same way.
        let env = env();
        let checked = |inner: &str| {
            check_document(
                &document(inner),
                None,
                &env,
                None,
                &crate::plugins::catalog(),
            )
            .diagnostics
            .iter()
            .map(|diagnostic| (diagnostic.from, diagnostic.to))
            .collect::<Vec<_>>()
        };
        assert_eq!(checked("1 +"), [(4, 4)]);
        assert_eq!(
            checked("<template>${x}<code>1 +</code></template>"),
            [(9, 10)]
        );
    }

    // DR-0074 decision 9 (E3): a run's error at the document's first
    // position, at a node (its message naming the node's generated name,
    // which the field labels), and inside the `truthy(…)` `to_run` writes
    // around a value read as a boolean.
    #[test]
    fn run_errors_land_at_the_edges() {
        let error = run_error("nope + 1");
        assert_eq!(error.positions, Some(1..2), "{error:?}");
        let gone = "0190a000-0000-7000-8000-00000000ffff";
        let error = run_error(&format!("{} + 1", value(gone, None)));
        assert_eq!(error.positions, Some(1..2), "{error:?}");
        assert!(error.message.contains(&name(gone)), "{error:?}");
        let labels = Labels::from([(name(gone), "Gone".to_owned())]);
        assert!(!labelled(&error.message, &labels).contains("v_"));
        // `1 / 0` is a number read as a boolean, which the run wraps: its
        // `/` at 3.
        let inner = "1 / 0 &amp;&amp; true";
        let failing = generate(&document(inner), None);
        assert!(
            rewritten(&failing.rhai, &env())
                .text
                .starts_with("truthy(1 / 0)")
        );
        let error = run_error(inner);
        assert_eq!(error.positions, Some(3..4), "{error:?}");
    }

    // DR-0074 decisions 3 and 7 (E3): a caret right before and right after
    // a node, at a `code`'s edges, and at a template's edges stands where
    // the field draws it.
    #[test]
    fn a_caret_at_edges_is_placed() {
        let env = env();
        let place = |inner: &str, position: usize| {
            complete_document(
                &document(inner),
                None,
                position,
                &env,
                None,
                &crate::plugins::catalog(),
            )
            .place
        };
        let at_node = format!("{}.le", value(STATUS, None));
        let generated = generate(&document(&at_node), None);
        assert_eq!(generated.rhai_at(1), 0);
        assert_eq!(generated.rhai_at(2), name(STATUS).len());
        assert_eq!(place(&at_node, 1), CaretPlace::Code);
        assert_eq!(place(&at_node, 2), CaretPlace::Code);
        // `a` 1, the `code` 2–5 (`1` at 3), `b` 5, the content 1–6.
        let template = "<template>a<code>1</code>b</template>";
        let places: Vec<CaretPlace> = (1..=6).map(|at| place(template, at)).collect();
        assert_eq!(
            places,
            [
                CaretPlace::Template,
                CaretPlace::Template,
                CaretPlace::Code,
                CaretPlace::Code,
                CaretPlace::Template,
                CaretPlace::Template,
            ]
        );
    }

    // DR-0074 "Settled with package E2" (E3): a checker's problem that
    // does not overlap a two-way problem is kept beside it.
    #[test]
    fn the_overlap_rule_keeps_other_problems() {
        let checked = check_document(
            &document(&format!(
                "x{} == 1 &amp;&amp; 1 - &quot;a&quot; &gt; 0",
                value(STATUS, None)
            )),
            None,
            &env(),
            None,
            &crate::plugins::catalog(),
        );
        let places: Vec<(usize, usize)> = checked
            .diagnostics
            .iter()
            .map(|diagnostic| (diagnostic.from, diagnostic.to))
            .collect();
        assert_eq!(places, [(2, 3), (12, 19)], "{checked:?}");
        assert_eq!(
            checked.diagnostics[0].message,
            ProblemKind::NothingRead.message()
        );
    }

    // DR-0074 "Settled with package E2" (E3): edges that differ where no
    // `code` lies before them are the whole template's fault, never
    // unreported.
    #[test]
    fn an_edge_with_no_code_before_it_faults_the_template() {
        let generated = generate(
            &document(&format!("<template>a{}</template>", value(STATUS, None))),
            None,
        );
        // `a` 1, the node 2, the closing edge 3–4.
        assert_eq!(generated.end(), 4);
        assert_eq!(
            generated.unclosed(&[]),
            [Problem {
                from: 0,
                to: 4,
                kind: ProblemKind::Unclosed
            }]
        );
    }

    // DR-0074 decision 9 (E3): a message names values and columns as the
    // writer knows them, never by their ids.
    #[test]
    fn messages_name_values_by_their_labels() {
        let labels = Labels::from([(name(STATUS), "Status".to_owned())]);
        assert_eq!(
            labelled(&format!("‘{}’ is text", name(STATUS)), &labels),
            "‘Status’ is text"
        );
        assert_eq!(
            labelled(&format!("{} and x.{}", name(NOTES), column_rhai()), &labels),
            "a missing value and x.a missing column"
        );
        assert_eq!(labelled("a_b + 1", &labels), "a_b + 1");
        // Only a generated name is written by its label: a key that is a
        // word of the message is left alone (the P1 review's finding).
        let words = Labels::from([
            ("is".to_owned(), "WRONG".to_owned()),
            ("value".to_owned(), "WRONG".to_owned()),
            (name(STATUS), "Status".to_owned()),
        ]);
        assert_eq!(
            labelled(&format!("{} is no value", name(STATUS)), &words),
            "Status is no value"
        );
        // A generated name joined to a suffix never prints its ids.
        assert_eq!(
            labelled(&format!("{}_old is unknown", name(STATUS)), &labels),
            "Status_old is unknown"
        );
        assert_eq!(
            labelled(
                &format!("{}{} is unknown", name(STATUS), name(NOTES)),
                &labels
            ),
            "Status is unknown"
        );
        assert_eq!(
            labelled(&format!("{}_x and {}", name(NOTES), column_rhai()), &labels),
            "a missing value_x and a missing column"
        );
        let joined = labelled(&format!("{}_old", column_rhai()), &labels);
        assert_eq!(joined, "a missing column_old");
        assert!(!labelled(&format!("{}{}", name(NOTES), name(STATUS)), &labels).contains("0190"));
    }

    // DR-0074 decision 5 (E3): a completion counts the limits first, and
    // past them offers and picks nothing.
    #[test]
    fn a_completion_counts_the_limits_first() {
        let values: Vec<String> = (0..65).map(|_| value(STATUS, None)).collect();
        let over = complete_document(
            &document(&format!("{}.le", values.join(" + "))),
            None,
            1,
            &env(),
            None,
            &crate::plugins::catalog(),
        );
        assert_eq!(
            over,
            DocumentCompletions {
                place: CaretPlace::Text,
                completions: Vec::new()
            }
        );
    }
}
