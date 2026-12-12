//! Properties by id (DR-0068 (l)): the derived id against its frozen
//! vectors, the trim, the layout of each write, the tolerant reader, the
//! projection's order, conflicts in a fixed client order, and the cost of
//! reading.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use super::*;
use crate::{EMPTY_UPDATE, PROPERTIES_SECTION, UpdateRecorder};
use serde_json::json;
use yrs::{
    ArrayPrelim, DeepObservable, MapPrelim, MapRef, TextPrelim, WriteTxn, updates::decoder::Decode,
};

const PAGE: &str = "01a24223-0aeb-76e9-8b37-c011d5f64fcc";

/// What the by-id listing reads, by id.
fn listed(document: &CrdtDocument) -> Vec<PropertyById> {
    let mut listed = document.properties_by_id().unwrap();
    listed.sort_by(|left, right| left.id.cmp(&right.id));
    listed
}

fn listed_one(document: &CrdtDocument) -> PropertyById {
    let mut listed = listed(document);
    assert_eq!(listed.len(), 1, "{listed:?}");
    listed.remove(0)
}

fn names_entry(document: &CrdtDocument, id: &str) -> Option<Value> {
    let txn = document.doc.transact();
    document
        .property_names
        .get(&txn, id)
        .map(|entry| any_to_json(entry.to_json(&txn)).unwrap())
}

fn stored_value(document: &CrdtDocument, id: &str) -> Option<Value> {
    let txn = document.doc.transact();
    document
        .properties
        .get(&txn, id)
        .map(|value| any_to_json(value.to_json(&txn)).unwrap())
}

/// Writes a names entry as another writer could, whatever it holds.
fn write_names_entry(document: &CrdtDocument, id: &str, entry: Any) {
    document
        .property_names
        .insert(&mut document.doc.transact_mut(), id, entry);
}

fn write_value(document: &CrdtDocument, id: &str, value: &Value) {
    document.properties.insert(
        &mut document.doc.transact_mut(),
        id,
        json_to_any(value).unwrap(),
    );
}

fn copy(document: &CrdtDocument) -> CrdtDocument {
    let mut copy = CrdtDocument::new();
    copy.apply_update(&document.encode_state()).unwrap();
    copy
}

fn copy_as(document: &CrdtDocument, client: u64) -> CrdtDocument {
    let mut copy = CrdtDocument::with_client_id(client);
    copy.apply_update(&document.encode_state()).unwrap();
    copy
}

fn sync(left: &mut CrdtDocument, right: &mut CrdtDocument) {
    let left_state = left.encode_state();
    let right_state = right.encode_state();
    left.apply_update(&right_state).unwrap();
    right.apply_update(&left_state).unwrap();
}

/// The update `edit` makes on `document`, and how many transactions it
/// took.
fn update_of(
    document: &mut CrdtDocument,
    edit: impl FnOnce(&mut CrdtDocument) -> Result<(), CrdtError>,
) -> (Vec<u8>, usize) {
    document.enable_update_recording();
    document.clear_recorded_updates();
    edit(document).unwrap();
    let transactions = document
        .update_recorder
        .as_ref()
        .map_or(0, UpdateRecorder::len);
    (document.take_recorded_update().unwrap(), transactions)
}

// FR-COLLAB-066
#[test]
fn derived_ids_match_the_frozen_vectors() {
    assert_eq!(
        PROPERTY_ID_NAMESPACE,
        Uuid::new_v5(&Uuid::NAMESPACE_URL, b"urn:planrs:property-id")
    );
    assert_eq!(
        PROPERTY_ID_NAMESPACE.to_string(),
        "3bc97b97-d2d8-5c47-b0c6-48f98cb33459"
    );
    // Computed with Python's `uuid.uuid5(namespace, page + "\0" + name)`.
    for (page, name, id) in [
        (PAGE, "Status", "5245e52b-9e8c-5081-bc02-be34e58ea3c0"),
        (PAGE, "Due date", "e6933238-0b56-5552-8a95-f00e2601b76f"),
        (
            "0190a000-0000-7000-8000-000000000001",
            "Café ☕",
            "6c17236a-c227-5f29-b461-76377c53ae3c",
        ),
    ] {
        assert_eq!(derived_property_id(page, name).unwrap(), id, "{name}");
        assert!(is_property_id(id));
    }
    // The page id in any case, the name trimmed.
    assert_eq!(
        derived_property_id(&PAGE.to_uppercase(), "\u{FEFF} Status\u{0085}").unwrap(),
        "5245e52b-9e8c-5081-bc02-be34e58ea3c0"
    );
    for page in [
        "",
        "page",
        "{01a24223-0aeb-76e9-8b37-c011d5f64fcc}",
        "01a242230aeb76e98b37c011d5f64fcc",
    ] {
        assert!(matches!(
            derived_property_id(page, "Status"),
            Err(CrdtError::InvalidPageId(_))
        ));
    }
}

// FR-COLLAB-066, FR-PROP-100: one trim for create, rename, and comparison.
#[test]
fn a_name_is_trimmed_of_white_space_and_the_byte_order_mark_and_never_normalized() {
    let trimmed: Vec<char> = (0..=u32::from(char::MAX))
        .filter_map(char::from_u32)
        .filter(|character| character.is_whitespace() || *character == '\u{FEFF}')
        .collect();
    assert_eq!(trimmed, NAME_SPACE);
    assert_eq!(
        trim_property_name("\u{0085}\u{FEFF}\u{3000} A  b\t\n"),
        "A  b"
    );
    // Neither White_Space nor U+FEFF: kept.
    assert_eq!(trim_property_name("\u{200B}A\u{180E}"), "\u{200B}A\u{180E}");
    // Composed and decomposed é are two names, and two ids.
    assert_ne!(
        derived_property_id(PAGE, "Caf\u{E9}").unwrap(),
        derived_property_id(PAGE, "Cafe\u{301}").unwrap()
    );
    let mut document = CrdtDocument::new();
    document
        .create_property(PAGE, "Caf\u{E9}", &json!(1), 1)
        .unwrap();
    document
        .create_property(PAGE, "Cafe\u{301}", &json!(2), 2)
        .unwrap();
    assert!(matches!(
        document.create_property(PAGE, "\u{FEFF}Caf\u{E9}\u{0085}", &json!(3), 3),
        Err(CrdtError::PropertyNameTaken(_))
    ));
}

// FR-COLLAB-065, FR-COLLAB-072
#[test]
fn a_create_writes_its_names_entry_and_its_value_in_one_update() {
    let mut document = CrdtDocument::new();
    let before = document.encode_state();
    let mut id = String::new();
    let (update, transactions) = update_of(&mut document, |document| {
        id = document.create_property(PAGE, "  Status ", &json!("Open"), 1_700_000_000_000)?;
        Ok(())
    });
    assert_eq!(transactions, 1);
    assert_eq!(id, derived_property_id(PAGE, "Status").unwrap());
    assert_eq!(
        names_entry(&document, &id),
        Some(json!({ "name": "Status", "created": 1_700_000_000_000_i64 }))
    );
    assert_eq!(stored_value(&document, &id), Some(json!("Open")));
    // The update alone carries the property.
    let mut peer = CrdtDocument::new();
    peer.apply_update(&before).unwrap();
    peer.apply_update(&update).unwrap();
    assert_eq!(
        listed_one(&peer),
        PropertyById {
            id: id.clone(),
            name: "Status".into(),
            created: Some(1_700_000_000_000.0),
            value: json!("Open"),
        }
    );
    // `get_properties` is unchanged: it reads the root as stored.
    assert_eq!(peer.get_properties().unwrap()[&id], json!("Open"));
    // A clock no JavaScript number holds exactly stores no `created`.
    let other = document
        .create_property(PAGE, "Owner", &json!("x"), -1)
        .unwrap();
    assert_eq!(
        names_entry(&document, &other),
        Some(json!({ "name": "Owner" }))
    );
}

