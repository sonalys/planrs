import {
  type BlockFieldsUpdate,
  readBlock,
  readBlocksInside,
  setBlockFields,
  setBlocksFields,
  type WasmCrdtDocument,
} from '@/lib/api/wasm'
import { isColumnBlock, isRowBlock } from '@/lib/models/page/blockFields'
import {
  type ColumnId,
  type DocumentId,
  newRowId,
  type TableRowKey,
  tryDocumentId,
} from '@/lib/models/ids'
import { type PropertyType, tableColumnType } from '@/lib/models/page/properties'
import { EMPTY_TABLE_CONFIG, tableFromBlocks } from '@/lib/models/page/tableView'
import type {
  CoreBlock,
  PageSectionEntry,
  TableSectionConfig,
} from '@/lib/models/types'
import {
  type TableColumnTypeChange,
  tableColumnConvertedValue,
} from '@/lib/table/tableCells'
import { sameValue } from '@/lib/utils/equality'
import { canvasSectionEntry } from '@/lib/app/canvas/canvasSections.svelte'
import { documentSummary } from '@/lib/app/core/documents.svelte'
import {
  type PageBlocksWrite,
  pageDocumentState,
  writePageBlocksOutcome,
} from './pageDocument.svelte'
import { pushPageHistory } from './pageHistory'
import { pageSectionsState } from './pageSections.svelte'
import { routingState } from '@/lib/app/core/routing.svelte'
import { tableDataState } from './tableData.svelte'
import { viewSourceBlock, viewSourceBlocksInside } from './viewSources.svelte'

/*
 * DR-0060 stage 3: every table holds its columns as `column` blocks and its
 * rows as plain `row` blocks inside the `table` block in its page document
 * (`FR-TABLE-100`, `FR-TABLE-104`). Legacy `block.table` payloads are unread
 * (`FR-TABLE-106`) and zero separate row documents are created or subscribed.
 */

export interface BlockTableSource {
  /** The page that holds the table's `column` and `row` blocks. */
  pageId: DocumentId
  /** The `table` block id they lie inside. */
  blockId: string
  /** Read-only view of another page's table (`FR-SECTION-133`, `FR-CANVAS-221`). */
  view: boolean
  /**
   * FR-CANVAS-181: for a table object of a canvas on the open page, the canvas
   * block its `table` block lies inside.
   */
  container: string | null
}

export interface BlockTableState {
  sourceId: DocumentId
  sectionId: string
  config: TableSectionConfig
  source: BlockTableSource
  blocks: readonly CoreBlock[]
}

/**
 * FR-CANVAS-221: the page a table object listed by a canvas of the open page
 * belongs to, when that is another page (an object a pasted canvas shares with
 * the page it came from). Null for an object of this page, or one whose page
 * is not known yet.
 */
export function linkedTablePage(objectId: string): DocumentId | null {
  const selected = routingState.selectedId
  if (!selected) return null
  const id = objectId as DocumentId
  const parent =
    documentSummary(id)?.properties.parent ??
    tableDataState.tableDocValues[id]?.parent
  const page = typeof parent === 'string' ? tryDocumentId(parent) : null
  return page !== null && page !== selected ? page : null
}

function blockTableSource(
  section: PageSectionEntry | undefined,
): BlockTableSource | null {
  if (section?.type === 'table') {
    const canvas = canvasSectionEntry(section.id)
    if (canvas?.viewed) {
      // FR-CANVAS-141: a table object on a canvas shown by a view of this
      // page, read live from the viewed page, read-only.
      const view = pageSectionsState.pageSections.find(
        (entry) => entry.id === canvas.canvasId,
      )
      const pageId = view?.type === 'view' ? view.view?.$ref : undefined
      return pageId
        ? { pageId, blockId: section.id, view: true, container: null }
        : null
    }
    const pageId = routingState.selectedId
    if (!pageId) return null
    if (canvas) {
      // FR-CANVAS-221: an object owned by another page is read from that page,
      // read-only, as a view reads it.
      const linked = linkedTablePage(section.id)
      if (linked) {
        return { pageId: linked, blockId: section.id, view: true, container: null }
      }
      return {
        pageId,
        blockId: section.id,
        view: false,
        container: canvas.canvasId,
      }
    }
    // FR-TABLE-106: legacy `section.table` is never read.
    return { pageId, blockId: section.id, view: false, container: null }
  }
  if (section?.type === 'view' && !section.draft && section.view) {
    // FR-SECTION-133: a view of a table reads its `column` and `row` blocks
    // live from the viewed page's stream.
    const target = viewSourceBlock(section.view.$ref, section.view.block)
    if (target?.type !== 'table') return null
    return {
      pageId: section.view.$ref,
      blockId: target.id,
      view: true,
      container: null,
    }
  }
  return null
}

