import { flushSync } from 'svelte'
import type { SvelteMap } from 'svelte/reactivity'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import * as Y from 'yjs'
import type { DocumentSocket } from '@/lib/api/socket'
import {
  initWasm,
  parseSnapshot,
  readBlock,
  readBlocksInside,
  WasmCrdtDocument,
} from '@/lib/api/wasm'
import { shownBlocksInsideBlock } from '@/lib/collab/blocksInside'
import { REMOTE_ORIGIN, shownPageBlocks } from '@/lib/collab/pageBlocks'
import {
  pageSectionsFromClipboard,
  parsePageClipboard,
  serializePageClipboard,
} from '@/lib/editor/pageClipboard'
import { canvasTableCopy } from '@/lib/models/canvas/canvasBlock'
import { PAGE_TEMPLATE_SECTIONS } from '@/lib/models/documentShapes'
import {
  type CanvasObjectId,
  type ColumnId,
  type DocumentId,
  newCanvasObjectId,
  newColumnId,
  newDocumentId,
  newRowId,
  newSectionId,
  type RowId,
} from '@/lib/models/ids'
import { newTableBlocks, tableFromBlocks } from '@/lib/models/page/tableView'
import type { PageSectionEntry } from '@/lib/models/types'
import { tableColumnTypeChangeChoices } from '@/lib/table/tableCells'

/*
 * Requirements (DR-0060 stage 3): every local table holds its columns as
 * `column` blocks and its rows as plain `row` blocks inside the `table` block
 * in the page document (FR-TABLE-100), creating zero separate row documents.
 * Concurrent cell, row, and column edits merge across devices (FR-TABLE-101);
 * row/column deletes win and column deletes atomically clear sibling row cells
 * with single-step undo restoring both (FR-TABLE-102); every mutation and
 * whole-table removal records one atomic update and one page history step
 * (FR-TABLE-103); rows are plain blocks with reference-typed cells handling
 * cross-page links and redaction (FR-TABLE-104, FR-TABLE-108); column type
 * conversion runs synchronously in one update (FR-TABLE-105); legacy
 * `block.table` is unread (FR-TABLE-106); foreign children and malformed fields
 * are tolerated (FR-TABLE-107); clipboard copy/paste creates independent plain
 * blocks (FR-TABLE-109); viewed tables update live read-only from the viewed
 * page stream (FR-SECTION-133); canvas table objects behave symmetrically
 * (FR-CANVAS-219–223); and 100x10 mixed-type tables read and edit cleanly with
 * proportional updates (NFR-RELIABILITY-042).
 */

const made = vi.hoisted(() => ({ local: 0, batches: 0 }))

vi.mock('@/lib/api/replicas', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/replicas')>()),
  createLocalDocument: () => {
    made.local += 1
    return new Promise(() => {})
  },
}))

const viewedPages = vi.hoisted(() => ({
  docs: new Map<DocumentId, Y.Doc>(),
  revisions: null as SvelteMap<DocumentId, number> | null,
}))

vi.mock('./viewSources.svelte', async () => {
  const { SvelteMap } = await import('svelte/reactivity')
  const revisions = new SvelteMap<DocumentId, number>()
  viewedPages.revisions = revisions
  return {
    retainViewSource: () => () => {},
    viewSourceState: () => null,
    viewSourceSectionContent: () => null,
    viewSourceBlock: (pageId: DocumentId, blockId: string) => {
      revisions.get(pageId)
      const doc = viewedPages.docs.get(pageId)
      if (!doc) return null
      return (
        (shownPageBlocks(doc).find((block) => block.id === blockId) as
          | PageSectionEntry
          | undefined) ?? null
      )
    },
    viewSourceBlocksInside: (pageId: DocumentId, blockId: string) => {
      revisions.get(pageId)
      const doc = viewedPages.docs.get(pageId)
      return doc ? shownBlocksInsideBlock(doc, blockId) : []
    },
  }
})

const { pageDocumentState, refreshSnapshot } = await import(
  './pageDocument.svelte'
)
const { routingState } = await import('@/lib/app/core/routing.svelte')
const { accessState } = await import('@/lib/app/core/access.svelte')
const {
  addTableColumnBlock,
  addTableRowBlock,
  blockTableConfig,
  blockTableForSection,
  moveTableColumnBlock,
  moveTableRowBlock,
  removeTableColumnBlock,
  removeTableRowBlock,
  setTableCellField,
  updateTableColumnBlock,
} = await import('./blockTables.svelte')
const { stepPageHistory } = await import('./pageHistory')
const { removeBlockAtEnd } = await import('./pageSections.svelte')
const { clearNotices, noticesState } = await import('@/lib/app/core/notices.svelte')
const { tableDataState } = await import('./tableData.svelte')
const { documentsState } = await import('@/lib/app/core/documents.svelte')
const { workspace } = await import('@/lib/app/core/connection.svelte')

interface Copy {
  document: WasmCrdtDocument
  sent: Uint8Array[]
  socket: DocumentSocket
}

let page: DocumentId
let tableId: string

function copyOf(document: WasmCrdtDocument): Copy {
  const sent: Uint8Array[] = []
  return {
    document,
    sent,
    socket: {
      sendUpdate: (update: Uint8Array) => sent.push(update),
    } as unknown as DocumentSocket,
  }
}

function open(copy: Copy): void {
  routingState.selectedId = page
  pageDocumentState.crdt = copy.document
  pageDocumentState.socket = copy.socket
  pageDocumentState.collabDoc = null
  refreshSnapshot()
}

