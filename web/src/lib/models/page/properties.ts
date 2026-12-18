import {
  linkHref,
  linkLabel,
  linkText,
  parseLinkValue,
  type LinkCardLayout,
  type LinkDisplay,
  type LinkValue,
} from './link'
import { PROPERTY_TYPES, type PropertyType } from '@/lib/models/types'

export type { PropertyType }

const PROPERTY_TYPE_LABELS: Record<PropertyType, string> = {
  string: 'String',
  url: 'URL',
  reference: 'Reference',
  user: 'User',
  integer: 'Integer',
  float: 'Float',
  boolean: 'Boolean',
  date: 'Date',
  list: 'List',
  dict: 'Dictionary',
  coordinates: 'Coordinates',
  color: 'Color',
  enum: 'Enum',
}

export function propertyTypeLabel(type: string): string {
  return (PROPERTY_TYPE_LABELS as Record<string, string>)[type] ?? type
}

export const PROPERTY_TYPE_OPTIONS = PROPERTY_TYPES.filter(
  (type) => type !== 'enum',
).map((type) => ({
  value: type,
  label: propertyTypeLabel(type),
}))

export const LIST_ITEM_TYPES = [
  'string',
  'url',
  'reference',
  'user',
  'integer',
  'float',
  'boolean',
  'date',
  'coordinates',
  'color',
] as const
export type ListItemType = (typeof LIST_ITEM_TYPES)[number]

export const DOCUMENT_WIDTH_PROPERTY = 'width'
export const DOCUMENT_WIDTH_VALUES = ['thin', 'wide', 'full'] as const
export type DocumentWidth = (typeof DOCUMENT_WIDTH_VALUES)[number]
export const DEFAULT_DOCUMENT_WIDTH: DocumentWidth = 'thin'

export function parseDocumentWidth(value: unknown): DocumentWidth | null {
  return value === 'thin' || value === 'wide' || value === 'full' ? value : null
}

export function documentWidthFromProperties(
  properties: Record<string, unknown> | undefined,
): DocumentWidth {
  return parseDocumentWidth(properties?.width) ?? DEFAULT_DOCUMENT_WIDTH
}

export const STRUCTURAL_PROPERTY_KEYS = new Set([
  'content_type',
  'folder',
  'parent',
  'owner_user_id',
  'width',
])

const SOURCE_PROPERTY_KEY = 'source'

export const INTERNAL_PROPERTY_KEYS = new Set([
  ...STRUCTURAL_PROPERTY_KEYS,
  SOURCE_PROPERTY_KEY,
])

export function partSource(
  properties: Record<string, unknown> | undefined,
): string | null {
  const source = properties?.[SOURCE_PROPERTY_KEY]
  return typeof source === 'string' && source !== '' ? source : null
}

const PROPERTY_LABELS: Record<string, string> = {
  title: 'Title',
  content_type: 'Content type',
  folder: 'Folder',
  parent: 'Parent',
  width: 'Width',
  done: 'Done',
}

export function propertyLabel(name: string): string {
  const segments = name.split('.').filter((segment) => segment !== '')
  const last = segments[segments.length - 1] ?? name
  return PROPERTY_LABELS[name] ?? PROPERTY_LABELS[last] ?? name
}

export function propertyEntry(value: unknown): {
  type: PropertyType
  value: unknown
  itemType: ListItemType
} {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const record = value as Record<string, unknown>
    if (
      typeof record.type === 'string' &&
      (PROPERTY_TYPES as readonly string[]).includes(record.type)
    ) {
      const itemType =
        typeof record.item_type === 'string' &&
        (LIST_ITEM_TYPES as readonly string[]).includes(record.item_type)
          ? (record.item_type as ListItemType)
          : 'string'
      return {
        type: record.type as PropertyType,
        value: record.value,
        itemType,
      }
    }
  }
  return { type: 'string', value, itemType: 'string' }
}

export function isTextualColumnType(type: PropertyType): boolean {
  return type === 'string' || type === 'url' || type === 'reference'
}

