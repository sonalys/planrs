import { render, waitFor } from '@testing-library/svelte'
import { describe, expect, it } from 'vitest'
import TableBlockHarness from '@/test/TableBlockHarness.svelte'
import { newColumnId, newDocumentId } from '@/lib/models/ids'
import type { TableSectionConfig } from '@/lib/models/types'

/*
 * Requirements: a table with more columns than fit keeps every column and its
 * row tools usable. The table scrolls sideways inside its block instead of
 * squeezing columns until words break and the tools column disappears.
 */

function wideConfig(columns: number): TableSectionConfig {
  return {
    columns: Array.from({ length: columns }, (_, index) => ({
      id: newColumnId(),
      name: `Column ${index + 1}`,
      type: 'string',
    })),
    rows: [{ $ref: newDocumentId() }],
    cells: {},
  }
}

describe('TableBlock layout', () => {
  // FR-TABLE-026
  it('scrolls sideways and keeps the tools column when columns do not fit', async () => {
    const host = document.createElement('div')
    host.style.width = '480px'
    document.body.append(host)
    const noop = () => {}
    render(
      TableBlockHarness,
      {
        config: wideConfig(8),
        pageCanWrite: true,
        dragEnabled: true,
        columnDrag: null,
        columnDrop: null,
        rowDrag: null,
        rowDrop: null,
        onColumnDragStart: noop,
        onColumnDragEnd: noop,
        onColumnDragOver: noop,
        onColumnDrop: noop,
        onRowDragStart: noop,
        onRowDragEnd: noop,
        onRowDragOver: noop,
        onRowDrop: noop,
      },
      { baseElement: host },
    )

    const wrap = await waitFor(() => {
      const element = host.querySelector<HTMLElement>('.data-table-wrap')
      if (!element) throw new Error('table missing')
      return element
    })
    const headers = [...wrap.querySelectorAll<HTMLElement>('thead th')]
    expect(headers).toHaveLength(8)
    for (const header of headers) {
      expect(header.getBoundingClientRect().width).toBeGreaterThanOrEqual(120)
    }
    expect(wrap.scrollWidth).toBeGreaterThan(wrap.clientWidth)
    expect(getComputedStyle(wrap).overflowX).toBe('auto')
    host.remove()
  })
})
