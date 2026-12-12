use super::*;

#[test]
fn inline_reference_label_updates_reach_snapshot_and_upstream_replica() {
    let section_id = planrs_api::PageSectionId::new().to_string();
    let target_id = planrs_api::DocumentId::new().to_string();
    let reference_section = |label: &str| {
        json!({
            "id": section_id,
            "type": "text",
            "value": format!(
                "<p>See <span data-doc-ref=\"{target_id}\" data-doc-property=\"title\" class=\"document-reference\">{label}</span></p>"
            ),
        })
    };

    let mut source = CrdtDocument::new();
    source
        .define_shape(
            "page".into(),
            BTreeMap::from([
                ("checklist".into(), SectionType::Array),
                ("scratch".into(), SectionType::String),
            ]),
        )
        .unwrap();
    source
        .set_page_blocks(&Value::Array(vec![reference_section("Cached title")]))
        .unwrap();

    let mut upstream = CrdtDocument::new();
    upstream.apply_update(&source.encode_state()).unwrap();

    source
        .set_page_block(0, &reference_section("Resolved title"))
        .unwrap();

    let snapshot = source.snapshot().unwrap();
    assert_eq!(
        snapshot.blocks[0]["value"],
        reference_section("Resolved title")["value"]
    );
    assert!(
        snapshot.blocks[0]["value"]
            .as_str()
            .unwrap()
            .contains("Resolved title")
    );

    upstream.apply_update(&source.encode_state()).unwrap();
    let upstream_snapshot = upstream.snapshot().unwrap();
    assert_eq!(
        upstream_snapshot.blocks[0]["value"],
        reference_section("Resolved title")["value"]
    );
    assert_eq!(
        upstream_snapshot.blocks[0]["value"],
        snapshot.blocks[0]["value"]
    );
}

#[cfg(feature = "server")]
#[test]
fn section_changes_are_reported_without_scanning_the_document() {
    let mut document = note_document();
    document.take_section_changes();
    document
        .set_section(&SetSection {
            section: "title".into(),
            value: Value::String("updated".into()),
        })
        .unwrap();

    assert_eq!(document.take_section_changes(), vec!["title"]);
    assert_eq!(
        document.get_section("title").unwrap(),
        Some(Value::String("updated".into()))
    );
}

#[test]
fn properties_are_not_shaped_sections_and_merge_per_key() {
    let mut left = CrdtDocument::new();
    let mut right = CrdtDocument::new();
    left.set_property("status", &serde_json::json!("Draft"))
        .unwrap();
    right
        .set_property("title", &serde_json::json!("Notes"))
        .unwrap();

    let left_update = left.encode_state();
    let right_update = right.encode_state();
    left.apply_update(&right_update).unwrap();
    right.apply_update(&left_update).unwrap();

    assert_eq!(left.snapshot().unwrap(), right.snapshot().unwrap());
    assert_eq!(
        left.get_properties().unwrap().get("status"),
        Some(&serde_json::json!("Draft"))
    );
    assert_eq!(
        left.get_properties().unwrap().get("title"),
        Some(&serde_json::json!("Notes"))
    );

    let mut shaped = CrdtDocument::new();
    shaped
        .define_shape(
            "page".into(),
            BTreeMap::from([("title".into(), SectionType::String)]),
        )
        .unwrap();
    assert!(matches!(
        shaped.set_section(&SetSection {
            section: PROPERTIES_SECTION.into(),
            value: serde_json::json!({"status": "Draft"}),
        }),
        Err(CrdtError::UnknownSection { .. })
    ));
}

#[cfg(feature = "server")]
#[test]
fn property_changes_are_reported_as_the_reserved_section() {
    let mut document = CrdtDocument::new();
    document.take_section_changes();
    document
        .set_property("status", &serde_json::json!("Draft"))
        .unwrap();

    assert_eq!(
        document.take_section_changes(),
        vec![PROPERTIES_SECTION.to_string()]
    );
    assert_eq!(
        document.get_section(PROPERTIES_SECTION).unwrap(),
        Some(serde_json::json!({"status": "Draft"}))
    );
}

// Requirement: structural metadata (`content_type`, `folder`, `parent`) is
// deliberately not part of the CRDT properties map, so folder moves and
// permission checks stay server-authoritative.
#[test]
fn structural_properties_are_rejected_by_the_crdt() {
    let mut document = CrdtDocument::new();
    assert!(matches!(
        document.set_property("   ", &serde_json::json!("value")),
        Err(CrdtError::EmptyName(_))
    ));
    for key in STRUCTURAL_PROPERTY_KEYS {
        assert!(matches!(
            document.set_property(key, &serde_json::json!("value")),
            Err(CrdtError::StructuralProperty(_))
        ));
        assert!(matches!(
            document.remove_property(key),
            Err(CrdtError::StructuralProperty(_))
        ));
    }
}

