//! Conflict-resolution scenarios for the collaborative document model.
//!
//! The front end keeps list membership and ordering separate from the values
//! shown in each row: a checklist entry (or table cell) points at another
//! document, while the list/cell configuration lives in the page document.
//! These tests exercise that split against Yrs so concurrent, offline edits
//! either merge or resolve deterministically without losing unrelated work.
//!
//! Checklist requirements: new checklist pages use an `array` section whose
//! entries carry their own label/checked property mapping
//! (`{"$ref":...,"properties":{"label":"title","done":"done"}}`). Linked
//! checklist labels live in `checklist:<item-id>` Yjs fragments. Legacy
//! checklist pages use a `view` section with a `content_type` and typed child
//! sections. Removing an entry added from an existing page does not delete that
//! page.
//!
//! Table requirements: columns have no sources; a row is either a linked page
//! document or a `local-row:<uuid>` key. Document-less rows are created
//! immediately, and a page document is created only when **New page** is used
//! from a cell's link panel. Each cell independently links the attribute it
//! displays, so one row can surface properties from several documents. There is
//! no implicit row-title column.
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::print_stdout,
    clippy::print_stderr,
    reason = "test support code reports and fails loudly"
)]

use std::collections::BTreeMap;

use planrs_crdt::{
    CrdtDocument, CrdtError, PropertyById, SectionType, SetSection, derived_property_id,
};
use serde_json::{Value, json};

const ITEM_A: &str = "0190a000-0000-7000-8000-000000000001";
const ITEM_B: &str = "0190a000-0000-7000-8000-000000000002";
const ITEM_C: &str = "0190a000-0000-7000-8000-000000000003";
const ITEM_D: &str = "0190a000-0000-7000-8000-000000000004";

const TEXT_SECTION: &str = "0190b000-0000-7000-8000-000000000001";
const TABLE_SECTION: &str = "0190b000-0000-7000-8000-000000000002";
const SECOND_TEXT_SECTION: &str = "0190b000-0000-7000-8000-000000000003";
const THIRD_TEXT_SECTION: &str = "0190b000-0000-7000-8000-000000000004";

const STATUS_COLUMN: &str = "0190c000-0000-7000-8000-000000000001";
const OWNER_COLUMN: &str = "0190c000-0000-7000-8000-000000000002";
const DUE_COLUMN: &str = "0190c000-0000-7000-8000-000000000003";

fn item_ref(id: &str) -> Value {
    json!({
        "$ref": id,
        "properties": { "label": "title", "done": "done" }
    })
}

fn checklist_page(items: &[&str]) -> CrdtDocument {
    let mut document = CrdtDocument::new();
    document
        .define_shape(
            "page".into(),
            BTreeMap::from([("checklist".into(), SectionType::Array)]),
        )
        .unwrap();
    document
        .set_section(&SetSection {
            section: "checklist".into(),
            value: Value::Array(items.iter().map(|id| item_ref(id)).collect()),
        })
        .unwrap();
    document
}

fn set_checklist(document: &mut CrdtDocument, items: &[&str]) {
    document
        .set_section(&SetSection {
            section: "checklist".into(),
            value: Value::Array(items.iter().map(|id| item_ref(id)).collect()),
        })
        .unwrap();
}

fn item_document(title: &str, done: bool) -> CrdtDocument {
    let mut document = CrdtDocument::new();
    document.set_property("title", &json!(title)).unwrap();
    document.set_property("done", &json!(done)).unwrap();
    document
}

fn row_document(title: &str, status: &str, owner: &str) -> CrdtDocument {
    let mut document = CrdtDocument::new();
    document.set_property("title", &json!(title)).unwrap();
    document.set_property("Status", &json!(status)).unwrap();
    document.set_property("Owner", &json!(owner)).unwrap();
    document
}

fn text_section(id: &str, value: &str) -> Value {
    json!({ "id": id, "type": "text", "value": value })
}

fn linked_cell(row: &str, column: &str, path: &str) -> (String, Value) {
    (
        format!("{row}|{column}"),
        json!({ "$ref": row, "path": path }),
    )
}

fn cells(entries: Vec<(String, Value)>) -> Value {
    Value::Object(entries.into_iter().collect())
}

fn table_columns(columns: &[(&str, &str)]) -> Value {
    Value::Array(
        columns
            .iter()
            .map(|(id, name)| json!({ "id": id, "name": name, "type": "string" }))
            .collect(),
    )
}

fn table_rows(rows: &[&str]) -> Value {
    Value::Array(rows.iter().map(|row| json!({ "$ref": row })).collect())
}

#[expect(
    clippy::needless_pass_by_value,
    reason = "call sites pass `json!` literals"
)]
fn table_section(rows: Value, columns: Value, cells: Value) -> Value {
    json!({
        "id": TABLE_SECTION,
        "type": "table",
        "table": {
            "columns": columns,
            "rows": rows,
            "cells": cells,
        }
    })
}

fn table_page(rows: &[&str], columns: &[(&str, &str)], cells: Value) -> CrdtDocument {
    let mut document = CrdtDocument::new();
    document
        .set_page_blocks(&Value::Array(vec![table_section(
            table_rows(rows),
            table_columns(columns),
            cells,
        )]))
        .unwrap();
    document
}

fn clone_document(document: &CrdtDocument) -> CrdtDocument {
    let mut clone = CrdtDocument::new();
    clone.apply_update(&document.encode_state()).unwrap();
    clone
}

/// Exchanges the complete state of two replicas, as if both reconnected after
/// editing offline.
fn sync(left: &mut CrdtDocument, right: &mut CrdtDocument) {
    let left_state = left.encode_state();
    let right_state = right.encode_state();
    left.apply_update(&right_state).unwrap();
    right.apply_update(&left_state).unwrap();
}

fn assert_converged(left: &CrdtDocument, right: &CrdtDocument) {
    assert_eq!(left.snapshot().unwrap(), right.snapshot().unwrap());
}

fn checklist_refs(document: &CrdtDocument) -> Vec<String> {
    document
        .get_section("checklist")
        .unwrap()
        .expect("checklist section")
        .as_array()
        .expect("checklist array")
        .iter()
        .map(|value| value["$ref"].as_str().expect("reference id").to_string())
        .collect()
}

fn item_property(document: &CrdtDocument, name: &str) -> Option<Value> {
    document.get_properties().unwrap().get(name).cloned()
}

fn page_block(document: &CrdtDocument, id: &str) -> Option<Value> {
    document
        .get_page_blocks()
        .unwrap()
        .into_iter()
        .find(|block| block["id"] == id)
}

