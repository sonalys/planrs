import { render, waitFor } from '@testing-library/svelte'
import { page } from 'vitest/browser'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import TableBlockHarness from '@/test/TableBlockHarness.svelte'
import ViewTableBlockHarness from '@/test/ViewTableBlockHarness.svelte'
import { newColumnId, newRowId } from '@/lib/models/ids'
import { requestColumnWidthReset } from '@/lib/table/columnResize.svelte'
import type { TableSectionConfig } from '@/lib/models/types'

function wideConfig(columns: number): TableSectionConfig {
  return {
    columns: Array.from({ length: columns }, (_, index) => ({
      id: newColumnId(),
      name: `Column ${index + 1}`,
      type: 'string',
    })),
    rows: [{ id: newRowId(), cells: {} }],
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
  return [
    ...host.querySelectorAll<HTMLElement>('thead th[data-column-id]'),
  ].map((header) => header.getBoundingClientRect().width)
}

function resizer(host: HTMLElement, name: string): HTMLElement {
  const handle = host.querySelector<HTMLElement>(
    `[data-column-resizer="${name}"]`,
  )
  if (!handle) throw new Error(`no resize control for ${name}`)
  return handle
}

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
      expect(Math.abs((after[index] ?? 0) - (before[index] ?? 0))).toBeLessThan(
        3,
      )
    }
  })
  it('narrows a column below its content, down to the limit', async () => {
    renderTable(host, wideConfig(4), 'table-a')
    await waitFor(() => expect(headerWidths(host)).toHaveLength(4))

    dragEdge(resizer(host, 'Column 1'), -2000)

    await waitFor(() => expect(headerWidths(host)[0]).toBeLessThan(86))
    expect(headerWidths(host)[0]).toBeGreaterThanOrEqual(79)
  })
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
      expect(
        Math.abs((again[index] ?? 0) - (resized[index] ?? 0)),
      ).toBeLessThan(3)
    }
  })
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
    expect(
      Math.abs((headerWidths(host)[0] ?? 0) - (natural[0] ?? 0)),
    ).toBeLessThan(3)
  })
  it('lets a column size itself again after a double click on its edge', async () => {
    renderTable(host, wideConfig(3), 'table-a')
    await waitFor(() => expect(headerWidths(host)).toHaveLength(3))
    dragEdge(resizer(host, 'Column 1'), -200)
    await waitFor(() => expect(headerWidths(host)[0]).toBeLessThan(110))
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
    await waitFor(() => expect(headerWidths(host)[0]).toBeGreaterThan(200))
    const stored = JSON.parse(
      localStorage.getItem('planrs:offline:tableColumnWidths:table-a') ?? '{}',
    ) as Record<string, number>
    expect(Object.keys(stored)).toHaveLength(2)
  })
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

    await view.rerender({
      config: { ...config, columns: config.columns.slice(0, 2) },
    })

    await waitFor(() => expect(wrap).not.toHaveClass('resizing'))
  })
  it('resizes from the keyboard with Alt, Shift, and an arrow', async () => {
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
    expect(press('ArrowRight', false)).toBe(true)
    expect(localStorage.length).toBe(1)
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
      expect(header.getBoundingClientRect().width).toBeGreaterThanOrEqual(72)
    }
    expect(wrap.scrollWidth).toBeGreaterThan(wrap.clientWidth)
    expect(getComputedStyle(wrap).overflowX).toBe('auto')
    host.remove()
  })
  it('spans the page column and hangs the vertical drag pin in the left margin without a ghost column', async () => {
    const margin = 40
    const host = document.createElement('div')
    host.style.width = `${600 + margin}px`
    host.style.paddingLeft = `${margin}px`
    document.body.append(host)
    const noop = () => {}
    render(
      TableBlockHarness,
      {
        config: wideConfig(2),
        pageCanWrite: true,
        dragEnabled: true,
        withRowHandle: true,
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
    expect(host.querySelectorAll('thead th')).toHaveLength(2)
    expect(host.querySelector('.table-tools-head')).toBeNull()
    expect(host.querySelector('.table-tools-cell')).toBeNull()
    const grip = host.querySelector<HTMLElement>('.table-row-drag')
    if (!grip) throw new Error('row drag pin missing')

    const column = host.getBoundingClientRect()
    const columnLeft = column.left + margin
    const box = table.getBoundingClientRect()
    expect(box.left).toBeCloseTo(columnLeft, 0)
    expect(box.right).toBeCloseTo(column.right, 0)
    const handle = grip.getBoundingClientRect()
    if (matchMedia('(hover: none), (pointer: coarse)').matches) {
      expect(handle.width).toBe(0)
    } else {
      expect(handle.width).toBeGreaterThan(0)
      expect(handle.right).toBeLessThanOrEqual(box.left + 1)
      expect(handle.left).toBeGreaterThanOrEqual(column.left - 1)
    }

    const footer = host.querySelector<HTMLElement>('.table-footer-actions')
    expect(footer?.getBoundingClientRect().width).toBeCloseTo(box.width, 0)
    const wrap = host.querySelector<HTMLElement>('.data-table-wrap')
    expect(wrap && wrap.scrollWidth <= wrap.clientWidth).toBe(true)
    host.remove()
  })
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
        withRowHandle: true,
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
    const footer = host.querySelector<HTMLElement>('.table-footer-actions')
    const wrap = host.querySelector<HTMLElement>('.data-table-wrap')
    const addRow = host.querySelector<HTMLElement>('.table-add-row')
    if (!shell || !wrap || !addRow || !footer) {
      throw new Error('table elements missing')
    }

    await waitFor(() => {
      expect(wrap.classList.contains('is-scrollable')).toBe(true)
      expect(shell.classList.contains('can-scroll-right')).toBe(true)
    })
    expect(shell.classList.contains('can-scroll-left')).toBe(false)
    expect(wrap.getAttribute('role')).toBe('region')
    expect(wrap.getAttribute('tabindex')).toBe('0')
    expect(wrap.getBoundingClientRect().right).toBeCloseTo(
      footer.getBoundingClientRect().right,
      0,
    )
    wrap.scrollLeft = 80
    wrap.dispatchEvent(new Event('scroll'))
    await waitFor(() => {
      expect(shell.classList.contains('can-scroll-left')).toBe(true)
    })

    host.remove()
  })
  it('renders no ghost column on horizontal scroll and tucks the left drag pin inside the scrollable edge', async () => {
    await page.viewport(800, 600)
    const host = document.createElement('div')
    host.style.width = '480px'
    host.style.margin = '24px'
    document.body.append(host)
    const noop = () => {}
    const base = wideConfig(7)
    const config: TableSectionConfig = {
      columns: base.columns,
      rows: Array.from({ length: 36 }, () => ({ id: newRowId(), cells: {} })),
    }

    render(
      TableBlockHarness,
      {
        config,
        pageCanWrite: true,
        dragEnabled: true,
        withRowHandle: true,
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

    const wrap = host.querySelector<HTMLElement>('.data-table-wrap')
    const grip = host.querySelector<HTMLElement>('.table-row-drag')
    if (!wrap || !grip) throw new Error('table elements missing')

    await waitFor(() => {
      expect(wrap.classList.contains('is-scrollable')).toBe(true)
    })
    expect(host.querySelectorAll('thead th')).toHaveLength(7)
    expect(host.querySelector('.table-tools-head')).toBeNull()
    expect(host.querySelector('.table-tools-cell')).toBeNull()
    grip.style.display = 'grid'
    grip.style.opacity = '1'
    const wrapRect = wrap.getBoundingClientRect()
    const gripRect = grip.getBoundingClientRect()
    expect(gripRect.width).toBeGreaterThan(0)
    expect(gripRect.left).toBeGreaterThanOrEqual(wrapRect.left)

    host.remove()
  })
  it('scrolls unbreakable cell content horizontally without overflowing neighboring cells', async () => {
    const host = document.createElement('div')
    host.style.width = '500px'
    document.body.append(host)
    renderTable(host, wideConfig(3), 'table-cell-overflow')
    await waitFor(() => expect(headerWidths(host)).toHaveLength(3))
    dragEdge(resizer(host, 'Column 1'), -2000)
    dragEdge(resizer(host, 'Column 2'), -2000)
    await waitFor(() => {
      expect(headerWidths(host)[0]).toBeLessThan(90)
      expect(headerWidths(host)[1]).toBeLessThan(90)
    })

    const td = host.querySelector<HTMLElement>('tbody tr td:first-child')
    if (!td) throw new Error('first cell td missing')
    const cell = document.createElement('div')
    cell.className = 'table-cell'
    const display = document.createElement('span')
    display.className = 'property-display'
    const badge = document.createElement('span')
    badge.className = 'property-enum-badge'
    badge.textContent = 'very-long-unbreakable-enum-option-label'
    display.append(badge)
    cell.append(display)
    td.replaceChildren(cell)

    expect(getComputedStyle(cell).overflowX).toBe('auto')
    expect(cell.scrollWidth).toBeGreaterThan(cell.clientWidth)
    expect(cell.getBoundingClientRect().right).toBeLessThanOrEqual(
      td.getBoundingClientRect().right + 1,
    )
    expect(cell.scrollHeight).toBeLessThanOrEqual(cell.clientHeight + 1)
    cell.scrollLeft = 40
    expect(cell.scrollLeft).toBeGreaterThan(0)

    const td2 = host.querySelector<HTMLElement>('tbody tr td:nth-child(2)')
    if (!td2) throw new Error('second cell td missing')
    const wrapCell = document.createElement('div')
    wrapCell.className = 'table-cell'
    const wrapDisplay = document.createElement('span')
    wrapDisplay.className = 'property-display'
    const text = document.createElement('span')
    text.textContent = 'supercalifragilisticexpialidocious'
    wrapDisplay.append(text)
    wrapCell.append(wrapDisplay)
    td2.replaceChildren(wrapCell)
    expect(wrapCell.scrollWidth).toBeLessThanOrEqual(wrapCell.clientWidth + 1)
    expect(text.getBoundingClientRect().height).toBeGreaterThan(
      Number.parseFloat(getComputedStyle(text).lineHeight) * 2,
    )

    text.textContent = 'line 1\nline 2'
    expect(getComputedStyle(text).whiteSpace).toBe('pre-wrap')
    expect(text.getBoundingClientRect().height).toBeGreaterThan(
      Number.parseFloat(getComputedStyle(text).lineHeight) * 1.5,
    )

    host.remove()
  })
  it('defers rendering only for rows past row 30 while keeping focus, editing, keyboard reachability, and fallback intact', async () => {
    const host = document.createElement('div')
    host.style.boxSizing = 'border-box'
    host.style.width = '360px'
    host.style.paddingLeft = '40px'
    document.body.append(host)
    const noop = () => {}
    const rows = Array.from({ length: 40 }, () => ({
      id: newRowId(),
      cells: {},
    }))
    const config: TableSectionConfig = {
      columns: [
        { id: newColumnId(), name: 'Name', type: 'string' },
        { id: newColumnId(), name: 'Status', type: 'string' },
      ],
      rows,
    }

    render(
      TableBlockHarness,
      {
        config,
        pageCanWrite: true,
        dragEnabled: true,
        withRowHandle: true,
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

    const bodyRows = [
      ...host.querySelectorAll<HTMLTableRowElement>('tbody > tr'),
    ]
    expect(bodyRows).toHaveLength(40)
    for (let index = 0; index < 30; index += 1) {
      expect(
        getComputedStyle(bodyRows[index] as HTMLTableRowElement)
          .contentVisibility,
      ).toBe('visible')
    }
    const row31 = bodyRows[30] as HTMLTableRowElement
    const row35 = bodyRows[34] as HTMLTableRowElement
    expect(getComputedStyle(row31).contentVisibility).toBe('auto')
    expect(getComputedStyle(row31).containIntrinsicBlockSize).toBe('auto 34px')
    expect(getComputedStyle(row35).contentVisibility).toBe('auto')
    const attachCell = (row: HTMLTableRowElement) => {
      const td = row.querySelector<HTMLElement>('td:nth-child(2)')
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
    cell31.blur()
    expect(getComputedStyle(row31).contentVisibility).toBe('auto')
    cell35.classList.add('is-editing')
    expect(getComputedStyle(row35).contentVisibility).toBe('visible')
    cell35.classList.remove('is-editing')
    expect(getComputedStyle(row35).contentVisibility).toBe('auto')
    const wrapEl = host.querySelector<HTMLElement>('.data-table-wrap')
    if (!wrapEl) throw new Error('missing table wrap')
    wrapEl.style.width = 'calc(100% + 18px)'
    wrapEl.style.marginLeft = '-18px'
    wrapEl.style.paddingLeft = '18px'
    const grip35 = row35.querySelector<HTMLElement>('.table-row-drag')
    if (!grip35) throw new Error('missing row 35 drag pin')
    grip35.style.display = 'grid'
    grip35.style.opacity = '1'
    row35.scrollIntoView({ block: 'center' })
    const gripRect = grip35.getBoundingClientRect()
    expect(gripRect.width).toBeGreaterThan(0)
    expect(
      document.elementFromPoint(
        gripRect.left + gripRect.width / 2,
        gripRect.top + gripRect.height / 2,
      ),
    ).toBe(grip35)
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
  it('left-aligns the table by default on wide and full pages, supports center/right alignment, and restores full-width scrolling when widened', async () => {
    await page.viewport(1480, 900)
    localStorage.clear()
    const outer = document.createElement('div')
    outer.style.width = '1440px'
    outer.style.margin = '0'
    outer.style.padding = '0'
    const shellEl = document.createElement('div')
    shellEl.className = 'page-shell'
    const article = document.createElement('article')
    article.className = 'page'
    article.dataset.width = 'thin'
    const section = document.createElement('section')
    section.className = 'block table-block page-block'
    const content = document.createElement('div')
    content.className = 'page-block-content'
    const startCaret = document.createElement('span')
    startCaret.className = 'block-start-caret'
    const endCaret = document.createElement('span')
    endCaret.className = 'block-end-caret'
    section.append(content, startCaret, endCaret)
    article.append(section)
    shellEl.append(article)
    outer.append(shellEl)
    document.body.append(outer)

    try {
      const noop = () => {}
      render(
        TableBlockHarness,
        {
          config: wideConfig(3),
          tableId: 'table-wide-align',
          pageCanWrite: true,
          dragEnabled: true,
          withRowHandle: true,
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
        { baseElement: content },
      )

      await waitFor(() => expect(headerWidths(content)).toHaveLength(3))
      dragEdge(resizer(content, 'Column 1'), -40)
      await waitFor(() => expect(localStorage.length).toBe(1))

      const frame = content.querySelector<HTMLElement>('.table-block-frame')
      const wrap = content.querySelector<HTMLElement>('.data-table-wrap')
      const table = content.querySelector<HTMLElement>('.data-table')
      const footer = content.querySelector<HTMLElement>('.table-footer-actions')
      if (!frame || !wrap || !table || !footer) {
        throw new Error('table elements missing')
      }

      const expectedWidth = table.getBoundingClientRect().width
      expect(expectedWidth).toBeGreaterThan(580)
      expect(expectedWidth).toBeLessThan(650)

      for (const pageWidth of ['wide', 'full'] as const) {
        article.dataset.width = pageWidth
        await waitFor(() => {
          const articleRect = article.getBoundingClientRect()
          const articleInnerWidth = articleRect.width - 96
          const sectionRect = section.getBoundingClientRect()
          const frameRect = frame.getBoundingClientRect()
          const tableRect = table.getBoundingClientRect()
          const footerRect = footer.getBoundingClientRect()
          const startCaretRect = startCaret.getBoundingClientRect()
          const endCaretRect = endCaret.getBoundingClientRect()
          expect(articleInnerWidth).toBeGreaterThan(expectedWidth + 300)
          expect(sectionRect.width).toBeCloseTo(expectedWidth, 0)
          expect(frameRect.width).toBeCloseTo(expectedWidth, 0)
          expect(tableRect.width).toBeCloseTo(expectedWidth, 0)
          expect(footerRect.width).toBeCloseTo(expectedWidth, 0)
          expect(footerRect.left).toBeCloseTo(tableRect.left, 0)
          expect(footerRect.right).toBeCloseTo(tableRect.right, 0)
          expect(startCaretRect.right).toBeCloseTo(tableRect.left - 3, 0)
          expect(endCaretRect.left).toBeCloseTo(tableRect.right + 3, 0)
          expect(
            Math.abs(frameRect.left - (articleRect.left + 48)),
          ).toBeLessThanOrEqual(1)
        })
        expect(wrap.classList.contains('is-scrollable')).toBe(false)
        expect(wrap.scrollWidth).toBeLessThanOrEqual(wrap.clientWidth)
      }

      const gearBtn = content.querySelector<HTMLButtonElement>(
        'button[aria-label="Layout settings"]',
      )
      if (!gearBtn) throw new Error('layout gear button missing')
      gearBtn.click()
      await waitFor(() => {
        if (!document.querySelector('button[aria-label="Align center"]')) {
          throw new Error('layout menu did not open')
        }
      })
      document
        .querySelector<HTMLButtonElement>('button[aria-label="Align center"]')
        ?.click()
      await waitFor(() => {
        const articleRect = article.getBoundingClientRect()
        const frameRect = frame.getBoundingClientRect()
        const articleCenter = articleRect.left + articleRect.width / 2
        const frameCenter = frameRect.left + frameRect.width / 2
        expect(Math.abs(frameCenter - articleCenter)).toBeLessThanOrEqual(1)
      })
      document
        .querySelector<HTMLButtonElement>('button[aria-label="Align right"]')
        ?.click()
      await waitFor(() => {
        const articleRect = article.getBoundingClientRect()
        const frameRect = frame.getBoundingClientRect()
        expect(
          Math.abs(frameRect.right - (articleRect.right - 48)),
        ).toBeLessThanOrEqual(1)
      })
      document
        .querySelector<HTMLButtonElement>('button[aria-label="Align left"]')
        ?.click()
      await waitFor(() => {
        expect(frame.dataset.align).toBe('left')
      })
      document
        .querySelector<HTMLButtonElement>('button[aria-label="Full width"]')
        ?.click()
      await waitFor(() => {
        const articleRect = article.getBoundingClientRect()
        const frameRect = frame.getBoundingClientRect()
        expect(frame.hasAttribute('data-full-width')).toBe(true)
        expect(frameRect.width).toBeCloseTo(articleRect.width - 96, 0)
      })
      document
        .querySelector<HTMLButtonElement>('button[aria-label="Align left"]')
        ?.click()
      await waitFor(() => {
        expect(frame.hasAttribute('data-full-width')).toBe(false)
      })
      gearBtn.click()

      article.dataset.width = 'wide'
      dragEdge(resizer(content, 'Column 2'), 600)
      await waitFor(() => {
        expect(wrap.classList.contains('is-scrollable')).toBe(true)
      })
      const wideArticleRect = article.getBoundingClientRect()
      const wideInnerLeft = wideArticleRect.left + 48
      const wideInnerRight = wideArticleRect.right - 48
      expect(frame.getBoundingClientRect().width).toBeCloseTo(
        wideInnerRight - wideInnerLeft,
        0,
      )
      expect(footer.getBoundingClientRect().left).toBeCloseTo(wideInnerLeft, 0)
      expect(footer.getBoundingClientRect().right).toBeCloseTo(
        wideInnerRight,
        0,
      )

      dragEdge(resizer(content, 'Column 2'), -600)
      await waitFor(() => {
        expect(wrap.classList.contains('is-scrollable')).toBe(false)
        const tableRect = table.getBoundingClientRect()
        const footerRect = footer.getBoundingClientRect()
        const startCaretRect = startCaret.getBoundingClientRect()
        expect(footerRect.width).toBeCloseTo(tableRect.width, 0)
        expect(footerRect.left).toBeCloseTo(tableRect.left, 0)
        expect(footerRect.right).toBeCloseTo(tableRect.right, 0)
        expect(startCaretRect.right).toBeCloseTo(tableRect.left - 3, 0)
        const articleRect = article.getBoundingClientRect()
        expect(
          Math.abs(tableRect.left - (articleRect.left + 48)),
        ).toBeLessThanOrEqual(1)
      })
    } finally {
      outer.remove()
      localStorage.clear()
    }
  })
  it('left-aligns a linked ViewTableBlock and its block carets on a wide page when its columns are narrower than the page column', async () => {
    await page.viewport(1480, 900)
    localStorage.clear()
    const config = wideConfig(2)
    const tableId = 'linked-table-wide-align'
    localStorage.setItem(
      `planrs:offline:tableColumnWidths:${tableId}`,
      JSON.stringify({
        [config.columns[0]!.id]: 200,
        [config.columns[1]!.id]: 240,
      }),
    )

    const outer = document.createElement('div')
    outer.style.width = '1440px'
    const shellEl = document.createElement('div')
    shellEl.className = 'page-shell'
    const article = document.createElement('article')
    article.className = 'page'
    article.dataset.width = 'wide'
    const section = document.createElement('section')
    section.className = 'block page-block view-block table-block'
    const content = document.createElement('div')
    content.className = 'page-block-content'
    const startCaret = document.createElement('span')
    startCaret.className = 'block-start-caret'
    section.append(content, startCaret)
    article.append(section)
    shellEl.append(article)
    outer.append(shellEl)
    document.body.append(outer)

    try {
      render(
        ViewTableBlockHarness,
        {
          config,
          status: 'ready',
          error: '',
          tableId,
        },
        { baseElement: content },
      )

      await waitFor(() => {
        const frame = content.querySelector<HTMLElement>('.table-block-frame')
        const table = content.querySelector<HTMLElement>('.data-table')
        if (!frame || !table) throw new Error('view table elements missing')
        const articleRect = article.getBoundingClientRect()
        const sectionRect = section.getBoundingClientRect()
        const frameRect = frame.getBoundingClientRect()
        const tableRect = table.getBoundingClientRect()
        const startCaretRect = startCaret.getBoundingClientRect()
        expect(frameRect.width).toBeCloseTo(442, 0)
        expect(tableRect.width).toBeCloseTo(442, 0)
        expect(tableRect.left).toBeCloseTo(frameRect.left, 0)
        expect(startCaretRect.right).toBeCloseTo(sectionRect.left - 3, 0)
        expect(
          Math.abs(sectionRect.left - (articleRect.left + 48)),
        ).toBeLessThanOrEqual(1)
      })
    } finally {
      outer.remove()
      localStorage.clear()
    }
  })
})
