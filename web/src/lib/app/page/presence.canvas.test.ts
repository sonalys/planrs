import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  canvasObjectId,
  newColumnId,
  newRowId,
  newSectionId,
} from '@/lib/models/ids'
import { tableCellReferenceSection } from '@/lib/models/page/references'
import { REVEAL_TABLE_ROW_EVENT } from '@/lib/table/tableBodyEvents'
import { tableCellKey } from '@/lib/table/tableCells'
import type { PageSectionEntry } from '@/lib/models/types'
import { canvasState } from '@/lib/app/canvas/canvas.svelte'
import { routingState } from '@/lib/app/core/routing.svelte'
import { pageDocumentState } from './pageDocument.svelte'
import { pageSectionsState } from './pageSections.svelte'
import {
  handleSectionFocusIn,
  reportCanvasRouteSelection,
  restoreFocusKey,
} from './presence'

const first = canvasObjectId('0190a000-0000-7000-8000-00000000e001')
const second = canvasObjectId('0190a000-0000-7000-8000-00000000e002')
const checklistObj = canvasObjectId('0190a000-0000-7000-8000-00000000e004')
const tableObj = canvasObjectId('0190a000-0000-7000-8000-00000000e005')
const entryId = newSectionId()
const rowId = newRowId()
const colId = newColumnId()
const gone = canvasObjectId('0190a000-0000-7000-8000-00000000e003')
const board = newSectionId()
const viewBlock = newSectionId()

let editor: HTMLElement
let block: HTMLElement
let surface: HTMLElement

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn()
  Element.prototype.scrollTo = vi.fn()
  const sections: PageSectionEntry[] = [
    {
      id: board as PageSectionEntry['id'],
      type: 'canvas',
    },
    {
      id: viewBlock as PageSectionEntry['id'],
      type: 'view',
    },
  ]
  pageDocumentState.snapshot = {
    shape: null,
    sections: {},
    properties: {},
    blocks: sections,
    inside: {
      [board]: [
        { id: first, type: 'canvas_object', parent: board },
        { id: second, type: 'canvas_object', parent: board },
        {
          id: checklistObj,
          type: 'checklist',
          parent: board,
          block: { type: 'checklist' },
        },
        {
          id: tableObj,
          type: 'table',
          parent: board,
          block: { type: 'table' },
        },
      ],
      [checklistObj]: [
        { id: entryId, type: 'entry', parent: checklistObj, label: 'Ship it' },
      ],
      [tableObj]: [
        { id: colId, type: 'column', parent: tableObj },
        { id: rowId, type: 'row', parent: tableObj },
      ],
    },
  }
  pageSectionsState.pageSections = sections
  editor = document.createElement('div')
  editor.dataset.flowEditor = ''
  block = document.createElement('section')
  block.dataset.pageSection = board
  block.dataset.focusKey = board
  surface = document.createElement('div')
  surface.tabIndex = 0
  block.append(surface)
  editor.append(block)
  document.body.append(editor)
  canvasState.selectRequest = null
})

afterEach(() => {
  reportCanvasRouteSelection(board, [])
  editor.remove()
  pageDocumentState.snapshot = {
    shape: null,
    sections: {},
    properties: {},
    blocks: null,
    inside: {},
  }
  pageSectionsState.pageSections = []
  routingState.focusedSectionKey = null
  canvasState.selectRequest = null
})

