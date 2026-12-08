# DR-0051: Local replicas: edits show at once, every update gets one durable answer, and a final refusal rolls the device back to the server

Status: accepted (2026-12-02); amends DR-0004 (acknowledgements), DR-0005
(CRDT replay), and DR-0022 (refused and failed creations); amended by
DR-0056 (2026-12-03): an update with missing predecessors is refused with
`retry: true`, and a replay is acknowledged without being stored

## Context

Adding a checklist entry flickered and fell behind a fast typist: the entry
appeared only after four round trips in a row (create the entry document,
write its title through a throwaway socket, write the list through another,
read the entry back), first as a loading placeholder below the new-entry row,
then above it, then with its label. Most writes outside the page editor work
the same way: `withDocumentSocket` opens a socket, waits for the server's
state, writes, waits for a barrier, and closes, and the screen changes only
after that (`FR-CHECK-027`, `FR-CHECK-056`).

The device cannot simply show its own edit first, because nothing reconciles
that edit with the server's answer:

- The server answers a stored update with `update_ack` but a refused one with
  a generic `error` that names no update. The client matches acks to sends by
  order, so a refusal shifts every later ack onto the wrong update.
- A refused update stays in the device's copy and in its pending queue, and
  is sent again on every replay; nothing ever undoes it. A `Forbidden` error
  instead closes every subscription of the document, the open page included.
- The device keeps no state the server has confirmed, so it has nothing to
  roll back to.
- A queued creation that fails for any reason other than the network or an
  ended session is dropped with its document, also when the server only
  failed to store it.

Unanswered edits must also survive the tab closing, the connection dropping,
and the session ending (`FR-SESSION-011`): the device has to reach the same
outcome later, without the member's help. The behavior is specified in
[`product.spec.md`](../specs/product.spec.md) (`FR-COLLAB-018`,
`FR-SYNC-035`–`FR-SYNC-039`) and
[`ChecklistBlock.spec.md`](../../web/src/lib/components/checklist/ChecklistBlock.spec.md)
(`FR-CHECK-056`, `FR-CHECK-057`).

## Decision

- **Every answer names the update by its own id.** The update id is
  computed from the update's bytes by the shared Rust core, natively on the
  server and through WASM on the device, so both get the same id without
  sending it: the CRDT id of the items the update adds, written
  `client:from-to` for each client in the order of their ids and joined by
  commas, or, for an update that only deletes and so adds no items,
  `h:` and the first 16 hex digits of the SHA-256 of its bytes. The binary
  frame stays the document id followed by the update or one chunk of it.
  For each complete update the server answers once, in the order it received
  them: `update_ack { document_id, update_id, id }` when it stored the
  update, or `update_rejected { document_id, update_id, message, retry }`
  when it did not. The client settles exactly the update an answer names, so
  it always knows which edit was stored or refused; an answer naming an id
  it does not have in flight is ignored. A replayed update has the same id
  on every send and in every session. The subscription stays open either
  way. `error` remains the answer to commands, subscriptions, and malformed
  frames that name no document. The device refuses an update over the size
  limit itself, finally, without sending it. Data and clients from before
  update ids were pruned; there is no compatibility path.
- **A refusal says whether it is final.** `retry: false` means the server
  will never store this update as sent: no write grant, the document is gone
  or in the trash, or the update cannot be applied. `retry: true` means the
  refusal says nothing about the update itself: the server could not store
  it, no member is signed in on the connection (`FR-SESSION-011`), the
  connection holds no writable subscription to the document, or a chunked
  transfer broke off. An update over the size limit is final.
- **The pending queue is the device's only record of unanswered edits, and
  it is durable.** Every local update is stored in the IndexedDB pending
  queue before it is sent, as before. A record leaves the queue only on
  `update_ack` or on `update_rejected` with `retry: false` that names it.
  A connection that closes forgets its unanswered sends in memory, and
  their records are sent again, with the same update id, on the next
  subscription. Sending a stored update
  again is harmless, because CRDT updates merge idempotently, and an update
  refused finally is refused again, so a device that missed an answer reaches
  the same outcome on its next session.
