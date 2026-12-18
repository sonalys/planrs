import { afterEach, describe, expect, it, vi } from 'vitest'
import { hideDragPreview } from './dragPreview'
import { setDragPreview } from './dragImage'

function dragEvent(
  dataTransfer: DataTransfer | null,
  x = 40,
  y = 30,
): DragEvent {
  const event = new Event('dragstart', { cancelable: true })
  Object.defineProperties(event, {
    dataTransfer: { value: dataTransfer },
    clientX: { value: x },
    clientY: { value: y },
  })
  return event as DragEvent
}

function transfer(): {
  dataTransfer: DataTransfer
  setDragImage: ReturnType<typeof vi.fn>
} {
  const setDragImage = vi.fn()
  return {
    dataTransfer: { setDragImage } as unknown as DataTransfer,
    setDragImage,
  }
}

function element(): HTMLElement {
  const node = document.createElement('section')
  node.textContent = 'Drag me'
  node.getBoundingClientRect = () =>
    ({ left: 10, top: 20, width: 200, height: 100 }) as DOMRect
  return node
}

function frame(): HTMLElement | null {
  return document.querySelector<HTMLElement>('.drag-preview')
}

describe('setDragPreview', () => {
  afterEach(() => {
    hideDragPreview()
    document.body.classList.remove('touch-dragging')
    document.body.replaceChildren()
  })
  it('renders the element as a floating preview and drops the native image', () => {
    const { dataTransfer, setDragImage } = transfer()
    const node = element()

    expect(setDragPreview(dragEvent(dataTransfer, 40, 30), node)).toBe(true)

    expect(frame()?.style.left).toBe('10px')
    expect(frame()?.style.top).toBe('20px')
    expect(frame()?.textContent).toBe('Drag me')
    expect(setDragImage).toHaveBeenCalledTimes(1)
    const [image, x, y] = setDragImage.mock.calls[0] ?? []
    expect(image).toBeInstanceOf(HTMLImageElement)
    expect(document.body.contains(image as Node)).toBe(true)
    expect(x).toBe(0)
    expect(y).toBe(0)
  })

  it('uses a table row as the preview for row drags', () => {
    const { dataTransfer } = transfer()
    const row = document.createElement('tr')
    row.getBoundingClientRect = () =>
      ({ left: 100, top: 50, width: 300, height: 40 }) as DOMRect

    expect(setDragPreview(dragEvent(dataTransfer, 120, 60), row)).toBe(true)

    expect(frame()?.style.left).toBe('100px')
    expect(frame()?.style.top).toBe('50px')
    expect(document.querySelector('.drag-preview-surface')?.tagName).toBe(
      'TABLE',
    )
  })

  it('uses only the dragged table header cell as the preview for column drags', () => {
    const { dataTransfer } = transfer()
    const table = document.createElement('table')
    table.className = 'data-table'
    const head = document.createElement('thead')
    const row = document.createElement('tr')
    const first = document.createElement('th')
    first.className = 'dragging'
    first.textContent = 'Status'
    const resizer = document.createElement('button')
    resizer.className = 'table-column-resizer'
    first.append(resizer)
    const second = document.createElement('th')
    second.textContent = 'Owner'
    row.append(first, second)
    head.append(row)
    table.append(head)
    document.body.append(table)
    first.getBoundingClientRect = () =>
      ({ left: 80, top: 40, width: 140, height: 32 }) as DOMRect

    expect(setDragPreview(dragEvent(dataTransfer, 110, 52), first)).toBe(true)

    expect(frame()?.style.left).toBe('80px')
    expect(frame()?.style.top).toBe('40px')
    expect(frame()?.style.width).toBe('140px')
    const preview = document.querySelector('.drag-preview-surface')
    expect(preview?.tagName).toBe('TABLE')
    expect(preview?.querySelectorAll('th')).toHaveLength(1)
    expect(preview?.querySelector('th')?.textContent).toBe('Status')
    expect(preview?.querySelector('th')?.classList.contains('dragging')).toBe(
      false,
    )
    expect(preview?.querySelector('.table-column-resizer')).toBeNull()
  })

  it('renders a floating preview for synthetic touch drags', () => {
    document.body.classList.add('touch-dragging')
    const { dataTransfer, setDragImage } = transfer()
    const node = element()

    expect(setDragPreview(dragEvent(dataTransfer, 40, 30), node)).toBe(true)

    expect(frame()).not.toBeNull()
    expect(setDragImage).toHaveBeenCalledWith(
      expect.any(HTMLImageElement),
      0,
      0,
    )
  })

  it('falls back when the drag cannot replace the native image', () => {
    const node = element()

    expect(setDragPreview(dragEvent(null), node)).toBe(false)
    expect(setDragPreview(dragEvent(null), null)).toBe(false)
    expect(setDragPreview(dragEvent({} as DataTransfer), node)).toBe(false)
    expect(frame()).toBeNull()
  })

  it('swallows a rejected image instead of breaking the drag', () => {
    const setDragImage = vi.fn(() => {
      throw new Error('not allowed')
    })
    const dataTransfer = { setDragImage } as unknown as DataTransfer

    expect(setDragPreview(dragEvent(dataTransfer), element())).toBe(false)
    expect(frame()).toBeNull()
  })
})
