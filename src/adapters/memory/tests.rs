//! Document storage requirements.
//!
//! - Every CRDT update is appended to the update log. A full state snapshot
//!   is materialized periodically (every 32 updates in PostgreSQL), so the
//!   hot path is a small insert plus a projected-properties update rather
//!   than an `O(document size)` rewrite. Loading replays the bounded tail;
//!   the server keeps a small in-process cache of decoded documents.
//! - Update rows older than 30 days are compacted hourly, keeping the
//!   newest 100 events per document for history and diagnostics.
//! - Yrs garbage-collects deleted CRDT blocks on transaction commit, so
//!   stored snapshots are already compacted; compaction only bounds the
//!   persisted update log.
//! - Login sessions are hashed and expire after 30 days. An expired
//!   session resolves to nobody and is deleted by the hourly maintenance.
//! - Non-structural document properties are projected into the JSONB
//!   `properties` column for listings, filtering, and references.
//! - Trashed documents are hidden from ordinary reads, restorable, and
//!   permanently purged 30 days after `deleted_at`, including their
//!   trashed descendants and access relations. A descendant that is not
//!   in the trash is never purged.
//! - A document's author is whoever wrote its first update and does not
//!   change when the update log is compacted.

use std::collections::BTreeMap;

use chrono::Utc;
use serde_json::json;

use super::{InMemoryDocumentRepository, InMemorySessionRepository, InMemoryUserRepository};
use crate::{
    crdt::{CrdtDocument, CrdtError, SectionType, SetSection},
    ports::repository::{
        DocumentCommand, DocumentId, DocumentRepository, DocumentSummary, RepositoryError,
        SessionRepository, UpdateOutcome, User, UserId, UserProfile, UserRepository,
    },
};

/// One member for a test's writes: a CRDT client is one member's
/// (`FR-COLLAB-024`).
fn actor_id() -> UserId {
    UserId::from(uuid::Uuid::from_u128(0x0a))
}

// FR-PROP-094 (DR-0068 6a-3b): with pages read by id, the in-memory
// repository declares a page as PostgreSQL's loads do: its listing is
// the projection, and a rename moves the listing key.
#[tokio::test]
async fn a_page_read_by_id_lists_the_projection_as_postgres_does() {
    let repository = InMemoryDocumentRepository::with_pages_by_id(true);
    let page = repository
        .create_document(&json!({"content_type": "page"}))
        .await
        .unwrap()
        .id;
    let mut client = CrdtDocument::new();
    client.declare_page(&page.to_string()).unwrap();
    let status = client
        .create_property(&page.to_string(), "Status", &json!("Open"), 1)
        .unwrap();
    repository
        .append_update(page, actor_id(), &client.encode_state())
        .await
        .unwrap();
    let listed = |summary: Option<DocumentSummary>| summary.unwrap().properties;
    assert_eq!(
        listed(repository.get_document_summary(page).await.unwrap()),
        json!({"content_type": "page", "Status": "Open"})
    );
    let before = client.state_vector();
    client.rename_property(&status, "State").unwrap();
    repository
        .append_update(page, actor_id(), &client.encode_state_since(&before))
        .await
        .unwrap();
    assert_eq!(
        listed(repository.get_document_summary(page).await.unwrap()),
        json!({"content_type": "page", "State": "Open"})
    );
    let loaded = repository.load_document(page).await.unwrap().unwrap();
    assert_eq!(
        loaded.document().get_properties().unwrap()["State"],
        json!("Open")
    );
}

#[tokio::test]
async fn latest_state_snapshot_advances_with_each_update() {
    let repository = InMemoryDocumentRepository::default();
    let summary = repository
        .create_document(&json!({"content_type": "page"}))
        .await
        .unwrap();
    let mut client = CrdtDocument::new();
    client
        .define_shape(
            "note".into(),
            [("title".into(), SectionType::String)].into(),
        )
        .unwrap();
    client
        .set_section(&SetSection {
            section: "title".into(),
            value: json!("latest"),
        })
        .unwrap();

    let event = repository
        .append_update(summary.id, actor_id(), &client.encode_state())
        .await
        .unwrap()
        .unwrap()
        .stored()
        .expect("stored");
    let loaded = repository.load_document(summary.id).await.unwrap().unwrap();

    assert_eq!(loaded.last_event_id, event.id);
    assert_eq!(
        loaded.document().get_section("title").unwrap(),
        Some(json!("latest"))
    );
    assert_eq!(
        repository.documents.lock().await[&summary.id].snapshot_event_id,
        event.id
    );
}

