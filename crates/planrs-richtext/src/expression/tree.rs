//! The expression format's tree (DR-0074 decision 1, DR-0095): code, or one
//! template; Rhai text beside `value`, `column`, `user`, `plugin`, and `item` nodes.

use crate::xml_layer::without_forbidden;

/// The change's value a `value` reads (`of`): `old(#X)`, `added(#X)`,
/// `removed(#X)`, `edited(#X)`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum Of {
    Old,
    Added,
    Removed,
    Edited,
}

impl Of {
    /// Every value of `of`, in the order `names.json` lists them.
    pub const ALL: [Self; 4] = [Self::Old, Self::Added, Self::Removed, Self::Edited];

    /// The name `of` holds, which is also the Rhai function generated
    /// around the value.
    #[must_use]
    pub const fn name(self) -> &'static str {
        match self {
            Self::Old => "old",
            Self::Added => "added",
            Self::Removed => "removed",
            Self::Edited => "edited",
        }
    }

    /// The value of `of` a name holds.
    #[must_use]
    pub fn named(name: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|of| of.name() == name)
    }
}

/// Where in its page a `value`'s value is: a property, a block, a block's
/// field, a table's row, or one cell.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum ValueAt {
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

/// A `value`: a value of a page by its ids (DR-0070's chip), and the
/// change's value of it.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct ValueNode {
    /// The page's id.
    pub doc: String,
    pub at: ValueAt,
    pub of: Option<Of>,
}

/// Which field of a For each's item an `item` is.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum ItemField {
    /// A checklist entry's field, by its name (`checked`, `label`).
    Field(String),
    /// A table row's column, by the column's id.
    Column(String),
}

/// An `item`: a field of a For each's item, as it is or as it was
/// (`of="old"`).
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct ItemNode {
    pub field: ItemField,
    pub old: bool,
}

/// What code holds: Rhai text, and nodes.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum Piece {
    /// Rhai source text.
    Text(String),
    Value(ValueNode),
    /// A row's field, right after a `.`: the column's id.
    Column(String),
    /// A user, by their id.
    User(String),
    /// A plugin installation, by its immutable UUID (DR-0095).
    Plugin(String),
    Item(ItemNode),
}

/// What a `template` holds: literal text, values, items, and code.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum Part {
    /// The text itself, not Rhai.
    Text(String),
    Value(ValueNode),
    Item(ItemNode),
    /// An interpolation of code.
    Code(Vec<Piece>),
}

/// An expression document: code, or one template (a text value typed as
/// text).
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum Expression {
    Code(Vec<Piece>),
    Template(Vec<Part>),
}

impl Default for Expression {
    /// The empty expression, `<expression v="1"/>`.
    fn default() -> Self {
        Self::Code(Vec::new())
    }
}

/// Appends `text` to a run of pieces or parts, joined to a text before it.
fn push_text<T>(
    out: &mut Vec<T>,
    text: &str,
    as_text: fn(&mut T) -> Option<&mut String>,
    make: fn(String) -> T,
) {
    let text = without_forbidden(text);
    if text.is_empty() {
        return;
    }
    if let Some(last) = out.last_mut().and_then(as_text) {
        last.push_str(&text);
    } else {
        out.push(make(text));
    }
}

fn piece_text(piece: &mut Piece) -> Option<&mut String> {
    match piece {
        Piece::Text(text) => Some(text),
        _ => None,
    }
}

fn part_text(part: &mut Part) -> Option<&mut String> {
    match part {
        Part::Text(text) => Some(text),
        _ => None,
    }
}

/// Code in its canonical form: adjacent texts one, no empty text, no
/// character XML forbids.
pub(crate) fn canonical_pieces(pieces: &[Piece]) -> Vec<Piece> {
    let mut out = Vec::with_capacity(pieces.len());
    for piece in pieces {
        match piece {
            Piece::Text(text) => push_text(&mut out, text, piece_text, Piece::Text),
            node => out.push(node.clone()),
        }
    }
    out
}

