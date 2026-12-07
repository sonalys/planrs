import { describe, expect, it } from 'vitest'
import {
  adjacentTableCell,
  emptyTableCellValue,
  glueLeadingIcon,
  parseTableCellClipboard,
  parseTableCellFocusKey,
  serializeTableCellClipboard,
  TABLE_CELL_CLIPBOARD_MIME,
  TABLE_CELL_FOCUS_PREFIX,
  tableCellChecklistSource,
  tableCellClipboardHtml,
  tableCellClipboardText,
  tableCellDisplayEmpty,
  tableCellFocusKey,
  tableCellKey,
  tableCellPastedValue,
  tableCellReferenceTarget,
  tableCellSelectionText,
  tableCellValue,
  tableCellValueForColumn,
  tableCellValueFromHtml,
  tableColumnConvertedValue,
  tableColumnNameConflict,
  tableColumnTypeChangeChoices,
  tableColumnTypeChangeChosen,
  tableColumnTypeConvertible,
  tabAdjacentTableCell,
} from './tableCells'
import {
  newColumnId,
  newDocumentId,
  newRowId,
  tryColumnId,
  tryTableRowKey,
} from '@/lib/models/ids'
import type { TableColumnConfig, TableSectionConfig } from '@/lib/models/types'

/*
 * Requirements (DR-0060 stage 3): table rows are plain `row` blocks keyed by
 * UUID (`RowId`), holding typed cell values directly keyed by `ColumnId`
 * (`FR-TABLE-100`, `FR-TABLE-104`). Up/Down/Left/Right and Tab/Shift+Tab
 * navigate across cells; Shift+Enter inserts a hard break in multiline cells;
 * clipboard copy/paste preserves typed values; column type changes offer
 * `convert` and `empty` only (`FR-TABLE-105`).
 */

describe('table cell identity', () => {
  it('accepts row and column UUIDs only', () => {
    const rowId = newRowId()
    const columnId = newColumnId()

    expect(tryTableRowKey(rowId)).toBe(rowId)
    expect(tryTableRowKey('local-row:abc')).toBeNull()
    expect(tryTableRowKey('row-1')).toBeNull()
    expect(tryColumnId(columnId)).toBe(columnId)
    expect(tryColumnId('column-1')).toBeNull()
  })
})

describe('tableCellValue and tableCellReferenceTarget', () => {
  // FR-TABLE-100, FR-TABLE-104, FR-TABLE-006
  it('reads cell values directly from plain row blocks and extracts reference targets', () => {
    const colText: TableColumnConfig = {
      id: newColumnId(),
      name: 'Name',
      type: 'string',
    }
    const colRef: TableColumnConfig = {
      id: newColumnId(),
      name: 'Page',
      type: 'reference',
    }
    const row = newRowId()
    const targetDoc = newDocumentId()
    const config: TableSectionConfig = {
      columns: [colText, colRef],
      rows: [
        {
          id: row,
          cells: {
            [colText.id]: { type: 'string', value: 'Alpha' },
            [colRef.id]: { type: 'reference', value: { $ref: targetDoc } },
          },
        },
      ],
    }

    expect(tableCellValue(config, row, colText.id)).toEqual({
      type: 'string',
      value: 'Alpha',
    })
    expect(tableCellValue(config, newRowId(), colText.id)).toBeUndefined()
    expect(tableCellReferenceTarget(tableCellValue(config, row, colRef.id))).toBe(
      targetDoc,
    )
    expect(
      tableCellReferenceTarget(tableCellValue(config, row, colText.id)),
    ).toBeNull()
    expect(
      tableCellReferenceTarget({ type: 'reference', value: { $ref: 'bad' } }),
    ).toBeNull()
  })
})

