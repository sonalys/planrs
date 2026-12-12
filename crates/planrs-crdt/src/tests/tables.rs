use super::*;
use crate::automations::{page_list_members, written_label};

// FR-COLLAB-084, FR-CHECK-100 (DR-0068 5d-2): `set_blocks_fields` writes
// an entry's `label` as plain text over `text:labels` (preserving inline
// formatting) without storing `<entry>|label`, while writing a table row's
// column named `"label"` into `map:fields`.
#[test]
fn set_blocks_fields_routes_entry_labels_to_root_and_row_label_columns_to_fields() {
    const PAGE: &str = "0190a000-0000-7000-8000-000000000004";
    let mut r1 = serde_json::Map::new();
    r1.insert(
        "label".to_owned(),
        json!({ "type": "string", "value": "Old" }),
    );
    let mut doc = table_device(PAGE, "t1", &[("label", "Label", "string")], &[("r1", r1)]);
    doc.add_blocks(&[
        NewBlock {
            block: json!({ "id": "list", "type": "checklist", "title": "Tasks" }),
            parent: None,
            before: None,
            label: None,
        },
        NewBlock {
            block: entry("e1", "Buy milk", false),
            parent: Some("list".into()),
            before: None,
            label: Some(BUY_MILK.into()),
        },
    ])
    .unwrap();

    let _ = doc.take_recorded_update();
    let before_updates = recorded(&doc);
    let updates = vec![
        (
            "e1".to_owned(),
            BTreeMap::from([
                ("label".to_owned(), json!("Buy oat milk")),
                ("checked".to_owned(), json!(true)),
            ]),
        ),
        (
            "r1".to_owned(),
            BTreeMap::from([(
                "label".to_owned(),
                json!({ "type": "string", "value": "Row" }),
            )]),
        ),
    ];
    assert_eq!(doc.set_blocks_fields(&updates).unwrap(), 2);
    assert_eq!(recorded(&doc), before_updates + 1, "one atomic update");

    assert_eq!(field_of(&doc, "e1", "label"), Some(json!("Buy oat milk")));
    assert_eq!(field_of(&doc, "e1", "checked"), Some(json!(true)));
    assert!(doc.label_rich_text("e1").unwrap().contains("<b>milk</b>"));
    assert_eq!(
        field_of(&doc, "r1", "label"),
        Some(json!({ "type": "string", "value": "Row" }))
    );
    assert_eq!(doc.label_rich_text("r1"), None);

    let txn = doc.doc.transact();
    assert!(doc.fields.get(&txn, "e1|label").is_none());
    assert!(doc.fields.get(&txn, "r1|label").is_some());
}

// FR-AUTO-224: a table row whose column ids collide with entry field
// names (`label`, `checked`, `indent`) is read and triggered from
// `map:fields` untouched, never confused with a checklist entry's label.
#[test]
fn table_row_with_entry_named_columns_triggers_and_reads_untouched() {
    const PAGE: &str = "0190a000-0000-7000-8000-00000000d109";
    const TABLE: &str = "0190a000-0000-7000-8000-00000000b109";
    const ROW1: &str = "0190a000-0000-7000-8000-00000000f109";

    let mut r1 = serde_json::Map::new();
    r1.insert(
        "label".to_owned(),
        json!({ "type": "string", "value": "Alpha" }),
    );
    r1.insert(
        "checked".to_owned(),
        json!({ "type": "string", "value": "Yes" }),
    );
    r1.insert(
        "indent".to_owned(),
        json!({ "type": "string", "value": "Deep" }),
    );
    let mut doc = table_device(
        PAGE,
        TABLE,
        &[
            ("label", "Label", "string"),
            ("checked", "Checked", "string"),
            ("indent", "Indent", "string"),
        ],
        &[(ROW1, r1)],
    );
    doc.create_property(PAGE, "Out", &json!({ "type": "string", "value": "" }), 1)
        .unwrap();
    let automation = json!({
        "name": "Row label watch",
        "context": {
            "cell_label": {
                "kind": "property",
                "block": ROW1,
                "name": "label",
                "type": "string",
                "typed": true,
                "source": { "kind": "cell", "label": "Label" }
            },
            "cell_checked": {
                "kind": "property",
                "block": ROW1,
                "name": "checked",
                "type": "string",
                "typed": true,
                "source": { "kind": "cell", "label": "Checked" }
            },
            "cell_indent": {
                "kind": "property",
                "block": ROW1,
                "name": "indent",
                "type": "string",
                "typed": true,
                "source": { "kind": "cell", "label": "Indent" }
            },
            "out": { "kind": "property", "name": "Out", "type": "string", "typed": true }
        },
        "when": [{ "kind": "changed", "handle": "cell_label" }],
        "then": [{
            "kind": "set",
            "handle": "out",
            "value": "cell_label + \":\" + cell_checked + \":\" + cell_indent"
        }]
    });
    doc.set_automation("a1", &automation).unwrap();
    let _ = doc.take_local_changes();

    doc.set_block_fields(
        ROW1,
        &json!({ "label": { "type": "string", "value": "Beta" } }),
    )
    .unwrap();
    let mut changes = doc.take_local_changes();
    let runs = doc.run_automations_for(&mut changes, NOW);
    assert_eq!(runs.len(), 1, "{runs:?}");
    assert!(
        matches!(runs[0].result, AutomationResult::Ran { .. }),
        "{runs:?}"
    );
    assert_eq!(
        doc.get_properties().unwrap()["Out"],
        json!({ "type": "string", "value": "Beta:Yes:Deep" })
    );
}

/// Helper: builds a page with one table block, given columns `(id, name,
/// column_type)`, and given rows `(id, cells_object)`.
fn table_device(
    page_id: &str,
    table_id: &str,
    columns: &[(&str, &str, &str)],
    rows: &[(&str, serde_json::Map<String, Value>)],
) -> CrdtDocument {
    let mut doc = CrdtDocument::new();
    doc.set_page_id(page_id);
    doc.declare_page(page_id).unwrap();
    let mut blocks = vec![NewBlock {
        block: json!({ "id": table_id, "type": "table" }),
        parent: None,
        before: None,
        label: None,
    }];
    for (id, name, col_type) in columns {
        blocks.push(NewBlock {
            block: json!({
                "id": id,
                "type": "column",
                "name": name,
                "columnType": col_type,
            }),
            parent: Some(table_id.to_owned()),
            before: None,
            label: None,
        });
    }
    for (id, cells) in rows {
        let mut obj = serde_json::Map::new();
        obj.insert("id".to_owned(), json!(id));
        obj.insert("type".to_owned(), json!("row"));
        for (k, v) in cells {
            obj.insert(k.clone(), v.clone());
        }
        blocks.push(NewBlock {
            block: Value::Object(obj),
            parent: Some(table_id.to_owned()),
            before: None,
            label: None,
        });
    }
    doc.add_blocks(&blocks).unwrap();
    doc.enable_update_recording();
    let _ = doc.take_recorded_update();
    let _ = doc.take_local_changes();
    doc
}

