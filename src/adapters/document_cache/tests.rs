use std::{
    collections::{BTreeMap, BTreeSet},
    sync::atomic::{AtomicBool, Ordering},
};

use serde_json::json;

use super::*;
use crate::crdt::{SectionType, SetSection};
use planrs_automation::plugins::{PluginAnswers, PluginCatalog};
fn no_plugins() -> Answers<'static> {
    static CATALOG: std::sync::LazyLock<PluginCatalog> =
        std::sync::LazyLock::new(PluginCatalog::default);
    static ANSWERS: std::sync::LazyLock<PluginAnswers> =
        std::sync::LazyLock::new(PluginAnswers::new);
    Answers {
        catalog: &CATALOG,
        answers: &ANSWERS,
    }
}

struct Row {
    created_at: DateTime<Utc>,
    snapshot: Vec<u8>,
    snapshot_event_id: i64,
    trashed: bool,
    updated_at: DateTime<Utc>,
    properties: Option<Map<String, Value>>,
    clients: ClientOwners,
    mentions: Vec<UserId>,
    commenters: Vec<UserId>,
    automations: Vec<(String, Option<u32>)>,
}

#[derive(Default)]
struct Tables {
    rows: HashMap<DocumentId, Row>,
    log: Vec<(DocumentId, i64, Vec<u8>)>,
    next_event: i64,
    loads: usize,
    projections: usize,
    mention_projections: usize,
    commenter_projections: usize,
    automation_projections: usize,
    batch_loads: Vec<Vec<DocumentId>>,
    write_backs: Vec<DocumentId>,
}

impl Tables {
    fn stored(&self, id: DocumentId) -> Option<RepositoryResult<StoredDocument>> {
        let row = self.rows.get(&id)?;
        let tail: Vec<(i64, Vec<u8>)> = self
            .log
            .iter()
            .filter(|(document, event, _)| *document == id && *event > row.snapshot_event_id)
            .map(|(_, event, update)| (*event, update.clone()))
            .collect();
        let updates: Vec<Vec<u8>> = tail.iter().map(|(_, update)| update.clone()).collect();
        let mut document = match CrdtDocument::restore(&row.snapshot, &updates) {
            Ok(document) => document,
            Err(error) => {
                return Some(Err(RepositoryError::corrupt("Stored document is invalid")(
                    error,
                )));
            }
        };
        document.set_page_id(&id.to_string());
        Some(Ok(StoredDocument {
            document,
            created_at: row.created_at,
            snapshot_event_id: row.snapshot_event_id,
            snapshot_epoch: 0,
            snapshot_current: tail.is_empty(),
            tail: tail.into_iter().map(|(event, _)| event).collect(),
            newest_update_at: None,
            clients: row.clients.clone(),
            is_workspace_index: false,
            skip_notifications: false,
            initial_sql_properties: None,
        }))
    }
}
#[derive(Default)]
struct FakeStore {
    tables: Mutex<Tables>,
    fail_write_backs: AtomicBool,
    panic_write_backs: AtomicBool,
    hold_batches: AtomicBool,
    batch_started: tokio::sync::Notify,
    release_batch: tokio::sync::Notify,
}

impl FakeStore {
    fn tables(&self) -> MutexGuard<'_, Tables> {
        self.tables.lock().unwrap()
    }

    fn log_len(&self) -> usize {
        self.tables().log.len()
    }

    fn projections(&self) -> usize {
        self.tables().projections
    }

    fn properties(&self, id: DocumentId) -> Option<Map<String, Value>> {
        self.tables().rows[&id].properties.clone()
    }

    fn mention_projections(&self) -> usize {
        self.tables().mention_projections
    }

    fn mentions(&self, id: DocumentId) -> Vec<UserId> {
        self.tables().rows[&id].mentions.clone()
    }

    fn commenter_projections(&self) -> usize {
        self.tables().commenter_projections
    }

    fn commenters(&self, id: DocumentId) -> Vec<UserId> {
        self.tables().rows[&id].commenters.clone()
    }
}

#[async_trait::async_trait]
impl DocumentStore for FakeStore {
    async fn load(&self, id: DocumentId) -> RepositoryResult<Option<StoredDocument>> {
        let mut tables = self.tables();
        tables.loads += 1;
        tables.stored(id).transpose()
    }

    async fn load_many(
        &self,
        ids: &[DocumentId],
    ) -> RepositoryResult<HashMap<DocumentId, RepositoryResult<StoredDocument>>> {
        if self.hold_batches.load(Ordering::Relaxed) {
            self.batch_started.notify_one();
            self.release_batch.notified().await;
        }
        let mut tables = self.tables();
        tables.batch_loads.push(ids.to_vec());
        Ok(ids
            .iter()
            .filter_map(|id| Some((*id, tables.stored(*id)?)))
            .collect())
    }

    async fn append(&self, append: Append<'_>) -> RepositoryResult<Appended> {
        let mut tables = self.tables();
        let tables = &mut *tables;
        let Some(row) = tables
            .rows
            .get_mut(&append.id)
            .filter(|row| row.created_at == append.created_at)
        else {
            return Ok(Appended::Missing);
        };
        if row.trashed {
            return Ok(Appended::Trashed);
        }
        if tables
            .log
            .iter()
            .any(|(document, event, _)| *document == append.id && *event > append.after_event_id)
        {
            return Ok(Appended::Stale);
        }
        tables.next_event += 1;
        let event_id = tables.next_event;
        tables
            .log
            .push((append.id, event_id, append.update.to_vec()));
        if let Some(properties) = append.properties {
            row.properties = Some(properties.clone());
            tables.projections += 1;
        }
        if let Some(mentions) = append.mentions {
            row.mentions = mentions.to_vec();
            tables.mention_projections += 1;
        }
        if let Some(commenters) = append.commenters {
            row.commenters = commenters.to_vec();
            tables.commenter_projections += 1;
        }
        if let Some(automations) = append.automations {
            row.automations = automations
                .iter()
                .map(|automation| (automation.id.clone(), automation.every_minutes))
                .collect();
            tables.automation_projections += 1;
        }
        row.clients.extend(append.claims.iter().copied());
        Ok(Appended::Stored {
            event_id,
            created_at: Utc::now(),
            folder_access_change: FolderAccessChange::None,
        })
    }

    async fn write_back(&self, write: WriteBack<'_>) -> RepositoryResult<WroteBack> {
        assert!(
            !self.panic_write_backs.load(Ordering::Relaxed),
            "write-back panicked"
        );
        if self.fail_write_backs.load(Ordering::Relaxed) {
            return Err(RepositoryError::storage("Failed to write back")(
                "lock timeout".to_string(),
            ));
        }
        let mut tables = self.tables();
        let tables = &mut *tables;
        tables.write_backs.push(write.id);
        let Some(row) = tables
            .rows
            .get_mut(&write.id)
            .filter(|row| row.created_at == write.created_at)
        else {
            return Ok(WroteBack::Gone);
        };
        if let Some(at) = write.newest_update_at {
            row.updated_at = row.updated_at.max(at);
        }
        if row.snapshot_event_id != write.snapshot_event_id {
            return Ok(WroteBack::Moved);
        }
        let stored = row.snapshot_event_id;
        let mut event_id = stored;
        for (_, event, update) in tables
            .log
            .iter()
            .filter(|(document, event, _)| *document == write.id && *event > stored)
        {
            if !write.tail.contains(event) {
                write.document.merge_stored_update(update).unwrap();
            }
            event_id = *event;
        }
        row.snapshot = write.document.encode_state();
        row.snapshot_event_id = event_id;
        Ok(WroteBack::Stored {
            event_id,
            state_bytes: row.snapshot.len(),
        })
    }
}

fn cache(capacity: usize) -> DocumentCache<FakeStore> {
    DocumentCache::new(FakeStore::default(), capacity)
}
fn row(created_at: DateTime<Utc>) -> Row {
    let mut page = CrdtDocument::new();
    page.define_shape("page".into(), BTreeMap::new()).unwrap();
    Row {
        created_at,
        snapshot: page.encode_state(),
        snapshot_event_id: 0,
        trashed: false,
        updated_at: created_at,
        properties: None,
        clients: ClientOwners::new(),
        mentions: Vec::new(),
        commenters: Vec::new(),
        automations: Vec::new(),
    }
}

fn create(cache: &DocumentCache<FakeStore>) -> DocumentId {
    let id = DocumentId::new();
    cache.store().tables().rows.insert(id, row(Utc::now()));
    id
}
fn purge(cache: &DocumentCache<FakeStore>, id: DocumentId) {
    let mut tables = cache.store().tables();
    tables.rows.remove(&id);
    tables.log.retain(|(document, _, _)| *document != id);
}
fn edit(state: &CrdtDocument, name: &str, value: &Value) -> Vec<u8> {
    let mut document = CrdtDocument::restore(&state.encode_state(), &[]).unwrap();
    let before = state.state_vector();
    document.set_property(name, value).unwrap();
    document.encode_state_since(&before)
}

async fn set(cache: &DocumentCache<FakeStore>, id: DocumentId, name: &str, value: Value) -> i64 {
    let loaded = cache.load(id).await.unwrap().unwrap();
    cache
        .append_update(id, UserId::new(), &edit(loaded.document(), name, &value))
        .await
        .unwrap()
        .unwrap()
        .stored()
        .expect("stored")
        .id
}

async fn property(cache: &DocumentCache<FakeStore>, id: DocumentId, name: &str) -> Option<Value> {
    cache
        .load(id)
        .await
        .unwrap()
        .unwrap()
        .document()
        .get_properties()
        .unwrap()
        .get(name)
        .cloned()
}

fn loads(cache: &DocumentCache<FakeStore>) -> usize {
    cache.store().tables().loads
}

