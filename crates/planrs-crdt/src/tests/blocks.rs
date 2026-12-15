use super::*;
#[cfg(feature = "server")]
use planrs_automation::plugins::PluginAnswers;
fn all_shown_ids(document: &CrdtDocument) -> Vec<String> {
    let txn = document.doc.transact();
    document
        .shown_blocks(&txn)
        .blocks
        .iter()
        .map(|(_, block)| block["id"].as_str().unwrap().to_owned())
        .collect()
}

fn shown_ids(document: &CrdtDocument) -> Vec<String> {
    document
        .get_page_blocks()
        .unwrap()
        .iter()
        .map(|block| block["id"].as_str().unwrap().to_owned())
        .collect()
}
#[test]
fn blocks_written_by_id_merge() {
    let block = |id: &str, name: &str| json!({ "id": id, "type": "folder", "name": name });
    let (mut left, mut right) = synced_pair(&json!([block("a", "A"), block("b", "B")]));
    left.set_block(&block("c", "C"), Some("b")).unwrap();
    left.set_block(&block("a", "Renamed"), None).unwrap();
    right.set_block(&block("d", "D"), None).unwrap();
    assert!(right.move_block("a", None).unwrap());
    sync(&mut left, &mut right);
    assert_eq!(shown_ids(&left), shown_ids(&right));
    let mut ids = shown_ids(&left);
    ids.sort();
    assert_eq!(ids, ["a", "b", "c", "d"]);
    let renamed = left.get_page_blocks().unwrap();
    let a = renamed.iter().find(|block| block["id"] == "a").unwrap();
    assert_eq!(a["name"], json!("Renamed"));
    let place = |id: &str| shown_ids(&left).iter().position(|other| other == id);
    assert!(place("a") > place("b"));
    let vector = left.state_vector();
    left.set_block(&block("b", "B"), Some("a")).unwrap();
    let last = shown_ids(&left).pop().unwrap();
    assert!(left.move_block(&last, None).unwrap());
    let ids = shown_ids(&left);
    assert!(left.move_block(&ids[0], Some(&ids[1])).unwrap());
    assert_eq!(left.state_vector(), vector);
    assert!(left.remove_block("b").unwrap());
    right.set_block(&block("b", "Changed"), None).unwrap();
    sync(&mut left, &mut right);
    assert!(!shown_ids(&left).contains(&"b".to_owned()));
    assert_eq!(shown_ids(&left), shown_ids(&right));
    assert!(!left.remove_block("missing").unwrap());
    assert!(!left.move_block("b", None).unwrap());
    assert!(!left.move_block("b", Some("b")).unwrap());
    let first = shown_ids(&left)[0].clone();
    assert!(left.move_block(&first, Some("b")).unwrap());
    assert_eq!(shown_ids(&left).last(), Some(&first));
    let (mut here, mut there) = synced_pair(&json!([block("x", "X"), block("y", "Y")]));
    assert!(here.remove_block("x").unwrap());
    there.set_block(&block("x", "Kept"), None).unwrap();
    assert!(there.move_block("x", None).unwrap());
    sync(&mut here, &mut there);
    assert_eq!(shown_ids(&here), shown_ids(&there));
    assert_eq!(shown_ids(&here), ["y", "x"]);
    left.set_block(&block("b", "Again"), Some("a")).unwrap();
    let place = |id: &str| shown_ids(&left).iter().position(|other| other == id);
    assert!(place("b") < place("a"));
}
#[test]
fn a_block_lies_inside_another_and_loops_are_opened() {
    let block = |id: &str| json!({ "id": id, "type": "folder", "name": id });
    let (mut left, mut right) = synced_pair(&json!([block("a"), block("b"), block("c")]));
    let parents = |document: &CrdtDocument| document.snapshot().unwrap().parents;
    left.set_block_parent("c", Some("a")).unwrap();
    right
        .set_block(&json!({ "id": "c", "type": "folder", "name": "C" }), None)
        .unwrap();
    sync(&mut left, &mut right);
    assert_eq!(parents(&left), BTreeMap::from([("c".into(), "a".into())]));
    assert_eq!(left.snapshot().unwrap(), right.snapshot().unwrap());
    assert_eq!(left.block("c").unwrap().unwrap()["name"], json!("C"));
    left.set_block_parent("a", Some("b")).unwrap();
    right.set_block_parent("b", Some("a")).unwrap();
    sync(&mut left, &mut right);
    assert_eq!(parents(&left), parents(&right));
    assert_eq!(
        parents(&left),
        BTreeMap::from([("b".into(), "a".into()), ("c".into(), "a".into())])
    );
    left.enable_update_recording();
    left.add_block(&block("d"), Some("c"), Some("a")).unwrap();
    let added = left.take_recorded_update().unwrap();
    right.apply_update(&added).unwrap();
    assert_eq!(parents(&right).get("d"), Some(&"a".to_owned()));
    assert_eq!(all_shown_ids(&right), ["a", "b", "d", "c"]);
    assert_eq!(
        left.remove_blocks(&["d".into(), "missing".into()]).unwrap(),
        1
    );
    assert_eq!(all_shown_ids(&left), ["a", "b", "c"]);
    sync(&mut left, &mut right);
    let (mut ring, _) = synced_pair(&json!([
        block("p"),
        block("q"),
        block("r"),
        block("s"),
        block("t"),
    ]));
    for (id, parent) in [("p", "r"), ("q", "p"), ("r", "q"), ("s", "q"), ("t", "s")] {
        ring.set_block_parent(id, Some(parent)).unwrap();
    }
    assert_eq!(
        parents(&ring),
        BTreeMap::from([
            ("q".into(), "p".into()),
            ("r".into(), "q".into()),
            ("s".into(), "q".into()),
            ("t".into(), "s".into()),
        ])
    );
    assert!(left.set_block_parent("a", Some("a")).is_err());
    left.remove_block("a").unwrap();
    assert!(parents(&left).is_empty());
    assert_eq!(all_shown_ids(&left), ["b", "c"]);
    left.set_block_parent("c", None).unwrap();
    let vector = left.state_vector();
    left.set_block_parent("c", None).unwrap();
    assert_eq!(left.state_vector(), vector);
}
#[test]
fn blocks_are_added_moved_and_removed_as_trees() {
    let block = |id: &str| json!({ "id": id, "type": "folder", "name": id });
    let new = |id: &str, parent: Option<&str>, before: Option<&str>| NewBlock {
        block: block(id),
        parent: parent.map(str::to_owned),
        before: before.map(str::to_owned),
        label: None,
    };
    let ids = |ids: &[&str]| ids.iter().map(ToString::to_string).collect::<Vec<_>>();
    let parents = |document: &CrdtDocument| document.snapshot().unwrap().parents;
    let mut document = CrdtDocument::new();
    document.enable_update_recording();
    let added = document
        .add_blocks(&[
            new("root", None, None),
            new("a", Some("root"), None),
            new("b", Some("root"), None),
            new("a1", Some("a"), None),
            new("lost", Some("nowhere"), None),
        ])
        .unwrap();
    assert_eq!(added, 4);
    let seeded = document.take_recorded_update().unwrap();
    let mut peer = CrdtDocument::new();
    peer.apply_update(&seeded).unwrap();
    assert_eq!(all_shown_ids(&peer), ["root", "a", "b", "a1"]);
    assert_eq!(parents(&peer).get("a1"), Some(&"a".to_owned()));
    assert_eq!(
        document
            .move_blocks(&ids(&["a1", "b"]), None, Some("root"))
            .unwrap(),
        2
    );
    let moved = document.take_recorded_update().unwrap();
    peer.apply_update(&moved).unwrap();
    assert_eq!(all_shown_ids(&peer), ["a1", "b", "root", "a"]);
    assert_eq!(
        parents(&peer),
        BTreeMap::from([("a".into(), "root".into())])
    );
    let vector = document.state_vector();
    document
        .move_blocks(&ids(&["a1", "b"]), None, Some("root"))
        .unwrap();
    assert_eq!(document.state_vector(), vector);
    assert_eq!(
        document
            .move_blocks(&ids(&["root"]), Some("a"), None)
            .unwrap(),
        0
    );
    assert_eq!(
        document.move_blocks(&ids(&["a"]), Some("a"), None).unwrap(),
        0
    );
    assert_eq!(
        document
            .move_blocks(&ids(&["a"]), Some("gone"), None)
            .unwrap(),
        0
    );
    assert_eq!(
        document
            .move_blocks(&ids(&["gone"]), Some("a"), None)
            .unwrap(),
        0
    );
    assert_eq!(document.state_vector(), vector);
    assert_eq!(
        document
            .move_blocks(&ids(&["root", "b"]), Some("a"), None)
            .unwrap(),
        1
    );
    assert_eq!(parents(&document).get("b"), Some(&"a".to_owned()));
    assert!(
        document
            .patch_block("a", &json!({ "name": "A", "icon": "x", "id": "other" }))
            .unwrap()
    );
    assert!(!document.patch_block("a", &json!({ "name": "A" })).unwrap());
    assert!(document.patch_block("a", &json!({ "icon": null })).unwrap());
    assert_eq!(
        document.block("a").unwrap(),
        Some(json!({ "id": "a", "type": "folder", "name": "A", "parent": "root" }))
    );
    assert!(
        !document
            .patch_block("gone", &json!({ "name": "x" }))
            .unwrap()
    );
    assert!(document.patch_block("a", &json!("name")).is_err());
    document.take_recorded_update().unwrap();
    assert_eq!(document.remove_block_trees(&ids(&["root"])).unwrap(), 3);
    let removed = document.take_recorded_update().unwrap();
    assert_eq!(all_shown_ids(&document), ["a1"]);
    assert!(parents(&document).is_empty());
    let mut peer = CrdtDocument::restore(&document.encode_state(), &[]).unwrap();
    peer.apply_update(&removed).unwrap();
    assert_eq!(all_shown_ids(&peer), ["a1"]);
}
fn first_canvas_entry(object: &str, entry_block: Value) -> Vec<NewBlock> {
    vec![
        NewBlock {
            block: json!({ "id": object, "type": "checklist" }),
            parent: Some("canvas".into()),
            before: None,
            label: None,
        },
        NewBlock {
            block: entry_block,
            parent: Some(object.into()),
            before: None,
            label: None,
        },
    ]
}
#[test]
fn a_canvas_checklist_holds_entries_and_is_no_page_block() {
    let (mut document, _) = synced_pair(&json!([
        { "id": "a", "type": "text", "value": "" },
        { "id": "canvas", "type": "canvas", "canvas": { "objects": [] } },
    ]));
    let added = document
        .add_blocks(&first_canvas_entry("object", entry("e1", "One", false)))
        .unwrap();
    assert_eq!(added, 2);
    assert_eq!(shown_ids(&document), ["a", "canvas"]);
    assert_eq!(inside_ids(&document, "canvas"), ["object"]);
    assert_eq!(inside_ids(&document, "object"), ["e1"]);
    let snapshot = document.snapshot().unwrap();
    assert_eq!(snapshot.inside["object"][0]["label"], "One");
    assert!(snapshot.blocks.iter().all(|block| block["id"] != "object"));
    document
        .set_page_blocks(&json!([{ "id": "a", "type": "text", "value": "" }]))
        .unwrap();
    assert_eq!(all_shown_ids(&document), ["a"]);
    assert!(document.snapshot().unwrap().parents.is_empty());
}
#[test]
fn two_first_entries_of_a_canvas_checklist_show_one_checklist() {
    let (mut left, mut right) = synced_pair(&json!([
        { "id": "canvas", "type": "canvas", "canvas": { "objects": [] } },
    ]));
    left.add_blocks(&first_canvas_entry("object", entry("e1", "One", false)))
        .unwrap();
    right
        .add_blocks(&first_canvas_entry("object", entry("e2", "Two", true)))
        .unwrap();
    sync(&mut left, &mut right);
    for document in [&left, &right] {
        assert_eq!(shown_ids(document), ["canvas"]);
        assert_eq!(inside_ids(document, "canvas"), ["object"]);
        let mut entries = inside_ids(document, "object");
        entries.sort();
        assert_eq!(entries, ["e1", "e2"]);
    }
    assert_eq!(inside_ids(&left, "object"), inside_ids(&right, "object"));
}
fn canvas_checklist_pair() -> (CrdtDocument, CrdtDocument) {
    let (mut left, _) = synced_pair(&json!([
        { "id": "canvas", "type": "canvas", "canvas": { "objects": [] } },
    ]));
    left.add_blocks(&first_canvas_entry("object", entry("e1", "One", false)))
        .unwrap();
    let right = CrdtDocument::restore(&left.encode_state(), &[]).unwrap();
    (left, right)
}
#[test]
fn an_entry_added_to_a_removed_canvas_checklist_surfaces_until_undo() {
    let (mut left, mut right) = canvas_checklist_pair();
    let removed = left.blocks_inside("object").unwrap();
    left.remove_block_trees(&["object".into()]).unwrap();
    right
        .add_blocks(&[NewBlock {
            block: entry("e2", "Two", false),
            parent: Some("object".into()),
            before: None,
            label: None,
        }])
        .unwrap();
    sync(&mut left, &mut right);
    for document in [&left, &right] {
        assert_eq!(shown_ids(document), ["canvas", "e2"]);
        assert!(inside_ids(document, "canvas").is_empty());
    }
    let mut back = first_canvas_entry("object", entry("e1", "One", false));
    back[1].block = removed[0].clone();
    left.add_blocks(&back).unwrap();
    sync(&mut left, &mut right);
    for document in [&left, &right] {
        assert_eq!(shown_ids(document), ["canvas"]);
        let mut entries = inside_ids(document, "object");
        entries.sort();
        assert_eq!(entries, ["e1", "e2"]);
    }
}
#[test]
fn a_first_entry_into_a_removed_canvas_surfaces_as_a_page_checklist() {
    let (mut left, mut right) = synced_pair(&json!([
        { "id": "a", "type": "text", "value": "" },
        { "id": "canvas", "type": "canvas", "canvas": { "objects": [] } },
    ]));
    left.set_page_blocks(&json!([{ "id": "a", "type": "text", "value": "" }]))
        .unwrap();
    right
        .add_blocks(&first_canvas_entry("object", entry("e1", "One", false)))
        .unwrap();
    sync(&mut left, &mut right);
    assert_eq!(shown_ids(&left), shown_ids(&right));
    for document in [&left, &right] {
        let mut top = shown_ids(document);
        top.sort();
        assert_eq!(top, ["a", "object"]);
        assert_eq!(
            document.block("object").unwrap().unwrap()["type"],
            "checklist"
        );
        assert_eq!(inside_ids(document, "object"), ["e1"]);
    }
}
#[test]
fn a_checklist_made_while_its_object_is_removed_stays_unlisted_in_the_canvas() {
    let (mut left, mut right) = synced_pair(&json!([
        { "id": "canvas", "type": "canvas", "canvas": { "objects": [] } },
    ]));
    assert_eq!(left.remove_block_trees(&[]).unwrap(), 0);
    right
        .add_blocks(&first_canvas_entry("object", entry("e1", "One", false)))
        .unwrap();
    sync(&mut left, &mut right);
    for document in [&left, &right] {
        assert_eq!(shown_ids(document), ["canvas"]);
        assert_eq!(inside_ids(document, "canvas"), ["object"]);
        assert_eq!(inside_ids(document, "object"), ["e1"]);
        let view = document.read_entries_view();
        assert_eq!(
            view.get("object").map(|entries| entries[0].id.as_str()),
            Some("e1")
        );
    }
}
#[test]
fn fields_of_one_block_are_written_one_by_one_and_merge() {
    let (mut left, mut right) = checklist_pair(&[entry("e1", "One", false)]);
    {
        let txn = left.doc.transact();
        let Some(yrs::Out::Any(Any::Map(stored))) = left.page_blocks.get(&txn, "e1") else {
            panic!("the entry is stored as a plain object");
        };
        let mut names: Vec<&String> = stored.keys().collect();
        names.sort();
        assert_eq!(names, ["id", "type"]);
        assert_eq!(left.fields.len(&txn), 2);
    }
    assert!(
        left.set_block_fields("e1", &json!({ "checked": true }))
            .unwrap()
    );
    assert!(
        right
            .set_block_fields("e1", &json!({ "label": "<p>Renamed</p>" }))
            .unwrap()
    );
    sync(&mut left, &mut right);
    let merged = json!({
        "id": "e1", "type": "entry", "checked": true,
        "label": "<p>Renamed</p>", "indent": 0, "parent": "list",
    });
    assert_eq!(left.block("e1").unwrap(), Some(merged.clone()));
    assert_eq!(right.block("e1").unwrap(), Some(merged));
    left.set_block(
        &json!({ "id": "e1", "type": "entry", "note": "kept" }),
        None,
    )
    .unwrap();
    right
        .set_block_fields("e1", &json!({ "indent": 2 }))
        .unwrap();
    sync(&mut left, &mut right);
    let block = left.block("e1").unwrap().unwrap();
    assert_eq!(
        (block["note"].clone(), block["indent"].clone()),
        (json!("kept"), json!(2))
    );
    assert_eq!(block["checked"], json!(true));
    assert_eq!(left.snapshot().unwrap(), right.snapshot().unwrap());
    left.add_block(&entry("e2", "Two", false), None, Some("list"))
        .unwrap();
    right
        .add_block(&entry("e3", "Three", true), None, Some("list"))
        .unwrap();
    sync(&mut left, &mut right);
    assert_eq!(inside_ids(&left, "list"), inside_ids(&right, "list"));
    let mut ids = inside_ids(&left, "list");
    ids.sort();
    assert_eq!(ids, ["e1", "e2", "e3"]);
    assert!(
        left.patch_block(
            "e2",
            &json!({ "checked": true, "parent": "a", "note": "x" })
        )
        .unwrap()
    );
    let e2 = left.block("e2").unwrap().unwrap();
    assert_eq!(
        (
            e2["checked"].clone(),
            e2["parent"].clone(),
            e2["note"].clone()
        ),
        (json!(true), json!("list"), json!("x"))
    );
    let vector = left.state_vector();
    assert!(
        left.set_block_fields("e2", &json!({ "checked": true, "label": "Two" }))
            .unwrap()
    );
    assert!(!left.patch_block("e2", &json!({ "checked": true })).unwrap());
    assert_eq!(left.state_vector(), vector);
    left.set_block_fields("e2", &json!({ "indent": null }))
        .unwrap();
    assert!(left.fields.get(&left.doc.transact(), "e2|indent").is_none());
    assert_eq!(left.block("e2").unwrap().unwrap()["indent"], json!(0));
    let vector = left.state_vector();
    assert!(
        !left
            .set_block_fields("missing", &json!({ "checked": true }))
            .unwrap()
    );
    assert!(left.set_block_fields("e2", &json!(["checked"])).is_err());
    assert!(left.set_block_fields("e2", &json!({ "": true })).is_err());
    assert!(
        left.add_block(&entry("x|y", "bad", false), None, Some("list"))
            .is_err()
    );
    assert_eq!(left.state_vector(), vector);
}
#[test]
fn a_block_removed_while_another_changes_its_fields_stays_removed() {
    let (mut left, mut right) =
        checklist_pair(&[entry("e1", "One", false), entry("e2", "Two", false)]);
    assert_eq!(left.remove_block_trees(&["e1".into()]).unwrap(), 1);
    right
        .set_block_fields("e1", &json!({ "checked": true }))
        .unwrap();
    right
        .set_block_fields("e2", &json!({ "label": "Kept" }))
        .unwrap();
    sync(&mut left, &mut right);
    for document in [&left, &right] {
        assert_eq!(document.block("e1").unwrap(), None);
        assert_eq!(inside_ids(document, "list"), ["e2"]);
        assert_eq!(document.block("e2").unwrap().unwrap()["label"], "Kept");
        assert!(
            !document
                .snapshot()
                .unwrap()
                .blocks
                .iter()
                .any(|block| block["id"] == "e1")
        );
    }
    assert_eq!(left.snapshot().unwrap(), right.snapshot().unwrap());
    let txn = left.doc.transact();
    assert!(left.fields.get(&txn, "e1|checked").is_some());
}
#[test]
fn the_page_blocks_are_the_blocks_at_the_top() {
    let (mut document, _) = checklist_pair(&[entry("e1", "One", true), entry("e2", "Two", false)]);
    assert_eq!(shown_ids(&document), ["a", "list", "b"]);
    let snapshot = document.snapshot().unwrap();
    assert_eq!(
        snapshot
            .blocks
            .iter()
            .map(|block| block["id"].clone())
            .collect::<Vec<_>>(),
        [json!("a"), json!("list"), json!("b")]
    );
    assert_eq!(
        snapshot.inside,
        BTreeMap::from([(
            "list".to_owned(),
            vec![
                json!({ "id": "e1", "type": "entry", "checked": true, "label": "One", "indent": 0, "parent": "list" }),
                json!({ "id": "e2", "type": "entry", "checked": false, "label": "Two", "indent": 0, "parent": "list" }),
            ]
        )])
    );
    assert_eq!(
        document.blocks_inside("list").unwrap(),
        snapshot.inside["list"]
    );
    assert!(document.blocks_inside("a").unwrap().is_empty());
    assert_eq!(
        document.block("list").unwrap(),
        Some(json!({ "id": "list", "type": "checklist" }))
    );
    document
        .insert_page_block(2, &json!({ "id": "c", "type": "text", "value": "" }))
        .unwrap();
    assert_eq!(shown_ids(&document), ["a", "list", "c", "b"]);
    document.move_page_block(0, 3).unwrap();
    assert_eq!(shown_ids(&document), ["list", "c", "b", "a"]);
    assert!(document.remove_page_block(4).is_err());
    assert_eq!(inside_ids(&document, "list"), ["e1", "e2"]);
    document.move_block("e2", Some("e1")).unwrap();
    assert_eq!(inside_ids(&document, "list"), ["e2", "e1"]);
    document
        .set_page_blocks(&json!([
            { "id": "b", "type": "text", "value": "" },
            { "id": "list", "type": "checklist" },
        ]))
        .unwrap();
    assert_eq!(shown_ids(&document), ["b", "list"]);
    assert_eq!(inside_ids(&document, "list"), ["e2", "e1"]);
    assert_eq!(document.block("e1").unwrap().unwrap()["checked"], true);
    let vector = document.state_vector();
    document
        .set_page_blocks(&json!([
            { "id": "b", "type": "text", "value": "" },
            { "id": "list", "type": "checklist" },
        ]))
        .unwrap();
    assert_eq!(document.state_vector(), vector);
    document
        .set_page_blocks(&json!([{ "id": "b", "type": "text", "value": "" }]))
        .unwrap();
    assert_eq!(all_shown_ids(&document), ["b"]);
    let txn = document.doc.transact();
    assert_eq!(document.fields.len(&txn), 0);
    assert_eq!(document.block_parents.len(&txn), 0);
    assert_eq!(document.page_blocks.len(&txn), 1);
}
#[test]
fn removing_a_block_removes_what_lies_inside_it_with_their_fields() {
    let (mut document, mut peer) =
        checklist_pair(&[entry("e1", "One", true), entry("e2", "Two", false)]);
    document.enable_update_recording();
    assert_eq!(document.remove_block_trees(&["list".into()]).unwrap(), 3);
    let removed = document.take_recorded_update().unwrap();
    peer.apply_update(&removed).unwrap();
    for copy in [&document, &peer] {
        assert_eq!(all_shown_ids(copy), ["a", "b"]);
        let txn = copy.doc.transact();
        assert_eq!(copy.fields.len(&txn), 0);
        assert_eq!(copy.block_parents.len(&txn), 0);
        assert_eq!(copy.page_blocks.len(&txn), 2);
    }
    let (mut by_place, _) = checklist_pair(&[entry("e1", "One", true)]);
    by_place.remove_page_block(1).unwrap();
    assert_eq!(all_shown_ids(&by_place), ["a", "b"]);
    assert_eq!(by_place.fields.len(&by_place.doc.transact()), 0);
    let (mut replaced, _) = checklist_pair(&[entry("e1", "One", true)]);
    assert!(replaced.move_block("e1", Some("a")).unwrap());
    replaced
        .set_page_block(1, &json!({ "id": "c", "type": "text", "value": "" }))
        .unwrap();
    assert_eq!(all_shown_ids(&replaced), ["a", "c", "b"]);
    assert_eq!(replaced.fields.len(&replaced.doc.transact()), 0);
    let (mut single, _) = checklist_pair(&[entry("e1", "One", true)]);
    assert!(single.remove_block("e1").unwrap());
    assert_eq!(single.fields.len(&single.doc.transact()), 0);
    assert!(single.remove_block("list").unwrap());
    assert_eq!(shown_ids(&single), ["a", "b"]);
}
#[cfg(feature = "server")]
#[test]
fn the_server_accepts_fields_within_their_limits() {
    let (document, _) = checklist_pair(&[entry("e1", "One", false)]);
    let state = document.encode_state();
    let written = |root: &str, entries: &[(String, Any)]| {
        let (peer, _) = raw_peer(&document);
        let before = peer.transact().state_vector();
        {
            let mut txn = peer.transact_mut();
            let map = txn.get_or_insert_map(root);
            for (key, value) in entries {
                map.insert(&mut txn, key.as_str(), value.clone());
            }
        }
        peer.transact().encode_state_as_update_v1(&before)
    };
    let field = |key: &str, value: Any| vec![(key.to_owned(), value)];
    let text = |bytes: usize| Any::String("x".repeat(bytes).into());
    let accepted = [
        field("e1|label", Any::String("<p>Two</p>".into())),
        field("e1|checked", Any::Bool(true)),
        field("e1|label", text(MAX_FIELD_BYTES)),
        field("e1|checked", Any::String("yes".into())),
        field("e1|indent", Any::String("deep".into())),
        field("e1|label", json_to_any(&json!({ "html": [1, 2] })).unwrap()),
        field("gone|checked", Any::Bool(true)),
        (0..MAX_BLOCK_FIELDS - 3)
            .map(|index| (format!("e1|f{index}"), Any::Bool(true)))
            .collect(),
    ];
    for update in &accepted {
        let mut server = CrdtDocument::restore(&state, &[]).unwrap();
        let update = written(FIELDS_ROOT, update);
        assert!(apply_delta(&mut server, &update).unwrap().is_some());
    }
    let refused = [
        (FIELDS_ROOT, field("label", Any::String("no block".into()))),
        (FIELDS_ROOT, field("|label", Any::String("no block".into()))),
        (FIELDS_ROOT, field("e1|", Any::String("no name".into()))),
        (FIELDS_ROOT, field("e1|label", text(MAX_FIELD_BYTES + 1))),
        (
            FIELDS_ROOT,
            field("e1|indent", Any::Number(Number::Int(9_007_199_254_740_993))),
        ),
        (
            FIELDS_ROOT,
            (0..=MAX_BLOCK_FIELDS - 2)
                .map(|index| (format!("e1|f{index}"), Any::Bool(true)))
                .collect(),
        ),
        (
            PAGE_BLOCKS_ROOT,
            field(
                "x|y",
                json_to_any(&json!({ "id": "x|y", "type": "text" })).unwrap(),
            ),
        ),
    ];
    for (root, entries) in &refused {
        let update = written(root, entries);
        let mut server = CrdtDocument::restore(&state, &[]).unwrap();
        assert!(
            matches!(
                apply_delta(&mut server, &update),
                Err(CrdtError::InvalidSnapshot(_))
            ),
            "{root} {:?}",
            entries.first().map(|(key, _)| key)
        );
        let mut device = CrdtDocument::restore(&state, &[]).unwrap();
        assert!(device.apply_update(&update).is_err());
        assert_eq!(device.snapshot().unwrap(), document.snapshot().unwrap());
        assert_eq!(device.fields.len(&device.doc.transact()), 2);
    }
}
#[test]
fn ids_move_in_a_list_one_at_a_time() {
    let mut left = CrdtDocument::new();
    for id in ["a", "b", "c"] {
        left.move_in_list("page-order", id, None).unwrap();
    }
    let mut right = CrdtDocument::restore(&left.encode_state(), &[]).unwrap();
    assert_eq!(left.list_ids("page-order").unwrap(), ["a", "b", "c"]);

    left.move_in_list("page-order", "c", Some("a")).unwrap();
    right.move_in_list("page-order", "d", Some("b")).unwrap();
    assert!(right.remove_from_list("page-order", "a").unwrap());
    sync(&mut left, &mut right);
    assert_eq!(
        left.list_ids("page-order").unwrap(),
        right.list_ids("page-order").unwrap()
    );
    assert_eq!(left.list_ids("page-order").unwrap(), ["c", "d", "b"]);
    let vector = left.state_vector();
    left.move_in_list("page-order", "c", Some("d")).unwrap();
    left.move_in_list("page-order", "b", None).unwrap();
    assert_eq!(left.state_vector(), vector);
    assert!(!left.remove_from_list("page-order", "missing").unwrap());
    assert!(left.move_in_list("", "a", None).is_err());
    {
        let list = left.doc.get_or_insert_array("list:page-order");
        list.insert(&mut left.doc.transact_mut(), 0, 7_i64);
    }
    left.move_in_list("page-order", "b", Some("c")).unwrap();
    assert_eq!(left.list_ids("page-order").unwrap(), ["b", "c", "d"]);
    assert!(left.remove_from_list("page-order", "b").unwrap());
    left.move_in_list("page-order", "b", None).unwrap();
    assert_eq!(left.list_ids("page-order").unwrap(), ["c", "d", "b"]);
    {
        let list = left.doc.get_or_insert_array("list:page-order");
        assert_eq!(list.len(&left.doc.transact()), 4);
        list.remove(&mut left.doc.transact_mut(), 0);
    }
    left.move_in_list("page-order", "c", Some("b")).unwrap();
    left.move_in_list("page-order", "d", Some("b")).unwrap();
    left.move_in_list("page-order", "c", Some("d")).unwrap();
    assert_eq!(left.list_ids("page-order").unwrap(), ["c", "d", "b"]);
    let ids = |ids: &[&str]| ids.iter().map(ToString::to_string).collect::<Vec<_>>();
    left.place_in_list("page-order", &ids(&["b", "e", "c"]), Some("d"))
        .unwrap();
    assert_eq!(left.list_ids("page-order").unwrap(), ["b", "e", "c", "d"]);
    let vector = left.state_vector();
    left.place_in_list("page-order", &ids(&["b", "e", "c"]), Some("d"))
        .unwrap();
    left.place_in_list("page-order", &ids(&["d"]), Some("d"))
        .unwrap();
    assert_eq!(left.state_vector(), vector);
}
#[test]
fn a_block_written_under_a_listed_id_without_a_block_goes_where_asked() {
    let block = |id: &str| json!({ "id": id, "type": "text", "value": "" });
    let mut document = CrdtDocument::new();
    document
        .set_page_blocks(&json!([block("a"), block("b")]))
        .unwrap();
    document
        .page_block_order
        .push_back(&mut document.doc.transact_mut(), "x");
    let ids = |document: &CrdtDocument| {
        document
            .get_page_blocks()
            .unwrap()
            .iter()
            .map(|block| block["id"].as_str().unwrap().to_owned())
            .collect::<Vec<_>>()
    };
    assert_eq!(ids(&document), ["a", "b"]);

    document.insert_page_block(0, &block("x")).unwrap();
    assert_eq!(ids(&document), ["x", "a", "b"]);
    assert_eq!(
        document.stored_block_order(&document.doc.transact()),
        ["x", "a", "b"]
    );

    document
        .page_block_order
        .push_back(&mut document.doc.transact_mut(), "y");
    document.set_page_block(1, &block("y")).unwrap();
    assert_eq!(
        document.stored_block_order(&document.doc.transact()),
        ["x", "y", "b"]
    );
}

