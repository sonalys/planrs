import { tick } from 'svelte'
import { withDocumentSocket } from '@/lib/api/documentSockets'
import type { ColumnMenuAction } from '@/lib/components/table/TableColumnMenu.svelte'
import { beginInternalDrag, endInternalDrag } from '@/lib/drag/internalDrag'
import { moveItemByOffset, reorderItems } from '@/lib/drag/reorder'
import {
  type ColumnId,
  type DocumentId,
  isDocumentId,
  newColumnId,
} from '@/lib/models/ids'
import {
  defaultTablePropertyValue,
  partSource,
  tableColumnType,
} from '@/lib/models/properties'
import type {
  TableColumnConfig,
  TableSectionConfig,
} from '@/lib/models/types'
import {
  focusBlockEnd,
  focusTableCell,
} from '@/lib/navigation/focusNavigation'
import { requestColumnWidthReset } from '@/lib/table/columnResize.svelte'
import {
  type TableColumnRewrite,
  type TableColumnTypeChangeChoice,
  tableCellKey,
  tableColumnConvertedValue,
  tableColumnNameConflict,
  tableColumnPathHolder,
  tableColumnTypeChangeChoices,
  tableColumnTypeChangeChosen,
  tableColumnTypeChangePlan,
  tableDocValuesAfterSave,
  tableRowBinding,
} from '@/lib/table/tableCells'
import type { TableColumnEditorState } from '@/lib/table/tableEditors'
import { sameValue } from '@/lib/utils/equality'
import {
  accessState,
  canWriteReference,
  requirePageWrite,
} from './access.svelte'
import { isCanvasSection } from './canvasSections.svelte'
import { cellSetupState } from './cellSetup.svelte'
import { requestConfirm } from './dialogs.svelte'
import { documentSummary } from './documents.svelte'
import { showWarning } from './notices.svelte'
import {
  focusAdjacentPageSection,
  pageSectionsState,
  removeSection,
} from './pageSections.svelte'
import { tableCellsState } from './tableCells.svelte'
import { saveTableConfig, tableDataState } from './tableData.svelte'
import { refocusInTable, tableRowSource } from './tableRows.svelte'

