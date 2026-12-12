# WebSocket Frame Protocol Specification

Status: implemented (2026-12-08)

Scope: how messages travel on the collaboration WebSocket: the version
check when it opens, the binary frame layout in both directions, chunked
updates, which messages share a frame, and what opening a page costs in
frames and storage reads. What the messages mean, when they are sent, and
how updates are answered stay in `FR-COLLAB` and `FR-SYNC`.

Implemented by: `src/controller/websocket.protocol` (the layout),
`scripts/wire-codegen.mjs` (generates `src/controller/ws_messages.rs`,
`web/src/lib/api/wire.ts`, `web/src/test/wireCodec.ts`),
`src/controller/ws_codec.rs` and `web/src/lib/api/wireRuntime.ts` (field
primitives), `src/controller/ws_protocol.rs`, `src/controller/ws_session.rs` (`src/controller/ws_session/{subscribe,writes}.rs`),
`src/controller/events.rs`, `src/controller/awareness.rs`,
`web/src/lib/api/socket.ts` (`web/src/lib/api/{socketTransport,socketReplay}.ts`), `web/src/lib/api/chunks.ts`; batched
subscriptions (DR-0053): `src/controller/access.rs`,
`src/ports/repository.rs` (`src/ports/repository/documents.rs`), `src/adapters/postgres.rs` (`src/adapters/postgres/documents.rs`),
`src/adapters/document_cache.rs`, `web/src/lib/app/page/blockChecklists.svelte.ts`,
`web/src/lib/app/core/offline.svelte.ts`. Related specs:
[`product.spec.md`](../../docs/specs/product.spec.md) (`FR-COLLAB`,
`FR-SYNC`), [`awareness.spec.md`](../../web/src/lib/collab/awareness.spec.md)
(`FR-PRESENCE`), [`session.spec.md`](../../web/src/lib/app/core/session.spec.md)
(`FR-SESSION`).

## Context

One WebSocket carries document updates, awareness, document events, and
access snapshots (DR-0004). Its frames are binary and laid out for the time
it takes to encode and decode them, not for their size (DR-0052). Server and
browser are deployed together and always speak the same version.

## Actors

- **Browser** — the web client's socket hub (`socket.ts`).
- **Server** — the `/api/ws` handler.

## Definitions

- **Frame** — one WebSocket message. It holds one or more **messages**,
  read in order until the frame ends.
- **Wire version** — the number both sides give the layout below. Any change
  to the layout raises it.

## Wire format

The layout is defined once, in
[`websocket.protocol`](websocket.protocol): every message of each
direction, its one-byte tag, and its typed fields, with the encoding of each
field type in its header. Both codecs are generated from it
(`scripts/wire-codegen.mjs`, `make wire`). In short:

- Every field is little-endian, with no padding. A message is its tag, then
  its fields in order; a frame holds one or more messages.
- Integers are fixed-width (`u8`, `u32`, `i64` within ±2^53); a document or
  user id is its 16 UUID bytes; text and bytes are a `u32` length, then the
  UTF-8 or the bytes; arbitrary JSON values (section values, shapes) are
  JSON text; an optional field is a `u8` presence byte, then the field.
- Tags start at 1; 0 is reserved.

A `YRSCHNK1` chunk is the 8 bytes `YRSCHNK1`, a 16-byte transfer id, then
big-endian `u32` chunk index, `u32` chunk count, and `u64` total length,
then the chunk's bytes.

## Functional requirements

### Opening the connection

- **FR-WS-001** The browser shall open the WebSocket at `/api/ws` with the
  wire version it speaks in the `wire` query parameter.
- **FR-WS-002** When the `wire` parameter is missing or names another
  version, the server shall close the connection with code `4426` without
  reading or sending any message.
- **FR-WS-003** When the server closes the connection with code `4426`, the
  browser shall reload the app to load the version the server speaks; when
  it already reloaded for this in the last minute, it shall instead stay
  offline and stop reconnecting until the app is reloaded.

### Frames

- **FR-WS-004** Every message in both directions shall travel in a binary
  frame laid out as `websocket.protocol` defines it (see "Wire format"), and the receiver shall handle the
  messages of a frame in the order they appear.
- **FR-WS-005** When the server receives a text frame or a message it cannot
  read, it shall answer with an `error` message without a document, skip
  the rest of that frame, and keep the connection and its subscriptions
  open.
- **FR-WS-011** When the browser cannot read a frame from the server, it
  shall report the error to its subscribers and handle none of that frame's
  messages.
- **FR-WS-012** When a subscriber fails while the browser handles one
  message of a frame, the browser shall still handle the frame's later
  messages.
