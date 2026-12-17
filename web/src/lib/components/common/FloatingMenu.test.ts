import { fireEvent, render, screen } from '@testing-library/svelte'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  computeFloatingCoords,
  positionFloatingPanel,
} from '@/lib/utils/floatingPanel'
import FloatingMenuHarness from '@/test/FloatingMenuHarness.svelte'

describe('computeFloatingCoords', () => {
  it('places below anchor by default and flips above when clipped at viewport bottom', () => {
    const viewport = { left: 0, top: 0, width: 1000, height: 600, minTop: 8 }
    const below = computeFloatingCoords(
      { left: 100, right: 180, top: 100, bottom: 132, width: 80, height: 32 },
      200,
      150,
      viewport,
      { placement: 'bottom-start', gap: 4, margin: 8 },
    )
    expect(below.left).toBe(100)
    expect(below.top).toBe(136)
    expect(below.flippedBlock).toBe(false)

    const flipped = computeFloatingCoords(
      { left: 100, right: 180, top: 520, bottom: 552, width: 80, height: 32 },
      200,
      150,
      viewport,
      { placement: 'bottom-start', gap: 4, margin: 8 },
    )
    expect(flipped.top).toBe(366)
    expect(flipped.flippedBlock).toBe(true)
  })
  it('flips horizontally near the right edge and clamps below sticky topbar minTop', () => {
    const viewport = { left: 0, top: 0, width: 400, height: 600, minTop: 52 }
    const rightEdge = computeFloatingCoords(
      { left: 320, right: 380, top: 20, bottom: 44, width: 60, height: 24 },
      200,
      120,
      viewport,
      { placement: 'bottom-start', gap: 4, margin: 8 },
    )
    expect(rightEdge.left).toBe(180)
    expect(rightEdge.flippedInline).toBe(true)
    expect(rightEdge.top).toBe(52)
  })

  it('keeps tall popovers anchored and shrunk inside a mobile visual viewport when keyboard pops', () => {
    const keyboardViewport = {
      left: 0,
      top: 0,
      width: 390,
      height: 390,
      minTop: 48,
    }
    const belowTopAnchor = computeFloatingCoords(
      { left: 16, right: 52, top: 64, bottom: 100, width: 36, height: 36 },
      336,
      420,
      keyboardViewport,
      { placement: 'bottom-start', gap: 6, margin: 8 },
    )
    expect(belowTopAnchor.top).toBe(106)
    expect(belowTopAnchor.maxHeight).toBe(276)
    expect(belowTopAnchor.top + belowTopAnchor.maxHeight).toBeLessThanOrEqual(
      382,
    )
    expect(belowTopAnchor.flippedBlock).toBe(false)

    const aboveNearKeyboard = computeFloatingCoords(
      { left: 260, right: 300, top: 320, bottom: 352, width: 40, height: 32 },
      336,
      420,
      keyboardViewport,
      { placement: 'bottom-start', gap: 6, margin: 8 },
    )
    expect(aboveNearKeyboard.flippedBlock).toBe(true)
    expect(aboveNearKeyboard.top).toBe(48)
    expect(aboveNearKeyboard.maxHeight).toBe(266)
    expect(aboveNearKeyboard.top + aboveNearKeyboard.maxHeight).toBeLessThanOrEqual(
      314,
    )

    const pannedBehindKeyboard = computeFloatingCoords(
      { left: 20, right: 60, top: 600, bottom: 632, width: 40, height: 32 },
      336,
      420,
      { left: 0, top: 120, width: 390, height: 340, minTop: 128 },
      { placement: 'bottom-start', gap: 6, margin: 8 },
    )
    expect(pannedBehindKeyboard.top).toBe(128)
    expect(pannedBehindKeyboard.maxHeight).toBe(324)
    expect(
      pannedBehindKeyboard.top + pannedBehindKeyboard.maxHeight,
    ).toBeLessThanOrEqual(452)
  })

  it('keeps last valid anchor coordinates when the anchor hides or disconnects', () => {
    const anchor = document.createElement('button')
    const panel = document.createElement('div')
    document.body.append(anchor, panel)
    let hidden = false
    vi.spyOn(anchor, 'getBoundingClientRect').mockImplementation(() =>
      hidden || !anchor.isConnected
        ? ({
            left: 0,
            right: 0,
            top: 0,
            bottom: 0,
            width: 0,
            height: 0,
            x: 0,
            y: 0,
            toJSON: () => ({}),
          } as DOMRect)
        : ({
            left: 220,
            right: 248,
            top: 140,
            bottom: 168,
            width: 28,
            height: 28,
            x: 220,
            y: 140,
            toJSON: () => ({}),
          } as DOMRect),
    )

    const handle = positionFloatingPanel(panel, () => anchor, {
      width: 'auto',
      gap: 4,
      margin: 8,
      avoidTopbar: false,
      sync: true,
    })
    expect(panel.style.left).toBe('220px')
    expect(panel.style.top).toBe('172px')

    hidden = true
    anchor.style.display = 'none'
    handle.refresh()
    expect(panel.style.left).toBe('220px')
    expect(panel.style.top).toBe('172px')

    anchor.remove()
    handle.refresh()
    expect(panel.style.left).toBe('220px')
    expect(panel.style.top).toBe('172px')

    handle.destroy()
    panel.remove()
  })
})

