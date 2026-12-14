export interface FocusReturn {
  element: HTMLElement
  range: Range | null
}

export function captureFocus(panel?: Element | null): FocusReturn | null {
  const active = document.activeElement
  if (!(active instanceof HTMLElement) || active === document.body) return null
  if (panel?.contains(active)) return null
  const selection = document.getSelection()
  const range =
    selection && selection.rangeCount > 0
      ? selection.getRangeAt(0).cloneRange()
      : null
  return {
    element: active,
    range: range && active.contains(range.startContainer) ? range : null,
  }
}

export function restoreFocus(saved: FocusReturn | null): boolean {
  if (!saved?.element.isConnected) return false
  saved.element.focus({ preventScroll: true })
  if (saved.range && saved.element.contains(saved.range.startContainer)) {
    const selection = document.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(saved.range)
  }
  return true
}

export function listKeyTarget<T extends Element>(
  entries: readonly T[],
  current: Element | null,
  key: string,
): T | null {
  const index = current ? entries.indexOf(current as T) : -1
  if (index < 0) return null
  const last = entries.length - 1
  const next =
    key === 'ArrowDown'
      ? Math.min(index + 1, last)
      : key === 'ArrowUp'
        ? Math.max(index - 1, 0)
        : key === 'Home'
          ? 0
          : key === 'End'
            ? last
            : null
  return next === null ? null : (entries[next] ?? null)
}

export function isCtrlBracket(event: KeyboardEvent, side: '[' | ']'): boolean {
  if (!event.ctrlKey || event.metaKey || event.altKey) return false
  const code = side === '[' ? 'BracketLeft' : 'BracketRight'
  return event.key === side || event.code === code
}
