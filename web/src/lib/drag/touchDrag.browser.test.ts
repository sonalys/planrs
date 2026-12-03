import { afterEach, describe, expect, it } from 'vitest'
import { installTouchDrag } from './touchDrag'

function pointer(
  type: string,
  x: number,
  y: number,
  pointerType = 'touch',
): PointerEvent {
  return new PointerEvent(type, {
    bubbles: true,
    cancelable: true,
    pointerId: 1,
    pointerType,
    button: 0,
    clientX: x,
    clientY: y,
  })
}

function stubHitTest(
  cleanups: Array<() => void>,
  ...elements: Element[]
): void {
  const original = document.elementsFromPoint
  document.elementsFromPoint = () => elements
  cleanups.push(() => {
    document.elementsFromPoint = original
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

    cleanups.push(installTouchDrag())
    stubHitTest(cleanups, target)

    handle.dispatchEvent(pointer('pointerdown', 10, 10))
    document.dispatchEvent(pointer('pointermove', 10, 20))
    expect(document.querySelector('.drag-preview')).not.toBeNull()
    document.dispatchEvent(pointer('pointerup', 10, 20))

    expect(events).toEqual(['start:true', 'over', 'drop', 'end'])
    expect(document.querySelector('.drag-preview')).toBeNull()
  })

  // FR-TABLE-001, FR-DRAG-008
  it('takes over a mouse drag for a table row handle in a scroll gutter', () => {
    const wrap = document.createElement('div')
    wrap.className = 'data-table-wrap'
    const table = document.createElement('table')
    table.className = 'data-table'
    const body = document.createElement('tbody')
    const row = document.createElement('tr')
    row.dataset.tableRowRef = 'row-1'
    const cell = document.createElement('td')
    cell.className = 'table-tools-cell'
    const handle = document.createElement('button')
    handle.className = 'table-row-drag table-row-drag-outside'
    handle.draggable = true
    handle.dataset.touchDrag = 'immediate'
    handle.dataset.mouseDragFallback = ''
    cell.append(handle)
    row.append(cell)
    body.append(row)
    table.append(body)
    wrap.append(table)
    const events: string[] = []
    handle.addEventListener('dragstart', (event) => {
      events.push('start')
      event.dataTransfer?.setData('text/plain', 'row')
    })
    handle.addEventListener('dragend', () => events.push('end'))
    row.addEventListener('dragover', (event) => {
      event.preventDefault()
      events.push('over')
    })
    row.addEventListener('drop', (event) => {
      event.preventDefault()
      events.push('drop')
    })
    document.body.append(wrap)

    cleanups.push(installTouchDrag())
    stubHitTest(cleanups, row)

    handle.dispatchEvent(pointer('pointerdown', 10, 10, 'mouse'))
    document.dispatchEvent(pointer('pointermove', 10, 20, 'mouse'))
    document.dispatchEvent(pointer('pointerup', 10, 20, 'mouse'))

    expect(events).toEqual(['start', 'over', 'drop', 'end'])
  })

  // FR-DRAG-018
  it('cancels a mouse drag on Escape without a drop', () => {
    const handle = document.createElement('button')
    handle.draggable = true
    handle.dataset.touchDrag = 'immediate'
    handle.dataset.mouseDragFallback = ''
    const target = document.createElement('div')
    const events: string[] = []
    handle.addEventListener('dragstart', () => events.push('start'))
    handle.addEventListener('dragend', () => events.push('end'))
    target.addEventListener('dragover', (event) => {
      event.preventDefault()
      events.push('over')
    })
    target.addEventListener('drop', (event) => {
      event.preventDefault()
      events.push('drop')
    })
    const keys: string[] = []
    target.addEventListener('keydown', (event) => keys.push(event.key))
    document.body.append(handle, target)

    cleanups.push(installTouchDrag())
    stubHitTest(cleanups, target)

    handle.dispatchEvent(pointer('pointerdown', 10, 10, 'mouse'))
    document.dispatchEvent(pointer('pointermove', 10, 20, 'mouse'))
    expect(document.querySelector('.drag-preview')).not.toBeNull()
    const press = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    })
    target.dispatchEvent(press)

    // The drag is over: no preview, and the key went no further.
    expect(press.defaultPrevented).toBe(true)
    expect(keys).toEqual([])
    expect(document.querySelector('.drag-preview')).toBeNull()
    expect(document.body.classList.contains('touch-dragging')).toBe(false)
    expect(events).toEqual(['start', 'over', 'end'])

    // Moving and lifting the button afterwards drops nothing.
    document.dispatchEvent(pointer('pointermove', 10, 30, 'mouse'))
    document.dispatchEvent(pointer('pointerup', 10, 30, 'mouse'))
    expect(events).toEqual(['start', 'over', 'end'])

    // With no drag, Escape is left to the page.
    const later = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    })
    target.dispatchEvent(later)
    expect(later.defaultPrevented).toBe(false)
    expect(keys).toEqual(['Escape'])
  })

  // FR-DRAG-008
  it('starts an explicit grip inside the editable page flow', () => {
    const editor = document.createElement('div')
    editor.contentEditable = 'true'
    const frame = document.createElement('div')
    frame.className = 'page-section-widget-frame'
    const handle = document.createElement('button')
    handle.draggable = true
    handle.dataset.touchDrag = 'immediate'
    frame.append(handle)
    editor.append(frame)
    const target = document.createElement('div')
    const events: string[] = []
    handle.addEventListener('dragstart', () => events.push('start'))
    handle.addEventListener('dragend', () => events.push('end'))
    target.addEventListener('dragover', (event) => {
      event.preventDefault()
      events.push('over')
    })
    target.addEventListener('drop', (event) => {
      event.preventDefault()
      events.push('drop')
    })
    document.body.append(editor, target)

    cleanups.push(installTouchDrag())
    stubHitTest(cleanups, target)

    handle.dispatchEvent(pointer('pointerdown', 10, 10))
    document.dispatchEvent(pointer('pointermove', 10, 20))
    document.dispatchEvent(pointer('pointerup', 10, 20))

    expect(events).toEqual(['start', 'over', 'drop', 'end'])
  })
})