/** Attach a live JS Y.Doc replica synced with `copy` (as `pageCollab.svelte.ts` does). */
function attachCollabDoc(copy: Copy): Y.Doc {
  const doc = new Y.Doc()
  Y.applyUpdate(doc, copy.document.encodeState(), REMOTE_ORIGIN)
  doc.on('update', (update: Uint8Array, origin: unknown) => {
    if (origin === REMOTE_ORIGIN) return
    copy.document.mergeTrustedUpdate(update)
    copy.socket.sendUpdate(update)
    refreshSnapshot()
  })
  pageDocumentState.collabDoc = doc
  return doc
}

function secondCopy(copy: Copy): Copy {
  const document = new WasmCrdtDocument()
  document.loadSnapshot(copy.document.encodeState())
  return copyOf(document)
}

function exchange(first: Copy, second: Copy): void {
  const fromFirst = first.sent.splice(0)
  const fromSecond = second.sent.splice(0)
  for (const update of fromSecond) first.document.applyUpdate(update)
  for (const update of fromFirst) second.document.applyUpdate(update)
}

function tablePage(options?: {
  columns?: Array<{ id: ColumnId; name: string; type: string }>
  rows?: Array<{ id: RowId; cells?: Record<string, unknown> }>
}): { copy: Copy; col1: ColumnId; col2: ColumnId; row1: RowId; row2: RowId } {
  const col1 = options?.columns?.[0]?.id ?? newColumnId()
  const col2 = options?.columns?.[1]?.id ?? newColumnId()
  const row1 = options?.rows?.[0]?.id ?? newRowId()
  const row2 = options?.rows?.[1]?.id ?? newRowId()
  const cols = options?.columns ?? [
    { id: col1, name: 'Name', type: 'string' },
    { id: col2, name: 'Points', type: 'integer' },
  ]
  const rows = options?.rows ?? [
    {
      id: row1,
      cells: {
        [col1]: { type: 'string', value: 'Alpha' },
        [col2]: { type: 'integer', value: 1 },
      },
    },
    {
      id: row2,
      cells: {
        [col1]: { type: 'string', value: 'Beta' },
        [col2]: { type: 'integer', value: 2 },
      },
    },
  ]

  const document = new WasmCrdtDocument()
  document.defineShape('page', JSON.stringify(PAGE_TEMPLATE_SECTIONS))
  document.insertPageBlock(0, JSON.stringify({ id: tableId, type: 'table' }))
  document.addBlocks(
    JSON.stringify([
      ...cols.map((col) => ({
        block: { id: col.id, type: 'column', name: col.name, columnType: col.type },
        parent: tableId,
      })),
      ...rows.map((row) => ({
        block: { id: row.id, type: 'row', ...(row.cells ?? {}) },
        parent: tableId,
      })),
    ]),
  )
  const copy = copyOf(document)
  open(copy)
  return { copy, col1, col2, row1, row2 }
}

function syncViewedDoc(pageId: DocumentId, source: WasmCrdtDocument): void {
  let doc = viewedPages.docs.get(pageId)
  if (!doc) {
    doc = new Y.Doc()
    viewedPages.docs.set(pageId, doc)
  }
  Y.applyUpdate(doc, source.encodeState(), REMOTE_ORIGIN)
  viewedPages.revisions?.set(pageId, (viewedPages.revisions.get(pageId) ?? 0) + 1)
  flushSync()
}

beforeAll(() => initWasm())

beforeEach(() => {
  page = newDocumentId()
  tableId = newSectionId()
  made.local = 0
  made.batches = 0
  accessState.pageCanWrite = true
  accessState.pageSchemaBlocked = false
  accessState.accessControl = null
  tableDataState.tableDocValues = {}
  documentsState.documents = []
  viewedPages.docs.clear()
  viewedPages.revisions?.clear()
  clearNotices()
})

