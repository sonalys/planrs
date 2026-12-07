import { tick } from 'svelte'
import { ApiError } from '@/lib/api/client'
import { withDocumentSocket } from '@/lib/api/documentSockets'
import { writeTableRowProperties } from '@/lib/api/pagePropertyWrites'
import { errorText } from '@/lib/api/wasm'
import { rowDropTargetAtY } from '@/lib/drag/arrange'
import { setDragPreview } from '@/lib/drag/dragImage'
import { beginInternalDrag, endInternalDrag } from '@/lib/drag/internalDrag'
import { moveItemByOffset, reorderItems } from '@/lib/drag/reorder'
import {
  type ColumnId,
  type DocumentId,
  isDocumentId,
  type LocalRowId,
  newLocalRowId,
  type TableRowKey,
  tryTableRowKey,
} from '@/lib/models/ids'
import { partSource } from '@/lib/models/properties'
import type {
  TableColumnConfig,
  TableRowConfig,
  TableSectionConfig,
} from '@/lib/models/types'
import { focusTableCell } from '@/lib/navigation/focusNavigation'
import {
  adjacentTableCell,
  type TableCellDirection,
  tableCellKey,
  tableOwnedPageIds,
  tableRowBinding,
} from '@/lib/table/tableCells'
import { accessState, requirePageWrite } from './access.svelte'
import { cellSetupState, loadTableCellFields } from './cellSetup.svelte'
import { workspace } from './connection.svelte'
import {
  documentsState,
  documentSummary,
  PAGE_CONTENT_TYPE,
} from './documents.svelte'
import { noticesState, showError } from './notices.svelte'
import { pageHistoryState, pushPageHistory } from './pageHistory'
import { focusAdjacentPageSection } from './pageSections.svelte'
import { routingState } from './routing.svelte'
import {
  activateTableSection,
  isLocalTableRow,
  startTableCellEdit,
  tableCellsState,
} from './tableCells.svelte'
import { saveTableConfig, tableDataState } from './tableData.svelte'

class TableRowsState {
  tableRowDrag = $state<TableRowKey | null>(null)
  tableRowDragSection = $state<string | null>(null)
  tableRowDrop = $state<{
    rowRef: TableRowKey
    after: boolean
  } | null>(null)
  // Documents made for a table row keep normal value rendering. A reference
  // column's field pulled from a page of its own renders as a reference to
  // that page (FR-TABLE-064); other columns never link (FR-TABLE-063).
  // Plain getter avoids a module-level `$derived` node that can become inert.
  get tableRowPageIds(): Set<string> {
    return tableOwnedPageIds(
      documentsState.documents,
      tableDataState.tableDocValues,
    )
  }
}

export const tableRowsState = new TableRowsState()

/**
 * DR-0023: a row's document is a part of one table. It is placed under the
 * page, and its `source` names the table block, since a page can hold
 * several tables.
 */
export function tableRowSource(id: DocumentId): string | null {
  return (
    partSource(tableDataState.tableDocValues[id]) ??
    partSource(documentSummary(id)?.properties)
  )
}

/**
 * The document `id` is placed under. Asks when no summary is held, as
 * happens offline, and rejects when that lookup fails.
 */
export async function documentParent(id: DocumentId): Promise<string | null> {
  const known = documentSummary(id) ?? (await workspace.getDocument(id))
  const parent = known?.properties.parent
  return typeof parent === 'string' ? parent : null
}

async function createTableRowDocument(
  pageId: DocumentId,
  sectionId: string,
  columns: TableColumnConfig[],
): Promise<{ id: DocumentId; properties: Record<string, unknown> }> {
  const document = await workspace.createDocument({
    content_type: PAGE_CONTENT_TYPE,
    parent: pageId,
  })
  const binding = tableRowBinding(document.id, columns)
  const properties = {
    title: '',
    ...binding.properties,
    source: sectionId,
  }
  // `source` first, so the new row is never a page without one (DR-0068
  // 6a-3b, FR-PROP-101).
  await withDocumentSocket(
    document.id,
    (tableDocument, tableSocket) => {
      for (const update of writeTableRowProperties(tableDocument, properties)) {
        tableSocket.sendUpdate(update)
      }
    },
    'properties',
  )
  documentsState.documents = [
    {
      ...document,
      properties: {
        ...document.properties,
        ...properties,
      },
    },
    ...documentsState.documents.filter((entry) => entry.id !== document.id),
  ]
  documentsState.pageTitles = {
    ...documentsState.pageTitles,
    [document.id]: '',
  }
  return { id: document.id, properties }
}

