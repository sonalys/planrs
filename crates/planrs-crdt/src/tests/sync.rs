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
    let (peer, _) = raw_peer(&server);
    let before = peer.transact().state_vector();
    peer.get_or_insert_map("map:anything")
        .insert(&mut peer.transact_mut(), "k", "plain");
    peer.get_or_insert_array("list:anything")
        .push_back(&mut peer.transact_mut(), "plain");
    let plain = peer.transact().encode_state_as_update_v1(&before);
    apply_delta(&mut server, &plain).unwrap();
    let state = server.encode_state();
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
    for (root, key) in [(SECTIONS_ROOT, "refs"), (PROPERTIES_ROOT, "status")] {
        let mut device = CrdtDocument::restore(&state, &[]).unwrap();
        assert!(
            device.apply_update(&beside(root, Some(key))).is_err(),
            "{root}"
        );
        assert_eq!(held(&device), held(&server), "{root}");
    }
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
#[cfg(feature = "server")]
#[test]
fn a_document_holds_a_bounded_number_of_roots() {
    let mut server = CrdtDocument::new();
    let peer = Doc::new();
    let held = server.root_count();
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
    let before = peer.transact().state_vector();
    peer.get_or_insert_map("map:one-more")
        .insert(&mut peer.transact_mut(), "k", 1);
    let more = peer.transact().encode_state_as_update_v1(&before);
    assert!(matches!(
        apply_delta(&mut server, &more),
        Err(CrdtError::InvalidUpdate(message)) if message.contains("roots")
    ));
}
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
fn typed(doc: &Doc, at: u32, text: &str) -> Vec<u8> {
    let root = doc.get_or_insert_array(PAGE_BLOCK_ORDER_ROOT);
    let before = doc.transact().state_vector();
    let mut txn = doc.transact_mut();
    root.insert_range(&mut txn, at, text.chars().map(String::from));
    drop(txn);
    doc.transact().encode_state_as_update_v1(&before)
}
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
    assert!(!mirror.merge_trusted_update(&property).unwrap());

    source
        .set_page_blocks(&json!([{ "id": "a", "type": "text", "value": "" }]))
        .unwrap();
    let blocks = source.take_recorded_update().unwrap();
    assert!(mirror.merge_trusted_update(&blocks).unwrap());

    assert!(mirror.merge_trusted_update(b"invalid").is_err());
    assert_eq!(mirror.get_page_blocks().unwrap().len(), 1);
}
#[test]
fn an_update_is_named_by_the_clock_range_it_adds() {
    let doc = Doc::with_client_id(7);
    assert_eq!(update_id(&typed(&doc, 0, "hello")).unwrap(), "7:0-5");
    assert_eq!(update_id(&typed(&doc, 5, "abc")).unwrap(), "7:5-8");
}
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
    let (second, innermost) = nest_elements(&peer, Some(&innermost), 30);
    server
        .apply_update_and_encode_delta(decode_update(&second).unwrap())
        .unwrap();
    assert!(server.validate().is_ok());
    let (third, _) = nest_elements(&peer, Some(&innermost), 20);
    let mut copy = CrdtDocument::restore(&server.encode_state(), &[]).unwrap();
    let refused = copy.apply_update_and_encode_delta(decode_update(&third).unwrap());
    assert_eq!(
        refused,
        Err(CrdtError::InvalidUpdate(
            "content nests deeper than a document may hold".into()
        ))
    );
    let (deep, _) = nest_elements(&Doc::new(), None, MAX_TYPE_DEPTH + 1);
    assert!(matches!(
        decode_update(&deep),
        Err(CrdtError::InvalidUpdate(_))
    ));
    assert!(update_id(&deep).is_ok());
}
#[cfg(feature = "server")]
#[test]
fn updates_yrs_cannot_read_safely_are_refused_before_it_reads_them() {
    let mut deep = vec![1, 1, 1, 0, 8, 1, 1, b'r', 1];
    deep.extend(std::iter::repeat_n([117, 1], 100_000).flatten());
    deep.extend([126, 0]);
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
    assert_eq!(server.state_vector(), StateVector::default());
    assert!(server.get_properties().unwrap().is_empty());
    drop(server);
}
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
        peer.apply_update(&delta).unwrap();
        assert_eq!(peer.get_section("title").unwrap(), Some(json!(title)));
    }
    assert_eq!(clients.len(), 1, "one client authored every edit");
    assert_eq!(document.state_vector().len(), 1);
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
    document.set_section(&set("four")).unwrap();
    let (result, delta) = document.edit_and_encode_delta(|_| Ok(()));
    result.unwrap();
    assert!(delta.is_none());
}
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

