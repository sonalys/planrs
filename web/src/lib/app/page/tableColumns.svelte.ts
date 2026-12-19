import { tick } from 'svelte'
import { setDragPreview } from '@/lib/drag/dragImage'
import { beginInternalDrag, endInternalDrag } from '@/lib/drag/internalDrag'
import { moveItemByOffset, reorderItems } from '@/lib/drag/reorder'
import { type ColumnId, newColumnId } from '@/lib/models/ids'
import {
  isTextualColumnType,
  tableColumnType,
} from '@/lib/models/page/properties'
import type { TableColumnConfig } from '@/lib/models/types'
import {
  revealCaretInView,
  type ScrollDirection,
} from '@/lib/navigation/caretScroll'
import { focusBlockEnd, focusTableCell } from '@/lib/navigation/focusNavigation'
import { requestColumnWidthReset } from '@/lib/table/columnResize.svelte'
import {
  type TableColumnTypeChangeChoice,
  tableColumnNameConflict,
  tableColumnTypeChangeChoices,
  tableColumnTypeChangeChosen,
} from '@/lib/table/tableCells'
import type {
  ColumnMenuAction,
  TableColumnEditorState,
} from '@/lib/table/tableEditors'
import { accessState, requirePageWrite } from '@/lib/app/core/access.svelte'
import {
  addTableColumnBlock,
  blockTableConfig,
  moveTableColumnBlock,
  removeTableColumnBlock,
  updateTableColumnBlock,
} from './blockTables.svelte'
import { isCanvasSection } from '@/lib/app/canvas/canvasSections.svelte'
import { requestConfirm } from '@/lib/app/core/dialogs.svelte'
import { showWarning } from '@/lib/app/core/notices.svelte'
import {
  focusAdjacentPageSection,
  removeBlockAtEnd,
} from './pageSections.svelte'
import { tableCellCanWrite, tableCellsState } from './tableCells.svelte'
import { tableDataState } from './tableData.svelte'
import { displayedTableConfig } from './tableSort.svelte'
import { addTableRow, refocusInTable, tableRowsState } from './tableRows.svelte'

class TableColumnsState {
  tableColumnEditor = $state<TableColumnEditorState | null>(null)
  tableColumnMenu = $state<{
    columnId: ColumnId
    anchor: string
    enter: boolean
    hasWidth: boolean
    anyWidth: boolean
  } | null>(null)
  tableColumnDrag = $state<ColumnId | null>(null)
  tableColumnDrop = $state<{
    columnId: ColumnId
    after: boolean
  } | null>(null)
}

export const tableColumnsState = new TableColumnsState()

export function openNewTableColumn(
  insertIndex: number | null = null,
  anchor = '[data-table-add-column]',
): void {
  if (!requirePageWrite()) return
  if (
    tableColumnsState.tableColumnEditor?.mode === 'new' &&
    tableColumnsState.tableColumnEditor.insertIndex === insertIndex &&
    tableColumnsState.tableColumnEditor.anchor === anchor
  ) {
    closeTableColumnEditor()
    return
  }
  tableColumnsState.tableColumnEditor = {
    mode: 'new',
    columnId: null,
    anchor,
    name: '',
    type: 'string',
    wrap: true,
    change: null,
    insertIndex,
    error: '',
  }
}

function openEditTableColumn(column: TableColumnConfig): void {
  if (!accessState.pageCanWrite) return
  if (tableColumnsState.tableColumnEditor?.columnId === column.id) {
    closeTableColumnEditor()
    return
  }
  tableColumnsState.tableColumnEditor = {
    mode: 'edit',
    columnId: column.id,
    anchor: `[data-table-column="${CSS.escape(column.id)}"]`,
    name: column.name,
    type: tableColumnType(column.type),
    wrap: column.wrap !== false,
    change: null,
    insertIndex: null,
    error: '',
  }
}

export function closeTableColumnEditor(): void {
  tableColumnsState.tableColumnEditor = null
}

function tableColumnHeaderSelector(columnId: ColumnId): string {
  return `[data-table-column="${CSS.escape(columnId)}"]`
}

export function toggleTableColumnMenu(
  header: HTMLElement,
  columnId: ColumnId,
  enter: boolean,
): void {
  if (!accessState.pageCanWrite) return
  if (tableColumnsState.tableColumnMenu?.columnId === columnId) {
    closeTableColumnMenu(true)
    return
  }
  if (tableColumnsState.tableColumnEditor) closeTableColumnEditor()
  tableRowsState.tableRowMenu = null
  const cell = header.closest('th')
  tableColumnsState.tableColumnMenu = {
    columnId,
    anchor: tableColumnHeaderSelector(columnId),
    enter,
    hasWidth: cell !== null && cell.style.width !== '',
    anyWidth:
      header.closest('table')?.classList.contains('fixed-columns') === true,
  }
}
export function closeStaleTableColumnMenu() {
  const menu = tableColumnsState.tableColumnMenu
  if (!menu) return
  if (
    !accessState.pageCanWrite ||
    !tableDataState.tableConfig.columns.some(
      (column) => column.id === menu.columnId,
    )
  ) {
    tableColumnsState.tableColumnMenu = null
  }
}

