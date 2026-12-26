import type { DocumentId } from '@/lib/models/ids'
import { readMapDisplayFields } from '@/lib/models/map/mapDisplay'
import type { CommentEntryState } from '@/lib/models/page/comments'
import type { PollOptionState } from '@/lib/models/page/poll'
import type { RecurringTaskState } from '@/lib/models/page/recurring'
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
import {
  clipboardImageFiles,
  clipboardTextAccompaniesImages,
} from './imageFiles'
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
  recurringTasksFor?: (sectionId: string) => readonly RecurringTaskState[]
  resolveView: (view: ViewBlockConfig) => ViewTarget
  blobUrl: (id: DocumentId) => string
  getReadQueuedImage: () =>
    | ((id: DocumentId) => Promise<Blob | null>)
    | undefined
  registerPageCutUndo: (undo: () => void) => void
}

function takesTextPaste(element: Element): boolean {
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

function renderedBlockText(frame: HTMLElement | null): string {
  if (!frame || frame.querySelector('.image-section')) return ''
  const rows = [...frame.querySelectorAll('tr, .check-row')]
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

export function createPageBlockClipboard(deps: PageBlockClipboardDeps) {
  let cutCaretHandle: RichTextSelectionHandle | null = null

  function viewShowsChecklist(view: ViewBlockConfig): boolean {
    const target = deps.resolveView(view)
    return target.status === 'ready' && target.block.type === 'checklist'
  }

  function ownsChecklistIn(frame: HTMLElement): boolean {
    const owner = deps
      .getPageSections()
      .find((section) => section.id === frame.dataset.sectionWidgetFrame)
    return owner?.type === 'checklist'
  }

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
        if (!part.whole || !section.image) continue
        blocks.push({ type: 'image', image: section.image })
        frames.push(frame)
        continue
      }
      if (section.type === 'link') {
        if (!part.whole || !section.link) continue
        blocks.push({ type: 'link', link: section.link })
        frames.push(frame)
        continue
      }
      if (section.type === 'canvas') {
        if (!part.whole) continue
        blocks.push({
          type: 'canvas',
          canvas: deps.canvasConfigFor(section.id),
        })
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
      if (section.type === 'recurring') {
        if (!part.whole) continue
        blocks.push({
          type: 'recurring',
          recurring: {
            config: section.recurring ?? {},
            tasks: (deps.recurringTasksFor?.(section.id) ?? []).map((task) => ({
              title: task.title,
              schedule: { ...task.schedule },
              scheduleMode: task.scheduleMode,
              rotationMode: task.rotationMode,
              ...(task.poolMode === 'exclude' ? { poolMode: task.poolMode } : {}),
              assignees: [...task.assignees],
              ...(task.assigneeGroups && task.assigneeGroups.length > 0
                ? { assigneeGroups: [...task.assigneeGroups] }
                : {}),
              rotateAfter: task.rotateAfter,
              rotationSeed: task.rotationSeed,
              createdAt: task.createdAt,
              ...(task.nextDueAt
                ? {
                    nextDueAt: task.nextDueAt,
                    nextDueCount: task.nextDueCount ?? 1,
                  }
                : {}),
              ...(task.nextAssignee
                ? {
                    nextAssignee: task.nextAssignee,
                    nextAssigneeCount: task.nextAssigneeCount ?? 1,
                  }
                : {}),
              completions: task.completions.map((completion) => ({
                count: completion.count,
                completedBy: completion.completedBy,
                completedAt: completion.completedAt,
                ...(completion.scheduledFor
                  ? { scheduledFor: completion.scheduledFor }
                  : {}),
              })),
            })),
          },
        })
        frames.push(frame)
        continue
      }
      if (section.type !== 'checklist' && section.type !== 'view') continue
      const view = section.type === 'view' ? section.view : undefined
      if (view && (part.whole || !viewShowsChecklist(view))) {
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

  function widenOverCoveredChecklists(range: Range): Element[] {
    const widened: Element[] = []
    for (const end of ['start', 'end'] as const) {
      const node = end === 'start' ? range.startContainer : range.endContainer
      const frame = (
        node instanceof Element ? node : node.parentElement
      )?.closest<HTMLElement>('[data-section-widget-frame]')
      const checklist = frame?.querySelector('.checklist')
      if (!frame || !checklist || !ownsChecklistIn(frame)) continue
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

  function cutBridgedSelection(selection: Selection): void {
    const selected = selection.getRangeAt(0).cloneRange()
    const range = selected.cloneRange()
    const widened = widenOverCoveredChecklists(range)
    const bridge = deps.getBridgeElement()
    const pageEditor = bridge?.querySelector<HTMLElement>('[data-flow-editor]')
    const handle = [...deps.getFlowSelectionHandles().values()].find(
      (entry) => entry.dom === pageEditor,
    )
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
      if (!ownsChecklistIn(frame)) continue
      checklist.dispatchEvent(
        new CustomEvent(PAGE_CUT_EVENT, { detail: { range } }),
      )
    }
    const undo = handle?.cutPageRange?.(range)
    if (undo) {
      deps.registerPageCutUndo(undo)
    } else if (wholeBlocks.size > 0) {
      for (const checklist of widened) {
        checklist.dispatchEvent(
          new CustomEvent(PAGE_CUT_EVENT, { detail: { range: selected } }),
        )
      }
    }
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

  function copyPageSelection({ target, cut, data }: CopyRequest): boolean {
    const active = document.activeElement
    if (
      target instanceof HTMLInputElement ||
      target instanceof HTMLTextAreaElement ||
      target instanceof HTMLSelectElement ||
      target.closest('.table-cell-editor') !== null ||
      active instanceof HTMLInputElement ||
      active instanceof HTMLTextAreaElement ||
      active instanceof HTMLSelectElement ||
      active?.closest('.table-cell-editor') != null
    ) {
      return false
    }
    const activeCanvas = active?.closest('[data-canvas]') ?? null
    if (
      activeCanvas &&
      target.closest('[data-canvas]') === activeCanvas &&
      !deps.isBridgeActive()
    ) {
      return false
    }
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
      const copied = pageSelectionBlocks(selection.getRangeAt(0))
      const [first] = copied.blocks
      const image =
        copied.blocks.length === 1 && first?.type === 'image'
          ? first.image
          : null
      const plain = plainTextWithoutImages(bridge, selection)
      data.setData(
        'text/plain',
        image
          ? ''
          : plain.trim() === ''
            ? pageClipboardText(copied.blocks, copied.rendered)
            : plain,
      )
      if (pageClipboardHasStructure(copied.blocks)) {
        data.setData(PAGE_CLIPBOARD_MIME, serializePageClipboard(copied.blocks))
      }
      if (image) {
        const blob = image.blob
        data.setData(
          'text/html',
          imageClipboardHtml(
            image,
            new URL(deps.blobUrl(blob), location.href).href,
          ),
        )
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
        data.setData(
          'text/html',
          cleanCopiedSelectionHtml(selection.getRangeAt(0)),
        )
      }
      taken = true
      if (cut && deps.isPageCanWrite()) cutBridgedSelection(selection)
    }
    const anchor = deps.getBridgeAnchor()
    setTimeout(() => {
      if (deps.getBridgeAnchor() === anchor) deps.deactivateBridge(true)
      cutCaretHandle?.focusSelection?.()
      cutCaretHandle = null
    }, 0)
    return taken
  }

  function pasteOutsidePageText({ data, event, plain }: PasteRequest): boolean {
    const bridge = deps.getBridgeElement()
    const handle = pageEditorHandle(deps.getFlowSelectionHandles())
    if (plain || !deps.isPageCanWrite() || !bridge || !handle?.pasteAfter) {
      return false
    }
    const active = document.activeElement
    const at = active && active !== document.body ? active : document.body
    if (takesTextPaste(at)) return false
    if (
      at.closest(
        '[data-canvas-paste], [data-map-paste], .canvas-root.expanded, .map-card.expanded',
      )
    ) {
      return false
    }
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
    const files = blocks
      ? []
      : clipboardImageFiles(event?.clipboardData ?? null, data)
    const text =
      event?.clipboardData?.getData('text/plain') || data.getData('text/plain')
    const html =
      event?.clipboardData?.getData('text/html') || data.getData('text/html')
    if (
      !blocks &&
      (files.length === 0 || !clipboardTextAccompaniesImages(files, text, html))
    ) {
      return false
    }
    let block = inPage
      ? (at.closest<HTMLElement>('[data-page-section]')?.dataset.pageSection ??
        null)
      : null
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