describe('local tables stored as page blocks', () => {
  // FR-TABLE-100
  it('stores columns and plain rows inside the table block with zero row documents and inserts new tables atomically', () => {
    const batch = vi.spyOn(workspace, 'applyDocumentBatch')
    const document = new WasmCrdtDocument()
    document.defineShape('page', JSON.stringify(PAGE_TEMPLATE_SECTIONS))
    const copy = copyOf(document)
    open(copy)

    const { columnId, rowId, inside } = newTableBlocks(tableId)
    const update = document.addBlocks(
      JSON.stringify([
        { block: { id: tableId, type: 'table' }, parent: null, before: null },
        ...inside.map((entry) => ({
          block: entry.block,
          parent: entry.parent ?? null,
          before: entry.before ?? null,
        })),
      ]),
    )
    copy.socket.sendUpdate(update)
    refreshSnapshot()

    expect(copy.sent).toHaveLength(1)
    expect(blockTableConfig(tableId)).toEqual({
      columns: [{ id: columnId, name: 'Name', type: 'string' }],
      rows: [{ id: rowId, cells: {} }],
    })

    const extraRow = newRowId()
    const write = addTableRowBlock(tableId, extraRow)
    expect(write.sent).toBe(true)
    expect(copy.sent).toHaveLength(2)
    expect(blockTableConfig(tableId).rows.map((row) => row.id)).toEqual([
      rowId,
      extraRow,
    ])
    expect(made).toEqual({ local: 0, batches: 0 })
    expect(batch).not.toHaveBeenCalled()
    batch.mockRestore()
  })

  // FR-TABLE-101
  it('merges concurrent cell, row, and column edits across two devices', () => {
    const { copy: first, col1, col2, row1, row2 } = tablePage()
    const second = secondCopy(first)
    const col3 = newColumnId()
    const row3 = newRowId()

    // Device 1 edits row1/col1, renames col2, adds row3, and reorders rows.
    setTableCellField(tableId, row1, col1, { type: 'string', value: 'Alpha-1' })
    updateTableColumnBlock(tableId, col2, {
      name: 'Score',
      type: 'integer',
      change: null,
    })
    addTableRowBlock(tableId, row3)
    moveTableRowBlock(tableId, row2, row1)

    // Device 2 concurrently edits row1/col2, retypes col2, and adds col3.
    open(second)
    setTableCellField(tableId, row1, col2, { type: 'float', value: 9.5 })
    updateTableColumnBlock(tableId, col2, {
      name: 'Points',
      type: 'float',
      change: null,
    })
    addTableColumnBlock(tableId, { id: col3, name: 'Done', type: 'boolean' })

    exchange(first, second)

    const mergedFirst = tableFromBlocks(readBlocksInside(first.document, tableId))
    const mergedSecond = tableFromBlocks(readBlocksInside(second.document, tableId))
    expect(mergedSecond).toEqual(mergedFirst)
    expect(mergedFirst.columns.map((column) => [column.id, column.name, column.type])).toEqual([
      [col1, 'Name', 'string'],
      [col2, 'Score', 'float'],
      [col3, 'Done', 'boolean'],
    ])
    expect(mergedFirst.rows.map((row) => row.id)).toEqual([row2, row1, row3])
    const mergedRow1 = mergedFirst.rows.find((row) => row.id === row1)
    expect(mergedRow1?.cells[col1]).toEqual({ type: 'string', value: 'Alpha-1' })
    expect(mergedRow1?.cells[col2]).toEqual({ type: 'float', value: 9.5 })
  })

  // FR-TABLE-102
  it('keeps deleted rows and columns deleted under concurrent edits, cleans sibling row cells atomically, and restores both on undo', async () => {
    const { copy: first, col1, col2, row1, row2 } = tablePage()
    const second = secondCopy(first)

    // Device 1 removes row2 and col2.
    const rowDelete = removeTableRowBlock(tableId, row2)
    expect(rowDelete.sent).toBe(true)
    const colDelete = removeTableColumnBlock(tableId, col2)
    expect(colDelete.sent).toBe(true)
    expect(readBlock(first.document, row1)?.[col2]).toBeUndefined()

    // Device 2 concurrently edits row2 and col2 and writes into col2 on row1.
    open(second)
    setTableCellField(tableId, row2, col1, { type: 'string', value: 'Stale' })
    moveTableRowBlock(tableId, row2, row1)
    setTableCellField(tableId, row1, col2, { type: 'integer', value: 99 })
    updateTableColumnBlock(tableId, col2, {
      name: 'Renamed',
      type: 'integer',
      change: null,
    })

    exchange(first, second)
    expect(readBlocksInside(second.document, tableId)).toEqual(
      readBlocksInside(first.document, tableId),
    )
    const converged = tableFromBlocks(readBlocksInside(first.document, tableId))
    expect(converged.columns).toEqual([
      { id: col1, name: 'Name', type: 'string' },
    ])
    expect(converged.rows.map((row) => row.id)).toEqual([row1])
    expect(converged.rows[0]?.cells[col1]).toEqual({
      type: 'string',
      value: 'Alpha',
    })

    // On a clean copy, deleting col2 clears both rows' cells in one update and
    // a single undo restores the column AND every cleared cell value.
    const solo = tablePage()
    solo.copy.sent.splice(0)
    removeTableColumnBlock(tableId, solo.col2)
    expect(solo.copy.sent).toHaveLength(1)
    expect(blockTableConfig(tableId).columns.map((c) => c.id)).toEqual([solo.col1])
    expect(readBlock(solo.copy.document, solo.row1)?.[solo.col2]).toBeUndefined()
    expect(readBlock(solo.copy.document, solo.row2)?.[solo.col2]).toBeUndefined()

    await stepPageHistory('undo')
    expect(solo.copy.sent).toHaveLength(2)
    expect(blockTableConfig(tableId)).toEqual({
      columns: [
        { id: solo.col1, name: 'Name', type: 'string' },
        { id: solo.col2, name: 'Points', type: 'integer' },
      ],
      rows: [
        {
          id: solo.row1,
          cells: {
            [solo.col1]: { type: 'string', value: 'Alpha' },
            [solo.col2]: { type: 'integer', value: 1 },
          },
        },
        {
          id: solo.row2,
          cells: {
            [solo.col1]: { type: 'string', value: 'Beta' },
            [solo.col2]: { type: 'integer', value: 2 },
          },
        },
      ],
    })
  })

  // FR-TABLE-103
  it('records one page history step per table mutation and restores a removed table subtree without reverting concurrent edits', async () => {
    const { copy, col1, col2, row1, row2 } = tablePage()
    const col3 = newColumnId()
    const row3 = newRowId()

    addTableColumnBlock(tableId, { id: col3, name: 'Notes', type: 'string' })
    moveTableColumnBlock(tableId, col3, col1)
    addTableRowBlock(tableId, row3)
    setTableCellField(tableId, row3, col1, { type: 'string', value: 'Gamma' })
    moveTableRowBlock(tableId, row3, row1)
    removeTableRowBlock(tableId, row2)

    expect(blockTableConfig(tableId).columns.map((c) => c.id)).toEqual([col3, col1, col2])
    expect(blockTableConfig(tableId).rows.map((r) => r.id)).toEqual([row3, row1])

    // Undo each step back to the original state.
    await stepPageHistory('undo') // restore row2
    expect(blockTableConfig(tableId).rows.map((r) => r.id)).toEqual([row3, row1, row2])
    await stepPageHistory('undo') // move row3 back
    expect(blockTableConfig(tableId).rows.map((r) => r.id)).toEqual([row1, row2, row3])
    await stepPageHistory('undo') // revert Gamma cell edit
    expect(blockTableConfig(tableId).rows[2]?.cells[col1]).toBeUndefined()
    await stepPageHistory('undo') // remove row3
    expect(blockTableConfig(tableId).rows.map((r) => r.id)).toEqual([row1, row2])
    await stepPageHistory('undo') // move col3 back
    expect(blockTableConfig(tableId).columns.map((c) => c.id)).toEqual([col1, col2, col3])
    await stepPageHistory('undo') // remove col3
    expect(blockTableConfig(tableId).columns.map((c) => c.id)).toEqual([col1, col2])

    // Removing the entire table block via `removeBlockAtEnd` and undoing brings
    // back every column, row, and cell while keeping another device's text block.
    const introId = newSectionId()
    copy.document.insertPageBlock(
      0,
      JSON.stringify({ id: introId, type: 'text', value: '<p>Intro</p>' }),
    )
    refreshSnapshot()
    const collab = attachCollabDoc(copy)
    const peer = secondCopy(copy)
    const peerTextId = newSectionId()
    const peerUpdate = peer.document.insertPageBlock(
      2,
      JSON.stringify({ id: peerTextId, type: 'text', value: '<p>Peer note</p>' }),
    )

    await removeBlockAtEnd(tableId)
    expect(readBlock(copy.document, tableId)).toBeNull()
    expect(readBlocksInside(copy.document, tableId)).toEqual([])

    copy.document.applyUpdate(peerUpdate)
    Y.applyUpdate(collab, peerUpdate, REMOTE_ORIGIN)
    refreshSnapshot()

    await stepPageHistory('undo')
    expect(
      (parseSnapshot(copy.document).blocks ?? []).map((block) => block.id),
    ).toEqual([introId, tableId, peerTextId])
    expect(blockTableConfig(tableId)).toEqual({
      columns: [
        { id: col1, name: 'Name', type: 'string' },
        { id: col2, name: 'Points', type: 'integer' },
      ],
      rows: [
        {
          id: row1,
          cells: {
            [col1]: { type: 'string', value: 'Alpha' },
            [col2]: { type: 'integer', value: 1 },
          },
        },
        {
          id: row2,
          cells: {
            [col1]: { type: 'string', value: 'Beta' },
            [col2]: { type: 'integer', value: 2 },
          },
        },
      ],
    })
  })

  // FR-TABLE-104, FR-TABLE-108
  it('stores reference cells directly on plain row blocks without creating row documents or per-row redaction', () => {
    const targetPage = newDocumentId()
    const colRef = newColumnId()
    const rowId = newRowId()
    const { copy } = tablePage({
      columns: [{ id: colRef, name: 'Related', type: 'reference' }],
      rows: [{ id: rowId }],
    })
    copy.sent.splice(0)

    const refValue = { type: 'reference', value: { $ref: targetPage } }
    setTableCellField(tableId, rowId, colRef, refValue)

    expect(copy.sent).toHaveLength(1)
    expect(made.local).toBe(0)
    expect(blockTableConfig(tableId).rows).toEqual([
      { id: rowId, cells: { [colRef]: refValue } },
    ])
    expect(readBlock(copy.document, rowId)).toMatchObject({
      id: rowId,
      type: 'row',
      [colRef]: refValue,
    })
    // Row blocks are never tracked as separate documents in tableDataState.
    expect(tableDataState.tableDocValues).toEqual({})
    expect(tableDataState.tableDocRedacted).toEqual({})
  })

  // FR-TABLE-105
  it('converts or clears a column synchronously in one atomic page update with single-step undo and no Unlink choice', async () => {
    const col = newColumnId()
    const [r1, r2] = [newRowId(), newRowId()]
    const { copy } = tablePage({
      columns: [{ id: col, name: 'Amount', type: 'string' }],
      rows: [
        { id: r1, cells: { [col]: { type: 'string', value: '42' } } },
        { id: r2, cells: { [col]: { type: 'string', value: 'nope' } } },
      ],
    })
    const choices = tableColumnTypeChangeChoices(blockTableConfig(tableId), {
      id: col,
      name: 'Amount',
      type: 'integer',
    })
    expect(choices.map((choice) => choice.value)).toEqual(['convert', 'empty'])

    copy.sent.splice(0)
    updateTableColumnBlock(tableId, col, {
      name: 'Amount',
      type: 'integer',
      change: 'convert',
    })
    expect(copy.sent).toHaveLength(1)
    expect(blockTableConfig(tableId)).toEqual({
      columns: [{ id: col, name: 'Amount', type: 'integer' }],
      rows: [
        { id: r1, cells: { [col]: { type: 'integer', value: 42 } } },
        { id: r2, cells: { [col]: { type: 'integer', value: null } } },
      ],
    })

    await stepPageHistory('undo')
    expect(copy.sent).toHaveLength(2)
    expect(blockTableConfig(tableId)).toEqual({
      columns: [{ id: col, name: 'Amount', type: 'string' }],
      rows: [
        { id: r1, cells: { [col]: { type: 'string', value: '42' } } },
        { id: r2, cells: { [col]: { type: 'string', value: 'nope' } } },
      ],
    })

    // Start empty clears all cells in one atomic update and undoes in one step.
    copy.sent.splice(0)
    updateTableColumnBlock(tableId, col, {
      name: 'Amount',
      type: 'boolean',
      change: 'empty',
    })
    expect(copy.sent).toHaveLength(1)
    expect(blockTableConfig(tableId).rows).toEqual([
      { id: r1, cells: {} },
      { id: r2, cells: {} },
    ])
    await stepPageHistory('undo')
    expect(blockTableConfig(tableId).columns[0]?.type).toBe('string')
    expect(blockTableConfig(tableId).rows[0]?.cells[col]).toEqual({
      type: 'string',
      value: '42',
    })
  })

  // FR-TABLE-106
  it('leaves legacy block.table unread and creates only child column/row blocks', () => {
    const legacyRowDoc = newDocumentId()
    const legacyCol = newColumnId()
    const document = new WasmCrdtDocument()
    document.defineShape('page', JSON.stringify(PAGE_TEMPLATE_SECTIONS))
    document.insertPageBlock(
      0,
      JSON.stringify({
        id: tableId,
        type: 'table',
        table: {
          columns: [{ id: legacyCol, name: 'Legacy', type: 'string' }],
          rows: [{ $ref: legacyRowDoc }],
          cells: {
            [`${legacyRowDoc}|${legacyCol}`]: { $ref: legacyRowDoc, path: 'title' },
          },
        },
      }),
    )
    const copy = copyOf(document)
    open(copy)

    expect(blockTableConfig(tableId)).toEqual({ columns: [], rows: [] })

    const freshCol = newColumnId()
    addTableColumnBlock(tableId, { id: freshCol, name: 'Fresh', type: 'string' })
    expect(blockTableConfig(tableId).columns).toEqual([
      { id: freshCol, name: 'Fresh', type: 'string' },
    ])
    expect(made).toEqual({ local: 0, batches: 0 })
  })

  // FR-TABLE-107 (DR-0067)
  it('ignores foreign child blocks without deleting them and tolerates malformed column/row fields', () => {
    const { copy, col1, row1 } = tablePage()
    const malformedCol = newColumnId()
    copy.document.addBlocks(
      JSON.stringify([
        {
          block: { id: 'foreign-1', type: 'text', value: '<p>Keep me</p>' },
          parent: tableId,
          before: row1,
        },
        {
          block: { id: malformedCol, type: 'column', name: 123, columnType: 'bogus' },
          parent: tableId,
        },
      ]),
    )
    refreshSnapshot()

    const config = blockTableConfig(tableId)
    expect(config.columns.find((col) => col.id === malformedCol)).toEqual({
      id: malformedCol,
      name: '',
      type: 'string',
    })
    expect(config.rows.map((row) => row.id)).toHaveLength(2)

    // Mutating the table preserves the foreign child block untouched.
    setTableCellField(tableId, row1, col1, { type: 'string', value: 'Edited' })
    expect(readBlock(copy.document, 'foreign-1')).toMatchObject({
      id: 'foreign-1',
      type: 'text',
      value: '<p>Keep me</p>',
      parent: tableId,
    })
  })

  // FR-TABLE-109
  it('copies and pastes a whole table as independent plain blocks with remapped IDs and zero row documents', async () => {
    const { copy, col1, row1 } = tablePage()
    const serialized = serializePageClipboard([
      { type: 'table', table: blockTableConfig(tableId) },
    ])
    const clipboard = parsePageClipboard(serialized)
    if (!clipboard) throw new Error('expected serialized table clipboard')

    const pasted = await pageSectionsFromClipboard(clipboard, {
      newSectionId,
      checklists: true,
    })
    expect(pasted.sections).toHaveLength(1)
    const copiedSection = pasted.sections[0]
    if (!copiedSection) throw new Error('expected pasted table section')
    const copiedTableId = copiedSection.id
    expect(copiedTableId).not.toBe(tableId)
    expect(pasted.inside).toHaveLength(4)

    copy.document.addBlocks(
      JSON.stringify([
        { block: copiedSection, parent: null, before: null },
        ...pasted.inside.map((entry) => ({
          block: entry.block,
          parent: entry.parent ?? null,
          before: entry.before ?? null,
        })),
      ]),
    )
    refreshSnapshot()

    const original = blockTableConfig(tableId)
    const duplicated = blockTableConfig(copiedTableId)
    expect(duplicated.columns.map((c) => [c.name, c.type])).toEqual(
      original.columns.map((c) => [c.name, c.type]),
    )
    const dupCol0 = duplicated.columns[0]
    const dupRow0 = duplicated.rows[0]
    if (!dupCol0 || !dupRow0) throw new Error('expected duplicated column and row')
    expect(dupCol0.id).not.toBe(col1)
    expect(dupRow0.id).not.toBe(row1)
    expect(dupRow0.cells[dupCol0.id]).toEqual({
      type: 'string',
      value: 'Alpha',
    })

    // Editing the copy leaves the original unchanged.
    setTableCellField(copiedTableId, dupRow0.id, dupCol0.id, {
      type: 'string',
      value: 'Copied edit',
    })
    expect(blockTableConfig(tableId).rows[0]?.cells[col1]).toEqual({
      type: 'string',
      value: 'Alpha',
    })
    expect(made).toEqual({ local: 0, batches: 0 })
  })
})

