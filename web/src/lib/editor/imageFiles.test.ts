import { describe, expect, it } from 'vitest'
import { draggedImageCount } from './imageFiles'

function dragged(
  types: string[],
  items: Array<{ kind: string; type: string }>,
): DataTransfer {
  return { types, items } as unknown as DataTransfer
}

describe('draggedImageCount', () => {
  it('counts the image files among the dragged files', () => {
    expect(
      draggedImageCount(
        dragged(
          ['Files'],
          [
            { kind: 'file', type: 'image/png' },
            { kind: 'file', type: 'text/plain' },
            { kind: 'file', type: 'image/jpeg' },
            { kind: 'string', type: 'text/uri-list' },
          ],
        ),
      ),
    ).toBe(2)
  })
  it('counts every file when the browser tells no types', () => {
    expect(
      draggedImageCount(
        dragged(
          ['Files'],
          [
            { kind: 'file', type: '' },
            { kind: 'file', type: '' },
          ],
        ),
      ),
    ).toBe(2)
  })
  it('counts one file when the browser lists none', () => {
    expect(draggedImageCount(dragged(['Files'], []))).toBe(1)
  })
  it('counts none for a drag without image files or without files', () => {
    expect(
      draggedImageCount(
        dragged(['Files'], [{ kind: 'file', type: 'application/pdf' }]),
      ),
    ).toBe(0)
    expect(
      draggedImageCount(
        dragged(['text/plain'], [{ kind: 'string', type: 'text/plain' }]),
      ),
    ).toBe(0)
    expect(draggedImageCount(null)).toBe(0)
  })
})