function blocksForTableSource(source: BlockTableSource): readonly CoreBlock[] {
  return source.view
    ? viewSourceBlocksInside(source.pageId, source.blockId)
    : (pageDocumentState.snapshot.inside?.[source.blockId] ?? [])
}

class BlockTablesState {
  /**
   * DR-0060 stage 3: every table the open page shows (local page tables,
   * canvas table objects, and viewed tables), keyed by section/view/object id.
   */
  tables = $derived.by(() => {
    const result: Record<string, BlockTableState> = {}
    for (const section of pageSectionsState.pageAndCanvasSections) {
      const source = blockTableSource(section)
      if (!source) continue
      const blocks = blocksForTableSource(source)
      result[section.id] = {
        sourceId: source.pageId,
        sectionId: section.id,
        config: tableFromBlocks(blocks),
        source,
        blocks,
      }
    }
    return result
  })
}

export const blockTablesState = new BlockTablesState()

export function blockTableForSection(sectionId: string): BlockTableState | null {
  return blockTablesState.tables[sectionId] ?? null
}

export function blockTableConfig(sectionId: string): TableSectionConfig {
  return blockTablesState.tables[sectionId]?.config ?? EMPTY_TABLE_CONFIG
}

export function allBlockTables(): BlockTableState[] {
  return Object.values(blockTablesState.tables)
}

function stripParent(block: CoreBlock): CoreBlock {
  const { parent: _parent, ...whole } = structuredClone(block)
  return whole
}

/**
 * Verify that `state` can be written on `document`. For a canvas table object,
 * refuses the edit if its canvas block was removed from the page
 * (`FR-CANVAS-222`), and lazily creates the `table` block under the canvas if
 * absent (`FR-CANVAS-223`). Returns the `table` block id or `null` when the
 * target table is not writable or no longer on the page.
 */
function ensureWritableTable(
  document: WasmCrdtDocument,
  source: BlockTableSource,
  made: (update: Uint8Array) => void,
): string | null {
  if (source.view) return null
  if (source.container !== null) {
    if (readBlock(document, source.container) === null) {
      throw new Error('The canvas of this table is no longer on the page')
    }
    if (readBlock(document, source.blockId) === null) {
      made(
        document.addBlocks(
          JSON.stringify([
            {
              block: { id: source.blockId, type: 'table' },
              parent: source.container,
              before: null,
            },
          ]),
        ),
      )
    }
    return source.blockId
  }
  return readBlock(document, source.blockId) !== null ? source.blockId : null
}

function beforeIfShown(
  document: WasmCrdtDocument,
  tableId: string,
  beforeId: string | null,
): string | null {
  if (!beforeId) return null
  const block = readBlock(document, beforeId)
  return block && block.parent === tableId ? beforeId : null
}

function nextSiblingOfType(
  blocks: readonly CoreBlock[],
  id: string,
  match: (block: CoreBlock) => boolean,
): string | null {
  const same = blocks.filter(match)
  const index = same.findIndex((block) => block.id === id)
  return index >= 0 ? (same[index + 1]?.id ?? null) : null
}

function sameOpenPage(pageId: DocumentId): boolean {
  return routingState.selectedId === pageId
}

/**
 * FR-TABLE-100, FR-TABLE-103: add a plain `row` block inside `sectionId` in
 * one atomic page update and record one page history step.
 */
