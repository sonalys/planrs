//! The chips of an expression (DR-0070): each value of a document written
//! in place, found by its characters alone, so also in Rhai the checker
//! does not read.
//!
//! A chip is a plain Rhai name built from ids only, with no label and no
//! text in it; each id is a UUID in lower case with its hyphens written
//! `_`, so it is 36 characters long and the parts never run together:
//!
//! ```text
//! value  := "v_" DOC "_prop_" PROPERTY                    a property
//!         | "v_" DOC "_blk_" BLOCK                         a block: a checklist,
//!                                                          a table, an entry
//!         | "v_" DOC "_blk_" BLOCK "_f_" FIELD             a field of a block
//!         | "v_" DOC "_blk_" BLOCK "_row_" ROW             a row of a table
//!         | "v_" DOC "_blk_" BLOCK "_row_" ROW "_col_" COLUMN   one cell
//! column := "." "v_col_" COLUMN                           a row's field
//! change := ("old" | "added" | "removed" | "edited") "(" value ")"
//! user   := "user(\"" USER "\")"                         a user, by their id
//! ```
//!
//! `FIELD` is one or more name characters. A value chip is a name in the
//! code that is not after a `.`; a column chip is one right after a `.`
//! (`?.` too). Every call of `old`, `added`, `removed`, `edited`, and
//! `user` (`old(`, `old!(`, `x.old(`) is reported: a change's call as a
//! chip's when it is written exactly `old(<value chip>)`, not after a `.`
//! (DR-0071 decision 4), and a call of `user` with the user's id when it is
//! written exactly `user("<id>")`, the id a UUID in lower case with its
//! hyphens, not after a `.` (DR-0069). DR-0074 imports pasted Rhai with
//! them and checks, on the Rhai generated from a document, that each node
//! is exactly one of them and each of them exactly one node.
//!
//! Code is told from text as Rhai tells it: string and character literals
//! (a backslash escapes the next character, also a line break, `\r\n`
//! too; an unescaped line feed ends one), raw strings (`#"…"#`,
//! `##"…"##`), templates (`` `…` ``, in which ```` `` ```` is a backtick,
//! `\${` is `${`, and `${` starts code that its own closing `}` ends), and
//! comments (`//` to a line feed or a carriage return, `/* … */`, nested).
//! The cases are `tests/scan-vectors.json`, Rust's alone (DR-0074: the
//! field reads documents, not text).
//! The scan is one pass, with no recursion, and ends on any text.

use std::cell::Cell;
use std::ops::Range;

use serde::Serialize;

use super::tokens::{Chars, is_name_char};

/// Where a value chip's value is: the document's property, block, a field
/// of the block, a row of the table block, or one cell of the row.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "at", rename_all = "snake_case")]
pub enum At {
    Property {
        property: String,
    },
    Block {
        block: String,
    },
    Field {
        block: String,
        field: String,
    },
    Row {
        block: String,
        row: String,
    },
    Cell {
        block: String,
        row: String,
        column: String,
    },
}

/// What a value chip names: a document, by its id, and where in it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Address {
    pub document: String,
    #[serde(flatten)]
    pub at: At,
}

/// What [`scan`] found.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum What {
    /// A value of a document, written in place (FR-AUTO-112).
    Value(Address),
    /// A field of a table's row, after a `.`: the column's id.
    Column {
        column: String,
    },
    /// A plugin installation, by its immutable UUID (`DR-0095`).
    Plugin {
        plugin: String,
    },
    /// A call of `old`; `chip` when it is written exactly
    /// `old(<value chip>)` (FR-AUTO-113).
    Old {
        chip: bool,
    },
    /// A call of `added`, `removed`, or `edited`, as `old`'s is reported
    /// (DR-0071 decision 4).
    Added {
        chip: bool,
    },
    Removed {
        chip: bool,
    },
    Edited {
        chip: bool,
    },
    /// A call of `user`; `user` the id when it is written exactly
    /// `user("<id>")` (DR-0069).
    User {
        user: Option<String>,
    },
}

/// The functions whose calls [`scan`] reports: the change's values, and
/// a user by their id.
const CALLS: [&str; 5] = ["old", "added", "removed", "edited", "user"];

