use std::collections::BTreeMap;
use std::fmt::Write as _;

use planrs_richtext::expression::{read, write};
use serde_json::{Value as Json, json};

use super::*;
use crate::dsl::check::{Rewrite, check, rewrite};
use crate::dsl::{Env, Severity, Type};
use crate::engine::{self, Bindings};

/// 2026-12-03 12:00 UTC.
const NOON: i64 = 1_796_299_200_000;
const DOC: &str = "0190a000-0000-7000-8000-00000000d0c1";
const STATUS: &str = "0190a000-0000-7000-8000-00000000a001";
const ASSIGNEES: &str = "0190a000-0000-7000-8000-00000000a002";
const NOTES: &str = "0190a000-0000-7000-8000-00000000a003";
const PROGRESS: &str = "0190a000-0000-7000-8000-00000000a004";
const TASKS: &str = "0190a000-0000-7000-8000-0000000b10c1";
const ROW: &str = "0190a000-0000-7000-8000-000000000a01";
const COLUMN: &str = "0190a000-0000-7000-8000-00000000c011";
const ANA: &str = "0190a000-0000-7000-8000-0000000000a1";

/// A property's `value` of the page, with `of` when given.
fn value(id: &str, of: Option<&str>) -> String {
    let of = of.map_or_else(String::new, |of| format!(" of=\"{of}\""));
    format!("<value doc=\"{DOC}\"{of} property=\"{id}\"/>")
}

fn user(id: &str) -> String {
    format!("<user id=\"{id}\"/>")
}

fn column(id: &str) -> String {
    format!("<column id=\"{id}\"/>")
}

/// The document `inner` spells in a version 1 root.
fn document(inner: &str) -> Expression {
    let xml = if inner.is_empty() {
        "<expression v=\"1\"/>".to_owned()
    } else {
        format!("<expression v=\"1\">{inner}</expression>")
    };
    read(&xml).unwrap_or_else(|error| panic!("{xml}: {error:?}"))
}

/// A property's DR-0070 name.
fn name(id: &str) -> String {
    format!("v_{}_prop_{}", DOC.replace('-', "_"), id.replace('-', "_"))
}

fn column_rhai() -> String {
    column_name(COLUMN)
}

/// The spike's condition: a chip, an old value, a list holding a user,
/// and a Rhai template holding a chip.
fn condition() -> String {
    format!(
        "{} != {} &amp;&amp; {}.contains({}) &amp;&amp; `Status: ${{{}}}` == &quot;Status: Done&quot;",
        value(STATUS, None),
        value(STATUS, Some("old")),
        value(ASSIGNEES, None),
        user(ANA),
        value(STATUS, None)
    )
}

/// The spike's text value: a chip, an old value, the escapes, and a
/// `code` holding a row's field.
fn shipped() -> String {
    format!(
        "<template>Shipped: {} (was {}) `q` ${{lit}} \\<code>row.{}</code></template>",
        value(NOTES, None),
        value(STATUS, Some("old")),
        column(COLUMN)
    )
}

/// A text value's escapes: a line feed first, a backtick, a literal
/// `${`, backslashes before nodes, a carriage return, a `$` before a
/// node, and a backslash before the closing backtick.
fn escapes() -> String {
    format!(
        "<template>\nfirst `q` ${{lit}} \\{} \\\\{}&#xD;\n${} end \\</template>",
        value(NOTES, None),
        value(STATUS, None),
        value(NOTES, None)
    )
}

/// The generation cases: name, document, and the For each's item.
#[allow(clippy::too_many_lines)]
fn generation_cases() -> Vec<(&'static str, String, Option<&'static str>)> {
    let status = value(STATUS, None);
    let col = column(COLUMN);
    let chip = name(STATUS);
    let added_chip = format!(
        "added(v_{}_blk_{})",
        DOC.replace('-', "_"),
        TASKS.replace('-', "_")
    );
    vec![
        ("a condition", condition(), None),
        ("a text value with a template", shipped(), None),
        (
            "a text value of text only",
            "<template>Done &quot;now&quot;\n\tok \\</template>".to_owned(),
            None,
        ),
        ("the empty expression", String::new(), None),
        ("an empty text value", "<template/>".to_owned(), None),
        (
            "Rhai that XML escapes",
            format!(
                "{} &lt; 3 &amp;&amp; &quot;a&quot; != &quot;b&quot;&#xD;\n// done",
                value(PROGRESS, None)
            ),
            None,
        ),
        (
            "text of two UTF-16 units before a node",
            format!(
                "&quot;\u{1F600}&quot; + {} != &quot;\u{e9}&quot;",
                value(NOTES, None)
            ),
            None,
        ),
        (
            "a value of each place, and the change's values",
            format!(
                "[<value block=\"{TASKS}\" doc=\"{DOC}\"/>, <value block=\"{TASKS}\" doc=\"{DOC}\" field=\"checked\"/>, \
                 <value block=\"{TASKS}\" doc=\"{DOC}\" row=\"{ROW}\"/>, \
                 <value block=\"{TASKS}\" column=\"{COLUMN}\" doc=\"{DOC}\" row=\"{ROW}\"/>, \
                 <value block=\"{TASKS}\" doc=\"{DOC}\" of=\"added\"/>, <value block=\"{TASKS}\" doc=\"{DOC}\" of=\"removed\"/>, \
                 <value block=\"{TASKS}\" doc=\"{DOC}\" of=\"edited\"/>, {}]",
                value(STATUS, Some("old"))
            ),
            None,
        ),
        (
            "a row's field after a dot",
            format!("row.{col} == &quot;Open&quot;"),
            None,
        ),
        (
            "an item's fields in a For each",
            format!(
                "<item field=\"checked\"/> &amp;&amp; <item field=\"label\" of=\"old\"/> != <item field=\"label\"/> \
                 &amp;&amp; <item column=\"{COLUMN}\"/> != <item column=\"{COLUMN}\" of=\"old\"/>"
            ),
            Some("t"),
        ),
        (
            "an item outside a For each",
            "<item field=\"checked\"/> == true".to_owned(),
            None,
        ),
        (
            "a text value with an item and code",
            format!(
                "<template>Task <item field=\"label\"/>: <code>{} + 1</code></template>",
                value(PROGRESS, None)
            ),
            Some("t"),
        ),
        ("a text value's escapes", escapes(), None),
        // The exact-range rule (FR-AUTO-212, FR-AUTO-213).
        (
            "a node joined to a name before it",
            format!("x{status} == 1"),
            None,
        ),
        (
            "a node joined to a name after it",
            format!("{status}1 == 1"),
            None,
        ),
        (
            "a column after a dot, and one not",
            format!("row.{col} + {col}"),
            None,
        ),
        (
            "a node in a Rhai template's code, in its text, in a string, and in a comment",
            format!(
                "`${{{status}}}` + `a {status}` + &quot;{status}&quot; /* {} */ + 1",
                user(ANA)
            ),
            None,
        ),
        (
            "text spelling each node",
            format!(
                "{chip} + row.{} + user(&quot;{ANA}&quot;) + old({status}) + {added_chip} + user(status) + x.user(&quot;{ANA}&quot;)",
                column_rhai()
            ),
            None,
        ),
        (
            "an item joined to what is beside it",
            "x.<item field=\"checked\"/> + 1<item field=\"label\"/> + <item field=\"label\"/>y"
                .to_owned(),
            Some("t"),
        ),
        // E2: a template's `code` keeps to its `${…}` (the E1 review).
        (
            "a template's code with a line comment",
            "<template>A<code>1 // x</code>\n}B</template>".to_owned(),
            None,
        ),
        (
            "a template's code opening a comment another closes",
            "<template><code>1 /* </code>text<code> */ + 2</code></template>".to_owned(),
            None,
        ),
        (
            "a template's code opening a string across a value",
            format!("<template><code>&quot;a</code>{status}<code>b&quot;</code></template>"),
            None,
        ),
        (
            "a template's code of a character's escape is the character",
            format!("<template>a<code>&quot;\\\\&quot;</code>{status}</template>"),
            None,
        ),
        // DR-0071 package T1: a lambda's item read as it was is code,
        // no node, in a rule (the checker's tree reads it); outside
        // one, as here, a call of old that is no node (the T1 review).
        // The For each's item written so is text spelling a node
        // (FR-AUTO-213).
        (
            "a lambda's item read as it was outside a rule is a call of old",
            format!("<value doc=\"{DOC}\" block=\"{TASKS}\"/>.any(|r| old(r.checked) != r.{col})"),
            Some("t"),
        ),
        (
            "the For each's item read as it was in text spells a node",
            "old(t.checked) || old(r.label)".to_owned(),
            Some("t"),
        ),
        // DR-0071 package T1: a header, its events' nodes and its
        // schedule's arguments, for the header's field.
        (
            "a header",
            format!(
                "<value doc=\"{DOC}\" block=\"{TASKS}\"/>.checked.changed, \
                 <value doc=\"{DOC}\" block=\"{TASKS}\"/>.{col}.changed, \
                 schedule(&quot;0 9 * * 1-5&quot;, &quot;Europe/Lisbon&quot;)"
            ),
            None,
        ),
    ]
}

