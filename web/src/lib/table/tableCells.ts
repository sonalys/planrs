import {
  type ColumnId,
  type DocumentId,
  type TableRowKey,
  tryColumnId,
  tryDocumentId,
  tryTableRowKey,
  tryUserId,
} from '@/lib/models/ids'
import { linkHref, parseLinkValue } from '@/lib/models/page/link'
import {
  defaultTablePropertyValue,
  parsePropertyValue,
  propertyEntry,
  propertyInputValue,
  propertyValueHtml,
  tableColumnType,
} from '@/lib/models/page/properties'
import type {
  TableColumnConfig,
  TableSectionConfig,
} from '@/lib/models/types'

/**
 * Stable identity of a table cell: the row block UUID plus the column block
 * UUID. It deliberately never uses row or column indexes, so reordering the
 * table leaves selections, focus markers, and pending edits attached to the
 * same logical cell.
 */
export function tableCellKey(rowRef: TableRowKey, columnId: ColumnId): string {
  return `${rowRef}|${columnId}`
}

/**
 * Read the stored typed value of cell `(rowRef, columnId)` from `config`, or
 * `undefined` when the row or cell is absent (`FR-TABLE-100`, `FR-TABLE-104`).
 */
export function tableCellValue(
  config: TableSectionConfig,
  rowRef: TableRowKey,
  columnId: ColumnId,
): unknown {
  return config.rows.find((row) => row.id === rowRef)?.cells[columnId]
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
  const rowIndex = config.rows.findIndex((row) => row.id === rowRef)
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
  return row ? { rowRef: row.id, columnId } : null
}

/**
 * The cell Tab (or Shift+Tab) moves to: the next cell in reading order,
 * continuing on the following row. Null past the first or last cell, where
 * Tab leaves the table like any other control.
 */
