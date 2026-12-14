import type { PageVariable } from './automations'

type ExpressionValueNode = 'value' | 'item' | 'column'

export interface ExpressionValue {
  node: ExpressionValueNode

  attrs: Readonly<Record<string, string>>

  name: string

  path: readonly string[]

  type: string

  key?: string

  table?: string
}

export interface ExpressionValues {
  values: readonly ExpressionValue[]

  columns: readonly ExpressionValue[]

  variables: readonly PageVariable[]
}

const SHOWN_VALUES = 8

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

const FIELD = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/

export interface ExpressionValuesSource {
  variables: readonly PageVariable[]

  doc: string

  property: (key: string) => { id: string; name: string } | null

  forEach?: string | null
}

function valueAttrs(
  variable: PageVariable,
  doc: string,
  property: ExpressionValuesSource['property'],
): { attrs: Record<string, string>; name: string } | null {
  const { handle, place, name } = variable
  if (handle.kind === 'property' && handle.path && handle.path.length > 0)
    return null
  if (place) {
    const { block, entry, field, row, column } = place
    if (entry) {
      if (!UUID.test(entry)) return null
      return { attrs: { doc, block: entry, ...(field ? { field } : {}) }, name }
    }
    if (!UUID.test(block)) return null
    if (row) {
      if (!UUID.test(row) || (column && !UUID.test(column))) return null
      return { attrs: { doc, block, row, ...(column ? { column } : {}) }, name }
    }
    return {
      attrs: { doc, block, ...(field && FIELD.test(field) ? { field } : {}) },
      name,
    }
  }
  if (handle.kind !== 'property' || handle.document || handle.block) return null
  const named = property(handle.name)
  return named && UUID.test(named.id)
    ? { attrs: { doc, property: named.id }, name: named.name }
    : null
}

function typeOf(variable: PageVariable): string {
  const { handle } = variable
  if (handle.kind === 'property') return handle.type ?? 'any'
  return handle.source?.kind ?? handle.kind
}

function itemFields(list: PageVariable): ExpressionValue[] {
  if (list.handle.kind !== 'list') return []
  const { fields, source } = list.handle
  const path = [list.name]
  return Object.entries(fields).flatMap(([field, slot]): ExpressionValue[] => {
    const column = source?.columns?.[field]
    const name = source?.fields?.[field] ?? field
    const type = slot.type ?? 'any'
    if (column)
      return UUID.test(column)
        ? [{ node: 'item', attrs: { column }, name, path, type }]
        : []
    return FIELD.test(field)
      ? [{ node: 'item', attrs: { field }, name, path, type }]
      : []
  })
}

function tableColumns(list: PageVariable): ExpressionValue[] {
  const { handle } = list
  if (handle.kind !== 'list' || handle.source?.kind !== 'table') return []
  const { source, fields } = handle
  return Object.keys(fields).flatMap((field): ExpressionValue[] => {
    const id = source.columns?.[field]
    if (!id || !UUID.test(id)) return []
    const name = source.fields?.[field] ?? field
    const type = fields[field]?.type ?? 'any'
    return [
      {
        node: 'column',
        attrs: { id },
        name,
        path: [list.name],
        type,
        table: handle.block,
      },
    ]
  })
}

export function expressionValues(
  source: ExpressionValuesSource,
): ExpressionValues {
  const { variables, doc, property, forEach = null } = source
  if (!UUID.test(doc)) return { values: [], columns: [], variables: [] }
  const values: ExpressionValue[] = []
  const pickable: PageVariable[] = []
  const columns = new Map<string, ExpressionValue>()
  const list = forEach
    ? variables.find(
        ({ handle }) => handle.kind === 'list' && handle.block === forEach,
      )
    : undefined
  for (const variable of variables) {
    const written = valueAttrs(variable, doc, property)
    if (!written) continue
    pickable.push(variable)
    values.push({
      node: 'value',
      attrs: written.attrs,
      name: written.name,
      path: variable.path,
      type: typeOf(variable),
      key: variable.key,
    })
    for (const column of tableColumns(variable))
      if (!columns.has(column.attrs.id)) columns.set(column.attrs.id, column)
  }
  return {
    values: [...(list ? itemFields(list) : []), ...values],
    columns: [...columns.values()],
    variables: pickable,
  }
}

export function matchingValues(
  values: readonly ExpressionValue[],
  query: string,
  limit = SHOWN_VALUES,
): ExpressionValue[] {
  const words = query.toLocaleLowerCase().split(/\s+/).filter(Boolean)
  const found: ExpressionValue[] = []
  for (const value of values) {
    if (found.length >= limit) break
    const said = [value.name, ...value.path].join(' ').toLocaleLowerCase()
    if (words.every((word) => said.includes(word))) found.push(value)
  }
  return found
}

export function forEachListBlock(xml: string): string | null {
  const inner = xml
    .replace(/^<expression\b[^>]*>/, '')
    .replace(/<\/expression>\s*$/, '')
  const match = /<value\b([^>]*)\/>/.exec(inner)
  if (!match) return null
  const attrs = match[1] ?? ''
  if (/\b(?:row|column|field|property)="[^"]+"/.test(attrs)) return null
  const block = /\bblock="([^"]+)"/.exec(attrs)?.[1]
  if (!block) return null

  let depth = 0
  let quote: string | null = null
  const scanChar = (char: string, escaped: boolean): void => {
    if (quote) {
      if (!escaped && char === quote) quote = null
      return
    }
    if (char === '"' || char === "'" || char === '`') quote = char
    else if (char === '(') depth += 1
    else if (char === ')') depth = Math.max(0, depth - 1)
  }

  const prefix = inner.slice(0, match.index)
  for (let i = 0; i < prefix.length; i += 1) {
    scanChar(prefix[i], i > 0 && prefix[i - 1] === '\\')
  }
  const baseDepth = depth
  let inOtherArg = false
  const rest = inner.slice(match.index + match[0].length)
  for (let i = 0; i < rest.length; i += 1) {
    const char = rest[i]
    if (!quote) {
      if (inOtherArg && depth < baseDepth) inOtherArg = false
      if (depth === baseDepth && char === ',') {
        inOtherArg = true
        continue
      }
      if (!inOtherArg && depth <= baseDepth && char === '.') {
        const afterDot = rest.slice(i + 1).trimStart()
        if (afterDot.startsWith('<column')) return null
        const member = /^([A-Za-z_][A-Za-z0-9_]*)\s*(\(?)/.exec(afterDot)
        if (member) {
          const [, name, paren] = member
          if (paren !== '(' || name === 'map') return null
        }
      }
    }
    scanChar(char, i > 0 && rest[i - 1] === '\\')
  }
  return block
}
