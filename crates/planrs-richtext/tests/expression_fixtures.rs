//! The fixtures of the expression format, version 1 (DR-0074 decision 1),
//! in `fixtures/expression/v1/`, and the generator that writes them, in
//! DR-0068 (i)'s layout.
//!
//! A fixture is an input, `<name>.xml` (any string a stored expression
//! may hold), and `<name>.meta.json`, which states how it reads, never its
//! name: `reads` (`document`, or `newer` or `damaged` when it is not
//! understood, `FR-AUTO-208`, `FR-AUTO-215`) and `canonical` (whether the
//! input is the canonical form of what it reads as). Beside an input that
//! reads as a document are what the crate makes of it: `<name>.tree.json`
//! (the tree, each node as its attributes), `<name>.canonical.xml` (the
//! canonical writer's form), and `<name>.pm.json` (the field's
//! `ProseMirror` JSON). `names.json` is the format ([`names_json`]).
//!
//! The files are written by this crate, never by hand:
//! `UPDATE_EXPRESSION_FIXTURES=1 scripts/cargo test -p planrs-richtext --test expression_fixtures`
//! writes every file from the definitions below, with `names.json` and the
//! hash manifest `MANIFEST.sha256` that `scripts/check-fixtures.sh` checks
//! (and removes any other file in the directory), before the tests read
//! them. The manifest is not append-only until DR-0074's package E4
//! freezes the format.

use std::collections::BTreeMap;
use std::fmt::Write as _;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use planrs_richtext::expression::{
    Expression, NotUnderstood, ReadError, from_pm_json, from_tree_json, names_json, read,
    to_pm_json, to_tree_json, write,
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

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

/// Set to `1` to write the fixtures.
const UPDATE: &str = "UPDATE_EXPRESSION_FIXTURES";

const NAMES: &str = "names.json";

/// The hash manifest, which `scripts/check-fixtures.sh` checks.
const MANIFEST: &str = "MANIFEST.sha256";

const DOC: &str = "0190a000-0000-7000-8000-00000000d0c1";
const STATUS: &str = "0190a000-0000-7000-8000-00000000a001";
const ASSIGNEES: &str = "0190a000-0000-7000-8000-00000000a002";
const NOTES: &str = "0190a000-0000-7000-8000-00000000a003";
const PROGRESS: &str = "0190a000-0000-7000-8000-00000000a004";
const TASKS: &str = "0190a000-0000-7000-8000-0000000b10c1";
const ROW: &str = "0190a000-0000-7000-8000-000000000a01";
const COLUMN: &str = "0190a000-0000-7000-8000-00000000c011";
const ANA: &str = "0190a000-0000-7000-8000-0000000000a1";
const PLUGIN: &str = "0190a000-0000-7000-8000-00000000f001";

/// The fixtures directory of version 1.
fn dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/expression/v1")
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

/// How an input reads.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Reads {
    Document,
    Newer,
    Damaged,
}

impl Reads {
    const fn name(self) -> &'static str {
        match self {
            Self::Document => "document",
            Self::Newer => "newer",
            Self::Damaged => "damaged",
        }
    }

    fn named(name: &str) -> Self {
        match name {
            "document" => Self::Document,
            "newer" => Self::Newer,
            "damaged" => Self::Damaged,
            other => panic!("reads {other}"),
        }
    }

    /// What reading an input gives, as a fixture states it.
    fn of(read: &Result<Expression, ReadError>) -> Self {
        match read {
            Ok(_) => Self::Document,
            Err(ReadError::NotUnderstood(NotUnderstood::Newer)) => Self::Newer,
            Err(ReadError::NotUnderstood(NotUnderstood::Damaged)) => Self::Damaged,
            Err(ReadError::TooLarge) => panic!("a fixture is too large"),
        }
    }
}

struct Fixture {
    name: &'static str,
    input: String,
}

fn fixture(name: &'static str, input: impl Into<String>) -> Fixture {
    Fixture {
        name,
        input: input.into(),
    }
}

/// `inner` in a version 1 root.
fn doc(inner: &str) -> String {
    format!("<expression v=\"1\">{inner}</expression>")
}

