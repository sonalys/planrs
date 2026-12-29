import { untrack } from 'svelte'
import {
  cacheNotificationCursor,
  cacheNotificationReadIds,
  cacheOfflineNotifications,
  cacheServerNotifications,
  hasQueuedNotificationCursor,
  hasQueuedNotificationReads,
  listCachedDocumentIds,
  queueNotificationRead,
  readCachedNotificationCursor,
  readCachedNotificationReadIds,
  readCachedServerNotifications,
  readCachedState,
  readOfflineNotifications,
  readQueuedNotificationCursor,
  readQueuedNotificationReads,
  removeQueuedNotificationRead,
  snapshotFromState,
} from '@/lib/api/offline'
import type {
  NotificationLivePayload,
  RecurringTasksLivePayload,
} from '@/lib/api/socket'
import { errorText } from '@/lib/api/wasm'
import {
  evaluateRecurringTask,
  formatRecurringDueNotificationBody,
  normalizeRecurringTask,
  recurringScheduleSummary,
  recurringTaskTargetsUser,
} from '@/lib/api/wasmRecurring'
import type { EmittedNotification } from '@/lib/models/automations/automations'
import { tryDocumentId, tryUuid, type UserId } from '@/lib/models/ids'
import {
  RECURRING_REMINDER_TITLE,
  type RecurringTaskEvaluation,
  type RecurringTaskState,
} from '@/lib/models/page/recurring'
import type {
  CoreBlock,
  Snapshot,
  UserDirectoryEntry,
} from '@/lib/models/types'
import {
  compareNotificationDesc,
  cursorThroughAll,
  isNotificationRead,
  mergeNotifications,
  mergeReadCursors,
  type NotificationReadCursor,
  parseReadCursor,
  parseServerNotification,
  type UserNotification,
} from '@/lib/models/workspace/notifications'
import {
  cacheRoute,
  notificationsRouteHash,
  routeHash,
} from '@/lib/navigation/router'
import {
  isAndroidNative,
  syncAndroidRecurringSchedule,
} from '@/lib/utils/androidBridge'
import { canReadReference } from '@/lib/app/core/access.svelte'
import { authState } from '@/lib/app/core/auth.svelte'
import { connectionState, workspace } from '@/lib/app/core/connection.svelte'
import {
  documentsState,
  isDocumentTrashed,
  pageTitle,
} from '@/lib/app/core/documents.svelte'
import { setMobileSidebarOpen } from '@/lib/app/core/layout.svelte'
import { pushHistoryRoute } from '@/lib/navigation/overlayHistory'
import { coreLifecycle } from '@/lib/app/core/lifecycle'
import {
  type PendingNotificationReadRef,
  type PendingTaskCompletionRef,
  type PushReadFallbackMeta,
  readPendingNotificationReads,
  readPendingTaskCompletions,
  readRecurringSchedule,
  type ScheduledRecurringTask,
  writePendingNotificationReads,
  writePendingTaskCompletions,
  writeRecurringSchedule,
} from '@/lib/app/core/pushMetaDb'
import {
  completeRecurringTaskOnServer,
  dismissDisplayedNotifications,
  markPushNotificationReadOnServer,
  pushState,
  showMobileNotification,
  syncPeriodicRecurringCheck,
  type UserRecurringTaskItem,
} from '@/lib/app/core/pushNotifications.svelte'
import {
  openDocumentReference,
  openPageFocus,
  openRouteHash,
  routingState,
} from '@/lib/app/core/routing.svelte'
import { deviceDataOnHold } from '@/lib/app/core/session.svelte'
import {
  closeSelectedPage,
  pageDocumentState,
} from '@/lib/app/page/pageDocument.svelte'
import { membersState } from './members.svelte'
import { closeSettings } from './settings.svelte'

const MAX_OFFLINE_NOTIFICATIONS = 200
const MAX_OFFLINE_SCAN_DOCS = 64
const MIN_PERIODIC_SYNC_INTERVAL_MS = 3 * 60 * 60 * 1000
const MIN_WAKEUP_DELAY_MS = 1_000
const WS_REFRESH_TIMEOUT_MS = 5_000

class NotificationsState {
  pageOpen = $state(false)
  popoverOpen = $state(false)
  serverItems = $state<UserNotification[]>([])
  offlineItems = $state<UserNotification[]>([])
  readCursor = $state<NotificationReadCursor | null>(null)
  readIds = $state<Set<string>>(new Set())
  nextCursor = $state<string | null>(null)
  loading = $state(false)
  loadingMore = $state(false)
  loaded = $state(false)
  error = $state('')
  cursorSyncPending = $state(false)
  scheduledTasks = $state<ScheduledRecurringTask[]>([])
  scheduleLoaded = $state(false)
  scheduleUpdatedAtMs = $state(0)

  items = $derived(mergeNotifications(this.serverItems, this.offlineItems))

  unreadCount = $derived.by(() => {
    let count = 0
    for (const item of this.items) {
      if (!isNotificationRead(item, this.readCursor, this.readIds)) count += 1
    }
    return count
  })
}

export const notificationsState = new NotificationsState()

let wakeupTimer: ReturnType<typeof setTimeout> | null = null
let scannerActive = false
let scannerListenersAttached = false
let scanning = false
let checkingDue = false
let scheduleWarmedForUser: string | null = null
let persistedHydratedForUser: string | null = null
let persistedHadSchedule = false
let persistedHydratePromise: Promise<{
  hasPersisted: boolean
  skippedAny: boolean
}> | null = null
let inFlightLoad: Promise<void> | null = null
let pendingWsNotificationEvents: NotificationLivePayload[] = []
let pendingWsRecurringTasks: RecurringTasksLivePayload | null = null
let pendingWsRefreshResolve: (() => void) | null = null
let pendingWsRefreshTimer: ReturnType<typeof setTimeout> | null = null
const scheduledByDoc = new Map<string, ScheduledRecurringTask[]>()
const locallySyncedDocIds = new Set<string>()
const recurringPresenceCache = new Map<
  string,
  { state: Uint8Array; hasRecurring: boolean }
>()

async function yieldToMain(): Promise<void> {
  const scheduler = (
    globalThis as { scheduler?: { yield?: () => Promise<void> } }
  ).scheduler
  if (scheduler && typeof scheduler.yield === 'function') {
    await scheduler.yield()
    return
  }
  await new Promise<void>((resolve) => setTimeout(resolve, 0))
}

function makeOfflineId(prefix: string): string {
  const suffix =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
  return `offline:${prefix}:${suffix}`
}

function syncPendingFlag(): void {
  notificationsState.cursorSyncPending =
    hasQueuedNotificationCursor() || hasQueuedNotificationReads()
}

function isNotificationWindowUnfocused(): boolean {
  if (typeof document === 'undefined') return false
  if (document.visibilityState !== 'visible') return true
  return typeof document.hasFocus === 'function' && !document.hasFocus()
}

function notificationReadFallbackMeta(
  notification: UserNotification,
): PushReadFallbackMeta {
  const documentId =
    notification.document_id ??
    (notification.action.kind === 'redirect'
      ? notification.action.document_id
      : null)
  const blockId =
    notification.action.kind === 'redirect'
      ? (notification.action.block_id ?? null)
      : null
  return {
    kind: notification.kind,
    title: notification.title,
    ...(notification.body ? { body: notification.body } : {}),
    ...(documentId ? { documentId } : {}),
    ...(blockId ? { blockId } : {}),
    createdAt: notification.created_at,
  }
}

function fallbackMetaFromRef(
  ref: PendingNotificationReadRef,
): PushReadFallbackMeta | undefined {
  if (
    !ref.kind &&
    !ref.title &&
    !ref.body &&
    !ref.documentId &&
    !ref.blockId &&
    !ref.createdAt
  ) {
    return undefined
  }
  return {
    ...(ref.kind ? { kind: ref.kind } : {}),
    ...(ref.title ? { title: ref.title } : {}),
    ...(ref.body ? { body: ref.body } : {}),
    ...(ref.documentId ? { documentId: ref.documentId } : {}),
    ...(ref.blockId ? { blockId: ref.blockId } : {}),
    ...(ref.createdAt ? { createdAt: ref.createdAt } : {}),
  }
}

function isNotificationDocumentTrashed(
  notification: Pick<UserNotification, 'document_id'>,
): boolean {
  const docId = notification.document_id
    ? tryDocumentId(notification.document_id)
    : null
  return docId !== null && isDocumentTrashed(docId)
}

function sanitizeNotificationForTrashedTargets(
  notification: UserNotification,
): UserNotification {
  if (notification.action.kind !== 'redirect' || !notification.document_id) {
    return notification
  }
  const targetId = tryDocumentId(notification.action.document_id)
  if (
    targetId !== null &&
    targetId !== notification.document_id &&
    isDocumentTrashed(targetId)
  ) {
    return {
      ...notification,
      action: {
        kind: 'redirect',
        document_id: notification.document_id,
      },
    }
  }
  return notification
}

function pruneTrashedNotifications(extraTrashedIds?: readonly string[]): void {
  const extraSet =
    extraTrashedIds && extraTrashedIds.length > 0
      ? new Set(extraTrashedIds)
      : null
  const isTrashedId = (rawId: string | null | undefined): boolean => {
    if (!rawId) return false
    if (extraSet?.has(rawId)) return true
    const parsed = tryDocumentId(rawId)
    return parsed !== null && isDocumentTrashed(parsed)
  }
  const transformList = (
    list: readonly UserNotification[],
  ): { next: UserNotification[]; changed: boolean; dropped: UserNotification[] } => {
    let changed = false
    const next: UserNotification[] = []
    const dropped: UserNotification[] = []
    for (const item of list) {
      if (isTrashedId(item.document_id)) {
        changed = true
        dropped.push(item)
        continue
      }
      if (
        item.action.kind === 'redirect' &&
        item.document_id &&
        item.action.document_id !== item.document_id &&
        isTrashedId(item.action.document_id)
      ) {
        changed = true
        next.push({
          ...item,
          action: {
            kind: 'redirect',
            document_id: item.document_id,
          },
        })
        continue
      }
      next.push(item)
    }
    return { next, changed, dropped }
  }
  const serverResult = transformList(notificationsState.serverItems)
  if (serverResult.changed) {
    notificationsState.serverItems = serverResult.next
    cacheServerNotifications(serverResult.next)
  }
  const offlineResult = transformList(notificationsState.offlineItems)
  if (offlineResult.changed) {
    notificationsState.offlineItems = offlineResult.next
    cacheOfflineNotifications(offlineResult.next)
  }
  for (const dropped of [...serverResult.dropped, ...offlineResult.dropped]) {
    dismissNotificationInTray(dropped)
  }
}

