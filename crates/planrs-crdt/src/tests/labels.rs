use super::*;

/// A device whose checklist holds the entries `labels` names, each with
/// its label given as its XML text form, as [`checklist_device`] makes
/// one.
fn labelled_device(labels: &[(&str, &str)], automations: &[(&str, Value)]) -> CrdtDocument {
    let (mut device, _) = checklist_pair(&[]);
    device
        .add_blocks(
            &labels
                .iter()
                .map(|(id, label)| NewBlock {
                    block: entry(id, "", false),
                    parent: Some("list".into()),
                    before: None,
                    label: Some((*label).to_owned()),
                })
                .collect::<Vec<_>>(),
        )
        .unwrap();
    for (id, automation) in automations {
        device.set_automation(id, automation).unwrap();
    }
    let mut device = CrdtDocument::restore(&device.encode_state(), &[]).unwrap();
    device.enable_update_recording();
    device
}

/// A device as [`checklist_device`] makes one, whose entries have no
/// label in the labels root: as another client may leave them.
fn unlabelled_device(entries: &[Value]) -> CrdtDocument {
    let (device, _) = checklist_pair(entries);
    {
        let mut txn = device.doc.transact_mut();
        let ids: Vec<String> = label_elements(&txn).into_iter().map(|(id, _)| id).collect();
        remove_labels(&mut txn, &ids.iter().map(String::as_str).collect());
    }
    let mut device = CrdtDocument::restore(&device.encode_state(), &[]).unwrap();
    device.enable_update_recording();
    device
}

/// A run of a label: its text and whether it is bold.
type LabelRun<'a> = (&'a str, bool);

