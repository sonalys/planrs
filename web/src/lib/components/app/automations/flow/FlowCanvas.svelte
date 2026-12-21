<script lang="ts">
  import '@/styles/automations.css'
  import '@/styles/automation-flow.css'
  import { flushSync, onDestroy, onMount, tick, untrack } from 'svelte'
  import type { PluginCatalog } from '@/lib/api/plugins'
  import { announceStatus } from '@/lib/app/core/notices.svelte'
  import type {
    AwarenessFlowPointer,
    AwarenessFlowSelection,
    AwarenessFlowView,
  } from '@/lib/collab/awareness'
  import Chip from '@/lib/components/common/Chip.svelte'
  import Icon from '@/lib/components/common/Icon.svelte'
  import MemberAvatar from '@/lib/components/common/MemberAvatar.svelte'
  import {
    type DslType,
    formatTraceDuration,
  } from '@/lib/models/automations/automations'
  import type { ExpressionValues } from '@/lib/models/automations/expressionValues'
  import {
    type AddableNodeKind,
    type ConditionOperator,
    canConnectPorts,
    canOpenMapList,
    compactTypeLabel,
    compareNodeIds,
    type DataPill,
    type DroppableStep,
    droppableStepsForPort,
    type FlowGraph,
    type FlowPaletteGroup,
    type FlowProblem,
    type FlowTraceOverlay,
    findLoopStartNode,
    flowTypeLabel,
    type InsertableStep,
    insertableStepsBetween,
    isLoopContainerNode,
    isNodeInScope,
    isReferenceWriteGate,
    MAX_FLOW_NODES,
    mapAncestorIds,
    type NodePort,
    type NodePosition,
    type PortKind,
    resolveLoopItemType,
    resolveMapListOutputType,
    resolvePortOutputType,
    type SlotValue,
    type TransformConfig,
    type TriggerEvent,
    type ValuePortCreateOption,
    type ValueRef,
  } from '@/lib/models/automations/flowGraph'
  import {
    cubicBezierPath,
    type FlowEdgeLod,
    type FlowLayout,
    type FlowNodeLod,
    resolveFlowLod,
    snapToFlowGrid,
    VALUE_NODE_HEIGHT,
    VALUE_NODE_WIDTH,
  } from '@/lib/models/automations/flowLayout'
  import {
    followViewport,
    type Point,
    type Rect,
    revealViewport,
    toCanvasPoint,
    type Viewport,
    viewOf,
  } from '@/lib/models/canvas/canvas'
  import type { CanvasDraftWireVisual } from './flowCanvasDraw'
  import {
    FlowCanvasEngine,
    MAX_ANIMATED_WIRE_EDGES,
  } from './flowCanvasEngine'
  import {
    bridgeStepsBetween,
    computeEnsureNodeVisibleViewport,
    createFlowCanvasGestures,
    type FlowNodeDragState,
    type FlowPendingConnect,
    type FlowWireDragState,
    findSpatialNeighbor,
  } from './flowCanvasGestures'
  import {
    edgeEndLabel,
    isDeletableNode,
    mapScopeBreadcrumbLabel,
    nodeTitle,
  } from './flowCanvasPresentation'
  import type {
    FlowPortVisualState,
    FlowRemoteSelector,
  } from './flowCardTypes'
  import FlowIcon from './FlowIcon.svelte'
  import FlowNodePalette, {
    buildPaletteOptions,
    type FlowPaletteOption,
  } from './FlowNodePalette.svelte'
  import FlowToolbar, {
    type ToolbarPaletteMode,
    toolbarPaletteGroupsFor,
  } from './FlowToolbar.svelte'
  import FlowValuePickerPopover, {
    type FlowAnchorBox,
    type FlowValuePickerState,
  } from './FlowValuePickerPopover.svelte'

  interface PaletteTarget {
    parentLoopId?: string
    afterNodeId?: string
    filterGroups?: readonly FlowPaletteGroup[]
    filterKinds?: readonly AddableNodeKind[]
  }

  interface EdgeOverlayItem {
    id: string
    kind: PortKind
    fromId: string
    fromPortId: string
    toId: string
    toPortId: string
    midX: number
    midY: number
    tooltipPlacement: 'above' | 'below'
    label?: string
    valueTypeName?: string
    error: boolean
    errorFocused: boolean
    insertAriaLabel: string
    disconnectAriaLabel: string
  }

  interface Props {
    graph: FlowGraph
    flowName?: string
    layout: FlowLayout
    values: ExpressionValues
    catalog: PluginCatalog | null
    problemsByNode: Readonly<Record<string, FlowProblem[]>>
    errorNodeIds?: ReadonlySet<string>
    errorEdgeIds?: ReadonlySet<string>
    focusedErrorNodeIds?: ReadonlySet<string>
    focusedErrorEdgeIds?: ReadonlySet<string>
    collisionNodeIds: ReadonlySet<string>
    selectedNodeId: string | null

    mapStack?: readonly string[]
    canEdit: boolean
    expanded?: boolean
    canUndo?: boolean
    canRedo?: boolean
    isMacPlatform?: boolean

    remotePointers?: readonly AwarenessFlowPointer[]
    remoteSelections?: readonly AwarenessFlowSelection[]
    remoteViews?: readonly AwarenessFlowView[]
    followed?: AwarenessFlowView | null

    traceOverlay?: FlowTraceOverlay | null
    traceFocusedNodeId?: string | null
    onselect: (nodeId: string | null) => void

    oneditnode?: (nodeId: string) => void
    onopenmap?: (mapNodeId: string) => void
    onclosemap?: () => void
    onjumptoscope?: (depth: number) => void
    onaddstep: (
      target: {
        parentLoopId?: string
        afterNodeId?: string
        pos?: NodePosition
        ref?: ValueRef
        value?: SlotValue
        transformConfig?: TransformConfig
        connectGate?: boolean
        pluginInstallationId?: string
        functionName?: string
        triggerName?: string
        events?: TriggerEvent[]
      },
      kind: AddableNodeKind,
    ) => void
    oncreatedropnode?: (
      anchorNodeId: string,
      anchorPortId: string,
      direction: 'out' | 'in',
      step: DroppableStep,
      dropPos: NodePosition,
    ) => void
    onspawnvalueforport?: (
      targetNodeId: string,
      targetPortId: string,
      ref: ValueRef,
      dropPos?: NodePosition,
    ) => boolean | undefined
    onspawnconstantforport?: (
      targetNodeId: string,
      targetPortId: string,
      slotValue: SlotValue,
      recordType?: DslType,
      dropPos?: NodePosition,
    ) => boolean | undefined
    oninsertstep: (edgeId: string, step: InsertableStep) => void
    oninsertbridge?: (
      fromNodeId: string,
      fromPortId: string,
      toNodeId: string,
      toPortId: string,
      operator: ConditionOperator,
    ) => void
    onconnectports: (
      fromNodeId: string,
      fromPortId: string,
      toNodeId: string,
      toPortId: string,
    ) => void
    ondisconnectedge: (edgeId: string) => void
    onremovenode: (nodeId: string) => void
    onmovenode: (nodeId: string, pos: NodePosition) => void
    onmovenodestart?: (nodeId: string) => void
    onmovenodeend?: (nodeId: string) => void
    onrenameport?: (nodeId: string, portId: string, name: string) => void
    ontidy: () => void
    ontoggleexpanded?: () => void
    onundo?: () => void
    onredo?: () => void
    onpointer?: (point: { x: number; y: number } | null) => void
    onview?: (view: { x: number; y: number; zoom: number } | null) => void
    onstopfollow?: () => void
  }

  let {
    graph,
    flowName,
    layout,
    values,
    catalog,
    problemsByNode,
    errorNodeIds = new Set(),
    errorEdgeIds = new Set(),
    focusedErrorNodeIds = new Set(),
    focusedErrorEdgeIds = new Set(),
    collisionNodeIds,
    selectedNodeId,
    mapStack = [],
    canEdit,
    expanded = false,
    canUndo = false,
    canRedo = false,
    isMacPlatform = false,
    remotePointers = [],
    remoteSelections = [],
    remoteViews = [],
    followed = null,
    traceOverlay = null,
    traceFocusedNodeId = null,
    onselect,
    oneditnode,
    onopenmap,
    onclosemap,
    onjumptoscope,
    onaddstep,
    oncreatedropnode,
    onspawnvalueforport,
    onspawnconstantforport,
    oninsertstep,
    oninsertbridge,
    onconnectports,
    ondisconnectedge,
    onremovenode,
    onmovenode,
    onmovenodestart,
    onmovenodeend,
    onrenameport,
    ontidy,
    ontoggleexpanded,
    onundo,
    onredo,
    onpointer,
    onview,
    onstopfollow,
  }: Props = $props()

  function readRootFontSizePx(): number {
    if (
      typeof document === 'undefined' ||
      typeof getComputedStyle !== 'function'
    ) {
      return 16
    }
    const parsed = Number.parseFloat(
      getComputedStyle(document.documentElement).fontSize,
    )
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 16
  }

  function readDevicePixelRatio(): number {
    if (typeof window === 'undefined') return 1
    const dpr = window.devicePixelRatio
    return Number.isFinite(dpr) && dpr > 0 ? dpr : 1
  }

  let shellEl = $state<HTMLDivElement | null>(null)
  let surface = $state<HTMLDivElement | null>(null)
  let mainCanvasEl = $state<HTMLCanvasElement | null>(null)
  let toolbarRef = $state<FlowToolbar | null>(null)
  let engine = $state.raw<FlowCanvasEngine | null>(null)

  let surfaceSize = $state({ width: 960, height: 560 })
  let hasMeasuredSurfaceSize = false
  let rootFontSizePx = $state(readRootFontSizePx())
  let devicePixelRatio = $state(readDevicePixelRatio())
  let viewport = $state<Viewport>({ x: 32, y: 40, zoom: 1 })
  let cursorStyle = $state<string>('default')

  const ZOOM_SETTLE_MS = 150
  let zoomActive = $state(false)
  let zoomSettleTimer: ReturnType<typeof setTimeout> | null = null
  let destroyed = false

  function syncViewportToEngine(next: Viewport, active: boolean): void {
    engine?.setViewport(next, active)
    surface?.dispatchEvent(new Event('flowviewportchange'))
  }

  function clearZoomActivity(): void {
    if (zoomSettleTimer !== null) {
      clearTimeout(zoomSettleTimer)
      zoomSettleTimer = null
    }
    if (zoomActive) {
      zoomActive = false
      syncViewportToEngine(viewport, false)
    }
  }

  function markZoomActivity(): void {
    if (destroyed) return
    if (typeof document !== 'undefined' && document.hidden) {
      clearZoomActivity()
      return
    }
    if (!zoomActive) zoomActive = true
    if (zoomSettleTimer !== null) clearTimeout(zoomSettleTimer)
    zoomSettleTimer = setTimeout(() => {
      zoomSettleTimer = null
      if (destroyed) return
      zoomActive = false
      syncViewportToEngine(viewport, false)
    }, ZOOM_SETTLE_MS)
  }

  let lastLod: { nodeLod: FlowNodeLod; edgeLod: FlowEdgeLod } | undefined
  const lodState = $derived.by(() => {
    const next = resolveFlowLod(
      {
        zoom: viewport.zoom,
        rootFontSizePx,
        devicePixelRatio,
      },
      lastLod,
      zoomActive,
    )
    lastLod = { nodeLod: next.nodeLod, edgeLod: next.edgeLod }
    return next
  })
  const baseNodeLod = $derived(lodState.nodeLod)
  const baseEdgeLod = $derived(lodState.edgeLod)

  let hasInitialFit = false
  let viewportAutoFitted = true
  const scopeViewports = new Map<
    string,
    { viewport: Viewport; autoFitted: boolean }
  >()
  let heroStageActive = $state(false)
  let scopeTransitioning = $state(false)
  let transitionGen = 0

  const activeScopeId = $derived<string | null>(
    mapStack.length > 0 ? (mapStack[mapStack.length - 1] ?? null) : null,
  )
  const inMapScope = $derived(activeScopeId !== null)
  const activeMapNode = $derived(
    activeScopeId ? (graph.nodes[activeScopeId] ?? null) : null,
  )
  const activeScopeTypePill = $derived.by(() => {
    if (!isLoopContainerNode(activeMapNode)) return null
    const inItem = resolveLoopItemType(
      activeMapNode,
      graph,
      values,
      catalog,
    ) ?? {
      type: 'any' as const,
    }
    const outList = resolveMapListOutputType(
      activeMapNode,
      graph,
      values,
      catalog,
    )
    const inLabel = compactTypeLabel({ type: 'list', item: inItem })
    const outLabel = compactTypeLabel(outList)
    return `${inLabel} → ${outLabel}`
  })
  const activeScopeTypeTitle = $derived.by(() => {
    if (!isLoopContainerNode(activeMapNode)) return null
    const inItem = resolveLoopItemType(
      activeMapNode,
      graph,
      values,
      catalog,
    ) ?? {
      type: 'any' as const,
    }
    const outList = resolveMapListOutputType(
      activeMapNode,
      graph,
      values,
      catalog,
    )
    return activeMapNode.kind === 'filter_list'
      ? `Filters ${flowTypeLabel({ type: 'list', item: inItem })}`
      : `Maps ${flowTypeLabel({ type: 'list', item: inItem })} to ${flowTypeLabel(outList)}`
  })

  const activeScopeTrace = $derived.by(() => {
    if (!inMapScope || !activeScopeId || !traceOverlay) return null
    const status = traceOverlay.statusByNodeId.get(activeScopeId) ?? null
    const durationUs = traceOverlay.durationByNodeId.get(activeScopeId) ?? null
    const visited = traceOverlay.visitedNodeIds.has(activeScopeId)
    return {
      status: status ?? (visited ? 'ok' : 'unvisited'),
      durationUs,
    } as const
  })

  let spaceHeld = $state(false)
  let panning = $state(false)
  let wireMotionPaused = $state(false)
  let prefersReducedMotion = $state(false)

  $effect(() => {
    if (
      typeof window === 'undefined' ||
      typeof window.matchMedia !== 'function'
    )
      return
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)')
    prefersReducedMotion = mq.matches
    const onChange = (event: MediaQueryListEvent) => {
      prefersReducedMotion = event.matches
    }
    mq.addEventListener('change', onChange)
    return () => mq.removeEventListener('change', onChange)
  })

  let draggingNode = $state<FlowNodeDragState | null>(null)
  let wireDrag = $state<FlowWireDragState | null>(null)
  let pendingConnect = $state<FlowPendingConnect | null>(null)

  let wireNotice = $state<string | null>(null)
  let wireNoticeTimer: ReturnType<typeof setTimeout> | null = null

  let hoveredNodeId = $state<string | null>(null)
  let hoveredPortKey = $state<string | null>(null)
  let hoveredEdgeId = $state<string | null>(null)
  let selectedEdgeId = $state<string | null>(null)
  let focusedEdgeId = $state<string | null>(null)
  let edgeLeaveTimer: ReturnType<typeof setTimeout> | null = null
  let focusedNodeId = $state<string | null>(null)
  let keyboardEdgeActions = $state(false)
  let editingPort = $state<{
    nodeId: string
    port: NodePort
    initialLabel: string
    value: string
  } | null>(null)

  let lastNodeClick: { id: string; at: number } | null = null
  let suppressNextEmptyClick = false

  let lastSelectedId = untrack(() => selectedNodeId)
  let lastNodeCount = untrack(() => Object.keys(graph.nodes).length)
  let preInspectorViewport: Viewport | null = null
  let valuePicker = $state<FlowValuePickerState | null>(null)
  let valuePickerTriggerEl: HTMLElement | null = null
  let paletteOpen = $state(false)
  let paletteOpenedByKey = $state<string | null>(null)
  let paletteTarget = $state<PaletteTarget | null>(null)
  let paletteSpliceEdgeId = $state<string | null>(null)
  let paletteBridge = $state<{
    fromNodeId: string
    fromPortId: string
    toNodeId: string
    toPortId: string
    steps: readonly InsertableStep[]
  } | null>(null)
  let paletteDrop = $state<{
    direction: 'out' | 'in'
    anchorNodeId: string
    anchorPortId: string
    portKind: PortKind
    portValueTypeName?: string
    anchorCanvas: Point
    dropCanvas: Point
  } | null>(null)
  let paletteAnchor = $state<FlowAnchorBox | null>(null)
  let paletteTriggerEl: HTMLElement | null = null

  const isFormula = $derived(graph.mode === 'formula')
  const atNodeLimit = $derived(
    Object.keys(graph.nodes).length >= MAX_FLOW_NODES,
  )

  function cancelEdgeLeaveTimer(): void {
    if (edgeLeaveTimer !== null) {
      clearTimeout(edgeLeaveTimer)
      edgeLeaveTimer = null
    }
  }

  function scheduleEdgeHoverClear(edgeId: string): void {
    cancelEdgeLeaveTimer()
    edgeLeaveTimer = setTimeout(() => {
      edgeLeaveTimer = null
      if (hoveredEdgeId === edgeId) {
        hoveredEdgeId = null
        engine?.setHoverFast(hoveredNodeId, null, hoveredPortKey)
      }
    }, 120)
  }

  function showWireNotice(message: string): void {
    wireNotice = message
    announceStatus(message)
    if (wireNoticeTimer) clearTimeout(wireNoticeTimer)
    wireNoticeTimer = setTimeout(() => {
      wireNotice = null
    }, 4500)
  }

  function anchorForButtonOrSurface(btn: HTMLElement | null): HTMLElement {
    return btn ?? surface ?? document.body
  }

  function portAnchorBox(
    nodeId: string,
    side: 'in' | 'out',
    portId: string,
  ): FlowAnchorBox {
    const box = surface?.getBoundingClientRect() ?? { left: 0, top: 0 }
    const rect = layout.nodes[nodeId]
    const port = rect?.ports.find((p) => p.side === side && p.id === portId)
    const wx = rect ? (side === 'in' ? rect.x : rect.x + rect.width) : 0
    const wy = rect ? rect.y + (port?.offsetY ?? rect.portY) : 0
    const sx = box.left + viewport.x + wx * viewport.zoom
    const sy = box.top + viewport.y + wy * viewport.zoom
    return { left: sx - 8, top: sy - 8, right: sx + 8, bottom: sy + 8 }
  }

  function nodeAnchorBox(nodeId: string): FlowAnchorBox {
    const box = surface?.getBoundingClientRect() ?? { left: 0, top: 0 }
    const rect = layout.nodes[nodeId]
    if (!rect) {
      return {
        left: box.left + 80,
        top: box.top + 80,
        right: box.left + 120,
        bottom: box.top + 120,
      }
    }
    return {
      left: box.left + viewport.x + rect.x * viewport.zoom,
      top: box.top + viewport.y + rect.y * viewport.zoom,
      right: box.left + viewport.x + (rect.x + rect.width) * viewport.zoom,
      bottom: box.top + viewport.y + (rect.y + rect.height) * viewport.zoom,
    }
  }

  function clientToCanvasPoint(clientX: number, clientY: number): Point {
    const box = surface?.getBoundingClientRect()
    if (!box) return { x: 0, y: 0 }
    return toCanvasPoint(viewport, {
      x: clientX - box.left,
      y: clientY - box.top,
    })
  }

  let cameraAnimFrame: number | null = null

  function cancelCameraAnimation(): void {
    if (
      cameraAnimFrame !== null &&
      typeof cancelAnimationFrame === 'function'
    ) {
      cancelAnimationFrame(cameraAnimFrame)
    }
    cameraAnimFrame = null
  }

  function animateViewportTo(target: Viewport, durationMs = 260): void {
    clearZoomActivity()
    cancelCameraAnimation()
    gestures.cancelPendingMoveView()
    if (
      prefersReducedMotion ||
      typeof requestAnimationFrame !== 'function' ||
      durationMs <= 0
    ) {
      gestures.moveView(target, true)
      return
    }
    const start = { ...viewport }
    if (
      Math.abs(target.x - start.x) < 0.5 &&
      Math.abs(target.y - start.y) < 0.5 &&
      Math.abs(target.zoom - start.zoom) < 0.002
    ) {
      gestures.moveView(target, true)
      return
    }
    preInspectorViewport = null
    const startedAt = performance.now()
    const step = (now: number) => {
      const elapsed = now - startedAt
      const rawT = Math.min(1, Math.max(0, elapsed / durationMs))
      const eased = 1 - (1 - rawT) ** 3
      const next: Viewport = {
        x: start.x + (target.x - start.x) * eased,
        y: start.y + (target.y - start.y) * eased,
        zoom: start.zoom + (target.zoom - start.zoom) * eased,
      }
      viewport = next
      syncViewportToEngine(next, false)
      if (rawT < 1) {
        cameraAnimFrame = requestAnimationFrame(step)
      } else {
        cameraAnimFrame = null
      }
    }
    cameraAnimFrame = requestAnimationFrame(step)
  }

  const gestures = createFlowCanvasGestures({
    getSurface: () => surface,
    getSurfaceSize: () => surfaceSize,
    getViewport: () => viewport,
    setViewport: (next, programmatic = false) => {
      cancelCameraAnimation()
      preInspectorViewport = null
      if (!programmatic) viewportAutoFitted = false
      viewport = next
      syncViewportToEngine(next, zoomActive)
    },
    onZoomActivity: markZoomActivity,
    onZoomClear: clearZoomActivity,
    getGraph: () => graph,
    getLayout: () => layout,
    getValues: () => values,
    getCatalog: () => catalog,
    canEdit: () => canEdit,
    isFormula: () => isFormula,
    isInMapScope: () => inMapScope,
    atNodeLimit: () => atNodeLimit,
    isFollowing: () => followed !== null,
    hasInsertBridge: () => Boolean(oninsertbridge),
    hasCreateDropNode: () => Boolean(oncreatedropnode),
    getSelectedNodeId: () => selectedNodeId,
    getFocusedNodeId: () => focusedNodeId,
    clearEdgeSelection: () => {
      if (!selectedEdgeId) return false
      selectedEdgeId = null
      return true
    },
    isPaletteOpen: () => paletteOpen,
    isValuePickerOpen: () => valuePicker !== null,
    getSpaceHeld: () => spaceHeld,
    setSpaceHeld: (held) => {
      spaceHeld = held
    },
    getPanning: () => panning,
    setPanning: (next) => {
      panning = next
    },
    getDraggingNode: () => draggingNode,
    setDraggingNode: (next) => {
      draggingNode = next
    },
    getWireDrag: () => wireDrag,
    setWireDrag: (next) => {
      wireDrag = next
    },
    getPendingConnect: () => pendingConnect,
    setPendingConnect: (next) => {
      pendingConnect = next
    },
    clearWireNotice: () => {
      wireNotice = null
    },
    showWireNotice,
    announce: announceStatus,
    onSelect: (id) => {
      if (id === null) {
        focusedNodeId = null
        engine?.setSelectedNodeFast(null, null)
      } else {
        focusedNodeId = null
        engine?.setSelectedNodeFast(id, null)
      }
      onselect(id)
    },
    onConnectPorts: (fromNodeId, fromPortId, toNodeId, toPortId) =>
      onconnectports(fromNodeId, fromPortId, toNodeId, toPortId),
    onMoveNode: (nodeId, pos) => onmovenode(nodeId, pos),
    onMoveNodeStart: (nodeId) => {
      lastNodeClick = null
      engine?.setIsolatedDragNode(nodeId)
      onmovenodestart?.(nodeId)
    },
    onMoveNodeEnd: (nodeId) => {
      engine?.setIsolatedDragNode(null)
      onmovenodeend?.(nodeId)
    },
    onNodeClick: (nodeId) => {
      const now = performance.now()
      const isDouble =
        lastNodeClick !== null &&
        lastNodeClick.id === nodeId &&
        now - lastNodeClick.at < 320
      lastNodeClick = isDouble ? null : { id: nodeId, at: now }
      if (isDouble) {
        const node = graph.nodes[nodeId]
        if (
          node &&
          isLoopContainerNode(node) &&
          canOpenMapList(node, graph, values, catalog)
        ) {
          handleCardOpenMap(nodeId)
        } else {
          handleCardEdit(nodeId)
        }
      }
    },
    onRemoveNode: handleRemoveNode,
    onAddStep: (kind) => {
      toolbarRef?.closeCompactAddMenu()
      onaddstep(activeScopeId ? { parentLoopId: activeScopeId } : {}, kind)
    },
    onFit: handleFitClick,
    onTidy: handleTidy,
    onPointer: (pt) => onpointer?.(pt),
    onStopFollow: () => onstopfollow?.(),
    onCloseMap: () => onclosemap?.(),
    openAddMenu: (openedByKey?: string) => {
      if (toolbarRef?.openCompactAddMenu()) return
      openPalette(
        { parentLoopId: activeScopeId ?? undefined },
        anchorForButtonOrSurface(
          toolbarRef?.getButtonAnchor('trigger') ?? null,
        ),
        openedByKey ?? null,
      )
    },
    openFilteredPalette: (mode: ToolbarPaletteMode, openedByKey?: string) => {
      toolbarRef?.closeCompactAddMenu()
      openPalette(
        {
          parentLoopId: activeScopeId ?? undefined,
          filterGroups: toolbarPaletteGroupsFor(mode),
        },
        anchorForButtonOrSurface(toolbarRef?.getButtonAnchor(mode) ?? null),
        openedByKey ?? null,
      )
    },
    openBridgePalette,
    openWireDropPalette,
    openValuePickerForPort,
    openPulledValuePicker: (picker, triggerEl) => {
      closePalette(false)
      valuePickerTriggerEl = triggerEl
      valuePicker = picker
    },
    closePalette,
    closeValuePicker,
    findPortSnapAt: (side, pt) => engine?.findPortSnapAt(side, pt) ?? null,
    hitTestNodeAt: (pt) => {
      const hit = engine?.hitTest(pt, false)
      return hit && hit.kind === 'node' ? hit.nodeId : null
    },
  })

  const scopeNodes = $derived.by(() =>
    Object.values(graph.nodes)
      .filter((n) => isNodeInScope(n, activeScopeId))
      .sort((a, b) => compareNodeIds(a.id, b.id)),
  )

  const scopedRemotePointers = $derived(
    remotePointers.filter((p) => (p.scope ?? null) === activeScopeId),
  )

  const remoteSelectorsByNode = $derived.by(() => {
    const map = new Map<string, FlowRemoteSelector[]>()
    for (const sel of remoteSelections) {
      const entry: FlowRemoteSelector = {
        clientId: sel.clientId,
        name: sel.name,
        color: sel.color,
        avatar: sel.avatar,
      }
      for (const nodeId of sel.nodeIds) {
        const list = map.get(nodeId)
        if (list) list.push(entry)
        else map.set(nodeId, [entry])
      }
    }
    return map
  })

  const remoteEditingInsideByMap = $derived.by(() => {
    const byMap = new Map<string, FlowRemoteSelector[]>()
    const add = (mapId: string, person: FlowRemoteSelector) => {
      let list = byMap.get(mapId)
      if (!list) {
        list = []
        byMap.set(mapId, list)
      }
      if (!list.some((existing) => existing.clientId === person.clientId)) {
        list.push(person)
      }
    }
    const markAncestors = (
      targetNodeId: string,
      person: FlowRemoteSelector,
      includeSelf: boolean,
    ) => {
      if (includeSelf && isLoopContainerNode(graph.nodes[targetNodeId])) {
        add(targetNodeId, person)
      }
      for (const ancId of mapAncestorIds(graph, targetNodeId)) {
        add(ancId, person)
      }
    }
    for (const sel of remoteSelections) {
      const person: FlowRemoteSelector = {
        clientId: sel.clientId,
        name: sel.name,
        color: sel.color,
        avatar: sel.avatar,
      }
      for (const nodeId of sel.nodeIds) {
        markAncestors(nodeId, person, false)
      }
    }
    for (const ptr of remotePointers) {
      if (!ptr.scope) continue
      markAncestors(
        ptr.scope,
        {
          clientId: ptr.clientId,
          name: ptr.name,
          color: ptr.color,
          avatar: ptr.avatar,
        },
        true,
      )
    }
    for (const view of remoteViews) {
      if (!view.scope) continue
      markAncestors(
        view.scope,
        {
          clientId: view.clientId,
          name: view.name,
          color: view.color,
          avatar: view.avatar,
        },
        true,
      )
    }
    return byMap
  })

  const remoteOverlayBadges = $derived.by(() => {
    if (
      remoteSelectorsByNode.size === 0 &&
      remoteEditingInsideByMap.size === 0
    ) {
      return [] as Array<{
        nodeId: string
        x: number
        y: number
        people: readonly FlowRemoteSelector[]
        editingInside: boolean
      }>
    }
    const out: Array<{
      nodeId: string
      x: number
      y: number
      people: readonly FlowRemoteSelector[]
      editingInside: boolean
    }> = []
    for (const [nodeId, people] of remoteSelectorsByNode) {
      const rect = layout.nodes[nodeId]
      if (!rect) continue
      out.push({
        nodeId,
        x: rect.x,
        y: rect.y - 4,
        people,
        editingInside: false,
      })
    }
    for (const [nodeId, people] of remoteEditingInsideByMap) {
      const selectedHere = remoteSelectorsByNode.get(nodeId)
      const filtered = selectedHere
        ? people.filter(
            (p) => !selectedHere.some((s) => s.clientId === p.clientId),
          )
        : people
      if (filtered.length === 0) continue
      const rect = layout.nodes[nodeId]
      if (!rect) continue
      out.push({
        nodeId,
        x: rect.x,
        y: rect.y - 4,
        people: filtered,
        editingInside: true,
      })
    }
    return out
  })

  const activeFocusId = $derived.by(() => {
    if (
      focusedNodeId &&
      graph.nodes[focusedNodeId] &&
      isNodeInScope(graph.nodes[focusedNodeId], activeScopeId)
    ) {
      return focusedNodeId
    }
    return null
  })

  const paletteOptions = $derived(
    paletteTarget
      ? buildPaletteOptions(graph, {
          parentLoopId: paletteTarget.parentLoopId,
          afterNodeId: paletteTarget.afterNodeId,
          values,
          catalog,
          filterGroups: paletteTarget.filterGroups,
          filterKinds: paletteTarget.filterKinds,
        })
      : [],
  )

  const paletteSpliceSteps = $derived<readonly InsertableStep[] | null>(
    paletteBridge
      ? paletteBridge.steps
      : paletteSpliceEdgeId
        ? insertableStepsBetween(graph, paletteSpliceEdgeId, values, catalog)
        : null,
  )

  const paletteDropSteps = $derived<readonly DroppableStep[] | null>(
    paletteDrop
      ? droppableStepsForPort(
          graph,
          paletteDrop.anchorNodeId,
          paletteDrop.anchorPortId,
          paletteDrop.direction,
          values,
          catalog,
        )
      : null,
  )

  const canvasBoundsRect = $derived.by(() => {
    if (!paletteOpen || !surface) return null
    const r = surface.getBoundingClientRect()
    return r.width > 0 && r.height > 0
      ? { left: r.left, top: r.top, right: r.right, bottom: r.bottom }
      : null
  })

  const isConnecting = $derived(Boolean(wireDrag || pendingConnect))
  const isDraggingWire = $derived(Boolean(wireDrag?.moved))
  const isDraggingNode = $derived(Boolean(draggingNode?.moved))
  const draggingNodeId = $derived(
    draggingNode?.moved ? draggingNode.nodeId : null,
  )
  const wireAnchorNodeId = $derived(
    wireDrag?.anchorNodeId ?? pendingConnect?.fromNodeId ?? null,
  )
  const wireHoverNodeId = $derived(wireDrag?.hoverTarget?.nodeId ?? null)
  const activeGesturePointerId = $derived(
    draggingNode?.pointerId ?? wireDrag?.pointerId ?? null,
  )

  const portCompatKey = $derived(
    wireDrag
      ? `${wireDrag.direction}\u0000${wireDrag.anchorNodeId}\u0000${wireDrag.anchorPortId}`
      : pendingConnect
        ? `out\u0000${pendingConnect.fromNodeId}\u0000${pendingConnect.fromPortId}`
        : '',
  )

  let portCompatVersion = 0
  let portCompatCache = new Map<string, Record<string, FlowPortVisualState>>()
  let portCompatCacheSpec = ''

  function resolvePortStatesForNode(
    nodeId: string,
  ): Readonly<Record<string, FlowPortVisualState>> | undefined {
    const key = portCompatKey
    if (!key) return undefined
    const spec = `${key}|${graph.edges.length}|${Object.keys(graph.nodes).length}`
    if (spec !== portCompatCacheSpec) {
      portCompatCacheSpec = spec
      portCompatCache.clear()
    }
    const cached = portCompatCache.get(nodeId)
    if (cached) return cached
    const rect = layout.nodes[nodeId]
    if (!rect) return undefined

    const sep1 = key.indexOf('\u0000')
    const sep2 = key.indexOf('\u0000', sep1 + 1)
    const direction = key.slice(0, sep1) as 'in' | 'out'
    const anchorNodeId = key.slice(sep1 + 1, sep2)
    const anchorPortId = key.slice(sep2 + 1)
    const map: Record<string, FlowPortVisualState> = {}

    if (direction === 'in') {
      if (nodeId === anchorNodeId) {
        map[`in:${anchorPortId}`] = 'active'
      }
      for (let i = 0; i < rect.ports.length; i += 1) {
        const port = rect.ports[i]
        if (port.side !== 'out') continue
        const check = canConnectPorts(
          graph,
          nodeId,
          port.id,
          anchorNodeId,
          anchorPortId,
          values,
          catalog,
        )
        map[`out:${port.id}`] = check.ok ? 'compatible' : 'incompatible'
      }
    } else {
      if (nodeId === anchorNodeId) {
        map[`out:${anchorPortId}`] = 'active'
      }
      for (let i = 0; i < rect.ports.length; i += 1) {
        const port = rect.ports[i]
        if (port.side !== 'in') continue
        const check = canConnectPorts(
          graph,
          anchorNodeId,
          anchorPortId,
          nodeId,
          port.id,
          values,
          catalog,
        )
        const bridgeable =
          !check.ok &&
          bridgeStepsBetween(
            graph,
            values,
            catalog,
            Boolean(oninsertbridge),
            anchorNodeId,
            anchorPortId,
            nodeId,
            port.id,
          ) !== null
        map[`in:${port.id}`] =
          check.ok || bridgeable ? 'compatible' : 'incompatible'
      }
    }
    portCompatCache.set(nodeId, map)
    return map
  }

  const errorPortsByNode = $derived.by(() => {
    const byNode: Record<string, Record<string, string>> = {}
    const markPort = (
      nodeId: string,
      side: 'in' | 'out',
      portId: string,
      message: string,
    ) => {
      let map = byNode[nodeId]
      if (!map) {
        map = {}
        byNode[nodeId] = map
      }
      const key = `${side}:${portId}`
      if (!map[key]) map[key] = message
    }
    if (errorEdgeIds.size > 0) {
      for (const edge of graph.edges) {
        if (!errorEdgeIds.has(edge.id)) continue
        const targetId = edge.toNodeId
        const targetProblems = problemsByNode[targetId] ?? []
        let msg = targetProblems[0]?.message
        if (!msg) {
          let dataType: string | undefined
          if (edge.kind === 'bool') {
            dataType = 'bool'
          } else {
            const fromNode = graph.nodes[edge.fromNodeId]
            if (fromNode) {
              const vt = resolvePortOutputType(
                fromNode,
                edge.fromPortId,
                graph,
                values,
                catalog,
              )
              if (vt) dataType = flowTypeLabel(vt)
            }
          }
          msg = dataType
            ? `Incompatible connection (${dataType})`
            : 'Connection issue'
        }
        markPort(targetId, 'in', edge.toPortId, msg)
      }
    }
    for (const [nodeId, probs] of Object.entries(problemsByNode)) {
      const node = graph.nodes[nodeId]
      if (!node) continue
      for (const prob of probs) {
        const side = prob.portSide ?? 'in'
        if (prob.portId) {
          markPort(nodeId, side, prob.portId, prob.message)
        }
        if (prob.portIds) {
          for (const pid of prob.portIds) {
            markPort(nodeId, side, pid, prob.message)
          }
        }
      }
      if (node.kind === 'set' || node.kind === 'append') {
        const targetProb = probs.find((p) =>
          /target|list or checklist/i.test(p.message),
        )
        if (targetProb) markPort(nodeId, 'in', 'target', targetProb.message)
      }
      if (
        node.kind === 'value_source' &&
        isReferenceWriteGate(graph, node, values)
      ) {
        const setProb = probs.find((p) =>
          /Connect a value to Set/i.test(p.message),
        )
        if (setProb) markPort(nodeId, 'in', 'set', setProb.message)
        const appendProb = probs.find((p) =>
          /Connect an item to Add item|Add item is not available/i.test(
            p.message,
          ),
        )
        if (appendProb) markPort(nodeId, 'in', 'append', appendProb.message)
      }
      if (!node.parentLoopId) {
        const whenProb = probs.find((p) => /^Connect When\b/i.test(p.message))
        if (whenProb) markPort(nodeId, 'in', 'gate', whenProb.message)
      }
    }
    return byNode
  })

  const draftWire = $derived.by<CanvasDraftWireVisual | null>(() => {
    if (wireDrag?.moved) {
      const targetPoint = wireDrag.hoverTarget?.check.ok
        ? wireDrag.hoverTarget.snapCanvas
        : wireDrag.currentCanvas
      const fromPt =
        wireDrag.direction === 'out' ? wireDrag.anchorCanvas : targetPoint
      const toPt =
        wireDrag.direction === 'out' ? targetPoint : wireDrag.anchorCanvas
      const { d } = cubicBezierPath(fromPt, toPt)
      const incompatible = Boolean(
        wireDrag.hoverTarget && !wireDrag.hoverTarget.check.ok,
      )
      const feedback =
        wireDrag.hoverTarget && !wireDrag.hoverTarget.check.ok
          ? {
              x: wireDrag.currentCanvas.x,
              y: wireDrag.currentCanvas.y - 24,
              text: wireDrag.hoverTarget.check.reason,
            }
          : undefined
      return {
        d,
        fromX: fromPt.x,
        fromY: fromPt.y,
        toX: toPt.x,
        toY: toPt.y,
        kind: wireDrag.portKind,
        valueTypeName: wireDrag.portValueTypeName,
        incompatible,
        feedback,
      }
    }
    if (paletteDrop) {
      const fromPt =
        paletteDrop.direction === 'out'
          ? paletteDrop.anchorCanvas
          : paletteDrop.dropCanvas
      const toPt =
        paletteDrop.direction === 'out'
          ? paletteDrop.dropCanvas
          : paletteDrop.anchorCanvas
      const { d } = cubicBezierPath(fromPt, toPt)
      return {
        d,
        fromX: fromPt.x,
        fromY: fromPt.y,
        toX: toPt.x,
        toY: toPt.y,
        kind: paletteDrop.portKind,
        valueTypeName: paletteDrop.portValueTypeName,
        incompatible: false,
      }
    }
    if (valuePicker?.ghostWire) {
      const fromPt = valuePicker.ghostWire.dropCanvas
      const toPt = valuePicker.ghostWire.anchorCanvas
      const { d } = cubicBezierPath(fromPt, toPt)
      return {
        d,
        fromX: fromPt.x,
        fromY: fromPt.y,
        toX: toPt.x,
        toY: toPt.y,
        kind: 'data',
        valueTypeName: valuePicker.ghostWire.valueTypeName,
        incompatible: false,
      }
    }
    return null
  })

  const edgeInsertableCache = $derived.by(() => {
    void graph
    void values
    void catalog
    return new Map<string, boolean>()
  })

  function checkEdgeInsertable(edgeId: string): boolean {
    const cached = edgeInsertableCache.get(edgeId)
    if (cached !== undefined) return cached
    const result =
      insertableStepsBetween(graph, edgeId, values, catalog).length > 0
    edgeInsertableCache.set(edgeId, result)
    return result
  }

  const edgeEndLabelCache = $derived.by(() => {
    void graph
    void values
    void catalog
    return new Map<string, string>()
  })

  function cachedEdgeEndLabel(nodeId: string): string {
    const cached = edgeEndLabelCache.get(nodeId)
    if (cached !== undefined) return cached
    const label = edgeEndLabel(graph, values, graph.nodes[nodeId], catalog)
    edgeEndLabelCache.set(nodeId, label)
    return label
  }

  function toOverlayEdge(laid: FlowLayout['edges'][number]): EdgeOverlayItem {
    const fromName = cachedEdgeEndLabel(laid.edge.fromNodeId)
    const toName = cachedEdgeEndLabel(laid.edge.toNodeId)
    return {
      id: laid.edge.id,
      kind: laid.edge.kind,
      fromId: laid.edge.fromNodeId,
      fromPortId: laid.fromPortId,
      toId: laid.edge.toNodeId,
      toPortId: laid.toPortId,
      midX: laid.mid.x,
      midY: laid.mid.y,
      tooltipPlacement: laid.tooltipPlacement ?? 'above',
      label: laid.dataType ?? laid.label,
      valueTypeName: laid.valueType?.type,
      error: errorEdgeIds.has(laid.edge.id),
      errorFocused: focusedErrorEdgeIds.has(laid.edge.id),
      insertAriaLabel: `Insert step between ${fromName} and ${toName}`,
      disconnectAriaLabel: `Disconnect ${fromName} from ${toName}`,
    }
  }

  const mountedActionEdges = $derived.by((): EdgeOverlayItem[] => {
    if (!canEdit || traceOverlay !== null || draftWire !== null) return []
    const focusNode = activeFocusId
    const selNode = selectedNodeId
    if (
      !keyboardEdgeActions &&
      (baseEdgeLod === 'minimal' || !hoveredEdgeId) &&
      !selectedEdgeId &&
      !focusedEdgeId &&
      !selNode &&
      !focusNode
    ) {
      return []
    }
    const out: EdgeOverlayItem[] = []
    for (let i = 0; i < layout.edges.length; i += 1) {
      const laid = layout.edges[i]
      const eid = laid.edge.id
      const onNode =
        (selNode !== null &&
          (laid.edge.fromNodeId === selNode ||
            laid.edge.toNodeId === selNode)) ||
        (focusNode !== null &&
          (laid.edge.fromNodeId === focusNode ||
            laid.edge.toNodeId === focusNode))
      const include =
        keyboardEdgeActions ||
        selectedEdgeId === eid ||
        focusedEdgeId === eid ||
        onNode ||
        (baseEdgeLod !== 'minimal' && hoveredEdgeId === eid)
      if (include) {
        out.push(toOverlayEdge(laid))
      }
    }
    return out
  })

  const visibleTooltipEdges = $derived.by((): EdgeOverlayItem[] => {
    if (draftWire !== null) return []
    const activeHover = baseEdgeLod === 'minimal' ? null : hoveredEdgeId
    if (!activeHover && !selectedEdgeId && !focusedEdgeId) return []
    const out: EdgeOverlayItem[] = []
    for (let i = 0; i < layout.edges.length; i += 1) {
      const laid = layout.edges[i]
      const eid = laid.edge.id
      if (eid !== activeHover && eid !== selectedEdgeId && eid !== focusedEdgeId) {
        continue
      }
      const label = laid.dataType ?? laid.label
      if (label && (laid.edge.kind === 'data' || laid.fromPortId === 'else')) {
        out.push(toOverlayEdge(laid))
      }
    }
    return out
  })

  function edgeDataColorVar(valueTypeName?: string): string {
    switch (valueTypeName) {
      case 'string':
      case 'url':
        return 'var(--flow-type-text)'
      case 'integer':
      case 'float':
        return 'var(--flow-type-number)'
      case 'boolean':
        return 'var(--flow-type-boolean)'
      case 'time':
      case 'duration':
        return 'var(--flow-type-time)'
      case 'list':
        return 'var(--flow-type-list)'
      case 'record':
      case 'dict':
      case 'reference':
      case 'user':
      case 'coordinates':
      case 'color':
        return 'var(--flow-type-object)'
      default:
        return 'var(--flow-edge-data)'
    }
  }

  function handleCardEdit(id: string): void {
    if (oneditnode) oneditnode(id)
    else onselect(id)
  }

  function handleCardOpenMap(id: string): void {
    onopenmap?.(id)
  }

  function commitPortRename(): void {
    const cur = editingPort
    editingPort = null
    if (!cur || !onrenameport) return
    const trimmed = cur.value.trim()
    if (trimmed && trimmed !== cur.initialLabel) {
      onrenameport(cur.nodeId, cur.port.id, trimmed)
    }
  }

  function cancelPortRename(): void {
    const cur = editingPort
    editingPort = null
    if (cur && onrenameport && cur.value.trim() !== cur.initialLabel) {
      onrenameport(cur.nodeId, cur.port.id, cur.initialLabel)
    }
  }

  function focusAndSelectOnce(el: HTMLInputElement): void {
    el.focus()
    el.select()
  }

  $effect(() => {
    const eid = selectedEdgeId
    if (!eid) return
    const onPointerDownOutside = (event: PointerEvent) => {
      const target = event.target instanceof HTMLElement ? event.target : null
      if (target?.closest(`[data-edge-actions-id="${CSS.escape(eid)}"]`)) return
      if (target && surface?.contains(target)) return
      selectedEdgeId = null
    }
    window.addEventListener('pointerdown', onPointerDownOutside, true)
    return () => {
      window.removeEventListener('pointerdown', onPointerDownOutside, true)
    }
  })

  onMount(() => {
    if (!surface || !mainCanvasEl) return
    const inst = new FlowCanvasEngine(mainCanvasEl, surface)
    engine = inst

    const updateSize = () => {
      if (!surface) return
      gestures.invalidatePanRect()
      const nextRootFont = readRootFontSizePx()
      if (nextRootFont !== rootFontSizePx) rootFontSizePx = nextRootFont
      const nextDpr = readDevicePixelRatio()
      if (nextDpr !== devicePixelRatio) devicePixelRatio = nextDpr
      const rect = surface.getBoundingClientRect()
      if (rect.width > 0 && rect.height > 0) {
        const prevWidth = surfaceSize.width
        const prevHeight = surfaceSize.height
        surfaceSize = { width: rect.width, height: rect.height }
        inst.setSize(rect.width, rect.height, nextDpr, nextRootFont)
        hasMeasuredSurfaceSize = true
        if (!hasInitialFit) {
          hasInitialFit = true
          if (!followed) fitToView()
        } else if (
          viewportAutoFitted &&
          !followed &&
          !draggingNode &&
          !wireDrag &&
          !panning &&
          (Math.abs(rect.width - prevWidth) > 1 ||
            Math.abs(rect.height - prevHeight) > 1)
        ) {
          fitToView()
        }
      } else if (hasMeasuredSurfaceSize) {
        clearZoomActivity()
      }
    }

    const handleVisibilityChange = () => {
      if (typeof document !== 'undefined' && document.hidden) {
        clearZoomActivity()
        inst.setPaused(true)
      } else {
        inst.setPaused(false)
      }
    }

    const handleContentVisibility = (ev: Event) => {
      const skipped = (ev as Event & { skipped?: boolean }).skipped
      inst.setPaused(Boolean(skipped))
    }

    const handleThemeChange = () => {
      inst.refreshTheme()
    }

    updateSize()
    inst.setViewport(viewport, false)

    const resizeObserver =
      typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver(updateSize)
        : null
    resizeObserver?.observe(surface)

    const intersectionObserver =
      typeof IntersectionObserver !== 'undefined' && shellEl
        ? new IntersectionObserver((entries) => {
            const entry = entries[entries.length - 1]
            if (entry) inst.setPaused(!entry.isIntersecting)
          })
        : null
    if (shellEl) {
      intersectionObserver?.observe(shellEl)
      shellEl.addEventListener(
        'contentvisibilityautostatechange',
        handleContentVisibility,
      )
    }

    const mq =
      typeof window !== 'undefined' && typeof window.matchMedia === 'function'
        ? window.matchMedia('(prefers-color-scheme: dark)')
        : null
    mq?.addEventListener('change', handleThemeChange)

    const headObserver =
      typeof MutationObserver !== 'undefined' && typeof document !== 'undefined'
        ? new MutationObserver(() => {
            inst.refreshTheme()
          })
        : null
    if (headObserver && typeof document !== 'undefined') {
      headObserver.observe(document.head, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['content'],
      })
    }

    window.addEventListener('keydown', gestures.handleWindowKeyDown)
    window.addEventListener('keyup', gestures.handleWindowKeyUp)
    document.addEventListener('visibilitychange', handleVisibilityChange)
    window.addEventListener('blur', gestures.handleWindowBlur)

    return () => {
      resizeObserver?.disconnect()
      intersectionObserver?.disconnect()
      headObserver?.disconnect()
      mq?.removeEventListener('change', handleThemeChange)
      shellEl?.removeEventListener(
        'contentvisibilityautostatechange',
        handleContentVisibility,
      )
      window.removeEventListener('keydown', gestures.handleWindowKeyDown)
      window.removeEventListener('keyup', gestures.handleWindowKeyUp)
      document.removeEventListener('visibilitychange', handleVisibilityChange)
      window.removeEventListener('blur', gestures.handleWindowBlur)
      inst.destroy()
      engine = null
    }
  })

  $effect(() => {
    engine?.setAnimateFlow(!wireMotionPaused && !prefersReducedMotion)
  })

  $effect(() => {
    void portCompatKey
    portCompatVersion += 1
  })

  $effect(() => {
    if (!engine) return
    engine.setScene({
      graph,
      layout,
      values,
      catalog,
      activeScopeId,
      problemsByNode,
      errorNodeIds,
      errorEdgeIds,
      focusedErrorNodeIds,
      focusedErrorEdgeIds,
      collisionNodeIds,
      errorPortsByNode,
      resolvePortStates: resolvePortStatesForNode,
      portCompatVersion,
      selectedNodeId: traceOverlay ? null : selectedNodeId,
      hoveredNodeId,
      focusedNodeId: traceOverlay ? null : activeFocusId,
      hoveredEdgeId,
      selectedEdgeId,
      hoveredPortKey,
      draggingNodeId,
      wireAnchorNodeId,
      wireHoverNodeId,
      isConnecting,
      draftWire,
      traceOverlay,
      traceFocusedNodeId,
      remoteSelectorsByNode,
    })
  })

  $effect(() => {
    const report = onview
    void activeScopeId
    if (!report) return
    const size = surfaceSize
    if (size.width <= 0 || size.height <= 0) return
    const view = viewOf(viewport, size)
    untrack(() => report(view))
  })

  $effect(() => {
    const target = followed
    if (!target) return
    const size = surfaceSize
    untrack(() => {
      clearZoomActivity()
      gestures.cancelPendingMoveView()
      preInspectorViewport = null
      const next = followViewport(target, size)
      viewport = next
      syncViewportToEngine(next, false)
    })
  })

  const graphTopologyKey = $derived(
    `${Object.keys(graph.nodes).join(',')}|${graph.edges.map((e) => e.id).join(',')}`,
  )
  let lastTopologyKey = $state<string | null>(null)
  $effect(() => {
    const key = graphTopologyKey
    if (lastTopologyKey !== null && lastTopologyKey !== key) {
      pendingConnect = null
      if (
        selectedEdgeId &&
        !layout.edges.some((e) => e.edge.id === selectedEdgeId)
      ) {
        selectedEdgeId = null
      }
      if (
        hoveredEdgeId &&
        !layout.edges.some((e) => e.edge.id === hoveredEdgeId)
      ) {
        hoveredEdgeId = null
      }
      if (
        focusedEdgeId &&
        !layout.edges.some((e) => e.edge.id === focusedEdgeId)
      ) {
        focusedEdgeId = null
      }
    }
    lastTopologyKey = key
  })

  $effect(() => {
    if (draftWire) {
      cancelEdgeLeaveTimer()
      hoveredEdgeId = null
      selectedEdgeId = null
    }
  })

  function handleRemoveNode(nodeId: string): void {
    pendingConnect = null
    onremovenode(nodeId)
  }

  $effect(() => {
    const sel = selectedNodeId
    const nodeCount = Object.keys(graph.nodes).length
    const prevSel = lastSelectedId
    const changedSelection = sel !== prevSel
    const addedNode = nodeCount > lastNodeCount
    lastSelectedId = sel
    lastNodeCount = nodeCount
    if (!sel) {
      if (changedSelection && preInspectorViewport && !followed) {
        gestures.cancelPendingMoveView()
        const next = { ...preInspectorViewport }
        viewport = next
        syncViewportToEngine(next, false)
        preInspectorViewport = null
      }
      return
    }
    if ((!changedSelection && !addedNode) || followed || draggingNode) return
    void tick().then(() => {
      if (!surface || followed || draggingNode || selectedNodeId !== sel) return
      if (!hasMeasuredSurfaceSize) {
        const box = surface.getBoundingClientRect()
        if (box.width > 0 && box.height > 0) {
          surfaceSize = { width: box.width, height: box.height }
          engine?.setSize(
            box.width,
            box.height,
            devicePixelRatio,
            rootFontSizePx,
          )
          hasMeasuredSurfaceSize = true
        }
      }
      if (surfaceSize.width <= 639 && !addedNode) return
      const rect = layout.nodes[sel]
      if (!rect) return
      const next = computeEnsureNodeVisibleViewport(
        viewport,
        surfaceSize,
        bottomBarClearance(),
        {
          x: rect.x,
          y: rect.y - 20,
          width: rect.width,
          height: rect.height + 20,
        },
      )
      if (!next) return
      if (!preInspectorViewport) {
        preInspectorViewport = { ...viewport }
      }
      gestures.cancelPendingMoveView()
      viewport = next
      syncViewportToEngine(next, false)
    })
  })

  $effect(() => {
    const activePointerId = activeGesturePointerId
    if (activePointerId === null) return
    const cleanup = (ev: PointerEvent) => {
      if (ev.pointerId !== activePointerId) return
      gestures.cancelUnmovedPointer(activePointerId)
    }
    window.addEventListener('pointerup', cleanup)
    window.addEventListener('pointercancel', cleanup)
    return () => {
      window.removeEventListener('pointerup', cleanup)
      window.removeEventListener('pointercancel', cleanup)
    }
  })

  onDestroy(() => {
    destroyed = true
    clearZoomActivity()
    cancelCameraAnimation()
    cancelEdgeLeaveTimer()
    gestures.destroy()
    if (wireNoticeTimer) clearTimeout(wireNoticeTimer)
    onpointer?.(null)
    onview?.(null)
  })

  function bottomBarClearance(): number {
    return toolbarRef?.getClearance() ?? 76
  }

  function canvasContentBounds(): Rect {
    const base = layout.bounds
    const minX = base.x
    const minY = base.y - 16
    const maxX = base.x + base.width
    const maxY = base.y + base.height
    return {
      x: minX,
      y: minY,
      width: Math.max(1, maxX - minX),
      height: Math.max(1, maxY - minY),
    }
  }

  export function getViewport(): Viewport {
    return viewport
  }

  export function fitToView(): void {
    let size = surfaceSize
    if (surface) {
      const box = surface.getBoundingClientRect()
      if (box.width > 0 && box.height > 0) {
        size = { width: box.width, height: box.height }
        surfaceSize = size
        engine?.setSize(size.width, size.height, devicePixelRatio, rootFontSizePx)
      }
    }
    const clearance = bottomBarClearance()
    const usable = {
      width: size.width,
      height: Math.max(80, size.height - clearance),
    }
    clearZoomActivity()
    gestures.cancelPendingMoveView()
    preInspectorViewport = null
    viewportAutoFitted = true
    const next = revealViewport(
      { x: 0, y: 0, zoom: 1 },
      canvasContentBounds(),
      usable,
      size.width <= 639 ? 16 : 32,
      size.width <= 639 ? 16 : 24,
    )
    viewport = next
    syncViewportToEngine(next, false)
  }

  export function openValuePickerForPort(
    nodeId: string,
    portId: string,
    anchorEl?: HTMLElement | null,
    explicitDropPos?: NodePosition,
  ): void {
    if (!canEdit) return
    const rect = layout.nodes[nodeId]
    if (!rect) return
    const port = rect.ports.find(
      (p) => p.side === 'in' && p.id === portId && p.kind === 'data',
    )
    if (!port) return
    closePalette(false)
    valuePickerTriggerEl = anchorEl ?? surface ?? null
    const useElBox = anchorEl && anchorEl !== surface
    const box = useElBox
      ? anchorEl.getBoundingClientRect()
      : portAnchorBox(nodeId, 'in', portId)
    const dropPos =
      explicitDropPos ??
      snapToFlowGrid({
        x: rect.x - VALUE_NODE_WIDTH - 80,
        y: rect.y + port.offsetY - VALUE_NODE_HEIGHT / 2,
      })
    valuePicker = {
      nodeId,
      portId,
      dropPos,
      anchorRect: {
        left: box.left,
        top: box.top,
        bottom: box.bottom,
        right: box.right,
      },
    }
  }

  function closeValuePicker(restoreFocus = true): void {
    valuePicker = null
    if (restoreFocus && valuePickerTriggerEl) {
      const el = valuePickerTriggerEl
      valuePickerTriggerEl = null
      void tick().then(() => el.focus())
    }
  }

  function chooseValuePickerPill(pill: DataPill): void {
    if (!valuePicker) return
    const { nodeId, portId, dropPos } = valuePicker
    closeValuePicker(false)
    if (pill.ref.kind === 'transform_output') {
      const fromPortId = pill.ref.column
        ? `col_out:${pill.ref.column}`
        : pill.ref.field
          ? `field_out:${pill.ref.field}`
          : 'out'
      const check = canConnectPorts(
        graph,
        pill.ref.nodeId,
        fromPortId,
        nodeId,
        portId,
        values,
        catalog,
      )
      if (!check.ok) {
        showWireNotice(check.reason)
        return
      }
      if (check.noop) return
      onconnectports(pill.ref.nodeId, fromPortId, nodeId, portId)
      announceStatus(`Connected ${pill.label}`)
      return
    }
    if (pill.ref.kind === 'trigger_payload' && pill.sourceNodeId) {
      const fromPortId = pill.ref.field
        ? `field_out:${pill.ref.field}`
        : 'payload'
      const check = canConnectPorts(
        graph,
        pill.sourceNodeId,
        fromPortId,
        nodeId,
        portId,
        values,
        catalog,
      )
      if (!check.ok) {
        showWireNotice(check.reason)
        return
      }
      if (check.noop) return
      onconnectports(pill.sourceNodeId, fromPortId, nodeId, portId)
      announceStatus(`Connected ${pill.label}`)
      return
    }
    if (
      pill.ref.kind === 'call_result' &&
      !pill.ref.field &&
      pill.sourceNodeId
    ) {
      const check = canConnectPorts(
        graph,
        pill.sourceNodeId,
        'result',
        nodeId,
        portId,
        values,
        catalog,
      )
      if (!check.ok) {
        showWireNotice(check.reason)
        return
      }
      if (check.noop) return
      onconnectports(pill.sourceNodeId, 'result', nodeId, portId)
      announceStatus(`Connected ${pill.label}`)
      return
    }
    if (pill.ref.kind === 'map_input' && pill.sourceNodeId) {
      const fromPortId = pill.ref.column
        ? `col_out:${pill.ref.column}`
        : pill.ref.field
          ? `field_out:${pill.ref.field}`
          : 'out'
      const check = canConnectPorts(
        graph,
        pill.sourceNodeId,
        fromPortId,
        nodeId,
        portId,
        values,
        catalog,
      )
      if (!check.ok) {
        showWireNotice(check.reason)
        return
      }
      if (check.noop) return
      onconnectports(pill.sourceNodeId, fromPortId, nodeId, portId)
      announceStatus(`Connected ${pill.label}`)
      return
    }
    if (pill.ref.kind === 'item_field') {
      const targetNode = graph.nodes[nodeId]
      const startNode = targetNode?.parentLoopId
        ? findLoopStartNode(graph, targetNode.parentLoopId)
        : undefined
      if (startNode) {
        const fromPortId = pill.ref.column
          ? `col_out:${pill.ref.column}`
          : pill.ref.field
            ? `field_out:${pill.ref.field}`
            : 'item'
        const check = canConnectPorts(
          graph,
          startNode.id,
          fromPortId,
          nodeId,
          portId,
          values,
          catalog,
        )
        if (check.ok) {
          if (check.noop) return
          onconnectports(startNode.id, fromPortId, nodeId, portId)
          announceStatus(`Connected ${pill.label}`)
          return
        }
      }
    }
    if (onspawnvalueforport) {
      const ok = onspawnvalueforport(nodeId, portId, pill.ref, dropPos)
      if (ok === false) {
        showWireNotice('Could not connect value block')
      }
    }
  }

  function chooseValuePickerCreate(opt: ValuePortCreateOption): void {
    if (!valuePicker) return
    const { nodeId, portId, dropPos, ghostWire } = valuePicker
    closeValuePicker(false)
    if (opt.action.kind === 'drop') {
      if (!oncreatedropnode) return
      const dropCanvas = ghostWire?.dropCanvas ?? {
        x: dropPos.x + VALUE_NODE_WIDTH,
        y: dropPos.y + VALUE_NODE_HEIGHT / 2,
      }
      oncreatedropnode(nodeId, portId, 'in', opt.action.step, dropCanvas)
      return
    }
    if (!onspawnconstantforport) return
    const ok = onspawnconstantforport(
      nodeId,
      portId,
      opt.action.slotValue,
      opt.action.recordType,
      dropPos,
    )
    if (ok === false) {
      showWireNotice('Could not create and connect value block')
    }
  }

  function handleFitClick(): void {
    if (followed) onstopfollow?.()
    fitToView()
  }

  function handleTidy(): void {
    if (followed) onstopfollow?.()
    ontidy()
    void tick().then(() => {
      fitToView()
      announceStatus('Flow layout tidied')
    })
  }

  function openPalette(
    target: PaletteTarget,
    anchorEl: HTMLElement,
    openedByKey: string | null = null,
    explicitBox?: FlowAnchorBox,
  ): void {
    if (!canEdit) return
    closeValuePicker(false)
    paletteTriggerEl = anchorEl
    paletteOpenedByKey = openedByKey
    paletteSpliceEdgeId = null
    paletteBridge = null
    paletteDrop = null
    paletteTarget = target
    const rect = explicitBox ?? anchorEl.getBoundingClientRect()
    paletteAnchor = {
      left: rect.left,
      top: rect.top,
      bottom: rect.bottom,
      right: rect.right,
    }
    paletteOpen = true
  }

  function openEdgeSplicePalette(edgeId: string, anchorEl: HTMLElement): void {
    if (!canEdit) return
    closeValuePicker(false)
    paletteTriggerEl = anchorEl
    paletteOpenedByKey = null
    paletteTarget = null
    paletteBridge = null
    paletteDrop = null
    paletteSpliceEdgeId = edgeId
    const rect = anchorEl.getBoundingClientRect()
    paletteAnchor = {
      left: rect.left,
      top: rect.top,
      bottom: rect.bottom,
      right: rect.right,
    }
    paletteOpen = true
  }

  function openBridgePalette(
    fromNodeId: string,
    fromPortId: string,
    toNodeId: string,
    toPortId: string,
    steps: readonly InsertableStep[],
    anchorEl: HTMLElement,
  ): void {
    if (!canEdit) return
    closeValuePicker(false)
    paletteTriggerEl = anchorEl
    paletteOpenedByKey = null
    paletteTarget = null
    paletteSpliceEdgeId = null
    paletteDrop = null
    paletteBridge = { fromNodeId, fromPortId, toNodeId, toPortId, steps }
    const box =
      anchorEl && anchorEl !== surface
        ? anchorEl.getBoundingClientRect()
        : portAnchorBox(toNodeId, 'in', toPortId)
    paletteAnchor = {
      left: box.left,
      top: box.top,
      bottom: box.bottom,
      right: box.right,
    }
    paletteOpen = true
  }

  function openWireDropPalette(
    drag: FlowWireDragState,
    dropCanvas: Point,
    anchor: FlowAnchorBox,
  ): void {
    if (!canEdit) return
    closeValuePicker(false)
    paletteTriggerEl = surface
    paletteOpenedByKey = null
    paletteTarget = null
    paletteSpliceEdgeId = null
    paletteBridge = null
    paletteDrop = {
      direction: drag.direction,
      anchorNodeId: drag.anchorNodeId,
      anchorPortId: drag.anchorPortId,
      portKind: drag.portKind,
      portValueTypeName: drag.portValueTypeName,
      anchorCanvas: drag.anchorCanvas,
      dropCanvas,
    }
    paletteAnchor = anchor
    paletteOpen = true
  }

  function closePalette(restoreFocus = true): void {
    paletteOpen = false
    paletteOpenedByKey = null
    paletteTarget = null
    paletteSpliceEdgeId = null
    paletteBridge = null
    paletteDrop = null
    if (restoreFocus && paletteTriggerEl) {
      const el = paletteTriggerEl
      paletteTriggerEl = null
      void tick().then(() => el.focus())
    }
  }

  function handlePaletteDropSelect(step: DroppableStep): void {
    const drop = paletteDrop
    closePalette(false)
    if (!drop || !oncreatedropnode) return
    oncreatedropnode(
      drop.anchorNodeId,
      drop.anchorPortId,
      drop.direction,
      step,
      drop.dropCanvas,
    )
  }

  function handlePaletteSelect(option: FlowPaletteOption): void {
    const target = paletteTarget
    closePalette(false)
    if (!target) return
    onaddstep(
      {
        parentLoopId: target.parentLoopId,
        afterNodeId: target.afterNodeId,
        ...(option.preset ?? {}),
      },
      option.kind,
    )
  }

  function handlePaletteSpliceSelect(step: InsertableStep): void {
    const bridge = paletteBridge
    const edgeId = paletteSpliceEdgeId
    closePalette(false)
    if (bridge) {
      const operator = step.preset?.operator
      if (operator && oninsertbridge) {
        oninsertbridge(
          bridge.fromNodeId,
          bridge.fromPortId,
          bridge.toNodeId,
          bridge.toPortId,
          operator,
        )
      }
      return
    }
    if (!edgeId) return
    oninsertstep(edgeId, step)
  }

  function ensureNodeVisible(rect: Rect, cancelFollow = true): void {
    const next = computeEnsureNodeVisibleViewport(
      viewport,
      surfaceSize,
      bottomBarClearance(),
      rect,
    )
    if (!next) return
    if (cancelFollow) gestures.moveView(next, true)
    else {
      gestures.cancelPendingMoveView()
      viewport = next
      syncViewportToEngine(next, false)
    }
  }

  function restoreOrFitScopeViewport(scopeKey: string): void {
    clearZoomActivity()
    gestures.cancelPendingMoveView()
    const saved = scopeViewports.get(scopeKey)
    if (saved) {
      const next = { ...saved.viewport }
      viewport = next
      syncViewportToEngine(next, false)
      viewportAutoFitted = saved.autoFitted
    } else {
      fitToView()
    }
  }

  export function restoreScopeViewport(scopeId: string | null): void {
    restoreOrFitScopeViewport(scopeId ?? '__root__')
  }

  export async function transitionScope(opts: {
    nextScopeId: string | null
    heroNodeId?: string | null
    direction: 'open' | 'close' | 'jump'
    apply: () => void
  }): Promise<void> {
    const gen = ++transitionGen
    const prevKey = activeScopeId ?? '__root__'
    const nextKey = opts.nextScopeId ?? '__root__'
    gestures.endPan(true)
    preInspectorViewport = null
    scopeViewports.set(prevKey, {
      viewport: { ...viewport },
      autoFitted: viewportAutoFitted,
    })
    closePalette(false)
    closeValuePicker(false)
    pendingConnect = null
    wireDrag = null
    selectedEdgeId = null
    hoveredEdgeId = null
    hoveredNodeId = null
    hoveredPortKey = null

    const routePostTransitionFocus = async (): Promise<void> => {
      await tick()
      if (gen !== transitionGen) return
      if (paletteOpen || valuePicker !== null || selectedNodeId !== null) return
      if (opts.direction === 'open') {
        const startId = opts.nextScopeId
          ? findLoopStartNode(graph, opts.nextScopeId)?.id
          : null
        if (startId) focusNodeById(startId)
        else surface?.focus()
      } else if (opts.heroNodeId && graph.nodes[opts.heroNodeId]) {
        focusNodeById(opts.heroNodeId)
      } else {
        surface?.focus()
      }
    }

    const canAnimate =
      typeof document !== 'undefined' &&
      typeof document.startViewTransition === 'function' &&
      !prefersReducedMotion &&
      Boolean(opts.heroNodeId)

    if (!canAnimate) {
      heroStageActive = false
      scopeTransitioning = false
      opts.apply()
      await tick()
      if (gen !== transitionGen) return
      restoreOrFitScopeViewport(nextKey)
      await routePostTransitionFocus()
      return
    }

    scopeTransitioning = true
    heroStageActive = opts.direction !== 'open'
    await tick()
    if (gen !== transitionGen) return

    let vt: ViewTransition
    try {
      vt = document.startViewTransition(async () => {
        if (gen !== transitionGen) return
        heroStageActive = opts.direction === 'open'
        opts.apply()
        await tick()
        if (gen !== transitionGen) return
        restoreOrFitScopeViewport(nextKey)
        await tick()
      })
    } catch {
      if (gen !== transitionGen) return
      heroStageActive = false
      scopeTransitioning = false
      opts.apply()
      await tick()
      if (gen !== transitionGen) return
      restoreOrFitScopeViewport(nextKey)
      await routePostTransitionFocus()
      return
    }

    await vt.finished
      .catch(() => undefined)
      .finally(() => {
        if (gen !== transitionGen) return
        heroStageActive = false
        scopeTransitioning = false
      })
    if (gen !== transitionGen) return
    await routePostTransitionFocus()
  }

  export function focusNode(
    nodeId: string,
    opts?: { pan?: boolean },
  ): boolean {
    return focusNodeById(nodeId, opts)
  }

  export function revealNode(
    nodeId: string,
    opts?: { center?: boolean; smooth?: boolean },
  ): void {
    focusedNodeId = nodeId
    engine?.setSelectedNodeFast(selectedNodeId, nodeId)
    const rect = layout.nodes[nodeId]
    if (!rect) return
    if (opts?.center && surfaceSize.width > 0 && surfaceSize.height > 0) {
      const usableHeight = Math.max(
        120,
        surfaceSize.height - bottomBarClearance(),
      )
      const maxFitZoom = Math.min(
        1.2,
        (surfaceSize.width - 96) / Math.max(1, rect.width),
        (usableHeight - 96) / Math.max(1, rect.height),
      )
      const targetZoom = Math.max(
        0.5,
        Math.min(Math.max(viewport.zoom, 0.85), maxFitZoom),
      )
      const target: Viewport = {
        zoom: targetZoom,
        x: surfaceSize.width / 2 - (rect.x + rect.width / 2) * targetZoom,
        y: usableHeight / 2 - (rect.y + rect.height / 2) * targetZoom,
      }
      clearZoomActivity()
      if (opts.smooth) animateViewportTo(target)
      else gestures.moveView(target, true)
      return
    }
    ensureNodeVisible(rect)
  }

  function focusNodeById(nodeId: string, opts?: { pan?: boolean }): boolean {
    focusedNodeId = nodeId
    engine?.setSelectedNodeFast(selectedNodeId, nodeId)
    const rect = layout.nodes[nodeId]
    if (rect && opts?.pan !== false) ensureNodeVisible(rect)
    surface?.focus({ preventScroll: true })
    return Boolean(rect)
  }

  function handleSurfacePointerDown(event: PointerEvent): void {
    keyboardEdgeActions = false
    const target = event.target instanceof HTMLElement ? event.target : null
    if (
      target?.closest(
        'button, input, .flow-canvas-bottom-bar, .flow-edge-actions',
      )
    ) {
      return
    }

    if (gestures.registerTouchDown(event)) return

    if (event.button === 1 || (event.button === 0 && spaceHeld)) {
      gestures.handleSurfacePointerDown(event)
      return
    }
    if (event.button !== 0 || !engine) {
      gestures.handleSurfacePointerDown(event)
      return
    }

    const pt = clientToCanvasPoint(event.clientX, event.clientY)
    const hit = engine.hitTest(pt, canEdit && !traceOverlay)

    if (hit.kind === 'port') {
      lastNodeClick = null
      suppressNextEmptyClick = true
      selectedEdgeId = null
      focusedNodeId = null
      gestures.handlePortPointerDown(hit.nodeId, hit.port, event)
      return
    }

    if (hit.kind === 'map_open') {
      lastNodeClick = null
      suppressNextEmptyClick = true
      selectedEdgeId = null
      focusedNodeId = null
      handleCardOpenMap(hit.nodeId)
      return
    }

    if (hit.kind === 'editable_port') {
      lastNodeClick = null
      suppressNextEmptyClick = true
      selectedEdgeId = null
      focusedNodeId = null
      editingPort = {
        nodeId: hit.nodeId,
        port: hit.port,
        initialLabel: hit.port.label,
        value: hit.port.label,
      }
      return
    }

    if (hit.kind === 'node') {
      suppressNextEmptyClick = true
      selectedEdgeId = null
      focusedNodeId = null
      engine.setSelectedNodeFast(hit.nodeId, null)
      onselect(hit.nodeId)
      if (canEdit && !traceOverlay) {
        gestures.handleNodeDragStart(hit.nodeId, event)
      } else {
        const now = performance.now()
        const isDouble =
          lastNodeClick !== null &&
          lastNodeClick.id === hit.nodeId &&
          now - lastNodeClick.at < 320
        lastNodeClick = isDouble ? null : { id: hit.nodeId, at: now }
        if (isDouble) {
          const node = graph.nodes[hit.nodeId]
          if (
            node &&
            isLoopContainerNode(node) &&
            canOpenMapList(node, graph, values, catalog)
          ) {
            handleCardOpenMap(hit.nodeId)
          } else {
            handleCardEdit(hit.nodeId)
          }
        }
      }
      return
    }

    if (hit.kind === 'edge') {
      lastNodeClick = null
      suppressNextEmptyClick = true
      focusedNodeId = null
      selectedEdgeId = selectedEdgeId === hit.edge.id ? null : hit.edge.id
      return
    }

    lastNodeClick = null
    suppressNextEmptyClick = false
    selectedEdgeId = null
    gestures.handleSurfacePointerDown(event)
  }

  function handleSurfacePointerMove(event: PointerEvent): void {
    gestures.handlePointerMove(event)
    if (!engine || panning || draggingNode || wireDrag) return
    if (event.pointerType === 'touch') return
    const target = event.target instanceof HTMLElement ? event.target : null
    if (target?.closest('.flow-edge-actions, button, input')) return

    const pt = clientToCanvasPoint(event.clientX, event.clientY)
    const hit = engine.hitTest(pt, canEdit && !traceOverlay)

    if (hit.kind === 'port') {
      cancelEdgeLeaveTimer()
      const nextKey = `${hit.nodeId}:${hit.port.side}:${hit.port.id}`
      hoveredPortKey = nextKey
      hoveredNodeId = hit.nodeId
      hoveredEdgeId = null
      cursorStyle = 'crosshair'
      engine.setHoverFast(hit.nodeId, null, nextKey)
    } else if (hit.kind === 'editable_port') {
      cancelEdgeLeaveTimer()
      hoveredPortKey = null
      hoveredNodeId = hit.nodeId
      hoveredEdgeId = null
      cursorStyle = 'text'
      engine.setHoverFast(hit.nodeId, null, null)
    } else if (hit.kind === 'node' || hit.kind === 'map_open') {
      cancelEdgeLeaveTimer()
      hoveredPortKey = null
      hoveredNodeId = hit.nodeId
      hoveredEdgeId = null
      cursorStyle = 'pointer'
      engine.setHoverFast(hit.nodeId, null, null)
    } else if (hit.kind === 'edge' && baseEdgeLod !== 'minimal') {
      cancelEdgeLeaveTimer()
      hoveredPortKey = null
      hoveredNodeId = null
      hoveredEdgeId = hit.edge.id
      cursorStyle = 'pointer'
      engine.setHoverFast(null, hit.edge.id, null)
    } else {
      hoveredPortKey = null
      hoveredNodeId = null
      cursorStyle = spaceHeld ? 'grab' : 'default'
      if (hoveredEdgeId) {
        scheduleEdgeHoverClear(hoveredEdgeId)
      } else {
        engine.setHoverFast(null, null, null)
      }
    }
  }

  function handleSurfacePointerLeave(): void {
    gestures.handlePointerLeave()
    hoveredNodeId = null
    hoveredPortKey = null
    if (hoveredEdgeId) {
      scheduleEdgeHoverClear(hoveredEdgeId)
    }
    engine?.setHoverFast(null, hoveredEdgeId, null)
  }

  function handleSurfaceClick(): void {
    if (suppressNextEmptyClick) {
      suppressNextEmptyClick = false
      return
    }
    gestures.handleSurfaceClick()
  }

  function handleSurfaceKeyDown(event: KeyboardEvent): void {
    if (editingPort) return
    if (event.key === 'Tab' && !keyboardEdgeActions) {
      flushSync(() => {
        keyboardEdgeActions = true
      })
    }
    if (
      event.key === 'ArrowRight' ||
      event.key === 'ArrowLeft' ||
      event.key === 'ArrowDown' ||
      event.key === 'ArrowUp'
    ) {
      const currentId =
        activeFocusId ?? selectedNodeId ?? scopeNodes[0]?.id ?? null
      if (!currentId) return
      const next = findSpatialNeighbor(layout, graph, currentId, event.key)
      if (!next) return
      event.preventDefault()
      if (selectedNodeId && selectedNodeId !== next) {
        onselect(null)
      }
      focusNodeById(next)
      const n = graph.nodes[next]
      if (n) announceStatus(nodeTitle(graph, values, n, catalog))
      return
    }

    const focusTarget = activeFocusId ?? selectedNodeId
    if (
      (event.key === 'Enter' || event.key === ' ') &&
      event.target === event.currentTarget &&
      focusTarget
    ) {
      event.preventDefault()
      const n = graph.nodes[focusTarget]
      if (
        n &&
        isLoopContainerNode(n) &&
        canOpenMapList(n, graph, values, catalog)
      ) {
        handleCardOpenMap(focusTarget)
      } else if (event.key === 'Enter') {
        handleCardEdit(focusTarget)
      } else {
        onselect(focusTarget)
      }
      return
    }

    if (event.key === '+' && canEdit && !traceOverlay && activeFocusId) {
      const node = graph.nodes[activeFocusId]
      if (node && surface) {
        event.preventDefault()
        event.stopPropagation()
        openPalette(
          {
            parentLoopId: activeScopeId ?? undefined,
            afterNodeId: node.id,
          },
          surface,
          event.key,
          nodeAnchorBox(node.id),
        )
      }
      return
    }

    if (
      (event.key === 'Delete' || event.key === 'Backspace') &&
      canEdit &&
      !traceOverlay &&
      focusTarget
    ) {
      event.stopPropagation()
      const node = graph.nodes[focusTarget]
      if (node && isDeletableNode(graph, node)) {
        event.preventDefault()
        const fallbackFocus =
          scopeNodes.find((n) => n.id !== focusTarget)?.id ?? null
        handleRemoveNode(focusTarget)
        if (fallbackFocus) focusNodeById(fallbackFocus)
      }
      return
    }

    if (event.key === 'Escape' && event.target === event.currentTarget) {
      selectedEdgeId = null
      focusedNodeId = null
      engine?.setSelectedNodeFast(null, null)
      if (selectedNodeId) {
        event.preventDefault()
        pendingConnect = null
        onselect(null)
      } else if (inMapScope) {
        event.preventDefault()
        onclosemap?.()
      } else {
        pendingConnect = null
        onselect(null)
      }
    }
  }
