import {
  isDocumentId,
  tryFolderKey,
  WORKSPACE_FOLDER_KEY,
  type DocumentId,
  type FolderKey,
} from '@/lib/models/ids'
import {
  matchesCollectionFilter,
  normalizeSortName,
} from './collectionRules'
import {
  isCollectionNode,
  type IndexNode,
  type ResolvedFolder,
} from './indexTree'
import type {
  DocumentSortBy,
  DocumentSummary,
  SortDirection,
} from '@/lib/models/types'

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

export function findWorkspaceRootFolder(
  folders: readonly ResolvedFolder[],
): ResolvedFolder | null {
  for (const folder of folders) {
    if (
      !isCollectionNode(folder) &&
      folder.filter.folder === WORKSPACE_FOLDER_KEY
    ) {
      return folder
    }
  }
  return null
}

interface ExpandableFolderEntry {
  id: string
  depth: number
}

function collectExpandableFolders(
  folders: readonly ResolvedFolder[],
  unwrapWorkspaceRoot = false,
): ExpandableFolderEntry[] {
  const workspaceRoot = unwrapWorkspaceRoot
    ? findWorkspaceRootFolder(folders)
    : null
  const roots: readonly ResolvedFolder[] = workspaceRoot
    ? [
        ...workspaceRoot.children,
        ...folders.filter((folder) => folder !== workspaceRoot),
      ]
    : folders
  const out: ExpandableFolderEntry[] = []
  const visit = (nodes: readonly ResolvedFolder[], depth: number): void => {
    for (const node of nodes) {
      if (node.pages.length > 0 || node.children.length > 0) {
        out.push({ id: node.id, depth })
      }
      if (node.children.length > 0) {
        visit(node.children, depth + 1)
      }
    }
  }
  visit(roots, 0)
  return out
}

export function collapsedIdsForCollapseAll(
  folders: readonly ResolvedFolder[],
  unwrapWorkspaceRoot = false,
): string[] {
  return collectExpandableFolders(folders, unwrapWorkspaceRoot).map(
    (entry) => entry.id,
  )
}

export function collapsedIdsForExpandNextLevel(
  folders: readonly ResolvedFolder[],
  currentCollapsedIds: readonly string[],
  unwrapWorkspaceRoot = false,
): string[] {
  const expandable = collectExpandableFolders(folders, unwrapWorkspaceRoot)
  const collapsedSet = new Set(currentCollapsedIds)
  let minCollapsedDepth = Number.POSITIVE_INFINITY
  for (const entry of expandable) {
    if (collapsedSet.has(entry.id) && entry.depth < minCollapsedDepth) {
      minCollapsedDepth = entry.depth
    }
  }
  if (!Number.isFinite(minCollapsedDepth)) return [...currentCollapsedIds]
  const toExpand = new Set(
    expandable
      .filter(
        (entry) =>
          entry.depth === minCollapsedDepth && collapsedSet.has(entry.id),
      )
      .map((entry) => entry.id),
  )
  return currentCollapsedIds.filter((id) => !toExpand.has(id))
}

function shiftFolderDepth(
  folder: ResolvedFolder,
  delta: number,
): ResolvedFolder {
  return {
    ...folder,
    depth: Math.max(0, folder.depth + delta),
    children: folder.children.map((child) => shiftFolderDepth(child, delta)),
  }
}

export const SIDEBAR_ENTRY_LIMIT = 10

export type TreeContainerKind = 'folder' | 'collection'

