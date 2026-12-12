# DR-0100: Where a member has commented is projected from a register: a table the server writes with each update, a store the device writes with each copy; the device that writes a comment keeps the register in line

Status: accepted (2026-12-12); builds on DR-0060 (register-based CRDT document
projections), DR-0061 (where a member is tagged), DR-0050 (an update and its
projections in one statement), DR-0092 (IndexedDB v7 offline schema), and
DR-0099 (rich opaque `comments` / child `comment` blocks)

## Context

DR-0099 added embedded page comment sections (`comments` blocks in `map:blocks`
owning child `comment` blocks via `map:parents`, whose `author`, `body`,
`createdAt`, `editedAt?`, `resolved?`, `replyTo?`, `mentions?`, and vote/reaction
fields live in `map:fields`). Comments that `@`-mention members already
propagate into `map:mentions` and `document_mentions` (DR-0061, `FR-COMMENT-017`),
so tagged members see those pages under **Tagged in** on their profile.

Members also want a **Commented on** list on their profile showing every
readable, non-trashed page where that member currently has at least one active
comment, with full online and offline parity
([`UserProfile.spec.md`](../../web/src/lib/components/auth/UserProfile.spec.md)
`FR-PROFILE-007`, `FR-PROFILE-008`), mirroring **Tagged in** (DR-0061).

Two things were missing:

- **No commenter register in the CRDT.** Listing where a member has commented
  without a register would require decoding every document's block tree and
  `map:fields` on both the server and the device, violating DR-0060's rule that
  the server projects only registers and never interprets block payloads.
- **No server or device projection.** Neither Postgres nor IndexedDB stored an
  index of `(document_id, user_id)` for comment authors.

## Decision

### The CRDT register (`map:commenters`) and device reconciliation

- Every document gains a dedicated map register `map:commenters`
  (`COMMENTERS_ROOT`, keyed by member id with value `true`, capped at
  `MAX_REFERENCES`, `FR-COLLAB-088`). Adding a member already present writes
  nothing, concurrent registrations of the same member converge without
  conflict, and the server observes deep changes on `map:commenters`
  (`take_commenters_changed`) without setting `structure_changed`.
  `map:commenters` is excluded from `mentioned_members()` so commenter entries
  can never pollute `map:mentions`.
- Adding a new CRDT root (`map:commenters`) raises the WebSocket wire version
  from `8` to `9` (`FR-WS-017`, regenerating Rust/TS codecs and shared vectors
  and appending the unchanged editor schema fingerprint for wire 9 in
  `schemaFingerprint.json`) so older tabs reload before editing comments.
- The shared core derives active commenters from the document's shown blocks
  and fields (`CrdtDocument::commented_members`, `FR-COLLAB-090`):
  - A block counts only if it is shown (`list:display-order` and `map:blocks`
    with matching `id`), has `type == "comment"`, has a shown parent in
    `map:parents` that is a top-level shown block of `type == "comments"`, and
    holds a non-empty string `author`, a non-empty trimmed string `body`, and a
    valid RFC 3339 `createdAt` timestamp in `map:fields` (matching DR-0099 and
    `FR-COMMENT-014`).
  - Deleted comments, comments whose parent `comments` block was removed (or
    concurrently deleted, leaving an orphaned child), retyped blocks, stale
    `map:fields` entries, and malformed comments are excluded.
  - Resolved comments and 1-level thread replies remain active comments (their
    authors stay in the register until those comments are deleted).
  - Likes, dislikes, and emoji reactions never register a member as a commenter.
- `CrdtDocument::reconcile_commenters` brings `map:commenters` into exact
  agreement with `commented_members()` in one transaction and writes nothing
  when already in line (`FR-COLLAB-090`), exposed to the browser through WASM
  (`commenters`, `setCommenter`, `reconcileCommenters`).
- The browser reconciles commenters whenever it writes a document:
  - In `writePageBlocksOutcome` (`pageDocument.svelte.ts`), `reconcileCommenters`
    runs synchronously inside the same merged update as block mutations
    (posting, editing, deleting, or undoing comments, or removing a `comments`
    block), so there is zero race if the user navigates to a profile
    immediately after commenting.
  - In `pageCollaboration.svelte.ts`, the debounced and on-close register
    reconcile (`MENTION_RECONCILE_DELAY` / `flushMentionReconcile`) reconciles
    both `map:mentions` and `map:commenters` in one merged update, covering
    editor-driven removals and undos of `comments` blocks.
  - In `documentSockets.ts` (`withDocumentSocket`) and `replicas.ts`
    (`openReplica.write`), `reconcileCommenters` runs alongside
    `reconcileMentions` with the write.