/// Appends to `root` a label naming `id` whose `doc` holds one
/// paragraph of `runs`.
fn push_label(
    txn: &mut yrs::TransactionMut<'_>,
    root: &yrs::XmlFragmentRef,
    id: &str,
    runs: &[LabelRun<'_>],
) {
    use yrs::{Text as _, Xml as _, XmlElementPrelim, XmlFragment as _, XmlTextPrelim};
    let at = root.len(&*txn);
    let label = root.insert(txn, at, XmlElementPrelim::empty(LABEL_ELEMENT));
    label.insert_attribute(txn, LABEL_ID_ATTR, id);
    let doc = label.insert(txn, 0, XmlElementPrelim::empty(LABEL_DOC_ELEMENT));
    let paragraph = doc.insert(txn, 0, XmlElementPrelim::empty("p"));
    let text = paragraph.insert(txn, 0, XmlTextPrelim::new(""));
    let mut at = 0;
    for (run, bold) in runs {
        let marks: yrs::types::Attrs = if *bold {
            [(Arc::from("b"), any(&json!({})))].into_iter().collect()
        } else {
            yrs::types::Attrs::new()
        };
        text.insert_with_attributes(txn, at, run, marks);
        at += u32::try_from(run.len()).unwrap();
    }
}

/// The update a peer holding `document` makes when `edit` changes its
/// labels root.
fn peer_labels(
    document: &CrdtDocument,
    edit: impl FnOnce(&mut yrs::TransactionMut<'_>, &yrs::XmlFragmentRef),
) -> Vec<u8> {
    let (peer, _) = raw_peer(document);
    let before = peer.transact().state_vector();
    {
        let mut txn = peer.transact_mut();
        let root = txn.get_or_insert_xml_fragment(LABELS_ROOT);
        edit(&mut txn, &root);
    }
    peer.transact().encode_state_as_update_v1(&before)
}

/// The labels root of `document` as the bridge reads it, what the
/// format cannot hold left out.
fn labels_tree(document: &CrdtDocument) -> Vec<planrs_richtext::Node> {
    let txn = document.doc.transact();
    txn.get_xml_fragment(LABELS_ROOT)
        .map_or_else(Vec::new, |root| {
            rich_text_bridge::read(
                &txn,
                &rich_text_bridge::Unit::root(root),
                planrs_richtext::Embeds::Skip,
            )
            .unwrap()
        })
}

/// A tree from its stored shape.
fn stored_tree(shape: &Value) -> Vec<planrs_richtext::Node> {
    planrs_richtext::from_stored_json_str(&shape.to_string(), planrs_richtext::Embeds::Refuse)
        .unwrap()
}

// FR-CHECK-079, FR-CHECK-086 (DR-0068 (d)): an entry's label is the
// first label naming it in the labels root, read as its plain text; a
// field of that name is not read.
#[test]
fn a_label_is_read_from_the_labels_root_only() {
    let mut device = checklist_device(&[], &[]);
    device
        .add_blocks(&[
            NewBlock {
                block: entry("e1", "", false),
                parent: Some("list".into()),
                before: None,
                label: Some("<rich-text v=\"1\"><p>Buy <b>milk</b></p></rich-text>".into()),
            },
            NewBlock {
                block: entry("e2", "Two", false),
                parent: Some("list".into()),
                before: None,
                label: None,
            },
        ])
        .unwrap();
    let update = peer_labels(&device, |txn, root| {
        push_label(txn, root, "e1", &[("Other", false)]);
    });
    // A validated update: the labels root is taken.
    device.apply_update(&update).unwrap();
    let fields = peer_writes(&device, FIELDS_ROOT, &[("e2|label", any(&json!("Field")))]);
    device.apply_update(&fields).unwrap();
    device.validate().unwrap();
    assert_eq!(field_of(&device, "e1", "label"), Some(json!("Buy milk")));
    assert_eq!(field_of(&device, "e2", "label"), Some(json!("Two")));
    let inside = device.blocks_inside("list").unwrap();
    assert_eq!(inside[0]["label"], json!("Buy milk"));
    assert_eq!(inside[1]["label"], json!("Two"));
    let snapshot = device.snapshot().unwrap();
    assert_eq!(snapshot.inside["list"][0]["label"], json!("Buy milk"));
}

// FR-AUTO-040 (DR-0068 (h)): a label in the root is plain text already
// and is read as it is, never through the HTML reader; a local edit of
// it is a change of the entry's label, with what it showed before, and
// a change of its formatting alone is none.
#[test]
fn a_root_label_is_read_as_its_text_and_its_changes_are_tracked() {
    let labels = json!({
        "name": "Labels",
        "context": {
            "tasks": tasks_list(),
            "note": { "kind": "property", "name": "Note", "type": "string" }
        },
        "when": [{ "kind": "changed", "handle": "tasks.label" }],
        "then": [{
            "kind": "set",
            "handle": "note",
            "value": "tasks.reduce(|all, t| all + t.label + \";\", \"\")"
        }]
    });
    // An entry's label is plain text: markup in it is characters.
    let mut device = checklist_device(
        &[entry("e1", "a &amp; <b>", false), entry("e2", "Two", false)],
        &[("a1", labels)],
    );
    assert!(device.take_local_changes().is_empty());
    assert_eq!(field_of(&device, "e1", "label"), Some(json!("a &amp; <b>")));
    // Another device's second label of it: not read, no change.
    let update = peer_labels(&device, |txn, root| {
        push_label(txn, root, "e1", &[("Other", false)]);
    });
    device.merge_trusted_update(&update).unwrap();
    assert!(device.take_local_changes().is_empty());
    assert_eq!(field_of(&device, "e1", "label"), Some(json!("a &amp; <b>")));

    // This device's typing in it: a change of the label, plain before.
    let typing = peer_labels(&device, |txn, _| {
        use yrs::{Text as _, XmlFragment as _};
        let label = label_element(&*txn, "e1").unwrap();
        let doc = label_doc(&*txn, &label).unwrap();
        let Some(yrs::XmlOut::Element(paragraph)) = doc.get(&*txn, 0) else {
            panic!("the label holds a paragraph");
        };
        let Some(yrs::XmlOut::Text(text)) = paragraph.get(&*txn, 0) else {
            panic!("the paragraph holds text");
        };
        text.push(txn, " now");
    });
    device.merge_local_update(&typing).unwrap();
    let mut changes = device.take_local_changes();
    assert_eq!(
        changes.labels,
        BTreeMap::from([("e1".to_owned(), Some("a &amp; <b>".to_owned()))])
    );
    assert_eq!(
        device.run_automations_for(&mut changes, NOW),
        [ran("a1", "Labels", &["Note"])]
    );
    // Exactly its characters, markup included: no HTML reader.
    assert_eq!(
        property(&device, "Note").unwrap()["value"],
        json!("a &amp; <b> now;Two;")
    );

    // Its formatting alone: what a run reads is the same.
    let bold = peer_labels(&device, |txn, _| {
        use yrs::{Text as _, XmlFragment as _};
        let label = label_element(&*txn, "e1").unwrap();
        let doc = label_doc(&*txn, &label).unwrap();
        let Some(yrs::XmlOut::Element(paragraph)) = doc.get(&*txn, 0) else {
            panic!("the label holds a paragraph");
        };
        let Some(yrs::XmlOut::Text(text)) = paragraph.get(&*txn, 0) else {
            panic!("the paragraph holds text");
        };
        let marks: yrs::types::Attrs = [(Arc::from("b"), any(&json!({})))].into_iter().collect();
        text.format(txn, 0, 1, marks);
    });
    device.merge_local_update(&bold).unwrap();
    assert!(device.run_triggered_automations(NOW).is_empty());
}

// FR-AUTO-040, FR-CHECK-081 (DR-0068 (h)): an automation writes plain
// text over a rich label, so the bold outside the change stays; the
// text it already shows writes nothing; a label still in its field is
// moved into the root and the field removed, in one update.
#[test]
fn an_automation_writes_plain_text_over_a_rich_label() {
    let mut device = labelled_device(&[("e1", BUY_MILK), ("e2", "Two")], &[]);
    let write = |block: &str, text: &str| planrs_automation::Write {
        document: None,
        block: Some(block.into()),
        property: "label".into(),
        value: Some(json!(text)),
        append_entry: false,
        replace_checklist: false,
        replace_table: false,
        append_comment: false,
        set_poll_closed: false,
    };
    assert_eq!(
        device
            .write_automation_properties(&[write("e1", "Buy milk")], 0)
            .unwrap(),
        Vec::<usize>::new()
    );
    let before = recorded(&device);
    assert_eq!(
        device
            .write_automation_properties(
                &[write("e1", "Please buy milk"), write("e2", "Two & <three>")],
                0
            )
            .unwrap(),
        [0, 1]
    );
    assert_eq!(recorded(&device), before + 1, "one update");
    assert_eq!(
        labels_tree(&device),
        stored_tree(&json!([
            {
                "element": "label",
                "attrs": { "id": "e1" },
                "children": [{ "element": "doc", "children": [{
                    "element": "p",
                    "children": [{ "text": [
                        { "insert": "Please buy " },
                        { "insert": "milk", "attributes": { "b": {} } }
                    ] }]
                }] }]
            },
            {
                "element": "label",
                "attrs": { "id": "e2" },
                "children": [{ "element": "doc", "children": [{
                    "element": "p",
                    "children": [{ "text": [{ "insert": "Two & <three>" }] }]
                }] }]
            }
        ]))
    );
    assert_eq!(
        field_of(&device, "e2", "label"),
        Some(json!("Two & <three>"))
    );
    let txn = device.doc.transact();
    assert!(device.fields.get(&txn, "e2|label").is_none());
    drop(txn);

    // FR-CHECK-083: a label holding what the format does not list (an
    // embed) is written nothing, and the run's write refused whole.
    let misfit = peer_labels(&device, |txn, _| {
        use yrs::{Text as _, XmlFragment as _};
        let label = label_element(&*txn, "e1").unwrap();
        let doc = label_doc(&*txn, &label).unwrap();
        let Some(yrs::XmlOut::Element(paragraph)) = doc.get(&*txn, 0) else {
            panic!("the label holds a paragraph");
        };
        let Some(yrs::XmlOut::Text(text)) = paragraph.get(&*txn, 0) else {
            panic!("the paragraph holds text");
        };
        text.insert_embed(txn, 1, Any::Bool(true));
    });
    device.merge_trusted_update(&misfit).unwrap();
    let state = device.state_vector();
    assert!(matches!(
        device.write_automation_properties(&[write("e2", "Deux"), write("e1", "Other")], 0),
        Err(CrdtError::InvalidAutomation(_))
    ));
    assert_eq!(device.state_vector(), state);
    assert_eq!(
        field_of(&device, "e2", "label"),
        Some(json!("Two & <three>"))
    );
}

// DR-0068 (settled with package 4a): a bridge write that fails part way
// discards the whole write, the run's other writes included, and the
// document stays usable.
#[test]
fn a_label_write_that_fails_part_way_is_discarded() {
    let mut device = checklist_device(&[entry("e1", "One", false)], &[]);
    let state = device.state_vector();
    let writes = [
        planrs_automation::Write {
            document: None,
            block: None,
            property: "Note".into(),
            value: Some(json!("x")),
            append_entry: false,
            replace_checklist: false,
            replace_table: false,
            append_comment: false,
            set_poll_closed: false,
        },
        planrs_automation::Write {
            document: None,
            block: Some("e1".into()),
            property: "label".into(),
            value: Some(json!("Two")),
            append_entry: false,
            replace_checklist: false,
            replace_table: false,
            append_comment: false,
            set_poll_closed: false,
        },
    ];
    PANIC_WHILE_WRITING_LABEL.with(|panic| panic.set(true));
    let failed = device.write_automation_properties(&writes, 0);
    PANIC_WHILE_WRITING_LABEL.with(|panic| panic.set(false));
    assert!(matches!(failed, Err(CrdtError::InvalidAutomation(_))));
    assert_eq!(device.state_vector(), state);
    assert_eq!(field_of(&device, "e1", "label"), Some(json!("One")));
    assert_eq!(property(&device, "Note"), None);
    assert_eq!(
        device.write_automation_properties(&writes, 0).unwrap(),
        [0, 1]
    );
    assert_eq!(field_of(&device, "e1", "label"), Some(json!("Two")));
}

// DR-0068 (g): a child of the labels root, or of a label, that is no
// element (a foreign client's value or map) hides no label and no
// `doc` after it, and a removal counts it among the root's places.
#[test]
fn a_foreign_child_hides_no_label() {
    let mut device = unlabelled_device(&[entry("e1", "One", false), entry("e2", "Two", false)]);
    let update = peer_labels(&device, |txn, root| {
        AsRef::<ArrayRef>::as_ref(root).insert(txn, 0, Any::Bool(true));
        push_label(txn, root, "e1", &[("Uno", false)]);
        push_label(txn, root, "e2", &[("Dos", false)]);
        let label = label_element(&*txn, "e2").unwrap();
        AsRef::<ArrayRef>::as_ref(AsRef::<yrs::XmlFragmentRef>::as_ref(&label)).insert(
            txn,
            0,
            yrs::MapPrelim::from([("k", 1)]),
        );
    });
    device.merge_trusted_update(&update).unwrap();
    assert_eq!(field_of(&device, "e1", "label"), Some(json!("Uno")));
    assert_eq!(field_of(&device, "e2", "label"), Some(json!("Dos")));
    device.remove_block_trees(&["e1".into()]).unwrap();
    let txn = device.doc.transact();
    let root = txn.get_xml_fragment(LABELS_ROOT).unwrap();
    let children = rich_text_bridge::children_of(&root, &txn);
    assert_eq!(children.len(), 2);
    assert!(matches!(children[0], yrs::Out::Any(Any::Bool(true))));
    assert_eq!(
        label_elements(&txn)
            .into_iter()
            .map(|(id, _)| id)
            .collect::<Vec<_>>(),
        ["e2"]
    );
}

// DR-0068 5c: a write that writes no label runs in a plain transaction,
// which a panic commits as it unwinds: the document stays usable.
#[test]
fn a_panic_in_an_unguarded_write_leaves_the_document_usable() {
    let mut device = checklist_device(&three_entries(), &[]);
    PANIC_WHILE_WRITING_BLOCK.with(|panic| panic.set(true));
    // A block that is no entry writes no label.
    let panicked = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        device.add_block(
            &json!({ "id": "t4", "type": "text", "value": "" }),
            None,
            None,
        )
    }));
    PANIC_WHILE_WRITING_BLOCK.with(|panic| panic.set(false));
    assert!(panicked.is_err());
    // The next transaction is not blocked by one left open.
    device
        .add_block(&entry("e5", "Five", false), None, Some("list"))
        .unwrap();
    assert_eq!(field_of(&device, "e5", "label"), Some(json!("Five")));
}