export type SidebarRow =
  | {
      kind: 'folder'
      id: string
      depth: number
      folder: ResolvedFolder
      ancestors?: readonly TreeContainerKind[]
      hidden?: boolean
    }
  | {
      kind: 'page'
      id: string
      depth: number
      folderId: string
      page: DocumentSummary
      fromCollection?: boolean
      ancestors?: readonly TreeContainerKind[]
      hidden?: boolean
    }
  | {
      kind: 'show-more'
      id: string
      depth: number
      folder: ResolvedFolder
      remaining: number
      ancestors?: readonly TreeContainerKind[]
      hidden?: boolean
    }
  | {
      kind: 'new-folder'
      id: string
      depth: number
      parentId: string
      ancestors?: readonly TreeContainerKind[]
      hidden?: boolean
    }
  | {
      kind: 'new-collection'
      id: string
      depth: number
      parentId: string
      ancestors?: readonly TreeContainerKind[]
      hidden?: boolean
    }

export function buildTreeBackdropGradient(
  ancestors: readonly TreeContainerKind[],
  selfKind?: TreeContainerKind,
): string {
  const depth = ancestors.length
  if (depth === 0 && !selfKind) return ''
  const varFor = (kind: TreeContainerKind) =>
    kind === 'collection'
      ? 'var(--sidebar-collection-color)'
      : 'var(--sidebar-folder-color)'
  const childTintFor = (kind: TreeContainerKind) => {
    const pct = kind === 'collection' ? 7 : 6
    return `color-mix(in oklab, ${varFor(kind)} ${pct}%, transparent)`
  }
  const headerTintFor = (kind: TreeContainerKind) => {
    const pct = kind === 'collection' ? 19 : 18
    return `color-mix(in oklab, ${varFor(kind)} ${pct}%, transparent)`
  }
  const guideFor = (kind: TreeContainerKind) => {
    const pct = kind === 'collection' ? 36 : 32
    return `color-mix(in oklab, ${varFor(kind)} ${pct}%, transparent)`
  }

  if (depth === 0 && selfKind) {
    const tint = headerTintFor(selfKind)
    return `linear-gradient(to right, ${tint} 0%, ${tint} 100%)`
  }

  const rootTint = childTintFor(ancestors[0])
  const stops: string[] = [`${rootTint} 0px`, `${rootTint} 13px`]
  for (let i = 0; i < depth; i += 1) {
    const start = 13 + i * 20
    const end = 13 + (i + 1) * 20
    const kind = ancestors[i]
    const guide = guideFor(kind)
    const isLast = i === depth - 1
    const fill = isLast
      ? selfKind
        ? headerTintFor(selfKind)
        : childTintFor(kind)
      : childTintFor(ancestors[i + 1])
    stops.push(`${guide} ${start}px`, `${guide} ${start + 1}px`)
    if (isLast) {
      stops.push(`${fill} ${start + 1}px`, `${fill} 100%`)
    } else {
      stops.push(`${fill} ${start + 1}px`, `${fill} ${end}px`)
    }
  }
  return `linear-gradient(to right, ${stops.join(', ')})`
}

export type WorkspaceSortBy = 'manual' | 'type' | 'name' | 'activity'

export interface FolderViewSort {
  sortBy: DocumentSortBy
  sortDir: SortDirection
}

export interface WorkspaceSortOptions {
  sortBy: WorkspaceSortBy
  sortDir: SortDirection
  titleOf?: (id: DocumentId) => string
  viewSortOf?: (folder: ResolvedFolder) => FolderViewSort | null | undefined
}

function pageDisplayName(
  page: DocumentSummary,
  titleOf?: (id: DocumentId) => string,
): string {
  if (titleOf) return titleOf(page.id)
  const raw = page.properties?.title
  return typeof raw === 'string' ? raw : ''
}

function compareDisplayNames(left: string, right: string): number {
  const leftNorm = normalizeSortName(left)
  const rightNorm = normalizeSortName(right)
  if (leftNorm !== rightNorm) {
    return leftNorm < rightNorm ? -1 : 1
  }
  return left.localeCompare(right)
}

function timestampMs(iso: string | null | undefined): number {
  if (!iso) return 0
  const parsed = Date.parse(iso)
  return Number.isFinite(parsed) ? parsed : 0
}