export function tabAdjacentTableCell(
  config: TableSectionConfig,
  rowRef: TableRowKey,
  columnId: ColumnId,
  step: -1 | 1,
): TableCellPosition | null {
  const rowIndex = config.rows.findIndex((row) => row.id === rowRef)
  const columnIndex = config.columns.findIndex(
    (column) => column.id === columnId,
  )
  if (rowIndex < 0 || columnIndex < 0) return null
  const column = config.columns[columnIndex + step]
  if (column) return { rowRef, columnId: column.id }
  const row = config.rows[rowIndex + step]
  const edge = config.columns[step > 0 ? 0 : config.columns.length - 1]
  return row && edge ? { rowRef: row.id, columnId: edge.id } : null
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
  if (type === 'string') {
    if (typeof inner === 'string') return inner
    return inner === undefined || inner === null ? '' : String(inner)
  }
  if (type === 'url') {
    // FR-PROP-064: anything but a link reads as empty. A link shown by its
    // title or as a card does not show its `href`, which is what is edited.
    const link = parseLinkValue(inner)
    if (!link) return ''
    return link.preview ? null : link.href
  }
  if (type === 'integer' || type === 'float') {
    if (typeof inner === 'number') return String(inner)
    return inner === undefined || inner === null ? '' : String(inner)
  }
  if (type === 'boolean') return inner === true ? 'true' : 'false'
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
    return typeof inner === 'string' ? inner : ''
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

/**
 * Lossless flavour for copying a whole cell. Pasting this into another cell
 * lets the caller write the exact typed value to that cell's field instead of
 * re-parsing the visible text.
 */
export const TABLE_CELL_CLIPBOARD_MIME = 'application/x-planrs-property+json'

const TABLE_CELL_CLIPBOARD_VERSION = 1

export function serializeTableCellClipboard(value: unknown): string {
  return JSON.stringify({
    version: TABLE_CELL_CLIPBOARD_VERSION,
    value,
  })
}

export function parseTableCellClipboard(raw: string): unknown | undefined {
  if (raw === '') return undefined
  try {
    const payload = JSON.parse(raw) as {
      version?: unknown
      value?: unknown
    } | null
    if (!payload || payload.version !== TABLE_CELL_CLIPBOARD_VERSION) {
      return undefined
    }
    return payload.value
  } catch {
    return undefined
  }
}

function clipboardSourceText(
  value: unknown,
  lookups: SelectionTextLookups,
): string {
  return tableCellSelectionText(value, lookups) ?? propertyInputValue(value)
}

/**
 * Convert a copied value into a typed value for the destination column. Same
 * types pass through unchanged; textual values may convert when the target
 * type can parse them or when a document/user name resolves. Returns undefined
 * for incompatible combinations so a paste never writes the wrong shape.
 */
export function tableCellPastedValue(
  source: unknown,
  targetType: string,
  lookups: SelectionTextLookups = {},
): unknown | undefined {
  const target = tableColumnType(targetType)
  const entry = propertyEntry(source)
  const text = clipboardSourceText(source, lookups)

  if (target === 'string') {
    return { type: 'string', value: text }
  }

  if (target === 'reference') {
    if (entry.type === 'reference') {
      const id = (entry.value as { $ref?: unknown } | null)?.$ref
      const direct = tryDocumentId(id)
      if (direct) return source
    }
    const raw = propertyInputValue(source).trim()
    // A typed user carries a UUID too; never reinterpret it as a document.
    if (entry.type !== 'user') {
      const direct = tryDocumentId(raw)
      if (direct) return { type: 'reference', value: { $ref: direct } }
    }
    const match = lookups.documents?.find(
      (document) =>
        document.id === raw ||
        document.title.toLowerCase() === text.trim().toLowerCase(),
    )
    return match ? { type: 'reference', value: { $ref: match.id } } : undefined
  }

  if (target === 'user') {
    if (entry.type === 'user') {
      const id = (entry.value as { $user?: unknown } | null)?.$user
      const direct = tryUserId(id)
      if (direct) return { type: 'user', value: { $user: direct } }
    }
    const raw = text.replace(/^@/, '').trim().toLowerCase()
    // A typed reference carries a UUID too; never reinterpret it as a user.
    if (entry.type !== 'reference') {
      const direct = tryUserId(raw)
      if (direct) return { type: 'user', value: { $user: direct } }
    }
    const match = lookups.users?.find(
      (user) =>
        user.id.toLowerCase() === raw || user.username.toLowerCase() === raw,
    )
    return match ? { type: 'user', value: { $user: match.id } } : undefined
  }

  // FR-PROP-070: a link copied from planrs keeps its display and preview. The
  // clipboard is untrusted, so only a valid link is kept.
  if (target === 'url' && entry.type === 'url') {
    if (entry.value === null || entry.value === undefined) {
      return { type: 'url', value: null }
    }
    const link = parseLinkValue(entry.value)
    return link ? { type: 'url', value: link } : undefined
  }

  if (entry.type === target) return source

  if (target === 'date') {
    try {
      return {
        type: 'date',
        value: parsePropertyValue('date', propertyInputValue(source)),
      }
    } catch {
      // Locale-formatted dates such as "11/26/2026" or "Nov 26, 2026" are not
      // ISO input. Only try the permissive parser for date-shaped text so a
      // bare number is never reinterpreted as a date.
      if (!/[/-]/.test(text) && !/\p{L}{3,}/u.test(text)) return undefined
      const parsed = new Date(text)
      if (Number.isNaN(parsed.getTime())) return undefined
      const month = String(parsed.getMonth() + 1).padStart(2, '0')
      const day = String(parsed.getDate()).padStart(2, '0')
      return {
        type: 'date',
        value: `${parsed.getFullYear()}-${month}-${day}`,
      }
    }
  }

  try {
    const raw =
      entry.type === 'list' || entry.type === 'dict'
        ? JSON.stringify(entry.value)
        : propertyInputValue(source)
    return { type: target, value: parsePropertyValue(target, raw) }
  } catch {
    return undefined
  }
}

/**
 * FR-TABLE-006, FR-TABLE-108: target document id of a top-level `reference`
 * cell value, or null for any other cell value.
 */
export function tableCellReferenceTarget(value: unknown): DocumentId | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const entry = propertyEntry(value)
  if (entry.type !== 'reference') return null
  const target = (entry.value as { $ref?: unknown } | null)?.$ref
  return tryDocumentId(target)
}

/**
 * FR-TABLE-021 (amended for DR-0060 stage 3): another column of the table that
 * already carries the same display name (case-insensitively). Cell fields are
 * keyed by column UUID, so `Name` and `Title` no longer collide.
 */
export function tableColumnNameConflict(
  columns: readonly TableColumnConfig[],
  name: string,
  exceptId: ColumnId | null = null,
): TableColumnConfig | null {
  const normalized = name.trim().toLowerCase()
  if (normalized === '') return null
  return (
    columns.find(
      (column) =>
        column.id !== exceptId &&
        column.name.trim().toLowerCase() === normalized,
    ) ?? null
  )
}

export interface TableCellColumnValue {
  /** What the cell editor works on: a value of the column's type. */
  value: unknown
  /** The stored value cannot be read as the column's type. */
  mismatch: boolean
}

