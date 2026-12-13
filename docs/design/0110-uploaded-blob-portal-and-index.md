# DR-0110: Uploaded blob search index, GraphQL parity, and `/image` & `/file` picker portal

Status: accepted (2026-12-13); amends DR-0042, DR-0045, DR-0092

## Context

Previously, running `/image` (`FR-IMAGE-001`) or `/file` (`FR-FILE-001`) opened the
operating system file picker directly, forcing members to re-upload files they
had already uploaded on another page. Meanwhile, blob metadata lived only inside
`documents.properties` JSONB without an owner-scoped, searchable, keyset-paginated
index: `blobs.spec.md` left listing blob documents out of scope, `documents.author_id`
is `NULL` for blob documents, and scanning `documents` JSONB by owner + substring
would require sequential scans and `access_relations` joins.

Members now need a picker portal when invoking `/image` or `/file` that lets them
reuse any file they previously uploaded or upload new files, working both online
and offline, backed by an indexed, search-and-pagination-optimized API. Because
`planrs` runs structured metadata queries over GraphQL on both the server
(`POST /api/graphql`) and the browser's WASM core (`crates/planrs-local-graphql`),
exposing blob listing, search, and keyset pagination as a GraphQL query keeps
one shared schema, one Rust query parser/cursor contract, and automatic
online/offline routing through `WorkspaceClient` (while raw binary transfers
remain on REST `/api/blobs`). Per user direction, existing development
workspaces are reseeded cleanly so the projection starts fresh without legacy
backfill shims.

Behavior is specified in [`blobs.spec.md`](../../src/controller/blobs.spec.md)
(`FR-BLOB-050`–`054`, `NFR-BLOB-002`, `NFR-BLOB-003`),
[`ImageBlock.spec.md`](../../web/src/lib/components/media/ImageBlock.spec.md)
(`FR-IMAGE-001`, `FR-IMAGE-066`–`070`), and
[`FileBlock.spec.md`](../../web/src/lib/components/media/FileBlock.spec.md)
(`FR-FILE-001`, `FR-FILE-016`–`019`).

## Decision

- **Dedicated `uploaded_blobs` PostgreSQL projection (`migrations/202612130001_uploaded_blobs_index.sql`).**
  - Enable PostgreSQL's trusted `pg_trgm` extension in `public` (`CREATE EXTENSION IF NOT EXISTS pg_trgm SCHEMA public`) so per-schema test harnesses share one database-wide extension cleanly and `LIKE '%...%'` queries match `public.gin_trgm_ops` regardless of `search_path`.
  - Add table `uploaded_blobs` with `document_id UUID PRIMARY KEY REFERENCES documents(id) ON DELETE CASCADE`, `owner_id UUID NOT NULL`, `name TEXT NOT NULL DEFAULT ''`, `media_type TEXT NOT NULL`, stored generated `is_image BOOLEAN` (`media_type LIKE 'image/%'`), `size BIGINT NOT NULL CHECK (size >= 0)`, `sha256 TEXT NOT NULL`, `created_at TIMESTAMPTZ NOT NULL`, and stored generated `search_text TEXT` (`lower(name) || ' ' || lower(media_type)`).
  - Maintain three targeted indexes:
    1. `uploaded_blobs_owner_recent_idx` on `(owner_id, created_at DESC, document_id DESC) INCLUDE (name, media_type, size, sha256)` — covering index-only scan for unfiltered `/file` pagination.
    2. `uploaded_blobs_owner_images_recent_idx` partial covering index on `(owner_id, created_at DESC, document_id DESC) INCLUDE (name, media_type, size, sha256) WHERE is_image` — covering index-only scan for unfiltered `/image` pagination.
    3. `uploaded_blobs_search_trgm_idx` GIN index `USING gin (search_text public.gin_trgm_ops)` — accelerates case-insensitive multi-token substring search (`search_text LIKE '%token%'`) combined with the owner B-Tree indexes.
  - Populate `uploaded_blobs` atomically in the same transaction on explicit user uploads (`POST /api/blobs` via `DocumentBatchEntry.uploaded_blob` and `fill_pending_blob` when offline uploads arrive). Pending blobs without bytes and link-preview thumbnails (`POST /api/link-previews`) are excluded; `ON DELETE CASCADE` removes rows automatically when maintenance purges unreferenced blobs (`FR-BLOB-031`).
  - Mirror the exact semantics in `InMemoryDocumentRepository` for test parity.