#[cfg(feature = "server")]
#[test]
fn restore_content_from_emits_forward_delta_for_maps_lists_and_rich_text() {
    use yrs::{XmlElementPrelim, XmlFragment as _, XmlTextPrelim};

    let mut original = note_document();
    original.set_section(&title("v1")).unwrap();
    original.set_property("status", &json!("open")).unwrap();
    original
        .set_page_blocks(&json!([
            { "id": "b1", "type": "text", "value": "first" }
        ]))
        .unwrap();
    {
        let body = original.doc.get_or_insert_xml_fragment(BODY_ROOT);
        let mut txn = original.doc.transact_mut();
        let paragraph = body.push_back(&mut txn, XmlElementPrelim::empty("paragraph"));
        paragraph.push_back(&mut txn, XmlTextPrelim::new("Original paragraph"));
    }
    let historical_snapshot = original.encode_state();

    let mut live = CrdtDocument::restore(&historical_snapshot, &[]).unwrap();
    let mut peer = CrdtDocument::restore(&historical_snapshot, &[]).unwrap();
    live.set_section(&title("v2")).unwrap();
    live.set_property("status", &json!("closed")).unwrap();
    live.set_property("extra", &json!("remove-me")).unwrap();
    live.set_page_blocks(&json!([
        { "id": "b1", "type": "text", "value": "first" },
        { "id": "b2", "type": "text", "value": "second" }
    ]))
    .unwrap();
    {
        let body = live.doc.get_or_insert_xml_fragment(BODY_ROOT);
        let mut txn = live.doc.transact_mut();
        let len = body.len(&txn);
        body.remove_range(&mut txn, 0, len);
        let paragraph = body.push_back(&mut txn, XmlElementPrelim::empty("paragraph"));
        paragraph.push_back(&mut txn, XmlTextPrelim::new("Mutated paragraph"));
    }
    peer.apply_update(&live.encode_state()).unwrap();

    let (result, delta) =
        live.edit_and_encode_delta(|doc| doc.restore_content_from(&historical_snapshot));
    result.unwrap();
    let forward_delta = delta.expect("restoring historical snapshot emits a forward CRDT delta");

    peer.apply_update(&forward_delta).unwrap();
    assert_eq!(peer.get_section("title").unwrap(), Some(json!("v1")));
    let props = peer.get_properties().unwrap();
    assert_eq!(props.get("status"), Some(&json!("open")));
    assert_eq!(props.get("extra"), None);
    assert_eq!(
        peer.get_page_blocks().unwrap(),
        vec![json!({ "id": "b1", "type": "text", "value": "first" })]
    );
    assert!(peer.extract_search_text().contains("Original paragraph"));
    assert!(!peer.extract_search_text().contains("Mutated paragraph"));
}

