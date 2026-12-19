import {
  DOMParser as ProseMirrorDOMParser,
  DOMSerializer,
  type Node as ProseMirrorNode,
  type Schema,
} from '@tiptap/pm/model'
import { TextSelection } from '@tiptap/pm/state'
import type { WasmCrdtDocument } from '@/lib/api/wasm'
import {
  type AwarenessOpaqueReference,
  type AwarenessSelectionPart,
  MAX_SELECTION_PARTS,
} from '@/lib/collab/awareness'
import {
  opaqueAtomElements,
  selectionOffsetWithin,
} from '@/lib/collab/textSelection'
import { cachedEditorSchema } from '@/lib/editor/editorSchema'
import { isRichTextEmpty } from '@/lib/editor/richText'
import {
  clipboardTextFromSlice,
  serializePlanrsClipboard,
} from '@/lib/editor/richTextClipboard'
import type { RichTextSelectionHandle } from '@/lib/editor/richTextSelection'
import {
  type RawTextDelta,
  type RawXmlNode,
  rawXmlTreeFromJson,
  richTextContentMisfit,
} from '@/lib/editor/schemaFit'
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
} from '@/lib/editor/storedNames'
import {
  bytesToBase64,
  pmPositionToXmlLocation,
} from '@/lib/editor/yrsEditorBinding'
import { isDocumentId, isUserId } from '@/lib/models/ids'
import { linkHref } from '@/lib/models/page/link'
import {
  brokenReferenceInfo,
  CIRCULAR_REFERENCE,
  OFFLINE_REASON,
  OFFLINE_REFERENCE,
  type PageReference,
  REDACTED_REASON,
  REDACTED_REFERENCE,
} from '@/lib/models/page/references'
import {
  groupNameFromMentionId,
  isSelfOrMemberGroupMention,
  type MentionUser,
} from '@/lib/models/workspace/users'

export interface LabelDocRef {
  doc: WasmCrdtDocument
  id: string
}