- **Owner-scoped keyset-paginated GraphQL API (`Query.uploadedBlobs`) across server and WASM (`crates/planrs-api`, `src/controller/graphql.rs`, `crates/planrs-local-graphql`).**
  - Share `UploadedBlob` / `UploadedBlobPage` GraphQL DTOs (`crates/planrs-api/src/graphql.rs`), `WorkspaceBackend::uploaded_blobs`, and shared validation/parsing helpers (`crates/planrs-api/src/blobs.rs`: kind filter `all`/`image`, multi-token search parser with max 200 chars and up to 5 deduplicated tokens, RFC 3339 + UUIDv7 keyset cursor `<rfc3339>|<uuid>`, limit default 24 clamped `1..=100`).
  - On the server (`POST /api/graphql`), `uploadedBlobs(q, kind, before, limit)` requires an authenticated session (`FORBIDDEN` otherwise), scopes results strictly to the caller (`owner_id = principal.user_id`), executes `limit + 1` keyset pagination against `uploaded_blobs` without `OFFSET` or `COUNT(*)`, and relies on `NFR-OBS-005` (`graphql.request` spans record only `graphql.operation.name`, never variables) so search terms stay out of traces (`NFR-BLOB-002`).
  - In `crates/planrs-local-graphql` (WASM GlueSQL inside `WorkspaceCore`, bumping `SNAPSHOT_VERSION` 3 → 4), add an `uploaded_blobs` table (`id`, `owner_id`, `name`, `media_type`, `size`, `sha256`, `created_at`, `width`, `height`) implementing the identical `uploadedBlobs(q, kind, before, limit)` query, local mutations (`upsertUploadedBlobs`, `reconcileUploadedBlobs`), and an owner/dimension lookup (`uploadedBlobMeta(id)`).

- **Unified online/offline routing via `WorkspaceClient` and safe offline display for owned cached blobs.**
  - `WorkspaceClient.listUploadedBlobs` routes through `RemoteWorkspaceSocket` (`POST /api/graphql`) online and `LocalWorkspaceSocket` (`WorkspaceCore` GraphQL) offline or on `NetworkError`, mirroring online uploads, completed offline-queue uploads, online portal fetches, and a low-priority boot warm-up fetch into `WorkspaceCore`'s `uploaded_blobs` table (reconciling purged entries on unfiltered first-page syncs and clearing automatically with `workspaceCore` on sign-out / account switch, `FR-SESSION-004`, `FR-SESSION-020`).
  - Locally queued uploads (`BLOBS` store, `kind = 'upload'`) are merged with GraphQL results in newest-first order with exact keyset cursor continuity so offline uploads appear immediately before sync and keep live queue badges (`Waiting to upload` / `Uploading…`).
  - Selecting an existing blob inserts the `image` or `file` block without re-uploading bytes and registers the target page as a referrer via `shareImagesWith` (`PUT /api/blobs/{id}/references/{page}` online, or queued reference offline with DR-0092 resync if cleaned up).
  - Because a blob document is immutable and its owner's read access can never be revoked (`FR-BLOB-020`, `FR-BLOB-022`), offline thumbnails/blocks and offline file downloads may serve bytes from the local SHA-256 cache (`blobContents`) when `WorkspaceCore` (`uploadedBlobMeta`) verifies the blob belongs to the confirmed device owner. Non-owned blobs and all online reads remain server-revalidated (`DR-0042`, `FR-IMAGE-039`).

- **Unified `/image` and `/file` picker portal (`BlobPickerDialog.svelte`).**
  - Native modal `<dialog>` (`modalDialog`, `closedby="any"`, `<h1>`, `autofocus` on labeled search input, IME-safe Enter handling, spatial arrow-key navigation, `loading="lazy"` image tiles in `/image` mode and category/extension rows in `/file` mode, IntersectionObserver auto-pagination plus accessible Load more button, and upload-new file picker + drag-and-drop).

## Consequences

