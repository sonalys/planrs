# DR-0111: Offline GraphQL Parity

Status: accepted (2026-12-13)

## Context

`planrs` follows a local-first architecture (DR-0001, DR-0005, DR-0081) where
every offline-capable workspace query and mutation is served through a unified
GraphQL schema on the server (`/api/graphql`) and in WebAssembly
(`planrs-local-graphql` inside `WorkspaceCore`), bridged by a single
`WorkspaceSocket` / `WorkspaceClient` abstraction (`FR-SYNC-002`, `FR-REL-040`).

An audit of the web client identified six areas that drifted outside this
boundary and three smaller `LocalWorkspaceSocket` parity gaps:

1. **Theme catalog & user appearance** bypassed GraphQL via REST
   `/api/themes/catalog` and `/api/me/appearance`, duplicated state into raw
   `localStorage` (`planrs:theme-catalog`, `planrs:theme-appearance`), branched
   on `NetworkError` in `theme.svelte.ts`, and had no offline outbox — so
   offline appearance edits were silently overwritten on reconnect.
2. **Member plugin catalog** used REST `GET /api/plugins/catalog`, per-user
   `localStorage` (`pluginCatalog:${userId}`), and manual `isNetworkError`
   branching in `pluginCatalog.svelte.ts`.
3. **User & group directories** split across standalone `graphqlUsers()` /
   `graphqlShareUsers()`, admin REST `GET /api/users` and `GET /api/groups`,
   duplicate `localStorage` keys (`users` and `userSummaries`), and manual
   `connectionState.networkOnline` checks in `members.svelte.ts` and
   `share.svelte.ts`, leaving custom empty groups unavailable offline.
4. **Blob referrer registration & upload fallback** called REST
   `PUT /api/blobs/{id}/references/{document}` and `POST /api/blobs` directly
   from feature code (`imageUpload.svelte.ts`, `fileUpload.svelte.ts`,
   `linkPreviews.ts`) with duplicated `offline()` / `NetworkError` branching,
   and `linkPreviews.ts` (`shareLinkImagesWith`) lacked offline queueing and
   404 local-cache resync.
5. **Document scheduled automation status** issued a raw `fetch()` to
   `GET /api/documents/{id}/automations` behind a `connectionOnline` guard in
   `automations.svelte.ts`, hiding last-known schedule status offline.
6. **Structural document property writes** (`Mutation.updateDocumentProperties`)
   threw `OfflineUnavailableError` in `LocalWorkspaceSocket`, forcing
   `pagePropertyStore.ts` to maintain a parallel offline branch and
   `flushQueuedProperties()` loop across six lifecycle call sites without
   updating `WorkspaceCore` or cached documents for offline reload persistence.
7. **`LocalWorkspaceSocket` parity gaps**: `listDocuments(..., trashed: true)`
   bypassed `WorkspaceCore` with JS sorting and hardcoded `next_cursor: null`;
   `documentActivity` unconditionally threw offline; `userActivity` and
   `userDocuments` cached only page 1 in `localStorage`; and
   `documents.svelte.ts` kept dead `catch (isNetworkError)` fallback logic.

Related specs: [`workspaceSocket.spec.md`](../../web/src/lib/api/workspaceSocket.spec.md)
(`FR-REL-040`–`051`), [`relations.spec.md`](../../src/controller/relations.spec.md)
(`FR-GRAPHQL-030`–`038`, `FR-GRAPHQL-057`), [`themes.spec.md`](../../src/controller/themes.spec.md)
(`FR-THEME-020`–`023`), [`plugins.spec.md`](../../src/controller/plugins.spec.md)
(`FR-PLUGIN-070`, `FR-PLUGIN-108`), [`blobs.spec.md`](../../src/controller/blobs.spec.md)
(`FR-BLOB-015`–`016`, `FR-BLOB-041`), [`automations.spec.md`](../../crates/planrs-automation/automations.spec.md)
(`FR-AUTO-025`, `FR-AUTO-307`, `FR-AUTO-311`), and
[`session.spec.md`](../../web/src/lib/app/core/session.spec.md)
(`FR-SESSION-003`, `010`, `011`, `017`, `020`–`022`).