describe('table cell navigation', () => {
  it('moves across columns and rows', () => {
    const first: TableColumnConfig = {
      id: newColumnId(),
      name: 'Title',
      type: 'string',
    }
    const second: TableColumnConfig = {
      id: newColumnId(),
      name: 'Owner',
      type: 'reference',
    }
    const topRow = newRowId()
    const bottomRow = newRowId()
    const config: TableSectionConfig = {
      columns: [first, second],
      rows: [
        { id: topRow, cells: {} },
        { id: bottomRow, cells: {} },
      ],
    }

    expect(adjacentTableCell(config, topRow, first.id, 'right')).toEqual({
      rowRef: topRow,
      columnId: second.id,
    })
    expect(adjacentTableCell(config, topRow, second.id, 'left')).toEqual({
      rowRef: topRow,
      columnId: first.id,
    })
    expect(adjacentTableCell(config, topRow, first.id, 'down')).toEqual({
      rowRef: bottomRow,
      columnId: first.id,
    })
    expect(adjacentTableCell(config, bottomRow, second.id, 'up')).toEqual({
      rowRef: topRow,
      columnId: second.id,
    })
  })

  it('keys cells by row and column ids rather than their position', () => {
    const first: TableColumnConfig = {
      id: newColumnId(),
      name: 'Title',
      type: 'string',
    }
    const second: TableColumnConfig = {
      id: newColumnId(),
      name: 'Status',
      type: 'string',
    }
    const firstRow = newRowId()
    const secondRow = newRowId()
    const val = { type: 'string', value: 'One' }
    const originalKey = tableCellKey(firstRow, first.id)
    const reordered: TableSectionConfig = {
      columns: [second, first],
      rows: [
        { id: secondRow, cells: {} },
        { id: firstRow, cells: { [first.id]: val } },
      ],
    }

    expect(tableCellKey(firstRow, first.id)).toBe(originalKey)
    expect(tableCellValue(reordered, firstRow, first.id)).toBe(val)
    expect(adjacentTableCell(reordered, firstRow, first.id, 'left')).toEqual({
      rowRef: firstRow,
      columnId: second.id,
    })
    expect(adjacentTableCell(reordered, firstRow, first.id, 'up')).toEqual({
      rowRef: secondRow,
      columnId: first.id,
    })
  })

  it('returns null when a direction leaves the table', () => {
    const column: TableColumnConfig = {
      id: newColumnId(),
      name: 'Status',
      type: 'string',
    }
    const row = newRowId()
    const config: TableSectionConfig = {
      columns: [column],
      rows: [{ id: row, cells: {} }],
    }

    expect(adjacentTableCell(config, row, column.id, 'left')).toBeNull()
    expect(adjacentTableCell(config, row, column.id, 'right')).toBeNull()
    expect(adjacentTableCell(config, row, column.id, 'up')).toBeNull()
    expect(adjacentTableCell(config, row, column.id, 'down')).toBeNull()
  })

  it('ignores rows and columns that are not in the table', () => {
    const column: TableColumnConfig = {
      id: newColumnId(),
      name: 'Status',
      type: 'string',
    }
    const row = newRowId()
    const config: TableSectionConfig = {
      columns: [column],
      rows: [{ id: row, cells: {} }],
    }

    expect(adjacentTableCell(config, newRowId(), column.id, 'down')).toBeNull()
    expect(adjacentTableCell(config, row, newColumnId(), 'right')).toBeNull()
  })
})

describe('table cell focus keys', () => {
  it('round-trips a row and column and rejects malformed keys', () => {
    const row = newRowId()
    const column = newColumnId()
    const key = tableCellFocusKey(row, column)

    expect(key).toBe(`${TABLE_CELL_FOCUS_PREFIX}${row}|${column}`)
    expect(parseTableCellFocusKey(key)).toEqual({
      rowRef: row,
      columnId: column,
    })
    expect(parseTableCellFocusKey('cell:nope|invalid')).toBeNull()
    expect(parseTableCellFocusKey(`cell:${row}`)).toBeNull()
    expect(parseTableCellFocusKey('section-1')).toBeNull()
  })
})