/// The import cases: name, Rhai, the For each's item, and whether a
/// template is asked for.
fn import_cases() -> Vec<(&'static str, String, Option<&'static str>, bool)> {
    let s = name(STATUS);
    let col = column_rhai();
    let condition = generate(&document(&condition()), None).rhai;
    let shipped = generate(&document(&shipped()), None).rhai;
    let escapes = generate(&document(&escapes()), None).rhai;
    vec![
        ("a condition's generated Rhai", condition, None, false),
        (
            "a chip in a string and a comment, a method user, and old with a space",
            format!(
                "{s} == \"{s}\" /* {s} */ && x.user(\"{ANA}\") == user(\"{ANA}\") && old ({s}) == 1"
            ),
            None,
            false,
        ),
        (
            "an item's fields in a For each",
            format!("t.checked && old(t.label) != t.label && t.{col} != old(t.{col})"),
            Some("t"),
            false,
        ),
        (
            "an item's fields spelled otherwise stay text",
            "t . checked && t.checkedx && x.t.label && old (t.label)".to_owned(),
            Some("t"),
            false,
        ),
        (
            "an item's fields outside a For each",
            format!("t.checked && t.{col}"),
            None,
            false,
        ),
        (
            "a chip whose field the format cannot hold stays text",
            format!(
                "v_{}_blk_{}_f_1st",
                DOC.replace('-', "_"),
                TASKS.replace('-', "_")
            ),
            None,
            false,
        ),
        ("a text value's generated Rhai", shipped, None, true),
        ("a text value's escapes, generated", escapes, None, true),
        (
            "a string literal",
            "\"Done \\\"now\\\"\\n\\tok \\\\\"".to_owned(),
            None,
            true,
        ),
        (
            "a template of text only",
            "  `a ``b`` \\${c}`  ".to_owned(),
            None,
            true,
        ),
        (
            "a template as Rhai reads its line breaks",
            format!("`\r\nfirst\r\nsecond ${{{s}}}`"),
            None,
            true,
        ),
        (
            "a template with an item and code",
            format!("`Task ${{t.label}}: ${{{s} + 1}} ${{\"\\\\\"}}x`"),
            Some("t"),
            true,
        ),
        (
            "two templates are no template",
            format!("`a` + {s}"),
            None,
            true,
        ),
        (
            "an escape generation never writes",
            "\"\\x41\"".to_owned(),
            None,
            true,
        ),
        ("an empty interpolation", "`a ${}`".to_owned(), None, true),
        ("a template not closed", "`a ${b}".to_owned(), None, true),
        ("code is no template", s, None, true),
        (
            "a character XML forbids",
            "1 +\u{1} 2".to_owned(),
            None,
            false,
        ),
        (
            "a character XML forbids, in a template",
            "`a\u{b}`".to_owned(),
            None,
            true,
        ),
    ]
}

fn problem_kind(kind: ProblemKind) -> String {
    match kind {
        ProblemKind::NothingRead => "nothing-read".to_owned(),
        ProblemKind::ItemOutsideForEach => "item-outside-for-each".to_owned(),
        ProblemKind::Unclosed => "unclosed".to_owned(),
        ProblemKind::Spelled(Spelled::Value) => "spelled-value".to_owned(),
        ProblemKind::Spelled(Spelled::Column) => "spelled-column".to_owned(),
        ProblemKind::Spelled(Spelled::User) => "spelled-user".to_owned(),
        ProblemKind::Spelled(Spelled::Plugin) => "spelled-plugin".to_owned(),
        ProblemKind::Spelled(Spelled::Call(call)) => format!("spelled-call-{call}"),
    }
}

fn node_kind(kind: NodeKind) -> &'static str {
    match kind {
        NodeKind::Value => "value",
        NodeKind::Column => "column",
        NodeKind::User => "user",
        NodeKind::Plugin => "plugin",
        NodeKind::Item => "item",
    }
}