#[cfg(feature = "server")]
#[test]
fn restore_content_from_preserves_flow_sections_refs_widgets_and_labels() {
    use yrs::{GetString as _, Xml as _, XmlElementPrelim, XmlFragment as _, XmlTextPrelim};

    let original = CrdtDocument::new();
    {
        let body = original.doc.get_or_insert_xml_fragment(BODY_ROOT);
        let labels = original.doc.get_or_insert_xml_fragment(LABELS_ROOT);
        let mut txn = original.doc.transact_mut();
        let section = body.push_back(&mut txn, XmlElementPrelim::empty("section"));
        section.insert_attribute(&mut txn, "id", "sec-1");
        section.insert_attribute(&mut txn, "kind", "text");
        let p = section.push_back(&mut txn, XmlElementPrelim::empty("p"));
        p.push_back(&mut txn, XmlTextPrelim::new("See "));
        let reference = p.push_back(&mut txn, XmlElementPrelim::empty("ref"));
        reference.insert_attribute(&mut txn, "doc", "0190a000-0000-7000-8000-000000000001");
        reference.insert_attribute(&mut txn, "label", "Feature tour");
        let widget = body.push_back(&mut txn, XmlElementPrelim::empty("widget"));
        widget.insert_attribute(&mut txn, "id", "wid-1");
        widget.insert_attribute(&mut txn, "kind", "checklist");

        let label = labels.push_back(&mut txn, XmlElementPrelim::empty("label"));
        label.insert_attribute(&mut txn, "id", "item-1");
        let doc_el = label.push_back(&mut txn, XmlElementPrelim::empty("doc"));
        let lp = doc_el.push_back(&mut txn, XmlElementPrelim::empty("p"));
        lp.push_back(&mut txn, XmlTextPrelim::new("Keep me"));
    }
    let historical = original.encode_state();
    let expected_labels = {
        let labels = original.doc.get_or_insert_xml_fragment(LABELS_ROOT);
        let txn = original.doc.transact();
        labels.get_string(&txn)
    };

    let mut live = CrdtDocument::restore(&historical, &[]).unwrap();
    {
        let body = live.doc.get_or_insert_xml_fragment(BODY_ROOT);
        let mut txn = live.doc.transact_mut();
        let len = body.len(&txn);
        body.remove_range(&mut txn, 0, len);
        let section = body.push_back(&mut txn, XmlElementPrelim::empty("section"));
        section.insert_attribute(&mut txn, "id", "sec-1");
        section.insert_attribute(&mut txn, "kind", "text");
        let p = section.push_back(&mut txn, XmlElementPrelim::empty("p"));
        p.push_back(&mut txn, XmlTextPrelim::new("Edited body"));
    }
    let mut peer = CrdtDocument::restore(&live.encode_state(), &[]).unwrap();

    let (result, delta) = live.edit_and_encode_delta(|doc| doc.restore_content_from(&historical));
    result.unwrap();
    peer.apply_update(&delta.unwrap()).unwrap();

    let orig_body = original.doc.get_or_insert_xml_fragment(BODY_ROOT);
    let peer_body = peer.doc.get_or_insert_xml_fragment(BODY_ROOT);
    let orig_txn = original.doc.transact();
    let peer_txn = peer.doc.transact();
    assert!(xml_fragment_eq(
        &orig_txn, &orig_body, &peer_txn, &peer_body
    ));
    let restored_body = peer_body.get_string(&peer_txn);
    assert!(restored_body.contains("See "));
    assert!(restored_body.contains("0190a000-0000-7000-8000-000000000001"));
    assert!(restored_body.contains("Feature tour"));
    assert!(restored_body.contains("<widget"));
    assert!(restored_body.contains("wid-1"));
    drop(orig_txn);
    drop(peer_txn);
    let restored_labels = {
        let labels = peer.doc.get_or_insert_xml_fragment(LABELS_ROOT);
        let txn = peer.doc.transact();
        labels.get_string(&txn)
    };
    assert_eq!(restored_labels, expected_labels);
}

#[test]
fn apply_update_rolls_back_when_benign_update_unblocks_invalid_pending_update() {
    let base = CrdtDocument::with_client_id(1);
    base.fields
        .insert(&mut base.doc.transact_mut(), "e1|checked", Any::Bool(false));
    let initial = base.encode_state();

    let mut peer = CrdtDocument::with_client_id(2);
    peer.apply_update(&initial).unwrap();
    let sv0 = peer.doc.transact().state_vector();
    peer.fields
        .insert(&mut peer.doc.transact_mut(), "e1|checked", Any::Bool(true));
    let u1 = peer.doc.transact().encode_state_as_update_v1(&sv0);
    let sv1 = peer.doc.transact().state_vector();
    {
        let mut txn = peer.doc.transact_mut();
        peer.fields.insert(&mut txn, "e1|checked", Any::Bool(false));
        peer.properties
            .insert(&mut txn, "folder", Any::String("evil".into()));
    }
    let u2 = peer.doc.transact().encode_state_as_update_v1(&sv1);

    let mut victim = CrdtDocument::with_client_id(3);
    victim.apply_update(&initial).unwrap();
    victim.apply_update(&u2).unwrap();
    assert!(victim.doc.transact().has_missing_updates());
    assert!(victim.validate().is_ok());
    let state_before_u1 = victim.encode_state();

    let err = victim.apply_update(&u1).unwrap_err();
    assert!(matches!(err, CrdtError::StructuralProperty(ref k) if k == "folder"));
    assert!(victim.validate().is_ok());
    let snap = victim.snapshot().unwrap();
    assert!(!snap.properties.contains_key("folder"));
    assert_eq!(victim.encode_state(), state_before_u1);
}

