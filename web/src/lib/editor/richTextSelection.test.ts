import { describe, expect, it } from 'vitest'
import {
  selectionLineBounds,
  type SelectionLineRect,
} from './richTextSelection'

function rect(
  left: number,
  top: number,
  width: number,
  height: number,
): SelectionLineRect {
  return {
    left,
    top,
    right: left + width,
    bottom: top + height,
    width,
    height,
  }
}

describe('selectionLineBounds', () => {
  // FR-EDITOR-006
  it('ignores boxes above the selection start caret', () => {
    // A real multi-entry checklist selection reports a sidebar box at the page
    // edge, the row container, the selected lines, and a zero-height box.
    const bounds = selectionLineBounds(
      [
        rect(13, 8, 9, 16),
        rect(464, 627, 197, 17),
        rect(402, 625, 568, 24),
        rect(402, 653, 151, 17),
        rect(384, 649, 638, 0),
      ],
      627,
    )
    expect(bounds).toEqual({ left: 402, top: 625, right: 970, bottom: 670 })
  })

  // FR-EDITOR-006
  it('returns null when every box sits above the start caret', () => {
    expect(
      selectionLineBounds([rect(13, 8, 9, 16), rect(42, 10, 3, 14)], 600),
    ).toBeNull()
  })

  // FR-EDITOR-006
  it('keeps the first line when no box is out of range', () => {
    const bounds = selectionLineBounds(
      [rect(100, 200, 80, 20), rect(100, 224, 60, 20)],
      200,
    )
    expect(bounds).toEqual({ left: 100, top: 200, right: 180, bottom: 244 })
  })
})
