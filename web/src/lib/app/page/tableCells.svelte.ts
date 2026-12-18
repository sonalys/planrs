import { tick } from 'svelte'
import {
  CHECKLIST_CLIPBOARD_MIME,
  parseChecklistClipboard,
} from '@/lib/editor/checklistClipboard'
import {
  type ColumnId,
  type TableRowKey,
  tryColumnId,
  tryTableRowKey,
} from '@/lib/models/ids'
import { linkImageBlob } from '@/lib/models/page/link'
import {
  propertyEntry,
  propertyInputValue,
  urlPropertyLink,
} from '@/lib/models/page/properties'
import type { TableColumnConfig, TableSectionConfig } from '@/lib/models/types'
import { focusBlockEnd, focusTableCell } from '@/lib/navigation/focusNavigation'
import { CellEditSaves } from '@/lib/table/cellEditSaves.svelte'
import type { TableBodyEventHandlers } from '@/lib/table/tableBodyEvents'
import {
  adjacentTableCell,
  parseTableCellClipboard,
  serializeTableCellClipboard,
  tabAdjacentTableCell,
  TABLE_CELL_CLIPBOARD_MIME,
  tableCellChecklistSource,
  tableCellClipboardHtml,
  tableCellClipboardText,
  type TableCellDirection,
  tableCellKey,
  tableCellPastedValue,
  tableCellReferenceTarget,
  tableCellSelectionText,
  tableCellValue,
  tableCellValueForColumn,
  tableCellValueFromHtml,
} from '@/lib/table/tableCells'
import {
  readClipboardContents,
  writeClipboardContents,
} from '@/lib/utils/clipboard'
import {
  accessState,
  referenceDisplayAccess,
  requirePageWrite,
} from '@/lib/app/core/access.svelte'
import {
  blockTableConfig,
  blockTableSourceForSection,
  setTableCellField,
  updateTableCellField,
} from './blockTables.svelte'
import {
  linkPreviewKey,
  newLinkHref,
  shareLinkImagesWith,
  storeLinkPreview,
} from './linkPreviews'
import { noticesState, showError } from '@/lib/app/core/notices.svelte'
import { handlePageHistoryShortcut } from './pageHistory'
import { pagePropertiesState } from './pageProperties.svelte'
import { focusAdjacentPageSection } from './pageSections.svelte'
import { routingState } from '@/lib/app/core/routing.svelte'
import {
  focusTableColumnHeader,
  moveTableColumn,
  tableColumnsState,
} from './tableColumns.svelte'
import { tableDataState } from './tableData.svelte'
import {
  addTableRow,
  moveTableRow,
  tableCellSelector,
  tableRowsState,
} from './tableRows.svelte'

class TableCellsState {
  tableCellEdit = $state<{
    sectionId: string
    rowRef: TableRowKey
    columnId: ColumnId
  } | null>(null)
  tableCellInvalidDraft: { field: HTMLElement; raw: string } | null = null
  tableCellClipboardSnapshot: {
    text: string
    html: string
    value: unknown
    at: number
  } | null = null
}

export const tableCellsState = new TableCellsState()

let tableCellPointerTarget: HTMLElement | null = null
export const tableCellSaves = new CellEditSaves()

let tableCellPointerType: string | null = null

export const tableFeatureSet: Record<never, never> = {}

export function tableRowLabel(
  rowRef: TableRowKey,
  config: TableSectionConfig = tableDataState.tableConfig,
): string {
  const firstColumn = config.columns[0]
  if (!firstColumn) return 'Row'
  const value = tableCellValue(config, rowRef, firstColumn.id)
  if (value === undefined || value === null || tableCellRedactedValue(value)) {
    return 'Row'
  }
  const text =
    tableCellSelectionText(value, {
      documents: pagePropertiesState.propertyDocumentOptions,
      users: pagePropertiesState.propertyUserOptions,
    }) ?? propertyInputValue(value)
  return text.trim() !== '' ? text.trim() : 'Row'
}

export function tableCellValueFrom(
  config: TableSectionConfig,
  rowRef: TableRowKey,
  column: TableColumnConfig,
): unknown {
  return tableCellValue(config, rowRef, column.id)
}