const HASHED_MARK = /(.*)(--[a-zA-Z0-9+/=]{8})$/
const SAFE_COLOR = /^(#[0-9a-fA-F]{3,8}|[a-zA-Z]{3,24}|(rgb|hsl)a?\([0-9.,%\s/]+\))$/

function sharedLabelSchema(): Schema {
  return cachedEditorSchema(false, false)
}

function readLabelTree(labelRef: LabelDocRef | null): RawXmlNode[] | null {
  if (!labelRef) return null
  return rawXmlTreeFromJson(labelRef.doc.labelRawXmlTreeJson(labelRef.id))
}

export function isLabelSchemaBlocked(labelRef: LabelDocRef | null): boolean {
  const tree = readLabelTree(labelRef)
  if (!tree) return false
  return richTextContentMisfit(tree, sharedLabelSchema()) !== null
}

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

function normalizeMarkName(attribute: string): string {
  return HASHED_MARK.exec(attribute)?.[1] ?? attribute
}

function renderDeltaText(deltas: readonly RawTextDelta[]): string {
  let out = ''
  for (const op of deltas) {
    if (!op.isString || !op.text) continue
    let chunk = escapeHtml(op.text)
    const attrs = op.attrs
    if (attrs) {
      let bold = false
      let italic = false
      let underline = false
      let strike = false
      let code = false
      let color: string | null = null
      let href: string | null = null
      for (const [rawName, rawValue] of Object.entries(attrs)) {
        if (rawValue === null || rawValue === false || rawValue === undefined) {
          continue
        }
        const name = normalizeMarkName(rawName)
        if (name === BOLD_MARK) bold = true
        else if (name === ITALIC_MARK) italic = true
        else if (name === UNDERLINE_MARK) underline = true
        else if (name === STRIKE_MARK) strike = true
        else if (name === CODE_MARK) code = true
        else if (name === COLOR_MARK && typeof rawValue === 'object') {
          const val = (rawValue as Record<string, unknown>)[COLOR_VALUE_ATTR]
          if (typeof val === 'string' && SAFE_COLOR.test(val.trim())) {
            color = val.trim()
          }
        } else if (name === LINK_MARK && typeof rawValue === 'object') {
          const rawHref = (rawValue as Record<string, unknown>).href
          if (typeof rawHref === 'string') {
            href = linkHref(rawHref)
          }
        }
      }
      if (code) chunk = `<code>${chunk}</code>`
      if (strike) chunk = `<s>${chunk}</s>`
      if (underline) chunk = `<u>${chunk}</u>`
      if (italic) chunk = `<em>${chunk}</em>`
      if (bold) chunk = `<strong>${chunk}</strong>`
      if (color) chunk = `<span style="color: ${escapeHtml(color)}">${chunk}</span>`
      if (href) {
        chunk = `<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${chunk}</a>`
      }
    }
    out += chunk
  }
  return out
}

interface PassiveLabelRenderOptions {
  users: readonly MentionUser[]
  currentUser?: MentionUser | null
  referenceValues: Record<string, string>
  placeholder: string
  editable: boolean
}

function renderInlineChild(
  node: RawXmlNode,
  options: PassiveLabelRenderOptions,
): string {
  if (node.kind === 'text') return renderDeltaText(node.deltas)
  if (node.kind !== 'element') return ''
  const name = node.tag
  if (name === BREAK_NODE) return '<br>'
  if (name === MENTION_NODE) {
    const rawUser = node.attrs[MENTION_USER_ATTR]
    const userId = typeof rawUser === 'string' ? rawUser : ''
    const rawLabel = node.attrs.label
    const storedLabel = typeof rawLabel === 'string' ? rawLabel : ''
    const groupName = groupNameFromMentionId(userId)
    const isSelf = isSelfOrMemberGroupMention(
      userId,
      options.currentUser ?? null,
      options.users,
    )
    const live = groupName
      ? groupName
      : options.users.find((user) => user.id === userId)?.username
    const display = live || storedLabel || 'user'
    const classes = [
      'user-mention',
      ...(groupName ? ['group-mention'] : []),
      ...(isSelf ? ['user-mention-self'] : []),
    ].join(' ')
    const idAttr = userId ? ` data-user-id="${escapeHtml(userId)}"` : ''
    return `<span${idAttr} class="${classes}">@${escapeHtml(display)}</span>`
  }
  if (name === REF_NODE) {
    const rawDoc = node.attrs[REF_DOC_ATTR]
    const docId = typeof rawDoc === 'string' ? rawDoc : ''
    const rawSection = node.attrs[REF_SECTION_ATTR]
    const section = typeof rawSection === 'string' ? rawSection : ''
    const rawProperty = node.attrs[REF_PROPERTY_ATTR]
    const property = typeof rawProperty === 'string' ? rawProperty : ''
    const rawPath = node.attrs[REF_PATH_ATTR]
    const path = typeof rawPath === 'string' ? rawPath : ''
    const rawLabel = node.attrs.label
    const storedLabel = typeof rawLabel === 'string' ? rawLabel : ''
    const resolved = options.referenceValues[`${docId}|${section}|${property}`]
    const redacted = resolved === REDACTED_REFERENCE
    const circular = resolved === CIRCULAR_REFERENCE
    const offline = resolved === OFFLINE_REFERENCE
    const broken = brokenReferenceInfo(resolved)
    const classes = ['document-reference']
    if (redacted) classes.push('reference-redacted')
    if (circular) classes.push('reference-circular')
    if (offline) classes.push('reference-offline')
    if (broken) classes.push('reference-broken')
    const title = redacted
      ? REDACTED_REASON
      : offline
        ? OFFLINE_REASON
        : circular
          ? 'This reference points back to itself.'
          : broken
            ? broken.reason
            : null
    const displayLabel = offline
      ? OFFLINE_REFERENCE
      : redacted
        ? REDACTED_REFERENCE
        : broken
          ? `${storedLabel || 'Broken reference'}${broken.suffix}`
          : resolved && resolved !== ''
            ? resolved
            : storedLabel
    let attrs = `class="${classes.join(' ')}"`
    if (docId) attrs += ` data-doc-ref="${escapeHtml(docId)}"`
    if (section) attrs += ` data-doc-section="${escapeHtml(section)}"`
    if (property) attrs += ` data-doc-property="${escapeHtml(property)}"`
    if (path) attrs += ` data-doc-path="${escapeHtml(path)}"`
    if (title) attrs += ` title="${escapeHtml(title)}"`
    return `<span ${attrs}><span class="document-reference-label">${escapeHtml(displayLabel)}</span></span>`
  }
  return node.children.map((child) => renderInlineChild(child, options)).join('')
}

function emptyParagraphHtml(placeholder: string, editable: boolean): string {
  if (editable && placeholder !== '') {
    return `<p class="is-empty is-editor-empty" data-placeholder="${escapeHtml(placeholder)}"><br class="ProseMirror-trailingBreak"></p>`
  }
  return '<p><br class="ProseMirror-trailingBreak"></p>'
}

export function renderPassiveLabelHtml(
  labelRef: LabelDocRef | null,
  fallbackLabel: string,
  options: PassiveLabelRenderOptions,
): string {
  const blocks = readLabelTree(labelRef)
  if (!blocks) {
    if (fallbackLabel === '') {
      return emptyParagraphHtml(options.placeholder, false)
    }
    return `<p>${escapeHtml(fallbackLabel)}</p>`
  }
  if (blocks.length === 0) {
    return emptyParagraphHtml(options.placeholder, options.editable)
  }
  const rendered: string[] = []
  for (const block of blocks) {
    if (block.kind === 'element' && block.tag === PARAGRAPH_NODE) {
      const inner = block.children
        .map((child) => renderInlineChild(child, options))
        .join('')
      if (inner === '') {
        rendered.push(
          blocks.length === 1
            ? emptyParagraphHtml(options.placeholder, options.editable)
            : '<p><br class="ProseMirror-trailingBreak"></p>',
        )
      } else {
        rendered.push(`<p>${inner}</p>`)
      }
      continue
    }
    const inner = renderInlineChild(block, options)
    if (inner !== '') rendered.push(`<p>${inner}</p>`)
  }
  if (rendered.length === 0) {
    return emptyParagraphHtml(options.placeholder, options.editable)
  }
  return rendered.join('')
}

export function extractLabelReferences(
  labelRef: LabelDocRef | null,
): PageReference[] {
  const blocks = readLabelTree(labelRef)
  if (!blocks) return []
  const seen = new Set<string>()
  const result: PageReference[] = []
  const walk = (node: RawXmlNode): void => {
    if (node.kind !== 'element') return
    if (node.tag === REF_NODE) {
      const rawDoc = node.attrs[REF_DOC_ATTR]
      const id = typeof rawDoc === 'string' ? rawDoc : ''
      if (!isDocumentId(id)) return
      const rawSection = node.attrs[REF_SECTION_ATTR]
      const section =
        typeof rawSection === 'string' && rawSection !== '' ? rawSection : null
      const rawProperty = node.attrs[REF_PROPERTY_ATTR]
      const property =
        typeof rawProperty === 'string' && rawProperty !== ''
          ? rawProperty
          : null
      const key = `${id}|${section ?? ''}|${property ?? ''}`
      if (seen.has(key)) return
      seen.add(key)
      result.push({ id, section, property })
      return
    }
    for (const child of node.children) walk(child)
  }
  for (const child of blocks) walk(child)
  return result
}

export function textOffsetInContainer(
  container: Node,
  targetNode: Node,
  targetOffset: number,
): number {
  const range = document.createRange()
  try {
    range.setStart(container, 0)
    range.setEnd(targetNode, targetOffset)
    return range.toString().length
  } catch {
    return 0
  }
}

export function domPointAtTextOffset(
  container: HTMLElement,
  offset: number,
): { node: Node; offset: number } {
  const clamped = Math.max(0, offset)
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT)
  let remaining = clamped
  let lastText: Text | null = null
  let current = walker.nextNode()
  while (current) {
    const textNode = current as Text
    lastText = textNode
    const length = textNode.data.length
    if (remaining <= length) {
      return { node: textNode, offset: remaining }
    }
    remaining -= length
    current = walker.nextNode()
  }
  if (lastText) {
    return { node: lastText, offset: lastText.data.length }
  }
  const paragraph = container.querySelector('p') ?? container
  return { node: paragraph, offset: 0 }
}

