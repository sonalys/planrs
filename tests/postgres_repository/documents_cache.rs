//! Document storage, page property projection, write-back cache, compaction,
//! and connection/timeout tests.

use std::{
    collections::HashMap,
    time::{Duration, Instant},
};

use chrono::Utc;
use planrs::{
    adapters::{
        document_cache::Flushed,
        postgres::{PoolConfig, PostgresRepository},
    },
    crdt::{CrdtDocument, derived_property_id},
    ports::repository::{
        DocumentBatchEntry, DocumentBatchWriter, DocumentId, DocumentRepository, LoadedDocument,
        RepositoryError, UserId,
    },
};
use serde_json::{Value, json};
use sqlx::Row;

use super::harness::{
    DATABASE_URL_VARIABLE, backend_pid, content_edit_of, edit_as, edit_of, first_update,
    newest_event, test_pool_config, with_configured_database, with_database,
};

// FR-COLLAB-024: who writes under a CRDT client is stored with the update
// that first wrote under it, so a server that starts later still refuses
// another member's update under it, and the server's own edits are nobody
// else's.
#[tokio::test]
async fn a_crdt_client_stays_its_members_across_a_restart() {
    with_database(|database| async move {
        let (ann, bob) = (UserId::new(), UserId::new());
        let id = database.seed(ann, json!({ "content_type": "page" })).await;
        let state = database.state(id).await;
        database
            .repository
            .append_update(id, ann, &edit_as(41, &state, "one", "ann"))
            .await
            .unwrap()
            .unwrap();
        let state = database.state(id).await;
        let foreign = edit_as(41, &state, "two", "bob");
        assert!(matches!(
            database.repository.append_update(id, bob, &foreign).await,
            Err(RepositoryError::ForeignClient)
        ));

        let restarted = database.restarted().await;
        assert!(matches!(
            restarted.append_update(id, bob, &foreign).await,
            Err(RepositoryError::ForeignClient)
        ));
        // Under a client of his own, and Ann under hers, both are stored.
        restarted
            .append_update(id, bob, &edit_as(42, &state, "two", "bob"))
            .await
            .unwrap()
            .unwrap();
        let state = restarted
            .load_document(id)
            .await
            .unwrap()
            .unwrap()
            .state()
            .to_vec();
        restarted
            .append_update(id, ann, &edit_as(41, &state, "three", "ann"))
            .await
            .unwrap()
            .unwrap();
        let owners: Value = sqlx::query_scalar("SELECT crdt_clients FROM documents WHERE id = $1")
            .bind(id.as_uuid())
            .fetch_one(&database.pool)
            .await
            .unwrap();
        assert_eq!(owners["41"], json!(ann.to_string()));
        assert_eq!(owners["42"], json!(bob.to_string()));
    })
    .await;
}

/// What a device's `edit` of a copy of `state`, declared the page `page`,
/// sends, and the copy's state after it.
fn page_edit(
    state: &[u8],
    page: DocumentId,
    edit: impl FnOnce(&mut CrdtDocument),
) -> (Vec<u8>, Vec<u8>) {
    let mut device = CrdtDocument::restore(state, &[]).unwrap();
    device.declare_page(&page.to_string()).unwrap();
    let before = device.state_vector();
    edit(&mut device);
    (device.encode_state_since(&before), device.encode_state())
}

/// The listing properties of a document, as stored.
async fn listed(repository: &PostgresRepository, id: DocumentId) -> Value {
    repository
        .get_document_summary(id)
        .await
        .unwrap()
        .unwrap()
        .properties
}

// FR-PROP-094, FR-PROP-092, FR-PROP-101 (DR-0068 6a-3b): with pages read
// by id, the server declares a page's document when it loads it, so the
// listing is the projection: a rename moves the listing key, a removal
// drops it, and of two properties carrying one name the oldest is listed.
// A table row, a page with a `source`, keeps its properties by name; a
// server that does not read pages by id reads the stored keys.
#[tokio::test]
async fn a_page_read_by_id_lists_the_projection_of_its_properties() {
    with_database(|database| async move {
        let repository = database.repository.clone().with_pages_by_id(true);
        let author = UserId::new();
        let page = DocumentId::new();
        repository
            .create_document_with_id(page, &json!({ "content_type": "page" }))
            .await
            .unwrap();
        let (_, state) = page_edit(&first_update(&[("title", json!("Plan"))]), page, |device| {
            device
                .create_property(&page.to_string(), "Status", &json!("Open"), 10)
                .unwrap();
        });
        repository
            .append_update(page, author, &state)
            .await
            .unwrap();
        assert_eq!(
            listed(&repository, page).await,
            json!({ "content_type": "page", "title": "Plan", "Status": "Open" })
        );
        let id = derived_property_id(&page.to_string(), "Status").unwrap();

        let (update, state) = page_edit(&state, page, |device| {
            device.rename_property(&id, "State").unwrap();
        });
        repository
            .append_update(page, author, &update)
            .await
            .unwrap();
        assert_eq!(
            listed(&repository, page).await,
            json!({ "content_type": "page", "title": "Plan", "State": "Open" })
        );

        let (update, state) = page_edit(&state, page, |device| {
            device.remove_property_by_id(&id).unwrap();
        });
        repository
            .append_update(page, author, &update)
            .await
            .unwrap();
        assert_eq!(
            listed(&repository, page).await,
            json!({ "content_type": "page", "title": "Plan" })
        );

        // Two devices at once: one creates `Due`, the other renames an
        // older property to `Due`. The older one is listed.
        let (newer, _) = page_edit(&state, page, |device| {
            device
                .create_property(&page.to_string(), "Due", &json!("newer"), 30)
                .unwrap();
        });
        let (older, _) = page_edit(&state, page, |device| {
            let id = device
                .create_property(&page.to_string(), "Was", &json!("older"), 20)
                .unwrap();
            device.rename_property(&id, "Due").unwrap();
        });
        repository
            .append_update(page, author, &newer)
            .await
            .unwrap();
        repository
            .append_update(page, author, &older)
            .await
            .unwrap();
        assert_eq!(listed(&repository, page).await["Due"], json!("older"));

        // Loaded again from the tables, the page is declared from its row.
        let restarted = database.restarted().await.with_pages_by_id(true);
        let loaded = restarted.load_document(page).await.unwrap().unwrap();
        assert_eq!(
            loaded.document().get_properties().unwrap()["Due"],
            json!("older")
        );
        assert!(
            !database
                .restarted()
                .await
                .with_pages_by_id(false)
                .load_document(page)
                .await
                .unwrap()
                .unwrap()
                .document()
                .get_properties()
                .unwrap()
                .contains_key("Due"),
            "a server not reading pages by id reads the stored keys"
        );

        // A table row keeps its properties by name.
        let row = DocumentId::new();
        repository
            .create_document_with_id(row, &json!({ "content_type": "page" }))
            .await
            .unwrap();
        let update = first_update(&[("source", json!(page.to_string())), ("Done", json!(true))]);
        repository
            .append_update(row, author, &update)
            .await
            .unwrap();
        assert_eq!(listed(&repository, row).await["Done"], json!(true));
    })
    .await;
}

