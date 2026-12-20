import { render, screen } from '@testing-library/svelte'
import userEvent from '@testing-library/user-event'
import type { ComponentProps } from 'svelte'
import { describe, expect, it, vi } from 'vitest'
import type { UserNotification } from '@/lib/models/workspace/notifications'
import NotificationBell from './NotificationBell.svelte'

function makeNotification(
  overrides: Partial<UserNotification> & Pick<UserNotification, 'id'>,
): UserNotification {
  return {
    kind: 'mention',
    source: 'server',
    title: 'Alice mentioned you',
    body: 'See section 2',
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
  overrides: Partial<ComponentProps<typeof NotificationBell>> = {},
): ComponentProps<typeof NotificationBell> {
  return {
    items: [],
    unreadCount: 0,
    open: false,
    loading: false,
    error: '',
    isUnread: () => false,
    onToggle: vi.fn(),
    onClose: vi.fn(),
    onSelect: vi.fn(),
    onMarkAllRead: vi.fn(),
    onOpenAll: vi.fn(),
    ...overrides,
  }
}

describe('NotificationBell', () => {
  it('renders a grey bell with no badge when unread count is 0', () => {
    render(NotificationBell, props({ unreadCount: 0 }))

    const trigger = screen.getByRole('button', { name: 'Notifications' })
    expect(trigger.classList.contains('has-unread')).toBe(false)
    expect(trigger.querySelector('.notification-bell-badge')).toBeNull()
  })

  it('renders an accessible red bell button without aria-haspopup and caps the unread badge at 99+', async () => {
    const onToggle = vi.fn()
    render(NotificationBell, props({ unreadCount: 120, onToggle }))

    const trigger = screen.getByRole('button', {
      name: 'Notifications (120 unread)',
    })
    expect(trigger.classList.contains('has-unread')).toBe(true)
    expect(trigger.getAttribute('aria-haspopup')).toBeNull()
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    expect(trigger.textContent).toContain('99+')

    await userEvent.click(trigger)
    expect(onToggle).toHaveBeenCalledTimes(1)
  })

  it('expands into notification cards, triggers item actions, mark all read, and view all', async () => {
    const item = makeNotification({ id: 'n1', kind: 'comment_reply', title: 'Bob replied' })
    const onSelect = vi.fn()
    const onMarkAllRead = vi.fn()
    const onOpenAll = vi.fn()

    render(
      NotificationBell,
      props({
        items: [item],
        unreadCount: 1,
        open: true,
        isUnread: () => true,
        onSelect,
        onMarkAllRead,
        onOpenAll,
      }),
    )

    const panel = screen.getByRole('group', { name: 'Notifications' })
    expect(panel.getAttribute('role')).toBe('group')

    const card = screen.getByRole('button', { name: /Unread: Bob replied/i })
    await userEvent.click(card)
    expect(onSelect).toHaveBeenCalledExactlyOnceWith(item)

    await userEvent.click(screen.getByRole('button', { name: 'Mark all read' }))
    expect(onMarkAllRead).toHaveBeenCalledTimes(1)

    await userEvent.click(
      screen.getByRole('button', { name: 'View all notifications' }),
    )
    expect(onOpenAll).toHaveBeenCalledTimes(1)
  })

  it('renders a call-to-action badge when the notification action specifies a label', async () => {
    const onSelect = vi.fn()
    render(
      NotificationBell,
      props({
        unreadCount: 1,
        open: true,
        isUnread: () => true,
        items: [
          makeNotification({
            id: 'auto-cta-1',
            kind: 'automation',
            source: 'offline',
            title: 'Budget threshold reached',
            body: 'Review Q4 spend',
            action: {
              kind: 'redirect',
              document_id: 'doc-target',
              block_id: 'blk-budget',
              label: 'Review budget',
            },
          }),
        ],
        onSelect,
      }),
    )

    const cta = screen.getByText('Review budget')
    expect(cta).toBeInTheDocument()
    await userEvent.click(cta)
    expect(onSelect).toHaveBeenCalledTimes(1)
    expect(onSelect.mock.calls[0]?.[0]?.action).toEqual({
      kind: 'redirect',
      document_id: 'doc-target',
      block_id: 'blk-budget',
      label: 'Review budget',
    })
  })

  it('filters out read notifications in the popover and renders an individual mark-as-read button for unread items', async () => {
    const unreadItem = makeNotification({ id: 'u1', title: 'New ping' })
    const readItem = makeNotification({ id: 'r1', title: 'Old ping' })
    const onSelect = vi.fn()
    const onMarkRead = vi.fn()

    render(
      NotificationBell,
      props({
        items: [readItem, unreadItem],
        unreadCount: 1,
        open: true,
        isUnread: (item) => item.id === 'u1',
        onSelect,
        onMarkRead,
      }),
    )

    expect(screen.queryByText('Old ping')).toBeNull()
    expect(
      screen.queryByRole('button', { name: 'Mark "Old ping" as read' }),
    ).toBeNull()

    const markBtn = screen.getByRole('button', {
      name: 'Mark "New ping" as read',
    })
    await userEvent.click(markBtn)
    expect(onMarkRead).toHaveBeenCalledExactlyOnceWith(unreadItem)
    expect(onSelect).not.toHaveBeenCalled()
  })

  it('shows unread notifications beyond the first 8 items and shows an unread empty message when all are read', () => {
    const readItems = Array.from({ length: 10 }, (_, idx) =>
      makeNotification({ id: `r-${idx}`, title: `Read ${idx}` }),
    )
    const unreadItems = Array.from({ length: 3 }, (_, idx) =>
      makeNotification({ id: `u-${idx}`, title: `Unread ${idx}` }),
    )

    const { unmount } = render(
      NotificationBell,
      props({
        items: [...readItems, ...unreadItems],
        unreadCount: unreadItems.length,
        open: true,
        isUnread: (item) => item.id.startsWith('u-'),
      }),
    )

    expect(screen.queryByText('Read 0')).toBeNull()
    expect(screen.getByText('Unread 0')).toBeInTheDocument()
    expect(screen.getByText('Unread 1')).toBeInTheDocument()
    expect(screen.getByText('Unread 2')).toBeInTheDocument()
    unmount()

    render(
      NotificationBell,
      props({
        items: readItems,
        unreadCount: 0,
        open: true,
        isUnread: () => false,
      }),
    )

    expect(screen.getByText('No unread notifications.')).toBeInTheDocument()
    expect(screen.queryByText('Read 0')).toBeNull()
  })

  it('handles unreadCount greater than zero with empty loaded slice and hints when more than 8 are unread', () => {
    const { unmount } = render(
      NotificationBell,
      props({
        items: [],
        unreadCount: 3,
        open: true,
        isUnread: () => false,
      }),
    )

    expect(
      screen.getByText('Open all notifications to view unread items.'),
    ).toBeInTheDocument()
    expect(screen.queryByText('No unread notifications.')).toBeNull()
    unmount()

    const unreadItems = Array.from({ length: 10 }, (_, idx) =>
      makeNotification({ id: `u-${idx}`, title: `Unread ${idx}` }),
    )
    render(
      NotificationBell,
      props({
        items: unreadItems,
        unreadCount: 10,
        open: true,
        isUnread: () => true,
      }),
    )

    expect(
      screen.getByText('Showing 8 of 10 unread — view all to see more.'),
    ).toBeInTheDocument()
  })

  it('shows the more-unread hint whenever unreadCount exceeds visibleItems.length even below 8', () => {
    render(
      NotificationBell,
      props({
        items: [
          makeNotification({ id: 'u-1', title: 'Unread 1' }),
          makeNotification({ id: 'u-2', title: 'Unread 2' }),
        ],
        unreadCount: 5,
        open: true,
        isUnread: () => true,
      }),
    )

    expect(
      screen.getByText('Showing 2 of 5 unread — view all to see more.'),
    ).toBeInTheDocument()
  })
})
