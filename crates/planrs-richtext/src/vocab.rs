//! The vocabulary of the format, version 1 (DR-0068 (a)): every element,
//! its attributes with their types and defaults, and every mark.

use serde_json::{Map, Value, json};

/// The marks, in the order they nest in the XML text form, outermost first.
pub const MARK_ORDER: [&str; 7] = ["link", "color", "b", "i", "u", "s", "code"];

/// The largest integer a number attribute may hold: the largest integer a
/// JavaScript number holds exactly.
const MAX_SAFE_INTEGER: i64 = 9_007_199_254_740_991;

/// What an attribute holds.
#[derive(Clone, Copy, Debug)]
pub(crate) enum Kind {
    /// An integer in a range, stored as a number.
    Integer { min: i64, max: i64 },
    /// Any string.
    Text,
    /// A string that is not empty: an id.
    Id,
    /// One of a few strings.
    OneOf(&'static [&'static str]),
}

/// An attribute's default, when it has one; such an attribute is always
/// stored.
#[derive(Clone, Copy, Debug)]
pub(crate) enum Fallback {
    Integer(i64),
    Text(&'static str),
}

impl Fallback {
    pub(crate) fn value(self) -> Value {
        match self {
            Self::Integer(number) => Value::from(number),
            Self::Text(text) => Value::from(text),
        }
    }
}

/// One attribute of an element.
#[derive(Clone, Copy, Debug)]
pub(crate) struct Attr {
    pub(crate) name: &'static str,
    pub(crate) kind: Kind,
    /// Must be stored, and has no default.
    pub(crate) required: bool,
    pub(crate) default: Option<Fallback>,
    /// What the value names, as `names.json` states it; empty when its
    /// type says it all.
    pub(crate) holds: &'static str,
}

impl Attr {
    /// The attribute, stating what its value names.
    const fn holding(self, holds: &'static str) -> Self {
        Self { holds, ..self }
    }
}

/// What an element holds.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Holds {
    /// Text with marks, `br`, `mention`, and `ref`.
    Inline,
    /// Text without marks.
    Text,
    /// Blocks.
    Blocks,
    /// `li`.
    Items,
    /// A `p`, then blocks.
    Item,
    /// Nothing.
    Nothing,
    /// Exactly one `doc`.
    Doc,
}

/// What an element is, as `names.json` states it (`kind`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Role {
    /// A block of a rich-text value: `p`, `h`, `ul`, `ol`, `quote`, `pre`,
    /// `hr`.
    Block,
    /// `li`: held only by `ul` and `ol`.
    ListItem,
    /// An inline node between characters: `br`.
    Inline,
    /// An inline node that shows a label and holds nothing: `mention`,
    /// `ref`.
    Atom,
    /// The document's grammar around rich text: `section`, `widget`,
    /// `label`, `doc`.
    Container,
}

impl Role {
    fn name(self) -> &'static str {
        match self {
            Self::Block => "block",
            Self::ListItem => "list-item",
            Self::Inline => "inline",
            Self::Atom => "atom",
            Self::Container => "container",
        }
    }
}

/// One element of the vocabulary.
#[derive(Clone, Copy, Debug)]
pub(crate) struct Spec {
    pub(crate) name: &'static str,
    pub(crate) attrs: &'static [Attr],
    pub(crate) holds: Holds,
    pub(crate) role: Role,
}

const fn optional(name: &'static str, kind: Kind) -> Attr {
    Attr {
        name,
        kind,
        required: false,
        default: None,
        holds: "",
    }
}

const fn required(name: &'static str, kind: Kind) -> Attr {
    Attr {
        name,
        kind,
        required: true,
        default: None,
        holds: "",
    }
}

const fn stored(name: &'static str, kind: Kind, default: Fallback) -> Attr {
    Attr {
        name,
        kind,
        required: false,
        default: Some(default),
        holds: "",
    }
}

/// How many segments a `ref`'s `path` may have: the depth a value may
/// have (DR-0068 (e), (l)). A longer one names no value.
pub const MAX_PATH_SEGMENTS: usize = 32;

