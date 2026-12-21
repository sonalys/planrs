import {
  anchorPoint,
  arrowLineStyle,
  type ArrowEnd,
  type ArrowRoute,
  CANVAS_ANCHOR_REACH,
  CANVAS_ANCHORS,
  CANVAS_DEFAULTS,
  CANVAS_HANDLES,
  type CanvasAnchor,
  type CanvasHandle,
  type CanvasLink,
  type CanvasObject,
  type CanvasSnapGuide,
  type CanvasStyle,
  type CanvasValues,
  canvasObjectAt,
  distanceToPath,
  type Point,
  type Rect,
  rectContains,
  routeArrow,
  type Viewport,
} from '@/lib/models/canvas/canvas'
import type { CanvasBlockValue } from '@/lib/models/canvas/canvasBlock'
import type { CanvasObjectId } from '@/lib/models/ids'
import {
  type CanvasAnchorViewVisual,
  type CanvasArrowPreviewVisual,
  type CanvasHoverConnectorVisual,
  type CanvasHoveredControl,
  type CanvasRemoteFrame,
  type CanvasRemotePointerVisual,
  type DrawingPreview,
  clearCanvasDrawCaches,
  createDrawStyleState,
  drawAnchorView,
  drawArrowPreview,
  drawCanvasArrow,
  drawCanvasGridLines,
  drawEditedArrowHandles,
  drawHoverConnector,
  drawMarqueeRect,
  drawRemotePointers,
  drawRemoteSelectionFrames,
  drawSelectionOverlay,
  drawShapeDragShadow,
  drawShapeGeometry,
  drawShapeText,
  drawSkeletonBlockObject,
  drawSnapGuides,
  resetDrawStyleState,
  selectionHandleWorldPosition,
} from './canvasDraw'
import type { Attachment, Gesture, Tool } from './canvasGestures'
import { CanvasSpatialHashGrid } from './canvasSpatialIndex'
import {
  type CanvasBlockTheme,
  resolveCanvasBlockTheme,
} from './canvasTheme'

interface CanvasRenderTelemetry {
  framesRendered: number
  staticFramesRendered: number
  interactiveFramesRendered: number
  panBlitCount: number
  panBlitUsedLastFrame: boolean
  objectsDrawnLastFrame: number
  arrowsDrawnLastFrame: number
  skeletonBlocksDrawnLastFrame: number
  lastRenderMs: number
  indexRebuilds: number
}

export interface CanvasBlockSceneInput {
  shown: readonly CanvasObject[]
  outlines: ReadonlyMap<string, CanvasObject>
  routes: ReadonlyMap<string, ArrowRoute>
  selectionSet: ReadonlySet<string>
  selectedShapes: readonly CanvasObject[]
  selectionBounds: Rect | null
  selectedGroup: boolean
  draggingSelfIds: ReadonlySet<string>
  draggingRemoteIds: ReadonlySet<string>
  draggingMany: boolean
  detailObjectIds: ReadonlySet<string>
  movingShapeIds?: ReadonlySet<string>
  rigidArrowIds?: ReadonlySet<string>
  boundaryArrowIds?: ReadonlySet<string>
  boundaryRoutes?: ReadonlyMap<string, ArrowRoute> | null
  moveOffset: { dx: number; dy: number } | null
  translateSelectionBox: boolean
  hiddenArrowId: CanvasObjectId | null
  editingId: CanvasObjectId | null
  editedArrow: CanvasObject | null
  gesture: Gesture | null
  tool: Tool
  hover: { at: Point; target: Attachment | null } | null
  hoveredControl: CanvasHoveredControl | null
  style: CanvasStyle
  canWrite: boolean
  coarse: boolean
  barHeight: number
  ghosts: ReadonlyArray<{ key: number } & Partial<CanvasValues>>
  drawPreview: DrawingPreview | null
  snapGuides: readonly CanvasSnapGuide[]
  marqueeRect: Rect | null
  remoteFrames: readonly CanvasRemoteFrame[]
  remotePointers: readonly CanvasRemotePointerVisual[]
  liveBlockIds: ReadonlySet<string>
  linkLabel: (link: CanvasLink) => string
}

interface ScreenBox {
  minX: number
  minY: number
  maxX: number
  maxY: number
}

interface OffscreenSurface {
  canvas: OffscreenCanvas | HTMLCanvasElement
  ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D
}

function createOffscreenSurface(
  pixelW: number,
  pixelH: number,
  alpha = false,
): OffscreenSurface | null {
  try {
    if (typeof OffscreenCanvas !== 'undefined') {
      const canvas = new OffscreenCanvas(pixelW, pixelH)
      const ctx = canvas.getContext('2d', { alpha })
      if (ctx) return { canvas, ctx }
    }
    if (typeof document !== 'undefined') {
      const canvas = document.createElement('canvas')
      canvas.width = pixelW
      canvas.height = pixelH
      const ctx = canvas.getContext('2d', { alpha })
      if (ctx) return { canvas, ctx }
    }
  } catch {
    return null
  }
  return null
}

function shapeContainsPoint(object: CanvasObject, point: Point): boolean {
  const halfW = object.width * 0.5
  const halfH = object.height * 0.5
  if (halfW <= 0 || halfH <= 0) return false
  const dx = point.x - (object.x + halfW)
  const dy = point.y - (object.y + halfH)
  if (Math.abs(dx) > halfW || Math.abs(dy) > halfH) return false
  if (object.shape === 'pin') {
    if (object.pin?.lodMode === 'dot') {
      return (dx * dx) / (halfW * halfW) + (dy * dy) / (halfH * halfH) <= 1
    }
    const cx = object.x + halfW
    const headCy = object.y + object.height * (19 / 47)
    const headR = object.width * (14 / 38)
    const hdx = point.x - cx
    const hdy = point.y - headCy
    if (hdx * hdx + hdy * hdy <= headR * headR) return true
    if (point.y >= headCy && point.y <= object.y + object.height) {
      const tipY = object.y + object.height * (42 / 47)
      const denom = Math.max(1e-6, tipY - headCy)
      const t = Math.min(1, Math.max(0, (point.y - headCy) / denom))
      const allowedHalfW = headR * (1 - t) + object.width * 0.08
      return Math.abs(hdx) <= allowedHalfW
    }
    return false
  }
  if (object.shape === 'ellipse') {
    return (dx * dx) / (halfW * halfW) + (dy * dy) / (halfH * halfH) <= 1
  }
  if (object.shape === 'diamond') {
    return Math.abs(dx) / halfW + Math.abs(dy) / halfH <= 1
  }
  return true
}

export class CanvasBlockRenderEngine {
  private canvas: HTMLCanvasElement
  private ctx: CanvasRenderingContext2D | null
  private overlayCanvas: HTMLCanvasElement | null = null
  private overlayCtx: CanvasRenderingContext2D | null = null
  private hostEl: HTMLElement | null
  private theme: CanvasBlockTheme
  private transparentBackground: boolean

  private staticBacking: OffscreenSurface | null = null
  private panScratch: OffscreenSurface | null = null
  private backingSynced = false
  private staticBufferValid = false
  private lastStaticViewport: Viewport | null = null
  private panAnchorViewport: Viewport | null = null

  private viewport: Viewport = { x: 0, y: 0, zoom: 1 }
  private width = 1
  private height = 1
  private dpr = 1
  private paused = false
  private rafId: number | null = null
  private staticDirty = true
  private interactiveDirty = true
  private interactiveHasContent = false
  private prevInteractiveBox: ScreenBox | null = null
  private overlayHasContent = false
  private prevOverlayBox: ScreenBox | null = null

  private scene: CanvasBlockSceneInput | null = null
  private lastShownRef: readonly CanvasObject[] | null = null
  private lastRoutesRef: ReadonlyMap<string, ArrowRoute> | null = null
  private lastEditingId: CanvasObjectId | null = null
  private lastLiveBlockIds: ReadonlySet<string> | null = null
  private lastHiddenArrowId: CanvasObjectId | null = null
  private lastMovingShapeIds: ReadonlySet<string> | undefined
  private lastRigidArrowIds: ReadonlySet<string> | undefined
  private lastBoundaryArrowIds: ReadonlySet<string> | undefined
  private lastDraggingRemoteIds: ReadonlySet<string> | null = null
  private lastDetailIds: ReadonlySet<string> | null = null
  private lastDetailZoomActive = false
  private drawStyleState = createDrawStyleState()

  private objectGrid = new CanvasSpatialHashGrid()
  private shapeGrid = new CanvasSpatialHashGrid()
  private shapeIdxByShownIdx = new Map<string, number>()
  private scratchVisibleIndices: number[] = []
  private scratchHitIndices: number[] = []
  private scratchOccludeIndices: number[] = []
  private scratchSnapTargets: CanvasObject[] = []
  private scratchExcludedIds = new Set<string>()
  private scratchBoundaryOverlayIds = new Set<string>()
  private scratchMovingIndices: number[] = []
  private scratchOccluderIndices: number[] = []
  private scratchDrawnOccluders = new Set<number>()

  private telemetry: CanvasRenderTelemetry = {
    framesRendered: 0,
    staticFramesRendered: 0,
    interactiveFramesRendered: 0,
    panBlitCount: 0,
    panBlitUsedLastFrame: false,
    objectsDrawnLastFrame: 0,
    arrowsDrawnLastFrame: 0,
    skeletonBlocksDrawnLastFrame: 0,
    lastRenderMs: 0,
    indexRebuilds: 0,
  }

  constructor(
    canvas: HTMLCanvasElement,
    hostEl: HTMLElement | null,
    options: { transparentBackground?: boolean } = {},
  ) {
    this.canvas = canvas
    this.transparentBackground = Boolean(options.transparentBackground)
    let ctx: CanvasRenderingContext2D | null = null
    try {
      ctx = canvas.getContext('2d', { alpha: this.transparentBackground })
    } catch {
      ctx = null
    }
    this.ctx = ctx
    this.hostEl = hostEl
    this.theme = resolveCanvasBlockTheme(hostEl)
  }

  getTheme(): CanvasBlockTheme {
    return this.theme
  }

  getTelemetry(): CanvasRenderTelemetry {
    return { ...this.telemetry }
  }

  getViewport(): Viewport {
    return this.viewport
  }