export function addTableRowBlock(
  sectionId: string,
  rowId: TableRowKey = newRowId(),
  beforeRowId: string | null = null,
): PageBlocksWrite {
  const state = blockTableForSection(sectionId)
  if (!state || state.source.view) return { sent: false, refused: null }
  const { source } = state
  let capturedRow: CoreBlock = { id: rowId, type: 'row' }
  let undoBeforeId: string | null = beforeRowId

  const write = writePageBlocksOutcome((document, made) => {
    const tableId = ensureWritableTable(document, source, made)
    if (!tableId) return
    const before = beforeIfShown(document, tableId, beforeRowId)
    made(
      document.addBlocks(
        JSON.stringify([{ block: capturedRow, parent: tableId, before }]),
      ),
    )
  })
  if (write.sent) {
    pushPageHistory({
      undo: () => {
        if (!sameOpenPage(source.pageId)) return
        writePageBlocksOutcome((document, made) => {
          const current = readBlock(document, rowId)
          if (!current || current.parent !== source.blockId) return
          capturedRow = stripParent(current)
          undoBeforeId = nextSiblingOfType(
            readBlocksInside(document, source.blockId),
            rowId,
            isRowBlock,
          )
          made(document.removeBlockTrees(JSON.stringify([rowId])))
        })
      },
      redo: () => {
        if (!sameOpenPage(source.pageId)) return
        writePageBlocksOutcome((document, made) => {
          const tableId = ensureWritableTable(document, source, made)
          if (!tableId) return
          const before = beforeIfShown(document, tableId, undoBeforeId)
          made(
            document.addBlocks(
              JSON.stringify([{ block: capturedRow, parent: tableId, before }]),
            ),
          )
        })
      },
    })
  }
  return write
}

/**
 * FR-TABLE-102, FR-TABLE-103: remove a plain `row` block (and its cell fields)
 * in one atomic page update and record one page history step whose undo
 * restores the row with every cell value and its former order.
 */
export function removeTableRowBlock(
  sectionId: string,
  rowId: TableRowKey,
  options: { recordHistory?: boolean } = {},
): PageBlocksWrite {
  const state = blockTableForSection(sectionId)
  if (!state || state.source.view) return { sent: false, refused: null }
  const { source } = state
  let capturedRow: CoreBlock | null = null
  let beforeId: string | null = null

  const write = writePageBlocksOutcome((document, made) => {
    const tableId = ensureWritableTable(document, source, made)
    if (!tableId) return
    const blocks = readBlocksInside(document, tableId)
    const existing = blocks.find((block) => block.id === rowId && isRowBlock(block))
    if (!existing) return
    capturedRow = stripParent(existing)
    beforeId = nextSiblingOfType(blocks, rowId, isRowBlock)
    made(document.removeBlockTrees(JSON.stringify([rowId])))
  })
  if (options.recordHistory !== false && write.sent && capturedRow) {
    pushPageHistory({
      undo: () => {
        if (!sameOpenPage(source.pageId) || !capturedRow) return
        writePageBlocksOutcome((document, made) => {
          const tableId = ensureWritableTable(document, source, made)
          if (!tableId || !capturedRow) return
          const before = beforeIfShown(document, tableId, beforeId)
          made(
            document.addBlocks(
              JSON.stringify([{ block: capturedRow, parent: tableId, before }]),
            ),
          )
        })
      },
      redo: () => {
        if (!sameOpenPage(source.pageId)) return
        writePageBlocksOutcome((document, made) => {
          const tableId = ensureWritableTable(document, source, made)
          if (!tableId) return
          const blocks = readBlocksInside(document, tableId)
          const existing = blocks.find(
            (block) => block.id === rowId && isRowBlock(block),
          )
          if (!existing) return
          capturedRow = stripParent(existing)
          beforeId = nextSiblingOfType(blocks, rowId, isRowBlock)
          made(document.removeBlockTrees(JSON.stringify([rowId])))
        })
      },
    })
  }
  return write
}

/**
 * FR-TABLE-101, FR-TABLE-103: reorder a `row` block in display order only,
 * touching neither columns nor cell fields, as one atomic update and history
 * step.
 */