describe('a single-block link into a canvas (FR-CANVAS-241)', () => {
  it('resolves a canvas object UUID back to its canvas and asks the canvas to center and select it', () => {
    routingState.focusedSectionKey = second
    restoreFocusKey(second)
    expect(canvasState.selectRequest).toMatchObject({
      sectionId: board,
      ids: [second],
      reveal: true,
      focusSurface: true,
    })
    expect(routingState.focusedSectionKey).toBe(second)
  })
  it('resolves a nested canvas checklist entry UUID, centers the canvas viewport on the checklist object, and focuses the entry', () => {
    const objectEl = document.createElement('div')
    objectEl.dataset.canvasObject = checklistObj
    const embed = document.createElement('section')
    embed.dataset.canvasEmbed = 'checklist'
    embed.dataset.pageSection = checklistObj
    const row = document.createElement('div')
    row.dataset.focusKey = `checklist:${entryId}`
    const label = document.createElement('div')
    label.className = 'rich-text-content'
    label.tabIndex = 0
    row.append(label)
    embed.append(row)
    objectEl.append(embed)
    surface.append(objectEl)

    routingState.focusedSectionKey = entryId
    restoreFocusKey(entryId)

    expect(canvasState.selectRequest).toMatchObject({
      sectionId: board,
      ids: [checklistObj],
      reveal: true,
      select: false,
      focusSurface: false,
    })
    expect(routingState.focusedSectionKey).toBe(entryId)
    expect(document.activeElement).toBe(label)
    expect(row.classList.contains('section-target-flash')).toBe(true)
  })
  it('resolves a nested canvas table row UUID, centers the canvas viewport on the table object, and focuses its cell', () => {
    const objectEl = document.createElement('div')
    objectEl.dataset.canvasObject = tableObj
    const embed = document.createElement('section')
    embed.dataset.canvasEmbed = 'table'
    embed.dataset.pageSection = tableObj
    const tr = document.createElement('tr')
    tr.dataset.tableRowRef = rowId
    const cell = document.createElement('td')
    cell.dataset.tableCell = `${rowId}|col`
    cell.tabIndex = 0
    tr.append(cell)
    embed.append(tr)
    objectEl.append(embed)
    surface.append(objectEl)

    routingState.focusedSectionKey = rowId
    restoreFocusKey(rowId)

    expect(canvasState.selectRequest).toMatchObject({
      sectionId: board,
      ids: [tableObj],
      reveal: true,
      select: false,
      focusSurface: false,
    })
    expect(routingState.focusedSectionKey).toBe(rowId)
    expect(document.activeElement).toBe(cell)
    expect(tr.classList.contains('section-target-flash')).toBe(true)
  })
  it('resolves a read-only canvas table column UUID using data-column-id', () => {
    const objectEl = document.createElement('div')
    objectEl.dataset.canvasObject = tableObj
    const embed = document.createElement('section')
    embed.dataset.canvasEmbed = 'table'
    embed.dataset.pageSection = tableObj
    const th = document.createElement('th')
    th.dataset.columnId = colId
    th.tabIndex = 0
    embed.append(th)
    objectEl.append(embed)
    surface.append(objectEl)

    routingState.focusedSectionKey = colId
    restoreFocusKey(colId)

    expect(canvasState.selectRequest).toMatchObject({
      sectionId: board,
      ids: [tableObj],
      reveal: true,
      select: false,
      focusSurface: false,
    })
    expect(routingState.focusedSectionKey).toBe(colId)
    expect(th.classList.contains('section-target-flash')).toBe(true)
  })
  it('clears focus to page root when a block UUID does not exist on the open page', () => {
    routingState.focusedSectionKey = gone
    restoreFocusKey(gone)
    expect(canvasState.selectRequest).toBeNull()
    expect(routingState.focusedSectionKey).toBeNull()
  })
  it('focuses .canvas-surface for a canvas block inside [data-flow-editor] once lazy loading completes', () => {
    vi.useFakeTimers()
    try {
      block.removeAttribute('data-focus-key')
      block.replaceChildren()
      const content = document.createElement('div')
      content.className = 'page-block-content'
      content.dataset.focusKey = board
      const skeleton = document.createElement('div')
      skeleton.className = 'rich-text-loading skeleton'
      content.append(skeleton)
      block.append(content)

      const focusSectionEvents = vi.fn()
      editor.addEventListener('planrs-focus-section', focusSectionEvents)

      routingState.focusedSectionKey = board
      restoreFocusKey(board)
      expect(focusSectionEvents).not.toHaveBeenCalled()
      expect(document.activeElement).not.toBe(content)
      const slot = document.createElement('div')
      slot.className = 'canvas-slot'
      const mountedSurface = document.createElement('div')
      mountedSurface.className = 'canvas-surface'
      mountedSurface.tabIndex = 0
      slot.append(mountedSurface)
      content.replaceChildren(slot)

      vi.advanceTimersByTime(60)
      expect(document.activeElement).toBe(mountedSurface)
      expect(focusSectionEvents).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('the single-block address of a canvas selection (FR-CANVAS-240)', () => {
  it('names a single selected object UUID while the canvas has focus, and the canvas UUID once empty', () => {
    routingState.focusedSectionKey = board
    reportCanvasRouteSelection(board, [first, second])
    expect(routingState.focusedSectionKey).toBe(first)
    surface.focus()
    handleSectionFocusIn({ target: surface } as unknown as FocusEvent)
    expect(routingState.focusedSectionKey).toBe(first)

    reportCanvasRouteSelection(board, [])
    expect(routingState.focusedSectionKey).toBe(board)
  })
  it('names an object selected before focus moved into the canvas', () => {
    routingState.focusedSectionKey = null
    reportCanvasRouteSelection(board, [second])
    expect(routingState.focusedSectionKey).toBeNull()
    handleSectionFocusIn({ target: surface } as unknown as FocusEvent)
    expect(routingState.focusedSectionKey).toBe(second)
  })
  it('tracks an owned canvas checklist entry UUID and transitions to the object UUID when its handle is selected', () => {
    const objectEl = document.createElement('div')
    objectEl.dataset.canvasObject = checklistObj
    const embed = document.createElement('section')
    embed.dataset.canvasEmbed = 'checklist'
    embed.dataset.pageSection = checklistObj
    const row = document.createElement('div')
    row.dataset.focusKey = `checklist:${entryId}`
    row.tabIndex = 0
    embed.append(row)
    objectEl.append(embed)
    surface.append(objectEl)

    handleSectionFocusIn({ target: row } as unknown as FocusEvent)
    expect(routingState.focusedSectionKey).toBe(entryId)
    reportCanvasRouteSelection(board, [])
    expect(routingState.focusedSectionKey).toBe(entryId)
    reportCanvasRouteSelection(board, [checklistObj])
    expect(routingState.focusedSectionKey).toBe(checklistObj)
  })
  it('anchors focus inside a foreign-page canvas view to the open page view block UUID', () => {
    const foreignEntry = newSectionId()
    const viewEl = document.createElement('section')
    viewEl.dataset.pageSection = viewBlock
    viewEl.dataset.viewLink = viewBlock
    const foreignEmbed = document.createElement('section')
    foreignEmbed.dataset.canvasEmbed = 'checklist'
    foreignEmbed.dataset.pageSection = canvasObjectId(
      '0190a000-0000-7000-8000-00000000f999',
    )
    const row = document.createElement('div')
    row.dataset.focusKey = `checklist:${foreignEntry}`
    row.tabIndex = 0
    foreignEmbed.append(row)
    viewEl.append(foreignEmbed)
    editor.append(viewEl)

    handleSectionFocusIn({ target: row } as unknown as FocusEvent)
    expect(routingState.focusedSectionKey).toBe(viewBlock)
  })
  it('tracks a focused canvas view embed UUID and preserves it when canvas selection clears', () => {
    const viewObj = canvasObjectId('0190a000-0000-7000-8000-00000000e006')
    const objectEl = document.createElement('div')
    objectEl.dataset.canvasObject = viewObj
    const content = document.createElement('div')
    content.dataset.canvasBlockContent = viewObj
    const embed = document.createElement('div')
    embed.dataset.canvasEmbed = 'view'
    embed.tabIndex = 0
    content.append(embed)
    objectEl.append(content)
    surface.append(objectEl)
    routingState.focusedSectionKey = board
    reportCanvasRouteSelection(board, [first])
    expect(routingState.focusedSectionKey).toBe(first)
    embed.focus()
    handleSectionFocusIn({ target: embed } as unknown as FocusEvent)
    expect(routingState.focusedSectionKey).toBe(viewObj)
    reportCanvasRouteSelection(board, [])
    expect(routingState.focusedSectionKey).toBe(viewObj)
  })
})

describe('restoreFocusKey for a recurring task target', () => {
  it('scrolls and flashes the task row without focusing its controls or keeping stale focus', () => {
    const recurringSectionId = newSectionId()
    const taskId = newSectionId()
    const sections: PageSectionEntry[] = [
      ...pageSectionsState.pageSections,
      {
        id: recurringSectionId as PageSectionEntry['id'],
        type: 'recurring',
      },
    ]
    pageDocumentState.snapshot = {
      ...pageDocumentState.snapshot,
      blocks: sections,
      inside: {
        ...pageDocumentState.snapshot.inside,
        [recurringSectionId]: [
          {
            id: taskId,
            type: 'recurring_task',
            parent: recurringSectionId,
            title: 'Feed cat',
          },
        ],
      },
    }
    pageSectionsState.pageSections = sections

    const recurringEl = document.createElement('section')
    recurringEl.dataset.pageSection = recurringSectionId
    const row = document.createElement('tr')
    row.className = 'recurring-row'
    row.dataset.taskId = taskId
    const checkBtn = document.createElement('button')
    checkBtn.type = 'button'
    checkBtn.className = 'recurring-check-btn recurring-nav-stop'
    const expandBtn = document.createElement('button')
    expandBtn.type = 'button'
    expandBtn.className = 'recurring-expand-trigger recurring-nav-stop'
    expandBtn.textContent = 'Feed cat'
    row.append(checkBtn, expandBtn)
    recurringEl.append(row)
    editor.append(recurringEl)

    surface.focus()
    expect(document.activeElement).toBe(surface)

    routingState.focusedSectionKey = taskId
    restoreFocusKey(taskId)

    expect(routingState.focusedSectionKey).toBe(taskId)
    expect(row.classList.contains('section-target-flash')).toBe(true)
    expect(document.activeElement).not.toBe(expandBtn)
    expect(document.activeElement).not.toBe(checkBtn)
    expect(document.activeElement).not.toBe(surface)
    expect(row.contains(document.activeElement)).toBe(false)
  })
})

describe('restoreFocusKey for table cell targets', () => {
  it('reveals, flashes, and focuses a top-level table cell by row:column key', () => {
    const tableSectionId = newSectionId()
    const topRow = newRowId()
    const topColA = newColumnId()
    const topColB = newColumnId()
    const sections: PageSectionEntry[] = [
      ...pageSectionsState.pageSections,
      {
        id: tableSectionId as PageSectionEntry['id'],
        type: 'table',
      },
    ]
    pageDocumentState.snapshot = {
      ...pageDocumentState.snapshot,
      blocks: sections,
      inside: {
        ...pageDocumentState.snapshot.inside,
        [tableSectionId]: [
          { id: topColA, type: 'column', parent: tableSectionId },
          { id: topColB, type: 'column', parent: tableSectionId },
          { id: topRow, type: 'row', parent: tableSectionId },
        ],
      },
    }
    pageSectionsState.pageSections = sections

    const tableSection = document.createElement('section')
    tableSection.dataset.pageSection = tableSectionId
    const wrap = document.createElement('div')
    wrap.className = 'data-table-wrap'
    const table = document.createElement('table')
    table.className = 'data-table'
    const tbody = document.createElement('tbody')
    table.append(tbody)
    wrap.append(table)
    tableSection.append(wrap)
    editor.append(tableSection)

    let targetCell: HTMLTableCellElement | null = null
    table.addEventListener(REVEAL_TABLE_ROW_EVENT, (event) => {
      const detail = (event as CustomEvent<{ rowRef: string; revealed: boolean }>)
        .detail
      if (detail.rowRef !== topRow) return
      const tr = document.createElement('tr')
      tr.dataset.tableRowRef = topRow
      const cellA = document.createElement('td')
      cellA.dataset.tableCell = tableCellKey(topRow, topColA)
      cellA.tabIndex = 0
      const cellB = document.createElement('td')
      cellB.dataset.tableCell = tableCellKey(topRow, topColB)
      cellB.tabIndex = 0
      targetCell = cellB
      tr.append(cellA, cellB)
      tbody.append(tr)
      detail.revealed = true
    })

    const focusKey = tableCellReferenceSection(topRow, topColB)
    routingState.focusedSectionKey = focusKey
    restoreFocusKey(focusKey)

    expect(targetCell).not.toBeNull()
    expect(document.activeElement).toBe(targetCell)
    expect(targetCell!.classList.contains('section-target-flash')).toBe(true)
  })

  it('reveals, flashes, and focuses a canvas-embedded table cell', () => {
    const objectEl = document.createElement('div')
    objectEl.dataset.canvasObject = tableObj
    const embed = document.createElement('section')
    embed.dataset.canvasEmbed = 'table'
    embed.dataset.pageSection = tableObj
    const tr = document.createElement('tr')
    tr.dataset.tableRowRef = rowId
    const cell = document.createElement('td')
    cell.dataset.tableCell = tableCellKey(rowId, colId)
    cell.tabIndex = 0
    tr.append(cell)
    embed.append(tr)
    objectEl.append(embed)
    surface.append(objectEl)

    const focusKey = tableCellReferenceSection(rowId, colId)
    routingState.focusedSectionKey = focusKey
    restoreFocusKey(focusKey)

    expect(canvasState.selectRequest).toMatchObject({
      sectionId: board,
      ids: [tableObj],
      reveal: true,
      select: false,
      focusSurface: false,
    })
    expect(document.activeElement).toBe(cell)
    expect(cell.classList.contains('section-target-flash')).toBe(true)
  })
})