// FR-PROP-100
#[test]
fn a_create_and_a_rename_refuse_an_empty_a_reserved_and_a_shown_name() {
    let mut document = CrdtDocument::new();
    let status = document
        .create_property(PAGE, "Status", &json!(1), 1)
        .unwrap();
    let owner = document
        .create_property(PAGE, "Owner", &json!(2), 2)
        .unwrap();
    for name in ["", "  ", "\u{FEFF}"] {
        assert!(matches!(
            document.create_property(PAGE, name, &json!(0), 3),
            Err(CrdtError::EmptyName(_))
        ));
        assert!(matches!(
            document.rename_property(&status, name),
            Err(CrdtError::EmptyName(_))
        ));
    }
    for name in SYSTEM_PROPERTY_KEYS {
        assert!(matches!(
            document.create_property(PAGE, &format!(" {name} "), &json!(0), 3),
            Err(CrdtError::ReservedPropertyName(_))
        ));
        assert!(matches!(
            document.rename_property(&status, name),
            Err(CrdtError::ReservedPropertyName(_))
        ));
    }
    assert!(matches!(
        document.create_property(PAGE, "Owner\u{3000}", &json!(0), 3),
        Err(CrdtError::PropertyNameTaken(_))
    ));
    assert!(matches!(
        document.rename_property(&status, " Owner"),
        Err(CrdtError::PropertyNameTaken(_))
    ));
    // Its own name is no other's, and writes nothing.
    let (update, _) = update_of(&mut document, |document| {
        document.rename_property(&owner, "Owner ")
    });
    assert_eq!(update, EMPTY_UPDATE);
    assert!(matches!(
        document.rename_property("5245e52b-9e8c-5081-bc02-be34e58ea3c1", "X"),
        Err(CrdtError::UnknownProperty(_))
    ));
    assert!(matches!(
        document.set_property_value("title", &json!("x")),
        Err(CrdtError::UnknownProperty(_))
    ));
    assert!(matches!(
        document.remove_property_by_id("title"),
        Err(CrdtError::UnknownProperty(_))
    ));
    assert!(matches!(
        document.create_property("page", "Fine", &json!(0), 3),
        Err(CrdtError::InvalidPageId(_))
    ));
}

fn is_random_id(id: &str) -> bool {
    is_property_id(id) && Uuid::parse_str(id).unwrap().get_version_num() == 4
}

// FR-COLLAB-066, FR-PROP-090: a renamed property keeps the derived id taken.
#[test]
fn a_create_under_a_renamed_propertys_first_name_makes_another_property() {
    let mut document = CrdtDocument::new();
    let derived = derived_property_id(PAGE, "Status").unwrap();
    let status = document
        .create_property(PAGE, "Status", &json!("Open"), 1)
        .unwrap();
    assert_eq!(status, derived);
    document.rename_property(&status, "State").unwrap();
    let again = document
        .create_property(PAGE, "Status", &json!("New"), 2)
        .unwrap();
    assert_ne!(again, derived);
    assert!(is_random_id(&again));
    let listed = document.properties_by_id().unwrap();
    assert_eq!(listed.len(), 2);
    let renamed = listed
        .iter()
        .find(|property| property.id == derived)
        .unwrap();
    assert_eq!(
        (renamed.name.as_str(), &renamed.value),
        ("State", &json!("Open"))
    );
}

// FR-COLLAB-066, FR-PROP-098: the tombstone keeps the derived id taken.
#[test]
fn a_create_after_a_removal_makes_a_new_property() {
    let mut document = CrdtDocument::new();
    let removed = document
        .create_property(PAGE, "Status", &json!("Open"), 1)
        .unwrap();
    document.remove_property_by_id(&removed).unwrap();
    let again = document
        .create_property(PAGE, "Status", &json!("New"), 2)
        .unwrap();
    assert!(is_random_id(&again));
    assert_eq!(
        names_entry(&document, &removed),
        Some(json!({ "removed": true }))
    );
    // A write queued for the removed property lands under its id, where it
    // is never read, never in the new one.
    write_value(&document, &removed, &json!("Late"));
    let listed = listed_one(&document);
    assert_eq!((listed.id, listed.value), (again, json!("New")));
    assert_eq!(
        document.project_by_name().unwrap(),
        serde_json::Map::from_iter([("Status".to_owned(), json!("New"))])
    );
}

// FR-COLLAB-066: an entry readers skip still takes the id.
#[test]
fn a_create_beside_an_entry_readers_skip_draws_a_random_id() {
    let derived = derived_property_id(PAGE, "Status").unwrap();
    for entry in [
        Any::from(42),
        Any::Null,
        Any::from(HashMap::from([("name".to_owned(), Any::from("Status"))])),
        Any::from(HashMap::from([("removed".to_owned(), Any::Bool(true))])),
    ] {
        // No value beside it: it is not read, and the name is not shown.
        let mut document = CrdtDocument::new();
        write_names_entry(&document, &derived, entry.clone());
        assert!(listed(&document).is_empty());
        let id = document
            .create_property(PAGE, "Status", &json!(1), 1)
            .unwrap();
        assert!(is_random_id(&id), "{entry:?}");
        assert_eq!(listed_one(&document).id, id);
        // The entry stays as it was.
        let txn = document.doc.transact();
        assert_eq!(
            document.property_names.get(&txn, &derived),
            Some(Out::Any(entry))
        );
    }
}

// FR-COLLAB-070, FR-PROP-088
#[test]
fn a_rename_writes_only_its_names_entry_and_keeps_created() {
    let mut document = CrdtDocument::new();
    let id = document
        .create_property(PAGE, "Status", &json!("Open"), 5)
        .unwrap();
    // Unknown fields are kept as stored.
    let txn_entry = Any::from(HashMap::from([
        ("name".to_owned(), Any::from("Status")),
        ("created".to_owned(), Any::from(5)),
        ("colour".to_owned(), Any::from("red")),
    ]));
    write_names_entry(&document, &id, txn_entry);
    let mut peer = copy(&document);
    let (update, transactions) = update_of(&mut document, |document| {
        document.rename_property(&id, "State")
    });
    assert_eq!(transactions, 1);
    assert_eq!(
        names_entry(&document, &id),
        Some(json!({ "name": "State", "created": 5, "colour": "red" }))
    );
    let values_changed = Arc::new(AtomicBool::new(false));
    let observed = values_changed.clone();
    peer.properties
        .observe_deep("test_values", move |_txn, _events| {
            observed.store(true, Ordering::Relaxed);
        });
    peer.apply_update(&update).unwrap();
    assert!(!values_changed.load(Ordering::Relaxed));
    let renamed = listed_one(&peer);
    assert_eq!(
        (renamed.name.as_str(), renamed.created, renamed.value),
        ("State", Some(5.0), json!("Open"))
    );
    // A value write never writes the names entry.
    let names_changed = Arc::new(AtomicBool::new(false));
    let observed = names_changed.clone();
    peer.property_names
        .observe_deep("test_names", move |_txn, _events| {
            observed.store(true, Ordering::Relaxed);
        });
    let (update, _) = update_of(&mut document, |document| {
        document.set_property_value(&id, &json!("Done"))
    });
    peer.apply_update(&update).unwrap();
    assert!(!names_changed.load(Ordering::Relaxed));
    assert_eq!(listed_one(&peer).value, json!("Done"));
    // An unchanged value writes nothing.
    let (update, _) = update_of(&mut document, |document| {
        document.set_property_value(&id, &json!("Done"))
    });
    assert_eq!(update, EMPTY_UPDATE);
}

// NFR-RELIABILITY-040
#[test]
fn a_rename_update_does_not_grow_with_the_value() {
    let mut document = CrdtDocument::new();
    let small = document
        .create_property(PAGE, "Small", &json!("x"), 1)
        .unwrap();
    let large = document
        .create_property(PAGE, "Large", &json!("x".repeat(100_000)), 1)
        .unwrap();
    let (small_update, _) = update_of(&mut document, |document| {
        document.rename_property(&small, "Small 2")
    });
    let (large_update, _) = update_of(&mut document, |document| {
        document.rename_property(&large, "Large 2")
    });
    assert!(large_update.len() < 200, "{}", large_update.len());
    assert!(
        large_update.len().abs_diff(small_update.len()) <= 2,
        "{} against {}",
        large_update.len(),
        small_update.len()
    );
}

// FR-COLLAB-073, FR-COLLAB-071
#[test]
fn a_removal_leaves_a_tombstone_and_deletes_the_value_in_one_update() {
    let mut document = CrdtDocument::new();
    let id = document
        .create_property(PAGE, "Status", &json!("Open"), 1)
        .unwrap();
    let mut peer = copy(&document);
    let (update, transactions) = update_of(&mut document, |document| {
        document.remove_property_by_id(&id)
    });
    assert_eq!(transactions, 1);
    peer.apply_update(&update).unwrap();
    for copy in [&document, &peer] {
        assert_eq!(names_entry(copy, &id), Some(json!({ "removed": true })));
        assert_eq!(stored_value(copy, &id), None);
        assert!(listed(copy).is_empty());
    }
    // Removed, it takes no rename or value; removing it again writes
    // nothing.
    assert!(matches!(
        document.rename_property(&id, "State"),
        Err(CrdtError::UnknownProperty(_))
    ));
    assert!(matches!(
        document.set_property_value(&id, &json!(1)),
        Err(CrdtError::UnknownProperty(_))
    ));
    let (update, _) = update_of(&mut document, |document| {
        document.remove_property_by_id(&id)
    });
    assert_eq!(update, EMPTY_UPDATE);
}

