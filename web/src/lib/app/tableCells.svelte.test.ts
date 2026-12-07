import { beforeEach, describe, expect, it, vi } from 'vitest'
import { type DocumentId, newColumnId, newDocumentId } from '@/lib/models/ids'
import type { LinkPreview } from '@/lib/models/link'
import type {
  TableCellConfig,
  TableColumnConfig,
  TableSectionConfig,
} from '@/lib/models/types'
import {
  serializeTableCellClipboard,
  TABLE_CELL_CLIPBOARD_MIME,
  tableCellKey,
} from '@/lib/table/tableCells'

/*
 * Requirements: a table cell saved with a `url` value whose `href` is new is
 * stored without a preview at once; its preview is asked for with the row's
 * page as the document and stored only while the cell still holds that
 * `href`; saving the same `href` keeps the stored preview and asks for
 * nothing (FR-PROP-068). A link pasted into a cell keeps its display and
 * preview, and the row's page becomes a referrer of the preview's image
 * (FR-PROP-070).
 */

const table = vi.hoisted(() => ({
  state: {
    tableSection: null as {
      id: string
      type: 'table'
      table: TableSectionConfig
    } | null,
    tableConfig: { columns: [], rows: [], cells: {} } as TableSectionConfig,
    tableDocValues: {} as Record<string, Record<string, unknown>>,
    tableDocRedacted: {} as Record<string, boolean>,
  },
}))

// The row pages the cells read and write, by id.
const stored = vi.hoisted(() => ({
  documents: new Map<string, Record<string, unknown>>(),
  writes: [] as Array<{ id: string; path: string; value: unknown }>,
}))

const server = vi.hoisted(() => ({
  requestLinkPreview: vi.fn(),
  addBlobReference: vi.fn(),
  clipboard: null as {
    text: string
    html: string
    custom: Record<string, string>
  } | null,
}))

// The table store is mocked whole: `tableData.svelte` and `tableCells.svelte`
// import each other (see cellSetup.svelte.test.ts).
vi.mock('./tableData.svelte', () => ({
  tableDataState: table.state,
  saveTableConfig: vi.fn(async () => true),
  stopTableSubscriptions: vi.fn(),
  syncTableData: vi.fn(),
  stopTableDataOnPageChange: vi.fn(),
}))

vi.mock('@/lib/api/documentSockets', () => ({
  withDocumentSocket: vi.fn(
    async (
      id: string,
      action: (
        document: {
          getSection: (name: string) => string
          setProperty: (path: string, json: string) => Uint8Array
          readsPropertiesById: () => boolean
        },
        socket: { sendUpdate: (update: Uint8Array) => void },
      ) => void,
    ) => {
      const properties = stored.documents.get(id) ?? {}
      action(
        {
          getSection: () => JSON.stringify(properties),
          setProperty: (path, json) => {
            const value: unknown = JSON.parse(json)
            properties[path] = value
            stored.writes.push({ id, path, value })
            return new Uint8Array([1])
          },
          // A row's page is written by name (DR-0068 6a-3b).
          readsPropertiesById: () => false,
        },
        { sendUpdate: vi.fn() },
      )
      stored.documents.set(id, properties)
    },
  ),
}))

// Only the server's answers are faked; the preview logic is the real one.
vi.mock('@/lib/api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/client')>()),
  requestLinkPreview: server.requestLinkPreview,
  addBlobReference: server.addBlobReference,
}))

vi.mock('@/lib/utils/clipboard', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/utils/clipboard')>()),
  readClipboardContents: vi.fn(async () => server.clipboard),
}))

const {
  handleTableCellClick,
  handleTableCellClickCapture,
  handleTableCellEditorKeydown,
  handleTableCellKeydown,
  handleTableCellPointerDown,
  storeTableCell,
  tableCellsState,
} = await import('./tableCells.svelte')
const { linkPreviewKey, linkPreviewPending } = await import(
  './linkPreviews.svelte'
)
const { accessState } = await import('./access.svelte')
const { pushPageHistory } = await import('./pageHistory')
const { pageUndoTimeline } = await import('@/lib/editor/undoTimeline')

const HREF = 'https://example.com/'
const PREVIEW: LinkPreview = { title: 'Example Domain' }

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

