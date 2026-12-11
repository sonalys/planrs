use super::*;
use crate::blocks::CANVAS_OBJECT_FIELDS;

/// Builds a canvas object block JSON value for testing.
fn canvas_shape(id: &str, shape: &str, x: i64, y: i64, text: &str) -> Value {
    json!({
        "id": id,
        "type": "canvas_object",
        "shape": { "type": "string", "value": shape },
        "x": { "type": "integer", "value": x },
        "y": { "type": "integer", "value": y },
        "width": { "type": "integer", "value": 160 },
        "height": { "type": "integer", "value": 80 },
        "text": { "type": "string", "value": text },
        "fill": { "type": "string", "value": "blue" },
        "stroke": { "type": "string", "value": "ink" },
    })
}

/// Builds a synced pair of pages each holding one `canvas` block (`cv1`).
fn canvas_pair() -> (CrdtDocument, CrdtDocument) {
    synced_pair(&json!([{ "id": "cv1", "type": "canvas" }]))
}

// FR-COLLAB-085, FR-CANVAS-235: a `canvas` block stores `height` solely in
// `map:fields` (absent when unset, ignoring any `height` written into
// `map:blocks`) and drops `height` when retyped.
#[test]
fn canvas_block_height_lives_solely_in_fields_and_drops_on_retype() {
    let (mut left, mut right) = canvas_pair();

    // Unset height is omitted (not synthesized as 0).
    let initial = left.block("cv1").unwrap().unwrap();
    assert_eq!(initial, json!({ "id": "cv1", "type": "canvas" }));
    assert!(initial.get("height").is_none());

    // Writing height via set_page_blocks routes it to `map:fields` and keeps
    // `map:blocks` free of `height`.
    left.set_page_blocks(&json!([{ "id": "cv1", "type": "canvas", "height": 540 }]))
        .unwrap();
    {
        let txn = left.doc.transact();
        let Some(yrs::Out::Any(Any::Map(record))) = left.page_blocks.get(&txn, "cv1") else {
            panic!("missing canvas record");
        };
        assert!(!record.contains_key("height"));
        assert!(left.fields.get(&txn, "cv1|height").is_some());
    }
    assert_eq!(field_of(&left, "cv1", "height"), Some(json!(540)));

    // A peer writing `height` into `map:blocks` is ignored; `map:fields` wins.
    let stale_record = peer_writes(
        &left,
        PAGE_BLOCKS_ROOT,
        &[(
            "cv1",
            any(&json!({ "id": "cv1", "type": "canvas", "height": 999 })),
        )],
    );
    left.apply_update(&stale_record).unwrap();
    assert_eq!(field_of(&left, "cv1", "height"), Some(json!(540)));

    // Concurrent height update on right converges with left via `map:fields`.
    right
        .set_block_fields("cv1", &json!({ "height": 620 }))
        .unwrap();
    sync(&mut left, &mut right);
    assert_eq!(left.block("cv1").unwrap(), right.block("cv1").unwrap());
    let converged = field_of(&left, "cv1", "height");
    assert!(
        converged == Some(json!(540)) || converged == Some(json!(620)),
        "unexpected converged height: {converged:?}"
    );

    // Retyping a clean canvas block to text via `patch_block` drops `height`
    // in `map:fields` in the same write.
    let mut clean = CrdtDocument::new();
    clean
        .add_blocks(&[NewBlock {
            block: json!({ "id": "cv1", "type": "canvas", "height": 540 }),
            parent: None,
            before: None,
            label: None,
        }])
        .unwrap();
    assert!(
        clean
            .patch_block("cv1", &json!({ "type": "text", "value": "hi" }))
            .unwrap()
    );
    {
        let txn = clean.doc.transact();
        assert!(clean.fields.get(&txn, "cv1|height").is_none());
    }
    assert_eq!(
        clean.block("cv1").unwrap(),
        Some(json!({ "id": "cv1", "type": "text", "value": "hi" }))
    );

    // Retyping via `set_block` also drops `height`.
    let mut doc = CrdtDocument::new();
    doc.add_blocks(&[NewBlock {
        block: json!({ "id": "cv2", "type": "canvas", "height": 480 }),
        parent: None,
        before: None,
        label: None,
    }])
    .unwrap();
    assert_eq!(field_of(&doc, "cv2", "height"), Some(json!(480)));
    doc.set_block(&json!({ "id": "cv2", "type": "text", "value": "" }), None)
        .unwrap();
    assert!(doc.fields.get(&doc.doc.transact(), "cv2|height").is_none());
}

