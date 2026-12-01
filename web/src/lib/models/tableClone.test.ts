import { describe, expect, it } from 'vitest'
import {
  documentId,
  newLocalRowId,
  tryColumnId,
  type ColumnId,
  type DocumentId,
} from './ids'
import { planTableClone, remapTableRows } from './tableClone'
import type { TableSectionConfig } from './types'

/*
 * Requirements: a pasted table is independent of the table it was copied from.
 * Each row page that exists only to back the table is copied; a page the table
 * merely links to, and a row that is not a page, stay as they are.
 */

const OWNED = documentId('0190a000-0000-7000-8000-000000000b01')
const LINKED = documentId('0190a000-0000-7000-8000-000000000b02')
const COPY = documentId('0190a000-0000-7000-8000-000000000b03')
const TITLE = tryColumnId('0190a000-0000-7000-8000-000000000b04') as ColumnId
const STATUS = tryColumnId('0190a000-0000-7000-8000-000000000b05') as ColumnId
const LOCAL = newLocalRowId()

const table: TableSectionConfig = {
  columns: [
    { id: TITLE, name: 'Title', type: 'reference' },
    { id: STATUS, name: 'Status', type: 'string' },
  ],
  rows: [{ $ref: OWNED }, { $ref: LINKED }, { $ref: LOCAL }],
  cells: {
    [`${OWNED}|${TITLE}`]: { $ref: OWNED, path: 'title' },
    [`${OWNED}|${STATUS}`]: { $ref: LINKED, path: 'Status' },
    [`${LINKED}|${STATUS}`]: { $ref: LINKED, path: 'Status' },
  },
}

describe('planTableClone', () => {
  // FR-SECTION-059
  it('copies the rows the table owns and points the copy at them', () => {
    const placement = { content_type: 'page', parent: 'page-id' }
    const plan = planTableClone(
      table,
      (ref: DocumentId) => ref === OWNED,
      () => COPY,
      placement,
    )

    expect(plan.operations).toEqual([
      { id: COPY, sourceId: OWNED, properties: placement },
    ])
    expect(plan.table.columns).toEqual(table.columns)
    expect(plan.table.rows).toEqual([
      { $ref: COPY },
      { $ref: LINKED },
      { $ref: LOCAL },
    ])
    expect(plan.table.cells).toEqual({
      [`${COPY}|${TITLE}`]: { $ref: COPY, path: 'title' },
      // A cell of a copied row that links another page keeps that link.
      [`${COPY}|${STATUS}`]: { $ref: LINKED, path: 'Status' },
      [`${LINKED}|${STATUS}`]: { $ref: LINKED, path: 'Status' },
    })
    // The source table is not changed.
    expect(table.rows[0]).toEqual({ $ref: OWNED })
  })

  // FR-SECTION-059
  it('carries the content change a copied row needs', () => {
    const update = new Uint8Array([1, 2, 3])
    const plan = planTableClone(
      table,
      (ref: DocumentId) => ref === OWNED,
      () => COPY,
      {},
      (ref) => (ref === OWNED ? update : undefined),
    )
    expect(plan.operations).toEqual([
      { id: COPY, sourceId: OWNED, properties: {}, update },
    ])
  })

  it('returns the same table when it owns no row', () => {
    const plan = planTableClone(table, () => false, () => COPY, {})
    expect(plan.operations).toEqual([])
    expect(plan.table).toBe(table)
  })
})

describe('remapTableRows', () => {
  it('leaves rows without a copy untouched', () => {
    expect(remapTableRows(table, (ref) => ref)).toEqual(table)
  })
})
