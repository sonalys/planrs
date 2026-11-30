import { describe, expect, it } from 'vitest'
import {
  insertChecklistEntriesAfter,
  parseChecklistClipboard,
  removeChecklistEntries,
  replayChecklistMove,
  serializeChecklistClipboard,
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

describe('replayChecklistMove', () => {
  const entry = (
    $ref: string,
    indent?: number,
  ): { $ref: string; indent?: number } => (indent ? { $ref, indent } : { $ref })

  // FR-SECTION-053
  it('moves only the given entries back, keeping entries added meanwhile', () => {
    const before = [entry('a'), entry('b'), entry('c')]
    // The writer moved c to the top; someone else then added x and removed b.
    const current = [entry('c'), entry('a'), entry('x')]

    expect(
      replayChecklistMove(current, before, new Set(['c'])).map((e) => e.$ref),
    ).toEqual(['a', 'c', 'x'])
  })

  // FR-SECTION-053
  it('moves a row together with its indented descendants', () => {
    const order = [entry('a'), entry('b'), entry('b1', 1), entry('c')]
    const current = [entry('b'), entry('b1', 1), entry('a'), entry('c')]

    expect(
      replayChecklistMove(current, order, new Set(['b', 'b1'])).map(
        (e) => e.$ref,
      ),
    ).toEqual(['a', 'b', 'b1', 'c'])
  })

  it('leaves the list alone when the moved entry is gone', () => {
    const current = [entry('a'), entry('x')]

    expect(
      replayChecklistMove(current, [entry('c'), entry('a')], new Set(['c'])),
    ).toEqual(current)
  })
})

describe('checklist clipboard entries', () => {
  // FR-CHECK-040
  it('keeps the checked state of a copied entry', () => {
    const raw = serializeChecklistClipboard([
      { html: '<p>Done</p>', text: 'Done', done: true },
      { html: '<p>Open</p>', text: 'Open', done: false },
    ])

    expect(parseChecklistClipboard(raw)?.map((e) => e.done)).toEqual([
      true,
      false,
    ])
  })
})