/// The vectors, as `tests/document-vectors.json` holds them: what
/// generation and import give for each case.
fn vectors() -> Json {
    let generation: Vec<Json> = generation_cases()
        .into_iter()
        .map(|(case, inner, item)| {
            let document = document(&inner);
            let generated = generate(&document, item);
            json!({
                "name": case,
                "xml": write(&document),
                "item": item,
                "rhai": generated.rhai,
                "spans": generated.spans.iter().map(|span| json!([
                    span.rhai.start, span.rhai.end, span.positions.start, span.positions.end,
                    if span.linear { "linear" } else { "whole" }
                ])).collect::<Vec<_>>(),
                "nodes": generated.nodes.iter().map(|node| json!({
                    "kind": node_kind(node.kind),
                    "position": node.position,
                    "rhai": [node.rhai.start, node.rhai.end],
                })).collect::<Vec<_>>(),
                "problems": generated.problems().iter().map(|problem| json!({
                    "from": problem.from,
                    "to": problem.to,
                    "kind": problem_kind(problem.kind),
                })).collect::<Vec<_>>(),
            })
        })
        .collect();
    let import: Vec<Json> = import_cases()
        .into_iter()
        .map(|(case, rhai, item, template)| {
            let outcome = if template {
                import_template(&rhai, item)
                    .map(|document| document.map(|document| write(&document)))
            } else {
                import(&rhai, item).map(|document| Some(write(&document)))
            };
            let mut entry =
                json!({ "name": case, "rhai": rhai, "item": item, "template": template });
            match outcome {
                Ok(xml) => entry["xml"] = json!(xml),
                Err(ImportError::Forbidden(forbidden)) => {
                    entry["forbidden"] = json!(forbidden.at);
                }
                Err(ImportError::TooLarge) => entry["refused"] = json!("tooLarge"),
                Err(ImportError::ItemName) => entry["refused"] = json!("itemName"),
            }
            entry
        })
        .collect();
    json!({
        "about": "DR-0074 package E1's shared vectors, pinning positions for packages E2 and E3: for each document (its canonical XML, read in a For each whose item is named item, or outside one), the Rhai it generates, its span map (each entry [rhai from, rhai to, position from, position to, linear or whole], the Rhai in UTF-16 units, positions as ProseMirror counts the field's document), its nodes (position, and the range of the Rhai that is its own), and the problems of the two-way exact-range rule (FR-AUTO-212, FR-AUTO-213), in positions; and for each Rhai text pasted, as code or as a text value (template), the document it imports as (its canonical XML; null when it is no template), or where the first character XML forbids is (FR-AUTO-220). Written by crates/planrs-automation/src/dsl/service/document.rs: UPDATE_DOCUMENT_VECTORS=1 scripts/cargo test -p planrs-automation --lib document::tests.",
        "generation": generation,
        "import": import,
    })
}

/// JSON as the vectors are written: two spaces, each entry of an
/// array of spans, nodes, or problems on one line.
fn vectors_text(value: &Json) -> String {
    fn write_value(out: &mut String, value: &Json, indent: usize, compact: bool) {
        let pad = |out: &mut String, depth: usize| {
            out.push('\n');
            out.push_str(&"  ".repeat(depth));
        };
        match value {
            _ if compact => out.push_str(&value.to_string()),
            Json::Object(object) if !object.is_empty() => {
                out.push('{');
                for (index, (key, item)) in object.iter().enumerate() {
                    if index > 0 {
                        out.push(',');
                    }
                    pad(out, indent + 1);
                    let _ = write!(out, "{}: ", Json::from(key.as_str()));
                    let compact = matches!(key.as_str(), "spans" | "nodes" | "problems");
                    if compact && item.as_array().is_some_and(|items| !items.is_empty()) {
                        out.push('[');
                        for (index, entry) in item.as_array().into_iter().flatten().enumerate() {
                            if index > 0 {
                                out.push(',');
                            }
                            pad(out, indent + 2);
                            write_value(out, entry, indent + 2, true);
                        }
                        pad(out, indent + 1);
                        out.push(']');
                    } else {
                        write_value(out, item, indent + 1, false);
                    }
                }
                pad(out, indent);
                out.push('}');
            }
            Json::Array(items) if !items.is_empty() => {
                out.push('[');
                for (index, item) in items.iter().enumerate() {
                    if index > 0 {
                        out.push(',');
                    }
                    pad(out, indent + 1);
                    write_value(out, item, indent + 1, false);
                }
                pad(out, indent);
                out.push(']');
            }
            other => out.push_str(&other.to_string()),
        }
    }
    let mut out = String::new();
    write_value(&mut out, value, 0, false);
    out.push('\n');
    out
}

// The T1 review: a lambda's item read as it was spells no node only in
// a rule, and only written exactly `old(`, a function's call.
#[test]
fn a_lambdas_item_read_as_it_was_is_code_only_in_a_rule() {
    let tasks = format!("<value doc=\"{DOC}\" block=\"{TASKS}\"/>");
    for (call, in_rule) in [
        ("old(r.checked)", 0),
        ("old (r.checked)", 1),
        ("old!(r.checked)", 1),
        ("y.old(r.checked)", 1),
    ] {
        let generated = generate(&document(&format!("{tasks}.any(|r| {call})")), Some("t"));
        assert_eq!(generated.problems_in(true).len(), in_rule, "{call}");
        assert_eq!(generated.problems_in(false).len(), 1, "{call}");
    }
}

const VECTORS: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/document-vectors.json");

// DR-0074 package E1: the shared vectors are what generation, the
// span map, the two-way check, and import give, every case of them
// (`UPDATE_DOCUMENT_VECTORS=1` writes them).
#[test]
fn the_vectors_are_what_the_crate_gives() {
    let text = vectors_text(&vectors());
    if std::env::var_os("UPDATE_DOCUMENT_VECTORS").is_some_and(|value| value == "1") {
        std::fs::write(VECTORS, &text).unwrap();
    }
    let stored = std::fs::read_to_string(VECTORS).unwrap();
    assert!(
        stored == text,
        "tests/document-vectors.json differs from what the crate gives (UPDATE_DOCUMENT_VECTORS=1 writes it)"
    );
    // Each span map covers its Rhai, in order, without a gap.
    for case in vectors()["generation"].as_array().unwrap() {
        let mut at = 0;
        for span in case["spans"].as_array().unwrap() {
            assert_eq!(span[0], at, "{}", case["name"]);
            at = span[1].as_u64().unwrap();
        }
        let units = case["rhai"].as_str().unwrap().encode_utf16().count();
        assert_eq!(at, units as u64, "{}", case["name"]);
    }
}

/// The types the documents give each value the tests' documents name.
fn env() -> Env {
    Env::from([
        (name(STATUS), Type::String),
        (name(NOTES), Type::String),
        (name(PROGRESS), Type::Integer),
        (
            name(ASSIGNEES),
            Type::List {
                item: Some(Box::new(Type::User)),
            },
        ),
        (
            "row".to_owned(),
            Type::Record {
                fields: BTreeMap::from([(column_rhai(), Type::String)]),
            },
        ),
    ])
}

fn rewritten(rhai: &str, env: &Env) -> Rewrite {
    rewrite(rhai, env, &crate::plugins::catalog())
}

fn values() -> Vec<(String, Json)> {
    vec![
        (name(STATUS), json!("Done")),
        (name(NOTES), json!("N")),
        (name(PROGRESS), json!(40)),
        (name(ASSIGNEES), json!([ANA])),
        ("row".to_owned(), json!({ column_rhai(): "Blocked" })),
    ]
}

/// Runs generated Rhai as a run does: `to_run`'s rewrite, then the
/// engine with every value of `env` bound.
fn run(rhai: &str, env: &Env) -> Result<Json, String> {
    let values = values();
    let rewritten = rewritten(rhai, env);
    let ast = engine::compile(
        &Bindings::names(values.iter().map(|(name, _)| name.as_str())),
        &rewritten.text,
    )?;
    let mut bindings = Bindings::values(
        values
            .iter()
            .map(|(name, value)| (name.clone(), value.clone(), env[name].clone())),
        NOON,
        &json!({ "kind": "schedule", "handle": "" }),
        (json!({}), Type::Dict),
    )?;
    engine::run_budget(|| engine::evaluate(&mut bindings, &ast))
}

