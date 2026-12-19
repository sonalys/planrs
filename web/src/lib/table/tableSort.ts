import { type DocumentId, tryDocumentId, tryUserId } from '@/lib/models/ids'
import { linkText, parseLinkValue } from '@/lib/models/page/link'
import {
  type PropertyType,
  propertyEntry,
  propertyInputValue,
  tableColumnType,
} from '@/lib/models/page/properties'
import { referenceValueKey } from '@/lib/models/page/references'
import type {
  TableColumnConfig,
  TableRowConfig,
  TableSectionConfig,
} from '@/lib/models/types'
import { cacheJson, readJson, removeJson } from '@/lib/storage/jsonCache'
import { tableCellDisplayEmpty } from './tableCells'

export type TableSortDirection = 'asc' | 'desc'

export interface TableSortState {
  columnId: string
  direction: TableSortDirection
}

export interface TableSortLookups {
  documents?: ReadonlyArray<{ id: string; title: string }>
  users?: ReadonlyArray<{ id: string; username: string }>
  referenceValues?: Record<string, string>
  referenceAccess?: (
    id: DocumentId,
  ) =>
    | 'readable'
    | 'unreadable'
    | 'unknown'
    | 'offline'
    | 'trashed'
    | 'missing'
}

const TABLE_SORT_PREFIX = 'tableSort:'

const textCollator = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: 'base',
})

type SortKey =
  | { kind: 'empty' }
  | { kind: 'number'; value: number }
  | { kind: 'pair'; first: number; second: number }
  | { kind: 'text'; value: string }

interface LookupMaps {
  documents: Map<string, string> | null
  users: Map<string, string> | null
  referenceValues: Record<string, string> | undefined
  referenceAccess: TableSortLookups['referenceAccess']
}

function buildLookupMaps(lookups?: TableSortLookups): LookupMaps {
  let documents: Map<string, string> | null = null
  if (lookups?.documents) {
    documents = new Map()
    for (const doc of lookups.documents) documents.set(doc.id, doc.title)
  }
  let users: Map<string, string> | null = null
  if (lookups?.users) {
    users = new Map()
    for (const user of lookups.users) users.set(user.id, user.username)
  }
  return {
    documents,
    users,
    referenceValues: lookups?.referenceValues,
    referenceAccess: lookups?.referenceAccess,
  }
}

export function readTableSort(
  tableId: string | undefined,
): TableSortState | null {
  if (!tableId) return null
  const stored = readJson<unknown>(`${TABLE_SORT_PREFIX}${tableId}`, null)
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) {
    return null
  }
  const record = stored as { columnId?: unknown; direction?: unknown }
  if (typeof record.columnId !== 'string' || record.columnId === '') {
    return null
  }
  if (record.direction !== 'asc' && record.direction !== 'desc') {
    return null
  }
  return {
    columnId: record.columnId,
    direction: record.direction,
  }
}

export function saveTableSort(
  tableId: string | undefined,
  sort: TableSortState | null,
): void {
  if (!tableId) return
  const key = `${TABLE_SORT_PREFIX}${tableId}`
  if (!sort) removeJson(key)
  else cacheJson(key, sort)
}

export function nextTableSort(
  current: TableSortState | null,
  columnId: string,
): TableSortState | null {
  if (!current || current.columnId !== columnId) {
    return { columnId, direction: 'asc' }
  }
  if (current.direction === 'asc') {
    return { columnId, direction: 'desc' }
  }
  return null
}

export function resolveTableSort(
  sort: TableSortState | null,
  columns: readonly TableColumnConfig[],
): TableSortState | null {
  if (!sort) return null
  return columns.some((column) => column.id === sort.columnId) ? sort : null
}

