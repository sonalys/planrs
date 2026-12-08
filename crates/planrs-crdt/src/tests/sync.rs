use super::*;
#[cfg(feature = "server")]
use crate::update_skim::MAX_TYPE_DEPTH;

#[test]
fn concurrent_yrs_updates_converge() {
    let seed = note_document().encode_state();
    let mut left = CrdtDocument::new();
    let mut right = CrdtDocument::new();
    left.apply_update(&seed).unwrap();
    right.apply_update(&seed).unwrap();

    left.set_section(&SetSection {
        section: "title".into(),
        value: Value::String("left".into()),
    })
    .unwrap();
    right
        .set_section(&SetSection {
            section: "title".into(),
            value: Value::String("right".into()),
        })
        .unwrap();

    let left_update = left.encode_state();
    let right_update = right.encode_state();
    left.apply_update(&right_update).unwrap();
    right.apply_update(&left_update).unwrap();

    assert_eq!(left.snapshot().unwrap(), right.snapshot().unwrap());
}

// NFR-RELIABILITY-025: maps hold plain values. A shared type is refused
// as an entry of one, whether the update names the map or puts the type
// in the place of an entry the map already has.
#[cfg(feature = "server")]
#[test]
fn a_shared_type_is_never_an_entry_of_a_map() {
    let mut server = CrdtDocument::new();
    server
        .define_shape(
            "table".into(),
            BTreeMap::from([("refs".into(), SectionType::Array)]),
        )
        .unwrap();
    server
        .set_section(&SetSection {
            section: "refs".into(),
            value: json!([]),
        })
        .unwrap();
    server.set_property("status", &json!("draft")).unwrap();
    server
        .set_page_blocks(&json!([{ "id": "b", "type": "text", "value": "" }]))
        .unwrap();
    // Roots the core knows nothing of, as a browser makes them: a map
    // and a list, each holding a plain value.
    let (peer, _) = raw_peer(&server);
    let before = peer.transact().state_vector();
    peer.get_or_insert_map("map:anything")
        .insert(&mut peer.transact_mut(), "k", "plain");
    peer.get_or_insert_array("list:anything")
        .push_back(&mut peer.transact_mut(), "plain");
    let plain = peer.transact().encode_state_as_update_v1(&before);
    apply_delta(&mut server, &plain).unwrap();
    let state = server.encode_state();

    // A new entry: its update names the map, and is refused unread.
    let (peer, sections) = raw_peer(&server);
    let before = peer.transact().state_vector();
    sections.insert(
        &mut peer.transact_mut(),
        "more",
        yrs::ArrayPrelim::default(),
    );
    let named = peer.transact().encode_state_as_update_v1(&before);
    assert!(matches!(
        apply_delta(&mut server, &named),
        Err(CrdtError::InvalidUpdate(_))
    ));
    assert_eq!(server.encode_state(), state);

    // In the place of an entry, or next to an element: the update names
    // only the item it follows, so the document tells where that lies.
    // Refused before anything is applied, whatever the root is called.
    let beside = |root: &str, key: Option<&str>| {
        let (peer, _) = raw_peer(&server);
        let before = peer.transact().state_vector();
        let text = yrs::XmlTextPrelim::new("text");
        match key {
            Some(key) => {
                peer.get_or_insert_map(root)
                    .insert(&mut peer.transact_mut(), key, text);
            }
            None => {
                peer.get_or_insert_array(root)
                    .insert(&mut peer.transact_mut(), 1, text);
            }
        }
        peer.transact().encode_state_as_update_v1(&before)
    };
    for (root, key) in [
        (SECTIONS_ROOT, Some("refs")),
        (PROPERTIES_ROOT, Some("status")),
        (PAGE_BLOCKS_ROOT, Some("b")),
        ("map:anything", Some("k")),
        (PAGE_BLOCK_ORDER_ROOT, None),
        ("list:anything", None),
    ] {
        let replaced = beside(root, key);
        let mut copy = CrdtDocument::restore(&state, &[]).unwrap();
        assert!(
            matches!(
                copy.check_update(&decode_update(&replaced).unwrap()),
                Err(CrdtError::InvalidUpdate(message)) if message.contains("plain values")
            ),
            "{root}"
        );
        assert!(apply_delta(&mut copy, &replaced).is_err(), "{root}");
        assert_eq!(held(&copy), held(&server), "{root}");
    }
    // A device, which reads no update before Yrs does, still refuses
    // one in the roots its snapshot reads.
    for (root, key) in [(SECTIONS_ROOT, "refs"), (PROPERTIES_ROOT, "status")] {
        let mut device = CrdtDocument::restore(&state, &[]).unwrap();
        assert!(
            device.apply_update(&beside(root, Some(key))).is_err(),
            "{root}"
        );
        assert_eq!(held(&device), held(&server), "{root}");
    }

    // Next to an element of rich text, a type is where types belong.
    let (peer, _) = raw_peer(&server);
    body_text(&peer);
    let first = peer
        .transact()
        .encode_state_as_update_v1(&server.state_vector());
    apply_delta(&mut server, &first).unwrap();
    let before = peer.transact().state_vector();
    {
        use yrs::XmlFragment as _;
        peer.get_or_insert_xml_fragment("text:body").insert(
            &mut peer.transact_mut(),
            1,
            yrs::XmlTextPrelim::new("second"),
        );
    }
    let second = peer.transact().encode_state_as_update_v1(&before);
    assert!(!decode_update(&second).unwrap().type_anchors.is_empty());
    apply_delta(&mut server, &second).unwrap();
}

