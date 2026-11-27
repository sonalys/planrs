import { afterEach, describe, expect, it, vi } from 'vitest'
import { installTouchDrag } from './touchDrag'

function pointerEvent(type: string, x: number, y: number): PointerEvent {
  const event = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    button: 0,
    clientX: x,
    clientY: y,
  })
  Object.defineProperties(event, {
    pointerId: { value: 1 },
    pointerType: { value: 'touch' },
  })
  return event as PointerEvent
}

describe('installTouchDrag', () => {
  const cleanups: Array<() => void> = []

  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) cleanup()
    document.body.replaceChildren()
    vi.useRealTimers()
  })

  it('drives the existing HTML5 drag handlers from a touch pointer', () => {
    const handle = document.createElement('button')
    handle.draggable = true
    handle.dataset.touchDrag = 'immediate'
    const target = document.createElement('div')
    const events: string[] = []
    handle.addEventListener('dragstart', () => events.push('dragstart'))
    handle.addEventListener('dragend', () => events.push('dragend'))
    target.addEventListener('dragover', (event) => {
      event.preventDefault()
      events.push('dragover')
    })
    target.addEventListener('drop', (event) => {
      event.preventDefault()
      events.push('drop')
    })
    document.body.append(handle, target)

    const originalElementFromPoint = document.elementFromPoint
    document.elementFromPoint = () => target
    cleanups.push(installTouchDrag())
    cleanups.push(() => {
      document.elementFromPoint = originalElementFromPoint
    })

    handle.dispatchEvent(pointerEvent('pointerdown', 10, 10))
    document.dispatchEvent(pointerEvent('pointermove', 10, 20))
    document.dispatchEvent(pointerEvent('pointerup', 10, 20))

    expect(events).toEqual(['dragstart', 'dragover', 'drop', 'dragend'])
  })

  it('ignores a touch that moves before the long press starts', () => {
    vi.useFakeTimers()
    const handle = document.createElement('div')
    handle.draggable = true
    const dragStart = vi.fn()
    handle.addEventListener('dragstart', dragStart)
    document.body.append(handle)
    cleanups.push(installTouchDrag())

    handle.dispatchEvent(pointerEvent('pointerdown', 10, 10))
    document.dispatchEvent(pointerEvent('pointermove', 10, 40))
    vi.runAllTimers()

    expect(dragStart).not.toHaveBeenCalled()
  })

  it('starts a long-press drag only after the finger moves', () => {
    vi.useFakeTimers()
    const handle = document.createElement('div')
    handle.draggable = true
    const dragStart = vi.fn()
    handle.addEventListener('dragstart', dragStart)
    document.body.append(handle)
    cleanups.push(installTouchDrag())

    handle.dispatchEvent(pointerEvent('pointerdown', 10, 10))
    vi.advanceTimersByTime(320)
    document.dispatchEvent(pointerEvent('pointerup', 10, 10))
    expect(dragStart).not.toHaveBeenCalled()

    handle.dispatchEvent(pointerEvent('pointerdown', 10, 10))
    vi.advanceTimersByTime(320)
    document.dispatchEvent(pointerEvent('pointermove', 10, 20))
    expect(dragStart).toHaveBeenCalledOnce()
    document.dispatchEvent(pointerEvent('pointerup', 10, 20))
  })

  it('does not drop onto the drag source itself', () => {
    const handle = document.createElement('div')
    handle.draggable = true
    handle.dataset.touchDrag = 'immediate'
    const target = document.createElement('span')
    handle.append(target)
    const dragOver = vi.fn((event: Event) => event.preventDefault())
    handle.addEventListener('dragover', dragOver)
    document.body.append(handle)

    const originalElementFromPoint = document.elementFromPoint
    document.elementFromPoint = () => target
    cleanups.push(installTouchDrag())
    cleanups.push(() => {
      document.elementFromPoint = originalElementFromPoint
    })

    handle.dispatchEvent(pointerEvent('pointerdown', 10, 10))
    document.dispatchEvent(pointerEvent('pointermove', 10, 20))
    document.dispatchEvent(pointerEvent('pointerup', 10, 20))

    expect(dragOver).not.toHaveBeenCalled()
  })
})
