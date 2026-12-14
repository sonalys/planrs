import type { Attrs, MarkType, NodeType, Schema } from '@tiptap/pm/model'
import * as Y from 'yjs'
import { strictAttributes } from './formatConstraints'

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

function textMisfit(text: Y.XmlText, schema: Schema): string | null {
  for (const delta of text.toDelta() as {
    insert: unknown
    attributes?: Record<string, unknown>
  }[]) {
    if (typeof delta.insert !== 'string') return 'an embed in text'
    for (const [attribute, value] of Object.entries(delta.attributes ?? {})) {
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

function elementMisfit(element: Y.XmlElement, schema: Schema): string | null {
  const type = schema.nodes[element.nodeName]
  if (!type) return `unknown node "${element.nodeName}"`
  const attributes = element.getAttributes()
  const extra = unknownAttribute(attributes, type.spec.attrs)
  if (extra) return `unknown attribute "${extra}" on "${element.nodeName}"`
  const value = valueMisfit(type, attributes, `"${element.nodeName}"`)
  if (value) return value
  for (const child of element.toArray()) {
    const misfit =
      child instanceof Y.XmlElement
        ? elementMisfit(child, schema)
        : child instanceof Y.XmlText
          ? textMisfit(child, schema)
          : `unknown content in "${element.nodeName}"`
    if (misfit) return misfit
  }
  return null
}

export function richTextMisfit(
  type: Y.XmlFragment | Y.XmlText,
  schema: Schema,
): string | null {
  if (type instanceof Y.XmlText) return textMisfit(type, schema)
  if (type instanceof Y.XmlElement) return elementMisfit(type, schema)
  return richTextContentMisfit(type, schema)
}

export function richTextContentMisfit(
  unit: Y.XmlFragment,
  schema: Schema,
): string | null {
  for (const child of unit.toArray()) {
    if (!(child instanceof Y.XmlElement)) return 'content outside a block'
    const misfit = elementMisfit(child, schema)
    if (misfit) return misfit
  }
  return null
}