// DR-0068 (settled with package 4a): a guarded write that panics part
// way, outside the bridge too, is discarded whole and the document
// stays usable.
#[test]
fn a_panic_in_a_guarded_add_discards_it() {
    let mut device = checklist_device(&three_entries(), &[]);
    let state = device.state_vector();
    let labels = labels_tree(&device);
    PANIC_WHILE_WRITING_BLOCK.with(|panic| panic.set(true));
    let failed = device.add_block(&entry("e4", "Four", false), None, Some("list"));
    PANIC_WHILE_WRITING_BLOCK.with(|panic| panic.set(false));
    assert!(failed.is_err());
    assert_eq!(device.state_vector(), state);
    assert_eq!(device.block("e4").unwrap(), None);
    assert_eq!(labels_tree(&device), labels);
    device
        .add_block(&entry("e4", "Four", false), None, Some("list"))
        .unwrap();
    assert_eq!(field_of(&device, "e4", "label"), Some(json!("Four")));
}

// DR-0068 (settled with package 4a), FR-AUTO-087: a discarded write
// keeps what the copy held beside its document: its own changes made
// before (taken in first), the entries it compares to, its labels'
// projection, the page it was declared, and its recording.
#[test]
fn a_discarded_write_keeps_the_copys_own_state() {
    let mut device = checklist_device(&three_entries(), &[]);
    let page = "01a24223-0aeb-76e9-8b37-c011d5f64fcc";
    device.declare_page(page).unwrap();
    device
        .set_block_fields("e1", &json!({ "checked": true }))
        .unwrap();
    let recorded_before = recorded(&device);
    PANIC_WHILE_WRITING_BLOCK.with(|panic| panic.set(true));
    let failed = device.add_block(&entry("e4", "Four", false), None, Some("list"));
    PANIC_WHILE_WRITING_BLOCK.with(|panic| panic.set(false));
    assert!(failed.is_err());
    assert_eq!(recorded(&device), recorded_before);
    assert_eq!(device.page.as_deref(), Some(page));
    device
        .add_block(&entry("e4", "Four", false), None, Some("list"))
        .unwrap();
    assert_eq!(recorded(&device), recorded_before + 1);
    let changes = device.take_local_changes();
    // The change made before the discarded write.
    assert!(changes.fields["e1"].contains_key("checked"));
    // The entries before, from the view kept through the discard.
    assert_eq!(
        changes.inside["list"]
            .iter()
            .map(|entry| entry.id.as_str())
            .collect::<Vec<_>>(),
        ["e1", "e2", "e3"]
    );
    // The label made, from the projection kept through the discard.
    assert_eq!(changes.labels, BTreeMap::from([("e4".to_owned(), None)]));
}

