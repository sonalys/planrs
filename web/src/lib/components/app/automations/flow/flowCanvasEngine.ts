import type { PluginCatalog } from '@/lib/api/plugins'
import type { ExpressionValues } from '@/lib/models/automations/expressionValues'
import {
  aggregatedProblemsForScope,
  canOpenMapList,
  compareNodeIds,
  type FlowGraph,
  type FlowNode,
  type FlowProblem,
  type FlowTraceOverlay,
  isLoopContainerNode,
  isNodeInScope,
  type NodePort,
} from '@/lib/models/automations/flowGraph'
import {
  type FlowEdgeLod,
  type FlowLayout,
  type FlowNodeLod,
  resolveEffectiveNodeLod,
  resolveFlowLod,
} from '@/lib/models/automations/flowLayout'
import type { Point, Viewport } from '@/lib/models/canvas/canvas'
import {
  buildPortTypeLabels,
  type CanvasDraftWireVisual,
  type CanvasEdgeVisual,
  type CanvasNodeVisual,
  clearTextMeasureCache,
  computeNodeAccentColorsForVisual,
  drawBatchedCompactNodes,
  drawBatchedEdges,
  drawBatchedSkeletonNodes,
  drawCanvasGridPattern,
  drawDraftWire,
  drawNodeBody,
  drawNodePorts,
  drawSingleEdge,
  type EdgeCurveSegment,
  parseRefTextSegments,
  type RefTextSegment,
} from './flowCanvasDraw'
import {
  cardCategory,
  cardIcon,
  cardMapSummary,
  cardOutputTypeLabel,
  cardSummary,
  cardValueTypeName,
  cardVariant,
  nodeKindLabel,
  nodeTitle,
} from './flowCanvasPresentation'
import {
  dataTypeBucket,
  type FlowCanvasTheme,
  resolveFlowCanvasTheme,
} from './flowCanvasTheme'
import type {
  FlowPortVisualState,
  FlowRemoteSelector,
} from './flowCardTypes'
import { SpatialHashGrid } from './flowSpatialIndex'

export const MAX_ANIMATED_WIRE_EDGES = 32

export interface FlowCanvasSceneInput {
  graph: FlowGraph
  layout: FlowLayout
  values: ExpressionValues
  catalog: PluginCatalog | null
  activeScopeId: string | null
  problemsByNode: Readonly<Record<string, FlowProblem[]>>
  errorNodeIds: ReadonlySet<string>
  errorEdgeIds: ReadonlySet<string>
  focusedErrorNodeIds: ReadonlySet<string>
  focusedErrorEdgeIds: ReadonlySet<string>
  collisionNodeIds: ReadonlySet<string>
  errorPortsByNode: Readonly<Record<string, Record<string, string>>>
  resolvePortStates: (
    nodeId: string,
  ) => Readonly<Record<string, FlowPortVisualState>> | undefined
  portCompatVersion: number
  selectedNodeId: string | null
  hoveredNodeId: string | null
  focusedNodeId: string | null
  hoveredEdgeId: string | null
  selectedEdgeId: string | null
  hoveredPortKey: string | null
  draggingNodeId: string | null
  wireAnchorNodeId: string | null
  wireHoverNodeId: string | null
  isConnecting: boolean
  draftWire: CanvasDraftWireVisual | null
  traceOverlay: FlowTraceOverlay | null
  traceFocusedNodeId: string | null
  remoteSelectorsByNode: ReadonlyMap<string, readonly FlowRemoteSelector[]>
}

export type CanvasHitResult =
  | { kind: 'port'; nodeId: string; port: NodePort; snapCanvas: Point }
  | { kind: 'map_open'; nodeId: string }
  | { kind: 'editable_port'; nodeId: string; port: NodePort }
  | { kind: 'node'; nodeId: string }
  | { kind: 'edge'; edge: CanvasEdgeVisual }
  | { kind: 'empty' }

interface CachedNodePresentation {
  themeVersion: number
  values: ExpressionValues
  catalog: PluginCatalog | null
  graphMode: FlowGraph['mode']
  portsRef: readonly NodePort[]
  category: CanvasNodeVisual['category']
  variant: CanvasNodeVisual['variant']
  anchor: CanvasNodeVisual['anchor']
  isMapList: boolean
  canOpenMap: boolean
  mapSummary: string | null
  icon: CanvasNodeVisual['icon']
  kindLabel: string
  upperKind: string
  title: string
  summary: string | null
  displayTitle: string
  refSegments: readonly RefTextSegment[]
  outputTypeLabel: string | null
  valueTypeName: string | null
  inPorts: readonly NodePort[]
  outPorts: readonly NodePort[]
  portTypeLabels: Readonly<Record<string, string>>
  accentColor: string
  accentBg: string
  iconBg: string
  iconBorder: string
  skeletonBorder: string
  skeletonBar: string
  baseKey: string
}

interface CachedEdgeGeometry {
  segments: readonly EdgeCurveSegment[]
  minX: number
  minY: number
  maxX: number
  maxY: number
  path2d: Path2D | null
}

interface ScreenBox {
  minX: number
  minY: number
  maxX: number
  maxY: number
}

const EMPTY_PROBLEMS: readonly FlowProblem[] = []
const EMPTY_ERROR_PORTS: Readonly<Record<string, string>> = {}
const EMPTY_SELECTORS: readonly FlowRemoteSelector[] = []

const SVG_TOKEN_RE = /[MCL]|-?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?/gi

function parseSvgPathSegments(d: string): {
  segments: EdgeCurveSegment[]
  minX: number
  minY: number
  maxX: number
  maxY: number
} {
  const tokens = d.match(SVG_TOKEN_RE)
  const segments: EdgeCurveSegment[] = []
  let minX = Number.POSITIVE_INFINITY
  let minY = Number.POSITIVE_INFINITY
  let maxX = Number.NEGATIVE_INFINITY
  let maxY = Number.NEGATIVE_INFINITY

  if (!tokens || tokens.length === 0) {
    return { segments, minX: 0, minY: 0, maxX: 0, maxY: 0 }
  }

  const include = (x: number, y: number) => {
    if (x < minX) minX = x
    if (y < minY) minY = y
    if (x > maxX) maxX = x
    if (y > maxY) maxY = y
  }

  let cmd = ''
  let cx = 0
  let cy = 0
  let i = 0
  while (i < tokens.length) {
    const t = tokens[i]
    if (t === 'M' || t === 'C' || t === 'L') {
      cmd = t
      i += 1
      continue
    }
    if (cmd === 'M') {
      cx = Number(tokens[i++])
      cy = Number(tokens[i++])
      include(cx, cy)
      cmd = 'L'
    } else if (cmd === 'C') {
      const x1 = Number(tokens[i++])
      const y1 = Number(tokens[i++])
      const x2 = Number(tokens[i++])
      const y2 = Number(tokens[i++])
      const x3 = Number(tokens[i++])
      const y3 = Number(tokens[i++])
      include(x1, y1)
      include(x2, y2)
      include(x3, y3)
      segments.push({
        kind: 'cubic',
        x0: cx,
        y0: cy,
        cx1: x1,
        cy1: y1,
        cx2: x2,
        cy2: y2,
        x3,
        y3,
      })
      cx = x3
      cy = y3
    } else if (cmd === 'L') {
      const x1 = Number(tokens[i++])
      const y1 = Number(tokens[i++])
      include(x1, y1)
      segments.push({ kind: 'line', x0: cx, y0: cy, x1, y1 })
      cx = x1
      cy = y1
    } else {
      i += 1
    }
  }

  if (!Number.isFinite(minX)) {
    return { segments, minX: 0, minY: 0, maxX: 0, maxY: 0 }
  }
  return { segments, minX, minY, maxX, maxY }
}

function pointToSegmentDistSq(
  px: number,
  py: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
): number {
  const dx = x1 - x0
  const dy = y1 - y0
  const lenSq = dx * dx + dy * dy
  if (lenSq <= 0.0001) {
    const ex = px - x0
    const ey = py - y0
    return ex * ex + ey * ey
  }
  let t = ((px - x0) * dx + (py - y0) * dy) / lenSq
  if (t < 0) t = 0
  else if (t > 1) t = 1
  const projX = x0 + t * dx
  const projY = y0 + t * dy
  const ex = px - projX
  const ey = py - projY
  return ex * ex + ey * ey
}

function pointToEdgeDistSq(
  px: number,
  py: number,
  edge: CanvasEdgeVisual,
): number {
  let best = Number.POSITIVE_INFINITY
  const segs = edge.segments
  for (let i = 0; i < segs.length; i += 1) {
    const seg = segs[i]
    if (seg.kind === 'line') {
      const d2 = pointToSegmentDistSq(px, py, seg.x0, seg.y0, seg.x1, seg.y1)
      if (d2 < best) best = d2
    } else {
      let prevX = seg.x0
      let prevY = seg.y0
      const steps = 12
      for (let s = 1; s <= steps; s += 1) {
        const t = s / steps
        const u = 1 - t
        const uu = u * u
        const tt = t * t
        const nx =
          uu * u * seg.x0 +
          3 * uu * t * seg.cx1 +
          3 * u * tt * seg.cx2 +
          tt * t * seg.x3
        const ny =
          uu * u * seg.y0 +
          3 * uu * t * seg.cy1 +
          3 * u * tt * seg.cy2 +
          tt * t * seg.y3
        const d2 = pointToSegmentDistSq(px, py, prevX, prevY, nx, ny)
        if (d2 < best) best = d2
        prevX = nx
        prevY = ny
      }
    }
  }
  return best
}

function createOffscreenBuffer(
  pixelW: number,
  pixelH: number,
): {
  canvas: OffscreenCanvas | HTMLCanvasElement
  ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D
} | null {
  if (typeof OffscreenCanvas !== 'undefined') {
    const canvas = new OffscreenCanvas(pixelW, pixelH)
    const ctx = canvas.getContext('2d', { alpha: false })
    if (ctx) return { canvas, ctx }
  }
  if (typeof document !== 'undefined') {
    const canvas = document.createElement('canvas')
    canvas.width = pixelW
    canvas.height = pixelH
    const ctx = canvas.getContext('2d', { alpha: false })
    if (ctx) return { canvas, ctx }
  }
  return null
}

const engineBySurface = new WeakMap<HTMLElement, FlowCanvasEngine>()

export function getFlowCanvasEngine(
  surface: HTMLElement | null,
): FlowCanvasEngine | null {
  return surface ? (engineBySurface.get(surface) ?? null) : null
}