fn table_config(document: &CrdtDocument) -> Value {
    page_block(document, TABLE_SECTION).unwrap()["table"].clone()
}

fn table_rows_of(document: &CrdtDocument) -> Vec<String> {
    table_config(document)["rows"]
        .as_array()
        .unwrap()
        .iter()
        .map(|row| row["$ref"].as_str().unwrap().to_string())
        .collect()
}

fn table_columns_of(document: &CrdtDocument) -> Vec<String> {
    table_config(document)["columns"]
        .as_array()
        .unwrap()
        .iter()
        .map(|column| column["id"].as_str().unwrap().to_string())
        .collect()
}

fn table_cell(document: &CrdtDocument, row: &str, column: &str) -> Value {
    table_config(document)["cells"][format!("{row}|{column}")].clone()
}

/// Rebuilds the table page section with a different row order while keeping
/// its columns and cell links exactly as they are on this replica.
fn table_section_with_rows(document: &CrdtDocument, rows: &[&str]) -> Value {
    let config = table_config(document);
    table_section(
        table_rows(rows),
        config["columns"].clone(),
        config["cells"].clone(),
    )
}

/// Rebuilds the table page section with a different column order while keeping
/// its rows and cell links exactly as they are on this replica.
fn table_section_with_columns(document: &CrdtDocument, columns: &[(&str, &str)]) -> Value {
    let config = table_config(document);
    table_section(
        config["rows"].clone(),
        table_columns(columns),
        config["cells"].clone(),
    )
}

fn page_block_order(document: &CrdtDocument) -> Vec<String> {
    document
        .get_page_blocks()
        .unwrap()
        .into_iter()
        .map(|block| block["id"].as_str().unwrap().to_string())
        .collect()
}

#[test]
fn checking_a_checklist_item_while_another_replica_reorders_it_keeps_both_changes() {
    let page = checklist_page(&[ITEM_A, ITEM_B, ITEM_C]);
    let item = item_document("Buy milk", false);

    let mut checking_page = clone_document(&page);
    let mut checking_item = clone_document(&item);
    let mut reordering_page = clone_document(&page);
    let mut reordering_item = clone_document(&item);

    // Offline client 1 marks the second checkbox.
    checking_item.set_property("done", &json!(true)).unwrap();

    // Offline client 2 drags that same entry to the first position.
    set_checklist(&mut reordering_page, &[ITEM_B, ITEM_A, ITEM_C]);

    // The check lives on the item document and the order lives on the page
    // document, so neither update can overwrite the other.
    sync(&mut checking_page, &mut reordering_page);
    sync(&mut checking_item, &mut reordering_item);

    assert_eq!(checklist_refs(&checking_page), [ITEM_B, ITEM_A, ITEM_C]);
    assert_eq!(checklist_refs(&reordering_page), [ITEM_B, ITEM_A, ITEM_C]);
    assert_eq!(item_property(&checking_item, "done"), Some(json!(true)));
    assert_eq!(item_property(&reordering_item, "done"), Some(json!(true)));
    assert_converged(&checking_page, &reordering_page);
    assert_converged(&checking_item, &reordering_item);
}

#[test]
fn offline_incremental_updates_merge_without_full_state_transfer() {
    let page = checklist_page(&[ITEM_A, ITEM_B, ITEM_C]);
    let item = item_document("Buy milk", false);
    let page_state = page.state_vector();
    let item_state = item.state_vector();

    let mut checking_page = clone_document(&page);
    let mut checking_item = clone_document(&item);
    let mut moving_page = clone_document(&page);
    let mut moving_item = clone_document(&item);

    checking_item.set_property("done", &json!(true)).unwrap();
    set_checklist(&mut moving_page, &[ITEM_B, ITEM_A, ITEM_C]);

    let item_update = checking_item.encode_state_since(&item_state);
    let page_update = moving_page.encode_state_since(&page_state);

    // Replay only the incremental updates the clients would have queued while
    // offline, instead of exchanging complete snapshots.
    moving_item.apply_update(&item_update).unwrap();
    checking_page.apply_update(&page_update).unwrap();

    assert_eq!(checklist_refs(&checking_page), [ITEM_B, ITEM_A, ITEM_C]);
    assert_eq!(checklist_refs(&moving_page), [ITEM_B, ITEM_A, ITEM_C]);
    assert_eq!(item_property(&checking_item, "done"), Some(json!(true)));
    assert_eq!(item_property(&moving_item, "done"), Some(json!(true)));
    assert_converged(&checking_page, &moving_page);
    assert_converged(&checking_item, &moving_item);
}

#[test]
fn checking_a_checklist_item_and_deleting_it_keeps_the_deletion_and_does_not_resurrect_the_row() {
    let page = checklist_page(&[ITEM_A, ITEM_B, ITEM_C]);
    let item = item_document("Buy milk", false);

    let mut checking_page = clone_document(&page);
    let mut checking_item = clone_document(&item);
    let mut deleting_page = clone_document(&page);

    // One replica marks the second entry complete.
    checking_item.set_property("done", &json!(true)).unwrap();

    // The other replica removes the entry from the list while offline.
    set_checklist(&mut deleting_page, &[ITEM_A, ITEM_C]);

    let page_update = deleting_page.encode_state();
    checking_page.apply_update(&page_update).unwrap();
    deleting_page
        .apply_update(&checking_item.encode_state())
        .unwrap();

    // Removing an entry only removes its reference; it never resurrects a
    // stale array value and the item's own state remains valid.
    assert_eq!(checklist_refs(&checking_page), [ITEM_A, ITEM_C]);
    assert_eq!(checklist_refs(&deleting_page), [ITEM_A, ITEM_C]);
    assert_eq!(item_property(&checking_item, "done"), Some(json!(true)));

    let checklist = checking_page
        .get_section("checklist")
        .unwrap()
        .expect("checklist section");
    assert!(
        !checklist.to_string().contains(ITEM_B),
        "deleted checklist reference must not be present after merging"
    );
}