// DR-0068 (h): a `label` with no `id` names no entry; one with no `doc`
// shows no text, and a write over it adds its `doc`.
#[test]
fn a_label_without_an_id_or_a_doc() {
    use yrs::{Xml as _, XmlElementPrelim, XmlFragment as _};
    let mut device = checklist_device(&[entry("e1", "One", false), entry("e2", "Two", false)], &[]);
    let update = peer_labels(&device, |txn, root| {
        let nameless = root.insert(txn, 0, XmlElementPrelim::empty(LABEL_ELEMENT));
        nameless.insert(txn, 0, XmlElementPrelim::empty(LABEL_DOC_ELEMENT));
        let bare = root.insert(txn, 1, XmlElementPrelim::empty(LABEL_ELEMENT));
        bare.insert_attribute(txn, LABEL_ID_ATTR, "e1");
    });
    device.merge_trusted_update(&update).unwrap();
    assert_eq!(field_of(&device, "e1", "label"), Some(json!("")));
    assert_eq!(field_of(&device, "e2", "label"), Some(json!("Two")));
    let write = planrs_automation::Write {
        document: None,
        block: Some("e1".into()),
        property: "label".into(),
        value: Some(json!("Uno")),
        append_entry: false,
        replace_checklist: false,
        replace_table: false,
        append_comment: false,
        set_poll_closed: false,
    };
    assert_eq!(
        device.write_automation_properties(&[write], 0).unwrap(),
        [0]
    );
    assert_eq!(field_of(&device, "e1", "label"), Some(json!("Uno")));
    let txn = device.doc.transact();
    let label = label_element(&txn, "e1").unwrap();
    let docs = rich_text_bridge::children_of(AsRef::<yrs::XmlFragmentRef>::as_ref(&label), &txn);
    assert_eq!(docs.len(), 1);
}

