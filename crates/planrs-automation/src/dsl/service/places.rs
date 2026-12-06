//! Where Rhai places a character: the line and the column its tokenizer
//! gives each character of a script (DR-0074 decision 9, step 1).
//!
//! Rhai counts a script in characters, a line from 1 and a column from 1,
//! and starts a new line at each line feed, with these quirks of its
//! tokenizer (`rhai` 1.27, `tokenizer.rs`), which a split at line feeds
//! does not see:
//!
//! - a `//` comment ends at a carriage return as at a line feed, so a
//!   carriage return there starts a line of its own (a line feed after it
//!   is the same line break);
//! - a line break right after a template's opening backtick (a carriage
//!   return, a line feed, or both) starts a line;
//! - in a template's text, `\${` advances the column by two, not three
//!   (its `$` is read without being counted);
//! - a carriage return anywhere else is one column, as any character.
//!
//! The walk is one pass, with no recursion, and ends on any text. The test
//! `rhai_places_characters_as_its_tokenizer_does` (`tests/robustness.rs`)
//! holds it to where Rhai's own syntax tree places names and calls.

/// What the walk is in.
enum Frame {
    /// Code, with the braces opened in it, and whether it is a template's
    /// `${…}`, which a `}` with none open ends.
    Code { braces: usize, interpolation: bool },
    /// A template's text.
    Template,
}

/// The line and column of each character, as Rhai counts them.
struct Placer {
    line: usize,
    column: usize,
    placed: Vec<(usize, usize)>,
}

impl Placer {
    /// A character Rhai counts: one column on.
    fn advance(&mut self) {
        self.column += 1;
        self.placed.push((self.line, self.column));
    }

    /// A character Rhai reads without counting: where the last one is.
    fn hold(&mut self) {
        self.placed.push((self.line, self.column.max(1)));
    }

    fn new_line(&mut self) {
        self.line += 1;
        self.column = 0;
    }
}

/// The line and column (each from 1) Rhai gives each character of `chars`,
/// in order, and the place just past the last one.
fn placed(chars: &[char]) -> (Vec<(usize, usize)>, (usize, usize)) {
    let mut at = Placer {
        line: 1,
        column: 0,
        placed: Vec::with_capacity(chars.len()),
    };
    let mut frames = vec![Frame::Code {
        braces: 0,
        interpolation: false,
    }];
    let mut index = 0;
    while let Some(&c) = chars.get(index) {
        let next = chars.get(index + 1).copied();
        let Some(frame) = frames.last_mut() else {
            break;
        };
        match frame {
            Frame::Template => match (c, next) {
                ('`', Some('`')) => {
                    at.advance();
                    at.advance();
                    index += 2;
                }
                ('`', _) => {
                    at.advance();
                    frames.pop();
                    index += 1;
                }
                // `\${`: its `$` is read uncounted; its `{` is text.
                ('\\', Some('$')) if chars.get(index + 2) == Some(&'{') => {
                    at.advance();
                    at.hold();
                    index += 2;
                }
                ('$', Some('{')) => {
                    at.advance();
                    at.advance();
                    frames.push(Frame::Code {
                        braces: 0,
                        interpolation: true,
                    });
                    index += 2;
                }
                ('\n', _) => {
                    at.advance();
                    at.new_line();
                    index += 1;
                }
                _ => {
                    at.advance();
                    index += 1;
                }
            },
            Frame::Code {
                braces,
                interpolation,
            } => match (c, next) {
                ('\n', _) => {
                    at.advance();
                    at.new_line();
                    index += 1;
                }
                ('/', Some('/')) => index = line_comment(chars, index, &mut at),
                ('/', Some('*')) => index = block_comment(chars, index, &mut at),
                ('"' | '\'', _) => index = literal(chars, index, c, &mut at),
                ('#', Some('#' | '"')) => index = raw_string(chars, index, &mut at),
                ('`', _) => {
                    at.advance();
                    index += 1;
                    // A line break right after the backtick starts a line.
                    match (chars.get(index), chars.get(index + 1)) {
                        (Some('\r'), Some('\n')) => {
                            at.advance();
                            at.advance();
                            at.new_line();
                            index += 2;
                        }
                        (Some('\r' | '\n'), _) => {
                            at.advance();
                            at.new_line();
                            index += 1;
                        }
                        _ => {}
                    }
                    frames.push(Frame::Template);
                }
                ('{', _) => {
                    *braces += 1;
                    at.advance();
                    index += 1;
                }
                ('}', _) => {
                    at.advance();
                    index += 1;
                    if *interpolation && *braces == 0 {
                        frames.pop();
                    } else {
                        *braces = braces.saturating_sub(1);
                    }
                }
                _ => {
                    at.advance();
                    index += 1;
                }
            },
        }
    }
    let end = (at.line, at.column + 1);
    (at.placed, end)
}

