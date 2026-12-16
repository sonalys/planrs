import type { Attrs, MarkType, NodeType, Schema } from '@tiptap/pm/model'
import { strictAttributes } from './formatConstraints'

export interface RawTextDelta {
  isString: boolean
  text?: string
  attrs?: Record<string, unknown>
}

export type RawXmlNode =
  | {
      kind: 'element'
      tag: string
      attrs: Record<string, unknown>
      children: RawXmlNode[]
    }
  | {
      kind: 'text'
      deltas: RawTextDelta[]
    }
  | {
      kind: 'unknown'
    }

const HASHED_MARK = /(.*)(--[a-zA-Z0-9+/=]{8})$/

function markName(attribute: string): string {
  return HASHED_MARK.exec(attribute)?.[1] ?? attribute
}

function unknownAttribute(
  attributes: object,
  known: object | undefined,
): string | undefined {
  return Object.keys(attributes).find(
    (name) => name !== 'ychange' && !(name in (known ?? {})),
  )
}

function valueMisfit(
  type: NodeType | MarkType,
  stored: Attrs,
  what: string,
): string | null {
  for (const [name, spec] of Object.entries(type.spec.attrs ?? {})) {
    const given = Object.hasOwn(stored, name)
    if (!given && !('default' in spec)) {
      return `attribute "${name}" of ${what} is missing`
    }
    const value = given ? stored[name] : spec.default
    const validate = spec.validate
    if (typeof validate !== 'function') continue
    try {
      strictAttributes(() => validate(value))
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error)
      return `attribute "${name}" of ${what} is outside the format: ${why}`
    }
  }
  return null
}

function textMisfit(deltas: readonly RawTextDelta[], schema: Schema): string | null {
  for (const delta of deltas) {
    if (!delta.isString) return 'an embed in text'
    for (const [attribute, value] of Object.entries(delta.attrs ?? {})) {
      const name = markName(attribute)
      const type = schema.marks[name]
      if (!type) return `unknown mark "${name}"`
      if (value && typeof value === 'object') {
        const extra = unknownAttribute(value, type.spec.attrs)
        if (extra) return `unknown attribute "${extra}" on mark "${name}"`
        const misfit = valueMisfit(type, value as Attrs, `mark "${name}"`)
        if (misfit) return misfit
      }
    }
  }
  return null
}

function elementMisfit(
  element: Extract<RawXmlNode, { kind: 'element' }>,
  schema: Schema,
): string | null {
  const type = schema.nodes[element.tag]
  if (!type) return `unknown node "${element.tag}"`
  const extra = unknownAttribute(element.attrs, type.spec.attrs)
  if (extra) return `unknown attribute "${extra}" on "${element.tag}"`
  const value = valueMisfit(type, element.attrs, `"${element.tag}"`)
  if (value) return value
  for (const child of element.children) {
    const misfit =
      child.kind === 'element'
        ? elementMisfit(child, schema)
        : child.kind === 'text'
          ? textMisfit(child.deltas, schema)
          : `unknown content in "${element.tag}"`
    if (misfit) return misfit
  }
  return null
}

export function rawXmlTreeFromJson(raw: string): RawXmlNode[] | null {
  if (!raw || raw === 'null') return null
  const parsed = JSON.parse(raw) as unknown
  return Array.isArray(parsed) ? (parsed as RawXmlNode[]) : null
}

export function richTextContentMisfit(
  nodes: readonly RawXmlNode[],
  schema: Schema,
): string | null {
  for (const child of nodes) {
    if (child.kind !== 'element') return 'content outside a block'
    const misfit = elementMisfit(child, schema)
    if (misfit) return misfit
  }
  return null
}

function pmMarkMisfit(mark: unknown, schema: Schema): string | null {
  if (!mark || typeof mark !== 'object') return 'invalid mark'
  const record = mark as { type?: unknown; attrs?: unknown }
  if (typeof record.type !== 'string') return 'invalid mark type'
  const type = schema.marks[record.type]
  if (!type) return `unknown mark "${record.type}"`
  if (record.attrs && typeof record.attrs === 'object') {
    const extra = unknownAttribute(record.attrs, type.spec.attrs)
    if (extra) return `unknown attribute "${extra}" on mark "${record.type}"`
    const misfit = valueMisfit(
      type,
      record.attrs as Attrs,
      `mark "${record.type}"`,
    )
    if (misfit) return misfit
  }
  return null
}

