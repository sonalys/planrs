import { withDocumentSocket } from '@/lib/api/documentSockets'
import { writePageProperty } from '@/lib/api/pagePropertyWrites'
import { errorText } from '@/lib/api/wasm'
import type { DocumentId, TableRowKey } from '@/lib/models/ids'
import {
  defaultTablePropertyValue,
  INTERNAL_PROPERTY_KEYS,
  propertyLabel,
  tableColumnType,
} from '@/lib/models/properties'
import type { TableCellConfig, TableColumnConfig } from '@/lib/models/types'
import {
  tableCellKey,
  tableColumnIsReference,
  tableColumnLinksByHand,
} from '@/lib/table/tableCells'
import type { TableCellSetupState } from '@/lib/table/tableEditors'
import {
  canReadReference,
  canWriteReference,
  requirePageWrite,
} from './access.svelte'
import { documentsState, pageTitle } from './documents.svelte'
import { loadReferenceTarget } from './references.svelte'
import {
  isLocalTableRow,
  tableCellConfig,
  tableCellsState,
  tableRowLabel,
} from './tableCells.svelte'
import { saveTableConfig, tableDataState } from './tableData.svelte'

class CellSetupState {
  tableCellSetup = $state<TableCellSetupState | null>(null)
  // Plain getters track underlying state inside each caller's reactive scope
  // without creating module-level `$derived` nodes that can become inert.
  get tableCellAttributeOptions(): Array<{
    value: string
    label: string
    type: string
    note: string
  }> {
    const setup = this.tableCellSetup
    if (!setup) return []
    return setup.fields
      .toSorted((left, right) => {
        const rank = (field: { path: string; type: string }) =>
          field.path === 'title' ? 0 : field.type === 'string' ? 1 : 2
        return rank(left) - rank(right) || left.label.localeCompare(right.label)
      })
      .map((field) => ({
        value: field.path,
        label: field.label,
        type: field.type,
        note: field.path.includes('.') ? field.path : '',
      }))
  }
  get tableCellDocOptions(): Array<{ id: DocumentId; title: string }> {
    const setup = this.tableCellSetup
    if (!setup) return []
    const options = documentsState.sortedDocuments
      .filter((document) => canReadReference(document.id))
      .map((document) => ({
        id: document.id,
        title: pageTitle(document.id),
      }))
    if (setup.docId && !options.some((option) => option.id === setup.docId)) {
      options.unshift({
        id: setup.docId,
        title: tableRowLabel(setup.docId),
      })
    }
    return options
  }
}

export const cellSetupState = new CellSetupState()

export function openTableCellSetup(
  rowRef: TableRowKey,
  column: TableColumnConfig,
): void {
  if (!requirePageWrite()) return
  if (!tableDataState.tableSection) return
  // FR-TABLE-065, FR-TABLE-075: only a reference column's and an unlinked
  // column's cells are linked by hand.
  if (!tableColumnLinksByHand(column)) return
  if (
    cellSetupState.tableCellSetup?.rowRef === rowRef &&
    cellSetupState.tableCellSetup.columnId === column.id
  ) {
    closeTableCellSetup()
    return
  }
  const existing = tableCellConfig(rowRef, column)
  tableCellsState.tableCellEdit = null
  cellSetupState.tableCellSetup = {
    rowRef,
    columnId: column.id,
    anchor: `[data-table-cell="${CSS.escape(
      tableCellKey(rowRef, column.id),
    )}"]`,
    docId: existing?.$ref ?? (isLocalTableRow(rowRef) ? null : rowRef),
    loading: true,
    fields: [],
    path: existing?.path ?? '',
    newPropertyOpen: false,
    newPropertyName: '',
    newPropertyType: 'string',
    error: '',
  }
  void loadTableCellFields(cellSetupState.tableCellSetup.docId)
}

export function closeTableCellSetup(): void {
  cellSetupState.tableCellSetup = null
}

export function tableCellSetupUnpublished(
  setup: NonNullable<typeof cellSetupState.tableCellSetup>,
): boolean {
  const column = tableDataState.tableConfig.columns.find(
    (entry) => entry.id === setup.columnId,
  )
  if (!column) return false
  const existing = tableCellConfig(setup.rowRef, column)
  const initialDocId =
    existing?.$ref ?? (isLocalTableRow(setup.rowRef) ? null : setup.rowRef)
  return (
    (setup.docId ?? '') !== (initialDocId ?? '') ||
    setup.path !== (existing?.path ?? '')
  )
}

export async function loadTableCellFields(
  docId: DocumentId | null,
): Promise<void> {
  const setup = cellSetupState.tableCellSetup
  if (!setup) return
  if (!docId) {
    setup.fields = []
    setup.loading = false
    return
  }
  if (!canReadReference(docId)) {
    setup.fields = []
    setup.loading = false
    setup.error = 'You do not have access to that page.'
    return
  }
  setup.loading = true
  setup.error = ''
  try {
    const details = await loadReferenceTarget(docId)
    if (cellSetupState.tableCellSetup !== setup) return
    setup.fields = details.properties
      .filter((field) => !field.path.includes('.'))
      .map((field) => ({
        path: field.path,
        label: field.label,
        type: field.type,
      }))
    if (
      setup.path !== '' &&
      !setup.fields.some((field) => field.path === setup.path)
    ) {
      setup.fields.push({
        path: setup.path,
        label: propertyLabel(setup.path),
        type: 'field',
      })
    }
  } catch (error) {
    if (cellSetupState.tableCellSetup === setup) setup.error = errorText(error)
  } finally {
    if (cellSetupState.tableCellSetup === setup) setup.loading = false
  }
}