// FR-COLLAB-080: `column` blocks declare `name` and `columnType` string
// fields (zero `""`, never `type`); malformed values read tolerantly,
// record copies are ignored, retyping drops them, and concurrent rename +
// retype + reorder merge cleanly.
#[test]
fn table_column_blocks_declare_name_and_column_type_and_merge_concurrent_edits() {
    const PAGE: &str = "0190a000-0000-7000-8000-000000000001";
    let mut a = table_device(
        PAGE,
        "t1",
        &[("c1", "Title", "string"), ("c2", "Count", "integer")],
        &[],
    );
    // Declared fields live in `map:fields`, not in `map:blocks`.
    {
        let txn = a.doc.transact();
        let Some(yrs::Out::Any(Any::Map(rec))) = a.page_blocks.get(&txn, "c1") else {
            panic!("column record missing");
        };
        assert_eq!(rec.get("type"), Some(&Any::String("column".into())));
        assert!(rec.get("name").is_none());
        assert!(rec.get("columnType").is_none());
        assert_eq!(
            a.fields.get(&txn, "c1|name"),
            Some(yrs::Out::Any(Any::String("Title".into())))
        );
        assert_eq!(
            a.fields.get(&txn, "c1|columnType"),
            Some(yrs::Out::Any(Any::String("string".into())))
        );
    }

    // Concurrent rename (A) + columnType change (B) + column reorder (C) all merge.
    let base_state = a.encode_state();
    let mut b = CrdtDocument::restore(&base_state, &[]).unwrap();
    b.enable_update_recording();
    let mut c = CrdtDocument::restore(&base_state, &[]).unwrap();
    c.enable_update_recording();

    a.set_block_fields("c1", &json!({ "name": "Summary" }))
        .unwrap();
    let up_a = a.take_recorded_update().unwrap();

    b.set_block_fields("c1", &json!({ "columnType": "url" }))
        .unwrap();
    let up_b = b.take_recorded_update().unwrap();

    c.move_blocks(&["c2".to_owned()], Some("t1"), Some("c1"))
        .unwrap();
    let up_c = c.take_recorded_update().unwrap();

    a.merge_trusted_update(&up_b).unwrap();
    a.merge_trusted_update(&up_c).unwrap();
    b.merge_trusted_update(&up_a).unwrap();
    b.merge_trusted_update(&up_c).unwrap();
    c.merge_trusted_update(&up_a).unwrap();
    c.merge_trusted_update(&up_b).unwrap();
    let inside = a.blocks_inside("t1").unwrap();
    assert_eq!(inside, b.blocks_inside("t1").unwrap());
    assert_eq!(inside, c.blocks_inside("t1").unwrap());
    assert_eq!(inside.len(), 2);
    assert_eq!(inside[0]["id"], "c2");
    assert_eq!(inside[1]["id"], "c1");
    assert_eq!(inside[1]["type"], "column");
    assert_eq!(inside[1]["name"], "Summary");
    assert_eq!(inside[1]["columnType"], "url");

    // Tolerant reading (FR-COLLAB-040, FR-COLLAB-041): malformed field
    // kinds zero to `""` and record copies of `name`/`columnType` are ignored.
    {
        let mut txn = a.doc.transact_mut();
        a.fields.insert(&mut txn, "c1|name", Any::from(123_i64));
        a.fields.insert(&mut txn, "c1|columnType", Any::Bool(true));
        a.page_blocks.insert(
            &mut txn,
            "c1",
            json_to_any(&json!({
                "id": "c1",
                "type": "column",
                "name": "Shadow",
                "columnType": "integer"
            }))
            .unwrap(),
        );
    }
    let col = a.block("c1").unwrap().unwrap();
    assert_eq!(col["type"], "column");
    assert_eq!(col["name"], "");
    assert_eq!(col["columnType"], "");

    // Retyping a column drops `name` and `columnType` (FR-COLLAB-042).
    a.patch_block("c2", &json!({ "type": "text", "value": "hi" }))
        .unwrap();
    let txn = a.doc.transact();
    assert!(a.fields.get(&txn, "c2|name").is_none());
    assert!(a.fields.get(&txn, "c2|columnType").is_none());
}

// FR-COLLAB-081: `row` blocks store cell values solely in `map:fields`
// (add_blocks & patch_block route non-id/type/parent keys into map:fields,
// skipping null on add and removing on patch; extra record keys are stripped).
#[test]
fn table_row_blocks_keep_cells_solely_in_fields() {
    const PAGE: &str = "0190a000-0000-7000-8000-000000000001";
    let mut cells = serde_json::Map::new();
    cells.insert(
        "c1".to_owned(),
        json!({ "type": "string", "value": "Alpha" }),
    );
    cells.insert("c2".to_owned(), Value::Null);
    let mut a = table_device(
        PAGE,
        "t1",
        &[("c1", "Name", "string"), ("c2", "Qty", "integer")],
        &[("r1", cells)],
    );

    // `map:blocks` holds ONLY `id` and `type`; `c2: null` wrote no field.
    {
        let txn = a.doc.transact();
        let Some(yrs::Out::Any(Any::Map(rec))) = a.page_blocks.get(&txn, "r1") else {
            panic!("row record missing");
        };
        assert_eq!(rec.len(), 2, "{rec:?}");
        assert_eq!(rec.get("id"), Some(&Any::String("r1".into())));
        assert_eq!(rec.get("type"), Some(&Any::String("row".into())));
        assert!(a.fields.get(&txn, "r1|c1").is_some());
        assert!(a.fields.get(&txn, "r1|c2").is_none());
    }

    // `patch_block` routes cell writes into `map:fields` and removes on `null`.
    assert!(
        a.patch_block(
            "r1",
            &json!({
                "c1": null,
                "c2": { "type": "integer", "value": 9 }
            })
        )
        .unwrap()
    );
    let row = a.block("r1").unwrap().unwrap();
    assert!(row.get("c1").is_none());
    assert_eq!(row["c2"], json!({ "type": "integer", "value": 9 }));

    // Extra keys stuffed directly in `map:blocks` (even `value` or `c2`)
    // are ignored; `map:fields` is the single source of truth (FR-COLLAB-041).
    {
        let mut txn = a.doc.transact_mut();
        a.page_blocks.insert(
            &mut txn,
            "r1",
            json_to_any(&json!({
                "id": "r1",
                "type": "row",
                "value": "bogus",
                "table": "bogus",
                "c2": "shadow"
            }))
            .unwrap(),
        );
    }
    let row = a.block("r1").unwrap().unwrap();
    assert!(row.get("value").is_none());
    assert!(row.get("table").is_none());
    assert_eq!(row["c2"], json!({ "type": "integer", "value": 9 }));
    assert_eq!(row["parent"], "t1");

    // Concurrent edits to two columns of one row merge cleanly.
    let mut b = CrdtDocument::restore(&a.encode_state(), &[]).unwrap();
    b.enable_update_recording();
    let _ = a.take_recorded_update();
    a.set_block_fields(
        "r1",
        &json!({ "c1": { "type": "string", "value": "Beta" } }),
    )
    .unwrap();
    let up_a = a.take_recorded_update().unwrap();
    b.set_block_fields("r1", &json!({ "c2": { "type": "integer", "value": 42 } }))
        .unwrap();
    let up_b = b.take_recorded_update().unwrap();
    a.merge_trusted_update(&up_b).unwrap();
    b.merge_trusted_update(&up_a).unwrap();
    assert_eq!(a.block("r1").unwrap(), b.block("r1").unwrap());
    let merged = a.block("r1").unwrap().unwrap();
    assert_eq!(merged["c1"], json!({ "type": "string", "value": "Beta" }));
    assert_eq!(merged["c2"], json!({ "type": "integer", "value": 42 }));
}