#[test]
fn page_blocks_keep_array_order_and_allow_an_empty_page() {
    let mut document = CrdtDocument::new();

    document.set_page_blocks(&Value::Array(Vec::new())).unwrap();
    assert!(document.get_page_blocks().unwrap().is_empty());

    document
        .set_page_blocks(&json!([
            { "id": "a", "type": "text", "value": "first" },
            { "id": "b", "type": "checklist" }
        ]))
        .unwrap();
    assert_eq!(document.get_page_blocks().unwrap().len(), 2);

    document.remove_page_block(1).unwrap();
    document
        .insert_page_block(1, &json!({ "id": "c", "type": "text", "value": "third" }))
        .unwrap();
    document
        .set_page_block(0, &json!({ "id": "a", "type": "text", "value": "edited" }))
        .unwrap();

    let blocks = document.get_page_blocks().unwrap();
    assert_eq!(blocks[0]["value"], json!("edited"));
    assert_eq!(blocks[1]["id"], json!("c"));
    assert!(matches!(
        document.remove_page_block(9),
        Err(CrdtError::InvalidSnapshot(_))
    ));
}
#[test]
fn a_block_two_people_changed_or_moved_at_once_is_shown_once() {
    let block = |id: &str, v: &str| json!({"id": id, "type": "text", "v": v});
    let ids = |document: &CrdtDocument| -> Vec<String> {
        document
            .get_page_blocks()
            .unwrap()
            .iter()
            .map(|block| block["id"].as_str().unwrap().to_owned())
            .collect()
    };
    let mut origin = CrdtDocument::new();
    origin
        .set_page_blocks(&json!([block("a", ""), block("b", ""), block("c", "")]))
        .unwrap();
    let state = origin.encode_state();
    let sync = |left: &mut CrdtDocument, right: &mut CrdtDocument| {
        let (left_state, right_state) = (left.encode_state(), right.encode_state());
        left.apply_update(&right_state).unwrap();
        right.apply_update(&left_state).unwrap();
    };
    let mut left = CrdtDocument::restore(&state, &[]).unwrap();
    let mut right = CrdtDocument::restore(&state, &[]).unwrap();
    left.set_page_block(1, &block("b", "left")).unwrap();
    right.set_page_block(1, &block("b", "right")).unwrap();
    sync(&mut left, &mut right);
    assert_eq!(
        left.get_page_blocks().unwrap(),
        right.get_page_blocks().unwrap()
    );
    assert_eq!(ids(&left), ["a", "b", "c"]);
    assert_eq!(left.page_block_order.len(&left.doc.transact()), 3);
    left.move_page_block(0, 1).unwrap();
    right.move_page_block(0, 2).unwrap();
    sync(&mut left, &mut right);
    assert_eq!(left.page_block_order.len(&left.doc.transact()), 4);
    assert_eq!(ids(&left), ids(&right));
    assert_eq!(ids(&left).iter().filter(|id| *id == "a").count(), 1);
    assert_eq!(ids(&left).len(), 3);
    let mut editor = CrdtDocument::restore(&left.encode_state(), &[]).unwrap();
    let at = ids(&left).iter().position(|id| id == "c").unwrap();
    editor
        .set_page_block(u32::try_from(at).unwrap(), &block("c", "edited"))
        .unwrap();
    left.move_page_block(u32::try_from(at).unwrap(), 0).unwrap();
    sync(&mut left, &mut editor);
    assert_eq!(ids(&left)[0], "c");
    assert_eq!(left.get_page_blocks().unwrap()[0]["v"], "edited");
    assert_eq!(
        left.get_page_blocks().unwrap(),
        editor.get_page_blocks().unwrap()
    );
    let at = ids(&left).iter().position(|id| id == "a").unwrap();
    left.remove_page_block(u32::try_from(at).unwrap()).unwrap();
    assert_eq!(left.page_block_order.len(&left.doc.transact()), 2);
    let before = left.encode_state();
    left.set_page_block(0, &block("c", "edited")).unwrap();
    assert_eq!(left.encode_state(), before);
    assert!(left.insert_page_block(0, &json!({"type": "text"})).is_err());
    assert!(left.insert_page_block(0, &block("c", "again")).is_err());
    assert!(left.remove_page_block(9).is_err());
    assert!(
        left.set_page_blocks(&json!([block("x", ""), block("x", "")]))
            .is_err()
    );
    let body = Value::Array(left.get_page_blocks().unwrap());
    let before = left.encode_state();
    left.set_page_blocks(&body).unwrap();
    assert_eq!(left.encode_state(), before);
}

