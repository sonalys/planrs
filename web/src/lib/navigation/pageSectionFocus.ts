import type { PageSectionEntry } from '@/lib/models/types'
import { caretColumnX } from './caretColumn'
import {
  focusBlockEnd,
  focusSectionTarget,
  scrollToTarget,
} from './focusNavigation'

/**
 * Move focus from one page section into its neighbor.
 *
 * The neighbor can be its own editor (a checklist or a standalone heading), or
 * a virtual section inside the shared flow editor. In both cases the caret keeps
 * its horizontal position so crossing a section boundary feels like an ordinary
 * line move.
 */
export function focusAdjacentPageSection(
  sections: readonly PageSectionEntry[],
  id: string,
  direction: -1 | 1,
): boolean {
  const index = sections.findIndex((section) => section.id === id)
  const next = sections[index + direction]
  if (!next) return false
  const wrapper = document.querySelector<HTMLElement>(
    `[data-page-section="${CSS.escape(next.id)}"]`,
  )
  if (!wrapper) return false
  const columnX = caretColumnX()
  // Only an inline text/heading section is a ProseMirror section node. An
  // opaque section (checklist, table, view) lives inside the same root but
  // owns its own editable widgets, so focus goes to its first or last control.
  // An image block takes focus itself (FR-IMAGE-028).
  const flowEditor = wrapper.classList.contains('flow-section')
    ? wrapper.closest<HTMLElement>('[data-flow-editor]')
    : null
  if (flowEditor) {
    scrollToTarget(wrapper)
    flowEditor.dispatchEvent(
      new CustomEvent('planrs-focus-section', {
        bubbles: true,
        detail: { id: next.id, atEnd: direction < 0, columnX },
      }),
    )
    return true
  }
  const content =
    wrapper.querySelector<HTMLElement>('.page-block-content') ?? wrapper
  const candidates = [
    ...content.querySelectorAll<HTMLElement>(
      '.rich-text-content, .heading-input, .table-cell, .canvas-surface, .image-block-focus',
    ),
  ]
  const target =
    direction < 0 ? candidates[candidates.length - 1] : candidates[0]
  if (!target) {
    // A block with no field of its own: the caret stops after it, where
    // Backspace removes it and the next arrow key moves on.
    const end = wrapper.querySelector<HTMLElement>(
      `[data-block-end="${CSS.escape(next.id)}"]`,
    )
    if (!end) return false
    scrollToTarget(wrapper)
    end.focus()
    return true
  }
  scrollToTarget(wrapper)
  focusSectionTarget(target, direction, columnX)
  return true
}

interface ChecklistFocusItem {
  key: string
  targetId: string
}

/** Checklist labels repeat across sections; always target this one. */
export function checklistLabelEditor(
  sectionId: string,
  targetId: string,
): HTMLElement | null {
  const scope = document.querySelector<HTMLElement>(
    `[data-page-section="${CSS.escape(sectionId)}"]`,
  )
  return (
    scope?.querySelector<HTMLElement>(
      `[data-focus-key="checklist:${CSS.escape(targetId)}"] .rich-text-content`,
    ) ?? null
  )
}

interface ChecklistNavigationOptions {
  sections: readonly PageSectionEntry[]
  sectionId: string
  items: readonly ChecklistFocusItem[]
  itemKey: string
  direction: -1 | 1
}

/**
 * Move between checklist labels, or out of the checklist and into the
 * neighboring page section. Every move keeps the caret column.
 */
export function focusAdjacentChecklistEntry(
  options: ChecklistNavigationOptions,
): void {
  const { sections, sectionId, items, itemKey, direction } = options
  const index = items.findIndex((item) => item.key === itemKey)
  const target = items[index + direction]
  if (!target) {
    if (focusAdjacentPageSection(sections, sectionId, direction)) return
    // FR-SECTION-029: an arrow key never adds a block. Past the last block
    // the caret stops after it, where Enter starts a new line.
    if (direction > 0) focusBlockEnd(sectionId)
    return
  }
  const editor = checklistLabelEditor(sectionId, target.targetId)
  if (!editor) {
    // The next entry has no label editor to land in (it is still loading, or
    // it is redacted). Leave the block instead of trapping the caret here.
    focusAdjacentPageSection(sections, sectionId, direction)
    return
  }
  scrollToTarget(editor)
  focusSectionTarget(editor, direction, caretColumnX())
}
