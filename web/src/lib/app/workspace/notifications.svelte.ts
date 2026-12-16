import { untrack } from 'svelte'
import {
  cacheNotificationCursor,
  cacheNotificationReadIds,
  cacheOfflineNotifications,
  cacheServerNotifications,
  hasQueuedNotificationCursor,
  listCachedDocumentIds,
  readCachedNotificationCursor,
  readCachedNotificationReadIds,
  readCachedServerNotifications,
  readCachedState,
  readOfflineNotifications,
  snapshotFromState,
} from '@/lib/api/offline'
import { errorText } from '@/lib/api/wasm'
import type { EmittedNotification } from '@/lib/models/automations/automations'
import { tryDocumentId, tryUuid } from '@/lib/models/ids'
import {
  evaluateRecurringTask,
  normalizeRecurringTask,
} from '@/lib/models/page/recurring'
import type { CoreBlock, Snapshot } from '@/lib/models/types'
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
import { canReadReference } from '@/lib/app/core/access.svelte'
import { authState } from '@/lib/app/core/auth.svelte'
import { connectionState, workspace } from '@/lib/app/core/connection.svelte'
import { layoutState } from '@/lib/app/core/layout.svelte'
import {
  type PendingNotificationReadRef,
  readPendingNotificationReads,
  readRecurringSchedule,
  type ScheduledRecurringTask,
  writePendingNotificationReads,
  writeRecurringSchedule,
} from '@/lib/app/core/pushMetaDb'
import {
  markPushNotificationReadOnServer,
  pushState,
  showMobileNotification,
  syncPeriodicRecurringCheck,
  verifyDueRecurringTasks,
} from '@/lib/app/core/pushNotifications.svelte'
import {
  openDocumentReference,
  openPageFocus,
  routingState,
} from '@/lib/app/core/routing.svelte'
import { nextRecurringOccurrence } from '@/lib/app/page/blockRecurring.svelte'
import {
  closeSelectedPage,
  pageDocumentState,
} from '@/lib/app/page/pageDocument.svelte'
import { closeSettings } from './settings.svelte'
import { closeTrash } from './trash.svelte'

