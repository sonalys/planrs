import { carriesFiles, transferImageFiles } from '@/lib/editor/imageFiles'
import {
  arrowLineStyle,
  atLeastSize,
  CANVAS_ANCHOR_REACH,
  CANVAS_MAX_HEIGHT,
  CANVAS_MIN_HEIGHT,
  type CanvasAnchor,
  type CanvasChange,
  type CanvasFontSize,
  type CanvasHandle,
  type CanvasObject,
  type CanvasObjectInit,
  type CanvasProperty,
  type CanvasShape,
  type CanvasStyle,
  type CanvasValues,
  canvasFontMetrics,
  canvasObjectAt,
  nearestAnchor,
  nearestBorderHover,
  pathBounds,
  type Point,
  type Rect,
  rectContains,
  rectFromPoints,
  resizeRect,
  roundCanvas,
  scaleBlockRect,
  scaleRectInto,
  toCanvasPoint,
  type Viewport,
  withGroups,
  zoomAt,
} from '@/lib/models/canvas/canvas'
import {
  CANVAS_BLOCK_MIN_SIZE,
  inCanvasBlockContent,
} from '@/lib/models/canvas/canvasBlock'
import type { CanvasObjectId } from '@/lib/models/ids'

/**
 * Canvas pointer, touch, pinch, wheel, pan/zoom, marquee, drag/resize, and
 * drop gesture state machine with rAF pointermove coalescing and cached
 * surface bounds (FR-CANVAS, NFR-CANVAS-001–NFR-CANVAS-003).
 */

// There is no tool that draws a block object: Insert adds one.
export type Tool = 'hand' | 'select' | Exclude<CanvasShape, 'block'>

/** FR-CANVAS-099: where a dragged arrow end would be attached. */
export type Attachment = { id: CanvasObjectId; anchor: CanvasAnchor | null }

export type Draft = Partial<CanvasValues> & { points?: Point[] }

export type Gesture =
  | { kind: 'pan'; start: Point; origin: Viewport }
  | { kind: 'draw'; shape: CanvasShape; start: Point; current: Point }
  | { kind: 'marquee'; start: Point; current: Point; add: CanvasObjectId[] }
  | {
      kind: 'move'
      start: Point
      origins: Array<{ id: CanvasObjectId; x: number; y: number }>
      arrows: Array<{ id: CanvasObjectId; points: Point[] }>
      moved: boolean
    }
  | {
      kind: 'arrow'
      from: CanvasObjectId
      anchor: CanvasAnchor | null
      start: Point
      current: Point
      target: Attachment | null
      moved: boolean
    }
  | {
      // FR-CANVAS-102: one end of a selected arrow moved elsewhere.
      kind: 'end'
      id: CanvasObjectId
      end: 'start' | 'end'
      fixed: CanvasObjectId
      start: Point
      current: Point
      target: Attachment | null
      moved: boolean
    }
  | {
      kind: 'point'
      id: CanvasObjectId
      index: number
      points: Point[]
      start: Point
      moved: boolean
    }
  | {
      kind: 'resize'
      handle: CanvasHandle
      start: Point
      bounds: Rect
      // FR-CANVAS-177: a block object has a smallest size of its own, and
      // FR-CANVAS-200 a scale a corner multiplies.
      origins: Array<{ id: CanvasObjectId; block: boolean; scale: number } & Rect>
    }
  | { kind: 'height'; startY: number; origin: number }
  | {
      // FR-CANVAS-151: two fingers scroll and zoom the view.
      kind: 'pinch'
      ids: [number, number]
      origin: Viewport
      mid: Point
      distance: number
    }

// NFR-CANVAS-002: latest coalesced pointermove sample.
interface PointerMoveSample {
  clientX: number
  clientY: number
  pointerId: number
  pointerType: string
  shiftKey: boolean
}

export const DRAG_THRESHOLD = 3
const DOT_REACH = 10
const MIDDLE_PASTE_MS = 1000
const BORDER_HOVER_REACH = 24

export function isLocked(
  object: CanvasObject,
  property: CanvasProperty,
): boolean {
  return object.locked.includes(property)
}

/** A block object, drawn as a frame around its content (FR-CANVAS-175). */
export function isBlockObject(object: CanvasObject): boolean {
  return object.shape === 'block' && Boolean(object.block)
}

export function rounded(rect: Rect): Rect {
  return {
    x: roundCanvas(rect.x),
    y: roundCanvas(rect.y),
    width: roundCanvas(rect.width),
    height: roundCanvas(rect.height),
  }
}

/**
 * FR-CANVAS-175, FR-CANVAS-200: a block object's content box below its top
 * bar, in the units it is laid out in before its scale enlarges it.
 */
export function blockContentBox(
  object: CanvasObject,
  barHeight: number,
): { width: number; height: number } {
  const height = object.height / object.scale
  return {
    width: object.width / object.scale,
    height: Math.max(0, height - Math.min(barHeight, height)),
  }
}

export function measureCanvasText(
  text: string,
  surface: HTMLDivElement | null,
  fontSize: CanvasFontSize = 'm',
): { width: number; height: number } {
  const { px, lineHeight } = canvasFontMetrics(fontSize)
  const lines = text === '' ? [''] : text.split('\n')
  let width = 0
  try {
    const context = document.createElement('canvas').getContext('2d')
    if (context && surface) {
      context.font = `${px}px ${getComputedStyle(surface).fontFamily}`
      for (const line of lines) {
        width = Math.max(width, context.measureText(line).width)
      }
    }
  } catch {
    width = 0
  }
  if (width === 0) {
    width = Math.max(...lines.map((line) => line.length)) * (px * 0.54)
  }
  return {
    width: Math.max(24, Math.ceil(width) + 12),
    height: lines.length * lineHeight + 8,
  }
}

