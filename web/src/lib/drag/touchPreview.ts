/**
 * Floating preview for synthetic touch drags.
 *
 * A synthetic dragstart has no native drag operation behind it, so
 * `DataTransfer.setDragImage` renders nothing. Touch drags therefore clone the
 * dragged surface into a fixed overlay and follow the pointer until the drag
 * ends.
 */
interface ActivePreview {
  element: HTMLElement
  offsetX: number
  offsetY: number
}

const PREVIEW_CLASS = 'touch-drag-preview'
const PREVIEW_TABLE_CLASS = 'touch-drag-preview-table'

let active: ActivePreview | null = null

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max)
}

/**
 * A bare table row needs a table ancestor to keep its column layout when it is
 * cloned outside the original table.
 */
function buildClone(source: HTMLElement): HTMLElement {
  if (source instanceof HTMLTableRowElement) {
    const table = document.createElement('table')
    const origin = source.closest('table')
    if (origin) table.className = origin.className
    table.classList.add(PREVIEW_TABLE_CLASS)
    const body = document.createElement('tbody')
    body.append(source.cloneNode(true))
    table.append(body)
    return table
  }
  return source.cloneNode(true) as HTMLElement
}

export function hasTouchPreview(): boolean {
  return active !== null
}

/** Show a clone of `source`, anchored where the pointer touched it. */
export function showTouchPreview(
  source: HTMLElement,
  clientX: number,
  clientY: number,
): void {
  hideTouchPreview()
  const rect = source.getBoundingClientRect()
  const width = Number.isFinite(rect.width) ? rect.width : 0
  const height = Number.isFinite(rect.height) ? rect.height : 0
  const left = Number.isFinite(rect.left) ? rect.left : 0
  const top = Number.isFinite(rect.top) ? rect.top : 0
  const element = buildClone(source)
  element.classList.add(PREVIEW_CLASS)
  element.setAttribute('aria-hidden', 'true')
  element.removeAttribute('id')
  for (const node of element.querySelectorAll('[id]')) {
    node.removeAttribute('id')
  }
  element.style.position = 'fixed'
  element.style.margin = '0'
  element.style.pointerEvents = 'none'
  element.style.zIndex = '1000'
  if (width > 0) element.style.width = `${width}px`
  if (height > 0) element.style.height = `${height}px`
  const offsetX = clamp(clientX - left, 0, width)
  const offsetY = clamp(clientY - top, 0, height)
  element.style.left = `${clientX - offsetX}px`
  element.style.top = `${clientY - offsetY}px`
  document.body.append(element)
  active = { element, offsetX, offsetY }
}

/** Keep the preview under the pointer. */
export function moveTouchPreview(clientX: number, clientY: number): void {
  if (!active) return
  active.element.style.left = `${clientX - active.offsetX}px`
  active.element.style.top = `${clientY - active.offsetY}px`
}

export function hideTouchPreview(): void {
  active?.element.remove()
  active = null
}