function pruneSupersededOfflineItems(): void {
  if (notificationsState.offlineItems.length === 0) return
  const serverDedupKeys = new Set<string>()
  for (const item of notificationsState.serverItems) {
    if (item.dedup_key) serverDedupKeys.add(item.dedup_key)
  }
  if (serverDedupKeys.size === 0) return
  const next = notificationsState.offlineItems.filter(
    (item) => !item.dedup_key || !serverDedupKeys.has(item.dedup_key),
  )
  if (next.length !== notificationsState.offlineItems.length) {
    notificationsState.offlineItems = next
    cacheOfflineNotifications(next)
  }
}

function markLocalServerNotificationRead(id: string): void {
  const nowIso = new Date().toISOString()
  let updated = false
  const next = notificationsState.serverItems.map((item) => {
    if (item.id !== id || item.read_at) return item
    updated = true
    return { ...item, read_at: nowIso }
  })
  if (updated) {
    notificationsState.serverItems = next
    cacheServerNotifications(next)
    pruneConfirmedReadIds()
  }
}

function markLocalOfflineNotificationRead(id: string): void {
  const nowIso = new Date().toISOString()
  let updated = false
  const next = notificationsState.offlineItems.map((item) => {
    if (item.id !== id || item.read_at) return item
    updated = true
    return { ...item, read_at: nowIso }
  })
  if (updated) {
    notificationsState.offlineItems = next
    cacheOfflineNotifications(next)
  }
}

function dismissNotificationInTray(
  notification: Pick<UserNotification, 'id' | 'dedup_key'>,
): void {
  const id = notification.id
  const dedupKey = notification.dedup_key ?? null
  void dismissDisplayedNotifications((entry) => {
    if (entry.id && entry.id === id) return true
    if (
      entry.tag &&
      (entry.tag === id || (dedupKey !== null && entry.tag === dedupKey))
    ) {
      return true
    }
    return false
  })
}

function dismissReadNotificationsInTray(): void {
  const cursor = notificationsState.readCursor
  const readIds = notificationsState.readIds
  const readItemsById = new Set<string>()
  const readTags = new Set<string>()
  for (const item of notificationsState.items) {
    if (isNotificationRead(item, cursor, readIds)) {
      readItemsById.add(item.id)
      readTags.add(item.id)
      if (item.dedup_key) readTags.add(item.dedup_key)
    }
  }
  for (const id of readIds) {
    readItemsById.add(id)
    readTags.add(id)
  }
  const allCaughtUp =
    notificationsState.loaded && notificationsState.unreadCount === 0
  if (
    !allCaughtUp &&
    readItemsById.size === 0 &&
    readTags.size === 0 &&
    !cursor
  ) {
    return
  }
  void dismissDisplayedNotifications((entry) => {
    if (entry.kind === 'test' || entry.tag?.startsWith('test:')) return false
    if (allCaughtUp) return true
    if (entry.id && readItemsById.has(entry.id)) return true
    if (entry.tag && readTags.has(entry.tag)) return true
    if (cursor && entry.createdAt) {
      return isNotificationRead(
        { id: entry.id ?? '', created_at: entry.createdAt },
        cursor,
        readIds,
      )
    }
    return false
  })
}

function upsertServerNotification(
  incoming: UserNotification,
): UserNotification {
  const existing = notificationsState.serverItems.find(
    (item) =>
      item.id === incoming.id ||
      (incoming.dedup_key !== null && item.dedup_key === incoming.dedup_key),
  )
  const merged: UserNotification =
    !incoming.read_at && existing?.read_at
      ? { ...incoming, read_at: existing.read_at }
      : incoming
  const rest = notificationsState.serverItems.filter(
    (item) =>
      item.id !== merged.id &&
      (!merged.dedup_key || item.dedup_key !== merged.dedup_key),
  )
  const next = [merged, ...rest].sort(compareNotificationDesc)
  notificationsState.serverItems = next
  cacheServerNotifications(next)
  pruneSupersededOfflineItems()
  return merged
}

function pruneConfirmedReadIds(): void {
  if (notificationsState.readIds.size === 0) return
  const pendingServerIds = new Set(readQueuedNotificationReads())
  const serverById = new Map(
    notificationsState.serverItems.map((item) => [item.id, item]),
  )
  const cursor = hasQueuedNotificationCursor()
    ? null
    : notificationsState.readCursor
  let changed = false
  const next = new Set<string>()
  for (const id of notificationsState.readIds) {
    if (pendingServerIds.has(id)) {
      next.add(id)
      continue
    }
    const serverItem = serverById.get(id)
    if (serverItem?.read_at) {
      changed = true
      continue
    }
    if (cursor && serverItem && isNotificationRead(serverItem, cursor, null)) {
      changed = true
      continue
    }
    next.add(id)
  }
  if (changed) {
    notificationsState.readIds = next
    cacheNotificationReadIds(next)
  }
}

async function enqueuePendingMobileNotificationRead(
  id: string | null,
  dedupKey: string | null,
  meta?: PushReadFallbackMeta | null,
): Promise<void> {
  if (!id && !dedupKey) return
  const existing = await readPendingNotificationReads()
  const entryIndex = existing.findIndex(
    (entry) =>
      entry.id === (id ?? null) && entry.dedupKey === (dedupKey ?? null),
  )
  const nextEntry: PendingNotificationReadRef = {
    id: id ?? null,
    dedupKey: dedupKey ?? null,
    ...(meta?.kind ? { kind: meta.kind } : {}),
    ...(meta?.title ? { title: meta.title } : {}),
    ...(meta?.body ? { body: meta.body } : {}),
    ...(meta?.documentId ? { documentId: meta.documentId } : {}),
    ...(meta?.blockId ? { blockId: meta.blockId } : {}),
    ...(meta?.createdAt ? { createdAt: meta.createdAt } : {}),
  }
  if (entryIndex === -1) {
    await writePendingNotificationReads([...existing, nextEntry])
  } else if (meta) {
    const updated = [...existing]
    updated[entryIndex] = { ...updated[entryIndex], ...nextEntry }
    await writePendingNotificationReads(updated)
  }
}

function hydrateFromCache(): void {
  if (notificationsState.serverItems.length === 0) {
    notificationsState.serverItems = readCachedServerNotifications()
  }
  if (notificationsState.offlineItems.length === 0) {
    notificationsState.offlineItems = readOfflineNotifications()
  }
  notificationsState.readCursor = mergeReadCursors(
    notificationsState.readCursor,
    readCachedNotificationCursor(),
  )
  const cachedIds = readCachedNotificationReadIds()
  if (cachedIds.length > 0) {
    const mergedIds = new Set(notificationsState.readIds)
    for (const id of cachedIds) mergedIds.add(id)
    notificationsState.readIds = mergedIds
  }
  pruneSupersededOfflineItems()
  pruneTrashedNotifications()
  syncPendingFlag()
}

function appendOfflineNotifications(
  incoming: readonly UserNotification[],
): void {
  if (incoming.length === 0) return
  const existing = notificationsState.offlineItems
  const seenDedup = new Set<string>()
  const seenIds = new Set<string>()
  for (const item of existing) {
    seenIds.add(item.id)
    if (item.dedup_key) seenDedup.add(item.dedup_key)
  }
  const added: UserNotification[] = []
  for (const rawItem of incoming) {
    if (isNotificationDocumentTrashed(rawItem)) continue
    const item = sanitizeNotificationForTrashedTargets(rawItem)
    if (seenIds.has(item.id)) continue
    if (item.dedup_key && seenDedup.has(item.dedup_key)) continue
    seenIds.add(item.id)
    if (item.dedup_key) seenDedup.add(item.dedup_key)
    added.push(item)
  }
  if (added.length === 0) return
  const next = [...added, ...existing]
    .sort(compareNotificationDesc)
    .slice(0, MAX_OFFLINE_NOTIFICATIONS)
  notificationsState.offlineItems = next
  cacheOfflineNotifications(next)
}

export function isUnreadNotification(notification: UserNotification): boolean {
  return !isNotificationRead(
    notification,
    notificationsState.readCursor,
    notificationsState.readIds,
  )
}

function resolvePendingWsRefresh(): void {
  if (pendingWsRefreshTimer !== null) {
    clearTimeout(pendingWsRefreshTimer)
    pendingWsRefreshTimer = null
  }
  const resolve = pendingWsRefreshResolve
  pendingWsRefreshResolve = null
  resolve?.()
}

export function clearNotificationsState(): void {
  stopOfflineNotificationScanner()
  resolvePendingWsRefresh()
  pendingWsNotificationEvents = []
  pendingWsRecurringTasks = null
  recurringPresenceCache.clear()
  scheduledByDoc.clear()
  locallySyncedDocIds.clear()
  scheduleWarmedForUser = null
  persistedHydratedForUser = null
  persistedHadSchedule = false
  persistedHydratePromise = null
  inFlightLoad = null
  notificationsState.pageOpen = false
  notificationsState.popoverOpen = false
  notificationsState.serverItems = []
  notificationsState.offlineItems = []
  notificationsState.scheduledTasks = []
  notificationsState.scheduleLoaded = false
  notificationsState.scheduleUpdatedAtMs = 0
  notificationsState.readCursor = null
  notificationsState.readIds = new Set()
  notificationsState.nextCursor = null
  notificationsState.loading = false
  notificationsState.loadingMore = false
  notificationsState.loaded = false
  notificationsState.error = ''
  notificationsState.cursorSyncPending = false
}

export function applySyncedNotification(notification: UserNotification): void {
  if (isNotificationDocumentTrashed(notification)) {
    dismissNotificationInTray(notification)
    return
  }
  const merged = upsertServerNotification(
    sanitizeNotificationForTrashedTargets(notification),
  )
  if (merged.read_at) {
    pruneConfirmedReadIds()
    dismissNotificationInTray(merged)
  }
  syncPendingFlag()
}

export function applySyncedNotificationCursor(
  cursor: NotificationReadCursor,
): void {
  const merged = mergeReadCursors(notificationsState.readCursor, cursor)
  if (merged) {
    notificationsState.readCursor = merged
    cacheNotificationCursor(merged)
    pruneConfirmedReadIds()
    dismissReadNotificationsInTray()
  }
  syncPendingFlag()
}

