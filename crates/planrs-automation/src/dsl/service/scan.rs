//! The chips of an expression (DR-0070): each call of `value` or `old` in
//! its code, found by its characters alone, so also in Rhai the checker
//! does not read.
//!
//! A chip is a call written exactly `value("<address>")` or
//! `old("<address>")`: the name, not after a `.`, then `(`, one string
//! literal on one line whose escapes the checker's tokenizer reads
//! (`\\ \" \n \r \t \xHH`), and `)`. Any other call of either name
//! (`value ("…")`, `value(x)`, `x.value("…")`) is a call that is no chip.
//!
//! Code is told from text as Rhai tells it: string and character literals
//! (a backslash escapes the next character, an unescaped line break ends
//! one), raw strings (`#"…"#`, `##"…"##`), templates (`` `…` ``, in which
//! ```` `` ```` is a backtick, `\${` is `${`, and `${` starts code that its
//! own closing `}` ends), and comments (`//` to the end of the line,
//! `/* … */`, nested). The field's scanner reads the same cases
//! (`tests/scan-vectors.json`). The scan is one pass, with no recursion,
//! and ends on any text.

use std::ops::Range;

use serde::Serialize;

use super::tokens::{Chars, is_name_char, string};

/// What a chip counts toward an expression's bytes, whatever its address
/// (FR-AUTO-122).
pub const CHIP_BYTES: usize = 16;

/// The most bytes a chip's address holds (FR-AUTO-122).
pub const MAX_ADDRESS_BYTES: usize = 4_096;

/// Which function a call calls.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CallKind {
    /// `value(…)`: a value of the page, as it is.
    Value,
    /// `old(…)`: the value as it was before the change that runs the
    /// automation.
    Old,
}

/// A call of `value` or `old` in an expression's code.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Call {
    pub kind: CallKind,
    /// Where it is, in UTF-16 code units: from its name to past its `)`
    /// for a chip, and to past its `(` for a call that is no chip.
    pub from: usize,
    pub to: usize,
    /// The same, in bytes of the expression.
    #[serde(skip)]
    pub bytes: Range<usize>,
    /// The address, its escapes read, for a chip; none for a call that is
    /// no chip.
    pub address: Option<String>,
}

