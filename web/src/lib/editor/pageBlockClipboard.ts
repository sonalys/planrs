import type { DocumentId } from '@/lib/models/ids'
import { readMapDisplayFields } from '@/lib/models/map/mapDisplay'
import type { CommentEntryState } from '@/lib/models/page/comments'
import type { PollOptionState } from '@/lib/models/page/poll'
import type {
  PageSectionEntry,
  TableSectionConfig,
  ViewBlockConfig,
  ViewTarget,
} from '@/lib/models/types'
import { isBlockCaret } from './blockCaret'
import {
  CHECKLIST_CLIPBOARD_MIME,
  type ChecklistClipboardEntry,
  PAGE_COVERS_EVENT,
  PAGE_CUT_EVENT,
  type PageCoversDetail,
  parseChecklistClipboard,
} from './checklistClipboard'
import type { CopyRequest, PasteRequest } from './clipboardCommands'
import { transferImageFiles } from './imageFiles'
import {
  offlinePlaceholdersIn,
  stripOfflinePlaceholders,
  textWithoutOfflinePlaceholders,
} from './offlinePlaceholder'
import {
  type CanvasClipboardConfig,
  type MapClipboardConfig,
  imageClipboardHtml,
  PAGE_CLIPBOARD_MIME,
  PAGE_COPY_EVENT,
  type PageClipboardBlock,
  type PageCopyDetail,
  pageClipboardHasStructure,
  pageClipboardText,
  parsePageClipboard,
  serializePageClipboard,
} from './pageClipboard'
import {
  opaqueSelectionBoundary,
  pageEditorHandle,
  widgetFrame,
  widgetFrameId,
} from './pageSelectionBridge'
import type { RichTextSelectionHandle } from './richTextSelection'
import { shownImage } from './shownImages'

interface PageBlockClipboardDeps {
  getBridgeElement: () => HTMLDivElement | null
  isBridgeActive: () => boolean
  getBridgeAnchor: () => unknown
  deactivateBridge: (force?: boolean | Event) => void
  isUsePageRoot: () => boolean
  isPageCanWrite: () => boolean
  getPageSections: () => readonly PageSectionEntry[]
  getFlowSelectionHandles: () => ReadonlyMap<string, RichTextSelectionHandle>
  tableConfigFor: (sectionId: string) => TableSectionConfig
  canvasConfigFor: (sectionId: string) => CanvasClipboardConfig
  mapConfigFor?: (sectionId: string) => MapClipboardConfig
  pollOptionsFor: (sectionId: string) => readonly PollOptionState[]
  commentsFor: (sectionId: string) => readonly CommentEntryState[]
  resolveView: (view: ViewBlockConfig) => ViewTarget
  blobUrl: (id: DocumentId) => string
  getReadQueuedImage: () => ((id: DocumentId) => Promise<Blob | null>) | undefined
  registerPageCutUndo: (undo: () => void) => void
}

/** Whether a focused element takes a paste of text itself. */
function takesTextPaste(element: Element): boolean {
  // A caret position beside a block is editable only to show the caret; a
  // paste there is the page's (FR-SECTION-089).
  if (isBlockCaret(element)) return false
  if (element instanceof HTMLElement && element.isContentEditable) return true
  if (element instanceof HTMLTextAreaElement) return true
  return (
    element instanceof HTMLInputElement &&
    ![
      'button',
      'checkbox',
      'color',
      'file',
      'hidden',
      'image',
      'radio',
      'range',
      'reset',
      'submit',
    ].includes(element.type)
  )
}

/**
 * The plain text of a selection, image blocks left out. An image has no
 * text of its own: a shown one adds none to a selection's text, and a block
 * that shows a message in its place (one redacted, or still uploading)
 * adds none either. While the page is editable for a drag (the selection
 * bridge), the browser counts text it is told not to select, so those
 * messages would be copied; laid out without the image blocks for this
 * one read, they are not. Nothing is painted in between.
 */