## Decision

1. **Extend the shared GraphQL schema (`planrs-api`, `src/controller/graphql.rs`,
   `planrs-local-graphql`) and remove deprecated JSON REST endpoints:**
   - Add shared Juniper DTOs in `crates/planrs-api/src/graphql.rs` for
     `DirectoryUser`, `GroupSummary`, `ThemeCatalog`, `UserAppearance`,
     `PluginCatalog`, `DocumentAutomationStatus`, `ActivityPerson`,
     `DocumentActivity`, `UserActivityEntry`, and `UserActivityPage`.
   - Expose offline-capable workspace operations on both server GraphQL and
     `planrs-local-graphql`: `Query.users` (returning all live accounts for
     administrators and members + admins for non-admin members, `FR-GRAPHQL-032`),
     `Query.groups`, `Query.themeCatalog`, `Query.myAppearance`,
     `Query.pluginCatalog`, `Query.documentAutomations(id)`,
     `Mutation.updateMyAppearance(patchJson)`,
     `Mutation.addBlobReference(blobId, documentId)`, `documentActivity`,
     `userActivity`, `userDocuments`, and `updateDocumentProperties`, bumping
     `planrs_local_graphql::SNAPSHOT_VERSION` to `5` (skipping `4`, reserved by
     DR-0110) so pre-existing snapshots are cleanly rebuilt on next load
     (DR-0032).
   - Port all remaining online-only JSON data & admin endpoints onto
     `/api/graphql` (`Mutation.{createUser,updateUser,deleteUser,createGroup,deleteGroup}`,
     `Query.invitations`, `Mutation.{createInvitation,revokeInvitation,archiveInvitation}`,
     `Mutation.previewLink`, `Query.{adminPlugins,adminPluginIndexes,adminPluginStore,adminPluginLogs}`,
     `Mutation.{addPluginIndex,removePluginIndex,inspectPlugin,installPlugin,updatePlugin,removePlugin,inspectPluginUpdate,upgradePlugin,restartPluginBackground,clearPluginStorage}`,
     `Query.{adminThemes,adminThemeIndexes,adminThemeStore}`, and
     `Mutation.{addThemeIndex,removeThemeIndex,inspectTheme,installTheme,updateTheme,removeTheme,inspectThemeUpdate,upgradeTheme}`),
     preserving all authorization, SSRF, validation `problems`, and
     `Sec-Fetch-Site` cross-origin refusal rules (`execute_graphql_http` rejects
     cross-origin browser requests with `403`).
   - **Remove all deprecated JSON REST endpoints without backwards-compat
     aliases.** Only non-GraphQL-friendly endpoints remain on HTTP/REST:
     WebSocket (`GET /api/ws`), raw binary blob transfer (`POST /api/blobs`,
     `GET /api/blobs/{id}`), and HTTP-cookie/redirect/signed-out bootstrap auth
     routes (`GET/POST /api/setup`, `POST /api/login`, `POST /api/logout`,
     `GET /api/auth/methods`, `GET /api/auth/oidc/{login,callback}`,
     `GET/POST /api/invitations/code/{code}{,/accept}`). Keep `graphqlMe()`
     strictly online-only per DR-0040.

