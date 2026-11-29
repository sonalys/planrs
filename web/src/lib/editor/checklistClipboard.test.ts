import { describe, expect, it } from 'vitest'
import {
  insertChecklistEntriesAfter,
  removeChecklistEntries,
} from './checklistClipboard'

/*
 * Requirements: a pasted checklist selection recreates one entry after the
 * receiving row, and undoing that paste removes only the entries it created.
 */

const entry = (id: string) => ({ $ref: id })

describe('checklist paste order', () => {
  // FR-CHECK-011
  it('inserts copied entries directly after the receiving entry', () => {
    const current = [entry('a'), entry('b'), entry('c')]
    expect(
      insertChecklistEntriesAfter(current, 'b', [entry('x'), entry('y')]),
    ).toEqual([entry('a'), entry('b'), entry('x'), entry('y'), entry('c')])
  })

  it('inserts after the receiving entry and its indented descendants', () => {
    const current = [
      { $ref: 'a', indent: 0 },
      { $ref: 'b', indent: 1 },
      { $ref: 'c', indent: 0 },
    ]
    expect(
      insertChecklistEntriesAfter(current, 'a', [{ $ref: 'x', indent: 0 }]),
    ).toEqual([
      { $ref: 'a', indent: 0 },
      { $ref: 'b', indent: 1 },
      { $ref: 'x', indent: 0 },
      { $ref: 'c', indent: 0 },
    ])
  })

  it('falls back to the end when the receiving entry is gone', () => {
    expect(
      insertChecklistEntriesAfter([entry('a')], 'gone', [entry('x')]),
    ).toEqual([entry('a'), entry('x')])
    expect(insertChecklistEntriesAfter([], null, [entry('x')])).toEqual([
      entry('x'),
    ])
  })

  // FR-CHECK-011
  it('removes only the entries the paste created', () => {
    const current = [entry('a'), entry('x'), entry('b')]
    expect(removeChecklistEntries(current, new Set(['x']))).toEqual([
      entry('a'),
      entry('b'),
    ])
  })
})