/// What a `ref`'s `path` holds, as `names.json` states it.
const PATH: &str = concat!(
    "a JSON Pointer (RFC 6901) of dictionary keys below the property: ",
    "each /-led segment is one key, ~1 read as / and ~0 as ~; ",
    "empty or absent names the whole value; read only beside property; ",
    "one that is non-empty without a leading /, holds a ~ followed by anything but 0 or 1, ",
    "or has more than 32 segments names no value, and the reference reads as missing",
);

const ALIGN: Attr = optional("align", Kind::OneOf(&["center", "right"]));

/// Every element of the format.
pub(crate) const ELEMENTS: &[Spec] = &[
    Spec {
        name: "p",
        attrs: &[ALIGN],
        holds: Holds::Inline,
        role: Role::Block,
    },
    Spec {
        name: "h",
        attrs: &[
            ALIGN,
            stored(
                "level",
                Kind::Integer { min: 1, max: 6 },
                Fallback::Integer(1),
            ),
        ],
        holds: Holds::Inline,
        role: Role::Block,
    },
    Spec {
        name: "ul",
        attrs: &[],
        holds: Holds::Items,
        role: Role::Block,
    },
    Spec {
        name: "ol",
        attrs: &[
            stored(
                "start",
                Kind::Integer {
                    min: 0,
                    max: MAX_SAFE_INTEGER,
                },
                Fallback::Integer(1),
            ),
            optional("type", Kind::OneOf(&["a", "A", "i", "I"])),
        ],
        holds: Holds::Items,
        role: Role::Block,
    },
    Spec {
        name: "li",
        attrs: &[],
        holds: Holds::Item,
        role: Role::ListItem,
    },
    Spec {
        name: "quote",
        attrs: &[],
        holds: Holds::Blocks,
        role: Role::Block,
    },
    Spec {
        name: "pre",
        attrs: &[optional("lang", Kind::Text)],
        holds: Holds::Text,
        role: Role::Block,
    },
    Spec {
        name: "hr",
        attrs: &[],
        holds: Holds::Nothing,
        role: Role::Block,
    },
    Spec {
        name: "br",
        attrs: &[],
        holds: Holds::Nothing,
        role: Role::Inline,
    },
    Spec {
        name: "mention",
        attrs: &[
            required("user", Kind::Id).holding("a member id"),
            stored("label", Kind::Text, Fallback::Text("")),
        ],
        holds: Holds::Nothing,
        role: Role::Atom,
    },
    Spec {
        name: "ref",
        attrs: &[
            required("doc", Kind::Id).holding("a page id"),
            optional("section", Kind::Text).holding("a block id of the page doc names"),
            optional("property", Kind::Text).holding(
                "a property id of the page doc names (DR-0068 (l)), never a property's name",
            ),
            optional("path", Kind::Text).holding(PATH),
            stored("label", Kind::Text, Fallback::Text("")),
        ],
        holds: Holds::Nothing,
        role: Role::Atom,
    },
    Spec {
        name: "section",
        attrs: &[
            required("id", Kind::Id),
            stored(
                "kind",
                Kind::OneOf(&["text", "heading"]),
                Fallback::Text("text"),
            ),
        ],
        holds: Holds::Blocks,
        role: Role::Container,
    },
    Spec {
        name: "widget",
        attrs: &[
            required("id", Kind::Id),
            stored("kind", Kind::Text, Fallback::Text("checklist")),
        ],
        holds: Holds::Nothing,
        role: Role::Container,
    },
    Spec {
        name: "label",
        attrs: &[required("id", Kind::Id)],
        holds: Holds::Doc,
        role: Role::Container,
    },
    Spec {
        name: "doc",
        attrs: &[],
        holds: Holds::Blocks,
        role: Role::Container,
    },
];

/// The element of the vocabulary with this name.
pub(crate) fn spec(name: &str) -> Option<&'static Spec> {
    ELEMENTS.iter().find(|spec| spec.name == name)
}

