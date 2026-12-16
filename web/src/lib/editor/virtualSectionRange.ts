import type { Extensions } from '@tiptap/core'
import {
  DOMSerializer,
  type Node as ProseMirrorNode,
  type Schema,
  Slice,
} from '@tiptap/pm/model'
import { Selection, TextSelection, type Transaction } from '@tiptap/pm/state'
import { parseHtmlWithSchema, schemaForExtensions } from './editorSchema'
import { headingLevel as storedHeadingLevel } from './formatConstraints'
import {
  BREAK_NODE,
  HEADING_LEVEL_ATTR,
  HEADING_NODE,
  PARAGRAPH_NODE,
  SECTION_NODE,
  WIDGET_NODE,
} from './storedNames'

type FlowSectionKind = 'text' | 'heading' | 'widget'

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
  | 'recurring'
  | (string & {})

export function widgetKind(kind: unknown): WidgetSectionKind {
  return typeof kind === 'string' && kind !== '' ? kind : 'unknown'
}

function sectionText(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function recordHeadingLevel(level: unknown): number {
  return typeof level === 'number' &&
    Number.isInteger(level) &&
    level >= 1 &&
    level <= 6
    ? level
    : 2
}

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

  widget?: WidgetSectionKind
}

export interface SerializedFlowSection {
  id: string
  type: FlowSectionKind

  value: string
  level?: number
  widget?: WidgetSectionKind
}

export interface FlowSectionStructure {
  id: string
  type: FlowSectionKind
  level?: number
  widget?: WidgetSectionKind
  node: ProseMirrorNode
}

export function flowSectionStructure(
  doc: ProseMirrorNode,
): FlowSectionStructure[] {
  const sections: FlowSectionStructure[] = []
  doc.forEach((section) => {
    if (section.type.name === WIDGET_NODE) {
      const id = String(section.attrs.id ?? '')
      if (id === '') return
      sections.push({
        id,
        type: 'widget',
        widget: widgetKind(section.attrs.kind),
        node: section,
      })
      return
    }
    if (section.type.name !== SECTION_NODE) return
    const id = String(section.attrs.id ?? '')
    if (id === '') return
    if (section.attrs.kind === 'heading') {
      sections.push({
        id,
        type: 'heading',
        level: sectionHeadingLevel(section),
        node: section,
      })
      return
    }
    sections.push({
      id,
      type: 'text',
      node: section,
    })
  })
  return sections
}

export function isPmFlowSectionEmpty(section: ProseMirrorNode): boolean {
  if (section.type.name === WIDGET_NODE) return false
  if (section.attrs.kind === 'heading') {
    return section.textBetween(0, section.content.size, ' ').trim() === ''
  }
  let empty = true
  section.descendants((node) => {
    if (!empty) return false
    if (node.isText) {
      if ((node.text ?? '').trim() !== '') empty = false
      return false
    }
    if (node.isLeaf) {
      if (node.type.name !== BREAK_NODE) empty = false
      return false
    }
    return true
  })
  return empty
}

function textSectionContent(
  value: string,
  schema: Schema,
  htmlParser?: globalThis.DOMParser,
): unknown[] {
  if (value.trim() === '') return [{ type: PARAGRAPH_NODE }]
  try {
    const doc = parseHtmlWithSchema(value, schema, htmlParser).toJSON() as {
      content?: unknown[]
    }
    return doc.content && doc.content.length > 0
      ? doc.content
      : [{ type: PARAGRAPH_NODE }]
  } catch {
    return [{ type: PARAGRAPH_NODE }]
  }
}

export function flowDocumentJSON(
  sections: readonly FlowSectionInput[],
  extensions: Extensions,
): Record<string, unknown> {
  let schema: Schema | null = null
  let htmlParser: globalThis.DOMParser | undefined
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
      if (value.trim() === '') {
        return {
          type: SECTION_NODE,
          attrs: { id: section.id, kind: 'text' },
          content: [{ type: PARAGRAPH_NODE }],
        }
      }
      if (!schema) {
        schema = schemaForExtensions(extensions)
        if (typeof window !== 'undefined') {
          htmlParser = new window.DOMParser()
        }
      }
      return {
        type: SECTION_NODE,
        attrs: { id: section.id, kind: 'text' },
        content: textSectionContent(value, schema, htmlParser),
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
  from: number

  to: number

  contentFrom: number

  contentTo: number

  atom: boolean
}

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
  covered: string[]

  widgets?: string[]

  placeholder?: string
}

export interface PageRangeSection {
  id: string

  html: string

  widget?: WidgetSectionKind
}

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
  if (to > headStart.from) transaction.delete(headStart.from, to)
  if (from < tailEnd.to) transaction.delete(from, tailEnd.to)
  if (text !== '') transaction.insertText(text, from)
  transaction.setSelection(
    TextSelection.create(transaction.doc, from + text.length),
  )
  return { covered }
}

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
  if (outside === 0) {
    const flowSection = doc.type.schema.nodes[SECTION_NODE]
    const paragraph = doc.type.schema.nodes[PARAGRAPH_NODE]
    if (!newSectionId || !flowSection || !paragraph) return null
    const placeholder = newSectionId()
    transaction.insert(
      0,
      flowSection.create({ id: placeholder, kind: 'text' }, paragraph.create()),
    )
    const caret = Selection.findFrom(transaction.doc.resolve(1), 1, true)
    if (caret) transaction.setSelection(caret)
    return { covered, widgets, placeholder }
  }
  for (const trim of trims.reverse()) transaction.delete(trim.from, trim.to)
  if (from <= transaction.doc.content.size) {
    const $from = transaction.doc.resolve(from)
    if ($from.parent.inlineContent) {
      transaction.setSelection(TextSelection.create(transaction.doc, from))
    }
  }
  return { covered, widgets }
}
