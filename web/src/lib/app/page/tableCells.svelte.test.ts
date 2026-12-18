import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest'
import type { DocumentSocket } from '@/lib/api/socket'
import { initWasm, WasmCrdtDocument } from '@/lib/api/wasm'
import { PAGE_TEMPLATE_SECTIONS } from '@/lib/models/documentShapes'
import {
  newColumnId,
  newDocumentId,
  newRowId,
  newSectionId,
  type RowId,
} from '@/lib/models/ids'
import type { LinkPreview } from '@/lib/models/page/link'
import type { TableColumnConfig } from '@/lib/models/types'
import {
  serializeTableCellClipboard,
  TABLE_CELL_CLIPBOARD_MIME,
  tableCellKey,
  tableCellValue,
} from '@/lib/table/tableCells'

const server = vi.hoisted(() => ({
  requestLinkPreview: vi.fn(),
  addBlobReference: vi.fn(),
  clipboard: null as {
    text: string
    html: string
    custom: Record<string, string>
  } | null,
}))

vi.mock('@/lib/api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/client')>()),
  requestLinkPreview: server.requestLinkPreview,
}))

vi.mock('@/lib/app/core/connection.svelte', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@/lib/app/core/connection.svelte')>()
  return {
    ...actual,
    workspace: new Proxy(actual.workspace, {
      get(target, prop, receiver) {
        if (prop === 'addBlobReference') return server.addBlobReference
        return Reflect.get(target, prop, receiver)
      },
    }),
  }
})

vi.mock('@/lib/utils/clipboard', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/utils/clipboard')>()),
  readClipboardContents: vi.fn(async () => server.clipboard),
}))

const { accessState } = await import('@/lib/app/core/access.svelte')
const { blockTableConfig } = await import('./blockTables.svelte')
const { linkPreviewKey, linkPreviewPending } = await import('./linkPreviews')
const { pageDocumentState, refreshSnapshot } = await import(
  './pageDocument.svelte'
)
const { pushPageHistory } = await import('./pageHistory')
const { pageSectionsState } = await import('./pageSections.svelte')
const { routingState } = await import('@/lib/app/core/routing.svelte')
const {
  handleTableCellClick,
  handleTableCellClickCapture,
  handleTableCellEditorKeydown,
  handleTableCellKeydown,
  handleTableCellPointerDown,
  saveTableCell,
  tableCellsState,
} = await import('./tableCells.svelte')
const { tableDataState } = await import('./tableData.svelte')
const { pageUndoTimeline } = await import('@/lib/editor/undoTimeline')

const PAGE_ID = newDocumentId()
const SECTION = newSectionId()
const HREF = 'https://example.com/'
const PREVIEW: LinkPreview = { title: 'Example Domain' }

let crdt: WasmCrdtDocument | null = null
let sent: Uint8Array[] = []

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

function openTablePage(
  columns: readonly TableColumnConfig[],
  rows: ReadonlyArray<{ id: RowId; cells: Record<string, unknown> }>,
): void {
  crdt?.free()
  crdt = new WasmCrdtDocument()
  sent = []
  crdt.defineShape('page', JSON.stringify(PAGE_TEMPLATE_SECTIONS))
  crdt.insertPageBlock(0, JSON.stringify({ id: SECTION, type: 'table' }))
  crdt.addBlocks(
    JSON.stringify([
      ...columns.map((column) => ({
        block: {
          id: column.id,
          type: 'column',
          name: column.name,
          columnType: column.type,
        },
        parent: SECTION,
      })),
      ...rows.map((row) => ({
        block: { id: row.id, type: 'row', ...row.cells },
        parent: SECTION,
      })),
    ]),
  )
  routingState.selectedId = PAGE_ID
  pageDocumentState.crdt = crdt
  pageDocumentState.socket = {
    sendUpdate: (update: Uint8Array) => sent.push(update),
  } as unknown as DocumentSocket
  refreshSnapshot()
  pageSectionsState.pageSections = pageDocumentState.snapshot.blocks ?? []
  tableDataState.activeTableSectionId = SECTION
}

function cellStored(rowId: RowId, column: TableColumnConfig): unknown {
  return tableCellValue(blockTableConfig(SECTION), rowId, column.id)
}