/// A block of a rich-text value: `p`, `h`, `ul`, `ol`, `li`, `quote`,
/// `pre`, `hr`.
pub(crate) fn is_block(name: &str) -> bool {
    spec(name).is_some_and(|spec| matches!(spec.role, Role::Block | Role::ListItem))
}

/// An inline element, of kind inline or atom: `br`, `mention`, `ref`.
pub(crate) fn is_inline(name: &str) -> bool {
    spec(name).is_some_and(|spec| matches!(spec.role, Role::Inline | Role::Atom))
}

/// An element of kind inline (a line break, `br`): the one element marks
/// stay open across.
pub(crate) fn is_line_break(name: &str) -> bool {
    spec(name).is_some_and(|spec| spec.role == Role::Inline)
}

/// An element of a value that is neither a block nor inline: a name the
/// format does not list, or a container's (`section`, `doc`, …) out of its
/// place. The readers and both diffs treat it alike, as an unknown block,
/// and a diff never removes it (FR-COLLAB-050).
pub(crate) fn is_unknown_block(name: &str) -> bool {
    !is_block(name) && !is_inline(name)
}

/// A mark of the vocabulary.
pub(crate) fn is_mark(key: &str) -> bool {
    MARK_ORDER.contains(&key)
}

/// The mark a stored key reads as: the key itself when the format lists
/// it, and `<mark>` for `<mark>--<suffix>` (what the editor binding writes
/// for overlapping marks).
pub(crate) fn mark_base(key: &str) -> Option<&'static str> {
    let base = key.split_once("--").map_or(key, |(base, _)| base);
    MARK_ORDER.iter().copied().find(|mark| *mark == base)
}

/// An integer, from a number that holds one.
pub(crate) fn as_integer(value: &Value) -> Option<i64> {
    let number = value.as_number()?;
    if let Some(integer) = number.as_i64() {
        return Some(integer);
    }
    let float = number.as_f64()?;
    let bound = 9.007_199_254_740_991e15;
    if float.fract() == 0.0 && float.abs() <= bound {
        // In range and whole: the conversion is exact.
        #[allow(clippy::cast_possible_truncation)]
        return Some(float as i64);
    }
    None
}

/// An optional attribute holding `""`: the same as no value.
pub(crate) fn is_absent(attr: &Attr, value: &Value) -> bool {
    !attr.required && attr.default.is_none() && value.as_str() == Some("")
}

/// Whether a stored value is the canonical form of an attribute's type: an
/// integer stored as one (not as `2.0`), a string without a character XML
/// forbids, and no optional `""`.
pub(crate) fn is_canonical_value(attr: &Attr, value: &Value) -> bool {
    let integer = !matches!(attr.kind, Kind::Integer { .. }) || value.is_i64() || value.is_u64();
    let clean = value
        .as_str()
        .is_none_or(|text| !text.chars().any(crate::xml::is_forbidden));
    fits(attr.kind, value) && integer && clean && !is_absent(attr, value)
}

/// Whether a stored value fits an attribute's type.
pub(crate) fn fits(kind: Kind, value: &Value) -> bool {
    match kind {
        Kind::Integer { min, max } => {
            as_integer(value).is_some_and(|integer| (min..=max).contains(&integer))
        }
        Kind::Text => value.is_string(),
        Kind::Id => value.as_str().is_some_and(|text| !text.is_empty()),
        Kind::OneOf(options) => value.as_str().is_some_and(|text| options.contains(&text)),
    }
}

/// Whether an attribute is stored as a number.
pub(crate) fn is_number(name: &str, attr: &str) -> bool {
    spec(name).is_some_and(|spec| {
        spec.attrs
            .iter()
            .any(|spec| spec.name == attr && matches!(spec.kind, Kind::Integer { .. }))
    })
}

