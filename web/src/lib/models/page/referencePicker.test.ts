import { describe, expect, it } from 'vitest'
import {
  filterReferencePickerRows,
  filterReferenceTable,
  findReferenceTableCell,
  referencePickerRows,
  referencePickerRowTypes,
  referencePickerTables,
  stepTableCellNavigation,
  type ReferenceTableOption,
} from './referencePicker'

function property(path: string, label = path, value = '', type = 'string') {
  return { path, label, depth: 0, value, type }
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

  it('labels recurring task sections with the task type badge and converts text/heading sections only when views are allowed', () => {
    const details = {
      sections: [
        { key: 'h-1', label: 'Heading', value: 'Care Guide' },
        { key: 'sec-1', label: 'Text', value: 'Intro note' },
        {
          key: 'task-1',
          label: 'Recurring task',
          value: 'Clean cat bowl',
        },
      ],
      properties: [],
    }
    const inlineRows = referencePickerRows(details, {
      id: 'doc-1',
      title: 'Cat Care',
    })
    expect(inlineRows.map((row) => [row.type, row.section, row.value])).toEqual(
      [
        ['task', 'task-1', 'Clean cat bowl'],
        ['string', null, 'Cat Care'],
      ],
    )

    const samePageRows = referencePickerRows(
      details,
      { id: 'doc-1', title: 'Cat Care' },
      null,
      null,
      { allowViewBlocks: true, currentDocumentId: 'doc-1' },
    )
    expect(samePageRows.some((row) => row.insertAsView)).toBe(false)

    const viewRows = referencePickerRows(
      details,
      { id: 'doc-1', title: 'Cat Care' },
      null,
      null,
      { allowViewBlocks: true, currentDocumentId: 'doc-2' },
    )
    expect(viewRows[0]).toMatchObject({
      type: 'view',
      name: 'Heading',
      section: 'h-1',
      value: 'Care Guide',
      insertAsView: true,
    })
    expect(viewRows[1]).toMatchObject({
      type: 'view',
      name: 'Text',
      section: 'sec-1',
      value: 'Intro note',
      insertAsView: true,
    })
    expect(viewRows[2]).toMatchObject({
      type: 'task',
      section: 'task-1',
      value: 'Clean cat bowl',
    })
  })

  it('groups legacy table cells into a structured table entry while preserving missing cell fallbacks', () => {
    const rowId = '0190a000-0000-7000-8000-000000000301'
    const colId = '0190a000-0000-7000-8000-000000000302'
    const missingRow = '0190a000-0000-7000-8000-000000000303'
    const missingCol = '0190a000-0000-7000-8000-000000000304'
    const details = {
      sections: [
        { key: 'entry-1', label: 'Checklist', value: 'Buy oat milk' },
        {
          key: `${rowId}:${colId}`,
          label: 'Table cell',
          name: 'Budget #1',
          value: '420',
        },
      ],
      properties: [],
    }
    const rows = referencePickerRows(
      details,
      { id: 'doc-1', title: 'Tracker' },
      `${missingRow}:${missingCol}`,
    )

    expect(rows[0]).toMatchObject({
      type: 'cell',
      name: 'Table cell',
      section: `${missingRow}:${missingCol}`,
      missing: true,
    })
    expect(rows[1]).toMatchObject({
      type: 'checklist',
      name: '',
      section: 'entry-1',
      value: 'Buy oat milk',
    })
    expect(rows[2]).toMatchObject({
      type: 'table',
      name: 'Budget',
      value: '1 row',
      tableId: 'table-1',
      section: null,
    })

    const tables = referencePickerTables(details)
    expect(tables).toHaveLength(1)
    expect(findReferenceTableCell(tables, `${rowId}:${colId}`)).toMatchObject({
      rowIndex: 0,
      colIndex: 0,
    })
  })

  it('interleaves structured tables in document order, disambiguates duplicate column summaries, and omits missing fallbacks for live cells', () => {
    const row1 = '0190a000-0000-7000-8000-000000000401'
    const col1 = '0190a000-0000-7000-8000-000000000402'
    const col2 = '0190a000-0000-7000-8000-000000000403'
    const tableA: ReferenceTableOption = {
      id: 'tbl-1',
      name: 'Expenses',
      columns: [
        { id: col1, name: 'Item' },
        { id: col2, name: 'Cost' },
      ],
      rows: [
        {
          id: row1,
          index: 1,
          cells: [
            { columnId: col1, key: `${row1}:${col1}`, value: 'Hotel' },
            { columnId: col2, key: `${row1}:${col2}`, value: '320' },
          ],
        },
      ],
      insertAt: 1,
    }
    const tableB: ReferenceTableOption = {
      id: 'tbl-2',
      name: 'Table 1',
      columns: [{ id: 'c-a', name: 'Name' }],
      rows: [
        {
          id: 'r-a',
          index: 1,
          cells: [{ columnId: 'c-a', key: 'r-a:c-a', value: 'Alpha' }],
        },
      ],
      insertAt: 2,
    }
    const tableC: ReferenceTableOption = {
      id: 'tbl-3',
      name: 'Table 2',
      columns: [{ id: 'c-b', name: 'Name' }],
      rows: [
        {
          id: 'r-b',
          index: 1,
          cells: [{ columnId: 'c-b', key: 'r-b:c-b', value: 'Beta' }],
        },
      ],
      insertAt: 2,
    }

    const rows = referencePickerRows(
      {
        sections: [
          { key: 'h-1', label: 'Heading', value: 'Expenses' },
          { key: 't-1', label: 'Text', value: 'Summary note' },
        ],
        tables: [tableA, tableB, tableC],
        properties: [],
      },
      { id: 'doc-1', title: 'Trip' },
      `${row1}:${col2}`,
      null,
      { allowViewBlocks: true, currentDocumentId: 'doc-2' },
    )

    expect(
      rows.map((row) => [
        row.type,
        row.insertAsView ? row.value : row.name || row.value,
      ]),
    ).toEqual([
      ['view', 'Expenses'],
      ['table', 'Expenses'],
      ['view', 'Summary note'],
      ['table', 'Table 1 · Name'],
      ['table', 'Table 2 · Name'],
      ['string', 'title'],
    ])
    expect(rows.some((row) => row.missing)).toBe(false)
  })
})

