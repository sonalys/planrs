/** Wraps arrow-key movement inside a folder's document list. */
export function nextFolderDocumentIndex(
  index: number,
  count: number,
  direction: -1 | 1,
): number {
  if (count <= 0) return -1
  return (index + direction + count) % count
}

/** Wrap arrow-key movement inside the visible folder document list. */
export function handleFolderDocumentKeydown(
  event: KeyboardEvent,
  index: number,
): void {
  if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
  const buttons = Array.from(
    document.querySelectorAll<HTMLElement>(
      '.folder-document-list .folder-document',
    ),
  )
  if (buttons.length === 0) return
  event.preventDefault()
  const offset = event.key === 'ArrowDown' ? 1 : -1
  const next = nextFolderDocumentIndex(index, buttons.length, offset)
  if (next >= 0) buttons[next]?.focus()
}
