import { render, screen } from '@testing-library/svelte'
import { describe, expect, it } from 'vitest'
import ViewTableBlock from './ViewTableBlock.svelte'
import ViewTableBlockHarness from '@/test/ViewTableBlockHarness.svelte'
import { newColumnId, newRowId } from '@/lib/models/ids'
import type { TableSectionConfig } from '@/lib/models/types'

function config(): TableSectionConfig {
  const columnId = newColumnId()
  return {
    columns: [{ id: columnId, name: 'Status', type: 'string' }],
    rows: [
      { id: newRowId(), cells: {} },
      { id: newRowId(), cells: {} },
    ],
  }
}

describe('ViewTableBlock', () => {
  it('shows an error when the linked table fails to load', () => {
    render(ViewTableBlock, {
      table: null as never,
      config: null,
      status: 'error',
      error: 'Could not load the linked table.',
    })

    const alert = screen.getByRole('alert')
    expect(alert).toHaveClass('view-block-error', 'view-table-error')
    expect(alert).toHaveTextContent('Could not load the linked table.')
  })

  it('shows a loading state until the linked config arrives', () => {
    render(ViewTableBlock, {
      table: null as never,
      config: null,
      status: 'loading',
      error: '',
    })

    expect(screen.getByText('Loading linked table…')).toBeInTheDocument()
  })

  it('renders linked headers and rows', () => {
    render(ViewTableBlockHarness, {
      config: config(),
      status: 'ready',
      error: '',
    })

    expect(
      screen.getByRole('columnheader', { name: 'Status' }),
    ).toBeInTheDocument()
    expect(screen.getByText('Cell 1')).toBeInTheDocument()
    expect(screen.getByText('Cell 2')).toBeInTheDocument()
  })
})
