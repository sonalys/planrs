//! The expression format's reader and JSON shapes beyond the fixtures
//! (DR-0074 decisions 2 and 7): bounded, linear, never recursing, never
//! panicking, and the field's JSON read as the canonical document.

use std::fmt::Write as _;

use planrs_richtext::expression::{
    Expression, MAX_INPUT_BYTES, NotUnderstood, Part, Piece, PmError, ReadError, from_pm_json,
    read, read_work, to_pm_json, write,
};
use serde_json::{Value, json};

const DOC: &str = "0190a000-0000-7000-8000-00000000d0c1";
const STATUS: &str = "0190a000-0000-7000-8000-00000000a001";
const TASKS: &str = "0190a000-0000-7000-8000-0000000b10c1";
const ROW: &str = "0190a000-0000-7000-8000-000000000a01";
const COLUMN: &str = "0190a000-0000-7000-8000-00000000c011";

fn doc(inner: &str) -> String {
    format!("<expression v=\"1\">{inner}</expression>")
}

fn status() -> String {
    format!("<value doc=\"{DOC}\" property=\"{STATUS}\"/>")
}

const DAMAGED: Result<Expression, ReadError> =
    Err(ReadError::NotUnderstood(NotUnderstood::Damaged));
const NEWER: Result<Expression, ReadError> = Err(ReadError::NotUnderstood(NotUnderstood::Newer));

// DR-0074 decision 2: input past 32 KiB is refused before it is read; the
// largest document the limits allow spells within it.
#[test]
fn input_past_the_size_limit_is_refused_unread() {
    let big = doc(&"x".repeat(MAX_INPUT_BYTES));
    assert_eq!(read(&big), Err(ReadError::TooLarge));
    assert_eq!(read_work(&big), 0);
    // 2,048 bytes of text that are all `"`, and 64 cells with `of`.
    let cell = format!(
        "<value block=\"{TASKS}\" column=\"{COLUMN}\" doc=\"{DOC}\" of=\"edited\" row=\"{ROW}\"/>"
    );
    let largest = doc(&format!("{}{}", "&quot;".repeat(2_048), cell.repeat(64)));
    assert!(largest.len() < MAX_INPUT_BYTES, "{}", largest.len());
    let read = read(&largest).unwrap();
    assert_eq!((read.text_bytes(), read.nodes()), (2_048, 64));
    assert_eq!(write(&read), largest);
}

// DR-0074 decision 2: deep or hostile nesting is read with a stack of the
// reader's own, on a small thread stack, as not understood.
#[test]
fn deep_input_reads_without_recursion() {
    // As deep as fits the size limit: about 2,000 levels.
    let levels = (MAX_INPUT_BYTES - 64) / 16;
    let inputs = vec![
        (
            doc(&format!(
                "<template>{}{}</template>",
                "<code>".repeat(levels),
                "</code>".repeat(levels)
            )),
            DAMAGED,
        ),
        (
            doc(&format!(
                "{}{}",
                "<x>".repeat(levels),
                "</x>".repeat(levels)
            )),
            NEWER,
        ),
        (
            doc(&format!(
                "{}{}",
                "<value>".repeat(levels),
                "</value>".repeat(levels)
            )),
            DAMAGED,
        ),
        (doc(&"<code>".repeat(levels)), DAMAGED),
        (doc(&"<x>".repeat(levels)), DAMAGED),
        (
            format!("<expression v=\"2\">{}</expression>", "<a>".repeat(levels)),
            DAMAGED,
        ),
    ];
    let outcomes = std::thread::Builder::new()
        .stack_size(64 * 1024)
        .spawn(move || {
            inputs
                .into_iter()
                .map(|(input, expected)| (read(&input), expected))
                .collect::<Vec<_>>()
        })
        .unwrap()
        .join()
        .unwrap();
    for (outcome, expected) in outcomes {
        assert_eq!(outcome, expected);
    }
    assert!(levels > 2_000);
}

