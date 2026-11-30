import { describe, expect, it } from 'vitest'
import { checklistViewItems } from './checklistView'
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
