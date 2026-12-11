import type { Editor } from '@tiptap/core'
import {
  DOMSerializer,
  type Node as ProseMirrorNode,
  type Slice,
} from '@tiptap/pm/model'
import { Selection, TextSelection } from '@tiptap/pm/state'
import type { EditorView } from '@tiptap/pm/view'
import {
  absolutePositionToRelativePosition,
  relativePositionToAbsolutePosition,
  ySyncPluginKey,
} from '@tiptap/y-tiptap'
import type * as Y from 'yjs'
import {
  insertPageBlock,
  insertPageBlocks,
  type NewPageBlock,
  pageBlockIndex,
  pageBlockRoots,
  removePageBlock,
  repairPageBlocks,
} from '@/lib/collab/pageBlocks'
import { newSectionId } from '@/lib/models/ids'
import { type LinkCardLayout, loneLink } from '@/lib/models/page/link'
import type { MentionUser } from '@/lib/models/workspace/users'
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
import { flowContentExtensions } from './editorCollaboration'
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
import { carriesFiles, transferImageFiles } from './imageFiles'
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
    // Bare hostnames must look like a domain or localhost.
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

/**
 * Links parsed from pasted HTML or a custom clipboard payload must not be
 * able to run a script when the user opens them. This mirrors the protocols
 * the Link extension allows by default.
 */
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

/** Whether a paragraph holds nothing but spaces and line breaks. */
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

/** Where image files dropped at a point go, as a drop preview holds it. */
type FileDropPlace = Pick<ImageDropPreview, 'section' | 'caret'>

/**
 * FR-IMAGE-003: image files dropped beside the text, onto a block such as
 * an image or a table, or below the last block. They go right after the
 * last block that starts above the drop point.
 */
function besideDropPlace(
  view: EditorView,
  y: number,
): FileDropPlace | null {
  const { doc } = view.state
  let section: string | null = null
  let offset = 0
  for (let index = 0; index < doc.childCount; index += 1) {
    const node = doc.child(index)
    const id = String(node.attrs.id ?? '')
    const dom = view.nodeDOM(offset)
    offset += node.nodeSize
    if (!id) continue
    // The block the drop preview hides is where the preview stands, so
    // the place does not flip with the room the preview makes.
    const box =
      dom instanceof Element && dom.getClientRects().length === 0
        ? view.dom.querySelector('[data-image-drop-preview]')
        : dom
    // Above the first block, they go after it.
    if (
      section === null ||
      (box instanceof Element && box.getBoundingClientRect().top <= y)
    ) {
      section = id
    }
  }
  return section ? { section, caret: null } : null
}

/** FR-IMAGE-003: image files dropped on the text go to the drop point. */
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

/**
 * FR-IMAGE-052: the text block `id` holds nothing, so dropped images
 * replace it, as `insertPageSections` decides. Only that block is read: a
 * drag asks this as the pointer moves.
 */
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

/**
 * FR-IMAGE-003: where the blocks of a paste or drop of image files go,
 * fixed when the files arrive. `at` holds the caret's place in the text as
 * a position in the page document, so text typed, removed, or received
 * from others while the images upload does not carry them elsewhere; a
 * plain ProseMirror mapping would lose it when a collaborator's change
 * re-renders the section. Without `at`, they go right after `section`.
 */
interface BlockPlace {
  section: string
  at: Y.RelativePosition | null
}

function blockPlaceAt(
  view: EditorView,
  position: number,
): BlockPlace | null {
  const section = sectionIdAt(view.state.doc, position)
  if (!section) return null
  const ystate = ySyncPluginKey.getState(view.state)
  if (!ystate?.binding) return { section, at: null }
  try {
    return {
      section,
      at: absolutePositionToRelativePosition(
        position,
        ystate.type,
        ystate.binding.mapping,
      ),
    }
  } catch {
    return { section, at: null }
  }
}

/** The section and caret position a fixed place stands for now. */
function resolveBlockPlace(
  view: EditorView,
  place: BlockPlace,
): { section: string; at: number | null } {
  const ystate = ySyncPluginKey.getState(view.state)
  if (!place.at || !ystate?.binding) {
    return { section: place.section, at: null }
  }
  let position: number | null = null
  try {
    position = relativePositionToAbsolutePosition(
      ystate.doc,
      ystate.type,
      place.at,
      ystate.binding.mapping,
    )
  } catch {
    position = null
  }
  if (position === null || position > view.state.doc.content.size) {
    return { section: place.section, at: null }
  }
  const section = sectionIdAt(view.state.doc, position)
  return section
    ? { section, at: position }
    : { section: place.section, at: null }
}

/**
 * Insert a parsed clipboard slice when it fits the current selection. A
 * block slice pasted into an inline-only editor is not always valid, so
 * report failure and let ProseMirror fall back to the HTML flavour.
 */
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
}