// NFR-RELIABILITY-029
#[cfg(feature = "server")]
#[test]
fn a_document_holds_a_bounded_number_of_roots() {
    let mut server = CrdtDocument::new();
    let peer = Doc::new();
    let held = server.root_count();
    // As many roots as fit, each holding one value.
    {
        let mut txn = peer.transact_mut();
        for index in held..MAX_ROOTS {
            txn.get_or_insert_map(format!("map:{index}"))
                .insert(&mut txn, "k", 1);
        }
    }
    let full = peer
        .transact()
        .encode_state_as_update_v1(&StateVector::default());
    apply_delta(&mut server, &full).unwrap();
    assert_eq!(server.root_count(), MAX_ROOTS);

    // One more is refused; a value in a root it has is not.
    let before = peer.transact().state_vector();
    peer.get_or_insert_map("map:one-more")
        .insert(&mut peer.transact_mut(), "k", 1);
    let more = peer.transact().encode_state_as_update_v1(&before);
    assert!(matches!(
        apply_delta(&mut server, &more),
        Err(CrdtError::InvalidUpdate(message)) if message.contains("roots")
    ));
}

// NFR-RELIABILITY-015: the stored delta is the update the client's
// update made on the server: the items it added and only its own
// deletions, however many deletions the document already holds.
#[cfg(feature = "server")]
#[test]
fn a_delta_carries_only_the_deletions_its_update_made() {
    use yrs::Text as _;

    let mut server = note_document();
    let (peer, _) = raw_peer(&server);
    let text = body_text(&peer);
    text.push(&mut peer.transact_mut(), &"x".repeat(200));
    for index in (0..100).rev() {
        text.remove_range(&mut peer.transact_mut(), index * 2, 1);
    }
    let history = peer
        .transact()
        .encode_state_as_update_v1(&server.state_vector());
    apply_delta(&mut server, &history).unwrap().unwrap();

    // An insert, sent as the state since the client's last one: its
    // bytes carry every deletion the document holds.
    let before = peer.transact().state_vector();
    text.push(&mut peer.transact_mut(), "tail");
    let insert = peer.transact().encode_state_as_update_v1(&before);
    assert!(!decode_update(&insert).unwrap().delete_set().is_empty());
    let delta = apply_delta(&mut server, &insert).unwrap().unwrap();
    assert!(decode_update(&delta).unwrap().delete_set().is_empty());
    assert!(
        delta.len() <= insert.len(),
        "{} > {}",
        delta.len(),
        insert.len()
    );

    // An insert and a deletion in one transaction: the delta carries
    // exactly that deletion.
    let before = peer.transact().state_vector();
    let own = {
        let mut txn = peer.transact_mut();
        text.push(&mut txn, "more");
        text.remove_range(&mut txn, 0, 1);
        txn.commit();
        txn.encode_update_v1()
    };
    let both = peer.transact().encode_state_as_update_v1(&before);
    let delta = apply_delta(&mut server, &both).unwrap().unwrap();
    let deleted = id_ranges(decode_update(&delta).unwrap().delete_set());
    assert_eq!(
        deleted,
        id_ranges(decode_update(&own).unwrap().delete_set())
    );
    assert_eq!(deleted.values().map(Vec::len).sum::<usize>(), 1);
    assert_eq!(server.state_vector(), peer.transact().state_vector());
}

