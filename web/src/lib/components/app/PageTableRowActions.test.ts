import { fireEvent, render, screen } from '@testing-library/svelte'
import { describe, expect, it, vi } from 'vitest'
import type { TableRowKey } from '@/lib/models/ids'
import PageTableRowActions from './PageTableRowActions.svelte'

const mocks = vi.hoisted(() => ({
  toggleTableRowMenu: vi.fn(),
}))

vi.mock('@/lib/app/core/access.svelte', () => ({
  accessState: { pageCanWrite: true },
}))

vi.mock('@/lib/app/page/blockTables.svelte', () => ({
  blockTableConfig: () => null,
}))

vi.mock('@/lib/app/page/tableCells.svelte', () => ({
  tableCellsState: { tableCellEdit: null },
  tableRowLabel: () => 'Row 1',
}))

vi.mock('@/lib/app/page/tableRows.svelte', () => ({
  handleTableRowReorderKeydown: vi.fn(),
  tableRowsState: { tableRowMenu: null },
  toggleTableRowMenu: mocks.toggleTableRowMenu,
}))

describe('PageTableRowActions', () => {
  it('exposes the left vertical drag pin without a browser-native title tooltip and opens the row menu on click', async () => {
    mocks.toggleTableRowMenu.mockReset()
    render(PageTableRowActions, {
      props: {
        sectionId: 'table-1',
        row: { id: 'row-1' as TableRowKey, cells: {} },
      },
    })

    const grip = screen.getByRole('button', { name: 'Reorder row Row 1' })
    expect(grip).toHaveAttribute('data-table-row-drag', 'row-1')
    expect(grip).toHaveAttribute('aria-haspopup', 'menu')
    expect(grip).not.toHaveAttribute('title')
    expect(screen.queryByRole('button', { name: 'Remove table row' })).toBeNull()

    await fireEvent.click(grip)
    expect(mocks.toggleTableRowMenu).toHaveBeenCalledWith(
      'table-1',
      'row-1',
      grip,
      true,
    )
  })
})
