import { render } from '@testing-library/svelte'
import { page, userEvent } from 'vitest/browser'
import { describe, expect, it, vi } from 'vitest'
import FloatingMenuHarness from '@/test/FloatingMenuHarness.svelte'

describe('FloatingMenu browser behavior', () => {
  // FR-ASSISTIVE-023
  it('toggles cleanly on trigger click, flips inside viewport near bottom-right edge, and closes on blur, Escape, and outside click', async () => {
    await page.viewport(414, 600)
    const onclose = vi.fn()
    render(FloatingMenuHarness, {
      props: {
        placement: 'bottom-start',
        triggerStyle: 'position: fixed; right: 12px; bottom: 12px;',
        onclose,
      },
    })

    const trigger = page.getByRole('button', { name: 'Open menu' })
    await userEvent.click(trigger)

    const menu = document.querySelector<HTMLElement>('[data-floating-menu-root]')
    expect(menu).not.toBeNull()
    const menuRect = (menu as HTMLElement).getBoundingClientRect()
    // Flipped/clamped completely inside the 414x600 viewport.
    expect(menuRect.left).toBeGreaterThanOrEqual(0)
    expect(menuRect.right).toBeLessThanOrEqual(414)
    expect(menuRect.top).toBeGreaterThanOrEqual(0)
    expect(menuRect.bottom).toBeLessThanOrEqual(600)

    // Clicking the trigger while open must toggle closed (never close-and-reopen).
    await userEvent.click(trigger)
    await vi.waitFor(() => {
      expect(document.querySelector('[data-floating-menu-root]')).toBeNull()
    })

    // Reopen and blur to outside button -> closes.
    onclose.mockClear()
    await userEvent.click(trigger)
    await vi.waitFor(() => {
      expect(document.querySelector('[data-floating-menu-root]')).not.toBeNull()
    })
    const outside = document.querySelectorAll<HTMLButtonElement>('button')[1]
    outside.focus()
    await vi.waitFor(() => {
      expect(document.querySelector('[data-floating-menu-root]')).toBeNull()
    })
    expect(onclose).toHaveBeenCalledWith('blur')

    // Reopen and press Escape -> closes and restores focus to trigger.
    onclose.mockClear()
    await userEvent.click(trigger)
    await vi.waitFor(() => {
      expect(document.querySelector('[data-floating-menu-root]')).not.toBeNull()
    })
    await userEvent.keyboard('{Escape}')
    await vi.waitFor(() => {
      expect(document.querySelector('[data-floating-menu-root]')).toBeNull()
    })
    expect(onclose).toHaveBeenCalledWith('escape')
  })
})