#[test]
fn checking_a_linked_checklist_item_while_reordering_the_source_keeps_both_changes() {
    // A view block stores only a reference to the source page. Both the check
    // and the reorder still land in independent documents.
    let source = checklist_page(&[ITEM_A, ITEM_B, ITEM_C]);
    let item = item_document("Buy milk", false);

    let mut checking_source = clone_document(&source);
    let mut checking_item = clone_document(&item);
    let mut reordering_source = clone_document(&source);
    let mut reordering_item = clone_document(&item);

    checking_item.set_property("done", &json!(true)).unwrap();
    set_checklist(&mut reordering_source, &[ITEM_B, ITEM_A, ITEM_C]);

    sync(&mut checking_source, &mut reordering_source);
    sync(&mut checking_item, &mut reordering_item);

    assert_eq!(checklist_refs(&checking_source), [ITEM_B, ITEM_A, ITEM_C]);
    assert_eq!(checklist_refs(&reordering_source), [ITEM_B, ITEM_A, ITEM_C]);
    assert_eq!(item_property(&checking_item, "done"), Some(json!(true)));
    assert_converged(&checking_source, &reordering_source);
}

#[test]
fn concurrent_label_and_checked_edits_on_the_same_item_merge_per_property() {
    let item = item_document("Buy milk", false);
    let mut left = clone_document(&item);
    let mut right = clone_document(&item);

    left.set_property("done", &json!(true)).unwrap();
    right.set_property("title", &json!("Buy oat milk")).unwrap();

    sync(&mut left, &mut right);

    assert_eq!(item_property(&left, "done"), Some(json!(true)));
    assert_eq!(item_property(&left, "title"), Some(json!("Buy oat milk")));
    assert_eq!(item_property(&right, "done"), Some(json!(true)));
    assert_eq!(item_property(&right, "title"), Some(json!("Buy oat milk")));
    assert_converged(&left, &right);
}

#[test]
fn concurrent_checked_edits_on_the_same_item_converge_regardless_of_update_order() {
    let item = item_document("Buy milk", false);
    let mut left = clone_document(&item);
    let mut right = clone_document(&item);

    left.set_property("done", &json!(true)).unwrap();
    right.set_property("done", &json!(false)).unwrap();

    let left_update = left.encode_state();
    let right_update = right.encode_state();

    let mut left_then_right = clone_document(&item);
    left_then_right.apply_update(&left_update).unwrap();
    left_then_right.apply_update(&right_update).unwrap();

    let mut right_then_left = clone_document(&item);
    right_then_left.apply_update(&right_update).unwrap();
    right_then_left.apply_update(&left_update).unwrap();

    // Last-writer-wins is deterministic: both delivery orders pick the same
    // value, and neither replica keeps a half-merged state.
    let resolved = item_property(&left_then_right, "done").unwrap();
    assert!(resolved == json!(true) || resolved == json!(false));
    assert_eq!(item_property(&right_then_left, "done"), Some(resolved));
    assert_converged(&left_then_right, &right_then_left);
}

#[test]
fn changing_a_table_cell_while_reordering_rows_keeps_both_changes() {
    let page = table_page(
        &[ITEM_A, ITEM_B, ITEM_C],
        &[(STATUS_COLUMN, "Status")],
        cells(vec![
            linked_cell(ITEM_A, STATUS_COLUMN, "Status"),
            linked_cell(ITEM_B, STATUS_COLUMN, "Status"),
            linked_cell(ITEM_C, STATUS_COLUMN, "Status"),
        ]),
    );
    let row = row_document("Alpha", "Todo", "Ada");

    let mut changing_page = clone_document(&page);
    let mut changing_cell = clone_document(&row);
    let mut reordering_page = clone_document(&page);
    let mut reordering_row = clone_document(&row);

    // Client 1 edits the linked row document.
    changing_cell
        .set_property("Status", &json!("In progress"))
        .unwrap();

    // Client 2 reorders rows in the table configuration on the page document.
    let reordered = table_section_with_rows(&reordering_page, &[ITEM_B, ITEM_A, ITEM_C]);
    reordering_page.set_page_block(0, &reordered).unwrap();

    sync(&mut changing_page, &mut reordering_page);
    sync(&mut changing_cell, &mut reordering_row);

    let expected_rows = [ITEM_B, ITEM_A, ITEM_C];
    assert_eq!(table_rows_of(&changing_page), expected_rows);
    assert_eq!(table_rows_of(&reordering_page), expected_rows);
    assert_eq!(
        table_cell(&changing_page, ITEM_A, STATUS_COLUMN),
        json!({ "$ref": ITEM_A, "path": "Status" })
    );
    assert_eq!(
        item_property(&changing_cell, "Status"),
        Some(json!("In progress"))
    );
    assert_eq!(
        item_property(&reordering_row, "Status"),
        Some(json!("In progress"))
    );
    assert_converged(&changing_page, &reordering_page);
    assert_converged(&changing_cell, &reordering_row);
}

#[test]
fn changing_a_table_cell_while_reordering_columns_keeps_both_changes() {
    let page = table_page(
        &[ITEM_A],
        &[(STATUS_COLUMN, "Status"), (OWNER_COLUMN, "Owner")],
        cells(vec![
            linked_cell(ITEM_A, STATUS_COLUMN, "Status"),
            linked_cell(ITEM_A, OWNER_COLUMN, "Owner"),
        ]),
    );
    let row = row_document("Alpha", "Todo", "Ada");

    let mut changing_page = clone_document(&page);
    let mut changing_cell = clone_document(&row);
    let mut reordering_page = clone_document(&page);
    let mut reordering_row = clone_document(&row);

    changing_cell
        .set_property("Owner", &json!("Grace"))
        .unwrap();

    let reordered = table_section_with_columns(
        &reordering_page,
        &[(OWNER_COLUMN, "Owner"), (STATUS_COLUMN, "Status")],
    );
    reordering_page.set_page_block(0, &reordered).unwrap();

    sync(&mut changing_page, &mut reordering_page);
    sync(&mut changing_cell, &mut reordering_row);

    assert_eq!(
        table_columns_of(&changing_page),
        [OWNER_COLUMN, STATUS_COLUMN]
    );
    assert_eq!(
        table_columns_of(&reordering_page),
        [OWNER_COLUMN, STATUS_COLUMN]
    );
    assert_eq!(item_property(&changing_cell, "Owner"), Some(json!("Grace")));
    assert_eq!(item_property(&changing_cell, "Status"), Some(json!("Todo")));
    assert_converged(&changing_page, &reordering_page);
    assert_converged(&changing_cell, &reordering_row);
}

