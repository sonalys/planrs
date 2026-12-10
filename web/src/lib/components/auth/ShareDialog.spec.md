# Sharing Specification

Status: implemented (2026-12-10)

Registry: [`docs/specs/README.md`](../../../../../docs/specs/README.md).

Scope: loading, editing, saving, and explaining document and folder sharing
access through the share dialog.

Implemented by: `ShareDialog.svelte`, `ShareOptions.svelte`, and the share
orchestration in `web/src/lib/app/workspace/share.svelte.ts`; `AppOverlays.svelte` renders
the dialog.

Related specs: [relations.spec.md](../../../../../src/controller/relations.spec.md)
(server contract), [workspaceSocket.spec.md](../../api/workspaceSocket.spec.md)
(relation transport), and [product.spec.md](../../../../../docs/specs/product.spec.md)
(`FR-ACCESS`, `FR-SYNC`).

Server enforcement lives in `src/controller/relations.spec.md`.

## Actors

- **Workspace admin** — may share every folder and document.
- **Document owner** — may share the document they own.
- **Member** — may view the dialog only through a document owner or `admin` group.

## Definitions

- **Direct relation** — a grant stored on the shared object itself.
- **Inherited access** — a grant on an ancestor folder, not on the object.
- **Batch read** — the `folderRelations(keys)` GraphQL query.
- **Batch save** — the `applyRelationChanges(changes)` GraphQL mutation.

## Functional requirements

### Opening and authorization

- **FR-SHARE-001** When a workspace admin activates “Share folder”, the system
  shall open the dialog for that folder.
- **FR-SHARE-002** When a user activates “Share page”, the system shall open the
  dialog only if the user is an admin or the document owner.
- **FR-SHARE-003** When a non-admin, non-owner attempts to open a document share
  dialog, the system shall leave the dialog closed and keep sharing actions
  hidden.
- **FR-SHARE-004** The server shall remain the enforcement point: the client
  gate is an affordance, not the authorization decision.

### Loading access

- **FR-SHARE-010** When the dialog opens, the system shall load the target
  object's direct relations with `objectRelations`.
- **FR-SHARE-011** When the dialog opens for a document or folder, the system
  shall load all ancestor folder grants with **one** `folderRelations` request,
  not one request per ancestor.
- **FR-SHARE-020** The system shall separate the document `owner` relation from
  the editable grants and display it in the Owner section.
- **FR-SHARE-021** The system shall exclude `owner` relations from inherited
  access rows.
- **FR-SHARE-022** When multiple ancestor grants exist for the same subject, the
  system shall display the strongest grant (`editor` over `viewer`).
- **FR-SHARE-023** When grants have equal strength, the system shall attribute
  the row to the nearest ancestor folder.
- **FR-SHARE-024** When a document has a direct grant for a subject, the system
  shall hide that subject's inherited row because the direct grant wins.
- **FR-SHARE-025** The system shall display inherited folder names, not folder
  UUID keys. If the tree cannot resolve a key, the label shall be
  `Unknown folder`, never a raw UUID.
- **FR-SHARE-026** The system shall sort inherited rows by folder name and then
  subject label.
- **FR-SHARE-027** When sharing is opened offline, the system shall show cached
  sharing state and a notice that changes are stored on the device.

### Editing grants

- **FR-SHARE-030** The system shall expose general link access, group access
  (`group:<name>`), and direct user access as separate editable sections
  (DR-0094).
- **FR-SHARE-031** A change to any select shall update the draft immediately
  without contacting the server.
- **FR-SHARE-032** The system shall consider the draft dirty when any subject's
  relation differs from the saved relation.
- **FR-SHARE-033** When the draft is clean and the user activates “Done”, the
  system shall close the dialog without sending a mutation.
- **FR-SHARE-034** When the draft is dirty and the user activates “Save
  changes”, the system shall send all set and delete edits in **one**
  `applyRelationChanges` mutation.
- **FR-SHARE-035** When the batch succeeds, the system shall apply the saved
  relations to the dialog state and close it.
- **FR-SHARE-036** When the batch runs offline, the system shall queue every
  edit locally and warn that changes sync when the connection returns.
- **FR-SHARE-037** When the server rejects the batch, the system shall keep the
  dialog open and display the server error.
- **FR-SHARE-038** The system shall treat an empty relation as a delete and
  `viewer`/`editor` as a set.
- **FR-SHARE-039** General link access shall offer only restricted and viewer
  options, and shall display an existing public `editor` grant as viewer
  because public links are read-only.

### Member directory

- **FR-SHARE-040** When the dialog opens, the system shall load the member
  directory through the authenticated GraphQL `users` query, including
  workspace groups.
- **FR-SHARE-041** When the current user is an administrator, the system may
  refresh the directory with the full admin user list in the background; the
  admin-only REST request shall not block the first dialog render.
- **FR-SHARE-042** The directory used by sharing shall include each member's
  workspace groups so the dialog can label group access.
- **FR-SHARE-043** When the dialog opens with no cached managed-user list but a
  cached mention directory exists, the system shall seed the member list from
  the mention directory so the dialog never appears empty while loading.
- **FR-SHARE-044** When the member list is empty, the system shall show “No
  members loaded” and provide a reload action.
- **FR-SHARE-045** When member loading fails, the system shall display the
  error without closing the dialog.
- **FR-SHARE-046** When the GraphQL directory fails for an administrator, the
  system shall fall back to the admin REST user list.
- **FR-SHARE-047** When cached directory data is missing or not an array, the
  system shall treat it as an empty directory and continue rendering the
  dialog instead of failing while reading the cache.

### Ownership

- **FR-SHARE-050** The system shall keep owner transfer as an immediate action,
  separate from the batched draft save.
- **FR-SHARE-051** When ownership is transferred, the system shall refresh the
  document relations and the current user's effective relations.

### Performance

- **FR-SHARE-060** Opening a share dialog for an object at depth *N* shall issue
  one direct-relation request plus one ancestor-chain request, regardless of
  *N*.
- **FR-SHARE-061** Saving *M* changes shall issue one mutation request,
  regardless of *M*.

## Acceptance criteria

- `ShareDialog.test.ts` covers folder labels, owner display, inherited rows,
  direct-grant precedence, member search, errors, and save/close behavior.
- `ShareOptions.test.ts` covers the general link options, including the
  absence of a public editor option and the viewer fallback for an existing
  public editor grant.
- `workspaceSocket.test.ts` covers the single-request folder-chain read, cached
  fallback, batched saves, and offline queueing.
- `src/controller/tests.rs` covers graph-level authorization, batched
  relation changes, and the single-call folder-chain query.

## Out of scope

- Server authorization and validation: [relations.spec.md](../../../../../src/controller/relations.spec.md).
- Offline outbox replay and transport fallback:
  [workspaceSocket.spec.md](../../api/workspaceSocket.spec.md).
- Public-link navigation and route handling: product spec (`FR-AUTH`, `FR-DOC`).

## Open questions

- Should a failed batch save roll back earlier edits once the repository can
  apply the batch in one transaction? DR-0008 records the current behavior.