describe('FloatingMenu', () => {
  afterEach(() => {
    document.body.replaceChildren()
  })
  it('supports arrow/Home/End navigation, mouse hover-focus, blur close, outside click, Escape focus restore, and Tab close', async () => {
    const onclose = vi.fn()
    const user = userEvent.setup()
    render(FloatingMenuHarness, {
      props: {
        initialFocus: 'first',
        onclose,
      },
    })

    const trigger = screen.getByRole('button', { name: 'Open menu' })
    const outside = screen.getByRole('button', { name: 'Outside control' })
    await user.click(trigger)

    const first = screen.getByRole('menuitem', { name: 'First action' })
    const second = screen.getByRole('menuitem', { name: 'Second action' })
    const third = screen.getByRole('menuitem', { name: 'Third action' })
    expect(first).toHaveFocus()

    await user.keyboard('{ArrowDown}')
    expect(second).toHaveFocus()
    await user.keyboard('{End}')
    expect(third).toHaveFocus()
    await user.keyboard('{Home}')
    expect(first).toHaveFocus()
    const parentKeydown = vi.fn()
    document.body.addEventListener('keydown', parentKeydown)
    await user.keyboard('{Escape}')
    document.body.removeEventListener('keydown', parentKeydown)
    expect(onclose).toHaveBeenLastCalledWith('escape')
    expect(trigger).toHaveFocus()
    expect(parentKeydown).not.toHaveBeenCalled()
    onclose.mockClear()
    await user.click(trigger)
    expect(screen.getByRole('menu')).toBeInTheDocument()
    outside.focus()
    expect(onclose).toHaveBeenCalledWith('blur')
    onclose.mockClear()
    await user.click(trigger)
    await fireEvent.pointerDown(outside)
    expect(onclose).toHaveBeenCalledWith('outside')
    onclose.mockClear()
    await user.click(trigger)
    await user.keyboard('{Tab}')
    expect(onclose).toHaveBeenCalledWith('tab')
  })
  it('nests focusgroup on the inner menu group and yields Escape to open popup forms', async () => {
    const onclose = vi.fn()
    const user = userEvent.setup()
    const { container } = render(FloatingMenuHarness, {
      props: {
        initialFocus: 'first',
        onclose,
      },
    })

    const trigger = screen.getByRole('button', { name: 'Open menu' })
    await user.click(trigger)

    const root = container.querySelector<HTMLElement>(
      '[data-floating-menu-root]',
    )
    const group = container.querySelector<HTMLElement>('.floating-menu-group')
    expect(root).not.toBeNull()
    expect(group).not.toBeNull()
    expect(root?.hasAttribute('focusgroup')).toBe(false)
    expect(group?.getAttribute('focusgroup')).toBe('menu nomemory')
    expect(group?.getAttribute('role')).toBe('menu')
    const popupForm = document.createElement('div')
    popupForm.className = 'popup-form'
    const popupInput = document.createElement('input')
    popupForm.append(popupInput)
    document.body.append(popupForm)
    await fireEvent.keyDown(popupInput, { key: 'Escape', bubbles: true })
    expect(onclose).not.toHaveBeenCalled()
    popupForm.remove()
  })
})
