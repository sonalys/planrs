import { tick } from 'svelte'
import { rowDropTargetAtY } from '@/lib/drag/arrange'
import { setDragPreview } from '@/lib/drag/dragImage'
import { beginInternalDrag, endInternalDrag } from '@/lib/drag/internalDrag'
import { moveItemByOffset, reorderItems } from '@/lib/drag/reorder'
import {
  type ColumnId,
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
  revealCaretInView,
  type ScrollDirection,
} from '@/lib/navigation/caretScroll'
import { focusBlockEnd, focusTableCell } from '@/lib/navigation/focusNavigation'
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

function isTableRowEmpty(row: TableRowConfig): boolean {
  return Object.values(row.cells).every((value) => tableCellDisplayEmpty(value))
}

export function addTableRow(
  sectionId: string,
  options: { allowBlank?: boolean } = {},
): void {
  if (!requirePageWrite()) return
  activateTableSection(sectionId)
  const config = blockTableConfig(sectionId)
  const column = config.columns[0]
  if (!column) return
  const last = config.rows[config.rows.length - 1]
  if (!options.allowBlank && last && isTableRowEmpty(last)) {
    focusTableCell(last.id, column.id, sectionId, 1)
    startTableCellEdit(last.id, column, sectionId)
    return
  }
  const rowId = newRowId()
  const write = addTableRowBlock(sectionId, rowId)
  if (!write.sent) return
  void tick().then(() => {
    focusTableCell(rowId, column.id, sectionId, 1)
  })
}

export function tableCellSelector(
  rowRef: TableRowKey,
  columnId: ColumnId,
): string {
  return `[data-table-cell="${CSS.escape(tableCellKey(rowRef, columnId))}"]`
}

export async function refocusInTable(
  sectionId: string | undefined,
  selector: string,
  scrollDirection: ScrollDirection = 0,
): Promise<void> {
  await tick()
  const element = document.querySelector<HTMLElement>(
    sectionId
      ? `[data-page-section="${CSS.escape(sectionId)}"] ${selector}`
      : selector,
  )
  if (!element) return
  element.focus({ preventScroll: true })
  revealCaretInView(element, scrollDirection)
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
    const scrollDirection =
      direction === 'up' ? -1 : direction === 'down' ? 1 : 0
    focusTableCell(next.rowRef, next.columnId, sectionId, scrollDirection)
    return
  }
  if (!sectionId) return
  if (direction === 'up') focusAdjacentPageSection(sectionId, -1)
  else if (direction === 'down' && !focusAdjacentPageSection(sectionId, 1)) {
    focusBlockEnd(sectionId, 1)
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
  if (write.sent && refocus) {
    await refocusInTable(sectionId, refocus, offset < 0 ? -1 : 1)
  }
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
    (event.target instanceof Element
      ? event.target.closest<HTMLElement>('tr[data-table-row-ref]')
      : null) ??
    (event.currentTarget instanceof HTMLElement ? event.currentTarget : null)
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
  const table =
    source?.closest('table') ??
    (tableRowsState.tableRowDragSection
      ? document.querySelector<HTMLElement>(
          `section[data-page-section="${CSS.escape(tableRowsState.tableRowDragSection)}"] table.data-table`,
        )
      : null)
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