/// Past the `//` comment at `index`: to a line feed or a carriage return,
/// either of which starts a line (a line feed after a carriage return the
/// same line break), neither counted as a column of the comment.
fn line_comment(chars: &[char], mut index: usize, at: &mut Placer) -> usize {
    at.advance();
    at.advance();
    index += 2;
    while let Some(&c) = chars.get(index) {
        index += 1;
        match c {
            '\r' => {
                at.hold();
                if chars.get(index) == Some(&'\n') {
                    at.advance();
                    index += 1;
                }
                at.new_line();
                break;
            }
            '\n' => {
                at.hold();
                at.new_line();
                break;
            }
            _ => at.advance(),
        }
    }
    index
}

/// Past the `/* … */` comment at `index`, nested ones within it.
fn block_comment(chars: &[char], mut index: usize, at: &mut Placer) -> usize {
    at.advance();
    at.advance();
    index += 2;
    let mut depth = 1_usize;
    while let Some(&c) = chars.get(index) {
        at.advance();
        index += 1;
        match (c, chars.get(index)) {
            ('/', Some('*')) => {
                at.advance();
                index += 1;
                depth += 1;
            }
            ('*', Some('/')) => {
                at.advance();
                index += 1;
                depth -= 1;
            }
            ('\n', _) => at.new_line(),
            _ => {}
        }
        if depth == 0 {
            break;
        }
    }
    index
}

/// Past the string or character literal whose `quote` is at `index`: a
/// backslash escapes the next character, and, in a string, a line feed
/// after it goes on to the next line; an unescaped line feed ends it
/// unread (Rhai refuses it).
fn literal(chars: &[char], mut index: usize, quote: char, at: &mut Placer) -> usize {
    at.advance();
    index += 1;
    let mut escaped = false;
    while let Some(&c) = chars.get(index) {
        if c == '\n' && !(escaped && quote == '"') {
            return index;
        }
        at.advance();
        index += 1;
        match c {
            // Before a line feed, a carriage return changes nothing.
            '\r' if chars.get(index) == Some(&'\n') => {}
            '\n' => {
                at.new_line();
                escaped = false;
            }
            '\\' if !escaped => escaped = true,
            c if c == quote && !escaped => return index,
            _ => escaped = false,
        }
    }
    index
}

/// Past the raw string at `index` (`#"…"#`, its `#`s counted), or the run
/// of `#`s alone when no `"` follows it.
fn raw_string(chars: &[char], mut index: usize, at: &mut Placer) -> usize {
    let start = index;
    while chars.get(index) == Some(&'#') {
        at.advance();
        index += 1;
    }
    let hashes = index - start;
    if chars.get(index) != Some(&'"') {
        return index;
    }
    at.advance();
    index += 1;
    let mut seen: Option<usize> = None;
    while let Some(&c) = chars.get(index) {
        at.advance();
        index += 1;
        seen = match (c, seen) {
            ('"', _) => Some(0),
            ('#', Some(count)) if count + 1 == hashes => return index,
            ('#', Some(count)) => Some(count + 1),
            ('\n', _) => {
                at.new_line();
                None
            }
            _ => None,
        };
    }
    index
}

