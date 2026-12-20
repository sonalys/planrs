import { render, screen, within } from '@testing-library/svelte'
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

  it('shows Notifications push controls for enabling, testing, and disabling alerts', async () => {
    const onEnable = vi.fn()
    const onDisable = vi.fn()
    const onSendTest = vi.fn()

    const { rerender } = render(
      NotificationsView,
      props({
        pushNotifications: {
          supported: true,
          iosRequiresInstall: false,
          serverEnabled: true,
          permission: 'default',
          subscribed: false,
          busy: false,
          testBusy: false,
          notice: '',
          error: '',
          onEnable,
          onDisable,
          onSendTest,
        },
      }),
    )

    expect(screen.queryByText(/Mobile notifications/i)).toBeNull()
    expect(
      screen.getByRole('heading', { level: 2, name: 'Push notifications' }),
    ).toBeVisible()
    expect(
      screen.getAllByRole('heading', { name: 'Notifications' }),
    ).toHaveLength(1)
    await userEvent.click(screen.getByRole('button', { name: 'Enable' }))
    expect(onEnable).toHaveBeenCalledTimes(1)

    await rerender(
      props({
        pushNotifications: {
          supported: true,
          iosRequiresInstall: false,
          serverEnabled: true,
          permission: 'granted',
          subscribed: true,
          busy: false,
          testBusy: false,
          notice: 'Test notification sent.',
          error: '',
          onEnable,
          onDisable,
          onSendTest,
        },
      }),
    )

    expect(screen.getByRole('status')).toHaveTextContent(
      'Test notification sent.',
    )
    await userEvent.click(screen.getByRole('button', { name: 'Send test' }))
    expect(onSendTest).toHaveBeenCalledTimes(1)
    await userEvent.click(screen.getByRole('button', { name: 'Disable' }))
    expect(onDisable).toHaveBeenCalledTimes(1)
  })

  it('shows a Retry button on feed errors and announces mark-all-read only after completion', async () => {
    const onRefresh = vi.fn()
    let resolveMark!: () => void
    const onMarkAllRead = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveMark = resolve
        }),
    )

    const { container, rerender } = render(
      NotificationsView,
      props({
        error: 'Failed to load notifications.',
        unreadCount: 2,
        onRefresh,
        onMarkAllRead,
      }),
    )

    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent('Failed to load notifications.')
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(onRefresh).toHaveBeenCalledTimes(1)

    const liveRegion = container.querySelector('[aria-live="polite"]')
    const markAllBtn = screen.getByRole('button', { name: 'Mark all as read' })
    await userEvent.click(markAllBtn)
    expect(onMarkAllRead).toHaveBeenCalledTimes(1)
    expect(markAllBtn).toBeDisabled()
    await userEvent.click(markAllBtn)
    expect(onMarkAllRead).toHaveBeenCalledTimes(1)
    expect(liveRegion?.textContent).not.toContain(
      'Marked all notifications as read.',
    )
    resolveMark()
    await vi.waitFor(() => {
      expect(liveRegion?.textContent).toContain('Marked all notifications as read.')
    })
    expect(markAllBtn).not.toBeDisabled()

    const failingMark = vi.fn(async () => {
      throw new Error('network down')
    })
    await rerender(props({ unreadCount: 2, onMarkAllRead: failingMark }))
    await userEvent.click(screen.getByRole('button', { name: 'Mark all as read' }))
    await vi.waitFor(() => {
      expect(liveRegion?.textContent).toContain(
        'Could not mark notifications as read.',
      )
    })
  })

  it('avoids All vs Unread count contradiction when paginated', () => {
    const items = [
      makeNotification({ id: 'n1', title: 'First unread' }),
      makeNotification({ id: 'n2', title: 'Second unread' }),
    ]
    render(
      NotificationsView,
      props({
        items,
        unreadCount: 50,
        hasMore: true,
        isUnread: () => true,
      }),
    )

    const filterGroup = screen.getByRole('group', {
      name: 'Filter notifications',
    })
    const allChip = within(filterGroup).getByRole('button', { name: /^All/ })
    const unreadChip = within(filterGroup).getByRole('button', {
      name: /^Unread/,
    })
    expect(allChip).toHaveTextContent('All 50+')
    expect(unreadChip).toHaveTextContent('Unread 50')
    expect(screen.getByText('2 loaded · 50 unread')).toBeTruthy()
  })
})
