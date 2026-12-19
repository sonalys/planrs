import { fireEvent, render, screen } from '@testing-library/svelte'
import { afterEach, describe, expect, it } from 'vitest'
import LocalTableViewHarness from '@/test/LocalTableViewHarness.svelte'
import { newColumnId, newRowId } from '@/lib/models/ids'
import type { TableSectionConfig } from '@/lib/models/types'
import { clearTableSortRegistry } from '@/lib/table/tableSort.svelte'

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
  afterEach(() => {
    localStorage.clear()
    clearTableSortRegistry()
  })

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

  it('cycles column sort asc -> desc -> unsorted, keeps row DOM identity, updates aria-sort & status, and persists per table', async () => {
    const nameCol = newColumnId()
    const scoreCol = newColumnId()
    const rA = newRowId()
    const rB = newRowId()
    const rC = newRowId()
    const table: TableSectionConfig = {
      columns: [
        { id: nameCol, name: 'Name', type: 'string' },
        { id: scoreCol, name: 'Score', type: 'integer' },
      ],
      rows: [
        {
          id: rA,
          cells: {
            [nameCol]: { type: 'string', value: 'Charlie' },
            [scoreCol]: { type: 'integer', value: 20 },
          },
        },
        {
          id: rB,
          cells: {
            [nameCol]: { type: 'string', value: 'Alpha' },
            [scoreCol]: { type: 'integer', value: 100 },
          },
        },
        {
          id: rC,
          cells: {
            [nameCol]: { type: 'string', value: 'Bravo' },
            [scoreCol]: { type: 'integer', value: 5 },
          },
        },
      ],
    }

    const rendered = render(LocalTableViewHarness, {
      config: table,
      sectionId: 'sort-table-1',
    })
    const initialRows = [...rendered.container.querySelectorAll('tbody tr')]
    const rowById = new Map(
      initialRows.map((tr) => [tr.getAttribute('data-table-row-ref'), tr]),
    )
    const nameTh = screen.getByRole('columnheader', { name: 'Name' })
    const scoreTh = screen.getByRole('columnheader', { name: 'Score' })
    expect(nameTh).toHaveAttribute('scope', 'col')
    expect(nameTh).not.toHaveAttribute('aria-sort')
    expect(scoreTh).not.toHaveAttribute('aria-sort')

    const nameSortBtn = rendered.container.querySelector<HTMLButtonElement>(
      `button[data-column-sort="${nameCol}"]`,
    )
    const scoreSortBtn = rendered.container.querySelector<HTMLButtonElement>(
      `button[data-column-sort="${scoreCol}"]`,
    )
    expect(nameSortBtn).toHaveAttribute('aria-description', 'Sortable')
    expect(nameSortBtn).not.toHaveAttribute('aria-sort')

    await fireEvent.click(nameSortBtn!)
    expect(nameTh).toHaveAttribute('aria-sort', 'ascending')
    expect(scoreTh).not.toHaveAttribute('aria-sort')
    const ascRows = [...rendered.container.querySelectorAll('tbody tr')]
    expect(ascRows.map((tr) => tr.getAttribute('data-table-row-ref'))).toEqual([
      rB,
      rC,
      rA,
    ])
    expect(ascRows[0]).toBe(rowById.get(rB))
    expect(ascRows[1]).toBe(rowById.get(rC))
    expect(ascRows[2]).toBe(rowById.get(rA))
    expect(
      rendered.container.querySelector('.table-sort-status')?.textContent,
    ).toBe('Sorted by Name, ascending, 3 rows')
    expect(
      JSON.parse(
        localStorage.getItem('planrs:offline:tableSort:sort-table-1') ?? 'null',
      ),
    ).toEqual({ columnId: nameCol, direction: 'asc' })

    await fireEvent.click(nameSortBtn!)
    expect(nameTh).toHaveAttribute('aria-sort', 'descending')
    expect(
      [...rendered.container.querySelectorAll('tbody tr')].map((tr) =>
        tr.getAttribute('data-table-row-ref'),
      ),
    ).toEqual([rA, rC, rB])
    expect(
      rendered.container.querySelector('.table-sort-status')?.textContent,
    ).toBe('Sorted by Name, descending, 3 rows')

    await fireEvent.click(scoreSortBtn!)
    expect(nameTh).not.toHaveAttribute('aria-sort')
    expect(scoreTh).toHaveAttribute('aria-sort', 'ascending')
    expect(
      [...rendered.container.querySelectorAll('tbody tr')].map((tr) =>
        tr.getAttribute('data-table-row-ref'),
      ),
    ).toEqual([rC, rA, rB])

    await fireEvent.click(scoreSortBtn!)
    await fireEvent.click(scoreSortBtn!)
    expect(scoreTh).not.toHaveAttribute('aria-sort')
    expect(
      [...rendered.container.querySelectorAll('tbody tr')].map((tr) =>
        tr.getAttribute('data-table-row-ref'),
      ),
    ).toEqual([rA, rB, rC])
    expect(localStorage.getItem('planrs:offline:tableSort:sort-table-1')).toBeNull()
    expect(
      rendered.container.querySelector('.table-sort-status')?.textContent,
    ).toBe('Cleared sort on Score')
  })

  it('restores persisted client sort on mount', () => {
    const col = newColumnId()
    const r1 = newRowId()
    const r2 = newRowId()
    localStorage.setItem(
      'planrs:offline:tableSort:persisted-table',
      JSON.stringify({ columnId: col, direction: 'desc' }),
    )
    const rendered = render(LocalTableViewHarness, {
      sectionId: 'persisted-table',
      config: {
        columns: [{ id: col, name: 'Title', type: 'string' }],
        rows: [
          { id: r1, cells: { [col]: { type: 'string', value: 'Alpha' } } },
          { id: r2, cells: { [col]: { type: 'string', value: 'Zeta' } } },
        ],
      },
    })
    expect(screen.getByRole('columnheader', { name: 'Title' })).toHaveAttribute(
      'aria-sort',
      'descending',
    )
    expect(
      [...rendered.container.querySelectorAll('tbody tr')].map((tr) =>
        tr.getAttribute('data-table-row-ref'),
      ),
    ).toEqual([r2, r1])
  })
})