#[tokio::test]
async fn crdt_properties_are_projected_to_the_summary() {
    // Properties by name: a page read by id is the test above.
    let repository = InMemoryDocumentRepository::with_pages_by_id(false);
    let summary = repository
        .create_document(&json!({
            "content_type": "page",
            "folder": "0190a000-0000-7000-8000-000000000001"
        }))
        .await
        .unwrap();
    let mut client = CrdtDocument::new();
    client.define_shape("page".into(), BTreeMap::new()).unwrap();
    client.set_property("status", &json!("Draft")).unwrap();
    let intro_id = planrs_api::PageSectionId::new().to_string();
    let checklist_id = planrs_api::PageSectionId::new().to_string();
    client
        .set_page_blocks(&json!([
            {"id": intro_id, "type": "intro"},
            {"id": checklist_id, "type": "checklist"}
        ]))
        .unwrap();
    assert!(matches!(
        client.set_property("folder", &json!("somewhere-else")),
        Err(CrdtError::StructuralProperty(_))
    ));

    repository
        .append_update(summary.id, actor_id(), &client.encode_state())
        .await
        .unwrap()
        .unwrap();
    let updated = repository
        .get_document_summary(summary.id)
        .await
        .unwrap()
        .unwrap();

    assert_eq!(updated.properties["status"], json!("Draft"));
    assert_eq!(
        updated.properties["folder"],
        json!("0190a000-0000-7000-8000-000000000001")
    );
    assert!(updated.properties.get("blocks").is_none());

    let loaded = repository.load_document(summary.id).await.unwrap().unwrap();
    let snapshot = loaded.document().snapshot().unwrap();
    assert_eq!(
        snapshot.blocks,
        vec![
            json!({"id": intro_id, "type": "intro"}),
            json!({"id": checklist_id, "type": "checklist"})
        ]
    );

    client.remove_property("status").unwrap();
    repository
        .append_update(summary.id, actor_id(), &client.encode_state())
        .await
        .unwrap()
        .unwrap();
    let updated = repository
        .get_document_summary(summary.id)
        .await
        .unwrap()
        .unwrap();
    assert!(updated.properties.get("status").is_none());
    assert_eq!(
        updated.properties["folder"],
        json!("0190a000-0000-7000-8000-000000000001")
    );
}

// Requirement: property filtering matches string document properties, so
// the frontend can list only pages without opening each document.
#[tokio::test]
async fn documents_are_filtered_by_string_properties() {
    let repository = InMemoryDocumentRepository::default();
    let page = repository
        .create_document(&json!({"content_type": "page", "title": "Home"}))
        .await
        .unwrap();
    let task = repository
        .create_document(&json!({"content_type": "task", "title": "Build"}))
        .await
        .unwrap();

    let pages = repository
        .list_documents(
            None,
            10,
            &BTreeMap::from([("content_type".into(), "page".into())]),
            false,
        )
        .await
        .unwrap();
    assert_eq!(pages.len(), 1);
    assert_eq!(pages[0].id, page.id);
    assert_eq!(pages[0].properties["title"], json!("Home"));

    let all = repository
        .list_documents(None, 10, &BTreeMap::new(), false)
        .await
        .unwrap();
    assert_eq!(all.len(), 2);
    assert!(all.iter().any(|document| document.id == task.id));
}

