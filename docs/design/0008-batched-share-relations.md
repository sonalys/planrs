# DR-0008: Batched share relation reads and writes

Status: accepted (2026-11-28)

## Context

Opening a share dialog used to issue one `objectRelations` request for the
target plus one for every ancestor folder. Each request re-authorized the
administrator and read one folder's grants, so latency and database work scaled
with folder depth. Saving made one mutation per changed subject.

The behavior requirements are in `FR-SHARE-010`–`FR-SHARE-061`,
`FR-GRAPHQL-020`–`FR-GRAPHQL-056`, and `FR-REL-010`–`FR-REL-034`.

## Decision

- The server exposes `folderRelations(keys: [String!]!)`. It validates the
  whole chain, performs one administrator capability check, and reads all
  folders through one repository call (`object_id = ANY($2)` in Postgres).
- The share dialog loads inherited access with that one query. Direct relations
  still use the existing `objectRelations` query.
- The server exposes `applyRelationChanges(changes)` for saving. The client
  sends every set/delete in one request; the server authorizes and applies each
  edit in order.
- The offline client exposes the same `folderRelations` operation and queues
  batch edits in the existing last-writer-wins relation outbox.

## Consequences

- **Positive** — share-open latency and query count no longer scale with folder
  depth; saves are one HTTP request per dialog.
- **Negative** — `applyRelationChanges` is not a single database transaction;
  a rejected later edit can leave earlier edits persisted.
- **Invariants** — folder sharing remains administrator-only; every edit still
  passes the existing `can_manage_relations` rules; direct grants still win over
  inherited grants.
- **Follow-up** — add transactional batch application if partial saves become a
  problem; the current client surfaces the server error and keeps the dialog
  open.

## Alternatives considered

- **Keep per-folder `objectRelations` calls** — simple, but the N+1 latency and
  repeated authorization were the problem being fixed.
- **Fetch the caller's effective relation snapshot and filter it** — returns only
  the caller's grants, not the ACL needed by the share dialog.
- **One mutation per subject** — works, but wastes a round trip per changed
  person and makes error handling harder.

## Code anchors

- `src/controller/graphql.rs`, `src/controller/workspace.rs` — `folder_relations`, `apply_relation_changes`,
  GraphQL resolvers.
- `src/ports/repository.rs`, `src/adapters/postgres.rs` — batched folder read.
- `web/src/lib/api/workspaceSocket.ts`, `workspaceCore.ts` — remote/local
  transports.
- `web/src/lib/components/auth/ShareDialog.svelte`, `web/src/lib/app/share.svelte.ts` — dialog flow.