impl What {
    /// The function a call is of; none for a chip.
    #[must_use]
    pub const fn call(&self) -> Option<&'static str> {
        match self {
            Self::Old { .. } => Some("old"),
            Self::Added { .. } => Some("added"),
            Self::Removed { .. } => Some("removed"),
            Self::Edited { .. } => Some("edited"),
            Self::User { .. } => Some("user"),
            Self::Value(_) | Self::Column { .. } | Self::Plugin { .. } => None,
        }
    }

    /// Whether it is a change's call written exactly around a value chip:
    /// `old(<chip>)`, `added(<chip>)`, `removed(<chip>)`, `edited(<chip>)`.
    #[must_use]
    pub const fn is_change_chip(&self) -> bool {
        matches!(
            self,
            Self::Old { chip: true }
                | Self::Added { chip: true }
                | Self::Removed { chip: true }
                | Self::Edited { chip: true }
        )
    }
}

/// A chip, or a call, in an expression's code.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Found {
    #[serde(flatten)]
    pub what: What,
    /// Where it is, in UTF-16 code units: a chip's name, or a call's name
    /// to past its `(`.
    pub from: usize,
    pub to: usize,
    /// The same, in bytes of the expression.
    #[serde(skip)]
    pub bytes: Range<usize>,
}

/// A UUID written as a chip writes it (lower case, `_` for `-`) at the
/// start of `text`: the UUID, with its hyphens, and the rest of `text`.
fn uuid(text: &str) -> Option<(String, &str)> {
    let written = text.get(..36)?;
    let sound = written
        .bytes()
        .enumerate()
        .all(|(index, byte)| match index {
            8 | 13 | 18 | 23 => byte == b'_',
            _ => matches!(byte, b'0'..=b'9' | b'a'..=b'f'),
        });
    sound.then(|| {
        (
            written.replace('_', "-"),
            text.get(36..).unwrap_or_default(),
        )
    })
}

/// What a value chip's `name` names, if it is one (DR-0070).
#[must_use]
pub fn value_chip(name: &str) -> Option<Address> {
    let (document, rest) = uuid(name.strip_prefix("v_")?)?;
    if let Some(rest) = rest.strip_prefix("_prop_") {
        let (property, rest) = uuid(rest)?;
        return rest.is_empty().then_some(Address {
            document,
            at: At::Property { property },
        });
    }
    let (block, rest) = uuid(rest.strip_prefix("_blk_")?)?;
    let at = if rest.is_empty() {
        At::Block { block }
    } else if let Some(field) = rest.strip_prefix("_f_") {
        if field.is_empty() || !field.chars().all(is_name_char) {
            return None;
        }
        At::Field {
            block,
            field: field.to_owned(),
        }
    } else {
        let (row, rest) = uuid(rest.strip_prefix("_row_")?)?;
        if rest.is_empty() {
            At::Row { block, row }
        } else {
            let (column, rest) = uuid(rest.strip_prefix("_col_")?)?;
            if !rest.is_empty() {
                return None;
            }
            At::Cell { block, row, column }
        }
    };
    Some(Address { document, at })
}

/// The column a column chip's `name` names, if it is one (DR-0070).
#[must_use]
pub fn column_chip(name: &str) -> Option<String> {
    let (column, rest) = uuid(name.strip_prefix("v_col_")?)?;
    rest.is_empty().then_some(column)
}

/// The plugin installation UUID a plugin chip's `name` names, if it is one
/// (`DR-0095`).
#[must_use]
pub fn plugin_chip(name: &str) -> Option<String> {
    let (plugin, rest) = uuid(name.strip_prefix("v_plugin_")?)?;
    rest.is_empty().then_some(plugin)
}

/// Where the end of a text is, as [`scan`] reads its code.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Place {
    /// In code, outside every template.
    Code,
    /// In text: a string or a character literal, a raw string, a
    /// template's text, or a comment.
    Text,
    /// In the code of a template's `${…}`: the index of the outermost such
    /// template's backtick, and of the first character of the code of its
    /// `${…}` that holds the end.
    Interpolation { template: usize, code: usize },
}

