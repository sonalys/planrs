import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  cacheNotificationCursor,
  cacheServerNotifications,
  queueNotificationRead,
  readOfflineNotifications,
  readQueuedNotificationReads,
} from '@/lib/api/offline'
import { authState } from '@/lib/app/core/auth.svelte'
import { connectionState, workspace } from '@/lib/app/core/connection.svelte'
import { documentsState } from '@/lib/app/core/documents.svelte'
import {
  clearPushMetaDb,
  readPendingNotificationReads,
  readPendingTaskCompletions,
  readRecurringSchedule,
  writePendingTaskCompletions,
  writeRecurringSchedule,
} from '@/lib/app/core/pushMetaDb'
import * as pushNotifications from '@/lib/app/core/pushNotifications.svelte'
import * as routing from '@/lib/app/core/routing.svelte'
import { pageDocumentState } from '@/lib/app/page/pageDocument.svelte'
import { documentId, newSectionId, userId } from '@/lib/models/ids'
import type { Snapshot } from '@/lib/models/types'
import { membersState } from './members.svelte'
import {
  checkOfflineDueRecurringTasks,
  clearNotificationsState,
  collectDueRecurringNotificationsFromSnapshot,
  collectScheduledRecurringTasksFromSnapshot,
  flushPendingMobileNotificationReads,
  flushPendingMobileTaskCompletions,
  handleLiveNotificationEvent,
  handleLiveRecurringTasksEvent,
  handleNotificationsTransportConnected,
  handleNotificationsTransportDisconnected,
  initNotificationsSession,
  isUnreadNotification,
  loadNotifications,
  markAllNotificationsRead,
  markLocalNotificationDismissed,
  markNotificationRead,
  markNotificationReadByPushRef,
  notificationsState,
  openMobileNotificationTarget,
  openNotifications,
  performNotificationAction,
  recordOfflineAutomationNotifications,
  removeRecurringScheduleForDocuments,
  startOfflineNotificationScanner,
  stopOfflineNotificationScanner,
  syncNotificationsFromStorage,
  toggleNotificationsPopover,
  watchOpenPageRecurringNotifications,
} from './notifications.svelte'

const ALICE_ID = userId('0190a000-0000-7000-8000-000000000010')
const BOB_ID = userId('0190a000-0000-7000-8000-000000000011')
const DOC_ID = documentId('0190a000-0000-7000-8000-000000000020')

