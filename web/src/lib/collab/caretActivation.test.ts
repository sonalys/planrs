import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  CARET_ACTIVATED_EVENT,
  caretPublishingAllowed,
  installCaretActivationGuard,
} from './caretActivation'

/*
 * Requirements: a touch or pen swipe over page text must not publish focused
 * section awareness or a caret. A tap, a native text selection, or a keyboard
 * interaction counts as deliberate activation. FR-PRESENCE-004.
 */

function pointerEvent(
  type: string,
  {
    pointerType = 'touch',
    pointerId = 1,
    clientX = 0,
    clientY = 0,
  }: {
    pointerType?: string
    pointerId?: number
    clientX?: number
    clientY?: number
  } = {},
): PointerEvent {
  const event = new Event(type, { bubbles: true, cancelable: true })
  Object.defineProperties(event, {
    pointerType: { value: pointerType },
    pointerId: { value: pointerId },
    clientX: { value: clientX },
    clientY: { value: clientY },
  })
  return event as PointerEvent
}

function press(
  pointerType: string,
  pointerId: number,
  x: number,
  y: number,
): void {
  document.dispatchEvent(
    pointerEvent('pointerdown', {
      pointerType,
      pointerId,
      clientX: x,
      clientY: y,
    }),
  )
}

function move(pointerId: number, x: number, y: number): void {
  document.dispatchEvent(
    pointerEvent('pointermove', { pointerId, clientX: x, clientY: y }),
  )
}

function release(pointerId: number, x: number, y: number): void {
  document.dispatchEvent(
    pointerEvent('pointerup', { pointerId, clientX: x, clientY: y }),
  )
}

function cancel(pointerId: number): void {
  document.dispatchEvent(pointerEvent('pointercancel', { pointerId }))
}

let uninstall: (() => void) | null = null

afterEach(() => {
  uninstall?.()
  uninstall = null
  window.getSelection()?.removeAllRanges()
  document.body.replaceChildren()
})

describe('caret activation guard', () => {
  it('allows publishing without an installed guard', () => {
    expect(caretPublishingAllowed()).toBe(true)
  })

  it('suppresses a touch gesture until it ends as a tap', () => {
    uninstall = installCaretActivationGuard()
    const activated = vi.fn()
    document.addEventListener(CARET_ACTIVATED_EVENT, activated)

    press('touch', 1, 10, 10)
    expect(caretPublishingAllowed()).toBe(false)

    release(1, 10, 10)
    expect(caretPublishingAllowed()).toBe(true)
    expect(activated).toHaveBeenCalledTimes(1)
  })

  it('keeps suppression after a scroll and clears it on the next tap', () => {
    uninstall = installCaretActivationGuard()

    press('touch', 1, 10, 10)
    move(1, 10, 90)
    release(1, 10, 90)
    expect(caretPublishingAllowed()).toBe(false)

    press('touch', 2, 40, 40)
    release(2, 40, 40)
    expect(caretPublishingAllowed()).toBe(true)
  })

  it('treats a pen press like a touch press', () => {
    uninstall = installCaretActivationGuard()

    press('pen', 1, 10, 10)
    expect(caretPublishingAllowed()).toBe(false)

    release(1, 10, 10)
    expect(caretPublishingAllowed()).toBe(true)
  })

  it('activates when the gesture expands a native text selection', () => {
    const text = document.createTextNode('selectable text')
    document.body.appendChild(text)
    uninstall = installCaretActivationGuard()

    press('touch', 1, 10, 10)
    const range = document.createRange()
    range.setStart(text, 0)
    range.setEnd(text, 5)
    window.getSelection()?.addRange(range)
    document.dispatchEvent(new Event('selectionchange'))

    expect(caretPublishingAllowed()).toBe(true)
  })

  it('activates when the cancelled gesture becomes a native selection', () => {
    const text = document.createTextNode('selectable text')
    document.body.appendChild(text)
    uninstall = installCaretActivationGuard()

    press('touch', 1, 10, 10)
    cancel(1)
    expect(caretPublishingAllowed()).toBe(false)

    const range = document.createRange()
    range.setStart(text, 0)
    range.setEnd(text, 5)
    window.getSelection()?.addRange(range)
    document.dispatchEvent(new Event('selectionchange'))

    expect(caretPublishingAllowed()).toBe(true)
  })

  it('activates on keyboard input in a text target after a touch scroll', () => {
    const input = document.createElement('input')
    document.body.appendChild(input)
    uninstall = installCaretActivationGuard()

    press('touch', 1, 10, 10)
    move(1, 10, 90)
    release(1, 10, 90)
    expect(caretPublishingAllowed()).toBe(false)

    input.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'a', bubbles: true }),
    )
    expect(caretPublishingAllowed()).toBe(true)
  })

  it('ignores keyboard input outside a text target', () => {
    uninstall = installCaretActivationGuard()

    press('touch', 1, 10, 10)
    move(1, 10, 90)
    release(1, 10, 90)
    expect(caretPublishingAllowed()).toBe(false)

    document.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
    )
    expect(caretPublishingAllowed()).toBe(false)
  })

  it('lets a mouse press clear touch suppression', () => {
    uninstall = installCaretActivationGuard()

    press('touch', 1, 10, 10)
    move(1, 10, 90)
    release(1, 10, 90)
    expect(caretPublishingAllowed()).toBe(false)

    press('mouse', 2, 20, 20)
    expect(caretPublishingAllowed()).toBe(true)
  })

  it('restores publishing when the guard is removed', () => {
    const cleanup = installCaretActivationGuard()
    press('touch', 1, 10, 10)
    expect(caretPublishingAllowed()).toBe(false)

    cleanup()
    expect(caretPublishingAllowed()).toBe(true)
  })
})
