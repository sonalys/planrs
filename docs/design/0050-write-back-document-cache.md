# DR-0050: An LRU write-back cache of hot documents over the durable update log

Status: accepted (2026-12-02); supersedes when DR-0006 writes snapshots;
amended by DR-0056 (2026-12-03): an update that cannot be read or skips
clocks is refused without letting go of the cached document, and WebSocket
commands edit the cached document under its lock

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
  The entry is out of its slot from the moment the update is applied until the
  log holds it, so an error, a refusal, a panic, or a dropped future leaves the
  slot empty: memory never holds an update the log lacks.
- **Write-back.** An entry is dirty when its stored snapshot lacks events it
  holds or its `updated_at` is behind. It remembers the stored snapshot it was
  built on and the ids of the events after it that it holds. A write-back
  locks the row (`FOR UPDATE`, which every log insert's foreign-key
  `KEY SHARE` lock conflicts with). Then, in later statements that therefore
  see every committed event, it reads every event after the stored snapshot,
  fetching the bytes only of those the entry lacks, and merges them into the
  cached state. Merging an update twice changes nothing. It stores that state
  as the snapshot of the newest event, marks it current, and moves
  `updated_at` forward. The snapshot so holds every event up to its id, also
  one another process appended that the entry never saw. If the stored
  snapshot is not the one the entry was built on, someone else wrote it; the
  write-back only moves `updated_at` and drops the entry. Nothing is written
  to a row with another `created_at`.
- **When it runs.** Only the flush writes back: every
  `PLANRS_DOCUMENT_FLUSH_INTERVAL_SECS` (default 5, at most a day) for every
  dirty entry, each tick a task of its own so a panic is logged and the next
  tick still runs; and on shutdown, after the HTTP server stops, for up to 30
  seconds (`compose.yaml` gives the container 45 to stop). A failed write-back leaves the entry dirty and cached; the next
  flush tries again. No request waits on a write-back.
- **Eviction.** The cache holds `PLANRS_DOCUMENT_CACHE_CAPACITY` documents
  (default 256). The request that grows it past the capacity lets go of the
  least recently used entries that no other request is using and that are
  clean, after its own work and without touching storage. A dirty entry stays
  until the next flush has stored it; each flush ends by evicting down to the
  capacity. The cache can therefore exceed the capacity briefly, by the
  entries in use and those changed since the last flush.
- **Idle release.** After every flush, clean entries neither read nor updated
  for `PLANRS_DOCUMENT_IDLE_SECS` (default 300) are let go. A quiet server
  therefore holds no decoded documents, whatever the capacity.
- **Purge.** Purging trashed, unreferenced, or pending blob documents drops
  their entries without writing them back.

One server process owns the documents; the WebSocket hub and the blob store
already assume it (DR-0004, DR-0042), and running two at once is unsupported.
If two overlap anyway, as in a careless deployment, the log still keeps every
update both accept: a copy that missed the other's event is refused as stale
on its next append and reloaded, and a write-back merges the events its copy
lacks before storing a snapshot. What is not guaranteed is that the two
processes' simultaneous updates are valid together: each process checks an
update only against its own copy, so a combination could break a structural
rule and leave the document unreadable until it is repaired.

## Consequences

- **Positive** — a cached update is one statement and one commit, and the
  `documents` row is written only when its listing data changes or once per
  flush; reads of hot documents touch no storage; snapshots are written at
  most once per document per flush interval rather than every 32 updates;
  memory follows the documents in use, not the largest working set seen.
- **Negative** — `updated_at` trails the newest update by up to one flush
  interval; after a crash it catches up when the document is next loaded and
  written back. The sidebar orders pages missing from a folder's `order` by
  `updated_at` (`FR-SIDEBAR-043`, `FR-INDEX-007`), so their place follows an
  edit by up to that interval. A write-back re-reads the ids, not the bytes,
  of the events since the last one. A reader of the database that bypasses the server sees a
  snapshot that trails the log until the next flush, as `state_current = false`
  already allowed. A cached read copies the document (encode and decode). Memory
  grows with the capacity times the size of the largest hot documents.
- **Invariants** — an update is in the log before it is acknowledged
  (`NFR-RELIABILITY-001`); `state_current` is true only while no event after
  `snapshot_event_id` exists (`NFR-RELIABILITY-005`); a load never writes
  (`NFR-RELIABILITY-006`); the listing projection, author, and activity summary
  change in the same statement as the event (`NFR-RELIABILITY-012`); cached
  reads and writes do not read stored state (`NFR-RELIABILITY-007`); only the
  flush writes back, and neither eviction nor the idle release lets go of a
  dirty entry (`NFR-RELIABILITY-008`–`011`, `NFR-RELIABILITY-014`); a
  snapshot holds every event up to its id, whoever appended them
  (`NFR-RELIABILITY-005`); a purged document is neither served from
  memory nor written back, also under a reused id (`NFR-RELIABILITY-013`); the
  in-memory adapter needs no cache and keeps its own semantics.
- **Follow-up** — running more than one server process at once needs a
  document owner per process (an advisory lock would at least refuse a second
  one) and a shared hub; today live updates only reach the subscribers of the
  process that stored them.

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
  safety, `state_current` under a concurrent writer, two servers appending at
  once, retries, eviction, and the idle release.
