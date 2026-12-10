# Blob Storage Specification

Status: implemented (2026-12-10)

Registry: [`docs/specs/README.md`](../../docs/specs/README.md).

Scope: the HTTP endpoints that store and return binary files ("blobs") of up
to 50 MiB, the document that holds each blob's metadata, who may read a blob
(the documents that reference it), how identical bytes are stored once, and
how blobs and bytes nobody refers to are removed.

Implemented by: `src/controller/blobs.rs` (`src/controller/blobs/headers.rs`: endpoints, headers, retention),
`src/controller/router.rs` (routes), `src/controller/access.rs` (loading a
blob's referrers for access checks), `src/services/documents.rs` (reserved
content type), `crates/planrs-auth/src/lib.rs` (the `referrer` relation and
read-only blob documents), `src/ports/blob_store.rs` (storage port),
`src/adapters/filesystem_blobs.rs` (filesystem storage),
`src/ports/repository.rs` (`src/ports/repository/documents.rs`), `src/adapters/postgres.rs` (`src/adapters/postgres/documents.rs`), and
`src/adapters/memory.rs` (`src/adapters/memory/documents.rs`: referrers, blob paths, unreferenced blobs),
`src/telemetry.rs` (blob names kept out of traces), and `src/main.rs`
(configuration, maintenance).

Related specs: [`product.spec.md`](../../docs/specs/product.spec.md)
(`FR-DOC`, `FR-TRASH`, `FR-ACCESS`, `FR-API`),
[`ImageBlock.spec.md`](../../web/src/lib/components/media/ImageBlock.spec.md)
(`FR-IMAGE`, the first client),
[`link_previews.spec.md`](link_previews.spec.md) (`FR-UNFURL`, link preview
thumbnails), DR-0042, DR-0045 (offline uploads), and DR-0092 (re-syncing
cleaned-up blobs).

## Context

Images in pages need bytes that are too large for the CRDT document and the
offline cache. Blobs are stored outside both; the document model still
decides who can read them. A blob belongs to the documents that show it: the
readers of any of them may read it. Why the bytes, the metadata, and the
access rule are built this way is recorded in DR-0042.

## Actors

- **Member** — a signed-in user who uploads blobs, references them from
  documents they can write, and reads the blobs of documents they can read.
- **Public principal** — a visitor without a session; reads blobs only through
  public grants on a referring document.
- **System** — the background maintenance job.

## Definitions

- **Blob** — the bytes of one upload. Bytes never change once stored.
- **Blob document** — the document that holds one upload's metadata. Its
  content type is `blob`. Every upload makes a new blob document, even when
  its bytes are already stored.
- **Blob store** — where the bytes are kept; today a directory on the
  server's filesystem.
- **Digest** — the SHA-256 of a blob's bytes as 64 lowercase hexadecimal
  characters. The blob store keeps bytes under their digest, so identical
  bytes are stored once.
- **Path** — the key a blob document names its bytes by in the blob store:
  its digest.
- **Referrer** — a document that references a blob document, such as the page
  an image is shown in. A blob document lists its referrers.
- **Size limit** — 50 MiB, 52,428,800 bytes.

## Functional requirements

### Upload

- **FR-BLOB-001** When a member sends `POST /api/blobs` with a body no larger
  than the size limit, the server shall store the body, create a new blob
  document for it, and answer `201 Created` with a `Location` of
  `/api/blobs/{id}` and the JSON object
  `{ "id", "name", "media_type", "size", "sha256" }`, where `id` is the blob
  document's id.
- **FR-BLOB-002** The server shall accept a body of any content. It shall
  record the media type from the `Content-Type` request header, lowercased and
  without parameters, and shall record `application/octet-stream` when the
  header is missing or is not a `type/subtype` pair of HTTP tokens.
- **FR-BLOB-003** When the declared `Content-Length` exceeds the size limit,
  or the body turns out to exceed it while it is read, the server shall answer
  `413` and keep no bytes and no document from that request.
- **FR-BLOB-004** An upload shall name, with the `document` query parameter,
  the document the blob is uploaded for, and the member shall be able to write
  that document: a missing or malformed `document` gets `400`, a document the
  member can only read gets `403`, and one that does not exist or that they
  cannot read gets `404`. The server shall decide this before it reads the
  body and check it again before it creates the blob document. That document
  becomes the blob's first referrer.
- **FR-BLOB-018** An upload may name its blob document's id with the `id`
  query parameter, a UUIDv7 chosen by the client (DR-0045). When the id names
  no document, the server shall create the blob document under it. When it
  names a pending blob document the member owns (`FR-BLOB-019`), and the
  upload's `document` is one of its referrers, the server shall store the
  bytes into that document, answer `201`, and set its `state` to `stored`;
  naming another `document` gets `400`. When it names a stored blob document the member owns, the
  server shall answer `200` with that document's metadata and change
  nothing, so a replayed upload is harmless. When it names any other
  document, the server shall answer `403`; when it is not a UUIDv7, `400`.
