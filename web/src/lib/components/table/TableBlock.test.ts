import { fireEvent, render, screen } from '@testing-library/svelte'
import { describe, expect, it, vi } from 'vitest'
import TableBlockHarness from '@/test/TableBlockHarness.svelte'
import {
  newColumnId,
  newDocumentId,
  newLocalRowId,
  type ColumnId,
  type TableRowKey,
} from '@/lib/models/ids'
import type { TableSectionConfig } from '@/lib/models/types'

/*
 * Requirements: a table is a generic `page_blocks` entry. Columns are simple
 * definitions without sources; rows are linked page documents or
 * `local-row:<uuid>` keys. `/table` adds a ghost column header (`+`) and a
 * ghost row (`+ New row`). Hovering a column header reveals a `+` handle on
 * its right edge to insert a column there; the trailing ghost `+` appends one.
 * The ghost header spans the whole header and its body cells hold the
 * per-row delete action on hover. Holding a row or column header on touch
 * starts a drag, and Alt+Arrows reorder from a focused table cell. Clicking a
 * column header edits only its label and type. **+ New row** appends a
 * document-less row immediately, so no empty page is created while you decide
 * what to put in it. Linked rows keep their existing pages when removed, and
 * pages created for a row are deleted with it.
 */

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
  } = {},
) {
  const columnId = options.columnId ?? newColumnId()
  const documentRow = options.documentRow ?? newDocumentId()
  const localRow = options.localRow ?? newLocalRowId()
  const extraColumnId = options.extraColumn
    ? (options.extraColumnId ?? newColumnId())
    : null
  const config: TableSectionConfig = {
    columns: [
      { id: columnId, name: 'Priority', type: 'text' },
      ...(extraColumnId
        ? [{ id: extraColumnId, name: 'Owner', type: 'text' as const }]
        : []),
    ],
    rows: [{ $ref: documentRow }, { $ref: localRow }],
    cells: {},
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

  // FR-TABLE-004
  it('keeps rows off the native drag path but available to touch holds', async () => {
    const {
      columnId,
      documentRow,
      onColumnDragStart,
      onColumnDragEnd,
      onRowDragStart,
      onRowDragEnd,
    } = setup()
    const header = screen.getByRole('columnheader', { name: 'Priority' })
    const row = screen.getByText('Cell 1').closest('tr')
    if (!row) throw new Error('row not found')

    expect(header).toHaveAttribute('data-touch-drag', 'hold')
    expect(header).toHaveAttribute('draggable', 'true')
    expect(row).toHaveAttribute('data-touch-drag', 'hold')
    expect(row).not.toHaveAttribute('draggable')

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

  // FR-TABLE-003, FR-TABLE-055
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
    const rowKey = newDocumentId()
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
    const rowKey = newDocumentId()
    const localRow = newLocalRowId()
    setup({
      documentRow: rowKey,
      localRow,
      rowDrag: rowKey,
      rowDrop: { rowRef: localRow, after: true },
    })

    expect(document.querySelectorAll('.table-drop-placeholder')).toHaveLength(
      1,
    )
  })

  // FR-TABLE-023, FR-TABLE-096
  it('offers a named control under the rows with a visible + Add row label', async () => {
    const onAddRow = vi.fn()
    setup({ onAddRow })

    const button = screen.getByRole('button', { name: 'Add row' })
    expect(button.textContent?.replace(/\s+/g, ' ').trim()).toBe('+ Add row')
    await fireEvent.click(button)
    expect(onAddRow).toHaveBeenCalledTimes(1)
  })

  // FR-TABLE-023
  it('does not offer to add a row on a read-only page', () => {
    setup({ pageCanWrite: false, onAddRow: vi.fn() })

    expect(screen.queryByRole('button', { name: 'Add row' })).toBeNull()
  })
})