#[test]
fn page_blocks_round_trip_in_order_whatever_their_number() {
    let block = |id: usize| json!({ "id": format!("b{id}"), "type": "text", "value": id });
    let mut document = CrdtDocument::new();
    for len in [0, 1, 50, 3, 0] {
        let blocks: Vec<Value> = (0..len).map(block).collect();
        document
            .set_page_blocks(&Value::Array(blocks.clone()))
            .unwrap();
        assert_eq!(document.get_page_blocks().unwrap(), blocks);
        let peer = CrdtDocument::restore(&document.encode_state(), &[]).unwrap();
        assert_eq!(peer.get_page_blocks().unwrap(), blocks);
    }
    assert!(matches!(
        document.set_page_blocks(&json!([{ "id": "a" }, "not an object"])),
        Err(CrdtError::InvalidSnapshot(_))
    ));
    assert!(document.get_page_blocks().unwrap().is_empty());
}
#[test]
fn a_number_a_writer_stores_reads_back_as_written() {
    let (mut document, _) = checklist_pair(&[entry("e1", "One", true)]);
    for text in [
        "111394710605.96407",
        "0.1",
        "-2.5e-300",
        "1.7976931348623157e308",
    ] {
        let fields: Value = serde_json::from_str(&format!(r#"{{"note": {text}}}"#)).unwrap();
        document.set_block_fields("e1", &fields).unwrap();
        let read = document.block("e1").unwrap().unwrap();
        let meant = text.parse::<f64>().unwrap().to_bits();
        assert_eq!(
            read["note"].as_f64().map(f64::to_bits),
            Some(meant),
            "{text}"
        );
    }
}

#[cfg(feature = "server")]
#[test]
fn a_field_of_another_kind_reads_as_its_zero_value() {
    let (document, _) = checklist_pair(&[entry("e1", "One", true)]);
    let update = peer_writes(
        &document,
        FIELDS_ROOT,
        &[
            ("e1|checked", any(&json!("yes"))),
            ("e1|label", any(&json!({ "html": "<b>x</b>" }))),
            ("e1|indent", any(&json!(1.5))),
            ("e1|note", any(&json!([1, "two"]))),
        ],
    );
    let mut server = CrdtDocument::restore(&document.encode_state(), &[]).unwrap();
    assert!(apply_delta(&mut server, &update).unwrap().is_some());
    let mut device = CrdtDocument::restore(&document.encode_state(), &[]).unwrap();
    device.merge_trusted_update(&update).unwrap();
    let read = json!({
        "id": "e1", "type": "entry", "checked": false, "label": "One", "indent": 0,
        "note": [1, "two"], "parent": "list",
    });
    for reader in [&server, &device] {
        assert_eq!(reader.block("e1").unwrap(), Some(read.clone()));
        assert_eq!(
            reader.blocks_inside("list").unwrap(),
            std::slice::from_ref(&read)
        );
        assert_eq!(
            reader.snapshot().unwrap().inside["list"],
            std::slice::from_ref(&read)
        );
        assert!(stores_text(reader, "e1|checked", "yes"));
    }
    device.set_block(&read, None).unwrap();
    assert!(matches!(
        device.fields.get(&device.doc.transact(), "e1|checked"),
        Some(yrs::Out::Any(Any::Bool(false)))
    ));
    device
        .add_blocks(&[NewBlock {
            block: read,
            parent: Some("list".into()),
            before: None,
            label: None,
        }])
        .unwrap();
    device
        .set_block_fields("e1", &json!({ "checked": true }))
        .unwrap();
    assert_eq!(field_of(&device, "e1", "checked"), Some(json!(true)));
}
#[test]
fn a_field_never_hides_what_the_block_holds() {
    let (document, _) = checklist_pair(&[entry("e1", "One", false)]);
    let mut device = CrdtDocument::restore(&document.encode_state(), &[]).unwrap();
    device
        .merge_trusted_update(&peer_writes(
            &document,
            FIELDS_ROOT,
            &[
                ("a|value", any(&json!("hidden"))),
                ("a|type", any(&json!("entry"))),
                ("a|level", any(&json!(9))),
                ("a|extra", any(&json!(true))),
                ("e1|id", any(&json!("other"))),
            ],
        ))
        .unwrap();
    device
        .merge_trusted_update(&peer_writes(
            &device,
            PAGE_BLOCKS_ROOT,
            &[(
                "e1",
                any(&json!({ "id": "e1", "type": "entry", "checked": true, "label": "Record" })),
            )],
        ))
        .unwrap();
    assert_eq!(
        device.block("a").unwrap(),
        Some(json!({ "id": "a", "type": "text", "value": "", "extra": true }))
    );
    let e1 = device.block("e1").unwrap().unwrap();
    assert_eq!(
        (e1["id"].clone(), e1["checked"].clone(), e1["label"].clone()),
        (json!("e1"), json!(false), json!("One"))
    );
    device
        .set_block(
            &json!({ "id": "a", "type": "text", "value": "Edited" }),
            None,
        )
        .unwrap();
    assert_eq!(
        device.block("a").unwrap().unwrap()["value"],
        json!("Edited")
    );
    assert_eq!(
        device.get_page_blocks().unwrap()[0]["value"],
        json!("Edited")
    );
}
#[test]
fn an_entrys_page_is_never_read() {
    let pointing = |id: &str, page: Value| json!({ "id": id, "type": "entry", "page": page });
    let ids = ["e1", "e2", "e3", "e4", "e5", "e6", "e7"];
    let (document, _) = checklist_pair(&[
        entry("e1", "One", false),
        pointing("e2", json!({ "$ref": "" })),
        pointing("e3", json!({ "$ref": "   " })),
        pointing("e4", json!("p4")),
        pointing("e5", json!({ "$ref": 5 })),
        pointing("e6", json!({ "$ref": "p6" })),
        json!({
            "id": "e7",
            "type": "entry",
            "page": { "$ref": "p7", "label": "title", "done": "done" },
            "checked": true,
            "label": "<p>Own</p>"
        }),
    ]);
    let mut device = CrdtDocument::restore(&document.encode_state(), &[]).unwrap();
    device
        .merge_trusted_update(&peer_writes(
            &document,
            FIELDS_ROOT,
            &[("e1|page", any(&json!({ "$ref": "p9" })))],
        ))
        .unwrap();
    for id in ids {
        assert!(
            device.block(id).unwrap().unwrap().get("page").is_none(),
            "{id}"
        );
    }
    assert_eq!(
        device.block("e6").unwrap(),
        Some(json!({
            "id": "e6", "type": "entry", "checked": false, "label": "",
            "indent": 0, "parent": "list",
        }))
    );
    assert_eq!(
        (
            field_of(&device, "e7", "checked"),
            field_of(&device, "e7", "label")
        ),
        (Some(json!(true)), Some(json!("<p>Own</p>")))
    );
    let inside = device.blocks_inside("list").unwrap();
    assert_eq!(
        inside
            .iter()
            .map(|block| block["id"].clone())
            .collect::<Vec<_>>(),
        ids.map(|id| json!(id))
    );
    assert!(inside.iter().all(|block| block.get("page").is_none()));
    let view = device.read_entries_view();
    assert_eq!(
        view["list"]
            .iter()
            .map(|entry| entry.id.as_str())
            .collect::<Vec<_>>(),
        ids
    );
    let txn = device.doc.transact();
    let Some(yrs::Out::Any(stored)) = device.page_blocks.get(&txn, "e6") else {
        panic!("e6 is stored");
    };
    assert_eq!(
        any_to_json(stored).unwrap()["page"],
        json!({ "$ref": "p6" })
    );
}
#[test]
fn retyping_a_block_drops_its_old_fields() {
    let (mut device, _) = checklist_pair(&[
        entry("e1", "One", true),
        entry("e2", "Two", true),
        entry("e3", "Three", true),
    ]);
    assert!(
        device
            .patch_block("e1", &json!({ "type": "view", "view": { "$ref": "p" } }))
            .unwrap()
    );
    device
        .set_block(&json!({ "id": "e2", "type": "view" }), None)
        .unwrap();
    device
        .set_block(&json!({ "id": "e3", "type": "entry" }), None)
        .unwrap();
    device
        .insert_page_block(
            0,
            &json!({ "id": "t", "type": "entry", "checked": true, "label": "Top" }),
        )
        .unwrap();
    device
        .set_page_block(0, &json!({ "id": "t", "type": "text", "value": "x" }))
        .unwrap();
    {
        let txn = device.doc.transact();
        for id in ["e1", "e2", "t"] {
            for name in ["checked", "label", "indent"] {
                assert!(
                    device.fields.get(&txn, &field_key(id, name)).is_none(),
                    "{id}|{name}"
                );
            }
        }
    }
    assert_eq!(device.label_rich_text("e1"), None);
    assert_eq!(device.label_rich_text("e2"), None);
    assert_eq!(field_of(&device, "e3", "checked"), Some(json!(true)));
    device
        .patch_block("e1", &json!({ "type": "entry" }))
        .unwrap();
    let e1 = device.block("e1").unwrap().unwrap();
    assert_eq!(
        (
            e1["checked"].clone(),
            e1["label"].clone(),
            e1["indent"].clone()
        ),
        (json!(false), json!(""), json!(0))
    );
    assert!(device.label_rich_text("e1").is_some());
}
#[test]
fn retyping_a_block_to_entry_without_label_ensures_its_label_doc() {
    let mut device = checklist_device(&[], &[]);
    device
        .add_blocks(&[
            NewBlock {
                block: json!({ "id": "b1", "type": "text", "value": "<p>Alpha</p>" }),
                parent: Some("list".into()),
                before: None,
                label: None,
            },
            NewBlock {
                block: json!({ "id": "b2", "type": "view", "view": { "$ref": "p" } }),
                parent: Some("list".into()),
                before: None,
                label: None,
            },
        ])
        .unwrap();
    assert_eq!(device.label_rich_text("b1"), None);
    assert_eq!(device.label_rich_text("b2"), None);

    assert!(
        device
            .patch_block("b1", &json!({ "type": "entry" }))
            .unwrap()
    );
    assert!(device.label_rich_text("b1").is_some());
    assert_eq!(field_of(&device, "b1", "label"), Some(json!("")));

    device
        .set_block(&json!({ "id": "b2", "type": "entry" }), None)
        .unwrap();
    assert!(device.label_rich_text("b2").is_some());
    assert_eq!(field_of(&device, "b2", "label"), Some(json!("")));

    let txn = device.doc.transact();
    for id in ["b1", "b2"] {
        let label = label_element(&txn, id).expect("label element ensured");
        assert!(label_doc(&txn, &label).is_some(), "{id} has label doc");
        assert!(device.fields.get(&txn, &field_key(id, "label")).is_none());
    }
    drop(txn);

    device
        .set_block_fields("b1", &json!({ "label": "Edited" }))
        .unwrap();
    assert_eq!(field_of(&device, "b1", "label"), Some(json!("Edited")));
}
#[cfg(feature = "server")]
struct Rng(u64);

#[cfg(feature = "server")]
impl Rng {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0
    }

    fn below(&mut self, bound: usize) -> usize {
        usize::try_from(self.next() % bound as u64).unwrap()
    }
}
#[cfg(feature = "server")]
fn random_json(rng: &mut Rng, depth: u32) -> Value {
    const TEXTS: [&str; 12] = [
        "",
        "   ",
        "yes",
        "entry",
        "checklist",
        "view",
        "list",
        "e1",
        "<p>a</p><br>b",
        "<b data-user-id='u1'>@A</b>",
        "data-user-id='u2'",
        "é✓\u{0}&amp;<",
    ];
    const KEYS: [&str; 12] = [
        "id", "type", "$ref", "page", "label", "done", "checked", "value", "objects", "view",
        "$user", "x",
    ];
    match rng.below(if depth == 0 { 6 } else { 8 }) {
        0 => Value::Null,
        1 => json!(rng.next().is_multiple_of(2)),
        2 => json!([0i64, -1, 7, 9_007_199_254_740_993, i64::MAX, i64::MIN][rng.below(6)]),
        3 => json!([0.5f64, -2.25, 1e300][rng.below(3)]),
        4 => json!(TEXTS[rng.below(TEXTS.len())]),
        5 => Value::String(
            (0..rng.below(8))
                .map(|_| {
                    char::from_u32(u32::try_from(rng.next() % 0x11_0000).unwrap()).unwrap_or('<')
                })
                .collect(),
        ),
        6 => Value::Array(
            (0..rng.below(4))
                .map(|_| random_json(rng, depth - 1))
                .collect(),
        ),
        _ => Value::Object(
            (0..rng.below(4))
                .map(|_| {
                    (
                        KEYS[rng.below(KEYS.len())].to_owned(),
                        random_json(rng, depth - 1),
                    )
                })
                .collect(),
        ),
    }
}
#[cfg(feature = "server")]
#[test]
fn no_field_value_stops_a_read_or_a_merge() {
    let rounds = std::env::var("PLANRS_FUZZ_ITERATIONS")
        .ok()
        .and_then(|rounds| rounds.parse().ok())
        .unwrap_or(400);
    let base = {
        let mut device = checklist_device(
            &[
                entry("e1", "One", false),
                entry("e2", "Two", true),
                json!({ "id": "e3", "type": "entry", "page": { "$ref": "p3" } }),
            ],
            &[("a1", progress()), ("a2", welcome())],
        );
        device
            .set_block(
                &json!({ "id": "v", "type": "view", "view": { "$ref": "other" } }),
                None,
            )
            .unwrap();
        let mut hourly = progress();
        hourly["when"] = json!([{ "kind": "schedule", "every_minutes": 60 }]);
        device.remove_automation("a1");
        device.set_automation("s1", &hourly).unwrap();
        device.set_automation("a1", &progress()).ok();
        device.encode_state()
    };
    let fields = [
        "e1|checked",
        "e1|label",
        "e1|indent",
        "e1|page",
        "e2|checked",
        "e3|label",
        "list|checked",
        "list|value",
        "v|view",
        "a|value",
        "a|type",
        "b|x",
    ];
    let blocks = ["e1", "e2", "e3", "list", "v", "a"];
    let types = [
        "entry",
        "checklist",
        "view",
        "text",
        "",
        "table",
        "comments",
        "comment",
    ];
    let mut rng = Rng(0x9e37_79b9_7f4a_7c15);
    for round in 0..rounds {
        let mut device = CrdtDocument::restore(&base, &[]).unwrap();
        device.enable_update_recording();
        let update = {
            let (peer, _) = raw_peer(&device);
            let before = peer.transact().state_vector();
            {
                let mut txn = peer.transact_mut();
                for _ in 0..=rng.below(3) {
                    match rng.below(4) {
                        0 => {
                            let map = txn.get_or_insert_map(FIELDS_ROOT);
                            let key = fields[rng.below(fields.len())];
                            map.insert(&mut txn, key, any(&random_json(&mut rng, 3)));
                        }
                        1 => {
                            let map = txn.get_or_insert_map(PAGE_BLOCKS_ROOT);
                            let id = blocks[rng.below(blocks.len())];
                            let mut record = random_json(&mut rng, 2);
                            if rng.below(2) == 0 {
                                let stored_id = if rng.below(4) == 0 {
                                    random_json(&mut rng, 0)
                                } else {
                                    json!(id)
                                };
                                record = json!({
                                    "id": stored_id,
                                    "type": types[rng.below(types.len())],
                                    "page": random_json(&mut rng, 2),
                                    "value": random_json(&mut rng, 1),
                                });
                            }
                            map.insert(&mut txn, id, any(&record));
                        }
                        2 => {
                            let order = txn.get_or_insert_array(PAGE_BLOCK_ORDER_ROOT);
                            order.push_back(&mut txn, any(&random_json(&mut rng, 1)));
                        }
                        _ => {
                            let map = txn.get_or_insert_map(BLOCK_PARENTS_ROOT);
                            let id = blocks[rng.below(blocks.len())];
                            map.insert(&mut txn, id, any(&random_json(&mut rng, 0)));
                        }
                    }
                }
            }
            peer.transact().encode_state_as_update_v1(&before)
        };
        let mut server = CrdtDocument::restore(&base, &[]).unwrap();
        if apply_delta(&mut server, &update).is_ok() {
            server.snapshot().unwrap();
        }
        device.merge_trusted_update(&update).unwrap();
        device
            .snapshot()
            .unwrap_or_else(|error| panic!("round {round}: {error}"));
        device.get_page_blocks().unwrap();
        let _ = device.reconcile_commenters();
        for id in blocks {
            device.block(id).unwrap();
            device.blocks_inside(id).unwrap();
        }
        let restored = CrdtDocument::restore(&device.encode_state(), &[]).unwrap();
        restored.snapshot().unwrap();
        let mut other = CrdtDocument::restore(&base, &[]).unwrap();
        other.merge_trusted_update(&update).unwrap();
        assert_eq!(other.snapshot().unwrap(), device.snapshot().unwrap());
        let _ = device.set_block_fields("e1", &json!({ "checked": true }));
        let _ = device.add_block(&entry("n", "New", false), None, Some("list"));
        let _ = device.run_triggered_automations(NOW);
        let _ = device.run_scheduled_automation("s1", NOW, &PluginAnswers::new());
        let _ = device.mentioned_members();
        let _ = device.reconcile_mentions();
        device.snapshot().unwrap();
    }
}
#[test]
fn poll_option_concurrent_votes_and_label_edits_merge_cleanly() {
    let (mut left, mut right) = synced_pair(&json!([
        {
            "id": "poll1",
            "type": "poll",
            "poll": { "question": "Where to eat?", "multiple": true }
        }
    ]));
    left.add_blocks(&[
        NewBlock {
            block: json!({ "id": "opt1", "type": "poll_option", "label": "Tacos" }),
            parent: Some("poll1".into()),
            before: None,
            label: None,
        },
        NewBlock {
            block: json!({ "id": "opt2", "type": "poll_option", "label": "Ramen" }),
            parent: Some("poll1".into()),
            before: None,
            label: None,
        },
    ])
    .unwrap();
    sync(&mut left, &mut right);
    {
        let txn = left.doc.transact();
        let Some(yrs::Out::Any(Any::Map(record))) = left.page_blocks.get(&txn, "opt1") else {
            panic!("missing poll_option record");
        };
        assert_eq!(record.len(), 2);
        assert!(record.contains_key("id"));
        assert!(record.contains_key("type"));
        assert_eq!(
            left.fields.get(&txn, "opt1|label"),
            Some(yrs::Out::Any(Any::String("Tacos".into())))
        );
    }
    assert_eq!(left.label_rich_text("opt1"), None);
    let mut rogue_doc = CrdtDocument::restore(&left.encode_state(), &[]).unwrap();
    let rogue = peer_writes(
        &rogue_doc,
        PAGE_BLOCKS_ROOT,
        &[(
            "opt1",
            any(&json!({
                "id": "opt1",
                "type": "poll_option",
                "label": "Stale record",
                "vote:u9": true,
                "stray": "ignored"
            })),
        )],
    );
    rogue_doc.apply_update(&rogue).unwrap();
    rogue_doc
        .set_block_fields("opt1", &json!({ "value": "allowed-field-name" }))
        .unwrap();
    let opt1 = rogue_doc.block("opt1").unwrap().unwrap();
    assert_eq!(opt1["label"], json!("Tacos"));
    assert_eq!(opt1["value"], json!("allowed-field-name"));
    assert!(opt1.get("vote:u9").is_none());
    assert!(opt1.get("stray").is_none());
    assert!(
        left.set_block_fields("opt1", &json!({ "vote:userA": true }))
            .unwrap()
    );
    assert!(
        right
            .set_block_fields("opt1", &json!({ "vote:userB": true }))
            .unwrap()
    );
    sync(&mut left, &mut right);
    assert_eq!(left.snapshot().unwrap(), right.snapshot().unwrap());
    let merged = left.block("opt1").unwrap().unwrap();
    assert_eq!(
        merged,
        json!({
            "id": "opt1",
            "type": "poll_option",
            "label": "Tacos",
            "vote:userA": true,
            "vote:userB": true,
            "parent": "poll1",
        })
    );
    assert!(
        left.set_block_fields(
            "opt1",
            &json!({ "label": "Street Tacos", "vote:userA": null })
        )
        .unwrap()
    );
    assert!(
        right
            .set_block_fields("opt1", &json!({ "vote:userC": true }))
            .unwrap()
    );
    sync(&mut left, &mut right);
    assert_eq!(left.snapshot().unwrap(), right.snapshot().unwrap());
    let merged = left.block("opt1").unwrap().unwrap();
    assert_eq!(
        merged,
        json!({
            "id": "opt1",
            "type": "poll_option",
            "label": "Street Tacos",
            "vote:userB": true,
            "vote:userC": true,
            "parent": "poll1",
        })
    );
    assert!(
        left.patch_block("opt1", &json!({ "type": "text", "value": "Converted" }))
            .unwrap()
    );
    assert!(
        left.patch_block("opt2", &json!({ "type": "entry", "label": "Order ramen" }))
            .unwrap()
    );
    {
        let txn = left.doc.transact();
        for id in ["opt1", "opt2"] {
            let prefix = format!("{id}|");
            let remaining: Vec<String> = left
                .fields
                .keys(&txn)
                .filter(|key| key.starts_with(&prefix))
                .map(str::to_owned)
                .collect();
            assert!(remaining.is_empty(), "stale fields for {id}: {remaining:?}");
        }
    }
    assert_eq!(
        left.block("opt1").unwrap(),
        Some(json!({
            "id": "opt1",
            "type": "text",
            "value": "Converted",
            "parent": "poll1",
        }))
    );
    assert_eq!(field_of(&left, "opt2", "label"), Some(json!("Order ramen")));
}
#[test]
fn comment_child_blocks_concurrent_add_edit_and_resolve_merge_cleanly() {
    let (mut left, mut right) = synced_pair(&json!([
        {
            "id": "cmts1",
            "type": "comments",
            "comments": { "title": "Review Notes" }
        }
    ]));
    left.add_blocks(&[NewBlock {
        block: json!({
            "id": "c1",
            "type": "comment",
            "author": "user-alice",
            "body": "Looks good overall.",
            "createdAt": "2026-12-11T10:00:00Z",
        }),
        parent: Some("cmts1".into()),
        before: None,
        label: None,
    }])
    .unwrap();
    sync(&mut left, &mut right);
    {
        let txn = left.doc.transact();
        let Some(yrs::Out::Any(Any::Map(record))) = left.page_blocks.get(&txn, "c1") else {
            panic!("missing comment record");
        };
        assert_eq!(record.len(), 2);
        assert!(record.contains_key("id"));
        assert!(record.contains_key("type"));
        assert_eq!(
            left.fields.get(&txn, "c1|author"),
            Some(yrs::Out::Any(Any::String("user-alice".into())))
        );
        assert_eq!(
            left.fields.get(&txn, "c1|body"),
            Some(yrs::Out::Any(Any::String("Looks good overall.".into())))
        );
    }
    left.add_blocks(&[NewBlock {
        block: json!({
            "id": "c2",
            "type": "comment",
            "author": "user-bob",
            "body": "Left comment",
            "createdAt": "2026-12-11T10:01:00Z",
        }),
        parent: Some("cmts1".into()),
        before: None,
        label: None,
    }])
    .unwrap();
    right
        .add_blocks(&[NewBlock {
            block: json!({
                "id": "c3",
                "type": "comment",
                "author": "user-carol",
                "body": "Right comment",
                "createdAt": "2026-12-11T10:02:00Z",
            }),
            parent: Some("cmts1".into()),
            before: None,
            label: None,
        }])
        .unwrap();
    sync(&mut left, &mut right);
    assert_eq!(left.snapshot().unwrap(), right.snapshot().unwrap());
    assert_eq!(inside_ids(&left, "cmts1"), inside_ids(&right, "cmts1"));
    let mut ids = inside_ids(&left, "cmts1");
    ids.sort();
    assert_eq!(ids, ["c1", "c2", "c3"]);
    assert!(
        left.set_block_fields(
            "c2",
            &json!({
                "body": "Left comment (edited)",
                "editedAt": "2026-12-11T10:05:00Z",
            })
        )
        .unwrap()
    );
    assert!(
        left.set_block_fields(
            "c1",
            &json!({
                "body": "Looks great overall.",
                "editedAt": "2026-12-11T10:06:00Z",
            })
        )
        .unwrap()
    );
    assert!(
        right
            .set_block_fields("c3", &json!({ "resolved": true }))
            .unwrap()
    );
    assert!(
        right
            .set_block_fields("c1", &json!({ "resolved": true }))
            .unwrap()
    );
    sync(&mut left, &mut right);
    assert_eq!(left.snapshot().unwrap(), right.snapshot().unwrap());

    assert_eq!(
        left.block("c1").unwrap(),
        Some(json!({
            "id": "c1",
            "type": "comment",
            "author": "user-alice",
            "body": "Looks great overall.",
            "createdAt": "2026-12-11T10:00:00Z",
            "editedAt": "2026-12-11T10:06:00Z",
            "resolved": true,
            "parent": "cmts1",
        }))
    );
    assert_eq!(
        left.block("c2").unwrap(),
        Some(json!({
            "id": "c2",
            "type": "comment",
            "author": "user-bob",
            "body": "Left comment (edited)",
            "createdAt": "2026-12-11T10:01:00Z",
            "editedAt": "2026-12-11T10:05:00Z",
            "parent": "cmts1",
        }))
    );
    assert_eq!(
        left.block("c3").unwrap(),
        Some(json!({
            "id": "c3",
            "type": "comment",
            "author": "user-carol",
            "body": "Right comment",
            "createdAt": "2026-12-11T10:02:00Z",
            "resolved": true,
            "parent": "cmts1",
        }))
    );
    assert!(
        left.patch_block("c3", &json!({ "type": "text", "value": "Archived" }))
            .unwrap()
    );
    let txn = left.doc.transact();
    let remaining: Vec<String> = left
        .fields
        .keys(&txn)
        .filter(|key| key.starts_with("c3|"))
        .map(str::to_owned)
        .collect();
    assert!(
        remaining.is_empty(),
        "stale comment fields remained: {remaining:?}"
    );
}
#[test]
fn removing_poll_or_comments_block_cascades_to_children_and_fields() {
    let (mut document, mut peer) = synced_pair(&json!([
        { "id": "t1", "type": "text", "value": "Intro" },
        { "id": "poll1", "type": "poll", "poll": { "question": "Ship today?" } },
        { "id": "cmts1", "type": "comments", "comments": { "title": "Thread" } },
    ]));
    document
        .add_blocks(&[
            NewBlock {
                block: json!({
                    "id": "opt1",
                    "type": "poll_option",
                    "label": "Yes",
                    "vote:u1": true,
                    "vote:u2": true,
                }),
                parent: Some("poll1".into()),
                before: None,
                label: None,
            },
            NewBlock {
                block: json!({
                    "id": "opt2",
                    "type": "poll_option",
                    "label": "Tomorrow",
                    "vote:u3": true,
                }),
                parent: Some("poll1".into()),
                before: None,
                label: None,
            },
            NewBlock {
                block: json!({
                    "id": "c1",
                    "type": "comment",
                    "author": "u1",
                    "body": "First!",
                    "createdAt": "2026-12-11T10:00:00Z",
                }),
                parent: Some("cmts1".into()),
                before: None,
                label: None,
            },
            NewBlock {
                block: json!({
                    "id": "c2",
                    "type": "comment",
                    "author": "u2",
                    "body": "Second!",
                    "createdAt": "2026-12-11T10:01:00Z",
                    "resolved": true,
                }),
                parent: Some("cmts1".into()),
                before: None,
                label: None,
            },
        ])
        .unwrap();
    sync(&mut document, &mut peer);

    document.enable_update_recording();
    assert_eq!(document.remove_block_trees(&["poll1".into()]).unwrap(), 3);
    let removed_poll = document.take_recorded_update().unwrap();
    peer.apply_update(&removed_poll).unwrap();
    for copy in [&document, &peer] {
        assert_eq!(shown_ids(copy), ["t1", "cmts1"]);
        assert_eq!(all_shown_ids(copy), ["t1", "cmts1", "c1", "c2"]);
        assert!(copy.blocks_inside("poll1").unwrap().is_empty());
        assert_eq!(inside_ids(copy, "cmts1"), ["c1", "c2"]);
        let txn = copy.doc.transact();
        for key in copy.fields.keys(&txn) {
            assert!(
                !key.starts_with("opt1|")
                    && !key.starts_with("opt2|")
                    && !key.starts_with("poll1|"),
                "leaked poll field: {key}"
            );
        }
    }

    assert_eq!(document.remove_block_trees(&["cmts1".into()]).unwrap(), 3);
    let removed_comments = document.take_recorded_update().unwrap();
    peer.apply_update(&removed_comments).unwrap();
    for copy in [&document, &peer] {
        assert_eq!(all_shown_ids(copy), ["t1"]);
        assert!(copy.blocks_inside("cmts1").unwrap().is_empty());
        let txn = copy.doc.transact();
        assert_eq!(copy.fields.len(&txn), 0);
        assert_eq!(copy.block_parents.len(&txn), 0);
        assert_eq!(copy.page_blocks.len(&txn), 1);
    }
}
#[test]
fn opaque_blocks_keep_record_keys_and_ignore_shadowing_fields() {
    let blocks = json!([
        { "id": "poll1", "type": "poll", "poll": { "question": "Pick one" } },
        { "id": "map1", "type": "map", "map": { "lat": 48.8566, "lng": 2.3522, "zoom": 13 } },
        { "id": "file1", "type": "file", "file": { "blob": "b1", "name": "spec.pdf", "size": 1024 } },
        { "id": "math1", "type": "math", "math": { "latex": "E = mc^2" } },
        { "id": "embed1", "type": "embed", "embed": { "url": "https://example.com/embed" } },
        { "id": "cmts1", "type": "comments", "comments": { "title": "Notes" } },
        { "id": "map_empty", "type": "map" },
    ]);
    let (document, _) = synced_pair(&blocks);
    let mut device = CrdtDocument::restore(&document.encode_state(), &[]).unwrap();
    device
        .merge_trusted_update(&peer_writes(
            &document,
            FIELDS_ROOT,
            &[
                ("poll1|poll", any(&json!({ "question": "Hijacked" }))),
                ("map1|map", any(&json!({ "lat": 0, "lng": 0 }))),
                ("file1|file", any(&json!({ "blob": "evil" }))),
                ("math1|math", any(&json!({ "latex": "0" }))),
                (
                    "embed1|embed",
                    any(&json!({ "url": "https://evil.example" })),
                ),
                ("cmts1|comments", any(&json!({ "title": "Hijacked" }))),
                ("map_empty|map", any(&json!({ "lat": 1, "lng": 2 }))),
                ("map1|custom", any(&json!("kept"))),
            ],
        ))
        .unwrap();

    assert_eq!(
        device.block("poll1").unwrap(),
        Some(json!({ "id": "poll1", "type": "poll", "poll": { "question": "Pick one" } }))
    );
    assert_eq!(
        device.block("map1").unwrap(),
        Some(json!({
            "id": "map1",
            "type": "map",
            "map": { "lat": 48.8566, "lng": 2.3522, "zoom": 13 },
            "custom": "kept",
        }))
    );
    assert_eq!(
        device.block("file1").unwrap(),
        Some(json!({
            "id": "file1",
            "type": "file",
            "file": { "blob": "b1", "name": "spec.pdf", "size": 1024 },
        }))
    );
    assert_eq!(
        device.block("math1").unwrap(),
        Some(json!({ "id": "math1", "type": "math", "math": { "latex": "E = mc^2" } }))
    );
    assert_eq!(
        device.block("embed1").unwrap(),
        Some(json!({
            "id": "embed1",
            "type": "embed",
            "embed": { "url": "https://example.com/embed" },
        }))
    );
    assert_eq!(
        device.block("cmts1").unwrap(),
        Some(json!({ "id": "cmts1", "type": "comments", "comments": { "title": "Notes" } }))
    );
    assert_eq!(
        device.block("map_empty").unwrap(),
        Some(json!({ "id": "map_empty", "type": "map" }))
    );
}
#[cfg(feature = "server")]
#[test]
fn server_apply_delta_accepts_rich_opaque_blocks_and_enforces_field_limits() {
    let mut base = CrdtDocument::new();
    base.set_page_blocks(&json!([
        { "id": "t1", "type": "text", "value": "Intro" },
    ]))
    .unwrap();
    let base_state = base.encode_state();
    let mut client = CrdtDocument::restore(&base_state, &[]).unwrap();
    client.enable_update_recording();
    client
        .add_blocks(&[
            NewBlock {
                block: json!({
                    "id": "poll1",
                    "type": "poll",
                    "poll": { "question": "Launch day?" },
                }),
                parent: None,
                before: None,
                label: None,
            },
            NewBlock {
                block: json!({
                    "id": "opt1",
                    "type": "poll_option",
                    "label": "Friday",
                    "vote:u1": true,
                }),
                parent: Some("poll1".into()),
                before: None,
                label: None,
            },
            NewBlock {
                block: json!({
                    "id": "map1",
                    "type": "map",
                    "map": { "lat": 52.3702, "lng": 4.8952, "zoom": 13, "label": "HQ" },
                }),
                parent: None,
                before: None,
                label: None,
            },
            NewBlock {
                block: json!({
                    "id": "file1",
                    "type": "file",
                    "file": {
                        "blob": "0190a000-0000-7000-8000-0000000000b1",
                        "name": "brief.pdf",
                        "mediaType": "application/pdf",
                        "size": 2048,
                    },
                }),
                parent: None,
                before: None,
                label: None,
            },
            NewBlock {
                block: json!({
                    "id": "math1",
                    "type": "math",
                    "math": { "latex": "E = mc^2" },
                }),
                parent: None,
                before: None,
                label: None,
            },
            NewBlock {
                block: json!({
                    "id": "embed1",
                    "type": "embed",
                    "embed": {
                        "url": "https://youtu.be/dQw4w9WgXcQ",
                        "embedUrl": "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ",
                        "provider": "youtube",
                    },
                }),
                parent: None,
                before: None,
                label: None,
            },
            NewBlock {
                block: json!({
                    "id": "cmts1",
                    "type": "comments",
                    "comments": { "title": "Discussion" },
                }),
                parent: None,
                before: None,
                label: None,
            },
            NewBlock {
                block: json!({
                    "id": "c1",
                    "type": "comment",
                    "author": "u1",
                    "body": "Looks solid!",
                    "createdAt": "2026-12-11T10:00:00Z",
                }),
                parent: Some("cmts1".into()),
                before: None,
                label: None,
            },
        ])
        .unwrap();
    let valid_delta = client.take_recorded_update().unwrap();

    let mut server = CrdtDocument::restore(&base_state, &[]).unwrap();
    assert!(apply_delta(&mut server, &valid_delta).unwrap().is_some());
    assert_eq!(
        shown_ids(&server),
        ["t1", "poll1", "map1", "file1", "math1", "embed1", "cmts1"]
    );
    assert_eq!(inside_ids(&server, "poll1"), ["opt1"]);
    assert_eq!(inside_ids(&server, "cmts1"), ["c1"]);
    assert_eq!(
        server.block("opt1").unwrap().unwrap()["vote:u1"],
        json!(true)
    );
    assert_eq!(
        server.block("c1").unwrap().unwrap()["body"],
        json!("Looks solid!")
    );
    let accepted_state = server.encode_state();
    let accepted_snapshot = server.snapshot().unwrap();
    let oversize = Any::String("x".repeat(MAX_FIELD_BYTES + 1).into());
    for key in ["opt1|label", "c1|body"] {
        let bad_delta = peer_writes(&server, FIELDS_ROOT, &[(key, oversize.clone())]);

        let mut candidate = CrdtDocument::restore(&accepted_state, &[]).unwrap();
        assert!(
            matches!(
                apply_delta(&mut candidate, &bad_delta),
                Err(CrdtError::InvalidSnapshot(_))
            ),
            "expected apply_delta to reject oversized field {key}"
        );

        let mut device = CrdtDocument::restore(&accepted_state, &[]).unwrap();
        let before_vector = device.state_vector();
        assert!(
            device.apply_update(&bad_delta).is_err(),
            "expected apply_update to reject oversized field {key}"
        );
        assert_eq!(device.state_vector(), before_vector);
        assert_eq!(device.snapshot().unwrap(), accepted_snapshot);
    }
}
#[cfg(feature = "server")]
#[test]
fn comment_replies_mentions_votes_and_utf8_emoji_reactions_merge_and_clean_up() {
    let mut base = CrdtDocument::new();
    base.set_page_blocks(&json!([
        { "id": "cmts1", "type": "comments", "comments": { "title": "Review" } },
    ]))
    .unwrap();
    let base_state = base.encode_state();

    let mut left = CrdtDocument::restore(&base_state, &[]).unwrap();
    let mut right = CrdtDocument::restore(&base_state, &[]).unwrap();
    left.enable_update_recording();
    right.enable_update_recording();
    left.add_blocks(&[NewBlock {
        block: json!({
            "id": "c1",
            "type": "comment",
            "author": "user-alice",
            "body": "<p>Check with <span data-user-id=\"user-bob\">@bob</span></p>",
            "createdAt": "2026-12-11T10:00:00Z",
            "mentions": [{ "$user": "user-bob" }],
            "like:user-alice": true,
            "react:🚀:user-alice": true,
        }),
        parent: Some("cmts1".into()),
        before: None,
        label: None,
    }])
    .unwrap();
    let left_delta = left.take_recorded_update().unwrap();
    let mut server = CrdtDocument::restore(&base_state, &[]).unwrap();
    assert!(apply_delta(&mut server, &left_delta).unwrap().is_some());
    right.apply_update(&left_delta).unwrap();
    assert!(server.mentioned_members().contains("user-bob"));
    assert!(server.reconcile_mentions());
    assert_eq!(server.mentions(), vec!["user-bob".to_owned()]);
    assert!(server.reconcile_commenters());
    assert_eq!(server.commenters(), vec!["user-alice".to_owned()]);
    assert!(
        left.set_block_fields(
            "c1",
            &json!({ "like:user-alice": null, "dislike:user-alice": true }),
        )
        .unwrap()
    );
    let left_switch = left.take_recorded_update().unwrap();

    right
        .add_blocks(&[NewBlock {
            block: json!({
                "id": "r1",
                "type": "comment",
                "author": "user-bob",
                "body": "<p>Acknowledged!</p>",
                "createdAt": "2026-12-11T10:01:00Z",
                "replyTo": "c1",
                "mentions": [{ "$user": "user-carol" }],
            }),
            parent: Some("cmts1".into()),
            before: None,
            label: None,
        }])
        .unwrap();
    assert!(
        right
            .set_block_fields(
                "c1",
                &json!({
                    "like:user-bob": true,
                    "react:👨‍👩‍👧‍👦:user-bob": true,
                }),
            )
            .unwrap()
    );
    let right_delta = right.take_recorded_update().unwrap();

    assert!(apply_delta(&mut server, &left_switch).unwrap().is_some());
    assert!(apply_delta(&mut server, &right_delta).unwrap().is_some());
    left.apply_update(&right_delta).unwrap();
    right.apply_update(&left_switch).unwrap();

    assert_eq!(left.snapshot().unwrap(), server.snapshot().unwrap());
    assert_eq!(right.snapshot().unwrap(), server.snapshot().unwrap());

    let c1 = server.block("c1").unwrap().unwrap();
    assert!(c1.get("like:user-alice").is_none());
    assert_eq!(c1["dislike:user-alice"], json!(true));
    assert_eq!(c1["like:user-bob"], json!(true));
    assert_eq!(c1["react:🚀:user-alice"], json!(true));
    assert_eq!(c1["react:👨‍👩‍👧‍👦:user-bob"], json!(true));

    let r1 = server.block("r1").unwrap().unwrap();
    assert_eq!(r1["replyTo"], json!("c1"));
    assert!(server.mentioned_members().contains("user-bob"));
    assert!(server.mentioned_members().contains("user-carol"));
    assert!(server.reconcile_commenters());
    assert_eq!(
        server.commenters(),
        vec!["user-alice".to_owned(), "user-bob".to_owned()]
    );
    assert_eq!(
        server
            .remove_block_trees(&["c1".into(), "r1".into()])
            .unwrap(),
        2
    );
    assert!(server.blocks_inside("cmts1").unwrap().is_empty());
    let txn = server.doc.transact();
    assert_eq!(server.fields.len(&txn), 0);
    drop(txn);
    assert!(server.mentioned_members().is_empty());
    assert!(server.reconcile_mentions());
    assert!(server.mentions().is_empty());
    assert!(server.commented_members().is_empty());
    assert!(server.reconcile_commenters());
    assert!(server.commenters().is_empty());
}
#[test]
fn map_block_height_lives_solely_in_fields_and_drops_on_retype() {
    let (mut left, mut right) = synced_pair(&json!([{ "id": "m1", "type": "map" }]));
    let initial = left.block("m1").unwrap().unwrap();
    assert_eq!(initial, json!({ "id": "m1", "type": "map" }));
    assert!(initial.get("height").is_none());
    left.set_page_blocks(&json!([{ "id": "m1", "type": "map", "height": 420 }]))
        .unwrap();
    {
        let txn = left.doc.transact();
        assert_eq!(left.fields.len(&txn), 1);
        assert_eq!(
            left.fields.get(&txn, "m1|height"),
            Some(yrs::Out::Any(any(&json!(420))))
        );
        assert_eq!(
            left.page_blocks.get(&txn, "m1").unwrap(),
            yrs::Out::Any(any(&json!({ "id": "m1", "type": "map" })))
        );
    }
    assert_eq!(
        left.block("m1").unwrap(),
        Some(json!({ "id": "m1", "type": "map", "height": 420 }))
    );
    let rogue_record = peer_writes(
        &left,
        PAGE_BLOCKS_ROOT,
        &[(
            "m1",
            any(&json!({ "id": "m1", "type": "map", "height": 999 })),
        )],
    );
    left.apply_update(&rogue_record).unwrap();
    assert_eq!(left.block("m1").unwrap().unwrap()["height"], json!(420));
    right
        .set_block_fields("m1", &json!({ "height": 520 }))
        .unwrap();
    sync(&mut left, &mut right);
    assert_eq!(left.block("m1").unwrap(), right.block("m1").unwrap());
    let mut preserve = CrdtDocument::new();
    preserve
        .add_blocks(&[NewBlock {
            block: json!({ "id": "m1", "type": "map", "height": 480 }),
            parent: None,
            before: None,
            label: None,
        }])
        .unwrap();
    assert!(
        preserve
            .patch_block("m1", &json!({ "type": "canvas" }))
            .unwrap()
    );
    assert_eq!(
        preserve.block("m1").unwrap(),
        Some(json!({ "id": "m1", "type": "canvas", "height": 480 }))
    );
    assert!(
        preserve
            .patch_block("m1", &json!({ "type": "map" }))
            .unwrap()
    );
    assert_eq!(
        preserve.block("m1").unwrap(),
        Some(json!({ "id": "m1", "type": "map", "height": 480 }))
    );
    assert!(
        preserve
            .patch_block("m1", &json!({ "type": "text", "value": "Converted" }))
            .unwrap()
    );
    {
        let txn = preserve.doc.transact();
        assert!(preserve.fields.get(&txn, "m1|height").is_none());
    }
}
#[test]
fn map_display_fields_route_through_map_fields_merge_and_drop_on_retype() {
    let (mut left, mut right) = synced_pair(&json!([{
        "id": "m1",
        "type": "map",
        "height": 460,
        "basemap": "satellite",
        "labels": false,
        "projection": "globe",
        "scale": "metric"
    }]));

    {
        let txn = left.doc.transact();
        assert_eq!(
            left.page_blocks.get(&txn, "m1").unwrap(),
            yrs::Out::Any(any(&json!({ "id": "m1", "type": "map" })))
        );
        assert_eq!(
            left.fields.get(&txn, "m1|basemap"),
            Some(yrs::Out::Any(any(&json!("satellite"))))
        );
        assert_eq!(
            left.fields.get(&txn, "m1|labels"),
            Some(yrs::Out::Any(any(&json!(false))))
        );
        assert_eq!(
            left.fields.get(&txn, "m1|projection"),
            Some(yrs::Out::Any(any(&json!("globe"))))
        );
        assert_eq!(
            left.fields.get(&txn, "m1|scale"),
            Some(yrs::Out::Any(any(&json!("metric"))))
        );
    }
    left.set_block_fields("m1", &json!({ "terrain": true, "buildings3d": true }))
        .unwrap();
    right
        .set_block_fields(
            "m1",
            &json!({ "tilt3d": true, "pinLabels": false, "mapTheme": "dark" }),
        )
        .unwrap();
    sync(&mut left, &mut right);

    let merged = left.block("m1").unwrap().unwrap();
    assert_eq!(merged, right.block("m1").unwrap().unwrap());
    assert_eq!(merged["basemap"], json!("satellite"));
    assert_eq!(merged["mapTheme"], json!("dark"));
    assert_eq!(merged["projection"], json!("globe"));
    assert_eq!(merged["labels"], json!(false));
    assert_eq!(merged["buildings3d"], json!(true));
    assert_eq!(merged["terrain"], json!(true));
    assert_eq!(merged["tilt3d"], json!(true));
    assert_eq!(merged["pinLabels"], json!(false));
    assert_eq!(merged["scale"], json!("metric"));
    let rogue = peer_writes(
        &left,
        PAGE_BLOCKS_ROOT,
        &[(
            "m1",
            any(&json!({ "id": "m1", "type": "map", "basemap": "topo" })),
        )],
    );
    left.apply_update(&rogue).unwrap();
    assert_eq!(
        left.block("m1").unwrap().unwrap()["basemap"],
        json!("satellite")
    );
    assert!(
        left.patch_block("m1", &json!({ "basemap": null, "scale": "imperial" }))
            .unwrap()
    );
    {
        let txn = left.doc.transact();
        assert!(left.fields.get(&txn, "m1|basemap").is_none());
        assert_eq!(
            left.fields.get(&txn, "m1|scale"),
            Some(yrs::Out::Any(any(&json!("imperial"))))
        );
    }
    let after_patch = left.block("m1").unwrap().unwrap();
    assert!(after_patch.get("basemap").is_none());
    assert_eq!(after_patch["scale"], json!("imperial"));
    assert!(
        right
            .patch_block("m1", &json!({ "type": "text", "value": "Notes" }))
            .unwrap()
    );
    {
        let txn = right.doc.transact();
        for key in [
            "m1|height",
            "m1|basemap",
            "m1|mapTheme",
            "m1|projection",
            "m1|labels",
            "m1|buildings3d",
            "m1|terrain",
            "m1|tilt3d",
            "m1|pinLabels",
            "m1|scale",
        ] {
            assert!(
                right.fields.get(&txn, key).is_none(),
                "expected {key} dropped on map -> text retype"
            );
        }
    }
    assert!(
        left.patch_block("m1", &json!({ "type": "canvas" }))
            .unwrap()
    );
    {
        let txn = left.doc.transact();
        assert_eq!(
            left.fields.get(&txn, "m1|height"),
            Some(yrs::Out::Any(any(&json!(460))))
        );
        for key in [
            "m1|basemap",
            "m1|mapTheme",
            "m1|projection",
            "m1|labels",
            "m1|buildings3d",
            "m1|terrain",
            "m1|tilt3d",
            "m1|pinLabels",
            "m1|scale",
        ] {
            assert!(
                left.fields.get(&txn, key).is_none(),
                "expected {key} dropped"
            );
        }
    }
}
#[test]
fn map_object_blocks_keep_all_fields_in_map_fields_merge_concurrently_and_cascade_delete() {
    let (mut left, mut right) = synced_pair(&json!([{ "id": "m1", "type": "map", "height": 420 }]));
    left.add_blocks(&[NewBlock {
        block: json!({
            "id": "p1",
            "type": "map_object",
            "kind": "pin",
            "coordinates": { "lat": 52.3702, "lng": 4.8952 },
            "name": "Amsterdam",
            "icon": "star",
            "color": "red",
        }),
        parent: Some("m1".into()),
        before: None,
        label: None,
    }])
    .unwrap();
    right
        .add_blocks(&[NewBlock {
            block: json!({
                "id": "p2",
                "type": "map_object",
                "kind": "pin",
                "coordinates": { "lat": 51.9244, "lng": 4.4777 },
                "name": "Rotterdam",
                "label": "Port",
                "icon": "pin",
                "color": "blue",
            }),
            parent: Some("m1".into()),
            before: None,
            label: None,
        }])
        .unwrap();
    sync(&mut left, &mut right);

    assert_eq!(left.snapshot().unwrap(), right.snapshot().unwrap());
    {
        let txn = left.doc.transact();
        assert_eq!(
            left.page_blocks.get(&txn, "p1").unwrap(),
            yrs::Out::Any(any(&json!({ "id": "p1", "type": "map_object" })))
        );
    }
    left.set_block_fields("p1", &json!({ "name": "Amsterdam Centraal" }))
        .unwrap();
    right
        .set_block_fields("p1", &json!({ "color": "teal", "icon": "☕" }))
        .unwrap();
    right
        .add_blocks(&[NewBlock {
            block: json!({
                "id": "l1",
                "type": "map_object",
                "kind": "link",
                "start": "p1",
                "end": "p2",
                "name": "Intercity",
                "color": "blue",
                "stroke_style": "dashed",
                "arrow": "end",
            }),
            parent: Some("m1".into()),
            before: None,
            label: None,
        }])
        .unwrap();
    sync(&mut left, &mut right);

    let p1 = left.block("p1").unwrap().unwrap();
    assert_eq!(p1["name"], json!("Amsterdam Centraal"));
    assert_eq!(p1["color"], json!("teal"));
    assert_eq!(p1["icon"], json!("☕"));
    assert_eq!(left.blocks_inside("m1").unwrap().len(), 3);
    let rogue = peer_writes(
        &left,
        PAGE_BLOCKS_ROOT,
        &[(
            "p1",
            any(&json!({ "id": "p1", "type": "map_object", "stray": "ignored", "name": "Rogue" })),
        )],
    );
    left.merge_trusted_update(&rogue).unwrap();
    let p1_after_rogue = left.block("p1").unwrap().unwrap();
    assert_eq!(p1_after_rogue["name"], json!("Amsterdam Centraal"));
    assert!(p1_after_rogue.get("stray").is_none());
    assert!(
        left.patch_block("p2", &json!({ "type": "entry", "done": false }))
            .unwrap()
    );
    {
        let txn = left.doc.transact();
        assert!(left.fields.get(&txn, "p2|kind").is_none());
        assert!(left.fields.get(&txn, "p2|coordinates").is_none());
        assert!(left.fields.get(&txn, "p2|name").is_none());
        assert!(left.fields.get(&txn, "p2|label").is_none());
    }
    assert_eq!(left.remove_block_trees(&["m1".into()]).unwrap(), 4);
    assert!(left.blocks_inside("m1").unwrap().is_empty());
    let txn = left.doc.transact();
    assert_eq!(left.fields.len(&txn), 0);
}

#[cfg(feature = "server")]
#[test]
fn server_apply_delta_accepts_map_objects_and_rejects_oversized_fields() {
    let mut base = CrdtDocument::new();
    base.set_page_blocks(&json!([{ "id": "m1", "type": "map", "height": 420 }]))
        .unwrap();
    let base_state = base.encode_state();
    let mut client = CrdtDocument::restore(&base_state, &[]).unwrap();
    let mut server = CrdtDocument::restore(&base_state, &[]).unwrap();
    client.enable_update_recording();

    client
        .add_blocks(&[NewBlock {
            block: json!({
                "id": "p1",
                "type": "map_object",
                "kind": "pin",
                "coordinates": { "lat": 52.3702, "lng": 4.8952 },
                "name": "Amsterdam",
            }),
            parent: Some("m1".into()),
            before: None,
            label: None,
        }])
        .unwrap();
    let valid_update = client.take_recorded_update().unwrap();
    assert!(apply_delta(&mut server, &valid_update).unwrap().is_some());
    assert_eq!(server.blocks_inside("m1").unwrap().len(), 1);
    let huge_name = "x".repeat(MAX_FIELD_BYTES + 64);
    let oversized = peer_writes(&server, FIELDS_ROOT, &[("p1|name", any(&json!(huge_name)))]);
    assert!(apply_delta(&mut server, &oversized).is_err());
}

#[test]
fn folder_blocks_matches_snapshot_folder_nodes_and_parents() {
    let mut doc = CrdtDocument::new();
    doc.add_blocks(&[
        NewBlock {
            block: json!({
                "id": "f-root",
                "type": "folder",
                "filter": { "folder": "workspace/a" }
            }),
            parent: None,
            before: None,
            label: None,
        },
        NewBlock {
            block: json!({
                "id": "f-child",
                "type": "folder",
                "filter": { "folder": "workspace/a/b" }
            }),
            parent: Some("f-root".into()),
            before: None,
            label: None,
        },
        NewBlock {
            block: json!({
                "id": "txt-1",
                "type": "text",
                "value": "ignored"
            }),
            parent: None,
            before: None,
            label: None,
        },
    ])
    .unwrap();
    let folders = doc.folder_blocks();
    assert_eq!(
        folders,
        vec![
            ("f-root".to_owned(), "workspace/a".to_owned(), None),
            (
                "f-child".to_owned(),
                "workspace/a/b".to_owned(),
                Some("f-root".to_owned()),
            ),
        ]
    );
}

#[test]
fn single_block_lookup_breaks_parent_cycles_identically_to_snapshot() {
    let mut doc = CrdtDocument::new();
    doc.add_blocks(&[
        NewBlock {
            block: json!({ "id": "b", "type": "checklist", "checklist": {} }),
            parent: None,
            before: None,
            label: None,
        },
        NewBlock {
            block: json!({ "id": "a", "type": "checklist", "checklist": {} }),
            parent: Some("b".into()),
            before: None,
            label: None,
        },
        NewBlock {
            block: json!({ "id": "c", "type": "entry", "checked": false, "label": "hi" }),
            parent: Some("a".into()),
            before: None,
            label: None,
        },
    ])
    .unwrap();
    doc.set_block_parent("b", Some("a")).unwrap();
    let snap = doc.snapshot().unwrap();
    for id in ["a", "b", "c"] {
        let block = doc.block(id).unwrap().unwrap();
        let expected_parent = snap.parents.get(id).map(|p| json!(p));
        assert_eq!(block.get("parent").cloned(), expected_parent, "{id}");
    }
}

#[test]
fn apply_update_fast_path_accepts_valid_field_toggles_and_rolls_back_invalid_updates() {
    let mut base = CrdtDocument::new();
    base.add_blocks(&[
        NewBlock {
            block: json!({ "id": "list", "type": "checklist", "checklist": {} }),
            parent: None,
            before: None,
            label: None,
        },
        NewBlock {
            block: json!({ "id": "e1", "type": "entry", "checked": false, "label": "Task" }),
            parent: Some("list".into()),
            before: None,
            label: None,
        },
    ])
    .unwrap();
    let state = base.encode_state();
    let mut client = CrdtDocument::restore(&state, &[]).unwrap();
    let mut mirror = CrdtDocument::restore(&state, &[]).unwrap();
    client.enable_update_recording();
    client
        .set_block_fields("e1", &json!({ "checked": true }))
        .unwrap();
    let toggle = client.take_recorded_update().unwrap();
    mirror.apply_update(&toggle).unwrap();
    assert_eq!(mirror.block("e1").unwrap().unwrap()["checked"], json!(true));

    let before_invalid = mirror.snapshot().unwrap();
    let bad_field_key = peer_writes(&mirror, FIELDS_ROOT, &[("badkey", any(&json!(true)))]);
    assert!(mirror.apply_update(&bad_field_key).is_err());
    assert_eq!(mirror.snapshot().unwrap(), before_invalid);

    let structural_prop = peer_writes(&mirror, PROPERTIES_ROOT, &[("folder", any(&json!("x")))]);
    assert!(matches!(
        mirror.apply_update(&structural_prop),
        Err(CrdtError::StructuralProperty(_))
    ));
    assert_eq!(mirror.snapshot().unwrap(), before_invalid);

    let oversized = peer_writes(
        &mirror,
        FIELDS_ROOT,
        &[("e1|checked", any(&json!("x".repeat(MAX_FIELD_BYTES + 1))))],
    );
    assert!(mirror.apply_update(&oversized).is_err());
    assert_eq!(mirror.snapshot().unwrap(), before_invalid);
}