/// What the walk is in, with where it began.
enum Frame {
    /// Code: the braces opened in it and not closed yet, and, for the code
    /// of a template's `${…}`, which a `}` with none open ends, where it
    /// begins.
    Code {
        braces: usize,
        interpolation: Option<usize>,
    },
    /// A template's text, and where its backtick is.
    Template { start: usize },
}

/// Every chip and every call of `old`, `added`, `removed`, `edited`, and
/// `user` in the code of `expression`, in order.
#[must_use]
pub fn scan(expression: &str) -> Vec<Found> {
    scan_with_names(expression).0
}

/// A name in code, a field's or a method's too: where it is, in UTF-16
/// code units and in bytes, and whether it is right after a `.`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Name {
    pub(super) from: usize,
    pub(super) to: usize,
    pub(super) bytes: Range<usize>,
    pub(super) after_dot: bool,
}

/// An edge of a template the walk read: what it is, where its first
/// character is in UTF-16 code units, and how many templates and codes are
/// open around it (a template at the top is at depth 2, its code at 3).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct EdgeAt {
    pub(super) edge: Edge,
    pub(super) at: usize,
    pub(super) depth: usize,
}

/// What [`scan`] finds, every name in code, and every template's edges, in
/// one walk.
pub(super) fn scan_with_names(expression: &str) -> (Vec<Found>, Vec<Name>, Vec<EdgeAt>) {
    let chars = Chars::new(expression);
    let mut bytes = Vec::with_capacity(chars.chars.len() + 1);
    let mut byte = 0;
    for c in &chars.chars {
        bytes.push(byte);
        byte += c.len_utf8();
    }
    bytes.push(byte);
    let byte_at = |index: usize| bytes.get(index).copied().unwrap_or(byte);
    let mut found = Vec::new();
    let mut names = Vec::new();
    let mut edges = Vec::new();
    walk(
        &chars,
        |what, start, end| {
            found.push(Found {
                what,
                from: chars.offset(start),
                to: chars.offset(end),
                bytes: byte_at(start)..byte_at(end),
            });
        },
        |start, end, after_dot| {
            names.push(Name {
                from: chars.offset(start),
                to: chars.offset(end),
                bytes: byte_at(start)..byte_at(end),
                after_dot,
            });
        },
        |edge, index, depth| {
            edges.push(EdgeAt {
                edge,
                at: chars.offset(index),
                depth,
            });
        },
    );
    (found, names, edges)
}

/// Where a template's text ends and its code begins, as the walk reads
/// them: [`Edge::Code`] at a `${`, [`Edge::Text`] at the `}` that ends its
/// code, [`Edge::End`] at the closing backtick.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Edge {
    Code,
    Text,
    End,
}

/// The edges of the templates in `chars`, each with the index of its
/// first character and how many templates and codes are open around it
/// (a template at the top is at depth 2, its code at 3); and whether the
/// end of `chars` is in code.
pub(super) fn template_edges(chars: &Chars) -> (Vec<(Edge, usize, usize)>, bool) {
    let mut edges = Vec::new();
    let place = walk(
        chars,
        |_, _, _| {},
        |_, _, _| {},
        |edge, index, depth| edges.push((edge, index, depth)),
    );
    (edges, place == Place::Code)
}

/// Where the end of `chars` is: in code, in text, or in a template's
/// `${…}` (FR-AUTO-119).
pub(super) fn place(chars: &Chars) -> Place {
    walk(chars, |_, _, _| {}, |_, _, _| {}, |_, _, _| {})
}

/// Hands `named` the indexes of the first character of each name in the
/// code of `chars` and past its last, a field's or a method's too.
pub(super) fn names(chars: &Chars, mut named: impl FnMut(usize, usize)) {
    walk(
        chars,
        |_, _, _| {},
        |start, end, _| named(start, end),
        |_, _, _| {},
    );
}

thread_local! {
    /// The characters every walk on this thread was handed, all told.
    static WALKED: Cell<usize> = const { Cell::new(0) };
    /// Every step the scanner and what reads its findings took on this
    /// thread, all told: each character the walk passes, each it looks
    /// ahead at (past a call's name to its bracket, a chip inside
    /// `old(`, a user's id, a raw string), each character of a name it
    /// reads, and each entry of the maps import builds.
    static WORK: Cell<usize> = const { Cell::new(0) };
}