- **The server's answer, not the device's view of its access, settles a
  held update.** An update the device holds is sent when its document is
  next subscribed, also after the device learned that its write access was
  taken away. The server refuses it finally and the device rolls back to the
  server's state at once (`FR-SYNC-041`), instead of keeping an edit it may
  never send and showing a document the server does not have. A new local
  edit is still not made on a document the device may only read. This
  replaces DR-0005's client-side hold of updates after a downgrade.
- **A retryable refusal never undoes anything.** The record stays, the edit
  stays on screen, and the update is sent again on the next replay of that
  document (next subscription, reconnect, or replay window).
- **The tab keeps the document as the server stored it next to what it
  shows.** For every document a stream or document subscription holds, the
  hub keeps a confirmed copy: the state the subscription installed, every
  update the server relayed since, and every update of this tab the server
  acknowledged (the ack moves the update from the unanswered list into the
  confirmed copy). It only ever holds what the server stored, so a later
  state from the server is merged into it, never replacing it: an update
  acknowledged while that state was on its way stays. Next to it the hub
  keeps the unanswered updates of the document, in order: this tab's, and
  those another tab of the device showed here before sending them, until
  that tab says the server stored them. What the views show is the confirmed
  copy plus those updates; the hub keeps it materialized as a cache, applying
  local and relayed updates to it, and rebuilds it, never patches it, on a
  refusal. An update a rollback discarded that the server stores all the
  same (it built on nothing the refused one added) goes back into the views
  and the device's copy when its ack arrives.
- **A final refusal rolls the document back at once.** The device removes
  the refused record and every record of the same document stored after it,
  because a later edit may build on the refused one (a Yjs update names the
  items it was made next to); an update already sent after it is refused by
  the server for its missing predecessors, and settles without being told
  again. In the frame the refusal arrives, the projection is rebuilt as the
  confirmed copy plus the unanswered updates older than the refused one, in
  a new Yjs document with a new client id, so a later edit cannot reuse the
  clocks of a refused or still unanswered one, and every view of the
  document replaces its state with it instead of merging it. Nothing is asked
  of the server. One IndexedDB transaction removes the records and stores
  the confirmed copy plus the records that remain as the device's copy, so a
  tab closing afterwards already has the right copy. The device never writes
  a compensating update: it would name items the server never had, and every
  later edit made next to them would wait on the server forever. The member
  is told what could not be saved, naming the document; a writer that names
  the change itself claims the refusal (`claimRefusal`) and the generic
  notice stays away. The open page rebuilds its editor from the rebuilt
  state.
- **Without a confirmed copy, the rollback waits for the server's state,
  and survives the tab closing.** A tab holds no confirmed copy of a
  document no subscription of it holds (a refused update answered after its
  view closed, a refused creation naming a document not open, another tab's
  rollback). Then, in one IndexedDB transaction over the pending updates and
  the stored copies, the device removes the records, drops its stored copy
  of the document, and marks the document record with the refused key
  (`rolledBackFrom`; no new store, so the database version stays), and asks
  the server for the document's state; edits made while it is on its way
  are discarded at once. The database is the only record of the marker,
  so every tab reads the same answer. While it is there, no session serves a
  copy of the document or merges a server state into one, and a coalesced
  write of a copy held in memory does not overwrite it: the next server state
  for the document, in this session or a later one, from any tab, is
  installed as a reset, rebuilding the server's state plus every record that
  remains, and the marker is cleared only once that state is written.
  Installing it discards nothing: the refusal removed what it had to, and a
  record stored since is an edit made after the rollback. Other tabs of the
  device are told over the same channel that carries local updates between
  them; they drop their copy, take the next server state the same way,
  write nothing to the document until a state of it is installed, and stay
  silent: the tab that got the refusal tells the member.
- **A refused subscription is a final answer too.** When the server refuses
  to subscribe the device to a document because it is gone, in the trash, or
  not readable, no update to it can be stored, so every record of that
  document is discarded as finally refused and the member is told
  (`FR-SYNC-040`). Otherwise those records would wait on the device forever.
  Only an `error` that answers a subscribe still waiting for its answer is
  such a refusal; one that answers a command keeps the records. An ended
  session is not such a refusal either.