// FR-CHECK-085, FR-CHECK-086, FR-CHECK-083 (DR-0068 (h)): an entry
// added under an id the root already has a label for takes that label:
// its text written over it when it names one, kept when it names
// none, and no second label made; a label the format does not list
// refuses the add before anything is written.
#[test]
fn an_entry_added_under_an_id_with_a_label_takes_it() {
    let mut device = checklist_device(&[], &[]);
    let update = peer_labels(&device, |txn, root| {
        use yrs::{Text as _, XmlFragment as _};
        push_label(txn, root, "e4", &[("Old ", false), ("bold", true)]);
        push_label(txn, root, "e5", &[("Keep", false)]);
        push_label(txn, root, "e6", &[("Odd", false)]);
        let label = label_element(&*txn, "e6").unwrap();
        let doc = label_doc(&*txn, &label).unwrap();
        let Some(yrs::XmlOut::Element(paragraph)) = doc.get(&*txn, 0) else {
            panic!("the label holds a paragraph");
        };
        let Some(yrs::XmlOut::Text(text)) = paragraph.get(&*txn, 0) else {
            panic!("the paragraph holds text");
        };
        text.insert_embed(txn, 1, Any::Bool(true));
    });
    device.merge_trusted_update(&update).unwrap();
    device
        .add_blocks(&[
            NewBlock {
                block: entry("e4", "New bold", false),
                parent: Some("list".into()),
                before: None,
                label: None,
            },
            NewBlock {
                block: json!({ "id": "e5", "type": "entry", "checked": false }),
                parent: Some("list".into()),
                before: None,
                label: None,
            },
        ])
        .unwrap();
    assert_eq!(field_of(&device, "e4", "label"), Some(json!("New bold")));
    assert_eq!(field_of(&device, "e5", "label"), Some(json!("Keep")));
    let ids: Vec<String> = label_elements(&device.doc.transact())
        .into_iter()
        .map(|(id, _)| id)
        .collect();
    assert_eq!(ids, ["e4", "e5", "e6"]);
    // Only the changed range was written: the bold stays.
    assert_eq!(
        labels_tree(&device)[..1],
        stored_tree(&json!([{
            "element": "label",
            "attrs": { "id": "e4" },
            "children": [{ "element": "doc", "children": [{
                "element": "p",
                "children": [{ "text": [
                    { "insert": "New " },
                    { "insert": "bold", "attributes": { "b": {} } }
                ] }]
            }] }]
        }]))[..]
    );
    // A misfit label refuses the add whole, before anything is written.
    let state = device.state_vector();
    assert!(matches!(
        device.add_block(&entry("e6", "X", false), None, Some("list")),
        Err(CrdtError::InvalidSnapshot(_))
    ));
    assert_eq!(device.state_vector(), state);
    assert_eq!(device.block("e6").unwrap(), None);
}