// FR-COLLAB-071, FR-PROP-091, FR-PROP-095, FR-PROP-097
#[test]
fn only_a_property_both_roots_hold_under_its_id_is_read() {
    let document = CrdtDocument::new();
    let named = "0190a000-0000-7000-8000-00000000000a";
    let unnamed = "0190a000-0000-7000-8000-00000000000b";
    let read = "0190a000-0000-7000-8000-00000000000c";
    let upper = "0190A000-0000-7000-8000-00000000000D";
    let entry = |name: &str| Any::from(HashMap::from([("name".to_owned(), Any::from(name))]));
    write_names_entry(&document, named, entry("Named"));
    write_value(&document, unnamed, &json!("no name"));
    write_names_entry(&document, read, entry("Read"));
    write_value(&document, read, &json!("yes"));
    write_names_entry(&document, upper, entry("Upper"));
    write_value(&document, upper, &json!("upper"));
    // A system key, and a user property stored by its name before.
    write_value(&document, "title", &json!("Page"));
    write_names_entry(&document, "title", entry("Title"));
    write_value(&document, "Status", &json!("by name"));
    let listed = listed_one(&document);
    assert_eq!((listed.id.as_str(), listed.name.as_str()), (read, "Read"));
    assert_eq!(
        document.project_by_name().unwrap(),
        serde_json::Map::from_iter([
            ("Read".to_owned(), json!("yes")),
            ("title".to_owned(), json!("Page")),
        ])
    );
}

/// The name and `created` a property reads with; none when not read.
type Read<'a> = Option<(&'a str, Option<f64>)>;

// FR-COLLAB-067, FR-COLLAB-074
#[test]
fn a_names_entry_is_read_tolerantly() {
    let id = "0190a000-0000-7000-8000-000000000001";
    let map = |fields: Vec<(&str, Any)>| {
        Any::from(
            fields
                .into_iter()
                .map(|(key, value)| (key.to_owned(), value))
                .collect::<HashMap<_, _>>(),
        )
    };
    let bigint = 2_i64.pow(60) + 1;
    assert!(encodes_as_bigint(bigint));
    let cases: Vec<(Any, Read<'_>)> = vec![
        (Any::from("Status"), Some((id, None))),
        (Any::Null, Some((id, None))),
        (Any::from(vec![Any::from("Status")]), Some((id, None))),
        (map(vec![("name", Any::from(5))]), Some((id, None))),
        (
            map(vec![("name", Any::from(" \u{FEFF} "))]),
            Some((id, None)),
        ),
        (map(vec![("name", Any::from(" A "))]), Some(("A", None))),
        (
            map(vec![
                ("name", Any::from("A")),
                ("created", Any::from(f64::NAN)),
            ]),
            Some(("A", None)),
        ),
        (
            map(vec![
                ("name", Any::from("A")),
                ("created", Any::from(f64::INFINITY)),
            ]),
            Some(("A", None)),
        ),
        (
            map(vec![
                ("name", Any::from("A")),
                ("created", Any::from(f64::NEG_INFINITY)),
            ]),
            Some(("A", None)),
        ),
        (
            map(vec![("name", Any::from("A")), ("created", Any::from(-1))]),
            Some(("A", None)),
        ),
        (
            map(vec![("name", Any::from("A")), ("created", Any::from(-0.5))]),
            Some(("A", None)),
        ),
        (
            map(vec![("name", Any::from("A")), ("created", Any::from("5"))]),
            Some(("A", None)),
        ),
        (
            map(vec![
                ("name", Any::from("A")),
                ("created", Any::from(bigint)),
            ]),
            Some(("A", None)),
        ),
        (
            map(vec![("name", Any::from("A")), ("created", Any::from(true))]),
            Some(("A", None)),
        ),
        (
            map(vec![("name", Any::from("A")), ("created", Any::from(0))]),
            Some(("A", Some(0.0))),
        ),
        (
            map(vec![("name", Any::from("A")), ("created", Any::from(-0.0))]),
            Some(("A", Some(0.0))),
        ),
        (
            map(vec![("name", Any::from("A")), ("created", Any::from(1.5))]),
            Some(("A", Some(1.5))),
        ),
        (
            map(vec![
                ("name", Any::from("A")),
                ("created", Any::from(2_i64.pow(53) - 1)),
                ("extra", Any::from("ignored")),
            ]),
            Some(("A", Some(9_007_199_254_740_991.0))),
        ),
        (
            map(vec![("removed", Any::Bool(true)), ("name", Any::from("A"))]),
            None,
        ),
        (
            map(vec![
                ("removed", Any::from("yes")),
                ("name", Any::from("A")),
            ]),
            Some(("A", None)),
        ),
    ];
    for (entry, expected) in cases {
        let document = CrdtDocument::new();
        write_names_entry(&document, id, entry.clone());
        write_value(&document, id, &json!("v"));
        let read = document
            .properties_by_id()
            .unwrap()
            .into_iter()
            .map(|property| (property.name, property.created))
            .next();
        assert_eq!(
            read,
            expected.map(|(name, created)| (name.to_owned(), created)),
            "{entry:?}"
        );
        // Encoded and read again, as another device reads it.
        assert_eq!(
            copy(&document).properties_by_id().unwrap(),
            document.properties_by_id().unwrap()
        );
    }
}

// FR-PROP-094
#[test]
fn the_projection_maps_a_name_to_its_oldest_property() {
    let ids = [
        "0190a000-0000-7000-8000-000000000001",
        "0190a000-0000-7000-8000-000000000002",
        "0190a000-0000-7000-8000-000000000003",
        "0190a000-0000-7000-8000-000000000004",
    ];
    let entry = |created: Option<f64>| {
        let mut fields = HashMap::from([("name".to_owned(), Any::from("Status"))]);
        if let Some(created) = created {
            fields.insert("created".to_owned(), Any::from(created));
        }
        Any::from(fields)
    };
    // (created of each id, the id whose value is projected)
    let cases: [([Option<f64>; 4], usize); 5] = [
        ([Some(20.0), Some(10.0), None, Some(30.0)], 1),
        ([None, None, None, None], 0),
        ([None, None, Some(1e15), None], 2),
        ([Some(10.0), Some(10.0), Some(10.0), Some(5.0)], 3),
        ([Some(7.0), Some(10.0), Some(7.0), None], 0),
    ];
    for (created, oldest) in cases {
        // Written in both orders: the answer does not depend on it.
        for reversed in [false, true] {
            let document = CrdtDocument::new();
            let mut order: Vec<usize> = (0..ids.len()).collect();
            if reversed {
                order.reverse();
            }
            for index in order {
                write_names_entry(&document, ids[index], entry(created[index]));
                write_value(&document, ids[index], &json!(index));
            }
            assert_eq!(
                document.project_by_name().unwrap(),
                serde_json::Map::from_iter([("Status".to_owned(), json!(oldest))]),
                "{created:?}"
            );
            assert_eq!(document.properties_by_id().unwrap().len(), ids.len());
        }
    }
}

// FR-PROP-099
#[test]
fn a_property_named_like_a_system_key_is_left_out_of_the_projection() {
    let document = CrdtDocument::new();
    let id = "0190a000-0000-7000-8000-000000000001";
    write_value(&document, "title", &json!("Page"));
    for key in SYSTEM_PROPERTY_KEYS {
        let document = CrdtDocument::new();
        write_names_entry(
            &document,
            id,
            Any::from(HashMap::from([("name".to_owned(), Any::from(key))])),
        );
        write_value(&document, id, &json!("user"));
        // Listed by its id, under the name it holds; not projected.
        assert_eq!(listed_one(&document).name, key);
        assert!(document.project_by_name().unwrap().is_empty(), "{key}");
    }
    write_names_entry(
        &document,
        id,
        Any::from(HashMap::from([("name".to_owned(), Any::from(" title "))])),
    );
    write_value(&document, id, &json!("user"));
    assert_eq!(
        document.project_by_name().unwrap(),
        serde_json::Map::from_iter([("title".to_owned(), json!("Page"))])
    );
}