export interface CanvasGestureContext {
  isDestroyed: () => boolean
  getSurface: () => HTMLDivElement | null
  getCanWrite: () => boolean
  getExpanded: () => boolean
  getHeight: () => number
  getTool: () => Tool
  getShapeTool: () => boolean
  getPanning: () => boolean
  getSpaceHeld: () => boolean
  getViewport: () => Viewport
  moveView: (next: Viewport) => void
  getBarHeight: () => number
  getStyle: () => CanvasStyle
  getShown: () => CanvasObject[]
  getPaths: () => ReadonlyMap<string, readonly Point[]>
  getSelection: () => CanvasObjectId[]
  setSelection: (next: CanvasObjectId[]) => void
  getSelectedShapes: () => CanvasObject[]
  getSelectionBounds: () => Rect | null
  getSingle: () => CanvasObject | null
  getEditedArrow: () => CanvasObject | null
  getGesture: () => Gesture | null
  setGesture: (next: Gesture | null) => void
  getDrafts: () => Record<string, Draft>
  setDrafts: (next: Record<string, Draft>) => void
  setHover: (next: { at: Point; target: Attachment | null } | null) => void
  getHeightDraft: () => number | null
  setHeightDraft: (next: number | null) => void
  hasEditing: () => boolean
  commitEditing: (refocus?: boolean) => void
  clearOverlays: () => void
  bumpCreateGeneration: () => void
  flushNudge: () => void
  openMenu: (
    screen: Point,
    hit?: CanvasObject | null,
    dot?: number | null,
  ) => void
  startEditing: (object: CanvasObject, rename?: boolean) => void
  removeDots: (indexes: number[] | 'all') => void
  finishDraw: (shape: CanvasShape, start: Point, end: Point) => void
  createObject: (values: CanvasObjectInit, edit?: boolean) => void
  showFeedback: (message: string) => void
  onChange: (changes: CanvasChange[]) => void
  onHeight: (height: number) => void
  getOnPointer: () => ((point: Point | null) => void) | undefined
  getOnPasteFiles: () => ((files: File[], at: Point) => void) | undefined
}