interface CapturedTextSelection {
  anchor: number | null
  focus: number | null
  externalAnchor?: { node: Node; offset: number }
  externalFocus?: { node: Node; offset: number }
  wasFocused: boolean
}

export function captureContainerSelection(
  container: HTMLElement,
): CapturedTextSelection | null {
  const wasFocused =
    document.activeElement === container ||
    container.contains(document.activeElement)
  const selection = window.getSelection()
  if (
    !selection ||
    selection.rangeCount === 0 ||
    !selection.anchorNode ||
    !selection.focusNode
  ) {
    return wasFocused ? { anchor: 0, focus: 0, wasFocused: true } : null
  }
  const anchorInside = container.contains(selection.anchorNode)
  const focusInside = container.contains(selection.focusNode)
  if (!anchorInside && !focusInside) {
    return wasFocused ? { anchor: 0, focus: 0, wasFocused: true } : null
  }
  return {
    anchor: anchorInside
      ? textOffsetInContainer(
          container,
          selection.anchorNode,
          selection.anchorOffset,
        )
      : null,
    focus: focusInside
      ? textOffsetInContainer(
          container,
          selection.focusNode,
          selection.focusOffset,
        )
      : null,
    ...(!anchorInside
      ? {
          externalAnchor: {
            node: selection.anchorNode,
            offset: selection.anchorOffset,
          },
        }
      : {}),
    ...(!focusInside
      ? {
          externalFocus: {
            node: selection.focusNode,
            offset: selection.focusOffset,
          },
        }
      : {}),
    wasFocused,
  }
}

