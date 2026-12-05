import { describe, expect, it } from 'vitest'
import {
  checklistEntryAnnotation,
  checklistEntryItems,
} from './checklistView'
describe('checklistEntryItems', () => {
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
    )
    expect(row).toMatchObject({
      targetId: 'e1',
      label: '',
      done: false,
      indent: 0,
      entryBlock: true,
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
    const rows = checklistEntryItems('list', entries)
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
      // FR-CHECK-092: an entry stored pointing at a page is the page's own.
      { $ref: 'e2', properties: { label: 'label', done: 'checked' } },
    ])
  })
})