export function dismissTableColumnEditor(): void {
  const editor = tableColumnsState.tableColumnEditor
  const inside = document.activeElement?.closest('.table-column-editor') != null
  closeTableColumnEditor()
  if (!editor || !inside) return
  const anchor = editor.anchor
  void tick().then(() => {
    const target = document.querySelector<HTMLElement>(anchor)
    if (!target) return
    target.focus({ preventScroll: true })
    revealCaretInView(target, 0)
  })
}

export function closeTableColumnMenu(restoreFocus: boolean): void {
  const menu = tableColumnsState.tableColumnMenu
  tableColumnsState.tableColumnMenu = null
  if (restoreFocus && menu) {
    const target = document.querySelector<HTMLElement>(menu.anchor)
    if (!target) return
    target.focus({ preventScroll: true })
    revealCaretInView(target, 0)
  }
}

export function runTableColumnMenuAction(action: ColumnMenuAction): void {
  const menu = tableColumnsState.tableColumnMenu
  if (!menu) return
  const index = tableDataState.tableConfig.columns.findIndex(
    (entry) => entry.id === menu.columnId,
  )
  const column = tableDataState.tableConfig.columns[index]
  if (action === 'toggle-wrap') {
    const sectionId = tableDataState.tableSection?.id
    if (column && sectionId && isTextualColumnType(column.type)) {
      updateTableColumnBlock(sectionId, column.id, {
        name: column.name,
        type: column.type,
        wrap: column.wrap === false,
        change: null,
      })
    }
    return
  }
  closeTableColumnMenu(true)
  if (!column) return
  const header = document.querySelector(menu.anchor)
  switch (action) {
    case 'edit':
      openEditTableColumn(column)
      break
    case 'insert-left':
      openNewTableColumn(index, menu.anchor)
      break
    case 'insert-right':
      openNewTableColumn(index + 1, menu.anchor)
      break
    case 'move-left':
      void moveTableColumn(column.id, -1, menu.anchor)
      break
    case 'move-right':
      void moveTableColumn(column.id, 1, menu.anchor)
      break
    case 'reset-width':
      if (header) requestColumnWidthReset(header, column.id)
      break
    case 'reset-all-widths':
      if (header) requestColumnWidthReset(header, null)
      break
    case 'delete':
      removeTableColumn(column.id)
      break
  }
}

export function handleTableColumnHeaderKeydown(
  event: KeyboardEvent,
  columnId: ColumnId,
): void {
  if (
    (event.ctrlKey || event.metaKey) &&
    !event.altKey &&
    !event.shiftKey &&
    !event.isComposing &&
    event.key === 'Enter'
  ) {
    const sectionId =
      (event.currentTarget as HTMLElement).closest<HTMLElement>(
        '[data-page-section]',
      )?.dataset.pageSection ?? tableDataState.tableSection?.id
    if (sectionId && tableCellCanWrite(sectionId)) {
      event.preventDefault()
      event.stopPropagation()
      tableColumnsState.tableColumnMenu = null
      addTableRow(sectionId, {
        allowBlank: true,
        returnFocus: { kind: 'column', columnId },
      })
    }
    return
  }
  if (event.ctrlKey || event.metaKey || event.shiftKey) return
  if (event.altKey) {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
    event.preventDefault()
    tableColumnsState.tableColumnMenu = null
    void moveTableColumn(
      columnId,
      event.key === 'ArrowLeft' ? -1 : 1,
      tableColumnHeaderSelector(columnId),
    )
    return
  }
  if (event.isComposing) return
  const sectionId = (event.currentTarget as HTMLElement).closest<HTMLElement>(
    '[data-page-section]',
  )?.dataset.pageSection
  const config = sectionId
    ? blockTableConfig(sectionId)
    : tableDataState.tableConfig
  const columns = config.columns
  const index = columns.findIndex((entry) => entry.id === columnId)
  const column = columns[index]
  if (!column) return
  switch (event.key) {
    case 'Enter': {
      event.preventDefault()
      if (event.repeat || !accessState.pageCanWrite) return
      tableColumnsState.tableColumnMenu = null
      if (tableColumnsState.tableColumnEditor?.columnId !== columnId) {
        openEditTableColumn(column)
      }
      return
    }
    case 'ArrowLeft':
    case 'ArrowRight': {
      event.preventDefault()
      const next = columns[index + (event.key === 'ArrowLeft' ? -1 : 1)]
      if (next) focusTableColumnHeader(next.id, sectionId, 0)
      return
    }
    case 'ArrowDown': {
      event.preventDefault()
      const first = displayedTableConfig(sectionId, config).rows[0]
      if (first) {
        focusTableCell(first.id, columnId, sectionId, 1)
      } else if (sectionId && !focusAdjacentPageSection(sectionId, 1)) {
        focusBlockEnd(sectionId, 1)
      }
      return
    }
    case 'ArrowUp':
      event.preventDefault()
      if (sectionId) focusAdjacentPageSection(sectionId, -1)
      return
  }
}

