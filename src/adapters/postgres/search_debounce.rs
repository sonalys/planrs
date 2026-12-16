use std::{
    collections::{HashMap, HashSet},
    sync::{
        Arc, Mutex, PoisonError,
        atomic::{AtomicU8, Ordering},
    },
    time::{Duration, Instant},
};

use sqlx::PgPool;
use uuid::Uuid;

use crate::{
    crdt::SearchTextUpdate,
    ports::repository::{DocumentId, RepositoryError, RepositoryResult},
};

const SEARCH_DEBOUNCE_WINDOW: Duration = Duration::from_secs(2);
const SEARCH_FLUSH_DELAY: Duration = Duration::from_millis(500);
const MAX_RECENT_DOCS: usize = 512;

const STATE_PENDING: u8 = 1;
const STATE_FLUSHING: u8 = 2;

#[derive(Default)]
struct SearchDebouncerInner {
    pending: HashMap<DocumentId, HashMap<String, String>>,
    recent: HashMap<DocumentId, HashMap<String, Instant>>,
    in_flight: HashSet<DocumentId>,
    flush_scheduled: bool,
}

#[derive(Default)]
pub(super) struct SearchChunkDebouncer {
    inner: Mutex<SearchDebouncerInner>,
    state: AtomicU8,
    flush_lock: tokio::sync::Mutex<()>,
}

pub(super) struct PendingChunksGuard {
    debouncer: Arc<SearchChunkDebouncer>,
    pool: PgPool,
    document_id: DocumentId,
    chunks: Option<HashMap<String, String>>,
}

impl PendingChunksGuard {
    pub(super) fn chunks(&self) -> Option<&HashMap<String, String>> {
        self.chunks.as_ref().filter(|chunks| !chunks.is_empty())
    }

    pub(super) fn disarm(&mut self) {
        self.chunks = None;
    }
}

impl Drop for PendingChunksGuard {
    fn drop(&mut self) {
        if let Some(chunks) = self.chunks.take()
            && !chunks.is_empty()
        {
            self.debouncer
                .requeue(&self.pool, HashMap::from([(self.document_id, chunks)]));
        }
    }
}

struct FlushCleanupGuard {
    debouncer: Arc<SearchChunkDebouncer>,
    pool: PgPool,
    doc_ids: Vec<DocumentId>,
    drained: Option<HashMap<DocumentId, HashMap<String, String>>>,
}

impl FlushCleanupGuard {
    fn mark_committed(&mut self) {
        self.drained = None;
    }
}

impl Drop for FlushCleanupGuard {
    fn drop(&mut self) {
        let should_spawn = {
            let mut inner = self.debouncer.lock_inner();
            for id in &self.doc_ids {
                inner.in_flight.remove(id);
            }
            if let Some(drained) = self.drained.take() {
                for (doc_id, chunks) in drained {
                    let target = inner.pending.entry(doc_id).or_default();
                    for (key, text) in chunks {
                        target.entry(key).or_insert(text);
                    }
                }
            }
            self.debouncer.sync_state_locked(&inner);
            SearchChunkDebouncer::claim_flusher_locked(&self.pool, &mut inner)
        };
        if should_spawn {
            self.debouncer.spawn_flusher(&self.pool);
        }
    }
}

impl SearchChunkDebouncer {
    fn lock_inner(&self) -> std::sync::MutexGuard<'_, SearchDebouncerInner> {
        self.inner.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn sync_state_locked(&self, inner: &SearchDebouncerInner) {
        let mut bits = 0u8;
        if !inner.pending.is_empty() {
            bits |= STATE_PENDING;
        }
        if !inner.in_flight.is_empty() {
            bits |= STATE_FLUSHING;
        }
        self.state.store(bits, Ordering::Release);
    }

    fn claim_flusher_locked(pool: &PgPool, inner: &mut SearchDebouncerInner) -> bool {
        if inner.flush_scheduled || inner.pending.is_empty() || pool.is_closed() {
            return false;
        }
        inner.flush_scheduled = true;
        true
    }

    fn spawn_flusher(self: &Arc<Self>, pool: &PgPool) {
        let Ok(handle) = tokio::runtime::Handle::try_current() else {
            self.lock_inner().flush_scheduled = false;
            return;
        };
        let debouncer = Arc::clone(self);
        let pool = pool.clone();
        handle.spawn(async move {
            loop {
                tokio::time::sleep(SEARCH_FLUSH_DELAY).await;
                if pool.is_closed() {
                    debouncer.lock_inner().flush_scheduled = false;
                    break;
                }
                if let Err(error) = debouncer.flush_all(&pool).await {
                    tracing::warn!(%error, "Failed to flush debounced document search chunks");
                }
                let keep_going = {
                    let mut inner = debouncer.lock_inner();
                    if inner.pending.is_empty() || pool.is_closed() {
                        inner.flush_scheduled = false;
                        false
                    } else {
                        true
                    }
                };
                if !keep_going {
                    break;
                }
            }
        });
    }