/// A `value` of a property of the page, with `of` when given.
fn property(id: &str, of: Option<&str>) -> String {
    let of = of.map_or_else(String::new, |of| format!(" of=\"{of}\""));
    format!("<value doc=\"{DOC}\"{of} property=\"{id}\"/>")
}

fn user(id: &str) -> String {
    format!("<user id=\"{id}\"/>")
}

fn plugin(id: &str) -> String {
    format!("<plugin id=\"{id}\"/>")
}

fn column(id: &str) -> String {
    format!("<column id=\"{id}\"/>")
}

/// Every fixture, by what it covers (DR-0074 decisions 1 and 2).
#[allow(clippy::too_many_lines)]
fn definitions() -> Vec<Fixture> {
    let status = property(STATUS, None);
    let old_status = property(STATUS, Some("old"));
    let shipped = doc(&format!(
        "<template>Shipped: {} (was {old_status}) `q` ${{lit}} \\<code>row.{}</code></template>",
        property(NOTES, None),
        column(COLUMN)
    ));
    vec![
        // ------------------------------------------------ The canonical form
        fixture("empty", "<expression v=\"1\"/>"),
        fixture("code-text", doc("1 + 2 * count")),
        fixture("code-whitespace-only", doc("  \t\n ")),
        fixture(
            "code-xml-characters",
            doc(&format!(
                "{} &lt; 3 &amp;&amp; &quot;a&quot; != &quot;b&quot; &gt; 'c'&#xD;\n// done   \t",
                property(PROGRESS, None)
            )),
        ),
        fixture(
            "code-comments-and-strings",
            doc(&format!(
                "&quot;&lt;value/&gt;&quot; + `${{x}}` /* {status} */ // {}\n+ 1",
                user(ANA)
            )),
        ),
        fixture(
            "code-non-ascii",
            doc(&format!(
                "{status} == &quot;\u{e9}t\u{e9} \u{1F600}&quot; &amp;&amp; x != &quot;\u{4e2d}&quot;"
            )),
        ),
        fixture(
            "value-each-place",
            doc(&format!(
                "[<value doc=\"{DOC}\" property=\"{STATUS}\"/>, <value block=\"{TASKS}\" doc=\"{DOC}\"/>, \
                 <value block=\"{TASKS}\" doc=\"{DOC}\" field=\"checked\"/>, \
                 <value block=\"{TASKS}\" doc=\"{DOC}\" row=\"{ROW}\"/>, \
                 <value block=\"{TASKS}\" column=\"{COLUMN}\" doc=\"{DOC}\" row=\"{ROW}\"/>]"
            )),
        ),
        fixture(
            "value-each-of",
            doc(&format!(
                "{status} != {old_status} || <value block=\"{TASKS}\" doc=\"{DOC}\" of=\"added\"/>.len() &gt; 0 || \
                 <value block=\"{TASKS}\" doc=\"{DOC}\" of=\"removed\"/>.len() &gt; 0 || \
                 <value block=\"{TASKS}\" doc=\"{DOC}\" of=\"edited\"/>.len() &gt; 0"
            )),
        ),
        fixture(
            "column-after-a-dot",
            doc(&format!(
                "<value block=\"{TASKS}\" doc=\"{DOC}\"/>.filter(|r| r.{} == &quot;Open&quot;)",
                column(COLUMN)
            )),
        ),
        fixture(
            "user",
            doc(&format!(
                "{}.contains({})",
                property(ASSIGNEES, None),
                user(ANA)
            )),
        ),
        fixture(
            "plugin",
            doc(&format!("{}.current(&quot;London&quot;)", plugin(PLUGIN))),
        ),
        fixture(
            "item-each-field",
            doc(&format!(
                "<item field=\"checked\"/> &amp;&amp; <item field=\"label\" of=\"old\"/> != <item field=\"label\"/> \
                 &amp;&amp; <item column=\"{COLUMN}\"/> != <item column=\"{COLUMN}\" of=\"old\"/>"
            )),
        ),
        fixture(
            "condition",
            doc(&format!(
                "{status} != {old_status} &amp;&amp; {}.contains({}) &amp;&amp; `Status: ${{{status}}}` == &quot;Status: Done&quot;",
                property(ASSIGNEES, None),
                user(ANA)
            )),
        ),
        fixture("template-empty", doc("<template/>")),
        fixture(
            "template-text",
            doc("<template>Done &quot;now&quot;\n\tok \\ &amp; `${x}`&#xD;</template>"),
        ),
        fixture("template-shipped", shipped),
        fixture(
            "template-item",
            doc(
                "<template>Task <item field=\"label\"/> was <item field=\"checked\" of=\"old\"/></template>",
            ),
        ),
        fixture(
            "template-code",
            doc(&format!(
                "<template>Total: <code>{} + 1</code>, by <code>{}.name</code></template>",
                property(PROGRESS, None),
                user(ANA)
            )),
        ),
        fixture(
            "template-non-ascii",
            doc(&format!("<template>\u{1F600} {status} \u{e9}</template>")),
        ),
        // -------------------------------------------- Tolerated spellings
        fixture(
            "tolerated-attribute-order",
            doc(&format!(
                "<value of=\"old\" property=\"{STATUS}\" doc=\"{DOC}\"/> == <value row=\"{ROW}\" doc=\"{DOC}\" column=\"{COLUMN}\" block=\"{TASKS}\"/>"
            )),
        ),
        fixture(
            "tolerated-single-quotes",
            format!(
                "<expression v='1'><value doc='{DOC}' property='{STATUS}'/> == 'a'</expression>"
            ),
        ),
        fixture(
            "tolerated-whitespace-in-tags",
            format!(
                "<expression\n  v = \"1\" ><value  doc=\"{DOC}\"\tproperty=\"{STATUS}\"  /> + 1</expression\n>"
            ),
        ),
        fixture(
            "tolerated-leaf-with-end-tag",
            doc(&format!(
                "<value doc=\"{DOC}\" property=\"{STATUS}\"></value> + <user id=\"{ANA}\"></user>"
            )),
        ),
        fixture(
            "tolerated-empty-root-with-end-tag",
            "<expression v=\"1\"></expression>",
        ),
        fixture(
            "tolerated-whitespace-around-root",
            format!("\n  {}\n\t", doc("x + 1")),
        ),
        fixture(
            "tolerated-references",
            doc("&#x3C;&#60;&#x000041;&#0066;&apos;&#xd;&#xA;&gt;"),
        ),
        fixture("tolerated-raw-line-breaks", doc("a\r\nb\rc\nd")),
        fixture(
            "tolerated-unescaped-greater-than",
            doc("a > b &amp;&amp; 'c'"),
        ),
        fixture(
            "tolerated-code-of-one-value",
            doc(&format!(
                "<template>a<code>{old_status}</code>b<code><item field=\"label\"/></code></template>"
            )),
        ),
        fixture(
            "tolerated-empty-code",
            doc("<template>a<code/>b<code></code>c</template>"),
        ),
        fixture(
            "tolerated-template-with-end-tag",
            doc("<template></template>"),
        ),
        // ---------------------------------------- Not understood: newer
        fixture(
            "newer-version",
            "<expression v=\"2\">anything <new/> at all</expression>",
        ),
        fixture("newer-element", doc("1 + <formula of=\"x\"/>")),
        fixture(
            "newer-element-in-template",
            doc("<template>a <emoji name=\"x\"/></template>"),
        ),
        fixture(
            "newer-attribute-on-value",
            doc(&format!(
                "<value doc=\"{DOC}\" label=\"Status\" property=\"{STATUS}\"/>"
            )),
        ),
        fixture(
            "newer-attribute-on-root",
            "<expression lang=\"rhai\" v=\"1\">1</expression>",
        ),
        fixture(
            "newer-attribute-on-template",
            doc("<template kind=\"rich\">a</template>"),
        ),
        // --------------------------------------- Not understood: damaged
        fixture("damaged-unclosed", "<expression v=\"1\">a"),
        fixture("damaged-other-root", "<rich-text v=\"1\"/>"),
        fixture("damaged-no-version", "<expression>1</expression>"),
        fixture("damaged-comment", doc("1 <!-- two --> + 2")),
        fixture("damaged-cdata", doc("<![CDATA[a < b]]>")),
        fixture(
            "damaged-declaration",
            "<?xml version=\"1.0\"?><expression v=\"1\"/>",
        ),
        fixture("damaged-text-after-root", "<expression v=\"1\"/>x"),
        fixture(
            "damaged-duplicate-attribute",
            doc(&format!("<user id=\"{ANA}\" id=\"{ANA}\"/>")),
        ),
        fixture("damaged-forbidden-character", doc("a\u{1}b")),
        fixture("damaged-forbidden-reference", doc("a&#x1;b")),
        fixture("damaged-unknown-reference", doc("a &nbsp; b")),
        fixture(
            "damaged-template-beside-code",
            doc("x <template>y</template>"),
        ),
        fixture(
            "damaged-whitespace-beside-template",
            doc("<template>y</template>\n"),
        ),
        fixture(
            "damaged-two-templates",
            doc("<template>a</template><template>b</template>"),
        ),
        fixture("damaged-code-outside-a-template", doc("<code>x</code>")),
        fixture(
            "damaged-code-in-code",
            doc("<template><code>a<code>b</code></code></template>"),
        ),
        fixture(
            "damaged-template-in-a-template",
            doc("<template><template/></template>"),
        ),
        fixture(
            "damaged-column-in-a-template",
            doc(&format!("<template>{}</template>", column(COLUMN))),
        ),
        fixture(
            "damaged-user-in-a-template",
            doc(&format!("<template>{}</template>", user(ANA))),
        ),
        fixture(
            "damaged-plugin-in-a-template",
            doc(&format!("<template>{}</template>", plugin(PLUGIN))),
        ),
        fixture("damaged-nested-root", doc("<expression v=\"1\"/>")),
        fixture(
            "damaged-leaf-holding-text",
            doc(&format!(
                "<value doc=\"{DOC}\" property=\"{STATUS}\">x</value>"
            )),
        ),
        fixture(
            "damaged-leaf-holding-a-node",
            doc(&format!("<user id=\"{ANA}\">{}</user>", user(ANA))),
        ),
        fixture(
            "damaged-value-property-and-block",
            doc(&format!(
                "<value block=\"{TASKS}\" doc=\"{DOC}\" property=\"{STATUS}\"/>"
            )),
        ),
        fixture(
            "damaged-value-without-doc",
            doc(&format!("<value property=\"{STATUS}\"/>")),
        ),
        fixture(
            "damaged-value-of-nothing",
            doc(&format!("<value doc=\"{DOC}\"/>")),
        ),
        fixture(
            "damaged-value-field-and-row",
            doc(&format!(
                "<value block=\"{TASKS}\" doc=\"{DOC}\" field=\"checked\" row=\"{ROW}\"/>"
            )),
        ),
        fixture(
            "damaged-value-column-without-row",
            doc(&format!(
                "<value block=\"{TASKS}\" column=\"{COLUMN}\" doc=\"{DOC}\"/>"
            )),
        ),
        fixture(
            "damaged-value-id-in-upper-case",
            doc(&format!(
                "<value doc=\"{}\" property=\"{STATUS}\"/>",
                DOC.to_uppercase()
            )),
        ),
        fixture(
            "damaged-value-id-without-hyphens",
            doc(&format!(
                "<value doc=\"{}\" property=\"{STATUS}\"/>",
                DOC.replace('-', "_")
            )),
        ),
        fixture(
            "damaged-value-of-not-listed",
            doc(&format!(
                "<value doc=\"{DOC}\" of=\"new\" property=\"{STATUS}\"/>"
            )),
        ),
        fixture(
            "damaged-value-of-empty",
            doc(&format!(
                "<value doc=\"{DOC}\" of=\"\" property=\"{STATUS}\"/>"
            )),
        ),
        fixture(
            "damaged-value-field-starting-with-a-digit",
            doc(&format!(
                "<value block=\"{TASKS}\" doc=\"{DOC}\" field=\"1st\"/>"
            )),
        ),
        fixture(
            "damaged-value-field-too-long",
            doc(&format!(
                "<value block=\"{TASKS}\" doc=\"{DOC}\" field=\"{}\"/>",
                "f".repeat(65)
            )),
        ),
        fixture("damaged-user-without-id", doc("<user/>")),
        fixture("damaged-plugin-without-id", doc("<plugin/>")),
        fixture(
            "damaged-plugin-id-not-an-id",
            doc("<plugin id=\"weather\"/>"),
        ),
        fixture(
            "damaged-column-id-not-an-id",
            doc("<column id=\"status\"/>"),
        ),
        fixture(
            "damaged-item-field-and-column",
            doc(&format!("<item column=\"{COLUMN}\" field=\"label\"/>")),
        ),
        fixture(
            "damaged-item-of-added",
            doc("<item field=\"label\" of=\"added\"/>"),
        ),
        fixture("damaged-item-of-nothing", doc("<item/>")),
        // ------------------------------- Literal strings: none is a document
        fixture("literal-rhai", "status != \"Done\" && count > 0"),
        fixture("literal-empty", ""),
        fixture("literal-text", "Done"),
        fixture(
            "literal-rich-text",
            "<rich-text v=\"1\"><p>a</p></rich-text>",
        ),
    ]
}

