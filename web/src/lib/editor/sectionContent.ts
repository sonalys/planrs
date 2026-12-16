import type { JSONContent } from '@tiptap/core'
import * as Y from 'yjs'
import type { WasmCrdtDocument } from '@/lib/api/wasm'
import type { PageSectionEntry, SectionContent } from '@/lib/models/types'
import { headingLevel as storedHeadingLevel } from './formatConstraints'
import { normalizeRichText } from './richText'
import {
  HEADING_LEVEL_ATTR,
  HEADING_NODE,
  PARAGRAPH_NODE,
  SECTION_NODE,
} from './storedNames'

type HeadingLevel = 1 | 2 | 3 | 4 | 5 | 6

export type { SectionContent }

function recordHeadingLevel(value: unknown): HeadingLevel | null {
  const level = Number(value)
  return Number.isInteger(level) && level >= 1 && level <= 6
    ? (level as HeadingLevel)
    : null
}

function flowSection(body: Y.XmlFragment, id: string): Y.XmlElement | null {
  for (const node of body.toArray()) {
    if (
      node instanceof Y.XmlElement &&
      node.nodeName === SECTION_NODE &&
      node.getAttribute('id') === id
    ) {
      return node
    }
  }
  return null
}

function plainText(node: Y.XmlElement | Y.XmlText | Y.XmlHook): string {
  if (node instanceof Y.XmlText) {
    return (node.toDelta() as Array<{ insert?: unknown }>)
      .map((op) => (typeof op.insert === 'string' ? op.insert : ''))
      .join('')
  }
  if (node instanceof Y.XmlElement) {
    return node.toArray().map(plainText).join('')
  }
  return ''
}

const HASHED_MARK_NAME = /(.*)(--[a-zA-Z0-9+/=]{8})$/

function yAttrToMarkName(attrName: string): string {
  return HASHED_MARK_NAME.exec(attrName)?.[1] ?? attrName
}

function serializeXmlItem(
  item: Y.XmlElement | Y.XmlText | Y.XmlHook,
): JSONContent | JSONContent[] | null {
  if (item instanceof Y.XmlText) {
    const delta = item.toDelta() as Array<{
      insert?: unknown
      attributes?: Record<string, Record<string, unknown>>
    }>
    const nodes: JSONContent[] = []
    for (const part of delta) {
      if (typeof part.insert !== 'string') continue
      const node: JSONContent = { type: 'text', text: part.insert }
      if (part.attributes) {
        node.marks = Object.keys(part.attributes).map((rawType) => {
          const attrs = part.attributes?.[rawType]
          const mark: { type: string; attrs?: Record<string, unknown> } = {
            type: yAttrToMarkName(rawType),
          }
          if (attrs && Object.keys(attrs).length > 0) mark.attrs = attrs
          return mark
        })
      }
      nodes.push(node)
    }
    return nodes
  }
  if (item instanceof Y.XmlElement) {
    const node: JSONContent = { type: item.nodeName }
    const attrs = item.getAttributes()
    if (Object.keys(attrs).length > 0) node.attrs = attrs
    const children = item.toArray()
    if (children.length > 0) {
      const content: JSONContent[] = []
      for (const child of children) {
        const serialized = serializeXmlItem(child)
        if (Array.isArray(serialized)) content.push(...serialized)
        else if (serialized) content.push(serialized)
      }
      if (content.length > 0) node.content = content
    }
    return node
  }
  return null
}

function textDocument(section: Y.XmlElement): JSONContent {
  const content: JSONContent[] = []
  try {
    for (const item of section.toArray()) {
      const serialized = serializeXmlItem(item)
      if (Array.isArray(serialized)) content.push(...serialized)
      else if (serialized) content.push(serialized)
    }
  } catch {
    content.length = 0
  }
  return {
    type: 'doc',
    content: content.length > 0 ? content : [{ type: PARAGRAPH_NODE }],
  }
}

function storedSectionContent(
  block: PageSectionEntry | undefined,
): SectionContent | null {
  if (block?.type === 'heading') {
    return {
      kind: 'heading',
      level: recordHeadingLevel(block.level) ?? 2,
      text: block.value ?? '',
    }
  }
  if (block?.type === 'text') {
    return { kind: 'text', doc: normalizeRichText(block.value ?? '') }
  }
  return null
}

export function sectionContent(
  body: Y.XmlFragment,
  id: string,
  blocks: readonly PageSectionEntry[] = [],
): SectionContent | null {
  const stored = () =>
    storedSectionContent(blocks.find((block) => block.id === id))
  if (body.length === 0) return stored()
  const section = flowSection(body, id)
  if (!section) return stored()
  if (section.getAttribute('kind') === 'heading') {
    const children = section.toArray()
    const first = children[0]
    return {
      kind: 'heading',
      level: storedHeadingLevel(
        first instanceof Y.XmlElement && first.nodeName === HEADING_NODE
          ? first.getAttribute(HEADING_LEVEL_ATTR)
          : undefined,
      ) as HeadingLevel,
      text: children.map(plainText).join(' '),
    }
  }
  return { kind: 'text', doc: textDocument(section) }
}

export function sectionContentFromCrdt(
  crdt: WasmCrdtDocument,
  id: string,
  blocks: readonly PageSectionEntry[] = [],
): SectionContent | null {
  try {
    const raw = crdt.bodySectionContent(id)
    if (raw && raw !== 'null') {
      return JSON.parse(raw) as SectionContent
    }
  } catch {}
  return storedSectionContent(blocks.find((block) => block.id === id))
}
