# DR-0006: Snapshot plus append-only update log, with bounded retention

Status: accepted (2026-11-28)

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

An hourly maintenance job:

- purges trashed documents 30 days after `deleted_at`, including descendants
  and access relations;
- compacts update rows older than 30 days, keeping the newest 100 events per
  document for history and diagnostics.

Sessions are stored as hashes and expire after 30 days. `user_document_activity`
projects per-user recency for activity views. A unique partial index enforces
one live workspace index; another enforces one owner relation per object.

## Consequences

- **Positive** — writes stay small; loads are bounded by the snapshot plus a
  short tail; recent history survives compaction; JSONB indexes serve listings
  and filters; trash is recoverable for a defined window.
- **Negative** — snapshot and JSONB projection can drift if a write path forgets
  one; two representations of properties need tests; compaction is eventual and
  a long-idle document may retain a larger tail; purge is irreversible after 30
  days.
- **Invariants** — an update is durable before acknowledgement
  (`NFR-RELIABILITY-001`); compaction never deletes rows after the snapshot
  boundary and always retains the newest 100 events per document; a trashed
  document is read-only (`FR-TRASH-001`); only one owner and one live workspace
  index exist.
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

- `migrations/202611260001_initial.sql` — tables, indexes, constraints.
- `src/adapters/postgres.rs` — snapshot interval, update append, load/replay,
  compaction, purge.
- `src/adapters/repository.rs` — in-memory contract and repository tests.
- `src/main.rs` — hourly maintenance constants and loop.
- `src/ports/repository.rs` — repository traits and retention operations.