// FR-COLLAB-082: retyping a `row` block removes all its existing fields
// in `map:fields` in the same transaction (both via `patch_block` and
// `set_block`/`store_block`).
#[test]
fn retyping_a_row_block_drops_all_existing_fields() {
    const PAGE: &str = "0190a000-0000-7000-8000-000000000002";
    let mut r1_cells = serde_json::Map::new();
    r1_cells.insert("c1".to_owned(), json!({ "type": "string", "value": "A" }));
    r1_cells.insert("name".to_owned(), json!({ "type": "string", "value": "B" }));
    let mut r2_cells = serde_json::Map::new();
    r2_cells.insert("c1".to_owned(), json!({ "type": "integer", "value": 7 }));
    r2_cells.insert(
        "value".to_owned(),
        json!({ "type": "string", "value": "Z" }),
    );
    let mut doc = table_device(
        PAGE,
        "t1",
        &[("c1", "Col", "string")],
        &[("r1", r1_cells), ("r2", r2_cells)],
    );

    // Retype r1 via `patch_block` to `column` (without specifying `name`).
    doc.patch_block("r1", &json!({ "type": "column" })).unwrap();
    {
        let txn = doc.doc.transact();
        assert!(doc.fields.get(&txn, "r1|c1").is_none());
        assert!(doc.fields.get(&txn, "r1|name").is_none());
    }

    // Retype r2 via `patch_block` to `text` specifying `value` (record key,
    // NOT a field in `map:fields`) — old `r2|value` field must still be dropped.
    doc.patch_block("r2", &json!({ "type": "text", "value": "plain" }))
        .unwrap();
    {
        let txn = doc.doc.transact();
        assert!(doc.fields.get(&txn, "r2|c1").is_none());
        assert!(doc.fields.get(&txn, "r2|value").is_none());
    }
    let r2 = doc.block("r2").unwrap().unwrap();
    assert_eq!(r2["type"], "text");
    assert_eq!(r2["value"], "plain");

    // Also retype a row via `set_block` (`store_block`).
    doc.add_block(
        &json!({ "id": "r3", "type": "row", "c1": { "type": "string", "value": "C" } }),
        None,
        Some("t1"),
    )
    .unwrap();
    doc.set_block(
        &json!({ "id": "r3", "type": "entry", "checked": true }),
        None,
    )
    .unwrap();
    let txn = doc.doc.transact();
    assert!(doc.fields.get(&txn, "r3|c1").is_none());
    assert_eq!(
        doc.fields.get(&txn, "r3|checked"),
        Some(yrs::Out::Any(Any::Bool(true)))
    );
}

// FR-COLLAB-083: removing a `column` block whose parent table remains
// atomically deletes `<siblingRowId>|<colId>` across every sibling `row` in
// that parent table (cleaning mentions), while leaving other tables untouched.
#[test]
fn removing_a_column_block_cleans_sibling_row_cells_and_mentions_atomically() {
    const PAGE: &str = "0190a000-0000-7000-8000-000000000002";
    let mut r1 = serde_json::Map::new();
    r1.insert(
        "c1".to_owned(),
        json!({ "type": "string", "value": "Keep" }),
    );
    r1.insert(
        "c2".to_owned(),
        json!({ "type": "user", "value": { "$user": "user-ann" } }),
    );
    let mut r2 = serde_json::Map::new();
    r2.insert(
        "c1".to_owned(),
        json!({ "type": "string", "value": "Keep2" }),
    );
    r2.insert(
        "c2".to_owned(),
        json!({ "type": "user", "value": { "$user": "user-bob" } }),
    );
    let mut doc = table_device(
        PAGE,
        "t1",
        &[("c1", "Name", "string"), ("c2", "Owner", "user")],
        &[("r1", r1), ("r2", r2)],
    );
    // Add a second table `t2` with a row carrying a field also named `c2`.
    doc.add_blocks(&[
        NewBlock {
            block: json!({ "id": "t2", "type": "table" }),
            parent: None,
            before: None,
            label: None,
        },
        NewBlock {
            block: json!({ "id": "t2r1", "type": "row", "c2": { "type": "user", "value": { "$user": "user-keep" } } }),
            parent: Some("t2".to_owned()),
            before: None,
            label: None,
        },
    ])
    .unwrap();
    assert!(doc.mentioned_members().contains("user-ann"));
    assert!(doc.mentioned_members().contains("user-bob"));
    assert!(doc.mentioned_members().contains("user-keep"));

    let _ = doc.take_recorded_update();
    let before = recorded(&doc);
    assert_eq!(doc.remove_block_trees(&["c2".to_owned()]).unwrap(), 1);
    assert_eq!(recorded(&doc), before + 1, "one atomic update");

    {
        let txn = doc.doc.transact();
        assert!(doc.fields.get(&txn, "c2|name").is_none());
        assert!(doc.fields.get(&txn, "r1|c2").is_none());
        assert!(doc.fields.get(&txn, "r2|c2").is_none());
        assert!(doc.fields.get(&txn, "r1|c1").is_some());
        assert!(doc.fields.get(&txn, "r2|c1").is_some());
        // Other table's row is completely untouched!
        assert!(doc.fields.get(&txn, "t2r1|c2").is_some());
    }
    let mentions = doc.mentioned_members();
    assert!(!mentions.contains("user-ann"));
    assert!(!mentions.contains("user-bob"));
    assert!(mentions.contains("user-keep"));

    // Deleting the whole table removes all columns, rows, and fields cleanly.
    doc.remove_block_trees(&["t1".to_owned()]).unwrap();
    let txn = doc.doc.transact();
    assert!(doc.fields.get(&txn, "r1|c1").is_none());
    assert!(doc.fields.get(&txn, "r2|c1").is_none());
    assert!(doc.fields.get(&txn, "t2r1|c2").is_some());
}

// FR-COLLAB-084: `set_blocks_fields` validates every field write upfront
// (writing nothing on any error) and applies all changes across shown
// blocks in one single transaction/update.
#[test]
fn set_blocks_fields_updates_multiple_blocks_atomically_and_rejects_invalid_writes() {
    const PAGE: &str = "0190a000-0000-7000-8000-000000000003";
    let mut r1 = serde_json::Map::new();
    r1.insert("c1".to_owned(), json!({ "type": "string", "value": "10" }));
    let mut r2 = serde_json::Map::new();
    r2.insert("c1".to_owned(), json!({ "type": "string", "value": "bad" }));
    let mut doc = table_device(
        PAGE,
        "t1",
        &[("c1", "Amount", "string")],
        &[("r1", r1), ("r2", r2)],
    );

    // Invalid write on the second block leaves the first block untouched.
    let state_before = doc.state_vector();
    let bad_updates = vec![
        (
            "r1".to_owned(),
            BTreeMap::from([("c1".to_owned(), json!({ "type": "integer", "value": 10 }))]),
        ),
        (
            "r2".to_owned(),
            BTreeMap::from([(String::new(), json!({ "type": "integer", "value": 1 }))]),
        ),
    ];
    assert!(doc.set_blocks_fields(&bad_updates).is_err());
    assert_eq!(doc.state_vector(), state_before);

    // Unsafe JS integer is rejected with nothing written.
    let unsafe_int = vec![
        (
            "r1".to_owned(),
            BTreeMap::from([("c1".to_owned(), json!({ "type": "integer", "value": 10 }))]),
        ),
        (
            "r2".to_owned(),
            BTreeMap::from([(
                "c1".to_owned(),
                json!({ "type": "integer", "value": 9_007_199_254_740_993_i64 }),
            )]),
        ),
    ];
    assert!(doc.set_blocks_fields(&unsafe_int).is_err());
    assert_eq!(doc.state_vector(), state_before);

    // Exceeding `MAX_FIELD_BYTES` is rejected with nothing written.
    let oversized = vec![(
        "r1".to_owned(),
        BTreeMap::from([("c1".to_owned(), json!("x".repeat(MAX_FIELD_BYTES + 1)))]),
    )];
    assert!(doc.set_blocks_fields(&oversized).is_err());
    assert_eq!(doc.state_vector(), state_before);

    // Exceeding `MAX_BLOCK_FIELDS` is rejected with nothing written.
    let too_many: BTreeMap<String, Value> = (0..=MAX_BLOCK_FIELDS)
        .map(|i| (format!("f{i}"), json!(1)))
        .collect();
    assert!(
        doc.set_blocks_fields(&[("r1".to_owned(), too_many)])
            .is_err()
    );
    assert_eq!(doc.state_vector(), state_before);

    // Valid batch (including an unshown block skipped and a `null` clear)
    // lands in ONE recorded update.
    let before_updates = recorded(&doc);
    let ok_updates = vec![
        (
            "c1".to_owned(),
            BTreeMap::from([("columnType".to_owned(), json!("integer"))]),
        ),
        (
            "r1".to_owned(),
            BTreeMap::from([("c1".to_owned(), json!({ "type": "integer", "value": 10 }))]),
        ),
        (
            "r2".to_owned(),
            BTreeMap::from([("c1".to_owned(), Value::Null)]),
        ),
        (
            "missing-row".to_owned(),
            BTreeMap::from([("c1".to_owned(), json!(1))]),
        ),
    ];
    assert_eq!(doc.set_blocks_fields(&ok_updates).unwrap(), 3);
    assert_eq!(recorded(&doc), before_updates + 1, "one atomic update");
    assert_eq!(doc.block("c1").unwrap().unwrap()["columnType"], "integer");
    assert_eq!(
        doc.block("r1").unwrap().unwrap()["c1"],
        json!({ "type": "integer", "value": 10 })
    );
    assert!(doc.block("r2").unwrap().unwrap().get("c1").is_none());

    // Re-applying identical values writes nothing (NFR-RELIABILITY-021).
    let _ = doc.take_recorded_update();
    assert_eq!(doc.set_blocks_fields(&ok_updates).unwrap(), 3);
    assert_eq!(doc.take_recorded_update().unwrap(), EMPTY_UPDATE);
}

