import { render, screen } from '@testing-library/svelte'
import { describe, expect, it, vi } from 'vitest'
import PageTableRowActions from './PageTableRowActions.svelte'

vi.mock('@/lib/app/core/access.svelte', () => ({
  accessState: { pageCanWrite: true },
}))

vi.mock('@/lib/app/page/blockTables.svelte', () => ({
  blockTableConfig: () => null,
}))

vi.mock('@/lib/app/page/tableCells.svelte', () => ({
  tableCellsState: { tableCellEdit: null },
  tableFeatureSet: {},
  tableRowLabel: () => 'Row 1',
}))

vi.mock('@/lib/app/page/tableRows.svelte', () => ({
  handleTableRowReorderKeydown: vi.fn(),
  removeTableRow: vi.fn(),
}))

// FR-TABLE-110
describe('PageTableRowActions', () => {
  it('exposes the row drag handle aria-label without a browser-native title tooltip', () => {
    render(PageTableRowActions, {
      props: {
        sectionId: 'table-1',
        context: {
          row: { original: { id: 'row-1', cells: {} } },
        } as never,
      },
    })

    const grip = screen.getByRole('button', { name: 'Reorder row Row 1' })
    expect(grip).toHaveAttribute('data-table-row-drag', 'row-1')
    expect(grip).not.toHaveAttribute('title')
  })
})