// FR-PROP-094, FR-PROP-101 (DR-0068 6a-3b): with pages read by id, a
// server that loads several documents at once after a restart declares
// each page from its row: a page reads its properties through the
// projection, a table row (a page with a `source`) by name, and a document
// of another content type by stored key.
#[tokio::test]
async fn documents_loaded_at_once_after_a_restart_are_declared_from_their_rows() {
    with_database(|database| async move {
        let author = UserId::new();
        let ids = [DocumentId::new(), DocumentId::new(), DocumentId::new()];
        let [page, row, note] = ids;
        for (id, content_type) in [(page, "page"), (row, "page"), (note, "note")] {
            database
                .repository
                .create_document_with_id(id, &json!({ "content_type": content_type }))
                .await
                .unwrap();
        }
        for id in [page, note] {
            let (_, state) = page_edit(&first_update(&[("title", json!("Plan"))]), id, |device| {
                device
                    .create_property(&id.to_string(), "Status", &json!("Open"), 10)
                    .unwrap();
            });
            database
                .repository
                .append_update(id, author, &state)
                .await
                .unwrap();
        }
        let update = first_update(&[("source", json!(page.to_string())), ("Done", json!(true))]);
        database
            .repository
            .append_update(row, author, &update)
            .await
            .unwrap();

        let restarted = database.restarted().await.with_pages_by_id(true);
        let loaded = restarted.load_documents(&ids).await.unwrap();
        let properties = |id: DocumentId| {
            loaded[&id]
                .as_ref()
                .unwrap()
                .document()
                .get_properties()
                .unwrap()
        };
        assert_eq!(properties(page)["Status"], json!("Open"));
        assert_eq!(properties(row)["Done"], json!(true));
        let status = derived_property_id(&note.to_string(), "Status").unwrap();
        assert!(!properties(note).contains_key("Status"));
        assert_eq!(properties(note)[&status], json!("Open"));
        let row_alone = restarted.load_document(row).await.unwrap().unwrap();
        assert_eq!(
            row_alone.document().get_properties().unwrap()["Done"],
            json!(true)
        );
    })
    .await;
}

// FR-PROP-094, FR-PROP-101 (DR-0068 6a-3b): a REST change of a cached
// document's content type makes its next use declare it from its row as it
// is now: a page then reads its properties by id, and a page that becomes
// another content type by stored key again.
#[tokio::test]
async fn a_content_type_changed_while_cached_declares_the_document_again() {
    with_database(|database| async move {
        let repository = database.repository.clone().with_pages_by_id(true);
        let author = UserId::new();
        let id = DocumentId::new();
        repository
            .create_document_with_id(id, &json!({ "content_type": "note" }))
            .await
            .unwrap();
        let (_, state) = page_edit(&first_update(&[("title", json!("Plan"))]), id, |device| {
            device
                .create_property(&id.to_string(), "Status", &json!("Open"), 10)
                .unwrap();
        });
        repository.append_update(id, author, &state).await.unwrap();
        let properties =
            |loaded: Option<LoadedDocument>| loaded.unwrap().document().get_properties().unwrap();
        let read = properties(repository.load_document(id).await.unwrap());
        assert!(!read.contains_key("Status"), "a note reads stored keys");

        repository
            .update_document_properties(id, &json!({ "content_type": "page" }))
            .await
            .unwrap();
        let read = properties(repository.load_document(id).await.unwrap());
        assert_eq!(read["Status"], json!("Open"));
        let status = derived_property_id(&id.to_string(), "Status").unwrap();
        let (update, _) = page_edit(&state, id, |device| {
            device.set_property_value(&status, &json!("Done")).unwrap();
        });
        repository.append_update(id, author, &update).await.unwrap();
        assert_eq!(listed(&repository, id).await["Status"], json!("Done"));

        repository
            .update_document_properties(id, &json!({ "content_type": "note" }))
            .await
            .unwrap();
        let read = properties(repository.load_document(id).await.unwrap());
        assert!(!read.contains_key("Status"));
    })
    .await;
}

