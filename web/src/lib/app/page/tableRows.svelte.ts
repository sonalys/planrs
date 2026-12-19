import { tick } from 'svelte'
import { rowDropTargetAtY } from '@/lib/drag/arrange'
import { setDragPreview } from '@/lib/drag/dragImage'
import { beginInternalDrag, endInternalDrag } from '@/lib/drag/internalDrag'
import { moveItemByOffset, reorderItems } from '@/lib/drag/reorder'
import {
  type ColumnId,
  newRowId,
  type TableRowKey,
  tryColumnId,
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
import type { RowMenuAction } from '@/lib/table/tableEditors'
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
import { displayedTableConfig, isSectionTableSorted } from './tableSort.svelte'

export interface TableRowMenuState {
  sectionId: string
  rowRef: TableRowKey
  anchor: HTMLElement | null
  point: { x: number; y: number } | null
  enter: boolean
}

class TableRowsState {
  tableRowMenu = $state<TableRowMenuState | null>(null)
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

export type TableRowReturnFocus =
  | { kind: 'cell'; rowRef: TableRowKey; columnId: ColumnId }
  | { kind: 'column'; columnId: ColumnId }
  | { kind: 'selector'; selector: string }

export interface AddTableRowOptions {
  allowBlank?: boolean
  beforeRowId?: TableRowKey | null
  afterRowId?: TableRowKey | null
  returnFocus?: TableRowReturnFocus | null
}

function captureTableFocus(sectionId: string): TableRowReturnFocus | null {
  const active = document.activeElement
  if (!(active instanceof HTMLElement)) return null
  const activeSection = active
    .closest<HTMLElement>('[data-page-section]')
    ?.getAttribute('data-page-section')
  if (activeSection !== undefined && activeSection !== sectionId) return null
  const cell = active.closest<HTMLElement>('.table-cell[data-table-row-ref]')
  if (cell) {
    const rowRef = tryTableRowKey(cell.dataset.tableRowRef)
    const columnId = tryColumnId(cell.dataset.tableColumnId)
    if (rowRef && columnId) return { kind: 'cell', rowRef, columnId }
  }
  const columnHeader = active.closest<HTMLElement>('[data-table-column]')
  if (columnHeader) {
    const columnId = tryColumnId(columnHeader.dataset.tableColumn)
    if (columnId) return { kind: 'column', columnId }
  }
  const dragHandle = active.closest<HTMLElement>('[data-table-row-drag]')
  if (dragHandle?.dataset.tableRowDrag) {
    return {
      kind: 'selector',
      selector: `[data-table-row-drag="${CSS.escape(dragHandle.dataset.tableRowDrag)}"]`,
    }
  }
  if (active.closest('.table-add-row')) {
    return { kind: 'selector', selector: '.table-add-row' }
  }
  if (active.closest('[data-table-add-column]')) {
    return { kind: 'selector', selector: '[data-table-add-column]' }
  }
  return null
}

function focusSectionSelector(
  sectionId: string,
  selector: string,
): boolean {
  const scoped = document.querySelector<HTMLElement>(
    `[data-page-section="${CSS.escape(sectionId)}"] ${selector}`,
  )
  const target = scoped ?? document.querySelector<HTMLElement>(selector)
  if (!target) return false
  target.focus({ preventScroll: true })
  revealCaretInView(target, 0)
  return true
}

async function restoreTableFocusAfterRowUndo(
  sectionId: string,
  target: TableRowReturnFocus | null,
  fallbackRowId: TableRowKey | null,
  fallbackColumnId: ColumnId,
): Promise<void> {
  await tick()
  if (target?.kind === 'cell') {
    if (focusTableCell(target.rowRef, target.columnId, sectionId, 0)) return
    if (focusTableCell(target.rowRef, target.columnId, null, 0)) return
  } else if (target?.kind === 'column') {
    if (
      focusSectionSelector(
        sectionId,
        `[data-table-column="${CSS.escape(target.columnId)}"]`,
      )
    ) {
      return
    }
  } else if (target?.kind === 'selector') {
    if (focusSectionSelector(sectionId, target.selector)) return
  }
  const config = displayedTableConfig(sectionId)
  const fallbackColumn =
    config.columns.find((entry) => entry.id === fallbackColumnId) ??
    config.columns[0]
  if (fallbackColumn) {
    const row =
      (fallbackRowId
        ? config.rows.find((entry) => entry.id === fallbackRowId)
        : undefined) ?? config.rows[0]
    if (row && focusTableCell(row.id, fallbackColumn.id, sectionId, 0)) return
    if (row && focusTableCell(row.id, fallbackColumn.id, null, 0)) return
    if (
      focusSectionSelector(
        sectionId,
        `[data-table-column="${CSS.escape(fallbackColumn.id)}"]`,
      )
    ) {
      return
    }
  }
  focusSectionSelector(sectionId, '.table-add-row')
}

export function addTableRow(
  sectionId: string,
  options: AddTableRowOptions = {},
): void {
  if (!requirePageWrite()) return
  const returnFocus =
    options.returnFocus !== undefined
      ? options.returnFocus
      : captureTableFocus(sectionId)
  activateTableSection(sectionId)
  const config = blockTableConfig(sectionId)
  const column = config.columns[0]
  if (!column) return
  const explicitBeforeRowId = options.beforeRowId ?? null
  const afterRowId = explicitBeforeRowId ? null : (options.afterRowId ?? null)
  const last = config.rows[config.rows.length - 1]
  if (
    !options.allowBlank &&
    !explicitBeforeRowId &&
    !afterRowId &&
    last &&
    isTableRowEmpty(last)
  ) {
    focusTableCell(last.id, column.id, sectionId, 1)
    startTableCellEdit(last.id, column, sectionId)
    return
  }
  const afterIndex = afterRowId
    ? config.rows.findIndex((row) => row.id === afterRowId)
    : -1
  const beforeRowId =
    explicitBeforeRowId ??
    (afterIndex >= 0 ? (config.rows[afterIndex + 1]?.id ?? null) : null)
  const rowId = newRowId()
  const scrollDirection: ScrollDirection = explicitBeforeRowId ? -1 : 1
  const fallbackColumnId =
    returnFocus?.kind === 'cell' || returnFocus?.kind === 'column'
      ? returnFocus.columnId
      : column.id
  const write = addTableRowBlock(sectionId, rowId, beforeRowId, {
    onUndo: () => {
      if (tableCellsState.tableCellEdit?.rowRef === rowId) {
        tableCellsState.tableCellEdit = null
      }
      return restoreTableFocusAfterRowUndo(
        sectionId,
        returnFocus,
        explicitBeforeRowId ?? afterRowId ?? last?.id ?? null,
        fallbackColumnId,
      )
    },
    onRedo: async () => {
      await tick()
      focusTableCell(rowId, column.id, sectionId, scrollDirection)
    },
  })
  if (!write.sent) return
  void tick().then(() => {
    focusTableCell(rowId, column.id, sectionId, scrollDirection)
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

export function openTableRowMenu(
  sectionId: string,
  rowRef: TableRowKey,
  options: {
    anchor?: HTMLElement | null
    point?: { x: number; y: number } | null
    enter?: boolean
  } = {},
): void {
  if (!accessState.pageCanWrite) return
  activateTableSection(sectionId)
  tableRowsState.tableRowMenu = {
    sectionId,
    rowRef,
    anchor: options.anchor ?? null,
    point: options.point ?? null,
    enter: options.enter ?? false,
  }
}

export function toggleTableRowMenu(
  sectionId: string,
  rowRef: TableRowKey,
  anchor: HTMLElement,
  enter: boolean,
): void {
  if (!accessState.pageCanWrite) return
  if (
    tableRowsState.tableRowMenu?.sectionId === sectionId &&
    tableRowsState.tableRowMenu?.rowRef === rowRef &&
    tableRowsState.tableRowMenu?.anchor === anchor
  ) {
    closeTableRowMenu(true)
    return
  }
  openTableRowMenu(sectionId, rowRef, { anchor, enter })
}

export function closeTableRowMenu(restoreFocus: boolean): void {
  const menu = tableRowsState.tableRowMenu
  tableRowsState.tableRowMenu = null
  if (!restoreFocus || !menu) return
  if (menu.anchor?.isConnected) {
    menu.anchor.focus({ preventScroll: true })
    revealCaretInView(menu.anchor, 0)
    return
  }
  const firstColumn = blockTableConfig(menu.sectionId).columns[0]
  if (firstColumn) {
    focusTableCell(menu.rowRef, firstColumn.id, menu.sectionId, 0)
  }
}

export function runTableRowMenuAction(action: RowMenuAction): void {
  const menu = tableRowsState.tableRowMenu
  if (!menu) return
  const { sectionId, rowRef, anchor } = menu
  const config = blockTableConfig(sectionId)
  const index = config.rows.findIndex((entry) => entry.id === rowRef)
  const row = config.rows[index]
  tableRowsState.tableRowMenu = null
  if (!row) return
  const firstColumn = config.columns[0]
  const moveRefocus = anchor
    ? `[data-table-row-drag="${CSS.escape(rowRef)}"]`
    : firstColumn
      ? tableCellSelector(rowRef, firstColumn.id)
      : undefined
  switch (action) {
    case 'insert-above':
      addTableRow(sectionId, { allowBlank: true, beforeRowId: rowRef })
      break
    case 'insert-below':
      addTableRow(sectionId, { allowBlank: true, afterRowId: rowRef })
      break
    case 'move-up':
      void moveTableRow(rowRef, -1, moveRefocus, sectionId)
      break
    case 'move-down':
      void moveTableRow(rowRef, 1, moveRefocus, sectionId)
      break
    case 'delete': {
      const displayedBefore = displayedTableConfig(sectionId, config)
      const displayedIndex = displayedBefore.rows.findIndex(
        (entry) => entry.id === rowRef,
      )
      void removeTableRow(row, sectionId).then(async () => {
        await tick()
        const after = displayedTableConfig(sectionId)
        const targetIndex = displayedIndex >= 0 ? displayedIndex : index
        const nextRow =
          after.rows[targetIndex] ??
          after.rows[Math.max(0, targetIndex - 1)] ??
          null
        const col = after.columns[0]
        if (nextRow && col && focusTableCell(nextRow.id, col.id, sectionId, 0)) {
          return
        }
        focusSectionSelector(sectionId, '.table-add-row')
      })
      break
    }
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
  const config = blockTableConfig(sectionId)
  if (isSectionTableSorted(sectionId, config)) return
  const rows = config.rows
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
  const config = blockTableConfig(sectionId)
  if (isSectionTableSorted(sectionId, config)) return
  if (!config.rows.some((entry) => entry.id === rowRef)) {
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
  const config = blockTableConfig(sectionId)
  if (isSectionTableSorted(sectionId, config)) return
  const rows = config.rows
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
