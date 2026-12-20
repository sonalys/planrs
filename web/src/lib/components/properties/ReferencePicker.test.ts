import { fireEvent, render, screen } from '@testing-library/svelte'
import { tick } from 'svelte'
import { describe, expect, it, vi } from 'vitest'
import ReferencePicker from './ReferencePicker.svelte'

const anchor = { left: 20, right: 120, top: 20, bottom: 40 }

function setup(loading: boolean) {
  render(ReferencePicker, {
    props: {
      stage: 'section',
      target: { id: 'doc-1', title: 'Target page' },
      documents: [],
      rows: [
        {
          type: 'property',
          name: 'Title',
          value: 'First property',
          depth: 0,
          missing: false,
          section: null,
          property: 'title',
        },
      ],
      loading,
      anchor,
      onchooseDocument: vi.fn(),
      onback: vi.fn(),
      onselectRow: vi.fn(),
    },
  })
}

describe('ReferencePicker', () => {
  it('shows skeleton rows while target details are loading', async () => {
    setup(true)

    const status = await screen.findByRole('status', {
      name: 'Loading sections and properties',
    })
    expect(status).toBeInTheDocument()
    expect(status.querySelectorAll('.skeleton')).toHaveLength(9)
    expect(screen.queryByText('First property')).not.toBeInTheDocument()
  })

  it('replaces the skeletons with rows when the details arrive', () => {
    setup(false)

    expect(screen.queryByRole('status')).not.toBeInTheDocument()
    expect(document.querySelector('.skeleton')).not.toBeInTheDocument()
    expect(screen.getByText('First property')).toBeInTheDocument()
  })
  it('scrolls the active row into view when arrow navigation moves it', async () => {
    const scrolled: Element[] = []
    const originalDescriptor = Object.getOwnPropertyDescriptor(
      Element.prototype,
      'scrollIntoView',
    )
    Object.defineProperty(Element.prototype, 'scrollIntoView', {
      configurable: true,
      writable: true,
      value: vi.fn(function (this: Element) {
        scrolled.push(this)
      }),
    })
    try {
      const rows = ['First', 'Second', 'Third'].map((name) => ({
        type: 'property',
        name,
        value: `${name} value`,
        depth: 0,
        missing: false,
        section: null,
        property: name.toLowerCase(),
      }))
      const { rerender } = render(ReferencePicker, {
        props: {
          stage: 'section',
          target: { id: 'doc-1', title: 'Target page' },
          documents: [],
          rows,
          activeIndex: 0,
          anchor,
          onchooseDocument: vi.fn(),
          onback: vi.fn(),
          onselectRow: vi.fn(),
        },
      })
      await tick()
      await tick()
      scrolled.length = 0

      await rerender({ activeIndex: 2 })
      await tick()
      await tick()

      const active = screen.getByText('Third').closest('button')
      expect(scrolled.at(-1)).toBe(active)
    } finally {
      if (originalDescriptor) {
        Object.defineProperty(
          Element.prototype,
          'scrollIntoView',
          originalDescriptor,
        )
      } else {
        Reflect.deleteProperty(Element.prototype, 'scrollIntoView')
      }
    }
  })
  it('ignores stationary pointer hover until the pointer actually moves', async () => {
    const onactive = vi.fn()
    const rows = ['First', 'Second', 'Third'].map((name) => ({
      type: 'property' as const,
      name,
      value: `${name} value`,
      depth: 0,
      missing: false,
      section: null,
      property: name.toLowerCase(),
    }))
    render(ReferencePicker, {
      props: {
        stage: 'section',
        target: { id: 'doc-1', title: 'Target page' },
        documents: [],
        rows,
        activeIndex: 0,
        anchor,
        onchooseDocument: vi.fn(),
        onback: vi.fn(),
        onselectRow: vi.fn(),
        onactive,
      },
    })
    const third = screen.getByText('Third').closest('button')
    if (!third) throw new Error('Third row missing')
    await fireEvent.pointerMove(third, { clientX: 50, clientY: 90 })
    expect(onactive).not.toHaveBeenCalled()
    await fireEvent.pointerMove(third, { clientX: 51, clientY: 90 })
    expect(onactive).not.toHaveBeenCalled()
    await fireEvent.pointerMove(third, { clientX: 60, clientY: 95 })
    expect(onactive).toHaveBeenCalledWith(2)
  })

  it('renders a 2D table grid with sticky headers, crosshair highlights, current checkmarks, and preview bar', async () => {
    const onselectRow = vi.fn()
    const table = {
      id: 'tbl-1',
      name: 'Budget',
      columns: [
        { id: 'c1', name: 'Task' },
        { id: 'c2', name: 'Cost' },
      ],
      rows: [
        {
          id: 'r1',
          index: 1,
          cells: [
            { columnId: 'c1', key: 'r1:c1', value: 'Launch' },
            { columnId: 'c2', key: 'r1:c2', value: '420' },
          ],
        },
        {
          id: 'r2',
          index: 2,
          cells: [
            { columnId: 'c1', key: 'r2:c1', value: 'Follow-up' },
            { columnId: 'c2', key: 'r2:c2', value: '' },
          ],
        },
      ],
    }

    render(ReferencePicker, {
      props: {
        stage: 'table',
        target: { id: 'doc-1', title: 'Tracker' },
        documents: [],
        activeTable: table,
        activeCell: { row: 1, col: 0 },
        fallbackSection: 'r1:c2',
        anchor,
        onchooseDocument: vi.fn(),
        onback: vi.fn(),
        onselectRow,
        ontablequery: vi.fn(),
      },
    })

    expect(
      await screen.findByRole('grid', { name: 'Budget' }),
    ).toBeInTheDocument()
    const activeCell = screen.getByRole('button', {
      name: 'Task, row 2: Follow-up',
    })
    expect(activeCell).toHaveClass('active')
    expect(activeCell).toHaveAttribute('tabindex', '0')

    const currentCell = screen.getByRole('button', {
      name: 'Cost, row 1: 420',
    })
    expect(currentCell).toHaveClass('current')
    expect(currentCell).toHaveAttribute('aria-current', 'true')
    expect(currentCell).toHaveAttribute('tabindex', '-1')

    expect(
      document.querySelector('.reference-picker-cell-coords')?.textContent,
    ).toContain('Row 2 · Task')
    expect(
      document.querySelector('.reference-picker-cell-value')?.textContent,
    ).toContain('Follow-up')

    await fireEvent.click(currentCell)
    expect(onselectRow).toHaveBeenCalledWith({
      type: 'cell',
      name: 'Cost #1',
      value: '420',
      section: 'r1:c2',
      property: null,
      depth: 0,
    })
  })

  it('renders submenu search and type filter chips when multiple types are available', async () => {
    const onsectionquery = vi.fn()
    const onsectiontype = vi.fn()
    render(ReferencePicker, {
      props: {
        stage: 'section',
        target: { id: 'doc-1', title: 'Tracker' },
        documents: [],
        rows: [
          {
            type: 'table',
            name: 'Task, Cost',
            value: '2 rows',
            section: null,
            property: null,
            tableId: 'tbl-1',
            depth: 0,
          },
          {
            type: 'checklist',
            name: '',
            value: 'Buy milk',
            section: 'chk-1',
            property: null,
            depth: 0,
          },
        ],
        availableTypes: ['table', 'checklist', 'string'],
        anchor,
        onchooseDocument: vi.fn(),
        onback: vi.fn(),
        onselectRow: vi.fn(),
        onsectionquery,
        onsectiontype,
      },
    })

    const search = screen.getByLabelText('Filter sections and properties')
    await fireEvent.input(search, { target: { value: 'milk' } })
    expect(onsectionquery).toHaveBeenCalledWith('milk')

    await fireEvent.click(screen.getByRole('button', { name: 'table' }))
    expect(onsectiontype).toHaveBeenCalledWith('table')
  })

  it('renders grouped global search results with highlights, category pills, clear button, and focuses search on /', async () => {
    const onquery = vi.fn()
    const oncategory = vi.fn()
    const onselectItem = vi.fn()
    const doc = { id: 'doc-1', title: 'Grocery Tracker' }
    const item = {
      id: 'checklist:doc-1:chk-1',
      kind: 'checklist' as const,
      category: 'checklists' as const,
      doc,
      title: 'Buy oat milk',
      subtitle: 'Grocery Tracker',
      badge: 'checklist',
      score: 400,
      section: 'chk-1',
      property: null,
    }
    const { container } = render(ReferencePicker, {
      props: {
        stage: 'document',
        documents: [doc],
        query: 'milk',
        searchGroups: [
          { key: 'checklists', label: 'Checklists', items: [item] },
          {
            key: 'pages',
            label: 'Pages',
            items: [
              {
                id: 'page:doc-1',
                kind: 'page',
                category: 'pages',
                doc,
                title: 'Grocery Tracker',
                snippet: 'Buy oat milk',
                score: 180,
                section: null,
                property: null,
              },
            ],
          },
        ],
        availableCategories: [
          { id: 'all', label: 'All' },
          { id: 'pages', label: 'Pages' },
          { id: 'checklists', label: 'Checklists' },
        ],
        category: 'all',
        networkOnline: false,
        anchor,
        onquery,
        oncategory,
        onselectItem,
        onchooseDocument: vi.fn(),
        onback: vi.fn(),
        onselectRow: vi.fn(),
      },
    })

    const dialog = await screen.findByRole('dialog', {
      name: 'Insert reference',
    })
    const combobox = screen.getByRole('combobox', { name: 'Search documents' })
    expect(combobox).toHaveAttribute('aria-activedescendant')
    expect(combobox).toHaveAttribute('aria-keyshortcuts', '/')
    expect(combobox.getAttribute('placeholder')).toContain('/')
    expect(container.querySelectorAll('mark').length).toBeGreaterThan(0)
    expect(
      screen.getByText('Offline · Searching saved pages on this device'),
    ).toBeInTheDocument()

    dialog.focus()
    await fireEvent.keyDown(dialog, { key: '/' })
    expect(document.activeElement).toBe(combobox)
    await fireEvent.input(combobox, { target: { value: 'milk/' } })
    expect(onquery).not.toHaveBeenCalled()
    expect(combobox).toHaveValue('milk')
    await fireEvent.keyUp(dialog, { key: '/' })

    await fireEvent.click(screen.getByRole('button', { name: 'Checklists' }))
    expect(oncategory).toHaveBeenCalledWith('checklists')

    await fireEvent.click(screen.getByRole('button', { name: 'Clear search' }))
    expect(onquery).toHaveBeenCalledWith('')

    await fireEvent.click(
      screen.getByRole('option', { name: /Buy oat milk checklist/i }),
    )
    expect(onselectItem).toHaveBeenCalledWith(item)
  })

  it('supports embedded mode, whole-table pick, selectable column & row headers, disabled cells, and 0-row tables', async () => {
    const onselectColumn = vi.fn()
    const onselectRowHeader = vi.fn()
    const onselectWholeTable = vi.fn()
    const onselectRow = vi.fn()
    const table = {
      id: 'tbl-auto',
      name: 'Expenses',
      wholeTableSelectable: true,
      wholeTableLabel: 'Use whole table · Expenses',
      wholeTableType: '[]record',
      columns: [
        { id: 'c1', name: 'Item', type: 'string', selectable: true, disabled: true, disabledReason: 'Incompatible type' },
        { id: 'c2', name: 'Cost', type: 'float', selectable: true },
      ],
      rows: [
        {
          id: 'r1',
          index: 1,
          label: 'Flight',
          selectable: true,
          cells: [
            { columnId: 'c1', key: 'r1:c1', value: 'Flight', disabled: true, disabledReason: 'Incompatible type' },
            { columnId: 'c2', key: 'r1:c2', value: '420' },
          ],
        },
      ],
    }

    const { rerender } = render(ReferencePicker, {
      props: {
        stage: 'table',
        embedded: true,
        documents: [],
        activeTable: table,
        activeCell: { row: -1, col: 1 },
        onback: vi.fn(),
        onselectRow,
        onselectColumn,
        onselectRowHeader,
        onselectWholeTable,
      },
    })

    expect(screen.queryByRole('dialog')).toBeNull()
    const wholeBtn = screen.getByRole('button', {
      name: /Use whole table · Expenses/,
    })
    await fireEvent.click(wholeBtn)
    expect(onselectWholeTable).toHaveBeenCalledWith(table)

    const disabledCol = screen.getByRole('button', {
      name: /Select column Item/,
    })
    expect(disabledCol).toHaveAttribute('aria-disabled', 'true')
    await fireEvent.click(disabledCol)
    expect(onselectColumn).not.toHaveBeenCalled()

    const enabledCol = screen.getByRole('button', {
      name: /Select column Cost/,
    })
    expect(enabledCol).toHaveClass('active')
    await fireEvent.click(enabledCol)
    expect(onselectColumn).toHaveBeenCalledWith(table.columns[1], table)

    const rowBtn = screen.getByRole('button', { name: /Select row 1: Flight/ })
    await fireEvent.click(rowBtn)
    expect(onselectRowHeader).toHaveBeenCalledWith(table.rows[0], table)

    const disabledCell = screen.getByRole('button', {
      name: /Item, row 1: Flight/,
    })
    expect(disabledCell).toHaveAttribute('aria-disabled', 'true')
    await fireEvent.click(disabledCell)
    expect(onselectRow).not.toHaveBeenCalled()

    await rerender({
      activeTable: { ...table, rows: [] },
      activeCell: { row: -1, col: 1 },
    })
    expect(screen.getByText('No rows yet')).toBeInTheDocument()
    expect(
      screen.getByRole('button', { name: /Select column Cost/ }),
    ).toBeInTheDocument()
  })

  it('aligns sparse table rows by columnId, respects acceptOnTab and backLabel, and expands orphan nested rows', async () => {
    const sparseTable = {
      id: 'tbl-sparse',
      name: 'Sparse',
      columns: [
        { id: 'c1', name: 'Item' },
        { id: 'c2', name: 'Cost' },
      ],
      rows: [
        {
          id: 'r1',
          index: 1,
          cells: [{ columnId: 'c2', key: 'tbl-sparse:r1:c2', value: '420' }],
        },
      ],
    }

    const { container, rerender } = render(ReferencePicker, {
      props: {
        stage: 'table',
        embedded: true,
        acceptOnTab: false,
        backLabel: 'Back to writable values',
        documents: [],
        activeTable: sparseTable,
        activeCell: { row: 0, col: 1 },
        onback: vi.fn(),
        onselectRow: vi.fn(),
      },
    })

    const backBtn = screen.getByRole('button', { name: 'Back' })
    expect(backBtn).toHaveAttribute('title', 'Back to writable values')
    expect(container.querySelector('.reference-picker-footer')?.textContent).not.toContain(
      'Tab',
    )

    const missingCell = screen.getByRole('button', { name: /Item, row 1: Empty/ })
    expect(missingCell).toHaveAttribute('aria-disabled', 'true')
    const presentCell = screen.getByRole('button', { name: /Cost, row 1: 420/ })
    expect(presentCell).toHaveAttribute('tabindex', '0')
    expect(presentCell).not.toHaveAttribute('aria-disabled')

    await rerender({
      stage: 'section',
      activeTable: null,
      sectionQuery: 'stage',
      rows: [
        {
          key: 'prop:meta.stage',
          type: 'string',
          name: 'stage',
          fullName: 'Meta › stage',
          parentKey: 'prop:meta',
          value: 'beta',
          section: 'prop:meta.stage',
          property: null,
          depth: 1,
        },
      ],
    })
    const orphanOption = screen.getByRole('option', { name: /Meta › stage/ })
    const nameEl = orphanOption.querySelector<HTMLElement>('.reference-picker-name')
    expect(nameEl?.style.paddingLeft).toBe('0px')
  })
})