#[test]
fn concurrent_edits_to_different_table_cells_merge() {
    let page = table_page(
        &[ITEM_A, ITEM_B],
        &[(STATUS_COLUMN, "Status")],
        cells(vec![
            linked_cell(ITEM_A, STATUS_COLUMN, "Status"),
            linked_cell(ITEM_B, STATUS_COLUMN, "Status"),
        ]),
    );
    let row_a = row_document("Alpha", "Todo", "Ada");
    let row_b = row_document("Beta", "Todo", "Grace");

    let mut left_page = clone_document(&page);
    let mut right_page = clone_document(&page);
    let mut left_row_a = clone_document(&row_a);
    let mut right_row_a = clone_document(&row_a);
    let mut left_row_b = clone_document(&row_b);
    let mut right_row_b = clone_document(&row_b);

    left_row_a.set_property("Status", &json!("Done")).unwrap();
    right_row_b
        .set_property("Status", &json!("Blocked"))
        .unwrap();

    sync(&mut left_row_a, &mut right_row_a);
    sync(&mut left_row_b, &mut right_row_b);
    sync(&mut left_page, &mut right_page);

    assert_eq!(item_property(&left_row_a, "Status"), Some(json!("Done")));
    assert_eq!(item_property(&right_row_a, "Status"), Some(json!("Done")));
    assert_eq!(item_property(&left_row_b, "Status"), Some(json!("Blocked")));
    assert_eq!(
        item_property(&right_row_b, "Status"),
        Some(json!("Blocked"))
    );
    assert_eq!(table_rows_of(&left_page), [ITEM_A, ITEM_B]);
    assert_eq!(table_rows_of(&right_page), [ITEM_A, ITEM_B]);
    assert_converged(&left_page, &right_page);
}

#[test]
fn removing_a_table_row_while_editing_its_cell_keeps_the_row_removed() {
    let page = table_page(
        &[ITEM_A, ITEM_B],
        &[(STATUS_COLUMN, "Status")],
        cells(vec![
            linked_cell(ITEM_A, STATUS_COLUMN, "Status"),
            linked_cell(ITEM_B, STATUS_COLUMN, "Status"),
        ]),
    );
    let row = row_document("Beta", "Todo", "Grace");

    let mut removing_page = clone_document(&page);
    let mut editing_row = clone_document(&row);
    let mut editing_page = clone_document(&page);

    // One replica removes Beta from the table.
    let without_beta = table_section_with_rows(&removing_page, &[ITEM_A]);
    removing_page.set_page_block(0, &without_beta).unwrap();

    // The other replica edits Beta's cell while offline.
    editing_row.set_property("Status", &json!("Done")).unwrap();

    let page_update = removing_page.encode_state();
    editing_page.apply_update(&page_update).unwrap();

    assert_eq!(table_rows_of(&editing_page), [ITEM_A]);
    assert_eq!(table_rows_of(&removing_page), [ITEM_A]);
    assert_eq!(
        item_property(&editing_row, "Status"),
        Some(json!("Done")),
        "the orphaned row document keeps its own valid state"
    );
    assert_converged(&editing_page, &removing_page);
}

#[test]
fn editing_a_page_block_keeps_other_blocks_intact() {
    let mut page = CrdtDocument::new();
    page.set_page_blocks(&json!([
        text_section(TEXT_SECTION, "First"),
        text_section(TABLE_SECTION, "Second"),
        text_section(SECOND_TEXT_SECTION, "Third"),
    ]))
    .unwrap();

    let mut editing_first = clone_document(&page);
    let mut editing_last = clone_document(&page);

    editing_first
        .set_page_block(0, &text_section(TEXT_SECTION, "Edited first"))
        .unwrap();
    editing_last
        .set_page_block(2, &text_section(SECOND_TEXT_SECTION, "Edited third"))
        .unwrap();

    sync(&mut editing_first, &mut editing_last);

    assert_eq!(
        page_block(&editing_first, TEXT_SECTION).unwrap()["value"],
        json!("Edited first")
    );
    assert_eq!(
        page_block(&editing_first, SECOND_TEXT_SECTION).unwrap()["value"],
        json!("Edited third")
    );
    assert_converged(&editing_first, &editing_last);
}

#[test]
fn concurrent_page_block_insertions_keep_both_blocks_and_converge() {
    let mut page = CrdtDocument::new();
    page.set_page_blocks(&json!([
        text_section(TEXT_SECTION, "First"),
        text_section(TABLE_SECTION, "Second"),
    ]))
    .unwrap();

    let mut left = clone_document(&page);
    let mut right = clone_document(&page);

    left.insert_page_block(1, &text_section(SECOND_TEXT_SECTION, "Inserted by left"))
        .unwrap();
    right
        .insert_page_block(1, &text_section(THIRD_TEXT_SECTION, "Inserted by right"))
        .unwrap();

    sync(&mut left, &mut right);

    let mut order = page_block_order(&left);
    let mut other_order = page_block_order(&right);
    order.sort();
    other_order.sort();
    let mut expected = vec![
        TEXT_SECTION.to_string(),
        TABLE_SECTION.to_string(),
        SECOND_TEXT_SECTION.to_string(),
        THIRD_TEXT_SECTION.to_string(),
    ];
    expected.sort();

    assert_eq!(order, expected);
    assert_eq!(other_order, expected);
    assert_eq!(
        page_block(&left, SECOND_TEXT_SECTION).unwrap()["value"],
        json!("Inserted by left")
    );
    assert_eq!(
        page_block(&left, THIRD_TEXT_SECTION).unwrap()["value"],
        json!("Inserted by right")
    );
    assert_converged(&left, &right);
}

#[test]
fn removing_a_page_block_keeps_the_remaining_blocks() {
    let mut page = CrdtDocument::new();
    page.set_page_blocks(&json!([
        text_section(TEXT_SECTION, "First"),
        text_section(TABLE_SECTION, "Second"),
        text_section(SECOND_TEXT_SECTION, "Third"),
    ]))
    .unwrap();

    let mut removing_page = clone_document(&page);
    let mut editing_page = clone_document(&page);

    removing_page.remove_page_block(2).unwrap();
    editing_page
        .set_page_block(0, &text_section(TEXT_SECTION, "Edited"))
        .unwrap();

    sync(&mut removing_page, &mut editing_page);

    assert_eq!(
        page_block_order(&removing_page),
        [TEXT_SECTION, TABLE_SECTION]
    );
    assert_eq!(
        page_block_order(&editing_page),
        [TEXT_SECTION, TABLE_SECTION]
    );
    assert_eq!(
        page_block(&removing_page, TEXT_SECTION).unwrap()["value"],
        json!("Edited")
    );
    assert!(page_block(&editing_page, SECOND_TEXT_SECTION).is_none());
    assert_converged(&removing_page, &editing_page);
}

