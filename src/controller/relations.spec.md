# GraphQL Relation Specification

Status: implemented (2026-12-12)

Registry: [`docs/specs/README.md`](../../docs/specs/README.md).

Scope: the server-side relation GraphQL API used by sharing and the
authenticated member directory, including authorization and validation.

Implemented by: `src/controller/graphql.rs`, `src/services/workspace.rs`, `src/ports/repository.rs` (`src/ports/repository/access.rs`), and the
Postgres (`src/adapters/postgres/access.rs`) and in-memory (`src/adapters/memory/access.rs`) access repositories.

Related specs: [ShareDialog.spec.md](../../web/src/lib/components/auth/ShareDialog.spec.md)
(client flow), [workspaceSocket.spec.md](../../web/src/lib/api/workspaceSocket.spec.md)
(transport), [product.spec.md](../../docs/specs/product.spec.md) (`FR-ACCESS`,
`FR-SYNC`), and DR-0003 / DR-0008 / DR-0103.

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
- **FR-GRAPHQL-032** The directory shall contain workspace members and admins,
  matching the existing share-directory filter.
- **FR-GRAPHQL-033** Existing clients that select only `id` and `username` shall
  remain compatible.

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

## Request handling

- **FR-GRAPHQL-060** The HTTP GraphQL request body shall accept camelCase
  `operationName` as well as the existing snake_case form.

## Acceptance criteria

- `src/controller/tests.rs` (`src/controller/tests/graphql_relations.rs`) covers folder-chain authorization, malformed
  keys, batched relation changes, owner protection, public link grant
  validation, `none` and `inherit` validation, private-document admin
  exclusion, `inheritedRelations`, and GraphQL relation queries.
- `src/adapters/postgres/access.rs` (`src/adapters/postgres.rs`) implements the single-query folder-chain read and indexed inheritance-break reads.
- `crates/planrs-local-graphql/src/{lib,db,schema,tests}.rs` mirrors `folderRelations`, `inheritedRelations`, and `none`/`inherit` mutations for the
  offline transport.

## Out of scope

- Share-dialog state and presentation: [ShareDialog.spec.md](../../web/src/lib/components/auth/ShareDialog.spec.md).
- Offline outbox and transport fallback:
  [workspaceSocket.spec.md](../../web/src/lib/api/workspaceSocket.spec.md).
- The underlying ReBAC model: product spec (`FR-ACCESS`) and DR-0003.

## Open questions

- Should `applyRelationChanges` become atomic in the repository? DR-0008 records
  the current sequential behavior and the partial-success caveat.
