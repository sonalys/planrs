use serde_json::{Value, json};

use super::{
    MAX_ENV_BYTES, check, check_rule, complete, complete_rule, from_pm, import, other_pages, rhai,
    to_pm,
};
use planrs_richtext::expression::MAX_INPUT_BYTES;

const DOC: &str = "0190a000-0000-7000-8000-00000000d0c1";
const STATUS: &str = "0190a000-0000-7000-8000-00000000a001";

fn status_name() -> String {
    format!(
        "v_{}_prop_{}",
        DOC.replace('-', "_"),
        STATUS.replace('-', "_")
    )
}

fn value_pm() -> Value {
    json!({ "type": "value", "attrs": {
        "doc": DOC, "property": STATUS, "of": null,
        "block": null, "field": null, "row": null, "column": null,
    } })
}

fn paragraph(content: &Value) -> String {
    json!({ "type": "doc", "content": [{ "type": "paragraph", "content": content }] }).to_string()
}

// DR-0074 decision 7 (E2): the field's JSON reads as the stored XML,
// its canonical JSON handed back only when it differs; stored XML
// reads as the field's JSON, or as newer or damaged.
#[test]
fn the_fields_json_and_the_stored_xml_go_both_ways() {
    let held = paragraph(&json!([value_pm(), { "type": "text", "text": " == 1" }]));
    let read = from_pm(&held);
    let xml = format!(
        "<expression v=\"1\"><value doc=\"{DOC}\" property=\"{STATUS}\"/> == 1</expression>"
    );
    assert_eq!(read, json!({ "xml": xml, "canonical": null }));
    assert_eq!(to_pm(&xml)["doc"].to_string(), held);
    // Two texts merge: the canonical JSON comes back.
    let split = paragraph(&json!([
        { "type": "text", "text": "a" },
        { "type": "text", "text": "b" },
    ]));
    assert_eq!(
        from_pm(&split)["canonical"],
        json!({ "type": "doc", "content": [{ "type": "paragraph", "content": [
            { "type": "text", "text": "ab" },
        ] }] })
    );
    assert_eq!(from_pm("{"), json!({ "error": "malformed" }));
    let long = format!("\"{}\"", "x".repeat(MAX_INPUT_BYTES));
    assert_eq!(from_pm(&long), json!({ "error": "tooLarge" }));
    assert_eq!(to_pm("<expression v=\"2\"/>")["error"], "newer");
    assert_eq!(to_pm("1 + 1")["error"], "damaged");
    assert_eq!(to_pm(&long)["error"], "tooLarge");
}

// DR-0074 decision 9 (E2): a check's problems are positions of the
// document, and it names the values it reads.
#[test]
fn a_check_and_a_completion_answer_in_positions() {
    let env = json!({ status_name(): { "type": "string" } }).to_string();
    let held = paragraph(&json!([value_pm(), { "type": "text", "text": " * 2" }]));
    let checked = check(&held, &env, "{\"type\":\"integer\"}", None, "").unwrap();
    assert_eq!(checked["canonical"], Value::Null);
    assert_eq!(checked["diagnostics"][0]["from"], 1);
    assert_eq!(checked["diagnostics"][0]["to"], 6);
    assert_eq!(checked["values"][0]["name"], status_name());
    assert_eq!(checked["values"][0]["value"]["property"], STATUS);
    assert_eq!(
        check(&held, &env, "null", Some("t t"), "").unwrap(),
        json!({ "error": "itemName" })
    );
    assert!(check(&held, "[", "null", None, "").is_err());
    assert!(check(&held, &env, "null", None, "[").is_err());
    let huge = format!("\"{}\"", "x".repeat(MAX_ENV_BYTES));
    assert!(check(&held, &huge, "null", None, "").is_err());
    assert!(check(&held, &env, "null", None, &huge).is_err());
    let dotted = paragraph(&json!([value_pm(), { "type": "text", "text": ".le" }]));
    let completed = complete(&dotted, 5, &env, "null", None, "null").unwrap();
    assert_eq!(completed["place"], "code");
    assert_eq!(completed["canonical"], Value::Null);
    let length = completed["completions"]
        .as_array()
        .unwrap()
        .iter()
        .find(|completion| completion["label"] == "length")
        .unwrap();
    assert_eq!(
        (length["from"].as_u64(), length["to"].as_u64()),
        (Some(3), Some(5))
    );
}