// FR-CHECK-085 (DR-0068 (h)): adding an entry makes its label in the
// same update: empty, as the `labels-label` fixture's second label,
// when it names no text, and holding its text otherwise, with no field.
#[test]
fn an_added_entry_holds_its_label_in_the_same_update() {
    let mut device = checklist_device(&[], &[]);
    let mut other = CrdtDocument::restore(&device.encode_state(), &[]).unwrap();
    let before = recorded(&device);
    device
        .add_blocks(&[
            NewBlock {
                block: json!({ "id": "e1", "type": "entry", "checked": false }),
                parent: Some("list".into()),
                before: None,
                label: None,
            },
            NewBlock {
                block: entry("e2", "Two", false),
                parent: Some("list".into()),
                before: None,
                label: None,
            },
        ])
        .unwrap();
    assert_eq!(recorded(&device), before + 1, "one update");
    let fixture: Value = serde_json::from_str(
        &std::fs::read_to_string(
            std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("../../fixtures/rich-text/v1/labels-label.stored.json"),
        )
        .unwrap(),
    )
    .unwrap();
    let mut empty = fixture[1].clone();
    empty["attrs"]["id"] = json!("e1");
    let tree = labels_tree(&device);
    assert_eq!(tree[..1], stored_tree(&json!([empty]))[..]);
    assert_eq!(field_of(&device, "e2", "label"), Some(json!("Two")));
    let txn = device.doc.transact();
    assert!(device.fields.get(&txn, "e2|label").is_none());
    drop(txn);
    // Another copy that takes the one update holds both labels.
    let update = device.take_recorded_update().unwrap();
    other.apply_update(&update).unwrap();
    assert_eq!(labels_tree(&other), tree);
    assert_eq!(field_of(&other, "e1", "label"), Some(json!("")));
}