export function moveTableRowBlock(
  sectionId: string,
  rowId: TableRowKey,
  beforeRowId: string | null,
): PageBlocksWrite {
  const state = blockTableForSection(sectionId)
  if (!state || state.source.view) return { sent: false, refused: null }
  const { source } = state
  let previousBeforeId: string | null = null

  const write = writePageBlocksOutcome((document, made) => {
    const tableId = ensureWritableTable(document, source, made)
    if (!tableId) return
    const blocks = readBlocksInside(document, tableId)
    if (!blocks.some((block) => block.id === rowId && isRowBlock(block))) return
    previousBeforeId = nextSiblingOfType(blocks, rowId, isRowBlock)
    const targetBefore = beforeIfShown(document, tableId, beforeRowId)
    if (previousBeforeId === targetBefore) return
    made(document.moveBlocks(JSON.stringify([rowId]), tableId, targetBefore))
  })
  if (write.sent) {
    pushPageHistory({
      undo: () => {
        if (!sameOpenPage(source.pageId)) return
        writePageBlocksOutcome((document, made) => {
          const tableId = ensureWritableTable(document, source, made)
          if (!tableId) return
          const current = readBlock(document, rowId)
          if (!current || current.parent !== tableId) return
          const before = beforeIfShown(document, tableId, previousBeforeId)
          made(document.moveBlocks(JSON.stringify([rowId]), tableId, before))
        })
      },
      redo: () => {
        if (!sameOpenPage(source.pageId)) return
        writePageBlocksOutcome((document, made) => {
          const tableId = ensureWritableTable(document, source, made)
          if (!tableId) return
          const current = readBlock(document, rowId)
          if (!current || current.parent !== tableId) return
          const before = beforeIfShown(document, tableId, beforeRowId)
          made(document.moveBlocks(JSON.stringify([rowId]), tableId, before))
        })
      },
    })
  }
  return write
}

function captureColumnCells(
  blocks: readonly CoreBlock[],
  columnId: string,
): Array<{ rowId: string; value: unknown }> {
  const cells: Array<{ rowId: string; value: unknown }> = []
  for (const block of blocks) {
    if (!isRowBlock(block)) continue
    if (!Object.hasOwn(block, columnId) || block[columnId] === undefined) {
      continue
    }
    cells.push({ rowId: block.id, value: structuredClone(block[columnId]) })
  }
  return cells
}

function restoreColumnWithCells(
  document: WasmCrdtDocument,
  source: BlockTableSource,
  column: CoreBlock,
  beforeId: string | null,
  cells: ReadonlyArray<{ rowId: string; value: unknown }>,
  made: (update: Uint8Array) => void,
): void {
  const tableId = ensureWritableTable(document, source, made)
  if (!tableId) return
  const before = beforeIfShown(document, tableId, beforeId)
  made(
    document.addBlocks(
      JSON.stringify([{ block: column, parent: tableId, before }]),
    ),
  )
  if (cells.length === 0) return
  const existingRows = new Set(
    readBlocksInside(document, tableId)
      .filter(isRowBlock)
      .map((row) => row.id),
  )
  const updates: BlockFieldsUpdate[] = []
  for (const cell of cells) {
    if (!existingRows.has(cell.rowId)) continue
    updates.push({ id: cell.rowId, fields: { [column.id]: cell.value } })
  }
  if (updates.length > 0) made(setBlocksFields(document, updates))
}

/**
 * FR-TABLE-100, FR-TABLE-103: add a `column` block inside `sectionId` in one
 * atomic update and one page history step.
 */