// DR-0074 decision 7 (E3): copying writes the document's Rhai, which
// imports as the document again.
#[test]
fn a_document_gives_its_rhai() {
    let held = paragraph(&json!([value_pm(), { "type": "text", "text": " == 1" }]));
    let generated = rhai(&held, None);
    assert_eq!(generated["rhai"], format!("{} == 1", status_name()));
    let back = import(generated["rhai"].as_str().unwrap_or_default(), None, false);
    assert_eq!(back["doc"].to_string(), held);
    assert_eq!(rhai(&held, Some("t t")), json!({ "error": "itemName" }));
    assert_eq!(rhai("{", None), json!({ "error": "malformed" }));
}

// DR-0074 decision 6 (E2): a paste imports as a document, or is
// refused before anything is read.
#[test]
fn a_paste_imports_or_is_refused() {
    let pasted = format!("{} == 1", status_name());
    let imported = import(&pasted, None, false);
    assert_eq!(
        imported["doc"].to_string(),
        paragraph(&json!([
            value_pm(),
            { "type": "text", "text": " == 1" },
        ]))
    );
    assert_eq!(import("1 + 1", None, true), json!({ "template": null }));
    assert_eq!(
        import("\"a\"", None, true)["xml"],
        "<expression v=\"1\"><template>a</template></expression>"
    );
    assert_eq!(
        import("t.checked", Some("1t"), false),
        json!({ "error": "itemName" })
    );
    let long = "x".repeat(MAX_INPUT_BYTES + 1);
    assert_eq!(import(&long, None, false), json!({ "error": "tooLarge" }));
    let forbidden = import("a\u{1}", None, false);
    assert_eq!(forbidden["error"], "forbidden");
    assert_eq!(forbidden["character"], "U+0001");
    assert_eq!(forbidden["at"], 1);
}

// DR-0074 decision 9 (E3): messages name values as the writer knows
// them, by the labels the app hands, never by a generated name; a word
// of the message that is a key but no generated name stays as it is
// (the P1 review, package P2).
#[test]
fn messages_name_values_by_their_labels() {
    let held = paragraph(&json!([
        value_pm(),
        { "type": "text", "text": " == nope" },
    ]));
    let env = json!({ status_name(): { "type": "string" } }).to_string();
    let labels = json!({ status_name(): "Status", "nope": "Nope" }).to_string();
    let checked = check(&held, &env, "null", None, &labels).unwrap();
    assert_eq!(
        checked["diagnostics"][0]["message"], "‘nope’ is not a value of this automation",
        "{checked}"
    );
}

fn header_xml() -> String {
    format!("<expression v=\"1\"><value doc=\"{DOC}\" property=\"{STATUS}\"/>.changed</expression>")
}

