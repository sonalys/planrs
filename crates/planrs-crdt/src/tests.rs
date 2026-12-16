mod automations;
mod blocks;
mod canvas;
mod core;
mod labels;
mod notifications;
mod sync;
mod tables;
mod traces;

use std::collections::{BTreeMap, BTreeSet};

use serde_json::{Value, json};
use yrs::{
    Any, Array, Doc, Map, MapRef, ReadTxn, StateVector, Transact, Update, WriteTxn,
    updates::decoder::Decode,
};

use crate::blocks::field_key;
use crate::labels::{
    LABEL_DOC_ELEMENT, LABEL_ELEMENT, LABEL_ID_ATTR, label_doc, label_element, label_elements,
    remove_labels,
};
#[cfg(feature = "server")]
use crate::shape::SHAPE_DEFINITION;
use crate::*;

fn note_document() -> CrdtDocument {
    let mut document = CrdtDocument::new();
    document
        .define_shape(
            "note".into(),
            BTreeMap::from([("title".into(), SectionType::String)]),
        )
        .unwrap();
    document
}
fn body_text(peer: &Doc) -> yrs::XmlTextRef {
    use yrs::XmlFragment as _;
    let fragment = peer.get_or_insert_xml_fragment("text:body");
    let existing = fragment.get(&peer.transact(), 0);
    match existing {
        Some(yrs::XmlOut::Text(text)) => text,
        _ => fragment.insert(&mut peer.transact_mut(), 0, yrs::XmlTextPrelim::new("")),
    }
}

fn raw_peer(server: &CrdtDocument) -> (Doc, MapRef) {
    let peer = Doc::new();
    let sections = peer.get_or_insert_map(SECTIONS_ROOT);
    peer.transact_mut()
        .apply_update(Update::decode_v1(&server.encode_state()).unwrap())
        .unwrap();
    (peer, sections)
}
#[cfg(feature = "server")]
fn apply_delta(server: &mut CrdtDocument, update: &[u8]) -> Result<Option<Vec<u8>>, CrdtError> {
    server.apply_update_and_encode_delta(decode_update(update)?)
}
fn id_ranges(set: &yrs::IdSet) -> BTreeMap<u64, Vec<std::ops::Range<u32>>> {
    set.iter()
        .map(|(client, ranges)| {
            let mut sorted = ranges.iter().cloned().collect::<Vec<_>>();
            sorted.sort_unstable_by_key(|range| range.start);
            let mut merged: Vec<std::ops::Range<u32>> = Vec::new();
            for range in sorted {
                match merged.last_mut() {
                    Some(last) if range.start <= last.end => last.end = last.end.max(range.end),
                    _ => merged.push(range),
                }
            }
            (client.get(), merged)
        })
        .filter(|(_, ranges)| !ranges.is_empty())
        .collect()
}

type Held = (
    StateVector,
    BTreeMap<u64, Vec<std::ops::Range<u32>>>,
    CrdtSnapshot,
);
fn held(document: &CrdtDocument) -> Held {
    (
        document.state_vector(),
        id_ranges(
            Update::decode_v1(&document.encode_state())
                .unwrap()
                .delete_set(),
        ),
        document.snapshot().unwrap(),
    )
}
fn synced_pair(blocks: &Value) -> (CrdtDocument, CrdtDocument) {
    let mut left = CrdtDocument::new();
    left.set_page_blocks(blocks).unwrap();
    let right = CrdtDocument::restore(&left.encode_state(), &[]).unwrap();
    (left, right)
}
fn sync(left: &mut CrdtDocument, right: &mut CrdtDocument) {
    let (from_left, from_right) = (left.encode_state(), right.encode_state());
    left.apply_update(&from_right).unwrap();
    right.apply_update(&from_left).unwrap();
}
fn entry(id: &str, label: &str, checked: bool) -> Value {
    json!({ "id": id, "type": "entry", "checked": checked, "label": label, "indent": 0 })
}
fn checklist_pair(entries: &[Value]) -> (CrdtDocument, CrdtDocument) {
    let (mut left, _) = synced_pair(&json!([
        { "id": "a", "type": "text", "value": "" },
        { "id": "list", "type": "checklist" },
        { "id": "b", "type": "text", "value": "" },
    ]));
    let added = left
        .add_blocks(
            &entries
                .iter()
                .map(|block| NewBlock {
                    block: block.clone(),
                    parent: Some("list".into()),
                    before: None,
                    label: None,
                })
                .collect::<Vec<_>>(),
        )
        .unwrap();
    assert_eq!(added, entries.len());
    let right = CrdtDocument::restore(&left.encode_state(), &[]).unwrap();
    (left, right)
}

