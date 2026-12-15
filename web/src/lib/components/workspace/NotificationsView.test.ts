import { render, screen } from '@testing-library/svelte'
import userEvent from '@testing-library/user-event'
import type { ComponentProps } from 'svelte'
import { describe, expect, it, vi } from 'vitest'
import type { UserNotification } from '@/lib/models/workspace/notifications'
import NotificationsView from './NotificationsView.svelte'

function makeNotification(
  overrides: Partial<UserNotification> & Pick<UserNotification, 'id'>,
): UserNotification {
  return {
    kind: 'mention',
    source: 'server',
    title: 'Alice mentioned you',
    body: 'See roadmap',
    actor_id: null,
    document_id: '0190a000-0000-7000-8000-000000000020',
    action: {
      kind: 'redirect',
      document_id: '0190a000-0000-7000-8000-000000000020',
    },
    dedup_key: null,
    created_at: '2026-12-15T12:00:00.000Z',
    ...overrides,
  }
}

function props(
  overrides: Partial<ComponentProps<typeof NotificationsView>> = {},
): ComponentProps<typeof NotificationsView> {
  return {
    items: [],
    unreadCount: 0,
    loading: false,
    loadingMore: false,
    hasMore: false,
    error: '',
    cursorSyncPending: false,
    isUnread: () => false,
    onSelect: vi.fn(),
    onMarkAllRead: vi.fn(),
    onRefresh: vi.fn(),
    onLoadMore: vi.fn(),
    ...overrides,
  }
}

describe('NotificationsView', () => {
  it('filters notifications by unread and kind and supports actions and pagination', async () => {
    const mention = makeNotification({
      id: 'n1',
      kind: 'mention',
      title: 'Alice mentioned you',
    })
    const task = makeNotification({
      id: 'n2',
      kind: 'recurring_task_due',
      source: 'offline',
      title: 'Task due: Standup',
    })
    const onSelect = vi.fn()
    const onMarkAllRead = vi.fn()
    const onRefresh = vi.fn()
    const onLoadMore = vi.fn()

    render(
      NotificationsView,
      props({
        items: [mention, task],
        unreadCount: 1,
        hasMore: true,
        cursorSyncPending: true,
        isUnread: (n) => n.id === 'n1',
        onSelect,
        onMarkAllRead,
        onRefresh,
        onLoadMore,
      }),
    )

    expect(screen.getByRole('heading', { name: 'Notifications' })).toBeTruthy()
    expect(screen.getByText('Sync pending')).toBeTruthy()
    expect(screen.queryByText('Offline')).toBeNull()

    await userEvent.click(screen.getByRole('button', { name: /^Tasks/ }))
    expect(screen.queryByRole('button', { name: /Alice mentioned you/ })).toBeNull()
    expect(screen.getByRole('button', { name: /Task due: Standup/ })).toBeTruthy()

    await userEvent.click(screen.getByRole('button', { name: /^Unread/ }))
    expect(screen.getByRole('button', { name: /Alice mentioned you/ })).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Task due: Standup/ })).toBeNull()

    await userEvent.click(screen.getByRole('button', { name: /Alice mentioned you/ }))
    expect(onSelect).toHaveBeenCalledExactlyOnceWith(mention)

    await userEvent.click(screen.getByRole('button', { name: 'Mark all as read' }))
    expect(onMarkAllRead).toHaveBeenCalledTimes(1)

    await userEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    expect(onRefresh).toHaveBeenCalledTimes(1)

    await userEvent.click(
      screen.getByRole('button', { name: 'Load older notifications' }),
    )
    expect(onLoadMore).toHaveBeenCalledTimes(1)
  })
})
