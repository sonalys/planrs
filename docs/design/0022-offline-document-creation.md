# DR-0022: Client-chosen document ids and a replayed creation queue

Status: accepted (2026-11-30)

Supersedes the "operations that require the server, such as page creation"
clause of [DR-0005](0005-offline-consistency.md) for creating and cloning
documents, and for moving documents to and from the trash. History stays
server-only.

## Context

DR-0005 kept document creation online-only because the server allocated ids
and validated placement. That made everything built from documents unusable
without a connection: a checklist entry, a pasted checklist, and a table row
are each a document, so adding any of them failed offline even though editing
the ones already there worked.

## Decision

The client chooses the id of every document it creates or clones: a UUIDv7,
the same kind the server allocates. `createDocument` and `cloneDocument` take
that id. The server uses it and treats a repeat as the same request: when the
id already names a document the caller owns (create) or can read (clone), that
document is returned; when it names anyone else's, the request is refused.

Offline, or when a request finds the network gone, the client makes the
document locally instead: an empty CRDT state for a creation, the cached state
of the source for a clone, a summary in the cached document list, and one
entry in a first-in, first-out creation queue (`documentMutations`). A
document whose parent or clone source is itself still queued joins the queue
behind it, even when the network is back.

A queued document is local-only until its creation has been replayed. Its
sockets read and write the local copy and never subscribe on the server, which
would answer "not found" and close them; its content updates stay pending.

On reconnect the queue is replayed in order before queued property patches
and content updates. After a creation is accepted its sockets subscribe for
real and its pending updates are sent, whether or not it is on screen. A
creation the server refuses is removed with its local copy and reported; a
network failure keeps the rest of the queue.

A clone made offline is replayed as a server clone, not as a creation followed
by a state write, so DR-0016 holds: authorship and direct grants come from the
source.

### Batch operation (added 2026-11-30)

Some things the user does are several documents at once: a pasted checklist
is a list document, one cloned document per entry, and the list's content; a
duplicated page brings the documents inside it; a session spent offline
leaves a queue of creations. Sent one request at a time, a failure in the
middle leaves a list without its entries or entries without their list.

`applyDocumentBatch` takes an ordered list of operations, each a creation or
a clone under a client-chosen id, optionally with one content update for the
new document. A later operation may name an earlier one as its parent or as
its clone source. Each operation has the effect of `createDocument` or
`cloneDocument` followed by that update sent by the caller, so DR-0016 holds
inside a batch too.

The batch is all or nothing. The whole batch is authorized before anything
is written: an earlier operation counts as a writable parent when it is a
creation, or a clone of a source the caller can write, because a clone
carries its source's grants. A clone may also be placed under an earlier
clone the caller cannot write (see "Deep copies of read-only documents"
below). The writes then go through one unit of work,
`DocumentBatchWriter`, which stores document rows, update events, activity
summaries, and access relations together; in PostgreSQL that is a single
transaction. Relation snapshots and audit lines are published only after it
commits, once per subject.

Because a batch is stored whole, its first id says whether it was applied:
when that document exists the request is a replay, and the stored documents
are returned if the caller owns the created ones and can read the cloned
ones. A batch is limited to 500 operations.

What each operation stores is computed once, by `plan_batch_document`, and
the adapters only persist the result, so the in-memory and PostgreSQL
writers cannot drift apart on clone or projection rules.

### Trash while offline

Moving a cached page to the trash, or restoring one, changes the cached
summary at once and queues a trash change. The trash list read online is
cached, so pages already in the trash can be listed and restored offline. A
change and its opposite that were both made offline cancel out. Trash changes
are replayed after creations, so a page made and trashed offline exists
before it is trashed; one the server does not apply is dropped and, unless the
page is simply gone, reported.

### Deep copies of read-only documents (added 2026-11-30)

Duplicating a page is one batch: the first operation clones the page, and
later ones clone the documents that exist only as parts of it, each placed
under an earlier copy, with an update on the page and on each list that
points the copy at the copied parts. The rule above refused that batch for a
page the caller can read but not write, because the copy of such a page is
not a writable parent, so a read-only page could only be copied without its
parts, still referring to the original's.

A `parent` naming an earlier operation is therefore accepted when that
operation is a creation, or a clone of a source the caller can write, or a
clone of any readable source provided the operation being placed is a clone
too (`FR-SYNC-030`). In the last case the caller gains nothing: each copy
mirrors the direct grants of its own source (DR-0016), the caller owns
neither, and both contents were already readable to them. A creation under a
copy the caller cannot write stays refused (`FR-SYNC-031`): the new document
would be the caller's own, inside a page they cannot write. Where the first
operation goes is decided as before: the caller needs create access to the
folder, write access to an existing parent, or workspace management for the
root.

An operation's update is applied whether or not the caller can write the
copy (`FR-SYNC-032`); without it the copy would keep referring to the
original's parts. What this allows is that someone who may create documents
in a folder can place there a document that someone else owns and whose
content they changed. That is accepted: placing it took create access, the
update is stored as the caller's event, so `updated by` names them while
`created by` and ownership stay with the source's author, and access is
decided by relations and the structural properties, which an update cannot
touch.

### Bulk writes with `COPY` (added 2026-11-30)