// DR-0074 decision 4 (the spike's (a)): a document generates Rhai the
// checker accepts and the engine runs, a text value's escapes read as
// Rhai reads them, and one document gives one Rhai.
#[test]
fn generated_rhai_is_checked_and_run() {
    let env = env();
    let condition = generate(&document(&condition()), None);
    let s = name(STATUS);
    let a = name(ASSIGNEES);
    assert_eq!(
        condition.rhai,
        format!(
            "{s} != old({s}) && {a}.contains(user(\"{ANA}\")) && `Status: ${{{s}}}` == \"Status: Done\""
        )
    );
    let checked = check(&condition.rhai, &env, Some(&Type::Boolean));
    assert_eq!(checked.diagnostics, []);
    assert!(checked.understood);
    assert_eq!(run(&condition.rhai, &env), Ok(json!(true)));

    let shipped_doc = document(&shipped());
    let shipped = generate(&shipped_doc, None);
    let n = name(NOTES);
    let col = column_rhai();
    assert_eq!(
        shipped.rhai,
        format!(
            "`Shipped: ${{{n}}} (was ${{old({s})}}) ``q`` \\${{lit}} ${{\"\\\\\"}}${{row.{col}}}`"
        )
    );
    let checked = check(&shipped.rhai, &env, Some(&Type::String));
    assert_eq!(checked.diagnostics, []);
    assert_eq!(
        run(&shipped.rhai, &env),
        Ok(json!("Shipped: N (was ) `q` ${lit} \\Blocked"))
    );

    // Text only: a string literal.
    let plain = generate(
        &document("<template>Done &quot;now&quot;\n\tok \\</template>"),
        None,
    );
    assert_eq!(plain.rhai, "\"Done \\\"now\\\"\\n\\tok \\\\\"");
    assert_eq!(run(&plain.rhai, &env), Ok(json!("Done \"now\"\n\tok \\")));

    // Every escape of a template's text reads back as the text: a line
    // feed first, a carriage return before a line feed, backslashes
    // before nodes, a `$` before one, a backslash at the end.
    let escapes = generate(&document(&escapes()), None);
    assert_eq!(
        run(&escapes.rhai, &env),
        Ok(json!("\nfirst `q` ${lit} \\N \\\\Done\r\n$N end \\"))
    );
    // Each text of one character that Rhai's template reads apart,
    // before a node, after it, and alone.
    for text in [
        "\\", "\\\\", "$", "`", "\r", "\n", "\r\n", "${", "\\${", "$${", "\\\r", "\n\\",
    ] {
        let spelled = text.replace('&', "&amp;").replace('\r', "&#xD;");
        for (inner, expected) in [
            (
                format!("<template>{spelled}{}</template>", value(NOTES, None)),
                format!("{text}N"),
            ),
            (
                format!("<template>{}{spelled}</template>", value(NOTES, None)),
                format!("N{text}"),
            ),
            (
                format!(
                    "<template>{spelled}{}{spelled}</template>",
                    value(NOTES, None)
                ),
                format!("{text}N{text}"),
            ),
            (format!("<template>{spelled}</template>"), text.to_owned()),
        ] {
            let generated = generate(&document(&inner), None);
            assert_eq!(
                run(&generated.rhai, &env),
                Ok(json!(expected)),
                "{inner:?} → {}",
                generated.rhai
            );
        }
    }
    // One document, one Rhai.
    assert_eq!(generate(&shipped_doc, None), shipped);
}

/// The problems the checker finds in a document's Rhai, in positions.
fn checked_positions(
    inner: &str,
    env: &Env,
    expected: Option<&Type>,
) -> Vec<(Range<usize>, Severity)> {
    let generated = generate(&document(inner), None);
    check(&generated.rhai, env, expected)
        .diagnostics
        .iter()
        .map(|diagnostic| {
            (
                generated.positions(diagnostic.from..diagnostic.to),
                diagnostic.severity,
            )
        })
        .collect()
}

/// Each value of [`values`] with its type.
fn typed_values() -> Vec<(String, Json, Type)> {
    let env = env();
    values()
        .into_iter()
        .map(|(name, value)| {
            let ty = env[&name].clone();
            (name, value, ty)
        })
        .collect()
}

/// A document run as a run runs it: its error, and the positions it
/// lands on.
fn run_error(inner: &str) -> RunError {
    run_document(
        &document(inner),
        None,
        &typed_values(),
        NOON,
        &json!({ "kind": "schedule", "handle": "" }),
        &crate::plugins::catalog(),
    )
    .unwrap_err()
}

// DR-0074 decisions 3, 4, and 9 (the spike's (b)): a problem in text
// lands on its characters, one at a node on the node, one inside a
// template's `code` on what it holds; a run's error lands too.
#[test]
fn problems_and_errors_land_on_the_document() {
    let env = env();
    // " > 0 && " is positions 2–10, so `1 - "a"` is 10–17.
    let in_text = format!(
        "{} &gt; 0 &amp;&amp; 1 - &quot;a&quot; &gt; 0",
        value(PROGRESS, None)
    );
    assert_eq!(
        checked_positions(&in_text, &env, None),
        [(10..17, Severity::Error)]
    );
    // A missing value at its node, 1–2.
    let gone = "0190a000-0000-7000-8000-00000000ffff";
    let missing = format!("{} == &quot;a&quot;", value(gone, None));
    assert_eq!(
        checked_positions(&missing, &env, None),
        [(1..2, Severity::Error)]
    );
    // A node with the text around it: both, 1–6.
    let at_node = format!("{} * 2", value(STATUS, None));
    assert_eq!(
        checked_positions(&at_node, &env, Some(&Type::Integer)),
        [(1..6, Severity::Error)]
    );
    // Inside a template's `code`: the column at 37, inside the code at
    // 32–39; the chips at 10 and 17; the template's content 38, 40 with
    // its edges.
    let shipped = generate(&document(&shipped()), None);
    let nodes: Vec<usize> = shipped.nodes.iter().map(|node| node.position).collect();
    assert_eq!(nodes, [10, 17, 37]);
    assert_eq!(
        shipped.spans.last().map(|span| span.positions.end),
        Some(40)
    );
    let edges: Vec<Range<usize>> = shipped
        .spans
        .iter()
        .filter(|span| matches!(&shipped.rhai[span.rhai.clone()], "${" | "}"))
        .map(|span| span.positions.clone())
        .collect();
    assert_eq!(edges, [32..33, 38..39]);
    let mut no_column = env;
    no_column.insert(
        "row".to_owned(),
        Type::Record {
            fields: BTreeMap::new(),
        },
    );
    let found = check(&shipped.rhai, &no_column, None);
    let mapped: Vec<Range<usize>> = found
        .diagnostics
        .iter()
        .map(|diagnostic| shipped.positions(diagnostic.from..diagnostic.to))
        .collect();
    assert_eq!(mapped, vec![37..38]);
    // The condition's nodes, as the web spike's editor counts them.
    let condition = generate(&document(&condition()), None);
    let nodes: Vec<usize> = condition.nodes.iter().map(|node| node.position).collect();
    assert_eq!(nodes, [1, 6, 11, 22, 39]);
    assert_eq!(
        condition.spans.last().map(|span| span.positions.end),
        Some(60)
    );
}

