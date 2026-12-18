import { render, screen } from '@testing-library/svelte'
import { describe, expect, it } from 'vitest'
import LocalTableViewHarness from '@/test/LocalTableViewHarness.svelte'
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

describe('LocalTableView', () => {
  it('renders headers and cells from its own config and section', () => {
    render(LocalTableViewHarness, {
      config: config('Priority'),
      sectionId: 'table-b',
    })

    expect(
      screen.getByRole('columnheader', { name: 'Priority' }),
    ).toBeInTheDocument()
    expect(screen.getByText('table-b cell 1')).toBeInTheDocument()
    expect(screen.getByText('table-b cell 2')).toBeInTheDocument()
    expect(screen.queryByText('table-a cell 1')).not.toBeInTheDocument()
  })

  it('renders row handles and add-column action only when the page is writable without a ghost column', () => {
    const table = config()
    const rendered = render(LocalTableViewHarness, { config: table })
    expect(rendered.container.querySelectorAll('thead th')).toHaveLength(1)
    expect(screen.queryByText(/handle /)).not.toBeInTheDocument()
    expect(screen.queryByText('add-column section-one')).not.toBeInTheDocument()

    rendered.rerender({ config: table, pageCanWrite: true })
    expect(rendered.container.querySelectorAll('thead th')).toHaveLength(1)
    expect(screen.getAllByText(/handle /)).toHaveLength(2)
    expect(screen.getByText('add-column section-one')).toBeInTheDocument()
  })
  it('keeps a row element when the rows are reordered', async () => {
    const table = config()
    const rendered = render(LocalTableViewHarness, { config: table })
    const before = rendered.container.querySelectorAll('tbody tr')
    expect(before).toHaveLength(2)

    await rendered.rerender({
      config: { ...table, rows: [table.rows[1], table.rows[0]] },
    })

    const after = rendered.container.querySelectorAll('tbody tr')
    expect(after[0]).toBe(before[1])
    expect(after[1]).toBe(before[0])
  })

  it('renders a document that repeats a row instead of failing', () => {
    const table = config()
    const rendered = render(LocalTableViewHarness, {
      config: { ...table, rows: [table.rows[0], table.rows[0]] },
    })
    expect(rendered.container.querySelectorAll('tbody tr')).toHaveLength(2)
  })
})
