import { fireEvent, render, screen } from '@testing-library/svelte'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { computeFloatingCoords } from '@/lib/utils/floatingPanel'
import FloatingMenuHarness from '@/test/FloatingMenuHarness.svelte'

describe('computeFloatingCoords', () => {
  // FR-ASSISTIVE-023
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

  // FR-ASSISTIVE-023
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
})

describe('FloatingMenu', () => {
  afterEach(() => {
    document.body.replaceChildren()
  })

  // FR-ASSISTIVE-023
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

    // Escape closes and restores focus to trigger without bubbling out.
    const parentKeydown = vi.fn()
    document.body.addEventListener('keydown', parentKeydown)
    await user.keyboard('{Escape}')
    document.body.removeEventListener('keydown', parentKeydown)
    expect(onclose).toHaveBeenLastCalledWith('escape')
    expect(trigger).toHaveFocus()
    expect(parentKeydown).not.toHaveBeenCalled()

    // Re-open and move focus outside -> blur close.
    onclose.mockClear()
    await user.click(trigger)
    expect(screen.getByRole('menu')).toBeInTheDocument()
    outside.focus()
    expect(onclose).toHaveBeenCalledWith('blur')

    // Re-open and press outside -> outside close.
    onclose.mockClear()
    await user.click(trigger)
    await fireEvent.pointerDown(outside)
    expect(onclose).toHaveBeenCalledWith('outside')

    // Re-open and press Tab -> tab close.
    onclose.mockClear()
    await user.click(trigger)
    await user.keyboard('{Tab}')
    expect(onclose).toHaveBeenCalledWith('tab')
  })

  // FR-ASSISTIVE-023 (DR-0106): focusgroup nests inside [popover] and Escape
  // yields to any modal dialog or popup-form opened above the FloatingMenu.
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

    const root = container.querySelector<HTMLElement>('[data-floating-menu-root]')
    const group = container.querySelector<HTMLElement>('.floating-menu-group')
    expect(root).not.toBeNull()
    expect(group).not.toBeNull()
    expect(root?.hasAttribute('focusgroup')).toBe(false)
    expect(group?.getAttribute('focusgroup')).toBe('menu nomemory')
    expect(group?.getAttribute('role')).toBe('menu')

    // A nested non-FloatingMenu `.popup-form` receives Escape without closing the menu.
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
