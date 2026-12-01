import { errorText } from '@/lib/api/wasm'
import { forgetObjectRelationsCache } from '@/lib/api/workspaceQueue'
import {
  findFolderById,
  type ResolvedFolder,
  sortPathsDescending,
  topLevelFolderIds,
} from '@/lib/models/folders'
import type { DocumentId, FolderKey } from '@/lib/models/ids'
import {
  cloneTree,
  findNodeAtPath,
  findParentNode,
  type IndexNode,
  removedFolderKeys,
  removeNodeAtPath,
} from '@/lib/models/indexTree'
import { authState } from './auth.svelte'
import { connectionState, workspace } from './connection.svelte'
import { requestConfirm } from './dialogs.svelte'
import { pageTitle } from './documents.svelte'
import { noticesState, showNotice } from './notices.svelte'
import { updateDocumentProperties } from './pageProperties.svelte'
import { routingState } from './routing.svelte'
import { sidebarSelectionState } from './sidebarSelection.svelte'
import { deletePageIds, trashPageById, trashPagesByIds } from './trash.svelte'
import {
  cleanupOrphanedPages,
  resolvePageTree,
  saveTree,
  workspaceIndexState,
} from './workspaceIndex.svelte'

class SidebarActionsState {
  bulkBusy = $state(false)
}

export const sidebarActionsState = new SidebarActionsState()

export function confirmTrashPage(id: DocumentId): void {
  requestConfirm({
    title: 'Move page to trash?',
    message: `"${pageTitle(id)}" will be moved to Trash. Trashed pages are permanently deleted after 30 days.`,
    confirmLabel: 'Move to trash',
    action: () => trashPageById(id),
  })
}

export function confirmTrashPages(ids: DocumentId[]): void {
  const unique = [...new Set(ids)]
  if (unique.length === 0) return
  requestConfirm({
    title: `Move ${unique.length} page${
      unique.length === 1 ? '' : 's'
    } to trash?`,
    message:
      'The selected pages will be moved to Trash. Trashed pages are permanently deleted after 30 days.',
    confirmLabel: 'Move to trash',
    action: () => trashPagesByIds(unique),
  })
}

export function confirmDeleteFolder(folder: ResolvedFolder): void {
  if (
    !folder.id.includes('.') &&
    workspaceIndexState.indexTree.nodes.length === 1
  ) {
    noticesState.editorError = 'At least one folder is required'
    return
  }
  requestConfirm({
    title: `Delete folder "${folder.name}"?`,
    message:
      'Its sub-folders will be removed too. Pages that no longer match any folder will be moved to Trash.',
    confirmLabel: 'Delete folder',
    action: () => deleteFolder(folder),
  })
}

export function confirmDeleteFolders(folderIds: string[]): void {
  const ids = topLevelFolderIds(folderIds)
  if (ids.length === 0) return
  const roots = ids.filter((id) => !id.includes('.'))
  if (roots.length === workspaceIndexState.indexTree.nodes.length) {
    noticesState.editorError = 'At least one folder is required'
    return
  }
  requestConfirm({
    title: `Delete ${ids.length} folder${ids.length === 1 ? '' : 's'}?`,
    message:
      'Their sub-folders will be removed too. Pages that no longer match any folder will be moved to Trash.',
    confirmLabel: 'Delete folders',
    action: () => deleteFolders(ids),
  })
}

export function confirmDeleteSelection(): void {
  const pages = [...sidebarSelectionState.selectedPageIds]
  const folders = topLevelFolderIds(sidebarSelectionState.selectedFolderIds)
  if (pages.length === 0 && folders.length === 0) return
  const roots = folders.filter((id) => !id.includes('.'))
  if (
    folders.length > 0 &&
    roots.length === workspaceIndexState.indexTree.nodes.length
  ) {
    noticesState.editorError = 'At least one folder is required'
    return
  }
  const parts: string[] = []
  if (pages.length > 0) {
    parts.push(`${pages.length} page${pages.length === 1 ? '' : 's'}`)
  }
  if (folders.length > 0) {
    parts.push(`${folders.length} folder${folders.length === 1 ? '' : 's'}`)
  }
  requestConfirm({
    title:
      folders.length > 0
        ? 'Delete selected items?'
        : `Move ${parts.join(' and ')} to trash?`,
    message:
      folders.length > 0
        ? `${parts.join(
            ' and ',
          )} will be removed. Pages inside deleted folders will move to Trash.`
        : `${parts.join(
            ' and ',
          )} will be moved to Trash. Trashed pages are permanently deleted after 30 days.`,
    confirmLabel: folders.length > 0 ? 'Delete' : 'Move to trash',
    action: async () => {
      if (pages.length > 0) await deletePageIds(pages)
      if (folders.length > 0) await deleteFolders(folders)
    },
  })
}

/**
 * Folder keys covered by removed subtrees, minus any key still present in
 * the saved tree. Duplicated filters elsewhere in the tree keep their key.
 */

/**
 * Remove server relation rows and local relation caches for folders that no
 * longer exist. Best-effort: a failed request never blocks the deletion.
 */