// FR-AUTO-223: own-page tables (`Block`/`Row`/`Cell`) resolve natively
// without a `tables` sidecar (other-page tables/rows/cells return `Gone`),
// run inside the write (`FR-AUTO-010`/`014`) and on server schedules
// (`FR-AUTO-042`), and fail cleanly if the table or row is removed/retyped.
#[test]
fn native_table_automations_resolve_run_in_write_and_on_schedule() {
    use planrs_automation::plugins::PluginAnswers;
    use planrs_richtext::expression::{ValueAt, ValueNode};

    const PAGE: &str = "0190a000-0000-7000-8000-00000000d101";
    const OTHER: &str = "0190a000-0000-7000-8000-00000000d102";
    const TABLE: &str = "0190a000-0000-7000-8000-00000000b101";
    const COL_AMT: &str = "0190a000-0000-7000-8000-00000000c101";
    const ROW1: &str = "0190a000-0000-7000-8000-00000000f101";
    const ROW2: &str = "0190a000-0000-7000-8000-00000000f102";
    const TOTAL_PROP: &str = "0190a000-0000-7000-8000-00000000a101";

    let mut r1 = serde_json::Map::new();
    r1.insert(
        COL_AMT.to_owned(),
        json!({ "type": "integer", "value": 10 }),
    );
    let mut r2 = serde_json::Map::new();
    r2.insert(
        COL_AMT.to_owned(),
        json!({ "type": "integer", "value": 25 }),
    );
    let mut doc = table_device(
        PAGE,
        TABLE,
        &[(COL_AMT, "Amount", "integer")],
        &[(ROW1, r1), (ROW2, r2)],
    );
    doc.create_property(PAGE, "Total", &json!({ "type": "integer", "value": 0 }), 1)
        .unwrap();
    let total_id = doc
        .properties_by_id()
        .unwrap()
        .into_iter()
        .find(|p| p.name == "Total")
        .unwrap()
        .id;

    // Native lookup for own page resolves Block, Row, and Cell; `!own`
    // returns `Gone`.
    let node = |doc_id: &str, at: ValueAt| ValueNode {
        doc: doc_id.to_owned(),
        at,
        of: None,
    };
    assert!(matches!(
        doc.automation_lookup(
            PAGE,
            PAGE,
            &node(
                PAGE,
                ValueAt::Block {
                    block: TABLE.into()
                }
            )
        ),
        planrs_automation::Lookup::Found(planrs_automation::Handle::List { in_page: true, .. })
    ));
    assert!(matches!(
        doc.automation_lookup(
            PAGE,
            PAGE,
            &node(
                PAGE,
                ValueAt::Row {
                    block: TABLE.into(),
                    row: ROW1.into()
                }
            )
        ),
        planrs_automation::Lookup::Found(planrs_automation::Handle::Object { .. })
    ));
    assert!(matches!(
        doc.automation_lookup(
            PAGE,
            PAGE,
            &node(
                PAGE,
                ValueAt::Cell {
                    block: TABLE.into(),
                    row: ROW1.into(),
                    column: COL_AMT.into()
                }
            )
        ),
        planrs_automation::Lookup::Found(planrs_automation::Handle::Property {
            block: Some(_),
            ..
        })
    ));
    // Other-page lookup (`this != page`) never resolves tables, rows, or cells.
    for at in [
        ValueAt::Block {
            block: TABLE.into(),
        },
        ValueAt::Row {
            block: TABLE.into(),
            row: ROW1.into(),
        },
        ValueAt::Cell {
            block: TABLE.into(),
            row: ROW1.into(),
            column: COL_AMT.into(),
        },
    ] {
        assert_eq!(
            doc.automation_lookup(PAGE, OTHER, &node(PAGE, at)),
            planrs_automation::Lookup::Gone
        );
    }

    // In-write formula using `#Table.#Amount.sum()` runs without sidecar.
    let formula = json!({
        "name": "Sum amounts",
        "rules": [{
            "then": [{
                "kind": "set",
                "target": { "value": { "doc": PAGE, "property": total_id } },
                "value": format!(
                    "<expression v=\"1\"><value block=\"{TABLE}\" doc=\"{PAGE}\"/>.<column id=\"{COL_AMT}\"/>.sum()</expression>"
                )
            }]
        }]
    });
    doc.set_automation("sum", &formula).unwrap();
    let _ = doc.take_local_changes();
    doc.set_block_fields(
        ROW1,
        &json!({ COL_AMT: { "type": "integer", "value": 15 } }),
    )
    .unwrap();
    let mut changes = doc.take_local_changes();
    let runs = doc.run_automations_for(&mut changes, NOW);
    assert_eq!(runs.len(), 1, "{runs:?}");
    assert!(
        changes.automations.is_empty(),
        "runs in-write, not on device"
    );
    assert!(matches!(runs[0].result, AutomationResult::Rules { .. }));
    assert_eq!(
        doc.get_properties().unwrap()["Total"],
        json!({ "type": "integer", "value": 40 })
    );

    // Scheduled table automation runs natively on the server (FR-AUTO-042).
    let scheduled = json!({
        "name": "Scheduled double",
        "rules": [{
            "on": "<expression v=\"1\">schedule(&quot;0 9 * * *&quot;)</expression>",
            "if": [],
            "then": [{
                "kind": "set",
                "target": { "value": { "doc": PAGE, "block": TABLE, "row": ROW2, "column": COL_AMT } },
                "value": format!(
                    "<expression v=\"1\"><value block=\"{TABLE}\" column=\"{COL_AMT}\" doc=\"{PAGE}\" row=\"{ROW2}\"/> * 2</expression>"
                )
            }]
        }]
    });
    // Overlap check against "Sum amounts" refuses writing Amount and names
    // the cell by its display label, never the raw column UUID (FR-AUTO-225).
    let overlap_err = doc.set_automation("sched", &scheduled).unwrap_err();
    let overlap_msg = overlap_err.to_string();
    assert!(
        overlap_msg.contains("Amount") && !overlap_msg.contains(COL_AMT),
        "{overlap_msg}"
    );
    assert!(doc.remove_automation("sum"));
    doc.set_automation("sched", &scheduled).unwrap();
    let sched_run = doc
        .run_scheduled_automation("sched", NOW, &PluginAnswers::new())
        .unwrap();
    assert!(
        matches!(sched_run.result, AutomationResult::Rules { .. }),
        "{sched_run:?}"
    );
    assert_eq!(
        doc.block(ROW2).unwrap().unwrap()[COL_AMT],
        json!({ "type": "integer", "value": 50 })
    );

    // Schedule referencing another page's property still refused with updated
    // wording (no stale "(a table's cells, a linked entry)" text).
    let cross_sched = json!({
        "name": "Bad sched",
        "rules": [{
            "on": "<expression v=\"1\">schedule(&quot;0 9 * * *&quot;)</expression>",
            "if": [format!("<expression v=\"1\"><value doc=\"{OTHER}\" property=\"{TOTAL_PROP}\"/> == 1</expression>")],
            "then": [{
                "kind": "set",
                "target": { "value": { "doc": PAGE, "property": total_id } },
                "value": "<expression v=\"1\">1</expression>"
            }]
        }]
    });
    let err = doc.set_automation("bad_sched", &cross_sched).unwrap_err();
    let msg = err.to_string();
    assert!(
        msg.contains("a schedule can use only this page's own values"),
        "{msg}"
    );
    assert!(!msg.contains("a table's cells"), "{msg}");
}

