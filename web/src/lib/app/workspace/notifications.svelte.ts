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
import { cacheRoute, notificationsRouteHash } from '@/lib/navigation/router'
import { canReadReference } from '@/lib/app/core/access.svelte'
import { authState } from '@/lib/app/core/auth.svelte'
import { connectionState, workspace } from '@/lib/app/core/connection.svelte'
import { layoutState } from '@/lib/app/core/layout.svelte'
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
const SCAN_INTERVAL_MS = 30_000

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

let scannerTimer: ReturnType<typeof setInterval> | null = null
let scanning = false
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
    const rest = notificationsState.serverItems.filter(
      (item) =>
        item.id !== parsedNotification.id &&
        (!parsedNotification.dedup_key ||
          item.dedup_key !== parsedNotification.dedup_key),
    )
    const next = [parsedNotification, ...rest].sort(compareNotificationDesc)
    notificationsState.serverItems = next
    cacheServerNotifications(next)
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
    if (!block || block.type !== 'recurring') continue
    const children: readonly CoreBlock[] = inside[block.id] ?? []
    for (const child of children) {
      if (!child || child.type !== 'recurring_task') continue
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
  } finally {
    scanning = false
  }
}

export function startOfflineNotificationScanner(): void {
  if (typeof window === 'undefined' || scannerTimer !== null) return
  scannerTimer = setInterval(() => {
    if (authState.session && !connectionState.connectionOnline) {
      void scanOfflineDueRecurringTasks()
    }
  }, SCAN_INTERVAL_MS)
}

export function stopOfflineNotificationScanner(): void {
  if (scannerTimer !== null) {
    clearInterval(scannerTimer)
    scannerTimer = null
  }
}

export function watchOpenPageRecurringNotifications(): void {
  const id = routingState.selectedId
  const currentUserId = authState.session?.user_id ?? null
  const snapshot = pageDocumentState.snapshot
  const blocks = snapshot.blocks
  const hasRecurring =
    Array.isArray(blocks) && blocks.some((block) => block?.type === 'recurring')
  if (!id || !currentUserId || !hasRecurring) return
  untrack(() => {
    appendOfflineNotifications(
      collectDueRecurringNotificationsFromSnapshot(id, snapshot, currentUserId),
    )
  })
}
