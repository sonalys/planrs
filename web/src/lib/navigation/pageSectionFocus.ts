import type { PageSectionEntry } from '@/lib/models/types'
import { caretColumnX } from '@/lib/editor/caretColumn'
import { revealCaretInView } from './caretScroll'
import {
  BLOCK_FIELD_SELECTOR,
  focusBlockEnd,
  focusBlockStart,
  focusSectionTarget,
} from './focusNavigation'

export type ArrowAxis = 'line' | 'character'
import {
  focusPageHeaderEnd,
  focusPageHeaderStop,
  pageHeaderStops,
} from './pageHeaderFocus'

export interface AdjacentSectionOptions {
  blocksOnly?: boolean

  columnX?: number | null
}

export function focusAdjacentPageSection(
  sections: readonly PageSectionEntry[],
  id: string,
  direction: -1 | 1,
  options: AdjacentSectionOptions = {},
): boolean {
  const columnX =
    options.columnX === undefined ? caretColumnX() : options.columnX
  const index = sections.findIndex((section) => section.id === id)
  if (direction < 0 && index === 0 && !options.blocksOnly) {
    return focusPageHeaderEnd(columnX)
  }
  const next = sections[index + direction]
  if (!next) return false
  const wrapper = document.querySelector<HTMLElement>(
    `[data-page-section="${CSS.escape(next.id)}"]`,
  )
  if (!wrapper) return false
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
  const commentsCard = content.querySelector<HTMLElement>('.comments-card')
  const candidates = commentsCard
    ? [...commentsCard.querySelectorAll<HTMLElement>('[data-comment-id]')]
    : [...content.querySelectorAll<HTMLElement>(BLOCK_FIELD_SELECTOR)]
  const target =
    direction < 0 ? candidates[candidates.length - 1] : candidates[0]
  if (!target) {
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

export function moveFromPageHeader(
  sections: readonly PageSectionEntry[],
  from: HTMLElement,
  direction: -1 | 1,
): boolean {
  const stops = pageHeaderStops(from)
  const index = stops.findIndex(
    (stop) => stop === from || stop.closest('tr')?.contains(from) === true,
  )
  if (index < 0) return false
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
    if (direction > 0) focusBlockEnd(sectionId, 1)
    return
  }
  const editor = checklistLabelEditor(sectionId, target.targetId)
  if (!editor) {
    focusAdjacentPageSection(sections, sectionId, direction, {
      blocksOnly: axis === 'character' && direction < 0,
      columnX,
    })
    return
  }
  focusSectionTarget(editor, direction, columnX)
}
