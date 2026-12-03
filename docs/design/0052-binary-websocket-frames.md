# DR-0052: Binary WebSocket frames, laid out for encode and decode time

Status: accepted (2026-12-03); amended by DR-0058 (2026-12-03): wire version
2 (`subscribe.state_vector`, `subscribed.since`), and the editor's schema is
part of the wire version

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

With the generated codecs of this record, measured the same way: decoding
`update_ack`, `subscribed`, a `section_event`, or `error` takes 150–250 ns
against 320–460 ns for `JSON.parse`, and an awareness message 110 ns
against 1.4 µs; sending an awareness update takes 57 ns against 6.2 µs, and
a `subscribe` 104 ns against 0.43 µs for `JSON.stringify`.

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
little-endian integers, 16-byte ids, and length-prefixed UTF-8 strings
([`websocket.spec.md`](../../src/controller/websocket.spec.md), `FR-WS`).

- **One protocol definition, generated codecs.**
  [`websocket.protocol`](../../src/controller/websocket.protocol) defines
  every message, its tag, and its typed fields, including the Rust type each
  field maps to (`id<DocumentId>`, `json<BTreeMap<…>>`, an extern struct
  such as `crate::auth::AccessRelation`). `scripts/wire-codegen.mjs`, a
  dependency-free script, writes from it the Rust message types and codec
  (`ws_messages.rs`), the browser's (`wire.ts`), and each side's other
  direction for tests (`cfg(test)` in Rust, `web/src/test/wireCodec.ts`).
  The serde shape of the Rust types is the object shape the browser
  decodes into, so tests on both sides read and write messages the same
  way. Server messages also get writers that take borrowed fields, so a
  relay encodes from shared data without cloning it. `make wire-check`
  fails the gate when a generated file is stale.
- **Hand-written primitives.** The field readers and writers the generated
  code calls are small and hand-tuned: `ws_codec.rs` and `wireRuntime.ts`.
  The browser caches document id strings by their bytes, reads and writes
  short ASCII without a `TextDecoder` or `encodeInto` call, writes every
  frame into one reused buffer (a view of part of a fresh small typed array
  costs V8 about 0.7 µs, more than the message), and hands `WebSocket.send`,
  which copies, a view of that buffer instead of bytes of its own. The
  browser decodes without the WASM module.
- **Shared vectors.** A Rust test writes one vector file of frames for every
  message, and the browser's codec is tested against the same file; the
  test refuses a new layout under an unchanged version.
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
- **Negative** — tabs opened before this change send no wire version: they
  are closed with `4426`, which they do not know, and retry until reloaded
  by hand (this release starts from empty data, so nothing is migrated);
  a stored update's frames are kept with it for as long as the relay holds
  it, up to twice its size again; frames are no longer readable in browser
  developer tools;
  the generator is code of our own to maintain, and generating needs
  `rustfmt` and the web app's Biome installed; a deployment that changes the
  wire version reloads every open tab when it reconnects; section values and
  the `define_shape` sections stay JSON text inside the frame, since they are
  arbitrary JSON.
- **Invariants** — every frame is binary; the generated files are never
  edited by hand (`NFR-WS-003`); both codecs match
  `web/src/lib/api/wire.vectors.json`, and any change to the layout raises
  `version` in `websocket.protocol` (`FR-WS-001`, `NFR-WS-001`); update
  answers and their order are unchanged (`FR-COLLAB-018`).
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
- **Bebop** (`bebopc` 3.2.3: Rust and TypeScript from one schema, built for
  speed) — measured on the same messages in V8, its decoder took 290 ns for
  `update_ack` against 193 ns here, 445 against 256 for `document_event`,
  218 against 110 for awareness, and 26.4 against 18.8 µs for an access
  snapshot. Its `int64` is a `bigint` in TypeScript, its `guid` uses the
  .NET byte order rather than the UUID order the server stores, its compiler
  is a .NET binary in the build, and its last release is from September
  2025.
- **Typical** (Rust and TypeScript, built for schema evolution) — every
  integer is a `bigint` and every bytes field a fresh `ArrayBuffer` in
  TypeScript; its decoder took 7.6 µs for `update_ack` and 516 µs for an
  access snapshot, 25 to 40 times this one.
- **FlatBuffers or Cap'n Proto compilers, Protocol Buffers** — see above:
  accessor objects or decoders no faster than `JSON.parse`, plus a schema
  compiler in the build. A dependency-free generator of our own (under 900
  lines) emits code tuned for these messages that passes `clippy::pedantic`
  and Biome as it is.
- **Hand-written codecs on both sides, checked by the vectors** — the first
  version of this record: as fast, but every protocol change meant editing
  four codecs (two directions, two languages) by hand.
- **FlatBuffers or Cap'n Proto** — zero-copy reads do not help small control
  messages or opaque Yjs bytes, and their JavaScript accessors are slower to
  read than plain objects.
- **permessage-deflate or compressing large frames** — saves bytes at the
  cost of encode and decode time; tungstenite 0.29 does not support the
  extension either.

## Code anchors

- `src/controller/websocket.protocol` — the protocol definition;
  `scripts/wire-codegen.mjs` — the generator (`make wire`,
  `make wire-check`).
- `src/controller/ws_messages.rs`, `web/src/lib/api/wire.ts`,
  `web/src/test/wireCodec.ts` — generated codecs.
- `src/controller/ws_codec.rs`, `web/src/lib/api/wireRuntime.ts` — field
  primitives.
- `src/controller/ws_protocol.rs` — frames, chunking, and the vector test
  `wire_vectors_match_the_shared_file`.
- `src/controller/ws_session.rs` — the version check, frame dispatch, batched
  subscription replies and relays.
- `src/controller/events.rs` — updates and awareness encoded once per relay.
- `src/controller/awareness.rs` — awareness entries read from raw bytes.
- `web/src/lib/api/wire.test.ts` — the browser's codecs against
  `wire.vectors.json`.
- `web/src/lib/api/socket.ts` — frame dispatch, the version-mismatch reload.
- `src/controller/tests.rs`, `web/src/lib/api/socket.test.ts` — evidence.