describe('table cell selection text', () => {
  it('returns the text rendered for scalar values', () => {
    expect(tableCellSelectionText('Roadmap')).toBe('Roadmap')
    expect(tableCellSelectionText({ type: 'string', value: 'Roadmap' })).toBe(
      'Roadmap',
    )
    expect(
      tableCellSelectionText({
        type: 'url',
        value: { href: 'https://example.com/' },
      }),
    ).toBe('https://example.com/')
    expect(tableCellSelectionText({ type: 'integer', value: 12 })).toBe('12')
    expect(tableCellSelectionText({ type: 'boolean', value: true })).toBe('true')
    expect(tableCellSelectionText({ type: 'boolean', value: false })).toBe(
      'false',
    )
    expect(
      tableCellSelectionText({
        type: 'coordinates',
        value: { lat: 1.5, lng: -2 },
      }),
    ).toBe('1.5, -2')
  })

  it('resolves reference, user, and date display text', () => {
    const refId = '0190a000-0000-7000-8000-000000000001'
    const userId = '0190a000-0000-7000-8000-000000000002'
    expect(
      tableCellSelectionText(
        { type: 'reference', value: { $ref: refId } },
        { documents: [{ id: refId, title: 'Roadmap' }] },
      ),
    ).toBe('Roadmap')
    expect(
      tableCellSelectionText(
        { type: 'user', value: { $user: userId } },
        { users: [{ id: userId, username: 'alice' }] },
      ),
    ).toBe('@alice')
    expect(tableCellSelectionText({ type: 'date', value: '2026-11-26' })).toBe(
      '2026-11-26',
    )
  })

  it('declines references that are not readable and structured values', () => {
    expect(
      tableCellSelectionText(
        {
          type: 'reference',
          value: { $ref: '0190a000-0000-7000-8000-000000000001' },
        },
        { documents: [] },
      ),
    ).toBeNull()
    expect(
      tableCellSelectionText({ type: 'list', value: ['one', 'two'] }),
    ).toBeNull()
    expect(
      tableCellSelectionText({ type: 'dict', value: { key: 'value' } }),
    ).toBeNull()
  })
})

describe('table cell clipboard text', () => {
  it('uses display text for simple values and fallbacks for structured ones', () => {
    expect(tableCellClipboardText('Roadmap')).toBe('Roadmap')
    expect(tableCellClipboardText({ type: 'integer', value: 12 })).toBe('12')
    expect(tableCellClipboardText({ type: 'boolean', value: true })).toBe('true')
    expect(
      tableCellClipboardText({ type: 'list', value: ['one', 'two'] }),
    ).toBe('["one","two"]')
    expect(
      tableCellClipboardText({ type: 'dict', value: { key: 'value' } }),
    ).toBe('{"key":"value"}')
  })

  it('keeps references and users in the HTML flavour', () => {
    expect(
      tableCellClipboardHtml(
        { type: 'reference', value: { $ref: 'doc-1' } },
        { documents: [{ id: 'doc-1', title: 'Roadmap' }] },
      ),
    ).toBe(
      '<span data-doc-ref="doc-1" data-doc-property="title" class="document-reference">Roadmap</span>',
    )
    expect(
      tableCellClipboardHtml(
        { type: 'user', value: { $user: 'user-1' } },
        { users: [{ id: 'user-1', username: 'alice' }] },
      ),
    ).toBe('<span data-user-id="user-1" class="user-mention">@alice</span>')
  })
})

describe('checklist clipboard paste into a cell', () => {
  it('pastes copied labels as one multi-line string value', () => {
    expect(
      tableCellChecklistSource(
        [
          { html: '<p>Buy milk</p>', text: 'Buy milk' },
          { html: '<p>Ship release</p>', text: 'Ship release' },
        ],
        'string',
      ),
    ).toBe('Buy milk\nShip release')
  })

  // FR-TABLE-005
  it('keeps a nested reference target for one copied label in a typed column', () => {
    const reference = newDocumentId()
    const copied = tableCellChecklistSource(
      [
        {
          html: `<p>Read <span data-doc-ref="${reference}" data-doc-property="owner">Roadmap</span></p>`,
          text: 'Read Roadmap',
        },
      ],
      'reference',
    )
    expect(copied).toEqual({
      type: 'reference',
      value: { $ref: reference, property: 'owner' },
    })
    expect(tableCellPastedValue(copied, 'reference')).toEqual(copied)
    const sectionRef = {
      type: 'reference',
      value: { $ref: reference, section: 'overview' },
    }
    expect(tableCellPastedValue(sectionRef, 'reference')).toEqual(sectionRef)
  })

  it('falls back to text when several labels have no single typed value', () => {
    const reference = newDocumentId()
    expect(
      tableCellChecklistSource(
        [
          {
            html: `<p>Read <span data-doc-ref="${reference}">Roadmap</span></p>`,
            text: 'Read Roadmap',
          },
          { html: '<p>Ship release</p>', text: 'Ship release' },
        ],
        'reference',
      ),
    ).toBe('Read Roadmap\nShip release')
  })
})

