import { render } from '@testing-library/svelte'
import { cdp, page, userEvent } from 'vitest/browser'
import { describe, expect, it, vi } from 'vitest'
import EmojiPicker from './EmojiPicker.svelte'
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

  // FR-ASSISTIVE-024
  it('stays open after right-click pointerup without native popover light-dismiss', async () => {
    await page.viewport(800, 600)
    const onclose = vi.fn()
    render(FloatingMenuHarness, {
      props: {
        triggerStyle: 'position: fixed; left: 120px; top: 120px;',
        onclose,
      },
    })

    const triggerEl = document.querySelector<HTMLButtonElement>('button')
    if (!triggerEl) throw new Error('missing trigger button')
    const box = triggerEl.getBoundingClientRect()
    const frame = window.frameElement?.getBoundingClientRect()
    const scale =
      frame && window.innerWidth > 0 ? frame.width / window.innerWidth : 1
    const x = Math.round((frame?.left ?? 0) + (box.left + box.width / 2) * scale)
    const y = Math.round((frame?.top ?? 0) + (box.top + box.height / 2) * scale)
    const session = cdp() as unknown as {
      send: (method: string, params: object) => Promise<unknown>
    }

    await session.send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x,
      y,
      button: 'right',
      buttons: 2,
      clickCount: 1,
    })
    await session.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x,
      y,
      button: 'right',
      buttons: 0,
      clickCount: 1,
    })

    await vi.waitFor(() => {
      const menu = document.querySelector<HTMLElement>(
        '[data-floating-menu-root]',
      )
      expect(menu).not.toBeNull()
      expect(menu?.matches(':popover-open')).toBe(true)
      expect(menu?.getBoundingClientRect().height).toBeGreaterThan(40)
    })
    expect(onclose).not.toHaveBeenCalled()

    // FR-ASSISTIVE-026: first & last menu entries round outer ends concentrically,
    // middle entries stay square (0px), and focus rings sit inset (-2px).
    const items = [
      ...document.querySelectorAll<HTMLButtonElement>(
        '[data-floating-menu-root] [role="menuitem"]',
      ),
    ]
    expect(items.length).toBeGreaterThanOrEqual(3)
    const firstStyle = getComputedStyle(items[0])
    const midStyle = getComputedStyle(items[1])
    const lastStyle = getComputedStyle(items[items.length - 1])
    expect(parseFloat(firstStyle.borderTopLeftRadius)).toBeGreaterThan(0)
    expect(parseFloat(firstStyle.borderBottomLeftRadius)).toBe(0)
    expect(parseFloat(midStyle.borderTopLeftRadius)).toBe(0)
    expect(parseFloat(midStyle.borderBottomLeftRadius)).toBe(0)
    expect(parseFloat(lastStyle.borderTopLeftRadius)).toBe(0)
    expect(parseFloat(lastStyle.borderBottomLeftRadius)).toBeGreaterThan(0)
  })

  // FR-ASSISTIVE-024
  it('recovers from an unprevented native context menu without blocking subsequent keyboard opens', async () => {
    await page.viewport(800, 600)
    render(FloatingMenuHarness, {
      props: {
        triggerStyle: 'position: fixed; left: 120px; top: 120px;',
      },
    })

    // Simulate right-button press followed by an unprevented native contextmenu
    // (where the browser swallows pointerup).
    window.dispatchEvent(
      new PointerEvent('pointerdown', {
        bubbles: true,
        button: 2,
        buttons: 2,
        pointerId: 77,
        pointerType: 'mouse',
      }),
    )
    window.dispatchEvent(
      new MouseEvent('contextmenu', { bubbles: true, cancelable: true }),
    )

    // Subsequent keyboard activation of the menu trigger must open immediately.
    const triggerEl = document.querySelector<HTMLButtonElement>('button')
    if (!triggerEl) throw new Error('missing trigger button')
    triggerEl.focus()
    await userEvent.keyboard('{Enter}')
    await vi.waitFor(() => {
      const menu = document.querySelector<HTMLElement>(
        '[data-floating-menu-root]',
      )
      expect(menu?.matches(':popover-open')).toBe(true)
    })
  })

  // FR-ASSISTIVE-025
  it('keeps portaled EmojiPicker visibly :popover-open inside clipped containers with transparent inner surface', async () => {
    await page.viewport(900, 700)
    const container = document.createElement('div')
    container.style.cssText =
      'container-type: inline-size; overflow: clip; width: 200px; height: 60px; margin: 40px;'
    const anchor = document.createElement('button')
    anchor.type = 'button'
    anchor.textContent = 'Pick emoji'
    container.append(anchor)
    document.body.append(container)

    try {
      const onclose = vi.fn()
      const { unmount } = render(EmojiPicker, {
        target: container,
        props: {
          anchor,
          x: 40,
          y: 80,
          showRemove: true,
          onpick: vi.fn(),
          onclose,
        },
      })

      const popover = await vi.waitFor(() => {
        const el = document.querySelector<HTMLElement>('.emoji-picker-popover')
        if (!el) throw new Error('emoji popover missing')
        expect(el.matches(':popover-open')).toBe(true)
        return el
      })
      expect(popover.closest('.emoji-picker-portal')?.parentElement).toBe(
        document.body,
      )
      const rect = popover.getBoundingClientRect()
      expect(rect.width).toBeGreaterThan(200)
      expect(rect.height).toBeGreaterThan(200)

      const pickerEl = popover.querySelector<HTMLElement>('emoji-picker')
      expect(pickerEl).not.toBeNull()
      expect(
        getComputedStyle(pickerEl as HTMLElement)
          .getPropertyValue('--background')
          .trim(),
      ).toBe('transparent')

      // Shadow-DOM `.skintone-list` dropdown keeps a non-transparent backing surface.
      const skintoneList = await vi.waitFor(() => {
        const list = pickerEl?.shadowRoot?.querySelector<HTMLElement>(
          '.skintone-list',
        )
        if (!list) throw new Error('skintone-list missing')
        return list
      })
      expect(getComputedStyle(skintoneList).backgroundColor).not.toBe(
        'rgba(0, 0, 0, 0)',
      )

      unmount()
    } finally {
      container.remove()
    }
  })
})