- **FR-BLOB-019** A member may create a blob document before its bytes are
  uploaded, through ordinary document creation (GraphQL creation and
  document batches, including the ones a device replays after being offline,
  DR-0022), under a UUIDv7 id: a pending blob document. Its properties may be
  only `content_type: "blob"`, `referrers` (one to 64 documents, each one the
  member can write), `name` (as in `FR-BLOB-006`), and `media_type` (as in
  `FR-BLOB-002`). The server shall refuse with `400` any other property, an
  invalid name or media type, and content for it (a CRDT update in a
  document batch); with `403` a referrer the member can only read, or a blob
  document made earlier in the same batch; and with `404` a referrer that
  does not exist or that the member cannot read. It shall store each
  referrer id in its canonical form, make the member its owner, and set its
  `state` to `pending`; only the server ever sets `state`.
- **FR-BLOB-024** When a principal who can read a pending blob document sends
  `GET /api/blobs/{id}`, the server shall answer `409` with
  `Retry-After: 5` and no bytes, so a reader can tell a blob still being
  uploaded from one that is missing or unreadable (`404`).
- **FR-BLOB-005** The server shall answer `401` to an upload without a
  session, and keep nothing.
- **FR-BLOB-006** The server shall record the optional `name` query parameter,
  trimmed, as the blob's name. When the trimmed name is longer than 255
  characters or contains a control character, the server shall answer `400`
  and keep nothing. Without a name, the blob document has no `name` and the
  response's `name` is `null`.

### Storage

- **FR-BLOB-007** The server shall keep a blob's bytes in the blob store under
  their digest, and its metadata in PostgreSQL as a blob document whose
  properties are `content_type: "blob"`, `state: "stored"`, `name`,
  `media_type`, `size` (bytes), `sha256` (the digest), `path` (the digest),
  and `referrers` (the referrer document ids). A blob document has no
  `parent` or `folder`; its uploader is its owner. A blob document without a
  `state` counts as stored.
- **FR-BLOB-008** When storing the bytes or creating the blob document fails,
  the server shall answer with an error and leave no document from that
  request; no path shall ever name partially written bytes.
- **FR-BLOB-009** When an upload's bytes are already in the blob store, the
  server shall keep the stored bytes unchanged, store nothing new, and still
  create a new blob document for the upload with that upload's own name and
  media type.

### Download

- **FR-BLOB-010** When a principal who can read a blob document sends
  `GET /api/blobs/{id}` with its id, the server shall answer `200` with the
  blob's bytes, its recorded media type as `Content-Type`, and its size as
  `Content-Length`.
- **FR-BLOB-011** When the id is malformed, names no document, names a
  document the principal cannot read, or names a document that is not a blob
  document, the server shall answer `404`: an unreadable blob looks missing,
  as in `FR-DOC-006`.
- **FR-BLOB-012** Every answer to a blob download (`200`, `304`, `409`)
  shall carry `X-Content-Type-Options: nosniff` and
  `Cross-Origin-Resource-Policy: same-origin`. A `200` shall also carry
  `Content-Security-Policy: default-src 'none'; sandbox`, and shall carry
  `Content-Disposition: inline` for `image/png`, `image/jpeg`, `image/gif`,
  `image/webp`, and `image/avif`, and `Content-Disposition: attachment` with
  the blob's name (when it has one) for every other media type.
- **FR-BLOB-013** A blob download shall carry
  `Cache-Control: private, no-cache` and an `ETag` of the blob's digest. When
  the request's `If-None-Match` names that tag and the principal can read the
  blob, the server shall answer `304` without the bytes.
- **FR-BLOB-014** When a readable blob document's bytes are missing from the
  blob store, the server shall answer `404` and log the inconsistency as an
  error.

### References

- **FR-BLOB-015** When a member who can read a blob document and write another
  document sends `PUT /api/blobs/{id}/references/{document}`, the server shall
  add that document to the blob's referrers and answer `204`; when it is
  already a referrer, the server shall change nothing and answer `204`. The
  server shall answer `401` without a session, `404` when the blob is
  malformed, missing, unreadable, or not a blob document, `400` when the
  document id is malformed, `404` when the document is missing or unreadable,
  and `403` when the member can only read the document.
- **FR-BLOB-017** When an upload or a reference request carries a
  `Sec-Fetch-Site` header other than `same-origin` or `none`, the server shall
  answer `403` and change nothing, so a page of another origin cannot upload
  or reference in a member's name.