/// Inputs of a shape, `n` of its repeated part.
type Build = fn(usize) -> String;

const SHAPES: &[(&str, Build)] = &[
    ("long text", |n| doc(&"a &amp; b ".repeat(n))),
    ("many nodes", |n| doc(&format!("{} + ", status()).repeat(n))),
    ("many codes", |n| {
        doc(&format!(
            "<template>{}</template>",
            "a<code>x</code>".repeat(n)
        ))
    }),
    ("many attributes", |n| {
        doc(&format!(
            "<value doc=\"{DOC}\" property=\"{STATUS}\"{}/>",
            (0..n).fold(String::new(), |mut out, index| {
                let _ = write!(out, " a{index}=\"x\"");
                out
            })
        ))
    }),
    ("references", |n| doc(&"&#x0041;&quot;".repeat(n))),
    ("unknown elements", |n| doc(&"<x><y/></x>".repeat(n))),
    ("malformed at the end", |n| {
        format!("{}<", doc(&"x ".repeat(n)))
    }),
];

// DR-0074 decision 2: reading is linear in the input, whatever its shape.
#[test]
fn reading_work_is_linear_in_the_input() {
    for (name, build) in SHAPES {
        for n in [10, 100, 1_000] {
            let input = build(n);
            if input.len() > MAX_INPUT_BYTES {
                continue;
            }
            let work = read_work(&input);
            assert!(
                work <= 3 * input.len(),
                "{name}: {work} for {} bytes",
                input.len()
            );
        }
    }
}

// DR-0074 decision 2 (E2, the E1 review): a tag's attributes are told
// apart with a set, so as many as fit the size limit cost their bytes, not
// each pair of them; the reader's count is the work it does, so a reader
// comparing each name with every name before it would be past the bound.
#[test]
fn many_attributes_cost_their_bytes() {
    let attributes = |n: usize, last: &str| {
        doc(&format!(
            "<value doc=\"{DOC}\"{}{last}/>",
            (0..n).fold(String::new(), |mut out, index| {
                let _ = write!(out, " a{index}=\"\"");
                out
            })
        ))
    };
    // 3,000 attributes fit the size limit; a reader comparing each name
    // with every one before it would count about 4.5 million comparisons
    // for them, against 3 × 27,000 bytes.
    assert!(attributes(3_000, " a0=\"\"").len() <= MAX_INPUT_BYTES);
    for n in [100, 1_000, 3_000] {
        for last in ["", " a0=\"\""] {
            let input = attributes(n, last);
            let work = read_work(&input);
            assert!(
                work <= 3 * input.len(),
                "{n}: {work} for {} bytes",
                input.len()
            );
        }
        // Unlisted attributes make it newer; one repeated, malformed.
        assert_eq!(read(&attributes(n, "")), NEWER);
        assert_eq!(read(&attributes(n, " a0=\"\"")), DAMAGED);
    }
}

// DR-0074 decision 2 (E2): the field's JSON text is refused past 32 KiB
// before it is parsed, and nesting past what the crate reads is refused
// without a parse that recurses.
#[test]
fn the_fields_json_is_bounded_before_it_is_read() {
    let long = json!({
        "type": "doc",
        "content": [{ "type": "paragraph", "content": [
            { "type": "text", "text": "x".repeat(MAX_INPUT_BYTES) },
        ] }],
    })
    .to_string();
    assert_eq!(from_pm_json(&long), Err(PmError::TooLarge));
    let deep = format!("{}{}", "[".repeat(10_000), "]".repeat(10_000));
    assert_eq!(from_pm_json(&deep), Err(PmError::Malformed));
    assert_eq!(from_pm_json("{"), Err(PmError::Malformed));
}