// FR-COLLAB-086, FR-CANVAS-120, FR-CANVAS-234: `canvas_object` blocks keep all
// non-identity fields solely in `map:fields`, ignore extra keys in
// `map:blocks`, and merge concurrent moves, recolouring, additions, and
// restacks across replicas.
#[test]
fn canvas_object_blocks_keep_all_fields_in_map_fields_and_merge_concurrently() {
    let (mut left, mut right) = canvas_pair();
    left.add_blocks(&[
        NewBlock {
            block: canvas_shape("o1", "rectangle", 20, 40, "Box"),
            parent: Some("cv1".into()),
            before: None,
            label: None,
        },
        NewBlock {
            block: canvas_shape("o2", "ellipse", 240, 40, "Circle"),
            parent: Some("cv1".into()),
            before: None,
            label: None,
        },
    ])
    .unwrap();
    sync(&mut left, &mut right);

    // `map:blocks` stores only `id` and `type`; fields live in `map:fields`.
    {
        let txn = left.doc.transact();
        let Some(yrs::Out::Any(Any::Map(record))) = left.page_blocks.get(&txn, "o1") else {
            panic!("missing canvas_object record");
        };
        assert_eq!(record.len(), 2);
        assert!(record.contains_key("id"));
        assert!(record.contains_key("type"));
        assert!(left.fields.get(&txn, "o1|shape").is_some());
        assert!(left.fields.get(&txn, "o1|x").is_some());
    }

    // Extra keys written by a peer into `map:blocks` are ignored on read.
    let rogue = peer_writes(
        &left,
        PAGE_BLOCKS_ROOT,
        &[(
            "o1",
            any(&json!({
                "id": "o1",
                "type": "canvas_object",
                "x": { "type": "integer", "value": 9999 },
                "rogue": "ignored"
            })),
        )],
    );
    left.apply_update(&rogue).unwrap();
    let whole = left.block("o1").unwrap().unwrap();
    assert_eq!(whole["x"], json!({ "type": "integer", "value": 20 }));
    assert!(whole.get("rogue").is_none());

    // Concurrent edits: left moves `o1` and adds `o3`; right recolours `o1`
    // and moves `o2` before `o1`.
    left.set_blocks_fields(&[(
        "o1".into(),
        BTreeMap::from([
            ("x".into(), json!({ "type": "integer", "value": 80 })),
            ("y".into(), json!({ "type": "integer", "value": 90 })),
        ]),
    )])
    .unwrap();
    left.add_blocks(&[NewBlock {
        block: canvas_shape("o3", "diamond", 420, 40, "Check"),
        parent: Some("cv1".into()),
        before: None,
        label: None,
    }])
    .unwrap();
    right
        .set_block_fields(
            "o1",
            &json!({ "fill": { "type": "string", "value": "red" } }),
        )
        .unwrap();
    right
        .move_blocks(&["o2".into()], Some("cv1"), Some("o1"))
        .unwrap();

    sync(&mut left, &mut right);

    assert_eq!(held(&left).2, held(&right).2);
    assert_eq!(
        field_of(&left, "o1", "x"),
        Some(json!({ "type": "integer", "value": 80 }))
    );
    assert_eq!(
        field_of(&left, "o1", "y"),
        Some(json!({ "type": "integer", "value": 90 }))
    );
    assert_eq!(
        field_of(&left, "o1", "fill"),
        Some(json!({ "type": "string", "value": "red" }))
    );
    assert_eq!(inside_ids(&left, "cv1"), vec!["o2", "o1", "o3"]);
    assert_eq!(inside_ids(&right, "cv1"), vec!["o2", "o1", "o3"]);
}

