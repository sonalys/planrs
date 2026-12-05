import type { JSONContent } from '@tiptap/core'
import { yXmlFragmentToProsemirrorJSON } from '@tiptap/y-tiptap'
import * as Y from 'yjs'
import type { PageSectionEntry } from '@/lib/models/types'
import { normalizeRichText } from './richText'
import { PARAGRAPH_NODE, SECTION_NODE } from './storedNames'

type HeadingLevel = 1 | 2 | 3

/**
 * What one text or heading block of a page holds, read from the page's text
 * so it can be shown elsewhere (FR-SECTION-077).
 */
export type SectionContent =
  | {
      kind: 'text'
      /**
       * A ProseMirror document whose blocks are the section's own blocks.
       * A string is the block's stored HTML instead: the page's text has
       * never been opened in an editor, so only `page_blocks` holds it.
       */
      doc: JSONContent | string
    }
  | { kind: 'heading'; level: HeadingLevel; text: string }

function headingLevel(value: unknown): HeadingLevel | null {
  const level = Number(value)
  return level === 1 || level === 2 || level === 3 ? level : null
}

/** The top-level text or heading section with `id` in a page's text. */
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

/** The characters of a node, without the tags its marks are written as. */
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
    // A section's children are blocks, so none of them is a bare text run;
    // flattening only keeps a malformed one from nesting an array.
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

/** A text or heading block as `page_blocks` stored it. */
function storedSectionContent(
  block: PageSectionEntry | undefined,
): SectionContent | null {
  if (block?.type === 'heading') {
    return {
      kind: 'heading',
      level: headingLevel(block.level) ?? 2,
      text: block.value ?? '',
    }
  }
  if (block?.type === 'text') {
    return { kind: 'text', doc: normalizeRichText(block.value ?? '') }
  }
  return null
}

/**
 * The content of the text or heading block `id`, read from the page's text
 * (`body`, the `PAGE_BODY_ROOT` fragment, DR-0019).
 *
 * `page_blocks` is not rewritten when text is edited, so the fragment is what
 * the block holds now. A page whose text has never been opened in an editor
 * has an empty fragment; its `blocks` are the only copy then, as they are for
 * a block the fragment does not hold yet.
 *
 * Null when the page has no text or heading block with that id.
 */
export function sectionContent(
  body: Y.XmlFragment,
  id: string,
  blocks: readonly PageSectionEntry[] = [],
): SectionContent | null {
  const stored = () =>
    storedSectionContent(blocks.find((block) => block.id === id))
  if (body.length === 0) return stored()
  const section = flowSection(body, id)
  // A block the text does not hold yet (its structure has not reached the
  // fragment) shows what the block list stores for it.
  if (!section) return stored()
  if (section.getAttribute('kind') === 'heading') {
    const children = section.toArray()
    const first = children[0]
    return {
      kind: 'heading',
      level:
        headingLevel(
          first instanceof Y.XmlElement
            ? first.getAttribute('level')
            : undefined,
        ) ??
        headingLevel(section.getAttribute('level')) ??
        2,
      text: children.map(plainText).join(' '),
    }
  }
  return { kind: 'text', doc: textDocument(section) }
}
