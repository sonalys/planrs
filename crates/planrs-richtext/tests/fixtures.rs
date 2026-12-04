//! The frozen fixtures of the format, version 1 (DR-0068 (i)), in
//! `fixtures/rich-text/v1/`, and the generator that writes them.
//!
//! A fixture is an input, `<name>.xml` (the XML text form, or any string a
//! writer hands the core) or `<name>.input.json` (a tree in the stored
//! shape, for what XML cannot spell: adjacent and empty texts, values of
//! the wrong type, incomplete marks, characters XML forbids), and beside it
//! what the crate makes of it: `<name>.tree.json` (the tree it reads as:
//! the parsed tree, the literal text's value when the input is not rich
//! text, or what a stored tree reads as, a known value of the wrong type
//! as its default and texts merged, the raw stored tree being only in the
//! input), `<name>.canonical.xml` (the serializer's form), and
//! `<name>.stored.json` (the Yjs tree as stored). `names.json` is the
//! vocabulary ([`names_json`]).
//!
//! A fixture's name says how it is checked: one whose first word is `body`
//! or `labels` is a page's body root or labels root, any other a value; one
//! named with the word `unknown` or `misfit` holds content the format does
//! not list or breaks a content rule, and is not canonical; one whose first
//! word is `literal` is not rich text.
//!
//! The files are written by this crate, never by hand:
//! `UPDATE_RICHTEXT_FIXTURES=1 scripts/cargo test -p planrs-richtext --test fixtures`
//! writes every file from the definitions below (and removes any other in
//! the directory) before the tests read them.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use planrs_richtext::{
    Limits, Node, Parsed, from_stored_json, literal, names_json, parse, serialize, to_stored_json,
};
use serde::Deserialize as _;
use serde_json::{Value, json};

/// Set to `1` to write the fixtures.
const UPDATE: &str = "UPDATE_RICHTEXT_FIXTURES";

const NAMES: &str = "names.json";

/// The fixtures directory of version 1.
fn dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/rich-text/v1")
}

/// The fixtures directory, written first when [`UPDATE`] is `1`: once,
/// before any test reads it.
fn fixtures() -> &'static Path {
    static WRITTEN: OnceLock<PathBuf> = OnceLock::new();
    WRITTEN.get_or_init(|| {
        let dir = dir();
        if std::env::var_os(UPDATE).is_some_and(|value| value == "1") {
            write_all(&dir);
        }
        dir
    })
}

/// What a fixture reads.
enum Input {
    /// A string a writer hands the core, as written.
    Xml(String),
    /// A tree in the stored shape.
    Stored(Value),
}

struct Fixture {
    name: String,
    input: Input,
}

/// A value: `inner` in a `<rich-text v="1">` document.
fn value(name: &str, inner: &str) -> Fixture {
    raw(name, &format!("<rich-text v=\"1\">{inner}</rich-text>"))
}

/// A string as written.
fn raw(name: &str, text: &str) -> Fixture {
    Fixture {
        name: name.to_owned(),
        input: Input::Xml(text.to_owned()),
    }
}

/// A tree in the stored shape.
fn stored(name: &str, tree: Value) -> Fixture {
    Fixture {
        name: name.to_owned(),
        input: Input::Stored(tree),
    }
}

/// `depth` quotes around a paragraph.
fn quotes(depth: usize) -> String {
    format!(
        "{}<p>deep</p>{}",
        "<quote>".repeat(depth),
        "</quote>".repeat(depth)
    )
}

/// The deepest quotes a value held by a body's section may nest: the text
/// of the paragraph inside lies at `Limits::BODY.max_depth`.
const DEEPEST_QUOTES: usize = 97;

