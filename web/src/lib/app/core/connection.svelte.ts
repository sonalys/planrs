import { untrack } from 'svelte'
import { syncPendingUpdates } from '@/lib/api/documentSockets'
import {
  cacheJson,
  forgetDocument,
  onDeviceDataClear,
  onOfflineStorageProblem,
  onUnsentChange,
  type OfflineStorageProblem,
  pendingDocumentUpdateCount,
  queuedBlobCount,
} from '@/lib/api/offline'
import { setCreationFlush } from '@/lib/api/replicas'
import {
  markTransportOffline,
  markTransportOnline,
  onDocumentUpdatesSynced,
  onUpdatesRefused,
  refusalClaimed,
  type SocketStatus,
} from '@/lib/api/socket'
import { shownImage } from '@/lib/editor/shownImages'
import { type DocumentId, tryDocumentId } from '@/lib/models/ids'
import { isSessionEndedError } from '@/lib/api/sessionEnd'
import { errorText } from '@/lib/api/wasm'
import { WorkspaceClient } from '@/lib/api/workspaceSocket'
import {
  accessState,
  filterReadableDocuments,
  rebuildAccessControl,
  refreshAccessRelations,
  syncReferenceTargets,
} from './access.svelte'
import { authState } from './auth.svelte'
import { documentsState } from './documents.svelte'
import { coreLifecycle } from './lifecycle'
import { noticesState, showError, showWarning } from './notices.svelte'
import {
  cleanupExcludedOfflinePages,
  offlineFilteredDocuments,
  warmOfflineCache,
} from './offline.svelte'
import {
  confirmAccountAfterReconnect,
  deviceDataOnHold,
  readDeviceOwner,
  replayAllowed,
} from './session.svelte'
import { SyncProgress } from './syncProgress.svelte'
import {
  applySyncedAppearance,
  handleAppearanceSyncRejected,
} from './theme.svelte'

class ConnectionState {
  #networkOnline = $state(typeof navigator === 'undefined' || navigator.onLine)

  get networkOnline(): boolean {
    return this.#networkOnline
  }