// Requirement: trashed documents disappear from ordinary lists and reject
// new updates, but remain visible in the trash until purged. A background
// task permanently deletes them 30 days after `deleted_at`, including
// descendant documents and every access relation attached to them.
#[tokio::test]
async fn trashed_documents_are_hidden_restorable_and_purgeable() {
    let repository = InMemoryDocumentRepository::default();
    let document = repository
        .create_document(&json!({"content_type": "page"}))
        .await
        .unwrap();

    assert!(
        repository
            .delete_document(document.id, actor_id())
            .await
            .unwrap()
    );
    assert!(
        !repository
            .delete_document(document.id, actor_id())
            .await
            .unwrap()
    );

    let active = repository
        .list_documents(None, 10, &BTreeMap::new(), false)
        .await
        .unwrap();
    assert!(active.is_empty());
    let trash = repository
        .list_documents(None, 10, &BTreeMap::new(), true)
        .await
        .unwrap();
    assert_eq!(trash.len(), 1);
    assert_eq!(trash[0].id, document.id);
    assert!(trash[0].deleted_at.is_some());
    let error = repository
        .append_update(document.id, actor_id(), &[])
        .await
        .unwrap_err();
    assert!(matches!(error, RepositoryError::DocumentTrashed));

    let restored = repository
        .restore_document(document.id)
        .await
        .unwrap()
        .unwrap();
    assert!(restored.deleted_at.is_none());
    assert!(
        repository
            .list_documents(None, 10, &BTreeMap::new(), false)
            .await
            .unwrap()
            .iter()
            .any(|item| item.id == document.id)
    );

    repository
        .delete_document(document.id, actor_id())
        .await
        .unwrap();
    let purged = repository
        .purge_trashed_before(Utc::now() + chrono::Duration::seconds(1))
        .await
        .unwrap();
    assert_eq!(purged, 1);
    assert!(
        repository
            .list_documents(None, 10, &BTreeMap::new(), true)
            .await
            .unwrap()
            .is_empty()
    );
}

#[tokio::test]
async fn deleting_a_page_trashes_and_restores_its_descendants() {
    let repository = InMemoryDocumentRepository::default();
    let parent = repository
        .create_document(&json!({"content_type": "page"}))
        .await
        .unwrap();
    let child = repository
        .create_document(&json!({
            "content_type": "page",
            "parent": parent.id.to_string()
        }))
        .await
        .unwrap();
    let grandchild = repository
        .create_document(&json!({
            "content_type": "page",
            "parent": child.id.to_string()
        }))
        .await
        .unwrap();
    let separately_trashed = repository
        .create_document(&json!({
            "content_type": "page",
            "parent": parent.id.to_string()
        }))
        .await
        .unwrap();
    repository
        .delete_document(separately_trashed.id, actor_id())
        .await
        .unwrap();
    tokio::time::sleep(std::time::Duration::from_millis(2)).await;

    let descendants = repository.list_descendant_ids(parent.id).await.unwrap();
    assert_eq!(descendants.len(), 3);
    assert!(descendants.contains(&child.id));
    assert!(descendants.contains(&grandchild.id));
    assert!(descendants.contains(&separately_trashed.id));

    assert!(
        repository
            .delete_document(parent.id, actor_id())
            .await
            .unwrap()
    );
    for id in [parent.id, child.id, grandchild.id] {
        let summary = repository.get_document_summary(id).await.unwrap().unwrap();
        assert!(
            summary.deleted_at.is_some(),
            "document {id} was not trashed"
        );
    }
    let parent_deleted_at = repository
        .get_document_summary(parent.id)
        .await
        .unwrap()
        .unwrap()
        .deleted_at;
    assert_eq!(
        repository
            .get_document_summary(child.id)
            .await
            .unwrap()
            .unwrap()
            .deleted_at,
        parent_deleted_at
    );

    repository
        .restore_document(parent.id)
        .await
        .unwrap()
        .unwrap();
    for id in [parent.id, child.id, grandchild.id] {
        let summary = repository.get_document_summary(id).await.unwrap().unwrap();
        assert!(summary.deleted_at.is_none(), "document {id} stayed trashed");
    }
    // A descendant that was trashed separately keeps its own trash entry.
    assert!(
        repository
            .get_document_summary(separately_trashed.id)
            .await
            .unwrap()
            .unwrap()
            .deleted_at
            .is_some()
    );
}

#[tokio::test]
async fn purging_a_page_removes_its_descendants() {
    let repository = InMemoryDocumentRepository::default();
    let parent = repository
        .create_document(&json!({"content_type": "page"}))
        .await
        .unwrap();
    let child = repository
        .create_document(&json!({
            "content_type": "page",
            "parent": parent.id.to_string()
        }))
        .await
        .unwrap();
    let grandchild = repository
        .create_document(&json!({
            "content_type": "page",
            "parent": child.id.to_string()
        }))
        .await
        .unwrap();
    let survivor = repository
        .create_document(&json!({"content_type": "page"}))
        .await
        .unwrap();

    repository
        .delete_document(parent.id, actor_id())
        .await
        .unwrap();
    let purged = repository
        .purge_trashed_before(Utc::now() + chrono::Duration::seconds(1))
        .await
        .unwrap();
    assert_eq!(purged, 3);

    for id in [parent.id, child.id, grandchild.id] {
        assert!(
            repository.get_document_summary(id).await.unwrap().is_none(),
            "document {id} survived the purge"
        );
    }
    assert!(
        repository
            .get_document_summary(survivor.id)
            .await
            .unwrap()
            .is_some()
    );
}

