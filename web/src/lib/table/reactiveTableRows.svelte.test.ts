import { describe, expect, it } from 'vitest'
import { newColumnId, newRowId, type TableRowKey } from '@/lib/models/ids'
import type { TableColumnConfig, TableRowConfig } from '@/lib/models/types'
import { ReactiveTableModel } from './reactiveTableRows.svelte'

function col(name: string, type: TableColumnConfig['type'] = 'string'): TableColumnConfig {
  return { id: newColumnId(), name, type }
}

function row(id: TableRowKey, cells: Record<string, unknown>): TableRowConfig {
  return { id, cells }
}

describe('ReactiveTableModel', () => {
  it('initializes empty when given null and clears cleanly on sync(null)', () => {
    const model = new ReactiveTableModel(null, false)
    expect(model.columns).toEqual([])
    expect(model.rows).toEqual([])
    expect(model.stableRows).toEqual([])
    expect(model.config.columns).toEqual([])
    expect(model.config.rows).toEqual([])

    const c1 = col('Title')
    const r1 = row(newRowId(), { [c1.id]: 'Alpha' })
    model.sync({ columns: [c1], rows: [r1] })
    expect(model.columns).toEqual([c1])
    expect(model.stableRows).toHaveLength(1)
    expect(model.config.columns).toEqual([c1])
    expect(model.config.rows).toEqual([r1])

    model.sync(null)
    expect(model.columns).toEqual([])
    expect(model.rows).toEqual([])
    expect(model.stableRows).toEqual([])
  })

  it('keeps the columns array reference when columns are structurally equal', () => {
    const c1 = col('Status')
    const c2 = col('Count', 'integer')
    const initialCols = [c1, c2]
    const r1 = row(newRowId(), { [c1.id]: 'open', [c2.id]: 1 })
    const model = new ReactiveTableModel({ columns: initialCols, rows: [r1] }, false)

    model.sync({
      columns: [
        { id: c1.id, name: 'Status', type: 'string' },
        { id: c2.id, name: 'Count', type: 'integer' },
      ],
      rows: [r1],
    })
    expect(model.columns).toBe(initialCols)

    const renamedCols = [
      { id: c1.id, name: 'State', type: 'string' as const },
      { id: c2.id, name: 'Count', type: 'integer' as const },
    ]
    model.sync({ columns: renamedCols, rows: [r1] })
    expect(model.columns).toBe(renamedCols)
  })

  it('preserves ReactiveTableRow instances on sameOrder cell updates and only mutates changed cells', () => {
    const c1 = col('Name')
    const id1 = newRowId()
    const id2 = newRowId()
    const cells1 = { [c1.id]: 'One' }
    const cells2 = { [c1.id]: 'Two' }
    const model = new ReactiveTableModel(
      { columns: [c1], rows: [row(id1, cells1), row(id2, cells2)] },
      false,
    )

    const initialStable = model.stableRows
    const slot1 = initialStable[0]
    const slot2 = initialStable[1]

    const updatedCells2 = { [c1.id]: 'Two edited' }
    model.sync({
      columns: [c1],
      rows: [row(id1, cells1), row(id2, updatedCells2)],
    })

    expect(model.stableRows).toBe(initialStable)
    expect(model.stableRows[0]).toBe(slot1)
    expect(model.stableRows[1]).toBe(slot2)
    expect(slot1?.cells).toBe(cells1)
    expect(slot2?.cells).toBe(updatedCells2)
  })

  it('reuses surviving row slots on reorder/insert and evicts deleted rows from the pool', () => {
    const c1 = col('Name')
    const id1 = newRowId()
    const id2 = newRowId()
    const id3 = newRowId()
    const model = new ReactiveTableModel(
      {
        columns: [c1],
        rows: [
          row(id1, { [c1.id]: 'A' }),
          row(id2, { [c1.id]: 'B' }),
        ],
      },
      false,
    )
    const slot1 = model.stableRows[0]
    const slot2 = model.stableRows[1]

    model.sync({
      columns: [c1],
      rows: [
        row(id2, { [c1.id]: 'B2' }),
        row(id3, { [c1.id]: 'C' }),
      ],
    })
    expect(model.stableRows).toHaveLength(2)
    expect(model.stableRows[0]).toBe(slot2)
    expect(model.stableRows[0]?.cells[c1.id]).toBe('B2')
    expect(model.stableRows[1]?.id).toBe(id3)

    model.sync({
      columns: [c1],
      rows: [row(id1, { [c1.id]: 'A recreated' })],
    })
    expect(model.stableRows[0]).not.toBe(slot1)
    expect(model.stableRows[0]?.id).toBe(id1)
  })

  it('deduplicates duplicate row IDs with index suffixes when dedupeKeys is enabled', () => {
    const c1 = col('Tag')
    const dupId = newRowId()
    const model = new ReactiveTableModel(
      {
        columns: [c1],
        rows: [
          row(dupId, { [c1.id]: 'first' }),
          row(dupId, { [c1.id]: 'second' }),
          row(dupId, { [c1.id]: 'third' }),
        ],
      },
      true,
    )

    expect(model.stableRows.map((entry) => entry.rowKey)).toEqual([
      dupId,
      `${dupId}#1`,
      `${dupId}#2`,
    ])
    expect(new Set(model.stableRows).size).toBe(3)
    expect(model.stableRows.map((entry) => entry.cells[c1.id])).toEqual([
      'first',
      'second',
      'third',
    ])
  })
})