// FR-COLLAB-020: an update that adds nothing the document lacks, a
// replay or the empty update, is a no-op: there is nothing to store.
#[cfg(feature = "server")]
#[test]
fn an_update_that_adds_nothing_is_a_no_op() {
    use yrs::Text as _;

    let mut server = note_document();
    let (peer, _) = raw_peer(&server);
    let before = peer.transact().state_vector();
    let text = body_text(&peer);
    text.push(&mut peer.transact_mut(), "hello");
    text.remove_range(&mut peer.transact_mut(), 0, 1);
    let update = peer.transact().encode_state_as_update_v1(&before);
    assert!(apply_delta(&mut server, &update).unwrap().is_some());

    let state = server.encode_state();
    let vector = server.state_vector();
    assert_eq!(apply_delta(&mut server, &update), Ok(None));
    assert_eq!(apply_delta(&mut server, &EMPTY_UPDATE), Ok(None));
    assert_eq!(server.state_vector(), vector);
    assert_eq!(server.encode_state(), state);
}

// FR-COLLAB-021, NFR-RELIABILITY-016: an update that skips changes the
// document does not have is refused before it is applied, leaving the
// document untouched: items past a client's clock, or deletions of
// items the document never received. Deleting its own items is no gap.
#[cfg(feature = "server")]
#[test]
fn an_update_that_skips_clocks_is_refused_without_changing_the_document() {
    use yrs::Text as _;

    let mut server = note_document();
    let (peer, _) = raw_peer(&server);
    let text = body_text(&peer);
    text.push(&mut peer.transact_mut(), "first");
    let before = peer.transact().state_vector();
    text.push(&mut peer.transact_mut(), " second");
    let gapped = peer.transact().encode_state_as_update_v1(&before);
    let before = peer.transact().state_vector();
    text.remove_range(&mut peer.transact_mut(), 0, 2);
    let unknown_deletion = peer.transact().encode_state_as_update_v1(&before);

    let state = server.encode_state();
    let vector = server.state_vector();
    for update in [&gapped, &unknown_deletion] {
        assert_eq!(
            server.check_update(&decode_update(update).unwrap()),
            Err(CrdtError::MissingPredecessors)
        );
        assert_eq!(
            apply_delta(&mut server, update),
            Err(CrdtError::MissingPredecessors)
        );
        assert_eq!(server.state_vector(), vector);
        assert_eq!(server.encode_state(), state);
    }

    let (other, _) = raw_peer(&server);
    let before = other.transact().state_vector();
    let text = body_text(&other);
    {
        let mut txn = other.transact_mut();
        text.push(&mut txn, "abc");
        text.remove_range(&mut txn, 1, 1);
    }
    let self_contained = other.transact().encode_state_as_update_v1(&before);
    assert_eq!(
        server.check_update(&decode_update(&self_contained).unwrap()),
        Ok(())
    );
    assert!(apply_delta(&mut server, &self_contained).unwrap().is_some());
}