export function tableCellEditorValue(
  rowRef: TableRowKey,
  column: TableColumnConfig,
  config: TableSectionConfig = tableDataState.tableConfig,
): unknown {
  const value = tableCellValueFrom(config, rowRef, column)
  return tableCellValueForColumn(value, column.type).value
}

export function tableCellCanWrite(
  sectionId: string | undefined = tableDataState.tableSection?.id,
): boolean {
  if (!accessState.pageCanWrite || !sectionId) return false
  const source = blockTableSourceForSection(sectionId)
  return source !== null && !source.view
}

export function tableCellRedactedValue(value: unknown): boolean {
  const target = tableCellReferenceTarget(value)
  if (target === null) return false
  return referenceDisplayAccess(target) !== 'readable'
}

function activeSectionId(sectionId?: string): string | null {
  return (
    sectionId ??
    tableCellsState.tableCellEdit?.sectionId ??
    tableDataState.tableSection?.id ??
    null
  )
}

export function startTableCellEdit(
  rowRef: TableRowKey,
  column: TableColumnConfig,
  sectionId?: string,
): void {
  if (!requirePageWrite()) return
  const targetSectionId = activeSectionId(sectionId)
  if (!targetSectionId || !tableCellCanWrite(targetSectionId)) return
  const config = blockTableConfig(targetSectionId)
  const stored = tableCellValueFrom(config, rowRef, column)
  const read = tableCellValueForColumn(stored, column.type)
  const current = propertyEntry(read.value)
  if (current.type === 'boolean' && !read.mismatch) {
    saveTableCell(
      rowRef,
      column,
      { type: 'boolean', value: current.value !== true },
      targetSectionId,
    )
    return
  }
  tableCellsState.tableCellEdit = {
    sectionId: targetSectionId,
    rowRef,
    columnId: column.id,
  }
}

export function activateTableSection(sectionId: string): void {
  if (tableDataState.tableSection?.id === sectionId) return
  finishTableCellEdit()
  tableColumnsState.tableColumnEditor = null
  tableColumnsState.tableColumnMenu = null
  tableColumnsState.tableColumnDrag = null
  tableColumnsState.tableColumnDrop = null
  tableRowsState.tableRowMenu = null
  tableRowsState.tableRowDrag = null
  tableRowsState.tableRowDragSection = null
  tableRowsState.tableRowDrop = null
  tableDataState.activeTableSectionId = sectionId
}

export function finishTableCellEdit(restoreFocus = false): void {
  const edit = tableCellsState.tableCellEdit
  tableCellsState.tableCellEdit = null
  tableCellsState.tableCellInvalidDraft = null
  if (restoreFocus && edit) {
    void tick().then(() => {
      focusTableCell(edit.rowRef, edit.columnId, edit.sectionId)
    })
  }
}

export function tableCellDraftInvalid(): boolean {
  const draft = tableCellsState.tableCellInvalidDraft
  if (!draft) return false
  const field = draft.field
  const text =
    field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement
      ? field.value
      : null
  if (field.isConnected && text === draft.raw) return true
  tableCellsState.tableCellInvalidDraft = null
  return false
}

function commitTableCellEditor(): boolean {
  const field = document.activeElement
  if (!(field instanceof HTMLElement) || !field.closest('.table-cell-editor')) {
    return true
  }
  field.blur()
  if (!tableCellDraftInvalid()) return true
  field.focus()
  return false
}

