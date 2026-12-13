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
  /** Whether the device can reach the server, as the last request found. */
  get networkOnline(): boolean {
    return this.#networkOnline
  }
  /**
   * FR-ACCESS-015: whichever path learns that the connection is back (the
   * browser's online event, a socket reopening, a request answering), what
   * was shown as not available offline is resolved again.
   */
  set networkOnline(online: boolean) {
    // Untracked: a setter called from an effect must not make it depend on
    // the value it writes.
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
  /** FR-SIDEBAR-073, FR-SIDEBAR-075: the unsent changes, as last counted. */
  pendingSyncLabel = $derived.by(() => {
    if (!pendingSyncLoaded) return 'Checking pending changes…'
    if (pendingSyncCount === 0) return 'Everything is synced.'
    return `${pendingSyncCount} change${pendingSyncCount === 1 ? '' : 's'} queued to sync.`
  })
  /**
   * The popover's live status: `pendingSyncLabel` once it has held for
   * `SYNC_STATUS_SETTLE_MS`, so counting while the member types is not
   * announced at every change.
   */
  pendingSyncStatus = $state('Checking pending changes…')
  workspaceCacheTimer: ReturnType<typeof setTimeout> | null = null
}

export const connectionState = new ConnectionState()

/**
 * FR-ACCESS-015: resolve again the references and linked-checklist entries
 * shown as not available offline. Run after the code that set the flag, so
 * an access model it rebuilds is used; skipped if the connection was lost
 * again meanwhile.
 */
function resolveAfterReconnect(): void {
  if (connectionState.networkOnline) syncReferenceTargets()
}

// A cleared device keeps no workspace cache the timer would write back
// (FR-SESSION-004).
onDeviceDataClear(() => {
  if (connectionState.workspaceCacheTimer) {
    clearTimeout(connectionState.workspaceCacheTimer)
    connectionState.workspaceCacheTimer = null
  }
})

/** What the member can do when this page cannot use the device's storage. */
const OFFLINE_STORAGE_PROBLEMS: Record<OfflineStorageProblem, string> = {
  stale:
    'A newer version of planrs was opened in another tab. Reload this page to keep saving changes on this device.',
  blocked:
    'Another tab has an older version of planrs open. Close or reload it to keep saving changes on this device.',
}

// Writes to the device fail, or wait, until the member reloads or closes a
// tab: say so once instead of losing them unseen.
onOfflineStorageProblem((problem) => {
  showWarning(OFFLINE_STORAGE_PROBLEMS[problem])
})

// Feature code uses this socket; it never branches on connectivity itself.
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
  // DR-0022: a document made offline is now on the server. Send what was
  // written to it meanwhile, whether or not it is on screen.
  onDocumentSynced: (id) => {
    void syncPendingUpdates(id).catch(() => undefined)
  },
  // FR-REL-049: mirror a replayed structural property patch into reactive state.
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
  },
  onPropertyPatchRejected: (_id, error) => {
    noticesState.editorError = errorText(error)
  },
  // FR-REL-044, FR-THEME-023: mirror replayed appearance changes into theme state.
  onAppearanceSynced: (saved) => applySyncedAppearance(saved),
  onAppearanceRejected: (error) => handleAppearanceSyncRejected(error),
  onTrashRejected: (_id, action, error) => {
    // Already in that state or gone: nothing the user needs to act on.
    if (/not found/i.test(errorText(error))) return
    showError(
      action === 'delete'
        ? `A page moved to the trash offline could not be trashed on the server: ${errorText(error)}`
        : `A page restored offline could not be restored on the server: ${errorText(error)}`,
    )
  },
  onDocumentRejected: (id, error, refusedKeys) => {
    // FR-SESSION-011: a refusal because the session ended says nothing about
    // the document; the queue keeps it, and so must the device.
    if (isSessionEndedError(error)) return
    const name = createdDocumentName(id)
    // The server will never hold this document, so its local copy and the
    // edits queued for it cannot be kept.
    documentsState.documents = documentsState.documents.filter(
      (document) => document.id !== id,
    )
    void forgetDocument(id)
    // FR-SYNC-038: one notice, naming what was lost. A writer that tells
    // the member itself claims its refused write from its outcome handler,
    // which runs before this.
    setTimeout(() => {
      if (refusedKeys.some((key) => refusalClaimed(key))) return
      const named = refusedKeys.length > 0 ? ', with the changes that named it' : ''
      showError(
        `${name} could not be saved to the server and was removed${named}: ${errorText(error)}`,
      )
    }, 0)
  },
  // FR-SYNC-038: the creation stays queued and is tried again; until it is
  // stored, nothing made on this device is sent.
  onCreationsStuck: (error) => {
    showWarning(
      `The server could not save something made on this device; your changes are kept here and will be sent once it can: ${errorText(error)}`,
    )
  },
  // FR-IMAGE-034: queued images and references belong to the device owner.
  deviceOwner: () => readDeviceOwner()?.user_id ?? null,
  // FR-IMAGE-069, FR-FILE-019, FR-SESSION-011, FR-SESSION-020: only the active
  // signed-in owner (never public mode or a held device) reads/reconciles
  // owner-scoped local blob metadata and cached bytes.
  activeOwner: () =>
    !deviceDataOnHold() &&
    authState.session !== null &&
    authState.session.user_id === readDeviceOwner()?.user_id
      ? authState.session.user_id
      : null,
  // FR-IMAGE-062, FR-IMAGE-063: fallback to bytes currently shown in memory.
  fallbackBlob: shownImage,
  // FR-IMAGE-032, FR-IMAGE-033
  onBlobsRejected: (rejected) => coreLifecycle.reportRejectedImages(rejected),
})