export function propertyInputValue(value: unknown): string {
  const entry = propertyEntry(value)
  if (entry.type === 'reference') {
    const reference = entry.value as { $ref?: unknown } | null
    return typeof reference?.$ref === 'string' ? reference.$ref : ''
  }
  if (entry.type === 'user') {
    const user = entry.value as { $user?: unknown } | null
    return typeof user?.$user === 'string' ? user.$user : ''
  }
  if (entry.type === 'coordinates') {
    const point = entry.value as { lat?: unknown; lng?: unknown } | null
    return typeof point?.lat === 'number' && typeof point?.lng === 'number'
      ? `${point.lat}, ${point.lng}`
      : ''
  }
  if (entry.type === 'boolean') return entry.value === true ? 'true' : 'false'
  if (entry.type === 'list' || entry.type === 'dict') {
    return entry.value === undefined ? '' : JSON.stringify(entry.value)
  }
  if (entry.type === 'url') return parseLinkValue(entry.value)?.href ?? ''
  if (entry.value === undefined || entry.value === null) return ''
  return typeof entry.value === 'string' ? entry.value : String(entry.value)
}

export function urlPropertyLink(value: unknown): LinkValue | null {
  const entry = propertyEntry(value)
  return entry.type === 'url' ? parseLinkValue(entry.value) : null
}

export function editedLink(
  current: LinkValue | null,
  next: LinkValue | null,
  display: LinkDisplay | undefined = current?.display,
  layout: LinkCardLayout | undefined = current?.layout,
  label: string | undefined = current?.label,
): LinkValue | null {
  if (!next) return null
  const normalizedLabel = linkLabel(label)
  const nextLayout =
    display === 'preview' && layout === 'stacked' ? 'stacked' : undefined
  if (current && current.href === next.href) {
    if (
      current.display === display &&
      current.layout === nextLayout &&
      current.label === normalizedLabel
    ) {
      return current
    }
    const updated: LinkValue = { href: current.href }
    if (normalizedLabel !== undefined) updated.label = normalizedLabel
    if (display) updated.display = display
    if (nextLayout) updated.layout = nextLayout
    if (current.preview) updated.preview = current.preview
    return updated
  }
  const result: LinkValue = { href: next.href }
  if (normalizedLabel !== undefined) result.label = normalizedLabel
  if (display) result.display = display
  if (nextLayout) result.layout = nextLayout
  return result
}

export function applyPropertyPatch(
  current: Record<string, unknown>,
  patch: Record<string, unknown>,
  replace = false,
): Record<string, unknown> {
  return replace ? { ...patch } : { ...current, ...patch }
}

export function renamePropertyKey(
  properties: Record<string, unknown>,
  from: string,
  to: string,
): Record<string, unknown> | null {
  if (from === to) return { ...properties }
  if (!(from in properties) || to in properties) return null
  const next: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(properties)) {
    next[key === from ? to : key] = value
  }
  return next
}

export function propertyValueAtPath(
  properties: Record<string, unknown>,
  path: string,
): unknown {
  const segments = path.split('.').filter((segment) => segment !== '')
  if (segments.length === 0) return undefined
  let current: unknown = properties
  for (const segment of segments) {
    const value = propertyEntry(current).value
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return undefined
    }
    current = (value as Record<string, unknown>)[segment]
  }
  return current
}

const COLOR_PATTERN = /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i

export function normalizeColor(value: string): string {
  return value.trim().toLowerCase()
}

export function isColorValue(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    (COLOR_PATTERN.test(value) || value.toLowerCase() === 'transparent')
  )
}

