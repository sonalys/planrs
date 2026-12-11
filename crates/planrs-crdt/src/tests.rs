//! CRDT document requirements.
//!
//! - Page title and custom properties live in the reserved `properties`
//!   map, outside shaped sections. Each property is its own map entry, so
//!   concurrent/offline edits merge per key. Structural keys
//!   (`content_type`, `folder`, `parent`) are rejected and never enter the
//!   CRDT.
//! - A page body is a map of opaque blocks by id and a list of ids that
//!   orders them (DR-0058). Snapshot order is the list's, each id at its
//!   first place. The server does not interpret block contents.
//! - Section types are `string`, `number`, `boolean`, `array`, `reference`,
//!   `date`, `datetime_tz`, and `view`; `null` is not a type. Dates use
//!   `YYYY-MM-DD`, timezone-aware datetimes use RFC 3339.
//! - References use `{"$ref":"<document-uuid>"}` with an optional
//!   `section`/`sections`; the latest state is always referenced. A
//!   checklist annotation may also carry a small `indent` depth. Arrays
//!   contain scalars or reference annotations, not nested objects/arrays.
//!   Shape definitions are immutable.
//! - A `view` section declares a content type and the child sections it
//!   renders; its value is an array of reference annotations.
//! - Outgoing rich-text references are computed at runtime, not persisted as
//!   a page property.

mod automations;
mod blocks;
mod canvas;
mod core;
mod labels;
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

/// A peer that writes Yrs directly, without the validating API.
/// The text of a rich-text root of `peer`, made when there is none.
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

/// Applies update bytes as the server does and returns the delta.
#[cfg(feature = "server")]
fn apply_delta(server: &mut CrdtDocument, update: &[u8]) -> Result<Option<Vec<u8>>, CrdtError> {
    server.apply_update_and_encode_delta(decode_update(update)?)
}

/// The clock ranges of an id set per client, merged and in order, so
/// sets built differently compare equal.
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

/// What a document holds, comparable across documents: the entries of a
/// JSON map inside an encoded state are in no fixed order.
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

/// Two copies of one document that each hold what the other wrote.
fn synced_pair(blocks: &Value) -> (CrdtDocument, CrdtDocument) {
    let mut left = CrdtDocument::new();
    left.set_page_blocks(blocks).unwrap();
    let right = CrdtDocument::restore(&left.encode_state(), &[]).unwrap();
    (left, right)
}

/// Hands each copy what the other holds.
fn sync(left: &mut CrdtDocument, right: &mut CrdtDocument) {
    let (from_left, from_right) = (left.encode_state(), right.encode_state());
    left.apply_update(&from_right).unwrap();
    right.apply_update(&from_left).unwrap();
}

/// A checklist entry as the browser writes it, with its fields.
fn entry(id: &str, label: &str, checked: bool) -> Value {
    json!({ "id": id, "type": "entry", "checked": checked, "label": label, "indent": 0 })
}

/// A page with a text block, a checklist of the entries `entries`, and
/// another text block, and a second copy of it.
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
    /// Makes the next applied update panic where Yrs would.
    pub(crate) static PANIC_WHILE_APPLYING: std::cell::Cell<bool> =
        const { std::cell::Cell::new(false) };
    /// Makes the next label written through the bridge panic where
    /// Yrs would, after its changes are made (DR-0068 5c).
    pub(crate) static PANIC_WHILE_WRITING_LABEL: std::cell::Cell<bool> =
        const { std::cell::Cell::new(false) };
    /// Makes the next block written panic where Yrs would, after its
    /// record and fields are written (DR-0068 5c).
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

/// The checklist `list` of the page whole, as an automation's list.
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

/// Sets Progress to the share of ticked entries when a tick changes.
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

/// Plan, Build (ticked), and Ship.
fn three_entries() -> Vec<Value> {
    vec![
        entry("e1", "Plan", false),
        entry("e2", "Build", true),
        entry("e3", "Ship", false),
    ]
}

/// A device's copy of a page with the checklist `list` of `entries` and
/// `automations`, as it is once loaded: nothing of it left to run.
fn checklist_device(entries: &[Value], automations: &[(&str, Value)]) -> CrdtDocument {
    let (mut device, _) = checklist_pair(entries);
    for (id, automation) in automations {
        device.set_automation(id, automation).unwrap();
    }
    let mut device = CrdtDocument::restore(&device.encode_state(), &[]).unwrap();
    device.enable_update_recording();
    device
}

/// The field `field` of the block `id` as the document reads it.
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

/// Adds or removes an entry: sets Note to what it was and its label.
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

/// The update a peer makes by writing `entries` into the map `root` of
/// its copy of `document`, as any client may (DR-0067).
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

/// Whether the field `key` of `document` holds the text `text`, as
/// stored.
fn stores_text(document: &CrdtDocument, key: &str, text: &str) -> bool {
    matches!(
        document.fields.get(&document.doc.transact(), key),
        Some(yrs::Out::Any(Any::String(stored))) if &*stored == text
    )
}

/// The XML text form of a label of one paragraph: `Buy ` then `milk`
/// in bold.
const BUY_MILK: &str = "<rich-text v=\"1\"><p>Buy <b>milk</b></p></rich-text>";

/// How many updates `document` has recorded.
fn recorded(document: &CrdtDocument) -> usize {
    document
        .update_recorder
        .as_ref()
        .map_or(0, UpdateRecorder::len)
}
