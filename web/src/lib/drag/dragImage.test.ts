import { afterEach, describe, expect, it, vi } from 'vitest'
import { setDragPreview } from './dragImage'
import { hideTouchPreview } from './touchPreview'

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
  node.getBoundingClientRect = () =>
    ({ left: 10, top: 20 } as DOMRect)
  return node
}

describe('setDragPreview', () => {
  afterEach(() => {
    hideTouchPreview()
    document.body.classList.remove('touch-dragging')
    document.body.replaceChildren()
  })

  it('uses the element as the preview anchored at the pointer', () => {
    const { dataTransfer, setDragImage } = transfer()
    const node = element()

    expect(setDragPreview(dragEvent(dataTransfer, 40, 30), node)).toBe(true)

    expect(setDragImage).toHaveBeenCalledWith(node, 30, 10)
  })

  it('uses a table row as the preview for row drags', () => {
    const { dataTransfer, setDragImage } = transfer()
    const row = document.createElement('tr')
    row.getBoundingClientRect = () =>
      ({ left: 100, top: 50 } as DOMRect)

    expect(setDragPreview(dragEvent(dataTransfer, 120, 60), row)).toBe(true)

    expect(setDragImage).toHaveBeenCalledWith(row, 20, 10)
  })

  it('renders a floating preview for synthetic touch drags', () => {
    document.body.classList.add('touch-dragging')
    const { dataTransfer, setDragImage } = transfer()
    const node = element()

    expect(setDragPreview(dragEvent(dataTransfer, 40, 30), node)).toBe(true)

    expect(setDragImage).not.toHaveBeenCalled()
    expect(document.querySelector('.touch-drag-preview')).not.toBeNull()
  })

  it('falls back when the browser cannot use a preview', () => {
    const { dataTransfer } = transfer()

    expect(setDragPreview(dragEvent(null), element())).toBe(false)
    expect(setDragPreview(dragEvent(dataTransfer), null)).toBe(false)
    expect(setDragPreview(dragEvent({} as DataTransfer), element())).toBe(
      false,
    )
  })

  it('swallows a rejected preview instead of breaking the drag', () => {
    const setDragImage = vi.fn(() => {
      throw new Error('not allowed')
    })
    const dataTransfer = { setDragImage } as unknown as DataTransfer

    expect(setDragPreview(dragEvent(dataTransfer), element())).toBe(false)
  })
})