/// JSON as the fixtures write it: pretty (two spaces), the keys of each
/// object in the order of their bytes, a line break at the end.
fn json_text(value: &Value) -> String {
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
            other => out.push_str(&serde_json::to_string(other).or_fail("JSON")),
        }
    }
    let mut text = String::new();
    write(&mut text, value, 0);
    text.push('\n');
    text
}

fn read_json(text: &str) -> Value {
    serde_json::from_str(text).or_fail("JSON")
}

/// Every file the definitions make, by name, with its bytes.
fn generated() -> BTreeMap<String, Vec<u8>> {
    let mut files = BTreeMap::new();
    for fixture in definitions() {
        let name = fixture.name;
        let outcome = read(&fixture.input);
        let reads = Reads::of(&outcome);
        let canonical = outcome
            .as_ref()
            .is_ok_and(|document| write(document) == fixture.input);
        files.insert(format!("{name}.xml"), fixture.input.clone().into_bytes());
        files.insert(
            format!("{name}.meta.json"),
            json_text(&json!({ "input": "xml", "reads": reads.name(), "canonical": canonical }))
                .into_bytes(),
        );
        if let Ok(document) = outcome {
            files.insert(
                format!("{name}.tree.json"),
                json_text(&to_tree_json(&document)).into_bytes(),
            );
            files.insert(
                format!("{name}.canonical.xml"),
                write(&document).into_bytes(),
            );
            files.insert(
                format!("{name}.pm.json"),
                json_text(&to_pm_json(&document)).into_bytes(),
            );
        }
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

/// A fixture as frozen: its input, how it reads, and what a document
/// reads as.
struct Frozen {
    name: String,
    input: String,
    reads: Reads,
    canonical: bool,
    /// The tree, its canonical XML, and its `ProseMirror` JSON.
    document: Option<(Value, String, Value)>,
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
            let meta = read_json(&text(&format!("{name}.meta.json")));
            assert_eq!(meta["input"], "xml", "{name}");
            let reads = Reads::named(meta["reads"].as_str().or_fail("reads"));
            let tree = format!("{name}.tree.json");
            let document = (reads == Reads::Document).then(|| {
                (
                    read_json(&text(&tree)),
                    text(&format!("{name}.canonical.xml")),
                    read_json(&text(&format!("{name}.pm.json"))),
                )
            });
            if reads != Reads::Document {
                assert!(
                    !files.contains_key(&tree),
                    "{name}: not understood, yet a tree"
                );
            }
            Frozen {
                name: name.to_owned(),
                input: text(&format!("{name}.xml")),
                reads,
                canonical: meta["canonical"].as_bool().or_fail("canonical"),
                document,
            }
        })
        .collect();
    // Every input is found by its metadata.
    let inputs: Vec<&str> = files
        .keys()
        .filter_map(|file| file.strip_suffix(".xml"))
        .filter(|name| !name.ends_with(".canonical"))
        .collect();
    let metas: Vec<&str> = found.iter().map(|fixture| fixture.name.as_str()).collect();
    assert_eq!(metas, inputs, "each fixture has its .meta.json");
    assert!(!found.is_empty(), "the fixtures are found");
    found
}

