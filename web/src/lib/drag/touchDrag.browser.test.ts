import { afterEach, describe, expect, it } from 'vitest'
import { installTouchDrag } from './touchDrag'

function pointer(
  type: string,
  x: number,
  y: number,
): PointerEvent {
  return new PointerEvent(type, {
    bubbles: true,
    cancelable: true,
    pointerId: 1,
    pointerType: 'touch',
    button: 0,
    clientX: x,
    clientY: y,
  })
}

describe('touch drag', () => {
  const cleanups: Array<() => void> = []

  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) cleanup()
    document.body.replaceChildren()
  })

  // FR-DRAG-008
  it('replays touch pointers as real drag events', () => {
    const handle = document.createElement('button')
    handle.draggable = true
    handle.dataset.touchDrag = 'immediate'
    const target = document.createElement('div')
    const events: string[] = []
    handle.addEventListener('dragstart', (event) => {
      events.push(`start:${event.dataTransfer !== null}`)
      event.dataTransfer?.setData('text/plain', 'handle')
    })
    handle.addEventListener('dragend', () => events.push('end'))
    target.addEventListener('dragover', (event) => {
      event.preventDefault()
      events.push('over')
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

    handle.dispatchEvent(pointer('pointerdown', 10, 10))
    document.dispatchEvent(pointer('pointermove', 10, 20))
    expect(document.querySelector('.touch-drag-preview')).not.toBeNull()
    document.dispatchEvent(pointer('pointerup', 10, 20))

    expect(events).toEqual(['start:true', 'over', 'drop', 'end'])
    expect(document.querySelector('.touch-drag-preview')).toBeNull()
  })
})
