# DR-0043: Offline image uploads queued on the device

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
the connection returns. The behavior is specified in
[`ImageBlock.spec.md`](../../web/src/lib/components/page/ImageBlock.spec.md)
(`FR-IMAGE-030`–`FR-IMAGE-035`) and
[`blobs.spec.md`](../../src/controller/blobs.spec.md) (`FR-BLOB-018`).

## Decision

- **The device chooses the blob document id.** Every image inserted while
  the upload cannot reach the server gets a UUIDv7 made on the device, and
  its image block names that id at once. The upload later sends it as the
  `id` query parameter. As with offline document creation (DR-0022), the
  server creates the blob document under that id, answers a replay by the
  same member with the existing document, and refuses an id that names
  anyone else's document. A replay is harmless: the bytes are deduplicated
  by their digest (DR-0042).
- **The bytes and metadata wait in IndexedDB.** The `planrs-offline`
  database gains a `blobs` store (database version 4; older databases are
  upgraded in place, and nothing in the other stores changes). Each record
  holds the blob document id, the page it was inserted in, the name, media
  type, size, the bytes as a `Blob`, the device owner, and its place in the
  queue. Queued references (`PUT /api/blobs/{id}/references/{document}`)
  wait in the same store as records without bytes, so uploads and references
  keep one order.
- **Queued images show from the device.** An image block whose blob id has a
  queued record shows an object URL of the stored bytes instead of
  `/api/blobs/{id}`, on every page of the device that shows it, after a
  reload too. Images already uploaded are not cached on the device; showing
  them offline stays out of scope.
- **The queue drains after the page changes before it.** When the
  connection returns and the device owner is confirmed (`FR-SESSION-017`),
  the app sends the document outbox first and then the blob queue, one
  record at a time, in order. A record is deleted only once the server
  confirms it. A `404` for the record's page (the page itself may still be
  queued, or may be created by a batch that has not been applied yet) keeps
  the record for a later round; any other refusal drops it with an error.
- **Queued records are unsent changes.** They are counted with the document
  outbox for the sign-out warning and the ended-session screen, kept while
  the session has ended, sent only for the device owner, and deleted with the
  rest of the device data on sign-out or when another account replaces the
  owner (`FR-SESSION`).
- **Readers wait for the bytes.** A collaborator can receive the page update
  that holds the image block before the device uploads its bytes. The block
  then shows "Image unavailable" and tries again at growing intervals while
  the page is open, so the image appears without a reload.

## Consequences

- **Positive** — Images work offline like every other edit, with the same
  ordering and session guarantees, and no new server state: a queued upload
  is an ordinary upload with an id.
- **Negative** — While an offline image is queued, collaborators may see the
  block without its image. A queued image takes up to 50 MiB of the device's
  storage until it is sent; a full device refuses the image instead of
  inserting a block it cannot keep. The image block names an id the server
  has not seen until the upload succeeds, so a dropped upload leaves a block
  that stays unavailable.
- **Invariants** — The device's copy of a queued image is deleted only after
  the server confirms the upload (`FR-IMAGE-032`). Queued records are never
  sent as another account (`FR-IMAGE-034`, `FR-SESSION-020`). A replayed
  upload never creates a second blob document (`FR-BLOB-018`).
- **Follow-up** — Caching uploaded images for offline display, and a way to
  retry or remove a dropped upload from the page.

## Alternatives considered

- **Hold the page update until the upload succeeds** — would keep
  collaborators from ever seeing a block without its image, but the CRDT
  outbox sends whole document updates, and splitting out the part that adds
  one block would mean a second, image-aware outbox.
- **Create the blob document through the offline document batch** — blob
  documents are made only by uploads (`FR-BLOB-021`), because their metadata
  describes stored bytes; a batch could not carry the bytes or prove them.
- **Keep queued bytes in the Cache API or OPFS** — IndexedDB already holds
  the outbox and is cleared by the same sign-out path; one store keeps the
  queue's order and its deletion in one transaction.

## Code anchors

- `web/src/lib/api/offline.ts` — the `blobs` store and the unsent-change
  count.
- The web module that holds and drains the blob queue, and
  `web/src/lib/app/imageUpload.svelte.ts` — queueing on a failed connection.
- `web/src/lib/components/page/ImageBlock.svelte` — showing queued images and
  retrying unavailable ones.
- `src/controller/blobs.rs` — the `id` query parameter and replays.
- `src/controller/blobs_tests.rs`, the blob queue's tests, and
  `web/src/lib/api/offline.test.ts` — evidence.
