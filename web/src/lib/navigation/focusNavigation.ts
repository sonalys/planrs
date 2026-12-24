import { tick } from 'svelte'
import { tryColumnId, tryTableRowKey, tryUuid } from '@/lib/models/ids'
import { type TableCellPosition, tableCellKey } from '@/lib/table/tableCells'
import {
  REVEAL_TABLE_ROW_EVENT,
  type RevealTableRowDetail,
} from '@/lib/table/tableBodyEvents'
import { isBlockCaret } from '@/lib/editor/blockCaret'
import {
  contentEditableCaretRangeAtColumn,
  fieldOffsetForColumn,
  leafPoint,
} from '@/lib/editor/caretColumn'
import {
  PLACE_CARET_EVENT,
  type PlaceCaretDetail,
} from '@/lib/editor/richTextSelection'
import {
  clearScrollTrackingCanceler,
  registerScrollTrackingCanceler,
  revealCaretInView,
  type ScrollDirection,
  stopScrollTracking,
} from './caretScroll'
import { isReadOnlyField } from './readOnlyCaret'

export { stopScrollTracking }

export const BLOCK_FIELD_SELECTOR =
  ':is(.rich-text-content, .heading-input, [data-table-column], .table-cell, .canvas-surface, .map-surface, .image-block-focus, .recurring-nav-stop:not(:disabled))'

export function blockFields(sectionId: string): HTMLElement[] {
  const wrapper = document.querySelector<HTMLElement>(
    `[data-page-section="${CSS.escape(sectionId)}"]`,
  )
  if (!wrapper) return []
  const content =
    wrapper.querySelector<HTMLElement>('.page-block-content') ?? wrapper
  const commentsCard = content.querySelector<HTMLElement>('.comments-card')
  if (commentsCard) {
    return [...commentsCard.querySelectorAll<HTMLElement>('[data-comment-id]')]
  }
  return [
    ...content.querySelectorAll<HTMLElement>(BLOCK_FIELD_SELECTOR),
  ].filter((field) => !field.closest('.comments-card'))
}

export function placeEditorCaret(
  node: Node,
  offset: number,
  selectNode = false,
  inlineCode?: boolean,
): boolean {
  const target = node instanceof Element ? node : node.parentElement
  if (!target) return false
  const detail: PlaceCaretDetail = {
    node,
    offset,
    ...(selectNode ? { selectNode: true } : {}),
    ...(inlineCode !== undefined ? { inlineCode } : {}),
    placed: false,
  }
  target.dispatchEvent(
    new CustomEvent(PLACE_CARET_EVENT, { detail, bubbles: true }),
  )
  return detail.placed
}

function boundaryRange(target: HTMLElement, atStart: boolean): Range {
  const range = document.createRange()
  range.selectNodeContents(target)
  range.collapse(atStart)
  return range
}

export function focusSectionTarget(
  target: HTMLElement,
  direction: -1 | 1,
  columnX: number | null = null,
): void {
  if (
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement
  ) {
    target.focus({ preventScroll: true })
    const position =
      columnX !== null
        ? fieldOffsetForColumn(target, columnX)
        : direction < 0
          ? target.value.length
          : 0
    target.setSelectionRange(position, position)
    revealCaretInView(target, direction)
    return
  }
  if (target.isContentEditable || isReadOnlyField(target)) {
    if (target.getBoundingClientRect().height === 0) {
      target.focus({ preventScroll: true })
    }
    const range =
      (columnX !== null
        ? contentEditableCaretRangeAtColumn(target, columnX, direction)
        : null) ?? boundaryRange(target, direction > 0)
    if (placeEditorCaret(range.startContainer, range.startOffset)) {
      revealCaretInView(target, direction)
      return
    }
    const point = leafPoint(range.startContainer, range.startOffset)
    const selection = window.getSelection()
    selection?.setBaseAndExtent(
      point.node,
      point.offset,
      point.node,
      point.offset,
    )
    target.focus({ preventScroll: true })
    if (
      selection &&
      (selection.focusNode !== point.node ||
        selection.focusOffset !== point.offset ||
        !selection.isCollapsed)
    ) {
      selection.setBaseAndExtent(
        point.node,
        point.offset,
        point.node,
        point.offset,
      )
    }
    revealCaretInView(target, direction)
    return
  }
  target.focus({ preventScroll: true })
  revealCaretInView(target, direction)
}