- **Reconcile strategy for pre-existing documents:** Documents created with
  `comments` blocks under DR-0099 before DR-0100 have an empty `map:commenters`
  until a writer next edits the document, at which point `reconcileCommenters()`
  scans all active comments on the page (including pre-existing ones) and
  populates `map:commenters`, projecting them atomically to Postgres and
  IndexedDB. The server never writes synthetic CRDT updates or reads `comment`
  block payloads directly.

### The server projects the register into `document_comments`

- Migration `migrations/202612120001_document_comments.sql` creates
  `document_comments (document_id UUID, user_id UUID, commented_at TIMESTAMPTZ)`
  with `PRIMARY KEY (document_id, user_id)`, `ON DELETE CASCADE` on
  `documents(id)`, and `document_comments_user_recent_idx (user_id, commented_at
  DESC, document_id DESC)` (`FR-COLLAB-089`).
- When a stored update changed `map:commenters`, `APPEND_UPDATE`
  (`src/adapters/postgres/documents.rs`) deletes rows for members no longer in
  the register and inserts newly registered members with `event.created_at`
  using `ON CONFLICT (document_id, user_id) DO NOTHING` (so a member who still
  has an active comment keeps their recorded `commented_at`, and removing all
  comments then commenting again records the new time). An update that does not
  touch `map:commenters` binds `NULL` (`$10`) and skips the CTEs.
- Cloned documents (`clone_document_with_id`) and batch-created or batch-cloned
  documents (`plan_batch_document` / `COPY_DOCUMENT_COMMENTS` in
  `src/adapters/postgres/batch.rs`) start with the commenters named by their
  stored `map:commenters` register (since cloning preserves the page's
  `comments` blocks and children). Entries that are not valid `UserId` UUIDs
  are ignored; ids are not checked against `users`.
- `InMemoryDocumentRepository` mirrors PostgreSQL projection, cloning, batching,
  and listing behavior identically.
- `WorkspaceBackend::user_comments` (`src/services/workspace.rs`) and GraphQL
  `Query.userComments(userId, before, limit)` (`src/controller/graphql.rs`)
  list documents where the member has commented, newest first, excluding
  trashed documents and filtering through `filter_readable_documents_with_relations`
  and `PageScan` with `<commented_at>|<document_id>` cursors (`FR-PROFILE-007`).

### The device projects the register into IndexedDB (version 8)

- The browser's `planrs-offline` IndexedDB upgrades from version `7` (DR-0092)
  to version `8` (`web/src/lib/api/offlineDb.ts`), adding a `commenters` object
  store (`{ id, members, since }`) with a multi-entry index `member` on
  `members`, leaving all existing stores untouched.
- `offlineCommentersStore.ts` and `offlineDocumentStore.ts` project
  `document.commenters()` inside the exact same IndexedDB transaction as
  `documents` and `mentions` whenever a copy is written, updated, rolled back,
  or deleted (`FR-SYNC-046`), preserving `since` per member while they remain
  registered and keeping pending in-memory copies visible to
  `readCommentedDocuments(member)` before flush.
- Online, `WorkspaceClient.userComments` queries the server's `userComments`
  GraphQL field; offline (or when the network fails), `WorkspaceCache.userComments`
  intersects `readCommentedDocuments(userId)` with the cached document
  summaries the signed-in viewer may read, excluding trashed documents, newest
  first by `since`, returning an empty page rather than an error when none are
  held (`FR-PROFILE-008`).

### Member profile UI

- `UserProfile.svelte` adds a **Commented on** panel alongside **Recent
  activity**, **Created**, and **Tagged in** (`FR-PROFILE-007`,
  `FR-PROFILE-008`), stacking **Created**, **Tagged in**, and **Commented on**
  down the right column beside **Recent activity** (`grid-row: span 3` on
  desktop, single-column on narrow viewports), reusing the same entry button,
  `<time datetime>`, `Chip` count badge, empty/error/retry states, and **Load
  more commented pages** pagination control.

## Consequences

- **Positive** — One indexed SQL query on the server and one multi-entry
  IndexedDB read on the device list where a member has commented without
  decoding documents; full online/offline/ReBAC/trash/clone parity; atomic
  commenter reconciliation on block writes eliminates navigation races when
  clicking an author's profile right after posting or deleting a comment;
  server-authoritative `commented_at` prevents client clock skew or spoofing.
