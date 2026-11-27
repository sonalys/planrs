import { describe, expect, it } from 'vitest'
import {
  adjacentTableCell,
  parseTableCellFocusKey,
  TABLE_CELL_FOCUS_PREFIX,
  tableCellCanWrite,
  tableCellClipboardHtml,
  tableCellClipboardText,
  tableCellConfig,
  tableCellFocusKey,
  tableCellKey,
  tableCellNextValue,
  tableCellRedacted,
  tableCellSelectionText,
  tableCellSourceId,
  tableCellValueUnchanged,
} from './tableCells'
import {
  newColumnId,
  newDocumentId,
  newLocalRowId,
  tryColumnId,
  tryTableRowKey,
} from './ids'
import type { TableColumnConfig, TableSectionConfig } from './types'

function linkedTable() {
  const column: TableColumnConfig = {
    id: newColumnId(),
    name: 'Owner',
    type: 'reference',
  }
  const row = newDocumentId()
  const source = newDocumentId()
  const config: TableSectionConfig = {
    columns: [column],
    rows: [{ $ref: row }],
    cells: {
      [tableCellKey(row, column.id)]: { $ref: source, path: 'title' },
    },
  }
  return { config, row, column, source }
}

describe('table cell identity', () => {
  it('accepts document, local-row, and column UUIDs only', () => {
    const documentRow = newDocumentId()
    const localRow = newLocalRowId()
    const columnId = newColumnId()

    expect(tryTableRowKey(documentRow)).toBe(documentRow)
    expect(tryTableRowKey(localRow)).toBe(localRow)
    expect(tryTableRowKey('row-1')).toBeNull()
    expect(tryColumnId(columnId)).toBe(columnId)
    expect(tryColumnId('column-1')).toBeNull()
  })
})

describe('table cell access', () => {
  it('resolves the linked source document for a cell', () => {
    const { config, row, column, source } = linkedTable()
    expect(tableCellConfig(config, row, column)).toEqual({
      $ref: source,
      path: 'title',
    })
    expect(tableCellSourceId(config, row, column)).toBe(source)
  })

  it('only allows inline edits when the source document is writable', () => {
    const { config, row, column, source } = linkedTable()
    expect(tableCellCanWrite(config, row, column, (id) => id === source)).toBe(
      true,
    )
    expect(tableCellCanWrite(config, row, column, () => false)).toBe(false)
  })

  it('redacts cells whose source document is unreadable', () => {
    const { config, row, column, source } = linkedTable()
    expect(
      tableCellRedacted(config, row, column, (id) => id === source, {}),
    ).toBe(false)
    expect(tableCellRedacted(config, row, column, () => false, {})).toBe(true)
    expect(
      tableCellRedacted(config, row, column, () => true, { [source]: true }),
    ).toBe(true)
  })

  it('detects inline cell edits that keep the same value', () => {
    // Title columns store a plain string.
    expect(tableCellValueUnchanged('title', 'Roadmap', null, 'Roadmap')).toBe(
      true,
    )
    expect(tableCellValueUnchanged('title', 'Roadmap', null, 'Other')).toBe(
      false,
    )

    // Typed property objects are stored whole.
    const typed = { type: 'string', value: 'Owner' }
    expect(tableCellValueUnchanged('owner', typed, typed, 'Owner')).toBe(true)
    expect(
      tableCellValueUnchanged(
        'owner',
        typed,
        { type: 'string', value: 'Owner' },
        'Owner',
      ),
    ).toBe(true)
    expect(
      tableCellValueUnchanged(
        'owner',
        typed,
        { type: 'string', value: 'Other' },
        'Other',
      ),
    ).toBe(false)

    // Plain scalar properties use the editor scalar.
    expect(tableCellValueUnchanged('status', 'Open', null, 'Open')).toBe(true)
    expect(tableCellValueUnchanged('status', 'Open', null, 'Done')).toBe(false)
    expect(tableCellNextValue('title', undefined, null, 'New')).toBe('New')
  })

  it('does not treat cells without a linked source as writable or redacted', () => {
    const { config, row, column } = linkedTable()
    config.cells = {}
    expect(tableCellSourceId(config, row, column)).toBeNull()
    expect(tableCellCanWrite(config, row, column, () => true)).toBe(false)
    expect(tableCellRedacted(config, row, column, () => false, {})).toBe(false)
  })
})

describe('table cell navigation', () => {
  it('moves across columns and rows', () => {
    const first: TableColumnConfig = {
      id: newColumnId(),
      name: 'Title',
      type: 'text',
    }
    const second: TableColumnConfig = {
      id: newColumnId(),
      name: 'Owner',
      type: 'reference',
    }
    const topRow = newDocumentId()
    const bottomRow = newDocumentId()
    const config: TableSectionConfig = {
      columns: [first, second],
      rows: [{ $ref: topRow }, { $ref: bottomRow }],
      cells: {},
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
      type: 'text',
    }
    const second: TableColumnConfig = {
      id: newColumnId(),
      name: 'Status',
      type: 'text',
    }
    const firstRow = newDocumentId()
    const secondRow = newDocumentId()
    const config: TableSectionConfig = {
      columns: [first, second],
      rows: [{ $ref: firstRow }, { $ref: secondRow }],
      cells: {},
    }
    const originalKey = tableCellKey(firstRow, first.id)
    const reordered: TableSectionConfig = {
      ...config,
      columns: [second, first],
      rows: [{ $ref: secondRow }, { $ref: firstRow }],
    }

    expect(tableCellKey(firstRow, first.id)).toBe(originalKey)
    expect(tableCellConfig(reordered, firstRow, first)).toBe(
      tableCellConfig(config, firstRow, first),
    )
    // Navigation follows the new visual order while still returning stable ids.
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
      type: 'text',
    }
    const row = newDocumentId()
    const config: TableSectionConfig = {
      columns: [column],
      rows: [{ $ref: row }],
      cells: {},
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
      type: 'text',
    }
    const row = newDocumentId()
    const config: TableSectionConfig = {
      columns: [column],
      rows: [{ $ref: row }],
      cells: {},
    }

    expect(
      adjacentTableCell(config, newDocumentId(), column.id, 'down'),
    ).toBeNull()
    expect(adjacentTableCell(config, row, newColumnId(), 'right')).toBeNull()
  })
})

describe('table cell focus keys', () => {
  it('round-trips a document row and column', () => {
    const row = newDocumentId()
    const column = newColumnId()
    const key = tableCellFocusKey(row, column)

    expect(key).toBe(`${TABLE_CELL_FOCUS_PREFIX}${row}|${column}`)
    expect(parseTableCellFocusKey(key)).toEqual({
      rowRef: row,
      columnId: column,
    })
  })

  it('round-trips local rows and rejects malformed keys', () => {
    const localRow = newLocalRowId()
    const column = newColumnId()
    const documentRow = newDocumentId()

    expect(parseTableCellFocusKey(tableCellFocusKey(localRow, column))).toEqual(
      { rowRef: localRow, columnId: column },
    )
    expect(parseTableCellFocusKey('cell:nope|invalid')).toBeNull()
    expect(parseTableCellFocusKey(`cell:${documentRow}`)).toBeNull()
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
      tableCellSelectionText({ type: 'url', value: 'https://example.com' }),
    ).toBe('https://example.com')
    expect(tableCellSelectionText({ type: 'integer', value: 12 })).toBe('12')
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
      new Date('2026-11-26T00:00:00').toLocaleDateString(),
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
