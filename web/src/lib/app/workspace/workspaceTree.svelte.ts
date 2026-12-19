import { tick } from 'svelte'
import { withDocumentSocket } from '@/lib/api/documentSockets'
import { cacheJson, readJson } from '@/lib/api/offline'
import { errorText } from '@/lib/api/wasm'
import { addFolders, updateFolder } from '@/lib/collab/indexDocument'
import {
  collapsedIdsForCollapseAll,
  collapsedIdsForExpandNextLevel,
  findFolderById,
  findWorkspaceRootFolder,
  firstFolderWithFilter,
  folderTrail,
  type ResolvedFolder,
} from '@/lib/models/workspace/folders'
import type { DocumentId } from '@/lib/models/ids'
import type { CollectionFilterGroup } from '@/lib/models/types'
import {
  isCollectionNode,
  newCollectionBlock,
  newFolderBlock,
  pathOfFolder,
} from '@/lib/models/workspace/indexTree'
import { requireLocalWrite } from '@/lib/app/core/access.svelte'
import { dialogsState } from '@/lib/app/core/dialogs.svelte'
import {
  documentsState,
  pageTitle,
  pendingPageRenames,
} from '@/lib/app/core/documents.svelte'
import { noticesState, showNotice } from '@/lib/app/core/notices.svelte'
import { newPage } from './pageCreate.svelte'
import { closeSelectedPage } from '@/lib/app/page/pageDocument.svelte'
import { pageTitleState } from '@/lib/app/page/pageTitle.svelte'
import { pushRoute, routingState } from '@/lib/app/core/routing.svelte'
import {
  resolvePageTree,
  workspaceIndexState,
  writeIndex,
} from './workspaceIndex.svelte'

const storedSidebarCollapsedFolders = readJson<unknown>(
  'sidebarCollapsedFolders',
  [],
)

class WorkspaceTreeState {
  sidebarCollapsedFolders = $state<string[]>(
    Array.isArray(storedSidebarCollapsedFolders)
      ? storedSidebarCollapsedFolders.filter(
          (id): id is string => typeof id === 'string',
        )
      : [],
  )
  creatingFolderParentId = $state<string | null>(null)
  creatingCollectionParentId = $state<string | null>(null)
  renamingFolderId = $state<string | null>(null)
  renamingPageId = $state<DocumentId | null>(null)
  selectedFolder = $derived(
    findFolderById(
      workspaceIndexState.pageTree,
      routingState.selectedFolderId,
    ) ?? firstFolderWithFilter(workspaceIndexState.pageTree),
  )
}

export const workspaceTreeState = new WorkspaceTreeState()

export function folderDocuments(
  folder: ResolvedFolder | null,
): Array<{ id: DocumentId; label: string }> {
  if (!folder) return []
  return folder.pages.map((page) => ({
    id: page.id,
    label: pageTitle(page.id),
  }))
}

let folderDocumentFocusKey: string | null = null

export function focusFirstFolderDocument() {
  const folderId = routingState.selectedFolderId
  if (!folderId || routingState.selectedId) {
    if (routingState.selectedId) folderDocumentFocusKey = null
    return
  }
  if (folderDocumentFocusKey === folderId) return
  const first = workspaceTreeState.selectedFolder?.pages[0]
  if (!first) return
  folderDocumentFocusKey = folderId
  void tick().then(() => {
    if (routingState.selectedId || routingState.selectedFolderId !== folderId)
      return
    document
      .querySelector<HTMLElement>(
        `.folder-document[data-page-id="${CSS.escape(first.id)}"]`,
      )
      ?.focus()
  })
}

export function toggleSidebarFolder(folderId: string): void {
  workspaceTreeState.sidebarCollapsedFolders =
    workspaceTreeState.sidebarCollapsedFolders.includes(folderId)
      ? workspaceTreeState.sidebarCollapsedFolders.filter(
          (id) => id !== folderId,
        )
      : [...workspaceTreeState.sidebarCollapsedFolders, folderId]
  cacheJson(
    'sidebarCollapsedFolders',
    workspaceTreeState.sidebarCollapsedFolders,
  )
}

