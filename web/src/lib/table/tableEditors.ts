import type { ColumnId, DocumentId, TableRowKey } from '@/lib/models/ids'
import type { PropertyType } from '@/lib/models/properties'

export interface TableColumnEditorState {
  mode: 'new' | 'edit'
  columnId: ColumnId | null
  anchor: string
  name: string
  type: PropertyType
  insertIndex: number | null
  error: string
}

export interface TableCellSetupState {
  rowRef: TableRowKey
  columnId: ColumnId
  anchor: string
  docId: DocumentId | null
  loading: boolean
  fields: Array<{ path: string; label: string; type: string }>
  path: string
  newPropertyOpen: boolean
  newPropertyName: string
  newPropertyType: PropertyType
  error: string
}

export interface ViewSourceEditorState {
  anchor: string
  /** The view block being edited. */
  sectionId: string
  /** The chosen source page. */
  docId: DocumentId | null
  /** The chosen block id on that page. */
  block: string | null
  /** Saving. */
  loading: boolean
  error: string
}