function computeFolderActivityMap(
  folders: readonly ResolvedFolder[],
): Map<string, number> {
  const out = new Map<string, number>()
  const visit = (folder: ResolvedFolder): number => {
    let latest = 0
    for (const page of folder.pages) {
      const ms = timestampMs(page.updated_at)
      if (ms > latest) latest = ms
    }
    if (!isCollectionNode(folder)) {
      for (const child of folder.children) {
        const childMs = visit(child)
        if (!isCollectionNode(child) && childMs > latest) {
          latest = childMs
        }
      }
    }
    out.set(folder.blockId, latest)
    return latest
  }
  for (const folder of folders) {
    visit(folder)
  }
  return out
}

function nodeTypeRank(folder: ResolvedFolder): number {
  return isCollectionNode(folder) ? 0 : 1
}

function sortFoldersForDisplay(
  folders: readonly ResolvedFolder[],
  sort: WorkspaceSortOptions,
  activityMap: ReadonlyMap<string, number> | null,
): ResolvedFolder[] {
  if (sort.sortBy === 'manual' || folders.length <= 1) return [...folders]
  const dir = sort.sortDir === 'desc' ? -1 : 1
  return [...folders].sort((left, right) => {
    if (sort.sortBy === 'type') {
      const rankDiff = (nodeTypeRank(left) - nodeTypeRank(right)) * dir
      if (rankDiff !== 0) return rankDiff
      return compareDisplayNames(left.name, right.name)
    }
    if (sort.sortBy === 'name') {
      return compareDisplayNames(left.name, right.name) * dir
    }
    const leftMs = activityMap?.get(left.blockId) ?? 0
    const rightMs = activityMap?.get(right.blockId) ?? 0
    if (leftMs !== rightMs) return (leftMs - rightMs) * dir
    return compareDisplayNames(left.name, right.name)
  })
}

function sortPagesForDisplay(
  pages: readonly DocumentSummary[],
  sort: WorkspaceSortOptions,
): DocumentSummary[] {
  if (sort.sortBy === 'manual' || pages.length <= 1) return [...pages]
  const dir = sort.sortDir === 'desc' ? -1 : 1
  return [...pages].sort((left, right) => {
    if (sort.sortBy === 'activity') {
      const diff =
        (timestampMs(left.updated_at) - timestampMs(right.updated_at)) * dir
      if (diff !== 0) return diff
      return compareDisplayNames(
        pageDisplayName(left, sort.titleOf),
        pageDisplayName(right, sort.titleOf),
      )
    }
    const nameDiff = compareDisplayNames(
      pageDisplayName(left, sort.titleOf),
      pageDisplayName(right, sort.titleOf),
    )
    return sort.sortBy === 'name' ? nameDiff * dir : nameDiff
  })
}

function sortPagesByViewPreference(
  pages: readonly DocumentSummary[],
  pref: FolderViewSort | null | undefined,
  titleOf?: (id: DocumentId) => string,
): DocumentSummary[] {
  if (!pref || pref.sortBy === 'manual' || pages.length <= 1) {
    return [...pages]
  }
  const dir = pref.sortDir === 'asc' ? 1 : -1
  return [...pages].sort((left, right) => {
    if (pref.sortBy === 'name') {
      const lt = normalizeSortName(pageDisplayName(left, titleOf))
      const rt = normalizeSortName(pageDisplayName(right, titleOf))
      if (lt !== rt) return lt < rt ? -dir : dir
    } else if (pref.sortBy === 'created_at') {
      const diff = timestampMs(left.created_at) - timestampMs(right.created_at)
      if (diff !== 0) return diff * dir
    } else {
      const diff = timestampMs(left.updated_at) - timestampMs(right.updated_at)
      if (diff !== 0) return diff * dir
    }
    return left.id < right.id ? -dir : left.id > right.id ? dir : 0
  })
}