// FR-PROP-089, FR-COLLAB-066: one id from both devices; the one Yjs orders
// last (the larger client id) holds the name and the value.
#[test]
fn concurrent_creates_of_one_name_merge_in_client_order() {
    let base = CrdtDocument::new();
    let mut low = copy_as(&base, 1);
    let mut high = copy_as(&base, 2);
    let from_low = low
        .create_property(PAGE, "Status", &json!("low"), 20)
        .unwrap();
    let from_high = high
        .create_property(PAGE, "Status", &json!("high"), 10)
        .unwrap();
    assert_eq!(from_low, from_high);
    sync(&mut low, &mut high);
    for copy in [&low, &high] {
        let merged = listed_one(copy);
        assert_eq!(
            (merged.name.as_str(), merged.created, merged.value),
            ("Status", Some(10.0), json!("high"))
        );
    }
}

/// A page holding "Status", and two devices on it: the one that removes it
/// with client id `remover`, and the one that renames it and changes its
/// value with `editor`.
fn removal_against_rename_and_value(remover: u64, editor: u64) -> [CrdtDocument; 2] {
    let mut base = CrdtDocument::with_client_id(100);
    let id = base
        .create_property(PAGE, "Status", &json!("Open"), 1)
        .unwrap();
    let mut removing = copy_as(&base, remover);
    let mut editing = copy_as(&base, editor);
    removing.remove_property_by_id(&id).unwrap();
    editing.rename_property(&id, "State").unwrap();
    editing.set_property_value(&id, &json!("Done")).unwrap();
    sync(&mut removing, &mut editing);
    [removing, editing]
}

// FR-COLLAB-071, FR-COLLAB-073: a removal meeting a rename and a value edit
// from one device loses when Yjs orders that device's names entry after the
// tombstone (DR-0068 (l)).
#[test]
fn a_removal_meeting_a_rename_and_a_value_edit_from_one_device_follows_client_order() {
    // The remover ordered last: the tombstone stands, the value alone is
    // not read.
    for copy in removal_against_rename_and_value(2, 1) {
        assert!(listed(&copy).is_empty());
        assert!(copy.project_by_name().unwrap().is_empty());
    }
    // The editor ordered last: the property comes back with its name and
    // value.
    for copy in removal_against_rename_and_value(1, 2) {
        let back = listed_one(&copy);
        assert_eq!((back.name.as_str(), back.value), ("State", json!("Done")));
    }
}

struct Rng(u64);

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

/// An arbitrary stored value: what another writer could leave in a names
/// entry or its parts.
fn random_any(rng: &mut Rng, depth: u32) -> Any {
    const TEXTS: [&str; 8] = [
        "",
        " ",
        "Status",
        " Status\u{FEFF}",
        "title",
        "path",
        "\u{0085}",
        "é",
    ];
    match rng.below(if depth == 0 { 9 } else { 11 }) {
        0 => Any::Null,
        1 => Any::Undefined,
        2 => Any::Bool(rng.below(2) == 0),
        3 => Any::from(TEXTS[rng.below(TEXTS.len())]),
        #[expect(clippy::cast_possible_wrap, reason = "any bits are an integer")]
        4 => Any::Number(Number::Int(rng.next() as i64)),
        5 => Any::from(
            [
                f64::NAN,
                f64::INFINITY,
                f64::NEG_INFINITY,
                -0.0,
                -1.0,
                0.5,
                1e300,
            ][rng.below(7)],
        ),
        6 => Any::from(i64::try_from(rng.below(1 << 20)).unwrap()),
        7 => Any::from(vec![0_u8, 1, 2].as_slice()),
        8 => {
            let mut fields = HashMap::new();
            for key in ["name", "created", "removed"] {
                if rng.below(2) == 0 {
                    let value = match rng.below(3) {
                        0 if key == "removed" => Any::Bool(true),
                        _ => random_any(rng, 0),
                    };
                    fields.insert(key.to_owned(), value);
                }
            }
            Any::from(fields)
        }
        9 => Any::from(
            (0..rng.below(3))
                .map(|_| random_any(rng, depth - 1))
                .collect::<Vec<_>>(),
        ),
        _ => Any::from(
            (0..rng.below(3))
                .map(|index| (format!("k{index}"), random_any(rng, depth - 1)))
                .collect::<HashMap<_, _>>(),
        ),
    }
}

/// A shared type under `key` of `root`: a map, a list, or a text, holding
/// what a names entry or a value could.
fn insert_shared_type(document: &CrdtDocument, root: &MapRef, key: &str, rng: &mut Rng) {
    let mut txn = document.doc.transact_mut();
    match rng.below(3) {
        0 => {
            root.insert(
                &mut txn,
                key,
                MapPrelim::from([
                    ("name".to_owned(), random_any(rng, 0)),
                    ("created".to_owned(), random_any(rng, 0)),
                ]),
            );
        }
        1 => {
            root.insert(&mut txn, key, ArrayPrelim::from(vec![random_any(rng, 1)]));
        }
        _ => {
            root.insert(&mut txn, key, TextPrelim::new("Status"));
        }
    }
}

// FR-COLLAB-067, FR-COLLAB-074: whatever the names root holds, reading and
// writing by id never stop the core.
#[test]
fn a_seeded_generator_of_names_entries_never_stops_the_core() {
    let mut rng = Rng(0x5eed_0068_6a02_0001);
    let derived = derived_property_id(PAGE, "Status").unwrap();
    for round in 0..300 {
        let mut document = CrdtDocument::new();
        let mut ids = vec![derived.clone(), "title".to_owned(), "x".to_owned()];
        for index in 0..rng.below(8) {
            ids.push(format!("0190a000-0000-7000-8000-{index:012x}"));
        }
        for id in &ids {
            for root in [&document.property_names, &document.properties] {
                match rng.below(8) {
                    0 | 1 => {}
                    // A shared type nested in the root, as a trusted merge
                    // can leave one.
                    2 => insert_shared_type(&document, root, id, &mut rng),
                    _ => {
                        let value = random_any(&mut rng, 2);
                        root.insert(&mut document.doc.transact_mut(), id.as_str(), value);
                    }
                }
            }
        }
        let listed = document.properties_by_id().unwrap();
        assert!(listed.iter().all(|property| is_property_id(&property.id)));
        assert!(listed.iter().all(
            |property| property.name == trim_property_name(&property.name)
                && !property.name.is_empty()
        ));
        assert!(listed.iter().all(|property| {
            property
                .created
                .is_none_or(|created| created.is_finite() && created >= 0.0)
        }));
        let projected = document.project_by_name().unwrap();
        assert!(
            projected.len() <= listed.len() + SYSTEM_PROPERTY_KEYS.len(),
            "round {round}"
        );
        // Another device reads the same, merging what the server stored.
        let mut other = CrdtDocument::new();
        other
            .merge_trusted_update(&document.encode_state())
            .unwrap();
        assert_eq!(other.project_by_name().unwrap(), projected);
        // Writes by id refuse or succeed; none panics.
        let id = &ids[rng.below(ids.len())];
        let _ = document.rename_property(id, "Renamed");
        let _ = document.set_property_value(id, &json!(1));
        let _ = document.create_property(PAGE, "Status", &json!(2), 3);
        let _ = document.remove_property_by_id(id);
        document.properties_by_id().unwrap();
        document.project_by_name().unwrap();
    }
}

/// A page of `count` properties, every two sharing a name, as a merge can
/// leave them.
fn page_of(count: usize, rng: &mut Rng) -> CrdtDocument {
    let document = CrdtDocument::new();
    {
        let mut txn = document.doc.transact_mut();
        for index in 0..count {
            let id = format!("0190a000-0000-7000-8000-{index:012x}");
            let mut entry =
                HashMap::from([("name".to_owned(), Any::from(format!("P{}", index / 2)))]);
            if rng.below(3) != 0 {
                entry.insert(
                    "created".to_owned(),
                    Any::from(i64::try_from(rng.below(1000)).unwrap()),
                );
            }
            document
                .property_names
                .insert(&mut txn, id.as_str(), Any::from(entry));
            document
                .properties
                .insert(&mut txn, id.as_str(), Any::from(index.to_string()));
        }
    }
    document
}

