# GraphQL Relation Specification

Status: implemented (2026-12-13)

Registry: [`docs/specs/README.md`](../../docs/specs/README.md).

Scope: the server-side relation GraphQL API used by sharing and the
authenticated member directory, including authorization and validation.

Implemented by: `src/controller/graphql.rs`, `src/services/workspace.rs`, `src/ports/repository.rs` (`src/ports/repository/access.rs`), and the
Postgres (`src/adapters/postgres/access.rs`) and in-memory (`src/adapters/memory/access.rs`) access repositories.

Related specs: [ShareDialog.spec.md](../../web/src/lib/components/auth/ShareDialog.spec.md)
(client flow), [workspaceSocket.spec.md](../../web/src/lib/api/workspaceSocket.spec.md)
(transport), [product.spec.md](../../docs/specs/product.spec.md) (`FR-ACCESS`,
`FR-SYNC`), and DR-0003 / DR-0008 / DR-0103 / DR-0111.

## Authorization model

- **FR-GRAPHQL-001** Folder sharing shall require workspace-administrator
  capability.
- **FR-GRAPHQL-002** *(amended by DR-0103)* Document sharing shall require
  direct document ownership or workspace-administrator capability with write
  access to the document, so administrators excluded from a private or
  read-only document cannot inspect or modify its sharing.
- **FR-GRAPHQL-003** The server shall enforce authorization on every query and
  mutation; client-side gating is additional only.
- **FR-GRAPHQL-004** Document owners shall not be able to remove or demote the
  owner relation (including setting it to `none`); they transfer ownership
  instead.
- **FR-GRAPHQL-005** Folder keys shall be UUID paths; legacy or malformed keys
  shall be rejected for relation mutations and folder-chain reads.
- **FR-GRAPHQL-006** *(amended by DR-0103)* A relation mutation for the public
  wildcard `*` shall accept only `viewer` or `none`, so public visitors can
  never receive write access while inherited public access can be revoked per
  document or subfolder.
- **FR-GRAPHQL-007** Relation mutations shall accept `none` on documents and
  folders for users, groups, `*`, and `inherit`, shall reject any relation
  other than `none` for `inherit`, and shall reject `inherit = none` on the
  workspace root folder (DR-0103).

## Queries

### `objectRelations(objectType, objectId)`

- **FR-GRAPHQL-010** The query shall return the direct relation rows for one
  document or folder.
- **FR-GRAPHQL-011** The query shall authorize using the same admin/owner rules
  as the corresponding mutation.

### `folderRelations(keys: [String!]!)`

- **FR-GRAPHQL-020** The query shall return the relation rows for every supplied
  folder key.
- **FR-GRAPHQL-021** The query shall validate every key before reading.
- **FR-GRAPHQL-022** The query shall perform one capability check for the whole
  chain because folder sharing is admin-only.
- **FR-GRAPHQL-023** The query shall read all requested folders in one
  repository call.
- **FR-GRAPHQL-024** The Postgres repository shall implement the read as one
  `object_type = $1 AND object_id = ANY($2)` query.
- **FR-GRAPHQL-025** An empty key list shall return an empty relation list.
- **FR-GRAPHQL-026** A non-admin caller shall receive `Unauthorized`; a
  malformed key shall receive an invalid-input error.

### `inheritedRelations(objectType, objectId)`

- **FR-GRAPHQL-027** The query shall authorize using the same owner/admin rules
  as `objectRelations` (`FR-GRAPHQL-001`, `FR-GRAPHQL-002`), allowing non-admin
  document owners to view effective inherited access on their own documents
  without granting access to `folderRelations` (DR-0103).
- **FR-GRAPHQL-028** The query shall resolve effective ancestor folder grants
  nearest-first in one batched folder read, stopping at any ancestor subfolder
  with `inherit = none`, applying nearer subfolder `none`/`viewer`/`editor`
  overrides, and attributing reachable `system:workspace#admin` grants to the
  workspace root folder (DR-0103).

### `users`

- **FR-GRAPHQL-030** The query shall remain available to any authenticated user.
- **FR-GRAPHQL-031** The query shall return `id`, `username`, and `groups`
  (DR-0094).
- **FR-GRAPHQL-032** *(amended by DR-0111)* For workspace administrators, the
  directory shall return all live workspace accounts; for non-admin members, it
  shall contain workspace members and admins, matching the existing
  share-directory filter.
