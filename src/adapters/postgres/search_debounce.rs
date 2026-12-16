use std::{
    collections::{HashMap, HashSet},
    sync::{
        Arc, Mutex, PoisonError,
        atomic::{AtomicBool, Ordering},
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
    has_pending: AtomicBool,
    flushing: AtomicBool,
    flush_lock: tokio::sync::Mutex<()>,
}

pub(super) struct PendingChunksGuard<'a> {
    debouncer: &'a SearchChunkDebouncer,
    document_id: DocumentId,
    chunks: Option<HashMap<String, String>>,
}

impl PendingChunksGuard<'_> {
    pub(super) fn chunks(&self) -> Option<&HashMap<String, String>> {
        self.chunks.as_ref().filter(|chunks| !chunks.is_empty())
    }

    pub(super) fn disarm(&mut self) {
        self.chunks = None;
    }
}

impl Drop for PendingChunksGuard<'_> {
    fn drop(&mut self) {
        if let Some(chunks) = self.chunks.take()
            && !chunks.is_empty()
        {
            self.debouncer
                .requeue(HashMap::from([(self.document_id, chunks)]));
        }
    }
}

struct FlushCleanupGuard<'a> {
    debouncer: &'a SearchChunkDebouncer,
    doc_ids: Vec<DocumentId>,
    drained: Option<HashMap<DocumentId, HashMap<String, String>>>,
}

impl FlushCleanupGuard<'_> {
    fn mark_committed(&mut self) {
        self.drained = None;
    }
}

impl Drop for FlushCleanupGuard<'_> {
    fn drop(&mut self) {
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
            if !inner.pending.is_empty() {
                self.debouncer.has_pending.store(true, Ordering::Release);
            }
        }
        self.debouncer.flushing.store(false, Ordering::Release);
    }
}

impl SearchChunkDebouncer {
    fn lock_inner(&self) -> std::sync::MutexGuard<'_, SearchDebouncerInner> {
        self.inner.lock().unwrap_or_else(PoisonError::into_inner)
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
        &self,
        document_id: DocumentId,
    ) -> PendingChunksGuard<'_> {
        if !self.has_pending.load(Ordering::Acquire) && !self.flushing.load(Ordering::Acquire) {
            return PendingChunksGuard {
                debouncer: self,
                document_id,
                chunks: None,
            };
        }
        let (mut chunks, needs_wait) = {
            let mut inner = self.lock_inner();
            let removed = inner.pending.remove(&document_id);
            if inner.pending.is_empty() {
                self.has_pending.store(false, Ordering::Release);
            }
            let in_flight = inner.in_flight.contains(&document_id);
            (removed, in_flight)
        };
        if needs_wait {
            let _guard = self.flush_lock.lock().await;
            let mut inner = self.lock_inner();
            if let Some(extra) = inner.pending.remove(&document_id) {
                if inner.pending.is_empty() {
                    self.has_pending.store(false, Ordering::Release);
                }
                match &mut chunks {
                    Some(existing) => existing.extend(extra),
                    None => chunks = Some(extra),
                }
            }
        }
        PendingChunksGuard {
            debouncer: self,
            document_id,
            chunks,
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
            self.has_pending.store(true, Ordering::Release);
            if inner.flush_scheduled {
                false
            } else {
                inner.flush_scheduled = true;
                true
            }
        };
        if spawn_flusher {
            let debouncer = Arc::clone(self);
            let pool = pool.clone();
            tokio::spawn(async move {
                loop {
                    tokio::time::sleep(SEARCH_FLUSH_DELAY).await;
                    if let Err(error) = debouncer.flush_all(&pool).await {
                        tracing::warn!(%error, "Failed to flush debounced document search chunks");
                    }
                    let keep_going = {
                        let mut inner = debouncer.lock_inner();
                        if inner.pending.is_empty() {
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
    }

    pub(super) fn drop_documents(&self, ids: impl IntoIterator<Item = DocumentId>) {
        let mut inner = self.lock_inner();
        for id in ids {
            inner.pending.remove(&id);
            inner.recent.remove(&id);
        }
        if inner.pending.is_empty() {
            self.has_pending.store(false, Ordering::Release);
        }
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

    pub(super) async fn flush_all(&self, pool: &PgPool) -> RepositoryResult<()> {
        if !self.has_pending.load(Ordering::Acquire) && !self.flushing.load(Ordering::Acquire) {
            return Ok(());
        }
        let _flush_guard = self.flush_lock.lock().await;
        let drained = {
            let mut inner = self.lock_inner();
            if inner.pending.is_empty() {
                self.has_pending.store(false, Ordering::Release);
                return Ok(());
            }
            let drained = std::mem::take(&mut inner.pending);
            self.has_pending.store(false, Ordering::Release);
            self.flushing.store(true, Ordering::Release);
            for &doc_id in drained.keys() {
                inner.in_flight.insert(doc_id);
            }
            drained
        };
        let doc_ids_list: Vec<DocumentId> = drained.keys().copied().collect();
        let mut cleanup = FlushCleanupGuard {
            debouncer: self,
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

    fn requeue(&self, drained: HashMap<DocumentId, HashMap<String, String>>) {
        let mut inner = self.lock_inner();
        for (doc_id, chunks) in drained {
            let target = inner.pending.entry(doc_id).or_default();
            for (key, text) in chunks {
                target.entry(key).or_insert(text);
            }
        }
        if !inner.pending.is_empty() {
            self.has_pending.store(true, Ordering::Release);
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
    use std::time::{Duration, Instant};

    use super::{SEARCH_DEBOUNCE_WINDOW, SearchChunkDebouncer};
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
}
