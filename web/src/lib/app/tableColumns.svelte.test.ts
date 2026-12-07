import { beforeEach, describe, expect, it, vi } from 'vitest'
import { type DocumentId, newColumnId, newDocumentId } from '@/lib/models/ids'
import type { TableColumnConfig, TableSectionConfig } from '@/lib/models/types'
import { tableCellKey } from '@/lib/table/tableCells'

/*
 * Requirements: saving a column whose type changed applies the writer's
 * choice (FR-TABLE-070). Converting rewrites each row document of the table
 * as the new type (FR-TABLE-071), starting empty stores and links the new
 * type's empty value (FR-TABLE-073), unlinking drops the column's links and
 * touches no document (FR-TABLE-074). Nothing but the table's own row
 * documents is written (FR-TABLE-079), and rows that cannot be rewritten are
 * counted for the writer (FR-TABLE-081).
 */

const SECTION = 'table-block'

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
}))

// The stored documents the type change reads and writes, by id.
const stored = vi.hoisted(() => ({
  documents: new Map<string, Record<string, unknown>>(),
  failing: new Set<string>(),
  // A document whose socket waits until the test lets it load.
  held: new Map<string, Promise<void>>(),
  waiting: 0,
  writes: [] as Array<{ id: string; path: string; value: unknown }>,
}))

// The table store stands in for the page's table block (see
// cellSetup.svelte.test.ts for why it is mocked whole).
vi.mock('./tableData.svelte', () => ({
  tableDataState: table.state,
  saveTableConfig: vi.fn(async (config: TableSectionConfig) => {
    table.saved.push(config)
    useTable(config)
    return true
  }),
  stopTableSubscriptions: vi.fn(),
  syncTableData: vi.fn(),
  stopTableDataOnPageChange: vi.fn(),
}))

vi.mock('@/lib/api/documentSockets', () => ({
  withDocumentSocket: vi.fn(
    async (
      id: string,
      action: (
        document: {
          getSection: (name: string) => string
          setProperty: (path: string, json: string) => Uint8Array
        },
        socket: { sendUpdate: (update: Uint8Array) => void },
      ) => void,
    ) => {
      if (stored.failing.has(id)) throw new Error('offline')
      const held = stored.held.get(id)
      if (held) {
        stored.waiting += 1
        await held
      }
      const properties = stored.documents.get(id) ?? {}
      action(
        {
          getSection: () => JSON.stringify(properties),
          setProperty: (path, json) => {
            const value: unknown = JSON.parse(json)
            properties[path] = value
            stored.writes.push({ id, path, value })
            return new Uint8Array([1])
          },
        },
        { sendUpdate: vi.fn() },
      )
      stored.documents.set(id, properties)
    },
  ),
}))

function useTable(config: TableSectionConfig): void {
  table.state.tableConfig = config
  table.state.tableSection = { id: SECTION, type: 'table', table: config }
}

const {
  handleTableColumnHeaderKeydown,
  removeTableColumn,
  saveTableColumn,
  tableColumnsState,
  tableColumnTypeChangeChoicesFor,
} = await import('./tableColumns.svelte')
const { saveTableConfig } = await import('./tableData.svelte')
const { accessState } = await import('./access.svelte')
const { clearNotices, noticesState } = await import('./notices.svelte')
const { dialogsState } = await import('./dialogs.svelte')

/** A row document made for the table, holding `value` for `Estimate`. */
function rowDocument(value: unknown, source = SECTION): DocumentId {
  const id = newDocumentId()
  const properties: Record<string, unknown> = { title: '', source }
  if (value !== undefined) properties.Estimate = value
  stored.documents.set(id, properties)
  table.state.tableDocValues = {
    ...table.state.tableDocValues,
    [id]: { ...properties },
  }
  return id
}

function estimateTable(rows: DocumentId[], linked = rows) {
  const column: TableColumnConfig = {
    id: newColumnId(),
    name: 'Estimate',
    type: 'string',
  }
  useTable({
    columns: [column],
    rows: rows.map(($ref) => ({ $ref })),
    cells: Object.fromEntries(
      linked.map((row) => [
        tableCellKey(row, column.id),
        { $ref: row, path: 'Estimate' },
      ]),
    ),
  })
  return column
}

