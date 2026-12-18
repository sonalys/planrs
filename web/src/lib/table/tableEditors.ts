import type { ColumnId } from '@/lib/models/ids'
import type { PropertyType } from '@/lib/models/page/properties'
import type { TableColumnTypeChange } from './tableCells'

export type ColumnMenuAction =
  | 'edit'
  | 'toggle-wrap'
  | 'insert-left'
  | 'insert-right'
  | 'move-left'
  | 'move-right'
  | 'reset-width'
  | 'reset-all-widths'
  | 'delete'

export type RowMenuAction =
  | 'insert-above'
  | 'insert-below'
  | 'move-up'
  | 'move-down'
  | 'delete'

export interface TableColumnEditorState {
  mode: 'new' | 'edit'
  columnId: ColumnId | null
  anchor: string
  name: string
  type: PropertyType
  wrap: boolean

  change: TableColumnTypeChange | null
  insertIndex: number | null
  error: string
}