export class FlowCanvasEngine {
  private staticCanvas: HTMLCanvasElement
  private staticCtx: CanvasRenderingContext2D | null
  private panScratch: {
    canvas: OffscreenCanvas | HTMLCanvasElement
    ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D
  } | null = null
  private staticBacking: {
    canvas: OffscreenCanvas | HTMLCanvasElement
    ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D
  } | null = null
  private backingSynced = false
  private panAnchorViewport: Viewport | null = null
  private panAnchorNodeLod: FlowNodeLod | null = null
  private panAnchorEdgeLod: FlowEdgeLod | null = null
  private lastWireAnchorKey = ''
  private hostEl: HTMLElement | null
  private theme: FlowCanvasTheme
  private viewport: Viewport = { x: 32, y: 40, zoom: 1 }
  private lastStaticViewport: Viewport | null = null
  private lastStaticNodeLod: FlowNodeLod | null = null
  private lastStaticEdgeLod: FlowEdgeLod | null = null
  private staticBufferValid = false
  private width = 960
  private height = 560
  private dpr = 1
  private rootFontSizePx = 16
  private zoomActive = false
  private paused = false
  private animateFlow = false
  private dashOffset = 0
  private lastAnimTickMs = 0
  private animRafId: number | null = null
  private staticDirty = true
  private interactiveDirty = true
  private sceneDirty = true
  private stateDirty = true
  private rafId: number | null = null
  private lastLod: { nodeLod: FlowNodeLod; edgeLod: FlowEdgeLod } | undefined
  private scene: FlowCanvasSceneInput | null = null

  private lastGraph: FlowGraph | null = null
  private lastLayout: FlowLayout | null = null
  private lastValues: ExpressionValues | null = null
  private lastCatalog: PluginCatalog | null = null
  private lastScopeId: string | null = null
  private lastProblems: Readonly<Record<string, FlowProblem[]>> | null = null
  private lastTraceOverlay: FlowTraceOverlay | null = null
  private lastErrorNodes: ReadonlySet<string> | null = null
  private lastErrorEdges: ReadonlySet<string> | null = null
  private lastFocusedErrorNodes: ReadonlySet<string> | null = null
  private lastFocusedErrorEdges: ReadonlySet<string> | null = null
  private lastCollisionNodes: ReadonlySet<string> | null = null

  private nodePresCache = new WeakMap<FlowNode, CachedNodePresentation>()
  private edgeGeomCache = new WeakMap<
    FlowLayout['edges'][number],
    CachedEdgeGeometry
  >()

  private builtNodes: CanvasNodeVisual[] = []
  private builtNodeIndexById = new Map<string, number>()
  private builtEdges: CanvasEdgeVisual[] = []
  private edgeIndicesByNode = new Map<string, number[]>()
  private nodeGrid = new SpatialHashGrid()
  private edgeGrid = new SpatialHashGrid()
  private scratchNodeIndices: number[] = []
  private scratchEdgeIndices: number[] = []
  private scratchSkeletonIndices: number[] = []
  private scratchPromotedIndices: number[] = []
  private scratchHitIndices: number[] = []
  private scratchActiveEdges: number[] = []
  private scratchOccludingNodes: number[] = []
  private scratchOccludingSet = new Set<number>()
  private scratchQueryNodes: number[] = []
  private isolatedDragNodeId: string | null = null
  private isolatedEdgeIndexSet = new Set<number>()
  private prevInteractiveBox: ScreenBox | null = null

  private prevSelectedNodeId: string | null = null
  private prevHoveredNodeId: string | null = null
  private prevFocusedNodeId: string | null = null
  private prevHoveredEdgeId: string | null = null
  private prevSelectedEdgeId: string | null = null
  private prevTraceFocusedNodeId: string | null = null
  private interactiveHasContent = false

  constructor(
    staticCanvas: HTMLCanvasElement,
    hostEl: HTMLElement | null,
  ) {
    this.staticCanvas = staticCanvas
    const isJsdom =
      typeof navigator !== 'undefined' && /jsdom/i.test(navigator.userAgent)
    this.staticCtx =
      !isJsdom && typeof staticCanvas.getContext === 'function'
        ? staticCanvas.getContext('2d', { alpha: false })
        : null
    this.hostEl = hostEl
    this.theme = resolveFlowCanvasTheme(hostEl)
    if (hostEl) {
      engineBySurface.set(hostEl, this)
    }
  }

  refreshTheme(): void {
    this.theme = resolveFlowCanvasTheme(this.hostEl)
    clearTextMeasureCache()
    this.staticBufferValid = false
    this.sceneDirty = true
    this.staticDirty = true
    this.interactiveDirty = true
    this.scheduleRender()
  }

  setPaused(paused: boolean): void {
    this.paused = paused
    if (paused) {
      if (this.rafId !== null) {
        cancelAnimationFrame(this.rafId)
        this.rafId = null
      }
      this.stopAnimationLoop()
    } else {
      if (this.staticDirty || this.interactiveDirty) {
        this.scheduleRender()
      }
      this.syncAnimationLoop()
    }
  }

  setAnimateFlow(animate: boolean): void {
    if (this.animateFlow === animate) return
    this.animateFlow = animate
    if (!animate) {
      this.dashOffset = 0
      this.stopAnimationLoop()
      this.staticBufferValid = false
      this.staticDirty = true
      this.interactiveDirty = true
      this.scheduleRender()
    } else {
      this.syncAnimationLoop()
    }
  }

