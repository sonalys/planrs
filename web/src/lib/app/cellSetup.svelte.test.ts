import { beforeEach, describe, expect, it, vi } from 'vitest'
import { type DocumentId, newColumnId, newDocumentId } from '@/lib/models/ids'
import type { TableColumnConfig, TableSectionConfig } from '@/lib/models/types'
import { tableCellKey } from '@/lib/table/tableCells'

/*
 * Requirements: only a cell of a reference column, or of an unlinked column
 * (FR-TABLE-075), is linked by hand to another page or property
 * (FR-TABLE-065), linking it keeps the column a
 * reference column (FR-TABLE-066), opening an unlinked cell of any other
 * column links it to the row page's own property instead (FR-TABLE-067) or
 * says why it cannot (FR-TABLE-069), and a title cell outside a reference
 * column shows the title as text (FR-TABLE-068).
 */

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

// The table store stands in for the page's table block. It is mocked whole:
// `tableData.svelte` and `tableCells.svelte` import each other, so loading the
// original from the mock would hand `tableCells.svelte` the real store.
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

function useTable(config: TableSectionConfig): void {
  table.state.tableConfig = config
  table.state.tableSection = { id: 'table-block', type: 'table', table: config }
}

const {
  cellSetupState,
  linkTableCellProperty,
  openTableCellNewProperty,
  openTableCellSetup,
} = await import('./cellSetup.svelte')
const { handleTableCellKeydown, tableCellDisplayValueFrom, tableCellsState } =
  await import('./tableCells.svelte')
const { documentsState } = await import('./documents.svelte')
const { accessState } = await import('./access.svelte')
const { noticesState } = await import('./notices.svelte')

function column(name: string, type: string): TableColumnConfig {
  return { id: newColumnId(), name, type }
}

function tableWith(row: DocumentId, columns: TableColumnConfig[]) {
  useTable({ columns, rows: [{ $ref: row }], cells: {} })
}

function pressEnter(row: DocumentId, target: TableColumnConfig): void {
  const cell = document.createElement('div')
  cell.addEventListener('keydown', (event) =>
    handleTableCellKeydown(event, row, target),
  )
  cell.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }))
}