// DR-0074 decision 9 (E2): a document is checked from its nodes and
// its Rhai, every problem in positions: the limits first, the two-way
// check's problems without the checker telling the same place again,
// the checker's in text and at nodes; its values are its nodes'.
#[test]
fn a_document_is_checked_in_positions() {
    let env = env();
    let checked = |inner: &str, expected: Option<&Type>| {
        check_document(
            &document(inner),
            None,
            &env,
            expected,
            &crate::plugins::catalog(),
        )
    };
    let places = |check: &DocumentCheck| -> Vec<(usize, usize)> {
        check
            .diagnostics
            .iter()
            .map(|diagnostic| (diagnostic.from, diagnostic.to))
            .collect()
    };
    // In text, at a node, and a missing value at its node.
    let in_text = checked(
        &format!(
            "{} &gt; 0 &amp;&amp; 1 - &quot;a&quot; &gt; 0",
            value(PROGRESS, None)
        ),
        None,
    );
    assert_eq!(places(&in_text), [(10, 17)]);
    let at_node = checked(&value(STATUS, None), Some(&Type::Integer));
    assert_eq!(places(&at_node), [(1, 2)]);
    let gone = "0190a000-0000-7000-8000-00000000ffff";
    let missing = checked(&format!("{} == &quot;a&quot;", value(gone, None)), None);
    assert_eq!(places(&missing), [(1, 2)]);
    assert!(missing.diagnostics[0].message.contains("missing"));
    // A node joined to a name: the two-way check says so, once.
    let joined = checked(&format!("x{} == 1", value(STATUS, None)), None);
    assert_eq!(places(&joined), [(2, 3)]);
    assert_eq!(
        joined.diagnostics[0].message,
        ProblemKind::NothingRead.message()
    );
    // A clean condition: its type, and its values, each once.
    let condition = checked(&condition(), Some(&Type::Boolean));
    assert_eq!(condition.diagnostics, []);
    assert_eq!(condition.ty, Type::Boolean);
    let named: Vec<String> = condition.values.iter().map(value_name).collect();
    assert_eq!(named, [name(STATUS), name(ASSIGNEES)]);
    assert!(condition.values.iter().all(|value| value.of.is_none()));
    // Past the limits: told first, nothing else read.
    let values: Vec<String> = (0..65).map(|_| value(PROGRESS, None)).collect();
    let over = checked(&values.join(" + "), None);
    assert_eq!(over.diagnostics.len(), 1);
    assert_eq!(
        over.diagnostics[0].message,
        Limit::Nodes { count: 65 }.message()
    );
    assert!(!over.understood);
    // E3: nor are its values.
    assert_eq!(over.values, []);
}

// DR-0074 decision 7 (E2): at a caret of a document, where it is, and
// in code the completer's offers, their ranges in positions.
#[test]
fn a_document_is_completed_at_a_caret() {
    let env = env();
    let complete = |inner: &str, position: usize| {
        complete_document(
            &document(inner),
            None,
            position,
            &env,
            None,
            &crate::plugins::catalog(),
        )
    };
    // After a text value's `.le`: the node at 1, `.le` 2–5.
    let after = complete(&format!("{}.le", value(STATUS, None)), 5);
    assert_eq!(after.place, CaretPlace::Code);
    let len = after
        .completions
        .iter()
        .find(|completion| completion.label == "length")
        .unwrap_or_else(|| panic!("{after:?}"));
    assert_eq!((len.from, len.to), (3, 5));
    // In a text value's `code`: `a` 1, the code 2–8, its node 3, `.le`
    // 4–7.
    let inside = complete(
        &format!(
            "<template>a<code>{}.le</code></template>",
            value(STATUS, None)
        ),
        7,
    );
    assert_eq!(inside.place, CaretPlace::Code);
    let len = inside
        .completions
        .iter()
        .find(|completion| completion.label == "length")
        .unwrap_or_else(|| panic!("{inside:?}"));
    assert_eq!((len.from, len.to), (5, 7));
    // In a text value's text, and in a string of code.
    let text = complete(
        &format!(
            "<template>a b<code>{}.le</code></template>",
            value(STATUS, None)
        ),
        2,
    );
    assert_eq!(
        (text.place, text.completions.len()),
        (CaretPlace::Template, 0)
    );
    let string = complete("x + &quot;ab&quot;", 7);
    assert_eq!(
        (string.place, string.completions.len()),
        (CaretPlace::Text, 0)
    );
}

// DR-0074 decision 9 (E2): a run's error lands on the document through
// the four steps, each where it can go wrong: Rhai's line and column
// over several lines and past its tokenizer's quirks, `to_run`'s edits,
// characters of two UTF-16 units, and the span map; its message holds
// no place of the Rhai run.
#[test]
fn run_errors_land_on_the_document() {
    let env = env();
    // Rhai points at the index `5`; " > [1, 2][5]" starts at 2.
    let inner = format!("{} &gt; [1, 2][5]", value(PROGRESS, None));
    let failing = generate(&document(&inner), None);
    assert_eq!(rewritten(&failing.rhai, &env).text, failing.rhai);
    let error = run_error(&inner);
    assert_eq!(error.positions, Some(12..13), "{error:?}");
    assert!(!error.message.contains("(line "), "{error:?}");
    // On a second line, after a character of two UTF-16 units, and
    // after the `truthy(` `to_run` writes: the `/` is UTF-16 unit 22 of
    // the text, which starts at position 2.
    let inner = format!(
        "{} &amp;&amp;\n  &quot;\u{1F600}&quot; != &quot;&quot; &amp;&amp; 1 / 0 &gt; 0",
        value(NOTES, None)
    );
    let failing = generate(&document(&inner), None);
    assert!(rewritten(&failing.rhai, &env).text.starts_with("truthy("));
    let error = run_error(&inner);
    assert_eq!(error.positions, Some(24..25), "{error:?}");
    assert!(error.message.contains("zero"), "{error:?}");
    // A carriage return ends a `//` comment and starts Rhai's line 2:
    // the `/` is position 20.
    let error = run_error(&format!(
        "{} == &quot;x&quot; // a&#xD;|| 1 / 0 &gt; 0",
        value(NOTES, None)
    ));
    assert_eq!(error.positions, Some(20..21), "{error:?}");
    // A template's `\${` is a column short in Rhai's count: the `/` is
    // position 19.
    let error = run_error(&format!(
        "{} == `\\${{x}}` || 1 / 0 &gt; 0",
        value(NOTES, None)
    ));
    assert_eq!(error.positions, Some(19..20), "{error:?}");
    // Inside a text value's `code`, at 2–9: the index `3` at 7.
    let error = run_error("<template>a<code>[1][3]</code></template>");
    assert_eq!(error.positions, Some(7..8), "{error:?}");
    // A document whose nodes and Rhai disagree is not run.
    let error = run_error(&format!("x{}", value(NOTES, None)));
    assert_eq!(error.positions, Some(2..3), "{error:?}");
}