export function collapseAllSidebarFolders(): void {
  workspaceTreeState.sidebarCollapsedFolders = collapsedIdsForCollapseAll(
    workspaceIndexState.pageTree,
    true,
  )
  cacheJson(
    'sidebarCollapsedFolders',
    workspaceTreeState.sidebarCollapsedFolders,
  )
}

export function expandNextSidebarFolderLevel(): void {
  workspaceTreeState.sidebarCollapsedFolders = collapsedIdsForExpandNextLevel(
    workspaceIndexState.pageTree,
    workspaceTreeState.sidebarCollapsedFolders,
    true,
  )
  cacheJson(
    'sidebarCollapsedFolders',
    workspaceTreeState.sidebarCollapsedFolders,
  )
}

export function expandSidebarFolderPath(
  folderId: string | null | undefined,
): void {
  if (!folderId) return
  const trail = folderTrail(workspaceIndexState.pageTree, folderId)
  if (trail.length === 0) return
  const collapsed = new Set(
    trail
      .map((folder) => folder.id)
      .filter((id) => workspaceTreeState.sidebarCollapsedFolders.includes(id)),
  )
  if (collapsed.size === 0) return
  workspaceTreeState.sidebarCollapsedFolders =
    workspaceTreeState.sidebarCollapsedFolders.filter(
      (id) => !collapsed.has(id),
    )
  cacheJson(
    'sidebarCollapsedFolders',
    workspaceTreeState.sidebarCollapsedFolders,
  )
}

export function startCreateFolder(parentId: string): void {
  expandSidebarFolderPath(parentId === 'root' ? null : parentId)
  workspaceTreeState.creatingFolderParentId = parentId
  workspaceTreeState.creatingCollectionParentId = null
  workspaceTreeState.renamingFolderId = null
  workspaceTreeState.renamingPageId = null
  dialogsState.contextMenu = null
}

export function startCreateCollection(parentId = 'root'): void {
  expandSidebarFolderPath(parentId === 'root' ? null : parentId)
  workspaceTreeState.creatingCollectionParentId = parentId
  workspaceTreeState.creatingFolderParentId = null
  workspaceTreeState.renamingFolderId = null
  workspaceTreeState.renamingPageId = null
  dialogsState.contextMenu = null
}

export function cancelFolderEdit(): void {
  workspaceTreeState.creatingFolderParentId = null
  workspaceTreeState.creatingCollectionParentId = null
  workspaceTreeState.renamingFolderId = null
}

export async function createFolder(
  parentId: string,
  draftName: string,
): Promise<void> {
  const name = draftName.trim()
  if (name === '') return
  const parent =
    parentId === 'root'
      ? findWorkspaceRootFolder(workspaceIndexState.pageTree)
      : findFolderById(workspaceIndexState.pageTree, parentId)
  if (parentId !== 'root' && (!parent?.blockId || isCollectionNode(parent))) {
    return
  }
  const block = newFolderBlock(parent?.filter ?? {}, name)
  const parentBlockId = parent?.blockId ?? null
  workspaceTreeState.creatingFolderParentId = null
  const saved = await writeIndex((document) =>
    addFolders(document, [{ block, parent: parentBlockId }]),
  )
  if (!saved) return
  const newPath = pathOfFolder(workspaceIndexState.indexTree.nodes, block.id)
  if (newPath !== null) {
    routingState.selectedFolderId = newPath
    pushRoute(routingState.selectedId, newPath)
  }
  showNotice(`Folder "${name}" created.`)
}

export async function createCollection(
  parentId: string,
  draftName: string,
): Promise<void> {
  const name = draftName.trim()
  if (name === '') return
  const parent =
    parentId === 'root'
      ? findWorkspaceRootFolder(workspaceIndexState.pageTree)
      : findFolderById(workspaceIndexState.pageTree, parentId)
  if (parentId !== 'root' && (!parent?.blockId || isCollectionNode(parent))) {
    return
  }
  const block = newCollectionBlock(name)
  const parentBlockId = parent?.blockId ?? null
  workspaceTreeState.creatingCollectionParentId = null
  const saved = await writeIndex((document) =>
    addFolders(document, [{ block, parent: parentBlockId }]),
  )
  if (!saved) return
  const newPath = pathOfFolder(workspaceIndexState.indexTree.nodes, block.id)
  if (newPath !== null) {
    if (routingState.selectedId) closeSelectedPage()
    routingState.selectedFolderId = newPath
    pushRoute(null, newPath)
  }
  showNotice(`Collection "${name}" created.`)
}