export function restoreContainerSelection(
  container: HTMLElement,
  captured: CapturedTextSelection,
  liveHandle: RichTextSelectionHandle | null,
): void {
  if (captured.anchor === null || captured.focus === null) {
    const selection = window.getSelection()
    const anchorPoint =
      captured.anchor !== null
        ? domPointAtTextOffset(container, captured.anchor)
        : captured.externalAnchor
    const focusPoint =
      captured.focus !== null
        ? domPointAtTextOffset(container, captured.focus)
        : captured.externalFocus
    if (anchorPoint && focusPoint) {
      try {
        selection?.setBaseAndExtent(
          anchorPoint.node,
          anchorPoint.offset,
          focusPoint.node,
          focusPoint.offset,
        )
      } catch {}
    }
    return
  }
  const startOffset = Math.min(captured.anchor, captured.focus)
  const endOffset = Math.max(captured.anchor, captured.focus)
  const start = domPointAtTextOffset(container, startOffset)
  const end = domPointAtTextOffset(container, endOffset)
  const range = document.createRange()
  try {
    range.setStart(start.node, start.offset)
    range.setEnd(end.node, end.offset)
  } catch {
    return
  }
  if (liveHandle?.focusRange(range)) {
    if (captured.anchor > captured.focus) {
      window
        .getSelection()
        ?.setBaseAndExtent(end.node, end.offset, start.node, start.offset)
    }
    return
  }
  const selection = window.getSelection()
  if (captured.anchor <= captured.focus) {
    selection?.setBaseAndExtent(start.node, start.offset, end.node, end.offset)
  } else {
    selection?.setBaseAndExtent(end.node, end.offset, start.node, start.offset)
  }
  if (captured.wasFocused && document.activeElement !== container) {
    container.focus({ preventScroll: true })
  }
}