/// The code texts that are the character they give, each as the escape
/// generation writes for that character of a template's text (DR-0074,
/// "Settled with package E1"): a `code` holding exactly one of them gives
/// the same Rhai as the character, so its canonical form is the character
/// (as a `code` holding one `value` is the `value`).
const CHARACTER_CODES: [(&str, &str); 3] =
    [("\"\\\\\"", "\\"), ("\"\\r\"", "\r"), ("\"\\n\"", "\n")];

/// The character a `code` of these pieces is, when it holds exactly one of
/// [`CHARACTER_CODES`].
fn character_code(pieces: &[Piece]) -> Option<&'static str> {
    match pieces {
        [Piece::Text(text)] => CHARACTER_CODES
            .iter()
            .find_map(|(code, character)| (text == code).then_some(*character)),
        _ => None,
    }
}

/// A template's parts in their canonical form: as code's, and a `code`
/// holding one `value` or one `item` that node, one holding exactly the
/// escape of a character that character, an empty `code` none.
pub(crate) fn canonical_parts(parts: &[Part]) -> Vec<Part> {
    let mut out = Vec::with_capacity(parts.len());
    for part in parts {
        match part {
            Part::Text(text) => push_text(&mut out, text, part_text, Part::Text),
            Part::Code(pieces) => {
                let pieces = canonical_pieces(pieces);
                if let Some(character) = character_code(&pieces) {
                    push_text(&mut out, character, part_text, Part::Text);
                    continue;
                }
                match pieces.as_slice() {
                    [] => {}
                    [Piece::Value(value)] => out.push(Part::Value(value.clone())),
                    [Piece::Item(item)] => out.push(Part::Item(item.clone())),
                    _ => out.push(Part::Code(pieces)),
                }
            }
            node => out.push(node.clone()),
        }
    }
    out
}

impl Expression {
    /// The document in its canonical form (DR-0074 decision 2): adjacent
    /// texts merged, no empty text and no character XML forbids, a `code`
    /// holding only one `value` or one `item` that node, one holding
    /// exactly `"\\"`, `"\r"`, or `"\n"` the character it gives, and an
    /// empty `code` dropped. Positions are counted on it.
    #[must_use]
    pub fn canonical(&self) -> Self {
        match self {
            Self::Code(pieces) => Self::Code(canonical_pieces(pieces)),
            Self::Template(parts) => Self::Template(canonical_parts(parts)),
        }
    }

    /// Whether the document is in its canonical form.
    #[must_use]
    pub fn is_canonical(&self) -> bool {
        let texts_clean = |text: &str| !text.is_empty() && !text.chars().any(is_forbidden);
        let pieces_canonical = |pieces: &[Piece]| {
            pieces.iter().all(|piece| match piece {
                Piece::Text(text) => texts_clean(text),
                _ => true,
            }) && pieces
                .windows(2)
                .all(|pair| !matches!(pair, [Piece::Text(_), Piece::Text(_)]))
        };
        match self {
            Self::Code(pieces) => pieces_canonical(pieces),
            Self::Template(parts) => {
                parts.iter().all(|part| match part {
                    Part::Text(text) => texts_clean(text),
                    Part::Code(pieces) => {
                        pieces_canonical(pieces)
                            && !matches!(pieces.as_slice(), [] | [Piece::Value(_) | Piece::Item(_)])
                            && character_code(pieces).is_none()
                    }
                    _ => true,
                }) && parts
                    .windows(2)
                    .all(|pair| !matches!(pair, [Part::Text(_), Part::Text(_)]))
            }
        }
    }