export async function saveCollectionFilter(
  collection: ResolvedFolder,
  collectionFilter: CollectionFilterGroup,
): Promise<boolean> {
  if (!collection.blockId || !isCollectionNode(collection)) return false
  return writeIndex((document) =>
    updateFolder(document, collection.blockId, { collectionFilter }),
  )
}

export function startFolderRename(folder: ResolvedFolder): void {
  workspaceTreeState.renamingFolderId = folder.id
  workspaceTreeState.creatingFolderParentId = null
  workspaceTreeState.creatingCollectionParentId = null
  workspaceTreeState.renamingPageId = null
  dialogsState.contextMenu = null
}

export async function saveFolderRename(draftName: string): Promise<void> {
  if (!workspaceTreeState.renamingFolderId) return
  const name = draftName.trim()
  if (name === '') return
  const folder = findFolderById(
    workspaceIndexState.pageTree,
    workspaceTreeState.renamingFolderId,
  )
  workspaceTreeState.renamingFolderId = null
  if (!folder?.blockId || folder.name === name) return
  const blockId = folder.blockId
  const label = isCollectionNode(folder) ? 'Collection' : 'Folder'
  const saved = await writeIndex((document) =>
    updateFolder(document, blockId, { name }),
  )
  if (saved) showNotice(`${label} renamed to "${name}".`)
}

export function startPageRename(id: DocumentId): void {
  workspaceTreeState.renamingPageId = id
  workspaceTreeState.renamingFolderId = null
  workspaceTreeState.creatingFolderParentId = null
  workspaceTreeState.creatingCollectionParentId = null
  dialogsState.contextMenu = null
}

export function cancelPageRename(): void {
  workspaceTreeState.renamingPageId = null
}

export async function savePageRename(draftTitle: string): Promise<void> {
  if (!workspaceTreeState.renamingPageId) return
  const id = workspaceTreeState.renamingPageId
  workspaceTreeState.renamingPageId = null
  await renamePage(id, draftTitle)
}

export async function renamePage(id: DocumentId, title: string): Promise<void> {
  if (!requireLocalWrite(id)) return
  const existing = documentsState.documents.find((document) => document.id === id)
  const stored = existing?.properties.title
  if (typeof stored === 'string' && stored === title) return
  const previous = documentsState.pageTitles[id] ?? 'Untitled'
  const optimistic = title.trim() || 'Untitled'
  documentsState.pageTitles = { ...documentsState.pageTitles, [id]: optimistic }
  if (existing) {
    documentsState.documents = documentsState.documents.map((doc) =>
      doc.id === id
        ? {
            ...doc,
            properties: { ...doc.properties, title },
            updated_at: new Date().toISOString(),
          }
        : doc,
    )
    void resolvePageTree(false)
  }
  if (id === routingState.selectedId && !pageTitleState.titleEditing)
    pageTitleState.titleDraft.value = title
  pendingPageRenames.set(id, previous)
  try {
    await withDocumentSocket(
      id,
      (document, pageSocket) => {
        const update = document.setProperty('title', JSON.stringify(title))
        if (update.length > 0) pageSocket.sendUpdate(update)
      },
      'properties',
    )
    pendingPageRenames.delete(id)
  } catch (error) {
    pendingPageRenames.delete(id)
    documentsState.pageTitles = { ...documentsState.pageTitles, [id]: previous }
    if (existing) {
      documentsState.documents = documentsState.documents.map((doc) =>
        doc.id === id ? existing : doc,
      )
      void resolvePageTree(false)
    }
    noticesState.editorError = errorText(error)
  }
}

export function newPageInFolder(folderId: string): void {
  const folder = findFolderById(workspaceIndexState.pageTree, folderId)
  if (folder) void newPage(folder)
}
