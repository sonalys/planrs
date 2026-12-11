import type { Extensions } from '@tiptap/core'
import { generateJSON } from '@tiptap/html'
import {
  DOMSerializer,
  type Node as ProseMirrorNode,
  Slice,
} from '@tiptap/pm/model'
import { Selection, TextSelection, type Transaction } from '@tiptap/pm/state'
import { headingLevel as storedHeadingLevel } from './formatConstraints'
import {
  HEADING_LEVEL_ATTR,
  HEADING_NODE,
  PARAGRAPH_NODE,
  SECTION_NODE,
  WIDGET_NODE,
} from './storedNames'

type FlowSectionKind = 'text' | 'heading' | 'widget'

/**
 * Opaque page section kinds rendered as atom nodes in the page document. A
 * block of a type the app does not know is an opaque section of its own kind:
 * it is kept, moved, and removed like the others, and drawn as a placeholder
 * (FR-SECTION-118).
 */
type WidgetSectionKind =
  | 'checklist'
  | 'table'
  | 'view'
  | 'canvas'
  | 'image'
  | 'link'
  | 'poll'
  | 'map'
  | 'file'
  | 'math'
  | 'embed'
  | 'comments'
  | (string & {})

/**
 * The kind a widget node holds; another kind than the known ones stays apart.
 * A type that is no text, or empty, is the kind `unknown`, never empty, so a
 * widget is always told from a text section.
 */
export function widgetKind(kind: unknown): WidgetSectionKind {
  return typeof kind === 'string' && kind !== '' ? kind : 'unknown'
}

