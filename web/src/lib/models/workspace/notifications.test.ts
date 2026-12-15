import { describe, expect, it } from 'vitest'
import {
  cursorThroughAll,
  isNotificationRead,
  mergeNotifications,
  mergeReadCursors,
  parseNotificationAction,
  parseReadCursor,
  parseServerNotification,
  type UserNotification,
} from './notifications'

function notification(
  overrides: Partial<UserNotification> & Pick<UserNotification, 'id' | 'created_at'>,
): UserNotification {
  return {
    kind: 'mention',
    source: 'server',
    title: 'Alice mentioned you',
    body: 'Check this out',
    actor_id: '0190a000-0000-7000-8000-000000000010',
    document_id: '0190a000-0000-7000-8000-000000000020',
    action: {
      kind: 'redirect',
      document_id: '0190a000-0000-7000-8000-000000000020',
    },
    dedup_key: null,
    ...overrides,
  }
}

describe('notifications models', () => {
  it('parses redirect actions from objects and JSON strings', () => {
    expect(
      parseNotificationAction({
        kind: 'redirect',
        document_id: 'doc-1',
        block_id: 'blk-1',
        property: 'owner',
        label: 'Open owner',
      }),
    ).toEqual({
      kind: 'redirect',
      document_id: 'doc-1',
      block_id: 'blk-1',
      property: 'owner',
      label: 'Open owner',
    })

    expect(
      parseNotificationAction(
        JSON.stringify({ kind: 'redirect', document_id: 'doc-2' }),
      ),
    ).toEqual({
      kind: 'redirect',
      document_id: 'doc-2',
    })

    expect(parseNotificationAction({ kind: 'unknown' })).toBeNull()
    expect(parseNotificationAction('{invalid')).toBeNull()
  })

  it('parses server notifications with both snake_case and camelCase fields', () => {
    const parsed = parseServerNotification({
      id: '0190a000-0000-7000-8000-000000000099',
      kind: 'comment_reply',
      title: 'Bob replied',
      body: 'Looks good',
      actorId: '0190a000-0000-7000-8000-000000000011',
      documentId: '0190a000-0000-7000-8000-000000000022',
      actionJson: JSON.stringify({
        kind: 'redirect',
        document_id: '0190a000-0000-7000-8000-000000000022',
        block_id: '0190a000-0000-7000-8000-000000000033',
      }),
      dedupKey: 'reply:33',
      createdAt: '2026-12-15T10:00:00.000Z',
    })
    expect(parsed).toEqual({
      id: '0190a000-0000-7000-8000-000000000099',
      kind: 'comment_reply',
      source: 'server',
      title: 'Bob replied',
      body: 'Looks good',
      actor_id: '0190a000-0000-7000-8000-000000000011',
      document_id: '0190a000-0000-7000-8000-000000000022',
      action: {
        kind: 'redirect',
        document_id: '0190a000-0000-7000-8000-000000000022',
        block_id: '0190a000-0000-7000-8000-000000000033',
      },
      dedup_key: 'reply:33',
      created_at: '2026-12-15T10:00:00.000Z',
    })

    expect(parseReadCursor({ readAt: '2026-12-15T10:00:00.000Z', notificationId: 'n1' })).toEqual({
      read_at: '2026-12-15T10:00:00.000Z',
      notification_id: 'n1',
    })
  })

  it('merges read cursors monotonically and evaluates read state accurately', () => {
    const older = { read_at: '2026-12-15T10:00:00.000Z', notification_id: 'a' }
    const sameTimeHigherId = {
      read_at: '2026-12-15T10:00:00.000Z',
      notification_id: 'b',
    }
    const sameTimeUnbounded = {
      read_at: '2026-12-15T10:00:00.000Z',
      notification_id: null,
    }
    const newer = { read_at: '2026-12-15T10:05:00.000Z', notification_id: 'a' }

    expect(mergeReadCursors(older, sameTimeHigherId)).toEqual(sameTimeHigherId)
    expect(mergeReadCursors(sameTimeHigherId, sameTimeUnbounded)).toEqual(
      sameTimeUnbounded,
    )
    expect(mergeReadCursors(newer, older)).toEqual(newer)

    const n1 = notification({ id: 'a', created_at: '2026-12-15T10:00:00.000Z' })
    const n2 = notification({ id: 'b', created_at: '2026-12-15T10:00:00.000Z' })
    const n3 = notification({ id: 'c', created_at: '2026-12-15T10:01:00.000Z' })

    expect(isNotificationRead(n1, null)).toBe(false)
    expect(isNotificationRead(n1, older)).toBe(true)
    expect(isNotificationRead(n2, older)).toBe(false)
    expect(isNotificationRead(n2, sameTimeUnbounded)).toBe(true)
    expect(isNotificationRead(n3, sameTimeUnbounded)).toBe(false)
    expect(isNotificationRead(n3, null, new Set(['c']))).toBe(true)
    expect(isNotificationRead(n2, null, new Set(['c']))).toBe(false)
    expect(
      isNotificationRead(
        { ...n3, read_at: '2026-12-15T10:02:00.000Z' },
        null,
      ),
    ).toBe(true)

    const allCursor = cursorThroughAll([n1, n3], Date.parse('2026-12-15T09:00:00.000Z'))
    expect(allCursor).toEqual({
      read_at: '2026-12-15T10:01:00.000Z',
      notification_id: null,
    })
    expect(isNotificationRead(n3, allCursor)).toBe(true)
  })

  it('deduplicates offline recurring notifications against server items with the same dedup_key', () => {
    const serverItem = notification({
      id: 'srv-1',
      kind: 'recurring_task_due',
      source: 'server',
      dedup_key: 'recurring:doc1:task1:count:1@1700000000000',
      created_at: '2026-12-15T12:00:00.000Z',
    })
    const duplicateOffline = notification({
      id: 'offline:recurring:1',
      kind: 'recurring_task_due',
      source: 'offline',
      dedup_key: 'recurring:doc1:task1:count:1@1700000000000',
      created_at: '2026-12-15T12:00:00.000Z',
    })
    const uniqueOffline = notification({
      id: 'offline:automation:1',
      kind: 'automation',
      source: 'offline',
      created_at: '2026-12-15T12:05:00.000Z',
    })

    const merged = mergeNotifications([serverItem], [duplicateOffline, uniqueOffline])
    expect(merged.map((item) => item.id)).toEqual(['offline:automation:1', 'srv-1'])
  })
})