/** A row page holding `value` for `Docs`, and the cell that reads it. */
function linkRow(value?: unknown): { row: DocumentId; cell: TableCellConfig } {
  const row = newDocumentId()
  const properties: Record<string, unknown> = { title: '' }
  if (value !== undefined) properties.Docs = value
  stored.documents.set(row, properties)
  table.state.tableDocValues = {
    ...table.state.tableDocValues,
    [row]: { ...properties },
  }
  return { row, cell: { $ref: row, path: 'Docs' } }
}

function docs(row: DocumentId): unknown {
  return stored.documents.get(row)?.Docs
}

describe('saving a link in a table cell', () => {
  beforeEach(() => {
    accessState.pageCanWrite = true
    table.state.tableDocValues = {}
    stored.documents.clear()
    stored.writes = []
    server.requestLinkPreview.mockReset()
    server.addBlobReference.mockReset()
    server.clipboard = null
  })

  // FR-PROP-068
  it('stores a new href at once and its preview when the server answers', async () => {
    const answer = deferred<LinkPreview | null>()
    server.requestLinkPreview.mockReturnValue(answer.promise)
    const { row, cell } = linkRow({ type: 'url', value: null })
    const saved = { type: 'url', value: { href: HREF, display: 'preview' } }

    await storeTableCell(cell, saved)

    expect(docs(row)).toEqual(saved)
    expect(server.requestLinkPreview).toHaveBeenCalledWith(HREF, {
      document: row,
    })
    expect(linkPreviewPending(linkPreviewKey(row, 'Docs'))).toBe(true)

    answer.resolve(PREVIEW)
    const withPreview = {
      type: 'url',
      value: { href: HREF, display: 'preview', preview: PREVIEW },
    }
    await vi.waitFor(() => expect(docs(row)).toEqual(withPreview))
    expect(table.state.tableDocValues[row]?.Docs).toEqual(withPreview)
    expect(linkPreviewPending(linkPreviewKey(row, 'Docs'))).toBe(false)
  })

  // FR-PROP-068
  it('keeps the stored preview and asks for nothing when the href is the same', async () => {
    const compact = {
      type: 'url',
      value: { href: HREF, display: 'compact', preview: PREVIEW },
    }
    const { row, cell } = linkRow(compact)
    const preview = {
      type: 'url',
      value: { ...compact.value, display: 'preview' },
    }

    await storeTableCell(cell, preview)

    expect(docs(row)).toEqual(preview)
    expect(server.requestLinkPreview).not.toHaveBeenCalled()
  })

  // FR-PROP-068
  it('stores no preview once the cell holds another href', async () => {
    const answer = deferred<LinkPreview | null>()
    server.requestLinkPreview.mockReturnValue(answer.promise)
    const { row, cell } = linkRow()

    await storeTableCell(cell, { type: 'url', value: { href: HREF } })
    const other = { type: 'url', value: { href: 'https://other.test/' } }
    stored.documents.set(row, { title: '', Docs: other })
    answer.resolve(PREVIEW)

    await vi.waitFor(() =>
      expect(linkPreviewPending(linkPreviewKey(row, 'Docs'))).toBe(false),
    )
    expect(docs(row)).toEqual(other)
    expect(stored.writes.filter((write) => write.id === row)).toHaveLength(1)
  })

  // FR-PROP-068, FR-LINK-004
  it('keeps the link without a preview when the server has none', async () => {
    server.requestLinkPreview.mockResolvedValue(null)
    const { row, cell } = linkRow()

    await storeTableCell(cell, { type: 'url', value: { href: HREF } })

    await vi.waitFor(() =>
      expect(linkPreviewPending(linkPreviewKey(row, 'Docs'))).toBe(false),
    )
    expect(docs(row)).toEqual({ type: 'url', value: { href: HREF } })
    expect(stored.writes).toHaveLength(1)
  })

  // FR-PROP-070
  it('pastes a copied link with its preview and shares its image with the row page', async () => {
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
      custom: { [TABLE_CELL_CLIPBOARD_MIME]: serializeTableCellClipboard(copied) },
    }
    const { row, cell } = linkRow({ type: 'url', value: null })
    const column: TableColumnConfig = {
      id: newColumnId(),
      name: 'Docs',
      type: 'url',
    }
    table.state.tableConfig = {
      columns: [column],
      rows: [{ $ref: row }],
      cells: { [tableCellKey(row, column.id)]: cell },
    }

    const target = document.createElement('div')
    target.addEventListener('keydown', (event) =>
      handleTableCellKeydown(event, row, column),
    )
    target.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'v', ctrlKey: true }),
    )

    await vi.waitFor(() => expect(docs(row)).toEqual(copied))
    expect(server.addBlobReference).toHaveBeenCalledWith(image, row)
    // The pasted link came with its preview, so none is asked for.
    expect(server.requestLinkPreview).not.toHaveBeenCalled()
  })
})