/// Whether a string is a colour `#rrggbb`.
pub(crate) fn is_color(text: &str) -> bool {
    let bytes = text.as_bytes();
    bytes.len() == 7 && bytes[0] == b'#' && bytes[1..].iter().all(u8::is_ascii_hexdigit)
}

/// What a stored mark value reads as, for a mark of the vocabulary: its
/// complete value, or nothing when the value has the wrong type (a `link`
/// without a string `href`, a `color` that is not `#rrggbb`, a value that
/// is not an object).
pub(crate) fn read_mark(mark: &str, value: &Value) -> Option<Value> {
    let object = value.as_object()?;
    match mark {
        "link" => {
            let href = crate::xml::without_forbidden(object.get("href")?.as_str()?);
            let title = object
                .get("title")
                .and_then(Value::as_str)
                .map(crate::xml::without_forbidden)
                .filter(|title| !title.is_empty())
                .map_or(Value::Null, Value::from);
            Some(json!({ "href": href, "title": title }))
        }
        "color" => {
            let color = object.get("value")?.as_str()?;
            is_color(color).then(|| json!({ "value": color }))
        }
        _ if is_mark(mark) => Some(Value::Object(Map::new())),
        _ => None,
    }
}

/// The keys a mark's stored value lists, each always present (`null` when
/// it holds no value).
pub(crate) fn mark_keys(mark: &str) -> &'static [&'static str] {
    match mark {
        "link" => &["href", "title"],
        "color" => &["value"],
        _ => &[],
    }
}

/// How names are spelled in the XML, as `names.json` states it.
const NAMES: &str = concat!(
    "ASCII; in the XML, a byte other than a letter, a digit, or - (and a leading digit or -) ",
    "is _HH (two upper-case hex digits), and the empty name is _; ",
    "an element named like a mark, and an element or attribute name that starts with xml ",
    "in any case, has its first byte escaped; ",
    "a mark key the format does not list gets no other escape: it is _- and its escaped bytes, ",
    "with its value's strings as attributes, when its value is an object of strings, ",
    "and _-- and its escaped bytes otherwise, with the value's JSON as its one attribute json ",
    "(U+FFFE and U+FFFF as JSON escapes); ",
    "only a name's canonical spelling is read, and an end tag repeats its start tag",
);

