use std::collections::{HashMap, HashSet};
use std::ops::Range;

use planrs_richtext::expression::{
    Expression, ItemField, ItemNode, MAX_INPUT_BYTES, Of, Part, Piece, ValueAt, ValueNode,
    is_field_name, is_forbidden,
};

use super::super::scan::{Address, At, Edge, Name, What, charge, scan_with_names, template_edges};
use super::super::tokens::Chars;
use super::is_item_name;
fn value_node(address: &Address, of: Option<Of>) -> Option<ValueNode> {
    let at = match &address.at {
        At::Property { property } => ValueAt::Property {
            property: property.clone(),
        },
        At::Block { block } => ValueAt::Block {
            block: block.clone(),
        },
        At::Field { block, field } => {
            if !is_field_name(field) {
                return None;
            }
            ValueAt::Field {
                block: block.clone(),
                field: field.clone(),
            }
        }
        At::Row { block, row } => ValueAt::Row {
            block: block.clone(),
            row: row.clone(),
        },
        At::Cell { block, row, column } => ValueAt::Cell {
            block: block.clone(),
            row: row.clone(),
            column: column.clone(),
        },
    };
    Some(ValueNode {
        doc: address.document.clone(),
        at,
        of,
    })
}
fn change(what: &What) -> Option<Of> {
    match what {
        What::Old { .. } => Some(Of::Old),
        What::Added { .. } => Some(Of::Added),
        What::Removed { .. } => Some(Of::Removed),
        What::Edited { .. } => Some(Of::Edited),
        _ => None,
    }
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Forbidden {
    pub character: char,
    pub at: usize,
}

impl Forbidden {
    #[must_use]
    pub fn message(self) -> String {
        format!(
            "the text holds a character an expression cannot hold (U+{:04X}): nothing was pasted",
            u32::from(self.character)
        )
    }
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ImportError {
    TooLarge,
    ItemName,
    Forbidden(Forbidden),
}

impl ImportError {
    #[must_use]
    pub fn message(self) -> String {
        match self {
            Self::TooLarge => format!(
                "the text is longer than an expression can hold ({MAX_IMPORT_BYTES} bytes): \
                 nothing was pasted"
            ),
            Self::ItemName => "the For each's item has no name an expression can read".to_owned(),
            Self::Forbidden(forbidden) => forbidden.message(),
        }
    }
}
pub const MAX_IMPORT_BYTES: usize = MAX_INPUT_BYTES;
fn refuse(text: &str, item: Option<&str>) -> Result<(), ImportError> {
    if text.len() > MAX_IMPORT_BYTES {
        return Err(ImportError::TooLarge);
    }
    if item.is_some_and(|name| !is_item_name(name)) {
        return Err(ImportError::ItemName);
    }
    let mut at = 0;
    for c in text.chars() {
        if is_forbidden(c) {
            return Err(ImportError::Forbidden(Forbidden { character: c, at }));
        }
        at += c.len_utf16();
    }
    Ok(())
}
const USER_CALL: usize = 44;
fn lift(rhai: &str, item: Option<&str>) -> Vec<Piece> {
    let (found, names, _) = scan_with_names(rhai);
    let mut lifts: Vec<(Range<usize>, Piece)> = Vec::new();
    let mut taken: HashSet<usize> = HashSet::new();
    if let Some(item) = item {
        charge(2 * names.len() + found.len() + names.len() * item.len());
        let by_start: HashMap<usize, &Name> =
            names.iter().map(|name| (name.bytes.start, name)).collect();
        let columns: HashMap<usize, (usize, &str)> = found
            .iter()
            .filter_map(|each| match &each.what {
                What::Column { column } => {
                    Some((each.bytes.start, (each.bytes.end, column.as_str())))
                }
                _ => None,
            })
            .collect();
        for name in names
            .iter()
            .filter(|name| !name.after_dot && rhai.get(name.bytes.clone()) == Some(item))
        {
            if rhai.as_bytes().get(name.bytes.end) != Some(&b'.') {
                continue;
            }
            let after = name.bytes.end + 1;
            let (field, end) = if let Some(next) = by_start.get(&after).filter(|next| {
                next.after_dot && matches!(rhai.get(next.bytes.clone()), Some("checked" | "label"))
            }) {
                let field = rhai.get(next.bytes.clone()).unwrap_or_default().to_owned();
                (ItemField::Field(field), next.bytes.end)
            } else if let Some((end, column)) = columns.get(&after) {
                (ItemField::Column((*column).to_owned()), *end)
            } else {
                continue;
            };
            let old_start = name.bytes.start.checked_sub(4);
            let old = old_start.is_some_and(|start| {
                rhai.get(start..name.bytes.start) == Some("old(")
                    && by_start
                        .get(&start)
                        .is_some_and(|call| !call.after_dot && call.bytes.end == start + 3)
                    && rhai.as_bytes().get(end) == Some(&b')')
            });
            if matches!(field, ItemField::Column(_)) {
                taken.insert(after);
            }
            let range = match old_start {
                Some(start) if old => start..end + 1,
                _ => name.bytes.start..end,
            };
            lifts.push((range, Piece::Item(ItemNode { field, old })));
        }
    }
    let mut index = 0;
    while let Some(each) = found.get(index) {
        if each.what.is_change_chip()
            && let Some(chip) = found.get(index + 1)
            && let What::Value(address) = &chip.what
            && chip.bytes.start == each.bytes.end
        {
            if let Some(value) = value_node(address, change(&each.what)) {
                lifts.push((each.bytes.start..chip.bytes.end + 1, Piece::Value(value)));
            }
            index += 2;
            continue;
        }
        match &each.what {
            What::Value(address) => {
                if let Some(value) = value_node(address, None) {
                    lifts.push((each.bytes.clone(), Piece::Value(value)));
                }
            }
            What::Column { column } if !taken.contains(&each.bytes.start) => {
                lifts.push((each.bytes.clone(), Piece::Column(column.clone())));
            }
            What::Plugin { plugin } => {
                lifts.push((each.bytes.clone(), Piece::Plugin(plugin.clone())));
            }
            What::User { user: Some(id) } => {
                let start = each.bytes.start;
                lifts.push((start..start + USER_CALL, Piece::User(id.clone())));
            }
            _ => {}
        }
        index += 1;
    }
    charge(found.len() + lifts.len() * lifts.len().bit_width() as usize);
    charge(rhai.len());
    lifts.sort_by_key(|(range, _)| range.start);
    let mut pieces = Vec::with_capacity(2 * lifts.len() + 1);
    let mut last = 0;
    for (range, piece) in lifts {
        if range.start < last {
            continue;
        }
        if range.start > last {
            pieces.push(Piece::Text(
                rhai.get(last..range.start).unwrap_or_default().to_owned(),
            ));
        }
        pieces.push(piece);
        last = range.end;
    }
    if last < rhai.len() {
        pieces.push(Piece::Text(rhai.get(last..).unwrap_or_default().to_owned()));
    }
    pieces
}
pub fn import(rhai: &str, item: Option<&str>) -> Result<Expression, ImportError> {
    refuse(rhai, item)?;
    Ok(Expression::Code(lift(rhai, item)).canonical())
}
pub fn import_template(rhai: &str, item: Option<&str>) -> Result<Option<Expression>, ImportError> {
    refuse(rhai, item)?;
    let text = rhai.trim();
    Ok(if text.starts_with('"') {
        string_template(text)
    } else if text.starts_with('`') {
        backtick_template(text, item)
    } else {
        None
    })
}
fn string_template(text: &str) -> Option<Expression> {
    let mut out = String::new();
    let mut chars = text.chars().skip(1);
    loop {
        match chars.next()? {
            '"' => break,
            '\\' => out.push(match chars.next()? {
                '\\' => '\\',
                '"' => '"',
                'n' => '\n',
                'r' => '\r',
                't' => '\t',
                _ => return None,
            }),
            '\n' => return None,
            c => out.push(c),
        }
    }
    if chars.next().is_some() {
        return None;
    }
    Some(Expression::Template(vec![Part::Text(out)]).canonical())
}
fn template_text(chars: &[char], at_start: bool, out: &mut String) {
    let mut index = 0;
    if at_start {
        match chars {
            ['\r', '\n', ..] => index = 2,
            ['\r' | '\n', ..] => index = 1,
            _ => {}
        }
    }
    while let Some(&c) = chars.get(index) {
        let next = chars.get(index + 1).copied();
        match (c, next) {
            ('`', Some('`')) => {
                out.push('`');
                index += 2;
            }
            ('\\', Some('$')) if chars.get(index + 2) == Some(&'{') => {
                out.push_str("${");
                index += 3;
            }
            ('\r', Some('\n')) => index += 1,
            (c, _) => {
                out.push(c);
                index += 1;
            }
        }
    }
}
fn backtick_template(text: &str, item: Option<&str>) -> Option<Expression> {
    let chars = Chars::new(text);
    let (edges, closed) = template_edges(&chars);
    let last = chars.chars.len().checked_sub(1)?;
    if !closed || last == 0 {
        return None;
    }
    let mut parts: Vec<Part> = Vec::new();
    let mut literal = String::new();
    let mut at = 1;
    let mut code = None;
    let mut ended = false;
    for (edge, index, depth) in edges {
        match (edge, depth) {
            (_, 2) if ended => return None,
            (Edge::End, 2) => {
                if index != last {
                    return None;
                }
                template_text(chars.chars.get(at..index)?, at == 1, &mut literal);
                ended = true;
            }
            (Edge::Code, 3) => {
                template_text(chars.chars.get(at..index)?, at == 1, &mut literal);
                code = Some(index + 2);
            }
            (Edge::Text, 3) => {
                let start = code.take()?;
                let inner: String = chars.chars.get(start..index)?.iter().collect();
                at = index + 1;
                match inner.as_str() {
                    "\"\\\\\"" => literal.push('\\'),
                    "\"\\r\"" => literal.push('\r'),
                    "\"\\n\"" => literal.push('\n'),
                    "" => return None,
                    _ => {
                        if !literal.is_empty() {
                            parts.push(Part::Text(std::mem::take(&mut literal)));
                        }
                        let pieces = Expression::Code(lift(&inner, item)).canonical();
                        let Expression::Code(pieces) = pieces else {
                            return None;
                        };
                        parts.push(match pieces.as_slice() {
                            [Piece::Value(value)] => Part::Value(value.clone()),
                            [Piece::Item(node)] => Part::Item(node.clone()),
                            _ => Part::Code(pieces),
                        });
                    }
                }
            }
            _ => {}
        }
    }
    if !ended {
        return None;
    }
    if !literal.is_empty() {
        parts.push(Part::Text(literal));
    }
    Some(Expression::Template(parts).canonical())
}
