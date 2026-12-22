import type { PmEditor as Editor } from './pmEditor'
import {
  DOMSerializer,
  type Node as ProseMirrorNode,
  type Slice,
} from '@tiptap/pm/model'
import { Selection, TextSelection } from '@tiptap/pm/state'
import type { EditorView } from '@tiptap/pm/view'
import {
  applyEditorPageBlockOps,
  type EditorBlockOp,
} from '@/lib/collab/crdtBus'
import type { NewPageBlock } from '@/lib/collab/pageBlocks'
import { newSectionId } from '@/lib/models/ids'
import { type LinkCardLayout, loneLink } from '@/lib/models/page/link'
import type { MentionUser } from '@/lib/models/workspace/users'
import { isInsideInlineCode } from './caretColumn'
import {
  CHECKLIST_CLIPBOARD_MIME,
  type ChecklistClipboardEntry,
  parseChecklistClipboard,
} from './checklistClipboard'
import {
  ClipboardContent,
  type ClipboardData,
  type PasteRequest,
} from './clipboardCommands'
import {
  htmlIsLoneLink,
  sanitizeChecklistEntries,
  sanitizePageBlocks,
} from './clipboardHtml'
import { flowContentSchema } from './editorCollaboration'
import {
  type FlowSyncController,
  flowSectionValueEmpty,
  focusViewSelection,
  inlineTextSelection,
  ownsDOMPosition,
  pageRangePosition,
  rangePositions,
} from './flowSync'
import {
  type ImageDropPreview,
  imageDropPreviewKey,
  sameImageDropPreview,
} from './imageDropPreview'
import {
  carriesFiles,
  clipboardImageFiles,
  clipboardTextAccompaniesImages,
  transferImageFiles,
} from './imageFiles'
import {
  PAGE_CLIPBOARD_MIME,
  type PageClipboardBlock,
  pageClipboardHasStructure,
  parsePageClipboard,
  serializePageClipboard,
} from './pageClipboard'
import { isRichTextEmpty } from './richText'
import {
  mentionifySlice,
  PLANRS_CLIPBOARD_MIME,
  parsePlanrsClipboard,
  serializePlanrsClipboard,
  sliceAt,
} from './richTextClipboard'
import type {
  FileDragPoint,
  RichTextSelectionHandle,
} from './richTextSelection'
import {
  BREAK_NODE,
  CODE_MARK,
  LINK_MARK,
  PARAGRAPH_NODE,
  SECTION_NODE,
  WIDGET_NODE,
} from './storedNames'
import {
  type FlowSectionInput,
  flowStructureUpdate,
  pageRangeSections,
  sectionIdAt,
  sectionRange,
  serializeFlowSections,
  sliceWithinSection,
} from './virtualSections'
import {
  decodePmPositionRelative,
  encodePmPositionRelative,
  seedBridgeFromDocIfEmpty,
  yrsEditorSyncPluginKey,
} from './yrsEditorBinding'

