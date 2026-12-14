import { parseSnapshot, type WasmCrdtDocument } from '@/lib/api/wasm'
import { type DocumentId, uuidv7, WORKSPACE_FOLDER_KEY } from '@/lib/models/ids'
import type { CollectionFilterGroup, Snapshot } from '@/lib/models/types'
import {
  newFolderBlock,
  readIndexTree,
  SEEDED_FOLDERS,
  workspaceChildKey,
  workspaceFolderOf,
  type FolderBlock,
  type IndexBlock,
  type IndexTree,
} from '@/lib/models/workspace/indexTree'

const PAGE_ORDER_LIST = 'page-order'
const INDEX_TITLE = 'planrs'

export interface NewFolder {
  block: IndexBlock
  parent: string | null
  before?: string | null
}

export type FolderChange = Partial<Pick<FolderBlock, 'name' | 'filter'>> & {
  collectionFilter?: CollectionFilterGroup
}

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

export function indexTreeOfSnapshot(
  snapshot: Snapshot,
  pageOrder: readonly unknown[] = [],
): IndexTree {
  return readIndexTree(shownBlocksOf(snapshot), snapshot.parents, pageOrder)
}

export function readIndex(document: WasmCrdtDocument): IndexTree {
  return indexTreeOfSnapshot(
    parseSnapshot(document),
    listIds(document, PAGE_ORDER_LIST),
  )
}

export function seedIndex(document: WasmCrdtDocument): Uint8Array[] {
  if (readIndex(document).nodes.length > 0) return []
  const root: FolderBlock = {
    id: uuidv7(),
    type: 'folder',
    name: '🏠 Workspace',
    filter: { folder: WORKSPACE_FOLDER_KEY },
  }
  const updates = addFolders(document, [
    { block: root, parent: null },
    ...SEEDED_FOLDERS.map((name) => ({
      block: newFolderBlock(root.filter, name),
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

export function addWorkspaceFolders(
  document: WasmCrdtDocument,
  folders: readonly string[],
): Uint8Array[] {
  const tree = readIndex(document)
  const workspace = workspaceFolderOf(tree.nodes)
  if (!workspace) return []
  return addFolders(
    document,
    folders
      .filter((name) => workspaceChildKey(tree, name) === null)
      .map((name) => ({
        block: newFolderBlock(workspace.filter, name),
        parent: workspace.id,
      })),
  )
}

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

export function updateFolder(
  document: WasmCrdtDocument,
  id: string,
  change: FolderChange,
): Uint8Array[] {
  return written(document.patchBlock(id, JSON.stringify(change)))
}

export function moveFolders(
  document: WasmCrdtDocument,
  ids: readonly string[],
  parent: string | null,
  before: string | null,
): Uint8Array[] {
  if (ids.length === 0) return []
  return written(document.moveBlocks(JSON.stringify(ids), parent, before))
}

export function removeFolders(
  document: WasmCrdtDocument,
  ids: readonly string[],
): Uint8Array[] {
  if (ids.length === 0) return []
  return written(document.removeBlockTrees(JSON.stringify(ids)))
}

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

export function forgetPages(
  document: WasmCrdtDocument,
  ids: readonly DocumentId[],
): Uint8Array[] {
  return ids.flatMap((id) =>
    written(document.removeFromList(PAGE_ORDER_LIST, id)),
  )
}
