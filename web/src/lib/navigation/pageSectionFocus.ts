import type { PageSectionEntry } from '@/lib/models/types'
import { caretColumnX } from '@/lib/editor/caretColumn'
import { revealCaretInView } from './caretScroll'
import {
  BLOCK_FIELD_SELECTOR,
  focusBlockEnd,
  focusBlockStart,
  focusSectionTarget,
} from './focusNavigation'

/** Whether an arrow move stepped across lines (Up/Down) or characters (Left/Right). */
export type ArrowAxis = 'line' | 'character'
import {
  focusPageHeaderEnd,
  focusPageHeaderStop,
  pageHeaderStops,
} from './pageHeaderFocus'

export interface AdjacentSectionOptions {
  /**
   * Land in a neighbouring block only: a block that is about to be removed
   * (FR-SECTION-110) and a sideways move (FR-SECTION-111) never send the
   * caret up into the page title or the properties table.
   */
  blocksOnly?: boolean
  /** The caret column to keep; the focused element's caret when omitted. */
  columnX?: number | null
}

/**
 * Move focus from one page section into its neighbor.
 *
 * The neighbor can be its own editor (a checklist or a standalone heading), or
 * a virtual section inside the shared flow editor. In both cases the caret keeps
 * its horizontal position so crossing a section boundary feels like an ordinary
 * line move. Above the page's first block the neighbor is the last stop above
 * the blocks: the page properties table's last row, or the page title
 * (FR-SECTION-109).
 */
export function focusAdjacentPageSection(
  sections: readonly PageSectionEntry[],
  id: string,
  direction: -1 | 1,
  options: AdjacentSectionOptions = {},
): boolean {
  const columnX =
    options.columnX === undefined ? caretColumnX() : options.columnX
  const index = sections.findIndex((section) => section.id === id)
  if (
    direction < 0 &&
    index === 0 &&
    !options.blocksOnly
  ) {
    return focusPageHeaderEnd(columnX)
  }
  const next = sections[index + direction]
  if (!next) return false
  const wrapper = document.querySelector<HTMLElement>(
    `[data-page-section="${CSS.escape(next.id)}"]`,
  )
  if (!wrapper) return false
  // Only an inline text/heading section is a ProseMirror section node. An
  // opaque section (checklist, table, view) lives inside the same root but
  // owns its own editable widgets, so focus goes to its first or last control.
  // An image block takes focus itself (FR-IMAGE-028).
  const flowEditor = wrapper.classList.contains('flow-section')
    ? wrapper.closest<HTMLElement>('[data-flow-editor]')
    : null
  if (flowEditor) {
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
      // A writer's column headers come first in a table (FR-TABLE-091).
      BLOCK_FIELD_SELECTOR,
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
    end.focus({ preventScroll: true })
    revealCaretInView(end, direction)
    return true
  }
  focusSectionTarget(target, direction, columnX)
  return true
}

/**
 * Arrow-key move from a stop above the page's blocks (FR-SECTION-108,
 * FR-PROP-072, FR-PROP-073): to the next or previous stop, or past the last
 * one into the page's first block. Returns false when nothing took focus, so
 * the key keeps its own behavior.
 */
export function moveFromPageHeader(
  sections: readonly PageSectionEntry[],
  from: HTMLElement,
  direction: -1 | 1,
): boolean {
  const stops = pageHeaderStops(from)
  // A field of the new-property row moves as the row its name field stands
  // for (FR-PROP-077).
  const index = stops.findIndex(
    (stop) => stop === from || stop.closest('tr')?.contains(from) === true,
  )
  if (index < 0) return false
  // Only a text field has a caret column to keep; a focused row has none.
  const columnX =
    from instanceof HTMLInputElement && from === document.activeElement
      ? caretColumnX()
      : null
  const next = stops[index + direction]
  if (next) {
    focusPageHeaderStop(next, direction, columnX)
    return true
  }
  if (direction < 0) return false
  return focusAdjacentPageSection(sections, '', 1, { columnX })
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
  axis?: ArrowAxis
}

/**
 * Move between checklist labels, or out of the checklist and into the
 * neighboring page section. Vertical moves keep the caret column; character
 * moves land at the start or end of the next entry or onto the block's edge
 * caret (FR-CHECK-101, FR-CHECK-102).
 */
export function focusAdjacentChecklistEntry(
  options: ChecklistNavigationOptions,
): void {
  const {
    sections,
    sectionId,
    items,
    itemKey,
    direction,
    axis = 'line',
  } = options
  const columnX = axis === 'character' ? null : caretColumnX()
  const index = items.findIndex((item) => item.key === itemKey)
  const target = items[index + direction]
  if (!target) {
    if (axis === 'character') {
      if (
        direction < 0
          ? focusBlockStart(sectionId, -1)
          : focusBlockEnd(sectionId, 1)
      ) {
        return
      }
      focusAdjacentPageSection(sections, sectionId, direction, {
        blocksOnly: direction < 0,
        columnX: null,
      })
      return
    }
    if (focusAdjacentPageSection(sections, sectionId, direction)) return
    // FR-SECTION-029: an arrow key never adds a block. Past the last block
    // the caret stops after it, where Enter starts a new line.
    if (direction > 0) focusBlockEnd(sectionId, 1)
    return
  }
  const editor = checklistLabelEditor(sectionId, target.targetId)
  if (!editor) {
    // The next entry has no label editor to land in (it is still loading, or
    // it is redacted). Leave the block instead of trapping the caret here.
    focusAdjacentPageSection(sections, sectionId, direction, {
      blocksOnly: axis === 'character' && direction < 0,
      columnX,
    })
    return
  }
  focusSectionTarget(editor, direction, columnX)
}