// DR-0074 decision 4, FR-AUTO-212, FR-AUTO-213: nodes and code agree
// both ways, exactly.
#[test]
fn nodes_and_code_agree_exactly() {
    let problems = |inner: &str, item: Option<&str>| -> Vec<(Range<usize>, ProblemKind)> {
        generate(&document(inner), item)
            .problems()
            .into_iter()
            .map(|problem| (problem.from..problem.to, problem.kind))
            .collect()
    };
    let status = value(STATUS, None);
    let col = column(COLUMN);
    for (_, inner, item) in generation_cases().into_iter().take(13) {
        let expected: &[(Range<usize>, ProblemKind)] =
            if inner.starts_with("<item field=\"checked\"/> == true") {
                &[(1..2, ProblemKind::ItemOutsideForEach)]
            } else {
                &[]
            };
        assert_eq!(problems(&inner, item), expected, "{inner}");
    }
    // Joined to a name before it, or after it.
    assert_eq!(
        problems(&format!("x{status} == 1"), None),
        [(2..3, ProblemKind::NothingRead)]
    );
    assert_eq!(
        problems(&format!("{status}1 == 1"), None),
        [(1..2, ProblemKind::NothingRead)]
    );
    assert_eq!(
        problems(&format!("x.{status}"), None),
        [(3..4, ProblemKind::NothingRead)]
    );
    // A column after a `.`, and one not.
    assert_eq!(
        problems(&format!("row.{col} + {col}"), None),
        [(9..10, ProblemKind::NothingRead)]
    );
    // In a Rhai template's code it is read; in its text, a string, or
    // a comment, it is not.
    assert_eq!(
        problems(
            &format!(
                "`${{{status}}}` + `a {status}` + &quot;{status}&quot; /* {} */ + 1",
                user(ANA)
            ),
            None
        ),
        [
            (13..14, ProblemKind::NothingRead),
            (19..20, ProblemKind::NothingRead),
            (25..26, ProblemKind::NothingRead),
        ]
    );
    // Text spelling a node, and `old(` typed around a picked value.
    let spelled = problems(
        &format!(
            "{} + user(&quot;{ANA}&quot;) + old({status}) + user(status) + x.user(&quot;{ANA}&quot;)",
            name(STATUS)
        ),
        None,
    );
    let kinds: Vec<ProblemKind> = spelled.iter().map(|(_, kind)| *kind).collect();
    assert_eq!(
        kinds,
        [
            ProblemKind::Spelled(Spelled::Value),
            ProblemKind::Spelled(Spelled::User),
            ProblemKind::Spelled(Spelled::Call("old")),
            ProblemKind::Spelled(Spelled::Call("user")),
            ProblemKind::Spelled(Spelled::Call("user")),
        ]
    );
    // The chip's name is 80 characters, from position 1; `user("…")`
    // 44 at 84; `old(`, the node, and `)` cover 131–137.
    assert_eq!(spelled[0].0, 1..81);
    assert_eq!(spelled[1].0, 84..128);
    assert_eq!(spelled[2].0, 131..137);
    // An item joined to what is beside it.
    assert_eq!(
        problems(
            "x.<item field=\"checked\"/> + 1<item field=\"label\"/> + <item field=\"label\"/>y",
            Some("t")
        ),
        [
            (3..4, ProblemKind::NothingRead),
            (8..9, ProblemKind::NothingRead),
            (12..13, ProblemKind::NothingRead),
        ]
    );
}

// DR-0074 E2 (the E1 review): a template's `code` keeps to its
// `${…}`. A comment, a string, a bracket, or a template it opens and
// does not close would read the template's text as code; the edges the
// scanner reads are compared with those generation wrote, and the
// `code` that left something open is the problem.
#[test]
fn a_templates_code_keeps_to_its_interpolation() {
    let problems = |inner: &str| -> Vec<(Range<usize>, ProblemKind)> {
        generate(&document(inner), None)
            .problems()
            .into_iter()
            .map(|problem| (problem.from..problem.to, problem.kind))
            .collect()
    };
    let status = value(STATUS, None);
    // `A` is 1, the `code` 2–10 with its edges, `1 // x` 3–9.
    assert_eq!(
        problems("<template>A<code>1 // x</code>\n}B</template>"),
        [(2..10, ProblemKind::Unclosed)]
    );
    // The comment the first opens swallows `text` and the second's
    // `${`: only the first is at fault.
    assert_eq!(
        problems("<template><code>1 /* </code>text<code> */ + 2</code></template>"),
        [(1..8, ProblemKind::Unclosed)]
    );
    // A `}` that ends the interpolation early, and a template opened.
    assert_eq!(
        problems("<template><code>1 } + 2</code>x</template>"),
        [(1..10, ProblemKind::Unclosed)]
    );
    assert_eq!(
        problems("<template><code>`x</code>y</template>"),
        [(1..5, ProblemKind::Unclosed)]
    );
    // A string opened across a value: the code, and the value read in
    // the string.
    assert_eq!(
        problems(&format!(
            "<template><code>&quot;a</code>{status}<code>b&quot;</code></template>"
        )),
        [
            (1..5, ProblemKind::Unclosed),
            (5..6, ProblemKind::NothingRead)
        ]
    );
    // What a code opens and closes itself is no problem.
    assert_eq!(
        problems(&format!(
            "<template>a<code>`x ${{1}}` + &quot;}}&quot; + #{{b: 1}}.b /* }} */</code>{status}c</template>"
        )),
        []
    );
    // Code text that leaves a string or a comment open across a node:
    // the node is read in text (FR-AUTO-212).
    assert_eq!(
        problems(&format!("&quot;a {status} b&quot;")),
        [(4..5, ProblemKind::NothingRead)]
    );
    assert_eq!(
        problems(&format!("1 // {status}")),
        [(6..7, ProblemKind::NothingRead)]
    );
}

// DR-0074 E2 (the E1 review): an item name is an ASCII name the
// scanner reads, or it is refused: generation reads the document as
// outside a For each, and import refuses the text.
#[test]
fn an_item_name_is_an_ascii_name_or_refused() {
    let inner = "<item field=\"checked\"/> == true";
    for name in ["t", "_t", "task_2", &"t".repeat(64)] {
        assert!(is_item_name(name), "{name}");
        let generated = generate(&document(inner), Some(name));
        assert_eq!(generated.rhai, format!("{name}.checked == true"));
        assert_eq!(generated.problems(), []);
        assert!(import("t.checked", Some(name)).is_ok());
    }
    for name in [
        "",
        "1t",
        "t t",
        "t.x",
        "x) + y(",
        "tâche",
        "t\u{1F600}",
        "-t",
        &"t".repeat(65),
    ] {
        assert!(!is_item_name(name), "{name}");
        let generated = generate(&document(inner), Some(name));
        assert_eq!(generated.rhai, "() == true", "{name}");
        assert_eq!(
            generated.problems(),
            [Problem {
                from: 1,
                to: 2,
                kind: ProblemKind::ItemOutsideForEach
            }],
            "{name}"
        );
        assert_eq!(import("t.checked", Some(name)), Err(ImportError::ItemName));
        assert_eq!(
            import_template("`${t.label}`", Some(name)),
            Err(ImportError::ItemName)
        );
    }
}