// FR-COLLAB-086: retyping a `canvas_object` block drops every existing field
// in `map:fields` in the same transaction.
#[test]
fn retyping_a_canvas_object_block_drops_all_existing_fields() {
    let (mut doc, _) = canvas_pair();
    doc.add_blocks(&[NewBlock {
        block: canvas_shape("o1", "rectangle", 10, 20, "Box"),
        parent: Some("cv1".into()),
        before: None,
        label: None,
    }])
    .unwrap();

    assert!(
        doc.patch_block("o1", &json!({ "type": "text", "value": "Now text" }))
            .unwrap()
    );
    {
        let txn = doc.doc.transact();
        let remaining: Vec<String> = doc
            .fields
            .keys(&txn)
            .filter(|key| key.starts_with("o1|"))
            .map(str::to_owned)
            .collect();
        assert!(remaining.is_empty(), "stale fields remained: {remaining:?}");
    }
    assert_eq!(
        doc.block("o1").unwrap(),
        Some(json!({
            "id": "o1",
            "type": "text",
            "parent": "cv1",
            "value": "Now text"
        }))
    );
}

// FR-COLLAB-087, FR-CANVAS-181, FR-CANVAS-182, FR-CANVAS-234: canvas-hosted
// `checklist` and `table` blocks route all 25 `CANVAS_OBJECT_FIELDS` through
// `map:fields`, keep top-level checklists/tables free of extra keys, preserve
// nested entries/columns/rows, and drop canvas fields when retyped to text.
#[test]
fn canvas_checklist_and_table_blocks_route_canvas_fields_through_map_fields_and_preserve_descendants()
 {
    let mut doc = CrdtDocument::new();
    doc.set_page_blocks(&json!([
        { "id": "top-list", "type": "checklist" },
        { "id": "top-table", "type": "table" },
        { "id": "cv1", "type": "canvas", "height": 420 },
    ]))
    .unwrap();

    // Top-level checklist and table emit zero extra canvas keys.
    assert_eq!(
        doc.block("top-list").unwrap(),
        Some(json!({ "id": "top-list", "type": "checklist" }))
    );
    assert_eq!(
        doc.block("top-table").unwrap(),
        Some(json!({ "id": "top-table", "type": "table" }))
    );

    // Add a canvas checklist object and table object with their child trees.
    doc.add_blocks(&[
        NewBlock {
            block: json!({
                "id": "co-check",
                "type": "checklist",
                "shape": { "type": "string", "value": "block" },
                "x": { "type": "integer", "value": 40 },
                "y": { "type": "integer", "value": 60 },
                "width": { "type": "integer", "value": 280 },
                "height": { "type": "integer", "value": 200 },
                "title": { "type": "string", "value": "Sprint" },
                "block": { "type": "checklist" },
            }),
            parent: Some("cv1".into()),
            before: None,
            label: None,
        },
        NewBlock {
            block: entry("e1", "Ship", false),
            parent: Some("co-check".into()),
            before: None,
            label: Some(BUY_MILK.into()),
        },
        NewBlock {
            block: json!({
                "id": "co-table",
                "type": "table",
                "shape": { "type": "string", "value": "block" },
                "x": { "type": "integer", "value": 360 },
                "y": { "type": "integer", "value": 60 },
                "width": { "type": "integer", "value": 360 },
                "height": { "type": "integer", "value": 220 },
                "title": { "type": "string", "value": "Metrics" },
                "block": { "type": "table" },
            }),
            parent: Some("cv1".into()),
            before: None,
            label: None,
        },
        NewBlock {
            block: json!({ "id": "col1", "type": "column", "name": "Name", "columnType": "string" }),
            parent: Some("co-table".into()),
            before: None,
            label: None,
        },
        NewBlock {
            block: json!({
                "id": "row1",
                "type": "row",
                "col1": { "type": "string", "value": "Alpha" }
            }),
            parent: Some("co-table".into()),
            before: None,
            label: None,
        },
    ])
    .unwrap();

    // Verify all canvas fields live in `map:fields`, NOT `map:blocks`.
    {
        let txn = doc.doc.transact();
        for id in ["co-check", "co-table"] {
            let Some(yrs::Out::Any(Any::Map(record))) = doc.page_blocks.get(&txn, id) else {
                panic!("missing record for {id}");
            };
            for field in CANVAS_OBJECT_FIELDS {
                assert!(
                    !record.contains_key(*field),
                    "{id} leaked {field} into map:blocks"
                );
            }
            assert!(doc.fields.get(&txn, &field_key(id, "shape")).is_some());
            assert!(doc.fields.get(&txn, &field_key(id, "block")).is_some());
        }
    }

    // Whole reads return canvas fields and nested children remain intact.
    assert_eq!(inside_ids(&doc, "cv1"), vec!["co-check", "co-table"]);
    assert_eq!(inside_ids(&doc, "co-check"), vec!["e1"]);
    assert_eq!(inside_ids(&doc, "co-table"), vec!["col1", "row1"]);
    assert_eq!(
        field_of(&doc, "co-check", "block"),
        Some(json!({ "type": "checklist" }))
    );
    assert_eq!(
        field_of(&doc, "co-table", "title"),
        Some(json!({ "type": "string", "value": "Metrics" }))
    );

    // Peer-written copy in `map:blocks` is ignored in favor of `map:fields`.
    let rogue = peer_writes(
        &doc,
        PAGE_BLOCKS_ROOT,
        &[(
            "co-table",
            any(&json!({
                "id": "co-table",
                "type": "table",
                "x": { "type": "integer", "value": 9999 }
            })),
        )],
    );
    doc.apply_update(&rogue).unwrap();
    assert_eq!(
        field_of(&doc, "co-table", "x"),
        Some(json!({ "type": "integer", "value": 360 }))
    );

    // Retyping `co-check` to `text` drops all canvas fields in the same write.
    assert!(
        doc.patch_block("co-check", &json!({ "type": "text", "value": "plain" }))
            .unwrap()
    );
    {
        let txn = doc.doc.transact();
        for field in CANVAS_OBJECT_FIELDS {
            assert!(
                doc.fields
                    .get(&txn, &field_key("co-check", field))
                    .is_none(),
                "stale {field} left after retype"
            );
        }
    }
}

