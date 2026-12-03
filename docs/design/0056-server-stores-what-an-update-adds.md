# DR-0056: The server stores and relays only what an update adds, answers a replay without storing it, and refuses missing predecessors for now

Status: accepted (2026-12-03); amends DR-0051 (missing predecessors are a
retryable refusal), DR-0006 (what a log row holds), and DR-0050 (refusals
that do not let go of the cached document, the server's own edits); amended
by DR-0058 (2026-12-03): the reader checks updates against the document
grammar, and client ids, state vectors on subscribe, and root kinds, listed
here as follow-ups, are decided there

## Context

A review of how the server uses Yrs found several patterns that the Yjs and
Yrs authors warn against.

- **The whole delete set in every update.** For every update it accepted,
  the server stored and relayed `encode_state_as_update(state before the
  update)`. Yrs writes the document's *entire* delete set into such an
  encoding, whatever state vector it is given, and appends any pending data
  (`yrs` `transaction.rs`, `encode_state_as_update`). Every log row and every
  frame to every subscriber therefore grew with the document's editing
  history: in an experiment, 10,000 keystrokes with a deletion every fifth
  were stored as 24 MB from 315 KB the client sent, and a subscriber spent 16
  times as long applying them. The shared core made its own local updates
  the same way (`take_update`), so writes made through the WASM core carried
  the whole delete set too.
- **Replays were stored again.** Clients send an unanswered update again by
  design (DR-0051). An update whose items the server already held was
  appended to the log, relayed, counted as activity, and made its sender the
  last editor, as was an empty update.
- **A missing predecessor was a final refusal.** Clients send updates
  without waiting for answers. When an earlier update was refused for now
  (the server could not store it, the connection had no writable
  subscription yet), the next update, built on it, was refused *finally* for
  its missing predecessors, and the device rolled it and every later edit
  back while still keeping the earlier one for a retry. A transient failure
  became lost edits. Once a document held pending data (restored from a
  state that carried it), later updates with missing predecessors were no
  longer refused at all.
- **A refusal let go of the cached document.** The cache takes a document
  out of its slot before applying an update, so a refused update cannot
  leave a change the log lacks (DR-0050). It did so before the bytes were
  even read, so three bytes of garbage made the next use reload the snapshot
  and the whole tail from PostgreSQL.
- **A new CRDT client for every server edit.** The `define_shape` and
  `set_section` commands edited a fresh copy of the document, so each edit
  was authored by a new random client id. Every id stays in the document's
  state vector and state forever: 1,000 checklist toggles left a 23 KB state
  that one client would have kept at 43 bytes.
- **No limit on a document's size.** Two updates near the 256 MiB limit made
  a document larger than the server can send, after which nobody could
  subscribe to it.
- **An update could end the process.** Yrs decodes nested values by
  recursion with no depth limit, and the server decoded every update, to
  name it, before it checked who sent it: a 20 KB update holding one value
  of 10,000 nested lists overflowed the stack of the thread that read it,
  which ends the whole process, from a connection nobody was signed in on.
  A writer could do the same with shared types nested a few thousand deep,
  which Yrs deletes, collects, and serializes by recursion. Yrs 0.28.2, the
  newest release, also has open reports of panics and of a use after free
  on crafted updates when its arithmetic wraps (y-crdt #720, #787), and the
  release build had no overflow checks.

The behavior is specified in [`product.spec.md`](../specs/product.spec.md)
(`FR-COLLAB-018`, `FR-COLLAB-020`–`022`, `FR-SYNC-043`,
`NFR-RELIABILITY-002`, `NFR-RELIABILITY-015`–`024`).

## Decision

- **What an update adds, and nothing else.** The server applies an update in
  one Yrs transaction and stores and relays that transaction's own update:
  the items it integrated and the deletions it made, as Yrs reports them to
  `observe_update_v1`. It never stores or relays a state-vector diff of the
  document. The shared core's `take_update` returns the merge of the
  updates of the transactions since the last take, so a local write carries
  only its own deletions.
- **A replay is answered, not stored.** When that transaction adds nothing
  (a replay of updates the server holds, or an empty update), the server
  answers `update_ack` with the document's newest event id and does not
  append, relay, count activity, or change the last editor. The client
  settles the update as stored, which it is.
- **Missing predecessors are a refusal for now.** An update that depends on
  changes the server does not hold is refused with `retry: true`, and
  nothing of it is stored. It says nothing final about the update: if the
  predecessor is stored later, the update applies; if the predecessor is
  refused finally, the device already discards every later record of the
  document with it (DR-0051). The server keeps refusing updates with
  missing predecessors rather than parking them as Yrs would: in a
  client-server topology nothing legitimate needs parking, a parked update
  would ride along in every later encoding, and Yrs' pending handling still
  has open bugs.
- **No pending data in a stored state.** Loading a document drops any
  pending data its stored state carries and logs it, so no snapshot or
  update carries pending data, and an update is refused whenever the
  document has missing updates after applying it.
- **Refuse before letting go when possible.** The cache decodes an update
  and checks it for skipped clocks of a known client (its lower state vector
  against the document's) while the document is still in its slot. Only an
  update that passes takes the document out; a refusal after applying still
  lets go of it, as DR-0050 requires.
- **One CRDT client for the server's own edits.** A WebSocket command edits
  the cached document itself, under the document's lock, and stores that
  transaction's update. The server's edits to a document share the client
  id of the copy in memory until the server lets go of it; a reload makes a
  new random id, so no clock is ever reused.
- **One encoding of a hot document for every session.** The cache already
  holds one copy of a document for all sessions, and a stored update's
  frames are encoded once for all subscribers (`NFR-WS-002`). A read no
  longer builds and validates a copy of its own: it takes the cached copy's
  encoded state, which the cache keeps until the document next changes, so
  the sessions that subscribe or resync meanwhile (a reconnect after a
  restart, a page many people open) share one encoding and one allocation.
  A reader that needs values builds a document from that state on demand.
- **Read before decoded.** `src/update_skim.rs` reads a client's update
  with loops and explicit stacks before the Yrs decoder sees it, mirroring
  the Yrs 0.28.2 decoder byte for byte. It refuses a value nested more than
  32 lists or maps deep, content the product never writes (sub-documents,
  hooks, an item placed by itself, a clock past the largest), and shared
  types that nest more than 100 deep among themselves, counted through
  parents and through the siblings an item is placed beside. After the
  update is applied, the depth of the types it attached to, which the
  commit lists with their ancestors, is added: more than 100 in all is
  refused and the copy let go of. The recursion Yrs and the validation make
  over values and shared types is therefore bounded by those two limits
  (embedded values and formats travel as JSON text, which `serde_json`
  bounds at 128). A client listed twice in one update is refused, since Yrs
  would integrate the same clock twice. The update id comes from the same
  reading, without the pass that lists every item, so naming an update no
  longer decodes it and keeps nothing per item for bytes nobody vouched for;
  the ranges the reader found must equal the ones the Yrs decoder then
  finds, or the update is refused: the checks hold only if both read the
  same update. State the server stored itself is decoded without the
  reader.
- **A failing library is one refused update.** Decoding and applying a
  client's update run under `catch_unwind`. A panic refuses the update
  finally; the transaction and the copy it held are left behind, never
  dropped, because dropping a transaction commits it; the cache reloads the
  document from storage on its next use. Yrs is built with overflow checks
  in release, so arithmetic that wraps panics instead of going on.
- **A document stays sendable.** The server refuses finally an update or a
  command that would make the document's state larger than the largest
  update it can send. The cache keeps an upper bound of each cached
  document's size: the size last measured (a read's encoding, or the
  snapshot a write-back stored) plus 32 times the bytes of the changes
  stored since, because a deletion of two bytes can split one item into
  three, each with a header of its own. It encodes the document to measure
  it only when that bound crosses the limit.
- **The listing projection follows the properties.** The JSONB projection
  of a document's properties is rebuilt and written only when a change
  touched the `properties` root, a value nested in a property included;
  typing and section edits leave the stored one.
- **The device sends oldest first.** An update names the items it was made
  next to, so the server can only store it after its predecessors. The hub
  sends an update of a document only when every older unanswered update of
  that document is awaiting its answer on the connection. When older ones
  are not (after a reconnect, when a creation queue has just emptied, or
  another tab showed them here before sending them), it sends those first,
  oldest first, then the new one; a repeat the server already holds costs
  one acknowledgement and stores nothing. It holds the new update instead
  while the device's stored updates of the document are unread, while an
  update refused for now waits for its retry, or before the device owner is
  confirmed; the next replay sends everything, oldest first, from the hub's
  own list of unanswered updates, so an update whose record is still being
  written is not skipped. Holding an update for unread stored ones starts
  the read itself, so it never waits on a replay that does not come. The page flushes typing it was still coalescing
  before it sends a structural change made after it.

## Consequences

- **Positive** — A log row and a relayed frame are as large as the change
  they carry; subscribers no longer pay for the document's history on every
  keystroke. Replays cost no storage, relays, or activity. A transient
  failure no longer turns the edits after it into lost edits. Garbage bytes
  no longer cost a reload. The server's own edits no longer grow the state
  vector per command. Every stored document can be subscribed to.
- **Negative** — A record whose predecessor is lost from the device without
  a final refusal (an IndexedDB write that failed) is refused for now on
  every replay and stays on the device until the device discards it; the
  device's ordering fixes (send unanswered records of a document before any
  new one) are needed to make that rare. The size check costs an encoding
  of the document when an update could cross the limit.
- **Negative (limits)** — A value may nest 32 deep and shared types 100
  deep; a deeper document cannot be stored. Documents stored before the
  limits were not scanned. The reader mirrors one Yrs release: an upgrade
  of Yrs must keep its tests passing (the ranges it reads against the Yrs
  decoder's, and the id against Yjs `parseUpdateMeta`), and a mismatch at
  run time refuses the update and logs an error rather than letting it
  through. A panic leaves that copy of the document allocated.
- **Invariants** — A stored or relayed update holds only what it added
  (`NFR-RELIABILITY-015`). One answer per update, in order, and only a
  durable answer settles a record (`FR-COLLAB-018`); a replay is answered
  without being stored (`FR-COLLAB-020`); missing predecessors are retryable
  (`FR-COLLAB-021`); a document stays sendable (`FR-COLLAB-022`). A refused
  update stores nothing (`NFR-RELIABILITY-002`); an unreadable or gapped one
  keeps the cached document (`NFR-RELIABILITY-016`); no stored state carries
  pending data (`NFR-RELIABILITY-017`); the server's own edits share one
  client per cached copy (`NFR-RELIABILITY-018`). No update is decoded
  before it is read and bounded (`NFR-RELIABILITY-022`); a panic in the
  library is a refusal, never the end of the process or a kept copy
  (`NFR-RELIABILITY-023`).
- **Follow-up** — Out of this record's scope, found by the same review:
  bind CRDT client ids to the member who first wrote them (a writer can
  currently pre-empt another writer's next clocks, and the server silently
  keeps the first content and acknowledges both); send the device's state
  vector on subscribe so the server answers a diff and the device a sync
  step of its own; refuse unknown root names and content of the wrong kind
  under a structural root; page blocks keyed by id rather than replaced by
  delete and insert; the device sending a document's unanswered records
  before any new one, and storing a record before sending it; the device's
  one-off WASM documents and per-update full backups.

## Alternatives considered

- **A patched Yrs with a depth limit** — the fix is open upstream
  (y-crdt #787) but unreleased; a fork would have to be carried and audited
  on every release. The reader is one file with tests against the real
  decoder, and goes when Yrs bounds its own recursion.
- **A larger stack for the threads that decode** — an update of the largest
  size the server accepts can nest values tens of millions deep; no stack is
  large enough, and an overflow cannot be caught.

- **Store the client's bytes** — smallest change, but it stores items the
  server already had when an update partly repeats earlier ones, and gives
  no cheap way to tell a replay. The transaction's own update is exactly
  what changed.
- **`diffUpdate` of the client's bytes against the state before** — keeps
  only the update's own deletions, but decodes the update a second time on
  every keystroke; the transaction already knows the answer.
- **Park updates with missing predecessors, as Yrs does by default** — the
  server would store data nobody can see and carry it in every encoding, and
  could not tell the client whether its update was stored.
- **Keep missing predecessors final** — keeps the device's rollback simple,
  but turns every transient refusal into the loss of every later edit.
- **A fixed client id for the server** — two processes, or a reload that
  lost clocks, would author different items under the same id, which Yrs
  silently drops. A random id per loaded copy cannot collide that way.

## Code anchors

- `src/update_skim.rs` — the reader, its limits, and the update id.
- `Cargo.toml` — `[profile.release.package.yrs] overflow-checks`.
- `src/crdt.rs` — `apply_update_and_encode_delta` (the transaction's own
  update, no-op detection, the missing-predecessor refusal), `restore`
  (pending data dropped), the update recorder behind the WASM `take_update`.
- `src/adapters/document_cache.rs` — `append_once` (decode and gap check
  before taking the document out, no append for a no-op), WebSocket
  commands applied to the cached document, the size check.
- `src/controller/ws_session.rs`, `src/controller/ws_protocol.rs`,
  `src/ports/error.rs` — the answer to a no-op and the retryable
  classification of missing predecessors.
- `web/src/lib/api/socket.ts` (`DocumentHub.sendUpdate`, `sendUnanswered`,
  `DocumentSocket.sendPending`), `web/src/lib/app/pageDocument.svelte.ts`
  (`sendPageUpdate`) — unanswered updates sent oldest first.
- `src/crdt.rs`, `src/adapters/document_cache.rs`, and
  `src/controller/tests.rs` tests tagged with the requirement IDs above —
  evidence.