/**
 * Empty stored value for a table cell of `type`. Numeric columns start unset
 * (`null`) instead of `0` so untouched rows display `—` and converting a
 * numeric column to text never bakes `"0"` into empty cells (FR-TABLE-028,
 * FR-TABLE-071).
 */
export function emptyTableCellValue(type: string): unknown {
  const normalized = tableColumnType(type)
  if (normalized === 'integer' || normalized === 'float') {
    return { type: normalized, value: null }
  }
  return defaultTablePropertyValue(normalized)
}

const LEADING_ICON_SPACE =
  /^(\p{Extended_Pictographic}(?:\uFE0F|\u200D\p{Extended_Pictographic})*)\s+/u

/**
 * Replace the space after a leading emoji/pictographic icon with a
 * non-breaking space so narrow table cells never orphan the icon alone on the
 * first line.
 */
export function glueLeadingIcon(label: string): string {
  return label.replace(LEADING_ICON_SPACE, '$1\u00A0')
}

/**
 * Read a stored cell value as its column's type, which can differ after the
 * column type is changed (`FR-TABLE-029`, `FR-TABLE-030`). A value that reads
 * cleanly (the text `42` in an integer column) becomes that type when the cell
 * is next saved. One that does not is reported as a mismatch and keeps its
 * text, so the writer sees what to replace; nothing is rewritten until they do.
 */
export function tableCellValueForColumn(
  value: unknown,
  columnType: string,
): TableCellColumnValue {
  const type = tableColumnType(columnType)
  if (value === undefined || value === null) {
    return { value: emptyTableCellValue(type), mismatch: false }
  }
  const entry = propertyEntry(value)
  if (entry.type === type) return { value, mismatch: false }
  // Collections have no text form to carry over in either direction.
  if (
    type === 'list' ||
    type === 'dict' ||
    entry.type === 'list' ||
    entry.type === 'dict'
  ) {
    return { value, mismatch: true }
  }
  const text = propertyInputValue(value)
  if (text.trim() === '') {
    return { value: emptyTableCellValue(type), mismatch: false }
  }
  // A page or a person is picked, never typed, so text cannot become one.
  if (type === 'reference' || type === 'user') {
    return { value: emptyTableCellValue(type), mismatch: true }
  }
  try {
    return {
      value: { type, value: parsePropertyValue(type, text) },
      mismatch: false,
    }
  } catch {
    // A link has no text form to keep (FR-PROP-064), so it starts empty.
    return {
      value:
        type === 'boolean' || type === 'url'
          ? emptyTableCellValue(type)
          : { type, value: text },
      mismatch: true,
    }
  }
}

/**
 * What a writer does with a column's values when its type changes
 * (`FR-TABLE-070`, `FR-TABLE-105`). Plain rows offer only `convert` and
 * `empty` (`FR-TABLE-074` withdrawn).
 */
export type TableColumnTypeChange = 'convert' | 'empty'

// A list or a dictionary has no single value to carry over, and a page or a
// person is picked by id, which means nothing as another type.
const NEVER_CONVERTED = new Set(['list', 'dict', 'reference', 'user'])

/**
 * Whether values of type `from` can ever be read as type `to`
 * (`FR-TABLE-072`). A given value may still fail, for example the text `abc`
 * as an integer.
 */
export function tableColumnTypeConvertible(from: string, to: string): boolean {
  const source = tableColumnType(from)
  const target = tableColumnType(to)
  if (source === target) return true
  return !NEVER_CONVERTED.has(source) && !NEVER_CONVERTED.has(target)
}

/**
 * A stored value rewritten as `type` (`FR-TABLE-071`, `FR-TABLE-105`): read
 * the way an edited cell reads it (`FR-TABLE-029`), and the type's empty value
 * where it cannot be.
 */
export function tableColumnConvertedValue(
  value: unknown,
  type: string,
): unknown {
  const target = tableColumnType(type)
  if (!tableColumnTypeConvertible(propertyEntry(value).type, target)) {
    return emptyTableCellValue(target)
  }
  const read = tableCellValueForColumn(value, target)
  return read.mismatch ? emptyTableCellValue(target) : read.value
}

export interface TableColumnTypeChangeChoice {
  value: TableColumnTypeChange
  /** Why the choice has nothing to act on; empty when it is available. */
  unavailable: string
}

/**
 * What a writer is asked when a column is saved as `next`, the same column
 * with its new name and type (`FR-TABLE-070`, `FR-TABLE-072`, `FR-TABLE-080`,
 * `FR-TABLE-105`). Nothing is asked for a new column, when the type stays, or
 * when no row holds a value for the column.
 */