// FR-AUTO-224: table row cells read/write/clear/append typed values,
// validate column membership in the row's parent table, and leave checklist
// `checked`/`label` fields bare & non-nullable.
#[test]
fn table_row_cells_read_write_clear_append_typed_and_validate_table_membership() {
    const PAGE: &str = "0190a000-0000-7000-8000-00000000d201";
    const TABLE: &str = "0190a000-0000-7000-8000-00000000b201";
    const OTHER_TABLE: &str = "0190a000-0000-7000-8000-00000000b202";
    const COL_STATUS: &str = "0190a000-0000-7000-8000-00000000c201";
    const COL_TAGS: &str = "0190a000-0000-7000-8000-00000000c202";
    const COL_NOTE: &str = "0190a000-0000-7000-8000-00000000c203";
    const OTHER_COL: &str = "0190a000-0000-7000-8000-00000000c299";
    const ROW1: &str = "0190a000-0000-7000-8000-00000000f201";

    let mut r1 = serde_json::Map::new();
    r1.insert(
        COL_STATUS.to_owned(),
        json!({ "type": "string", "value": "Open" }),
    );
    r1.insert(
        COL_NOTE.to_owned(),
        json!({ "type": "string", "value": "Temporary" }),
    );
    let mut doc = table_device(
        PAGE,
        TABLE,
        &[
            (COL_STATUS, "Status", "string"),
            (COL_TAGS, "Tags", "list"),
            (COL_NOTE, "Note", "string"),
        ],
        &[(ROW1, r1)],
    );
    // Second table with its own column `OTHER_COL`.
    doc.add_blocks(&[
        NewBlock {
            block: json!({ "id": OTHER_TABLE, "type": "table" }),
            parent: None,
            before: None,
            label: None,
        },
        NewBlock {
            block: json!({
                "id": OTHER_COL,
                "type": "column",
                "name": "Foreign",
                "columnType": "string"
            }),
            parent: Some(OTHER_TABLE.to_owned()),
            before: None,
            label: None,
        },
    ])
    .unwrap();

    // Automation: when Status becomes Done, append `"done"` to Tags (empty
    // list cell!) and clear Note with `()`.
    let auto = json!({
        "name": "Finish row",
        "rules": [{
            "on": format!(
                "<expression v=\"1\"><value block=\"{TABLE}\" doc=\"{PAGE}\"/>.<column id=\"{COL_STATUS}\"/>.changed</expression>"
            ),
            "if": [],
            "then": [{
                "kind": "for_each",
                "list": format!(
                    "<expression v=\"1\"><value block=\"{TABLE}\" doc=\"{PAGE}\"/>.filter(|r| r.<column id=\"{COL_STATUS}\"/> == &quot;Done&quot;)</expression>"
                ),
                "item": "r",
                "then": [
                    {
                        "kind": "append",
                        "target": { "item": { "column": COL_TAGS } },
                        "value": "<expression v=\"1\">&quot;done&quot;</expression>"
                    },
                    {
                        "kind": "set",
                        "target": { "item": { "column": COL_NOTE } },
                        "value": "<expression v=\"1\">()</expression>"
                    }
                ]
            }]
        }]
    });
    doc.set_automation("finish", &auto).unwrap();
    let _ = doc.take_local_changes();
    doc.set_block_fields(
        ROW1,
        &json!({ COL_STATUS: { "type": "string", "value": "Done" } }),
    )
    .unwrap();
    let runs = doc.run_triggered_automations(NOW);
    assert_eq!(runs.len(), 1, "{runs:?}");
    let AutomationResult::Rules { changed, .. } = &runs[0].result else {
        panic!("{runs:?}");
    };
    assert_eq!(
        changed,
        &["Table › Row 1 › Tags", "Table › Row 1 › Note"],
        "{changed:?}"
    );
    let row = doc.block(ROW1).unwrap().unwrap();
    assert_eq!(
        row[COL_TAGS],
        json!({ "type": "list", "item_type": "string", "value": ["done"] })
    );
    assert!(row.get(COL_NOTE).is_none(), "Note cell cleared by ()");

    // `write_automation_properties` refuses writing a column belonging to a
    // DIFFERENT table or a nonexistent column (all-or-nothing!).
    let bad_col = planrs_automation::Write {
        document: None,
        block: Some(ROW1.to_owned()),
        property: OTHER_COL.to_owned(),
        value: Some(json!({ "type": "string", "value": "x" })),
        append_entry: false,
        replace_checklist: false,
        replace_table: false,
        append_comment: false,
        set_poll_closed: false,
    };
    assert!(
        doc.write_automation_properties(&[bad_col], NOW).is_err(),
        "column from another table must be refused"
    );
    // And removing an entry's bare field via `None` is still refused.
    doc.add_blocks(&[
        NewBlock {
            block: json!({ "id": "chk1", "type": "checklist" }),
            parent: None,
            before: None,
            label: None,
        },
        NewBlock {
            block: json!({ "id": "ent1", "type": "entry", "checked": false, "label": "Hi" }),
            parent: Some("chk1".to_owned()),
            before: None,
            label: None,
        },
    ])
    .unwrap();
    let clear_entry = planrs_automation::Write {
        document: None,
        block: Some("ent1".to_owned()),
        property: "checked".to_owned(),
        value: None,
        append_entry: false,
        replace_checklist: false,
        replace_table: false,
        append_comment: false,
        set_poll_closed: false,
    };
    assert!(
        doc.write_automation_properties(&[clear_entry], NOW)
            .is_err()
    );
}

