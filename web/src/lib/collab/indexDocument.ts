import { parseSnapshot, type WasmCrdtDocument } from '@/lib/api/wasm'
import { type DocumentId, uuidv7, WORKSPACE_FOLDER_KEY } from '@/lib/models/ids'
import type { Snapshot } from '@/lib/models/types'
import {
  newFolderBlock,
  readIndexTree,
  SEEDED_FOLDERS,
  workspaceChildKey,
  workspaceFolderOf,
  type FolderBlock,
  type IndexTree,
} from '@/lib/models/workspace/indexTree'

/**
 * The workspace index document as blocks (DR-0060). A folder is a block of
 * type `folder` in `map:blocks`; the folder it lies in is its entry in
 * `map:parents`; folders of one parent are ordered by `list:display-order`.
 * The manual page order is `list:page-order`. The title is the property
 * `title`; no section is read or written (FR-INDEX-020).
 *
 * Each operation is one call of the core, which writes it through the
 * document's own replica as one update and decides what is written; the
 * update is returned for the caller to send, and left out when it changes
 * nothing. Every write names a folder by its block id (FR-INDEX-019), so
 * renaming, moving, removing, and adding folders, and reordering pages, are
 * writes to different entries that merge (FR-INDEX-016, FR-INDEX-017).
 */

const PAGE_ORDER_LIST = 'page-order'
const INDEX_TITLE = 'planrs'

/** A folder to add: its block, the folder it goes in, and its place. */
export interface NewFolder {
  block: FolderBlock
  parent: string | null
  /** The folder to show it before; last when absent. */
  before?: string | null
}

/** What a folder's block may change in place. */
export type FolderChange = Partial<Pick<FolderBlock, 'name' | 'icon'>>

/**
 * The update, unless it adds and deletes nothing, as the core encodes a
 * write that changes nothing (NFR-RELIABILITY-021; `addsNothing` in
 * socket.ts).
 */
function written(update: Uint8Array): Uint8Array[] {
  const nothing =
    update.length === 0 ||
    (update.length === 2 && update[0] === 0 && update[1] === 0)
  return nothing ? [] : [update]
}

function listIds(document: WasmCrdtDocument, name: string): unknown[] {
  const ids = JSON.parse(document.listIds(name)) as unknown
  return Array.isArray(ids) ? ids : []
}

/**
 * Every block a snapshot shows: the blocks at the top, each followed by the
 * blocks inside it, at every depth (FR-COLLAB-035, FR-COLLAB-036), so
 * siblings keep their display order.
 */
function shownBlocksOf(snapshot: Snapshot): unknown[] {
  const inside = snapshot.inside ?? {}
  const shown: unknown[] = []
  const seen = new Set<string>()
  const pending: unknown[] = (snapshot.blocks ?? []).toReversed()
  while (pending.length > 0) {
    const block = pending.pop()
    shown.push(block)
    const id = (block as { id?: unknown } | null)?.id
    if (typeof id !== 'string' || seen.has(id)) continue
    seen.add(id)
    pending.push(...(inside[id] ?? []).toReversed())
  }
  return shown
}

/** The folder tree a snapshot of the index document shows. */
export function indexTreeOfSnapshot(
  snapshot: Snapshot,
  pageOrder: readonly unknown[] = [],
): IndexTree {
  return readIndexTree(shownBlocksOf(snapshot), snapshot.parents, pageOrder)
}

/** The folder tree and page order the document shows. */
export function readIndex(document: WasmCrdtDocument): IndexTree {
  return indexTreeOfSnapshot(
    parseSnapshot(document),
    listIds(document, PAGE_ORDER_LIST),
  )
}

/**
 * FR-INDEX-018: what a new index is created with: the Workspace folder
 * under the workspace's fixed root key, the Projects and Resources folders
 * inside it, each with a generated id, in one update, and the title. Only
 * whoever creates the index calls this; a document that shows any folder
 * is left as it is.
 */
