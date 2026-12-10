import { ApiError } from '@/lib/api/client'
import { isNetworkError } from '@/lib/api/offline'
import { errorText } from '@/lib/api/wasm'
import { forgetPages } from '@/lib/collab/indexDocument'
import type { DocumentId } from '@/lib/models/ids'
import { partSource } from '@/lib/models/page/properties'
import type { DocumentSummary } from '@/lib/models/types'
import {
  accessState,
  createAccessControl,
  freeAccessControlIfUnused,
} from '@/lib/app/core/access.svelte'
import { authState, handleUnauthorized } from '@/lib/app/core/auth.svelte'
import { connectionState, workspace } from '@/lib/app/core/connection.svelte'
import {
  documentsState,
  fetchAllPages,
  metadataSockets,
  PAGE_CONTENT_TYPE,
  pageTitle,
  syncPageTitles,
} from '@/lib/app/core/documents.svelte'
import { layoutState } from '@/lib/app/core/layout.svelte'
import { noticesState, showNotice } from '@/lib/app/core/notices.svelte'
import { closeSelectedPage, connectDocument } from '@/lib/app/page/pageDocument.svelte'
import { pushRoute, routingState, selectPage } from '@/lib/app/core/routing.svelte'
import { settingsState } from './settings.svelte'
import { folderDisplayName } from './share.svelte'
import { confirmTrashPage, sidebarActionsState } from './sidebarActions.svelte'
import { sidebarSelectionState } from './sidebarSelection.svelte'
import {
  indexConnected,
  resolvePageTree,
  writeIndex,
} from './workspaceIndex.svelte'

function isStandaloneTrashedPage(document: DocumentSummary): boolean {
  // FR-SIDEBAR-084: omit child and part documents (table rows, canvas parts,
  // checklist entries) from the sidebar trash list while keeping them
  // restorable via undo or parent-page restore.
  return (
    typeof document.properties.parent !== 'string' &&
    partSource(document.properties) === null
  )
}

class TrashState {
  trashOpen = $state(false)
  trashDocuments = $state<DocumentSummary[]>([])
  trashLoading = $state(false)
  trashError = $state('')
  trashGroups = $derived.by(() => {
    // Track accessControl so trashGroups recomputes when WASM finishes
    // initializing or rebuildAccessControl() replaces the model.
    void accessState.accessControl
    const groups = new Map<string, DocumentSummary[]>()
    for (const document of this.trashDocuments) {
      if (!isStandaloneTrashedPage(document)) continue
      const folder =
        typeof document.properties.folder === 'string'
          ? document.properties.folder
          : ''
      const key = folder || 'root'
      const group = groups.get(key) ?? []
      group.push(document)
      groups.set(key, group)
    }
    if (groups.size === 0 || !authState.session) {
      return [...groups.entries()]
        .map(([key, items]) => ({
          key,
          label: trashFolderLabel(key),
          items: items.toSorted((left, right) =>
            documentDisplayTitle(left).localeCompare(
              documentDisplayTitle(right),
            ),
          ),
          restorableIds: undefined,
        }))
        .toSorted((left, right) => left.label.localeCompare(right.label))
    }
    const control = createAccessControl(this.trashDocuments)
    try {
      return [...groups.entries()]
        .map(([key, items]) => {
          const restorableIds = control ? new Set<DocumentId>() : undefined
          if (restorableIds && control) {
            for (const item of items) {
              try {
                if (control.canWriteDocumentById(item.id)) {
                  restorableIds.add(item.id)
                }
              } catch {
                // Unresolvable metadata stays read-only.
              }
            }
          }
          return {
            key,
            label: trashFolderLabel(key),
            items: items.toSorted((left, right) =>
              documentDisplayTitle(left).localeCompare(
                documentDisplayTitle(right),
              ),
            ),
            restorableIds,
          }
        })
        .toSorted((left, right) => left.label.localeCompare(right.label))
    } finally {
      freeAccessControlIfUnused(control)
    }
  })
}

export const trashState = new TrashState()

export function clearTrashState(): void {
  trashState.trashOpen = false
  trashState.trashDocuments = []
  trashState.trashLoading = false
  trashState.trashError = ''
}

export function documentDisplayTitle(document: DocumentSummary): string {
  const title = document.properties.title
  if (typeof title === 'string' && title.trim() !== '') return title
  return pageTitle(document.id)
}

function trashFolderLabel(key: string): string {
  return folderDisplayName(key)
}

export async function loadTrash(): Promise<void> {
  // FR-SIDEBAR-083: guests never load or see workspace trash.
  if (!authState.session) {
    clearTrashState()
    return
  }
  // DR-0022: offline, the list comes from this device: pages trashed here,
  // and trashed pages that were already cached.
  trashState.trashLoading = true
  trashState.trashError = ''
  try {
    const items = await fetchAllPages(
      { content_type: PAGE_CONTENT_TYPE },
      true,
    )
    if (!authState.session) {
      clearTrashState()
      return
    }
    const standalone = items.filter(isStandaloneTrashedPage)
    trashState.trashDocuments = standalone
    if (connectionState.networkOnline) syncPageTitles(standalone)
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
  if (!authState.session) {
    clearTrashState()
    return
  }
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