// DR-0074 package P3 (FR-AUTO-153, FR-AUTO-162): a rule's field is
// checked as its rule reads it: a header as one, anything else in the
// scope its header gives, where the header's value as it was holds and
// outside it does not.
#[test]
fn a_rules_field_is_checked_as_its_rule_reads_it() {
    let env = json!({ status_name(): { "type": "string" } }).to_string();
    let header = paragraph(&json!([value_pm(), { "type": "text", "text": ".changed" }]));
    let role = json!({ "header": true, "page": DOC }).to_string();
    let checked = check_rule(&header, (&env, "null"), None, "", &role).unwrap();
    assert_eq!(checked["understood"], true, "{checked}");
    assert_eq!(checked["diagnostics"], json!([]), "{checked}");
    assert_eq!(checked["values"][0]["name"], status_name());
    let not_a_header = paragraph(&json!([{ "type": "text", "text": "1 + 1" }]));
    let refused = check_rule(&not_a_header, (&env, "null"), None, "", &role).unwrap();
    assert_eq!(refused["understood"], false, "{refused}");
    assert!(!refused["diagnostics"].as_array().unwrap().is_empty());

    let mut old = value_pm();
    old["attrs"]["of"] = json!("old");
    let body = paragraph(&json!([old, { "type": "text", "text": " != " }, value_pm()]));
    let in_scope = json!({ "on": header_xml(), "page": DOC }).to_string();
    let held = check_rule(&body, (&env, "null"), None, "", &in_scope).unwrap();
    assert_eq!(held["diagnostics"], json!([]), "{held}");
    let unscoped = check_rule(&body, (&env, "null"), None, "", "{}").unwrap();
    assert!(
        !unscoped["diagnostics"].as_array().unwrap().is_empty(),
        "{unscoped}"
    );
    assert!(check_rule(&body, (&env, "null"), None, "", "{\"what\":1}").is_err());
    let huge = format!("\"{}\"", "x".repeat(MAX_ENV_BYTES));
    assert!(check_rule(&body, (&env, "null"), None, "", &huge).is_err());
}

// FR-AUTO-170 (P3): a rule's completion offers `old(` only where its
// rule's scope holds it.
#[test]
fn a_rules_completion_offers_the_change_only_in_scope() {
    let env = json!({ status_name(): { "type": "string" } }).to_string();
    let body = paragraph(&json!([{ "type": "text", "text": "ol" }]));
    let offers = |role: &str| -> bool {
        complete_rule(&body, 3, (&env, "null"), None, "", role).unwrap()["completions"]
            .as_array()
            .unwrap()
            .iter()
            .any(|completion| {
                completion["label"]
                    .as_str()
                    .is_some_and(|l| l.starts_with("old"))
            })
    };
    let in_scope = json!({ "on": header_xml(), "page": DOC }).to_string();
    assert!(offers(&in_scope));
    assert!(!offers("{}"));
}

// FR-AUTO-156 (P3): in a header, a value's `.` offers the events its
// kind has, and a list's entries' fields; a single value only changes.
#[test]
fn a_headers_dot_offers_the_events_its_value_has() {
    let tasks = "0190a000-0000-7000-8000-00000000b0b1";
    let tasks_name = format!(
        "v_{}_blk_{}",
        DOC.replace('-', "_"),
        tasks.replace('-', "_")
    );
    let env = json!({
        status_name(): { "type": "string" },
        tasks_name: { "type": "list", "item": { "type": "record", "fields": {
            "checked": { "type": "boolean" }, "label": { "type": "string" },
        } } },
    })
    .to_string();
    let list = json!({ "type": "value", "attrs": {
        "doc": DOC, "block": tasks, "of": null,
        "property": null, "field": null, "row": null, "column": null,
    } });
    let header = json!({ "header": true, "page": DOC }).to_string();
    let offered = |doc: &str, at: usize| -> Vec<String> {
        complete_rule(doc, at, (&env, "null"), None, "", &header).unwrap()["completions"]
            .as_array()
            .unwrap()
            .iter()
            .map(|completion| completion["label"].as_str().unwrap().to_owned())
            .collect()
    };
    let dot = paragraph(&json!([list, { "type": "text", "text": "." }]));
    assert_eq!(
        offered(&dot, 3),
        ["changed", "added", "removed", "checked", "label"]
    );
    let typed = paragraph(&json!([list, { "type": "text", "text": ".a" }]));
    assert_eq!(offered(&typed, 4), ["added"]);
    let single = paragraph(&json!([value_pm(), { "type": "text", "text": "." }]));
    assert_eq!(offered(&single, 3), ["changed"]);
}

