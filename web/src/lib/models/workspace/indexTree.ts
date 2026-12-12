import {
  isDocumentId,
  isUuidFolderPath,
  tryFolderKey,
  uuidv7,
  type DocumentId,
  type FolderKey,
  WORKSPACE_FOLDER_KEY,
} from '@/lib/models/ids'
import { stripLeadingEmoji } from '@/lib/models/page/pageModel'
import type { DocumentSummary } from '@/lib/models/types'

export interface ResolvedFolder {
  /** The folder's dotted tree path (`0.1`): routing, collapse, selection. */
  id: string
  /**
   * The id of the folder's block in the index document, which writes name
   * it by (FR-INDEX-019).
   */
  blockId: string
  name: string
  depth: number
  filter: Record<string, string>
  pages: DocumentSummary[]
  children: ResolvedFolder[]
}

export interface IndexNode {
  /** The id of the folder's block in the index document (DR-0060). */
  id: string
  name: string
  filter: Record<string, string>
  children?: IndexNode[]
}

export interface IndexTree {
  nodes: IndexNode[]
  /**
   * The manual page order of every folder: the page ids of
   * `list:page-order`, each once (FR-INDEX-006).
   */
  pageOrder: DocumentId[]
}

/** A folder as a block of the index document (FR-INDEX-011, FR-INDEX-022). */
export interface FolderBlock {
  /** The block's own id, generated (DR-0060); not derived from the key. */
  id: string
  type: 'folder'
  name: string
  filter: Record<string, string>
}

/**
 * FR-INDEX-004: a signature of what decides where pages go: each folder's
 * id and filter, how folders nest and are ordered, and the page order. A
 * rename leaves it as it is.
 */
export function treeStructureKey(tree: IndexTree | IndexNode[]): string {
  const nodes = Array.isArray(tree) ? tree : tree.nodes
  const pageOrder = Array.isArray(tree) ? [] : tree.pageOrder
  return JSON.stringify({ nodes: nodesStructure(nodes), pageOrder })
}

function nodesStructure(nodes: IndexNode[]): unknown[] {
  return nodes.map((node) => ({
    id: node.id,
    filter: node.filter,
    children: nodesStructure(node.children ?? []),
  }))
}

export function renameResolvedFolders(
  nodes: IndexNode[],
  folders: ResolvedFolder[],
): ResolvedFolder[] {
  return folders.map((folder, index) => {
    const node = nodes[index]
    if (!node) return folder
    return {
      ...folder,
      name: node.name,
      children: renameResolvedFolders(node.children ?? [], folder.children),
    }
  })
}

/** A folder with the folders inside it: an index node or a resolved folder. */
interface FolderWithChildren {
  filter: Record<string, string>
  children?: readonly FolderWithChildren[]
}

export function collectFolderKeys(
  nodes: readonly FolderWithChildren[],
): string[] {
  const keys: string[] = []
  for (const node of nodes) {
    const key = node.filter.folder
    if (typeof key === 'string' && key !== '') keys.push(key)
    keys.push(...collectFolderKeys(node.children ?? []))
  }
  return keys
}

export function nextFolderKey(parentFilter: Record<string, string>): string {
  const rawParent =
    typeof parentFilter.folder === 'string' ? parentFilter.folder.trim() : ''
  const parentKey = isUuidFolderPath(rawParent)
    ? rawParent.replace(/^\/+|\/+$/g, '')
    : WORKSPACE_FOLDER_KEY
  return `${parentKey}/${uuidv7()}`
}

/**
 * The block of a new folder inside the folder with `parentFilter`
 * (FR-INDEX-011): a new key under the parent's, and a generated id of its
 * own (DR-0060).
 */
export function newFolderBlock(
  parentFilter: Record<string, string>,
  name: string,
): FolderBlock {
  return {
    id: uuidv7(),
    type: 'folder',
    name,
    filter: { folder: nextFolderKey(parentFilter) },
  }
}