describe('table cell clipboard value', () => {
  const lookups = {
    documents: [{ id: 'doc-1', title: 'Roadmap' }],
    users: [{ id: 'user-1', username: 'alice' }],
  }

  it('round-trips typed values through the custom flavour', () => {
    const value = { type: 'user', value: { $user: 'user-1' } }
    const raw = serializeTableCellClipboard(value)

    expect(TABLE_CELL_CLIPBOARD_MIME).toBe('application/x-planrs-property+json')
    expect(parseTableCellClipboard(raw)).toEqual(value)
    expect(parseTableCellClipboard('')).toBeUndefined()
    expect(parseTableCellClipboard('{"version":0}')).toBeUndefined()
    expect(parseTableCellClipboard('not json')).toBeUndefined()
  })

  it('keeps matching types and converts compatible ones', () => {
    expect(
      tableCellPastedValue(
        { type: 'reference', value: { $ref: 'doc-1' } },
        'reference',
        lookups,
      ),
    ).toEqual({ type: 'reference', value: { $ref: 'doc-1' } })
    expect(
      tableCellPastedValue(
        { type: 'reference', value: { $ref: 'doc-1' } },
        'string',
        lookups,
      ),
    ).toEqual({ type: 'string', value: 'Roadmap' })
    expect(
      tableCellPastedValue(
        { type: 'user', value: { $user: 'user-1' } },
        'string',
        lookups,
      ),
    ).toEqual({ type: 'string', value: '@alice' })
    expect(tableCellPastedValue('Roadmap', 'reference', lookups)).toEqual({
      type: 'reference',
      value: { $ref: 'doc-1' },
    })
    const documentId = newDocumentId()
    expect(tableCellPastedValue(documentId, 'reference')).toEqual({
      type: 'reference',
      value: { $ref: documentId },
    })
    expect(tableCellPastedValue('@alice', 'user', lookups)).toEqual({
      type: 'user',
      value: { $user: 'user-1' },
    })
    expect(
      tableCellPastedValue({ type: 'list', value: ['one', 'two'] }, 'string'),
    ).toEqual({ type: 'string', value: '["one","two"]' })
    expect(tableCellPastedValue('12', 'integer', lookups)).toEqual({
      type: 'integer',
      value: 12,
    })
    expect(tableCellPastedValue('2026-11-26', 'date', lookups)).toEqual({
      type: 'date',
      value: '2026-11-26',
    })
    expect(tableCellPastedValue('1.5', 'float', lookups)).toEqual({
      type: 'float',
      value: 1.5,
    })
    expect(tableCellPastedValue('true', 'boolean', lookups)).toEqual({
      type: 'boolean',
      value: true,
    })
    expect(tableCellPastedValue('false', 'boolean', lookups)).toEqual({
      type: 'boolean',
      value: false,
    })
    expect(tableCellPastedValue('1, 2', 'coordinates', lookups)).toEqual({
      type: 'coordinates',
      value: { lat: 1, lng: 2 },
    })
    expect(tableCellPastedValue('["one","two"]', 'list', lookups)).toEqual({
      type: 'list',
      value: ['one', 'two'],
    })
  })

  it('refuses incompatible source and target types', () => {
    expect(
      tableCellPastedValue(
        { type: 'user', value: { $user: 'user-1' } },
        'integer',
        lookups,
      ),
    ).toBeUndefined()
    expect(
      tableCellPastedValue('not a number', 'integer', lookups),
    ).toBeUndefined()
    expect(
      tableCellPastedValue('missing page', 'reference', lookups),
    ).toBeUndefined()
    expect(
      tableCellPastedValue({ type: 'list', value: ['one'] }, 'dict', lookups),
    ).toBeUndefined()
    expect(
      tableCellPastedValue('javascript:alert(1)', 'url', lookups),
    ).toBeUndefined()
  })

  it('never reinterprets user ids as document refs or vice versa', () => {
    const userRef = newDocumentId()
    const documentRef = newDocumentId()

    expect(
      tableCellPastedValue(
        { type: 'user', value: { $user: userRef } },
        'reference',
      ),
    ).toBeUndefined()
    expect(
      tableCellPastedValue(
        { type: 'reference', value: { $ref: documentRef } },
        'user',
      ),
    ).toBeUndefined()
  })
})

