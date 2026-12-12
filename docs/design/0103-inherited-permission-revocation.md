# DR-0103: Inherited permission revocation and private documents and folders

Status: accepted (2026-12-12). Amends [DR-0003](0003-authorization-model.md) (replaces the grant-only invariant with per-subject `none` overrides and object-level inheritance breaks, extends direct-overrides-inherited uniformly to subfolders, and models principal subjects separately in `authz`) and [DR-0008](0008-batched-share-relations.md) (adds `inheritedRelations(objectType, objectId)` for owner-safe effective inherited access resolution).

## Context

Under DR-0003, authorization was strictly grant-only (`viewer`, `editor`, `owner`, `admin`): a direct `viewer` grant on a document could downgrade an inherited `editor` to read-only (`can_write: direct_write or (inherited_write but not direct)`), but neither documents nor subfolders could remove inherited read access (`can_read: direct or inherited_read or referrer_read`), nor could a document or subfolder stop inheriting from ancestor folders.

Because every workspace user receives a `viewer` grant on the root `WORKSPACE_FOLDER` at onboarding/creation, `group:admin` reaches the workspace tree through `WORKSPACE_FOLDER -> workspace -> system:workspace#admin`, and all user pages live under `WORKSPACE_FOLDER`, no member or administrator could create a truly private document or private subfolder:

1. Removing all direct grants fell back to inherited folder permissions.
2. Per-subject revocation alone would still leak access to newly invited workspace members (who automatically receive `viewer` on `WORKSPACE_FOLDER`) and require manual revocation of every member.
3. Non-admin document owners could not see inherited folder grants in the Share dialog because `folderRelations(keys)` is administrator-only (`FR-GRAPHQL-022`).

Development workspaces reseed cleanly, so the ReBAC model, wire version (`WIRE_VERSION = 10`), migration, GraphQL contract, WASM core, and Share dialog adopt inheritance breaks and `none` overrides directly.

Behavior is specified in [`docs/specs/product.spec.md`](../specs/product.spec.md) (`FR-ACCESS-001`, `FR-ACCESS-002`, `FR-ACCESS-004`, `FR-ACCESS-005`, `FR-ACCESS-017`–`019`), [`src/controller/relations.spec.md`](../../src/controller/relations.spec.md) (`FR-GRAPHQL-002`, `FR-GRAPHQL-006`–`007`, `FR-GRAPHQL-027`–`028`, `FR-GRAPHQL-052`–`053`), [`workspaceSocket.spec.md`](../../web/src/lib/api/workspaceSocket.spec.md) (`FR-REL-017`, `FR-REL-031`, `FR-REL-043`), and [`ShareDialog.spec.md`](../../web/src/lib/components/auth/ShareDialog.spec.md) (`FR-SHARE-011`, `FR-SHARE-022`–`024`, `FR-SHARE-028`–`029`, `FR-SHARE-038`–`039`).

## Decision

### 1. Unified relation vocabulary (`none` and `inherit`)

- Extend `access_relations.relation` (`migrations/202612120003_permission_inheritance_and_revocation.sql`) to `('owner', 'viewer', 'editor', 'admin', 'none')`.
- Add a dedicated non-user, non-group, non-public `SubjectId::inherit()` (`"inherit"`).
- **Object-level inheritance break (Private mode):** Storing `('inherit', object_type, object_id, 'none')` on a `document` or subfolder `folder` disables all parent inheritance on that object. Deleting that tuple restores default inheritance.
  - Because `('inherit', ...)` uses its own subject key, it never collides with public link access `('*', ...)` under the `(subject_id, object_type, object_id)` primary key.
  - `subject_id = "inherit"` accepts only `relation = "none"` and is rejected on the root `WORKSPACE_FOLDER` (which has no parent folder) and on `system` objects.
  - Cloning a document (`FR-ACCESS-008`) copies its direct relations including `('inherit', ...)` and `none` overrides, so clones of private documents stay private.
- **Per-subject revocation / override:** Storing `(subject_id, object_type, object_id, 'none')` for a concrete user UUID, `group:<name>`, or `*` explicitly revokes inherited access for that subject on that document or subfolder (and its inheriting descendants), while leaving other subjects and non-revoked groups intact.
  - Public wildcard `*` accepts `viewer` or `none` (never `editor` or `owner`, preserving `FR-AUTH-005` / `FR-GRAPHQL-006`).
  - Owner protection (`FR-ACCESS-003`, `FR-GRAPHQL-004`) rejects setting `none` on a document's `owner`.

