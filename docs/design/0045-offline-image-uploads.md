# DR-0045: Offline image uploads through a pending blob document

Status: accepted (2026-12-02); amends the "online-only" consequence of
DR-0042

## Context

DR-0042 made blobs online-only: an upload needs the server, and an image
block is inserted only after its upload succeeds. Everything else a member
does on a page already works offline: documents are created under ids the
client chooses (DR-0022), CRDT updates and relation changes wait in the
offline outbox (DR-0005), and the session rules decide whose unsent changes
may be sent (DR-0040, `FR-SESSION`). An image pasted on a plane should behave
the same way: appear at once, survive a reload, and reach the server when
the connection returns. Collaborators who receive the page before the bytes
must be able to tell an image that is still on its way from one that is
gone or that they may not see. The behavior is specified in
[`ImageBlock.spec.md`](../../web/src/lib/components/media/ImageBlock.spec.md)
(`FR-IMAGE-012`, `FR-IMAGE-030`–`FR-IMAGE-040`) and
[`blobs.spec.md`](../../src/controller/blobs.spec.md) (`FR-BLOB-018`,
`FR-BLOB-019`, `FR-BLOB-024`, `FR-BLOB-032`).

## Decision

- **The device creates the blob document first, as a pending document.**
  An image inserted while its upload cannot reach the server gets a UUIDv7
  made on the device, and the device creates the blob document under it
  through ordinary offline document creation (DR-0022) with
  `content_type: "blob"`, the page as its one referrer, and the file's name
  and media type. That creation sits in the same outbox as the page change
  that inserts the image block, before it, so the server has the blob
  document before any collaborator receives the block.
- **Only the server sets the state.** The server accepts such a creation
  only with those properties and only when the member can write every
  referrer, and sets `state: "pending"` itself. The upload later names the
  same id; the server stores the bytes into the pending document, adds
  `path`, `sha256`, `size`, and the uploaded media type, and sets
  `state: "stored"`. A blob document is still read-only to every client
  (DR-0042): the server changes it only on an upload, a reference, or
  maintenance. An upload under an unused id still creates the document in
  one step, as before; a replay of a stored one changes nothing.
- **A pending blob answers `409`, not `404`.** `GET /api/blobs/{id}` on a
  pending document the reader can read answers `409` with `Retry-After`, so
  a reader shows "uploading" and tries again, while `404` still covers a blob
  that is missing or unreadable, which stay indistinguishable
  (`FR-DOC-006`). A pending document whose bytes never arrive is deleted
  after 30 days.
- **The bytes wait in IndexedDB.** The `planrs-offline` database gains a
  `blobs` store (database version 4) and, in version 5, an index of its
  records by `[kind, blob]`, so whether an image's upload is queued is
  answered from the index without reading its bytes; older databases are
  upgraded in place, keeping their records. A tab whose database a newer
  version upgraded cannot open it again and asks the member to reload; an
  older tab that keeps it open holds the upgrade back until it closes.
  Each record holds the blob document id, the page, the name, media type,
  size, the bytes as an `ArrayBuffer` (a `Blob` does not survive every
  IndexedDB implementation, including the one the tests run on), the device
  owner, and its place in the queue. Queued references (`PUT /api/blobs/{id}/references/{document}`)
  wait in the same store as records without bytes, so uploads and references
  keep one order. The queue drains after the document outbox, one record at
  a time, and a record is deleted only once the server confirms it. A `404`
  waits only while the blob document or page is still among the queued
  creations; after that it is a refusal. A server error is tried again
  after 5 seconds, doubling up to 5 minutes, and an answer the client cannot
  read is given up after five tries. One tab drains at a time under the Web
  Lock `planrs-blob-queue`; a tab holds `planrs-blob-prepare:<blob>` while it
  stores an image's bytes and makes its pending document, and the drain
  leaves that record until the lock is free. A `BroadcastChannel` tells the
  other tabs which image is being sent, for their labels.
- **Queued records are unsent changes.** They are counted with the document
  outbox for the sign-out warning and the ended-session screen, kept while
  the session has ended, sent only for the device owner, and deleted with the
  rest of the device data (`FR-SESSION`).
- **An image block downloads its bytes itself.** It fetches
  `/api/blobs/{id}` (an `<img>` reports no status and no progress), reads the
  stream to show progress, and shows the result through an object URL. The
  status decides the state it shows: downloading, uploading (`409`), not
  available offline, redacted (`404`), or could not be loaded with
  **Retry**. A queued image shows from the device's copy with a "waiting to
  upload" or "uploading" label.

## Consequences

- **Positive** — Images work offline like every other edit, with the same
  ordering and session guarantees. Collaborators see that an image is on its
  way instead of a missing image. The pending state is set and cleared only
  by the server, so no client can mark a blob uploaded.
- **Negative** — A pending blob document exists on the server before its
  bytes do, so readers can see "uploading" for as long as the uploading
  device stays offline after its document changes were sent, at most until
  the 30-day cleanup. A queued image takes up to 50 MiB of the device's
  storage until it is sent; a full device refuses the image. Images are
  loaded by script, so the browser's own lazy loading and image decoding
  hints are replaced by the block's own.
- **Invariants** — Only the server sets `state` (`FR-BLOB-019`). The
  device's copy of a queued image is deleted only after the server confirms
  the upload (`FR-IMAGE-032`). Queued records are never sent as another
  account (`FR-IMAGE-034`). A replayed upload never creates a second blob
  document (`FR-BLOB-018`).
- **Follow-up** — Caching uploaded images for offline display, and a way to
  retry or remove a dropped upload from the page.

## Alternatives considered

- **Let the upload create the blob document** (the first version of this
  record) — collaborators could receive the image block before the server
  knew its blob, and could not tell "still uploading" from "missing" or "not
  allowed".
- **Hold the page update until the upload succeeds** — the CRDT outbox sends
  whole document updates, and splitting out the part that adds one block
  would mean a second, image-aware outbox.
- **A client-set upload flag** — any writer could mark a blob uploaded or
  pending; the state is the server's to say.
- **Keep queued bytes in the Cache API or OPFS** — IndexedDB already holds
  the outbox and is cleared by the same sign-out path; one store keeps the
  queue's order and its deletion in one transaction.

## Code anchors

- `src/controller/documents.rs`, `src/controller/blobs.rs` — pending blob
  documents, filling them on upload, and the `409`.
- `web/src/lib/api/offline.ts` — the `blobs` store and the unsent-change
  count.
- `web/src/lib/api/blobQueue.ts` — queueing, draining, and the queued
  images' status; `web/src/lib/api/workspaceSocket.ts` — starting the drain
  after the document outbox; `web/src/lib/app/imageUpload.svelte.ts` —
  queueing on a failed connection.
- `web/src/lib/components/page/ImageBlock.svelte` — downloading, the image
  states, and showing queued images.
- `src/controller/blobs_tests.rs`, the blob queue's tests,
  `web/src/lib/api/offline.test.ts`, and `ImageBlock.test.ts` — evidence.