#[test]
fn applying_the_same_remote_update_twice_is_idempotent() {
    let mut source = checklist_page(&[ITEM_A, ITEM_B, ITEM_C]);
    let mut receiver = clone_document(&source);
    set_checklist(&mut source, &[ITEM_B, ITEM_A, ITEM_C]);

    let update = source.encode_state();

    receiver.apply_update(&update).unwrap();
    let first = receiver.snapshot().unwrap();
    receiver.apply_update(&update).unwrap();

    assert_eq!(receiver.snapshot().unwrap(), first);
    assert_eq!(checklist_refs(&receiver), [ITEM_B, ITEM_A, ITEM_C]);
}

#[test]
fn three_replicas_with_check_reorder_and_rename_converge_in_any_order() {
    let page = checklist_page(&[ITEM_A, ITEM_B, ITEM_C]);
    let item = item_document("Buy milk", false);

    let mut first_item = clone_document(&item);
    let mut second_page = clone_document(&page);
    let mut third_item = clone_document(&item);

    first_item.set_property("done", &json!(true)).unwrap();
    set_checklist(&mut second_page, &[ITEM_B, ITEM_A, ITEM_C]);
    third_item
        .set_property("title", &json!("Buy oat milk"))
        .unwrap();

    let item_updates = [first_item.encode_state(), third_item.encode_state()];
    let page_update = second_page.encode_state();

    // Build two fresh replicas that receive the same updates in opposite
    // orders.
    let mut page_a = clone_document(&page);
    let mut item_a = clone_document(&item);
    let mut page_b = clone_document(&page);
    let mut item_b = clone_document(&item);

    page_a.apply_update(&page_update).unwrap();
    for update in &item_updates {
        item_a.apply_update(update).unwrap();
    }
    for update in item_updates.iter().rev() {
        item_b.apply_update(update).unwrap();
    }
    page_b.apply_update(&page_update).unwrap();

    assert_eq!(checklist_refs(&page_a), [ITEM_B, ITEM_A, ITEM_C]);
    assert_eq!(checklist_refs(&page_b), [ITEM_B, ITEM_A, ITEM_C]);
    assert_eq!(item_property(&item_a, "done"), Some(json!(true)));
    assert_eq!(item_property(&item_b, "done"), Some(json!(true)));
    assert_eq!(item_property(&item_a, "title"), Some(json!("Buy oat milk")));
    assert_eq!(item_property(&item_b, "title"), Some(json!("Buy oat milk")));
    assert_converged(&page_a, &page_b);
    assert_converged(&item_a, &item_b);
}

#[test]
fn three_replicas_editing_cells_rows_and_columns_converge_in_any_order() {
    let page = table_page(
        &[ITEM_A, ITEM_B, ITEM_C],
        &[(STATUS_COLUMN, "Status"), (OWNER_COLUMN, "Owner")],
        cells(vec![
            linked_cell(ITEM_A, STATUS_COLUMN, "Status"),
            linked_cell(ITEM_B, STATUS_COLUMN, "Status"),
        ]),
    );
    let row = row_document("Alpha", "Todo", "Ada");

    let mut cell_editor = clone_document(&row);
    let mut row_mover = clone_document(&page);
    let mut column_mover = clone_document(&page);

    cell_editor.set_property("Status", &json!("Done")).unwrap();
    let moved_rows = table_section_with_rows(&row_mover, &[ITEM_B, ITEM_A, ITEM_C]);
    row_mover.set_page_block(0, &moved_rows).unwrap();
    let moved_columns = table_section_with_columns(
        &column_mover,
        &[(OWNER_COLUMN, "Owner"), (STATUS_COLUMN, "Status")],
    );
    column_mover.set_page_block(0, &moved_columns).unwrap();

    // Row order and column order both rewrite the same page section, so apply
    // them in two orders to prove the result is deterministic even though the
    // two configuration edits are concurrent.
    let row_update = row_mover.encode_state();
    let column_update = column_mover.encode_state();
    let mut page_a = clone_document(&page);
    let mut page_b = clone_document(&page);
    page_a.apply_update(&row_update).unwrap();
    page_a.apply_update(&column_update).unwrap();
    page_b.apply_update(&column_update).unwrap();
    page_b.apply_update(&row_update).unwrap();

    let cells_update = cell_editor.encode_state();
    let mut row_a = clone_document(&row);
    let mut row_b = clone_document(&row);
    row_a.apply_update(&cells_update).unwrap();
    row_b.apply_update(&cells_update).unwrap();

    let final_config = table_config(&page_a);
    let resolved_rows: Vec<String> = final_config["rows"]
        .as_array()
        .unwrap()
        .iter()
        .map(|row| row["$ref"].as_str().unwrap().to_string())
        .collect();
    let resolved_columns: Vec<String> = final_config["columns"]
        .as_array()
        .unwrap()
        .iter()
        .map(|column| column["id"].as_str().unwrap().to_string())
        .collect();

    // The last-writer-wins section resolves to one complete configuration from
    // one writer, never a mixture of both row and column edits.
    let row_editor_won = resolved_rows == [ITEM_B, ITEM_A, ITEM_C]
        && resolved_columns == [STATUS_COLUMN, OWNER_COLUMN];
    let column_editor_won = resolved_rows == [ITEM_A, ITEM_B, ITEM_C]
        && resolved_columns == [OWNER_COLUMN, STATUS_COLUMN];
    assert!(
        row_editor_won || column_editor_won,
        "unexpected table configuration: rows={resolved_rows:?}, columns={resolved_columns:?}"
    );
    assert_eq!(item_property(&row_a, "Status"), Some(json!("Done")));
    assert_eq!(item_property(&row_b, "Status"), Some(json!("Done")));
    assert_converged(&page_a, &page_b);
    assert_converged(&row_a, &row_b);
}

#[test]
fn same_table_property_concurrent_edits_converge_from_any_delivery_order() {
    let row = row_document("Alpha", "Todo", "Ada");
    let mut left = clone_document(&row);
    let mut right = clone_document(&row);

    left.set_property("Status", &json!("Done")).unwrap();
    right.set_property("Status", &json!("Blocked")).unwrap();

    let left_update = left.encode_state();
    let right_update = right.encode_state();

    let mut left_then_right = clone_document(&row);
    left_then_right.apply_update(&left_update).unwrap();
    left_then_right.apply_update(&right_update).unwrap();

    let mut right_then_left = clone_document(&row);
    right_then_left.apply_update(&right_update).unwrap();
    right_then_left.apply_update(&left_update).unwrap();

    let resolved = item_property(&left_then_right, "Status").unwrap();
    assert!(
        resolved == json!("Done") || resolved == json!("Blocked"),
        "LWW must resolve to one of the concurrent values"
    );
    assert_eq!(item_property(&right_then_left, "Status"), Some(resolved));
    assert_converged(&left_then_right, &right_then_left);
}

