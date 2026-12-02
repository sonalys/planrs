# DR-0051: Local replicas: edits show at once, every update gets one durable answer, and a final refusal rolls the device back to the server

Status: accepted (2026-12-02); amends DR-0004 (acknowledgements), DR-0005
(CRDT replay), and DR-0022 (refused and failed creations)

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
[`ChecklistBlock.spec.md`](../../web/src/lib/components/page/ChecklistBlock.spec.md)
(`FR-CHECK-056`, `FR-CHECK-057`).

## Decision

- **Every update gets exactly one answer, in order.** For each complete
  binary update a connection sends, the server answers once, in the order it
  received them: `update_ack { document_id, id }` when it stored the update,
  or `update_rejected { document_id, message, retry }` when it did not. The
  subscription stays open either way. `error` remains the answer to commands,
  subscriptions, and malformed frames that name no document.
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
  `update_ack` or on `update_rejected` with `retry: false`. Answers are
  matched to the sends of the current connection, per document, in order;
  a connection that closes forgets its unanswered sends in memory, and their
  records are sent again on the next subscription. Sending a stored update
  again is harmless, because CRDT updates merge idempotently, and an update
  refused finally is refused again, so a device that missed an answer reaches
  the same outcome on its next session.
- **A retryable refusal never undoes anything.** The record stays, the edit
  stays on screen, and the update is sent again on the next replay of that
  document (next subscription, reconnect, or replay window).
- **A final refusal rolls the document back to the server.** The device
  removes the refused record and every record of the same document stored
  after it, because a later edit may build on the refused one (a Yjs update
  names the items it was made next to). It then subscribes to the document
  again and rebuilds its copy from the server's state plus the records that
  remain; records stored after the refused one while the state was on its way
  are removed too. Subscribers replace their state with the rebuilt one
  instead of merging it. The device never writes a compensating update:
  it would name items the server never had, and every later edit made next
  to them would wait on the server forever. The member is told what could
  not be saved. The open page rebuilds its editor from the rebuilt state.
- **A refused subscription is a final answer too.** When the server refuses
  to subscribe the device to a document because it is gone, in the trash, or
  not readable, no update to it can be stored, so every record of that
  document is discarded as finally refused and the member is told
  (`FR-SYNC-040`). Otherwise those records would wait on the device forever.
  An ended session is not such a refusal.
- **An update may name documents it requires.** A pending record may list
  documents made on this device that the update refers to (for example a
  checklist list naming a new entry). The list is stored with the record.
  When the server finally refuses a queued creation (`FR-SYNC-012`), every
  record that requires it is treated as finally refused, with the rollback
  above. A creation that fails because the server could not store it (a
  server error) stays queued, like one that met no network.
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
  or of the list write removes the entry and names it to the member.

## Consequences

- **Positive** — Edits show in the frame they are made, on every view of the
  document in the tab. The device and the server agree on every update's
  fate across reloads, lost connections, and ended sessions. A refusal no
  longer misaligns later acks or closes the open page. A server error no
  longer deletes a document created offline.
- **Negative** — A final refusal also discards the device's later edits to
  the same document, including independent ones. A rollback costs a full
  state transfer of that document. While a creation is queued, content of
  every document is held (`FR-SYNC-011`), so creating an entry online holds
  other content for one round trip. Code that still uses `withDocumentSocket`
  keeps the old latency until it moves to replicas.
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
- **Keeping a confirmed base on the device** — would allow a rollback without
  a round trip, but doubles what the device stores and must itself stay
  durable and consistent. Refusals are rare and only arrive while online,
  when the server's state is one subscription away.
- **Client keys on every update** — would let answers arrive out of order,
  but changes the binary frame format; the connection already processes
  updates in order, so order is enough.

## Code anchors

- `src/controller/ws_session.rs` (`handle_binary`), `src/controller/ws_protocol.rs`
  (`WsServerMessage::UpdateRejected`) — one answer per update and its
  classification.
- `web/src/lib/api/socket.ts` (`DocumentHub`) — answers matched in order,
  outcomes, rollback and reset, replica-projected sections, local fan-out.
- `web/src/lib/api/offline.ts` — pending records with `requires`, removal on
  answers, rollback removal.
- `web/src/lib/api/replicas.ts` — `openReplica`, `write`,
  `createLocalDocument`.
- `web/src/lib/api/workspaceSocket.ts` — queued creations kept on a server
  error; refused creations cascade to records that require them.
- `web/src/lib/app/blockChecklists.svelte.ts`,
  `web/src/lib/app/checklistEntries.svelte.ts` — checklist entries through
  replicas.
- `src/controller/tests.rs`, `web/src/lib/api/socket.test.ts`,
  `web/src/lib/api/replicas.test.ts`, `web/src/lib/app/checklistEntries.test.ts`
  — evidence.
