# DR-0052: Binary WebSocket frames, laid out for encode and decode time

Status: accepted (2026-12-03)

## Context

The collaboration socket (DR-0004) carried Yrs updates as binary frames, a
16-byte document id followed by the update, and every other message as a
JSON text frame. Awareness, the most frequent message (up to 20 per second
per member on a canvas), was the Yjs awareness encoding in base64 inside
JSON: the browser base64-encoded it on every caret or pointer move, the
server base64-decoded it to read the clients it lists (DR-0036), and every
receiver parsed the JSON and decoded the base64 again.

The goal of this record is the time spent encoding and decoding messages,
not their size. Measured in V8 on representative traffic (best of five
runs):

| Path | JSON today | Binary |
| --- | --- | --- |
| Decode an awareness message | 1.4–1.8 µs | 0.19 µs |
| Encode an awareness message | 6.6 µs | 0.65 µs |
| Decode `update_ack`, `subscribed`, `error` | 0.32–0.48 µs | 0.16–0.33 µs |
| Document id bytes to string, per update frame | 1.1 µs | 0.08 µs |
| Decode a postcard message through WASM and `serde-wasm-bindgen` | — | 0.7–1.1 µs |
| Log text built per open socket for one `section_event`, 40 sockets | 14 µs | — |

On the server, encoding a message with `serde_json` took 80 ns–6.4 µs
against 57 ns–1 µs for a binary encoder, and each message relayed to a
document's subscribers was serialized, and its update copied, once per
subscriber.

Server and browser are deployed together, and the browser can be made to
reload when they differ, so the protocol needs no compatibility between
versions.

## Decision

Every WebSocket message in both directions is binary. A frame holds one or
more messages, each starting with a one-byte tag, laid out with fixed-width
little-endian integers, 16-byte ids, and length-prefixed UTF-8 strings. The
layout is specified in
[`websocket.spec.md`](../../src/controller/websocket.spec.md) (`FR-WS`).

- **Hand-written codecs on both sides.** The server encodes and decodes in
  `src/controller/ws_protocol.rs`; the browser in
  `web/src/lib/api/wire.ts`, without the WASM module. A Rust test writes one
  vector file of frames, and the browser codec is tested against the same
  file, so the two cannot drift silently.
- **Updates and awareness are raw bytes.** No base64 anywhere on the socket;
  the server reads awareness entries from the bytes it relays.
- **One frame per burst.** A subscription's acknowledgement travels with its
  first state or section values, a `document` event with its update, and the
  section events of one stored update together, so the browser handles one
  message event instead of several.
- **Encoded once per relay.** A stored update's frames for `stream` and
  `document` subscribers, and an awareness frame, are encoded once and shared
  by every subscriber's connection.
- **Lockstep versions.** The browser connects with its wire version
  (`/api/ws?wire=N`). On a missing or different version the server closes the
  connection with code `4426`, and the browser reloads once to load the
  version the server speaks.
- **No compression.** Compressing large states would cut their size by about
  2.5 times but costs about 3 ms to compress on the server and 1.2 ms to
  inflate in the browser for a 250 KB page state; time, not size, is the goal.
- **The socket's debug log is removed.** Nothing read it, and building its
  text cost more than parsing the messages.

## Consequences

- **Positive** — awareness and every control message cost less to encode and
  decode on both sides; relays to many subscribers encode once; fewer frames
  per subscription and per `document` event; no text decoding of frames in
  the browser.
- **Negative** — frames are no longer readable in browser developer tools;
  each side has a hand-written codec to keep in step with the other (the
  shared vectors catch a mismatch); a deployment that changes the wire
  version reloads every open tab when it reconnects; section values and the
  `define_shape` sections stay JSON text inside the frame, since they are
  arbitrary JSON.
- **Invariants** — every frame is binary; `WIRE_VERSION` is the same constant
  in `ws_protocol.rs` and `wire.ts`, and both codecs match
  `web/src/lib/api/wire.vectors.json`; any change to the layout raises the
  version (`FR-WS-001`, `NFR-WS-001`); update answers and their order are
  unchanged (`FR-COLLAB-018`).
- **Follow-up** — none required. Compression can be reconsidered if page
  states grow large enough that transfer time dominates.

## Alternatives considered

- **Keep JSON, fix only awareness** — rejected: control messages still pay a
  text decode and a JSON parse per frame, and the server still spends more on
  `serde_json` than on a binary encoder.
- **postcard through `serde`, decoded in the WASM core** — the shared Rust
  types are attractive, but building the JS object across the WASM boundary
  made decoding 2–3 times slower than `JSON.parse`, and message handling would
  have to wait for the WASM module to load.
- **postcard with a hand-written browser decoder** — about as fast as the
  chosen layout, but varints are slower to read in JavaScript than fixed-width
  fields, and the message types would need a second, non-JSON serde shape on
  the server.
- **MessagePack or CBOR** — self-describing, but the JavaScript decoders were
  slower than `JSON.parse` on large messages (42 µs against 17 µs for an
  access snapshot) and add a dependency.
- **Protocol Buffers** — compact and generated on both sides, but adds a
  schema compiler and generated code to the build, its JavaScript decoder was
  no faster than `JSON.parse`, and its main benefit, compatibility between
  versions, is not needed.
- **FlatBuffers or Cap'n Proto** — zero-copy reads do not help small control
  messages or opaque Yjs bytes, and their JavaScript accessors are slower to
  read than plain objects.
- **permessage-deflate or compressing large frames** — saves bytes at the
  cost of encode and decode time; tungstenite 0.29 does not support the
  extension either.

## Code anchors

- `src/controller/ws_protocol.rs` — `WIRE_VERSION`, the frame codec, chunking,
  and the vector test `wire_vectors_match_the_shared_file`.
- `src/controller/ws_session.rs` — the version check, frame dispatch, batched
  subscription replies and relays.
- `src/controller/events.rs` — updates and awareness encoded once per relay.
- `src/controller/awareness.rs` — awareness entries read from raw bytes.
- `web/src/lib/api/wire.ts` — the browser codec; `wire.test.ts` checks it
  against `wire.vectors.json`.
- `web/src/lib/api/socket.ts` — frame dispatch, the version-mismatch reload.
- `src/controller/tests.rs`, `web/src/lib/api/socket.test.ts` — evidence.
