# Relation Transport Specification

Status: implemented (2026-12-13)

Registry: [`docs/specs/README.md`](../../../../docs/specs/README.md).

Scope: the client relation transport shared by the online GraphQL socket and the
offline WASM core, including relation reads, batched saves, per-object caching,
and the offline outbox.

Implemented by: `workspaceSocket.ts` (facade), `workspaceCache.ts`,
`workspaceGraphqlMappers.ts`, `workspaceClient.ts`, `workspaceCore.ts`,
`graphql.ts`, and `workspaceQueue.ts`.

Related specs: [relations.spec.md](../../../../src/controller/relations.spec.md)
(server contract), [ShareDialog.spec.md](../components/auth/ShareDialog.spec.md)
(consumer), [product.spec.md](../../../../docs/specs/product.spec.md)
(`FR-SYNC`), and DR-0005 / DR-0008 / DR-0103 / DR-0111.

## Definitions

- **Remote transport** — GraphQL over `/api/graphql`.
- **Local transport** — WASM GraphQL over the cached workspace snapshot.
- **Queued edit** — an access relation mutation stored in the offline outbox.

## Functional requirements

### Reading relations

- **FR-REL-001** `objectRelations(type, id)` shall continue to read the direct
  relations of one document or folder.
- **FR-REL-010** `folderRelations(keys)` shall read the relations of several
  folders in one remote request.
- **FR-REL-011** The remote transport shall issue exactly one
  `folderRelations(keys)` GraphQL query per call, regardless of the number of
  keys.
- **FR-REL-012** The remote transport shall cache each returned folder snapshot
  under its per-object cache key, including an empty snapshot for a folder with
  no relations.
- **FR-REL-013** When offline, `folderRelations(keys)` shall seed the WASM core
  with the cached workspace relations plus the cached per-folder snapshots and
  read the result locally.
- **FR-REL-014** If the local core returns no relation rows and a cached
  snapshot exists, the local transport shall fall back to the cached rows.
- **FR-REL-015** `folderRelations` shall overlay queued offline folder edits
  before returning.
- **FR-REL-016** The relation cache shall retain the last server snapshot so a
  later offline share dialog can display inherited access.
- **FR-REL-017** `inheritedRelations(objectType, objectId)` shall read
  effective inherited relations in one remote request, cache each result under
  a per-object cache key, and fall back to the stateless WASM resolver (merging
  authoritative per-folder caches, queued offline folder edits, and the cached
  inherited snapshot without polluting the single-principal workspace core)
  while offline (DR-0103).

### Writing relations

- **FR-REL-020** `setRelation` and `deleteRelation` shall remain available for
  single-edit callers.
- **FR-REL-030** `applyRelationChanges(changes)` shall send a set of edits as
  one remote `applyRelationChanges` mutation when online.
- **FR-REL-031** *(amended by DR-0103)* The batched mutation payload shall omit
  `relation` for deletes and include `viewer`, `editor`, or `none` (including
  `subject_id: "inherit"` with `relation: "none"`) for sets.
- **FR-REL-032** When offline, `applyRelationChanges` shall enqueue every edit
  in the outbox and update each object's cached snapshot.
- **FR-REL-033** When the remote batch fails with a network error, the
  transport shall mark the connection offline and queue every edit.
- **FR-REL-034** When the remote batch fails with an authorization or validation
  error, the transport shall surface the error without queuing it; a refusal
  because the session ended shall queue the edit instead (`FR-SESSION-011`).
- **FR-REL-035** The outbox shall remain last-writer-wins per
  `(subject, object type, object id)`.
- **FR-REL-036** On reconnect, queued edits shall replay in order; rejected
  edits shall be dropped and reported. An edit refused because the session
  ended stays queued, and replay stops until a sign-in (`FR-SESSION-011`).

### Compatibility

- **FR-REL-040** The remote and local transports shall expose the same
  `WorkspaceSocket` operation set so feature code never branches on
  connectivity.
- **FR-REL-041** The local GraphQL schema shall expose `folderRelations` with
  the same response shape as the server.
- **FR-REL-042** *(amended by DR-0111)* `WorkspaceSocket.listUsers()` shall
  request the authenticated `users` directory including `groups` and profile
  fields through the unified transport, retiring standalone `graphqlUsers()`
  and `graphqlShareUsers()` (DR-0094, DR-0111).
- **FR-REL-043** The local GraphQL schema shall expose
  `inheritedRelations(objectType, objectId)` with the same effective resolution
  and response shape as the server (DR-0103).
- **FR-REL-044** `WorkspaceSocket` and `planrs-local-graphql` shall expose
  `themeCatalog`, `myAppearance`, and `updateMyAppearance` with remote/local
  parity; offline or network-failed appearance writes shall coalesce
  last-writer-wins in an offline outbox counted as unsent changes
  (`FR-SESSION-003`, `FR-SESSION-010`), update `WorkspaceCore` optimistically,
  replay on reconnect after account confirmation (`FR-SESSION-017`), and never
  be overwritten by stale server reads while queued (DR-0111).
