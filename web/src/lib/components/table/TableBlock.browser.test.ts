import { render, waitFor } from '@testing-library/svelte'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import TableBlockHarness from '@/test/TableBlockHarness.svelte'
import { newColumnId, newDocumentId } from '@/lib/models/ids'
import { requestColumnWidthReset } from '@/lib/table/columnResize.svelte'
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

function renderTable(
  host: HTMLElement,
  config: TableSectionConfig,
  tableId: string,
  pageCanWrite = true,
) {
  const noop = () => {}
  return render(
    TableBlockHarness,
    {
      config,
      tableId,
      pageCanWrite,
      dragEnabled: pageCanWrite,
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
}

function headerWidths(host: HTMLElement): number[] {
  return [...host.querySelectorAll<HTMLElement>('thead th[data-column-id]')].map(
    (header) => header.getBoundingClientRect().width,
  )
}

function resizer(host: HTMLElement, name: string): HTMLElement {
  const handle = host.querySelector<HTMLElement>(
    `[data-column-resizer="${name}"]`,
  )
  if (!handle) throw new Error(`no resize control for ${name}`)
  return handle
}

/** Drag a column's edge the way a mouse does: press, move, release. */
function dragEdge(handle: HTMLElement, distance: number): void {
  const rect = handle.getBoundingClientRect()
  const x = rect.left + rect.width / 2
  const y = rect.top + rect.height / 2
  const init = { bubbles: true, pointerId: 7, button: 0, clientY: y }
  handle.dispatchEvent(new PointerEvent('pointerdown', { ...init, clientX: x }))
  handle.dispatchEvent(
    new PointerEvent('pointermove', { ...init, clientX: x + distance / 2 }),
  )
  handle.dispatchEvent(
    new PointerEvent('pointermove', { ...init, clientX: x + distance }),
  )
  handle.dispatchEvent(
    new PointerEvent('pointerup', { ...init, clientX: x + distance }),
  )
}

describe('TableBlock column widths', () => {
  let host: HTMLElement

  beforeEach(() => {
    localStorage.clear()
    host = document.createElement('div')
    host.style.width = '900px'
    document.body.append(host)
  })

  afterEach(() => {
    host.remove()
  })

  // FR-TABLE-041
  it('widens the dragged column and leaves the others as they were', async () => {
    renderTable(host, wideConfig(4), 'table-a')
    await waitFor(() => expect(headerWidths(host)).toHaveLength(4))
    const before = headerWidths(host)

    dragEdge(resizer(host, 'Column 2'), 80)

    await waitFor(() =>
      expect(headerWidths(host)[1]).toBeCloseTo((before[1] ?? 0) + 80, -1),
    )
    const after = headerWidths(host)
    for (const index of [0, 2, 3]) {
      expect(Math.abs((after[index] ?? 0) - (before[index] ?? 0))).toBeLessThan(3)
    }
  })

  // FR-TABLE-041
  it('narrows a column below its content, down to the limit', async () => {
    renderTable(host, wideConfig(4), 'table-a')
    await waitFor(() => expect(headerWidths(host)).toHaveLength(4))

    dragEdge(resizer(host, 'Column 1'), -2000)

    await waitFor(() => expect(headerWidths(host)[0]).toBeLessThan(86))
    expect(headerWidths(host)[0]).toBeGreaterThanOrEqual(79)
  })

  // FR-TABLE-042
  it('applies the remembered widths when the same table is shown again', async () => {
    const config = wideConfig(3)
    const first = renderTable(host, config, 'table-a')
    await waitFor(() => expect(headerWidths(host)).toHaveLength(3))
    dragEdge(resizer(host, 'Column 1'), 90)
    await waitFor(() => expect(localStorage.length).toBe(1))
    const resized = headerWidths(host)
    first.unmount()

    renderTable(host, config, 'table-a')
    await waitFor(() => expect(headerWidths(host)).toHaveLength(3))
    const again = headerWidths(host)
    for (const index of [0, 1, 2]) {
      expect(Math.abs((again[index] ?? 0) - (resized[index] ?? 0))).toBeLessThan(3)
    }
  })

  // FR-TABLE-042
  it('keeps the widths of one table apart from another', async () => {
    const config = wideConfig(3)
    const first = renderTable(host, config, 'table-a')
    await waitFor(() => expect(headerWidths(host)).toHaveLength(3))
    const natural = headerWidths(host)
    dragEdge(resizer(host, 'Column 1'), 90)
    await waitFor(() => expect(localStorage.length).toBe(1))
    first.unmount()

    renderTable(host, config, 'table-b')
    await waitFor(() => expect(headerWidths(host)).toHaveLength(3))
    expect(Math.abs((headerWidths(host)[0] ?? 0) - (natural[0] ?? 0))).toBeLessThan(
      3,
    )
  })

  // FR-TABLE-043
  it('lets a column size itself again after a double click on its edge', async () => {
    renderTable(host, wideConfig(3), 'table-a')
    await waitFor(() => expect(headerWidths(host)).toHaveLength(3))
    dragEdge(resizer(host, 'Column 1'), -200)
    await waitFor(() => expect(headerWidths(host)[0]).toBeLessThan(110))

    // A double click is two presses that go nowhere, then the double click.
    const handle = resizer(host, 'Column 1')
    for (let press = 0; press < 2; press += 1) {
      handle.dispatchEvent(
        new PointerEvent('pointerdown', { bubbles: true, pointerId: 7 }),
      )
      handle.dispatchEvent(
        new PointerEvent('pointerup', { bubbles: true, pointerId: 7 }),
      )
    }
    handle.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))

    // Without a width of its own the column takes the room the others leave.
    await waitFor(() => expect(headerWidths(host)[0]).toBeGreaterThan(200))
    const stored = JSON.parse(
      localStorage.getItem('planrs:offline:tableColumnWidths:table-a') ?? '{}',
    ) as Record<string, number>
    expect(Object.keys(stored)).toHaveLength(2)
  })

  // FR-TABLE-043, FR-TABLE-056
  it('forgets one width, then all of them, when a control in the block asks', async () => {
    renderTable(host, wideConfig(3), 'table-a')
    await waitFor(() => expect(headerWidths(host)).toHaveLength(3))
    dragEdge(resizer(host, 'Column 1'), 60)
    await waitFor(() => expect(localStorage.length).toBe(1))
    const headers = [...host.querySelectorAll<HTMLElement>('thead th')]
    const stored = () =>
      Object.keys(
        JSON.parse(
          localStorage.getItem('planrs:offline:tableColumnWidths:table-a') ??
            '{}',
        ) as Record<string, number>,
      )

    requestColumnWidthReset(
      headers[1] as HTMLElement,
      headers[1]?.dataset.columnId ?? '',
    )
    await waitFor(() => expect(stored()).toHaveLength(2))
    expect(stored()).not.toContain(headers[1]?.dataset.columnId)

    requestColumnWidthReset(headers[0] as HTMLElement, null)
    await waitFor(() => expect(localStorage.length).toBe(0))
    expect(host.querySelector('table')).not.toHaveClass('fixed-columns')
  })

  // FR-TABLE-048
  it('changes nothing when an edge is pressed without being dragged', async () => {
    renderTable(host, wideConfig(3), 'table-a')
    await waitFor(() => expect(headerWidths(host)).toHaveLength(3))
    const table = host.querySelector('table')
    const handle = resizer(host, 'Column 1')
    const rect = handle.getBoundingClientRect()
    const init = { bubbles: true, pointerId: 7, button: 0, clientY: rect.top }

    handle.dispatchEvent(
      new PointerEvent('pointerdown', { ...init, clientX: rect.left }),
    )
    handle.dispatchEvent(
      new PointerEvent('pointermove', { ...init, clientX: rect.left + 1 }),
    )
    handle.dispatchEvent(
      new PointerEvent('pointerup', { ...init, clientX: rect.left + 1 }),
    )
    await new Promise((resolve) => requestAnimationFrame(resolve))

    expect(localStorage.length).toBe(0)
    expect(table).not.toHaveClass('fixed-columns')
  })

  // FR-TABLE-045
  it('ends the drag when its column is removed under the pointer', async () => {
    const config = wideConfig(3)
    const view = renderTable(host, config, 'table-a')
    await waitFor(() => expect(headerWidths(host)).toHaveLength(3))
    const handle = resizer(host, 'Column 3')
    handle.dispatchEvent(
      new PointerEvent('pointerdown', { bubbles: true, pointerId: 7 }),
    )
    const wrap = host.querySelector('.data-table-wrap')
    await waitFor(() => expect(wrap).toHaveClass('resizing'))

    await view.rerender({ config: { ...config, columns: config.columns.slice(0, 2) } })

    await waitFor(() => expect(wrap).not.toHaveClass('resizing'))
  })

  // FR-TABLE-044
  it('resizes from the keyboard with Alt, Shift, and an arrow', async () => {
    // A table block lives inside the page editor: an editable root with the
    // block itself marked as not editable.
    const editor = document.createElement('div')
    editor.contentEditable = 'true'
    const block = document.createElement('div')
    block.contentEditable = 'false'
    editor.append(block)
    document.body.append(editor)
    block.append(host)
    renderTable(host, wideConfig(3), 'table-a')
    await waitFor(() => expect(headerWidths(host)).toHaveLength(3))
    const before = headerWidths(host)
    const header = host.querySelectorAll<HTMLElement>('thead th')[1]
    const press = (key: string, shiftKey: boolean) =>
      header?.dispatchEvent(
        new KeyboardEvent('keydown', {
          key,
          altKey: true,
          shiftKey,
          bubbles: true,
          cancelable: true,
        }),
      )

    expect(press('ArrowRight', true)).toBe(false)
    press('ArrowRight', true)
    await waitFor(() =>
      expect(headerWidths(host)[1]).toBeCloseTo((before[1] ?? 0) + 32, -1),
    )

    expect(host.querySelector('[role="status"]')?.textContent).toMatch(
      /^Column 2: \d+ pixels wide$/,
    )

    // Without Shift the keys keep their meaning: they move the column.
    expect(press('ArrowRight', false)).toBe(true)
    expect(localStorage.length).toBe(1)

    // FR-TABLE-043: Home forgets that column's width.
    expect(press('Home', true)).toBe(false)
    await waitFor(() =>
      expect(host.querySelector('[role="status"]')).toHaveTextContent(
        'Column 2: width reset',
      ),
    )
    const stored = JSON.parse(
      localStorage.getItem('planrs:offline:tableColumnWidths:table-a') ?? '{}',
    ) as Record<string, number>
    expect(Object.keys(stored)).toHaveLength(2)

    // In a text field the keys select by word and resize nothing.
    const field = document.createElement('input')
    header?.append(field)
    const typed = new KeyboardEvent('keydown', {
      key: 'ArrowRight',
      altKey: true,
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    })
    field.dispatchEvent(typed)
    expect(typed.defaultPrevented).toBe(false)
    editor.remove()
  })

  // FR-TABLE-045
  it('does not start a column drag while an edge is dragged', async () => {
    let drags = 0
    const noop = () => {}
    render(
      TableBlockHarness,
      {
        config: wideConfig(3),
        tableId: 'table-a',
        pageCanWrite: true,
        dragEnabled: true,
        columnDrag: null,
        columnDrop: null,
        rowDrag: null,
        rowDrop: null,
        onColumnDragStart: () => {
          drags += 1
        },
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
    await waitFor(() => expect(headerWidths(host)).toHaveLength(3))
    const header = host.querySelector<HTMLElement>('thead th')
    const handle = resizer(host, 'Column 1')
    const rect = handle.getBoundingClientRect()

    handle.dispatchEvent(
      new PointerEvent('pointerdown', {
        bubbles: true,
        pointerId: 7,
        button: 0,
        clientX: rect.left,
        clientY: rect.top,
      }),
    )
    const whileResizing = new DragEvent('dragstart', {
      bubbles: true,
      cancelable: true,
    })
    header?.dispatchEvent(whileResizing)
    expect(whileResizing.defaultPrevented).toBe(true)
    expect(drags).toBe(0)

    handle.dispatchEvent(
      new PointerEvent('pointerup', { bubbles: true, pointerId: 7 }),
    )
    header?.dispatchEvent(
      new DragEvent('dragstart', { bubbles: true, cancelable: true }),
    )
    expect(drags).toBe(1)
  })

  // FR-TABLE-041
  it('offers the resize edge to a reader as well', async () => {
    renderTable(host, wideConfig(2), 'table-a', false)
    await waitFor(() => expect(headerWidths(host)).toHaveLength(2))
    const before = headerWidths(host)

    dragEdge(resizer(host, 'Column 1'), 60)

    await waitFor(() =>
      expect(headerWidths(host)[0]).toBeCloseTo((before[0] ?? 0) + 60, -1),
    )
  })
})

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

  // FR-TABLE-085, FR-TABLE-086
  it('spans the page column and hangs the row grip in the margin past it', async () => {
    // A page column 600px wide with the page's own right margin beside it.
    const margin = 40
    const host = document.createElement('div')
    host.style.width = `${600 + margin}px`
    host.style.paddingRight = `${margin}px`
    document.body.append(host)
    const noop = () => {}
    render(
      TableBlockHarness,
      {
        config: wideConfig(2),
        pageCanWrite: true,
        dragEnabled: true,
        withTools: true,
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
        onAddRow: noop,
      },
      { baseElement: host },
    )

    const table = await waitFor(() => {
      const element = host.querySelector<HTMLElement>('.data-table')
      if (!element) throw new Error('table missing')
      return element
    })
    // The grip the page renders in the row tools cell.
    const tools = host.querySelector<HTMLElement>('td.table-tools-cell')
    if (!tools) throw new Error('row tools missing')
    const grip = document.createElement('button')
    grip.className = 'table-row-drag table-row-drag-outside'
    tools.append(grip)

    const column = host.getBoundingClientRect()
    const columnRight = column.right - margin
    const box = table.getBoundingClientRect()
    expect(box.left).toBeCloseTo(column.left, 0)
    expect(box.right).toBeCloseTo(columnRight, 0)

    // The checked-in suite runs as a touch device, which drags rows by
    // holding them and shows no grip; a desktop run (a throwaway config, see
    // docs/agents/frontend-browser-testing.md) measures the grip.
    const handle = grip.getBoundingClientRect()
    if (matchMedia('(hover: none), (pointer: coarse)').matches) {
      expect(handle.width).toBe(0)
    } else {
      expect(handle.width).toBeGreaterThan(0)
      expect(handle.left).toBeGreaterThanOrEqual(box.right - 1)
      expect(handle.right).toBeLessThanOrEqual(column.right + 1)
    }

    const addRow = host.querySelector<HTMLElement>('.table-add-row')
    expect(addRow?.getBoundingClientRect().width).toBeCloseTo(box.width, 0)

    // Columns that fit leave nothing to scroll sideways.
    const wrap = host.querySelector<HTMLElement>('.data-table-wrap')
    expect(wrap && wrap.scrollWidth <= wrap.clientWidth).toBe(true)
    host.remove()
  })

  // FR-TABLE-097
  it('aligns a wide overflowing table flush with Add row and shows scroll edge indicators', async () => {
    const host = document.createElement('div')
    host.style.width = '480px'
    host.style.margin = '24px'
    document.body.append(host)
    const noop = () => {}

    render(
      TableBlockHarness,
      {
        config: wideConfig(7),
        pageCanWrite: true,
        dragEnabled: false,
        withTools: true,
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
        onAddRow: noop,
      },
      { baseElement: host },
    )

    const shell = host.querySelector<HTMLElement>('.data-table-shell')
    const wrap = host.querySelector<HTMLElement>('.data-table-wrap')
    const addRow = host.querySelector<HTMLElement>('.table-add-row')
    if (!shell || !wrap || !addRow) throw new Error('table elements missing')

    await waitFor(() => {
      expect(wrap.classList.contains('is-scrollable')).toBe(true)
      expect(shell.classList.contains('can-scroll-right')).toBe(true)
    })
    expect(shell.classList.contains('can-scroll-left')).toBe(false)
    expect(wrap.getAttribute('role')).toBe('region')
    expect(wrap.getAttribute('tabindex')).toBe('0')

    // Flush right-edge alignment with `+ Add row` (no 26px overhang).
    expect(wrap.getBoundingClientRect().right).toBeCloseTo(
      addRow.getBoundingClientRect().right,
      0,
    )

    // Scrolling right reveals the left edge indicator too.
    wrap.scrollLeft = 80
    wrap.dispatchEvent(new Event('scroll'))
    await waitFor(() => {
      expect(shell.classList.contains('can-scroll-left')).toBe(true)
    })

    host.remove()
  })

  // FR-TABLE-099
  it('defers rendering only for rows past row 30 while keeping focus, editing, keyboard reachability, and fallback intact', async () => {
    const host = document.createElement('div')
    host.style.boxSizing = 'border-box'
    host.style.width = '360px'
    host.style.paddingRight = '40px'
    document.body.append(host)
    const noop = () => {}
    const rows = Array.from({ length: 40 }, () => ({ $ref: newDocumentId() }))
    const config: TableSectionConfig = {
      columns: [
        { id: newColumnId(), name: 'Name', type: 'string' },
        { id: newColumnId(), name: 'Status', type: 'string' },
      ],
      rows,
      cells: {},
    }

    render(
      TableBlockHarness,
      {
        config,
        pageCanWrite: true,
        dragEnabled: true,
        withTools: true,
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
        onAddRow: noop,
      },
      { baseElement: host },
    )

    const bodyRows = [...host.querySelectorAll<HTMLTableRowElement>('tbody > tr')]
    expect(bodyRows).toHaveLength(40)

    // First 30 rows stay completely untouched above the initial fold.
    for (let index = 0; index < 30; index += 1) {
      expect(
        getComputedStyle(bodyRows[index] as HTMLTableRowElement)
          .contentVisibility,
      ).toBe('visible')
    }

    // Rows past row 30 use content-visibility: auto paired with intrinsic block size.
    const row31 = bodyRows[30] as HTMLTableRowElement
    const row35 = bodyRows[34] as HTMLTableRowElement
    expect(getComputedStyle(row31).contentVisibility).toBe('auto')
    expect(getComputedStyle(row31).containIntrinsicBlockSize).toBe('auto 34px')
    expect(getComputedStyle(row35).contentVisibility).toBe('auto')

    // Sequential keyboard reachability across the row-30/31 boundary and into row 35.
    const attachCell = (row: HTMLTableRowElement) => {
      const td = row.querySelector<HTMLElement>('td:not(.table-tools-cell)')
      if (!td) throw new Error('missing table cell td')
      const cell = document.createElement('div')
      cell.className = 'table-cell'
      cell.tabIndex = 0
      cell.textContent = td.textContent
      td.replaceChildren(cell)
      return cell
    }
    const cell30 = attachCell(bodyRows[29] as HTMLTableRowElement)
    const cell31 = attachCell(row31)
    const cell35 = attachCell(row35)

    cell30.focus()
    expect(document.activeElement).toBe(cell30)
    cell31.focus()
    expect(document.activeElement).toBe(cell31)
    expect(getComputedStyle(row31).contentVisibility).toBe('visible')

    // Editing a cell in a far-below-the-fold row keeps it rendered immediately.
    cell31.blur()
    expect(getComputedStyle(row31).contentVisibility).toBe('auto')
    cell35.classList.add('is-editing')
    expect(getComputedStyle(row35).contentVisibility).toBe('visible')
    cell35.classList.remove('is-editing')
    expect(getComputedStyle(row35).contentVisibility).toBe('auto')

    // Verify a row-35 outside drag handle remains unclipped in Chromium when
    // scrolled into view on a desktop-style gutter (the browser test runner
    // emulates coarse touch, so give the wrapper explicit gutter room).
    const wrapEl = host.querySelector<HTMLElement>('.data-table-wrap')
    if (!wrapEl) throw new Error('missing table wrap')
    wrapEl.style.width = 'calc(100% + 27px)'
    wrapEl.style.paddingRight = '27px'
    const tools35 = row35.querySelector<HTMLElement>('td.table-tools-cell')
    if (!tools35) throw new Error('missing row 35 tools cell')
    const grip35 = document.createElement('button')
    grip35.className = 'table-row-drag table-row-drag-outside'
    grip35.style.display = 'grid'
    grip35.style.opacity = '1'
    tools35.append(grip35)
    row35.scrollIntoView({ block: 'center' })
    const gripRect = grip35.getBoundingClientRect()
    expect(gripRect.width).toBeGreaterThan(0)
    expect(
      document.elementFromPoint(
        gripRect.left + gripRect.width / 2,
        gripRect.top + gripRect.height / 2,
      ),
    ).toBe(grip35)

    // Verify the @supports not (content-visibility: auto) fallback rule exists.
    const fallbackRule = [...document.styleSheets]
      .flatMap((sheet) => [...sheet.cssRules])
      .filter(
        (rule): rule is CSSSupportsRule =>
          rule instanceof CSSSupportsRule &&
          rule.conditionText.includes('not') &&
          rule.conditionText.includes('content-visibility: auto'),
      )
      .flatMap((rule) => [...rule.cssRules])
      .find(
        (rule): rule is CSSStyleRule =>
          rule instanceof CSSStyleRule &&
          /nth-child\(n\s*\+\s*31\)/.test(rule.selectorText),
      )
    expect(fallbackRule?.style.contain).toBe('layout style')

    host.remove()
  })
})
