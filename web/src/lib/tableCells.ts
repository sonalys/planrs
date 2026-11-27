import { sameValue } from './equality'
import {
  tryColumnId,
  tryTableRowKey,
  type ColumnId,
  type DocumentId,
  type TableRowKey,
} from './ids'
import { propertyInputValue, propertyValueHtml } from './properties'
import type {
  TableCellConfig,
  TableColumnConfig,
  TableSectionConfig,
} from './types'

/**
 * Stable identity of a table cell: the row key (a document UUID or a
 * `local-row:<UUID>`) plus the column UUID. It deliberately never uses row or
 * column indexes, so reordering the table leaves selections, focus markers,
 * and pending edits attached to the same logical cell.
 */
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

export type TableCellDirection = 'up' | 'down' | 'left' | 'right'

export interface TableCellPosition {
  rowRef: TableRowKey
  columnId: ColumnId
}

/** Prefix for a table-cell focus target in a deep link. */
export const TABLE_CELL_FOCUS_PREFIX = 'cell:'

/** Stable deep-link focus key for a table cell. */
export function tableCellFocusKey(
  rowRef: TableRowKey,
  columnId: ColumnId,
): string {
  return `${TABLE_CELL_FOCUS_PREFIX}${tableCellKey(rowRef, columnId)}`
}

/** Parse a `cell:<row>|<column>` deep-link focus key. */
export function parseTableCellFocusKey(key: string): TableCellPosition | null {
  if (!key.startsWith(TABLE_CELL_FOCUS_PREFIX)) return null
  const raw = key.slice(TABLE_CELL_FOCUS_PREFIX.length)
  const separator = raw.indexOf('|')
  if (separator < 0) return null
  const rowRef = tryTableRowKey(raw.slice(0, separator))
  const columnId = tryColumnId(raw.slice(separator + 1))
  if (!rowRef || !columnId) return null
  return { rowRef, columnId }
}

/**
 * Find the cell next to the given one. Returns null when the direction leaves
 * the table; vertical callers use that to move focus to the neighbouring page
 * section, while horizontal callers simply stay put at the edge.
 */
export function adjacentTableCell(
  config: TableSectionConfig,
  rowRef: TableRowKey,
  columnId: ColumnId,
  direction: TableCellDirection,
): TableCellPosition | null {
  const rowIndex = config.rows.findIndex((row) => row.$ref === rowRef)
  const columnIndex = config.columns.findIndex(
    (column) => column.id === columnId,
  )
  if (rowIndex < 0 || columnIndex < 0) return null

  if (direction === 'left' || direction === 'right') {
    const column =
      config.columns[columnIndex + (direction === 'right' ? 1 : -1)]
    return column ? { rowRef, columnId: column.id } : null
  }

  const row = config.rows[rowIndex + (direction === 'down' ? 1 : -1)]
  return row ? { rowRef: row.$ref, columnId } : null
}

/**
 * Plain text a remote selection can be mapped onto. Complex values (linked
 * pages, users, dates, lists) are displayed differently from their editor
 * value, so callers show a selection chip instead of a broken highlight.
 */
export interface SelectionTextLookups {
  documents?: ReadonlyArray<{ id: string; title: string }>
  users?: ReadonlyArray<{ id: string; username: string }>
}

export function tableCellSelectionText(
  value: unknown,
  lookups: SelectionTextLookups = {},
): string | null {
  let type = 'string'
  let inner = value
  if (
    value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    'type' in value
  ) {
    const record = value as { type?: unknown; value?: unknown }
    if (typeof record.type !== 'string') return null
    type = record.type
    inner = record.value
  }
  if (type === 'string' || type === 'url') {
    if (typeof inner === 'string') return inner
    return inner === undefined || inner === null ? '' : String(inner)
  }
  if (type === 'integer' || type === 'float') {
    if (typeof inner === 'number') return String(inner)
    return inner === undefined || inner === null ? '' : String(inner)
  }
  if (type === 'reference') {
    const id = (inner as { $ref?: unknown } | null)?.$ref
    if (typeof id !== 'string' || id === '') return ''
    return (
      lookups.documents?.find((document) => document.id === id)?.title ?? null
    )
  }
  if (type === 'user') {
    const id = (inner as { $user?: unknown } | null)?.$user
    if (typeof id !== 'string' || id === '') return ''
    const username = lookups.users?.find((user) => user.id === id)?.username
    return `@${username ?? id}`
  }
  if (type === 'date') {
    if (typeof inner !== 'string' || inner === '') return ''
    const date = new Date(`${inner}T00:00:00`)
    return Number.isNaN(date.getTime()) ? inner : date.toLocaleDateString()
  }
  if (type === 'coordinates') {
    const point = inner as { lat?: unknown; lng?: unknown } | null
    return typeof point?.lat === 'number' && typeof point?.lng === 'number'
      ? `${point.lat}, ${point.lng}`
      : null
  }
  return null
}

/**
 * Text to put on the clipboard when the whole cell is copied. It mirrors the
 * rendered value for simple properties, and falls back to the editor form for
 * structured values such as lists and dictionaries.
 */
export function tableCellClipboardText(
  value: unknown,
  lookups: SelectionTextLookups = {},
): string {
  const text = tableCellSelectionText(value, lookups)
  return text ?? propertyInputValue(value)
}

/** Rich HTML flavour for the same cell value, keeping references and users. */
export function tableCellClipboardHtml(
  value: unknown,
  lookups: SelectionTextLookups = {},
): string {
  return propertyValueHtml(value, lookups)
}

export function tableCellSourceId(
  config: TableSectionConfig,
  rowRef: TableRowKey,
  column: TableColumnConfig,
): DocumentId | null {
  return tableCellConfig(config, rowRef, column)?.$ref ?? null
}

/**
 * Resolve the value an inline table-cell edit should store. Typed property
 * objects are written whole, plain scalar properties keep the editor's scalar,
 * and title columns always store a plain string.
 */
export function tableCellNextValue(
  path: string,
  existing: unknown,
  value: unknown,
  scalar: unknown,
): unknown {
  const existingIsTyped =
    !!existing &&
    typeof existing === 'object' &&
    !Array.isArray(existing) &&
    'type' in existing
  if (path === 'title') {
    return typeof scalar === 'string' ? scalar : String(scalar ?? '')
  }
  if (existing !== undefined && !existingIsTyped) return scalar
  return value
}

/** Whether committing this inline edit would rewrite the existing cell value. */
export function tableCellValueUnchanged(
  path: string,
  existing: unknown,
  value: unknown,
  scalar: unknown,
): boolean {
  return sameValue(existing, tableCellNextValue(path, existing, value, scalar))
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