export function createCanvasGestureController(ctx: CanvasGestureContext) {
  let holdStart: Point | null = null
  let holdTimer: ReturnType<typeof setTimeout> | null = null
  /** The fingers on the canvas, where each one is in the surface's pixels. */
  const touches = new Map<number, Point>()
  /** What was selected before the first finger touched, to go back to. */
  let touchSelection: CanvasObjectId[] = []
  let pointerSentAt = 0
  let pointerTimer: ReturnType<typeof setTimeout> | null = null
  // NFR-CANVAS-003: cached drawing surface bounds, refreshed on gesture start
  // and ResizeObserver and invalidated on scroll, resize, and full-screen
  // transitions so continuous pointermove events never force layout reflows.
  let surfaceRect: DOMRect | null = null
  // NFR-CANVAS-002: latest coalesced pointermove sample and active rAF handle.
  let pendingMove: PointerMoveSample | null = null
  let moveFrameId: number | null = null
  /**
   * FR-CANVAS-199: when the middle button was last pressed or released on
   * the canvas. Linux pastes its primary selection on a middle click, but on
   * a canvas that click pans (FR-CANVAS-022); it never adds an object.
   */
  let middleButtonAt = Number.NEGATIVE_INFINITY

  function invalidateSurfaceRect(): void {
    surfaceRect = null
  }

  function setSurfaceRect(rect: DOMRect | null): void {
    surfaceRect = rect
  }

  function refreshSurfaceRect(): DOMRect | null {
    const surface = ctx.getSurface()
    surfaceRect = surface ? surface.getBoundingClientRect() : null
    return surfaceRect
  }

  function readSurfaceRect(): DOMRect | null {
    if (surfaceRect) return surfaceRect
    return refreshSurfaceRect()
  }

  function screenPoint(event: { clientX: number; clientY: number }): Point {
    const rect = readSurfaceRect()
    return {
      x: event.clientX - (rect?.left ?? 0),
      y: event.clientY - (rect?.top ?? 0),
    }
  }

  function canvasPoint(event: { clientX: number; clientY: number }): Point {
    return toCanvasPoint(ctx.getViewport(), screenPoint(event))
  }

  /** The centre of the view, in the surface's own pixels. */
  function viewCenter(): Point {
    const rect = ctx.getSurface()?.getBoundingClientRect()
    return { x: (rect?.width ?? 0) / 2, y: (rect?.height ?? 0) / 2 }
  }

  function objectAt(point: Point): CanvasObject | null {
    return canvasObjectAt(
      ctx.getShown(),
      point,
      ctx.getPaths(),
      6 / ctx.getViewport().zoom,
    )
  }

  // FR-CANVAS-110: an object of a group brings its group with it.
  function grouped(ids: readonly CanvasObjectId[]): CanvasObjectId[] {
    return withGroups(ctx.getShown(), ids)
  }

  /**
   * FR-CANVAS-176: the content of a block object an event is in, when it
   * goes to the block's own controls: only with the selection tool, and only
   * where that block is the topmost object and below its top bar, by the
   * same measure the bar is drawn with.
   */
  function blockContentAt(event: {
    target: EventTarget | null
    clientX: number
    clientY: number
  }): HTMLElement | null {
    const surface = ctx.getSurface()
    const content =
      event.target instanceof Element
        ? event.target.closest<HTMLElement>('[data-canvas-block-content]')
        : null
    if (!content || !surface?.contains(content)) return null
    if (ctx.getTool() !== 'select' || ctx.getSpaceHeld()) return null
    const point = canvasPoint(event)
    const hit = objectAt(point)
    if (!hit || hit.id !== content.dataset.canvasBlockContent) return null
    return inCanvasBlockContent(hit, point, ctx.getBarHeight()) ? content : null
  }

  /**
   * Whether a wheel turn over `target` scrolls something inside the block
   * content, up to and including the content itself.
   */
  function scrollsInside(
    target: EventTarget | null,
    content: HTMLElement,
    event: WheelEvent,
  ): boolean {
    for (
      let node = target instanceof Element ? target : null;
      node;
      node = node.parentElement
    ) {
      const style = getComputedStyle(node)
      const down =
        /(auto|scroll)/.test(style.overflowY) &&
        ((event.deltaY > 0 &&
          node.scrollTop + node.clientHeight < node.scrollHeight - 1) ||
          (event.deltaY < 0 && node.scrollTop > 0))
      const across =
        /(auto|scroll)/.test(style.overflowX) &&
        ((event.deltaX > 0 &&
          node.scrollLeft + node.clientWidth < node.scrollWidth - 1) ||
          (event.deltaX < 0 && node.scrollLeft > 0))
      if (down || across) return true
      if (node === content) break
    }
    return false
  }

  /**
   * FR-CANVAS-099, FR-CANVAS-244: what an arrow end at a point would be
   * attached to: the nearest unoccluded connection point within reach, or else
   * the topmost non-arrow shape under the point. `exclude` is the shape at the
   * arrow's other end.
   */
  function attachAt(
    point: Point,
    exclude: CanvasObjectId | null,
  ): Attachment | null {
    const shown = ctx.getShown()
    const near = nearestAnchor(
      shown,
      point,
      CANVAS_ANCHOR_REACH / ctx.getViewport().zoom,
      exclude,
    )
    if (near) return { id: near.object.id, anchor: near.anchor }
    const shapes = shown.filter((object) => object.shape !== 'arrow')
    const over = canvasObjectAt(shapes, point)
    return over && over.id !== exclude ? { id: over.id, anchor: null } : null
  }

  /** Whether a point is inside the frame drawn around the selection. */
  function inSelectionFrame(point: Point): boolean {
    const frame = ctx.getSelectionBounds()
    return (
      frame !== null &&
      point.x >= frame.x &&
      point.y >= frame.y &&
      point.x <= frame.x + frame.width &&
      point.y <= frame.y + frame.height
    )
  }

  /**
   * The dot of the selected arrow under the pointer, found by the element
   * pressed or, when the pointer was captured, by position.
   */
  function dotAt(event: {
    target: EventTarget | null
    clientX: number
    clientY: number
  }): number | null {
    const editedArrow = ctx.getEditedArrow()
    if (!editedArrow) return null
    const surface = ctx.getSurface()
    const element = (event.target as HTMLElement | null)?.closest<HTMLElement>(
      '[data-canvas-point]',
    )
    // A captured pointer's events reach the canvas: ask the browser what is
    // under the point, which counts a dot's whole hit area.
    const under =
      element ??
      (typeof document.elementFromPoint === 'function'
        ? document
            .elementFromPoint(event.clientX, event.clientY)
            ?.closest<HTMLElement>('[data-canvas-point]')
        : null)
    if (under && surface?.contains(under)) {
      const index = Number(under.dataset.canvasPoint)
      return editedArrow.points[index] ? index : null
    }
    const at = screenPoint(event)
    const viewport = ctx.getViewport()
    let nearest: number | null = null
    let best = DOT_REACH
    editedArrow.points.forEach((point, index) => {
      const distance = Math.hypot(
        point.x * viewport.zoom + viewport.x - at.x,
        point.y * viewport.zoom + viewport.y - at.y,
      )
      if (distance <= best) {
        best = distance
        nearest = index
      }
    })
    return nearest
  }

  function reportPointerPoint(point: Point): void {
    const onpointer = ctx.getOnPointer()
    if (!onpointer) return
    const send = () => {
      pointerTimer = null
      pointerSentAt = Date.now()
      ctx.getOnPointer()?.({ x: Math.round(point.x), y: Math.round(point.y) })
    }
    if (pointerTimer) clearTimeout(pointerTimer)
    const wait = 50 - (Date.now() - pointerSentAt)
    // The last position of a burst is sent too, a moment later.
    if (wait <= 0) send()
    else pointerTimer = setTimeout(send, wait)
  }

  function cancelPendingMoveFrame(): void {
    if (moveFrameId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(moveFrameId)
    }
    moveFrameId = null
  }

  function clearPendingMove(): void {
    cancelPendingMoveFrame()
    pendingMove = null
  }

  function cancelActiveGesture(): void {
    clearPendingMove()
    ctx.setGesture(null)
    ctx.setDrafts({})
    ctx.setHeightDraft(null)
  }

  function leavePointer(): void {
    clearPendingMove()
    if (pointerTimer) clearTimeout(pointerTimer)
    pointerTimer = null
    ctx.setHover(null)
    ctx.getOnPointer()?.(null)
  }

  /** The point between two fingers, and how far apart they are. */
  function between(a: Point, b: Point): { mid: Point; distance: number } {
    return {
      mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
      distance: Math.hypot(a.x - b.x, a.y - b.y),
    }
  }

  // FR-CANVAS-152: a second finger abandons what the first one started and
  // turns the gesture into scrolling and zooming (FR-CANVAS-151).
  function startPinch(): void {
    const [a, b] = [...touches.entries()]
    if (!a || !b) return
    if (holdTimer) clearTimeout(holdTimer)
    holdTimer = null
    ctx.setDrafts({})
    ctx.setHover(null)
    // The first finger's press may have selected or cleared: undo that too.
    ctx.setSelection(touchSelection)
    ctx.setGesture({
      kind: 'pinch',
      ids: [a[0], b[0]],
      origin: ctx.getViewport(),
      ...between(a[1], b[1]),
    })
    const surface = ctx.getSurface()
    for (const id of [a[0], b[0]]) {
      try {
        surface?.setPointerCapture(id)
      } catch {
        // A synthetic pointer cannot be captured; the gesture still runs.
      }
    }
  }

  function pinchTo(active: Extract<Gesture, { kind: 'pinch' }>): void {
    const a = touches.get(active.ids[0])
    const b = touches.get(active.ids[1])
    if (!a || !b) return
    const now = between(a, b)
    // Carry the point between the fingers along with them, then zoom
    // about where they are now.
    const carried = {
      ...active.origin,
      x: active.origin.x + now.mid.x - active.mid.x,
      y: active.origin.y + now.mid.y - active.mid.y,
    }
    ctx.moveView(
      zoomAt(
        carried,
        now.mid,
        (active.origin.zoom * now.distance) / Math.max(1, active.distance),
      ),
    )
  }

  function flushPointerMove(): void {
    cancelPendingMoveFrame()
    const sample = pendingMove
    if (!sample) return
    pendingMove = null
    applyPointerMove(sample)
  }

  function applyPointerMove(sample: PointerMoveSample): void {
    if (ctx.isDestroyed()) return
    const screen = screenPoint(sample)
    if (sample.pointerType === 'touch' && touches.has(sample.pointerId)) {
      touches.set(sample.pointerId, screen)
      const current = ctx.getGesture()
      if (current?.kind === 'pinch') {
        pinchTo(current)
        return
      }
    }
    const viewport = ctx.getViewport()
    const point = toCanvasPoint(viewport, screen)
    reportPointerPoint(point)
    if (holdTimer && holdStart) {
      if (
        Math.hypot(screen.x - holdStart.x, screen.y - holdStart.y) >
        DRAG_THRESHOLD
      ) {
        clearTimeout(holdTimer)
        holdTimer = null
      }
    }
    const active = ctx.getGesture()
    if (!active && ctx.getCanWrite()) {
      const tool = ctx.getTool()
      if (tool === 'arrow') {
        // FR-CANVAS-099: show the points the arrow tool would start from.
        ctx.setHover({ at: point, target: attachAt(point, null) })
        return
      }
      if (tool === 'select' && !ctx.getPanning() && !ctx.hasEditing()) {
        // FR-CANVAS-227, FR-CANVAS-244: hovering near the border of an
        // unselected shape proposes a connector dot directly on its outline,
        // skipping objects or anchors hidden beneath a higher object.
        const selectedIds = new Set(ctx.getSelection())
        const near = nearestBorderHover(
          ctx.getShown(),
          point,
          BORDER_HOVER_REACH / viewport.zoom,
          selectedIds,
        )
        ctx.setHover(
          near
            ? { at: point, target: { id: near.object.id, anchor: near.anchor } }
            : null,
        )
        return
      }
      ctx.setHover(null)
      return
    }
    if (!active || active.kind === 'height' || active.kind === 'pinch') return
    if (active.kind === 'arrow' || active.kind === 'end') {
      // FR-CANVAS-091, FR-CANVAS-102: only a drag makes or moves an arrow.
      if (
        !active.moved &&
        Math.hypot(point.x - active.start.x, point.y - active.start.y) *
          viewport.zoom <
          DRAG_THRESHOLD
      ) {
        return
      }
      active.moved = true
      // FR-CANVAS-099: the end catches on a point within reach.
      active.current = point
      active.target = attachAt(
        point,
        active.kind === 'arrow' ? active.from : active.fixed,
      )
      return
    }
    if (active.kind === 'point') {
      // FR-CANVAS-150: a dot moves, or a faint one becomes a dot, only once
      // the pointer has gone 3 pixels; a click or a tap leaves the path.
      if (
        !active.moved &&
        Math.hypot(screen.x - active.start.x, screen.y - active.start.y) <
          DRAG_THRESHOLD
      ) {
        return
      }
      active.moved = true
      // A drag under way is no long press.
      if (holdTimer) clearTimeout(holdTimer)
      holdTimer = null
      active.points[active.index] = {
        x: roundCanvas(point.x),
        y: roundCanvas(point.y),
      }
      ctx.setDrafts({
        ...ctx.getDrafts(),
        [active.id]: { points: [...active.points] },
      })
      return
    }
    if (active.kind === 'pan') {
      ctx.moveView({
        ...active.origin,
        x: active.origin.x + screen.x - active.start.x,
        y: active.origin.y + screen.y - active.start.y,
      })
      return
    }
    if (active.kind === 'draw' || active.kind === 'marquee') {
      active.current = point
      if (active.kind === 'marquee') {
        const box = rectFromPoints(active.start, point)
        const paths = ctx.getPaths()
        ctx.setSelection(
          grouped([
            ...active.add,
            ...ctx
              .getShown()
              .filter((object) => !active.add.includes(object.id))
              .filter((object) => {
                if (object.shape !== 'arrow') return rectContains(box, object)
                const bounds = pathBounds(paths.get(object.id) ?? [])
                return bounds !== null && rectContains(box, bounds)
              })
              .map((object) => object.id),
          ]),
        )
      }
      return
    }
    const dx = point.x - active.start.x
    const dy = point.y - active.start.y
    if (active.kind === 'move') {
      if (
        !active.moved &&
        Math.hypot(dx, dy) * viewport.zoom < DRAG_THRESHOLD
      ) {
        return
      }
      active.moved = true
      if (holdTimer) clearTimeout(holdTimer)
      holdTimer = null
      const next = { ...ctx.getDrafts() }
      for (const origin of active.origins) {
        next[origin.id] = {
          x: roundCanvas(origin.x + dx),
          y: roundCanvas(origin.y + dy),
        }
      }
      for (const arrow of active.arrows) {
        if (arrow.points.length === 0) continue
        next[arrow.id] = {
          points: arrow.points.map((entry) => ({
            x: roundCanvas(entry.x + dx),
            y: roundCanvas(entry.y + dy),
          })),
        }
      }
      ctx.setDrafts(next)
      return
    }
    // FR-CANVAS-200: a corner scales the block objects with the box, which
    // keeps its proportions; a side, or a corner of shapes alone, resizes.
    const blocks = active.origins.filter((origin) => origin.block)
    const scaling = active.handle.length === 2 && blocks.length > 0
    const { box, factor } = scaling
      ? scaleBlockRect(
          active.bounds,
          active.handle,
          dx,
          dy,
          blocks.map((origin) => origin.scale),
        )
      : {
          box: resizeRect(active.bounds, active.handle, dx, dy, sample.shiftKey),
          factor: 1,
        }
    const next = { ...ctx.getDrafts() }
    for (const origin of active.origins) {
      const rect = rounded(scaleRectInto(origin, active.bounds, box))
      if (!origin.block) next[origin.id] = rect
      else if (scaling) {
        const scale = Math.round(origin.scale * factor * 10000) / 10000
        next[origin.id] = { ...rect, scale }
      } else {
        // FR-CANVAS-177: a block object stops at its smallest size, at its
        // scale.
        const min = {
          width: CANVAS_BLOCK_MIN_SIZE.width * origin.scale,
          height: CANVAS_BLOCK_MIN_SIZE.height * origin.scale,
        }
        next[origin.id] = atLeastSize(rect, min, active.handle)
      }
    }
    ctx.setDrafts(next)
  }

  function commitDrafts(): void {
    const changes = Object.entries(ctx.getDrafts()).map(([id, values]) => ({
      id: id as CanvasObjectId,
      values,
    }))
    if (changes.length > 0) ctx.onChange(changes)
    ctx.setDrafts({})
  }

  /**
   * FR-CANVAS-202: a middle click on the canvas only pans it. Taken in the
   * capture phase, so a link in a block object's content does not open in a
   * new tab and no block's own handler gets the click. An object's text
   * being edited keeps it.
   */
  function handleAuxClick(event: MouseEvent): void {
    if (event.button !== 1) return
    const target = event.target as Element | null
    if (target?.closest?.('.canvas-text-editor')) return
    event.preventDefault()
    event.stopPropagation()
  }

  function isRecentMiddleClick(): boolean {
    return performance.now() - middleButtonAt < MIDDLE_PASTE_MS
  }

  function handlePointerDown(event: PointerEvent): void {
    if (ctx.isDestroyed()) return
    flushPointerMove()
    refreshSurfaceRect()
    if (event.button === 1) middleButtonAt = performance.now()
    const target = event.target as HTMLElement | null
    if (target?.closest('.canvas-text-editor')) return
    // FR-CANVAS-176: a press in a block object's content is its own, but for
    // the middle button, which pans from anywhere (FR-CANVAS-202). A finger
    // there still counts toward two: with another one down, the two scroll
    // and zoom the canvas (FR-CANVAS-151).
    if (event.button !== 1 && blockContentAt(event)) {
      if (event.pointerType !== 'touch') return
      if (event.isPrimary) touches.clear()
      touches.set(event.pointerId, screenPoint(event))
      if (touches.size < 2) touchSelection = ctx.getSelection()
      else if (ctx.getGesture()?.kind !== 'pinch') startPinch()
      return
    }
    ctx.bumpCreateGeneration()
    ctx.flushNudge()
    if (ctx.hasEditing()) ctx.commitEditing()
    ctx.clearOverlays()
    const screen = screenPoint(event)
    const viewport = ctx.getViewport()
    const point = toCanvasPoint(viewport, screen)
    if (event.pointerType === 'touch') {
      // The primary touch is the only finger down: forget any whose lift
      // never reached the canvas.
      if (event.isPrimary) touches.clear()
      touches.set(event.pointerId, screen)
      if (touches.size >= 2) {
        if (ctx.getGesture()?.kind !== 'pinch') startPinch()
        return
      }
      touchSelection = ctx.getSelection()
    }
    const canWrite = ctx.getCanWrite()
    if (event.pointerType === 'touch' && canWrite) {
      // A long press is the right click of a touch screen.
      if (holdTimer) clearTimeout(holdTimer)
      holdStart = screen
      const heldDot = dotAt(event)
      holdTimer = setTimeout(() => {
        holdTimer = null
        // Any movement ended the wait, so the finger is still where it
        // came down: this is a press, not a drag.
        ctx.setGesture(null)
        ctx.setDrafts({})
        // FR-CANVAS-148: held on a dot, the menu offers to remove it.
        const arrow = ctx.getEditedArrow()
        if (heldDot !== null && arrow) {
          ctx.openMenu(screen, arrow, heldDot)
          return
        }
        const hit = objectAt(point)
        if (hit || inSelectionFrame(point)) ctx.openMenu(screen, hit)
      }, 550)
    }
    const capture = () => {
      try {
        ctx.getSurface()?.setPointerCapture(event.pointerId)
      } catch {
        // A synthetic pointer cannot be captured; the gesture still runs.
      }
    }
    if (event.button === 1 || (event.button === 0 && ctx.getPanning())) {
      event.preventDefault()
      ctx.getSurface()?.focus({ preventScroll: true })
      ctx.setGesture({ kind: 'pan', start: screen, origin: viewport })
      capture()
      return
    }
    if (event.button !== 0) return
    const tool = ctx.getTool()
    if (tool === 'arrow' && canWrite) {
      // FR-CANVAS-091: an arrow starts on an object, at the connection point
      // within reach if there is one.
      const from = attachAt(point, null)
      if (!from) return
      ctx.setHover(null)
      ctx.setGesture({
        kind: 'arrow',
        from: from.id,
        anchor: from.anchor,
        start: point,
        current: point,
        target: null,
        moved: false,
      })
      capture()
      return
    }
    const editedArrow = ctx.getEditedArrow()
    const endHandle = target?.closest<HTMLElement>('[data-canvas-end]')
    if (endHandle && editedArrow) {
      // FR-CANVAS-102: drag an end of the selected arrow somewhere else.
      const end = endHandle.dataset.canvasEnd === 'start' ? 'start' : 'end'
      const fixed = end === 'start' ? editedArrow.end : editedArrow.start
      if (!fixed) return
      ctx.setGesture({
        kind: 'end',
        id: editedArrow.id,
        end,
        fixed,
        start: point,
        current: point,
        target: null,
        moved: false,
      })
      capture()
      return
    }
    const dot = target?.closest<HTMLElement>(
      '[data-canvas-point], [data-canvas-midpoint]',
    )
    if (dot && editedArrow) {
      // FR-CANVAS-092: drag a dot of the path, or pull a new one out of
      // the middle of a stretch.
      const points = editedArrow.points.map((entry) => ({ ...entry }))
      let index = Number(dot.dataset.canvasPoint)
      if (dot.dataset.canvasMidpoint !== undefined) {
        index = Number(dot.dataset.canvasMidpoint)
        points.splice(index, 0, { x: point.x, y: point.y })
      }
      ctx.setGesture({
        kind: 'point',
        id: editedArrow.id,
        index,
        points,
        start: screen,
        moved: false,
      })
      capture()
      return
    }
    if (ctx.getShapeTool() && canWrite) {
      ctx.setGesture({
        kind: 'draw',
        shape: tool as CanvasShape,
        start: point,
        current: point,
      })
      capture()
      return
    }
    const connector = target?.closest<HTMLElement>('[data-canvas-connector]')
    if (connector && canWrite) {
      // FR-CANVAS-096, FR-CANVAS-227: pull an arrow directly from the hovered
      // border dot on an unselected shape without requiring selection first.
      const anchor = connector.dataset.canvasConnector as CanvasAnchor
      const fromId =
        (connector.dataset.canvasConnectorObject as CanvasObjectId | undefined) ??
        ctx.getSingle()?.id
      if (fromId) {
        ctx.setHover(null)
        ctx.setGesture({
          kind: 'arrow',
          from: fromId,
          anchor,
          start: point,
          current: point,
          target: null,
          moved: false,
        })
        capture()
        return
      }
    }
    const selectionBounds = ctx.getSelectionBounds()
    const handle = target?.closest<HTMLElement>('[data-canvas-handle]')
    if (handle && canWrite && selectionBounds) {
      ctx.setGesture({
        kind: 'resize',
        handle: handle.dataset.canvasHandle as CanvasHandle,
        start: point,
        bounds: selectionBounds,
        origins: ctx.getSelectedShapes().map((object) => ({
          id: object.id,
          block: object.shape === 'block',
          scale: object.scale,
          x: object.x,
          y: object.y,
          width: object.width,
          height: object.height,
        })),
      })
      capture()
      return
    }
    const hit = objectAt(point)
    const selection = ctx.getSelection()
    if (hit) {
      if (event.shiftKey) {
        const whole = grouped([hit.id])
        ctx.setSelection(
          selection.includes(hit.id)
            ? selection.filter((id) => !whole.includes(id))
            : [...selection, ...whole.filter((id) => !selection.includes(id))],
        )
        return
      }
      let nextSelection = selection
      if (!selection.includes(hit.id)) {
        nextSelection = grouped([hit.id])
        ctx.setSelection(nextSelection)
      }
      if (!canWrite) return
      const shown = ctx.getShown()
      ctx.setGesture({
        kind: 'move',
        start: point,
        moved: false,
        origins: shown
          .filter((object) => nextSelection.includes(object.id))
          .filter((object) => object.shape !== 'arrow')
          .filter((object) => !isLocked(object, 'x') || !isLocked(object, 'y'))
          .map((object) => ({ id: object.id, x: object.x, y: object.y })),
        // The dots of a selected arrow travel with the selection.
        arrows: shown
          .filter((object) => nextSelection.includes(object.id))
          .filter((object) => object.shape === 'arrow')
          .map((object) => ({ id: object.id, points: object.points })),
      })
      capture()
      return
    }
    const add = event.shiftKey ? [...selection] : []
    ctx.setSelection(add)
    ctx.setGesture({ kind: 'marquee', start: point, current: point, add })
    capture()
  }

  // NFR-CANVAS-002: coalesce high-frequency pointermove bursts to at most one
  // animation frame pass per display refresh while preserving multi-finger
  // touch positions and flushing synchronously on pointerup/pointercancel.
  function handlePointerMove(event: PointerEvent): void {
    if (ctx.isDestroyed()) return
    if (event.pointerType === 'touch' && touches.has(event.pointerId)) {
      touches.set(event.pointerId, screenPoint(event))
    }
    pendingMove = {
      clientX: event.clientX,
      clientY: event.clientY,
      pointerId: event.pointerId,
      pointerType: event.pointerType,
      shiftKey: event.shiftKey,
    }
    if (moveFrameId !== null) return
    if (typeof requestAnimationFrame !== 'function') {
      flushPointerMove()
      return
    }
    moveFrameId = requestAnimationFrame(() => {
      moveFrameId = null
      if (ctx.isDestroyed()) {
        pendingMove = null
        return
      }
      flushPointerMove()
    })
  }

  function handlePointerUp(event: PointerEvent): void {
    flushPointerMove()
    if (event.button === 1) middleButtonAt = performance.now()
    touches.delete(event.pointerId)
    const active = ctx.getGesture()
    // A third finger lifting leaves the two that scroll and zoom.
    if (active?.kind === 'pinch' && !active.ids.includes(event.pointerId)) {
      return
    }
    if (holdTimer) clearTimeout(holdTimer)
    holdTimer = null
    if (!active || active.kind === 'height') return
    ctx.setGesture(null)
    const surface = ctx.getSurface()
    if (surface?.hasPointerCapture?.(event.pointerId)) {
      surface.releasePointerCapture(event.pointerId)
    }
    // FR-CANVAS-152: the finger left on the canvas starts nothing.
    if (active.kind === 'pinch') return
    if (active.kind === 'arrow') {
      if (!active.moved) return
      const to = attachAt(canvasPoint(event), active.from)
      if (!to) {
        // FR-CANVAS-215: brief feedback when an arrow is released on empty space.
        ctx.showFeedback('Drop on another shape to connect')
        return
      }
      const style = ctx.getStyle()
      ctx.createObject({
        shape: 'arrow',
        start: active.from,
        end: to.id,
        ...(active.anchor ? { start_anchor: active.anchor } : {}),
        ...(to.anchor ? { end_anchor: to.anchor } : {}),
        points: [],
        stroke: style.stroke,
        stroke_width: style.stroke_width,
        // FR-CANVAS-164, FR-CANVAS-228: a new arrow keeps a line and chosen bend style.
        stroke_style: arrowLineStyle(style.stroke_style),
        arrow_style: style.arrow_style,
      })
      return
    }
    if (active.kind === 'end') {
      // FR-CANVAS-102, FR-CANVAS-215: released away from any shape, or not
      // dragged at all, the arrow stays. Re-attaching to a different shape
      // clears stale manual waypoints in the same change.
      if (!active.moved) return
      const to = attachAt(canvasPoint(event), active.fixed)
      const arrow = ctx.getShown().find((object) => object.id === active.id)
      if (!arrow) return
      if (!to) {
        ctx.showFeedback('Drop on a shape to attach arrow')
        return
      }
      const changedShape =
        active.end === 'start' ? arrow.start !== to.id : arrow.end !== to.id
      const values: CanvasChange['values'] =
        active.end === 'start'
          ? { start: to.id, start_anchor: to.anchor }
          : { end: to.id, end_anchor: to.anchor }
      if (changedShape && arrow.points.length > 0) values.points = []
      const same =
        active.end === 'start'
          ? arrow.start === to.id && arrow.start_anchor === to.anchor
          : arrow.end === to.id && arrow.end_anchor === to.anchor
      if (!same) ctx.onChange([{ id: active.id, values }])
      return
    }
    if (active.kind === 'point') {
      commitDrafts()
      return
    }
    if (active.kind === 'draw') {
      ctx.finishDraw(active.shape, active.start, canvasPoint(event))
      return
    }
    if (active.kind === 'move' || active.kind === 'resize') commitDrafts()
  }

  function handlePointerCancel(event: PointerEvent): void {
    flushPointerMove()
    touches.delete(event.pointerId)
    const active = ctx.getGesture()
    if (active?.kind === 'pinch' && !active.ids.includes(event.pointerId)) {
      return
    }
    if (holdTimer) clearTimeout(holdTimer)
    holdTimer = null
    // The browser took the gesture (a touch scroll): nothing is stored.
    ctx.setGesture(null)
    ctx.setHover(null)
    ctx.setDrafts({})
  }

  function handleDoubleClick(event: MouseEvent): void {
    flushPointerMove()
    refreshSurfaceRect()
    if (!ctx.getCanWrite() || ctx.getTool() !== 'select') return
    const target = event.target as HTMLElement | null
    if (target?.closest('.canvas-text-editor')) return
    // FR-CANVAS-176: a double click in a block object's content is its own.
    if (blockContentAt(event)) return
    // FR-CANVAS-092: a double click takes a dot out of the path. The press
    // that started it captured the pointer, so the clicks reach the canvas
    // rather than the dot: the dot is found by where it is.
    const dot = dotAt(event)
    if (dot !== null) {
      ctx.removeDots([dot])
      return
    }
    const point = canvasPoint(event)
    const hit = objectAt(point)
    if (hit) {
      // FR-CANVAS-191: on a block object, it is on its top bar: a rename.
      if (hit.shape !== 'arrow') ctx.startEditing(hit, true)
      return
    }
    // FR-CANVAS-026: a double click on empty canvas starts a text there.
    ctx.finishDraw('text', point, point)
  }

  function handleContextMenu(event: MouseEvent): void {
    flushPointerMove()
    refreshSurfaceRect()
    // FR-CANVAS-176: the content of a block object keeps the browser's menu.
    if (blockContentAt(event)) return
    if (!ctx.getCanWrite()) return
    // FR-CANVAS-148: right-clicked on a dot, the menu offers to remove it.
    const dot = dotAt(event)
    const editedArrow = ctx.getEditedArrow()
    if (dot !== null && editedArrow) {
      event.preventDefault()
      if (ctx.hasEditing()) ctx.commitEditing()
      ctx.openMenu(screenPoint(event), editedArrow, dot)
      return
    }
    const point = canvasPoint(event)
    const hit = objectAt(point)
    if (!hit && !inSelectionFrame(point)) return
    event.preventDefault()
    if (ctx.hasEditing()) ctx.commitEditing()
    ctx.openMenu(screenPoint(event), hit)
  }

  // FR-CANVAS-153: two fingers on the canvas are the canvas's, not the
  // page's: their touches are cancelled so the page neither scrolls nor
  // zooms. One finger is left alone, to scroll the page over a canvas that
  // is not in use. Fingers count wherever on the canvas they landed, a dot
  // or a handle included. Svelte adds touch listeners as passive, so this
  // one is added by hand.
  function twoFingers(node: HTMLElement) {
    const listener = (event: TouchEvent) => {
      const onCanvas = Array.from(event.touches).filter(
        (touch) => touch.target instanceof Node && node.contains(touch.target),
      ).length
      if (onCanvas >= 2 && event.cancelable) event.preventDefault()
    }
    node.addEventListener('touchstart', listener, { passive: false })
    node.addEventListener('touchmove', listener, { passive: false })
    return {
      destroy: () => {
        node.removeEventListener('touchstart', listener)
        node.removeEventListener('touchmove', listener)
      },
    }
  }

  // A wheel listener that may cancel the scroll has to be registered as not
  // passive, which an element attribute does not do.
  function wheel(node: HTMLElement) {
    const listener = (event: WheelEvent) => {
      const command = event.ctrlKey || event.metaKey
      // FR-CANVAS-176: over a block object's content that can scroll that
      // way, the wheel scrolls it; Ctrl or Meta still zooms everywhere.
      const content = command ? null : blockContentAt(event)
      if (content && scrollsInside(event.target, content, event)) return
      // FR-CANVAS-070: a canvas that fills the window zooms with the wheel
      // alone; one in the page leaves the wheel to the page unless Ctrl or
      // Meta is held.
      if (!ctx.getExpanded() && !command) return
      // FR-CANVAS-021: zoom about the centre of the view.
      event.preventDefault()
      const factor = Math.exp(-event.deltaY * 0.0015)
      const viewport = ctx.getViewport()
      ctx.moveView(zoomAt(viewport, viewCenter(), viewport.zoom * factor))
    }
    node.addEventListener('wheel', listener, { passive: false })
    return { destroy: () => node.removeEventListener('wheel', listener) }
  }

  function startHeightDrag(event: PointerEvent): void {
    if (!ctx.getCanWrite() || ctx.getExpanded()) return
    event.preventDefault()
    ctx.setGesture({
      kind: 'height',
      startY: event.clientY,
      origin: ctx.getHeight(),
    })
    try {
      ;(event.currentTarget as HTMLElement).setPointerCapture(event.pointerId)
    } catch {
      // A pointer the browser does not track cannot be captured; the drag
      // still follows it while it stays over the handle.
    }
  }

  function moveHeightDrag(event: PointerEvent): void {
    const active = ctx.getGesture()
    if (active?.kind !== 'height') return
    ctx.setHeightDraft(
      Math.min(
        CANVAS_MAX_HEIGHT,
        Math.max(
          CANVAS_MIN_HEIGHT,
          active.origin + event.clientY - active.startY,
        ),
      ),
    )
  }

  function endHeightDrag(): void {
    if (ctx.getGesture()?.kind !== 'height') return
    ctx.setGesture(null)
    const draft = ctx.getHeightDraft()
    if (draft !== null && draft !== ctx.getHeight()) ctx.onHeight(draft)
    ctx.setHeightDraft(null)
  }

  // FR-CANVAS-179: image files dropped on the canvas go where they land; the
  // page does not take them as well.
  function takesDrop(event: DragEvent): boolean {
    return (
      ctx.getCanWrite() &&
      !!ctx.getOnPasteFiles() &&
      carriesFiles(event.dataTransfer)
    )
  }

  function handleDragOver(event: DragEvent): void {
    if (!takesDrop(event)) return
    event.preventDefault()
    event.stopPropagation()
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
  }

  function handleDrop(event: DragEvent): void {
    if (!takesDrop(event)) return
    flushPointerMove()
    refreshSurfaceRect()
    event.preventDefault()
    event.stopPropagation()
    const files = transferImageFiles(event.dataTransfer)
    if (files.length > 0) ctx.getOnPasteFiles()?.(files, canvasPoint(event))
  }

  function destroy(): void {
    clearPendingMove()
    invalidateSurfaceRect()
    if (holdTimer) clearTimeout(holdTimer)
    holdTimer = null
    if (pointerTimer) clearTimeout(pointerTimer)
    pointerTimer = null
    ctx.getOnPointer()?.(null)
  }

  return {
    invalidateSurfaceRect,
    setSurfaceRect,
    refreshSurfaceRect,
    viewCenter,
    clearPendingMove,
    flushPointerMove,
    cancelActiveGesture,
    commitDrafts,
    isRecentMiddleClick,
    handleAuxClick,
    handlePointerDown,
    handlePointerMove,
    handlePointerUp,
    handlePointerCancel,
    leavePointer,
    handleDoubleClick,
    handleContextMenu,
    twoFingers,
    wheel,
    startHeightDrag,
    moveHeightDrag,
    endHeightDrag,
    handleDragOver,
    handleDrop,
    destroy,
  }
}