describe('saving a link in a table cell', () => {
  beforeAll(() => initWasm())

  beforeEach(() => {
    pageUndoTimeline.clear()
    accessState.pageCanWrite = true
    tableCellsState.tableCellEdit = null
    server.requestLinkPreview.mockReset()
    server.addBlobReference.mockReset()
    server.clipboard = null
  })

  afterEach(() => {
    crdt?.free()
    crdt = null
    pageDocumentState.crdt = null
    pageDocumentState.socket = null
  })

  function linkTable(initial?: unknown) {
    const column: TableColumnConfig = {
      id: newColumnId(),
      name: 'Docs',
      type: 'url',
    }
    const row = newRowId()
    openTablePage(
      [column],
      [
        {
          id: row,
          cells: initial === undefined ? {} : { [column.id]: initial },
        },
      ],
    )
    return {
      column,
      row,
      previewKey: linkPreviewKey(PAGE_ID, tableCellKey(row, column.id)),
    }
  }
  it('stores a new href at once and its preview on the page document when the server answers', async () => {
    const answer = deferred<LinkPreview | null>()
    server.requestLinkPreview.mockReturnValue(answer.promise)
    const { column, row, previewKey } = linkTable({ type: 'url', value: null })
    const saved = { type: 'url', value: { href: HREF, display: 'preview' } }

    saveTableCell(row, column, saved, SECTION)

    expect(cellStored(row, column)).toEqual(saved)
    expect(server.requestLinkPreview).toHaveBeenCalledWith(HREF, {
      document: PAGE_ID,
    })
    expect(linkPreviewPending(previewKey)).toBe(true)

    answer.resolve(PREVIEW)
    const withPreview = {
      type: 'url',
      value: { href: HREF, display: 'preview', preview: PREVIEW },
    }
    await vi.waitFor(() => expect(cellStored(row, column)).toEqual(withPreview))
    expect(linkPreviewPending(previewKey)).toBe(false)
  })
  it('keeps the stored preview and asks for nothing when the href is the same', () => {
    const compact = {
      type: 'url',
      value: { href: HREF, display: 'compact', preview: PREVIEW },
    }
    const { column, row } = linkTable(compact)
    const preview = {
      type: 'url',
      value: { ...compact.value, display: 'preview' },
    }

    saveTableCell(row, column, preview, SECTION)

    expect(cellStored(row, column)).toEqual(preview)
    expect(server.requestLinkPreview).not.toHaveBeenCalled()
  })
  it('stores no preview once the cell holds another href', async () => {
    const answer = deferred<LinkPreview | null>()
    server.requestLinkPreview.mockReturnValue(answer.promise)
    const { column, row, previewKey } = linkTable()

    saveTableCell(row, column, { type: 'url', value: { href: HREF } }, SECTION)
    const other = { type: 'url', value: { href: 'https://other.test/' } }
    const secondAnswer = deferred<LinkPreview | null>()
    server.requestLinkPreview.mockReturnValueOnce(secondAnswer.promise)
    saveTableCell(row, column, other, SECTION)
    const writesAfterOther = sent.length

    answer.resolve(PREVIEW)
    secondAnswer.resolve(null)

    await vi.waitFor(() => expect(linkPreviewPending(previewKey)).toBe(false))
    expect(cellStored(row, column)).toEqual(other)
    expect(sent.length).toBe(writesAfterOther)
  })
  it('keeps the link without a preview when the server has none', async () => {
    server.requestLinkPreview.mockResolvedValue(null)
    const { column, row, previewKey } = linkTable()

    const before = sent.length
    saveTableCell(row, column, { type: 'url', value: { href: HREF } }, SECTION)

    await vi.waitFor(() => expect(linkPreviewPending(previewKey)).toBe(false))
    expect(cellStored(row, column)).toEqual({
      type: 'url',
      value: { href: HREF },
    })
    expect(sent.length).toBe(before + 1)
  })
  it('pastes a copied link with its preview and shares its image with the page document', async () => {
    server.addBlobReference.mockResolvedValue(undefined)
    const image = newDocumentId()
    const copied = {
      type: 'url',
      value: {
        href: HREF,
        display: 'preview',
        preview: { ...PREVIEW, image: { blob: image } },
      },
    }
    server.clipboard = {
      text: HREF,
      html: `<a href="${HREF}">Example Domain</a>`,
      custom: {
        [TABLE_CELL_CLIPBOARD_MIME]: serializeTableCellClipboard(copied),
      },
    }
    const { column, row } = linkTable({ type: 'url', value: null })

    const target = document.createElement('div')
    target.addEventListener('keydown', (event) =>
      handleTableCellKeydown(event, row, column, SECTION),
    )
    target.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'v', ctrlKey: true }),
    )

    await vi.waitFor(() => expect(cellStored(row, column)).toEqual(copied))
    expect(server.addBlobReference).toHaveBeenCalledWith(image, PAGE_ID)
    expect(server.requestLinkPreview).not.toHaveBeenCalled()
  })
})

