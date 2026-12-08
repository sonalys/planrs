import { describe, expect, it } from 'vitest'
import { documentId } from '@/lib/models/ids'
import {
  movedReferences,
  referenceIdentity,
  type ReferenceState,
} from './referenceState'

const alpha = documentId('0190a000-0000-7000-8000-0000000000a1')
const bravo = documentId('0190a000-0000-7000-8000-0000000000b2')

function state(
  index: number,
  targetId: typeof alpha,
  overrides: Partial<ReferenceState> = {},
): ReferenceState {
  return {
    key: `checklist|${index}|${targetId}|["properties"]|`,
    sourceSection: 'checklist',
    sourceIndex: index,
    targetId,
    sections: ['properties'],
    property: null,
    status: 'live',
    values: { properties: { title: `Entry ${index}` } },
    ...overrides,
  }
}

describe('movedReferences', () => {
  // FR-CHECK-030
  it('finds an entry under its new position by what it points at', () => {
    const previous = [state(0, alpha), state(1, bravo)]
    // An entry was inserted at index 1, so bravo now lives at index 2.
    const live = new Set([previous[0]?.key ?? '', state(2, bravo).key])

    const moved = movedReferences(previous, live)

    expect(moved.size).toBe(1)
    expect(moved.get(referenceIdentity(state(2, bravo)))?.values).toEqual({
      properties: { title: 'Entry 1' },
    })
  })

  it('leaves entries that kept their key alone', () => {
    const previous = [state(0, alpha), state(1, bravo)]
    const live = new Set(previous.map((entry) => entry.key))
    expect(movedReferences(previous, live).size).toBe(0)
  })

  it('does not carry a redacted entry', () => {
    const previous = [state(0, alpha, { redacted: true, values: undefined })]
    expect(movedReferences(previous, new Set()).size).toBe(0)
  })

  it('keeps entries from different sections apart', () => {
    const inChecklist = state(0, alpha)
    const inTable = state(0, alpha, { sourceSection: 'table' })
    expect(referenceIdentity(inChecklist)).not.toBe(referenceIdentity(inTable))
  })
})
