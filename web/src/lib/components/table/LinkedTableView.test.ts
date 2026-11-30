import { render, screen } from '@testing-library/svelte'
import { describe, expect, it } from 'vitest'
import LinkedTableViewHarness from '@/test/LinkedTableViewHarness.svelte'
import { newColumnId, newDocumentId } from '@/lib/models/ids'
import type { TableSectionConfig } from '@/lib/models/types'

/*
 * Requirements: each view section renders the table it links to, so a page can
 * show several different linked tables at once.
 */

function config(name = 'Status'): TableSectionConfig {
  return {
    columns: [{ id: newColumnId(), name, type: 'text' }],
    rows: [{ $ref: newDocumentId() }, { $ref: newDocumentId() }],
    cells: {},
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

  // FR-TABLE-007
  it('reflects a new source row list without remounting the view', async () => {
    const { rerender } = render(LinkedTableViewHarness, { config: config() })
    expect(screen.getByText('Cell 2')).toBeInTheDocument()

    const next = config()
    next.rows = next.rows.slice(0, 1)
    await rerender({ config: next })

    expect(screen.getByText('Cell 1')).toBeInTheDocument()
    expect(screen.queryByText('Cell 2')).toBeNull()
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