export function handleTableCellEditorKeydown(
  event: KeyboardEvent,
  rowRef: TableRowKey,
  column: TableColumnConfig,
  sectionId?: string,
): void {
  if (event.key === 'Escape') {
    event.preventDefault()
    finishTableCellEdit(true)
    return
  }
  if (
    !event.defaultPrevented &&
    (event.ctrlKey || event.metaKey) &&
    !event.altKey &&
    !event.shiftKey &&
    !event.isComposing &&
    event.key === 'Enter'
  ) {
    const targetSectionId = activeSectionId(sectionId)
    if (!targetSectionId || !tableCellCanWrite(targetSectionId)) return
    event.preventDefault()
    event.stopPropagation()
    if (!commitTableCellEditor()) return
    finishTableCellEdit()
    addTableRow(targetSectionId, {
      allowBlank: true,
      afterRowId: rowRef,
      returnFocus: { kind: 'cell', rowRef, columnId: column.id },
    })
    return
  }
  if (event.key !== 'Tab' || event.altKey || event.ctrlKey || event.metaKey) {
    return
  }
  const editor = event.currentTarget
  if (editor instanceof HTMLElement) {
    const active = document.activeElement
    if (!(active instanceof HTMLElement && active.closest('.list-editor'))) {
      const stops = [
        ...editor.querySelectorAll<HTMLElement>(
          'input, select, textarea, button, [contenteditable="true"], [tabindex]',
        ),
      ].filter(
        (element) =>
          element.tabIndex >= 0 &&
          !(element as HTMLInputElement).disabled &&
          element.getClientRects().length > 0,
      )
      const edge = event.shiftKey ? stops[0] : stops.at(-1)
      if (edge && active !== edge && editor.contains(active)) return
    }
  }
  const targetSectionId = activeSectionId(sectionId)
  const config = targetSectionId
    ? blockTableConfig(targetSectionId)
    : tableDataState.tableConfig
  const next = tabAdjacentTableCell(
    config,
    rowRef,
    column.id,
    event.shiftKey ? -1 : 1,
  )
  if (!next) return
  event.preventDefault()
  if (!commitTableCellEditor()) return
  focusTableCell(
    next.rowRef,
    next.columnId,
    targetSectionId ?? undefined,
    event.shiftKey ? -1 : 1,
  )
}

export function focusAdjacentTableCell(
  rowRef: TableRowKey,
  column: TableColumnConfig,
  direction: -1 | 1,
  sectionId?: string,
): void {
  if (!commitTableCellEditor()) return
  moveTableCellFocus(rowRef, column, direction < 0 ? 'up' : 'down', sectionId)
}

function moveTableCellFocus(
  rowRef: TableRowKey,
  column: TableColumnConfig,
  direction: TableCellDirection,
  sectionId?: string,
): void {
  finishTableCellEdit()
  const targetSectionId = activeSectionId(sectionId) ?? undefined
  const config = targetSectionId
    ? blockTableConfig(targetSectionId)
    : tableDataState.tableConfig
  const next = adjacentTableCell(config, rowRef, column.id, direction)
  const scrollDirection = direction === 'up' ? -1 : direction === 'down' ? 1 : 0
  if (next) {
    focusTableCell(next.rowRef, next.columnId, targetSectionId, scrollDirection)
    return
  }
  if (direction === 'up') {
    if (
      accessState.pageCanWrite &&
      focusTableColumnHeader(column.id, targetSectionId, -1)
    ) {
      return
    }
    if (targetSectionId) focusAdjacentPageSection(targetSectionId, -1)
    return
  }
  if (direction === 'down') {
    if (!accessState.pageCanWrite) {
      if (targetSectionId) focusAdjacentPageSection(targetSectionId, 1)
      return
    }
    if (targetSectionId && !focusAdjacentPageSection(targetSectionId, 1)) {
      focusBlockEnd(targetSectionId, 1)
    }
  }
}

export function handleTableCellPointerDown(
  event: PointerEvent,
  cellElement?: HTMLElement,
): void {
  tableCellPointerTarget = null
  tableCellPointerType = event.pointerType
  if (event.button !== 0) return
  const target = event.target as HTMLElement | null
  if (target?.closest('.table-cell-editor')) return
  if (target?.closest('button, input, select, textarea')) return
  const cell = cellElement ?? (event.currentTarget as HTMLElement)
  if (
    cell.classList.contains('is-editing') ||
    !cell.contains(document.activeElement)
  ) {
    tableCellPointerTarget = cell
  }
}

