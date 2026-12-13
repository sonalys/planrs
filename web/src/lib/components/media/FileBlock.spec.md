# File Block Specification

Status: implemented (2026-12-13)

Registry: [`docs/specs/README.md`](../../../../../docs/specs/README.md).

Scope: file card opaque blocks (`file`) in a page: inserting any file via the
`/file` slash command picker portal (selecting a previously uploaded file or
uploading new files), uploading online or queueing offline with the existing
blob infrastructure, displaying image thumbnails or category-styled file cards
with metadata and upload status, downloading online or offline with the
original filename, read-only viewing for readers, and preserving blob
references across copy/paste and page duplication.

Implemented by: `FileBlock.svelte` (file card UI, thumbnail loading, key-only
queue status probing via `hasQueuedUpload`, and online/offline download),
`BlobPickerDialog.svelte` (uploaded-file picker portal),
`BlobPickerHost.svelte` (app overlay host), `app/page/blobPicker.svelte.ts`
(portal state, search, pagination, existing file insertion + referrer sharing,
and offline catalog fallback), `blob-picker.css` (portal dialog styles),
`file-block.css` (responsive container-query card layout, category tints, focus
indicators, forced-colors and coarse-pointer support), `models/page/file.ts`
(tolerant config parser, category and extension classification, and file size
formatting), `app/page/fileUpload.svelte.ts` (file picker, upload state counter,
validation, online upload, local caching, and offline queueing),
`api/documentBlobs.ts` (`snapshotBlobIds`), `app/page/{pageSections.svelte,imageUpload.svelte,sectionCommands.svelte}.ts`
(`pageImageBlobs`, blob reference sharing, `/file` slash command),
`editor/{pageClipboard,pageBlockClipboard}.ts` (copy/paste),
`PageBlockRenderer.svelte`, `PageSections.svelte`, `PageBody.svelte`, `AppOverlays.svelte`,
`imageLoader.ts` (shared image thumbnail loading, backoff retry, local queue
and owner-cached offline reading, and restore hooks), `blobQueue.ts` and
`offline.ts` (offline `blobs` queue, `hasQueuedUpload`, `reconcileDocumentBlobs`,
and SHA-256 deduplicated local blob cache), `workspaceCore.ts` and
`workspaceClient.ts` (GraphQL `uploadedBlobs` and `addBlobReference` online/offline routing, `uploadBlob` fallback, and local
WASM `uploaded_blobs` catalog), and `client.ts` (`uploadBlob`, `blobUrl`).

Related specs: [`blobs.spec.md`](../../../../../src/controller/blobs.spec.md)
(`FR-BLOB`, blob upload, list/search, download, and reference endpoints),
[`ImageBlock.spec.md`](ImageBlock.spec.md) (`FR-IMAGE`, shared picker portal,
blob queue, SHA-256 local blob cache, restoration, and thumbnail states),
[`PageSections.spec.md`](../page/PageSections.spec.md) (`FR-SECTION`, block
placement, removal, undo, clipboard), DR-0042, DR-0045, DR-0067, DR-0083,
DR-0092, DR-0099, and DR-0110.

## Context

A page is an ordered list of blocks where opaque widgets live in `map:blocks`
(DR-0014, DR-0060). A file block (`file`) attaches any file up to 50 MiB to a
page by storing a single record naming a blob document (`FR-BLOB`) alongside
its display metadata (`name`, `mediaType`, `size`, and optional `width`/`height`
for images). File bytes stay out of the CRDT document so pages remain small to
sync; image file cards lazily load a thumbnail preview, while non-image file
cards display their file icon, extension badge, and metadata without fetching
bytes until the user downloads the file.

## Actors

- **Writer** — a member who can write the page; inserts, removes, copies, and
  downloads file blocks.
- **Reader** — anyone who can read the page; views file cards, sees image
  thumbnails, and downloads attached files without mutating the page.

## Definitions

- **File block** — a page block of type `file` whose `file` record holds
  `{ blob, name, mediaType, size, width?, height? }` (DR-0099).
- **Size limit** — 50 MiB (`52,428,800` bytes), the blob upload limit
  (`FR-BLOB-001`).
- **Image file** — a file whose media type starts with `image/`.
- **File category** — one of `image`, `pdf`, `document`, `spreadsheet`,
  `presentation`, `archive`, `video`, `audio`, `code`, `text`, or `file`,
  derived from the file's media type and filename extension.

## Functional requirements

### Inserting and uploading

- **FR-FILE-001** On a page the member can write, the slash menu shall offer
  **File** (`/file`). Choosing it shall open the file picker portal
  (`FR-FILE-016`–`018`), allowing the writer to select a previously uploaded
  file or upload new files of any type via the system file picker or
  drag-and-drop; chosen or uploaded files shall be inserted as `file` blocks
  placed as a slash-inserted block is (`FR-SECTION-076`). Closing or cancelling
  the portal shall insert nothing.