type FolderSiblingEntry =
  | { kind: 'folder'; folder: ResolvedFolder }
  | { kind: 'page'; page: DocumentSummary }

function sortFolderSiblings(
  folder: ResolvedFolder,
  sort: WorkspaceSortOptions,
  activityMap: ReadonlyMap<string, number> | null,
): FolderSiblingEntry[] {
  const entries: FolderSiblingEntry[] = [
    ...folder.pages.map((page): FolderSiblingEntry => ({ kind: 'page', page })),
    ...folder.children.map(
      (child): FolderSiblingEntry => ({ kind: 'folder', folder: child }),
    ),
  ]
  if (sort.sortBy === 'manual' || entries.length <= 1) return entries
  const dir = sort.sortDir === 'desc' ? -1 : 1
  const rankOf = (entry: FolderSiblingEntry): number =>
    entry.kind === 'page' ? 2 : nodeTypeRank(entry.folder)
  const nameOf = (entry: FolderSiblingEntry): string =>
    entry.kind === 'page'
      ? pageDisplayName(entry.page, sort.titleOf)
      : entry.folder.name
  const activityOf = (entry: FolderSiblingEntry): number =>
    entry.kind === 'page'
      ? timestampMs(entry.page.updated_at)
      : (activityMap?.get(entry.folder.blockId) ?? 0)
  return entries.sort((left, right) => {
    if (sort.sortBy === 'type') {
      const rankDiff = (rankOf(left) - rankOf(right)) * dir
      if (rankDiff !== 0) return rankDiff
      return compareDisplayNames(nameOf(left), nameOf(right))
    }
    if (sort.sortBy === 'name') {
      return compareDisplayNames(nameOf(left), nameOf(right)) * dir
    }
    const diff = (activityOf(left) - activityOf(right)) * dir
    if (diff !== 0) return diff
    return compareDisplayNames(nameOf(left), nameOf(right))
  })
}

export function buildSidebarRows(
  folders: ResolvedFolder[],
  creatingFolderParentId: string | null,
  topLevel = true,
  collapsedFolderIds: ReadonlySet<string> = new Set(),
  includeHidden = false,
  creatingCollectionParentId: string | null = null,
  sort: WorkspaceSortOptions = { sortBy: 'manual', sortDir: 'asc' },
  maxItemsPerFolder = SIDEBAR_ENTRY_LIMIT,
  unwrapWorkspaceRoot = false,
): SidebarRow[] {
  const activityMap =
    sort.sortBy === 'activity' ? computeFolderActivityMap(folders) : null
  const workspaceRoot = unwrapWorkspaceRoot
    ? findWorkspaceRootFolder(folders)
    : null
  if (workspaceRoot) {
    const rows: SidebarRow[] = []
    if (
      (topLevel && creatingFolderParentId === 'root') ||
      creatingFolderParentId === workspaceRoot.id
    ) {
      const parentId = creatingFolderParentId
      rows.push({
        kind: 'new-folder',
        id: `new-folder:${parentId}`,
        depth: 0,
        parentId,
        ancestors: [],
      })
    }
    if (
      (topLevel && creatingCollectionParentId === 'root') ||
      creatingCollectionParentId === workspaceRoot.id
    ) {
      const parentId = creatingCollectionParentId
      rows.push({
        kind: 'new-collection',
        id: `new-collection:${parentId}`,
        depth: 0,
        parentId,
        ancestors: [],
      })
    }
    const straySiblings = folders.filter((folder) => folder !== workspaceRoot)
    const directChildren = [
      ...workspaceRoot.children.map((child) => shiftFolderDepth(child, -1)),
      ...straySiblings,
    ]
    rows.push(
      ...buildFolderChildRows(
        workspaceRoot,
        directChildren,
        0,
        [],
        creatingFolderParentId,
        creatingCollectionParentId,
        collapsedFolderIds,
        includeHidden,
        false,
        sort,
        activityMap,
        maxItemsPerFolder,
      ),
    )
    return rows
  }
  return buildSidebarRowsFrom(
    sortFoldersForDisplay(folders, sort, activityMap),
    creatingFolderParentId,
    creatingCollectionParentId,
    topLevel,
    collapsedFolderIds,
    includeHidden,
    false,
    sort,
    activityMap,
    maxItemsPerFolder,
    [],
  )
}

