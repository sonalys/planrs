import { placePages } from '@/lib/collab/indexDocument'
import { endInternalDrag } from '@/lib/drag/internalDrag'
import {
  findFolderById,
  findWorkspaceRootFolder,
  type ResolvedFolder,
  topLevelFolderIds,
} from '@/lib/models/workspace/folders'
import type { DocumentId } from '@/lib/models/ids'
import type { UserFavoriteInput } from '@/lib/models/types'
import {
  isCollectionNode,
  pageOrderPlacement,
} from '@/lib/models/workspace/indexTree'
import { sidebarDragIds } from '@/lib/drag/sidebarDrag'
import { authState } from '@/lib/app/core/auth.svelte'
import { addFavorites } from './favorites.svelte'
import {
  executeFolderMove,
  moveFoldersToFolder,
  moveFoldersToRoot,
  movePagesToFolder,
  shownFoldersAt,
  type ShownFolder,
} from './sidebarActions.svelte'
import { folderOrder, sidebarSelectionState } from './sidebarSelection.svelte'
import { workspaceIndexState, writeIndex } from './workspaceIndex.svelte'
import { folderViewSort } from './viewPreferences.svelte'
import { workspaceSortState } from './workspaceSort.svelte'

class SidebarDragState {
  dragging = $state<
    | { kind: 'pages'; ids: DocumentId[] }
    | { kind: 'folders'; ids: string[] }
    | null
  >(null)
  dropTargetId = $state<string | null>(null)
  dropPosition = $state<'inside' | 'before' | 'after'>('inside')
}

export const sidebarDragState = new SidebarDragState()

export function beginPageDrag(event: DragEvent, pageId: DocumentId): void {
  if (authState.isGuest) return
  const ids = sidebarDragIds(sidebarSelectionState.selectedPageIds, pageId)
  sidebarDragState.dragging = { kind: 'pages', ids }
  sidebarDragState.dropTargetId = null
  if (event.dataTransfer) {
    event.dataTransfer.effectAllowed = 'move'
    event.dataTransfer.setData(
      'text/plain',
      JSON.stringify({ kind: 'pages', ids }),
    )
  }
}

export function beginFolderDrag(event: DragEvent, folderId: string): void {
  if (authState.isGuest) return
  const ids = sidebarDragIds(sidebarSelectionState.selectedFolderIds, folderId)
  sidebarDragState.dragging = { kind: 'folders', ids }
  sidebarDragState.dropTargetId = null
  if (event.dataTransfer) {
    event.dataTransfer.effectAllowed = 'move'
    event.dataTransfer.setData(
      'text/plain',
      JSON.stringify({ kind: 'folders', ids }),
    )
  }
}

export function endDrag(): void {
  sidebarDragState.dragging = null
  sidebarDragState.dropTargetId = null
  sidebarDragState.dropPosition = 'inside'
  endInternalDrag()
}

function dropEdgeAt(event: DragEvent): 'before' | 'inside' | 'after' {
  const element = event.currentTarget as HTMLElement | null
  if (!element) return 'inside'
  const rect = element.getBoundingClientRect()
  if (rect.height <= 0) return 'inside'
  const ratio = (event.clientY - rect.top) / rect.height
  if (ratio < 0.28) return 'before'
  if (ratio > 0.72) return 'after'
  return 'inside'
}

export function dragOverFolder(event: DragEvent, folderId: string): void {
  if (!sidebarDragState.dragging) return
  const target = findFolderById(workspaceIndexState.pageTree, folderId)
  const collection = isCollectionNode(target)
  const manualSort = workspaceSortState.current.sortBy === 'manual'
  if (collection && (sidebarDragState.dragging.kind === 'pages' || !manualSort)) {
    sidebarDragState.dropTargetId = null
    return
  }
  event.preventDefault()
  sidebarDragState.dropTargetId = folderId
  if (collection) {
    const element = event.currentTarget as HTMLElement | null
    const rect = element?.getBoundingClientRect()
    const after =
      rect && rect.height > 0
        ? (event.clientY - rect.top) / rect.height >= 0.5
        : false
    sidebarDragState.dropPosition = after ? 'after' : 'before'
  } else {
    sidebarDragState.dropPosition =
      manualSort && sidebarDragState.dragging.kind === 'folders'
        ? dropEdgeAt(event)
        : 'inside'
  }
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
}

