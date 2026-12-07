import { richTextToPlainText } from '@/lib/editor/richText'
import { sameValue } from '@/lib/utils/equality'
import {
  tryColumnId,
  tryDocumentId,
  tryTableRowKey,
  tryUserId,
  type ColumnId,
  type DocumentId,
  type TableRowKey,
} from '@/lib/models/ids'
import { linkHref, parseLinkValue } from '@/lib/models/link'
import {
  defaultTablePropertyValue,
  INTERNAL_PROPERTY_KEYS,
  parsePropertyValue,
  partSource,
  propertyEntry,
  propertyInputValue,
  propertyValueHtml,
  tableColumnType,
} from '@/lib/models/properties'
import type {
  TableCellConfig,
  TableColumnConfig,
  TableSectionConfig,
} from '@/lib/models/types'

/**
 * Stable identity of a table cell: the row key (a document UUID or a
 * `local-row:<UUID>`) plus the column UUID. It deliberately never uses row or
 * column indexes, so reordering the table leaves selections, focus markers,
 * and pending edits attached to the same logical cell.
 */
export function tableCellKey(rowRef: TableRowKey, columnId: ColumnId): string {
  return `${rowRef}|${columnId}`
}

export function tableCellConfig(
  config: TableSectionConfig,
  rowRef: TableRowKey,
  column: TableColumnConfig,
): TableCellConfig | null {
  return config.cells[tableCellKey(rowRef, column.id)] ?? null
}

/**
 * The title stored on a row page, as plain text. It is empty while the row is
 * untitled: the "Untitled" label is how that is displayed, never a value, so
 * an editor that starts from this text does not prepend the label to what the
 * writer types.
 */
export function tableRowStoredTitle(
  properties: Record<string, unknown> | undefined,
): string {
  const title = propertyEntry(properties?.title).value
  return typeof title === 'string' ? richTextToPlainText(title) : ''
}

export type TableCellDirection = 'up' | 'down' | 'left' | 'right'

export function tableCellEmptyValue(value: unknown): unknown {
  const type = propertyEntry(value).type
  if (type === 'integer' || type === 'float') return { type, value: null }
  return defaultTablePropertyValue(type)
}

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
  const rowIndex = config.rows.findIndex((row) => row.$ref === rowRef)
  const columnIndex = config.columns.findIndex(
    (column) => column.id === columnId,
  )
  if (rowIndex < 0 || columnIndex < 0) return null
  const column = config.columns[columnIndex + step]
  if (column) return { rowRef, columnId: column.id }
  const row = config.rows[rowIndex + step]
  const edge = config.columns[step > 0 ? 0 : config.columns.length - 1]
  return row && edge ? { rowRef: row.$ref, columnId: edge.id } : null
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
 * lets the caller write the exact typed value to that cell's target property
 * instead of re-parsing the visible text.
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

export function tableCellSourceId(
  config: TableSectionConfig,
  rowRef: TableRowKey,
  column: TableColumnConfig,
): DocumentId | null {
  return tableCellConfig(config, rowRef, column)?.$ref ?? null
}

/**
 * Ids of documents that were made for a table, as opposed to pages of their
 * own that a row points at. They are table data, so their cells keep normal
 * value/column-type rendering instead of becoming page references.
 * `documents` covers persisted pages while `tableValues` covers pages whose
 * properties were loaded through a table subscription.
 */
export function tableOwnedPageIds(
  documents: ReadonlyArray<{
    id: DocumentId
    properties: Record<string, unknown>
  }>,
  tableValues: Readonly<Record<string, Record<string, unknown>>> = {},
): Set<string> {
  const ids = new Set<string>()
  for (const document of documents) {
    if (partSource(document.properties) !== null) ids.add(document.id)
  }
  for (const [id, properties] of Object.entries(tableValues)) {
    if (partSource(properties) === null) continue
    const documentId = tryDocumentId(id)
    if (documentId) ids.add(documentId)
  }
  return ids
}

export interface TableCellReferenceDisplay {
  $ref: DocumentId
  path: string
}

/**
 * Whether a column holds references. Only its cells link to a page, and only
 * they can be linked by hand to another page or property (FR-TABLE-065).
 */
export function tableColumnIsReference(
  column: Pick<TableColumnConfig, 'type'>,
): boolean {
  return tableColumnType(column.type) === 'reference'
}

/**
 * Whether a column's cells are linked by hand to a page and a property: a
 * reference column's (FR-TABLE-065), and an unlinked column's, which must be
 * linked before a cell takes a value (FR-TABLE-075, DR-0043).
 */
