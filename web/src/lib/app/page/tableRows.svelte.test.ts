import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { DocumentSocket } from '@/lib/api/socket'
import { initWasm, WasmCrdtDocument } from '@/lib/api/wasm'
import { PAGE_TEMPLATE_SECTIONS } from '@/lib/models/documentShapes'
import {
  type ColumnId,
  newColumnId,
  newDocumentId,
  newRowId,
  newSectionId,
  type RowId,
} from '@/lib/models/ids'
import type { TableColumnConfig } from '@/lib/models/types'

const { accessState } = await import('@/lib/app/core/access.svelte')
const { blockTableConfig } = await import('./blockTables.svelte')
const { pageDocumentState, refreshSnapshot } = await import(
  './pageDocument.svelte'
)
const { stepPageHistory } = await import('./pageHistory')
const { pageSectionsState } = await import('./pageSections.svelte')
const { routingState } = await import('@/lib/app/core/routing.svelte')
const { tableCellsState } = await import('./tableCells.svelte')
const { tableDataState } = await import('./tableData.svelte')
const { addTableRow, removeTableRow } = await import('./tableRows.svelte')
const { pageUndoTimeline } = await import('@/lib/editor/undoTimeline')

let crdt: WasmCrdtDocument | null = null
let sent: Uint8Array[] = []
const PAGE_ID = newDocumentId()
const SECTION = newSectionId()

function openTablePage(
  columns: readonly TableColumnConfig[],
  rows: ReadonlyArray<{ id: RowId; cells: Record<string, unknown> }>,
): void {
  crdt?.free()
  crdt = new WasmCrdtDocument()
  sent = []
  crdt.defineShape('page', JSON.stringify(PAGE_TEMPLATE_SECTIONS))
  crdt.insertPageBlock(0, JSON.stringify({ id: SECTION, type: 'table' }))
  crdt.addBlocks(
    JSON.stringify([
      ...columns.map((column) => ({
        block: {
          id: column.id,
          type: 'column',
          name: column.name,
          columnType: column.type,
        },
        parent: SECTION,
      })),
      ...rows.map((row) => ({
        block: { id: row.id, type: 'row', ...row.cells },
        parent: SECTION,
      })),
    ]),
  )
  routingState.selectedId = PAGE_ID
  pageDocumentState.crdt = crdt
  pageDocumentState.socket = {
    sendUpdate: (update: Uint8Array) => sent.push(update),
  } as unknown as DocumentSocket
  refreshSnapshot()
  pageSectionsState.pageSections = pageDocumentState.snapshot.blocks ?? []
  tableDataState.activeTableSectionId = SECTION
}