describe('viewed tables read live from the source page stream', () => {
  // FR-SECTION-133
  it('shows a viewed table live as the source page changes, read-only, with zero row documents', () => {
    const sourcePage = newDocumentId()
    const sourceTable = newSectionId()
    const col1 = newColumnId()
    const row1 = newRowId()
    const sourceDoc = new WasmCrdtDocument()
    sourceDoc.defineShape('page', JSON.stringify(PAGE_TEMPLATE_SECTIONS))
    sourceDoc.insertPageBlock(0, JSON.stringify({ id: sourceTable, type: 'table' }))
    sourceDoc.addBlocks(
      JSON.stringify([
        {
          block: { id: col1, type: 'column', name: 'Item', columnType: 'string' },
          parent: sourceTable,
        },
        {
          block: {
            id: row1,
            type: 'row',
            [col1]: { type: 'string', value: 'Initial' },
          },
          parent: sourceTable,
        },
      ]),
    )
    syncViewedDoc(sourcePage, sourceDoc)

    const viewId = newSectionId()
    const hostDoc = new WasmCrdtDocument()
    hostDoc.defineShape('page', JSON.stringify(PAGE_TEMPLATE_SECTIONS))
    hostDoc.insertPageBlock(
      0,
      JSON.stringify({
        id: viewId,
        type: 'view',
        view: { $ref: sourcePage, block: sourceTable },
      }),
    )
    const host = copyOf(hostDoc)
    open(host)

    const viewState = blockTableForSection(viewId)
    expect(viewState?.source.view).toBe(true)
    expect(viewState?.sourceId).toBe(sourcePage)
    expect(viewState?.config).toEqual({
      columns: [{ id: col1, name: 'Item', type: 'string' }],
      rows: [{ id: row1, cells: { [col1]: { type: 'string', value: 'Initial' } } }],
    })

    // Writes through the view are refused.
    expect(
      setTableCellField(viewId, row1, col1, { type: 'string', value: 'Nope' }).sent,
    ).toBe(false)
    expect(host.sent).toHaveLength(0)

    // Source page updates stream live without reload.
    sourceDoc.setBlockFields(
      row1,
      JSON.stringify({ [col1]: { type: 'string', value: 'Updated live' } }),
    )
    syncViewedDoc(sourcePage, sourceDoc)

    expect(blockTableConfig(viewId).rows[0]?.cells[col1]).toEqual({
      type: 'string',
      value: 'Updated live',
    })
    expect(made).toEqual({ local: 0, batches: 0 })
  })
})

