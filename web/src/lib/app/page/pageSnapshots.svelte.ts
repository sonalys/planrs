import { readPendingUpdates } from '@/lib/api/offline'
import { errorText } from '@/lib/api/wasm'
import { fromBase64 } from '@/lib/api/workspaceCache'
import type { DocumentId } from '@/lib/models/ids'
import type { DocumentSnapshotSummary } from '@/lib/models/types'
import { accessState, canWriteReference } from '@/lib/app/core/access.svelte'
import { handleUnauthorized } from '@/lib/app/core/auth.svelte'
import { connectionState, workspace } from '@/lib/app/core/connection.svelte'
import { requestConfirm } from '@/lib/app/core/dialogs.svelte'
import { isDocumentTrashed } from '@/lib/app/core/documents.svelte'
import { coreLifecycle } from '@/lib/app/core/lifecycle'
import {
  noticesState,
  showNotice,
  showWarning,
} from '@/lib/app/core/notices.svelte'
import {
  pushCurrentRoute,
  replaceCurrentRoute,
} from '@/lib/app/core/routing.svelte'
import {
  flushCollabUpdates,
  flushMentionReconcile,
} from './pageCollaboration.svelte'
import { loadReadOnlySnapshotDocument } from './pageDocument.svelte'

const SNAPSHOTS_PAGE_SIZE = 30
const SYNC_WAIT_MS = 1_500
const SYNC_POLL_MS = 50

export interface ViewingSnapshot {
  documentId: DocumentId
  snapshot: DocumentSnapshotSummary
}

class PageSnapshotsState {
  dialogOpen = $state(false)
  documentId = $state<DocumentId | null>(null)
  items = $state<DocumentSnapshotSummary[]>([])
  nextCursor = $state<string | null>(null)
  loading = $state(false)
  loadingMore = $state(false)
  taking = $state(false)
  openingId = $state<string | null>(null)
  restoringId = $state<string | null>(null)
  error = $state('')
  viewing = $state<ViewingSnapshot | null>(null)
}

export const pageSnapshotsState = new PageSnapshotsState()

let listRequestToken = 0
let viewRequestToken = 0

async function waitForLiveUpdatesSynced(pageId: DocumentId): Promise<void> {
  if (pageSnapshotsState.viewing?.documentId === pageId) return
  flushMentionReconcile()
  flushCollabUpdates()
  const deadline = Date.now() + SYNC_WAIT_MS
  while (Date.now() < deadline) {
    try {
      const pending = await readPendingUpdates(pageId)
      if (pending.length === 0) return
    } catch {
      return
    }
    await new Promise((resolve) => setTimeout(resolve, SYNC_POLL_MS))
  }
}

export function canTakeOrRestoreSnapshot(
  pageId: DocumentId | null | undefined,
): boolean {
  if (!pageId) return false
  if (isDocumentTrashed(pageId)) return false
  return canWriteReference(pageId)
}

export function clearViewingSnapshot(): void {
  viewRequestToken += 1
  pageSnapshotsState.viewing = null
  pageSnapshotsState.openingId = null
  accessState.pageSnapshotReadOnly = false
}

export function closeSnapshotsDialog(): void {
  listRequestToken += 1
  pageSnapshotsState.dialogOpen = false
  pageSnapshotsState.loading = false
  pageSnapshotsState.loadingMore = false
  pageSnapshotsState.error = ''
}

export function resetSnapshotsState(): void {
  closeSnapshotsDialog()
  clearViewingSnapshot()
  pageSnapshotsState.documentId = null
  pageSnapshotsState.items = []
  pageSnapshotsState.nextCursor = null
  pageSnapshotsState.taking = false
  pageSnapshotsState.restoringId = null
}

export async function openSnapshotsDialog(pageId: DocumentId): Promise<void> {
  const token = ++listRequestToken
  const sameDocument = pageSnapshotsState.documentId === pageId
  pageSnapshotsState.documentId = pageId
  pageSnapshotsState.dialogOpen = true
  pageSnapshotsState.error = ''
  if (!sameDocument) {
    pageSnapshotsState.items = []
    pageSnapshotsState.nextCursor = null
  }
  if (!connectionState.networkOnline) {
    pageSnapshotsState.loading = false
    pageSnapshotsState.error = 'Snapshots require a network connection.'
    return
  }
  pageSnapshotsState.loading = true
  try {
    const page = await workspace.documentSnapshots(
      pageId,
      null,
      SNAPSHOTS_PAGE_SIZE,
    )
    if (token !== listRequestToken) return
    coreLifecycle.mergeKnownActivityPeople(page.items.map((item) => item.actor))
    pageSnapshotsState.items = page.items
    pageSnapshotsState.nextCursor = page.next_cursor
  } catch (error) {
    if (token !== listRequestToken) return
    if (handleUnauthorized(error)) return
    pageSnapshotsState.error = errorText(error)
  } finally {
    if (token === listRequestToken) pageSnapshotsState.loading = false
  }
}

export async function loadMoreSnapshots(): Promise<void> {
  const pageId = pageSnapshotsState.documentId
  const cursor = pageSnapshotsState.nextCursor
  if (!pageId || !cursor || pageSnapshotsState.loadingMore) return
  if (!connectionState.networkOnline) {
    pageSnapshotsState.error = 'Snapshots require a network connection.'
    return
  }
  const token = listRequestToken
  pageSnapshotsState.loadingMore = true
  pageSnapshotsState.error = ''
  try {
    const page = await workspace.documentSnapshots(
      pageId,
      cursor,
      SNAPSHOTS_PAGE_SIZE,
    )
    if (token !== listRequestToken) return
    coreLifecycle.mergeKnownActivityPeople(page.items.map((item) => item.actor))
    const seen = new Set(pageSnapshotsState.items.map((item) => item.id))
    pageSnapshotsState.items = [
      ...pageSnapshotsState.items,
      ...page.items.filter((item) => !seen.has(item.id)),
    ]
    pageSnapshotsState.nextCursor = page.next_cursor
  } catch (error) {
    if (token !== listRequestToken) return
    if (handleUnauthorized(error)) return
    pageSnapshotsState.error = errorText(error)
  } finally {
    if (token === listRequestToken) pageSnapshotsState.loadingMore = false
  }
}