#[test]
fn concurrent_rewrites_of_the_same_checklist_section_are_last_writer_wins_without_duplicates() {
    let page = checklist_page(&[ITEM_A, ITEM_B, ITEM_C]);
    let mut deleting_page = clone_document(&page);
    let mut reordering_page = clone_document(&page);

    // Same-section edits cannot merge structurally, so the section resolves as
    // one complete array. The important guarantee is that a stale array never
    // appends duplicates or interleaves entries from both writers.
    set_checklist(&mut deleting_page, &[ITEM_A, ITEM_C]);
    set_checklist(&mut reordering_page, &[ITEM_B, ITEM_A, ITEM_C]);

    sync(&mut deleting_page, &mut reordering_page);

    let refs = checklist_refs(&deleting_page);
    assert!(
        refs == [ITEM_A, ITEM_C] || refs == [ITEM_B, ITEM_A, ITEM_C],
        "unexpected merged checklist: {refs:?}"
    );
    let unique: std::collections::BTreeSet<_> = refs.iter().collect();
    assert_eq!(unique.len(), refs.len());
    assert_eq!(checklist_refs(&reordering_page), refs);
    assert_converged(&deleting_page, &reordering_page);
}

#[test]
fn checking_a_checklist_item_does_not_change_list_membership_from_another_replica() {
    let page = checklist_page(&[ITEM_A, ITEM_B, ITEM_C]);
    let item = item_document("Buy milk", false);

    let mut page_replica = clone_document(&page);
    let mut item_replica = clone_document(&item);

    item_replica.set_property("done", &json!(true)).unwrap();
    page_replica
        .apply_update(&item_replica.encode_state())
        .unwrap();

    assert_eq!(checklist_refs(&page_replica), [ITEM_A, ITEM_B, ITEM_C]);
    assert_eq!(item_property(&item_replica, "done"), Some(json!(true)));
}

#[test]
fn an_unchecked_item_update_does_not_reintroduce_a_removed_reference() {
    let page = checklist_page(&[ITEM_A, ITEM_B, ITEM_C]);
    let mut removing_page = clone_document(&page);
    let mut stale_item = item_document("Buy milk", true);

    set_checklist(&mut removing_page, &[ITEM_A, ITEM_C]);
    // A late offline update changes the detached item's checked state.
    stale_item.set_property("done", &json!(false)).unwrap();

    removing_page
        .apply_update(&stale_item.encode_state())
        .unwrap();

    assert_eq!(checklist_refs(&removing_page), [ITEM_A, ITEM_C]);
    assert_eq!(item_property(&stale_item, "done"), Some(json!(false)));
}

#[test]
fn adding_a_checklist_entry_while_checking_another_one_keeps_both_changes() {
    let page = checklist_page(&[ITEM_A, ITEM_B, ITEM_C]);
    let item_c = item_document("Buy eggs", false);

    let mut adding_page = clone_document(&page);
    let mut checking_page = clone_document(&page);
    let mut checking_item = clone_document(&item_c);
    let mut adding_item = clone_document(&item_c);

    // Client 1 appends a fourth entry to the list.
    set_checklist(&mut adding_page, &[ITEM_A, ITEM_B, ITEM_C, ITEM_D]);

    // Client 2 checks the third item. The new entry and the check target
    // different documents, so both survive.
    checking_item.set_property("done", &json!(true)).unwrap();

    sync(&mut adding_page, &mut checking_page);
    sync(&mut adding_item, &mut checking_item);

    assert_eq!(
        checklist_refs(&adding_page),
        [ITEM_A, ITEM_B, ITEM_C, ITEM_D]
    );
    assert_eq!(
        checklist_refs(&checking_page),
        [ITEM_A, ITEM_B, ITEM_C, ITEM_D]
    );
    assert_eq!(item_property(&checking_item, "done"), Some(json!(true)));
    assert_converged(&adding_page, &checking_page);
}

#[test]
fn concurrent_table_configuration_rewrites_resolve_to_one_consistent_configuration() {
    let page = table_page(
        &[ITEM_A, ITEM_B],
        &[
            (STATUS_COLUMN, "Status"),
            (OWNER_COLUMN, "Owner"),
            (DUE_COLUMN, "Due"),
        ],
        cells(vec![
            linked_cell(ITEM_A, STATUS_COLUMN, "Status"),
            linked_cell(ITEM_B, STATUS_COLUMN, "Status"),
        ]),
    );

    let mut removing_page = clone_document(&page);
    let mut renaming_page = clone_document(&page);

    let without_beta = table_section_with_rows(&removing_page, &[ITEM_A]);
    removing_page.set_page_block(0, &without_beta).unwrap();

    let renamed_columns = table_section_with_columns(
        &renaming_page,
        &[
            (STATUS_COLUMN, "State"),
            (OWNER_COLUMN, "Owner"),
            (DUE_COLUMN, "Due"),
        ],
    );
    renaming_page.set_page_block(0, &renamed_columns).unwrap();

    sync(&mut removing_page, &mut renaming_page);

    // Both edits rewrite the same page section, so one complete configuration
    // wins. The merged value must be internally consistent either way.
    let config = table_config(&removing_page);
    let row_refs: Vec<String> = config["rows"]
        .as_array()
        .unwrap()
        .iter()
        .map(|row| row["$ref"].as_str().unwrap().to_string())
        .collect();
    let column_names: Vec<String> = config["columns"]
        .as_array()
        .unwrap()
        .iter()
        .map(|column| column["name"].as_str().unwrap().to_string())
        .collect();

    let removal_won = row_refs == [ITEM_A] && column_names == ["Status", "Owner", "Due"];
    let rename_won = row_refs == [ITEM_A, ITEM_B] && column_names == ["State", "Owner", "Due"];
    assert!(
        removal_won || rename_won,
        "unexpected table configuration: rows={row_refs:?}, columns={column_names:?}"
    );
    assert_converged(&removing_page, &renaming_page);
}