#[test]
fn rebuild_keeping_preserves_automation_users_groups_and_writers() {
    let mut doc = CrdtDocument::with_client_id(1);
    let users = BTreeMap::from([("u1".to_owned(), "Alice".to_owned())]);
    let groups = BTreeMap::from([("eng".to_owned(), vec!["u1".to_owned()])]);
    let writers = Some(vec!["u1".to_owned()]);
    doc.set_automation_users(users.clone());
    doc.set_automation_groups(groups.clone());
    doc.set_document_writers(writers.clone());
    doc.set_property_schema_context(Some("projects/roadmap"), 4);
    let peer = CrdtDocument::with_client_id(2);
    peer.properties.insert(
        &mut peer.doc.transact_mut(),
        "folder",
        Any::String("evil".into()),
    );
    let invalid = peer.encode_state();
    assert!(doc.apply_update(&invalid).is_err());
    assert_eq!(doc.automation_users, users);
    assert_eq!(doc.automation_groups, groups);
    assert_eq!(doc.document_writers, writers);
    assert_eq!(
        doc.property_schema_context,
        Some(("projects/roadmap".to_owned(), 4))
    );
}

#[test]
fn rejected_apply_update_preserves_pending_dirty_flags_and_blocks_phantom_flags() {
    let mut doc = CrdtDocument::with_client_id(1);
    doc.set_automation(
        "a1",
        &json!({
            "name": "Valid",
            "enabled": true,
            "context": {
                "x": { "kind": "property", "name": "X" }
            },
            "when": [{ "kind": "changed", "handle": "x" }],
            "then": [{ "kind": "set", "handle": "x", "value": "1" }]
        }),
    )
    .unwrap();
    doc.set_page_blocks(&json!([{
        "id": "0190a000-0000-7000-8000-0000000000aa",
        "type": "poll",
        "poll": { "question": "Ready?" }
    }]))
    .unwrap();
    doc.set_property("foo", &json!({ "type": "string", "value": "bar" }))
        .unwrap();

    let bad = Doc::with_client_id(2);
    {
        let mut txn = bad.transact_mut();
        txn.get_or_insert_map(AUTOMATIONS_ROOT).insert(
            &mut txn,
            "too_big",
            Any::String("x".repeat(MAX_AUTOMATION_ENTRY_BYTES + 100).into()),
        );
        txn.get_or_insert_map(MENTIONS_ROOT)
            .insert(&mut txn, "phantom_user", Any::Bool(true));
        txn.get_or_insert_map(COMMENTERS_ROOT).insert(
            &mut txn,
            "phantom_commenter",
            Any::Bool(true),
        );
    }
    let bad_update = bad
        .transact()
        .encode_state_as_update_v1(&StateVector::default());
    assert!(doc.apply_update(&bad_update).is_err());

    assert!(doc.take_properties_changed());
    assert!(doc.take_search_text_changed());
    assert!(doc.take_triggers_dirty());
    assert!(!doc.take_mentions_changed());
    assert!(!doc.take_commenters_changed());
    #[cfg(feature = "server")]
    {
        assert!(doc.take_automations_changed());
        assert!(doc.take_page_blocks_changed());
        assert!(!doc.take_references_changed());
    }
}