export function syncNotificationsFromStorage(): void {
  if (!authState.session) return
  const cachedServer = readCachedServerNotifications()
  if (cachedServer.length > 0) {
    const currentById = new Map(
      notificationsState.serverItems.map((item) => [item.id, item]),
    )
    const merged = cachedServer.map((item) => {
      const current = currentById.get(item.id)
      if (!item.read_at && current?.read_at) {
        return { ...item, read_at: current.read_at }
      }
      return item
    })
    const seen = new Set(merged.map((item) => item.id))
    for (const item of notificationsState.serverItems) {
      if (!seen.has(item.id)) merged.push(item)
    }
    notificationsState.serverItems = merged.sort(compareNotificationDesc)
  }
  const cachedOffline = readOfflineNotifications()
  if (cachedOffline.length > 0 || notificationsState.offlineItems.length > 0) {
    const currentOfflineById = new Map(
      notificationsState.offlineItems.map((item) => [item.id, item]),
    )
    const mergedOffline = cachedOffline.map((item) => {
      const current = currentOfflineById.get(item.id)
      if (!item.read_at && current?.read_at) {
        return { ...item, read_at: current.read_at }
      }
      return item
    })
    notificationsState.offlineItems = mergedOffline.sort(
      compareNotificationDesc,
    )
  }
  pruneSupersededOfflineItems()
  pruneTrashedNotifications()
  const nextCursor = mergeReadCursors(
    notificationsState.readCursor,
    readCachedNotificationCursor(),
  )
  if (nextCursor) {
    notificationsState.readCursor = nextCursor
  }
  const cachedIds = readCachedNotificationReadIds()
  if (cachedIds.length > 0) {
    const mergedIds = new Set(notificationsState.readIds)
    let changed = false
    for (const id of cachedIds) {
      if (!mergedIds.has(id)) {
        mergedIds.add(id)
        changed = true
      }
    }
    if (changed) notificationsState.readIds = mergedIds
  }
  syncPendingFlag()
  dismissReadNotificationsInTray()
}

function applyNotificationsSnapshot(snapshot: {
  items: unknown[]
  next_cursor?: string
  read_cursor?: unknown
}): void {
  const wasLoaded = notificationsState.loaded
  const previousIds = new Set<string>()
  const previousDedupKeys = new Set<string>()
  const currentReadAtById = new Map<string, string>()
  for (const item of notificationsState.serverItems) {
    previousIds.add(item.id)
    if (item.dedup_key) previousDedupKeys.add(item.dedup_key)
    if (item.read_at) currentReadAtById.set(item.id, item.read_at)
  }
  const queuedReadIds = new Set(readQueuedNotificationReads())
  const nowIso = new Date().toISOString()

  const parsedItems: UserNotification[] = []
  for (const raw of snapshot.items) {
    const parsed = parseServerNotification(raw)
    if (!parsed) continue
    if (isNotificationDocumentTrashed(parsed)) {
      dismissNotificationInTray(parsed)
      continue
    }
    let item = sanitizeNotificationForTrashedTargets(parsed)
    if (!item.read_at) {
      const existingReadAt = currentReadAtById.get(item.id)
      if (existingReadAt) {
        item = { ...item, read_at: existingReadAt }
      } else if (queuedReadIds.has(item.id)) {
        item = { ...item, read_at: nowIso }
      }
    }
    parsedItems.push(item)
  }
  parsedItems.sort(compareNotificationDesc)

  notificationsState.serverItems = parsedItems
  cacheServerNotifications(parsedItems)
  pruneSupersededOfflineItems()
  pruneTrashedNotifications()
  notificationsState.nextCursor =
    typeof snapshot.next_cursor === 'string' && snapshot.next_cursor !== ''
      ? snapshot.next_cursor
      : null

  const parsedCursor = parseReadCursor(snapshot.read_cursor)
  const queuedCursor = readQueuedNotificationCursor()?.cursor ?? null
  const mergedCursor = mergeReadCursors(
    mergeReadCursors(notificationsState.readCursor, queuedCursor),
    parsedCursor,
  )
  notificationsState.readCursor = mergedCursor
  if (mergedCursor) cacheNotificationCursor(mergedCursor)

  notificationsState.loaded = true
  notificationsState.loading = false
  notificationsState.error = ''
  resolvePendingWsRefresh()
  pruneConfirmedReadIds()
  dismissReadNotificationsInTray()
  syncPendingFlag()

  if (wasLoaded && isNotificationWindowUnfocused() && !hasActiveServerPush()) {
    for (const item of parsedItems) {
      const seenBefore =
        previousIds.has(item.id) ||
        (typeof item.dedup_key === 'string' &&
          previousDedupKeys.has(item.dedup_key))
      if (!seenBefore && isUnreadNotification(item)) {
        void showMobileNotification(
          {
            title: item.title,
            body: item.body,
            tag: item.dedup_key ?? item.id,
            url: notificationActionUrl(item),
            id: item.id,
            kind: item.kind,
            documentId: item.document_id,
            blockId: item.action.block_id ?? null,
            createdAt: item.created_at,
          },
          (url, id, tag) => {
            void openMobileNotificationTarget(url, id, tag)
          },
        )
      }
    }
  }
}

export function handleLiveNotificationEvent(
  payload: NotificationLivePayload,
): void {
  if (!authState.session) {
    if (payload.snapshot) {
      pendingWsNotificationEvents = [payload]
    } else if (pendingWsNotificationEvents.length < 64) {
      pendingWsNotificationEvents.push(payload)
    }
    return
  }
  if (payload.snapshot) {
    applyNotificationsSnapshot(payload.snapshot)
    return
  }
  const parsedNotification = parseServerNotification(payload.notification)
  if (parsedNotification) {
    if (isNotificationDocumentTrashed(parsedNotification)) {
      dismissNotificationInTray(parsedNotification)
    } else {
      const sanitized =
        sanitizeNotificationForTrashedTargets(parsedNotification)
      const previouslySeen = notificationsState.serverItems.some(
        (item) =>
          item.id === sanitized.id ||
          (sanitized.dedup_key !== null &&
            item.dedup_key === sanitized.dedup_key),
      )
      const merged = upsertServerNotification(sanitized)
      if (merged.read_at) {
        pruneConfirmedReadIds()
        dismissNotificationInTray(merged)
      }
      if (
        !previouslySeen &&
        isUnreadNotification(merged) &&
        isNotificationWindowUnfocused() &&
        !hasActiveServerPush()
      ) {
        void showMobileNotification(
          {
            title: merged.title,
            body: merged.body,
            tag: merged.dedup_key ?? merged.id,
            url: notificationActionUrl(merged),
            id: merged.id,
            kind: merged.kind,
            documentId: merged.document_id,
            blockId: merged.action.block_id ?? null,
            createdAt: merged.created_at,
          },
          (url, id, tag) => {
            void openMobileNotificationTarget(url, id, tag)
          },
        )
      }
    }
  }
  const parsedCursor = parseReadCursor(payload.read_cursor)
  if (parsedCursor) {
    applySyncedNotificationCursor(parsedCursor)
  }
  if (!parsedNotification && !parsedCursor) {
    workspace.requestNotificationsRefresh()
  }
}

function parseRecurringTaskItem(raw: unknown): UserRecurringTaskItem | null {
  if (!raw || typeof raw !== 'object') return null
  const item = raw as Partial<UserRecurringTaskItem>
  if (
    typeof item.document_id !== 'string' ||
    typeof item.task_id !== 'string' ||
    typeof item.title !== 'string' ||
    typeof item.due_at_ms !== 'number' ||
    !Number.isFinite(item.due_at_ms) ||
    typeof item.occurrence_key !== 'string' ||
    typeof item.dedup_key !== 'string' ||
    typeof item.url !== 'string'
  ) {
    return null
  }
  return {
    document_id: item.document_id,
    document_title:
      typeof item.document_title === 'string'
        ? item.document_title
        : 'Untitled',
    task_id: item.task_id,
    title: item.title,
    status: typeof item.status === 'string' ? item.status : 'upcoming',
    due: item.due === true,
    due_at_ms: item.due_at_ms,
    occurrence_key: item.occurrence_key,
    dedup_key: item.dedup_key,
    completed_count:
      typeof item.completed_count === 'number' ? item.completed_count : 0,
    last_completion_id:
      typeof item.last_completion_id === 'string'
        ? item.last_completion_id
        : null,
    schedule_summary:
      typeof item.schedule_summary === 'string'
        ? item.schedule_summary
        : undefined,
    schedule_mode:
      typeof item.schedule_mode === 'string' ? item.schedule_mode : undefined,
    rotation_mode:
      typeof item.rotation_mode === 'string' ? item.rotation_mode : undefined,
    assignee_name:
      typeof item.assignee_name === 'string' ? item.assignee_name : null,
    next_assignee_name:
      typeof item.next_assignee_name === 'string'
        ? item.next_assignee_name
        : null,
    rotates_to_other: item.rotates_to_other === true,
    assignee_pool: Array.isArray(item.assignee_pool)
      ? item.assignee_pool.filter(
          (entry): entry is string => typeof entry === 'string',
        )
      : undefined,
    assignee_pool_count:
      typeof item.assignee_pool_count === 'number'
        ? item.assignee_pool_count
        : undefined,
    notification_title:
      typeof item.notification_title === 'string'
        ? item.notification_title
        : RECURRING_REMINDER_TITLE,
    notification_body:
      typeof item.notification_body === 'string'
        ? item.notification_body
        : formatRecurringDueNotificationBody(item.title),
    url: item.url,
  }
}

