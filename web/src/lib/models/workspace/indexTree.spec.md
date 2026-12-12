# Workspace Index Ordering Specification

Status: implemented (2026-12-12)

Registry: [`docs/specs/README.md`](../../../../../docs/specs/README.md).

Scope: the workspace-index document: its folders, the folder each lies in,
their order, and the manual page order.

Implemented by: `indexTree.ts` (reading the tree, page placement) and
`../collab/indexDocument.ts` (the writes); consumed by `folders.ts`.

Related specs: [Sidebar.spec.md](../../components/navigation/Sidebar.spec.md)
(drag/reorder behavior), [product.spec.md](../../../../../docs/specs/product.spec.md)
(`FR-DOC`), DR-0009, and
[DR-0060](../../../../../docs/design/0060-document-schema.md) (a document is
blocks, their order, and properties).

## Data model

```ts
interface FolderBlock {
  id: string // generated; never derived from filter.folder
  type: 'folder'
  name: string // any leading emoji lives inline in name (DR-0101)
  filter: Record<string, string>
}
```

| Root | Holds |
| --- | --- |
| `map:blocks` | Each folder's block, by id. |
| `map:parents` | For a folder inside another, that folder's id. |
| `list:display-order` | The ids of the shown folders, in order; siblings are ordered by it. |
| `list:page-order` | The manual page order: page ids. |
| `map:properties` | `title`. |

- The read model is `IndexTree { nodes, pageOrder }`; each `IndexNode` has
  the folder's `id`, `name`, `filter`, and `children` (with no separate `icon`
  field; DR-0101).
- `ResolvedFolder.id` stays the folder's dotted path (`0.1`), which routing,
  collapse, and selection use; `ResolvedFolder.blockId` is the block id
  writes use.

## Functional requirements

- **FR-INDEX-001** Withdrawn (2026-12-03): a folder no longer carries a page
  `order` array to parse; the one page order of `FR-INDEX-006` replaces it
  (DR-0060).
- **FR-INDEX-002** Withdrawn (2026-12-03): entries of a folder's `order`
  array are no longer checked, as there is no such array; `FR-INDEX-006`
  reads document ids only.
- **FR-INDEX-003** Withdrawn (2026-12-03): a folder without manual order no
  longer exists as a case; `FR-INDEX-007` covers pages the page order does
  not list.
- **FR-INDEX-004** The tree-structure signature shall change when a folder's
  id, the folder it lies in, its place among its siblings, or the page order
  changes, and shall stay the same when only a folder's name changes.
- **FR-INDEX-005** Withdrawn (2026-12-03): folder order is no longer kept in
  a `tree` section; `FR-INDEX-011` to `FR-INDEX-013` and `FR-INDEX-020`
  replace it.
- **FR-INDEX-006** Page resolution shall show first the pages of a folder
  that the index's page order lists, in the order of the first place each
  page's id has in that list.
- **FR-INDEX-007** Pages of a folder that the page order does not list shall
  follow the listed pages, sorted by descending `updated_at`.
- **FR-INDEX-008** A page id in the page order that names no page a folder
  shows shall not change the order of that folder's pages.
- **FR-INDEX-009** Renaming a folder shall not change its page or folder order.
- **FR-INDEX-010** Moving a folder shall preserve the internal order of its
  pages and children.
- **FR-INDEX-011** A folder shall be shown in the index when the index's
  display order lists its id and the index holds its folder block, and
  only then.
- **FR-INDEX-012** A folder shall lie in the folder its parent entry names;
  a folder without a parent entry, or whose parent entry names a folder that
  is not shown, shall be shown at the top level.
- **FR-INDEX-013** Folders that lie in one folder shall be shown in the order
  of the first place each one's id has in the display order.
- **FR-INDEX-014** When parent entries form a loop, the folder with the
  smallest id on the loop shall be shown as if it had no parent entry, the
  same on every device.
- **FR-INDEX-015** A block that is not a folder, or a folder block without an
  id, a name, or a usable filter, shall be skipped when the index is read,
  without an error.
- **FR-INDEX-016** Each change to the index shall be one update, and shall
  write only the parts of the index document the table below names for it.
- **FR-INDEX-017** When two devices change the index at the same time, each
  shall, once it has the other's change, show the same folders, nesting,
  folder order, and page order as the other, keeping both changes, except
  that a folder deleted on one device stays deleted though the other renamed
  it or moved it; when the other both renamed and moved it, it is shown
  again as that device left it.
- **FR-INDEX-018** The index shall be created holding the Workspace folder
  under the workspace's fixed root key and the Projects and Resources
  folders inside it, each with a generated id; an index that shows a folder
  shall never be seeded again.
- **FR-INDEX-019** A change to a folder shall name the folder by its id, so
  it changes the folder the person acted on even when other folders were
  added, moved, or removed meanwhile; adding or moving into a folder the
  index no longer shows shall write nothing.
- **FR-INDEX-020** The index shall hold no section: its folders and page
  order shall be read from and written to blocks and lists only, and its
  title shall be the document's `title` property.
- **FR-INDEX-021** Moving pages among a folder's pages shall write to the
  page order only the moved pages and, when the drop point lies below pages
  the page order does not list, those pages above the drop point; no other
  page's entry shall change. Moving a page to another folder or to the
  trash shall take it out of the page order.