describe('the arrow keys, clicks, and shortcuts on a cell', () => {
  beforeAll(() => initWasm())

  function firstRow(withHeaders: boolean) {
    const column: TableColumnConfig = {
      id: newColumnId(),
      name: 'Status',
      type: 'string',
    }
    const row = newRowId()
    openTablePage([column], [{ id: row, cells: {} }])
    const block = document.createElement('div')
    block.dataset.pageSection = SECTION
    const header = document.createElement('button')
    header.dataset.tableColumn = column.id
    if (withHeaders) block.append(header)
    const cell = document.createElement('div')
    cell.tabIndex = -1
    cell.dataset.tableCell = tableCellKey(row, column.id)
    cell.addEventListener('keydown', (event) =>
      handleTableCellKeydown(event, row, column, SECTION),
    )
    block.append(cell)
    document.body.append(block)
    return { header, cell }
  }

  beforeEach(() => {
    accessState.pageCanWrite = true
    tableCellsState.tableCellEdit = null
    document.body.replaceChildren()
  })

  afterEach(() => {
    crdt?.free()
    crdt = null
    pageDocumentState.crdt = null
    pageDocumentState.socket = null
  })
  it('goes up from the first row to the column header', () => {
    const { header, cell } = firstRow(true)
    cell.focus()
    cell.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowUp', cancelable: true }),
    )
    expect(document.activeElement).toBe(header)
  })
  it('leaves the block from the first row for a reader, whose header is no control', () => {
    accessState.pageCanWrite = false
    const { header, cell } = firstRow(true)
    cell.focus()
    cell.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowUp', cancelable: true }),
    )
    expect(document.activeElement).not.toBe(header)
  })
  it('forwards Ctrl+Z and Ctrl+Shift+Z on a focused table cell to page undo/redo', async () => {
    pageUndoTimeline.clear()
    const undo = vi.fn()
    const redo = vi.fn()
    pushPageHistory({ undo, redo })

    const { cell } = firstRow(true)
    cell.focus()

    const undoEvent = new KeyboardEvent('keydown', {
      key: 'z',
      ctrlKey: true,
      cancelable: true,
    })
    cell.dispatchEvent(undoEvent)
    expect(undoEvent.defaultPrevented).toBe(true)
    await vi.waitFor(() => expect(undo).toHaveBeenCalledTimes(1))

    const redoEvent = new KeyboardEvent('keydown', {
      key: 'Z',
      ctrlKey: true,
      shiftKey: true,
      cancelable: true,
    })
    cell.dispatchEvent(redoEvent)
    expect(redoEvent.defaultPrevented).toBe(true)
    await vi.waitFor(() => expect(redo).toHaveBeenCalledTimes(1))
    pageUndoTimeline.clear()
  })
  it('focuses on first click of a local table link and follows it on the second click', () => {
    const column: TableColumnConfig = {
      id: newColumnId(),
      name: 'Related',
      type: 'reference',
    }
    const row = newRowId()
    const targetDoc = newDocumentId()
    openTablePage(
      [column],
      [
        {
          id: row,
          cells: {
            [column.id]: { type: 'reference', value: { $ref: targetDoc } },
          },
        },
      ],
    )
    tableCellsState.tableCellEdit = null

    const cell = document.createElement('div')
    cell.tabIndex = 0
    cell.dataset.tableCell = tableCellKey(row, column.id)
    const link = document.createElement('a')
    link.href = `#/p/${targetDoc}`
    link.textContent = 'Target page'
    const followed = vi.fn((event: MouseEvent) => event.preventDefault())
    link.addEventListener('click', followed)
    cell.append(link)
    cell.addEventListener('pointerdown', (event) =>
      handleTableCellPointerDown(event),
    )
    cell.addEventListener(
      'click',
      (event) =>
        handleTableCellClickCapture(event, row, column, false, SECTION),
      true,
    )
    cell.addEventListener('click', (event) =>
      handleTableCellClick(event, row, column, false, false, SECTION),
    )
    cell.addEventListener('keydown', (event) =>
      handleTableCellKeydown(event, row, column, SECTION),
    )
    document.body.append(cell)
    link.dispatchEvent(
      new PointerEvent('pointerdown', {
        bubbles: true,
        button: 0,
        pointerType: 'mouse',
      }),
    )
    link.dispatchEvent(
      new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }),
    )
    expect(document.activeElement).toBe(cell)
    expect(followed).not.toHaveBeenCalled()
    expect(tableCellsState.tableCellEdit).toBeNull()
    link.dispatchEvent(
      new PointerEvent('pointerdown', {
        bubbles: true,
        button: 0,
        pointerType: 'mouse',
      }),
    )
    link.dispatchEvent(
      new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }),
    )
    expect(followed).toHaveBeenCalledTimes(1)
    expect(tableCellsState.tableCellEdit).toBeNull()
    cell.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'F2', cancelable: true }),
    )
    expect(tableCellsState.tableCellEdit).toEqual({
      sectionId: SECTION,
      rowRef: row,
      columnId: column.id,
    })
    tableCellsState.tableCellEdit = null
  })
  it('advances out of a list cell editor in one Tab or Shift+Tab press', () => {
    const colA: TableColumnConfig = {
      id: newColumnId(),
      name: 'Name',
      type: 'string',
    }
    const colTags: TableColumnConfig = {
      id: newColumnId(),
      name: 'Tags',
      type: 'list',
    }
    const colNext: TableColumnConfig = {
      id: newColumnId(),
      name: 'Notes',
      type: 'string',
    }
    const row = newRowId()
    openTablePage([colA, colTags, colNext], [{ id: row, cells: {} }])
    tableCellsState.tableCellEdit = {
      sectionId: SECTION,
      rowRef: row,
      columnId: colTags.id,
    }

    const block = document.createElement('div')
    block.dataset.pageSection = SECTION
    const cellA = document.createElement('div')
    cellA.tabIndex = 0
    cellA.dataset.tableCell = tableCellKey(row, colA.id)
    const cellNext = document.createElement('div')
    cellNext.tabIndex = 0
    cellNext.dataset.tableCell = tableCellKey(row, colNext.id)
    const editor = document.createElement('div')
    editor.className = 'table-cell-editor'
    const listEditor = document.createElement('div')
    listEditor.className = 'list-editor'
    const chipInput = document.createElement('input')
    const addBtn = document.createElement('button')
    const typeSelect = document.createElement('select')
    listEditor.append(chipInput, addBtn, typeSelect)
    editor.append(listEditor)
    block.append(cellA, editor, cellNext)
    document.body.append(block)

    chipInput.focus()
    const tabForward = new KeyboardEvent('keydown', {
      key: 'Tab',
      cancelable: true,
    })
    Object.defineProperty(tabForward, 'currentTarget', { value: editor })
    handleTableCellEditorKeydown(tabForward, row, colTags, SECTION)
    expect(tabForward.defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(cellNext)

    tableCellsState.tableCellEdit = {
      sectionId: SECTION,
      rowRef: row,
      columnId: colTags.id,
    }
    chipInput.focus()
    const tabBackward = new KeyboardEvent('keydown', {
      key: 'Tab',
      shiftKey: true,
      cancelable: true,
    })
    Object.defineProperty(tabBackward, 'currentTarget', { value: editor })
    handleTableCellEditorKeydown(tabBackward, row, colTags, SECTION)
    expect(tabBackward.defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(cellA)
  })
  it('creates a new row above the current row on Ctrl+Enter and Cmd+Enter from a focused cell or active cell editor', () => {
    const colA: TableColumnConfig = {
      id: newColumnId(),
      name: 'Name',
      type: 'string',
    }
    const row1 = newRowId()
    const row2 = newRowId()
    openTablePage([colA], [{ id: row1, cells: {} }, { id: row2, cells: {} }])

    const cell = document.createElement('div')
    cell.tabIndex = 0
    document.body.append(cell)

    const cellCtrlEnter = new KeyboardEvent('keydown', {
      key: 'Enter',
      ctrlKey: true,
      cancelable: true,
    })
    Object.defineProperty(cellCtrlEnter, 'target', { value: cell })
    Object.defineProperty(cellCtrlEnter, 'currentTarget', { value: cell })
    handleTableCellKeydown(cellCtrlEnter, row2, colA, SECTION, cell)
    expect(cellCtrlEnter.defaultPrevented).toBe(true)
    const afterCell = blockTableConfig(SECTION).rows.map((entry) => entry.id)
    expect(afterCell).toHaveLength(3)
    expect(afterCell[0]).toBe(row1)
    expect(afterCell[2]).toBe(row2)
    const insertedAboveRow2 = afterCell[1]

    tableCellsState.tableCellEdit = {
      sectionId: SECTION,
      rowRef: row2,
      columnId: colA.id,
    }
    const editor = document.createElement('div')
    editor.className = 'table-cell-editor'
    const input = document.createElement('input')
    editor.append(input)
    document.body.append(editor)
    input.focus()

    const editorMetaEnter = new KeyboardEvent('keydown', {
      key: 'Enter',
      metaKey: true,
      cancelable: true,
    })
    Object.defineProperty(editorMetaEnter, 'currentTarget', { value: editor })
    handleTableCellEditorKeydown(editorMetaEnter, row2, colA, SECTION)
    expect(editorMetaEnter.defaultPrevented).toBe(true)
    expect(tableCellsState.tableCellEdit).toBeNull()
    const afterEditor = blockTableConfig(SECTION).rows.map((entry) => entry.id)
    expect(afterEditor).toHaveLength(4)
    expect(afterEditor[0]).toBe(row1)
    expect(afterEditor[1]).toBe(insertedAboveRow2)
    expect(afterEditor[3]).toBe(row2)

    accessState.pageCanWrite = false
    const readOnlyEnter = new KeyboardEvent('keydown', {
      key: 'Enter',
      ctrlKey: true,
      cancelable: true,
    })
    Object.defineProperty(readOnlyEnter, 'target', { value: cell })
    Object.defineProperty(readOnlyEnter, 'currentTarget', { value: cell })
    handleTableCellKeydown(readOnlyEnter, row2, colA, SECTION, cell)
    expect(readOnlyEnter.defaultPrevented).toBe(false)
    expect(blockTableConfig(SECTION).rows).toHaveLength(4)
    cell.remove()
    editor.remove()
  })

  it('closes an open cell editor without reopening when clicking back into the cell', () => {
    const colA: TableColumnConfig = {
      id: newColumnId(),
      name: 'Name',
      type: 'string',
    }
    const row = newRowId()
    openTablePage([colA], [{ id: row, cells: {} }])
    tableCellsState.tableCellEdit = {
      sectionId: SECTION,
      rowRef: row,
      columnId: colA.id,
    }

    const cell = document.createElement('div')
    cell.className = 'table-cell is-editing'
    cell.tabIndex = -1
    const editor = document.createElement('div')
    editor.className = 'table-cell-editor'
    const input = document.createElement('input')
    editor.append(input)
    cell.append(editor)
    document.body.append(cell)
    input.focus()

    const down = new PointerEvent('pointerdown', {
      bubbles: true,
      button: 0,
      pointerType: 'mouse',
    })
    Object.defineProperty(down, 'target', { value: cell })
    Object.defineProperty(down, 'currentTarget', { value: cell })
    handleTableCellPointerDown(down, cell)

    tableCellsState.tableCellEdit = null
    cell.classList.remove('is-editing')
    cell.tabIndex = 0

    const click = new MouseEvent('click', { bubbles: true, cancelable: true })
    Object.defineProperty(click, 'target', { value: cell })
    Object.defineProperty(click, 'currentTarget', { value: cell })
    handleTableCellClick(click, row, colA, false, false, SECTION, cell)

    expect(tableCellsState.tableCellEdit).toBeNull()
    expect(document.activeElement).toBe(cell)
    cell.remove()
  })
})