- **An update may name documents it requires.** A pending record may list
  documents made on this device that the update refers to (for example a
  checklist list naming a new entry). The list is stored with the record.
  When the server finally refuses a queued creation (`FR-SYNC-012`), every
  record that requires it is treated as finally refused, with the rollback
  above; they are discarded while the creation is still queued, so nothing
  holding content back lets them go first. The member is told once, naming
  the document that could not be made and that changes naming it went with
  it, unless a writer that told the member itself claimed one of them. A
  creation that fails because the
  server could not store it stays queued, like one that met no network, and
  is tried again with a growing wait; after a few failures in a row the
  member is told once. The server says which it is: every GraphQL error
  carries `extensions.code` (`INTERNAL` for a failure to store, otherwise
  `BAD_REQUEST`, `FORBIDDEN`, or `NOT_FOUND`), and the client keeps a
  creation when any error of the answer says `INTERNAL`, or on an HTTP
  status of 500 or more, 408, 425, or 429, never on the wording of a
  message.
- **Every document's records are replayed, not only the open ones.** When
  the transport opens, when the device owner is confirmed, and when the
  creation queue empties, the records of documents no view in the tab holds
  are sent through a subscription the hub opens for each, a few at a time;
  not before the owner is confirmed (`FR-SESSION-020`), after the session
  ended, while a creation is queued, or for a document this tab is rolling
  back. A document a rollback left marked is subscribed like any other: its
  state is installed as a reset, the marker cleared, and its remaining
  records sent. A view that showed the device's copy before the server's
  state came takes that state as a resync, merged with the records it then
  sends.
- **App code writes through long-lived replicas.** `openReplica(id)` in
  `web/src/lib/api/replicas.ts` keeps one local copy of a document for as long
  as anyone holds it, backed by the hub's `stream` subscription and replica.
  `write(change, { requires })` applies the change to that copy at once,
  stores it in the pending queue, sends it (or holds it, `FR-SYNC-011`), shows
  it to every other subscriber of the document in the tab without waiting for
  the server's echo, and returns the update's outcome (`stored` or
  `refused`). A write to a copy that has not loaded yet waits for it, in
  order. `createLocalDocument(properties, content)` makes a document under a
  UUIDv7 of the device through the creation queue (DR-0022), online too, with
  its first content carried by the creation; the document is usable at once
  and the queue is flushed right away when online.
- **The device shows its replica, not an older server projection.** While the
  hub holds a live replica of a document (a `stream` or `document`
  subscription is open), its `sections` subscribers are served values
  projected from that replica, which holds the server's state and the
  device's unanswered edits, and section values the server projects for that
  document are not shown over them. An echo of an older edit can no longer
  show the document as it was before a later local edit.
- **Checklist entries use replicas.** A checklist block holds a replica of
  its list while it is shown. Enter in the new-entry row makes the entry
  document locally, with its title and checked state as its first content,
  and inserts the entry in the list replica, requiring the new document; the
  row is drawn at once from what the device just wrote, and the server work
  follows in the order the entries were entered. A final refusal of the entry
  or of the list write removes the entry and names it to the member. A
  change computed from the list on screen (reorder, indent, remove, undo) is
  applied to the replica's list by a three-way merge
  (`rebaseChecklistList`): the change's order and indents win for the
  entries it holds, and entries only the replica has (one just added, or a
  collaborator's) are kept after the entry they follow. Redo of an entry
  requires its document like the first write; a refused entry's history
  step does nothing.
- **A page reset rebinds every editor.** Editors bound to the page's Y.Doc
  (the text flow, text sections, and labels stored in the page) are keyed on
  that document, so a reset remounts them on the new one; drafts and pending
  saves of the old one are dropped, and focus returns to the block that had
  it.

## Consequences

- **Positive** — Edits show in the frame they are made, on every view of the
  document in the tab. The device and the server agree on every update's
  fate across reloads, lost connections, and ended sessions. A refusal no
  longer misaligns later acks or closes the open page. A server error no
  longer deletes a document created offline.
- **Negative** — A final refusal also discards the device's later edits to
  the same document, including independent ones. The tab holds a second copy
  of every document it shows (the confirmed copy next to the projection).
  Only a rollback without a confirmed copy costs a full state transfer of the
  document. While a creation is queued, content of
  every document is held (`FR-SYNC-011`), so creating an entry online holds
  other content for one round trip. Code that still uses `withDocumentSocket`
  keeps the old latency until it moves to replicas. A document rolled back
  without a confirmed copy has no copy on the device until the server's
  state arrives, so it cannot be opened offline meanwhile. The browser's workspace core (the WASM
  `WorkspaceCore` behind offline queries) can only merge a document's state,
  not replace it, so it keeps discarded edits in its projection until its
  next full load from the server.