#[test]
fn conflicting_shapes_are_rejected_by_at_least_the_losing_replica() {
    let mut left = CrdtDocument::new();
    left.define_shape(
        "note".into(),
        BTreeMap::from([("title".into(), SectionType::String)]),
    )
    .unwrap();
    let mut right = CrdtDocument::new();
    right
        .define_shape(
            "note".into(),
            BTreeMap::from([("body".into(), SectionType::String)]),
        )
        .unwrap();

    let left_before = left.snapshot().unwrap();
    let right_before = right.snapshot().unwrap();
    let left_update = left.encode_state();
    let right_update = right.encode_state();

    let left_result = left.apply_update(&right_update);
    let right_result = right.apply_update(&left_update);

    // Yrs picks one shape as the winner. The replica whose local shape lost
    // must reject the remote update rather than silently switching shapes.
    assert!(
        matches!(left_result, Err(CrdtError::ShapeConflict(_)))
            || matches!(right_result, Err(CrdtError::ShapeConflict(_))),
        "one replica must detect the conflicting shape definition"
    );
    assert!(
        left.snapshot().unwrap().shape == left_before.shape
            || left.snapshot().unwrap().shape == right_before.shape
    );
    assert!(
        right.snapshot().unwrap().shape == right_before.shape
            || right.snapshot().unwrap().shape == left_before.shape
    );
}

// Properties by id (DR-0068 (l)). Two devices' writes merge whatever the
// order Yjs gives them; the outcomes that follow that order are in
// `src/crdt/property_ids/tests.rs`.

const PAGE: &str = "01a24223-0aeb-76e9-8b37-c011d5f64fcc";

/// The properties a copy reads by id, by id.
fn properties_by_id(document: &CrdtDocument) -> Vec<PropertyById> {
    let mut read = document.properties_by_id().unwrap();
    read.sort_by(|left, right| left.id.cmp(&right.id));
    read
}

/// A page holding the property "Status" (`"Open"`), its id, and two
/// devices on it.
fn page_with_status() -> (String, CrdtDocument, CrdtDocument) {
    let mut page = CrdtDocument::new();
    let id = page
        .create_property(PAGE, "Status", &json!("Open"), 1_000)
        .unwrap();
    (id, clone_document(&page), clone_document(&page))
}

// FR-PROP-089, FR-COLLAB-066
#[test]
fn two_devices_creating_one_name_at_once_hold_one_property() {
    let page = CrdtDocument::new();
    let mut left = clone_document(&page);
    let mut right = clone_document(&page);
    let from_left = left
        .create_property(PAGE, "Status", &json!("left"), 10)
        .unwrap();
    let from_right = right
        .create_property(PAGE, " Status", &json!("right"), 20)
        .unwrap();
    assert_eq!(from_left, from_right);
    assert_eq!(from_left, derived_property_id(PAGE, "Status").unwrap());
    sync(&mut left, &mut right);
    assert_converged(&left, &right);
    let merged = properties_by_id(&left);
    assert_eq!(merged, properties_by_id(&right));
    assert_eq!(merged.len(), 1);
    // Name, creation time, and value are one device's.
    assert_eq!(merged[0].name, "Status");
    assert!(
        (merged[0].created, &merged[0].value) == (Some(10.0), &json!("left"))
            || (merged[0].created, &merged[0].value) == (Some(20.0), &json!("right")),
        "{merged:?}"
    );
}

// FR-PROP-088, FR-COLLAB-070
#[test]
fn a_rename_and_a_concurrent_value_edit_both_stay() {
    let (id, mut renaming, mut editing) = page_with_status();
    renaming.rename_property(&id, "State").unwrap();
    editing.set_property_value(&id, &json!("Done")).unwrap();
    sync(&mut renaming, &mut editing);
    assert_converged(&renaming, &editing);
    for copy in [&renaming, &editing] {
        assert_eq!(
            properties_by_id(copy),
            [PropertyById {
                id: id.clone(),
                name: "State".into(),
                created: Some(1_000.0),
                value: json!("Done"),
            }]
        );
        assert_eq!(
            copy.project_by_name().unwrap(),
            serde_json::Map::from_iter([("State".to_owned(), json!("Done"))])
        );
    }
}

// FR-COLLAB-071, FR-COLLAB-073: the value alone is not read.
#[test]
fn a_removal_meeting_a_concurrent_rename_keeps_the_property_removed() {
    let (id, mut removing, mut renaming) = page_with_status();
    removing.remove_property_by_id(&id).unwrap();
    renaming.rename_property(&id, "State").unwrap();
    sync(&mut removing, &mut renaming);
    assert_converged(&removing, &renaming);
    for copy in [&removing, &renaming] {
        assert!(properties_by_id(copy).is_empty());
        assert!(copy.project_by_name().unwrap().is_empty());
    }
}

// FR-COLLAB-071, FR-COLLAB-073: the names entry alone is not read.
#[test]
fn a_removal_meeting_a_concurrent_value_edit_keeps_the_property_removed() {
    let (id, mut removing, mut editing) = page_with_status();
    removing.remove_property_by_id(&id).unwrap();
    editing.set_property_value(&id, &json!("Done")).unwrap();
    sync(&mut removing, &mut editing);
    assert_converged(&removing, &editing);
    for copy in [&removing, &editing] {
        assert!(properties_by_id(copy).is_empty());
        assert!(copy.project_by_name().unwrap().is_empty());
    }
}

// FR-COLLAB-071, FR-COLLAB-073: a removal meeting a rename and a value edit
// from one device stays removed, or the property comes back with that
// device's name and value, by Yjs's order of the two devices; never a mix.
#[test]
fn a_removal_meeting_a_rename_and_a_value_edit_from_one_device_ends_one_of_two_ways() {
    for _ in 0..8 {
        let (id, mut removing, mut editing) = page_with_status();
        removing.remove_property_by_id(&id).unwrap();
        editing.rename_property(&id, "State").unwrap();
        editing.set_property_value(&id, &json!("Done")).unwrap();
        sync(&mut removing, &mut editing);
        assert_converged(&removing, &editing);
        let merged = properties_by_id(&removing);
        assert_eq!(merged, properties_by_id(&editing));
        assert!(
            merged.is_empty()
                || merged
                    == [PropertyById {
                        id: id.clone(),
                        name: "State".into(),
                        created: Some(1_000.0),
                        value: json!("Done"),
                    }],
            "{merged:?}"
        );
    }
}

