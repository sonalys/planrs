import { focusSectionTarget } from './focusNavigation'

/**
 * The arrow-key stops above a page's blocks.
 *
 * Between the page title and the page's first block sits the page
 * properties table. While it is expanded, each of its rows is a stop of its
 * own, and for a writer the new-property name field is the last one; the
 * arrow keys walk them as they walk the page's lines (FR-SECTION-108,
 * FR-SECTION-109, FR-PROP-072, FR-PROP-073).
 */

/** The stops above the page's blocks, top to bottom. */
export function pageHeaderStops(): HTMLElement[] {
  const title = document.querySelector<HTMLElement>('.page-title-input')
  // The table is only in the page while it is expanded. `PageProperties`
  // marks each property row and the new-property name field as a stop.
  const rows = document.querySelectorAll<HTMLElement>(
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
  stop.scrollIntoView({ block: 'nearest', inline: 'nearest' })
}

/**
 * FR-SECTION-109: ArrowUp out of the page's first block lands on the last
 * stop above it. Returns false when the page shows none.
 */
export function focusPageHeaderEnd(columnX: number | null): boolean {
  const last = pageHeaderStops().at(-1)
  if (!last) return false
  focusPageHeaderStop(last, -1, columnX)
  return true
}