export function createPassiveSelectionHandle(
  dom: HTMLElement,
  activateAndGetHandle: () => RichTextSelectionHandle | null,
  resolveMention?: (userId: string, label: string) => string,
): RichTextSelectionHandle {
  return {
    dom,
    copyRange(range) {
      if (!range.intersectsNode(dom)) return null
      const host = document.createElement('div')
      host.appendChild(range.cloneContents())
      const rawHtml = host.innerHTML
      const rawText = range.toString()
      if (rawHtml.trim() === '' && rawText.trim() === '') return null
      try {
        const schema = sharedLabelSchema()
        const slice = ProseMirrorDOMParser.fromSchema(schema).parseSlice(host)
        const out = document.createElement('div')
        out.appendChild(
          DOMSerializer.fromSchema(schema).serializeFragment(slice.content),
        )
        return {
          html: out.innerHTML,
          text: clipboardTextFromSlice(slice, resolveMention),
          planrs: serializePlanrsClipboard(slice),
        }
      } catch {
        return {
          html: rawHtml,
          text: rawText,
          planrs: '',
        }
      }
    },
    deleteRange(range) {
      const start = textOffsetInContainer(
        dom,
        range.startContainer,
        range.startOffset,
      )
      const end = textOffsetInContainer(
        dom,
        range.endContainer,
        range.endOffset,
      )
      const live = activateAndGetHandle()
      if (!live) return false
      const from = domPointAtTextOffset(live.dom, Math.min(start, end))
      const to = domPointAtTextOffset(live.dom, Math.max(start, end))
      const next = document.createRange()
      try {
        next.setStart(from.node, from.offset)
        next.setEnd(to.node, to.offset)
      } catch {
        return false
      }
      return live.deleteRange(next)
    },
    focusRange(range) {
      const start = textOffsetInContainer(
        dom,
        range.startContainer,
        range.startOffset,
      )
      const end = textOffsetInContainer(
        dom,
        range.endContainer,
        range.endOffset,
      )
      const live = activateAndGetHandle()
      if (!live) {
        try {
          const selection = window.getSelection()
          selection?.setBaseAndExtent(
            range.startContainer,
            range.startOffset,
            range.endContainer,
            range.endOffset,
          )
          dom.focus({ preventScroll: true })
          return true
        } catch {
          return false
        }
      }
      const from = domPointAtTextOffset(live.dom, Math.min(start, end))
      const to = domPointAtTextOffset(live.dom, Math.max(start, end))
      const next = document.createRange()
      try {
        next.setStart(from.node, from.offset)
        next.setEnd(to.node, to.offset)
      } catch {
        return false
      }
      return live.focusRange(next)
    },
    isEmpty() {
      return isRichTextEmpty(dom.innerHTML)
    },
    html() {
      return dom.innerHTML
    },
  }
}

function snapToInline(
  doc: ProseMirrorNode,
  pos: number,
  bias: -1 | 1,
  min: number,
  max: number,
): number {
  const clamped = Math.max(min, Math.min(max, pos))
  if (doc.resolve(clamped).parent.inlineContent) return clamped
  const selection = TextSelection.near(doc.resolve(clamped), bias)
  const candidate = bias >= 0 ? selection.from : selection.to
  if (
    candidate >= min &&
    candidate <= max &&
    doc.resolve(candidate).parent.inlineContent
  ) {
    return candidate
  }
  return clamped
}

function pmPosAtTextOffset(doc: ProseMirrorNode, targetOffset: number): number {
  let remaining = Math.max(0, targetOffset)
  let found: number | null = null
  let lastInlineEnd = 0
  doc.descendants((node, pos) => {
    if (found !== null) return false
    if (node.isText) {
      const length = node.text?.length ?? 0
      if (remaining <= length) {
        found = pos + remaining
        return false
      }
      remaining -= length
      lastInlineEnd = pos + length
      return false
    }
    if (node.isTextblock) {
      lastInlineEnd = pos + 1 + node.content.size
    }
    return true
  })
  return found ?? lastInlineEnd
}

function passiveOpaqueReference(
  node: ProseMirrorNode,
  index: number,
): AwarenessOpaqueReference | null {
  if (node.type.name === REF_NODE) {
    const docId = node.attrs[REF_DOC_ATTR]
    if (!isDocumentId(docId)) return null
    const section =
      typeof node.attrs[REF_SECTION_ATTR] === 'string'
        ? node.attrs[REF_SECTION_ATTR].trim()
        : ''
    const property =
      typeof node.attrs[REF_PROPERTY_ATTR] === 'string'
        ? node.attrs[REF_PROPERTY_ATTR].trim()
        : ''
    return {
      kind: 'document',
      index,
      docId,
      ...(section ? { section } : {}),
      ...(property ? { property } : {}),
    }
  }
  if (node.type.name === MENTION_NODE) {
    const userId = node.attrs[MENTION_USER_ATTR]
    if (!isUserId(userId)) return null
    return { kind: 'user', index, userId }
  }
  return null
}

function encodeLabelPos(
  labelRef: LabelDocRef,
  doc: ProseMirrorNode,
  pos: number,
): string {
  const { path, offset } = pmPositionToXmlLocation(doc, pos)
  const bytes = labelRef.doc.encodeLabelRelativePosition(
    labelRef.id,
    new Uint32Array(path),
    offset,
    0,
  )
  return bytesToBase64(bytes)
}