// Requirement: a reference points at the latest state of a document. It
// may select one section or several; the server preserves the annotation
// without fetching or verifying the target.
#[test]
fn reference_sections_allow_a_document_or_section_target_only() {
    let mut document = CrdtDocument::new();
    document
        .define_shape(
            "article".into(),
            BTreeMap::from([("related".into(), SectionType::Reference)]),
        )
        .unwrap();
    document
        .set_section(&SetSection {
            section: "related".into(),
            value: serde_json::json!({
                "$ref": "document-uuid",
                "section": "displayName"
            }),
        })
        .unwrap();
    assert_eq!(
        document.get_section("related").unwrap(),
        Some(serde_json::json!({
            "$ref": "document-uuid",
            "section": "displayName"
        }))
    );
    document
        .set_section(&SetSection {
            section: "related".into(),
            value: serde_json::json!({
                "$ref": "document-uuid",
                "sections": ["done", "label"]
            }),
        })
        .unwrap();
    document
        .set_section(&SetSection {
            section: "related".into(),
            value: serde_json::json!({
                "$ref": "document-uuid",
                "property": "status"
            }),
        })
        .unwrap();
    document
        .set_section(&SetSection {
            section: "related".into(),
            value: serde_json::json!({
                "$ref": "document-uuid",
                "properties": ["status", "owner"]
            }),
        })
        .unwrap();
    document
        .set_section(&SetSection {
            section: "related".into(),
            value: serde_json::json!({
                "$ref": "document-uuid",
                "properties": {"label": "title", "done": "completed"}
            }),
        })
        .unwrap();
    document
        .set_section(&SetSection {
            section: "related".into(),
            value: serde_json::json!({
                "$ref": "document-uuid",
                "properties": {"label": "title", "done": "completed"},
                "indent": 2
            }),
        })
        .unwrap();
    document
        .set_section(&SetSection {
            section: "related".into(),
            value: serde_json::json!({
                "$ref": "document-uuid",
                "indent": 0
            }),
        })
        .unwrap();

    for value in [
        serde_json::json!({}),
        serde_json::json!({"$ref": ""}),
        serde_json::json!({"$ref": "document-uuid", "section": ""}),
        serde_json::json!({"$ref": "document-uuid", "sections": []}),
        serde_json::json!({"$ref": "document-uuid", "sections": ["done", ""]}),
        serde_json::json!({"$ref": "document-uuid", "sections": "done"}),
        serde_json::json!({"$ref": "document-uuid", "property": ""}),
        serde_json::json!({"$ref": "document-uuid", "properties": []}),
        serde_json::json!({"$ref": "document-uuid", "properties": ["status", ""]}),
        serde_json::json!({"$ref": "document-uuid", "properties": "status"}),
        serde_json::json!({"$ref": "document-uuid", "properties": {}}),
        serde_json::json!({"$ref": "document-uuid", "properties": {"label": ""}}),
        serde_json::json!({"$ref": "document-uuid", "properties": {"label": 1}}),
        serde_json::json!({"$ref": "document-uuid", "section": "done", "sections": ["label"]}),
        serde_json::json!({"$ref": "document-uuid", "object_id": "old-model"}),
        serde_json::json!({"$ref": "document-uuid", "version": 1}),
        serde_json::json!({"$ref": "document-uuid", "section": "name", "extra": true}),
        serde_json::json!({"$ref": "document-uuid", "indent": -1}),
        serde_json::json!({"$ref": "document-uuid", "indent": 1.5}),
        serde_json::json!({"$ref": "document-uuid", "indent": "2"}),
        serde_json::json!({"$ref": "document-uuid", "indent": 4}),
        serde_json::json!({"$ref": "document-uuid", "indent": 1, "section": "name"}),
        serde_json::json!({"$ref": "document-uuid", "indent": 1, "extra": true}),
    ] {
        let result = document.set_section(&SetSection {
            section: "related".into(),
            value,
        });
        assert!(matches!(result, Err(CrdtError::InvalidValue { .. })));
    }
}

// Requirement: arrays contain scalar values or reference annotations, not
// nested objects or arrays.
#[test]
fn arrays_do_not_embed_objects_or_nested_arrays() {
    let mut document = CrdtDocument::new();
    document
        .define_shape(
            "table".into(),
            BTreeMap::from([("refs".into(), SectionType::Array)]),
        )
        .unwrap();
    document
        .set_section(&SetSection {
            section: "refs".into(),
            value: serde_json::json!([
                {"$ref":"document-uuid","section":"title"},
                {"$ref":"other-document","sections":["title","body"]}
            ]),
        })
        .unwrap();
    assert!(matches!(
        document.set_section(&SetSection {
            section: "refs".into(),
            value: serde_json::json!([{"embedded": true}]),
        }),
        Err(CrdtError::InvalidValue { .. })
    ));
}

// Requirement: a `view` section renders a list of referenced documents. It
// declares a content type for the front end and the child sections the view
// needs. A missing child section is treated as its zero value (`false` for
// booleans, `""` for strings) and may be set later.
#[test]
fn view_sections_reference_documents_with_selected_sections() {
    let view = SectionType::View {
        content_type: "checklist".into(),
        sections: BTreeMap::from([
            (
                "done".into(),
                ViewSection {
                    name: "Done".into(),
                    section_type: SectionType::Boolean,
                    target: "done".into(),
                },
            ),
            (
                "label".into(),
                ViewSection {
                    name: "Label".into(),
                    section_type: SectionType::String,
                    target: "label".into(),
                },
            ),
        ]),
    };
    let mut document = CrdtDocument::new();
    document
        .define_shape(
            "page".into(),
            BTreeMap::from([("items".into(), view.clone())]),
        )
        .unwrap();
    document
        .set_section(&SetSection {
            section: "items".into(),
            value: serde_json::json!([
                {"$ref": "first-item"},
                {"$ref": "second-item", "sections": ["done", "label"]}
            ]),
        })
        .unwrap();
    assert_eq!(document.section_type("items").unwrap(), view);
    document
        .set_section(&SetSection {
            section: "items".into(),
            value: serde_json::json!({
                "$ref": "source-page",
                "section": "checklist"
            }),
        })
        .unwrap();

    for value in [
        serde_json::json!(["first-item"]),
        serde_json::json!([{"$ref": "first-item", "section": "label"}]),
        serde_json::json!([{"$ref": "first-item", "extra": true}]),
    ] {
        assert!(matches!(
            document.set_section(&SetSection {
                section: "items".into(),
                value,
            }),
            Err(CrdtError::InvalidValue { .. })
        ));
    }

    let encoded = serde_json::json!({
        "type": "view",
        "content_type": "checklist",
        "sections": {
            "done": {"name": "Done", "type": "boolean", "target": "done"},
            "label": {"name": "Label", "type": "string", "target": "label"}
        }
    });
    assert_eq!(serde_json::to_value(&view).unwrap(), encoded);
    assert_eq!(
        serde_json::from_value::<SectionType>(encoded).unwrap(),
        view
    );
    for invalid in [
        serde_json::json!({"type": "view", "content_type": "", "sections": {"label": {"name": "Label", "type": "string", "target": "label"}}}),
        serde_json::json!({"type": "view", "content_type": "checklist", "sections": {}}),
        serde_json::json!({"type": "view", "content_type": "checklist", "sections": {"": {"name": "Label", "type": "string", "target": "label"}}}),
        serde_json::json!({"type": "view", "content_type": "checklist", "sections": {"label": {"name": "", "type": "string", "target": "label"}}}),
        serde_json::json!({"type": "view", "content_type": "checklist", "sections": {"label": {"name": "Label", "type": "string", "target": ""}}}),
        serde_json::json!({"type": "view", "content_type": "checklist", "sections": {"label": {"name": "Label", "type": "view", "target": "label"}}}),
        serde_json::json!({"type": "other", "content_type": "checklist", "sections": {"label": {"name": "Label", "type": "string", "target": "label"}}}),
    ] {
        assert!(serde_json::from_value::<SectionType>(invalid).is_err());
    }
}