- **Invariants** — One answer per update, in order (`FR-COLLAB-018`). A
  pending record leaves the queue only on a durable answer (`FR-SYNC-035`). A
  retryable refusal never undoes (`FR-SYNC-036`). A final refusal rebuilds
  from the server's state, never by compensation (`FR-SYNC-037`). Content is
  never sent before a document it requires (`FR-SYNC-011`, `FR-SYNC-038`).
  Local edits show at once and are not overwritten by older server
  projections (`FR-SYNC-039`).
- **Follow-up** — Move the remaining `withDocumentSocket` writers (table
  cells and rows, canvas objects, page properties, entry labels and checked
  states) to replicas. Read checklist entry values from entry replicas
  instead of per-block value maps.

## Alternatives considered

- **A checklist-only overlay of unsaved entries** — fixes the symptom in one
  feature, leaves every other writer with the same lag, and needs its own
  reconciliation with the server's list.
- **Compensating updates on refusal** — undo the refused edit with a new
  local edit. Rejected: the compensation names items the server never
  stored, so it and every later edit next to them can never be applied on
  the server, and the device diverges for good.
- **Rolling back only by subscribing again** — needs no second copy, but
  the refused edit stays on screen for a round trip and the rollback costs a
  full state transfer. Kept only as the fallback for a document the tab
  holds no confirmed copy of. The confirmed copy lives in memory; the
  durable record stays the pending queue and the device's stored copy.
- **Answers matched by order alone** — the connection does process updates
  in order, but an answer then names no update: the client cannot tell which
  edit was refused without trusting that nothing was lost or reordered on
  the way, and one unmatched answer misaligns every later one. An explicit
  update id is needed. A UUID the client puts in each frame would also work,
  but costs 16 bytes per frame and a frame change; an id both sides compute
  from the update costs nothing on the wire and is the same on every
  replay. Plain CRDT ids alone cannot name an update that only deletes, as
  it adds no items; those are named by a hash of their bytes.

## Code anchors

- `src/controller/ws_session.rs` (`handle_binary`), `src/controller/ws_protocol.rs`
  (`WsServerMessage::UpdateRejected`) — one answer per update and its
  classification.
- `src/controller/graphql.rs` (`GraphqlErrorCode`, `graphql_error_json`) —
  the code of every GraphQL error; `web/src/lib/api/graphql.ts` keeps it on
  `ApiError.code`.
- `web/src/lib/api/socket.ts` (`DocumentHub`) — answers matched in order,
  outcomes, rollback and reset, replica-projected sections, local fan-out.
- `web/src/lib/api/offline.ts` — pending records with `requires`, removal on
  answers, rollback removal and the durable rollback marker
  (`discardForRollback`, `cacheDocumentInitial`).
- `web/src/lib/api/replicas.ts` — `openReplica`, `write`,
  `createLocalDocument`.
- `web/src/lib/api/workspaceSocket.ts` — queued creations kept on a server
  error; refused creations cascade to records that require them.
- `web/src/lib/app/blockChecklists.svelte.ts`,
  `web/src/lib/app/checklistEntries.svelte.ts` — checklist entries through
  replicas.
- `src/controller/tests.rs`, `src/controller/graphql.rs`
  (`error_code_tests`), `web/src/lib/api/socket.test.ts`,
  `web/src/lib/api/replicas.test.ts`, `web/src/lib/api/workspaceSocket.test.ts`,
  `web/src/lib/api/offline.test.ts`, `web/src/lib/app/connectionRefusals.test.ts`,
  `web/src/lib/app/checklistEntries.test.ts` — evidence.
