# Sharing Specification

Status: implemented (2026-12-12)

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

- **Workspace admin** — may share every folder, and any document they own or hold write access to (DR-0103).
- **Document owner** — may share the document they own, inspect its effective inherited access, and disable or override inherited permissions (DR-0103).
- **Member** — may view the dialog only through a document owner or `admin` group.

## Definitions

- **Direct relation** — a grant or override (`viewer`, `editor`, `none`, `owner`, or `inherit = none`) stored on the shared object itself.
- **Inherited access** — an effective grant inherited from an ancestor folder (including reachable workspace admin access) before the object's own direct overrides or `Private` setting.
- **Inherited read** — the `inheritedRelations(objectType, objectId)` GraphQL query.
- **Batch save** — the `applyRelationChanges(changes)` GraphQL mutation.

## Functional requirements

### Opening and authorization

- **FR-SHARE-001** When a workspace admin activates “Share folder”, the system
  shall open the dialog for that folder.
- **FR-SHARE-002** *(amended by DR-0103)* When a user activates “Share page”,
  the system shall open the dialog only if the user is the document owner or a
  workspace administrator with write access to the document.
- **FR-SHARE-003** When a non-admin, non-owner attempts to open a document share
  dialog, the system shall leave the dialog closed and keep sharing actions
  hidden.
- **FR-SHARE-004** The server shall remain the enforcement point: the client
  gate is an affordance, not the authorization decision.

### Loading access

- **FR-SHARE-010** When the dialog opens, the system shall load the target
  object's direct relations with `objectRelations`.
- **FR-SHARE-011** *(amended by DR-0103)* When the dialog opens for a document
  or subfolder, the system shall load effective inherited access with **one**
  `inheritedRelations` request so both administrators and non-admin document
  owners see inherited permissions accurately.
- **FR-SHARE-020** The system shall separate the document `owner` relation from
  the editable grants and display it in the Owner section.
- **FR-SHARE-021** The system shall exclude `owner` relations (and the
  document's own owner subject) from inherited access rows.
- **FR-SHARE-022** *(amended by DR-0103)* When multiple ancestor folders define
  relations for the same subject, inherited access shall display the effective
  nearest-ancestor grant, stopping at any private ancestor folder and omitting
  subjects revoked on an ancestor.
- **FR-SHARE-023** *(amended by DR-0103)* Effective inherited access shall
  attribute each row to the nearest ancestor folder that defines it (and to the
  workspace root folder for reachable `system:workspace#admin` grants).
- **FR-SHARE-024** *(amended by DR-0103)* When inheritance is enabled, direct
  overrides (`viewer`, `editor`, or `none`) for inherited user or group
  subjects shall edit in place inside the Inherited section without duplicating
  those subjects in direct access lists or Add pickers, and inherited public
  link access (`*`) shall be controlled directly in General access.
- **FR-SHARE-025** The system shall display inherited folder names, not folder
  UUID keys. If the tree cannot resolve a key, the label shall be
  `Unknown folder`, never a raw UUID.
- **FR-SHARE-026** The system shall sort inherited rows by folder name and then
  subject label.
- **FR-SHARE-027** When sharing is opened offline, the system shall show cached
  sharing state and a notice that changes are stored on the device.
- **FR-SHARE-028** For documents and subfolders (excluding the workspace root
  folder), the dialog shall provide a parent-folder inheritance control
  (`Inherit` / `Private`) that toggles `inherit = none` in the draft; switching
  to `Private` shall hide inherited folder rows and make all users and groups
  available for explicit direct grants (DR-0103).
- **FR-SHARE-029** While inheritance is enabled, each inherited user or group
  row shall allow restoring inheritance (`""`), overriding to `viewer` or
  `editor`, or revoking access (`none`), and General access shall allow
  restricting inherited public link access (`none`) without losing keyboard
  focus (DR-0103).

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
- **FR-SHARE-038** *(amended by DR-0103)* The system shall treat an empty
  relation as a delete (clearing the direct rule or restoring inheritance) and
  `viewer`/`editor`/`none` as a set (including `inherit` with `none`).
- **FR-SHARE-039** *(amended by DR-0103)* General link access shall offer only
  read-only (`viewer`) and restricted/no-access (`""` or `none` when overriding
  an inherited public link) options, and shall display an existing public
  `editor` grant as viewer because public links are read-only.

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

- `share.svelte.test.ts` covers `canSharePage` owner/admin-write gating,
  `inheritedRelations` loading for non-admin owners, and batched
  `none`/`inherit` saves.
- `ShareDialog.test.ts` covers folder labels, owner display, the `Inherit` /
  `Private` toggle (including hiding it on the workspace root folder),
  editable inherited rows (`none`/`viewer`/`editor`/restore), direct-override
  non-duplication, inherited public link restriction, member search, errors,
  and save/close behavior.
- `ShareOptions.test.ts` covers general link options (including inherited
  public link restriction, absence of public editor, and viewer fallback for
  legacy public editor), `none` options for direct users/groups, and owner/inherited filtering.
- `workspaceSocket.test.ts` covers single-request `inheritedRelations` and
  `folderRelations`, cached fallback, batched saves (including `none` and
  `inherit`), and offline queueing.
- `src/controller/tests.rs` (`src/controller/tests/graphql_relations.rs`)
  covers graph-level authorization, `inheritedRelations`, `none` and `inherit`
  mutations, private-document admin exclusion, and batched relation changes.

## Out of scope

- Server authorization and validation: [relations.spec.md](../../../../../src/controller/relations.spec.md).
- Offline outbox replay and transport fallback:
  [workspaceSocket.spec.md](../../api/workspaceSocket.spec.md).
- Public-link navigation and route handling: product spec (`FR-AUTH`, `FR-DOC`).

## Open questions

- Should a failed batch save roll back earlier edits once the repository can
  apply the batch in one transaction? DR-0008 records the current behavior.