// FR-CHECK-080 (DR-0068 5d-1): the undo of a removal adds the entry
// back with its label's rich text, read before the removal, in one
// update: the label comes back as it was, bold included.
#[test]
fn an_entry_put_back_takes_its_label_s_rich_text() {
    let mut device = unlabelled_device(&[entry("e1", "One", false), entry("e2", "Two", false)]);
    let update = peer_labels(&device, |txn, root| {
        push_label(txn, root, "e1", &[("Buy ", false), ("milk", true)]);
        push_label(txn, root, "e2", &[("Two", false)]);
    });
    device.merge_trusted_update(&update).unwrap();
    let before = labels_tree(&device);
    let read = device.block("e1").unwrap().unwrap();
    let xml = device.label_rich_text("e1").unwrap();
    assert!(xml.starts_with("<rich-text v=\"1\">"), "{xml}");
    assert_eq!(device.label_rich_text("gone"), None, "no label in the root");
    device.remove_block_trees(&["e1".into()]).unwrap();
    assert_eq!(device.label_rich_text("e1"), None);

    let recorded_before = recorded(&device);
    device
        .add_blocks(&[NewBlock {
            block: read,
            parent: Some("list".into()),
            before: Some("e2".into()),
            label: Some(xml.clone()),
        }])
        .unwrap();
    assert_eq!(recorded(&device), recorded_before + 1, "one update");
    // The label comes back last in the root, where its place means
    // nothing to a reader, as it was.
    let mut after = labels_tree(&device);
    after.rotate_left(1);
    assert_eq!(after, before);
    assert_eq!(device.label_rich_text("e1"), Some(xml));
    assert_eq!(field_of(&device, "e1", "label"), Some(json!("Buy milk")));
    let txn = device.doc.transact();
    assert!(device.fields.get(&txn, "e1|label").is_none());
}

// DR-0068 5d-1: a label handed with an add is its rich text when it is a
// `<rich-text v="1">` document and plain text otherwise, in place of the
// text the entry's `label` names, and no field is stored.
#[test]
fn an_entry_added_with_a_label_writes_it_over_the_named_text() {
    let mut device = checklist_device(&[], &[]);
    let add = |device: &mut CrdtDocument, id: &str, label: &str| {
        device
            .add_blocks(&[NewBlock {
                block: entry(id, "Field", false),
                parent: Some("list".into()),
                before: None,
                label: Some(label.into()),
            }])
            .unwrap();
    };
    add(
        &mut device,
        "e1",
        "<rich-text v=\"1\"><p>Rich</p></rich-text>",
    );
    assert_eq!(field_of(&device, "e1", "label"), Some(json!("Rich")));
    {
        let txn = device.doc.transact();
        assert!(device.fields.get(&txn, "e1|label").is_none());
    }
    add(&mut device, "e2", "<b>not markup</b>");
    assert_eq!(
        field_of(&device, "e2", "label"),
        Some(json!("<b>not markup</b>"))
    );
    assert_eq!(
        device
            .label_rich_text("e2")
            .map(|xml| xml.contains("&lt;b&gt;")),
        Some(true)
    );
}