/// The index of the character of `text` Rhai places at `line`, `column`
/// (each counted from 1), counting as its tokenizer does (see the module):
/// the first character placed there or after it, and the end of `text`
/// when none is (an error at its end).
#[must_use]
pub fn rhai_index(text: &str, line: usize, column: usize) -> usize {
    let chars: Vec<char> = text.chars().collect();
    placed(&chars)
        .0
        .partition_point(|place| *place < (line, column))
}

/// The line and column (each from 1) Rhai gives the character `index` of
/// `text`, counting as its tokenizer does (see the module): the inverse of
/// [`rhai_index`]. Past the last character, the place just after it.
#[must_use]
pub(super) fn rhai_line_column(text: &str, index: usize) -> (usize, usize) {
    let chars: Vec<char> = text.chars().collect();
    let (placed, end) = placed(&chars);
    placed.get(index).copied().unwrap_or(end)
}

#[cfg(test)]
mod tests {
    use super::*;

    // DR-0074 decision 9, step 1: Rhai's quirks, each where a split at
    // line feeds would land elsewhere.
    #[test]
    fn rhai_places_past_its_quirks() {
        // Over lines, and after a character of two UTF-16 units, which
        // Rhai counts as one.
        assert_eq!(rhai_index("a +\n  \u{1F600} + b", 2, 7), 10);
        // A carriage return ends a `//` comment, and is a line of its own.
        assert_eq!(rhai_index("1 // x\r+ b", 2, 3), 9);
        assert_eq!(rhai_index("1 // x\r\n+ b", 2, 3), 10);
        // Elsewhere it is a column.
        assert_eq!(rhai_index("1\r+ b", 1, 5), 4);
        // A line break right after a template's backtick starts a line.
        assert_eq!(rhai_index("`\rx` + b", 2, 6), 7);
        assert_eq!(rhai_index("`\r\nx` + b", 2, 6), 8);
        // `\${` is two columns.
        assert_eq!(rhai_index("`\\${a}` + b", 1, 10), 10);
        // A line break inside a template, a string's continued line, a
        // block comment, and a raw string.
        assert_eq!(rhai_index("`a\nb` + c", 2, 6), 8);
        assert_eq!(rhai_index("\"a\\\nb\" + c", 2, 6), 9);
        assert_eq!(rhai_index("/* a\n */ b", 2, 5), 9);
        assert_eq!(rhai_index("#\"a\nb\"# + c", 2, 7), 10);
        // Past the end: the end.
        assert_eq!(rhai_index("a", 3, 1), 1);
        assert_eq!(rhai_index("", 1, 1), 0);
    }

    // DR-0074 E3: the inverse gives back each character `rhai_index`
    // finds, across every quirk, and the end past the last one.
    #[test]
    fn rhai_line_column_inverts_rhai_index() {
        for text in [
            "a +\n  \u{1F600} + b",
            "1 // x\r+ b",
            "1 // x\r\n+ b",
            "1\r+ b",
            "`\rx` + b",
            "`\r\nx` + b",
            "`\\${a}` + b",
            "`a\nb` + c",
            "\"a\\\nb\" + c",
            "/* a\n */ b",
            "#\"a\nb\"# + c",
            "",
        ] {
            let length = text.chars().count();
            for index in 0..=length {
                let (line, column) = rhai_line_column(text, index);
                let back = rhai_index(text, line, column);
                // A character Rhai reads uncounted (a `\${`'s `$`, a
                // comment's line break) shares the place before it.
                assert!(back <= index, "{text:?} {index}: {line}:{column} -> {back}");
                assert_eq!(
                    rhai_line_column(text, back),
                    (line, column),
                    "{text:?} {index}"
                );
            }
        }
        assert_eq!(rhai_line_column("1 // x\r+ b", 9), (2, 3));
        assert_eq!(rhai_line_column("a\nb", 3), (2, 2));
        assert_eq!(rhai_line_column("", 0), (1, 1));
    }
}