// FR-CANVAS-234, FR-CANVAS-236, FR-CANVAS-186, FR-CANVAS-203, FR-CANVAS-219:
// removing objects + arrows (or the whole canvas) removes all fields, nested
// checklist entries/labels, and table columns/rows in one atomic update.
#[test]
fn removing_canvas_and_object_trees_cleans_fields_and_descendants_atomically() {
    let mut doc = CrdtDocument::new();
    doc.set_page_blocks(&json!([{ "id": "cv1", "type": "canvas", "height": 420 }]))
        .unwrap();
    doc.add_blocks(&[
        NewBlock {
            block: canvas_shape("o1", "rectangle", 20, 40, "One"),
            parent: Some("cv1".into()),
            before: None,
            label: None,
        },
        NewBlock {
            block: json!({
                "id": "co-check",
                "type": "checklist",
                "shape": { "type": "string", "value": "block" },
                "x": { "type": "integer", "value": 240 },
                "y": { "type": "integer", "value": 40 },
                "width": { "type": "integer", "value": 240 },
                "height": { "type": "integer", "value": 160 },
                "block": { "type": "checklist" },
            }),
            parent: Some("cv1".into()),
            before: None,
            label: None,
        },
        NewBlock {
            block: entry("e1", "Task", false),
            parent: Some("co-check".into()),
            before: None,
            label: Some(BUY_MILK.into()),
        },
        NewBlock {
            block: json!({
                "id": "arr1",
                "type": "canvas_object",
                "shape": { "type": "string", "value": "arrow" },
                "start": "o1",
                "end": "co-check",
                "stroke": { "type": "string", "value": "ink" },
            }),
            parent: Some("cv1".into()),
            before: None,
            label: None,
        },
    ])
    .unwrap();

    doc.enable_update_recording();
    let before_updates = recorded(&doc);

    // Removing the checklist object together with its attached arrow cleans
    // the checklist, its entry + rich label, and the arrow in one update.
    let removed = doc
        .remove_block_trees(&["co-check".into(), "arr1".into()])
        .unwrap();
    assert_eq!(removed, 3);
    assert_eq!(recorded(&doc), before_updates + 1);
    assert_eq!(inside_ids(&doc, "cv1"), vec!["o1"]);
    assert_eq!(doc.label_rich_text("e1"), None);
    {
        let txn = doc.doc.transact();
        for prefix in ["co-check|", "e1|", "arr1|"] {
            assert!(
                !doc.fields.keys(&txn).any(|key| key.starts_with(prefix)),
                "orphaned fields for {prefix}"
            );
        }
    }

    // Removing the canvas cleans `cv1|height` and remaining object `o1`.
    let removed_canvas = doc.remove_block_trees(&["cv1".into()]).unwrap();
    assert_eq!(removed_canvas, 2);
    assert!(doc.get_page_blocks().unwrap().is_empty());
    assert!(doc.fields.keys(&doc.doc.transact()).next().is_none());
}