The PostgreSQL writer first stored a batch one statement at a time, about
eight per operation, so the largest batch cost some four thousand round
trips inside its transaction. It now writes each of the four tables with one
`COPY … FROM STDIN`, still in that one transaction, so the number of
statements no longer grows with the batch: at most eleven, counting `BEGIN`
and `COMMIT`.

- **Binary format.** Text and CSV `COPY` need every CRDT byte, JSON
  document, and subject id escaped correctly, and a mistake there corrupts
  data silently. In the binary format a field is a length followed by the
  value in the encoding bind parameters already use, so there is nothing to
  escape. The encoder (`BinaryCopy`) is small and is tested against sqlx's
  own parameter encodings without a database.
- **No `RETURNING`.** The ids of the new `document_updates` rows are taken
  from the table's sequence in one statement before anything is copied, so
  every row is written once with its final values (`snapshot_event_id`,
  `last_event_id`, `author_id`, timestamps) and nothing is updated
  afterwards.
- **No `ON CONFLICT`.** The documents of a batch are new, so their rows can
  only collide with each other: the events one member has on one document are
  merged into one activity summary, and the last relation named for a subject
  wins, before the rows are encoded. Ids that are already taken are read
  when the batch begins and reported per operation, in order; an id taken by
  a concurrent request after that, a second workspace index, or a second
  owner fails the `COPY` and with it the transaction. So does a relation row
  left behind for a document that no longer exists, when it names a subject
  of the batch: it used to be overwritten. The delete trigger on `documents`
  keeps such rows from existing.
- **Timestamps.** `COPY` supplies them, so the transaction time and the
  wall clock are read from the database once. Every row of the batch is
  created at the transaction time; a document whose operation carried an
  update is `updated_at` the wall clock, at least one microsecond later.
- **Clone sources.** Stored sources are still read and share-locked inside
  the transaction, all of them in one statement, with their first authors
  and unmaterialized updates read in two more.

A batch of 500 operations (one creation and 499 edited clones of 50 stored
documents, 4149 statements before) went from about 700 ms to about 160 ms
against a local database in a debug build, of which about 85 ms is applying
the CRDT updates in either version.

## Consequences

- **Positive** — checklist entries, pasted checklists, and table rows work
  offline; a creation retried after a dropped connection cannot produce a
  duplicate, because online requests carry the id too.
- **Negative** — a third queue with an ordering rule (creations, then property
  patches, then content); a refused creation discards work done offline on
  that document; an offline clone copies the source as cached, while the
  server clone made on replay copies the source as it is by then, so the two
  can differ until the clone's own offline edits are merged on top.
- **Invariants** — the server remains authoritative for placement and access
  (`FR-COLLAB-004`): replay runs the same checks as an online creation; ids
  are UUIDv7 (`FR-SYNC-009`); creations replay in creation order
  (`FR-SYNC-011`); a clone never transfers ownership (DR-0016).
- **Follow-up** — there is still no `offline.spec.md` or service-worker
  reload test; duplicating a folder offline copies its pages one batch per
  page, so it is not all-or-nothing as a whole.

## Alternatives considered

- **Temporary local ids rewritten after sync** — rejected: every reference to
  the document (checklist annotations, table cells, pending updates) would
  have to be rewritten when the real id arrived.
- **Create on first content update** — rejected: the update path would need
  placement and ownership rules, and an unknown id could not be told from a
  revoked one.
- **Replay an offline clone as create plus state** — rejected: it would make
  the cloning user the owner, which DR-0016 rules out.

## Code anchors

- `web/src/lib/api/workspaceSocket.ts` — `applyDocumentBatch`: online request,
  offline batch queued and replayed as one request.
- `web/src/lib/models/deepClone.ts` — the batch that duplicates a page with
  the documents inside it (`FR-DOC-011`).

- `src/controller/documents.rs` — `create_document_with_id_service`,
  `clone_document_with_id_service`, and their test.
- `src/ports/repository.rs`, `src/adapters/` — `create_document_with_id`,
  `clone_document_with_id`.
- `src/controller/documents.rs` — `apply_document_batch_service`,
  `replayed_document_batch`, `validate_document_placement_among`,
  `PendingParent`, `GraphqlMutation::apply_document_batch`, and the
  `document_batch_*` tests.
- `src/ports/repository.rs` — `DocumentBatchWriter`, `DocumentBatchEntry`,
  `plan_batch_document`, `clone_properties`.
- `src/adapters/postgres.rs` — `DocumentBatchWriter for PostgresRepository`
  (the transaction), `load_batch_sources`, `reserve_event_ids`, `batch_rows`,
  `copy_batch_rows`, and their tests.
- `src/adapters/postgres_copy.rs` — `BinaryCopy`, the binary `COPY` encoder,
  and its tests.
- `tests/postgres_document_batch.rs` — the PostgreSQL writer against a real
  database; skipped unless `PLANRS_TEST_DATABASE_URL` is set.
- `src/adapters/memory.rs` — `InMemoryDocumentBatchWriter`.
- `web/src/lib/api/offline.ts` — the creation queue and the unsynced set.
- `web/src/lib/api/workspaceSocket.ts` — local create and clone, replay.
- `web/src/lib/api/socket.ts` — local-only sockets for unsynced documents.
- `web/src/lib/api/documentSockets.ts` — `syncPendingUpdates`.
