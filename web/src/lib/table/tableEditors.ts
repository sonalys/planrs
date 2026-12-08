import type { ColumnId } from '@/lib/models/ids'
import type { PropertyType } from '@/lib/models/page/properties'
import type { TableColumnTypeChange } from './tableCells'

export interface TableColumnEditorState {
  mode: 'new' | 'edit'
  columnId: ColumnId | null
  anchor: string
  name: string
  type: PropertyType
  /**
   * What to do with the column's values when its type changes
   * (FR-TABLE-070, FR-TABLE-105); `null` until the writer picks, which means
   * the first available choice.
   */
  change: TableColumnTypeChange | null
  insertIndex: number | null
  error: string
}
