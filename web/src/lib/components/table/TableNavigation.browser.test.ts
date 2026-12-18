import { render, waitFor } from '@testing-library/svelte'
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { userEvent } from 'vitest/browser'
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
    accessState.pageCanWrite = true
    tableCellsState.tableCellEdit = null
    tableColumnsState.tableColumnEditor = null
    tableColumnsState.tableColumnMenu = null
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
      expect(headerRect.right).toBeLessThanOrEqual(wrapRect.right - 18)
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
    const lastCell = cells[columns.length - 1]
    const prevCell = cells[columns.length - 2]
    if (!lastCell || !prevCell) throw new Error('cells missing')

    const textNode = lastCell.querySelector('span')?.firstChild ?? lastCell.firstChild
    if (!textNode) throw new Error('text node missing')
    const selection = window.getSelection()
    selection?.collapse(textNode, 0)

    wrap.scrollLeft = 0
    prevCell.focus({ preventScroll: true })
    await userEvent.keyboard('{ArrowRight}')
    expect(document.activeElement).toBe(lastCell)
    const wrapRect = wrap.getBoundingClientRect()
    const cellRect = lastCell.getBoundingClientRect()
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

  it('creates a new row on Ctrl+Enter from a cell, column header, or active cell editor', async () => {
    const { columns } = openWideTable(2, 1)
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
    const secondRowCells = [
      ...container.querySelectorAll<HTMLElement>(
        'tbody tr[data-table-row-ref]:nth-child(2) .table-cell',
      ),
    ]
    expect(document.activeElement).toBe(secondRowCells[0])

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
    expect(secondRowCells[0]?.textContent).toContain('Typed row')
    const thirdRowFirstCell = container.querySelector<HTMLElement>(
      'tbody tr[data-table-row-ref]:nth-child(3) .table-cell',
    )
    expect(document.activeElement).toBe(thirdRowFirstCell)

    await userEvent.keyboard('{Control>}{Enter}{/Control}')
    await waitFor(() =>
      expect(container.querySelectorAll('tbody tr[data-table-row-ref]')).toHaveLength(4),
    )
  })
})