export function tableColumnLinksByHand(
  column: Pick<TableColumnConfig, 'type' | 'unlinked'>,
): boolean {
  return tableColumnIsReference(column) || column.unlinked === true
}

/**
 * Whether a cell has to be linked by hand before it can take a value, and is
 * not yet (FR-TABLE-082).
 */
export function tableCellNeedsLink(
  config: TableSectionConfig,
  rowRef: TableRowKey,
  column: TableColumnConfig,
): boolean {
  return (
    tableColumnLinksByHand(column) &&
    tableCellConfig(config, rowRef, column) === null
  )
}

/**
 * A cell of a reference column read from a page that exists on its own
 * renders its field as a reference to that page (FR-TABLE-064). A cell read
 * from a page created only for a table row, and every cell of any other
 * column type, shows its value as its type does (FR-TABLE-063).
 */
export function tableCellReferenceDisplay(
  config: TableSectionConfig,
  rowRef: TableRowKey,
  column: TableColumnConfig,
  rowPageIds: ReadonlySet<string>,
): TableCellReferenceDisplay | null {
  if (!tableColumnIsReference(column)) return null
  const cell = tableCellConfig(config, rowRef, column)
  if (!cell || rowPageIds.has(cell.$ref)) return null
  return { $ref: cell.$ref, path: cell.path === '' ? 'title' : cell.path }
}

/**
 * The value a cell shows. A title cell is read as a reference to its page,
 * which a reference column shows as a link; any other column shows the page
 * title as text (FR-TABLE-068). Other cells show their value unchanged.
 */
export function tableCellDisplayValue(
  cell: TableCellConfig | null,
  column: TableColumnConfig,
  value: unknown,
  title: string,
): unknown {
  if (!cell || tableColumnIsReference(column)) return value
  if (cell.path !== '' && cell.path !== 'title') return value
  return { type: 'string', value: title }
}

/**
 * Property path a table column writes to. A column named like the page title
 * maps to the title property, reserved structural keys cannot become row-page
 * properties, and blank names stay unbound.
 */
function tableColumnPropertyPath(column: TableColumnConfig): string | null {
  const path = column.name.trim()
  if (path === '') return null
  if (path.toLowerCase() === 'title' || path.toLowerCase() === 'name') {
    return 'title'
  }
  if (INTERNAL_PROPERTY_KEYS.has(path)) return null
  return path
}

/**
 * The column that already stores its values where a column called `name`
 * would. Two such columns would show and overwrite one value, which also
 * covers "Name" and "Title": both are the row title.
 */
export function tableColumnNameConflict(
  columns: readonly TableColumnConfig[],
  name: string,
  exceptId: ColumnId | null = null,
): TableColumnConfig | null {
  const path = tableColumnPropertyPath({ id: '' as ColumnId, name, type: '' })
  if (path === null) return null
  return (
    columns.find(
      (column) =>
        column.id !== exceptId && tableColumnPropertyPath(column) === path,
    ) ?? null
  )
}

/**
 * The column whose cells already read the property a column called `name`
 * would use. A renamed column keeps the property it was created with, so its
 * current name alone does not show the clash.
 */
export function tableColumnPathHolder(
  config: TableSectionConfig,
  name: string,
  exceptId: ColumnId | null = null,
): TableColumnConfig | null {
  const path = tableColumnPropertyPath({ id: '' as ColumnId, name, type: '' })
  if (path === null) return null
  return (
    config.columns.find(
      (column) =>
        column.id !== exceptId &&
        config.rows.some((row) => {
          const cell = config.cells[tableCellKey(row.$ref, column.id)]
          return cell?.$ref === row.$ref && cell.path === path
        }),
    ) ?? null
  )
}

/**
 * The row-page property a column's cells read, for linking another of its
 * cells to its own row page (FR-TABLE-067). A renamed column keeps the
 * property it was created with, so the path the column's other rows already
 * use wins over the one its current name would give.
 */
export function tableColumnBindingPath(
  config: TableSectionConfig,
  column: TableColumnConfig,
): string | null {
  for (const row of config.rows) {
    const cell = config.cells[tableCellKey(row.$ref, column.id)]
    if (cell && cell.$ref === row.$ref && cell.path !== '') return cell.path
  }
  return tableColumnPropertyPath(column)
}

/**
 * Whether a cell is the column's own link to the row page, as created with the
 * row or the column. A cell linked by hand can point at any property of any
 * page; its stored type is that property's business, not the column's.
 */
