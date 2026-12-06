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
//!   writer types, nothing stored.

use std::collections::{HashMap, HashSet};
use std::ops::Range;

use planrs_richtext::expression::{
    Expression, ItemField, ItemNode, Of, Part, Piece, ValueAt, ValueNode, is_field_name,
    is_forbidden,
};

use super::scan::{Address, At, Edge, Name, What, scan_with_names, template_edges};
use super::tokens::Chars;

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
                format!("an expression holds at most {MAX_NODES} values, users, and fields")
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

/// The Rhai a document stands for, its span map, and its nodes.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Generated {
    pub rhai: String,
    /// In order, covering the Rhai from its start to its end.
    pub spans: Vec<Span>,
    /// In order.
    pub nodes: Vec<NodeAt>,
    expects: Vec<Expect>,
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
        self.whole(&format!("{before}{rhai}{after}"), 1);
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
                    self.whole("${\"\\\\\"}", 1);
                }
                Token::Escape(rhai, width, _) => {
                    self.linear(&std::mem::take(&mut run));
                    self.whole(rhai, *width);
                }
            }
        }
        self.linear(&run);
    }
}

/// The Rhai a document stands for, with its span map (DR-0074 decision
/// 4), read in the actions of a For each whose item is named `item`, or
/// outside one. Positions are those of the document's canonical form.
#[must_use]
pub fn generate(document: &Expression, item: Option<&str>) -> Generated {
    let document = document.canonical();
    let mut writer = Writer {
        item,
        rhai: String::new(),
        units: 0,
        position: 0,
        spans: Vec::new(),
        nodes: Vec::new(),
        expects: Vec::new(),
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
                        writer.whole("${", 1);
                        writer.pieces(pieces);
                        writer.whole("}", 1);
                    }
                }
            }
            writer.whole("`", 1);
        }
    }
    Generated {
        rhai: writer.rhai,
        spans: writer.spans,
        nodes: writer.nodes,
        expects: writer.expects,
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
        let (found, names) = scan_with_names(&self.rhai);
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
                let mut unit = |at: usize, spelled: Spelled| {
                    by_unit
                        .at(at, |unit: &Unit| unit.range.start)
                        .filter(|index| {
                            by_unit
                                .get(*index)
                                .is_some_and(|unit| !unit.inner && unit.spelled == spelled)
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
            if !unit.consumed && !unit.inner {
                let positions = self.positions(unit.range.clone());
                problems.push(Problem {
                    from: positions.start,
                    to: positions.end,
                    kind: ProblemKind::Spelled(unit.spelled),
                });
            }
        }
        problems.sort_by_key(|problem| (problem.from, problem.to));
        problems
    }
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

fn refuse_forbidden(text: &str) -> Result<(), Forbidden> {
    let mut at = 0;
    for c in text.chars() {
        if is_forbidden(c) {
            return Err(Forbidden { character: c, at });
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
    let (found, names) = scan_with_names(rhai);
    let mut lifts: Vec<(Range<usize>, Piece)> = Vec::new();
    let mut taken: HashSet<usize> = HashSet::new();
    if let Some(item) = item {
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
/// [`Forbidden`] when the text holds a character XML 1.0 forbids
/// (`FR-AUTO-220`): nothing is imported.
pub fn import(rhai: &str, item: Option<&str>) -> Result<Expression, Forbidden> {
    refuse_forbidden(rhai)?;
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
/// [`Forbidden`] when the text holds a character XML 1.0 forbids.
pub fn import_template(rhai: &str, item: Option<&str>) -> Result<Option<Expression>, Forbidden> {
    refuse_forbidden(rhai)?;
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