export function seedIndex(document: WasmCrdtDocument): Uint8Array[] {
  if (readIndex(document).nodes.length > 0) return []
  const root: FolderBlock = {
    id: uuidv7(),
    type: 'folder',
    name: 'Workspace',
    icon: '🏠',
    filter: { folder: WORKSPACE_FOLDER_KEY },
  }
  const updates = addFolders(document, [
    { block: root, parent: null },
    ...SEEDED_FOLDERS.map(({ name, icon }) => ({
      block: newFolderBlock(root.filter, name, icon),
      parent: root.id,
    })),
  ])
  const title = parseSnapshot(document).properties.title
  if (typeof title !== 'string' || title.trim() === '') {
    updates.push(
      ...written(document.setProperty('title', JSON.stringify(INDEX_TITLE))),
    )
  }
  return updates
}

/**
 * Adds, inside the Workspace folder and in one update, a folder for each of
 * `folders` it does not hold directly under that name. Nothing is written
 * when the index shows no Workspace folder.
 */
export function addWorkspaceFolders(
  document: WasmCrdtDocument,
  folders: ReadonlyArray<{ name: string; icon: string }>,
): Uint8Array[] {
  const tree = readIndex(document)
  const workspace = workspaceFolderOf(tree.nodes)
  if (!workspace) return []
  return addFolders(
    document,
    folders
      .filter(({ name }) => workspaceChildKey(tree, name) === null)
      .map(({ name, icon }) => ({
        block: newFolderBlock(workspace.filter, name, icon),
        parent: workspace.id,
      })),
  )
}

/**
 * Adds folders, each with where it lies and its place, in the order given,
 * in one update: a folder and the folders inside it can be added together.
 * A folder whose parent the document no longer shows, and is not added
 * before it, is not added (FR-INDEX-019).
 */
export function addFolders(
  document: WasmCrdtDocument,
  folders: readonly NewFolder[],
): Uint8Array[] {
  if (folders.length === 0) return []
  return written(
    document.addBlocks(
      JSON.stringify(
        folders.map(({ block, parent, before }) => ({
          block,
          parent,
          before: before ?? null,
        })),
      ),
    ),
  )
}

/**
 * Renames a folder or changes its icon. Writes nothing when the document no
 * longer shows the folder, so a folder someone removed stays removed
 * (FR-INDEX-017).
 */
export function updateFolder(
  document: WasmCrdtDocument,
  id: string,
  change: FolderChange,
): Uint8Array[] {
  return written(document.patchBlock(id, JSON.stringify(change)))
}

/**
 * Puts folders inside `parent` (at the top when null), shown before the
 * folder `before` or last, in the order given, in one update. A folder is
 * not moved into itself or a folder inside it, and one the document does
 * not show is left alone. Nothing moves into a `parent` the document no
 * longer shows (FR-INDEX-019).
 */
export function moveFolders(
  document: WasmCrdtDocument,
  ids: readonly string[],
  parent: string | null,
  before: string | null,
): Uint8Array[] {
  if (ids.length === 0) return []
  return written(document.moveBlocks(JSON.stringify(ids), parent, before))
}

/**
 * Removes folders and every folder inside them, in one update. Their pages
 * are left to the caller.
 */
export function removeFolders(
  document: WasmCrdtDocument,
  ids: readonly string[],
): Uint8Array[] {
  if (ids.length === 0) return []
  return written(document.removeBlockTrees(JSON.stringify(ids)))
}

/**
 * FR-INDEX-021: puts pages, in order, in the page order before the page
 * `before`, or last, in one update. No other page's entry is written.
 */
export function placePages(
  document: WasmCrdtDocument,
  ids: readonly DocumentId[],
  before: DocumentId | null,
): Uint8Array[] {
  if (ids.length === 0) return []
  return written(
    document.placeInList(PAGE_ORDER_LIST, JSON.stringify(ids), before),
  )
}

/**
 * FR-INDEX-021: takes pages out of the page order, so a page moved to
 * another folder is ranked there by recency (FR-INDEX-007). A page the page
 * order does not list writes nothing.
 */
export function forgetPages(
  document: WasmCrdtDocument,
  ids: readonly DocumentId[],
): Uint8Array[] {
  return ids.flatMap((id) =>
    written(document.removeFromList(PAGE_ORDER_LIST, id)),
  )
}
