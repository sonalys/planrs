import {
  type DraggedFileKind,
  draggedFileKinds,
  transferFiles,
  transferImageFiles,
} from '@/lib/editor/imageFiles'
import type { CanvasFileDropPreview } from './canvasDropPreview'
import {
  arrowLineStyle,
  type ArrowRoute,
  atLeastSize,
  boundsOf,
  CANVAS_ANCHOR_REACH,
  CANVAS_MAX_HEIGHT,
  CANVAS_MIN_HEIGHT,
  CANVAS_SNAP_TOLERANCE_PX,
  type CanvasAnchor,
  type CanvasChange,
  type CanvasFontSize,
  type CanvasHandle,
  type CanvasObject,
  type CanvasObjectInit,
  type CanvasProperty,
  type CanvasShape,
  type CanvasSnapGuide,
  type CanvasStyle,
  type CanvasValues,
  canvasFontMetrics,
  canvasObjectAt,
  nearestAnchor,
  nearestBorderHover,
  type Point,
  type Rect,
  rectContains,
  rectFromPoints,
  resizeRect,
  roundCanvas,
  scaleBlockRect,
  scaleBlockSideRect,
  scaleRectInto,
  snapRectToTargets,
  toCanvasPoint,
  type Viewport,
  withGroups,
  zoomAt,
} from '@/lib/models/canvas/canvas'
import {
  CANVAS_BLOCK_MIN_SIZE,
  canvasImageFit,
  canvasImageNaturalSize,
  fittedCanvasImageRect,
  inCanvasBlockContent,
  isFramelessCanvasBlock,
} from '@/lib/models/canvas/canvasBlock'
import type { CanvasObjectId } from '@/lib/models/ids'
import type { CanvasHoveredControl } from './canvasDraw'

export type PointerTool = 'hand' | 'select'

export type Tool = PointerTool | Exclude<CanvasShape, 'block'>

export type Attachment = { id: CanvasObjectId; anchor: CanvasAnchor | null }

export type Draft = Partial<CanvasValues> & { points?: Point[] }

export type Gesture =
  | { kind: 'pan'; start: Point; last: Point; origin: Viewport }
  | { kind: 'tiltRotate'; start: Point; last: Point; moved: boolean }
  | { kind: 'draw'; shape: CanvasShape; start: Point }
  | { kind: 'marquee'; start: Point; add: CanvasObjectId[] }
  | {
      kind: 'move'
      start: Point
      bounds: Rect | null
      origins: Array<{
        id: CanvasObjectId
        x: number
        y: number
        width: number
        height: number
      }>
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
      origins: Array<
        {
          id: CanvasObjectId
          block: boolean
          natural: { width: number; height: number } | null
          scale: number
          visualScale: number
        } & Rect
      >
      blockScales: number[]
    }
  | { kind: 'height'; startY: number; origin: number }
  | {
      kind: 'pinch'
      ids: [number, number]
      origin: Viewport
      mid: Point
      distance: number
      lastMid: Point
      lastDistance: number
    }
interface PointerMoveSample {
  clientX: number
  clientY: number
  pointerId: number
  pointerType: string
  shiftKey: boolean
  altKey: boolean
}

const DRAG_THRESHOLD_EXPORT = 3
export const DRAG_THRESHOLD = DRAG_THRESHOLD_EXPORT
const DOT_REACH = 12
const MIDDLE_PASTE_MS = 1000
const BORDER_HOVER_REACH = 24

export function isLocked(
  object: CanvasObject,
  property: CanvasProperty,
): boolean {
  return object.locked.includes(property)
}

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

export function blockContentBox(
  object: CanvasObject,
  barHeight: number,
): { width: number; height: number } {
  const height = object.height / object.scale
  const bar = isFramelessCanvasBlock(object.block) ? 0 : barHeight
  return {
    width: object.width / object.scale,
    height: Math.max(0, height - Math.min(bar, height)),
  }
}

let textMeasureContext: CanvasRenderingContext2D | null | undefined

function getTextMeasureContext(): CanvasRenderingContext2D | null {
  if (textMeasureContext !== undefined) return textMeasureContext
  try {
    textMeasureContext = document.createElement('canvas').getContext('2d')
  } catch {
    textMeasureContext = null
  }
  return textMeasureContext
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
    const context = getTextMeasureContext()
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
  getVisibleShown: () => CanvasObject[]
  getRoutes: () => ReadonlyMap<string, ArrowRoute>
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
  setMoveOffset: (next: { dx: number; dy: number } | null) => void
  setSnapGuides: (next: CanvasSnapGuide[]) => void
  setMarqueeRect: (next: Rect | null) => void
  setDrawPreview: (next: ({ shape: CanvasShape } & Rect) | null) => void
  onZoomActivity?: () => void
  getHover: () => { at: Point; target: Attachment | null } | null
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
  canOpenObjectMenu?: (hit: CanvasObject | null) => boolean
  canOpenSurfaceMenu?: () => boolean
  openSurfaceMenu?: (screen: Point) => void
  startEditing: (object: CanvasObject, rename?: boolean) => void
  removeDots: (indexes: number[] | 'all') => void
  finishDraw: (shape: CanvasShape, start: Point, end: Point) => void
  createObject: (values: CanvasObjectInit, edit?: boolean) => void
  showFeedback: (message: string) => void
  onChange: (changes: CanvasChange[]) => void
  onHeight: (height: number) => void
  checkDragConflict?: (ids: readonly CanvasObjectId[]) => string | null
  getOnPointer: () => ((point: Point | null) => void) | undefined
  getOnPasteFiles: () => ((files: File[], at: Point) => void) | undefined
  getOnDropFiles?: () => ((files: File[], at: Point) => void) | undefined
  canAcceptFileDrop?: () => boolean
  setFileDropPreview?: (next: CanvasFileDropPreview | null) => void
  hitTestControl?: (screen: Point) => CanvasHoveredControl | null
  onHoverControl?: (control: CanvasHoveredControl | null) => void
  getHoverConnector?: () => {
    objectId: CanvasObjectId
    anchor: CanvasAnchor
  } | null
  objectAtSpatial?: (point: Point, reach: number) => CanvasObject | null
  shapeAtSpatial?: (point: Point) => CanvasObject | null
  nearestAnchorSpatial?: (
    point: Point,
    reach: number,
    exclude: CanvasObjectId | null,
  ) => { object: CanvasObject; anchor: CanvasAnchor } | null
  nearestBorderHoverSpatial?: (
    point: Point,
    reach: number,
    exclude: ReadonlySet<string>,
  ) => { object: CanvasObject; anchor: CanvasAnchor } | null
  marqueePickSpatial?: (
    box: Rect,
    add: readonly CanvasObjectId[],
  ) => CanvasObjectId[]
  querySnapTargetsSpatial?: (
    movingIds: ReadonlySet<string>,
  ) => CanvasObject[] | null
  groupedIds?: (ids: readonly CanvasObjectId[]) => CanvasObjectId[]
  onFrameFlush?: () => void
  placePin?: (screen: Point, point: Point) => void
  openPinProperties?: (object: CanvasObject) => void
  panCameraBy?: (dx: number, dy: number) => void
  zoomCameraByWheel?: (event: WheelEvent, screen: Point) => void
  pinchCameraTo?: (
    dx: number,
    dy: number,
    scaleFactor: number,
    around: Point,
  ) => void
  canTiltRotate?: () => boolean
  rotatePitchCameraBy?: (dx: number, dy: number) => void
  isMapMode?: () => boolean
  getImageNaturalSize?: (
    object: CanvasObject,
  ) => { width: number; height: number } | null
}