  refreshTheme(): void {
    this.theme = resolveCanvasBlockTheme(this.hostEl)
    clearCanvasDrawCaches()
    this.staticBufferValid = false
    this.backingSynced = false
    this.panAnchorViewport = null
    this.staticDirty = true
    this.interactiveDirty = true
    this.scheduleRender()
  }

  setPaused(paused: boolean): void {
    if (this.paused === paused) return
    this.paused = paused
    if (paused) {
      if (this.rafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(this.rafId)
        this.rafId = null
      }
    } else if (this.staticDirty || this.interactiveDirty) {
      this.scheduleRender()
    }
  }

  setOverlayCanvas(canvas: HTMLCanvasElement | null): void {
    if (this.overlayCanvas === canvas) return
    if (this.overlayCtx && this.overlayCanvas && this.overlayHasContent) {
      this.overlayCtx.setTransform(1, 0, 0, 1, 0, 0)
      this.overlayCtx.clearRect(
        0,
        0,
        this.overlayCanvas.width,
        this.overlayCanvas.height,
      )
    }
    this.overlayCanvas = canvas
    let octx: CanvasRenderingContext2D | null = null
    if (canvas) {
      try {
        octx = canvas.getContext('2d')
      } catch {
        octx = null
      }
    }
    this.overlayCtx = octx
    this.overlayHasContent = false
    this.prevOverlayBox = null
    if (canvas) {
      const pixelW = Math.round(this.width * this.dpr)
      const pixelH = Math.round(this.height * this.dpr)
      if (canvas.width !== pixelW || canvas.height !== pixelH) {
        canvas.width = pixelW
        canvas.height = pixelH
      } else if (octx) {
        octx.setTransform(1, 0, 0, 1, 0, 0)
        octx.clearRect(0, 0, canvas.width, canvas.height)
      }
      canvas.style.width = `${this.width}px`
      canvas.style.height = `${this.height}px`
    }
    this.staticBufferValid = false
    this.backingSynced = false
    this.prevInteractiveBox = null
    this.staticDirty = true
    this.interactiveDirty = true
    this.scheduleRender()
  }

  setSize(width: number, height: number, dpr: number): void {
    const safeW = Math.max(1, Math.round(width))
    const safeH = Math.max(1, Math.round(height))
    const safeDpr = Math.max(1, Math.min(2.5, dpr || 1))
    const pixelW = Math.round(safeW * safeDpr)
    const pixelH = Math.round(safeH * safeDpr)
    const changed =
      safeW !== this.width ||
      safeH !== this.height ||
      safeDpr !== this.dpr ||
      this.canvas.width !== pixelW ||
      this.canvas.height !== pixelH
    this.width = safeW
    this.height = safeH
    this.dpr = safeDpr
    const backingResized =
      this.canvas.width !== pixelW || this.canvas.height !== pixelH
    if (backingResized) {
      this.canvas.width = pixelW
      this.canvas.height = pixelH
      this.staticBacking = null
      this.panScratch = null
      this.backingSynced = false
      this.panAnchorViewport = null
      this.prevInteractiveBox = null
    }
    this.canvas.style.width = `${safeW}px`
    this.canvas.style.height = `${safeH}px`
    if (this.overlayCanvas) {
      if (
        this.overlayCanvas.width !== pixelW ||
        this.overlayCanvas.height !== pixelH
      ) {
        this.overlayCanvas.width = pixelW
        this.overlayCanvas.height = pixelH
        this.prevOverlayBox = null
        this.overlayHasContent = false
      }
      this.overlayCanvas.style.width = `${safeW}px`
      this.overlayCanvas.style.height = `${safeH}px`
    }
    if (changed) {
      this.staticBufferValid = false
      this.staticDirty = true
      this.interactiveDirty = true
      if (backingResized && !this.paused && this.ctx) {
        if (this.scene) {
          this.flushSync()
        } else {
          this.ctx.setTransform(1, 0, 0, 1, 0, 0)
          if (this.transparentBackground) {
            this.ctx.clearRect(0, 0, pixelW, pixelH)
          } else {
            this.ctx.fillStyle = this.theme.paper
            this.ctx.fillRect(0, 0, pixelW, pixelH)
          }
        }
      } else {
        this.scheduleRender()
      }
    }
  }

  setViewport(next: Viewport): void {
    if (
      this.viewport.x === next.x &&
      this.viewport.y === next.y &&
      this.viewport.zoom === next.zoom
    ) {
      return
    }
    this.viewport = next
    this.staticDirty = true
    if (
      this.interactiveHasContent ||
      this.overlayHasContent ||
      this.hasActiveInteractiveScene(this.scene)
    ) {
      this.interactiveDirty = true
    }
    this.scheduleRender()
  }

  private sameSetRefOrEqual(
    a: ReadonlySet<string> | undefined | null,
    b: ReadonlySet<string> | undefined | null,
  ): boolean {
    if (a === b) return true
    if (!a || !b) return (a?.size ?? 0) === (b?.size ?? 0)
    if (a.size !== b.size) return false
    for (const v of a) {
      if (!b.has(v)) return false
    }
    return true
  }

  private sameRect(a: Rect | null, b: Rect | null): boolean {
    if (a === b) return true
    if (!a || !b) return false
    return (
      a.x === b.x &&
      a.y === b.y &&
      a.width === b.width &&
      a.height === b.height
    )
  }

  private sameMoveOffset(
    a: { dx: number; dy: number } | null,
    b: { dx: number; dy: number } | null,
  ): boolean {
    if (a === b) return true
    if (!a || !b) return false
    return a.dx === b.dx && a.dy === b.dy
  }

  private sameHoveredControl(
    a: CanvasHoveredControl | null,
    b: CanvasHoveredControl | null,
  ): boolean {
    if (a === b) return true
    if (!a || !b) return false
    return (
      a.kind === b.kind &&
      a.handle === b.handle &&
      a.end === b.end &&
      a.index === b.index &&
      a.leg === b.leg
    )
  }

  updateScene(next: CanvasBlockSceneInput): void {
    const prev = this.scene
    const shownChanged = next.shown !== this.lastShownRef
    const routesChanged = next.routes !== this.lastRoutesRef
    const editingChanged = next.editingId !== this.lastEditingId
    const liveBlocksChanged = !this.sameSetRefOrEqual(
      next.liveBlockIds,
      this.lastLiveBlockIds,
    )
    const hiddenArrowChanged = next.hiddenArrowId !== this.lastHiddenArrowId
    const movingChanged = !this.sameSetRefOrEqual(
      next.movingShapeIds,
      this.lastMovingShapeIds,
    )
    const rigidChanged = !this.sameSetRefOrEqual(
      next.rigidArrowIds,
      this.lastRigidArrowIds,
    )
    const boundaryChanged = !this.sameSetRefOrEqual(
      next.boundaryArrowIds,
      this.lastBoundaryArrowIds,
    )
    const remoteDragChanged = !this.sameSetRefOrEqual(
      next.draggingRemoteIds,
      this.lastDraggingRemoteIds,
    )
    const detailZoomActive = this.viewport.zoom < 0.45
    const detailChanged =
      (detailZoomActive || this.lastDetailZoomActive) &&
      !this.sameSetRefOrEqual(next.detailObjectIds, this.lastDetailIds)

    const interactiveChanged =
      !prev ||
      !this.sameSetRefOrEqual(next.selectionSet, prev.selectionSet) ||
      !this.sameRect(next.selectionBounds, prev.selectionBounds) ||
      next.selectedGroup !== prev.selectedGroup ||
      next.editedArrow !== prev.editedArrow ||
      next.editingId !== prev.editingId ||
      next.gesture !== prev.gesture ||
      next.tool !== prev.tool ||
      next.hover !== prev.hover ||
      !this.sameHoveredControl(next.hoveredControl, prev.hoveredControl) ||
      next.style !== prev.style ||
      next.canWrite !== prev.canWrite ||
      next.coarse !== prev.coarse ||
      next.barHeight !== prev.barHeight ||
      next.ghosts !== prev.ghosts ||
      next.drawPreview !== prev.drawPreview ||
      next.snapGuides !== prev.snapGuides ||
      !this.sameRect(next.marqueeRect, prev.marqueeRect) ||
      next.remoteFrames !== prev.remoteFrames ||
      next.remotePointers !== prev.remotePointers ||
      !this.sameMoveOffset(next.moveOffset, prev.moveOffset) ||
      next.translateSelectionBox !== prev.translateSelectionBox ||
      next.boundaryRoutes !== prev.boundaryRoutes ||
      next.draggingMany !== prev.draggingMany

    this.scene = next

    if (shownChanged || routesChanged) {
      this.rebuildSpatialIndices(next.shown, next.routes)
      this.lastShownRef = next.shown
      this.lastRoutesRef = next.routes
    }

    const staticChanged =
      shownChanged ||
      routesChanged ||
      editingChanged ||
      liveBlocksChanged ||
      hiddenArrowChanged ||
      movingChanged ||
      rigidChanged ||
      boundaryChanged ||
      remoteDragChanged ||
      detailChanged

    this.lastEditingId = next.editingId
    this.lastLiveBlockIds = next.liveBlockIds
    this.lastHiddenArrowId = next.hiddenArrowId
    this.lastMovingShapeIds = next.movingShapeIds
    this.lastRigidArrowIds = next.rigidArrowIds
    this.lastBoundaryArrowIds = next.boundaryArrowIds
    this.lastDraggingRemoteIds = next.draggingRemoteIds
    this.lastDetailIds = next.detailObjectIds
    this.lastDetailZoomActive = detailZoomActive

    if (staticChanged) {
      this.staticBufferValid = false
      this.panAnchorViewport = null
      this.staticDirty = true
      this.interactiveDirty = true
      this.scheduleRender()
      return
    }

    if (interactiveChanged) {
      this.interactiveDirty = true
      this.scheduleRender()
    }
  }

  setSelectionFast(
    selectionSet: ReadonlySet<string>,
    selectedShapes: readonly CanvasObject[],
    selectionBounds: Rect | null,
    selectedGroup: boolean,
    editedArrow: CanvasObject | null,
    detailObjectIds: ReadonlySet<string>,
  ): void {
    const scene = this.scene
    if (!scene) return
    const detailZoomActive = this.viewport.zoom < 0.45
    const detailChanged =
      (detailZoomActive || this.lastDetailZoomActive) &&
      !this.sameSetRefOrEqual(detailObjectIds, this.lastDetailIds)
    scene.selectionSet = selectionSet
    scene.selectedShapes = selectedShapes
    scene.selectionBounds = selectionBounds
    scene.selectedGroup = selectedGroup
    scene.editedArrow = editedArrow
    scene.detailObjectIds = detailObjectIds
    this.lastDetailIds = detailObjectIds
    this.lastDetailZoomActive = detailZoomActive
    if (detailChanged) {
      this.staticBufferValid = false
      this.panAnchorViewport = null
      this.staticDirty = true
    }
    this.interactiveDirty = true
    this.scheduleRender()
  }