export function chooseTableCellDoc(id: DocumentId): void {
  const setup = cellSetupState.tableCellSetup
  if (!setup) return
  setup.docId = id
  setup.path = ''
  setup.error = ''
  void loadTableCellFields(id)
}

export function chooseTableCellProperty(path: string): void {
  const setup = cellSetupState.tableCellSetup
  if (!setup) return
  setup.path = path
  setup.error = ''
}

export function openTableCellNewProperty(): void {
  const setup = cellSetupState.tableCellSetup
  if (!setup) return
  if (setup.docId === '') {
    setup.error = 'Choose a page.'
    return
  }
  const existing = new Set(setup.fields.map((field) => field.path))
  let name = 'property'
  let index = 2
  while (existing.has(name)) {
    name = `property-${index}`
    index += 1
  }
  setup.newPropertyName = name
  // FR-TABLE-075: an unlinked column's new property takes the column's type.
  // A reference column's cell can read a property of any type.
  const column = tableDataState.tableConfig.columns.find(
    (entry) => entry.id === setup.columnId,
  )
  setup.newPropertyType = column?.unlinked
    ? tableColumnType(column.type)
    : 'string'
  setup.newPropertyOpen = true
  setup.error = ''
}

export function closeTableCellNewProperty(): void {
  if (!cellSetupState.tableCellSetup) return
  cellSetupState.tableCellSetup.newPropertyOpen = false
  cellSetupState.tableCellSetup.error = ''
}

export async function createTableCellProperty(): Promise<void> {
  const setup = cellSetupState.tableCellSetup
  if (!setup) return
  const name = setup.newPropertyName.trim()
  if (name === '') return
  if (INTERNAL_PROPERTY_KEYS.has(name)) {
    setup.error = 'That property name is reserved.'
    return
  }
  if (setup.fields.some((field) => field.path === name)) {
    setup.error = 'That property already exists.'
    return
  }
  if (!canWriteReference(setup.docId)) {
    setup.error = 'You do not have write access to that page.'
    return
  }
  const type = setup.newPropertyType
  setup.error = ''
  try {
    const pageId = setup.docId
    if (!pageId) return
    await withDocumentSocket(
      pageId,
      (document, socket) => {
        const update = writePageProperty(
          document,
          pageId,
          name,
          defaultTablePropertyValue(type),
        )
        if (update.length > 0) socket.sendUpdate(update)
      },
      'properties',
    )
    if (cellSetupState.tableCellSetup !== setup) return
    setup.newPropertyOpen = false
    await loadTableCellFields(setup.docId)
    if (cellSetupState.tableCellSetup !== setup) return
    setup.path = name
  } catch (error) {
    if (cellSetupState.tableCellSetup === setup) setup.error = errorText(error)
  }
}

export async function linkTableCellProperty(): Promise<void> {
  const setup = cellSetupState.tableCellSetup
  if (!setup) return
  const documentOnly = setup.path === ''
  if (setup.docId === '') {
    setup.error = 'Choose a page.'
    return
  }
  if (!setup.docId) {
    setup.error = 'Choose a page first.'
    return
  }
  const column = tableDataState.tableConfig.columns.find(
    (entry) => entry.id === setup.columnId,
  )
  // FR-TABLE-065: the column may have changed type while the panel was open.
  if (!column || !tableColumnLinksByHand(column)) {
    setup.error =
      'Only a cell of a reference column or an unlinked column can be linked.'
    return
  }
  // FR-TABLE-083: only a reference column's cell can hold a page itself; any
  // other column's cell reads one of the page's properties.
  if (documentOnly && !tableColumnIsReference(column)) {
    setup.error = 'Choose a property.'
    return
  }
  const key = tableCellKey(setup.rowRef, setup.columnId)
  const cells: Record<string, TableCellConfig> = {
    ...tableDataState.tableConfig.cells,
    [key]: {
      $ref: setup.docId,
      path: documentOnly ? '' : setup.path,
    },
  }
  // FR-TABLE-066: linking a cell leaves the column a reference column, so
  // its other cells and the next link keep working the same way.
  const saved = await saveTableConfig({
    ...tableDataState.tableConfig,
    cells,
  })
  if (!saved) {
    setup.error = 'Could not link the cell.'
    return
  }
  cellSetupState.tableCellSetup = null
  // The cell now shows the linked value as a reference to its page. It is not
  // opened for editing here: the column stays a reference column, and until
  // the linked page's values arrive an editor would offer a page picker for
  // whatever the property holds.
  tableCellsState.tableCellEdit = null
}

export async function clearTableCellProperty(): Promise<void> {
  const setup = cellSetupState.tableCellSetup
  if (!setup) return
  const key = tableCellKey(setup.rowRef, setup.columnId)
  const cells = { ...tableDataState.tableConfig.cells }
  delete cells[key]
  await saveTableConfig({ ...tableDataState.tableConfig, cells })
  closeTableCellSetup()
  if (
    tableCellsState.tableCellEdit?.rowRef === setup.rowRef &&
    tableCellsState.tableCellEdit.columnId === setup.columnId
  ) {
    tableCellsState.tableCellEdit = null
  }
}
