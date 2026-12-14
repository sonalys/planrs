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
  id: string

  blockId: string
  name: string
  depth: number
  filter: Record<string, string>
  pages: DocumentSummary[]
  children: ResolvedFolder[]
}

export interface IndexNode {
  id: string
  name: string
  filter: Record<string, string>
  children?: IndexNode[]
}

export interface IndexTree {
  nodes: IndexNode[]

  pageOrder: DocumentId[]
}

export interface FolderBlock {
  id: string
  type: 'folder'
  name: string
  filter: Record<string, string>
}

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

interface ReadFolder {
  id: string
  name: string
  filter: Record<string, string>
}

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

export const SEEDED_FOLDERS: readonly string[] = ['🚀 Projects', '🌐 Resources']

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

export function pathOfFolder(nodes: IndexNode[], id: string): string | null {
  for (const [index, node] of nodes.entries()) {
    if (node.id === id) return `${index}`
    const inside = pathOfFolder(node.children ?? [], id)
    if (inside !== null) return `${index}.${inside}`
  }
  return null
}

export interface PageOrderPlacement {
  ids: DocumentId[]
  before: DocumentId | null
}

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