export function tableColumnTypeChangeChoices(
  config: TableSectionConfig,
  next: TableColumnConfig,
): TableColumnTypeChangeChoice[] {
  const current = config.columns.find((column) => column.id === next.id)
  if (!current) return []
  const from = tableColumnType(current.type)
  const to = tableColumnType(next.type)
  if (from === to) return []
  const hasValues = config.rows.some(
    (row) => !tableCellDisplayEmpty(row.cells[next.id]),
  )
  if (!hasValues) return []
  const choices: TableColumnTypeChangeChoice[] = [
    {
      value: 'convert',
      unavailable: tableColumnTypeConvertible(from, to)
        ? ''
        : `${from} values cannot become ${to} values.`,
    },
    {
      value: 'empty',
      unavailable: '',
    },
  ]
  return choices
}

/**
 * The choice that applies: the writer's pick while it is available, else the
 * first available one in offered order (`FR-TABLE-070`).
 */
export function tableColumnTypeChangeChosen(
  choices: readonly TableColumnTypeChangeChoice[],
  picked: TableColumnTypeChange | null,
): TableColumnTypeChange | null {
  const available = choices.filter((choice) => choice.unavailable === '')
  return (
    available.find((choice) => choice.value === picked)?.value ??
    available[0]?.value ??
    null
  )
}

/**
 * Whether a cell has nothing to show. An unset reference, user, or text is
 * rendered as the same placeholder as a cell without a value; `0` and `false`
 * are values.
 */
export function tableCellDisplayEmpty(value: unknown): boolean {
  if (value === undefined || value === null) return true
  const entry = propertyEntry(value)
  // FR-PROP-064: a `url` value that is not a link shows as empty.
  if (entry.type === 'url') return parseLinkValue(entry.value) === null
  const inner = entry.value
  if (inner === undefined || inner === null || inner === '') return true
  // FR-TABLE-028: empty collections render the same `—` placeholder as other
  // empty cells instead of a separate `"Empty"` label.
  if (entry.type === 'list') {
    return Array.isArray(inner) && inner.length === 0
  }
  if (entry.type === 'dict') {
    return (
      typeof inner === 'object' &&
      !Array.isArray(inner) &&
      Object.keys(inner as Record<string, unknown>).length === 0
    )
  }
  return false
}

/**
 * Parse a copied HTML cell value back into a reference or user property, or,
 * for a `url` column (`targetType`), into the first `http` or `https` link it
 * holds. Other columns keep a link's text rather than its address.
 */
export function tableCellValueFromHtml(
  html: string,
  targetType?: string,
): unknown | undefined {
  if (html.trim() === '') return undefined
  const template = document.createElement('template')
  template.innerHTML = html
  const reference = template.content.querySelector('[data-doc-ref]')
  if (reference) {
    const id = tryDocumentId(reference.getAttribute('data-doc-ref'))
    if (id) {
      const section = reference.getAttribute('data-doc-section')
      const property = reference.getAttribute('data-doc-property')
      return {
        type: 'reference',
        value: {
          $ref: id,
          ...(section ? { section } : {}),
          ...(property ? { property } : {}),
        },
      }
    }
  }
  const mention = template.content.querySelector('[data-user-id]')
  if (mention) {
    const id = tryUserId(mention.getAttribute('data-user-id'))
    if (id) return { type: 'user', value: { $user: id } }
  }
  if (targetType !== undefined && tableColumnType(targetType) === 'url') {
    for (const anchor of template.content.querySelectorAll('a[href]')) {
      const href = linkHref(anchor.getAttribute('href'))
      if (href) return { type: 'url', value: { href } }
    }
  }
  return undefined
}

/**
 * Value a copied checklist selection contributes to one table cell. A single
 * label can carry a reference or user for a typed column; several labels have
 * no single typed value, so their text is pasted as one multi-line value.
 */
export function tableCellChecklistSource(
  entries: ReadonlyArray<{ html: string; text: string }>,
  targetType: string,
): unknown | undefined {
  const values = entries.filter(
    (entry) => entry.text.trim() !== '' || entry.html.trim() !== '',
  )
  if (values.length === 0) return undefined
  if (values.length === 1 && targetType !== 'string') {
    const typed = tableCellValueFromHtml(values[0]?.html ?? '', targetType)
    if (typed !== undefined) return typed
  }
  const text = values
    .map((entry) => entry.text)
    .filter((value) => value.trim() !== '')
    .join('\n')
  return text === '' ? undefined : text
}
