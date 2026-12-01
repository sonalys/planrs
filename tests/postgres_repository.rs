//! The PostgreSQL repository against a real database: the storage and
//! retention rules of DR-0006 that the in-memory fakes cannot prove
//! (row locking, compaction, purge, sessions, connection settings).
//!
//! Skipped unless `PLANRS_TEST_DATABASE_URL` points at a PostgreSQL database
//! the suite may fill. Each test migrates a schema of its own and drops it at
//! the end, so the suite can be re-run and its tests can run side by side.
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::print_stdout,
    clippy::print_stderr,
    reason = "test support code reports and fails loudly"
)]

use std::{
    collections::BTreeMap,
    future::Future,
    sync::atomic::{AtomicU32, Ordering},
    time::{Duration, Instant},
};

use chrono::Utc;
use planrs::{
    adapters::postgres::{PoolConfig, PostgresRepository},
    crdt::CrdtDocument,
    ports::repository::{
        AccessRepository, DocumentBatchEntry, DocumentBatchWriter, DocumentId, DocumentRepository,
        RepositoryError, SessionRepository, SubjectId, User, UserId, UserRepository,
    },
};
use serde_json::{Value, json};
use sqlx::{PgPool, Row, postgres::PgPoolOptions};

const DATABASE_URL_VARIABLE: &str = "PLANRS_TEST_DATABASE_URL";

struct Database {
    repository: PostgresRepository,
    /// Reads and writes the tables directly, for what the repository does
    /// not expose.
    pool: PgPool,
}

/// Runs `test` against a freshly migrated schema and drops the schema
/// afterwards, also when the test panics.
async fn with_database<Test, Running>(test: Test)
where
    Test: FnOnce(Database) -> Running,
    Running: Future<Output = ()> + Send + 'static,
{
    with_configured_database(PoolConfig::default(), test).await;
}

/// `with_database` with the repository's pool under `config`.
async fn with_configured_database<Test, Running>(config: PoolConfig, test: Test)
where
    Test: FnOnce(Database) -> Running,
    Running: Future<Output = ()> + Send + 'static,
{
    static SCHEMAS: AtomicU32 = AtomicU32::new(0);
    let Ok(url) = std::env::var(DATABASE_URL_VARIABLE) else {
        eprintln!("skipping the PostgreSQL repository test: set {DATABASE_URL_VARIABLE}");
        return;
    };
    let schema = format!(
        "planrs_repository_{}_{}_{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("system clock after epoch")
            .as_nanos(),
        SCHEMAS.fetch_add(1, Ordering::Relaxed)
    );
    let admin = PgPoolOptions::new()
        .max_connections(1)
        .connect(&url)
        .await
        .expect("connect to PostgreSQL");
    sqlx::query(sqlx::AssertSqlSafe(format!("CREATE SCHEMA {schema}")))
        .execute(&admin)
        .await
        .expect("create the test schema");

    // Every connection of the repository must resolve the tables in the test
    // schema, and the repository only takes a URL.
    let separator = if url.contains('?') { '&' } else { '?' };
    let scoped = format!("{url}{separator}options=-c%20search_path%3D{schema}");
    let repository = PostgresRepository::connect_with(&scoped, config)
        .await
        .expect("connect the repository");
    repository.migrate().await.expect("run the migrations");
    let pool = PgPoolOptions::new()
        .max_connections(3)
        .connect(&scoped)
        .await
        .expect("connect to the test schema");

    let outcome = tokio::spawn(test(Database { repository, pool })).await;
    sqlx::query(sqlx::AssertSqlSafe(format!("DROP SCHEMA {schema} CASCADE")))
        .execute(&admin)
        .await
        .expect("drop the test schema");
    if let Err(error) = outcome {
        std::panic::resume_unwind(error.into_panic());
    }
}

/// The update a client sends for a new document with these properties.
fn first_update(properties: &[(&str, Value)]) -> Vec<u8> {
    let mut document = CrdtDocument::new();
    document
        .define_shape("page".into(), BTreeMap::new())
        .unwrap();
    for (name, value) in properties {
        document.set_property(name, &value.clone()).unwrap();
    }
    document.encode_state()
}