// FR-AUTO-222 (P2d): the other pages an automation's rules name values
// of, each with those values' generated names, once each; the page's
// own are none of them.
#[test]
fn an_automations_other_pages_are_listed_with_their_values() {
    let other = "0190a000-0000-7000-8000-00000000f001";
    let theirs = "0190a000-0000-7000-8000-00000000f0a1";
    let status = format!("<value doc=\"{DOC}\" property=\"{STATUS}\"/>");
    let their = format!("<value doc=\"{other}\" property=\"{theirs}\"/>");
    let automation = json!({
        "name": "Copy",
        "rules": [{
            "on": format!("<expression v=\"1\">{status}.changed</expression>"),
            "if": [format!("<expression v=\"1\">{their} == {their}</expression>")],
            "then": [{
                "kind": "set",
                "target": { "value": { "doc": other, "property": theirs } },
                "value": format!("<expression v=\"1\">{status}</expression>"),
            }],
        }],
    });
    let listed = other_pages(&automation.to_string(), DOC).unwrap();
    let name = format!(
        "v_{}_prop_{}",
        other.replace('-', "_"),
        theirs.replace('-', "_")
    );
    assert_eq!(listed, json!({ other: [name] }));
    // Non-property nodes on another page (block, field, row, cell) are
    // never listed, and an empty page id lists none.
    let other_block =
        format!("<value block=\"0190a000-0000-7000-8000-00000000b001\" doc=\"{other}\"/>");
    let other_field = format!(
        "<value block=\"0190a000-0000-7000-8000-00000000b002\" doc=\"{other}\" field=\"checked\"/>"
    );
    let with_blocks = json!({
        "name": "Blocks",
        "rules": [{
            "on": format!("<expression v=\"1\">{status}.changed</expression>"),
            "if": [format!("<expression v=\"1\">{other_block} == {other_field}</expression>")],
            "then": [{
                "kind": "set",
                "target": { "value": { "doc": DOC, "property": STATUS } },
                "value": format!("<expression v=\"1\">{status}</expression>"),
            }],
        }],
    });
    assert_eq!(
        other_pages(&with_blocks.to_string(), DOC).unwrap(),
        json!({})
    );
    assert_eq!(other_pages(&automation.to_string(), "").unwrap(), json!({}));
    // One stored with WHEN, IF, and THEN names none.
    let shape_1 = json!({ "name": "Old", "when": [], "if": [], "then": [] });
    assert_eq!(other_pages(&shape_1.to_string(), DOC).unwrap(), json!({}));
    assert!(other_pages("{", DOC).is_err());
}

// DR-0074 decisions 5 and 7 (E3): a completion counts the limits
// before it reads the types, and hands the canonical document back.
#[test]
fn a_completion_counts_the_limits_and_gives_the_canonical() {
    let values: Vec<Value> = (0..65)
        .flat_map(|_| [value_pm(), json!({ "type": "text", "text": "+" })])
        .collect();
    let over = paragraph(&Value::Array(values));
    assert_eq!(
        complete(&over, 1, "[", "null", None, "").unwrap(),
        json!({ "place": "text", "completions": [], "canonical": null })
    );
    let split = paragraph(&json!([
        { "type": "text", "text": "a" },
        { "type": "text", "text": "b" },
    ]));
    let completed = complete(&split, 3, "{}", "null", None, "").unwrap();
    assert_eq!(
        completed["canonical"]["content"][0]["content"][0]["text"],
        "ab"
    );
}

