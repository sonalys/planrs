import { fireEvent, render, screen } from '@testing-library/svelte'
import type { HeaderContext } from '@tanstack/svelte-table'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { accessState } from '@/lib/app/core/access.svelte'
import type { tableFeatureSet } from '@/lib/app/page/tableCells.svelte'
import { newColumnId } from '@/lib/models/ids'
import type { TableRowConfig, TableSectionConfig } from '@/lib/models/types'

const toggleTableColumnMenu = vi.fn()
const handleTableColumnHeaderKeydown = vi.fn()

vi.mock('@/lib/app/page/tableColumns.svelte', () => ({
  tableColumnsState: { tableColumnMenu: null },
  toggleTableColumnMenu,
  handleTableColumnHeaderKeydown,
}))

const { default: PageTableColumnHeader } = await import(
  './PageTableColumnHeader.svelte'
)

const COLUMN_ID = newColumnId()

const CONFIG: TableSectionConfig = {
  columns: [{ id: COLUMN_ID, name: 'Status', type: 'string' }],
  rows: [],
}

function makeContext(): HeaderContext<
  typeof tableFeatureSet,
  TableRowConfig,
  unknown
> {
  return {
    column: { id: COLUMN_ID },
  } as unknown as HeaderContext<typeof tableFeatureSet, TableRowConfig, unknown>
}

describe('PageTableColumnHeader', () => {
  afterEach(() => {
    accessState.pageCanWrite = false
    toggleTableColumnMenu.mockReset()
    handleTableColumnHeaderKeydown.mockReset()
  })

  // FR-TABLE-049, FR-TABLE-054, FR-TABLE-111
  it('renders only column name and type without an ellipsis indicator and opens menu on click', async () => {
    accessState.pageCanWrite = true
    const { container } = render(PageTableColumnHeader, {
      props: {
        config: CONFIG,
        context: makeContext(),
      },
    })

    const button = screen.getByRole('button', { name: /Status/ })
    expect(button.textContent).not.toContain('⋯')
    expect(button.textContent).not.toContain('...')
    expect(container.querySelector('.table-column-more')).toBeNull()
    expect(container.querySelector('.table-column-name')?.textContent).toBe(
      'Status',
    )
    expect(container.querySelector('.table-column-meta')?.textContent).toBe(
      'string',
    )

    await fireEvent.click(button)
    expect(toggleTableColumnMenu).toHaveBeenCalledWith(
      button,
      COLUMN_ID,
      true,
    )

    await fireEvent.keyDown(button, { key: 'Enter' })
    expect(handleTableColumnHeaderKeydown).toHaveBeenCalledWith(
      expect.any(KeyboardEvent),
      COLUMN_ID,
    )
  })

  // FR-TABLE-055
  it('renders a non-interactive header for read-only views', () => {
    accessState.pageCanWrite = true
    const { container } = render(PageTableColumnHeader, {
      props: {
        config: CONFIG,
        context: makeContext(),
        readOnly: true,
      },
    })

    expect(screen.queryByRole('button')).toBeNull()
    expect(container.querySelector('.table-column-more')).toBeNull()
    expect(container.querySelector('.table-column-name')?.textContent).toBe(
      'Status',
    )
    expect(container.querySelector('.table-column-meta')?.textContent).toBe(
      'string',
    )
  })
})