function plainTextWithoutImages(
  bridge: HTMLElement | null,
  selection: Selection,
): string {
  const range = selection.rangeCount > 0 ? selection.getRangeAt(0) : null
  const hidden: Array<[HTMLElement, string]> = []
  for (const block of bridge?.querySelectorAll<HTMLElement>(
    '.image-section[data-page-section]',
  ) ?? []) {
    if (!range?.intersectsNode(block)) continue
    hidden.push([block, block.style.display])
    block.style.display = 'none'
  }
  // FR-ACCESS-012: the not-available-offline text is not copied either.
  for (const placeholder of offlinePlaceholdersIn(bridge, range)) {
    hidden.push([placeholder, placeholder.style.display])
    placeholder.style.display = 'none'
  }
  try {
    return selection.toString()
  } finally {
    for (const [block, display] of hidden) block.style.display = display
  }
}

/**
 * The visible text of a table or view block, one line per row. An image
 * block has none (`plainTextWithoutImages`).
 */
function renderedBlockText(frame: HTMLElement | null): string {
  if (!frame || frame.querySelector('.image-section')) return ''
  const rows = [...frame.querySelectorAll('tr, .check-row')]
  // FR-ACCESS-012: without the not-available-offline text.
  if (rows.length === 0) return textWithoutOfflinePlaceholders(frame).trim()
  return rows
    .map((row) => {
      const cells = [...row.querySelectorAll('th, td')]
      const parts = cells.length > 0 ? cells : [row]
      return parts
        .map((cell) =>
          textWithoutOfflinePlaceholders(cell).replace(/\s+/g, ' ').trim(),
        )
        .join('\t')
    })
    .join('\n')
}

/**
 * Clone the rendered selection into clean HTML for clipboard copy, stripping
 * editor controls, node IDs, redacted reference chrome, and offline placeholders.
 */
function cleanCopiedSelectionHtml(range: Range): string {
  const contents = document.createElement('div')
  contents.append(range.cloneContents())
  for (const control of contents.querySelectorAll(
    'button:not([data-user-id]), input, .rich-text-toolbar, .heading-level-menu, .page-section-draft-host, .page-section-dropzone-host, .view-block-source, [aria-hidden="true"], .document-reference-tooltip, [data-block-end], [data-block-start]',
  )) {
    control.remove()
  }
  for (const element of contents.querySelectorAll(
    '[data-section-id], [data-section-widget], [data-page-section], [data-focus-key], [contenteditable]',
  )) {
    for (const attribute of [
      'data-section-id',
      'data-section-widget',
      'data-page-section',
      'data-focus-key',
      'data-section-kind',
      'contenteditable',
    ]) {
      element.removeAttribute(attribute)
    }
  }
  for (const reference of contents.querySelectorAll('.reference-redacted')) {
    reference.replaceWith(reference.textContent ?? '')
  }
  // FR-ACCESS-012: a reference not available offline keeps its target
  // and loses the placeholder; other placeholders go entirely.
  stripOfflinePlaceholders(contents)
  return contents.innerHTML
}

function checklistEntriesInRange(
  frame: HTMLElement | null,
  range: Range,
): ChecklistClipboardEntry[] {
  const checklist = frame?.querySelector('.checklist')
  if (!checklist) return []
  const detail: PageCopyDetail = { range, entries: [] }
  checklist.dispatchEvent(new CustomEvent(PAGE_COPY_EVENT, { detail }))
  return detail.entries
}

/**
 * Multi-block selection collection, copy/cut/paste, rendered-text extraction,
 * and offline placeholder stripping for `PageSections.svelte`.
 */