fn write_backs(cache: &DocumentCache<FakeStore>) -> Vec<DocumentId> {
    cache.store().tables().write_backs.clone()
}
#[tokio::test]
async fn reads_and_writes_of_a_cached_document_do_not_load_it_again() {
    let cache = cache(4);
    let id = create(&cache);
    set(&cache, id, "title", json!("One")).await;
    set(&cache, id, "title", json!("Two")).await;
    assert_eq!(property(&cache, id, "title").await, Some(json!("Two")));
    assert_eq!(loads(&cache), 1);
}
fn title_of(loaded: &RepositoryResult<LoadedDocument>) -> Option<Value> {
    loaded
        .as_ref()
        .expect("the document is served")
        .document()
        .get_properties()
        .unwrap()
        .get("title")
        .cloned()
}
#[tokio::test]
async fn a_batch_reads_only_what_is_not_cached_and_in_one_store_call() {
    let cache = cache(8);
    let cached = create(&cache);
    set(&cache, cached, "title", json!("Cached")).await;
    let first = create(&cache);
    let second = create(&cache);
    let missing = DocumentId::new();
    assert_eq!(loads(&cache), 1);

    let loaded = cache
        .load_many(&[second, cached, missing, first, second])
        .await
        .unwrap();
    assert_eq!(loaded.len(), 3);
    assert!(!loaded.contains_key(&missing));
    assert_eq!(title_of(&loaded[&cached]), Some(json!("Cached")));
    assert_eq!(title_of(&loaded[&first]), None);
    assert_eq!(loads(&cache), 1, "nothing was read one at a time");
    let mut read = vec![first, second, missing];
    read.sort_unstable();
    assert_eq!(cache.store().tables().batch_loads, vec![read]);
    assert_eq!(cache.len(), 3, "the missing document takes no place");
    let again = cache.load_many(&[first, second, cached]).await.unwrap();
    assert_eq!(again.len(), 3);
    assert_eq!(cache.store().tables().batch_loads.len(), 1);
    assert_eq!(loads(&cache), 1);
}
#[tokio::test]
async fn a_document_that_does_not_decode_fails_alone_in_a_batch() {
    let cache = cache(8);
    let cached = create(&cache);
    set(&cache, cached, "title", json!("Cached")).await;
    let stored = create(&cache);
    let corrupt = create(&cache);
    let snapshot = std::mem::replace(
        &mut cache
            .store()
            .tables()
            .rows
            .get_mut(&corrupt)
            .unwrap()
            .snapshot,
        vec![0xff, 0xff, 0xff, 0xff, 0xff],
    );
    let alone = cache.load(corrupt).await.err().expect("a lone load fails");

    let loaded = cache
        .load_many(&[corrupt, stored, cached])
        .await
        .expect("the batch is read");
    assert_eq!(loaded.len(), 3);
    assert_eq!(title_of(&loaded[&cached]), Some(json!("Cached")));
    assert_eq!(title_of(&loaded[&stored]), None);
    let Err(error) = &loaded[&corrupt] else {
        panic!("the corrupt document is served");
    };
    assert!(
        matches!(error, RepositoryError::Corrupt { .. }),
        "{error:?}"
    );
    assert_eq!(error.to_string(), alone.to_string());
    assert_eq!(cache.len(), 2, "the corrupt document is not cached");
    cache
        .store()
        .tables()
        .rows
        .get_mut(&corrupt)
        .unwrap()
        .snapshot = snapshot;
    let mended = cache.load_many(&[corrupt, stored]).await.unwrap();
    assert_eq!(title_of(&mended[&corrupt]), None);
    assert_eq!(
        cache.store().tables().batch_loads.last(),
        Some(&vec![corrupt])
    );
}
#[tokio::test]
async fn a_load_and_an_update_wait_for_a_batch_that_reads_their_document() {
    let cache = cache(8);
    let ids = [create(&cache), create(&cache), create(&cache)];
    let id = ids[1];
    let update = {
        let tables = cache.store().tables();
        let state = CrdtDocument::restore(&tables.rows[&id].snapshot, &[]).unwrap();
        edit(&state, "title", &json!("Concurrent"))
    };
    cache.store().hold_batches.store(true, Ordering::Relaxed);
    let batch = tokio::spawn({
        let cache = cache.clone();
        async move { cache.load_many(&ids).await }
    });
    cache.store().batch_started.notified().await;
    let load = tokio::spawn({
        let cache = cache.clone();
        async move { cache.load(id).await }
    });
    let append = tokio::spawn({
        let cache = cache.clone();
        async move { cache.append_update(id, UserId::new(), &update).await }
    });
    for _ in 0..10 {
        tokio::task::yield_now().await;
    }
    assert!(!load.is_finished(), "the load waits for the batch");
    assert!(!append.is_finished(), "the update waits for the batch");

    cache.store().hold_batches.store(false, Ordering::Relaxed);
    cache.store().release_batch.notify_one();
    let within = Duration::from_secs(5);
    let batch = tokio::time::timeout(within, batch)
        .await
        .expect("the batch finishes")
        .unwrap()
        .unwrap();
    assert_eq!(batch.len(), 3);
    assert_eq!(title_of(&batch[&id]), None);
    tokio::time::timeout(within, load)
        .await
        .expect("the load finishes")
        .unwrap()
        .unwrap()
        .unwrap();
    let event = tokio::time::timeout(within, append)
        .await
        .expect("the update finishes")
        .unwrap()
        .unwrap()
        .unwrap()
        .stored()
        .expect("stored");

    let after = cache.load_many(&ids).await.unwrap();
    assert_eq!(after[&id].as_ref().unwrap().last_event_id, event.id);
    assert_eq!(title_of(&after[&id]), Some(json!("Concurrent")));
    assert_eq!(loads(&cache), 0);
    assert_eq!(cache.store().tables().batch_loads.len(), 1);
}
#[tokio::test]
async fn an_update_is_in_the_log_with_its_projection_before_it_returns() {
    let cache = cache(4);
    let id = create(&cache);
    let event = set(&cache, id, "title", json!("Logged")).await;
    let tables = cache.store().tables();
    assert!(
        tables
            .log
            .iter()
            .any(|(document, logged, _)| *document == id && *logged == event)
    );
    assert_eq!(
        tables.rows[&id]
            .properties
            .as_ref()
            .and_then(|properties| properties.get("title")),
        Some(&json!("Logged"))
    );
    assert_eq!(tables.rows[&id].snapshot_event_id, 0);
    assert!(tables.write_backs.is_empty());
}
#[tokio::test]
async fn a_new_cache_rebuilds_unflushed_updates_from_the_log() {
    let first = cache(4);
    let id = create(&first);
    set(&first, id, "title", json!("Unflushed")).await;
    let restarted = DocumentCache::new(
        FakeStore {
            tables: Mutex::new(std::mem::take(&mut *first.store().tables())),
            ..FakeStore::default()
        },
        4,
    );
    assert_eq!(
        property(&restarted, id, "title").await,
        Some(json!("Unflushed"))
    );
}
#[tokio::test]
async fn a_request_lets_go_of_the_least_recently_used_document() {
    let cache = cache(2);
    let first = create(&cache);
    let second = create(&cache);
    let third = create(&cache);
    property(&cache, first, "title").await;
    property(&cache, second, "title").await;
    property(&cache, first, "title").await;
    property(&cache, third, "title").await;

    assert_eq!(cache.len(), 2);
    assert!(write_backs(&cache).is_empty());
    let before = loads(&cache);
    property(&cache, first, "title").await;
    assert_eq!(loads(&cache), before, "the first stayed");
    property(&cache, second, "title").await;
    assert_eq!(loads(&cache), before + 1, "the second was let go");
}
#[tokio::test]
async fn a_changed_document_goes_once_a_flush_has_stored_it() {
    let cache = cache(2);
    let first = create(&cache);
    let second = create(&cache);
    let third = create(&cache);
    set(&cache, first, "title", json!("First")).await;
    set(&cache, second, "title", json!("Second")).await;
    property(&cache, first, "title").await;
    set(&cache, third, "title", json!("Third")).await;
    assert_eq!(cache.len(), 3, "no changed document was let go unstored");
    assert!(write_backs(&cache).is_empty());

    assert_eq!(
        cache.flush().await,
        Flushed {
            written: 3,
            failed: 0
        }
    );
    assert_eq!(cache.len(), 2);
    let before = loads(&cache);
    assert_eq!(
        property(&cache, second, "title").await,
        Some(json!("Second"))
    );
    assert_eq!(loads(&cache), before + 1, "the least recently used went");
}
#[tokio::test]
async fn a_document_in_use_is_not_evicted() {
    let cache = cache(1);
    let busy = create(&cache);
    let other = create(&cache);
    property(&cache, busy, "title").await;
    let in_use = cache.touch(busy);
    let guard = in_use.entry.lock().await;
    property(&cache, other, "title").await;
    assert_eq!(cache.len(), 2, "over capacity while the document is in use");
    drop(guard);
    cache.finish(busy, in_use);
    assert_eq!(cache.len(), 1);
    let before = loads(&cache);
    property(&cache, busy, "title").await;
    assert_eq!(loads(&cache), before, "the busy document stayed");
}
#[tokio::test]
async fn a_document_whose_write_back_fails_stays_until_a_later_flush() {
    let cache = cache(1);
    let kept = create(&cache);
    let other = create(&cache);
    set(&cache, kept, "title", json!("Kept")).await;
    cache
        .store()
        .fail_write_backs
        .store(true, Ordering::Relaxed);
    property(&cache, other, "title").await;
    assert_eq!(cache.len(), 2, "the changed document was not let go");

    assert_eq!(
        cache.flush().await,
        Flushed {
            written: 0,
            failed: 1
        }
    );
    assert_eq!(cache.len(), 1, "only the unchanged one could go");
    cache
        .store()
        .fail_write_backs
        .store(false, Ordering::Relaxed);
    assert_eq!(
        cache.flush().await,
        Flushed {
            written: 1,
            failed: 0
        }
    );
    assert!(cache.store().tables().rows[&kept].snapshot_event_id > 0);
}
#[tokio::test]
async fn a_flush_writes_back_each_changed_document_once() {
    let cache = cache(4);
    let first = create(&cache);
    let second = create(&cache);
    let unchanged = create(&cache);
    let event = set(&cache, first, "title", json!("First")).await;
    set(&cache, second, "title", json!("Second")).await;
    property(&cache, unchanged, "title").await;

    assert_eq!(
        cache.flush().await,
        Flushed {
            written: 2,
            failed: 0
        }
    );
    assert_eq!(cache.flush().await, Flushed::default());
    let tables = cache.store().tables();
    assert_eq!(tables.rows[&first].snapshot_event_id, event);
    let snapshot = CrdtDocument::restore(&tables.rows[&first].snapshot, &[]).unwrap();
    assert_eq!(
        snapshot.get_properties().unwrap().get("title"),
        Some(&json!("First"))
    );
}
#[tokio::test]
async fn a_write_back_merges_the_events_its_copy_lacks() {
    let cache = cache(4);
    let id = create(&cache);
    let loaded = cache.load(id).await.unwrap().unwrap();
    let foreign = {
        let foreign = edit(loaded.document(), "status", &json!("foreign"));
        let mut tables = cache.store().tables();
        tables.next_event += 1;
        let event = tables.next_event;
        tables.log.push((id, event, foreign));
        event
    };
    let ours = {
        let ours = edit(loaded.document(), "title", &json!("Ours"));
        let slot = cache.touch(id);
        let mut guard = slot.entry.lock().await;
        let entry = guard.as_mut().unwrap();
        entry.document.merge_stored_update(&ours).unwrap();
        let mut tables = cache.store().tables();
        tables.next_event += 1;
        let event = tables.next_event;
        tables.log.push((id, event, ours));
        entry.tail.push(event);
        entry.last_event_id = event;
        entry.dirty = true;
        event
    };
    assert!(ours > foreign);

    assert_eq!(
        cache.flush().await,
        Flushed {
            written: 1,
            failed: 0
        }
    );
    {
        let tables = cache.store().tables();
        assert_eq!(tables.rows[&id].snapshot_event_id, ours);
        let snapshot = CrdtDocument::restore(&tables.rows[&id].snapshot, &[]).unwrap();
        let properties = snapshot.get_properties().unwrap();
        assert_eq!(properties.get("status"), Some(&json!("foreign")));
        assert_eq!(properties.get("title"), Some(&json!("Ours")));
    }
    assert_eq!(property(&cache, id, "status").await, Some(json!("foreign")));
}
#[tokio::test]
async fn the_flush_task_writes_back_every_interval() {
    let cache = cache(4);
    let id = create(&cache);
    let task = cache.spawn_flush(Duration::from_millis(100), DEFAULT_IDLE_AFTER);
    set(&cache, id, "title", json!("Timed")).await;
    assert!(
        write_backs(&cache).is_empty(),
        "nothing before the interval"
    );
    let deadline = Instant::now() + Duration::from_secs(5);
    while write_backs(&cache).is_empty() {
        assert!(Instant::now() < deadline, "the flush task never ran");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(write_backs(&cache), vec![id]);
    set(&cache, id, "title", json!("Again")).await;
    while write_backs(&cache).len() < 2 {
        assert!(Instant::now() < deadline, "the flush task stopped");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    task.abort();
}
#[tokio::test]
async fn documents_idle_for_the_idle_time_are_stored_and_let_go() {
    let idle_after = Duration::from_mins(5);
    let cache = cache(8);
    let changed = create(&cache);
    let read = create(&cache);
    let recent = create(&cache);
    set(&cache, changed, "title", json!("Changed")).await;
    property(&cache, read, "title").await;
    let between = Instant::now();
    tokio::time::sleep(Duration::from_millis(2)).await;
    property(&cache, recent, "title").await;
    cache
        .maintain(idle_after, between + Duration::from_secs(299))
        .await;
    assert_eq!(cache.len(), 3);
    assert_eq!(write_backs(&cache), vec![changed]);

    cache.maintain(idle_after, between + idle_after).await;
    assert_eq!(cache.len(), 1, "only the recently used document stays");
    assert!(cache.store().tables().rows[&changed].snapshot_event_id > 0);

    let before = loads(&cache);
    assert_eq!(
        property(&cache, changed, "title").await,
        Some(json!("Changed"))
    );
    assert_eq!(property(&cache, recent, "title").await, None);
    assert_eq!(
        loads(&cache),
        before + 1,
        "only the released document is loaded again"
    );
}
#[tokio::test]
async fn an_idle_document_in_use_is_not_let_go() {
    let cache = cache(8);
    let busy = create(&cache);
    property(&cache, busy, "title").await;
    let in_use = cache.touch(busy);
    let guard = in_use.entry.lock().await;
    let later = Instant::now() + Duration::from_hours(1);
    assert_eq!(cache.release_idle(DEFAULT_IDLE_AFTER, later), 0);
    assert_eq!(cache.len(), 1);
    drop(guard);
    drop(in_use);
    assert_eq!(cache.release_idle(DEFAULT_IDLE_AFTER, later), 1);
    assert_eq!(cache.len(), 0);
}
#[tokio::test]
async fn an_idle_document_whose_write_back_fails_stays() {
    let cache = cache(8);
    let id = create(&cache);
    set(&cache, id, "title", json!("Kept")).await;
    let later = Instant::now() + Duration::from_hours(1);
    cache
        .store()
        .fail_write_backs
        .store(true, Ordering::Relaxed);
    assert_eq!(cache.release_idle(DEFAULT_IDLE_AFTER, later), 0);
    cache.maintain(DEFAULT_IDLE_AFTER, later).await;
    assert_eq!(cache.len(), 1);
    cache
        .store()
        .fail_write_backs
        .store(false, Ordering::Relaxed);
    cache.maintain(DEFAULT_IDLE_AFTER, later).await;
    assert_eq!(cache.len(), 0);
    assert!(cache.store().tables().rows[&id].snapshot_event_id > 0);
}
#[tokio::test]
async fn the_flush_task_lets_go_of_idle_documents() {
    let cache = cache(8);
    let id = create(&cache);
    set(&cache, id, "title", json!("Idle")).await;
    let task = cache.spawn_flush(Duration::from_millis(50), Duration::from_millis(100));
    let deadline = Instant::now() + Duration::from_secs(5);
    while cache.len() > 0 {
        assert!(Instant::now() < deadline, "the idle document stayed");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(write_backs(&cache), vec![id]);
    task.abort();
}
#[tokio::test]
async fn a_write_back_over_someone_elses_snapshot_drops_the_copy() {
    let cache = cache(4);
    let id = create(&cache);
    set(&cache, id, "title", json!("Ours")).await;
    let theirs = {
        let mut tables = cache.store().tables();
        let event = tables.log.last().unwrap().1;
        let row = tables.rows.get_mut(&id).unwrap();
        let mut snapshot = CrdtDocument::restore(&row.snapshot, &[]).unwrap();
        snapshot.set_property("title", &json!("Theirs")).unwrap();
        row.snapshot = snapshot.encode_state();
        row.snapshot_event_id = event;
        row.snapshot.clone()
    };
    assert_eq!(cache.flush().await, Flushed::default());
    assert_eq!(cache.len(), 0, "the copy was dropped");
    assert_eq!(cache.store().tables().rows[&id].snapshot, theirs);
    assert_eq!(property(&cache, id, "title").await, Some(json!("Theirs")));
}
#[tokio::test]
async fn the_flush_task_outlives_a_panicking_tick() {
    let cache = cache(4);
    let id = create(&cache);
    set(&cache, id, "title", json!("Kept")).await;
    cache
        .store()
        .panic_write_backs
        .store(true, Ordering::Relaxed);
    let task = cache.spawn_flush(Duration::from_millis(30), DEFAULT_IDLE_AFTER);
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert!(!task.is_finished(), "the flush task died with the tick");
    cache
        .store()
        .panic_write_backs
        .store(false, Ordering::Relaxed);
    let deadline = Instant::now() + Duration::from_secs(5);
    while write_backs(&cache).is_empty() {
        assert!(Instant::now() < deadline, "no tick ran after the panic");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    task.abort();
}
fn structural_edit(state: &CrdtDocument) -> Vec<u8> {
    use yrs::{Map as _, ReadTxn as _, Transact as _, updates::decoder::Decode as _};
    let peer = yrs::Doc::new();
    let properties = peer.get_or_insert_map(crate::crdt::PROPERTIES_ROOT);
    peer.transact_mut()
        .apply_update(yrs::Update::decode_v1(&state.encode_state()).unwrap())
        .unwrap();
    let before = peer.transact().state_vector();
    properties.insert(&mut peer.transact_mut(), "content_type", "folder");
    peer.transact().encode_state_as_update_v1(&before)
}
fn consecutive_edits(state: &CrdtDocument) -> (Vec<u8>, Vec<u8>) {
    let mut client = CrdtDocument::restore(&state.encode_state(), &[]).unwrap();
    let before = client.state_vector();
    client.set_property("title", &json!("First")).unwrap();
    let first = client.encode_state_since(&before);
    let before = client.state_vector();
    client.set_property("title", &json!("Second")).unwrap();
    (first, client.encode_state_since(&before))
}
#[tokio::test]
async fn a_refused_update_leaves_the_cached_state_as_stored() {
    let cache = cache(4);
    let id = create(&cache);
    set(&cache, id, "title", json!("Stored")).await;
    let loaded = cache.load(id).await.unwrap().unwrap();
    let error = cache
        .append_update(id, UserId::new(), &structural_edit(loaded.document()))
        .await
        .unwrap_err();
    assert!(
        matches!(error, RepositoryError::InvalidUpdate(_)),
        "{error:?}"
    );
    assert_eq!(loads(&cache), 1);
    assert_eq!(property(&cache, id, "title").await, Some(json!("Stored")));
    assert_eq!(loads(&cache), 2, "the applied copy was let go");
    assert_eq!(cache.store().tables().log.len(), 1);
}
#[tokio::test]
async fn undecodable_bytes_keep_the_cached_document() {
    let cache = cache(4);
    let id = create(&cache);
    set(&cache, id, "title", json!("Stored")).await;
    let error = cache
        .append_update(id, UserId::new(), b"not an update")
        .await
        .unwrap_err();
    assert!(
        matches!(error, RepositoryError::InvalidUpdate(_)),
        "{error:?}"
    );
    assert_eq!(property(&cache, id, "title").await, Some(json!("Stored")));
    assert_eq!(loads(&cache), 1, "the cached document was kept");
    assert_eq!(cache.store().tables().log.len(), 1);
}
#[tokio::test]
async fn an_update_missing_its_predecessors_is_refused_and_keeps_the_cache() {
    let cache = cache(4);
    let id = create(&cache);
    set(&cache, id, "status", json!("Stored")).await;
    let loaded = cache.load(id).await.unwrap().unwrap();
    let (first, second) = consecutive_edits(loaded.document());
    let writer = UserId::new();

    let error = cache.append_update(id, writer, &second).await.unwrap_err();
    assert!(
        matches!(error, RepositoryError::MissingPredecessors),
        "{error:?}"
    );
    assert_eq!(cache.store().tables().log.len(), 1);
    assert_eq!(property(&cache, id, "title").await, None);
    assert_eq!(loads(&cache), 1, "the cached document was kept");
    for update in [first, second] {
        let outcome = cache
            .append_update(id, writer, &update)
            .await
            .unwrap()
            .unwrap();
        assert!(matches!(outcome, UpdateOutcome::Stored(_)), "{outcome:?}");
    }
    assert_eq!(property(&cache, id, "title").await, Some(json!("Second")));
    assert_eq!(loads(&cache), 1);
}
#[tokio::test]
async fn a_replayed_update_is_answered_without_storing_anything() {
    let cache = cache(4);
    let id = create(&cache);
    let loaded = cache.load(id).await.unwrap().unwrap();
    let update = edit(loaded.document(), "title", &json!("Once"));
    let writer = UserId::new();
    let stored = cache
        .append_update(id, writer, &update)
        .await
        .unwrap()
        .unwrap()
        .stored()
        .expect("stored");
    assert_eq!(cache.flush().await.written, 1);

    let replayed = cache
        .append_update(id, writer, &update)
        .await
        .unwrap()
        .unwrap();
    assert!(
        matches!(replayed, UpdateOutcome::Unchanged { last_event_id } if last_event_id == stored.id),
        "{replayed:?}"
    );
    assert_eq!(replayed.event_id(), stored.id);
    assert_eq!(cache.store().tables().log.len(), 1, "nothing was appended");
    assert_eq!(
        cache.flush().await,
        Flushed::default(),
        "nothing to write back"
    );
    assert_eq!(write_backs(&cache), vec![id]);
    assert_eq!(property(&cache, id, "title").await, Some(json!("Once")));
    assert_eq!(loads(&cache), 1);
}
fn task_sections() -> BTreeMap<String, SectionType> {
    BTreeMap::from([
        ("title".to_string(), SectionType::String),
        ("done".to_string(), SectionType::Boolean),
    ])
}
fn create_task(cache: &DocumentCache<FakeStore>) -> DocumentId {
    let mut task = CrdtDocument::new();
    task.define_shape("task".into(), task_sections()).unwrap();
    let id = DocumentId::new();
    let mut row = row(Utc::now());
    row.snapshot = task.encode_state();
    cache.store().tables().rows.insert(id, row);
    id
}

fn set_section(section: &str, value: Value) -> DocumentCommand {
    DocumentCommand::SetSection(SetSection {
        section: section.into(),
        value,
    })
}

async fn section(cache: &DocumentCache<FakeStore>, id: DocumentId, name: &str) -> Option<Value> {
    cache
        .load(id)
        .await
        .unwrap()
        .unwrap()
        .document()
        .get_section(name)
        .unwrap()
}
fn inserting_clients(update: &[u8]) -> BTreeSet<u64> {
    decode_update(update)
        .unwrap()
        .insertions(true)
        .iter()
        .map(|(client, _)| client.get())
        .collect()
}
#[tokio::test]
async fn commands_on_a_cached_document_share_one_client_and_store_only_their_edit() {
    let cache = cache(4);
    let id = create_task(&cache);
    for round in 0..40 {
        set(&cache, id, "status", json!(format!("draft {round}"))).await;
    }
    let state = cache.load(id).await.unwrap().unwrap().state().len();
    let earlier = cache.store().tables().log.len();

    for title in ["one", "two", "three"] {
        let outcome = cache
            .apply_command(id, UserId::new(), &set_section("title", json!(title)))
            .await
            .unwrap()
            .unwrap();
        assert!(matches!(outcome, UpdateOutcome::Stored(_)), "{outcome:?}");
    }
    let stored: Vec<Vec<u8>> = cache.store().tables().log[earlier..]
        .iter()
        .map(|(_, _, update)| update.clone())
        .collect();
    assert_eq!(stored.len(), 3, "one log update per command");
    let clients: BTreeSet<u64> = stored
        .iter()
        .flat_map(|update| inserting_clients(update))
        .collect();
    assert_eq!(
        clients.len(),
        1,
        "one client made every command: {clients:?}"
    );
    for update in &stored {
        assert!(
            update.len() < 100 && update.len() * 10 < state,
            "an update of {} bytes next to a state of {state}",
            update.len()
        );
    }
    assert_eq!(section(&cache, id, "title").await, Some(json!("three")));
    assert_eq!(loads(&cache), 1);
}
#[tokio::test]
async fn a_refused_command_keeps_the_cached_document_and_stores_nothing() {
    let cache = cache(4);
    let id = create_task(&cache);
    cache
        .apply_command(id, UserId::new(), &set_section("title", json!("Kept")))
        .await
        .unwrap();

    let error = cache
        .apply_command(id, UserId::new(), &set_section("done", json!("yes")))
        .await
        .unwrap_err();
    assert!(
        matches!(error, RepositoryError::InvalidCommand(_)),
        "{error:?}"
    );
    assert_eq!(cache.store().tables().log.len(), 1, "nothing was appended");
    assert_eq!(section(&cache, id, "title").await, Some(json!("Kept")));
    assert_eq!(section(&cache, id, "done").await, None);
    assert_eq!(loads(&cache), 1, "the cached document was kept");
}
#[tokio::test]
async fn a_command_that_changes_nothing_stores_nothing() {
    let cache = cache(4);
    let id = create_task(&cache);
    let stored = cache
        .apply_command(id, UserId::new(), &set_section("title", json!("Once")))
        .await
        .unwrap()
        .unwrap()
        .stored()
        .expect("stored");

    let same_shape = DocumentCommand::DefineShape {
        name: "task".into(),
        sections: task_sections(),
    };
    for command in [same_shape, set_section("title", json!("Once"))] {
        let outcome = cache
            .apply_command(id, UserId::new(), &command)
            .await
            .unwrap()
            .unwrap();
        assert!(
            matches!(outcome, UpdateOutcome::Unchanged { last_event_id } if last_event_id == stored.id),
            "{command:?}: {outcome:?}"
        );
    }
    assert_eq!(cache.store().tables().log.len(), 1, "nothing was appended");
    assert_eq!(loads(&cache), 1);
}
#[tokio::test]
async fn a_load_hands_out_the_cached_state_without_reading_the_store() {
    let cache = cache(4);
    let id = create_task(&cache);
    set(&cache, id, "status", json!("draft")).await;
    cache
        .apply_command(id, UserId::new(), &set_section("title", json!("Read")))
        .await
        .unwrap();
    assert_eq!(loads(&cache), 1);

    let loaded = cache.load(id).await.unwrap().unwrap();
    let slot = cache.index().slots[&id].slot.clone();
    {
        let entry = slot.entry.lock().await;
        let cached = &entry.as_ref().expect("cached").document;
        assert_eq!(loaded.state(), cached.encode_state().as_slice());
        assert_eq!(loaded.last_event_id, entry.as_ref().unwrap().last_event_id);
        for name in ["title", "done"] {
            assert_eq!(
                loaded.document().get_section(name).unwrap(),
                cached.get_section(name).unwrap(),
                "{name}"
            );
        }
        assert_eq!(
            loaded.document().get_properties().unwrap(),
            cached.get_properties().unwrap()
        );
    }
    assert_eq!(
        loaded.document().get_section("title").unwrap(),
        Some(json!("Read"))
    );
    assert_eq!(
        loaded.document().get_properties().unwrap().get("status"),
        Some(&json!("draft"))
    );
    assert_eq!(loads(&cache), 1, "reading did not load from the store");
}
#[tokio::test]
async fn a_load_naming_what_the_reader_holds_returns_the_rest() {
    let cache = cache(4);
    let id = create_task(&cache);
    set(&cache, id, "status", json!("draft")).await;
    let whole = cache.load(id).await.unwrap().unwrap();
    let device = CrdtDocument::restore(whole.state(), &[]).unwrap();
    let held = device.state_vector();
    set(&cache, id, "status", json!("done")).await;
    let whole = cache.load(id).await.unwrap().unwrap();

    let since = |known: yrs::StateVector| {
        let cache = &cache;
        async move {
            let mut loaded = cache
                .load_many_since(&[id], &HashMap::from([(id, (known, 0))]))
                .await
                .unwrap();
            loaded.remove(&id).unwrap().unwrap()
        }
    };
    let rest = since(held.clone()).await;
    assert!(rest.is_since());
    assert!(rest.state().len() < whole.state().len());
    assert_eq!(rest.last_event_id, whole.last_event_id);
    let mut merged = CrdtDocument::restore(&device.encode_state(), &[]).unwrap();
    merged.apply_update(rest.state()).unwrap();
    assert_eq!(merged.state_vector(), whole.document().state_vector());
    assert_eq!(
        merged.get_properties().unwrap().get("status"),
        Some(&json!("done"))
    );

    let mut ahead = CrdtDocument::restore(whole.state(), &[]).unwrap();
    ahead.set_property("local", &json!("only")).unwrap();
    for known in [yrs::StateVector::default(), ahead.state_vector()] {
        let loaded = since(known).await;
        assert!(!loaded.is_since());
        assert_eq!(loaded.state().as_ptr(), whole.state().as_ptr());
    }
    assert_eq!(loads(&cache), 1);
}
fn edit_as(client: u64, state: &[u8], name: &str, value: &str) -> Vec<u8> {
    use yrs::{Map as _, ReadTxn as _, Transact as _, updates::decoder::Decode as _};
    let peer = yrs::Doc::with_client_id(client);
    let properties = peer.get_or_insert_map(crate::crdt::PROPERTIES_ROOT);
    peer.transact_mut()
        .apply_update(yrs::Update::decode_v1(state).unwrap())
        .unwrap();
    let before = peer.transact().state_vector();
    properties.insert(&mut peer.transact_mut(), name, value);
    peer.transact().encode_state_as_update_v1(&before)
}
#[tokio::test]
async fn a_crdt_client_is_the_member_who_first_wrote_under_it() {
    let cache = cache(4);
    let id = create_task(&cache);
    let (ann, bob) = (UserId::new(), UserId::new());
    let state = |loaded: &LoadedDocument| loaded.state().to_vec();
    let loaded = cache.load(id).await.unwrap().unwrap();
    let first = edit_as(41, &state(&loaded), "one", "ann");
    cache.append_update(id, ann, &first).await.unwrap().unwrap();
    let stored = cache.store().log_len();
    let loaded = cache.load(id).await.unwrap().unwrap();
    let error = cache
        .append_update(id, bob, &edit_as(41, &state(&loaded), "two", "bob"))
        .await
        .unwrap_err();
    assert!(matches!(error, RepositoryError::ForeignClient), "{error}");
    assert!(error.is_caller_error(), "a final refusal");
    assert_eq!(loads(&cache), 1, "refused before the document was touched");
    for update in [first.clone(), state(&loaded)] {
        assert!(matches!(
            cache
                .append_update(id, bob, &update)
                .await
                .unwrap()
                .unwrap(),
            UpdateOutcome::Unchanged { .. }
        ));
    }
    assert_eq!(cache.store().log_len(), stored);
    for (member, client, name) in [(bob, 42, "bob"), (ann, 41, "more")] {
        let loaded = cache.load(id).await.unwrap().unwrap();
        let update = edit_as(client, &state(&loaded), name, "ok");
        cache
            .append_update(id, member, &update)
            .await
            .unwrap()
            .unwrap();
    }
    assert!(matches!(
        cache.append_update(id, ann, &first).await.unwrap().unwrap(),
        UpdateOutcome::Unchanged { .. }
    ));
    cache
        .apply_command(id, ann, &set_section("title", json!("Read")))
        .await
        .unwrap();
    cache
        .apply_command(id, bob, &set_section("title", json!("Read on")))
        .await
        .unwrap();
    let server_client = {
        let slot = cache.index().slots[&id].slot.clone();
        let entry = slot.entry.lock().await;
        entry.as_ref().unwrap().document.client_id()
    };
    let loaded = cache.load(id).await.unwrap().unwrap();
    for member in [ann, bob] {
        let update = edit_as(server_client, &state(&loaded), "spoofed", "x");
        assert!(matches!(
            cache.append_update(id, member, &update).await,
            Err(RepositoryError::ForeignClient)
        ));
    }
    assert_eq!(
        cache.store().tables().rows[&id].clients,
        ClientOwners::from([(41, Some(ann)), (42, Some(bob)), (server_client, None)])
    );
    cache.flush().await;
    cache.discard([id]);
    let loaded = cache.load(id).await.unwrap().unwrap();
    assert!(matches!(
        cache
            .append_update(id, bob, &edit_as(41, &state(&loaded), "again", "bob"))
            .await,
        Err(RepositoryError::ForeignClient)
    ));
    cache
        .store()
        .tables()
        .rows
        .get_mut(&id)
        .unwrap()
        .clients
        .clear();
    cache.discard([id]);
    let loaded = cache.load(id).await.unwrap().unwrap();
    assert!(matches!(
        cache
            .append_update(id, ann, &edit_as(41, &state(&loaded), "sealed", "ann"))
            .await,
        Err(RepositoryError::ForeignClient)
    ));
    let update = edit_as(43, &state(&loaded), "fresh", "ann");
    cache
        .append_update(id, ann, &update)
        .await
        .unwrap()
        .unwrap();
    let server_client = {
        let slot = cache.index().slots[&id].slot.clone();
        let mut entry = slot.entry.lock().await;
        let entry = entry.as_mut().unwrap();
        let client = entry.document.client_id();
        entry.clients.insert(client, Some(bob));
        client
    };
    cache
        .apply_command(id, ann, &set_section("title", json!("Read again")))
        .await
        .unwrap()
        .unwrap();
    let slot = cache.index().slots[&id].slot.clone();
    let entry = slot.entry.lock().await;
    assert_ne!(entry.as_ref().unwrap().document.client_id(), server_client);
}
#[tokio::test]
async fn a_change_that_would_make_the_document_too_large_is_refused() {
    let cache = DocumentCache::with_state_limit(FakeStore::default(), 4, 2_000);
    let id = create_task(&cache);
    set(&cache, id, "note", json!("a".repeat(600))).await;
    set(&cache, id, "more", json!("b".repeat(600))).await;
    let stored = cache.store().log_len();
    let before = cache.load(id).await.unwrap().unwrap();
    let large = edit(before.document(), "last", &json!("c".repeat(900)));
    let error = cache
        .append_update(id, UserId::new(), &large)
        .await
        .unwrap_err();
    assert!(
        matches!(error, RepositoryError::DocumentTooLarge),
        "{error}"
    );
    assert!(error.is_caller_error(), "a final refusal");
    assert_eq!(cache.store().log_len(), stored);
    let after = cache.load(id).await.unwrap().unwrap();
    assert_eq!(
        after.document().state_vector(),
        before.document().state_vector()
    );
    assert!(
        after
            .document()
            .get_properties()
            .unwrap()
            .get("last")
            .is_none()
    );
    let error = cache
        .apply_command(
            id,
            UserId::new(),
            &set_section("title", json!("d".repeat(900))),
        )
        .await
        .unwrap_err();
    assert!(
        matches!(error, RepositoryError::DocumentTooLarge),
        "{error}"
    );
    set(&cache, id, "last", json!("small")).await;
    assert_eq!(cache.store().log_len(), stored + 1);
}
#[tokio::test]
async fn the_listing_projection_is_stored_only_when_a_property_changed() {
    let cache = cache(4);
    let id = create_task(&cache);
    set(&cache, id, "status", json!("draft")).await;
    let projected = cache.store().properties(id);
    assert_eq!(
        projected
            .as_ref()
            .and_then(|properties| properties.get("status")),
        Some(&json!("draft"))
    );
    assert_eq!(cache.store().projections(), 1);
    cache
        .apply_command(id, UserId::new(), &set_section("title", json!("Read")))
        .await
        .unwrap();
    assert_eq!(cache.store().projections(), 1);
    assert_eq!(cache.store().properties(id), projected);
    set(&cache, id, "tags", json!(["one", {"two": 2}])).await;
    assert_eq!(cache.store().projections(), 2);
    assert_eq!(
        cache.store().properties(id).unwrap().get("tags"),
        Some(&json!(["one", {"two": 2}]))
    );
}
#[tokio::test]
async fn who_a_document_tags_is_stored_only_when_the_register_changed() {
    let cache = cache(4);
    let id = create(&cache);
    let mut members = [UserId::new(), UserId::new()];
    members.sort();
    let [first, second] = members;

    let tag = |state: &CrdtDocument, tagged: &[String], untagged: &[String]| {
        let mut document = CrdtDocument::restore(&state.encode_state(), &[]).unwrap();
        let before = state.state_vector();
        for member in tagged {
            document.set_mention(member).unwrap();
        }
        for member in untagged {
            document.remove_mention(member);
        }
        document.encode_state_since(&before)
    };
    let loaded = cache.load(id).await.unwrap().unwrap();
    let update = tag(
        loaded.document(),
        &[second.to_string(), first.to_string(), "not-a-member".into()],
        &[],
    );
    cache
        .append_update(id, UserId::new(), &update)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(cache.store().mention_projections(), 1);
    assert_eq!(cache.store().mentions(id), [first, second]);
    set(&cache, id, "status", json!("draft")).await;
    assert_eq!(cache.store().mention_projections(), 1);
    let loaded = cache.load(id).await.unwrap().unwrap();
    let update = tag(loaded.document(), &[], &[first.to_string()]);
    cache
        .append_update(id, UserId::new(), &update)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(cache.store().mention_projections(), 2);
    assert_eq!(cache.store().mentions(id), [second]);
}
#[tokio::test]
async fn who_commented_on_a_document_is_stored_only_when_the_register_changed() {
    let cache = cache(4);
    let id = create(&cache);
    let mut members = [UserId::new(), UserId::new()];
    members.sort();
    let [first, second] = members;

    let set_commenters = |state: &CrdtDocument, added: &[String], removed: &[String]| {
        let mut document = CrdtDocument::restore(&state.encode_state(), &[]).unwrap();
        let before = state.state_vector();
        for member in added {
            document.set_commenter(member).unwrap();
        }
        for member in removed {
            document.remove_commenter(member);
        }
        document.encode_state_since(&before)
    };
    let loaded = cache.load(id).await.unwrap().unwrap();
    let update = set_commenters(
        loaded.document(),
        &[second.to_string(), first.to_string(), "not-a-member".into()],
        &[],
    );
    cache
        .append_update(id, UserId::new(), &update)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(cache.store().commenter_projections(), 1);
    assert_eq!(cache.store().commenters(id), [first, second]);
    set(&cache, id, "status", json!("draft")).await;
    assert_eq!(cache.store().commenter_projections(), 1);
    let loaded = cache.load(id).await.unwrap().unwrap();
    let update = set_commenters(loaded.document(), &[], &[first.to_string()]);
    cache
        .append_update(id, UserId::new(), &update)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(cache.store().commenter_projections(), 2);
    assert_eq!(cache.store().commenters(id), [second]);
}
#[tokio::test]
async fn scheduled_automations_are_stored_only_when_they_changed() {
    let cache = cache(4);
    let id = create(&cache);
    let author = UserId::new();
    let schedule = |every_minutes: u32, enabled: bool| {
        json!({
            "name": "Stamp",
            "enabled": enabled,
            "context": { "stamp": { "kind": "property", "name": "Stamp" } },
            "when": [{ "kind": "schedule", "every_minutes": every_minutes }],
            "then": [{ "kind": "set", "handle": "stamp", "value": "\"done\"" }]
        })
    };
    let save = |state: &CrdtDocument, automations: &[(&str, Value)]| {
        let mut document = CrdtDocument::restore(&state.encode_state(), &[]).unwrap();
        let before = state.state_vector();
        for (id, definition) in automations {
            document.set_automation(id, definition).unwrap();
        }
        document.encode_state_since(&before)
    };
    let on_change = json!({
        "name": "Copy",
        "context": {
            "a": { "kind": "property", "name": "A" },
            "b": { "kind": "property", "name": "B" }
        },
        "when": [{ "kind": "changed", "handle": "a" }],
        "then": [{ "kind": "set", "handle": "b", "value": "1" }]
    });
    let loaded = cache.load(id).await.unwrap().unwrap();
    let update = save(
        loaded.document(),
        &[
            ("b", schedule(60, true)),
            ("a", schedule(5, true)),
            ("off", schedule(5, false)),
            ("device", on_change),
        ],
    );
    cache.append_update(id, author, &update).await.unwrap();
    let projections = || cache.store().tables().automation_projections;
    let scheduled = || cache.store().tables().rows[&id].automations.clone();
    assert_eq!(projections(), 1);
    assert_eq!(
        scheduled(),
        [("a".to_string(), Some(5)), ("b".to_string(), Some(60))]
    );
    set(&cache, id, "status", json!("draft")).await;
    assert_eq!(projections(), 1);
    let (outcome, run) = cache
        .run_automation(id, author, "a", 1_796_299_200_000, no_plugins())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        run.unwrap().result,
        crate::crdt::AutomationResult::Ran {
            changed: vec!["Stamp".to_string()],
            made: vec![],
        }
    );
    let stored = outcome.stored().expect("the run stored its write");
    assert_eq!(stored.actor_id, author);
    assert_eq!(projections(), 1, "a run changes no automation");
    let server_client = cache.store().tables().rows[&id]
        .clients
        .iter()
        .find_map(|(client, owner)| owner.is_none().then_some(*client))
        .expect("the run claimed the server's client");
    let written: Vec<u64> = decode_update(&stored.update)
        .unwrap()
        .clients()
        .iter()
        .map(|(client, _)| *client)
        .collect();
    assert_eq!(written, [server_client]);
    let property_projections_before = cache.store().projections();
    let (outcome, run) = cache
        .run_automation(id, author, "a", 1_796_299_200_001, no_plugins())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        run.unwrap().result,
        crate::crdt::AutomationResult::Ran {
            changed: vec![],
            made: vec![],
        }
    );
    let trace_stored = outcome
        .stored()
        .expect("no-op run still stores its CRDT trace delta");
    assert_eq!(trace_stored.actor_id, author);
    assert!(trace_stored.section_changes.is_empty());
    assert_eq!(
        projections(),
        1,
        "trace-only run changes no automation projection"
    );
    assert_eq!(
        cache.store().projections(),
        property_projections_before,
        "trace-only run changes no property projection"
    );
    assert_eq!(cache.store().mention_projections(), 0);
    let summary = cache
        .load(id)
        .await
        .unwrap()
        .unwrap()
        .document()
        .automation_trace_summary("a");
    assert_eq!(summary.traces.len(), 2);
    assert!(!summary.last_run_errored);
    assert!(summary.traces.iter().all(|trace| trace.origin
        == planrs_automation::TraceOrigin::Server
        && trace.status == planrs_automation::TraceStatus::Ran));
    assert!(matches!(
        cache
            .run_automation(id, author, "device", 0, no_plugins())
            .await,
        Err(RepositoryError::InvalidCommand(_))
    ));
    assert!(
        cache
            .load(id)
            .await
            .unwrap()
            .unwrap()
            .document()
            .automation_trace_summary("device")
            .traces
            .is_empty()
    );
    let loaded = cache.load(id).await.unwrap().unwrap();
    let update = save(loaded.document(), &[("b", schedule(60, false))]);
    cache.append_update(id, author, &update).await.unwrap();
    assert_eq!(projections(), 2);
    assert_eq!(scheduled(), [("a".to_string(), Some(5))]);
}
#[tokio::test]
async fn a_scheduled_run_loads_a_document_no_one_has_open() {
    let first = cache(4);
    let id = create(&first);
    let base = first.load(id).await.unwrap().unwrap();
    let mut document = CrdtDocument::restore(&base.document().encode_state(), &[]).unwrap();
    let before = base.document().state_vector();
    document
        .set_automation(
            "stamp",
            &json!({
                "name": "Stamp",
                "context": { "stamp": { "kind": "property", "name": "Stamp" } },
                "when": [{ "kind": "schedule", "cron": "0 9 * * *", "time_zone": "UTC" }],
                "then": [{ "kind": "set", "handle": "stamp", "value": "\"ran\"" }]
            }),
        )
        .unwrap();
    let author = UserId::new();
    first
        .append_update(id, author, &document.encode_state_since(&before))
        .await
        .unwrap();
    drop(base);
    first.flush().await;
    let restarted = DocumentCache::new(
        FakeStore {
            tables: Mutex::new(std::mem::take(&mut *first.store().tables())),
            ..FakeStore::default()
        },
        4,
    );
    assert_eq!(restarted.len(), 0);
    let outcome = restarted
        .run_automation(
            id,
            author,
            "stamp",
            Utc::now().timestamp_millis(),
            no_plugins(),
        )
        .await
        .unwrap();
    assert!(outcome.is_some());
    assert_eq!(restarted.len(), 1);
    assert_eq!(
        property(&restarted, id, "Stamp").await,
        Some(json!({ "type": "string", "value": "ran" }))
    );
}
#[tokio::test]
async fn no_more_automations_are_scheduled_than_a_document_holds() {
    let cache = cache(4);
    let id = create(&cache);
    let stamp = json!({
        "name": "Stamp",
        "context": { "stamp": { "kind": "property", "name": "Stamp" } },
        "when": [{ "kind": "schedule", "every_minutes": 60 }],
        "then": [{ "kind": "set", "handle": "stamp", "value": "\"done\"" }]
    });
    let base = cache.load(id).await.unwrap().unwrap();
    let save = |ids: &[String]| {
        let mut document = CrdtDocument::restore(&base.document().encode_state(), &[]).unwrap();
        let before = base.document().state_vector();
        for automation in ids {
            document.set_automation(automation, &stamp).unwrap();
        }
        document.encode_state_since(&before)
    };
    let first: Vec<String> = (0..crate::crdt::MAX_AUTOMATIONS)
        .map(|index| format!("a{index:02}"))
        .collect();
    let more: Vec<String> = (0..6).map(|index| format!("b{index}")).collect();
    let (first_update, more_update) = (save(&first), save(&more));
    let author = UserId::new();
    cache
        .append_update(id, author, &first_update)
        .await
        .unwrap();
    cache.append_update(id, author, &more_update).await.unwrap();
    let loaded = cache.load(id).await.unwrap().unwrap();
    assert_eq!(
        loaded.document().automations().len(),
        crate::crdt::MAX_AUTOMATIONS + 6
    );
    let scheduled: Vec<String> = cache.store().tables().rows[&id]
        .automations
        .iter()
        .map(|(automation, _)| automation.clone())
        .collect();
    assert_eq!(scheduled, first);
}
#[tokio::test]
async fn reads_share_one_encoding_until_the_document_changes() {
    let cache = cache(4);
    let id = create_task(&cache);
    set(&cache, id, "status", json!("draft")).await;
    let first = cache.load(id).await.unwrap().unwrap();
    let second = cache.load(id).await.unwrap().unwrap();
    let mut batch = cache.load_many(&[id]).await.unwrap();
    let third = batch.remove(&id).unwrap().unwrap();
    assert!(std::ptr::eq(first.state(), second.state()), "one encoding");
    assert!(std::ptr::eq(first.state(), third.state()), "one encoding");
    let replay = edit(first.document(), "status", &json!("draft"));
    let _ = cache.append_update(id, UserId::new(), &replay).await;
    let same = cache.load(id).await.unwrap().unwrap();
    assert!(std::ptr::eq(first.state(), same.state()));
    set(&cache, id, "status", json!("done")).await;
    let after = cache.load(id).await.unwrap().unwrap();
    assert!(!std::ptr::eq(first.state(), after.state()));
    assert_eq!(
        after.document().get_properties().unwrap().get("status"),
        Some(&json!("done"))
    );
    assert_eq!(
        first.document().get_properties().unwrap().get("status"),
        Some(&json!("draft"))
    );
}

#[tokio::test]
async fn an_update_to_a_trashed_document_is_refused_and_not_kept() {
    let cache = cache(4);
    let id = create(&cache);
    let loaded = cache.load(id).await.unwrap().unwrap();
    cache.store().tables().rows.get_mut(&id).unwrap().trashed = true;
    let error = cache
        .append_update(
            id,
            UserId::new(),
            &edit(loaded.document(), "title", &json!("Late")),
        )
        .await
        .unwrap_err();
    assert!(
        matches!(error, RepositoryError::DocumentTrashed),
        "{error:?}"
    );
    assert_eq!(property(&cache, id, "title").await, None);
}
#[tokio::test]
async fn a_stale_copy_is_reloaded_before_the_update_is_stored() {
    let cache = cache(4);
    let id = create(&cache);
    let loaded = cache.load(id).await.unwrap().unwrap();
    {
        let foreign = edit(loaded.document(), "status", &json!("foreign"));
        let mut tables = cache.store().tables();
        tables.next_event += 1;
        let event = tables.next_event;
        tables.log.push((id, event, foreign));
    }
    set(&cache, id, "title", json!("Ours")).await;
    let properties = cache
        .load(id)
        .await
        .unwrap()
        .unwrap()
        .document()
        .get_properties()
        .unwrap();
    assert_eq!(properties.get("status"), Some(&json!("foreign")));
    assert_eq!(properties.get("title"), Some(&json!("Ours")));
}
#[tokio::test]
async fn a_purged_document_is_forgotten_and_not_written_over_its_successor() {
    let cache = cache(4);
    let id = create(&cache);
    set(&cache, id, "title", json!("Purged")).await;
    purge(&cache, id);
    cache.discard([id]);
    assert_eq!(cache.len(), 0);
    cache
        .store()
        .tables()
        .rows
        .insert(id, row(Utc::now() + chrono::Duration::seconds(1)));
    assert_eq!(cache.flush().await, Flushed::default());
    assert!(write_backs(&cache).is_empty());
    assert_eq!(property(&cache, id, "title").await, None);
}
#[tokio::test]
async fn a_copy_of_a_purged_document_cannot_reach_a_new_one() {
    let cache = cache(4);
    let id = create(&cache);
    set(&cache, id, "title", json!("Old")).await;
    purge(&cache, id);
    cache
        .store()
        .tables()
        .rows
        .insert(id, row(Utc::now() + chrono::Duration::seconds(1)));
    assert_eq!(cache.flush().await, Flushed::default());
    assert_eq!(cache.len(), 0, "the copy of the old document was dropped");
    assert_eq!(cache.store().tables().rows[&id].snapshot_event_id, 0);
    assert_eq!(property(&cache, id, "title").await, None);
}

#[tokio::test]
async fn a_missing_document_takes_no_place_in_the_cache() {
    let cache = cache(4);
    assert!(cache.load(DocumentId::new()).await.unwrap().is_none());
    assert!(
        cache
            .append_update(DocumentId::new(), UserId::new(), &[])
            .await
            .unwrap()
            .is_none()
    );
    assert_eq!(cache.len(), 0);
}
#[tokio::test]
async fn trace_only_writes_skip_projections_mentions_validation_and_deleted_automations() {
    use planrs_automation::{
        AutomationTrace, TRACE_SCHEMA_VERSION, TraceOrigin, TraceStatus, TraceStep, TraceStepKind,
        TraceStepStatus, TraceTriggerKind,
    };

    let cache = cache(4);
    let id = create(&cache);
    let author = UserId::new();
    let tagged_candidate = UserId::new();
    let definition = json!({
        "name": "Stamp",
        "context": { "stamp": { "kind": "property", "name": "Stamp" } },
        "when": [{ "kind": "schedule", "every_minutes": 15 }],
        "then": [{ "kind": "set", "handle": "stamp", "value": "\"done\"" }]
    });
    let base = cache.load(id).await.unwrap().unwrap();
    let mut doc = CrdtDocument::restore(&base.document().encode_state(), &[]).unwrap();
    let before = doc.state_vector();
    doc.set_automation("stamp", &definition).unwrap();
    cache
        .append_update(id, author, &doc.encode_state_since(&before))
        .await
        .unwrap()
        .unwrap();

    let baseline_state = cache.load(id).await.unwrap().unwrap().state().to_vec();
    let projections_before = cache.store().projections();
    let mentions_before = cache.store().mention_projections();
    let commenters_before = cache.store().commenter_projections();
    let auto_projections_before = cache.store().tables().automation_projections;
    assert_eq!(auto_projections_before, 1);

    let make_trace = |origin: TraceOrigin, started_at: i64, status: TraceStatus| AutomationTrace {
        v: TRACE_SCHEMA_VERSION,
        run_id: String::new(),
        automation_id: "stamp".to_owned(),
        origin,
        trigger_kind: TraceTriggerKind::Schedule,
        status,
        started_at,
        duration_us: 120,
        error: (status == TraceStatus::Failed).then(|| "failed".to_owned()),
        truncated: false,
        steps: vec![TraceStep {
            index: 0,
            node_id: None,
            kind: TraceStepKind::Call,
            label: "Weather.current".to_owned(),
            status: if status == TraceStatus::Failed {
                TraceStepStatus::Error
            } else {
                TraceStepStatus::Ok
            },
            branch: None,
            started_offset_us: 0,
            duration_us: 120,
            input: Some(json!({
                "member": { "$user": tagged_candidate.to_string() },
                "raw_id": tagged_candidate.to_string(),
            })),
            output: None,
            error: (status == TraceStatus::Failed).then(|| "failed".to_owned()),
        }],
    };
    let server_trace = make_trace(TraceOrigin::Server, 1_796_299_200_000, TraceStatus::Failed);
    let outcome = cache
        .record_automation_trace(id, author, "stamp", &server_trace)
        .await
        .unwrap()
        .unwrap();
    let stored = outcome.stored().expect("server failure trace stored");
    assert_eq!(stored.actor_id, author);
    assert!(stored.section_changes.is_empty());
    assert_eq!(cache.store().projections(), projections_before);
    assert_eq!(cache.store().mention_projections(), mentions_before);
    assert!(cache.store().mentions(id).is_empty());
    assert_eq!(cache.store().commenter_projections(), commenters_before);
    assert!(cache.store().commenters(id).is_empty());
    assert_eq!(
        cache.store().tables().automation_projections,
        auto_projections_before
    );
    let mut peer = CrdtDocument::restore(&baseline_state, &[]).unwrap();
    assert!(
        !peer.merge_trusted_update(&stored.update).unwrap(),
        "trace-only server delta must not mark structure_changed or trigger snapshot validation"
    );
    let client_user = UserId::new();
    let current = cache.load(id).await.unwrap().unwrap();
    let mut client_doc = CrdtDocument::restore(current.state(), &[]).unwrap();
    let client_before = client_doc.state_vector();
    let client_trace = make_trace(TraceOrigin::Client, 1_796_299_201_000, TraceStatus::Ran);
    client_doc
        .record_automation_trace("stamp", &client_trace)
        .unwrap();
    let client_delta = client_doc.encode_state_since(&client_before);
    let client_outcome = cache
        .append_update(id, client_user, &client_delta)
        .await
        .unwrap()
        .unwrap();
    let client_stored = client_outcome.stored().expect("client trace update stored");
    assert!(client_stored.section_changes.is_empty());
    assert_eq!(cache.store().projections(), projections_before);
    assert_eq!(cache.store().mention_projections(), mentions_before);
    assert!(cache.store().mentions(id).is_empty());
    assert_eq!(cache.store().commenter_projections(), commenters_before);
    assert!(cache.store().commenters(id).is_empty());
    assert_eq!(
        cache.store().tables().automation_projections,
        auto_projections_before
    );
    assert!(
        !peer.merge_trusted_update(&client_stored.update).unwrap(),
        "trace-only client delta must not mark structure_changed or trigger snapshot validation"
    );

    let loaded = cache.load(id).await.unwrap().unwrap();
    let summary = loaded.document().automation_trace_summary("stamp");
    assert_eq!(summary.traces.len(), 2);
    assert_eq!(summary.traces[0].origin, TraceOrigin::Client);
    assert_eq!(summary.traces[0].status, TraceStatus::Ran);
    assert!(!summary.last_run_errored);
    assert_eq!(summary.traces[1].origin, TraceOrigin::Server);
    assert_eq!(summary.traces[1].status, TraceStatus::Failed);
    let mut remover = CrdtDocument::restore(loaded.state(), &[]).unwrap();
    let remove_before = remover.state_vector();
    assert!(remover.remove_automation("stamp"));
    cache
        .append_update(id, author, &remover.encode_state_since(&remove_before))
        .await
        .unwrap()
        .unwrap();
    assert!(
        cache
            .load(id)
            .await
            .unwrap()
            .unwrap()
            .document()
            .automation_traces()
            .is_empty()
    );
    let orphan_outcome = cache
        .record_automation_trace(id, author, "stamp", &server_trace)
        .await
        .unwrap()
        .unwrap();
    assert!(
        matches!(orphan_outcome, UpdateOutcome::Unchanged { .. }),
        "recording a trace for a removed automation must write nothing"
    );
    assert!(
        cache
            .load(id)
            .await
            .unwrap()
            .unwrap()
            .document()
            .automation_traces()
            .is_empty()
    );
}
#[tokio::test]
async fn guarded_write_failure_trace_preserves_and_claims_server_client_id() {
    use planrs_automation::{TraceOrigin, TraceStatus, TraceStepKind, TraceStepStatus};
    use yrs::{
        ReadTxn as _, Transact as _, Xml as _, XmlElementPrelim, XmlFragment as _,
        updates::decoder::Decode as _,
    };

    let cache = cache(4);
    let id = create(&cache);
    let author = UserId::new();
    let base = cache.load(id).await.unwrap().unwrap();
    let mut setup = CrdtDocument::restore(base.state(), &[]).unwrap();
    let before = setup.state_vector();
    setup
        .add_block(&json!({ "id": "cl1", "type": "checklist" }), None, None)
        .unwrap();
    setup
        .add_block(
            &json!({
                "id": "e1",
                "type": "entry",
                "checked": false,
                "label": "",
                "indent": 0
            }),
            None,
            Some("cl1"),
        )
        .unwrap();
    setup
        .set_automation(
            "ok_run",
            &json!({
                "name": "Stamp",
                "context": { "stamp": { "kind": "property", "name": "Stamp", "type": "string" } },
                "when": [{ "kind": "schedule", "every_minutes": 60 }],
                "then": [{ "kind": "set", "handle": "stamp", "value": "\"ok\"" }]
            }),
        )
        .unwrap();
    setup
        .set_automation(
            "bad_label",
            &json!({
                "name": "Rename entry",
                "context": {
                    "note": { "kind": "property", "name": "Note", "type": "string" },
                    "task": {
                        "kind": "object",
                        "fields": {
                            "label": { "name": "label", "block": "e1", "type": "string" }
                        },
                        "source": { "kind": "entry", "label": "Task" }
                    }
                },
                "when": [{ "kind": "schedule", "every_minutes": 60 }],
                "then": [
                    { "kind": "set", "handle": "note", "value": "\"should-rollback\"" },
                    { "kind": "set", "handle": "task.label", "value": "\"New label\"" }
                ]
            }),
        )
        .unwrap();
    cache
        .append_update(id, author, &setup.encode_state_since(&before))
        .await
        .unwrap()
        .unwrap();
    let current = cache.load(id).await.unwrap().unwrap();
    let deep_label_update = {
        let peer = yrs::Doc::with_client_id(9_001);
        let labels = peer.get_or_insert_xml_fragment(crate::crdt::LABELS_ROOT);
        peer.transact_mut()
            .apply_update(yrs::Update::decode_v1(current.state()).unwrap())
            .unwrap();
        let sv = peer.transact().state_vector();
        {
            let mut txn = peer.transact_mut();
            let existing_len = labels.len(&txn);
            if existing_len > 0 {
                labels.remove_range(&mut txn, 0, existing_len);
            }
            let label_el = labels.insert(&mut txn, 0, XmlElementPrelim::empty("label"));
            label_el.insert_attribute(&mut txn, "id", "e1");
            let mut holder = label_el.insert(&mut txn, 0, XmlElementPrelim::empty("doc"));
            for _ in 0..97 {
                holder = holder.insert(&mut txn, 0, XmlElementPrelim::empty("quote"));
            }
            holder.insert(&mut txn, 0, XmlElementPrelim::empty("p"));
        }
        peer.transact().encode_state_as_update_v1(&sv)
    };
    cache
        .append_update(id, author, &deep_label_update)
        .await
        .unwrap()
        .unwrap();

    let server_clients = || -> Vec<u64> {
        cache.store().tables().rows[&id]
            .clients
            .iter()
            .filter_map(|(client, owner)| owner.is_none().then_some(*client))
            .collect()
    };
    assert!(
        server_clients().is_empty(),
        "no server client claimed before the first server automation run"
    );
    let (fail_outcome, fail_run) = cache
        .run_automation(id, author, "bad_label", 1_796_299_200_000, no_plugins())
        .await
        .unwrap()
        .unwrap();
    let fail_run = fail_run.expect("failed run reported");
    assert_eq!(
        fail_run.result,
        crate::crdt::AutomationResult::Failed {
            message: "invalid automation: an entry's label could not be written".to_owned(),
        }
    );
    let fail_stored = fail_outcome
        .stored()
        .expect("guarded write failure still stores its failed trace delta");
    let fail_written: Vec<u64> = decode_update(&fail_stored.update)
        .unwrap()
        .clients()
        .iter()
        .map(|(client, _)| *client)
        .collect();
    assert_eq!(
        fail_written.len(),
        1,
        "failed trace delta is authored by one server client: {fail_written:?}"
    );
    let server_client = fail_written[0];
    assert_eq!(
        server_clients(),
        [server_client],
        "DocumentCache must claim the actual delta author client_id after discard_failed_write"
    );
    assert_eq!(
        cache.store().tables().rows[&id].clients.get(&server_client),
        Some(&None)
    );
    let loaded = cache.load(id).await.unwrap().unwrap();
    assert!(
        !loaded
            .document()
            .get_properties()
            .unwrap()
            .contains_key("Note"),
        "guarded write failure must discard earlier property mutations"
    );
    let summary = loaded.document().automation_trace_summary("bad_label");
    assert!(summary.last_run_errored);
    assert_eq!(summary.traces.len(), 1);
    assert_eq!(summary.traces[0].origin, TraceOrigin::Server);
    assert_eq!(summary.traces[0].status, TraceStatus::Failed);
    assert!(summary.traces[0].steps.iter().any(|step| {
        step.kind == TraceStepKind::Write && step.status == TraceStepStatus::Error
    }));
    let (ok_outcome, _) = cache
        .run_automation(id, author, "ok_run", 1_796_299_201_000, no_plugins())
        .await
        .unwrap()
        .unwrap();
    let ok_stored = ok_outcome.stored().expect("subsequent run stored");
    let ok_written: Vec<u64> = decode_update(&ok_stored.update)
        .unwrap()
        .clients()
        .iter()
        .map(|(client, _)| *client)
        .collect();
    assert_eq!(ok_written, [server_client]);
    assert_eq!(server_clients(), [server_client]);
    let (second_fail_outcome, _) = cache
        .run_automation(id, author, "bad_label", 1_796_299_202_000, no_plugins())
        .await
        .unwrap()
        .unwrap();
    let second_fail_stored = second_fail_outcome
        .stored()
        .expect("second guarded write failure stores its trace delta");
    let second_fail_written: Vec<u64> = decode_update(&second_fail_stored.update)
        .unwrap()
        .clients()
        .iter()
        .map(|(client, _)| *client)
        .collect();
    assert_eq!(second_fail_written, [server_client]);
    assert_eq!(server_clients(), [server_client]);
    assert_eq!(
        cache
            .load(id)
            .await
            .unwrap()
            .unwrap()
            .document()
            .automation_trace_summary("bad_label")
            .traces
            .len(),
        2
    );
}
#[tokio::test]
async fn block_edits_project_automations_only_for_block_dependent_plugin_triggers() {
    const PLUGIN: &str = "0190a000-0000-7000-8000-00000000bb77";
    const CHK: &str = "0190a000-0000-7000-8000-00000000cc71";
    const ENTRY: &str = "0190a000-0000-7000-8000-00000000cc72";

    let catalog: PluginCatalog = serde_json::from_value(json!({
        "plugins": [{
            "id": PLUGIN,
            "name": "Healthcheck",
            "functions": [],
            "triggers": [{
                "name": "health_changed",
                "wit_name": "health-changed",
                "params": [{ "name": "target", "type": { "type": "string" } }],
                "payload": {
                    "type": "record",
                    "fields": { "healthy": { "type": "boolean" } }
                }
            }]
        }]
    }))
    .unwrap();

    let cache = cache(4);
    let id = create(&cache);
    let page = id.to_string();
    let author = UserId::new();
    let projections = || cache.store().tables().automation_projections;

    let edit_doc = |state: &CrdtDocument, f: &dyn Fn(&mut CrdtDocument)| {
        let mut doc = CrdtDocument::restore(&state.encode_state(), &[]).unwrap();
        doc.set_page_id(&page);
        let before = state.state_vector();
        f(&mut doc);
        doc.encode_state_since(&before)
    };

    let loaded = cache.load(id).await.unwrap().unwrap();
    let add_blocks = edit_doc(loaded.document(), &|doc| {
        doc.add_block(&json!({ "id": CHK, "type": "checklist" }), None, None)
            .unwrap();
        doc.add_block(&json!({ "id": ENTRY, "type": "entry" }), None, Some(CHK))
            .unwrap();
        doc.set_block_fields(ENTRY, &json!({ "label": "https://a.example.com" }))
            .unwrap();
    });
    cache
        .append_update(id, author, &add_blocks)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        projections(),
        0,
        "block edits on pages without automations must not project automations"
    );

    let loaded = cache.load(id).await.unwrap().unwrap();
    let add_literal_plugin = edit_doc(loaded.document(), &|doc| {
        doc.set_automation_with(
            "lit",
            &json!({
                "name": "Literal Monitor",
                "enabled": true,
                "context": {
                    "status": { "kind": "property", "name": "Status" }
                },
                "when": [{
                    "kind": "plugin",
                    "installation_id": PLUGIN,
                    "trigger": "health_changed",
                    "args": ["\"https://example.com\""]
                }],
                "then": [{ "kind": "set", "handle": "status", "value": "\"down\"" }]
            }),
            &catalog,
        )
        .unwrap();
    });
    cache
        .append_update(id, author, &add_literal_plugin)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(projections(), 1);

    let loaded = cache.load(id).await.unwrap().unwrap();
    let edit_block_field = edit_doc(loaded.document(), &|doc| {
        doc.set_block_fields(ENTRY, &json!({ "checked": true }))
            .unwrap();
    });
    cache
        .append_update(id, author, &edit_block_field)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        projections(),
        1,
        "block edit with only literal plugin triggers must not re-project automations"
    );

    let loaded = cache.load(id).await.unwrap().unwrap();
    let add_prop_plugin = edit_doc(loaded.document(), &|doc| {
        doc.set_automation_with(
            "prop_dep",
            &json!({
                "name": "Property Monitor",
                "enabled": true,
                "context": {
                    "url": { "kind": "property", "name": "URL" },
                    "status": { "kind": "property", "name": "Status" }
                },
                "when": [{
                    "kind": "plugin",
                    "installation_id": PLUGIN,
                    "trigger": "health_changed",
                    "args": ["url"]
                }],
                "then": [{ "kind": "set", "handle": "status", "value": "\"down\"" }]
            }),
            &catalog,
        )
        .unwrap();
    });
    cache
        .append_update(id, author, &add_prop_plugin)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(projections(), 2);

    let loaded = cache.load(id).await.unwrap().unwrap();
    let edit_block_again = edit_doc(loaded.document(), &|doc| {
        doc.set_block_fields(ENTRY, &json!({ "checked": false }))
            .unwrap();
    });
    cache
        .append_update(id, author, &edit_block_again)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        projections(),
        2,
        "block edit with only property-dependent plugin triggers must not re-project automations"
    );

    set(&cache, id, "URL", json!("https://prop.example.com")).await;
    assert_eq!(
        projections(),
        3,
        "property edit with parameterized plugin trigger must re-project automations"
    );

    let loaded = cache.load(id).await.unwrap().unwrap();
    let add_block_plugin = edit_doc(loaded.document(), &|doc| {
        doc.set_automation_with(
            "blk_dep",
            &json!({
                "name": "Block Monitor",
                "enabled": true,
                "context": {
                    "target": { "kind": "property", "name": "label", "block": ENTRY },
                    "status": { "kind": "property", "name": "Status" }
                },
                "when": [{
                    "kind": "plugin",
                    "installation_id": PLUGIN,
                    "trigger": "health_changed",
                    "args": ["target"]
                }],
                "then": [{ "kind": "set", "handle": "status", "value": "\"down\"" }]
            }),
            &catalog,
        )
        .unwrap();
    });
    cache
        .append_update(id, author, &add_block_plugin)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(projections(), 4);

    let loaded = cache.load(id).await.unwrap().unwrap();
    let edit_label = edit_doc(loaded.document(), &|doc| {
        doc.set_block_fields(ENTRY, &json!({ "label": "https://b.example.com" }))
            .unwrap();
    });
    cache
        .append_update(id, author, &edit_label)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        projections(),
        5,
        "label edit with block-dependent plugin trigger must re-project automations"
    );

    let loaded = cache.load(id).await.unwrap().unwrap();
    let edit_checked = edit_doc(loaded.document(), &|doc| {
        doc.set_block_fields(ENTRY, &json!({ "checked": true }))
            .unwrap();
    });
    cache
        .append_update(id, author, &edit_checked)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        projections(),
        6,
        "block field edit with block-dependent plugin trigger must re-project automations"
    );

    let loaded = cache.load(id).await.unwrap().unwrap();
    let remove_block_plugin = edit_doc(loaded.document(), &|doc| {
        assert!(doc.remove_automation("blk_dep"));
    });
    cache
        .append_update(id, author, &remove_block_plugin)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(projections(), 7);

    let loaded = cache.load(id).await.unwrap().unwrap();
    let edit_after_remove = edit_doc(loaded.document(), &|doc| {
        doc.set_block_fields(ENTRY, &json!({ "checked": false }))
            .unwrap();
    });
    cache
        .append_update(id, author, &edit_after_remove)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        projections(),
        7,
        "block edit after removing block-dependent plugin trigger must not re-project automations"
    );

    let loaded = cache.load(id).await.unwrap().unwrap();
    let add_rules_block_plugin = edit_doc(loaded.document(), &|doc| {
        doc.set_automation_with(
            "rules_blk_dep",
            &json!({
                "name": "Rules Block Monitor",
                "enabled": true,
                "rules": [{
                    "on": format!(
                        "<expression v=\"1\"><plugin id=\"{PLUGIN}\"/>.health_changed(<value doc=\"{page}\" block=\"{ENTRY}\" field=\"label\"/>)</expression>"
                    ),
                    "then": [{
                        "kind": "notify",
                        "title": "<expression v=\"1\">&quot;Alert&quot;</expression>"
                    }]
                }]
            }),
            &catalog,
        )
        .unwrap();
    });
    cache
        .append_update(id, author, &add_rules_block_plugin)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(projections(), 8);

    let loaded = cache.load(id).await.unwrap().unwrap();
    let edit_rules_label = edit_doc(loaded.document(), &|doc| {
        doc.set_block_fields(ENTRY, &json!({ "label": "https://c.example.com" }))
            .unwrap();
    });
    cache
        .append_update(id, author, &edit_rules_label)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        projections(),
        9,
        "rules-based block-dependent plugin trigger must re-project on block label edit"
    );
}