impl Call {
    /// Whether it is a chip.
    #[must_use]
    pub const fn is_chip(&self) -> bool {
        self.address.is_some()
    }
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

/// Every call of `value` and `old` in the code of `expression`, in order.
#[must_use]
pub fn scan(expression: &str) -> Vec<Call> {
    let chars = Chars::new(expression);
    let mut bytes = Vec::with_capacity(chars.chars.len() + 1);
    let mut byte = 0;
    for c in &chars.chars {
        bytes.push(byte);
        byte += c.len_utf8();
    }
    bytes.push(byte);
    let byte_at = |index: usize| bytes.get(index).copied().unwrap_or(byte);
    let mut calls = Vec::new();
    walk(&chars, |kind, start, end, address| {
        calls.push(Call {
            kind,
            from: chars.offset(start),
            to: chars.offset(end),
            bytes: byte_at(start)..byte_at(end),
            address,
        });
    });
    calls
}

/// Where the end of `chars` is: in code, in text, or in a template's
/// `${…}` (FR-AUTO-119).
pub(super) fn place(chars: &Chars) -> Place {
    walk(chars, |_, _, _, _| {})
}

/// Walks the code of `chars`, handing `found` each call of `value` or
/// `old` (its kind, the indexes of its first character and past its last,
/// and a chip's address), and says where its end is.
fn walk(chars: &Chars, mut found: impl FnMut(CallKind, usize, usize, Option<String>)) -> Place {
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
        let Some(frame) = frames.last_mut() else {
            break;
        };
        let next = chars.get(index + 1);
        match frame {
            Frame::Template { .. } => {
                index += match (c, next) {
                    ('`', Some('`')) => 2,
                    ('`', _) => {
                        frames.pop();
                        1
                    }
                    ('\\', Some('$')) if chars.get(index + 2) == Some('{') => 3,
                    ('$', Some('{')) => {
                        frames.push(Frame::Code {
                            braces: 0,
                            interpolation: Some(index + 2),
                        });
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
                        let name: String = chars
                            .chars
                            .get(start..index)
                            .unwrap_or_default()
                            .iter()
                            .collect();
                        let kind = match name.as_str() {
                            "value" => CallKind::Value,
                            "old" => CallKind::Old,
                            _ => continue,
                        };
                        let (bracket, _) = trivia(chars, index);
                        if chars.get(bracket) != Some('(') {
                            continue;
                        }
                        let chip = if after_dot || bracket != index {
                            None
                        } else {
                            chip(chars, bracket)
                        };
                        match chip {
                            Some((address, close)) => {
                                index = close + 1;
                                found(kind, start, index, Some(address));
                            }
                            None => found(kind, start, bracket + 1, None),
                        }
                        true
                    }
                    // A number, with whatever name characters follow it.
                    c if c.is_ascii_digit() => {
                        while chars.get(index).is_some_and(is_name_char) {
                            index += 1;
                        }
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

/// The bytes `expression`, whose calls [`scan`] gives as `calls`, counts
/// toward its limit (FR-AUTO-122): each chip whose address holds at most
/// [`MAX_ADDRESS_BYTES`] counts [`CHIP_BYTES`], and everything else its
/// own, a chip of a longer address too.
#[must_use]
pub fn counted_bytes(expression: &str, calls: &[Call]) -> usize {
    calls
        .iter()
        .filter(|call| {
            call.address
                .as_ref()
                .is_some_and(|address| address.len() <= MAX_ADDRESS_BYTES)
        })
        .fold(expression.len(), |counted, chip| {
            counted.saturating_sub(chip.bytes.len()) + CHIP_BYTES
        })
}

/// Whether a chip of `calls` has an address longer than
/// [`MAX_ADDRESS_BYTES`] (FR-AUTO-122).
#[must_use]
pub fn holds_a_long_address(calls: &[Call]) -> bool {
    calls.iter().any(|call| {
        call.address
            .as_ref()
            .is_some_and(|address| address.len() > MAX_ADDRESS_BYTES)
    })
}

/// Past the spaces and comments from `index`, and whether the last comment
/// ended before the end of the text.
fn trivia(chars: &Chars, mut index: usize) -> (usize, bool) {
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
fn literal(chars: &Chars, mut index: usize, quote: char) -> (usize, bool) {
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

/// The address of a chip whose `(` is at `open` and the index of its `)`:
/// one string literal on one line, with the checker's escapes, then `)`.
fn chip(chars: &Chars, open: usize) -> Option<(String, usize)> {
    let start = open + 1;
    if chars.get(start) != Some('"') {
        return None;
    }
    // Its closing quote on this line, read once, before its escapes are.
    let mut at = start + 1;
    loop {
        match chars.get(at)? {
            '\n' => return None,
            '\\' => at += 2,
            '"' => break,
            _ => at += 1,
        }
    }
    let (address, close) = string(chars, start)?;
    (chars.get(close) == Some(')')).then_some((address, close))
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    use super::*;

    // FR-AUTO-114 (DR-0070): the cases the field's scanner reads too, each
    // with the calls it holds.
    #[test]
    fn chips_are_found_where_code_is() {
        let vectors: Value =
            serde_json::from_str(include_str!("../../../tests/scan-vectors.json")).unwrap();
        let cases = vectors["cases"].as_array().unwrap();
        assert!(cases.len() > 30);
        for case in cases {
            let text = case["text"].as_str().unwrap();
            let calls = scan(text);
            assert_eq!(
                serde_json::to_value(&calls).unwrap(),
                case["calls"],
                "{}: {text}",
                case["name"]
            );
            for call in &calls {
                // The bytes and the UTF-16 offsets name one text.
                let piece = text.get(call.bytes.clone()).unwrap();
                let units: usize = piece.chars().map(char::len_utf16).sum();
                assert_eq!(units, call.to - call.from, "{text}");
            }
        }
    }

    #[test]
    fn a_chip_holds_its_address_as_written() {
        let address = json!({ "kind": "property", "name": "Sta\"tus\\" }).to_string();
        let written = format!("value({address:?})");
        let calls = scan(&written);
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].address.as_deref(), Some(address.as_str()));
        assert_eq!(calls[0].bytes, 0..written.len());
    }

    // FR-AUTO-122: a chip counts 16 bytes whatever its address; a call that
    // is no chip counts as written.
    #[test]
    fn a_chip_counts_sixteen_bytes() {
        let counted = |text: &str| counted_bytes(text, &scan(text));
        let long = "a".repeat(3_000);
        assert_eq!(counted(&format!("value(\"{long}\")")), CHIP_BYTES);
        assert_eq!(
            counted(&format!("old(\"{long}\") == value(\"x\") + 1")),
            CHIP_BYTES + " == ".len() + CHIP_BYTES + " + 1".len()
        );
        let stray = format!("value (\"{long}\")");
        assert_eq!(counted(&stray), stray.len());
        let text = "\"value(\\\"x\\\")\"";
        assert_eq!(counted(text), text.len());
        assert_eq!(counted(""), 0);
        // A chip past the address's cap counts as written, and is told.
        let at_cap = format!("value(\"{}\")", "a".repeat(MAX_ADDRESS_BYTES));
        assert_eq!(counted(&at_cap), CHIP_BYTES);
        assert!(!holds_a_long_address(&scan(&at_cap)));
        let past = format!("value(\"{}\") + 1", "a".repeat(MAX_ADDRESS_BYTES + 1));
        assert_eq!(counted(&past), past.len());
        assert!(holds_a_long_address(&scan(&past)));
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
        assert_eq!(scan("## value(\"a\")").len(), 1);
        assert_eq!(scan("##\"value(\"a\")\"## + 1").len(), 0);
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
            "value(\"a\")",
            "old(\"{}\")",
            "\\x4",
            "\\u0041",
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
            let _ = counted_bytes(&text, &scan(&text));
        }
        // Deep and long.
        for text in [
            "`${".repeat(50_000),
            "/*".repeat(50_000),
            "#".repeat(50_000) + "\"",
            "{".repeat(50_000) + &"}".repeat(50_000),
            "value(".repeat(20_000),
        ] {
            let _ = scan(&text);
        }
    }
}