/// Runs `run` and counts the characters the scanner walks in it, for the
/// test that the document's import and two-way check walk their text a
/// fixed number of times (DR-0074 decision 4: one pass). Not an API.
pub(super) fn walked<R>(run: impl FnOnce() -> R) -> (R, usize) {
    let before = WALKED.with(Cell::get);
    let result = run();
    (result, WALKED.with(Cell::get).saturating_sub(before))
}

/// Counts `steps` of work toward [`worked`].
pub(super) fn charge(steps: usize) {
    WORK.with(|work| work.set(work.get().saturating_add(steps)));
}

/// Runs `run` and counts every step of work the scanner and what reads
/// its findings take in it, lookaheads included, for the test that
/// import and the two-way check cost a bounded multiple of their text
/// (DR-0074 decision 4). Not an API.
pub(super) fn worked<R>(run: impl FnOnce() -> R) -> (R, usize) {
    let before = WORK.with(Cell::get);
    let result = run();
    (result, WORK.with(Cell::get).saturating_sub(before))
}

/// Walks the code of `chars`, handing `found` each chip and call (what it
/// is, and the indexes of its first character and past its last) and
/// `named` each name (the same, and whether it is right after a `.`), and
/// `edge` each edge of a template (its index, and its depth), and says
/// where its end is.
fn walk(
    chars: &Chars,
    mut found: impl FnMut(What, usize, usize),
    mut named: impl FnMut(usize, usize, bool),
    mut edge: impl FnMut(Edge, usize, usize),
) -> Place {
    WALKED.with(|walked| walked.set(walked.get().saturating_add(chars.chars.len())));
    let mut frames = vec![Frame::Code {
        braces: 0,
        interpolation: None,
    }];
    // Whether the last of the code read is a `.` before a field or a method
    // (not a range's `..`); spaces and comments leave it as it is.
    let mut dot = false;
    // Whether the walk ended inside a literal or a comment.
    let mut open = false;
    let mut index = 0;
    while let Some(c) = chars.get(index) {
        charge(1);
        let Some(frame) = frames.last_mut() else {
            break;
        };
        let next = chars.get(index + 1);
        match frame {
            Frame::Template { .. } => {
                index += match (c, next) {
                    ('`', Some('`')) => 2,
                    ('`', _) => {
                        edge(Edge::End, index, frames.len());
                        frames.pop();
                        1
                    }
                    ('\\', Some('$')) if chars.get(index + 2) == Some('{') => 3,
                    ('$', Some('{')) => {
                        frames.push(Frame::Code {
                            braces: 0,
                            interpolation: Some(index + 2),
                        });
                        edge(Edge::Code, index, frames.len());
                        2
                    }
                    _ => 1,
                };
            }
            Frame::Code {
                braces,
                interpolation,
            } => {
                if c.is_whitespace() || (c == '/' && matches!(next, Some('/' | '*'))) {
                    let closed;
                    (index, closed) = trivia(chars, index);
                    open = !closed;
                    continue;
                }
                let after_dot = dot;
                dot = c == '.' && (index == 0 || chars.get(index - 1) != Some('.'));
                let closed = match c {
                    '"' | '\'' => {
                        let closed;
                        (index, closed) = literal(chars, index, c);
                        closed
                    }
                    '`' => {
                        frames.push(Frame::Template { start: index });
                        index += 1;
                        true
                    }
                    '#' => {
                        let closed;
                        (index, closed) = hash(chars, index, braces);
                        closed
                    }
                    '{' => {
                        *braces += 1;
                        index += 1;
                        true
                    }
                    '}' => {
                        if interpolation.is_some() && *braces == 0 {
                            edge(Edge::Text, index, frames.len());
                            frames.pop();
                        } else {
                            *braces = braces.saturating_sub(1);
                        }
                        index += 1;
                        true
                    }
                    c if c.is_ascii_alphabetic() || c == '_' => {
                        let start = index;
                        while chars.get(index).is_some_and(is_name_char) {
                            index += 1;
                        }
                        named(start, index, after_dot);
                        // The name read, then read as a chip's.
                        charge(2 * (index - start));
                        let name: String = chars
                            .chars
                            .get(start..index)
                            .unwrap_or_default()
                            .iter()
                            .collect();
                        if CALLS.contains(&name.as_str()) {
                            // `old(`, `old!(` (Rhai's call with the
                            // caller's scope), and a method `x.old(`: only
                            // `old(<chip>)` not after a `.` is a chip's,
                            // and only `user("<id>")` not after a `.` names
                            // a user.
                            let (mut bracket, _) = trivia(chars, index);
                            if chars.get(bracket) == Some('!') {
                                bracket = trivia(chars, bracket + 1).0;
                            }
                            if chars.get(bracket) == Some('(') {
                                let exact = !after_dot && bracket == index;
                                let chip = exact && old_chip(chars, bracket + 1);
                                let what = match name.as_str() {
                                    "added" => What::Added { chip },
                                    "removed" => What::Removed { chip },
                                    "edited" => What::Edited { chip },
                                    "user" => What::User {
                                        user: exact.then(|| user_id(chars, bracket + 1)).flatten(),
                                    },
                                    _ => What::Old { chip },
                                };
                                found(what, start, bracket + 1);
                            }
                        } else if after_dot {
                            if let Some(column) = column_chip(&name) {
                                found(What::Column { column }, start, index);
                            }
                        } else if let Some(address) = value_chip(&name) {
                            found(What::Value(address), start, index);
                        } else if let Some(plugin) = plugin_chip(&name) {
                            found(What::Plugin { plugin }, start, index);
                        } else if let Some(column) = column_chip(&name) {
                            // FR-AUTO-264: allow `<column/>` as an object literal key
                            // (`#{ <column id="…"/>: value }`) when building/merging table rows.
                            let (next, _) = trivia(chars, index);
                            if chars.get(next) == Some(':') && chars.get(next + 1) != Some(':') {
                                found(What::Column { column }, start, index);
                            }
                        }
                        true
                    }
                    // A number, with whatever name characters follow it.
                    c if c.is_ascii_digit() => {
                        let start = index;
                        while chars.get(index).is_some_and(is_name_char) {
                            index += 1;
                        }
                        charge(index - start);
                        true
                    }
                    _ => {
                        index += 1;
                        true
                    }
                };
                open = !closed;
            }
        }
    }
    match frames.as_slice() {
        _ if open => Place::Text,
        [.., Frame::Template { .. }] => Place::Text,
        [
            _,
            Frame::Template { start },
            Frame::Code {
                interpolation: Some(code),
                ..
            },
            ..,
        ] => Place::Interpolation {
            template: *start,
            code: *code,
        },
        _ => Place::Code,
    }
}