#[test]
fn apply_update_rejects_malformed_automations_fields_roots_and_references_without_leaking() {
    let apply_raw = |target: &mut CrdtDocument, build: &dyn Fn(&Doc)| -> Result<(), CrdtError> {
        let rogue = Doc::with_client_id(99);
        build(&rogue);
        let update = rogue
            .transact()
            .encode_state_as_update_v1(&StateVector::default());
        target.apply_update(&update)
    };

    let mut target = CrdtDocument::with_client_id(1);
    assert!(
        apply_raw(&mut target, &|rogue| {
            let m = rogue.get_or_insert_map(AUTOMATIONS_ROOT);
            m.insert(&mut rogue.transact_mut(), "bad", Any::String("nope".into()));
        })
        .is_err()
    );
    assert!(
        target
            .yrs_doc()
            .transact()
            .get_map(AUTOMATIONS_ROOT)
            .and_then(|m| m.get(&target.yrs_doc().transact(), "bad"))
            .is_none()
    );

    assert!(
        apply_raw(&mut target, &|rogue| {
            let m = rogue.get_or_insert_map(AUTOMATIONS_ROOT);
            m.insert(
                &mut rogue.transact_mut(),
                "buf",
                Any::Buffer(vec![1u8, 2, 3].into()),
            );
        })
        .is_err()
    );
    assert!(
        target
            .yrs_doc()
            .transact()
            .get_map(AUTOMATIONS_ROOT)
            .and_then(|m| m.get(&target.yrs_doc().transact(), "buf"))
            .is_none()
    );

    assert!(
        apply_raw(&mut target, &|rogue| {
            let m = rogue.get_or_insert_map(AUTOMATIONS_ROOT);
            m.insert(
                &mut rogue.transact_mut(),
                "",
                Any::from(std::collections::HashMap::<String, Any>::new()),
            );
        })
        .is_err()
    );
    assert!(
        target
            .yrs_doc()
            .transact()
            .get_map(AUTOMATIONS_ROOT)
            .and_then(|m| m.get(&target.yrs_doc().transact(), ""))
            .is_none()
    );

    assert!(
        apply_raw(&mut target, &|rogue| {
            let m = rogue.get_or_insert_map(AUTOMATIONS_ROOT);
            m.insert(
                &mut rogue.transact_mut(),
                "nan_auto",
                Any::from(std::collections::HashMap::<String, Any>::from([
                    ("name".to_owned(), Any::String("NaN".into())),
                    ("bad".to_owned(), Any::Number(Number::Float(f64::NAN))),
                ])),
            );
        })
        .is_err()
    );
    assert!(
        target
            .yrs_doc()
            .transact()
            .get_map(AUTOMATIONS_ROOT)
            .and_then(|m| m.get(&target.yrs_doc().transact(), "nan_auto"))
            .is_none()
    );

    let field_key = "0190a000-0000-7000-8000-000000000099|val";
    assert!(
        apply_raw(&mut target, &|rogue| {
            let m = rogue.get_or_insert_map(FIELDS_ROOT);
            m.insert(
                &mut rogue.transact_mut(),
                field_key,
                Any::Number(Number::Float(f64::NAN)),
            );
        })
        .is_err()
    );
    assert!(
        target
            .yrs_doc()
            .transact()
            .get_map(FIELDS_ROOT)
            .and_then(|m| m.get(&target.yrs_doc().transact(), field_key))
            .is_none()
    );

    let nested = |depth: usize| {
        let mut value = Any::Number(Number::Int(1));
        for _ in 0..depth {
            value = Any::Array(vec![value].into());
        }
        value
    };
    let mut ok_depth = CrdtDocument::with_client_id(1);
    assert!(
        apply_raw(&mut ok_depth, &|rogue| {
            let m = rogue.get_or_insert_map(FIELDS_ROOT);
            m.insert(
                &mut rogue.transact_mut(),
                field_key,
                nested(update_skim::MAX_VALUE_DEPTH),
            );
        })
        .is_ok()
    );
    let mut too_deep = CrdtDocument::with_client_id(1);
    assert!(
        apply_raw(&mut too_deep, &|rogue| {
            let m = rogue.get_or_insert_map(FIELDS_ROOT);
            m.insert(
                &mut rogue.transact_mut(),
                field_key,
                nested(update_skim::MAX_VALUE_DEPTH + 1),
            );
        })
        .is_err()
    );
    assert!(
        too_deep
            .yrs_doc()
            .transact()
            .get_map(FIELDS_ROOT)
            .and_then(|m| m.get(&too_deep.yrs_doc().transact(), field_key))
            .is_none()
    );

    let mut ref_target = CrdtDocument::with_client_id(1);
    assert!(
        apply_raw(&mut ref_target, &|rogue| {
            let m = rogue.get_or_insert_map(REFERENCES_ROOT);
            let mut txn = rogue.transact_mut();
            for i in 0..=MAX_REFERENCES {
                m.insert(&mut txn, format!("ref_{i}"), Any::String("all".into()));
            }
        })
        .is_err()
    );
    assert_eq!(
        ref_target
            .yrs_doc()
            .transact()
            .get_map(REFERENCES_ROOT)
            .map_or(0, |m| m.len(&ref_target.yrs_doc().transact())),
        0
    );

    let mut root_target = CrdtDocument::with_client_id(1);
    assert!(
        apply_raw(&mut root_target, &|rogue| {
            let mut txn = rogue.transact_mut();
            for i in 0..=MAX_ROOTS {
                txn.get_or_insert_map(format!("map:r_{i}"))
                    .insert(&mut txn, "k", 1);
            }
        })
        .is_err()
    );
    assert!(root_target.root_count() <= MAX_ROOTS);
}

