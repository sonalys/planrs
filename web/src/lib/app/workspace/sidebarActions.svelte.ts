import { errorText } from '@/lib/api/wasm'
import {
  forgetInheritedRelationsCache,
  forgetObjectRelationsCache,
} from '@/lib/api/workspaceQueue'
import {
  forgetPages,
  moveFolders,
  removeFolders,
} from '@/lib/collab/indexDocument'
import {
  findFolderById,
  flattenFolders,
  type ResolvedFolder,
  topLevelFolderIds,
} from '@/lib/models/workspace/folders'
import type { DocumentId, FolderKey } from '@/lib/models/ids'
import { removedFolderKeys } from '@/lib/models/workspace/indexTree'
import { authState } from '@/lib/app/core/auth.svelte'
import { connectionState, workspace } from '@/lib/app/core/connection.svelte'
import { requestConfirm } from '@/lib/app/core/dialogs.svelte'
import { pageTitle } from '@/lib/app/core/documents.svelte'
import { noticesState, showNotice } from '@/lib/app/core/notices.svelte'
import { updateDocumentProperties } from '@/lib/app/page/pageProperties.svelte'
import { routingState } from '@/lib/app/core/routing.svelte'
import { sidebarSelectionState } from './sidebarSelection.svelte'
import { deletePageIds, trashPageById, trashPagesByIds } from './trash.svelte'
import {
  cleanupOrphanedPages,
  indexConnected,
  resolvePageTree,
  workspaceIndexState,
  writeIndex,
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

/** A folder the sidebar shows, with the id of its block. */
export type ShownFolder = ResolvedFolder & { blockId: string }

/**
 * FR-INDEX-019: the folders the sidebar shows at these paths (the tree the
 * person acted on), in tree order, each with the block id writes name it by.
 */
export function shownFoldersAt(paths: readonly string[]): ShownFolder[] {
  const wanted = new Set(paths)
  return flattenFolders(workspaceIndexState.pageTree).filter(
    (folder): folder is ShownFolder =>
      wanted.has(folder.id) && typeof folder.blockId === 'string',
  )
}

/**
 * Remove server relation rows and local relation caches for folders that no
 * longer exist. Best-effort: a failed request never blocks the deletion.
 */
async function cleanupRemovedFolderRelations(keys: FolderKey[]): Promise<void> {
  for (const key of keys) {
    forgetObjectRelationsCache('folder', key)
    forgetInheritedRelationsCache('folder', key)
  }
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
    forgetInheritedRelationsCache('folder', key)
  }
}

async function deleteFolder(folder: ResolvedFolder): Promise<void> {
  const isOnlyRoot =
    !folder.id.includes('.') && workspaceIndexState.indexTree.nodes.length === 1
  if (isOnlyRoot) {
    noticesState.editorError = 'At least one folder is required'
    return
  }
  const blockId = folder.blockId
  if (!blockId) return
  // The folder and every folder inside it, by block id (FR-INDEX-016).
  const saved = await writeIndex((document) =>
    removeFolders(document, [blockId]),
  )
  if (saved) {
    // Keys of the removed folders that no folder left in the index has.
    const removedKeys = removedFolderKeys(
      [folder],
      workspaceIndexState.indexTree,
    )
    showNotice(`Folder "${folder.name}" deleted.`)
    await cleanupOrphanedPages(new Set(workspaceIndexState.resolvedPageIds))
    void cleanupRemovedFolderRelations(removedKeys)
  }
}

async function deleteFolders(folderIds: string[]): Promise<void> {
  const ids = topLevelFolderIds(folderIds)
  if (ids.length === 0) return
  const removed = shownFoldersAt(ids)
  sidebarSelectionState.selectedFolderIds = []
  sidebarSelectionState.folderSelectionAnchorId = null
  const saved = await writeIndex((document) =>
    removeFolders(
      document,
      removed.map((folder) => folder.blockId),
    ),
  )
  if (saved) {
    const removedKeys = removedFolderKeys(
      removed,
      workspaceIndexState.indexTree,
    )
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
  // FR-INDEX-021: a page that leaves its folder leaves the page order, so it
  // is ranked by recency in the target (FR-INDEX-007).
  const leaving = pageIds.filter(
    (pageId) => workspaceIndexState.pageFolderMap[pageId] !== target.id,
  )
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
    // The move stands whether or not the index takes this write.
    if (leaving.length > 0 && indexConnected()) {
      await writeIndex((document) => forgetPages(document, leaving))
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
  const target = findFolderById(workspaceIndexState.pageTree, targetId)
  if (!target?.blockId) return
  const targetBlockId = target.blockId
  const moving = shownFoldersAt(ids).map((folder) => folder.blockId)
  sidebarSelectionState.selectedFolderIds = []
  sidebarSelectionState.folderSelectionAnchorId = null
  // Each goes last inside the target (FR-INDEX-016).
  const saved = await writeIndex((document) =>
    moveFolders(document, moving, targetBlockId, null),
  )
  if (saved) {
    showNotice(`Moved ${ids.length} folder${ids.length === 1 ? '' : 's'}.`)
  }
}

export async function moveFoldersToRoot(folderIds: string[]): Promise<void> {
  const ids = topLevelFolderIds(folderIds)
  if (ids.length === 0) return
  // A folder at the top level already stays where it is.
  const moving = shownFoldersAt(ids.filter((id) => id.includes('.'))).map(
    (folder) => folder.blockId,
  )
  const moved = moving.length
  if (moved === 0) return
  sidebarSelectionState.selectedFolderIds = []
  sidebarSelectionState.folderSelectionAnchorId = null
  const saved = await writeIndex((document) =>
    moveFolders(document, moving, null, null),
  )
  if (saved) {
    showNotice(
      `Moved ${moved} folder${moved === 1 ? '' : 's'} to the top level.`,
    )
  }
}