// FR-IMAGE-063: once a document's offline CRDT updates finish syncing to the
// server, verify and re-sync any cleaned-up blobs this device still holds.
onDocumentUpdatesSynced((id) => {
  void workspace.reconcileDocumentBlobs(id)
})

// DR-0051: a document made through a replica is sent at once when online.
setCreationFlush(() => workspace.flushDocumentMutations())

// FR-SYNC-037: the device rolled a document back to the server's state.
onUpdatesRefused(({ documentId, message, keys }) => {
  // A writer that tells the member itself what it lost claims its refusal
  // from its outcome handler, which runs before this.
  setTimeout(() => {
    if (keys.length > 0 && keys.every((key) => refusalClaimed(key))) return
    showError(
      `Some changes to ${refusedDocumentName(documentId)} could not be saved: ${message}`,
    )
  }, 0)
})

/** FR-SYNC-038: a document made on this device, as the member knows it. */
function createdDocumentName(id: DocumentId): string {
  const summary = documentsState.documents.find((document) => document.id === id)
  const title = summary?.properties.title
  const known =
    typeof title === 'string' && title.trim() !== ''
      ? title.trim()
      : documentsState.pageTitles[id]?.trim()
  return known ? `“${known}”` : 'Something created on this device'
}

/** FR-SYNC-037: what the member is told could not be saved. */
function refusedDocumentName(documentId: string): string {
  const title = tryDocumentId(documentId)
    ? documentsState.pageTitles[documentId as DocumentId]?.trim()
    : undefined
  return title ? `“${title}”` : 'a page'
}

// When an API call has proven the network is down, stop waiting on the
// WebSocket and let reference, checklist, and table subscriptions read the
// local cache immediately. Clear that state when connectivity returns so an
// already-open socket is not left reporting itself as offline.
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

/**
 * Count every local operation that still needs to reach the server: CRDT
 * updates, queued page creations and trash changes, queued property patches,
 * relation mutations, queued appearance updates, and queued image uploads and
 * references (FR-SESSION-003, FR-SESSION-010, FR-IMAGE-034, FR-REL-044).
 * Offline storage that cannot be read counts nothing from it, unless `strict`
 * asks for the failure instead: deleting the device data needs a count it can
 * trust (FR-SESSION-021).
 */
export async function countUnsentChanges({
  strict = false,
}: { strict?: boolean } = {}): Promise<number> {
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
    workspace.pendingAppearance()
  )
}

/**
 * DR-0022, DR-0111: replay all queued workspace mutations (creations,
 * structural property patches, trash changes, held CRDT updates, blobs, and
 * synced appearance updates) through `WorkspaceClient` once online and
 * owner-confirmed.
 */
export async function flushWorkspaceQueues(
  refreshTree = true,
): Promise<boolean> {
  if (!connectionState.networkOnline || !replayAllowed()) return false
  const changed = await workspace.flushAllQueues()
  if (changed && refreshTree) await coreLifecycle.resolvePageTree(true)
  return changed
}