export function focusTableColumnHeader(
  columnId: ColumnId,
  sectionId?: string | null,
  scrollDirection?: ScrollDirection,
): boolean {
  const header = tableColumnHeaderSelector(columnId)
  const element = document.querySelector<HTMLElement>(
    sectionId
      ? `[data-page-section="${CSS.escape(sectionId)}"] ${header}`
      : header,
  )
  if (!element) return false
  element.focus({ preventScroll: true })
  revealCaretInView(element, scrollDirection)
  return true
}

export function tableColumnEditorUnpublished(
  editor: NonNullable<typeof tableColumnsState.tableColumnEditor>,
): boolean {
  if (editor.mode === 'new') {
    return editor.name !== '' || editor.type !== 'string' || !editor.wrap
  }
  const column = tableDataState.tableConfig.columns.find(
    (entry) => entry.id === editor.columnId,
  )
  return (
    !column ||
    column.name !== editor.name.trim() ||
    tableColumnType(column.type) !== editor.type ||
    (isTextualColumnType(editor.type) && (column.wrap !== false) !== editor.wrap)
  )
}

export async function saveTableColumn(): Promise<void> {
  const editor = tableColumnsState.tableColumnEditor
  if (!editor) return
  const sectionId = tableDataState.tableSection?.id
  if (!sectionId) return
  const name = editor.name.trim()
  if (name === '') {
    editor.error = 'Give the column a name.'
    return
  }
  const config = blockTableConfig(sectionId)
  const existing = config.columns.find(
    (current) => current.id === editor.columnId,
  )
  const conflict =
    existing?.name.trim().toLowerCase() === name.toLowerCase()
      ? null
      : tableColumnNameConflict(config.columns, name, editor.columnId)
  if (conflict) {
    editor.error = `This table already has a column named "${conflict.name}".`
    return
  }
  let savedColumnId: ColumnId
  let ok = false
  if (editor.mode === 'edit' && editor.columnId && existing) {
    savedColumnId = editor.columnId
    const nextColumn: TableColumnConfig = {
      id: editor.columnId,
      name,
      type: editor.type,
    }
    const choices = tableColumnTypeChangeChoices(config, nextColumn)
    const change = tableColumnTypeChangeChosen(choices, editor.change)
    const nextWrap = isTextualColumnType(editor.type) ? editor.wrap : true
    const unchanged =
      existing.name === name &&
      tableColumnType(existing.type) === editor.type &&
      (existing.wrap !== false) === nextWrap
    if (unchanged) {
      ok = true
    } else {
      const write = updateTableColumnBlock(sectionId, editor.columnId, {
        name,
        type: editor.type,
        wrap: nextWrap,
        change,
      })
      ok = write.sent && write.refused === null
    }
  } else {
    savedColumnId = newColumnId()
    const index = Math.max(
      0,
      Math.min(
        editor.insertIndex ?? config.columns.length,
        config.columns.length,
      ),
    )
    const beforeColumnId = config.columns[index]?.id ?? null
    const write = addTableColumnBlock(
      sectionId,
      {
        id: savedColumnId,
        name,
        type: editor.type,
        wrap: isTextualColumnType(editor.type) ? editor.wrap : true,
      },
      beforeColumnId,
    )
    ok = write.sent && write.refused === null
  }
  if (!ok) {
    editor.error = 'Could not save the column.'
    return
  }
  closeTableColumnEditor()
  void refocusInTable(sectionId, tableColumnHeaderSelector(savedColumnId))
}

export function tableColumnTypeChangeChoicesFor(
  editor: TableColumnEditorState,
): TableColumnTypeChangeChoice[] {
  if (editor.mode !== 'edit') return []
  const config = tableDataState.tableConfig
  const existing = config.columns.find(
    (current) => current.id === editor.columnId,
  )
  if (!existing) return []
  return tableColumnTypeChangeChoices(config, {
    id: existing.id,
    name: editor.name.trim() || existing.name,
    type: editor.type,
  })
}