describe('tabAdjacentTableCell', () => {
  const first = newColumnId()
  const second = newColumnId()
  const top = newRowId()
  const bottom = newRowId()
  const config: TableSectionConfig = {
    columns: [
      { id: first, name: 'Name', type: 'string' },
      { id: second, name: 'Status', type: 'string' },
    ],
    rows: [
      { id: top, cells: {} },
      { id: bottom, cells: {} },
    ],
  }

  // FR-TABLE-018
  it('moves to the next and previous cell in the row', () => {
    expect(tabAdjacentTableCell(config, top, first, 1)).toEqual({
      rowRef: top,
      columnId: second,
    })
    expect(tabAdjacentTableCell(config, top, second, -1)).toEqual({
      rowRef: top,
      columnId: first,
    })
  })

  // FR-TABLE-018
  it('continues on the following or preceding row', () => {
    expect(tabAdjacentTableCell(config, top, second, 1)).toEqual({
      rowRef: bottom,
      columnId: first,
    })
    expect(tabAdjacentTableCell(config, bottom, first, -1)).toEqual({
      rowRef: top,
      columnId: second,
    })
  })

  // FR-TABLE-018
  it('has no target past the table so Tab can leave it', () => {
    expect(tabAdjacentTableCell(config, bottom, second, 1)).toBeNull()
    expect(tabAdjacentTableCell(config, top, first, -1)).toBeNull()
    expect(tabAdjacentTableCell(config, newRowId(), first, 1)).toBeNull()
  })
})

describe('tableColumnNameConflict', () => {
  const name: TableColumnConfig = {
    id: newColumnId(),
    name: 'Name',
    type: 'string',
  }
  const status: TableColumnConfig = {
    id: newColumnId(),
    name: 'Status',
    type: 'string',
  }
  const columns = [name, status]

  // FR-TABLE-021 (amended for DR-0060 stage 3)
  it('finds a column with the same name case-insensitively and allows Name alongside Title', () => {
    expect(tableColumnNameConflict(columns, 'Status')).toBe(status)
    expect(tableColumnNameConflict(columns, '  status ')).toBe(status)
    expect(tableColumnNameConflict(columns, 'Title')).toBeNull()
    expect(tableColumnNameConflict(columns, 'Owner')).toBeNull()
    expect(tableColumnNameConflict(columns, 'Status', status.id)).toBeNull()
    expect(tableColumnNameConflict(columns, '')).toBeNull()
  })
})

describe('tableCellDisplayEmpty', () => {
  // FR-TABLE-028
  it('is true for a missing value and for unset typed values', () => {
    expect(tableCellDisplayEmpty(undefined)).toBe(true)
    expect(tableCellDisplayEmpty({ type: 'user', value: null })).toBe(true)
    expect(tableCellDisplayEmpty({ type: 'reference', value: null })).toBe(true)
    expect(tableCellDisplayEmpty({ type: 'integer', value: null })).toBe(true)
    expect(tableCellDisplayEmpty({ type: 'string', value: '' })).toBe(true)
    expect(tableCellDisplayEmpty('')).toBe(true)
  })

  // FR-TABLE-028
  it('is false for values, including zero and false', () => {
    expect(tableCellDisplayEmpty({ type: 'integer', value: 0 })).toBe(false)
    expect(tableCellDisplayEmpty({ type: 'boolean', value: false })).toBe(false)
    expect(tableCellDisplayEmpty({ type: 'string', value: 'x' })).toBe(false)
    expect(
      tableCellDisplayEmpty({ type: 'reference', value: { $ref: 'a' } }),
    ).toBe(false)
  })
})

