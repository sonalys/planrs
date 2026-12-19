import { fireEvent, render, screen } from '@testing-library/svelte'
import { afterEach, describe, expect, it } from 'vitest'
import LinkedTableViewHarness from '@/test/LinkedTableViewHarness.svelte'
import { newColumnId, newRowId } from '@/lib/models/ids'
import type { TableSectionConfig } from '@/lib/models/types'
import { clearTableSortRegistry } from '@/lib/table/tableSort.svelte'

function config(name = 'Status'): TableSectionConfig {
  return {
    columns: [{ id: newColumnId(), name, type: 'string' }],
    rows: [
      { id: newRowId(), cells: {} },
      { id: newRowId(), cells: {} },
    ],
  }
}

describe('LinkedTableView', () => {
  afterEach(() => {
    localStorage.clear()
    clearTableSortRegistry()
  })

  it('renders the headers and rows of its own config', () => {
    render(LinkedTableViewHarness, { config: config('Priority') })

    expect(
      screen.getByRole('columnheader', { name: 'Priority' }),
    ).toBeInTheDocument()
    expect(screen.getByText('Cell 1')).toBeInTheDocument()
    expect(screen.getByText('Cell 2')).toBeInTheDocument()
  })
  it('reflects a new source row list without remounting the view', async () => {
    const { rerender } = render(LinkedTableViewHarness, { config: config() })
    expect(screen.getByText('Cell 2')).toBeInTheDocument()

    const next = config()
    next.rows = next.rows.slice(0, 1)
    await rerender({ config: next })

    expect(screen.getByText('Cell 1')).toBeInTheDocument()
    expect(screen.queryByText('Cell 2')).toBeNull()
  })
  it('applies the column widths remembered for this view', () => {
    const table = config('Priority')
    const columnId = table.columns[0]?.id ?? ''
    localStorage.setItem(
      'planrs:offline:tableColumnWidths:view-1',
      JSON.stringify({ [columnId]: 200 }),
    )

    render(LinkedTableViewHarness, { config: table, tableId: 'view-1' })

    const header = screen.getByRole('columnheader', { name: 'Priority' })
    expect(header).toHaveStyle({ width: '200px' })
    expect(header.closest('table')).toHaveClass('fixed-columns')
    localStorage.clear()
  })
  it('keeps another view of the same table at its own widths', () => {
    const table = config('Priority')
    const columnId = table.columns[0]?.id ?? ''
    localStorage.setItem(
      'planrs:offline:tableColumnWidths:view-1',
      JSON.stringify({ [columnId]: 200 }),
    )

    render(LinkedTableViewHarness, { config: table, tableId: 'view-2' })

    const header = screen.getByRole('columnheader', { name: 'Priority' })
    expect(header.style.width).toBe('')
    expect(header.closest('table')).not.toHaveClass('fixed-columns')
    localStorage.clear()
  })

  it('shows the linked table error', () => {
    render(LinkedTableViewHarness, {
      config: config(),
      status: 'error',
      error: 'Could not load the linked table.',
    })

    expect(
      screen.getByText('Could not load the linked table.'),
    ).toBeInTheDocument()
  })

  it('sorts linked table views independently per tableId and persists preference', async () => {
    const col = newColumnId()
    const r1 = newRowId()
    const r2 = newRowId()
    const table: TableSectionConfig = {
      columns: [{ id: col, name: 'Priority', type: 'integer' }],
      rows: [
        { id: r1, cells: { [col]: { type: 'integer', value: 30 } } },
        { id: r2, cells: { [col]: { type: 'integer', value: 10 } } },
      ],
    }

    const view1 = render(LinkedTableViewHarness, {
      config: table,
      tableId: 'linked-view-1',
    })
    const btn1 = view1.container.querySelector<HTMLButtonElement>(
      `button[data-column-sort="${col}"]`,
    )
    await fireEvent.click(btn1!)
    expect(
      view1.container.querySelector('thead th[data-column-id]'),
    ).toHaveAttribute('aria-sort', 'ascending')
    expect(
      [...view1.container.querySelectorAll('tbody tr')].map((tr) =>
        tr.getAttribute('data-table-view-row'),
      ),
    ).toEqual([r2, r1])
    expect(
      view1.container.querySelector('.table-sort-status')?.textContent,
    ).toBe('Sorted by Priority, ascending, 2 rows')

    const view2 = render(LinkedTableViewHarness, {
      config: table,
      tableId: 'linked-view-2',
    })
    expect(
      view2.container.querySelector('thead th[data-column-id]'),
    ).not.toHaveAttribute('aria-sort')
    expect(
      [...view2.container.querySelectorAll('tbody tr')].map((tr) =>
        tr.getAttribute('data-table-view-row'),
      ),
    ).toEqual([r1, r2])
  })
})
