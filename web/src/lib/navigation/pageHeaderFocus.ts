import { revealCaretInView } from './caretScroll'
import { focusSectionTarget } from './focusNavigation'

/**
 * The arrow-key stops above a page's blocks.
 *
 * Between the page title and the page's first block sits the page
 * properties table. While it is expanded, each of its rows is a stop of its
 * own, and for a writer the new-property row is the last one; the arrow keys
 * walk them as they walk the page's lines (FR-SECTION-108, FR-SECTION-109,
 * FR-PROP-072, FR-PROP-073).
 */

/**
 * The page `from` is on: the open page's view when `from` is inside it,
 * else the page's scroller, else the whole document (a test without the
 * app's shell).
 */
function pageScope(from: Element | null): ParentNode {
  return (
    from?.closest('.page') ??
    document.querySelector('.main .page') ??
    document.querySelector('.main') ??
    document
  )
}

/** The stops above the page's blocks that `from` is on, top to bottom. */
export function pageHeaderStops(from: Element | null): HTMLElement[] {
  const scope = pageScope(from)
  const title = scope.querySelector<HTMLElement>('.page-title-input')
  // The table is only in the page while it is expanded. `PageProperties`
  // marks each property row and the new-property name field as a stop.
  const rows = scope.querySelectorAll<HTMLElement>(
    '#page-properties-table [data-property-stop]',
  )
  return [...(title ? [title] : []), ...rows]
}

/**
 * Focus a stop. A text field keeps the caret's column; anything else is
 * focused whole and brought into view.
 */
export function focusPageHeaderStop(
  stop: HTMLElement,
  direction: -1 | 1,
  columnX: number | null,
): void {
  if (stop instanceof HTMLInputElement) {
    focusSectionTarget(stop, direction, columnX)
    return
  }
  stop.focus({ preventScroll: true })
  revealCaretInView(stop, direction)
}

/**
 * FR-SECTION-109: ArrowUp out of the page's first block lands on the last
 * stop above it. Returns false when the page shows none.
 */
export function focusPageHeaderEnd(columnX: number | null): boolean {
  const last = pageHeaderStops(document.activeElement).at(-1)
  if (!last) return false
  focusPageHeaderStop(last, -1, columnX)
  return true
}