- **FR-WS-006** Document updates and awareness updates shall travel as raw
  bytes inside their messages, never in a text encoding.
- **FR-WS-007** An update over 256 KiB shall travel as `YRSCHNK1` chunks of
  256 KiB, each in its own `update` message, in both directions.

### Messages that share a frame

- **FR-WS-008** The server shall send a subscription's `subscribed` message
  in the same frame as its first state (`stream` and `document` modes) or its
  section values (`sections` mode); for a state over 256 KiB, that frame
  holds the state's first chunk.
- **FR-WS-009** The server shall send a `document` subscriber's
  `document_event` in the same frame as the update it announces, or as that
  update's first chunk.
- **FR-WS-010** The server shall send the section events that one stored
  update causes for a `sections` subscriber in one frame.

### Messages sent together

- **FR-WS-013** The browser shall send the `subscribe`, `unsubscribe`,
  `awareness_request`, and `get_section` messages that its subscribers make
  in one synchronous step together, in the order they were made, in as few
  frames as fit the server's frame limit (`DR-0053`).
- **FR-WS-014** Before the browser sends an `update`, `awareness`,
  `set_section`, or `define_shape` message, it shall send the messages it
  holds under `FR-WS-013`, so the server reads every message in the order the
  browser made it.
- **FR-WS-015** When a frame holds consecutive `subscribe` messages, the
  server shall send their acknowledgements, first states, section values,
  and errors in shared frames instead of in frames of their own; a state over
  256 KiB still travels in chunks of its own (`FR-WS-007`).
- **FR-WS-016** A change to the editor's document schema shall raise the
  wire version, so a browser running an older schema is disconnected and
  reloads (`FR-WS-002`, `FR-WS-003`) before it can open a document written
  with the newer one (DR-0058).