describe('tableCellValueForColumn', () => {
  // FR-TABLE-029
  it('keeps a value that already has the column type', () => {
    const value = { type: 'integer', value: 4 }
    expect(tableCellValueForColumn(value, 'integer')).toEqual({
      value,
      mismatch: false,
    })
    expect(tableCellValueForColumn('plain', 'string')).toEqual({
      value: 'plain',
      mismatch: false,
    })
  })

  // FR-TABLE-029
  it('reads text that fits the new type as that type', () => {
    expect(
      tableCellValueForColumn({ type: 'string', value: '42' }, 'integer'),
    ).toEqual({ value: { type: 'integer', value: 42 }, mismatch: false })
    expect(
      tableCellValueForColumn({ type: 'string', value: 'yes' }, 'boolean'),
    ).toEqual({ value: { type: 'boolean', value: true }, mismatch: false })
    expect(
      tableCellValueForColumn({ type: 'integer', value: 7 }, 'string'),
    ).toEqual({ value: { type: 'string', value: '7' }, mismatch: false })
  })

  // FR-TABLE-030
  it('flags text that does not fit and keeps it for the writer to replace', () => {
    expect(
      tableCellValueForColumn({ type: 'string', value: 'high' }, 'integer'),
    ).toEqual({ value: { type: 'integer', value: 'high' }, mismatch: true })
    expect(
      tableCellValueForColumn({ type: 'string', value: 'soon' }, 'date'),
    ).toEqual({ value: { type: 'date', value: 'soon' }, mismatch: true })
    expect(
      tableCellValueForColumn({ type: 'string', value: 'ann' }, 'user'),
    ).toEqual({ value: { type: 'user', value: null }, mismatch: true })
    expect(
      tableCellValueForColumn({ type: 'string', value: 'maybe' }, 'boolean'),
    ).toEqual({ value: { type: 'boolean', value: false }, mismatch: true })
  })

  // FR-TABLE-029, FR-TABLE-094
  it('treats a missing or empty value as an empty value of the column type', () => {
    expect(tableCellValueForColumn(undefined, 'integer')).toEqual({
      value: { type: 'integer', value: null },
      mismatch: false,
    })
    expect(tableCellValueForColumn(undefined, 'float')).toEqual({
      value: { type: 'float', value: null },
      mismatch: false,
    })
    expect(
      tableCellValueForColumn({ type: 'string', value: '' }, 'date'),
    ).toEqual({ value: { type: 'date', value: '' }, mismatch: false })
  })
})

describe('tableColumnTypeConvertible', () => {
  // FR-TABLE-072
  it('converts between single values that can be written as text', () => {
    for (const [from, to] of [
      ['string', 'integer'],
      ['integer', 'string'],
      ['float', 'integer'],
      ['string', 'boolean'],
      ['string', 'date'],
      ['url', 'string'],
      ['string', 'color'],
      ['coordinates', 'string'],
    ]) {
      expect(tableColumnTypeConvertible(from ?? '', to ?? '')).toBe(true)
    }
  })

  // FR-TABLE-072
  it('never converts lists, dictionaries, references, or users to another type', () => {
    for (const [from, to] of [
      ['list', 'string'],
      ['string', 'list'],
      ['dict', 'list'],
      ['string', 'dict'],
      ['reference', 'string'],
      ['string', 'reference'],
      ['user', 'string'],
      ['reference', 'user'],
      ['integer', 'user'],
    ]) {
      expect(tableColumnTypeConvertible(from ?? '', to ?? '')).toBe(false)
    }
  })
})

describe('tableColumnConvertedValue', () => {
  // FR-TABLE-071
  it('rewrites a value that reads as the new type as that type', () => {
    expect(
      tableColumnConvertedValue({ type: 'string', value: '12' }, 'integer'),
    ).toEqual({ type: 'integer', value: 12 })
    expect(tableColumnConvertedValue('3.5', 'float')).toEqual({
      type: 'float',
      value: 3.5,
    })
    expect(
      tableColumnConvertedValue({ type: 'integer', value: 7 }, 'string'),
    ).toEqual({ type: 'string', value: '7' })
    expect(
      tableColumnConvertedValue({ type: 'string', value: 'yes' }, 'boolean'),
    ).toEqual({ type: 'boolean', value: true })
  })

  // FR-TABLE-071, FR-TABLE-094
  it('stores the empty value of the new type where the value does not read as it', () => {
    expect(
      tableColumnConvertedValue({ type: 'string', value: 'abc' }, 'integer'),
    ).toEqual({ type: 'integer', value: null })
    expect(
      tableColumnConvertedValue({ type: 'integer', value: null }, 'string'),
    ).toEqual({ type: 'string', value: '' })
    expect(
      tableColumnConvertedValue({ type: 'integer', value: 0 }, 'string'),
    ).toEqual({ type: 'string', value: '0' })
    expect(
      tableColumnConvertedValue({ type: 'string', value: 'soon' }, 'date'),
    ).toEqual({ type: 'date', value: '' })
    expect(
      tableColumnConvertedValue({ type: 'string', value: 'maybe' }, 'boolean'),
    ).toEqual({ type: 'boolean', value: false })
    expect(
      tableColumnConvertedValue(
        { type: 'list', item_type: 'string', value: ['a'] },
        'string',
      ),
    ).toEqual({ type: 'string', value: '' })
    expect(
      tableColumnConvertedValue(
        { type: 'reference', value: { $ref: newDocumentId() } },
        'string',
      ),
    ).toEqual({ type: 'string', value: '' })
  })
})