  setMoveOffsetFast(
    moveOffset: { dx: number; dy: number } | null,
    snapGuides: readonly CanvasSnapGuide[],
    boundaryRoutes: ReadonlyMap<string, ArrowRoute> | null,
    selectionBounds: Rect | null,
    translateSelectionBox: boolean,
  ): void {
    const scene = this.scene
    if (!scene) return
    scene.moveOffset = moveOffset
    scene.snapGuides = snapGuides
    scene.boundaryRoutes = boundaryRoutes
    scene.selectionBounds = selectionBounds
    scene.translateSelectionBox = translateSelectionBox
    this.interactiveDirty = true
    this.scheduleRender()
  }

  setMarqueeFast(
    marqueeRect: Rect | null,
    selectionSet?: ReadonlySet<string>,
    selectedShapes?: readonly CanvasObject[],
    selectionBounds?: Rect | null,
  ): void {
    const scene = this.scene
    if (!scene) return
    scene.marqueeRect = marqueeRect
    if (selectionSet !== undefined) scene.selectionSet = selectionSet
    if (selectedShapes !== undefined) scene.selectedShapes = selectedShapes
    if (selectionBounds !== undefined) scene.selectionBounds = selectionBounds
    this.interactiveDirty = true
    this.scheduleRender()
  }

  setDrawPreviewFast(drawPreview: DrawingPreview | null): void {
    const scene = this.scene
    if (!scene) return
    scene.drawPreview = drawPreview
    this.interactiveDirty = true
    this.scheduleRender()
  }

  setHoverFast(
    hover: { at: Point; target: Attachment | null } | null,
    hoveredControl: CanvasHoveredControl | null,
  ): void {
    const scene = this.scene
    if (!scene) return
    scene.hover = hover
    scene.hoveredControl = hoveredControl
    this.interactiveDirty = true
    this.scheduleRender()
  }

  setHoveredControlFast(hoveredControl: CanvasHoveredControl | null): void {
    const scene = this.scene
    if (!scene) return
    const prev = scene.hoveredControl
    if (
      prev === hoveredControl ||
      (prev &&
        hoveredControl &&
        prev.kind === hoveredControl.kind &&
        prev.handle === hoveredControl.handle &&
        prev.end === hoveredControl.end &&
        prev.index === hoveredControl.index &&
        prev.leg === hoveredControl.leg)
    ) {
      return
    }
    scene.hoveredControl = hoveredControl
    this.interactiveDirty = true
    this.scheduleRender()
  }

  setArrowGestureFast(gesture: Gesture | null): void {
    const scene = this.scene
    if (!scene) return
    scene.gesture = gesture
    const nextHidden =
      gesture?.kind === 'end' && gesture.moved ? gesture.id : null
    if (nextHidden !== this.lastHiddenArrowId) {
      scene.hiddenArrowId = nextHidden
      this.lastHiddenArrowId = nextHidden
      this.staticBufferValid = false
      this.panAnchorViewport = null
      this.staticDirty = true
    }
    this.interactiveDirty = true
    this.scheduleRender()
  }

  forceFullRedraw(): void {
    this.staticBufferValid = false
    this.backingSynced = false
    this.panAnchorViewport = null
    this.prevInteractiveBox = null
    this.staticDirty = true
    this.interactiveDirty = true
    this.renderNow()
  }

