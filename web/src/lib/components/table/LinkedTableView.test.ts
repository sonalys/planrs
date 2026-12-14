import { render, screen } from '@testing-library/svelte'
import { describe, expect, it } from 'vitest'
import LinkedTableViewHarness from '@/test/LinkedTableViewHarness.svelte'
import { newColumnId, newRowId } from '@/lib/models/ids'
import type { TableSectionConfig } from '@/lib/models/types'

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
})
