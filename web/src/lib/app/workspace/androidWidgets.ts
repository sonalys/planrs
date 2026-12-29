import { tryDocumentId } from '@/lib/models/ids'
import { resolveWidgetThemeColors } from '@/lib/models/theme/compiler'
import { isNotificationRead } from '@/lib/models/workspace/notifications'
import { routeHash } from '@/lib/navigation/router'
import {
  type AndroidWidgetSnapshot,
  type AndroidWidgetTheme,
  isAndroidNative,
  updateAndroidWidgetSnapshot,
} from '@/lib/utils/androidBridge'
import { authState } from '@/lib/app/core/auth.svelte'
import { documentsState, pageTitle } from '@/lib/app/core/documents.svelte'
import { offlineState } from '@/lib/app/core/offline.svelte'
import { themeState } from '@/lib/app/core/theme.svelte'
import { notificationsState } from './notifications.svelte'

const MAX_WIDGET_DUE_TASKS = 24
const MAX_WIDGET_PINNED_PAGES = 12
const MAX_WIDGET_NOTIFICATIONS = 8
const WIDGET_SYNC_DEBOUNCE_MS = 250

interface PendingWidgetSync {
  snapshot: AndroidWidgetSnapshot
  preserveDueTasks: boolean
  dueTasksSignature: string
}

let widgetSyncTimer: ReturnType<typeof setTimeout> | null = null
let pendingWidgetSync: PendingWidgetSync | null = null
let lastSerializedSignature = ''
let lastSyncedDueTasksSignature = ''

function pageIconOf(properties: Record<string, unknown> | undefined): string | null {
  const icon = properties?.icon
  return typeof icon === 'string' && icon.trim() !== '' ? icon.trim() : null
}

function buildWidgetTheme(): AndroidWidgetTheme {
  const manifest = themeState.persistedActiveManifest
  const options = themeState.persistedActiveOptions
  const lockedScheme =
    manifest && (manifest.schemes === 'light' || manifest.schemes === 'dark')
      ? manifest.schemes
      : null
  return {
    name: themeState.activeName || 'Default',
    preference: themeState.preference,
    lockedScheme,
    light: resolveWidgetThemeColors(manifest, 'light', options),
    dark: resolveWidgetThemeColors(manifest, 'dark', options),
  }
}

function buildWidgetSnapshot(): AndroidWidgetSnapshot | null {
  if (!authState.session) return null

  const dueTasks = notificationsState.scheduledTasks
    .slice(0, MAX_WIDGET_DUE_TASKS)
    .map((task) => ({
      docId: task.docId,
      taskId: task.taskId,
      title: task.title,
      dueAtMs: task.dueAtMs,
      occurrenceKey: task.occurrenceKey,
      dedupKey: task.dedupKey,
      url: task.url,
      ...(task.documentTitle ? { documentTitle: task.documentTitle } : {}),
      ...(task.status ? { status: task.status } : {}),
      ...(typeof task.completedCount === 'number' && task.completedCount > 0
        ? { completedCount: task.completedCount }
        : {}),
      ...(task.lastCompletionId
        ? { lastCompletionId: task.lastCompletionId }
        : {}),
      ...(task.scheduleSummary
        ? { scheduleSummary: task.scheduleSummary }
        : {}),
      ...(task.scheduleMode ? { scheduleMode: task.scheduleMode } : {}),
      ...(task.rotationMode ? { rotationMode: task.rotationMode } : {}),
      ...(task.assigneeName ? { assigneeName: task.assigneeName } : {}),
      ...(task.nextAssigneeName &&
      task.rotatesToOther &&
      task.nextAssigneeName !== task.assigneeName
        ? { nextAssigneeName: task.nextAssigneeName }
        : {}),
      ...(task.rotatesToOther ? { rotatesToOther: true } : {}),
      ...(task.assigneePool && task.assigneePool.length > 0
        ? { assigneePool: task.assigneePool }
        : {}),
      ...(typeof task.assigneePoolCount === 'number' &&
      task.assigneePoolCount > 0
        ? { assigneePoolCount: task.assigneePoolCount }
        : {}),
      ...(typeof task.syncedAtMs === 'number' && task.syncedAtMs > 0
        ? { syncedAtMs: task.syncedAtMs }
        : {}),
    }))

  const pinnedPages: AndroidWidgetSnapshot['pinnedPages'] = []
  for (const doc of documentsState.sortedDocuments) {
    if (doc.deleted_at) continue
    if (doc.properties?.content_type !== 'page') continue
    if (offlineState.offlinePolicies[doc.id] !== 'pinned') continue
    pinnedPages.push({
      docId: doc.id,
      title: pageTitle(doc.id),
      icon: pageIconOf(doc.properties),
      url: `/${routeHash(null, doc.id)}`,
    })
    if (pinnedPages.length >= MAX_WIDGET_PINNED_PAGES) break
  }

  const recentNotifications: AndroidWidgetSnapshot['recentNotifications'] = []
  for (const item of notificationsState.items) {
    if (
      isNotificationRead(
        item,
        notificationsState.readCursor,
        notificationsState.readIds,
      )
    ) {
      continue
    }
    const redirectDocId =
      item.action?.kind === 'redirect'
        ? tryDocumentId(item.action.document_id)
        : null
    const url = redirectDocId
      ? `/${routeHash(null, redirectDocId, item.action?.kind === 'redirect' ? (item.action.block_id ?? null) : null)}`
      : '/#/notifications'
    recentNotifications.push({
      id: item.id,
      title: item.title,
      body: item.body,
      url,
    })
    if (recentNotifications.length >= MAX_WIDGET_NOTIFICATIONS) break
  }

  return {
    updatedAtMs: Date.now(),
    ...(notificationsState.scheduleUpdatedAtMs > 0
      ? { dueTasksUpdatedAtMs: notificationsState.scheduleUpdatedAtMs }
      : {}),
    unreadCount: notificationsState.unreadCount,
    dueTasks,
    pinnedPages,
    recentNotifications,
    theme: buildWidgetTheme(),
  }
}

