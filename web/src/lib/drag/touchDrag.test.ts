import { afterEach, describe, expect, it, vi } from 'vitest'
import { installTouchDrag } from './touchDrag'
import { hideTouchPreview } from './touchPreview'

function pointerEvent(
  type: string,
  x: number,
  y: number,
  pointerType = 'touch',
): PointerEvent {
  const event = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    button: 0,
    clientX: x,
    clientY: y,
  })
  Object.defineProperties(event, {
    pointerId: { value: 1 },
    pointerType: { value: pointerType },
  })
  return event as PointerEvent
}

describe('installTouchDrag', () => {
  const cleanups: Array<() => void> = []

  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) cleanup()
    hideTouchPreview()
    document.body.replaceChildren()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  // FR-DRAG-006, FR-DRAG-008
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

  // FR-DRAG-012
  it('shows a floating preview that follows the touch pointer', () => {
    const handle = document.createElement('div')
    handle.draggable = true
    handle.dataset.touchDrag = 'immediate'
    document.body.append(handle)
    const originalElementFromPoint = document.elementFromPoint
    document.elementFromPoint = () => document.body
    cleanups.push(installTouchDrag())
    cleanups.push(() => {
      document.elementFromPoint = originalElementFromPoint
    })

    handle.dispatchEvent(pointerEvent('pointerdown', 10, 10))
    document.dispatchEvent(pointerEvent('pointermove', 24, 36))

    const preview = document.querySelector<HTMLElement>('.touch-drag-preview')
    expect(preview).not.toBeNull()
    expect(preview?.style.left).toBe('24px')
    expect(preview?.style.top).toBe('36px')

    document.dispatchEvent(pointerEvent('pointerup', 24, 36))
    expect(document.querySelector('.touch-drag-preview')).toBeNull()
  })

  // FR-DRAG-002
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

  // FR-DRAG-001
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

  // FR-DRAG-001
  it('starts a hold drag from inside an editor', () => {
    vi.useFakeTimers()
    const row = document.createElement('div')
    row.dataset.touchDrag = 'hold'
    const editor = document.createElement('div')
    editor.contentEditable = 'true'
    row.append(editor)
    document.body.append(row)
    const dragStart = vi.fn()
    row.addEventListener('dragstart', dragStart)

    const originalElementFromPoint = document.elementFromPoint
    document.elementFromPoint = () => document.body
    cleanups.push(installTouchDrag())
    cleanups.push(() => {
      document.elementFromPoint = originalElementFromPoint
    })

    editor.dispatchEvent(pointerEvent('pointerdown', 10, 10))
    vi.advanceTimersByTime(320)
    expect(dragStart).not.toHaveBeenCalled()

    document.dispatchEvent(pointerEvent('pointermove', 10, 20))
    expect(dragStart).toHaveBeenCalledOnce()

    document.dispatchEvent(pointerEvent('pointerup', 10, 20))
  })

  // FR-DRAG-003
  it('starts a hold drag from a pen pointer', () => {
    vi.useFakeTimers()
    const row = document.createElement('div')
    row.dataset.touchDrag = 'hold'
    document.body.append(row)
    const dragStart = vi.fn()
    row.addEventListener('dragstart', dragStart)
    cleanups.push(installTouchDrag())

    row.dispatchEvent(pointerEvent('pointerdown', 10, 10, 'pen'))
    vi.advanceTimersByTime(320)
    document.dispatchEvent(pointerEvent('pointermove', 10, 20, 'pen'))

    expect(dragStart).toHaveBeenCalledOnce()
    document.dispatchEvent(pointerEvent('pointerup', 10, 20, 'pen'))
  })

  // FR-DRAG-004
  it('starts an immediate drag from a pen pointer', () => {
    const handle = document.createElement('div')
    handle.dataset.touchDrag = 'immediate'
    document.body.append(handle)
    const dragStart = vi.fn()
    handle.addEventListener('dragstart', dragStart)
    cleanups.push(installTouchDrag())

    handle.dispatchEvent(pointerEvent('pointerdown', 10, 10, 'pen'))
    document.dispatchEvent(pointerEvent('pointermove', 10, 20, 'pen'))
    expect(dragStart).toHaveBeenCalledOnce()
    document.dispatchEvent(pointerEvent('pointerup', 10, 20, 'pen'))
  })

  // FR-DRAG-005
  it('does not start a synthetic drag from a mouse pointer', () => {
    const handle = document.createElement('div')
    handle.dataset.touchDrag = 'immediate'
    document.body.append(handle)
    const dragStart = vi.fn()
    handle.addEventListener('dragstart', dragStart)
    cleanups.push(installTouchDrag())

    handle.dispatchEvent(pointerEvent('pointerdown', 10, 10, 'mouse'))
    document.dispatchEvent(pointerEvent('pointermove', 10, 20, 'mouse'))

    expect(dragStart).not.toHaveBeenCalled()
  })

  // FR-DRAG-007
  it('does not start a hold drag from an ignored control', () => {
    vi.useFakeTimers()
    const row = document.createElement('div')
    row.dataset.touchDrag = 'hold'
    const remove = document.createElement('button')
    remove.dataset.touchDragIgnore = ''
    row.append(remove)
    document.body.append(row)
    const dragStart = vi.fn()
    row.addEventListener('dragstart', dragStart)
    cleanups.push(installTouchDrag())

    remove.dispatchEvent(pointerEvent('pointerdown', 10, 10))
    vi.advanceTimersByTime(320)
    document.dispatchEvent(pointerEvent('pointermove', 10, 20))

    expect(dragStart).not.toHaveBeenCalled()
  })

  // FR-DRAG-009
  it('auto-scrolls a drag container when the pointer rests near an edge', () => {
    const scroller = document.createElement('div')
    scroller.style.overflowY = 'auto'
    Object.defineProperty(scroller, 'clientHeight', { value: 100 })
    Object.defineProperty(scroller, 'scrollHeight', { value: 500 })
    scroller.getBoundingClientRect = () =>
      ({
        top: 0,
        bottom: 100,
        left: 0,
        right: 100,
        width: 100,
        height: 100,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect
    const handle = document.createElement('div')
    handle.draggable = true
    handle.dataset.touchDrag = 'immediate'
    scroller.append(handle)
    document.body.append(scroller)

    const frames: FrameRequestCallback[] = []
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      frames.push(callback)
      return frames.length
    })
    const cancel = vi.fn()
    vi.stubGlobal('cancelAnimationFrame', cancel)

    const originalElementFromPoint = document.elementFromPoint
    document.elementFromPoint = () => document.body
    cleanups.push(installTouchDrag())
    cleanups.push(() => {
      document.elementFromPoint = originalElementFromPoint
    })

    handle.dispatchEvent(pointerEvent('pointerdown', 10, 95))
    document.dispatchEvent(pointerEvent('pointermove', 10, 95))

    expect(frames).toHaveLength(1)
    frames.shift()?.(0)
    expect(scroller.scrollTop).toBeGreaterThan(0)

    document.dispatchEvent(pointerEvent('pointerup', 10, 95))
    expect(cancel).toHaveBeenCalled()
  })

  // FR-DRAG-010
  it('suppresses the click that follows a completed drag', () => {
    const handle = document.createElement('div')
    handle.dataset.touchDrag = 'immediate'
    const child = document.createElement('button')
    handle.append(child)
    document.body.append(handle)
    cleanups.push(installTouchDrag())

    handle.dispatchEvent(pointerEvent('pointerdown', 10, 10))
    document.dispatchEvent(pointerEvent('pointerup', 10, 10))
    const click = new MouseEvent('click', { bubbles: true, cancelable: true })
    child.dispatchEvent(click)

    expect(click.defaultPrevented).toBe(true)
  })

  // FR-DRAG-011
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