export function addTableColumnBlock(
  sectionId: string,
  column: { id: ColumnId; name: string; type: PropertyType },
  beforeColumnId: string | null = null,
): PageBlocksWrite {
  const state = blockTableForSection(sectionId)
  if (!state || state.source.view) return { sent: false, refused: null }
  const { source } = state
  let capturedColumn: CoreBlock = {
    id: column.id,
    type: 'column',
    name: column.name,
    columnType: column.type,
  }
  let capturedCells: Array<{ rowId: string; value: unknown }> = []
  let undoBeforeId: string | null = beforeColumnId

  const write = writePageBlocksOutcome((document, made) => {
    const tableId = ensureWritableTable(document, source, made)
    if (!tableId) return
    const before = beforeIfShown(document, tableId, beforeColumnId)
    made(
      document.addBlocks(
        JSON.stringify([{ block: capturedColumn, parent: tableId, before }]),
      ),
    )
  })
  if (write.sent) {
    pushPageHistory({
      undo: () => {
        if (!sameOpenPage(source.pageId)) return
        writePageBlocksOutcome((document, made) => {
          const tableId = ensureWritableTable(document, source, made)
          if (!tableId) return
          const blocks = readBlocksInside(document, tableId)
          const existing = blocks.find(
            (block) => block.id === column.id && isColumnBlock(block),
          )
          if (!existing) return
          capturedColumn = stripParent(existing)
          undoBeforeId = nextSiblingOfType(blocks, column.id, isColumnBlock)
          capturedCells = captureColumnCells(blocks, column.id)
          made(document.removeBlockTrees(JSON.stringify([column.id])))
        })
      },
      redo: () => {
        if (!sameOpenPage(source.pageId)) return
        writePageBlocksOutcome((document, made) => {
          restoreColumnWithCells(
            document,
            source,
            capturedColumn,
            undoBeforeId,
            capturedCells,
            made,
          )
        })
      },
    })
  }
  return write
}

/**
 * FR-COLLAB-080, FR-COLLAB-084, FR-TABLE-101, FR-TABLE-103, FR-TABLE-105:
 * update a `column` block's `name` and/or `columnType` (writing only changed
 * fields so concurrent rename + retype merge cleanly), and synchronously
 * convert or clear sibling `row` cells in the same atomic `setBlocksFields`
 * update and page history step.
 */
export function updateTableColumnBlock(
  sectionId: string,
  columnId: ColumnId,
  update: {
    name: string
    type: PropertyType
    change: TableColumnTypeChange | null
  },
): PageBlocksWrite {
  const state = blockTableForSection(sectionId)
  if (!state || state.source.view) return { sent: false, refused: null }
  const { source } = state
  const forwardUpdates: BlockFieldsUpdate[] = []
  const undoUpdates: BlockFieldsUpdate[] = []

  const write = writePageBlocksOutcome((document, made) => {
    const tableId = ensureWritableTable(document, source, made)
    if (!tableId) return
    const blocks = readBlocksInside(document, tableId)
    const existing = blocks.find(
      (block) => block.id === columnId && isColumnBlock(block),
    )
    if (!existing) return
    const oldName = typeof existing.name === 'string' ? existing.name : ''
    const oldType = tableColumnType(
      typeof existing.columnType === 'string' ? existing.columnType : 'string',
    )
    const nameChanged = oldName !== update.name
    const typeChanged = oldType !== update.type
    if (!nameChanged && !typeChanged) return

    const colForward: Record<string, unknown> = {}
    const colUndo: Record<string, unknown> = {}
    if (nameChanged) {
      colForward.name = update.name
      colUndo.name = oldName
    }
    if (typeChanged) {
      colForward.columnType = update.type
      colUndo.columnType = oldType
    }
    forwardUpdates.push({ id: columnId, fields: colForward })
    undoUpdates.push({ id: columnId, fields: colUndo })

    if (typeChanged && update.change !== null) {
      for (const row of blocks) {
        if (!isRowBlock(row)) continue
        const hasOwn =
          Object.hasOwn(row, columnId) && row[columnId] !== undefined
        const previous = hasOwn ? structuredClone(row[columnId]) : null
        if (update.change === 'empty') {
          if (!hasOwn) continue
          forwardUpdates.push({ id: row.id, fields: { [columnId]: null } })
          undoUpdates.push({ id: row.id, fields: { [columnId]: previous } })
        } else {
          if (!hasOwn || row[columnId] === null) continue
          const converted = tableColumnConvertedValue(row[columnId], update.type)
          if (sameValue(row[columnId], converted)) continue
          forwardUpdates.push({ id: row.id, fields: { [columnId]: converted } })
          undoUpdates.push({ id: row.id, fields: { [columnId]: previous } })
        }
      }
    }

    made(setBlocksFields(document, forwardUpdates))
  })

  if (write.sent && forwardUpdates.length > 0) {
    const applyShown = (
      document: WasmCrdtDocument,
      made: (update: Uint8Array) => void,
      batch: readonly BlockFieldsUpdate[],
    ) => {
      const tableId = ensureWritableTable(document, source, made)
      if (!tableId) return
      const shown = new Set(
        readBlocksInside(document, tableId).map((block) => block.id),
      )
      const applicable = batch.filter((entry) => shown.has(entry.id))
      if (applicable.length > 0) made(setBlocksFields(document, applicable))
    }
    pushPageHistory({
      undo: () => {
        if (!sameOpenPage(source.pageId)) return
        writePageBlocksOutcome((document, made) =>
          applyShown(document, made, undoUpdates),
        )
      },
      redo: () => {
        if (!sameOpenPage(source.pageId)) return
        writePageBlocksOutcome((document, made) =>
          applyShown(document, made, forwardUpdates),
        )
      },
    })
  }
  return write
}

