import { moveFolders, placePages } from '@/lib/collab/indexDocument'
import { endInternalDrag } from '@/lib/drag/internalDrag'
import {
  findFolderById,
  type ResolvedFolder,
  topLevelFolderIds,
} from '@/lib/models/workspace/folders'
import type { DocumentId } from '@/lib/models/ids'
import {
  isCollectionNode,
  pageOrderPlacement,
} from '@/lib/models/workspace/indexTree'
import { sidebarDragIds } from '@/lib/drag/sidebarDrag'
import { authState } from '@/lib/app/core/auth.svelte'
import {
  moveFoldersToFolder,
  moveFoldersToRoot,
  movePagesToFolder,
  shownFoldersAt,
} from './sidebarActions.svelte'
import { folderOrder, sidebarSelectionState } from './sidebarSelection.svelte'
import { workspaceIndexState, writeIndex } from './workspaceIndex.svelte'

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
  if (collection && sidebarDragState.dragging.kind === 'pages') {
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
      sidebarDragState.dragging.kind === 'folders'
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
  if (collection && (current.kind === 'pages' || position === 'inside')) {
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
  if (current.kind === 'folders') {
    void reorderFolders(current.ids, folder.id, position === 'after')
  }
}

export function dragOverPage(event: DragEvent, pageId: DocumentId): void {
  if (sidebarDragState.dragging?.kind !== 'pages') return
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
  if (sidebarDragState.dragging?.kind !== 'pages') return
  event.preventDefault()
  const current = sidebarDragState.dragging
  const after = sidebarDragState.dropPosition === 'after'
  endDrag()
  void reorderPages(current.ids, pageId, folderId, after)
}

export function dragOverRoot(event: DragEvent): void {
  if (sidebarDragState.dragging?.kind !== 'folders') return
  event.preventDefault()
  sidebarDragState.dropTargetId = 'root'
  sidebarDragState.dropPosition = 'inside'
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
}

export function dropOnRoot(event: DragEvent): void {
  if (sidebarDragState.dragging?.kind !== 'folders') return
  event.preventDefault()
  const ids = [...sidebarDragState.dragging.ids]
  endDrag()
  void moveFoldersToRoot(ids)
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
    shownFoldersAt(ordered).map((folder) => [folder.id, folder.blockId]),
  )
  const moving = ordered.flatMap((id) => shown.get(id) ?? [])
  if (moving.length === 0) return
  const target = findFolderById(workspaceIndexState.pageTree, targetId)
  if (!target?.blockId) return
  const parentPath = targetId.includes('.')
    ? targetId.slice(0, targetId.lastIndexOf('.'))
    : null
  const parent = parentPath
    ? findFolderById(workspaceIndexState.pageTree, parentPath)
    : null
  if (parentPath !== null && !parent?.blockId) return
  const siblings = parent?.children ?? workspaceIndexState.pageTree
  const movingPaths = new Set(ordered)
  const before = after
    ? (siblings
        .slice(siblings.findIndex((folder) => folder.id === targetId) + 1)
        .find((folder) => !movingPaths.has(folder.id))?.blockId ?? null)
    : target.blockId
  const parentBlockId = parent?.blockId ?? null
  await writeIndex((document) =>
    moveFolders(document, moving, parentBlockId, before),
  )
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