#[test]
fn every_fixture_reads_as_its_metadata_says() {
    // DR-0074 decision 2: a version 1 document reads as its tree; anything
    // else is not understood, as newer (FR-AUTO-208) or as damaged
    // (FR-AUTO-215), and none of it is read.
    for fixture in frozen() {
        let name = &fixture.name;
        let outcome = read(&fixture.input);
        assert_eq!(Reads::of(&outcome), fixture.reads, "{name}");
        if let (Ok(document), Some((tree, _, _))) = (outcome, &fixture.document) {
            assert_eq!(&to_tree_json(&document), tree, "{name}");
            assert_eq!(from_tree_json(tree), Ok(document), "{name}");
        }
    }
}

#[test]
fn every_document_spells_its_canonical_form_and_reads_it_back() {
    // DR-0074 decision 2: canonical → tree → canonical, and tree →
    // canonical → tree, are the identity; a fixture is canonical exactly
    // when its input is the canonical form.
    for fixture in frozen() {
        let name = &fixture.name;
        let Some((tree, canonical, _)) = &fixture.document else {
            assert!(!fixture.canonical, "{name}: not understood, yet canonical");
            continue;
        };
        let document = from_tree_json(tree).or_fail("a tree");
        assert!(document.is_canonical(), "{name}: read as canonical");
        assert_eq!(&write(&document), canonical, "{name}");
        assert_eq!(read(canonical), Ok(document), "{name}");
        assert_eq!(fixture.canonical, fixture.input == *canonical, "{name}");
    }
}