// NFR-RELIABILITY-041
#[test]
fn reading_and_projecting_a_thousand_properties_takes_linear_work() {
    let mut rng = Rng(0x5eed_0068_6a02_0041);
    let mut work = Vec::new();
    for count in [1_000, 2_000] {
        let document = page_of(count, &mut rng);
        let mut listing = 0;
        assert_eq!(
            document
                .properties_by_id_counted(&mut listing)
                .unwrap()
                .len(),
            count
        );
        let mut projecting = 0;
        assert_eq!(
            document
                .project_by_name_counted(&mut projecting)
                .unwrap()
                .len(),
            count / 2
        );
        // Each entry visited once and its value looked up once; the
        // listing's order then costs a sort's comparisons, O(n log n):
        // at most 2n·⌈log₂ n⌉. Each name compared once and its winner's value
        // looked up once, with no sort.
        let log = usize::try_from(count.bit_width()).unwrap();
        assert!(listing >= 2 * count, "{listing}");
        assert!(listing - 2 * count <= 2 * count * log, "{listing}");
        assert!(
            projecting <= 3 * count + SYSTEM_PROPERTY_KEYS.len(),
            "{projecting}"
        );
        work.push(projecting);
    }
    assert!(work[1] <= 2 * work[0], "{work:?}");
}

// FR-COLLAB-065: the names root is one of the document's, merged and
// encoded with it.
#[test]
fn the_names_root_is_registered_with_the_document() {
    let mut document = CrdtDocument::new();
    let id = document
        .create_property(PAGE, "Status", &json!(1), 1)
        .unwrap();
    let state = document.encode_state();
    let restored = CrdtDocument::restore(&state, &[]).unwrap();
    assert_eq!(
        restored.properties_by_id().unwrap(),
        document.properties_by_id().unwrap()
    );
    let raw = yrs::Doc::new();
    raw.transact_mut()
        .apply_update(yrs::Update::decode_v1(&state).unwrap())
        .unwrap();
    let names = raw.transact_mut().get_or_insert_map(PROPERTY_NAMES_ROOT);
    assert!(names.contains_key(&raw.transact(), &id));
}

// FR-COLLAB-074: the clock a browser hands a create, as the WASM export
// reads it.
#[test]
fn a_javascript_clock_that_is_no_time_stores_no_created() {
    for (now, ms) in [
        (f64::NAN, -1),
        (f64::INFINITY, -1),
        (f64::NEG_INFINITY, -1),
        (-0.5, -1),
        (-1.0, -1),
        (-0.0, 0),
        (0.0, 0),
        (1.9, 1),
        (1_700_000_000_000.0, 1_700_000_000_000),
    ] {
        assert_eq!(created_from_js_clock(now), ms, "{now}");
    }
    let mut document = CrdtDocument::new();
    for (name, now, entry) in [
        ("Undefined", f64::NAN, json!({ "name": "Undefined" })),
        ("Negative", -0.5, json!({ "name": "Negative" })),
        ("Fraction", 1.5, json!({ "name": "Fraction", "created": 1 })),
    ] {
        let id = document
            .create_property(PAGE, name, &json!(0), created_from_js_clock(now))
            .unwrap();
        assert_eq!(names_entry(&document, &id), Some(entry));
    }
}

// FR-COLLAB-066: a random id is a UUIDv4 built from drawn bytes; a source
// of randomness that fails, or ids that are all taken, are an error, never
// a panic.
#[test]
fn a_random_id_that_cannot_be_drawn_is_an_error() {
    let document = CrdtDocument::new();
    let txn = document.doc.transact();
    let id = document
        .random_property_id(&txn, |bytes| {
            bytes.fill(0xff);
            Ok(())
        })
        .unwrap();
    assert_eq!(id, "ffffffff-ffff-4fff-bfff-ffffffffffff");
    assert!(is_random_id(&id));
    assert!(matches!(
        document.random_property_id(&txn, |_| Err(getrandom::Error::UNSUPPORTED)),
        Err(CrdtError::NoPropertyId)
    ));
    drop(txn);
    write_names_entry(
        &document,
        &id,
        Any::from(HashMap::from([("removed".to_owned(), Any::Bool(true))])),
    );
    let txn = document.doc.transact();
    let mut draws = 0;
    assert!(matches!(
        document.random_property_id(&txn, |bytes| {
            draws += 1;
            bytes.fill(0xff);
            Ok(())
        }),
        Err(CrdtError::NoPropertyId)
    ));
    assert_eq!(draws, RANDOM_ID_TRIES);
}

// FR-PROP-094: the listing is in one order on every device, the
// projection's: the smallest `created` first, absent last, ties by id.
#[test]
fn the_listing_is_oldest_first() {
    let entry = |created: Option<f64>| {
        let mut fields = HashMap::from([("name".to_owned(), Any::from("P"))]);
        if let Some(created) = created {
            fields.insert("created".to_owned(), Any::from(created));
        }
        Any::from(fields)
    };
    let stored = [
        ("0190a000-0000-7000-8000-000000000005", None),
        ("0190a000-0000-7000-8000-000000000001", Some(30.0)),
        ("0190a000-0000-7000-8000-000000000004", Some(10.0)),
        ("0190a000-0000-7000-8000-000000000002", None),
        ("0190a000-0000-7000-8000-000000000003", Some(10.0)),
        ("0190a000-0000-7000-8000-000000000006", Some(0.0)),
    ];
    let document = CrdtDocument::new();
    for (id, created) in stored {
        write_names_entry(&document, id, entry(created));
        write_value(&document, id, &json!(id));
    }
    let ids = |document: &CrdtDocument| -> Vec<String> {
        document
            .properties_by_id()
            .unwrap()
            .into_iter()
            .map(|property| property.id)
            .collect()
    };
    assert_eq!(
        ids(&document),
        [
            "0190a000-0000-7000-8000-000000000006",
            "0190a000-0000-7000-8000-000000000003",
            "0190a000-0000-7000-8000-000000000004",
            "0190a000-0000-7000-8000-000000000001",
            "0190a000-0000-7000-8000-000000000002",
            "0190a000-0000-7000-8000-000000000005",
        ]
    );
    // Another device lists the same.
    assert_eq!(ids(&copy(&document)), ids(&document));
}

// FR-COLLAB-065, DR-0068 (e), (l): the names root is a root of every
// document, live from this package: on the server, a change to it, a
// rename merged from another device, is a change of the properties, which
// the listing projection is rebuilt for.
#[cfg(feature = "server")]
#[test]
fn a_names_root_change_is_a_change_of_the_properties() {
    let mut server = CrdtDocument::new();
    assert!(
        server
            .doc
            .transact()
            .root_refs()
            .any(|(name, _)| name == PROPERTY_NAMES_ROOT)
    );
    let mut device = CrdtDocument::new();
    let id = device
        .create_property(PAGE, "Status", &json!("Open"), 1)
        .unwrap();
    server.apply_update(&device.encode_state()).unwrap();
    server.take_properties_changed();
    server.take_section_changes();

    // A rename writes only the names root, and still counts.
    let before = server.encode_state();
    device.apply_update(&before).unwrap();
    let (rename, _) = update_of(&mut device, |device| device.rename_property(&id, "State"));
    server
        .apply_update_and_encode_delta(crate::decode_update(&rename).unwrap())
        .unwrap();
    assert!(server.take_properties_changed());
    assert_eq!(server.take_section_changes(), [PROPERTIES_SECTION]);
    assert!(!server.take_properties_changed());

    // A names entry another writer leaves, with no value beside it, counts
    // too, though nothing reads it.
    let peer = yrs::Doc::new();
    peer.transact_mut()
        .apply_update(yrs::Update::decode_v1(&server.encode_state()).unwrap())
        .unwrap();
    let names = peer.get_or_insert_map(PROPERTY_NAMES_ROOT);
    let known = peer.transact().state_vector();
    names.insert(
        &mut peer.transact_mut(),
        "0190a000-0000-7000-8000-000000000009",
        "Orphan",
    );
    let orphan = peer.transact().encode_state_as_update_v1(&known);
    server
        .apply_update_and_encode_delta(crate::decode_update(&orphan).unwrap())
        .unwrap();
    assert!(server.take_properties_changed());
    assert_eq!(server.take_section_changes(), [PROPERTIES_SECTION]);
    assert_eq!(listed_one(&server).name, "State");
}

