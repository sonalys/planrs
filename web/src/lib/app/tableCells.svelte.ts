import { tableFeatures } from '@tanstack/svelte-table'
import { tick } from 'svelte'
import { withDocumentSocket } from '@/lib/api/documentSockets'
import { writePageProperty } from '@/lib/api/pagePropertyWrites'
import { errorText, type WasmCrdtDocument } from '@/lib/api/wasm'
import {
  CHECKLIST_CLIPBOARD_MIME,
  parseChecklistClipboard,
} from '@/lib/editor/checklistClipboard'
import {
  type ColumnId,
  type DocumentId,
  isDocumentId,
  isLocalRowId,
  type LocalRowId,
  type TableRowKey,
} from '@/lib/models/ids'
import { linkImageBlob } from '@/lib/models/link'
import {
  propertyEntry,
  propertyValueAtPath,
  urlPropertyLink,
} from '@/lib/models/properties'
import { OFFLINE_REFERENCE, REDACTED_REFERENCE } from '@/lib/models/references'
import type {
  TableCellConfig,
  TableColumnConfig,
  TableSectionConfig,
} from '@/lib/models/types'
import { focusBlockEnd, focusTableCell } from '@/lib/navigation/focusNavigation'
import { CellEditSaves } from '@/lib/table/cellEditSaves.svelte'
import {
  adjacentTableCell,
  emptyTableCellValue,
  tableCellCanWrite as linkedTableCellCanWrite,
  tableCellConfig as linkedTableCellConfig,
  tableCellRedacted as linkedTableCellRedacted,
  tableCellSourceId,
  parseTableCellClipboard,
  serializeTableCellClipboard,
  tabAdjacentTableCell,
  TABLE_CELL_CLIPBOARD_MIME,
  tableCellChecklistSource,
  tableCellClipboardHtml,
  tableCellClipboardText,
  type TableCellDirection,
  tableCellDisplayValue,
  tableCellEmptyValue,
  tableCellIsColumnBinding,
  tableCellKey,
  tableCellNextValue,
  tableCellPastedValue,
  tableCellValueForColumn,
  tableCellValueFromHtml,
  tableCellValueUnchanged,
  tableColumnBindingPath,
  tableColumnLinksByHand,
  tableDocValuesAfterSave,
  tableRowStoredTitle,
} from '@/lib/table/tableCells'
import {
  readClipboardContents,
  writeClipboardContents,
} from '@/lib/utils/clipboard'
import {
  accessState,
  canWriteReference,
  requirePageWrite,
  tableDocumentReadable,
} from './access.svelte'
import { cellSetupState, openTableCellSetup } from './cellSetup.svelte'
import { documentSummary, documentsState, pageTitle } from './documents.svelte'
import {
  linkPreviewKey,
  newLinkHref,
  shareLinkImagesWith,
  storeLinkPreview,
} from './linkPreviews.svelte'
import { noticesState, showError, showWarning } from './notices.svelte'
import { handlePageHistoryShortcut } from './pageHistory'
import { pagePropertiesState } from './pageProperties.svelte'
import { focusAdjacentPageSection } from './pageSections.svelte'
import {
  focusTableColumnHeader,
  moveTableColumn,
  tableColumnsState,
} from './tableColumns.svelte'
import { saveTableConfig, tableDataState } from './tableData.svelte'
import {
  isTableRowDraftEmpty,
  materializeTableRow,
  moveTableRow,
  removeTableRow,
  tableCellSelector,
  tableRowsState,
} from './tableRows.svelte'

