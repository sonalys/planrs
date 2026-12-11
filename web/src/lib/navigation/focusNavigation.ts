import { tick } from 'svelte'
import { tryColumnId, tryTableRowKey } from '@/lib/models/ids'
import {
  parseTableCellFocusKey,
  type TableCellPosition,
  tableCellKey,
} from '@/lib/table/tableCells'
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
import { isReadOnlyField } from './readOnlyCaret'

/** Focusable fields inside an opaque page block, in document order. */
export const BLOCK_FIELD_SELECTOR =
  ':is(.rich-text-content, .heading-input, [data-table-column], .table-cell, .canvas-surface, .image-block-focus)'

/** The focusable fields inside page section `sectionId`. */
export function blockFields(sectionId: string): HTMLElement[] {
  const wrapper = document.querySelector<HTMLElement>(
    `[data-page-section="${CSS.escape(sectionId)}"]`,
  )
  if (!wrapper) return []
  const content =
    wrapper.querySelector<HTMLElement>('.page-block-content') ?? wrapper
  return [...content.querySelectorAll<HTMLElement>(BLOCK_FIELD_SELECTOR)]
}

/**
 * Hand a collapsed DOM point to the owning rich-text editor (`PLACE_CARET_EVENT`)
 * so the editor updates its selection state and focuses without momentarily
 * placing the caret at position 0 (FR-SECTION-142). Returns false when no
 * rich-text editor claimed the point.
 */