function parseFiniteNumber(input: unknown): number | null {
  if (typeof input === 'number') return Number.isFinite(input) ? input : null
  if (typeof input === 'string') {
    const trimmed = input.trim()
    if (trimmed === '') return null
    const parsed = Number(trimmed)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

function parseDateMs(input: unknown): number | null {
  if (typeof input !== 'string') return null
  const trimmed = input.trim()
  if (trimmed === '') return null
  const ms = Date.parse(trimmed)
  return Number.isFinite(ms) ? ms : null
}

function referenceDisplayText(input: unknown, maps: LookupMaps): string | null {
  if (!input || typeof input !== 'object') return null
  const record = input as {
    $ref?: unknown
    section?: unknown
    property?: unknown
  }
  const id = tryDocumentId(record.$ref)
  if (!id) return null
  if (maps.referenceAccess && maps.referenceAccess(id) !== 'readable') {
    return null
  }
  const section =
    typeof record.section === 'string' && record.section !== ''
      ? record.section
      : null
  const property =
    typeof record.property === 'string' && record.property !== ''
      ? record.property
      : null
  if ((section || property) && maps.referenceValues) {
    const resolved =
      maps.referenceValues[referenceValueKey(id, section, property)]
    if (typeof resolved === 'string' && resolved.trim() !== '') {
      return resolved.trim()
    }
  }
  const title = maps.documents?.get(id)
  if (typeof title === 'string' && title.trim() !== '') return title.trim()
  if (!maps.referenceAccess && maps.documents && !maps.documents.has(id)) {
    return null
  }
  return 'Untitled'
}

function userDisplayText(input: unknown, maps: LookupMaps): string | null {
  if (!input || typeof input !== 'object') return null
  const id = tryUserId((input as { $user?: unknown }).$user)
  if (!id) return null
  return maps.users?.get(id) ?? id
}

function listItemText(
  itemType: PropertyType,
  item: unknown,
  maps: LookupMaps,
): string {
  if (item === undefined || item === null) return ''
  if (itemType === 'reference') {
    return referenceDisplayText(item, maps) ?? ''
  }
  if (itemType === 'user') {
    return userDisplayText(item, maps) ?? ''
  }
  if (itemType === 'url') {
    const link = parseLinkValue(item)
    return link ? linkText(link) : ''
  }
  if (itemType === 'coordinates') {
    const point = item as { lat?: unknown; lng?: unknown } | null
    return typeof point?.lat === 'number' && typeof point?.lng === 'number'
      ? `${point.lat}, ${point.lng}`
      : ''
  }
  if (itemType === 'boolean') return item === true ? 'true' : 'false'
  return typeof item === 'string' ? item.trim() : String(item)
}

function extractSortKey(
  rawValue: unknown,
  columnType: PropertyType,
  maps: LookupMaps,
): SortKey {
  if (tableCellDisplayEmpty(rawValue)) return { kind: 'empty' }
  const entry = propertyEntry(rawValue)
  const effectiveType =
    rawValue &&
    typeof rawValue === 'object' &&
    !Array.isArray(rawValue) &&
    'type' in rawValue
      ? entry.type
      : columnType
  const inner = entry.value

  if (effectiveType === 'integer' || effectiveType === 'float') {
    const num = parseFiniteNumber(inner)
    if (num !== null) return { kind: 'number', value: num }
    const text = typeof inner === 'string' ? inner.trim() : ''
    return text === '' ? { kind: 'empty' } : { kind: 'text', value: text }
  }

  if (effectiveType === 'date') {
    const ms = parseDateMs(inner)
    if (ms !== null) return { kind: 'number', value: ms }
    const text = typeof inner === 'string' ? inner.trim() : ''
    return text === '' ? { kind: 'empty' } : { kind: 'text', value: text }
  }

  if (effectiveType === 'boolean') {
    if (typeof inner === 'boolean') {
      return { kind: 'number', value: inner ? 1 : 0 }
    }
    return { kind: 'empty' }
  }

  if (effectiveType === 'coordinates') {
    const point = inner as { lat?: unknown; lng?: unknown } | null
    if (
      typeof point?.lat === 'number' &&
      Number.isFinite(point.lat) &&
      typeof point?.lng === 'number' &&
      Number.isFinite(point.lng)
    ) {
      return { kind: 'pair', first: point.lat, second: point.lng }
    }
    return { kind: 'empty' }
  }

  if (effectiveType === 'url') {
    const link = parseLinkValue(inner)
    if (!link) return { kind: 'empty' }
    const text = linkText(link).trim()
    return text === '' ? { kind: 'empty' } : { kind: 'text', value: text }
  }

  if (effectiveType === 'reference') {
    const text = referenceDisplayText(inner, maps)
    return text === null || text === ''
      ? { kind: 'empty' }
      : { kind: 'text', value: text }
  }

  if (effectiveType === 'user') {
    const text = userDisplayText(inner, maps)
    return text === null || text === ''
      ? { kind: 'empty' }
      : { kind: 'text', value: text }
  }

  if (effectiveType === 'list') {
    if (!Array.isArray(inner) || inner.length === 0) return { kind: 'empty' }
    const joined = inner
      .map((item) => listItemText(entry.itemType, item, maps))
      .filter((part) => part !== '')
      .join(', ')
    return joined === '' ? { kind: 'empty' } : { kind: 'text', value: joined }
  }

  if (effectiveType === 'dict') {
    const text = propertyInputValue(rawValue).trim()
    return text === '' ? { kind: 'empty' } : { kind: 'text', value: text }
  }

  const text =
    typeof inner === 'string'
      ? inner.trim()
      : propertyInputValue(rawValue).trim()
  return text === '' ? { kind: 'empty' } : { kind: 'text', value: text }
}

function kindOrder(key: SortKey): number {
  switch (key.kind) {
    case 'number':
      return 0
    case 'pair':
      return 1
    case 'text':
      return 2
    case 'empty':
      return 3
  }
}

function compareSortKeys(
  left: SortKey,
  right: SortKey,
  factor: 1 | -1,
): number {
  if (left.kind === 'empty' && right.kind === 'empty') return 0
  if (left.kind === 'empty') return 1
  if (right.kind === 'empty') return -1
  if (left.kind !== right.kind) {
    return factor * (kindOrder(left) - kindOrder(right))
  }
  if (left.kind === 'number' && right.kind === 'number') {
    return factor * (left.value - right.value)
  }
  if (left.kind === 'pair' && right.kind === 'pair') {
    const firstDiff = left.first - right.first
    return factor * (firstDiff !== 0 ? firstDiff : left.second - right.second)
  }
  if (left.kind === 'text' && right.kind === 'text') {
    return factor * textCollator.compare(left.value, right.value)
  }
  return 0
}

export function sortTableRows(
  rows: readonly TableRowConfig[],
  columns: readonly TableColumnConfig[],
  sort: TableSortState | null,
  lookups?: TableSortLookups,
): TableRowConfig[] {
  const active = resolveTableSort(sort, columns)
  if (!active || rows.length < 2) return rows as TableRowConfig[]
  const column = columns.find((entry) => entry.id === active.columnId)
  if (!column) return rows as TableRowConfig[]
  const columnType = tableColumnType(column.type)
  const maps = buildLookupMaps(lookups)
  const factor: 1 | -1 = active.direction === 'asc' ? 1 : -1

  const keyed = rows.map((row, index) => ({
    row,
    index,
    key: extractSortKey(row.cells[column.id], columnType, maps),
  }))

  keyed.sort((a, b) => {
    const diff = compareSortKeys(a.key, b.key, factor)
    return diff !== 0 ? diff : a.index - b.index
  })

  return keyed.map((entry) => entry.row)
}

export function applyTableSort(
  config: TableSectionConfig,
  sort: TableSortState | null,
  lookups?: TableSortLookups,
): TableSectionConfig {
  const active = resolveTableSort(sort, config.columns)
  if (!active || config.rows.length < 2) return config
  return {
    columns: config.columns,
    rows: sortTableRows(config.rows, config.columns, active, lookups),
  }
}

export function formatSortAnnouncement(
  columnName: string,
  nextSort: TableSortState | null,
  rowCount: number,
): string {
  const label = columnName.trim() || 'Column'
  if (!nextSort) return `Cleared sort on ${label}`
  const direction = nextSort.direction === 'asc' ? 'ascending' : 'descending'
  const rowsLabel = rowCount === 1 ? '1 row' : `${rowCount} rows`
  return `Sorted by ${label}, ${direction}, ${rowsLabel}`
}