/** FR-SIDEBAR-066–FR-SIDEBAR-072: the sync indicator's dot or ring. */
export const syncProgress = new SyncProgress()

/**
 * FR-SIDEBAR-068: while changes wait and the connection is up, they are
 * counted again after this long, doubling up to `SYNC_RECOUNT_MAX_MS` while
 * the count stays the same. Changes say when they join or leave a queue;
 * this catches a count that moved without a notice.
 */
export const SYNC_RECOUNT_MS = 300
export const SYNC_RECOUNT_MAX_MS = 5_000

/**
 * FR-SIDEBAR-074: how long the popover's status waits for the count to
 * settle, so a run of counts is announced once.
 */
export const SYNC_STATUS_SETTLE_MS = 1_000

let watchingUnsent = false
let unsentCounting = false
let unsentCountAgain = false
let unsentWaiting = 0
let unsentRecountDelay = SYNC_RECOUNT_MS
let unsentRecountTimer: ReturnType<typeof setTimeout> | null = null
let syncStatusTimer: ReturnType<typeof setTimeout> | null = null

/**
 * Count the unsent changes for the indicator, its accessible name, and the
 * popover (FR-SIDEBAR-073). One count runs at a time; changes heard
 * meanwhile ask for one more. A count that cannot read the device's storage
 * changes nothing shown: it is not taken for "nothing waits"
 * (FR-SIDEBAR-075).
 */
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
    // Storage that cannot be read leaves what is shown as it was.
  } finally {
    unsentCounting = false
  }
  // FR-SIDEBAR-068: a poll that finds nothing new waits longer next time;
  // a change heard or found starts again from the shortest wait.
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

/** The popover's status takes the count's label once it has held a while. */
function settleSyncStatus(): void {
  if (syncStatusTimer !== null) clearTimeout(syncStatusTimer)
  syncStatusTimer = setTimeout(showSyncStatusNow, SYNC_STATUS_SETTLE_MS)
}

function showSyncStatusNow(): void {
  if (syncStatusTimer !== null) clearTimeout(syncStatusTimer)
  syncStatusTimer = null
  connectionState.pendingSyncStatus = connectionState.pendingSyncLabel
}

// A cleared device has nothing left to count, and no database to open.
onDeviceDataClear(() => {
  stopIndicatorRecount()
  unsentWaiting = 0
})

/**
 * Keep the sync indicator current: count again whenever a queue of unsent
 * changes changes, and when the connection comes or goes. For an `$effect`,
 * which runs it again when the connection changes.
 */
export function watchSyncProgress(): () => void {
  const online = connectionState.connectionOnline
  return untrack(() => {
    watchingUnsent = true
    syncProgress.setOnline(online)
    stopIndicatorRecount()
    unsentRecountDelay = SYNC_RECOUNT_MS
    // A change heard counts at once, and polls from the shortest wait again.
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

/** Count the unsent changes again now, for the popover (FR-SIDEBAR-073). */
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
    // While offline `documents` only holds the filtered sidebar subset.
    // Keep the full online list so reference targets and page metadata are
    // still available on the next offline boot.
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
    // FR-SESSION-010, FR-SESSION-020: the server names the account first; an
    // ended, cleared, or other account's session replays nothing.
    if (!(await confirmAccountAfterReconnect())) return
    await refreshAccessRelations(true)
    await flushWorkspaceQueues(false)
    await coreLifecycle.resolvePageTree(true)
    await cleanupExcludedOfflinePages()
    await warmOfflineCache()
  })()
}

export function handleBrowserOffline(): void {
  // Flush the last full list before replacing it with the filtered subset.
  if (connectionState.workspaceCacheTimer) {
    clearTimeout(connectionState.workspaceCacheTimer)
    connectionState.workspaceCacheTimer = null
  }
  if (documentsState.documentsComplete)
    cacheJson('documents', documentsState.documents)
  documentsState.documentsComplete = false
  connectionState.networkOnline = false
  // Restrict the sidebar to the rotating offline set as soon as the
  // connection drops.
  documentsState.documents = filterReadableDocuments(
    offlineFilteredDocuments(documentsState.documents),
  )
  rebuildAccessControl()
}