/// Past the spaces and comments from `index`, and whether the last comment
/// ended before the end of the text.
fn trivia(chars: &Chars, index: usize) -> (usize, bool) {
    let (end, closed) = trivia_end(chars, index);
    charge(end - index);
    (end, closed)
}

/// [`trivia`], uncounted.
fn trivia_end(chars: &Chars, mut index: usize) -> (usize, bool) {
    loop {
        match (chars.get(index), chars.get(index + 1)) {
            (Some(c), _) if c.is_whitespace() => index += 1,
            // To the end of the line: a line feed or a carriage return, as
            // Rhai reads one.
            (Some('/'), Some('/')) => {
                while chars.get(index).is_some_and(|c| c != '\n' && c != '\r') {
                    index += 1;
                }
                if chars.get(index).is_none() {
                    return (index, false);
                }
            }
            (Some('/'), Some('*')) => {
                let mut depth = 0_usize;
                loop {
                    match (chars.get(index), chars.get(index + 1)) {
                        (None, _) => return (index, false),
                        (Some('/'), Some('*')) => {
                            depth += 1;
                            index += 2;
                        }
                        (Some('*'), Some('/')) => {
                            depth -= 1;
                            index += 2;
                            if depth == 0 {
                                break;
                            }
                        }
                        _ => index += 1,
                    }
                }
            }
            _ => return (index, true),
        }
    }
}