    /// The bytes of text the document holds, code text and a template's
    /// text, in UTF-8 (DR-0074 decision 5); a node counts none.
    #[must_use]
    pub fn text_bytes(&self) -> usize {
        let pieces = |pieces: &[Piece]| -> usize {
            pieces
                .iter()
                .map(|piece| match piece {
                    Piece::Text(text) => text.len(),
                    _ => 0,
                })
                .sum()
        };
        match self {
            Self::Code(code) => pieces(code),
            Self::Template(parts) => parts
                .iter()
                .map(|part| match part {
                    Part::Text(text) => text.len(),
                    Part::Code(code) => pieces(code),
                    _ => 0,
                })
                .sum(),
        }
    }

    /// The nodes the document holds (DR-0074 decision 5, DR-0095): each `value`,
    /// `column`, `user`, `plugin`, `item`, and `code`.
    #[must_use]
    pub fn nodes(&self) -> usize {
        let pieces = |pieces: &[Piece]| {
            pieces
                .iter()
                .filter(|piece| !matches!(piece, Piece::Text(_)))
                .count()
        };
        match self {
            Self::Code(code) => pieces(code),
            Self::Template(parts) => parts
                .iter()
                .map(|part| match part {
                    Part::Text(_) => 0,
                    Part::Code(code) => 1 + pieces(code),
                    _ => 1,
                })
                .sum(),
        }
    }
}

/// Why a node's attributes are not version 1's.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Bad {
    /// An attribute the format does not list: written by a newer app.
    Unlisted,
    /// Missing, extra in its combination, or wrong: damaged.
    Wrong,
}

/// Whether `text` is a UUID in lower case with its hyphens, as the
/// documents hold ids.
#[must_use]
pub fn is_id(text: &str) -> bool {
    text.len() == 36
        && text.bytes().enumerate().all(|(index, byte)| match index {
            8 | 13 | 18 | 23 => byte == b'-',
            _ => matches!(byte, b'0'..=b'9' | b'a'..=b'f'),
        })
}

/// Whether XML 1.0 forbids `c` in a document (DR-0068 (b)): such a
/// character is never stored, and Rhai holding one is refused on import
/// (DR-0074 decision 6).
#[must_use]
pub fn is_forbidden(c: char) -> bool {
    crate::xml_layer::is_forbidden(c)
}

/// The longest `field` name, in bytes.
pub const MAX_FIELD_BYTES: usize = 64;

/// Whether `text` is a field's name: `[A-Za-z_][A-Za-z0-9_]*`, at most
/// [`MAX_FIELD_BYTES`] bytes.
#[must_use]
pub fn is_field_name(text: &str) -> bool {
    let bytes = text.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= MAX_FIELD_BYTES
        && (bytes[0].is_ascii_alphabetic() || bytes[0] == b'_')
        && bytes
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || *b == b'_')
}

/// The attributes each element lists, in the order of their names'
/// bytes; none for an element the format does not list.
pub(crate) fn listed_attrs(element: &str) -> Option<&'static [&'static str]> {
    Some(match element {
        "expression" => &["v"],
        "template" | "code" => &[],
        "value" => &["block", "column", "doc", "field", "of", "property", "row"],
        "column" | "user" | "plugin" => &["id"],
        "item" => &["column", "field", "of"],
        _ => return None,
    })
}

/// An attribute by name, among `attrs` (each name once).
fn get<'a>(attrs: &[(&str, &'a str)], name: &str) -> Option<&'a str> {
    attrs
        .iter()
        .find_map(|(key, value)| (*key == name).then_some(*value))
}

/// Whether every attribute of `attrs` is one `element` lists.
fn all_listed(element: &str, attrs: &[(&str, &str)]) -> bool {
    listed_attrs(element).is_some_and(|listed| attrs.iter().all(|(key, _)| listed.contains(key)))
}

fn id(value: Option<&str>) -> Result<Option<String>, Bad> {
    match value {
        None => Ok(None),
        Some(text) if is_id(text) => Ok(Some(text.to_owned())),
        Some(_) => Err(Bad::Wrong),
    }
}

