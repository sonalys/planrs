import { loadedCopy } from '@/lib/api/pageDeclaration'
import { readPageState } from '@/lib/api/documentSockets'
import { errorText, parseSnapshot } from '@/lib/api/wasm'
import { addFolders, type NewFolder } from '@/lib/collab/indexDocument'
import { planDeepClone } from '@/lib/collab/deepClone'
import {
  copyFolderFilter,
  findFolderById,
  type ResolvedFolder,
  topLevelFolderIds,
} from '@/lib/models/workspace/folders'
import { type DocumentId, newDocumentId } from '@/lib/models/ids'
import { newFolderBlock } from '@/lib/models/workspace/indexTree'
import { tableInsideCellValues } from '@/lib/models/page/tableView'
import {
  canCreateFolderKey,
  canCreateInPageFolder,
} from '@/lib/app/core/access.svelte'
import { authState } from '@/lib/app/core/auth.svelte'
import { workspace } from '@/lib/app/core/connection.svelte'
import { documentsState } from '@/lib/app/core/documents.svelte'
import { IMAGE_SHARE_WARNING, shareImagesWith } from '@/lib/app/page/imageUpload.svelte'
import { propertyLinkImages, shareLinkImagesWith } from '@/lib/app/page/linkPreviews'
import { noticesState, showNotice } from '@/lib/app/core/notices.svelte'
import { sidebarActionsState } from './sidebarActions.svelte'
import { sidebarSelectionState } from './sidebarSelection.svelte'
import { documentParent } from '@/lib/app/page/tableRows.svelte'
import {
  resolvePageTree,
  workspaceIndexState,
  writeIndex,
} from './workspaceIndex.svelte'

export function canDuplicateSelection(): boolean {
  const folders = topLevelFolderIds(sidebarSelectionState.selectedFolderIds)
  if (folders.length > 0 && !authState.isAdmin) return false
  const pages = sidebarSelectionState.selectedPageIds.filter((id) => {
    const folderPath = workspaceIndexState.pageFolderMap[id]
    if (!folderPath) return true
    return !folders.some(
      (folder) => folderPath === folder || folderPath.startsWith(`${folder}.`),
    )
  })
  return pages.every(canCreateInPageFolder)
}

/**
 * Duplicate one page. Resolves to whether the copy's readers can read every
 * image it shows (FR-IMAGE-023).
 */
async function duplicatePage(
  id: DocumentId,
  propertiesOverride?: Record<string, unknown>,
): Promise<boolean> {
  const source = documentsState.documents.find((document) => document.id === id)
  if (!source) throw new Error('The source page is not loaded')
  const sourceFolder =
    typeof source.properties?.folder === 'string'
      ? source.properties.folder
      : null
  const targetFolder =
    typeof propertiesOverride?.folder === 'string'
      ? propertiesOverride.folder
      : sourceFolder
  if (targetFolder ? !canCreateFolderKey(targetFolder) : !authState.isAdmin) {
    throw new Error(
      targetFolder
        ? `You do not have permission to create pages in ${targetFolder}.`
        : 'You do not have permission to create pages at the workspace root.',
    )
  }
  const state = await readPageState(id)
  const sourceDocument = loadedCopy(state, id)
  const sourceSnapshot = parseSnapshot(sourceDocument)
  const sourceTitle =
    typeof sourceSnapshot.properties.title === 'string'
      ? sourceSnapshot.properties.title
      : (documentsState.pageTitles[id] ?? '📄 Untitled')
  const baseTitle = sourceTitle.trim() || '📄 Untitled'
  const copyTitle = `${baseTitle} copy`
  // FR-DOC-011: copy the page with the documents that are only parts of it,
  // as one all-or-nothing batch, whether or not the user may edit it.
  // Cloning goes through the server, so every copy keeps its source's
  // author and grants (DR-0016).
  const plan = await planDeepClone({
    rootId: id,
    rootProperties: { ...(propertiesOverride ?? {}) },
    ...(copyTitle !== sourceTitle ? { rootTitle: copyTitle } : {}),
    state: (documentId) =>
      documentId === id
        ? Promise.resolve(state)
        : readPageState(documentId).catch(() => null),
    // A lookup that fails rejects, and the duplication with it: guessing
    // "not a part" would leave the copy sharing entries with the original.
    parentOf: documentParent,
    newId: newDocumentId,
  })
  if (!plan) {
    throw new Error('The page or one of its parts could not be read')
  }
  const created = await workspace.applyDocumentBatch(plan.operations)
  const createdIds = new Set(created.map((document) => document.id))
  documentsState.documents = [
    ...created,
    ...documentsState.documents.filter(
      (document) => !createdIds.has(document.id),
    ),
  ]
  documentsState.pageTitles = {
    ...documentsState.pageTitles,
    [plan.rootId]: copyTitle || '📄 Untitled',
  }
  // FR-PROP-071, FR-TABLE-109: each copy's readers may read the thumbnails of
  // the links in the properties and table row cells copied from its source.
  const linksShared = await Promise.all(
    plan.operations.map(async (operation) => {
      const sourceId = operation.sourceId
      if (!sourceId) return true
      let properties: Record<string, unknown> = sourceSnapshot.properties
      if (sourceId === id) {
        properties = {
          ...sourceSnapshot.properties,
          ...tableInsideCellValues(sourceSnapshot.inside),
        }
      } else {
        const part = await readPageState(sourceId).catch(() => null)
        if (!part) return true
        const document = loadedCopy(part, sourceId)
        properties = parseSnapshot(document).properties
      }
      return shareLinkImagesWith(propertyLinkImages(properties), operation.id)
    }),
  )
  // FR-IMAGE-023: the copy's readers may read the images its blocks show.
  // The blocks come from a stored page: only valid blob ids are sent.
  const imagesShared = await shareImagesWith(
    sourceSnapshot.blocks ?? [],
    plan.rootId,
  )
  return imagesShared && linksShared.every(Boolean)
}