// DR-0074 E2 (the E1 review): import refuses text past its bound
// before it reads it; the Rhai of the largest document fits it.
#[test]
fn import_is_bounded_before_it_reads() {
    let long = "x".repeat(MAX_IMPORT_BYTES + 1);
    assert_eq!(import(&long, None), Err(ImportError::TooLarge));
    assert_eq!(import_template(&long, None), Err(ImportError::TooLarge));
    let (_, walked_long) = walked(|| import(&long, None));
    assert_eq!(walked_long, 0);
    // 2,048 carriage returns before a node, each written `${"\r"}`.
    let returns = document(&format!(
        "<template>{}{}</template>",
        "&#xD;".repeat(MAX_TEXT_BYTES),
        value(STATUS, None)
    ));
    assert_eq!(within_limits(&returns), Ok(()));
    let rhai = generate(&returns, None).rhai;
    assert!(rhai.len() <= MAX_IMPORT_BYTES, "{}", rhai.len());
    assert_eq!(import_template(&rhai, None), Ok(Some(returns)));
}

// DR-0074 decision 6, FR-AUTO-209: the generated Rhai of every
// document whose nodes agree with it imports as the document, and
// Rhai imports as a document that generates it unchanged.
#[test]
fn import_gives_the_document_back() {
    for (case, inner, item) in generation_cases() {
        let document = document(&inner);
        let generated = generate(&document, item);
        if !generated.problems().is_empty() {
            continue;
        }
        let imported = if matches!(document, Expression::Template(_)) {
            import_template(&generated.rhai, item).unwrap()
        } else {
            Some(import(&generated.rhai, item).unwrap())
        };
        assert_eq!(imported, Some(document), "{case}: {}", generated.rhai);
    }
    for (case, rhai, item, template) in import_cases() {
        if template {
            continue;
        }
        if let Ok(imported) = import(&rhai, item) {
            assert_eq!(generate(&imported, item).rhai, rhai, "{case}");
        }
    }
    // FR-AUTO-220: refused, not stripped, where the character is.
    assert_eq!(
        import("a\u{1F600}\u{1}b", None),
        Err(ImportError::Forbidden(Forbidden {
            character: '\u{1}',
            at: 3
        }))
    );
    assert_eq!(
        import_template("`\u{FFFE}`", None).map(|_| ()),
        Err(ImportError::Forbidden(Forbidden {
            character: '\u{FFFE}',
            at: 1
        }))
    );
}

// DR-0074 decision 5, FR-AUTO-211: the limits are counted on the
// document; Rhai's own nesting limit still applies to its Rhai.
#[test]
fn the_limits_count_the_document() {
    let listed = |count: usize, separator: &str, open: &str, close: &str| {
        let values: Vec<String> = (0..count).map(|_| value(PROGRESS, None)).collect();
        document(&format!("{open}{}{close}", values.join(separator)))
    };
    let list = listed(64, ", ", "[", "].count()");
    assert_eq!((list.text_bytes(), list.nodes()), (136, 64));
    assert_eq!(within_limits(&list), Ok(()));
    let generated = generate(&list, None);
    assert!(generated.rhai.len() > 2 * crate::MAX_EXPRESSION_BYTES);
    assert_eq!(
        check(&generated.rhai, &env(), Some(&Type::Integer)).diagnostics,
        []
    );
    assert_eq!(
        within_limits(&listed(65, ", ", "[", "].count()")),
        Err(Limit::Nodes { count: 65 })
    );
    let text = document(&"x".repeat(MAX_TEXT_BYTES));
    assert_eq!(within_limits(&text), Ok(()));
    assert_eq!(
        within_limits(&document(&format!(
            "{}\u{e9}",
            "x".repeat(MAX_TEXT_BYTES - 1)
        ))),
        Err(Limit::Text { bytes: 2_049 })
    );
    // A `code` counts as a node, beside what it holds.
    let code = document(&format!(
        "<template>a<code>{} + 1</code></template>",
        value(PROGRESS, None)
    ));
    assert_eq!((code.text_bytes(), code.nodes()), (5, 2));
    // 64 values joined by 63 `+` are refused by Rhai's nesting limit.
    let sum = generate(&listed(64, " + ", "", ""), None);
    let found = check(&sum.rhai, &env(), Some(&Type::Integer)).diagnostics;
    assert_eq!(
        found
            .iter()
            .map(|diagnostic| diagnostic.message.as_str())
            .collect::<Vec<_>>(),
        ["Expression exceeds maximum complexity"]
    );
    // The Rhai of the largest document stays within decision 4's bound:
    // twice the text and 180 bytes a node.
    let largest = document(&format!(
        "{}{}",
        "&quot;".repeat(MAX_TEXT_BYTES - 64 * 3),
        format!(
            "<value block=\"{TASKS}\" column=\"{COLUMN}\" doc=\"{DOC}\" of=\"edited\" row=\"{ROW}\"/> + "
        )
        .repeat(64)
    ));
    assert_eq!(within_limits(&largest), Ok(()));
    let generated = generate(&largest, None);
    assert!(generated.rhai.len() <= 2 * largest.text_bytes() + 180 * largest.nodes());
    // In a template, a carriage return, or a backslash before a node,
    // is written as an interpolation of seven bytes (DR-0074, "Settled
    // with package E1"): 2,048 of them before a node reach the bound of
    // seven times the text, and stay within it.
    for character in ["&#xD;", "\\"] {
        let worst = document(&format!(
            "<template>{}{}</template>",
            character.repeat(MAX_TEXT_BYTES),
            value(STATUS, None)
        ));
        assert_eq!(within_limits(&worst), Ok(()));
        assert_eq!((worst.text_bytes(), worst.nodes()), (MAX_TEXT_BYTES, 1));
        let rhai = generate(&worst, None).rhai;
        assert!(rhai.len() >= 7 * MAX_TEXT_BYTES, "{}", rhai.len());
        assert!(
            rhai.len() <= 7 * worst.text_bytes() + 180 * worst.nodes(),
            "{}",
            rhai.len()
        );
    }
}

// ------------------------------------------- DR-0074 E3 (the field)

