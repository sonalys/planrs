/**
 * Use a rendered element as the native drag preview, anchored at the pointer.
 * Native drags snapshot the image; synthetic touch drags have no native image,
 * so the call is a no-op there.
 */
export function setDragPreview(
  event: DragEvent,
  element: HTMLElement | null,
): boolean {
  const dataTransfer = event.dataTransfer
  if (
    !element ||
    !dataTransfer ||
    typeof dataTransfer.setDragImage !== 'function'
  ) {
    return false
  }
  try {
    const rect = element.getBoundingClientRect()
    dataTransfer.setDragImage(
      element,
      event.clientX - rect.left,
      event.clientY - rect.top,
    )
    return true
  } catch {
    return false
  }
}
