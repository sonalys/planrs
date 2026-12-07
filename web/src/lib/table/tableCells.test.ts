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
  tableCellCanWrite,
  tableCellChecklistSource,
  tableCellClipboardHtml,
  tableCellClipboardText,
  tableCellConfig,
  tableCellFocusKey,
  tableCellKey,
  tableCellNextValue,
  tableCellPastedValue,
  tableCellRedacted,
  tableCellReferenceDisplay,
  tableCellSelectionText,
  tableCellSourceId,
  tableCellValueUnchanged,
  tableDocValuesAfterSave,
  tableOwnedPageIds,
  tableRowBinding,
  tableCellDisplayEmpty,
  tableCellDisplayValue,
  tableCellIsColumnBinding,
  tableCellNeedsLink,
  tableCellValueForColumn,
  tableCellValueFromHtml,
  tableColumnConvertedValue,
  tableColumnIsReference,
  tableColumnLinksByHand,
  tableColumnNameConflict,
  tableColumnPathHolder,
  tableColumnTypeChangeChoices,
  tableColumnTypeChangeChosen,
  tableColumnTypeChangePlan,
  tableColumnTypeConvertible,
  tableRowStoredTitle,
  tabAdjacentTableCell,
} from './tableCells'
import {
  newColumnId,
  newDocumentId,
  newLocalRowId,
  newSectionId,
  tryColumnId,
  tryTableRowKey,
} from '@/lib/models/ids'
import type { TableColumnConfig, TableSectionConfig } from '@/lib/models/types'

