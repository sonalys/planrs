/**
 * Marks a Planrs reorder drag so drop targets can tell it apart from text
 * dragged in from elsewhere. Internal drags move the dragged item and must
 * never insert their payload into a text editor.
 */
export const INTERNAL_DRAG_MIME = 'application/x-planrs-internal-drag'

let active = false

export function beginInternalDrag(dataTransfer: DataTransfer | null): void {
  active = true
  if (!dataTransfer) return
  try {
    dataTransfer.effectAllowed = 'move'
    dataTransfer.setData(INTERNAL_DRAG_MIME, '1')
  } catch {
    // Some browsers restrict custom drag types. The active flag still keeps
    // the drop away from text editors.
  }
}

export function endInternalDrag(): void {
  active = false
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