export function pmJsonMisfit(node: unknown, schema: Schema): string | null {
  if (!node || typeof node !== 'object') return 'invalid node'
  const record = node as {
    type?: unknown
    attrs?: unknown
    content?: unknown
    marks?: unknown
  }
  if (typeof record.type !== 'string') return 'invalid node type'
  if (record.type === 'doc') {
    if (!Array.isArray(record.content)) return null
    for (const child of record.content) {
      if (
        !child ||
        typeof child !== 'object' ||
        (child as { type?: unknown }).type === 'text'
      ) {
        return 'content outside a block'
      }
      const misfit = pmJsonMisfit(child, schema)
      if (misfit) return misfit
    }
    return null
  }
  if (record.type === 'text') {
    if (Array.isArray(record.marks)) {
      for (const mark of record.marks) {
        const misfit = pmMarkMisfit(mark, schema)
        if (misfit) return misfit
      }
    }
    return null
  }
  const type = schema.nodes[record.type]
  if (!type) return `unknown node "${record.type}"`
  const attrs =
    record.attrs && typeof record.attrs === 'object'
      ? (record.attrs as Attrs)
      : {}
  const extra = unknownAttribute(attrs, type.spec.attrs)
  if (extra) return `unknown attribute "${extra}" on "${record.type}"`
  const value = valueMisfit(type, attrs, `"${record.type}"`)
  if (value) return value
  if (Array.isArray(record.content)) {
    for (const child of record.content) {
      const misfit = pmJsonMisfit(child, schema)
      if (misfit) return misfit
    }
  }
  return null
}

function knownAttrs(
  stored: Record<string, unknown>,
  spec: Record<string, { default?: unknown }> | undefined,
): Record<string, unknown> {
  if (!spec) return {}
  const result: Record<string, unknown> = {}
  for (const [name, attrSpec] of Object.entries(spec)) {
    if (Object.hasOwn(stored, name)) result[name] = stored[name]
    else if ('default' in attrSpec) result[name] = attrSpec.default
  }
  return result
}

function lenientChildrenFromRawXml(
  nodes: readonly RawXmlNode[],
  schema: Schema,
): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = []
  for (const child of nodes) {
    if (child.kind === 'text') {
      for (const delta of child.deltas) {
        if (!delta.isString || !delta.text) continue
        const marks: Array<{ type: string; attrs?: Record<string, unknown> }> =
          []
        for (const [attribute, value] of Object.entries(delta.attrs ?? {})) {
          const name = markName(attribute)
          const markType = schema.marks[name]
          if (!markType) continue
          const attrs = knownAttrs(
            value && typeof value === 'object'
              ? (value as Record<string, unknown>)
              : {},
            markType.spec.attrs,
          )
          marks.push(
            Object.keys(attrs).length > 0
              ? { type: name, attrs }
              : { type: name },
          )
        }
        out.push(
          marks.length > 0
            ? { type: 'text', text: delta.text, marks }
            : { type: 'text', text: delta.text },
        )
      }
      continue
    }
    if (child.kind !== 'element') continue
    const nodeType = schema.nodes[child.tag]
    if (!nodeType) continue
    const attrs = knownAttrs(child.attrs, nodeType.spec.attrs)
    const content = lenientChildrenFromRawXml(child.children, schema)
    const node: Record<string, unknown> = { type: child.tag }
    if (Object.keys(attrs).length > 0) node.attrs = attrs
    if (content.length > 0) node.content = content
    out.push(node)
  }
  return out
}

export function lenientPmDocFromRawXml(
  nodes: readonly RawXmlNode[],
  schema: Schema,
): Record<string, unknown> {
  const content = lenientChildrenFromRawXml(nodes, schema)
  if (content.length > 0) {
    try {
      return schema.nodeFromJSON({ type: 'doc', content }).toJSON() as Record<
        string,
        unknown
      >
    } catch {}
  }
  const empty = schema.topNodeType.createAndFill()
  return (empty ? empty.toJSON() : { type: 'doc' }) as Record<string, unknown>
}