// FR-AUTO-226: in a header, `#Table.` offers events and table columns
// (inserting `.v_col_<id>` from the dot so `import` lifts them into
// `<column/>` chips), and `#Table.#Col.` offers `changed`.
#[test]
fn header_dot_completion_offers_columns_and_column_changed() {
    let table = "0190a000-0000-7000-8000-00000000b0b2";
    let col_amount = "0190a000-0000-7000-8000-00000000c001";
    let col_status = "0190a000-0000-7000-8000-00000000c002";
    let col_unnamed = "0190a000-0000-7000-8000-00000000c003";
    let table_name = format!(
        "v_{}_blk_{}",
        DOC.replace('-', "_"),
        table.replace('-', "_")
    );
    let amount_key = planrs_automation::dsl::document::column_name(col_amount);
    let status_key = planrs_automation::dsl::document::column_name(col_status);
    let unnamed_key = planrs_automation::dsl::document::column_name(col_unnamed);
    let env = json!({
        table_name: {
            "type": "list",
            "item": {
                "type": "record",
                "fields": {
                    amount_key.clone(): { "type": "integer" },
                    status_key.clone(): { "type": "string" },
                    unnamed_key: { "type": "string" },
                }
            }
        }
    })
    .to_string();
    let labels = json!({
        amount_key.clone(): "Amount",
        status_key: "Status",
    })
    .to_string();
    let table_node = json!({ "type": "value", "attrs": {
        "doc": DOC, "block": table, "of": null,
        "property": null, "field": null, "row": null, "column": null,
    } });
    let col_node = json!({ "type": "column", "attrs": { "id": col_amount } });
    let header = json!({ "header": true, "page": DOC }).to_string();

    // `#Table.` offers events + columns by display label, with `from` at `.`
    // and `insert` as `.v_col_<id>` so `import` produces `[Text("."), Column]`,
    // while skipping unlabelled columns (never offering `"a missing column"`).
    let after_table = paragraph(&json!([table_node, { "type": "text", "text": "." }]));
    let offered = complete_rule(&after_table, 3, (&env, "null"), None, &labels, &header)
        .unwrap()["completions"]
        .as_array()
        .unwrap()
        .clone();
    assert!(
        !offered.iter().any(|item| {
            let label = item["label"].as_str().unwrap_or_default();
            let insert = item["insert"].as_str().unwrap_or_default();
            label.contains("missing column") || insert.contains(col_unnamed)
        }),
        "unlabelled column must be skipped: {offered:?}"
    );
    let amount_item = offered
        .iter()
        .find(|item| item["label"] == "Amount")
        .expect("Amount column offered");
    assert_eq!(amount_item["from"], 2);
    assert_eq!(amount_item["to"], 3);
    assert_eq!(amount_item["insert"], format!(".{amount_key}"));
    let lifted = import(amount_item["insert"].as_str().unwrap(), None, false);
    assert_eq!(
        lifted["doc"]["content"][0]["content"],
        json!([{ "type": "text", "text": "." }, col_node])
    );

    // `#Table.#Amount.` offers `changed` (fixing `last.starts_with("v_")`).
    let after_col = paragraph(&json!([
        table_node,
        { "type": "text", "text": "." },
        col_node,
        { "type": "text", "text": "." },
    ]));
    let col_events = complete_rule(&after_col, 5, (&env, "null"), None, &labels, &header).unwrap()
        ["completions"]
        .as_array()
        .unwrap()
        .clone();
    assert_eq!(col_events.len(), 1, "{col_events:?}");
    assert_eq!(col_events[0]["label"], "changed");
    assert_eq!(col_events[0]["from"], 5);
    assert_eq!(col_events[0]["to"], 5);
    assert!(
        col_events[0]["info"]
            .as_str()
            .unwrap()
            .contains("entry or row")
    );
}

