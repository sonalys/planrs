use std::cell::Cell;
use std::ops::Range;

use serde::Serialize;

use super::tokens::{Chars, is_name_char};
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
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Address {
    pub document: String,
    #[serde(flatten)]
    pub at: At,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum What {
    Value(Address),
    Column { column: String },
    Plugin { plugin: String },
    Old { chip: bool },
    Added { chip: bool },
    Removed { chip: bool },
    Edited { chip: bool },
    User { user: Option<String> },
}
const CALLS: [&str; 5] = ["old", "added", "removed", "edited", "user"];

impl What {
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
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Found {
    #[serde(flatten)]
    pub what: What,
    pub from: usize,
    pub to: usize,
    #[serde(skip)]
    pub bytes: Range<usize>,
}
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
#[must_use]
pub fn column_chip(name: &str) -> Option<String> {
    let (column, rest) = uuid(name.strip_prefix("v_col_")?)?;
    rest.is_empty().then_some(column)
}
#[must_use]
pub fn plugin_chip(name: &str) -> Option<String> {
    let (plugin, rest) = uuid(name.strip_prefix("v_plugin_")?)?;
    rest.is_empty().then_some(plugin)
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Place {
    Code,
    Text,
    Interpolation { template: usize, code: usize },
}
enum Frame {
    Code {
        braces: usize,
        interpolation: Option<usize>,
    },
    Template {
        start: usize,
    },
}
#[must_use]
pub fn scan(expression: &str) -> Vec<Found> {
    scan_with_names(expression).0
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Name {
    pub(super) from: usize,
    pub(super) to: usize,
    pub(super) bytes: Range<usize>,
    pub(super) after_dot: bool,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct EdgeAt {
    pub(super) edge: Edge,
    pub(super) at: usize,
    pub(super) depth: usize,
}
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
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Edge {
    Code,
    Text,
    End,
}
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
pub(super) fn place(chars: &Chars) -> Place {
    walk(chars, |_, _, _| {}, |_, _, _| {}, |_, _, _| {})
}
pub(super) fn names(chars: &Chars, mut named: impl FnMut(usize, usize)) {
    walk(
        chars,
        |_, _, _| {},
        |start, end, _| named(start, end),
        |_, _, _| {},
    );
}

thread_local! {
    static WALKED: Cell<usize> = const { Cell::new(0) };
    static WORK: Cell<usize> = const { Cell::new(0) };
}
pub(super) fn walked<R>(run: impl FnOnce() -> R) -> (R, usize) {
    let before = WALKED.with(Cell::get);
    let result = run();
    (result, WALKED.with(Cell::get).saturating_sub(before))
}
pub(super) fn charge(steps: usize) {
    WORK.with(|work| work.set(work.get().saturating_add(steps)));
}
pub(super) fn worked<R>(run: impl FnOnce() -> R) -> (R, usize) {
    let before = WORK.with(Cell::get);
    let result = run();
    (result, WORK.with(Cell::get).saturating_sub(before))
}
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
    let mut dot = false;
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
                        charge(2 * (index - start));
                        let name: String = chars
                            .chars
                            .get(start..index)
                            .unwrap_or_default()
                            .iter()
                            .collect();
                        if CALLS.contains(&name.as_str()) {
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
                            let (next, _) = trivia(chars, index);
                            if chars.get(next) == Some(':') && chars.get(next + 1) != Some(':') {
                                found(What::Column { column }, start, index);
                            }
                        }
                        true
                    }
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
fn trivia(chars: &Chars, index: usize) -> (usize, bool) {
    let (end, closed) = trivia_end(chars, index);
    charge(end - index);
    (end, closed)
}
fn trivia_end(chars: &Chars, mut index: usize) -> (usize, bool) {
    loop {
        match (chars.get(index), chars.get(index + 1)) {
            (Some(c), _) if c.is_whitespace() => index += 1,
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
fn literal(chars: &Chars, index: usize, quote: char) -> (usize, bool) {
    let (end, closed) = literal_end(chars, index, quote);
    charge(end - index);
    (end, closed)
}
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
fn hash(chars: &Chars, index: usize, braces: &mut usize) -> (usize, bool) {
    let (end, closed) = hash_end(chars, index, braces);
    charge(end - index);
    (end, closed)
}
fn hash_end(chars: &Chars, index: usize, braces: &mut usize) -> (usize, bool) {
    let mut quote = index;
    while chars.get(quote) == Some('#') {
        quote += 1;
    }
    let hashes = quote - index;
    if chars.get(quote) == Some('"') {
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
    if chars.get(quote) == Some('{') {
        *braces += 1;
        return (quote + 1, true);
    }
    (quote, true)
}
fn old_chip(chars: &Chars, start: usize) -> bool {
    let mut end = start;
    while chars.get(end).is_some_and(is_name_char) {
        end += 1;
    }
    charge(2 * (end - start) + 1);
    let name: String = chars
        .chars
        .get(start..end)
        .unwrap_or_default()
        .iter()
        .collect();
    chars.get(end) == Some(')') && value_chip(&name).is_some()
}
fn user_id(chars: &Chars, start: usize) -> Option<String> {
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
    fn written(id: &str) -> String {
        id.replace('-', "_")
    }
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
