# DR-0042: Content-addressed blob storage, read through referring documents

Status: accepted (2026-12-02); offline uploads added by DR-0045

## Context

Pages need images, and later other files. Document content is a Yrs CRDT
with a JSONB projection (DR-0002), synced to every reader and kept in the
browser's offline cache (DR-0005). Neither is a place for megabytes of
binary data: every update would carry it, and every client would download it
whether or not the page is opened. The bytes need a store of their own, while
who may read them must keep following the document access model
(`FR-ACCESS`, DR-0003) instead of a second permission system. One image can
be shown in several pages (a copied block, a duplicated page), so its readers
are the readers of every page that shows it, not of one owning page. The
behavior is specified in [`blobs.spec.md`](../../src/controller/blobs.spec.md)
(`FR-BLOB`) and
[`ImageBlock.spec.md`](../../web/src/lib/components/media/ImageBlock.spec.md)
(`FR-IMAGE`).

## Decision

- **Bytes go to a blob store port, keyed by their SHA-256.**
  `src/ports/blob_store.rs` defines `BlobStore` (put a byte stream with a size
  limit and get back its digest, open a digest as a byte stream, sweep what is
  not kept). The only implementation is `FilesystemBlobStore`
  (`src/adapters/filesystem_blobs.rs`), one file per digest under
  `PLANRS_BLOB_DIR`. An upload is streamed into `<uuid>.part` while it is
  hashed; if the digest is already stored, the stored file is kept and only
  its modification time is refreshed, otherwise the temporary file is
  `fsync`ed and hard-linked as the digest (a link, unlike a rename, never
  replaces a file that a concurrent identical upload stored first), then the
  directory is `fsync`ed. Stored bytes are therefore immutable, identical
  uploads take the space of one, and a digest never names a partial file.
- **Each referrer is resolved on its own when needed.** The engine checks
  `referrer->can_read` in one pass, but the referrer hop sits on top of each
  referrer's own ancestor chain, so a referrer as deep as a document may be
  would exceed the engine's depth and fail the whole check. When the engine
  does not grant reading, the access model asks each referrer separately;
  one unresolvable referrer never hides the others.
- **Metadata is a document per upload.** Each upload creates a document with
  `content_type: "blob"` and `name`, `media_type`, `size`, `sha256`, `path`
  (the digest), and `referrers` in its JSONB `properties`; its CRDT state is
  empty and the uploader is its owner. Two uploads of the same bytes are two
  documents naming one stored file.
- **Readers come from referring documents, through ReBAC.** The `document`
  type of the access model gains `referrer: [document]`, and `can_read`
  includes `referrer->can_read`. As with `parent` and `folder`, the tuples are
  derived from document metadata: for a `blob` document only, each id in
  `referrers` becomes `document:<referrer> referrer document:<blob>`. The
  uploading document is the first referrer; `PUT /api/blobs/{id}/references/
  {document}` adds one, and needs read access to the blob and write access to
  the document, so it grants a document's readers nothing its writer could not
  already hand them by downloading and uploading the bytes again. The server
  loads a blob's referrers and their ancestors when it decides access to the
  blob; a blob has at most 64 referrers, which bounds that work.
- **Blob documents are read-only, and only uploads make them.** Their
  `properties` sit outside the CRDT projection, so a content update would
  overwrite them (the row projection keeps only `content_type`, `folder`, and
  `parent`), and a writer could repoint `path` or add referrers. The access
  model caps every principal's access to a `blob` document at read, and the
  server refuses `content_type: "blob"` on create, clone, batch, and property
  changes. Only the references endpoint and the maintenance job change a blob
  document. A `referrers` property on any other document is ignored, because
  page properties are writable through the CRDT.
- **Upload is the raw request body**, not `multipart/form-data`: the media
  type is the `Content-Type` header, the name and the uploading document are
  query parameters. This needs no multipart parser and streams straight to
  the store with a running byte count (50 MiB limit, `413` beyond it).
