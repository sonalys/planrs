import { render, screen } from '@testing-library/svelte'
import { describe, expect, it } from 'vitest'
import LocalTableViewHarness from '../../../test/LocalTableViewHarness.svelte'
import { newColumnId, newDocumentId } from '../../models/ids'
import type { TableSectionConfig } from '../../models/types'

/*
 * Requirements: every table section renders its own config, so a page can
 * hold several independent tables at once.
 */

function config(name = 'Status'): TableSectionConfig {
  return {
    columns: [{ id: newColumnId(), name, type: 'text' }],
    rows: [{ $ref: newDocumentId() }, { $ref: newDocumentId() }],
    cells: {},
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

  it('adds the tools column only when the page is writable', () => {
    const rendered = render(LocalTableViewHarness, { config: config() })
    expect(screen.queryByText('tools')).not.toBeInTheDocument()

    rendered.rerender({ config: config(), pageCanWrite: true })
    expect(screen.getByText('tools')).toBeInTheDocument()
  })
})