#[test]
fn every_document_is_its_pm_json_and_back() {
    // DR-0074 decision 7: the field's ProseMirror JSON of a document reads
    // back as the document.
    for fixture in frozen() {
        let Some((tree, _, pm)) = &fixture.document else {
            continue;
        };
        let document = from_tree_json(tree).or_fail("a tree");
        assert_eq!(&to_pm_json(&document), pm, "{}", fixture.name);
        assert_eq!(
            from_pm_json(&pm.to_string()),
            Ok(document),
            "{}",
            fixture.name
        );
    }
}

#[test]
fn the_fixtures_cover_every_outcome() {
    // DR-0074 (i): canonical documents, tolerated spellings, both ways of
    // not being understood, and literal strings.
    let fixtures = frozen();
    // A fixture's name says what it covers: `tolerated-` a spelling that
    // reads as a document but is not its canonical form, `newer-` and
    // `damaged-` the two ways of not being understood, `literal-` a string
    // that is no document at all (damaged), any other a canonical document.
    for fixture in &fixtures {
        let prefix = fixture.name.split('-').next().unwrap_or_default();
        let expected = match prefix {
            "tolerated" => (Reads::Document, false),
            "newer" => (Reads::Newer, false),
            "damaged" | "literal" => (Reads::Damaged, false),
            _ => (Reads::Document, true),
        };
        assert_eq!(
            (fixture.reads, fixture.canonical),
            expected,
            "{}",
            fixture.name
        );
    }
    let count = |test: &dyn Fn(&Frozen) -> bool| fixtures.iter().filter(|f| test(f)).count();
    assert!(count(&|f| f.reads == Reads::Document && f.canonical) >= 15);
    assert!(count(&|f| f.reads == Reads::Document && !f.canonical) >= 10);
    assert!(count(&|f| f.reads == Reads::Newer) >= 5);
    assert!(count(&|f| f.reads == Reads::Damaged) >= 30);
    assert!(
        count(&|f| f.name.starts_with("literal-") && f.reads == Reads::Damaged) >= 4,
        "a literal string is damaged"
    );
}

#[test]
fn the_fixtures_are_what_the_crate_writes() {
    // DR-0074 decision 1: the files are the crate's own output for the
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
    let disk = on_disk();
    let listed = String::from_utf8(disk.get(MANIFEST).or_fail(MANIFEST).clone()).or_fail("UTF-8");
    assert_eq!(listed, manifest(&disk));
    assert_eq!(listed.lines().count(), disk.len() - 1);
}

#[test]
fn names_json_is_the_format() {
    let text = fs::read_to_string(fixtures().join(NAMES)).or_fail("names.json");
    let names = read_json(&text);
    assert_eq!(names, names_json());
    assert_eq!(names["format"], "expression");
    assert_eq!(names["version"], 1);
    assert_eq!(
        names["elements"]["value"]["attributes"]["of"]["oneOf"],
        json!(["old", "added", "removed", "edited"])
    );
    assert_eq!(names["maxInputBytes"], 32 * 1024);
}
