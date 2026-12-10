# GraphQL Relation Specification

Status: implemented (2026-12-10)

Registry: [`docs/specs/README.md`](../../docs/specs/README.md).

Scope: the server-side relation GraphQL API used by sharing and the
authenticated member directory, including authorization and validation.

Implemented by: `src/controller/graphql.rs`, `src/services/workspace.rs`, `src/ports/repository.rs` (`src/ports/repository/access.rs`), and the
Postgres (`src/adapters/postgres/access.rs`) and in-memory (`src/adapters/memory/access.rs`) access repositories.

Related specs: [ShareDialog.spec.md](../../web/src/lib/components/auth/ShareDialog.spec.md)
(client flow), [workspaceSocket.spec.md](../../web/src/lib/api/workspaceSocket.spec.md)
(transport), [product.spec.md](../../docs/specs/product.spec.md) (`FR-ACCESS`,
`FR-SYNC`), and DR-0003 / DR-0008.

## Authorization model

- **FR-GRAPHQL-001** Folder sharing shall require workspace-administrator
  capability.
- **FR-GRAPHQL-002** Document sharing shall require workspace-administrator
  capability or direct document ownership.
- **FR-GRAPHQL-003** The server shall enforce authorization on every query and
  mutation; client-side gating is additional only.
- **FR-GRAPHQL-004** Document owners shall not be able to remove or demote the
  owner relation; they transfer ownership instead.
- **FR-GRAPHQL-005** Folder keys shall be UUID paths; legacy or malformed keys
  shall be rejected for relation mutations and folder-chain reads.
- **FR-GRAPHQL-006** A relation mutation shall reject any public link grant
  other than `viewer`, so public visitors can never receive write access.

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
- **FR-GRAPHQL-052** A missing or empty relation shall delete the grant.
- **FR-GRAPHQL-053** A present relation shall follow the same validation and
  ownership rules as `setRelation`.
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
  validation, and GraphQL relation queries.
- `src/adapters/postgres/access.rs` (`src/adapters/postgres.rs`) implements the single-query folder-chain read.
- `crates/planrs-local-graphql/src/{lib,schema,tests}.rs` mirrors `folderRelations` for the
  offline transport.

## Out of scope

- Share-dialog state and presentation: [ShareDialog.spec.md](../../web/src/lib/components/auth/ShareDialog.spec.md).
- Offline outbox and transport fallback:
  [workspaceSocket.spec.md](../../web/src/lib/api/workspaceSocket.spec.md).
- The underlying ReBAC model: product spec (`FR-ACCESS`) and DR-0003.

## Open questions

- Should `applyRelationChanges` become atomic in the repository? DR-0008 records
  the current sequential behavior and the partial-success caveat.