export function syncAndroidWidgets(): void {
  if (!isAndroidNative()) return
  if (authState.booting) return
  if (!authState.session && authState.bootError) return
  const snapshot = buildWidgetSnapshot()
  const dueTasksSignature =
    snapshot && notificationsState.scheduleLoaded
      ? JSON.stringify({
          dueTasksUpdatedAtMs: snapshot.dueTasksUpdatedAtMs ?? 0,
          dueTasks: snapshot.dueTasks,
        })
      : ''
  const preserveDueTasks =
    !notificationsState.scheduleLoaded ||
    (lastSyncedDueTasksSignature !== '' &&
      dueTasksSignature === lastSyncedDueTasksSignature)
  const signature = snapshot
    ? JSON.stringify({
        scheduleLoaded: notificationsState.scheduleLoaded,
        unreadCount: snapshot.unreadCount,
        dueTasks: notificationsState.scheduleLoaded ? snapshot.dueTasks : null,
        dueTasksUpdatedAtMs: notificationsState.scheduleLoaded
          ? (snapshot.dueTasksUpdatedAtMs ?? 0)
          : null,
        pinnedPages: snapshot.pinnedPages,
        recentNotifications: snapshot.recentNotifications,
        theme: snapshot.theme,
      })
    : 'null'
  if (signature === lastSerializedSignature) return
  lastSerializedSignature = signature

  if (widgetSyncTimer !== null) {
    clearTimeout(widgetSyncTimer)
    widgetSyncTimer = null
  }
  pendingWidgetSync = null
  if (!snapshot) {
    lastSyncedDueTasksSignature = ''
    void updateAndroidWidgetSnapshot(null)
    return
  }
  pendingWidgetSync = { snapshot, preserveDueTasks, dueTasksSignature }
  widgetSyncTimer = setTimeout(() => {
    flushAndroidWidgetSync()
  }, WIDGET_SYNC_DEBOUNCE_MS)
}

export function flushAndroidWidgetSync(): void {
  if (widgetSyncTimer !== null) {
    clearTimeout(widgetSyncTimer)
    widgetSyncTimer = null
  }
  const pending = pendingWidgetSync
  pendingWidgetSync = null
  if (!pending) return
  if (!pending.preserveDueTasks) {
    lastSyncedDueTasksSignature = pending.dueTasksSignature
  }
  void updateAndroidWidgetSnapshot(pending.snapshot, {
    preserveDueTasks: pending.preserveDueTasks,
  })
}

export function stopAndroidWidgetSync(): void {
  if (widgetSyncTimer !== null) {
    clearTimeout(widgetSyncTimer)
    widgetSyncTimer = null
  }
  pendingWidgetSync = null
  lastSerializedSignature = ''
  lastSyncedDueTasksSignature = ''
}