describe('canvas table objects', () => {
  function canvasTablePage(
    objectId: CanvasObjectId,
    canvasId: string,
    options?: { createBlock?: boolean },
  ): Copy {
    const document = new WasmCrdtDocument()
    document.defineShape('page', JSON.stringify(PAGE_TEMPLATE_SECTIONS))
    document.insertPageBlock(
      0,
      JSON.stringify({
        id: canvasId,
        type: 'canvas',
      }),
    )
    if (options?.createBlock !== false) {
      document.addBlocks(
        JSON.stringify([
          {
            block: {
              id: objectId,
              type: 'table',
              shape: 'block',
              x: 0,
              y: 0,
              width: 320,
              height: 200,
              block: { type: 'table' },
            },
            parent: canvasId,
            before: null,
          },
        ]),
      )
    }
    const copy = copyOf(document)
    open(copy)
    return copy
  }

  // FR-CANVAS-219, FR-CANVAS-220, FR-CANVAS-234
  it('duplicates canvas table blocks independently and preserves concurrent edits on remove/undo', () => {
    const objectId = newCanvasObjectId()
    const copyObjectId = newCanvasObjectId()
    const canvasId = newSectionId()
    const first = canvasTablePage(objectId, canvasId)
    const { columnId, rowId, inside } = newTableBlocks(objectId)
    first.document.addBlocks(
      JSON.stringify(
        inside.map((entry) => ({
          block: entry.block,
          parent: entry.parent ?? null,
          before: entry.before ?? null,
        })),
      ),
    )
    refreshSnapshot()
    setTableCellField(objectId, rowId, columnId, { type: 'string', value: 'Canvas cell' })
    first.sent.splice(0)

    // FR-CANVAS-220: canvasTableCopy duplicates columns, rows, and cell values with fresh IDs.
    const copiedBlocks = canvasTableCopy(
      readBlocksInside(first.document, objectId),
      copyObjectId,
      { column: newColumnId, row: newRowId },
    )
    first.document.addBlocks(
      JSON.stringify([
        {
          block: {
            id: copyObjectId,
            type: 'table',
            shape: 'block',
            x: 20,
            y: 20,
            width: 320,
            height: 200,
            block: { type: 'table' },
          },
          parent: canvasId,
          before: null,
        },
        ...copiedBlocks.map((entry) => ({
          block: entry.block,
          parent: entry.parent ?? null,
          before: entry.before ?? null,
        })),
      ]),
    )
    refreshSnapshot()

    const copyConfig = blockTableConfig(copyObjectId)
    const copyCol0 = copyConfig.columns[0]
    const copyRow0 = copyConfig.rows[0]
    if (!copyCol0 || !copyRow0) throw new Error('expected copied canvas table column and row')
    expect(copyCol0.id).not.toBe(columnId)
    expect(copyRow0.id).not.toBe(rowId)
    expect(copyRow0.cells[copyCol0.id]).toEqual({
      type: 'string',
      value: 'Canvas cell',
    })
    setTableCellField(copyObjectId, copyRow0.id, copyCol0.id, {
      type: 'string',
      value: 'Only copy',
    })
    expect(blockTableConfig(objectId).rows[0]?.cells[columnId]).toEqual({
      type: 'string',
      value: 'Canvas cell',
    })

    // FR-CANVAS-219: removing table object while peer adds a row; restoring
    // the table block keeps the peer's concurrently added row inside it.
    first.sent.splice(0)
    const second = secondCopy(first)
    const captured = readBlocksInside(first.document, objectId).map((block) => {
      const { parent: _p, ...rest } = block
      return rest
    })
    first.sent.push(first.document.removeBlockTrees(JSON.stringify([objectId])))

    open(second)
    const peerRow = newRowId()
    addTableRowBlock(objectId, peerRow)
    setTableCellField(objectId, peerRow, columnId, { type: 'string', value: 'Peer row' })

    exchange(first, second)
    // Now restore the table block + captured children on device 1 (as canvas undo does).
    open(first)
    const restoreUpdate = first.document.addBlocks(
      JSON.stringify([
        {
          block: {
            id: objectId,
            type: 'table',
            shape: 'block',
            x: 0,
            y: 0,
            width: 320,
            height: 200,
            block: { type: 'table' },
          },
          parent: canvasId,
          before: null,
        },
        ...captured.map((block) => ({ block, parent: objectId, before: null })),
      ]),
    )
    first.sent.push(restoreUpdate)
    exchange(first, second)

    for (const copy of [first, second]) {
      const restored = tableFromBlocks(readBlocksInside(copy.document, objectId))
      expect(restored.rows.map((r) => r.id)).toContain(rowId)
      expect(restored.rows.map((r) => r.id)).toContain(peerRow)
      expect(
        restored.rows.find((r) => r.id === peerRow)?.cells[columnId],
      ).toEqual({ type: 'string', value: 'Peer row' })
    }
    expect(made).toEqual({ local: 0, batches: 0 })
  })

  // FR-CANVAS-141, FR-CANVAS-188, FR-CANVAS-234
  it('reads a table object on a viewed canvas read-only and writes nothing', () => {
    const objectId = newCanvasObjectId()
    const ownerPage = newDocumentId()
    const ownerCanvas = newSectionId()
    const colId = newColumnId()
    const rowId = newRowId()

    const ownerDoc = new WasmCrdtDocument()
    ownerDoc.defineShape('page', JSON.stringify(PAGE_TEMPLATE_SECTIONS))
    ownerDoc.insertPageBlock(0, JSON.stringify({ id: ownerCanvas, type: 'canvas' }))
    ownerDoc.addBlocks(
      JSON.stringify([
        {
          block: {
            id: objectId,
            type: 'table',
            shape: 'block',
            x: 0,
            y: 0,
            width: 320,
            height: 200,
            block: { type: 'table' },
          },
          parent: ownerCanvas,
        },
        {
          block: { id: colId, type: 'column', name: 'Owner col', columnType: 'string' },
          parent: objectId,
        },
        {
          block: {
            id: rowId,
            type: 'row',
            [colId]: { type: 'string', value: 'From owner' },
          },
          parent: objectId,
        },
      ]),
    )
    syncViewedDoc(ownerPage, ownerDoc)

    const viewId = newSectionId()
    const hostDoc = new WasmCrdtDocument()
    hostDoc.defineShape('page', JSON.stringify(PAGE_TEMPLATE_SECTIONS))
    hostDoc.insertPageBlock(
      0,
      JSON.stringify({
        id: viewId,
        type: 'view',
        view: { $ref: ownerPage, block: ownerCanvas },
      }),
    )
    const host = copyOf(hostDoc)
    open(host)

    const state = blockTableForSection(objectId)
    expect(state?.sourceId).toBe(ownerPage)
    expect(state?.source.view).toBe(true)
    expect(state?.config.rows[0]?.cells[colId]).toEqual({
      type: 'string',
      value: 'From owner',
    })
    expect(addTableRowBlock(objectId).sent).toBe(false)
    expect(host.sent).toHaveLength(0)
  })

  // FR-CANVAS-222, FR-CANVAS-234
  it('refuses editing a canvas table whose canvas or table object was removed without recreating a zombie block', () => {
    const objectId = newCanvasObjectId()
    const canvasId = newSectionId()
    const copy = canvasTablePage(objectId, canvasId)
    // Simulate remote canvas removal while local UI still shows it.
    copy.document.removeBlockTrees(JSON.stringify([canvasId]))

    const outcome = addTableRowBlock(objectId)
    expect(outcome.sent).toBe(false)
    expect(outcome.refused).not.toBeNull()
    expect(copy.sent).toHaveLength(0)
    expect(noticesState.editorError).toContain('no longer on the page')
    expect(readBlock(copy.document, objectId)).toBeNull()

    // Removing just the table object while the canvas stays also refuses cleanly
    // instead of recreating an invisible bare `table` block.
    clearNotices()
    const secondObject = newCanvasObjectId()
    const secondCanvas = newSectionId()
    const copy2 = canvasTablePage(secondObject, secondCanvas)
    copy2.document.removeBlockTrees(JSON.stringify([secondObject]))

    const removedOutcome = addTableRowBlock(secondObject)
    expect(removedOutcome.sent).toBe(false)
    expect(removedOutcome.refused).not.toBeNull()
    expect(copy2.sent).toHaveLength(0)
    expect(noticesState.editorError).toContain('no longer on the canvas')
    expect(readBlock(copy2.document, secondObject)).toBeNull()
  })

  // FR-CANVAS-223
  it('converges when two devices concurrently edit a canvas table or one removes the canvas while another creates or edits it', () => {
    const objectId = newCanvasObjectId()
    const canvasId = newSectionId()
    const first = canvasTablePage(objectId, canvasId)
    const second = secondCopy(first)

    const colA = newColumnId()
    const colB = newColumnId()
    addTableColumnBlock(objectId, { id: colA, name: 'A', type: 'string' })

    open(second)
    addTableColumnBlock(objectId, { id: colB, name: 'B', type: 'integer' })

    exchange(first, second)
    for (const copy of [first, second]) {
      expect(readBlocksInside(copy.document, canvasId).map((b) => b.id)).toEqual([
        objectId,
      ])
      expect(
        tableFromBlocks(readBlocksInside(copy.document, objectId))
          .columns.map((c) => c.name)
          .toSorted(),
      ).toEqual(['A', 'B'])
    }

    // Concurrent canvas removal while the other device adds a table object &
    // row inside that canvas converges with the table surfaced at page top on
    // both devices (FR-CANVAS-223).
    const otherObjectId = newCanvasObjectId()
    const otherCanvasId = newSectionId()
    const remover = canvasTablePage(otherObjectId, otherCanvasId, { createBlock: false })
    const editor = secondCopy(remover)

    remover.sent.push(remover.document.removeBlockTrees(JSON.stringify([otherCanvasId])))
    const rowLate = newRowId()
    editor.sent.push(
      editor.document.addBlocks(
        JSON.stringify([
          {
            block: {
              id: otherObjectId,
              type: 'table',
              shape: 'block',
              x: 0,
              y: 0,
              width: 320,
              height: 200,
              block: { type: 'table' },
            },
            parent: otherCanvasId,
            before: null,
          },
          {
            block: { id: rowLate, type: 'row' },
            parent: otherObjectId,
            before: null,
          },
        ]),
      ),
    )
    exchange(remover, editor)

    for (const copy of [remover, editor]) {
      const topIds = (parseSnapshot(copy.document).blocks ?? []).map((b) => b.id)
      expect(topIds).toContain(otherObjectId)
      expect(topIds).not.toContain(otherCanvasId)
      expect(
        tableFromBlocks(readBlocksInside(copy.document, otherObjectId)).rows.map(
          (r) => r.id,
        ),
      ).toContain(rowLate)
    }
  })
})