describe('table filtering and 2D navigation', () => {
  const table: ReferenceTableOption = {
    id: 'tbl-1',
    name: 'Budget',
    columns: [
      { id: 'c1', name: 'Task' },
      { id: 'c2', name: 'Owner' },
      { id: 'c3', name: 'Cost' },
    ],
    rows: [
      {
        id: 'r1',
        index: 1,
        cells: [
          { columnId: 'c1', key: 'r1:c1', value: 'Venue' },
          { columnId: 'c2', key: 'r1:c2', value: 'Ada' },
          { columnId: 'c3', key: 'r1:c3', value: '1200' },
        ],
      },
      {
        id: 'r2',
        index: 2,
        cells: [
          { columnId: 'c1', key: 'r2:c1', value: 'Catering' },
          { columnId: 'c2', key: 'r2:c2', value: 'Grace' },
          { columnId: 'c3', key: 'r2:c3', value: '650' },
        ],
      },
    ],
  }

  it('filters matching rows while keeping all columns and original row indices', () => {
    const filtered = filterReferenceTable(table, 'catering')
    expect(filtered.columns).toHaveLength(3)
    expect(filtered.rows.map((row) => row.index)).toEqual([2])
  })

  it('falls back to matching columns when no cell value matches', () => {
    const filtered = filterReferenceTable(table, 'cost')
    expect(filtered.columns.map((column) => column.name)).toEqual(['Cost'])
    expect(filtered.rows.map((row) => row.cells[0]?.value)).toEqual([
      '1200',
      '650',
    ])
  })

  it('navigates 2D grid cells and clamps at boundaries', () => {
    expect(stepTableCellNavigation(table, { row: 0, col: 0 }, 'ArrowRight')).toEqual(
      { row: 0, col: 1 },
    )
    expect(stepTableCellNavigation(table, { row: 0, col: 1 }, 'ArrowDown')).toEqual(
      { row: 1, col: 1 },
    )
    expect(stepTableCellNavigation(table, { row: 1, col: 1 }, 'End')).toEqual({
      row: 1,
      col: 2,
    })
    expect(stepTableCellNavigation(table, { row: 1, col: 2 }, 'ArrowRight')).toEqual(
      { row: 1, col: 2 },
    )
    expect(stepTableCellNavigation(table, { row: 1, col: 2 }, 'Home')).toEqual({
      row: 1,
      col: 0,
    })
    expect(stepTableCellNavigation(table, { row: 0, col: 0 }, 'ArrowUp')).toEqual(
      { row: 0, col: 0 },
    )
  })
})