class TableColumnsState {
  tableColumnEditor = $state<TableColumnEditorState | null>(null)
  // The column whose header menu is open (FR-TABLE-049). The widths are read
  // from the header when the menu opens: they belong to the table block.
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

/**
 * Open the menu of a column header, or close it when it is already open.
 * `enter` moves focus to the first action, as a keyboard open does.
 */
export function toggleTableColumnMenu(
  header: HTMLElement,
  columnId: ColumnId,
  enter: boolean,
): void {
  if (!accessState.pageCanWrite) return
  if (tableColumnsState.tableColumnMenu?.columnId === columnId) {
    // Focus is inside the menu that is going away.
    closeTableColumnMenu(true)
    return
  }
  if (tableColumnsState.tableColumnEditor) closeTableColumnEditor()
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

// A menu whose column is gone, or whose page can no longer be written, has
// nothing left to act on.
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

/**
 * Close the column dialog from inside it (Cancel or Escape) and hand focus
 * back to the control it was opened from. A dialog that closed because
 * focus already went elsewhere leaves focus there.
 */
export function dismissTableColumnEditor(): void {
  const editor = tableColumnsState.tableColumnEditor
  const inside = document.activeElement?.closest('.table-column-editor') != null
  closeTableColumnEditor()
  if (!editor || !inside) return
  const anchor = editor.anchor
  // Once the dialog is gone: moving focus while it is still there would
  // run its own focus handling against state that was just cleared.
  void tick().then(() => {
    document.querySelector<HTMLElement>(anchor)?.focus()
  })
}

export function closeTableColumnMenu(restoreFocus: boolean): void {
  const menu = tableColumnsState.tableColumnMenu
  tableColumnsState.tableColumnMenu = null
  if (restoreFocus && menu) {
    document.querySelector<HTMLElement>(menu.anchor)?.focus()
  }
}

/**
 * Perform an action chosen from the column menu (FR-TABLE-051). The menu
 * closes first and hands focus back to the header, so a dialog the action
 * opens, or the focus it moves, comes last.
 */
export function runTableColumnMenuAction(action: ColumnMenuAction): void {
  const menu = tableColumnsState.tableColumnMenu
  if (!menu) return
  const index = tableDataState.tableConfig.columns.findIndex(
    (entry) => entry.id === menu.columnId,
  )
  const column = tableDataState.tableConfig.columns[index]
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
  const columns = tableDataState.tableConfig.columns
  const index = columns.findIndex((entry) => entry.id === columnId)
  const column = columns[index]
  if (!column) return
  const sectionId = (event.currentTarget as HTMLElement).closest<HTMLElement>(
    '[data-page-section]',
  )?.dataset.pageSection
  switch (event.key) {
    case 'Enter': {
      // FR-TABLE-090: Enter edits the column; Space and a press still open
      // its menu (FR-TABLE-049).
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
      // FR-TABLE-089: across the header row, stopping at its ends.
      event.preventDefault()
      const next = columns[index + (event.key === 'ArrowLeft' ? -1 : 1)]
      if (next) focusTableColumnHeader(next.id, sectionId)
      return
    }
    case 'ArrowDown': {
      // FR-TABLE-089: down into the column's first cell; a table without
      // rows is left as from its last row (FR-SECTION-029).
      event.preventDefault()
      const first = tableDataState.tableConfig.rows[0]
      if (first) {
        focusTableCell(first.$ref, columnId, sectionId)
      } else if (sectionId && !focusAdjacentPageSection(sectionId, 1)) {
        focusBlockEnd(sectionId)
      }
      return
    }
    case 'ArrowUp':
      // FR-TABLE-089: the header is the table's top; up leaves the block.
      event.preventDefault()
      if (sectionId) focusAdjacentPageSection(sectionId, -1)
      return
  }
}

/**
 * Focus a column's header control in the table block `sectionId` (the first
 * one on the page without it). Returns false when the column shows none, as
 * for a reader (FR-TABLE-055).
 */
export function focusTableColumnHeader(
  columnId: ColumnId,
  sectionId?: string | null,
): boolean {
  const header = tableColumnHeaderSelector(columnId)
  const element = document.querySelector<HTMLElement>(
    sectionId
      ? `[data-page-section="${CSS.escape(sectionId)}"] ${header}`
      : header,
  )
  if (!element) return false
  element.focus()
  element.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
  return true
}

export function tableColumnEditorUnpublished(
  editor: NonNullable<typeof tableColumnsState.tableColumnEditor>,
): boolean {
  if (editor.mode === 'new') {
    return editor.name !== '' || editor.type !== 'string'
  }
  const column = tableDataState.tableConfig.columns.find(
    (entry) => entry.id === editor.columnId,
  )
  return (
    !column ||
    column.name !== editor.name.trim() ||
    tableColumnType(column.type) !== editor.type
  )
}

export async function saveTableColumn(): Promise<void> {
  const editor = tableColumnsState.tableColumnEditor
  if (!editor) return
  const sectionId = tableDataState.tableSection?.id
  const name = editor.name.trim()
  if (name === '') {
    editor.error = 'Give the column a name.'
    return
  }
  const existing = tableDataState.tableConfig.columns.find(
    (current) => current.id === editor.columnId,
  )
  // A column keeps a name it already has, so a table saved before this
  // check can still have its other settings edited.
  const conflict =
    existing?.name === name
      ? null
      : tableColumnNameConflict(
          tableDataState.tableConfig.columns,
          name,
          editor.columnId,
        )
  // A renamed column keeps reading the property it was created with, so a
  // new column must not claim that property either.
  const holder =
    conflict || existing?.name === name
      ? null
      : tableColumnPathHolder(tableDataState.tableConfig, name, editor.columnId)
  if (holder) {
    editor.error = `"${name}" would show the same value as the "${holder.name}" column. Choose another name.`
    return
  }
  if (conflict) {
    editor.error =
      conflict.name.toLowerCase() === name.toLowerCase()
        ? `This table already has a column named "${conflict.name}".`
        : `"${name}" would show the same value as the "${conflict.name}" column. Choose another name.`
    return
  }
  // An edited column keeps what the dialog does not show, such as being
  // unlinked (FR-TABLE-074).
  const column: TableColumnConfig = {
    ...existing,
    id: editor.columnId ?? newColumnId(),
    name,
    type: editor.type,
  }
  let columns: TableColumnConfig[]
  let cells = tableDataState.tableConfig.cells
  let rewrite: (() => Promise<void>) | null = null
  const change =
    editor.mode === 'edit' && existing
      ? tableColumnTypeChangeChosen(
          tableColumnTypeChangeChoices(
            tableDataState.tableConfig,
            column,
            tableRowOwned,
          ),
          editor.change,
        )
      : null
  // FR-TABLE-084: a later type change of the column stops the rewrite of an
  // earlier one still running. A save that fails gives it back.
  const earlierRewrite = columnRewrites.get(column.id)
  let thisRewrite: number | null = null
  if (existing && tableColumnType(existing.type) !== column.type) {
    rewriteGeneration += 1
    thisRewrite = rewriteGeneration
    columnRewrites.set(column.id, thisRewrite)
  }
  if (change && sectionId && existing) {
    // FR-TABLE-070: the table is saved with the choice applied, then the row
    // documents are rewritten one by one (DR-0043).
    const plan = tableColumnTypeChangePlan(
      tableDataState.tableConfig,
      column,
      change,
      tableRowOwned,
      tableRowKnown,
    )
    columns = plan.config.columns
    cells = plan.config.cells
    const type = column.type
    const current = tableColumnRewriteCurrent(
      sectionId,
      column.id,
      tableColumnType(existing.type),
      type,
    )
    rewrite = async () => {
      const found = await rewriteTableRows(
        sectionId,
        plan.rewrites,
        current,
        (stored) =>
          change === 'empty'
            ? defaultTablePropertyValue(type)
            : stored === undefined
              ? undefined
              : tableColumnConvertedValue(stored, type),
      )
      await linkRowsAfterRewrite(
        sectionId,
        column.id,
        plan.linkAfterRewrite.filter((row) => found.has(row.id)),
        current,
      )
    }
  } else if (editor.mode === 'edit' && editor.columnId) {
    columns = tableDataState.tableConfig.columns.map((current) =>
      current.id === editor.columnId ? column : current,
    )
  } else {
    columns = [...tableDataState.tableConfig.columns]
    const index = Math.max(
      0,
      Math.min(editor.insertIndex ?? columns.length, columns.length),
    )
    columns.splice(index, 0, column)
    // Rows that already have a page get the new column linked to it, the
    // way a new row is linked to every column, so the cell can be typed
    // into right away.
    cells = { ...cells }
    for (const row of tableDataState.tableConfig.rows) {
      if (!isDocumentId(row.$ref)) continue
      Object.assign(cells, tableRowBinding(row.$ref, [column]).cells)
    }
  }
  const saved = await saveTableConfig({
    ...tableDataState.tableConfig,
    columns,
    cells,
  })
  if (!saved) {
    if (thisRewrite !== null && columnRewrites.get(column.id) === thisRewrite) {
      if (earlierRewrite === undefined) columnRewrites.delete(column.id)
      else columnRewrites.set(column.id, earlierRewrite)
    }
    editor.error = 'Could not save the column.'
    return
  }
  closeTableColumnEditor()
  void refocusInTable(
    sectionId,
    `[data-table-column="${CSS.escape(column.id)}"]`,
  )
  await rewrite?.()
}

/**
 * What the column dialog asks about the column's values (FR-TABLE-070):
 * nothing for a new column, an unchanged type, or a column whose change
 * would affect no row.
 */
export function tableColumnTypeChangeChoicesFor(
  editor: TableColumnEditorState,
): TableColumnTypeChangeChoice[] {
  if (editor.mode !== 'edit') return []
  const existing = tableDataState.tableConfig.columns.find(
    (current) => current.id === editor.columnId,
  )
  if (!existing) return []
  return tableColumnTypeChangeChoices(
    tableDataState.tableConfig,
    { ...existing, name: editor.name.trim() || existing.name, type: editor.type },
    tableRowOwned,
  )
}

/** Whether the table has read the row's document or the document list has. */
function tableRowKnown(id: DocumentId): boolean {
  return (
    tableDataState.tableDocValues[id] !== undefined ||
    documentSummary(id) !== null
  )
}

/**
 * A row document made for the active table block (DR-0023). A row whose
 * document has not been read yet is tried too: the rewrite checks `source`
 * on the document itself before writing (FR-TABLE-079).
 */
function tableRowOwned(id: DocumentId): boolean {
  const section = tableDataState.tableSection
  if (!section) return false
  return !tableRowKnown(id) || tableRowSource(id) === section.id
}

/** The table block `sectionId` as the open page has it, if it is open. */
function openTable(sectionId: string): TableSectionConfig | null {
  if (tableDataState.tableSection?.id === sectionId) {
    return tableDataState.tableConfig
  }
  const section = pageSectionsState.pageAndCanvasSections.find(
    (entry) => entry.id === sectionId && entry.type === 'table',
  )
  return section ? (section.table ?? { columns: [], rows: [], cells: {} }) : null
}

// FR-TABLE-084: the type change each column's rewrite belongs to.
let rewriteGeneration = 0
const columnRewrites = new Map<ColumnId, number>()

/**
 * Whether a rewrite started for the column's change from `from` to `to` is
 * still the column's latest change (FR-TABLE-084). A later change made here
 * stops it at once. Otherwise the open table decides: the column removed, or
 * showing any type but `to` once it has shown `to` (another change, someone
 * else's, or an undo), stops it. Until then the old type still counts, since
 * the table can lag behind the save for a moment. A page that is no longer
 * open does not stop it: the documents are written all the same.
 */
function tableColumnRewriteCurrent(
  sectionId: string,
  columnId: ColumnId,
  from: string,
  to: string,
): () => boolean {
  const generation = columnRewrites.get(columnId)
  let applied = false
  return () => {
    if (columnRewrites.get(columnId) !== generation) return false
    const table = openTable(sectionId)
    if (!table) return true
    const live = table.columns.find((column) => column.id === columnId)
    if (!live) return false
    const type = tableColumnType(live.type)
    if (type === to) {
      applied = true
      return true
    }
    return !applied && type === from
  }
}

/**
 * Link the cells of rows whose rewrite found the document made for the table
 * (FR-TABLE-073), while the change is still the column's latest and the table
 * is the active one; otherwise the column links them when they are opened
 * (FR-TABLE-067).
 */
async function linkRowsAfterRewrite(
  sectionId: string,
  columnId: ColumnId,
  rows: readonly TableColumnRewrite[],
  current: () => boolean,
): Promise<void> {
  if (rows.length === 0 || !current()) return
  if (tableDataState.tableSection?.id !== sectionId) return
  const cells = { ...tableDataState.tableConfig.cells }
  let added = false
  for (const { id, path } of rows) {
    const key = tableCellKey(id, columnId)
    if (cells[key] !== undefined) continue
    cells[key] = { $ref: id, path }
    added = true
  }
  if (added) await saveTableConfig({ ...tableDataState.tableConfig, cells })
}

function propertiesOf(json: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(json)
    return value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {}
  } catch {
    return {}
  }
}

const ROW_REWRITES_AT_ONCE = 4

/**
 * Write the value each row document holds for a column after its type
 * changed (FR-TABLE-071, FR-TABLE-073), a few documents at a time. A document
 * the writer cannot write, and one whose write fails, are left as they are
 * and counted (FR-TABLE-081). One that turns out not to be made for this
 * table is left alone and not counted (FR-TABLE-079). Once `current` says a
 * later type change took over, the remaining rows are left to it
 * (FR-TABLE-084). `valueFor` gets the stored value and returns the one to
 * store, or `undefined` to leave it. Returns the rows whose document was
 * found to be the table's.
 */
async function rewriteTableRows(
  sectionId: string,
  rewrites: readonly TableColumnRewrite[],
  current: () => boolean,
  valueFor: (stored: unknown) => unknown,
): Promise<Set<DocumentId>> {
  const found = new Set<DocumentId>()
  let skipped = 0
  let next = 0
  const rewriteRow = async ({ id, path }: TableColumnRewrite) => {
    if (!current()) return
    if (!canWriteReference(id)) {
      skipped += 1
      return
    }
    const result: {
      written: boolean
      value: unknown
      saved: Record<string, unknown> | null
    } = { written: false, value: undefined, saved: null }
    try {
      await withDocumentSocket(
        id,
        (document, socket) => {
          // FR-TABLE-084: the document took a while to load; check again.
          if (!current()) return
          const properties = propertiesOf(document.getSection('properties'))
          // FR-TABLE-079: the document is checked again, as it is now.
          if (partSource(properties) !== sectionId) return
          found.add(id)
          const stored = properties[path]
          const value = valueFor(stored)
          if (value === undefined || sameValue(stored, value)) return
          const update = document.setProperty(path, JSON.stringify(value))
          if (update.length > 0) socket.sendUpdate(update)
          result.written = true
          result.value = value
          result.saved = propertiesOf(document.getSection('properties'))
        },
        'properties',
      )
    } catch {
      skipped += 1
      return
    }
    if (!result.written) return
    tableDataState.tableDocValues = {
      ...tableDataState.tableDocValues,
      [id]: tableDocValuesAfterSave(
        tableDataState.tableDocValues[id],
        result.saved,
        path,
        result.value,
      ),
    }
  }
  const worker = async () => {
    while (next < rewrites.length) {
      const rewrite = rewrites[next]
      next += 1
      if (rewrite) await rewriteRow(rewrite)
    }
  }
  await Promise.all(
    Array.from(
      { length: Math.min(ROW_REWRITES_AT_ONCE, rewrites.length) },
      worker,
    ),
  )
  if (skipped > 0) {
    showWarning(
      skipped === 1
        ? 'One row could not be rewritten and keeps its old value.'
        : `${skipped} rows could not be rewritten and keep their old values.`,
    )
  }
  return found
}

export function removeTableColumn(
  columnId: ColumnId | null = tableColumnsState.tableColumnEditor?.columnId ??
    null,
): void {
  if (!requirePageWrite()) return
  const section = tableDataState.tableSection
  if (!columnId || !section) return
  if (tableDataState.tableConfig.columns.length <= 1) {
    // DR-0056: a table object stays on its canvas; the object itself is
    // taken off the canvas, as any object is.
    if (isCanvasSection(section.id)) {
      showWarning('A table needs at least one column.')
      return
    }
    requestConfirm({
      title: 'Remove table?',
      message:
        'A table needs at least one column. Removing the last column removes the table from the page.',
      confirmLabel: 'Remove table',
      action: () => removeSection(section),
    })
    return
  }
  const position = tableDataState.tableConfig.columns.findIndex(
    (column) => column.id === columnId,
  )
  const neighbor =
    tableDataState.tableConfig.columns[position + 1]?.id ??
    tableDataState.tableConfig.columns[position - 1]?.id ??
    null
  requestConfirm({
    title: 'Remove column?',
    message:
      'The column is removed from the table. Property values on the row documents are kept.',
    confirmLabel: 'Remove column',
    action: async () => {
      const cells = Object.fromEntries(
        Object.entries(tableDataState.tableConfig.cells).filter(
          ([key]) => !key.endsWith(`|${columnId}`),
        ),
      )
      await saveTableConfig({
        ...tableDataState.tableConfig,
        columns: tableDataState.tableConfig.columns.filter(
          (column) => column.id !== columnId,
        ),
        cells,
      })
      if (tableColumnsState.tableColumnEditor?.columnId === columnId) {
        closeTableColumnEditor()
      }
      if (cellSetupState.tableCellSetup?.columnId === columnId)
        cellSetupState.tableCellSetup = null
      if (tableCellsState.tableCellEdit?.columnId === columnId)
        tableCellsState.tableCellEdit = null
      // The header the confirmation would return focus to is gone with its
      // column; the column that took its place gets it instead.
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
  const columns = moveItemByOffset(
    tableDataState.tableConfig.columns,
    tableDataState.tableConfig.columns.findIndex(
      (column) => column.id === columnId,
    ),
    offset,
  )
  if (!columns) return
  const saved = await saveTableConfig({
    ...tableDataState.tableConfig,
    columns,
  })
  if (saved && refocus) await refocusInTable(sectionId, refocus)
}

export function beginTableColumnDrag(
  event: DragEvent,
  columnId: ColumnId,
): void {
  if (!requirePageWrite()) return
  if (
    !tableDataState.tableConfig.columns.some((column) => column.id === columnId)
  )
    return
  // A menu left open would stay where its header was.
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
  const columns = reorderItems(
    tableDataState.tableConfig.columns,
    tableDataState.tableConfig.columns.findIndex(
      (column) => column.id === sourceId,
    ),
    tableDataState.tableConfig.columns.findIndex(
      (column) => column.id === targetId,
    ),
    after,
  )
  if (!columns) return
  void saveTableConfig({ ...tableDataState.tableConfig, columns })
}
