import { errorText } from '@/lib/api/wasm'
import {
  forgetInheritedRelationsCache,
  forgetObjectRelationsCache,
} from '@/lib/api/workspaceQueue'
import {
  forgetPages,
  moveFolders,
  removeFolders,
  updateFolder,
} from '@/lib/collab/indexDocument'
import {
  findFolderById,
  findWorkspaceRootFolder,
  flattenFolders,
  type ResolvedFolder,
  topLevelFolderIds,
} from '@/lib/models/workspace/folders'
import {
  WORKSPACE_FOLDER_KEY,
  type DocumentId,
  type FolderKey,
} from '@/lib/models/ids'
import {
  isCollectionNode,
  removedFolderKeys,
} from '@/lib/models/workspace/indexTree'
import {
  rebaseFolderSubtreeKeys,
  validateFolderMoveCompatibility,
} from '@/lib/models/workspace/propertySchemas'
import {
  canWriteFolderKey,
  canWriteReference,
} from '@/lib/app/core/access.svelte'
import { authState } from '@/lib/app/core/auth.svelte'
import { connectionState, workspace } from '@/lib/app/core/connection.svelte'
import { requestConfirm } from '@/lib/app/core/dialogs.svelte'
import { pageTitle } from '@/lib/app/core/documents.svelte'
import { noticesState, showNotice } from '@/lib/app/core/notices.svelte'
import { updateDocumentProperties } from '@/lib/app/page/pageProperties.svelte'
import { routingState } from '@/lib/app/core/routing.svelte'
import { propertySchemasState } from './propertySchemas.svelte'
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

function isWorkspaceRoot(folder: ResolvedFolder): boolean {
  return (
    !isCollectionNode(folder) && folder.filter.folder === WORKSPACE_FOLDER_KEY
  )
}

function remainingTopLevelFoldersAfter(
  removingRootPaths: readonly string[],
): number {
  const removing = new Set(removingRootPaths)
  return workspaceIndexState.pageTree.filter(
    (node) => !isCollectionNode(node) && !removing.has(node.id),
  ).length
}

export function confirmDeleteFolder(folder: ResolvedFolder): void {
  if (isCollectionNode(folder)) {
    requestConfirm({
      title: `Delete collection "${folder.name}"?`,
      message:
        'This only removes the collection and its filter rules. Matching pages will remain in their folders.',
      confirmLabel: 'Delete collection',
      action: () => deleteFolder(folder),
    })
    return
  }
  if (
    isWorkspaceRoot(folder) ||
    (!folder.id.includes('.') &&
      remainingTopLevelFoldersAfter([folder.id]) === 0)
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
  const targets = shownFoldersAt(ids)
  const roots = ids.filter((id) => !id.includes('.'))
  if (
    targets.some(isWorkspaceRoot) ||
    (roots.length > 0 && remainingTopLevelFoldersAfter(roots) === 0)
  ) {
    noticesState.editorError = 'At least one folder is required'
    return
  }
  const allCollections =
    targets.length > 0 && targets.every((node) => isCollectionNode(node))
  requestConfirm({
    title: allCollections
      ? `Delete ${ids.length} collection${ids.length === 1 ? '' : 's'}?`
      : `Delete ${ids.length} folder${ids.length === 1 ? '' : 's'}?`,
    message: allCollections
      ? 'This only removes the collections and their filter rules. Matching pages will remain in their folders.'
      : 'Their sub-folders will be removed too. Pages that no longer match any folder will be moved to Trash.',
    confirmLabel: allCollections ? 'Delete collections' : 'Delete folders',
    action: () => deleteFolders(ids),
  })
}

export function confirmDeleteSelection(): void {
  const pages = [...sidebarSelectionState.selectedPageIds]
  const folders = topLevelFolderIds(sidebarSelectionState.selectedFolderIds)
  if (pages.length === 0 && folders.length === 0) return
  const roots = folders.filter((id) => !id.includes('.'))
  if (
    shownFoldersAt(folders).some(isWorkspaceRoot) ||
    (roots.length > 0 && remainingTopLevelFoldersAfter(roots) === 0)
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

export type ShownFolder = ResolvedFolder & { blockId: string }

export function shownFoldersAt(paths: readonly string[]): ShownFolder[] {
  const wanted = new Set(paths)
  return flattenFolders(workspaceIndexState.pageTree).filter(
    (folder): folder is ShownFolder =>
      wanted.has(folder.id) && typeof folder.blockId === 'string',
  )
}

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
        }
      }
    } catch {
    }
    forgetObjectRelationsCache('folder', key)
    forgetInheritedRelationsCache('folder', key)
  }
}

