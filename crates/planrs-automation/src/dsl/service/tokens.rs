//! The checker's tokenizer: Rhai's literals, names, and the operators the
//! DSL reads, each with its position in UTF-16 code units. Anything else
//! (another operator, a character literal, a template string, a comment)
//! is not read: the expression is then Rhai beyond the checker.

/// What a token is.
#[derive(Debug, Clone, PartialEq)]
pub(super) enum Tok {
    Name(String),
    Int(i64),
    Float(f64),
    /// A string literal, its escapes read.
    Str(String),
    /// An operator or a bracket.
    Sym(&'static str),
}

/// A token and where it is, in UTF-16 code units.
#[derive(Debug, Clone, PartialEq)]
pub(super) struct Token {
    pub(super) tok: Tok,
    pub(super) from: usize,
    pub(super) to: usize,
}

/// The characters of a text with the UTF-16 offset of each, and of its end.
pub(super) struct Chars {
    pub(super) chars: Vec<char>,
    offsets: Vec<usize>,
}

impl Chars {
    pub(super) fn new(text: &str) -> Self {
        let chars: Vec<char> = text.chars().collect();
        let mut offsets = Vec::with_capacity(chars.len() + 1);
        let mut offset = 0;
        for c in &chars {
            offsets.push(offset);
            offset += c.len_utf16();
        }
        offsets.push(offset);
        Self { chars, offsets }
    }

    /// The UTF-16 offset of the character at `index` (the end past the
    /// last).
    pub(super) fn offset(&self, index: usize) -> usize {
        self.offsets
            .get(index)
            .or_else(|| self.offsets.last())
            .copied()
            .unwrap_or_default()
    }

    /// The index of the character at UTF-16 `offset`, or of the one it is
    /// inside of; the end past the last for an offset past it.
    pub(super) fn index(&self, offset: usize) -> usize {
        self.offsets
            .partition_point(|start| *start <= offset)
            .saturating_sub(1)
    }

    pub(super) fn get(&self, index: usize) -> Option<char> {
        self.chars.get(index).copied()
    }
}

/// Whether `c` may be part of a name.
pub(super) const fn is_name_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_'
}

/// The tokens of `text`, or `None` when it holds something the checker
/// does not read.
pub(super) fn tokenize(text: &str) -> Option<Vec<Token>> {
    let chars = Chars::new(text);
    let mut tokens = Vec::new();
    let mut index = 0;
    while let Some(c) = chars.get(index) {
        let start = index;
        let tok = match c {
            c if c.is_whitespace() => {
                index += 1;
                continue;
            }
            '0'..='9' => {
                let (tok, end) = number(&chars, index)?;
                index = end;
                tok
            }
            c if c.is_ascii_alphabetic() || c == '_' => {
                while chars.get(index).is_some_and(is_name_char) {
                    index += 1;
                }
                Tok::Name(chars.chars.get(start..index)?.iter().collect())
            }
            '"' => {
                let (text, end) = string(&chars, index)?;
                index = end;
                Tok::Str(text)
            }
            _ => {
                let (symbol, length) = symbol(&chars, index)?;
                index += length;
                Tok::Sym(symbol)
            }
        };
        tokens.push(Token {
            tok,
            from: chars.offset(start),
            to: chars.offset(index),
        });
    }
    Some(tokens)
}

/// A decimal whole number (`1_000`) or a number with a fraction and an
/// optional exponent (`1.5`, `2.0e-3`).
fn number(chars: &Chars, start: usize) -> Option<(Tok, usize)> {
    let digits = |mut index: usize| {
        while chars
            .get(index)
            .is_some_and(|c| c.is_ascii_digit() || c == '_')
        {
            index += 1;
        }
        index
    };
    let mut index = digits(start);
    let mut float = false;
    if chars.get(index) == Some('.') && chars.get(index + 1).is_some_and(|c| c.is_ascii_digit()) {
        float = true;
        index = digits(index + 1);
        if matches!(chars.get(index), Some('e' | 'E')) {
            index += 1;
            if matches!(chars.get(index), Some('+' | '-')) {
                index += 1;
            }
            if !chars.get(index).is_some_and(|c| c.is_ascii_digit()) {
                return None;
            }
            index = digits(index);
        }
    }
    // `0x1F`, `1e5`, `2abc`: not read.
    if chars.get(index).is_some_and(is_name_char) {
        return None;
    }
    let text: String = chars
        .chars
        .get(start..index)?
        .iter()
        .filter(|c| **c != '_')
        .collect();
    let tok = if float {
        Tok::Float(text.parse().ok()?)
    } else {
        Tok::Int(text.parse().ok()?)
    };
    Some((tok, index))
}