// FR-AUTO-228: in expressions, `#Table.` offers labelled table columns
// (inserting `.v_col_<id>` from the dot), and `#Table.#Col.` offers
// type-matched aggregations (`sum`/`avg`/`median`/`percentile` for numbers,
// `join`/`unique` for text, `min`/`max` for dates).
#[test]
fn expression_dot_completion_offers_table_columns_and_type_matched_aggregations() {
    let table = "0190a000-0000-7000-8000-00000000b0b2";
    let col_amount = "0190a000-0000-7000-8000-00000000c001";
    let col_status = "0190a000-0000-7000-8000-00000000c002";
    let col_due = "0190a000-0000-7000-8000-00000000c003";
    let table_name = format!(
        "v_{}_blk_{}",
        DOC.replace('-', "_"),
        table.replace('-', "_")
    );
    let amount_key = planrs_automation::dsl::document::column_name(col_amount);
    let status_key = planrs_automation::dsl::document::column_name(col_status);
    let due_key = planrs_automation::dsl::document::column_name(col_due);
    let env = json!({
        table_name: {
            "type": "list",
            "item": {
                "type": "record",
                "fields": {
                    amount_key.clone(): { "type": "integer" },
                    status_key.clone(): { "type": "string" },
                    due_key.clone(): { "type": "time" },
                }
            }
        }
    })
    .to_string();
    let labels = json!({
        amount_key.clone(): "Amount",
        status_key: "Status",
        due_key: "Due",
    })
    .to_string();
    let table_node = json!({ "type": "value", "attrs": {
        "doc": DOC, "block": table, "of": null,
        "property": null, "field": null, "row": null, "column": null,
    } });
    let formula = json!({ "formula": true, "page": DOC }).to_string();

    // `#Table.am` filters to `Amount` with `from` covering `.` and `insert = ".v_col_<id>"`.
    let typing_col = paragraph(&json!([table_node, { "type": "text", "text": ".am" }]));
    let col_offers = complete_rule(&typing_col, 5, (&env, "null"), None, &labels, &formula)
        .unwrap()["completions"]
        .as_array()
        .unwrap()
        .clone();
    let amount = col_offers
        .iter()
        .find(|item| item["label"] == "Amount")
        .expect("Amount offered");
    assert_eq!(amount["kind"], "field");
    assert_eq!(amount["detail"], "[]whole number");
    assert_eq!(amount["from"], 2);
    assert_eq!(amount["to"], 5);
    assert_eq!(amount["insert"], format!(".{amount_key}"));
    let lifted = import(amount["insert"].as_str().unwrap(), None, false);
    assert_eq!(
        lifted["doc"]["content"][0]["content"],
        json!([
            { "type": "text", "text": "." },
            { "type": "column", "attrs": { "id": col_amount } }
        ])
    );

    let offers_after_col = |col_id: &str| -> Vec<(String, String, String)> {
        let doc = paragraph(&json!([
            table_node,
            { "type": "text", "text": "." },
            { "type": "column", "attrs": { "id": col_id } },
            { "type": "text", "text": "." },
        ]));
        complete_rule(&doc, 5, (&env, "null"), None, &labels, &formula).unwrap()["completions"]
            .as_array()
            .unwrap()
            .iter()
            .map(|item| {
                (
                    item["label"].as_str().unwrap().to_owned(),
                    item["insert"].as_str().unwrap().to_owned(),
                    item["detail"].as_str().unwrap().to_owned(),
                )
            })
            .collect()
    };
    let has_insert = |ops: &[(String, String, String)], insert: &str| {
        ops.iter().any(|(_, ins, _)| ins == insert)
    };
    let has_direct_percentile = |ops: &[(String, String, String)]| {
        ops.iter()
            .any(|(label, _, detail)| label == "percentile" && detail == "a number → a number")
    };

    let num_ops = offers_after_col(col_amount);
    for ins in [
        "sum()", "avg()", "median()", "min()", "max()", "count()", "unique()",
    ] {
        assert!(has_insert(&num_ops, ins), "missing {ins} in {num_ops:?}");
    }
    assert!(
        has_direct_percentile(&num_ops),
        "missing direct percentile in {num_ops:?}"
    );
    assert!(
        !has_insert(&num_ops, "join("),
        "unexpected join( in {num_ops:?}"
    );

    let text_ops = offers_after_col(col_status);
    for ins in ["join(", "unique()", "count()"] {
        assert!(has_insert(&text_ops, ins), "missing {ins} in {text_ops:?}");
    }
    for ins in ["sum()", "avg()", "median()"] {
        assert!(
            !has_insert(&text_ops, ins),
            "unexpected direct {ins} in {text_ops:?}"
        );
    }
    assert!(
        !has_direct_percentile(&text_ops),
        "unexpected direct percentile in {text_ops:?}"
    );

    let date_ops = offers_after_col(col_due);
    for ins in ["min()", "max()", "count()", "unique()"] {
        assert!(has_insert(&date_ops, ins), "missing {ins} in {date_ops:?}");
    }
    for ins in ["sum()", "avg()", "join("] {
        assert!(
            !has_insert(&date_ops, ins),
            "unexpected direct {ins} in {date_ops:?}"
        );
    }
}