// NFR-RELIABILITY-001, DR-0050: an acknowledged update is in the log. A
// server that stops without writing anything back, as in a crash, loses
// none of it.
#[tokio::test]
async fn an_acknowledged_update_survives_a_restart_without_a_write_back() {
    with_database(|database| async move {
        // Properties by name, so a plain copy writes them: a page reads its
        // own by id (DR-0068 (l)).
        let author = UserId::new();
        let id = database
            .seed(author, json!({ "content_type": "note" }))
            .await;
        let mut last = 0;
        for status in ["one", "two", "three"] {
            let state = database
                .repository
                .load_document(id)
                .await
                .unwrap()
                .unwrap()
                .document()
                .encode_state();
            last = database
                .repository
                .append_update(id, author, &edit_of(&state, "status", json!(status)))
                .await
                .unwrap()
                .unwrap()
                .stored()
                .expect("stored")
                .id;
        }
        assert!(
            !database.document_row(id).await.1,
            "nothing was written back"
        );

        let restarted = database.restarted().await;
        let loaded = restarted.load_document(id).await.unwrap().unwrap();
        assert_eq!(loaded.last_event_id, last);
        let properties = loaded.document().get_properties().unwrap();
        assert_eq!(properties.get("title"), Some(&json!("Seed")));
        assert_eq!(properties.get("status"), Some(&json!("three")));
        // The restarted server writes the snapshot back at its first flush.
        assert_eq!(
            restarted.flush_documents().await,
            Flushed {
                written: 1,
                failed: 0
            }
        );
        assert_eq!(database.document_row(id).await, (last, true));
    })
    .await;
}

