# DR-0042: Blob storage behind a port, metadata as a read-only document

Status: accepted (2026-12-02)

## Context

Pages need images, and later other files. Document content is a Yrs CRDT
with a JSONB projection (DR-0002), synced to every reader and kept in the
browser's offline cache (DR-0005). Neither is a place for megabytes of
binary data: every update would carry it, and every client would download it
whether or not the page is opened. The bytes need a store of their own, while
who may read them must keep following the document access model
(`FR-ACCESS`, DR-0003) instead of a second permission system. The behavior is
specified in [`blobs.spec.md`](../../src/controller/blobs.spec.md)
(`FR-BLOB`) and [`ImageBlock.spec.md`](../../web/src/lib/components/page/ImageBlock.spec.md)
(`FR-IMAGE`).

## Decision

- **Bytes go to a blob store port.** `src/ports/blob_store.rs` defines
  `BlobStore` (put a byte stream under a key with a size limit, open a key as
  a byte stream, delete a key, list keys older than a time). The only
  implementation today is `FilesystemBlobStore`
  (`src/adapters/filesystem_blobs.rs`), one file per blob under
  `PLANRS_BLOB_DIR`. The file is written as `<key>.part` and renamed to
  `<key>` after `fsync`, so a blob path never names a partial file. Keys are
  fresh UUIDv7 values, distinct from the document id, so a future object store
  can keep its own key space.
- **Metadata is a document.** Each upload creates one document with
  `content_type: "blob"`, a placement (`parent` or `folder`, under the normal
  placement rules), and `name`, `media_type`, `size`, and `path` (the store
  key) in its JSONB `properties`. Its CRDT state is empty. Access to the bytes
  is access to that document, so a blob placed under a page is readable by
  exactly the page's readers, is trashed, restored, and purged with it, and
  needs no new relation types.
- **Blob documents are read-only and only the upload endpoint makes them.**
  Their `properties` sit outside the CRDT projection, so any content update
  would overwrite them (the row projection keeps only `content_type`,
  `folder`, and `parent`), and a writer could repoint `path`. The server
  therefore caps every principal's access to a `blob` document at read, and
  refuses `content_type: "blob"` on create, clone, batch, and property
  changes. The download handler still parses `path` as a UUID before it
  touches the store.
- **Upload is the raw request body**, not `multipart/form-data`: the media
  type is the `Content-Type` header, the name and placement are query
  parameters. This needs no multipart parser and streams straight to the
  store with a running byte count (50 MiB limit, `413` beyond it).
- **Downloads are revalidated, never cached blindly.** Responses carry
  `Cache-Control: private, no-cache` and an `ETag` of the document id (a
  blob's bytes never change), so every load re-checks access but an
  unchanged image costs a `304`. Bytes are served with `nosniff`, a
  `sandbox` content security policy, and `Content-Disposition: attachment`
  for anything but common raster images, because they are user content on
  the app's own origin.
- **Orphaned bytes are swept.** The hourly maintenance job deletes stored
  keys older than one hour that no `blob` document's `path` names. This
  removes the bytes of purged documents (`FR-TRASH-003`) and of uploads that
  died between storing and creating the document, without coupling the purge
  query to the blob store.

## Consequences

- **Positive** — Pages stay small and syncable; images cost nothing until
  shown. Access, trash, and retention reuse the document model. Swapping the
  filesystem for object storage touches one adapter and `main.rs`.
- **Negative** — Blobs are online-only: an upload needs the server, and an
  image is not part of the offline cache. A block copied to another page, or
  a duplicated page, still points at the original blob document, which keeps
  the original page's readers. Blob documents cannot be renamed or moved.
  The filesystem store is local to one server process and must be on a
  persistent volume.
- **Invariants** — Bytes are reachable only through a readable `blob`
  document (`FR-BLOB-010`, `FR-BLOB-011`). Blob metadata changes only at
  upload (`FR-BLOB-020`, `FR-BLOB-021`). No blob path names a partial file
  (`FR-BLOB-008`). Stored bytes no document names do not outlive the sweep
  (`FR-BLOB-030`).
- **Follow-up** — Offline display of images, re-homing a blob when a block is
  copied across pages, upload progress, and per-member quotas.

## Alternatives considered

- **Bytes in PostgreSQL (`bytea` or large objects)** — simplest to back up
  with the database, but it bloats the database, its WAL, and its backups, and
  a 50 MiB value is read whole into memory.
- **Bytes inside the CRDT document** — every reader and the offline cache
  would download every image of every page.
- **A dedicated `blobs` table for the path** — tamper-proof without the
  read-only rule, but the metadata would live outside the document model the
  request and the access checks are built on; capping access at read gives
  the same guarantee with one rule.
- **Multipart upload** — needs a new dependency and buys nothing for one file
  per request.
- **Long-lived `immutable` caching** — would keep serving an image to a member
  whose access was revoked, and to another account on the same browser.

## Code anchors

- `src/ports/blob_store.rs` — the blob store port.
- `src/adapters/filesystem_blobs.rs` — the filesystem implementation.
- `src/controller/blobs.rs` — upload, download, headers, and the orphan sweep.
- `src/controller/access.rs`, `src/controller/documents.rs` — read-only blob
  documents and the reserved content type.
- `src/main.rs` — `PLANRS_BLOB_DIR` and the maintenance sweep.
- `src/controller/blobs_tests.rs`, `src/adapters/filesystem_blobs.rs` tests —
  evidence.
