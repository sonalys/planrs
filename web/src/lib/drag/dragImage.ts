import { showTouchPreview } from './touchPreview'

/**
 * Use a rendered element as the drag preview, anchored at the pointer. Native
 * drags snapshot the image; synthetic touch drags have no native image, so
 * they get a floating clone instead.
 */
export function setDragPreview(
  event: DragEvent,
  element: HTMLElement | null,
): boolean {
  if (!element) return false
  if (document.body.classList.contains('touch-dragging')) {
    showTouchPreview(element, event.clientX, event.clientY)
    return true
  }
  const dataTransfer = event.dataTransfer
  if (!dataTransfer || typeof dataTransfer.setDragImage !== 'function') {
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
