//! The expression format as its `names.json` states it (DR-0074 decision
//! 1), beside the fixtures of `fixtures/expression/v1/`.

use serde_json::{Value, json};

use super::tree::{MAX_FIELD_BYTES, Of};
use super::xml::MAX_INPUT_BYTES;

const ID: &str = "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$";
const FIELD: &str = "^[A-Za-z_][A-Za-z0-9_]*$";

fn id(required: bool, holds: &str) -> Value {
    json!({ "type": "string", "pattern": ID, "required": required, "holds": holds })
}

fn field(holds: &str) -> Value {
    json!({
        "type": "string",
        "pattern": FIELD,
        "maxBytes": MAX_FIELD_BYTES,
        "required": false,
        "holds": holds,
    })
}

/// The expression format, version 1, as `names.json` states it: its root
/// and elements, each attribute with its pattern or values and whether it
/// is required, where each element may stand and what it holds, the
/// canonical form, the escapes, the characters XML forbids, what is not
/// understood, how positions count, and the input's size limit.
#[must_use]
pub fn names_json() -> Value {
    let of: Vec<&str> = Of::ALL.iter().map(|of| of.name()).collect();
    json!({
        "format": "expression",
        "version": 1,
        "root": {
            "name": "expression",
            "attributes": { "v": { "type": "string", "oneOf": ["1"], "required": true } },
            "holds": "code, or exactly one template and nothing else",
        },
        "elements": {
            "template": {
                "where": "the root, alone",
                "attributes": {},
                "holds": "literal text (the text itself, not Rhai), value, item, and code, in any order",
            },
            "code": {
                "where": "a template",
                "attributes": {},
                "holds": "code: an interpolation of the text value",
            },
            "value": {
                "where": "code, a template",
                "attributes": {
                    "doc": id(true, "a page id"),
                    "property": id(false, "a property id of the page doc names"),
                    "block": id(false, "a block id of the page doc names: a checklist, a table, an entry"),
                    "field": field("a field name of the block"),
                    "row": id(false, "a row id of the table block names"),
                    "column": id(false, "a column id of the table block names: one cell of row"),
                    "of": { "type": "string", "oneOf": of, "required": false, "holds": "the change's value of the value: old(#X), added(#X), removed(#X), edited(#X)" },
                },
                "combinations": "doc, then property, or block with at most one of field and row, and with row an optional column; of optional",
                "holds": "nothing",
            },
            "column": {
                "where": "code, right after a . for a row's field",
                "attributes": { "id": id(true, "a column id") },
                "holds": "nothing",
            },
            "user": {
                "where": "code",
                "attributes": { "id": id(true, "a user id") },
                "holds": "nothing",
            },
            "plugin": {
                "where": "code",
                "attributes": { "id": id(true, "a plugin installation id") },
                "holds": "nothing",
            },
            "item": {
                "where": "code, a template, inside a For each's actions",
                "attributes": {
                    "field": field("a checklist entry's field name: checked, label"),
                    "column": id(false, "a column id of the table row the item is"),
                    "of": { "type": "string", "oneOf": ["old"], "required": false, "holds": "the field as it was" },
                },
                "combinations": "exactly one of field and column; of optional",
                "holds": "nothing",
            },
        },
        "code": "Rhai source text and the elements value, column, user, plugin, and item, in any order",
        "text": "text is content everywhere inside the root, whitespace and line breaks included: code text is Rhai, a template's text is the text itself; Rhai's comments are text like any other",
        "listed": "no name the format lists is ever stored by a writer without its meaning, and no attribute it does not list",
        "canonical": {
            "attributes": "in the order of their names' bytes; v=\"1\" is the root's one attribute",
            "empty": "an element without children is spelled <x/>, the empty expression <expression v=\"1\"/>",
            "texts": "adjacent texts are one, and no text is empty",
            "code": "a code holding only one value or one item is spelled as that node, and an empty code is dropped",
        },
        "escapes": {
            "text": "& < > \" as &amp; &lt; &gt; &quot;, a carriage return as &#xD;",
            "attribute": "as text, and a tab as &#x9; and a line break as &#xA;",
            "read": "the five named references, and decimal and hex numeric ones with any number of leading zeros; a carriage return (with the line break after it) in text reads as a line break; attributes in either quote; whitespace around the root is not read",
            "malformed": "an XML comment, CDATA, a processing instruction, a declaration, and any other markup XML does not read are malformed",
        },
        "forbidden": {
            "characters": "U+0000-U+0008, U+000B, U+000C, U+000E-U+001F, U+FFFE, U+FFFF",
            "rule": "never stored; input holding one, raw or as a reference, is malformed; Rhai pasted or imported holding one is refused, not stripped",
        },
        "notUnderstood": {
            "newer": "a well-formed expression of another version, or one holding an element or an attribute version 1 does not list",
            "damaged": "anything else that does not fit: malformed XML, a plain string (Rhai included), an element where the format does not allow it (a template beside code, a code outside a template), or an attribute missing, extra in its combination, or wrong (an id that is no UUID in lower case, an of not listed)",
            "rule": "what is not understood is kept and spelled back as it was, never generated, and its automation is not run; nothing of it is read",
        },
        "positions": "as ProseMirror counts the field's document: the content of the root (a paragraph) or of its template starts at 1; a character of text counts its UTF-16 units; a value, a column, a user, a plugin, and an item count one each; a code counts one at each edge and its content between; positions are those of the canonical document",
        "maxInputBytes": MAX_INPUT_BYTES,
        "size": "maxInputBytes bounds the input, in UTF-8 bytes: longer input is refused before it is read",
    })
}