export async function takeDocumentSnapshot(
  pageId: DocumentId,
): Promise<DocumentSnapshotSummary | null> {
  if (pageSnapshotsState.taking) return null
  if (!canTakeOrRestoreSnapshot(pageId)) {
    showWarning('You have read-only access to this page.')
    return null
  }
  if (!connectionState.networkOnline) {
    pageSnapshotsState.error = 'Taking a snapshot requires a network connection.'
    return null
  }
  pageSnapshotsState.taking = true
  pageSnapshotsState.error = ''
  try {
    await waitForLiveUpdatesSynced(pageId)
    const created = await workspace.createDocumentSnapshot(pageId)
    coreLifecycle.mergeKnownActivityPeople([created.actor])
    if (pageSnapshotsState.documentId === pageId) {
      pageSnapshotsState.items = [
        created,
        ...pageSnapshotsState.items.filter((item) => item.id !== created.id),
      ]
    }
    showNotice(`Snapshot #${created.counter} saved.`)
    return created
  } catch (error) {
    if (handleUnauthorized(error)) return null
    const message = errorText(error)
    pageSnapshotsState.error = message
    noticesState.editorError = message
    return null
  } finally {
    pageSnapshotsState.taking = false
  }
}

export async function openSnapshotView(
  pageId: DocumentId,
  snapshotId: string,
  pushHistory = true,
): Promise<boolean> {
  if (!connectionState.networkOnline) {
    const message = 'Viewing a snapshot requires a network connection.'
    pageSnapshotsState.error = message
    showWarning(message)
    return false
  }
  const token = ++viewRequestToken
  pageSnapshotsState.openingId = snapshotId
  pageSnapshotsState.error = ''
  try {
    const full = await workspace.documentSnapshot(pageId, snapshotId)
    if (token !== viewRequestToken) return false
    if (!full) {
      const message = 'Snapshot not found.'
      pageSnapshotsState.error = message
      showWarning(message)
      return false
    }
    coreLifecycle.mergeKnownActivityPeople([full.actor])
    const bytes = fromBase64(full.snapshot_base64)
    const summary: DocumentSnapshotSummary = {
      id: full.id,
      counter: full.counter,
      actor: full.actor,
      created_at: full.created_at,
      size_bytes: full.size_bytes,
    }
    pageSnapshotsState.viewing = { documentId: pageId, snapshot: summary }
    closeSnapshotsDialog()
    await loadReadOnlySnapshotDocument(pageId, bytes)
    if (token !== viewRequestToken) return false
    if (pushHistory) pushCurrentRoute()
    else replaceCurrentRoute()
    return true
  } catch (error) {
    if (token !== viewRequestToken) return false
    if (handleUnauthorized(error)) return false
    const message = errorText(error)
    pageSnapshotsState.error = message
    noticesState.editorError = message
    return false
  } finally {
    if (token === viewRequestToken) pageSnapshotsState.openingId = null
  }
}

export async function exitSnapshotView(pushHistory = true): Promise<void> {
  const current = pageSnapshotsState.viewing
  if (!current) return
  clearViewingSnapshot()
  if (pushHistory) pushCurrentRoute()
  else replaceCurrentRoute()
  await coreLifecycle.connectDocument(current.documentId)
}

export function requestRestoreSnapshot(
  pageId: DocumentId,
  snapshot: DocumentSnapshotSummary,
): void {
  if (!canTakeOrRestoreSnapshot(pageId)) {
    showWarning('You have read-only access to this page.')
    return
  }
  if (!connectionState.networkOnline) {
    showWarning('Restoring a snapshot requires a network connection.')
    return
  }
  requestConfirm({
    title: `Restore snapshot #${snapshot.counter}?`,
    message:
      'This replaces the live document with the state from this snapshot. Unsynced edits made before this restore will be discarded, and all existing snapshots will remain available.',
    confirmLabel: `Restore #${snapshot.counter}`,
    action: () => restoreDocumentSnapshot(pageId, snapshot),
  })
}

async function restoreDocumentSnapshot(
  pageId: DocumentId,
  snapshot: DocumentSnapshotSummary,
): Promise<void> {
  if (pageSnapshotsState.restoringId) return
  pageSnapshotsState.restoringId = snapshot.id
  pageSnapshotsState.error = ''
  try {
    const restored = await workspace.restoreDocumentSnapshot(
      pageId,
      snapshot.id,
    )
    coreLifecycle.mergeKnownActivityPeople([restored.actor])
    closeSnapshotsDialog()
    const wasViewing = pageSnapshotsState.viewing?.documentId === pageId
    if (wasViewing) {
      clearViewingSnapshot()
      replaceCurrentRoute()
      await coreLifecycle.connectDocument(pageId)
    }
    showNotice(`Restored to snapshot #${restored.counter}.`)
  } catch (error) {
    if (handleUnauthorized(error)) return
    const message = errorText(error)
    pageSnapshotsState.error = message
    noticesState.editorError = message
  } finally {
    pageSnapshotsState.restoringId = null
  }
}