class TableCellsState {
  tableCellEdit = $state<{
    sectionId: string
    rowRef: TableRowKey
    columnId: ColumnId
  } | null>(null)
  // The field whose draft the shared value editor refused to save, with the
  // refused text. While the field still holds that text the cell editor stays
  // open, so the reason stays in front of the writer.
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

// FR-TABLE-047: an open editor builds on its own latest value while the
// saves before it are still on their way to the row's page.
export const tableCellSaves = new CellEditSaves()

let tableCellPointerType: string | null = null

export const tableFeatureSet = tableFeatures({})

export function tableRowLabel(ref: TableRowKey): string {
  if (isDocumentId(ref) && tableDataState.tableDocRedacted[ref])
    return REDACTED_REFERENCE
  // FR-ACCESS-012
  if (isDocumentId(ref) && tableDataState.tableDocOffline[ref])
    return OFFLINE_REFERENCE
  const text = isDocumentId(ref)
    ? tableRowStoredTitle(tableDataState.tableDocValues[ref])
    : ''
  if (text.trim() !== '') return text
  return isDocumentId(ref) ? pageTitle(ref) : 'New row'
}

export function isLocalTableRow(rowRef: TableRowKey): rowRef is LocalRowId {
  return isLocalRowId(rowRef)
}

export function tableCellConfig(
  rowRef: TableRowKey,
  column: TableColumnConfig,
): TableCellConfig | null {
  return linkedTableCellConfig(tableDataState.tableConfig, rowRef, column)
}

export function tableCellValueFrom(
  config: TableSectionConfig,
  rowRef: TableRowKey,
  column: TableColumnConfig,
): unknown {
  const cell = linkedTableCellConfig(config, rowRef, column)
  if (!cell) return undefined
  if (cell.path === '' || cell.path === 'title') {
    return { type: 'reference', value: { $ref: cell.$ref } }
  }
  return propertyValueAtPath(
    tableDataState.tableDocValues[cell.$ref] ?? {},
    cell.path,
  )
}

function tableCellValue(
  rowRef: TableRowKey,
  column: TableColumnConfig,
): unknown {
  return tableCellValueFrom(tableDataState.tableConfig, rowRef, column)
}

function tableCellShownValue(
  rowRef: TableRowKey,
  column: TableColumnConfig,
): unknown {
  return tableCellDisplayValueFrom(tableDataState.tableConfig, rowRef, column)
}

/**
 * What a table or table view cell shows: its value, with a title cell outside
 * a reference column shown as the title text (FR-TABLE-068).
 */
export function tableCellDisplayValueFrom(
  config: TableSectionConfig,
  rowRef: TableRowKey,
  column: TableColumnConfig,
): unknown {
  const cell = linkedTableCellConfig(config, rowRef, column)
  return tableCellDisplayValue(
    cell,
    column,
    tableCellValueFrom(config, rowRef, column),
    cell ? tableCellTitleText(cell.$ref) : '',
  )
}

/**
 * The stored title of the page a cell reads. Until the table has loaded that
 * page's values, the workspace's document list already knows its title.
 */
function tableCellTitleText(id: DocumentId): string {
  const values = tableDataState.tableDocValues[id]
  if (values) return tableRowStoredTitle(values)
  return tableRowStoredTitle(documentSummary(id)?.properties)
}

export function tableCellEditorValue(
  rowRef: TableRowKey,
  column: TableColumnConfig,
): unknown {
  const cell = tableCellConfig(rowRef, column)
  if (cell?.path === 'title') {
    // The "Untitled" label is only how an empty title is displayed. Editing
    // starts from what is stored, so typing does not append to the label.
    return {
      type: 'string',
      value: tableRowStoredTitle(tableDataState.tableDocValues[cell.$ref]),
    }
  }
  const value = tableCellValue(rowRef, column)
  if (cell && tableCellIsColumnBinding(cell, rowRef, column)) {
    // The column's type decides the editor, so a cell keeps up when the
    // column type is changed after it was filled in.
    return tableCellValueForColumn(value, column.type).value
  }
  return value === undefined ? emptyTableCellValue(column.type) : value
}

export function tableCellCanWrite(
  rowRef: TableRowKey,
  column: TableColumnConfig,
): boolean {
  return (
    accessState.pageCanWrite &&
    linkedTableCellCanWrite(
      tableDataState.tableConfig,
      rowRef,
      column,
      canWriteReference,
    )
  )
}

export function tableCellRedacted(
  config: TableSectionConfig,
  rowRef: TableRowKey,
  column: TableColumnConfig,
): boolean {
  return linkedTableCellRedacted(
    config,
    rowRef,
    column,
    tableDocumentReadable,
    tableDataState.tableDocRedacted,
  )
}

/**
 * FR-ACCESS-012: a cell whose source page is hidden only because the device
 * is offline and knows nothing of it. It shows as not available offline,
 * never redacted; `tableCellRedacted` still keeps its value hidden.
 */
export function tableCellUnavailableOffline(
  config: TableSectionConfig,
  rowRef: TableRowKey,
  column: TableColumnConfig,
): boolean {
  const source = tableCellSourceId(config, rowRef, column)
  return source !== null && tableDataState.tableDocOffline[source] === true
}

function tableCellCanEnterEdit(
  rowRef: TableRowKey,
  column: TableColumnConfig,
): boolean {
  if (!accessState.pageCanWrite) return false
  const cell = tableCellConfig(rowRef, column)
  if (!cell) return true
  if (cell.path === '') return false
  return tableCellCanWrite(rowRef, column)
}

function tableCellValueEditable(
  rowRef: TableRowKey,
  column: TableColumnConfig,
): boolean {
  const cell = tableCellConfig(rowRef, column)
  return !!cell && cell.path !== '' && tableCellCanWrite(rowRef, column)
}

/**
 * Link a cell outside a reference column to the row page's property for its
 * column, the way a new column is linked (FR-TABLE-067). Returns the linked
 * cell, or null after telling the writer why it cannot be linked.
 */
async function bindTableCellToRow(
  rowRef: TableRowKey,
  column: TableColumnConfig,
): Promise<TableCellConfig | null> {
  const path = isDocumentId(rowRef)
    ? tableColumnBindingPath(tableDataState.tableConfig, column)
    : null
  if (!isDocumentId(rowRef) || !path) {
    showWarning(
      `A column named "${column.name}" cannot store values. Rename the column to use it.`,
    )
    return null
  }
  // The table is only changed for a cell the writer can then edit.
  if (!canWriteReference(rowRef)) {
    showWarning('You do not have write access to that document.')
    return null
  }
  const key = tableCellKey(rowRef, column.id)
  const cell: TableCellConfig = { $ref: rowRef, path }
  const saved = await saveTableConfig({
    ...tableDataState.tableConfig,
    cells: { ...tableDataState.tableConfig.cells, [key]: cell },
  })
  return saved ? cell : null
}

export async function startTableCellEdit(
  rowRef: TableRowKey,
  column: TableColumnConfig,
): Promise<void> {
  if (!requirePageWrite()) return
  let target = rowRef
  if (!tableCellConfig(rowRef, column) && isLocalTableRow(rowRef)) {
    const id = await materializeTableRow(rowRef)
    if (!id) return
    // The row page has to be rendered under its new identity before the
    // edit state names it, otherwise the editor opens on a row that is
    // about to be replaced.
    await tick()
    target = id
  }
  let cell = tableCellConfig(target, column)
  // FR-TABLE-075: an unlinked column's cell is linked by hand before it
  // takes a value, as a reference column's is.
  if (!cell && tableColumnLinksByHand(column)) {
    openTableCellSetup(target, column)
    return
  }
  // FR-TABLE-067: any other column keeps its value on the row page, as a new
  // column does.
  cell ??= await bindTableCellToRow(target, column)
  if (!cell) return
  if (cell.path === '') {
    return
  }
  if (!tableCellCanWrite(target, column)) {
    showWarning('You do not have write access to that document.')
    return
  }
  const current = propertyEntry(tableCellEditorValue(target, column))
  const targetCell = tableCellConfig(target, column)
  // FR-TABLE-030: a stored value the column cannot read stays until the
  // writer replaces it on purpose, so do not flip it from a key press.
  const unreadable =
    targetCell !== null &&
    targetCell !== undefined &&
    tableCellIsColumnBinding(targetCell, target, column) &&
    tableCellValueForColumn(tableCellValue(target, column), column.type)
      .mismatch
  if (current.type === 'boolean' && !unreadable) {
    // A checkbox has no draft to type, so activating the cell flips it
    // instead of opening a second checkbox on top of the first. A row that
    // was only just created keeps its default; the press that created it
    // was aimed at an empty cell, not at a checkbox.
    if (target === rowRef) {
      await saveTableCell(target, column, {
        type: 'boolean',
        value: current.value !== true,
      })
    } else {
      focusTableCell(target, column.id, tableDataState.tableSection?.id)
    }
    return
  }
  cellSetupState.tableCellSetup = null
  tableCellsState.tableCellEdit = {
    sectionId: tableDataState.tableSection?.id ?? '',
    rowRef: target,
    columnId: column.id,
  }
}

/** Editing state belongs to one table; switching tables closes it. */
export function activateTableSection(sectionId: string): void {
  if (tableDataState.tableSection?.id === sectionId) return
  finishTableCellEdit()
  cellSetupState.tableCellSetup = null
  tableColumnsState.tableColumnEditor = null
  tableColumnsState.tableColumnMenu = null
  tableColumnsState.tableColumnDrag = null
  tableColumnsState.tableColumnDrop = null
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

/**
 * Save the open cell editor's draft before focus moves on. Leaving the field
 * is what saves it, through the shared value editor. Returns false when the
 * draft could not be saved; focus then goes back to the field, next to the
 * reason, instead of moving away from a value that would be lost.
 */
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
): void {
  if (event.key === 'Escape') {
    // The field has already put the stored value back, so closing saves
    // nothing.
    event.preventDefault()
    finishTableCellEdit(true)
    return
  }
  if (event.key !== 'Tab' || event.altKey || event.ctrlKey || event.metaKey) {
    return
  }
  // An editor can hold several controls (list items, dictionary entries, a
  // date picker, the link action). Tab walks those first and moves to the
  // next cell only from the editor's edge — except inside a `list` (`Tags`)
  // editor, where Tab advances directly to the cell's link action (if shown)
  // or adjacent cell instead of stopping on the add button and item-type menu.
  const editor = event.currentTarget
  if (editor instanceof HTMLElement) {
    const active = document.activeElement
    if (active instanceof HTMLElement && active.closest('.list-editor')) {
      if (!event.shiftKey) {
        const linkAction = editor.querySelector<HTMLElement>(
          '.table-cell-link-action',
        )
        if (
          linkAction &&
          !(linkAction as HTMLButtonElement).disabled &&
          linkAction.getClientRects().length > 0
        ) {
          event.preventDefault()
          linkAction.focus()
          return
        }
      }
    } else {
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
  const sectionId =
    tableCellsState.tableCellEdit?.sectionId ?? tableDataState.tableSection?.id
  const next = tabAdjacentTableCell(
    tableDataState.tableConfig,
    rowRef,
    column.id,
    event.shiftKey ? -1 : 1,
  )
  // Past the first or last cell Tab keeps its normal meaning, so the table
  // is never a keyboard trap.
  if (!next) return
  event.preventDefault()
  if (!commitTableCellEditor()) return
  focusTableCell(next.rowRef, next.columnId, sectionId)
}

export function focusAdjacentTableCell(
  rowRef: TableRowKey,
  column: TableColumnConfig,
  direction: -1 | 1,
): void {
  if (!commitTableCellEditor()) return
  moveTableCellFocus(rowRef, column, direction < 0 ? 'up' : 'down')
}

function moveTableCellFocus(
  rowRef: TableRowKey,
  column: TableColumnConfig,
  direction: TableCellDirection,
): void {
  finishTableCellEdit()
  const sectionId = tableDataState.tableSection?.id
  // A blank draft row at the end is disposable: arrowing out of it drops it
  // instead of leaving an empty row behind.
  const trailingDraft =
    accessState.pageCanWrite &&
    (direction === 'up' || direction === 'down') &&
    tableDataState.tableConfig.rows[tableDataState.tableConfig.rows.length - 1]
      ?.$ref === rowRef &&
    isTableRowDraftEmpty(rowRef)
  if (trailingDraft) void removeTableRow({ $ref: rowRef }, { recordHistory: false })
  const next = adjacentTableCell(
    tableDataState.tableConfig,
    rowRef,
    column.id,
    direction,
  )
  if (next) {
    // The same row can also be shown by a view of this table elsewhere on
    // the page; stay in the table the key was pressed in.
    focusTableCell(next.rowRef, next.columnId, sectionId)
    return
  }
  if (direction === 'up') {
    // FR-TABLE-088: above the first row is the column's header, for a
    // writer; a reader's header is no control, so the key leaves the block.
    if (accessState.pageCanWrite && focusTableColumnHeader(column.id, sectionId)) {
      return
    }
    if (sectionId) focusAdjacentPageSection(sectionId, -1)
    return
  }
  if (direction === 'down') {
    if (!accessState.pageCanWrite) {
      if (sectionId) focusAdjacentPageSection(sectionId, 1)
      return
    }
    // FR-SECTION-029: arrows never add a row or a block. Past the last row
    // the caret moves to the next block, or stops after the table.
    if (sectionId && !focusAdjacentPageSection(sectionId, 1)) {
      focusBlockEnd(sectionId)
    }
  }
}

export function handleTableCellPointerDown(event: PointerEvent): void {
  tableCellPointerTarget = null
  tableCellPointerType = event.pointerType
  if (event.button !== 0) return
  const target = event.target as HTMLElement | null
  if (target?.closest('button, input, select, textarea')) return
  const cell = event.currentTarget as HTMLElement
  if (!cell.contains(document.activeElement)) {
    tableCellPointerTarget = cell
  }
}

export function handleTableCellClick(
  event: MouseEvent,
  rowRef: TableRowKey,
  column: TableColumnConfig,
  editing: boolean,
  allowAnchor = false,
): void {
  if (!accessState.pageCanWrite || editing) return
  const target = event.target as HTMLElement | null
  if (target?.closest('button, input, select, textarea')) return
  if (!allowAnchor && target?.closest('a')) return
  const cell = event.currentTarget as HTMLElement
  const firstClick = tableCellPointerTarget === cell
  tableCellPointerTarget = null
  if (firstClick) {
    if (isLocalTableRow(rowRef) && !tableCellConfig(rowRef, column)) {
      // A draft row has nothing to inspect, so the first click should start
      // filling it instead of needing a second click.
      void startTableCellEdit(rowRef, column)
      return
    }
    cell.focus()
    return
  }
  void startTableCellEdit(rowRef, column)
}

export function handleTableCellClickCapture(
  event: MouseEvent,
  rowRef: TableRowKey,
  column: TableColumnConfig,
  editing: boolean,
): void {
  // Keyboard activation and modified clicks still follow the reference link.
  if (event.detail === 0) return
  if (event.ctrlKey || event.metaKey || event.shiftKey) return
  if (editing) return
  if (!tableCellCanEnterEdit(rowRef, column)) return
  const pointerType = tableCellPointerType
  tableCellPointerType = null
  const target = event.target as HTMLElement | null
  if (!target?.closest('a')) return
  // Touch has no modifier key for "follow the link", so let the tap open the
  // reference instead of starting cell selection. Tapping off the link still
  // selects and edits the cell as usual.
  if (pointerType === 'touch' || pointerType === 'pen') return
  const cell = event.currentTarget as HTMLElement
  const firstClick = tableCellPointerTarget === cell
  tableCellPointerTarget = null
  // FR-TABLE-010: first click on a link focuses the cell; clicking the link
  // again while the cell already holds focus follows the link. Clicking the
  // cell padding or pressing Enter / Space / F2 still enters inline edit.
  if (!firstClick) return
  event.preventDefault()
  event.stopPropagation()
  cell.focus()
}

export function handleTableCellKeydown(
  event: KeyboardEvent,
  rowRef: TableRowKey,
  column: TableColumnConfig,
): void {
  if (event.target !== event.currentTarget) return
  if (event.altKey) {
    if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      event.preventDefault()
      void moveTableRow(
        rowRef,
        event.key === 'ArrowUp' ? -1 : 1,
        tableCellSelector(rowRef, column.id),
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
      void copyTableCellValue(rowRef, column)
    } else if (event.key === 'x' || event.key === 'X') {
      event.preventDefault()
      void cutTableCellValue(rowRef, column)
    } else if (event.key === 'v' || event.key === 'V') {
      event.preventDefault()
      void pasteTableCellValue(rowRef, column)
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
    void deleteTableCellValue(rowRef, column)
    return
  }

  if (event.key === 'ArrowUp') {
    event.preventDefault()
    moveTableCellFocus(rowRef, column, 'up')
    return
  }
  if (event.key === 'ArrowDown') {
    event.preventDefault()
    moveTableCellFocus(rowRef, column, 'down')
    return
  }
  if (event.key === 'ArrowLeft') {
    event.preventDefault()
    moveTableCellFocus(rowRef, column, 'left')
    return
  }
  if (event.key === 'ArrowRight') {
    event.preventDefault()
    moveTableCellFocus(rowRef, column, 'right')
    return
  }
  if (
    (event.key === 'Enter' || event.key === ' ' || event.key === 'F2') &&
    accessState.pageCanWrite
  ) {
    event.preventDefault()
    void startTableCellEdit(rowRef, column)
  }
}

function tableCellCopyText(
  rowRef: TableRowKey,
  column: TableColumnConfig,
): string {
  if (tableCellRedacted(tableDataState.tableConfig, rowRef, column)) return ''
  // Copied as shown: a title cell outside a reference column is text.
  return tableCellClipboardText(tableCellShownValue(rowRef, column), {
    documents: pagePropertiesState.propertyDocumentOptions,
    users: pagePropertiesState.propertyUserOptions,
  })
}

function tableCellCopyHtml(
  rowRef: TableRowKey,
  column: TableColumnConfig,
): string {
  if (tableCellRedacted(tableDataState.tableConfig, rowRef, column)) return ''
  return tableCellClipboardHtml(tableCellShownValue(rowRef, column), {
    documents: pagePropertiesState.propertyDocumentOptions,
    users: pagePropertiesState.propertyUserOptions,
  })
}

function tableCellCopyValue(
  rowRef: TableRowKey,
  column: TableColumnConfig,
): unknown | undefined {
  if (tableCellRedacted(tableDataState.tableConfig, rowRef, column))
    return undefined
  const cell = tableCellConfig(rowRef, column)
  if (!cell) return undefined
  if (cell.path === 'title') {
    return { type: 'string', value: tableRowLabel(rowRef) }
  }
  return tableCellValue(rowRef, column)
}

async function writeTableCellClipboard(
  rowRef: TableRowKey,
  column: TableColumnConfig,
): Promise<boolean> {
  const value = tableCellCopyValue(rowRef, column)
  const text = tableCellCopyText(rowRef, column)
  const html = tableCellCopyHtml(rowRef, column)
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
): Promise<void> {
  await writeTableCellClipboard(rowRef, column)
}

async function pasteTableCellValue(
  rowRef: TableRowKey,
  column: TableColumnConfig,
): Promise<void> {
  if (!tableCellValueEditable(rowRef, column)) return
  const cell = tableCellConfig(rowRef, column)
  if (!cell) return
  const clipboard = await readClipboardContents()
  const snapshot = tableCellsState.tableCellClipboardSnapshot
  const freshSnapshot =
    snapshot && Date.now() - snapshot.at < 60_000 ? snapshot : null
  const targetType = cell.path === 'title' ? 'string' : column.type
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
  // FR-PROP-070: the readers of the cell's page can see a pasted preview's
  // image. Adding a reference the page already has changes nothing.
  const image = linkImageBlob(urlPropertyLink(next))
  if (image) void shareLinkImagesWith([image], cell.$ref)
  await saveTableCell(rowRef, column, next)
}

async function clearTableCellValue(
  rowRef: TableRowKey,
  column: TableColumnConfig,
): Promise<void> {
  if (!tableCellValueEditable(rowRef, column)) return
  const value = tableCellValue(rowRef, column)
  if (value === undefined) return
  await saveTableCell(rowRef, column, tableCellEmptyValue(value))
}

async function cutTableCellValue(
  rowRef: TableRowKey,
  column: TableColumnConfig,
): Promise<void> {
  const copied = await writeTableCellClipboard(rowRef, column)
  if (copied) await clearTableCellValue(rowRef, column)
}

async function deleteTableCellValue(
  rowRef: TableRowKey,
  column: TableColumnConfig,
): Promise<void> {
  await clearTableCellValue(rowRef, column)
}

/**
 * The property a cell edit is stored in, or `null` when the cell cannot be
 * written; the writer is told why. It is looked up when the edit is made:
 * a save can wait behind another one, and by the time it runs a different
 * table may be the active one.
 */
export function tableCellSaveTarget(
  rowRef: TableRowKey,
  column: TableColumnConfig,
): TableCellConfig | null {
  const cell = tableCellConfig(rowRef, column)
  if (!cell && tableColumnLinksByHand(column)) {
    openTableCellSetup(rowRef, column)
    return null
  }
  if (!cell) {
    // The cell lost its link while it was being edited, for example through
    // another member's change; say so rather than drop the edit unseen.
    showWarning('This cell is no longer linked. Open it again to edit it.')
    return null
  }
  if (!tableCellCanWrite(rowRef, column)) {
    showWarning('You do not have write access to that document.')
    return null
  }
  return cell
}

export async function saveTableCell(
  rowRef: TableRowKey,
  column: TableColumnConfig,
  value: unknown,
): Promise<void> {
  const cell = tableCellSaveTarget(rowRef, column)
  if (cell) await storeTableCell(cell, value)
}

export async function storeTableCell(
  cell: TableCellConfig,
  value: unknown,
): Promise<void> {
  const existing = tableDataState.tableDocValues[cell.$ref]?.[cell.path]
  const scalar = propertyEntry(value).value
  if (tableCellValueUnchanged(cell.path, existing, value, scalar)) return
  const next = tableCellNextValue(cell.path, existing, value, scalar)
  try {
    let savedProperties: Record<string, unknown> | null = null
    await withDocumentSocket(
      cell.$ref,
      (document, socket) => {
        const update = writePageProperty(document, cell.$ref, cell.path, next)
        if (update.length > 0) socket.sendUpdate(update)
        savedProperties = documentProperties(document)
      },
      'properties',
    )
    // The section event for this write can arrive with a stale projection.
    // Keep the full properties map from the document we just edited so other
    // cells in the same row never disappear.
    tableDataState.tableDocValues = {
      ...tableDataState.tableDocValues,
      [cell.$ref]: tableDocValuesAfterSave(
        tableDataState.tableDocValues[cell.$ref],
        savedProperties,
        cell.path,
        next,
      ),
    }
    // FR-PROP-068: a link with a new `href` is saved without a preview at
    // once; its preview follows when the server answers.
    const href = newLinkHref(existing, next)
    if (href) {
      void storeLinkPreview(
        href,
        cell.$ref,
        linkPreviewKey(cell.$ref, cell.path),
        (apply) => updateStoredTableCell(cell, apply),
      )
    }
    if (cell.path === 'title') {
      const title = typeof next === 'string' ? next : ''
      documentsState.pageTitles = {
        ...documentsState.pageTitles,
        [cell.$ref]: title.trim() === '' ? '📄 Untitled' : title,
      }
      documentsState.documents = documentsState.documents.map((document) =>
        document.id === cell.$ref
          ? {
              ...document,
              properties: { ...document.properties, title: next },
            }
          : document,
      )
    }
  } catch (error) {
    noticesState.editorError = errorText(error)
  }
}

/** A document's properties section, or `null` when it cannot be read. */
function documentProperties(
  document: WasmCrdtDocument,
): Record<string, unknown> | null {
  try {
    const section = JSON.parse(document.getSection('properties'))
    return section && typeof section === 'object' && !Array.isArray(section)
      ? (section as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

/**
 * Store `apply(current)` in the property a cell reads, unless it answers
 * `undefined`, reading the value the row's page holds now rather than the
 * one the table last saw.
 */
async function updateStoredTableCell(
  cell: TableCellConfig,
  apply: (current: unknown) => unknown,
): Promise<void> {
  let written: unknown
  let savedProperties: Record<string, unknown> | null = null
  await withDocumentSocket(
    cell.$ref,
    (document, socket) => {
      const next = apply(documentProperties(document)?.[cell.path])
      if (next === undefined) return
      written = next
      const update = writePageProperty(document, cell.$ref, cell.path, next)
      if (update.length > 0) socket.sendUpdate(update)
      savedProperties = documentProperties(document)
    },
    'properties',
  )
  if (written === undefined) return
  tableDataState.tableDocValues = {
    ...tableDataState.tableDocValues,
    [cell.$ref]: tableDocValuesAfterSave(
      tableDataState.tableDocValues[cell.$ref],
      savedProperties,
      cell.path,
      written,
    ),
  }
}