// FR-COLLAB-074: a `created` stored as a BigInt (what a Yjs client writes
// for `5n`) is decoded by Yrs as an integer: it reads as its number when a
// JavaScript number holds it exactly, and as absent when none does.
#[test]
fn a_created_stored_as_a_bigint_reads_as_its_number_only_when_a_number_holds_it() {
    let id = "0190a000-0000-7000-8000-000000000001";
    let big = 2_i64.pow(60) + 1;
    let writer = CrdtDocument::new();
    write_names_entry(
        &writer,
        id,
        Any::from(HashMap::from([
            ("name".to_owned(), Any::from("A")),
            ("created".to_owned(), Any::from(big)),
        ])),
    );
    write_value(&writer, id, &json!("v"));
    let state = writer.encode_state();
    // lib0's BigInt: tag 122, then the integer's 8 bytes, big-endian.
    let mut stored = vec![122];
    stored.extend(big.to_be_bytes());
    let at = state
        .windows(stored.len())
        .position(|window| window == stored.as_slice())
        .unwrap();
    let read = |state: &[u8]| {
        let mut reader = CrdtDocument::new();
        reader.merge_trusted_update(state).unwrap();
        listed_one(&reader).created
    };
    assert_eq!(read(&state), None);
    let mut small = state;
    small[at + 1..at + 9].copy_from_slice(&5_i64.to_be_bytes());
    assert_eq!(read(&small), Some(5.0));
}

/// Merges the states of `copies` into each.
fn sync_all(copies: &mut [CrdtDocument]) {
    let states: Vec<Vec<u8>> = copies.iter().map(CrdtDocument::encode_state).collect();
    for copy in copies.iter_mut() {
        for state in &states {
            copy.apply_update(state).unwrap();
        }
    }
}

/// A page holding "Status" (`"Open"`), its id, and three devices on it
/// with the client ids `clients`: the first removes it, the second renames
/// it "State", the third sets its value to `"Done"`; then all merge.
fn removal_against_a_rename_and_a_value_edit_from_two_devices(
    clients: [u64; 3],
) -> Vec<CrdtDocument> {
    let mut base = CrdtDocument::with_client_id(100);
    let id = base
        .create_property(PAGE, "Status", &json!("Open"), 1)
        .unwrap();
    let mut copies: Vec<CrdtDocument> = clients
        .iter()
        .map(|client| copy_as(&base, *client))
        .collect();
    copies[0].remove_property_by_id(&id).unwrap();
    copies[1].rename_property(&id, "State").unwrap();
    copies[2].set_property_value(&id, &json!("Done")).unwrap();
    sync_all(&mut copies);
    copies
}

// FR-COLLAB-071, FR-COLLAB-073: a removal that meets a rename from one
// device and a value edit from another loses when Yjs orders the rename
// after the tombstone (the renamer's client id the larger): the value edit
// keeps a value under the id, and the rename a names entry. Whose client
// id the editor has does not matter.
#[test]
fn a_removal_meeting_a_rename_and_a_value_edit_from_two_devices_follows_the_renamers_order() {
    for clients in [[3, 2, 1], [3, 1, 2], [2, 1, 3]] {
        for copy in removal_against_a_rename_and_a_value_edit_from_two_devices(clients) {
            assert!(listed(&copy).is_empty(), "{clients:?}");
        }
    }
    for clients in [[1, 3, 2], [2, 3, 1], [1, 2, 3]] {
        for copy in removal_against_a_rename_and_a_value_edit_from_two_devices(clients) {
            let back = listed_one(&copy);
            assert_eq!(
                (back.name.as_str(), back.value),
                ("State", json!("Done")),
                "{clients:?}"
            );
        }
    }
}

/// Device `remover` creates "Status" and removes it; device `creator`,
/// which saw neither, creates "Status" under the same derived id; then both
/// merge.
fn create_against_a_removal(remover: u64, creator: u64) -> [CrdtDocument; 2] {
    let base = CrdtDocument::new();
    let mut removing = copy_as(&base, remover);
    let mut creating = copy_as(&base, creator);
    let id = removing
        .create_property(PAGE, "Status", &json!("first"), 1)
        .unwrap();
    removing.remove_property_by_id(&id).unwrap();
    let again = creating
        .create_property(PAGE, "Status", &json!("second"), 2)
        .unwrap();
    assert_eq!(id, again);
    sync(&mut removing, &mut creating);
    [removing, creating]
}

// FR-COLLAB-066, FR-COLLAB-071, FR-PROP-089, FR-PROP-098: a create that
// meets a removal of the same derived id, made by a device that had not
// seen it, follows Yjs's order of the two names entries: the creator's
// client id the larger, its entry lands after the tombstone and its
// property is read, with its value (the removal deleted only the value it
// had seen); the smaller, the tombstone stands and its value alone is not
// read.
#[test]
fn a_create_meeting_a_concurrent_removal_follows_client_order() {
    for copy in create_against_a_removal(1, 2) {
        let merged = listed_one(&copy);
        assert_eq!(
            (merged.name.as_str(), merged.created, merged.value),
            ("Status", Some(2.0), json!("second"))
        );
    }
    for copy in create_against_a_removal(2, 1) {
        assert!(listed(&copy).is_empty());
    }
}

/// A page as a device holds it (DR-0068 package 6a-3a): recording its own
/// edits, declared.
fn device_page() -> CrdtDocument {
    let mut page = CrdtDocument::new();
    page.enable_update_recording();
    page.declare_page(PAGE).unwrap();
    page
}

fn changed(page: &mut CrdtDocument) -> Vec<(String, Option<Value>)> {
    page.take_local_changes().properties.into_iter().collect()
}

fn before(name: &str, value: Option<Value>) -> (String, Option<Value>) {
    (name.to_owned(), value)
}

// FR-PROP-095, FR-PROP-097, FR-PROP-101 (DR-0068 6a-3a): a declared page
// holding no `source` reads its properties through the projection, in
// `get_properties`, the `properties` section, and the snapshot, which also
// lists them by id; a user property stored by name before is not read. A
// `source` makes it a table row, read by name; a document never declared
// reads by name.
#[test]
fn a_declared_page_reads_its_properties_through_the_projection() {
    let mut page = CrdtDocument::new();
    page.set_property("title", &json!("Plan")).unwrap();
    page.set_property("Old", &json!("by name")).unwrap();
    assert!(!page.reads_properties_by_id());
    assert_eq!(page.get_properties().unwrap()["Old"], json!("by name"));
    assert_eq!(
        page.declare_page("nope"),
        Err(CrdtError::InvalidPageId("nope".into()))
    );
    page.declare_page(&PAGE.to_ascii_uppercase()).unwrap();
    assert_eq!(page.declared_page(), Some(PAGE));
    assert!(page.reads_properties_by_id());
    let id = page
        .create_property(PAGE, "Status", &json!("Open"), 5)
        .unwrap();
    let projected = json!({ "title": "Plan", "Status": "Open" });
    assert_eq!(Value::Object(page.get_properties().unwrap()), projected);
    assert_eq!(
        page.get_section(PROPERTIES_SECTION).unwrap(),
        Some(projected.clone())
    );
    let snapshot = page.snapshot().unwrap();
    assert_eq!(Value::Object(snapshot.properties.clone()), projected);
    assert_eq!(snapshot.properties_by_id, page.properties_by_id().unwrap());
    assert_eq!(snapshot.properties_by_id[0].id, id);
    let read: crate::CrdtSnapshot =
        serde_json::from_value(serde_json::to_value(&snapshot).unwrap()).unwrap();
    assert_eq!(read, snapshot);
    page.validate().unwrap();

    page.set_property("source", &json!("table-1")).unwrap();
    assert!(!page.reads_properties_by_id());
    assert_eq!(page.get_properties().unwrap()["Old"], json!("by name"));
    let snapshot = serde_json::to_value(page.snapshot().unwrap()).unwrap();
    assert!(snapshot.get("properties_by_id").is_none(), "{snapshot}");
    page.set_property("source", &json!("")).unwrap();
    assert!(page.reads_properties_by_id());

    let undeclared = copy(&page);
    assert!(!undeclared.reads_properties_by_id());
    assert_eq!(
        undeclared.get_properties().unwrap()["Old"],
        json!("by name")
    );
}

