pub(crate) struct Malformed;

pub(crate) fn is_xml_whitespace(c: char) -> bool {
    matches!(c, ' ' | '\t' | '\n' | '\r')
}
pub(crate) fn is_forbidden(c: char) -> bool {
    matches!(c, '\u{0}'..='\u{8}' | '\u{B}' | '\u{C}' | '\u{E}'..='\u{1F}' | '\u{FFFE}' | '\u{FFFF}')
}
pub(crate) fn without_forbidden(text: &str) -> String {
    if text.chars().any(is_forbidden) {
        text.chars().filter(|c| !is_forbidden(*c)).collect()
    } else {
        text.to_owned()
    }
}

fn is_name_start(byte: u8) -> bool {
    byte.is_ascii_alphabetic() || byte == b'_'
}

fn is_name_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-'
}
pub(crate) struct StartTag {
    pub(crate) name: String,
    pub(crate) attrs: Vec<(String, String)>,
    pub(crate) empty: bool,
}
pub(crate) struct Cursor<'a> {
    pub(crate) input: &'a str,
    pub(crate) at: usize,
}

impl<'a> Cursor<'a> {
    pub(crate) const fn new(input: &'a str) -> Self {
        Self { input, at: 0 }
    }

    pub(crate) fn rest(&self) -> &'a str {
        self.input.get(self.at..).unwrap_or("")
    }

    pub(crate) fn skip_whitespace(&mut self) -> bool {
        let rest = self.rest();
        let trimmed = rest.trim_start_matches(is_xml_whitespace);
        self.at += rest.len() - trimmed.len();
        rest.len() != trimmed.len()
    }

    pub(crate) fn expect(&mut self, wanted: char) -> Result<(), Malformed> {
        if self.rest().starts_with(wanted) {
            self.at += wanted.len_utf8();
            Ok(())
        } else {
            Err(Malformed)
        }
    }
    pub(crate) fn name(&mut self) -> Result<String, Malformed> {
        let rest = self.rest();
        if !rest.bytes().next().is_some_and(is_name_start) {
            return Err(Malformed);
        }
        let end = rest
            .bytes()
            .position(|byte| !is_name_byte(byte))
            .unwrap_or(rest.len());
        self.at += end;
        Ok(rest.get(..end).unwrap_or("").to_owned())
    }
    pub(crate) fn start_tag(&mut self) -> Result<StartTag, Malformed> {
        let name = self.name()?;
        let mut attrs = Vec::new();
        loop {
            let spaced = self.skip_whitespace();
            let rest = self.rest();
            if rest.starts_with('>') {
                self.at += 1;
                return Ok(StartTag {
                    name,
                    attrs,
                    empty: false,
                });
            }
            if rest.starts_with("/>") {
                self.at += 2;
                return Ok(StartTag {
                    name,
                    attrs,
                    empty: true,
                });
            }
            if !spaced {
                return Err(Malformed);
            }
            let attr = self.name()?;
            self.skip_whitespace();
            self.expect('=')?;
            self.skip_whitespace();
            let rest = self.rest();
            let Some(quote @ ('"' | '\'')) = rest.chars().next() else {
                return Err(Malformed);
            };
            let inside = rest.get(1..).unwrap_or("");
            let length = inside.find(quote).ok_or(Malformed)?;
            let raw = inside.get(..length).unwrap_or("");
            if raw.contains('<') {
                return Err(Malformed);
            }
            let value = decode(raw, true)?;
            self.at += 1 + length + 1;
            attrs.push((attr, value));
        }
    }
}
pub(crate) fn decode(raw: &str, attribute: bool) -> Result<String, Malformed> {
    let mut out = String::with_capacity(raw.len());
    let mut chars = raw.char_indices().peekable();
    while let Some((at, c)) = chars.next() {
        match c {
            '\r' => {
                if chars.peek().is_some_and(|(_, next)| *next == '\n') {
                    chars.next();
                }
                out.push(if attribute { ' ' } else { '\n' });
            }
            '\t' | '\n' if attribute => out.push(' '),
            '&' => {
                let after = raw.get(at + 1..).unwrap_or("");
                let end = after.find(';').ok_or(Malformed)?;
                let entity = after.get(..end).unwrap_or("");
                out.push(reference(entity)?);
                for _ in 0..=entity.chars().count() {
                    chars.next();
                }
            }
            _ => out.push(c),
        }
    }
    Ok(out)
}
fn reference(entity: &str) -> Result<char, Malformed> {
    Ok(match entity {
        "amp" => '&',
        "lt" => '<',
        "gt" => '>',
        "quot" => '"',
        "apos" => '\'',
        _ => {
            let number = entity.strip_prefix('#').ok_or(Malformed)?;
            let (digits, radix, longest) = match number.strip_prefix('x') {
                Some(hex) => (hex, 16, 8),
                None => (number, 10, 10),
            };
            if digits.is_empty() || !digits.chars().all(|c| c.is_digit(radix)) {
                return Err(Malformed);
            }
            let significant = digits.trim_start_matches('0');
            if significant.len() > longest {
                return Err(Malformed);
            }
            let code = if significant.is_empty() {
                0
            } else {
                u32::from_str_radix(significant, radix).map_err(|_| Malformed)?
            };
            char::from_u32(code)
                .filter(|c| !is_forbidden(*c))
                .ok_or(Malformed)?
        }
    })
}
pub(crate) trait XmlSink {
    fn push_str(&mut self, text: &str);
    fn push(&mut self, c: char);
    fn exceeded(&self) -> bool {
        false
    }
}

impl XmlSink for String {
    fn push_str(&mut self, text: &str) {
        Self::push_str(self, text);
    }
    fn push(&mut self, c: char) {
        Self::push(self, c);
    }
}

pub(crate) fn escape_into<S: XmlSink>(out: &mut S, text: &str, attribute: bool) {
    let plain = text
        .bytes()
        .all(|byte| (0x20..=0x7E).contains(&byte) && !matches!(byte, b'&' | b'<' | b'>' | b'"'));
    if plain {
        out.push_str(text);
        return;
    }
    for c in text.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\r' => out.push_str("&#xD;"),
            '\t' if attribute => out.push_str("&#x9;"),
            '\n' if attribute => out.push_str("&#xA;"),
            _ if is_forbidden(c) => {}
            _ => out.push(c),
        }
    }
}
pub(crate) fn write_attr<S: XmlSink>(out: &mut S, spelled_name: &str, text: &str) {
    out.push(' ');
    out.push_str(spelled_name);
    out.push_str("=\"");
    escape_into(out, text, true);
    out.push('"');
}