// Same contract as `purge_keeps_live_descendants_of_a_trashed_document`
// in `tests/postgres_repository.rs`.
#[tokio::test]
async fn purging_keeps_live_descendants_of_a_trashed_page() {
    let repository = InMemoryDocumentRepository::default();
    let create = async |parent: Option<DocumentId>| {
        let mut properties = json!({"content_type": "page"});
        if let Some(parent) = parent {
            properties["parent"] = json!(parent.to_string());
        }
        repository.create_document(&properties).await.unwrap().id
    };
    let parent = create(None).await;
    let trashed_child = create(Some(parent)).await;
    let trashed_grandchild = create(Some(trashed_child)).await;
    let restored_child = create(Some(parent)).await;
    let restored_grandchild = create(Some(restored_child)).await;

    repository
        .delete_document(parent, actor_id())
        .await
        .unwrap();
    repository
        .restore_document(restored_child)
        .await
        .unwrap()
        .unwrap();
    let moved_in = create(Some(parent)).await;

    let purged = repository
        .purge_trashed_before(Utc::now() + chrono::Duration::seconds(1))
        .await
        .unwrap();
    assert_eq!(purged, 3);
    for id in [parent, trashed_child, trashed_grandchild] {
        assert!(repository.get_document_summary(id).await.unwrap().is_none());
    }
    for id in [restored_child, restored_grandchild, moved_in] {
        let summary = repository.get_document_summary(id).await.unwrap().unwrap();
        assert!(
            summary.deleted_at.is_none(),
            "live document {id} was purged"
        );
    }
}