export function parsePropertyValue(type: PropertyType, raw: string): unknown {
  const text = raw.trim()
  if (type === 'string') return raw
  if (type === 'enum') return text
  if (type === 'color') {
    if (text === '') return ''
    const color = normalizeColor(text)
    if (!isColorValue(color)) throw new Error('Enter a color as #rrggbb')
    return color
  }
  if (type === 'url') {
    if (text === '') return null
    let url: URL
    try {
      url = new URL(text)
    } catch {
      throw new Error('Enter a valid URL')
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new Error('URL must start with http:// or https://')
    }
    const href = linkHref(text)
    if (href === null) throw new Error('Enter a valid URL')
    return { href } satisfies LinkValue
  }
  if (type === 'reference') {
    if (text === '') return null
    return { $ref: text }
  }
  if (type === 'user') {
    if (text === '') return null
    return { $user: text }
  }
  if (type === 'date') {
    if (text === '') return ''
    if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) {
      throw new Error('Enter a date as YYYY-MM-DD')
    }
    const parsed = new Date(`${text}T00:00:00Z`)
    if (
      Number.isNaN(parsed.getTime()) ||
      parsed.toISOString().slice(0, 10) !== text
    ) {
      throw new Error('That date does not exist')
    }
    return text
  }
  if (type === 'boolean') {
    const value = text.toLowerCase()
    if (value === '' || value === 'false' || value === '0' || value === 'no') {
      return false
    }
    if (value === 'true' || value === '1' || value === 'yes') return true
    throw new Error('Enter true or false')
  }
  if (type === 'list') {
    if (text === '') return []
    const parsed = JSON.parse(text) as unknown
    if (!Array.isArray(parsed)) throw new Error('Enter a JSON list')
    return parsed
  }
  if (type === 'dict') {
    if (text === '') return {}
    const parsed = JSON.parse(text) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Enter a JSON object')
    }
    return parsed
  }
  if (type === 'coordinates') {
    if (text === '') return null
    const [lat, lng, ...rest] = text.split(',').map((part) => part.trim())
    if (rest.length > 0 || lat === undefined || lng === undefined) {
      throw new Error('Enter coordinates as "lat, lng"')
    }
    const latitude = Number(lat)
    const longitude = Number(lng)
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
      throw new Error('Enter numeric coordinates')
    }
    if (latitude < -90 || latitude > 90) {
      throw new Error('Latitude must be between -90 and 90')
    }
    if (longitude < -180 || longitude > 180) {
      throw new Error('Longitude must be between -180 and 180')
    }
    return { lat: latitude, lng: longitude }
  }
  if (text === '') return null
  const number = Number(text)
  if (!Number.isFinite(number)) {
    throw new Error('Enter a number')
  }
  if (type === 'integer' && !Number.isInteger(number)) {
    throw new Error('Enter a whole number')
  }
  if (type === 'integer' && !Number.isSafeInteger(number)) {
    throw new Error('That whole number is too large to store exactly')
  }
  return number
}

export interface NewPropertyProblem {
  field: 'name' | 'value'
  message: string
}

export function propertyRowLabels(
  rows: ReadonlyArray<{ key: string; name: string; unnamed?: boolean }>,
): Map<string, string> {
  const labels = new Map<string, string>()
  let unnamed = 0
  for (const row of rows) {
    if (!row.unnamed) {
      labels.set(row.key, row.name)
      continue
    }
    unnamed += 1
    labels.set(
      row.key,
      unnamed === 1 ? 'Unnamed property' : `Unnamed property ${unnamed}`,
    )
  }
  return labels
}

export function isReservedPropertyName(name: string): boolean {
  return name === 'title' || INTERNAL_PROPERTY_KEYS.has(name)
}

export function newPropertyProblem(
  rawName: string,
  type: PropertyType,
  rawValue: string,
  existingNames: Iterable<string>,
): NewPropertyProblem | null {
  const name = rawName.trim()
  if (name === '') return null
  if (isReservedPropertyName(name)) {
    return { field: 'name', message: 'That property name is reserved.' }
  }
  for (const existing of existingNames) {
    if (existing === name) {
      return { field: 'name', message: 'That property already exists.' }
    }
  }
  if (type === 'list' || type === 'dict' || type === 'reference') return null
  try {
    parsePropertyValue(type, rawValue)
    return null
  } catch (cause) {
    return {
      field: 'value',
      message: cause instanceof Error ? cause.message : String(cause),
    }
  }
}

export function nestedPropertyPaths(
  value: unknown,
  prefix: string,
  seen: Set<string>,
): string[] {
  const entry = propertyEntry(value)
  if (
    entry.type !== 'dict' ||
    !entry.value ||
    typeof entry.value !== 'object' ||
    Array.isArray(entry.value)
  ) {
    return []
  }
  const paths: string[] = []
  for (const [key, child] of Object.entries(
    entry.value as Record<string, unknown>,
  )) {
    const path = `${prefix}.${key}`
    if (seen.has(path)) continue
    seen.add(path)
    paths.push(path)
    paths.push(...nestedPropertyPaths(child, path, seen))
  }
  return paths
}

