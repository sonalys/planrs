/**
 * What `#` picks in an expression field (DR-0070 decision 9, package 3, on
 * DR-0074's document field): the page's values as the value tree lists
 * them (`pageVariables()`), each with the attributes of the node it is
 * written as (`expressionSchema.ts`: a `value`, a For each's `item`, or a
 * `column` after a `.`), its current name, and its type. Nothing is stored
 * here: the list is read from the tree each time it is built.
 */
import type { PageVariable } from '@/lib/models/automations'
import type { ExpressionNames, NodeAttrs } from './expressionSchema'

/** The node a pick writes. */
type ExpressionValueNode = 'value' | 'item' | 'column'

/** A value `#` can pick. */
export interface ExpressionValue {
  node: ExpressionValueNode
  /** The node's attributes, ids only (the format's `names.json`). */
  attrs: Readonly<Record<string, string>>
  /** Its current name: `Status`, `Row 1`, `Done`. */
  name: string
  /** Where the tree has it, from the top down: `['Table: Tasks', 'Row 1']`. */
  path: readonly string[]
  /** What it holds: a value's type (`string`), or what it is (`table`, `row`). */
  type: string
  /** The tree's key of the variable it is, to find what the tree picks. */
  key?: string
  /** A column's table: the block it is of. */
  table?: string
}

/** What a field's `#` lists, and the tree "Browse all values…" opens. */
export interface ExpressionValues {
  /** The For each's item's fields first, then the page's values. */
  values: readonly ExpressionValue[]
  /** The page's tables' columns, which `#` lists after a `.` in code. */
  columns: readonly ExpressionValue[]
  /** The values the tree lists: those `#` can write as a node. */
  variables: readonly PageVariable[]
}

/** How many values the list shows before "Browse all values…". */
const SHOWN_VALUES = 8

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
/** A block's field name (`names.json`). */
const FIELD = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/

export interface ExpressionValuesSource {
  /** The page's values, as the value tree lists them. */
  variables: readonly PageVariable[]
  /** The page's id: every value of the list is of its page. */
  doc: string
  /** A property's id and current name, from its key in the tree; null when it has no id. */
  property: (key: string) => { id: string; name: string } | null
  /** The block of the list a For each runs over; none outside one. */
  forEach?: string | null
}

/** The attributes of the `value` node `variable` is written as; null when none. */
function valueAttrs(
  variable: PageVariable,
  doc: string,
  property: ExpressionValuesSource['property'],
): { attrs: Record<string, string>; name: string } | null {
  const { handle, place, name } = variable
  // A value inside a dictionary is member access after its property's node.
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
    return { attrs: { doc, block }, name }
  }
  if (handle.kind !== 'property' || handle.document || handle.block) return null
  const named = property(handle.name)
  return named && UUID.test(named.id)
    ? { attrs: { doc, property: named.id }, name: named.name }
    : null
}

/** What a variable holds, in a word. */
function typeOf(variable: PageVariable): string {
  const { handle } = variable
  if (handle.kind === 'property') return handle.type ?? 'any'
  return handle.source?.kind ?? handle.kind
}

/**
 * The For each's item's fields, as `item` nodes: a checklist entry's
 * `checked` and `label`, or a table row's columns.
 */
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

/** A table's columns, as `column` nodes. */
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

/** What `#` lists for a field of the page `doc` (`FR-AUTO-116`). */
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

/**
 * The first `limit` of `values` whose name or path holds every word of
 * `query`, ignoring case, in their order (a For each's fields first).
 */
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

/**
 * The names a field draws its value and column nodes with, from what `#`
 * lists (DR-0074 package P3): a value by its node's ids (`of` aside), a
 * column by its id; null for one the page no longer holds.
 */
export function valueNames(
  values: ExpressionValues,
): Pick<ExpressionNames, 'value' | 'column'> {
  return {
    value(attrs: NodeAttrs): string | null {
      const held = Object.entries(attrs).filter(
        ([name, id]) => name !== 'of' && typeof id === 'string' && id !== '',
      )
      const found = values.values.find(
        (value) =>
          value.node === 'value' &&
          Object.keys(value.attrs).length === held.length &&
          held.every(([name, id]) => value.attrs[name] === id),
      )
      return found?.name ?? null
    },
    column(id: string): string | null {
      return (
        values.columns.find((value) => value.attrs.id === id)?.name ?? null
      )
    },
  }
}

/**
 * The table or checklist block a For each's list XML iterates over (DR-0074,
 * FR-AUTO-227): returns the `block` id only when the expression iterates the
 * block's rows/entries (`#Table`, `added(#Table)`, `#Table.filter(…)`,
 * `filter(#Table, …)`), and `null` when it projects to a scalar list
 * (`#Table.#Col`, `#Table.filter(…).#Col`, `#Tasks.checked`, `#Table.map(…)`),
 * or names a single row, cell, entry field, or property.
 */
export function forEachListBlock(xml: string): string | null {
  const inner = xml.replace(/^<expression\b[^>]*>/, '').replace(/<\/expression>\s*$/, '')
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
  // In function-call form (`filter(#Table, |r| r.#Active)`), `,` at `baseDepth`
  // starts subsequent arguments whose `.` accesses belong to those arguments,
  // not to the outer list expression, until `)` closes the call.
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