/// A `value` of its attributes (each name once).
pub(crate) fn value_node(attrs: &[(&str, &str)]) -> Result<ValueNode, Bad> {
    if !all_listed("value", attrs) {
        return Err(Bad::Unlisted);
    }
    let doc = id(get(attrs, "doc"))?.ok_or(Bad::Wrong)?;
    let property = id(get(attrs, "property"))?;
    let block = id(get(attrs, "block"))?;
    let row = id(get(attrs, "row"))?;
    let column = id(get(attrs, "column"))?;
    let field = match get(attrs, "field") {
        None => None,
        Some(name) if is_field_name(name) => Some(name.to_owned()),
        Some(_) => return Err(Bad::Wrong),
    };
    let of = match get(attrs, "of") {
        None => None,
        Some(name) => Some(Of::named(name).ok_or(Bad::Wrong)?),
    };
    let at = match (property, block, field, row, column) {
        (Some(property), None, None, None, None) => ValueAt::Property { property },
        (None, Some(block), None, None, None) => ValueAt::Block { block },
        (None, Some(block), Some(field), None, None) => ValueAt::Field { block, field },
        (None, Some(block), None, Some(row), None) => ValueAt::Row { block, row },
        (None, Some(block), None, Some(row), Some(column)) => ValueAt::Cell { block, row, column },
        _ => return Err(Bad::Wrong),
    };
    Ok(ValueNode { doc, at, of })
}

/// A `column`'s, `user`'s, or `plugin`'s id, of its attributes.
pub(crate) fn id_node(element: &str, attrs: &[(&str, &str)]) -> Result<String, Bad> {
    if !all_listed(element, attrs) {
        return Err(Bad::Unlisted);
    }
    id(get(attrs, "id"))?.ok_or(Bad::Wrong)
}

/// An `item` of its attributes.
pub(crate) fn item_node(attrs: &[(&str, &str)]) -> Result<ItemNode, Bad> {
    if !all_listed("item", attrs) {
        return Err(Bad::Unlisted);
    }
    let field = match (get(attrs, "field"), id(get(attrs, "column"))?) {
        (Some(name), None) if is_field_name(name) => ItemField::Field(name.to_owned()),
        (None, Some(column)) => ItemField::Column(column),
        _ => return Err(Bad::Wrong),
    };
    let old = match get(attrs, "of") {
        None => false,
        Some("old") => true,
        Some(_) => return Err(Bad::Wrong),
    };
    Ok(ItemNode { field, old })
}

/// A `value`'s attributes, in the order of their names' bytes.
#[must_use]
pub fn value_attrs(value: &ValueNode) -> Vec<(&'static str, &str)> {
    let mut attrs: Vec<(&'static str, &str)> = Vec::with_capacity(5);
    match &value.at {
        ValueAt::Property { property } => attrs.push(("property", property)),
        ValueAt::Block { block } => attrs.push(("block", block)),
        ValueAt::Field { block, field } => {
            attrs.push(("block", block));
            attrs.push(("field", field));
        }
        ValueAt::Row { block, row } => {
            attrs.push(("block", block));
            attrs.push(("row", row));
        }
        ValueAt::Cell { block, row, column } => {
            attrs.push(("block", block));
            attrs.push(("column", column));
            attrs.push(("row", row));
        }
    }
    attrs.push(("doc", &value.doc));
    if let Some(of) = value.of {
        attrs.push(("of", of.name()));
    }
    attrs.sort_unstable_by_key(|(name, _)| *name);
    attrs
}

/// An `item`'s attributes, in the order of their names' bytes.
#[must_use]
pub fn item_attrs(item: &ItemNode) -> Vec<(&'static str, &str)> {
    let mut attrs: Vec<(&'static str, &str)> = Vec::with_capacity(2);
    match &item.field {
        ItemField::Column(column) => attrs.push(("column", column)),
        ItemField::Field(field) => attrs.push(("field", field)),
    }
    if item.old {
        attrs.push(("of", "old"));
    }
    attrs
}