- **Negative** — Adding `map:commenters` bumps `WIRE_VERSION` from 8 to 9,
  triggering a one-time reload on open tabs across upgrades (`FR-WS-017`). A
  member who posts a second comment on a page where they already have an active
  comment keeps the `commented_at` timestamp from when they were first recorded
  on that page (matching `Tagged in`'s `mentioned_at` semantics in DR-0061;
  recent edits remain ordered by latest edit in **Recent activity**). Documents
  with comments created before DR-0100 populate `map:commenters` on their next
  local edit rather than via a server-side CRDT rewrite.
- **Invariants** —
  - The server writes to no document for commenter projection (DR-0060).
  - `map:commenters` is the sole input to both Postgres (`document_comments`)
    and IndexedDB (`commenters`) projections.
  - `document_comments` changes only in `APPEND_UPDATE` (when `map:commenters`
    changed), `clone_document_with_id`, `apply_document_batch`, or cascade
    delete of `documents`.
  - IndexedDB `commenters` changes only in the same transaction as `documents`
    and `mentions`.
  - `map:commenters` never triggers `structure_changed` and is excluded from
    `mentioned_members()`.
- **Follow-up** — Optional future enhancements: tracking latest-comment time or
  comment counts per document if product requirements later call for re-sorting
  on repeat comments.

## Alternatives considered

- **Server scans `comment` blocks directly during `APPEND_UPDATE` (no register)** —
  Rejected because it violates DR-0060/DR-0061's separation between server
  storage and block schemas and would require every offline device to decode
  all cached CRDT snapshots to answer `userComments`.
- **Store the latest comment `createdAt` timestamp inside `map:commenters`** —
  Rejected because client-supplied timestamps can be skewed or spoofed to pin
  pages to the top of profiles, concurrent comments from two devices would
  suffer LWW timestamp races, and repeat comments would rewrite the register
  and `document_comments` on every post. Using server `event.created_at` with
  boolean presence mirrors DR-0061 cleanly and keeps **Recent activity** as the
  latest-edit feed.
- **Keep `map:commenters` inside `map:mentions`** — Rejected because tagging a
  member (`@mention` / `$user` property) and authoring a comment are distinct
  product concepts with separate profile sections; conflating them would break
  both lists.
- **Server startup backfill scanning all stored CRDT snapshots** — Rejected to
  keep startup fast, preserve the register-only invariant across server and
  offline IndexedDB, and avoid server-authored CRDT updates; `comments` blocks
  landed in DR-0099 and reconcile automatically on the next edit.

## Code anchors

- `crates/planrs-crdt/src/{registers,lib,sync}.rs` — `COMMENTERS_ROOT`,
  `commenters`, `set_commenter`, `remove_commenter`, `commented_members`,
  `reconcile_commenters`, `take_commenters_changed`.
- `crates/planrs-wasm/src/crdt.rs` — `commenters`, `setCommenter`,
  `reconcileCommenters`.
- `src/controller/websocket.protocol` (wire version 9), `ws_messages.rs`,
  `web/src/lib/api/wire.ts`, `web/src/test/wireCodec.ts`,
  `web/src/lib/api/wire.vectors.json`, `web/src/lib/editor/schemaFingerprint.json`.
- `migrations/202612120001_document_comments.sql`;
  `crates/planrs-api/src/lib.rs` (`UserCommentEntry`, `user_comments`);
  `src/ports/repository/{documents,batch}.rs` (`DocumentComment`,
  `list_documents_commented_by`, `PlannedDocument::commenters`);
  `src/services/{planning,workspace}.rs` (`commented_members`,
  `plan_batch_document`, `user_comments`);
  `src/adapters/document_cache.rs` (`Append::commenters`, `Applied::commenters`);
  `src/adapters/postgres/{documents,batch}.rs` (`APPEND_UPDATE`,
  `clone_document_with_id`, `COPY_DOCUMENT_COMMENTS`,
  `list_documents_commented_by`);
  `src/adapters/memory/documents.rs`;
  `src/controller/graphql.rs` (`userComments`).
- `web/src/lib/api/{offlineDb,offlineCommentersStore,offlineDocumentStore,offline}.ts`
  — IndexedDB v8 `commenters` store and `readCommentedDocuments`;
  `web/src/lib/api/{workspaceCache,workspaceGraphqlMappers,workspaceClient,workspaceSocket}.ts`
  — `userComments`;
  `web/src/lib/app/page/{pageDocument,pageCollaboration}.svelte.ts`,
  `web/src/lib/api/{documentSockets,replicas}.ts` — commenter reconciliation;
  `web/src/lib/components/auth/UserProfile.svelte` — **Commented on** section.
