import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  isLocalRowId,
  newColumnId,
  newDocumentId,
  newLocalRowId,
  newSectionId,
} from '@/lib/models/ids'
import type { TableSectionConfig } from '@/lib/models/types'
import { tableCellKey } from '@/lib/table/tableCells'

/*
 * Requirements: removing a table-owned row records a page history step so
 * undoing restores the trashed row document, row entry, cell bindings, and
 * cached values, and redoing removes them again (FR-TABLE-093); activating
 * `Add row` while a trailing blank draft row exists focuses and opens inline
 * editing on its first cell (FR-TABLE-096).
 */

const SECTION = newSectionId()
const PAGE_ID = newDocumentId()

const table = vi.hoisted(() => ({
  state: {
    tableSection: null as {
      id: string
      type: 'table'
      table: TableSectionConfig
    } | null,
    tableConfig: { columns: [], rows: [], cells: {} } as TableSectionConfig,
    tableDocValues: {} as Record<string, Record<string, unknown>>,
    tableDocRedacted: {} as Record<string, boolean>,
  },
  saved: [] as TableSectionConfig[],
  startEdit: vi.fn(),
}))

const workspaceMock = vi.hoisted(() => ({
  deleteDocument: vi.fn(async () => undefined),
  restoreDocument: vi.fn(async () => undefined),
  getDocument: vi.fn(async () => ({
    id: '',
    properties: { parent: PAGE_ID },
  })),
}))

vi.mock('./tableData.svelte', () => ({
  tableDataState: table.state,
  saveTableConfig: vi.fn(async (next: TableSectionConfig) => {
    table.saved.push(next)
    table.state.tableConfig = next
    if (table.state.tableSection) {
      table.state.tableSection = { ...table.state.tableSection, table: next }
    }
    return true
  }),
}))

vi.mock('./connection.svelte', () => ({
  workspace: workspaceMock,
}))

vi.mock('./tableCells.svelte', async () => ({
  tableCellsState: { tableCellEdit: null },
  activateTableSection: vi.fn(),
  isLocalTableRow: (ref: string) => isLocalRowId(ref),
  startTableCellEdit: table.startEdit,
}))

const { accessState } = await import('./access.svelte')
const { documentsState } = await import('./documents.svelte')
const { routingState } = await import('./routing.svelte')
const { stepPageHistory } = await import('./pageHistory')
const { pageUndoTimeline } = await import('@/lib/editor/undoTimeline')
const { addTableRow, removeTableRow } = await import('./tableRows.svelte')