export function serializePassiveLabelSelection(
  labelRef: LabelDocRef,
  contentEl: HTMLElement,
  selectionRange: Range,
  scope: string,
): AwarenessSelectionPart[] {
  const bounds = document.createRange()
  bounds.selectNodeContents(contentEl)
  let startPoint = 0
  let endPoint = 0
  try {
    startPoint = bounds.comparePoint(
      selectionRange.startContainer,
      selectionRange.startOffset,
    )
    endPoint = bounds.comparePoint(
      selectionRange.endContainer,
      selectionRange.endOffset,
    )
  } catch {
    return []
  }
  if (endPoint < 0 || startPoint > 0) return []
  const raw = labelRef.doc.labelPmDocJson(labelRef.id)
  if (raw === 'null') return []
  const schema = sharedLabelSchema()
  const json = JSON.parse(raw) as Record<string, unknown>
  const doc =
    !Array.isArray(json.content) || json.content.length === 0
      ? (schema.topNodeType.createAndFill() ?? schema.nodeFromJSON(json))
      : schema.nodeFromJSON(json)
  const size = doc.content.size
  let from = 0
  let to = size
  if (startPoint >= 0) {
    const offset = selectionOffsetWithin(
      contentEl,
      selectionRange.startContainer,
      selectionRange.startOffset,
    )
    if (offset === null) return []
    from = pmPosAtTextOffset(doc, offset)
  }
  if (endPoint <= 0) {
    const offset = selectionOffsetWithin(
      contentEl,
      selectionRange.endContainer,
      selectionRange.endOffset,
    )
    if (offset === null) return []
    to = pmPosAtTextOffset(doc, offset)
  }
  const references: Array<{
    start: number
    end: number
    node: ProseMirrorNode
    index: number
  }> = []
  let refIndex = 0
  doc.nodesBetween(0, size, (node, position) => {
    if (node.type.name !== REF_NODE && node.type.name !== MENTION_NODE) {
      return true
    }
    references.push({
      start: position,
      end: position + node.nodeSize,
      node,
      index: refIndex++,
    })
    return false
  })
  if (references.length > 0 && !selectionRange.collapsed) {
    const domAtoms = opaqueAtomElements(contentEl)
    const count = Math.min(domAtoms.length, references.length)
    for (let i = 0; i < count; i += 1) {
      const atomEl = domAtoms[i]
      const reference = references[i]
      if (!atomEl || !reference) continue
      const atomRange = document.createRange()
      atomRange.selectNode(atomEl)
      try {
        const covered =
          selectionRange.compareBoundaryPoints(
            Range.END_TO_START,
            atomRange,
          ) < 0 &&
          selectionRange.compareBoundaryPoints(
            Range.START_TO_END,
            atomRange,
          ) > 0
        if (covered) {
          from = Math.min(from, reference.start)
          to = Math.max(to, reference.end)
        }
      } catch {}
    }
  }
  from = Math.max(0, Math.min(size, from))
  to = Math.max(0, Math.min(size, to))
  if (to < from) [from, to] = [to, from]
  const snappedFrom = snapToInline(doc, from, 1, 0, size)
  const snappedTo = snapToInline(doc, to, -1, snappedFrom, size)
  const parts: AwarenessSelectionPart[] = []
  let cursor = snappedFrom
  const pushText = (start: number, end: number): void => {
    try {
      const anchor = encodeLabelPos(labelRef, doc, start)
      const head = encodeLabelPos(labelRef, doc, end)
      parts.push({
        block: scope,
        kind: 'text',
        anchor: start,
        head: end,
        text: '',
        prefix: '',
        suffix: '',
        payload: { scope, anchor, head },
      })
    } catch {}
  }
  for (const reference of references) {
    if (reference.end <= snappedFrom || reference.start >= snappedTo) continue
    const textEnd = Math.min(reference.start, snappedTo)
    if (cursor < textEnd) pushText(cursor, textEnd)
    const opaque = passiveOpaqueReference(reference.node, reference.index)
    if (opaque) {
      try {
        const anchor = encodeLabelPos(labelRef, doc, reference.start)
        const head = encodeLabelPos(labelRef, doc, reference.end)
        parts.push({
          block: scope,
          kind: 'opaque',
          reference: opaque,
          payload: { scope, anchor, head },
        })
      } catch {}
    }
    cursor = Math.max(cursor, reference.end)
  }
  if (cursor < snappedTo || parts.length === 0) {
    pushText(cursor, snappedTo)
  }
  return parts.slice(0, MAX_SELECTION_PARTS)
}