// DR-0074 decision 2 (E2, the E1 review): a template's `code` holding
// exactly `"\\"`, `"\r"`, or `"\n"` gives the Rhai generation writes for
// that character of the text, so its canonical form is the character, and
// import, which reads that Rhai as the character, gives the document back.
#[test]
fn a_code_of_a_characters_escape_is_the_character() {
    for (code, character) in [
        ("&quot;\\\\&quot;", "\\"),
        ("&quot;\\r&quot;", "&#xD;"),
        ("&quot;\\n&quot;", "\n"),
    ] {
        let input = doc(&format!("<template>a<code>{code}</code>b</template>"));
        let read = read(&input).unwrap();
        assert!(read.is_canonical(), "{input}");
        assert_eq!(
            write(&read),
            doc(&format!("<template>a{character}b</template>"))
        );
        // Not alone, it stays code.
        let beside = doc(&format!("<template>a<code>{code} + x</code></template>"));
        assert_eq!(write(&read_ok(&beside)), beside);
    }
    let tab = doc("<template><code>&quot;\\t&quot;</code></template>");
    assert_eq!(write(&read_ok(&tab)), tab);
    let raw = Expression::Template(vec![Part::Code(vec![Piece::Text("\"\\n\"".into())])]);
    assert!(!raw.is_canonical());
    assert_eq!(
        raw.canonical(),
        Expression::Template(vec![Part::Text("\n".into())])
    );
}

fn read_ok(input: &str) -> Expression {
    read(input).unwrap_or_else(|error| panic!("{input}: {error:?}"))
}

/// A small, seeded xorshift: the same inputs every run.
struct Rng(u64);

impl Rng {
    fn below(&mut self, n: usize) -> usize {
        let mut x = self.0;
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        self.0 = x;
        usize::try_from(x % n.max(1) as u64).unwrap_or(0)
    }
}

// DR-0074 decision 2: any input reads without a panic; what reads as a
// document is canonical, spells back as its canonical form, and goes
// through the field's JSON unchanged.
#[test]
fn any_input_reads_without_a_panic() {
    let pieces: Vec<String> = vec![
        "<expression v=\"1\">".into(),
        "</expression>".into(),
        "<expression v=\"2\">".into(),
        "<template>".into(),
        "</template>".into(),
        "<template/>".into(),
        "<code>".into(),
        "</code>".into(),
        "<code/>".into(),
        status(),
        format!("<value doc=\"{DOC}\" of=\"old\" property=\"{STATUS}\"/>"),
        format!("<value block=\"{TASKS}\" doc=\"{DOC}\" field=\"checked\"/>"),
        format!("<column id=\"{COLUMN}\"/>"),
        format!("<user id=\"{DOC}\"/>"),
        "<item field=\"label\"/>".into(),
        format!("<item column=\"{COLUMN}\" of=\"old\"/>"),
        "<value>".into(),
        "</value>".into(),
        "<x/>".into(),
        "a".into(),
        " ".into(),
        "\r\n".into(),
        "&amp;".into(),
        "&#xD;".into(),
        "&#1;".into(),
        "&".into(),
        "<".into(),
        ">".into(),
        "\"".into(),
        "😀".into(),
        "<!--".into(),
        "-->".into(),
        "\u{1}".into(),
    ];
    let mut rng = Rng(0x5eed_0074_e1e1_0001);
    let mut documents = 0;
    for _ in 0..20_000 {
        let mut input = String::new();
        if rng.below(3) > 0 {
            input.push_str("<expression v=\"1\">");
        }
        for _ in 0..rng.below(12) {
            input.push_str(&pieces[rng.below(pieces.len())]);
        }
        if rng.below(3) > 0 {
            input.push_str("</expression>");
        }
        let Ok(document) = read(&input) else {
            continue;
        };
        documents += 1;
        assert!(document.is_canonical(), "{input:?}");
        let canonical = write(&document);
        assert_eq!(read(&canonical), Ok(document.clone()), "{input:?}");
        assert_eq!(
            from_pm_json(&to_pm_json(&document).to_string()),
            Ok(document),
            "{input:?}"
        );
    }
    assert!(documents > 1_000, "{documents}");
}

