import { describe, expect, it } from 'vitest'
import {
  tableCellCanWrite,
  tableCellConfig,
  tableCellKey,
  tableCellNextValue,
  tableCellRedacted,
  tableCellSelectionText,
  tableCellSourceId,
  tableCellValueUnchanged,
} from './tableCells'
import { newColumnId, newDocumentId } from './ids'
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
    expect(
      tableCellCanWrite(config, row, column, (id) => id === source),
    ).toBe(true)
    expect(
      tableCellCanWrite(config, row, column, () => false),
    ).toBe(false)
  })

  it('redacts cells whose source document is unreadable', () => {
    const { config, row, column, source } = linkedTable()
    expect(
      tableCellRedacted(config, row, column, (id) => id === source, {}),
    ).toBe(false)
    expect(
      tableCellRedacted(config, row, column, () => false, {}),
    ).toBe(true)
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
    expect(
      tableCellSelectionText({ type: 'date', value: '2026-11-26' }),
    ).toBe(new Date('2026-11-26T00:00:00').toLocaleDateString())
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