- **FR-GRAPHQL-033** Existing clients that select only `id` and `username` shall
  remain compatible.

### `groups`, `themeCatalog`, `myAppearance`, `pluginCatalog`, `documentAutomations`

- **FR-GRAPHQL-034** `Query.groups` shall return the workspace's group summaries
  (`name`, `builtin`) to any authenticated user and return `Forbidden` to
  unauthenticated visitors (DR-0111).
- **FR-GRAPHQL-035** `Query.themeCatalog` shall return the enabled workspace
  theme catalog (`workspaceDefaultId`, `themesJson`), returning all enabled
  themes to signed-in members and only the enabled workspace default theme (or
  an empty list) to unauthenticated visitors (`FR-THEME-020`, DR-0111).
- **FR-GRAPHQL-036** `Query.myAppearance` and
  `Mutation.updateMyAppearance(patchJson)` shall read and update the signed-in
  member's synced appearance preferences (`FR-THEME-021`), preserving
  three-state `custom_theme` omission/clear/set semantics, returning `Forbidden`
  to unauthenticated visitors, and carrying structured field validation
  `problems` in GraphQL error `extensions` (DR-0111).
- **FR-GRAPHQL-037** `Query.pluginCatalog` shall return the enabled member
  plugin catalog (`pluginsJson`) to any signed-in user (empty when
  `PLANRS_PLUGINS` is off) and return `Forbidden` to unauthenticated visitors
  (`FR-PLUGIN-070`, DR-0111).
- **FR-GRAPHQL-038** `Query.documentAutomations(id)` shall return the document's
  scheduled automation statuses to any principal who can read the document,
  withholding cross-page poll-deadline `nextRunAt` values when the caller cannot
  read the referenced document (`FR-AUTO-025`, `FR-AUTO-307`), and returning
  `NotFound` for missing or unreadable documents (DR-0111).

## Mutations

### `setRelation` / `deleteRelation`

- **FR-GRAPHQL-040** Single mutations shall remain supported for owner transfer
  and other single-edit callers.
- **FR-GRAPHQL-041** Each mutation shall validate the subject, object type,
  object id, and relation value before writing.
- **FR-GRAPHQL-042** Each accepted change shall publish the affected subject's
  new effective relations.

### `applyRelationChanges(changes: [RelationChangeInput!]!)`

- **FR-GRAPHQL-050** The mutation shall apply a list of relation edits in one
  GraphQL request.
- **FR-GRAPHQL-051** Each edit shall identify subject, object type, object id,
  and an optional relation.
- **FR-GRAPHQL-052** A missing or empty relation shall delete the direct
  relation (falling back to inherited access or no access).
- **FR-GRAPHQL-053** A present relation (`viewer`, `editor`, `owner`, or
  `none`) shall follow the same validation and ownership rules as
  `setRelation` (`FR-GRAPHQL-004`, `FR-GRAPHQL-006`, `FR-GRAPHQL-007`).
- **FR-GRAPHQL-054** Each edit shall be authorized independently before it is
  written.
- **FR-GRAPHQL-055** The mutation shall return `true` after all edits are
  accepted.
- **FR-GRAPHQL-056** An invalid or unauthorized edit shall stop processing and
  return a GraphQL error. The batch is not a single database transaction;
  earlier edits may already be persisted.

### `addBlobReference(blobId, documentId)`

- **FR-GRAPHQL-057** `Mutation.addBlobReference(blobId, documentId)` shall add
  `documentId` as a referrer of `blobId` with full authentication, readability,
  writability, idempotency, 64-referrer cap (`CONFLICT`), audit, and
  access-notification enforcement (`FR-BLOB-015`, `FR-BLOB-016`, `FR-BLOB-041`,
  DR-0111).

### Online-only administration and link-preview operations

- **FR-GRAPHQL-061** `Mutation.createUser`, `Mutation.updateUser`,
  `Mutation.deleteUser`, `Mutation.createGroup`, and `Mutation.deleteGroup`
  shall enforce all workspace-administrator, self-edit, last-administrator
  (`FR-MEMBER-007`), session-invalidation, and group-deletion (`FR-MEMBER-008`,
  `FR-MEMBER-010`, `FR-MEMBER-012`) rules over `/api/graphql` (DR-0111).