/// Every fixture, by what it covers (DR-0068 (i)).
#[allow(clippy::too_many_lines)]
fn definitions() -> Vec<Fixture> {
    let lists = 48;
    let nested_lists = format!(
        "{}<p>item</p>{}",
        "<ul><li>".repeat(lists),
        "</li></ul>".repeat(lists)
    );
    let mark_keys: Vec<String> = (1..=120).map(|index| format!("k{index:03}")).collect();
    let nested_marks = format!(
        "<p>{}many marks{}</p>",
        mark_keys
            .iter()
            .map(|key| format!("<_-{key}>"))
            .collect::<String>(),
        mark_keys
            .iter()
            .rev()
            .map(|key| format!("</_-{key}>"))
            .collect::<String>(),
    );
    vec![
        // Every element, each attribute at its default and at another value.
        value(
            "element-p",
            r#"<p>left</p><p align="center">centred</p><p align="right">right</p><p/>"#,
        ),
        value(
            "element-h",
            r#"<h level="1">one</h><h align="center" level="2">two</h><h level="3">three</h><h level="4">four</h><h level="5">five</h><h align="right" level="6">six</h>"#,
        ),
        value(
            "element-ul",
            "<ul><li><p>one</p></li><li><p>two</p><p>more</p></li></ul>",
        ),
        value(
            "element-ol",
            concat!(
                r#"<ol start="1"><li><p>decimal</p></li></ol>"#,
                r#"<ol start="0" type="a"><li><p>a</p></li></ol>"#,
                r#"<ol start="3" type="A"><li><p>C</p></li></ol>"#,
                r#"<ol start="1" type="i"><li><p>i</p></li></ol>"#,
                r#"<ol start="9007199254740991" type="I"><li><p>the largest start</p></li></ol>"#,
            ),
        ),
        value(
            "element-li",
            r#"<ul><li><p>first</p><ul><li><p>nested</p></li></ul><quote><p>q</p></quote><pre>c</pre><h level="2">h</h><hr/><ol start="1"><li><p>o</p></li></ol></li></ul>"#,
        ),
        value(
            "element-quote",
            "<quote><p>q</p><quote><p>nested</p></quote><ul><li><p>x</p></li></ul></quote>",
        ),
        value(
            "element-pre",
            "<pre>let x = 1;\n  indented &lt;tag&gt;</pre><pre lang=\"rust\">fn main() {}</pre><pre/>",
        ),
        value("element-hr", "<p>above</p><hr/><p>below</p>"),
        value(
            "element-br",
            r#"<p>a<br/>b<br/><br/>c</p><h level="1">t<br/>u</h>"#,
        ),
        raw("element-empty-value", r#"<rich-text v="1"/>"#),
        // The atoms.
        value(
            "atom-mention",
            r#"<p><mention label="" user="u1"/> and <mention label="Ann" user="u2"/></p>"#,
        ),
        value(
            "atom-ref",
            concat!(
                r#"<p><ref doc="d1" label=""/> <ref doc="d1" label="Plan" section="b1"/> "#,
                r#"<ref doc="d1" label="Status" property="p1"/></p>"#,
            ),
        ),
        // FR-COLLAB-069: a ref to a property with and without `path`.
        value(
            "atom-ref-path",
            concat!(
                r#"<p><ref doc="d1" label="Address" property="p1"/> "#,
                r#"<ref doc="d1" label="City" path="/address/city" property="p1"/> "#,
                r#"<ref doc="d1" label="Block" path="/k" property="p2" section="b1"/></p>"#,
            ),
        ),
        value(
            "atom-ref-path-escaped",
            r#"<p><ref doc="d1" label="a/b, then ~c" path="/a~1b/~0c" property="p1"/><ref doc="d1" label="The empty key" path="/" property="p1"/></p>"#,
        ),
        // Stored as written; it names no value (DR-0068 (l)).
        value(
            "atom-ref-path-malformed",
            concat!(
                r#"<p><ref doc="d1" label="No slash" path="city" property="p1"/>"#,
                r#"<ref doc="d1" label="Bad escape" path="/~2" property="p1"/>"#,
                r#"<ref doc="d1" label="List item" path="/items/~i" property="p1"/></p>"#,
            ),
        ),
        // Stored as written; readers ignore it.
        value(
            "atom-ref-path-without-property",
            r#"<p><ref doc="d1" label="Page" path="/a"/></p>"#,
        ),
        // Every mark alone, nested, and over atoms.
        value("mark-b", "<p>a <b>bold</b> z</p>"),
        value("mark-i", "<p>a <i>italic</i> z</p>"),
        value("mark-u", "<p>a <u>underlined</u> z</p>"),
        value("mark-s", "<p>a <s>struck</s> z</p>"),
        value("mark-code", "<p>a <code>let x</code> z</p>"),
        value(
            "mark-link",
            r#"<p><link href="https://example.com/a?b=1&amp;c=2">no title</link> <link href="/p/d1" title="Page">titled</link></p>"#,
        ),
        value(
            "mark-color",
            r##"<p><color value="#1a2B3c">mixed case</color> <color value="#FF0000">red</color></p>"##,
        ),
        value(
            "mark-nested",
            concat!(
                r##"<p><link href="h" title="t"><color value="#00ff00"><b><i><u><s>all but code</s></u></i></b></color></link></p>"##,
                r#"<p><b>a<i>b</i></b><i>c</i> <link href="h"><b>x</b>y</link></p>"#,
            ),
        ),
        value(
            "mark-across-inline",
            r#"<p><b>a<br/>b<mention label="M" user="u1"/>c<ref doc="d1" label="R"/>d</b></p>"#,
        ),
        // Content rules, kept.
        value(
            "content-code-excludes-marks",
            "<p><code>x</code> <b>y</b><code>z</code></p>",
        ),
        // Content rules broken: kept as stored, never canonical.
        value(
            "misfit-code-with-marks",
            "<p><b><code>x</code></b> <code><i>y</i></code></p>",
        ),
        value(
            "misfit-list-item-without-paragraph",
            r#"<ul><li><h level="1">t</h></li><li><quote><p>q</p></quote></li><li/></ul>"#,
        ),
        value("misfit-pre-marked", "<pre>a<b>x</b></pre>"),
        value(
            "misfit-inline-between-blocks",
            r#"loose <b>text</b><p>a</p><mention label="A" user="u1"/>"#,
        ),
        value(
            "misfit-block-in-list",
            "<ul><p>x</p><li><p>y</p></li><hr/></ul>",
        ),
        value("misfit-li-outside-list", "<li><p>x</p><p>y</p></li>"),
        value(
            "misfit-whitespace-run-between-blocks",
            "<p>a</p>&#x20;&#x9;<p>b</p>",
        ),
        // A page's body and labels roots.
        value(
            "body-sections-and-widgets",
            concat!(
                r#"<section id="s1" kind="text"><p>a</p><ul><li><p>b</p></li></ul></section>"#,
                r#"<widget id="w1" kind="checklist"/>"#,
                r#"<section id="s2" kind="heading"><h level="2">Title</h></section>"#,
                r#"<widget id="w2" kind="table"/><section id="s3" kind="text"/>"#,
            ),
        ),
        value(
            "body-defaults-left-out",
            r#"<section id="s1"><p>a</p></section><widget id="w1"/>"#,
        ),
        value(
            "body-misfit-heading-section",
            r#"<section id="s1" kind="heading"><p>not a heading</p></section><section id="s2" kind="heading"><h level="1">a</h><h level="1">b</h></section>"#,
        ),
        value(
            "labels-label",
            r#"<label id="e1"><doc><p>Buy <b>milk</b></p></doc></label><label id="e2"><doc/></label>"#,
        ),
        // Escapes, references, and characters XML forbids.
        value(
            "escape-text",
            r#"<p>&amp; &lt; &gt; &quot; &apos; ' " a&amp;b</p>"#,
        ),
        value(
            "escape-attributes",
            r#"<p><link href="a&amp;b&quot;c&lt;d&gt;e'f" title="tab&#x9;line&#xA;cr&#xD;end">x</link><mention label='single "quoted"' user="u1"/></p>"#,
        ),
        value(
            "escape-numeric-references",
            "<p>&#65;&#x42;&#x0043;&#000068;&#x00000045;&#x1F600;&#128512;</p>",
        ),
        value("escape-carriage-return", "<p>a&#xD;b&#13;&#10;c</p>"),
        value(
            "escape-unicode",
            r#"<p>e&#x301; 😀 Zoë عربى 中文</p><p><link href="https://x/😀">l</link><mention label="Zoë 😀" user="u1"/></p>"#,
        ),
        // Whitespace.
        raw(
            "whitespace-formatting",
            "\n<rich-text v=\"1\">\n  <p>a</p>\n  <ul>\n    <li>\n      <p>b</p>\n    </li>\n  </ul>\n  <quote>\n    <p>q</p>\n  </quote>\n</rich-text>\n",
        ),
        value(
            "whitespace-in-text",
            "<p>  two  spaces\tand a tab  </p><p> </p><h level=\"1\"> lead</h><pre>\n  code\n</pre>",
        ),
        raw(
            "whitespace-normalized",
            "<rich-text v=\"1\"><p>a\r\nb\rc</p><p><mention label=\"x\ty\nz\r\nw\" user=\"u1\"/></p></rich-text>",
        ),
        // Deep nesting that is allowed.
        value("nesting-quotes-deepest", &quotes(DEEPEST_QUOTES)),
        value("nesting-lists-deep", &nested_lists),
        value("nesting-unknown-marks", &nested_marks),
        // Content another client may store: kept and spelled, never
        // canonical.
        value(
            "unknown-element",
            "<p>a<aside>inline <b>bold</b></aside>z</p><figure><p>x</p></figure><x-y/>",
        ),
        value(
            "unknown-attribute",
            r#"<p data-x="y" future="1">a</p><h future="2" level="2">t</h><p><mention label="A" note="n" user="u1"/></p>"#,
        ),
        value(
            "unknown-names-escaped",
            r#"<_62>an element named b</_62><_C3_A9t_C3_A9 _2Bplus="y" _78mlns="x">été</_C3_A9t_C3_A9><_/>"#,
        ),
        value(
            "unknown-mark-object",
            r#"<p><_-sup>2</_-sup> <_-hl color="red" x="1">h</_-hl></p>"#,
        ),
        value(
            "unknown-mark-json",
            r#"<p><_--k json="true">t</_--k><_--n json="[1,{&quot;a&quot;:null}]">n</_--n><_--o json="{&quot;n&quot;:2}">o</_--o></p>"#,
        ),
        value(
            "unknown-mark-json-forbidden",
            r#"<p><_--k json="&quot;a\ufffeb\uffff&quot;">x</_--k></p>"#,
        ),
        // A `b--XXXXXXXX` key, what the binding writes for overlapping marks.
        value(
            "unknown-mark-suffixed",
            r#"<p><_-b--aB3_2B_2Fx_3DQ>bold by a suffixed key</_-b--aB3_2B_2Fx_3DQ> <_-link--Zz9 href="h">a link</_-link--Zz9></p>"#,
        ),
        value(
            "unknown-in-list",
            r#"<ul><figure future="3">loose</figure><li><p>x</p></li></ul>"#,
        ),
        // Tolerated inputs: what readers accept and writers never produce.
        value(
            "tolerated-defaults-left-out",
            r#"<h>t</h><ol><li><p>x</p></li></ol><p><mention user="u1"/><ref doc="d1"/></p>"#,
        ),
        value(
            "tolerated-wrong-type",
            concat!(
                r#"<h level="two">a</h><h level="7">b</h><h level="2.0">c</h>"#,
                r#"<ol start="-1" type="b"><li><p>x</p></li></ol><p align="left">l</p>"#,
                r#"<p><color value="red">no colour</color><link title="t">no link</link></p>"#,
            ),
        ),
        value(
            "tolerated-empty-optional",
            r#"<p align="">a</p><pre lang="">x</pre><p><ref doc="d1" label="" path="" property="" section=""/><link href="h" title="">l</link></p>"#,
        ),
        // FR-COLLAB-069: an empty `path` is absent.
        value(
            "tolerated-ref-path-empty",
            r#"<p><ref doc="d1" label="Status" path="" property="p1"/></p>"#,
        ),
        value(
            "tolerated-quotes-and-order",
            r#"<p align='right'>x</p><p><ref label='L' section='s' doc="d1"/></p>"#,
        ),
        value(
            "tolerated-mark-order",
            r#"<p><b><link href="h">x</link></b><i><b>y</b></i><s><code>z</code></s></p>"#,
        ),
        value(
            "tolerated-runs-merged",
            "<p><b>a</b><b>b</b>c<i></i>d<u/>e</p>",
        ),
        raw(
            "tolerated-root-open-and-close",
            r#"<rich-text v="1"></rich-text>"#,
        ),
        stored(
            "tolerated-adjacent-texts",
            json!([{ "element": "p", "children": [
                { "text": [{ "insert": "a" }] },
                { "text": [{ "insert": "b", "attributes": { "b": {} } }] },
                { "text": [{ "insert": "c" }, { "insert": "d" }] },
            ] }]),
        ),
        stored(
            "tolerated-empty-texts",
            json!([
                { "element": "p", "children": [
                    { "text": [] },
                    { "text": [{ "insert": "" }] },
                    { "text": [{ "insert": "x" }, { "insert": "" }] },
                    { "text": [] },
                ] },
                { "element": "p", "children": [{ "text": [] }] },
            ]),
        ),
        stored(
            "tolerated-incomplete-marks",
            json!([{ "element": "p", "children": [{ "text": [
                { "insert": "l", "attributes": { "link": { "href": "h" } } },
                { "insert": "c", "attributes": { "color": { "value": "#abcdef", "extra": "1" } } },
                { "insert": "b", "attributes": { "b": { "x": 1 } } },
                { "insert": "n", "attributes": { "link": { "title": "no href" } } },
            ] }] }]),
        ),
        stored(
            "tolerated-stored-wrong-type",
            json!([
                { "element": "h", "attrs": { "level": "2" }, "children": [{ "text": [{ "insert": "a string" }] }] },
                { "element": "h", "attrs": { "level": 2.0 }, "children": [{ "text": [{ "insert": "a float" }] }] },
                { "element": "ol", "attrs": { "start": 1.5 }, "children": [
                    { "element": "li", "children": [{ "element": "p", "children": [{ "text": [{ "insert": "x" }] }] }] },
                ] },
                { "element": "p", "children": [
                    { "element": "ref", "attrs": { "doc": "d1", "label": 7, "section": 3, "property": "p1", "path": 1 } },
                ] },
            ]),
        ),
        stored(
            "tolerated-forbidden-characters",
            json!([{ "element": "p", "children": [
                { "text": [{ "insert": "a\u{1}b\u{FFFF}c" }] },
                { "element": "mention", "attrs": { "user": "u\u{2}1", "label": "L\u{3}" } },
            ] }]),
        ),
        stored(
            "unknown-stored-suffixed-mark",
            json!([{ "element": "p", "children": [{ "text": [
                { "insert": "b", "attributes": { "b--XXXXXXXX": {} } },
                { "insert": "l", "attributes": { "link--Zz9": { "href": "h", "title": null } } },
            ] }] }]),
        ),
        // Not rich text: literal text, as a writer stores it.
        raw(
            "literal-plain-text",
            "just text\nwith two lines & <angle> brackets",
        ),
        raw("literal-html", "<p>Some <b>HTML</b></p>"),
        raw(
            "literal-other-version",
            r#"<rich-text v="2"><p>x</p></rich-text>"#,
        ),
        raw(
            "literal-extra-root-attribute",
            r#"<rich-text v="1" x="y"><p>x</p></rich-text>"#,
        ),
        raw(
            "literal-unclosed",
            r#"<rich-text v="1"><p>open</rich-text>"#,
        ),
        raw(
            "literal-comment",
            r#"<rich-text v="1"><!-- c --><p>x</p></rich-text>"#,
        ),
        raw(
            "literal-cdata",
            r#"<rich-text v="1"><p><![CDATA[x]]></p></rich-text>"#,
        ),
        raw(
            "literal-bad-entity",
            r#"<rich-text v="1"><p>&nbsp;</p></rich-text>"#,
        ),
        raw(
            "literal-forbidden-reference",
            r#"<rich-text v="1"><p>a&#x1;b</p></rich-text>"#,
        ),
        raw(
            "literal-forbidden-character",
            "<rich-text v=\"1\"><p>a\u{1}b</p></rich-text>",
        ),
        raw(
            "literal-name-not-canonical",
            r#"<rich-text v="1"><_70>x</_70></rich-text>"#,
        ),
        value("literal-too-deep", &quotes(DEEPEST_QUOTES + 1)),
    ]
}

/// JSON as the fixtures write it: pretty, keys in order, a line break at
/// the end.
fn json_text(value: &Value) -> String {
    fn sorted(value: &Value) -> Value {
        match value {
            Value::Object(object) => {
                let ordered: BTreeMap<&String, Value> = object
                    .iter()
                    .map(|(key, value)| (key, sorted(value)))
                    .collect();
                Value::Object(
                    ordered
                        .into_iter()
                        .map(|(key, value)| (key.clone(), value))
                        .collect(),
                )
            }
            Value::Array(items) => Value::Array(items.iter().map(sorted).collect()),
            other => other.clone(),
        }
    }
    let mut text = serde_json::to_string_pretty(&sorted(value)).expect("JSON");
    text.push('\n');
    text
}

/// Reads JSON however deep it nests: the deepest fixtures nest past
/// `serde_json`'s default limit.
fn read_json(text: &str) -> Value {
    let mut reader = serde_json::Deserializer::from_str(text);
    reader.disable_recursion_limit();
    Value::deserialize(&mut reader).expect("JSON")
}

/// What a string reads as: the parsed tree, or the value of the literal
/// text when it is not rich text.
fn read_text(text: &str) -> Vec<Node> {
    match parse(text, Limits::BODY) {
        Ok(Parsed::RichText(nodes)) => nodes,
        Ok(Parsed::Literal(text)) => literal(&text),
        Err(too_large) => panic!("a fixture is refused: {too_large:?}"),
    }
}

/// What an input reads as (DR-0068 (i)): the parsed tree, the value of the
/// literal text when it is not rich text, or, for a stored tree, what its
/// spelling reads as (a known value of the wrong type as its default, a
/// mark complete, adjacent and empty texts merged and dropped, characters
/// XML forbids left out).
fn read(input: &Input) -> Vec<Node> {
    match input {
        Input::Xml(text) => read_text(text),
        Input::Stored(tree) => {
            let stored = from_stored_json(tree).expect("a stored tree");
            match parse(&serialize(&stored), Limits::BODY) {
                Ok(Parsed::RichText(nodes)) => nodes,
                other => panic!("a stored fixture reads as rich text: {other:?}"),
            }
        }
    }
}

/// Every file the definitions make, by name, with its bytes.
fn generated() -> BTreeMap<String, Vec<u8>> {
    let mut files = BTreeMap::new();
    for fixture in definitions() {
        let name = &fixture.name;
        let tree = read(&fixture.input);
        match &fixture.input {
            Input::Xml(text) => {
                files.insert(format!("{name}.xml"), text.clone().into_bytes());
            }
            Input::Stored(tree) => {
                files.insert(format!("{name}.input.json"), json_text(tree).into_bytes());
            }
        }
        let tree_json = serde_json::to_value(&tree).expect("a tree is JSON");
        files.insert(
            format!("{name}.tree.json"),
            json_text(&tree_json).into_bytes(),
        );
        files.insert(
            format!("{name}.canonical.xml"),
            serialize(&tree).into_bytes(),
        );
        files.insert(
            format!("{name}.stored.json"),
            json_text(&to_stored_json(&tree)).into_bytes(),
        );
    }
    files.insert(NAMES.to_owned(), json_text(&names_json()).into_bytes());
    files
}

/// Writes every fixture file and removes any other file in the directory.
fn write_all(dir: &Path) {
    let files = generated();
    fs::create_dir_all(dir).expect("the fixtures directory");
    for entry in fs::read_dir(dir).expect("the fixtures directory") {
        let path = entry.expect("an entry").path();
        let stale = path
            .file_name()
            .and_then(|name| name.to_str())
            .is_none_or(|name| !files.contains_key(name));
        if path.is_file() && stale {
            fs::remove_file(&path).expect("a stale fixture removed");
        }
    }
    for (name, bytes) in &files {
        fs::write(dir.join(name), bytes).expect("a fixture written");
    }
}

/// The files in the fixtures directory, by name, with their bytes.
fn on_disk() -> BTreeMap<String, Vec<u8>> {
    let mut files = BTreeMap::new();
    for entry in fs::read_dir(fixtures()).expect("the fixtures directory") {
        let path = entry.expect("an entry").path();
        if path.is_file() {
            let name = path
                .file_name()
                .and_then(|name| name.to_str())
                .expect("a UTF-8 file name")
                .to_owned();
            files.insert(name, fs::read(&path).expect("a fixture"));
        }
    }
    files
}

#[test]
fn the_fixtures_are_what_the_crate_writes() {
    // DR-0068 (i): the frozen files are the crate's own output for the
    // definitions above, every one of them and nothing else.
    let disk = on_disk();
    let generated = generated();
    let names = |files: &BTreeMap<String, Vec<u8>>| files.keys().cloned().collect::<Vec<_>>();
    assert_eq!(
        names(&disk),
        names(&generated),
        "the fixture files ({UPDATE}=1 writes them)"
    );
    for (name, bytes) in &generated {
        assert!(
            disk.get(name) == Some(bytes),
            "{name} differs from what the crate writes ({UPDATE}=1 writes it)"
        );
    }
}

#[test]
fn names_json_is_the_vocabulary() {
    // DR-0068 (a), (i): `names.json` lists `ref`'s `path` and states that
    // `property` holds a property id (FR-COLLAB-069).
    let text = fs::read_to_string(fixtures().join(NAMES)).expect("names.json");
    let names = read_json(&text);
    assert_eq!(names, names_json());
    let reference = &names["elements"]["ref"]["attributes"];
    assert_eq!(reference["path"]["type"], "string");
    assert_eq!(reference["path"]["emptyIsAbsent"], true);
    assert!(
        reference["property"]["holds"]
            .as_str()
            .is_some_and(|holds| holds.starts_with("a property id"))
    );
}
