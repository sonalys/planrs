import { revealCaretInView } from './caretScroll'
import { focusSectionTarget } from './focusNavigation'

function pageScope(from: Element | null): ParentNode {
  return (
    from?.closest('.page') ??
    document.querySelector('.main .page') ??
    document.querySelector('.main') ??
    document
  )
}

export function pageHeaderStops(from: Element | null): HTMLElement[] {
  const scope = pageScope(from)
  const title = scope.querySelector<HTMLElement>('.page-title-input')
  const rows = scope.querySelectorAll<HTMLElement>(
    '#page-properties-table [data-property-stop]',
  )
  return [...(title ? [title] : []), ...rows]
}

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

export function focusPageHeaderEnd(columnX: number | null): boolean {
  const last = pageHeaderStops(document.activeElement).at(-1)
  if (!last) return false
  focusPageHeaderStop(last, -1, columnX)
  return true
}