export function handleLiveRecurringTasksEvent(
  payload: RecurringTasksLivePayload,
): void {
  const currentUserId = authState.session?.user_id ?? null
  if (!currentUserId) {
    pendingWsRecurringTasks = payload
    return
  }
  const checkedAtMs =
    typeof payload.checked_at_ms === 'number' &&
    Number.isFinite(payload.checked_at_ms)
      ? payload.checked_at_ms
      : Date.now()
  const previousItems = flattenedScheduledTasks()
  const wasLoaded = notificationsState.scheduleLoaded
  const nextByDoc = new Map<string, ScheduledRecurringTask[]>()
  for (const raw of payload.tasks) {
    const task = parseRecurringTaskItem(raw)
    if (!task) continue
    const entry: ScheduledRecurringTask = {
      docId: task.document_id,
      taskId: task.task_id,
      title: task.title,
      dueAtMs: task.due_at_ms,
      occurrenceKey: task.occurrence_key,
      dedupKey: task.dedup_key,
      url: task.url,
      documentTitle: task.document_title,
      status: task.status,
      completedCount: task.completed_count,
      ...(task.last_completion_id
        ? { lastCompletionId: task.last_completion_id }
        : {}),
      ...(task.schedule_summary
        ? { scheduleSummary: task.schedule_summary }
        : {}),
      ...(task.schedule_mode ? { scheduleMode: task.schedule_mode } : {}),
      ...(task.rotation_mode ? { rotationMode: task.rotation_mode } : {}),
      ...(task.assignee_name ? { assigneeName: task.assignee_name } : {}),
      ...(task.next_assignee_name &&
      task.next_assignee_name !== task.assignee_name
        ? { nextAssigneeName: task.next_assignee_name }
        : {}),
      ...(task.rotates_to_other !== undefined
        ? { rotatesToOther: task.rotates_to_other }
        : {}),
      ...(Array.isArray(task.assignee_pool) && task.assignee_pool.length > 0
        ? { assigneePool: task.assignee_pool }
        : {}),
      ...(typeof task.assignee_pool_count === 'number' &&
      task.assignee_pool_count > 0
        ? { assigneePoolCount: task.assignee_pool_count }
        : {}),
      syncedAtMs: checkedAtMs,
    }
    const list = nextByDoc.get(task.document_id) ?? []
    list.push(entry)
    nextByDoc.set(task.document_id, list)
  }
  persistedHydratedForUser = currentUserId
  persistedHadSchedule = true
  scheduledByDoc.clear()
  for (const [docId, entries] of nextByDoc) {
    scheduledByDoc.set(docId, entries)
  }
  const nextItems = flattenedScheduledTasks()
  const changed = !wasLoaded || !sameScheduledTaskList(previousItems, nextItems)
  const updatedAtMs = changed
    ? Math.max(
        Date.now(),
        checkedAtMs,
        notificationsState.scheduleUpdatedAtMs + 1,
      )
    : Math.max(checkedAtMs, notificationsState.scheduleUpdatedAtMs)
  void persistRecurringSchedule(currentUserId, updatedAtMs)
  rescheduleNextRecurringWakeup()
}

export function initNotificationsSession(): void {
  if (!authState.session) {
    clearNotificationsState()
    return
  }
  hydrateFromCache()
  const bufferedNotifications = pendingWsNotificationEvents
  pendingWsNotificationEvents = []
  for (const event of bufferedNotifications) {
    handleLiveNotificationEvent(event)
  }
  const bufferedRecurring = pendingWsRecurringTasks
  pendingWsRecurringTasks = null
  if (bufferedRecurring) {
    handleLiveRecurringTasksEvent(bufferedRecurring)
  }
  startOfflineNotificationScanner()
  if (!connectionState.connectionOnline && !notificationsState.loaded) {
    notificationsState.loaded = true
    void scanOfflineDueRecurringTasks()
  }
}

export function handleNotificationsTransportConnected(): void {
  clearWakeupTimer()
}

export function handleNotificationsTransportDisconnected(): void {
  resolvePendingWsRefresh()
  if (!scannerActive || !authState.session) return
  rescheduleNextRecurringWakeup()
  if (!notificationsState.scheduleLoaded) {
    void backfillRecurringScheduleFromCache(authState.session.user_id)
  }
}

export async function loadNotifications(): Promise<void> {
  if (!authState.session) {
    clearNotificationsState()
    return
  }
  if (inFlightLoad) return inFlightLoad
  const run = (async () => {
    hydrateFromCache()
    notificationsState.loading = true
    notificationsState.error = ''
    try {
      if (connectionState.networkOnline) {
        await flushPendingMobileTaskCompletions()
        await flushPendingMobileNotificationReads()
      }
      if (
        connectionState.connectionOnline &&
        workspace.requestNotificationsRefresh()
      ) {
        await new Promise<void>((resolve) => {
          resolvePendingWsRefresh()
          pendingWsRefreshResolve = resolve
          pendingWsRefreshTimer = setTimeout(() => {
            resolvePendingWsRefresh()
          }, WS_REFRESH_TIMEOUT_MS)
        })
        return
      }
      const page = await workspace.myNotifications(null, 30)
      const currentReadAtById = new Map<string, string>()
      for (const item of notificationsState.serverItems) {
        if (item.read_at) currentReadAtById.set(item.id, item.read_at)
      }
      let preservedReadAt = false
      const mergedItems = page.items.map((item) => {
        if (!item.read_at) {
          const existingReadAt = currentReadAtById.get(item.id)
          if (existingReadAt) {
            preservedReadAt = true
            return { ...item, read_at: existingReadAt }
          }
        }
        return item
      })
      notificationsState.serverItems = mergedItems
      if (preservedReadAt) {
        cacheServerNotifications(mergedItems)
      }
      pruneSupersededOfflineItems()
      pruneTrashedNotifications()
      notificationsState.nextCursor = page.next_cursor
      const mergedCursor = mergeReadCursors(
        notificationsState.readCursor,
        page.read_cursor,
      )
      notificationsState.readCursor = mergedCursor
      if (mergedCursor) cacheNotificationCursor(mergedCursor)
      notificationsState.loaded = true
      pruneConfirmedReadIds()
      dismissReadNotificationsInTray()
    } catch (error) {
      notificationsState.error = errorText(error)
    } finally {
      notificationsState.loading = false
      syncPendingFlag()
    }
    if (!connectionState.connectionOnline) void scanOfflineDueRecurringTasks()
  })().finally(() => {
    if (inFlightLoad === run) inFlightLoad = null
  })
  inFlightLoad = run
  return run
}

export async function loadMoreNotifications(): Promise<void> {
  if (
    !authState.session ||
    notificationsState.loadingMore ||
    !notificationsState.nextCursor
  ) {
    return
  }
  notificationsState.loadingMore = true
  notificationsState.error = ''
  try {
    const page = await workspace.myNotifications(
      notificationsState.nextCursor,
      30,
    )
    const existingIds = new Set(
      notificationsState.serverItems.map((item) => item.id),
    )
    const appended = page.items.filter((item) => !existingIds.has(item.id))
    notificationsState.serverItems = [
      ...notificationsState.serverItems,
      ...appended,
    ].sort(compareNotificationDesc)
    notificationsState.nextCursor = page.next_cursor
    if (page.read_cursor) {
      applySyncedNotificationCursor(page.read_cursor)
    }
  } catch (error) {
    notificationsState.error = errorText(error)
  } finally {
    notificationsState.loadingMore = false
  }
}

async function persistCursor(cursor: NotificationReadCursor): Promise<void> {
  const merged = mergeReadCursors(notificationsState.readCursor, cursor)
  if (!merged) return
  notificationsState.readCursor = merged
  cacheNotificationCursor(merged)
  try {
    const saved = await workspace.setMyNotificationReadCursor(merged)
    applySyncedNotificationCursor(saved)
  } catch {
    syncPendingFlag()
  }
}

export async function markNotificationRead(
  notification: UserNotification,
): Promise<void> {
  if (!authState.session) return
  if (
    isNotificationRead(
      notification,
      notificationsState.readCursor,
      notificationsState.readIds,
    )
  ) {
    return
  }
  const nextIds = new Set(notificationsState.readIds)
  nextIds.add(notification.id)
  notificationsState.readIds = nextIds
  cacheNotificationReadIds(nextIds)
  dismissNotificationInTray(notification)
  const fallbackMeta = notificationReadFallbackMeta(notification)
  if (notification.source === 'server') {
    let synced = false
    try {
      const updated = await workspace.markMyNotificationRead(notification.id)
      const queuedLocally = readQueuedNotificationReads().includes(
        notification.id,
      )
      if (updated) {
        applySyncedNotification(updated)
        if (!queuedLocally) {
          synced = true
        }
      }
    } catch {}
    if (!synced) {
      const canUseRestFallback =
        connectionState.networkOnline && !deviceDataOnHold()
      const pushed = canUseRestFallback
        ? await markPushNotificationReadOnServer(
            notification.id,
            notification.dedup_key ?? null,
            fallbackMeta,
          )
        : false
      if (pushed) {
        removeQueuedNotificationRead(notification.id)
        markLocalServerNotificationRead(notification.id)
      } else {
        queueNotificationRead(notification.id)
        if (notification.dedup_key) {
          await enqueuePendingMobileNotificationRead(
            notification.id,
            notification.dedup_key,
            fallbackMeta,
          )
        }
      }
    }
    syncPendingFlag()
  } else {
    markLocalOfflineNotificationRead(notification.id)
    if (notification.dedup_key) {
      const synced = await markNotificationReadByPushRef(
        null,
        notification.dedup_key,
        fallbackMeta,
      )
      if (!synced) {
        await enqueuePendingMobileNotificationRead(
          null,
          notification.dedup_key,
          fallbackMeta,
        )
      }
    }
  }
}

