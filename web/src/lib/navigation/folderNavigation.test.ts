import { describe, expect, it } from 'vitest'
import { nextFolderDocumentIndex } from '@/lib/navigation/folderNavigation'

/*
 * Requirements: opening a folder focuses its first document; Up/Down move
 * between listed documents and Enter opens the focused one.
 */

describe('folder document navigation', () => {
  it('moves down and up through the list', () => {
    expect(nextFolderDocumentIndex(1, 3, 1)).toBe(2)
    expect(nextFolderDocumentIndex(1, 3, -1)).toBe(0)
  })

  it('wraps at both ends', () => {
    expect(nextFolderDocumentIndex(2, 3, 1)).toBe(0)
    expect(nextFolderDocumentIndex(0, 3, -1)).toBe(2)
  })

  it('returns no target for an empty list', () => {
    expect(nextFolderDocumentIndex(0, 0, 1)).toBe(-1)
  })
})
