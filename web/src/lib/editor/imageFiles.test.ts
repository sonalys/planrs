import { describe, expect, it } from 'vitest'
import { draggedImageCount } from './imageFiles'

/*
 * Requirement: the drop preview shows one box per image file a drag carries,
 * counted from what the browser tells while the drag is under way; when it
 * tells no types, every file counts as an image, and when it lists no files
 * there is one (FR-IMAGE-051). A drag
 * without image files shows nothing (FR-IMAGE-058).
 */

function dragged(
  types: string[],
  items: Array<{ kind: string; type: string }>,
): DataTransfer {
  return { types, items } as unknown as DataTransfer
}

describe('draggedImageCount', () => {
  // FR-IMAGE-051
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

  // FR-IMAGE-051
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

  // FR-IMAGE-051
  it('counts one file when the browser lists none', () => {
    expect(draggedImageCount(dragged(['Files'], []))).toBe(1)
  })

  // FR-IMAGE-058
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