// FR-AUTO-225: table `.added` / `.removed` fire on row add/remove (never on
// column add/remove/reorder), and `labels_of` / `written_label` use `"Row N"`
// and column display names rather than column UUIDs.
#[test]
fn table_added_removed_and_row_labels_never_leak_column_uuids() {
    const PAGE: &str = "0190a000-0000-7000-8000-00000000d301";
    const TABLE: &str = "0190a000-0000-7000-8000-00000000b301";
    const COL_TITLE: &str = "0190a000-0000-7000-8000-00000000c301";
    const COL_EXTRA: &str = "0190a000-0000-7000-8000-00000000c302";
    const COL_UNNAMED: &str = "0190a000-0000-7000-8000-00000000c303";
    const ROW1: &str = "0190a000-0000-7000-8000-00000000f301";
    const ROW2: &str = "0190a000-0000-7000-8000-00000000f302";

    let mut r1 = serde_json::Map::new();
    r1.insert(
        COL_TITLE.to_owned(),
        json!({ "type": "string", "value": "First" }),
    );
    let mut doc = table_device(
        PAGE,
        TABLE,
        &[
            (COL_TITLE, "Title", "string"),
            (COL_EXTRA, "Extra", "string"),
            (COL_UNNAMED, "", "string"),
        ],
        &[(ROW1, r1)],
    );
    doc.create_property(PAGE, "Log", &json!({ "type": "string", "value": "" }), 1)
        .unwrap();
    let log_id = doc
        .properties_by_id()
        .unwrap()
        .into_iter()
        .find(|p| p.name == "Log")
        .unwrap()
        .id;

    let auto = json!({
        "name": "Track rows",
        "rules": [
            {
                "on": format!("<expression v=\"1\"><value block=\"{TABLE}\" doc=\"{PAGE}\"/>.added, <value block=\"{TABLE}\" doc=\"{PAGE}\"/>.removed</expression>"),
                "if": [],
                "then": [{
                    "kind": "set",
                    "target": { "value": { "doc": PAGE, "property": log_id } },
                    "value": format!(
                        "<expression v=\"1\">&quot;+&quot; + <value block=\"{TABLE}\" doc=\"{PAGE}\" of=\"added\"/>.<column id=\"{COL_TITLE}\"/>.join(&quot;,&quot;) + &quot; -&quot; + <value block=\"{TABLE}\" doc=\"{PAGE}\" of=\"removed\"/>.<column id=\"{COL_TITLE}\"/>.join(&quot;,&quot;)</expression>"
                    )
                }]
            }
        ]
    });
    let parsed = doc.parse_automation(&auto).unwrap();
    let labels = planrs_automation::labels_of(&parsed);
    let title_col_key = planrs_automation::dsl::document::column_name(COL_TITLE);
    let unnamed_col_key = planrs_automation::dsl::document::column_name(COL_UNNAMED);
    assert_eq!(
        labels.get(&title_col_key).map(String::as_str),
        Some("Title")
    );
    assert_eq!(
        labels.get(&unnamed_col_key).map(String::as_str),
        Some("Column")
    );
    assert!(
        !labels
            .values()
            .any(|v| v.contains(COL_TITLE) || v.contains(COL_UNNAMED)),
        "{labels:?}"
    );
    // `location_label` also falls back to `"Column"` for an unnamed column
    // instead of leaking its raw UUID.
    assert_eq!(
        parsed.location_label(&planrs_automation::Location::field(
            ROW1.to_owned(),
            COL_UNNAMED.to_owned(),
        )),
        "Column"
    );
    // `written_label` uses `"Row N › Column"` for an unnamed column (never UUID or `v_col_`).
    let shown_types = doc.shown_block_types(&doc.doc.transact());
    let members = page_list_members(
        &parsed,
        &doc.read_entries_view(),
        &BTreeMap::new(),
        &shown_types,
    )
    .0;
    let unnamed_write = planrs_automation::Write {
        document: None,
        block: Some(ROW1.to_owned()),
        property: COL_UNNAMED.to_owned(),
        value: Some(json!({ "type": "string", "value": "x" })),
        append_entry: false,
        replace_checklist: false,
        replace_table: false,
        append_comment: false,
        set_poll_closed: false,
    };
    let label = written_label(&parsed, &members, &unnamed_write);
    assert_eq!(label, "Table › Row 1 › Column");
    assert!(!label.contains(COL_UNNAMED) && !label.contains("v_col_"));

    doc.set_automation("track", &auto).unwrap();
    let _ = doc.take_local_changes();

    // Reordering columns must NOT fire `.added` or `.removed`.
    doc.move_blocks(&[COL_EXTRA.to_owned()], Some(TABLE), Some(COL_TITLE))
        .unwrap();
    assert!(doc.run_triggered_automations(NOW).is_empty());

    // Adding a row fires `.added`.
    doc.add_block(
        &json!({ "id": ROW2, "type": "row", COL_TITLE: { "type": "string", "value": "Second" } }),
        None,
        Some(TABLE),
    )
    .unwrap();
    let runs = doc.run_triggered_automations(NOW);
    assert_eq!(runs.len(), 1, "{runs:?}");
    assert_eq!(
        doc.get_properties().unwrap()["Log"],
        json!({ "type": "string", "value": "+Second -" })
    );

    // Removing a row fires `.removed`.
    doc.remove_block_trees(&[ROW1.to_owned()]).unwrap();
    let runs = doc.run_triggered_automations(NOW);
    assert_eq!(runs.len(), 1, "{runs:?}");
    assert_eq!(
        doc.get_properties().unwrap()["Log"],
        json!({ "type": "string", "value": "+ -First" })
    );
}

// FR-AUTO-226: `#Table.#Col.changed` fires in-write on cell edit, row add
// with non-null cell, and row remove with non-null cell; does NOT fire when
// another column changes, a row is added with an empty cell, or columns
// are reordered.
#[test]
fn table_column_changed_trigger_fires_only_for_its_column() {
    const PAGE: &str = "0190a000-0000-7000-8000-00000000d401";
    const TABLE: &str = "0190a000-0000-7000-8000-00000000b401";
    const COL_STATUS: &str = "0190a000-0000-7000-8000-00000000c401";
    const COL_NOTES: &str = "0190a000-0000-7000-8000-00000000c402";
    const ROW1: &str = "0190a000-0000-7000-8000-00000000f401";
    const ROW2: &str = "0190a000-0000-7000-8000-00000000f402";
    const ROW3: &str = "0190a000-0000-7000-8000-00000000f403";

    let mut r1 = serde_json::Map::new();
    r1.insert(
        COL_STATUS.to_owned(),
        json!({ "type": "string", "value": "Open" }),
    );
    r1.insert(
        COL_NOTES.to_owned(),
        json!({ "type": "string", "value": "Initial" }),
    );
    let mut doc = table_device(
        PAGE,
        TABLE,
        &[
            (COL_STATUS, "Status", "string"),
            (COL_NOTES, "Notes", "string"),
        ],
        &[(ROW1, r1)],
    );
    doc.create_property(PAGE, "Hits", &json!({ "type": "integer", "value": 0 }), 1)
        .unwrap();
    let hits_id = doc
        .properties_by_id()
        .unwrap()
        .into_iter()
        .find(|p| p.name == "Hits")
        .unwrap()
        .id;

    let auto = json!({
        "name": "Watch status",
        "rules": [{
            "on": format!(
                "<expression v=\"1\"><value block=\"{TABLE}\" doc=\"{PAGE}\"/>.<column id=\"{COL_STATUS}\"/>.changed</expression>"
            ),
            "if": [],
            "then": [{
                "kind": "set",
                "target": { "value": { "doc": PAGE, "property": hits_id } },
                "value": format!(
                    "<expression v=\"1\"><value doc=\"{PAGE}\" property=\"{hits_id}\"/> + 1</expression>"
                )
            }]
        }]
    });
    doc.set_automation("watch", &auto).unwrap();
    let _ = doc.take_local_changes();

    // 1. Editing another column (`Notes`) does NOT fire.
    doc.set_block_fields(
        ROW1,
        &json!({ COL_NOTES: { "type": "string", "value": "Edited" } }),
    )
    .unwrap();
    assert!(doc.run_triggered_automations(NOW).is_empty());

    // 2. Reordering columns does NOT fire.
    doc.move_blocks(&[COL_NOTES.to_owned()], Some(TABLE), Some(COL_STATUS))
        .unwrap();
    assert!(doc.run_triggered_automations(NOW).is_empty());

    // 3. Adding a row with an empty `Status` cell does NOT fire.
    doc.add_block(
        &json!({ "id": ROW2, "type": "row", COL_NOTES: { "type": "string", "value": "Blank status" } }),
        None,
        Some(TABLE),
    )
    .unwrap();
    assert!(doc.run_triggered_automations(NOW).is_empty());

    // 4. Editing `Status` cell DOES fire (hits -> 1).
    doc.set_block_fields(
        ROW1,
        &json!({ COL_STATUS: { "type": "string", "value": "Done" } }),
    )
    .unwrap();
    assert_eq!(doc.run_triggered_automations(NOW).len(), 1);
    assert_eq!(
        doc.get_properties().unwrap()["Hits"],
        json!({ "type": "integer", "value": 1 })
    );

    // 5. Adding a row with non-null `Status` DOES fire (hits -> 2).
    doc.add_block(
        &json!({ "id": ROW3, "type": "row", COL_STATUS: { "type": "string", "value": "Blocked" } }),
        None,
        Some(TABLE),
    )
    .unwrap();
    assert_eq!(doc.run_triggered_automations(NOW).len(), 1);
    assert_eq!(
        doc.get_properties().unwrap()["Hits"],
        json!({ "type": "integer", "value": 2 })
    );

    // 6. Removing a row holding non-null `Status` DOES fire (hits -> 3).
    doc.remove_block_trees(&[ROW3.to_owned()]).unwrap();
    assert_eq!(doc.run_triggered_automations(NOW).len(), 1);
    assert_eq!(
        doc.get_properties().unwrap()["Hits"],
        json!({ "type": "integer", "value": 3 })
    );
}

