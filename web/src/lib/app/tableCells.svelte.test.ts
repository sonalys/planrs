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

const { handleTableCellKeydown, storeTableCell } = await import(
  './tableCells.svelte'
)
const { linkPreviewKey, linkPreviewPending } = await import(
  './linkPreviews.svelte'
)
const { accessState } = await import('./access.svelte')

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
})