/// The vocabulary as `names.json` freezes it (DR-0068 (i)): every element
/// with its kind, what it holds, and each attribute's Yjs type, default,
/// and whether it is always stored; every mark with the keys of its value;
/// the roots and what they hold, the content rules, the canonical order of
/// attributes and marks, the escapes of names, text, and attributes, the
/// characters XML forbids, and the depth limits.
pub fn names_json() -> Value {
    let mut elements = Map::new();
    for spec in ELEMENTS {
        let mut attributes = Map::new();
        for attr in spec.attrs {
            let mut entry = Map::new();
            let ty = match attr.kind {
                Kind::Integer { min, max } => {
                    entry.insert("min".into(), Value::from(min));
                    entry.insert("max".into(), Value::from(max));
                    entry.insert("integer".into(), Value::from(true));
                    "number"
                }
                Kind::OneOf(options) => {
                    entry.insert("oneOf".into(), Value::from(options.to_vec()));
                    "string"
                }
                Kind::Id => {
                    entry.insert("nonEmpty".into(), Value::from(true));
                    "string"
                }
                Kind::Text => "string",
            };
            if !attr.required && attr.default.is_none() {
                entry.insert("emptyIsAbsent".into(), Value::from(true));
            }
            if !attr.holds.is_empty() {
                entry.insert("holds".into(), Value::from(attr.holds));
            }
            if spec.name == "ref" && attr.name == "path" {
                entry.insert("maxSegments".into(), Value::from(MAX_PATH_SEGMENTS));
            }
            entry.insert("type".into(), Value::from(ty));
            entry.insert("required".into(), Value::from(attr.required));
            entry.insert("alwaysStored".into(), Value::from(attr.default.is_some()));
            entry.insert(
                "default".into(),
                attr.default.map_or(Value::Null, Fallback::value),
            );
            attributes.insert(attr.name.into(), Value::Object(entry));
        }
        let holds = match spec.holds {
            Holds::Inline => "inline",
            Holds::Text => "text",
            Holds::Blocks => "blocks",
            Holds::Items => "li",
            Holds::Item => "p, then blocks",
            Holds::Nothing => "nothing",
            Holds::Doc => "doc",
        };
        elements.insert(
            spec.name.into(),
            json!({ "attributes": attributes, "holds": holds, "kind": spec.role.name() }),
        );
    }
    let mut marks = Map::new();
    for mark in MARK_ORDER {
        let keys: Map<String, Value> = mark_keys(mark)
            .iter()
            .map(|key| {
                let ty = match (mark, *key) {
                    (_, "title") => json!({ "type": "string or null", "emptyIsAbsent": true }),
                    ("color", _) => json!({ "type": "string", "pattern": "^#[0-9a-fA-F]{6}$" }),
                    _ => json!({ "type": "string" }),
                };
                ((*key).to_owned(), ty)
            })
            .collect();
        marks.insert(mark.into(), json!({ "keys": keys }));
    }
    json!({
        "version": 1,
        "elements": elements,
        "kinds": {
            "block": "a block of a value, held where blocks are held",
            "list-item": "an item of a list, held only by an element whose holds is li, never where blocks are held",
            "inline": "an inline node among the characters of a text, holding nothing and read as what it stands for",
            "atom": "an inline node that holds nothing and stands for something outside the text (a member, a page), read as text its attributes give",
            "container": "the document's grammar around a value, held by a root or by another container: never inside a value",
        },
        "holdsMeans": {
            "inline": "text with marks, and elements of kind inline or atom",
            "text": "text without marks",
            "blocks": "elements of kind block; never one of kind list-item",
            "li": "elements of kind list-item only",
            "p, then blocks": "a p first, then elements of kind block",
            "nothing": "no child",
            "doc": "exactly one doc",
        },
        "roots": {
            "text:body": {
                "holds": ["section", "widget"],
                "is": "a page's body: one element per block, in page order",
            },
            "text:labels": {
                "holds": ["label"],
                "is": "a page's labels: one label per labelled entry",
            },
        },
        "contentRules": [
            "a li starts with a p",
            "a section of kind heading holds exactly one h and nothing else",
            "a pre holds text without marks and no element",
            "code excludes every other mark",
            "a label holds exactly one doc, and a doc no attribute",
            "an element whose holds is nothing has no child",
            "a value holds blocks only: text, and elements of kind inline or atom, lie in an element whose holds is inline",
        ],
        "marks": marks,
        "markOrder": MARK_ORDER,
        "excludes": { "code": "every other mark" },
        "order": {
            "attributes": "by the bytes (UTF-8) of each attribute's stored name, not of its spelling",
            "marks": "nested outermost first: the marks of markOrder in that order, then the marks the format does not list by the bytes (UTF-8) of their stored key",
            "runs": "adjacent runs with equal marks are one run; marks are spelled around text only, an element holding none, nested in their order: at a text, the open marks stay open, outermost first, up to the first one the text does not open at that place with an equal value, and the others close, the text's other marks opening inside; an empty element of kind inline (a line break) keeps open the open marks, outermost first, up to the first one the next text that spells anything (past further such elements) does not open at that place with an equal value, and closes the others, closing every open mark when another element or the end of its parent comes before any such text; every other element, an atom included, closes every open mark, and so does the end of its parent",
            "json": "a json attribute's JSON is compact, the keys of each object in the order of their bytes (UTF-8), not of their UTF-16 code units; its numbers are JavaScript numbers, as Yjs stores them, read so from XML and from the stored shape alike: each reads as the nearest double, so an integer past 2^53 - 1 reads as the double nearest it (9007199254740993 as 9007199254740992); a whole one of magnitude at most 2^53 - 1 is held and spelled as that integer (2.0 is 2, -0 is 0), and any other is spelled as JSON.stringify spells it (1.5, 1e+300, 1e-7, 0.000001); a json attribute whose JSON holds a number past the double range (1e400) or nests more than 127 arrays and objects, or holds a string escape of a lone surrogate (\\ud800), is malformed, and the document reads as literal text (a JavaScript reader must check all three, as JSON.parse checks none); in the stored shape, a mark's or an attribute's value that nests more than 127 arrays and objects is not read: the mark reads as no mark, as one of the wrong type does, and the attribute as absent, so nothing is spelled that would not read back",
        },
        "names": NAMES,
        "reserved": "never adopted by the format, as an element's, an attribute's, or a mark's name: a name starting with x-; a name the XML spells with an escape (a byte other than an ASCII letter, digit, or -, a leading digit or -, the empty name, a name starting with xml in any case); an element named like a mark, and a mark named like an element, since element names and mark keys are disjoint; and a mark key holding --, the binding's suffix for overlapping marks. Fixtures and tests name content the format does not list with these, so their meaning never changes",
        "listedLater": "a mark the format lists, spelled as a mark it does not list (_- with its value's strings as attributes, or _-- with its JSON), reads as that listed mark, as its value reads (one of the wrong type as no mark), and the canonical form spells it as listed, so a document written before a mark was listed keeps its meaning; likewise an element named like a mark listed later is spelled with that name and reads as that mark: the mark spans the text inside, whose whitespace is judged by the element around the mark (whitespace-only text where that element holds blocks is formatting); block content inside reads as those blocks, their text carrying the mark; and any other element inside is a child of the element around the mark, as if the mark were not there, holding no mark (an element holds none), the text inside it carrying the mark",
        "escapes": {
            "text": "& < > \" as &amp; &lt; &gt; &quot;, a carriage return as &#xD;",
            "attribute": "as text, and a tab as &#x9; and a line break as &#xA;",
            "whitespace": "text of only spaces, tabs, line breaks, and carriage returns is formatting and is not read at the top of a value or a root and in every element the format lists whose holds is neither inline nor text; in an element whose holds is inline or text, and in an element the format does not list, it is text; a stored run of only such characters where it would not be read is spelled as character references (&#x20; &#x9; &#xA; &#xD;)",
            "read": "the five named references, and decimal and hex numeric ones with any number of leading zeros; a carriage return (with the line break after it) in text reads as a line break, and a tab, line break, or carriage return in an attribute value as a space",
        },
        "integers": "spelled in decimal; -?[0-9]+ reads as the integer, its leading zeros trimmed first, however many (02 is 2), with at most 19 digits after them; anything else (+2, a space, 2.0, 20 digits after the zeros) is no integer, and it or an integer out of the attribute's range reads as the attribute's default",
        "forbidden": {
            "characters": "U+0000-U+0008, U+000B, U+000C, U+000E-U+001F, U+FFFE, U+FFFF",
            "rule": "never stored by planrs's writers, never spelled (in a json attribute as JSON escapes), left out by readers; input holding one raw, or a character reference to one (&#x1;), is malformed and reads as literal text, a raw one left out of that text and a reference kept as the characters it is written with",
        },
        "depth": {
            "counting": "an element at the top of a value is at depth 1 and the text inside it at depth 2; mark elements are no level",
            "maxTypeDepth": crate::MAX_TYPE_DEPTH,
            "root": crate::Limits::ROOT.max_depth,
            "body": crate::Limits::BODY.max_depth,
            "label": crate::Limits::LABEL.max_depth,
            "rule": "a value deeper than its place allows, as written or as it reads, reads as literal text",
        },
        "maxFieldBytes": crate::MAX_FIELD_BYTES,
        "size": "maxFieldBytes bounds, in UTF-8 bytes, both the input and the canonical form of a well-formed document: input longer than it is refused, and so is a document whose canonical form is longer or whose marks, each text read between two tags charged the marks over it, come to more than 16 times it (the mark budget); refused input stores nothing, as markup or as text",
    })
}
