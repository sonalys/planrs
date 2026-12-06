import type { Schema } from '@tiptap/pm/model'
import * as Y from 'yjs'

/**
 * FR-EDITOR-048: whether shared rich text holds something the editor's
 * schema cannot represent. The Yjs binding reports an unknown node or mark
 * by itself, but ProseMirror silently drops an attribute it does not know,
 * and the binding would then remove it from the shared document the next
 * time it writes that node. The editor checks the text against its schema
 * before binding and on every change, and stops writing when it does not fit.
 */

/** y-prosemirror keys a mark that can repeat as `<name>--<hash>`. */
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
      }
    }
  }
  return null
}

function elementMisfit(element: Y.XmlElement, schema: Schema): string | null {
  const type = schema.nodes[element.nodeName]
  if (!type) return `unknown node "${element.nodeName}"`
  const extra = unknownAttribute(element.getAttributes(), type.spec.attrs)
  if (extra) return `unknown attribute "${extra}" on "${element.nodeName}"`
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

/**
 * Why a rich-text root, or one element or text in it, holds content the
 * schema cannot represent; null when everything fits.
 */
export function richTextMisfit(
  type: Y.XmlFragment | Y.XmlText,
  schema: Schema,
): string | null {
  if (type instanceof Y.XmlText) return textMisfit(type, schema)
  if (type instanceof Y.XmlElement) return elementMisfit(type, schema)
  return richTextContentMisfit(type, schema)
}

/**
 * Why what a bound unit holds (a root, or an element bound in place of one:
 * a label's `doc`, DR-0068 5d-1) is content the schema cannot represent;
 * the unit itself is not checked, its name being no node of the schema.
 */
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