    pub(super) fn should_defer(
        &self,
        document_id: DocumentId,
        update: &SearchTextUpdate,
        now: Instant,
    ) -> bool {
        let SearchTextUpdate::Patch(delta) = update else {
            return false;
        };
        if !delta.deletes.is_empty() || delta.upserts.is_empty() {
            return false;
        }
        let inner = self.lock_inner();
        let Some(recent_keys) = inner.recent.get(&document_id) else {
            return false;
        };
        delta.upserts.iter().all(|(key, _)| {
            recent_keys.get(key).is_some_and(|written_at| {
                now.saturating_duration_since(*written_at) < SEARCH_DEBOUNCE_WINDOW
            })
        })
    }

    pub(super) async fn take_and_wait_guard(
        self: &Arc<Self>,
        pool: &PgPool,
        document_id: DocumentId,
    ) -> PendingChunksGuard {
        if self.state.load(Ordering::Acquire) == 0 {
            return PendingChunksGuard {
                debouncer: Arc::clone(self),
                pool: pool.clone(),
                document_id,
                chunks: None,
            };
        }
        loop {
            let needs_wait = {
                let mut inner = self.lock_inner();
                if inner.in_flight.contains(&document_id) {
                    true
                } else {
                    let removed = inner.pending.remove(&document_id);
                    self.sync_state_locked(&inner);
                    return PendingChunksGuard {
                        debouncer: Arc::clone(self),
                        pool: pool.clone(),
                        document_id,
                        chunks: removed,
                    };
                }
            };
            if needs_wait {
                let _guard = self.flush_lock.lock().await;
            }
        }
    }

    pub(super) fn record_synced_update(
        &self,
        document_id: DocumentId,
        update: &SearchTextUpdate,
        now: Instant,
    ) {
        let mut inner = self.lock_inner();
        prune_recent(&mut inner.recent, document_id, now);
        match update {
            SearchTextUpdate::Replace(chunks) => {
                let mut keys = HashMap::with_capacity(chunks.len());
                for key in chunks.keys() {
                    keys.insert(key.clone(), now);
                }
                if keys.is_empty() {
                    inner.recent.remove(&document_id);
                } else {
                    inner.recent.insert(document_id, keys);
                }
            }
            SearchTextUpdate::Patch(delta) => {
                let keys = inner.recent.entry(document_id).or_default();
                for deleted in &delta.deletes {
                    keys.remove(deleted);
                }
                for (key, _) in &delta.upserts {
                    keys.insert(key.clone(), now);
                }
                if keys.is_empty() {
                    inner.recent.remove(&document_id);
                }
            }
        }
    }

    pub(super) fn enqueue_deferred(
        self: &Arc<Self>,
        pool: &PgPool,
        document_id: DocumentId,
        upserts: &[(String, String)],
        now: Instant,
    ) {
        if upserts.is_empty() {
            return;
        }
        let spawn_flusher = {
            let mut inner = self.lock_inner();
            prune_recent(&mut inner.recent, document_id, now);
            let pending_doc = inner.pending.entry(document_id).or_default();
            for (key, text) in upserts {
                pending_doc.insert(key.clone(), text.clone());
            }
            let recent_doc = inner.recent.entry(document_id).or_default();
            for (key, _) in upserts {
                recent_doc.insert(key.clone(), now);
            }
            self.sync_state_locked(&inner);
            Self::claim_flusher_locked(pool, &mut inner)
        };
        if spawn_flusher {
            self.spawn_flusher(pool);
        }
    }

    pub(super) fn drop_documents(&self, ids: impl IntoIterator<Item = DocumentId>) {
        let mut inner = self.lock_inner();
        for id in ids {
            inner.pending.remove(&id);
            inner.recent.remove(&id);
        }
        self.sync_state_locked(&inner);
    }