  private stopAnimationLoop(): void {
    if (this.animRafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this.animRafId)
    }
    this.animRafId = null
  }

  private syncAnimationLoop(): void {
    if (
      !this.animateFlow ||
      this.paused ||
      !this.staticCtx ||
      this.builtEdges.length === 0 ||
      this.builtEdges.length > MAX_ANIMATED_WIRE_EDGES ||
      typeof requestAnimationFrame !== 'function'
    ) {
      this.stopAnimationLoop()
      return
    }
    if (this.animRafId !== null) return
    const tick = (now: number) => {
      this.animRafId = null
      if (
        !this.animateFlow ||
        this.paused ||
        !this.staticCtx ||
        this.builtEdges.length === 0 ||
        this.builtEdges.length > MAX_ANIMATED_WIRE_EDGES
      ) {
        return
      }
      if (
        !this.zoomActive &&
        this.isolatedDragNodeId === null &&
        now - this.lastAnimTickMs >= 33
      ) {
        const { edgeLod } = this.getLod()
        if (edgeLod === 'full') {
          this.lastAnimTickMs = now
          this.dashOffset = (this.dashOffset - 0.55) % 17
          this.staticBufferValid = false
          this.staticDirty = true
          this.interactiveDirty = true
          this.renderNow()
        }
      }
      this.animRafId = requestAnimationFrame(tick)
    }
    this.animRafId = requestAnimationFrame(tick)
  }

  private syncCanvasDimensions(): boolean {
    const sPixelW = Math.round(this.width * this.dpr)
    const sPixelH = Math.round(this.height * this.dpr)
    let resized = false
    if (
      this.staticCanvas.width !== sPixelW ||
      this.staticCanvas.height !== sPixelH
    ) {
      this.staticCanvas.width = sPixelW
      this.staticCanvas.height = sPixelH
      this.panScratch = null
      this.staticBacking = null
      this.backingSynced = false
      this.panAnchorViewport = null
      this.prevInteractiveBox = null
      resized = true
    }
    this.staticCanvas.style.width = `${this.width}px`
    this.staticCanvas.style.height = `${this.height}px`
    return resized
  }

  setSize(
    width: number,
    height: number,
    dpr: number,
    rootFontSizePx: number,
  ): void {
    const safeW = Math.max(1, Math.round(width))
    const safeH = Math.max(1, Math.round(height))
    const safeDpr = Math.max(1, Math.min(3, dpr || 1))
    const changed =
      safeW !== this.width ||
      safeH !== this.height ||
      safeDpr !== this.dpr ||
      rootFontSizePx !== this.rootFontSizePx
    this.width = safeW
    this.height = safeH
    this.dpr = safeDpr
    this.rootFontSizePx = rootFontSizePx
    const backingResized = this.syncCanvasDimensions()
    if (changed || backingResized) {
      this.staticBufferValid = false
      this.staticDirty = true
      this.interactiveDirty = true
      if (backingResized && !this.paused && this.staticCtx) {
        if (this.scene) {
          this.flushSync()
        } else {
          this.staticCtx.setTransform(1, 0, 0, 1, 0, 0)
          this.staticCtx.fillStyle = this.theme.canvasBg
          this.staticCtx.fillRect(
            0,
            0,
            this.staticCanvas.width,
            this.staticCanvas.height,
          )
        }
      } else {
        this.scheduleRender()
      }
    }
  }

  setViewport(viewport: Viewport, zoomActive: boolean): void {
    if (
      this.viewport.x === viewport.x &&
      this.viewport.y === viewport.y &&
      this.viewport.zoom === viewport.zoom &&
      this.zoomActive === zoomActive
    ) {
      return
    }
    this.viewport = viewport
    this.zoomActive = zoomActive
    this.staticDirty = true
    if (
      this.interactiveHasContent ||
      this.isolatedDragNodeId !== null ||
      this.scene?.isConnecting ||
      this.scene?.selectedNodeId !== null ||
      this.scene?.hoveredNodeId !== null ||
      this.scene?.focusedNodeId !== null ||
      this.scene?.hoveredEdgeId !== null ||
      this.scene?.selectedEdgeId !== null ||
      this.scene?.hoveredPortKey !== null
    ) {
      this.interactiveDirty = true
    }
    this.scheduleRender()
  }

  setWireDragFast(
    anchorNodeId: string | null,
    hoverNodeId: string | null,
    isConnecting: boolean,
    draftWire: CanvasDraftWireVisual | null,
    anchorKey: string,
  ): void {
    const scene = this.scene
    if (!scene) return
    const anchorChanged = anchorKey !== this.lastWireAnchorKey
    this.lastWireAnchorKey = anchorKey
    scene.wireAnchorNodeId = anchorNodeId
    scene.wireHoverNodeId = hoverNodeId
    scene.isConnecting = isConnecting
    scene.draftWire = draftWire
    if (anchorChanged) {
      this.staticBufferValid = false
      this.staticDirty = true
    }
    this.interactiveDirty = true
    this.scheduleRender()
  }

  setSelectedNodeFast(
    nodeId: string | null,
    focusedNodeId?: string | null,
  ): void {
    const scene = this.scene
    if (!scene) return
    const nextFocused =
      focusedNodeId === undefined ? scene.focusedNodeId : focusedNodeId
    if (
      scene.selectedNodeId === nodeId &&
      scene.focusedNodeId === nextFocused
    ) {
      return
    }
    scene.selectedNodeId = nodeId
    scene.focusedNodeId = nextFocused
    this.stateDirty = true
    this.interactiveDirty = true
    this.scheduleRender()
  }

  setHoverFast(
    hoveredNodeId: string | null,
    hoveredEdgeId: string | null,
    hoveredPortKey: string | null,
  ): void {
    const scene = this.scene
    if (!scene) return
    if (
      scene.hoveredNodeId === hoveredNodeId &&
      scene.hoveredEdgeId === hoveredEdgeId &&
      scene.hoveredPortKey === hoveredPortKey
    ) {
      return
    }
    scene.hoveredNodeId = hoveredNodeId
    scene.hoveredEdgeId = hoveredEdgeId
    scene.hoveredPortKey = hoveredPortKey
    this.stateDirty = true
    this.interactiveDirty = true
    this.scheduleRender()
  }

  private ensureStaticBacking(): {
    canvas: OffscreenCanvas | HTMLCanvasElement
    ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D
  } | null {
    const pw = this.staticCanvas.width
    const ph = this.staticCanvas.height
    if (pw <= 0 || ph <= 0) return null
    if (
      !this.staticBacking ||
      this.staticBacking.canvas.width !== pw ||
      this.staticBacking.canvas.height !== ph
    ) {
      this.staticBacking = createOffscreenBuffer(pw, ph)
      this.backingSynced = false
    }
    return this.staticBacking
  }

  setIsolatedDragNode(nodeId: string | null): void {
    if (this.isolatedDragNodeId === nodeId) return
    this.isolatedDragNodeId = nodeId
    this.isolatedEdgeIndexSet.clear()
    if (nodeId) {
      const adj = this.edgeIndicesByNode.get(nodeId)
      if (adj) {
        for (let i = 0; i < adj.length; i += 1) {
          this.isolatedEdgeIndexSet.add(adj[i])
        }
      }
    }
    this.staticBufferValid = false
    this.staticDirty = true
    this.interactiveDirty = true
    this.scheduleRender()
  }

  setScene(scene: FlowCanvasSceneInput): void {
    const structuralChanged =
      scene.graph !== this.lastGraph ||
      scene.layout !== this.lastLayout ||
      scene.values !== this.lastValues ||
      scene.catalog !== this.lastCatalog ||
      scene.activeScopeId !== this.lastScopeId ||
      scene.problemsByNode !== this.lastProblems ||
      scene.traceOverlay !== this.lastTraceOverlay ||
      scene.errorNodeIds !== this.lastErrorNodes ||
      scene.errorEdgeIds !== this.lastErrorEdges ||
      scene.focusedErrorNodeIds !== this.lastFocusedErrorNodes ||
      scene.focusedErrorEdgeIds !== this.lastFocusedErrorEdges ||
      scene.collisionNodeIds !== this.lastCollisionNodes

    this.scene = scene
    if (structuralChanged) {
      this.sceneDirty = true
      if (this.isolatedDragNodeId && this.canIncrementalPositionSync(scene)) {
        this.syncScene()
      } else {
        this.staticBufferValid = false
        this.staticDirty = true
        if (!this.staticCtx) {
          this.syncScene()
        }
      }
    } else if (!this.staticCtx) {
      this.syncInteractiveStateOnly(scene)
    }
    this.stateDirty = true
    this.interactiveDirty = true
    this.scheduleRender()
  }

  getLod(): { nodeLod: FlowNodeLod; edgeLod: FlowEdgeLod } {
    const state = resolveFlowLod(
      {
        zoom: this.viewport.zoom,
        rootFontSizePx: this.rootFontSizePx,
        devicePixelRatio: this.dpr,
      },
      this.lastLod,
      this.zoomActive,
    )
    this.lastLod = { nodeLod: state.nodeLod, edgeLod: state.edgeLod }
    return this.lastLod
  }

  getViewport(): Viewport {
    return this.viewport
  }

  getBuiltNodes(): readonly CanvasNodeVisual[] {
    if (this.sceneDirty || this.stateDirty) this.syncScene()
    return this.builtNodes
  }

  getBuiltEdges(): readonly CanvasEdgeVisual[] {
    if (this.sceneDirty || this.stateDirty) this.syncScene()
    return this.builtEdges
  }

  getBuiltNode(id: string): CanvasNodeVisual | undefined {
    if (this.sceneDirty || this.stateDirty) this.syncScene()
    const idx = this.builtNodeIndexById.get(id)
    return idx !== undefined ? this.builtNodes[idx] : undefined
  }

  getScene(): FlowCanvasSceneInput | null {
    return this.scene
  }

  getEffectiveNodeLod(id: string): FlowNodeLod {
    if (this.sceneDirty || this.stateDirty) this.syncScene()
    const { nodeLod } = this.getLod()
    if (nodeLod === 'full') return 'full'
    const scene = this.scene
    const idx = this.builtNodeIndexById.get(id)
    if (!scene || idx === undefined) return nodeLod
    const node = this.builtNodes[idx]
    if (this.isolatedDragNodeId === id || scene.draggingNodeId === id) {
      return 'full'
    }
    return resolveEffectiveNodeLod(nodeLod, {
      selected: node.selected,
      focused: node.focused,
      dragging: false,
      wireAnchor:
        scene.wireAnchorNodeId === node.id || scene.wireHoverNodeId === node.id,
      traceFocused: node.traceFocused,
      errorFocused: node.errorFocused,
      widthPx: node.width,
      heightPx: node.height,
      zoom: nodeLod === 'skeleton' ? this.viewport.zoom : 0,
      rootFontSizePx: this.rootFontSizePx,
      devicePixelRatio: this.dpr,
    })
  }

  getEffectiveEdgeLod(id: string): FlowEdgeLod {
    if (this.sceneDirty || this.stateDirty) this.syncScene()
    const { edgeLod } = this.getLod()
    if (edgeLod === 'full') return 'full'
    const edge = this.builtEdges.find((e) => e.id === id)
    if (!edge) return edgeLod
    if (
      edge.active ||
      edge.error ||
      edge.errorFocused ||
      edge.traceState === 'taken' ||
      edge.traceState === 'error'
    ) {
      return 'full'
    }
    return edgeLod
  }

  getPortStates(
    nodeId: string,
  ): Readonly<Record<string, FlowPortVisualState>> | undefined {
    const scene = this.scene
    if (!scene?.isConnecting) return undefined
    return scene.resolvePortStates(nodeId)
  }

  isWireAnimationActive(): boolean {
    if (this.sceneDirty || this.stateDirty) this.syncScene()
    return (
      this.animateFlow &&
      !this.paused &&
      this.builtEdges.length > 0 &&
      this.builtEdges.length <= MAX_ANIMATED_WIRE_EDGES &&
      this.getLod().edgeLod === 'full'
    )
  }

  private scheduleRender(): void {
    if (this.paused) return
    if (!this.staticCtx) {
      this.syncScene()
      this.staticDirty = false
      this.interactiveDirty = false
      return
    }
    if (this.rafId !== null) return
    if (typeof requestAnimationFrame !== 'function') {
      this.renderNow()
      return
    }
    this.rafId = requestAnimationFrame(() => {
      this.rafId = null
      this.renderNow()
    })
  }

  flushSync(): void {
    if (this.rafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this.rafId)
      this.rafId = null
    }
    this.renderNow()
  }

  private getOrComputePresentation(
    node: FlowNode,
    ports: readonly NodePort[],
    graph: FlowGraph,
    values: ExpressionValues,
    catalog: PluginCatalog | null,
  ): CachedNodePresentation {
    const theme = this.theme
    const cached = this.nodePresCache.get(node)
    if (
      cached &&
      cached.themeVersion === theme.version &&
      cached.values === values &&
      cached.catalog === catalog &&
      cached.graphMode === graph.mode &&
      cached.portsRef === ports &&
      !isLoopContainerNode(node)
    ) {
      return cached
    }

    const category = cardCategory(graph, node, values)
    const variant = cardVariant(node, values, graph.mode)
    const isMap = isLoopContainerNode(node)
    const valueTypeName = cardValueTypeName(graph, values, catalog, node)
    const title = nodeTitle(graph, values, node, catalog)
    const summary = cardSummary(graph, values, node, catalog)
    const displayTitle = summary || title
    const inPorts = ports.filter((p) => p.side === 'in')
    const outPorts = ports.filter((p) => p.side === 'out')
    const colors = computeNodeAccentColorsForVisual(theme, category, valueTypeName)
    const icon = cardIcon(graph, node, values)
    const kindLabel = nodeKindLabel(graph, node, values)
    const outputTypeLabel = cardOutputTypeLabel(graph, values, catalog, node)
    const mapSummary = isMap ? cardMapSummary(graph, values, node) : null
    const canOpenMap = isMap ? canOpenMapList(node, graph, values, catalog) : false
    const anchor =
      node.kind === 'loop_start'
        ? 'start'
        : node.kind === 'loop_end'
          ? 'end'
          : node.kind === 'map_input'
            ? 'input'
            : null

    const entry: CachedNodePresentation = {
      themeVersion: theme.version,
      values,
      catalog,
      graphMode: graph.mode,
      portsRef: ports,
      category,
      variant,
      anchor,
      isMapList: isMap,
      canOpenMap,
      mapSummary,
      icon,
      kindLabel,
      upperKind: kindLabel.toUpperCase(),
      title,
      summary,
      displayTitle,
      refSegments: parseRefTextSegments(displayTitle),
      outputTypeLabel,
      valueTypeName,
      inPorts,
      outPorts,
      portTypeLabels: buildPortTypeLabels(ports),
      accentColor: colors.accent,
      accentBg: colors.bg,
      iconBg: colors.iconBg,
      iconBorder: colors.iconBorder,
      skeletonBorder: colors.skeletonBorder,
      skeletonBar: colors.skeletonBar,
      baseKey: `${theme.version}|${category}|${variant}|${icon}|${kindLabel}|${displayTitle}|${outputTypeLabel ?? ''}|${valueTypeName ?? ''}|${mapSummary ?? ''}|${canOpenMap ? 1 : 0}|${ports.length}`,
    }

    if (!isLoopContainerNode(node)) {
      this.nodePresCache.set(node, entry)
    }
    return entry
  }

  private getOrComputeEdgeGeometry(
    laid: FlowLayout['edges'][number],
  ): CachedEdgeGeometry {
    const cached = this.edgeGeomCache.get(laid)
    if (cached) return cached
    const parsed = parseSvgPathSegments(laid.d)
    const entry: CachedEdgeGeometry = {
      segments: parsed.segments,
      minX: parsed.minX,
      minY: parsed.minY,
      maxX: parsed.maxX,
      maxY: parsed.maxY,
      path2d: typeof Path2D !== 'undefined' ? new Path2D(laid.d) : null,
    }
    this.edgeGeomCache.set(laid, entry)
    return entry
  }

  private canIncrementalPositionSync(scene: FlowCanvasSceneInput): boolean {
    if (!this.lastGraph || !this.lastLayout) return false
    if (
      scene.values !== this.lastValues ||
      scene.catalog !== this.lastCatalog ||
      scene.activeScopeId !== this.lastScopeId ||
      scene.problemsByNode !== this.lastProblems ||
      scene.traceOverlay !== this.lastTraceOverlay ||
      scene.errorNodeIds !== this.lastErrorNodes ||
      scene.errorEdgeIds !== this.lastErrorEdges ||
      scene.focusedErrorNodeIds !== this.lastFocusedErrorNodes ||
      scene.focusedErrorEdgeIds !== this.lastFocusedErrorEdges ||
      scene.collisionNodeIds !== this.lastCollisionNodes
    ) {
      return false
    }
    return scene.layout.edges.length === this.builtEdges.length
  }

  private syncScene(): void {
    const scene = this.scene
    if (!scene) return

    if (!this.sceneDirty) {
      if (this.stateDirty) {
        this.syncInteractiveStateOnly(scene)
        this.stateDirty = false
      }
      return
    }

    if (this.canIncrementalPositionSync(scene)) {
      const prevEdges = this.lastLayout?.edges
      let structuralMismatch = false
      const movedNodeIndices: number[] = []
      const layoutNodes = scene.layout.nodes
      for (let i = 0; i < this.builtNodes.length; i += 1) {
        const vis = this.builtNodes[i]
        const rect = layoutNodes[vis.id]
        if (!rect || rect.ports !== vis.ports) {
          structuralMismatch = true
          break
        }
        if (
          rect.x !== vis.x ||
          rect.y !== vis.y ||
          rect.width !== vis.width ||
          rect.height !== vis.height
        ) {
          vis.x = rect.x
          vis.y = rect.y
          vis.width = rect.width
          vis.height = rect.height
          movedNodeIndices.push(i)
        }
      }
      if (!structuralMismatch && movedNodeIndices.length <= 8) {
        let count = 0
        for (const _ in layoutNodes) count += 1
        if (count !== this.builtNodes.length) structuralMismatch = true
      }
      if (!structuralMismatch && movedNodeIndices.length <= 8) {
        const isolatedMoveOnly =
          this.isolatedDragNodeId !== null &&
          movedNodeIndices.every(
            (idx) => this.builtNodes[idx].id === this.isolatedDragNodeId,
          )
        for (let i = 0; i < movedNodeIndices.length; i += 1) {
          const idx = movedNodeIndices[i]
          const n = this.builtNodes[idx]
          this.nodeGrid.updateItem(
            idx,
            n.x - 16,
            n.y - 16,
            n.x + n.width + 16,
            n.y + n.height + 16,
          )
        }
        let addedIsolatedEdge = false
        for (let i = 0; i < scene.layout.edges.length; i += 1) {
          const laid = scene.layout.edges[i]
          if (prevEdges && prevEdges[i] === laid) continue
          const cur = this.builtEdges[i]
          if (!cur || cur.id !== laid.edge.id) {
            structuralMismatch = true
            break
          }
          const geom = this.getOrComputeEdgeGeometry(laid)
          cur.fromX = laid.from.x
          cur.fromY = laid.from.y
          cur.toX = laid.to.x
          cur.toY = laid.to.y
          cur.midX = laid.mid.x
          cur.midY = laid.mid.y
          cur.tooltipPlacement = laid.tooltipPlacement ?? 'above'
          cur.d = laid.d
          cur.minX = geom.minX
          cur.minY = geom.minY
          cur.maxX = geom.maxX
          cur.maxY = geom.maxY
          cur.segments = geom.segments
          cur.path2d = geom.path2d
          this.edgeGrid.updateItem(
            i,
            geom.minX - 16,
            geom.minY - 16,
            geom.maxX + 16,
            geom.maxY + 16,
          )
          if (isolatedMoveOnly && !this.isolatedEdgeIndexSet.has(i)) {
            this.isolatedEdgeIndexSet.add(i)
            addedIsolatedEdge = true
          }
        }
        if (!structuralMismatch) {
          if (!isolatedMoveOnly || addedIsolatedEdge) {
            this.staticBufferValid = false
            this.staticDirty = true
          }
          this.lastGraph = scene.graph
          this.lastLayout = scene.layout
          this.sceneDirty = false
          this.syncInteractiveStateOnly(scene)
          this.stateDirty = false
          return
        }
      }
    }

    const { graph, layout, values, catalog, activeScopeId } = scene
    const scopeNodes = Object.values(graph.nodes)
      .filter((n) => isNodeInScope(n, activeScopeId))
      .sort((a, b) => compareNodeIds(a.id, b.id))

    const nodes: CanvasNodeVisual[] = []
    const nodeIndexById = new Map<string, number>()

    for (let i = 0; i < scopeNodes.length; i += 1) {
      const node = scopeNodes[i]
      const rect = layout.nodes[node.id]
      if (!rect) continue
      const pres = this.getOrComputePresentation(
        node,
        rect.ports,
        graph,
        values,
        catalog,
      )
      const problems = pres.isMapList
        ? aggregatedProblemsForScope(graph, node.id, scene.problemsByNode)
        : (scene.problemsByNode[node.id] ?? EMPTY_PROBLEMS)
      const errorPorts = scene.errorPortsByNode[node.id] ?? EMPTY_ERROR_PORTS
      const errorCount = problems.length
      const errorRelated =
        scene.errorNodeIds.has(node.id) || (pres.isMapList && errorCount > 0)
      const errorFocused = scene.focusedErrorNodeIds.has(node.id)
      const collision = scene.collisionNodeIds.has(node.id)
      const traceActive = scene.traceOverlay !== null
      const traceVisited = scene.traceOverlay
        ? scene.traceOverlay.visitedNodeIds.has(node.id)
        : false
      const traceStatus = scene.traceOverlay
        ? (scene.traceOverlay.statusByNodeId.get(node.id) ?? null)
        : null
      const traceDurationUs = scene.traceOverlay
        ? (scene.traceOverlay.durationByNodeId.get(node.id) ?? null)
        : null

      const vis: CanvasNodeVisual = {
        id: node.id,
        category: pres.category,
        variant: pres.variant,
        anchor: pres.anchor,
        isMapList: pres.isMapList,
        canOpenMap: pres.canOpenMap,
        mapSummary: pres.mapSummary,
        icon: pres.icon,
        kindLabel: pres.kindLabel,
        upperKind: pres.upperKind,
        title: pres.title,
        summary: pres.summary ?? '',
        displayTitle: pres.displayTitle,
        refSegments: pres.refSegments,
        outputTypeLabel: pres.outputTypeLabel,
        valueTypeName: pres.valueTypeName,
        x: rect.x,
        y: rect.y,
        width: rect.width,
        height: rect.height,
        ports: rect.ports,
        inPorts: pres.inPorts,
        outPorts: pres.outPorts,
        portTypeLabels: pres.portTypeLabels,
        errorCount,
        errorRelated,
        errorFocused,
        errorPorts,
        hasPortErrors: Object.keys(errorPorts).length > 0,
        collision,
        selected: !traceActive && scene.selectedNodeId === node.id,
        hovered: scene.hoveredNodeId === node.id,
        focused: scene.focusedNodeId === node.id,
        traceActive,
        traceVisited,
        traceStatus,
        traceDurationUs,
        traceFocused: scene.traceFocusedNodeId === node.id,
        remoteSelectors:
          scene.remoteSelectorsByNode.get(node.id) ?? EMPTY_SELECTORS,
        accentColor: pres.accentColor,
        accentBg: pres.accentBg,
        iconBg: pres.iconBg,
        iconBorder: pres.iconBorder,
        skeletonBorder: pres.skeletonBorder,
        skeletonBar: pres.skeletonBar,
        spriteKey: `${pres.baseKey}|${rect.width}x${rect.height}|e${errorCount}:${errorRelated ? 1 : 0}:${errorFocused ? 1 : 0}:${collision ? 1 : 0}|t${traceActive ? 1 : 0}:${traceVisited ? 1 : 0}:${traceStatus ?? ''}:${traceDurationUs ?? ''}`,
      }
      nodeIndexById.set(node.id, nodes.length)
      nodes.push(vis)
    }

    const edges: CanvasEdgeVisual[] = []
    const edgeIndicesByNode = new Map<string, number[]>()
    const pushAdj = (nodeId: string, edgeIdx: number) => {
      const list = edgeIndicesByNode.get(nodeId)
      if (list) list.push(edgeIdx)
      else edgeIndicesByNode.set(nodeId, [edgeIdx])
    }

    for (let i = 0; i < layout.edges.length; i += 1) {
      const laid = layout.edges[i]
      const geom = this.getOrComputeEdgeGeometry(laid)
      const active =
        scene.hoveredEdgeId === laid.edge.id ||
        scene.selectedEdgeId === laid.edge.id ||
        (scene.selectedNodeId !== null &&
          (laid.edge.fromNodeId === scene.selectedNodeId ||
            laid.edge.toNodeId === scene.selectedNodeId)) ||
        (scene.focusedNodeId !== null &&
          (laid.edge.fromNodeId === scene.focusedNodeId ||
            laid.edge.toNodeId === scene.focusedNodeId)) ||
        (scene.hoveredNodeId !== null &&
          (laid.edge.fromNodeId === scene.hoveredNodeId ||
            laid.edge.toNodeId === scene.hoveredNodeId))
      const traceState = scene.traceOverlay
        ? scene.traceOverlay.erroredEdgeIds.has(laid.edge.id)
          ? 'error'
          : scene.traceOverlay.visitedEdgeIds.has(laid.edge.id)
            ? 'taken'
            : 'dimmed'
        : undefined
      const idx = edges.length
      edges.push({
        id: laid.edge.id,
        kind: laid.edge.kind,
        fromId: laid.edge.fromNodeId,
        fromPortId: laid.fromPortId,
        toId: laid.edge.toNodeId,
        toPortId: laid.toPortId,
        fromX: laid.from.x,
        fromY: laid.from.y,
        toX: laid.to.x,
        toY: laid.to.y,
        midX: laid.mid.x,
        midY: laid.mid.y,
        tooltipPlacement: laid.tooltipPlacement ?? 'above',
        d: laid.d,
        label: laid.dataType ?? laid.label,
        valueTypeName: laid.valueType?.type,
        colorBucket: dataTypeBucket(laid.valueType?.type),
        error: scene.errorEdgeIds.has(laid.edge.id),
        errorFocused: scene.focusedErrorEdgeIds.has(laid.edge.id),
        traceState,
        active,
        minX: geom.minX,
        minY: geom.minY,
        maxX: geom.maxX,
        maxY: geom.maxY,
        segments: geom.segments,
        path2d: geom.path2d,
      })
      pushAdj(laid.edge.fromNodeId, idx)
      if (laid.edge.toNodeId !== laid.edge.fromNodeId) {
        pushAdj(laid.edge.toNodeId, idx)
      }
    }

    this.builtNodes = nodes
    this.builtNodeIndexById = nodeIndexById
    this.builtEdges = edges
    this.edgeIndicesByNode = edgeIndicesByNode

    this.nodeGrid.rebuild(nodes.length, (idx, out, off) => {
      const n = nodes[idx]
      out[off] = n.x - 16
      out[off + 1] = n.y - 16
      out[off + 2] = n.x + n.width + 16
      out[off + 3] = n.y + n.height + 16
    })
    this.edgeGrid.rebuild(edges.length, (idx, out, off) => {
      const e = edges[idx]
      out[off] = e.minX - 16
      out[off + 1] = e.minY - 16
      out[off + 2] = e.maxX + 16
      out[off + 3] = e.maxY + 16
    })

    this.lastGraph = graph
    this.lastLayout = layout
    this.lastValues = values
    this.lastCatalog = catalog
    this.lastScopeId = activeScopeId
    this.lastProblems = scene.problemsByNode
    this.lastTraceOverlay = scene.traceOverlay
    this.lastErrorNodes = scene.errorNodeIds
    this.lastErrorEdges = scene.errorEdgeIds
    this.lastFocusedErrorNodes = scene.focusedErrorNodeIds
    this.lastFocusedErrorEdges = scene.focusedErrorEdgeIds
    this.lastCollisionNodes = scene.collisionNodeIds
    this.prevSelectedNodeId = scene.selectedNodeId
    this.prevHoveredNodeId = scene.hoveredNodeId
    this.prevFocusedNodeId = scene.focusedNodeId
    this.prevHoveredEdgeId = scene.hoveredEdgeId
    this.prevSelectedEdgeId = scene.selectedEdgeId
    this.prevTraceFocusedNodeId = scene.traceFocusedNodeId
    this.sceneDirty = false
    this.stateDirty = false
    this.syncAnimationLoop()
  }

  private syncInteractiveStateOnly(scene: FlowCanvasSceneInput): void {
    const traceActive = scene.traceOverlay !== null
    const touchedNodes = [
      this.prevSelectedNodeId,
      this.prevHoveredNodeId,
      this.prevFocusedNodeId,
      this.prevTraceFocusedNodeId,
      scene.selectedNodeId,
      scene.hoveredNodeId,
      scene.focusedNodeId,
      scene.traceFocusedNodeId,
    ]
    for (let i = 0; i < touchedNodes.length; i += 1) {
      const id = touchedNodes[i]
      if (!id) continue
      const idx = this.builtNodeIndexById.get(id)
      if (idx === undefined) continue
      const node = this.builtNodes[idx]
      node.selected = !traceActive && scene.selectedNodeId === id
      node.hovered = scene.hoveredNodeId === id
      node.focused = scene.focusedNodeId === id
      node.traceFocused = scene.traceFocusedNodeId === id
      node.remoteSelectors =
        scene.remoteSelectorsByNode.get(id) ?? EMPTY_SELECTORS
    }

    const updateEdgeActive = (edge: CanvasEdgeVisual) => {
      edge.active =
        scene.hoveredEdgeId === edge.id ||
        scene.selectedEdgeId === edge.id ||
        (scene.selectedNodeId !== null &&
          (edge.fromId === scene.selectedNodeId ||
            edge.toId === scene.selectedNodeId)) ||
        (scene.focusedNodeId !== null &&
          (edge.fromId === scene.focusedNodeId ||
            edge.toId === scene.focusedNodeId)) ||
        (scene.hoveredNodeId !== null &&
          (edge.fromId === scene.hoveredNodeId ||
            edge.toId === scene.hoveredNodeId))
    }

    for (let i = 0; i < touchedNodes.length; i += 1) {
      const id = touchedNodes[i]
      if (!id) continue
      const adj = this.edgeIndicesByNode.get(id)
      if (!adj) continue
      for (let j = 0; j < adj.length; j += 1) {
        updateEdgeActive(this.builtEdges[adj[j]])
      }
    }

    if (
      this.prevHoveredEdgeId !== scene.hoveredEdgeId ||
      this.prevSelectedEdgeId !== scene.selectedEdgeId
    ) {
      for (let i = 0; i < this.builtEdges.length; i += 1) {
        const edge = this.builtEdges[i]
        if (
          edge.id === this.prevHoveredEdgeId ||
          edge.id === scene.hoveredEdgeId ||
          edge.id === this.prevSelectedEdgeId ||
          edge.id === scene.selectedEdgeId
        ) {
          updateEdgeActive(edge)
        }
      }
    }

    this.prevSelectedNodeId = scene.selectedNodeId
    this.prevHoveredNodeId = scene.hoveredNodeId
    this.prevFocusedNodeId = scene.focusedNodeId
    this.prevHoveredEdgeId = scene.hoveredEdgeId
    this.prevSelectedEdgeId = scene.selectedEdgeId
    this.prevTraceFocusedNodeId = scene.traceFocusedNodeId
  }

  private collectVisibleItemsForRect(
    vMinX: number,
    vMinY: number,
    vMaxX: number,
    vMaxY: number,
  ): void {
    const nodeOut = this.scratchNodeIndices
    const edgeOut = this.scratchEdgeIndices
    nodeOut.length = 0
    edgeOut.length = 0
    this.nodeGrid.queryRect(vMinX, vMinY, vMaxX, vMaxY, nodeOut)
    this.edgeGrid.queryRect(vMinX, vMinY, vMaxX, vMaxY, edgeOut)
  }

  private drawNodeDirect(
    ctx: CanvasRenderingContext2D,
    node: CanvasNodeVisual,
    effLod: FlowNodeLod,
    scene: FlowCanvasSceneInput,
    drawDynamicOverlays: boolean,
  ): void {
    const drawShadow = effLod === 'full' && !this.zoomActive
    drawNodeBody(
      ctx,
      node,
      effLod,
      this.theme,
      drawShadow,
      node.x,
      node.y,
      true,
      true,
      drawDynamicOverlays,
    )
    if (effLod === 'full' || scene.isConnecting) {
      drawNodePorts(
        ctx,
        node,
        this.theme,
        scene.isConnecting ? scene.resolvePortStates(node.id) : undefined,
        drawDynamicOverlays ? scene.hoveredPortKey : null,
        effLod !== 'full',
      )
    }
  }

  private drawStaticRegion(
    scene: FlowCanvasSceneInput,
    nodeLod: FlowNodeLod,
    edgeLod: FlowEdgeLod,
    clipMinX: number,
    clipMinY: number,
    clipMaxX: number,
    clipMaxY: number,
  ): void {
    const ctx = this.staticCtx
    if (!ctx) return
    const { dpr, viewport, theme, width, height } = this
    const isolatedNodeId = this.isolatedDragNodeId
    const isolatedEdges = this.isolatedEdgeIndexSet

    const pad = 28 / Math.max(0.1, viewport.zoom)
    const wMinX = (clipMinX - viewport.x) / viewport.zoom - pad
    const wMinY = (clipMinY - viewport.y) / viewport.zoom - pad
    const wMaxX = (clipMaxX - viewport.x) / viewport.zoom + pad
    const wMaxY = (clipMaxY - viewport.y) / viewport.zoom + pad
    this.collectVisibleItemsForRect(wMinX, wMinY, wMaxX, wMaxY)

    ctx.save()
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    const isClipped =
      clipMinX > 0 || clipMinY > 0 || clipMaxX < width || clipMaxY < height
    if (isClipped) {
      ctx.beginPath()
      ctx.rect(clipMinX, clipMinY, clipMaxX - clipMinX, clipMaxY - clipMinY)
      ctx.clip()
    }

    ctx.fillStyle = theme.canvasBg
    ctx.fillRect(clipMinX, clipMinY, clipMaxX - clipMinX, clipMaxY - clipMinY)

    drawCanvasGridPattern(
      ctx,
      viewport.x,
      viewport.y,
      viewport.zoom,
      width,
      height,
      theme,
      clipMinX,
      clipMinY,
      clipMaxX,
      clipMaxY,
    )

    ctx.translate(viewport.x, viewport.y)
    ctx.scale(viewport.zoom, viewport.zoom)

    const visEdges = this.scratchEdgeIndices
    const hasIsolatedEdges = isolatedEdges.size > 0
    const skipEdge = hasIsolatedEdges
      ? (e: CanvasEdgeVisual) =>
          e.fromId === isolatedNodeId || e.toId === isolatedNodeId
      : undefined
    const activeDash = this.animateFlow ? this.dashOffset : 0
    if (hasIsolatedEdges) {
      const filtered: number[] = []
      for (let i = 0; i < visEdges.length; i += 1) {
        const idx = visEdges[i]
        if (!isolatedEdges.has(idx)) filtered.push(idx)
      }
      drawBatchedEdges(
        ctx,
        this.builtEdges,
        filtered,
        edgeLod,
        theme,
        skipEdge,
        true,
        activeDash,
      )
    } else {
      drawBatchedEdges(
        ctx,
        this.builtEdges,
        visEdges,
        edgeLod,
        theme,
        skipEdge,
        true,
        activeDash,
      )
    }

    const visNodes = this.scratchNodeIndices
    if (nodeLod === 'skeleton') {
      const skel = this.scratchSkeletonIndices
      const promoted = this.scratchPromotedIndices
      skel.length = 0
      promoted.length = 0
      for (let i = 0; i < visNodes.length; i += 1) {
        const idx = visNodes[i]
        const node = this.builtNodes[idx]
        if (isolatedNodeId && node.id === isolatedNodeId) continue
        const effLod = resolveEffectiveNodeLod(nodeLod, {
          selected: false,
          focused: false,
          dragging: scene.draggingNodeId === node.id,
          wireAnchor:
            scene.wireAnchorNodeId === node.id ||
            scene.wireHoverNodeId === node.id,
          traceFocused: node.traceFocused,
          errorFocused: node.errorFocused,
          widthPx: node.width,
          heightPx: node.height,
          zoom: viewport.zoom,
          rootFontSizePx: this.rootFontSizePx,
          devicePixelRatio: dpr,
        })
        if (effLod === 'skeleton' && (!node.traceActive || node.traceVisited)) {
          skel.push(idx)
        } else {
          promoted.push(idx)
        }
      }
      if (skel.length > 0) {
        drawBatchedSkeletonNodes(ctx, this.builtNodes, skel, theme)
        if (scene.isConnecting) {
          for (let i = 0; i < skel.length; i += 1) {
            const node = this.builtNodes[skel[i]]
            drawNodePorts(
              ctx,
              node,
              theme,
              scene.resolvePortStates(node.id),
              null,
              true,
            )
          }
        }
      }
      for (let i = 0; i < promoted.length; i += 1) {
        const node = this.builtNodes[promoted[i]]
        const effLod = resolveEffectiveNodeLod(nodeLod, {
          selected: false,
          focused: false,
          dragging: scene.draggingNodeId === node.id,
          wireAnchor:
            scene.wireAnchorNodeId === node.id ||
            scene.wireHoverNodeId === node.id,
          traceFocused: node.traceFocused,
          errorFocused: node.errorFocused,
          widthPx: node.width,
          heightPx: node.height,
          zoom: viewport.zoom,
          rootFontSizePx: this.rootFontSizePx,
          devicePixelRatio: dpr,
        })
        this.drawNodeDirect(ctx, node, effLod, scene, false)
      }
    } else if (nodeLod === 'compact') {
      const comp = this.scratchSkeletonIndices
      const promoted = this.scratchPromotedIndices
      comp.length = 0
      promoted.length = 0
      for (let i = 0; i < visNodes.length; i += 1) {
        const idx = visNodes[i]
        const node = this.builtNodes[idx]
        if (isolatedNodeId && node.id === isolatedNodeId) continue
        const effLod = resolveEffectiveNodeLod(nodeLod, {
          selected: false,
          focused: false,
          dragging: scene.draggingNodeId === node.id,
          wireAnchor:
            scene.wireAnchorNodeId === node.id ||
            scene.wireHoverNodeId === node.id,
          traceFocused: node.traceFocused,
          errorFocused: node.errorFocused,
          widthPx: node.width,
          heightPx: node.height,
          zoom: 0,
          rootFontSizePx: this.rootFontSizePx,
          devicePixelRatio: dpr,
        })
        if (effLod === 'compact' && (!node.traceActive || node.traceVisited)) {
          comp.push(idx)
        } else {
          promoted.push(idx)
        }
      }
      if (comp.length > 0) {
        drawBatchedCompactNodes(ctx, this.builtNodes, comp, theme, true)
        if (scene.isConnecting) {
          for (let i = 0; i < comp.length; i += 1) {
            const node = this.builtNodes[comp[i]]
            drawNodePorts(
              ctx,
              node,
              theme,
              scene.resolvePortStates(node.id),
              null,
              true,
            )
          }
        }
      }
      for (let i = 0; i < promoted.length; i += 1) {
        const node = this.builtNodes[promoted[i]]
        this.drawNodeDirect(ctx, node, 'full', scene, false)
      }
    } else {
      for (let i = 0; i < visNodes.length; i += 1) {
        const idx = visNodes[i]
        const node = this.builtNodes[idx]
        if (isolatedNodeId && node.id === isolatedNodeId) continue
        this.drawNodeDirect(ctx, node, 'full', scene, false)
      }
    }

    ctx.restore()
  }

  private tryPanBlitStatic(
    scene: FlowCanvasSceneInput,
    nodeLod: FlowNodeLod,
    edgeLod: FlowEdgeLod,
  ): boolean {
    const ctx = this.staticCtx
    if (!ctx || !this.staticBufferValid || !this.lastStaticViewport) {
      return false
    }
    const { width, height } = this
    const prev = this.lastStaticViewport
    if (
      prev.zoom !== this.viewport.zoom ||
      this.lastStaticNodeLod !== nodeLod ||
      this.lastStaticEdgeLod !== edgeLod
    ) {
      this.panAnchorViewport = null
      return false
    }

    let sourceViewport = prev
    let useSlidingBacking = false
    if (
      this.panScratch &&
      this.panAnchorViewport &&
      this.panAnchorViewport.zoom === this.viewport.zoom &&
      this.panAnchorNodeLod === nodeLod &&
      this.panAnchorEdgeLod === edgeLod
    ) {
      const sDx = this.viewport.x - this.panAnchorViewport.x
      const sDy = this.viewport.y - this.panAnchorViewport.y
      const maxSlide = nodeLod === 'full' ? 96 : 160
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
    if (absDx >= width * 0.45 || absDy >= height * 0.45) {
      this.panAnchorViewport = null
      return false
    }

    if (useSlidingBacking && this.panScratch) {
      ctx.setTransform(1, 0, 0, 1, 0, 0)
      ctx.drawImage(this.panScratch.canvas, dxPx, dyPx)
    } else {
      const pixelW = this.staticCanvas.width
      const pixelH = this.staticCanvas.height
      const cleanSource =
        this.backingSynced && this.staticBacking
          ? this.staticBacking.canvas
          : this.staticCanvas
      if (
        !this.panScratch ||
        this.panScratch.canvas.width !== pixelW ||
        this.panScratch.canvas.height !== pixelH
      ) {
        this.panScratch = createOffscreenBuffer(pixelW, pixelH)
      }
      if (!this.panScratch) return false

      this.panScratch.ctx.setTransform(1, 0, 0, 1, 0, 0)
      this.panScratch.ctx.drawImage(cleanSource, 0, 0)

      ctx.setTransform(1, 0, 0, 1, 0, 0)
      ctx.drawImage(this.panScratch.canvas, dxPx, dyPx)

      this.panAnchorViewport = { ...prev }
      this.panAnchorNodeLod = nodeLod
      this.panAnchorEdgeLod = edgeLod
    }

    const seamPad = 2
    if (dxCss !== 0) {
      const stripMinX = dxCss < 0 ? Math.max(0, width + dxCss - seamPad) : 0
      const stripMaxX = dxCss < 0 ? width : Math.min(width, dxCss + seamPad)
      this.drawStaticRegion(
        scene,
        nodeLod,
        edgeLod,
        stripMinX,
        0,
        stripMaxX,
        height,
      )
    }

    if (dyCss !== 0) {
      const stripMinY = dyCss < 0 ? Math.max(0, height + dyCss - seamPad) : 0
      const stripMaxY = dyCss < 0 ? height : Math.min(height, dyCss + seamPad)
      const hMinX = dxCss > 0 ? Math.max(0, dxCss - seamPad) : 0
      const hMaxX = dxCss < 0 ? Math.min(width, width + dxCss + seamPad) : width
      if (hMaxX > hMinX) {
        this.drawStaticRegion(
          scene,
          nodeLod,
          edgeLod,
          hMinX,
          stripMinY,
          hMaxX,
          stripMaxY,
        )
      }
    }

    this.backingSynced = false
    this.prevInteractiveBox = null
    this.interactiveHasContent = false
    this.lastStaticViewport = { ...this.viewport }
    return true
  }

  private renderStaticLayer(
    scene: FlowCanvasSceneInput,
    nodeLod: FlowNodeLod,
    edgeLod: FlowEdgeLod,
  ): void {
    if (this.tryPanBlitStatic(scene, nodeLod, edgeLod)) {
      return
    }
    this.backingSynced = false
    this.panAnchorViewport = null
    this.prevInteractiveBox = null
    this.interactiveHasContent = false
    this.drawStaticRegion(
      scene,
      nodeLod,
      edgeLod,
      0,
      0,
      this.width,
      this.height,
    )
    this.lastStaticViewport = { ...this.viewport }
    this.lastStaticNodeLod = nodeLod
    this.lastStaticEdgeLod = edgeLod
    this.staticBufferValid = true
  }

  private renderInteractiveLayer(
    scene: FlowCanvasSceneInput,
    nodeLod: FlowNodeLod,
    edgeLod: FlowEdgeLod,
    vMinX: number,
    vMinY: number,
    vMaxX: number,
    vMaxY: number,
  ): void {
    const ctx = this.staticCtx
    if (!ctx) return
    const { width, height, dpr, viewport, theme } = this

    const activeEdges = this.scratchActiveEdges
    activeEdges.length = 0
    const hlNode =
      scene.hoveredNodeId ?? scene.selectedNodeId ?? scene.focusedNodeId
    const pushAdj = (nodeId: string | null) => {
      if (!nodeId) return
      const adj = this.edgeIndicesByNode.get(nodeId)
      if (!adj) return
      for (let i = 0; i < adj.length; i += 1) {
        const idx = adj[i]
        const e = this.builtEdges[idx]
        if (
          e.maxX + 16 >= vMinX &&
          e.minX - 16 <= vMaxX &&
          e.maxY + 16 >= vMinY &&
          e.minY - 16 <= vMaxY
        ) {
          if (!activeEdges.includes(idx)) activeEdges.push(idx)
        }
      }
    }
    pushAdj(scene.selectedNodeId)
    if (hlNode && hlNode !== scene.selectedNodeId) pushAdj(hlNode)
    if (this.isolatedEdgeIndexSet.size > 0) {
      for (const idx of this.isolatedEdgeIndexSet) {
        if (!activeEdges.includes(idx)) activeEdges.push(idx)
      }
    }
    if (scene.hoveredEdgeId || scene.selectedEdgeId) {
      for (let i = 0; i < this.builtEdges.length; i += 1) {
        const e = this.builtEdges[i]
        if (e.id === scene.hoveredEdgeId || e.id === scene.selectedEdgeId) {
          if (!activeEdges.includes(i)) activeEdges.push(i)
        }
      }
    }

    const dragNodeId = this.isolatedDragNodeId
    const hasNodesToOverlay =
      dragNodeId !== null ||
      scene.selectedNodeId !== null ||
      scene.hoveredNodeId !== null ||
      scene.focusedNodeId !== null ||
      (scene.isConnecting && scene.wireHoverNodeId !== null) ||
      scene.hoveredPortKey !== null
    const hasContent =
      activeEdges.length > 0 || scene.draftWire !== null || hasNodesToOverlay

    if (!hasContent && !this.interactiveHasContent) {
      return
    }

    let nextBox: ScreenBox | null = null
    if (hasContent) {
      let bMinX = Number.POSITIVE_INFINITY
      let bMinY = Number.POSITIVE_INFINITY
      let bMaxX = Number.NEGATIVE_INFINITY
      let bMaxY = Number.NEGATIVE_INFINITY
      const includeWorldRect = (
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
        if (sx0 < bMinX) bMinX = sx0
        if (sy0 < bMinY) bMinY = sy0
        if (sx1 > bMaxX) bMaxX = sx1
        if (sy1 > bMaxY) bMaxY = sy1
      }

      const edgePadPx = Math.ceil(Math.max(18, 12 * viewport.zoom + 8))
      for (let i = 0; i < activeEdges.length; i += 1) {
        const e = this.builtEdges[activeEdges[i]]
        includeWorldRect(e.minX, e.minY, e.maxX, e.maxY, edgePadPx)
      }
      const nodePadPx = Math.ceil(Math.max(36, 18 * viewport.zoom + 16))
      const overlayNodeIds = [
        dragNodeId,
        scene.selectedNodeId,
        scene.hoveredNodeId,
        scene.focusedNodeId,
        scene.wireHoverNodeId,
      ]
      for (let i = 0; i < overlayNodeIds.length; i += 1) {
        const id = overlayNodeIds[i]
        if (!id) continue
        const idx = this.builtNodeIndexById.get(id)
        if (idx === undefined) continue
        const n = this.builtNodes[idx]
        includeWorldRect(n.x, n.y, n.x + n.width, n.y + n.height, nodePadPx)
      }
      if (scene.draftWire) {
        const dw = scene.draftWire
        const cpSpan = Math.max(
          48,
          Math.min(180, Math.abs(dw.toX - dw.fromX) * 0.45),
        )
        includeWorldRect(
          Math.min(dw.fromX, dw.toX) - cpSpan,
          Math.min(dw.fromY, dw.toY) - 60,
          Math.max(dw.fromX, dw.toX) + cpSpan,
          Math.max(dw.fromY, dw.toY) + 60,
          64,
        )
      }
      if (Number.isFinite(bMinX)) {
        nextBox = {
          minX: Math.max(0, Math.floor(bMinX)),
          minY: Math.max(0, Math.floor(bMinY)),
          maxX: Math.min(width, Math.ceil(bMaxX)),
          maxY: Math.min(height, Math.ceil(bMaxY)),
        }
      }
    }

    if (hasContent && !this.backingSynced) {
      const back = this.ensureStaticBacking()
      if (back) {
        back.ctx.setTransform(1, 0, 0, 1, 0, 0)
        back.ctx.drawImage(this.staticCanvas, 0, 0)
        this.backingSynced = true
      }
    } else if (this.backingSynced && this.staticBacking) {
      ctx.setTransform(1, 0, 0, 1, 0, 0)
      if (this.prevInteractiveBox) {
        const p = this.prevInteractiveBox
        const sx = Math.max(0, Math.floor(p.minX * dpr))
        const sy = Math.max(0, Math.floor(p.minY * dpr))
        const sw = Math.min(
          this.staticCanvas.width - sx,
          Math.ceil((p.maxX - p.minX) * dpr) + 1,
        )
        const sh = Math.min(
          this.staticCanvas.height - sy,
          Math.ceil((p.maxY - p.minY) * dpr) + 1,
        )
        if (sw > 0 && sh > 0) {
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
        ctx.drawImage(this.staticBacking.canvas, 0, 0)
      }
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)

    this.prevInteractiveBox = nextBox
    this.interactiveHasContent = hasContent
    if (!hasContent) return

    ctx.save()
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

    const activeDash = this.animateFlow ? this.dashOffset : 0
    for (let i = 0; i < activeEdges.length; i += 1) {
      drawSingleEdge(
        ctx,
        this.builtEdges[activeEdges[i]],
        edgeLod,
        theme,
        true,
        activeDash,
      )
    }

    const overlayIds: string[] = []
    const pushOverlay = (id: string | null) => {
      if (!id || id === dragNodeId || overlayIds.includes(id)) return
      overlayIds.push(id)
    }
    pushOverlay(scene.selectedNodeId)
    pushOverlay(scene.focusedNodeId)

    const isElevatedId = (id: string) =>
      id === dragNodeId ||
      id === scene.selectedNodeId ||
      id === scene.focusedNodeId

    const hoveredStaticIdx =
      scene.hoveredNodeId && !isElevatedId(scene.hoveredNodeId)
        ? (this.builtNodeIndexById.get(scene.hoveredNodeId) ?? -1)
        : -1

    if (activeEdges.length > 0 || hoveredStaticIdx !== -1) {
      const occList = this.scratchOccludingNodes
      const occSet = this.scratchOccludingSet
      const qBuf = this.scratchQueryNodes
      occList.length = 0
      occSet.clear()

      const addOccludingIndex = (idx: number) => {
        if (occSet.has(idx)) return
        const n = this.builtNodes[idx]
        if (!n || isElevatedId(n.id)) return
        if (
          n.x + n.width + 16 < vMinX ||
          n.x - 16 > vMaxX ||
          n.y + n.height + 16 < vMinY ||
          n.y - 16 > vMaxY
        ) {
          return
        }
        occSet.add(idx)
        occList.push(idx)
      }

      if (hoveredStaticIdx !== -1) {
        addOccludingIndex(hoveredStaticIdx)
      }

      for (let i = 0; i < activeEdges.length; i += 1) {
        const e = this.builtEdges[activeEdges[i]]
        const fromIdx = this.builtNodeIndexById.get(e.fromId)
        if (fromIdx !== undefined) addOccludingIndex(fromIdx)
        const toIdx = this.builtNodeIndexById.get(e.toId)
        if (toIdx !== undefined) addOccludingIndex(toIdx)

        qBuf.length = 0
        this.nodeGrid.queryRect(
          e.minX - 16,
          e.minY - 16,
          e.maxX + 16,
          e.maxY + 16,
          qBuf,
        )
        for (let j = 0; j < qBuf.length; j += 1) {
          const idx = qBuf[j]
          const n = this.builtNodes[idx]
          if (
            n.x + n.width + 10 >= e.minX &&
            n.x - 10 <= e.maxX &&
            n.y + n.height + 10 >= e.minY &&
            n.y - 10 <= e.maxY
          ) {
            addOccludingIndex(idx)
          }
        }
      }

      if (occList.length > 0) {
        for (let i = 0; i < occList.length; i += 1) {
          const baseIdx = occList[i]
          const bn = this.builtNodes[baseIdx]
          const pad = baseIdx === hoveredStaticIdx ? 28 : 10
          qBuf.length = 0
          this.nodeGrid.queryRect(
            bn.x - pad,
            bn.y - pad,
            bn.x + bn.width + pad,
            bn.y + bn.height + pad,
            qBuf,
          )
          for (let j = 0; j < qBuf.length; j += 1) {
            const candIdx = qBuf[j]
            if (candIdx <= baseIdx) continue
            const cn = this.builtNodes[candIdx]
            if (
              cn.x + cn.width + pad >= bn.x &&
              cn.x - pad <= bn.x + bn.width &&
              cn.y + cn.height + pad >= bn.y &&
              cn.y - pad <= bn.y + bn.height
            ) {
              addOccludingIndex(candIdx)
            }
          }
        }
      }

      if (occList.length > 1) {
        occList.sort((a, b) => a - b)
      }

      for (let i = 0; i < occList.length; i += 1) {
        const idx = occList[i]
        const node = this.builtNodes[idx]
        const isHovered = idx === hoveredStaticIdx
        const effLod =
          nodeLod === 'full'
            ? 'full'
            : resolveEffectiveNodeLod(nodeLod, {
                selected: false,
                focused: false,
                dragging: false,
                wireAnchor:
                  scene.wireAnchorNodeId === node.id ||
                  scene.wireHoverNodeId === node.id,
                traceFocused: node.traceFocused,
                errorFocused: node.errorFocused,
                widthPx: node.width,
                heightPx: node.height,
                zoom: nodeLod === 'skeleton' ? viewport.zoom : 0,
                rootFontSizePx: this.rootFontSizePx,
                devicePixelRatio: dpr,
              })
        drawNodeBody(
          ctx,
          node,
          effLod,
          theme,
          isHovered && effLod === 'full',
          node.x,
          node.y,
          true,
          true,
          isHovered,
        )
        if (effLod === 'full' || scene.isConnecting) {
          drawNodePorts(
            ctx,
            node,
            theme,
            scene.isConnecting ? scene.resolvePortStates(node.id) : undefined,
            scene.hoveredPortKey,
            effLod !== 'full',
          )
        }
      }
    }

    for (let i = 0; i < overlayIds.length; i += 1) {
      const id = overlayIds[i]
      const idx = this.builtNodeIndexById.get(id)
      if (idx === undefined) continue
      const node = this.builtNodes[idx]
      if (
        node.x + node.width + 16 < vMinX ||
        node.x - 16 > vMaxX ||
        node.y + node.height + 16 < vMinY ||
        node.y - 16 > vMaxY
      ) {
        continue
      }
      const effLod =
        nodeLod === 'full'
          ? 'full'
          : resolveEffectiveNodeLod(nodeLod, {
              selected: node.selected,
              focused: node.focused,
              dragging: false,
              wireAnchor:
                scene.wireAnchorNodeId === node.id ||
                scene.wireHoverNodeId === node.id,
              traceFocused: node.traceFocused,
              errorFocused: node.errorFocused,
              widthPx: node.width,
              heightPx: node.height,
              zoom: nodeLod === 'skeleton' ? viewport.zoom : 0,
              rootFontSizePx: this.rootFontSizePx,
              devicePixelRatio: dpr,
            })
      drawNodeBody(
        ctx,
        node,
        effLod,
        theme,
        effLod === 'full',
        node.x,
        node.y,
        true,
        true,
        true,
      )
      if (effLod === 'full' || scene.isConnecting) {
        drawNodePorts(
          ctx,
          node,
          theme,
          scene.isConnecting ? scene.resolvePortStates(node.id) : undefined,
          scene.hoveredPortKey,
          effLod !== 'full',
        )
      }
    }

    if (dragNodeId) {
      const idx = this.builtNodeIndexById.get(dragNodeId)
      if (idx !== undefined) {
        const node = this.builtNodes[idx]
        drawNodeBody(
          ctx,
          node,
          'full',
          theme,
          true,
          node.x,
          node.y,
          true,
          true,
          true,
          true,
        )
        drawNodePorts(
          ctx,
          node,
          theme,
          scene.isConnecting ? scene.resolvePortStates(node.id) : undefined,
          scene.hoveredPortKey,
          false,
        )
      }
    }

    if (scene.isConnecting && scene.wireHoverNodeId) {
      const idx = this.builtNodeIndexById.get(scene.wireHoverNodeId)
      if (idx !== undefined) {
        const node = this.builtNodes[idx]
        drawNodePorts(
          ctx,
          node,
          theme,
          scene.resolvePortStates(node.id),
          scene.hoveredPortKey,
          false,
        )
      }
    } else if (scene.hoveredPortKey) {
      const sep = scene.hoveredPortKey.indexOf(':')
      const nodeId = sep > 0 ? scene.hoveredPortKey.slice(0, sep) : ''
      if (nodeId && nodeId !== scene.hoveredNodeId && !isElevatedId(nodeId)) {
        const idx = this.builtNodeIndexById.get(nodeId)
        if (idx !== undefined) {
          drawNodePorts(
            ctx,
            this.builtNodes[idx],
            theme,
            undefined,
            scene.hoveredPortKey,
            false,
          )
        }
      }
    }

    if (scene.draftWire) {
      drawDraftWire(ctx, scene.draftWire, theme)
    }

    ctx.restore()
  }

  renderNow(): void {
    if ((!this.staticDirty && !this.interactiveDirty) || !this.scene) return
    const scene = this.scene
    this.syncScene()
    if (!this.staticCtx) {
      this.staticDirty = false
      this.interactiveDirty = false
      return
    }

    const { width, height, viewport } = this
    const { nodeLod, edgeLod } = this.getLod()
    const pad = 32 / Math.max(0.1, viewport.zoom)
    const vMinX = -viewport.x / viewport.zoom - pad
    const vMinY = -viewport.y / viewport.zoom - pad
    const vMaxX = (width - viewport.x) / viewport.zoom + pad
    const vMaxY = (height - viewport.y) / viewport.zoom + pad

    if (this.staticDirty) {
      this.staticDirty = false
      this.renderStaticLayer(scene, nodeLod, edgeLod)
    }

    if (this.interactiveDirty) {
      this.interactiveDirty = false
      this.renderInteractiveLayer(
        scene,
        nodeLod,
        edgeLod,
        vMinX,
        vMinY,
        vMaxX,
        vMaxY,
      )
    }
  }

  hitTest(canvasPoint: Point, canEdit: boolean): CanvasHitResult {
    if (this.sceneDirty || this.stateDirty) this.syncScene()
    const portRadius = 11 / Math.max(0.5, this.viewport.zoom)
    const portRadiusSq = portRadius * portRadius

    const candidateNodes = this.scratchHitIndices
    this.nodeGrid.queryPoint(
      canvasPoint.x,
      canvasPoint.y,
      portRadius + 4,
      candidateNodes,
    )
    if (candidateNodes.length > 1) {
      candidateNodes.sort((a, b) => a - b)
    }

    const scene = this.scene
    const dragId = this.isolatedDragNodeId
    const focusedId = scene?.focusedNodeId ?? null
    const selectedId = scene?.selectedNodeId ?? null

    const testOrder = this.scratchQueryNodes
    testOrder.length = 0
    const pushElevated = (id: string | null) => {
      if (!id) return
      const idx = this.builtNodeIndexById.get(id)
      if (idx === undefined || testOrder.includes(idx)) return
      testOrder.push(idx)
    }
    pushElevated(dragId)
    pushElevated(focusedId)
    pushElevated(selectedId)
    for (let k = candidateNodes.length - 1; k >= 0; k -= 1) {
      const idx = candidateNodes[k]
      if (!testOrder.includes(idx)) {
        testOrder.push(idx)
      }
    }

    for (let k = 0; k < testOrder.length; k += 1) {
      const node = this.builtNodes[testOrder[k]]
      if (
        canvasPoint.x < node.x - portRadius ||
        canvasPoint.x > node.x + node.width + portRadius ||
        canvasPoint.y < node.y - portRadius ||
        canvasPoint.y > node.y + node.height + portRadius
      ) {
        continue
      }

      if (canEdit) {
        let bestPort: {
          port: NodePort
          distSq: number
          x: number
          y: number
        } | null = null
        for (let j = 0; j < node.ports.length; j += 1) {
          const p = node.ports[j]
          const px = p.side === 'in' ? node.x : node.x + node.width
          const py = node.y + p.offsetY
          const dx = canvasPoint.x - px
          const dy = canvasPoint.y - py
          const d2 = dx * dx + dy * dy
          if (d2 <= portRadiusSq && (!bestPort || d2 < bestPort.distSq)) {
            bestPort = { port: p, distSq: d2, x: px, y: py }
          }
        }
        if (bestPort) {
          return {
            kind: 'port',
            nodeId: node.id,
            port: bestPort.port,
            snapCanvas: { x: bestPort.x, y: bestPort.y },
          }
        }
      }

      if (
        canvasPoint.x >= node.x &&
        canvasPoint.x <= node.x + node.width &&
        canvasPoint.y >= node.y &&
        canvasPoint.y <= node.y + node.height
      ) {
        if (
          node.isMapList &&
          node.canOpenMap &&
          canvasPoint.x >= node.x + node.width - 36 &&
          canvasPoint.y <= node.y + 38
        ) {
          return { kind: 'map_open', nodeId: node.id }
        }
        if (canEdit) {
          for (let j = 0; j < node.inPorts.length; j += 1) {
            const p = node.inPorts[j]
            if (!p.editable) continue
            const py = node.y + p.offsetY
            if (
              canvasPoint.x >= node.x + 12 &&
              canvasPoint.x <= node.x + 120 &&
              Math.abs(canvasPoint.y - py) <= 12
            ) {
              return { kind: 'editable_port', nodeId: node.id, port: p }
            }
          }
        }
        return { kind: 'node', nodeId: node.id }
      }
    }

    const edgeHitRadius = 10 / Math.max(0.5, this.viewport.zoom)
    const edgeHitRadiusSq = edgeHitRadius * edgeHitRadius
    const candidateEdges = this.scratchHitIndices
    this.edgeGrid.queryPoint(
      canvasPoint.x,
      canvasPoint.y,
      edgeHitRadius + 2,
      candidateEdges,
    )

    let bestEdge: { edge: CanvasEdgeVisual; distSq: number } | null = null
    for (let k = candidateEdges.length - 1; k >= 0; k -= 1) {
      const edge = this.builtEdges[candidateEdges[k]]
      if (
        canvasPoint.x < edge.minX - edgeHitRadius ||
        canvasPoint.x > edge.maxX + edgeHitRadius ||
        canvasPoint.y < edge.minY - edgeHitRadius ||
        canvasPoint.y > edge.maxY + edgeHitRadius
      ) {
        continue
      }
      const d2 = pointToEdgeDistSq(canvasPoint.x, canvasPoint.y, edge)
      if (d2 <= edgeHitRadiusSq && (!bestEdge || d2 < bestEdge.distSq)) {
        bestEdge = { edge, distSq: d2 }
      }
    }
    if (bestEdge) {
      return { kind: 'edge', edge: bestEdge.edge }
    }

    return { kind: 'empty' }
  }

  findPortSnapAt(
    side: 'in' | 'out',
    canvasPoint: Point,
  ): { nodeId: string; portId: string; snapCanvas: Point } | null {
    if (this.sceneDirty || this.stateDirty) this.syncScene()
    const radius = 26 / Math.max(0.5, this.viewport.zoom)
    const radiusSq = radius * radius
    const candidateNodes = this.scratchHitIndices
    this.nodeGrid.queryPoint(
      canvasPoint.x,
      canvasPoint.y,
      radius + 4,
      candidateNodes,
    )

    let best: {
      nodeId: string
      portId: string
      snapCanvas: Point
      distSq: number
    } | null = null
    for (let k = 0; k < candidateNodes.length; k += 1) {
      const node = this.builtNodes[candidateNodes[k]]
      const px = side === 'in' ? node.x : node.x + node.width
      if (Math.abs(canvasPoint.x - px) > radius) continue
      if (
        canvasPoint.y < node.y - radius ||
        canvasPoint.y > node.y + node.height + radius
      ) {
        continue
      }
      for (let j = 0; j < node.ports.length; j += 1) {
        const port = node.ports[j]
        if (port.side !== side) continue
        const py = node.y + port.offsetY
        const dx = canvasPoint.x - px
        const dy = canvasPoint.y - py
        const d2 = dx * dx + dy * dy
        if (d2 <= radiusSq && (!best || d2 < best.distSq)) {
          best = {
            nodeId: node.id,
            portId: port.id,
            snapCanvas: { x: px, y: py },
            distSq: d2,
          }
        }
      }
    }
    return best
      ? {
          nodeId: best.nodeId,
          portId: best.portId,
          snapCanvas: best.snapCanvas,
        }
      : null
  }

  destroy(): void {
    if (this.rafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this.rafId)
      this.rafId = null
    }
    this.stopAnimationLoop()
    if (this.hostEl && engineBySurface.get(this.hostEl) === this) {
      engineBySurface.delete(this.hostEl)
    }
    this.panScratch = null
    this.staticBacking = null
    this.backingSynced = false
    this.panAnchorViewport = null
    this.builtNodes = []
    this.builtNodeIndexById.clear()
    this.builtEdges = []
    this.edgeIndicesByNode.clear()
    this.nodeGrid.clear()
    this.edgeGrid.clear()
    this.scene = null
  }
}
