import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { authState } from '@/lib/app/core/auth.svelte'
import { userId } from '@/lib/models/ids'
import * as androidBridge from '@/lib/utils/androidBridge'
import { stopAndroidWidgetSync, syncAndroidWidgets } from './androidWidgets'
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
})
