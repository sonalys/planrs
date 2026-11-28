import { afterEach, describe, expect, it } from 'vitest'
import {
  hasDragPreview,
  hideDragPreview,
  moveDragPreview,
  showDragPreview,
} from './dragPreview'

function sized(
  element: HTMLElement,
  rect: Partial<DOMRect> = {},
): HTMLElement {
  element.getBoundingClientRect = () =>
    ({
      left: 100,
      top: 50,
      width: 200,
      height: 100,
      ...rect,
    }) as DOMRect
  return element
}

function dragEvent(type: string, x: number, y: number): Event {
  const event = new Event(type, { cancelable: true })
  Object.defineProperties(event, {
    clientX: { value: x },
    clientY: { value: y },
  })
  return event
}

function frame(): HTMLElement | null {
  return document.querySelector<HTMLElement>('.drag-preview')
}

function surface(): HTMLElement | null {
  return document.querySelector<HTMLElement>('.drag-preview-surface')
}

describe('drag preview', () => {
  afterEach(() => {
    hideDragPreview()
    document.body.replaceChildren()
  })

  // FR-DRAG-012
  it('clones the dragged surface under the pointer', () => {
    const source = sized(document.createElement('section'))
    source.textContent = 'Drag me'
    document.body.append(source)

    showDragPreview(source, 150, 80)

    const preview = frame()
    expect(preview).not.toBeNull()
    expect(preview?.style.left).toBe('100px')
    expect(preview?.style.top).toBe('50px')
    expect(preview?.style.width).toBe('200px')
    expect(preview?.style.height).toBe('100px')
    expect(preview?.getAttribute('aria-hidden')).toBe('true')
    expect(surface()?.textContent).toBe('Drag me')
  })

  it('follows the pointer and is removed when hidden', () => {
    const source = sized(document.createElement('section'))
    document.body.append(source)

    showDragPreview(source, 150, 80)
    moveDragPreview(200, 130)

    expect(frame()?.style.left).toBe('150px')
    expect(frame()?.style.top).toBe('100px')

    hideDragPreview()
    expect(hasDragPreview()).toBe(false)
    expect(frame()).toBeNull()
  })

  it('wraps a table row so its columns keep their layout', () => {
    const table = document.createElement('table')
    table.className = 'data-table'
    const body = document.createElement('tbody')
    const row = sized(document.createElement('tr'))
    body.append(row)
    table.append(body)
    document.body.append(table)

    showDragPreview(row, 110, 60)

    expect(surface()?.tagName).toBe('TABLE')
    expect(surface()?.classList.contains('data-table')).toBe(true)
    expect(surface()?.querySelector('tr')).not.toBeNull()
  })

  // FR-DRAG-014
  it('keeps a grab point that starts outside the surface attached', () => {
    const source = sized(document.createElement('section'))
    document.body.append(source)

    showDragPreview(source, 20, 10)

    expect(frame()?.style.left).toBe('20px')
    expect(frame()?.style.top).toBe('10px')
  })

  // FR-DRAG-015
  it('clips a tall surface around the grab point', () => {
    const source = sized(document.createElement('section'), { height: 4000 })
    document.body.append(source)

    showDragPreview(source, 150, 2050)

    const limit = window.innerHeight * 0.6
    const anchorY = limit - 40
    expect(Number.parseFloat(frame()?.style.height ?? '')).toBeCloseTo(
      limit,
      3,
    )
    expect(Number.parseFloat(frame()?.style.top ?? '')).toBeCloseTo(
      2050 - anchorY,
      3,
    )
    expect(Number.parseFloat(surface()?.style.top ?? '')).toBeCloseTo(
      -(2000 - anchorY),
      3,
    )
  })

  it('drops ids and drag wiring from the clone', () => {
    const source = sized(document.createElement('section'))
    source.id = 'source'
    const child = document.createElement('button')
    child.id = 'child'
    child.draggable = true
    child.dataset.touchDrag = 'immediate'
    child.dataset.dropProxy = ''
    source.append(child)
    document.body.append(source)

    showDragPreview(source, 150, 80)

    expect(surface()?.id).toBe('')
    expect(surface()?.querySelector('[id]')).toBeNull()
    expect(surface()?.querySelector('[draggable]')).toBeNull()
    expect(surface()?.querySelector('[data-drop-proxy]')).toBeNull()
    expect(surface()?.querySelector('[data-touch-drag]')).toBeNull()
  })

  it('follows native drag events and clears on dragend', () => {
    const source = sized(document.createElement('section'))
    document.body.append(source)

    showDragPreview(source, 150, 80)
    document.dispatchEvent(dragEvent('dragover', 260, 140))

    expect(frame()?.style.left).toBe('210px')
    expect(frame()?.style.top).toBe('110px')

    document.dispatchEvent(dragEvent('dragend', 0, 0))
    expect(hasDragPreview()).toBe(false)
    expect(frame()).toBeNull()
  })
})
