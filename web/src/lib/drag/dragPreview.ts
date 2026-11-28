/**
 * Floating drag preview shared by native and synthetic drags.
 *
 * The browser anchors its own drag image with `setDragImage` offsets that some
 * platforms scale by the display factor, so a tall surface can appear far from
 * the pointer. Drags that opt in therefore clone the surface into a fixed
 * overlay positioned from the pointer coordinates instead.
 */
interface ActivePreview {
  frame: HTMLElement
  offsetX: number
  offsetY: number
}

const PREVIEW_CLASS = 'drag-preview'
const SURFACE_CLASS = 'drag-preview-surface'
const PREVIEW_TABLE_CLASS = 'drag-preview-table'
/** Mirrors `max-height: 60vh` on `.drag-preview` in `app.css`. */
const MAX_PREVIEW_RATIO = 0.6
/** Slice of the grabbed area kept visible when a surface is clipped. */
const EDGE_MARGIN_PX = 40

/** Attributes that would let the clone act as a drag or drop participant. */
const STRIPPED_ATTRIBUTES = [
  'id',
  'draggable',
  'data-drop-proxy',
  'data-touch-drag',
  'data-touch-drag-ignore',
]

let active: ActivePreview | null = null
let trackingDrag = false

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max)
}

function finiteOr(value: number, fallback: number): number {
  return Number.isFinite(value) ? value : fallback
}

function stripInteractivity(surface: HTMLElement): void {
  const nodes: Element[] = [surface, ...surface.querySelectorAll('*')]
  for (const node of nodes) {
    for (const attribute of STRIPPED_ATTRIBUTES) {
      node.removeAttribute(attribute)
    }
  }
}

/**
 * A bare table row needs a table ancestor to keep its column layout when it is
 * cloned outside the original table.
 */
function buildSurface(source: HTMLElement): HTMLElement {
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

/** Keep the overlay under the pointer for the rest of the drag. */
function trackDrag(): void {
  if (trackingDrag) return
  trackingDrag = true
  document.addEventListener('dragover', onDragOver, true)
  document.addEventListener('dragend', onDragEnd, true)
  document.addEventListener('drop', onDragEnd, true)
}

function onDragOver(event: DragEvent): void {
  if (!active) return
  moveDragPreview(event.clientX, event.clientY)
}

function onDragEnd(): void {
  hideDragPreview()
}

export function hasDragPreview(): boolean {
  return active !== null
}

/** Show a clone of `source`, anchored where the pointer grabbed it. */
export function showDragPreview(
  source: HTMLElement,
  clientX: number,
  clientY: number,
): void {
  hideDragPreview()
  const rect = source.getBoundingClientRect()
  const width = finiteOr(rect.width, 0)
  const height = finiteOr(rect.height, 0)
  const limit = finiteOr(window.innerHeight, 0) * MAX_PREVIEW_RATIO
  // Only surfaces taller than the preview limit need clipping. Anything else
  // keeps its full box so the clone sits exactly where the source was.
  const clipped = limit > 0 && height > limit
  const frameHeight = clipped ? limit : height
  const offsetX = finiteOr(clientX - finiteOr(rect.left, clientX), 0)
  const offsetY = finiteOr(clientY - finiteOr(rect.top, clientY), 0)
  // A grab point outside the source box (grips in a gutter) and a clip that
  // hides the grabbed area would both detach the preview from the pointer, so
  // the anchor stays inside the visible frame and the surface slides up to
  // keep the grabbed area in view.
  const anchorX = clamp(offsetX, 0, width)
  const anchorY = clamp(
    offsetY,
    0,
    clipped ? Math.max(0, frameHeight - EDGE_MARGIN_PX) : height,
  )
  const shiftY = Math.max(0, offsetY - anchorY)

  const frame = document.createElement('div')
  frame.className = PREVIEW_CLASS
  frame.setAttribute('aria-hidden', 'true')
  frame.setAttribute('inert', '')
  frame.style.left = `${clientX - anchorX}px`
  frame.style.top = `${clientY - anchorY}px`
  if (width > 0) frame.style.width = `${width}px`
  if (frameHeight > 0) frame.style.height = `${frameHeight}px`

  const surface = buildSurface(source)
  stripInteractivity(surface)
  surface.classList.add(SURFACE_CLASS)
  surface.style.position = 'absolute'
  surface.style.left = '0'
  surface.style.margin = '0'
  if (width > 0) surface.style.width = `${width}px`
  surface.style.top = `${-shiftY}px`

  frame.append(surface)
  document.body.append(frame)
  active = { frame, offsetX: anchorX, offsetY: anchorY }
  trackDrag()
}

/** Keep the preview under the pointer. */
export function moveDragPreview(clientX: number, clientY: number): void {
  if (!active) return
  active.frame.style.left = `${clientX - active.offsetX}px`
  active.frame.style.top = `${clientY - active.offsetY}px`
}

export function hideDragPreview(): void {
  active?.frame.remove()
  active = null
}