/**
 * FR-COLLAB-083, FR-TABLE-102, FR-TABLE-103: remove a `column` block
 * (atomically clearing its cell fields on every sibling `row` block in Rust)
 * and record one history step whose undo restores the column and all removed
 * cell values in one atomic update.
 */
export function removeTableColumnBlock(
  sectionId: string,
  columnId: ColumnId,
): PageBlocksWrite {
  const state = blockTableForSection(sectionId)
  if (!state || state.source.view) return { sent: false, refused: null }
  const { source } = state
  let capturedColumn: CoreBlock | null = null
  let beforeId: string | null = null
  let capturedCells: Array<{ rowId: string; value: unknown }> = []

  const write = writePageBlocksOutcome((document, made) => {
    const tableId = ensureWritableTable(document, source, made)
    if (!tableId) return
    const blocks = readBlocksInside(document, tableId)
    const existing = blocks.find(
      (block) => block.id === columnId && isColumnBlock(block),
    )
    if (!existing) return
    capturedColumn = stripParent(existing)
    beforeId = nextSiblingOfType(blocks, columnId, isColumnBlock)
    capturedCells = captureColumnCells(blocks, columnId)
    made(document.removeBlockTrees(JSON.stringify([columnId])))
  })
  if (write.sent && capturedColumn) {
    pushPageHistory({
      undo: () => {
        if (!sameOpenPage(source.pageId) || !capturedColumn) return
        writePageBlocksOutcome((document, made) => {
          if (!capturedColumn) return
          restoreColumnWithCells(
            document,
            source,
            capturedColumn,
            beforeId,
            capturedCells,
            made,
          )
        })
      },
      redo: () => {
        if (!sameOpenPage(source.pageId)) return
        writePageBlocksOutcome((document, made) => {
          const tableId = ensureWritableTable(document, source, made)
          if (!tableId) return
          const blocks = readBlocksInside(document, tableId)
          const existing = blocks.find(
            (block) => block.id === columnId && isColumnBlock(block),
          )
          if (!existing) return
          capturedColumn = stripParent(existing)
          beforeId = nextSiblingOfType(blocks, columnId, isColumnBlock)
          capturedCells = captureColumnCells(blocks, columnId)
          made(document.removeBlockTrees(JSON.stringify([columnId])))
        })
      },
    })
  }
  return write
}

/**
 * FR-TABLE-101, FR-TABLE-103: reorder a `column` block in display order only,
 * preserving concurrent column renames/retypes and row edits.
 */
