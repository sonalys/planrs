import { tick } from 'svelte'
import { rowDropTargetAtY } from '@/lib/drag/arrange'
import { setDragPreview } from '@/lib/drag/dragImage'
import { beginInternalDrag, endInternalDrag } from '@/lib/drag/internalDrag'
import { moveItemByOffset, reorderItems } from '@/lib/drag/reorder'
import {
  type ColumnId,
  type DocumentId,
  newRowId,
  type TableRowKey,
  tryTableRowKey,
} from '@/lib/models/ids'
import type {
  TableColumnConfig,
  TableRowConfig,
  TableSectionConfig,
} from '@/lib/models/types'
import {
  focusBlockEnd,
  focusTableCell,
} from '@/lib/navigation/focusNavigation'
import {
  adjacentTableCell,
  type TableCellDirection,
  tableCellDisplayEmpty,
  tableCellKey,
} from '@/lib/table/tableCells'
import { accessState, requirePageWrite } from '@/lib/app/core/access.svelte'
import {
  addTableRowBlock,
  blockTableConfig,
  moveTableRowBlock,
  removeTableRowBlock,
} from './blockTables.svelte'
import { workspace } from '@/lib/app/core/connection.svelte'
import { documentSummary } from '@/lib/app/core/documents.svelte'
import { focusAdjacentPageSection } from './pageSections.svelte'
import {
  activateTableSection,
  startTableCellEdit,
  tableCellsState,
} from './tableCells.svelte'
import { tableDataState } from './tableData.svelte'

class TableRowsState {
  tableRowDrag = $state<TableRowKey | null>(null)
  tableRowDragSection = $state<string | null>(null)
  tableRowDrop = $state<{
    rowRef: TableRowKey
    after: boolean
  } | null>(null)
}

export const tableRowsState = new TableRowsState()

/**
 * The document `id` is placed under. Asks when no summary is held, as
 * happens offline, and rejects when that lookup fails.
 * Preserved for canvas object parts and page duplication until DR-0060 stage 5.
 */
export async function documentParent(id: DocumentId): Promise<string | null> {
  const known = documentSummary(id) ?? (await workspace.getDocument(id))
  const parent = known?.properties.parent
  return typeof parent === 'string' ? parent : null
}

function isTableRowEmpty(row: TableRowConfig): boolean {
  return Object.values(row.cells).every((value) => tableCellDisplayEmpty(value))
}

/**
 * FR-TABLE-023, FR-TABLE-096, FR-TABLE-100: the "+ Add row" control focuses
 * and opens inline editing on an existing trailing blank row, or adds a plain
 * `row` block in one atomic page update and focuses its first cell.
 */
export function addTableRow(sectionId: string): void {
  if (!requirePageWrite()) return
  activateTableSection(sectionId)
  const config = blockTableConfig(sectionId)
  const column = config.columns[0]
  if (!column) return
  const last = config.rows[config.rows.length - 1]
  if (last && isTableRowEmpty(last)) {
    focusTableCell(last.id, column.id, sectionId)
    startTableCellEdit(last.id, column, sectionId)
    return
  }
  const rowId = newRowId()
  const write = addTableRowBlock(sectionId, rowId)
  if (!write.sent) return
  void tick().then(() => {
    focusTableCell(rowId, column.id, sectionId)
  })
}

export function tableCellSelector(
  rowRef: TableRowKey,
  columnId: ColumnId,
): string {
  return `[data-table-cell="${CSS.escape(tableCellKey(rowRef, columnId))}"]`
}

/**
 * Put focus back on the control that asked for a reorder or a column save.
 * The browser drops focus when the focused element is moved or replaced, so
 * without this the next key press would go to the page instead.
 */
export async function refocusInTable(
  sectionId: string | undefined,
  selector: string,
): Promise<void> {
  await tick()
  document
    .querySelector<HTMLElement>(
      sectionId
        ? `[data-page-section="${CSS.escape(sectionId)}"] ${selector}`
        : selector,
    )
    ?.focus()
}

export function moveViewTableCellFocus(
  config: TableSectionConfig,
  rowRef: TableRowKey,
  column: TableColumnConfig,
  direction: TableCellDirection,
  cell: HTMLElement,
): void {
  const sectionId = cell.closest<HTMLElement>('[data-page-section]')?.dataset
    .pageSection
  const next = adjacentTableCell(config, rowRef, column.id, direction)
  if (next) {
    focusTableCell(next.rowRef, next.columnId, sectionId)
    return
  }
  if (!sectionId) return
  if (direction === 'up') focusAdjacentPageSection(sectionId, -1)
  else if (direction === 'down' && !focusAdjacentPageSection(sectionId, 1)) {
    focusBlockEnd(sectionId)
  }
}

export async function removeTableRow(
  row: TableRowConfig,
  sectionIdOrOptions:
    | string
    | { recordHistory?: boolean }
    | undefined = tableDataState.tableSection?.id,
  options: { recordHistory?: boolean } = {},
): Promise<void> {
  const sectionId =
    typeof sectionIdOrOptions === 'string'
      ? sectionIdOrOptions
      : tableDataState.tableSection?.id
  const resolvedOptions =
    typeof sectionIdOrOptions === 'object' && sectionIdOrOptions !== null
      ? sectionIdOrOptions
      : options
  if (!requirePageWrite() || !sectionId) return
  removeTableRowBlock(sectionId, row.id, resolvedOptions)
  if (tableCellsState.tableCellEdit?.rowRef === row.id) {
    tableCellsState.tableCellEdit = null
  }
}