export function handleTableCellClick(
  event: MouseEvent,
  rowRef: TableRowKey,
  column: TableColumnConfig,
  editing: boolean,
  allowAnchor = false,
  sectionId?: string,
  cellElement?: HTMLElement,
): void {
  if (!accessState.pageCanWrite) return
  const target = event.target as HTMLElement | null
  const cell = cellElement ?? (event.currentTarget as HTMLElement)
  if (editing) {
    if (target?.closest('.table-cell-editor')) return
    tableCellPointerTarget = null
    if (tableCellDraftInvalid()) return
    if (!commitTableCellEditor()) return
    finishTableCellEdit(true)
    return
  }
  if (target?.closest('button, input, select, textarea')) return
  if (!allowAnchor && target?.closest('a')) return
  const firstClick = tableCellPointerTarget === cell
  tableCellPointerTarget = null
  if (firstClick) {
    cell.focus()
    return
  }
  startTableCellEdit(rowRef, column, sectionId)
}

export function handleTableCellClickCapture(
  event: MouseEvent,
  _rowRef: TableRowKey,
  _column: TableColumnConfig,
  editing: boolean,
  sectionId?: string,
  cellElement?: HTMLElement,
): void {
  if (event.detail === 0) return
  if (event.ctrlKey || event.metaKey || event.shiftKey) return
  if (editing) return
  if (!tableCellCanWrite(activeSectionId(sectionId) ?? undefined)) return
  const pointerType = tableCellPointerType
  tableCellPointerType = null
  const target = event.target as HTMLElement | null
  if (!target?.closest('a')) return
  if (pointerType === 'touch' || pointerType === 'pen') return
  const cell = cellElement ?? (event.currentTarget as HTMLElement)
  const firstClick = tableCellPointerTarget === cell
  tableCellPointerTarget = null
  if (!firstClick) return
  event.preventDefault()
  event.stopPropagation()
  cell.focus()
}

export function handleTableCellKeydown(
  event: KeyboardEvent,
  rowRef: TableRowKey,
  column: TableColumnConfig,
  sectionId?: string,
  cellElement?: HTMLElement,
): void {
  if (event.target !== (cellElement ?? event.currentTarget)) return
  const targetSectionId = activeSectionId(sectionId) ?? undefined
  if (event.altKey) {
    if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      event.preventDefault()
      void moveTableRow(
        rowRef,
        event.key === 'ArrowUp' ? -1 : 1,
        tableCellSelector(rowRef, column.id),
        targetSectionId,
      )
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault()
      void moveTableColumn(
        column.id,
        event.key === 'ArrowLeft' ? -1 : 1,
        tableCellSelector(rowRef, column.id),
      )
    }
    return
  }

  if (event.ctrlKey || event.metaKey) {
    if (event.key === 'c' || event.key === 'C') {
      event.preventDefault()
      void copyTableCellValue(rowRef, column, targetSectionId)
    } else if (event.key === 'x' || event.key === 'X') {
      event.preventDefault()
      void cutTableCellValue(rowRef, column, targetSectionId)
    } else if (event.key === 'v' || event.key === 'V') {
      event.preventDefault()
      void pasteTableCellValue(rowRef, column, targetSectionId)
    } else if (
      !event.shiftKey &&
      !event.isComposing &&
      event.key === 'Enter' &&
      targetSectionId &&
      tableCellCanWrite(targetSectionId)
    ) {
      event.preventDefault()
      event.stopPropagation()
      addTableRow(targetSectionId, {
        allowBlank: true,
        afterRowId: rowRef,
        returnFocus: { kind: 'cell', rowRef, columnId: column.id },
      })
    } else if (
      event.key === 'z' ||
      event.key === 'Z' ||
      event.key === 'y' ||
      event.key === 'Y'
    ) {
      handlePageHistoryShortcut(event)
    }
    return
  }

  if (event.key === 'Delete' || event.key === 'Backspace') {
    event.preventDefault()
    clearTableCellValue(rowRef, column, targetSectionId)
    return
  }

  if (event.key === 'ArrowUp') {
    event.preventDefault()
    moveTableCellFocus(rowRef, column, 'up', targetSectionId)
    return
  }
  if (event.key === 'ArrowDown') {
    event.preventDefault()
    moveTableCellFocus(rowRef, column, 'down', targetSectionId)
    return
  }
  if (event.key === 'ArrowLeft') {
    event.preventDefault()
    moveTableCellFocus(rowRef, column, 'left', targetSectionId)
    return
  }
  if (event.key === 'ArrowRight') {
    event.preventDefault()
    moveTableCellFocus(rowRef, column, 'right', targetSectionId)
    return
  }
  if (
    (event.key === 'Enter' || event.key === ' ' || event.key === 'F2') &&
    accessState.pageCanWrite
  ) {
    event.preventDefault()
    startTableCellEdit(rowRef, column, targetSectionId)
  }
}

