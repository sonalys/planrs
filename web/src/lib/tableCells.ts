import type { ColumnId, DocumentId, TableRowKey } from './ids'
import type {
  TableCellConfig,
  TableColumnConfig,
  TableSectionConfig,
} from './types'

export function tableCellKey(
  rowRef: TableRowKey,
  columnId: ColumnId,
): string {
  return `${rowRef}|${columnId}`
}

export function tableCellConfig(
  config: TableSectionConfig,
  rowRef: TableRowKey,
  column: TableColumnConfig,
): TableCellConfig | null {
  return config.cells[tableCellKey(rowRef, column.id)] ?? null
}

export function tableCellSourceId(
  config: TableSectionConfig,
  rowRef: TableRowKey,
  column: TableColumnConfig,
): DocumentId | null {
  return tableCellConfig(config, rowRef, column)?.$ref ?? null
}

/** A linked cell may only be edited when its source document is writable. */
export function tableCellCanWrite(
  config: TableSectionConfig,
  rowRef: TableRowKey,
  column: TableColumnConfig,
  canWrite: (id: DocumentId) => boolean,
): boolean {
  const source = tableCellSourceId(config, rowRef, column)
  return source !== null && canWrite(source)
}

/**
 * A cell is redacted when its source document is unreadable. The explicit
 * redaction map covers documents removed from the readable set after their
 * subscription started.
 */
export function tableCellRedacted(
  config: TableSectionConfig,
  rowRef: TableRowKey,
  column: TableColumnConfig,
  canRead: (id: DocumentId) => boolean,
  redacted: Record<string, boolean>,
): boolean {
  const source = tableCellSourceId(config, rowRef, column)
  if (source === null) return false
  return redacted[source] === true || !canRead(source)
}
