import { render, waitFor } from '@testing-library/svelte'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { page, userEvent } from 'vitest/browser'
import type { UserNotification } from '@/lib/models/workspace/notifications'
import NotificationBellHarness from '@/test/NotificationBellHarness.svelte'

afterEach(async () => {
  await page.viewport(414, 896)
})

const SAMPLE_ITEMS: UserNotification[] = [
  {
    id: 'n1',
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
  },
]

describe('NotificationBell popover visibility (H-13)', () => {
  it('opens visibly above the desktop sidebar when clicked', async () => {
    await page.viewport(1440, 900)
    render(NotificationBellHarness, {
      items: SAMPLE_ITEMS,
      unreadCount: 1,
      mobileOpen: false,
      onSelect: vi.fn(),
    })

    const bell = document.querySelector<HTMLButtonElement>(
      '.sidebar-bell-action',
    )
    if (!bell) throw new Error('bell missing')
    await userEvent.click(bell)

    const popover = await waitFor(() => {
      const el = document.querySelector<HTMLElement>('.notification-popover')
      if (!el) throw new Error('notification popover missing')
      const rect = el.getBoundingClientRect()
      expect(rect.width).toBeGreaterThan(100)
      expect(rect.height).toBeGreaterThan(60)
      expect(getComputedStyle(el).opacity).toBe('1')
      return el
    })

    expect(bell.getAttribute('aria-expanded')).toBe('true')
    const rect = popover.getBoundingClientRect()
    const hit = document.elementFromPoint(
      rect.left + rect.width / 2,
      rect.top + Math.min(24, rect.height / 2),
    )
    expect(hit && popover.contains(hit)).toBe(true)
  })

  it('opens visibly above the mobile sidebar drawer at 390x844', async () => {
    await page.viewport(390, 844)
    render(NotificationBellHarness, {
      items: SAMPLE_ITEMS,
      unreadCount: 1,
      mobileOpen: true,
      onSelect: vi.fn(),
    })

    const bell = document.querySelector<HTMLButtonElement>(
      '.sidebar-bell-action',
    )
    if (!bell) throw new Error('bell missing')
    await userEvent.click(bell)

    const popover = await waitFor(() => {
      const el = document.querySelector<HTMLElement>('.notification-popover')
      if (!el) throw new Error('mobile notification popover missing')
      const rect = el.getBoundingClientRect()
      expect(rect.width).toBeGreaterThan(100)
      expect(rect.height).toBeGreaterThan(60)
      expect(getComputedStyle(el).opacity).toBe('1')
      return el
    })

    expect(bell.getAttribute('aria-expanded')).toBe('true')
    const rect = popover.getBoundingClientRect()
    expect(rect.left).toBeGreaterThanOrEqual(0)
    expect(rect.right).toBeLessThanOrEqual(390)
    const hit = document.elementFromPoint(
      rect.left + rect.width / 2,
      rect.top + Math.min(24, rect.height / 2),
    )
    expect(hit && popover.contains(hit)).toBe(true)
  })
})