describe('linking table cells', () => {
  beforeEach(() => {
    accessState.pageCanWrite = true
    cellSetupState.tableCellSetup = null
    tableCellsState.tableCellEdit = null
    noticesState.editorNotice = ''
    table.saved = []
  })

  // FR-TABLE-065
  it('offers linking only on a cell of a reference column', () => {
    const row = newDocumentId()
    const status = column('Status', 'string')
    const owner = column('Owner', 'reference')
    tableWith(row, [status, owner])

    for (const type of ['string', 'integer', 'boolean', 'url', 'list']) {
      openTableCellSetup(row, { ...status, type })
      expect(cellSetupState.tableCellSetup).toBeNull()
    }

    openTableCellSetup(row, owner)
    expect(cellSetupState.tableCellSetup).toMatchObject({
      rowRef: row,
      columnId: owner.id,
    })
  })

  // FR-TABLE-066
  it('keeps a reference column a reference column when a cell is linked', async () => {
    const row = newDocumentId()
    const other = newDocumentId()
    const owner = column('Owner', 'reference')
    tableWith(row, [owner])
    openTableCellSetup(row, owner)
    const setup = cellSetupState.tableCellSetup
    if (!setup) throw new Error('the reference column did not open its setup')
    setup.docId = other
    setup.path = 'status'
    // The linked page has a text property: linking used to give the column
    // that type.
    setup.fields = [{ path: 'status', label: 'Status', type: 'string' }]

    await linkTableCellProperty()

    expect(table.saved).toHaveLength(1)
    expect(table.saved[0]?.columns).toEqual([owner])
    expect(table.saved[0]?.cells[tableCellKey(row, owner.id)]).toEqual({
      $ref: other,
      path: 'status',
    })
    expect(cellSetupState.tableCellSetup).toBeNull()
    expect(tableCellsState.tableCellEdit).toBeNull()
  })

  // FR-TABLE-065
  it('refuses to link a cell whose column stopped being a reference column', async () => {
    const row = newDocumentId()
    const owner = column('Owner', 'reference')
    tableWith(row, [owner])
    openTableCellSetup(row, owner)
    const setup = cellSetupState.tableCellSetup
    if (!setup) throw new Error('the reference column did not open its setup')
    setup.docId = newDocumentId()
    setup.path = 'title'
    tableWith(row, [{ ...owner, type: 'string' }])

    await linkTableCellProperty()

    expect(table.saved).toEqual([])
    expect(setup.error).not.toBe('')
  })

  // FR-TABLE-067
  it('links an unlinked cell of another column to the row page property', async () => {
    const row = newDocumentId()
    const status = column('Status', 'string')
    tableWith(row, [status])

    pressEnter(row, status)

    await vi.waitFor(() => expect(table.saved).toHaveLength(1))
    expect(cellSetupState.tableCellSetup).toBeNull()
    expect(table.saved[0]?.cells[tableCellKey(row, status.id)]).toEqual({
      $ref: row,
      path: 'Status',
    })
    await vi.waitFor(() =>
      expect(tableCellsState.tableCellEdit).toEqual({
        sectionId: 'table-block',
        rowRef: row,
        columnId: status.id,
      }),
    )
  })

  // FR-TABLE-067
  it('links a renamed column to the property its other rows read', async () => {
    const linked = newDocumentId()
    const row = newDocumentId()
    const renamed = column('State', 'string')
    useTable({
      columns: [renamed],
      rows: [{ $ref: linked }, { $ref: row }],
      cells: {
        [tableCellKey(linked, renamed.id)]: { $ref: linked, path: 'Status' },
      },
    })

    pressEnter(row, renamed)

    await vi.waitFor(() => expect(table.saved).toHaveLength(1))
    expect(table.saved[0]?.cells[tableCellKey(row, renamed.id)]).toEqual({
      $ref: row,
      path: 'Status',
    })
  })

  // FR-TABLE-068
  it('shows the page title as text in a title cell outside a reference column', () => {
    const row = newDocumentId()
    const name = column('Name', 'string')
    useTable({
      columns: [name],
      rows: [{ $ref: row }],
      cells: { [tableCellKey(row, name.id)]: { $ref: row, path: 'title' } },
    })
    documentsState.documentMetadata = {
      [row]: { id: row, properties: { title: 'Listed title' } },
    } as unknown as typeof documentsState.documentMetadata

    // Before the table has loaded the page, the document list knows its title.
    expect(tableCellDisplayValueFrom(table.state.tableConfig, row, name)).toEqual(
      { type: 'string', value: 'Listed title' },
    )
    table.state.tableDocValues = { [row]: { title: 'Loaded title' } }
    expect(tableCellDisplayValueFrom(table.state.tableConfig, row, name)).toEqual(
      { type: 'string', value: 'Loaded title' },
    )
    // FR-TABLE-064: a reference column keeps the page reference.
    expect(
      tableCellDisplayValueFrom(table.state.tableConfig, row, {
        ...name,
        type: 'reference',
      }),
    ).toEqual({ type: 'reference', value: { $ref: row } })
    table.state.tableDocValues = {}
    documentsState.documentMetadata = {}
  })

  // FR-TABLE-075
  it('opens the link panel for an unlinked cell of an unlinked column', async () => {
    const row = newDocumentId()
    const estimate: TableColumnConfig = {
      ...column('Estimate', 'integer'),
      unlinked: true,
    }
    tableWith(row, [estimate])

    pressEnter(row, estimate)

    await vi.waitFor(() =>
      expect(cellSetupState.tableCellSetup).toMatchObject({
        rowRef: row,
        columnId: estimate.id,
        // The row's own page comes first.
        docId: row,
      }),
    )
    // Nothing is linked behind the writer's back (FR-TABLE-067 does not apply).
    expect(table.saved).toEqual([])
    expect(tableCellsState.tableCellEdit).toBeNull()

    // A new property takes the column's type.
    openTableCellNewProperty()
    expect(cellSetupState.tableCellSetup?.newPropertyType).toBe('integer')

    const setup = cellSetupState.tableCellSetup
    if (!setup) throw new Error('the link panel closed')
    setup.newPropertyOpen = false
    setup.path = 'Effort'
    await linkTableCellProperty()

    expect(table.saved).toHaveLength(1)
    expect(table.saved[0]?.columns).toEqual([estimate])
    expect(table.saved[0]?.cells[tableCellKey(row, estimate.id)]).toEqual({
      $ref: row,
      path: 'Effort',
    })
  })

  // FR-TABLE-083
  it('asks for a property before linking an unlinked column’s cell to a page', async () => {
    const row = newDocumentId()
    const estimate: TableColumnConfig = {
      ...column('Estimate', 'integer'),
      unlinked: true,
    }
    tableWith(row, [estimate])
    openTableCellSetup(row, estimate)
    const setup = cellSetupState.tableCellSetup
    if (!setup) throw new Error('the link panel did not open')
    setup.path = ''

    await linkTableCellProperty()

    expect(table.saved).toEqual([])
    expect(setup.error).toBe('Choose a property.')

    // A reference column's cell can still hold the page itself.
    const owner = column('Owner', 'reference')
    tableWith(row, [owner])
    openTableCellSetup(row, owner)
    await linkTableCellProperty()
    expect(table.saved[0]?.cells[tableCellKey(row, owner.id)]).toEqual({
      $ref: row,
      path: '',
    })
  })

  // FR-TABLE-069
  it('says why a column without a property of its own cannot take a value', async () => {
    const row = newDocumentId()
    const source = column('source', 'string')
    tableWith(row, [source])

    pressEnter(row, source)

    await vi.waitFor(() =>
      expect(noticesState.editorNotice).toContain('cannot store values'),
    )
    expect(noticesState.noticeTone).toBe('warning')
    expect(table.saved).toEqual([])
    expect(cellSetupState.tableCellSetup).toBeNull()
  })
})