function buildFolderChildRows(
  folder: ResolvedFolder,
  children: readonly ResolvedFolder[],
  childDepth: number,
  childAncestors: readonly TreeContainerKind[],
  creatingFolderParentId: string | null,
  creatingCollectionParentId: string | null,
  collapsedFolderIds: ReadonlySet<string>,
  includeHidden: boolean,
  hidden: boolean,
  sort: WorkspaceSortOptions,
  activityMap: ReadonlyMap<string, number> | null,
  maxItemsPerFolder: number,
): SidebarRow[] {
  const rows: SidebarRow[] = []
  const pushShowMore = (remaining: number): void => {
    if (remaining <= 0) return
    rows.push({
      kind: 'show-more',
      id: `show-more:${folder.blockId}`,
      depth: childDepth,
      folder,
      remaining,
      ancestors: childAncestors,
      hidden: hidden || undefined,
    })
  }
  if (sort.sortBy === 'manual') {
    const orderedPages = sortPagesByViewPreference(
      folder.pages,
      sort.viewSortOf?.(folder),
      sort.titleOf,
    )
    const visiblePages =
      maxItemsPerFolder > 0
        ? orderedPages.slice(0, maxItemsPerFolder)
        : orderedPages
    const hiddenPages = orderedPages.length - visiblePages.length
    const visibleChildren =
      maxItemsPerFolder > 0 ? children.slice(0, maxItemsPerFolder) : [...children]
    const hiddenChildren = children.length - visibleChildren.length
    for (const page of visiblePages) {
      rows.push({
        kind: 'page',
        id: page.id,
        depth: childDepth,
        folderId: folder.id,
        page,
        ancestors: childAncestors,
        hidden: hidden || undefined,
      })
    }
    if (hiddenPages > 0 && hiddenChildren === 0) {
      pushShowMore(hiddenPages)
    }
    rows.push(
      ...buildSidebarRowsFrom(
        visibleChildren,
        creatingFolderParentId,
        creatingCollectionParentId,
        false,
        collapsedFolderIds,
        includeHidden,
        hidden,
        sort,
        activityMap,
        maxItemsPerFolder,
        childAncestors,
      ),
    )
    if (hiddenChildren > 0) {
      pushShowMore(hiddenPages + hiddenChildren)
    }
    return rows
  }
  const sortedPages = sortPagesForDisplay(folder.pages, sort)
  const visiblePages =
    maxItemsPerFolder > 0
      ? sortedPages.slice(0, maxItemsPerFolder)
      : sortedPages
  const hiddenPages = sortedPages.length - visiblePages.length
  const sortedChildren = sortFoldersForDisplay(children, sort, activityMap)
  const visibleChildren =
    maxItemsPerFolder > 0
      ? sortedChildren.slice(0, maxItemsPerFolder)
      : sortedChildren
  const hiddenChildren = sortedChildren.length - visibleChildren.length
  const siblings = sortFolderSiblings(
    { ...folder, pages: visiblePages, children: visibleChildren },
    sort,
    activityMap,
  )
  for (const entry of siblings) {
    if (entry.kind === 'page') {
      rows.push({
        kind: 'page',
        id: entry.page.id,
        depth: childDepth,
        folderId: folder.id,
        page: entry.page,
        ancestors: childAncestors,
        hidden: hidden || undefined,
      })
    } else {
      rows.push(
        ...buildSidebarRowsFrom(
          [entry.folder],
          creatingFolderParentId,
          creatingCollectionParentId,
          false,
          collapsedFolderIds,
          includeHidden,
          hidden,
          sort,
          activityMap,
          maxItemsPerFolder,
          childAncestors,
        ),
      )
    }
  }
  pushShowMore(hiddenPages + hiddenChildren)
  return rows
}

