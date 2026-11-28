import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  beginInternalDrag,
  endInternalDrag,
  INTERNAL_DRAG_BODY_CLASS,
  INTERNAL_DRAG_MIME,
  isInternalDrag,
  suppressInternalDrag,
} from './internalDrag'

function transfer(types: string[] = []): {
  dataTransfer: DataTransfer
  setData: ReturnType<typeof vi.fn>
} {
  const setData = vi.fn()
  const dataTransfer = {
    types,
    effectAllowed: 'none',
    setData,
  } as unknown as DataTransfer
  return { dataTransfer, setData }
}

function dragEvent(dataTransfer: DataTransfer | null): DragEvent {
  const event = new Event('drop', { bubbles: true, cancelable: true })
  Object.defineProperty(event, 'dataTransfer', { value: dataTransfer })
  return event as DragEvent
}

afterEach(() => endInternalDrag())

describe('internal drags', () => {
  it('marks the transfer as an internal move', () => {
    const { dataTransfer, setData } = transfer()

    beginInternalDrag(dataTransfer)

    expect(dataTransfer.effectAllowed).toBe('move')
    expect(setData).toHaveBeenCalledWith(INTERNAL_DRAG_MIME, '1')
    expect(isInternalDrag(dataTransfer)).toBe(true)
  })

  it('recognizes the marker by MIME type after the drag ends', () => {
    endInternalDrag()
    const { dataTransfer } = transfer([INTERNAL_DRAG_MIME])

    expect(isInternalDrag(dataTransfer)).toBe(true)
    expect(isInternalDrag(transfer(['text/plain']).dataTransfer)).toBe(false)
    expect(isInternalDrag(null)).toBe(false)
  })

  it('keeps the active flag until the drag ends', () => {
    beginInternalDrag(null)
    expect(isInternalDrag(null)).toBe(true)

    endInternalDrag()
    expect(isInternalDrag(null)).toBe(false)
  })

  it('marks the document while a reorder drag is active', () => {
    beginInternalDrag(null)
    expect(document.body).toHaveClass(INTERNAL_DRAG_BODY_CLASS)

    endInternalDrag()
    expect(document.body).not.toHaveClass(INTERNAL_DRAG_BODY_CLASS)
  })

  it('prevents the default drop for internal drags only', () => {
    beginInternalDrag(null)
    const internal = dragEvent(null)
    expect(suppressInternalDrag(internal)).toBe(true)
    expect(internal.defaultPrevented).toBe(true)

    endInternalDrag()
    const external = dragEvent(null)
    expect(suppressInternalDrag(external)).toBe(false)
    expect(external.defaultPrevented).toBe(false)
  })
})