fn pm(block: &str, content: &Value) -> Value {
    json!({ "type": "doc", "content": [{ "type": block, "content": content }] })
}

fn pm_value(property: &str, of: Option<&str>) -> Value {
    json!({ "type": "value", "attrs": {
        "doc": DOC, "property": property, "of": of,
        "block": null, "field": null, "row": null, "column": null,
    } })
}

// DR-0074 decision 7: the field's JSON is read as the canonical document
// (a `code` of one value is the value, an empty `code` goes, adjacent
// texts merge, an absent attribute is `null` or missing), and refused when
// it is not the field's shape or a node is not version 1's.
#[test]
fn the_fields_json_reads_as_the_canonical_document() {
    let template = pm(
        "template",
        &json!([
            { "type": "text", "text": "a" },
            { "type": "code", "content": [pm_value(STATUS, Some("old"))] },
            { "type": "code" },
            { "type": "text", "text": "b" },
            { "type": "text", "text": "c", "marks": [] },
        ]),
    );
    let read = from_pm_json(&template.to_string()).unwrap();
    assert_eq!(
        write(&read),
        doc(&format!(
            "<template>a<value doc=\"{DOC}\" of=\"old\" property=\"{STATUS}\"/>bc</template>"
        ))
    );
    let missing_attrs = pm(
        "paragraph",
        &json!([{ "type": "value", "attrs": { "doc": DOC, "property": STATUS } }]),
    );
    assert_eq!(
        write(&from_pm_json(&missing_attrs.to_string()).unwrap()),
        doc(&status())
    );
    assert_eq!(
        from_pm_json(&json!({ "type": "doc" }).to_string()),
        Ok(Expression::default())
    );
    assert_eq!(
        from_pm_json(&pm("template", &json!([])).to_string()),
        Ok(Expression::Template(Vec::new()))
    );
    for refused in [
        json!({ "type": "paragraph" }),
        json!({ "type": "doc", "content": [{ "type": "paragraph" }, { "type": "paragraph" }] }),
        pm(
            "paragraph",
            &json!([{ "type": "text", "text": "a", "marks": [{ "type": "b" }] }]),
        ),
        pm(
            "paragraph",
            &json!([{ "type": "mention", "attrs": { "user": DOC } }]),
        ),
        pm("paragraph", &json!([{ "type": "code", "content": [] }])),
        pm(
            "template",
            &json!([{ "type": "user", "attrs": { "id": DOC } }]),
        ),
        pm(
            "paragraph",
            &json!([{ "type": "value", "attrs": { "doc": DOC } }]),
        ),
        pm(
            "paragraph",
            &json!([{ "type": "value", "attrs": { "doc": DOC, "property": STATUS, "label": "x" } }]),
        ),
        pm(
            "paragraph",
            &json!([{ "type": "value", "attrs": { "doc": DOC, "property": 5 } }]),
        ),
        pm(
            "paragraph",
            &json!([{ "type": "user", "attrs": { "id": DOC.to_uppercase() } }]),
        ),
        pm("paragraph", &json!([{ "type": "text" }])),
    ] {
        assert_eq!(
            from_pm_json(&refused.to_string()),
            Err(PmError::Malformed),
            "{refused}"
        );
    }
    // A text value's parts, as the field holds them.
    let Expression::Template(parts) = read else {
        panic!("a template");
    };
    assert!(matches!(
        parts.as_slice(),
        [Part::Text(_), Part::Value(_), Part::Text(_)]
    ));
    let code = from_pm_json(
        &pm(
            "paragraph",
            &json!([{ "type": "text", "text": "x" }, { "type": "text", "text": "\u{1}y" }]),
        )
        .to_string(),
    )
    .unwrap();
    assert_eq!(code, Expression::Code(vec![Piece::Text("xy".into())]));
}