// FR-COLLAB-021, NFR-RELIABILITY-016: an update whose items build on
// another client's item the document lacks skips no clock of its own;
// it is refused once applied.
#[cfg(feature = "server")]
#[test]
fn an_update_built_on_another_clients_missing_item_is_refused() {
    use yrs::Text as _;

    let mut server = note_document();
    let (author, _) = raw_peer(&server);
    let (editor, _) = raw_peer(&server);
    body_text(&author).push(&mut author.transact_mut(), "first");
    let typed = author
        .transact()
        .encode_state_as_update_v1(&server.state_vector());
    editor
        .transact_mut()
        .apply_update(Update::decode_v1(&typed).unwrap())
        .unwrap();
    let text = body_text(&editor);
    let before = editor.transact().state_vector();
    text.push(&mut editor.transact_mut(), " second");
    let built_on = decode_update(&editor.transact().encode_state_as_update_v1(&before)).unwrap();

    assert_eq!(server.check_update(&built_on), Ok(()));
    assert_eq!(
        server.apply_update_and_encode_delta(built_on),
        Err(CrdtError::MissingPredecessors)
    );
}

// NFR-RELIABILITY-017: a stored state may still carry data parked for
// missing predecessors. Restoring drops it, so the document holds no
// missing updates, and a later gapped update is still refused.
#[cfg(feature = "server")]
#[test]
fn restoring_drops_updates_parked_for_missing_predecessors() {
    use yrs::Text as _;

    let mut server = note_document();
    let base = server.encode_state();
    let base_held = held(&server);
    let (peer, _) = raw_peer(&server);
    let text = body_text(&peer);
    text.push(&mut peer.transact_mut(), "first");
    let before = peer.transact().state_vector();
    text.push(&mut peer.transact_mut(), " second");
    let gapped = peer.transact().encode_state_as_update_v1(&before);
    server.apply_update_unchecked(&gapped).unwrap();
    assert!(server.doc.transact().has_missing_updates());

    let before = peer.transact().state_vector();
    text.push(&mut peer.transact_mut(), " third");
    let later = peer.transact().encode_state_as_update_v1(&before);
    for mut restored in [
        CrdtDocument::restore(&server.encode_state(), &[]).unwrap(),
        CrdtDocument::restore(&base, std::slice::from_ref(&gapped)).unwrap(),
    ] {
        assert!(!restored.doc.transact().has_missing_updates());
        assert_eq!(restored.state_vector(), server.state_vector());
        assert_eq!(held(&restored), base_held);
        assert_eq!(
            apply_delta(&mut restored, &later),
            Err(CrdtError::MissingPredecessors)
        );
    }
}

// NFR-RELIABILITY-015: recorded local edits carry only the deletions
// they made, not the document's earlier ones, and bring a peer holding
// the earlier state to the same state.
#[test]
fn recorded_edits_carry_only_their_own_deletions() {
    let mut source = CrdtDocument::new();
    source
        .set_page_blocks(&json!([
            { "id": "a", "type": "text", "value": "a" },
            { "id": "b", "type": "text", "value": "b" },
            { "id": "c", "type": "text", "value": "c" },
            { "id": "d", "type": "text", "value": "d" }
        ]))
        .unwrap();
    source.remove_page_block(1).unwrap();
    source.remove_page_block(2).unwrap();
    assert!(
        !Update::decode_v1(&source.encode_state())
            .unwrap()
            .delete_set()
            .is_empty()
    );
    let mut peer = CrdtDocument::restore(&source.encode_state(), &[]).unwrap();

    source.enable_update_recording();
    assert_eq!(source.take_recorded_update().unwrap(), EMPTY_UPDATE);
    source
        .insert_page_block(1, &json!({ "id": "x", "type": "text", "value": "x" }))
        .unwrap();
    source.remove_page_block(1).unwrap();
    let taken = source.take_recorded_update().unwrap();
    let decoded = Update::decode_v1(&taken).unwrap();
    let deleted = id_ranges(decoded.delete_set());
    assert!(!deleted.is_empty());
    assert_eq!(deleted, id_ranges(&decoded.insertions(true)));
    assert_eq!(source.take_recorded_update().unwrap(), EMPTY_UPDATE);

    peer.apply_update(&taken).unwrap();
    assert_eq!(held(&peer), held(&source));
}