export function dropOnFolder(event: DragEvent, folder: ResolvedFolder): void {
  if (!sidebarDragState.dragging) return
  const collection = isCollectionNode(folder)
  const current = sidebarDragState.dragging
  const position = sidebarDragState.dropPosition
  const manualSort = workspaceSortState.current.sortBy === 'manual'
  if (
    collection &&
    (current.kind === 'pages' || position === 'inside' || !manualSort)
  ) {
    endDrag()
    return
  }
  event.preventDefault()
  endDrag()
  if (position === 'inside') {
    if (current.kind === 'pages') {
      void movePagesToFolder(current.ids, folder)
    } else {
      void moveFoldersToFolder(current.ids, folder.id)
    }
    return
  }
  if (manualSort && current.kind === 'folders') {
    void reorderFolders(current.ids, folder.id, position === 'after')
  }
}

function pageFolderUsesManualOrder(folderId: string | undefined): boolean {
  if (!folderId) return true
  const folder = findFolderById(workspaceIndexState.pageTree, folderId)
  if (!folder) return true
  return folderViewSort(folder).sortBy === 'manual'
}

export function dragOverPage(event: DragEvent, pageId: DocumentId): void {
  if (
    sidebarDragState.dragging?.kind !== 'pages' ||
    workspaceSortState.current.sortBy !== 'manual' ||
    !pageFolderUsesManualOrder(workspaceIndexState.pageFolderMap[pageId])
  ) {
    return
  }
  event.preventDefault()
  sidebarDragState.dropTargetId = pageId
  sidebarDragState.dropPosition =
    dropEdgeAt(event) === 'after' ? 'after' : 'before'
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
}

export function dropOnPage(
  event: DragEvent,
  pageId: DocumentId,
  folderId: string,
): void {
  if (
    sidebarDragState.dragging?.kind !== 'pages' ||
    workspaceSortState.current.sortBy !== 'manual' ||
    !pageFolderUsesManualOrder(folderId)
  ) {
    return
  }
  event.preventDefault()
  const current = sidebarDragState.dragging
  const after = sidebarDragState.dropPosition === 'after'
  endDrag()
  void reorderPages(current.ids, pageId, folderId, after)
}

export function dragOverRoot(event: DragEvent): void {
  const dragging = sidebarDragState.dragging
  if (!dragging) return
  if (
    dragging.kind === 'pages' &&
    !findWorkspaceRootFolder(workspaceIndexState.pageTree)
  ) {
    return
  }
  event.preventDefault()
  sidebarDragState.dropTargetId = 'root'
  sidebarDragState.dropPosition = 'inside'
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
}

export function dropOnRoot(event: DragEvent): void {
  const dragging = sidebarDragState.dragging
  if (!dragging) return
  if (dragging.kind === 'pages') {
    const workspaceRoot = findWorkspaceRootFolder(workspaceIndexState.pageTree)
    if (!workspaceRoot) return
    event.preventDefault()
    const ids = [...dragging.ids]
    endDrag()
    void movePagesToFolder(ids, workspaceRoot)
    return
  }
  event.preventDefault()
  const ids = [...dragging.ids]
  endDrag()
  void moveFoldersToRoot(ids)
}

export function clearSidebarDropTarget(): void {
  sidebarDragState.dropTargetId = null
  sidebarDragState.dropPosition = 'inside'
}

