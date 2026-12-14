import {
  parsePropertyValue,
  propertyEntry,
  propertyInputValue,
  propertyTypeLabel,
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
  label: propertyTypeLabel(type),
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

export function isTextItemType(type: ListItemType): boolean {
  return TEXT_ITEM_TYPES.has(type)
}

export function listItemText(type: ListItemType, item: unknown): string {
  return propertyInputValue({ type, value: item })
}

export function defaultListItem(type: ListItemType): unknown {
  if (type === 'string' || type === 'date' || type === 'color') {
    return ''
  }
  if (type === 'boolean') return false
  if (type === 'reference' || type === 'user' || type === 'url') return null
  if (type === 'coordinates') return { lat: 0, lng: 0 }
  return 0
}

export function splitPastedLines(text: string): string[] {
  return text
    .split(/\r\n|\r|\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '')
}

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

export function dictKeyProblem(
  entries: Record<string, unknown>,
  key: string,
  current?: string,
): string | null {
  const name = key.trim()
  if (name === '') return 'A key cannot be blank.'
  if (name === '__proto__') return 'That key cannot be used.'
  if (name !== current && Object.hasOwn(entries, name)) {
    return 'That key already exists.'
  }
  return null
}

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

export function parseDictLines(text: string): Array<[string, string]> {
  return splitPastedLines(text).map((line) => {
    const separator = line.search(/[:=]/)
    if (separator === -1) return [line, '']
    return [line.slice(0, separator).trim(), line.slice(separator + 1).trim()]
  })
}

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