function buildSidebarRowsFrom(
  folders: ResolvedFolder[],
  creatingFolderParentId: string | null,
  creatingCollectionParentId: string | null,
  topLevel: boolean,
  collapsedFolderIds: ReadonlySet<string>,
  includeHidden: boolean,
  parentHidden: boolean,
  sort: WorkspaceSortOptions,
  activityMap: ReadonlyMap<string, number> | null,
  maxItemsPerFolder: number,
  ancestors: readonly TreeContainerKind[],
): SidebarRow[] {
  const rows: SidebarRow[] = []
  if (topLevel && creatingFolderParentId === 'root') {
    rows.push({
      kind: 'new-folder',
      id: 'new-folder:root',
      depth: 0,
      parentId: 'root',
      ancestors: [],
    })
  }
  if (topLevel && creatingCollectionParentId === 'root') {
    rows.push({
      kind: 'new-collection',
      id: 'new-collection:root',
      depth: 0,
      parentId: 'root',
      ancestors: [],
    })
  }
  for (const folder of folders) {
    const collection = isCollectionNode(folder)
    const selfKind: TreeContainerKind = collection ? 'collection' : 'folder'
    const childAncestors: readonly TreeContainerKind[] = [
      ...ancestors,
      selfKind,
    ]
    rows.push({
      kind: 'folder',
      id: folder.id,
      depth: folder.depth,
      folder,
      ancestors,
      hidden: parentHidden || undefined,
    })
    if (!collection && creatingFolderParentId === folder.id) {
      rows.push({
        kind: 'new-folder',
        id: `new-folder:${folder.id}`,
        depth: folder.depth + 1,
        parentId: folder.id,
        ancestors: childAncestors,
        hidden: parentHidden || undefined,
      })
    }
    if (!collection && creatingCollectionParentId === folder.id) {
      rows.push({
        kind: 'new-collection',
        id: `new-collection:${folder.id}`,
        depth: folder.depth + 1,
        parentId: folder.id,
        ancestors: childAncestors,
        hidden: parentHidden || undefined,
      })
    }
    const hidden = parentHidden || collapsedFolderIds.has(folder.id)
    if (!includeHidden && hidden) continue
    if (collection) {
      const sortedPages =
        sort.sortBy === 'manual'
          ? sortPagesByViewPreference(
              folder.pages,
              sort.viewSortOf?.(folder),
              sort.titleOf,
            )
          : sortPagesForDisplay(folder.pages, sort)
      const visiblePages =
        maxItemsPerFolder > 0
          ? sortedPages.slice(0, maxItemsPerFolder)
          : sortedPages
      const remaining = sortedPages.length - visiblePages.length
      for (const page of visiblePages) {
        rows.push({
          kind: 'page',
          id: `collection:${folder.blockId}:${page.id}`,
          depth: folder.depth + 1,
          folderId: folder.id,
          page,
          fromCollection: true,
          ancestors: childAncestors,
          hidden: hidden || undefined,
        })
      }
      if (remaining > 0) {
        rows.push({
          kind: 'show-more',
          id: `show-more:${folder.blockId}`,
          depth: folder.depth + 1,
          folder,
          remaining,
          ancestors: childAncestors,
          hidden: hidden || undefined,
        })
      }
      continue
    }
    rows.push(
      ...buildFolderChildRows(
        folder,
        folder.children,
        folder.depth + 1,
        childAncestors,
        creatingFolderParentId,
        creatingCollectionParentId,
        collapsedFolderIds,
        includeHidden,
        hidden,
        sort,
        activityMap,
        maxItemsPerFolder,
      ),
    )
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
