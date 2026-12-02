import { readPageState } from '@/lib/api/documentSockets'
import { errorText, parseSnapshot, WasmCrdtDocument } from '@/lib/api/wasm'
import { planDeepClone } from '@/lib/models/deepClone'
import {
  copyFolderFilter,
  findFolderById,
  type ResolvedFolder,
  topLevelFolderIds,
} from '@/lib/models/folders'
import { type DocumentId, newDocumentId } from '@/lib/models/ids'
import {
  cloneTree,
  findNodeAtPath,
  type IndexNode,
  nextFolderKey,
} from '@/lib/models/indexTree'
import { canCreateFolderKey } from './access.svelte'
import { authState } from './auth.svelte'
import { workspace } from './connection.svelte'
import { documentsState } from './documents.svelte'
import { IMAGE_SHARE_WARNING, shareImagesWith } from './imageUpload.svelte'
import { propertyLinkImages, shareLinkImagesWith } from './linkPreviews.svelte'
import { noticesState, showNotice } from './notices.svelte'
import { sidebarActionsState } from './sidebarActions.svelte'
import { sidebarSelectionState } from './sidebarSelection.svelte'
import { documentParent } from './tableRows.svelte'
import {
  resolvePageTree,
  saveTree,
  workspaceIndexState,
} from './workspaceIndex.svelte'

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
  const sourceDocument = new WasmCrdtDocument()
  sourceDocument.loadSnapshot(state)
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
  // FR-PROP-071: each copy's readers may read the thumbnails of the links in
  // the properties it copied from its source.
  const linksShared = await Promise.all(
    plan.operations.map(async (operation) => {
      const sourceId = operation.sourceId
      if (!sourceId) return true
      let properties = sourceSnapshot.properties
      if (sourceId !== id) {
        const part = await readPageState(sourceId).catch(() => null)
        if (!part) return true
        const document = new WasmCrdtDocument()
        document.loadSnapshot(part)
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

async function cloneFolderSubtree(
  source: ResolvedFolder,
  parentArray: IndexNode[],
  parentFilter: Record<string, string>,
  name: string,
): Promise<boolean> {
  const key = nextFolderKey(parentFilter)
  const children: IndexNode[] = []
  const node: IndexNode = {
    name,
    icon: source.icon,
    filter: { folder: key },
    children,
  }
  parentArray.push(node)
  let imagesShared = true
  for (const page of source.pages) {
    const shared = await duplicatePage(
      page.id,
      copyFolderFilter(source.filter, node.filter),
    )
    if (!shared) imagesShared = false
  }
  for (const child of source.children) {
    const shared = await cloneFolderSubtree(
      child,
      children,
      node.filter,
      child.name,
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
    const tree = cloneTree(workspaceIndexState.indexTree)
    let copied = 0
    let imagesShared = true
    for (const id of ids) {
      const source = findFolderById(workspaceIndexState.pageTree, id)
      if (!source) continue
      const parentPath = id.includes('.')
        ? id.slice(0, id.lastIndexOf('.'))
        : ''
      const parentNode = parentPath
        ? findNodeAtPath(tree.nodes, parentPath)
        : null
      let parentArray: IndexNode[]
      if (parentNode) {
        parentNode.children = parentNode.children ?? []
        parentArray = parentNode.children
      } else {
        parentArray = tree.nodes
      }
      const shared = await cloneFolderSubtree(
        source,
        parentArray,
        parentNode?.filter ?? {},
        `${source.name} copy`,
      )
      if (!shared) imagesShared = false
      copied += 1
    }
    if (copied === 0) return
    sidebarSelectionState.selectedFolderIds = []
    sidebarSelectionState.folderSelectionAnchorId = null
    await saveTree(tree)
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