// FR-PROP-091 (DR-0068 6a-3a): on a page read by id only the system keys a
// writer sets (`title`, `source`, `path`) are written by name; a user
// property named by its name is refused, so a writer not yet moved to ids
// fails loudly. The structural keys stay refused, and a document never
// declared writes by name.
#[test]
fn a_page_read_by_id_refuses_a_user_property_written_by_name() {
    let mut page = CrdtDocument::new();
    page.declare_page(PAGE).unwrap();
    for name in ["title", "path"] {
        page.set_property(name, &json!("x")).unwrap();
        page.remove_property(name).unwrap();
    }
    page.set_property("source", &json!("x")).unwrap();
    page.remove_property("source").unwrap();
    assert!(page.reads_properties_by_id());
    assert_eq!(
        page.set_property(" Status ", &json!("Open")),
        Err(CrdtError::PropertyById("Status".into()))
    );
    assert_eq!(
        page.remove_property("Status"),
        Err(CrdtError::PropertyById("Status".into()))
    );
    assert_eq!(
        page.set_property("folder", &json!("x")),
        Err(CrdtError::StructuralProperty("folder".into()))
    );
    let mut undeclared = CrdtDocument::new();
    undeclared.set_property("Status", &json!("Open")).unwrap();
    undeclared.remove_property("Status").unwrap();
}

// FR-AUTO-087, FR-COLLAB-070 (DR-0066, DR-0068 6a-3a): a declared page
// tells its own changes by name, from its projection: a create, a value
// edit, a rename (both names), a removal, and a name moving to an older
// property; a value written back to what it was changed nothing, and an
// update from elsewhere is no change of this copy's.
#[test]
fn a_declared_page_tells_its_changes_by_name() {
    let mut page = device_page();
    let id = page
        .create_property(PAGE, "Status", &json!("Open"), 1)
        .unwrap();
    assert_eq!(changed(&mut page), [before("Status", None)]);
    page.set_property_value(&id, &json!("Done")).unwrap();
    assert_eq!(changed(&mut page), [before("Status", Some(json!("Open")))]);
    page.rename_property(&id, "State").unwrap();
    assert_eq!(
        changed(&mut page),
        [before("State", None), before("Status", Some(json!("Done")))]
    );
    page.remove_property_by_id(&id).unwrap();
    assert_eq!(changed(&mut page), [before("State", Some(json!("Done")))]);

    let newer = page.create_property(PAGE, "A", &json!(2), 20).unwrap();
    let older = page.create_property(PAGE, "B", &json!(1), 10).unwrap();
    changed(&mut page);
    // A merge gives the older property the name "A" too.
    write_names_entry(
        &page,
        &older,
        Any::from(HashMap::from([
            ("name".to_owned(), Any::from("A")),
            ("created".to_owned(), Any::from(10)),
        ])),
    );
    assert_eq!(
        changed(&mut page),
        [before("A", Some(json!(2))), before("B", Some(json!(1)))]
    );
    page.set_property_value(&older, &json!(5)).unwrap();
    page.set_property_value(&older, &json!(1)).unwrap();
    assert_eq!(changed(&mut page), []);

    let mut other = copy(&page);
    other.declare_page(PAGE).unwrap();
    other.rename_property(&newer, "C").unwrap();
    other.set_property_value(&older, &json!(9)).unwrap();
    page.apply_update(&other.encode_state()).unwrap();
    assert_eq!(changed(&mut page), []);
    page.set_property_value(&older, &json!(10)).unwrap();
    assert_eq!(changed(&mut page), [before("A", Some(json!(9)))]);
}

/// An automation that watches Status and sets Flag.
fn flag_status() -> Value {
    json!({
        "name": "Flag status",
        "context": {
            "status": { "kind": "property", "name": "Status" },
            "flag": { "kind": "property", "name": "Flag" }
        },
        "when": [{ "kind": "changed", "handle": "status" }],
        "then": [{ "kind": "set", "handle": "flag", "value": "status != \"\"" }]
    })
}

fn ran(runs: &[crate::AutomationRun]) -> Vec<Vec<String>> {
    runs.iter()
        .map(|run| match &run.result {
            crate::AutomationResult::Ran { changed, .. } => changed.clone(),
            other => panic!("{other:?}"),
        })
        .collect()
}

