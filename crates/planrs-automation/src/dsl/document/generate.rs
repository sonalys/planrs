//! Document-to-Rhai generation, span mapping, and two-way validation
//! (DR-0074 decisions 4–5).

use std::ops::Range;

use planrs_richtext::expression::{Expression, ItemField, ItemNode, Part, Piece, ValueNode};

use super::super::scan::{Edge, EdgeAt, Name, What, scan_with_names, value_chip};
use super::super::tokens::Chars;
use super::{
    CodeAt, Expect, Generated, NodeAt, NodeKind, Span, column_name, is_item_name, plugin_name,
    value_name,
};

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
                Piece::Plugin(id) => {
                    self.node(("", &plugin_name(id), ""), NodeKind::Plugin, Expect::Plugin);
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
    pub(super) fn end(&self) -> usize {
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
    pub(super) fn in_code(&self, at: usize) -> bool {
        self.codes
            .iter()
            .any(|code| code.rhai.start + 2 <= at && at < code.rhai.end)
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
    /// A plugin installation's generated id (`v_plugin_<uuid>`).
    Plugin,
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
            Self::Spelled(Spelled::Plugin) => {
                "pick the plugin instead of writing its id".to_owned()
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
fn units(found: &[super::super::scan::Found]) -> Vec<Unit> {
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
            What::Plugin { .. } => unit(each.from..each.to, Spelled::Plugin, false),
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
                    Expect::Plugin => unit(range.start, Spelled::Plugin)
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
    pub(super) fn unclosed(&self, read: &[EdgeAt]) -> Vec<Problem> {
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
