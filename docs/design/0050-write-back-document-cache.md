# DR-0050: An LRU write-back cache of hot documents over the durable update log

Status: accepted (2026-12-02); supersedes when DR-0006 writes snapshots

## Context

DR-0006 keeps each document as a stored Yrs snapshot plus an append-only
update log. Every update ran one transaction of about six round trips: lock the
row, check the log against a small decoded-document cache, insert the event,
upsert the editor's activity, and rewrite the `documents` row (its projection,
`updated_at`, and `state_current`), with a full snapshot every 32 updates. Every
read (a subscription, a resync, a section write) decoded the snapshot and its
tail from PostgreSQL, and stored the replayed state as the new snapshot.

The documents being edited are a small, hot set. Their decoded state can stay in
memory, so reads and writes of that set need no stored state. The snapshot and
the modification time can be written later, while the update itself must still
survive a crash before it is acknowledged (`NFR-RELIABILITY-001`): the client
drops its queued copy on `update_ack` and does not send it again.

## Decision

The PostgreSQL adapter keeps an LRU cache of decoded documents
(`src/adapters/document_cache.rs`). It is generic over a small store interface
(load, append, write back), so it is tested without a database.

- **Reads.** `load_document` returns a copy of the cached state and its last
  event id. A miss reads the row and its tail from one `REPEATABLE READ`
  snapshot, as before, and caches the result. It no longer writes a snapshot.
- **Writes.** `append_update` applies the update to the cached state, then runs
  one SQL statement that inserts the event, upserts the editor's activity
  summary, and updates the `documents` row only when something on it changes:
  `state_current` goes from true to false, the author is set for the first
  time, or the listing projection differs from the stored one. The statement
  inserts nothing unless the document is live, has the `created_at` the cache
  loaded (an id reused after a purge is another document), and has no event
  newer than the cached state. On a refusal the adapter reads why: missing,
  trashed, or stale. Stale drops the cached copy, reloads, and tries once more.
  Any failure after the update was applied in memory drops the cached copy, so
  memory never holds an update the log lacks.
- **Write-back.** An entry is dirty when its stored snapshot lacks events it
  holds or its `updated_at` is behind. A write-back locks the row
  (`FOR UPDATE`, which every log insert's foreign-key `KEY SHARE` lock
  conflicts with), then, in a separate statement, stores the snapshot, sets
  `state_current` only when no newer event exists, and moves `updated_at`
  forward to the newest update. It never moves `snapshot_event_id` backwards
  and writes nothing to a row with another `created_at`.
- **When it runs.** Every `PLANRS_DOCUMENT_FLUSH_INTERVAL_SECS` (default 5) for
  every dirty entry; on eviction for the entry going out; on shutdown, after
  the HTTP server stops, for every dirty entry. A failed write-back leaves the
  entry dirty and cached; the next flush tries again.
- **Eviction.** The cache holds `PLANRS_DOCUMENT_CACHE_CAPACITY` documents
  (default 256). The request that grows it past the capacity evicts the least
  recently used entries that no other request is using, after its own work. An
  entry being used is skipped, so the cache can briefly hold more.
- **Idle release.** At every flush tick, before the flush, entries neither
  read nor updated for `PLANRS_DOCUMENT_IDLE_SECS` (default 300) are written
  back and let go, the same way as an eviction. A quiet server therefore holds
  no decoded documents, whatever the capacity.
- **Purge.** Purging trashed, unreferenced, or pending blob documents drops
  their entries without writing them back.

One server process owns the documents; the WebSocket hub and the blob store
already assume it (DR-0004, DR-0042). A second writer is detected (stale) and
costs a reload; it cannot corrupt the log.

## Consequences

- **Positive** — a cached update is one statement and one commit, and the
  `documents` row is written only when its listing data changes or once per
  flush; reads of hot documents touch no storage; snapshots are written at
  most once per document per flush interval rather than every 32 updates;
  memory follows the documents in use, not the largest working set seen.
- **Negative** — `updated_at` trails the newest update by up to one flush
  interval; after a crash it catches up when the document is next loaded and
  written back. A reader of the database that bypasses the server sees a
  snapshot that trails the log until the next flush, as `state_current = false`
  already allowed. A cached read copies the document (encode and decode). Memory
  grows with the capacity times the size of the largest hot documents.
- **Invariants** — an update is in the log before it is acknowledged
  (`NFR-RELIABILITY-001`); `state_current` is true only while no event after
  `snapshot_event_id` exists (`NFR-RELIABILITY-005`); a load never writes
  (`NFR-RELIABILITY-006`); the listing projection, author, and activity summary
  change in the same statement as the event (`NFR-RELIABILITY-012`); cached
  reads and writes do not read stored state (`NFR-RELIABILITY-007`); eviction,
  the periodic flush, and shutdown write back dirty entries
  (`NFR-RELIABILITY-008`–`011`), and so does the idle release
  (`NFR-RELIABILITY-014`); a purged document is neither served from
  memory nor written back, also under a reused id (`NFR-RELIABILITY-013`); the
  in-memory adapter needs no cache and keeps its own semantics.
- **Follow-up** — a deployment with more than one server process needs a
  document owner per process before it can run.

## Alternatives considered

- **Full write-back, with no store I/O on an update** — rejected: a crash would
  lose acknowledged updates, and a client that still holds them would have
  later updates refused as depending on changes the server lacks
  (`NFR-RELIABILITY-002`) until it reloads.
- **Defer the listing projection and activity too** — rejected: listings and
  profiles would show stale titles and counts, and a crash would lose activity
  counts that the log no longer reproduces after compaction.
- **A local write-ahead file next to PostgreSQL** — rejected: a second durable
  store to keep consistent with the first.
- **`synchronous_commit = off` for appends** — rejected: a database crash would
  lose acknowledged updates.
- **A cache crate** — rejected: the LRU index is a map and an ordered map; the
  hard part, write-back and its interaction with the log, is ours either way.

## Code anchors

- `src/adapters/document_cache.rs` — LRU index, entries, eviction, flush,
  discard, and the store interface; unit tests against a fake store.
- `src/adapters/postgres.rs` — `PgDocumentStore`: the cold load, the one-statement
  append, and the write-back; purges discard entries.
- `src/main.rs` — the three settings, the periodic flush and idle release
  task, and the flush on shutdown.
- `tests/postgres_repository.rs` — the write-back against PostgreSQL: crash
  safety, `state_current` under a concurrent writer, retries, eviction, and
  the idle release.