/**
 * The notice for a finished duplication: `done`, followed by the warning
 * that some images may not be visible when a reference could not be added
 * (FR-IMAGE-023), so neither replaces the other.
 */
function showDuplicated(done: string, imagesShared: boolean): void {
  if (imagesShared) showNotice(done)
  else showNotice(`${done} ${IMAGE_SHARE_WARNING}`, 'warning')
}

export async function duplicatePages(ids: DocumentId[]): Promise<void> {
  const unique = [...new Set(ids)]
  if (unique.length === 0) return
  sidebarActionsState.bulkBusy = true
  noticesState.editorError = ''
  try {
    let copied = 0
    let imagesShared = true
    for (const id of unique) {
      try {
        if (!(await duplicatePage(id))) imagesShared = false
        copied += 1
      } catch (error) {
        noticesState.editorError = errorText(error)
      }
    }
    sidebarSelectionState.selectedPageIds = []
    sidebarSelectionState.selectionAnchorId = null
    await resolvePageTree(true)
    if (copied > 0) {
      showDuplicated(
        `Duplicated ${copied} page${copied === 1 ? '' : 's'}.`,
        imagesShared,
      )
    }
  } finally {
    sidebarActionsState.bulkBusy = false
  }
}

/**
 * Copies a folder's pages and the folders inside it, and collects the new
 * folders' blocks in `added`, each after the folder it goes in, for one
 * write to the index.
 */
async function cloneFolderSubtree(
  source: ResolvedFolder,
  parent: { blockId: string | null; filter: Record<string, string> },
  name: string,
  added: NewFolder[],
): Promise<boolean> {
  const block = newFolderBlock(parent.filter, name, source.icon)
  added.push({ block, parent: parent.blockId })
  let imagesShared = true
  for (const page of source.pages) {
    const shared = await duplicatePage(
      page.id,
      copyFolderFilter(source.filter, block.filter),
    )
    if (!shared) imagesShared = false
  }
  for (const child of source.children) {
    const shared = await cloneFolderSubtree(
      child,
      { blockId: block.id, filter: block.filter },
      child.name,
      added,
    )
    if (!shared) imagesShared = false
  }
  return imagesShared
}

export async function duplicateFolders(folderIds: string[]): Promise<void> {
  const ids = topLevelFolderIds(folderIds)
  if (ids.length === 0) return
  sidebarActionsState.bulkBusy = true
  noticesState.editorError = ''
  try {
    const added: NewFolder[] = []
    let copied = 0
    let imagesShared = true
    for (const id of ids) {
      const source = findFolderById(workspaceIndexState.pageTree, id)
      if (!source) continue
      // FR-INDEX-019: the copy goes last in the folder the person saw the
      // source in, named by its block id; at the top level without one.
      const parentPath = id.includes('.')
        ? id.slice(0, id.lastIndexOf('.'))
        : ''
      const parentFolder = parentPath
        ? findFolderById(workspaceIndexState.pageTree, parentPath)
        : null
      const parent = parentFolder?.blockId
        ? { blockId: parentFolder.blockId, filter: parentFolder.filter }
        : { blockId: null, filter: {} }
      const shared = await cloneFolderSubtree(
        source,
        parent,
        `${source.name} copy`,
        added,
      )
      if (!shared) imagesShared = false
      copied += 1
    }
    if (copied === 0) return
    sidebarSelectionState.selectedFolderIds = []
    sidebarSelectionState.folderSelectionAnchorId = null
    await writeIndex((document) => addFolders(document, added))
    showDuplicated(
      `Duplicated ${copied} folder${copied === 1 ? '' : 's'}.`,
      imagesShared,
    )
  } catch (error) {
    noticesState.editorError = errorText(error)
  } finally {
    sidebarActionsState.bulkBusy = false
  }
}

export async function duplicateSelection(): Promise<void> {
  const folders = topLevelFolderIds(sidebarSelectionState.selectedFolderIds)
  const pages = sidebarSelectionState.selectedPageIds.filter((id) => {
    const folderPath = workspaceIndexState.pageFolderMap[id]
    if (!folderPath) return true
    return !folders.some(
      (folder) => folderPath === folder || folderPath.startsWith(`${folder}.`),
    )
  })
  if (pages.length) await duplicatePages(pages)
  if (folders.length) await duplicateFolders(folders)
  sidebarSelectionState.selectedPageIds = []
  sidebarSelectionState.selectionAnchorId = null
  sidebarSelectionState.selectedFolderIds = []
  sidebarSelectionState.folderSelectionAnchorId = null
}