/// A double-quoted string literal with the escapes `\\ \" \' \n \r \t
/// \xHH`.
pub(super) fn string(chars: &Chars, start: usize) -> Option<(String, usize)> {
    let mut index = start + 1;
    let mut text = String::new();
    loop {
        let c = chars.get(index)?;
        index += 1;
        match c {
            '"' => return Some((text, index)),
            '\\' => {
                let escape = chars.get(index)?;
                index += 1;
                text.push(match escape {
                    '\\' => '\\',
                    '"' => '"',
                    '\'' => '\'',
                    'n' => '\n',
                    'r' => '\r',
                    't' => '\t',
                    'x' => {
                        let hex = chars.chars.get(index..index + 2)?;
                        if !hex.iter().all(char::is_ascii_hexdigit) {
                            return None;
                        }
                        index += 2;
                        let hex: String = hex.iter().collect();
                        char::from_u32(u32::from_str_radix(&hex, 16).ok()?)?
                    }
                    _ => return None,
                });
            }
            c => text.push(c),
        }
    }
}

/// The operator or bracket at `index` and its length in characters.
fn symbol(chars: &Chars, index: usize) -> Option<(&'static str, usize)> {
    let next = chars.get(index + 1);
    Some(match (chars.get(index)?, next) {
        ('|', Some('|')) => ("||", 2),
        ('&', Some('&')) => ("&&", 2),
        ('=', Some('=')) => ("==", 2),
        ('!', Some('=')) => ("!=", 2),
        ('<', Some('=')) => ("<=", 2),
        ('>', Some('=')) => (">=", 2),
        ('?', Some('?')) => ("??", 2),
        ('#', Some('{')) => ("#{", 2),
        // Shifts, assignments, increments, `**`, comments, ranges: not
        // read.
        ('<' | '>', Some('<' | '>'))
        | ('+' | '-' | '*' | '/', Some('='))
        | ('+', Some('+'))
        | ('-', Some('-' | '>'))
        | ('*', Some('*'))
        | ('/', Some('/' | '*'))
        | ('.', Some('.'))
        // `::` names a module's member.
        | (':', Some(':')) => return None,
        (':', _) => (":", 1),
        ('<', _) => ("<", 1),
        ('>', _) => (">", 1),
        ('!', _) => ("!", 1),
        ('+', _) => ("+", 1),
        ('-', _) => ("-", 1),
        ('*', _) => ("*", 1),
        ('/', _) => ("/", 1),
        ('.', _) => (".", 1),
        (',', _) => (",", 1),
        // A lambda's parameters: `|item| …` (DR-0065).
        ('|', _) => ("|", 1),
        ('(', _) => ("(", 1),
        (')', _) => (")", 1),
        ('[', _) => ("[", 1),
        (']', _) => ("]", 1),
        ('{', _) => ("{", 1),
        ('}', _) => ("}", 1),
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn toks(text: &str) -> Option<Vec<Tok>> {
        tokenize(text).map(|tokens| tokens.into_iter().map(|token| token.tok).collect())
    }

    #[test]
    fn reads_literals_names_and_operators() {
        assert_eq!(
            toks("a.b(1_000, 2.5e1) >= \"x\\n\\x41\""),
            Some(vec![
                Tok::Name("a".into()),
                Tok::Sym("."),
                Tok::Name("b".into()),
                Tok::Sym("("),
                Tok::Int(1000),
                Tok::Sym(","),
                Tok::Float(25.0),
                Tok::Sym(")"),
                Tok::Sym(">="),
                Tok::Str("x\nA".into()),
            ])
        );
        assert_eq!(
            toks("1.abs()"),
            Some(vec![
                Tok::Int(1),
                Tok::Sym("."),
                Tok::Name("abs".into()),
                Tok::Sym("("),
                Tok::Sym(")"),
            ])
        );
    }

    #[test]
    fn does_not_read_the_rest_of_rhai() {
        for text in [
            "a?.b",
            "a ? 1",
            "`x`",
            "'c'",
            "a % 2",
            "a ** 2",
            "0x1F",
            "1e5",
            "a = 1",
            "a += 1",
            "1..2",
            "// c",
            "\"\\u0041\"",
            "\"open",
        ] {
            assert_eq!(toks(text), None, "{text}");
        }
    }

    #[test]
    fn positions_are_utf16() {
        let tokens = tokenize("\"😀\" == x").unwrap();
        assert_eq!((tokens[0].from, tokens[0].to), (0, 4));
        assert_eq!((tokens[1].from, tokens[1].to), (5, 7));
        assert_eq!((tokens[2].from, tokens[2].to), (8, 9));
        let chars = Chars::new("a😀b");
        assert_eq!(chars.index(1), 1);
        assert_eq!(chars.index(2), 1);
        assert_eq!(chars.index(3), 2);
        assert_eq!(chars.index(99), 3);
        assert_eq!(chars.offset(3), 4);
    }
}