export async function markNotificationReadByPushRef(
  id: string | null,
  dedupKey: string | null,
  meta?: PushReadFallbackMeta | null,
): Promise<boolean> {
  if (!authState.session) return false
  const normalizedId = id?.trim() || null
  const normalizedDedup = dedupKey?.trim() || null
  if (!normalizedId && !normalizedDedup) return true

  const matching = notificationsState.items.filter(
    (item) =>
      (normalizedId !== null && item.id === normalizedId) ||
      (normalizedDedup !== null && item.dedup_key === normalizedDedup),
  )

  const nextIds = new Set(notificationsState.readIds)
  let idsChanged = false
  if (normalizedId && !nextIds.has(normalizedId)) {
    nextIds.add(normalizedId)
    idsChanged = true
  }
  for (const item of matching) {
    if (!nextIds.has(item.id)) {
      nextIds.add(item.id)
      idsChanged = true
    }
  }
  if (idsChanged) {
    notificationsState.readIds = nextIds
    cacheNotificationReadIds(nextIds)
  }

  const readAtNow = new Date().toISOString()
  const hasMatchingServer = matching.some((item) => item.source === 'server')
  if (hasMatchingServer) {
    let serverUpdated = false
    const updatedServer = notificationsState.serverItems.map((item) => {
      const matched =
        (normalizedId !== null && item.id === normalizedId) ||
        (normalizedDedup !== null && item.dedup_key === normalizedDedup)
      if (!matched || item.read_at) return item
      serverUpdated = true
      return { ...item, read_at: readAtNow }
    })
    if (serverUpdated) {
      notificationsState.serverItems = updatedServer
      cacheServerNotifications(updatedServer)
    }
  }

  const matchingOffline = notificationsState.offlineItems.find(
    (item) =>
      (normalizedId !== null && item.id === normalizedId) ||
      (normalizedDedup !== null && item.dedup_key === normalizedDedup),
  )
  if (matchingOffline) {
    let offlineUpdated = false
    const updatedOffline = notificationsState.offlineItems.map((item) => {
      const matched =
        (normalizedId !== null && item.id === normalizedId) ||
        (normalizedDedup !== null && item.dedup_key === normalizedDedup)
      if (!matched || item.read_at) return item
      offlineUpdated = true
      return { ...item, read_at: readAtNow }
    })
    if (offlineUpdated) {
      notificationsState.offlineItems = updatedOffline
      cacheOfflineNotifications(updatedOffline)
    }
  }

  void dismissDisplayedNotifications((entry) => {
    if (normalizedId !== null && entry.id === normalizedId) return true
    if (
      entry.tag !== null &&
      ((normalizedId !== null && entry.tag === normalizedId) ||
        (normalizedDedup !== null && entry.tag === normalizedDedup))
    ) {
      return true
    }
    return false
  })

  if (!connectionState.networkOnline) {
    return false
  }
  const effectiveMeta =
    meta ??
    (matchingOffline && !hasMatchingServer
      ? notificationReadFallbackMeta(matchingOffline)
      : undefined)
  return effectiveMeta
    ? markPushNotificationReadOnServer(
        normalizedId,
        normalizedDedup,
        effectiveMeta,
      )
    : markPushNotificationReadOnServer(normalizedId, normalizedDedup)
}

export function markLocalNotificationDismissed(
  id: string | null,
  dedupKey: string | null,
): void {
  if (!authState.session) return
  const normalizedId = id?.trim() || null
  const normalizedDedup = dedupKey?.trim() || null
  if (!normalizedId && !normalizedDedup) return

  const matching = notificationsState.items.filter(
    (item) =>
      (normalizedId !== null && item.id === normalizedId) ||
      (normalizedDedup !== null && item.dedup_key === normalizedDedup),
  )

  const nextIds = new Set(notificationsState.readIds)
  let idsChanged = false
  if (normalizedId && !nextIds.has(normalizedId)) {
    nextIds.add(normalizedId)
    idsChanged = true
  }
  for (const item of matching) {
    if (!nextIds.has(item.id)) {
      nextIds.add(item.id)
      idsChanged = true
    }
  }
  if (idsChanged) {
    notificationsState.readIds = nextIds
    cacheNotificationReadIds(nextIds)
  }

  const readAtNow = new Date().toISOString()
  if (matching.some((item) => item.source === 'server')) {
    let serverUpdated = false
    const updatedServer = notificationsState.serverItems.map((item) => {
      const matched =
        (normalizedId !== null && item.id === normalizedId) ||
        (normalizedDedup !== null && item.dedup_key === normalizedDedup)
      if (!matched || item.read_at) return item
      serverUpdated = true
      return { ...item, read_at: readAtNow }
    })
    if (serverUpdated) {
      notificationsState.serverItems = updatedServer
      cacheServerNotifications(updatedServer)
    }
  }

  if (matching.some((item) => item.source === 'offline')) {
    let offlineUpdated = false
    const updatedOffline = notificationsState.offlineItems.map((item) => {
      const matched =
        (normalizedId !== null && item.id === normalizedId) ||
        (normalizedDedup !== null && item.dedup_key === normalizedDedup)
      if (!matched || item.read_at) return item
      offlineUpdated = true
      return { ...item, read_at: readAtNow }
    })
    if (offlineUpdated) {
      notificationsState.offlineItems = updatedOffline
      cacheOfflineNotifications(updatedOffline)
    }
  }

  void dismissDisplayedNotifications((entry) => {
    if (normalizedId !== null && entry.id === normalizedId) return true
    if (
      entry.tag !== null &&
      ((normalizedId !== null && entry.tag === normalizedId) ||
        (normalizedDedup !== null && entry.tag === normalizedDedup))
    ) {
      return true
    }
    return false
  })
}

export async function flushPendingMobileTaskCompletions(): Promise<void> {
  if (!authState.session) return
  const pending = await readPendingTaskCompletions()
  if (pending.length === 0) return
  const remaining: PendingTaskCompletionRef[] = []
  for (let i = 0; i < pending.length; i += 1) {
    const ref = pending[i]
    const status = await completeRecurringTaskOnServer(ref)
    if (status === 'unauthorized') {
      await writePendingTaskCompletions([])
      return
    }
    if (status === 'retry') {
      remaining.push(...pending.slice(i))
      break
    }
    if (status === 'synced' && ref.dedupKey) {
      markLocalNotificationDismissed(null, ref.dedupKey)
    }
  }
  await writePendingTaskCompletions(remaining)
}

export async function flushPendingMobileNotificationReads(): Promise<void> {
  if (!authState.session) return
  const pending = await readPendingNotificationReads()
  if (pending.length === 0) return
  const remaining: PendingNotificationReadRef[] = []
  for (const ref of pending) {
    const synced = await markNotificationReadByPushRef(
      ref.id,
      ref.dedupKey,
      fallbackMetaFromRef(ref),
    )
    if (!synced) remaining.push(ref)
  }
  await writePendingNotificationReads(remaining)
}

export async function openMobileNotificationTarget(
  url: string,
  id: string | null,
  tag: string | null,
): Promise<void> {
  notificationsState.popoverOpen = false
  const navPromise =
    typeof window !== 'undefined' && typeof url === 'string'
      ? openRouteHash(url)
      : Promise.resolve(false)
  const readPromise = (async () => {
    const synced = await markNotificationReadByPushRef(id, tag)
    if (!synced && (id || tag)) {
      await enqueuePendingMobileNotificationRead(id, tag)
    }
  })()
  await Promise.all([navPromise, readPromise])
}

export async function markAllNotificationsRead(): Promise<void> {
  if (!authState.session) return
  notificationsState.readIds = new Set()
  cacheNotificationReadIds([])
  await persistCursor(cursorThroughAll(notificationsState.items))
  dismissReadNotificationsInTray()
}

export function closeNotifications(): void {
  notificationsState.pageOpen = false
}

export function toggleNotificationsPopover(): void {
  const next = !notificationsState.popoverOpen
  notificationsState.popoverOpen = next
  if (next && authState.session) {
    if (!notificationsState.loaded) {
      hydrateFromCache()
    }
    if (!connectionState.connectionOnline) {
      void scanOfflineDueRecurringTasks()
    }
  }
}

export function closeNotificationsPopover(): void {
  notificationsState.popoverOpen = false
}

export function openNotifications(pushHistory = true): void {
  if (!authState.session) {
    clearNotificationsState()
    return
  }
  notificationsState.popoverOpen = false
  closeSettings()
  coreLifecycle.closeTrash()
  routingState.profileUserId = null
  routingState.profileReturnHash = null
  if (routingState.selectedId) {
    closeSelectedPage()
    routingState.selectedId = null
  }
  routingState.selectedFolderId = null
  routingState.focusedSectionKey = null
  notificationsState.pageOpen = true
  const hash = notificationsRouteHash()
  if (pushHistory && location.hash !== hash) {
    pushHistoryRoute(hash)
  }
  if (pushHistory) setMobileSidebarOpen(false)
  routingState.lastAppliedHash = hash
  cacheRoute(hash)
  if (!notificationsState.loaded) {
    hydrateFromCache()
  }
  if (!connectionState.connectionOnline) {
    void scanOfflineDueRecurringTasks()
  }
}

export async function performNotificationAction(
  notification: UserNotification,
): Promise<void> {
  notificationsState.popoverOpen = false
  void markNotificationRead(notification)
  const { action } = notification
  switch (action.kind) {
    case 'redirect': {
      closeNotifications()
      const targetDocId = tryDocumentId(action.document_id)
      if (!targetDocId) return
      const blockId = action.block_id ?? null
      await openDocumentReference(targetDocId, blockId, action.property ?? null)
      if (
        blockId &&
        !tryUuid(blockId) &&
        routingState.selectedId === targetDocId
      ) {
        openPageFocus(blockId)
      }
      return
    }
  }
}

export function recordOfflineAutomationNotifications(
  documentId: string,
  automationName: string,
  emitted: readonly EmittedNotification[] | undefined,
): void {
  if (!emitted || emitted.length === 0) return
  const ownerDocId = tryDocumentId(documentId)
  if (!ownerDocId || isDocumentTrashed(ownerDocId)) return
  const currentUserId = authState.session?.user_id ?? null
  const nowIso = new Date().toISOString()
  const fallbackBody = automationName.trim()
    ? `From automation "${automationName.trim()}"`
    : ''
  const created: UserNotification[] = []
  for (const item of emitted) {
    const recipients = Array.isArray(item.recipients) ? item.recipients : []
    if (
      recipients.length > 0 &&
      (!currentUserId || !recipients.includes(currentUserId))
    ) {
      continue
    }
    const requestedTargetId =
      typeof item.document_id === 'string' && item.document_id.trim() !== ''
        ? item.document_id.trim()
        : documentId
    if (!requestedTargetId) continue
    const parsedTarget = tryDocumentId(requestedTargetId)
    const targetTrashed =
      requestedTargetId !== documentId &&
      parsedTarget !== null &&
      isDocumentTrashed(parsedTarget)
    const body = typeof item.body === 'string' ? item.body.trim() : ''
    const property =
      typeof item.property === 'string' && item.property.trim() !== ''
        ? item.property.trim()
        : null
    const actionLabel =
      typeof item.action_label === 'string' && item.action_label.trim() !== ''
        ? item.action_label.trim()
        : null
    created.push({
      id: makeOfflineId('automation'),
      kind: 'automation',
      source: 'offline',
      title: item.title,
      body: body !== '' ? body : fallbackBody,
      actor_id: null,
      document_id: documentId,
      action: targetTrashed
        ? {
            kind: 'redirect',
            document_id: documentId,
          }
        : {
            kind: 'redirect',
            document_id: requestedTargetId,
            ...(item.block_id ? { block_id: item.block_id } : {}),
            ...(property ? { property } : {}),
            ...(actionLabel ? { label: actionLabel } : {}),
          },
      dedup_key: null,
      created_at: nowIso,
    })
  }
  appendOfflineNotifications(created)
}

