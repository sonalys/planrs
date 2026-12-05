import { linkHref, linkText, parseLinkValue, type LinkValue } from './link'

const PROPERTY_TYPES = [
  'string',
  'url',
  'reference',
  'user',
  'integer',
  'float',
  'boolean',
  'date',
  'list',
  'dict',
  'coordinates',
  'color',
] as const
export type PropertyType = (typeof PROPERTY_TYPES)[number]

export const PROPERTY_TYPE_OPTIONS = PROPERTY_TYPES.map((type) => ({
  value: type,
  label: type,
}))

const LIST_ITEM_TYPES = [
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

export const STRUCTURAL_PROPERTY_KEYS = new Set([
  'content_type',
  'folder',
  'parent',
])

/**
 * Set on a document made for a block of its parent: the id of that block.
 * With `parent` it names the one block the document is a part of (DR-0023).
 * A page of its own has none.
 */
const SOURCE_PROPERTY_KEY = 'source'

export const INTERNAL_PROPERTY_KEYS = new Set([
  ...STRUCTURAL_PROPERTY_KEYS,
  SOURCE_PROPERTY_KEY,
])

/** The block of its parent that a document was made for, if any. */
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
  // FR-PROP-064: a link is edited as its `href`; any other shape as empty.
  if (entry.type === 'url') return parseLinkValue(entry.value)?.href ?? ''
  if (entry.value === undefined || entry.value === null) return ''
  return typeof entry.value === 'string' ? entry.value : String(entry.value)
}

/**
 * The link a `url` value holds, or `null` when it is empty, of another type,
 * or not a valid link (FR-PROP-064).
 */
export function urlPropertyLink(value: unknown): LinkValue | null {
  const entry = propertyEntry(value)
  return entry.type === 'url' ? parseLinkValue(entry.value) : null
}

/**
 * The link to store when a writer saves the link `next` over `current`. The
 * same `href` keeps the stored link with its preview; a new one keeps only the
 * display, and its preview is asked for after it is saved (FR-PROP-068).
 * `display` stands in for the display of a link that is not stored yet.
 */
export function editedLink(
  current: LinkValue | null,
  next: LinkValue | null,
  display = current?.display,
): LinkValue | null {
  if (!next) return null
  if (current && current.href === next.href) return current
  return display ? { href: next.href, display } : { href: next.href }
}

/**
 * Build the property map to persist from a patch. Renames replace the whole
 * map because spreading a patch over the current values keeps the old key.
 */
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

/** The form a colour is stored in: without surrounding space, in lowercase. */
export function normalizeColor(value: string): string {
  return value.trim().toLowerCase()
}

/**
 * Whether `value` names a colour: `#rgb`, `#rgba`, `#rrggbb`, `#rrggbbaa` in
 * either case, or `transparent`. The empty string means no colour and is not
 * one.
 */
export function isColorValue(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    (COLOR_PATTERN.test(value) || value.toLowerCase() === 'transparent')
  )
}

export function parsePropertyValue(type: PropertyType, raw: string): unknown {
  const text = raw.trim()
  if (type === 'string') return raw
  if (type === 'color') {
    if (text === '') return ''
    const color = normalizeColor(text)
    if (!isColorValue(color)) throw new Error('Enter a colour as #rrggbb')
    return color
  }
  if (type === 'url') {
    // FR-PROP-064: a link holds its `href`; an empty link is `null`.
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
    // `Date` rolls an impossible day over into the next month instead of
    // failing, so only a value that survives the round trip is a real date.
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
  // Beyond this range a JSON number cannot hold every integer, so the stored
  // value would differ from what was typed.
  if (type === 'integer' && !Number.isSafeInteger(number)) {
    throw new Error('That whole number is too large to store exactly')
  }
  return number
}

export interface NewPropertyProblem {
  field: 'name' | 'value'
  message: string
}

/** Names a writer cannot give a property: the page title and internal keys. */
/**
 * FR-PROP-103: what names each row of the page properties table to people,
 * by its key: its name, or, for a property with no name, "Unnamed
 * property", numbered from the second in the table's order ("Unnamed
 * property 2"), so no two rows' controls share a name and none shows an id.
 */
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

/**
 * Why a drafted property cannot be added, and which field is at fault, or
 * `null` when the draft is valid. A blank name is not a problem: it means there
 * is nothing to add yet.
 */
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
  // These types are not drafted as text in the new-property row.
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
  return (PROPERTY_TYPES as readonly string[]).includes(value)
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
    // FR-PROP-070: a link copies as a link to its `href`. Only a valid link
    // (http or https) becomes an anchor, so clipboard HTML cannot smuggle a
    // `javascript:` URL; anything else copies as nothing.
    const link = parseLinkValue(input)
    if (!link) return ''
    return `<a href="${escapeAttribute(link.href)}" target="_blank" rel="noopener noreferrer">${escapeHtml(linkText(link))}</a>`
  }
  return escapeHtml(propertyInputValue({ type, value: input }))
}

/**
 * Rich HTML for a typed property, table cell, or checklist value. References
 * and user tags become the same inline atoms the editor uses, so copying from
 * a property or table cell pastes back as a real reference or mention instead
 * of a bare link or string.
 */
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