export async function materializeTableRow(
  rowRef: LocalRowId,
): Promise<DocumentId | null> {
  if (!requirePageWrite()) return null
  const pageId = routingState.selectedId
  const section = tableDataState.tableSection
  if (!pageId || !section) return null
  try {
    const { id, properties } = await createTableRowDocument(
      pageId,
      section.id,
      tableDataState.tableConfig.columns,
    )
    if (
      routingState.selectedId !== pageId ||
      tableDataState.tableSection?.id !== section.id
    ) {
      // The user moved to another table or page meanwhile. Listed there,
      // the row would be a part of neither table.
      await workspace.deleteDocument(id).catch(() => undefined)
      documentsState.documents = documentsState.documents.filter(
        (document) => document.id !== id,
      )
      return null
    }
    const binding = tableRowBinding(id, tableDataState.tableConfig.columns)
    const prefix = `${rowRef}|`
    const cells: TableSectionConfig['cells'] = {}
    for (const [key, cell] of Object.entries(
      tableDataState.tableConfig.cells,
    )) {
      cells[key.startsWith(prefix) ? `${id}${key.slice(prefix.length)}` : key] =
        cell
    }
    for (const [key, cell] of Object.entries(binding.cells)) {
      if (!(key in cells)) cells[key] = cell
    }
    const rows = tableDataState.tableConfig.rows.map((row) =>
      row.$ref === rowRef ? { $ref: id } : row,
    )
    const saved = await saveTableConfig({
      ...tableDataState.tableConfig,
      rows,
      cells,
    })
    if (!saved) return null
    tableDataState.tableDocValues = {
      ...tableDataState.tableDocValues,
      [id]: { ...properties, ...(tableDataState.tableDocValues[id] ?? {}) },
    }
    if (cellSetupState.tableCellSetup?.rowRef === rowRef) {
      cellSetupState.tableCellSetup.rowRef = id
      cellSetupState.tableCellSetup.docId = id
      cellSetupState.tableCellSetup.anchor = `[data-table-cell="${CSS.escape(
        tableCellKey(id, cellSetupState.tableCellSetup.columnId),
      )}"]`
    }
    return id
  } catch (error) {
    showError(errorText(error))
    return null
  }
}

export async function createTableRowPage(): Promise<void> {
  const setup = cellSetupState.tableCellSetup
  if (!setup || !isLocalTableRow(setup.rowRef)) return
  setup.error = ''
  const id = await materializeTableRow(setup.rowRef)
  if (!id) {
    if (cellSetupState.tableCellSetup === setup)
      setup.error = 'Could not create the page.'
    return
  }
  if (cellSetupState.tableCellSetup !== setup) return
  await loadTableCellFields(id)
}

export function isTableRowDraftEmpty(rowRef: TableRowKey): boolean {
  if (!isLocalTableRow(rowRef)) return false
  const prefix = `${rowRef}|`
  return !Object.keys(tableDataState.tableConfig.cells).some((key) =>
    key.startsWith(prefix),
  )
}

async function addTableRowAndFocus(column: TableColumnConfig): Promise<void> {
  if (!requirePageWrite()) return
  if (!tableDataState.tableSection) return
  const rowRef = newLocalRowId()
  const saved = await saveTableConfig({
    ...tableDataState.tableConfig,
    rows: [...tableDataState.tableConfig.rows, { $ref: rowRef }],
  })
  if (!saved) return
  await tick()
  focusTableCell(rowRef, column.id, tableDataState.tableSection?.id)
}

/** The "Add row" control: edit the trailing blank row, or add one. */
export function addTableRow(sectionId: string): void {
  if (!requirePageWrite()) return
  activateTableSection(sectionId)
  const column = tableDataState.tableConfig.columns[0]
  if (!column) return
  const last =
    tableDataState.tableConfig.rows[tableDataState.tableConfig.rows.length - 1]
  if (last && isTableRowDraftEmpty(last.$ref)) {
    focusTableCell(last.$ref, column.id, sectionId)
    void startTableCellEdit(last.$ref, column)
    return
  }
  void addTableRowAndFocus(column)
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
  else if (direction === 'down') focusAdjacentPageSection(sectionId, 1)
}

