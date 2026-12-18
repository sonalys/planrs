import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { DocumentSocket } from '@/lib/api/socket'
import { initWasm, WasmCrdtDocument } from '@/lib/api/wasm'
import { PAGE_TEMPLATE_SECTIONS } from '@/lib/models/documentShapes'
import {
  newColumnId,
  newDocumentId,
  newRowId,
  newSectionId,
  type RowId,
} from '@/lib/models/ids'
import type { TableColumnConfig } from '@/lib/models/types'
import { tableCellKey, tableCellValue } from '@/lib/table/tableCells'

const { accessState } = await import('@/lib/app/core/access.svelte')
const { blockTableConfig } = await import('./blockTables.svelte')
const { dialogsState } = await import('@/lib/app/core/dialogs.svelte')
const { clearNotices } = await import('@/lib/app/core/notices.svelte')
const { pageDocumentState, refreshSnapshot } = await import(
  './pageDocument.svelte'
)
const { stepPageHistory } = await import('./pageHistory')
const { pageSectionsState } = await import('./pageSections.svelte')
const { routingState } = await import('@/lib/app/core/routing.svelte')
const {
  handleTableColumnHeaderKeydown,
  removeTableColumn,
  runTableColumnMenuAction,
  saveTableColumn,
  tableColumnsState,
  tableColumnTypeChangeChoicesFor,
} = await import('./tableColumns.svelte')
const { tableDataState } = await import('./tableData.svelte')
const { pageUndoTimeline } = await import('@/lib/editor/undoTimeline')

const PAGE_ID = newDocumentId()
const SECTION = newSectionId()

let crdt: WasmCrdtDocument | null = null
let sent: Uint8Array[] = []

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

function estimateTable(values: readonly unknown[]) {
  const column: TableColumnConfig = {
    id: newColumnId(),
    name: 'Estimate',
    type: 'string',
  }
  const rows = values.map((value) => ({
    id: newRowId(),
    cells: value === undefined ? {} : { [column.id]: value },
  }))
  openTablePage([column], rows)
  return { column, rows: rows.map((row) => row.id) }
}

function editColumn(
  column: TableColumnConfig,
  type: TableColumnConfig['type'],
  change: 'convert' | 'empty' | null,
): void {
  tableColumnsState.tableColumnEditor = {
    mode: 'edit',
    columnId: column.id,
    anchor: '[data-test-anchor]',
    name: column.name,
    type,
    wrap: column.wrap !== false,
    change,
    insertIndex: null,
    error: '',
  }
}

