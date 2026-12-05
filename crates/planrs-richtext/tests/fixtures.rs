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
//! `<name>.meta.json` states how the fixture is checked, never its name:
//! `input` (`xml` or `stored`), `scope` (`value`, `body`, or `labels`: where
//! its tree lies, for `is_canonical_v1`), `limits` (`root`, `body`, or
//! `label`: what holds the input, nothing, a body's `section`, or a label's
//! `doc`, and so how deep it may nest; the keys of `names.json`'s `depth`), `richText` (whether the input is
//! rich text rather than literal text), and `canonical` (whether its tree
//! is canonical v1).
//!
//! The files are written by this crate, never by hand:
//! `UPDATE_RICHTEXT_FIXTURES=1 scripts/cargo test -p planrs-richtext --test fixtures`
//! writes every file from the definitions below, with `names.json` and the
//! hash manifest `MANIFEST.sha256` that `scripts/check-fixtures.sh` checks
//! (and removes any other file in the directory), before the tests read
//! them.

use std::collections::BTreeMap;
use std::fmt::Write as _;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use planrs_richtext::{
    Embeds, Limits, Node, Parsed, Reference, Scope, conform, from_pm_json, from_pm_json_str,
    from_stored_json, from_stored_json_str, is_canonical_v1, javascript_number_text, literal,
    names_json, parse, references, serialize, to_pm_json, to_stored_json,
};
use serde::Deserialize as _;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

/// Set to `1` to write the fixtures.
const UPDATE: &str = "UPDATE_RICHTEXT_FIXTURES";

/// A value the fixtures' helpers need, or a failure naming what is
/// missing.
trait OrFail<T> {
    fn or_fail(self, what: &str) -> T;
}

impl<T, E: std::fmt::Debug> OrFail<T> for Result<T, E> {
    fn or_fail(self, what: &str) -> T {
        match self {
            Ok(value) => value,
            Err(error) => panic!("{what}: {error:?}"),
        }
    }
}

impl<T> OrFail<T> for Option<T> {
    fn or_fail(self, what: &str) -> T {
        match self {
            Some(value) => value,
            None => panic!("{what}"),
        }
    }
}

const NAMES: &str = "names.json";

/// The hash manifest, which `scripts/check-fixtures.sh` checks.
const MANIFEST: &str = "MANIFEST.sha256";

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

impl Input {
    fn kind(&self) -> &'static str {
        match self {
            Self::Xml(_) => "xml",
            Self::Stored(_) => "stored",
        }
    }
}

/// How deep an input may nest, by what holds it: nothing (a root's own
/// tree), a body's `section`, or a label's `label` and `doc`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Room {
    Root,
    Body,
    Label,
}

impl Room {
    fn limits(self) -> Limits {
        match self {
            Self::Root => Limits::ROOT,
            Self::Body => Limits::BODY,
            Self::Label => Limits::LABEL,
        }
    }

    fn name(self) -> &'static str {
        match self {
            Self::Root => "root",
            Self::Body => "body",
            Self::Label => "label",
        }
    }
}

fn scope_name(scope: Scope) -> &'static str {
    match scope {
        Scope::Value => "value",
        Scope::Body => "body",
        Scope::Labels => "labels",
    }
}

/// How a fixture is checked, as its `<name>.meta.json` states it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Meta {
    /// Where its tree lies, for `is_canonical_v1`.
    scope: Scope,
    /// The limits its input is read under.
    room: Room,
    /// Whether the input is rich text (otherwise literal text).
    rich_text: bool,
    /// Whether its tree is canonical v1.
    canonical: bool,
}

impl Meta {
    /// A value held by a body's section, rich text, canonical.
    const VALUE: Self = Self {
        scope: Scope::Value,
        room: Room::Body,
        rich_text: true,
        canonical: true,
    };

    fn json(self, input: &Input) -> Value {
        json!({
            "input": input.kind(),
            "scope": scope_name(self.scope),
            "limits": self.room.name(),
            "richText": self.rich_text,
            "canonical": self.canonical,
        })
    }

    /// The metadata a `<name>.meta.json` states, and its input's kind.
    fn read(value: &Value) -> (Self, String) {
        let text = |key: &str| value[key].as_str().or_fail(key).to_owned();
        let flag = |key: &str| value[key].as_bool().or_fail(key);
        let scope = Scope::named(&text("scope")).or_fail("scope");
        let room = match text("limits").as_str() {
            "root" => Room::Root,
            "body" => Room::Body,
            "label" => Room::Label,
            other => panic!("limits {other}"),
        };
        let meta = Self {
            scope,
            room,
            rich_text: flag("richText"),
            canonical: flag("canonical"),
        };
        (meta, text("input"))
    }
}

struct Fixture {
    name: String,
    input: Input,
    meta: Meta,
}

impl Fixture {
    /// A page's body root: `section` and `widget` at the top.
    fn body(mut self) -> Self {
        self.meta.scope = Scope::Body;
        self.meta.room = Room::Root;
        self
    }

    /// A page's labels root: `label` at the top.
    fn labels(mut self) -> Self {
        self.meta.scope = Scope::Labels;
        self.meta.room = Room::Root;
        self
    }

    /// A value held by a label's `doc`.
    fn in_label(mut self) -> Self {
        self.meta.room = Room::Label;
        self
    }

    /// Not rich text: it reads as literal text.
    fn literal(mut self) -> Self {
        self.meta.rich_text = false;
        self
    }

    /// Holding content the format does not list, or breaking a content
    /// rule: not canonical.
    fn not_canonical(mut self) -> Self {
        self.meta.canonical = false;
        self
    }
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
        meta: Meta::VALUE,
    }
}

/// A tree in the stored shape.
fn stored(name: &str, tree: Value) -> Fixture {
    Fixture {
        name: name.to_owned(),
        input: Input::Stored(tree),
        meta: Meta::VALUE,
    }
}