export function focusKeyFromTarget(target: EventTarget | null): string | null {
  if (!(target instanceof Element)) return null
  const element = target.closest<HTMLElement>('[data-focus-key]')
  return element?.dataset.focusKey ?? null
}

export function focusKeyFromSelection(): string | null {
  const node = window.getSelection()?.anchorNode
  if (!node) return null
  const element = node instanceof Element ? node : node.parentElement
  return (
    element?.closest<HTMLElement>('[data-focus-key]')?.dataset.focusKey ?? null
  )
}

export function routeFocusKeyFromTarget(
  target: EventTarget | null,
): string | null {
  if (!(target instanceof Element)) return null

  const viewLink = target.closest<HTMLElement>('[data-view-link]')
  if (viewLink?.dataset.viewLink) return viewLink.dataset.viewLink

  const canvasView = target.closest<HTMLElement>('[data-canvas-embed="view"]')
  if (canvasView) {
    const outer = canvasView.closest<HTMLElement>(
      '[data-page-section]:not([data-canvas-embed]), [data-section-id]',
    )
    return (
      canvasView.closest<HTMLElement>('[data-canvas-object]')?.dataset
        .canvasObject ??
      outer?.dataset.pageSection ??
      outer?.dataset.sectionId ??
      null
    )
  }

  const cellPosition = tableCellPositionFromTarget(target, true)
  if (cellPosition) return cellPosition.rowRef

  const rowEl = target.closest<HTMLElement>('[data-table-row-ref]')
  if (rowEl?.dataset.tableRowRef) {
    return tryUuid(rowEl.dataset.tableRowRef) ?? rowEl.dataset.tableRowRef
  }

  const colEl = target.closest<HTMLElement>('[data-table-column]')
  if (colEl?.dataset.tableColumn) {
    return tryUuid(colEl.dataset.tableColumn) ?? colEl.dataset.tableColumn
  }
  const taskEl = target.closest<HTMLElement>('[data-task-id]')
  if (taskEl?.dataset.taskId) {
    return tryUuid(taskEl.dataset.taskId) ?? taskEl.dataset.taskId
  }
  const commentEl = target.closest<HTMLElement>('[data-comment-id]')
  if (commentEl?.dataset.commentId) {
    return tryUuid(commentEl.dataset.commentId) ?? commentEl.dataset.commentId
  }
  const checklistRowTarget = target.closest<HTMLElement>(
    '[data-checklist-target]',
  )?.dataset.checklistTarget
  if (checklistRowTarget && tryUuid(checklistRowTarget)) {
    return checklistRowTarget
  }

  const key = focusKeyFromTarget(target)
  if (key === 'title') return null
  if (key?.startsWith('checklist:')) {
    const entryId = key.slice('checklist:'.length)
    if (entryId !== 'draft' && tryUuid(entryId)) return entryId
    const checklist = target.closest<HTMLElement>(
      '[data-page-section], [data-section-id]',
    )
    return (
      checklist?.dataset.pageSection ?? checklist?.dataset.sectionId ?? null
    )
  }

  const canvasObject = target.closest<HTMLElement>('[data-canvas-object]')
  if (canvasObject?.dataset.canvasObject) {
    return canvasObject.dataset.canvasObject
  }

  if (key !== null) return key

  const section = target.closest<HTMLElement>(
    '[data-page-section], [data-section-id]',
  )
  return section?.dataset.pageSection ?? section?.dataset.sectionId ?? null
}

export function routeFocusKeyFromSelection(): string | null {
  const node = window.getSelection()?.anchorNode
  if (!node) return null
  const element = node instanceof Element ? node : node.parentElement
  return routeFocusKeyFromTarget(element)
}