function notificationActionUrl(notification: UserNotification): string {
  const { action } = notification
  if (action.kind === 'redirect') {
    const docId = tryDocumentId(action.document_id)
    if (docId) {
      return `/${routeHash(null, docId, action.block_id ?? null)}`
    }
  }
  return `/${notificationsRouteHash()}`
}

function localEvaluationUsers(): UserDirectoryEntry[] {
  const users = [...membersState.userDirectory]
  const session = authState.session
  if (session?.user_id && !users.some((entry) => entry.id === session.user_id)) {
    users.push({
      id: session.user_id,
      username: session.username ?? '',
      groups: session.groups,
    })
  }
  return users
}

function resolveLocalTaskWriters(
  docId: string,
  task: RecurringTaskState,
  currentUserId: string | null,
): readonly UserId[] | undefined {
  if (docId === routingState.selectedId && documentsState.pageWriters) {
    return documentsState.pageWriters
  }
  if (
    currentUserId &&
    task.rotationMode !== 'unassigned' &&
    (task.poolMode === 'exclude' ||
      (task.assignees.length === 0 && (task.assigneeGroups?.length ?? 0) === 0))
  ) {
    return [currentUserId as UserId]
  }
  return undefined
}

function effectiveTriggerDueAtMs(
  _task: RecurringTaskState,
  evaluated: RecurringTaskEvaluation,
): number | null {
  return evaluated.dueAtMs
}

export function collectScheduledRecurringTasksFromSnapshot(
  docId: string,
  snapshot: Snapshot,
  currentUserId: string | null,
  nowMs = Date.now(),
): ScheduledRecurringTask[] {
  const blocks = snapshot.blocks
  const inside = snapshot.inside
  if (!Array.isArray(blocks) || !inside || !currentUserId) return []
  const parsedDocId = tryDocumentId(docId)
  const snapshotTitle =
    typeof snapshot.properties?.title === 'string' &&
    snapshot.properties.title.trim() !== ''
      ? snapshot.properties.title.trim()
      : parsedDocId && documentsState.documentsById.has(parsedDocId)
        ? pageTitle(parsedDocId)
        : undefined
  const userNameById = new Map<string, string>()
  for (const member of membersState.userDirectory) {
    const trimmed = member.username.trim()
    if (trimmed !== '') {
      userNameById.set(member.id, trimmed)
    }
  }
  if (authState.session?.username?.trim()) {
    userNameById.set(
      authState.session.user_id,
      authState.session.username.trim(),
    )
  }
  const evaluationUsers = localEvaluationUsers()
  const out: ScheduledRecurringTask[] = []
  for (const block of blocks) {
    if (block?.type !== 'recurring') continue
    const children: readonly CoreBlock[] = inside[block.id] ?? []
    for (const child of children) {
      if (child?.type !== 'recurring_task') continue
      const completions = inside[child.id] ?? []
      const task = normalizeRecurringTask(child, completions)
      if (!task) continue
      const evaluated = evaluateRecurringTask(
        task,
        nowMs,
        resolveLocalTaskWriters(docId, task, currentUserId),
        evaluationUsers,
      )
      const triggerDueAtMs = effectiveTriggerDueAtMs(task, evaluated)
      if (triggerDueAtMs === null) continue
      const assignedToUser = recurringTaskTargetsUser(
        task,
        evaluated,
        currentUserId as UserId,
      )
      if (!assignedToUser) continue
      const userStatus =
        evaluated.status === 'done' &&
        task.rotationMode !== 'unassigned' &&
        evaluated.lastCompletion?.completedBy &&
        evaluated.lastCompletion.completedBy !== currentUserId
          ? 'upcoming'
          : evaluated.status
      const occurrenceKey = `count:${evaluated.nextCount}@${triggerDueAtMs}`
      const taskTitle = task.title || 'Recurring task'
      const dedupKey = `recurring:${docId}:${task.id}:${occurrenceKey}`
      const url = parsedDocId
        ? `/${routeHash(null, parsedDocId, task.id)}`
        : `/${notificationsRouteHash()}`
      const assigneeName = evaluated.currentAssignee
        ? userNameById.get(evaluated.currentAssignee)
        : undefined
      const nextAssigneeName =
        evaluated.nextAssignee &&
        evaluated.nextAssignee !== evaluated.currentAssignee
          ? userNameById.get(evaluated.nextAssignee)
          : undefined
      const rotatesToOther =
        task.rotationMode !== 'unassigned' &&
        evaluated.nextAssignee !== null &&
        evaluated.nextAssignee !== currentUserId
      const assigneePool: string[] = []
      const seenPool = new Set<string>()
      for (const memberId of evaluated.eligibleAssignees) {
        const name = userNameById.get(memberId)
        if (name && !seenPool.has(name)) {
          seenPool.add(name)
          assigneePool.push(name)
          if (assigneePool.length >= 4) break
        }
      }
      out.push({
        docId,
        taskId: task.id,
        title: taskTitle,
        dueAtMs: triggerDueAtMs,
        occurrenceKey,
        dedupKey,
        url,
        ...(snapshotTitle ? { documentTitle: snapshotTitle } : {}),
        status: userStatus,
        completedCount: evaluated.completedCount,
        ...(evaluated.lastCompletion?.id
          ? { lastCompletionId: evaluated.lastCompletion.id }
          : {}),
        scheduleSummary: recurringScheduleSummary(task.schedule),
        scheduleMode: task.scheduleMode,
        rotationMode: task.rotationMode,
        ...(assigneeName ? { assigneeName } : {}),
        ...(nextAssigneeName ? { nextAssigneeName } : {}),
        rotatesToOther,
        ...(assigneePool.length > 0 ? { assigneePool } : {}),
        assigneePoolCount: evaluated.eligibleAssignees.length,
      })
    }
  }
  return out
}

function scheduledTaskContentKey(task: ScheduledRecurringTask): string {
  return JSON.stringify({
    docId: task.docId,
    taskId: task.taskId,
    title: task.title,
    dueAtMs: task.dueAtMs,
    occurrenceKey: task.occurrenceKey,
    dedupKey: task.dedupKey,
    url: task.url,
    documentTitle: task.documentTitle ?? '',
    status: task.status ?? '',
    completedCount: task.completedCount ?? 0,
    lastCompletionId: task.lastCompletionId ?? '',
    scheduleSummary: task.scheduleSummary ?? '',
    scheduleMode: task.scheduleMode ?? '',
    rotationMode: task.rotationMode ?? '',
    assigneeName: task.assigneeName ?? '',
    nextAssigneeName: task.nextAssigneeName ?? '',
    rotatesToOther: task.rotatesToOther ?? false,
    assigneePool: task.assigneePool ?? [],
    assigneePoolCount: task.assigneePoolCount ?? 0,
  })
}

function sameScheduledTaskList(
  left: readonly ScheduledRecurringTask[],
  right: readonly ScheduledRecurringTask[],
): boolean {
  if (left.length !== right.length) return false
  for (let i = 0; i < left.length; i += 1) {
    const a = left[i]
    const b = right[i]
    if (!a || !b) return false
    if (scheduledTaskContentKey(a) !== scheduledTaskContentKey(b)) return false
  }
  return true
}

function flattenedScheduledTasks(): ScheduledRecurringTask[] {
  const all: ScheduledRecurringTask[] = []
  for (const entries of scheduledByDoc.values()) {
    all.push(...entries)
  }
  all.sort((left, right) => left.dueAtMs - right.dueAtMs)
  return all
}

function earliestUnhandledDueAtMs(): number | null {
  let earliest: number | null = null
  for (const item of flattenedScheduledTasks()) {
    if (isScheduledTaskHandledLocally(item)) continue
    if (earliest === null || item.dueAtMs < earliest) {
      earliest = item.dueAtMs
    }
  }
  return earliest
}

async function persistRecurringSchedule(
  userId: string,
  updatedAtMs = Date.now(),
  options?: { bumpAfterHydrate?: boolean },
): Promise<void> {
  if (persistedHydratedForUser !== userId) {
    await hydratePersistedSchedule(userId)
    if (authState.session?.user_id !== userId) return
  }
  const items = flattenedScheduledTasks()
  const finalUpdatedAtMs = options?.bumpAfterHydrate
    ? Math.max(
        Date.now(),
        updatedAtMs,
        notificationsState.scheduleUpdatedAtMs + 1,
      )
    : Math.max(updatedAtMs, notificationsState.scheduleUpdatedAtMs)
  notificationsState.scheduledTasks = items
  notificationsState.scheduleLoaded = true
  notificationsState.scheduleUpdatedAtMs = finalUpdatedAtMs
  const storedUpdatedAt = finalUpdatedAtMs > 0 ? finalUpdatedAtMs : Date.now()
  const schedule = { userId, updatedAt: storedUpdatedAt, items }
  await writeRecurringSchedule(schedule)
  if (isAndroidNative()) {
    void syncAndroidRecurringSchedule(schedule)
  }
  void syncPeriodicRecurringCheck(earliestUnhandledDueAtMs())
}

function clearWakeupTimer(): void {
  if (wakeupTimer !== null) {
    clearTimeout(wakeupTimer)
    wakeupTimer = null
  }
}

function hasActiveServerPush(): boolean {
  return (
    pushState.subscribed &&
    connectionState.networkOnline &&
    (typeof navigator === 'undefined' || navigator.onLine !== false)
  )
}

function rescheduleNextRecurringWakeup(nowMs = Date.now()): void {
  clearWakeupTimer()
  if (
    !scannerActive ||
    !authState.session ||
    typeof window === 'undefined' ||
    connectionState.connectionOnline
  ) {
    return
  }
  const items = flattenedScheduledTasks()
  if (items.length === 0) return
  let earliestFuture: number | null = null
  let hasImmediateDue = false
  for (const item of items) {
    if (item.status === 'done' || isScheduledTaskHandledLocally(item)) continue
    if (item.dueAtMs <= nowMs) {
      hasImmediateDue = true
      break
    }
    if (earliestFuture === null || item.dueAtMs < earliestFuture) {
      earliestFuture = item.dueAtMs
    }
  }
  if (hasImmediateDue) {
    wakeupTimer = setTimeout(() => {
      wakeupTimer = null
      void checkOfflineDueRecurringTasks()
    }, MIN_WAKEUP_DELAY_MS)
    return
  }
  if (earliestFuture === null) return
  const delay = Math.min(
    MIN_PERIODIC_SYNC_INTERVAL_MS,
    Math.max(MIN_WAKEUP_DELAY_MS, earliestFuture - nowMs),
  )
  wakeupTimer = setTimeout(() => {
    wakeupTimer = null
    void checkOfflineDueRecurringTasks()
  }, delay)
}