  set networkOnline(online: boolean) {
    const restored = online && !untrack(() => this.#networkOnline)
    this.#networkOnline = online
    if (restored) queueMicrotask(resolveAfterReconnect)
  }
  connectionStatus = $state<SocketStatus | 'idle'>('idle')
  connectionDetail = $state('')
  transportStatus = $state<SocketStatus | 'idle'>('idle')
  transportDetail = $state('')
  connectionMenuOpen = $state(false)
  connectionOnline = $derived(
    this.transportStatus === 'open' && this.networkOnline,
  )
  connectionLabel = $derived(
    this.connectionOnline
      ? 'Connected'
      : this.transportStatus === 'connecting' && this.networkOnline
        ? 'Connecting…'
        : 'Offline',
  )

  pendingSyncLabel = $derived.by(() => {
    if (!pendingSyncLoaded) return 'Checking pending changes…'
    if (pendingSyncCount === 0) return 'Everything is synced.'
    return `${pendingSyncCount} change${pendingSyncCount === 1 ? '' : 's'} queued to sync.`
  })

  pendingSyncStatus = $state('Checking pending changes…')
  workspaceCacheTimer: ReturnType<typeof setTimeout> | null = null
}

export const connectionState = new ConnectionState()

function resolveAfterReconnect(): void {
  if (connectionState.networkOnline) syncReferenceTargets()
}
onDeviceDataClear(() => {
  if (connectionState.workspaceCacheTimer) {
    clearTimeout(connectionState.workspaceCacheTimer)
    connectionState.workspaceCacheTimer = null
  }
})

const OFFLINE_STORAGE_PROBLEMS: Record<OfflineStorageProblem, string> = {
  stale:
    'A newer version of planrs was opened in another tab. Reload this page to keep saving changes on this device.',
  blocked:
    'Another tab has an older version of planrs open. Close or reload it to keep saving changes on this device.',
}
onOfflineStorageProblem((problem) => {
  showWarning(OFFLINE_STORAGE_PROBLEMS[problem])
})
export const workspace = new WorkspaceClient({
  isOnline: () =>
    connectionState.networkOnline &&
    (typeof navigator === 'undefined' || navigator.onLine !== false),
  canReplay: () => replayAllowed(),
  isDeviceDataOnHold: () => deviceDataOnHold(),
  onOffline: () => {
    connectionState.networkOnline = false
  },
  onMutationRejected: (error) => {
    showError(`Access change rejected: ${errorText(error)}`)
    void refreshAccessRelations(true)
  },
  onDocumentSynced: (id) => {
    void syncPendingUpdates(id).catch(() => undefined)
  },
  onDocumentUpdated: (updated) => {
    documentsState.documents = documentsState.documents.map((document) =>
      document.id === updated.id ? updated : document,
    )
    if (documentsState.documentMetadata[updated.id]) {
      documentsState.documentMetadata = {
        ...documentsState.documentMetadata,
        [updated.id]: updated,
      }
    }
    if (accessState.hydratedDocuments[updated.id]) {
      accessState.hydratedDocuments = {
        ...accessState.hydratedDocuments,
        [updated.id]: updated,
      }
    }
  },
  onPropertyPatchRejected: (_id, error) => {
    noticesState.editorError = errorText(error)
  },
  onAppearanceSynced: (saved) => applySyncedAppearance(saved),
  onAppearanceRejected: (error) => handleAppearanceSyncRejected(error),
  onFavoritesSynced: (saved) => coreLifecycle.onFavoritesSynced(saved),
  onViewPreferenceSynced: (saved) =>
    coreLifecycle.onViewPreferenceSynced(saved),
  onNotificationCursorSynced: (cursor) =>
    coreLifecycle.onNotificationCursorSynced(cursor),
  onNotificationSynced: (notification) =>
    coreLifecycle.onNotificationSynced(notification),
  onTrashRejected: (_id, action, error) => {
    if (/not found/i.test(errorText(error))) return
    showError(
      action === 'delete'
        ? `A page moved to the trash offline could not be trashed on the server: ${errorText(error)}`
        : `A page restored offline could not be restored on the server: ${errorText(error)}`,
    )
  },
  onDocumentRejected: (id, error, refusedKeys) => {
    if (isSessionEndedError(error)) return
    const name = createdDocumentName(id)
    documentsState.documents = documentsState.documents.filter(
      (document) => document.id !== id,
    )
    void forgetDocument(id)
    setTimeout(() => {
      if (refusedKeys.some((key) => refusalClaimed(key))) return
      const named =
        refusedKeys.length > 0 ? ', with the changes that named it' : ''
      showError(
        `${name} could not be saved to the server and was removed${named}: ${errorText(error)}`,
      )
    }, 0)
  },
  onCreationsStuck: (error) => {
    showWarning(
      `The server could not save something made on this device; your changes are kept here and will be sent once it can: ${errorText(error)}`,
    )
  },
  deviceOwner: () => readDeviceOwner()?.user_id ?? null,
  activeOwner: () =>
    !deviceDataOnHold() &&
    authState.session !== null &&
    authState.session.user_id === readDeviceOwner()?.user_id
      ? authState.session.user_id
      : null,
  fallbackBlob: shownImage,
  onBlobsRejected: (rejected) => coreLifecycle.reportRejectedImages(rejected),
})
onDocumentUpdatesSynced((id) => {
  void workspace.reconcileDocumentBlobs(id)
})
setCreationFlush(() => workspace.flushDocumentMutations())
onUpdatesRefused(({ documentId, message, keys }) => {
  if (/schema|property/i.test(message)) {
    void coreLifecycle.refreshPropertySchemas()
  }
  setTimeout(() => {
    if (keys.length > 0 && keys.every((key) => refusalClaimed(key))) return
    showError(
      `Some changes to ${refusedDocumentName(documentId)} could not be saved: ${message}`,
    )
  }, 0)
})

function createdDocumentName(id: DocumentId): string {
  const summary = documentsState.documents.find(
    (document) => document.id === id,
  )
  const title = summary?.properties.title
  const known =
    typeof title === 'string' && title.trim() !== ''
      ? title.trim()
      : documentsState.pageTitles[id]?.trim()
  return known ? `“${known}”` : 'Something created on this device'
}

function refusedDocumentName(documentId: string): string {
  const title = tryDocumentId(documentId)
    ? documentsState.pageTitles[documentId as DocumentId]?.trim()
    : undefined
  return title ? `“${title}”` : 'a page'
}
export function syncTransportWithNetwork() {
  if (connectionState.networkOnline) markTransportOnline()
  else markTransportOffline()
}

let pendingSyncCount = $state(0)

let pendingSyncLoaded = $state(false)

export function requireOnline(action: string): boolean {
  if (
    connectionState.networkOnline &&
    (typeof navigator === 'undefined' || navigator.onLine)
  ) {
    return true
  }
  showWarning(
    `${action} needs a connection. Other edits are saved on this device and will sync automatically.`,
  )
  return false
}

export async function countUnsentChanges({
  strict = false,
}: {
  strict?: boolean
} = {}): Promise<number> {
  const counted = Promise.all([
    pendingDocumentUpdateCount(),
    queuedBlobCount(),
  ]).then(([updates, blobs]) => updates + blobs)
  const stored = await (strict ? counted : counted.catch(() => 0))
  return (
    stored +
    workspace.pendingDocuments() +
    workspace.pendingMutations() +
    workspace.pendingPropertyPatches() +
    workspace.pendingAppearance() +
    workspace.pendingFavorites() +
    workspace.pendingViewPreferences() +
    workspace.pendingNotificationCursor() +
    workspace.pendingNotificationReads()
  )
}

export async function flushWorkspaceQueues(
  refreshTree = true,
): Promise<boolean> {
  if (!connectionState.networkOnline || !replayAllowed()) return false
  const changed = await workspace.flushAllQueues()
  if (changed && refreshTree) await coreLifecycle.resolvePageTree(true)
  return changed
}

export const syncProgress = new SyncProgress()

export const SYNC_RECOUNT_MS = 300
export const SYNC_RECOUNT_MAX_MS = 5_000

export const SYNC_STATUS_SETTLE_MS = 1_000

let watchingUnsent = false
let unsentCounting = false
let unsentCountAgain = false
let unsentWaiting = 0
let unsentRecountDelay = SYNC_RECOUNT_MS
let unsentRecountTimer: ReturnType<typeof setTimeout> | null = null
let syncStatusTimer: ReturnType<typeof setTimeout> | null = null

async function countUnsentForIndicator(polled = false): Promise<void> {
  if (unsentCounting) {
    unsentCountAgain = true
    return
  }
  unsentCounting = true
  const before = unsentWaiting
  let heard = false
  try {
    do {
      heard ||= unsentCountAgain
      unsentCountAgain = false
      const waiting = await countUnsentChanges({ strict: true })
      const changed = waiting !== unsentWaiting
      unsentWaiting = waiting
      pendingSyncCount = waiting
      if (!pendingSyncLoaded) {
        pendingSyncLoaded = true
        showSyncStatusNow()
      } else if (changed) {
        settleSyncStatus()
      }
      syncProgress.record(waiting)
    } while (unsentCountAgain)
  } catch {
  } finally {
    unsentCounting = false
  }
  const quiet = polled && !heard && unsentWaiting === before
  unsentRecountDelay = quiet
    ? Math.min(unsentRecountDelay * 2, SYNC_RECOUNT_MAX_MS)
    : SYNC_RECOUNT_MS
  scheduleIndicatorRecount()
}

function scheduleIndicatorRecount(): void {
  if (!watchingUnsent || unsentRecountTimer !== null) return
  if (unsentWaiting === 0 || !connectionState.connectionOnline) return
  unsentRecountTimer = setTimeout(() => {
    unsentRecountTimer = null
    void countUnsentForIndicator(true)
  }, unsentRecountDelay)
}

function stopIndicatorRecount(): void {
  if (unsentRecountTimer === null) return
  clearTimeout(unsentRecountTimer)
  unsentRecountTimer = null
}

function settleSyncStatus(): void {
  if (syncStatusTimer !== null) clearTimeout(syncStatusTimer)
  syncStatusTimer = setTimeout(showSyncStatusNow, SYNC_STATUS_SETTLE_MS)
}

function showSyncStatusNow(): void {
  if (syncStatusTimer !== null) clearTimeout(syncStatusTimer)
  syncStatusTimer = null
  connectionState.pendingSyncStatus = connectionState.pendingSyncLabel
}
onDeviceDataClear(() => {
  stopIndicatorRecount()
  unsentWaiting = 0
})

export function watchSyncProgress(): () => void {
  const online = connectionState.connectionOnline
  return untrack(() => {
    watchingUnsent = true
    syncProgress.setOnline(online)
    stopIndicatorRecount()
    unsentRecountDelay = SYNC_RECOUNT_MS
    const stop = onUnsentChange(() => {
      stopIndicatorRecount()
      void countUnsentForIndicator()
    })
    void countUnsentForIndicator()
    return () => {
      watchingUnsent = false
      stop()
      stopIndicatorRecount()
    }
  })
}

export function refreshPendingSyncCount(): Promise<void> {
  return countUnsentForIndicator()
}

export function handleConnectionToggle(next: boolean | Event): void {
  const open =
    typeof next === 'boolean'
      ? next
      : Boolean((next.currentTarget as HTMLDetailsElement | null)?.open)
  connectionState.connectionMenuOpen = open
  if (open) {
    showSyncStatusNow()
    void refreshPendingSyncCount()
  }
}

export function scheduleWorkspaceCache() {
  const cachedDocuments = documentsState.documents
  const cachedTitles = documentsState.pageTitles
  const cachedTree = coreLifecycle.isIndexReady()
    ? coreLifecycle.getIndexTree()
    : null
  const cachedIndexId = coreLifecycle.getIndexId()
  const cachedIndexTitle = coreLifecycle.getIndexTitle()
  const complete = documentsState.documentsComplete
  if (connectionState.workspaceCacheTimer)
    clearTimeout(connectionState.workspaceCacheTimer)
  connectionState.workspaceCacheTimer = setTimeout(() => {
    connectionState.workspaceCacheTimer = null
    if (complete) cacheJson('documents', cachedDocuments)
    cacheJson('pageTitles', cachedTitles)
    if (cachedTree) cacheJson('indexTree', cachedTree)
    if (cachedIndexId) cacheJson('indexId', cachedIndexId)
    cacheJson('indexTitle', cachedIndexTitle)
  }, 300)
}

export function handleBrowserOnline(): void {
  connectionState.networkOnline = true
  void (async () => {
    if (!(await confirmAccountAfterReconnect())) return
    await refreshAccessRelations(true)
    await coreLifecycle.refreshPropertySchemas()
    await flushWorkspaceQueues(false)
    void coreLifecycle.refreshNotifications()
    await coreLifecycle.resolvePageTree(true)
    await cleanupExcludedOfflinePages()
    await warmOfflineCache()
  })()
}

export function handleBrowserOffline(): void {
  if (connectionState.workspaceCacheTimer) {
    clearTimeout(connectionState.workspaceCacheTimer)
    connectionState.workspaceCacheTimer = null
  }
  if (documentsState.documentsComplete)
    cacheJson('documents', documentsState.documents)
  documentsState.documentsComplete = false
  connectionState.networkOnline = false
  documentsState.documents = filterReadableDocuments(
    offlineFilteredDocuments(documentsState.documents),
  )
  rebuildAccessControl()
}
