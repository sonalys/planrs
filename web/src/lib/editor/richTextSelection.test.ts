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
  it('ignores boxes above the caret and centers on its line', () => {
    // A real multi-entry checklist selection reports a sidebar box at the page
    // edge, the row container and action buttons, the selected lines, and a
    // zero-height box.
    const bounds = selectionLineBounds(
      [
        rect(13, 8, 9, 16),
        rect(463, 653, 90, 17),
        rect(402, 651, 568, 23),
        rect(974, 651, 22, 22),
        rect(1000, 651, 22, 22),
        rect(1022, 649, 26, 26),
        rect(402, 679, 214, 17),
        rect(384, 707, 14, 14),
        rect(402, 705, 59, 17),
      ],
      rect(463, 653, 0, 17),
    )
    expect(bounds).toEqual({
      left: 463,
      right: 553,
      top: 649,
      bottom: 722,
    })
  })

  // FR-EDITOR-006
  it('returns null when every box sits above the caret', () => {
    expect(
      selectionLineBounds(
        [rect(13, 8, 9, 16), rect(42, 10, 3, 14)],
        rect(20, 600, 0, 16),
      ),
    ).toBeNull()
  })

  // FR-EDITOR-006
  it('keeps the first line when no box is out of range', () => {
    const bounds = selectionLineBounds(
      [rect(100, 200, 80, 20), rect(100, 224, 60, 20)],
      rect(100, 200, 0, 20),
    )
    expect(bounds).toEqual({ left: 100, right: 180, top: 200, bottom: 244 })
  })
})