export function placeEditorCaret(
  node: Node,
  offset: number,
  selectNode = false,
): boolean {
  const target = node instanceof Element ? node : node.parentElement
  if (!target) return false
  const detail: PlaceCaretDetail = {
    node,
    offset,
    ...(selectNode ? { selectNode: true } : {}),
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

/**
 * Move the caret into a focusable section target. When `columnX` is known the
 * caret keeps its horizontal position, matching how a normal line move inside
 * one editor behaves.
 */
export function focusSectionTarget(
  target: HTMLElement,
  direction: -1 | 1,
  columnX: number | null = null,
): void {
  if (
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement
  ) {
    target.focus()
    const position =
      columnX !== null
        ? fieldOffsetForColumn(target, columnX)
        : direction < 0
          ? target.value.length
          : 0
    target.setSelectionRange(position, position)
    return
  }
  if (target.isContentEditable || isReadOnlyField(target)) {
    // FR-CHECK-098: a deferred checklist row (`content-visibility: auto`) has
    // no laid-out box until focused; only pre-focus in that case so visible
    // editors never visit offset 0 before caret placement (FR-SECTION-142).
    if (target.getBoundingClientRect().height === 0) {
      target.focus({ preventScroll: true })
    }
    const range =
      (columnX !== null
        ? contentEditableCaretRangeAtColumn(target, columnX, direction)
        : null) ?? boundaryRange(target, direction > 0)
    if (placeEditorCaret(range.startContainer, range.startOffset)) {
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
    return
  }
  target.focus()
}

export function focusKeyFromTarget(target: EventTarget | null): string | null {
  if (!(target instanceof Element)) return null
  const element = target.closest<HTMLElement>('[data-focus-key]')
  return element?.dataset.focusKey ?? null
}

/** Section key behind the caret, used when one editor owns several sections. */
export function focusKeyFromSelection(): string | null {
  const node = window.getSelection()?.anchorNode
  if (!node) return null
  const element = node instanceof Element ? node : node.parentElement
  return (
    element?.closest<HTMLElement>('[data-focus-key]')?.dataset.focusKey ?? null
  )
}

/**
 * Focus key to store in the URL. A checklist entry points at its containing
 * page section (skipping inner canvas embed virtual sections), so moving
 * between entries does not rewrite the deep link or leak an inner canvas
 * object id.
 */
export function routeFocusKeyFromTarget(
  target: EventTarget | null,
): string | null {
  const key = focusKeyFromTarget(target)
  if (key === null || !key.startsWith('checklist:')) return key
  if (!(target instanceof Element)) return key
  const section = target.closest<HTMLElement>(
    '[data-page-section]:not([data-canvas-embed]), [data-section-id]',
  )
  return section?.dataset.pageSection ?? section?.dataset.sectionId ?? key
}

/** Route focus key behind the caret, matching `routeFocusKeyFromTarget`. */
export function routeFocusKeyFromSelection(): string | null {
  const node = window.getSelection()?.anchorNode
  if (!node) return null
  const element = node instanceof Element ? node : node.parentElement
  return routeFocusKeyFromTarget(element)
}

/**
 * Resolve the table cell behind a focus target. The identity is built from
 * the row and column UUIDs, never their current order, so deep links and
 * awareness markers follow the logical cell when the table is reordered.
 */
export function tableCellPositionFromTarget(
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

/**
 * Cell focus is reported separately from text selections. While a cell's
 * editor has focus, the normal caret/selection awareness represents it
 * instead.
 */
export function cellFocusKeyFromTarget(
  target: EventTarget | null,
): string | null {
  const position = tableCellPositionFromTarget(target)
  return position ? tableCellKey(position.rowRef, position.columnId) : null
}

function keepsSectionFocus(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false
  return Boolean(
    target.closest(
      '[data-focus-key], [data-flow-editor], .floating, .tiptap-bubble-menu, .rich-text-toolbar, .rich-text-link-panel, .rich-text-colors',
    ),
  )
}

/**
 * Whether leaving a control should drop the section from the URL. A section
 * control that re-renders itself can leave focus on the body; the user is still
 * working in the same section, so keep its anchor instead of stripping it.
 */
export function shouldClearSectionFocus(target: EventTarget | null): boolean {
  return !keepsSectionFocus(target) && target !== document.body
}

export function focusElementForKey(key: string): HTMLElement | null {
  if (key === 'title') {
    return document.querySelector<HTMLElement>('.page-title-input')
  }
  const cellPosition = parseTableCellFocusKey(key)
  if (cellPosition) {
    return document.querySelector<HTMLElement>(
      `[data-table-cell="${CSS.escape(
        tableCellKey(cellPosition.rowRef, cellPosition.columnId),
      )}"]`,
    )
  }
  const wrapper = document.querySelector<HTMLElement>(
    `[data-focus-key="${CSS.escape(key)}"]`,
  )
  if (!wrapper) return null
  return (
    wrapper.querySelector<HTMLElement>('.rich-text-content, .heading-input') ??
    wrapper
  )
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

export function scrollToTarget(element: HTMLElement): void {
  const host = document.querySelector<HTMLElement>('.main')
  if (!host) {
    element.scrollIntoView({ behavior: 'smooth', block: 'start' })
    return
  }
  const top =
    element.getBoundingClientRect().top -
    host.getBoundingClientRect().top +
    host.scrollTop -
    82
  host.scrollTo({ top: Math.max(0, top), behavior: 'smooth' })
}

/**
 * Focuses the checklist draft row's label. Pass `draftKey` to wait for that
 * draft's own row: while one draft replaces another, the retired row is still
 * mounted for a moment and would otherwise take the focus with it.
 */
export function focusChecklistDraftLabel(
  sectionId?: string,
  draftKey?: string,
): boolean {
  const scope = sectionId
    ? document.querySelector<HTMLElement>(
        `[data-page-section="${CSS.escape(sectionId)}"]`,
      )
    : document
  const row = draftKey
    ? `[data-focus-key="checklist:draft"][data-checklist-key="${CSS.escape(draftKey)}"]`
    : '[data-focus-key="checklist:draft"]'
  const editor = scope?.querySelector<HTMLElement>(
    `${row} .rich-text-content`,
  )
  if (!editor) return false
  if (document.activeElement === editor) return true
  focusSectionTarget(editor, -1)
  return true
}

const COMPOUND_EDITOR = '.list-editor, .dict-editor'

/**
 * Action for a table cell editor: focuses its field as soon as the editor is
 * in the document, so focus never depends on guessing when it has rendered.
 */
export function focusTableCellEditorOnMount(editor: HTMLElement): void {
  // A list or dictionary editor names the field a writer starts in: the one
  // that adds the next item or entry. A list nested in a dictionary names one
  // too, so only the outermost editor's field counts. Another editor may name
  // one as well, as the colour picker does its hex field; failing that, an
  // editor starts in its first field.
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
  // Only text-like fields have a caret; a checkbox or date input throws.
  if (
    field instanceof HTMLTextAreaElement ||
    (field instanceof HTMLInputElement &&
      ['text', 'url', 'search', 'tel', 'password'].includes(field.type))
  ) {
    const position = field.value.length
    field.setSelectionRange(position, position)
  }
}

/**
 * Focus a table cell. A row can be shown by more than one block on a page (a
 * local table and a view of it), so pass the section the cell belongs to;
 * without it the first matching cell on the page is used.
 */
export function focusTableCell(
  rowRef: Parameters<typeof tableCellKey>[0],
  columnId: Parameters<typeof tableCellKey>[1],
  sectionId?: string | null,
): boolean {
  const cell = `[data-table-cell="${CSS.escape(tableCellKey(rowRef, columnId))}"]`
  const element = document.querySelector<HTMLElement>(
    sectionId
      ? `[data-page-section="${CSS.escape(sectionId)}"] ${cell}`
      : cell,
  )
  if (!element) return false
  element.focus()
  element.scrollIntoView?.({ block: 'nearest' })
  return true
}

export async function focusTextSection(id: string, attempt = 0): Promise<void> {
  await tick()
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
    return
  }
  const element = section?.querySelector<HTMLElement>('.rich-text-content')
  if (element) {
    element.focus()
    return
  }
  if (attempt < 20) {
    setTimeout(() => void focusTextSection(id, attempt + 1), 50)
  }
}

export function isTextEntryTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false
  // A caret position beside a block is editable only to show the caret
  // (FR-SECTION-097); it holds no text of its own to select or type into.
  if (isBlockCaret(target)) return false
  const input = target.closest('input')
  if (input instanceof HTMLInputElement) {
    // Checkboxes and radios have no text of their own; Ctrl+A on one should
    // fall through to the checklist entry that contains it.
    return input.type !== 'checkbox' && input.type !== 'radio'
  }
  return target.closest('textarea, [contenteditable="true"]') !== null
}

/**
 * Put the caret before a page block (FR-SECTION-089). Only writers have that
 * position; returns false when the block offers none.
 */
export function focusBlockStart(sectionId: string): boolean {
  const caret = document.querySelector<HTMLElement>(
    `[data-block-start="${CSS.escape(sectionId)}"]`,
  )
  if (!caret) return false
  caret.focus({ preventScroll: true })
  return true
}

/**
 * Put the caret after a page block (FR-SECTION-010). Only writers have that
 * position; returns false when the block offers none.
 */
export function focusBlockEnd(sectionId: string): boolean {
  const caret = document.querySelector<HTMLElement>(
    `[data-block-end="${CSS.escape(sectionId)}"]`,
  )
  if (!caret) return false
  caret.focus({ preventScroll: true })
  return true
}
