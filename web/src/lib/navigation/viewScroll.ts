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