/// Past the string or character literal whose `quote` is at `index`: its
/// closing quote, an unescaped line break (which is code), or the end; and
/// whether it ended before the end of the text. A backslash escapes the
/// next character, and a line break after it (`\r\n` too) goes on to the
/// next line.
fn literal(chars: &Chars, index: usize, quote: char) -> (usize, bool) {
    let (end, closed) = literal_end(chars, index, quote);
    charge(end - index);
    (end, closed)
}

/// [`literal`], uncounted.
fn literal_end(chars: &Chars, mut index: usize, quote: char) -> (usize, bool) {
    index += 1;
    loop {
        match chars.get(index) {
            None => return (index, false),
            Some('\n') => return (index, true),
            Some('\\')
                if chars.get(index + 1) == Some('\r') && chars.get(index + 2) == Some('\n') =>
            {
                index += 3;
            }
            Some('\\') => index += 2,
            Some(c) if c == quote => return (index + 1, true),
            Some(_) => index += 1,
        }
    }
}

/// Past what a run of `#`s at `index` starts: a raw string (`#"…"#`, its
/// `#`s counted), an object's `#{` (a brace opened), or the run alone; and
/// whether a raw string ended before the end of the text.
fn hash(chars: &Chars, index: usize, braces: &mut usize) -> (usize, bool) {
    let (end, closed) = hash_end(chars, index, braces);
    charge(end - index);
    (end, closed)
}

/// [`hash`], uncounted.
fn hash_end(chars: &Chars, index: usize, braces: &mut usize) -> (usize, bool) {
    let mut quote = index;
    while chars.get(quote) == Some('#') {
        quote += 1;
    }
    let hashes = quote - index;
    if chars.get(quote) == Some('"') {
        // Up to a `"` followed by as many `#`s.
        let mut seen: Option<usize> = None;
        let mut at = quote + 1;
        while let Some(c) = chars.get(at) {
            at += 1;
            seen = match (c, seen) {
                ('"', _) => Some(0),
                ('#', Some(count)) if count + 1 == hashes => return (at, true),
                ('#', Some(count)) => Some(count + 1),
                _ => None,
            };
        }
        return (at, false);
    }
    // No raw string: the whole run at once, so a long run of `#`s is read
    // once (Rhai refuses `##x`); a `{` after it opens an object.
    if chars.get(quote) == Some('{') {
        *braces += 1;
        return (quote + 1, true);
    }
    (quote, true)
}

/// Whether a value chip and then `)` start at `start`: `old(<chip>)`.
fn old_chip(chars: &Chars, start: usize) -> bool {
    let mut end = start;
    while chars.get(end).is_some_and(is_name_char) {
        end += 1;
    }
    // The name looked ahead at, then read as a chip's.
    charge(2 * (end - start) + 1);
    let name: String = chars
        .chars
        .get(start..end)
        .unwrap_or_default()
        .iter()
        .collect();
    chars.get(end) == Some(')') && value_chip(&name).is_some()
}

/// The id of `"<id>")` at `start`, the id a UUID in lower case with its
/// hyphens: `user("<id>")`'s.
fn user_id(chars: &Chars, start: usize) -> Option<String> {
    // `"`, 36 characters, `"`, and `)` looked ahead at.
    charge(39);
    let id: String = chars.chars.get(start + 1..start + 37)?.iter().collect();
    let sound = chars.get(start) == Some('"')
        && chars.get(start + 37) == Some('"')
        && chars.get(start + 38) == Some(')')
        && id.len() == 36
        && id.bytes().enumerate().all(|(index, byte)| match index {
            8 | 13 | 18 | 23 => byte == b'-',
            _ => matches!(byte, b'0'..=b'9' | b'a'..=b'f'),
        });
    sound.then_some(id)
}

#[cfg(test)]
mod tests {
    use serde_json::Value;

    use super::*;

