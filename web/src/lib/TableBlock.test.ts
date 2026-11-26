import { fireEvent, render, screen } from '@testing-library/svelte'
import { createRawSnippet } from 'svelte'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import TableBlockHarness from '../test/TableBlockHarness.svelte'
import {
  newColumnId,
  newDocumentId,
  newLocalRowId,
  type ColumnId,
  type TableRowKey,
} from './ids'
import type { TableSectionConfig } from './types'

function setup(
  options: {
    pageCanWrite?: boolean
    columnId?: ColumnId
    documentRow?: TableRowKey
    columnDrag?: ColumnId | null
    columnDrop?: { columnId: string; after: boolean } | null
    rowDrag?: TableRowKey | null
    rowDrop?: { rowRef: TableRowKey; after: boolean } | null
  } = {},
) {
  const columnId = options.columnId ?? newColumnId()
  const documentRow = options.documentRow ?? newDocumentId()
  const localRow = newLocalRowId()
  const config: TableSectionConfig = {
    columns: [{ id: columnId, name: 'Priority', type: 'text' }],
    rows: [{ $ref: documentRow }, { $ref: localRow }],
    cells: {},
  }

  const onColumnDragOver = vi.fn()
  const onColumnDrop = vi.fn()
  const onRowDragOver = vi.fn()
  const onRowDrop = vi.fn()
  const onAddRow = vi.fn()
  const onOpenRowSearch = vi.fn()
  const rowSearchPanel = createRawSnippet(() => ({
    render: () => '<div>row search panel</div>',
  }))

  render(TableBlockHarness, {
    config,
    pageCanWrite: options.pageCanWrite ?? true,
    columnDrag: options.columnDrag ?? null,
    columnDrop: options.columnDrop ?? null,
    rowDrag: options.rowDrag ?? null,
    rowDrop: options.rowDrop ?? null,
    onColumnDragOver,
    onColumnDrop,
    onRowDragOver,
    onRowDrop,
    onAddRow,
    onOpenRowSearch,
    rowSearchPanel,
  })

  return {
    columnId,
    documentRow,
    localRow,
    onColumnDragOver,
    onColumnDrop,
    onRowDragOver,
    onRowDrop,
    onAddRow,
    onOpenRowSearch,
    rowSearchPanel,
  }
}

describe('TableBlock', () => {
  it('renders column headers and row cells', () => {
    setup()

    expect(
      screen.getByRole('columnheader', { name: 'Priority' }),
    ).toBeInTheDocument()
    expect(screen.getByText('Cell 1')).toBeInTheDocument()
    expect(screen.getByText('Cell 2')).toBeInTheDocument()
  })

  it('adds a blank row and opens row search from the ghost row', async () => {
    const { onAddRow, onOpenRowSearch } = setup()

    await userEvent.click(screen.getByRole('button', { name: '+ New row' }))
    expect(onAddRow).toHaveBeenCalledOnce()

    await userEvent.click(
      screen.getByRole('button', { name: 'Link an existing page as a row' }),
    )
    expect(onOpenRowSearch).toHaveBeenCalledOnce()
  })

  it('hides write-only row actions for read-only pages', () => {
    setup({ pageCanWrite: false })

    expect(
      screen.queryByRole('button', { name: '+ New row' }),
    ).not.toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: 'Link an existing page as a row' }),
    ).not.toBeInTheDocument()
  })

  it('forwards column drag-over and drop events', async () => {
    const { columnId, onColumnDragOver, onColumnDrop } = setup()
    const header = screen.getByRole('columnheader', { name: 'Priority' })

    await fireEvent.dragOver(header)
    expect(onColumnDragOver).toHaveBeenCalledWith(expect.anything(), columnId)

    await fireEvent.drop(header)
    expect(onColumnDrop).toHaveBeenCalledWith(expect.anything(), columnId)
  })

  it('forwards row drag-over and drop events', async () => {
    const { documentRow, onRowDragOver, onRowDrop } = setup()
    const row = screen.getByText('Cell 1').closest('tr')
    if (!row) throw new Error('row not found')

    await fireEvent.dragOver(row)
    expect(onRowDragOver).toHaveBeenCalledWith(expect.anything(), documentRow)

    await fireEvent.drop(row)
    expect(onRowDrop).toHaveBeenCalledWith(expect.anything(), documentRow)
  })

  it('does not forward drag events for read-only pages', async () => {
    const {
      onColumnDragOver,
      onColumnDrop,
      onRowDragOver,
      onRowDrop,
    } = setup({ pageCanWrite: false })
    const header = screen.getByRole('columnheader', { name: 'Priority' })
    const row = screen.getByText('Cell 1').closest('tr')
    if (!row) throw new Error('row not found')

    await fireEvent.dragOver(header)
    await fireEvent.drop(header)
    await fireEvent.dragOver(row)
    await fireEvent.drop(row)

    expect(onColumnDragOver).not.toHaveBeenCalled()
    expect(onColumnDrop).not.toHaveBeenCalled()
    expect(onRowDragOver).not.toHaveBeenCalled()
    expect(onRowDrop).not.toHaveBeenCalled()
  })

  it('marks dragged and drop-target columns', () => {
    const columnId = newColumnId()
    setup({
      columnId,
      columnDrag: columnId,
      columnDrop: { columnId, after: false },
    })
    const header = screen.getByRole('columnheader', { name: 'Priority' })

    expect(header).toHaveClass('dragging')
    expect(header).toHaveClass('drop-before')
  })

  it('marks dragged and drop-target rows', () => {
    const rowKey = newDocumentId()
    setup({
      documentRow: rowKey,
      rowDrag: rowKey,
      rowDrop: { rowRef: rowKey, after: true },
    })
    const row = screen.getByText('Cell 1').closest('tr')
    if (!row) throw new Error('row not found')

    expect(row).toHaveClass('dragging')
    expect(row).toHaveClass('drop-after')
  })

  it('renders the row search panel', () => {
    setup()
    expect(screen.getByText('row search panel')).toBeInTheDocument()
  })
})
