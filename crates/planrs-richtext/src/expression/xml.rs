use std::collections::HashSet;

use crate::xml_layer::{
    Cursor, Malformed, decode, escape_into, is_forbidden, is_xml_whitespace, write_attr,
};

use super::tree::{
    Bad, Expression, ItemNode, Part, Piece, ValueNode, canonical_parts, canonical_pieces, id_node,
    item_attrs, item_node, listed_attrs, value_attrs, value_node,
};
pub const MAX_INPUT_BYTES: usize = 32 * 1024;
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum NotUnderstood {
    Newer,
    Damaged,
}

impl NotUnderstood {
    #[must_use]
    pub const fn wording(self) -> &'static str {
        match self {
            Self::Newer => "written by a newer version of the app",
            Self::Damaged => "damaged",
        }
    }
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ReadError {
    TooLarge,
    NotUnderstood(NotUnderstood),
}
pub fn read(input: &str) -> Result<Expression, ReadError> {
    read_counting(input).0
}
#[doc(hidden)]
pub fn read_work(input: &str) -> usize {
    read_counting(input).1
}

fn read_counting(input: &str) -> (Result<Expression, ReadError>, usize) {
    if input.len() > MAX_INPUT_BYTES {
        return (Err(ReadError::TooLarge), 0);
    }
    let mut reader = Reader {
        cursor: Cursor::new(input.trim_matches(is_xml_whitespace)),
        work: 0,
        newer: false,
        damaged: false,
    };
    let outcome = reader.run();
    let result = match outcome {
        Err(Malformed) => Err(NotUnderstood::Damaged),
        Ok(Root { version, document }) => {
            if version.as_deref().is_some_and(|version| version != "1") || reader.newer {
                Err(NotUnderstood::Newer)
            } else if version.is_none() || reader.damaged {
                Err(NotUnderstood::Damaged)
            } else {
                Ok(document)
            }
        }
    };
    (result.map_err(ReadError::NotUnderstood), reader.work)
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Kind {
    Root,
    Template,
    Code,
    Leaf,
    Skimmed,
}

struct Frame {
    tag: String,
    kind: Kind,
}
struct Root {
    version: Option<String>,
    document: Expression,
}

struct Reader<'a> {
    cursor: Cursor<'a>,
    work: usize,
    newer: bool,
    damaged: bool,
}
fn unique<'a>(
    attrs: &'a [(String, String)],
    work: &mut usize,
) -> Result<Vec<(&'a str, &'a str)>, Malformed> {
    let mut seen: HashSet<&str> = HashSet::with_capacity(attrs.len());
    let mut named: Vec<(&str, &str)> = Vec::with_capacity(attrs.len());
    for (name, value) in attrs {
        *work += name.len() + 1;
        if !seen.insert(name) {
            return Err(Malformed);
        }
        named.push((name, value));
    }
    Ok(named)
}
#[derive(Default)]
struct Built {
    code: Vec<Piece>,
    template: Option<Vec<Part>>,
    open_code: Option<Vec<Piece>>,
}

