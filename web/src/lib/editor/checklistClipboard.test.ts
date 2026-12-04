import { describe, expect, it } from 'vitest'
import {
  clipboardEntryBlocks,
  insertChecklistEntriesAfter,
  parseChecklistClipboard,
  removeChecklistEntries,
  replayChecklistMove,
  serializeChecklistClipboard,
} from './checklistClipboard'

const POINTED = '0190a000-0000-7000-8000-000000000d01'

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

  // FR-CHECK-050
  it('keeps the page a copied entry pointed at, and drops a malformed one', () => {
    const page = { $ref: POINTED, label: 'title', done: 'done' }
    const raw = serializeChecklistClipboard([
      { html: 'Plan', text: 'Plan', page },
      {
        html: 'Bad',
        text: 'Bad',
        page: { $ref: '', label: 'title', done: 'done' },
      },
    ])

    expect(parseChecklistClipboard(raw)?.map((e) => e.page)).toEqual([
      page,
      undefined,
    ])
  })
})

describe('clipboardEntryBlocks', () => {
  // FR-CHECK-043, FR-CHECK-040, FR-CHECK-050
  it('makes new entry blocks holding the copied values, or pointing at the same page', () => {
    let next = 0
    const blocks = clipboardEntryBlocks(
      [
        { html: '<p>One <em>a</em></p>', text: 'One a', done: true },
        { html: '', text: 'Two', indent: 2 },
        { html: '<p> </p>', text: ' ' },
        {
          html: 'Plan',
          text: 'Plan',
          done: true,
          indent: 1,
          page: { $ref: POINTED, label: 'title', done: 'shipped' },
        },
        // Only a document id names a page; the label is pasted instead.
        { html: 'Odd', text: 'Odd', page: { $ref: 'x', label: 'a', done: 'b' } },
      ],
      () => {
        next += 1
        return `n${next}`
      },
    )

    expect(blocks).toEqual([
      { id: 'n1', type: 'entry', checked: true, label: '<p>One <em>a</em></p>' },
      { id: 'n2', type: 'entry', checked: false, label: 'Two', indent: 2 },
      {
        id: 'n3',
        type: 'entry',
        page: { $ref: POINTED, label: 'title', done: 'shipped' },
        indent: 1,
      },
      { id: 'n4', type: 'entry', checked: false, label: 'Odd' },
    ])
  })
})