describe('the arrow keys on a cell', () => {
  const SECTION = 'table-block'

  /** A one-row table block with its header controls, as a writer sees it. */
  function firstRow(withHeaders: boolean) {
    const column: TableColumnConfig = {
      id: newColumnId(),
      name: 'Status',
      type: 'string',
    }
    const row = newDocumentId()
    const config: TableSectionConfig = {
      columns: [column],
      rows: [{ $ref: row }],
      cells: {},
    }
    table.state.tableConfig = config
    table.state.tableSection = { id: SECTION, type: 'table', table: config }
    const block = document.createElement('div')
    block.dataset.pageSection = SECTION
    const header = document.createElement('button')
    header.dataset.tableColumn = column.id
    if (withHeaders) block.append(header)
    const cell = document.createElement('div')
    cell.tabIndex = -1
    cell.dataset.tableCell = tableCellKey(row, column.id)
    cell.addEventListener('keydown', (event) =>
      handleTableCellKeydown(event, row, column),
    )
    block.append(cell)
    document.body.append(block)
    return { header, cell }
  }

  beforeEach(() => {
    accessState.pageCanWrite = true
    document.body.replaceChildren()
  })

  // FR-TABLE-088
  it('goes up from the first row to the column header', () => {
    const { header, cell } = firstRow(true)
    cell.focus()
    cell.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowUp', cancelable: true }),
    )
    expect(document.activeElement).toBe(header)
  })

  // FR-TABLE-088, FR-TABLE-055
  it('leaves the block from the first row for a reader, whose header is no control', () => {
    accessState.pageCanWrite = false
    // Even a header control left in the page is passed over.
    const { header, cell } = firstRow(true)
    cell.focus()
    cell.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowUp', cancelable: true }),
    )
    expect(document.activeElement).not.toBe(header)
  })

  // FR-TABLE-093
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

  // FR-TABLE-092
  it('focuses on first click of a local table link and follows it on the second click', () => {
    const column: TableColumnConfig = {
      id: newColumnId(),
      name: 'Related',
      type: 'reference',
    }
    const row = newDocumentId()
    const targetDoc = newDocumentId()
    const config: TableSectionConfig = {
      columns: [column],
      rows: [{ $ref: row }],
      cells: {
        [tableCellKey(row, column.id)]: { $ref: row, path: 'Related' },
      },
    }
    table.state.tableConfig = config
    table.state.tableSection = { id: SECTION, type: 'table', table: config }
    table.state.tableDocValues = {
      [row]: { Related: { type: 'reference', value: { $ref: targetDoc } } },
    }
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
      (event) => handleTableCellClickCapture(event, row, column, false),
      true,
    )
    cell.addEventListener('click', (event) =>
      handleTableCellClick(event, row, column, false),
    )
    cell.addEventListener('keydown', (event) =>
      handleTableCellKeydown(event, row, column),
    )
    document.body.append(cell)

    // 1st click on the link: focuses the cell without following the link.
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

    // 2nd click on the link while focused: follows the link, does not edit.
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

    // Pressing F2 on the focused cell opens inline editing.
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

  // FR-TABLE-098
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
    const row = newDocumentId()
    const config: TableSectionConfig = {
      columns: [colA, colTags, colNext],
      rows: [{ $ref: row }],
      cells: {},
    }
    table.state.tableConfig = config
    table.state.tableSection = { id: SECTION, type: 'table', table: config }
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
    handleTableCellEditorKeydown(tabForward, row, colTags)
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
    handleTableCellEditorKeydown(tabBackward, row, colTags)
    expect(tabBackward.defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(cellA)
  })
})
