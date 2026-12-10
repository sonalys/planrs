# DR-0092: Content-addressed client blob cache and re-syncing cleaned-up blobs

Status: accepted (2026-12-10); amends DR-0045

## Context

DR-0042 stores blob bytes on the server deduplicated by SHA-256 and removes
unreferenced blob documents (more than one hour old with no surviving
referrers) and their unreferenced files during hourly maintenance
(`FR-BLOB-030`, `FR-BLOB-031`), as well as stale pending blob documents after
30 days (`FR-BLOB-032`). DR-0045 queues offline image uploads in IndexedDB and
deletes the local bytes as soon as the upload completes; online uploads and
downloaded images were never persisted on the device.

This leaves a recovery gap in offline workflows: a device that uploaded or
viewed a blob on page `P1`, went offline, and then pasted, duplicated, or
edited a document `P2` referencing that blob loses the blob permanently if
`P1` was purged and maintenance deleted the unreferenced blob before the
device reconnected. When the device comes online and syncs `P2`, adding `P2`
as a referrer (`PUT /api/blobs/{id}/references/{P2}`) fails with `404`, and
the device has either discarded the bytes or never attempts to re-upload them
under the blob's original UUIDv7 id. Similarly, if a queued offline upload
targets a page `P1` that was purged while a queued reference targets a live
page `P2`, dropping the upload loses bytes that `P2` still needs.

The behavior is specified in [`blobs.spec.md`](../../src/controller/blobs.spec.md)
(`FR-BLOB-033`) and
[`ImageBlock.spec.md`](../../web/src/lib/components/media/ImageBlock.spec.md)
(`FR-IMAGE-061`–`FR-IMAGE-065`).

## Decision

- **Keep a bounded, content-addressed local blob cache in IndexedDB
  (`planrs-offline` version 7).** Two new object stores keep local copies of
  uploaded and downloaded blobs without duplicating identical content:
  - `blobEntries` (keyPath `blob`, indexed by `sha256` and `accessedAt`)
    maps each blob document id to its SHA-256 digest, file name, media type,
    size, device owner (`FR-SESSION-020`), and last-access timestamp.
  - `blobContents` (keyPath `sha256`) stores each unique byte payload once
    as an `ArrayBuffer`, matching the server's content-addressed model
    (`FR-BLOB-007`, `FR-BLOB-009`).
  Both stores are bounded (100 MiB of unique content bytes and 200 entries by
  default), evict least-recently-used entries, and delete a `blobContents`
  record only once no remaining `blobEntries` record names its digest.
  Neither store counts toward unsent changes (`FR-SESSION-003`,
  `FR-SIDEBAR-073`), and both are cleared automatically on sign-out and
  workspace reset (`FR-SESSION-004`). Caching is best-effort and never blocks
  uploads or display.
- **Re-sync cleaned-up blobs under their original UUIDv7 id.** Because
  `POST /api/blobs?document=<doc>&id=<blob>` (`FR-BLOB-018`) creates a stored
  blob document under a client-chosen UUIDv7 when no document currently bears
  that id — and PostgreSQL's `AFTER DELETE` trigger (matched in the in-memory
  batch writer) clears access relations of hard-deleted blob documents — any
  member who can write a referring document can recreate a maintenance-purged
  blob under its original id (`FR-BLOB-033`), with server-side SHA-256
  deduplication (`FR-BLOB-009`) restoring or reusing the stored file.
- **Unify recovery across queued references, synced documents, queued uploads,
  and open image blocks.**
  - **Queued references (`FR-IMAGE-062`)**: when `PUT /api/blobs/{id}/references/{doc}`
    answers `404` and neither id is still queued for creation, the blob queue
    looks up local bytes for the device owner (local blob cache, falling back
    to `shownImages`). When present, it uploads `POST /api/blobs?document={doc}&id={id}`
    (at `priority: 'low'` for background drains). On `201` it emits `sent`; on
    `200` (concurrent replay by the same account) or `403` (concurrent restore
    by another collaborator), it retries `PUT /references/{doc}` once before
    deciding.
  - **Synced documents (`FR-IMAGE-063`)**: when an offline-created/cloned
    document or a document with replayed offline CRDT updates finishes syncing
    to the server, `reconcileDocumentBlobs` scans the document's snapshot
    (`documentBlobs.ts`: image blocks, link preview thumbnails in blocks,
    properties, and table cells, and canvas image/link objects). Only when the
    device holds local bytes for a referenced blob does it enqueue a silent
    reference check into the blob queue (avoiding duplicate queue entries and
    avoiding spurious share warnings if a read-only/revoked blob is refused).
    Live online keystrokes do not trigger reconciliation.
  - **Queued upload fallback (`FR-IMAGE-064`)**: when a queued upload fails
    with `404` or `400` because its original referrer was purged, its bytes
    are preserved in the local blob cache and retried against any surviving
    queued reference for the same blob (adding the reference first on `400` if
    the pending blob document still exists).
  - **Open image blocks (`FR-IMAGE-065`)**: receiving a `sent` queue event
    reloads any open block not yet in the `shown` state, and a writable online
    block receiving `404` attempts at most once per session to restore the
    blob from local cache before remaining redacted. Online image blocks still
    revalidate every load against the server (`DR-0042`, `FR-IMAGE-039`).