describe('table row deletion undo/redo and trailing draft activation', () => {
  beforeEach(() => {
    pageUndoTimeline.clear()
    accessState.pageCanWrite = true
    accessState.deniedReferenceIds = {}
    routingState.selectedId = PAGE_ID
    documentsState.documents = []
    documentsState.pageTitles = {}
    table.saved = []
    table.state.tableDocValues = {}
    table.state.tableDocRedacted = {}
    table.startEdit.mockReset()
    workspaceMock.deleteDocument.mockReset()
    workspaceMock.restoreDocument.mockReset()
    workspaceMock.getDocument.mockReset()
  })

  // FR-TABLE-093
  it('restores a deleted table-owned row document and its cell values on undo and deletes again on redo', async () => {
    const colName = { id: newColumnId(), name: 'Name', type: 'string' }
    const colScore = { id: newColumnId(), name: 'Score', type: 'integer' }
    const row1 = newDocumentId()
    const row2 = newDocumentId()
    const row1Cells = {
      [tableCellKey(row1, colName.id)]: { $ref: row1, path: 'title' },
      [tableCellKey(row1, colScore.id)]: { $ref: row1, path: 'Score' },
    }
    const row2Cells = {
      [tableCellKey(row2, colName.id)]: { $ref: row2, path: 'title' },
      [tableCellKey(row2, colScore.id)]: { $ref: row2, path: 'Score' },
    }
    const config: TableSectionConfig = {
      columns: [colName, colScore],
      rows: [{ $ref: row1 }, { $ref: row2 }],
      cells: { ...row1Cells, ...row2Cells },
    }
    table.state.tableConfig = config
    table.state.tableSection = { id: SECTION, type: 'table', table: config }
    table.state.tableDocValues = {
      [row1]: {
        title: 'Alpha Task',
        source: SECTION,
        Score: { type: 'integer', value: 42 },
      },
      [row2]: {
        title: 'Beta Task',
        source: SECTION,
        Score: { type: 'integer', value: 7 },
      },
    }
    documentsState.documents = [
      {
        id: row1,
        created_at: '',
        updated_at: '',
        deleted_at: null,
        properties: { title: 'Alpha Task', parent: PAGE_ID, source: SECTION },
      },
      {
        id: row2,
        created_at: '',
        updated_at: '',
        deleted_at: null,
        properties: { title: 'Beta Task', parent: PAGE_ID, source: SECTION },
      },
    ]
    documentsState.pageTitles = { [row1]: 'Alpha Task', [row2]: 'Beta Task' }
    workspaceMock.getDocument.mockResolvedValue({
      id: row1,
      properties: { parent: PAGE_ID },
    })

    await removeTableRow({ $ref: row1 })

    expect(workspaceMock.deleteDocument).toHaveBeenCalledWith(row1)
    expect(table.state.tableConfig.rows).toEqual([{ $ref: row2 }])
    expect(table.state.tableConfig.cells).toEqual(row2Cells)
    expect(documentsState.documents.map((doc) => doc.id)).toEqual([row2])

    // Simulate the trashed row being marked denied/redacted before undo.
    accessState.deniedReferenceIds = { [row1]: true }
    table.state.tableDocRedacted = { [row1]: true }
    delete table.state.tableDocValues[row1]

    await stepPageHistory('undo')

    expect(workspaceMock.restoreDocument).toHaveBeenCalledWith(row1)
    expect(accessState.deniedReferenceIds[row1]).toBeUndefined()
    expect(table.state.tableDocRedacted[row1]).toBeUndefined()
    expect(table.state.tableConfig.rows).toEqual([
      { $ref: row1 },
      { $ref: row2 },
    ])
    expect(table.state.tableConfig.cells).toEqual({
      ...row1Cells,
      ...row2Cells,
    })
    expect(table.state.tableDocValues[row1]).toEqual({
      title: 'Alpha Task',
      source: SECTION,
      Score: { type: 'integer', value: 42 },
    })
    expect(documentsState.pageTitles[row1]).toBe('Alpha Task')
    expect(documentsState.documents.some((doc) => doc.id === row1)).toBe(true)

    await stepPageHistory('redo')

    expect(workspaceMock.deleteDocument).toHaveBeenCalledTimes(2)
    expect(table.state.tableConfig.rows).toEqual([{ $ref: row2 }])
  })

  // FR-TABLE-093
  it('skips recording history when removing a disposable blank draft row', async () => {
    const colName = { id: newColumnId(), name: 'Name', type: 'string' }
    const draft = newLocalRowId()
    const config: TableSectionConfig = {
      columns: [colName],
      rows: [{ $ref: draft }],
      cells: {},
    }
    table.state.tableConfig = config
    table.state.tableSection = { id: SECTION, type: 'table', table: config }

    await removeTableRow({ $ref: draft }, { recordHistory: false })

    expect(pageUndoTimeline.can('undo')).toBe(false)
  })

  // FR-TABLE-096
  it('opens inline editing on an existing trailing blank draft row when Add row is activated', () => {
    const colName = { id: newColumnId(), name: 'Name', type: 'string' }
    const draft = newLocalRowId()
    const config: TableSectionConfig = {
      columns: [colName],
      rows: [{ $ref: draft }],
      cells: {},
    }
    table.state.tableConfig = config
    table.state.tableSection = { id: SECTION, type: 'table', table: config }

    addTableRow(SECTION)

    expect(table.startEdit).toHaveBeenCalledWith(draft, colName)
  })
})