// FR-CANVAS-234, FR-COLLAB-086: moving one object on a 100-object canvas
// emits an update proportional to that object's fields, not the whole canvas.
#[test]
fn canvas_object_updates_stay_proportional_to_the_edited_object() {
    let mut doc = CrdtDocument::new();
    doc.set_page_blocks(&json!([{ "id": "cv1", "type": "canvas", "height": 600 }]))
        .unwrap();
    let objects: Vec<NewBlock> = (0..100)
        .map(|index| NewBlock {
            block: canvas_shape(
                &format!("obj-{index:03}"),
                "rectangle",
                index * 20,
                index * 10,
                &format!("Card {index}"),
            ),
            parent: Some("cv1".into()),
            before: None,
            label: None,
        })
        .collect();
    assert_eq!(doc.add_blocks(&objects).unwrap(), 100);
    let full_size = doc.encode_state().len();
    assert!(full_size > 4_000, "unexpectedly small state: {full_size}");

    doc.enable_update_recording();
    let _ = doc.take_recorded_update();
    doc.set_blocks_fields(&[(
        "obj-050".into(),
        BTreeMap::from([
            ("x".into(), json!({ "type": "integer", "value": 1234 })),
            ("y".into(), json!({ "type": "integer", "value": 567 })),
        ]),
    )])
    .unwrap();
    let move_delta = doc.take_recorded_update().unwrap();
    assert!(
        move_delta.len() < 256,
        "single-object move delta too large: {} bytes (full state {full_size})",
        move_delta.len()
    );
}

// FR-COLLAB-086, FR-COLLAB-082: patching a `canvas_object` carrying a `label`
// field to `entry` removes `<id>|label` from `map:fields` whether or not the
// patch supplies a new `label`, writing the label solely into `text:labels`.
#[test]
fn patch_block_retyping_canvas_object_with_label_to_entry_drops_map_label_field() {
    let mut doc = CrdtDocument::new();
    doc.set_page_blocks(&json!([{ "id": "cv1", "type": "canvas" }]))
        .unwrap();
    doc.add_blocks(&[
        NewBlock {
            block: json!({
                "id": "o1",
                "type": "canvas_object",
                "label": "legacy-label",
                "x": { "type": "integer", "value": 10 },
            }),
            parent: Some("cv1".into()),
            before: None,
            label: None,
        },
        NewBlock {
            block: json!({
                "id": "o2",
                "type": "canvas_object",
                "label": "legacy-label-2",
                "x": { "type": "integer", "value": 20 },
            }),
            parent: Some("cv1".into()),
            before: None,
            label: None,
        },
    ])
    .unwrap();

    // Case 1: retype without `label` in patch.
    assert!(doc.patch_block("o1", &json!({ "type": "entry" })).unwrap());
    // Case 2: retype with `label` in patch.
    assert!(
        doc.patch_block("o2", &json!({ "type": "entry", "label": "Task" }))
            .unwrap()
    );

    {
        let txn = doc.doc.transact();
        for key in ["o1|label", "o1|x", "o2|label", "o2|x"] {
            assert!(
                doc.fields.get(&txn, key).is_none(),
                "stale field {key} remained in map:fields"
            );
        }
    }
    assert_eq!(
        doc.label_rich_text("o1").as_deref(),
        Some("<rich-text v=\"1\"/>")
    );
    assert_eq!(
        doc.label_rich_text("o2").as_deref(),
        Some("<rich-text v=\"1\"><p>Task</p></rich-text>")
    );
}

