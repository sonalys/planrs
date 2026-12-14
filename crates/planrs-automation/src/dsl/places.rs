enum Frame {
    Code { braces: usize, interpolation: bool },
    Template,
}
struct Placer {
    line: usize,
    column: usize,
    placed: Vec<(usize, usize)>,
}

impl Placer {
    fn advance(&mut self) {
        self.column += 1;
        self.placed.push((self.line, self.column));
    }
    fn hold(&mut self) {
        self.placed.push((self.line, self.column.max(1)));
    }

    fn new_line(&mut self) {
        self.line += 1;
        self.column = 0;
    }
}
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
#[must_use]
pub fn rhai_index(text: &str, line: usize, column: usize) -> usize {
    let chars: Vec<char> = text.chars().collect();
    placed(&chars)
        .0
        .partition_point(|place| *place < (line, column))
}
#[must_use]
pub(super) fn rhai_line_column(text: &str, index: usize) -> (usize, usize) {
    let chars: Vec<char> = text.chars().collect();
    let (placed, end) = placed(&chars);
    placed.get(index).copied().unwrap_or(end)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rhai_places_past_its_quirks() {
        assert_eq!(rhai_index("a +\n  \u{1F600} + b", 2, 7), 10);
        assert_eq!(rhai_index("1 // x\r+ b", 2, 3), 9);
        assert_eq!(rhai_index("1 // x\r\n+ b", 2, 3), 10);
        assert_eq!(rhai_index("1\r+ b", 1, 5), 4);
        assert_eq!(rhai_index("`\rx` + b", 2, 6), 7);
        assert_eq!(rhai_index("`\r\nx` + b", 2, 6), 8);
        assert_eq!(rhai_index("`\\${a}` + b", 1, 10), 10);
        assert_eq!(rhai_index("`a\nb` + c", 2, 6), 8);
        assert_eq!(rhai_index("\"a\\\nb\" + c", 2, 6), 9);
        assert_eq!(rhai_index("/* a\n */ b", 2, 5), 9);
        assert_eq!(rhai_index("#\"a\nb\"# + c", 2, 7), 10);
        assert_eq!(rhai_index("a", 3, 1), 1);
        assert_eq!(rhai_index("", 1, 1), 0);
    }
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