- **Positive** — Reusing previously uploaded images and files across pages takes one click without duplicating blob documents or re-uploading bytes; server and browser share one GraphQL schema, one Rust query/cursor parser, and one `WorkspaceClient` online/offline routing path; PostgreSQL queries execute via covering B-Tree and trigram GIN indexes with stable keyset pagination; no new IndexedDB schema version is needed.
- **Negative** — Adds one projection table with three indexes on Postgres and bumps `planrs-local-graphql` `SNAPSHOT_VERSION` 3 → 4 (cleanly discarding stale local snapshots); existing pre-release databases must be reseeded cleanly (`make reset`) to populate `uploaded_blobs` for prior uploads.
- **Invariants** — `Query.uploadedBlobs` never exposes another member's blobs, pending blobs, or link-preview thumbnails (`FR-BLOB-050`–`053`); search terms stay out of traces (`NFR-BLOB-002`, `NFR-OBS-005`); reusing an existing blob always registers the target page as a referrer (`FR-BLOB-015`, `FR-IMAGE-066`, `FR-FILE-016`); offline local-cache display applies strictly to blobs verified owned by the confirmed device owner and never weakens reader revocation for non-owned blobs (`DR-0042`, `FR-SESSION-020`).
- **Follow-up** — None required; optional future filters (e.g. category tabs or blob deletion UI) can build directly on `uploaded_blobs` and `Query.uploadedBlobs`.

## Alternatives considered

- **Adding a REST `GET /api/blobs` endpoint plus a separate TypeScript IndexedDB `userBlobs` store** — Duplicates query parsing, tokenization, and keyset cursor logic in TypeScript instead of reusing `planrs`'s shared GraphQL + WASM `planrs-local-graphql` parity layer and `WorkspaceClient` routing. Binary uploads/downloads remain REST while metadata queries belong in GraphQL.
- **Querying `documents` JSONB + `access_relations` directly** — Cannot use an index-only covering scan over owner + recency + image filter + substring search without joining `access_relations` and extracting JSONB fields on every row.
- **Using `to_tsvector` full-text search instead of `pg_trgm`** — Full-text tokenization misses mid-word substrings (e.g. searching `"gram"` for `"diagram.png"` or partial timestamps/codes in filenames), whereas `pg_trgm` accelerates arbitrary substring `LIKE '%...%'` queries natively.
- **Populating the offline portal from `blobEntries` (`DR-0092`) alone** — `blobEntries` also caches blobs downloaded from other members' pages and is evicted under the 100 MiB byte budget; storing metadata in `WorkspaceCore`'s `uploaded_blobs` table cleanly isolates the member's own uploads and retains full history offline at negligible storage cost.

## Code anchors

- `migrations/202612130001_uploaded_blobs_index.sql` — `pg_trgm`, `uploaded_blobs` table, and covering/partial/trigram indexes.
- `crates/planrs-api/src/{blobs,graphql,lib}.rs`, `crates/planrs-local-graphql/src/{db,schema,lib}.rs`, `crates/planrs-wasm/src/workspace_core.rs` — shared GraphQL DTOs, query/cursor validation, and local WASM GlueSQL `uploaded_blobs` engine.
- `src/ports/repository/{documents,batch}.rs`, `src/adapters/postgres/{documents,batch}.rs`, `src/adapters/memory/documents.rs`, `src/services/workspace.rs`, `src/controller/{blobs,graphql}.rs` — indexed blob projection, atomic writes, and server GraphQL resolver.
- `web/src/lib/api/{graphql,workspaceCore,workspaceCache,workspaceGraphqlMappers,workspaceClient,offlineBlobStore,blobQueue,offline}.ts` — GraphQL online/offline routing, `WorkspaceCore` blob persistence, and owner-verified offline cache reads.
- `web/src/lib/app/page/{blobPicker.svelte,sectionCommands.svelte,imageUpload.svelte,fileUpload.svelte}.ts`, `web/src/lib/components/media/BlobPickerDialog.svelte`, `web/src/lib/components/app/{BlobPickerHost,AppOverlays,PageBody}.svelte`, `web/src/styles/blob-picker.css` — portal UI, state controller, and `/image` + `/file` wiring.
- `crates/planrs-api/src/blobs.rs`, `crates/planrs-local-graphql/src/tests.rs`, `src/controller/blobs_tests.rs`, `tests/postgres_repository/blobs_trash.rs`, `web/src/lib/api/workspaceCore.test.ts`, `web/src/lib/app/page/{blobPicker.svelte,sectionCommands.svelte}.test.ts`, `web/src/lib/components/media/{BlobPickerDialog.test,ImageBlock.test,FileBlock.test,ImageBlock.browser.test}.ts` — evidence.
