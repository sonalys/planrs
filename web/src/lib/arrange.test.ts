import { describe, expect, it } from 'vitest'
import {
  arrangeMoveOffset,
  arrangeSelectionOffset,
  nearestDropCenter,
  planSectionGroupMove,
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

describe('planSectionGroupMove', () => {
  const order = ['a', 'b', 'c', 'd', 'e']

  it('returns null for the slots around the selection', () => {
    expect(planSectionGroupMove(order, ['b'], 1)).toBeNull()
    expect(planSectionGroupMove(order, ['b'], 2)).toBeNull()
  })

  it('moves one section to a new slot', () => {
    expect(planSectionGroupMove(order, ['b'], 0)).toEqual({
      keys: ['b'],
      insertAt: 0,
    })
    expect(planSectionGroupMove(order, ['b'], 5)).toEqual({
      keys: ['b'],
      insertAt: 4,
    })
  })

  it('moves a non-contiguous selection together in page order', () => {
    expect(planSectionGroupMove(order, ['d', 'b'], 5)).toEqual({
      keys: ['b', 'd'],
      insertAt: 3,
    })
    expect(planSectionGroupMove(order, ['b', 'd'], 0)).toEqual({
      keys: ['b', 'd'],
      insertAt: 0,
    })
  })

  it('returns null when a multi-selection is already in place', () => {
    expect(planSectionGroupMove(order, ['b', 'c'], 2)).toBeNull()
    expect(planSectionGroupMove(order, ['b', 'c', 'd'], 4)).toBeNull()
  })

  it('ignores unknown keys and unknown drops', () => {
    expect(planSectionGroupMove(order, ['zzz'], 0)).toBeNull()
    expect(planSectionGroupMove(order, [], 0)).toBeNull()
  })
})