- **FR-BLOB-016** A blob document shall have at most 64 referrers. When a
  reference would add a 65th, the server shall answer `409` and change
  nothing; access decisions consider at most the first 64 referrers.

### Blob documents

- **FR-BLOB-020** A blob document shall be read-only for every principal,
  including its owner and administrators: the server shall refuse content
  updates, property changes, moves, and deletion of it as it refuses them for
  a document the principal can only read. Only an upload into a pending
  blob document (`FR-BLOB-018`), the references endpoint (`FR-BLOB-015`),
  and the maintenance job (`FR-BLOB-031`, `FR-BLOB-032`) change it.
- **FR-BLOB-021** The server shall refuse, with `400`, to create a document of
  content type `blob` by any means other than an upload, a pending blob
  document (`FR-BLOB-019`), or a link preview's thumbnail (`FR-UNFURL-031`):
  cloning one is refused, and so is changing a document's content type to or
  from `blob`.
- **FR-BLOB-022** A principal who can read any of a blob document's referrers
  shall be able to read the blob document, through the access model's
  `referrer` relation, in addition to its owner and any direct grant on it.
  Being able to write a referrer shall not make the blob writable.
- **FR-BLOB-023** Only a blob document's referrers shall grant access through
  the `referrer` relation; a `referrers` property on any other document shall
  have no effect on access.

### Retention

- **FR-BLOB-030** The background maintenance job shall delete stored bytes
  whose digest no blob document names, once they are more than one hour old,
  including partially written bytes of uploads that never finished. Bytes any
  blob document names shall be kept, and stored bytes that a new upload
  matches shall count as new again.
- **FR-BLOB-031** The background maintenance job shall permanently delete blob
  documents that are more than one hour old and none of whose referrers
  exists any more, and shall remove from every other blob document the
  referrers that no longer exist. A referrer in the trash still exists and
  keeps the blob document.
- **FR-BLOB-032** The background maintenance job shall permanently delete
  pending blob documents more than 30 days old, whose upload never
  arrived.
- **FR-BLOB-033** When maintenance permanently deletes an unreferenced or
  stale pending blob document (`FR-BLOB-031`, `FR-BLOB-032`), a subsequent
  upload naming that deleted blob document's UUIDv7 id (`FR-BLOB-018`) for a
  writable document shall recreate the blob document under that id with the
  uploader as owner and that document as its first referrer, and store (or
  deduplicate by SHA-256, `FR-BLOB-009`) its bytes, regardless of who
  previously owned the deleted blob document.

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
  document creation with content type `blob`, the bytes of a pending blob
  document as `blob.uploaded`, and a new reference as `blob.referenced`.

## Out of scope

- Offline uploads and offline display; the browser cache rules for
  `/api/` are unchanged.
- Removing a referrer when a document stops showing a blob; referrers are
  only added, and leave with the referrer document itself.
- Renaming or replacing a blob; a new upload makes a new blob document.
- Listing blob documents: document listings decide access within the listed
  page of documents, so they show a blob document only to its owner and to
  principals with a grant on it, not to readers of its referrers.
- Range requests, resumable uploads, upload progress, and quotas.
- Storage other than one server's local filesystem.

## Acceptance criteria

- `FR-BLOB-001`–`FR-BLOB-019`, `FR-BLOB-020`–`FR-BLOB-022`,
  `FR-BLOB-024`, `FR-BLOB-030`–`FR-BLOB-033` — `src/controller/blobs_tests.rs` drives
  the routes through the full HTTP stack against the in-memory repositories
  and a temporary filesystem store.
- `FR-BLOB-022`, `FR-BLOB-023`, `FR-BLOB-020` (access level) —
  `crates/planrs-auth/tests/rebac.rs`.
- `FR-BLOB-008`, `FR-BLOB-009`, `FR-BLOB-030`, `NFR-BLOB-001` —
  `src/adapters/filesystem_blobs.rs` unit tests write, deduplicate, limit,
  read, and sweep files in a temporary directory.
- `FR-BLOB-007`, `FR-BLOB-015`, `FR-BLOB-016`, `FR-BLOB-030`, `FR-BLOB-031`
  (storage) —
  `tests/postgres_repository.rs` (`tests/postgres_repository/blobs_trash.rs`) when `PLANRS_TEST_DATABASE_URL` is set.
- `FR-BLOB-040` — `src/main.rs` unit test for the directory setting.
- `NFR-BLOB-002` — `src/telemetry.rs` unit test redacts the `name` query
  parameter.
- Running-app check: an image uploaded from a page is stored once under
  `PLANRS_BLOB_DIR` by its digest, shown in the page, and answered `304` on
  reload; another member who can read only a second page sees the image after
  it is pasted there.