const MAX_OFFLINE_NOTIFICATIONS = 200
const MAX_OFFLINE_SCAN_DOCS = 64
const MIN_PERIODIC_SYNC_INTERVAL_MS = 3 * 60 * 60 * 1000
const MAX_VERIFY_CANDIDATES = 64
const MIN_WAKEUP_DELAY_MS = 1_000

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
let lastScheduleSyncAtMs = 0
let scheduleWarmedForUser: string | null = null
const scheduledByDoc = new Map<string, ScheduledRecurringTask[]>()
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
  notificationsState.cursorSyncPending = hasQueuedNotificationCursor()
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
  for (const item of incoming) {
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

export function clearNotificationsState(): void {
  stopOfflineNotificationScanner()
  recurringPresenceCache.clear()
  scheduledByDoc.clear()
  scheduleWarmedForUser = null
  lastScheduleSyncAtMs = 0
  notificationsState.pageOpen = false
  notificationsState.popoverOpen = false
  notificationsState.serverItems = []
  notificationsState.offlineItems = []
  notificationsState.readCursor = null
  notificationsState.readIds = new Set()
  notificationsState.nextCursor = null
  notificationsState.loading = false
  notificationsState.loadingMore = false
  notificationsState.loaded = false
  notificationsState.error = ''
  notificationsState.cursorSyncPending = false
}

export function applySyncedNotificationCursor(
  cursor: NotificationReadCursor,
): void {
  const merged = mergeReadCursors(notificationsState.readCursor, cursor)
  if (merged) {
    notificationsState.readCursor = merged
    cacheNotificationCursor(merged)
  }
  syncPendingFlag()
}

export function handleLiveNotificationEvent(payload: {
  notification?: unknown
  read_cursor?: unknown
}): void {
  if (!authState.session) return
  const parsedNotification = parseServerNotification(payload.notification)
  if (parsedNotification) {
    const previouslySeen = notificationsState.serverItems.some(
      (item) =>
        item.id === parsedNotification.id ||
        (parsedNotification.dedup_key !== null &&
          item.dedup_key === parsedNotification.dedup_key),
    )
    const rest = notificationsState.serverItems.filter(
      (item) =>
        item.id !== parsedNotification.id &&
        (!parsedNotification.dedup_key ||
          item.dedup_key !== parsedNotification.dedup_key),
    )
    const next = [parsedNotification, ...rest].sort(compareNotificationDesc)
    notificationsState.serverItems = next
    cacheServerNotifications(next)
    if (
      !previouslySeen &&
      isUnreadNotification(parsedNotification) &&
      typeof document !== 'undefined' &&
      document.visibilityState !== 'visible'
    ) {
      void showMobileNotification(
        {
          title: parsedNotification.title,
          body: parsedNotification.body,
          tag: parsedNotification.dedup_key ?? parsedNotification.id,
          url: notificationActionUrl(parsedNotification),
          id: parsedNotification.id,
          kind: parsedNotification.kind,
          documentId: parsedNotification.document_id,
          blockId: parsedNotification.action.block_id ?? null,
        },
        (url, id, tag) => {
          void openMobileNotificationTarget(url, id, tag)
        },
      )
    }
  }
  const parsedCursor = parseReadCursor(payload.read_cursor)
  if (parsedCursor) {
    applySyncedNotificationCursor(parsedCursor)
  }
  if (!parsedNotification && !parsedCursor) {
    void loadNotifications()
  }
}

export async function loadNotifications(): Promise<void> {
  if (!authState.session) {
    clearNotificationsState()
    return
  }
  hydrateFromCache()
  notificationsState.loading = true
  notificationsState.error = ''
  try {
    const page = await workspace.myNotifications(null, 30)
    notificationsState.serverItems = page.items
    notificationsState.nextCursor = page.next_cursor
    const mergedCursor = mergeReadCursors(
      notificationsState.readCursor,
      page.read_cursor,
    )
    notificationsState.readCursor = mergedCursor
    if (mergedCursor) cacheNotificationCursor(mergedCursor)
    notificationsState.loaded = true
  } catch (error) {
    notificationsState.error = errorText(error)
  } finally {
    notificationsState.loading = false
    syncPendingFlag()
  }
  await flushPendingMobileNotificationReads()
  if (!connectionState.connectionOnline) void scanOfflineDueRecurringTasks()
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
  if (notification.source === 'server') {
    try {
      const updated = await workspace.markMyNotificationRead(notification.id)
      if (updated) {
        const rest = notificationsState.serverItems.filter(
          (item) => item.id !== updated.id,
        )
        const next = [updated, ...rest].sort(compareNotificationDesc)
        notificationsState.serverItems = next
        cacheServerNotifications(next)
      }
    } catch {
    }
  }
}

export async function markNotificationReadByPushRef(
  id: string | null,
  dedupKey: string | null,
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

  let hasMatchedServerItem = false
  const readAtNow = new Date().toISOString()
  if (matching.some((item) => item.source === 'server')) {
    hasMatchedServerItem = true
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

  if (!connectionState.networkOnline) {
    return !hasMatchedServerItem && normalizedId === null
  }
  return markPushNotificationReadOnServer(normalizedId, normalizedDedup)
}

export async function flushPendingMobileNotificationReads(): Promise<void> {
  if (!authState.session) return
  const pending = await readPendingNotificationReads()
  if (pending.length === 0) return
  const remaining: PendingNotificationReadRef[] = []
  for (const ref of pending) {
    const synced = await markNotificationReadByPushRef(ref.id, ref.dedupKey)
    if (!synced) remaining.push(ref)
  }
  await writePendingNotificationReads(remaining)
}

export async function openMobileNotificationTarget(
  url: string,
  id: string | null,
  tag: string | null,
): Promise<void> {
  const synced = await markNotificationReadByPushRef(id, tag)
  if (!synced && (id || tag)) {
    const existing = await readPendingNotificationReads()
    const duplicate = existing.some(
      (entry) =>
        entry.id === (id ?? null) && entry.dedupKey === (tag ?? null),
    )
    if (!duplicate) {
      await writePendingNotificationReads([
        ...existing,
        { id: id ?? null, dedupKey: tag ?? null },
      ])
    }
  }
  if (typeof window !== 'undefined' && typeof url === 'string') {
    const trimmed = url.trim()
    if (trimmed.startsWith('/#/')) {
      const nextHash = trimmed.slice(1)
      if (location.hash !== nextHash) {
        location.hash = nextHash
      }
    } else if (trimmed.startsWith('#/')) {
      if (location.hash !== trimmed) {
        location.hash = trimmed
      }
    }
  }
}

export async function markAllNotificationsRead(): Promise<void> {
  if (!authState.session) return
  notificationsState.readIds = new Set()
  cacheNotificationReadIds([])
  await persistCursor(cursorThroughAll(notificationsState.items))
}

export function closeNotifications(): void {
  notificationsState.pageOpen = false
}

export function toggleNotificationsPopover(): void {
  const next = !notificationsState.popoverOpen
  notificationsState.popoverOpen = next
  if (next && authState.session) {
    if (!notificationsState.loaded) {
      void loadNotifications()
    } else if (!connectionState.connectionOnline) {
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
  layoutState.mobileSidebarOpen = false
  closeSettings()
  closeTrash()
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
    window.history.pushState(null, '', hash)
  }
  routingState.lastAppliedHash = hash
  cacheRoute(hash)
  void loadNotifications()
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
      await openDocumentReference(
        targetDocId,
        blockId,
        action.property ?? null,
      )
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
    const targetDocId =
      typeof item.document_id === 'string' && item.document_id.trim() !== ''
        ? item.document_id.trim()
        : documentId
    if (!targetDocId) continue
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
      document_id: targetDocId,
      action: {
        kind: 'redirect',
        document_id: targetDocId,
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
        nextRecurringOccurrence,
      )
      if (evaluated.dueAtMs === null) continue
      if (
        evaluated.currentAssignee &&
        evaluated.currentAssignee !== currentUserId
      ) {
        continue
      }
      const occurrenceKey = `count:${evaluated.nextCount}@${evaluated.dueAtMs}`
      const taskTitle = task.title || 'Recurring task'
      const title = `Task due: ${taskTitle}`
      const dedupKey = `recurring:${docId}:${title}:${occurrenceKey}`
      const url = parsedDocId
        ? `/${routeHash(null, parsedDocId, task.id)}`
        : `/${notificationsRouteHash()}`
      out.push({
        docId,
        taskId: task.id,
        title: taskTitle,
        dueAtMs: evaluated.dueAtMs,
        occurrenceKey,
        dedupKey,
        url,
      })
    }
  }
  return out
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

async function persistRecurringSchedule(userId: string): Promise<void> {
  const items = flattenedScheduledTasks()
  await writeRecurringSchedule(
    items.length > 0
      ? { userId, updatedAt: Date.now(), items }
      : null,
  )
  void syncPeriodicRecurringCheck(earliestUnhandledDueAtMs())
}

function clearWakeupTimer(): void {
  if (wakeupTimer !== null) {
    clearTimeout(wakeupTimer)
    wakeupTimer = null
  }
}

function isHiddenWithServerPush(): boolean {
  return (
    typeof document !== 'undefined' &&
    document.visibilityState === 'hidden' &&
    pushState.subscribed &&
    connectionState.networkOnline &&
    (typeof navigator === 'undefined' || navigator.onLine !== false)
  )
}

function rescheduleNextRecurringWakeup(nowMs = Date.now()): void {
  clearWakeupTimer()
  if (!scannerActive || !authState.session || typeof window === 'undefined') {
    return
  }
  if (isHiddenWithServerPush()) return
  const items = flattenedScheduledTasks()
  if (items.length === 0) return
  let earliestFuture: number | null = null
  let hasImmediateDue = false
  for (const item of items) {
    if (isScheduledTaskHandledLocally(item)) continue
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
      void checkDueRecurringTasksWithSync()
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
    void checkDueRecurringTasksWithSync()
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

export async function checkDueRecurringTasksWithSync(
  nowMs = Date.now(),
): Promise<void> {
  const currentUserId = authState.session?.user_id ?? null
  if (!currentUserId || checkingDue) return
  checkingDue = true
  try {
    const all = flattenedScheduledTasks()
    if (all.length === 0) return
    const dueCandidates = all.filter(
      (item) => item.dueAtMs <= nowMs && !isScheduledTaskHandledLocally(item),
    )
    const browserOnline =
      typeof navigator === 'undefined' || navigator.onLine !== false
    const canSyncOnline = connectionState.networkOnline && browserOnline
    const periodicRefreshDue =
      canSyncOnline && nowMs - lastScheduleSyncAtMs >= MIN_PERIODIC_SYNC_INTERVAL_MS

    if (dueCandidates.length === 0 && !periodicRefreshDue) return

    const syncBatch = all.slice(0, MAX_VERIFY_CANDIDATES)
    const outcome = canSyncOnline
      ? await verifyDueRecurringTasks(
          syncBatch.map((item) => ({
            document_id: item.docId,
            task_id: item.taskId,
            occurrence_key: item.occurrenceKey,
          })),
        )
      : ({ status: 'unreachable' } as const)

    if (outcome.status === 'unauthorized') return

    const toNotify: Array<{
      docId: string
      taskId: string
      title: string
      body: string
      dedupKey: string
      dueIso: string
      url: string
    }> = []

    if (outcome.status === 'ok') {
      lastScheduleSyncAtMs = nowMs
      const byKey = new Map(
        outcome.results.map((entry) => [
          `${entry.document_id}:${entry.task_id}`,
          entry,
        ]),
      )
      let scheduleChanged = false
      for (const [docId, entries] of scheduledByDoc.entries()) {
        const nextEntries: ScheduledRecurringTask[] = []
        for (const item of entries) {
          const verified = byKey.get(`${item.docId}:${item.taskId}`)
          if (!verified) {
            nextEntries.push(item)
            continue
          }
          scheduleChanged = true
          if (verified.due) {
            const dedupKey = verified.dedup_key ?? item.dedupKey
            const title = verified.title ?? `Task due: ${item.title}`
            const body = verified.body ?? `${item.title} is due.`
            const dueMs = verified.next_due_at_ms ?? item.dueAtMs
            const updatedItem: ScheduledRecurringTask = {
              ...item,
              dueAtMs: dueMs,
              occurrenceKey: verified.occurrence_key ?? item.occurrenceKey,
              dedupKey,
            }
            if (!isScheduledTaskHandledLocally(updatedItem)) {
              toNotify.push({
                docId: item.docId,
                taskId: item.taskId,
                title,
                body,
                dedupKey,
                dueIso: new Date(dueMs).toISOString(),
                url: verified.url || item.url,
              })
            }
            nextEntries.push(updatedItem)
          } else if (typeof verified.next_due_at_ms === 'number') {
            nextEntries.push({
              ...item,
              dueAtMs: verified.next_due_at_ms,
              occurrenceKey: verified.occurrence_key ?? item.occurrenceKey,
              dedupKey: verified.dedup_key ?? item.dedupKey,
            })
          }
        }
        if (nextEntries.length > 0) {
          scheduledByDoc.set(docId, nextEntries)
        } else {
          scheduledByDoc.delete(docId)
        }
      }
      if (scheduleChanged || periodicRefreshDue) {
        await persistRecurringSchedule(currentUserId)
      }
      if (
        outcome.unreadNotifications.length > 0 &&
        typeof document !== 'undefined' &&
        document.visibilityState !== 'visible'
      ) {
        for (const entry of outcome.unreadNotifications) {
          void showMobileNotification(
            {
              title: entry.title,
              body: entry.body,
              tag: entry.tag,
              url: entry.url,
              id: entry.id,
              kind: entry.kind,
              documentId: entry.document_id,
              blockId: entry.block_id,
            },
            (url, id, tag) => {
              void openMobileNotificationTarget(url, id, tag)
            },
          )
        }
      }
    } else {
      for (const item of dueCandidates) {
        const dueIso = new Date(item.dueAtMs).toISOString()
        toNotify.push({
          docId: item.docId,
          taskId: item.taskId,
          title: `Task due: ${item.title}`,
          body: `${item.title} is due at ${dueIso}.`,
          dedupKey: item.dedupKey,
          dueIso,
          url: item.url,
        })
      }
    }

    if (toNotify.length === 0) return

    const offlineAdded: UserNotification[] = []
    for (const item of toNotify) {
      const alreadyInServer = notificationsState.serverItems.some(
        (existing) => existing.dedup_key === item.dedupKey,
      )
      if (!alreadyInServer) {
        offlineAdded.push({
          id: makeOfflineId('recurring'),
          kind: 'recurring_task_due',
          source: 'offline',
          title: item.title,
          body: item.body,
          actor_id: null,
          document_id: item.docId,
          action: {
            kind: 'redirect',
            document_id: item.docId,
            block_id: item.taskId,
          },
          dedup_key: item.dedupKey,
          created_at: item.dueIso,
        })
      }
      void showMobileNotification(
        {
          title: item.title,
          body: item.body,
          tag: item.dedupKey,
          url: item.url,
          id: null,
          kind: 'recurring_task_due',
          documentId: item.docId,
          blockId: item.taskId,
        },
        (url, id, tag) => {
          void openMobileNotificationTarget(url, id, tag)
        },
      )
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
    const docId = tryDocumentId(rawId)
    if (!docId || !canReadReference(docId)) continue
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
  await persistRecurringSchedule(currentUserId)
  rescheduleNextRecurringWakeup()
  void checkDueRecurringTasksWithSync()
}

async function warmRecurringScheduleFromCache(
  currentUserId: string,
  nowMs = Date.now(),
): Promise<void> {
  if (scheduleWarmedForUser === currentUserId) return
  scheduleWarmedForUser = currentUserId
  const persisted = await readRecurringSchedule()
  if (persisted && persisted.userId === currentUserId) {
    lastScheduleSyncAtMs = persisted.updatedAt
    for (const item of persisted.items) {
      const list = scheduledByDoc.get(item.docId) ?? []
      if (!list.some((existing) => existing.taskId === item.taskId)) {
        list.push(item)
        scheduledByDoc.set(item.docId, list)
      }
    }
    void syncPeriodicRecurringCheck(earliestUnhandledDueAtMs())
    rescheduleNextRecurringWakeup(nowMs)
    void checkDueRecurringTasksWithSync(nowMs)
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
  if (!scannerActive || !authState.session) return
  if (
    typeof document !== 'undefined' &&
    document.visibilityState === 'hidden'
  ) {
    rescheduleNextRecurringWakeup()
    return
  }
  rescheduleNextRecurringWakeup()
  void checkDueRecurringTasksWithSync()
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
        nextRecurringOccurrence,
      )
      if (
        (evaluated.status !== 'due' && evaluated.status !== 'overdue') ||
        evaluated.dueAtMs === null ||
        evaluated.dueAtMs > nowMs
      ) {
        continue
      }
      if (
        evaluated.currentAssignee &&
        currentUserId &&
        evaluated.currentAssignee !== currentUserId
      ) {
        continue
      }
      if (!evaluated.currentAssignee && !currentUserId) {
        continue
      }
      const dueIso = new Date(evaluated.dueAtMs).toISOString()
      const occurrenceKey = `count:${evaluated.nextCount}@${evaluated.dueAtMs}`
      const taskTitle = task.title || 'Recurring task'
      const title = `Task due: ${taskTitle}`
      const dedupKey = `recurring:${docId}:${title}:${occurrenceKey}`
      out.push({
        id: makeOfflineId('recurring'),
        kind: 'recurring_task_due',
        source: 'offline',
        title,
        body: `${taskTitle} is due at ${dueIso}.`,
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
    if (selectedId && pageDocumentState.snapshot.blocks) {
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
      if (!docId || !canReadReference(docId)) continue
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
      } catch {
      }
    }
    appendOfflineNotifications(found)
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
        },
        (url, id, tag) => {
          void openMobileNotificationTarget(url, id, tag)
        },
      )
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
    document.addEventListener('visibilitychange', handleVisibilityOrOnlineWakeup)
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
    window.removeEventListener('online', handleVisibilityOrOnlineWakeup)
    window.removeEventListener('offline', handleOfflineWakeup)
  }
}

export function watchOpenPageRecurringNotifications(): void {
  const id = routingState.selectedId
  const currentUserId = authState.session?.user_id ?? null
  const snapshot = pageDocumentState.snapshot
  const blocks = snapshot.blocks
  const hasRecurring =
    Array.isArray(blocks) && blocks.some((block) => block?.type === 'recurring')
  if (!id || !currentUserId) return
  untrack(() => {
    if (!hasRecurring) {
      if (scheduledByDoc.delete(id)) {
        void persistRecurringSchedule(currentUserId)
        rescheduleNextRecurringWakeup()
      }
      return
    }
    const scheduled = collectScheduledRecurringTasksFromSnapshot(
      id,
      snapshot,
      currentUserId,
    )
    if (scheduled.length > 0) {
      scheduledByDoc.set(id, scheduled)
    } else {
      scheduledByDoc.delete(id)
    }
    void persistRecurringSchedule(currentUserId)
    rescheduleNextRecurringWakeup()
    const dueNow = collectDueRecurringNotificationsFromSnapshot(
      id,
      snapshot,
      currentUserId,
    )
    if (!connectionState.connectionOnline) {
      appendOfflineNotifications(dueNow)
    } else if (dueNow.length > 0) {
      void checkDueRecurringTasksWithSync()
    }
  })
}
