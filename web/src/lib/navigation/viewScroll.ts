/**
 * Scroll-reset policy when switching top-level views inside `.main`
 * (DR-0109, FR-NAV-025). Pure helper with zero `@/lib/app/` dependencies.
 */

export type ViewScrollOutcome =
  | 'none'
  | 'reset'
  | 'preserve-anchor'
  | 'reset-and-restore'

export function syncMainScrollOnViewChange(
  mainElement: HTMLElement | null,
  previousViewKey: string | null,
  nextViewKey: string,
  focusedSectionKey: string | null,
  restoreFocus?: (focusKey: string) => void,
): ViewScrollOutcome {
  if (
    previousViewKey === null ||
    previousViewKey === nextViewKey ||
    !mainElement
  ) {
    return 'none'
  }
  if (nextViewKey.startsWith('page:') && focusedSectionKey) {
    // Returning to a page from an overlay view (`settings:` or `automations:`)
    // must discard the overlay's leftover scroll offset and re-align to the
    // page's focused block; direct page deep-links let restoreFocusKey own it.
    if (
      previousViewKey.startsWith('settings:') ||
      previousViewKey.startsWith('automations:')
    ) {
      mainElement.scrollTop = 0
      restoreFocus?.(focusedSectionKey)
      return 'reset-and-restore'
    }
    return 'preserve-anchor'
  }
  mainElement.scrollTop = 0
  return 'reset'
}
