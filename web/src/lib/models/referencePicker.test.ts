import { describe, expect, it } from 'vitest'
import { referencePickerRows } from '@/lib/models/referencePicker'

/*
 * Requirements: once a reference target page is chosen, its sections come
 * first, then the page title, then every other property. The title is always
 * the first property, even when the target data arrives unsorted or omits it.
 */

function property(path: string, label = path) {
  return { path, label, depth: 0, value: '', type: 'string' }
}

describe('referencePickerRows', () => {
  it('puts the title before every other property', () => {
    const rows = referencePickerRows(
      {
        sections: [{ key: 'intro', label: 'Intro', value: 'Hello' }],
        properties: [
          property('Docs'),
          property('Status'),
          property('title', 'Title'),
        ],
      },
      null,
    )

    expect(rows.map((row) => row.property ?? row.section)).toEqual([
      'intro',
      'title',
      'Docs',
      'Status',
    ])
  })

  it('adds the title row before properties when the target omits it', () => {
    const rows = referencePickerRows(
      {
        sections: [],
        properties: [property('Docs'), property('Status')],
      },
      { id: 'doc-1', title: 'Roadmap' },
    )

    expect(rows.map((row) => row.property)).toEqual([
      'title',
      'Docs',
      'Status',
    ])
    expect(rows[0]?.value).toBe('Roadmap')
  })
})