describe('tableColumnTypeChangeChoices', () => {
  function sampleTable(cellValue: unknown) {
    const column: TableColumnConfig = {
      id: newColumnId(),
      name: 'Estimate',
      type: 'string',
    }
    const row = newRowId()
    const config: TableSectionConfig = {
      columns: [column],
      rows: [
        {
          id: row,
          cells: cellValue === undefined ? {} : { [column.id]: cellValue },
        },
      ],
    }
    return { column, config }
  }

  // FR-TABLE-070, FR-TABLE-105
  it('asks nothing when the type stays, the column is new, or no row holds a value', () => {
    const { column, config } = sampleTable({ type: 'string', value: '12' })
    expect(tableColumnTypeChangeChoices(config, column)).toEqual([])
    expect(
      tableColumnTypeChangeChoices(config, {
        ...column,
        id: newColumnId(),
        type: 'integer',
      }),
    ).toEqual([])
    const empty = sampleTable(undefined)
    expect(
      tableColumnTypeChangeChoices(empty.config, {
        ...empty.column,
        type: 'integer',
      }),
    ).toEqual([])
  })

  // FR-TABLE-070, FR-TABLE-105
  it('offers converting and starting empty in order', () => {
    const { column, config } = sampleTable({ type: 'string', value: '12' })
    const choices = tableColumnTypeChangeChoices(config, {
      ...column,
      type: 'integer',
    })
    expect(choices).toEqual([
      { value: 'convert', unavailable: '' },
      { value: 'empty', unavailable: '' },
    ])
    expect(tableColumnTypeChangeChosen(choices, null)).toBe('convert')
    expect(tableColumnTypeChangeChosen(choices, 'empty')).toBe('empty')
  })

  // FR-TABLE-072, FR-TABLE-080, FR-TABLE-105
  it('says why converting is unavailable between types that never convert', () => {
    const { column, config } = sampleTable({ type: 'string', value: '12' })
    const choices = tableColumnTypeChangeChoices(config, {
      ...column,
      type: 'list',
    })
    expect(choices).toEqual([
      {
        value: 'convert',
        unavailable: 'string values cannot become list values.',
      },
      { value: 'empty', unavailable: '' },
    ])
    expect(tableColumnTypeChangeChosen(choices, 'convert')).toBe('empty')
  })
})