/** A stored value of another type reads as no text (FR-SECTION-120). */
function sectionText(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

/**
 * A heading block's level as its record stores it (`page_blocks`, until
 * DR-0068 package 8): another type, or out of range, reads as 2, the level
 * a heading block is made with.
 */
function recordHeadingLevel(level: unknown): number {
  return typeof level === 'number' &&
    Number.isInteger(level) &&
    level >= 1 &&
    level <= 6
    ? level
    : 2
}

/**
 * The level of a heading section: its `h`'s (DR-0068 (d)); the section
 * itself holds none. A section whose first block is no heading reads as 1,
 * the format's default.
 */
export function sectionHeadingLevel(section: ProseMirrorNode): number {
  const heading = section.firstChild
  return heading?.type.name === HEADING_NODE
    ? storedHeadingLevel(heading.attrs[HEADING_LEVEL_ATTR])
    : 1
}

export interface FlowSectionInput {
  id: string
  type: FlowSectionKind
  value?: string
  level?: number
  /** Present when `type` is `widget`; names the opaque Svelte block. */
  widget?: WidgetSectionKind
}

export interface SerializedFlowSection {
  id: string
  type: FlowSectionKind
  /** Text sections use HTML; heading sections use plain text; widgets use ''. */
  value: string
  level?: number
  widget?: WidgetSectionKind
}

function textSectionContent(value: string, extensions: Extensions): unknown[] {
  if (value.trim() === '') return [{ type: PARAGRAPH_NODE }]
  try {
    const doc = generateJSON(value, extensions) as {
      content?: unknown[]
    }
    return doc.content && doc.content.length > 0
      ? doc.content
      : [{ type: PARAGRAPH_NODE }]
  } catch {
    return [{ type: PARAGRAPH_NODE }]
  }
}

/** Build the JSON doc for one flow run. */
export function flowDocumentJSON(
  sections: readonly FlowSectionInput[],
  extensions: Extensions,
): Record<string, unknown> {
  return {
    type: 'doc',
    content: sections.map((section) => {
      if (section.type === 'widget') {
        return {
          type: WIDGET_NODE,
          attrs: {
            id: section.id,
            kind: widgetKind(section.widget),
          },
        }
      }
      // The section's value and level come from a stored block another
      // writer may have filled with any type: read them as their kind's zero.
      const value = sectionText(section.value)
      if (section.type === 'heading') {
        return {
          type: SECTION_NODE,
          attrs: { id: section.id, kind: 'heading' },
          content: [
            {
              type: HEADING_NODE,
              attrs: {
                [HEADING_LEVEL_ATTR]: recordHeadingLevel(section.level),
              },
              ...(value.trim() === ''
                ? {}
                : {
                    content: [{ type: 'text', text: value }],
                  }),
            },
          ],
        }
      }
      return {
        type: SECTION_NODE,
        attrs: { id: section.id, kind: 'text' },
        content: textSectionContent(value, extensions),
      }
    }),
  }
}

function headingValue(section: ProseMirrorNode): {
  value: string
  level: number
} {
  return {
    value: section.textBetween(0, section.content.size, ' '),
    level: sectionHeadingLevel(section),
  }
}

/** Serialize one editor doc back to the per-section values the app saves. */
export function serializeFlowSections(
  doc: ProseMirrorNode,
): SerializedFlowSection[] {
  const serializer = DOMSerializer.fromSchema(doc.type.schema)
  const sections: SerializedFlowSection[] = []
  doc.forEach((section) => {
    if (section.type.name === WIDGET_NODE) {
      const id = String(section.attrs.id ?? '')
      if (id === '') return
      const kind = section.attrs.kind
      sections.push({
        id,
        type: 'widget',
        value: '',
        widget: widgetKind(kind),
      })
      return
    }
    if (section.type.name !== SECTION_NODE) return
    const id = String(section.attrs.id ?? '')
    if (id === '') return
    if (section.attrs.kind === 'heading') {
      const heading = headingValue(section)
      sections.push({
        id,
        type: 'heading',
        value: heading.value,
        level: heading.level,
      })
      return
    }
    const host = document.createElement('div')
    host.appendChild(serializer.serializeFragment(section.content))
    sections.push({ id, type: 'text', value: host.innerHTML })
  })
  return sections
}

/** Resolve the virtual section that owns a ProseMirror position. */
export function sectionIdAt(
  doc: ProseMirrorNode,
  position: number,
): string | null {
  return sectionAt(doc, position)?.id ?? null
}

interface FlowSectionAt {
  id: string
  kind: FlowSectionKind
}

/** Resolve the virtual section and its kind at a ProseMirror position. */
export function sectionAt(
  doc: ProseMirrorNode,
  position: number,
): FlowSectionAt | null {
  let found: FlowSectionAt | null = null
  doc.forEach((section, offset) => {
    if (section.type.name === WIDGET_NODE) {
      if (offset <= position) {
        found = { id: String(section.attrs.id ?? ''), kind: 'widget' }
      }
      return
    }
    if (section.type.name !== SECTION_NODE) return
    if (offset <= position) {
      found = {
        id: String(section.attrs.id ?? ''),
        kind: section.attrs.kind === 'heading' ? 'heading' : 'text',
      }
    }
  })
  return found
}

interface SectionRange {
  /** Position before the section node. */
  from: number
  /** Position after the section node. */
  to: number
  /** First selectable position inside the section. */
  contentFrom: number
  /** Last selectable position inside the section. */
  contentTo: number
  /** Opaque atom section: it has no editable content of its own. */
  atom: boolean
}

/** Locate a section node by id. */
export function sectionRange(
  doc: ProseMirrorNode,
  id: string,
): SectionRange | null {
  let found: SectionRange | null = null
  doc.forEach((section, offset) => {
    if (found) return
    const isWidget = section.type.name === WIDGET_NODE
    if (!isWidget && section.type.name !== SECTION_NODE) return
    if (String(section.attrs.id ?? '') !== id) return
    found = {
      from: offset,
      to: offset + section.nodeSize,
      contentFrom: isWidget ? offset : offset + 1,
      contentTo: isWidget ? offset + 1 : offset + section.nodeSize - 1,
      atom: isWidget,
    }
  })
  return found
}

interface CrossSectionReplace {
  /** Text and heading sections wholly inside the range, in page order. */
  covered: string[]
  /** Opaque widget sections wholly inside the range, in page order. */
  widgets?: string[]
  /**
   * Set when the range covered every block of the page: the id of the empty
   * text section the transaction added in their place.
   */
  placeholder?: string
}

/** One block of the page inside a range of the page document. */
export interface PageRangeSection {
  id: string
  /** Rich-text HTML of the selected part of a text or heading section. */
  html: string
  /** Set for an opaque section, which is listed only when wholly covered. */
  widget?: WidgetSectionKind
}

/**
 * What a selection in one block of the page holds, as content: the form it
 * is copied in.
 *
 * A slice cut out of the page document carries the block around it as an
 * open node. The block is where the content was, not part of it: left in,
 * a paste takes the block for the thing to keep, and a copied heading ends
 * up as plain text in the paragraph that holds the caret. A block the
 * selection only touches at an edge holds nothing of it and is left out
 * (FR-SECTION-057).
 *
 * FR-EDITOR-043: a heading, or the selected part of one, is copied as a
 * heading of its own, so a paste makes a heading of it and not a run of text.
 *
 * A slice that reaches into more than one block is returned as it is; such a
 * copy also carries the page's own format, which a paste uses first.
 */
export function sliceWithinSection(slice: Slice): Slice {
  const sections: ProseMirrorNode[] = []
  slice.content.forEach((node) => {
    sections.push(node)
  })
  if (
    sections.length === 0 ||
    sections.some((node) => node.type.name !== SECTION_NODE)
  ) {
    return slice
  }
  const holdsContent = (section: ProseMirrorNode | undefined): boolean =>
    section !== undefined && hasContent(section, 0, section.content.size)
  let { openStart, openEnd } = slice
  if (sections.length > 1 && openStart > 0 && !holdsContent(sections[0])) {
    sections.shift()
    openStart = 0
  }
  if (sections.length > 1 && openEnd > 0 && !holdsContent(sections.at(-1))) {
    sections.pop()
    openEnd = 0
  }
  const section = sections.length === 1 ? sections[0] : undefined
  if (!section) return slice
  const only =
    section.content.childCount === 1 ? section.content.firstChild : null
  if (only?.type.name === HEADING_NODE) return new Slice(section.content, 0, 0)
  return new Slice(
    section.content,
    Math.max(openStart - 1, 0),
    Math.max(openEnd - 1, 0),
  )
}

/**
 * Whether anything lies between two positions: text, a reference, a line
 * break, a rule. The blocks that only wrap such content do not count.
 */
function hasContent(
  parent: ProseMirrorNode,
  from: number,
  to: number,
): boolean {
  if (from >= to) return false
  let found = false
  parent.nodesBetween(from, to, (node) => {
    if (node.isLeaf) found = true
    return !found
  })
  return found
}

/**
 * The blocks a range of the page document covers, in page order.
 *
 * A text or heading section contributes the part of its content inside the
 * range; a section the range only touches at an edge, so that nothing of its
 * content is inside, contributes nothing. An opaque widget is listed only when
 * it lies wholly inside the range, since the page document holds none of its
 * content.
 */
export function pageRangeSections(
  doc: ProseMirrorNode,
  from: number,
  to: number,
): PageRangeSection[] {
  if (from < 0 || to > doc.content.size || from >= to) return []
  const serializer = DOMSerializer.fromSchema(doc.type.schema)
  const sections: PageRangeSection[] = []
  doc.forEach((section, offset) => {
    const end = offset + section.nodeSize
    if (end <= from || offset >= to) return
    const id = String(section.attrs.id ?? '')
    if (id === '') return
    if (section.type.name === WIDGET_NODE) {
      if (offset < from || end > to) return
      const kind = section.attrs.kind
      sections.push({
        id,
        html: '',
        widget: widgetKind(kind),
      })
      return
    }
    if (section.type.name !== SECTION_NODE) return
    const whole = offset >= from && end <= to
    const start = Math.max(from, offset + 1)
    const stop = Math.min(to, end - 1)
    // A section the range merely reaches the edge of holds nothing selected:
    // the range ends before its first character or starts after its last. A
    // wholly covered one is kept even when it is an empty paragraph.
    if (!whole && !hasContent(doc, start, stop)) return
    const host = document.createElement('div')
    host.appendChild(
      serializer.serializeFragment(
        whole ? section.content : doc.slice(start, stop).content,
      ),
    )
    sections.push({ id, html: host.innerHTML })
  })
  return sections
}

/**
 * Replace a range that starts in one text or heading section and ends in a
 * later one, without changing the section list.
 *
 * Every section is also a `page_blocks` entry, so the section guard rejects a
 * plain replace over such a range: it would merge the last section into the
 * first. This instead trims the selected tail of the first section and the
 * selected head of the last one, so both keep their identity, and reports the
 * sections in between for the app to remove through its own section path.
 *
 * Returns null, leaving the transaction untouched, when the range stays in one
 * section, an endpoint is outside text, or the range covers an opaque widget.
 */
export function replaceAcrossSections(
  transaction: Transaction,
  from: number,
  to: number,
  text = '',
): CrossSectionReplace | null {
  const doc = transaction.doc
  if (from < 0 || to > doc.content.size || from >= to) return null
  const $from = doc.resolve(from)
  const $to = doc.resolve(to)
  if (!$from.parent.inlineContent || !$to.parent.inlineContent) return null
  const first = $from.index(0)
  const last = $to.index(0)
  if (first >= last) return null
  const covered: string[] = []
  for (let index = first; index <= last; index += 1) {
    const section = doc.child(index)
    if (section.type.name !== SECTION_NODE) return null
    if (index > first && index < last) {
      covered.push(String(section.attrs.id ?? ''))
    }
  }
  const tailEnd = Selection.findFrom(doc.resolve($from.end(1)), -1, true)
  const headStart = Selection.findFrom(doc.resolve($to.start(1)), 1, true)
  if (!tailEnd || !headStart) return null
  // Trim the later section first so the earlier positions stay valid.
  if (to > headStart.from) transaction.delete(headStart.from, to)
  if (from < tailEnd.to) transaction.delete(from, tailEnd.to)
  if (text !== '') transaction.insertText(text, from)
  transaction.setSelection(
    TextSelection.create(transaction.doc, from + text.length),
  )
  return { covered }
}

/**
 * Delete the page text inside a range that may also cover, start in, or end in
 * opaque widget sections, without changing the section list.
 *
 * Widgets own their content, so the transaction never changes one. A text or
 * heading section that holds an endpoint of the range is trimmed and survives;
 * one that lies wholly between the endpoints is reported for the app to
 * remove, and so is a widget the range wholly covers.
 *
 * A range that covers the whole page needs `newSectionId`: the transaction
 * then only adds one empty text section, named in the result, and every
 * original block is reported as covered.
 *
 * Returns null, leaving the transaction untouched, when the range holds no
 * page text and covers no widget.
 */
export function deleteTextAcrossSections(
  transaction: Transaction,
  from: number,
  to: number,
  newSectionId?: () => string,
): CrossSectionReplace | null {
  const doc = transaction.doc
  if (from < 0 || to > doc.content.size || from >= to) return null
  const covered: string[] = []
  const widgets: string[] = []
  const trims: Array<{ from: number; to: number }> = []
  let outside = 0
  doc.forEach((section, offset) => {
    const end = offset + section.nodeSize
    const isWidget = section.type.name === WIDGET_NODE
    const isText = section.type.name === SECTION_NODE
    if (end <= from || offset >= to) {
      if (isWidget || isText) outside += 1
      return
    }
    if (isWidget) {
      if (offset >= from && end <= to) {
        widgets.push(String(section.attrs.id ?? ''))
      } else {
        outside += 1
      }
      return
    }
    if (!isText) return
    const first = Selection.findFrom(doc.resolve(offset + 1), 1, true)
    const last = Selection.findFrom(doc.resolve(end - 1), -1, true)
    if (!first || !last) {
      outside += 1
      return
    }
    const holdsEndpoint =
      (from > offset && from < end) || (to > offset && to < end)
    if (!holdsEndpoint) {
      covered.push(String(section.attrs.id ?? ''))
      return
    }
    outside += 1
    const trimFrom = Math.max(from, first.from)
    const trimTo = Math.min(to, last.to)
    if (trimFrom < trimTo) trims.push({ from: trimFrom, to: trimTo })
  })
  if (trims.length === 0 && covered.length === 0 && widgets.length === 0) {
    return null
  }
  // A page never has zero blocks. When the range covers every one of them, a
  // new empty text section takes their place and holds the caret. Every
  // original block is reported, so the app restores each one with its own
  // content and nothing depends on this editor's history for it.
  if (outside === 0) {
    const flowSection = doc.type.schema.nodes[SECTION_NODE]
    const paragraph = doc.type.schema.nodes[PARAGRAPH_NODE]
    if (!newSectionId || !flowSection || !paragraph) return null
    const placeholder = newSectionId()
    transaction.insert(
      0,
      flowSection.create(
        { id: placeholder, kind: 'text' },
        paragraph.create(),
      ),
    )
    const caret = Selection.findFrom(transaction.doc.resolve(1), 1, true)
    if (caret) transaction.setSelection(caret)
    return { covered, widgets, placeholder }
  }
  // Trim later sections first so the earlier positions stay valid.
  for (const trim of trims.reverse()) transaction.delete(trim.from, trim.to)
  if (from <= transaction.doc.content.size) {
    const $from = transaction.doc.resolve(from)
    if ($from.parent.inlineContent) {
      transaction.setSelection(TextSelection.create(transaction.doc, from))
    }
  }
  return { covered, widgets }
}
