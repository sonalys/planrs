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
  sectionId: string
  docId: DocumentId | null
  section: 'checklist' | 'table'
  availableSections: Array<'checklist' | 'table'>
  loading: boolean
  loadingSections: boolean
  error: string
}