  flushSync(): void {
    if (this.rafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this.rafId)
      this.rafId = null
    }
    this.renderNow()
  }

  private scheduleRender(): void {
    if (this.paused || this.rafId !== null || !this.ctx) return
    if (typeof requestAnimationFrame !== 'function') {
      this.renderNow()
      return
    }
    this.rafId = requestAnimationFrame(() => {
      this.rafId = null
      this.renderNow()
    })
  }

  private rebuildSpatialIndices(
    shown: readonly CanvasObject[],
    routes: ReadonlyMap<string, ArrowRoute>,
  ): void {
    const count = shown.length
    this.shapeIdxByShownIdx.clear()
    for (let i = 0; i < count; i += 1) {
      const obj = shown[i]
      if (obj) this.shapeIdxByShownIdx.set(obj.id, i)
    }

    this.objectGrid.rebuild(count, (idx, out, off) => {
      const obj = shown[idx]
      if (!obj) {
        out[off] = 1
        out[off + 1] = 1
        out[off + 2] = 0
        out[off + 3] = 0
        return
      }
      if (obj.shape === 'arrow') {
        const bounds = routes.get(obj.id)?.bounds
        if (!bounds) {
          out[off] = 1
          out[off + 1] = 1
          out[off + 2] = 0
          out[off + 3] = 0
          return
        }
        const pad = 16 + obj.stroke_width * 2
        out[off] = bounds.x - pad
        out[off + 1] = bounds.y - pad
        out[off + 2] = bounds.x + bounds.width + pad
        out[off + 3] = bounds.y + bounds.height + pad
        return
      }
      if (obj.shape === 'text') {
        const textPadX = Math.max(48, Math.ceil(obj.text.length * 14))
        const textPadY = Math.max(24, obj.height)
        out[off] = obj.x - textPadX
        out[off + 1] = obj.y - textPadY
        out[off + 2] = obj.x + obj.width + textPadX
        out[off + 3] = obj.y + obj.height + textPadY
        return
      }
      const pad = Math.max(4, obj.stroke_width)
      out[off] = obj.x - pad
      out[off + 1] = obj.y - pad
      out[off + 2] = obj.x + obj.width + pad
      out[off + 3] = obj.y + obj.height + pad
    })

    this.shapeGrid.rebuild(count, (idx, out, off) => {
      const obj = shown[idx]
      if (!obj || obj.shape === 'arrow') {
        out[off] = 1
        out[off + 1] = 1
        out[off + 2] = 0
        out[off + 3] = 0
        return
      }
      out[off] = obj.x
      out[off + 1] = obj.y
      out[off + 2] = obj.x + obj.width
      out[off + 3] = obj.y + obj.height
    })

    this.telemetry.indexRebuilds += 1
  }

  private isPointOccludedAboveFast(
    shown: readonly CanvasObject[],
    objectIndex: number,
    point: Point,
    ignore?: string | ReadonlySet<string> | null,
  ): boolean {
    const out = this.scratchOccludeIndices
    const n = this.shapeGrid.queryPoint(point.x, point.y, 1, out, false)
    for (let i = 0; i < n; i += 1) {
      const idx = out[i] as number
      if (idx <= objectIndex) continue
      const candidate = shown[idx]
      if (!candidate || candidate.shape === 'arrow') continue
      if (ignore) {
        if (typeof ignore === 'string') {
          if (candidate.id === ignore) continue
        } else if (ignore.has(candidate.id)) {
          continue
        }
      }
      if (shapeContainsPoint(candidate, point)) return true
    }
    return false
  }

  objectAt(point: Point, reach: number): CanvasObject | null {
    const scene = this.scene
    if (!scene) return null
    const shown = scene.shown
    const routes = scene.routes
    const out = this.scratchHitIndices
    const pad = Math.max(reach, 8)
    const n = this.objectGrid.queryPoint(point.x, point.y, pad, out, true)
    for (let i = n - 1; i >= 0; i -= 1) {
      const obj = shown[out[i] as number]
      if (!obj) continue
      if (obj.shape === 'arrow') {
        const route = routes.get(obj.id)
        if (!route) continue
        const b = route.bounds
        if (
          b &&
          (point.x < b.x - reach ||
            point.x > b.x + b.width + reach ||
            point.y < b.y - reach ||
            point.y > b.y + b.height + reach)
        ) {
          continue
        }
        if (distanceToPath(route.path, point) <= reach) return obj
        continue
      }
      if (shapeContainsPoint(obj, point)) return obj
    }
    return null
  }

  shapeAt(point: Point): CanvasObject | null {
    const scene = this.scene
    if (!scene) return null
    const shown = scene.shown
    const out = this.scratchHitIndices
    const n = this.shapeGrid.queryPoint(point.x, point.y, 1, out, true)
    for (let i = n - 1; i >= 0; i -= 1) {
      const obj = shown[out[i] as number]
      if (obj && shapeContainsPoint(obj, point)) return obj
    }
    return null
  }

  nearestAnchor(
    point: Point,
    reach: number,
    exclude?: string | ReadonlySet<string> | null,
  ): { object: CanvasObject; anchor: CanvasAnchor } | null {
    const scene = this.scene
    if (!scene) return null
    const shown = scene.shown
    const out = this.scratchHitIndices
    const n = this.shapeGrid.queryPoint(point.x, point.y, reach + 2, out, true)
    let found: { object: CanvasObject; anchor: CanvasAnchor } | null = null
    let nearest = reach

    for (let i = n - 1; i >= 0; i -= 1) {
      const idx = out[i] as number
      const object = shown[idx]
      if (!object || object.shape === 'arrow') continue
      if (exclude) {
        if (typeof exclude === 'string') {
          if (object.id === exclude) continue
        } else if (exclude.has(object.id)) {
          continue
        }
      }
      if (
        point.x < object.x - nearest ||
        point.x > object.x + object.width + nearest ||
        point.y < object.y - nearest ||
        point.y > object.y + object.height + nearest
      ) {
        continue
      }
      if (this.isPointOccludedAboveFast(shown, idx, point, exclude)) continue
      for (let a = 0; a < CANVAS_ANCHORS.length; a += 1) {
        const anchor = CANVAS_ANCHORS[a] as CanvasAnchor
        const at = anchorPoint(object, anchor)
        const dist = Math.hypot(at.x - point.x, at.y - point.y)
        if (!(dist < nearest || (found === null && dist <= reach))) continue
        if (this.isPointOccludedAboveFast(shown, idx, at)) continue
        found = { object, anchor }
        nearest = dist
      }
    }
    return found
  }

  nearestBorderHover(
    point: Point,
    reach: number,
    exclude?: ReadonlySet<string>,
  ): { object: CanvasObject; anchor: CanvasAnchor } | null {
    const scene = this.scene
    if (!scene) return null
    const shown = scene.shown
    const out = this.scratchHitIndices
    const n = this.shapeGrid.queryPoint(point.x, point.y, reach + 2, out, true)
    let winner: {
      object: CanvasObject
      anchor: CanvasAnchor
      dist: number
    } | null = null

    for (let i = n - 1; i >= 0; i -= 1) {
      const idx = out[i] as number
      const object = shown[idx]
      if (!object || object.shape === 'arrow') continue
      if (exclude?.has(object.id)) continue
      if (
        point.x < object.x - reach ||
        point.x > object.x + object.width + reach ||
        point.y < object.y - reach ||
        point.y > object.y + object.height + reach
      ) {
        continue
      }
      if (this.isPointOccludedAboveFast(shown, idx, point)) continue
      const inside = shapeContainsPoint(object, point)
      const innerReach = inside
        ? Math.min(
            reach,
            Math.max(8, Math.min(object.width, object.height) * 0.28),
          )
        : reach
      let bestAnchor: CanvasAnchor | null = null
      let bestDist = Number.POSITIVE_INFINITY
      for (let a = 0; a < CANVAS_ANCHORS.length; a += 1) {
        const anchor = CANVAS_ANCHORS[a] as CanvasAnchor
        const at = anchorPoint(object, anchor)
        const dist = Math.hypot(at.x - point.x, at.y - point.y)
        if (dist >= bestDist) continue
        if (this.isPointOccludedAboveFast(shown, idx, at)) continue
        bestDist = dist
        bestAnchor = anchor
      }
      if (!bestAnchor) continue
      let candidateDist: number | null = null
      if (bestDist <= innerReach) {
        candidateDist = bestDist
      } else if (!inside) {
        const clampedX = Math.max(
          object.x,
          Math.min(point.x, object.x + object.width),
        )
        const clampedY = Math.max(
          object.y,
          Math.min(point.y, object.y + object.height),
        )
        if (
          !this.isPointOccludedAboveFast(shown, idx, {
            x: clampedX,
            y: clampedY,
          })
        ) {
          const edgeDist = Math.hypot(point.x - clampedX, point.y - clampedY)
          if (edgeDist <= reach) candidateDist = edgeDist
        }
      }
      if (candidateDist !== null && (!winner || candidateDist < winner.dist)) {
        winner = { object, anchor: bestAnchor, dist: candidateDist }
      }
    }

    return winner ? { object: winner.object, anchor: winner.anchor } : null
  }

  marqueePick(
    box: Rect,
    add: readonly CanvasObjectId[],
  ): CanvasObjectId[] {
    const scene = this.scene
    if (!scene) return [...add]
    const shown = scene.shown
    const routes = scene.routes
    const existing = add.length > 0 ? new Set<string>(add) : null
    const picked: CanvasObjectId[] = add.length > 0 ? [...add] : []
    const out = this.scratchHitIndices
    const n = this.objectGrid.queryRect(
      box.x,
      box.y,
      box.x + box.width,
      box.y + box.height,
      out,
      true,
    )
    for (let i = 0; i < n; i += 1) {
      const object = shown[out[i] as number]
      if (!object || existing?.has(object.id)) continue
      if (object.shape !== 'arrow') {
        if (rectContains(box, object)) picked.push(object.id)
        continue
      }
      const bounds = routes.get(object.id)?.bounds ?? null
      if (bounds !== null && rectContains(box, bounds)) {
        picked.push(object.id)
      }
    }
    return picked
  }

  querySnapTargets(
    worldRect: Rect,
    movingIds: ReadonlySet<string>,
  ): CanvasObject[] {
    const scene = this.scene
    const targets = this.scratchSnapTargets
    targets.length = 0
    if (!scene) return targets
    const out = this.scratchHitIndices
    const n = this.shapeGrid.queryRect(
      worldRect.x,
      worldRect.y,
      worldRect.x + worldRect.width,
      worldRect.y + worldRect.height,
      out,
      false,
    )
    for (let i = 0; i < n; i += 1) {
      const obj = scene.shown[out[i] as number]
      if (!obj || obj.shape === 'arrow' || movingIds.has(obj.id)) continue
      targets.push(obj)
    }
    return targets
  }

  hitTestControl(screen: Point): CanvasHoveredControl | null {
    const scene = this.scene
    if (!scene?.canWrite) return null
    const vp = this.viewport
    const toScreen = (pt: Point): Point => ({
      x: pt.x * vp.zoom + vp.x,
      y: pt.y * vp.zoom + vp.y,
    })

    if (
      scene.editedArrow &&
      !(scene.gesture?.kind === 'end' && scene.gesture.moved)
    ) {
      const route = scene.routes.get(scene.editedArrow.id)
      const dotReach = scene.coarse ? 17.5 : 11.5
      for (let i = 0; i < scene.editedArrow.points.length; i += 1) {
        const pt = scene.editedArrow.points[i]
        if (!pt) continue
        const sp = toScreen(pt)
        if (
          Math.abs(sp.x - screen.x) <= dotReach &&
          Math.abs(sp.y - screen.y) <= dotReach
        ) {
          return { kind: 'point', index: i }
        }
      }
      if (route && route.path.length >= 2) {
        const firstPt = route.path[0]
        const lastPt = route.path[route.path.length - 1]
        if (firstPt) {
          const sp = toScreen(firstPt)
          if (
            Math.abs(sp.x - screen.x) <= dotReach &&
            Math.abs(sp.y - screen.y) <= dotReach
          ) {
            return { kind: 'end', end: 'start' }
          }
        }
        if (lastPt) {
          const sp = toScreen(lastPt)
          if (
            Math.abs(sp.x - screen.x) <= dotReach &&
            Math.abs(sp.y - screen.y) <= dotReach
          ) {
            return { kind: 'end', end: 'end' }
          }
        }
        const ghostReach = scene.coarse ? 16 : 10.5
        for (let i = 0; i < route.midpoints.length; i += 1) {
          const mp = route.midpoints[i]
          if (!mp || mp.span * vp.zoom < 36) continue
          const sp = toScreen(mp.point)
          if (
            Math.abs(sp.x - screen.x) <= ghostReach &&
            Math.abs(sp.y - screen.y) <= ghostReach
          ) {
            return { kind: 'midpoint', leg: mp.leg }
          }
        }
      }
    }

    const connector = this.computeHoverConnector(scene)
    if (connector) {
      const sp = toScreen(connector.at)
      if (
        Math.abs(sp.x - screen.x) <= 12 &&
        Math.abs(sp.y - screen.y) <= 12
      ) {
        return { kind: 'connector' }
      }
    }

    const hasResizableSelection = scene.selectedShapes.some(
      (shape) => shape.shape !== 'pin',
    )
    if (
      scene.selectionBounds &&
      scene.editingId === null &&
      hasResizableSelection
    ) {
      const effBounds =
        scene.translateSelectionBox && scene.moveOffset
          ? {
              x: scene.selectionBounds.x + scene.moveOffset.dx,
              y: scene.selectionBounds.y + scene.moveOffset.dy,
              width: scene.selectionBounds.width,
              height: scene.selectionBounds.height,
            }
          : scene.selectionBounds
      const handleReach = scene.coarse ? 14 : 10
      for (let i = 0; i < CANVAS_HANDLES.length; i += 1) {
        const handle = CANVAS_HANDLES[i] as CanvasHandle
        const wp = selectionHandleWorldPosition(effBounds, handle, vp.zoom)
        const sp = toScreen(wp)
        if (
          Math.abs(sp.x - screen.x) <= handleReach &&
          Math.abs(sp.y - screen.y) <= handleReach
        ) {
          return { kind: 'handle', handle }
        }
      }
    }

    return null
  }

  private computeArrowPreview(
    scene: CanvasBlockSceneInput,
  ): CanvasArrowPreviewVisual | null {
    const active = scene.gesture
    if (active?.kind !== 'arrow' && active?.kind !== 'end') return null
    if (!active.moved) return null
    const target = active.target
      ? scene.outlines.get(active.target.id)
      : undefined
    const moving: ArrowEnd = target
      ? { object: target, anchor: active.target?.anchor ?? null }
      : active.current
    if (active.kind === 'arrow') {
      const from = scene.outlines.get(active.from)
      if (!from || (!target && canvasObjectAt([from], active.current))) {
        return null
      }
      const route = routeArrow(
        { object: from, anchor: active.anchor },
        [],
        moving,
        scene.style.arrow_style,
      )
      return {
        path: route.path,
        bounds: route.bounds,
        svgPath: route.svgPath,
        stroke: scene.style.stroke,
        stroke_width: scene.style.stroke_width,
        stroke_style: arrowLineStyle(scene.style.stroke_style),
        detached: !target,
      }
    }
    const idx = this.shapeIdxByShownIdx.get(active.id)
    const arrow = idx !== undefined ? scene.shown[idx] : undefined
    const fixed = scene.outlines.get(active.fixed)
    if (!arrow || !fixed) return null
    if (!target && canvasObjectAt([fixed], active.current)) {
      const existing = scene.routes.get(arrow.id)
      return {
        path: existing?.path ?? [],
        bounds: existing?.bounds ?? null,
        svgPath: existing?.svgPath,
        stroke: arrow.stroke,
        stroke_width: arrow.stroke_width,
        stroke_style: arrow.stroke_style,
        detached: false,
      }
    }
    const other: ArrowEnd = {
      object: fixed,
      anchor: active.end === 'start' ? arrow.end_anchor : arrow.start_anchor,
    }
    const previousEnd = active.end === 'start' ? arrow.start : arrow.end
    const previewPoints =
      target && target.id !== previousEnd ? [] : arrow.points
    const route =
      active.end === 'start'
        ? routeArrow(moving, previewPoints, other, arrow.arrow_style)
        : routeArrow(other, previewPoints, moving, arrow.arrow_style)
    return {
      path: route.path,
      bounds: route.bounds,
      svgPath: route.svgPath,
      stroke: arrow.stroke,
      stroke_width: arrow.stroke_width,
      stroke_style: arrow.stroke_style,
      detached: !target,
    }
  }

  private computeAnchorView(
    scene: CanvasBlockSceneInput,
  ): CanvasAnchorViewVisual | null {
    const active = scene.gesture
    const look =
      active?.kind === 'arrow' || active?.kind === 'end'
        ? { at: active.current, target: active.target }
        : scene.tool === 'arrow'
          ? scene.hover
          : null
    if (!look) return null
    const exclude =
      active?.kind === 'arrow'
        ? active.from
        : active?.kind === 'end'
          ? active.fixed
          : null
    const object = look.target ? scene.outlines.get(look.target.id) : undefined
    if (object) {
      const idx = this.shapeIdxByShownIdx.get(object.id) ?? -1
      const anchors = CANVAS_ANCHORS.filter(
        (anchor) =>
          idx < 0 ||
          !this.isPointOccludedAboveFast(
            scene.shown,
            idx,
            anchorPoint(object, anchor),
          ),
      )
      if (anchors.length === 0) return null
      const activeAnchor =
        look.target?.anchor && anchors.includes(look.target.anchor)
          ? look.target.anchor
          : null
      return { object, anchors, active: activeAnchor }
    }
    const near = this.nearestAnchor(
      look.at,
      (CANVAS_ANCHOR_REACH * 3) / Math.max(0.05, this.viewport.zoom),
      exclude,
    )
    if (!near) return null
    const idx = this.shapeIdxByShownIdx.get(near.object.id) ?? -1
    const anchors = CANVAS_ANCHORS.filter(
      (anchor) =>
        idx < 0 ||
        !this.isPointOccludedAboveFast(
          scene.shown,
          idx,
          anchorPoint(near.object, anchor),
        ),
    )
    return anchors.length > 0
      ? { object: near.object, anchors, active: null }
      : null
  }

  private computeHoverConnector(
    scene: CanvasBlockSceneInput,
  ): CanvasHoverConnectorVisual | null {
    if (
      !scene.canWrite ||
      scene.tool !== 'select' ||
      scene.gesture ||
      !scene.hover?.target?.anchor
    ) {
      return null
    }
    const object = scene.outlines.get(scene.hover.target.id)
    if (!object || scene.selectionSet.has(object.id)) return null
    const at = anchorPoint(object, scene.hover.target.anchor)
    const idx = this.shapeIdxByShownIdx.get(object.id) ?? -1
    if (idx >= 0 && this.isPointOccludedAboveFast(scene.shown, idx, at)) {
      return null
    }
    return {
      object,
      anchor: scene.hover.target.anchor,
      at,
    }
  }

  private isExcludedFromStatic(
    scene: CanvasBlockSceneInput,
    object: CanvasObject,
  ): boolean {
    if (scene.hiddenArrowId === object.id) return true
    if (object.shape === 'block' && object.block && scene.liveBlockIds.has(object.id)) {
      return true
    }
    if (scene.movingShapeIds?.has(object.id)) return true
    if (scene.rigidArrowIds?.has(object.id)) return true
    if (scene.boundaryArrowIds?.has(object.id)) return true
    return false
  }

  private hasActiveInteractiveScene(
    scene: CanvasBlockSceneInput | null,
  ): boolean {
    if (!scene) return false
    return (
      scene.selectionSet.size > 0 ||
      scene.selectionBounds !== null ||
      (scene.movingShapeIds?.size ?? 0) > 0 ||
      (scene.rigidArrowIds?.size ?? 0) > 0 ||
      (scene.boundaryArrowIds?.size ?? 0) > 0 ||
      scene.ghosts.length > 0 ||
      scene.drawPreview !== null ||
      scene.snapGuides.length > 0 ||
      scene.marqueeRect !== null ||
      scene.remoteFrames.length > 0 ||
      scene.remotePointers.length > 0 ||
      scene.hover !== null ||
      scene.editedArrow !== null ||
      scene.gesture?.kind === 'arrow' ||
      scene.gesture?.kind === 'end'
    )
  }

  private ensureStaticBacking(): OffscreenSurface | null {
    const pixelW = this.canvas.width
    const pixelH = this.canvas.height
    if (
      !this.staticBacking ||
      this.staticBacking.canvas.width !== pixelW ||
      this.staticBacking.canvas.height !== pixelH
    ) {
      this.staticBacking = createOffscreenSurface(
        pixelW,
        pixelH,
        this.transparentBackground,
      )
      this.backingSynced = false
    }
    return this.staticBacking
  }

  private drawObjectOnCtx(
    ctx: CanvasRenderingContext2D,
    scene: CanvasBlockSceneInput,
    object: CanvasObject,
    x: number,
    y: number,
    isMoving: boolean,
    isRemoteDrag: boolean,
    allowArrowSelectionGlow: boolean,
    arrowRouteOverride?: ArrowRoute,
    arrowDx = 0,
    arrowDy = 0,
    styleState?: ReturnType<typeof createDrawStyleState>,
  ): void {
    const { viewport, theme } = this
    const preserveDetail = scene.detailObjectIds.has(object.id)

    if (object.shape === 'arrow') {
      const route = arrowRouteOverride ?? scene.routes.get(object.id)
      if (!route) return
      const isSelected =
        allowArrowSelectionGlow && scene.selectionSet.has(object.id)
      if (isRemoteDrag) {
        ctx.save()
        ctx.globalAlpha = 0.72
      }
      drawCanvasArrow(
        ctx,
        object,
        route,
        viewport.zoom,
        theme,
        isSelected,
        preserveDetail,
        scene.draggingMany,
        arrowDx,
        arrowDy,
        isRemoteDrag ? undefined : styleState,
      )
      if (isRemoteDrag) {
        ctx.restore()
        if (styleState) resetDrawStyleState(styleState)
      }
      return
    }

    if (object.shape === 'pin') return

    const needAlpha = isRemoteDrag
    const needShadow = (isMoving || isRemoteDrag) && !scene.draggingMany

    if (needAlpha) {
      ctx.save()
      ctx.globalAlpha = 0.72
    }

    if (needShadow) {
      drawShapeDragShadow(ctx, object, x, y, theme)
      if (styleState) resetDrawStyleState(styleState)
    }

    const activeState = needAlpha ? undefined : styleState

    if (object.shape === 'block' && object.block) {
      drawSkeletonBlockObject(
        ctx,
        object,
        object.block as CanvasBlockValue,
        x,
        y,
        scene.barHeight,
        viewport.zoom,
        theme,
        scene.linkLabel,
        !needShadow,
        activeState,
      )
    } else if (object.shape === 'text') {
      drawShapeText(
        ctx,
        object,
        x,
        y,
        viewport.zoom,
        theme,
        preserveDetail,
        scene.editingId === object.id,
        activeState,
      )
    } else {
      drawShapeGeometry(
        ctx,
        object,
        x,
        y,
        theme,
        viewport.zoom,
        activeState,
      )
      drawShapeText(
        ctx,
        object,
        x,
        y,
        viewport.zoom,
        theme,
        preserveDetail,
        scene.editingId === object.id,
        activeState,
      )
    }

    if (needAlpha) {
      ctx.restore()
      if (styleState) resetDrawStyleState(styleState)
    }
  }

  private drawStaticRegion(
    scene: CanvasBlockSceneInput,
    clipMinX: number,
    clipMinY: number,
    clipMaxX: number,
    clipMaxY: number,
  ): { objects: number; arrows: number; skeletons: number } {
    const ctx = this.ctx
    if (!ctx) return { objects: 0, arrows: 0, skeletons: 0 }
    const { dpr, viewport, theme, width, height } = this

    const pad = 28 / Math.max(0.05, viewport.zoom)
    const wMinX = (clipMinX - viewport.x) / viewport.zoom - pad
    const wMinY = (clipMinY - viewport.y) / viewport.zoom - pad
    const wMaxX = (clipMaxX - viewport.x) / viewport.zoom + pad
    const wMaxY = (clipMaxY - viewport.y) / viewport.zoom + pad

    const vis = this.scratchVisibleIndices
    const visCount = this.objectGrid.queryRect(wMinX, wMinY, wMaxX, wMaxY, vis, true)

    ctx.save()
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    const isClipped =
      clipMinX > 0 || clipMinY > 0 || clipMaxX < width || clipMaxY < height
    if (isClipped) {
      ctx.beginPath()
      ctx.rect(clipMinX, clipMinY, clipMaxX - clipMinX, clipMaxY - clipMinY)
      ctx.clip()
    }

    if (this.transparentBackground) {
      ctx.clearRect(clipMinX, clipMinY, clipMaxX - clipMinX, clipMaxY - clipMinY)
    } else {
      ctx.fillStyle = theme.paper
      ctx.fillRect(clipMinX, clipMinY, clipMaxX - clipMinX, clipMaxY - clipMinY)
      drawCanvasGridLines(
        ctx,
        viewport.x,
        viewport.y,
        viewport.zoom,
        theme,
        clipMinX,
        clipMinY,
        clipMaxX,
        clipMaxY,
      )
    }

    ctx.translate(viewport.x, viewport.y)
    ctx.scale(viewport.zoom, viewport.zoom)

    let objectsDrawn = 0
    let arrowsDrawn = 0
    let skeletonsDrawn = 0
    const styleState = this.drawStyleState
    resetDrawStyleState(styleState)

    for (let i = 0; i < visCount; i += 1) {
      const object = scene.shown[vis[i] as number]
      if (!object) continue
      if (this.isExcludedFromStatic(scene, object)) continue
      const isRemoteDrag = scene.draggingRemoteIds.has(object.id)
      this.drawObjectOnCtx(
        ctx,
        scene,
        object,
        object.x,
        object.y,
        false,
        isRemoteDrag,
        false,
        undefined,
        0,
        0,
        styleState,
      )
      objectsDrawn += 1
      if (object.shape === 'arrow') arrowsDrawn += 1
      else if (object.shape === 'block' && object.block) skeletonsDrawn += 1
    }

    ctx.restore()
    return {
      objects: objectsDrawn,
      arrows: arrowsDrawn,
      skeletons: skeletonsDrawn,
    }
  }

  private tryPanBlitStatic(scene: CanvasBlockSceneInput): boolean {
    const ctx = this.ctx
    if (!ctx || !this.staticBufferValid || !this.lastStaticViewport) {
      return false
    }
    const prev = this.lastStaticViewport
    if (prev.zoom !== this.viewport.zoom) {
      this.panAnchorViewport = null
      return false
    }

    let sourceViewport = prev
    let useSlidingBacking = false
    if (
      this.panScratch &&
      this.panAnchorViewport &&
      this.panAnchorViewport.zoom === this.viewport.zoom
    ) {
      const sDx = this.viewport.x - this.panAnchorViewport.x
      const sDy = this.viewport.y - this.panAnchorViewport.y
      const maxSlide = this.viewport.zoom >= 0.5 ? 96 : 160
      if (Math.abs(sDx) <= maxSlide && Math.abs(sDy) <= maxSlide) {
        sourceViewport = this.panAnchorViewport
        useSlidingBacking = true
      }
    }

    const dxCss = this.viewport.x - sourceViewport.x
    const dyCss = this.viewport.y - sourceViewport.y
    const dxPx = Math.round(dxCss * this.dpr)
    const dyPx = Math.round(dyCss * this.dpr)
    if (
      Math.abs(dxPx - dxCss * this.dpr) > 0.01 ||
      Math.abs(dyPx - dyCss * this.dpr) > 0.01
    ) {
      this.panAnchorViewport = null
      return false
    }
    if (dxPx === 0 && dyPx === 0) {
      return true
    }

    const absDx = Math.abs(dxCss)
    const absDy = Math.abs(dyCss)
    if (absDx >= this.width * 0.45 || absDy >= this.height * 0.45) {
      this.panAnchorViewport = null
      return false
    }

    if (useSlidingBacking && this.panScratch) {
      ctx.setTransform(1, 0, 0, 1, 0, 0)
      if (this.transparentBackground) {
        ctx.clearRect(0, 0, this.canvas.width, this.canvas.height)
      }
      ctx.drawImage(this.panScratch.canvas, dxPx, dyPx)
    } else {
      const pixelW = this.canvas.width
      const pixelH = this.canvas.height
      const cleanSource =
        this.backingSynced && this.staticBacking
          ? this.staticBacking.canvas
          : this.canvas
      if (
        !this.panScratch ||
        this.panScratch.canvas.width !== pixelW ||
        this.panScratch.canvas.height !== pixelH
      ) {
        this.panScratch = createOffscreenSurface(
          pixelW,
          pixelH,
          this.transparentBackground,
        )
      }
      if (!this.panScratch) return false

      this.panScratch.ctx.setTransform(1, 0, 0, 1, 0, 0)
      if (this.transparentBackground) {
        this.panScratch.ctx.clearRect(0, 0, pixelW, pixelH)
      }
      this.panScratch.ctx.drawImage(cleanSource, 0, 0)

      ctx.setTransform(1, 0, 0, 1, 0, 0)
      if (this.transparentBackground) {
        ctx.clearRect(0, 0, pixelW, pixelH)
      }
      ctx.drawImage(this.panScratch.canvas, dxPx, dyPx)

      this.panAnchorViewport = { ...prev }
    }

    const seamPad = 2
    let objectsDrawn = 0
    let arrowsDrawn = 0
    let skeletonsDrawn = 0

    if (dxCss !== 0) {
      const stripMinX = dxCss < 0 ? Math.max(0, this.width + dxCss - seamPad) : 0
      const stripMaxX = dxCss < 0 ? this.width : Math.min(this.width, dxCss + seamPad)
      const res = this.drawStaticRegion(scene, stripMinX, 0, stripMaxX, this.height)
      objectsDrawn += res.objects
      arrowsDrawn += res.arrows
      skeletonsDrawn += res.skeletons
    }

    if (dyCss !== 0) {
      const stripMinY =
        dyCss < 0 ? Math.max(0, this.height + dyCss - seamPad) : 0
      const stripMaxY =
        dyCss < 0 ? this.height : Math.min(this.height, dyCss + seamPad)
      const hMinX = dxCss > 0 ? Math.max(0, dxCss - seamPad) : 0
      const hMaxX =
        dxCss < 0 ? Math.min(this.width, this.width + dxCss + seamPad) : this.width
      if (hMaxX > hMinX) {
        const res = this.drawStaticRegion(
          scene,
          hMinX,
          stripMinY,
          hMaxX,
          stripMaxY,
        )
        objectsDrawn += res.objects
        arrowsDrawn += res.arrows
        skeletonsDrawn += res.skeletons
      }
    }

    this.backingSynced = false
    this.prevInteractiveBox = null
    this.interactiveHasContent = false
    this.lastStaticViewport = { ...this.viewport }
    this.telemetry.panBlitCount += 1
    this.telemetry.panBlitUsedLastFrame = true
    this.telemetry.objectsDrawnLastFrame = objectsDrawn
    this.telemetry.arrowsDrawnLastFrame = arrowsDrawn
    this.telemetry.skeletonBlocksDrawnLastFrame = skeletonsDrawn
    this.telemetry.staticFramesRendered += 1
    return true
  }

  private renderStaticLayer(scene: CanvasBlockSceneInput): void {
    if (this.tryPanBlitStatic(scene)) {
      return
    }
    this.backingSynced = false
    this.panAnchorViewport = null
    this.prevInteractiveBox = null
    this.interactiveHasContent = false
    const res = this.drawStaticRegion(scene, 0, 0, this.width, this.height)
    this.lastStaticViewport = { ...this.viewport }
    this.staticBufferValid = true
    this.telemetry.objectsDrawnLastFrame = res.objects
    this.telemetry.arrowsDrawnLastFrame = res.arrows
    this.telemetry.skeletonBlocksDrawnLastFrame = res.skeletons
    this.telemetry.staticFramesRendered += 1
  }

  private renderInteractiveLayer(scene: CanvasBlockSceneInput): void {
    const ctx = this.ctx
    if (!ctx) return
    const { width, height, dpr, viewport, theme } = this

    const arrowPreview = this.computeArrowPreview(scene)
    const anchorView = this.computeAnchorView(scene)
    const hoverConnector = this.computeHoverConnector(scene)
    const hideEditedHandles =
      scene.gesture?.kind === 'end' && scene.gesture.moved
    const editedRoute =
      scene.editedArrow && !hideEditedHandles
        ? scene.routes.get(scene.editedArrow.id)
        : undefined

    const hasMoving =
      (scene.movingShapeIds?.size ?? 0) > 0 ||
      (scene.rigidArrowIds?.size ?? 0) > 0 ||
      (scene.boundaryArrowIds?.size ?? 0) > 0
    const hasSelectedArrows =
      scene.selectionSet.size > 0 &&
      (scene.editedArrow !== null ||
        scene.selectedShapes.length < scene.selectionSet.size)
    const hasBaseContent =
      hasMoving ||
      hasSelectedArrows ||
      scene.ghosts.length > 0 ||
      (scene.drawPreview !== null && scene.drawPreview.shape !== 'text')
    const hasChromeContent =
      (scene.selectionBounds !== null && scene.editingId === null) ||
      arrowPreview !== null ||
      anchorView !== null ||
      hoverConnector !== null ||
      (scene.editedArrow !== null && editedRoute !== undefined) ||
      scene.snapGuides.length > 0 ||
      scene.marqueeRect !== null ||
      scene.remoteFrames.length > 0 ||
      scene.remotePointers.length > 0
    const separateOverlay = this.overlayCtx !== null
    const baseNeedsDraw = separateOverlay
      ? hasBaseContent
      : hasBaseContent || hasChromeContent

    if (
      !baseNeedsDraw &&
      !this.interactiveHasContent &&
      !hasChromeContent &&
      !this.overlayHasContent
    ) {
      return
    }

    const dx = scene.moveOffset?.dx ?? 0
    const dy = scene.moveOffset?.dy ?? 0
    let baseMinX = Number.POSITIVE_INFINITY
    let baseMinY = Number.POSITIVE_INFINITY
    let baseMaxX = Number.NEGATIVE_INFINITY
    let baseMaxY = Number.NEGATIVE_INFINITY
    let chromeMinX = Number.POSITIVE_INFINITY
    let chromeMinY = Number.POSITIVE_INFINITY
    let chromeMaxX = Number.NEGATIVE_INFINITY
    let chromeMaxY = Number.NEGATIVE_INFINITY
    const includeBaseWorldRect = (
      x0: number,
      y0: number,
      x1: number,
      y1: number,
      padPx: number,
    ) => {
      const sx0 = viewport.x + x0 * viewport.zoom - padPx
      const sy0 = viewport.y + y0 * viewport.zoom - padPx
      const sx1 = viewport.x + x1 * viewport.zoom + padPx
      const sy1 = viewport.y + y1 * viewport.zoom + padPx
      if (sx0 < baseMinX) baseMinX = sx0
      if (sy0 < baseMinY) baseMinY = sy0
      if (sx1 > baseMaxX) baseMaxX = sx1
      if (sy1 > baseMaxY) baseMaxY = sy1
    }
    const includeChromeWorldRect = (
      x0: number,
      y0: number,
      x1: number,
      y1: number,
      padPx: number,
    ) => {
      const sx0 = viewport.x + x0 * viewport.zoom - padPx
      const sy0 = viewport.y + y0 * viewport.zoom - padPx
      const sx1 = viewport.x + x1 * viewport.zoom + padPx
      const sy1 = viewport.y + y1 * viewport.zoom + padPx
      if (separateOverlay) {
        if (sx0 < chromeMinX) chromeMinX = sx0
        if (sy0 < chromeMinY) chromeMinY = sy0
        if (sx1 > chromeMaxX) chromeMaxX = sx1
        if (sy1 > chromeMaxY) chromeMaxY = sy1
      } else {
        if (sx0 < baseMinX) baseMinX = sx0
        if (sy0 < baseMinY) baseMinY = sy0
        if (sx1 > baseMaxX) baseMaxX = sx1
        if (sy1 > baseMaxY) baseMaxY = sy1
      }
    }

    if (hasBaseContent) {
      if (scene.movingShapeIds) {
        for (const id of scene.movingShapeIds) {
          const obj = scene.outlines.get(id)
          if (!obj) continue
          includeBaseWorldRect(
            obj.x + dx,
            obj.y + dy,
            obj.x + obj.width + dx,
            obj.y + obj.height + dy,
            32,
          )
        }
      }
      if (scene.rigidArrowIds) {
        for (const id of scene.rigidArrowIds) {
          const b = scene.routes.get(id)?.bounds
          if (!b) continue
          includeBaseWorldRect(
            b.x + dx,
            b.y + dy,
            b.x + b.width + dx,
            b.y + b.height + dy,
            28,
          )
        }
      }
      if (scene.boundaryArrowIds) {
        for (const id of scene.boundaryArrowIds) {
          const b = (scene.boundaryRoutes?.get(id) ?? scene.routes.get(id))
            ?.bounds
          if (!b) continue
          includeBaseWorldRect(b.x, b.y, b.x + b.width, b.y + b.height, 28)
        }
      }
      if (hasSelectedArrows) {
        for (const id of scene.selectionSet) {
          const b = scene.routes.get(id)?.bounds
          if (!b) continue
          includeBaseWorldRect(b.x, b.y, b.x + b.width, b.y + b.height, 28)
        }
      }
      for (let i = 0; i < scene.ghosts.length; i += 1) {
        const g = scene.ghosts[i]
        if (!g) continue
        const gx = g.x ?? CANVAS_DEFAULTS.x
        const gy = g.y ?? CANVAS_DEFAULTS.y
        const gw = g.width ?? CANVAS_DEFAULTS.width
        const gh = g.height ?? CANVAS_DEFAULTS.height
        includeBaseWorldRect(gx, gy, gx + gw, gy + gh, 16)
      }
      if (scene.drawPreview && scene.drawPreview.shape !== 'text') {
        const dp = scene.drawPreview
        includeBaseWorldRect(
          dp.x,
          dp.y,
          dp.x + Math.max(1, dp.width),
          dp.y + Math.max(1, dp.height),
          16,
        )
      }
    }

    if (hasChromeContent) {
      if (scene.selectionBounds && scene.editingId === null) {
        const sdx = scene.translateSelectionBox ? dx : 0
        const sdy = scene.translateSelectionBox ? dy : 0
        includeChromeWorldRect(
          scene.selectionBounds.x + sdx,
          scene.selectionBounds.y + sdy,
          scene.selectionBounds.x + scene.selectionBounds.width + sdx,
          scene.selectionBounds.y + scene.selectionBounds.height + sdy,
          36,
        )
      }
      if (arrowPreview?.bounds) {
        const ab = arrowPreview.bounds
        includeChromeWorldRect(ab.x, ab.y, ab.x + ab.width, ab.y + ab.height, 30)
      }
      if (anchorView) {
        const ao = anchorView.object
        includeChromeWorldRect(ao.x, ao.y, ao.x + ao.width, ao.y + ao.height, 22)
      }
      if (hoverConnector) {
        includeChromeWorldRect(
          hoverConnector.at.x,
          hoverConnector.at.y,
          hoverConnector.at.x,
          hoverConnector.at.y,
          18,
        )
      }
      if (scene.editedArrow && editedRoute) {
        const b = editedRoute.bounds
        if (b) includeChromeWorldRect(b.x, b.y, b.x + b.width, b.y + b.height, 26)
        for (let i = 0; i < scene.editedArrow.points.length; i += 1) {
          const pt = scene.editedArrow.points[i]
          if (pt) includeChromeWorldRect(pt.x, pt.y, pt.x, pt.y, 20)
        }
      }
      for (let i = 0; i < scene.snapGuides.length; i += 1) {
        const g = scene.snapGuides[i]
        if (!g) continue
        if (g.axis === 'x') includeChromeWorldRect(g.at, g.from, g.at, g.to, 6)
        else includeChromeWorldRect(g.from, g.at, g.to, g.at, 6)
      }
      if (scene.marqueeRect) {
        const m = scene.marqueeRect
        includeChromeWorldRect(m.x, m.y, m.x + m.width, m.y + m.height, 6)
      }
      for (let i = 0; i < scene.remoteFrames.length; i += 1) {
        const rf = scene.remoteFrames[i]
        if (!rf) continue
        const rShift =
          scene.movingShapeIds?.has(rf.objectId) ||
          scene.rigidArrowIds?.has(rf.objectId)
        const rx = rf.x + (rShift ? dx : 0)
        const ry = rf.y + (rShift ? dy : 0)
        includeChromeWorldRect(rx, ry, rx + rf.width, ry + rf.height, 44)
      }
      for (let i = 0; i < scene.remotePointers.length; i += 1) {
        const ptr = scene.remotePointers[i]
        if (!ptr) continue
        const px = viewport.x + ptr.x * viewport.zoom
        const py = viewport.y + ptr.y * viewport.zoom
        if (separateOverlay) {
          if (px - 8 < chromeMinX) chromeMinX = px - 8
          if (py - 8 < chromeMinY) chromeMinY = py - 8
          if (px + 180 > chromeMaxX) chromeMaxX = px + 180
          if (py + 44 > chromeMaxY) chromeMaxY = py + 44
        } else {
          if (px - 8 < baseMinX) baseMinX = px - 8
          if (py - 8 < baseMinY) baseMinY = py - 8
          if (px + 180 > baseMaxX) baseMaxX = px + 180
          if (py + 44 > baseMaxY) baseMaxY = py + 44
        }
      }
    }

    const nextBox: ScreenBox | null =
      baseNeedsDraw && Number.isFinite(baseMinX)
        ? {
            minX: Math.max(0, Math.floor(baseMinX)),
            minY: Math.max(0, Math.floor(baseMinY)),
            maxX: Math.min(width, Math.ceil(baseMaxX)),
            maxY: Math.min(height, Math.ceil(baseMaxY)),
          }
        : null

    if (baseNeedsDraw || this.interactiveHasContent) {
      if (baseNeedsDraw && !this.backingSynced) {
        const back = this.ensureStaticBacking()
        if (back) {
          back.ctx.setTransform(1, 0, 0, 1, 0, 0)
          if (this.transparentBackground) {
            back.ctx.clearRect(0, 0, back.canvas.width, back.canvas.height)
          }
          back.ctx.drawImage(this.canvas, 0, 0)
          this.backingSynced = true
        }
      } else if (this.backingSynced && this.staticBacking) {
        ctx.setTransform(1, 0, 0, 1, 0, 0)
        if (this.prevInteractiveBox) {
          const p = this.prevInteractiveBox
          const sx = Math.max(0, Math.floor(p.minX * dpr))
          const sy = Math.max(0, Math.floor(p.minY * dpr))
          const sw = Math.min(
            this.canvas.width - sx,
            Math.ceil((p.maxX - p.minX) * dpr) + 1,
          )
          const sh = Math.min(
            this.canvas.height - sy,
            Math.ceil((p.maxY - p.minY) * dpr) + 1,
          )
          if (sw > 0 && sh > 0) {
            if (this.transparentBackground) {
              ctx.clearRect(sx, sy, sw, sh)
            }
            ctx.drawImage(
              this.staticBacking.canvas,
              sx,
              sy,
              sw,
              sh,
              sx,
              sy,
              sw,
              sh,
            )
          }
        } else {
          if (this.transparentBackground) {
            ctx.clearRect(0, 0, this.canvas.width, this.canvas.height)
          }
          ctx.drawImage(this.staticBacking.canvas, 0, 0)
        }
      }
    }

    this.prevInteractiveBox = nextBox
    this.interactiveHasContent = baseNeedsDraw

    const drawChrome = (targetCtx: CanvasRenderingContext2D) => {
      if (scene.remoteFrames.length > 0) {
        drawRemoteSelectionFrames(
          targetCtx,
          scene.remoteFrames,
          scene.movingShapeIds,
          scene.rigidArrowIds,
          scene.moveOffset,
          viewport.zoom,
          theme,
        )
      }

      if (scene.selectionBounds && scene.editingId === null) {
        const hasResizable = scene.selectedShapes.some(
          (shape) => shape.shape !== 'pin',
        )
        if (hasResizable || scene.selectedShapes.length > 1) {
          drawSelectionOverlay(
            targetCtx,
            scene.selectionBounds,
            scene.selectedGroup,
            scene.selectedShapes,
            scene.movingShapeIds,
            scene.moveOffset,
            scene.translateSelectionBox,
            scene.canWrite,
            viewport.zoom,
            scene.coarse,
            theme,
            hasResizable,
          )
        }
      }

      if (arrowPreview) {
        drawArrowPreview(targetCtx, arrowPreview, viewport.zoom, theme)
      }

      if (anchorView) {
        drawAnchorView(targetCtx, anchorView, viewport.zoom, theme)
      }

      if (hoverConnector) {
        drawHoverConnector(
          targetCtx,
          hoverConnector,
          viewport.zoom,
          theme,
          scene.hoveredControl?.kind === 'connector',
        )
      }

      if (scene.editedArrow && editedRoute) {
        drawEditedArrowHandles(
          targetCtx,
          scene.editedArrow,
          editedRoute,
          viewport.zoom,
          scene.coarse,
          theme,
          scene.hoveredControl,
        )
      }

      if (scene.snapGuides.length > 0) {
        drawSnapGuides(targetCtx, scene.snapGuides, viewport.zoom, theme)
      }

      if (scene.marqueeRect) {
        drawMarqueeRect(targetCtx, scene.marqueeRect, viewport.zoom, theme)
      }

      if (scene.remotePointers.length > 0) {
        drawRemotePointers(
          targetCtx,
          scene.remotePointers,
          viewport.zoom,
          theme,
          () => {
            this.interactiveDirty = true
            this.scheduleRender()
          },
        )
      }
    }

    if (baseNeedsDraw) {
      ctx.save()
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      if (nextBox) {
        ctx.beginPath()
        ctx.rect(
          nextBox.minX,
          nextBox.minY,
          nextBox.maxX - nextBox.minX,
          nextBox.maxY - nextBox.minY,
        )
        ctx.clip()
      }
      ctx.translate(viewport.x, viewport.y)
      ctx.scale(viewport.zoom, viewport.zoom)

      if (hasMoving) {
        this.scratchExcludedIds.clear()
        if (scene.movingShapeIds) {
          for (const id of scene.movingShapeIds) this.scratchExcludedIds.add(id)
        }
        if (scene.rigidArrowIds) {
          for (const id of scene.rigidArrowIds) this.scratchExcludedIds.add(id)
        }
        if (scene.boundaryArrowIds) {
          for (const id of scene.boundaryArrowIds) {
            this.scratchExcludedIds.add(id)
          }
        }
        const movingIndices = this.scratchMovingIndices
        movingIndices.length = 0
        for (const id of this.scratchExcludedIds) {
          const idx = this.shapeIdxByShownIdx.get(id)
          if (idx !== undefined) movingIndices.push(idx)
        }
        if (movingIndices.length > 1) movingIndices.sort((a, b) => a - b)
        const occluderSet = this.scratchDrawnOccluders
        occluderSet.clear()
        for (let i = 0; i < movingIndices.length; i += 1) {
          const idx = movingIndices[i] as number
          const obj = scene.shown[idx]
          if (obj?.shape !== 'arrow' || scene.hiddenArrowId === obj.id) {
            continue
          }
          const b = scene.boundaryArrowIds?.has(obj.id)
            ? (scene.boundaryRoutes?.get(obj.id) ?? scene.routes.get(obj.id))
                ?.bounds
            : scene.routes.get(obj.id)?.bounds
          if (!b) continue
          const minX = scene.boundaryArrowIds?.has(obj.id) ? b.x : b.x + dx
          const minY = scene.boundaryArrowIds?.has(obj.id) ? b.y : b.y + dy
          const maxX = minX + b.width
          const maxY = minY + b.height
          const hits = this.scratchOccluderIndices
          const hitCount = this.shapeGrid.queryRect(
            minX - 16,
            minY - 16,
            maxX + 16,
            maxY + 16,
            hits,
            false,
          )
          for (let h = 0; h < hitCount; h += 1) {
            const shapeIdx = hits[h] as number
            if (shapeIdx <= idx) continue
            const shapeObj = scene.shown[shapeIdx]
            if (
              !shapeObj ||
              shapeObj.shape === 'arrow' ||
              this.scratchExcludedIds.has(shapeObj.id) ||
              (shapeObj.shape === 'block' &&
                shapeObj.block &&
                scene.liveBlockIds.has(shapeObj.id))
            ) {
              continue
            }
            occluderSet.add(shapeIdx)
          }
        }

        for (let i = 0; i < movingIndices.length; i += 1) {
          const obj = scene.shown[movingIndices[i] as number]
          if (!obj || scene.hiddenArrowId === obj.id) continue
          if (
            obj.shape === 'block' &&
            obj.block &&
            scene.liveBlockIds.has(obj.id)
          ) {
            continue
          }
          if (obj.shape === 'arrow') {
            if (scene.boundaryArrowIds?.has(obj.id)) {
              const bRoute =
                scene.boundaryRoutes?.get(obj.id) ?? scene.routes.get(obj.id)
              this.drawObjectOnCtx(
                ctx,
                scene,
                obj,
                obj.x,
                obj.y,
                true,
                false,
                true,
                bRoute,
                0,
                0,
              )
            } else {
              this.drawObjectOnCtx(
                ctx,
                scene,
                obj,
                obj.x,
                obj.y,
                true,
                false,
                true,
                undefined,
                dx,
                dy,
              )
            }
          }
        }

        if (occluderSet.size > 0) {
          const sortedOccluders = Array.from(occluderSet).sort((a, b) => a - b)
          for (let i = 0; i < sortedOccluders.length; i += 1) {
            const shapeObj = scene.shown[sortedOccluders[i] as number]
            if (!shapeObj) continue
            this.drawObjectOnCtx(
              ctx,
              scene,
              shapeObj,
              shapeObj.x,
              shapeObj.y,
              false,
              scene.draggingRemoteIds.has(shapeObj.id),
              false,
            )
          }
        }

        for (let i = 0; i < movingIndices.length; i += 1) {
          const obj = scene.shown[movingIndices[i] as number]
          if (!obj || obj.shape === 'arrow') continue
          if (
            obj.shape === 'block' &&
            obj.block &&
            scene.liveBlockIds.has(obj.id)
          ) {
            continue
          }
          this.drawObjectOnCtx(
            ctx,
            scene,
            obj,
            obj.x + dx,
            obj.y + dy,
            true,
            false,
            true,
          )
        }
      }

      if (hasSelectedArrows) {
        this.scratchBoundaryOverlayIds.clear()
        if (scene.rigidArrowIds) {
          for (const id of scene.rigidArrowIds) {
            this.scratchBoundaryOverlayIds.add(id)
          }
        }
        if (scene.boundaryArrowIds) {
          for (const id of scene.boundaryArrowIds) {
            this.scratchBoundaryOverlayIds.add(id)
          }
        }
        for (const id of scene.selectionSet) {
          if (this.scratchBoundaryOverlayIds.has(id)) continue
          if (scene.hiddenArrowId === id) continue
          const idx = this.shapeIdxByShownIdx.get(id)
          if (idx === undefined) continue
          const obj = scene.shown[idx]
          if (obj?.shape !== 'arrow') continue
          this.drawObjectOnCtx(
            ctx,
            scene,
            obj,
            obj.x,
            obj.y,
            false,
            false,
            true,
          )
        }
      }

      if (scene.ghosts.length > 0) {
        ctx.save()
        ctx.globalAlpha = 0.55
        for (let i = 0; i < scene.ghosts.length; i += 1) {
          const g = scene.ghosts[i]
          if (!g) continue
          const merged = { ...CANVAS_DEFAULTS, ...g }
          if (merged.shape !== 'text' && merged.shape !== 'arrow') {
            drawShapeGeometry(ctx, merged, merged.x, merged.y, theme)
          }
        }
        ctx.restore()
      }

      if (scene.drawPreview && scene.drawPreview.shape !== 'text') {
        ctx.save()
        ctx.globalAlpha = 0.55
        drawShapeGeometry(
          ctx,
          {
            ...CANVAS_DEFAULTS,
            ...scene.style,
            shape: scene.drawPreview.shape,
            width: Math.max(1, scene.drawPreview.width),
            height: Math.max(1, scene.drawPreview.height),
          },
          scene.drawPreview.x,
          scene.drawPreview.y,
          theme,
        )
        ctx.restore()
      }

      if (!separateOverlay && hasChromeContent) {
        drawChrome(ctx)
      }

      ctx.restore()
    }

    if (separateOverlay && this.overlayCtx && this.overlayCanvas) {
      const octx = this.overlayCtx
      const nextOverlayBox: ScreenBox | null =
        hasChromeContent && Number.isFinite(chromeMinX)
          ? {
              minX: Math.max(0, Math.floor(chromeMinX)),
              minY: Math.max(0, Math.floor(chromeMinY)),
              maxX: Math.min(width, Math.ceil(chromeMaxX)),
              maxY: Math.min(height, Math.ceil(chromeMaxY)),
            }
          : null
      if (this.overlayHasContent) {
        octx.setTransform(1, 0, 0, 1, 0, 0)
        if (this.prevOverlayBox) {
          const p = this.prevOverlayBox
          const sx = Math.max(0, Math.floor(p.minX * dpr))
          const sy = Math.max(0, Math.floor(p.minY * dpr))
          const sw = Math.min(
            this.overlayCanvas.width - sx,
            Math.ceil((p.maxX - p.minX) * dpr) + 1,
          )
          const sh = Math.min(
            this.overlayCanvas.height - sy,
            Math.ceil((p.maxY - p.minY) * dpr) + 1,
          )
          if (sw > 0 && sh > 0) octx.clearRect(sx, sy, sw, sh)
        } else {
          octx.clearRect(
            0,
            0,
            this.overlayCanvas.width,
            this.overlayCanvas.height,
          )
        }
      }
      this.prevOverlayBox = nextOverlayBox
      this.overlayHasContent = hasChromeContent
      if (hasChromeContent) {
        octx.save()
        octx.setTransform(dpr, 0, 0, dpr, 0, 0)
        if (nextOverlayBox) {
          octx.beginPath()
          octx.rect(
            nextOverlayBox.minX,
            nextOverlayBox.minY,
            nextOverlayBox.maxX - nextOverlayBox.minX,
            nextOverlayBox.maxY - nextOverlayBox.minY,
          )
          octx.clip()
        }
        octx.translate(viewport.x, viewport.y)
        octx.scale(viewport.zoom, viewport.zoom)
        drawChrome(octx)
        octx.restore()
      }
    }

    this.telemetry.interactiveFramesRendered += 1
  }

  renderNow(): void {
    if ((!this.staticDirty && !this.interactiveDirty) || !this.scene) return
    const t0 = performance.now()
    const scene = this.scene
    this.telemetry.panBlitUsedLastFrame = false

    if (this.staticDirty) {
      this.staticDirty = false
      this.renderStaticLayer(scene)
    }

    if (this.interactiveDirty) {
      this.interactiveDirty = false
      this.renderInteractiveLayer(scene)
    }

    this.telemetry.framesRendered += 1
    this.telemetry.lastRenderMs = performance.now() - t0
  }

  queryVisibleObjects(): CanvasObject[] {
    const scene = this.scene
    if (!scene || this.paused) return []
    const vp = this.viewport
    const pad = 28 / Math.max(0.05, vp.zoom)
    const wMinX = -vp.x / vp.zoom - pad
    const wMinY = -vp.y / vp.zoom - pad
    const wMaxX = (this.width - vp.x) / vp.zoom + pad
    const wMaxY = (this.height - vp.y) / vp.zoom + pad
    const out: number[] = []
    const n = this.objectGrid.queryRect(wMinX, wMinY, wMaxX, wMaxY, out, true)
    const result: CanvasObject[] = []
    for (let i = 0; i < n; i += 1) {
      const obj = scene.shown[out[i] as number]
      if (obj) result.push(obj)
    }
    return result
  }

  getOverlayState(): {
    hoverConnector: CanvasHoverConnectorVisual | null
    anchorView: CanvasAnchorViewVisual | null
    arrowPreview: CanvasArrowPreviewVisual | null
  } {
    const scene = this.scene
    if (!scene) {
      return { hoverConnector: null, anchorView: null, arrowPreview: null }
    }
    return {
      hoverConnector: this.computeHoverConnector(scene),
      anchorView: this.computeAnchorView(scene),
      arrowPreview: this.computeArrowPreview(scene),
    }
  }

  destroy(): void {
    if (this.rafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this.rafId)
      this.rafId = null
    }
    this.staticBacking = null
    this.panScratch = null
    this.backingSynced = false
    this.staticBufferValid = false
    this.lastStaticViewport = null
    this.panAnchorViewport = null
    this.prevInteractiveBox = null
    this.overlayCanvas = null
    this.overlayCtx = null
    this.overlayHasContent = false
    this.prevOverlayBox = null
    this.objectGrid.clear()
    this.shapeGrid.clear()
    this.shapeIdxByShownIdx.clear()
    this.scene = null
  }
}