export interface EditorClipboardController {
  syncNativeSelectionToView: () => void
  selectionHandle: (view: EditorView) => RichTextSelectionHandle
  pasteFromClipboard: (view: EditorView, request: PasteRequest) => boolean
  copySelectionToClipboard: (
    view: EditorView,
    data: ClipboardData,
    cut: boolean,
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
  ) => { id: string; replaced: string | null } | null
  replaceBlockWithLink: (id: string, href: string) => boolean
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
  // What the paste command that is running read from the clipboard.
  let pastedContent: ClipboardContent | null = null

  /**
   * With a native-selection bridge the browser can keep focus on an editable
   * ancestor while the caret sits inside this nested editor. ProseMirror then
   * ignores selection changes, so sync its state for keyboard navigation.
   */
  function syncNativeSelectionToView(): void {
    const editor = host.getEditor()
    if (!editor) return
    const view = editor.view
    // The page selection bridge owns a range that crosses widget frames. If an
    // editor syncs that range to its own ProseMirror selection, it snaps the
    // DOM anchor to the widget boundary and the visible selection collapses
    // until the next pointer move. Let the bridge keep the native range.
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
    } catch {
      // The DOM range may point at a node view that has no text position.
    }
  }

  /**
   * Where a link block can take the place of the text between `from` and
   * `to` (FR-LINK-001, FR-LINK-021): one paragraph of a text section of this
   * page editor, which records the page's block list in its history.
   */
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

  /** Focus the caret target after block `id` once its widget is shown. */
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

  /**
   * FR-LINK-001, FR-LINK-021: put a link block for `href` in place of the
   * text between `from` and `to` (see `linkBlockPlace`), with the spaces
   * around it, as one step of this editor's history. The paragraph's text
   * before and after it stays, the part after it in a block of its own; a
   * part that holds nothing is dropped, and so is the section when nothing of
   * it is left before the block. Returns the block's id and the section taken
   * away, or null when the block cannot go there.
   */
  function placeLinkBlock(
    from: number,
    to: number,
    href: string,
    layout: LinkCardLayout = 'side',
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
    // Everything from here to the second call is one step to undo.
    page.manager.stopCapturing()
    const transaction = view.state.tr
      .setMeta(flowStructureUpdate, true)
      .replaceWith(sectionFrom, resolved.after(1), nodes)
    // The caret goes on after the block.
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
    page.doc.transact(() => {
      const roots = pageBlockRoots(page.doc)
      const held = pageBlockIndex(roots, sectionId)
      if (!keep && held >= 0) removePageBlock(roots, sectionId)
      // DR-0048: the side layout is stored by leaving `layout` out.
      const added: object[] = [
        {
          id: blockId,
          type: 'link',
          link: layout === 'stacked' ? { href, layout } : { href },
        },
      ]
      if (tailSection) {
        added.push({
          id: tailSection.id,
          type: 'text',
          value: tailSection.value,
        })
      }
      insertPageBlocks(
        roots,
        added,
        held < 0 ? roots.order.length : keep ? held + 1 : held,
      )
      repairPageBlocks(roots)
    }, ySyncPluginKey)
    page.manager.stopCapturing()
    // With no text of its own after it, the caret stops right after the
    // block (FR-SECTION-028), where Enter starts a new line below it.
    if (!tailSection) focusBlockEndOnceShown(blockId)
    return { id: blockId, replaced: keep ? null : sectionId }
  }

  /**
   * FR-LINK-020: put a text section holding `href` as linked text in place of
   * link block `id`, as one step of this editor's history.
   */
  function replaceBlockWithLink(id: string, href: string): boolean {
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
    const roots = pageBlockRoots(page.doc)
    if (pageBlockIndex(roots, id) < 0) return false
    const sectionId = newSectionId()
    const section = flowSection.create(
      { id: sectionId, kind: 'text' },
      paragraph.create(
        null,
        schema.text(href, [linkType.create({ href })]),
      ),
    )
    // Everything from here to the second call is one step to undo.
    page.manager.stopCapturing()
    const transaction = view.state.tr
      .setMeta(flowStructureUpdate, true)
      .replaceWith(range.from, range.to, section)
    // The caret goes to the end of the link.
    transaction.setSelection(
      TextSelection.create(transaction.doc, range.from + section.nodeSize - 2),
    )
    view.dispatch(transaction.scrollIntoView())
    const value =
      serializeFlowSections(view.state.doc).find(
        (entry) => entry.id === sectionId,
      )?.value ?? ''
    page.doc.transact(() => {
      const held = pageBlockIndex(roots, id)
      if (held >= 0) removePageBlock(roots, id)
      insertPageBlock(
        roots,
        { id: sectionId, type: 'text', value },
        held >= 0 ? held : roots.order.length,
      )
      repairPageBlocks(roots)
    }, ySyncPluginKey)
    page.manager.stopCapturing()
    view.focus()
    return true
  }

  /**
   * FR-LINK-001: a paste of a lone link with the caret in an empty paragraph
   * of the page's text makes a link block in that paragraph's place.
   */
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

  /**
   * Hand image files to the page, to add as blocks at `place` once they
   * uploaded (FR-IMAGE-002, FR-IMAGE-003). False when this editor cannot add
   * them, so nothing is uploaded: it is not bound to a page document, or
   * there is no section there.
   */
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
        // Null once this editor is gone: the page adds them without it.
        const editor = host.getEditor()
        if (!editor) return null
        const where = resolveBlockPlace(editor.view, place)
        return host.flowSync.insertPageSections(
          where.section,
          sections,
          blocks,
          // Only the block the files arrived in is taken away when empty.
          replaceEmpty && where.section === place.section,
          where.at,
        )
      },
    )
    return true
  }

  /**
   * FR-SECTION-059: hand copied blocks to the page, to add at the block
   * `sectionId` (FR-SECTION-075). `fixedCaret` is as for
   * `insertPageSections`; null adds them right after that block. False when
   * this editor cannot add them there.
   */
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
    // FR-SECTION-063: the clipboard is not trusted.
    onpastepage(
      sanitizePageBlocks(pageBlocks, flowContentExtensions()),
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

  /**
   * Upload `files` and add them at `place`. A drop point in the text takes
   * the caret, as a paste there would, and fixes the place (FR-IMAGE-003).
   */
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

  /** Whether this editor adds dropped image files to its page. */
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

  /**
   * FR-IMAGE-050–FR-IMAGE-054: show where the image files of a drag at
   * `drag` would be added, the place a drop there takes.
   */
  function previewFileDrop(
    view: EditorView,
    drag: FileDragPoint | null,
  ): boolean {
    if (!drag || drag.count === 0 || !takesDroppedFiles(view)) {
      setFileDropPreview(view, null)
      return false
    }
    const current = imageDropPreviewKey.getState(view.state) ?? null
    // FR-IMAGE-054: the room the preview makes does not move it.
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
    // The same place as shown: what it replaces is already known, and kept
    // current as the document changes.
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

  /** FR-IMAGE-055: the place the drop preview shows, which it gives up. */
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
      focusRange(range) {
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
        // FR-IMAGE-026: blocks copied in planrs paste as those blocks.
        const blocks = parsePageClipboard(data.getData(PAGE_CLIPBOARD_MIME))
        if (blocks) return pasteBlocksAt(blocks, section, null)
        return files.length > 0 && pasteFilesAt(files, { section, at: null })
      },
      writePageBlock(id, block) {
        return host.flowSync.writePageBlockValue(id, block)
      },
      showBlockAsLink(id, href) {
        return replaceBlockWithLink(id, href)
      },
      movePageBlocks(ids, direction) {
        return host.flowSync.movePageBlocks(ids, direction)
      },
    }
  }

  /**
   * Paste clipboard content at the caret through the editor's own paste
   * handling (`handlePaste` below, then the schema's parser).
   */
  function pasteFromClipboard(
    view: EditorView,
    request: PasteRequest,
  ): boolean {
    if (!view.editable) return false
    // FR-CANVAS-179, FR-CANVAS-180: a canvas, and the block objects on it,
    // take their own pastes; the page text around them does not.
    if (request.target.closest('[data-canvas-paste]')) return false
    const html = request.data.getData('text/html')
    const text = request.data.getData('text/plain')
    // Code keeps the text as it was typed, whatever markup came with it.
    const asText =
      request.plain ||
      html === '' ||
      (text !== '' &&
        view.state.selection.$from.parent.type.spec.code === true)
    pastedContent = request.data
    try {
      return asText
        ? view.pasteText(text, request.event)
        : view.pasteHTML(html, request.event)
    } finally {
      pastedContent = null
    }
  }

  /**
   * Copy/cut with every clipboard flavour the current platform accepts:
   * text/html for rich destinations, text/plain for plain destinations, and a
   * lossless Planrs flavour for pasting between editors without losing
   * references or user tags.
   */
  function copySelectionToClipboard(
    view: EditorView,
    data: ClipboardData,
    cut: boolean,
  ): boolean {
    if (cut && !view.editable) return false
    // A native selection that reaches outside this editor (readers can select
    // across neighboring sections) is not represented in ProseMirror state.
    // Leave it to the browser so copy keeps the whole selected range.
    const domSelection = window.getSelection()
    if (domSelection && domSelection.rangeCount > 0) {
      const range = domSelection.getRangeAt(0)
      if (
        !view.dom.contains(range.startContainer) ||
        !view.dom.contains(range.endContainer)
      ) {
        return false
      }
    }
    const { selection } = view.state
    if (selection.empty) return false
    const flowMode = host.isFlowMode()
    let serialized: ReturnType<EditorView['serializeForClipboard']>
    try {
      // What is copied is the content, not the block of the page it was in
      // (FR-EDITOR-043).
      serialized = view.serializeForClipboard(
        flowMode ? sliceWithinSection(selection.content()) : selection.content(),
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
      // A selection across several text blocks keeps its block boundaries,
      // so a paste rebuilds them instead of merging them (FR-SECTION-057).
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
    // FR-IMAGE-055: a drop on the page text or on the preview goes
    // where the preview stands.
    const previewed = flowMode ? takeFileDropPreview(view) : null
    // FR-IMAGE-004: files never land as text, and the browser never
    // opens them; only image files dropped on the page text are kept.
    const files = transferImageFiles(event.dataTransfer)
    if (
      files.length === 0 ||
      !flowMode ||
      !view.editable ||
      !host.flowSync.recordsPageStructure()
    ) {
      return true
    }
    // FR-IMAGE-003: the images go where they were dropped, a place
    // fixed now.
    const place =
      previewed ?? textDropPlace(view, event.clientX, event.clientY)
    if (place) dropFilesAt(view, files, place)
    return true
  }

  function handlePaste(
    view: EditorView,
    event: ClipboardEvent,
    slice: Slice,
  ): boolean {
    // A paste command hands over what it read; a paste the editor took
    // from the browser itself has it on the event.
    const data: ClipboardData | null =
      pastedContent ??
      (event.clipboardData
        ? ClipboardContent.fromDataTransfer(event.clipboardData)
        : null)
    if (!data) return false
    const flowMode = host.isFlowMode()
    const checklistEntries = parseChecklistClipboard(
      data.getData(CHECKLIST_CLIPBOARD_MIME),
    )
    // FR-SECTION-059: a copied run of blocks is rebuilt as blocks.
    // Entries copied inside a checklist are one such block: pasted
    // into the text of a page document they make a checklist, placed
    // and recorded like any other pasted block (FR-SECTION-075).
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
      event.preventDefault()
      return true
    }
    // FR-IMAGE-002: image files without plain text are images to add.
    // A copy that also has text (spreadsheet cells come with a picture
    // of themselves) pastes its text. Blocks copied in planrs come with
    // a picture of an image block, and are pasted above as the blocks
    // they are, naming the same images (FR-IMAGE-026).
    // Only an editor that adds blocks to the page's history takes them;
    // otherwise the paste goes on as any other.
    const pastedFiles =
      flowMode &&
      host.getOnPasteFiles() &&
      view.editable &&
      host.flowSync.recordsPageStructure()
        ? transferImageFiles(event.clipboardData)
        : []
    const pastedText =
      event.clipboardData?.getData('text/plain') ??
      data.getData('text/plain') ??
      ''
    if (
      pastedFiles.length > 0 &&
      pastedText.trim() === '' &&
      pasteFilesAt(pastedFiles, blockPlaceAt(view, view.state.selection.to))
    ) {
      event.preventDefault()
      return true
    }
    const onpastechecklist = host.getOnPasteChecklist()
    if (checklistEntries && onpastechecklist) {
      event.preventDefault()
      host.clearCommandUndo()
      const sectionId = flowMode
        ? (sectionIdAt(view.state.doc, view.state.selection.from) ?? undefined)
        : undefined
      // FR-SECTION-063: the clipboard is not trusted.
      onpastechecklist(
        sanitizeChecklistEntries(checklistEntries, flowContentExtensions()),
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
      event.preventDefault()
      return true
    }
    // FR-LINK-001: a lone link in an empty paragraph of the page's text
    // becomes a link block; anywhere else it stays a link (FR-LINK-002).
    if (pasteLinkBlock(view, data)) {
      event.preventDefault()
      return true
    }
    const text = data.getData('text/plain') ?? ''
    // Rich HTML already parses into references and user tags through the
    // node schemas, so leave it to ProseMirror.
    if (data.getData('text/html')) return false
    const href = pastedLinkHref(text)
    const linkType = view.state.schema.marks[LINK_MARK]
    if (href && linkType) {
      event.preventDefault()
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
    const mentionSlice = slice ? mentionifySlice(slice, host.getUsers()) : null
    if (mentionSlice && insertClipboardSlice(view, mentionSlice)) {
      event.preventDefault()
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
    replaceBlockWithLink,
    handleDrop,
    handlePaste,
  }
}