- **FR-GRAPHQL-062** `Query.invitations`, `Mutation.createInvitation`,
  `Mutation.revokeInvitation`, and `Mutation.archiveInvitation` shall expose
  workspace-administrator invitation management (`FR-MEMBER-002`,
  `FR-MEMBER-004`, `FR-OIDC-061`) over `/api/graphql` (DR-0111).
- **FR-GRAPHQL-063** `Mutation.previewLink(documentId, url)` shall expose link
  preview fetching and thumbnail creation over `/api/graphql` enforcing every
  authentication, writability, SSRF, validation, disable-switch (`NOT_FOUND`),
  and generic unpreviewable (`UNPROCESSABLE_ENTITY`) rule of `FR-UNFURL`
  (DR-0111).
- **FR-GRAPHQL-064** `Query.{adminPlugins,adminPluginIndexes,adminPluginStore,adminPluginLogs}`
  and `Mutation.{addPluginIndex,removePluginIndex,inspectPlugin,installPlugin,updatePlugin,removePlugin,inspectPluginUpdate,upgradePlugin,restartPluginBackground,clearPluginStorage}`
  shall expose administrator plugin management over `/api/graphql`, returning
  `PLUGINS_OFF` when `PLANRS_PLUGINS` is off (`FR-PLUGIN-001`), `FORBIDDEN` for
  non-administrators, and structured field `problems` in error `extensions` on
  validation failure (`FR-PLUGIN-015`, DR-0111).
- **FR-GRAPHQL-065** `Query.{adminThemes,adminThemeIndexes,adminThemeStore}`
  and `Mutation.{addThemeIndex,removeThemeIndex,inspectTheme,installTheme,updateTheme,removeTheme,inspectThemeUpdate,upgradeTheme}`
  shall expose administrator theme management over `/api/graphql`, returning
  `FORBIDDEN` for non-administrators and structured field `problems` in error
  `extensions` on validation failure (`FR-THEME-011`–`016`, DR-0111).

## Request handling

- **FR-GRAPHQL-060** The HTTP GraphQL request body shall accept camelCase
  `operationName` as well as the existing snake_case form.
- **FR-GRAPHQL-066** When `POST /api/graphql` carries a `Sec-Fetch-Site` header
  other than `same-origin` or `none`, the server shall answer `403` without
  executing the operation (`FR-BLOB-017`, `FR-UNFURL-004`, DR-0111).

## Acceptance criteria

- `src/controller/tests.rs` (`src/controller/tests/graphql_relations.rs`,
  `src/controller/tests/auth_users.rs`), `src/controller/groups_tests.rs`,
  `src/controller/blobs_tests.rs`, `src/controller/link_previews_tests.rs`,
  `src/controller/automations_tests.rs`, `src/controller/plugins_tests.rs`, and
  `src/controller/themes_tests.rs` cover folder-chain authorization, malformed
  keys, batched relation changes, owner protection, public link grant
  validation, `none` and `inherit` validation, private-document admin
  exclusion, `inheritedRelations`, `users`, `groups`, `themeCatalog`,
  `myAppearance`, `updateMyAppearance`, `pluginCatalog`, `documentAutomations`,
  `addBlobReference`, user/group/invitation/plugin/theme administration,
  `previewLink`, and `Sec-Fetch-Site` rejection on `/api/graphql`.
- `src/adapters/postgres/access.rs` (`src/adapters/postgres.rs`) implements the single-query folder-chain read and indexed inheritance-break reads.
- `crates/planrs-local-graphql/src/{lib,db,schema,tests}.rs` mirrors `folderRelations`, `inheritedRelations`, `none`/`inherit` mutations, `users`, `groups`, `themeCatalog`, `myAppearance`, `updateMyAppearance`, `pluginCatalog`, `documentAutomations`, `documentActivity`, `userActivity`, `userDocuments`, and `updateDocumentProperties` for the offline transport.

## Out of scope

- Share-dialog state and presentation: [ShareDialog.spec.md](../../web/src/lib/components/auth/ShareDialog.spec.md).
- Offline outbox and transport fallback:
  [workspaceSocket.spec.md](../../web/src/lib/api/workspaceSocket.spec.md).
- The underlying ReBAC model: product spec (`FR-ACCESS`) and DR-0003.

## Open questions

- Should `applyRelationChanges` become atomic in the repository? DR-0008 records
  the current sequential behavior and the partial-success caveat.