- **FR-WS-017** (DR-0068) A change to how documents are stored
  (a root added or renamed, a value moved from one root to another, or the
  rich-text format's vocabulary changed) shall raise the wire version, so a
  browser that stores documents the older way is disconnected and reloads
  (`FR-WS-002`, `FR-WS-003`) before it can write one.

## Non-functional requirements

- **NFR-WS-001** The server and browser codecs shall encode and decode every
  message exactly as the shared vector file
  `web/src/lib/api/wire.vectors.json` does, and both shall declare the wire
  version that file names. Measured by the vector tests on both sides.
- **NFR-WS-002** The server shall encode a stored update's frames for
  `stream` and `document` subscribers, and each awareness update it relays,
  once per relay, not once per subscriber.
- **NFR-WS-003** The server's and the browser's codecs shall be generated
  from the one protocol definition, and the check gate shall fail when a
  generated codec differs from what the definition produces. Measured by
  `make wire-check` (in `make check` and CI).
- **NFR-WS-004** The number of frames the browser sends to open a page shall
  not grow with the number of its table rows, or the documents those link
  to, up to the frame limit (about 3,000 subscriptions in one frame). It
  grows only with how many link levels the page has: the page, the
  documents its blocks name, and the documents those name (`DR-0053`).
  *Its clause on checklist entries, and the access model that decided a
  checklist's document entries at once, are withdrawn with `FR-CHECK-089`
  (DR-0068 package 6a-1b): no entry is a document left, so a checklist's
  entries come with its page and open no subscription.*
- **NFR-WS-005** For the consecutive `subscribe` messages of one frame, the
  server shall read the documents' summaries, the member's grants, the
  documents' ancestors, and the documents themselves with a number of
  storage queries that does not grow with how many subscriptions the frame
  holds, up to 256 of them; it grows only with the depth of the deepest
  ancestor chain. A longer run is answered 256 at a time, each batch's
  answers sent before the next batch is read.

## Out of scope

- Subscription modes, write gating, and update answers: `FR-COLLAB` in
  [`product.spec.md`](../../docs/specs/product.spec.md).
- Pending updates, replay, and rollback: `FR-SYNC`.
- Awareness content and presence: `FR-PRESENCE` in
  [`awareness.spec.md`](../../web/src/lib/collab/awareness.spec.md).

## Acceptance criteria

- `FR-WS-001`, `FR-WS-003` — `web/src/lib/api/socketReconnect.test.ts`: the
  socket URL carries the wire version; a `4426` close reloads once and a
  second one within a minute stops reconnecting.
- `FR-WS-002` — `websocket_with_another_wire_version_is_closed` in
  `src/controller/tests.rs`; `the_wire_version_is_the_first_wire_parameter`
  in `src/controller/ws_session.rs`.
- `FR-WS-004`, `FR-WS-006`, `NFR-WS-001` — `wire_vectors_match_the_shared_file`
  in `src/controller/ws_protocol.rs` and `web/src/lib/api/wire.test.ts`
  (every message of both directions against `wire.vectors.json`, and the
  writer growing past its capacity hint); the router
  WebSocket tests in `src/controller/tests.rs` and the socket suites in
  `web/src/lib/api/socket.test.ts` exchange every message through the codecs.
- `FR-WS-005` — `malformed_frames_get_an_error_and_keep_the_connection` in
  `src/controller/tests.rs`; `a_frame_is_read_until_its_first_unreadable_message`
  in `src/controller/ws_protocol.rs`.
- `FR-WS-011`, `FR-WS-012` — `web/src/lib/api/socket.test.ts`: an unreadable
  frame reaches `onError` and nothing else; the state that shares a frame
  with an acknowledgement whose subscriber failed is still installed.
  `wire.test.ts` refuses frames that end early, unknown tags, and flags
  other than 0 and 1.
- `FR-WS-007` — the chunked cases of `binary_updates_get_one_answer_each_in_order`
  in `src/controller/tests.rs`; `web/src/lib/api/socket.test.ts` chunked
  state and update cases.
- `FR-WS-008`–`FR-WS-010` — `subscription_replies_and_relays_share_frames` in
  `src/controller/tests.rs`.
- `NFR-WS-002` — `relay_frames_are_encoded_once` in
  `src/controller/events.rs`.
- `NFR-WS-003` — `make wire-check` (`scripts/wire-codegen.mjs --check`), run
  by `make check` and the web CI job; the vector tests on both sides check
  the generated codecs byte for byte.
- `FR-WS-013`, `FR-WS-014` — the "messages sent together" suite of
  `web/src/lib/api/socket.test.ts`: 300 subscriptions made in one step go in
  one frame, in order, and none before the step ends; 50 unsubscriptions go
  in one frame; an `awareness` message made after a held `subscribe` goes
  after it; after a reconnect every subscription goes in one frame and
  nothing held for the old connection is sent. `web/src/lib/api/wire.test.ts`:
  `sendClientMessages` fills frames up to the limit, in order, and gives a
  message over the limit a frame of its own.
- `FR-WS-016` — `web/src/lib/editor/schemaFingerprint.test.ts`: the
  fingerprint of the editor's schema equals the last entry of
  `schemaFingerprint.json`, whose wire versions strictly increase and end
  at the version the build speaks, so a changed schema cannot be recorded
  without a higher wire version.
- `FR-WS-017` (DR-0068, accepted with package 5 step 5d-2; DR-0096 wire 8;
  DR-0100 wire 9; DR-0103 wire 10): adding `none` / `inherit = none`
  permission relations raises the wire version to 10; `wire.vectors.json` and
  the codecs are regenerated (`make wire-check`), `schemaFingerprint.test.ts`
  ("matches the last recorded wire version" and the wire-10 layout bump check)
  holds the editor's schema to the wire-10 entry, and `socketReconnect.test.ts`
  reloads a browser speaking another version. No layout manifest is kept: the
  user decided legacy data is reseeded, and a change of the vocabulary changes
  the editor's schema, which the fingerprint covers (DR-0068, "Settled with
  package 5 step 5d-2").
- `FR-WS-015` — `subscriptions_in_one_frame_are_answered_together`,
  `a_document_that_does_not_decode_fails_alone_in_a_frame_of_subscriptions`,
  and `a_frame_of_more_subscriptions_than_a_batch_is_answered_a_batch_at_a_time`
  in `src/controller/tests.rs` (`src/controller/tests/websocket_framing.rs`); `a_document_that_does_not_decode_fails_alone_in_a_batch`
  in `src/adapters/document_cache/tests.rs`; the undecodable row of
  `summaries_and_documents_are_read_as_a_batch` in `tests/postgres_repository.rs` (`tests/postgres_repository/documents_cache.rs`).
- `NFR-WS-004` — `web/src/lib/app/core/offline.svelte.test.ts` (`FR-SYNC-042`), and the
  "messages sent together" suite above; verified in the running app on a page
  with a 300-entry checklist and a 200-row table (DR-0053 has the numbers).
- `NFR-WS-005` — `a_frame_of_subscriptions_reads_storage_a_fixed_number_of_times`
  in `src/controller/tests.rs` (`src/controller/tests/websocket_framing.rs`); `load_many` in the unit tests of
  `src/adapters/document_cache/tests.rs`; the batch reads in
  `tests/postgres_repository.rs` (`tests/postgres_repository/documents_cache.rs`, PostgreSQL only).