/*
 * Requirements: each cell independently links the attribute it displays, so
 * one row can surface properties from several documents. A reference column's
 * cell linked to a page that exists on its own renders its field as a
 * reference to that page; every other column shows its value as its type
 * does, a title as text, and cells linked to pages created just to back a
 * table row keep normal value rendering.
 * Adding or first filling a draft row creates its page document, adds one
 * property per column, and links every cell to the matching property.
 * Clicking a reference opens the document, while clicking elsewhere in the
 * cell does not navigate. Reference text opens the document; the chain
 * icon re-links or unlinks the cell. Inline edits only apply when the source
 * document is writable, and unreadable sources are redacted. Up/Down move to
 * the cell above/below in the same column, falling back to the adjacent
 * section at the first/last row. Shift+Enter inserts a hard break in multiline
 * cells; plain Enter commits.
 */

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

  // FR-TABLE-064
  it('collects documents made for a table and leaves pages of their own', () => {
    const rowPage = newDocumentId()
    const subscribedRowPage = newDocumentId()
    const existingPage = newDocumentId()
    const table = newSectionId()

    expect(
      tableOwnedPageIds(
        [
          { id: rowPage, properties: { source: table } },
          { id: existingPage, properties: { title: 'Roadmap' } },
        ],
        {
          [subscribedRowPage]: { source: table },
          [existingPage]: { source: '' },
          'not-a-document': { source: table },
        },
      ),
    ).toEqual(new Set([rowPage, subscribedRowPage]))
  })

  it('keeps other row cell values when a saved snapshot is partial', () => {
    const status = { type: 'string', value: 'In review' }
    const due = { type: 'date', value: '2026-12-01' }
    const next = { type: 'date', value: '2026-12-05' }

    expect(
      tableDocValuesAfterSave({ Status: status, Due: due }, null, 'Due', next),
    ).toEqual({ Status: status, Due: next })
    expect(
      tableDocValuesAfterSave(
        { Status: status, Due: due },
        { Due: next, title: 'Release' },
        'Due',
        next,
      ),
    ).toEqual({ Status: status, Due: next, title: 'Release' })
  })

  // FR-TABLE-064
  it('turns fields from existing pages into page references only', () => {
    const { config, row, column, source } = linkedTable()

    expect(tableCellReferenceDisplay(config, row, column, new Set())).toEqual({
      $ref: source,
      path: 'title',
    })

    config.cells[tableCellKey(row, column.id)] = { $ref: source, path: 'owner' }
    expect(tableCellReferenceDisplay(config, row, column, new Set())).toEqual({
      $ref: source,
      path: 'owner',
    })

    config.cells[tableCellKey(row, column.id)] = { $ref: source, path: '' }
    expect(tableCellReferenceDisplay(config, row, column, new Set())).toEqual({
      $ref: source,
      path: 'title',
    })

    expect(
      tableCellReferenceDisplay(config, row, column, new Set([source])),
    ).toBeNull()

    config.cells = {}
    expect(tableCellReferenceDisplay(config, row, column, new Set())).toBeNull()
  })

  // FR-TABLE-063
  it('never links a field of a column that is not a reference column', () => {
    const { config, row, column } = linkedTable()

    for (const type of ['string', 'url', 'integer', 'boolean', 'date', 'list']) {
      const typed = { ...column, type }
      config.cells[tableCellKey(row, column.id)] = {
        $ref: newDocumentId(),
        path: 'owner',
      }
      expect(
        tableCellReferenceDisplay(config, row, typed, new Set()),
      ).toBeNull()
      config.cells[tableCellKey(row, column.id)] = {
        $ref: newDocumentId(),
        path: 'title',
      }
      expect(
        tableCellReferenceDisplay(config, row, typed, new Set()),
      ).toBeNull()
    }
  })

  // FR-TABLE-068
  it('shows a title cell as text outside a reference column', () => {
    const { column, source } = linkedTable()
    const titleReference = { type: 'reference', value: { $ref: source } }
    const name = { ...column, name: 'Name', type: 'string' }

    for (const path of ['title', '']) {
      expect(
        tableCellDisplayValue(
          { $ref: source, path },
          name,
          titleReference,
          'Roadmap',
        ),
      ).toEqual({ type: 'string', value: 'Roadmap' })
    }
    // An untitled page shows the empty placeholder, as any empty text does.
    expect(
      tableCellDisplayEmpty(
        tableCellDisplayValue(
          { $ref: source, path: 'title' },
          name,
          titleReference,
          '',
        ),
      ),
    ).toBe(true)
  })

  // FR-TABLE-064, FR-TABLE-068
  it('keeps the stored value of every other cell', () => {
    const { column, source } = linkedTable()
    const titleReference = { type: 'reference', value: { $ref: source } }
    const status = { type: 'string', value: 'Done' }

    expect(
      tableCellDisplayValue(
        { $ref: source, path: 'title' },
        column,
        titleReference,
        'Roadmap',
      ),
    ).toBe(titleReference)
    expect(
      tableCellDisplayValue(
        { $ref: source, path: 'status' },
        { ...column, type: 'string' },
        status,
        'Roadmap',
      ),
    ).toBe(status)
    expect(
      tableCellDisplayValue(null, { ...column, type: 'string' }, undefined, ''),
    ).toBeUndefined()
  })

  // FR-TABLE-065
  it('treats only reference columns as linkable', () => {
    expect(tableColumnIsReference({ type: 'reference' })).toBe(true)
    for (const type of ['string', 'url', 'user', 'integer', 'list', '']) {
      expect(tableColumnIsReference({ type })).toBe(false)
    }
  })

  it('binds a new row page to every column property', () => {
    const row = newDocumentId()
    const name: TableColumnConfig = {
      id: newColumnId(),
      name: 'Name',
      type: 'string',
    }
    const status: TableColumnConfig = {
      id: newColumnId(),
      name: 'Status',
      type: 'reference',
    }
    const title: TableColumnConfig = {
      id: newColumnId(),
      name: 'Title',
      type: 'string',
    }
    const summary: TableColumnConfig = {
      id: newColumnId(),
      name: 'Summary',
      type: 'integer',
    }
    const done: TableColumnConfig = {
      id: newColumnId(),
      name: 'Done',
      type: 'boolean',
    }
    const reserved: TableColumnConfig = {
      id: newColumnId(),
      name: 'parent',
      type: 'string',
    }
    const blank: TableColumnConfig = {
      id: newColumnId(),
      name: '   ',
      type: 'string',
    }
    const duplicate: TableColumnConfig = {
      id: newColumnId(),
      name: 'Status',
      type: 'integer',
    }

    const binding = tableRowBinding(row, [
      name,
      status,
      title,
      summary,
      done,
      reserved,
      blank,
      duplicate,
    ])

    expect(binding.properties).toEqual({
      Status: { type: 'reference', value: null },
      Summary: { type: 'integer', value: null },
      Done: { type: 'boolean', value: false },
    })
    expect(binding.cells[tableCellKey(row, name.id)]).toEqual({
      $ref: row,
      path: 'title',
    })
    expect(binding.cells[tableCellKey(row, status.id)]).toEqual({
      $ref: row,
      path: 'Status',
    })
    expect(binding.cells[tableCellKey(row, title.id)]).toEqual({
      $ref: row,
      path: 'title',
    })
    expect(binding.cells[tableCellKey(row, summary.id)]).toEqual({
      $ref: row,
      path: 'Summary',
    })
    expect(binding.cells[tableCellKey(row, done.id)]).toEqual({
      $ref: row,
      path: 'Done',
    })
    expect(binding.cells[tableCellKey(row, duplicate.id)]).toEqual({
      $ref: row,
      path: 'Status',
    })
    expect(binding.cells[tableCellKey(row, reserved.id)]).toBeUndefined()
    expect(binding.cells[tableCellKey(row, blank.id)]).toBeUndefined()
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

describe('tableRowStoredTitle', () => {
  // FR-TABLE-014
  it('is empty for an untitled row so the editor does not start from a label', () => {
    expect(tableRowStoredTitle(undefined)).toBe('')
    expect(tableRowStoredTitle({ title: '' })).toBe('')
    expect(tableRowStoredTitle({ source: newSectionId() })).toBe('')
  })

  it('returns the stored title as plain text', () => {
    expect(tableRowStoredTitle({ title: 'Ship v1' })).toBe('Ship v1')
    expect(tableRowStoredTitle({ title: '<p>Ship <b>v1</b></p>' })).toBe(
      'Ship v1',
    )
    expect(
      tableRowStoredTitle({ title: { type: 'string', value: 'Typed' } }),
    ).toBe('Typed')
  })
})

describe('tabAdjacentTableCell', () => {
  const first = newColumnId()
  const second = newColumnId()
  const top = newDocumentId()
  const bottom = newDocumentId()
  const config = {
    columns: [
      { id: first, name: 'Name', type: 'string' },
      { id: second, name: 'Status', type: 'string' },
    ],
    rows: [{ $ref: top }, { $ref: bottom }],
    cells: {},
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
    expect(tabAdjacentTableCell(config, newDocumentId(), first, 1)).toBeNull()
  })
})

describe('tableColumnPathHolder', () => {
  // FR-TABLE-021
  it('finds a renamed column that still reads the property a new name would use', () => {
    const renamed = { id: newColumnId(), name: 'State', type: 'string' }
    const row = newDocumentId()
    const config: TableSectionConfig = {
      columns: [renamed],
      rows: [{ $ref: row }],
      cells: { [tableCellKey(row, renamed.id)]: { $ref: row, path: 'Status' } },
    }

    expect(tableColumnPathHolder(config, 'Status')).toBe(renamed)
    expect(tableColumnPathHolder(config, 'Status', renamed.id)).toBeNull()
    expect(tableColumnPathHolder(config, 'Owner')).toBeNull()
  })
})

describe('tableColumnNameConflict', () => {
  const name = { id: newColumnId(), name: 'Name', type: 'string' }
  const status = { id: newColumnId(), name: 'Status', type: 'string' }
  const columns = [name, status]

  // FR-TABLE-021
  it('finds a column with the same name, ignoring surrounding spaces', () => {
    expect(tableColumnNameConflict(columns, 'Status')).toBe(status)
    expect(tableColumnNameConflict(columns, '  Status ')).toBe(status)
  })

  // FR-TABLE-021
  it('treats Name and Title as the same column because both are the row title', () => {
    expect(tableColumnNameConflict(columns, 'Title')).toBe(name)
    expect(tableColumnNameConflict(columns, 'title')).toBe(name)
  })

  // FR-TABLE-021
  it('allows a new name and the column keeping its own name', () => {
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

describe('tableCellIsColumnBinding', () => {
  const rowRef = newDocumentId()
  const column = { id: newColumnId(), name: 'Status', type: 'string' }

  // FR-TABLE-029
  it('is true only for the column property on the row page itself', () => {
    expect(
      tableCellIsColumnBinding({ $ref: rowRef, path: 'Status' }, rowRef, column),
    ).toBe(true)
    expect(
      tableCellIsColumnBinding({ $ref: rowRef, path: 'done' }, rowRef, column),
    ).toBe(false)
    expect(
      tableCellIsColumnBinding(
        { $ref: newDocumentId(), path: 'Status' },
        rowRef,
        column,
      ),
    ).toBe(false)
    expect(
      tableCellIsColumnBinding(
        { $ref: rowRef, path: 'title' },
        rowRef,
        { ...column, name: 'Name' },
      ),
    ).toBe(false)
  })
})

/*
 * Changing a column type (FR-TABLE-070 to FR-TABLE-081, DR-0043): convert,
 * start empty, or unlink. Only row documents made for the table are written,
 * never a title, never a page of its own or another page a cell reads.
 */
function typeChangeTable() {
  const column: TableColumnConfig = {
    id: newColumnId(),
    name: 'Estimate',
    type: 'string',
  }
  const owned = newDocumentId()
  const ownedEmpty = newDocumentId()
  const ownedUnlinked = newDocumentId()
  const page = newDocumentId()
  const handLinked = newDocumentId()
  const elsewhere = newDocumentId()
  const local = newLocalRowId()
  const config: TableSectionConfig = {
    columns: [column],
    rows: [
      { $ref: owned },
      { $ref: ownedEmpty },
      { $ref: ownedUnlinked },
      { $ref: page },
      { $ref: handLinked },
      { $ref: local },
    ],
    cells: {
      [tableCellKey(owned, column.id)]: { $ref: owned, path: 'Estimate' },
      [tableCellKey(ownedEmpty, column.id)]: {
        $ref: ownedEmpty,
        path: 'Estimate',
      },
      [tableCellKey(page, column.id)]: { $ref: page, path: 'Estimate' },
      [tableCellKey(handLinked, column.id)]: {
        $ref: elsewhere,
        path: 'Estimate',
      },
    },
  }
  const ownedRows = new Set<string>([
    owned,
    ownedEmpty,
    ownedUnlinked,
    handLinked,
  ])
  const ownsRow = (id: string) => ownedRows.has(id)
  return {
    column,
    config,
    ownsRow,
    owned,
    ownedEmpty,
    ownedUnlinked,
    page,
    handLinked,
    elsewhere,
  }
}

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
    // A value of a type that never converts, held by a column of another.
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
  // FR-TABLE-070
  it('asks nothing when the type stays or the column is new', () => {
    const { column, config, ownsRow } = typeChangeTable()
    expect(tableColumnTypeChangeChoices(config, column, ownsRow)).toEqual([])
    expect(
      tableColumnTypeChangeChoices(
        config,
        { ...column, id: newColumnId(), type: 'integer' },
        ownsRow,
      ),
    ).toEqual([])
  })

  // FR-TABLE-070
  it('offers converting, starting empty, and unlinking, in that order', () => {
    const { column, config, ownsRow } = typeChangeTable()
    const choices = tableColumnTypeChangeChoices(
      config,
      { ...column, type: 'integer' },
      ownsRow,
    )
    expect(choices).toEqual([
      { value: 'convert', unavailable: '' },
      { value: 'empty', unavailable: '' },
      { value: 'unlink', unavailable: '' },
    ])
    expect(tableColumnTypeChangeChosen(choices, null)).toBe('convert')
    expect(tableColumnTypeChangeChosen(choices, 'unlink')).toBe('unlink')
  })

  // FR-TABLE-072, FR-TABLE-080
  it('says why converting is unavailable between types that never convert', () => {
    const { column, config, ownsRow } = typeChangeTable()
    const choices = tableColumnTypeChangeChoices(
      config,
      { ...column, type: 'list' },
      ownsRow,
    )
    expect(choices[0]).toEqual({
      value: 'convert',
      unavailable: 'string values cannot become list values.',
    })
    // A pick that is not available gives way to the first one that is.
    expect(tableColumnTypeChangeChosen(choices, 'convert')).toBe('empty')
  })

  // FR-TABLE-080
  it('says why a choice has nothing to act on', () => {
    const column: TableColumnConfig = {
      id: newColumnId(),
      name: 'Estimate',
      type: 'string',
    }
    const page = newDocumentId()
    // Only a page of its own, linked: nothing of the table's to rewrite.
    const config: TableSectionConfig = {
      columns: [column],
      rows: [{ $ref: page }],
      cells: { [tableCellKey(page, column.id)]: { $ref: page, path: 'Estimate' } },
    }
    expect(
      tableColumnTypeChangeChoices(
        config,
        { ...column, type: 'integer' },
        () => false,
      ),
    ).toEqual([
      {
        value: 'convert',
        unavailable: 'No row of this table holds a value for this column.',
      },
      {
        value: 'empty',
        unavailable: 'No row of this table can hold a value for this column.',
      },
      { value: 'unlink', unavailable: '' },
    ])
    // Nothing linked and nothing to rewrite: nothing to ask.
    expect(
      tableColumnTypeChangeChoices(
        { ...config, cells: {} },
        { ...column, type: 'integer' },
        () => false,
      ),
    ).toEqual([])
  })

  // FR-TABLE-079, FR-TABLE-080
  it('does not offer rewriting a column that shows row titles', () => {
    const column: TableColumnConfig = {
      id: newColumnId(),
      name: 'Name',
      type: 'reference',
    }
    const row = newDocumentId()
    const config: TableSectionConfig = {
      columns: [column],
      rows: [{ $ref: row }],
      cells: { [tableCellKey(row, column.id)]: { $ref: row, path: 'title' } },
    }
    const choices = tableColumnTypeChangeChoices(
      config,
      { ...column, type: 'string' },
      () => true,
    )
    expect(choices.map((choice) => choice.unavailable === '')).toEqual([
      false,
      false,
      true,
    ])
  })
})

describe('tableColumnTypeChangePlan', () => {
  // FR-TABLE-071, FR-TABLE-079
  it('converts only the values the table’s own row documents hold', () => {
    const { column, config, ownsRow, owned, ownedEmpty } = typeChangeTable()
    const next = { ...column, type: 'integer' }
    const plan = tableColumnTypeChangePlan(config, next, 'convert', ownsRow)

    expect(plan.config.columns).toEqual([next])
    expect(plan.config.cells).toEqual(config.cells)
    expect(plan.rewrites).toEqual([
      { id: owned, path: 'Estimate' },
      { id: ownedEmpty, path: 'Estimate' },
    ])
  })

  // FR-TABLE-073, FR-TABLE-079
  it('starts every row document of the table empty and links its cell', () => {
    const {
      column,
      config,
      ownsRow,
      owned,
      ownedEmpty,
      ownedUnlinked,
      page,
      handLinked,
      elsewhere,
    } = typeChangeTable()
    const next = { ...column, type: 'integer' }
    const plan = tableColumnTypeChangePlan(config, next, 'empty', ownsRow)

    expect(plan.rewrites).toEqual([
      { id: owned, path: 'Estimate' },
      { id: ownedEmpty, path: 'Estimate' },
      { id: ownedUnlinked, path: 'Estimate' },
    ])
    expect(plan.config.cells[tableCellKey(ownedUnlinked, column.id)]).toEqual({
      $ref: ownedUnlinked,
      path: 'Estimate',
    })
    // A page of its own and a cell reading another page stay as they were.
    expect(plan.config.cells[tableCellKey(page, column.id)]).toEqual({
      $ref: page,
      path: 'Estimate',
    })
    expect(plan.config.cells[tableCellKey(handLinked, column.id)]).toEqual({
      $ref: elsewhere,
      path: 'Estimate',
    })
  })

  // FR-TABLE-073, FR-TABLE-079
  it('leaves the link of a row not confirmed yet until its document is', () => {
    const { column, config, ownsRow, owned, ownedUnlinked } = typeChangeTable()
    const plan = tableColumnTypeChangePlan(
      config,
      { ...column, type: 'integer' },
      'empty',
      ownsRow,
      (id) => id !== ownedUnlinked,
    )
    expect(plan.rewrites.map((rewrite) => rewrite.id)).toContain(ownedUnlinked)
    expect(plan.linkAfterRewrite).toEqual([
      { id: ownedUnlinked, path: 'Estimate' },
    ])
    expect(
      plan.config.cells[tableCellKey(ownedUnlinked, column.id)],
    ).toBeUndefined()
    expect(plan.config.cells[tableCellKey(owned, column.id)]).toEqual({
      $ref: owned,
      path: 'Estimate',
    })
  })

  // FR-TABLE-078
  it('makes an unlinked column an ordinary one again when it starts empty', () => {
    const { column, config, ownsRow } = typeChangeTable()
    const unlinked: TableColumnConfig = { ...column, unlinked: true }
    const plan = tableColumnTypeChangePlan(
      { ...config, columns: [unlinked] },
      { ...unlinked, type: 'integer' },
      'empty',
      ownsRow,
    )
    expect(plan.config.columns).toEqual([{ ...column, type: 'integer' }])
    // Converting keeps the column unlinked.
    expect(
      tableColumnTypeChangePlan(
        { ...config, columns: [unlinked] },
        { ...unlinked, type: 'integer' },
        'convert',
        ownsRow,
      ).config.columns,
    ).toEqual([{ ...unlinked, type: 'integer' }])
  })

  // FR-TABLE-074
  it('unlinks every cell of the column and rewrites nothing', () => {
    const { column, config, ownsRow, owned } = typeChangeTable()
    const other: TableColumnConfig = {
      id: newColumnId(),
      name: 'Owner',
      type: 'string',
    }
    const kept = {
      [tableCellKey(owned, other.id)]: { $ref: owned, path: 'Owner' },
    }
    const plan = tableColumnTypeChangePlan(
      {
        ...config,
        columns: [column, other],
        cells: { ...config.cells, ...kept },
      },
      { ...column, type: 'integer' },
      'unlink',
      ownsRow,
    )
    expect(plan.rewrites).toEqual([])
    expect(plan.config.cells).toEqual(kept)
    expect(plan.config.columns).toEqual([
      { ...column, type: 'integer', unlinked: true },
      other,
    ])
  })
})

describe('tableColumnLinksByHand', () => {
  // FR-TABLE-065, FR-TABLE-075
  it('links a reference column and an unlinked column by hand only', () => {
    expect(tableColumnLinksByHand({ type: 'reference' })).toBe(true)
    expect(tableColumnLinksByHand({ type: 'integer', unlinked: true })).toBe(
      true,
    )
    expect(tableColumnLinksByHand({ type: 'integer' })).toBe(false)
  })
})

describe('tableRowBinding of an unlinked column', () => {
  // FR-TABLE-077
  it('leaves a new row’s cell of an unlinked column unlinked', () => {
    const row = newDocumentId()
    const status: TableColumnConfig = {
      id: newColumnId(),
      name: 'Status',
      type: 'string',
    }
    const estimate: TableColumnConfig = {
      id: newColumnId(),
      name: 'Estimate',
      type: 'integer',
      unlinked: true,
    }
    const binding = tableRowBinding(row, [status, estimate])
    expect(binding.properties).toEqual({
      Status: { type: 'string', value: '' },
    })
    expect(Object.keys(binding.cells)).toEqual([tableCellKey(row, status.id)])
  })
})

describe('tableCellNeedsLink', () => {
  // FR-TABLE-082
  it('marks a cell that must be linked by hand and is not yet', () => {
    const row = newDocumentId()
    const local = newLocalRowId()
    const owner: TableColumnConfig = {
      id: newColumnId(),
      name: 'Owner',
      type: 'reference',
    }
    const estimate: TableColumnConfig = {
      id: newColumnId(),
      name: 'Estimate',
      type: 'integer',
      unlinked: true,
    }
    const status: TableColumnConfig = {
      id: newColumnId(),
      name: 'Status',
      type: 'string',
    }
    const config: TableSectionConfig = {
      columns: [owner, estimate, status],
      rows: [{ $ref: row }, { $ref: local }],
      cells: {
        [tableCellKey(row, estimate.id)]: { $ref: row, path: 'Effort' },
      },
    }
    expect(tableCellNeedsLink(config, row, owner)).toBe(true)
    expect(tableCellNeedsLink(config, local, estimate)).toBe(true)
    // Linked, or linked to the row page on its own when opened.
    expect(tableCellNeedsLink(config, row, estimate)).toBe(false)
    expect(tableCellNeedsLink(config, row, status)).toBe(false)
  })
})

describe('link values in cells', () => {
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
    // The title is shown, not the href, so a selection is a chip.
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
    // The clipboard is untrusted: a broken preview is dropped, a broken link
    // is refused.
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