// A refused update leaves the document as it was (E7), and leaves the
// recorded edits as they were: it is no local edit. Later edits are
// still recorded.
#[test]
fn a_refused_update_leaves_the_document_and_its_recorded_edits() {
    let mut document = note_document();
    let mut peer = CrdtDocument::restore(&document.encode_state(), &[]).unwrap();
    document.enable_update_recording();
    document
        .set_section(&SetSection {
            section: "title".into(),
            value: json!("first"),
        })
        .unwrap();

    // A peer overwrites the title with a value of the wrong type.
    let (writer, sections) = raw_peer(&document);
    let before = writer.transact().state_vector();
    sections.insert(&mut writer.transact_mut(), "title", true);
    let invalid = writer.transact().encode_state_as_update_v1(&before);
    let state = held(&document);
    assert!(matches!(
        document.apply_update(&invalid),
        Err(CrdtError::InvalidValue { .. })
    ));
    assert_eq!(held(&document), state);

    document.set_property("status", &json!("draft")).unwrap();
    let taken = document.take_recorded_update().unwrap();
    let inserted = id_ranges(&Update::decode_v1(&taken).unwrap().insertions(true));
    assert!(!inserted.contains_key(&writer.client_id().get()));
    peer.apply_update(&taken).unwrap();
    assert_eq!(held(&peer), held(&document));
    assert_eq!(peer.get_properties().unwrap()["status"], json!("draft"));
}

// FR-COLLAB-021: the server stores only updates it can integrate. An
// update whose predecessors are missing would be parked by Yrs and
// carried, unvalidated, in every later state.
#[cfg(feature = "server")]
#[test]
fn an_update_with_missing_predecessors_is_refused() {
    use yrs::Text as _;

    let mut server = note_document();
    let (peer, _) = raw_peer(&server);
    let text = body_text(&peer);

    text.push(&mut peer.transact_mut(), "first");
    let before = peer.transact().state_vector();
    text.push(&mut peer.transact_mut(), " second");
    let gapped = peer.transact().encode_state_as_update_v1(&before);

    assert_eq!(
        apply_delta(&mut server, &gapped),
        Err(CrdtError::MissingPredecessors)
    );
}

#[test]
fn rejects_invalid_values_and_invalid_remote_updates_without_mutating_state() {
    let mut document = note_document();
    let before = document.snapshot().unwrap();
    let invalid = SetSection {
        section: "title".into(),
        value: Value::Bool(true),
    };

    assert!(matches!(
        document.set_section(&invalid),
        Err(CrdtError::InvalidValue { .. })
    ));
    assert!(document.apply_update(b"invalid").is_err());
    assert_eq!(document.snapshot().unwrap(), before);
}

/// Inserts `text` at `at` and returns the update that made it.
fn typed(doc: &Doc, at: u32, text: &str) -> Vec<u8> {
    // One clock a character, as typing takes.
    let root = doc.get_or_insert_array(PAGE_BLOCK_ORDER_ROOT);
    let before = doc.transact().state_vector();
    let mut txn = doc.transact_mut();
    root.insert_range(&mut txn, at, text.chars().map(String::from));
    drop(txn);
    doc.transact().encode_state_as_update_v1(&before)
}

// NFR-RELIABILITY-028: merging a trusted update says whether anything
// outside rich text changed, so typing does not make a reader read the
// snapshot again.
#[test]
fn a_trusted_merge_tells_typing_from_a_change_of_structure() {
    use yrs::Text as _;
    let mut source = CrdtDocument::new();
    let mut mirror = CrdtDocument::new();

    let peer = Doc::with_client_id(21);
    let text = body_text(&peer);
    text.insert(&mut peer.transact_mut(), 0, "typed");
    let typing = peer
        .transact()
        .encode_state_as_update_v1(&StateVector::default());
    assert!(!mirror.merge_trusted_update(&typing).unwrap());

    source.enable_update_recording();
    source.set_property("status", &json!("draft")).unwrap();
    let property = source.take_recorded_update().unwrap();
    assert!(mirror.merge_trusted_update(&property).unwrap());
    assert_eq!(mirror.get_properties().unwrap()["status"], json!("draft"));
    // The same update again changes nothing.
    assert!(!mirror.merge_trusted_update(&property).unwrap());

    source
        .set_page_blocks(&json!([{ "id": "a", "type": "text", "value": "" }]))
        .unwrap();
    let blocks = source.take_recorded_update().unwrap();
    assert!(mirror.merge_trusted_update(&blocks).unwrap());

    assert!(mirror.merge_trusted_update(b"invalid").is_err());
    assert_eq!(mirror.get_page_blocks().unwrap().len(), 1);
}