// FR-AUTO-010, FR-AUTO-087, FR-COLLAB-070 (DR-0068 6a-3a): on a declared
// page an automation reads and watches a property by its name through the
// projection: a create of the watched name runs it, its write creates the
// property it names under the derived id with `now`; a rename of the
// watched property is a change of its name, and a write after a removal
// creates another property.
#[test]
fn an_automation_on_a_declared_page_follows_renames_and_removals_by_name() {
    let mut page = device_page();
    page.set_automation("a1", &flag_status()).unwrap();
    changed(&mut page);
    let status = page
        .create_property(PAGE, "Status", &json!("Open"), 1)
        .unwrap();
    let mut changes = page.take_local_changes();
    let runs = page.run_automations_for(&mut changes, 7);
    assert_eq!(ran(&runs), [vec!["Flag".to_owned()]]);
    let flag = derived_property_id(PAGE, "Flag").unwrap();
    let written = page
        .properties_by_id()
        .unwrap()
        .into_iter()
        .find(|property| property.name == "Flag")
        .unwrap();
    assert_eq!(
        (written.id.as_str(), written.created, written.value),
        (
            flag.as_str(),
            Some(7.0),
            json!({ "type": "boolean", "value": true })
        )
    );
    // What the automation wrote is no change of this copy's.
    assert_eq!(changed(&mut page), []);

    page.remove_property_by_id(&flag).unwrap();
    page.rename_property(&status, "State").unwrap();
    let mut changes = page.take_local_changes();
    assert_eq!(
        changes.properties.keys().collect::<Vec<_>>(),
        ["Flag", "State", "Status"]
    );
    let runs = page.run_automations_for(&mut changes, 8);
    assert_eq!(ran(&runs), [vec!["Flag".to_owned()]]);
    let again = page
        .properties_by_id()
        .unwrap()
        .into_iter()
        .find(|property| property.name == "Flag")
        .unwrap();
    assert_ne!(again.id, flag, "the removed property's id stays taken");
    assert_eq!(again.value, json!({ "type": "boolean", "value": true }));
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

// FR-PROP-094, FR-PROP-098, FR-AUTO-084 (DR-0068 6a-3a): on a declared
// page an automation's write of a name lands in the oldest property
// carrying it; one of a name none shows creates it, once however many
// writes of the run name it; a removal leaves a tombstone, and a removal
// of a name none shows writes nothing. A system key is written by name.
#[test]
fn an_automation_write_on_a_declared_page_resolves_a_name_to_its_oldest_id() {
    let mut page = device_page();
    let newer = page.create_property(PAGE, "A", &json!(2), 20).unwrap();
    let older = page.create_property(PAGE, "B", &json!(1), 10).unwrap();
    page.rename_property(&older, "C").unwrap();
    write_names_entry(
        &page,
        &older,
        Any::from(HashMap::from([
            ("name".to_owned(), Any::from("A")),
            ("created".to_owned(), Any::from(10)),
        ])),
    );
    let written = page
        .write_automation_properties(
            &[
                property_write("A", Some(json!(3))),
                property_write("New", Some(json!("x"))),
                property_write("New", Some(json!("y"))),
                property_write("Gone", None),
                property_write("title", Some(json!("T"))),
            ],
            42,
        )
        .unwrap();
    assert_eq!(written, [0, 1, 2, 4]);
    assert_eq!(stored_value(&page, &older), Some(json!(3)));
    assert_eq!(stored_value(&page, &newer), Some(json!(2)));
    let created = derived_property_id(PAGE, "New").unwrap();
    assert_eq!(stored_value(&page, &created), Some(json!("y")));
    assert_eq!(
        names_entry(&page, &created),
        Some(json!({ "name": "New", "created": 42 }))
    );
    assert_eq!(page.get_properties().unwrap()["title"], json!("T"));

    let written = page
        .write_automation_properties(&[property_write("A", None)], 43)
        .unwrap();
    assert_eq!(written, [0]);
    assert_eq!(names_entry(&page, &older), Some(json!({ "removed": true })));
    assert_eq!(stored_value(&page, &older), None);
    assert_eq!(page.get_properties().unwrap()["A"], json!(2));
}

// NFR-RELIABILITY-041 (DR-0068 6a-3a): a declared page's readers by name
// are the projection, whose work is counted above, and its snapshot lists
// every property by id; a local change re-reads the projection once.
#[test]
fn a_declared_page_reads_by_name_through_the_counted_projection() {
    let mut rng = Rng(0x5eed_0068_6a03_0041);
    let mut page = page_of(1_000, &mut rng);
    page.enable_update_recording();
    page.declare_page(PAGE).unwrap();
    let projected = page.project_by_name().unwrap();
    assert_eq!(projected.len(), 500);
    assert_eq!(page.get_properties().unwrap(), projected);
    let snapshot = page.snapshot().unwrap();
    assert_eq!(snapshot.properties, projected);
    assert_eq!(snapshot.properties_by_id.len(), 1_000);
    let id = page
        .oldest_property_id(&page.doc.transact(), "P7", &HashSet::new())
        .unwrap();
    page.set_property_value(&id, &json!("changed")).unwrap();
    assert_eq!(
        changed(&mut page),
        [before("P7", projected.get("P7").cloned())]
    );
}

// FR-PROP-091 (DR-0068 6a-3a review): on a declared page an automation's
// write names a property trimmed as a property's name is, so a system
// key padded with U+FEFF is that system key: `title` written by name,
// `folder` refused as structural, never a user property; a system key
// never reaches a write by id.
#[test]
fn an_automation_write_trims_a_system_key_as_a_propertys_name_is_trimmed() {
    let mut page = device_page();
    assert_eq!(
        page.write_automation_properties(
            &[property_write("\u{FEFF}title\u{FEFF}", Some(json!("T")))],
            1
        ),
        Ok(vec![0])
    );
    assert_eq!(page.get_properties().unwrap()["title"], json!("T"));
    assert_eq!(
        page.write_automation_properties(&[property_write("\u{FEFF}folder", Some(json!("x")))], 1),
        Err(CrdtError::StructuralProperty("folder".into()))
    );
    assert!(page.properties_by_id().unwrap().is_empty());
    let planned = page.plan_write_by_id(
        &page.doc.transact(),
        "\u{FEFF}source",
        false,
        &mut ByIdRun::default(),
        1,
    );
    assert_eq!(
        planned.err(),
        Some(CrdtError::ReservedPropertyName("source".into()))
    );
}

// FR-PROP-094, FR-PROP-098, FR-AUTO-084 (DR-0068 6a-3a review): writes of
// one name in one run land where the earlier ones left it: a removal then
// a value creates another property, as does a create, a removal, and a
// value; with two properties carrying the name, a removal of the oldest
// then a value lands in the next.
#[test]
fn a_removal_then_a_value_of_one_name_in_one_run_lands_where_the_removal_left_it() {
    let mut page = device_page();
    let first = page.create_property(PAGE, "A", &json!(1), 10).unwrap();
    assert_eq!(
        page.write_automation_properties(
            &[
                property_write("A", None),
                property_write("A", Some(json!(2)))
            ],
            50
        ),
        Ok(vec![0, 1])
    );
    assert_eq!(names_entry(&page, &first), Some(json!({ "removed": true })));
    let again = listed(&page)
        .into_iter()
        .find(|property| property.name == "A")
        .unwrap();
    assert_ne!(again.id, first);
    assert_eq!((again.created, again.value), (Some(50.0), json!(2)));

    let derived = derived_property_id(PAGE, "B").unwrap();
    assert_eq!(
        page.write_automation_properties(
            &[
                property_write("B", Some(json!(1))),
                property_write("B", None),
                property_write("B", Some(json!(3))),
            ],
            60
        ),
        Ok(vec![0, 1, 2])
    );
    assert_eq!(
        names_entry(&page, &derived),
        Some(json!({ "removed": true }))
    );
    assert_eq!(page.get_properties().unwrap()["B"], json!(3));

    let older = page.create_property(PAGE, "C", &json!("old"), 1).unwrap();
    let newer = page.create_property(PAGE, "D", &json!("new"), 2).unwrap();
    write_names_entry(
        &page,
        &newer,
        Any::from(HashMap::from([
            ("name".to_owned(), Any::from("C")),
            ("created".to_owned(), Any::from(2)),
        ])),
    );
    assert_eq!(
        page.write_automation_properties(
            &[
                property_write("C", None),
                property_write("C", Some(json!(9)))
            ],
            70
        ),
        Ok(vec![0, 1])
    );
    assert_eq!(names_entry(&page, &older), Some(json!({ "removed": true })));
    assert_eq!(stored_value(&page, &newer), Some(json!(9)));
    assert_eq!(page.get_properties().unwrap()["C"], json!(9));
}

// FR-AUTO-087 (DR-0066, DR-0068 6a-3a review): a declared page keeps its
// view of the properties only when it records its own edits: one that
// does not (the server's) tells no property change, and one that starts
// recording later tells them from then. The changes told by name before
// the declaration are dropped. A refused update leaves the copy declared,
// its view kept, so a later write is told by name.
#[test]
fn a_declared_page_keeps_its_view_only_when_recording_and_through_a_refused_update() {
    let mut server = CrdtDocument::new();
    server.declare_page(PAGE).unwrap();
    let id = server
        .create_property(PAGE, "Status", &json!("Open"), 1)
        .unwrap();
    assert!(server.property_view.is_none());
    assert_eq!(changed(&mut server), []);
    server.enable_update_recording();
    server.set_property_value(&id, &json!("Done")).unwrap();
    assert_eq!(
        changed(&mut server),
        [before("Status", Some(json!("Open")))]
    );

    let mut page = CrdtDocument::new();
    page.enable_update_recording();
    page.set_property("Old", &json!("by name")).unwrap();
    page.declare_page(PAGE).unwrap();
    let id = page
        .create_property(PAGE, "Status", &json!("Open"), 1)
        .unwrap();
    let other = CrdtDocument::new();
    other
        .properties
        .insert(&mut other.doc.transact_mut(), "folder", Any::from("x"));
    assert_eq!(
        page.apply_update(&other.encode_state()),
        Err(CrdtError::StructuralProperty("folder".into()))
    );
    assert_eq!(page.declared_page(), Some(PAGE));
    assert!(page.reads_properties_by_id());
    assert_eq!(changed(&mut page), [before("Status", None)]);
    page.set_property_value(&id, &json!("Done")).unwrap();
    assert_eq!(changed(&mut page), [before("Status", Some(json!("Open")))]);
}

/// A formula of rules (DR-0071, DR-0074 package E4a) setting the property
/// `property` of the page `doc` to 1.
fn formula_setting(doc: &str, property: &str) -> Value {
    json!({
        "name": "Formula",
        "rules": [{
            "then": [{
                "kind": "set",
                "target": { "value": { "doc": doc, "property": property } },
                "value": "<expression v=\"1\">1</expression>"
            }]
        }]
    })
}

// DR-0074 package E4a, P2d (FR-AUTO-222): an automation stored with rules
// reads its values on the page its loader declared, never on one its nodes
// name: a formula whose target is another page's property finds none of
// this page's properties (leaving it unloaded for the device), a missing
// property of this page is refused without leaking its generated name, and
// a copy whose page is not known finds none of its own or another's.
#[test]
fn an_automation_of_rules_reads_only_the_page_its_loader_declared() {
    let mut page = device_page();
    let points = page
        .create_property(PAGE, "Points", &json!({ "type": "integer", "value": 0 }), 1)
        .unwrap();
    page.set_automation("own", &formula_setting(PAGE, &points))
        .unwrap();
    let other = "01a24223-0aeb-76e9-8b37-c011d5f64fcd";
    let parsed_other = page
        .parse_automation(&formula_setting(other, &points))
        .unwrap();
    assert!(
        parsed_other.context.is_empty(),
        "{:?}",
        parsed_other.context
    );
    assert!(parsed_other.uses_other_documents());
    let missing = "01a24223-0aeb-76e9-8b37-c011d5f64fff";
    let refused = page
        .set_automation("missing", &formula_setting(PAGE, missing))
        .unwrap_err()
        .to_string();
    assert!(
        refused.contains("a missing value") && !refused.contains("v_"),
        "{refused}"
    );
    let mut undeclared = CrdtDocument::restore(&page.encode_state(), &[]).unwrap();
    let unknown = undeclared
        .set_automation("again", &formula_setting(PAGE, &points))
        .unwrap_err()
        .to_string();
    assert!(
        unknown.contains("a missing value") && !unknown.contains("v_"),
        "{unknown}"
    );
    let unknown_other = undeclared
        .set_automation("other", &formula_setting(other, &points))
        .unwrap_err()
        .to_string();
    assert!(unknown_other.contains("a missing value"), "{unknown_other}");
    // Once its loader declares it, the same automation is read.
    undeclared
        .declare_from_row(false, PAGE, Some("page"))
        .unwrap();
    undeclared
        .set_automation("again", &formula_setting(PAGE, &points))
        .unwrap();
}
