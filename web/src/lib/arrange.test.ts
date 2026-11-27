import { describe, expect, it } from 'vitest'
import { arrangeMoveOffset } from './arrange'

function keydown(init: KeyboardEventInit): KeyboardEvent {
  return new KeyboardEvent('keydown', init)
}

describe('arrangeMoveOffset', () => {
  it('maps Alt+Arrow to a section offset', () => {
    expect(arrangeMoveOffset(keydown({ key: 'ArrowUp', altKey: true }))).toBe(
      -1,
    )
    expect(arrangeMoveOffset(keydown({ key: 'ArrowDown', altKey: true }))).toBe(
      1,
    )
  })

  it('ignores plain arrows and modified arrows', () => {
    expect(arrangeMoveOffset(keydown({ key: 'ArrowUp' }))).toBeNull()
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