export async function removeTableRow(
  row: TableRowConfig,
  options: { recordHistory?: boolean } = {},
): Promise<void> {
  if (!requirePageWrite()) return
  const sectionId = tableDataState.tableSection?.id ?? null
  const pageId = routingState.selectedId
  const beforeRows = tableDataState.tableConfig.rows
  const rowIndex = beforeRows.findIndex((entry) => entry.$ref === row.$ref)
  if (rowIndex < 0) return
  const removedCells = Object.fromEntries(
    Object.entries(tableDataState.tableConfig.cells).filter(([key]) =>
      key.startsWith(`${row.$ref}|`),
    ),
  )
  // FR-TABLE-059, FR-TABLE-060: only a document made for this table goes
  // with its row. Read before the save, which drops the row's values.
  const madeHere =
    isDocumentId(row.$ref) &&
    sectionId !== null &&
    tableRowSource(row.$ref) === sectionId
  const savedDocSummary = isDocumentId(row.$ref)
    ? documentSummary(row.$ref)
    : null
  const savedDocValues = isDocumentId(row.$ref)
    ? tableDataState.tableDocValues[row.$ref]
    : undefined
  const savedPageTitle = isDocumentId(row.$ref)
    ? documentsState.pageTitles[row.$ref]
    : undefined
  const cells = Object.fromEntries(
    Object.entries(tableDataState.tableConfig.cells).filter(
      ([key]) => !key.startsWith(`${row.$ref}|`),
    ),
  )
  const remaining = beforeRows.filter((entry) => entry.$ref !== row.$ref)
  // Keep one blank draft so an emptied table can still be continued with
  // the arrow-key row flow.
  const placeholderRowRef = remaining.length === 0 ? newLocalRowId() : null
  const rows = placeholderRowRef ? [{ $ref: placeholderRowRef }] : remaining
  const saved = await saveTableConfig({
    ...tableDataState.tableConfig,
    rows,
    cells,
  })
  if (tableCellsState.tableCellEdit?.rowRef === row.$ref)
    tableCellsState.tableCellEdit = null
  if (cellSetupState.tableCellSetup?.rowRef === row.$ref)
    cellSetupState.tableCellSetup = null
  // A row that is still listed keeps its document.
  if (!saved) return

  const trashRowDoc = async (): Promise<boolean> => {
    if (!madeHere || !isDocumentId(row.$ref)) return false
    try {
      if ((await documentParent(row.$ref)) !== pageId) return false
      await workspace.deleteDocument(row.$ref)
      documentsState.documents = documentsState.documents.filter(
        (document) => document.id !== row.$ref,
      )
      const titles = { ...documentsState.pageTitles }
      delete titles[row.$ref]
      documentsState.pageTitles = titles
      return true
    } catch (error) {
      if (!(error instanceof ApiError && error.status === 404)) {
        noticesState.editorError = errorText(error)
      }
      return false
    }
  }

  const trashedRowDoc = await trashRowDoc()

  if (
    options.recordHistory !== false &&
    !pageHistoryState.replayingPageHistory &&
    sectionId !== null
  ) {
    const restoreRow = async (): Promise<void> => {
      if (trashedRowDoc && isDocumentId(row.$ref)) {
        try {
          await workspace.restoreDocument(row.$ref)
        } catch (error) {
          if (!(error instanceof ApiError && error.status === 404)) {
            noticesState.editorError = errorText(error)
            return
          }
        }
        // Clear any denied/redacted markers set while the row doc was trashed
        // and restore its cached summary, title, and values so every cell
        // reappears intact right away.
        if (accessState.deniedReferenceIds[row.$ref]) {
          const denied = { ...accessState.deniedReferenceIds }
          delete denied[row.$ref]
          accessState.deniedReferenceIds = denied
        }
        if (tableDataState.tableDocRedacted[row.$ref]) {
          const redacted = { ...tableDataState.tableDocRedacted }
          delete redacted[row.$ref]
          tableDataState.tableDocRedacted = redacted
        }
        if (
          savedDocSummary &&
          !documentsState.documents.some((document) => document.id === row.$ref)
        ) {
          documentsState.documents = [
            ...documentsState.documents,
            savedDocSummary,
          ]
        }
        if (savedPageTitle !== undefined) {
          documentsState.pageTitles = {
            ...documentsState.pageTitles,
            [row.$ref]: savedPageTitle,
          }
        }
        if (savedDocValues !== undefined) {
          tableDataState.tableDocValues = {
            ...tableDataState.tableDocValues,
            [row.$ref]: savedDocValues,
          }
        }
      }
      activateTableSection(sectionId)
      const liveConfig = tableDataState.tableConfig
      if (liveConfig.rows.some((entry) => entry.$ref === row.$ref)) return
      const baseRows =
        placeholderRowRef &&
        liveConfig.rows.length === 1 &&
        liveConfig.rows[0]?.$ref === placeholderRowRef &&
        isTableRowDraftEmpty(placeholderRowRef)
          ? []
          : [...liveConfig.rows]
      const at = Math.max(0, Math.min(rowIndex, baseRows.length))
      baseRows.splice(at, 0, row)
      const restored = await saveTableConfig({
        ...liveConfig,
        rows: baseRows,
        cells: { ...liveConfig.cells, ...removedCells },
      })
      if (!restored) return
      await tick()
      const firstColumn = liveConfig.columns[0]
      if (firstColumn) {
        focusTableCell(row.$ref, firstColumn.id, sectionId)
      }
    }

    const deleteRowAgain = async (): Promise<void> => {
      activateTableSection(sectionId)
      const liveConfig = tableDataState.tableConfig
      const nextCells = Object.fromEntries(
        Object.entries(liveConfig.cells).filter(
          ([key]) => !key.startsWith(`${row.$ref}|`),
        ),
      )
      const nextRemaining = liveConfig.rows.filter(
        (entry) => entry.$ref !== row.$ref,
      )
      const nextRows =
        nextRemaining.length > 0
          ? nextRemaining
          : [{ $ref: placeholderRowRef ?? newLocalRowId() }]
      const removedAgain = await saveTableConfig({
        ...liveConfig,
        rows: nextRows,
        cells: nextCells,
      })
      if (tableCellsState.tableCellEdit?.rowRef === row.$ref) {
        tableCellsState.tableCellEdit = null
      }
      if (cellSetupState.tableCellSetup?.rowRef === row.$ref) {
        cellSetupState.tableCellSetup = null
      }
      if (removedAgain && trashedRowDoc) {
        await trashRowDoc()
      }
    }

    pushPageHistory({
      undo: restoreRow,
      redo: deleteRowAgain,
    })
  }
}