/// The update a client sends after setting one property on a copy of `state`.
#[expect(
    clippy::needless_pass_by_value,
    reason = "call sites pass `json!` literals"
)]
fn edit_of(state: &[u8], name: &str, value: Value) -> Vec<u8> {
    let mut document = CrdtDocument::restore(state, &[]).unwrap();
    let before = document.state_vector();
    document.set_property(name, &value).unwrap();
    document.encode_state_since(&before)
}

impl Database {
    /// A stored page with one update by `author`.
    async fn seed(&self, author: UserId, properties: Value) -> DocumentId {
        let id = DocumentId::new();
        self.repository
            .create_document_with_id(id, &properties)
            .await
            .unwrap();
        self.repository
            .append_update(id, author, &first_update(&[("title", json!("Seed"))]))
            .await
            .unwrap()
            .unwrap();
        id
    }

    /// The current state of a document: its snapshot with the updates that
    /// are only in the log applied. Reads the tables directly because
    /// loading a document materializes its snapshot.
    async fn state(&self, id: DocumentId) -> Vec<u8> {
        let row = sqlx::query(
            "SELECT snapshot, snapshot_event_id, state_current FROM documents WHERE id = $1",
        )
        .bind(id.as_uuid())
        .fetch_one(&self.pool)
        .await
        .unwrap();
        let snapshot: Vec<u8> = row.get("snapshot");
        if row.get("state_current") {
            return snapshot;
        }
        let tail: Vec<Vec<u8>> = sqlx::query_scalar(
            "SELECT update_data FROM document_updates \
             WHERE document_id = $1 AND id > $2 ORDER BY id",
        )
        .bind(id.as_uuid())
        .bind(row.get::<i64, _>("snapshot_event_id"))
        .fetch_all(&self.pool)
        .await
        .unwrap();
        CrdtDocument::restore(&snapshot, &tail)
            .unwrap()
            .encode_state()
    }

    /// `(snapshot_event_id, state_current)` of a document row.
    async fn document_row(&self, id: DocumentId) -> (i64, bool) {
        let row =
            sqlx::query("SELECT snapshot_event_id, state_current FROM documents WHERE id = $1")
                .bind(id.as_uuid())
                .fetch_one(&self.pool)
                .await
                .unwrap();
        (row.get("snapshot_event_id"), row.get("state_current"))
    }

    async fn exists(&self, id: DocumentId) -> bool {
        self.repository
            .get_document_summary(id)
            .await
            .unwrap()
            .is_some()
    }

    async fn loaded_properties(&self, id: DocumentId) -> serde_json::Map<String, Value> {
        self.repository
            .load_document(id)
            .await
            .unwrap()
            .unwrap()
            .document
            .get_properties()
            .unwrap()
    }

    /// Waits until some backend is blocked on a lock `blocker` holds.
    async fn wait_until_blocked_by(&self, blocker: i32) {
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            let waiting: bool = sqlx::query_scalar(
                "SELECT EXISTS (SELECT 1 FROM pg_stat_activity \
                 WHERE $1 = ANY(pg_blocking_pids(pid)))",
            )
            .bind(blocker)
            .fetch_one(&self.pool)
            .await
            .unwrap();
            if waiting {
                return;
            }
            assert!(
                Instant::now() < deadline,
                "no statement blocked on the row lock"
            );
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }
}

