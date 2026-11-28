import { render, screen } from '@testing-library/svelte'
import { describe, expect, it } from 'vitest'
import ViewTableBlock from '@/lib/components/table/ViewTableBlock.svelte'
import ViewTableBlockHarness from '@/test/ViewTableBlockHarness.svelte'
import { newColumnId, newDocumentId } from '@/lib/models/ids'
import type { TableSectionConfig } from '@/lib/models/types'

/*
 * Requirements: a view can source another page's table and renders it read-only
 * with the same TanStack model and formatting, including the source title
 * editor and rows.
 */

function config(): TableSectionConfig {
  const columnId = newColumnId()
  return {
    columns: [{ id: columnId, name: 'Status', type: 'text' }],
    rows: [{ $ref: newDocumentId() }, { $ref: newDocumentId() }],
    cells: {},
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

    expect(
      screen.getByText('Could not load the linked table.'),
    ).toBeInTheDocument()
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