export function tableColumnType(value: string): PropertyType {
  return PROPERTY_TYPE_OPTIONS.some((option) => option.value === value)
    ? (value as PropertyType)
    : 'string'
}

export function defaultTablePropertyValue(type: string): unknown {
  const value = tableColumnType(type)
  if (value === 'list') return { type: value, item_type: 'string', value: [] }
  if (value === 'dict') return { type: value, value: {} }
  if (value === 'integer' || value === 'float') {
    return { type: value, value: 0 }
  }
  if (value === 'boolean') return { type: value, value: false }
  if (
    value === 'reference' ||
    value === 'user' ||
    value === 'coordinates' ||
    value === 'url'
  ) {
    return { type: value, value: null }
  }
  return { type: value, value: '' }
}

export interface PropertyClipboardLookups {
  documents?: ReadonlyArray<{ id: string; title: string }>
  users?: ReadonlyArray<{ id: string; username: string }>
}

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

function escapeAttribute(text: string): string {
  return escapeHtml(text).replaceAll("'", '&#39;')
}

function scalarPropertyHtml(
  type: PropertyType,
  input: unknown,
  lookups: PropertyClipboardLookups,
): string {
  if (type === 'reference') {
    const reference = input as {
      $ref?: unknown
      section?: unknown
      property?: unknown
    } | null
    const id = reference?.$ref
    if (!reference || typeof id !== 'string' || id === '') return ''
    const title =
      lookups.documents?.find((document) => document.id === id)?.title ??
      'Untitled'
    const section =
      typeof reference.section === 'string' && reference.section !== ''
        ? ` data-doc-section="${escapeAttribute(reference.section)}"`
        : ''
    const property =
      typeof reference.property === 'string' && reference.property !== ''
        ? ` data-doc-property="${escapeAttribute(reference.property)}"`
        : section === ''
          ? ' data-doc-property="title"'
          : ''
    return `<span data-doc-ref="${escapeAttribute(id)}"${section}${property} class="document-reference">${escapeHtml(title)}</span>`
  }
  if (type === 'user') {
    const id = (input as { $user?: unknown } | null)?.$user
    if (typeof id !== 'string' || id === '') return ''
    const username =
      lookups.users?.find((user) => user.id === id)?.username ?? id
    return `<span data-user-id="${escapeAttribute(id)}" class="user-mention">@${escapeHtml(username)}</span>`
  }
  if (type === 'date') {
    const text = typeof input === 'string' ? input.trim() : ''
    return escapeHtml(text)
  }
  if (type === 'boolean') {
    return escapeHtml(input === true ? 'true' : 'false')
  }
  if (type === 'url') {
    const link = parseLinkValue(input)
    if (!link) return ''
    return `<a href="${escapeAttribute(link.href)}" target="_blank" rel="noopener noreferrer">${escapeHtml(linkText(link))}</a>`
  }
  return escapeHtml(propertyInputValue({ type, value: input }))
}

export function propertyValueHtml(
  value: unknown,
  lookups: PropertyClipboardLookups = {},
): string {
  const entry = propertyEntry(value)
  if (entry.type === 'list') {
    const items = Array.isArray(entry.value) ? entry.value : []
    if (items.length === 0) return ''
    const rows = items
      .map(
        (item) =>
          `<li>${scalarPropertyHtml(entry.itemType, item, lookups)}</li>`,
      )
      .join('')
    return `<ul>${rows}</ul>`
  }
  if (entry.type === 'dict') {
    const record =
      entry.value &&
      typeof entry.value === 'object' &&
      !Array.isArray(entry.value)
        ? (entry.value as Record<string, unknown>)
        : {}
    const rows = Object.entries(record)
      .map(([key, item]) => {
        const html =
          item &&
          typeof item === 'object' &&
          !Array.isArray(item) &&
          'type' in item
            ? propertyValueHtml(item, lookups)
            : escapeHtml(
                typeof item === 'object'
                  ? JSON.stringify(item)
                  : String(item ?? ''),
              )
        return `<li><strong>${escapeHtml(key)}</strong>: ${html}</li>`
      })
      .join('')
    return rows === '' ? '' : `<ul>${rows}</ul>`
  }
  return scalarPropertyHtml(entry.type, entry.value, lookups)
}
