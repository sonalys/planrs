/**
 * Marks a Planrs reorder drag so drop targets can tell it apart from text
 * dragged in from elsewhere. Internal drags move the dragged item and must
 * never insert their payload into a text editor.
 */
export const INTERNAL_DRAG_MIME = 'application/x-planrs-internal-drag'

/** Set while an internal reorder drag is active so styles can hide text drop
 * feedback such as the ProseMirror drop cursor. */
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
  } catch {
    // Some browsers restrict custom drag types. The active flag still keeps
    // the drop away from text editors.
  }
}

/**
 * FR-CHECK-066: a text editor's drop cursor follows `dragover` and goes away
 * only when a `dragleave`, `drop`, or `dragend` reaches that editor. A reorder
 * drop is claimed before it reaches the editor under the pointer, the drag's
 * `dragend` reaches only the editor around its source, and the synthetic mouse
 * drag (`touchDrag.ts`) sends no `dragleave` at all. A cursor drawn while the
 * drag crossed an entry's text therefore outlived the drag and showed as a
 * stray caret once the body class that hides it was removed. Tell every editor
 * the drag has left it: a `dragleave` with no related target removes the
 * cursor at once.
 */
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

/** Stop a text editor from handling an internal drag's drop. */
export function suppressInternalDrag(event: DragEvent): boolean {
  if (!isInternalDrag(event.dataTransfer ?? null)) return false
  event.preventDefault()
  return true
}