async function cleanupRemovedFolderRelations(keys: FolderKey[]): Promise<void> {
  for (const key of keys) forgetObjectRelationsCache('folder', key)
  if (keys.length === 0 || !authState.isAdmin || !connectionState.networkOnline)
    return
  for (const key of keys) {
    try {
      const relations = await workspace.objectRelations('folder', key)
      for (const relation of relations) {
        try {
          await workspace.deleteRelation(relation.subject_id, 'folder', key)
        } catch {
          // A stale relation row must not block the folder deletion.
        }
      }
    } catch {
      // Offline or already gone; the local cache was cleared above.
    }
    // objectRelations() re-caches the snapshot it just fetched.
    forgetObjectRelationsCache('folder', key)
  }
}

async function deleteFolder(folder: ResolvedFolder): Promise<void> {
  const isOnlyRoot =
    !folder.id.includes('.') && workspaceIndexState.indexTree.nodes.length === 1
  if (isOnlyRoot) {
    noticesState.editorError = 'At least one folder is required'
    return
  }
  const tree = cloneTree(workspaceIndexState.indexTree)
  const removed = removeNodeAtPath(tree.nodes, folder.id)
  if (!removed) return
  const removedKeys = removedFolderKeys([removed], tree)
  const saved = await saveTree(tree)
  if (saved) {
    showNotice(`Folder "${folder.name}" deleted.`)
    await cleanupOrphanedPages(new Set(workspaceIndexState.resolvedPageIds))
    void cleanupRemovedFolderRelations(removedKeys)
  }
}

async function deleteFolders(folderIds: string[]): Promise<void> {
  const ids = topLevelFolderIds(folderIds)
  if (ids.length === 0) return
  const tree = cloneTree(workspaceIndexState.indexTree)
  const removed: IndexNode[] = []
  for (const id of sortPathsDescending(ids)) {
    const node = removeNodeAtPath(tree.nodes, id)
    if (node) removed.push(node)
  }
  const removedKeys = removedFolderKeys(removed, tree)
  sidebarSelectionState.selectedFolderIds = []
  sidebarSelectionState.folderSelectionAnchorId = null
  const saved = await saveTree(tree)
  if (saved) {
    showNotice(
      `Deleted ${ids.length} folder${
        ids.length === 1 ? '' : 's'
      }. Pages inside may have moved to Trash.`,
    )
    await cleanupOrphanedPages(new Set(workspaceIndexState.resolvedPageIds))
    void cleanupRemovedFolderRelations(removedKeys)
  }
}

export async function movePagesToFolder(
  pageIds: DocumentId[],
  target: ResolvedFolder,
): Promise<void> {
  if (pageIds.length === 0 || Object.keys(target.filter).length === 0) return
  sidebarActionsState.bulkBusy = true
  noticesState.editorError = ''
  try {
    for (const pageId of pageIds) {
      const sourceFilter =
        findFolderById(
          workspaceIndexState.pageTree,
          workspaceIndexState.pageFolderMap[pageId] ?? '',
        )?.filter ?? {}
      const updates: Record<string, unknown> = {}
      for (const key of Object.keys(sourceFilter)) {
        if (!(key in target.filter)) updates[key] = null
      }
      Object.assign(updates, target.filter)
      await updateDocumentProperties(pageId, updates)
    }
    routingState.selectedFolderId = target.id
    sidebarSelectionState.selectedPageIds = []
    sidebarSelectionState.selectionAnchorId = null
    await resolvePageTree()
    showNotice(
      `Moved ${pageIds.length} page${
        pageIds.length === 1 ? '' : 's'
      } to ${target.name}.`,
    )
  } catch (error) {
    noticesState.editorError = errorText(error)
  } finally {
    sidebarActionsState.bulkBusy = false
  }
}

export async function moveFoldersToFolder(
  folderIds: string[],
  targetId: string,
): Promise<void> {
  const ids = topLevelFolderIds(folderIds)
  if (ids.length === 0) return
  if (ids.some((id) => targetId === id || targetId.startsWith(`${id}.`))) {
    return
  }
  const tree = cloneTree(workspaceIndexState.indexTree)
  const targetNode = findNodeAtPath(tree.nodes, targetId)
  if (!targetNode) return
  targetNode.children = targetNode.children ?? []
  for (const id of sortPathsDescending(ids)) {
    const sourceFound = findParentNode(tree.nodes, id)
    if (!sourceFound) continue
    const sourceNode = sourceFound.parentArray.splice(sourceFound.index, 1)[0]
    if (sourceNode) targetNode.children.push(sourceNode)
  }
  sidebarSelectionState.selectedFolderIds = []
  sidebarSelectionState.folderSelectionAnchorId = null
  const saved = await saveTree(tree)
  if (saved) {
    showNotice(`Moved ${ids.length} folder${ids.length === 1 ? '' : 's'}.`)
  }
}

export async function moveFoldersToRoot(folderIds: string[]): Promise<void> {
  const ids = topLevelFolderIds(folderIds)
  if (ids.length === 0) return
  const tree = cloneTree(workspaceIndexState.indexTree)
  let moved = 0
  for (const id of sortPathsDescending(ids)) {
    const found = findParentNode(tree.nodes, id)
    if (!found || found.parentArray === tree.nodes) continue
    const sourceNode = found.parentArray.splice(found.index, 1)[0]
    if (!sourceNode) continue
    tree.nodes.push(sourceNode)
    moved += 1
  }
  if (moved === 0) return
  sidebarSelectionState.selectedFolderIds = []
  sidebarSelectionState.folderSelectionAnchorId = null
  const saved = await saveTree(tree)
  if (saved) {
    showNotice(
      `Moved ${moved} folder${moved === 1 ? '' : 's'} to the top level.`,
    )
  }
}