export function dropDraggingIntoFavorites(insertAt?: {
  targetKey: string
  after: boolean
}): void {
  const current = sidebarDragState.dragging
  if (!current) return
  endDrag()
  if (current.kind === 'pages') {
    const entries: UserFavoriteInput[] = current.ids.map((id) => ({
      target_type: 'document',
      target_id: id,
    }))
    void addFavorites(entries, insertAt)
    return
  }
  const entries: UserFavoriteInput[] = []
  for (const folderId of current.ids) {
    const node = findFolderById(workspaceIndexState.pageTree, folderId)
    if (!node) continue
    entries.push({
      target_type: isCollectionNode(node) ? 'collection' : 'folder',
      target_id: node.blockId,
    })
  }
  if (entries.length > 0) {
    void addFavorites(entries, insertAt)
  }
}

async function reorderFolders(
  folderIds: string[],
  targetId: string,
  after: boolean,
): Promise<void> {
  const ids = topLevelFolderIds(folderIds)
  if (ids.length === 0) return
  if (ids.some((id) => targetId === id || targetId.startsWith(`${id}.`))) {
    return
  }
  const visualOrder = folderOrder()
  const ordered = ids.toSorted(
    (left, right) => visualOrder.indexOf(left) - visualOrder.indexOf(right),
  )
  const shown = new Map(
    shownFoldersAt(ordered).map((folder) => [folder.id, folder]),
  )
  const movingFolders: ShownFolder[] = ordered.flatMap((id) => {
    const folder = shown.get(id)
    return folder ? [folder] : []
  })
  if (movingFolders.length === 0) return
  const target = findFolderById(workspaceIndexState.pageTree, targetId)
  if (!target?.blockId) return
  const parentPath = targetId.includes('.')
    ? targetId.slice(0, targetId.lastIndexOf('.'))
    : null
  const parent = parentPath
    ? findFolderById(workspaceIndexState.pageTree, parentPath)
    : null
  if (parentPath !== null && !parent?.blockId) return
  const workspaceRoot = findWorkspaceRootFolder(workspaceIndexState.pageTree)
  if (
    parent === null &&
    workspaceRoot?.blockId &&
    target.id !== workspaceRoot.id
  ) {
    const targetShown: ShownFolder = { ...target, blockId: target.blockId }
    const movingWithoutTarget = movingFolders.filter(
      (folder) => folder.blockId !== target.blockId,
    )
    const orderedIntoWorkspace = after
      ? [targetShown, ...movingWithoutTarget]
      : [...movingWithoutTarget, targetShown]
    await executeFolderMove(
      orderedIntoWorkspace,
      workspaceRoot,
      workspaceRoot.blockId,
      null,
    )
    return
  }
  const siblings = parent?.children ?? workspaceIndexState.pageTree
  const movingPaths = new Set(ordered)
  const before = after
    ? (siblings
        .slice(siblings.findIndex((folder) => folder.id === targetId) + 1)
        .find((folder) => !movingPaths.has(folder.id))?.blockId ?? null)
    : target.blockId
  const parentBlockId = parent?.blockId ?? null
  await executeFolderMove(movingFolders, parent, parentBlockId, before)
}

async function reorderPages(
  pageIds: DocumentId[],
  targetPageId: DocumentId,
  folderId: string,
  after: boolean,
): Promise<void> {
  const folder = findFolderById(workspaceIndexState.pageTree, folderId)
  if (!folder || isCollectionNode(folder)) return
  const moved = pageIds.filter(
    (id) => workspaceIndexState.pageFolderMap[id] !== folderId,
  )
  if (moved.length > 0) {
    await movePagesToFolder(moved, folder)
  }
  const current = findFolderById(workspaceIndexState.pageTree, folderId)
  const targetOrder = current?.pages.map((page) => page.id) ?? []
  if (targetOrder.length === 0) return
  if (!targetOrder.includes(targetPageId)) return
  const moving = targetOrder.filter((id) => pageIds.includes(id))
  const placement = pageOrderPlacement(
    targetOrder,
    workspaceIndexState.indexTree.pageOrder,
    moving,
    targetPageId,
    after,
  )
  if (!placement) return
  await writeIndex((document) =>
    placePages(document, placement.ids, placement.before),
  )
}