// FR-COLLAB-085, FR-COLLAB-087: retyping a canvas-hosted `checklist` <-> `table`
// <-> `canvas_object` preserves `CANVAS_OBJECT_FIELDS`, while retyping to
// `canvas` drops all 25 canvas-object fields (including old canvas-object
// `height`) unless explicitly replaced.
#[test]
fn retyping_canvas_hosted_containers_preserves_or_drops_canvas_fields() {
    let mut doc = CrdtDocument::new();
    doc.set_page_blocks(&json!([{ "id": "cv1", "type": "canvas" }]))
        .unwrap();
    doc.add_blocks(&[NewBlock {
        block: json!({
            "id": "c1",
            "type": "checklist",
            "shape": { "type": "string", "value": "block" },
            "x": { "type": "integer", "value": 40 },
            "height": { "type": "integer", "value": 180 },
            "block": { "type": "checklist" },
        }),
        parent: Some("cv1".into()),
        before: None,
        label: None,
    }])
    .unwrap();

    // checklist -> table keeps canvas fields.
    assert!(doc.patch_block("c1", &json!({ "type": "table" })).unwrap());
    assert_eq!(
        field_of(&doc, "c1", "x"),
        Some(json!({ "type": "integer", "value": 40 }))
    );
    assert_eq!(
        field_of(&doc, "c1", "height"),
        Some(json!({ "type": "integer", "value": 180 }))
    );

    // table -> canvas_object keeps canvas fields (FR-COLLAB-087).
    assert!(
        doc.patch_block("c1", &json!({ "type": "canvas_object" }))
            .unwrap()
    );
    assert_eq!(
        field_of(&doc, "c1", "x"),
        Some(json!({ "type": "integer", "value": 40 }))
    );

    // canvas_object -> table without re-supplying fields drops all old
    // `canvas_object` fields in `map:fields` (FR-COLLAB-086).
    assert!(doc.patch_block("c1", &json!({ "type": "table" })).unwrap());
    assert!(field_of(&doc, "c1", "x").is_none());
    assert!(field_of(&doc, "c1", "height").is_none());

    // Re-populate canvas fields on `table`, then retype `table -> canvas`:
    // all 25 canvas-object fields (including old canvas-object `height`) drop
    // unless replaced (FR-COLLAB-085, FR-COLLAB-087).
    doc.set_block_fields(
        "c1",
        &json!({
            "x": { "type": "integer", "value": 40 },
            "height": { "type": "integer", "value": 180 },
            "block": { "type": "table" },
        }),
    )
    .unwrap();
    assert!(doc.patch_block("c1", &json!({ "type": "canvas" })).unwrap());
    let txn = doc.doc.transact();
    for field in CANVAS_OBJECT_FIELDS {
        assert!(
            doc.fields.get(&txn, &field_key("c1", field)).is_none(),
            "stale {field} remained after retyping table -> canvas"
        );
    }
}

// FR-CANVAS-120, FR-CANVAS-140: two canvases on one page keep their child
// object blocks apart, and concurrent remove vs add/move/restyle/height resize
// converges cleanly across replicas.
#[test]
fn two_canvases_stay_isolated_and_concurrent_remove_converges() {
    let (mut left, mut right) = synced_pair(&json!([
        { "id": "cv1", "type": "canvas", "height": 420 },
        { "id": "cv2", "type": "canvas", "height": 480 },
    ]));
    left.add_blocks(&[
        NewBlock {
            block: canvas_shape("a1", "rectangle", 10, 20, "A1"),
            parent: Some("cv1".into()),
            before: None,
            label: None,
        },
        NewBlock {
            block: canvas_shape("a2", "rectangle", 100, 20, "A2"),
            parent: Some("cv1".into()),
            before: None,
            label: None,
        },
        NewBlock {
            block: canvas_shape("b1", "ellipse", 30, 40, "B1"),
            parent: Some("cv2".into()),
            before: None,
            label: None,
        },
    ])
    .unwrap();
    sync(&mut left, &mut right);

    // Left removes a1 from cv1 and resizes cv2; right adds a3 to cv1, edits a2,
    // and resizes cv1.
    assert_eq!(left.remove_block_trees(&["a1".into()]).unwrap(), 1);
    left.set_block_fields("cv2", &json!({ "height": 640 }))
        .unwrap();

    right
        .add_blocks(&[NewBlock {
            block: canvas_shape("a3", "diamond", 200, 20, "A3"),
            parent: Some("cv1".into()),
            before: None,
            label: None,
        }])
        .unwrap();
    right
        .set_block_fields(
            "a2",
            &json!({ "fill": { "type": "string", "value": "green" } }),
        )
        .unwrap();
    right
        .set_block_fields("cv1", &json!({ "height": 520 }))
        .unwrap();

    sync(&mut left, &mut right);

    for replica in [&left, &right] {
        assert_eq!(inside_ids(replica, "cv1"), vec!["a2", "a3"]);
        assert_eq!(inside_ids(replica, "cv2"), vec!["b1"]);
        assert_eq!(replica.block("cv1").unwrap().unwrap()["height"], json!(520));
        assert_eq!(replica.block("cv2").unwrap().unwrap()["height"], json!(640));
        assert_eq!(
            field_of(replica, "a2", "fill"),
            Some(json!({ "type": "string", "value": "green" }))
        );
        assert!(replica.block("a1").unwrap().is_none());
    }
}

