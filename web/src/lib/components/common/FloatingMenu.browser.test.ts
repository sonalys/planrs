import { render } from '@testing-library/svelte'
import { cdp, page, userEvent } from 'vitest/browser'
import { describe, expect, it, vi } from 'vitest'
import { closeAllFloatingMenus } from '@/lib/utils/floatingMenus'
import EmojiPicker, { preloadEmojiData } from './EmojiPicker.svelte'
import FloatingMenuHarness from '@/test/FloatingMenuHarness.svelte'

describe('FloatingMenu browser behavior', () => {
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

    const menu = document.querySelector<HTMLElement>(
      '[data-floating-menu-root]',
    )
    expect(menu).not.toBeNull()
    const menuRect = (menu as HTMLElement).getBoundingClientRect()
    expect(menuRect.left).toBeGreaterThanOrEqual(0)
    expect(menuRect.right).toBeLessThanOrEqual(414)
    expect(menuRect.top).toBeGreaterThanOrEqual(0)
    expect(menuRect.bottom).toBeLessThanOrEqual(600)
    await userEvent.click(trigger)
    await vi.waitFor(() => {
      expect(document.querySelector('[data-floating-menu-root]')).toBeNull()
    })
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
    const x = Math.round(
      (frame?.left ?? 0) + (box.left + box.width / 2) * scale,
    )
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
  it('stays open after touch hold opens the menu and the finger lifts, then supports tapping items and outside dismiss', async () => {
    await page.viewport(800, 600)
    const onclose = vi.fn()
    render(FloatingMenuHarness, {
      props: {
        controlled: true,
        triggerStyle: 'position: fixed; left: 120px; top: 120px;',
        onclose,
      },
    })

    const triggerEl = document.querySelector<HTMLButtonElement>('button')
    if (!triggerEl) throw new Error('missing trigger button')
    const triggerClicked = vi.fn()
    triggerEl.addEventListener('click', triggerClicked)
    const box = triggerEl.getBoundingClientRect()
    const frame = window.frameElement?.getBoundingClientRect()
    const scale =
      frame && window.innerWidth > 0 ? frame.width / window.innerWidth : 1
    const toFrame = (cx: number, cy: number) => ({
      x: Math.round((frame?.left ?? 0) + cx * scale),
      y: Math.round((frame?.top ?? 0) + cy * scale),
    })
    const cx = box.left + box.width / 2
    const cy = box.top + box.height / 2
    const touchPt = toFrame(cx, cy)
    const session = cdp() as unknown as {
      send: (method: string, params: object) => Promise<unknown>
    }

    try {
      await session.send('Input.dispatchTouchEvent', {
        type: 'touchStart',
        touchPoints: [{ ...touchPt, id: 1 }],
      })
      triggerEl.dispatchEvent(
        new MouseEvent('contextmenu', {
          bubbles: true,
          cancelable: true,
          clientX: cx,
          clientY: cy,
        }),
      )

      const menu = await vi.waitFor(() => {
        const el = document.querySelector<HTMLElement>(
          '[data-floating-menu-root]',
        )
        if (!el?.matches(':popover-open')) {
          throw new Error('menu did not open while touch was held')
        }
        return el
      })
      expect(menu.getAttribute('popover')).toBe('manual')

      await session.send('Input.dispatchTouchEvent', {
        type: 'touchEnd',
        touchPoints: [],
      })
      await new Promise((resolve) => setTimeout(resolve, 120))

      expect(menu.matches(':popover-open')).toBe(true)
      expect(onclose).not.toHaveBeenCalled()
      expect(triggerClicked).not.toHaveBeenCalled()

      const firstItem = menu.querySelector<HTMLButtonElement>(
        '[role="menuitem"]',
      )
      if (!firstItem) throw new Error('missing first menu item')
      const clicked = vi.fn()
      firstItem.addEventListener('click', clicked)
      const itemBox = firstItem.getBoundingClientRect()
      const itemPt = toFrame(
        itemBox.left + itemBox.width / 2,
        itemBox.top + itemBox.height / 2,
      )
      await session.send('Input.dispatchTouchEvent', {
        type: 'touchStart',
        touchPoints: [{ ...itemPt, id: 2 }],
      })
      await session.send('Input.dispatchTouchEvent', {
        type: 'touchEnd',
        touchPoints: [],
      })
      await vi.waitFor(() => {
        expect(clicked).toHaveBeenCalledTimes(1)
      })

      const outsidePt = toFrame(16, 16)
      await session.send('Input.dispatchTouchEvent', {
        type: 'touchStart',
        touchPoints: [{ ...outsidePt, id: 3 }],
      })
      await session.send('Input.dispatchTouchEvent', {
        type: 'touchEnd',
        touchPoints: [],
      })
      await vi.waitFor(() => {
        expect(menu.matches(':popover-open')).toBe(false)
      })
      expect(onclose).toHaveBeenCalledWith('outside')

      await userEvent.click(triggerEl)
      await vi.waitFor(() => {
        expect(menu.matches(':popover-open')).toBe(true)
      })
      expect(menu.getAttribute('popover')).toBe('auto')
    } finally {
      await session
        .send('Input.dispatchTouchEvent', {
          type: 'touchEnd',
          touchPoints: [],
        })
        .catch(() => undefined)
    }
  })
  it('recovers from an unprevented native context menu without blocking subsequent keyboard opens', async () => {
    await page.viewport(800, 600)
    render(FloatingMenuHarness, {
      props: {
        triggerStyle: 'position: fixed; left: 120px; top: 120px;',
      },
    })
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
      const skintoneList = await vi.waitFor(() => {
        const list =
          pickerEl?.shadowRoot?.querySelector<HTMLElement>('.skintone-list')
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
  it('anchors element and point menus to visual coordinates inside transformed ancestors and clears stale JS sizing when returning to CSS anchoring', async () => {
    await page.viewport(900, 600)
    const wrapper = document.createElement('div')
    wrapper.style.cssText =
      'position: fixed; left: 450px; top: 40px; width: 320px; transform: translateX(-160px);'
    document.body.append(wrapper)
    try {
      const { unmount } = render(FloatingMenuHarness, {
        target: wrapper,
        props: {
          placement: 'bottom-start',
          controlled: true,
          width: 'anchor',
          triggerStyle: 'margin-left: 220px; width: 120px;',
        },
      })
      const trigger = wrapper.querySelector<HTMLButtonElement>('button')
      if (!trigger) throw new Error('trigger missing')
      await userEvent.click(trigger)
      const root = await vi.waitFor(() => {
        const el = wrapper.querySelector<HTMLElement>(
          '[data-floating-menu-root]',
        )
        if (!el?.matches(':popover-open')) throw new Error('menu not open')
        return el
      })
      expect(root.dataset.floatingAnchored).toBe('js')
      expect(root.dataset.floatingWidth).toBeUndefined()
      const triggerRect = trigger.getBoundingClientRect()
      const menuRect = root.getBoundingClientRect()
      expect(Math.abs(menuRect.left - triggerRect.left)).toBeLessThanOrEqual(4)
      expect(menuRect.top).toBeGreaterThanOrEqual(triggerRect.bottom - 1)
      expect(menuRect.top - triggerRect.bottom).toBeLessThanOrEqual(16)
      await userEvent.keyboard('{Escape}')
      await vi.waitFor(() => expect(root.matches(':popover-open')).toBe(false))
      trigger.dispatchEvent(
        new MouseEvent('contextmenu', {
          bubbles: true,
          cancelable: true,
          clientX: 310,
          clientY: 190,
        }),
      )
      await vi.waitFor(() => expect(root.matches(':popover-open')).toBe(true))
      expect(root.dataset.floatingAnchored).toBe('js')
      const pointRect = root.getBoundingClientRect()
      expect(Math.abs(pointRect.left - 310)).toBeLessThanOrEqual(6)
      expect(Math.abs(pointRect.top - 190)).toBeLessThanOrEqual(6)
      await userEvent.keyboard('{Escape}')
      await vi.waitFor(() => expect(root.matches(':popover-open')).toBe(false))
      wrapper.style.transform = 'none'
      await userEvent.click(trigger)
      await vi.waitFor(() => expect(root.matches(':popover-open')).toBe(true))
      expect(root.dataset.floatingAnchored).toBe('css')
      expect(root.dataset.floatingWidth).toBe('anchor')
      expect(root.style.width).toBe('')
      expect(root.style.maxHeight).toBe('')
      expect(root.style.maxWidth).toBe('')
      const settledTriggerRect = trigger.getBoundingClientRect()
      const settledMenuRect = root.getBoundingClientRect()
      expect(
        Math.abs(settledMenuRect.left - settledTriggerRect.left),
      ).toBeLessThanOrEqual(4)

      unmount()
    } finally {
      wrapper.remove()
    }
  })

  it('keeps an open menu pinned in place when its anchor button becomes display:none or is removed from the DOM', async () => {
    await page.viewport(900, 600)
    const { unmount } = render(FloatingMenuHarness, {
      props: {
        placement: 'bottom-start',
        triggerStyle: 'position: fixed; left: 220px; top: 180px;',
      },
    })

    const trigger = document.querySelector<HTMLButtonElement>('button')
    if (!trigger) throw new Error('trigger missing')

    await userEvent.click(trigger)
    const menu = await vi.waitFor(() => {
      const el = document.querySelector<HTMLElement>(
        '[data-floating-menu-root]',
      )
      if (!el?.matches(':popover-open')) throw new Error('menu not open')
      return el
    })
    expect(trigger.hasAttribute('data-floating-anchor-open')).toBe(true)

    const beforeHide = menu.getBoundingClientRect()
    expect(beforeHide.left).toBeGreaterThanOrEqual(210)
    expect(beforeHide.top).toBeGreaterThanOrEqual(180)

    trigger.style.display = 'none'
    await vi.waitFor(() => {
      expect(menu.dataset.floatingAnchored).toBe('js')
    })
    const afterHide = menu.getBoundingClientRect()
    expect(Math.abs(afterHide.left - beforeHide.left)).toBeLessThanOrEqual(4)
    expect(Math.abs(afterHide.top - beforeHide.top)).toBeLessThanOrEqual(4)

    await userEvent.keyboard('{Escape}')
    await vi.waitFor(() => {
      expect(document.querySelector('[data-floating-menu-root]')).toBeNull()
    })
    expect(trigger.hasAttribute('data-floating-anchor-open')).toBe(false)

    trigger.style.display = ''
    await userEvent.click(trigger)
    const reopened = await vi.waitFor(() => {
      const el = document.querySelector<HTMLElement>(
        '[data-floating-menu-root]',
      )
      if (!el?.matches(':popover-open')) throw new Error('menu not reopened')
      return el
    })
    const beforeRemove = reopened.getBoundingClientRect()
    expect(beforeRemove.left).toBeGreaterThanOrEqual(210)

    trigger.remove()
    await vi.waitFor(() => {
      expect(reopened.dataset.floatingAnchored).toBe('js')
    })
    const afterRemove = reopened.getBoundingClientRect()
    expect(Math.abs(afterRemove.left - beforeRemove.left)).toBeLessThanOrEqual(4)
    expect(Math.abs(afterRemove.top - beforeRemove.top)).toBeLessThanOrEqual(4)

    unmount()
  })

  it('re-anchors and flex-shrinks EmojiPicker inside visualViewport when a mobile keyboard pops and pans', async () => {
    await page.viewport(390, 844)
    const vvTarget = new EventTarget()
    const vvState = {
      offsetLeft: 0,
      offsetTop: 0,
      width: 390,
      height: 844,
      scale: 1,
      addEventListener: vvTarget.addEventListener.bind(vvTarget),
      removeEventListener: vvTarget.removeEventListener.bind(vvTarget),
      dispatchEvent: vvTarget.dispatchEvent.bind(vvTarget),
    }
    const prevVv = Object.getOwnPropertyDescriptor(window, 'visualViewport')
    Object.defineProperty(window, 'visualViewport', {
      configurable: true,
      value: vvState,
    })

    const topbar = document.createElement('header')
    topbar.className = 'topbar'
    topbar.style.cssText =
      'position: fixed; top: 0; left: 0; right: 0; height: 44px;'
    const anchor = document.createElement('button')
    anchor.type = 'button'
    anchor.textContent = '😀'
    anchor.style.cssText =
      'position: fixed; left: 16px; top: 64px; width: 36px; height: 36px;'
    document.body.append(topbar, anchor)

    try {
      const { unmount } = render(EmojiPicker, {
        props: {
          anchor,
          x: 16,
          y: 106,
          showRemove: true,
          onpick: vi.fn(),
          onclose: vi.fn(),
        },
      })

      const popover = await vi.waitFor(() => {
        const el = document.querySelector<HTMLElement>('.emoji-picker-popover')
        if (!el?.matches(':popover-open')) throw new Error('emoji popover missing')
        return el
      })
      const removeBtn = popover.querySelector<HTMLButtonElement>(
        '.emoji-picker-remove',
      )
      if (!removeBtn) throw new Error('remove button missing')

      const openRect = popover.getBoundingClientRect()
      expect(openRect.top).toBeGreaterThanOrEqual(100)
      expect(openRect.height).toBeGreaterThanOrEqual(380)

      vvState.height = 380
      vvTarget.dispatchEvent(new Event('resize'))

      await vi.waitFor(() => {
        const r = popover.getBoundingClientRect()
        expect(r.top).toBeGreaterThanOrEqual(105)
        expect(r.bottom).toBeLessThanOrEqual(373)
        expect(r.left).toBeGreaterThanOrEqual(8)
        expect(r.right).toBeLessThanOrEqual(382)
      })
      const shrunkRect = popover.getBoundingClientRect()
      const removeRect = removeBtn.getBoundingClientRect()
      expect(removeRect.height).toBeGreaterThan(20)
      expect(removeRect.bottom).toBeLessThanOrEqual(shrunkRect.bottom + 1)

      anchor.style.top = '310px'
      vvTarget.dispatchEvent(new Event('scroll'))
      await vi.waitFor(() => {
        const r = popover.getBoundingClientRect()
        expect(r.top).toBeGreaterThanOrEqual(48)
        expect(r.bottom).toBeLessThanOrEqual(310)
      })

      anchor.style.top = '620px'
      vvState.offsetTop = 120
      vvState.height = 340
      vvTarget.dispatchEvent(new Event('resize'))
      vvTarget.dispatchEvent(new Event('scroll'))
      await vi.waitFor(() => {
        const r = popover.getBoundingClientRect()
        expect(r.top).toBeGreaterThanOrEqual(128)
        expect(r.bottom).toBeLessThanOrEqual(453)
      })
      const pannedRemoveRect = removeBtn.getBoundingClientRect()
      expect(pannedRemoveRect.bottom).toBeLessThanOrEqual(
        popover.getBoundingClientRect().bottom + 1,
      )

      anchor.style.top = '64px'
      vvState.offsetTop = 0
      vvState.height = 844
      vvTarget.dispatchEvent(new Event('resize'))
      await vi.waitFor(() => {
        const r = popover.getBoundingClientRect()
        expect(r.top).toBeGreaterThanOrEqual(105)
        expect(r.height).toBeGreaterThanOrEqual(380)
      })

      unmount()
    } finally {
      topbar.remove()
      anchor.remove()
      if (prevVv) {
        Object.defineProperty(window, 'visualViewport', prevVv)
      } else {
        delete (window as { visualViewport?: unknown }).visualViewport
      }
    }
  })

  it('switches a CSS-anchored FloatingMenu to visualViewport JS positioning when a mobile keyboard opens', async () => {
    await page.viewport(390, 844)
    const vvTarget = new EventTarget()
    const vvState = {
      offsetLeft: 0,
      offsetTop: 0,
      width: 390,
      height: 844,
      scale: 1,
      addEventListener: vvTarget.addEventListener.bind(vvTarget),
      removeEventListener: vvTarget.removeEventListener.bind(vvTarget),
      dispatchEvent: vvTarget.dispatchEvent.bind(vvTarget),
    }
    const prevVv = Object.getOwnPropertyDescriptor(window, 'visualViewport')
    Object.defineProperty(window, 'visualViewport', {
      configurable: true,
      value: vvState,
    })

    try {
      const { unmount } = render(FloatingMenuHarness, {
        props: {
          placement: 'bottom-start',
          triggerStyle: 'position: fixed; left: 20px; top: 360px;',
        },
      })
      const trigger = document.querySelector<HTMLButtonElement>('button')
      if (!trigger) throw new Error('trigger missing')
      await userEvent.click(trigger)
      const menu = await vi.waitFor(() => {
        const el = document.querySelector<HTMLElement>(
          '[data-floating-menu-root]',
        )
        if (!el?.matches(':popover-open')) throw new Error('menu not open')
        return el
      })
      expect(menu.dataset.floatingAnchored).toBe('css')

      vvState.height = 380
      vvTarget.dispatchEvent(new Event('resize'))
      await vi.waitFor(() => {
        expect(menu.dataset.floatingAnchored).toBe('js')
        expect(menu.getBoundingClientRect().bottom).toBeLessThanOrEqual(373)
      })

      unmount()
    } finally {
      if (prevVv) {
        Object.defineProperty(window, 'visualViewport', prevVv)
      } else {
        delete (window as { visualViewport?: unknown }).visualViewport
      }
    }
  })

  it('renders and searches emojis offline once emoji data has been preloaded', async () => {
    await page.viewport(900, 700)
    await preloadEmojiData()

    const fetchSpy = vi
      .spyOn(window, 'fetch')
      .mockRejectedValue(new TypeError('offline'))
    const rejections: unknown[] = []
    const onRejection = (event: PromiseRejectionEvent) => {
      rejections.push(event.reason)
    }
    window.addEventListener('unhandledrejection', onRejection)

    const anchor = document.createElement('button')
    anchor.type = 'button'
    anchor.textContent = 'Pick emoji'
    anchor.style.cssText = 'position: fixed; left: 40px; top: 40px;'
    document.body.append(anchor)

    try {
      const { unmount } = render(EmojiPicker, {
        props: {
          anchor,
          x: 40,
          y: 80,
          showRemove: false,
          onpick: vi.fn(),
          onclose: vi.fn(),
        },
      })

      const pickerEl = await vi.waitFor(() => {
        const el = document.querySelector<HTMLElement>(
          '.emoji-picker-popover emoji-picker',
        )
        if (!el?.shadowRoot) throw new Error('emoji-picker shadowRoot missing')
        return el
      })

      await vi.waitFor(
        () => {
          const buttons =
            pickerEl.shadowRoot?.querySelectorAll('button.emoji') ?? []
          expect(buttons.length).toBeGreaterThan(10)
        },
        { timeout: 5000 },
      )

      const message = pickerEl.shadowRoot?.querySelector<HTMLElement>('.message')
      expect(message?.classList.contains('gone')).toBe(true)

      const search =
        pickerEl.shadowRoot?.querySelector<HTMLInputElement>('input.search')
      if (!search) throw new Error('search input missing')
      search.value = 'rocket'
      search.dispatchEvent(new Event('input', { bubbles: true }))

      await vi.waitFor(
        () => {
          const buttons = [
            ...(pickerEl.shadowRoot?.querySelectorAll('button.emoji') ?? []),
          ]
          expect(buttons.some((b) => b.textContent?.includes('🚀'))).toBe(true)
        },
        { timeout: 5000 },
      )

      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(rejections).toEqual([])
      unmount()
    } finally {
      window.removeEventListener('unhandledrejection', onRejection)
      fetchSpy.mockRestore()
      anchor.remove()
    }
  })

  it('closes open floating menus when closeAllFloatingMenus is called', async () => {
    await page.viewport(900, 700)
    const onclose = vi.fn()
    const { unmount } = render(FloatingMenuHarness, {
      props: {
        placement: 'bottom-start',
        triggerStyle: 'position: fixed; left: 20px; top: 20px;',
        onclose,
      },
    })

    const trigger = page.getByRole('button', { name: 'Open menu' })
    await userEvent.click(trigger)
    await vi.waitFor(() => {
      const el = document.querySelector<HTMLElement>(
        '[data-floating-menu-root]',
      )
      if (!el?.matches(':popover-open')) throw new Error('menu not open')
    })

    closeAllFloatingMenus()

    await vi.waitFor(() => {
      expect(onclose).toHaveBeenCalledWith('programmatic')
      expect(document.querySelector('[data-floating-menu-root]')).toBeNull()
    })
    unmount()
  })
})