describe('scale and proportional updates for 100x10 tables', () => {
  // NFR-RELIABILITY-042
  it('reads and edits a 100x10 mixed-type table with proportional single-cell updates and atomic column cleanup', () => {
    const types = [
      'string',
      'integer',
      'float',
      'boolean',
      'date',
      'url',
      'list',
      'reference',
      'user',
      'string',
    ] as const
    const columns = types.map((type, idx) => ({
      id: newColumnId(),
      name: `Col ${idx + 1}`,
      type,
    }))
    const colId = (index: number): ColumnId => {
      const col = columns[index]
      if (!col) throw new Error(`missing column ${index}`)
      return col.id
    }
    const rows = Array.from({ length: 100 }, (_, rowIndex) => {
      const id = newRowId()
      const cells: Record<string, unknown> = {
        [colId(0)]: { type: 'string', value: `Row ${rowIndex + 1}` },
        [colId(1)]: { type: 'integer', value: rowIndex },
        [colId(2)]: { type: 'float', value: rowIndex + 0.5 },
        [colId(3)]: { type: 'boolean', value: rowIndex % 2 === 0 },
        [colId(4)]: { type: 'date', value: '2026-01-15' },
        [colId(5)]: { type: 'url', value: 'https://example.com' },
        [colId(6)]: { type: 'list', item_type: 'string', value: ['tag'] },
        [colId(7)]: { type: 'reference', value: { $ref: newDocumentId() } },
        [colId(8)]: { type: 'user', value: { $user: `user-${rowIndex}` } },
        [colId(9)]: { type: 'string', value: `Note ${rowIndex}` },
      }
      return { id, cells }
    })

    const { copy } = tablePage({ columns, rows })
    const fullStateBytes = copy.document.encodeState().byteLength

    const config = blockTableConfig(tableId)
    expect(config.columns).toHaveLength(10)
    expect(config.rows).toHaveLength(100)

    // Single cell edit produces one small proportional update.
    copy.sent.splice(0)
    const row50 = rows[50]
    if (!row50) throw new Error('missing row 50')
    setTableCellField(tableId, row50.id, colId(0), {
      type: 'string',
      value: 'Updated 51',
    })
    expect(copy.sent).toHaveLength(1)
    expect(copy.sent[0]?.byteLength ?? Infinity).toBeLessThan(fullStateBytes / 10)
    expect(blockTableConfig(tableId).rows[50]?.cells[colId(0)]).toEqual({
      type: 'string',
      value: 'Updated 51',
    })

    // Deleting a column cleans all 100 rows' cell fields in one atomic update.
    copy.sent.splice(0)
    const droppedCol = colId(9)
    removeTableColumnBlock(tableId, droppedCol)
    expect(copy.sent).toHaveLength(1)
    const afterDrop = blockTableConfig(tableId)
    expect(afterDrop.columns).toHaveLength(9)
    expect(
      afterDrop.rows.every((row) => !Object.hasOwn(row.cells, droppedCol)),
    ).toBe(true)
    expect(made).toEqual({ local: 0, batches: 0 })
  })
})
