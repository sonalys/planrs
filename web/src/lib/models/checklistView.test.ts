import { describe, expect, it } from 'vitest'
import {
  checklistEntryAnnotation,
  checklistEntryItems,
  checklistEntryPages,
  checklistViewItems,
} from './checklistView'
import { documentId } from './ids'
import type { DocumentId } from './ids'
import { REDACTED_REFERENCE } from './references'
import type { ReferenceAnnotation } from './types'

const first = documentId('0190a000-0000-7000-8000-000000000c01')
const second = documentId('0190a000-0000-7000-8000-000000000c02')
const third = documentId('0190a000-0000-7000-8000-000000000c03')

function annotation(id: DocumentId): ReferenceAnnotation {
  return {
    $ref: id,
    properties: { label: 'title', done: 'done' },
  }
}

function valuesFor(id: DocumentId): Record<string, unknown> {
  return {
    properties: { title: `Title ${id.slice(-3)}`, done: true },
  }
}

describe('checklistViewItems', () => {
  // FR-CHECK-021
  it('keeps a row keyed by its target when entries are added around it', () => {
    const values = new Map<DocumentId, Record<string, unknown>>([
      [first, valuesFor(first)],
      [second, valuesFor(second)],
    ])
    const before = checklistViewItems(
      'view-section',
      [annotation(first), annotation(second)],
      values,
      new Set(),
      [],
    )
    const after = checklistViewItems(
      'view-section',
      [annotation(third), annotation(first), annotation(second)],
      new Map([...values, [third, valuesFor(third)]]),
      new Set(),
      [],
    )

    expect(after.map((item) => item.key)).toEqual([
      `block:view-section:${third}`,
      `block:view-section:${first}`,
      `block:view-section:${second}`,
    ])
    expect(after.find((item) => item.targetId === first)?.key).toBe(
      before.find((item) => item.targetId === first)?.key,
    )
    expect(after.find((item) => item.targetId === second)?.key).toBe(
      before.find((item) => item.targetId === second)?.key,
    )
  })

  // FR-CHECK-021
  it('reflects the current source order and removals', () => {
    const values = new Map<DocumentId, Record<string, unknown>>([
      [first, valuesFor(first)],
      [second, valuesFor(second)],
    ])
    const items = checklistViewItems(
      'view-section',
      [annotation(second)],
      values,
      new Set(),
      [],
    )

    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({
      key: `block:view-section:${second}`,
      targetId: second,
      index: 0,
      loaded: true,
      done: true,
    })
  })

  // FR-CHECK-025
  it('reads a typed boolean done property as the checked state', () => {
    const items = checklistViewItems(
      'view-section',
      [annotation(first), annotation(second)],
      new Map([
        [
          first,
          {
            properties: {
              title: 'Typed done',
              done: { type: 'boolean', value: true },
            },
          },
        ],
        [
          second,
          {
            properties: {
              title: 'Legacy done',
              done: true,
            },
          },
        ],
      ]),
      new Set(),
      [],
    )

    expect(items.map((item) => item.done)).toEqual([true, true])
  })

  // FR-CHECK-021
  it('marks an unreadable source entry as redacted without a done state', () => {
    const items = checklistViewItems(
      'view-section',
      [annotation(first)],
      new Map([[first, {}]]),
      new Set([first]),
      [],
    )

    expect(items[0]).toMatchObject({
      targetId: first,
      label: REDACTED_REFERENCE,
      done: false,
      loaded: true,
    })
  })
})

describe('checklistEntryItems', () => {
  const none = new Map<DocumentId, Record<string, unknown>>()
  const nobody = new Set<DocumentId>()

  // FR-CHECK-073
  it('shows an entry field of another type as its zero value', () => {
    const [row] = checklistEntryItems(
      'list',
      [
        {
          id: 'e1',
          type: 'entry',
          checked: 'yes',
          label: { html: '<b>x</b>' },
          indent: 2.5,
          page: { $ref: '   ' },
        },
      ],
      none,
      nobody,
      [],
    )
    expect(row).toMatchObject({
      targetId: 'e1',
      label: '',
      done: false,
      indent: 0,
      entryBlock: { page: null },
    })
    expect(row?.foreign).toBeUndefined()
  })

  // FR-CHECK-074
  it('keeps a block that is no entry as a placeholder row in its place', () => {
    const entries = [
      { id: 'e1', type: 'entry', label: 'one', indent: 1 },
      { id: 'v1', type: 'view', indent: 2, checked: true, label: 'not mine' },
      { id: 'x1' },
      { id: 'e2', type: 'entry', label: 'two', page: { $ref: 'p' } },
    ]
    const rows = checklistEntryItems('list', entries, none, nobody, [])
    expect(rows.map((row) => row.targetId)).toEqual(['e1', 'v1', 'x1', 'e2'])
    expect(rows[1]).toMatchObject({
      foreign: { type: 'view' },
      indent: 0,
      label: '',
      done: false,
      mapping: { label: '', done: '' },
      loaded: true,
    })
    expect(rows[2]?.foreign).toEqual({ type: '' })
    expect(rows[0]?.foreign).toBeUndefined()
    // Moving and removing name every row, the placeholder included.
    expect(entries.map(checklistEntryAnnotation)).toEqual([
      { $ref: 'e1', properties: { label: 'label', done: 'checked' }, indent: 1 },
      { $ref: 'v1', foreign: true },
      { $ref: 'x1', foreign: true },
      { $ref: 'e2', properties: { label: 'title', done: 'done' } },
    ])
    // A block that is no entry points at no page.
    expect(
      checklistEntryPages([...entries, { id: 'v2', type: 'view', page: { $ref: 'q' } }]),
    ).toEqual([{ $ref: 'p', properties: { label: 'title', done: 'done' } }])
  })
})