    // FR-AUTO-112–FR-AUTO-114 (DR-0070): the cases the field's scanner
    // reads too, each with the chips and calls of `old` it holds.
    #[test]
    fn chips_are_found_where_code_is() {
        let vectors: Value =
            serde_json::from_str(include_str!("../../tests/scan-vectors.json")).unwrap();
        let cases = vectors["cases"].as_array().unwrap();
        assert!(cases.len() > 50);
        for case in cases {
            let text = case["text"].as_str().unwrap();
            let found = scan(text);
            assert_eq!(
                serde_json::to_value(&found).unwrap(),
                case["found"],
                "{}: {text}",
                case["name"]
            );
            for each in &found {
                // The bytes and the UTF-16 offsets name one text.
                let piece = text.get(each.bytes.clone()).unwrap();
                let units: usize = piece.chars().map(char::len_utf16).sum();
                assert_eq!(units, each.to - each.from, "{text}");
            }
        }
    }

    const DOC: &str = "0190a000-0000-7000-8000-00000000d0c1";
    const BLOCK: &str = "0190a000-0000-7000-8000-0000000b10c1";
    const ROW: &str = "0190a000-0000-7000-8000-000000000a01";
    const COLUMN: &str = "0190a000-0000-7000-8000-00000000c011";

    /// A UUID as a chip writes it.
    fn written(id: &str) -> String {
        id.replace('-', "_")
    }

    // FR-AUTO-112 (DR-0070): a chip is a name of ids only, read back into
    // the ids it names; anything else of the prefix names nothing.
    #[test]
    fn chips_name_their_ids() {
        let (doc, block) = (written(DOC), written(BLOCK));
        let address = |at: At| {
            Some(Address {
                document: DOC.to_owned(),
                at,
            })
        };
        assert_eq!(
            value_chip(&format!("v_{doc}_prop_{block}")),
            address(At::Property {
                property: BLOCK.to_owned()
            })
        );
        assert_eq!(
            value_chip(&format!("v_{doc}_blk_{block}")),
            address(At::Block {
                block: BLOCK.to_owned()
            })
        );
        assert_eq!(
            value_chip(&format!("v_{doc}_blk_{block}_f_checked")),
            address(At::Field {
                block: BLOCK.to_owned(),
                field: "checked".to_owned()
            })
        );
        assert_eq!(
            value_chip(&format!("v_{doc}_blk_{block}_row_{}", written(ROW))),
            address(At::Row {
                block: BLOCK.to_owned(),
                row: ROW.to_owned()
            })
        );
        assert_eq!(
            value_chip(&format!(
                "v_{doc}_blk_{block}_row_{}_col_{}",
                written(ROW),
                written(COLUMN)
            )),
            address(At::Cell {
                block: BLOCK.to_owned(),
                row: ROW.to_owned(),
                column: COLUMN.to_owned()
            })
        );
        assert_eq!(
            column_chip(&format!("v_col_{}", written(COLUMN))),
            Some(COLUMN.to_owned())
        );
        for name in [
            "v_".to_owned(),
            "v_status".to_owned(),
            format!("v_{doc}"),
            format!("v_{DOC}_prop_{block}"),
            format!("v_{}_prop_{block}", doc.to_uppercase()),
            format!("v_{doc}_prop_{block}_"),
            format!("v_{doc}_prop_{block}x"),
            format!("v_{doc}_blk_{block}_f_"),
            format!("v_{doc}_blk_{block}_f"),
            format!("v_{doc}_blk_{block}_row_{block}_col_"),
            format!("v_{doc}_page_{block}"),
            format!("x_{doc}_prop_{block}"),
            format!("v_col_{block}"),
        ] {
            assert_eq!(value_chip(&name), None, "{name}");
        }
        for name in [
            format!("v_col_{}_", written(COLUMN)),
            format!("v_col_{COLUMN}"),
            format!("v_{doc}_prop_{block}"),
        ] {
            assert_eq!(column_chip(&name), None, "{name}");
        }
    }

    // NFR-AUTO-002: a run of `#`s, followed by anything, is read once.
    #[test]
    fn a_run_of_hashes_is_read_once() {
        for text in [
            "#".repeat(200_000),
            "#".repeat(200_000) + "x",
            "#".repeat(200_000) + "{",
            "##x".repeat(70_000),
        ] {
            let started = std::time::Instant::now();
            let _ = scan(&text);
            let _ = place(&Chars::new(&text));
            assert!(started.elapsed().as_secs() < 2, "{}", text.len());
        }
        // A run before a brace opens an object; before a quote, a raw string.
        assert_eq!(
            place(&Chars::new("`${ ##{ a: 1 } ")),
            Place::Interpolation {
                template: 0,
                code: 3
            }
        );
        let chip = format!("v_{}_blk_{}", written(DOC), written(BLOCK));
        assert_eq!(scan(&format!("## {chip}")).len(), 1);
        assert_eq!(scan(&format!("##\"{chip}\"## + 1")).len(), 0);
    }

