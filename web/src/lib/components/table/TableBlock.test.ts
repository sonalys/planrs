import { fireEvent, render, screen } from '@testing-library/svelte'
import { describe, expect, it, vi } from 'vitest'
import TableBlockHarness from '@/test/TableBlockHarness.svelte'
import {
  newColumnId,
  newRowId,
  type ColumnId,
  type TableRowKey,
} from '@/lib/models/ids'
import type { TableSectionConfig } from '@/lib/models/types'

function setup(
  options: {
    pageCanWrite?: boolean
    columnId?: ColumnId
    documentRow?: TableRowKey
    localRow?: TableRowKey
    extraColumn?: boolean
    extraColumnId?: ColumnId
    columnDrag?: ColumnId | null
    columnDrop?: { columnId: string; after: boolean } | null
    rowDrag?: TableRowKey | null
    rowDrop?: { rowRef: TableRowKey; after: boolean } | null
    onAddRow?: () => void
    onOpenRowMenu?: (
      rowRef: TableRowKey,
      point: { x: number; y: number },
    ) => void
  } = {},
) {
  const columnId = options.columnId ?? newColumnId()
  const documentRow = options.documentRow ?? newRowId()
  const localRow = options.localRow ?? newRowId()
  const extraColumnId = options.extraColumn
    ? (options.extraColumnId ?? newColumnId())
    : null
  const config: TableSectionConfig = {
    columns: [
      { id: columnId, name: 'Priority', type: 'string' },
      ...(extraColumnId
        ? [{ id: extraColumnId, name: 'Owner', type: 'string' as const }]
        : []),
    ],
    rows: [
      { id: documentRow, cells: {} },
      { id: localRow, cells: {} },
    ],
  }

  const onColumnDragStart = vi.fn()
  const onColumnDragEnd = vi.fn()
  const onColumnDragOver = vi.fn()
  const onColumnDrop = vi.fn()
  const onRowDragStart = vi.fn()
  const onRowDragEnd = vi.fn()
  const onRowDragOver = vi.fn()
  const onRowDrop = vi.fn()

  render(TableBlockHarness, {
    config,
    pageCanWrite: options.pageCanWrite ?? true,
    dragEnabled: options.pageCanWrite ?? true,
    columnDrag: options.columnDrag ?? null,
    columnDrop: options.columnDrop ?? null,
    rowDrag: options.rowDrag ?? null,
    rowDrop: options.rowDrop ?? null,
    onColumnDragStart,
    onColumnDragEnd,
    onColumnDragOver,
    onColumnDrop,
    onRowDragStart,
    onRowDragEnd,
    onRowDragOver,
    onRowDrop,
    onAddRow: options.onAddRow,
    onOpenRowMenu: options.onOpenRowMenu,
  })

  return {
    columnId,
    documentRow,
    localRow,
    extraColumnId,
    onColumnDragStart,
    onColumnDragEnd,
    onColumnDragOver,
    onColumnDrop,
    onRowDragStart,
    onRowDragEnd,
    onRowDragOver,
    onRowDrop,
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

  it('forwards column drag-over and drop events', async () => {
    const { columnId, onColumnDragOver, onColumnDrop } = setup()
    const header = screen.getByRole('columnheader', { name: 'Priority' })

    await fireEvent.dragOver(header)
    expect(onColumnDragOver).toHaveBeenCalledWith(expect.anything(), columnId)

    await fireEvent.drop(header)
    expect(onColumnDrop).toHaveBeenCalledWith(expect.anything(), columnId)
  })
  it('keeps rows off the native and touch-hold drag paths while forwarding handle drags and row context menu', async () => {
    const onOpenRowMenu = vi.fn()
    const {
      columnId,
      documentRow,
      onColumnDragStart,
      onColumnDragEnd,
      onRowDragStart,
      onRowDragEnd,
    } = setup({ onOpenRowMenu })
    const header = screen.getByRole('columnheader', { name: 'Priority' })
    const row = screen.getByText('Cell 1').closest('tr')
    if (!row) throw new Error('row not found')

    expect(header).toHaveAttribute('data-touch-drag', 'hold')
    expect(header).toHaveAttribute('draggable', 'true')
    expect(row).not.toHaveAttribute('data-touch-drag')
    expect(row).not.toHaveAttribute('draggable')

    await fireEvent.contextMenu(row, { clientX: 120, clientY: 80 })
    expect(onOpenRowMenu).toHaveBeenCalledWith(documentRow, { x: 120, y: 80 })

    await fireEvent.dragStart(header)
    expect(onColumnDragStart).toHaveBeenCalledWith(expect.anything(), columnId)
    await fireEvent.dragEnd(header)
    expect(onColumnDragEnd).toHaveBeenCalledOnce()

    const cell = row.querySelector('td')
    if (!cell) throw new Error('row cell not found')
    const grip = document.createElement('button')
    grip.draggable = true
    cell.append(grip)

    await fireEvent.dragStart(grip)
    expect(onRowDragStart).toHaveBeenCalledWith(expect.anything(), documentRow)
    await fireEvent.dragEnd(grip)
    expect(onRowDragEnd).toHaveBeenCalledOnce()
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
    const { onColumnDragOver, onColumnDrop, onRowDragOver, onRowDrop } = setup({
      pageCanWrite: false,
    })
    const header = screen.getByRole('columnheader', { name: 'Priority' })
    const row = screen.getByText('Cell 1').closest('tr')
    if (!row) throw new Error('row not found')

    expect(header).not.toHaveAttribute('data-touch-drag')
    expect(row).not.toHaveAttribute('data-touch-drag')

    await fireEvent.dragOver(header)
    await fireEvent.drop(header)
    await fireEvent.dragOver(row)
    await fireEvent.drop(row)

    expect(onColumnDragOver).not.toHaveBeenCalled()
    expect(onColumnDrop).not.toHaveBeenCalled()
    expect(onRowDragOver).not.toHaveBeenCalled()
    expect(onRowDrop).not.toHaveBeenCalled()
  })

  it('marks the dragged column and hides a same-position drop', () => {
    const columnId = newColumnId()
    setup({
      columnId,
      columnDrag: columnId,
      columnDrop: { columnId, after: false },
    })
    const header = screen.getByRole('columnheader', { name: 'Priority' })

    expect(header).toHaveClass('dragging')
    expect(header).not.toHaveClass('drop-before')
  })

  it('marks a real column drop target', () => {
    const columnId = newColumnId()
    const extraColumnId = newColumnId()
    setup({
      columnId,
      extraColumn: true,
      extraColumnId,
      columnDrag: columnId,
      columnDrop: { columnId: extraColumnId, after: true },
    })
    const header = screen.getByRole('columnheader', { name: 'Owner' })

    expect(header).toHaveClass('drop-after')
  })

  it('hides the drop row when the dragged row would not move', () => {
    const rowKey = newRowId()
    setup({
      documentRow: rowKey,
      rowDrag: rowKey,
      rowDrop: { rowRef: rowKey, after: true },
    })
    const row = screen.getByText('Cell 1').closest('tr')
    if (!row) throw new Error('row not found')

    expect(row).toHaveClass('dragging')
    expect(document.querySelector('.table-drop-placeholder')).toBeNull()
  })

  it('renders an empty drop row for a real row move', () => {
    const rowKey = newRowId()
    const localRow = newRowId()
    setup({
      documentRow: rowKey,
      localRow,
      rowDrag: rowKey,
      rowDrop: { rowRef: localRow, after: true },
    })

    expect(document.querySelectorAll('.table-drop-placeholder')).toHaveLength(1)
  })
  it('offers a named control under the rows with a visible + Add row label', async () => {
    const onAddRow = vi.fn()
    setup({ onAddRow })

    const button = screen.getByRole('button', { name: 'Add row' })
    expect(button.textContent?.replace(/\s+/g, ' ').trim()).toBe('+ Add row')
    await fireEvent.click(button)
    expect(onAddRow).toHaveBeenCalledTimes(1)
  })
  it('does not offer to add a row on a read-only page', () => {
    setup({ pageCanWrite: false, onAddRow: vi.fn() })

    expect(screen.queryByRole('button', { name: 'Add row' })).toBeNull()
  })
})
