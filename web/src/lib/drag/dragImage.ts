import { hideDragPreview, showDragPreview } from './dragPreview'

const BLANK_IMAGE =
  'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'

let blank: HTMLImageElement | null = null

function blankDragImage(): HTMLImageElement {
  if (!blank?.isConnected) {
    blank = document.createElement('img')
    blank.alt = ''
    blank.src = BLANK_IMAGE
    blank.style.cssText =
      'position:fixed;top:0;left:0;width:1px;height:1px;opacity:0.01;pointer-events:none'
    document.body.append(blank)
  }
  return blank
}

export function setDragPreview(
  event: DragEvent,
  element: HTMLElement | null,
): boolean {
  if (!element) return false
  const synthetic = document.body.classList.contains('touch-dragging')
  const dataTransfer = event.dataTransfer
  const replaceable =
    dataTransfer !== null && typeof dataTransfer.setDragImage === 'function'
  if (!replaceable && !synthetic) return false
  showDragPreview(element, event.clientX, event.clientY)
  if (replaceable) {
    try {
      dataTransfer.setDragImage(blankDragImage(), 0, 0)
    } catch {
      if (!synthetic) hideDragPreview()
      return synthetic
    }
  }
  return true
}
