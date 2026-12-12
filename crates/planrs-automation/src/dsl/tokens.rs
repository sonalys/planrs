//! The checker's tokenizer: Rhai's literals, templates, names, and the
//! operators the DSL reads, each with its position in UTF-16 code units.
//! Anything else (another operator, a character literal, a comment) is not
//! read: the expression is then Rhai beyond the checker.

/// How deeply templates may nest, one inside another's `${…}`, before the
/// checker stops reading them.
const MAX_TEMPLATE_DEPTH: usize = 32;

/// What a token is.
#[derive(Debug, Clone, PartialEq)]
pub(super) enum Tok {
    Name(String),
    Int(i64),
    Float(f64),
    /// A string literal, its escapes read; also a template with no `${…}`,
    /// which Rhai reads as one.
    Str(String),
    /// A template with `${…}` in it (`` `done at ${progress}%` ``,
    /// DR-0070): the code of each `${…}` and the surrounding literal segments
    /// (`literals.len() == parts.len() + 1`), in order.
    Template {
        parts: Vec<Interpolation>,
        literals: Vec<String>,
    },
    /// An operator or a bracket.
    Sym(&'static str),
}

/// The code of one `${…}` of a template: its tokens, and where it is, from
/// its `${` to past its `}`, in UTF-16 code units.
#[derive(Debug, Clone, PartialEq)]
pub(super) struct Interpolation {
    pub(super) tokens: Vec<Token>,
    pub(super) from: usize,
    pub(super) to: usize,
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
    let mut index = 0;
    code(&chars, &mut index, false, 0)
}

/// The tokens of code from `index`: to the end, or, for the code of a
/// template's `${…}` (`inner`), to the `}` that closes it, past which
/// `index` is left; `None` when it holds something the checker does not
/// read, or the `${…}` is not closed.
fn code(chars: &Chars, index: &mut usize, inner: bool, depth: usize) -> Option<Vec<Token>> {
    let mut tokens = Vec::new();
    // The braces opened in this code and not closed yet.
    let mut braces = 0_usize;
    loop {
        let Some(c) = chars.get(*index) else {
            return (!inner).then_some(tokens);
        };
        let start = *index;
        let tok = match c {
            c if c.is_whitespace() => {
                *index += 1;
                continue;
            }
            '0'..='9' => {
                let (tok, end) = number(chars, *index)?;
                *index = end;
                tok
            }
            c if c.is_ascii_alphabetic() || c == '_' => {
                while chars.get(*index).is_some_and(is_name_char) {
                    *index += 1;
                }
                Tok::Name(chars.chars.get(start..*index)?.iter().collect())
            }
            '"' => {
                let (text, end) = string(chars, *index)?;
                *index = end;
                Tok::Str(text)
            }
            '`' => {
                let (tok, end) = template(chars, *index, depth)?;
                *index = end;
                tok
            }
            _ => {
                let (symbol, length) = symbol(chars, *index)?;
                *index += length;
                match symbol {
                    "{" | "#{" => braces += 1,
                    "}" if inner && braces == 0 => return Some(tokens),
                    "}" => braces = braces.saturating_sub(1),
                    _ => {}
                }
                Tok::Sym(symbol)
            }
        };
        tokens.push(Token {
            tok,
            from: chars.offset(start),
            to: chars.offset(*index),
        });
    }
}

/// The template whose backtick is at `start`, and where it ends, as Rhai
/// reads one (DR-0070): its text verbatim, with ```` `` ```` a backtick,
/// `\${` the text `${`, a line break right after the opening backtick left
/// out, and each `${…}` code up to the `}` that closes it. A template with
/// no `${…}` is a string; one that is not closed is not read.
fn template(chars: &Chars, start: usize, depth: usize) -> Option<(Tok, usize)> {
    if depth >= MAX_TEMPLATE_DEPTH {
        return None;
    }
    let mut index = start + 1;
    // A line break right after it, `\r\n` or either alone, as Rhai does.
    match (chars.get(index), chars.get(index + 1)) {
        (Some('\r'), Some('\n')) => index += 2,
        (Some('\n' | '\r'), _) => index += 1,
        _ => {}
    }
    let mut text = String::new();
    let mut literals = Vec::new();
    let mut parts = Vec::new();
    loop {
        let c = chars.get(index)?;
        let next = chars.get(index + 1);
        match (c, next) {
            ('`', Some('`')) => {
                text.push('`');
                index += 2;
            }
            ('`', _) => {
                index += 1;
                break;
            }
            ('\\', Some('$')) if chars.get(index + 2) == Some('{') => {
                text.push_str("${");
                index += 3;
            }
            ('$', Some('{')) => {
                literals.push(std::mem::take(&mut text));
                let from = chars.offset(index);
                index += 2;
                let tokens = code(chars, &mut index, true, depth + 1)?;
                parts.push(Interpolation {
                    tokens,
                    from,
                    to: chars.offset(index),
                });
            }
            // Rhai leaves out a carriage return before a line feed.
            ('\r', Some('\n')) => index += 1,
            _ => {
                text.push(c);
                index += 1;
            }
        }
    }
    let tok = if parts.is_empty() {
        Tok::Str(text)
    } else {
        literals.push(text);
        Tok::Template { parts, literals }
    };
    Some((tok, index))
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

/// A double-quoted string literal with the escapes `\\ \" \n \r \t
/// \xHH` (Rhai refuses `\'` in one).
fn string(chars: &Chars, start: usize) -> Option<(String, usize)> {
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
            "`x",
            "`${x`",
            "`${x}",
            "`${ `${x` }`",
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
            // Rhai refuses `\'` in a string.
            "\"a\\'b\"",
            "\"open",
        ] {
            assert_eq!(toks(text), None, "{text}");
        }
    }