- **FR-FILE-002** When the device is online, the page shall upload each file to
  `POST /api/blobs` with the page as `document` so the page becomes the blob's
  first referrer (`FR-BLOB-004`, `FR-BLOB-022`), record the blob id, filename,
  media type, byte size, and (for image files only) natural width and height in
  the inserted block, and cache a copy of the uploaded bytes in the local
  SHA-256 deduplicated blob cache (`FR-IMAGE-061`).
- **FR-FILE-003** The page shall not upload or queue a file larger than the
  50 MiB size limit (`FR-BLOB-001`), whether online or offline; it shall show
  an error naming the file and the 50 MiB limit and insert no block for that
  file, while other valid files in the same selection remain unaffected.
- **FR-FILE-004** When an upload is refused by the server, fails with a server
  error, or returns an unreadable response, the page shall show an error naming
  the file and reason and insert no block for that file; while at least one
  file is uploading, the upload counter shall remain greater than zero and
  return to zero once all uploads settle; if the member leaves the page before
  an online upload finishes, no block shall be inserted on the new page and an
  error shall name the files that were not added.
- **FR-FILE-005** When the device is offline, or when an upload fails to reach
  the server (`NetworkError`), inserting files on a writable page shall create
  a pending blob document (`FR-BLOB-019`), queue the file bytes in the offline
  `blobs` queue store via `queueBlobUpload`, and insert the file block at once.
  When offline storage is full or unavailable, the page shall show an error
  naming the file and insert no block.

### Tolerant parsing and card presentation

- **FR-FILE-006** Stored or pasted file block records shall be parsed tolerantly
  (DR-0067): records without a non-empty `blob` string shall be rejected,
  malformed or missing `name`, `mediaType`, or `size` fields shall fall back to
  `"Untitled file"`, `"application/octet-stream"`, and `0` respectively, and
  `width` and `height` shall be retained only when positive and finite.
- **FR-FILE-007** A file block shall render as a card (`<article>`) displaying
  the filename, formatted human-readable byte size (such as `0 B`, `842 B`,
  `14.2 KB`, `3.6 MB`), and media type or category label, adapting its layout
  to its own container width via container queries without clipping controls or
  truncating the filename with an ellipsis.
- **FR-FILE-008** For an image file (`image/*`), the file card shall display a
  thumbnail preview loaded from local queued bytes or `/api/blobs/{id}` (at
  once when eager, or once scrolled near the viewport), preserving the box
  without showing a broken image, and persisting downloaded bytes to the local
  blob cache via `onBlobDownloaded`.
- **FR-FILE-009** When an image file thumbnail is still uploading from another
  device (`409`), unavailable offline, redacted (`404`), or fails to load, the
  card shall show the matching status state and recover automatically on
  reconnection or queue confirmation (attempting one-shot local-cache
  restoration via `restoreMissingBlob` on writable `404`); when loading fails
  while online, the card shall offer a **Retry** button that retries loading
  immediately.
- **FR-FILE-010** For a non-image file, the file card shall display a
  category-styled file icon and uppercase extension badge for its category
  (`pdf`, `document`, `spreadsheet`, `presentation`, `archive`, `video`,
  `audio`, `code`, `text`, or generic `file`) without fetching the blob bytes
  from the server until download is requested.
- **FR-FILE-011** While a file block's blob is queued on this device, the card
  shall display a status badge (`Waiting to upload` or `Uploading…`) that
  tracks live transitions from the blob queue and clears once the upload is
  confirmed (`sent`) or dropped (`dropped`); while offline without a local
  queued copy, the card shall show an `Offline` status indicator.

### Downloading, access control, and block behavior

- **FR-FILE-012** Every file card with a valid blob id shall provide a
  one-click **Download** button whose accessible name includes the filename.
  Activating **Download** shall save the file under its original filename: from
  the loaded preview or local queued bytes without network requests when
  available locally (including offline), or by fetching `/api/blobs/{id}` when
  online and persisting downloaded bytes locally via `onBlobDownloaded`.
- **FR-FILE-013** When activating **Download** cannot complete because the
  device is offline without local bytes, the server answers `404` (removed or
  no access), the file is still uploading from another device (`409`), or the
  network request fails, the card shall announce a clear inline error without
  navigating away; on a writable `404`, the card shall attempt one-shot
  restoration via `restoreMissingBlob` and retry the download once if restored.
- **FR-FILE-014** File blocks shall display read-only to readers and on
  read-only pages: readers shall see file cards, thumbnails, and the
  **Download** button, while uploading new files shall require write access and
  read-only blocks shall not invoke write-only blob restoration.