/// `depth` arrays, each holding the next.
fn nested(depth: usize) -> Value {
    let mut value = json!([]);
    for _ in 1..depth {
        value = json!([value]);
    }
    value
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
    // Each item starts with its paragraph; the innermost text lies at depth
    // 2 × 48 + 2 = 98.
    let nested_lists = format!(
        "{}{}",
        "<ul><li><p>item</p>".repeat(lists),
        "</li></ul>".repeat(lists)
    );
    // 120 marks nested on one run: mark elements are no level of the tree.
    let mark_keys: Vec<String> = (1..=120).map(|index| format!("x-k{index:03}")).collect();
    let mut nested_marks = String::from("<p>");
    for key in &mark_keys {
        let _ = write!(nested_marks, "<_-{key}>");
    }
    nested_marks.push_str("many marks");
    for key in mark_keys.iter().rev() {
        let _ = write!(nested_marks, "</_-{key}>");
    }
    nested_marks.push_str("</p>");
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
        // An atom keeps the marks it was stored with (none: marks are
        // attributes of text), never those of the text before it: it is
        // spelled outside every mark, and only a `br` keeps a mark open.
        value(
            "mark-atom-keeps-its-own-marks",
            concat!(
                r#"<p><link href="h">x</link><mention label="M" user="u1"/> "#,
                r#"<b>a<mention label="N" user="u2"/>b</b><b>c<ref doc="d1" label="R"/></b> "#,
                r#"<i>d<br/>e<br/></i></p>"#,
            ),
        ),
        // A `br` lies inside a mark exactly when the texts on both sides
        // carry it: followed by the same mark, by unmarked text, by another
        // mark, by an atom, by further `br`s, and at the end.
        value(
            "mark-across-br",
            concat!(
                r#"<p><b>a<br/>c</b> <b>d</b><br/>e <i>f</i><br/><u>g</u> "#,
                r#"<s>h</s><br/><mention label="M" user="u1"/> "#,
                r#"<code>x<br/><br/>y</code> "#,
                // The next text shares an inner mark only: the br keeps
                // open the outermost-first prefix both open, here none.
                r#"<b>j</b><br/><link href="h"><b>k</b></link> <b><i>l</i></b><br/><i>m</i> "#,
                r#"<link href="h"><i>p<br/></i>q<br/></link>r<b>z</b><br/></p>"#,
            ),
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
        ).not_canonical(),
        value(
            "misfit-list-item-without-paragraph",
            r#"<ul><li><h level="1">t</h></li><li><quote><p>q</p></quote></li><li/></ul>"#,
        ).not_canonical(),
        value("misfit-pre-marked", "<pre>a<b>x</b></pre>").not_canonical(),
        value(
            "misfit-inline-between-blocks",
            r#"loose <b>text</b><p>a</p><mention label="A" user="u1"/>"#,
        ).not_canonical(),
        value(
            "misfit-block-in-list",
            "<ul><p>x</p><li><p>y</p></li><hr/></ul>",
        ).not_canonical(),
        value("misfit-li-outside-list", "<li><p>x</p><p>y</p></li>").not_canonical(),
        value(
            "misfit-whitespace-run-between-blocks",
            "<p>a</p>&#x20;&#x9;<p>b</p>",
        ).not_canonical(),
        // A page's body and labels roots.
        value(
            "body-sections-and-widgets",
            concat!(
                r#"<section id="s1" kind="text"><p>a</p><ul><li><p>b</p></li></ul></section>"#,
                r#"<widget id="w1" kind="checklist"/>"#,
                r#"<section id="s2" kind="heading"><h level="2">Title</h></section>"#,
                r#"<widget id="w2" kind="table"/><section id="s3" kind="text"/>"#,
            ),
        ).body(),
        value(
            "body-defaults-left-out",
            r#"<section id="s1"><p>a</p></section><widget id="w1"/>"#,
        ).body(),
        value(
            "body-misfit-heading-section",
            r#"<section id="s1" kind="heading"><p>not a heading</p></section><section id="s2" kind="heading"><h level="1">a</h><h level="1">b</h></section>"#,
        ).body().not_canonical(),
        value(
            "labels-label",
            r#"<label id="e1"><doc><p>Buy <b>milk</b></p></doc></label><label id="e2"><doc/></label>"#,
        ).labels(),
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
        value("nesting-unknown-marks", &nested_marks).not_canonical(),
        // Content another client may store: kept and spelled, never
        // canonical.
        value(
            "unknown-element",
            "<p>a<x-inline>inline <b>bold</b></x-inline>z</p><x-block><p>x</p></x-block><x-empty/>",
        ).not_canonical(),
        value(
            "unknown-attribute",
            r#"<p x-attr="y" x-future="1">a</p><h x-future="2" level="2">t</h><p><mention label="A" x-note="n" user="u1"/></p>"#,
        ).not_canonical(),
        value(
            "unknown-names-escaped",
            r#"<_62>an element named b</_62><x-_C3_A9t_C3_A9 _2Bplus="y" _78mlns="x">été</x-_C3_A9t_C3_A9><_/>"#,
        ).not_canonical(),
        value(
            "unknown-mark-object",
            r#"<p><_-x-sup>2</_-x-sup> <_-x-mark x-color="red" x-k="1">h</_-x-mark></p>"#,
        ).not_canonical(),
        value(
            "unknown-mark-json",
            r#"<p><_--x-k json="true">t</_--x-k><_--x-n json="[1,{&quot;a&quot;:null}]">n</_--x-n><_--x-o json="{&quot;n&quot;:2}">o</_--x-o></p>"#,
        ).not_canonical(),
        value(
            "unknown-mark-json-forbidden",
            r#"<p><_--x-k json="&quot;a\ufffeb\uffff&quot;">x</_--x-k></p>"#,
        ).not_canonical(),
        // A `json` attribute's keys in the order of their bytes, whatever
        // order the input wrote them in.
        value(
            "unknown-mark-json-unsorted-keys",
            r#"<p><_--x-o json="{&quot;b&quot;:1,&quot;a&quot;:{&quot;d&quot;:[2,{&quot;z&quot;:0,&quot;y&quot;:1}],&quot;c&quot;:3},&quot;B&quot;:null}">o</_--x-o></p>"#,
        )
        .not_canonical(),
        // A `json` attribute's numbers are JavaScript numbers: a whole one
        // up to 2^53 - 1 an integer, any other as JSON.stringify spells it.
        value(
            "unknown-mark-json-numbers",
            r#"<p><_--x-n json="[2.0,-0.0,1.5,-2.5e-3,1E2,1e300,1e-7,0.000001,1.5e-7,123456789012345680000,1e21,9007199254740991,9007199254740993,0.1]">n</_--x-n></p>"#,
        )
        .not_canonical(),
        // Keys in the order of their UTF-8 bytes, which is not their UTF-16
        // order: U+FF61 (EF BD A1; FF61) before U+1F600 (F0 9F 98 80; D83D).
        value(
            "unknown-order-utf8-not-utf16",
            concat!(
                r#"<p x-_F0_9F_98_80="2" x-_EF_BD_A1="1">"#,
                r#"<_-x-_F0_9F_98_80><_-x-_EF_BD_A1>marks</_-x-_EF_BD_A1></_-x-_F0_9F_98_80> "#,
                r#"<_-x-m x-_F0_9F_98_80="x" x-_EF_BD_A1="y">a mark's attributes</_-x-m> "#,
                "<_--x-k json=\"{&quot;\u{1F600}&quot;:1,&quot;\u{FF61}&quot;:2}\">json keys</_--x-k></p>",
            ),
        )
        .not_canonical(),
        // A `b--XXXXXXXX` key, what the binding writes for overlapping marks.
        value(
            "unknown-mark-suffixed",
            r#"<p><_-b--aB3_2B_2Fx_3DQ>bold by a suffixed key</_-b--aB3_2B_2Fx_3DQ> <_-link--Zz9 href="h">a link</_-link--Zz9></p>"#,
        ).not_canonical(),
        value(
            "unknown-in-list",
            r#"<ul><x-block x-future="3">loose</x-block><li><p>x</p></li></ul>"#,
        ).not_canonical(),
        // A listed mark spelled as a mark the format does not list (as a
        // document written before it was listed spells it) reads as that
        // listed mark, as its value reads, and is spelled as listed.
        value(
            "tolerated-listed-mark-in-unlisted-spelling",
            r#"<p><_-b>bold</_-b> <_-link href="h">link</_-link> <_--link json="{&quot;href&quot;:&quot;h2&quot;,&quot;title&quot;:null}">json link</_--link> <_--i json="true">wrong type</_--i> <_-color value="nope">no colour</_-color></p>"#,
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
            r#"<p><b><link href="h">x</link></b><i><b>y</b></i><s><i>z</i></s></p>"#,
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
        ).not_canonical(),
        // Numbers read from the stored shape as JavaScript holds them: a
        // whole double as an integer, an integer past 2^53 - 1 as the
        // nearest double, so the tree spells back as itself.
        stored(
            "unknown-stored-whole-floats",
            json!([{ "element": "p", "children": [{ "text": [
                { "insert": "n", "attributes": { "x-n": [2.0, 3_000_000_000.0, 1.5, 9_007_199_254_740_993_u64] } },
            ] }] }]),
        )
        .not_canonical(),
        // A json attribute's JSON nests at most 127 arrays and objects (the
        // JSON reader's limit, which a JavaScript reader must keep too).
        value(
            "unknown-mark-json-nested-127",
            &format!(
                r#"<p><_--x-n json="{}{}">x</_--x-n></p>"#,
                "[".repeat(127),
                "]".repeat(127)
            ),
        )
        .not_canonical(),
        // A stored mark's or attribute's value nested past 127 arrays and
        // objects is not read: the mark reads as no mark, the attribute as
        // absent; at 127 both are kept.
        stored(
            "unknown-stored-values-nested-too-deep",
            json!([{ "element": "p", "attrs": { "x-ok": nested(127), "x-deep": nested(128) }, "children": [{ "text": [
                { "insert": "a", "attributes": { "x-k": nested(127) } },
                { "insert": "b", "attributes": { "x-n": nested(128), "b": {} } },
            ] }] }]),
        )
        .not_canonical(),
        // Not rich text: literal text, as a writer stores it.
        raw(
            "literal-plain-text",
            "just text\nwith two lines & <angle> brackets",
        ).literal(),
        raw("literal-html", "<p>Some <b>HTML</b></p>").literal(),
        raw(
            "literal-other-version",
            r#"<rich-text v="2"><p>x</p></rich-text>"#,
        ).literal(),
        raw(
            "literal-extra-root-attribute",
            r#"<rich-text v="1" x="y"><p>x</p></rich-text>"#,
        ).literal(),
        raw(
            "literal-unclosed",
            r#"<rich-text v="1"><p>open</rich-text>"#,
        ).literal(),
        raw(
            "literal-comment",
            r#"<rich-text v="1"><!-- c --><p>x</p></rich-text>"#,
        ).literal(),
        raw(
            "literal-cdata",
            r#"<rich-text v="1"><p><![CDATA[x]]></p></rich-text>"#,
        ).literal(),
        raw(
            "literal-bad-entity",
            r#"<rich-text v="1"><p>&nbsp;</p></rich-text>"#,
        ).literal(),
        raw(
            "literal-forbidden-reference",
            r#"<rich-text v="1"><p>a&#x1;b</p></rich-text>"#,
        ).literal(),
        raw(
            "literal-forbidden-character",
            "<rich-text v=\"1\"><p>a\u{1}b</p></rich-text>",
        ).literal(),
        raw(
            "literal-name-not-canonical",
            r#"<rich-text v="1"><_70>x</_70></rich-text>"#,
        ).literal(),
        value("literal-too-deep", &quotes(DEEPEST_QUOTES + 1)).literal(),
        // Added after package 2's review.
        // A `path` at the segment limit, past it, and ending in a lone `~`.
        value(
            "atom-ref-path-limits",
            &format!(
                r#"<p><ref doc="d1" label="32" path="{}" property="p1"/><ref doc="d1" label="33" path="{}" property="p1"/><ref doc="d1" label="Tilde" path="/a~" property="p1"/></p>"#,
                "/k".repeat(32),
                "/k".repeat(33),
            ),
        ),
        // Required attributes missing or empty.
        value(
            "misfit-mention-without-user",
            r#"<p><mention label="A"/><mention label="B" user=""/></p>"#,
        )
        .not_canonical(),
        value(
            "misfit-ref-without-doc",
            r#"<p><ref label="A"/><ref doc="" label="B" property="p1"/></p>"#,
        )
        .not_canonical(),
        value(
            "body-misfit-without-ids",
            r#"<section kind="text"><p>a</p></section><section id="" kind="text"/><widget kind="table"/>"#,
        )
        .body()
        .not_canonical(),
        value(
            "labels-misfit-without-id",
            r#"<label><doc><p>x</p></doc></label><label id=""><doc/></label>"#,
        )
        .labels()
        .not_canonical(),
        // Body and labels roots holding what they may not.
        value("labels-misfit-label-without-doc", r#"<label id="e1"/>"#)
            .labels()
            .not_canonical(),
        value(
            "labels-misfit-label-with-two-docs",
            r#"<label id="e1"><doc><p>a</p></doc><doc><p>b</p></doc></label>"#,
        )
        .labels()
        .not_canonical(),
        value(
            "labels-misfit-doc-with-attribute",
            r#"<label id="e1"><doc x="1"><p>a</p></doc></label>"#,
        )
        .labels()
        .not_canonical(),
        value(
            "labels-misfit-block-in-root",
            r#"<p>loose</p><label id="e1"><doc/></label>"#,
        )
        .labels()
        .not_canonical(),
        value(
            "body-misfit-widget-with-children",
            r#"<widget id="w1" kind="table"><p>x</p></widget>"#,
        )
        .body()
        .not_canonical(),
        value(
            "body-misfit-block-in-root",
            r#"<p>loose</p><section id="s1" kind="text"/>"#,
        )
        .body()
        .not_canonical(),
        // Content rules broken.
        value(
            "misfit-container-in-value",
            r#"<section id="s1" kind="text"><p>a</p></section><doc><p>b</p></doc><widget id="w1" kind="table"/>"#,
        )
        .not_canonical(),
        value(
            "misfit-block-in-paragraph",
            "<p>a<p>b</p></p><p><ul><li><p>x</p></li></ul></p>",
        )
        .not_canonical(),
        value(
            "misfit-children-in-empty-elements",
            r#"<p>a<br>x</br>b<mention label="M" user="u1">y</mention><ref doc="d1" label="R"><b>z</b></ref></p><hr><p>in hr</p></hr>"#,
        )
        .not_canonical(),
        value(
            "misfit-element-in-pre",
            r#"<pre>a<br/>b<mention label="M" user="u1"/></pre>"#,
        )
        .not_canonical(),
        // Order: the format's marks first, then the others by the bytes of
        // their stored key, whatever prefix spells them; attributes by the
        // bytes of their stored name, not of their spelling.
        value(
            "unknown-marks-out-of-order",
            "<p><_-x-zz><_-x-aa><s><b>x</b></s></_-x-aa></_-x-zz> <_-x-_C3_A9><_-x-b2>y</_-x-b2></_-x-_C3_A9></p>",
        )
        .not_canonical(),
        value(
            "unknown-marks-mixed-prefixes",
            r#"<p><_--x-n json="1"><i><_-x-m x-a="1"><link href="h">x</link></_-x-m></i></_--x-n></p>"#,
        )
        .not_canonical(),
        value(
            "unknown-attribute-order-by-stored-bytes",
            r#"<p x-A="1" x-b="2" x-_C3_A9="3" _2Dx="4">t</p>"#,
        )
        .not_canonical(),
        // Name escapes: a leading digit or `-`, `_` itself, `XML` in upper
        // case, an empty mark key, and a mark key starting with `-`.
        value(
            "unknown-names-escaped-more",
            r#"<p><_-_2Dk>dash key</_-_2Dk> <_->empty key</_-></p><_39x/><_2Dx/><a_5Fb/><_5Fx/><_58MLthing _58mLns="1"/>"#,
        )
        .not_canonical(),
        raw(
            "literal-name-lower-case-hex",
            r#"<rich-text v="1"><a_5fb/></rich-text>"#,
        )
        .literal(),
        // Integers: leading zeros read; a sign, a space, or a value past the
        // maximum reads as the default.
        value(
            "tolerated-integer-spellings",
            concat!(
                r#"<h level="02">a</h><h level="+2">b</h><h level=" 2">c</h>"#,
                r#"<h level="00000000000000000003">twenty digits, zero-padded</h>"#,
                r#"<h level="-0">minus zero</h>"#,
                r#"<ol start="00"><li><p>x</p></li></ol>"#,
                r#"<ol start="9007199254740992"><li><p>y</p></li></ol>"#,
                r#"<ol start="000000000000000000000009007199254740991"><li><p>z</p></li></ol>"#,
                r#"<ol start="10000000000000000000"><li><p>twenty significant digits</p></li></ol>"#,
            ),
        ),
        // Whitespace: kept in an element the format does not list, not
        // read where a `section`, a `label`, a `doc`, or a list holds
        // blocks.
        value(
            "unknown-element-whitespace",
            "<x-block>  <p>x</p>\n</x-block><p>a<x-inline> b </x-inline></p>",
        )
        .not_canonical(),
        value(
            "body-whitespace-formatting",
            "\n<section id=\"s1\" kind=\"text\">\n  <p>a</p>\n</section>\n<widget id=\"w1\" kind=\"checklist\"/>\n",
        )
        .body(),
        value(
            "labels-whitespace-formatting",
            "\n<label id=\"e1\">\n  <doc>\n    <p>a</p>\n  </doc>\n</label>\n",
        )
        .labels(),
        value(
            "whitespace-in-list",
            "<ol start=\"1\">\n  <li>\n    <p>a</p>\n  </li>\n</ol>",
        ),
        // Whitespace-only text by what holds it: not read where the holder's
        // `holds` is neither inline nor text (a list, an item, a quote, an
        // element that holds nothing), read as text in a `p`, an `h`, and a
        // `pre`.
        value(
            "whitespace-by-holder",
            concat!(
                "<ul> <li> <p> a </p> </li>\t</ul><quote>\n<p>b</p>\r\n</quote><hr> </hr>",
                r#"<p><br> </br><mention label="M" user="u1"> </mention> </p><h level="1"> </h><pre> </pre>"#,
            ),
        ),
        // Inputs that are not rich text.
        raw(
            "literal-xml-declaration",
            r#"<?xml version="1.0"?><rich-text v="1"><p>x</p></rich-text>"#,
        )
        .literal(),
        raw(
            "literal-processing-instruction",
            r#"<rich-text v="1"><?pi x?><p>x</p></rich-text>"#,
        )
        .literal(),
        raw(
            "literal-doctype",
            r#"<!DOCTYPE rich-text><rich-text v="1"><p>x</p></rich-text>"#,
        )
        .literal(),
        raw(
            "literal-text-after-root",
            r#"<rich-text v="1"><p>x</p></rich-text>tail"#,
        )
        .literal(),
        raw(
            "literal-duplicate-attribute",
            r#"<rich-text v="1"><p align="center" align="right">x</p></rich-text>"#,
        )
        .literal(),
        raw(
            "literal-surrogate-reference",
            r#"<rich-text v="1"><p>&#xD800;</p></rich-text>"#,
        )
        .literal(),
        raw("literal-empty-string", "").literal(),
        // A json attribute past what JSON reads: a number past the double
        // range, and JSON nested past 127 arrays and objects.
        raw(
            "literal-json-number-out-of-range",
            r#"<rich-text v="1"><p><_--x-n json="1e400">x</_--x-n></p></rich-text>"#,
        )
        .literal(),
        raw(
            "literal-json-nested-too-deep",
            &format!(
                r#"<rich-text v="1"><p><_--x-n json="{}{}">x</_--x-n></p></rich-text>"#,
                "[".repeat(128),
                "]".repeat(128)
            ),
        )
        .literal(),
        // A json attribute holding a string escape of a lone surrogate.
        raw(
            "literal-json-lone-surrogate",
            r#"<rich-text v="1"><p><_--x-k json="&quot;a\ud800b&quot;">x</_--x-k></p></rich-text>"#,
        )
        .literal(),
        // An unlisted mark spelled other than canonically: `_--` with a
        // value that is an object of strings (spelled `_-`), `_--` without
        // its `json` attribute, and `_--` with JSON that does not read.
        raw(
            "literal-json-mark-object-of-strings",
            r#"<rich-text v="1"><p><_--x-k json="{&quot;a&quot;:&quot;b&quot;}">x</_--x-k></p></rich-text>"#,
        )
        .literal(),
        raw(
            "literal-json-mark-without-json",
            r#"<rich-text v="1"><p><_--x-k>x</_--x-k></p></rich-text>"#,
        )
        .literal(),
        raw(
            "literal-json-mark-invalid-json",
            r#"<rich-text v="1"><p><_--x-k json="nope">x</_--x-k></p></rich-text>"#,
        )
        .literal(),
        // An end tag repeats its start tag as written: `<_-b>` read as the
        // listed `b` still ends with `</_-b>`.
        raw(
            "literal-end-tag-not-start-tag",
            r#"<rich-text v="1"><p><_-b>x</b></p></rich-text>"#,
        )
        .literal(),
        // A mark spans the text inside it, whatever elements lie in it:
        // block content inside reads as those blocks, their text marked (so
        // an element named like a mark listed later reads as that mark).
        value(
            "tolerated-mark-over-blocks",
            "<b><p>x</p><ul><li><p>y</p></li></ul></b><i><p>z</p><quote><p>w</p></quote></i>",
        ),
        // Whitespace-only text inside a mark is judged by the element
        // around the mark: where that element holds blocks, it is
        // formatting.
        value(
            "tolerated-mark-over-whitespace-and-blocks",
            "<b> <p>x</p>\n\t<ul><li><p>y</p></li></ul> </b><quote><i>\n<p>z</p>\r\n</i></quote>",
        ),
        // Text inside a mark, loose beside a block, stays loose text in
        // the tree, carrying the mark: a misfit, which readers and conform
        // take as a paragraph of its own.
        value(
            "misfit-mark-over-loose-text-and-block",
            "<b>loose<p>x</p>tail</b><quote><i>a<p>b</p></i></quote>",
        )
        .not_canonical(),
        // An element the format does not list inside a mark is a child of
        // the element around the mark, as if the mark were not there,
        // holding no mark itself; the text inside it carries the mark.
        value(
            "unknown-element-in-mark",
            "<b><x-block>t</x-block><p>x</p></b><p><i>a<x-inline>b</x-inline>c</i></p>",
        )
        .not_canonical(),
        // A mark the format does not list over a block spans the text
        // inside it, as a listed one does.
        value(
            "unknown-mark-over-blocks",
            r#"<_-x-m x-a="1"><p>x</p></_-x-m>"#,
        )
        .not_canonical(),
        // Whitespace-only text inside a mark where the element around the
        // mark holds inline content, or is one the format does not list,
        // is text, kept and marked.
        value("whitespace-in-mark-kept", "<p><b> </b></p>"),
        value(
            "unknown-element-whitespace-in-mark-kept",
            "<x-block><b> </b></x-block>",
        )
        .not_canonical(),
        // A marked whitespace run between blocks: raw, it is formatting
        // and not read; as character references, it is loose text carrying
        // the mark, a misfit.
        value(
            "tolerated-marked-whitespace-between-blocks",
            "<p>a</p><b> </b><p>b</p><i>\n\t</i><p>c</p>",
        ),
        value(
            "misfit-marked-whitespace-run-between-blocks",
            "<p>a</p><b>&#x20;&#x9;</b><p>b</p>",
        )
        .not_canonical(),
        // A mark around list items spans the text inside them.
        value(
            "tolerated-mark-around-list-items",
            r#"<ul><b><li><p>x</p></li><li><p>y</p></li></b></ul><ol start="1"><i><li><p>z</p></li></i></ol>"#,
        ),
        // A mark of the wrong type over blocks reads as no mark, whatever
        // it spans.
        value(
            "tolerated-wrong-type-mark-over-blocks",
            concat!(
                r#"<color value="red"><p>x</p></color>"#,
                r#"<link title="t"><ul><li><p>y</p></li></ul></link>"#,
                r#"<_--i json="1"><quote><p>z</p></quote></_--i>"#,
            ),
        ),
        // Depth: the label's limit, and too deep only as it reads (text
        // loose in a list reads two levels deeper, as an item's paragraph).
        value("nesting-quotes-deepest-in-label", &quotes(DEEPEST_QUOTES - 1)).in_label(),
        value("literal-too-deep-in-label", &quotes(DEEPEST_QUOTES)).in_label().literal(),
        value(
            "literal-too-deep-as-it-reads",
            &format!(
                "{}<ul>loose</ul>{}",
                "<quote>".repeat(DEEPEST_QUOTES - 1),
                "</quote>".repeat(DEEPEST_QUOTES - 1)
            ),
        )
        .literal(),
        // An empty `href` is a link to nothing, kept as written.
        value("mark-link-empty-href", r#"<p><link href="">x</link></p>"#),
        // A character XML forbids in an attribute the format does not list.
        stored(
            "unknown-forbidden-character-in-attribute",
            json!([{ "element": "p", "attrs": { "x-future": "a\u{1}b" }, "children": [{ "text": [{ "insert": "t" }] }] }]),
        )
        .not_canonical(),
    ]
}

/// JSON as the fixtures write it: pretty (two spaces), the keys of each
/// object in the order of their bytes, a line break at the end, and
/// numbers spelled by the crate, never by `serde_json`'s float formatter:
/// an integer in decimal, any other as JavaScript spells it
/// ([`javascript_number_text`]), with `.0` after a spelling of only digits
/// so that it reads back as a double. A value read back is the value
/// written.
fn json_text(value: &Value) -> String {
    fn number(out: &mut String, number: &serde_json::Number) {
        if number.is_f64() {
            let float = number.as_f64().unwrap_or(0.0);
            let spelled = serde_json::Number::from_f64(float).map_or_else(
                || "0".to_owned(),
                |double| {
                    // `javascript_number_text` holds a safe whole double
                    // as an integer; spell the double itself.
                    let text = javascript_number_text(&double);
                    if text.contains(['.', 'e']) {
                        text
                    } else {
                        format!("{text}.0")
                    }
                },
            );
            out.push_str(&spelled);
        } else {
            out.push_str(&number.to_string());
        }
    }
    fn write(out: &mut String, value: &Value, indent: usize) {
        let pad = |out: &mut String, depth: usize| {
            out.push('\n');
            out.push_str(&"  ".repeat(depth));
        };
        match value {
            Value::Object(object) if !object.is_empty() => {
                let mut keys: Vec<&String> = object.keys().collect();
                keys.sort_unstable();
                out.push('{');
                for (index, key) in keys.into_iter().enumerate() {
                    if index > 0 {
                        out.push(',');
                    }
                    pad(out, indent + 1);
                    out.push_str(&serde_json::to_string(key).or_fail("a key"));
                    out.push_str(": ");
                    write(out, &object[key.as_str()], indent + 1);
                }
                pad(out, indent);
                out.push('}');
            }
            Value::Array(items) if !items.is_empty() => {
                out.push('[');
                for (index, item) in items.iter().enumerate() {
                    if index > 0 {
                        out.push(',');
                    }
                    pad(out, indent + 1);
                    write(out, item, indent + 1);
                }
                pad(out, indent);
                out.push(']');
            }
            Value::Number(value) => number(out, value),
            other => out.push_str(&serde_json::to_string(other).or_fail("JSON")),
        }
    }
    let mut text = String::new();
    write(&mut text, value, 0);
    text.push('\n');
    text
}

/// Reads JSON however deep it nests: the deepest fixtures nest past
/// `serde_json`'s default limit.
fn read_json(text: &str) -> Value {
    let mut reader = serde_json::Deserializer::from_str(text);
    reader.disable_recursion_limit();
    Value::deserialize(&mut reader).or_fail("JSON")
}

/// What a string reads as: the parsed tree, or the value of the literal
/// text when it is not rich text.
fn read_text(text: &str, limits: Limits) -> Vec<Node> {
    match parse(text, limits) {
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
fn read(input: &Input, limits: Limits) -> Vec<Node> {
    match input {
        Input::Xml(text) => read_text(text, limits),
        Input::Stored(tree) => {
            let stored = from_stored_json(tree).or_fail("a stored tree");
            match parse(&serialize(&stored), limits) {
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
        let tree = read(&fixture.input, fixture.meta.room.limits());
        files.insert(
            format!("{name}.meta.json"),
            json_text(&fixture.meta.json(&fixture.input)).into_bytes(),
        );
        match &fixture.input {
            Input::Xml(text) => {
                files.insert(format!("{name}.xml"), text.clone().into_bytes());
            }
            Input::Stored(tree) => {
                files.insert(format!("{name}.input.json"), json_text(tree).into_bytes());
            }
        }
        let tree_json = serde_json::to_value(&tree).or_fail("a tree is JSON");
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
    let manifest = manifest(&files);
    files.insert(MANIFEST.to_owned(), manifest.into_bytes());
    files
}

/// The hash manifest of files: `<sha256>  <file>` for each, as `sha256sum`
/// writes and checks it, the manifest itself left out.
fn manifest(files: &BTreeMap<String, Vec<u8>>) -> String {
    let mut out = String::new();
    for (name, bytes) in files {
        if name != MANIFEST {
            for byte in Sha256::digest(bytes) {
                let _ = write!(out, "{byte:02x}");
            }
            let _ = writeln!(out, "  {name}");
        }
    }
    out
}

/// Writes every fixture file and removes any other file in the directory.
fn write_all(dir: &Path) {
    let files = generated();
    fs::create_dir_all(dir).or_fail("the fixtures directory");
    for entry in fs::read_dir(dir).or_fail("the fixtures directory") {
        let path = entry.or_fail("an entry").path();
        let stale = path
            .file_name()
            .and_then(|name| name.to_str())
            .is_none_or(|name| !files.contains_key(name));
        if path.is_file() && stale {
            fs::remove_file(&path).or_fail("a stale fixture removed");
        }
    }
    // The manifest last, so an interrupted write leaves it disagreeing
    // with the files rather than vouching for them.
    for (name, bytes) in files.iter().filter(|(name, _)| *name != MANIFEST) {
        fs::write(dir.join(name), bytes).or_fail("a fixture written");
    }
    if let Some(manifest) = files.get(MANIFEST) {
        fs::write(dir.join(MANIFEST), manifest).or_fail("the manifest written");
    }
}

/// The files in the fixtures directory, by name, with their bytes.
fn on_disk() -> BTreeMap<String, Vec<u8>> {
    let mut files = BTreeMap::new();
    for entry in fs::read_dir(fixtures()).or_fail("the fixtures directory") {
        let path = entry.or_fail("an entry").path();
        if path.is_file() {
            let name = path
                .file_name()
                .and_then(|name| name.to_str())
                .or_fail("a UTF-8 file name")
                .to_owned();
            files.insert(name, fs::read(&path).or_fail("a fixture"));
        }
    }
    files
}

/// A fixture as frozen: its metadata, its input, and its outputs, read
/// from its files.
struct Frozen {
    name: String,
    meta: Meta,
    input: Input,
    tree: Value,
    canonical: String,
    stored: Value,
}

impl Frozen {
    fn limits(&self) -> Limits {
        self.meta.room.limits()
    }
}

/// Every fixture in the directory, by its `.meta.json`.
fn frozen() -> Vec<Frozen> {
    let files = on_disk();
    let text = |name: &str| {
        String::from_utf8(
            files
                .get(name)
                .unwrap_or_else(|| panic!("{name} is missing"))
                .clone(),
        )
        .or_fail("UTF-8")
    };
    let found: Vec<Frozen> = files
        .keys()
        .filter_map(|file| file.strip_suffix(".meta.json"))
        .map(|name| {
            let (meta, kind) = Meta::read(&read_json(&text(&format!("{name}.meta.json"))));
            let xml = format!("{name}.xml");
            let stored = format!("{name}.input.json");
            let input = match (
                kind.as_str(),
                files.contains_key(&xml),
                files.contains_key(&stored),
            ) {
                ("xml", true, false) => Input::Xml(text(&xml)),
                ("stored", false, true) => Input::Stored(read_json(&text(&stored))),
                _ => panic!("{name}: its input is not the one its metadata names"),
            };
            Frozen {
                name: name.to_owned(),
                meta,
                input,
                tree: read_json(&text(&format!("{name}.tree.json"))),
                canonical: text(&format!("{name}.canonical.xml")),
                stored: read_json(&text(&format!("{name}.stored.json"))),
            }
        })
        .collect();
    // Every fixture is found by its metadata: one whose `.meta.json` is
    // missing fails here rather than going unchecked.
    let trees: Vec<&str> = files
        .keys()
        .filter_map(|file| file.strip_suffix(".tree.json"))
        .collect();
    let metas: Vec<&str> = found.iter().map(|fixture| fixture.name.as_str()).collect();
    assert_eq!(metas, trees, "each fixture has its .meta.json");
    assert!(!found.is_empty(), "the fixtures are found");
    found
}

/// The tree a fixture's `.tree.json` holds.
fn golden(fixture: &Frozen) -> Vec<Node> {
    serde_json::from_value(fixture.tree.clone()).or_fail("a tree")
}

#[test]
fn every_fixture_reads_as_its_tree() {
    // DR-0068 (i): a fixture's `.tree.json` is what its input reads as,
    // under the limits its metadata names, and the input is rich text
    // exactly when its metadata says so.
    for fixture in frozen() {
        let name = &fixture.name;
        let tree = read(&fixture.input, fixture.limits());
        assert_eq!(
            serde_json::to_value(&tree).or_fail("JSON"),
            fixture.tree,
            "{name}"
        );
        assert_eq!(golden(&fixture), tree, "{name}");
        let rich_text = match &fixture.input {
            Input::Xml(text) => matches!(parse(text, fixture.limits()), Ok(Parsed::RichText(_))),
            Input::Stored(_) => true,
        };
        assert_eq!(rich_text, fixture.meta.rich_text, "{name}: richText");
        // `limits` names a key of names.json's `depth`, and its depth, and
        // the crate finds the limits and the scope by their names.
        assert_eq!(
            names_json()["depth"][fixture.meta.room.name()],
            fixture.limits().max_depth,
            "{name}: limits"
        );
        assert_eq!(
            Limits::named(fixture.meta.room.name()),
            Some(fixture.limits()),
            "{name}: limits by name"
        );
        assert_eq!(
            Scope::named(scope_name(fixture.meta.scope)),
            Some(fixture.meta.scope),
            "{name}: scope by name"
        );
    }
}

#[test]
fn every_fixture_reads_from_its_json_text() {
    // DR-0068 (b): a tree and the editor's JSON read from their text, as a
    // browser hands them through WASM: bounded, yet never short of the
    // deepest tree a value may hold (`nesting-quotes-deepest`,
    // `nesting-lists-deep`, `unknown-mark-json-nested-127`).
    let text = |file: &str| fs::read_to_string(fixtures().join(file)).or_fail(file);
    for fixture in frozen() {
        let name = &fixture.name;
        let tree = golden(&fixture);
        for file in [format!("{name}.tree.json"), format!("{name}.stored.json")] {
            assert_eq!(
                from_stored_json_str(&text(&file), Embeds::Refuse).as_ref(),
                Ok(&tree),
                "{file}"
            );
        }
        if let Input::Stored(input) = &fixture.input {
            let file = format!("{name}.input.json");
            assert_eq!(
                from_stored_json_str(&text(&file), Embeds::Skip),
                from_stored_json(input),
                "{file}"
            );
        }
        if fixture.meta.scope == Scope::Value {
            let json = serde_json::to_string(&to_pm_json(&tree)).or_fail("JSON");
            assert_eq!(
                from_pm_json_str(&json, fixture.limits()),
                Ok(conform(&tree)),
                "{name}: its ProseMirror JSON text"
            );
        }
    }
}

#[test]
fn every_fixture_spells_its_canonical_form_and_reads_it_back() {
    // DR-0068 (i): canonical → tree → canonical, and tree → canonical →
    // tree, are the identity for every fixture.
    for fixture in frozen() {
        let name = &fixture.name;
        let tree = golden(&fixture);
        assert_eq!(serialize(&tree), fixture.canonical, "{name}");
        let back = read_text(&fixture.canonical, fixture.limits());
        assert_eq!(back, tree, "{name}: the canonical form reads as the tree");
        assert_eq!(serialize(&back), fixture.canonical, "{name}");
    }
}

#[test]
fn every_fixture_is_its_stored_json_and_back() {
    // DR-0068 (i): `.stored.json` is the Yjs tree as stored, and reads back
    // as the tree.
    for fixture in frozen() {
        let name = &fixture.name;
        let tree = golden(&fixture);
        assert_eq!(to_stored_json(&tree), fixture.stored, "{name}");
        assert_eq!(
            from_stored_json(&fixture.stored).as_ref(),
            Ok(&tree),
            "{name}"
        );
    }
}

#[test]
fn the_canonical_fixtures_are_canonical_v1() {
    // DR-0068 (b), (i): the validator, in the scope the metadata names,
    // holds exactly for the fixtures it calls canonical; what a value
    // conforms to holds it.
    for fixture in frozen() {
        let name = &fixture.name;
        let tree = golden(&fixture);
        assert_eq!(
            is_canonical_v1(&tree, fixture.meta.scope),
            fixture.meta.canonical,
            "{name}: is_canonical_v1"
        );
        if fixture.meta.scope == Scope::Value {
            let conformed = conform(&tree);
            assert!(is_canonical_v1(&conformed, Scope::Value), "{name}");
            if fixture.meta.canonical {
                assert_eq!(conformed, tree, "{name}: conform keeps a canonical value");
            }
        }
    }
}

#[test]
fn every_value_fixture_reads_back_from_its_pm_json() {
    // DR-0068 (b): the editor's JSON of a value reads back as what the value
    // conforms to.
    for fixture in frozen() {
        if fixture.meta.scope != Scope::Value {
            continue;
        }
        let tree = golden(&fixture);
        assert_eq!(
            from_pm_json(&to_pm_json(&tree), fixture.limits()),
            Ok(conform(&tree)),
            "{}",
            fixture.name
        );
    }
}

#[test]
fn the_ref_fixtures_carry_their_paths() {
    // FR-COLLAB-069: a ref to a property with and without `path`, an empty
    // one absent; FR-COLLAB-077: each distinct page, block, property, and
    // path once.
    let by_name: BTreeMap<String, Vec<Node>> = frozen()
        .iter()
        .map(|fixture| (fixture.name.clone(), golden(fixture)))
        .collect();
    let reference = |property: &str, path: Option<&str>, section: Option<&str>| Reference {
        doc: "d1".into(),
        section: section.map(Into::into),
        property: Some(property.into()),
        path: path.map(Into::into),
    };
    assert_eq!(
        references(&by_name["atom-ref-path"]),
        vec![
            reference("p1", None, None),
            reference("p1", Some("/address/city"), None),
            reference("p2", Some("/k"), Some("b1")),
        ]
    );
    assert_eq!(
        references(&by_name["atom-ref-path-escaped"])
            .iter()
            .map(Reference::keys)
            .collect::<Vec<_>>(),
        vec![
            Some(vec!["a/b".to_owned(), "~c".to_owned()]),
            Some(vec![String::new()]),
        ]
    );
    let malformed = references(&by_name["atom-ref-path-malformed"]);
    assert_eq!(malformed.len(), 3);
    assert!(malformed.iter().all(|reference| reference.keys().is_none()));
    assert_eq!(
        references(&by_name["tolerated-ref-path-empty"]),
        vec![reference("p1", None, None)]
    );
    // 32 segments name a value; 33, or a `~` at the end, name none.
    assert_eq!(
        references(&by_name["atom-ref-path-limits"])
            .iter()
            .map(|reference| reference.keys().map(|keys| keys.len()))
            .collect::<Vec<_>>(),
        vec![Some(32), None, None]
    );
    let without_property = references(&by_name["atom-ref-path-without-property"]);
    assert_eq!(without_property.len(), 1);
    assert_eq!(without_property[0].path, None);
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
fn the_manifest_lists_every_fixture_file_with_its_hash() {
    // DR-0068 (i): `MANIFEST.sha256` lists every file of the directory but
    // itself, each with its SHA-256, and nothing else.
    let disk = on_disk();
    let listed = String::from_utf8(disk.get(MANIFEST).or_fail(MANIFEST).clone()).or_fail("UTF-8");
    assert_eq!(listed, manifest(&disk));
    assert_eq!(listed.lines().count(), disk.len() - 1);
}

#[test]
fn names_json_is_the_vocabulary() {
    // DR-0068 (a), (i): `names.json` lists `ref`'s `path` and states that
    // `property` holds a property id (FR-COLLAB-069).
    let text = fs::read_to_string(fixtures().join(NAMES)).or_fail("names.json");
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
