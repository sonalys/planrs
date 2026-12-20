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
        RepoDocumentQuery, RepositoryError, User, UserId, UserRepository,
    },
};
use planrs_api::{
    CollectionFilterGroup, CollectionFilterOperator, CollectionFilterRule, CollectionMatchMode,
    DocumentGroupBy, DocumentSortBy, PropertySchemaEntry, PropertyType, QueryOrdering,
    SortDirection, UserFavoriteRecord, UserViewPreferenceRecord, ViewMode, cursor_for_document,
};
use serde_json::{Value, json};

use super::harness::{
    backend_pid, content_edit_of, edit_as, edit_of, first_update, newest_event, test_database_url,
    test_pool_config, with_configured_database, with_database,
};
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
async fn listed(repository: &PostgresRepository, id: DocumentId) -> Value {
    repository
        .get_document_summary(id)
        .await
        .unwrap()
        .unwrap()
        .properties
}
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
#[tokio::test]
async fn an_acknowledged_update_survives_a_restart_without_a_write_back() {
    with_database(|database| async move {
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
#[tokio::test]
async fn a_write_back_stores_an_update_committed_while_it_waited() {
    with_database(|database| async move {
        let author = UserId::new();
        let id = database
            .seed(author, json!({ "content_type": "note" }))
            .await;
        assert!(
            !database.document_row(id).await.1,
            "the seed is only in the log"
        );
        let late = edit_of(&database.state(id).await, "status", json!("late"));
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
#[tokio::test]
async fn two_servers_appending_at_once_lose_no_update() {
    with_database(|database| async move {
        let author = UserId::new();
        let id = database
            .seed(author, json!({ "content_type": "note" }))
            .await;
        let state = database.state(id).await;
        let other = database.restarted().await;
        other.load_document(id).await.unwrap().unwrap();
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
#[tokio::test]
async fn an_update_stores_its_listing_data_and_a_flush_the_rest() {
    with_database(|database| async move {
        let author = UserId::new();
        database.ensure_user(author).await;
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
#[tokio::test]
async fn eviction_lets_go_of_the_least_recently_used_document_once_stored() {
    with_database(|database| async move {
        let repository = database.repository.clone().with_document_cache_capacity(1);
        let author = UserId::new();
        database.ensure_user(author).await;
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
        database
            .repository
            .create_document_with_id(id, &json!({ "content_type": "page" }))
            .await
            .unwrap();
        assert_eq!(database.loaded_properties(id).await.get("title"), None);
    })
    .await;
}
#[tokio::test]
async fn a_load_reads_the_row_and_its_tail_from_one_snapshot() {
    with_database(|database| async move {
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
        let mut compaction = database.pool.begin().await.unwrap();
        let compaction_pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
            .fetch_one(&mut *compaction)
            .await
            .unwrap();
        sqlx::query("LOCK TABLE document_updates IN ACCESS EXCLUSIVE MODE")
            .execute(&mut *compaction)
            .await
            .unwrap();
        let reader = tokio::spawn({
            let repository = database.restarted().await;
            async move { repository.load_document(id).await }
        });
        database.wait_until_blocked_by(compaction_pid).await;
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
#[tokio::test]
async fn summaries_and_documents_are_read_as_a_batch() {
    with_database(|database| async move {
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
#[tokio::test]
async fn compaction_does_not_change_the_author() {
    with_database(|database| async move {
        let first = UserId::new();
        let second = UserId::new();
        database.ensure_user(second).await;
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
fn url_for_database(url: &str, database: &str) -> String {
    let (base, query) = match url.split_once('?') {
        Some((base, query)) => (base, format!("?{query}")),
        None => (url, String::new()),
    };
    let (server, _) = base.rsplit_once('/').expect("a database name in the URL");
    format!("{server}/{database}{query}")
}
#[tokio::test]
async fn connect_fails_at_once_when_the_server_refuses_the_request() {
    let Some(url) = test_database_url() else {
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
        assert_eq!(sqlstate(&error).as_deref(), Some("55P03"), "{error:?}");
        assert!(started.elapsed() < Duration::from_secs(5));
        holder.rollback().await.unwrap();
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
        assert_eq!(database.flush().await, 1);
        assert_eq!(
            database.document_row(id).await,
            (loaded.last_event_id, true)
        );
    })
    .await;
}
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
        let error = database
            .repository
            .delete_document(live, actor)
            .await
            .unwrap_err();
        assert_eq!(sqlstate(&error).as_deref(), Some("57014"), "{error:?}");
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
#[tokio::test]
async fn postgres_indexed_query_documents_triggers_favorites_and_view_preferences() {
    with_database(|database| async move {
        let repo = &database.repository;
        let folder_a = "0190a000-0000-7000-8000-000000000011";
        let folder_b = "0190a000-0000-7000-8000-000000000022";

        let d1 = repo
            .create_document(&json!({
                "content_type": "page",
                "folder": folder_a,
                "title": "Beta Spec",
                "Status": "Active",
                "Priority": 2,
                "Done": false,
                "Tags": ["Backend", "Urgent"],
                "Due": "2026-12-20"
            }))
            .await
            .unwrap();
        let d2 = repo
            .create_document(&json!({
                "content_type": "page",
                "folder": folder_a,
                "title": "  alpha plan",
                "Status": "Done",
                "Priority": 5,
                "Done": true,
                "Tags": ["Frontend"],
                "Due": "2026-12-10"
            }))
            .await
            .unwrap();
        let d3 = repo
            .create_document(&json!({
                "content_type": "page",
                "folder": folder_b,
                "title": "123 Launch",
                "Status": "Active",
                "Priority": 1,
                "Done": false,
                "Tags": ["Backend", "Release"]
            }))
            .await
            .unwrap();

        let prop_count: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM document_property_values WHERE document_id = $1",
        )
        .bind(d1.id.as_uuid())
        .fetch_one(&database.pool)
        .await
        .unwrap();
        assert_eq!(prop_count, 5);

        repo.delete_document(d1.id, UserId::new()).await.unwrap();
        let trashed_count: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM document_property_values WHERE document_id = $1",
        )
        .bind(d1.id.as_uuid())
        .fetch_one(&database.pool)
        .await
        .unwrap();
        assert_eq!(trashed_count, 0);
        repo.restore_document(d1.id).await.unwrap();
        let restored_count: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM document_property_values WHERE document_id = $1",
        )
        .bind(d1.id.as_uuid())
        .fetch_one(&database.pool)
        .await
        .unwrap();
        assert_eq!(restored_count, 5);

        let folder_sorted = repo
            .query_documents(&RepoDocumentQuery {
                folder: Some(folder_a.to_string()),
                filter: None,
                search: None,
                ordering: QueryOrdering::resolve(
                    DocumentGroupBy::None,
                    DocumentSortBy::Name,
                    SortDirection::Asc,
                ),
                cursor: None,
                limit: 10,
            })
            .await
            .unwrap();
        let folder_ids: Vec<DocumentId> = folder_sorted.iter().map(|d| d.id).collect();
        assert_eq!(folder_ids, vec![d2.id, d1.id]);

        let group_ordering = QueryOrdering::resolve(
            DocumentGroupBy::Name,
            DocumentSortBy::Name,
            SortDirection::Asc,
        );
        let first_page = repo
            .query_documents(&RepoDocumentQuery {
                folder: None,
                filter: None,
                search: None,
                ordering: group_ordering,
                cursor: None,
                limit: 2,
            })
            .await
            .unwrap();
        assert_eq!(
            first_page.iter().map(|d| d.id).collect::<Vec<_>>(),
            vec![d3.id, d2.id]
        );
        let last = first_page.last().unwrap();
        let cur = cursor_for_document(
            group_ordering,
            last.id,
            last.created_at,
            last.updated_at,
            last.properties.get("title").and_then(Value::as_str),
        );
        let second_page = repo
            .query_documents(&RepoDocumentQuery {
                folder: None,
                filter: None,
                search: None,
                ordering: group_ordering,
                cursor: Some(cur),
                limit: 2,
            })
            .await
            .unwrap();
        assert_eq!(
            second_page.iter().map(|d| d.id).collect::<Vec<_>>(),
            vec![d1.id]
        );

        let filtered = repo
            .query_documents(&RepoDocumentQuery {
                folder: None,
                filter: Some(CollectionFilterGroup {
                    match_mode: CollectionMatchMode::All,
                    rules: vec![
                        CollectionFilterRule {
                            id: "r1".to_string(),
                            property: "Status".to_string(),
                            property_type: None,
                            operator: CollectionFilterOperator::Equals,
                            value: Some("active".to_string()),
                        },
                        CollectionFilterRule {
                            id: "r2".to_string(),
                            property: "Priority".to_string(),
                            property_type: None,
                            operator: CollectionFilterOperator::Lte,
                            value: Some("2".to_string()),
                        },
                        CollectionFilterRule {
                            id: "r3".to_string(),
                            property: "Tags".to_string(),
                            property_type: None,
                            operator: CollectionFilterOperator::Includes,
                            value: Some("backend".to_string()),
                        },
                    ],
                    refine: Vec::new(),
                }),
                search: None,
                ordering: QueryOrdering::resolve(
                    DocumentGroupBy::None,
                    DocumentSortBy::Name,
                    SortDirection::Asc,
                ),
                cursor: None,
                limit: 10,
            })
            .await
            .unwrap();
        assert_eq!(
            filtered.iter().map(|d| d.id).collect::<Vec<_>>(),
            vec![d3.id, d1.id]
        );

        let d_edge = repo
            .create_document(&json!({
                "content_type": "page",
                "folder": folder_b,
                "title": "\t🚀 Alpha Edge",
                "Status": { "type": "string", "value": "" },
                "status": { "type": "string", "value": "Special" },
                "Huge": { "type": "float", "value": "1e400" },
                "Tiny": { "type": "float", "value": "1e-400" },
                "BadCoords": { "type": "coordinates", "value": { "lat": null, "lng": null } },
                "EmptyUser": { "type": "user", "value": {} }
            }))
            .await
            .unwrap();
        let d_empty_folder = repo
            .create_document(&json!({
                "content_type": "page",
                "folder": "",
                "title": "Orphan Empty Folder",
                "Status": { "type": "string", "value": "Special" }
            }))
            .await
            .unwrap();
        let exact_created = d_edge.created_at.to_rfc3339();
        let edge_hits = repo
            .query_documents(&RepoDocumentQuery {
                folder: None,
                filter: Some(CollectionFilterGroup {
                    match_mode: CollectionMatchMode::All,
                    rules: vec![
                        CollectionFilterRule {
                            id: "e1".to_string(),
                            property: "Status".to_string(),
                            property_type: None,
                            operator: CollectionFilterOperator::Equals,
                            value: Some("special".to_string()),
                        },
                        CollectionFilterRule {
                            id: "e2".to_string(),
                            property: "created_at".to_string(),
                            property_type: None,
                            operator: CollectionFilterOperator::Equals,
                            value: Some(exact_created),
                        },
                        CollectionFilterRule {
                            id: "e3".to_string(),
                            property: "Huge".to_string(),
                            property_type: None,
                            operator: CollectionFilterOperator::IsEmpty,
                            value: None,
                        },
                        CollectionFilterRule {
                            id: "e4".to_string(),
                            property: "BadCoords".to_string(),
                            property_type: None,
                            operator: CollectionFilterOperator::IsEmpty,
                            value: None,
                        },
                        CollectionFilterRule {
                            id: "e5".to_string(),
                            property: "EmptyUser".to_string(),
                            property_type: None,
                            operator: CollectionFilterOperator::NotEquals,
                            value: Some(String::new()),
                        },
                    ],
                    refine: Vec::new(),
                }),
                search: None,
                ordering: QueryOrdering::resolve(
                    DocumentGroupBy::None,
                    DocumentSortBy::Name,
                    SortDirection::Asc,
                ),
                cursor: None,
                limit: 10,
            })
            .await
            .unwrap();
        assert_eq!(
            edge_hits.iter().map(|d| d.id).collect::<Vec<_>>(),
            vec![d_edge.id]
        );
        assert!(!edge_hits.iter().any(|d| d.id == d_empty_folder.id));

        let refined_any = repo
            .query_documents(&RepoDocumentQuery {
                folder: None,
                search: None,
                filter: Some(CollectionFilterGroup {
                    match_mode: CollectionMatchMode::Any,
                    rules: vec![
                        CollectionFilterRule {
                            id: "ra1".to_string(),
                            property: "Status".to_string(),
                            property_type: None,
                            operator: CollectionFilterOperator::Equals,
                            value: Some("active".to_string()),
                        },
                        CollectionFilterRule {
                            id: "ra2".to_string(),
                            property: "Status".to_string(),
                            property_type: None,
                            operator: CollectionFilterOperator::Equals,
                            value: Some("special".to_string()),
                        },
                    ],
                    refine: vec![CollectionFilterRule {
                        id: "rf1".to_string(),
                        property: "title".to_string(),
                        property_type: None,
                        operator: CollectionFilterOperator::Contains,
                        value: Some("edge".to_string()),
                    }],
                }),
                ordering: QueryOrdering::resolve(
                    DocumentGroupBy::None,
                    DocumentSortBy::Name,
                    SortDirection::Asc,
                ),
                cursor: None,
                limit: 10,
            })
            .await
            .unwrap();
        assert_eq!(
            refined_any.iter().map(|d| d.id).collect::<Vec<_>>(),
            vec![d_edge.id]
        );

        let mut explain_tx = database.pool.begin().await.unwrap();
        sqlx::query("SET LOCAL enable_seqscan = off")
            .execute(&mut *explain_tx)
            .await
            .unwrap();
        let explain_rows: Vec<(String,)> = sqlx::query_as(
            "EXPLAIN SELECT d.id FROM documents d \
             WHERE d.deleted_at IS NULL \
               AND d.properties->>'content_type' = 'page' \
               AND NULLIF(d.properties->>'parent', '') IS NULL \
               AND d.properties->>'folder' = $1 \
             ORDER BY d.sort_name COLLATE \"C\" ASC, d.id ASC LIMIT 10",
        )
        .bind(folder_a)
        .fetch_all(&mut *explain_tx)
        .await
        .unwrap();
        let plan_text = explain_rows
            .into_iter()
            .map(|(line,)| line)
            .collect::<Vec<_>>()
            .join("\n");
        assert!(
            plan_text.contains("documents_folder_name_idx"),
            "expected documents_folder_name_idx in EXPLAIN:\n{plan_text}"
        );
        let dpv_explain: Vec<(String,)> = sqlx::query_as(
            "EXPLAIN SELECT 1 FROM document_property_values p \
             WHERE p.prop_name_lower COLLATE \"C\" = 'status' \
               AND p.text_val_lower IS NOT NULL \
               AND p.text_val_lower COLLATE \"C\" = 'active'",
        )
        .fetch_all(&mut *explain_tx)
        .await
        .unwrap();
        let dpv_plan = dpv_explain
            .into_iter()
            .map(|(line,)| line)
            .collect::<Vec<_>>()
            .join("\n");
        assert!(
            dpv_plan.contains("dpv_name_text_idx"),
            "expected dpv_name_text_idx in EXPLAIN:\n{dpv_plan}"
        );
        explain_tx.rollback().await.unwrap();

        let mut user = User::new("fav_user".to_owned(), "hash".to_owned());
        user.groups.clear();
        repo.create_user(&user).await.unwrap();
        let favs_a = [
            UserFavoriteRecord {
                target_type: "folder".to_string(),
                target_id: folder_a.to_string(),
                position: 0,
            },
            UserFavoriteRecord {
                target_type: "document".to_string(),
                target_id: d1.id.to_string(),
                position: 1,
            },
        ];
        let favs_b = [
            UserFavoriteRecord {
                target_type: "folder".to_string(),
                target_id: folder_a.to_string(),
                position: 0,
            },
            UserFavoriteRecord {
                target_type: "document".to_string(),
                target_id: d2.id.to_string(),
                position: 1,
            },
        ];
        let (r1, r2) = tokio::join!(
            repo.replace_user_favorites(user.id, &favs_a),
            repo.replace_user_favorites(user.id, &favs_b),
        );
        assert!(r1.is_ok(), "concurrent favorites tx 1 failed: {r1:?}");
        assert!(r2.is_ok(), "concurrent favorites tx 2 failed: {r2:?}");
        let final_favs = repo.list_user_favorites(user.id).await.unwrap();
        assert_eq!(final_favs.len(), 2);

        let pref = repo
            .set_user_view_preference(
                user.id,
                &UserViewPreferenceRecord {
                    scope_key: format!("folder:{folder_a}"),
                    view_mode: ViewMode::Grid,
                    sort_by: DocumentSortBy::UpdatedAt,
                    sort_dir: SortDirection::Desc,
                    group_by: DocumentGroupBy::UpdatedAt,
                },
            )
            .await
            .unwrap();
        assert_eq!(
            repo.list_user_view_preferences(user.id).await.unwrap(),
            vec![pref]
        );
    })
    .await;
}

#[tokio::test]
async fn postgres_folder_property_schemas_defaults_and_folder_move_guards() {
    with_database(|database| async move {
        let repo = &database.repository;
        let actor = UserId::new();
        let ws = "0190a000-0000-7000-8000-000000000001";
        let folder_a = format!("{ws}/0190a000-0000-7000-8000-000000000021");
        let folder_b = format!("{ws}/0190a000-0000-7000-8000-000000000022");

        let saved = repo
            .upsert_folder_property_schema(
                &folder_a,
                &[
                    PropertySchemaEntry {
                        name: "Status".to_string(),
                        property_type: PropertyType::Enum,
                        item_type: None,
                        options: Some(vec![
                            "todo".to_string(),
                            "doing".to_string(),
                            "done".to_string(),
                        ]),
                        default_value: Some(json!({ "type": "enum", "value": "doing" })),
                    },
                    PropertySchemaEntry {
                        name: "Priority".to_string(),
                        property_type: PropertyType::Integer,
                        item_type: None,
                        options: None,
                        default_value: Some(json!({ "type": "integer", "value": 2 })),
                    },
                ],
                &[],
            )
            .await
            .unwrap();
        assert_eq!(saved.version, 1);
        assert_eq!(
            saved.entries[0].default_value,
            Some(json!({ "type": "enum", "value": "doing" }))
        );

        let index = repo
            .create_document(&json!({ "content_type": "workspace-index", "title": "planrs" }))
            .await
            .unwrap();
        let ws_block = DocumentId::new().to_string();
        let block_a = DocumentId::new().to_string();
        let block_b = DocumentId::new().to_string();
        let mut seed_index = CrdtDocument::new();
        seed_index
            .add_blocks(&[
                planrs_crdt::NewBlock {
                    block: json!({
                        "id": ws_block,
                        "type": "folder",
                        "name": "Workspace",
                        "filter": { "folder": ws }
                    }),
                    parent: None,
                    before: None,
                    label: None,
                },
                planrs_crdt::NewBlock {
                    block: json!({
                        "id": block_a,
                        "type": "folder",
                        "name": "A",
                        "filter": { "folder": folder_a }
                    }),
                    parent: Some(ws_block.clone()),
                    before: None,
                    label: None,
                },
                planrs_crdt::NewBlock {
                    block: json!({
                        "id": block_b,
                        "type": "folder",
                        "name": "B",
                        "filter": { "folder": folder_b }
                    }),
                    parent: Some(ws_block.clone()),
                    before: None,
                    label: None,
                },
            ])
            .unwrap();
        repo.append_update(index.id, actor, &seed_index.encode_state())
            .await
            .unwrap();

        let sv = seed_index.state_vector();
        seed_index
            .move_blocks(std::slice::from_ref(&block_a), Some(&block_b), None)
            .unwrap();
        let move_own_schema = repo
            .append_update(index.id, actor, &seed_index.encode_state_since(&sv))
            .await;
        assert!(matches!(
            move_own_schema,
            Err(RepositoryError::InvalidUpdate(_))
        ));

        let loaded_schemas = repo
            .get_folder_property_schemas(std::slice::from_ref(&folder_a))
            .await
            .unwrap();
        assert_eq!(loaded_schemas.len(), 1);
        assert_eq!(
            loaded_schemas[0].entries[1].default_value,
            Some(json!({ "type": "integer", "value": 2 }))
        );
    })
    .await;
}

#[tokio::test]
async fn postgres_document_search_index_supports_fuzzy_content_directory_and_backfill() {
    with_database(|database| async move {
        let repo = &database.repository;
        let actor = UserId::new();
        database.ensure_user(actor).await;
        let folder_a = "0190a000-0000-7000-8000-00000000e001";
        let folder_sub =
            "0190a000-0000-7000-8000-00000000e001/0190a000-0000-7000-8000-00000000e002";
        let folder_b = "0190a000-0000-7000-8000-00000000e003";

        let doc_a = repo
            .create_document(&json!({
                "content_type": "page",
                "folder": folder_a,
                "title": "Architecture Handbook"
            }))
            .await
            .unwrap();
        let mut crdt_a = CrdtDocument::new();
        crdt_a
            .add_block(
                &json!({
                    "id": "b1",
                    "type": "text",
                    "value": "Configure Postgres trigram index for quarterly budget projections."
                }),
                None,
                None,
            )
            .unwrap();
        repo.append_update(doc_a.id, actor, &crdt_a.encode_state())
            .await
            .unwrap();

        let doc_sub = repo
            .create_document(&json!({
                "content_type": "page",
                "folder": folder_sub,
                "title": "Subfolder Budget Notes"
            }))
            .await
            .unwrap();

        let doc_b = repo
            .create_document(&json!({
                "content_type": "page",
                "folder": folder_b,
                "title": "Quarterly Budget Review"
            }))
            .await
            .unwrap();

        let fuzzy = planrs_api::parse_document_search_query(Some("quaterly budgt"))
            .unwrap()
            .unwrap();
        let global_hits = repo
            .search_documents(&planrs::ports::repository::RepoDocumentSearchQuery {
                query: fuzzy.clone(),
                folder: None,
                include_subfolders: true,
                exclude_ids: Vec::new(),
                limit: 20,
            })
            .await
            .unwrap();
        let global_ids: Vec<DocumentId> = global_hits.iter().map(|c| c.document.id).collect();
        assert!(global_ids.contains(&doc_a.id));
        assert!(global_ids.contains(&doc_b.id));

        let dir_only = repo
            .query_documents(&RepoDocumentQuery {
                folder: Some(folder_a.to_string()),
                filter: None,
                search: Some(
                    planrs_api::parse_document_search_query(Some("trigrm"))
                        .unwrap()
                        .unwrap(),
                ),
                ordering: QueryOrdering::resolve(
                    DocumentGroupBy::None,
                    DocumentSortBy::UpdatedAt,
                    SortDirection::Desc,
                ),
                cursor: None,
                limit: 10,
            })
            .await
            .unwrap();
        assert_eq!(
            dir_only.iter().map(|d| d.id).collect::<Vec<_>>(),
            vec![doc_a.id]
        );

        let subtree_hits = repo
            .search_documents(&planrs::ports::repository::RepoDocumentSearchQuery {
                query: planrs_api::parse_document_search_query(Some("budget"))
                    .unwrap()
                    .unwrap(),
                folder: Some(folder_a.to_string()),
                include_subfolders: true,
                exclude_ids: Vec::new(),
                limit: 10,
            })
            .await
            .unwrap();
        let subtree_ids: Vec<DocumentId> = subtree_hits.iter().map(|c| c.document.id).collect();
        assert!(subtree_ids.contains(&doc_a.id));
        assert!(subtree_ids.contains(&doc_sub.id));
        assert!(!subtree_ids.contains(&doc_b.id));

        repo.flush_documents().await;
        sqlx::query("DELETE FROM document_search_chunks WHERE document_id = $1")
            .bind(doc_a.id.as_uuid())
            .execute(&database.pool)
            .await
            .unwrap();
        sqlx::query(
            "UPDATE document_search_index SET content_indexed = false WHERE document_id = $1",
        )
        .bind(doc_a.id.as_uuid())
        .execute(&database.pool)
        .await
        .unwrap();
        let backfilled = repo.backfill_document_search_index().await.unwrap();
        assert!(backfilled >= 1);
        let after_backfill = repo
            .search_documents(&planrs::ports::repository::RepoDocumentSearchQuery {
                query: planrs_api::parse_document_search_query(Some("trigram"))
                    .unwrap()
                    .unwrap(),
                folder: None,
                include_subfolders: true,
                exclude_ids: Vec::new(),
                limit: 10,
            })
            .await
            .unwrap();
        assert_eq!(after_backfill.len(), 1);
        assert_eq!(after_backfill[0].document.id, doc_a.id);

        let sv = crdt_a.state_vector();
        crdt_a
            .add_block(
                &json!({
                    "id": "b2",
                    "type": "text",
                    "value": "Incremental partial block reindexing works."
                }),
                None,
                None,
            )
            .unwrap();
        repo.append_update(doc_a.id, actor, &crdt_a.encode_state_since(&sv))
            .await
            .unwrap();
        let chunk_count: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM document_search_chunks WHERE document_id = $1",
        )
        .bind(doc_a.id.as_uuid())
        .fetch_one(&database.pool)
        .await
        .unwrap();
        assert_eq!(chunk_count, 2);
        let partial_hit = repo
            .search_documents(&planrs::ports::repository::RepoDocumentSearchQuery {
                query: planrs_api::parse_document_search_query(Some("incrementl reindex"))
                    .unwrap()
                    .unwrap(),
                folder: None,
                include_subfolders: true,
                exclude_ids: Vec::new(),
                limit: 10,
            })
            .await
            .unwrap();
        assert_eq!(partial_hit.len(), 1);
        assert_eq!(partial_hit[0].document.id, doc_a.id);
    })
    .await;
}

#[tokio::test]
async fn unfenced_append_from_stale_cached_epoch_reloads_and_preserves_direct_property_update() {
    with_database(|database| async move {
        let author = UserId::new();
        let id = database
            .seed(
                author,
                json!({ "content_type": "page", "folder": "work", "title": "Old" }),
            )
            .await;

        let peer = database.restarted().await;
        let peer_initial = peer.load_document(id).await.unwrap().unwrap();
        assert_eq!(peer_initial.snapshot_epoch, 0);

        database
            .repository
            .update_document_properties(
                id,
                &json!({ "content_type": "page", "folder": "work", "title": "New" }),
            )
            .await
            .unwrap()
            .unwrap();

        let mut client = peer_initial.into_document();
        let sv = client.state_vector();
        client
            .add_block(
                &json!({
                    "id": "blk-stale-epoch",
                    "type": "paragraph",
                    "content": [{ "type": "text", "text": "Edited from stale epoch peer" }]
                }),
                None,
                None,
            )
            .unwrap();
        let delta = client.encode_state_since(&sv);

        peer.append_update(id, author, &delta)
            .await
            .unwrap()
            .unwrap();
        peer.flush_documents().await;

        let fresh = database.restarted().await;
        let loaded = fresh.load_document(id).await.unwrap().unwrap();
        assert_eq!(loaded.snapshot_epoch, 1);
        let props = loaded.document().get_properties().unwrap();
        assert_eq!(props.get("title"), Some(&json!("New")));
        let summary = fresh.get_document_summary(id).await.unwrap().unwrap();
        assert_eq!(summary.properties.get("title"), Some(&json!("New")));
        let snap = loaded.document().snapshot().unwrap();
        assert!(
            snap.blocks
                .iter()
                .any(|block| block.get("id").and_then(|v| v.as_str()) == Some("blk-stale-epoch")),
            "unfenced append from stale epoch peer must preserve its block edit alongside direct property update"
        );
    })
    .await;
}