describe('filterReferencePickerRows', () => {
  const table: ReferenceTableOption = {
    id: 'tbl-budget',
    name: 'Table',
    columns: [
      { id: 'c1', name: 'Task' },
      { id: 'c2', name: 'Budget' },
    ],
    rows: [
      {
        id: 'r1',
        index: 1,
        cells: [
          { columnId: 'c1', key: 'r1:c1', value: 'Launch' },
          { columnId: 'c2', key: 'r1:c2', value: '420' },
        ],
      },
    ],
  }
  const details = {
    sections: [
      { key: 'sec-1', label: 'Text', value: 'Quarterly overview' },
      { key: 'chk-1', label: 'Checklist', value: 'Buy oat milk' },
      { key: 'chk-2', label: 'Checklist', value: 'Ship release' },
    ],
    tables: [table],
    properties: [
      property('title', 'title', 'Tracker', 'string'),
      property('Budget', 'Budget', '900', 'integer'),
    ],
  }
  const rows = referencePickerRows(
    details,
    { id: 'doc-1', title: 'Tracker' },
    null,
    null,
    { allowViewBlocks: true, currentDocumentId: 'doc-2' },
  )

  it('collects distinct row types in order', () => {
    expect(referencePickerRowTypes(rows)).toEqual([
      'view',
      'checklist',
      'table',
      'string',
      'integer',
    ])
  })

  it('filters by type, name, value, multi-token queries, and nested table cells', () => {
    expect(
      filterReferencePickerRows(rows, 'checklist milk', [table]).map(
        (row) => row.section,
      ),
    ).toEqual(['chk-1'])
    expect(
      filterReferencePickerRows(rows, 'integer', [table]).map(
        (row) => row.property,
      ),
    ).toEqual(['Budget'])
    expect(
      filterReferencePickerRows(rows, '420', [table]).map((row) => row.tableId),
    ).toEqual(['tbl-budget'])
    expect(
      filterReferencePickerRows(rows, 'launch', [table], 'table').map(
        (row) => row.tableId,
      ),
    ).toEqual(['tbl-budget'])
    expect(
      filterReferencePickerRows(rows, 'ship', [table], 'string'),
    ).toEqual([])
  })

  it('supports fuzzy typo and subsequence queries in Stage 2 rows and Stage 3 tables', () => {
    expect(
      filterReferencePickerRows(rows, 'oat mlk', [table]).map(
        (row) => row.section,
      ),
    ).toEqual(['chk-1'])
    expect(
      filterReferencePickerRows(rows, 'bdgt', [table]).map(
        (row) => row.property ?? row.tableId,
      ),
    ).toEqual(['tbl-budget', 'Budget'])

    const fuzzyTable = filterReferenceTable(table, 'launc')
    expect(fuzzyTable.rows.map((row) => row.index)).toEqual([1])
  })
})