/** A folder's filter, or an error naming what makes it unusable. */
function parseFolderFilter(
  rawFilter: unknown,
  path: string,
): Record<string, string> {
  if (!rawFilter || typeof rawFilter !== 'object' || Array.isArray(rawFilter)) {
    throw new Error(`${path}.filter must be an object`)
  }
  const filter: Record<string, string> = {}
  for (const [key, filterValue] of Object.entries(rawFilter)) {
    if (key.trim() === '') throw new Error(`${path}.filter has an empty name`)
    if (key === 'content_type') {
      throw new Error(
        `${path}.filter may not set content_type; pages are queried as content_type=page`,
      )
    }
    if (['limit', 'before', 'trash'].includes(key)) {
      throw new Error(`${path}.filter.${key} uses a reserved query parameter`)
    }
    if (typeof filterValue !== 'string') {
      throw new Error(`${path}.filter.${key} must be a string`)
    }
    filter[key] = filterValue
  }
  if (Object.keys(filter).length === 0) {
    throw new Error(`${path}.filter must have at least one property`)
  }
  return filter
}

/** Folder keys covered by removed subtrees, minus keys still present in the tree. */
export function removedFolderKeys(
  removed: readonly FolderWithChildren[],
  tree: IndexTree,
): FolderKey[] {
  const remaining = new Set(collectFolderKeys(tree.nodes))
  return [...new Set(removed.flatMap((node) => collectFolderKeys([node])))]
    .filter((key) => !remaining.has(key))
    .map((key) => tryFolderKey(key))
    .filter((key): key is FolderKey => key !== null)
}

/** A folder block as the tree shows it, before its children are found. */
interface ReadFolder {
  id: string
  name: string
  filter: Record<string, string>
}

/** FR-INDEX-011, FR-INDEX-015, FR-INDEX-022: a usable folder block, or null to skip it. */
function readFolderBlock(value: unknown): ReadFolder | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const block = value as Record<string, unknown>
  if (block.type !== 'folder') return null
  const id = typeof block.id === 'string' ? block.id : ''
  const name = typeof block.name === 'string' ? block.name.trim() : ''
  if (id === '' || name === '') return null
  let filter: Record<string, string>
  try {
    filter = parseFolderFilter(block.filter, id)
  } catch {
    return null
  }
  return { id, name, filter }
}

/**
 * The folder tree of the index document (DR-0060): `blocks` are the blocks
 * the document shows, in display order; `parents` says which folder each
 * lies in; `pageOrder` is the manual page order. Whatever merging leaves is
 * read without an error: a block that is not a usable folder is skipped
 * (FR-INDEX-015), a folder whose parent is not a shown folder is at the top
 * (FR-INDEX-012), siblings keep display order (FR-INDEX-013), a loop of
 * parents is opened at its smallest id (FR-INDEX-014), and each page id
 * counts once, at its first place (FR-INDEX-006).
 */
export function readIndexTree(
  blocks: readonly unknown[] | null | undefined,
  parents: Readonly<Record<string, unknown>> | null | undefined,
  pageOrder: readonly unknown[],
): IndexTree {
  const folders = new Map<string, ReadFolder>()
  for (const value of blocks ?? []) {
    const folder = readFolderBlock(value)
    if (folder && !folders.has(folder.id)) folders.set(folder.id, folder)
  }
  const parentOf = new Map<string, string>()
  for (const id of folders.keys()) {
    const parent = parents?.[id]
    if (typeof parent === 'string' && parent !== id && folders.has(parent)) {
      parentOf.set(id, parent)
    }
  }
  for (const start of [...parentOf.keys()].sort()) {
    let at = parentOf.get(start)
    for (
      let steps = 0;
      at !== undefined && at !== start && steps < parentOf.size;
      steps += 1
    ) {
      at = parentOf.get(at)
    }
    if (at === start) parentOf.delete(start)
  }
  const childrenOf = new Map<string | null, ReadFolder[]>()
  for (const folder of folders.values()) {
    const parent = parentOf.get(folder.id) ?? null
    const siblings = childrenOf.get(parent)
    if (siblings) siblings.push(folder)
    else childrenOf.set(parent, [folder])
  }
  const build = (parent: string | null): IndexNode[] =>
    (childrenOf.get(parent) ?? []).map((folder) => ({
      ...folder,
      children: build(folder.id),
    }))
  return { nodes: build(null), pageOrder: uniqueDocumentIds(pageOrder) }
}