// FR-CHECK-100 (DR-0068 5d-2): an entry's `label` written as a field is
// written as plain text over its label, storing no field; `null` empties
// it, and a value that is no text changes nothing.
#[test]
fn a_label_written_as_a_field_is_written_over_the_label() {
    let mut device = labelled_device(&[("e1", BUY_MILK)], &[]);
    assert!(
        device
            .set_block_fields("e1", &json!({ "label": "Buy oat milk" }))
            .unwrap()
    );
    assert_eq!(
        field_of(&device, "e1", "label"),
        Some(json!("Buy oat milk"))
    );
    // Only the changed range: the bold word keeps its mark.
    assert!(
        device
            .label_rich_text("e1")
            .unwrap()
            .contains("<b>milk</b>")
    );
    assert!(
        device
            .patch_block("e1", &json!({ "label": "Milk" }))
            .unwrap()
    );
    assert_eq!(field_of(&device, "e1", "label"), Some(json!("Milk")));
    let state = device.state_vector();
    device
        .set_block_fields("e1", &json!({ "label": 7 }))
        .unwrap();
    assert_eq!(device.state_vector(), state, "no text writes nothing");
    device
        .set_block_fields("e1", &json!({ "label": null }))
        .unwrap();
    assert_eq!(field_of(&device, "e1", "label"), Some(json!("")));
    let txn = device.doc.transact();
    assert!(device.fields.get(&txn, "e1|label").is_none());
}

// FR-CHECK-080 (DR-0068 (h)): removing entries removes every label
// naming them in the same update, with no flag needed; a removed
// checklist takes its entries' labels.
#[test]
fn removing_an_entry_removes_its_label_in_the_same_update() {
    let mut device = unlabelled_device(&[entry("e1", "One", false), entry("e2", "Two", false)]);
    let update = peer_labels(&device, |txn, root| {
        push_label(txn, root, "e1", &[("One", false)]);
        push_label(txn, root, "e2", &[("Two", false)]);
        push_label(txn, root, "e1", &[("Copy", false)]);
    });
    device.merge_trusted_update(&update).unwrap();
    let before = recorded(&device);
    assert_eq!(device.remove_block_trees(&["e1".into()]).unwrap(), 1);
    assert_eq!(recorded(&device), before + 1, "one update");
    assert_eq!(
        label_elements(&device.doc.transact())
            .into_iter()
            .map(|(id, _)| id)
            .collect::<Vec<_>>(),
        ["e2"]
    );
    device.remove_block_trees(&["list".into()]).unwrap();
    assert!(label_elements(&device.doc.transact()).is_empty());
}

// FR-COLLAB-039 (DR-0068 (h)): a mention in a label in the root names
// its member, as one in a field's HTML does.
#[test]
fn a_mention_in_a_root_label_is_found() {
    use yrs::{Xml as _, XmlElementPrelim, XmlFragment as _};
    let mut device = checklist_device(&[entry("e1", "One", false)], &[]);
    let update = peer_labels(&device, |txn, root| {
        push_label(txn, root, "e1", &[("Ask ", false)]);
        let label = label_element(&*txn, "e1").unwrap();
        let doc = label_doc(&*txn, &label).unwrap();
        let Some(yrs::XmlOut::Element(paragraph)) = doc.get(&*txn, 0) else {
            panic!("the label holds a paragraph");
        };
        let mention = paragraph.insert(txn, 1, XmlElementPrelim::empty(MENTION_NODE));
        mention.insert_attribute(txn, MENTION_USER_ATTR, "ann");
    });
    device.merge_trusted_update(&update).unwrap();
    assert!(device.mentioned_members().contains("ann"));
}