function tableCellCopyValue(
  rowRef: TableRowKey,
  column: TableColumnConfig,
  sectionId?: string,
): unknown | undefined {
  const config = sectionId
    ? blockTableConfig(sectionId)
    : tableDataState.tableConfig
  const value = tableCellValueFrom(config, rowRef, column)
  if (value === undefined || tableCellRedactedValue(value)) return undefined
  return value
}

async function writeTableCellClipboard(
  rowRef: TableRowKey,
  column: TableColumnConfig,
  sectionId?: string,
): Promise<boolean> {
  const value = tableCellCopyValue(rowRef, column, sectionId)
  const lookups = {
    documents: pagePropertiesState.propertyDocumentOptions,
    users: pagePropertiesState.propertyUserOptions,
  }
  const text = value === undefined ? '' : tableCellClipboardText(value, lookups)
  const html = value === undefined ? '' : tableCellClipboardHtml(value, lookups)
  tableCellsState.tableCellClipboardSnapshot = {
    text,
    html,
    value,
    at: Date.now(),
  }
  const copied = await writeClipboardContents({
    text,
    html,
    custom:
      value === undefined
        ? undefined
        : {
            [TABLE_CELL_CLIPBOARD_MIME]: serializeTableCellClipboard(value),
          },
  })
  if (!copied) noticesState.editorError = 'Could not copy the cell value.'
  return copied
}

async function copyTableCellValue(
  rowRef: TableRowKey,
  column: TableColumnConfig,
  sectionId?: string,
): Promise<void> {
  await writeTableCellClipboard(rowRef, column, sectionId)
}

async function pasteTableCellValue(
  rowRef: TableRowKey,
  column: TableColumnConfig,
  sectionId?: string,
): Promise<void> {
  const targetSectionId = activeSectionId(sectionId)
  if (!targetSectionId || !tableCellCanWrite(targetSectionId)) return
  const clipboard = await readClipboardContents()
  const snapshot = tableCellsState.tableCellClipboardSnapshot
  const freshSnapshot =
    snapshot && Date.now() - snapshot.at < 60_000 ? snapshot : null
  const targetType = column.type
  let source: unknown | undefined
  if (clipboard) {
    if (
      freshSnapshot &&
      freshSnapshot.text === clipboard.text &&
      freshSnapshot.html === clipboard.html
    ) {
      source = freshSnapshot.value
    }
    if (source === undefined) {
      const encoded = clipboard.custom[TABLE_CELL_CLIPBOARD_MIME]
      if (encoded !== undefined) {
        source = parseTableCellClipboard(encoded)
      }
    }
    if (source === undefined) {
      const checklist = parseChecklistClipboard(
        clipboard.custom[CHECKLIST_CLIPBOARD_MIME] ?? '',
      )
      if (checklist) {
        source = tableCellChecklistSource(checklist, targetType)
      }
    }
    if (source === undefined) {
      source = tableCellValueFromHtml(clipboard.html, targetType)
    }
    if (source === undefined) {
      const text = clipboard.text.trim()
      if (text !== '') source = text
    }
  }
  if (source === undefined && clipboard === null && freshSnapshot) {
    source = freshSnapshot.value
  }
  if (source === undefined) return
  const next = tableCellPastedValue(source, targetType, {
    documents: pagePropertiesState.propertyDocumentOptions,
    users: pagePropertiesState.propertyUserOptions,
  })
  if (next === undefined) {
    showError(`That value is not compatible with the ${column.name} column.`)
    return
  }
  const pageId = routingState.selectedId
  const image = linkImageBlob(urlPropertyLink(next))
  if (image && pageId) void shareLinkImagesWith([image], pageId)
  saveTableCell(rowRef, column, next, targetSectionId)
}

