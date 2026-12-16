import type { JSONContent } from '@tiptap/core'
import {
  isWasmLoaded,
  parseRichText,
  richTextFromPm,
  richTextPlain,
  richTextToPm,
  serializeRichText,
} from '@/lib/api/wasm'
import type { CoreBlock } from '@/lib/models/types'
import {
  type ChecklistClipboardEntry,
  clipboardEntryBlocks,
  newChecklistEntryBlocks,
} from './checklistClipboard'
import { storedColor, withoutForbidden } from './formatConstraints'
import { normalizeRichText, richTextToPlainText } from './richText'
import {
  BOLD_MARK,
  BREAK_NODE,
  CODE_MARK,
  COLOR_MARK,
  COLOR_VALUE_ATTR,
  ITALIC_MARK,
  LINK_MARK,
  MENTION_NODE,
  MENTION_USER_ATTR,
  PARAGRAPH_NODE,
  REF_DOC_ATTR,
  REF_NODE,
  REF_PATH_ATTR,
  REF_PROPERTY_ATTR,
  REF_SECTION_ATTR,
  STRIKE_MARK,
  UNDERLINE_MARK,
} from './storedNames'

const ALLOWED_LINK_URI = /^(https?:|mailto:|tel:|sms:|ftp:|ftps:|#|\/)/i
const BLOCK_TAGS = new Set([
  'P',
  'DIV',
  'LI',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'BLOCKQUOTE',
  'PRE',
])

type PmMark = { type: string; attrs?: Record<string, unknown> }

function escapeHtmlText(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

function escapeAttr(value: string): string {
  return escapeHtmlText(value)
}

function renderPmNodeToHtml(node: JSONContent): string {
  if (node.type === 'doc') {
    return (node.content ?? []).map(renderPmNodeToHtml).join('')
  }
  if (node.type === PARAGRAPH_NODE) {
    return `<p>${(node.content ?? []).map(renderPmNodeToHtml).join('')}</p>`
  }
  if (node.type === BREAK_NODE) {
    return '<br>'
  }
  if (node.type === MENTION_NODE) {
    const attrs = (node.attrs ?? {}) as Record<string, unknown>
    const rawUser =
      typeof attrs[MENTION_USER_ATTR] === 'string'
        ? attrs[MENTION_USER_ATTR]
        : ''
    const label = typeof attrs.label === 'string' ? attrs.label : ''
    const className = rawUser.startsWith('group:')
      ? 'user-mention group-mention'
      : 'user-mention'
    const userAttr = rawUser ? ` data-user-id="${escapeAttr(rawUser)}"` : ''
    return `<span${userAttr} class="${className}">@${escapeHtmlText(label)}</span>`
  }
  if (node.type === REF_NODE) {
    const attrs = (node.attrs ?? {}) as Record<string, unknown>
    const doc =
      typeof attrs[REF_DOC_ATTR] === 'string' ? attrs[REF_DOC_ATTR] : ''
    const section =
      typeof attrs[REF_SECTION_ATTR] === 'string' ? attrs[REF_SECTION_ATTR] : ''
    const property =
      typeof attrs[REF_PROPERTY_ATTR] === 'string'
        ? attrs[REF_PROPERTY_ATTR]
        : ''
    const path =
      typeof attrs[REF_PATH_ATTR] === 'string' ? attrs[REF_PATH_ATTR] : ''
    const label = typeof attrs.label === 'string' ? attrs.label : ''
    let attrStr = ` data-doc-ref="${escapeAttr(doc)}"`
    if (section) attrStr += ` data-doc-section="${escapeAttr(section)}"`
    if (property) attrStr += ` data-doc-property="${escapeAttr(property)}"`
    if (path) attrStr += ` data-doc-path="${escapeAttr(path)}"`
    return `<span${attrStr} class="document-reference">${escapeHtmlText(label)}</span>`
  }
  if (node.type === 'text') {
    let out = escapeHtmlText(node.text ?? '')
    const marks = (node.marks ?? []) as PmMark[]
    for (let index = marks.length - 1; index >= 0; index -= 1) {
      const mark = marks[index]
      if (!mark) continue
      switch (mark.type) {
        case BOLD_MARK:
          out = `<strong>${out}</strong>`
          break
        case ITALIC_MARK:
          out = `<em>${out}</em>`
          break
        case UNDERLINE_MARK:
          out = `<u>${out}</u>`
          break
        case STRIKE_MARK:
          out = `<s>${out}</s>`
          break
        case CODE_MARK:
          out = `<code>${out}</code>`
          break
        case COLOR_MARK: {
          const color = storedColor(mark.attrs?.[COLOR_VALUE_ATTR])
          if (color) {
            out = `<span style="color: ${escapeAttr(color)}">${out}</span>`
          }
          break
        }
        case LINK_MARK: {
          const rawHref =
            typeof mark.attrs?.href === 'string' ? mark.attrs.href : ''
          const allowed = ALLOWED_LINK_URI.test(rawHref)
          const href = allowed ? rawHref : ''
          const rawTitle =
            typeof mark.attrs?.title === 'string' && mark.attrs.title !== ''
              ? mark.attrs.title
              : href
          const titleAttr = rawTitle
            ? ` title="${escapeAttr(rawTitle)}"`
            : ''
          out = `<a target="_blank" rel="noopener noreferrer nofollow" href="${escapeAttr(href)}"${titleAttr}>${out}</a>`
          break
        }
      }
    }
    return out
  }
  return (node.content ?? []).map(renderPmNodeToHtml).join('')
}

function addMark(marks: readonly PmMark[], next: PmMark): PmMark[] {
  const filtered = marks.filter((entry) => entry.type !== next.type)
  filtered.push(next)
  return filtered
}

function elementReferenceId(
  element: Element,
  attribute: string,
): string | null {
  const value = withoutForbidden(element.getAttribute(attribute) ?? '')
  return value === '' ? null : value
}

function marksFromElement(element: Element, inherited: readonly PmMark[]): PmMark[] {
  let marks = [...inherited]
  const tag = element.tagName
  if (tag === 'STRONG' || tag === 'B') marks = addMark(marks, { type: BOLD_MARK })
  else if (tag === 'EM' || tag === 'I') marks = addMark(marks, { type: ITALIC_MARK })
  else if (tag === 'U') marks = addMark(marks, { type: UNDERLINE_MARK })
  else if (tag === 'S' || tag === 'STRIKE' || tag === 'DEL') {
    marks = addMark(marks, { type: STRIKE_MARK })
  } else if (tag === 'CODE') marks = addMark(marks, { type: CODE_MARK })
  else if (tag === 'A') {
    const href = withoutForbidden(element.getAttribute('href') ?? '').trim()
    if (href !== '') {
      const title = withoutForbidden(element.getAttribute('title') ?? '').trim()
      marks = addMark(marks, {
        type: LINK_MARK,
        attrs: { href, title: title === '' ? null : title },
      })
    }
  }
  const styleAttr = element.getAttribute('style') ?? ''
  if (styleAttr !== '') {
    const colorMatch = /(?:^|;)\s*color\s*:\s*([^;]+)/i.exec(styleAttr)
    if (colorMatch?.[1]) {
      const color = storedColor(colorMatch[1].trim())
      if (color) {
        marks = addMark(marks, {
          type: COLOR_MARK,
          attrs: { [COLOR_VALUE_ATTR]: color },
        })
      }
    }
    if (/(?:^|;)\s*font-weight\s*:\s*(?:bold|[789]00)/i.test(styleAttr)) {
      marks = addMark(marks, { type: BOLD_MARK })
    }
    if (/(?:^|;)\s*font-style\s*:\s*italic/i.test(styleAttr)) {
      marks = addMark(marks, { type: ITALIC_MARK })
    }
    const decorMatch = /(?:^|;)\s*text-decoration(?:-line)?\s*:\s*([^;]+)/i.exec(
      styleAttr,
    )
    if (decorMatch?.[1]) {
      if (/underline/i.test(decorMatch[1])) {
        marks = addMark(marks, { type: UNDERLINE_MARK })
      }
      if (/line-through/i.test(decorMatch[1])) {
        marks = addMark(marks, { type: STRIKE_MARK })
      }
    }
  }
  return marks
}

function collectInlineNodes(
  node: Node,
  marks: readonly PmMark[],
  out: JSONContent[],
): void {
  if (node.nodeType === 3) {
    const text = node.nodeValue ?? ''
    if (text.length === 0) return
    out.push(
      marks.length > 0
        ? { type: 'text', text, marks: marks.map((entry) => ({ ...entry })) }
        : { type: 'text', text },
    )
    return
  }
  if (node.nodeType !== 1) return
  const element = node as Element
  if (element.tagName === 'BR') {
    out.push({ type: BREAK_NODE })
    return
  }
  const user = elementReferenceId(element, 'data-user-id')
  if (user !== null) {
    out.push({
      type: MENTION_NODE,
      attrs: {
        [MENTION_USER_ATTR]: user,
        label: withoutForbidden((element.textContent ?? '').replace(/^@/, '')),
      },
    })
    return
  }
  const doc = elementReferenceId(element, 'data-doc-ref')
  if (doc !== null) {
    out.push({
      type: REF_NODE,
      attrs: {
        [REF_DOC_ATTR]: doc,
        [REF_SECTION_ATTR]: elementReferenceId(element, 'data-doc-section'),
        [REF_PROPERTY_ATTR]: elementReferenceId(element, 'data-doc-property'),
        [REF_PATH_ATTR]: elementReferenceId(element, 'data-doc-path'),
        label: withoutForbidden(element.textContent ?? ''),
      },
    })
    return
  }
  const nextMarks = marksFromElement(element, marks)
  for (const child of element.childNodes) {
    collectInlineNodes(child, nextMarks, out)
  }
}

function parseLabelHtmlToPm(html: string): JSONContent {
  if (typeof DOMParser === 'undefined') {
    const plain = richTextToPlainText(html)
    return {
      type: 'doc',
      content: [
        plain
          ? { type: PARAGRAPH_NODE, content: [{ type: 'text', text: plain }] }
          : { type: PARAGRAPH_NODE },
      ],
    }
  }
  const parsed = new DOMParser().parseFromString(html, 'text/html')
  const paragraphs: JSONContent[] = []
  let looseInline: JSONContent[] = []

  const flushLoose = (): void => {
    if (looseInline.length === 0) return
    paragraphs.push({ type: PARAGRAPH_NODE, content: looseInline })
    looseInline = []
  }

  const walkBlocks = (container: Node): void => {
    for (const child of container.childNodes) {
      if (child.nodeType === 1 && BLOCK_TAGS.has((child as Element).tagName)) {
        flushLoose()
        const element = child as Element
        const hasNestedBlock = [...element.children].some((nested) =>
          BLOCK_TAGS.has(nested.tagName),
        )
        if (hasNestedBlock) {
          walkBlocks(element)
        } else {
          const inline: JSONContent[] = []
          for (const inner of element.childNodes) {
            collectInlineNodes(inner, [], inline)
          }
          paragraphs.push(
            inline.length > 0
              ? { type: PARAGRAPH_NODE, content: inline }
              : { type: PARAGRAPH_NODE },
          )
        }
      } else {
        collectInlineNodes(child, [], looseInline)
      }
    }
  }

  walkBlocks(parsed.body)
  flushLoose()
  return {
    type: 'doc',
    content: paragraphs.length > 0 ? paragraphs : [{ type: PARAGRAPH_NODE }],
  }
}

export function entryLabelHtml(xml: string | undefined): string {
  if (!xml || !isWasmLoaded()) return ''
  try {
    const parsed = parseRichText(xml, 'label')
    if (parsed.kind !== 'richText') return ''
    const pm = richTextToPm(JSON.stringify(parsed.tree))
    if (!('doc' in pm)) return ''
    return renderPmNodeToHtml(pm.doc as JSONContent)
  } catch {
    return ''
  }
}

export function entryLabelPayload(htmlOrText: string): {
  plain: string
  richText?: string
} {
  const clean = withoutForbidden(htmlOrText)
  const plainFallback = richTextToPlainText(clean)
  if (plainFallback.trim() === '') return { plain: '' }
  if (!isWasmLoaded()) return { plain: plainFallback }
  const normalized = normalizeRichText(clean)
  if (normalized === '') return { plain: '' }
  try {
    const pm = parseLabelHtmlToPm(normalized)
    const fromPm = richTextFromPm(JSON.stringify(pm), 'label')
    if (!('tree' in fromPm)) return { plain: plainFallback }
    const treeJson = JSON.stringify(fromPm.tree)
    const serialized = serializeRichText(treeJson)
    if (!('xml' in serialized)) return { plain: plainFallback }
    const plainRead = richTextPlain(treeJson)
    return {
      plain: 'text' in plainRead ? plainRead.text : plainFallback,
      richText: serialized.xml,
    }
  } catch {
    return { plain: plainFallback }
  }
}

export function clipboardEntryNewBlocks(
  entries: readonly ChecklistClipboardEntry[],
  newId: () => string,
  options: { normalize?: boolean } = {},
): Array<{ block: CoreBlock; label?: string }> {
  const escaped = entries.map((entry) => {
    if (entry.html.trim() !== '') return entry
    const text = withoutForbidden(entry.text)
    if (text.trim() === '') return { ...entry, html: '', text: '' }
    const html = text
      .split(/\n{2,}/)
      .map(
        (block) => `<p>${escapeHtmlText(block).replaceAll('\n', '<br>')}</p>`,
      )
      .join('')
    return { ...entry, html }
  })
  const built = options.normalize
    ? newChecklistEntryBlocks(escaped, newId)
    : clipboardEntryBlocks(escaped, newId)
  return built.map((block) => {
    const { plain, richText } = entryLabelPayload(
      typeof block.label === 'string' ? block.label : '',
    )
    return {
      block: { ...block, label: plain },
      ...(richText === undefined ? {} : { label: richText }),
    }
  })
}