// NFR-RELIABILITY-001, DR-0006: materializing a snapshot while reading must
// not mark the row current when an update committed behind the reader.
#[tokio::test]
async fn load_does_not_materialize_past_a_concurrently_committed_update() {
    with_database(|database| async move {
        let author = UserId::new();
        let id = database
            .seed(author, json!({ "content_type": "page" }))
            .await;
        let (snapshot_event_id, state_current) = database.document_row(id).await;
        assert!(!state_current, "the seed update is only in the log");
        let late = edit_of(&database.state(id).await, "status", json!("late"));

        // A writer in the position of `append_update`: it holds the row lock
        // and has appended an event it has not committed yet.
        let mut writer = database.pool.begin().await.unwrap();
        let writer_pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
            .fetch_one(&mut *writer)
            .await
            .unwrap();
        sqlx::query("SELECT id FROM documents WHERE id = $1 FOR UPDATE")
            .bind(id.as_uuid())
            .execute(&mut *writer)
            .await
            .unwrap();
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
        sqlx::query("UPDATE documents SET state_current = false, updated_at = now() WHERE id = $1")
            .bind(id.as_uuid())
            .execute(&mut *writer)
            .await
            .unwrap();

        // The reader sees the state before the writer's event and wants to
        // store it as the snapshot; that waits for the row lock.
        let reader = tokio::spawn({
            let repository = database.repository.clone();
            async move { repository.load_document(id).await }
        });
        database.wait_until_blocked_by(writer_pid).await;
        writer.commit().await.unwrap();
        let read = reader.await.unwrap().unwrap().unwrap();
        // The read began before the commit; either answer is a consistent one.
        assert!(read.last_event_id < late_event_id);

        // The row must still say the log holds something the snapshot lacks.
        assert_eq!(
            database.document_row(id).await,
            (snapshot_event_id, false),
            "the snapshot was marked current behind a committed update"
        );
        let loaded = database
            .repository
            .load_document(id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(loaded.last_event_id, late_event_id);
        assert_eq!(
            loaded.document.get_properties().unwrap().get("status"),
            Some(&json!("late")),
            "the concurrently committed update was dropped"
        );
        // With nothing racing, that load did store the snapshot.
        assert_eq!(database.document_row(id).await, (late_event_id, true));
        assert_eq!(
            database.loaded_properties(id).await.get("status"),
            Some(&json!("late"))
        );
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

        let mut client = CrdtDocument::restore(&database.state(id).await, &[]).unwrap();
        for index in 0..5 {
            client
                .set_property(&format!("p{index}"), &json!(index))
                .unwrap();
            database
                .repository
                .append_update(id, second, &client.encode_state())
                .await
                .unwrap()
                .unwrap();
        }
        // Compaction only touches events the stored snapshot contains.
        database
            .repository
            .load_document(id)
            .await
            .unwrap()
            .unwrap();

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

// FR-TRASH-001, DR-0006: the purge removes what is in the trash, never a
// live document that happens to sit under a trashed one.
#[tokio::test]
async fn purge_keeps_live_descendants_of_a_trashed_document() {
    with_database(|database| async move {
        let actor = UserId::new();
        let page = |parent: Option<DocumentId>| {
            let mut properties = json!({ "content_type": "page" });
            if let Some(parent) = parent {
                properties["parent"] = json!(parent.to_string());
            }
            properties
        };
        let create = async |parent: Option<DocumentId>| {
            database
                .repository
                .create_document(&page(parent))
                .await
                .unwrap()
                .id
        };
        let parent = create(None).await;
        let trashed_child = create(Some(parent)).await;
        let trashed_grandchild = create(Some(trashed_child)).await;
        let restored_child = create(Some(parent)).await;
        let restored_grandchild = create(Some(restored_child)).await;
        let unrelated = create(None).await;
        for id in [trashed_child, restored_child] {
            database
                .repository
                .set_relation(
                    &SubjectId::user(actor),
                    "document",
                    &id.to_string(),
                    "owner",
                )
                .await
                .unwrap();
        }

        assert!(
            database
                .repository
                .delete_document(parent, actor)
                .await
                .unwrap()
        );
        // Restored on its own: it and its subtree leave the trash.
        database
            .repository
            .restore_document(restored_child)
            .await
            .unwrap()
            .unwrap();
        // Created (or moved) under a parent that is already in the trash.
        let moved_in = create(Some(parent)).await;

        let purged = database
            .repository
            .purge_trashed_before(Utc::now() + chrono::Duration::seconds(1))
            .await
            .unwrap();
        assert_eq!(purged, 3);
        for id in [parent, trashed_child, trashed_grandchild] {
            assert!(!database.exists(id).await, "{id} survived the purge");
        }
        for id in [restored_child, restored_grandchild, moved_in, unrelated] {
            let summary = database.repository.get_document_summary(id).await.unwrap();
            assert!(
                summary.is_some_and(|summary| summary.deleted_at.is_none()),
                "live document {id} was purged"
            );
        }
        let relations = async |id: DocumentId| {
            database
                .repository
                .list_object_relations("document", &id.to_string())
                .await
                .unwrap()
                .len()
        };
        assert_eq!(relations(trashed_child).await, 0);
        assert_eq!(relations(restored_child).await, 1);
    })
    .await;
}

#[tokio::test]
async fn purge_leaves_documents_trashed_after_the_cutoff() {
    with_database(|database| async move {
        let actor = UserId::new();
        let id = database
            .seed(actor, json!({ "content_type": "page" }))
            .await;
        assert!(
            database
                .repository
                .delete_document(id, actor)
                .await
                .unwrap()
        );
        let purged = database
            .repository
            .purge_trashed_before(Utc::now() - chrono::Duration::days(30))
            .await
            .unwrap();
        assert_eq!(purged, 0);
        assert!(database.exists(id).await);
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
        ..PoolConfig::default()
    };
    with_configured_database(config, |database| async move {
        let actor = UserId::new();
        let id = database
            .seed(actor, json!({ "content_type": "page" }))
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

// Requests run under the pool's statement timeout; the hourly maintenance
// statements run under a longer one of their own.
#[tokio::test]
async fn maintenance_outlasts_the_request_statement_timeout() {
    let config = PoolConfig {
        statement_timeout: Duration::from_millis(300),
        ..PoolConfig::default()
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
        database
            .repository
            .load_document(live)
            .await
            .unwrap()
            .unwrap();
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

fn member(username: &str) -> User {
    User {
        id: UserId::new(),
        username: username.to_string(),
        password_hash: "not-a-real-hash".to_string(),
        role: "member".to_string(),
    }
}

#[tokio::test]
async fn sessions_resolve_expire_and_are_revoked() {
    with_database(|database| async move {
        let repository = &database.repository;
        repository.ensure_role("member", false).await.unwrap();
        let alice = member("alice");
        let bob = member("bob");
        repository.create_user(&alice).await.unwrap();
        repository.create_user(&bob).await.unwrap();
        for (token, user) in [
            ("alice-1", &alice),
            ("alice-2", &alice),
            ("alice-old", &alice),
            ("bob-1", &bob),
            ("bob-old", &bob),
        ] {
            repository.create_session(token, user.id).await.unwrap();
        }
        // A token hash names one session.
        assert!(repository.create_session("alice-1", bob.id).await.is_err());
        sqlx::query(
            "UPDATE sessions SET expires_at = now() - interval '1 second' \
             WHERE token_hash = ANY($1)",
        )
        .bind(vec!["alice-old", "bob-old"])
        .execute(&database.pool)
        .await
        .unwrap();
        let stored = async || -> Vec<String> {
            sqlx::query_scalar("SELECT token_hash FROM sessions ORDER BY token_hash")
                .fetch_all(&database.pool)
                .await
                .unwrap()
        };

        // A live session resolves to its account in one lookup.
        let user = repository
            .get_session_user("alice-1")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            (user.id, user.username, user.password_hash, user.role),
            (
                alice.id,
                alice.username.clone(),
                alice.password_hash.clone(),
                alice.role.clone()
            )
        );
        assert_eq!(
            repository.get_user_id("alice-1").await.unwrap(),
            Some(alice.id)
        );
        // Unknown and expired sessions resolve to nothing.
        assert!(
            repository
                .get_session_user("nobody")
                .await
                .unwrap()
                .is_none()
        );
        assert!(
            repository
                .get_session_user("alice-old")
                .await
                .unwrap()
                .is_none()
        );
        assert_eq!(repository.get_user_id("alice-old").await.unwrap(), None);

        // Revoking one session leaves the user's other sessions alone.
        assert!(repository.delete_session("alice-1").await.unwrap());
        assert!(!repository.delete_session("alice-1").await.unwrap());
        assert!(
            repository
                .get_session_user("alice-1")
                .await
                .unwrap()
                .is_none()
        );
        assert_eq!(
            repository
                .get_session_user("alice-2")
                .await
                .unwrap()
                .map(|user| user.id),
            Some(alice.id)
        );

        // Only expired sessions are purged.
        assert_eq!(repository.purge_expired_sessions().await.unwrap(), 2);
        assert_eq!(repository.purge_expired_sessions().await.unwrap(), 0);
        assert_eq!(stored().await, ["alice-2", "bob-1"]);

        // A soft-deleted account keeps its session row until it is revoked,
        // but the session no longer resolves to a user.
        assert!(repository.soft_delete_user(bob.id, alice.id).await.unwrap());
        assert!(
            repository
                .get_session_user("bob-1")
                .await
                .unwrap()
                .is_none()
        );
        assert_eq!(repository.get_user_id("bob-1").await.unwrap(), Some(bob.id));
        assert_eq!(repository.delete_user_sessions(bob.id).await.unwrap(), 1);
        assert_eq!(stored().await, ["alice-2"]);
    })
    .await;
}
