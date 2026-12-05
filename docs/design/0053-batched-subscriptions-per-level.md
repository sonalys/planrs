# DR-0053: Opening a page in a fixed number of frames, one per link level

Status: accepted (2026-12-03); its checklist rule (`FR-CHECK-062`) is
withdrawn by [DR-0068](0068-values-stored-in-our-own-format.md) package
6a-1b: no checklist entry is a document of its own, so a checklist's
entries come with its page

## Context

A page's checklist entries and table rows are documents of their own
(DR-0023). Opening a page subscribed to each of them separately, and the
server answered each subscription on its own. Measured in the running app on
a page with one checklist of 300 entries and one table of 200 rows:

| | Before | After |
| --- | --- | --- |
| Frames the browser sent | 1,528, one message each | 14 |
| Frames the server sent | 1,013 | 14 |
| SQL statements the server ran | about 7,200 | 47 |
| Server time for a frame of 300 subscriptions | — | about 0.1 s |
| Authorization models the browser built | 619 | 2 |
| Time until every entry and row showed, first open | about 20 s | about 6 s, with the offline download of 500 documents beside it |
| Time until every entry and row showed, later opens | about 19 s, entries one by one | about 1.6 s, all at once |

(Debug server build, Vite dev server, same machine; one sample each.)

Three paths in the browser grew with the page:

- each checklist entry had a `sections` subscription for its label and
  checked state, plus a `stream` subscription (and its `unsubscribe`) only to
  read the same values once (`readPageState`);
- each table row had a `sections` subscription;
- the offline cache (`FR-SYNC-001`) downloaded every document the page links
  to, one at a time: a `stream` subscription, a wait for the state, an
  `unsubscribe`, then the next document.

The socket hub sent every message in a frame of its own. The server handled
each `subscribe` by itself: a summary query, the member's grants, one summary
query per ancestor, and a load of the document in its own transaction.

The page names its blocks' documents, a checklist's list names its entries,
and nothing but the page's content says which documents those are. Only a
server that read checklist and table blocks could resolve page, list, and
entries in one round trip, and block kinds are a client concern (DR-0014).

## Decision

Opening a page takes one batch per link level: the page; then the documents
its blocks name (checklist lists, table rows, references); then the documents
those name (checklist entries). The number of levels is fixed by the block
model, not by the size of the page. The server does not read block contents.

- **The browser sends what one step makes in one frame** (`FR-WS-013`). The
  socket hub holds the `subscribe`, `unsubscribe`, `awareness_request`, and
  `get_section` messages its subscribers make and sends them together from a
  microtask queued when the first one is held, so everything one synchronous
  step makes (a Svelte effect run, a loop over a list) shares a frame. It
  splits them into as few frames as fit the server's frame limit
  (`MAX_CLIENT_FRAME`, one 256 KiB chunk and its head), in order. An `update`,
  `awareness`, `set_section`, or `define_shape` message goes at once, after
  what is held, so the server still sees every message in the order it was
  made (`FR-WS-014`); the two writes carry JSON, which can fail to encode,
  and their caller hears of that at once.
- **The hub finds a document's groups without scanning all of them.** A page
  with a thousand entries and rows has as many subscription groups, and
  every message from the server used to scan them all.
- **The server answers a frame's subscriptions together** (`FR-WS-015`,
  `NFR-WS-005`). Consecutive `subscribe` messages of a frame are one batch:
  one query for their summaries, the member's grants once, one summary query
  per ancestor level for all of them, and one load of every document the
  cache does not hold. Their answers share frames; a state over 256 KiB
  still goes in chunks of its own (`FR-WS-007`). A batch holds at most 256
  subscriptions, so what one frame makes the server load and encode at once,
  and how long it keeps uncached documents locked, stay bounded; a document
  that cannot be loaded fails alone, with the error a lone subscription to
  it gets.
- **A checklist reads its entries from their subscriptions.** The entry's
  `sections` subscription already brings its label and checked state; the
  extra full read per entry is gone. Since all the entries' values now
  arrive in one frame, the block rebuilds its rows once per step instead of
  once per value.
- **The offline cache downloads a level at a time** (`FR-SYNC-042`): the
  documents of one level together, 256 at a time as the server batches
  them, then the documents those link to.
- **A checklist draws once per frame** (`FR-CHECK-062`). Values still
  arrive on many tasks: while the page's own work keeps the main thread past
  a subscription's offline grace (300 ms), each entry reads its device copy
  on a task of its own before the server's one frame is handled. Every
  arrival used to rebuild every row and the sidebar's folder access model,
  about 50 ms each, so 300 entries left their skeletons one by one over
  15 s. The block now rebuilds its rows once per frame for whatever arrived,
  a row update is linear and writes only what changed, and the folder model
  no longer follows checklist entries.