function isScheduledTaskHandledLocally(item: ScheduledRecurringTask): boolean {
  const existing = notificationsState.items.find(
    (entry) => entry.dedup_key === item.dedupKey,
  )
  if (existing) {
    return true
  }
  if (notificationsState.readCursor) {
    const cursorMs = Date.parse(notificationsState.readCursor.read_at)
    if (Number.isFinite(cursorMs) && item.dueAtMs <= cursorMs) {
      return true
    }
  }
  return false
}

export async function checkOfflineDueRecurringTasks(
  nowMs = Date.now(),
): Promise<void> {
  if (connectionState.connectionOnline) return
  const currentUserId = authState.session?.user_id ?? null
  if (!currentUserId || checkingDue) return
  checkingDue = true
  try {
    const all = flattenedScheduledTasks()
    const dueCandidates = all.filter(
      (item) =>
        item.dueAtMs <= nowMs &&
        item.status !== 'done' &&
        !isScheduledTaskHandledLocally(item),
    )
    if (dueCandidates.length === 0) return

    const shouldNotifyOs = isNotificationWindowUnfocused()
    const offlineAdded: UserNotification[] = []
    for (const item of dueCandidates) {
      const dueIso = new Date(item.dueAtMs).toISOString()
      const title = RECURRING_REMINDER_TITLE
      const body = formatRecurringDueNotificationBody(item.title)
      const alreadyInServer = notificationsState.serverItems.some(
        (existing) => existing.dedup_key === item.dedupKey,
      )
      if (!alreadyInServer) {
        offlineAdded.push({
          id: makeOfflineId('recurring'),
          kind: 'recurring_task_due',
          source: 'offline',
          title,
          body,
          actor_id: null,
          document_id: item.docId,
          action: {
            kind: 'redirect',
            document_id: item.docId,
            block_id: item.taskId,
          },
          dedup_key: item.dedupKey,
          created_at: dueIso,
        })
      }
      if (shouldNotifyOs) {
        void showMobileNotification(
          {
            title,
            body,
            tag: item.dedupKey,
            url: item.url,
            id: null,
            kind: 'recurring_task_due',
            documentId: item.docId,
            blockId: item.taskId,
            occurrenceKey: item.occurrenceKey,
            createdAt: dueIso,
          },
          (url, id, tag) => {
            void openMobileNotificationTarget(url, id, tag)
          },
        )
      }
    }
    appendOfflineNotifications(offlineAdded)
  } finally {
    checkingDue = false
    rescheduleNextRecurringWakeup()
  }
}

async function backfillRecurringScheduleFromCache(
  currentUserId: string,
  nowMs = Date.now(),
): Promise<void> {
  const cachedIds = await listCachedDocumentIds().catch(() => [])
  let scannedCount = 0
  let sliceStart =
    typeof performance !== 'undefined' ? performance.now() : Date.now()
  for (const rawId of cachedIds) {
    if (authState.session?.user_id !== currentUserId) return
    if (scannedCount >= MAX_OFFLINE_SCAN_DOCS) break
    if (locallySyncedDocIds.has(rawId)) continue
    const docId = tryDocumentId(rawId)
    if (!docId) continue
    if (isDocumentTrashed(docId)) {
      scheduledByDoc.delete(rawId)
      continue
    }
    if (!canReadReference(docId)) continue
    scannedCount += 1
    try {
      const state = await readCachedState(rawId)
      if (!state) continue
      const cachedPresence = recurringPresenceCache.get(rawId)
      if (
        cachedPresence &&
        cachedPresence.state === state &&
        !cachedPresence.hasRecurring
      ) {
        continue
      }
      const snapshot = await snapshotFromState(state, rawId)
      if (!snapshot) continue
      const hasRecurring =
        Array.isArray(snapshot.blocks) &&
        snapshot.blocks.some((block) => block?.type === 'recurring')
      recurringPresenceCache.set(rawId, { state, hasRecurring })
      if (hasRecurring) {
        const items = collectScheduledRecurringTasksFromSnapshot(
          rawId,
          snapshot,
          currentUserId,
          nowMs,
        )
        if (items.length > 0) {
          scheduledByDoc.set(rawId, items)
        } else {
          scheduledByDoc.delete(rawId)
        }
      } else {
        scheduledByDoc.delete(rawId)
      }
      const now =
        typeof performance !== 'undefined' ? performance.now() : Date.now()
      if (now - sliceStart >= 12) {
        await yieldToMain()
        sliceStart =
          typeof performance !== 'undefined' ? performance.now() : Date.now()
      }
    } catch {}
  }
  await persistRecurringSchedule(
    currentUserId,
    notificationsState.scheduleUpdatedAtMs,
  )
  rescheduleNextRecurringWakeup()
  if (!connectionState.connectionOnline) {
    void checkOfflineDueRecurringTasks()
  }
}

async function hydratePersistedSchedule(
  currentUserId: string,
): Promise<{ hasPersisted: boolean; skippedAny: boolean }> {
  if (persistedHydratedForUser === currentUserId) {
    return { hasPersisted: persistedHadSchedule, skippedAny: false }
  }
  if (persistedHydratePromise) return persistedHydratePromise
  const run = (async () => {
    const persisted = await readRecurringSchedule()
    if (authState.session?.user_id !== currentUserId) {
      return { hasPersisted: false, skippedAny: false }
    }
    persistedHydratedForUser = currentUserId
    if (!persisted || persisted.userId !== currentUserId) {
      persistedHadSchedule = false
      return { hasPersisted: false, skippedAny: false }
    }
    persistedHadSchedule = true
    let skippedAny = false
    for (const item of persisted.items) {
      const parsedDocId = tryDocumentId(item.docId)
      if (
        locallySyncedDocIds.has(item.docId) ||
        (parsedDocId !== null && isDocumentTrashed(parsedDocId))
      ) {
        skippedAny = true
        continue
      }
      const list = scheduledByDoc.get(item.docId) ?? []
      if (!list.some((existing) => existing.taskId === item.taskId)) {
        list.push({
          ...item,
          syncedAtMs: item.syncedAtMs ?? persisted.updatedAt,
        })
        scheduledByDoc.set(item.docId, list)
      }
    }
    notificationsState.scheduledTasks = flattenedScheduledTasks()
    notificationsState.scheduleLoaded = true
    notificationsState.scheduleUpdatedAtMs = Math.max(
      notificationsState.scheduleUpdatedAtMs,
      persisted.updatedAt,
    )
    return { hasPersisted: true, skippedAny }
  })().finally(() => {
    if (persistedHydratePromise === run) {
      persistedHydratePromise = null
    }
  })
  persistedHydratePromise = run
  return run
}

async function warmRecurringScheduleFromCache(
  currentUserId: string,
  nowMs = Date.now(),
): Promise<void> {
  if (scheduleWarmedForUser === currentUserId) return
  scheduleWarmedForUser = currentUserId
  const { hasPersisted, skippedAny } =
    await hydratePersistedSchedule(currentUserId)
  if (authState.session?.user_id !== currentUserId) return
  if (hasPersisted) {
    if (skippedAny) {
      const changedAtMs = Math.max(
        Date.now(),
        notificationsState.scheduleUpdatedAtMs + 1,
      )
      await persistRecurringSchedule(currentUserId, changedAtMs)
    }
    void syncPeriodicRecurringCheck(earliestUnhandledDueAtMs())
    rescheduleNextRecurringWakeup(nowMs)
    if (!connectionState.connectionOnline) {
      void checkOfflineDueRecurringTasks(nowMs)
    }
    return
  }
  if (connectionState.connectionOnline) {
    return
  }
  const runBackfill = () => {
    void backfillRecurringScheduleFromCache(currentUserId)
  }
  if (typeof window !== 'undefined') {
    const idleWindow = window as Window & {
      requestIdleCallback?: (
        callback: () => void,
        options?: { timeout: number },
      ) => number
    }
    if (idleWindow.requestIdleCallback) {
      idleWindow.requestIdleCallback(runBackfill, { timeout: 10_000 })
      return
    }
    setTimeout(runBackfill, 2_000)
    return
  }
  await backfillRecurringScheduleFromCache(currentUserId, nowMs)
}

function handleVisibilityOrOnlineWakeup(): void {
  if (!scannerActive || !authState.session || connectionState.connectionOnline) {
    return
  }
  if (
    typeof document !== 'undefined' &&
    document.visibilityState === 'hidden'
  ) {
    rescheduleNextRecurringWakeup()
    return
  }
  rescheduleNextRecurringWakeup()
  void checkOfflineDueRecurringTasks()
}

export function collectDueRecurringNotificationsFromSnapshot(
  docId: string,
  snapshot: Snapshot,
  currentUserId: string | null,
  nowMs = Date.now(),
): UserNotification[] {
  const blocks = snapshot.blocks
  const inside = snapshot.inside
  if (!Array.isArray(blocks) || !inside) return []
  const evaluationUsers = localEvaluationUsers()
  const out: UserNotification[] = []
  for (const block of blocks) {
    if (block?.type !== 'recurring') continue
    const children: readonly CoreBlock[] = inside[block.id] ?? []
    for (const child of children) {
      if (child?.type !== 'recurring_task') continue
      const completions = inside[child.id] ?? []
      const task = normalizeRecurringTask(child, completions)
      if (!task) continue
      const evaluated = evaluateRecurringTask(
        task,
        nowMs,
        resolveLocalTaskWriters(docId, task, currentUserId),
        evaluationUsers,
      )
      const triggerDueAtMs = effectiveTriggerDueAtMs(task, evaluated)
      if (
        (evaluated.status !== 'due' && evaluated.status !== 'overdue') ||
        triggerDueAtMs === null ||
        triggerDueAtMs > nowMs
      ) {
        continue
      }
      if (
        !recurringTaskTargetsUser(
          task,
          evaluated,
          (currentUserId as UserId | null) ?? null,
        )
      ) {
        continue
      }
      const dueIso = new Date(triggerDueAtMs).toISOString()
      const occurrenceKey = `count:${evaluated.nextCount}@${triggerDueAtMs}`
      const taskTitle = task.title || 'Recurring task'
      const dedupKey = `recurring:${docId}:${task.id}:${occurrenceKey}`
      out.push({
        id: makeOfflineId('recurring'),
        kind: 'recurring_task_due',
        source: 'offline',
        title: RECURRING_REMINDER_TITLE,
        body: formatRecurringDueNotificationBody(taskTitle),
        actor_id: null,
        document_id: docId,
        action: {
          kind: 'redirect',
          document_id: docId,
          block_id: task.id,
        },
        dedup_key: dedupKey,
        created_at: dueIso,
      })
    }
  }
  return out
}