// FR-COLLAB-018: an update is named by the CRDT ids of the items it adds.
#[test]
fn an_update_is_named_by_the_clock_range_it_adds() {
    let doc = Doc::with_client_id(7);
    assert_eq!(update_id(&typed(&doc, 0, "hello")).unwrap(), "7:0-5");
    // A later update starts where the earlier one ended.
    assert_eq!(update_id(&typed(&doc, 5, "abc")).unwrap(), "7:5-8");
}

// FR-COLLAB-018: a merged update names every client, in ascending order.
#[test]
fn a_merged_update_names_each_client_in_order() {
    let late = Doc::with_client_id(900);
    let early = Doc::with_client_id(3);
    let merged = yrs::merge_updates_v1([
        typed(&late, 0, "xyz").as_slice(),
        typed(&early, 0, "ab").as_slice(),
    ])
    .unwrap();
    assert_eq!(update_id(&merged).unwrap(), "3:0-2,900:0-3");
}

// FR-COLLAB-018: an update that only deletes is named by its content,
// the same on every call.
#[test]
fn a_delete_only_update_is_named_by_its_hash() {
    let doc = Doc::with_client_id(5);
    let root = doc.get_or_insert_array(PAGE_BLOCK_ORDER_ROOT);
    typed(&doc, 0, "hello");
    let before = doc.transact().state_vector();
    {
        let mut txn = doc.transact_mut();
        root.remove_range(&mut txn, 1, 2);
    }
    let deleted = doc.transact().encode_state_as_update_v1(&before);
    let id = update_id(&deleted).unwrap();
    assert!(id.starts_with("h:"), "{id}");
    assert_eq!(id.len(), 18);
    assert!(
        id[2..]
            .chars()
            .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
    );
    assert_eq!(update_id(&deleted).unwrap(), id);
    assert_eq!(update_hash_id(&deleted), id);
    assert_ne!(update_hash_id(&[0, 0]), id);
}

#[test]
fn bytes_that_are_not_an_update_have_no_crdt_id() {
    assert!(matches!(
        update_id(&[0xff, 0xff, 0xff]),
        Err(CrdtError::InvalidUpdate(_))
    ));
}

/// Adds `count` elements to `peer`'s rich text, each inside the one
/// before, starting inside `top` (the root when there is none); returns
/// the update and the innermost element.
#[cfg(feature = "server")]
fn nest_elements(
    peer: &Doc,
    top: Option<&yrs::XmlElementRef>,
    count: u32,
) -> (Vec<u8>, yrs::XmlElementRef) {
    use yrs::XmlFragment as _;
    let root = peer.get_or_insert_xml_fragment("text:body");
    let before = peer.transact().state_vector();
    let mut txn = peer.transact_mut();
    let element = || yrs::XmlElementPrelim::empty("list");
    let mut current = match top {
        Some(top) => top.insert(&mut txn, 0, element()),
        None => root.insert(&mut txn, 0, element()),
    };
    for _ in 1..count {
        current = current.insert(&mut txn, 0, element());
    }
    drop(txn);
    (peer.transact().encode_state_as_update_v1(&before), current)
}