describe('saving a column type change synchronously', () => {
  beforeAll(() => initWasm())

  beforeEach(() => {
    pageUndoTimeline.clear()
    accessState.pageCanWrite = true
    clearNotices()
    tableColumnsState.tableColumnEditor = null
    tableColumnsState.tableColumnMenu = null
  })

  afterEach(() => {
    pageUndoTimeline.clear()
    crdt?.free()
    crdt = null
    pageDocumentState.crdt = null
    pageDocumentState.socket = null
  })
  it('offers convert and empty only once the type changes on a non-empty column', () => {
    const { column } = estimateTable([{ type: 'string', value: '1' }])
    editColumn(column, 'string', null)
    const editor = tableColumnsState.tableColumnEditor
    if (!editor) throw new Error('the dialog did not open')
    expect(tableColumnTypeChangeChoicesFor(editor)).toEqual([])
    editor.type = 'integer'
    expect(
      tableColumnTypeChangeChoicesFor(editor).map((choice) => choice.value),
    ).toEqual(['convert', 'empty'])
    editor.mode = 'new'
    expect(tableColumnTypeChangeChoicesFor(editor)).toEqual([])
  })
  it('converts values in one atomic update and restores original values on undo', async () => {
    const { column, rows } = estimateTable([
      { type: 'string', value: '12' },
      { type: 'string', value: 'abc' },
    ])
    const [twelve, abc] = rows
    if (!twelve || !abc) throw new Error('rows missing')
    editColumn(column, 'integer', 'convert')

    const before = sent.length
    await saveTableColumn()

    expect(sent.length).toBe(before + 1)
    expect(blockTableConfig(SECTION).columns).toEqual([
      { ...column, type: 'integer' },
    ])
    expect(
      tableCellValue(blockTableConfig(SECTION), twelve, column.id),
    ).toEqual({
      type: 'integer',
      value: 12,
    })
    expect(tableCellValue(blockTableConfig(SECTION), abc, column.id)).toEqual({
      type: 'integer',
      value: null,
    })
    expect(tableColumnsState.tableColumnEditor).toBeNull()

    await stepPageHistory('undo')
    expect(blockTableConfig(SECTION).columns).toEqual([column])
    expect(
      tableCellValue(blockTableConfig(SECTION), twelve, column.id),
    ).toEqual({
      type: 'string',
      value: '12',
    })
    expect(tableCellValue(blockTableConfig(SECTION), abc, column.id)).toEqual({
      type: 'string',
      value: 'abc',
    })
  })
  it('starts every row empty in one atomic update and restores values on undo', async () => {
    const { column, rows } = estimateTable([
      { type: 'string', value: 'big' },
      undefined,
    ])
    const [filled, missing] = rows
    if (!filled || !missing) throw new Error('rows missing')
    editColumn(column, 'integer', 'empty')

    const before = sent.length
    await saveTableColumn()

    expect(sent.length).toBe(before + 1)
    expect(blockTableConfig(SECTION).columns).toEqual([
      { ...column, type: 'integer' },
    ])
    expect(
      tableCellValue(blockTableConfig(SECTION), filled, column.id),
    ).toBeUndefined()
    expect(
      tableCellValue(blockTableConfig(SECTION), missing, column.id),
    ).toBeUndefined()

    await stepPageHistory('undo')
    expect(
      tableCellValue(blockTableConfig(SECTION), filled, column.id),
    ).toEqual({
      type: 'string',
      value: 'big',
    })
  })
  it('allows Name and Title columns in the same table because cells are keyed by column id', async () => {
    const nameCol: TableColumnConfig = {
      id: newColumnId(),
      name: 'Name',
      type: 'string',
    }
    openTablePage([nameCol], [{ id: newRowId(), cells: {} }])
    tableColumnsState.tableColumnEditor = {
      mode: 'new',
      columnId: null,
      anchor: '[data-table-add-column]',
      name: 'Title',
      type: 'string',
      wrap: true,
      change: null,
      insertIndex: null,
      error: '',
    }

    await saveTableColumn()

    expect(tableColumnsState.tableColumnEditor).toBeNull()
    expect(blockTableConfig(SECTION).columns.map((c) => c.name)).toEqual([
      'Name',
      'Title',
    ])
  })
  it('toggles text wrapping from the column menu with undo/redo while keeping the menu open', async () => {
    const col: TableColumnConfig = {
      id: newColumnId(),
      name: 'Notes',
      type: 'string',
    }
    openTablePage([col], [{ id: newRowId(), cells: {} }])
    tableColumnsState.tableColumnMenu = {
      columnId: col.id,
      anchor: `[data-table-column="${col.id}"]`,
      enter: false,
      hasWidth: false,
      anyWidth: false,
    }

    runTableColumnMenuAction('toggle-wrap')
    expect(tableColumnsState.tableColumnMenu).not.toBeNull()
    expect(blockTableConfig(SECTION).columns[0]?.wrap).toBe(false)

    await stepPageHistory('undo')
    expect(blockTableConfig(SECTION).columns[0]?.wrap).toBeUndefined()

    await stepPageHistory('redo')
    expect(blockTableConfig(SECTION).columns[0]?.wrap).toBe(false)
  })
})

