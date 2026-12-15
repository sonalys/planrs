import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { authState } from '@/lib/app/core/auth.svelte'
import { workspace } from '@/lib/app/core/connection.svelte'
import * as routing from '@/lib/app/core/routing.svelte'
import { documentId, newSectionId, userId } from '@/lib/models/ids'
import type { Snapshot } from '@/lib/models/types'
import {
  clearNotificationsState,
  collectDueRecurringNotificationsFromSnapshot,
  handleLiveNotificationEvent,
  isUnreadNotification,
  markAllNotificationsRead,
  notificationsState,
  performNotificationAction,
  recordOfflineAutomationNotifications,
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
      title: 'Task due: Water plants',
      document_id: DOC_ID,
      action: {
        kind: 'redirect',
        document_id: DOC_ID,
        block_id: dueTaskId,
      },
      dedup_key: `recurring:${DOC_ID}:Task due: Water plants:count:1@${dueAtMs}`,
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
})
