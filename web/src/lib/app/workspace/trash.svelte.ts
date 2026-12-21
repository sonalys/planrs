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
import { setMobileSidebarOpen } from '@/lib/app/core/layout.svelte'
import { pushHistoryRoute } from '@/lib/navigation/overlayHistory'
import { noticesState, showNotice } from '@/lib/app/core/notices.svelte'
import {
  closeSelectedPage,
  connectDocument,
} from '@/lib/app/page/pageDocument.svelte'
import { cacheRoute, trashRouteHash } from '@/lib/navigation/router'
import {
  pushRoute,
  routingState,
  selectPage,
} from '@/lib/app/core/routing.svelte'
import { closeSettings } from './settings.svelte'
import {
  refreshRecurringScheduleForDocument,
  removeRecurringScheduleForDocuments,
} from './notifications.svelte'
import { coreLifecycle } from '@/lib/app/core/lifecycle'
import { folderDisplayName } from './share.svelte'
import { confirmTrashPage, sidebarActionsState } from './sidebarActions.svelte'
import { sidebarSelectionState } from './sidebarSelection.svelte'
import {
  indexConnected,
  resolvePageTree,
  writeIndex,
} from './workspaceIndex.svelte'

export const TRASH_RETENTION_DAYS = 30

function isStandaloneTrashedPage(document: DocumentSummary): boolean {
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
  standaloneDocuments = $derived(
    this.trashDocuments.filter(isStandaloneTrashedPage),
  )
  restorableIds = $derived.by((): Set<DocumentId> | undefined => {
    void accessState.accessControl
    const standalone = this.standaloneDocuments
    if (standalone.length === 0 || !authState.session) return undefined
    const control = createAccessControl(standalone)
    if (!control) return undefined
    try {
      const restorable = new Set<DocumentId>()
      for (const item of standalone) {
        try {
          if (control.canWriteDocumentById(item.id)) {
            restorable.add(item.id)
          }
        } catch {}
      }
      return restorable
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

export function trashFolderLabel(key: string): string {
  return folderDisplayName(key)
}

export async function loadTrash(): Promise<void> {
  if (!authState.session) {
    clearTrashState()
    return
  }
  trashState.trashLoading = true
  trashState.trashError = ''
  try {
    const items = await fetchAllPages({ content_type: PAGE_CONTENT_TYPE }, true)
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

export function closeTrash(): void {
  trashState.trashOpen = false
}

export function openTrash(pushHistory = true): void {
  if (!authState.session) {
    clearTrashState()
    return
  }
  closeSettings()
  coreLifecycle.closeNotifications()
  routingState.profileUserId = null
  routingState.profileReturnHash = null
  if (routingState.selectedId) {
    closeSelectedPage()
    routingState.selectedId = null
  }
  routingState.selectedFolderId = null
  routingState.focusedSectionKey = null
  trashState.trashOpen = true
  const hash = trashRouteHash()
  if (pushHistory && location.hash !== hash) {
    pushHistoryRoute(hash)
  }
  if (pushHistory) setMobileSidebarOpen(false)
  routingState.lastAppliedHash = hash
  cacheRoute(hash)
  void loadTrash()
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
  setMobileSidebarOpen(false)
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
    void refreshRecurringScheduleForDocument(id)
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
    if (deleted.length > 0) {
      removeRecurringScheduleForDocuments(deleted)
    }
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
