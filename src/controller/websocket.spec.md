# WebSocket Frame Protocol Specification

Status: implemented (2026-12-03)

Scope: how messages travel on the collaboration WebSocket: the version
check when it opens, the binary frame layout in both directions, chunked
updates, and which messages share a frame. What the messages mean, when
they are sent, and how updates are answered stay in `FR-COLLAB` and
`FR-SYNC`.

Implemented by: `src/controller/ws_protocol.rs`, `src/controller/ws_session.rs`,
`src/controller/events.rs`, `src/controller/awareness.rs`,
`web/src/lib/api/wire.ts`, `web/src/lib/api/socket.ts`,
`web/src/lib/api/chunks.ts`. Related specs:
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

Wire version: **1**.

Every field is little-endian. A message starts with a one-byte tag; its
fields follow with no padding.

| Field type | Encoding |
| --- | --- |
| `u8`, `bool` | 1 byte; a `bool` is `0` or `1` |
| `u32` | 4 bytes |
| `i64` | 8 bytes, two's complement; values stay within ±2^53 |
| `id` | 16 bytes, the UUID in its standard byte order |
| `str` | `u32` byte length, then UTF-8 |
| `bytes` | `u32` length, then the bytes |
| `json` | a `str` holding JSON text |
| `opt<T>` | `u8` `0` (absent) or `1` followed by `T` |
| `list<T>` | `u32` count, then each `T` |
| `mode` | `u8` `0` stream, `1` document, `2` sections; for sections, a `list<str>` of section names follows |

Browser to server:

| Tag | Message | Fields |
| --- | --- | --- |
| 1 | update | `id` document, `bytes` update or `YRSCHNK1` chunk |
| 2 | awareness | `id` document, `bytes` Yjs awareness update |
| 3 | subscribe | `id` document, `mode` |
| 4 | unsubscribe | `id` document, `mode` |
| 5 | awareness_request | `id` document |
| 6 | get_section | `id` document, `str` section |
| 7 | set_section | `id` document, `str` section, `json` value |
| 8 | define_shape | `id` document, `str` name, `json` sections (an object of section name to type) |

Server to browser:

| Tag | Message | Fields |
| --- | --- | --- |
| 1 | update | `id` document, `bytes` update or `YRSCHNK1` chunk |
| 2 | awareness | `id` document, `bytes` Yjs awareness update |
| 3 | subscribed | `id` document, `u8` scope (as in `mode`), `i64` last event id, `opt<list<str>>` sections |
| 4 | document_event | `id` document, `i64` event id, `opt<id>` actor, `opt<str>` RFC 3339 time, `bool` resync |
| 5 | section_event | `id` document, `i64` event id, `str` section, `opt<json>` value (absent: the section is absent) |
| 6 | section | `id` document, `str` section, `opt<json>` value |
| 7 | update_ack | `id` document, `str` update id, `i64` event id |
| 8 | update_rejected | `id` document, `opt<str>` update id, `str` message, `bool` retry |
| 9 | awareness_request | `id` document |
| 10 | access_changed | `list` of `str` subject, `str` object type, `str` object id, `str` relation |
| 11 | error | `opt<id>` document, `str` message |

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
  frame laid out as in "Wire format", and the receiver shall handle the
  messages of a frame in the order they appear.
- **FR-WS-005** When the server receives a text frame or a message it cannot
  read, it shall answer with an `error` message without a document, skip
  the rest of that frame, and keep the connection and its subscriptions
  open.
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
  `src/controller/tests.rs`.
- `FR-WS-004`, `FR-WS-006`, `NFR-WS-001` — `wire_vectors_match_the_shared_file`
  in `src/controller/ws_protocol.rs` and `web/src/lib/api/wire.test.ts`
  (every message of both directions against `wire.vectors.json`); the router
  WebSocket tests in `src/controller/tests.rs` and the socket suites in
  `web/src/lib/api/socket.test.ts` exchange every message through the codecs.
- `FR-WS-005` — `malformed_frames_get_an_error_and_keep_the_connection` in
  `src/controller/tests.rs`.
- `FR-WS-007` — the chunked cases of `binary_updates_get_one_answer_each_in_order`
  in `src/controller/tests.rs`; `web/src/lib/api/socket.test.ts` chunked
  state and update cases.
- `FR-WS-008`–`FR-WS-010` — `subscription_replies_and_relays_share_frames` in
  `src/controller/tests.rs`.
- `NFR-WS-002` — `relay_frames_are_encoded_once` in
  `src/controller/events.rs`.