- **FR-FILE-015** Copying, pasting, or duplicating a page containing file
  blocks shall preserve their blob ids and metadata without re-uploading bytes,
  registering the target page as a blob referrer (`FR-BLOB-015`); offline page
  reconciliation (`snapshotBlobIds`, `reconcileDocumentBlobs`, and
  `pageImageBlobs`) shall include `file` block blob ids so cleaned-up blobs are
  re-synced from the local cache on reconnect (`FR-IMAGE-063`); and file blocks
  shall not be offered in the view source picker (`VIEWABLE = false`).

### Uploaded-file picker portal

- **FR-FILE-016** Selecting an existing file in the `/file` picker portal shall
  insert a `file` block carrying that blob's id, name, media type, byte size,
  and (for images when known) natural width and height without re-uploading
  bytes, and shall register the target page as a referrer of the blob
  (`FR-BLOB-015`, queued offline via `FR-IMAGE-033`, warning once if refused).
- **FR-FILE-017** While online, the `/file` picker portal shall search and
  cursor-paginate all of the member's uploaded files via GraphQL
  `uploadedBlobs` (`FR-BLOB-050`–`052`), merge locally queued uploads at the top
  with their queue status, display image thumbnails or category/extension badges
  matching `FileBlock`, and allow uploading new files of any type via picker or
  drag-and-drop onto the dialog.
- **FR-FILE-018** While offline or when the listing request fails with a
  network error, the `/file` picker portal shall search and paginate the
  owner-scoped local GraphQL `uploaded_blobs` catalog (`FR-IMAGE-068`) merged
  with locally queued uploads via `WorkspaceClient` and allow queueing new file
  uploads offline (`FR-FILE-005`).
- **FR-FILE-019** While offline, when a file block references a blob verified
  to belong to the confirmed device owner in `WorkspaceCore` (`uploaded_blobs`)
  whose bytes reside in the local SHA-256 blob cache (`FR-IMAGE-061`),
  `FileBlock` shall display its image thumbnail (for `image/*`) and complete
  **Download** locally without network requests (DR-0110).

## Acceptance criteria

- `FR-FILE-001`, `FR-FILE-016`–`FR-FILE-019` — `web/src/lib/app/page/blobPicker.svelte.test.ts`,
  `web/src/lib/app/page/sectionCommands.svelte.test.ts`,
  `web/src/lib/components/media/BlobPickerDialog.test.ts`, and
  `web/src/lib/components/media/FileBlock.test.ts` verify opening the `/file`
  portal, searching and paginating online and offline, selecting an existing
  file and registering its referrer, uploading new files from the portal, and
  offline thumbnail/download support for owner-cached blobs.

- `FR-FILE-003`, `FR-FILE-006`, `FR-FILE-007`, `FR-FILE-010` —
  `web/src/lib/models/page/file.test.ts` verifies `FILE_SIZE_LIMIT`, tolerant
  `parseFileConfig` normalization and fallbacks, `fileCategory`,
  `fileExtension`, `fileCategoryLabel`, `formatFileSize`, and `isImageFile`.
- `FR-FILE-002`–`FR-FILE-005`, `FR-FILE-014` —
  `web/src/lib/app/page/fileUpload.svelte.test.ts` verifies `uploadFileBlocks`
  online upload via `POST /api/blobs` + `cacheBlobData`, image-only natural
  dimension probing, 50 MiB limit enforcement online and offline, server error
  handling, upload counter lifecycle, page-navigation abort error,
  offline/network-error queueing via `queueBlobUpload`, `QueueStorageError`
  handling, and read-only write guards.
- `FR-FILE-007`–`FR-FILE-014` —
  `web/src/lib/components/media/FileBlock.test.ts` verifies rich card rendering
  for non-image categories (icon + uppercase extension badge, zero eager
  downloads, key-only `hasQueuedUpload` mount probing without loading bytes),
  image thumbnail loading via `createImageLoader` (eager, lazy near viewport,
  loading progress, `409` uploading, offline, `404` redacted, writable one-shot
  restore, failed + **Retry** button), live queued status badge transitions
  (`waiting` -> `uploading` -> `sent`/`dropped`), one-click **Download** button
  (online fetch + `onBlobDownloaded` + original filename + delayed object URL
  revocation, offline local queued download with zero network calls, image
  preview reuse, and offline/`404`/`409`/server error announcements), read-only
  viewer behavior, and malformed/non-UUID blob safety.
- `FR-FILE-015` — `web/src/lib/api/documentBlobs.test.ts`,
  `web/src/lib/api/blobQueue.test.ts`,
  `web/src/lib/app/page/pageSections.svelte.test.ts`,
  `web/src/lib/app/page/imageUpload.test.ts`,
  `web/src/lib/app/page/imageReferences.test.ts`,
  `web/src/lib/editor/pageClipboard.test.ts`,
  `web/src/lib/app/page/viewSource.test.ts`, and
  `web/src/lib/app/canvas/canvasViewObjects.test.ts` verify file block blob
  extraction, offline resync reconciliation, copy/paste and page duplication
  referrer registration, and view source picker exclusion.