</script>

<div
  class="flow-canvas-shell"
  class:in-map-scope={inMapScope}
  class:scope-transitioning={scopeTransitioning}
  class:following={followed !== null}
  class:connecting={isConnecting}
  class:trace-active={traceOverlay !== null}
  style:--flow-follow={followed?.color}
  bind:this={shellEl}
>
  {#if inMapScope}
    {@const closeScopeLabel =
      activeMapNode?.kind === 'filter_list'
        ? 'Close filter canvas'
        : 'Close map canvas'}
    <div class="flow-map-scope-bar">
      <nav class="flow-map-breadcrumbs" aria-label="Map scope">
        <ol>
          <li>
            <button
              type="button"
              class="flow-map-crumb"
              onclick={() => onjumptoscope?.(0)}
            >
              {(flowName ?? graph.name).trim() || 'Flow'}
            </button>
          </li>
          {#each mapStack as mid, idx (mid)}
            {@const mNode = graph.nodes[mid]}
            {@const isCurrent = idx === mapStack.length - 1}
            {@const label = isLoopContainerNode(mNode)
              ? mapScopeBreadcrumbLabel(mNode, values, graph)
              : 'Map List'}
            <li>
              {#if isCurrent}
                <span class="flow-map-crumb current" aria-current="page">
                  {label}
                </span>
              {:else}
                <button
                  type="button"
                  class="flow-map-crumb"
                  onclick={() => onjumptoscope?.(idx + 1)}
                >
                  {label}
                </button>
              {/if}
            </li>
          {/each}
        </ol>
      </nav>

      {#if activeScopeTypePill}
        <span
          class="flow-map-scope-type"
          title={activeScopeTypeTitle ?? undefined}
        >
          {activeScopeTypePill}
        </span>
      {/if}

      {#if activeScopeTrace}
        {@const scopeTraceTone =
          activeScopeTrace.status === 'error'
            ? 'bad'
            : activeScopeTrace.status === 'ok'
              ? 'good'
              : 'neutral'}
        {@const scopeTraceIcon =
          activeScopeTrace.status === 'error'
            ? 'alert-circle'
            : activeScopeTrace.status === 'ok'
              ? 'timer'
              : 'clock'}
        {@const scopeTraceTitle =
          activeScopeTrace.status === 'skipped'
            ? 'Skipped — 0 items ran'
            : activeScopeTrace.status === 'unvisited'
              ? 'Not run in this trace'
              : activeScopeTrace.status === 'error'
                ? activeScopeTrace.durationUs !== null
                  ? `Failed in ${formatTraceDuration(activeScopeTrace.durationUs)}`
                  : 'Failed'
                : activeScopeTrace.durationUs !== null
                  ? `Ran in ${formatTraceDuration(activeScopeTrace.durationUs)}`
                  : 'Ran'}
        <Chip
          tone={scopeTraceTone}
          size="sm"
          icon={scopeTraceIcon}
          tabular
          title={scopeTraceTitle}
          class="flow-map-scope-trace"
        >
          {#if activeScopeTrace.status === 'skipped'}
            Skipped
          {:else if activeScopeTrace.status === 'unvisited'}
            Not run
          {:else if activeScopeTrace.status === 'error'}
            {activeScopeTrace.durationUs !== null
              ? `Failed · ${formatTraceDuration(activeScopeTrace.durationUs)}`
              : 'Failed'}
          {:else if activeScopeTrace.durationUs !== null}
            <span class="visually-hidden">{'Ran · '}</span>{formatTraceDuration(
              activeScopeTrace.durationUs,
            )}
          {:else}
            Ran
          {/if}
        </Chip>
      {/if}

      <button
        type="button"
        class="flow-map-scope-close"
        aria-label={closeScopeLabel}
        title={`${closeScopeLabel} (Esc)`}
        onclick={() => onclosemap?.()}
      >
        <Icon name="close" size={14} />
      </button>
    </div>
  {/if}

  <div
    class="flow-canvas-surface"
    class:space-pan={spaceHeld}
    class:panning
    class:dragging-node={isDraggingNode}
    class:dragging-wire={isDraggingWire}
    data-node-lod={baseNodeLod}
    data-edge-lod={baseEdgeLod}
    role="grid"
    tabindex="0"
    aria-label={inMapScope
      ? activeMapNode?.kind === 'filter_list'
        ? 'Filter List flow canvas'
        : 'Map List flow canvas'
      : 'Automation flow canvas'}
    bind:this={surface}
    style:cursor={panning || isDraggingNode
      ? 'grabbing'
      : isDraggingWire
        ? 'crosshair'
        : cursorStyle}
    style:view-transition-name={heroStageActive ? 'map-scope-hero' : undefined}
    use:gestures.wheel
    use:gestures.twoFingers
    onauxclick={gestures.handleAuxClick}
    onpointerdown={handleSurfacePointerDown}
    onpointermove={handleSurfacePointerMove}
    onpointerup={gestures.handlePointerUp}
    onpointercancel={gestures.handlePointerUp}
    onlostpointercapture={gestures.handleLostPointerCapture}
    onpointerleave={handleSurfacePointerLeave}
    onclick={handleSurfaceClick}
    onfocusin={(event) => {
      const target = event.target instanceof HTMLElement ? event.target : null
      if (target?.matches(':focus-visible')) {
        keyboardEdgeActions = true
      }
    }}
    onfocusout={(event) => {
      const next =
        event.relatedTarget instanceof HTMLElement ? event.relatedTarget : null
      if (!next || !surface?.contains(next)) {
        keyboardEdgeActions = false
        if (focusedNodeId !== null) {
          focusedNodeId = null
          engine?.setSelectedNodeFast(selectedNodeId, null)
        }
      }
    }}
    onkeydown={handleSurfaceKeyDown}
  >
    <canvas
      class="flow-canvas-layer"
      bind:this={mainCanvasEl}
      aria-hidden="true"
    ></canvas>

    {#each visibleTooltipEdges as edge (edge.id)}
      {@const edgeColor =
        edge.error || edge.errorFocused
          ? 'var(--bad)'
          : edge.kind === 'data'
            ? edgeDataColorVar(edge.valueTypeName)
            : 'var(--flow-edge-bool)'}
      <div
        class="flow-edge-type-tooltip"
        class:below={edge.tooltipPlacement === 'below'}
        data-edge-tooltip-id={edge.id}
        style:--edge-data-color={edgeColor}
        style:left={`${viewport.x + edge.midX * viewport.zoom}px`}
        style:top={`${
          viewport.y +
          edge.midY * viewport.zoom +
          (edge.tooltipPlacement === 'below' ? 22 : -22)
        }px`}
        aria-hidden="true"
      >
        {edge.label}
      </div>
    {/each}

    {#each mountedActionEdges as edge (edge.id)}
      {@const showInsert = checkEdgeInsertable(edge.id)}
      {@const isHovered = hoveredEdgeId === edge.id}
      {@const isVisible =
        selectedEdgeId === edge.id ||
        focusedEdgeId === edge.id ||
        (selectedNodeId !== null &&
          (edge.fromId === selectedNodeId || edge.toId === selectedNodeId)) ||
        (activeFocusId !== null &&
          (edge.fromId === activeFocusId || edge.toId === activeFocusId))}
      <div
        role="group"
        aria-label="Edge actions"
        class="flow-edge-actions"
        class:hovered={isHovered}
        class:visible={isVisible}
        class:has-insert={showInsert}
        data-edge-actions-id={edge.id}
        style:left={`${viewport.x + edge.midX * viewport.zoom}px`}
        style:top={`${viewport.y + edge.midY * viewport.zoom}px`}
        onpointerenter={() => {
          cancelEdgeLeaveTimer()
          hoveredEdgeId = edge.id
          engine?.setHoverFast(null, edge.id, null)
        }}
        onpointerleave={() => {
          scheduleEdgeHoverClear(edge.id)
        }}
        onfocusin={() => {
          focusedEdgeId = edge.id
        }}
        onfocusout={(event) => {
          const next =
            event.relatedTarget instanceof HTMLElement
              ? event.relatedTarget
              : null
          if (!next?.closest(`[data-edge-actions-id="${CSS.escape(edge.id)}"]`)) {
            if (focusedEdgeId === edge.id) focusedEdgeId = null
          }
        }}
      >
        {#if showInsert}
          <button
            type="button"
            class="flow-edge-insert-btn"
            class:flow-edge-insert-bool={edge.kind === 'bool'}
            class:flow-edge-insert-data={edge.kind === 'data'}
            data-edge-id={edge.id}
            data-edge-kind={edge.kind}
            data-from-node={edge.fromId}
            data-to-node={edge.toId}
            data-to-port={edge.toPortId}
            aria-label={edge.insertAriaLabel}
            title={edge.insertAriaLabel}
            onpointerdown={(event) => event.stopPropagation()}
            onclick={(event) => {
              event.stopPropagation()
              openEdgeSplicePalette(edge.id, event.currentTarget)
            }}
          >
            <Icon name="plus" size={12} />
          </button>
        {/if}
        <button
          type="button"
          class="flow-edge-disconnect-btn"
          data-disconnect-edge-id={edge.id}
          aria-label={edge.disconnectAriaLabel}
          title={edge.disconnectAriaLabel}
          onpointerdown={(event) => event.stopPropagation()}
          onclick={(event) => {
            event.stopPropagation()
            selectedEdgeId = null
            hoveredEdgeId = null
            ondisconnectedge(edge.id)
          }}
        >
          <Icon name="close" size={11} />
        </button>
      </div>
    {/each}

    {#if draftWire?.feedback}
      <div
        class="flow-wire-feedback"
        role="status"
        style:left={`${viewport.x + draftWire.feedback.x * viewport.zoom}px`}
        style:top={`${viewport.y + draftWire.feedback.y * viewport.zoom}px`}
      >
        {draftWire.feedback.text}
      </div>
    {/if}

    {#if editingPort}
      {@const editRect = layout.nodes[editingPort.nodeId]}
      {#if editRect}
        <input
          use:focusAndSelectOnce
          class="flow-port-inline-input"
          type="text"
          aria-label={editingPort.port.id.startsWith('input:')
            ? `Input name for ${editingPort.port.label}`
            : `Field name for ${editingPort.port.label}`}
          bind:value={editingPort.value}
          style:left={`${viewport.x + (editRect.x + 12) * viewport.zoom}px`}
          style:top={`${viewport.y + (editRect.y + editingPort.port.offsetY - 11) * viewport.zoom}px`}
          style:width={`${Math.max(72, Math.round(104 * viewport.zoom))}px`}
          onpointerdown={(event) => event.stopPropagation()}
          oninput={(event) => {
            if (!editingPort || !onrenameport) return
            const val = event.currentTarget.value
            editingPort.value = val
            if (val.trim()) {
              onrenameport(editingPort.nodeId, editingPort.port.id, val)
            }
          }}
          onkeydown={(event) => {
            event.stopPropagation()
            if (event.key === 'Enter') {
              event.preventDefault()
              commitPortRename()
            } else if (event.key === 'Escape') {
              event.preventDefault()
              cancelPortRename()
            }
          }}
          onblur={commitPortRename}
        />
      {/if}
    {/if}

    {#each remoteOverlayBadges as badge (`${badge.nodeId}:${badge.editingInside ? 'in' : 'sel'}`)}
      <div
        class="flow-remote-badges-overlay"
        data-remote-node-id={badge.nodeId}
        style:left={`${viewport.x + badge.x * viewport.zoom}px`}
        style:top={`${viewport.y + badge.y * viewport.zoom}px`}
        aria-hidden="true"
      >
        {#each badge.people as person (person.clientId)}
          <span
            class="flow-remote-badge-pill"
            data-flow-remote-selection={!badge.editingInside ? person.name : undefined}
            data-map-inside-editor={badge.editingInside ? person.name : undefined}
            style:background={person.color}
          >
            <MemberAvatar name={person.name} avatarUrl={person.avatar} />
            <span>{badge.editingInside ? `${person.name} (inside)` : person.name}</span>
          </span>
        {/each}
      </div>
    {/each}

    {#each scopedRemotePointers as pointer (pointer.clientId)}
      <div
        class="flow-remote-pointer"
        data-flow-pointer={pointer.name}
        aria-hidden="true"
        style:transform={`translate(${viewport.x + pointer.x * viewport.zoom}px, ${viewport.y + pointer.y * viewport.zoom}px)`}
        style:color={pointer.color}
      >
        <Icon name="cursor" />
        <span
          class="flow-remote-pointer-name"
          style:background={pointer.color}
        >
          <span class="flow-remote-pointer-avatar">
            <MemberAvatar name={pointer.name} avatarUrl={pointer.avatar} />
          </span>
          <span>{pointer.name}</span>
        </span>
      </div>
    {/each}
  </div>

  {#if wireNotice}
    <div class="flow-wire-notice" role="status">
      <Icon name="alert-circle" size={13} />
      <span>{wireNotice}</span>
      <button
        type="button"
        class="flow-node-action-btn"
        aria-label="Dismiss connection message"
        onclick={() => (wireNotice = null)}
      >
        <Icon name="close" size={12} />
      </button>
    </div>
  {:else if pendingConnect}
    <div class="flow-wire-notice info" role="status">
      <FlowIcon name="info" size={13} />
      <span>Select a highlighted input port to connect (Esc to cancel)</span>
      <button
        type="button"
        class="flow-node-action-btn"
        aria-label="Cancel connection"
        onclick={() => (pendingConnect = null)}
      >
        <Icon name="close" size={12} />
      </button>
    </div>
  {/if}

  {#if followed}
    <div
      class="flow-following-banner"
      role="status"
      style:background={followed.color}
    >
      <span>Following {followed.name}</span>
      <button
        type="button"
        class="flow-following-stop"
        aria-label={`Stop following ${followed.name}`}
        onclick={() => onstopfollow?.()}
      >
        Stop following
      </button>
    </div>
  {/if}

  {#if ontoggleexpanded}
    <button
      type="button"
      class="flow-expand-btn"
      aria-label={expanded ? 'Exit fullscreen' : 'Fullscreen'}
      aria-pressed={expanded ? 'true' : 'false'}
      title={expanded ? 'Exit fullscreen (Esc)' : 'Fullscreen'}
      onclick={ontoggleexpanded}
    >
      <Icon name={expanded ? 'collapse' : 'expand'} size={16} />
    </button>
  {/if}

  <FlowToolbar
    bind:this={toolbarRef}
    zoom={viewport.zoom}
    {canEdit}
    {canUndo}
    {canRedo}
    {isMacPlatform}
    {isFormula}
    {inMapScope}
    {atNodeLimit}
    {prefersReducedMotion}
    {wireMotionPaused}
    wireAnimationAvailable={layout.edges.length <= MAX_ANIMATED_WIRE_EDGES}
    onzoomstep={gestures.zoomStep}
    onresetzoom={gestures.resetZoom}
    onfit={handleFitClick}
    ontidy={handleTidy}
    {onundo}
    {onredo}
    ontogglewiremotion={() => (wireMotionPaused = !wireMotionPaused)}
    onaddstep={(kind) =>
      onaddstep(activeScopeId ? { parentLoopId: activeScopeId } : {}, kind)}
    onopenfilteredpalette={(mode, anchor) =>
      openPalette(
        {
          parentLoopId: activeScopeId ?? undefined,
          filterGroups: toolbarPaletteGroupsFor(mode),
        },
        anchor,
      )}
  />

  <FlowNodePalette
    open={paletteOpen}
    openedByKey={paletteOpenedByKey}
    options={paletteOptions}
    {values}
    graphMode={graph.mode}
    spliceSteps={paletteSpliceSteps}
    dropSteps={paletteDropSteps}
    anchorRect={paletteAnchor}
    boundsRect={canvasBoundsRect}
    onselect={handlePaletteSelect}
    onselectstep={handlePaletteSpliceSelect}
    onselectdrop={handlePaletteDropSelect}
    onclose={() => closePalette(true)}
  />

  <FlowValuePickerPopover
    picker={valuePicker}
    {graph}
    {values}
    {catalog}
    {surface}
    canSpawnConstant={Boolean(onspawnconstantforport)}
    allowBlockDrop={Boolean(oncreatedropnode)}
    onselectpill={chooseValuePickerPill}
    onselectcreate={chooseValuePickerCreate}
    onclose={closeValuePicker}
  />
</div>