## Consequences

- **Positive** — Blobs are deduplicated by SHA-256 on both server and client.
  Offline edits, copies, and duplications that reference a blob cleaned up by
  server maintenance recover automatically on reconnect whenever the client
  has the blob's bytes, including for background-synced documents and when a
  different collaborator restores the blob.
- **Negative** — Devices retain up to 100 MiB of cached blob bytes in
  IndexedDB (within quota, best-effort). Replaying an offline-edited document
  that references cached blobs performs one lightweight `PUT /references/`
  check per locally cached blob referenced by that document.
- **Invariants** — Re-sync never overwrites or hijacks an existing blob owned
  by another user (`FR-BLOB-018` `403` stays intact). Cached blobs are never
  uploaded under another account (`FR-SESSION-020`) and are erased on sign-out
  (`FR-SESSION-004`). Online image downloads remain server-revalidated
  (`DR-0042`), and offline display of non-queued images stays unchanged
  (`FR-IMAGE-039`).
- **Follow-up** — Optional offline display of cached blobs gated by offline
  ReBAC access checks.

## Alternatives considered

- **Serve cached blobs directly on offline `ImageBlock` reads** — would
  bypass server access revalidation (`DR-0042`) unless coupled to full offline
  blob referrer metadata sync and contradicts `FR-IMAGE-039`; left as separate
  follow-up work.
- **Re-sync only inside `ImageBlock.svelte` when opened** — misses documents
  synced in the background after reconnecting (`FR-SYNC-035`), leaving other
  collaborators with broken images until the uploader happens to reopen the
  page.
- **Store cached blobs keyed only by `blob` id without hash deduplication** —
  would duplicate bytes on disk when the same file is uploaded or copied under
  multiple blob ids.
- **Let `POST /api/blobs?id=…` overwrite another user's existing blob on
  matching SHA-256** — would allow probing whether another member owns a blob
  id or attaching unauthorized referrers (`FR-BLOB-018`).

## Code anchors

- `src/adapters/memory/documents.rs`, `src/controller/blobs_tests.rs` —
  purged-blob access-relation cleanup parity and server resync tests
  (`FR-BLOB-033`).
- `web/src/lib/api/offlineDb.ts`, `web/src/lib/api/offlineBlobCache.ts`,
  `web/src/lib/api/offline.ts` — IndexedDB version 7 content-addressed blob
  cache (`blobEntries`, `blobContents`), SHA-256 deduplication, and LRU
  eviction (`FR-IMAGE-061`).
- `web/src/lib/api/documentBlobs.ts` — extracting referenced blob ids from a
  document snapshot (`FR-IMAGE-063`).
- `web/src/lib/api/blobQueue.ts`, `web/src/lib/api/offlineBlobStore.ts`,
  `web/src/lib/api/client.ts` — 404 reference re-upload, upload referrer
  fallback, document blob reconciliation, and one-shot block restore
  (`FR-IMAGE-062`–`FR-IMAGE-065`).
- `web/src/lib/api/socketReplay.ts`, `web/src/lib/api/workspaceClient.ts`,
  `web/src/lib/app/core/connection.svelte.ts`,
  `web/src/lib/app/page/imageUpload.svelte.ts`,
  `web/src/lib/components/media/imageLoader.ts`,
  `web/src/lib/components/media/ImageBlock.svelte` — caching on
  upload/download and triggering reconciliation when offline documents sync.
- `web/src/lib/api/offline.test.ts`, `web/src/lib/api/blobQueue.test.ts`,
  `web/src/lib/api/documentBlobs.test.ts`,
  `web/src/lib/components/media/ImageBlock.test.ts`,
  `web/src/lib/components/media/ImageBlock.offline.browser.test.ts` — evidence.