export async function moveTableRow(
  rowRef: TableRowKey,
  offset: number,
  refocus?: string,
  sectionId: string | undefined = tableDataState.tableSection?.id,
): Promise<void> {
  if (!requirePageWrite() || !sectionId) return
  const rows = blockTableConfig(sectionId).rows
  const moved = moveItemByOffset(
    rows,
    rows.findIndex((row) => row.id === rowRef),
    offset,
  )
  if (!moved) return
  const newIndex = moved.findIndex((row) => row.id === rowRef)
  const beforeRowId = moved[newIndex + 1]?.id ?? null
  const write = moveTableRowBlock(sectionId, rowRef, beforeRowId)
  if (write.sent && refocus) await refocusInTable(sectionId, refocus)
}

export function handleTableRowReorderKeydown(
  event: KeyboardEvent,
  rowRef: TableRowKey,
  sectionId?: string,
): void {
  if (!event.altKey) return
  if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
  event.preventDefault()
  void moveTableRow(
    rowRef,
    event.key === 'ArrowUp' ? -1 : 1,
    `[data-table-row-drag="${CSS.escape(rowRef)}"]`,
    sectionId,
  )
}

export function beginTableRowDrag(event: DragEvent, rowRef: TableRowKey): void {
  if (!requirePageWrite()) return
  const row =
    event.currentTarget instanceof HTMLElement ? event.currentTarget : null
  const sectionId =
    row
      ?.closest<HTMLElement>('[data-page-section]')
      ?.getAttribute('data-page-section') ??
    tableDataState.tableSection?.id ??
    null
  if (!sectionId) return
  if (!blockTableConfig(sectionId).rows.some((entry) => entry.id === rowRef)) {
    return
  }
  if (row) setDragPreview(event, row)
  tableRowsState.tableRowDrag = rowRef
  tableRowsState.tableRowDragSection = sectionId
  tableRowsState.tableRowDrop = null
  beginInternalDrag(event.dataTransfer)
}

export function endTableRowDrag(): void {
  tableRowsState.tableRowDrag = null
  tableRowsState.tableRowDragSection = null
  tableRowsState.tableRowDrop = null
  endInternalDrag()
}

export function dragOverTableRow(event: DragEvent, _rowRef: TableRowKey): void {
  if (!accessState.pageCanWrite || !tableRowsState.tableRowDrag) return
  event.preventDefault()
  event.stopPropagation()
  tableRowsState.tableRowDrop = tableRowDropAtY(event.clientY)
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
}

/**
 * The row under the pointer is decided by the pointer's height alone, so a
 * drop works over any column or the row gutter. A row drag only targets the
 * table it started from: once the pointer leaves that table vertically, the
 * placeholder disappears instead of following the pointer over other blocks.
 */
export function tableRowDropAtY(clientY: number): {
  rowRef: TableRowKey
  after: boolean
} | null {
  if (!tableRowsState.tableRowDrag) return null
  const source = tableRowsState.tableRowDragSection
    ? document.querySelector<HTMLElement>(
        `section[data-page-section="${CSS.escape(tableRowsState.tableRowDragSection)}"] tr[data-table-row-ref="${CSS.escape(tableRowsState.tableRowDrag)}"]`,
      )
    : document.querySelector<HTMLElement>(
        `tr[data-table-row-ref="${CSS.escape(tableRowsState.tableRowDrag)}"]`,
      )
  const table = source?.closest('table')
  if (!table) return null
  const bounds = table.getBoundingClientRect()
  if (clientY < bounds.top || clientY > bounds.bottom) return null
  const rows = Array.from(
    table.querySelectorAll<HTMLElement>('tbody tr[data-table-row-ref]'),
  ).flatMap((row) => {
    const rowRef = tryTableRowKey(row.dataset.tableRowRef)
    if (!rowRef) return []
    const rect = row.getBoundingClientRect()
    return [{ value: rowRef, top: rect.top, height: rect.height }]
  })
  const target = rowDropTargetAtY(rows, clientY)
  return target ? { rowRef: target.value, after: target.after } : null
}

export function dropTableRow(event: DragEvent, _rowRef: TableRowKey): void {
  if (!accessState.pageCanWrite || !tableRowsState.tableRowDrag) return
  event.preventDefault()
  event.stopPropagation()
  dropTableRowAtY(event.clientY)
}

export function dropTableRowAtY(clientY: number): void {
  if (!accessState.pageCanWrite || !tableRowsState.tableRowDrag) return
  const sourceRef = tableRowsState.tableRowDrag
  const sectionId =
    tableRowsState.tableRowDragSection ?? tableDataState.tableSection?.id
  const drop = tableRowDropAtY(clientY)
  endTableRowDrag()
  if (!drop || !sectionId) return
  reorderTableRow(sectionId, sourceRef, drop.rowRef, drop.after)
}

function reorderTableRow(
  sectionId: string,
  sourceRef: TableRowKey,
  targetRef: TableRowKey,
  after: boolean,
): void {
  if (!requirePageWrite()) return
  const rows = blockTableConfig(sectionId).rows
  const reordered = reorderItems(
    rows,
    rows.findIndex((row) => row.id === sourceRef),
    rows.findIndex((row) => row.id === targetRef),
    after,
  )
  if (!reordered) return
  const newIndex = reordered.findIndex((row) => row.id === sourceRef)
  const beforeRowId = reordered[newIndex + 1]?.id ?? null
  moveTableRowBlock(sectionId, sourceRef, beforeRowId)
}