function editColumn(
  column: TableColumnConfig,
  type: TableColumnConfig['type'],
  change: 'convert' | 'empty' | 'unlink' | null,
): void {
  tableColumnsState.tableColumnEditor = {
    mode: 'edit',
    columnId: column.id,
    anchor: '[data-test-anchor]',
    name: column.name,
    type: type as 'integer',
    change,
    insertIndex: null,
    error: '',
  }
}

describe('saving a column type change', () => {
  beforeEach(() => {
    accessState.pageCanWrite = true
    clearNotices()
    table.saved = []
    table.state.tableDocValues = {}
    stored.documents.clear()
    stored.failing.clear()
    stored.held.clear()
    stored.waiting = 0
    stored.writes = []
  })

  // FR-TABLE-070
  it('asks about the values only once the type changes', () => {
    const column = estimateTable([rowDocument({ type: 'string', value: '1' })])
    editColumn(column, 'string', null)
    const editor = tableColumnsState.tableColumnEditor
    if (!editor) throw new Error('the dialog did not open')
    expect(tableColumnTypeChangeChoicesFor(editor)).toEqual([])
    editor.type = 'integer'
    expect(
      tableColumnTypeChangeChoicesFor(editor).map((choice) => choice.value),
    ).toEqual(['convert', 'empty', 'unlink'])
    editor.mode = 'new'
    expect(tableColumnTypeChangeChoicesFor(editor)).toEqual([])
  })

  // FR-TABLE-071
  it('converts the values, emptying those that do not read as the new type', async () => {
    const twelve = rowDocument({ type: 'string', value: '12' })
    const abc = rowDocument({ type: 'string', value: 'abc' })
    const column = estimateTable([twelve, abc])
    editColumn(column, 'integer', 'convert')

    await saveTableColumn()

    expect(table.saved.at(-1)?.columns).toEqual([{ ...column, type: 'integer' }])
    expect(stored.documents.get(twelve)?.Estimate).toEqual({
      type: 'integer',
      value: 12,
    })
    expect(stored.documents.get(abc)?.Estimate).toEqual({
      type: 'integer',
      value: null,
    })
    // The table shows the rewritten values without waiting for the sockets.
    expect(table.state.tableDocValues[twelve]?.Estimate).toEqual({
      type: 'integer',
      value: 12,
    })
    expect(tableColumnsState.tableColumnEditor).toBeNull()
  })

  // FR-TABLE-073
  it('starts every row document empty, adding and linking the property', async () => {
    const filled = rowDocument({ type: 'string', value: 'big' })
    const missing = rowDocument(undefined)
    const column = estimateTable([filled, missing], [filled])
    editColumn(column, 'integer', 'empty')

    await saveTableColumn()

    const saved = table.saved.at(-1)
    expect(saved?.cells[tableCellKey(missing, column.id)]).toEqual({
      $ref: missing,
      path: 'Estimate',
    })
    for (const row of [filled, missing]) {
      expect(stored.documents.get(row)?.Estimate).toEqual({
        type: 'integer',
        value: null,
      })
    }
  })

  // FR-TABLE-074
  it('unlinks the rows and leaves every document as it was', async () => {
    const row = rowDocument({ type: 'string', value: '12' })
    const column = estimateTable([row])
    editColumn(column, 'integer', 'unlink')

    await saveTableColumn()

    const saved = table.saved.at(-1)
    expect(saved?.columns).toEqual([
      { ...column, type: 'integer', unlinked: true },
    ])
    expect(saved?.cells).toEqual({})
    expect(stored.writes).toEqual([])
  })

  // FR-TABLE-074
  it('keeps a column unlinked when only its name changes', async () => {
    const row = rowDocument(undefined)
    const column = estimateTable([row], [])
    useTable({
      ...table.state.tableConfig,
      columns: [{ ...column, type: 'integer', unlinked: true }],
    })
    editColumn({ ...column, type: 'integer' }, 'integer', null)
    const editor = tableColumnsState.tableColumnEditor
    if (!editor) throw new Error('the dialog did not open')
    editor.name = 'Effort'

    await saveTableColumn()

    expect(table.saved.at(-1)?.columns).toEqual([
      { ...column, name: 'Effort', type: 'integer', unlinked: true },
    ])
  })

  // FR-TABLE-079, FR-TABLE-081
  it('writes only the table’s own row documents and counts the rows it could not rewrite', async () => {
    const written = rowDocument({ type: 'string', value: '3' })
    const failing = rowDocument({ type: 'string', value: '4' })
    // Listed as the table's, but the document itself now says otherwise.
    const moved = rowDocument({ type: 'string', value: '5' })
    stored.documents.set(moved, {
      ...stored.documents.get(moved),
      source: 'another-block',
    })
    stored.failing.add(failing)
    const column = estimateTable([written, failing, moved])
    editColumn(column, 'integer', 'convert')

    await saveTableColumn()

    expect(stored.writes).toEqual([
      { id: written, path: 'Estimate', value: { type: 'integer', value: 3 } },
    ])
    // The failed write is counted; the document that is not the table's is
    // left alone, not failed.
    expect(noticesState.noticeTone).toBe('warning')
    expect(noticesState.editorNotice).toBe(
      'One row could not be rewritten and keeps its old value.',
    )
  })

  // FR-TABLE-073, FR-TABLE-079
  it('links a row not read yet only once its document turns out to be the table’s', async () => {
    const ours = rowDocument(undefined)
    const theirs = rowDocument({ type: 'string', value: 'x' }, 'another-block')
    // Neither the table nor the document list has read them yet.
    table.state.tableDocValues = {}
    const column = estimateTable([ours, theirs], [])
    editColumn(column, 'integer', 'empty')

    await saveTableColumn()

    // The column's save links nothing it has not confirmed.
    expect(table.saved[0]?.cells).toEqual({})
    expect(table.saved.at(-1)?.cells).toEqual({
      [tableCellKey(ours, column.id)]: { $ref: ours, path: 'Estimate' },
    })
    expect(stored.writes).toEqual([
      { id: ours, path: 'Estimate', value: { type: 'integer', value: null } },
    ])
    expect(noticesState.editorNotice).toBe('')
  })

  // FR-TABLE-079, FR-TABLE-081
  it('tries a row whose document has not been read yet and lets the document decide', async () => {
    const unread = rowDocument({ type: 'string', value: '9' })
    // Neither the table nor the document list has read it yet.
    table.state.tableDocValues = {}
    const column = estimateTable([unread])
    editColumn(column, 'integer', 'convert')

    await saveTableColumn()

    expect(stored.documents.get(unread)?.Estimate).toEqual({
      type: 'integer',
      value: 9,
    })
  })

  // FR-TABLE-084
  it('stops an earlier rewrite once the column changes type again', async () => {
    const slow = rowDocument({ type: 'string', value: '1' })
    let load = () => {}
    stored.held.set(
      slow,
      new Promise<void>((resolve) => {
        load = resolve
      }),
    )
    const column = estimateTable([slow])
    editColumn(column, 'integer', 'convert')
    const first = saveTableColumn()
    await vi.waitFor(() => expect(stored.waiting).toBe(1))

    // The table now says integer; the writer changes it again.
    editColumn({ ...column, type: 'integer' }, 'boolean', 'convert')
    const second = saveTableColumn()
    await vi.waitFor(() => expect(stored.waiting).toBe(2))
    load()
    await Promise.all([first, second])

    // Only the later change wrote, from the value as it was.
    expect(stored.writes).toEqual([
      { id: slow, path: 'Estimate', value: { type: 'boolean', value: true } },
    ])
    expect(noticesState.editorNotice).toBe('')
  })

  /** Start converting a column whose one row document loads only on `load`. */
  async function heldConversion() {
    const slow = rowDocument({ type: 'string', value: '1' })
    let load = () => {}
    stored.held.set(
      slow,
      new Promise<void>((resolve) => {
        load = resolve
      }),
    )
    const column = estimateTable([slow])
    editColumn(column, 'integer', 'convert')
    const saving = saveTableColumn()
    await vi.waitFor(() => expect(stored.waiting).toBe(1))
    return { slow, column, saving, load: () => load() }
  }

  // FR-TABLE-084
  it('stops the rewrite when the type change is undone', async () => {
    const { column, saving, load } = await heldConversion()

    // Undo puts the table back as it was, without the column dialog.
    useTable({ ...table.state.tableConfig, columns: [column] })
    load()
    await saving

    expect(stored.writes).toEqual([])
  })

  // FR-TABLE-084
  it('stops the rewrite when the column is removed', async () => {
    const { saving, load } = await heldConversion()

    useTable({ ...table.state.tableConfig, columns: [], cells: {} })
    load()
    await saving

    expect(stored.writes).toEqual([])
  })

  // FR-TABLE-084
  it('keeps the rewrite going when a later change could not be saved', async () => {
    const { slow, column, saving, load } = await heldConversion()

    vi.mocked(saveTableConfig).mockResolvedValueOnce(false)
    editColumn({ ...column, type: 'integer' }, 'boolean', 'convert')
    await saveTableColumn()
    expect(tableColumnsState.tableColumnEditor?.error).toBe(
      'Could not save the column.',
    )
    load()
    await saving

    expect(stored.writes).toEqual([
      { id: slow, path: 'Estimate', value: { type: 'integer', value: 1 } },
    ])
  })
})