    // FR-AUTO-119: the completer reads a template's `${…}` as code, and
    // offers nothing in text or a comment.
    #[test]
    fn the_end_is_in_code_in_text_or_in_a_templates_code() {
        let at = |text: &str| place(&Chars::new(text));
        for text in [
            "a + b",
            "a + \"b\"",
            "\"a\nb",
            "a // b\n",
            "a /* b */ ",
            "#\"a\"# + ",
            "`${a}` + ",
            "",
        ] {
            assert_eq!(at(text), Place::Code, "{text:?}");
        }
        for text in [
            "a + \"b",
            "'a",
            "\"a\\",
            "a // b",
            "a /* /* b */",
            "#\"a\"",
            "`a",
            "`${a}",
            "`\\${a",
            "`${ \"b",
            "`${ `b ${c} d",
        ] {
            assert_eq!(at(text), Place::Text, "{text:?}");
        }
        for (text, template, code) in [
            ("`a ${b", 0, 5),
            ("x + `a ${ `b ${c", 4, 9),
            ("`${ \"}\" ", 0, 3),
            ("`${ #{ a: 1 } + if a { 1 } else { 2 } ", 0, 3),
            ("`${a} ${b", 0, 8),
            ("`😀 ${", 0, 5),
        ] {
            assert_eq!(
                at(text),
                Place::Interpolation { template, code },
                "{text:?}"
            );
        }
    }

    /// A small, seeded xorshift: the same text every run.
    struct Rng(u64);

    impl Rng {
        fn below(&mut self, n: usize) -> usize {
            let mut x = self.0;
            x ^= x << 13;
            x ^= x >> 7;
            x ^= x << 17;
            self.0 = x;
            usize::try_from(x % n as u64).unwrap()
        }
    }

    // NFR-AUTO-002: any text scans, every call within it, in order.
    #[test]
    fn the_scanner_never_panics() {
        const PIECES: &[&str] = &[
            "value",
            "old",
            "(",
            ")",
            "\"",
            "'",
            "`",
            "${",
            "}",
            "{",
            "#",
            "#{",
            "##\"",
            "\"#",
            "\\",
            "\\${",
            "``",
            "/*",
            "*/",
            "//",
            "\n",
            ".",
            "..",
            " ",
            "x",
            "1",
            "😀",
            "é",
            "v_",
            "_blk_",
            "v_0190a000_0000_7000_8000_00000000d0c1",
            "_prop_0190a000_0000_7000_8000_0000000b10c1",
            "v_0190a000_0000_7000_8000_00000000d0c1_blk_0190a000_0000_7000_8000_0000000b10c1",
            "v_col_0190a000_0000_7000_8000_00000000c011",
            "_f_checked",
            "old(",
            "!",
            "?.",
            "\r",
            "\r\n",
            "##",
        ];
        let mut rng = Rng(0x9e37_79b9_7f4a_7c15);
        for _ in 0..20_000 {
            let mut text = String::new();
            for _ in 0..rng.below(24) {
                text.push_str(PIECES[rng.below(PIECES.len())]);
            }
            let length: usize = text.chars().map(char::len_utf16).sum();
            let mut last = 0;
            for call in scan(&text) {
                assert!(last <= call.from && call.from < call.to, "{text:?}");
                assert!(call.to <= length, "{text:?}");
                assert!(text.get(call.bytes.clone()).is_some(), "{text:?}");
                last = call.to;
            }
        }
        // Deep and long.
        for text in [
            "`${".repeat(50_000),
            "/*".repeat(50_000),
            "#".repeat(50_000) + "\"",
            "{".repeat(50_000) + &"}".repeat(50_000),
            "old(".repeat(20_000),
            "v_".repeat(50_000),
        ] {
            let _ = scan(&text);
        }
    }
}