describe('column header keys', () => {
  beforeAll(() => initWasm())

  function headerRow() {
    const columns: TableColumnConfig[] = ['Name', 'Status', 'Due'].map(
      (name) => ({ id: newColumnId(), name, type: 'string' }),
    )
    const row = newRowId()
    openTablePage(columns, [{ id: row, cells: {} }])
    const block = document.createElement('div')
    block.dataset.pageSection = SECTION
    const headers = columns.map((column) => {
      const header = document.createElement('button')
      header.dataset.tableColumn = column.id
      header.addEventListener('keydown', (event) =>
        handleTableColumnHeaderKeydown(event, column.id),
      )
      block.append(header)
      return header
    })
    const cells = columns.map((column) => {
      const cell = document.createElement('div')
      cell.tabIndex = -1
      cell.dataset.tableCell = tableCellKey(row, column.id)
      block.append(cell)
      return cell
    })
    document.body.append(block)
    const press = (header: HTMLElement, key: string, init = {}) => {
      const event = new KeyboardEvent('keydown', {
        key,
        bubbles: true,
        cancelable: true,
        ...init,
      })
      header.dispatchEvent(event)
      return event
    }
    return { columns, headers, cells, press, block }
  }

  beforeEach(() => {
    accessState.pageCanWrite = true
    tableColumnsState.tableColumnEditor = null
    tableColumnsState.tableColumnMenu = null
    document.body.replaceChildren()
  })

  afterEach(() => {
    crdt?.free()
    crdt = null
    pageDocumentState.crdt = null
    pageDocumentState.socket = null
  })
  it('edits the column on Enter instead of opening its menu', () => {
    const { columns, headers, press } = headerRow()
    const event = press(headers[1] as HTMLElement, 'Enter')

    expect(event.defaultPrevented).toBe(true)
    expect(tableColumnsState.tableColumnMenu).toBeNull()
    expect(tableColumnsState.tableColumnEditor).toMatchObject({
      mode: 'edit',
      columnId: columns[1]?.id,
      name: 'Status',
    })

    press(headers[1] as HTMLElement, 'Enter', { repeat: true })
    expect(tableColumnsState.tableColumnEditor?.columnId).toBe(columns[1]?.id)
  })
  it('opens nothing on Enter for a reader', () => {
    accessState.pageCanWrite = false
    const { headers, press } = headerRow()
    press(headers[0] as HTMLElement, 'Enter')
    expect(tableColumnsState.tableColumnEditor).toBeNull()
  })
  it('moves across the header row and down into the column', () => {
    const { headers, cells, press } = headerRow()
    const [first, second, third] = headers
    if (!first || !second || !third) throw new Error('headers missing')
    first.focus()

    press(first, 'ArrowRight')
    expect(document.activeElement).toBe(second)
    press(second, 'ArrowRight')
    expect(document.activeElement).toBe(third)
    press(third, 'ArrowRight')
    expect(document.activeElement).toBe(third)
    press(third, 'ArrowLeft')
    expect(document.activeElement).toBe(second)

    expect(press(second, 'ArrowDown').defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(cells[1])
    expect(tableColumnsState.tableColumnMenu).toBeNull()
  })
  it('leaves Alt and Shift with the arrows to moving and sizing the column', () => {
    const { headers, press } = headerRow()
    const first = headers[0] as HTMLElement
    first.focus()
    press(first, 'ArrowRight', { shiftKey: true })
    press(first, 'ArrowDown', { ctrlKey: true })
    expect(document.activeElement).toBe(first)
  })
  it('uses consistent Delete column wording in the removal confirmation dialog', () => {
    const { columns } = headerRow()
    dialogsState.confirmDialog = null
    removeTableColumn(columns[1]?.id ?? null)
    const dialog = () => dialogsState.confirmDialog
    expect(dialog()?.title).toBe('Delete column?')
    expect(dialog()?.confirmLabel).toBe('Delete column')
    dialogsState.confirmDialog = null
  })
  it('creates a new row on Ctrl+Enter from a column header when writable', () => {
    const { headers, press } = headerRow()
    const first = headers[0] as HTMLElement
    first.focus()

    const event = press(first, 'Enter', { ctrlKey: true })
    expect(event.defaultPrevented).toBe(true)
    expect(blockTableConfig(SECTION).rows).toHaveLength(2)

    accessState.pageCanWrite = false
    const readOnlyEvent = press(first, 'Enter', { ctrlKey: true })
    expect(readOnlyEvent.defaultPrevented).toBe(false)
    expect(blockTableConfig(SECTION).rows).toHaveLength(2)
  })
})
