# Blob Storage Specification

Status: proposed (2026-12-02)

Registry: [`docs/specs/README.md`](../../docs/specs/README.md).

Scope: the HTTP endpoints that store and return binary files ("blobs") of up
to 50 MiB, the document that holds each blob's metadata, where the bytes are
kept, and how bytes nobody refers to are removed.

Implemented by: `src/controller/blobs.rs` (endpoints, headers, orphan sweep),
`src/controller/router.rs` (routes), `src/controller/access.rs` and
`src/controller/documents.rs` (read-only blob documents, reserved content
type), `src/ports/blob_store.rs` (storage port),
`src/adapters/filesystem_blobs.rs` (filesystem storage),
`src/ports/repository.rs`, `src/adapters/postgres.rs`, and
`src/adapters/memory.rs` (blob paths in use), and `src/main.rs`
(configuration, maintenance).

Related specs: [`product.spec.md`](../../docs/specs/product.spec.md)
(`FR-DOC`, `FR-TRASH`, `FR-ACCESS`, `FR-API`),
[`ImageBlock.spec.md`](../../web/src/lib/components/page/ImageBlock.spec.md)
(`FR-IMAGE`, the first client), and DR-0042.

## Context

Images in pages need bytes that are too large for the CRDT document and the
offline cache. Blobs are stored outside both; the document model still
decides who can read them. Why the bytes and the metadata are kept this way
is recorded in DR-0042.

## Actors

- **Member** — a signed-in user who uploads blobs and reads the blobs of
  documents they can read.
- **Public principal** — a visitor without a session; reads blobs only through
  public grants.
- **System** — the background maintenance job.

## Definitions

- **Blob** — the bytes of one upload.
- **Blob document** — the document that holds one blob's metadata. Its
  content type is `blob`.
- **Blob store** — where the bytes are kept; today a directory on the
  server's filesystem.
- **Path** — the key the blob store keeps the bytes under: a UUID that is
  not the blob document's id.
- **Size limit** — 50 MiB, 52,428,800 bytes.

## Functional requirements

### Upload

- **FR-BLOB-001** When a member sends `POST /api/blobs` with a body no larger
  than the size limit, the server shall store the body as a new blob, create
  its blob document, and answer `201 Created` with a `Location` of
  `/api/blobs/{id}` and the JSON object
  `{ "id", "name", "media_type", "size" }`, where `id` is the blob
  document's id.
- **FR-BLOB-002** The server shall accept a body of any content. It shall
  record the media type from the `Content-Type` request header, lowercased and
  without parameters, and shall record `application/octet-stream` when the
  header is missing or is not a `type/subtype` pair of HTTP tokens.
- **FR-BLOB-003** When the declared `Content-Length` exceeds the size limit,
  or the body turns out to exceed it while it is read, the server shall answer
  `413` and keep no bytes and no document from that request.
- **FR-BLOB-004** An upload shall place its blob document with a `parent`
  document id or a `folder` key query parameter, under the placement rules of
  any new document (`FR-DOC-004`, `FR-DOC-012`): a member who may not create
  there gets `403`, a parent they cannot read or that does not exist gets
  `404`, a malformed parent or folder gets `400`, and an upload with neither
  parameter succeeds only for an administrator. The server shall decide this
  before it reads the body.
- **FR-BLOB-005** The server shall answer `401` to an upload without a
  session, and keep nothing.
- **FR-BLOB-006** The server shall record the optional `name` query parameter,
  trimmed, as the blob's name. When the trimmed name is longer than 255
  characters or contains a control character, the server shall answer `400`
  and keep nothing. Without a name, the blob document has no `name` and the
  response's `name` is `null`.

### Storage

- **FR-BLOB-007** The server shall keep a blob's bytes in the blob store under
  a new UUIDv7 path, and its metadata in PostgreSQL as a blob document whose
  properties are `content_type: "blob"`, its placement (`parent` or `folder`),
  `name`, `media_type`, `size` (bytes), and `path`.
