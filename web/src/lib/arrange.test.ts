import { describe, expect, it } from 'vitest'
import {
  arrangeMoveOffset,
  arrangeSelectionOffset,
  isSameSectionDrop,
  nearestDropCenter,
} from './arrange'
function keydown(init: KeyboardEventInit): KeyboardEvent {
  return new KeyboardEvent('keydown', init)
}

describe('arrangeSelectionOffset', () => {
  it('maps plain arrows to a selection offset', () => {
    expect(arrangeSelectionOffset(keydown({ key: 'ArrowUp' }))).toBe(-1)
    expect(arrangeSelectionOffset(keydown({ key: 'ArrowDown' }))).toBe(1)
  })

  it('ignores modified arrows', () => {
    expect(
      arrangeSelectionOffset(keydown({ key: 'ArrowDown', altKey: true })),
    ).toBeNull()
    expect(
      arrangeSelectionOffset(keydown({ key: 'ArrowDown', ctrlKey: true })),
    ).toBeNull()
    expect(
      arrangeSelectionOffset(keydown({ key: 'ArrowDown', metaKey: true })),
    ).toBeNull()
    expect(
      arrangeSelectionOffset(keydown({ key: 'ArrowDown', shiftKey: true })),
    ).toBeNull()
  })
})

describe('arrangeMoveOffset', () => {
  it('maps Alt+Arrow to a move offset', () => {
    expect(arrangeMoveOffset(keydown({ key: 'ArrowUp', altKey: true }))).toBe(
      -1,
    )
    expect(arrangeMoveOffset(keydown({ key: 'ArrowDown', altKey: true }))).toBe(
      1,
    )
  })

  it('ignores plain and modified arrows', () => {
    expect(arrangeMoveOffset(keydown({ key: 'ArrowDown' }))).toBeNull()
    expect(
      arrangeMoveOffset(
        keydown({ key: 'ArrowDown', altKey: true, ctrlKey: true }),
      ),
    ).toBeNull()
    expect(
      arrangeMoveOffset(
        keydown({ key: 'ArrowDown', altKey: true, shiftKey: true }),
      ),
    ).toBeNull()
  })

  it('ignores non-arrow keys', () => {
    expect(
      arrangeMoveOffset(keydown({ key: 'Enter', altKey: true })),
    ).toBeNull()
  })
})

describe('nearestDropCenter', () => {
  it('uses only the vertical distance to pick a slot', () => {
    const centers = [100, 200, 300]
    expect(nearestDropCenter(centers, 95)).toBe(0)
    expect(nearestDropCenter(centers, 160)).toBe(1)
    expect(nearestDropCenter(centers, 260)).toBe(2)
    expect(nearestDropCenter(centers, -40)).toBe(0)
    expect(nearestDropCenter(centers, 900)).toBe(2)
  })

  it('falls back to the first slot when there are none', () => {
    expect(nearestDropCenter([], 120)).toBe(0)
  })
})

describe('isSameSectionDrop', () => {
  it('treats both slots around the source as no-ops', () => {
    expect(isSameSectionDrop(2, 2)).toBe(true)
    expect(isSameSectionDrop(2, 3)).toBe(true)
  })

  it('treats other slots as real moves', () => {
    expect(isSameSectionDrop(2, 0)).toBe(false)
    expect(isSameSectionDrop(2, 1)).toBe(false)
    expect(isSameSectionDrop(2, 4)).toBe(false)
  })

  it('handles the first and last sections', () => {
    expect(isSameSectionDrop(0, 0)).toBe(true)
    expect(isSameSectionDrop(0, 1)).toBe(true)
    expect(isSameSectionDrop(0, 2)).toBe(false)
    expect(isSameSectionDrop(4, 4)).toBe(true)
    expect(isSameSectionDrop(4, 5)).toBe(true)
    expect(isSameSectionDrop(-1, 0)).toBe(false)
  })
})