function tableCellPositionFromTarget(
  target: EventTarget | null,
  includeEditor = false,
): TableCellPosition | null {
  if (!(target instanceof Element)) return null
  const cell = target.closest<HTMLElement>('[data-table-cell]')
  if (!cell) return null
  if (!includeEditor && target.closest('.table-cell-editor')) return null
  const rowRef = tryTableRowKey(cell.dataset.tableRowRef)
  const columnId = tryColumnId(cell.dataset.tableColumnId)
  if (!rowRef || !columnId) return null
  return { rowRef, columnId }
}

export function cellFocusKeyFromTarget(
  target: EventTarget | null,
): string | null {
  const position = tableCellPositionFromTarget(target, true)
  return position ? tableCellKey(position.rowRef, position.columnId) : null
}

function keepsSectionFocus(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false
  return Boolean(
    target.closest(
      '[data-focus-key], [data-flow-editor], .floating, .floating-menu, .reference-picker, .tiptap-bubble-menu, .rich-text-toolbar, .rich-text-link-panel, .rich-text-colors',
    ),
  )
}

export function shouldClearSectionFocus(target: EventTarget | null): boolean {
  return !keepsSectionFocus(target) && target !== document.body
}

export function focusElementForKey(key: string): HTMLElement | null {
  if (key === 'title') {
    return document.querySelector<HTMLElement>('.page-title-input')
  }
  const wrapper = document.querySelector<HTMLElement>(
    `[data-focus-key="${CSS.escape(key)}"]`,
  )
  if (!wrapper) return null
  const commentsCard = wrapper.querySelector<HTMLElement>('.comments-card')
  if (commentsCard) return commentsCard
  return (
    wrapper.querySelector<HTMLElement>(
      ':scope > .canvas-slot .canvas-surface',
    ) ??
    wrapper.querySelector<HTMLElement>(
      ':scope > .map-card-slot .map-surface',
    ) ??
    wrapper.querySelector<HTMLElement>('.rich-text-content, .heading-input') ??
    wrapper
  )
}

function preferredScrollBehavior(): ScrollBehavior {
  return typeof window !== 'undefined' &&
    window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
    ? 'instant'
    : 'smooth'
}

const flashTimers = new WeakMap<HTMLElement, ReturnType<typeof setTimeout>>()

export function flashTarget(element: HTMLElement): void {
  const existing = flashTimers.get(element)
  if (existing) clearTimeout(existing)
  element.classList.remove('section-target-flash')
  void element.offsetWidth
  element.classList.add('section-target-flash')
  flashTimers.set(
    element,
    setTimeout(() => {
      element.classList.remove('section-target-flash')
      flashTimers.delete(element)
    }, 1600),
  )
}

function computeTargetScrollTop(
  host: HTMLElement,
  element: HTMLElement,
): number {
  const top =
    element.getBoundingClientRect().top -
    host.getBoundingClientRect().top +
    host.scrollTop -
    82
  const maxScroll = Math.max(0, host.scrollHeight - host.clientHeight)
  return Math.max(0, Math.min(top, maxScroll))
}

const SCROLL_CANCEL_KEYS = new Set([
  'PageUp',
  'PageDown',
  'Home',
  'End',
  'ArrowUp',
  'ArrowDown',
  ' ',
])