    fn sym(symbol: &'static str) -> Tok {
        Tok::Sym(symbol)
    }

    fn name(text: &str) -> Tok {
        Tok::Name(text.to_owned())
    }

    /// The tokens of each `${…}` of a template, without their positions.
    fn parts(tok: &Tok) -> Vec<Vec<Tok>> {
        let Tok::Template { parts, .. } = tok else {
            panic!("{tok:?} is no template");
        };
        parts
            .iter()
            .map(|part| part.tokens.iter().map(|token| token.tok.clone()).collect())
            .collect()
    }

    // FR-AUTO-119 (DR-0070): a template's text is text, its escapes read as
    // Rhai reads them, and each `${…}` is code to the brace that closes it.
    #[test]
    fn reads_templates() {
        // With no `${…}`, a string.
        assert_eq!(
            toks("`a \"b\" \\n`"),
            Some(vec![Tok::Str("a \"b\" \\n".into())])
        );
        assert_eq!(toks("`a``b`"), Some(vec![Tok::Str("a`b".into())]));
        assert_eq!(toks("`\\${x}`"), Some(vec![Tok::Str("${x}".into())]));
        assert_eq!(toks("`$ {x} $`"), Some(vec![Tok::Str("$ {x} $".into())]));
        assert_eq!(toks("`\na\r\nb`"), Some(vec![Tok::Str("a\nb".into())]));
        assert_eq!(toks("`\r\nab`"), Some(vec![Tok::Str("ab".into())]));
        assert_eq!(toks("`\rab\rc`"), Some(vec![Tok::Str("ab\rc".into())]));
        assert_eq!(toks("``"), Some(vec![Tok::Str(String::new())]));
        assert_eq!(toks("`a\\`"), Some(vec![Tok::Str("a\\".into())]));
        // `${…}` is code.
        let tokens = toks("`done at ${progress}% by ${ who.name }`").unwrap();
        assert_eq!(
            parts(&tokens[0]),
            vec![
                vec![name("progress")],
                vec![name("who"), sym("."), name("name")]
            ]
        );
        // Braces, strings, and templates inside it.
        let tokens = toks("`${ #{ a: \"}\" }.a + `${ if b { 1 } else { 2 } }` }!` + x").unwrap();
        assert_eq!(tokens.len(), 3);
        let inner = parts(&tokens[0]);
        assert_eq!(inner.len(), 1);
        assert_eq!(
            inner[0][..6],
            [
                sym("#{"),
                name("a"),
                sym(":"),
                Tok::Str("}".into()),
                sym("}"),
                sym(".")
            ]
        );
        assert_eq!(
            parts(&inner[0][8]),
            vec![vec![
                name("if"),
                name("b"),
                sym("{"),
                Tok::Int(1),
                sym("}"),
                name("else"),
                sym("{"),
                Tok::Int(2),
                sym("}"),
            ]]
        );
        assert_eq!(tokens[1..], [sym("+"), name("x")]);
        // An empty `${}` holds no code.
        assert_eq!(parts(&toks("`${}`").unwrap()[0]), vec![Vec::<Tok>::new()]);
        // Too deep.
        let deep = format!("{}x{}", "`${".repeat(40), "}`".repeat(40));
        assert_eq!(toks(&deep), None);
        let shallow = format!("{}x{}", "`${".repeat(20), "}`".repeat(20));
        assert!(toks(&shallow).is_some());
    }

    // FR-AUTO-119: positions inside a template are the expression's, in
    // UTF-16 code units, across text, emoji, and earlier `${…}`.
    #[test]
    fn template_positions_are_utf16() {
        let tokens = tokenize("`😀 ${a} é😀 ${ bb }` == c").unwrap();
        let Tok::Template { parts, .. } = &tokens[0].tok else {
            panic!("no template");
        };
        // `😀` is two units: the first `${` is at 4.
        assert_eq!((parts[0].from, parts[0].to), (4, 8));
        assert_eq!((parts[0].tokens[0].from, parts[0].tokens[0].to), (6, 7));
        // After `} é😀 `: 8 + 1 + 1 + 2 + 1 = 13.
        assert_eq!((parts[1].from, parts[1].to), (13, 20));
        assert_eq!((parts[1].tokens[0].from, parts[1].tokens[0].to), (16, 18));
        assert_eq!((tokens[0].from, tokens[0].to), (0, 21));
        assert_eq!((tokens[1].from, tokens[1].to), (22, 24));
        assert_eq!((tokens[2].from, tokens[2].to), (25, 26));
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