- **FR-INDEX-022** (DR-0101) Each folder block shall store any leading emoji
  inline inside `name` with no separate `icon` field on `FolderBlock`,
  `IndexNode`, or `ResolvedFolder`; the seeded Workspace, Projects, and
  Resources folders shall carry their starter emojis inline (`🏠 Workspace`,
  `🚀 Projects`, `🌐 Resources`), and resolving a named child of the Workspace
  folder (`workspaceChildKey`) shall match ignoring any leading emoji.

What each change writes, each in one update (`FR-INDEX-016`):

| Change | Writes |
| --- | --- |
| Add a folder, duplicate a folder | The new block, its parent entry, and its place in the display order |
| Rename a folder or change its inline emoji | Its block (`name`), only while the folder is shown |
| Nest a folder, move it to the top level, reorder it among siblings | Its parent entry, its place in the display order, or both |
| Delete a folder | The block, parent entry, and place of the folder and of every folder inside it |
| Reorder pages | The page order |
| Move a page to another folder, or to the trash | The page's own `folder` property or trash state; in the index, only taking the page out of the page order (`FR-INDEX-021`) |

## Acceptance criteria

- `FR-INDEX-004` — `indexTree.test.ts` "changes the structure key for ids,
  nesting, and page order, not for names".
- `FR-INDEX-006`, `FR-INDEX-007`, `FR-INDEX-008` — `folders.test.ts` "ranks
  each folder pages by the one page order, then by recency" and "uses manual
  page order before recency and appends unlisted pages"; `indexTree.test.ts`
  "keeps each page id of the page order once, at its first place".
- `FR-INDEX-011`, `FR-INDEX-012`, `FR-INDEX-013` — `indexTree.test.ts` "nests
  folders by their parent and keeps siblings in block order";
  `indexDocument.test.ts` "reorders folders among their siblings and nests
  one last inside another", "shows at the top a folder added inside a folder
  deleted at the same time", and "shows a folder two devices moved at once in
  one place, once".
- `FR-INDEX-014` — `indexTree.test.ts` "opens a loop of parents at its
  smallest id, the same in any block order"; `indexDocument.test.ts` "opens a
  loop of two folders moved into each other at the smallest id".
- `FR-INDEX-015` — `indexTree.test.ts` "skips a block that is not a usable
  folder, without an error".
- `FR-INDEX-016` — `indexDocument.test.ts` "writes each operation to its own
  roots only" (each operation is one update), "removes a folder with every
  folder inside it in one update", and "moves nothing into itself or a
  folder inside it, and nothing it does not show".
- `FR-INDEX-017` — `indexDocument.test.ts` "the index changed on two devices
  at once": rename and move, rename and delete, move and delete ("keeps a
  folder deleted when it was moved at the same time"), rename and move
  against a delete ("shows again a folder deleted on one device that the
  other renamed and moved"), add and delete, add inside a deleted folder,
  two moves, a loop, two page reorders in one folder and in two, and a page
  reorder and a rename; also "writes nothing to rename a folder it no
  longer shows".
- `FR-INDEX-018` — `indexDocument.test.ts` "starts with the Workspace folder
  holding Projects and Resources, and the title as a property" and "never
  seeds an index that shows a folder"; `indexTree.test.ts` "makes a new
  folder block with a generated id and a new key under its parent". The
  index is created with its seed in the creating write
  (`ensureIndexDocumentOnline` in `workspaceIndex.svelte.ts`).
- `FR-INDEX-019` — `indexDocument.test.ts` "renames the folder it names when
  another was added before it", "writes nothing to add or move into a
  folder the index no longer shows", and "sends nothing for a rename of a
  folder the index no longer shows"; `folders.test.ts` "names each resolved
  folder by its block id beside its path".
- `FR-INDEX-020` — `indexDocument.test.ts` "starts with the Workspace folder
  holding Projects and Resources, and the title as a property" (no section,
  no shape).
- `FR-INDEX-021` — `indexTree.test.ts` "placing pages in the page order";
  `indexDocument.test.ts` "writes nothing to place pages already where they
  go" and "takes pages out of the page order, and writes nothing for pages
  it does not list" (`forgetPages`, called by `movePagesToFolder`
  in `sidebarActions.svelte.ts` and `deletePageIds` in `trash.svelte.ts`).
- `FR-INDEX-022` — `indexTree.test.ts` verifies `newFolderBlock`,
  `readIndexTree`, and `workspaceChildKey` omit separate `icon` fields and
  match folder names ignoring any leading emoji; `indexDocument.test.ts`
  verifies `seedIndex` writes `'🏠 Workspace'`, `'🚀 Projects'`, and
  `'🌐 Resources'` directly in `name` with no `icon` property; `folders.test.ts`
  verifies `ResolvedFolder` carries no `icon` field.

Run: `cd web && bun run test src/lib/collab/indexDocument.test.ts
src/lib/models/workspace/indexTree.test.ts src/lib/models/workspace/folders.test.ts`.

## Out of scope

- Drag gestures and selection: [Sidebar.spec.md](../../components/navigation/Sidebar.spec.md).
- Document properties and CRDT content: product spec (`FR-DOC`).

## Open questions

- Should stale page ids be pruned eagerly when a page is purged, or only when
  the pages are next reordered? DR-0009 records the current lazy behavior.