// NFR-RELIABILITY-022
#[cfg(feature = "server")]
#[test]
fn shared_types_nest_no_deeper_than_the_limit_across_updates() {
    let mut server = CrdtDocument::new();
    let peer = Doc::new();
    let (first, innermost) = nest_elements(&peer, None, 60);
    assert!(
        server
            .apply_update_and_encode_delta(decode_update(&first).unwrap())
            .unwrap()
            .is_some(),
        "60 deep is stored"
    );
    // 30 more below the innermost: 90 deep in all.
    let (second, innermost) = nest_elements(&peer, Some(&innermost), 30);
    server
        .apply_update_and_encode_delta(decode_update(&second).unwrap())
        .unwrap();
    assert!(server.validate().is_ok());

    // 20 more would make it 110 deep: counted with what the document
    // holds, and refused.
    let (third, _) = nest_elements(&peer, Some(&innermost), 20);
    let mut copy = CrdtDocument::restore(&server.encode_state(), &[]).unwrap();
    let refused = copy.apply_update_and_encode_delta(decode_update(&third).unwrap());
    assert_eq!(
        refused,
        Err(CrdtError::InvalidUpdate(
            "content nests deeper than a document may hold".into()
        ))
    );

    // Too deep in one update: refused before the Yrs decoder reads it.
    let (deep, _) = nest_elements(&Doc::new(), None, MAX_TYPE_DEPTH + 1);
    assert!(matches!(
        decode_update(&deep),
        Err(CrdtError::InvalidUpdate(_))
    ));
    // Naming it keeps nothing per item, so it does not count the depth
    // of types: the refusal names the update by its clocks.
    assert!(update_id(&deep).is_ok());
}

// NFR-RELIABILITY-022
#[cfg(feature = "server")]
#[test]
fn updates_yrs_cannot_read_safely_are_refused_before_it_reads_them() {
    // A value of 100,000 nested lists: Yrs would decode it by recursion.
    let mut deep = vec![1, 1, 1, 0, 8, 1, 1, b'r', 1];
    deep.extend(std::iter::repeat_n([117, 1], 100_000).flatten());
    deep.extend([126, 0]);
    // An item placed beside itself (y-crdt #720), and a clock that
    // wraps past the largest one (y-crdt #787).
    let beside_itself = [1, 1, 0, 0, 0x52, 0, 0, 0, 0, 0];
    let wrapping = [
        1, 2, 1, 0xff, 0xff, 0xff, 0xff, 0x0f, 4, 1, 1, b'r', 1, b'a', 4, 1, 1, b'r', 1, b'b', 0,
    ];
    for bytes in [&deep[..], &beside_itself, &wrapping] {
        assert!(matches!(
            decode_update(bytes),
            Err(CrdtError::InvalidUpdate(_))
        ));
        assert!(update_id(bytes).is_err(), "named by its hash instead");
    }
    let mut server = note_document();
    let before = server.encode_state();
    assert!(decode_update(&deep).is_err());
    assert_eq!(server.encode_state(), before);
    // What the product writes still reads: a value nested as deep as
    // one may be.
    let peer = Doc::new();
    let properties = peer.get_or_insert_map(PROPERTIES_ROOT);
    let mut value = Any::Null;
    for _ in 0..update_skim::MAX_VALUE_DEPTH {
        value = Any::Array(vec![value].into());
    }
    properties.insert(&mut peer.transact_mut(), "deep", value);
    let update = peer
        .transact()
        .encode_state_as_update_v1(&StateVector::default());
    server
        .apply_update_and_encode_delta(decode_update(&update).unwrap())
        .unwrap();
}

// NFR-RELIABILITY-023
#[cfg(feature = "server")]
#[test]
fn a_panic_inside_yrs_refuses_the_update_and_leaves_nothing_to_wait_on() {
    let mut server = note_document();
    let mut client = CrdtDocument::restore(&server.encode_state(), &[]).unwrap();
    client.enable_update_recording();
    client
        .set_section(&SetSection {
            section: "title".into(),
            value: json!("typed"),
        })
        .unwrap();
    let update = client.take_recorded_update().unwrap();

    PANIC_WHILE_APPLYING.with(|panic| panic.set(true));
    let refused = server.apply_update_and_encode_delta(decode_update(&update).unwrap());
    PANIC_WHILE_APPLYING.with(|panic| panic.set(false));
    assert_eq!(
        refused,
        Err(CrdtError::InvalidUpdate(
            "the update cannot be applied".into()
        ))
    );
    // The caller lets go of the document; until then it is an empty
    // one that answers, not one a broken transaction still holds.
    assert_eq!(server.state_vector(), StateVector::default());
    assert!(server.get_properties().unwrap().is_empty());
    drop(server);
}