2. **Unify offline caching, outboxes, and replay inside `WorkspaceClient` /
   `LocalWorkspaceSocket` / `WorkspaceCore`:**
   - **Appearance outbox:** Coalesce offline/network-failed `updateMyAppearance`
     patches last-writer-wins in a dedicated outbox (`appearancePatch`), apply
     them optimistically to `WorkspaceCore`, count them in `countUnsentChanges()`
     (so the sync indicator, sign-out confirmation, ended-session notice, and
     other-account guard all include them), prevent `myAppearance()` from
     overwriting queued local changes with stale server data, and replay on
     reconnect after owner confirmation (`FR-SESSION-017`). Retire raw
     `localStorage` `planrs:theme-catalog` and `planrs:theme-appearance`,
     keeping `planrs:theme-boot` strictly as the derived synchronous pre-paint
     CSS artifact read by `web/index.html`.
   - **Plugin catalog & user/group directories:** Persist server responses into
     `WorkspaceCore` and serve offline reads via local GraphQL. Retire
     `graphqlUsers()`, `graphqlShareUsers()`, `pluginCatalog:${userId}`, and
     duplicate `localStorage` `'users'` / `'userSummaries'` caches.
   - **Blob uploads & references:** Route `addBlobReference` through GraphQL
     inside `WorkspaceClient` (and `blobQueue.ts` replay) with built-in offline
     queueing, unsynced-document and queued-upload deferral, session-ended
     preservation, and 404 local-cache resync (DR-0092). Encapsulate raw binary
     `POST /api/blobs` upload + `queueBlobUpload` fallback inside
     `WorkspaceClient.uploadBlob()`. Route `imageUpload.svelte.ts`,
     `fileUpload.svelte.ts`, and `linkPreviews.ts` (`shareLinkImagesWith`)
     exclusively through `workspace`.
   - **Structural property writes:** Implement optimistic local persistence
     (updating both `WorkspaceCore` and cached document summaries so offline
     moves survive reloads) and outbox replay directly inside
     `LocalWorkspaceSocket` and `WorkspaceClient.flushDocumentMutations()`
     (replaying after queued creations and before trash mutations, deferring
     edits on unsynced documents/parents). Retire `flushQueuedProperties()`
     from `pagePropertyStore.ts` and `coreLifecycle`.
   - **Trash, document activity, and profile pages:** Retain trashed document
     rows in `WorkspaceCore` for authenticated principals regardless of the
     active rotating offline set so `LocalWorkspaceSocket.listDocuments(...,
     trashed: true)` executes through `WorkspaceCore` with real cursor
     pagination (`next_cursor`). Cache `documentActivity(id)` and accumulated
     `userActivity` / `userDocuments` entries inside `WorkspaceCore` so
     author/editor metadata and multi-page member profiles work offline.

3. **Keep feature code connectivity-agnostic:** Remove manual
   `networkOnline` / `connectionOnline` / `offline()` / `NetworkError`
   branching from `theme.svelte.ts`, `pluginCatalog.svelte.ts`,
   `members.svelte.ts`, `share.svelte.ts`, `imageUpload.svelte.ts`,
   `fileUpload.svelte.ts`, `linkPreviews.ts`, `automations.svelte.ts`,
   `pagePropertyStore.ts`, and dead fallback catches in `documents.svelte.ts`.

## Consequences

- **Positive** — Single transport contract across online and offline execution;
  offline appearance edits and structural moves survive reload and replay
  safely on reconnect; link-preview thumbnail sharing works offline; empty
  custom groups and multi-page profiles remain visible offline; and feature
  modules stop duplicating error classification and `localStorage` caches.
- **Negative** — Larger `LocalDatabase` schema in `planrs-local-graphql`
  (triggering one-time snapshot invalidation via `SNAPSHOT_VERSION = 5`) and
  slightly more WASM serialization during online cache write-throughs.
- **Invariants** —
  - Unauthenticated visitors never receive non-default workspace themes
    (`FR-THEME-020`), member lists (`FR-GRAPHQL-030`), group lists
    (`FR-GRAPHQL-034`), plugin catalogs (`FR-PLUGIN-070`), or private
    automation statuses (`FR-AUTO-025`, `FR-AUTO-307`).
  - `graphqlMe()` remains strictly online-only (DR-0040); no queued mutation
    (document, property, trash, relation, blob, or appearance) replays until
    the server confirms the device owner (`FR-SESSION-017`, `FR-SESSION-020`).
  - Ended sessions (`401`) preserve all queued edits including appearance and
    property patches (`FR-SESSION-011`).
  - Explicit sign-out clears `WorkspaceCore`, all queues, and `planrs:theme-boot`
    while preserving explicit light/dark `color-scheme` (`FR-SESSION-004`,
    `FR-SESSION-009`).
