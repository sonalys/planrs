import { beforeEach, describe, expect, it } from 'vitest'
import {
  documentId,
  newColumnId,
  newRowId,
  userId,
} from '@/lib/models/ids'
import type { TableColumnConfig, TableRowConfig } from '@/lib/models/types'
import {
  applyTableSort,
  formatSortAnnouncement,
  nextTableSort,
  readTableSort,
  resolveTableSort,
  saveTableSort,
  sortTableRows,
} from './tableSort'

const KEY = 'planrs:offline:tableSort:table-1'

describe('tableSort storage and state transitions', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  it('cycles unsorted -> ascending -> descending -> unsorted and resets to ascending on column change', () => {
    const a = newColumnId()
    const b = newColumnId()
    const s1 = nextTableSort(null, a)
    expect(s1).toEqual({ columnId: a, direction: 'asc' })
    const s2 = nextTableSort(s1, a)
    expect(s2).toEqual({ columnId: a, direction: 'desc' })
    const s3 = nextTableSort(s2, a)
    expect(s3).toBeNull()
    expect(nextTableSort(s2, b)).toEqual({ columnId: b, direction: 'asc' })
  })

  it('persists and clears per-table sort in localStorage and ignores corrupt entries', () => {
    expect(readTableSort('table-1')).toBeNull()

    saveTableSort('table-1', { columnId: 'col-a', direction: 'asc' })
    expect(JSON.parse(localStorage.getItem(KEY) ?? 'null')).toEqual({
      columnId: 'col-a',
      direction: 'asc',
    })
    expect(readTableSort('table-1')).toEqual({
      columnId: 'col-a',
      direction: 'asc',
    })

    saveTableSort('table-1', null)
    expect(localStorage.getItem(KEY)).toBeNull()
    expect(readTableSort('table-1')).toBeNull()

    localStorage.setItem(KEY, JSON.stringify({ columnId: 'col-a', direction: 'sideways' }))
    expect(readTableSort('table-1')).toBeNull()

    localStorage.setItem(KEY, JSON.stringify([]))
    expect(readTableSort('table-1')).toBeNull()

    localStorage.setItem(KEY, 'not-json')
    expect(readTableSort('table-1')).toBeNull()
  })

  it('ignores sorts referencing deleted columns', () => {
    const colA = newColumnId()
    const colB = newColumnId()
    const columns: TableColumnConfig[] = [{ id: colA, name: 'A', type: 'string' }]
    expect(resolveTableSort({ columnId: colB, direction: 'asc' }, columns)).toBeNull()
    expect(resolveTableSort({ columnId: colA, direction: 'desc' }, columns)).toEqual({
      columnId: colA,
      direction: 'desc',
    })
  })

  it('formats concise status announcements', () => {
    expect(
      formatSortAnnouncement('Amount', { columnId: 'c1', direction: 'asc' }, 1),
    ).toBe('Sorted by Amount, ascending, 1 row')
    expect(
      formatSortAnnouncement('Amount', { columnId: 'c1', direction: 'desc' }, 12),
    ).toBe('Sorted by Amount, descending, 12 rows')
    expect(formatSortAnnouncement('Amount', null, 12)).toBe(
      'Cleared sort on Amount',
    )
    expect(formatSortAnnouncement('', null, 0)).toBe('Cleared sort on Column')
  })
})