// Requirement: dates use `YYYY-MM-DD`; timezone-aware datetimes use RFC
// 3339 (for example `2026-11-24T21:00:00+01:00`). `null` is not a section
// type.
#[test]
fn dates_require_calendar_dates_and_timezone_aware_datetimes() {
    let mut document = CrdtDocument::new();
    document
        .define_shape(
            "event".into(),
            BTreeMap::from([
                ("day".into(), SectionType::Date),
                ("starts_at".into(), SectionType::DateTimeTz),
            ]),
        )
        .unwrap();
    for (section, value) in [
        ("day", "2026-11-24"),
        ("starts_at", "2026-11-24T21:00:00+01:00"),
    ] {
        document
            .set_section(&SetSection {
                section: section.into(),
                value: Value::String(value.into()),
            })
            .unwrap();
    }

    for (section, value) in [("day", "2026-02-30"), ("starts_at", "2026-11-24T21:00:00")] {
        assert!(matches!(
            document.set_section(&SetSection {
                section: section.into(),
                value: Value::String(value.into()),
            }),
            Err(CrdtError::InvalidValue { .. })
        ));
    }
    assert!(serde_json::from_value::<SectionType>(Value::String("null".into())).is_err());
}

// FR-COLLAB-039: a member mentioned in an entry's label is a member the
// document tags; one spelled in a field is no mention.
#[test]
fn a_mention_in_an_entrys_label_tags_the_member() {
    let mention = |id: &str| {
        format!(r#"<rich-text v="1"><p>Ask <mention label="{id}" user="{id}"/></p></rich-text>"#)
    };
    let (mut document, _) = checklist_pair(&[]);
    let added = |id: &str, user: &str| NewBlock {
        block: entry(id, "", false),
        parent: Some("list".into()),
        before: None,
        label: Some(mention(user)),
    };
    document
        .add_blocks(&[added("e1", "ann"), added("e2", "bob")])
        .unwrap();
    assert_eq!(
        document.mentioned_members(),
        BTreeSet::from(["ann".to_owned(), "bob".to_owned()])
    );
    assert!(document.reconcile_mentions());
    assert_eq!(document.mentions(), ["ann", "bob"]);

    // The entry goes: so does its label's mention. A mention spelled in
    // a field's text is no mention.
    document.remove_block_trees(&["e1".into()]).unwrap();
    document
        .set_block_fields(
            "e2",
            &json!({ "note": "<span data-user-id='cid'>@cid</span>" }),
        )
        .unwrap();
    assert!(document.reconcile_mentions());
    assert_eq!(document.mentions(), ["bob"]);
}

// FR-COLLAB-028: a document registers what it depends on by the
// target's id, so two people registering one target leave one entry.
#[cfg(feature = "server")]
#[test]
fn a_document_registers_what_it_depends_on_once() {
    let (mut left, mut right) = synced_pair(&json!([]));
    assert!(left.references().is_empty());
    left.set_reference("list", ReferenceNeed::All).unwrap();
    right.set_reference("list", ReferenceNeed::All).unwrap();
    right
        .set_reference("row", ReferenceNeed::Properties)
        .unwrap();
    sync(&mut left, &mut right);
    assert_eq!(left.references(), right.references());
    assert_eq!(
        left.references(),
        [
            ("list".to_owned(), ReferenceNeed::All),
            ("row".to_owned(), ReferenceNeed::Properties),
        ]
    );

    // The need it has writes nothing; a change of the register is told.
    let vector = left.state_vector();
    left.set_reference("list", ReferenceNeed::All).unwrap();
    assert_eq!(left.state_vector(), vector);
    assert!(left.set_reference("", ReferenceNeed::All).is_err());

    let mut server = CrdtDocument::restore(&left.encode_state(), &[]).unwrap();
    right.enable_update_recording();
    right.set_property("status", &json!("draft")).unwrap();
    let typing = right.take_recorded_update().unwrap();
    apply_delta(&mut server, &typing).unwrap();
    assert!(!server.take_references_changed());
    assert!(right.remove_reference("row"));
    assert!(!right.remove_reference("row"));
    let unregistered = right.take_recorded_update().unwrap();
    apply_delta(&mut server, &unregistered).unwrap();
    assert!(server.take_references_changed());
    assert_eq!(
        server.references(),
        [("list".to_owned(), ReferenceNeed::All)]
    );

    // A value that is no need is not followed.
    let (peer, _) = raw_peer(&server);
    let before = peer.transact().state_vector();
    peer.get_or_insert_map(REFERENCES_ROOT)
        .insert(&mut peer.transact_mut(), "odd", "everything");
    let odd = peer.transact().encode_state_as_update_v1(&before);
    apply_delta(&mut server, &odd).unwrap();
    assert_eq!(server.references().len(), 1);
}

// FR-COLLAB-030: a document registers the members it tags by the
// member's id, and the server knows when an update changed who they are.
#[cfg(feature = "server")]
#[test]
fn a_document_registers_the_members_it_tags_once() {
    let (mut left, mut right) = synced_pair(&json!([]));
    assert!(left.mentions().is_empty());
    left.set_mention("ann").unwrap();
    right.set_mention("ann").unwrap();
    right.set_mention("bob").unwrap();
    sync(&mut left, &mut right);
    assert_eq!(left.mentions(), right.mentions());
    assert_eq!(left.mentions(), ["ann", "bob"]);

    // A member it tags already writes nothing.
    let vector = left.state_vector();
    left.set_mention("ann").unwrap();
    assert_eq!(left.state_vector(), vector);
    assert!(left.set_mention("").is_err());

    // The server is told by an update that changes who is tagged, and
    // by no other: not one that registers a reference.
    let mut server = CrdtDocument::restore(&left.encode_state(), &[]).unwrap();
    right.enable_update_recording();
    right.set_reference("page", ReferenceNeed::All).unwrap();
    let referenced = right.take_recorded_update().unwrap();
    apply_delta(&mut server, &referenced).unwrap();
    assert!(!server.take_mentions_changed());
    assert!(server.take_references_changed());
    right.set_mention("cid").unwrap();
    assert!(right.remove_mention("bob"));
    assert!(!right.remove_mention("bob"));
    let retagged = right.take_recorded_update().unwrap();
    apply_delta(&mut server, &retagged).unwrap();
    assert!(server.take_mentions_changed());
    assert!(!server.take_references_changed());
    assert_eq!(server.mentions(), ["ann", "cid"]);

    // A value that is not a tag is no mention.
    let (peer, _) = raw_peer(&server);
    let before = peer.transact().state_vector();
    peer.get_or_insert_map(MENTIONS_ROOT)
        .insert(&mut peer.transact_mut(), "odd", "yes");
    let odd = peer.transact().encode_state_as_update_v1(&before);
    apply_delta(&mut server, &odd).unwrap();
    assert_eq!(server.mentions(), ["ann", "cid"]);
}

// FR-COLLAB-032: the register follows the members a document mentions,
// in rich text and in plain values at any depth, and a register already
// in line writes nothing.
#[cfg(feature = "server")]
#[test]
fn the_register_follows_the_members_a_document_mentions() {
    use yrs::{Xml as _, XmlElementPrelim, XmlFragment as _};
    let mut document = CrdtDocument::new();
    document.enable_update_recording();
    assert!(!document.reconcile_mentions());

    // A peer's editor mentions ann in a paragraph of a rich-text root,
    // and the document holds bob as a property's value, nested.
    let (peer, _) = raw_peer(&document);
    let body = peer.get_or_insert_xml_fragment(BODY_ROOT);
    let before = peer.transact().state_vector();
    let paragraph = {
        let mut txn = peer.transact_mut();
        let paragraph = body.insert(&mut txn, 0, XmlElementPrelim::empty("p"));
        let mention = paragraph.insert(&mut txn, 0, XmlElementPrelim::empty(MENTION_NODE));
        mention.insert_attribute(&mut txn, MENTION_USER_ATTR, "ann");
        mention.insert_attribute(&mut txn, "label", "ann");
        paragraph
    };
    let mentioned = peer.transact().encode_state_as_update_v1(&before);
    apply_delta(&mut document, &mentioned).unwrap();
    document
        .set_property(
            "owners",
            &json!({ "type": "list", "value": [{ "type": "user", "value": { "$user": "bob" } }] }),
        )
        .unwrap();
    assert_eq!(
        document.mentioned_members(),
        BTreeSet::from(["ann".to_string(), "bob".to_string()])
    );
    document.take_recorded_update().unwrap();
    assert!(document.reconcile_mentions());
    assert_eq!(document.mentions(), ["ann", "bob"]);

    // In line already: nothing is written.
    let vector = document.state_vector();
    assert!(!document.reconcile_mentions());
    assert_eq!(document.state_vector(), vector);

    // The server learns who is tagged from the reconciling update.
    let mut server = CrdtDocument::restore(&document.encode_state(), &[]).unwrap();
    assert_eq!(server.mentions(), ["ann", "bob"]);

    // The peer deletes the mention: ann leaves the register, bob stays,
    // and the server is told the register changed.
    let before = peer.transact().state_vector();
    paragraph.remove_range(&mut peer.transact_mut(), 0, 1);
    let unmentioned = peer.transact().encode_state_as_update_v1(&before);
    apply_delta(&mut document, &unmentioned).unwrap();
    apply_delta(&mut server, &unmentioned).unwrap();
    assert!(!server.take_mentions_changed());
    document.take_recorded_update().unwrap();
    assert!(document.reconcile_mentions());
    assert_eq!(document.mentions(), ["bob"]);
    let reconciled = document.take_recorded_update().unwrap();
    apply_delta(&mut server, &reconciled).unwrap();
    assert!(server.take_mentions_changed());
    assert_eq!(server.mentions(), ["bob"]);
}

// FR-COLLAB-088: a document registers the members who have commented by the
// member's id, and the server knows when an update changed who they are.
#[cfg(feature = "server")]
#[test]
fn a_document_registers_the_members_who_commented_once() {
    let (mut left, mut right) = synced_pair(&json!([]));
    assert!(left.commenters().is_empty());
    left.set_commenter("ann").unwrap();
    right.set_commenter("ann").unwrap();
    right.set_commenter("bob").unwrap();
    sync(&mut left, &mut right);
    assert_eq!(left.commenters(), right.commenters());
    assert_eq!(left.commenters(), ["ann", "bob"]);

    // A member already registered writes nothing; empty ids are refused.
    let vector = left.state_vector();
    left.set_commenter("ann").unwrap();
    assert_eq!(left.state_vector(), vector);
    assert!(left.set_commenter("").is_err());

    // The server is told by an update that changes who commented, and by no
    // other: not one that registers a mention or reference.
    let mut server = CrdtDocument::restore(&left.encode_state(), &[]).unwrap();
    right.enable_update_recording();
    right.set_mention("ann").unwrap();
    let mentioned = right.take_recorded_update().unwrap();
    apply_delta(&mut server, &mentioned).unwrap();
    assert!(!server.take_commenters_changed());
    assert!(server.take_mentions_changed());
    right.set_commenter("cid").unwrap();
    assert!(right.remove_commenter("bob"));
    assert!(!right.remove_commenter("bob"));
    let updated = right.take_recorded_update().unwrap();
    apply_delta(&mut server, &updated).unwrap();
    assert!(server.take_commenters_changed());
    assert!(!server.take_mentions_changed());
    assert_eq!(server.commenters(), ["ann", "cid"]);

    // Non-true values in `map:commenters` are ignored, `map:commenters` is
    // never scanned by `mentioned_members()`, and a `map:commenters`-only
    // update does not mark structure_changed in `merge_trusted_update`.
    let (peer, _) = raw_peer(&server);
    let before = peer.transact().state_vector();
    peer.get_or_insert_map(COMMENTERS_ROOT)
        .insert(&mut peer.transact_mut(), "odd", "yes");
    let odd = peer.transact().encode_state_as_update_v1(&before);
    apply_delta(&mut server, &odd).unwrap();
    assert_eq!(server.commenters(), ["ann", "cid"]);
    assert!(server.mentioned_members().is_empty());

    let mut trusted = CrdtDocument::restore(&server.encode_state(), &[]).unwrap();
    let mut writer = CrdtDocument::restore(&server.encode_state(), &[]).unwrap();
    let before_writer = writer.state_vector();
    writer.set_commenter("dan").unwrap();
    let commenter_only = writer.encode_state_since(&before_writer);
    assert!(
        !trusted.merge_trusted_update(&commenter_only).unwrap(),
        "map:commenters-only update must not report structure_changed"
    );
    assert!(trusted.take_commenters_changed());
    assert_eq!(trusted.commenters(), ["ann", "cid", "dan"]);
}

// FR-COLLAB-090: `map:commenters` follows active `comment` blocks under
// active top-level `comments` blocks (including replies and resolved
// comments), ignores votes/reactions, malformed/empty comments, deleted
// comments, removed `comments` blocks, and concurrently orphaned comments,
// and writes nothing when already in line.
#[cfg(feature = "server")]
#[test]
fn the_register_follows_active_comments_and_ignores_deleted_or_orphaned_ones() {
    let mut document = CrdtDocument::new();
    document.enable_update_recording();
    assert!(!document.reconcile_commenters());

    document
        .set_page_blocks(&json!([
            { "id": "cmts1", "type": "comments", "comments": { "title": "Discussion" } },
            { "id": "cmts2", "type": "comments", "comments": { "title": "Archive" } },
            { "id": "not-comments", "type": "text", "value": "Plain" },
        ]))
        .unwrap();
    document
        .add_blocks(&[
            NewBlock {
                block: json!({
                    "id": "c1",
                    "type": "comment",
                    "author": "ann",
                    "body": "<p>First comment</p>",
                    "createdAt": "2026-12-12T08:00:00Z",
                    "like:dave": true,
                    "dislike:erin": true,
                    "react:👍:frank": true,
                }),
                parent: Some("cmts1".into()),
                before: None,
                label: None,
            },
            NewBlock {
                block: json!({
                    "id": "c2",
                    "type": "comment",
                    "author": "bob",
                    "body": "<p>Reply to ann</p>",
                    "createdAt": "2026-12-12T08:01:00Z",
                    "replyTo": "c1",
                }),
                parent: Some("cmts1".into()),
                before: None,
                label: None,
            },
            NewBlock {
                block: json!({
                    "id": "c3",
                    "type": "comment",
                    "author": "cid",
                    "body": "<p>Resolved comment</p>",
                    "createdAt": "2026-12-12T08:02:00Z",
                    "resolved": true,
                }),
                parent: Some("cmts2".into()),
                before: None,
                label: None,
            },
            // Malformed comments: empty author, empty body, invalid timestamp,
            // or parent that is not a `comments` block must be ignored.
            NewBlock {
                block: json!({
                    "id": "bad-author",
                    "type": "comment",
                    "author": "   ",
                    "body": "<p>No author</p>",
                    "createdAt": "2026-12-12T08:03:00Z",
                }),
                parent: Some("cmts1".into()),
                before: None,
                label: None,
            },
            NewBlock {
                block: json!({
                    "id": "bad-body",
                    "type": "comment",
                    "author": "ghost-body",
                    "body": "   ",
                    "createdAt": "2026-12-12T08:03:00Z",
                }),
                parent: Some("cmts1".into()),
                before: None,
                label: None,
            },
            NewBlock {
                block: json!({
                    "id": "bad-time",
                    "type": "comment",
                    "author": "ghost-time",
                    "body": "<p>Bad time</p>",
                    "createdAt": "not-a-timestamp",
                }),
                parent: Some("cmts1".into()),
                before: None,
                label: None,
            },
            NewBlock {
                block: json!({
                    "id": "wrong-parent",
                    "type": "comment",
                    "author": "ghost-parent",
                    "body": "<p>Wrong parent</p>",
                    "createdAt": "2026-12-12T08:03:00Z",
                }),
                parent: Some("not-comments".into()),
                before: None,
                label: None,
            },
        ])
        .unwrap();

    // Only active valid comment authors (ann, bob, cid) are detected — never
    // voters/reactors (dave, erin, frank) or malformed/wrong-parent comments.
    assert_eq!(
        document.commented_members(),
        BTreeSet::from(["ann".to_string(), "bob".to_string(), "cid".to_string()])
    );
    document.take_recorded_update().unwrap();
    assert!(document.reconcile_commenters());
    assert_eq!(document.commenters(), ["ann", "bob", "cid"]);

    // Already in line: writes nothing.
    let vector = document.state_vector();
    assert!(!document.reconcile_commenters());
    assert_eq!(document.state_vector(), vector);

    // Server learns commenters from the synced state.
    let mut server = CrdtDocument::restore(&document.encode_state(), &[]).unwrap();
    assert_eq!(server.commenters(), ["ann", "bob", "cid"]);

    // Deleting bob's comment removes bob after reconcile.
    document.take_recorded_update().unwrap();
    assert_eq!(document.remove_block_trees(&["c2".into()]).unwrap(), 1);
    let removed_c2 = document.take_recorded_update().unwrap();
    apply_delta(&mut server, &removed_c2).unwrap();
    assert!(!server.take_commenters_changed());
    assert!(document.reconcile_commenters());
    assert_eq!(document.commenters(), ["ann", "cid"]);
    let reconciled = document.take_recorded_update().unwrap();
    apply_delta(&mut server, &reconciled).unwrap();
    assert!(server.take_commenters_changed());
    assert_eq!(server.commenters(), ["ann", "cid"]);

    // Concurrent deletion of parent `cmts2` while another peer posts a comment
    // `c4` inside `cmts2` leaves `c4` orphaned; `commented_members()` ignores
    // both `c3` and orphaned `c4`.
    let mut peer = CrdtDocument::restore(&document.encode_state(), &[]).unwrap();
    peer.enable_update_recording();
    peer.add_blocks(&[NewBlock {
        block: json!({
            "id": "c4",
            "type": "comment",
            "author": "zoe",
            "body": "<p>Orphaned reply</p>",
            "createdAt": "2026-12-12T08:05:00Z",
        }),
        parent: Some("cmts2".into()),
        before: None,
        label: None,
    }])
    .unwrap();
    let orphan_delta = peer.take_recorded_update().unwrap();

    assert_eq!(document.remove_block_trees(&["cmts2".into()]).unwrap(), 2);
    document.apply_update(&orphan_delta).unwrap();
    assert_eq!(
        document.commented_members(),
        BTreeSet::from(["ann".to_string()])
    );
    assert!(document.reconcile_commenters());
    assert_eq!(document.commenters(), ["ann"]);

    // Retyping an active `comment` block (e.g. to `text`) drops its author;
    // retyping an active parent `comments` block drops all remaining children.
    let mut retype_child = CrdtDocument::restore(&document.encode_state(), &[]).unwrap();
    retype_child
        .set_block(
            &json!({ "id": "c1", "type": "text", "value": "Plain" }),
            None,
        )
        .unwrap();
    assert!(retype_child.commented_members().is_empty());
    assert!(retype_child.reconcile_commenters());
    assert!(retype_child.commenters().is_empty());

    let mut retype_parent = CrdtDocument::restore(&document.encode_state(), &[]).unwrap();
    retype_parent
        .set_block(
            &json!({ "id": "cmts1", "type": "text", "value": "No longer comments" }),
            None,
        )
        .unwrap();
    assert!(retype_parent.commented_members().is_empty());
    assert!(retype_parent.reconcile_commenters());
    assert!(retype_parent.commenters().is_empty());

    // Removing the last comments block clears the register completely.
    assert_eq!(document.remove_block_trees(&["cmts1".into()]).unwrap(), 5);
    assert!(document.commented_members().is_empty());
    assert!(document.reconcile_commenters());
    assert!(document.commenters().is_empty());
}

// DR-0068 5d-2: the names the core reads stored rich text by are the
// format's, spelled here as stored (the web's `storedNames.test.ts`
// holds `storedNames.ts` to these constants), and each is one the
// vocabulary lists.
#[test]
fn the_stored_names_the_core_reads_are_the_formats() {
    assert_eq!(MENTION_NODE, "mention");
    assert_eq!(MENTION_USER_ATTR, "user");
    assert_eq!(BODY_ROOT, "text:body");
    assert_eq!(LABELS_ROOT, "text:labels");
    let names = planrs_richtext::names_json();
    assert!(names["elements"][MENTION_NODE]["attributes"][MENTION_USER_ATTR].is_object());
    for root in [BODY_ROOT, LABELS_ROOT] {
        assert!(names["roots"][root].is_object(), "{root}");
    }
}

// FR-COLLAB-032, DR-0068 (h): of the rich-text roots, only the body and
// the labels are read for mentions; a root stored before package 5, in
// the editor's old names or the new, mentions nobody.
#[cfg(feature = "server")]
#[test]
fn mentions_are_read_only_from_the_body_and_the_labels() {
    use yrs::{Xml as _, XmlElementPrelim, XmlFragment as _};
    let mut document = CrdtDocument::new();
    let (peer, _) = raw_peer(&document);
    let before = peer.transact().state_vector();
    let written = [
        ("text:page-body", "userMention", "userId", "old"),
        (
            "text:page-body",
            MENTION_NODE,
            MENTION_USER_ATTR,
            "old-root",
        ),
        (
            "text:checklist:e1",
            MENTION_NODE,
            MENTION_USER_ATTR,
            "label-root",
        ),
        (BODY_ROOT, MENTION_NODE, MENTION_USER_ATTR, "ann"),
        (BODY_ROOT, "userMention", "userId", "old-name"),
    ]
    .map(|(root, element, attribute, id)| {
        (
            peer.get_or_insert_xml_fragment(root),
            element,
            attribute,
            id,
        )
    });
    {
        let mut txn = peer.transact_mut();
        for (fragment, element, attribute, id) in written {
            let paragraph = fragment.insert(&mut txn, 0, XmlElementPrelim::empty("p"));
            let mention = paragraph.insert(&mut txn, 0, XmlElementPrelim::empty(element));
            mention.insert_attribute(&mut txn, attribute, id);
        }
    }
    let update = peer.transact().encode_state_as_update_v1(&before);
    apply_delta(&mut document, &update).unwrap();
    assert_eq!(
        document.mentioned_members(),
        BTreeSet::from(["ann".to_string()])
    );
}

fn counter_document() -> CrdtDocument {
    let mut document = CrdtDocument::new();
    document
        .define_shape(
            "counter".into(),
            BTreeMap::from([("count".into(), SectionType::Number)]),
        )
        .unwrap();
    document
}

// NFR-RELIABILITY-021: writing the value a key already holds, locally
// or received from a peer, makes no update: nothing to record, store or
// relay. A different value still does.
#[cfg(feature = "server")]
#[test]
fn writing_the_value_a_key_holds_makes_no_update() {
    let status = json!({ "stage": "draft", "tags": ["a", 1, 2.5], "done": false });
    let mut author = note_document();
    author
        .set_property("owner", &json!({ "n": 5, "x": 5.5 }))
        .unwrap();
    let mut document = CrdtDocument::restore(&author.encode_state(), &[]).unwrap();
    document.set_section(&title("same")).unwrap();
    document.set_property("status", &status).unwrap();
    document.enable_update_recording();
    let state = document.encode_state();

    document.set_section(&title("same")).unwrap();
    document.set_property("status", &status).unwrap();
    document
        .set_property("owner", &json!({ "x": 5.5, "n": 5 }))
        .unwrap();
    let shape = document
        .define_shape(
            "note".into(),
            BTreeMap::from([("title".into(), SectionType::String)]),
        )
        .unwrap();
    assert_eq!(shape.name, "note");
    assert_eq!(document.take_recorded_update().unwrap(), EMPTY_UPDATE);
    assert_eq!(document.encode_state(), state);
    let (result, delta) =
        document.edit_and_encode_delta(|document| document.set_section(&title("same")));
    result.unwrap();
    assert_eq!(delta, None);

    document.set_section(&title("other")).unwrap();
    assert_ne!(document.take_recorded_update().unwrap(), EMPTY_UPDATE);
    document.set_property("status", &json!("done")).unwrap();
    assert_ne!(document.take_recorded_update().unwrap(), EMPTY_UPDATE);
    assert_eq!(document.get_section("title").unwrap(), Some(json!("other")));
}

// NFR-RELIABILITY-020: an integer Yrs would encode as a big integer,
// which a Yjs peer reads as a JavaScript `bigint`, is refused: written
// locally (before anything is written) or carried by a peer's update.
// Integers a float holds exactly, floats, `undefined` and NaN are not.
#[cfg(feature = "server")]
#[test]
fn integers_no_javascript_number_holds_are_refused() {
    const UNSAFE: i64 = 9_007_199_254_740_993; // 2^53 + 1

    let mut document = counter_document();
    document.enable_update_recording();
    let state = document.encode_state();
    for value in [
        json!(UNSAFE),
        json!(-UNSAFE),
        json!(i64::MAX - 1),
        json!({ "nested": [1, { "deep": UNSAFE }] }),
    ] {
        assert!(
            matches!(
                document.set_property("big", &value),
                Err(CrdtError::InvalidSnapshot(message)) if message.contains("JavaScript")
            ),
            "{value}"
        );
    }
    assert!(matches!(
        document.set_section(&count(json!(UNSAFE))),
        Err(CrdtError::InvalidSnapshot(message)) if message.contains("JavaScript")
    ));
    assert_eq!(document.take_recorded_update().unwrap(), EMPTY_UPDATE);
    assert_eq!(document.encode_state(), state);

    for value in [
        json!(1_i64 << 53),
        json!(-(1_i64 << 60)),
        json!(1_000_000_000_000_000_000_i64),
        json!(i64::MIN),
        json!(u32::MAX),
        json!(1e18),
        json!(2.5),
        json!([1, 2.5, 1_i64 << 53]),
    ] {
        document.set_property("big", &value).unwrap();
    }
    for value in [json!(1_i64 << 53), json!(1e18), json!(-7)] {
        document.set_section(&count(value)).unwrap();
    }

    // A peer writing Yrs directly.
    let peer_update = |document: &CrdtDocument, key: &str, value: Any| {
        let (peer, _) = raw_peer(document);
        let properties = peer.get_or_insert_map(PROPERTIES_ROOT);
        let before = peer.transact().state_vector();
        properties.insert(&mut peer.transact_mut(), key, value);
        peer.transact().encode_state_as_update_v1(&before)
    };
    let nested = |value: Any| {
        Any::from(std::collections::HashMap::from([(
            "deep".to_string(),
            value,
        )]))
    };
    for value in [
        Any::Number(Number::Int(UNSAFE)),
        Any::from(vec![Any::Number(Number::Int(UNSAFE))]),
        nested(Any::Number(Number::Int(-UNSAFE))),
    ] {
        let update = peer_update(&document, "big", value);
        let held_before = held(&document);
        assert!(matches!(
            document.apply_update(&update),
            Err(CrdtError::InvalidSnapshot(message)) if message.contains("JavaScript")
        ));
        assert_eq!(held(&document), held_before);
        let mut server = CrdtDocument::restore(&document.encode_state(), &[]).unwrap();
        assert!(matches!(
            apply_delta(&mut server, &update),
            Err(CrdtError::InvalidSnapshot(message)) if message.contains("JavaScript")
        ));
    }
    for (key, value) in [
        ("safe", Any::Number(Number::Int(1 << 53))),
        ("min", Any::Number(Number::Int(i64::MIN))),
        ("float", Any::Number(Number::Float(0.1))),
        ("nan", Any::Number(Number::Float(f64::NAN))),
        ("infinite", Any::Number(Number::Float(f64::INFINITY))),
        ("undefined", Any::Undefined),
    ] {
        let update = peer_update(&document, key, value);
        let mut server = CrdtDocument::restore(&document.encode_state(), &[]).unwrap();
        assert!(
            apply_delta(&mut server, &update).unwrap().is_some(),
            "{key}"
        );
        document.apply_update(&update).unwrap();
    }
    let properties = document.get_properties().unwrap();
    assert_eq!(properties["safe"], json!(1_i64 << 53));
    assert_eq!(properties["min"], json!(i64::MIN));
    assert_eq!(properties["nan"], Value::Null);
    assert_eq!(properties["undefined"], Value::Null);
}

// The shape is decoded once and read again only after the `shape` root
// changes: a shape a peer defines is seen, a conflicting one is still
// refused, and other updates leave the answers as they were.
#[cfg(feature = "server")]
#[test]
fn the_cached_shape_follows_updates_to_the_shape() {
    let author = note_document();
    let mut server = CrdtDocument::new();
    let mut device = CrdtDocument::new();
    for document in [&server, &device] {
        assert!(matches!(
            document.section_type("title"),
            Err(CrdtError::UnknownShape(_))
        ));
    }
    apply_delta(&mut server, &author.encode_state())
        .unwrap()
        .unwrap();
    device.apply_update(&author.encode_state()).unwrap();
    for document in [&mut server, &mut device] {
        assert_eq!(document.section_type("title").unwrap(), SectionType::String);
        document.set_section(&title("hello")).unwrap();
        assert!(matches!(
            document.set_section(&title_number()),
            Err(CrdtError::InvalidValue { .. })
        ));
    }

    // Typing and a property leave the shape root alone.
    let (peer, _) = raw_peer(&server);
    let properties = peer.get_or_insert_map(PROPERTIES_ROOT);
    let before = peer.transact().state_vector();
    let body = body_text(&peer);
    {
        let mut txn = peer.transact_mut();
        yrs::Text::push(&body, &mut txn, "typing");
        properties.insert(&mut txn, "status", "draft");
    }
    let unrelated = peer.transact().encode_state_as_update_v1(&before);
    apply_delta(&mut server, &unrelated).unwrap().unwrap();
    device.apply_update(&unrelated).unwrap();
    for document in [&server, &device] {
        assert_eq!(document.section_type("title").unwrap(), SectionType::String);
        assert!(matches!(
            document.section_type("body"),
            Err(CrdtError::UnknownSection { .. })
        ));
    }

    // A peer redefining the shape is refused, even when the sections
    // still fit the new one.
    let (rival, _) = raw_peer(&server);
    let shape_root = rival.get_or_insert_map(SHAPE_ROOT);
    let before = rival.transact().state_vector();
    let redefined = ObjectShape {
        name: "note".into(),
        sections: BTreeMap::from([
            ("title".into(), SectionType::String),
            ("extra".into(), SectionType::Boolean),
        ]),
    };
    shape_root.insert(
        &mut rival.transact_mut(),
        SHAPE_DEFINITION,
        yrs::encoding::serde::to_any(&redefined).unwrap(),
    );
    let conflict = rival.transact().encode_state_as_update_v1(&before);
    assert_eq!(
        apply_delta(&mut server, &conflict),
        Err(CrdtError::ShapeConflict("note".into()))
    );
    assert_eq!(
        device.apply_update(&conflict),
        Err(CrdtError::ShapeConflict("note".into()))
    );
    assert_eq!(device.section_type("title").unwrap(), SectionType::String);
    assert!(matches!(
        device.section_type("extra"),
        Err(CrdtError::UnknownSection { .. })
    ));
    device.set_section(&title("still a string")).unwrap();
}

#[cfg(feature = "server")]
fn title_number() -> SetSection {
    SetSection {
        section: "title".into(),
        value: json!(7),
    }
}

// JSON values become Yrs values without a detour through text: an
// integer stays an integer, a float a float, nesting is kept.
#[test]
fn json_values_keep_integers_floats_and_nesting() {
    let mut document = counter_document();
    for value in [
        json!(5),
        json!(-5),
        json!(0),
        json!(5.5),
        json!(1_u64 << 40),
    ] {
        document.set_section(&count(value.clone())).unwrap();
        let read = document.get_section("count").unwrap().unwrap();
        assert_eq!(read, value);
        assert_eq!(read.is_f64(), value.is_f64(), "{read}");
    }
    let nested = json!({
        "list": [1, 2.5, "x", true, null, [3, { "deep": -4 }]],
        "map": { "a": 1, "b": { "c": [0.25] } }
    });
    document.set_property("nested", &nested).unwrap();
    assert_eq!(document.get_properties().unwrap()["nested"], nested);
    let peer = CrdtDocument::restore(&document.encode_state(), &[]).unwrap();
    assert_eq!(peer.get_properties().unwrap()["nested"], nested);
    assert_eq!(peer.get_section("count").unwrap(), Some(json!(1_u64 << 40)));
}
