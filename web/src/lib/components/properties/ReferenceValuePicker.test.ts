import { render, screen, waitFor } from '@testing-library/svelte'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import ReferenceValuePicker from './ReferenceValuePicker.svelte'

function makeDocs(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    id: `doc-${index + 1}`,
    title: `Doc ${index + 1}`,
  }))
}

describe('ReferenceValuePicker', () => {
  it('lists all matching documents without truncating at 8 items', async () => {
    const user = userEvent.setup()
    render(ReferenceValuePicker, {
      value: null,
      documents: makeDocs(12),
      onchange: vi.fn(),
    })

    await user.click(screen.getByRole('button', { name: 'Reference' }))

    for (let index = 1; index <= 12; index += 1) {
      expect(
        await screen.findByRole('option', { name: `Doc ${index}` }),
      ).toBeInTheDocument()
    }
  })
  it('preserves the Stage 1 search query when returning from Stage 2 via Back or Escape', async () => {
    const user = userEvent.setup()
    render(ReferenceValuePicker, {
      value: null,
      documents: [
        { id: 'doc-1', title: 'Roadmap Q1' },
        { id: 'doc-2', title: 'Roadmap Q2' },
        { id: 'doc-3', title: 'Design notes' },
      ],
      loadReferenceTarget: vi.fn().mockResolvedValue({
        properties: [],
        sections: [],
      }),
      onchange: vi.fn(),
    })

    await user.click(screen.getByRole('button', { name: 'Reference' }))
    const search = await screen.findByLabelText('Search documents')
    await user.type(search, 'Roadmap')

    expect(
      screen.getByRole('option', { name: 'Roadmap Q1' }),
    ).toBeInTheDocument()
    expect(
      screen.getByRole('option', { name: 'Roadmap Q2' }),
    ).toBeInTheDocument()
    expect(screen.queryByRole('option', { name: 'Design notes' })).toBeNull()

    await user.click(screen.getByRole('option', { name: 'Roadmap Q2' }))
    const back = await screen.findByRole('button', { name: 'Back' })
    await user.click(back)

    const returnedSearch = await screen.findByLabelText('Search documents')
    expect(returnedSearch).toHaveValue('Roadmap')
    expect(screen.queryByRole('option', { name: 'Design notes' })).toBeNull()
    expect(screen.getByRole('option', { name: 'Roadmap Q2' })).toHaveClass(
      'active',
    )
    await user.click(screen.getByRole('option', { name: 'Roadmap Q1' }))
    await screen.findByRole('button', { name: 'Back' })
    await user.keyboard('{Escape}')

    await waitFor(() =>
      expect(screen.getByLabelText('Search documents')).toHaveValue('Roadmap'),
    )
    expect(screen.getByRole('option', { name: 'Roadmap Q1' })).toHaveClass(
      'active',
    )
  })
  it('omits the clear button when clearable is false', () => {
    const { unmount } = render(ReferenceValuePicker, {
      value: { $ref: 'doc-1' },
      documents: [{ id: 'doc-1', title: 'Roadmap' }],
      onchange: vi.fn(),
    })
    expect(
      screen.getByRole('button', { name: 'Clear reference' }),
    ).toBeInTheDocument()
    unmount()

    render(ReferenceValuePicker, {
      value: { $ref: 'doc-1' },
      documents: [{ id: 'doc-1', title: 'Roadmap' }],
      clearable: false,
      onchange: vi.fn(),
    })
    expect(screen.queryByRole('button', { name: 'Clear reference' })).toBeNull()
  })

  it('filters a page submenu by type, name, and value and picks a table cell from the 2D grid', async () => {
    const user = userEvent.setup()
    const onchange = vi.fn()
    const row1 = '0190a000-0000-7000-8000-000000000501'
    const row2 = '0190a000-0000-7000-8000-000000000502'
    const colTask = '0190a000-0000-7000-8000-000000000503'
    const colBudget = '0190a000-0000-7000-8000-000000000504'

    render(ReferenceValuePicker, {
      value: null,
      documents: [{ id: 'doc-1', title: 'Tracker' }],
      loadReferenceTarget: vi.fn().mockResolvedValue({
        properties: [
          {
            path: 'title',
            label: 'title',
            depth: 0,
            value: 'Tracker',
            type: 'string',
          },
          {
            path: 'Owner',
            label: 'Owner',
            depth: 0,
            value: 'Ada',
            type: 'string',
          },
        ],
        sections: [{ key: 'chk-1', label: 'Checklist', value: 'Buy milk' }],
        tables: [
          {
            id: 'tbl-1',
            name: 'Expenses',
            columns: [
              { id: colTask, name: 'Task' },
              { id: colBudget, name: 'Budget' },
            ],
            rows: [
              {
                id: row1,
                index: 1,
                cells: [
                  { columnId: colTask, key: `${row1}:${colTask}`, value: 'Launch' },
                  { columnId: colBudget, key: `${row1}:${colBudget}`, value: '420' },
                ],
              },
              {
                id: row2,
                index: 2,
                cells: [
                  { columnId: colTask, key: `${row2}:${colTask}`, value: 'Venue' },
                  { columnId: colBudget, key: `${row2}:${colBudget}`, value: '950' },
                ],
              },
            ],
          },
        ],
      }),
      onchange,
    })

    await user.click(screen.getByRole('button', { name: 'Reference' }))
    await user.click(await screen.findByRole('option', { name: 'Tracker' }))

    const filter = await screen.findByLabelText('Filter sections and properties')
    await user.type(filter, '950')
    expect(screen.queryByText('Buy milk')).toBeNull()
    expect(screen.getByText('Expenses')).toBeInTheDocument()

    await user.keyboard('{Escape}')
    expect(filter).toHaveValue('')
    expect(screen.getByText('Buy milk')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'table' }))
    expect(screen.queryByText('Buy milk')).toBeNull()
    await user.click(screen.getByText('Expenses'))

    expect(
      await screen.findByRole('grid', { name: 'Expenses' }),
    ).toBeInTheDocument()
    await user.keyboard('{ArrowRight}{ArrowDown}{Enter}')

    expect(onchange).toHaveBeenCalledWith({
      $ref: 'doc-1',
      section: `${row2}:${colBudget}`,
    })
  })

  it('opens an existing table cell reference directly to that cell and steps back via Escape', async () => {
    const user = userEvent.setup()
    const row1 = '0190a000-0000-7000-8000-000000000601'
    const row2 = '0190a000-0000-7000-8000-000000000602'
    const col1 = '0190a000-0000-7000-8000-000000000603'
    const col2 = '0190a000-0000-7000-8000-000000000604'

    render(ReferenceValuePicker, {
      value: { $ref: 'doc-1', section: `${row2}:${col2}` },
      documents: [{ id: 'doc-1', title: 'Tracker' }],
      loadReferenceTarget: vi.fn().mockResolvedValue({
        properties: [],
        sections: [],
        tables: [
          {
            id: 'tbl-1',
            name: 'Table',
            columns: [
              { id: col1, name: 'Item' },
              { id: col2, name: 'Amount' },
            ],
            rows: [
              {
                id: row1,
                index: 1,
                cells: [
                  { columnId: col1, key: `${row1}:${col1}`, value: 'Hotel' },
                  { columnId: col2, key: `${row1}:${col2}`, value: '300' },
                ],
              },
              {
                id: row2,
                index: 2,
                cells: [
                  { columnId: col1, key: `${row2}:${col1}`, value: 'Flight' },
                  { columnId: col2, key: `${row2}:${col2}`, value: '620' },
                ],
              },
            ],
          },
        ],
      }),
      onchange: vi.fn(),
    })

    await user.click(screen.getByRole('button', { name: 'Reference' }))
    await user.click(await screen.findByRole('option', { name: 'Tracker' }))

    const activeCell = await screen.findByRole('button', {
      name: 'Amount, row 2: 620',
    })
    expect(activeCell).toHaveClass('active')
    expect(activeCell).toHaveClass('current')

    await user.keyboard('{Escape}')
    expect(
      await screen.findByLabelText('Filter sections and properties'),
    ).toBeInTheDocument()
  })

  it('closes the picker when focus moves outside it', async () => {
    const user = userEvent.setup()
    const outside = document.createElement('button')
    outside.textContent = 'Outside'
    document.body.append(outside)
    try {
      render(ReferenceValuePicker, {
        value: null,
        documents: [{ id: 'doc-1', title: 'Roadmap' }],
        onchange: vi.fn(),
      })

      await user.click(screen.getByRole('button', { name: 'Reference' }))
      await screen.findByLabelText('Search documents')

      outside.focus()
      await waitFor(() => {
        expect(screen.queryByRole('dialog')).toBeNull()
      })
    } finally {
      outside.remove()
    }
  })

  it('selects highlighted matches on Tab, closes cleanly on unmatched Tab or Shift+Tab, and supports global fuzzy search and / focus', async () => {
    const user = userEvent.setup()
    const onchange = vi.fn()
    const doc = {
      id: 'doc-1',
      title: 'Grocery Tracker',
      properties: [
        {
          path: 'Budget',
          label: 'Budget',
          depth: 0,
          value: '450',
          type: 'integer',
        },
      ],
    }
    const provider = {
      isOnline: () => true,
      recentDocumentIds: () => ['doc-1'],
      folderNameByDocId: () => new Map<string, string>(),
      getCachedDetails: () =>
        new Map([
          [
            'doc-1',
            {
              properties: doc.properties,
              sections: [{ key: 'chk-1', label: 'Checklist', value: 'Buy oat milk' }],
              tables: [
                {
                  id: 'tbl-1',
                  name: 'Expenses',
                  columns: [{ id: 'c1', name: 'Item' }],
                  rows: [
                    {
                      id: 'r1',
                      index: 1,
                      cells: [{ columnId: 'c1', key: 'r1:c1', value: 'Beans' }],
                    },
                  ],
                },
              ],
            },
          ],
        ]),
      searchGlobalReferences: vi.fn().mockResolvedValue({
        remoteHits: [],
        detailsByDocId: new Map(),
      }),
    }

    render(ReferenceValuePicker, {
      value: null,
      documents: [doc],
      referenceSearchProvider: provider,
      onchange,
    })

    await user.click(screen.getByRole('button', { name: 'Reference' }))
    const search = await screen.findByRole('combobox', {
      name: 'Search documents',
    })
    await user.type(search, 'oat mlk')
    expect(
      await screen.findByRole('option', { name: /Buy oat milk/ }),
    ).toBeInTheDocument()
    await user.keyboard('{Tab}')
    expect(onchange).toHaveBeenCalledWith({ $ref: 'doc-1', section: 'chk-1' })
    expect(screen.queryByRole('dialog')).toBeNull()

    await user.click(screen.getByRole('button', { name: 'Reference' }))
    const search2 = await screen.findByRole('combobox', {
      name: 'Search documents',
    })
    await user.type(search2, 'Expenses')
    await user.keyboard('{Tab}')
    expect(
      await screen.findByRole('grid', { name: 'Expenses' }),
    ).toBeInTheDocument()
    const cellBtn = screen.getByRole('button', { name: 'Item, row 1: Beans' })
    cellBtn.focus()
    await user.keyboard('/')
    expect(screen.getByLabelText('Filter table cells')).toHaveFocus()

    await user.keyboard('{Shift>}{Tab}{/Shift}')
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull()
    })
  })
})