describe('table row deletion undo/redo and trailing blank row activation', () => {
  beforeAll(() => initWasm())

  beforeEach(() => {
    pageUndoTimeline.clear()
    accessState.pageCanWrite = true
    tableCellsState.tableCellEdit = null
  })

  afterEach(() => {
    pageUndoTimeline.clear()
    crdt?.free()
    crdt = null
    pageDocumentState.crdt = null
    pageDocumentState.socket = null
  })
  it('restores a deleted row block and its cell values on undo and deletes again on redo', async () => {
    const colName: TableColumnConfig = {
      id: newColumnId(),
      name: 'Name',
      type: 'string',
    }
    const colScore: TableColumnConfig = {
      id: newColumnId(),
      name: 'Score',
      type: 'integer',
    }
    const row1 = newRowId()
    const row2 = newRowId()
    const row1Cells = {
      [colName.id]: { type: 'string', value: 'Alpha Task' },
      [colScore.id]: { type: 'integer', value: 42 },
    }
    const row2Cells = {
      [colName.id]: { type: 'string', value: 'Beta Task' },
      [colScore.id]: { type: 'integer', value: 7 },
    }
    openTablePage(
      [colName, colScore],
      [
        { id: row1, cells: row1Cells },
        { id: row2, cells: row2Cells },
      ],
    )

    const beforeUpdates = sent.length
    await removeTableRow({ id: row1, cells: row1Cells }, SECTION)

    expect(sent.length).toBe(beforeUpdates + 1)
    expect(blockTableConfig(SECTION).rows).toEqual([
      { id: row2, cells: row2Cells },
    ])

    await stepPageHistory('undo')

    expect(blockTableConfig(SECTION).rows).toEqual([
      { id: row1, cells: row1Cells },
      { id: row2, cells: row2Cells },
    ])

    await stepPageHistory('redo')

    expect(blockTableConfig(SECTION).rows).toEqual([
      { id: row2, cells: row2Cells },
    ])
  })
  it('skips recording history when removing a row with recordHistory: false', async () => {
    const colName: TableColumnConfig = {
      id: newColumnId(),
      name: 'Name',
      type: 'string',
    }
    const draft = newRowId()
    openTablePage([colName], [{ id: draft, cells: {} }])

    await removeTableRow({ id: draft, cells: {} }, SECTION, {
      recordHistory: false,
    })

    expect(blockTableConfig(SECTION).rows).toEqual([])
    expect(pageUndoTimeline.can('undo')).toBe(false)
  })
  it('opens inline editing on an existing trailing blank row when Add row is activated, and appends once filled', () => {
    const colName: TableColumnConfig = {
      id: newColumnId(),
      name: 'Name',
      type: 'string',
    }
    const blankRow = newRowId()
    openTablePage([colName], [{ id: blankRow, cells: {} }])

    addTableRow(SECTION)
    expect(blockTableConfig(SECTION).rows).toHaveLength(1)
    expect(tableCellsState.tableCellEdit).toEqual({
      sectionId: SECTION,
      rowRef: blankRow,
      columnId: colName.id,
    })
    tableCellsState.tableCellEdit = null
    const filledRow = newRowId()
    openTablePage(
      [colName],
      [
        {
          id: filledRow,
          cells: {
            [colName.id as ColumnId]: { type: 'string', value: 'Filled' },
          },
        },
      ],
    )
    addTableRow(SECTION)
    expect(blockTableConfig(SECTION).rows).toHaveLength(2)
    expect(blockTableConfig(SECTION).rows[0]?.id).toBe(filledRow)
    expect(blockTableConfig(SECTION).rows[1]?.id).not.toBe(filledRow)
  })
  it('inserts a new row after afterRowId and restores focus to the previous cell on undo', async () => {
    const colName: TableColumnConfig = {
      id: newColumnId(),
      name: 'Name',
      type: 'string',
    }
    const row1 = newRowId()
    const row2 = newRowId()
    openTablePage(
      [colName],
      [
        { id: row1, cells: {} },
        { id: row2, cells: {} },
      ],
    )
    const section = document.createElement('section')
    section.dataset.pageSection = SECTION
    const prevCell = document.createElement('div')
    prevCell.className = 'table-cell'
    prevCell.tabIndex = 0
    prevCell.dataset.tableCell = `${row1}|${colName.id}`
    prevCell.dataset.tableRowRef = row1
    prevCell.dataset.tableColumnId = colName.id
    section.append(prevCell)
    document.body.append(section)
    prevCell.focus()

    addTableRow(SECTION, { allowBlank: true, afterRowId: row1 })
    const afterInsert = blockTableConfig(SECTION).rows.map((row) => row.id)
    expect(afterInsert).toHaveLength(3)
    expect(afterInsert[0]).toBe(row1)
    expect(afterInsert[2]).toBe(row2)

    prevCell.blur()
    await stepPageHistory('undo')
    expect(blockTableConfig(SECTION).rows.map((row) => row.id)).toEqual([
      row1,
      row2,
    ])
    expect(document.activeElement).toBe(prevCell)

    addTableRow(SECTION, { allowBlank: true, afterRowId: row2 })
    const afterLast = blockTableConfig(SECTION).rows.map((row) => row.id)
    expect(afterLast).toHaveLength(3)
    expect(afterLast[0]).toBe(row1)
    expect(afterLast[1]).toBe(row2)
    section.remove()
  })
})
