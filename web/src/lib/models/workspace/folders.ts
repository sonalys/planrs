import {
  isDocumentId,
  tryFolderKey,
  type DocumentId,
  type FolderKey,
} from '@/lib/models/ids'
import { matchesCollectionFilter } from './collectionRules'
import {
  isCollectionNode,
  type IndexNode,
  type ResolvedFolder,
} from './indexTree'
import type { DocumentSummary } from '@/lib/models/types'

export type { ResolvedFolder }

export function findFolderById(
  folders: ResolvedFolder[],
  id: string | null,
): ResolvedFolder | null {
  if (!id) return null
  for (const folder of folders) {
    if (folder.id === id) return folder
    const found = findFolderById(folder.children, id)
    if (found) return found
  }
  return null
}

export function findNodeByBlockId(
  folders: ResolvedFolder[],
  blockId: string | null,
): ResolvedFolder | null {
  if (!blockId) return null
  for (const folder of folders) {
    if (folder.blockId === blockId) return folder
    const found = findNodeByBlockId(folder.children, blockId)
    if (found) return found
  }
  return null
}

export function findCollectionByBlockId(
  folders: ResolvedFolder[],
  blockId: string | null,
): ResolvedFolder | null {
  const node = findNodeByBlockId(folders, blockId)
  return node && isCollectionNode(node) ? node : null
}

export function folderTrail(
  folders: ResolvedFolder[],
  id: string | null,
): ResolvedFolder[] {
  if (!id) return []
  for (const folder of folders) {
    if (folder.id === id) return [folder]
    const trail = folderTrail(folder.children, id)
    if (trail.length > 0) return [folder, ...trail]
  }
  return []
}

export function firstFolderWithFilter(
  folders: ResolvedFolder[],
): ResolvedFolder | null {
  for (const folder of folders) {
    if (!isCollectionNode(folder) && Object.keys(folder.filter).length > 0) {
      return folder
    }
    const found = firstFolderWithFilter(folder.children)
    if (found) return found
  }
  return null
}

export function flattenFolders(folders: ResolvedFolder[]): ResolvedFolder[] {
  const result: ResolvedFolder[] = []
  for (const folder of folders) {
    result.push(folder)
    result.push(...flattenFolders(folder.children))
  }
  return result
}

function matchesFolderFilter(
  page: DocumentSummary,
  filter: Record<string, string>,
): boolean {
  const keys = Object.keys(filter)
  if (keys.length === 0) {
    return typeof page.properties?.parent !== 'string'
  }
  return Object.entries(filter).every(
    ([key, value]) => page.properties?.[key] === value,
  )
}

function resolveFolderNodes(
  nodes: IndexNode[],
  prefix: string,
  depth: number,
  seen: Set<string>,
  folderMap: Record<string, string>,
  allPages: DocumentSummary[],
  rank: ReadonlyMap<string, number>,
): ResolvedFolder[] {
  const folders: ResolvedFolder[] = []
  for (let index = 0; index < nodes.length; index += 1) {
    const node = nodes[index]
    const id = `${prefix}${index}`
    if (isCollectionNode(node)) {
      folders.push({
        id,
        blockId: node.id,
        kind: 'collection',
        name: node.name,
        depth,
        filter: {},
        collectionFilter: node.collectionFilter,
        pages: [],
        children: [],
      })
      continue
    }
    const pages = allPages.filter(
      (page) => !seen.has(page.id) && matchesFolderFilter(page, node.filter),
    )
    for (const page of pages) {
      seen.add(page.id)
      folderMap[page.id] = id
    }
    pages.sort((left, right) => {
      const leftIndex = rank.get(left.id) ?? -1
      const rightIndex = rank.get(right.id) ?? -1
      if (leftIndex !== -1 || rightIndex !== -1) {
        if (leftIndex === -1) return 1
        if (rightIndex === -1) return -1
        return leftIndex - rightIndex
      }
      return Date.parse(right.updated_at) - Date.parse(left.updated_at)
    })
    const children = resolveFolderNodes(
      node.children ?? [],
      `${id}.`,
      depth + 1,
      seen,
      folderMap,
      allPages,
      rank,
    )
    folders.push({
      id,
      blockId: node.id,
      name: node.name,
      depth,
      filter: node.filter,
      pages,
      children,
    })
  }
  return folders
}

function populateCollectionNodes(
  folders: ResolvedFolder[],
  allPages: DocumentSummary[],
): void {
  for (const folder of folders) {
    if (isCollectionNode(folder)) {
      folder.pages = allPages
        .filter((page) =>
          matchesCollectionFilter(page, folder.collectionFilter),
        )
        .sort(
          (left, right) =>
            Date.parse(right.updated_at) - Date.parse(left.updated_at),
        )
    } else if (folder.children.length > 0) {
      populateCollectionNodes(folder.children, allPages)
    }
  }
}

function rankOf(order: readonly string[]): Map<string, number> {
  const rank = new Map<string, number>()
  order.forEach((id, index) => {
    if (!rank.has(id)) rank.set(id, index)
  })
  return rank
}

export function resolveFolderTree(
  nodes: IndexNode[],
  allPages: DocumentSummary[],
  pageOrder: readonly DocumentId[] = [],
): {
  folders: ResolvedFolder[]
  folderMap: Record<string, string>
  resolvedPageIds: DocumentId[]
} {
  const seen = new Set<string>()
  const folderMap: Record<string, string> = {}
  const folders = resolveFolderNodes(
    nodes,
    '',
    0,
    seen,
    folderMap,
    allPages,
    rankOf(pageOrder),
  )
  populateCollectionNodes(folders, allPages)
  return {
    folders,
    folderMap,
    resolvedPageIds: [...seen].filter(isDocumentId).sort(),
  }
}