describe('column header keys', () => {
  /**
   * A table block's header row and first row, as `PageTableColumnHeader`
   * and `PageTableCell` render them, with the header keys wired up.
   */
  function headerRow() {
    const columns: TableColumnConfig[] = ['Name', 'Status', 'Due'].map(
      (name) => ({ id: newColumnId(), name, type: 'string' }),
    )
    const row = newDocumentId()
    useTable({ columns, rows: [{ $ref: row }], cells: {} })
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

  // FR-TABLE-090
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

    // A held key does not close the dialog it just opened.
    press(headers[1] as HTMLElement, 'Enter', { repeat: true })
    expect(tableColumnsState.tableColumnEditor?.columnId).toBe(columns[1]?.id)
  })

  // FR-TABLE-090
  it('opens nothing on Enter for a reader', () => {
    accessState.pageCanWrite = false
    const { headers, press } = headerRow()
    press(headers[0] as HTMLElement, 'Enter')
    expect(tableColumnsState.tableColumnEditor).toBeNull()
  })

  // FR-TABLE-089
  it('moves across the header row and down into the column', () => {
    const { headers, cells, press } = headerRow()
    const [first, second, third] = headers
    if (!first || !second || !third) throw new Error('headers missing')
    first.focus()

    press(first, 'ArrowRight')
    expect(document.activeElement).toBe(second)
    press(second, 'ArrowRight')
    expect(document.activeElement).toBe(third)
    // The row's ends stop the keys.
    press(third, 'ArrowRight')
    expect(document.activeElement).toBe(third)
    press(third, 'ArrowLeft')
    expect(document.activeElement).toBe(second)

    // Down is the column's first cell, not the menu.
    expect(press(second, 'ArrowDown').defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(cells[1])
    expect(tableColumnsState.tableColumnMenu).toBeNull()
  })

  // FR-TABLE-089
  it('leaves Alt and Shift with the arrows to moving and sizing the column', () => {
    const { headers, press } = headerRow()
    const first = headers[0] as HTMLElement
    first.focus()
    press(first, 'ArrowRight', { shiftKey: true })
    press(first, 'ArrowDown', { ctrlKey: true })
    expect(document.activeElement).toBe(first)
  })

  // FR-TABLE-098
  it('uses consistent Delete column wording in the removal confirmation dialog', () => {
    const { columns } = headerRow()
    dialogsState.confirmDialog = null
    removeTableColumn(columns[1]?.id ?? null)
    const dialog = () => dialogsState.confirmDialog
    expect(dialog()?.title).toBe('Delete column?')
    expect(dialog()?.confirmLabel).toBe('Delete column')
    dialogsState.confirmDialog = null
  })
})
