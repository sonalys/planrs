import { describe, expect, it, vi } from 'vitest'
import {
  clampTableCellPosition,
  filterReferencePickerPrefixGroups,
  filterReferencePickerRows,
  filterReferenceTable,
  findReferenceTableCell,
  initialTableCellPosition,
  referencePickerRows,
  referencePickerRowTypes,
  referencePickerTables,
  stepTableCellNavigation,
  type ReferenceTableOption,
} from './referencePicker'
import { handleReferencePickerSectionKeydown } from './referencePickerKeyboard'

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

describe('opt-in 2D column/row headers, 0-row tables, prefix groups, and keyboard routing', () => {
  const emptyTable: ReferenceTableOption = {
    id: 'tbl-empty',
    name: 'Expenses',
    wholeTableSelectable: true,
    columns: [
      { id: 'c1', name: 'Item', type: 'string', selectable: true },
      { id: 'c2', name: 'Cost', type: 'float', selectable: true },
    ],
    rows: [],
  }

  const interactiveTable: ReferenceTableOption = {
    id: 'tbl-2',
    name: 'Budget',
    wholeTableSelectable: true,
    columns: [
      { id: 'c1', name: 'Item', type: 'string', selectable: true, disabled: true },
      { id: 'c2', name: 'Cost', type: 'float', selectable: true },
    ],
    rows: [
      {
        id: 'r1',
        index: 1,
        label: 'Flight',
        selectable: true,
        cells: [
          { columnId: 'c1', key: 'r1:c1', value: 'Flight', disabled: true },
          { columnId: 'c2', key: 'r1:c2', value: '420' },
        ],
      },
      {
        id: 'r2',
        index: 2,
        label: 'Hotel',
        selectable: true,
        cells: [
          { columnId: 'c1', key: 'r2:c1', value: 'Hotel', disabled: true },
          { columnId: 'c2', key: 'r2:c2', value: '310' },
        ],
      },
    ],
  }

  it('includes 0-row tables only when includeEmptyRows is opted in', () => {
    const details = { properties: [], sections: [], tables: [emptyTable] }
    expect(referencePickerTables(details)).toEqual([])
    expect(
      referencePickerTables(details, { includeEmptyRows: true }),
    ).toHaveLength(1)
  })

  it('picks initial position on first enabled cell or column header, and steps into row/column headers', () => {
    expect(
      initialTableCellPosition(emptyTable, { allowColumnHeaders: true }),
    ).toEqual({ row: -1, col: 0 })
    expect(
      initialTableCellPosition(interactiveTable, {
        allowColumnHeaders: true,
        allowRowHeaders: true,
      }),
    ).toEqual({ row: 0, col: 1 })

    const opts = { allowColumnHeaders: true, allowRowHeaders: true }
    expect(
      stepTableCellNavigation(interactiveTable, { row: 0, col: 1 }, 'ArrowUp', opts),
    ).toEqual({ row: -1, col: 1 })
    expect(
      stepTableCellNavigation(interactiveTable, { row: 0, col: 0 }, 'ArrowLeft', opts),
    ).toEqual({ row: 0, col: -1 })
    expect(
      clampTableCellPosition(interactiveTable, { row: -1, col: -1 }, opts),
    ).toEqual({ row: -1, col: 0 })
  })

  it('filters prefix groups and routes Escape/Enter/Arrow keys cleanly via handleReferencePickerSectionKeydown', () => {
    const groups = [
      {
        key: 'trigger',
        label: 'Trigger Outputs',
        items: [
          { id: 't1', title: 'old(#Status)', subtitle: 'Value before change' },
          { id: 't2', title: '#Confidence', subtitle: 'Triggered value' },
        ],
      },
    ]
    expect(
      filterReferencePickerPrefixGroups(groups, 'old')[0]?.items.map(
        (item) => item.id,
      ),
    ).toEqual(['t1'])

    const setTableQuery = vi.fn()
    const backFromTable = vi.fn()
    const selectColumn = vi.fn()
    const baseActions = {
      focusSearch: () => true,
      setSectionQuery: vi.fn(),
      setSectionType: vi.fn(),
      setTableQuery,
      setActiveIndex: vi.fn(),
      setActiveCell: vi.fn(),
      openTable: vi.fn(),
      selectRow: vi.fn(),
      selectColumn,
      backFromTable,
      close: vi.fn(),
    }

    const escEvent = new KeyboardEvent('keydown', { key: 'Escape' })
    handleReferencePickerSectionKeydown(
      escEvent,
      {
        stage: 'table',
        sectionQuery: '',
        sectionType: null,
        tableQuery: '420',
        activeIndex: 0,
        prefixItems: [],
        rows: [],
        activeTable: interactiveTable,
        activeCell: { row: 0, col: 1 },
        allowColumnHeaders: true,
      },
      baseActions,
    )
    expect(setTableQuery).toHaveBeenCalledWith('')
    expect(backFromTable).not.toHaveBeenCalled()

    handleReferencePickerSectionKeydown(
      new KeyboardEvent('keydown', { key: 'Enter' }),
      {
        stage: 'table',
        sectionQuery: '',
        sectionType: null,
        tableQuery: '',
        activeIndex: 0,
        prefixItems: [],
        rows: [],
        activeTable: interactiveTable,
        activeCell: { row: -1, col: 1 },
        allowColumnHeaders: true,
      },
      baseActions,
    )
    expect(selectColumn).toHaveBeenCalledWith(
      interactiveTable.columns[1],
      interactiveTable,
    )
  })

  it('never falls through to whole-table selection on zero-match table filter or disabled column header', () => {
    const selectRow = vi.fn()
    const selectColumn = vi.fn()
    const selectWholeTable = vi.fn()
    const actions = {
      focusSearch: () => true,
      setSectionQuery: vi.fn(),
      setSectionType: vi.fn(),
      setTableQuery: vi.fn(),
      setActiveIndex: vi.fn(),
      setActiveCell: vi.fn(),
      openTable: vi.fn(),
      selectRow,
      selectColumn,
      selectWholeTable,
      backFromTable: vi.fn(),
      close: vi.fn(),
    }

    handleReferencePickerSectionKeydown(
      new KeyboardEvent('keydown', { key: 'Enter' }),
      {
        stage: 'table',
        sectionQuery: '',
        sectionType: null,
        tableQuery: 'zzzz',
        activeIndex: 0,
        prefixItems: [],
        rows: [],
        activeTable: {
          ...emptyTable,
          rows: [
            {
              id: 'r1',
              index: 1,
              cells: [
                { columnId: 'c1', key: 'r1:c1', value: 'Flight' },
                { columnId: 'c2', key: 'r1:c2', value: '420' },
              ],
            },
          ],
        },
        activeCell: { row: 0, col: 0 },
        allowColumnHeaders: true,
        allowRowHeaders: true,
      },
      actions,
    )
    expect(selectWholeTable).not.toHaveBeenCalled()
    expect(selectRow).not.toHaveBeenCalled()
    expect(selectColumn).not.toHaveBeenCalled()

    const disabledHeaderEmptyTable: ReferenceTableOption = {
      id: 'tbl-disabled-cols',
      name: 'Expenses',
      wholeTableSelectable: true,
      columns: [
        {
          id: 'c1',
          name: 'Item',
          type: 'string',
          selectable: true,
          disabled: true,
          disabledReason: 'Incompatible type',
        },
        {
          id: 'c2',
          name: 'Cost',
          type: 'float',
          selectable: true,
          disabled: true,
          disabledReason: 'Incompatible type',
        },
      ],
      rows: [],
    }
    handleReferencePickerSectionKeydown(
      new KeyboardEvent('keydown', { key: 'Enter' }),
      {
        stage: 'table',
        sectionQuery: '',
        sectionType: null,
        tableQuery: '',
        activeIndex: 0,
        prefixItems: [],
        rows: [],
        activeTable: disabledHeaderEmptyTable,
        activeCell: { row: -1, col: 0 },
        allowColumnHeaders: true,
      },
      actions,
    )
    expect(selectWholeTable).not.toHaveBeenCalled()
    expect(selectColumn).not.toHaveBeenCalled()
  })

  it('clamps 0-row tables with non-selectable leading columns to the nearest selectable column and locates sparse row cells by columnId', () => {
    const leadingNonSelectable: ReferenceTableOption = {
      id: 'tbl-leading',
      name: 'Leading',
      columns: [
        { id: 'c0', name: 'ID', selectable: false },
        { id: 'c1', name: 'Amount', selectable: true, disabled: true },
        { id: 'c2', name: 'Tax', selectable: true },
      ],
      rows: [],
    }
    expect(
      clampTableCellPosition(
        leadingNonSelectable,
        { row: -1, col: 0 },
        { allowColumnHeaders: true },
      ),
    ).toEqual({ row: -1, col: 1 })
    expect(
      initialTableCellPosition(
        {
          ...leadingNonSelectable,
          columns: [
            { id: 'c0', name: 'ID', selectable: false },
            { id: 'c1', name: 'Amount', selectable: true, disabled: true },
          ],
        },
        { allowColumnHeaders: true },
      ),
    ).toEqual({ row: -1, col: 1 })

    const sparseTable: ReferenceTableOption = {
      id: 'tbl-sparse',
      name: 'Sparse',
      columns: [
        { id: 'c0', name: 'Item' },
        { id: 'c1', name: 'Cost' },
      ],
      rows: [
        {
          id: 'r1',
          index: 1,
          cells: [{ columnId: 'c1', key: 'r1:c1', value: '99' }],
        },
      ],
    }
    expect(initialTableCellPosition(sparseTable)).toEqual({ row: 0, col: 1 })

    const selectRow = vi.fn()
    const sparseActions = {
      focusSearch: () => true,
      setSectionQuery: vi.fn(),
      setSectionType: vi.fn(),
      setTableQuery: vi.fn(),
      setActiveIndex: vi.fn(),
      setActiveCell: vi.fn(),
      openTable: vi.fn(),
      selectRow,
      backFromTable: vi.fn(),
      close: vi.fn(),
    }
    handleReferencePickerSectionKeydown(
      new KeyboardEvent('keydown', { key: 'Enter' }),
      {
        stage: 'table',
        sectionQuery: '',
        sectionType: null,
        tableQuery: '',
        activeIndex: 0,
        prefixItems: [],
        rows: [],
        activeTable: sparseTable,
        activeCell: { row: 0, col: 0 },
      },
      sparseActions,
    )
    expect(selectRow).not.toHaveBeenCalled()

    handleReferencePickerSectionKeydown(
      new KeyboardEvent('keydown', { key: 'Enter' }),
      {
        stage: 'table',
        sectionQuery: '',
        sectionType: null,
        tableQuery: '',
        activeIndex: 0,
        prefixItems: [],
        rows: [],
        activeTable: sparseTable,
        activeCell: { row: 0, col: 1 },
      },
      sparseActions,
    )
    expect(selectRow).toHaveBeenCalledWith(
      expect.objectContaining({ section: 'r1:c1', value: '99' }),
    )
  })
})
