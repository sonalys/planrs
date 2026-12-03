# WebSocket Frame Protocol Specification

Status: implemented (2026-12-03)

Scope: how messages travel on the collaboration WebSocket: the version
check when it opens, the binary frame layout in both directions, chunked
updates, and which messages share a frame. What the messages mean, when
they are sent, and how updates are answered stay in `FR-COLLAB` and
`FR-SYNC`.

Implemented by: `src/controller/websocket.protocol` (the layout),
`scripts/wire-codegen.mjs` (generates `src/controller/ws_messages.rs`,
`web/src/lib/api/wire.ts`, `web/src/test/wireCodec.ts`),
`src/controller/ws_codec.rs` and `web/src/lib/api/wireRuntime.ts` (field
primitives), `src/controller/ws_protocol.rs`, `src/controller/ws_session.rs`,
`src/controller/events.rs`, `src/controller/awareness.rs`,
`web/src/lib/api/socket.ts`, `web/src/lib/api/chunks.ts`. Related specs:
[`product.spec.md`](../../docs/specs/product.spec.md) (`FR-COLLAB`,
`FR-SYNC`), [`awareness.spec.md`](../../web/src/lib/collab/awareness.spec.md)
(`FR-PRESENCE`), [`session.spec.md`](../../web/src/lib/app/session.spec.md)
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