- **Follow-up** — Only non-GraphQL-friendly endpoints remain outside
  `/api/graphql`: WebSocket (`/api/ws`), binary blob upload/download
  (`/api/blobs`, `/api/blobs/{id}`), and HTTP-cookie/redirect/signed-out auth
  bootstrap routes (`/api/setup`, `/api/login`, `/api/logout`, `/api/auth/*`,
  `/api/invitations/code/*`).

## Alternatives considered

- **Keep ad-hoc `localStorage` keys alongside `WorkspaceCore`** — Rejected:
  fragmented caches drifted out of sync on pruning, sign-out, and account
  switch, duplicated pagination/filtering logic in JS, and broke the DR-0001
  single-snapshot local GraphQL guarantee.
- **Keep duplicate REST endpoints alongside GraphQL for backwards
  compatibility** — Rejected: `planrs` controls both server and web client and
  has no external REST compatibility contract for these JSON operations;
  keeping two parallel surfaces doubled routing, error-mapping, and test
  maintenance.
- **Move HTTP-cookie/redirect auth routes into `/api/graphql`** — Rejected:
  `recover_session` (`FR-AUTH-016`) refuses stale session cookies on
  `/api/graphql` with `401` before GraphQL execution, while signed-out
  bootstrap, login, logout (`Clear-Site-Data`, `FR-AUTH-018`), OIDC 302
  redirects, and invitation redemption require HTTP-level cookie/redirect
  semantics outside authenticated GraphQL.
- **Pass theme/plugin manifests as deeply typed Juniper object trees** —
  Rejected: `planrs-themes` is server-only (DR-0105) and `planrs-automation`
  is outside `planrs-api`; carrying validated JSON payloads inside typed
  GraphQL wrappers (mirroring `Document.properties`) preserves `DR-0081` crate
  boundaries and three-state patch semantics (`PatchOption`) cleanly.

## Code anchors

- `crates/planrs-api/src/graphql.rs` — shared Juniper GraphQL DTOs.
- `src/controller/graphql.rs`, `src/controller/{blobs,automations,users,groups,invitations,link_previews,themes,plugins}.rs`, `src/controller/router.rs` — server GraphQL resolvers and operation modules (replacing all removed JSON REST handlers).
- `crates/planrs-local-graphql/src/{lib,db,schema,tests}.rs` — local GlueSQL tables, `SNAPSHOT_VERSION = 5`, and local GraphQL parity resolvers.
- `crates/planrs-wasm/src/workspace_core.rs` — trashed-document retention across `offline_set` filtering for authenticated principals.
- `web/src/lib/api/{workspaceCore,workspaceCache,workspaceGraphqlMappers,workspaceClient,workspaceQueue,blobQueue,graphql,offlineDocumentStore,offlineDb,cleanup}.ts` — unified transport, caches, outboxes, and replay.
- `web/src/lib/app/{core/theme.svelte,plugins/pluginCatalog.svelte,workspace/members.svelte,workspace/share.svelte,workspace/workspaceLoad,page/imageUpload.svelte,page/fileUpload.svelte,page/linkPreviews,automations/automations.svelte,page/pagePropertyStore,core/documents.svelte,core/connection.svelte,boot}.ts` — connectivity-agnostic feature consumers.
- `src/controller/tests/graphql_relations.rs`, `crates/planrs-local-graphql/src/tests.rs`, `crates/planrs-wasm/src/workspace_core/tests.rs`, `web/src/lib/api/workspaceSocket.test.ts`, `web/src/lib/api/workspaceCore.test.ts` — parity and offline replay test suites.