export function filterFoldersForSearch(
  folders: ResolvedFolder[],
  matched: Set<string>,
): ResolvedFolder[] {
  const result: ResolvedFolder[] = []
  for (const folder of folders) {
    const pages = folder.pages.filter((page) => matched.has(page.id))
    const children = filterFoldersForSearch(folder.children, matched)
    if (pages.length > 0 || children.length > 0) {
      result.push({ ...folder, pages, children })
    }
  }
  return result
}

export function findFolderByFilterKey(
  folders: ResolvedFolder[],
  key: string,
): ResolvedFolder | null {
  for (const folder of flattenFolders(folders)) {
    if (folder.filter.folder === key) return folder
  }
  return null
}

export type SidebarRow =
  | {
      kind: 'folder'
      id: string
      depth: number
      folder: ResolvedFolder
      hidden?: boolean
    }
  | {
      kind: 'page'
      id: string
      depth: number
      folderId: string
      page: DocumentSummary
      fromCollection?: boolean
      hidden?: boolean
    }
  | {
      kind: 'new-folder'
      id: string
      depth: number
      parentId: string
      hidden?: boolean
    }
  | {
      kind: 'new-collection'
      id: string
      depth: number
      parentId: string
      hidden?: boolean
    }

export function buildSidebarRows(
  folders: ResolvedFolder[],
  creatingFolderParentId: string | null,
  topLevel = true,
  collapsedFolderIds: ReadonlySet<string> = new Set(),
  includeHidden = false,
  creatingCollectionParentId: string | null = null,
): SidebarRow[] {
  return buildSidebarRowsFrom(
    folders,
    creatingFolderParentId,
    creatingCollectionParentId,
    topLevel,
    collapsedFolderIds,
    includeHidden,
    false,
  )
}

function buildSidebarRowsFrom(
  folders: ResolvedFolder[],
  creatingFolderParentId: string | null,
  creatingCollectionParentId: string | null,
  topLevel: boolean,
  collapsedFolderIds: ReadonlySet<string>,
  includeHidden: boolean,
  parentHidden: boolean,
): SidebarRow[] {
  const rows: SidebarRow[] = []
  if (topLevel && creatingFolderParentId === 'root') {
    rows.push({
      kind: 'new-folder',
      id: 'new-folder:root',
      depth: 0,
      parentId: 'root',
    })
  }
  if (topLevel && creatingCollectionParentId === 'root') {
    rows.push({
      kind: 'new-collection',
      id: 'new-collection:root',
      depth: 0,
      parentId: 'root',
    })
  }
  for (const folder of folders) {
    const collection = isCollectionNode(folder)
    rows.push({
      kind: 'folder',
      id: folder.id,
      depth: folder.depth,
      folder,
      hidden: parentHidden || undefined,
    })
    if (!collection && creatingFolderParentId === folder.id) {
      rows.push({
        kind: 'new-folder',
        id: `new-folder:${folder.id}`,
        depth: folder.depth + 1,
        parentId: folder.id,
        hidden: parentHidden || undefined,
      })
    }
    if (!collection && creatingCollectionParentId === folder.id) {
      rows.push({
        kind: 'new-collection',
        id: `new-collection:${folder.id}`,
        depth: folder.depth + 1,
        parentId: folder.id,
        hidden: parentHidden || undefined,
      })
    }
    const hidden = parentHidden || collapsedFolderIds.has(folder.id)
    if (!includeHidden && hidden) continue
    for (const page of folder.pages) {
      rows.push({
        kind: 'page',
        id: collection ? `collection:${folder.blockId}:${page.id}` : page.id,
        depth: folder.depth + 1,
        folderId: folder.id,
        page,
        ...(collection ? { fromCollection: true } : {}),
        hidden: hidden || undefined,
      })
    }
    if (!collection) {
      rows.push(
        ...buildSidebarRowsFrom(
          folder.children,
          creatingFolderParentId,
          creatingCollectionParentId,
          false,
          collapsedFolderIds,
          includeHidden,
          hidden,
        ),
      )
    }
  }
  return rows
}

export function folderRouteKey(
  folder: ResolvedFolder | null,
): FolderKey | null {
  if (!folder || isCollectionNode(folder)) return null
  const key = folder.filter.folder
  return tryFolderKey(
    typeof key === 'string' && key.trim() !== '' ? key : `node~${folder.id}`,
  )
}

export function firstPageInTree(
  folders: ResolvedFolder[],
): DocumentSummary | null {
  for (const folder of folders) {
    if (folder.pages.length > 0) return folder.pages[0]
    const found = firstPageInTree(folder.children)
    if (found) return found
  }
  return null
}

export function folderShareChain(
  start: string,
  includeStart: boolean,
): FolderKey[] {
  const chain: FolderKey[] = []
  let current = start.trim().replace(/^\/+|\/+$/g, '')
  let first = true
  while (current !== '') {
    if (includeStart || !first) {
      const key = tryFolderKey(current)
      if (key) chain.push(key)
    }
    first = false
    const index = current.lastIndexOf('/')
    if (index < 0) break
    current = current.slice(0, index)
  }
  return chain
}

export function topLevelFolderIds(ids: string[]): string[] {
  const unique = [...new Set(ids)]
  return unique.filter(
    (id) => !unique.some((other) => other !== id && id.startsWith(`${other}.`)),
  )
}

export function copyFolderFilter(
  sourceFilter: Record<string, string>,
  targetFilter: Record<string, string>,
): Record<string, unknown> {
  const properties: Record<string, unknown> = {}
  for (const key of Object.keys(sourceFilter)) {
    if (!(key in targetFilter)) properties[key] = null
  }
  Object.assign(properties, targetFilter)
  return properties
}