export function scrollToTarget(
  element: HTMLElement,
  options: { settle?: boolean } = {},
): unknown {
  stopScrollTracking()
  const behavior = preferredScrollBehavior()
  const host = document.querySelector<HTMLElement>('.main')
  if (!host) {
    return element.scrollIntoView({ behavior, block: 'start' })
  }
  let lastDesired = computeTargetScrollTop(host, element)
  let lastScrollHeight = host.scrollHeight
  const result: unknown = host.scrollTo({ top: lastDesired, behavior })

  if (options.settle && typeof ResizeObserver !== 'undefined') {
    const pageShell = host.querySelector<HTMLElement>('.page-shell')
    const pageEl = host.querySelector<HTMLElement>('.page')
    let quietTimer: ReturnType<typeof setTimeout> | null = null
    let maxTimer: ReturnType<typeof setTimeout> | null = null
    let disposed = false

    const stop = () => {
      if (disposed) return
      disposed = true
      observer.disconnect()
      if (quietTimer !== null) clearTimeout(quietTimer)
      if (maxTimer !== null) clearTimeout(maxTimer)
      host.removeEventListener('wheel', stop, true)
      host.removeEventListener('touchstart', stop, true)
      host.removeEventListener('pointerdown', stop, true)
      window.removeEventListener('keydown', onKeydown, true)
      clearScrollTrackingCanceler(stop)
    }

    const onKeydown = (event: KeyboardEvent) => {
      if (SCROLL_CANCEL_KEYS.has(event.key)) stop()
    }

    const resetQuietTimer = () => {
      if (quietTimer !== null) clearTimeout(quietTimer)
      quietTimer = setTimeout(stop, 600)
    }

    const realign = () => {
      if (disposed || !element.isConnected) {
        stop()
        return
      }
      const nextDesired = computeTargetScrollTop(host, element)
      const nextScrollHeight = host.scrollHeight
      if (
        Math.abs(nextDesired - lastDesired) > 2 ||
        nextScrollHeight !== lastScrollHeight
      ) {
        lastDesired = nextDesired
        lastScrollHeight = nextScrollHeight
        host.scrollTo({ top: nextDesired, behavior: 'instant' })
        resetQuietTimer()
      }
    }

    const observer = new ResizeObserver(realign)
    if (pageShell) observer.observe(pageShell)
    if (pageEl && pageEl !== pageShell) observer.observe(pageEl)
    observer.observe(element)
    host.addEventListener('wheel', stop, { capture: true, passive: true })
    host.addEventListener('touchstart', stop, { capture: true, passive: true })
    host.addEventListener('pointerdown', stop, { capture: true, passive: true })
    window.addEventListener('keydown', onKeydown, { capture: true })
    resetQuietTimer()
    maxTimer = setTimeout(stop, 3000)
    registerScrollTrackingCanceler(stop)
  }

  return result
}

export function scrollIntoContainer(
  container: HTMLElement,
  element: HTMLElement,
): unknown {
  const containerRect = container.getBoundingClientRect()
  const targetRect = element.getBoundingClientRect()
  const scaleY =
    container.offsetHeight > 0 && containerRect.height > 0
      ? containerRect.height / container.offsetHeight
      : 1
  const scaleX =
    container.offsetWidth > 0 && containerRect.width > 0
      ? containerRect.width / container.offsetWidth
      : 1
  const relTop = (targetRect.top - containerRect.top) / scaleY
  const relLeft = (targetRect.left - containerRect.left) / scaleX
  const targetHeight = targetRect.height / scaleY
  const targetWidth = targetRect.width / scaleX
  const nextTop =
    relTop +
    container.scrollTop -
    Math.max(0, (container.clientHeight - targetHeight) / 2)
  const nextLeft =
    relLeft +
    container.scrollLeft -
    Math.max(0, (container.clientWidth - targetWidth) / 2)
  return container.scrollTo({
    top: Math.max(0, nextTop),
    left: Math.max(0, nextLeft),
    behavior: preferredScrollBehavior(),
  })
}

export function focusChecklistDraftLabel(
  sectionId?: string,
  draftKey?: string,
  direction: -1 | 1 = -1,
): boolean {
  const scope = sectionId
    ? document.querySelector<HTMLElement>(
        `[data-page-section="${CSS.escape(sectionId)}"]`,
      )
    : document
  const row = draftKey
    ? `[data-focus-key="checklist:draft"][data-checklist-key="${CSS.escape(draftKey)}"]`
    : '[data-focus-key="checklist:draft"]'
  const editor = scope?.querySelector<HTMLElement>(`${row} .rich-text-content`)
  if (!editor) return false
  if (document.activeElement === editor) return true
  focusSectionTarget(editor, direction)
  return true
}

const COMPOUND_EDITOR = '.list-editor, .dict-editor'

