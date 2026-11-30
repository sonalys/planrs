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
carries its source's grants. The writes then go through one unit of work,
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

- `src/controller/router.rs` — `create_document_with_id_service`,
  `clone_document_with_id_service`, and their test.
- `src/ports/repository.rs`, `src/adapters/` — `create_document_with_id`,
  `clone_document_with_id`.
- `src/controller/router.rs` — `apply_document_batch_service`,
  `replayed_document_batch`, `validate_document_placement_among`,
  `GraphqlMutation::apply_document_batch`, and the `document_batch_*` tests.
- `src/ports/repository.rs` — `DocumentBatchWriter`, `DocumentBatchEntry`,
  `plan_batch_document`, `clone_properties`.
- `src/adapters/postgres.rs` — `DocumentBatchWriter for PostgresRepository`
  (the transaction), `load_batch_source`.
- `src/adapters/repository.rs` — `InMemoryDocumentBatchWriter`.
- `web/src/lib/api/offline.ts` — the creation queue and the unsynced set.
- `web/src/lib/api/workspaceSocket.ts` — local create and clone, replay.
- `web/src/lib/api/socket.ts` — local-only sockets for unsynced documents.
- `web/src/lib/api/documentSockets.ts` — `syncPendingUpdates`.
