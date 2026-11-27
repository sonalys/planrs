import { describe, expect, it } from 'vitest'
import { arrangeMoveOffset, arrangeSelectionOffset } from './arrange'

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