export function removeTableColumn(
  columnId: ColumnId | null = tableColumnsState.tableColumnEditor?.columnId ??
    null,
): void {
  if (!requirePageWrite()) return
  const section = tableDataState.tableSection
  if (!columnId || !section) return
  const config = blockTableConfig(section.id)
  if (config.columns.length <= 1) {
    if (isCanvasSection(section.id)) {
      showWarning('A table needs at least one column.')
      return
    }
    requestConfirm({
      title: 'Remove table?',
      message:
        'A table needs at least one column. Removing the last column removes the table from the page.',
      confirmLabel: 'Remove table',
      action: () => removeBlockAtEnd(section.id),
    })
    return
  }
  const position = config.columns.findIndex((column) => column.id === columnId)
  const neighbor =
    config.columns[position + 1]?.id ?? config.columns[position - 1]?.id ?? null
  requestConfirm({
    title: 'Delete column?',
    message:
      'The column and its cell values are removed from the table. You can undo this change.',
    confirmLabel: 'Delete column',
    action: async () => {
      removeTableColumnBlock(section.id, columnId)
      if (tableColumnsState.tableColumnEditor?.columnId === columnId) {
        closeTableColumnEditor()
      }
      if (tableCellsState.tableCellEdit?.columnId === columnId) {
        tableCellsState.tableCellEdit = null
      }
      if (neighbor) {
        setTimeout(() => {
          void refocusInTable(section.id, tableColumnHeaderSelector(neighbor))
        }, 0)
      }
    },
  })
}

export async function moveTableColumn(
  columnId: ColumnId,
  offset: number,
  refocus?: string,
): Promise<void> {
  if (!requirePageWrite()) return
  const sectionId = tableDataState.tableSection?.id
  if (!sectionId) return
  const columns = blockTableConfig(sectionId).columns
  const moved = moveItemByOffset(
    columns,
    columns.findIndex((column) => column.id === columnId),
    offset,
  )
  if (!moved) return
  const newIndex = moved.findIndex((column) => column.id === columnId)
  const beforeColumnId = moved[newIndex + 1]?.id ?? null
  const write = moveTableColumnBlock(sectionId, columnId, beforeColumnId)
  if (write.sent && refocus) await refocusInTable(sectionId, refocus)
}

export function beginTableColumnDrag(
  event: DragEvent,
  columnId: ColumnId,
): void {
  if (!requirePageWrite()) return
  if (
    !tableDataState.tableConfig.columns.some((column) => column.id === columnId)
  ) {
    return
  }
  const header =
    event.currentTarget instanceof HTMLElement
      ? event.currentTarget
      : event.target instanceof Element
        ? event.target.closest<HTMLElement>('th')
        : null
  if (header) setDragPreview(event, header)
  tableColumnsState.tableColumnMenu = null
  tableColumnsState.tableColumnDrag = columnId
  tableColumnsState.tableColumnDrop = null
  beginInternalDrag(event.dataTransfer)
}

export function endTableColumnDrag(): void {
  tableColumnsState.tableColumnDrag = null
  tableColumnsState.tableColumnDrop = null
  endInternalDrag()
}

export function dragOverTableColumn(event: DragEvent, columnId: string): void {
  if (!accessState.pageCanWrite || !tableColumnsState.tableColumnDrag) return
  const column = tableDataState.tableConfig.columns.find(
    (entry) => entry.id === columnId,
  )
  if (!column || column.id === tableColumnsState.tableColumnDrag) return
  event.preventDefault()
  event.stopPropagation()
  const rect = (event.currentTarget as HTMLElement).getBoundingClientRect()
  tableColumnsState.tableColumnDrop = {
    columnId: column.id,
    after: event.clientX > rect.left + rect.width / 2,
  }
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
}

export function dropTableColumn(event: DragEvent, columnId: string): void {
  if (!accessState.pageCanWrite || !tableColumnsState.tableColumnDrag) return
  const column = tableDataState.tableConfig.columns.find(
    (entry) => entry.id === columnId,
  )
  if (!column) return
  event.preventDefault()
  event.stopPropagation()
  const sourceId = tableColumnsState.tableColumnDrag
  const drop = tableColumnsState.tableColumnDrop
  endTableColumnDrag()
  reorderTableColumn(
    sourceId,
    column.id,
    drop?.columnId === column.id ? drop.after : false,
  )
}

function reorderTableColumn(
  sourceId: ColumnId,
  targetId: ColumnId,
  after: boolean,
): void {
  if (!requirePageWrite()) return
  const sectionId = tableDataState.tableSection?.id
  if (!sectionId) return
  const columns = blockTableConfig(sectionId).columns
  const reordered = reorderItems(
    columns,
    columns.findIndex((column) => column.id === sourceId),
    columns.findIndex((column) => column.id === targetId),
    after,
  )
  if (!reordered) return
  const newIndex = reordered.findIndex((column) => column.id === sourceId)
  const beforeColumnId = reordered[newIndex + 1]?.id ?? null
  moveTableColumnBlock(sectionId, sourceId, beforeColumnId)
}