export function focusTableCellEditorOnMount(editor: HTMLElement): void {
  const compound = editor.querySelector<HTMLElement>(COMPOUND_EDITOR)
  const start = compound
    ? [...compound.querySelectorAll<HTMLElement>('[data-editor-start]')].find(
        (candidate) => candidate.closest(COMPOUND_EDITOR) === compound,
      )
    : editor.querySelector<HTMLElement>('[data-editor-start]')
  const field =
    start ??
    editor.querySelector<HTMLElement>(
      'textarea, input:not([type="hidden"]), select',
    )
  if (!field) return
  field.focus()
  if (
    field instanceof HTMLTextAreaElement ||
    (field instanceof HTMLInputElement &&
      ['text', 'url', 'search', 'tel', 'password'].includes(field.type))
  ) {
    const position = field.value.length
    field.setSelectionRange(position, position)
  }
}

export function focusTableCell(
  rowRef: Parameters<typeof tableCellKey>[0],
  columnId: Parameters<typeof tableCellKey>[1],
  sectionId?: string | null,
  scrollDirection?: ScrollDirection,
): boolean {
  const cell = `[data-table-cell="${CSS.escape(tableCellKey(rowRef, columnId))}"]`
  const selector = sectionId
    ? `[data-page-section="${CSS.escape(sectionId)}"] ${cell}`
    : cell
  let element = document.querySelector<HTMLElement>(selector)
  if (!element) {
    const scope = sectionId
      ? document.querySelector<HTMLElement>(
          `[data-page-section="${CSS.escape(sectionId)}"] table.data-table`,
        )
      : null
    const tables = scope
      ? [scope]
      : [...document.querySelectorAll<HTMLElement>('table.data-table')]
    for (const table of tables) {
      const detail: RevealTableRowDetail = { rowRef, revealed: false }
      table.dispatchEvent(
        new CustomEvent<RevealTableRowDetail>(REVEAL_TABLE_ROW_EVENT, {
          detail,
        }),
      )
      if (detail.revealed) break
    }
    element = document.querySelector<HTMLElement>(selector)
  }
  if (!element) return false
  element.focus({ preventScroll: true })
  revealCaretInView(element, scrollDirection)
  return true
}

function focusMountedTextSection(id: string): boolean {
  if (typeof document === 'undefined') return false
  const section = document.querySelector<HTMLElement>(
    `[data-page-section="${CSS.escape(id)}"]`,
  )
  const flowEditor = section?.closest<HTMLElement>('[data-flow-editor]')
  if (flowEditor) {
    flowEditor.dispatchEvent(
      new CustomEvent('planrs-focus-section', {
        bubbles: true,
        detail: { id },
      }),
    )
    return true
  }
  const element = section?.querySelector<HTMLElement>('.rich-text-content')
  if (element) {
    element.focus()
    return true
  }
  return false
}

export async function focusTextSection(id: string, attempt = 0): Promise<void> {
  if (typeof document === 'undefined') return
  if (focusMountedTextSection(id)) return
  await tick()
  if (typeof document === 'undefined') return
  if (focusMountedTextSection(id)) return
  if (attempt < 20) {
    setTimeout(() => void focusTextSection(id, attempt + 1), 50)
  }
}

export function isTextEntryTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false
  if (isBlockCaret(target)) return false
  const input = target.closest('input')
  if (input instanceof HTMLInputElement) {
    return input.type !== 'checkbox' && input.type !== 'radio'
  }
  return target.closest('textarea, [contenteditable="true"]') !== null
}

export function focusBlockStart(
  sectionId: string,
  scrollDirection?: ScrollDirection,
): boolean {
  const caret = document.querySelector<HTMLElement>(
    `[data-block-start="${CSS.escape(sectionId)}"]`,
  )
  if (!caret) return false
  caret.focus({ preventScroll: true })
  if (scrollDirection !== undefined) revealCaretInView(caret, scrollDirection)
  return true
}

export function focusBlockEnd(
  sectionId: string,
  scrollDirection?: ScrollDirection,
): boolean {
  const caret = document.querySelector<HTMLElement>(
    `[data-block-end="${CSS.escape(sectionId)}"]`,
  )
  if (!caret) return false
  caret.focus({ preventScroll: true })
  if (scrollDirection !== undefined) revealCaretInView(caret, scrollDirection)
  return true
}