    pub(super) async fn flush_chunks_in_tx(
        transaction: &mut sqlx::Transaction<'_, sqlx::Postgres>,
        document_id: DocumentId,
        chunks: &HashMap<String, String>,
    ) -> RepositoryResult<()> {
        if chunks.is_empty() {
            return Ok(());
        }
        let mut keys = Vec::with_capacity(chunks.len());
        let mut texts = Vec::with_capacity(chunks.len());
        for (key, text) in chunks {
            keys.push(key.as_str());
            texts.push(text.as_str());
        }
        sqlx::query(
            "INSERT INTO document_search_chunks (document_id, chunk_key, chunk_text) \
             SELECT $1, entry.chunk_key, entry.chunk_text \
             FROM unnest($2::text[], $3::text[]) AS entry(chunk_key, chunk_text) \
             ON CONFLICT (document_id, chunk_key) DO UPDATE SET \
                 chunk_text = EXCLUDED.chunk_text \
             WHERE document_search_chunks.chunk_text IS DISTINCT FROM EXCLUDED.chunk_text",
        )
        .bind(document_id.as_uuid())
        .bind(&keys)
        .bind(&texts)
        .execute(&mut **transaction)
        .await
        .map_err(RepositoryError::storage(
            "Failed to flush debounced document search chunks",
        ))?;
        Ok(())
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    pub(super) async fn flush_all(self: &Arc<Self>, pool: &PgPool) -> RepositoryResult<()> {
        if self.state.load(Ordering::Acquire) == 0 {
            return Ok(());
        }
        let _flush_guard = self.flush_lock.lock().await;
        let drained = {
            let mut inner = self.lock_inner();
            if inner.pending.is_empty() {
                self.sync_state_locked(&inner);
                return Ok(());
            }
            let drained = std::mem::take(&mut inner.pending);
            for &doc_id in drained.keys() {
                inner.in_flight.insert(doc_id);
            }
            self.sync_state_locked(&inner);
            drained
        };
        let doc_ids_list: Vec<DocumentId> = drained.keys().copied().collect();
        let mut cleanup = FlushCleanupGuard {
            debouncer: Arc::clone(self),
            pool: pool.clone(),
            doc_ids: doc_ids_list,
            drained: Some(drained),
        };
        let Some(pending_ref) = cleanup.drained.as_ref() else {
            return Ok(());
        };
        let total: usize = pending_ref.values().map(HashMap::len).sum();
        if total == 0 {
            cleanup.mark_committed();
            return Ok(());
        }
        let mut doc_ids: Vec<Uuid> = Vec::with_capacity(total);
        let mut keys: Vec<&str> = Vec::with_capacity(total);
        let mut texts: Vec<&str> = Vec::with_capacity(total);
        for (doc_id, chunks) in pending_ref {
            for (key, text) in chunks {
                doc_ids.push(doc_id.as_uuid());
                keys.push(key.as_str());
                texts.push(text.as_str());
            }
        }
        sqlx::query(
            "INSERT INTO document_search_chunks (document_id, chunk_key, chunk_text) \
             SELECT entry.document_id, entry.chunk_key, entry.chunk_text \
             FROM unnest($1::uuid[], $2::text[], $3::text[]) \
                  AS entry(document_id, chunk_key, chunk_text) \
             JOIN documents d ON d.id = entry.document_id \
             ON CONFLICT (document_id, chunk_key) DO UPDATE SET \
                 chunk_text = EXCLUDED.chunk_text \
             WHERE document_search_chunks.chunk_text IS DISTINCT FROM EXCLUDED.chunk_text",
        )
        .bind(&doc_ids)
        .bind(&keys)
        .bind(&texts)
        .execute(pool)
        .await
        .map_err(RepositoryError::storage(
            "Failed to flush debounced document search chunks",
        ))?;
        cleanup.mark_committed();
        Ok(())
    }

    fn requeue(
        self: &Arc<Self>,
        pool: &PgPool,
        drained: HashMap<DocumentId, HashMap<String, String>>,
    ) {
        let should_spawn = {
            let mut inner = self.lock_inner();
            for (doc_id, chunks) in drained {
                let target = inner.pending.entry(doc_id).or_default();
                for (key, text) in chunks {
                    target.entry(key).or_insert(text);
                }
            }
            self.sync_state_locked(&inner);
            Self::claim_flusher_locked(pool, &mut inner)
        };
        if should_spawn {
            self.spawn_flusher(pool);
        }
    }
}

fn prune_recent(
    recent: &mut HashMap<DocumentId, HashMap<String, Instant>>,
    keep: DocumentId,
    now: Instant,
) {
    if recent.len() < MAX_RECENT_DOCS || recent.contains_key(&keep) {
        return;
    }
    recent.retain(|id, keys| {
        if *id == keep {
            return true;
        }
        keys.retain(|_, ts| now.saturating_duration_since(*ts) < SEARCH_DEBOUNCE_WINDOW);
        !keys.is_empty()
    });
    if recent.len() >= MAX_RECENT_DOCS
        && let Some(evict) = recent.keys().find(|&&id| id != keep).copied()
    {
        recent.remove(&evict);
    }
}

#[cfg(test)]
mod tests {
    use std::{
        collections::HashMap,
        sync::{Arc, atomic::Ordering},
        time::{Duration, Instant},
    };