async function deleteFolder(folder: ResolvedFolder): Promise<void> {
  const collection = isCollectionNode(folder)
  if (
    isWorkspaceRoot(folder) ||
    (!collection &&
      !folder.id.includes('.') &&
      remainingTopLevelFoldersAfter([folder.id]) === 0)
  ) {
    noticesState.editorError = 'At least one folder is required'
    return
  }
  const blockId = folder.blockId
  if (!blockId) return
  const saved = await writeIndex((document) =>
    removeFolders(document, [blockId]),
  )
  if (saved) {
    if (collection) {
      showNotice(`Collection "${folder.name}" deleted.`)
      return
    }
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
  const hasRealFolders = removed.some((node) => !isCollectionNode(node))
  sidebarSelectionState.selectedFolderIds = []
  sidebarSelectionState.folderSelectionAnchorId = null
  const saved = await writeIndex((document) =>
    removeFolders(
      document,
      removed.map((folder) => folder.blockId),
    ),
  )
  if (saved) {
    if (!hasRealFolders) {
      showNotice(
        `Deleted ${ids.length} collection${ids.length === 1 ? '' : 's'}.`,
      )
      return
    }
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
  if (
    pageIds.length === 0 ||
    isCollectionNode(target) ||
    Object.keys(target.filter).length === 0
  ) {
    return
  }
  const targetFolderKey = target.filter.folder
  if (!canWriteFolderKey(targetFolderKey)) {
    noticesState.editorError = `You do not have write access to ${target.name}.`
    return
  }
  if (pageIds.some((pageId) => !canWriteReference(pageId))) {
    noticesState.editorError =
      'You need write access to every page being moved.'
    return
  }
  sidebarActionsState.bulkBusy = true
  noticesState.editorError = ''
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

function parentFolderKeyByBlockId(
  folders: readonly ResolvedFolder[],
): Map<string, string | null> {
  const parents = new Map<string, string | null>()
  const visit = (
    nodes: readonly ResolvedFolder[],
    parentKey: string | null,
  ): void => {
    for (const node of nodes) {
      parents.set(node.blockId, parentKey)
      if (!isCollectionNode(node)) {
        visit(node.children, node.filter.folder ?? parentKey)
      }
    }
  }
  visit(folders, null)
  return parents
}

export async function executeFolderMove(
  movingFolders: readonly ShownFolder[],
  targetParent: ResolvedFolder | null,
  targetParentBlockId: string | null,
  beforeBlockId: string | null,
): Promise<boolean> {
  if (movingFolders.length === 0) return false
  const oldParents = parentFolderKeyByBlockId(workspaceIndexState.pageTree)
  const targetParentKey =
    targetParent?.filter.folder ??
    findWorkspaceRootFolder(workspaceIndexState.pageTree)?.filter.folder ??
    WORKSPACE_FOLDER_KEY
  const check = validateFolderMoveCompatibility(
    movingFolders,
    oldParents,
    targetParentKey,
    propertySchemasState.records,
  )
  if (!check.ok) {
    noticesState.editorError = check.error
    return false
  }
  const normalizedTarget = targetParentKey.trim().replace(/^\/+|\/+$/g, '')
  const reparenting = movingFolders.filter((folder) => {
    if (isCollectionNode(folder)) return false
    const oldParent =
      (oldParents.get(folder.blockId) ?? WORKSPACE_FOLDER_KEY)
        .trim()
        .replace(/^\/+|\/+$/g, '') || WORKSPACE_FOLDER_KEY
    return oldParent !== normalizedTarget
  })

  const blockUpdates: Array<{
    blockId: string
    filter: Record<string, string>
  }> = []
  const pageMoves: Array<{ pageId: DocumentId; folderKey: string }> = []
  for (const folder of reparenting) {
    const plan = rebaseFolderSubtreeKeys(folder, targetParentKey)
    if (!plan.ok) {
      noticesState.editorError = plan.error
      return false
    }
    blockUpdates.push(...plan.plan.blockUpdates)
    pageMoves.push(...plan.plan.pageMoves)
  }

  if (pageMoves.length > 0) {
    if (!canWriteFolderKey(targetParentKey)) {
      noticesState.editorError = `You do not have write access to ${targetParent?.name ?? 'the target folder'}.`
      return false
    }
    if (pageMoves.some(({ pageId }) => !canWriteReference(pageId))) {
      noticesState.editorError =
        'You need write access to every page inside the folder being moved.'
      return false
    }
    sidebarActionsState.bulkBusy = true
    noticesState.editorError = ''
    try {
      for (const { pageId, folderKey } of pageMoves) {
        await updateDocumentProperties(pageId, { folder: folderKey })
      }
    } catch (error) {
      noticesState.editorError = errorText(error)
      return false
    } finally {
      sidebarActionsState.bulkBusy = false
    }
  }

  const movingBlockIds = movingFolders.map((folder) => folder.blockId)
  const saved = await writeIndex((document) => [
    ...moveFolders(document, movingBlockIds, targetParentBlockId, beforeBlockId),
    ...blockUpdates.flatMap(({ blockId, filter }) =>
      updateFolder(document, blockId, { filter }),
    ),
  ])
  if (saved && pageMoves.length > 0) {
    await resolvePageTree()
  }
  return saved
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
  if (!target?.blockId || isCollectionNode(target)) return
  const targetBlockId = target.blockId
  const moving = shownFoldersAt(ids)
  if (moving.length === 0) return
  const saved = await executeFolderMove(moving, target, targetBlockId, null)
  if (saved) {
    sidebarSelectionState.selectedFolderIds = []
    sidebarSelectionState.folderSelectionAnchorId = null
    showNotice(`Moved ${moving.length} folder${moving.length === 1 ? '' : 's'}.`)
  }
}

export async function moveFoldersToRoot(folderIds: string[]): Promise<void> {
  const ids = topLevelFolderIds(folderIds)
  if (ids.length === 0) return
  const workspaceRoot = findWorkspaceRootFolder(workspaceIndexState.pageTree)
  if (workspaceRoot?.blockId) {
    const directChildIds = new Set(
      workspaceRoot.children.map((child) => child.id),
    )
    const moving = shownFoldersAt(
      ids.filter(
        (id) =>
          id !== workspaceRoot.id &&
          !workspaceRoot.id.startsWith(`${id}.`) &&
          !directChildIds.has(id),
      ),
    )
    const moved = moving.length
    if (moved === 0) return
    const saved = await executeFolderMove(
      moving,
      workspaceRoot,
      workspaceRoot.blockId,
      null,
    )
    if (saved) {
      sidebarSelectionState.selectedFolderIds = []
      sidebarSelectionState.folderSelectionAnchorId = null
      showNotice(
        `Moved ${moved} folder${moved === 1 ? '' : 's'} to ${workspaceRoot.name}.`,
      )
    }
    return
  }
  const moving = shownFoldersAt(ids.filter((id) => id.includes('.')))
  const moved = moving.length
  if (moved === 0) return
  const saved = await executeFolderMove(moving, null, null, null)
  if (saved) {
    sidebarSelectionState.selectedFolderIds = []
    sidebarSelectionState.folderSelectionAnchorId = null
    showNotice(
      `Moved ${moved} folder${moved === 1 ? '' : 's'} to the top level.`,
    )
  }
}