// NFR-RELIABILITY-005, DR-0050: a write-back waits for an update that holds
// the row's KEY SHARE lock, as every log insert does, and stores it in the
// snapshot although the cached copy never saw it.
#[tokio::test]
async fn a_write_back_stores_an_update_committed_while_it_waited() {
    with_database(|database| async move {
        // Properties by name, so a plain copy writes them: a page reads its
        // own by id (DR-0068 (l)).
        let author = UserId::new();
        let id = database
            .seed(author, json!({ "content_type": "note" }))
            .await;
        assert!(
            !database.document_row(id).await.1,
            "the seed is only in the log"
        );
        let late = edit_of(&database.state(id).await, "status", json!("late"));

        // Another writer of the log: its event's foreign key holds the row's
        // KEY SHARE lock until it commits.
        let mut writer = database.pool.begin().await.unwrap();
        let writer_pid = backend_pid(&mut writer).await;
        let late_event_id: i64 = sqlx::query_scalar(
            "INSERT INTO document_updates (document_id, actor_id, update_data) \
             VALUES ($1, $2, $3) RETURNING id",
        )
        .bind(id.as_uuid())
        .bind(author.as_uuid())
        .bind(&late)
        .fetch_one(&mut *writer)
        .await
        .unwrap();

        let flush = tokio::spawn({
            let repository = database.repository.clone();
            async move { repository.flush_documents().await }
        });
        database.wait_until_blocked_by(writer_pid).await;
        writer.commit().await.unwrap();
        assert_eq!(
            flush.await.unwrap(),
            Flushed {
                written: 1,
                failed: 0
            }
        );

        assert_eq!(database.document_row(id).await, (late_event_id, true));
        let stored = CrdtDocument::restore(&database.state(id).await, &[]).unwrap();
        assert_eq!(
            stored.get_properties().unwrap().get("status"),
            Some(&json!("late")),
            "the snapshot skipped the update committed behind the cached copy"
        );
        let cached = database
            .repository
            .load_document(id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(cached.last_event_id, late_event_id);
        assert_eq!(
            cached.document().get_properties().unwrap().get("status"),
            Some(&json!("late")),
            "the cached copy did not take the merged update"
        );
    })
    .await;
}

// NFR-RELIABILITY-001, NFR-RELIABILITY-005, DR-0050: two servers on one
// database, each with its own cached copy, append at the same moment. The
// second one's statement cannot see the first's uncommitted event. Neither
// update may be lost: not by a load, and not by a write-back that stores the
// second server's copy, which never saw the first update.
#[tokio::test]
async fn two_servers_appending_at_once_lose_no_update() {
    with_database(|database| async move {
        // Properties by name, so a plain copy writes them: a page reads its
        // own by id (DR-0068 (l)).
        let author = UserId::new();
        let id = database
            .seed(author, json!({ "content_type": "note" }))
            .await;
        let state = database.state(id).await;
        let other = database.restarted().await;
        other.load_document(id).await.unwrap().unwrap();

        // The other server's append, held open before it commits.
        let mut first = database.pool.begin().await.unwrap();
        let first_event_id: i64 = sqlx::query_scalar(
            "INSERT INTO document_updates (document_id, actor_id, update_data) \
             VALUES ($1, $2, $3) RETURNING id",
        )
        .bind(id.as_uuid())
        .bind(author.as_uuid())
        .bind(edit_of(&state, "status", json!("first")))
        .fetch_one(&mut *first)
        .await
        .unwrap();
        // This server's append; no property changes, so only the log does.
        let second = database
            .repository
            .append_update(id, author, &content_edit_of(&state))
            .await
            .unwrap()
            .unwrap()
            .stored()
            .expect("stored");
        assert!(second.id > first_event_id);
        first.commit().await.unwrap();

        assert_eq!(database.flush().await, 1);
        assert_eq!(database.document_row(id).await, (second.id, true));
        for (name, repository) in [
            ("this server", &database.repository),
            ("a restarted server", &database.restarted().await),
        ] {
            let loaded = repository.load_document(id).await.unwrap().unwrap();
            assert_eq!(loaded.last_event_id, second.id, "{name}");
            assert_eq!(
                loaded.document().get_properties().unwrap().get("status"),
                Some(&json!("first")),
                "{name} lost the other server's update"
            );
        }
        // The other server's copy is behind; its next update reloads it.
        let refreshed = edit_of(&state, "status", json!("third"));
        let third = other
            .append_update(id, author, &refreshed)
            .await
            .unwrap()
            .unwrap()
            .stored()
            .expect("stored");
        assert!(third.id > second.id);
        assert_eq!(other.flush_documents().await.failed, 0);
        assert_eq!(database.document_row(id).await, (third.id, true));
    })
    .await;
}

// NFR-RELIABILITY-002: an update to a trashed document is refused, and the
// cached copy keeps nothing of it.
#[tokio::test]
async fn an_update_to_a_trashed_document_is_refused() {
    with_database(|database| async move {
        let author = UserId::new();
        let id = database
            .seed(author, json!({ "content_type": "page" }))
            .await;
        let state = database.state(id).await;
        assert!(
            database
                .repository
                .delete_document(id, author)
                .await
                .unwrap()
        );
        let error = database
            .repository
            .append_update(id, author, &edit_of(&state, "status", json!("late")))
            .await
            .unwrap_err();
        assert!(
            matches!(error, RepositoryError::DocumentTrashed),
            "{error:?}"
        );
        assert_eq!(database.loaded_properties(id).await.get("status"), None);
    })
    .await;
}

// NFR-RELIABILITY-005, DR-0050: an update that waits for a write-back reads
// the row as the write-back committed it. Read from the statement's own
// snapshot, the row would still look behind and the update would leave the
// snapshot marked current without it.
#[tokio::test]
async fn an_update_behind_a_write_back_marks_the_snapshot_behind_again() {
    with_database(|database| async move {
        let author = UserId::new();
        let id = database
            .seed(author, json!({ "content_type": "page" }))
            .await;
        assert!(
            !database.document_row(id).await.1,
            "the seed is only in the log"
        );
        let state = database.state(id).await;
        let written_through = newest_event(&database.pool, id).await;

        // A write-back, as another server does it, that has not committed.
        let mut write_back = database.pool.begin().await.unwrap();
        let write_back_pid = backend_pid(&mut write_back).await;
        sqlx::query("SELECT id FROM documents WHERE id = $1 FOR UPDATE")
            .bind(id.as_uuid())
            .execute(&mut *write_back)
            .await
            .unwrap();
        sqlx::query(
            "UPDATE documents SET snapshot = $2, snapshot_event_id = $3, state_current = true \
             WHERE id = $1",
        )
        .bind(id.as_uuid())
        .bind(&state)
        .bind(written_through)
        .execute(&mut *write_back)
        .await
        .unwrap();

        // The same title again: the update changes neither the listing nor
        // the author, so only `state_current` can make it write the row.
        let update = tokio::spawn({
            let repository = database.repository.clone();
            let edit = content_edit_of(&state);
            async move { repository.append_update(id, author, &edit).await }
        });
        database.wait_until_blocked_by(write_back_pid).await;
        write_back.commit().await.unwrap();
        let event = update
            .await
            .unwrap()
            .unwrap()
            .unwrap()
            .stored()
            .expect("stored");

        assert_eq!(
            database.document_row(id).await,
            (written_through, false),
            "the row was left current behind the update"
        );
        let loaded = database
            .restarted()
            .await
            .load_document(id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(loaded.last_event_id, event.id, "a load skipped the update");
    })
    .await;
}

// NFR-RELIABILITY-012, NFR-RELIABILITY-010: the listing projection, author,
// and activity are stored with the update. An update that changes none of
// them does not write the row; the flush stores the snapshot and moves the
// modification time to the newest update.
#[tokio::test]
async fn an_update_stores_its_listing_data_and_a_flush_the_rest() {
    with_database(|database| async move {
        let author = UserId::new();
        let id = database
            .insert(json!({ "content_type": "page", "folder": "projects" }))
            .await;
        let first = database
            .repository
            .append_update(id, author, &first_update(&[("title", json!("Listed"))]))
            .await
            .unwrap()
            .unwrap()
            .stored()
            .expect("stored");
        let summary = database
            .repository
            .get_document_summary(id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(summary.properties["title"], json!("Listed"));
        assert_eq!(summary.properties["folder"], json!("projects"));
        let activity = database
            .repository
            .get_document_activity(id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(activity.author_id, Some(author));
        assert_eq!(activity.last_editor_id, Some(author));

        // One editing session, two edits that change no listing data. The
        // first is the session's first write under its CRDT client, which
        // the row records (`FR-COLLAB-024`); the second writes the log only.
        let state = database
            .repository
            .load_document(id)
            .await
            .unwrap()
            .unwrap()
            .document()
            .encode_state();
        let mut session = CrdtDocument::restore(&state, &[]).unwrap();
        session.enable_update_recording();
        let mut content_edit = |block: &str| {
            session
                .insert_page_block(0, &json!({"id": block, "type": "text"}))
                .unwrap();
            session.take_recorded_update().unwrap()
        };
        database
            .repository
            .append_update(id, author, &content_edit("one"))
            .await
            .unwrap()
            .unwrap();
        let version = database.row_version(id).await;
        let second = database
            .repository
            .append_update(id, author, &content_edit("two"))
            .await
            .unwrap()
            .unwrap()
            .stored()
            .expect("stored");
        assert!(second.id > first.id);
        assert_eq!(
            database.row_version(id).await,
            version,
            "an update that changes no listing data rewrote the row"
        );
        let profile = database
            .repository
            .list_user_activity(author, None, 10)
            .await
            .unwrap();
        assert_eq!(profile.len(), 1);
        assert_eq!(profile[0].activity_count, 3);
        assert_eq!(profile[0].last_event_id, second.id);

        assert_eq!(database.flush().await, 1);
        assert_eq!(database.document_row(id).await, (second.id, true));
        let summary = database
            .repository
            .get_document_summary(id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(summary.updated_at, second.created_at);
        assert_eq!(database.flush().await, 0, "nothing is left to write back");
    })
    .await;
}

// NFR-RELIABILITY-008, NFR-RELIABILITY-009: past the capacity, a document
// with updates to store stays until a flush stores them, then the least
// recently used one goes.
#[tokio::test]
async fn eviction_lets_go_of_the_least_recently_used_document_once_stored() {
    with_database(|database| async move {
        let repository = database.repository.clone().with_document_cache_capacity(1);
        let author = UserId::new();
        let mut documents = Vec::new();
        for title in ["First", "Second"] {
            let id = DocumentId::new();
            repository
                .create_document_with_id(id, &json!({ "content_type": "page" }))
                .await
                .unwrap();
            repository
                .append_update(id, author, &first_update(&[("title", json!(title))]))
                .await
                .unwrap()
                .unwrap();
            documents.push(id);
        }
        let [first, second] = documents[..] else {
            unreachable!()
        };
        assert_eq!(
            repository.cached_documents(),
            2,
            "nothing unstored was let go"
        );
        assert!(!database.document_row(first).await.1);

        assert_eq!(repository.flush_documents().await.written, 2);
        assert_eq!(repository.cached_documents(), 1);
        for id in [first, second] {
            assert_eq!(
                database.document_row(id).await,
                (newest_event(&database.pool, id).await, true)
            );
        }
    })
    .await;
}

// NFR-RELIABILITY-014, NFR-RELIABILITY-010: the server's write-back task
// stores the snapshot of a document nobody uses any more and lets go of it.
#[tokio::test]
async fn the_write_back_task_lets_go_of_an_idle_document() {
    with_database(|database| async move {
        let author = UserId::new();
        let id = database
            .seed(author, json!({ "content_type": "page" }))
            .await;
        assert_eq!(database.repository.cached_documents(), 1);
        let task = database
            .repository
            .spawn_document_write_back(Duration::from_millis(50), Duration::from_millis(100));
        let deadline = Instant::now() + Duration::from_secs(10);
        while database.repository.cached_documents() > 0 {
            assert!(Instant::now() < deadline, "the idle document stayed cached");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        task.abort();
        assert_eq!(
            database.document_row(id).await,
            (newest_event(&database.pool, id).await, true),
            "the idle document's snapshot was not stored"
        );
    })
    .await;
}

// NFR-RELIABILITY-013
#[tokio::test]
async fn a_purged_document_is_neither_served_nor_written_back() {
    with_database(|database| async move {
        let author = UserId::new();
        let id = database
            .seed(author, json!({ "content_type": "page" }))
            .await;
        assert!(
            database
                .repository
                .delete_document(id, author)
                .await
                .unwrap()
        );
        assert_eq!(
            database
                .repository
                .purge_trashed_before(Utc::now() + chrono::Duration::seconds(1))
                .await
                .unwrap(),
            1
        );
        assert_eq!(database.repository.cached_documents(), 0);
        assert_eq!(database.flush().await, 0);

        // A document made later under the same id starts empty.
        database
            .repository
            .create_document_with_id(id, &json!({ "content_type": "page" }))
            .await
            .unwrap();
        assert_eq!(database.loaded_properties(id).await.get("title"), None);
    })
    .await;
}

// DR-0006, DR-0050: a load of a document that is not cached reads its row
// and its tail from one snapshot. A newer snapshot stored between the two
// reads, with the events it contains compacted away, must not leave the
// load with the old snapshot and no tail.
#[tokio::test]
async fn a_load_reads_the_row_and_its_tail_from_one_snapshot() {
    with_database(|database| async move {
        // Properties by name, so a plain copy writes them: a page reads its
        // own by id (DR-0068 (l)).
        let actor = UserId::new();
        let id = database
            .seed(actor, json!({ "content_type": "note" }))
            .await;
        let edit = edit_of(&database.state(id).await, "status", json!("tail"));
        let event = database
            .repository
            .append_update(id, actor, &edit)
            .await
            .unwrap()
            .unwrap()
            .stored()
            .expect("stored");
        assert!(!database.document_row(id).await.1, "the tail is in the log");
        let current = database.state(id).await;

        // A compaction that holds the log until the load has read the row.
        let mut compaction = database.pool.begin().await.unwrap();
        let compaction_pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
            .fetch_one(&mut *compaction)
            .await
            .unwrap();
        sqlx::query("LOCK TABLE document_updates IN ACCESS EXCLUSIVE MODE")
            .execute(&mut *compaction)
            .await
            .unwrap();
        // A server that has not cached the document reads it from storage.
        let reader = tokio::spawn({
            let repository = database.restarted().await;
            async move { repository.load_document(id).await }
        });
        database.wait_until_blocked_by(compaction_pid).await;
        // Meanwhile the snapshot catches up and the events it holds go.
        sqlx::query(
            "UPDATE documents SET snapshot = $2, snapshot_event_id = $3, state_current = true \
             WHERE id = $1",
        )
        .bind(id.as_uuid())
        .bind(&current)
        .bind(event.id)
        .execute(&mut *compaction)
        .await
        .unwrap();
        sqlx::query("DELETE FROM document_updates WHERE document_id = $1")
            .bind(id.as_uuid())
            .execute(&mut *compaction)
            .await
            .unwrap();
        compaction.commit().await.unwrap();

        let loaded = reader.await.unwrap().unwrap().unwrap();
        assert_eq!(loaded.last_event_id, event.id);
        let properties = loaded.document().get_properties().unwrap();
        assert_eq!(properties.get("title"), Some(&json!("Seed")));
        assert_eq!(
            properties.get("status"),
            Some(&json!("tail")),
            "the load missed the compacted tail"
        );
    })
    .await;
}

// NFR-WS-005, DR-0050, FR-WS-015: summaries and documents read as a batch
// are what reading them one at a time returns: a document whose snapshot is
// behind its log gets its tail, an id that names no document has no entry,
// one whose state does not decode has its own error, and what was read is
// cached.
#[tokio::test]
async fn summaries_and_documents_are_read_as_a_batch() {
    with_database(|database| async move {
        // Properties by name, so a plain copy writes them: a page reads its
        // own by id (DR-0068 (l)).
        let author = UserId::new();
        let behind = database
            .seed(author, json!({ "content_type": "note" }))
            .await;
        let current = database
            .seed(author, json!({ "content_type": "note" }))
            .await;
        let blank = database.insert(json!({ "content_type": "note" })).await;
        database.flush().await;
        let edit = edit_of(&database.state(behind).await, "status", json!("tail"));
        database
            .repository
            .append_update(behind, author, &edit)
            .await
            .unwrap()
            .unwrap();
        assert!(
            !database.document_row(behind).await.1,
            "the tail is in the log"
        );
        assert!(database.document_row(current).await.1);
        let missing = DocumentId::new();
        let ids = [behind, current, blank, missing, behind];

        // A server that has cached none of them.
        let repository = database.restarted().await;
        let mut summaries = repository.get_document_summaries(&ids).await.unwrap();
        summaries.sort_by_key(|summary| summary.id);
        let mut found = vec![behind, current, blank];
        found.sort_unstable();
        assert_eq!(
            summaries
                .iter()
                .map(|summary| summary.id)
                .collect::<Vec<_>>(),
            found
        );
        for summary in &summaries {
            let alone = repository
                .get_document_summary(summary.id)
                .await
                .unwrap()
                .unwrap();
            assert_eq!(summary.properties, alone.properties);
            assert_eq!(summary.updated_at, alone.updated_at);
            assert_eq!(summary.deleted_at, alone.deleted_at);
        }

        let loaded: HashMap<DocumentId, LoadedDocument> = repository
            .load_documents(&ids)
            .await
            .unwrap()
            .into_iter()
            .map(|(id, document)| (id, document.unwrap()))
            .collect();
        assert_eq!(loaded.len(), 3);
        assert!(!loaded.contains_key(&missing));
        assert_eq!(
            loaded[&behind].last_event_id,
            newest_event(&database.pool, behind).await
        );
        let properties = loaded[&behind].document().get_properties().unwrap();
        assert_eq!(properties.get("title"), Some(&json!("Seed")));
        assert_eq!(
            properties.get("status"),
            Some(&json!("tail")),
            "the batch missed the tail"
        );
        assert_eq!(
            loaded[&current].last_event_id,
            newest_event(&database.pool, current).await
        );
        assert_eq!(
            loaded[&blank].last_event_id,
            database.document_row(blank).await.0
        );
        assert_eq!(repository.cached_documents(), 3);

        // The same as another server reading them one at a time.
        let alone = database.restarted().await;
        for id in found {
            let one = alone.load_document(id).await.unwrap().unwrap();
            assert_eq!(one.last_event_id, loaded[&id].last_event_id, "{id}");
            assert_eq!(
                one.document().get_properties().unwrap(),
                loaded[&id].document().get_properties().unwrap(),
                "{id}"
            );
        }

        // FR-WS-015: a document whose stored state does not decode fails
        // alone, with the error loading it alone gives, and is not cached;
        // the rest of the batch is read.
        sqlx::query("UPDATE documents SET snapshot = $2, state_current = true WHERE id = $1")
            .bind(blank.as_uuid())
            .bind(vec![0xff_u8, 0xff, 0xff, 0xff, 0xff])
            .execute(&database.pool)
            .await
            .unwrap();
        let repository = database.restarted().await;
        let lone = repository
            .load_document(blank)
            .await
            .err()
            .expect("a lone load fails");
        let loaded = repository.load_documents(&ids).await.unwrap();
        assert_eq!(loaded.len(), 3);
        let error = loaded[&blank]
            .as_ref()
            .err()
            .expect("the undecodable document fails");
        assert_eq!(error.to_string(), lone.to_string());
        assert!(
            loaded[&behind].is_ok(),
            "{:?}",
            loaded[&behind].as_ref().err()
        );
        assert!(
            loaded[&current].is_ok(),
            "{:?}",
            loaded[&current].as_ref().err()
        );
        assert_eq!(repository.cached_documents(), 2);
    })
    .await;
}

// DR-0006, DR-0016: compaction deletes the oldest events; who created a
// document, and whom its clones are attributed to, must not move with it.
#[tokio::test]
async fn compaction_does_not_change_the_author() {
    with_database(|database| async move {
        let first = UserId::new();
        let second = UserId::new();
        let id = database
            .seed(
                first,
                json!({ "content_type": "page", "folder": "projects" }),
            )
            .await;
        let created_at = database
            .repository
            .get_document_summary(id)
            .await
            .unwrap()
            .unwrap()
            .created_at;

        // The second member writes under a CRDT client of their own.
        // A page reads its properties by id (DR-0068 (l)).
        let mut client = CrdtDocument::restore(&database.state(id).await, &[]).unwrap();
        client.declare_page(&id.to_string()).unwrap();
        client.enable_update_recording();
        for index in 0..5 {
            client
                .create_property(&id.to_string(), &format!("p{index}"), &json!(index), 1)
                .unwrap();
            let update = client.take_recorded_update().unwrap();
            database
                .repository
                .append_update(id, second, &update)
                .await
                .unwrap()
                .unwrap();
        }
        // Compaction only touches events the stored snapshot contains.
        assert_eq!(database.flush().await, 1);

        let removed = database
            .repository
            .compact_document_updates(Utc::now() + chrono::Duration::days(1), 2)
            .await
            .unwrap();
        assert_eq!(removed, 4, "the first user's event is among the removed");
        let events = database
            .repository
            .list_updates(id, None, 10)
            .await
            .unwrap()
            .unwrap();
        assert!(events.iter().all(|event| event.actor_id == second));

        let activity = database
            .repository
            .get_document_activity(id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(activity.author_id, Some(first));
        assert_eq!(activity.author_at, Some(created_at));
        assert_eq!(activity.last_editor_id, Some(second));
        assert_eq!(
            activity.last_editor_at,
            events.first().map(|e| e.created_at)
        );
        assert_eq!(
            database
                .repository
                .list_documents_created_by(first, None, 10)
                .await
                .unwrap()
                .iter()
                .map(|document| document.id)
                .collect::<Vec<_>>(),
            vec![id]
        );

        // Clones made after compaction still belong to the first user.
        let clone = database
            .repository
            .clone_document(id, &json!({}))
            .await
            .unwrap()
            .unwrap();
        let batch_clone = DocumentId::new();
        database
            .repository
            .apply_document_batch(
                second,
                &[DocumentBatchEntry {
                    id: batch_clone,
                    source: Some(id),
                    properties: json!({}),
                    update: None,
                    relations: Vec::new(),
                    uploaded_blob: None,
                }],
            )
            .await
            .unwrap();
        for copy in [clone.id, batch_clone] {
            let activity = database
                .repository
                .get_document_activity(copy)
                .await
                .unwrap()
                .unwrap();
            assert_eq!(activity.author_id, Some(first), "clone {copy}");
            assert_eq!(activity.last_editor_id, Some(first), "clone {copy}");
            assert_eq!(
                database.loaded_properties(copy).await.get("p4"),
                Some(&json!(4))
            );
        }
    })
    .await;
}

#[tokio::test]
async fn activity_of_a_missing_or_unwritten_document() {
    with_database(|database| async move {
        assert!(
            database
                .repository
                .get_document_activity(DocumentId::new())
                .await
                .unwrap()
                .is_none()
        );
        let empty = database
            .repository
            .create_document(&json!({ "content_type": "page" }))
            .await
            .unwrap();
        let activity = database
            .repository
            .get_document_activity(empty.id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(activity.author_id, None);
        assert_eq!(activity.author_at, None);
        assert_eq!(activity.last_editor_id, None);
        assert_eq!(activity.last_editor_at, None);
    })
    .await;
}

/// The test database URL with another database name.
fn url_for_database(url: &str, database: &str) -> String {
    let (base, query) = match url.split_once('?') {
        Some((base, query)) => (base, format!("?{query}")),
        None => (url, String::new()),
    };
    let (server, _) = base.rsplit_once('/').expect("a database name in the URL");
    format!("{server}/{database}{query}")
}

// Startup retries are for a server that is not accepting connections yet.
// A server that answers and refuses is not going to change its mind.
#[tokio::test]
async fn connect_fails_at_once_when_the_server_refuses_the_request() {
    let Ok(url) = std::env::var(DATABASE_URL_VARIABLE) else {
        eprintln!("skipping the PostgreSQL repository test: set {DATABASE_URL_VARIABLE}");
        return;
    };
    let started = Instant::now();
    let Err(error) =
        PostgresRepository::connect(&url_for_database(&url, "planrs_no_such_database")).await
    else {
        panic!("connected to a database that does not exist");
    };
    assert_eq!(
        error
            .as_database_error()
            .and_then(sqlx::error::DatabaseError::code)
            .as_deref(),
        Some("3D000"),
        "{error}"
    );
    assert!(
        started.elapsed() < Duration::from_secs(5),
        "retried a refused connection for {:?}",
        started.elapsed()
    );

    let started = Instant::now();
    assert!(PostgresRepository::connect("not a url").await.is_err());
    assert!(started.elapsed() < Duration::from_secs(5));
}

/// SQLSTATE of the database error behind a storage failure.
fn sqlstate(error: &RepositoryError) -> Option<String> {
    let RepositoryError::Storage { source, .. } = error else {
        return None;
    };
    source
        .downcast_ref::<sqlx::Error>()
        .and_then(sqlx::Error::as_database_error)
        .and_then(sqlx::error::DatabaseError::code)
        .map(|code| code.to_string())
}

// A statement must not wait for a lock longer than the pool's lock timeout.
#[tokio::test]
async fn a_lock_wait_ends_at_the_lock_timeout() {
    let config = PoolConfig {
        lock_timeout: Duration::from_millis(300),
        ..test_pool_config()
    };
    with_configured_database(config, |database| async move {
        let actor = UserId::new();
        let id = database
            .seed(actor, json!({ "content_type": "note" }))
            .await;
        let state = database.state(id).await;
        let mut holder = database.pool.begin().await.unwrap();
        sqlx::query("SELECT id FROM documents WHERE id = $1 FOR UPDATE")
            .bind(id.as_uuid())
            .execute(&mut *holder)
            .await
            .unwrap();

        let started = Instant::now();
        let error = database
            .repository
            .append_update(id, actor, &edit_of(&state, "status", json!("blocked")))
            .await
            .unwrap_err();
        // 55P03: lock_not_available.
        assert_eq!(sqlstate(&error).as_deref(), Some("55P03"), "{error:?}");
        assert!(started.elapsed() < Duration::from_secs(5));
        holder.rollback().await.unwrap();

        // The failed append stored nothing and the document is still usable.
        database
            .repository
            .append_update(id, actor, &edit_of(&state, "status", json!("free")))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            database.loaded_properties(id).await.get("status"),
            Some(&json!("free"))
        );
    })
    .await;
}

// NFR-RELIABILITY-006, NFR-RELIABILITY-009, DR-0050: a load stores nothing,
// so it returns while the row is locked. A write-back that cannot take the
// row lock in time stores nothing, keeps the document, and the next flush
// stores it.
#[tokio::test]
async fn a_timed_out_write_back_keeps_the_document_for_the_next_flush() {
    let config = PoolConfig {
        lock_timeout: Duration::from_millis(300),
        ..test_pool_config()
    };
    with_configured_database(config, |database| async move {
        let actor = UserId::new();
        let id = database
            .seed(actor, json!({ "content_type": "page" }))
            .await;
        let (snapshot_event_id, state_current) = database.document_row(id).await;
        assert!(!state_current, "the seed update is only in the log");
        let mut holder = database.pool.begin().await.unwrap();
        sqlx::query("SELECT id FROM documents WHERE id = $1 FOR UPDATE")
            .bind(id.as_uuid())
            .execute(&mut *holder)
            .await
            .unwrap();

        let started = Instant::now();
        let loaded = database
            .restarted()
            .await
            .load_document(id)
            .await
            .expect("a load of a locked row")
            .unwrap();
        assert!(started.elapsed() < Duration::from_secs(5));
        assert!(loaded.last_event_id > snapshot_event_id);
        assert_eq!(
            loaded.document().get_properties().unwrap().get("title"),
            Some(&json!("Seed"))
        );

        let flushed = database.repository.flush_documents().await;
        assert_eq!(
            flushed,
            Flushed {
                written: 0,
                failed: 1
            }
        );
        holder.rollback().await.unwrap();
        assert_eq!(
            database.document_row(id).await,
            (snapshot_event_id, false),
            "the timed-out write-back stored something"
        );
        assert_eq!(database.repository.cached_documents(), 1);

        // With the row free, the next flush stores the snapshot.
        assert_eq!(database.flush().await, 1);
        assert_eq!(
            database.document_row(id).await,
            (loaded.last_event_id, true)
        );
    })
    .await;
}

// Requests run under the pool's statement timeout; the hourly maintenance
// statements run under a longer one of their own.
#[tokio::test]
async fn maintenance_outlasts_the_request_statement_timeout() {
    let config = PoolConfig {
        statement_timeout: Duration::from_millis(300),
        ..test_pool_config()
    };
    with_configured_database(config, |database| async move {
        let actor = UserId::new();
        let trashed = database
            .seed(actor, json!({ "content_type": "page" }))
            .await;
        let live = database
            .seed(actor, json!({ "content_type": "page" }))
            .await;
        assert!(
            database
                .repository
                .delete_document(trashed, actor)
                .await
                .unwrap()
        );

        let mut holder = database.pool.begin().await.unwrap();
        let holder_pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
            .fetch_one(&mut *holder)
            .await
            .unwrap();
        sqlx::query("SELECT id FROM documents FOR UPDATE")
            .execute(&mut *holder)
            .await
            .unwrap();

        // A request statement that waits past the timeout is cancelled.
        let error = database
            .repository
            .delete_document(live, actor)
            .await
            .unwrap_err();
        // 57014: query_canceled.
        assert_eq!(sqlstate(&error).as_deref(), Some("57014"), "{error:?}");

        // The purge waits for the same lock well past that timeout.
        let purge = tokio::spawn({
            let repository = database.repository.clone();
            async move {
                repository
                    .purge_trashed_before(Utc::now() + chrono::Duration::seconds(1))
                    .await
            }
        });
        database.wait_until_blocked_by(holder_pid).await;
        tokio::time::sleep(Duration::from_millis(900)).await;
        assert!(!purge.is_finished(), "the purge gave up or was cancelled");
        holder.rollback().await.unwrap();
        assert_eq!(purge.await.unwrap().unwrap(), 1);
        assert!(!database.exists(trashed).await);
        assert!(database.exists(live).await);

        // Compaction takes the same longer timeout and still works.
        assert_eq!(database.flush().await, 1);
        assert_eq!(
            database
                .repository
                .compact_document_updates(Utc::now() + chrono::Duration::days(1), 0)
                .await
                .unwrap(),
            1
        );
    })
    .await;
}

// FR-PROP-095, FR-PROP-101 (DR-0068 6a-3c): the reset migration leaves a
// page's listing only its system keys, and keeps a table row's (a page
// with a `source`) and any other document's properties by name.
#[tokio::test]
async fn the_reset_leaves_a_pages_listing_only_its_system_keys() {
    with_database(|database| async move {
        let repository = &database.repository;
        let mut ids = Vec::new();
        for properties in [
            json!({"content_type": "page", "title": "Plan", "folder": "f", "Status": "Open"}),
            json!({"content_type": "page", "title": "Row", "parent": "p", "source": "b", "Status": "Open"}),
            json!({"content_type": "page", "title": "Odd", "source": "", "path": "a/b", "Old": 1}),
            json!({"content_type": "note", "title": "Note", "Status": "Open"}),
        ] {
            let id = repository.create_document(&json!({"content_type": "note"})).await.unwrap().id;
            sqlx::query("UPDATE documents SET properties = $2 WHERE id = $1")
                .bind(id.as_uuid())
                .bind(&properties)
                .execute(&database.pool)
                .await
                .unwrap();
            ids.push(id);
        }

        sqlx::raw_sql(include_str!(
            "../../migrations/202612050002_page_properties_by_id.sql"
        ))
        .execute(&database.pool)
        .await
        .unwrap();

        let mut listed = Vec::new();
        for id in &ids {
            let row = sqlx::query("SELECT properties FROM documents WHERE id = $1")
                .bind(id.as_uuid())
                .fetch_one(&database.pool)
                .await
                .unwrap();
            listed.push(row.get::<Value, _>("properties"));
        }
        assert_eq!(
            listed,
            [
                json!({"content_type": "page", "title": "Plan", "folder": "f"}),
                json!({"content_type": "page", "title": "Row", "parent": "p", "source": "b", "Status": "Open"}),
                json!({"content_type": "page", "title": "Odd", "source": "", "path": "a/b"}),
                json!({"content_type": "note", "title": "Note", "Status": "Open"}),
            ]
        );
    })
    .await;
}
