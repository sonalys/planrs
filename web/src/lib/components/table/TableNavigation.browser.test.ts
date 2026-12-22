import { render, waitFor } from '@testing-library/svelte'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { cdp, page, userEvent } from 'vitest/browser'
import type { DocumentSocket } from '@/lib/api/socket'
import { initWasm, WasmCrdtDocument } from '@/lib/api/wasm'
import { accessState } from '@/lib/app/core/access.svelte'
import { routingState } from '@/lib/app/core/routing.svelte'
import {
  pageDocumentState,
  refreshSnapshot,
} from '@/lib/app/page/pageDocument.svelte'
import { pageSectionsState } from '@/lib/app/page/pageSections.svelte'
import { tableCellsState } from '@/lib/app/page/tableCells.svelte'
import { tableColumnsState } from '@/lib/app/page/tableColumns.svelte'
import { tableDataState } from '@/lib/app/page/tableData.svelte'
import { tableRowsState } from '@/lib/app/page/tableRows.svelte'
import { saveColumnWidths } from '@/lib/table/columnWidths'
import { clearTableSortRegistry } from '@/lib/table/tableSort.svelte'
import { PAGE_TEMPLATE_SECTIONS } from '@/lib/models/documentShapes'
import {
  type ColumnId,
  newColumnId,
  newDocumentId,
  newRowId,
  newSectionId,
  type RowId,
} from '@/lib/models/ids'
import TableNavigationHarness from '@/test/TableNavigationHarness.svelte'

const PAGE_ID = newDocumentId()
const SECTION = newSectionId()

let crdt: WasmCrdtDocument | null = null

function openWideTable(
  columnCount: number,
  rowCount: number,
): {
  columns: ColumnId[]
  rows: RowId[]
} {
  crdt?.free()
  crdt = new WasmCrdtDocument()
  crdt.defineShape('page', JSON.stringify(PAGE_TEMPLATE_SECTIONS))
  crdt.insertPageBlock(0, JSON.stringify({ id: SECTION, type: 'table' }))
  const columns = Array.from({ length: columnCount }, () => newColumnId())
  const rows = Array.from({ length: rowCount }, () => newRowId())
  crdt.addBlocks(
    JSON.stringify([
      ...columns.map((id, index) => ({
        block: {
          id,
          type: 'column',
          name: `Column ${index + 1}`,
          columnType: 'string',
        },
        parent: SECTION,
      })),
      ...rows.map((id, rowIndex) => ({
        block: {
          id,
          type: 'row',
          ...Object.fromEntries(
            columns.map((columnId, colIndex) => [
              columnId,
              `R${rowIndex + 1}C${colIndex + 1}`,
            ]),
          ),
        },
        parent: SECTION,
      })),
    ]),
  )
  routingState.selectedId = PAGE_ID
  pageDocumentState.crdt = crdt
  pageDocumentState.socket = {
    sendUpdate: () => {},
  } as unknown as DocumentSocket
  refreshSnapshot()
  pageSectionsState.pageSections = pageDocumentState.snapshot.blocks ?? []
  tableDataState.activeTableSectionId = SECTION
  return { columns, rows }
}