    use sqlx::postgres::{PgConnectOptions, PgPoolOptions};

    use super::{
        FlushCleanupGuard, SEARCH_DEBOUNCE_WINDOW, STATE_FLUSHING, STATE_PENDING,
        SearchChunkDebouncer,
    };
    use crate::{
        crdt::{SearchTextDelta, SearchTextUpdate},
        ports::repository::DocumentId,
    };

    #[test]
    fn debouncer_writes_leading_edge_and_new_keys_sync_and_defers_rapid_edits() {
        let debouncer = SearchChunkDebouncer::default();
        let doc = DocumentId::new();
        let t0 = Instant::now();

        let first = SearchTextUpdate::Patch(SearchTextDelta {
            upserts: vec![("b1".to_string(), "hello".to_string())],
            deletes: Vec::new(),
        });
        assert!(!debouncer.should_defer(doc, &first, t0));
        debouncer.record_synced_update(doc, &first, t0);

        let typing = SearchTextUpdate::Patch(SearchTextDelta {
            upserts: vec![("b1".to_string(), "hello world".to_string())],
            deletes: Vec::new(),
        });
        assert!(debouncer.should_defer(doc, &typing, t0 + Duration::from_millis(50)));

        let new_block = SearchTextUpdate::Patch(SearchTextDelta {
            upserts: vec![("b2".to_string(), "new block".to_string())],
            deletes: Vec::new(),
        });
        assert!(!debouncer.should_defer(doc, &new_block, t0 + Duration::from_millis(60)));

        let with_delete = SearchTextUpdate::Patch(SearchTextDelta {
            upserts: vec![("b1".to_string(), "x".to_string())],
            deletes: vec!["b2".to_string()],
        });
        assert!(!debouncer.should_defer(doc, &with_delete, t0 + Duration::from_millis(70)));

        assert!(!debouncer.should_defer(
            doc,
            &typing,
            t0 + SEARCH_DEBOUNCE_WINDOW + Duration::from_millis(1)
        ));
    }

    #[tokio::test]
    async fn state_mask_and_take_wait_preserve_newer_value_on_failed_flush() {
        let pool = PgPoolOptions::new()
            .max_connections(1)
            .connect_lazy_with(PgConnectOptions::new());
        pool.close().await;
        let debouncer = Arc::new(SearchChunkDebouncer::default());
        let doc = DocumentId::new();

        let flush_guard = debouncer.flush_lock.lock().await;
        let v1 = HashMap::from([(doc, HashMap::from([("b1".to_string(), "v1".to_string())]))]);
        {
            let mut inner = debouncer.lock_inner();
            inner.in_flight.insert(doc);
            inner
                .pending
                .entry(doc)
                .or_default()
                .insert("b1".to_string(), "v2".to_string());
            debouncer.sync_state_locked(&inner);
        }
        assert_eq!(
            debouncer.state.load(Ordering::Acquire),
            STATE_PENDING | STATE_FLUSHING
        );

        let cleanup = FlushCleanupGuard {
            debouncer: Arc::clone(&debouncer),
            pool: pool.clone(),
            doc_ids: vec![doc],
            drained: Some(v1),
        };

        let waiter_debouncer = Arc::clone(&debouncer);
        let waiter_pool = pool.clone();
        let waiter = tokio::spawn(async move {
            let mut guard = waiter_debouncer
                .take_and_wait_guard(&waiter_pool, doc)
                .await;
            let text = guard.chunks().and_then(|chunks| chunks.get("b1")).cloned();
            guard.disarm();
            text
        });
        tokio::task::yield_now().await;
        assert!(!waiter.is_finished());

        drop(cleanup);
        assert_eq!(debouncer.state.load(Ordering::Acquire), STATE_PENDING);
        drop(flush_guard);

        let observed = waiter.await.unwrap();
        assert_eq!(observed.as_deref(), Some("v2"));
        assert_eq!(debouncer.state.load(Ordering::Acquire), 0);
    }
}
