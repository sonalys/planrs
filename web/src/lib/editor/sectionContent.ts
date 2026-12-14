import type { JSONContent } from '@tiptap/core'
import { yXmlFragmentToProsemirrorJSON } from '@tiptap/y-tiptap'
import * as Y from 'yjs'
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

function textDocument(section: Y.XmlElement): JSONContent {
  let content: JSONContent[] = []
  try {
    content = yXmlFragmentToProsemirrorJSON(
      section,
    ).content.flat() as JSONContent[]
  } catch {
    content = []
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