// Same contract as `compaction_does_not_change_the_author` and
// `activity_of_a_missing_or_unwritten_document` in
// `tests/postgres_repository.rs` (DR-0016).
#[tokio::test]
async fn compaction_does_not_change_the_author() {
    let repository = InMemoryDocumentRepository::default();
    let first = actor_id();
    let second = UserId::new();
    assert!(
        repository
            .get_document_activity(DocumentId::new())
            .await
            .unwrap()
            .is_none()
    );
    let document = repository
        .create_document(&json!({"content_type": "page", "folder": "projects"}))
        .await
        .unwrap();
    let unwritten = repository
        .get_document_activity(document.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(unwritten.author_id, None);
    assert_eq!(unwritten.author_at, None);
    assert_eq!(unwritten.last_editor_id, None);

    // Each member writes under a CRDT client of their own.
    let mut clients = [CrdtDocument::new(), CrdtDocument::new()];
    for client in &mut clients {
        client.enable_update_recording();
    }
    for index in 0..6 {
        let (client, actor) = if index == 0 {
            (&mut clients[0], first)
        } else {
            (&mut clients[1], second)
        };
        client
            .set_property(&format!("p{index}"), &json!(index))
            .unwrap();
        let update = client.take_recorded_update().unwrap();
        repository
            .append_update(document.id, actor, &update)
            .await
            .unwrap();
    }
    let removed = repository
        .compact_document_updates(Utc::now() + chrono::Duration::days(1), 2)
        .await
        .unwrap();
    assert_eq!(removed, 4);

    let activity = repository
        .get_document_activity(document.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(activity.author_id, Some(first));
    assert_eq!(activity.author_at, Some(document.created_at));
    assert_eq!(activity.last_editor_id, Some(second));
    let created = repository
        .list_documents_created_by(first, None, 10)
        .await
        .unwrap();
    assert_eq!(created.len(), 1);
    assert_eq!(created[0].id, document.id);

    let clone = repository
        .clone_document(document.id, &json!({}))
        .await
        .unwrap()
        .unwrap();
    let clone_activity = repository
        .get_document_activity(clone.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(clone_activity.author_id, Some(first));
    assert_eq!(clone_activity.last_editor_id, Some(first));
}

// FR-COLLAB-020: an update the document already holds is answered with
// the newest event and recorded nowhere: no event, no activity, and the
// last editor stays who they were.
#[tokio::test]
async fn a_replayed_update_records_no_event_activity_or_editor() {
    let repository = InMemoryDocumentRepository::default();
    let editor = actor_id();
    let other = UserId::new();
    let document = repository
        .create_document(&json!({"content_type": "page", "folder": "projects"}))
        .await
        .unwrap();
    let mut client = CrdtDocument::new();
    client.set_property("title", &json!("Once")).unwrap();
    let update = client.encode_state();
    let stored = repository
        .append_update(document.id, editor, &update)
        .await
        .unwrap()
        .unwrap()
        .stored()
        .expect("stored");
    let before = repository
        .get_document_activity(document.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(before.last_editor_id, Some(editor));

    // FR-COLLAB-024: another member cannot write under the editor's
    // CRDT client; what the document already holds adds nothing under
    // it, so that is answered like any replay.
    client.set_property("title", &json!("Twice")).unwrap();
    assert!(matches!(
        repository
            .append_update(document.id, other, &client.encode_state())
            .await,
        Err(RepositoryError::ForeignClient)
    ));
    assert!(matches!(
        repository
            .append_update(document.id, other, &update)
            .await
            .unwrap()
            .unwrap(),
        UpdateOutcome::Unchanged { .. }
    ));
    let replayed = repository
        .append_update(document.id, editor, &update)
        .await
        .unwrap()
        .unwrap();
    assert!(
        matches!(replayed, UpdateOutcome::Unchanged { last_event_id } if last_event_id == stored.id),
        "{replayed:?}"
    );
    assert_eq!(replayed.event_id(), stored.id);

    let events = repository
        .list_updates(document.id, None, 10)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(events.len(), 1, "nothing was appended");
    assert_eq!(events[0].id, stored.id);
    let after = repository
        .get_document_activity(document.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(after.author_id, Some(editor));
    assert_eq!(after.last_editor_id, Some(editor));
    assert_eq!(after.last_editor_at, before.last_editor_at);
    let activity = repository
        .list_user_activity(editor, None, 10)
        .await
        .unwrap();
    assert_eq!(activity.len(), 1);
    assert_eq!(activity[0].activity_count, 1);
    assert!(
        repository
            .list_user_activity(other, None, 10)
            .await
            .unwrap()
            .is_empty()
    );
    let loaded = repository
        .load_document(document.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(loaded.last_event_id, stored.id);
}

// NFR-RELIABILITY-015, NFR-RELIABILITY-018: a command stores an update
// that holds only its own edit, not the document it was made on; the
// next command is made by the same CRDT client; a command refused
// before it changes anything stores nothing.
#[tokio::test]
async fn a_command_stores_only_its_edit_and_a_refused_one_nothing() {
    let repository = InMemoryDocumentRepository::default();
    let document = repository
        .create_document(&json!({"content_type": "page"}))
        .await
        .unwrap();
    let mut client = CrdtDocument::new();
    client
        .define_shape(
            "note".into(),
            [
                ("title".into(), SectionType::String),
                ("done".into(), SectionType::Boolean),
            ]
            .into(),
        )
        .unwrap();
    for round in 0..20 {
        client
            .set_property("status", &json!(format!("draft {round}")))
            .unwrap();
    }
    client
        .set_property("notes", &json!("a long note ".repeat(40)))
        .unwrap();
    repository
        .append_update(document.id, actor_id(), &client.encode_state())
        .await
        .unwrap()
        .unwrap();
    let state = repository
        .load_document(document.id)
        .await
        .unwrap()
        .unwrap()
        .state()
        .len();

    let set = |section: &str, value| {
        DocumentCommand::SetSection(SetSection {
            section: section.into(),
            value,
        })
    };
    let stored = repository
        .apply_command(document.id, actor_id(), set("title", json!("Only")))
        .await
        .unwrap()
        .unwrap()
        .stored()
        .expect("stored");
    let inserted = |update: &[u8]| {
        crate::crdt::decode_update(update)
            .unwrap()
            .insertions(true)
            .iter()
            .flat_map(|(client, ranges)| {
                ranges
                    .iter()
                    .map(|range| (client.get(), range.end - range.start))
                    .collect::<Vec<_>>()
            })
            .collect::<Vec<_>>()
    };
    let items = inserted(&stored.update);
    assert_eq!(items.len(), 1, "one new map entry: {items:?}");
    assert_eq!(items[0].1, 1, "one new map entry: {items:?}");
    assert!(
        stored.update.len() < 100 && stored.update.len() * 4 < state,
        "an update of {} bytes next to a state of {state}",
        stored.update.len()
    );
    // The stored update alone brings the client's copy to the edit.
    client.apply_update(&stored.update).unwrap();
    assert_eq!(client.get_section("title").unwrap(), Some(json!("Only")));
    // The next command is made by the same CRDT client.
    let stored = repository
        .apply_command(document.id, actor_id(), set("title", json!("Again")))
        .await
        .unwrap()
        .unwrap()
        .stored()
        .expect("stored");
    assert_eq!(inserted(&stored.update)[0].0, items[0].0, "one client");

    let error = repository
        .apply_command(document.id, actor_id(), set("done", json!("yes")))
        .await
        .unwrap_err();
    assert!(
        matches!(error, RepositoryError::InvalidCommand(_)),
        "{error:?}"
    );
    let events = repository
        .list_updates(document.id, None, 10)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(events.len(), 3, "the refused command stored nothing");
    assert_eq!(events[0].id, stored.id);
    let loaded = repository
        .load_document(document.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(loaded.last_event_id, stored.id);
    assert_eq!(loaded.document().get_section("done").unwrap(), None);
}

// Same contract as `sessions_resolve_expire_and_are_revoked` in
// `tests/postgres_repository.rs`.
#[tokio::test]
async fn sessions_resolve_expire_and_are_revoked() {
    let users = std::sync::Arc::new(InMemoryUserRepository::new());
    let repository = InMemorySessionRepository::with_users(users.clone());
    let member = |username: &str| User {
        id: UserId::new(),
        username: username.to_string(),
        password_hash: "not-a-real-hash".to_string(),
        groups: vec!["member".to_string()],
        profile: UserProfile::default(),
    };
    let alice = member("alice");
    let bob = member("bob");
    users.create_user(&alice).await.unwrap();
    users.create_user(&bob).await.unwrap();
    for (token, user) in [
        ("alice-1", &alice),
        ("alice-2", &alice),
        ("alice-old", &alice),
        ("bob-1", &bob),
        ("bob-old", &bob),
    ] {
        repository
            .create_session(token, user.id, &user.password_hash)
            .await
            .unwrap();
    }
    assert!(
        repository
            .create_session("alice-1", bob.id, &bob.password_hash)
            .await
            .is_err()
    );
    let expired = Utc::now() - chrono::Duration::seconds(1);
    assert!(repository.set_session_expiry("alice-old", expired).await);
    assert!(repository.set_session_expiry("bob-old", expired).await);

    let user = repository
        .get_session_user("alice-1")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(user.id, alice.id);
    assert_eq!(user.username, "alice");
    for token in ["nobody", "alice-old"] {
        assert!(repository.get_session_user(token).await.unwrap().is_none());
    }

    assert!(repository.delete_session("alice-1").await.unwrap());
    assert!(!repository.delete_session("alice-1").await.unwrap());
    assert!(
        repository
            .get_session_user("alice-1")
            .await
            .unwrap()
            .is_none()
    );
    assert!(
        repository
            .get_session_user("alice-2")
            .await
            .unwrap()
            .is_some()
    );

    assert_eq!(repository.purge_expired_sessions().await.unwrap(), 2);
    assert_eq!(repository.purge_expired_sessions().await.unwrap(), 0);

    assert!(users.soft_delete_user(bob.id, alice.id).await.unwrap());
    assert!(
        repository
            .get_session_user("bob-1")
            .await
            .unwrap()
            .is_none()
    );
    assert!(repository.sessions.lock().await.contains_key("bob-1"));
    assert_eq!(repository.delete_user_sessions(bob.id).await.unwrap(), 1);
    assert_eq!(repository.sessions.lock().await.len(), 1);

    // Without a user table the fake cannot answer, and says so.
    let alone = InMemorySessionRepository::default();
    alone
        .create_session("token", alice.id, &alice.password_hash)
        .await
        .unwrap();
    assert!(alone.get_session_user("token").await.is_err());
    assert!(
        alone
            .change_password(alice.id, "another-hash", None)
            .await
            .is_err()
    );
}

/// The token hashes of the stored sessions, valid or not.
async fn stored_sessions(repository: &InMemorySessionRepository) -> Vec<String> {
    let mut tokens = repository
        .sessions
        .lock()
        .await
        .keys()
        .cloned()
        .collect::<Vec<_>>();
    tokens.sort();
    tokens
}

// Same contract as `a_new_password_hash_ends_the_sessions_made_before_it`
// and `a_password_change_keeps_only_the_session_that_made_it` in
// `tests/postgres_repository.rs`.
#[tokio::test]
async fn sessions_are_bound_to_the_password_hash_they_were_made_with() {
    let users = std::sync::Arc::new(InMemoryUserRepository::new());
    let repository = InMemorySessionRepository::with_users(users.clone());
    let session_user = async |token: &str| {
        repository
            .get_session_user(token)
            .await
            .unwrap()
            .map(|user| user.id)
    };
    let mut alice = User::new("alice".to_string(), "first-hash".to_string());
    let bob = User::new("bob".to_string(), "bob-hash".to_string());
    users.create_user(&alice).await.unwrap();
    users.create_user(&bob).await.unwrap();
    for (token, user_id, hash) in [
        ("alice-1", alice.id, "first-hash"),
        ("alice-2", alice.id, "first-hash"),
        ("alice-stale", alice.id, "an-older-hash"),
        ("bob-1", bob.id, "bob-hash"),
    ] {
        repository
            .create_session(token, user_id, hash)
            .await
            .unwrap();
    }
    assert_eq!(session_user("alice-stale").await, None);
    assert_eq!(session_user("alice-1").await, Some(alice.id));

    // A new hash ends the older sessions; the purge removes what a late
    // login left behind.
    assert!(
        repository
            .change_password(alice.id, "second-hash", None)
            .await
            .unwrap()
    );
    alice.password_hash = "second-hash".to_string();
    // A login that verified the old password and finishes only now.
    repository
        .create_session("alice-late", alice.id, "first-hash")
        .await
        .unwrap();
    for token in ["alice-1", "alice-2", "alice-stale", "alice-late"] {
        assert_eq!(session_user(token).await, None, "{token}");
    }
    assert_eq!(session_user("bob-1").await, Some(bob.id));
    for token in ["alice-3", "alice-4", "alice-5"] {
        repository
            .create_session(token, alice.id, "second-hash")
            .await
            .unwrap();
    }
    assert_eq!(repository.purge_expired_sessions().await.unwrap(), 1);
    assert_eq!(
        stored_sessions(&repository).await,
        ["alice-3", "alice-4", "alice-5", "bob-1"]
    );

    // `change_password` keeps exactly the named session of the account.
    assert!(
        repository
            .change_password(alice.id, "third-hash", Some("alice-4"))
            .await
            .unwrap()
    );
    assert_eq!(session_user("alice-4").await, Some(alice.id));
    assert_eq!(stored_sessions(&repository).await, ["alice-4", "bob-1"]);
    assert_eq!(
        users
            .get_user_by_id(alice.id)
            .await
            .unwrap()
            .unwrap()
            .password_hash,
        "third-hash"
    );
    // Another account's session is neither kept for it nor ended.
    assert!(
        repository
            .change_password(alice.id, "fourth-hash", Some("bob-1"))
            .await
            .unwrap()
    );
    assert_eq!(session_user("bob-1").await, Some(bob.id));
    assert_eq!(stored_sessions(&repository).await, ["bob-1"]);

    // An unknown or soft-deleted account changes nothing.
    assert!(
        !repository
            .change_password(UserId::new(), "any-hash", None)
            .await
            .unwrap()
    );
    assert!(users.soft_delete_user(bob.id, alice.id).await.unwrap());
    assert!(
        !repository
            .change_password(bob.id, "any-hash", Some("bob-1"))
            .await
            .unwrap()
    );
    assert_eq!(stored_sessions(&repository).await, ["bob-1"]);
}

// Same contract as `the_last_administrator_cannot_be_demoted_or_deleted`
// in `tests/postgres_repository.rs`.
#[tokio::test]
async fn the_last_administrator_cannot_be_demoted_or_deleted() {
    let users = InMemoryUserRepository::new();
    for group in ["admin", "member", "engineering"] {
        users.ensure_group(group).await.unwrap();
    }
    let account = |username: &str, groups: &[&str]| {
        User::new(username.to_string(), "not-a-real-hash".to_string()).with_groups(groups)
    };
    let groups_of = async |id: UserId| users.get_user_by_id(id).await.unwrap().unwrap().groups;
    let ada = account("ada", &["admin"]);
    let bob = account("bob", &["member"]);
    users.create_user(&ada).await.unwrap();
    users.create_user(&bob).await.unwrap();

    let demoted = User {
        username: "ada-renamed".to_string(),
        groups: vec!["member".to_string()],
        ..ada.clone()
    };
    assert!(matches!(
        users.update_user(&demoted.summary()).await,
        Err(RepositoryError::LastAdministrator)
    ));
    let stored = users.get_user_by_id(ada.id).await.unwrap().unwrap();
    assert_eq!(stored.username.as_str(), "ada");
    assert_eq!(stored.groups, ["admin"]);
    assert!(matches!(
        users.soft_delete_user(ada.id, ada.id).await,
        Err(RepositoryError::LastAdministrator)
    ));
    assert!(users.get_user_by_id(ada.id).await.unwrap().is_some());

    // Adding a custom group while keeping `admin` succeeds.
    let multi = User {
        groups: vec!["admin".to_string(), "engineering".to_string()],
        ..ada.clone()
    };
    users.update_user(&multi.summary()).await.unwrap();
    assert_eq!(groups_of(ada.id).await, ["admin", "engineering"]);

    // With a second administrator, one of the two may lose `admin`.
    users
        .update_user(
            &User {
                groups: vec!["admin".to_string(), "member".to_string()],
                ..bob.clone()
            }
            .summary(),
        )
        .await
        .unwrap();
    users
        .update_user(
            &User {
                groups: vec!["member".to_string()],
                ..ada.clone()
            }
            .summary(),
        )
        .await
        .unwrap();
    assert!(matches!(
        users.update_user(&bob.summary()).await,
        Err(RepositoryError::LastAdministrator)
    ));

    // A soft-deleted administrator does not count.
    let carol = account("carol", &["admin"]);
    users.create_user(&carol).await.unwrap();
    assert!(users.soft_delete_user(carol.id, bob.id).await.unwrap());
    assert!(matches!(
        users.soft_delete_user(bob.id, bob.id).await,
        Err(RepositoryError::LastAdministrator)
    ));
    assert_eq!(groups_of(bob.id).await, ["admin", "member"]);

    // A member goes freely, and a gone account is not found.
    assert!(users.soft_delete_user(ada.id, bob.id).await.unwrap());
    assert!(!users.soft_delete_user(ada.id, bob.id).await.unwrap());
    assert!(!users.soft_delete_user(carol.id, bob.id).await.unwrap());
    assert!(!users.soft_delete_user(UserId::new(), bob.id).await.unwrap());
}

// Requirement: update events are retained for recent history; rows older
// than 30 days are compacted while keeping the newest 100 per document.
// Document reads use the latest stored state rather than replaying the
// event log, and compaction must not change a member's activity totals.
#[tokio::test]
async fn compacting_historical_updates_keeps_state_and_recent_events() {
    // Properties by name, so a plain copy writes them.
    let repository = InMemoryDocumentRepository::with_pages_by_id(false);
    let document = repository
        .create_document(&json!({"content_type": "page"}))
        .await
        .unwrap();
    let mut client = CrdtDocument::new();
    for index in 0..6 {
        client
            .set_property(&format!("p{index}"), &json!(index))
            .unwrap();
        repository
            .append_update(document.id, actor_id(), &client.encode_state())
            .await
            .unwrap();
    }

    let removed = repository
        .compact_document_updates(Utc::now() + chrono::Duration::days(1), 2)
        .await
        .unwrap();
    assert_eq!(removed, 4);

    let loaded = repository
        .load_document(document.id)
        .await
        .unwrap()
        .unwrap();
    let properties = loaded.document().get_properties().unwrap();
    assert_eq!(properties.get("p0"), Some(&json!(0)));
    assert_eq!(properties.get("p5"), Some(&json!(5)));

    let events = repository
        .list_updates(document.id, None, 10)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(events.len(), 2);
    assert_eq!(events[0].id, 6);
    assert_eq!(events[1].id, 5);
}