describe('link values and usability formatting in cells', () => {
  const image = newDocumentId()
  const previewed = {
    type: 'url',
    value: {
      href: 'https://example.com/',
      display: 'preview',
      preview: { title: 'Example', image: { blob: image } },
    },
  }

  // FR-PROP-070
  it('copies a link as its href in text and as a link in HTML', () => {
    expect(tableCellClipboardText(previewed)).toBe('https://example.com/')
    expect(tableCellClipboardHtml(previewed)).toBe(
      '<a href="https://example.com/" target="_blank" rel="noopener noreferrer">Example</a>',
    )
    expect(tableCellSelectionText(previewed)).toBeNull()
  })

  // FR-PROP-070
  it('pastes a link copied from planrs with its display and preview', () => {
    const copied = parseTableCellClipboard(serializeTableCellClipboard(previewed))
    expect(tableCellPastedValue(copied, 'url')).toEqual(previewed)
    expect(tableCellPastedValue(copied, 'string')).toEqual({
      type: 'string',
      value: 'https://example.com/',
    })
    expect(
      tableCellPastedValue(
        {
          type: 'url',
          value: { href: 'https://example.com/', preview: { title: '' } },
        },
        'url',
      ),
    ).toEqual({ type: 'url', value: { href: 'https://example.com/' } })
    expect(
      tableCellPastedValue(
        { type: 'url', value: { href: 'javascript:alert(1)' } },
        'url',
      ),
    ).toBeUndefined()
    expect(tableCellPastedValue({ type: 'url', value: null }, 'url')).toEqual({
      type: 'url',
      value: null,
    })
  })

  // FR-PROP-064
  it('pastes text as a link without a preview', () => {
    expect(tableCellPastedValue(' https://example.com ', 'url')).toEqual({
      type: 'url',
      value: { href: 'https://example.com/' },
    })
  })

  // FR-PROP-064
  it('reads a pasted HTML link only for a url column', () => {
    const html = '<p>See <a href="https://example.com/docs">the docs</a></p>'
    expect(tableCellValueFromHtml(html, 'url')).toEqual({
      type: 'url',
      value: { href: 'https://example.com/docs' },
    })
    expect(tableCellValueFromHtml(html, 'string')).toBeUndefined()
    expect(tableCellValueFromHtml(html)).toBeUndefined()
    expect(
      tableCellValueFromHtml('<a href="javascript:alert(1)">x</a>', 'url'),
    ).toBeUndefined()
  })

  // FR-PROP-064, FR-TABLE-028
  it('shows a url value that is not a link as empty', () => {
    expect(tableCellDisplayEmpty({ type: 'url', value: null })).toBe(true)
    expect(
      tableCellDisplayEmpty({ type: 'url', value: 'https://example.com/' }),
    ).toBe(true)
    expect(tableCellDisplayEmpty(previewed)).toBe(false)
    expect(tableCellSelectionText({ type: 'url', value: 'x' })).toBe('')
  })

  // FR-PROP-064, FR-TABLE-029, FR-TABLE-030
  it('reads text as a link for a url column and starts text that is not one empty', () => {
    expect(
      tableCellValueForColumn(
        { type: 'string', value: 'https://example.com' },
        'url',
      ),
    ).toEqual({
      value: { type: 'url', value: { href: 'https://example.com/' } },
      mismatch: false,
    })
    expect(
      tableCellValueForColumn({ type: 'string', value: 'soon' }, 'url'),
    ).toEqual({ value: { type: 'url', value: null }, mismatch: true })
    expect(tableColumnConvertedValue(previewed, 'string')).toEqual({
      type: 'string',
      value: 'https://example.com/',
    })
    expect(
      tableColumnConvertedValue({ type: 'integer', value: 3 }, 'url'),
    ).toEqual({ type: 'url', value: null })
  })

  // FR-TABLE-028, FR-TABLE-094
  it('treats empty list, dict, and unset numeric cells as empty placeholders', () => {
    expect(
      tableCellDisplayEmpty({ type: 'list', item_type: 'string', value: [] }),
    ).toBe(true)
    expect(
      tableCellDisplayEmpty({
        type: 'list',
        item_type: 'string',
        value: ['tag'],
      }),
    ).toBe(false)
    expect(
      tableCellDisplayEmpty({ type: 'dict', item_type: 'string', value: {} }),
    ).toBe(true)
    expect(
      tableCellDisplayEmpty({
        type: 'dict',
        item_type: 'string',
        value: { key: 'val' },
      }),
    ).toBe(false)
    expect(tableCellDisplayEmpty(emptyTableCellValue('integer'))).toBe(true)
    expect(tableCellDisplayEmpty(emptyTableCellValue('float'))).toBe(true)
    expect(tableCellDisplayEmpty({ type: 'integer', value: 0 })).toBe(false)
  })

  // FR-TABLE-098
  it('glues a leading emoji icon to the first word with a non-breaking space', () => {
    expect(glueLeadingIcon('🔒 Read-only table entry')).toBe(
      '🔒\u00A0Read-only table entry',
    )
    expect(glueLeadingIcon('📄 UT-Table-Check')).toBe('📄\u00A0UT-Table-Check')
    expect(glueLeadingIcon('Plain page title')).toBe('Plain page title')
  })
})