impl Reader<'_> {
    fn run(&mut self) -> Result<Root, Malformed> {
        let input = self.cursor.input;
        self.work += input.len();
        if !input.starts_with('<') || input.chars().any(is_forbidden) {
            return Err(Malformed);
        }
        self.cursor.at = 1;
        let root = self.cursor.start_tag()?;
        if root.name != "expression" {
            return Err(Malformed);
        }
        let attrs = unique(&root.attrs, &mut self.work)?;
        let mut version = None;
        for (name, value) in attrs {
            if name == "v" {
                version = Some(value.to_owned());
            } else {
                self.newer = true;
            }
        }
        let mut built = Built::default();
        if root.empty {
            return if self.cursor.rest().is_empty() {
                Ok(Root {
                    version,
                    document: Expression::default(),
                })
            } else {
                Err(Malformed)
            };
        }
        let mut frames = vec![Frame {
            tag: root.name,
            kind: Kind::Root,
        }];
        loop {
            let rest = self.cursor.rest();
            self.work += 1;
            if rest.is_empty() {
                return Err(Malformed);
            }
            if rest.starts_with("</") {
                self.cursor.at += 2;
                let name = self.cursor.name()?;
                self.cursor.skip_whitespace();
                self.cursor.expect('>')?;
                self.work += name.len();
                let frame = frames.pop().ok_or(Malformed)?;
                if frame.tag != name {
                    return Err(Malformed);
                }
                close(frame.kind, &mut built);
                if frames.is_empty() {
                    if !self.cursor.rest().is_empty() {
                        return Err(Malformed);
                    }
                    let document = match built.template {
                        Some(parts) => Expression::Template(canonical_parts(&parts)),
                        None => Expression::Code(canonical_pieces(&built.code)),
                    };
                    return Ok(Root { version, document });
                }
            } else if rest.starts_with('<') {
                let before = self.cursor.at;
                self.cursor.at += 1;
                let tag = self.cursor.start_tag()?;
                self.work += self.cursor.at - before;
                let attrs = unique(&tag.attrs, &mut self.work)?;
                let parent = frames.last().map_or(Kind::Skimmed, |frame| frame.kind);
                let kind = self.open(parent, &tag.name, &attrs, &mut built);
                if tag.empty {
                    close(kind, &mut built);
                } else {
                    frames.push(Frame {
                        tag: tag.name,
                        kind,
                    });
                }
            } else {
                let length = rest.find('<').unwrap_or(rest.len());
                let raw = rest.get(..length).unwrap_or("");
                self.cursor.at += length;
                self.work += length;
                let text = decode(raw, false)?;
                let parent = frames.last().map_or(Kind::Skimmed, |frame| frame.kind);
                self.text(parent, &text, &mut built);
            }
        }
    }
    fn open(
        &mut self,
        parent: Kind,
        name: &str,
        attrs: &[(&str, &str)],
        built: &mut Built,
    ) -> Kind {
        let Some(listed) = listed_attrs(name) else {
            self.newer = true;
            return Kind::Skimmed;
        };
        let unlisted = attrs.iter().position(|(attr, _)| !listed.contains(attr));
        self.work += unlisted.map_or(attrs.len(), |at| at + 1) * listed.len();
        if unlisted.is_some() {
            self.newer = true;
            return Kind::Skimmed;
        }
        match (parent, name) {
            (Kind::Skimmed, _) => Kind::Skimmed,
            (Kind::Root, "template") => {
                if !built.code.is_empty() || built.template.is_some() {
                    self.damaged = true;
                }
                built.template = Some(Vec::new());
                Kind::Template
            }
            (Kind::Template, "code") => {
                built.open_code = Some(Vec::new());
                Kind::Code
            }
            (Kind::Root | Kind::Code, "value" | "column" | "user" | "plugin" | "item") => {
                if parent == Kind::Root && built.template.is_some() {
                    self.damaged = true;
                }
                if let Some(piece) = self.piece(name, attrs) {
                    let code = if parent == Kind::Root {
                        &mut built.code
                    } else {
                        built.open_code.get_or_insert_with(Vec::new)
                    };
                    code.push(piece);
                }
                Kind::Leaf
            }
            (Kind::Template, "value" | "item") => {
                let part = match self.piece(name, attrs) {
                    Some(Piece::Value(value)) => Some(Part::Value(value)),
                    Some(Piece::Item(item)) => Some(Part::Item(item)),
                    _ => None,
                };
                if let (Some(part), Some(parts)) = (part, built.template.as_mut()) {
                    parts.push(part);
                }
                Kind::Leaf
            }
            _ => {
                self.damaged = true;
                Kind::Skimmed
            }
        }
    }
    fn piece(&mut self, name: &str, attrs: &[(&str, &str)]) -> Option<Piece> {
        let piece = match name {
            "value" => value_node(attrs).map(Piece::Value),
            "column" => id_node(name, attrs).map(Piece::Column),
            "user" => id_node(name, attrs).map(Piece::User),
            "plugin" => id_node(name, attrs).map(Piece::Plugin),
            "item" => item_node(attrs).map(Piece::Item),
            _ => Err(Bad::Wrong),
        };
        match piece {
            Ok(piece) => Some(piece),
            Err(Bad::Unlisted) => {
                self.newer = true;
                None
            }
            Err(Bad::Wrong) => {
                self.damaged = true;
                None
            }
        }
    }

    fn text(&mut self, parent: Kind, text: &str, built: &mut Built) {
        if text.is_empty() {
            return;
        }
        match parent {
            Kind::Root => {
                if built.template.is_some() {
                    self.damaged = true;
                } else {
                    built.code.push(Piece::Text(text.to_owned()));
                }
            }
            Kind::Template => {
                if let Some(parts) = built.template.as_mut() {
                    parts.push(Part::Text(text.to_owned()));
                }
            }
            Kind::Code => built
                .open_code
                .get_or_insert_with(Vec::new)
                .push(Piece::Text(text.to_owned())),
            Kind::Leaf => self.damaged = true,
            Kind::Skimmed => {}
        }
    }
}
fn close(kind: Kind, built: &mut Built) {
    if kind == Kind::Code
        && let Some(code) = built.open_code.take()
        && let Some(parts) = built.template.as_mut()
    {
        parts.push(Part::Code(code));
    }
}
fn write_leaf(out: &mut String, name: &str, attrs: &[(&str, &str)]) {
    out.push('<');
    out.push_str(name);
    for (attr, value) in attrs {
        write_attr(out, attr, value);
    }
    out.push_str("/>");
}

fn write_value(out: &mut String, value: &ValueNode) {
    write_leaf(out, "value", &value_attrs(value));
}

fn write_item(out: &mut String, item: &ItemNode) {
    write_leaf(out, "item", &item_attrs(item));
}

fn write_pieces(out: &mut String, pieces: &[Piece]) {
    for piece in pieces {
        match piece {
            Piece::Text(text) => escape_into(out, text, false),
            Piece::Value(value) => write_value(out, value),
            Piece::Column(id) => write_leaf(out, "column", &[("id", id)]),
            Piece::User(id) => write_leaf(out, "user", &[("id", id)]),
            Piece::Plugin(id) => write_leaf(out, "plugin", &[("id", id)]),
            Piece::Item(item) => write_item(out, item),
        }
    }
}
#[must_use]
pub fn write(expression: &Expression) -> String {
    let mut inner = String::new();
    match expression.canonical() {
        Expression::Code(pieces) => write_pieces(&mut inner, &pieces),
        Expression::Template(parts) if parts.is_empty() => inner.push_str("<template/>"),
        Expression::Template(parts) => {
            inner.push_str("<template>");
            for part in &parts {
                match part {
                    Part::Text(text) => escape_into(&mut inner, text, false),
                    Part::Value(value) => write_value(&mut inner, value),
                    Part::Item(item) => write_item(&mut inner, item),
                    Part::Code(pieces) => {
                        inner.push_str("<code>");
                        write_pieces(&mut inner, pieces);
                        inner.push_str("</code>");
                    }
                }
            }
            inner.push_str("</template>");
        }
    }
    if inner.is_empty() {
        "<expression v=\"1\"/>".to_owned()
    } else {
        format!("<expression v=\"1\">{inner}</expression>")
    }
}
