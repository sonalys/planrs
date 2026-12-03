# DR-0006: Snapshot plus append-only update log, with bounded retention

Status: accepted (2026-12-01); when snapshots are written is superseded by
DR-0050 (2026-12-02), which writes them back from an in-memory LRU cache of hot
documents instead of every 32 updates and on load. What a log row holds is
amended by DR-0056 (2026-12-03): only what its update added, never the
document's whole delete set.

## Context

CRDT documents receive frequent small updates. Rewriting a large Yrs snapshot on
every edit makes the hot path proportional to document size; replaying an
unbounded history makes loads slower forever. The product also needs history
for recent diagnostics, a recoverable trash, and fast property filters without
decoding CRDT bytes.

## Decision

Postgres stores each document's latest Yrs snapshot in `documents.snapshot`,
alongside `snapshot_event_id`, `state_current`, and a JSONB `properties`
projection. Every accepted update is appended to `document_updates`; the hot
path is a small insert plus a properties projection. A snapshot is
materialized every 32 updates (`SNAPSHOT_INTERVAL`), and loading replays only
updates after `snapshot_event_id`.

A load reads the row and its tail in one `REPEATABLE READ` snapshot, so a
concurrent append and compaction cannot remove tail rows between the two
reads. A load that finds a tail also stores the replayed state as the new
snapshot.
It does so in its own short transaction that takes the document's row lock
first and only then checks, in a separate statement, that no newer update
exists. An update never waits for a load, and a load that lost the race keeps
its result and stores nothing. Failing to store the snapshot (a lock or
statement timeout) is logged and does not fail the read
(`NFR-RELIABILITY-006`).

A document's author and creation time live on the `documents` row
(`author_id`, `created_at`), set with the first stored update. They are never
derived from the update log, because compaction removes its oldest rows.

An hourly maintenance job:

- purges trashed documents 30 days after `deleted_at`, with the access
  relations and those descendants that are themselves in the trash; a live
  descendant survives (`FR-TRASH-004`);
- compacts update rows older than 30 days, keeping the newest 100 events per
  document for history and diagnostics;
- deletes expired sessions.

Request statements are bounded: 30 seconds per statement, 10 seconds waiting
for a lock, 60 seconds idle inside a transaction, and 5 seconds waiting for a
pooled connection (`FR-API-007`). The maintenance statements run under their
own 15-minute limit. The pool size defaults to 10 and is set with
`PLANRS_DB_MAX_CONNECTIONS`.

Sessions are stored as hashes and expire after 30 days; one session can be
revoked by its token (`FR-AUTH-012`). Each session records the password hash
it was made with and is valid only while the account still has it, so a
password change ends every earlier session in the same write, including one
whose login was still verifying the old password (`FR-AUTH-014`).
`change_password` re-stamps the session that made the change in the same
transaction, so that session never lapses. `user_document_activity`
projects per-user recency for activity views. A unique partial index enforces
one live workspace index; another enforces one owner relation per object.

## Consequences

- **Positive** — writes stay small; loads are bounded by the snapshot plus a
  short tail; recent history survives compaction; JSONB indexes serve listings
  and filters; trash is recoverable for a defined window.
- **Negative** — the statement limits are sent as connection startup options,
  which a transaction-mode pooler in front of PostgreSQL would reject; a live
  document that survives the purge of its parent keeps a `parent` property
  that names a document that no longer exists; snapshot and JSONB projection
  can drift if a write path forgets one; two representations of properties need tests; compaction is eventual and
  a long-idle document may retain a larger tail; purge is irreversible after 30
  days.
- **Invariants** — an update is durable before acknowledgement
  (`NFR-RELIABILITY-001`); compaction never deletes rows after the snapshot
  boundary and always retains the newest 100 events per document; a trashed
  document is read-only (`FR-TRASH-001`); only one owner and one live workspace
  index exist; a snapshot is marked current only while the document's row
  lock is held and no later update exists (`NFR-RELIABILITY-005`); the author
  survives compaction (`NFR-RELIABILITY-004`).
- **Follow-up** — the repository contract has no requirement-ID spec; add
  `src/adapters/repository.spec.md` before changing retention constants or the
  projection rules.

## Alternatives considered

- **Rewrite the snapshot on every update** — rejected: write amplification
  proportional to document size.
- **Replay the full update history forever** — rejected: unbounded load time and
  storage.
- **Store only events and rebuild on demand** — rejected: every read becomes a
  full replay; no bounded snapshot for recovery.
- **Hard-delete trashed documents** — rejected: no restore window and no
  history for accidental deletion.

## Code anchors

- `migrations/202612010001_baseline.sql` — tables, indexes, constraints.
- `src/adapters/postgres.rs` — snapshot interval, update append, load/replay,
  compaction, purge.
- `src/adapters/memory.rs` — in-memory contract and repository tests.
- `src/main.rs` — hourly maintenance constants and loop.
- `tests/postgres_repository.rs` — the load/update race, authorship after
  compaction, purge of a subtree with live descendants, session expiry and
  revocation, and the connection limits, against PostgreSQL.
- `src/ports/repository.rs` — repository traits and retention operations.