// DR-0074 decision 9 (E3): Rhai's compile refusals land on the
// document too: one at the end of the input on an empty range past the
// content, one after a template's `\${` (a column short in Rhai's
// count) on the place Rhai names, not the character before it.
#[test]
fn compile_refusals_land_on_the_document() {
    // `1 +` is positions 1–4: the end is 4.
    let error = run_error("1 +");
    assert_eq!(error.positions, Some(4..4), "{error:?}");
    assert!(!error.message.contains("(line "), "{error:?}");
    // `${x}` is 1–5, the `code` 5–10 (`1 +` 6–9), its `}` at 9.
    let error = run_error("<template>${x}<code>1 +</code></template>");
    assert_eq!(error.positions, Some(9..10), "{error:?}");
    // The checker places the same refusals the same way.
    let env = env();
    let checked = |inner: &str| {
        check_document(
            &document(inner),
            None,
            &env,
            None,
            &crate::plugins::catalog(),
        )
        .diagnostics
        .iter()
        .map(|diagnostic| (diagnostic.from, diagnostic.to))
        .collect::<Vec<_>>()
    };
    assert_eq!(checked("1 +"), [(4, 4)]);
    assert_eq!(
        checked("<template>${x}<code>1 +</code></template>"),
        [(9, 10)]
    );
}

// DR-0074 decision 9 (E3): a run's error at the document's first
// position, at a node (its message naming the node's generated name,
// which the field labels), and inside the `truthy(…)` `to_run` writes
// around a value read as a boolean.
#[test]
fn run_errors_land_at_the_edges() {
    let error = run_error("nope + 1");
    assert_eq!(error.positions, Some(1..2), "{error:?}");
    let gone = "0190a000-0000-7000-8000-00000000ffff";
    let error = run_error(&format!("{} + 1", value(gone, None)));
    assert_eq!(error.positions, Some(1..2), "{error:?}");
    assert!(error.message.contains(&name(gone)), "{error:?}");
    let labels = Labels::from([(name(gone), "Gone".to_owned())]);
    assert!(!labelled(&error.message, &labels).contains("v_"));
    // `1 / 0` is a number read as a boolean, which the run wraps: its
    // `/` at 3.
    let inner = "1 / 0 &amp;&amp; true";
    let failing = generate(&document(inner), None);
    assert!(
        rewritten(&failing.rhai, &env())
            .text
            .starts_with("truthy(1 / 0)")
    );
    let error = run_error(inner);
    assert_eq!(error.positions, Some(3..4), "{error:?}");
}

// DR-0074 decisions 3 and 7 (E3): a caret right before and right after
// a node, at a `code`'s edges, and at a template's edges stands where
// the field draws it.
#[test]
fn a_caret_at_edges_is_placed() {
    let env = env();
    let place = |inner: &str, position: usize| {
        complete_document(
            &document(inner),
            None,
            position,
            &env,
            None,
            &crate::plugins::catalog(),
        )
        .place
    };
    let at_node = format!("{}.le", value(STATUS, None));
    let generated = generate(&document(&at_node), None);
    assert_eq!(generated.rhai_at(1), 0);
    assert_eq!(generated.rhai_at(2), name(STATUS).len());
    assert_eq!(place(&at_node, 1), CaretPlace::Code);
    assert_eq!(place(&at_node, 2), CaretPlace::Code);
    // `a` 1, the `code` 2–5 (`1` at 3), `b` 5, the content 1–6.
    let template = "<template>a<code>1</code>b</template>";
    let places: Vec<CaretPlace> = (1..=6).map(|at| place(template, at)).collect();
    assert_eq!(
        places,
        [
            CaretPlace::Template,
            CaretPlace::Template,
            CaretPlace::Code,
            CaretPlace::Code,
            CaretPlace::Template,
            CaretPlace::Template,
        ]
    );
}

// DR-0074 "Settled with package E2" (E3): a checker's problem that
// does not overlap a two-way problem is kept beside it.
#[test]
fn the_overlap_rule_keeps_other_problems() {
    let checked = check_document(
        &document(&format!(
            "x{} == 1 &amp;&amp; 1 - &quot;a&quot; &gt; 0",
            value(STATUS, None)
        )),
        None,
        &env(),
        None,
        &crate::plugins::catalog(),
    );
    let places: Vec<(usize, usize)> = checked
        .diagnostics
        .iter()
        .map(|diagnostic| (diagnostic.from, diagnostic.to))
        .collect();
    assert_eq!(places, [(2, 3), (12, 19)], "{checked:?}");
    assert_eq!(
        checked.diagnostics[0].message,
        ProblemKind::NothingRead.message()
    );
}

// DR-0074 "Settled with package E2" (E3): edges that differ where no
// `code` lies before them are the whole template's fault, never
// unreported.
#[test]
fn an_edge_with_no_code_before_it_faults_the_template() {
    let generated = generate(
        &document(&format!("<template>a{}</template>", value(STATUS, None))),
        None,
    );
    // `a` 1, the node 2, the closing edge 3–4.
    assert_eq!(generated.end(), 4);
    assert_eq!(
        generated.unclosed(&[]),
        [Problem {
            from: 0,
            to: 4,
            kind: ProblemKind::Unclosed
        }]
    );
}

// DR-0074 decision 9 (E3): a message names values and columns as the
// writer knows them, never by their ids.
#[test]
fn messages_name_values_by_their_labels() {
    let labels = Labels::from([(name(STATUS), "Status".to_owned())]);
    assert_eq!(
        labelled(&format!("‘{}’ is text", name(STATUS)), &labels),
        "‘Status’ is text"
    );
    assert_eq!(
        labelled(&format!("{} and x.{}", name(NOTES), column_rhai()), &labels),
        "a missing value and x.a missing column"
    );
    assert_eq!(labelled("a_b + 1", &labels), "a_b + 1");
    // Only a generated name is written by its label: a key that is a
    // word of the message is left alone (the P1 review's finding).
    let words = Labels::from([
        ("is".to_owned(), "WRONG".to_owned()),
        ("value".to_owned(), "WRONG".to_owned()),
        (name(STATUS), "Status".to_owned()),
    ]);
    assert_eq!(
        labelled(&format!("{} is no value", name(STATUS)), &words),
        "Status is no value"
    );
    // A generated name joined to a suffix never prints its ids.
    assert_eq!(
        labelled(&format!("{}_old is unknown", name(STATUS)), &labels),
        "Status_old is unknown"
    );
    assert_eq!(
        labelled(
            &format!("{}{} is unknown", name(STATUS), name(NOTES)),
            &labels
        ),
        "Status is unknown"
    );
    assert_eq!(
        labelled(&format!("{}_x and {}", name(NOTES), column_rhai()), &labels),
        "a missing value_x and a missing column"
    );
    let joined = labelled(&format!("{}_old", column_rhai()), &labels);
    assert_eq!(joined, "a missing column_old");
    assert!(!labelled(&format!("{}{}", name(NOTES), name(STATUS)), &labels).contains("0190"));
}

// DR-0074 decision 5 (E3): a completion counts the limits first, and
// past them offers and picks nothing.
#[test]
fn a_completion_counts_the_limits_first() {
    let values: Vec<String> = (0..65).map(|_| value(STATUS, None)).collect();
    let over = complete_document(
        &document(&format!("{}.le", values.join(" + "))),
        None,
        1,
        &env(),
        None,
        &crate::plugins::catalog(),
    );
    assert_eq!(
        over,
        DocumentCompletions {
            place: CaretPlace::Text,
            completions: Vec::new()
        }
    );
}
