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
} from '@/lib/models/ids'
import {
  isTextualColumnType,
  type PropertyType,
  tableColumnType,
} from '@/lib/models/page/properties'
import {
  EMPTY_TABLE_CONFIG,
  tableFromBlocks,
} from '@/lib/models/page/tableView'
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
import {
  type PageBlocksWrite,
  pageDocumentState,
  writePageBlocksOutcome,
} from './pageDocument.svelte'
import { pushPageHistory } from './pageHistory'
import { pageSectionsState } from './pageSections.svelte'
import { routingState } from '@/lib/app/core/routing.svelte'
import { viewSourceBlock, viewSourceBlocksInside } from './viewSources.svelte'

export interface BlockTableSource {
  pageId: DocumentId

  blockId: string

  view: boolean

  container: string | null
}

export interface BlockTableState {
  sourceId: DocumentId
  sectionId: string
  config: TableSectionConfig
  source: BlockTableSource
  blocks: readonly CoreBlock[]
}

function blockTableSource(
  section: PageSectionEntry | undefined,
): BlockTableSource | null {
  if (section?.type === 'table') {
    const canvas = canvasSectionEntry(section.id)
    if (canvas?.viewed) {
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
      return {
        pageId,
        blockId: section.id,
        view: false,
        container: canvas.canvasId,
      }
    }
    return { pageId, blockId: section.id, view: false, container: null }
  }
  if (section?.type === 'view' && !section.draft && section.view) {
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

function reuseRowCells(
  prior: Record<string, unknown>,
  next: Record<string, unknown>,
): Record<string, unknown> {
  const nextKeys = Object.keys(next)
  let changed = false
  const merged: Record<string, unknown> = {}
  for (const key of nextKeys) {
    const nextVal = next[key]
    if (key in prior && sameValue(prior[key], nextVal)) {
      merged[key] = prior[key]
    } else {
      merged[key] = nextVal
      changed = true
    }
  }
  if (!changed && Object.keys(prior).length === nextKeys.length) {
    return prior
  }
  return merged
}

function reuseTableConfig(
  previous: TableSectionConfig | undefined,
  next: TableSectionConfig,
): TableSectionConfig {
  if (!previous) return next
  let columnsSame = previous.columns.length === next.columns.length
  const previousColumns = new Map(
    previous.columns.map((column) => [column.id, column]),
  )
  const columns = next.columns.map((column, index) => {
    const prior = previousColumns.get(column.id)
    const kept =
      prior &&
      prior.name === column.name &&
      prior.type === column.type &&
      prior.wrap === column.wrap
        ? prior
        : column
    if (columnsSame && previous.columns[index] !== kept) columnsSame = false
    return kept
  })
  const finalColumns = columnsSame ? previous.columns : columns

  let rowsSame = previous.rows.length === next.rows.length
  const previousRows = new Map(previous.rows.map((row) => [row.id, row]))
  const rows = next.rows.map((row, index) => {
    const prior = previousRows.get(row.id)
    if (!prior) {
      rowsSame = false
      return row
    }
    const mergedCells = reuseRowCells(prior.cells, row.cells)
    const kept =
      mergedCells === prior.cells ? prior : { id: row.id, cells: mergedCells }
    if (rowsSame && previous.rows[index] !== kept) rowsSame = false
    return kept
  })
  const finalRows = rowsSame ? previous.rows : rows

  if (finalColumns === previous.columns && finalRows === previous.rows) {
    return previous
  }
  return { columns: finalColumns, rows: finalRows }
}

const cachedTableConfigs = new Map<string, TableSectionConfig>()

class BlockTablesState {
  sources = $derived.by(() => {
    const result: Record<string, BlockTableSource> = {}
    for (const section of pageSectionsState.pageAndCanvasSections) {
      const source = blockTableSource(section)
      if (source) result[section.id] = source
    }
    return result
  })
  tables = $derived.by(() => {
    const result: Record<string, BlockTableState> = {}
    const liveIds = new Set<string>()
    for (const [sectionId, source] of Object.entries(this.sources)) {
      liveIds.add(sectionId)
      const blocks = blocksForTableSource(source)
      const config = reuseTableConfig(
        cachedTableConfigs.get(sectionId),
        tableFromBlocks(blocks),
      )
      cachedTableConfigs.set(sectionId, config)
      result[sectionId] = {
        sourceId: source.pageId,
        sectionId,
        config,
        source,
        blocks,
      }
    }
    for (const id of cachedTableConfigs.keys()) {
      if (!liveIds.has(id)) cachedTableConfigs.delete(id)
    }
    return result
  })
}

export const blockTablesState = new BlockTablesState()

export function blockTableSourceForSection(
  sectionId: string,
): BlockTableSource | null {
  return blockTablesState.sources[sectionId] ?? null
}

export function blockTableForSection(
  sectionId: string,
): BlockTableState | null {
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

function ensureWritableTable(
  document: WasmCrdtDocument,
  source: BlockTableSource,
  _made: (update: Uint8Array) => void,
): string | null {
  if (source.view) return null
  if (source.container !== null) {
    if (readBlock(document, source.container) === null) {
      throw new Error('The canvas of this table is no longer on the page')
    }
    if (readBlock(document, source.blockId) === null) {
      throw new Error('This table is no longer on the canvas')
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

export interface TableRowHistoryHooks {
  onUndo?: () => Promise<void> | void
  onRedo?: () => Promise<void> | void
}

export function addTableRowBlock(
  sectionId: string,
  rowId: TableRowKey = newRowId(),
  beforeRowId: string | null = null,
  historyHooks?: TableRowHistoryHooks,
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
        const undone = writePageBlocksOutcome((document, made) => {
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
        if (undone.sent) return historyHooks?.onUndo?.()
      },
      redo: () => {
        if (!sameOpenPage(source.pageId)) return
        const redone = writePageBlocksOutcome((document, made) => {
          const tableId = ensureWritableTable(document, source, made)
          if (!tableId) return
          const before = beforeIfShown(document, tableId, undoBeforeId)
          made(
            document.addBlocks(
              JSON.stringify([{ block: capturedRow, parent: tableId, before }]),
            ),
          )
        })
        if (redone.sent) return historyHooks?.onRedo?.()
      },
    })
  }
  return write
}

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
    const existing = blocks.find(
      (block) => block.id === rowId && isRowBlock(block),
    )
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

export function addTableColumnBlock(
  sectionId: string,
  column: { id: ColumnId; name: string; type: PropertyType; wrap?: boolean },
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
    ...(isTextualColumnType(column.type) && column.wrap === false
      ? { wrap: false }
      : {}),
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

export function updateTableColumnBlock(
  sectionId: string,
  columnId: ColumnId,
  update: {
    name: string
    type: PropertyType
    wrap?: boolean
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
    const oldWrap = existing.wrap !== false
    const nextWrap = isTextualColumnType(update.type)
      ? (update.wrap ?? oldWrap)
      : true
    const nameChanged = oldName !== update.name
    const typeChanged = oldType !== update.type
    const wrapChanged = oldWrap !== nextWrap
    if (!nameChanged && !typeChanged && !wrapChanged) return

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
    if (wrapChanged) {
      colForward.wrap = nextWrap
      colUndo.wrap = oldWrap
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
          const converted = tableColumnConvertedValue(
            row[columnId],
            update.type,
          )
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
    if (
      !blocks.some((block) => block.id === columnId && isColumnBlock(block))
    ) {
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
