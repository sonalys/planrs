import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { authState } from '@/lib/app/core/auth.svelte'
import { userId } from '@/lib/models/ids'
import * as androidBridge from '@/lib/utils/androidBridge'
import {
  flushAndroidWidgetSync,
  stopAndroidWidgetSync,
  syncAndroidWidgets,
} from './androidWidgets'
import { clearNotificationsState, notificationsState } from './notifications.svelte'

const ALICE_ID = userId('0190a000-0000-7000-8000-000000000010')

describe('syncAndroidWidgets', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    stopAndroidWidgetSync()
    clearNotificationsState()
    authState.session = null
    authState.booting = false
    authState.bootError = ''
  })

  afterEach(() => {
    stopAndroidWidgetSync()
    clearNotificationsState()
    authState.session = null
    authState.booting = false
    authState.bootError = ''
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('does not clear the widget snapshot while auth is booting or errored offline', () => {
    vi.spyOn(androidBridge, 'isAndroidNative').mockReturnValue(true)
    const updateSpy = vi
      .spyOn(androidBridge, 'updateAndroidWidgetSnapshot')
      .mockResolvedValue()

    authState.booting = true
    syncAndroidWidgets()
    vi.runAllTimers()
    expect(updateSpy).not.toHaveBeenCalled()

    authState.booting = false
    authState.bootError = 'offline'
    syncAndroidWidgets()
    vi.runAllTimers()
    expect(updateSpy).not.toHaveBeenCalled()

    authState.bootError = ''
    syncAndroidWidgets()
    vi.runAllTimers()
    expect(updateSpy).toHaveBeenCalledWith(null)
  })

  it('preserves existing due tasks until the recurring schedule finishes loading', () => {
    vi.spyOn(androidBridge, 'isAndroidNative').mockReturnValue(true)
    const updateSpy = vi
      .spyOn(androidBridge, 'updateAndroidWidgetSnapshot')
      .mockResolvedValue()

    authState.session = { user_id: ALICE_ID, username: 'alice' }
    notificationsState.scheduleLoaded = false
    syncAndroidWidgets()
    vi.runAllTimers()
    expect(updateSpy).toHaveBeenCalledTimes(1)
    expect(updateSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({ dueTasks: [] }),
      { preserveDueTasks: true },
    )

    notificationsState.scheduleLoaded = true
    notificationsState.scheduledTasks = [
      {
        docId: '0190a000-0000-7000-8000-000000000020',
        taskId: '0190a000-0000-7000-8000-000000000021',
        title: 'Water plants',
        dueAtMs: 1_700_000_000_000,
        occurrenceKey: '0190a000-0000-7000-8000-000000000021:1',
        dedupKey: 'recurring:0190a000-0000-7000-8000-000000000021:1',
        url: '/#/page/0190a000-0000-7000-8000-000000000020?focus=0190a000-0000-7000-8000-000000000021',
        status: 'done',
        completedCount: 1,
        lastCompletionId: 'cmp-1',
        scheduleSummary: 'Every hour',
        scheduleMode: 'fixed',
        rotationMode: 'rotate',
        assigneeName: 'alice',
        nextAssigneeName: 'bob',
        rotatesToOther: true,
        assigneePool: ['alice', 'bob'],
        assigneePoolCount: 2,
      },
    ]
    syncAndroidWidgets()
    vi.runAllTimers()
    expect(updateSpy).toHaveBeenCalledTimes(2)
    expect(updateSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        dueTasks: [
          expect.objectContaining({
            title: 'Water plants',
            status: 'done',
            completedCount: 1,
            lastCompletionId: 'cmp-1',
            scheduleSummary: 'Every hour',
            scheduleMode: 'fixed',
            rotationMode: 'rotate',
            assigneeName: 'alice',
            nextAssigneeName: 'bob',
            rotatesToOther: true,
            assigneePool: ['alice', 'bob'],
            assigneePoolCount: 2,
          }),
        ],
      }),
      { preserveDueTasks: false },
    )
    expect(updateSpy.mock.calls[1]?.[0]?.theme).toEqual(
      expect.objectContaining({
        name: 'Default',
        preference: 'system',
        lockedScheme: null,
        light: expect.objectContaining({
          surface: '#ffffff',
          bad: '#b42318',
        }),
        dark: expect.objectContaining({
          surface: '#252525',
          bad: '#ff9b91',
        }),
      }),
    )
  })

  it('preserves due tasks when only notifications change and forwards freshness timestamps when tasks update', () => {
    vi.spyOn(androidBridge, 'isAndroidNative').mockReturnValue(true)
    const updateSpy = vi
      .spyOn(androidBridge, 'updateAndroidWidgetSnapshot')
      .mockResolvedValue()

    authState.session = { user_id: ALICE_ID, username: 'alice' }
    notificationsState.scheduleLoaded = true
    notificationsState.scheduleUpdatedAtMs = 1_700_000_005_000
    notificationsState.scheduledTasks = [
      {
        docId: '0190a000-0000-7000-8000-000000000020',
        taskId: '0190a000-0000-7000-8000-000000000021',
        title: 'Cleaning',
        dueAtMs: 1_700_000_000_000,
        occurrenceKey: 'count:1@1700000000000',
        dedupKey: 'recurring:0190a000-0000-7000-8000-000000000020:Task due: Cleaning:count:1@1700000000000',
        url: '/#/p/0190a000-0000-7000-8000-000000000020/b/0190a000-0000-7000-8000-000000000021',
        status: 'overdue',
        completedCount: 0,
        syncedAtMs: 1_700_000_005_000,
      },
    ]
    notificationsState.serverItems = [
      {
        id: '0190a000-0000-7000-8000-000000000901',
        kind: 'recurring_task_due',
        source: 'server',
        title: 'Task Reminder',
        body: 'Cleaning task is due',
        actor_id: null,
        document_id: '0190a000-0000-7000-8000-000000000020',
        action: {
          kind: 'redirect',
          document_id: '0190a000-0000-7000-8000-000000000020',
          block_id: '0190a000-0000-7000-8000-000000000021',
        },
        dedup_key: 'recurring:0190a000-0000-7000-8000-000000000020:Task due: Cleaning:count:1@1700000000000',
        created_at: '2026-12-17T10:00:00.000Z',
      },
    ]

    syncAndroidWidgets()
    vi.runAllTimers()
    expect(updateSpy).toHaveBeenCalledTimes(1)
    expect(updateSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        dueTasksUpdatedAtMs: 1_700_000_005_000,
        unreadCount: 1,
        dueTasks: [
          expect.objectContaining({
            title: 'Cleaning',
            status: 'overdue',
            syncedAtMs: 1_700_000_005_000,
          }),
        ],
      }),
      { preserveDueTasks: false },
    )

    notificationsState.serverItems = [
      {
        ...notificationsState.serverItems[0]!,
        read_at: '2026-12-17T10:01:00.000Z',
      },
    ]
    syncAndroidWidgets()
    vi.runAllTimers()
    expect(updateSpy).toHaveBeenCalledTimes(2)
    expect(updateSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        unreadCount: 0,
      }),
      { preserveDueTasks: true },
    )

    notificationsState.scheduleUpdatedAtMs = 1_700_000_065_000
    notificationsState.scheduledTasks = [
      {
        ...notificationsState.scheduledTasks[0]!,
        status: 'done',
        completedCount: 1,
        dueAtMs: 1_700_000_120_000,
        syncedAtMs: 1_700_000_065_000,
      },
    ]
    syncAndroidWidgets()
    notificationsState.serverItems = []
    syncAndroidWidgets()
    vi.runAllTimers()
    expect(updateSpy).toHaveBeenCalledTimes(3)
    expect(updateSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        dueTasksUpdatedAtMs: 1_700_000_065_000,
        dueTasks: [
          expect.objectContaining({
            title: 'Cleaning',
            status: 'done',
            completedCount: 1,
            syncedAtMs: 1_700_000_065_000,
          }),
        ],
      }),
      { preserveDueTasks: false },
    )
  })

  it('flushes pending debounced widget snapshots immediately when backgrounded', () => {
    vi.spyOn(androidBridge, 'isAndroidNative').mockReturnValue(true)
    const updateSpy = vi
      .spyOn(androidBridge, 'updateAndroidWidgetSnapshot')
      .mockResolvedValue()

    authState.session = { user_id: ALICE_ID, username: 'alice' }
    notificationsState.scheduleLoaded = true
    notificationsState.scheduleUpdatedAtMs = 1_700_000_090_000
    notificationsState.scheduledTasks = [
      {
        docId: '0190a000-0000-7000-8000-000000000020',
        taskId: '0190a000-0000-7000-8000-000000000099',
        title: 'Offline task',
        dueAtMs: 1_700_000_090_000,
        occurrenceKey: 'count:1@1700000090000',
        dedupKey: 'recurring:0190a000-0000-7000-8000-000000000020:Task due: Offline task:count:1@1700000090000',
        url: '/#/p/0190a000-0000-7000-8000-000000000020/b/0190a000-0000-7000-8000-000000000099',
        status: 'due',
        completedCount: 0,
        syncedAtMs: 1_700_000_090_000,
      },
    ]

    syncAndroidWidgets()
    expect(updateSpy).not.toHaveBeenCalled()

    flushAndroidWidgetSync()
    expect(updateSpy).toHaveBeenCalledTimes(1)
    expect(updateSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        dueTasksUpdatedAtMs: 1_700_000_090_000,
        dueTasks: [expect.objectContaining({ title: 'Offline task' })],
      }),
      { preserveDueTasks: false },
    )

    vi.runAllTimers()
    expect(updateSpy).toHaveBeenCalledTimes(1)

    notificationsState.scheduleUpdatedAtMs = 1_700_000_095_000
    notificationsState.scheduledTasks = []
    syncAndroidWidgets()
    flushAndroidWidgetSync()
    expect(updateSpy).toHaveBeenCalledTimes(2)
    expect(updateSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        dueTasksUpdatedAtMs: 1_700_000_095_000,
        dueTasks: [],
      }),
      { preserveDueTasks: false },
    )
  })

  it('omits nextAssigneeName from widget snapshots when the current assignee keeps the next turn', () => {
    vi.spyOn(androidBridge, 'isAndroidNative').mockReturnValue(true)
    const updateSpy = vi
      .spyOn(androidBridge, 'updateAndroidWidgetSnapshot')
      .mockResolvedValue()

    authState.session = { user_id: ALICE_ID, username: 'alice' }
    notificationsState.scheduleLoaded = true
    notificationsState.scheduleUpdatedAtMs = 1_700_000_100_000
    notificationsState.scheduledTasks = [
      {
        docId: '0190a000-0000-7000-8000-000000000020',
        taskId: '0190a000-0000-7000-8000-000000000101',
        title: 'Clean kitchen',
        dueAtMs: 1_700_000_090_000,
        occurrenceKey: 'count:1@1700000090000',
        dedupKey: 'recurring:0190a000-0000-7000-8000-000000000020:0190a000-0000-7000-8000-000000000101:count:1@1700000090000',
        url: '/#/p/0190a000-0000-7000-8000-000000000020/b/0190a000-0000-7000-8000-000000000101',
        status: 'overdue',
        completedCount: 0,
        rotationMode: 'rotate',
        assigneeName: 'alice',
        nextAssigneeName: 'alice',
        rotatesToOther: false,
        assigneePool: ['alice', 'bob'],
        assigneePoolCount: 2,
      },
    ]

    syncAndroidWidgets()
    vi.runAllTimers()
    expect(updateSpy).toHaveBeenCalledTimes(1)
    const sentTask = updateSpy.mock.calls[0]?.[0]?.dueTasks[0]
    expect(sentTask?.assigneeName).toBe('alice')
    expect(sentTask?.nextAssigneeName).toBeUndefined()
    expect(sentTask?.rotatesToOther).toBeUndefined()
  })
})