// FR-CANVAS-181, FR-CANVAS-182, FR-CANVAS-234: automations targeting a
// canvas-hosted `table` or `checklist` trigger and write cleanly while
// preserving the container block's `parent` and canvas fields in `map:fields`.
#[test]
fn canvas_hosted_checklist_runs_automations_preserving_parent_and_canvas_fields() {
    const PAGE: &str = "0190a000-0000-7000-8000-00000000a501";
    const CANVAS: &str = "0190a000-0000-7000-8000-00000000a502";
    const TABLE: &str = "0190a000-0000-7000-8000-00000000a503";
    const COL: &str = "0190a000-0000-7000-8000-00000000a504";
    const ROW: &str = "0190a000-0000-7000-8000-00000000a505";
    const CHECKLIST: &str = "0190a000-0000-7000-8000-00000000a506";
    const ENTRY: &str = "0190a000-0000-7000-8000-00000000a507";

    let mut doc = CrdtDocument::new();
    doc.set_page_id(PAGE);
    doc.declare_page(PAGE).unwrap();
    doc.set_page_blocks(&json!([{ "id": CANVAS, "type": "canvas" }]))
        .unwrap();
    doc.create_property(PAGE, "Hits", &json!({ "type": "integer", "value": 0 }), 1)
        .unwrap();
    let hits_id = doc
        .properties_by_id()
        .unwrap()
        .into_iter()
        .find(|p| p.name == "Hits")
        .unwrap()
        .id;

    doc.add_blocks(&[
        NewBlock {
            block: json!({
                "id": TABLE,
                "type": "table",
                "shape": { "type": "string", "value": "block" },
                "x": { "type": "integer", "value": 90 },
                "block": { "type": "table" },
            }),
            parent: Some(CANVAS.into()),
            before: None,
            label: None,
        },
        NewBlock {
            block: json!({ "id": COL, "type": "column", "name": "Status", "columnType": "string" }),
            parent: Some(TABLE.into()),
            before: None,
            label: None,
        },
        NewBlock {
            block: json!({
                "id": ROW,
                "type": "row",
                COL: { "type": "string", "value": "Open" },
            }),
            parent: Some(TABLE.into()),
            before: None,
            label: None,
        },
        NewBlock {
            block: json!({
                "id": CHECKLIST,
                "type": "checklist",
                "shape": { "type": "string", "value": "block" },
                "x": { "type": "integer", "value": 420 },
                "block": { "type": "checklist" },
            }),
            parent: Some(CANVAS.into()),
            before: None,
            label: None,
        },
        NewBlock {
            block: entry(ENTRY, "Ship", false),
            parent: Some(CHECKLIST.into()),
            before: None,
            label: None,
        },
    ])
    .unwrap();

    let auto = json!({
        "name": "Watch canvas table",
        "rules": [{
            "on": format!(
                "<expression v=\"1\"><value block=\"{TABLE}\" doc=\"{PAGE}\"/>.<column id=\"{COL}\"/>.changed</expression>"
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

    doc.set_block_fields(ROW, &json!({ COL: { "type": "string", "value": "Done" } }))
        .unwrap();
    assert_eq!(doc.run_triggered_automations(1_000).len(), 1);
    assert_eq!(
        doc.get_properties().unwrap()["Hits"],
        json!({ "type": "integer", "value": 1 })
    );

    // Canvas-hosted checklist is also visible to `read_entries_view`.
    let view = doc.read_entries_view();
    assert_eq!(view.get(CHECKLIST).map(Vec::len), Some(1));

    // Parent and canvas fields on both canvas-hosted containers stay intact.
    let table = doc.block(TABLE).unwrap().unwrap();
    assert_eq!(table["parent"], json!(CANVAS));
    assert_eq!(table["x"], json!({ "type": "integer", "value": 90 }));
    assert_eq!(table["block"], json!({ "type": "table" }));

    let checklist = doc.block(CHECKLIST).unwrap().unwrap();
    assert_eq!(checklist["parent"], json!(CANVAS));
    assert_eq!(checklist["x"], json!({ "type": "integer", "value": 420 }));
    assert_eq!(checklist["block"], json!({ "type": "checklist" }));
}
