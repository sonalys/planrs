import {
  parsePropertyValue,
  propertyEntry,
  propertyInputValue,
  type ListItemType,
  type PropertyType,
} from './properties'

const LIST_ITEM_TYPES: ListItemType[] = [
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
]

export const LIST_ITEM_TYPE_OPTIONS = LIST_ITEM_TYPES.map((type) => ({
  value: type,
  label: type,
}))

const TEXT_ITEM_TYPES: ReadonlySet<ListItemType> = new Set([
  'string',
  'url',
  'integer',
  'float',
  'date',
  'coordinates',
  'color',
])

/** Whether items of this type are typed as text rather than picked. */
export function isTextItemType(type: ListItemType): boolean {
  return TEXT_ITEM_TYPES.has(type)
}

/** The text a list item of `type` is edited as. */
export function listItemText(type: ListItemType, item: unknown): string {
  return propertyInputValue({ type, value: item })
}

/** The value a new item of `type` starts from. */
export function defaultListItem(type: ListItemType): unknown {
  if (type === 'string' || type === 'date' || type === 'color') {
    return ''
  }
  if (type === 'boolean') return false
  // FR-PROP-064: an empty link is `null`.
  if (type === 'reference' || type === 'user' || type === 'url') return null
  if (type === 'coordinates') return { lat: 0, lng: 0 }
  return 0
}

/** The non-blank lines of pasted text, without surrounding space. */
export function splitPastedLines(text: string): string[] {
  return text
    .split(/\r\n|\r|\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '')
}

/**
 * Read each text as an item of `type`. One text reports the parser's own
 * reason; among several the reason names the text at fault.
 */
export function parseListItems(type: ListItemType, raws: string[]): unknown[] {
  return raws.map((raw) => {
    const text = raw.trim()
    try {
      return parsePropertyValue(type, text)
    } catch (cause) {
      const reason = cause instanceof Error ? cause.message : String(cause)
      throw new Error(raws.length > 1 ? `${reason}: ${text}` : reason)
    }
  })
}

/** A copy of `items` with the item at `from` moved to `to`. */
export function moveListItem<T>(
  items: readonly T[],
  from: number,
  to: number,
): T[] {
  const next = [...items]
  if (
    from === to ||
    from < 0 ||
    to < 0 ||
    from >= next.length ||
    to >= next.length
  ) {
    return next
  }
  const [moved] = next.splice(from, 1)
  next.splice(to, 0, moved as T)
  return next
}

/**
 * Why `key` cannot name an entry, or `null` when it can. `current` is the key
 * being renamed, which may keep its own name.
 */
export function dictKeyProblem(
  entries: Record<string, unknown>,
  key: string,
  current?: string,
): string | null {
  const name = key.trim()
  if (name === '') return 'A key cannot be blank.'
  // Assigning this name sets an object's prototype instead of adding an entry.
  if (name === '__proto__') return 'That key cannot be used.'
  // Only the dictionary's own entries count: `constructor` is a free name.
  if (name !== current && Object.hasOwn(entries, name)) {
    return 'That key already exists.'
  }
  return null
}

/**
 * Rename an entry, keeping its value and its place among the entries. A name
 * that cannot be used leaves the entries as they are.
 */
export function renameDictKey(
  entries: Record<string, unknown>,
  from: string,
  to: string,
): Record<string, unknown> {
  const name = to.trim()
  if (!Object.hasOwn(entries, from) || dictKeyProblem(entries, name, from)) {
    return { ...entries }
  }
  return Object.fromEntries(
    Object.entries(entries).map(([key, value]) => [
      key === from ? name : key,
      value,
    ]),
  )
}

/**
 * Read pasted `key: value` or `key=value` lines. A line without a separator
 * is a key with an empty value.
 */
export function parseDictLines(text: string): Array<[string, string]> {
  return splitPastedLines(text).map((line) => {
    const separator = line.search(/[:=]/)
    if (separator === -1) return [line, '']
    return [line.slice(0, separator).trim(), line.slice(separator + 1).trim()]
  })
}

/**
 * Add text entries to a dictionary. Nothing is added when a key is blank,
 * repeated, or already in use; the error says which.
 */
export function addDictEntries(
  entries: Record<string, unknown>,
  pairs: Array<[string, string]>,
): Record<string, unknown> {
  const next = { ...entries }
  for (const [key, value] of pairs) {
    const problem = dictKeyProblem(next, key)
    if (problem) {
      throw new Error(key.trim() === '' ? problem : `${problem} (${key})`)
    }
    next[key.trim()] = { type: 'string', value }
  }
  return next
}

/**
 * The typed value to store when a value's type changes. A value the new type
 * can read is kept; anything else starts from that type's empty value.
 */
export function convertTypedValue(value: unknown, type: PropertyType): unknown {
  const current = propertyEntry(value)
  if (current.type === type) return value
  if (type === 'list') return { type, item_type: 'string', value: [] }
  if (type === 'dict') return { type, value: {} }
  if (type === 'reference' || type === 'user') return { type, value: null }
  const raw =
    current.type === 'list' || current.type === 'dict'
      ? ''
      : propertyInputValue(value)
  try {
    return { type, value: parsePropertyValue(type, raw) }
  } catch {
    return { type, value: parsePropertyValue(type, '') }
  }
}