function clearTableCellValue(
  rowRef: TableRowKey,
  column: TableColumnConfig,
  sectionId?: string,
): void {
  const targetSectionId = activeSectionId(sectionId)
  if (!targetSectionId || !tableCellCanWrite(targetSectionId)) return
  setTableCellField(targetSectionId, rowRef, column.id, null)
}

async function cutTableCellValue(
  rowRef: TableRowKey,
  column: TableColumnConfig,
  sectionId?: string,
): Promise<void> {
  const copied = await writeTableCellClipboard(rowRef, column, sectionId)
  if (copied) clearTableCellValue(rowRef, column, sectionId)
}

export function saveTableCell(
  rowRef: TableRowKey,
  column: TableColumnConfig,
  value: unknown,
  sectionId?: string,
): void {
  const targetSectionId = activeSectionId(sectionId)
  if (!targetSectionId || !tableCellCanWrite(targetSectionId)) return
  const existing = tableCellValue(
    blockTableConfig(targetSectionId),
    rowRef,
    column.id,
  )
  const write = setTableCellField(targetSectionId, rowRef, column.id, value)
  if (!write.sent) return
  const pageId = routingState.selectedId
  const href = newLinkHref(existing, value)
  if (href && pageId) {
    void storeLinkPreview(
      href,
      pageId,
      linkPreviewKey(pageId, tableCellKey(rowRef, column.id)),
      (apply) =>
        updateTableCellField(targetSectionId, rowRef, column.id, apply),
    )
  }
}

function delegatedTableCellTarget(event: Event): {
  cell: HTMLElement
  sectionId: string
  rowRef: TableRowKey
  column: TableColumnConfig
  editing: boolean
} | null {
  const target = event.target
  if (!(target instanceof Element)) return null
  const cell = target.closest<HTMLElement>('.table-cell[data-table-section-id]')
  if (!cell) return null
  const sectionId = cell.dataset.tableSectionId
  const rowRef = tryTableRowKey(cell.dataset.tableRowRef)
  const columnId = tryColumnId(cell.dataset.tableColumnId)
  if (!sectionId || !rowRef || !columnId) return null
  const column = blockTableConfig(sectionId).columns.find(
    (entry) => entry.id === columnId,
  )
  if (!column) return null
  const edit = tableCellsState.tableCellEdit
  const editing =
    tableCellCanWrite(sectionId) &&
    edit?.sectionId === sectionId &&
    edit.rowRef === rowRef &&
    edit.columnId === column.id
  return { cell, sectionId, rowRef, column, editing }
}

export function createPageTableCellHandlers(): TableBodyEventHandlers {
  return {
    onpointerdown(event: PointerEvent): void {
      const target = event.target
      if (!(target instanceof Element)) return
      const cell = target.closest<HTMLElement>(
        '.table-cell[data-table-section-id]',
      )
      if (!cell) return
      handleTableCellPointerDown(event, cell)
    },
    onclickcapture(event: MouseEvent): void {
      const target = delegatedTableCellTarget(event)
      if (!target) return
      handleTableCellClickCapture(
        event,
        target.rowRef,
        target.column,
        target.editing,
        target.sectionId,
        target.cell,
      )
    },
    onclick(event: MouseEvent): void {
      const target = delegatedTableCellTarget(event)
      if (!target) return
      handleTableCellClick(
        event,
        target.rowRef,
        target.column,
        target.editing,
        false,
        target.sectionId,
        target.cell,
      )
    },
    onkeydown(event: KeyboardEvent): void {
      if (
        !(event.target instanceof HTMLElement) ||
        !event.target.matches('.table-cell[data-table-section-id]')
      ) {
        return
      }
      const target = delegatedTableCellTarget(event)
      if (!target || target.editing) return
      handleTableCellKeydown(
        event,
        target.rowRef,
        target.column,
        target.sectionId,
        target.cell,
      )
    },
  }
}
