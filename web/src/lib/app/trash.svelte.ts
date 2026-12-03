import { ApiError } from '@/lib/api/client'
import { isNetworkError } from '@/lib/api/offline'
import { errorText } from '@/lib/api/wasm'
import { forgetPages } from '@/lib/collab/indexDocument'
import type { DocumentId } from '@/lib/models/ids'
import type { DocumentSummary } from '@/lib/models/types'
import { handleUnauthorized } from './auth.svelte'
import { connectionState, workspace } from './connection.svelte'
import {
  documentsState,
  metadataSockets,
  PAGE_CONTENT_TYPE,
  pageTitle,
  syncPageTitles,
} from './documents.svelte'
import { layoutState } from './layout.svelte'
import { noticesState, showNotice } from './notices.svelte'
import { closeSelectedPage, connectDocument } from './pageDocument.svelte'
import { pushRoute, routingState, selectPage } from './routing.svelte'
import { settingsState } from './settings.svelte'
import { folderDisplayName } from './share.svelte'
import { confirmTrashPage, sidebarActionsState } from './sidebarActions.svelte'
import { sidebarSelectionState } from './sidebarSelection.svelte'
import {
  indexConnected,
  resolvePageTree,
  writeIndex,
} from './workspaceIndex.svelte'

class TrashState {
  trashOpen = $state(false)
  trashDocuments = $state<DocumentSummary[]>([])
  trashLoading = $state(false)
  trashError = $state('')
  trashGroups = $derived.by(() => {
    const groups = new Map<string, DocumentSummary[]>()
    for (const document of this.trashDocuments) {
      const folder =
        typeof document.properties.folder === 'string'
          ? document.properties.folder
          : ''
      const key = folder || 'root'
      const group = groups.get(key) ?? []
      group.push(document)
      groups.set(key, group)
    }
    return [...groups.entries()]
      .map(([key, items]) => ({
        key,
        label: trashFolderLabel(key),
        items: items.toSorted((left, right) =>
          documentDisplayTitle(left).localeCompare(documentDisplayTitle(right)),
        ),
      }))
      .sort((left, right) => left.label.localeCompare(right.label))
  })
}

export const trashState = new TrashState()

export function documentDisplayTitle(document: DocumentSummary): string {
  const title = document.properties.title
  if (typeof title === 'string' && title.trim() !== '') return title
  return pageTitle(document.id)
}

function trashFolderLabel(key: string): string {
  return folderDisplayName(key)
}

export async function loadTrash(): Promise<void> {
  // DR-0022: offline, the list comes from this device: pages trashed here,
  // and trashed pages that were already cached.
  trashState.trashLoading = true
  trashState.trashError = ''
  try {
    const page = await workspace.listDocuments(
      { content_type: PAGE_CONTENT_TYPE },
      null,
      100,
      true,
    )
    trashState.trashDocuments = page.items
    if (connectionState.networkOnline) syncPageTitles(page.items)
  } catch (error) {
    if (handleUnauthorized(error)) return
    if (isNetworkError(error)) {
      connectionState.networkOnline = false
      return
    }
    trashState.trashError = errorText(error)
  } finally {
    trashState.trashLoading = false
  }
}

export async function toggleTrash(): Promise<void> {
  if (trashState.trashOpen) {
    trashState.trashOpen = false
    return
  }
  settingsState.settingsOpen = false
  trashState.trashOpen = true
  await loadTrash()
}

export async function openTrashedPage(page: DocumentSummary): Promise<void> {
  documentsState.documentMetadata = {
    ...documentsState.documentMetadata,
    [page.id]: page,
  }
  documentsState.documentDeletedAt = {
    ...documentsState.documentDeletedAt,
    [page.id]: page.deleted_at,
  }
  trashState.trashOpen = false
  layoutState.mobileSidebarOpen = false
  await selectPage(page.id)
  pushRoute(page.id, null)
}

export async function restoreTrashedPage(id: DocumentId): Promise<void> {
  try {
    const restored = await workspace.restoreDocument(id)
    documentsState.documentMetadata = {
      ...documentsState.documentMetadata,
      [id]: restored,
    }
    documentsState.documentDeletedAt = {
      ...documentsState.documentDeletedAt,
      [id]: restored.deleted_at,
    }
    trashState.trashDocuments = trashState.trashDocuments.filter(
      (page) => page.id !== id,
    )
    await resolvePageTree(true)
    await loadTrash()
    if (routingState.selectedId === id) {
      await connectDocument(id)
    }
    showNotice(
      'Page restored. It reappears only if it matches a folder filter.',
    )
  } catch (error) {
    trashState.trashError = errorText(error)
  }
}

export async function deletePageIds(ids: DocumentId[]): Promise<void> {
  const unique = [...new Set(ids)]
  if (unique.length === 0) return
  sidebarActionsState.bulkBusy = true
  const deleted: DocumentId[] = []
  let lastError = ''
  try {
    for (const id of unique) {
      try {
        await workspace.deleteDocument(id)
        deleted.push(id)
        documentsState.documentDeletedAt = {
          ...documentsState.documentDeletedAt,
          [id]: new Date().toISOString(),
        }
        const metadataSocket = metadataSockets.get(id)
        if (metadataSocket) {
          metadataSockets.delete(id)
          metadataSocket.close()
        }
      } catch (error) {
        if (!(error instanceof ApiError && error.status === 404)) {
          lastError = errorText(error)
        }
      }
    }
    // FR-INDEX-021: pages in the trash leave the page order. The trash
    // stands whether or not the index takes this write.
    if (deleted.length > 0 && indexConnected()) {
      await writeIndex((document) => forgetPages(document, deleted)).catch(
        () => false,
      )
    }
    if (routingState.selectedId && deleted.includes(routingState.selectedId))
      closeSelectedPage()
    sidebarSelectionState.selectedPageIds =
      sidebarSelectionState.selectedPageIds.filter(
        (id) => !deleted.includes(id),
      )
    if (sidebarSelectionState.selectedPageIds.length === 0)
      sidebarSelectionState.selectionAnchorId = null
    await resolvePageTree(true)
    await loadTrash()
    if (deleted.length > 0) {
      showNotice(
        `Moved ${deleted.length} page${
          deleted.length === 1 ? '' : 's'
        } to the trash.`,
      )
    }
    if (lastError) noticesState.editorError = lastError
  } finally {
    sidebarActionsState.bulkBusy = false
  }
}

export async function trashPageById(id: DocumentId): Promise<void> {
  await deletePageIds([id])
}

export async function trashPagesByIds(ids: DocumentId[]): Promise<void> {
  await deletePageIds([...new Set(ids)])
}

export function trashCurrentPage(): void {
  if (routingState.selectedId) confirmTrashPage(routingState.selectedId)
}