export function tableCellIsColumnBinding(
  cell: TableCellConfig,
  rowRef: TableRowKey,
  column: TableColumnConfig,
): boolean {
  return (
    cell.$ref === rowRef &&
    cell.path !== 'title' &&
    cell.path === tableColumnPropertyPath(column)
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
 * column type is changed. A value that reads cleanly (the text `42` in an
 * integer column) becomes that type when the cell is next saved. One that does
 * not is reported as a mismatch and keeps its text, so the writer sees what
 * to replace; nothing is rewritten until they do.
 */
export function tableCellValueForColumn(
  value: unknown,
  columnType: string,
): TableCellColumnValue {
  const type = tableColumnType(columnType)
  if (value === undefined) {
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

/** What a writer does with a column's values when its type changes. */
export type TableColumnTypeChange = 'convert' | 'empty' | 'unlink'

// A list or a dictionary has no single value to carry over, and a page or a
// person is picked by id, which means nothing as another type.
const NEVER_CONVERTED = new Set(['list', 'dict', 'reference', 'user'])

/**
 * Whether values of type `from` can ever be read as type `to`
 * (FR-TABLE-072). A given value may still fail, for example the text `abc`
 * as an integer.
 */
export function tableColumnTypeConvertible(from: string, to: string): boolean {
  const source = tableColumnType(from)
  const target = tableColumnType(to)
  if (source === target) return true
  return !NEVER_CONVERTED.has(source) && !NEVER_CONVERTED.has(target)
}

/**
 * A stored value rewritten as `type` (FR-TABLE-071): read the way an edited
 * cell reads it (FR-TABLE-029), and the type's empty value where it cannot be.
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

/** A row document a type change writes, and the property it writes there. */
export interface TableColumnRewrite {
  id: DocumentId
  path: string
}

function isColumnProperty(path: string | null): path is string {
  return path !== null && path !== '' && path !== 'title'
}

/**
 * The row documents a type change rewrites (FR-TABLE-079): only documents
 * made for this table (`ownsRow`), never a row's title. `convert` rewrites
 * the property a row's cell already reads on its own document; `empty` also
 * gives a row without one the column's property (FR-TABLE-073).
 */
function tableColumnRewrites(
  config: TableSectionConfig,
  column: TableColumnConfig,
  change: 'convert' | 'empty',
  ownsRow: (id: DocumentId) => boolean,
): TableColumnRewrite[] {
  const fallback = tableColumnBindingPath(config, column)
  const rewrites: TableColumnRewrite[] = []
  for (const row of config.rows) {
    const id = tryDocumentId(row.$ref)
    if (!id || !ownsRow(id)) continue
    const cell = config.cells[tableCellKey(id, column.id)]
    const own = cell?.$ref === id ? cell.path : null
    // A cell linked by hand to another page keeps reading it.
    if (change === 'convert' && !isColumnProperty(own)) continue
    if (cell && cell.$ref !== id) continue
    const path = isColumnProperty(own) ? own : fallback
    if (isColumnProperty(path)) rewrites.push({ id, path })
  }
  return rewrites
}

export interface TableColumnTypeChangeChoice {
  value: TableColumnTypeChange
  /** Why the choice has nothing to act on; empty when it is available. */
  unavailable: string
}

/**
 * What a writer is asked when a column is saved as `next`, the same column
 * with its new name and type (FR-TABLE-070, FR-TABLE-072, FR-TABLE-080).
 * Nothing is asked for a new column, when the type stays, or when no choice
 * has anything to act on.
 */
export function tableColumnTypeChangeChoices(
  config: TableSectionConfig,
  next: TableColumnConfig,
  ownsRow: (id: DocumentId) => boolean,
): TableColumnTypeChangeChoice[] {
  const current = config.columns.find((column) => column.id === next.id)
  if (!current) return []
  const from = tableColumnType(current.type)
  const to = tableColumnType(next.type)
  if (from === to) return []
  const linked = config.rows.some(
    (row) => config.cells[tableCellKey(row.$ref, next.id)] !== undefined,
  )
  const choices: TableColumnTypeChangeChoice[] = [
    {
      value: 'convert',
      unavailable: !tableColumnTypeConvertible(from, to)
        ? `${from} values cannot become ${to} values.`
        : tableColumnRewrites(config, next, 'convert', ownsRow).length === 0
          ? 'No row of this table holds a value for this column.'
          : '',
    },
    {
      value: 'empty',
      unavailable:
        tableColumnRewrites(config, next, 'empty', ownsRow).length === 0
          ? 'No row of this table can hold a value for this column.'
          : '',
    },
    {
      value: 'unlink',
      unavailable: linked ? '' : 'No cell of this column is linked.',
    },
  ]
  return choices.some((choice) => choice.unavailable === '') ? choices : []
}

/**
 * The choice that applies: the writer's pick while it is available, else the
 * first available one in offered order (FR-TABLE-070).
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

export interface TableColumnTypeChangePlan {
  /** The table to save, with the changed column and its cell links. */
  config: TableSectionConfig
  /** The row documents whose value is rewritten after the table is saved. */
  rewrites: TableColumnRewrite[]
  /**
   * Rows `Start empty` links only once their rewrite has found the document
   * made for the table (FR-TABLE-073, FR-TABLE-079).
   */
  linkAfterRewrite: TableColumnRewrite[]
}

/**
 * Plan saving `next` over the column of the same id with `change`
 * (DR-0043). `convert` keeps the links and rewrites the values the row
 * documents hold (FR-TABLE-071); `empty` links every row document to the
 * column's property and makes the column an ordinary one again
 * (FR-TABLE-073, FR-TABLE-078); `unlink` drops every link of the column and
 * marks it unlinked (FR-TABLE-074). `ownsRow` may include rows not read yet;
 * `confirmed` names those already known to be the table's, whose cells
 * `empty` links at once.
 */
export function tableColumnTypeChangePlan(
  config: TableSectionConfig,
  next: TableColumnConfig,
  change: TableColumnTypeChange,
  ownsRow: (id: DocumentId) => boolean,
  confirmed: (id: DocumentId) => boolean = () => true,
): TableColumnTypeChangePlan {
  const ordinary: TableColumnConfig = { ...next }
  delete ordinary.unlinked
  const column: TableColumnConfig =
    change === 'unlink'
      ? { ...ordinary, unlinked: true }
      : change === 'empty'
        ? ordinary
        : next
  const columns = config.columns.map((entry) =>
    entry.id === column.id ? column : entry,
  )
  if (change === 'unlink') {
    const suffix = `|${column.id}`
    const cells = Object.fromEntries(
      Object.entries(config.cells).filter(([key]) => !key.endsWith(suffix)),
    )
    return {
      config: { ...config, columns, cells },
      rewrites: [],
      linkAfterRewrite: [],
    }
  }
  const rewrites = tableColumnRewrites(config, next, change, ownsRow)
  if (change === 'convert') {
    return { config: { ...config, columns }, rewrites, linkAfterRewrite: [] }
  }
  const cells = { ...config.cells }
  const linkAfterRewrite: TableColumnRewrite[] = []
  for (const rewrite of rewrites) {
    if (!confirmed(rewrite.id)) {
      linkAfterRewrite.push(rewrite)
      continue
    }
    cells[tableCellKey(rewrite.id, column.id)] = {
      $ref: rewrite.id,
      path: rewrite.path,
    }
  }
  return { config: { ...config, columns, cells }, rewrites, linkAfterRewrite }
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

export interface TableRowBinding {
  properties: Record<string, unknown>
  cells: Record<string, TableCellConfig>
}

/**
 * Bind a freshly created row page to every column: create a property matching
 * the column name with the column type, and link the cell to it. Columns
 * sharing a name share the property, and title-like columns reuse the page
 * title instead of creating another property. An unlinked column's cell is
 * left for the writer to link by hand (FR-TABLE-077).
 */
export function tableRowBinding(
  rowRef: DocumentId,
  columns: TableColumnConfig[],
): TableRowBinding {
  const properties: Record<string, unknown> = {}
  const cells: Record<string, TableCellConfig> = {}
  for (const column of columns) {
    if (column.unlinked) continue
    const path = tableColumnPropertyPath(column)
    if (!path) continue
    if (path !== 'title' && !(path in properties)) {
      properties[path] = emptyTableCellValue(column.type)
    }
    cells[tableCellKey(rowRef, column.id)] = { $ref: rowRef, path }
  }
  return { properties, cells }
}

/**
 * Merge a cell save into the row's cached properties. A section event for the
 * same write can carry a stale projection, so keep every property the table
 * already knew about instead of replacing the row with that partial snapshot.
 */
export function tableDocValuesAfterSave(
  current: Record<string, unknown> | undefined,
  saved: Record<string, unknown> | null,
  path: string,
  value: unknown,
): Record<string, unknown> {
  return {
    ...(current ?? {}),
    ...(saved ?? {}),
    [path]: value,
  }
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