export function createPageBlockClipboard(deps: PageBlockClipboardDeps) {
  // The page editor that should take focus at its own caret after a cut.
  let cutCaretHandle: RichTextSelectionHandle | null = null

  /** Whether a view shows a checklist, whose entries copy on their own. */
  function viewShowsChecklist(view: ViewBlockConfig): boolean {
    const target = deps.resolveView(view)
    return target.status === 'ready' && target.block.type === 'checklist'
  }

  /** Whether the page may cut entries out of the checklist in this frame. */
  function ownsChecklistIn(frame: HTMLElement): boolean {
    const owner = deps
      .getPageSections()
      .find((section) => section.id === frame.dataset.sectionWidgetFrame)
    return owner?.type === 'checklist'
  }

  /**
   * The blocks a selection that crosses opaque blocks covers, in page order.
   * Page text comes from the page editor. A checklist gives the entries inside
   * the selection, whether the selection covers it or only reaches into it; a
   * table or a view is copied only when the selection covers it wholly.
   */
  function pageSelectionBlocks(range: Range): {
    blocks: PageClipboardBlock[]
    rendered: (index: number) => string
  } {
    const bridge = deps.getBridgeElement()
    const pageEditor = bridge?.querySelector<HTMLElement>('[data-flow-editor]')
    const handle = [...deps.getFlowSelectionHandles().values()].find(
      (entry) => entry.dom === pageEditor,
    )
    const parts: Array<{
      id: string
      html: string
      widget: boolean
      whole: boolean
    }> = (handle?.copyPageRange?.(range) ?? []).map((part) => ({
      id: part.id,
      html: part.html,
      widget: part.widget !== undefined,
      whole: true,
    }))
    // An end of the selection inside a block is not part of the page text;
    // that block is only partly selected.
    const startId = widgetFrameId(range.startContainer)
    const endId = widgetFrameId(range.endContainer)
    if (startId) {
      parts.unshift({ id: startId, html: '', widget: true, whole: false })
    }
    if (endId && endId !== startId) {
      parts.push({ id: endId, html: '', widget: true, whole: false })
    }
    const pageSections = deps.getPageSections()
    const blocks: PageClipboardBlock[] = []
    const frames: Array<HTMLElement | null> = []
    for (const part of parts) {
      if (!part.widget) {
        blocks.push({ type: 'text', html: part.html })
        frames.push(null)
        continue
      }
      const section = pageSections.find((entry) => entry.id === part.id)
      if (!section || section.draft) continue
      const frame = widgetFrame(bridge, part.id)
      if (section.type === 'table') {
        if (!part.whole) continue
        blocks.push({ type: 'table', table: deps.tableConfigFor(section.id) })
        frames.push(frame)
        continue
      }
      if (section.type === 'image') {
        // FR-IMAGE-021: an image copies as its block, naming the same blob.
        if (!part.whole || !section.image) continue
        blocks.push({ type: 'image', image: section.image })
        frames.push(frame)
        continue
      }
      if (section.type === 'link') {
        // FR-LINK-031: a link block copies its link and stored preview.
        if (!part.whole || !section.link) continue
        blocks.push({ type: 'link', link: section.link })
        frames.push(frame)
        continue
      }
      if (section.type === 'canvas') {
        // FR-CANVAS-041, FR-CANVAS-239: a canvas is copied whole or not at all.
        if (!part.whole) continue
        blocks.push({ type: 'canvas', canvas: deps.canvasConfigFor(section.id) })
        frames.push(frame)
        continue
      }
      if (section.type === 'poll') {
        if (!part.whole) continue
        blocks.push({
          type: 'poll',
          poll: {
            poll: section.poll ?? { question: '' },
            options: deps
              .pollOptionsFor(section.id)
              .map((option) => ({ label: option.label })),
          },
        })
        frames.push(frame)
        continue
      }
      if (section.type === 'map') {
        // FR-MAP-034 (DR-0104): a map is copied whole with its child objects.
        if (!part.whole) continue
        blocks.push({
          type: 'map',
          map: deps.mapConfigFor?.(section.id) ?? {
            ...(section.height !== undefined ? { height: section.height } : {}),
            ...readMapDisplayFields(section),
            objects: [],
          },
        })
        frames.push(frame)
        continue
      }
      if (section.type === 'file') {
        if (!part.whole || !section.file) continue
        blocks.push({ type: 'file', file: section.file })
        frames.push(frame)
        continue
      }
      if (section.type === 'math') {
        if (!part.whole || !section.math) continue
        blocks.push({ type: 'math', math: section.math })
        frames.push(frame)
        continue
      }
      if (section.type === 'embed') {
        if (!part.whole || !section.embed) continue
        blocks.push({ type: 'embed', embed: section.embed })
        frames.push(frame)
        continue
      }
      if (section.type === 'comments') {
        if (!part.whole) continue
        blocks.push({
          type: 'comments',
          comments: {
            config: section.comments ?? {},
            entries: deps.commentsFor(section.id).map((entry) => ({
              id: entry.id,
              author: entry.author,
              body: entry.body,
              createdAt: entry.createdAt,
              ...(entry.editedAt ? { editedAt: entry.editedAt } : {}),
              ...(entry.resolved ? { resolved: true } : {}),
              ...(entry.replyTo ? { replyTo: entry.replyTo } : {}),
              ...(entry.likes.length > 0 ? { likes: [...entry.likes] } : {}),
              ...(entry.dislikes.length > 0
                ? { dislikes: [...entry.dislikes] }
                : {}),
              ...(entry.reactions.length > 0
                ? {
                    reactions: entry.reactions.map((reaction) => ({
                      emoji: reaction.emoji,
                      users: [...reaction.users],
                    })),
                  }
                : {}),
            })),
          },
        })
        frames.push(frame)
        continue
      }
      if (section.type !== 'checklist' && section.type !== 'view') continue
      // FR-CHECK-054: a checklist block copies as its entries, so a paste
      // makes a new list; only a view copies as a link to its source.
      const view = section.type === 'view' ? section.view : undefined
      if (view && (part.whole || !viewShowsChecklist(view))) {
        // A view is a link: copying the whole block copies the link, which
        // names the same block of the same page (DR-0037).
        if (!part.whole) continue
        blocks.push({ type: 'view', view })
        frames.push(frame)
        continue
      }
      const entries = checklistEntriesInRange(frame, range)
      if (entries.length === 0) continue
      blocks.push({ type: 'checklist', entries })
      frames.push(frame)
    }
    return {
      blocks,
      rendered: (index) => renderedBlockText(frames[index] ?? null),
    }
  }

  /**
   * FR-SECTION-068: a range that reaches into a checklist of the page from
   * outside and holds every entry of it covers that block, though it ends
   * inside it. Widen the range over the block, so the block goes as one
   * (FR-SECTION-058) and is not left without entries.
   */
  function widenOverCoveredChecklists(range: Range): Element[] {
    const widened: Element[] = []
    for (const end of ['start', 'end'] as const) {
      const node = end === 'start' ? range.startContainer : range.endContainer
      const frame = (
        node instanceof Element ? node : node.parentElement
      )?.closest<HTMLElement>('[data-section-widget-frame]')
      const checklist = frame?.querySelector('.checklist')
      if (!frame || !checklist || !ownsChecklistIn(frame)) continue
      // A selection inside one checklist is that checklist's own to cut.
      const other = end === 'start' ? range.endContainer : range.startContainer
      if (frame.contains(other)) continue
      const detail: PageCoversDetail = { range, covered: false }
      checklist.dispatchEvent(new CustomEvent(PAGE_COVERS_EVENT, { detail }))
      if (!detail.covered) continue
      if (end === 'start') range.setStartBefore(frame)
      else range.setEndAfter(frame)
      widened.push(checklist)
    }
    return widened
  }

  /**
   * Remove a cut selection that crosses opaque blocks. Page text belongs to
   * the page editor and checklist entries to their checklist. A table or a
   * view has no partial cut: it goes only when the selection covers it wholly.
   */
  function cutBridgedSelection(selection: Selection): void {
    const selected = selection.getRangeAt(0).cloneRange()
    const range = selected.cloneRange()
    const widened = widenOverCoveredChecklists(range)
    const bridge = deps.getBridgeElement()
    const pageEditor = bridge?.querySelector<HTMLElement>('[data-flow-editor]')
    const handle = [...deps.getFlowSelectionHandles().values()].find(
      (entry) => entry.dom === pageEditor,
    )
    // A block the selection wholly covers goes as one block, with everything
    // in it (FR-SECTION-058). Its entries are not also cut one by one: that
    // would be a second step to undo, taken from a block that is gone.
    const wholeBlocks = new Set(
      handle?.cutPageRange
        ? (handle.copyPageRange?.(range) ?? [])
            .filter((part) => part.widget !== undefined)
            .map((part) => part.id)
        : [],
    )
    for (const checklist of bridge?.querySelectorAll('.checklist') ?? []) {
      if (!range.intersectsNode(checklist)) continue
      const frame = checklist.closest<HTMLElement>(
        '[data-section-widget-frame]',
      )
      if (!frame || wholeBlocks.has(frame.dataset.sectionWidgetFrame ?? '')) {
        continue
      }
      // A view mirrors entries that another checklist owns; a cut that merely
      // passes over it must not remove them there.
      if (!ownsChecklistIn(frame)) continue
      checklist.dispatchEvent(
        new CustomEvent(PAGE_CUT_EVENT, { detail: { range } }),
      )
    }
    const undo = handle?.cutPageRange?.(range)
    if (undo) {
      deps.registerPageCutUndo(undo)
    } else if (wholeBlocks.size > 0) {
      // The page removed nothing, so no block went with it: the entries of a
      // checklist the range was widened over are still that checklist's to
      // cut.
      for (const checklist of widened) {
        checklist.dispatchEvent(
          new CustomEvent(PAGE_CUT_EVENT, { detail: { range: selected } }),
        )
      }
    }
    // Leave one caret where the cut started, as a cut inside one editor does.
    // The page editor already holds it when the cut started in page text; the
    // rendered range cannot be trusted once the cut content is gone.
    const startElement =
      range.startContainer instanceof Element
        ? range.startContainer
        : range.startContainer.parentElement
    if (undo && !startElement?.closest('[data-section-widget-frame]')) {
      cutCaretHandle = handle ?? null
      selection.removeAllRanges()
    } else if (!selection.isCollapsed) {
      selection.collapseToStart()
    }
  }

  /**
   * Copy or cut a selection that crosses blocks the page editor does not
   * hold. False leaves the selection to the checklist or editor it is in.
   */
  function copyPageSelection({ target, cut, data }: CopyRequest): boolean {
    const bridge = deps.getBridgeElement()
    const selection = window.getSelection()
    if (!deps.isBridgeActive() && !bridge?.contains(target)) {
      return false
    }
    let taken = false
    if (
      deps.isUsePageRoot() &&
      selection &&
      opaqueSelectionBoundary(bridge, selection)
    ) {
      // FR-SECTION-057: keep the block boundaries of the selection, so a
      // paste rebuilds the same blocks. Read them before a cut removes them.
      const copied = pageSelectionBlocks(selection.getRangeAt(0))
      const [first] = copied.blocks
      const image =
        copied.blocks.length === 1 && first?.type === 'image'
          ? first.image
          : null
      const plain = plainTextWithoutImages(bridge, selection)
      data.setData(
        'text/plain',
        // FR-IMAGE-025: text next to an image makes other applications paste
        // the text instead of the image.
        image
          ? ''
          : plain.trim() === ''
            ? pageClipboardText(copied.blocks, copied.rendered)
            : plain,
      )
      if (pageClipboardHasStructure(copied.blocks)) {
        data.setData(
          PAGE_CLIPBOARD_MIME,
          serializePageClipboard(copied.blocks),
        )
      }
      if (image) {
        // FR-IMAGE-025: one image block goes as the image too, for other
        // applications, as a browser copies an image.
        const blob = image.blob
        data.setData(
          'text/html',
          imageClipboardHtml(
            image,
            new URL(deps.blobUrl(blob), location.href).href,
          ),
        )
        // From the bytes the block shows, or the copy queued on this device;
        // never a new download (DR-0046). A block that shows nothing has no
        // queued copy either, and the write goes on without the image.
        const shown = shownImage(blob)
        const readQueuedImage = deps.getReadQueuedImage()
        data.setImage(
          shown
            ? () => Promise.resolve(shown)
            : () =>
                readQueuedImage
                  ? readQueuedImage(blob).then((queued) => {
                      if (!queued) throw new Error('The block shows no image')
                      return queued
                    })
                  : Promise.reject(new Error('The block shows no image')),
        )
      } else if (!cut) {
        // The page document can't serialize the contents of its widget atoms.
        // Use the rendered selection, leaving out editor controls and node IDs.
        data.setData('text/html', cleanCopiedSelectionHtml(selection.getRangeAt(0)))
      }
      // The browser must not delete DOM across independently owned editors;
      // each owner removes its own part of the range instead.
      taken = true
      if (cut && deps.isPageCanWrite()) cutBridgedSelection(selection)
    }
    // Whoever copies or cuts next needs the selection intact. Drop the
    // editable ancestor once that is done, before the next interaction.
    const anchor = deps.getBridgeAnchor()
    setTimeout(() => {
      if (deps.getBridgeAnchor() === anchor) deps.deactivateBridge(true)
      cutCaretHandle?.focusSelection?.()
      cutCaretHandle = null
    }, 0)
    return taken
  }

  /**
   * A paste while the caret is not in the page text: nothing has focus, or
   * a block of the page such as an image or a table does. Image files are
   * added right after that block, or at the end of the page (FR-IMAGE-027);
   * blocks copied in planrs pasted while a block has focus go there too
   * (FR-IMAGE-026). The page text and text fields take their own pastes. A
   * focused checklist checkbox is its checklist's focus, but copied checklist
   * entries stay the checklist's to paste (FR-CHECK). A paste as plain text
   * (Shift) is text only: no blocks and no images.
   */
  function pasteOutsidePageText({ data, event, plain }: PasteRequest): boolean {
    const bridge = deps.getBridgeElement()
    const handle = pageEditorHandle(deps.getFlowSelectionHandles())
    if (plain || !deps.isPageCanWrite() || !bridge || !handle?.pasteAfter) {
      return false
    }
    const active = document.activeElement
    const at = active && active !== document.body ? active : document.body
    if (takesTextPaste(at)) return false
    // FR-CANVAS-179, FR-CANVAS-180: a canvas, and the block objects on it,
    // take their own pastes.
    if (at.closest('[data-canvas-paste]')) return false
    // A paste elsewhere in the app, such as the sidebar, is not the page's.
    const inPage = bridge.contains(at)
    if (!inPage && !at.contains(bridge)) return false
    if (
      inPage &&
      at.closest('.checklist') &&
      parseChecklistClipboard(data.getData(CHECKLIST_CLIPBOARD_MIME))
    ) {
      return false
    }
    const blocks = inPage
      ? parsePageClipboard(data.getData(PAGE_CLIPBOARD_MIME))
      : null
    const files = blocks ? [] : transferImageFiles(event?.clipboardData ?? null)
    const text =
      event?.clipboardData?.getData('text/plain') ?? data.getData('text/plain')
    if (!blocks && (files.length === 0 || text.trim() !== '')) return false
    let block = inPage
      ? (at.closest<HTMLElement>('[data-page-section]')?.dataset.pageSection ??
        null)
      : null
    // Before a block (FR-SECTION-089) is right after the block above it.
    if (block !== null && at.matches('[data-block-start]')) {
      const sections = deps.getPageSections()
      const index = sections.findIndex((section) => section.id === block)
      block = sections[index - 1]?.id ?? block
    }
    return handle.pasteAfter(data, files, block)
  }

  return {
    copyPageSelection,
    pasteOutsidePageText,
  }
}