fn inside_ids(document: &CrdtDocument, parent: &str) -> Vec<String> {
    document
        .blocks_inside(parent)
        .unwrap()
        .iter()
        .map(|block| block["id"].as_str().unwrap().to_owned())
        .collect()
}

thread_local! {
    pub(crate) static PANIC_WHILE_APPLYING: std::cell::Cell<bool> =
        const { std::cell::Cell::new(false) };
    pub(crate) static PANIC_WHILE_WRITING_LABEL: std::cell::Cell<bool> =
        const { std::cell::Cell::new(false) };
    pub(crate) static PANIC_WHILE_WRITING_BLOCK: std::cell::Cell<bool> =
        const { std::cell::Cell::new(false) };
}

fn title(value: &str) -> SetSection {
    SetSection {
        section: "title".into(),
        value: json!(value),
    }
}

fn count(value: Value) -> SetSection {
    SetSection {
        section: "count".into(),
        value,
    }
}

fn property(document: &CrdtDocument, name: &str) -> Option<Value> {
    document.get_properties().unwrap().get(name).cloned()
}

const NOW: i64 = 1_796_299_200_000;
fn tasks_list() -> Value {
    json!({
        "kind": "list",
        "block": "list",
        "in_page": true,
        "fields": {
            "checked": { "name": "checked", "type": "boolean" },
            "label": { "name": "label", "type": "string" }
        },
        "source": { "kind": "checklist", "label": "Tasks" }
    })
}
fn progress() -> Value {
    json!({
        "name": "Progress",
        "context": {
            "tasks": tasks_list(),
            "progress": { "kind": "property", "name": "Progress", "type": "integer" }
        },
        "when": [{ "kind": "changed", "handle": "tasks.checked" }],
        "then": [{
            "kind": "set",
            "handle": "progress",
            "value": "tasks.count(|t| t.checked) * 100 / max(tasks.count(), 1)"
        }]
    })
}
fn three_entries() -> Vec<Value> {
    vec![
        entry("e1", "Plan", false),
        entry("e2", "Build", true),
        entry("e3", "Ship", false),
    ]
}
fn checklist_device(entries: &[Value], automations: &[(&str, Value)]) -> CrdtDocument {
    let (mut device, _) = checklist_pair(entries);
    for (id, automation) in automations {
        device.set_automation(id, automation).unwrap();
    }
    let mut device = CrdtDocument::restore(&device.encode_state(), &[]).unwrap();
    device.enable_update_recording();
    device
}
fn field_of(document: &CrdtDocument, id: &str, field: &str) -> Option<Value> {
    document
        .block(id)
        .unwrap()
        .and_then(|block| block.get(field).cloned())
}

fn integer(value: i64) -> Value {
    json!({ "type": "integer", "value": value })
}

fn ran(automation: &str, name: &str, changed: &[&str]) -> AutomationRun {
    AutomationRun {
        automation: automation.into(),
        name: name.into(),
        result: AutomationResult::Ran {
            changed: changed.iter().map(|label| (*label).to_owned()).collect(),
            made: vec![],
        },
    }
}
fn welcome() -> Value {
    json!({
        "name": "Welcome",
        "context": {
            "tasks": tasks_list(),
            "note": { "kind": "property", "name": "Note", "type": "string" }
        },
        "when": [
            { "kind": "added", "handle": "tasks" },
            { "kind": "removed", "handle": "tasks" }
        ],
        "then": [{
            "kind": "set",
            "handle": "note",
            "value": "`${trigger.kind} ${(trigger.added + trigger.removed)[0].label}`"
        }]
    })
}

fn note(document: &CrdtDocument) -> Option<String> {
    property(document, "Note").and_then(|note| note["value"].as_str().map(str::to_owned))
}
fn peer_writes(document: &CrdtDocument, root: &str, entries: &[(&str, Any)]) -> Vec<u8> {
    let (peer, _) = raw_peer(document);
    let before = peer.transact().state_vector();
    {
        let mut txn = peer.transact_mut();
        let map = txn.get_or_insert_map(root);
        for (key, value) in entries {
            map.insert(&mut txn, *key, value.clone());
        }
    }
    peer.transact().encode_state_as_update_v1(&before)
}

fn any(value: &Value) -> Any {
    json_to_any(value).unwrap()
}
fn stores_text(document: &CrdtDocument, key: &str, text: &str) -> bool {
    matches!(
        document.fields.get(&document.doc.transact(), key),
        Some(yrs::Out::Any(Any::String(stored))) if &*stored == text
    )
}
const BUY_MILK: &str = "<rich-text v=\"1\"><p>Buy <b>milk</b></p></rich-text>";
fn recorded(document: &CrdtDocument) -> usize {
    document
        .update_recorder
        .as_ref()
        .map_or(0, UpdateRecorder::len)
}