- **Downloads are revalidated, never cached blindly.** Responses carry
  `Cache-Control: private, no-cache` and the digest as a strong `ETag`, so
  every load re-checks access but an unchanged image costs a `304`. Bytes are
  served with `nosniff`, a `sandbox` content security policy, and
  `Content-Disposition: attachment` for anything but common raster images,
  because they are user content on the app's own origin.
- **Retention follows references.** Blob documents have no parent, so they are
  not trashed with a page. The hourly maintenance job deletes blob documents
  older than one hour none of whose referrers exists any more (a referrer in
  the trash still exists, so images in the trash keep working until the trash
  purge), then deletes stored files older than one hour that no blob document
  names. An in-process lock makes the sweep's delete and an upload's
  "already stored" decision mutually exclusive, and the refreshed
  modification time keeps a just-matched file out of the sweep.

## Consequences

- **Positive** — Pages stay small and syncable; images cost nothing until
  shown. Access reuses the document model and its engine on both server and
  browser. An image pasted into another page becomes readable there without
  copying bytes. Swapping the filesystem for object storage touches one
  adapter and `main.rs`.
- **Negative** — Blobs are online-only: uploads and new references need the
  server, and images are not in the offline cache. Referrers are only added:
  a page that once showed an image keeps granting it until the page is
  purged. Deciding access to a blob loads every referrer's ancestor chain,
  so a blob shown in very many pages costs more to check. The filesystem
  store belongs to one server process (the lock is in-process) and must be on
  a persistent volume.
- **Invariants** — Bytes are reachable only through a readable `blob`
  document (`FR-BLOB-010`, `FR-BLOB-011`), and a blob document is readable
  through its owner, direct grants, or a readable referrer (`FR-BLOB-022`).
  Stored bytes never change (`FR-BLOB-009`). Blob metadata changes only by
  adding a referrer (`FR-BLOB-015`, `FR-BLOB-020`, `FR-BLOB-021`). No digest
  names a partial file (`FR-BLOB-008`). Bytes no document names do not
  outlive the sweep (`FR-BLOB-030`).
- **Follow-up** — Offline display of images, removing a referrer when a page
  no longer shows the image, upload progress, and per-member quotas.

## Alternatives considered

- **One blob document per digest (deduplicated metadata)** — an upload of
  bytes someone else already uploaded would hand the uploader that member's
  document: its name, its owner, and the fact that the file exists in the
  workspace. Deduplicating only the stored bytes saves the same space.
- **The blob placed under one page (`parent`)** — simple, but a copy of the
  image in another page would be invisible to that page's readers, and the
  bytes would be purged with the first page while other pages still show
  them.
- **Referrer tuples in `access_relations`** — that table holds grants to
  users, roles, and the public, which the share dialog lists and the browser
  syncs; a document-to-document link is structure, like `parent`, so it is
  derived from the blob document instead.
- **Bytes in PostgreSQL (`bytea` or large objects)** — simplest to back up
  with the database, but it bloats the database, its WAL, and its backups, and
  a 50 MiB value is read whole into memory.
- **Bytes inside the CRDT document** — every reader and the offline cache
  would download every image of every page.
- **Multipart upload** — needs a new dependency and buys nothing for one file
  per request.
- **Long-lived `immutable` caching** — would keep serving an image to a member
  whose access was revoked, and to another account on the same browser.

## Code anchors

- `src/ports/blob_store.rs` — the blob store port.
- `src/adapters/filesystem_blobs.rs` — the content-addressed filesystem
  store, its lock, and its sweep.
- `crates/planrs-auth/src/lib.rs` — the `referrer` relation and read-only
  blob documents.
- `src/controller/blobs.rs` — upload, download, references, headers, and
  retention.
- `src/controller/access.rs` — loading referrers for an access decision.
- `src/controller/documents.rs` — the reserved content type.
- `src/main.rs` — `PLANRS_BLOB_DIR` and the maintenance job.
- `src/controller/blobs_tests.rs`, `crates/planrs-auth/tests/rebac.rs`,
  `src/adapters/filesystem_blobs.rs` tests — evidence.