export async function moveTableRow(
  rowRef: TableRowKey,
  offset: number,
  refocus?: string,
): Promise<void> {
  if (!requirePageWrite()) return
  const sectionId = tableDataState.tableSection?.id
  const rows = moveItemByOffset(
    tableDataState.tableConfig.rows,
    tableDataState.tableConfig.rows.findIndex((row) => row.$ref === rowRef),
    offset,
  )
  if (!rows) return
  const saved = await saveTableConfig({ ...tableDataState.tableConfig, rows })
  if (saved && refocus) await refocusInTable(sectionId, refocus)
}

export function handleTableRowReorderKeydown(
  event: KeyboardEvent,
  rowRef: TableRowKey,
): void {
  if (!event.altKey) return
  if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
  event.preventDefault()
  void moveTableRow(
    rowRef,
    event.key === 'ArrowUp' ? -1 : 1,
    `[data-table-row-drag="${CSS.escape(rowRef)}"]`,
  )
}

export function beginTableRowDrag(event: DragEvent, rowRef: TableRowKey): void {
  if (!requirePageWrite()) return
  if (!tableDataState.tableConfig.rows.some((row) => row.$ref === rowRef))
    return
  const row =
    event.currentTarget instanceof HTMLElement ? event.currentTarget : null
  if (row) setDragPreview(event, row)
  tableRowsState.tableRowDrag = rowRef
  tableRowsState.tableRowDragSection =
    row
      ?.closest<HTMLElement>('[data-page-section]')
      ?.getAttribute('data-page-section') ??
    tableDataState.tableSection?.id ??
    null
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
  const drop = tableRowDropAtY(clientY)
  endTableRowDrag()
  if (!drop) return
  reorderTableRow(sourceRef, drop.rowRef, drop.after)
}

function reorderTableRow(
  sourceRef: TableRowKey,
  targetRef: TableRowKey,
  after: boolean,
): void {
  if (!requirePageWrite()) return
  const rows = reorderItems(
    tableDataState.tableConfig.rows,
    tableDataState.tableConfig.rows.findIndex((row) => row.$ref === sourceRef),
    tableDataState.tableConfig.rows.findIndex((row) => row.$ref === targetRef),
    after,
  )
  if (!rows) return
  void saveTableConfig({ ...tableDataState.tableConfig, rows })
}