describe('table arrow navigation scrolling', () => {
  beforeAll(() => initWasm())

  beforeEach(() => {
    localStorage.clear()
    clearTableSortRegistry()
    accessState.pageCanWrite = true
    tableCellsState.tableCellEdit = null
    tableColumnsState.tableColumnEditor = null
    tableColumnsState.tableColumnMenu = null
    tableRowsState.tableRowMenu = null
    localStorage.clear()
  })

  afterEach(() => {
    crdt?.free()
    crdt = null
    pageDocumentState.crdt = null
    pageDocumentState.socket = null
    routingState.selectedId = null
  })

  it('reveals full column header and cell widths past the scroll-edge fade when arrowing horizontally', async () => {
    const { columns } = openWideTable(8, 2)
    const { container } = render(TableNavigationHarness, {
      sectionId: SECTION,
      pageWidth: 460,
      mainHeight: 360,
    })

    const wrap = container.querySelector<HTMLElement>('.data-table-wrap')
    if (!wrap) throw new Error('table wrap missing')
    await waitFor(() =>
      expect(wrap.scrollWidth).toBeGreaterThan(wrap.clientWidth),
    )

    const firstHeader = container.querySelector<HTMLElement>(
      `[data-table-column="${columns[0]}"]`,
    )
    if (!firstHeader) throw new Error('first header missing')
    firstHeader.focus()
    expect(wrap.scrollLeft).toBe(0)

    for (let step = 1; step < columns.length; step += 1) {
      await userEvent.keyboard('{ArrowRight}')
      const active = document.activeElement as HTMLElement
      expect(active.dataset.tableColumn).toBe(columns[step])
      const wrapRect = wrap.getBoundingClientRect()
      const headerRect = active.getBoundingClientRect()
      expect(headerRect.left).toBeGreaterThanOrEqual(wrapRect.left)
      expect(headerRect.right).toBeLessThanOrEqual(
        step === columns.length - 1 ? wrapRect.right : wrapRect.right - 18,
      )
    }
    expect(wrap.scrollLeft).toBeGreaterThan(0)

    for (let step = columns.length - 2; step >= 0; step -= 1) {
      await userEvent.keyboard('{ArrowLeft}')
      const active = document.activeElement as HTMLElement
      expect(active.dataset.tableColumn).toBe(columns[step])
      const wrapRect = wrap.getBoundingClientRect()
      const headerRect = active.getBoundingClientRect()
      expect(headerRect.left).toBeGreaterThanOrEqual(
        step === 0 ? wrapRect.left : wrapRect.left + 18,
      )
      expect(headerRect.right).toBeLessThanOrEqual(wrapRect.right)
    }
    expect(wrap.scrollLeft).toBe(0)
  })

  it('reveals the full cell width even when a collapsed text selection sits inside the cell', async () => {
    const { columns } = openWideTable(8, 2)
    const { container } = render(TableNavigationHarness, {
      sectionId: SECTION,
      pageWidth: 460,
      mainHeight: 360,
    })

    const wrap = container.querySelector<HTMLElement>('.data-table-wrap')
    if (!wrap) throw new Error('table wrap missing')
    await waitFor(() =>
      expect(wrap.scrollWidth).toBeGreaterThan(wrap.clientWidth),
    )

    const cells = [
      ...container.querySelectorAll<HTMLElement>('tbody tr:first-child .table-cell'),
    ]
    const targetCell = cells[columns.length - 2]
    const prevCell = cells[columns.length - 3]
    if (!targetCell || !prevCell) throw new Error('cells missing')

    const textNode =
      targetCell.querySelector('span')?.firstChild ?? targetCell.firstChild
    if (!textNode) throw new Error('text node missing')
    const selection = window.getSelection()
    selection?.collapse(textNode, 0)

    wrap.scrollLeft = 0
    prevCell.focus({ preventScroll: true })
    await userEvent.keyboard('{ArrowRight}')
    expect(document.activeElement).toBe(targetCell)
    const wrapRect = wrap.getBoundingClientRect()
    const cellRect = targetCell.getBoundingClientRect()
    expect(cellRect.right).toBeLessThanOrEqual(wrapRect.right - 18)
    expect(cellRect.left).toBeGreaterThanOrEqual(wrapRect.left)
  })

  it('scrolls horizontally when reordering a column with Alt+ArrowRight and widening with Alt+Shift+ArrowRight', async () => {
    const { columns } = openWideTable(8, 2)
    const { container } = render(TableNavigationHarness, {
      sectionId: SECTION,
      pageWidth: 460,
      mainHeight: 360,
    })

    const wrap = container.querySelector<HTMLElement>('.data-table-wrap')
    if (!wrap) throw new Error('table wrap missing')
    await waitFor(() =>
      expect(wrap.scrollWidth).toBeGreaterThan(wrap.clientWidth),
    )

    const firstHeader = container.querySelector<HTMLElement>(
      `[data-table-column="${columns[0]}"]`,
    )
    if (!firstHeader) throw new Error('first header missing')
    firstHeader.focus()

    for (let step = 0; step < 5; step += 1) {
      await userEvent.keyboard('{Alt>}{ArrowRight}{/Alt}')
    }
    const moved = container.querySelector<HTMLElement>(
      `[data-table-column="${columns[0]}"]`,
    )
    if (!moved) throw new Error('moved header missing')
    expect(document.activeElement).toBe(moved)
    expect(wrap.scrollLeft).toBeGreaterThan(0)
    const wrapRect = wrap.getBoundingClientRect()
    const movedRect = moved.getBoundingClientRect()
    expect(movedRect.right).toBeLessThanOrEqual(wrapRect.right - 18)

    for (let step = 0; step < 6; step += 1) {
      await userEvent.keyboard('{Alt>}{Shift>}{ArrowRight}{/Shift}{/Alt}')
    }
    const widenedRect = moved.getBoundingClientRect()
    expect(widenedRect.right).toBeLessThanOrEqual(wrap.getBoundingClientRect().right)
  })

  it('scrolls vertically when arrowing down and up through rows in a column', async () => {
    openWideTable(3, 25)
    const { container } = render(TableNavigationHarness, {
      sectionId: SECTION,
      pageWidth: 520,
      mainHeight: 220,
    })

    const main = container.querySelector<HTMLElement>('.main')
    const firstCell = container.querySelector<HTMLElement>('.table-cell')
    if (!main || !firstCell) throw new Error('elements missing')

    await waitFor(() =>
      expect(main.scrollHeight).toBeGreaterThan(main.clientHeight),
    )
    firstCell.focus()
    expect(main.scrollTop).toBe(0)

    for (let step = 0; step < 15; step += 1) {
      await userEvent.keyboard('{ArrowDown}')
    }
    expect(main.scrollTop).toBeGreaterThan(0)
    const downActive = document.activeElement as HTMLElement
    expect(downActive.getBoundingClientRect().bottom).toBeLessThanOrEqual(
      main.getBoundingClientRect().bottom,
    )

    for (let step = 0; step < 15; step += 1) {
      await userEvent.keyboard('{ArrowUp}')
    }
    const upActive = document.activeElement as HTMLElement
    expect(upActive.getBoundingClientRect().top).toBeGreaterThanOrEqual(
      main.getBoundingClientRect().top,
    )
  })

  it('creates a new row after the current row on Ctrl+Enter from a cell or active cell editor and appends from a header', async () => {
    const { columns, rows } = openWideTable(2, 1)
    const { container } = render(TableNavigationHarness, {
      sectionId: SECTION,
      pageWidth: 520,
      mainHeight: 320,
    })

    const firstHeader = container.querySelector<HTMLElement>(
      `[data-table-column="${columns[0]}"]`,
    )
    if (!firstHeader) throw new Error('header missing')
    firstHeader.focus()

    await userEvent.keyboard('{Control>}{Enter}{/Control}')
    await waitFor(() =>
      expect(container.querySelectorAll('tbody tr[data-table-row-ref]')).toHaveLength(2),
    )
    const rowRefsAfterHeader = () =>
      [...container.querySelectorAll<HTMLElement>('tbody tr[data-table-row-ref]')].map(
        (tr) => tr.dataset.tableRowRef,
      )
    expect(rowRefsAfterHeader()[0]).toBe(rows[0])
    const appendedRowId = rowRefsAfterHeader()[1]
    const secondRowCells = [
      ...container.querySelectorAll<HTMLElement>(
        'tbody tr[data-table-row-ref]:nth-child(2) .table-cell',
      ),
    ]
    expect(document.activeElement).toBe(secondRowCells[0])

    const firstRowCell = container.querySelector<HTMLElement>(
      `tr[data-table-row-ref="${rows[0]}"] .table-cell`,
    )
    if (!firstRowCell) throw new Error('first row cell missing')
    firstRowCell.focus()

    await userEvent.keyboard('{Enter}')
    const textarea = await waitFor(() => {
      const el = container.querySelector<HTMLTextAreaElement>(
        '.table-cell-editor textarea',
      )
      if (!el) throw new Error('cell editor textarea missing')
      return el
    })
    expect(document.activeElement).toBe(textarea)
    await userEvent.type(textarea, 'Typed row')
    await userEvent.keyboard('{Control>}{Enter}{/Control}')

    await waitFor(() =>
      expect(container.querySelectorAll('tbody tr[data-table-row-ref]')).toHaveLength(3),
    )
    expect(container.querySelector('.table-cell-editor')).toBeNull()
    const refsAfterEditor = rowRefsAfterHeader()
    expect(refsAfterEditor[0]).toBe(rows[0])
    expect(refsAfterEditor[2]).toBe(appendedRowId)
    const insertedAfterFirstId = refsAfterEditor[1]
    expect(
      container.querySelector(
        `tr[data-table-row-ref="${rows[0]}"] .table-cell`,
      )?.textContent,
    ).toContain('Typed row')
    const insertedRowFirstCell = container.querySelector<HTMLElement>(
      `tr[data-table-row-ref="${insertedAfterFirstId}"] .table-cell`,
    )
    expect(document.activeElement).toBe(insertedRowFirstCell)

    await userEvent.keyboard('{Control>}{Enter}{/Control}')
    await waitFor(() =>
      expect(container.querySelectorAll('tbody tr[data-table-row-ref]')).toHaveLength(4),
    )
    const refsAfterCell = rowRefsAfterHeader()
    expect(refsAfterCell[0]).toBe(rows[0])
    expect(refsAfterCell[1]).toBe(insertedAfterFirstId)
    expect(refsAfterCell[3]).toBe(appendedRowId)
    expect(document.activeElement).toBe(
      container.querySelector(
        `tr[data-table-row-ref="${refsAfterCell[2]}"] .table-cell`,
      ),
    )
  })

  it('restores focus to the previous cell or header when undoing table row creation so navigation continues', async () => {
    const { columns, rows } = openWideTable(2, 2)
    const { container } = render(TableNavigationHarness, {
      sectionId: SECTION,
      pageWidth: 520,
      mainHeight: 320,
    })

    const targetCell = container.querySelector<HTMLElement>(
      `[data-table-row-ref="${rows[1]}"][data-table-column-id="${columns[1]}"]`,
    )
    const leftCell = container.querySelector<HTMLElement>(
      `[data-table-row-ref="${rows[1]}"][data-table-column-id="${columns[0]}"]`,
    )
    if (!targetCell || !leftCell) throw new Error('target cells missing')
    targetCell.focus()

    await userEvent.keyboard('{Control>}{Enter}{/Control}')
    await waitFor(() =>
      expect(container.querySelectorAll('tbody tr[data-table-row-ref]')).toHaveLength(3),
    )

    await userEvent.keyboard('{Control>}z{/Control}')
    await waitFor(() =>
      expect(container.querySelectorAll('tbody tr[data-table-row-ref]')).toHaveLength(2),
    )
    await waitFor(() => expect(document.activeElement).toBe(targetCell))

    await userEvent.keyboard('{ArrowLeft}')
    expect(document.activeElement).toBe(leftCell)

    await userEvent.keyboard('{Control>}{Shift>}Z{/Shift}{/Control}')
    await waitFor(() =>
      expect(container.querySelectorAll('tbody tr[data-table-row-ref]')).toHaveLength(3),
    )
    const redoneRow = container.querySelector<HTMLElement>(
      'tbody tr[data-table-row-ref]:nth-child(3)',
    )
    await waitFor(() =>
      expect(document.activeElement).toBe(
        redoneRow?.querySelector('.table-cell'),
      ),
    )

    const secondHeader = container.querySelector<HTMLElement>(
      `[data-table-column="${columns[1]}"]`,
    )
    if (!secondHeader) throw new Error('second header missing')
    secondHeader.focus()
    await userEvent.keyboard('{Control>}{Enter}{/Control}')
    await waitFor(() =>
      expect(container.querySelectorAll('tbody tr[data-table-row-ref]')).toHaveLength(4),
    )
    await userEvent.keyboard('{Control>}z{/Control}')
    await waitFor(() =>
      expect(container.querySelectorAll('tbody tr[data-table-row-ref]')).toHaveLength(3),
    )
    await waitFor(() => expect(document.activeElement).toBe(secondHeader))
  })

  it('closes an open cell editor when clicking back into the cell', async () => {
    const { columns, rows } = openWideTable(2, 2)
    crdt?.setBlockFields(
      rows[0] as string,
      JSON.stringify({
        [columns[1] as string]:
          'Line one\nLine two\nLine three\nLine four\nLine five',
      }),
    )
    refreshSnapshot()
    pageSectionsState.pageSections = pageDocumentState.snapshot.blocks ?? []

    saveColumnWidths(SECTION, { [columns[0] as string]: 140 }, columns)
    const { container } = render(TableNavigationHarness, {
      sectionId: SECTION,
      pageWidth: 520,
      mainHeight: 320,
    })

    const cell = container.querySelector<HTMLElement>(
      `[data-table-row-ref="${rows[0]}"][data-table-column-id="${columns[0]}"]`,
    )
    const row2Cell = container.querySelector<HTMLElement>(
      `[data-table-row-ref="${rows[1]}"][data-table-column-id="${columns[0]}"]`,
    )
    if (!cell || !row2Cell) throw new Error('cells missing')
    cell.style.height = '120px'

    cell.focus()
    await userEvent.keyboard('{Enter}')
    const textarea = await waitFor(() => {
      const el = container.querySelector<HTMLTextAreaElement>(
        '.table-cell-editor textarea',
      )
      if (!el) throw new Error('editor textarea missing')
      return el
    })
    await userEvent.type(textarea, ' updated')

    const cellRect = cell.getBoundingClientRect()
    await userEvent.click(cell, {
      position: {
        x: Math.round(cellRect.width / 2),
        y: Math.round(cellRect.height - 6),
      },
    })

    await waitFor(() =>
      expect(container.querySelector('.table-cell-editor')).toBeNull(),
    )
    expect(document.activeElement).toBe(cell)
    expect(cell.textContent).toContain('updated')

    await userEvent.keyboard('{ArrowDown}')
    expect(document.activeElement).toBe(row2Cell)
  })

  it('opens the row menu on right-click, touch hold, and left drag pin click to delete or insert rows without a ghost column', async () => {
    await page.viewport(900, 700)
    const { columns, rows } = openWideTable(2, 2)
    const { container } = render(TableNavigationHarness, {
      sectionId: SECTION,
      pageWidth: 520,
      mainHeight: 360,
    })

    expect(container.querySelectorAll('thead th')).toHaveLength(2)
    expect(container.querySelector('.table-tools-head')).toBeNull()
    expect(container.querySelector('.table-tools-cell')).toBeNull()
    expect(
      container.querySelector(`[data-table-add-column="${SECTION}"]`),
    ).not.toBeNull()

    const row1Cell = container.querySelector<HTMLElement>(
      `[data-table-row-ref="${rows[0]}"][data-table-column-id="${columns[0]}"]`,
    )
    if (!row1Cell) throw new Error('row 1 cell missing')
    const row1Rect = row1Cell.getBoundingClientRect()
    row1Cell.dispatchEvent(
      new MouseEvent('contextmenu', {
        bubbles: true,
        cancelable: true,
        clientX: row1Rect.left + 12,
        clientY: row1Rect.top + 12,
      }),
    )

    const deleteItem = await waitFor(() => {
      const el = document.querySelector<HTMLElement>(
        '#table-row-menu [role="menuitem"].danger',
      )
      if (!el) throw new Error('row context menu missing')
      return el
    })
    expect(deleteItem.textContent?.trim()).toBe('Delete row')
    await userEvent.click(deleteItem)
    await waitFor(() =>
      expect(
        container.querySelectorAll('tbody tr[data-table-row-ref]'),
      ).toHaveLength(1),
    )

    const remainingCell = container.querySelector<HTMLElement>(
      `[data-table-row-ref="${rows[1]}"][data-table-column-id="${columns[0]}"]`,
    )
    if (!remainingCell) throw new Error('remaining cell missing')
    const remainingRect = remainingCell.getBoundingClientRect()
    remainingCell.dispatchEvent(
      new PointerEvent('pointerdown', {
        bubbles: true,
        cancelable: true,
        pointerId: 9,
        pointerType: 'touch',
        isPrimary: true,
        clientX: remainingRect.left + 12,
        clientY: remainingRect.top + 12,
      }),
    )
    remainingCell.dispatchEvent(
      new MouseEvent('contextmenu', {
        bubbles: true,
        cancelable: true,
        clientX: remainingRect.left + 12,
        clientY: remainingRect.top + 12,
      }),
    )
    remainingCell.dispatchEvent(
      new PointerEvent('pointerup', {
        bubbles: true,
        cancelable: true,
        pointerId: 9,
        pointerType: 'touch',
        isPrimary: true,
        clientX: remainingRect.left + 12,
        clientY: remainingRect.top + 12,
      }),
    )
    const insertBelow = await waitFor(() => {
      const items = [
        ...document.querySelectorAll<HTMLElement>(
          '#table-row-menu [role="menuitem"]',
        ),
      ]
      const item = items.find(
        (entry) => entry.textContent?.trim() === 'Insert row below',
      )
      if (!item) throw new Error('touch-hold row menu missing')
      return item
    })
    await userEvent.click(insertBelow)
    await waitFor(() =>
      expect(
        container.querySelectorAll('tbody tr[data-table-row-ref]'),
      ).toHaveLength(2),
    )
    const insertedRowFirstCell = container.querySelector<HTMLElement>(
      'tbody tr[data-table-row-ref]:nth-child(2) .table-cell',
    )
    await waitFor(() => expect(document.activeElement).toBe(insertedRowFirstCell))

    const wrap = container.querySelector<HTMLElement>('.data-table-wrap')
    if (wrap) {
      wrap.style.paddingLeft = '18px'
      wrap.style.marginLeft = '-18px'
      wrap.style.width = 'calc(100% + 18px)'
    }
    const pin = container.querySelector<HTMLElement>(
      `[data-table-row-drag="${rows[1]}"]`,
    )
    if (!pin) throw new Error('row drag pin missing')
    pin.style.display = 'grid'
    pin.style.opacity = '1'
    await userEvent.click(pin)
    await waitFor(() =>
      expect(document.querySelector('#table-row-menu')).not.toBeNull(),
    )
    await userEvent.keyboard('{Escape}')
    await waitFor(() =>
      expect(document.querySelector('#table-row-menu')).toBeNull(),
    )
  })

  it('opens the cell editor when clicking a link preview cell outside the link and lets you pick any of the 3 link layouts', async () => {
    await page.viewport(900, 700)
    crdt?.free()
    crdt = new WasmCrdtDocument()
    crdt.defineShape('page', JSON.stringify(PAGE_TEMPLATE_SECTIONS))
    crdt.insertPageBlock(0, JSON.stringify({ id: SECTION, type: 'table' }))
    const colId = newColumnId()
    const rowId = newRowId()
    crdt.addBlocks(
      JSON.stringify([
        {
          block: {
            id: colId,
            type: 'column',
            name: 'Website',
            columnType: 'url',
          },
          parent: SECTION,
        },
        {
          block: {
            id: rowId,
            type: 'row',
            [colId]: {
              type: 'url',
              value: {
                href: 'https://example.com/',
                display: 'preview',
                preview: {
                  title: 'Example',
                  description: 'A long description line below the title.',
                  site: 'example.com',
                },
              },
            },
          },
          parent: SECTION,
        },
      ]),
    )
    routingState.selectedId = PAGE_ID
    pageDocumentState.crdt = crdt
    pageDocumentState.socket = {
      sendUpdate: () => {},
    } as unknown as DocumentSocket
    refreshSnapshot()
    pageSectionsState.pageSections = pageDocumentState.snapshot.blocks ?? []
    tableDataState.activeTableSectionId = SECTION

    const { container } = render(TableNavigationHarness, {
      sectionId: SECTION,
      pageWidth: 520,
      mainHeight: 400,
    })

    const cell = await waitFor(() => {
      const el = container.querySelector<HTMLElement>(
        `[data-table-row-ref="${rowId}"][data-table-column-id="${colId}"]`,
      )
      if (!el) throw new Error('link cell missing')
      return el
    })
    const card = cell.querySelector<HTMLElement>('article.link-card')
    const desc = cell.querySelector<HTMLElement>('.link-card-description')
    const anchor = cell.querySelector<HTMLAnchorElement>('a.card-link')
    if (!card || !desc || !anchor) throw new Error('link card parts missing')
    expect(card.dataset.layout).toBe('side')

    const followed = vi.fn((event: MouseEvent) => event.preventDefault())
    anchor.addEventListener('click', followed)

    const descRect = desc.getBoundingClientRect()
    const hitOnDesc = document.elementFromPoint(
      descRect.left + 8,
      descRect.top + descRect.height / 2,
    )
    expect(hitOnDesc?.closest('a')).toBeNull()

    await userEvent.click(desc)
    expect(followed).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(cell)

    await userEvent.click(desc)
    expect(followed).not.toHaveBeenCalled()
    const editor = await waitFor(() => {
      const el = container.querySelector<HTMLElement>('.table-cell-editor')
      if (!el) throw new Error('link cell editor did not open')
      return el
    })

    const stackedBtn = editor.querySelector<HTMLButtonElement>(
      'button[aria-label="Image on top"]',
    )
    const linkBtn = editor.querySelector<HTMLButtonElement>(
      'button[aria-label="Show as link"]',
    )
    const sideBtn = editor.querySelector<HTMLButtonElement>(
      'button[aria-label="Image beside text"]',
    )
    if (!stackedBtn || !linkBtn || !sideBtn) {
      throw new Error('3-way link layout buttons missing')
    }
    expect(sideBtn.getAttribute('aria-pressed')).toBe('true')

    await userEvent.click(stackedBtn)
    await waitFor(() => {
      expect(
        cell.querySelector<HTMLElement>('article.link-card')?.dataset.layout,
      ).toBe('stacked')
    })

    await userEvent.click(linkBtn)
    await waitFor(() => {
      expect(cell.querySelector('article.link-card')).toBeNull()
      expect(cell.querySelector('a.property-display-link')).not.toBeNull()
    })

    await userEvent.keyboard('{Escape}')
    await waitFor(() =>
      expect(container.querySelector('.table-cell-editor')).toBeNull(),
    )
    const compactAnchor = cell.querySelector<HTMLAnchorElement>(
      'a.property-display-link',
    )
    if (!compactAnchor) throw new Error('compact link anchor missing')
    const compactFollowed = vi.fn((event: MouseEvent) => event.preventDefault())
    compactAnchor.addEventListener('click', compactFollowed)
    const cellRect = cell.getBoundingClientRect()
    const compactRect = compactAnchor.getBoundingClientRect()
    expect(cellRect.right - compactRect.right).toBeGreaterThan(20)
    await userEvent.click(cell, {
      position: {
        x: Math.round(cellRect.width - 8),
        y: Math.round(cellRect.height / 2),
      },
    })
    expect(compactFollowed).not.toHaveBeenCalled()
    await waitFor(() =>
      expect(container.querySelector('.table-cell-editor')).not.toBeNull(),
    )
  })

  it('toggles single-line ellipsis (no wrap) on a textual column from its header menu', async () => {
    await page.viewport(900, 700)
    const { columns, rows } = openWideTable(2, 1)
    crdt?.setBlockFields(
      rows[0] as string,
      JSON.stringify({
        [columns[0] as string]:
          'A very long textual paragraph that definitely wraps across multiple lines inside a normal column cell',
      }),
    )
    refreshSnapshot()
    pageSectionsState.pageSections = pageDocumentState.snapshot.blocks ?? []

    const { container } = render(TableNavigationHarness, {
      sectionId: SECTION,
      pageWidth: 420,
      mainHeight: 360,
    })

    const cell = await waitFor(() => {
      const el = container.querySelector<HTMLElement>(
        `[data-table-row-ref="${rows[0]}"][data-table-column-id="${columns[0]}"]`,
      )
      if (!el) throw new Error('text cell missing')
      return el
    })
    const wrappedHeight = cell.getBoundingClientRect().height
    expect(wrappedHeight).toBeGreaterThan(50)

    const headerBtn = container.querySelector<HTMLElement>(
      `[data-table-column="${columns[0]}"]`,
    )
    if (!headerBtn) throw new Error('header button missing')
    await userEvent.click(headerBtn)

    const wrapItem = await waitFor(() => {
      const el = document.querySelector<HTMLElement>(
        '#table-column-menu [role="menuitemcheckbox"]',
      )
      if (!el) throw new Error('wrap text toggle missing')
      return el
    })
    expect(wrapItem.getAttribute('aria-checked')).toBe('true')
    await userEvent.click(wrapItem)

    await waitFor(() => {
      expect(cell.classList.contains('no-wrap')).toBe(true)
      expect(wrapItem.getAttribute('aria-checked')).toBe('false')
    })
    const display = cell.querySelector<HTMLElement>('.property-display')
    if (!display) throw new Error('property display missing')
    const displayStyle = getComputedStyle(display)
    expect(displayStyle.whiteSpace).toBe('nowrap')
    expect(displayStyle.textOverflow).toBe('ellipsis')
    expect(displayStyle.overflowX).toBe('hidden')
    expect(cell.getBoundingClientRect().height).toBeLessThan(wrappedHeight - 15)

    await userEvent.click(wrapItem)
    await waitFor(() => {
      expect(cell.classList.contains('no-wrap')).toBe(false)
      expect(cell.getBoundingClientRect().height).toBeGreaterThan(50)
    })
  })

  it('edits display text on a table link cell and opens wrapped links only when clicking on text', async () => {
    await page.viewport(900, 700)
    const { columns, rows } = openWideTable(2, 1)
    crdt?.setBlockFields(
      columns[0] as string,
      JSON.stringify({ columnType: 'url', width: 170 }),
    )
    crdt?.setBlockFields(
      rows[0] as string,
      JSON.stringify({
        [columns[0] as string]: {
          type: 'url',
          value: {
            href: 'https://example.com/docs',
            label: 'Short alpha supercalifragilisticexpialidocious',
            display: 'compact',
            preview: { title: 'Short alpha supercalifragilisticexpialidocious' },
          },
        },
      }),
    )
    refreshSnapshot()
    pageSectionsState.pageSections = pageDocumentState.snapshot.blocks ?? []

    saveColumnWidths(SECTION, { [columns[0] as string]: 170 }, columns)
    const { container } = render(TableNavigationHarness, {
      sectionId: SECTION,
      pageWidth: 420,
      mainHeight: 400,
    })

    const cell = await waitFor(() => {
      const el = container.querySelector<HTMLElement>(
        `[data-table-row-ref="${rows[0]}"][data-table-column-id="${columns[0]}"]`,
      )
      if (!el) throw new Error('link cell missing')
      return el
    })
    const anchor = cell.querySelector<HTMLAnchorElement>(
      'a.property-display-link',
    )
    if (!anchor) throw new Error('compact link missing')

    const lineRects = [...anchor.getClientRects()].filter(
      (rect) => rect.width > 0 && rect.height > 0,
    )
    expect(lineRects.length).toBeGreaterThanOrEqual(2)
    const cellRect = cell.getBoundingClientRect()
    const firstLine = lineRects[0]
    if (!firstLine) throw new Error('first line rect missing')
    expect(cellRect.right - firstLine.right).toBeGreaterThan(20)

    const gapX = firstLine.right + (cellRect.right - firstLine.right) / 2
    const gapY = firstLine.top + firstLine.height / 2
    const hitInGap = document.elementFromPoint(gapX, gapY)
    expect(hitInGap?.closest('a')).toBeNull()

    const hitOnText = document.elementFromPoint(
      firstLine.left + 8,
      firstLine.top + firstLine.height / 2,
    )
    expect(hitOnText?.closest('a')).toBe(anchor)

    const followed = vi.fn((event: MouseEvent) => event.preventDefault())
    anchor.addEventListener('click', followed)

    await userEvent.click(cell, {
      position: {
        x: Math.round(gapX - cellRect.left),
        y: Math.round(gapY - cellRect.top),
      },
    })
    expect(followed).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(cell)

    await userEvent.click(cell, {
      position: {
        x: Math.round(gapX - cellRect.left),
        y: Math.round(gapY - cellRect.top),
      },
    })
    expect(followed).not.toHaveBeenCalled()

    const editor = await waitFor(() => {
      const el = container.querySelector<HTMLElement>('.table-cell-editor')
      if (!el) throw new Error('cell editor missing')
      return el
    })
    const textInput = editor.querySelector<HTMLInputElement>(
      'input[type="text"]',
    )
    if (!textInput) throw new Error('display text input missing')
    expect(textInput.value).toBe(
      'Short alpha supercalifragilisticexpialidocious',
    )

    await userEvent.click(textInput)
    await userEvent.fill(
      textInput,
      'Short beta supercalifragilisticexpialidocious',
    )
    await userEvent.keyboard('{Enter}')

    await waitFor(() => {
      expect(container.querySelector('.table-cell-editor')).toBeNull()
      expect(
        cell.querySelector('a.property-display-link')?.textContent?.trim(),
      ).toBe('Short beta supercalifragilisticexpialidocious')
    })

    await userEvent.click(cell, {
      position: {
        x: Math.round(gapX - cellRect.left),
        y: Math.round(gapY - cellRect.top),
      },
    })
    const editor2 = await waitFor(() => {
      const el = container.querySelector<HTMLElement>('.table-cell-editor')
      if (!el) throw new Error('cell editor 2 missing')
      return el
    })
    const sideBtn = editor2.querySelector<HTMLButtonElement>(
      'button[aria-label="Image beside text"]',
    )
    if (!sideBtn) throw new Error('side layout button missing')
    await userEvent.click(sideBtn)
    await userEvent.keyboard('{Escape}')

    const cardLink = await waitFor(() => {
      const el = cell.querySelector<HTMLAnchorElement>('.link-card .card-link')
      if (!el) throw new Error('card link missing')
      return el
    })
    expect(cardLink.textContent?.trim()).toBe(
      'Short beta supercalifragilisticexpialidocious',
    )
    const cardRects = [...cardLink.getClientRects()].filter(
      (rect) => rect.width > 0 && rect.height > 0,
    )
    const titleBox = cell
      .querySelector<HTMLElement>('.link-card-title')
      ?.getBoundingClientRect()
    if (!titleBox || !cardRects[0]) throw new Error('card title box missing')
    expect(titleBox.right - cardRects[0].right).toBeGreaterThan(20)
    const cardGapHit = document.elementFromPoint(
      cardRects[0].right + (titleBox.right - cardRects[0].right) / 2,
      cardRects[0].top + cardRects[0].height / 2,
    )
    expect(cardGapHit?.closest('a')).toBeNull()
  })

  it('sorts columns via header icon, follows sorted order on keyboard navigation, and disables manual row reordering while sorted', async () => {
    crdt?.free()
    crdt = new WasmCrdtDocument()
    crdt.defineShape('page', JSON.stringify(PAGE_TEMPLATE_SECTIONS))
    crdt.insertPageBlock(0, JSON.stringify({ id: SECTION, type: 'table' }))
    const nameCol = newColumnId()
    const amountCol = newColumnId()
    const rCharlie = newRowId()
    const rAlpha = newRowId()
    const rBravo = newRowId()
    crdt.addBlocks(
      JSON.stringify([
        {
          block: { id: nameCol, type: 'column', name: 'Name', columnType: 'string' },
          parent: SECTION,
        },
        {
          block: {
            id: amountCol,
            type: 'column',
            name: 'Amount',
            columnType: 'integer',
          },
          parent: SECTION,
        },
        {
          block: {
            id: rCharlie,
            type: 'row',
            [nameCol]: { type: 'string', value: 'Charlie' },
            [amountCol]: { type: 'integer', value: 20 },
          },
          parent: SECTION,
        },
        {
          block: {
            id: rAlpha,
            type: 'row',
            [nameCol]: { type: 'string', value: 'Alpha' },
            [amountCol]: { type: 'integer', value: 100 },
          },
          parent: SECTION,
        },
        {
          block: {
            id: rBravo,
            type: 'row',
            [nameCol]: { type: 'string', value: 'Bravo' },
            [amountCol]: { type: 'integer', value: 5 },
          },
          parent: SECTION,
        },
      ]),
    )
    routingState.selectedId = PAGE_ID
    pageDocumentState.crdt = crdt
    pageDocumentState.socket = {
      sendUpdate: () => {},
    } as unknown as DocumentSocket
    refreshSnapshot()
    pageSectionsState.pageSections = pageDocumentState.snapshot.blocks ?? []
    tableDataState.activeTableSectionId = SECTION

    const { container } = render(TableNavigationHarness, {
      sectionId: SECTION,
      pageWidth: 520,
    })

    const displayedRowIds = () =>
      [...container.querySelectorAll<HTMLElement>('tbody tr[data-table-row-ref]')].map(
        (tr) => tr.dataset.tableRowRef,
      )
    await waitFor(() =>
      expect(displayedRowIds()).toEqual([rCharlie, rAlpha, rBravo]),
    )

    const amountSortBtn = container.querySelector<HTMLButtonElement>(
      `button[data-column-sort="${amountCol}"]`,
    )
    if (!amountSortBtn) throw new Error('amount sort button missing')
    const amountTh = amountSortBtn.closest('th')
    if (!amountTh) throw new Error('amount header missing')
    const headerBtn = container.querySelector<HTMLButtonElement>(
      `button[data-table-column="${amountCol}"]`,
    )
    if (!headerBtn) throw new Error('column header button missing')
    expect(amountTh.getAttribute('aria-sort')).toBeNull()

    await userEvent.click(amountSortBtn)
    await waitFor(() => {
      expect(amountTh.getAttribute('aria-sort')).toBe('ascending')
      expect(displayedRowIds()).toEqual([rBravo, rCharlie, rAlpha])
    })
    expect(document.activeElement).toBe(amountSortBtn)
    expect(
      container.querySelector('.table-sort-status')?.textContent,
    ).toBe('Sorted by Amount, ascending, 3 rows')

    await userEvent.unhover(amountSortBtn)
    headerBtn.focus()
    const probe = document.createElement('div')
    probe.style.color = getComputedStyle(document.documentElement)
      .getPropertyValue('--accent')
      .trim()
    document.body.append(probe)
    const activeAccentColor = getComputedStyle(probe).color
    probe.remove()
    const sortBtnStyles = getComputedStyle(amountSortBtn)
    const sortIndicator = amountSortBtn.querySelector<HTMLElement>(
      '.sort-indicator',
    )
    if (!sortIndicator) throw new Error('sort indicator missing')
    expect(sortBtnStyles.backgroundColor).toBe('rgba(0, 0, 0, 0)')
    expect(getComputedStyle(sortIndicator).color).toBe(activeAccentColor)
    await userEvent.keyboard('{ArrowDown}')
    await waitFor(() => {
      const active = document.activeElement as HTMLElement | null
      expect(active?.dataset.tableRowRef).toBe(rBravo)
      expect(active?.dataset.tableColumnId).toBe(amountCol)
    })

    await userEvent.keyboard('{ArrowDown}')
    await waitFor(() => {
      const active = document.activeElement as HTMLElement | null
      expect(active?.dataset.tableRowRef).toBe(rCharlie)
    })

    await userEvent.keyboard('{Alt>}{ArrowUp}{/Alt}')
    expect(displayedRowIds()).toEqual([rBravo, rCharlie, rAlpha])

    const rowGrip = container.querySelector<HTMLButtonElement>(
      `button[data-table-row-drag="${rCharlie}"]`,
    )
    expect(rowGrip?.getAttribute('draggable')).toBe('false')
    const charlieCell = container.querySelector<HTMLElement>(
      `tr[data-table-row-ref="${rCharlie}"] .table-cell`,
    )
    if (!charlieCell) throw new Error('Charlie cell missing')
    charlieCell.dispatchEvent(
      new MouseEvent('contextmenu', {
        bubbles: true,
        cancelable: true,
        clientX: 120,
        clientY: 120,
      }),
    )
    const moveUpItem = await waitFor(() => {
      const btn = [
        ...document.querySelectorAll<HTMLButtonElement>(
          '#table-row-menu button[role="menuitem"]',
        ),
      ].find((el) => el.textContent?.includes('Move up'))
      if (!btn) throw new Error('Move up item missing')
      return btn
    })
    const moveDownItem = [
      ...document.querySelectorAll<HTMLButtonElement>(
        '#table-row-menu button[role="menuitem"]',
      ),
    ].find((el) => el.textContent?.includes('Move down'))
    expect(moveUpItem.disabled).toBe(true)
    expect(moveDownItem?.disabled).toBe(true)
    await userEvent.keyboard('{Escape}')

    await userEvent.click(amountSortBtn)
    await waitFor(() => {
      expect(amountTh?.getAttribute('aria-sort')).toBe('descending')
      expect(displayedRowIds()).toEqual([rAlpha, rCharlie, rBravo])
    })

    await userEvent.click(amountSortBtn)
    await waitFor(() => {
      expect(amountTh?.getAttribute('aria-sort')).toBeNull()
      expect(displayedRowIds()).toEqual([rCharlie, rAlpha, rBravo])
    })
    expect(rowGrip?.getAttribute('draggable')).toBe('true')
  })

  it('highlights the whole header cell on hover and unmutes the sort arrow without its own hover background', async () => {
    const session = cdp() as unknown as {
      send: (method: string, params: object) => Promise<unknown>
    }
    await session.send('Emulation.setDeviceMetricsOverride', {
      width: 1024,
      height: 768,
      deviceScaleFactor: 1,
      mobile: false,
    })
    await session.send('Emulation.setTouchEmulationEnabled', {
      enabled: false,
    })
    try {
      const { columns } = openWideTable(2, 1)
      const { container } = render(TableNavigationHarness, {
        sectionId: SECTION,
        pageWidth: 520,
        mainHeight: 320,
      })

      const colId = columns[0]
      const headerBtn = container.querySelector<HTMLButtonElement>(
        `button[data-table-column="${colId}"]`,
      )
      const sortBtn = container.querySelector<HTMLButtonElement>(
        `button[data-column-sort="${colId}"]`,
      )
      const th = sortBtn?.closest('th')
      if (!headerBtn || !sortBtn || !th) throw new Error('header controls missing')

      const rootStyles = getComputedStyle(document.documentElement)
      const probe = document.createElement('div')
      probe.style.color = rootStyles.getPropertyValue('--text').trim()
      document.body.append(probe)
      const activeTextColor = getComputedStyle(probe).color
      probe.style.color = rootStyles.getPropertyValue('--muted').trim()
      const mutedColor = getComputedStyle(probe).color
      probe.remove()

      await userEvent.hover(headerBtn)
      await waitFor(() => {
        expect(getComputedStyle(th).backgroundImage).not.toBe('none')
      })
      expect(getComputedStyle(headerBtn).backgroundColor).toBe(
        'rgba(0, 0, 0, 0)',
      )
      expect(getComputedStyle(sortBtn).backgroundColor).toBe(
        'rgba(0, 0, 0, 0)',
      )
      expect(getComputedStyle(sortBtn).color).toBe(mutedColor)

      await userEvent.hover(sortBtn)
      await waitFor(() => {
        expect(getComputedStyle(sortBtn).color).toBe(activeTextColor)
      })
      expect(getComputedStyle(th).backgroundImage).not.toBe('none')
      expect(getComputedStyle(sortBtn).backgroundColor).toBe(
        'rgba(0, 0, 0, 0)',
      )
      expect(getComputedStyle(sortBtn).filter).toBe('none')

      await userEvent.unhover(sortBtn)
    } finally {
      await session.send('Emulation.setTouchEmulationEnabled', {
        enabled: true,
      })
      await session.send('Emulation.clearDeviceMetricsOverride', {})
      await page.viewport(413, 896)
      await page.viewport(414, 896)
    }
  })
})
