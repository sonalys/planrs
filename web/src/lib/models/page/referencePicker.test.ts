import { describe, expect, it } from 'vitest'
import { referencePickerRows } from './referencePicker'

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

    expect(rows.map((row) => row.property)).toEqual(['title', 'Docs', 'Status'])
    expect(rows[0]?.value).toBe('Roadmap')
  })

  it('labels recurring task sections with the task type badge', () => {
    const rows = referencePickerRows(
      {
        sections: [
          { key: 'sec-1', label: 'Text', value: 'Intro note' },
          {
            key: 'task-1',
            label: 'Recurring task',
            value: 'Clean cat bowl',
          },
        ],
        properties: [],
      },
      { id: 'doc-1', title: 'Cat Care' },
    )

    expect(rows[0]).toMatchObject({
      type: 'text',
      section: 'sec-1',
      value: 'Intro note',
    })
    expect(rows[1]).toMatchObject({
      type: 'task',
      section: 'task-1',
      value: 'Clean cat bowl',
    })
  })
})
