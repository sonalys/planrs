export const INTERNAL_DRAG_MIME = 'application/x-planrs-internal-drag'

export const INTERNAL_DRAG_BODY_CLASS = 'internal-drag'

let active = false

function setBodyDragging(isDragging: boolean): void {
  if (typeof document === 'undefined') return
  document.body?.classList.toggle(INTERNAL_DRAG_BODY_CLASS, isDragging)
}

export function beginInternalDrag(dataTransfer: DataTransfer | null): void {
  active = true
  setBodyDragging(true)
  if (!dataTransfer) return
  try {
    dataTransfer.effectAllowed = 'move'
    dataTransfer.setData(INTERNAL_DRAG_MIME, '1')
  } catch {}
}

function clearTextDropCursors(): void {
  if (typeof document === 'undefined') return
  for (const editor of document.querySelectorAll('.ProseMirror')) {
    editor.dispatchEvent(
      typeof DragEvent === 'function'
        ? new DragEvent('dragleave')
        : new Event('dragleave'),
    )
  }
}

export function endInternalDrag(): void {
  active = false
  clearTextDropCursors()
  setBodyDragging(false)
}

export function isInternalDrag(dataTransfer: DataTransfer | null): boolean {
  if (active) return true
  if (!dataTransfer) return false
  try {
    return Array.from(dataTransfer.types).includes(INTERNAL_DRAG_MIME)
  } catch {
    return false
  }
}

export function suppressInternalDrag(event: DragEvent): boolean {
  if (!isInternalDrag(event.dataTransfer ?? null)) return false
  event.preventDefault()
  return true
}