- **FR-REL-045** `WorkspaceSocket` and `planrs-local-graphql` shall expose
  `pluginCatalog` with remote/local parity, caching the last fetched member
  plugin catalog inside `WorkspaceCore` without raw per-user `localStorage`
  catalog caches or feature-layer network-error branching (DR-0111).
- **FR-REL-046** `WorkspaceSocket` and `planrs-local-graphql` shall expose
  `listUsers` and `listGroups` with remote/local parity, storing member and
  group directories (including empty custom groups) inside `WorkspaceCore`
  without duplicate `localStorage` user caches or feature-layer connectivity
  branching (DR-0111).
- **FR-REL-047** `WorkspaceSocket` and `WorkspaceClient` shall expose
  `addBlobReference(blobId, documentId)` (using GraphQL online, with built-in
  offline queueing, unsynced-document and queued-upload deferral, session-ended
  preservation, and 404 local-cache resync) and `uploadBlob(file, page)`
  (uploading raw bytes over REST `POST /api/blobs` online with automatic
  fallback to `queueBlobUpload` on network failure), so image, file, and
  link-preview feature code never branches on connectivity (DR-0111).
- **FR-REL-048** `WorkspaceSocket` and `planrs-local-graphql` shall expose
  `documentAutomations(id)` with remote/local parity, caching last-known
  scheduled automation statuses per document in `WorkspaceCore` for offline
  reads (DR-0111).
- **FR-REL-049** `LocalWorkspaceSocket.updateDocumentProperties` and
  `planrs-local-graphql`'s `updateDocumentProperties` mutation shall apply
  structural property patches optimistically to the local document cache and
  `WorkspaceCore` (surviving offline reloads), enqueue them for replay inside
  `WorkspaceClient.flushDocumentMutations()` after queued creations and before
  trash mutations (deferring edits targeting unsynced documents or parents),
  and preserve queued patches across ended sessions (`FR-SESSION-011`,
  DR-0111).
- **FR-REL-050** `LocalWorkspaceSocket.listDocuments(..., trashed: true)` shall
  execute through `WorkspaceCore`'s local GraphQL `documents(trashed: true)`
  query with cursor pagination (`next_cursor`), and `WorkspaceCore` shall
  retain trashed document summaries for authenticated principals regardless of
  the active rotating offline set (DR-0111).
- **FR-REL-051** `WorkspaceSocket` and `planrs-local-graphql` shall cache
  `documentActivity(id)` and accumulated `userActivity` / `userDocuments` pages
  inside `WorkspaceCore` so previously fetched authorship/editor metadata and
  multi-page member profile lists remain queryable offline with cursor
  pagination (DR-0111).

## Acceptance criteria

- `workspaceSocket.test.ts` and `workspaceCore.test.ts` cover remote
  folder-chain batching, per-folder caching, `inheritedRelations`
  remote/offline fallback, batched saves (including `none` and `inherit`),
  offline queueing, appearance outbox coalescing/replay, plugin catalog,
  users/groups directories, `addBlobReference` / `uploadBlob` fallback and
  resync, `documentAutomations`, optimistic `updateDocumentProperties` replay,
  `WorkspaceCore`-backed trashed pagination, and cached `documentActivity` /
  `userActivity` / `userDocuments` pages.
- `src/controller/tests.rs` (`src/controller/tests/graphql_relations.rs`) covers
  the server `folderRelations`, `inheritedRelations`, `applyRelationChanges`,
  `users`, `groups`, `themeCatalog`, `myAppearance`, `updateMyAppearance`,
  `pluginCatalog`, `documentAutomations`, and `addBlobReference` GraphQL fields.
- `crates/planrs-local-graphql/src/tests.rs` and
  `crates/planrs-wasm/src/workspace_core/tests.rs` cover local
  `folderRelations`, `inheritedRelations`, `none`/`inherit` mutations,
  `users`, `groups`, `themeCatalog`, `myAppearance`/`updateMyAppearance`,
  `pluginCatalog`, `documentAutomations`, `documentActivity`, `userActivity`,
  `userDocuments`, `updateDocumentProperties`, and trashed-document retention.

## Out of scope

- Server authorization and route behavior: [relations.spec.md](../../../../src/controller/relations.spec.md).
- Dialog presentation: [ShareDialog.spec.md](../components/auth/ShareDialog.spec.md).
- IndexedDB snapshot layout: product spec (`FR-SYNC`) and DR-0001.

## Open questions

- Should the batched save be retried as a unit after a partial server failure,
  or should the client re-fetch and diff again? DR-0008 records the current
  error-and-refresh behavior.