// FR-PROP-094: two ids carrying one name are both kept; the listing by name
// reads the older on both devices.
#[test]
fn a_rename_onto_a_name_another_device_creates_keeps_both_properties() {
    let mut page = CrdtDocument::new();
    let state = page
        .create_property(PAGE, "State", &json!("renamed"), 5)
        .unwrap();
    let mut renaming = clone_document(&page);
    let mut creating = clone_document(&page);
    renaming.rename_property(&state, "Status").unwrap();
    let created = creating
        .create_property(PAGE, "Status", &json!("created"), 50)
        .unwrap();
    assert_ne!(state, created);
    sync(&mut renaming, &mut creating);
    assert_converged(&renaming, &creating);
    for copy in [&renaming, &creating] {
        let read = properties_by_id(copy);
        assert_eq!(read.len(), 2);
        assert!(read.iter().all(|property| property.name == "Status"));
        assert_eq!(
            copy.project_by_name().unwrap(),
            serde_json::Map::from_iter([("Status".to_owned(), json!("renamed"))])
        );
    }
}

// FR-PROP-098: a value written for a removed property, merged after the
// name was created again, lands under the removed id and is never read.
#[test]
fn a_value_written_for_a_removed_property_never_lands_in_its_successor() {
    let (id, mut removing, mut offline) = page_with_status();
    removing.remove_property_by_id(&id).unwrap();
    let again = removing
        .create_property(PAGE, "Status", &json!("New"), 2_000)
        .unwrap();
    assert_ne!(again, id);
    offline.set_property_value(&id, &json!("Late")).unwrap();
    sync(&mut removing, &mut offline);
    assert_converged(&removing, &offline);
    for copy in [&removing, &offline] {
        assert_eq!(
            properties_by_id(copy),
            [PropertyById {
                id: again.clone(),
                name: "Status".into(),
                created: Some(2_000.0),
                value: json!("New"),
            }]
        );
    }
}

// Properties by id on declared pages (DR-0068 package 6a-3a): what the
// devices read by name, the projection, converges with the writes.

/// `document` as a device holds the page: a copy, declared.
fn declared(document: &CrdtDocument) -> CrdtDocument {
    let mut copy = clone_document(document);
    copy.declare_page(PAGE).unwrap();
    copy
}

fn by_name(entries: &[(&str, Value)]) -> serde_json::Map<String, Value> {
    entries
        .iter()
        .map(|(name, value)| ((*name).to_owned(), value.clone()))
        .collect()
}

fn property_write(name: &str, value: Option<Value>) -> planrs_automation::Write {
    planrs_automation::Write {
        document: None,
        block: None,
        property: name.to_owned(),
        value,
        append_entry: false,
        replace_checklist: false,
        replace_table: false,
        append_comment: false,
        set_poll_closed: false,
    }
}

// FR-PROP-088, FR-PROP-097 (DR-0068 6a-3a): on declared pages a rename and
// a concurrent value edit both stay in what each device reads by name, in
// `get_properties` and its snapshot, the system keys as before.
#[test]
fn declared_pages_read_a_rename_and_a_concurrent_value_edit_by_name() {
    let mut page = CrdtDocument::new();
    page.set_property("title", &json!("Plan")).unwrap();
    let id = page
        .create_property(PAGE, "Status", &json!("Open"), 1_000)
        .unwrap();
    let mut renaming = declared(&page);
    let mut editing = declared(&page);
    renaming.rename_property(&id, "State").unwrap();
    editing.set_property_value(&id, &json!("Done")).unwrap();
    sync(&mut renaming, &mut editing);
    assert_converged(&renaming, &editing);
    let expected = by_name(&[("title", json!("Plan")), ("State", json!("Done"))]);
    for copy in [&renaming, &editing] {
        assert_eq!(copy.get_properties().unwrap(), expected);
        let snapshot = copy.snapshot().unwrap();
        assert_eq!(snapshot.properties, expected);
        assert_eq!(snapshot.properties_by_id, properties_by_id(copy));
    }
}

// FR-PROP-089, FR-COLLAB-066 (DR-0068 6a-3a): automations on two declared
// devices writing a name neither page shows each create it under the
// derived id, and the devices hold one property.
#[test]
fn automations_creating_one_name_on_two_declared_devices_hold_one_property() {
    let page = CrdtDocument::new();
    let mut left = declared(&page);
    let mut right = declared(&page);
    left.write_automation_properties(&[property_write("Flag", Some(json!(true)))], 10)
        .unwrap();
    right
        .write_automation_properties(&[property_write("Flag", Some(json!(false)))], 20)
        .unwrap();
    sync(&mut left, &mut right);
    assert_converged(&left, &right);
    let merged = properties_by_id(&left);
    assert_eq!(merged.len(), 1);
    assert_eq!(merged[0].id, derived_property_id(PAGE, "Flag").unwrap());
    assert!(
        left.get_properties().unwrap() == by_name(&[("Flag", json!(true))])
            || left.get_properties().unwrap() == by_name(&[("Flag", json!(false))])
    );
}

// FR-PROP-088, FR-COLLAB-070 (DR-0068 6a-3a): an automation's write of a
// name lands in the property by its id, so a rename on another device and
// the automation's value both stay.
#[test]
fn an_automation_write_and_a_concurrent_rename_both_stay() {
    let mut page = CrdtDocument::new();
    let id = page
        .create_property(PAGE, "Status", &json!("Open"), 1_000)
        .unwrap();
    let mut renaming = declared(&page);
    let mut automated = declared(&page);
    renaming.rename_property(&id, "State").unwrap();
    assert_eq!(
        automated
            .write_automation_properties(&[property_write("Status", Some(json!("Done")))], 5)
            .unwrap(),
        [0]
    );
    sync(&mut renaming, &mut automated);
    assert_converged(&renaming, &automated);
    for copy in [&renaming, &automated] {
        assert_eq!(
            copy.get_properties().unwrap(),
            by_name(&[("State", json!("Done"))])
        );
    }
}

// FR-PROP-101 (DR-0068 6a-3a): a declared page whose `source` names a
// table is a table row, read and written by name on every device.
#[test]
fn a_declared_table_row_stays_by_name_across_devices() {
    let mut row = CrdtDocument::new();
    row.set_property("source", &json!("table-1")).unwrap();
    let mut left = declared(&row);
    let mut right = declared(&row);
    left.set_property("Status", &json!("Open")).unwrap();
    right.set_property("Owner", &json!("Ann")).unwrap();
    sync(&mut left, &mut right);
    assert_converged(&left, &right);
    assert_eq!(
        left.get_properties().unwrap(),
        by_name(&[
            ("source", json!("table-1")),
            ("Status", json!("Open")),
            ("Owner", json!("Ann"))
        ])
    );
    assert!(left.snapshot().unwrap().properties_by_id.is_empty());
}