export function createCanvasGestureController(ctx: CanvasGestureContext) {
  let holdStart: Point | null = null
  let holdTimer: ReturnType<typeof setTimeout> | null = null
  let holdOpenedPointerId: number | null = null
  let suppressTouchEnd = false
  let suppressTouchEndTimer: ReturnType<typeof setTimeout> | null = null

  function clearTouchEndSuppression(): void {
    suppressTouchEnd = false
    if (suppressTouchEndTimer !== null) {
      clearTimeout(suppressTouchEndTimer)
      suppressTouchEndTimer = null
    }
  }

  function armTouchEndSuppression(): void {
    suppressTouchEnd = true
    if (suppressTouchEndTimer !== null) clearTimeout(suppressTouchEndTimer)
    suppressTouchEndTimer = setTimeout(() => {
      suppressTouchEnd = false
      suppressTouchEndTimer = null
    }, 150)
  }

  const touches = new Map<number, Point>()

  let touchSelection: CanvasObjectId[] = []
  let pointerSentAt = 0
  let pointerTimer: ReturnType<typeof setTimeout> | null = null
  let surfaceRect: DOMRect | null = null
  let pendingMove: PointerMoveSample | null = null
  let moveFrameId: number | null = null
  let capturedPointerId: number | null = null

  let middleButtonAt = Number.NEGATIVE_INFINITY
  let suppressContextMenuAt = Number.NEGATIVE_INFINITY
  let moveRawDx = 0
  let moveRawDy = 0
  let moveSnapTargets: CanvasObject[] | null = null
  let moveSnapSource: CanvasObject[] | null = null
  let currentGuides: CanvasSnapGuide[] = []

  function clearMoveState(): void {
    moveRawDx = 0
    moveRawDy = 0
    moveSnapTargets = null
    moveSnapSource = null
    ctx.setMoveOffset(null)
    ctx.setMarqueeRect(null)
    ctx.setDrawPreview(null)
    if (currentGuides.length > 0) {
      currentGuides = []
      ctx.setSnapGuides([])
    }
  }

  function sameIds(
    a: readonly CanvasObjectId[],
    b: readonly CanvasObjectId[],
  ): boolean {
    if (a === b) return true
    if (a.length !== b.length) return false
    for (let index = 0; index < a.length; index += 1) {
      if (a[index] !== b[index]) return false
    }
    return true
  }

  function sameGuides(
    a: readonly CanvasSnapGuide[],
    b: readonly CanvasSnapGuide[],
  ): boolean {
    if (a === b) return true
    if (a.length !== b.length) return false
    for (let index = 0; index < a.length; index += 1) {
      const ga = a[index] as CanvasSnapGuide
      const gb = b[index] as CanvasSnapGuide
      if (
        ga.axis !== gb.axis ||
        ga.at !== gb.at ||
        ga.from !== gb.from ||
        ga.to !== gb.to
      ) {
        return false
      }
    }
    return true
  }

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

  function viewCenter(): Point {
    const rect = readSurfaceRect()
    return { x: (rect?.width ?? 0) / 2, y: (rect?.height ?? 0) / 2 }
  }

  function objectAt(point: Point): CanvasObject | null {
    const reach = 6 / ctx.getViewport().zoom
    if (ctx.objectAtSpatial) {
      return ctx.objectAtSpatial(point, reach)
    }
    return canvasObjectAt(ctx.getShown(), point, ctx.getRoutes(), reach)
  }
  function grouped(ids: readonly CanvasObjectId[]): CanvasObjectId[] {
    if (ctx.groupedIds) return ctx.groupedIds(ids)
    return withGroups(ctx.getShown(), ids)
  }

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
    if (content.hasAttribute('data-canvas-block-skeleton')) return null
    if (ctx.getTool() !== 'select' || ctx.getSpaceHeld()) return null
    const point = canvasPoint(event)
    const hit = objectAt(point)
    if (!hit || hit.id !== content.dataset.canvasBlockContent) return null
    return inCanvasBlockContent(hit, point, ctx.getBarHeight()) ? content : null
  }

  function framelessControlAt(event: {
    target: EventTarget | null
    clientX: number
    clientY: number
    button?: number
    pointerType?: string
  }): HTMLElement | null {
    if (
      event.pointerType !== 'touch' &&
      event.button !== undefined &&
      event.button !== 0
    ) {
      return null
    }
    const surface = ctx.getSurface()
    const target = event.target instanceof Element ? event.target : null
    const content = target?.closest<HTMLElement>('[data-canvas-block-content]')
    if (!content || !surface?.contains(content)) return null
    if (content.hasAttribute('data-canvas-block-skeleton')) return null
    if (ctx.getTool() !== 'select' || ctx.getSpaceHeld()) return null
    const control = target?.closest<HTMLElement>(
      'button, a, input, select, textarea',
    )
    if (!control || !content.contains(control)) return null
    const point = canvasPoint(event)
    const hit = objectAt(point)
    if (
      !hit ||
      hit.id !== content.dataset.canvasBlockContent ||
      !isFramelessCanvasBlock(hit.block)
    ) {
      return null
    }
    return control
  }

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

  function attachAt(
    point: Point,
    exclude: CanvasObjectId | null,
  ): Attachment | null {
    const reach = CANVAS_ANCHOR_REACH / ctx.getViewport().zoom
    if (ctx.nearestAnchorSpatial && ctx.shapeAtSpatial) {
      const near = ctx.nearestAnchorSpatial(point, reach, exclude)
      if (near) return { id: near.object.id, anchor: near.anchor }
      const over = ctx.shapeAtSpatial(point)
      return over && over.id !== exclude ? { id: over.id, anchor: null } : null
    }
    const shown = ctx.getShown()
    const near = nearestAnchor(shown, point, reach, exclude)
    if (near) return { id: near.object.id, anchor: near.anchor }
    const over = canvasObjectAt(shown, point)
    return over && over.id !== exclude ? { id: over.id, anchor: null } : null
  }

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
    let best = Number.POSITIVE_INFINITY
    editedArrow.points.forEach((point, index) => {
      const dx = Math.abs(point.x * viewport.zoom + viewport.x - at.x)
      const dy = Math.abs(point.y * viewport.zoom + viewport.y - at.y)
      if (dx <= DOT_REACH && dy <= DOT_REACH) {
        const distance = Math.hypot(dx, dy)
        if (distance <= best) {
          best = distance
          nearest = index
        }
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

  function releaseCapturedPointer(): void {
    if (capturedPointerId === null) return
    const pointerId = capturedPointerId
    capturedPointerId = null
    const surface = ctx.getSurface()
    if (surface?.hasPointerCapture?.(pointerId)) {
      try {
        surface.releasePointerCapture(pointerId)
      } catch {}
    }
  }

  function cancelActiveGesture(): void {
    clearPendingMove()
    if (holdTimer) clearTimeout(holdTimer)
    holdTimer = null
    holdOpenedPointerId = null
    clearTouchEndSuppression()
    releaseCapturedPointer()
    ctx.setGesture(null)
    ctx.setHover(null)
    ctx.setDrafts({})
    clearMoveState()
    ctx.setHeightDraft(null)
  }

  function reconcileObjects(liveIds: ReadonlySet<string>): void {
    const active = ctx.getGesture()
    if (!active) {
      const drafts = ctx.getDrafts()
      const keys = Object.keys(drafts)
      if (keys.some((id) => !liveIds.has(id))) {
        const next: Record<string, Draft> = {}
        for (const [id, draft] of Object.entries(drafts)) {
          if (liveIds.has(id)) next[id] = draft
        }
        ctx.setDrafts(next)
      }
      return
    }
    if (active.kind === 'arrow') {
      if (!liveIds.has(active.from)) cancelActiveGesture()
      return
    }
    if (active.kind === 'end') {
      if (!liveIds.has(active.id) || !liveIds.has(active.fixed)) {
        cancelActiveGesture()
      }
      return
    }
    if (active.kind === 'point') {
      if (!liveIds.has(active.id)) cancelActiveGesture()
      return
    }
    if (active.kind === 'move') {
      const origins = active.origins.filter((entry) => liveIds.has(entry.id))
      const arrows = active.arrows.filter((entry) => liveIds.has(entry.id))
      if (origins.length === 0 && arrows.length === 0) {
        cancelActiveGesture()
        return
      }
      if (
        origins.length !== active.origins.length ||
        arrows.length !== active.arrows.length
      ) {
        moveSnapTargets = null
        moveSnapSource = null
        if (currentGuides.length > 0) {
          currentGuides = []
          ctx.setSnapGuides([])
        }
        const next: Record<string, Draft> = {}
        for (const [id, draft] of Object.entries(ctx.getDrafts())) {
          if (liveIds.has(id)) next[id] = draft
        }
        if (origins.length === 0) {
          if (active.origins.length > 0 && active.moved && arrows.length > 0) {
            for (const arrow of arrows) {
              if (arrow.points.length === 0) continue
              next[arrow.id] = {
                points: arrow.points.map((entry) => ({
                  x: roundCanvas(entry.x + moveRawDx),
                  y: roundCanvas(entry.y + moveRawDy),
                })),
              }
            }
          }
          clearMoveState()
        }
        ctx.setGesture({
          ...active,
          origins,
          arrows,
          bounds: boundsOf(origins),
        })
        ctx.setDrafts(next)
      }
      return
    }
    if (active.kind === 'resize') {
      const origins = active.origins.filter((entry) => liveIds.has(entry.id))
      if (origins.length === 0) {
        cancelActiveGesture()
        return
      }
      if (origins.length !== active.origins.length) {
        const blockScales: number[] = []
        for (const entry of origins) {
          if (entry.block) blockScales.push(entry.scale / entry.visualScale)
        }
        ctx.setGesture({ ...active, origins, blockScales })
        const next: Record<string, Draft> = {}
        for (const [id, draft] of Object.entries(ctx.getDrafts())) {
          if (liveIds.has(id)) next[id] = draft
        }
        ctx.setDrafts(next)
      }
    }
  }

  function leavePointer(): void {
    clearPendingMove()
    if (pointerTimer) clearTimeout(pointerTimer)
    pointerTimer = null
    ctx.setHover(null)
    ctx.onHoverControl?.(null)
    ctx.getOnPointer()?.(null)
  }

  function between(a: Point, b: Point): { mid: Point; distance: number } {
    return {
      mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
      distance: Math.hypot(a.x - b.x, a.y - b.y),
    }
  }
  function startPinch(): void {
    const [a, b] = [...touches.entries()]
    if (!a || !b) return
    if (holdTimer) clearTimeout(holdTimer)
    holdTimer = null
    ctx.setDrafts({})
    clearMoveState()
    ctx.setHover(null)
    ctx.setSelection(touchSelection)
    const initialPinch = between(a[1], b[1])
    ctx.setGesture({
      kind: 'pinch',
      ids: [a[0], b[0]],
      origin: ctx.getViewport(),
      ...initialPinch,
      lastMid: initialPinch.mid,
      lastDistance: initialPinch.distance,
    })
    const surface = ctx.getSurface()
    for (const id of [a[0], b[0]]) {
      try {
        surface?.setPointerCapture(id)
      } catch {}
    }
  }

  function pinchTo(active: Extract<Gesture, { kind: 'pinch' }>): void {
    const a = touches.get(active.ids[0])
    const b = touches.get(active.ids[1])
    if (!a || !b) return
    const now = between(a, b)
    if (ctx.isMapMode?.() && ctx.pinchCameraTo) {
      const dx = active.lastMid.x - now.mid.x
      const dy = active.lastMid.y - now.mid.y
      const scaleFactor = now.distance / Math.max(1, active.lastDistance)
      active.lastMid = now.mid
      active.lastDistance = now.distance
      ctx.onZoomActivity?.()
      ctx.pinchCameraTo(dx, dy, scaleFactor, now.mid)
      return
    }
    const carried = {
      ...active.origin,
      x: active.origin.x + now.mid.x - active.mid.x,
      y: active.origin.y + now.mid.y - active.mid.y,
    }
    ctx.onZoomActivity?.()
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
        ctx.onHoverControl?.(null)
        ctx.setHover({ at: point, target: attachAt(point, null) })
        return
      }
      if (tool === 'select' && !ctx.getPanning() && !ctx.hasEditing()) {
        const selectedIds = new Set(ctx.getSelection())
        const reach = BORDER_HOVER_REACH / viewport.zoom
        const near = ctx.nearestBorderHoverSpatial
          ? ctx.nearestBorderHoverSpatial(point, reach, selectedIds)
          : nearestBorderHover(ctx.getShown(), point, reach, selectedIds)
        const prev = ctx.getHover()
        if (!near) {
          if (prev !== null) ctx.setHover(null)
        } else if (
          prev?.target?.id !== near.object.id ||
          prev.target.anchor !== near.anchor
        ) {
          ctx.setHover({
            at: point,
            target: { id: near.object.id, anchor: near.anchor },
          })
        }
        ctx.onHoverControl?.(ctx.hitTestControl?.(screen) ?? null)
        return
      }
      ctx.onHoverControl?.(null)
      if (ctx.getHover() !== null) ctx.setHover(null)
      return
    }
    if (!active || active.kind === 'height' || active.kind === 'pinch') return
    if (active.kind === 'arrow' || active.kind === 'end') {
      if (
        !active.moved &&
        Math.hypot(point.x - active.start.x, point.y - active.start.y) *
          viewport.zoom <
          DRAG_THRESHOLD
      ) {
        return
      }
      if (!active.moved && active.kind === 'end') {
        const blocker = ctx.checkDragConflict?.([active.id]) ?? null
        if (blocker) {
          cancelActiveGesture()
          ctx.showFeedback(`${blocker} is dragging this`)
          return
        }
      }
      ctx.setGesture({
        ...active,
        moved: true,
        current: point,
        target: attachAt(
          point,
          active.kind === 'arrow' ? active.from : active.fixed,
        ),
      })
      return
    }
    if (active.kind === 'point') {
      if (
        !active.moved &&
        Math.hypot(screen.x - active.start.x, screen.y - active.start.y) <
          DRAG_THRESHOLD
      ) {
        return
      }
      if (!active.moved) {
        const blocker = ctx.checkDragConflict?.([active.id]) ?? null
        if (blocker) {
          cancelActiveGesture()
          ctx.showFeedback(`${blocker} is dragging this`)
          return
        }
      }
      if (holdTimer) clearTimeout(holdTimer)
      holdTimer = null
      const nextPoints = [...active.points]
      nextPoints[active.index] = {
        x: roundCanvas(point.x),
        y: roundCanvas(point.y),
      }
      ctx.setGesture({ ...active, moved: true, points: nextPoints })
      ctx.setDrafts({
        ...ctx.getDrafts(),
        [active.id]: { points: nextPoints },
      })
      return
    }
    if (active.kind === 'tiltRotate') {
      if (
        !active.moved &&
        Math.hypot(screen.x - active.start.x, screen.y - active.start.y) <
          DRAG_THRESHOLD
      ) {
        return
      }
      const dxTilt = screen.x - active.last.x
      const dyTilt = screen.y - active.last.y
      active.last = screen
      if (!active.moved) {
        active.moved = true
        ctx.setGesture({ ...active })
      }
      ctx.rotatePitchCameraBy?.(dxTilt, dyTilt)
      return
    }
    if (active.kind === 'pan') {
      if (ctx.isMapMode?.() && ctx.panCameraBy) {
        const dxPan = active.last.x - screen.x
        const dyPan = active.last.y - screen.y
        active.last = screen
        ctx.panCameraBy(dxPan, dyPan)
        return
      }
      ctx.moveView({
        ...active.origin,
        x: active.origin.x + screen.x - active.start.x,
        y: active.origin.y + screen.y - active.start.y,
      })
      return
    }
    if (active.kind === 'draw') {
      ctx.setDrawPreview({
        shape: active.shape,
        ...rectFromPoints(active.start, point),
      })
      return
    }
    if (active.kind === 'marquee') {
      const box = rectFromPoints(active.start, point)
      ctx.setMarqueeRect(box)
      let picked: CanvasObjectId[]
      if (ctx.marqueePickSpatial) {
        picked = ctx.marqueePickSpatial(box, active.add)
      } else {
        const routes = ctx.getRoutes()
        const existing =
          active.add.length > 0 ? new Set<string>(active.add) : null
        picked = active.add.length > 0 ? [...active.add] : []
        for (const object of ctx.getShown()) {
          if (existing?.has(object.id)) continue
          if (object.shape !== 'arrow') {
            if (rectContains(box, object)) picked.push(object.id)
            continue
          }
          const bounds = routes.get(object.id)?.bounds ?? null
          if (bounds !== null && rectContains(box, bounds)) {
            picked.push(object.id)
          }
        }
      }
      const nextSelected = grouped(picked)
      if (!sameIds(ctx.getSelection(), nextSelected)) {
        ctx.setSelection(nextSelected)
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
      if (!active.moved) {
        const dragIds = [
          ...active.origins.map((entry) => entry.id),
          ...active.arrows.map((entry) => entry.id),
        ]
        const blocker = ctx.checkDragConflict?.(dragIds) ?? null
        if (blocker) {
          cancelActiveGesture()
          ctx.showFeedback(`${blocker} is dragging this`)
          return
        }
      }
      if (holdTimer) clearTimeout(holdTimer)
      holdTimer = null
      let snappedDx = dx
      let snappedDy = dy
      let guides: CanvasSnapGuide[] = []
      if (active.bounds && !sample.altKey) {
        const movingIds = new Set<string>(
          active.origins.map((entry) => entry.id),
        )
        const spatialTargets = ctx.querySnapTargetsSpatial?.(movingIds) ?? null
        let targets: CanvasObject[]
        if (spatialTargets !== null) {
          targets = spatialTargets
        } else {
          const visible = ctx.getVisibleShown()
          if (moveSnapTargets === null || moveSnapSource !== visible) {
            moveSnapTargets = visible.filter(
              (object) => object.shape !== 'arrow' && !movingIds.has(object.id),
            )
            moveSnapSource = visible
          }
          targets = moveSnapTargets
        }
        const rawBounds: Rect = {
          x: active.bounds.x + dx,
          y: active.bounds.y + dy,
          width: active.bounds.width,
          height: active.bounds.height,
        }
        const snap = snapRectToTargets(
          rawBounds,
          targets,
          CANVAS_SNAP_TOLERANCE_PX / Math.max(viewport.zoom, 0.01),
        )
        snappedDx = dx + snap.dx
        snappedDy = dy + snap.dy
        guides = snap.guides
      }
      if (!active.moved) {
        ctx.setGesture({ ...active, moved: true })
      }
      if (!sameGuides(currentGuides, guides)) {
        currentGuides = guides
        ctx.setSnapGuides(guides)
      }
      if (active.origins.length > 0) {
        moveRawDx = snappedDx
        moveRawDy = snappedDy
        ctx.setMoveOffset({
          dx: roundCanvas(snappedDx),
          dy: roundCanvas(snappedDy),
        })
        return
      }
      const next = { ...ctx.getDrafts() }
      for (const arrow of active.arrows) {
        if (arrow.points.length === 0) continue
        next[arrow.id] = {
          points: arrow.points.map((entry) => ({
            x: roundCanvas(entry.x + snappedDx),
            y: roundCanvas(entry.y + snappedDy),
          })),
        }
      }
      ctx.setDrafts(next)
      return
    }
    const allAspectLocked =
      active.origins.length > 0 &&
      active.origins.every((origin) => origin.natural !== null)
    const scalingCorner =
      active.handle.length === 2 && active.blockScales.length > 0
    const scalingSide =
      active.handle.length === 1 &&
      allAspectLocked &&
      active.blockScales.length > 0
    const { box, factor } = scalingCorner
      ? scaleBlockRect(
          active.bounds,
          active.handle,
          dx,
          dy,
          active.blockScales,
        )
      : scalingSide
        ? scaleBlockSideRect(
            active.bounds,
            active.handle as 'n' | 'e' | 's' | 'w',
            dx,
            dy,
            active.blockScales,
          )
        : {
            box: resizeRect(
              active.bounds,
              active.handle,
              dx,
              dy,
              sample.shiftKey,
            ),
            factor: 1,
          }
    const next: Record<string, Draft> = {}
    for (const origin of active.origins) {
      const rect = rounded(scaleRectInto(origin, active.bounds, box))
      if (!origin.block) next[origin.id] = rect
      else if (scalingCorner || scalingSide) {
        const scale = Math.round(origin.scale * factor * 10000) / 10000
        next[origin.id] = { ...rect, scale }
      } else if (origin.natural) {
        next[origin.id] = rounded(fittedCanvasImageRect(rect, origin.natural))
      } else {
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
    const liveIds = new Set<string>(ctx.getShown().map((object) => object.id))
    const changes = Object.entries(ctx.getDrafts())
      .filter(([id]) => liveIds.has(id))
      .map(([id, values]) => ({
        id: id as CanvasObjectId,
        values,
      }))
    if (changes.length > 0) ctx.onChange(changes)
    ctx.setDrafts({})
  }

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
    if (event.pointerType !== 'touch' || event.isPrimary) {
      holdOpenedPointerId = null
      clearTouchEndSuppression()
    }
    flushPointerMove()
    refreshSurfaceRect()
    if (event.button === 1) middleButtonAt = performance.now()
    const target = event.target as HTMLElement | null
    if (target?.closest('.canvas-text-editor')) return
    if (
      event.button !== 1 &&
      (blockContentAt(event) || framelessControlAt(event))
    ) {
      const overControl =
        (event.button === 0 ||
          (event.pointerType === 'touch' && event.isPrimary)) &&
        ctx.getCanWrite() &&
        !ctx.hasEditing() &&
        (ctx.hitTestControl?.(screenPoint(event)) ?? null) !== null
      if (!overControl) {
        if (event.pointerType !== 'touch') return
        if (event.isPrimary) touches.clear()
        touches.set(event.pointerId, screenPoint(event))
        if (touches.size < 2) touchSelection = ctx.getSelection()
        else if (ctx.getGesture()?.kind !== 'pinch') startPinch()
        return
      }
    }
    ctx.bumpCreateGeneration()
    ctx.flushNudge()
    if (ctx.hasEditing()) ctx.commitEditing()
    ctx.clearOverlays()
    const screen = screenPoint(event)
    const viewport = ctx.getViewport()
    const point = toCanvasPoint(viewport, screen)
    if (event.pointerType === 'touch') {
      if (event.isPrimary) touches.clear()
      touches.set(event.pointerId, screen)
      if (touches.size >= 2) {
        if (ctx.getGesture()?.kind !== 'pinch') startPinch()
        return
      }
      touchSelection = ctx.getSelection()
    }
    const canWrite = ctx.getCanWrite()
    if (event.pointerType === 'touch') {
      const canTouchMenu =
        canWrite || Boolean(ctx.canOpenObjectMenu?.(objectAt(point)))
      if (canTouchMenu) {
        if (holdTimer) clearTimeout(holdTimer)
        holdStart = screen
        const holdPointerId = event.pointerId
        const heldDot = canWrite ? dotAt(event) : null
        holdTimer = setTimeout(() => {
          holdTimer = null
          ctx.setGesture(null)
          ctx.setDrafts({})
          clearMoveState()
          releaseCapturedPointer()
          const arrow = ctx.getEditedArrow()
          if (heldDot !== null && arrow) {
            holdOpenedPointerId = holdPointerId
            ctx.openMenu(screen, arrow, heldDot)
            return
          }
          const hit = objectAt(point)
          if (
            (hit && (canWrite || ctx.canOpenObjectMenu?.(hit))) ||
            (canWrite && inSelectionFrame(point))
          ) {
            holdOpenedPointerId = holdPointerId
            ctx.openMenu(screen, hit)
          } else if (canWrite && ctx.canOpenSurfaceMenu?.()) {
            holdOpenedPointerId = holdPointerId
            ctx.openSurfaceMenu?.(screen)
          }
        }, 550)
      }
    }
    const capture = () => {
      capturedPointerId = event.pointerId
      try {
        ctx.getSurface()?.setPointerCapture(event.pointerId)
      } catch {}
    }
    if (
      (event.button === 2 || (event.button === 0 && event.ctrlKey)) &&
      ctx.canTiltRotate?.()
    ) {
      event.preventDefault()
      ctx.getSurface()?.focus({ preventScroll: true })
      ctx.setGesture({
        kind: 'tiltRotate',
        start: screen,
        last: screen,
        moved: false,
      })
      capture()
      return
    }
    if (event.button === 1 || (event.button === 0 && ctx.getPanning())) {
      event.preventDefault()
      ctx.getSurface()?.focus({ preventScroll: true })
      ctx.setGesture({
        kind: 'pan',
        start: screen,
        last: screen,
        origin: viewport,
      })
      capture()
      return
    }
    if (event.button !== 0) return
    ctx.getSurface()?.focus({ preventScroll: true })
    const tool = ctx.getTool()
    if (tool === 'pin' && canWrite && ctx.placePin) {
      event.preventDefault()
      ctx.placePin(screen, point)
      return
    }
    if (tool === 'arrow' && canWrite) {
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
    const controlHit = ctx.hitTestControl?.(screen) ?? null
    const endHandle = target?.closest<HTMLElement>('[data-canvas-end]')
    const endKind: 'start' | 'end' | null = endHandle
      ? endHandle.dataset.canvasEnd === 'start'
        ? 'start'
        : 'end'
      : controlHit?.kind === 'end' && controlHit.end
        ? controlHit.end
        : null
    if (endKind && editedArrow) {
      const fixed = endKind === 'start' ? editedArrow.end : editedArrow.start
      if (!fixed) return
      ctx.setGesture({
        kind: 'end',
        id: editedArrow.id,
        end: endKind,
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
    if (
      editedArrow &&
      (dot ||
        controlHit?.kind === 'point' ||
        controlHit?.kind === 'midpoint')
    ) {
      const points = editedArrow.points.map((entry) => ({ ...entry }))
      let index = 0
      if (dot) {
        index = Number(dot.dataset.canvasPoint)
        if (dot.dataset.canvasMidpoint !== undefined) {
          index = Number(dot.dataset.canvasMidpoint)
          points.splice(index, 0, { x: point.x, y: point.y })
        }
      } else if (controlHit?.kind === 'midpoint' && controlHit.leg !== undefined) {
        index = controlHit.leg
        points.splice(index, 0, { x: point.x, y: point.y })
      } else if (controlHit?.kind === 'point' && controlHit.index !== undefined) {
        index = controlHit.index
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
      const drawShape = tool as CanvasShape
      ctx.setDrawPreview({
        shape: drawShape,
        x: point.x,
        y: point.y,
        width: 0,
        height: 0,
      })
      ctx.setGesture({
        kind: 'draw',
        shape: drawShape,
        start: point,
      })
      capture()
      return
    }
    const connector = target?.closest<HTMLElement>('[data-canvas-connector]')
    if (canWrite && (connector || controlHit?.kind === 'connector')) {
      const fallbackConn = !connector ? ctx.getHoverConnector?.() : null
      const anchor = (
        connector
          ? connector.dataset.canvasConnector
          : fallbackConn?.anchor
      ) as CanvasAnchor | undefined
      const fromId =
        (connector
          ? (connector.dataset.canvasConnectorObject as
              | CanvasObjectId
              | undefined) ?? ctx.getSingle()?.id
          : fallbackConn?.objectId) ?? undefined
      if (fromId && anchor) {
        ctx.setHover(null)
        ctx.onHoverControl?.(null)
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
    const resizeHandle = (
      handle
        ? handle.dataset.canvasHandle
        : controlHit?.kind === 'handle'
          ? controlHit.handle
          : undefined
    ) as CanvasHandle | undefined
    if (resizeHandle && canWrite && selectionBounds) {
      const origins = ctx
        .getSelectedShapes()
        .filter((object) => object.shape !== 'pin')
        .map((object) => ({
          id: object.id,
          block: object.shape === 'block',
          natural:
            object.shape === 'block' &&
            object.block?.type === 'image' &&
            canvasImageFit(object.block) === 'fit'
              ? (ctx.getImageNaturalSize?.(object) ??
                canvasImageNaturalSize(object.block))
              : null,
          scale: object.scale,
          visualScale: object.visualScale ?? 1,
          x: object.x,
          y: object.y,
          width: object.width,
          height: object.height,
        }))
      if (origins.length === 0) return
      const blocker =
        ctx.checkDragConflict?.(origins.map((entry) => entry.id)) ?? null
      if (blocker) {
        ctx.showFeedback(`${blocker} is dragging this`)
        return
      }
      const blockScales: number[] = []
      for (const entry of origins) {
        if (entry.block) blockScales.push(entry.scale / entry.visualScale)
      }
      ctx.setGesture({
        kind: 'resize',
        handle: resizeHandle,
        start: point,
        bounds: selectionBounds,
        origins,
        blockScales,
      })
      capture()
      return
    }
    const hit = objectAt(point)
    const selection = ctx.getSelection()
    if (hit) {
      if (isFramelessCanvasBlock(hit.block)) {
        event.preventDefault()
        ctx.getSurface()?.focus({ preventScroll: true })
      }
      const selectionSet = new Set<string>(selection)
      if (event.shiftKey) {
        const whole = grouped([hit.id])
        if (selectionSet.has(hit.id)) {
          const wholeSet = new Set<string>(whole)
          ctx.setSelection(selection.filter((id) => !wholeSet.has(id)))
        } else {
          ctx.setSelection([
            ...selection,
            ...whole.filter((id) => !selectionSet.has(id)),
          ])
        }
        return
      }
      let nextSelection = selection
      let nextSelectionSet = selectionSet
      if (!selectionSet.has(hit.id)) {
        nextSelection = grouped([hit.id])
        nextSelectionSet = new Set<string>(nextSelection)
        ctx.setSelection(nextSelection)
      }
      if (!canWrite) {
        if (hit.shape === 'pin' && nextSelection.length === 1) {
          ctx.openPinProperties?.(hit)
        }
        return
      }
      const shown = ctx.getShown()
      const origins: Array<{
        id: CanvasObjectId
        x: number
        y: number
        width: number
        height: number
      }> = []
      const arrows: Array<{ id: CanvasObjectId; points: Point[] }> = []
      for (const object of shown) {
        if (!nextSelectionSet.has(object.id)) continue
        if (object.shape === 'arrow') {
          arrows.push({ id: object.id, points: object.points })
        } else if (
          object.shape === 'pin'
            ? !object.pin?.locked.includes('coordinates')
            : !isLocked(object, 'x') || !isLocked(object, 'y')
        ) {
          origins.push({
            id: object.id,
            x: object.x,
            y: object.y,
            width: object.width,
            height: object.height,
          })
        }
      }
      clearMoveState()
      ctx.setGesture({
        kind: 'move',
        start: point,
        bounds: boundsOf(origins),
        moved: false,
        origins,
        arrows,
      })
      capture()
      return
    }
    const add = event.shiftKey ? [...selection] : []
    ctx.setSelection(add)
    ctx.setMarqueeRect({ x: point.x, y: point.y, width: 0, height: 0 })
    ctx.setGesture({ kind: 'marquee', start: point, add })
    capture()
  }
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
      altKey: event.altKey,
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
      ctx.onFrameFlush?.()
    })
  }

  function handlePointerUp(event: PointerEvent): void {
    flushPointerMove()
    if (event.button === 1) middleButtonAt = performance.now()
    touches.delete(event.pointerId)
    const active = ctx.getGesture()
    if (active?.kind === 'pinch' && !active.ids.includes(event.pointerId)) {
      return
    }
    if (holdTimer) clearTimeout(holdTimer)
    holdTimer = null
    if (
      holdOpenedPointerId !== null &&
      event.pointerId === holdOpenedPointerId
    ) {
      holdOpenedPointerId = null
      armTouchEndSuppression()
    }
    if (!active || active.kind === 'height') return
    ctx.setGesture(null)
    capturedPointerId = null
    const surface = ctx.getSurface()
    if (surface?.hasPointerCapture?.(event.pointerId)) {
      surface.releasePointerCapture(event.pointerId)
    }
    if (active.kind === 'pinch') return
    if (active.kind === 'tiltRotate') {
      if (active.moved) suppressContextMenuAt = performance.now()
      return
    }
    if (active.kind === 'arrow') {
      if (!active.moved) return
      const from = ctx
        .getShown()
        .find((object) => object.id === active.from && object.shape !== 'arrow')
      if (!from) return
      const to = attachAt(canvasPoint(event), active.from)
      if (!to) {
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
        stroke_style: arrowLineStyle(style.stroke_style),
        arrow_style: style.arrow_style,
      })
      return
    }
    if (active.kind === 'end') {
      if (!active.moved) return
      const shown = ctx.getShown()
      const arrow = shown.find((object) => object.id === active.id)
      const fixedExists = shown.some(
        (object) => object.id === active.fixed && object.shape !== 'arrow',
      )
      if (!arrow || !fixedExists) return
      const to = attachAt(canvasPoint(event), active.fixed)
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
    if (active.kind === 'marquee') {
      ctx.setMarqueeRect(null)
      return
    }
    if (active.kind === 'draw') {
      ctx.setDrawPreview(null)
      ctx.finishDraw(active.shape, active.start, canvasPoint(event))
      return
    }
    if (active.kind === 'move') {
      if (active.origins.length > 0) {
        if (active.moved) {
          const liveIds = new Set<string>(
            ctx.getShown().map((object) => object.id),
          )
          const changes: CanvasChange[] = []
          for (const origin of active.origins) {
            if (!liveIds.has(origin.id)) continue
            changes.push({
              id: origin.id,
              values: {
                x: roundCanvas(origin.x + moveRawDx),
                y: roundCanvas(origin.y + moveRawDy),
              },
            })
          }
          for (const arrow of active.arrows) {
            if (arrow.points.length === 0 || !liveIds.has(arrow.id)) continue
            changes.push({
              id: arrow.id,
              values: {
                points: arrow.points.map((entry) => ({
                  x: roundCanvas(entry.x + moveRawDx),
                  y: roundCanvas(entry.y + moveRawDy),
                })),
              },
            })
          }
          if (changes.length > 0) ctx.onChange(changes)
        }
        clearMoveState()
        return
      }
      commitDrafts()
      clearMoveState()
      return
    }
    if (active.kind === 'resize') commitDrafts()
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
    if (
      holdOpenedPointerId !== null &&
      event.pointerId === holdOpenedPointerId
    ) {
      holdOpenedPointerId = null
      clearTouchEndSuppression()
    }
    releaseCapturedPointer()
    ctx.setGesture(null)
    ctx.setHover(null)
    ctx.setDrafts({})
    clearMoveState()
  }

  function handleDoubleClick(event: MouseEvent): void {
    flushPointerMove()
    refreshSurfaceRect()
    if (!ctx.getCanWrite() || ctx.getTool() !== 'select') return
    const target = event.target as HTMLElement | null
    if (target?.closest('.canvas-text-editor')) return
    if (blockContentAt(event) || framelessControlAt(event)) return
    const dot = dotAt(event)
    if (dot !== null) {
      ctx.removeDots([dot])
      return
    }
    const point = canvasPoint(event)
    const hit = objectAt(point)
    if (hit) {
      if (hit.shape === 'pin') {
        ctx.openPinProperties?.(hit)
      } else if (hit.shape !== 'arrow') {
        ctx.startEditing(hit, true)
      }
      return
    }
    ctx.finishDraw('text', point, point)
  }

  function handleContextMenu(event: MouseEvent): void {
    flushPointerMove()
    refreshSurfaceRect()
    if (performance.now() - suppressContextMenuAt < 150) {
      event.preventDefault()
      return
    }
    if (blockContentAt(event)) return
    const canWrite = ctx.getCanWrite()
    if (holdTimer) {
      clearTimeout(holdTimer)
      holdTimer = null
    }
    if (holdOpenedPointerId !== null) {
      event.preventDefault()
      return
    }
    const touchHoldPointer =
      touches.size > 0 ? (touches.keys().next().value ?? null) : null
    const cancelTouchHoldGesture = () => {
      if (touchHoldPointer === null) return
      holdOpenedPointerId = touchHoldPointer
      ctx.setGesture(null)
      ctx.setDrafts({})
      clearMoveState()
      releaseCapturedPointer()
    }
    if (!canWrite) {
      const hit = objectAt(canvasPoint(event))
      if (!hit || !ctx.canOpenObjectMenu?.(hit)) return
      event.preventDefault()
      cancelTouchHoldGesture()
      ctx.openMenu(screenPoint(event), hit)
      return
    }
    const dot = dotAt(event)
    const editedArrow = ctx.getEditedArrow()
    if (dot !== null && editedArrow) {
      event.preventDefault()
      cancelTouchHoldGesture()
      if (ctx.hasEditing()) ctx.commitEditing()
      ctx.openMenu(screenPoint(event), editedArrow, dot)
      return
    }
    const point = canvasPoint(event)
    const hit = objectAt(point)
    if (!hit && !inSelectionFrame(point)) {
      if (!ctx.canOpenSurfaceMenu?.()) return
      event.preventDefault()
      cancelTouchHoldGesture()
      if (ctx.hasEditing()) ctx.commitEditing()
      ctx.openSurfaceMenu?.(screenPoint(event))
      return
    }
    event.preventDefault()
    cancelTouchHoldGesture()
    if (ctx.hasEditing()) ctx.commitEditing()
    ctx.openMenu(screenPoint(event), hit)
  }
  function twoFingers(node: HTMLElement) {
    const listener = (event: TouchEvent) => {
      const onCanvas = Array.from(event.touches).filter(
        (touch) => touch.target instanceof Node && node.contains(touch.target),
      ).length
      if (onCanvas >= 2 && event.cancelable) event.preventDefault()
    }
    const onTouchEnd = (event: TouchEvent) => {
      if (holdOpenedPointerId !== null || suppressTouchEnd) {
        clearTouchEndSuppression()
        if (event.cancelable) event.preventDefault()
      }
    }
    node.addEventListener('touchstart', listener, { passive: false })
    node.addEventListener('touchmove', listener, { passive: false })
    node.addEventListener('touchend', onTouchEnd, { passive: false })
    return {
      destroy: () => {
        node.removeEventListener('touchstart', listener)
        node.removeEventListener('touchmove', listener)
        node.removeEventListener('touchend', onTouchEnd)
      },
    }
  }
  function wheel(node: HTMLElement) {
    const listener = (event: WheelEvent) => {
      const command = event.ctrlKey || event.metaKey
      if (!ctx.getExpanded() && !command) return
      const content = command ? null : blockContentAt(event)
      if (content && scrollsInside(event.target, content, event)) return
      event.preventDefault()
      if (ctx.isMapMode?.() && ctx.zoomCameraByWheel) {
        ctx.onZoomActivity?.()
        ctx.zoomCameraByWheel(event, screenPoint(event))
        return
      }
      const factor = Math.exp(-event.deltaY * 0.0015)
      const viewport = ctx.getViewport()
      ctx.onZoomActivity?.()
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
    } catch {}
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
  function dropKinds(event: DragEvent): DraggedFileKind[] {
    if (!ctx.getCanWrite()) return []
    if (ctx.canAcceptFileDrop && !ctx.canAcceptFileDrop()) return []
    const onDrop = ctx.getOnDropFiles?.()
    const onPaste = ctx.getOnPasteFiles()
    if (!onDrop && !onPaste) return []
    return draggedFileKinds(event.dataTransfer, { imagesOnly: !onDrop })
  }

  function handleDragOver(event: DragEvent): void {
    const kinds = dropKinds(event)
    if (kinds.length === 0) {
      ctx.setFileDropPreview?.(null)
      return
    }
    refreshSurfaceRect()
    event.preventDefault()
    event.stopPropagation()
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
    const viewport = ctx.getViewport()
    ctx.setFileDropPreview?.({
      screen: screenPoint(event),
      viewport: { x: viewport.x, y: viewport.y, zoom: viewport.zoom },
      kinds,
    })
  }

  function handleDragLeave(event: DragEvent): void {
    const surface = ctx.getSurface()
    const next = event.relatedTarget
    if (surface && next instanceof Node && surface.contains(next)) return
    ctx.setFileDropPreview?.(null)
  }

  function handleDrop(event: DragEvent): void {
    ctx.setFileDropPreview?.(null)
    const kinds = dropKinds(event)
    if (kinds.length === 0) return
    flushPointerMove()
    refreshSurfaceRect()
    event.preventDefault()
    event.stopPropagation()
    const onDrop = ctx.getOnDropFiles?.()
    if (onDrop) {
      const files = transferFiles(event.dataTransfer)
      if (files.length > 0) onDrop(files, canvasPoint(event))
      return
    }
    const files = transferImageFiles(event.dataTransfer)
    if (files.length > 0) ctx.getOnPasteFiles()?.(files, canvasPoint(event))
  }

  function destroy(): void {
    ctx.setFileDropPreview?.(null)
    clearPendingMove()
    invalidateSurfaceRect()
    if (holdTimer) clearTimeout(holdTimer)
    holdTimer = null
    holdOpenedPointerId = null
    clearTouchEndSuppression()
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
    reconcileObjects,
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
    handleDragLeave,
    handleDrop,
    destroy,
  }
}