function uniqueDocumentIds(values: readonly unknown[]): DocumentId[] {
  const ids = new Set<DocumentId>()
  for (const value of values) {
    if (isDocumentId(value)) ids.add(value)
  }
  return [...ids]
}

/**
 * FR-INDEX-018, FR-INDEX-022: the folders a new index holds inside its
 * Workspace folder, in order; each gets a generated id and key, with its
 * starter emoji stored inline in `name`.
 */
export const SEEDED_FOLDERS: readonly string[] = [
  '🚀 Projects',
  '🌐 Resources',
]

/**
 * The Workspace folder: the one under the workspace's fixed root key,
 * wherever the tree shows it; null when it shows none.
 */
export function workspaceFolderOf(
  nodes: readonly IndexNode[],
): IndexNode | null {
  for (const node of nodes) {
    if (node.filter.folder === WORKSPACE_FOLDER_KEY) return node
    const inside = workspaceFolderOf(node.children ?? [])
    if (inside) return inside
  }
  return null
}

/**
 * The key of the first folder named `name` directly inside the Workspace
 * folder (matching with or without a leading emoji, FR-INDEX-022), or null
 * when there is none.
 */
export function workspaceChildKey(
  tree: IndexTree,
  name: string,
): FolderKey | null {
  const wanted = stripLeadingEmoji(name)
  const child = workspaceFolderOf(tree.nodes)?.children?.find(
    (node) =>
      node.name === name ||
      (wanted !== '' && stripLeadingEmoji(node.name) === wanted),
  )
  return child ? tryFolderKey(child.filter.folder) : null
}

/** The dotted path (`0.1`) at which the tree shows a folder, or null. */
export function pathOfFolder(nodes: IndexNode[], id: string): string | null {
  for (const [index, node] of nodes.entries()) {
    if (node.id === id) return `${index}`
    const inside = pathOfFolder(node.children ?? [], id)
    if (inside !== null) return `${index}.${inside}`
  }
  return null
}

/** Where pages go in the page order: these ids, before `before` or last. */
export interface PageOrderPlacement {
  ids: DocumentId[]
  before: DocumentId | null
}

/**
 * FR-INDEX-021: what to write to the page order to show `moving` before or
 * after `target` among a folder's pages. `folderPages` are the folder's
 * pages as shown: those the page order lists, then the rest. A drop among
 * listed pages places the moved pages before the next listed page, or last
 * after the last one. A drop among the rest also lists the pages shown above
 * the drop point, then the moved pages, last. No other entry is written.
 * Null when `target` is not one of the folder's other pages.
 */
export function pageOrderPlacement(
  folderPages: readonly DocumentId[],
  pageOrder: readonly DocumentId[],
  moving: readonly DocumentId[],
  target: DocumentId,
  after: boolean,
): PageOrderPlacement | null {
  const movingSet = new Set(moving)
  const remaining = folderPages.filter((id) => !movingSet.has(id))
  const targetIndex = remaining.indexOf(target)
  if (targetIndex < 0 || moving.length === 0) return null
  const drop = targetIndex + (after ? 1 : 0)
  const ids = [
    ...folderPages.filter((id) => movingSet.has(id)),
    ...[...movingSet].filter((id) => !folderPages.includes(id)),
  ]
  const listed = new Set(pageOrder)
  const listedCount = remaining.filter((id) => listed.has(id)).length
  if (drop <= listedCount) {
    const next = remaining[drop]
    return {
      ids,
      before: next !== undefined && listed.has(next) ? next : null,
    }
  }
  return {
    ids: [...remaining.slice(listedCount, drop), ...ids],
    before: null,
  }
}