describe('sortTableRows', () => {
  it('sorts text with natural numeric collation, keeps empty cells last in both directions, and breaks ties stably', () => {
    const col = newColumnId()
    const columns: TableColumnConfig[] = [{ id: col, name: 'Item', type: 'string' }]
    const r1 = newRowId()
    const r2 = newRowId()
    const r3 = newRowId()
    const r4 = newRowId()
    const r5 = newRowId()
    const r6 = newRowId()
    const rows: TableRowConfig[] = [
      { id: r1, cells: { [col]: { type: 'string', value: 'Item 10' } } },
      { id: r2, cells: {} },
      { id: r3, cells: { [col]: { type: 'string', value: 'item 2' } } },
      { id: r4, cells: { [col]: { type: 'string', value: '   ' } } },
      { id: r5, cells: { [col]: { type: 'string', value: 'Item 2' } } },
      { id: r6, cells: { [col]: { type: 'string', value: 'Alpha' } } },
    ]

    const asc = sortTableRows(rows, columns, { columnId: col, direction: 'asc' })
    expect(asc.map((r) => r.id)).toEqual([r6, r3, r5, r1, r2, r4])

    const desc = sortTableRows(rows, columns, { columnId: col, direction: 'desc' })
    expect(desc.map((r) => r.id)).toEqual([r1, r3, r5, r6, r2, r4])
  })

  it('sorts numbers, dates, booleans, and coordinates by raw value rather than string order', () => {
    const numCol = newColumnId()
    const dateCol = newColumnId()
    const boolCol = newColumnId()
    const coordCol = newColumnId()
    const columns: TableColumnConfig[] = [
      { id: numCol, name: 'Amount', type: 'float' },
      { id: dateCol, name: 'Due', type: 'date' },
      { id: boolCol, name: 'Done', type: 'boolean' },
      { id: coordCol, name: 'Place', type: 'coordinates' },
    ]
    const r1 = newRowId()
    const r2 = newRowId()
    const r3 = newRowId()
    const r4 = newRowId()
    const rows: TableRowConfig[] = [
      {
        id: r1,
        cells: {
          [numCol]: { type: 'float', value: 10 },
          [dateCol]: { type: 'date', value: '2026-03-01' },
          [boolCol]: { type: 'boolean', value: true },
          [coordCol]: { type: 'coordinates', value: { lat: 40, lng: -74 } },
        },
      },
      {
        id: r2,
        cells: {
          [numCol]: { type: 'float', value: -5.5 },
          [dateCol]: { type: 'date', value: '2025-12-31' },
          [boolCol]: { type: 'boolean', value: false },
          [coordCol]: { type: 'coordinates', value: { lat: 40, lng: -120 } },
        },
      },
      {
        id: r3,
        cells: {
          [numCol]: { type: 'float', value: 2 },
          [dateCol]: { type: 'date', value: '2026-01-15' },
          [boolCol]: {},
          [coordCol]: { type: 'coordinates', value: { lat: 12, lng: 10 } },
        },
      },
      {
        id: r4,
        cells: {},
      },
    ]

    expect(
      sortTableRows(rows, columns, { columnId: numCol, direction: 'asc' }).map(
        (r) => r.id,
      ),
    ).toEqual([r2, r3, r1, r4])
    expect(
      sortTableRows(rows, columns, { columnId: numCol, direction: 'desc' }).map(
        (r) => r.id,
      ),
    ).toEqual([r1, r3, r2, r4])

    expect(
      sortTableRows(rows, columns, { columnId: dateCol, direction: 'asc' }).map(
        (r) => r.id,
      ),
    ).toEqual([r2, r3, r1, r4])

    expect(
      sortTableRows(rows, columns, { columnId: boolCol, direction: 'asc' }).map(
        (r) => r.id,
      ),
    ).toEqual([r2, r1, r3, r4])

    expect(
      sortTableRows(rows, columns, { columnId: coordCol, direction: 'asc' }).map(
        (r) => r.id,
      ),
    ).toEqual([r3, r2, r1, r4])
  })

  it('sorts urls, users, lists, dicts, and references while keeping redacted references last without leaking titles', () => {
    const urlCol = newColumnId()
    const userCol = newColumnId()
    const refCol = newColumnId()
    const listCol = newColumnId()
    const columns: TableColumnConfig[] = [
      { id: urlCol, name: 'Link', type: 'url' },
      { id: userCol, name: 'Owner', type: 'user' },
      { id: refCol, name: 'Page', type: 'reference' },
      { id: listCol, name: 'Tags', type: 'list' },
    ]
    const docA = documentId('0190a000-0000-7000-8000-000000000001')
    const docB = documentId('0190a000-0000-7000-8000-000000000002')
    const docHidden = documentId('0190a000-0000-7000-8000-000000000003')
    const u1 = userId('0190a000-0000-7000-8000-000000000101')
    const u2 = userId('0190a000-0000-7000-8000-000000000102')
    const r1 = newRowId()
    const r2 = newRowId()
    const r3 = newRowId()
    const rows: TableRowConfig[] = [
      {
        id: r1,
        cells: {
          [urlCol]: {
            type: 'url',
            value: { href: 'https://z.example', label: 'Zeta' },
          },
          [userCol]: { type: 'user', value: { $user: u2 } },
          [refCol]: { type: 'reference', value: { $ref: docHidden } },
          [listCol]: { type: 'list', item_type: 'string', value: ['zeta'] },
        },
      },
      {
        id: r2,
        cells: {
          [urlCol]: {
            type: 'url',
            value: { href: 'https://a.example', label: 'Alpha' },
          },
          [userCol]: { type: 'user', value: { $user: u1 } },
          [refCol]: { type: 'reference', value: { $ref: docB } },
          [listCol]: { type: 'list', item_type: 'string', value: ['alpha'] },
        },
      },
      {
        id: r3,
        cells: {
          [urlCol]: { type: 'url', value: { href: 'https://m.example' } },
          [userCol]: {},
          [refCol]: { type: 'reference', value: { $ref: docA } },
          [listCol]: { type: 'list', item_type: 'string', value: [] },
        },
      },
    ]
    const lookups = {
      documents: [
        { id: docA, title: 'Beta Page' },
        { id: docB, title: 'Alpha Page' },
        { id: docHidden, title: 'AAA Secret' },
      ],
      users: [
        { id: u1, username: 'alice' },
        { id: u2, username: 'zoe' },
      ],
      referenceAccess: (id: typeof docA) =>
        id === docHidden ? ('unreadable' as const) : ('readable' as const),
    }

    expect(
      sortTableRows(
        rows,
        columns,
        { columnId: urlCol, direction: 'asc' },
        lookups,
      ).map((r) => r.id),
    ).toEqual([r2, r3, r1])

    expect(
      sortTableRows(
        rows,
        columns,
        { columnId: userCol, direction: 'asc' },
        lookups,
      ).map((r) => r.id),
    ).toEqual([r2, r1, r3])

    expect(
      sortTableRows(
        rows,
        columns,
        { columnId: refCol, direction: 'asc' },
        lookups,
      ).map((r) => r.id),
    ).toEqual([r2, r3, r1])
    expect(
      sortTableRows(
        rows,
        columns,
        { columnId: refCol, direction: 'desc' },
        lookups,
      ).map((r) => r.id),
    ).toEqual([r3, r2, r1])

    expect(
      sortTableRows(
        rows,
        columns,
        { columnId: listCol, direction: 'asc' },
        lookups,
      ).map((r) => r.id),
    ).toEqual([r2, r1, r3])

    const unchanged = applyTableSort({ columns, rows }, null, lookups)
    expect(unchanged.rows).toBe(rows)
  })
})