#[test]
fn tombstone_resurrection_at_max_references_rolls_back_without_phantom_dirty_flags() {
    let mut doc = CrdtDocument::with_client_id(1);
    {
        let mut txn = doc.doc.transact_mut();
        doc.references
            .insert(&mut txn, "tomb", Any::String("all".into()));
    }
    {
        let mut txn = doc.doc.transact_mut();
        doc.references.remove(&mut txn, "tomb");
    }

    let peer = Doc::with_client_id(2);
    {
        let init = doc.encode_state();
        let decoded = Update::decode_v1(&init).unwrap();
        peer.transact_mut().apply_update(decoded).unwrap();
    }
    let sv_before = peer.transact().state_vector();
    {
        let refs = peer.get_or_insert_map(REFERENCES_ROOT);
        let mut txn = peer.transact_mut();
        refs.insert(&mut txn, "tomb", Any::String("resurrected".into()));
    }
    let resurrect_update = peer.transact().encode_state_as_update_v1(&sv_before);

    {
        let mut txn = doc.doc.transact_mut();
        for i in 0..MAX_REFERENCES {
            doc.references
                .insert(&mut txn, format!("ref_{i}"), Any::String("all".into()));
        }
    }
    let _ = doc.take_properties_changed();
    let _ = doc.take_mentions_changed();
    #[cfg(feature = "server")]
    let _ = doc.take_references_changed();

    doc.set_property("keep", &json!({ "type": "string", "value": "dirty" }))
        .unwrap();

    let decoded_resurrect = Update::decode_v1(&resurrect_update).unwrap();
    assert!(!update_skim::can_apply_without_backup(
        &doc.doc,
        &doc.fields,
        &resurrect_update,
        &decoded_resurrect,
    ));

    assert!(doc.apply_update(&resurrect_update).is_err());
    {
        let txn = doc.doc.transact();
        assert_eq!(doc.references.len(&txn) as usize, MAX_REFERENCES);
        assert!(doc.references.get(&txn, "tomb").is_none());
    }
    assert!(doc.take_properties_changed());
    assert!(!doc.take_mentions_changed());
    #[cfg(feature = "server")]
    assert!(!doc.take_references_changed());
    assert!(doc.validate().is_ok());
}

#[test]
fn validate_direct_enforces_max_references_on_references_mentions_and_commenters() {
    for root in [REFERENCES_ROOT, MENTIONS_ROOT, COMMENTERS_ROOT] {
        let doc = CrdtDocument::with_client_id(1);
        {
            let map = doc.doc.get_or_insert_map(root);
            let mut txn = doc.doc.transact_mut();
            for i in 0..=MAX_REFERENCES {
                map.insert(&mut txn, format!("k_{i}"), Any::Bool(true));
            }
        }
        assert!(doc.validate().is_err(), "{root} should exceed cap");
    }
}