// NFR-RELIABILITY-042, FR-AUTO-226, FR-AUTO-227 (DR-0068 (k)): a 100-row ×
// 10-column mixed-type table produces small proportional CRDT updates for
// single-cell edits and row add/remove/reorder, stays bounded across 100
// repeated edits of one cell, and runs in-write column-projection
// aggregations (`sum`, `avg`) and `#Table.#Status.changed` cleanly.
#[test]
fn hundred_by_ten_mixed_type_table_scales_with_proportional_updates_and_bounded_growth() {
    const PAGE: &str = "0190a000-0000-7000-8000-00000000d501";
    const TABLE: &str = "0190a000-0000-7000-8000-00000000b501";
    const COLS: [(&str, &str, &str); 10] = [
        ("0190a000-0000-7000-8000-00000000c501", "Status", "string"),
        ("0190a000-0000-7000-8000-00000000c502", "Amount", "integer"),
        ("0190a000-0000-7000-8000-00000000c503", "Score", "float"),
        ("0190a000-0000-7000-8000-00000000c504", "Active", "boolean"),
        ("0190a000-0000-7000-8000-00000000c505", "Due", "date"),
        ("0190a000-0000-7000-8000-00000000c506", "Owner", "user"),
        (
            "0190a000-0000-7000-8000-00000000c507",
            "LinkPage",
            "reference",
        ),
        ("0190a000-0000-7000-8000-00000000c508", "Website", "url"),
        ("0190a000-0000-7000-8000-00000000c509", "Tags", "list"),
        ("0190a000-0000-7000-8000-00000000c510", "Meta", "dict"),
    ];
    let row_id = |i: usize| format!("0190a000-0000-7000-8000-00000000f{:03}", i + 1);
    let row_cells = |i: usize| {
        let n = u32::try_from(i).expect("small test row index");
        let mut cells = serde_json::Map::new();
        cells.insert(
            COLS[0].0.to_owned(),
            json!({ "type": "string", "value": if i.is_multiple_of(2) { "Open" } else { "Done" } }),
        );
        cells.insert(
            COLS[1].0.to_owned(),
            json!({ "type": "integer", "value": i64::from(n) + 1 }),
        );
        cells.insert(
            COLS[2].0.to_owned(),
            json!({ "type": "float", "value": f64::from(n) + 0.5 }),
        );
        cells.insert(
            COLS[3].0.to_owned(),
            json!({ "type": "boolean", "value": i.is_multiple_of(2) }),
        );
        cells.insert(
            COLS[4].0.to_owned(),
            json!({ "type": "date", "value": format!("2026-12-{:02}", (i % 28) + 1) }),
        );
        cells.insert(
            COLS[5].0.to_owned(),
            json!({ "type": "user", "value": { "$user": format!("user-{}", i % 5) } }),
        );
        cells.insert(
            COLS[6].0.to_owned(),
            json!({ "type": "reference", "value": { "$ref": format!("page-{}", i % 10) } }),
        );
        cells.insert(
            COLS[7].0.to_owned(),
            json!({ "type": "url", "value": { "href": format!("https://example.com/{i}") } }),
        );
        cells.insert(
            COLS[8].0.to_owned(),
            json!({ "type": "list", "item_type": "string", "value": [format!("tag-{i}")] }),
        );
        cells.insert(
            COLS[9].0.to_owned(),
            json!({ "type": "dict", "value": { "k": i } }),
        );
        cells
    };

    let mut doc = CrdtDocument::new();
    doc.set_page_id(PAGE);
    doc.declare_page(PAGE).unwrap();
    let mut blocks = vec![NewBlock {
        block: json!({ "id": TABLE, "type": "table" }),
        parent: None,
        before: None,
        label: None,
    }];
    for (id, name, col_type) in COLS {
        blocks.push(NewBlock {
            block: json!({
                "id": id,
                "type": "column",
                "name": name,
                "columnType": col_type
            }),
            parent: Some(TABLE.to_owned()),
            before: None,
            label: None,
        });
    }
    for i in 0..100 {
        let mut obj = row_cells(i);
        obj.insert("id".to_owned(), json!(row_id(i)));
        obj.insert("type".to_owned(), json!("row"));
        blocks.push(NewBlock {
            block: Value::Object(obj),
            parent: Some(TABLE.to_owned()),
            before: None,
            label: None,
        });
    }
    assert_eq!(doc.add_blocks(&blocks).unwrap(), 111);
    doc.validate().unwrap();
    assert_eq!(doc.blocks_inside(TABLE).unwrap().len(), 110);

    let initial_state_bytes = doc.encode_state().len();
    assert!(
        initial_state_bytes > 10_000,
        "100x10 table should be non-trivial ({initial_state_bytes} bytes)"
    );

    doc.enable_update_recording();
    let _ = doc.take_recorded_update();

    // 1. Single cell edit update is small and proportional to 1 cell.
    doc.set_block_fields(
        &row_id(50),
        &json!({ COLS[1].0: { "type": "integer", "value": 51 } }),
    )
    .unwrap();
    let _ = doc.take_recorded_update();
    doc.set_block_fields(
        &row_id(50),
        &json!({ COLS[1].0: { "type": "integer", "value": 999 } }),
    )
    .unwrap();
    let cell_edit_bytes = doc.take_recorded_update().unwrap().len();
    assert!(
        cell_edit_bytes < 512 && cell_edit_bytes * 20 < initial_state_bytes,
        "single cell edit should be tiny: {cell_edit_bytes} bytes vs {initial_state_bytes} full state"
    );
    // Restore row 50 amount to 51 for exact sum assertions below.
    doc.set_block_fields(
        &row_id(50),
        &json!({ COLS[1].0: { "type": "integer", "value": 51 } }),
    )
    .unwrap();
    let _ = doc.take_recorded_update();

    // 2. Row add, reorder, and remove updates are small and proportional.
    let extra_row = "0190a000-0000-7000-8000-00000000f999";
    let mut extra_obj = row_cells(100);
    extra_obj.insert("id".to_owned(), json!(extra_row));
    extra_obj.insert("type".to_owned(), json!("row"));
    doc.add_block(&Value::Object(extra_obj), None, Some(TABLE))
        .unwrap();
    let add_row_bytes = doc.take_recorded_update().unwrap().len();
    assert!(
        add_row_bytes < 2048,
        "single row add should be proportional to 1 row: {add_row_bytes} bytes"
    );

    doc.move_blocks(&[extra_row.to_owned()], Some(TABLE), Some(&row_id(0)))
        .unwrap();
    let reorder_row_bytes = doc.take_recorded_update().unwrap().len();
    assert!(
        reorder_row_bytes < 512,
        "single row reorder should be tiny: {reorder_row_bytes} bytes"
    );

    doc.remove_block_trees(&[extra_row.to_owned()]).unwrap();
    let remove_row_bytes = doc.take_recorded_update().unwrap().len();
    assert!(
        remove_row_bytes < 1024,
        "single row remove should be tiny: {remove_row_bytes} bytes"
    );

    // 3. 100 repeated edits of one cell stay tightly bounded in encoded doc size.
    let before_100 = doc.encode_state().len();
    for n in 0..100 {
        doc.set_block_fields(
            &row_id(0),
            &json!({ COLS[0].0: { "type": "string", "value": format!("State-{n}") } }),
        )
        .unwrap();
    }
    let after_100 = doc.encode_state().len();
    let growth = after_100.saturating_sub(before_100);
    assert!(
        growth < 8 * 1024,
        "100 repeated edits of one cell grew state by {growth} bytes (before={before_100}, after={after_100})"
    );

    // 4. Native automation aggregating all 100 rows (`sum`, `avg`) on
    // `#Table.#Status.changed` runs cleanly in-write.
    doc.create_property(PAGE, "SumAmt", &json!({ "type": "integer", "value": 0 }), 1)
        .unwrap();
    doc.create_property(PAGE, "AvgAmt", &json!({ "type": "float", "value": 0.0 }), 2)
        .unwrap();
    let props = doc.properties_by_id().unwrap();
    let sum_id = props
        .iter()
        .find(|p| p.name == "SumAmt")
        .unwrap()
        .id
        .clone();
    let avg_id = props
        .iter()
        .find(|p| p.name == "AvgAmt")
        .unwrap()
        .id
        .clone();

    let auto = json!({
        "name": "Aggregate 100 rows",
        "rules": [{
            "on": format!(
                "<expression v=\"1\"><value block=\"{TABLE}\" doc=\"{PAGE}\"/>.<column id=\"{}\"/>.changed</expression>",
                COLS[0].0
            ),
            "if": [],
            "then": [
                {
                    "kind": "set",
                    "target": { "value": { "doc": PAGE, "property": sum_id } },
                    "value": format!(
                        "<expression v=\"1\"><value block=\"{TABLE}\" doc=\"{PAGE}\"/>.<column id=\"{}\"/>.sum()</expression>",
                        COLS[1].0
                    )
                },
                {
                    "kind": "set",
                    "target": { "value": { "doc": PAGE, "property": avg_id } },
                    "value": format!(
                        "<expression v=\"1\"><value block=\"{TABLE}\" doc=\"{PAGE}\"/>.<column id=\"{}\"/>.avg()</expression>",
                        COLS[1].0
                    )
                }
            ]
        }]
    });
    doc.set_automation("agg100", &auto).unwrap();
    let _ = doc.take_local_changes();
    doc.set_block_fields(
        &row_id(0),
        &json!({ COLS[0].0: { "type": "string", "value": "Updated" } }),
    )
    .unwrap();
    let runs = doc.run_triggered_automations(NOW);
    assert_eq!(runs.len(), 1, "{runs:?}");
    assert!(
        matches!(runs[0].result, AutomationResult::Rules { .. }),
        "{runs:?}"
    );
    // Sum of 1..=100 is 5050; average is 50.5.
    let props_after = doc.get_properties().unwrap();
    assert_eq!(
        props_after["SumAmt"],
        json!({ "type": "integer", "value": 5050 })
    );
    assert_eq!(
        props_after["AvgAmt"],
        json!({ "type": "float", "value": 50.5 })
    );
}