export function moveTableColumnBlock(
  sectionId: string,
  columnId: ColumnId,
  beforeColumnId: string | null,
): PageBlocksWrite {
  const state = blockTableForSection(sectionId)
  if (!state || state.source.view) return { sent: false, refused: null }
  const { source } = state
  let previousBeforeId: string | null = null

  const write = writePageBlocksOutcome((document, made) => {
    const tableId = ensureWritableTable(document, source, made)
    if (!tableId) return
    const blocks = readBlocksInside(document, tableId)
    if (!blocks.some((block) => block.id === columnId && isColumnBlock(block))) {
      return
    }
    previousBeforeId = nextSiblingOfType(blocks, columnId, isColumnBlock)
    const targetBefore = beforeIfShown(document, tableId, beforeColumnId)
    if (previousBeforeId === targetBefore) return
    made(document.moveBlocks(JSON.stringify([columnId]), tableId, targetBefore))
  })
  if (write.sent) {
    pushPageHistory({
      undo: () => {
        if (!sameOpenPage(source.pageId)) return
        writePageBlocksOutcome((document, made) => {
          const tableId = ensureWritableTable(document, source, made)
          if (!tableId) return
          const current = readBlock(document, columnId)
          if (!current || current.parent !== tableId) return
          const before = beforeIfShown(document, tableId, previousBeforeId)
          made(document.moveBlocks(JSON.stringify([columnId]), tableId, before))
        })
      },
      redo: () => {
        if (!sameOpenPage(source.pageId)) return
        writePageBlocksOutcome((document, made) => {
          const tableId = ensureWritableTable(document, source, made)
          if (!tableId) return
          const current = readBlock(document, columnId)
          if (!current || current.parent !== tableId) return
          const before = beforeIfShown(document, tableId, beforeColumnId)
          made(document.moveBlocks(JSON.stringify([columnId]), tableId, before))
        })
      },
    })
  }
  return write
}

/**
 * FR-COLLAB-081, FR-TABLE-101, FR-TABLE-103: set or clear one cell field on a
 * plain `row` block in one atomic page update and (unless `recordHistory` is
 * false) one page history step.
 */
export function setTableCellField(
  sectionId: string,
  rowId: TableRowKey,
  columnId: ColumnId,
  value: unknown,
  options: { recordHistory?: boolean } = {},
): PageBlocksWrite {
  const state = blockTableForSection(sectionId)
  if (!state || state.source.view) return { sent: false, refused: null }
  const { source } = state
  const next = value === undefined ? null : structuredClone(value)
  let previous: unknown = null

  const write = writePageBlocksOutcome((document, made) => {
    const tableId = ensureWritableTable(document, source, made)
    if (!tableId) return
    const row = readBlock(document, rowId)
    if (!row || !isRowBlock(row) || row.parent !== tableId) return
    previous =
      Object.hasOwn(row, columnId) && row[columnId] !== undefined
        ? structuredClone(row[columnId])
        : null
    if (sameValue(previous, next)) return
    made(setBlockFields(document, rowId, { [columnId]: next }))
  })
  if (write.sent && options.recordHistory !== false) {
    const writeStep = (stepValue: unknown) => {
      if (!sameOpenPage(source.pageId)) return
      writePageBlocksOutcome((document, made) => {
        const tableId = ensureWritableTable(document, source, made)
        if (!tableId) return
        const row = readBlock(document, rowId)
        if (!row || !isRowBlock(row) || row.parent !== tableId) return
        made(setBlockFields(document, rowId, { [columnId]: stepValue }))
      })
    }
    pushPageHistory({
      undo: () => writeStep(previous),
      redo: () => writeStep(next),
    })
  }
  return write
}

/**
 * FR-PROP-068: apply an asynchronous enrichment (such as a fetched link
 * preview) to the cell's live value in the page CRDT without pushing a
 * separate undo history step.
 */
export function updateTableCellField(
  sectionId: string,
  rowId: TableRowKey,
  columnId: ColumnId,
  apply: (current: unknown) => unknown,
): void {
  const state = blockTableForSection(sectionId)
  if (!state || state.source.view) return
  const { source } = state
  if (!sameOpenPage(source.pageId)) return
  writePageBlocksOutcome((document, made) => {
    const tableId = ensureWritableTable(document, source, made)
    if (!tableId) return
    const row = readBlock(document, rowId)
    if (!row || !isRowBlock(row) || row.parent !== tableId) return
    const current = Object.hasOwn(row, columnId) ? row[columnId] : undefined
    const next = apply(current)
    if (next === undefined || sameValue(current, next)) return
    made(setBlockFields(document, rowId, { [columnId]: next }))
  })
}