### 2. Multi-subject `authz` ReBAC model and precedence

- Replace the single collapsed synthetic subject `user:current` in `planrs-auth` with distinct `authz` subjects per active principal identity: `user:self` (the authenticated user's direct tuples), `user:group:<name>` for each held group, and `user:public` for `*`.
- When an object holds `('inherit', object_type, object_id, 'none')`, `build_engine` and contextual builders (`folder_context` / `document_context`) omit its structural `parent` / `folder` inheritance edges altogether. Because workspace administrators reach the workspace tree through `WORKSPACE_FOLDER -> workspace -> system:workspace#admin` (`FR-ACCESS-005`), breaking inheritance on a document or subfolder excludes administrator folder inheritance as well: only the document owner and explicitly added direct subjects retain access.
- Both `folder` and `document` apply uniform direct-overrides-inherited semantics (`direct: viewer or editor or none or user_override`):
  - For any subject `S`, a direct relation (`viewer`, `editor`, or `none`) on a document or subfolder overrides `S`'s own inherited access from ancestors.
  - Same-level direct positive grants on the same object still combine (strongest wins — e.g. `(user, WORKSPACE_FOLDER, viewer)` alongside `workspace->admin` or a direct group `editor` on `WORKSPACE_FOLDER`).
  - A concrete user's direct relation (`viewer`, `editor`, `owner`, or `none`) emits `user_override` for that user's group/public subjects on that object so a direct user rule overrides inherited group/folder grants (preserving `rebac.rs` admin downgrade semantics); a concrete user's direct `none` additionally emits `user_blocked` so an explicit per-user block beats same-level group grants on that object as well.
  - Synthetic `workspace-index` read access and legacy parentless checklist access do not emit `user_override`/`user_blocked`.
- A workspace administrator may manage sharing on a document (`can_manage_relations`) only if they own it or hold write access to it; private or restricted documents that exclude the administrator refuse administrator `objectRelations`, `inheritedRelations`, `setRelation`, `deleteRelation`, and `applyRelationChanges`. Folder sharing remains administrator-only (`FR-GRAPHQL-001`) because folders have no owner.

### 3. Zero-leakage server evaluation and live revocation

- To preserve `FR-DOC-006` (unreadable documents look missing), `effective_relations_for` never includes `('inherit', 'document', id, 'none')` rows for documents the principal does not hold a direct non-`none` grant on, and filters `('inherit', 'folder', key, 'none')` rows to strict descendants of folders the principal already holds a grant on (or `WORKSPACE_FOLDER` for workspace admins).
- Server-side document access checks (`document_access_contexts*`, `filter_readable_documents_with_relations`, `blob_access_with_relations`, `PlacementCache`) load `('inherit', ...)` breaks for the exact candidate documents and ancestor chains via one batched `list_inheritance_breaks` query on `access_relations_subject_covering_idx`.
- When `('inherit', 'document', id, 'none')` is written or removed, the server publishes `DocumentChanged` for `id`, its descendant documents, and its referencing blobs (immediately terminating revoked live WebSocket subscriptions via `revalidate_document_access`) and pushes fresh `AccessChanged` snapshots to active connections. The client distinguishes live `access_changed` pushes from the initial connection snapshot so tabs always refresh their page tree even when the newly private document's UUID is omitted from `relations`.
- Raise `WIRE_VERSION` from `9` to `10` (with matching `schemaFingerprint.json` entry) so connected browsers reload onto the updated `WasmAccessControl` (`none` and `inherit` support).

### 4. Owner-safe inherited access API and Share dialog UI

- Add GraphQL query `inheritedRelations(objectType, objectId)` on both the server and `planrs-local-graphql`, backed by a single shared pure resolver `planrs_auth::resolve_inherited_relations`:
  - Authorized by `can_manage_relations` so non-admin document owners can see effective inherited permissions on their owned documents without gaining access to arbitrary `folderRelations(keys)`.
  - Walks the ancestor folder chain nearest-first, applying nearer subfolder overrides (`none`, `viewer`, `editor`), stopping at any subfolder with `inherit = none`, and attributing `system:workspace#admin` (`group:admin` or direct user `admin`) to `WORKSPACE_FOLDER` when reachable.
- Update `ShareDialog.svelte` and `ShareOptions.svelte`:
  - Add a **Folder inheritance** section using the shared `SegmentedControl` (`Inherit` / `Private`) for documents and subfolders (hidden on `WORKSPACE_FOLDER`).
  - Make **Inherited from folders** rows interactive in place with `<Select>` (`Inherited (...)`, `Can view`, `Can edit` / `Can create and edit`, `No access`), excluding the document owner and keeping focus stable without row teleporting when overriding.
  - Reflect inherited public link access (`*`) directly inside **General access** (`Inherited (Can view)` / `Restricted`) so there is no contradictory or duplicated control.
  - Exclude subjects currently shown in **Inherited from folders** from **Group access** / **People with direct access** and the Add pickers while `Inherit` is active, and expose all users/groups in the Add pickers when switched to `Private`.

## Consequences

- **Positive** — any document owner can make a page completely private in one toggle (excluding even workspace admins and future workspace members) or selectively revoke/downgrade individual inherited users, groups, or public links; administrators can create private or read-only subfolders; non-admin owners can inspect inherited permissions on their own pages; offline WASM checks and server enforcement share one model and one inherited-access resolver; private document UUIDs never leak to unauthorized users.
- **Negative** — server access checks issue one indexed `list_inheritance_breaks` query alongside document/ancestor loads, and an `inherit` toggle on a document/folder fans out access refreshes to active WebSocket sessions; wire version rises to `10`.
- **Invariants** — `owner` always retains write and share control and can never be set to `none`; `WORKSPACE_FOLDER` cannot set `inherit = none`; public wildcard `*` can never hold write/editor access; private document UUIDs never appear in unauthorized users' relation snapshots; direct user `none` overrides both inherited and same-level group grants; breaking inheritance on a document or subfolder excludes ancestor folder grants including workspace admin inheritance.
- **Follow-up** — optional workspace-admin recovery of orphaned private documents belonging to soft-deleted users if needed later.

## Alternatives considered

- **Separate `inherit_permissions` column on `documents` + new `folder_policies` table** — splits sharing state across three tables, breaks single-batch `applyRelationChanges` and LWW offline `workspaceQueue` parity, and requires duplicating clone/cache/prune pipelines.
- **Store `no_inherit` under `subject_id = '*'` with `relation = 'no_inherit'`** — rejected because `(subject_id, object_type, object_id)` is the primary key and would collide with public link grants (`('*', ..., 'viewer')`) and public link revocations (`('*', ..., 'none')`).
- **Keep a single collapsed `user:current` subject in `authz`** — rejected because denying `group:member` on a document would block a user who also holds an unrevoked `group:engineering` grant or a direct user grant.
- **Include all `('inherit', 'document', ...)` rows in `effective_relations`** — rejected because it would leak every private document UUID to unauthorized users and public guests, violating `FR-DOC-006`.

## Code anchors

- `migrations/202612120003_permission_inheritance_and_revocation.sql` — allows `none` in `access_relations_relation_check`.
- `crates/planrs-api/src/{ids,lib}.rs` — `SubjectId::inherit`, `WorkspaceBackend::inherited_relations`.
- `crates/planrs-auth/src/lib.rs`, `crates/planrs-auth/tests/rebac.rs` — multi-subject `AUTH_MODEL`, `none` / `inherit` handling, `resolve_inherited_relations`, `principal_relevant_folder_breaks`.
- `crates/planrs-local-graphql/src/{db,schema,tests}.rs` — local `none` / `inherit` mutations and `inheritedRelations` query.
- `src/ports/repository/access.rs`, `src/adapters/{postgres,memory}/access.rs` — `list_inheritance_breaks`, `list_folder_inheritance_breaks`.
- `src/controller/{access,events,graphql,hub,websocket.protocol,ws_messages,ws_protocol,ws_session}.rs`, `src/services/{workspace,documents/batch,documents/placement}.rs` — server enforcement, zero-leakage breaks, `inheritedRelations`, live revocation, wire v10.
- `web/src/lib/{models/{ids,types},api/{wire,socketTransport,workspaceQueue,workspaceGraphqlMappers,workspaceCache,workspaceClient,workspaceCore},app/{core/access.svelte,workspace/share.svelte},components/{auth/{ShareDialog,ShareOptions}.svelte,app/AppOverlays.svelte},editor/schemaFingerprint.json}` — client transport, share draft, and Share dialog UI.