- **FR-BLOB-008** When storing the bytes or creating the blob document fails,
  the server shall answer with an error and leave neither bytes nor a document
  from that request; no path shall ever name partially written bytes.

### Download

- **FR-BLOB-010** When a principal who can read a blob document sends
  `GET /api/blobs/{id}` with its id, the server shall answer `200` with the
  blob's bytes, its recorded media type as `Content-Type`, and its size as
  `Content-Length`.
- **FR-BLOB-011** When the id is malformed, names no document, names a
  document the principal cannot read, or names a document that is not a blob
  document, the server shall answer `404`: an unreadable blob looks missing,
  as in `FR-DOC-006`.
- **FR-BLOB-012** Every blob download shall carry
  `X-Content-Type-Options: nosniff` and
  `Content-Security-Policy: default-src 'none'; sandbox`. It shall carry
  `Content-Disposition: inline` for `image/png`, `image/jpeg`, `image/gif`,
  `image/webp`, and `image/avif`, and `Content-Disposition: attachment` with
  the blob's name (when it has one) for every other media type.
- **FR-BLOB-013** A blob download shall carry
  `Cache-Control: private, no-cache` and an `ETag` derived from the blob
  document id. When the request's `If-None-Match` names that tag and the
  principal can read the blob, the server shall answer `304` without the
  bytes.
- **FR-BLOB-014** When a readable blob document's bytes are missing from the
  blob store, the server shall answer `404` and log the inconsistency as an
  error.

### Blob documents

- **FR-BLOB-020** A blob document shall be read-only for every principal,
  including its owner and administrators: the server shall refuse content
  updates, property changes, and moves of it as it refuses them for a
  document the principal can only read. It shall still be trashed, restored,
  and purged together with the document it is placed under.
- **FR-BLOB-021** The server shall refuse, with `400`, to create a document of
  content type `blob` by any means other than an upload (GraphQL creation,
  cloning, document batches), and to change a document's content type to or
  from `blob`.

### Retention

- **FR-BLOB-030** The background maintenance job shall delete stored bytes
  whose path no blob document names, once they are more than one hour old,
  including partially written bytes of uploads that never finished. Bytes a
  blob document names, trashed or not, shall be kept.

### Configuration

- **FR-BLOB-040** `PLANRS_BLOB_DIR` shall name the blob store directory,
  `data/blobs` under the working directory by default. The server shall
  create it at startup and shall refuse to start when it cannot create or
  write it (`FR-API-006`).

## Non-functional requirements

- **NFR-BLOB-001** The server shall stream an upload into the blob store and a
  download out of it, holding at most a bounded buffer of a blob in memory.
- **NFR-BLOB-002** Request traces shall name the route template, never a blob
  id or name (`NFR-OBS-002`); audit events shall record an upload as a
  document creation with content type `blob`.

## Out of scope

- Offline uploads and offline display; the browser cache rules for
  `/api/` are unchanged.
- Renaming, moving, or replacing a blob; a new upload makes a new blob.
- Range requests, resumable uploads, upload progress, and quotas.
- Storage other than the local filesystem.

## Acceptance criteria

- `FR-BLOB-001`–`FR-BLOB-008`, `FR-BLOB-010`–`FR-BLOB-014`,
  `FR-BLOB-020`, `FR-BLOB-021`, `FR-BLOB-030` —
  `src/controller/blobs_tests.rs` drives the routes through the full HTTP
  stack against the in-memory repositories and a temporary filesystem store.
- `FR-BLOB-008`, `FR-BLOB-030`, `NFR-BLOB-001` —
  `src/adapters/filesystem_blobs.rs` unit tests write, limit, read, list, and
  delete files in a temporary directory.
- `FR-BLOB-007`, `FR-BLOB-030` (storage) — `tests/postgres_repository.rs`
  lists blob paths in PostgreSQL when `PLANRS_TEST_DATABASE_URL` is set.
- `FR-BLOB-040` — `src/main.rs` unit test for the directory setting.
- Running-app check: an image uploaded from a page is stored under
  `PLANRS_BLOB_DIR`, shown in the page, and answered `304` on reload.