export async function scanOfflineDueRecurringTasks(
  nowMs = Date.now(),
): Promise<void> {
  if (connectionState.connectionOnline) return
  const currentUserId = authState.session?.user_id ?? null
  if (!currentUserId || scanning) return
  scanning = true
  try {
    const found: UserNotification[] = []
    const scannedIds = new Set<string>()
    const selectedId = routingState.selectedId
    if (
      selectedId &&
      !isDocumentTrashed(selectedId) &&
      pageDocumentState.snapshot.blocks
    ) {
      scannedIds.add(selectedId)
      found.push(
        ...collectDueRecurringNotificationsFromSnapshot(
          selectedId,
          pageDocumentState.snapshot,
          currentUserId,
          nowMs,
        ),
      )
    }
    const cachedIds = await listCachedDocumentIds().catch(() => [])
    let scannedCount = 0
    let sliceStart =
      typeof performance !== 'undefined' ? performance.now() : Date.now()
    for (const rawId of cachedIds) {
      if (connectionState.connectionOnline) break
      if (scannedCount >= MAX_OFFLINE_SCAN_DOCS) break
      if (scannedIds.has(rawId)) continue
      const docId = tryDocumentId(rawId)
      if (!docId || isDocumentTrashed(docId) || !canReadReference(docId))
        continue
      scannedIds.add(rawId)
      scannedCount += 1
      try {
        const state = await readCachedState(rawId)
        if (!state) continue
        const cachedPresence = recurringPresenceCache.get(rawId)
        if (
          cachedPresence &&
          cachedPresence.state === state &&
          !cachedPresence.hasRecurring
        ) {
          continue
        }
        const snapshot = await snapshotFromState(state, rawId)
        if (!snapshot) continue
        const hasRecurring =
          Array.isArray(snapshot.blocks) &&
          snapshot.blocks.some((block) => block?.type === 'recurring')
        recurringPresenceCache.set(rawId, { state, hasRecurring })
        if (recurringPresenceCache.size > MAX_OFFLINE_SCAN_DOCS * 2) {
          const oldest = recurringPresenceCache.keys().next().value
          if (oldest !== undefined) recurringPresenceCache.delete(oldest)
        }
        if (hasRecurring) {
          found.push(
            ...collectDueRecurringNotificationsFromSnapshot(
              rawId,
              snapshot,
              currentUserId,
              nowMs,
            ),
          )
        }
        const now =
          typeof performance !== 'undefined' ? performance.now() : Date.now()
        if (now - sliceStart >= 12) {
          await yieldToMain()
          sliceStart =
            typeof performance !== 'undefined' ? performance.now() : Date.now()
        }
      } catch {}
    }
    appendOfflineNotifications(found)
    if (isNotificationWindowUnfocused()) {
      for (const item of found) {
        if (!isUnreadNotification(item)) continue
        void showMobileNotification(
          {
            title: item.title,
            body: item.body,
            tag: item.dedup_key ?? item.id,
            url: notificationActionUrl(item),
            id: null,
            kind: item.kind,
            documentId: item.document_id,
            blockId: item.action.block_id ?? null,
            createdAt: item.created_at,
          },
          (url, id, tag) => {
            void openMobileNotificationTarget(url, id, tag)
          },
        )
      }
    }
  } finally {
    scanning = false
  }
}

function handleOfflineWakeup(): void {
  if (!scannerActive || !authState.session) return
  rescheduleNextRecurringWakeup()
}

export function startOfflineNotificationScanner(): void {
  if (typeof window === 'undefined') return
  scannerActive = true
  if (!scannerListenersAttached) {
    scannerListenersAttached = true
    document.addEventListener(
      'visibilitychange',
      handleVisibilityOrOnlineWakeup,
    )
    window.addEventListener('focus', handleVisibilityOrOnlineWakeup)
    window.addEventListener('online', handleVisibilityOrOnlineWakeup)
    window.addEventListener('offline', handleOfflineWakeup)
  }
  const currentUserId = authState.session?.user_id ?? null
  if (currentUserId) {
    void warmRecurringScheduleFromCache(currentUserId)
  } else {
    rescheduleNextRecurringWakeup()
  }
}

export function stopOfflineNotificationScanner(): void {
  scannerActive = false
  clearWakeupTimer()
  if (scannerListenersAttached && typeof window !== 'undefined') {
    scannerListenersAttached = false
    document.removeEventListener(
      'visibilitychange',
      handleVisibilityOrOnlineWakeup,
    )
    window.removeEventListener('focus', handleVisibilityOrOnlineWakeup)
    window.removeEventListener('online', handleVisibilityOrOnlineWakeup)
    window.removeEventListener('offline', handleOfflineWakeup)
  }
}

export function removeRecurringScheduleForDocuments(
  docIds: readonly string[],
): void {
  const currentUserId = authState.session?.user_id ?? null
  if (!currentUserId || docIds.length === 0) return
  pruneTrashedNotifications(docIds)
  let removedAny = false
  for (const docId of docIds) {
    locallySyncedDocIds.add(docId)
    if (scheduledByDoc.delete(docId)) {
      removedAny = true
    }
  }
  if (!removedAny && !notificationsState.scheduleLoaded) return
  const changedAtMs = Math.max(
    Date.now(),
    notificationsState.scheduleUpdatedAtMs + 1,
  )
  void persistRecurringSchedule(currentUserId, changedAtMs, {
    bumpAfterHydrate: true,
  })
  rescheduleNextRecurringWakeup()
}

export async function refreshRecurringScheduleForDocument(
  docId: string,
): Promise<void> {
  const currentUserId = authState.session?.user_id ?? null
  if (!currentUserId) return
  const parsedDocId = tryDocumentId(docId)
  if (!parsedDocId || isDocumentTrashed(parsedDocId)) return
  locallySyncedDocIds.add(docId)
  try {
    const state = await readCachedState(docId)
    if (!state || authState.session?.user_id !== currentUserId) return
    const snapshot = await snapshotFromState(state, docId)
    if (!snapshot || authState.session?.user_id !== currentUserId) return
    const hasRecurring =
      Array.isArray(snapshot.blocks) &&
      snapshot.blocks.some((block) => block?.type === 'recurring')
    const scheduled = hasRecurring
      ? collectScheduledRecurringTasksFromSnapshot(
          docId,
          snapshot,
          currentUserId,
        )
      : []
    const previous = scheduledByDoc.get(docId) ?? []
    if (!sameScheduledTaskList(previous, scheduled)) {
      const changedAtMs = Math.max(
        Date.now(),
        notificationsState.scheduleUpdatedAtMs + 1,
      )
      if (scheduled.length > 0) {
        scheduledByDoc.set(
          docId,
          scheduled.map((entry) => ({ ...entry, syncedAtMs: changedAtMs })),
        )
      } else {
        scheduledByDoc.delete(docId)
      }
      await persistRecurringSchedule(currentUserId, changedAtMs, {
        bumpAfterHydrate: true,
      })
      rescheduleNextRecurringWakeup()
    }
  } catch {}
}

export function watchOpenPageRecurringNotifications(): void {
  const id = routingState.selectedId
  const currentUserId = authState.session?.user_id ?? null
  const snapshot = pageDocumentState.snapshot
  const blocks = snapshot.blocks
  const _inside = snapshot.inside
  const _writers = documentsState.pageWriters
  const deletedAtMap = documentsState.documentDeletedAt
  void _inside
  void _writers
  if (!currentUserId) return
  untrack(() => {
    let prunedDeleted = false
    let hasAnyDeleted = false
    for (const [docId, deletedAt] of Object.entries(deletedAtMap)) {
      if (deletedAt == null) continue
      hasAnyDeleted = true
      locallySyncedDocIds.add(docId)
      if (scheduledByDoc.delete(docId)) {
        prunedDeleted = true
      }
    }
    if (hasAnyDeleted) {
      pruneTrashedNotifications()
    }
    if (!id || !Array.isArray(blocks)) {
      if (prunedDeleted) {
        const changedAtMs = Math.max(
          Date.now(),
          notificationsState.scheduleUpdatedAtMs + 1,
        )
        void persistRecurringSchedule(currentUserId, changedAtMs, {
          bumpAfterHydrate: true,
        })
        rescheduleNextRecurringWakeup()
      }
      return
    }
    locallySyncedDocIds.add(id)
    const trashed = isDocumentTrashed(id)
    const hasRecurring =
      !trashed && blocks.some((block) => block?.type === 'recurring')
    if (!hasRecurring) {
      if (scheduledByDoc.delete(id) || prunedDeleted) {
        const changedAtMs = Math.max(
          Date.now(),
          notificationsState.scheduleUpdatedAtMs + 1,
        )
        void persistRecurringSchedule(currentUserId, changedAtMs, {
          bumpAfterHydrate: true,
        })
        rescheduleNextRecurringWakeup()
      }
      return
    }
    const scheduled = collectScheduledRecurringTasksFromSnapshot(
      id,
      snapshot,
      currentUserId,
    )
    const previous = scheduledByDoc.get(id) ?? []
    if (!sameScheduledTaskList(previous, scheduled) || prunedDeleted) {
      const changedAtMs = Math.max(
        Date.now(),
        notificationsState.scheduleUpdatedAtMs + 1,
      )
      if (scheduled.length > 0) {
        scheduledByDoc.set(
          id,
          scheduled.map((entry) => ({ ...entry, syncedAtMs: changedAtMs })),
        )
      } else {
        scheduledByDoc.delete(id)
      }
      void persistRecurringSchedule(currentUserId, changedAtMs, {
        bumpAfterHydrate: true,
      })
      rescheduleNextRecurringWakeup()
    }
    if (!connectionState.connectionOnline) {
      const dueNow = collectDueRecurringNotificationsFromSnapshot(
        id,
        snapshot,
        currentUserId,
      )
      appendOfflineNotifications(dueNow)
    }
  })
}