describe('notifications store', () => {
  beforeEach(() => {
    localStorage.clear()
    clearNotificationsState()
    authState.session = { user_id: ALICE_ID, username: 'alice' }
  })

  afterEach(() => {
    vi.restoreAllMocks()
    clearNotificationsState()
    authState.session = null
    routing.routingState.selectedId = null
    routing.routingState.selectedFolderId = null
    routing.routingState.profileUserId = null
    routing.routingState.pendingRoute = null
    routing.routingState.publicReturnHash = null
    routing.routingState.profileReturnHash = null
    routing.routingState.initialRouteDone = false
    routing.routingState.lastAppliedHash = ''
    routing.routingState.focusedSectionKey = null
    window.history.replaceState(null, '', '#/')
  })

  it('collects offline due recurring tasks assigned to the current user with deterministic dedup keys', () => {
    const recurringSectionId = newSectionId()
    const dueTaskId = newSectionId()
    const otherAssigneeTaskId = newSectionId()
    const futureTaskId = newSectionId()
    const dueAtMs = Date.parse('2026-12-15T08:00:00.000Z')
    const nowMs = Date.parse('2026-12-15T09:00:00.000Z')
    const snapshot: Snapshot = {
      shape: null,
      sections: {},
      properties: {},
      blocks: [
        {
          id: recurringSectionId,
          type: 'recurring',
          recurring: { title: 'Chores' },
        },
      ],
      inside: {
        [recurringSectionId]: [
          {
            id: dueTaskId,
            type: 'recurring_task',
            parent: recurringSectionId,
            title: 'Water plants',
            schedule: { every_minutes: 60 },
            scheduleMode: 'fixed',
            rotationMode: 'rotate',
            assignees: [ALICE_ID],
            createdAt: '2026-12-15T07:00:00.000Z',
          },
          {
            id: otherAssigneeTaskId,
            type: 'recurring_task',
            parent: recurringSectionId,
            title: 'Bob task',
            schedule: { every_minutes: 60 },
            scheduleMode: 'fixed',
            rotationMode: 'rotate',
            assignees: [BOB_ID],
            createdAt: '2026-12-15T07:00:00.000Z',
          },
          {
            id: futureTaskId,
            type: 'recurring_task',
            parent: recurringSectionId,
            title: 'Tomorrow task',
            schedule: { every_minutes: 1440 },
            scheduleMode: 'fixed',
            rotationMode: 'rotate',
            assignees: [ALICE_ID],
            createdAt: '2026-12-15T08:30:00.000Z',
          },
        ],
      },
    }

    const items = collectDueRecurringNotificationsFromSnapshot(
      DOC_ID,
      snapshot,
      ALICE_ID,
      nowMs,
    )
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({
      kind: 'recurring_task_due',
      source: 'offline',
      title: 'Task Reminder',
      body: 'Water plants task is due',
      document_id: DOC_ID,
      action: {
        kind: 'redirect',
        document_id: DOC_ID,
        block_id: dueTaskId,
      },
      dedup_key: `recurring:${DOC_ID}:${dueTaskId}:count:1@${dueAtMs}`,
      created_at: '2026-12-15T08:00:00.000Z',
    })
  })

  it('records offline automation notifications filtered by recipient', () => {
    const blockId = newSectionId()
    recordOfflineAutomationNotifications(DOC_ID, 'Alert rule', [
      {
        title: 'For Alice',
        body: '',
        recipients: [ALICE_ID],
        block_id: blockId,
      },
      {
        title: 'For Bob only',
        body: 'Ignored',
        recipients: [BOB_ID],
      },
      {
        title: 'For anyone',
        body: 'Custom body',
        recipients: [],
      },
      {
        title: 'Omitted fields',
      },
    ])

    expect(notificationsState.items).toHaveLength(3)
    expect(notificationsState.items.map((item) => item.title).sort()).toEqual([
      'For Alice',
      'For anyone',
      'Omitted fields',
    ])
    const aliceItem = notificationsState.items.find(
      (item) => item.title === 'For Alice',
    )
    expect(aliceItem?.body).toBe('From automation "Alert rule"')
    const omittedItem = notificationsState.items.find(
      (item) => item.title === 'Omitted fields',
    )
    expect(omittedItem?.body).toBe('From automation "Alert rule"')
    expect(aliceItem?.action).toEqual({
      kind: 'redirect',
      document_id: DOC_ID,
      block_id: blockId,
    })
    expect(notificationsState.unreadCount).toBe(3)
  })

  it('merges live WebSocket notification and read cursor events', () => {
    handleLiveNotificationEvent({
      notification: {
        id: '0190a000-0000-7000-8000-000000000101',
        kind: 'mention',
        title: 'Bob mentioned you',
        body: 'Please review',
        document_id: DOC_ID,
        action: { kind: 'redirect', document_id: DOC_ID },
        created_at: '2026-12-15T10:00:00.000Z',
      },
    })
    expect(notificationsState.items).toHaveLength(1)
    expect(notificationsState.unreadCount).toBe(1)

    handleLiveNotificationEvent({
      read_cursor: {
        read_at: '2026-12-15T10:00:00.000Z',
        notification_id: '0190a000-0000-7000-8000-000000000101',
      },
    })
    expect(notificationsState.unreadCount).toBe(0)
    expect(isUnreadNotification(notificationsState.items[0])).toBe(false)
  })

  it('performs redirect actions, marks only that notification read, and syncs to server', async () => {
    const blockId = newSectionId()
    const openDocSpy = vi
      .spyOn(routing, 'openDocumentReference')
      .mockResolvedValue()
    const markSpy = vi
      .spyOn(workspace, 'markMyNotificationRead')
      .mockImplementation(async (id) => {
        const existing = notificationsState.serverItems.find(
          (item) => item.id === id,
        )
        return existing
          ? { ...existing, read_at: '2026-12-15T11:01:00.000Z' }
          : null
      })

    handleLiveNotificationEvent({
      notification: {
        id: '0190a000-0000-7000-8000-000000000200',
        kind: 'mention',
        title: 'Older unread mention',
        body: 'Still unread',
        document_id: DOC_ID,
        action: {
          kind: 'redirect',
          document_id: DOC_ID,
        },
        created_at: '2026-12-15T10:59:00.000Z',
      },
    })
    handleLiveNotificationEvent({
      notification: {
        id: '0190a000-0000-7000-8000-000000000201',
        kind: 'comment_reply',
        title: 'Bob replied to your comment',
        body: 'Done!',
        document_id: DOC_ID,
        action: {
          kind: 'redirect',
          document_id: DOC_ID,
          block_id: blockId,
        },
        created_at: '2026-12-15T11:00:00.000Z',
      },
    })
    notificationsState.popoverOpen = true
    notificationsState.pageOpen = true

    await performNotificationAction(notificationsState.items[0])

    expect(notificationsState.popoverOpen).toBe(false)
    expect(notificationsState.pageOpen).toBe(false)
    expect(openDocSpy).toHaveBeenCalledWith(DOC_ID, blockId, null)
    expect(markSpy).toHaveBeenCalledWith('0190a000-0000-7000-8000-000000000201')
    expect(isUnreadNotification(notificationsState.items[0])).toBe(false)
    expect(isUnreadNotification(notificationsState.items[1])).toBe(true)
    expect(notificationsState.unreadCount).toBe(1)
  })

  it('marks all notifications read and syncs an unbounded cursor', async () => {
    const cursorSpy = vi
      .spyOn(workspace, 'setMyNotificationReadCursor')
      .mockImplementation(async (cursor) => cursor)

    recordOfflineAutomationNotifications(DOC_ID, 'Rule', [
      { title: 'One', body: 'A', recipients: [] },
      { title: 'Two', body: 'B', recipients: [] },
    ])
    expect(notificationsState.unreadCount).toBe(2)

    await markAllNotificationsRead()

    expect(notificationsState.unreadCount).toBe(0)
    expect(cursorSpy).toHaveBeenCalledTimes(1)
    expect(cursorSpy.mock.calls[0]?.[0].notification_id).toBeNull()
  })

  it('marks matching bell notifications read when a mobile notification is clicked', async () => {
    await clearPushMetaDb()
    connectionState.networkOnline = true
    const serverReadSpy = vi
      .spyOn(pushNotifications, 'markPushNotificationReadOnServer')
      .mockResolvedValue(true)

    const dedupKey = `recurring:${DOC_ID}:Task due: Water plants:count:1@1797325200000`
    handleLiveNotificationEvent({
      notification: {
        id: '0190a000-0000-7000-8000-000000000301',
        kind: 'recurring_task_due',
        title: 'Task due: Water plants',
        body: 'Water plants is due.',
        document_id: DOC_ID,
        action: {
          kind: 'redirect',
          document_id: DOC_ID,
          block_id: '0190a000-0000-7000-8000-000000000399',
        },
        dedup_key: dedupKey,
        created_at: '2026-12-15T11:00:00.000Z',
      },
    })
    expect(notificationsState.unreadCount).toBe(1)

    await openMobileNotificationTarget(
      `/#/p/${DOC_ID}/b/0190a000-0000-7000-8000-000000000399`,
      null,
      dedupKey,
    )

    expect(notificationsState.unreadCount).toBe(0)
    expect(notificationsState.serverItems[0]?.read_at).toBeTruthy()
    expect(serverReadSpy).toHaveBeenCalledWith(null, dedupKey)
    expect(location.hash).toBe(
      `#/p/${DOC_ID}/b/0190a000-0000-7000-8000-000000000399`,
    )

    const secondId = '0190a000-0000-7000-8000-000000000302'
    handleLiveNotificationEvent({
      notification: {
        id: secondId,
        kind: 'mention',
        title: 'Bob mentioned you',
        body: 'Hey',
        document_id: DOC_ID,
        action: { kind: 'redirect', document_id: DOC_ID },
        created_at: '2026-12-15T11:05:00.000Z',
      },
    })
    expect(notificationsState.unreadCount).toBe(1)
    await markNotificationReadByPushRef(secondId, null)
    expect(notificationsState.unreadCount).toBe(0)
    await clearPushMetaDb()
  })

  it('collects upcoming known recurring due dates for offline wakeups', () => {
    const recurringSectionId = newSectionId()
    const futureTaskId = newSectionId()
    const nowMs = Date.parse('2026-12-15T09:00:00.000Z')
    const snapshot: Snapshot = {
      shape: null,
      sections: {},
      properties: {},
      blocks: [
        {
          id: recurringSectionId,
          type: 'recurring',
          recurring: { title: 'Chores' },
        },
      ],
      inside: {
        [recurringSectionId]: [
          {
            id: futureTaskId,
            type: 'recurring_task',
            parent: recurringSectionId,
            title: 'Weekly sync',
            schedule: { every_minutes: 120 },
            scheduleMode: 'fixed',
            rotationMode: 'unassigned',
            assignees: [],
            createdAt: '2026-12-15T08:30:00.000Z',
          },
        ],
      },
    }

    const scheduled = collectScheduledRecurringTasksFromSnapshot(
      DOC_ID,
      snapshot,
      ALICE_ID,
      nowMs,
    )
    expect(scheduled).toHaveLength(1)
    expect(scheduled[0]).toMatchObject({
      docId: DOC_ID,
      taskId: futureTaskId,
      title: 'Weekly sync',
      dueAtMs: Date.parse('2026-12-15T10:30:00.000Z'),
      dedupKey: `recurring:${DOC_ID}:${futureTaskId}:count:1@${Date.parse('2026-12-15T10:30:00.000Z')}`,
      scheduleSummary: 'Every 2 hours',
      scheduleMode: 'fixed',
      rotationMode: 'unassigned',
      rotatesToOther: false,
    })
  })

  it('queues offline server notification reads, syncs offline recurring dedup reads, and refreshes on bell open', async () => {
    await clearPushMetaDb()
    connectionState.networkOnline = false

    const serverNotifId = '0190a000-0000-7000-8000-000000000401'
    handleLiveNotificationEvent({
      notification: {
        id: serverNotifId,
        kind: 'mention',
        title: 'Offline read test',
        body: 'Needs sync',
        document_id: DOC_ID,
        action: { kind: 'redirect', document_id: DOC_ID },
        created_at: '2026-12-15T12:00:00.000Z',
      },
    })

    await markNotificationRead(notificationsState.items[0])
    expect(readQueuedNotificationReads()).toEqual([serverNotifId])
    expect(notificationsState.cursorSyncPending).toBe(true)
    expect(notificationsState.unreadCount).toBe(0)

    const recurringDedup = `recurring:${DOC_ID}:Task due: Backup:count:1@1797325200000`
    notificationsState.offlineItems = [
      {
        id: 'offline:recurring:test-1',
        kind: 'recurring_task_due',
        source: 'offline',
        title: 'Task due: Backup',
        body: 'Backup is due.',
        actor_id: null,
        document_id: DOC_ID,
        action: { kind: 'redirect', document_id: DOC_ID },
        dedup_key: recurringDedup,
        created_at: '2026-12-15T12:05:00.000Z',
      },
    ]

    await markNotificationRead(notificationsState.offlineItems[0])
    const expectedMeta = {
      kind: 'recurring_task_due',
      title: 'Task due: Backup',
      body: 'Backup is due.',
      documentId: DOC_ID,
      createdAt: '2026-12-15T12:05:00.000Z',
    }
    expect(await readPendingNotificationReads()).toEqual([
      { id: null, dedupKey: recurringDedup, ...expectedMeta },
    ])
    expect(notificationsState.offlineItems[0]?.read_at).toBeTruthy()
    expect(readOfflineNotifications()[0]?.read_at).toBeTruthy()

    connectionState.networkOnline = true
    const pushReadSpy = vi
      .spyOn(pushNotifications, 'markPushNotificationReadOnServer')
      .mockResolvedValue(true)
    await flushPendingMobileNotificationReads()
    expect(pushReadSpy).toHaveBeenCalledWith(null, recurringDedup, expectedMeta)
    expect(await readPendingNotificationReads()).toEqual([])

    notificationsState.loaded = true
    connectionState.transportStatus = 'open'
    const loadSpy = vi.spyOn(workspace, 'myNotifications').mockResolvedValue({
      items: [],
      next_cursor: null,
      read_cursor: null,
    })
    toggleNotificationsPopover()
    await Promise.resolve()
    expect(loadSpy).not.toHaveBeenCalled()
    connectionState.transportStatus = 'idle'
    await clearPushMetaDb()
  })

  it('preserves live read markers across an in-flight loadNotifications and syncs read state from storage', async () => {
    connectionState.networkOnline = true
    const notifId = '0190a000-0000-7000-8000-000000000402'
    const baseItem = {
      id: notifId,
      kind: 'mention' as const,
      source: 'server' as const,
      title: 'Race test',
      body: 'Body',
      actor_id: null,
      document_id: DOC_ID,
      action: { kind: 'redirect' as const, document_id: DOC_ID },
      dedup_key: 'mention:race-1',
      created_at: '2026-12-15T12:00:00.000Z',
    }
    const dismissSpy = vi
      .spyOn(pushNotifications, 'dismissDisplayedNotifications')
      .mockResolvedValue()

    const pendingFetch: {
      resolve:
        | ((value: {
            items: (typeof baseItem)[]
            next_cursor: null
            read_cursor: null
          }) => void)
        | null
    } = { resolve: null }
    vi.spyOn(workspace, 'myNotifications').mockImplementation(
      () =>
        new Promise((resolve) => {
          pendingFetch.resolve = resolve
        }),
    )

    const loadPromise = loadNotifications()
    await vi.waitFor(() => {
      expect(pendingFetch.resolve).toBeTypeOf('function')
    })
    handleLiveNotificationEvent({
      notification: {
        ...baseItem,
        read_at: '2026-12-15T12:01:00.000Z',
      },
    })
    expect(notificationsState.unreadCount).toBe(0)
    expect(dismissSpy).toHaveBeenCalled()

    pendingFetch.resolve?.({
      items: [baseItem],
      next_cursor: null,
      read_cursor: null,
    })
    await loadPromise

    expect(notificationsState.unreadCount).toBe(0)
    expect(notificationsState.serverItems[0]?.read_at).toBe(
      '2026-12-15T12:01:00.000Z',
    )

    const secondId = '0190a000-0000-7000-8000-000000000403'
    handleLiveNotificationEvent({
      notification: {
        ...baseItem,
        id: secondId,
        dedup_key: 'mention:storage-2',
        created_at: '2026-12-15T12:10:00.000Z',
      },
    })
    expect(notificationsState.unreadCount).toBe(1)

    cacheServerNotifications([
      {
        ...baseItem,
        id: secondId,
        dedup_key: 'mention:storage-2',
        created_at: '2026-12-15T12:10:00.000Z',
        read_at: '2026-12-15T12:11:00.000Z',
      },
    ])
    cacheNotificationCursor({
      read_at: '2026-12-15T12:10:00.000Z',
      notification_id: null,
    })
    syncNotificationsFromStorage()
    expect(notificationsState.unreadCount).toBe(0)
  })

  it('persists offline recurring read metadata, prunes superseded offline items, and falls back when GraphQL mark-read fails', async () => {
    await clearPushMetaDb()
    connectionState.networkOnline = true

    const blockId = newSectionId()
    const recurringDedup = `recurring:${DOC_ID}:Task due: Water plants:count:2@1797328800000`
    notificationsState.offlineItems = [
      {
        id: 'offline:recurring:online-1',
        kind: 'recurring_task_due',
        source: 'offline',
        title: 'Task due: Water plants',
        body: 'Water plants is due.',
        actor_id: null,
        document_id: DOC_ID,
        action: { kind: 'redirect', document_id: DOC_ID, block_id: blockId },
        dedup_key: recurringDedup,
        created_at: '2026-12-15T13:00:00.000Z',
      },
    ]
    const pushReadSpy = vi
      .spyOn(pushNotifications, 'markPushNotificationReadOnServer')
      .mockResolvedValue(true)

    await markNotificationRead(notificationsState.offlineItems[0])
    expect(pushReadSpy).toHaveBeenCalledWith(null, recurringDedup, {
      kind: 'recurring_task_due',
      title: 'Task due: Water plants',
      body: 'Water plants is due.',
      documentId: DOC_ID,
      blockId,
      createdAt: '2026-12-15T13:00:00.000Z',
    })
    expect(notificationsState.offlineItems[0]?.read_at).toBeTruthy()
    expect(notificationsState.unreadCount).toBe(0)

    handleLiveNotificationEvent({
      notification: {
        id: '0190a000-0000-7000-8000-000000000501',
        kind: 'recurring_task_due',
        title: 'Task due: Water plants',
        body: 'Water plants is due.',
        document_id: DOC_ID,
        action: { kind: 'redirect', document_id: DOC_ID, block_id: blockId },
        dedup_key: recurringDedup,
        created_at: '2026-12-15T13:00:00.000Z',
        read_at: '2026-12-15T13:01:00.000Z',
      },
    })
    expect(notificationsState.offlineItems).toEqual([])
    expect(readOfflineNotifications()).toEqual([])

    const serverNotifId = '0190a000-0000-7000-8000-000000000502'
    handleLiveNotificationEvent({
      notification: {
        id: serverNotifId,
        kind: 'mention',
        title: 'Alice mentioned you',
        body: 'Check this',
        document_id: DOC_ID,
        action: { kind: 'redirect', document_id: DOC_ID },
        dedup_key: 'mention:fallback-1',
        created_at: '2026-12-15T13:05:00.000Z',
      },
    })
    vi.spyOn(workspace, 'markMyNotificationRead').mockRejectedValueOnce(
      new Error('GraphQL failed'),
    )
    pushReadSpy.mockResolvedValueOnce(true)

    await markNotificationRead(notificationsState.serverItems[0])
    expect(pushReadSpy).toHaveBeenLastCalledWith(
      serverNotifId,
      'mention:fallback-1',
      {
        kind: 'mention',
        title: 'Alice mentioned you',
        body: 'Check this',
        documentId: DOC_ID,
        createdAt: '2026-12-15T13:05:00.000Z',
      },
    )
    expect(notificationsState.serverItems[0]?.read_at).toBeTruthy()
    expect(readQueuedNotificationReads()).toEqual([])

    const queuedId = '0190a000-0000-7000-8000-000000000503'
    handleLiveNotificationEvent({
      notification: {
        id: queuedId,
        kind: 'mention',
        title: 'Second mention',
        body: 'Retry me',
        document_id: DOC_ID,
        action: { kind: 'redirect', document_id: DOC_ID },
        dedup_key: 'mention:fallback-2',
        created_at: '2026-12-15T13:10:00.000Z',
      },
    })
    vi.spyOn(workspace, 'markMyNotificationRead').mockResolvedValueOnce(null)
    pushReadSpy.mockResolvedValueOnce(false)

    await markNotificationRead(notificationsState.serverItems[0])
    expect(readQueuedNotificationReads()).toEqual([queuedId])
    expect(notificationsState.cursorSyncPending).toBe(true)
    await clearPushMetaDb()
  })

  it('triggers desktop notifications when the window is visible but unfocused', () => {
    const showSpy = vi
      .spyOn(pushNotifications, 'showMobileNotification')
      .mockResolvedValue(true)
    const visibilityDescriptor = Object.getOwnPropertyDescriptor(
      document,
      'visibilityState',
    )
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'visible',
    })
    const hasFocusSpy = vi.spyOn(document, 'hasFocus').mockReturnValue(false)
    try {
      handleLiveNotificationEvent({
        notification: {
          id: '0190a000-0000-7000-8000-000000000601',
          kind: 'mention',
          title: 'Desktop unfocused mention',
          body: 'Should alert',
          document_id: DOC_ID,
          action: { kind: 'redirect', document_id: DOC_ID },
          created_at: '2026-12-15T14:00:00.000Z',
        },
      })
      expect(showSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          id: '0190a000-0000-7000-8000-000000000601',
          title: 'Desktop unfocused mention',
          createdAt: '2026-12-15T14:00:00.000Z',
        }),
        expect.any(Function),
      )
    } finally {
      hasFocusSpy.mockRestore()
      if (visibilityDescriptor) {
        Object.defineProperty(document, 'visibilityState', visibilityDescriptor)
      }
    }
  })

  it('does not auto-dismiss test notifications when all workspace notifications are read', async () => {
    connectionState.networkOnline = true
    vi.spyOn(workspace, 'myNotifications').mockResolvedValue({
      items: [],
      next_cursor: null,
      read_cursor: null,
    })
    const dismissSpy = vi
      .spyOn(pushNotifications, 'dismissDisplayedNotifications')
      .mockResolvedValue()

    await loadNotifications()
    const matcher = dismissSpy.mock.calls[0]?.[0]
    expect(matcher).toBeTypeOf('function')
    expect(
      matcher?.({
        id: null,
        tag: 'test:0190a000-0000-7000-8000-000000000999',
        createdAt: '2026-12-16T22:00:00.000Z',
        kind: 'test',
      }),
    ).toBe(false)
    expect(
      matcher?.({
        id: null,
        tag: 'test:legacy-no-kind',
        createdAt: '2026-12-16T22:00:00.000Z',
        kind: null,
      }),
    ).toBe(false)
    expect(
      matcher?.({
        id: '0190a000-0000-7000-8000-000000000998',
        tag: 'mention:old-1',
        createdAt: '2026-12-16T22:00:00.000Z',
        kind: 'mention',
      }),
    ).toBe(true)
  })

  it('syncs recurring tasks and notification snapshots over WS without HTTP polling and avoids duplicate OS notifications', async () => {
    await clearPushMetaDb()
    connectionState.networkOnline = true
    connectionState.transportStatus = 'open'
    const showSpy = vi
      .spyOn(pushNotifications, 'showMobileNotification')
      .mockResolvedValue(true)
    const loadSpy = vi.spyOn(workspace, 'myNotifications').mockResolvedValue({
      items: [],
      next_cursor: null,
      read_cursor: null,
    })
    const refreshWsSpy = vi
      .spyOn(workspace, 'requestNotificationsRefresh')
      .mockReturnValue(true)
    const visibilityDescriptor = Object.getOwnPropertyDescriptor(
      document,
      'visibilityState',
    )
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'hidden',
    })
    const hasFocusSpy = vi.spyOn(document, 'hasFocus').mockReturnValue(false)
    try {
      pushNotifications.pushState.subscribed = true
      handleLiveNotificationEvent({
        notification: {
          id: '0190a000-0000-7000-8000-000000000701',
          kind: 'recurring_task_due',
          title: 'Task due: Feed cat',
          body: 'Feed cat is due.',
          document_id: DOC_ID,
          action: { kind: 'redirect', document_id: DOC_ID },
          dedup_key: `recurring:${DOC_ID}:Task due: Feed cat:count:1@1000`,
          created_at: '2026-12-16T10:00:00.000Z',
        },
      })
      expect(showSpy).not.toHaveBeenCalled()

      const taskId = newSectionId()
      const dueAtMs = Date.parse('2026-12-16T10:00:00.000Z')
      const dedupKey = `recurring:${DOC_ID}:${taskId}:count:1@${dueAtMs}`
      startOfflineNotificationScanner()
      handleLiveRecurringTasksEvent({
        checked_at_ms: dueAtMs + 5_000,
        tasks: [
          {
            document_id: DOC_ID,
            document_title: 'Chores',
            task_id: taskId,
            title: 'Take bins out',
            status: 'overdue',
            due: true,
            due_at_ms: dueAtMs,
            occurrence_key: `count:1@${dueAtMs}`,
            dedup_key: dedupKey,
            completed_count: 0,
            last_completion_id: null,
            notification_title: 'Task due: Take bins out',
            notification_body: 'Take bins out is due.',
            url: `/#/p/${DOC_ID}/b/${taskId}`,
          },
        ],
      })
      expect(notificationsState.scheduleLoaded).toBe(true)
      expect(notificationsState.scheduledTasks).toHaveLength(1)
      expect(notificationsState.scheduledTasks[0]?.taskId).toBe(taskId)
      expect(notificationsState.offlineItems).toEqual([])
      expect(loadSpy).not.toHaveBeenCalled()

      toggleNotificationsPopover()
      openNotifications(false)
      window.dispatchEvent(new Event('focus'))
      window.dispatchEvent(new Event('online'))
      document.dispatchEvent(new Event('visibilitychange'))
      await Promise.resolve()
      expect(loadSpy).not.toHaveBeenCalled()

      const refreshPromise = loadNotifications()
      await vi.waitFor(() => {
        expect(refreshWsSpy).toHaveBeenCalledOnce()
      })
      expect(loadSpy).not.toHaveBeenCalled()
      pushNotifications.pushState.subscribed = false
      notificationsState.loaded = true
      handleLiveNotificationEvent({
        snapshot: {
          items: [
            {
              id: '0190a000-0000-7000-8000-000000000702',
              kind: 'recurring_task_due',
              title: 'Task due: Take bins out',
              body: 'Take bins out is due.',
              document_id: DOC_ID,
              action: {
                kind: 'redirect',
                document_id: DOC_ID,
                block_id: taskId,
              },
              dedup_key: dedupKey,
              created_at: new Date(dueAtMs).toISOString(),
            },
          ],
        },
      })
      await refreshPromise
      expect(showSpy).toHaveBeenCalledTimes(1)
      expect(showSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          id: '0190a000-0000-7000-8000-000000000702',
          tag: dedupKey,
        }),
        expect.any(Function),
      )

      connectionState.transportStatus = 'offline'
      connectionState.networkOnline = false
      handleNotificationsTransportDisconnected()
      const offlineTaskId = newSectionId()
      const offlineDueMs = Date.parse('2026-12-16T09:00:00.000Z')
      const offlineDedup = `recurring:${DOC_ID}:${offlineTaskId}:count:1@${offlineDueMs}`
      handleLiveRecurringTasksEvent({
        checked_at_ms: offlineDueMs + 1_000,
        tasks: [
          {
            document_id: DOC_ID,
            document_title: 'Chores',
            task_id: offlineTaskId,
            title: 'Offline chore',
            status: 'due',
            due: true,
            due_at_ms: offlineDueMs,
            occurrence_key: `count:1@${offlineDueMs}`,
            dedup_key: offlineDedup,
            completed_count: 0,
            last_completion_id: null,
            notification_title: 'Recurring task due',
            notification_body: 'Offline chore task is due',
            url: `/#/p/${DOC_ID}/b/${offlineTaskId}`,
          },
        ],
      })
      showSpy.mockClear()
      await checkOfflineDueRecurringTasks(offlineDueMs + 5_000)
      expect(notificationsState.offlineItems).toHaveLength(1)
      expect(notificationsState.offlineItems[0]?.dedup_key).toBe(offlineDedup)
      expect(showSpy).toHaveBeenCalledTimes(1)

      connectionState.networkOnline = true
      connectionState.transportStatus = 'open'
      handleNotificationsTransportConnected()
    } finally {
      stopOfflineNotificationScanner()
      connectionState.transportStatus = 'idle'
      pushNotifications.pushState.subscribed = false
      hasFocusSpy.mockRestore()
      if (visibilityDescriptor) {
        Object.defineProperty(document, 'visibilityState', visibilityDescriptor)
      }
      await clearPushMetaDb()
    }
  })

  it('buffers WS notifications_snapshot and recurring_tasks_changed arriving before session boot and drains on initNotificationsSession', async () => {
    await clearPushMetaDb()
    clearNotificationsState()
    authState.session = null
    connectionState.networkOnline = true
    connectionState.transportStatus = 'open'
    const loadSpy = vi.spyOn(workspace, 'myNotifications')

    const taskId = newSectionId()
    const dueAtMs = Date.parse('2026-12-16T10:00:00.000Z')
    handleLiveNotificationEvent({
      snapshot: {
        items: [
          {
            id: '0190a000-0000-7000-8000-000000000790',
            kind: 'mention',
            title: 'Early WS mention',
            body: 'Arrived before graphqlMe',
            document_id: DOC_ID,
            action: { kind: 'redirect', document_id: DOC_ID },
            dedup_key: 'mention:early-boot-1',
            created_at: '2026-12-16T10:00:00.000Z',
          },
        ],
        next_cursor: 'cur-early',
        read_cursor: { read_at: '2026-12-15T00:00:00.000Z' },
      },
    })
    handleLiveRecurringTasksEvent({
      checked_at_ms: dueAtMs,
      tasks: [
        {
          document_id: DOC_ID,
          document_title: 'Chores',
          task_id: taskId,
          title: 'Early WS task',
          status: 'upcoming',
          due: false,
          due_at_ms: dueAtMs + 60_000,
          occurrence_key: `count:1@${dueAtMs + 60_000}`,
          dedup_key: `recurring:${DOC_ID}:${taskId}:count:1@${dueAtMs + 60_000}`,
          completed_count: 0,
          last_completion_id: null,
          notification_title: 'Recurring task due',
          notification_body: 'Early WS task task is due',
          url: `/#/p/${DOC_ID}/b/${taskId}`,
        },
      ],
    })
    expect(notificationsState.serverItems).toEqual([])
    expect(notificationsState.scheduledTasks).toEqual([])

    authState.session = { user_id: ALICE_ID, username: 'alice' }
    initNotificationsSession()

    expect(notificationsState.loaded).toBe(true)
    expect(notificationsState.serverItems).toHaveLength(1)
    expect(notificationsState.serverItems[0]?.title).toBe('Early WS mention')
    expect(notificationsState.nextCursor).toBe('cur-early')
    expect(notificationsState.scheduleLoaded).toBe(true)
    expect(notificationsState.scheduledTasks).toHaveLength(1)
    expect(notificationsState.scheduledTasks[0]?.taskId).toBe(taskId)
    expect(loadSpy).not.toHaveBeenCalled()

    stopOfflineNotificationScanner()
    connectionState.transportStatus = 'idle'
    await clearPushMetaDb()
  })

  it('falls back to /api/push/read when GraphQL markMyNotificationRead only queues locally while online', async () => {
    await clearPushMetaDb()
    connectionState.networkOnline = true
    const fallbackId = '0190a000-0000-7000-8000-000000000801'
    handleLiveNotificationEvent({
      notification: {
        id: fallbackId,
        kind: 'mention',
        title: 'Local queue fallback test',
        body: 'Should propagate via REST',
        document_id: DOC_ID,
        action: { kind: 'redirect', document_id: DOC_ID },
        dedup_key: 'mention:local-queue-fallback',
        created_at: '2026-12-16T12:00:00.000Z',
      },
    })
    vi.spyOn(workspace, 'markMyNotificationRead').mockImplementationOnce(
      async (id) => {
        queueNotificationRead(id)
        const item = notificationsState.serverItems.find(
          (entry) => entry.id === id,
        )
        return item ? { ...item, read_at: '2026-12-16T12:01:00.000Z' } : null
      },
    )
    const pushReadSpy = vi
      .spyOn(pushNotifications, 'markPushNotificationReadOnServer')
      .mockResolvedValueOnce(true)

    await markNotificationRead(notificationsState.serverItems[0])
    expect(pushReadSpy).toHaveBeenCalledWith(
      fallbackId,
      'mention:local-queue-fallback',
      expect.objectContaining({
        kind: 'mention',
        title: 'Local queue fallback test',
        documentId: DOC_ID,
      }),
    )
    expect(readQueuedNotificationReads()).toEqual([])
    expect(notificationsState.cursorSyncPending).toBe(false)
    await clearPushMetaDb()
  })

  it('navigates immediately on mobile notification click without blocking on network read ack', async () => {
    await clearPushMetaDb()
    connectionState.networkOnline = true
    const taskId = newSectionId()
    const targetUrl = `/#/p/${DOC_ID}/b/${taskId}`
    const deferred: { resolve: ((ok: boolean) => void) | null } = {
      resolve: null,
    }
    vi.spyOn(
      pushNotifications,
      'markPushNotificationReadOnServer',
    ).mockImplementation(
      () =>
        new Promise((resolve) => {
          deferred.resolve = resolve
        }),
    )
    const openSpy = vi.spyOn(routing, 'openRouteHash').mockResolvedValue(true)

    notificationsState.popoverOpen = true
    const pending = openMobileNotificationTarget(
      targetUrl,
      null,
      'recurring:tag-1',
    )

    expect(notificationsState.popoverOpen).toBe(false)
    expect(openSpy).toHaveBeenCalledWith(targetUrl)

    deferred.resolve?.(true)
    await pending
    await clearPushMetaDb()
  })

  it('propagates newly added offline after_completion and default-pool tasks without wiping during page loads', async () => {
    await clearPushMetaDb()
    connectionState.networkOnline = false
    const nowMs = Date.parse('2026-12-18T08:30:00.000Z')
    const sectionId = newSectionId()
    const afterCompletionTaskId = newSectionId()
    const rotatingAllWritersTaskId = newSectionId()
    const snapshot: Snapshot = {
      shape: null,
      properties: { title: 'Chores' },
      sections: {},
      blocks: [{ id: sectionId, type: 'recurring' }],
      inside: {
        [sectionId]: [
          {
            id: afterCompletionTaskId,
            type: 'recurring_task',
            parent: sectionId,
            title: 'Take vitamins',
            schedule: { every_minutes: 1440 },
            scheduleMode: 'after_completion',
            rotationMode: 'rotate',
            assignees: [ALICE_ID],
            rotateAfter: 1,
            createdAt: '2026-12-17T08:30:00.000Z',
          },
          {
            id: rotatingAllWritersTaskId,
            type: 'recurring_task',
            parent: sectionId,
            title: 'Check mail',
            schedule: { every_minutes: 60 },
            scheduleMode: 'fixed',
            rotationMode: 'rotate',
            assignees: [],
            rotateAfter: 1,
            createdAt: '2026-12-18T08:00:00.000Z',
          },
        ],
      },
    }

    const collected = collectScheduledRecurringTasksFromSnapshot(
      DOC_ID,
      snapshot,
      ALICE_ID,
      nowMs,
    )
    expect(collected.map((item) => item.taskId)).toEqual([
      afterCompletionTaskId,
      rotatingAllWritersTaskId,
    ])
    expect(collected[0]?.status).toBe('due')
    expect(collected[0]?.dueAtMs).toBe(Date.parse('2026-12-18T08:30:00.000Z'))
    expect(collected[1]?.assigneeName).toBe('alice')

    const dueNotifs = collectDueRecurringNotificationsFromSnapshot(
      DOC_ID,
      snapshot,
      ALICE_ID,
      nowMs,
    )
    expect(dueNotifs.map((item) => item.action.block_id)).toEqual([
      afterCompletionTaskId,
    ])

    routing.routingState.selectedId = DOC_ID
    pageDocumentState.snapshot = snapshot
    watchOpenPageRecurringNotifications()
    await vi.waitFor(() => {
      expect(notificationsState.scheduleLoaded).toBe(true)
      expect(notificationsState.scheduleUpdatedAtMs).toBeGreaterThan(0)
      expect(notificationsState.scheduledTasks.map((item) => item.taskId)).toEqual(
        expect.arrayContaining([afterCompletionTaskId, rotatingAllWritersTaskId]),
      )
    })

    pageDocumentState.snapshot = {
      shape: null,
      properties: {},
      sections: {},
      blocks: null,
    }
    watchOpenPageRecurringNotifications()
    expect(notificationsState.scheduledTasks).toHaveLength(2)

    routing.routingState.selectedId = null
    await clearPushMetaDb()
  })

  it('propagates offline task removals, recurring block removals, and trashed pages without resurrecting cached items', async () => {
    await clearPushMetaDb()
    connectionState.networkOnline = false
    const otherDocId = documentId('0190a000-0000-7000-8000-000000000021')
    const sectionId = newSectionId()
    const taskOneId = newSectionId()
    const taskTwoId = newSectionId()
    const otherTaskId = newSectionId()

    await writeRecurringSchedule({
      userId: ALICE_ID,
      updatedAt: 1_700_000_000_000,
      items: [
        {
          docId: DOC_ID,
          taskId: taskOneId,
          title: 'Task due: Wipe counters',
          dueAtMs: 1_700_000_000_000,
          occurrenceKey: 'count:1@1700000000000',
          dedupKey: `recurring:${DOC_ID}:Task due: Wipe counters:count:1@1700000000000`,
          url: `/#/p/${DOC_ID}/b/${taskOneId}`,
          status: 'due',
        },
        {
          docId: otherDocId,
          taskId: otherTaskId,
          title: 'Task due: Pay rent',
          dueAtMs: 1_700_000_100_000,
          occurrenceKey: 'count:1@1700000100000',
          dedupKey: `recurring:${otherDocId}:Task due: Pay rent:count:1@1700000100000`,
          url: `/#/p/${otherDocId}/b/${otherTaskId}`,
          status: 'upcoming',
        },
      ],
    })

    routing.routingState.selectedId = DOC_ID
    pageDocumentState.snapshot = {
      shape: null,
      properties: { title: 'Chores' },
      sections: {},
      blocks: [{ id: sectionId, type: 'recurring' }],
      inside: {
        [sectionId]: [
          {
            id: taskOneId,
            type: 'recurring_task',
            parent: sectionId,
            title: 'Wipe counters',
            schedule: { every_minutes: 60 },
            scheduleMode: 'after_completion',
            rotationMode: 'rotate',
            assignees: [ALICE_ID],
            rotateAfter: 1,
            createdAt: '2026-12-18T08:00:00.000Z',
          },
          {
            id: taskTwoId,
            type: 'recurring_task',
            parent: sectionId,
            title: 'Take out recycling',
            schedule: { every_minutes: 60 },
            scheduleMode: 'after_completion',
            rotationMode: 'rotate',
            assignees: [ALICE_ID],
            rotateAfter: 1,
            createdAt: '2026-12-18T08:01:00.000Z',
          },
        ],
      },
    }
    watchOpenPageRecurringNotifications()
    await vi.waitFor(() => {
      expect(notificationsState.scheduledTasks.map((item) => item.taskId)).toEqual(
        [otherTaskId, taskOneId, taskTwoId],
      )
    })
    const afterAddTs = notificationsState.scheduleUpdatedAtMs

    pageDocumentState.snapshot = {
      shape: null,
      properties: { title: 'Chores' },
      sections: {},
      blocks: [{ id: sectionId, type: 'recurring' }],
      inside: {
        [sectionId]: [
          {
            id: taskTwoId,
            type: 'recurring_task',
            parent: sectionId,
            title: 'Take out recycling',
            schedule: { every_minutes: 60 },
            scheduleMode: 'after_completion',
            rotationMode: 'rotate',
            assignees: [ALICE_ID],
            rotateAfter: 1,
            createdAt: '2026-12-18T08:01:00.000Z',
          },
        ],
      },
    }
    watchOpenPageRecurringNotifications()
    expect(notificationsState.scheduledTasks.map((item) => item.taskId)).toEqual(
      [otherTaskId, taskTwoId],
    )
    expect(notificationsState.scheduleUpdatedAtMs).toBeGreaterThan(afterAddTs)
    const afterRemoveOneTs = notificationsState.scheduleUpdatedAtMs

    pageDocumentState.snapshot = {
      shape: null,
      properties: { title: 'Chores' },
      sections: {},
      blocks: [],
      inside: {},
    }
    watchOpenPageRecurringNotifications()
    expect(notificationsState.scheduledTasks.map((item) => item.taskId)).toEqual(
      [otherTaskId],
    )
    expect(notificationsState.scheduleUpdatedAtMs).toBeGreaterThan(
      afterRemoveOneTs,
    )

    startOfflineNotificationScanner()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(notificationsState.scheduledTasks.map((item) => item.taskId)).toEqual(
      [otherTaskId],
    )
    stopOfflineNotificationScanner()

    clearNotificationsState()
    await writeRecurringSchedule({
      userId: ALICE_ID,
      updatedAt: 1_700_000_000_000,
      items: [
        {
          docId: otherDocId,
          taskId: otherTaskId,
          title: 'Task due: Pay rent',
          dueAtMs: 1_700_000_100_000,
          occurrenceKey: 'count:1@1700000100000',
          dedupKey: `recurring:${otherDocId}:Task due: Pay rent:count:1@1700000100000`,
          url: `/#/p/${otherDocId}/b/${otherTaskId}`,
          status: 'upcoming',
        },
      ],
    })
    startOfflineNotificationScanner()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(notificationsState.scheduledTasks.map((item) => item.taskId)).toEqual(
      [otherTaskId],
    )

    documentsState.documentDeletedAt = {
      ...documentsState.documentDeletedAt,
      [otherDocId]: '2026-12-18T08:30:00.000Z',
    }
    removeRecurringScheduleForDocuments([otherDocId])
    expect(notificationsState.scheduledTasks).toEqual([])
    await new Promise((resolve) => setTimeout(resolve, 20))
    const storedAfterTrash = await readRecurringSchedule()
    expect(storedAfterTrash?.items).toEqual([])

    stopOfflineNotificationScanner()
    documentsState.documentDeletedAt = {}
    routing.routingState.selectedId = null
    await clearPushMetaDb()
  })

  it('drops offline automation notifications and live events for soft-deleted documents and prunes trashed targets', () => {
    const liveDocId = documentId('0190a000-0000-7000-8000-000000000031')
    const trashedDocId = documentId('0190a000-0000-7000-8000-000000000032')
    documentsState.documentDeletedAt = {
      [trashedDocId]: '2026-12-21T10:00:00.000Z',
    }

    recordOfflineAutomationNotifications(trashedDocId, 'Trashed Rule', [
      { title: 'Should not fire', body: 'Nope', recipients: [ALICE_ID] },
    ])
    expect(notificationsState.offlineItems).toEqual([])

    recordOfflineAutomationNotifications(liveDocId, 'Live Rule', [
      {
        title: 'Cross doc alert',
        body: 'Target is trashed',
        recipients: [ALICE_ID],
        document_id: trashedDocId,
        block_id: 'block-secret',
        property: 'secret_prop',
        action_label: 'Open Secret',
      },
    ])
    expect(notificationsState.offlineItems).toHaveLength(1)
    expect(notificationsState.offlineItems[0]?.document_id).toBe(liveDocId)
    expect(notificationsState.offlineItems[0]?.action).toEqual({
      kind: 'redirect',
      document_id: liveDocId,
    })

    handleLiveNotificationEvent({
      notification: {
        id: '0190a000-0000-7000-8000-000000000099',
        kind: 'mention',
        title: 'Trashed mention',
        body: 'Should be ignored',
        actor_id: BOB_ID,
        document_id: trashedDocId,
        action: { kind: 'redirect', document_id: trashedDocId },
        dedup_key: null,
        created_at: '2026-12-21T10:01:00.000Z',
      },
    })
    expect(notificationsState.serverItems).toEqual([])

    handleLiveNotificationEvent({
      notification: {
        id: '0190a000-0000-7000-8000-00000000009a',
        kind: 'mention',
        title: 'Live mention',
        body: 'Will be pruned on trash',
        actor_id: BOB_ID,
        document_id: liveDocId,
        action: { kind: 'redirect', document_id: liveDocId },
        dedup_key: null,
        created_at: '2026-12-21T10:02:00.000Z',
      },
    })
    expect(notificationsState.serverItems).toHaveLength(1)

    documentsState.documentDeletedAt = {
      ...documentsState.documentDeletedAt,
      [liveDocId]: '2026-12-21T10:03:00.000Z',
    }
    removeRecurringScheduleForDocuments([liveDocId])
    expect(notificationsState.serverItems).toEqual([])
    expect(notificationsState.offlineItems).toEqual([])

    documentsState.documentDeletedAt = {}
  })

  it('filters local recurring schedules and offline notifications by targeted groups', () => {
    const recurringSectionId = newSectionId()
    const adminTaskId = newSectionId()
    const memberTaskId = newSectionId()
    const nowMs = Date.parse('2026-12-15T09:05:00.000Z')

    membersState.userDirectory = [
      { id: ALICE_ID, username: 'alice', groups: ['admin', 'member'] },
      { id: BOB_ID, username: 'bob', groups: ['member'] },
    ]
    const snapshot: Snapshot = {
      shape: null,
      sections: {},
      properties: { title: 'Ops' },
      blocks: [{ id: recurringSectionId, type: 'recurring' }],
      inside: {
        [recurringSectionId]: [
          {
            id: adminTaskId,
            type: 'recurring_task',
            parent: recurringSectionId,
            title: 'Admin review',
            schedule: { every_minutes: 60 },
            scheduleMode: 'fixed',
            rotationMode: 'unassigned',
            assignees: [],
            assigneeGroups: ['admin'],
            createdAt: '2026-12-15T07:00:00.000Z',
          },
          {
            id: memberTaskId,
            type: 'recurring_task',
            parent: recurringSectionId,
            title: 'Member rotation',
            schedule: { every_minutes: 60 },
            scheduleMode: 'fixed',
            rotationMode: 'rotate',
            poolMode: 'include',
            assignees: [],
            assigneeGroups: ['member'],
            createdAt: '2026-12-15T07:00:00.000Z',
          },
        ],
      },
    }

    const aliceScheduled = collectScheduledRecurringTasksFromSnapshot(
      DOC_ID,
      snapshot,
      ALICE_ID,
      nowMs,
    )
    expect(aliceScheduled.map((t) => t.taskId)).toEqual([
      adminTaskId,
      memberTaskId,
    ])
    const bobScheduled = collectScheduledRecurringTasksFromSnapshot(
      DOC_ID,
      snapshot,
      BOB_ID,
      nowMs,
    )
    expect(bobScheduled).toEqual([])

    const aliceDue = collectDueRecurringNotificationsFromSnapshot(
      DOC_ID,
      snapshot,
      ALICE_ID,
      nowMs,
    )
    expect(aliceDue).toHaveLength(2)
    const bobDue = collectDueRecurringNotificationsFromSnapshot(
      DOC_ID,
      snapshot,
      BOB_ID,
      nowMs,
    )
    expect(bobDue).toEqual([])

    membersState.userDirectory = []
  })

  it('marks locally dismissed OS notifications read and flushes queued task completions', async () => {
    await clearPushMetaDb()
    const tag = `recurring:${DOC_ID}:task-dismiss-1:count:1@1000`
    handleLiveNotificationEvent({
      notification: {
        id: '0190a000-0000-7000-8000-0000000000b1',
        kind: 'recurring_task_due',
        title: 'Task Reminder',
        body: 'Water plants task is due',
        actor_id: null,
        document_id: DOC_ID,
        action: {
          kind: 'redirect',
          document_id: DOC_ID,
          block_id: 'task-dismiss-1',
        },
        dedup_key: tag,
        created_at: '2026-12-24T09:00:00.000Z',
      },
    })
    expect(notificationsState.unreadCount).toBe(1)

    markLocalNotificationDismissed(null, tag)
    expect(notificationsState.unreadCount).toBe(0)
    expect(notificationsState.serverItems[0]?.read_at).toBeTruthy()

    const queuedTag = `recurring:${DOC_ID}:task-complete-1:count:1@2000`
    handleLiveNotificationEvent({
      notification: {
        id: '0190a000-0000-7000-8000-0000000000b2',
        kind: 'recurring_task_due',
        title: 'Task Reminder',
        body: 'Feed cat task is due',
        actor_id: null,
        document_id: DOC_ID,
        action: {
          kind: 'redirect',
          document_id: DOC_ID,
          block_id: 'task-complete-1',
        },
        dedup_key: queuedTag,
        created_at: '2026-12-24T09:05:00.000Z',
      },
    })
    expect(notificationsState.unreadCount).toBe(1)

    await writePendingTaskCompletions([
      {
        documentId: DOC_ID,
        taskId: 'task-complete-1',
        occurrenceKey: 'count:1@2000',
        dedupKey: queuedTag,
        completedAtMs: 1_798_000_000_000,
      },
    ])
    const completeSpy = vi
      .spyOn(pushNotifications, 'completeRecurringTaskOnServer')
      .mockResolvedValue('synced')
    await flushPendingMobileTaskCompletions()
    expect(completeSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        documentId: DOC_ID,
        taskId: 'task-complete-1',
        occurrenceKey: 'count:1@2000',
      }),
    )
    expect(await readPendingTaskCompletions()).toEqual([])
    expect(notificationsState.unreadCount).toBe(0)
    completeSpy.mockRestore()
    await clearPushMetaDb()
  })

  it('omits nextAssigneeName when the current assignee keeps the next turn', () => {
    const recurringSectionId = newSectionId()
    const multiTurnTaskId = newSectionId()
    const nowMs = Date.parse('2026-12-16T10:00:00.000Z')
    membersState.userDirectory = [
      { id: ALICE_ID, username: 'alice', groups: ['member'] },
      { id: BOB_ID, username: 'bob', groups: ['member'] },
    ]
    const firstTurnSnapshot: Snapshot = {
      shape: null,
      properties: { title: 'Home' },
      sections: {},
      blocks: [
        {
          id: recurringSectionId,
          type: 'recurring',
          recurring: { title: 'Chores' },
        },
      ],
      inside: {
        [recurringSectionId]: [
          {
            id: multiTurnTaskId,
            type: 'recurring_task',
            parent: recurringSectionId,
            title: 'Clean kitchen',
            schedule: { every_minutes: 1440 },
            scheduleMode: 'after_completion',
            rotationMode: 'rotate',
            assignees: [ALICE_ID, BOB_ID],
            rotateAfter: 2,
            createdAt: '2026-12-15T08:00:00.000Z',
          },
        ],
      },
    }

    const firstTurn = collectScheduledRecurringTasksFromSnapshot(
      DOC_ID,
      firstTurnSnapshot,
      ALICE_ID,
      nowMs,
    )
    expect(firstTurn).toHaveLength(1)
    expect(firstTurn[0]?.assigneeName).toBe('alice')
    expect(firstTurn[0]?.nextAssigneeName).toBeUndefined()
    expect(firstTurn[0]?.rotatesToOther).toBe(false)
    expect(firstTurn[0]?.assigneePoolCount).toBe(2)

    const secondTurnSnapshot: Snapshot = {
      ...firstTurnSnapshot,
      inside: {
        ...firstTurnSnapshot.inside,
        [multiTurnTaskId]: [
          {
            id: newSectionId(),
            type: 'recurring_completion',
            parent: multiTurnTaskId,
            count: 1,
            completedBy: ALICE_ID,
            completedAt: '2026-12-15T09:00:00.000Z',
          },
        ],
      },
    }
    const secondTurn = collectScheduledRecurringTasksFromSnapshot(
      DOC_ID,
      secondTurnSnapshot,
      ALICE_ID,
      nowMs,
    )
    expect(secondTurn).toHaveLength(1)
    expect(secondTurn[0]?.assigneeName).toBe('alice')
    expect(secondTurn[0]?.nextAssigneeName).toBe('bob')
    expect(secondTurn[0]?.rotatesToOther).toBe(true)

    handleLiveRecurringTasksEvent({
      checked_at_ms: nowMs,
      tasks: [
        {
          document_id: DOC_ID,
          document_title: 'Home',
          task_id: multiTurnTaskId,
          title: 'Clean kitchen',
          status: 'overdue',
          due: true,
          due_at_ms: nowMs - 60_000,
          occurrence_key: `count:1@${nowMs - 60_000}`,
          dedup_key: `recurring:${DOC_ID}:${multiTurnTaskId}:count:1@${nowMs - 60_000}`,
          completed_count: 0,
          last_completion_id: null,
          schedule_summary: 'Every day',
          schedule_mode: 'after_completion',
          rotation_mode: 'rotate',
          assignee_name: 'alice',
          next_assignee_name: 'alice',
          rotates_to_other: false,
          assignee_pool: ['alice', 'bob'],
          assignee_pool_count: 2,
          notification_title: 'Task Reminder',
          notification_body: 'Clean kitchen task is due',
          url: `/#/p/${DOC_ID}/b/${multiTurnTaskId}`,
        },
      ],
    })
    expect(notificationsState.scheduledTasks).toHaveLength(1)
    expect(notificationsState.scheduledTasks[0]?.assigneeName).toBe('alice')
    expect(notificationsState.scheduledTasks[0]?.nextAssigneeName).toBeUndefined()

    membersState.userDirectory = []
  })
})
