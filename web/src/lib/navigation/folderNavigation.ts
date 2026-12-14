export function nextFolderDocumentIndex(
  index: number,
  count: number,
  direction: -1 | 1,
): number {
  if (count <= 0) return -1
  return (index + direction + count) % count
}

export function handleFolderDocumentKeydown(
  event: KeyboardEvent,
  index: number,
): void {
  if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
  const buttons = Array.from(
    document.querySelectorAll<HTMLElement>(
      '.folder-section .folder-document, .folder-document-list .folder-document',
    ),
  ).filter((button) => !button.closest('details:not([open])'))
  if (buttons.length === 0) return
  event.preventDefault()
  const activeEl = event.currentTarget as HTMLElement | null
  const currentIndex = activeEl ? buttons.indexOf(activeEl) : -1
  const resolvedIndex = currentIndex >= 0 ? currentIndex : index
  const offset = event.key === 'ArrowDown' ? 1 : -1
  const next = nextFolderDocumentIndex(resolvedIndex, buttons.length, offset)
  if (next >= 0) buttons[next]?.focus()
}