// FR-AUTO-264 (DR-0087): Whole-table `Set` replacement updates existing rows in
// place (preserving row IDs and clearing omitted columns), appends extra rows,
// removes surplus rows, clears on `[]`/`null`, and refuses unknown columns.
#[test]
fn whole_table_set_replaces_rows_atomically_in_place() {
    const PAGE: &str = "0190a000-0000-7000-8000-00000000d901";
    const TABLE: &str = "0190a000-0000-7000-8000-00000000b901";
    const COL_TITLE: &str = "0190a000-0000-7000-8000-00000000c901";
    const COL_SCORE: &str = "0190a000-0000-7000-8000-00000000c902";
    const ROW1: &str = "0190a000-0000-7000-8000-00000000f901";
    const ROW2: &str = "0190a000-0000-7000-8000-00000000f902";

    let mut r1 = serde_json::Map::new();
    r1.insert(
        COL_TITLE.to_owned(),
        json!({ "type": "string", "value": "Alpha" }),
    );
    r1.insert(
        COL_SCORE.to_owned(),
        json!({ "type": "integer", "value": 10 }),
    );
    let mut r2 = serde_json::Map::new();
    r2.insert(
        COL_TITLE.to_owned(),
        json!({ "type": "string", "value": "Beta" }),
    );
    r2.insert(
        COL_SCORE.to_owned(),
        json!({ "type": "integer", "value": 90 }),
    );

    let mut doc = table_device(
        PAGE,
        TABLE,
        &[
            (COL_TITLE, "Title", "string"),
            (COL_SCORE, "Score", "integer"),
        ],
        &[(ROW1, r1), (ROW2, r2)],
    );

    // 1. Update row 1 + row 2 in place (clearing score on row 2) and append row 3.
    let changed = doc
        .write_automation_properties(
            &[planrs_automation::Write {
                document: None,
                block: Some(TABLE.to_owned()),
                property: String::new(),
                value: Some(json!([
                    {
                        COL_TITLE: { "type": "string", "value": "ALPHA" },
                        COL_SCORE: { "type": "integer", "value": 20 }
                    },
                    {
                        COL_TITLE: { "type": "string", "value": "BETA" }
                    },
                    {
                        COL_TITLE: { "type": "string", "value": "GAMMA" },
                        COL_SCORE: { "type": "integer", "value": 30 }
                    }
                ])),
                append_entry: false,
                replace_checklist: false,
                replace_table: true,
                append_comment: false,
                set_poll_closed: false,
            }],
            NOW,
        )
        .unwrap();
    assert_eq!(changed, vec![0]);

    let rows_after = |doc: &CrdtDocument| -> Vec<Value> {
        doc.blocks_inside(TABLE)
            .unwrap()
            .into_iter()
            .filter(|b| b.get("type").and_then(|v| v.as_str()) == Some("row"))
            .collect()
    };
    let rows = rows_after(&doc);
    assert_eq!(rows.len(), 3);
    assert_eq!(rows[0]["id"], ROW1);
    assert_eq!(
        rows[0][COL_TITLE],
        json!({ "type": "string", "value": "ALPHA" })
    );
    assert_eq!(
        rows[0][COL_SCORE],
        json!({ "type": "integer", "value": 20 })
    );
    assert_eq!(rows[1]["id"], ROW2);
    assert_eq!(
        rows[1][COL_TITLE],
        json!({ "type": "string", "value": "BETA" })
    );
    assert!(rows[1].get(COL_SCORE).is_none());
    assert_eq!(
        rows[2][COL_TITLE],
        json!({ "type": "string", "value": "GAMMA" })
    );
    assert_eq!(
        rows[2][COL_SCORE],
        json!({ "type": "integer", "value": 30 })
    );

    // 2. Shrink to 1 row: keeps ROW1 in place and removes rows 2 & 3.
    doc.write_automation_properties(
        &[planrs_automation::Write {
            document: None,
            block: Some(TABLE.to_owned()),
            property: String::new(),
            value: Some(json!([{ COL_TITLE: { "type": "string", "value": "ONLY" } }])),
            append_entry: false,
            replace_checklist: false,
            replace_table: true,
            append_comment: false,
            set_poll_closed: false,
        }],
        NOW + 1,
    )
    .unwrap();
    let rows = rows_after(&doc);
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["id"], ROW1);
    assert_eq!(
        rows[0][COL_TITLE],
        json!({ "type": "string", "value": "ONLY" })
    );

    // 3. Unknown column ID is refused before mutating anything.
    let err = doc.write_automation_properties(
        &[planrs_automation::Write {
            document: None,
            block: Some(TABLE.to_owned()),
            property: String::new(),
            value: Some(json!([{ "0190a000-0000-7000-8000-ffffffffffff": { "type": "string", "value": "x" } }])),
            append_entry: false,
            replace_checklist: false,
            replace_table: true,
            append_comment: false,
            set_poll_closed: false,
        }],
        NOW + 2,
    );
    assert!(err.is_err());
    assert_eq!(rows_after(&doc).len(), 1);

    // 4. Empty array clears all rows.
    doc.write_automation_properties(
        &[planrs_automation::Write {
            document: None,
            block: Some(TABLE.to_owned()),
            property: String::new(),
            value: Some(json!([])),
            append_entry: false,
            replace_checklist: false,
            replace_table: true,
            append_comment: false,
            set_poll_closed: false,
        }],
        NOW + 3,
    )
    .unwrap();
    assert!(rows_after(&doc).is_empty());
}