- **One access model per batch.** A batch decides access with one model
  over every chain it read, as the offline client does with one model over
  every document it holds: the engine stops after `MAX_ANCESTORS` parent
  hops whatever it holds. In the browser, a checklist's entries are decided
  with one model per parent instead of one per entry.
- **Edits do not start access checks** (`FR-COLLAB-019`). Every change to a
  document's `properties` section, every checkbox and cell edit, used to make
  every connection subscribed to the document check its access again,
  although nothing access depends on is in the CRDT. The writer's own check
  (`FR-COLLAB-004`, at most two seconds old) covers, in one batch, the
  documents of the connection whose window passed, at most 256: writable
  ones and the longest unchecked first; the rest stay due.

## Consequences

- **Positive** — the frames a page open costs no longer grow with its
  entries, rows, or references, and the server's queries no longer grow
  with the number of subscriptions in a frame; reconnecting resubscribes
  everything in one frame; closing a page unsubscribes in one frame.
- **Negative** — a page still takes about three round trips, one per level;
  a message waits for the end of the task that made it before it is sent;
  the offline download of a large page arrives as one burst on the same
  socket as the editor; a batch of subscriptions holds the cache's slots
  of its documents while their states are read.
- **Invariants** — every message reaches the server in the order it was
  made (`FR-WS-004`, `FR-WS-014`); every subscription is answered as if it
  had come alone (`FR-COLLAB-011`, `FR-SYNC-040`); a subscriber still
  receives every update stored after the state it starts from
  (`FR-COLLAB-017`); a frame the browser sends never exceeds the server's
  frame limit.
- **Verified under load** — six sessions (four of the administrator, two of
  a member granted edit on both pages) and two browser tabs opened the page
  above and a second page showing a view of its checklist and a table of its
  200 rows, and edited entries and rows at once: 900 updates in 1.1 s, one
  session dropping its connection halfway and resubscribing in one frame.
  Every update was acknowledged, no connection closed, nothing was refused or
  redacted, and all 500 documents ended the same in every session's
  replicas and section values and in both tabs. A section event reached the
  other sessions in 60 ms at the median and 0.6 s at the 95th percentile
  (7.8 s before `FR-COLLAB-019`). Restarting the server under both tabs left
  every row shown (`FR-TABLE-087`, found by this run).
- **Follow-up** — the number of frames grows by one for about every 3,000
  subscriptions made in one task, the frame limit divided by the size of a
  `subscribe`; the server answers them 256 at a time. Mounting a rich-text
  editor per checklist row, and on a first open the offline download beside
  it, now dominate the time to show a large checklist.

## Alternatives considered

- **The server resolves checklist and table blocks** — one request instead of
  one per level, but the server would read block contents and keep its own
  copy of the block model, against DR-0014.
- **The server sends the page and every document placed under it** —
  content-agnostic through the structural `parent`, but it sends entries
  removed from a list (they stay under it), and entries or rows that point
  at pages elsewhere still need another request.
- **Keep one frame per message and batch only on the server** — the server
  would still see one frame per subscription and could not tell a batch from
  a burst.
- **Batch in a macrotask (`setTimeout`, `MessageChannel`)** — gathers a
  little more into one frame, but delays every subscription by a task and
  depends on timers that tests fake.

## Code anchors

- `web/src/lib/api/socket.ts` — the hub's outbox (`queueMessage`,
  `flushOutbox`).
- `scripts/wire-codegen.mjs`, `web/src/lib/api/wire.ts`,
  `web/src/lib/api/wireRuntime.ts` — `sendClientMessages`, frames split at
  the limit.
- `src/controller/ws_session.rs` — `activate_subscriptions`, the batch.
- `src/controller/access.rs` — `document_access_contexts`, ancestors a level
  at a time.
- `src/ports/repository.rs`, `src/adapters/postgres.rs`,
  `src/adapters/document_cache.rs` — `get_document_summaries`,
  `load_documents`, `DocumentCache::load_many`.
- `web/src/lib/app/blockChecklists.svelte.ts` — entries read from their
  subscriptions.
- `web/src/lib/app/offline.svelte.ts` — the offline download a level at a
  time.
- `web/src/lib/app/access.svelte.ts` — `referenceAccessBatch`, one model per
  parent for a checklist's entries.
- `src/controller/ws_session.rs` — `persist_update` (no access change for
  content updates), `revalidate_write_access` (one batch per window).
- `web/src/lib/api/socket.test.ts`, `wire.test.ts`,
  `web/src/lib/app/blockChecklists.svelte.test.ts`, `offline.svelte.test.ts`,
  `referenceAccessBatch.test.ts`, `src/controller/tests.rs`,
  `src/controller/access.rs`, `src/adapters/document_cache.rs` — evidence.