// NFR-RELIABILITY-018, NFR-RELIABILITY-015
#[cfg(feature = "server")]
#[test]
fn edits_made_on_one_copy_share_one_client_and_carry_only_their_change() {
    let mut document = note_document();
    let set = |title: &str| SetSection {
        section: "title".into(),
        value: json!(title),
    };
    let mut clients = BTreeSet::new();
    let mut peer = CrdtDocument::restore(&document.encode_state(), &[]).unwrap();
    for title in ["one", "two", "three"] {
        let (result, delta) =
            document.edit_and_encode_delta(|document| document.set_section(&set(title)));
        result.unwrap();
        let delta = delta.expect("the edit changed the document");
        let decoded = decode_update(&delta).unwrap();
        clients.extend(
            decoded
                .insertions(true)
                .iter()
                .map(|(client, _)| client.get()),
        );
        // The delta alone brings a peer to the same value.
        peer.apply_update(&delta).unwrap();
        assert_eq!(peer.get_section("title").unwrap(), Some(json!(title)));
    }
    assert_eq!(clients.len(), 1, "one client authored every edit");
    // The shape's author and the edits' author are the same copy.
    assert_eq!(document.state_vector().len(), 1);

    // An edit refused before it changes anything records nothing, so
    // the copy can be kept.
    let before = document.encode_state();
    let (result, delta) = document.edit_and_encode_delta(|document| {
        document.set_section(&SetSection {
            section: "title".into(),
            value: json!(7),
        })
    });
    assert!(matches!(result, Err(CrdtError::InvalidValue { .. })));
    assert!(delta.is_none());
    assert_eq!(document.encode_state(), before);

    // Later recording is not left subscribed: a plain edit afterwards
    // is not captured by the next call.
    document.set_section(&set("four")).unwrap();
    let (result, delta) = document.edit_and_encode_delta(|_| Ok(()));
    result.unwrap();
    assert!(delta.is_none());
}

// Restoring applies the snapshot and the whole tail in one transaction;
// the result is the one applying them one by one gives, deletions
// included.
#[test]
fn restoring_in_one_transaction_matches_applying_updates_one_by_one() {
    let mut source = note_document();
    let snapshot = source.encode_state();
    source.enable_update_recording();
    let mut tail = Vec::new();
    let mut record = |source: &mut CrdtDocument| {
        tail.push(source.take_recorded_update().unwrap());
    };
    source.set_section(&title("one")).unwrap();
    record(&mut source);
    source
        .set_page_blocks(&json!([
            { "id": "a", "type": "text", "value": "a" },
            { "id": "b", "type": "text", "value": "b" },
            { "id": "c", "type": "text", "value": "c" }
        ]))
        .unwrap();
    record(&mut source);
    source.set_property("status", &json!("draft")).unwrap();
    record(&mut source);
    source.remove_page_block(1).unwrap();
    record(&mut source);
    source.set_section(&title("two")).unwrap();
    record(&mut source);
    source.remove_property("status").unwrap();
    record(&mut source);
    assert_eq!(tail.len(), 6);

    let restored = CrdtDocument::restore(&snapshot, &tail).unwrap();
    let mut one_by_one = CrdtDocument::new();
    one_by_one.apply_update_unchecked(&snapshot).unwrap();
    for update in &tail {
        one_by_one.apply_update_unchecked(update).unwrap();
    }
    assert_eq!(held(&restored), held(&one_by_one));
    assert_eq!(held(&restored), held(&source));
    assert_eq!(
        restored.get_page_blocks().unwrap(),
        source.get_page_blocks().unwrap()
    );
    assert_eq!(restored.get_section("title").unwrap(), Some(json!("two")));
    assert!(restored.get_properties().unwrap().is_empty());

    assert!(CrdtDocument::restore(&snapshot, &[tail[0].clone(), b"invalid".to_vec()]).is_err());
}