export function isValidLinkInput(value: string): boolean {
  const trimmed = value.trim()
  if (trimmed === '' || /\s/.test(trimmed)) return false
  if (trimmed.startsWith('#') || trimmed.startsWith('/')) return true
  if (/^(javascript|data|vbscript):/i.test(trimmed)) return false
  const normalized = normalizeLinkHref(trimmed)
  if (normalized === '' || !safeLinkHref(normalized)) return false
  if (
    !/^(https?:\/\/|mailto:|tel:|sms:|ftp:\/\/|ftps:\/\/)/i.test(trimmed) &&
    !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(trimmed) &&
    !/^\+?[\d\s().-]{6,}$/.test(trimmed)
  ) {
    const host = trimmed.split(/[/?#]/, 1)[0] ?? ''
    if (host !== 'localhost' && !host.includes('.')) return false
  }
  return true
}

export function normalizeLinkHref(value: string): string {
  const text = value.trim()
  if (text === '') return ''
  if (/^(https?:\/\/|mailto:|tel:|sms:|ftp:\/\/|ftps:\/\/)/i.test(text)) {
    return text
  }
  if (/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(text)) return `mailto:${text}`
  if (/^\+?[\d\s().-]{6,}$/.test(text)) {
    return `tel:${text.replace(/[^\d+]/g, '')}`
  }
  return `https://${text}`
}

export function safeLinkHref(href: string): boolean {
  const value = href.trim()
  if (value === '' || value.startsWith('#') || value.startsWith('/')) {
    return true
  }
  try {
    const url = new URL(value, window.location.href)
    return [
      'http:',
      'https:',
      'mailto:',
      'tel:',
      'sms:',
      'ftp:',
      'ftps:',
    ].includes(url.protocol)
  } catch {
    return false
  }
}

function pastedLinkHref(value: string): string | null {
  const text = value.trim()
  if (text === '') return null
  if (/^(https?:\/\/|mailto:|tel:|sms:|ftp:\/\/|ftps:\/\/)/i.test(text)) {
    return text
  }
  if (/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(text)) return `mailto:${text}`
  if (/^\+?[\d\s().-]{6,}$/.test(text)) {
    return `tel:${text.replace(/[^\d+]/g, '')}`
  }
  if (/^(www\.)?[a-z0-9-]+(\.[a-z0-9-]+)+([/?#][^\s]*)?$/i.test(text)) {
    return `https://${text}`
  }
  return null
}

function blankParagraph(node: ProseMirrorNode): boolean {
  let blank = true
  node.descendants((child) => {
    if (
      child.isText
        ? (child.text ?? '').trim() !== ''
        : child.isLeaf && child.type.name !== BREAK_NODE
    ) {
      blank = false
    }
    return blank
  })
  return blank
}

type FileDropPlace = Pick<ImageDropPreview, 'section' | 'caret'>

function besideDropPlace(view: EditorView, y: number): FileDropPlace | null {
  const { doc } = view.state
  let section: string | null = null
  let offset = 0
  for (let index = 0; index < doc.childCount; index += 1) {
    const node = doc.child(index)
    const id = String(node.attrs.id ?? '')
    const dom = view.nodeDOM(offset)
    offset += node.nodeSize
    if (!id) continue
    const box =
      dom instanceof Element && dom.getClientRects().length === 0
        ? view.dom.querySelector('[data-image-drop-preview]')
        : dom
    if (
      section === null ||
      (box instanceof Element && box.getBoundingClientRect().top <= y)
    ) {
      section = id
    }
  }
  return section ? { section, caret: null } : null
}

function textDropPlace(
  view: EditorView,
  x: number,
  y: number,
): FileDropPlace | null {
  const point = view.posAtCoords({ left: x, top: y })
  if (!point) return null
  const caret = TextSelection.near(view.state.doc.resolve(point.pos)).to
  const section = sectionIdAt(view.state.doc, caret)
  return section ? { section, caret } : null
}

export function emptyTextSection(doc: ProseMirrorNode, id: string): boolean {
  const range = sectionRange(doc, id)
  const node = range && !range.atom ? doc.nodeAt(range.from) : null
  if (node?.type.name !== SECTION_NODE || node.attrs.kind === 'heading') {
    return false
  }
  const host = document.createElement('div')
  host.appendChild(
    DOMSerializer.fromSchema(doc.type.schema).serializeFragment(node.content),
  )
  return flowSectionValueEmpty({ id, type: 'text', value: host.innerHTML })
}

interface BlockPlace {
  section: string
  at: Uint8Array | null
}

function blockPlaceAt(view: EditorView, position: number): BlockPlace | null {
  const section = sectionIdAt(view.state.doc, position)
  if (!section) return null
  const syncState = yrsEditorSyncPluginKey.getState(view.state)
  if (!syncState) return { section, at: null }
  if (!syncState.bridge.hasContent()) {
    seedBridgeFromDocIfEmpty(syncState.bridge, syncState.doc, view.state.doc)
  }
  return {
    section,
    at: encodePmPositionRelative(view.state.doc, syncState.bridge, position),
  }
}

function resolveBlockPlace(
  view: EditorView,
  place: BlockPlace,
): { section: string; at: number | null } {
  const syncState = yrsEditorSyncPluginKey.getState(view.state)
  if (!place.at || !syncState) {
    return { section: place.section, at: null }
  }
  const position = decodePmPositionRelative(
    view.state.doc,
    syncState.bridge,
    place.at,
  )
  if (position === null || position > view.state.doc.content.size) {
    return { section: place.section, at: null }
  }
  const section = sectionIdAt(view.state.doc, position)
  return section
    ? { section, at: position }
    : { section: place.section, at: null }
}

function insertClipboardSlice(view: EditorView, slice: Slice): boolean {
  try {
    const transaction = view.state.tr.replaceSelection(slice)
    if (!transaction.docChanged) return false
    view.dispatch(transaction.scrollIntoView())
    return true
  } catch {
    return false
  }
}

export interface EditorClipboardHost {
  getEditor: () => Editor | null
  isFlowMode: () => boolean
  isReadOnly: () => boolean
  hasSectionContext: () => boolean
  getUsers: () => MentionUser[]
  getGroups?: () => readonly { name: string }[]
  flowSync: FlowSyncController
  clearCommandUndo: () => void
  getOnPastePage: () =>
    | ((
        blocks: PageClipboardBlock[],
        target: { sectionId: string; empty: boolean },
        insert: (
          sections: FlowSectionInput[],
          blocks: readonly object[],
          replaceEmpty: boolean,
          inside?: readonly NewPageBlock[],
        ) => { replaced: boolean } | null,
      ) => void)
    | undefined
  getOnPasteChecklist: () =>
    | ((entries: ChecklistClipboardEntry[], sectionId?: string) => void)
    | undefined
  getOnPasteFiles: () =>
    | ((
        files: File[],
        target: { sectionId: string; empty: boolean },
        insert: (
          sections: FlowSectionInput[],
          blocks: readonly object[],
          replaceEmpty: boolean,
        ) => { replaced: boolean } | null,
      ) => void)
    | undefined
  getOnLinkBlockAdded: () =>
    | ((id: string, replaced: string | null) => void)
    | undefined
  getOnViewBlockAdded?: () => ((replaced: string | null) => void) | undefined
}

export interface EditorClipboardController {
  syncNativeSelectionToView: () => void
  selectionHandle: (view: EditorView) => RichTextSelectionHandle
  pasteFromClipboard: (view: EditorView, request: PasteRequest) => boolean
  copySelectionToClipboard: (
    view: EditorView,
    data: ClipboardData,
    cut: boolean,
    target?: Element,
  ) => boolean
  linkBlockPlace: (
    from: number,
    to: number,
  ) => { section: ProseMirrorNode; paragraph: ProseMirrorNode } | null
  placeLinkBlock: (
    from: number,
    to: number,
    href: string,
    layout?: LinkCardLayout,
    label?: string,
  ) => { id: string; replaced: string | null } | null
  canPlaceViewBlock: () => boolean
  placeViewBlock: (
    from: number,
    to: number,
    docId: string,
    targetBlockId: string,
  ) => { id: string; replaced: string | null } | null
  replaceBlockWithLink: (id: string, href: string, label?: string) => boolean
  handleDrop: (view: EditorView, event: DragEvent, moved: boolean) => boolean
  handlePaste: (
    view: EditorView,
    event: ClipboardEvent,
    slice: Slice,
  ) => boolean
}

export function createEditorClipboardController(
  host: EditorClipboardHost,
): EditorClipboardController {
  let pastedContent: ClipboardContent | null = null
  let pastedPlain = false

  function syncNativeSelectionToView(): void {
    const editor = host.getEditor()
    if (!editor) return
    const view = editor.view
    if (view.hasFocus() || !view.dom.isConnected) return
    const selection = window.getSelection()
    if (!selection || selection.rangeCount === 0) return
    const range = selection.getRangeAt(0)
    if (
      !ownsDOMPosition(range.startContainer, view.dom) ||
      !ownsDOMPosition(range.endContainer, view.dom)
    ) {
      return
    }
    try {
      const from = view.posAtDOM(range.startContainer, range.startOffset)
      const to = view.posAtDOM(range.endContainer, range.endOffset)
      if (
        view.state.selection.from === from &&
        view.state.selection.to === to
      ) {
        return
      }
      const nextSelection = inlineTextSelection(view.state.doc, from, to)
      if (!nextSelection) return
      view.dispatch(view.state.tr.setSelection(nextSelection))
    } catch {}
  }

  function linkBlockPlace(
    from: number,
    to: number,
  ): { section: ProseMirrorNode; paragraph: ProseMirrorNode } | null {
    const editor = host.getEditor()
    if (
      !host.isFlowMode() ||
      !host.hasSectionContext() ||
      host.isReadOnly() ||
      !editor
    ) {
      return null
    }
    if (!editor.view.editable || !host.flowSync.recordsPageStructure()) {
      return null
    }
    const { doc } = editor.view.state
    if (from < 0 || to > doc.content.size || from > to) return null
    const resolved = doc.resolve(from)
    if (resolved.depth !== 2 || !resolved.sameParent(doc.resolve(to))) {
      return null
    }
    const section = resolved.node(1)
    const paragraph = resolved.parent
    if (
      section.type.name !== SECTION_NODE ||
      section.attrs.kind !== 'text' ||
      !section.attrs.id ||
      paragraph.type.name !== PARAGRAPH_NODE
    ) {
      return null
    }
    return { section, paragraph }
  }

  function focusBlockEndOnceShown(id: string, frames = 10): void {
    requestAnimationFrame(() => {
      const caret = host
        .getEditor()
        ?.view.dom.querySelector<HTMLElement>(
          `[data-block-end="${CSS.escape(id)}"]`,
        )
      if (caret) caret.focus()
      else if (frames > 1) focusBlockEndOnceShown(id, frames - 1)
    })
  }

  function placeLinkBlock(
    from: number,
    to: number,
    href: string,
    layout: LinkCardLayout = 'side',
    label?: string,
  ): { id: string; replaced: string | null } | null {
    const place = linkBlockPlace(from, to)
    const page = host.flowSync.pageStructureHistory()
    const editor = host.getEditor()
    if (!place || !page || !editor) return null
    const view = editor.view
    const { doc, schema } = view.state
    const flowSection = schema.nodes[SECTION_NODE]
    const sectionWidget = schema.nodes[WIDGET_NODE]
    if (!flowSection || !sectionWidget) return null
    const { section, paragraph } = place
    const sectionId = String(section.attrs.id)
    const resolved = doc.resolve(from)
    const paragraphStart = resolved.start()
    const paragraphEnd = resolved.end()
    const paragraphIndex = resolved.index(1)
    let start = from
    let end = to
    while (
      start > paragraphStart &&
      /\s/.test(doc.textBetween(start - 1, start))
    ) {
      start -= 1
    }
    while (end < paragraphEnd && /\s/.test(doc.textBetween(end, end + 1))) {
      end += 1
    }
    const before: ProseMirrorNode[] = []
    const after: ProseMirrorNode[] = []
    section.forEach((child, _offset, index) => {
      if (index < paragraphIndex) before.push(child)
      else if (index > paragraphIndex) after.push(child)
    })
    const head = paragraph.cut(0, start - paragraphStart)
    const tail = paragraph.cut(end - paragraphStart)
    if (!blankParagraph(head)) before.push(head)
    if (!blankParagraph(tail)) after.unshift(tail)
    const blockId = newSectionId()
    const tailId = after.length > 0 ? newSectionId() : null
    const keep = before.length > 0
    const kept = keep ? flowSection.create(section.attrs, before) : null
    const widget = sectionWidget.create({ id: blockId, kind: 'link' })
    const nodes = [
      ...(kept ? [kept] : []),
      widget,
      ...(tailId
        ? [flowSection.create({ ...section.attrs, id: tailId }, after)]
        : []),
    ]
    const sectionFrom = resolved.before(1)
    page.bridge.stopCapturing()
    const transaction = view.state.tr
      .setMeta(flowStructureUpdate, true)
      .replaceWith(sectionFrom, resolved.after(1), nodes)
    const afterBlock = sectionFrom + (kept?.nodeSize ?? 0) + widget.nodeSize
    transaction.setSelection(
      Selection.near(transaction.doc.resolve(afterBlock), 1),
    )
    view.dispatch(transaction.scrollIntoView())
    const tailSection = tailId
      ? serializeFlowSections(view.state.doc).find(
          (entry) => entry.id === tailId,
        )
      : undefined
    const trimmedLabel = label?.trim()
    const added: object[] = [
      {
        id: blockId,
        type: 'link',
        link: {
          href,
          ...(trimmedLabel && trimmedLabel !== href
            ? { label: trimmedLabel }
            : {}),
          ...(layout === 'stacked' ? { layout } : {}),
        },
      },
    ]
    if (tailSection) {
      added.push({
        id: tailSection.id,
        type: 'text',
        value: tailSection.value,
      })
    }
    const hasAnchor = page.doc.block(sectionId) !== 'null'
    const ops: EditorBlockOp[] = [
      {
        op: 'insertBlocks',
        blocks: added,
        ...(hasAnchor ? (keep ? { after: sectionId } : { before: sectionId }) : {}),
      },
    ]
    if (!keep && hasAnchor) {
      ops.push({ op: 'removeTrees', ids: [sectionId] })
    }
    applyEditorPageBlockOps(page.doc, ops, true)
    page.bridge.stopCapturing()
    if (!tailSection) focusBlockEndOnceShown(blockId)
    return { id: blockId, replaced: keep ? null : sectionId }
  }

  function canPlaceViewBlock(): boolean {
    const editor = host.getEditor()
    return Boolean(
      host.isFlowMode() &&
        host.hasSectionContext() &&
        !host.isReadOnly() &&
        editor?.view.editable &&
        host.flowSync.recordsPageStructure(),
    )
  }

  function placeViewBlock(
    from: number,
    to: number,
    docId: string,
    targetBlockId: string,
  ): { id: string; replaced: string | null } | null {
    const page = host.flowSync.pageStructureHistory()
    const editor = host.getEditor()
    if (!canPlaceViewBlock() || !page || !editor) return null
    const view = editor.view
    const { doc, schema } = view.state
    const flowSection = schema.nodes[SECTION_NODE]
    const sectionWidget = schema.nodes[WIDGET_NODE]
    if (!flowSection || !sectionWidget) return null
    if (from < 0 || to > doc.content.size || from > to) return null
    const resolved = doc.resolve(from)
    if (resolved.depth < 2 || !resolved.sameParent(doc.resolve(to))) return null
    const section = resolved.node(1)
    if (section.type.name !== SECTION_NODE || !section.attrs.id) return null
    const sectionId = String(section.attrs.id)
    const blockId = newSectionId()
    const viewBlock = {
      id: blockId,
      type: 'view',
      view: { $ref: docId, block: targetBlockId },
    }
    const place = linkBlockPlace(from, to)
    if (place) {
      const { paragraph } = place
      const paragraphStart = resolved.start()
      const paragraphEnd = resolved.end()
      const paragraphIndex = resolved.index(1)
      let start = from
      let end = to
      while (
        start > paragraphStart &&
        /\s/.test(doc.textBetween(start - 1, start))
      ) {
        start -= 1
      }
      while (end < paragraphEnd && /\s/.test(doc.textBetween(end, end + 1))) {
        end += 1
      }
      const before: ProseMirrorNode[] = []
      const after: ProseMirrorNode[] = []
      section.forEach((child, _offset, index) => {
        if (index < paragraphIndex) before.push(child)
        else if (index > paragraphIndex) after.push(child)
      })
      const head = paragraph.cut(0, start - paragraphStart)
      const tail = paragraph.cut(end - paragraphStart)
      if (!blankParagraph(head)) before.push(head)
      if (!blankParagraph(tail)) after.unshift(tail)
      const tailId = after.length > 0 ? newSectionId() : null
      const keep = before.length > 0
      const kept = keep ? flowSection.create(section.attrs, before) : null
      const widget = sectionWidget.create({ id: blockId, kind: 'view' })
      const nodes = [
        ...(kept ? [kept] : []),
        widget,
        ...(tailId
          ? [flowSection.create({ ...section.attrs, id: tailId }, after)]
          : []),
      ]
      const sectionFrom = resolved.before(1)
      page.bridge.stopCapturing()
      const transaction = view.state.tr
        .setMeta(flowStructureUpdate, true)
        .replaceWith(sectionFrom, resolved.after(1), nodes)
      const afterBlock = sectionFrom + (kept?.nodeSize ?? 0) + widget.nodeSize
      transaction.setSelection(
        Selection.near(transaction.doc.resolve(afterBlock), 1),
      )
      view.dispatch(transaction.scrollIntoView())
      const tailSection = tailId
        ? serializeFlowSections(view.state.doc).find(
            (entry) => entry.id === tailId,
          )
        : undefined
      const added: object[] = [viewBlock]
      if (tailSection) {
        added.push({
          id: tailSection.id,
          type: 'text',
          value: tailSection.value,
        })
      }
      const hasAnchor = page.doc.block(sectionId) !== 'null'
      const ops: EditorBlockOp[] = [
        {
          op: 'insertBlocks',
          blocks: added,
          ...(hasAnchor
            ? keep
              ? { after: sectionId }
              : { before: sectionId }
            : {}),
        },
      ]
      if (!keep && hasAnchor) {
        ops.push({ op: 'removeTrees', ids: [sectionId] })
      }
      applyEditorPageBlockOps(page.doc, ops, true)
      page.bridge.stopCapturing()
      const replaced = keep ? null : sectionId
      host.getOnViewBlockAdded?.()?.(replaced)
      if (!tailSection) focusBlockEndOnceShown(blockId)
      return { id: blockId, replaced }
    }
    let start = from
    let end = to
    const parentStart = resolved.start()
    const parentEnd = resolved.end()
    if (
      start > parentStart &&
      end === parentEnd &&
      /\s/.test(doc.textBetween(start - 1, start))
    ) {
      start -= 1
    } else if (
      start === parentStart &&
      end < parentEnd &&
      /\s/.test(doc.textBetween(end, end + 1))
    ) {
      end += 1
    }
    const widget = sectionWidget.create({ id: blockId, kind: 'view' })
    page.bridge.stopCapturing()
    const transaction = view.state.tr
      .setMeta(flowStructureUpdate, true)
      .delete(start, end)
    const insertAt = transaction.mapping.map(resolved.after(1))
    transaction.insert(insertAt, widget)
    transaction.setSelection(
      Selection.near(transaction.doc.resolve(insertAt + widget.nodeSize), 1),
    )
    view.dispatch(transaction.scrollIntoView())
    const hasAnchor = page.doc.block(sectionId) !== 'null'
    applyEditorPageBlockOps(
      page.doc,
      [
        {
          op: 'insertBlocks',
          blocks: [viewBlock],
          ...(hasAnchor ? { after: sectionId } : {}),
        },
      ],
      true,
    )
    page.bridge.stopCapturing()
    host.getOnViewBlockAdded?.()?.(null)
    focusBlockEndOnceShown(blockId)
    return { id: blockId, replaced: null }
  }

  function replaceBlockWithLink(
    id: string,
    href: string,
    label?: string,
  ): boolean {
    const page = host.flowSync.pageStructureHistory()
    const editor = host.getEditor()
    if (!page || !editor || host.isReadOnly() || !editor.view.editable) {
      return false
    }
    const view = editor.view
    const { schema } = view.state
    const flowSection = schema.nodes[SECTION_NODE]
    const paragraph = schema.nodes[PARAGRAPH_NODE]
    const linkType = schema.marks[LINK_MARK]
    const range = sectionRange(view.state.doc, id)
    if (!range?.atom || !flowSection || !paragraph || !linkType) return false
    if (page.doc.block(id) === 'null') return false
    const sectionId = newSectionId()
    const text = label?.trim() || href
    const section = flowSection.create(
      { id: sectionId, kind: 'text' },
      paragraph.create(null, schema.text(text, [linkType.create({ href })])),
    )
    page.bridge.stopCapturing()
    const transaction = view.state.tr
      .setMeta(flowStructureUpdate, true)
      .replaceWith(range.from, range.to, section)
    transaction.setSelection(
      TextSelection.create(transaction.doc, range.from + section.nodeSize - 2),
    )
    view.dispatch(transaction.scrollIntoView())
    const value =
      serializeFlowSections(view.state.doc).find(
        (entry) => entry.id === sectionId,
      )?.value ?? ''
    applyEditorPageBlockOps(
      page.doc,
      [
        {
          op: 'insertBlocks',
          blocks: [{ id: sectionId, type: 'text', value }],
          before: id,
        },
        { op: 'removeTrees', ids: [id] },
      ],
      true,
    )
    page.bridge.stopCapturing()
    view.focus()
    return true
  }

  function pasteLinkBlock(view: EditorView, data: ClipboardData): boolean {
    const onlinkblockadded = host.getOnLinkBlockAdded()
    if (!onlinkblockadded) return false
    const href = loneLink(data.getData('text/plain') ?? '')
    if (!href) return false
    const html = data.getData('text/html')
    if (html && !htmlIsLoneLink(html, href)) return false
    const { selection } = view.state
    if (!selection.empty || selection.$from.parent.content.size !== 0) {
      return false
    }
    const placed = placeLinkBlock(selection.from, selection.to, href)
    if (!placed) return false
    host.clearCommandUndo()
    onlinkblockadded(placed.id, placed.replaced)
    return true
  }

  function pasteFilesAt(files: File[], place: BlockPlace | null): boolean {
    const onpastefiles = host.getOnPasteFiles()
    if (!onpastefiles || !place || !host.flowSync.recordsPageStructure()) {
      return false
    }
    const section = host.flowSync
      .currentFlowSections()
      .find((entry) => entry.id === place.section)
    if (!section) return false
    host.clearCommandUndo()
    onpastefiles(
      files,
      {
        sectionId: place.section,
        empty: section.type !== 'widget' && flowSectionValueEmpty(section),
      },
      (sections, blocks, replaceEmpty) => {
        const editor = host.getEditor()
        if (!editor) return null
        const where = resolveBlockPlace(editor.view, place)
        return host.flowSync.insertPageSections(
          where.section,
          sections,
          blocks,
          replaceEmpty && where.section === place.section,
          where.at,
        )
      },
    )
    return true
  }

  function pasteBlocksAt(
    pageBlocks: PageClipboardBlock[],
    sectionId: string | null,
    fixedCaret?: number | null,
  ): boolean {
    const onpastepage = host.getOnPastePage()
    if (!onpastepage || !sectionId) return false
    const section = host.flowSync
      .currentFlowSections()
      .find((entry) => entry.id === sectionId)
    if (!section) return false
    host.clearCommandUndo()
    onpastepage(
      sanitizePageBlocks(pageBlocks, flowContentSchema()),
      {
        sectionId,
        empty: section.type !== 'widget' && flowSectionValueEmpty(section),
      },
      (sections, blocks, replaceEmpty, inside) =>
        host.flowSync.insertPageSections(
          sectionId,
          sections,
          blocks,
          replaceEmpty,
          fixedCaret,
          inside,
        ),
    )
    return true
  }

  function dropFilesAt(
    view: EditorView,
    files: File[],
    place: FileDropPlace,
  ): boolean {
    if (place.caret === null) {
      return pasteFilesAt(files, { section: place.section, at: null })
    }
    const selection = TextSelection.near(view.state.doc.resolve(place.caret))
    view.dispatch(view.state.tr.setSelection(selection))
    return pasteFilesAt(files, blockPlaceAt(view, selection.to))
  }

  function takesDroppedFiles(view: EditorView): boolean {
    return (
      host.isFlowMode() &&
      view.editable &&
      !!host.getOnPasteFiles() &&
      host.flowSync.recordsPageStructure()
    )
  }

  function setFileDropPreview(
    view: EditorView,
    preview: ImageDropPreview | null,
  ): void {
    const current = imageDropPreviewKey.getState(view.state) ?? null
    if (sameImageDropPreview(current, preview)) return
    view.dispatch(view.state.tr.setMeta(imageDropPreviewKey, { preview }))
  }

  function previewFileDrop(
    view: EditorView,
    drag: FileDragPoint | null,
  ): boolean {
    if (!drag || drag.count === 0 || !takesDroppedFiles(view)) {
      setFileDropPreview(view, null)
      return false
    }
    const current = imageDropPreviewKey.getState(view.state) ?? null
    if (drag.over === 'preview' && current) {
      setFileDropPreview(view, { ...current, count: drag.count })
      return true
    }
    const place =
      drag.over === 'block'
        ? besideDropPlace(view, drag.y)
        : textDropPlace(view, drag.x, drag.y)
    if (!place) {
      setFileDropPreview(view, null)
      return false
    }
    const same =
      current?.section === place.section && current.caret === place.caret
    setFileDropPreview(view, {
      ...place,
      replace: same
        ? current.replace
        : emptyTextSection(view.state.doc, place.section),
      count: drag.count,
    })
    return true
  }

  function takeFileDropPreview(view: EditorView): FileDropPlace | null {
    const preview = imageDropPreviewKey.getState(view.state) ?? null
    setFileDropPreview(view, null)
    return preview
  }

  function selectionHandle(view: EditorView): RichTextSelectionHandle {
    return {
      dom: view.dom,
      copyRange(range) {
        const positions = rangePositions(view, range)
        if (!positions) return null
        try {
          const serialized = view.serializeForClipboard(
            view.state.doc.slice(positions.from, positions.to),
          )
          return {
            html: serialized.dom.innerHTML,
            text: serialized.text,
            planrs: serializePlanrsClipboard(serialized.slice),
          }
        } catch {
          return null
        }
      },
      deleteRange(range) {
        if (!view.editable) return false
        const positions = rangePositions(view, range)
        if (!positions) return false
        const transaction = view.state.tr
          .delete(positions.from, positions.to)
          .scrollIntoView()
          .setMeta('uiEvent', 'cut')
        if (!transaction.docChanged) return false
        view.dispatch(transaction)
        return true
      },
      focusRange(range, inlineCode) {
        if (!view.dom.contains(range.startContainer)) return false
        try {
          const size = view.state.doc.content.size
          const from = Math.max(
            0,
            Math.min(
              size,
              view.posAtDOM(range.startContainer, range.startOffset),
            ),
          )
          const rawTo = view.dom.contains(range.endContainer)
            ? view.posAtDOM(range.endContainer, range.endOffset)
            : from
          const to = Math.max(from, Math.min(size, rawTo))
          const selection =
            to > from
              ? inlineTextSelection(view.state.doc, from, to)
              : TextSelection.near(view.state.doc.resolve(from))
          if (!selection) return false
          focusViewSelection(view, selection)
          if (
            range.collapsed &&
            selection instanceof TextSelection &&
            selection.empty
          ) {
            const codeMarkType = view.state.schema.marks[CODE_MARK]
            const targetInCode =
              inlineCode ?? isInsideInlineCode(range.startContainer, view.dom)
            if (codeMarkType) {
              const hasCode = selection.$from
                .marks()
                .some((mark) => mark.type === codeMarkType)
              if (!targetInCode && hasCode) {
                view.dispatch(view.state.tr.removeStoredMark(codeMarkType))
              } else if (targetInCode && !hasCode) {
                view.dispatch(
                  view.state.tr.addStoredMark(codeMarkType.create()),
                )
              }
            }
            const domSelection = view.dom.ownerDocument.getSelection()
            if (domSelection) {
              const currentInCode =
                domSelection.focusNode !== null &&
                isInsideInlineCode(domSelection.focusNode, view.dom)
              if (currentInCode !== targetInCode) {
                const next = view.dom.ownerDocument.createRange()
                next.setStart(range.startContainer, range.startOffset)
                next.collapse(true)
                domSelection.removeAllRanges()
                domSelection.addRange(next)
              }
            }
          }
          return true
        } catch {
          return false
        }
      },
      isEmpty() {
        return isRichTextEmpty(view.dom.innerHTML)
      },
      html() {
        return host.getEditor()?.getHTML() ?? view.dom.innerHTML
      },
      cutPageRange(range) {
        return host.flowSync.cutPageRange(view, range)
      },
      copyPageRange(range) {
        if (!host.isFlowMode()) return null
        const from = pageRangePosition(
          view,
          range.startContainer,
          range.startOffset,
          'start',
        )
        const to = pageRangePosition(
          view,
          range.endContainer,
          range.endOffset,
          'end',
        )
        if (from === null || to === null) return null
        return pageRangeSections(view.state.doc, from, to)
      },
      focusSelection() {
        view.focus()
      },
      dropFiles(files, y) {
        const previewed = takeFileDropPreview(view)
        if (!host.isFlowMode() || !view.editable) return false
        const place = previewed ?? besideDropPlace(view, y)
        return place ? dropFilesAt(view, files, place) : false
      },
      previewFileDrop(drag) {
        return previewFileDrop(view, drag)
      },
      showsFileDropPreview() {
        return imageDropPreviewKey.getState(view.state) != null
      },
      pasteAfter(data, files, after) {
        if (!host.isFlowMode() || !view.editable) return false
        let section = after
        if (section === null) {
          view.state.doc.forEach((node) => {
            const id = String(node.attrs.id ?? '')
            if (id) section = id
          })
        }
        if (!section) return false
        const blocks = parsePageClipboard(data.getData(PAGE_CLIPBOARD_MIME))
        if (blocks) return pasteBlocksAt(blocks, section, null)
        return files.length > 0 && pasteFilesAt(files, { section, at: null })
      },
      writePageBlock(id, block) {
        return host.flowSync.writePageBlockValue(id, block)
      },
      showBlockAsLink(id, href, label) {
        return replaceBlockWithLink(id, href, label)
      },
      movePageBlocks(ids, direction) {
        return host.flowSync.movePageBlocks(ids, direction)
      },
    }
  }

  function ownsClipboardTarget(view: EditorView, node: Node): boolean {
    if (!ownsDOMPosition(node, view.dom)) return false
    const element = node instanceof Element ? node : node.parentElement
    const widget = element?.closest('[data-section-widget-frame]')
    return !widget || !view.dom.contains(widget)
  }

  function pasteFromClipboard(
    view: EditorView,
    request: PasteRequest,
  ): boolean {
    if (!view.editable) return false
    if (!ownsClipboardTarget(view, request.target)) return false
    const embeddedPaste = request.target.closest(
      '[data-canvas-paste], [data-map-paste]',
    )
    if (embeddedPaste && view.dom.contains(embeddedPaste)) return false
    const html = request.data.getData('text/html')
    const text = request.data.getData('text/plain')
    const asText =
      request.plain ||
      html === '' ||
      (text !== '' && view.state.selection.$from.parent.type.spec.code === true)
    pastedContent = request.data
    pastedPlain = request.plain
    try {
      return asText
        ? view.pasteText(text, request.event)
        : view.pasteHTML(html, request.event)
    } finally {
      pastedContent = null
      pastedPlain = false
    }
  }

  function copySelectionToClipboard(
    view: EditorView,
    data: ClipboardData,
    cut: boolean,
    target?: Element,
  ): boolean {
    if (cut && !view.editable) return false
    if (target && !ownsClipboardTarget(view, target)) return false
    const active = document.activeElement
    if (
      active &&
      active !== document.body &&
      !ownsClipboardTarget(view, active)
    ) {
      return false
    }
    const domSelection = window.getSelection()
    if (domSelection && domSelection.rangeCount > 0) {
      const range = domSelection.getRangeAt(0)
      if (
        !ownsClipboardTarget(view, range.startContainer) ||
        !ownsClipboardTarget(view, range.endContainer)
      ) {
        return false
      }
    }
    const { selection } = view.state
    if (selection.empty) return false
    const flowMode = host.isFlowMode()
    let serialized: ReturnType<EditorView['serializeForClipboard']>
    try {
      serialized = view.serializeForClipboard(
        flowMode
          ? sliceWithinSection(selection.content())
          : selection.content(),
      )
    } catch {
      return false
    }
    data.clearData()
    data.setData('text/html', serialized.dom.innerHTML)
    data.setData('text/plain', serialized.text)
    data.setData(
      PLANRS_CLIPBOARD_MIME,
      serializePlanrsClipboard(serialized.slice),
    )
    if (flowMode) {
      const parts = pageRangeSections(
        view.state.doc,
        selection.from,
        selection.to,
      )
      const blocks = parts.map(
        (part): PageClipboardBlock => ({ type: 'text', html: part.html }),
      )
      if (
        parts.every((part) => !part.widget) &&
        pageClipboardHasStructure(blocks)
      ) {
        data.setData(PAGE_CLIPBOARD_MIME, serializePageClipboard(blocks))
      }
    }
    if (
      cut &&
      !host.flowSync.replaceSelectionAcrossSections(
        view,
        selection.from,
        selection.to,
        '',
      ) &&
      !host.flowSync.deleteSelectionAcrossBlocks(
        view,
        selection.from,
        selection.to,
      )
    ) {
      view.dispatch(
        view.state.tr
          .deleteSelection()
          .scrollIntoView()
          .setMeta('uiEvent', 'cut'),
      )
    }
    return true
  }

  function handleDrop(
    view: EditorView,
    event: DragEvent,
    moved: boolean,
  ): boolean {
    if (moved || !carriesFiles(event.dataTransfer)) return false
    const flowMode = host.isFlowMode()
    const previewed = flowMode ? takeFileDropPreview(view) : null
    const files = transferImageFiles(event.dataTransfer)
    if (
      files.length === 0 ||
      !flowMode ||
      !view.editable ||
      !host.flowSync.recordsPageStructure()
    ) {
      return true
    }
    const place = previewed ?? textDropPlace(view, event.clientX, event.clientY)
    if (place) dropFilesAt(view, files, place)
    return true
  }

  function handlePaste(
    view: EditorView,
    event: ClipboardEvent | undefined,
    slice: Slice,
  ): boolean {
    if (
      event?.target instanceof Node &&
      !ownsClipboardTarget(view, event.target)
    ) {
      return true
    }
    const active = document.activeElement
    if (
      active instanceof Element &&
      active !== document.body &&
      active !== document.documentElement
    ) {
      const childWidget = active.closest(
        '[data-section-widget-frame], [data-canvas-paste], [data-map-paste]',
      )
      if (childWidget && view.dom.contains(childWidget)) {
        event?.preventDefault()
        return true
      }
    }
    const data: ClipboardData | null =
      pastedContent ??
      (event?.clipboardData
        ? ClipboardContent.fromDataTransfer(event.clipboardData)
        : null)
    if (!data) return false
    const flowMode = host.isFlowMode()
    const checklistEntries = parseChecklistClipboard(
      data.getData(CHECKLIST_CLIPBOARD_MIME),
    )
    const pageBlocks: PageClipboardBlock[] | null =
      flowMode && host.getOnPastePage() && view.editable
        ? (parsePageClipboard(data.getData(PAGE_CLIPBOARD_MIME)) ??
          (checklistEntries && host.flowSync.recordsPageStructure()
            ? [{ type: 'checklist', entries: checklistEntries }]
            : null))
        : null
    if (
      pageBlocks &&
      pasteBlocksAt(
        pageBlocks,
        sectionIdAt(view.state.doc, view.state.selection.to),
      )
    ) {
      event?.preventDefault()
      return true
    }
    const pastedFiles =
      !pastedPlain &&
      flowMode &&
      host.getOnPasteFiles() &&
      view.editable &&
      host.flowSync.recordsPageStructure()
        ? clipboardImageFiles(event?.clipboardData ?? null, data)
        : []
    const pastedText =
      event?.clipboardData?.getData('text/plain') ||
      data.getData('text/plain') ||
      ''
    const pastedHtml =
      event?.clipboardData?.getData('text/html') ||
      data.getData('text/html') ||
      ''
    if (
      pastedFiles.length > 0 &&
      clipboardTextAccompaniesImages(pastedFiles, pastedText, pastedHtml) &&
      pasteFilesAt(pastedFiles, blockPlaceAt(view, view.state.selection.to))
    ) {
      event?.preventDefault()
      return true
    }
    const onpastechecklist = host.getOnPasteChecklist()
    if (checklistEntries && onpastechecklist) {
      event?.preventDefault()
      host.clearCommandUndo()
      const sectionId = flowMode
        ? (sectionIdAt(view.state.doc, view.state.selection.from) ?? undefined)
        : undefined
      onpastechecklist(
        sanitizeChecklistEntries(checklistEntries, flowContentSchema()),
        sectionId,
      )
      return true
    }
    const planrsSlice = parsePlanrsClipboard(
      data.getData(PLANRS_CLIPBOARD_MIME),
      view.state.schema,
    )
    if (
      planrsSlice &&
      insertClipboardSlice(
        view,
        sliceAt(planrsSlice, view.state.selection.$from),
      )
    ) {
      event?.preventDefault()
      return true
    }
    if (pasteLinkBlock(view, data)) {
      event?.preventDefault()
      return true
    }
    const text = data.getData('text/plain') ?? ''
    if (data.getData('text/html')) return false
    const href = pastedLinkHref(text)
    const linkType = view.state.schema.marks[LINK_MARK]
    if (href && linkType) {
      event?.preventDefault()
      const { from, to } = view.state.selection
      const trimmed = text.trim()
      const transaction = view.state.tr.insertText(trimmed, from, to)
      transaction.addMark(
        from,
        from + trimmed.length,
        linkType.create({ href }),
      )
      view.dispatch(transaction.scrollIntoView())
      return true
    }
    if (view.state.selection.$from.parent.type.spec.code) return false
    const mentionSlice = slice
      ? mentionifySlice(slice, host.getUsers(), host.getGroups?.() ?? [])
      : null
    if (mentionSlice && insertClipboardSlice(view, mentionSlice)) {
      event?.preventDefault()
      return true
    }
    return false
  }

  return {
    syncNativeSelectionToView,
    selectionHandle,
    pasteFromClipboard,
    copySelectionToClipboard,
    linkBlockPlace,
    placeLinkBlock,
    canPlaceViewBlock,
    placeViewBlock,
    replaceBlockWithLink,
    handleDrop,
    handlePaste,
  }
}
