<!--
  @component
  Graph-First interactive pan/zoom Visual Automation Flow Canvas (DR-0077,
  FR-AUTO-229–FR-AUTO-237):
  - Explicit non-moving node coordinates on a 20px dot grid (`FLOW_GRID_SIZE`,
    `Alt` bypasses snap) and explicit port-to-port edges (zero `lanes[]`, zero
    "Rule 1 / Rule 2 / + Add rule" chrome, zero floating `+ Add step` button)
  - Distinct WCAG-verified category & data-type accents across Value cards,
    magnetic ports, wires, and per-type SVG arrowheads
  - Bidirectional drag-to-connect (`out -> in` AND pull-out `in -> out` or empty
    space to open the searchable, viewport-clamped `Connect a value` popover)
    plus click/keyboard port wiring and type-checked `+` wire splicing
  - Canvas island bottom controls (`-`/`+`/`F`/`T` single Tidy) + Block Add Bar
    with single-key shortcuts (`1`–`8`, including `+ Plugin`) and corner keycaps
  - Zero accidental text selection during canvas pan, node drag, or wire drag
  - FR-AUTO-235 real-time Flow Awareness (pointers, multi-user selection rings, Follow)
-->
<script lang="ts">
  import { onDestroy, onMount, tick, untrack } from 'svelte'
  import type { PluginCatalog } from '@/lib/api/plugins'
  import { announceStatus } from '@/lib/app/core/notices.svelte'
  import type {
    AwarenessFlowPointer,
    AwarenessFlowSelection,
    AwarenessFlowView,
  } from '@/lib/collab/awareness'
  import type { ExpressionValues } from '@/lib/models/automations/expressionValues'
  import Icon from '@/lib/components/common/Icon.svelte'
  import MemberAvatar from '@/lib/components/common/MemberAvatar.svelte'
  import {
    type AutomationProblem,
    type DslType,
    scheduleDescription,
    scheduleTrigger,
  } from '@/lib/models/automations/automations'
  import {
    followViewport,
    type Point,
    type Rect,
    recenter,
    revealViewport,
    stepZoom,
    toCanvasPoint,
    type Viewport,
    viewOf,
    zoomAt,
  } from '@/lib/models/canvas/canvas'
  import {
    type AddableNodeKind,
    type ConditionOperator,
    canAddNodeKind,
    canConnectPorts,
    compactTypeLabel,
    compareNodeIds,
    compatibleDataPillsForPort,
    type DataPill,
    type DroppableStep,
    droppableStepsForPort,
    effectiveActionTarget,
    type FlowGraph,
    type FlowNode,
    type ForEachNode,
    findLoopEndNode,
    findLoopStartNode,
    flowTypeLabel,
    type InsertableStep,
    incomingBoolEdges,
    incomingDataEdge,
    insertableStepsBetween,
    insertableStepsForTypes,
    isLoopContainerNode,
    isLoopReadOnly,
    isTriggerSpecificRef,
    loopContainerItemName,
    MAX_FLOW_NODES,
    type MapListNode,
    mapListDefaultLabel,
    type NodePort,
    type NodePosition,
    nodeSummary,
    type PortConnectionCheck,
    type PortKind,
    resolveMapListOutputType,
    resolvePortExpectedType,
    resolveValueRefType,
    resolveValueSourceType,
    type SlotValue,
    targetDisplayName,
    triggerScopeOf,
    upstreamTriggerIds,
    type ValuePortCreateOption,
    type ValueRef,
    valueCreateOptionsForPort,
    valueSourceDisplayLabel,
  } from '@/lib/models/automations/flowGraph'
  import {
    cubicBezierPath,
    FLOW_GRID_SIZE,
    type FlowLayout,
    NODE_HEIGHT,
    NODE_PORT_Y,
    NODE_WIDTH,
    snapToFlowGrid,
    VALUE_NODE_HEIGHT,
    VALUE_NODE_WIDTH,
  } from '@/lib/models/automations/flowLayout'
  import FlowEdgeSvg, {
    type FlowDraftWire,
    type FlowEdgeRenderItem,
  } from './FlowEdgeSvg.svelte'
  import FlowIcon, { type FlowIconName } from './FlowIcon.svelte'
  import FlowLoopContainer from './FlowLoopContainer.svelte'
  import FlowNodeCard, {
    type FlowCardCategory,
    type FlowPortVisualState,
    type FlowRemoteSelector,
  } from './FlowNodeCard.svelte'
  import FlowNodePalette, { buildPaletteOptions } from './FlowNodePalette.svelte'

  interface PaletteTarget {
    parentLoopId?: string
    afterNodeId?: string
    filterKinds?: readonly AddableNodeKind[]
  }

  interface AnchorBox {
    left: number
    top: number
    bottom: number
    right: number
  }

  interface ValuePickerState {
    nodeId: string
    portId: string
    dropPos: NodePosition
    anchorRect: AnchorBox
    /** Present when opened by pulling a wire into empty space (keeps ghost preview wire visible). */
    ghostWire?: {
      anchorCanvas: Point
      dropCanvas: Point
      valueTypeName?: string
    }
  }

  interface Props {
    graph: FlowGraph
    layout: FlowLayout
    values: ExpressionValues
    catalog: PluginCatalog | null
    problemsByNode: Readonly<Record<string, AutomationProblem[]>>
    errorNodeIds?: ReadonlySet<string>
    errorEdgeIds?: ReadonlySet<string>
    focusedErrorNodeIds?: ReadonlySet<string>
    focusedErrorEdgeIds?: ReadonlySet<string>
    collisionNodeIds: ReadonlySet<string>
    selectedNodeId: string | null
    canEdit: boolean
    /** FR-AUTO-235: remote collaborators' live pointers, selections, and followed view. */
    remotePointers?: readonly AwarenessFlowPointer[]
    remoteSelections?: readonly AwarenessFlowSelection[]
    followed?: AwarenessFlowView | null
    onselect: (nodeId: string | null) => void
    onaddstep: (
      target: { parentLoopId?: string; afterNodeId?: string; pos?: NodePosition },
      kind: AddableNodeKind,
    ) => void
    onaddtrigger: () => void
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
    onpointer?: (point: { x: number; y: number } | null) => void
    onview?: (view: { x: number; y: number; zoom: number } | null) => void
    onstopfollow?: () => void
  }

  let {
    graph,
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
    canEdit,
    remotePointers = [],
    remoteSelections = [],
    followed = null,
    onselect,
    onaddstep,
    onaddtrigger,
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
    onpointer,
    onview,
    onstopfollow,
  }: Props = $props()

  let surface = $state<HTMLDivElement | null>(null)
  let bottomBarContainerEl = $state<HTMLDivElement | null>(null)
  let toolbarEl = $state<HTMLDivElement | null>(null)
  let blockBarEl = $state<HTMLDivElement | null>(null)
  let transformBtnEl = $state<HTMLButtonElement | null>(null)
  let actionBtnEl = $state<HTMLButtonElement | null>(null)
  let pluginBtnEl = $state<HTMLButtonElement | null>(null)
  let surfaceSize = $state({ width: 960, height: 560 })
  let viewport = $state<Viewport>({ x: 32, y: 40, zoom: 1 })
  let hasInitialFit = false

  let spaceHeld = $state(false)
  let panning = $state(false)
  let wireMotionPaused = $state(false)
  let prefersReducedMotion = $state(false)

  $effect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)')
    prefersReducedMotion = mq.matches
    const onChange = (event: MediaQueryListEvent) => {
      prefersReducedMotion = event.matches
    }
    mq.addEventListener('change', onChange)
    return () => mq.removeEventListener('change', onChange)
  })
  let panStart: {
    pointerId: number
    button: 0 | 1
    clientX: number
    clientY: number
    x: number
    y: number
    moved: boolean
  } | null = null
  const touches = new Map<number, Point>()
  let pinch: {
    ids: [number, number]
    origin: Viewport
    mid: Point
    distance: number
  } | null = null
  let suppressCanvasClick = false

  let draggingNode = $state<{
    nodeId: string
    pointerId: number
    startClientX: number
    startClientY: number
    originX: number
    originY: number
    moved: boolean
  } | null>(null)

  // Bidirectional drag-to-connect state (`out -> in` AND pull-out `in -> out` or empty canvas)
  let wireDrag = $state<{
    direction: 'out' | 'in'
    anchorNodeId: string
    anchorPortId: string
    portKind: PortKind
    portValueTypeName?: string
    pointerId: number
    startClientX: number
    startClientY: number
    anchorCanvas: Point
    currentCanvas: Point
    moved: boolean
    hoverTarget: {
      nodeId: string
      portId: string
      snapCanvas: Point
      check: PortConnectionCheck
    } | null
  } | null>(null)

  // Keyboard & single-click port connection state (`drag` guide: single-pointer alternative)
  let pendingConnect = $state<{
    fromNodeId: string
    fromPortId: string
    portKind: PortKind
  } | null>(null)

  let wireNotice = $state<string | null>(null)
  let wireNoticeTimer: ReturnType<typeof setTimeout> | null = null

  let hoveredNodeId = $state<string | null>(null)
  let focusedNodeId = $state<string | null>(null)
  let touchDeleteNodeId = $state<string | null>(null)
  let lastSelectedId = untrack(() => selectedNodeId)
  let lastNodeCount = untrack(() => Object.keys(graph.nodes).length)

  // Searchable Connect-a-Value popover state (pull-out from data input port or click on Condition Input)
  let valuePicker = $state<ValuePickerState | null>(null)
  let valuePickerQuery = $state('')
  let valuePickerPanel = $state<HTMLDivElement | null>(null)
  let valuePickerInput = $state<HTMLInputElement | null>(null)
  let valuePickerTriggerEl: HTMLElement | null = null

  function clearTextSelection(): void {
    if (typeof window === 'undefined') return
    const sel = window.getSelection?.()
    if (sel && !sel.isCollapsed) sel.removeAllRanges()
  }

  function capturePointer(pointerId: number): void {
    try {
      surface?.setPointerCapture?.(pointerId)
    } catch {
      // Synthetic PointerEvents or released pointers throw NotFoundError in Chromium.
    }
  }

  function releasePointer(pointerId: number): void {
    try {
      if (surface?.hasPointerCapture?.(pointerId)) {
        surface.releasePointerCapture(pointerId)
      }
    } catch {
      // Capture may already have been lost.
    }
  }

  function showWireNotice(message: string): void {
    wireNotice = message
    announceStatus(message)
    if (wireNoticeTimer) clearTimeout(wireNoticeTimer)
    wireNoticeTimer = setTimeout(() => {
      wireNotice = null
    }, 4500)
  }

  const topLevelNodes = $derived.by(() =>
    Object.values(graph.nodes)
      .filter((n) => !n.parentLoopId || !graph.nodes[n.parentLoopId])
      .sort((a, b) => compareNodeIds(a.id, b.id)),
  )

  function containerInnerChildren(container: ForEachNode | MapListNode): FlowNode[] {
    const ordered: FlowNode[] = []
    const seen = new Set<string>()
    const pushNode = (node: FlowNode | undefined) => {
      if (!node || node.parentLoopId !== container.id || isLoopContainerNode(node)) return
      if (seen.has(node.id)) return
      seen.add(node.id)
      ordered.push(node)
    }

    pushNode(findLoopStartNode(graph, container.id))
    for (const node of Object.values(graph.nodes)
      .filter(
        (n) =>
          n.parentLoopId === container.id &&
          n.kind === 'value_source' &&
          !container.bodyNodeIds.includes(n.id),
      )
      .sort((a, b) => compareNodeIds(a.id, b.id))) {
      pushNode(node)
    }
    for (const bid of container.bodyNodeIds) {
      pushNode(graph.nodes[bid])
    }
    for (const node of Object.values(graph.nodes)
      .filter(
        (n) =>
          n.parentLoopId === container.id &&
          n.kind !== 'loop_start' &&
          n.kind !== 'loop_end' &&
          !isLoopContainerNode(n),
      )
      .sort((a, b) => compareNodeIds(a.id, b.id))) {
      pushNode(node)
    }
    pushNode(findLoopEndNode(graph, container.id))
    return ordered
  }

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

  // + Add Step / Wire Splice / Data->Bool Bridge popover state
  let paletteOpen = $state(false)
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
  let paletteAnchor = $state<AnchorBox | null>(null)
  let paletteTriggerEl: HTMLElement | null = null

  /**
   * Returns type-checked Condition operators when wiring a data-producing block
   * (`value_source` / `transform`) into a boolean input (`logic_gate` `in:*` or
   * top-level action `gate`), respecting `FR-AUTO-236` shared-trigger gating.
   */
  function bridgeStepsBetween(
    fromNodeId: string,
    fromPortId: string,
    toNodeId: string,
    toPortId: string,
  ): InsertableStep[] | null {
    if (!oninsertbridge || fromNodeId === toNodeId) return null
    if (graph.mode === 'formula') return null
    const fromNode = graph.nodes[fromNodeId]
    const toNode = graph.nodes[toNodeId]
    if (!fromNode || !toNode) return null
    if (fromNode.parentLoopId || toNode.parentLoopId) return null

    let srcRef: ValueRef | null = null
    if (fromNode.kind === 'value_source' && !fromNode.value && fromPortId === 'out') {
      srcRef = fromNode.ref
    } else if (fromNode.kind === 'map_list' && fromPortId === 'out') {
      srcRef = { kind: 'transform_output', nodeId: fromNode.id }
    } else if (fromNode.kind === 'transform') {
      if (fromPortId === 'out') {
        srcRef = { kind: 'transform_output', nodeId: fromNode.id }
      } else if (fromPortId.startsWith('field_out:')) {
        srcRef = {
          kind: 'transform_output',
          nodeId: fromNode.id,
          field: fromPortId.slice('field_out:'.length),
        }
      } else if (fromPortId.startsWith('col_out:')) {
        srcRef = {
          kind: 'transform_output',
          nodeId: fromNode.id,
          column: fromPortId.slice('col_out:'.length),
        }
      } else {
        return null
      }
    } else {
      return null
    }

    // Never bridge trigger-specific outputs onto a branch without a single watched value scope (FR-AUTO-236).
    if (
      isTriggerSpecificRef(srcRef) &&
      upstreamTriggerIds(graph, toNodeId).length > 0 &&
      !triggerScopeOf(graph, toNodeId, values)
    ) {
      return null
    }

    const isActionNode =
      toNode.kind === 'set' ||
      toNode.kind === 'append' ||
      toNode.kind === 'for_each' ||
      toNode.kind === 'call'
    const isValidBoolTarget =
      (toNode.kind === 'logic_gate' &&
        (toPortId === 'in:add' || /^in:\d+$/.test(toPortId)) &&
        !(
          toNode.op === 'not' &&
          toPortId === 'in:add' &&
          incomingBoolEdges(graph, toNode.id).length >= 1
        )) ||
      (isActionNode && toPortId === 'gate')
    if (!isValidBoolTarget) return null

    const sourceType = resolveValueRefType(srcRef, graph, values, catalog)
    const steps = insertableStepsForTypes(sourceType, { type: 'boolean' }, {
      targetPortKind: 'bool',
      laneIsFormula: false,
      inLoop: false,
      values,
      sourceRef: srcRef,
      graph,
      targetNode: toNode,
      targetPortId: toPortId,
      catalog,
    })
    return steps.length > 0 ? steps : null
  }

  function sharedBridgeBlockReason(
    fromNodeId: string,
    fromPortId: string,
    toNodeId: string,
    toPortId: string,
  ): string | null {
    const fromNode = graph.nodes[fromNodeId]
    const toNode = graph.nodes[toNodeId]
    if (!fromNode || !toNode) return null
    const srcRef: ValueRef | null =
      fromNode.kind === 'value_source' && !fromNode.value && fromPortId === 'out'
        ? fromNode.ref
        : fromNode.kind === 'transform' &&
            (fromPortId === 'out' ||
              fromPortId.startsWith('field_out:') ||
              fromPortId.startsWith('col_out:'))
          ? {
              kind: 'transform_output',
              nodeId: fromNode.id,
              ...(fromPortId.startsWith('field_out:')
                ? { field: fromPortId.slice('field_out:'.length) }
                : {}),
              ...(fromPortId.startsWith('col_out:')
                ? { column: fromPortId.slice('col_out:'.length) }
                : {}),
            }
          : null
    if (!srcRef || !isTriggerSpecificRef(srcRef)) return null
    const isBoolTarget =
      toNode.kind === 'logic_gate' ||
      ((toNode.kind === 'set' ||
        toNode.kind === 'append' ||
        toNode.kind === 'for_each' ||
        toNode.kind === 'call') &&
        toPortId === 'gate')
    if (
      isBoolTarget &&
      upstreamTriggerIds(graph, toNodeId).length > 0 &&
      !triggerScopeOf(graph, toNodeId, values)
    ) {
      return 'Trigger-specific outputs (old/added/removed/edited) require a single trigger (or triggers watching the same value)'
    }
    return null
  }

  const activeFocusId = $derived.by(() => {
    if (focusedNodeId && graph.nodes[focusedNodeId]) return focusedNodeId
    if (selectedNodeId && graph.nodes[selectedNodeId]) return selectedNodeId
    return topLevelNodes[0]?.id ?? null
  })

  const highlightedNodeId = $derived(hoveredNodeId ?? selectedNodeId ?? activeFocusId)

  const paletteOptions = $derived(
    paletteTarget
      ? buildPaletteOptions(graph, {
          parentLoopId: paletteTarget.parentLoopId,
          afterNodeId: paletteTarget.afterNodeId,
          catalog,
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
    // Re-read whenever palette opens or surface resizes
    if (!paletteOpen || !surface) return null
    const r = surface.getBoundingClientRect()
    return r.width > 0 && r.height > 0
      ? { left: r.left, top: r.top, right: r.right, bottom: r.bottom }
      : null
  })

  // Connect-a-Value popover data & viewport-clamped position
  const valuePickerTargetNode = $derived(
    valuePicker ? (graph.nodes[valuePicker.nodeId] ?? null) : null,
  )

  const valuePickerIsTargetPort = $derived(
    Boolean(
      valuePicker &&
        valuePickerTargetNode &&
        (valuePickerTargetNode.kind === 'set' || valuePickerTargetNode.kind === 'append') &&
        valuePicker.portId === 'target',
    ),
  )

  const valuePickerExpectedType = $derived.by((): DslType | null => {
    if (!valuePicker || !valuePickerTargetNode) return null
    return resolvePortExpectedType(
      valuePickerTargetNode,
      valuePicker.portId,
      graph,
      values,
      catalog,
    )
  })

  const valuePickerCreateOptions = $derived.by((): ValuePortCreateOption[] => {
    if (!valuePicker || !valuePickerTargetNode || valuePickerIsTargetPort || !onspawnconstantforport) {
      return []
    }
    const options = valueCreateOptionsForPort(
      graph,
      valuePicker.nodeId,
      valuePicker.portId,
      values,
      catalog,
      { allowBlockDrop: Boolean(oncreatedropnode) },
    )
    const q = valuePickerQuery.trim().toLowerCase()
    if (!q) return options
    return options.filter(
      (opt) =>
        opt.title.toLowerCase().includes(q) ||
        opt.detail.toLowerCase().includes(q) ||
        opt.typeLabel.toLowerCase().includes(q) ||
        opt.keywords.includes(q),
    )
  })

  const valuePickerPills = $derived.by((): DataPill[] => {
    if (!valuePicker || !valuePickerTargetNode) return []
    const compatible = compatibleDataPillsForPort(
      graph,
      valuePicker.nodeId,
      valuePicker.portId,
      values,
      catalog,
    )
    const q = valuePickerQuery.trim().toLowerCase()
    if (!q) return compatible
    return compatible.filter(
      (pill) =>
        pill.label.toLowerCase().includes(q) ||
        pill.detail.toLowerCase().includes(q) ||
        pill.typeLabel.toLowerCase().includes(q) ||
        compactTypeLabel(pill.type).toLowerCase().includes(q),
    )
  })

  const VALUE_PICKER_GROUPS: ReadonlyArray<{ id: DataPill['group']; title: string }> = [
    { id: 'trigger', title: 'Trigger Outputs' },
    { id: 'upstream', title: 'Upstream Transforms & Plugins' },
    { id: 'loop', title: 'Loop Item Fields' },
    { id: 'page', title: 'Page Values' },
    { id: 'time', title: 'Time' },
  ]

  const valuePickerGrouped = $derived(
    VALUE_PICKER_GROUPS.map((g) => ({
      ...g,
      items: valuePickerPills.filter((pill) => pill.group === g.id),
    })).filter((section) => section.items.length > 0),
  )

  const valuePickerPosition = $derived.by(() => {
    if (!valuePicker || typeof window === 'undefined') {
      return { left: 24, top: 80 }
    }
    const anchor = valuePicker.anchorRect
    const surfBox = surface?.getBoundingClientRect()
    const minLeft = surfBox && surfBox.width > 0 ? Math.max(12, Math.round(surfBox.left) + 8) : 12
    const maxRight =
      surfBox && surfBox.width > 0
        ? Math.min(window.innerWidth - 12, Math.round(surfBox.right) - 8)
        : window.innerWidth - 12
    const minTop = surfBox && surfBox.height > 0 ? Math.max(12, Math.round(surfBox.top) + 8) : 12
    const maxBottom =
      surfBox && surfBox.height > 0
        ? Math.min(window.innerHeight - 12, Math.round(surfBox.bottom) - 8)
        : window.innerHeight - 12
    const availW = Math.max(220, maxRight - minLeft)
    const width = Math.min(340, availW)
    const maxHeight = Math.min(420, Math.max(200, maxBottom - minTop))
    const left = Math.max(minLeft, Math.min(anchor.left, maxRight - width))
    const fitsBelow = anchor.bottom + maxHeight + 6 <= maxBottom
    const fitsAbove = anchor.top - maxHeight - 6 >= minTop
    const rawTop = fitsBelow
      ? anchor.bottom + 6
      : fitsAbove
        ? anchor.top - maxHeight - 6
        : maxBottom - maxHeight
    const top = Math.max(minTop, Math.min(rawTop, maxBottom - maxHeight))
    return { left, top }
  })

  $effect(() => {
    if (!valuePicker) {
      valuePickerQuery = ''
      return
    }
    void tick().then(() => valuePickerInput?.focus({ preventScroll: true }))
  })

  $effect(() => {
    if (!valuePicker) return
    const handleDocPointerDown = (event: PointerEvent) => {
      if (valuePickerPanel && !valuePickerPanel.contains(event.target as Node)) {
        closeValuePicker(false)
      }
    }
    const handleDocKeydown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        closeValuePicker(true)
      }
    }
    document.addEventListener('pointerdown', handleDocPointerDown, true)
    document.addEventListener('keydown', handleDocKeydown, true)
    return () => {
      document.removeEventListener('pointerdown', handleDocPointerDown, true)
      document.removeEventListener('keydown', handleDocKeydown, true)
    }
  })

  // Compute port highlight states across all nodes while dragging or keyboard-connecting a wire
  const portStatesByNode = $derived.by(() => {
    const byNode: Record<string, Record<string, FlowPortVisualState>> = {}

    if (wireDrag?.direction === 'in') {
      byNode[wireDrag.anchorNodeId] = { [`in:${wireDrag.anchorPortId}`]: 'active' }
      for (const [nodeId, rect] of Object.entries(layout.nodes)) {
        for (const port of rect.ports) {
          if (port.side !== 'out') continue
          const check = canConnectPorts(
            graph,
            nodeId,
            port.id,
            wireDrag.anchorNodeId,
            wireDrag.anchorPortId,
            values,
            catalog,
          )
          let map = byNode[nodeId]
          if (!map) {
            map = {}
            byNode[nodeId] = map
          }
          map[`out:${port.id}`] = check.ok ? 'compatible' : 'incompatible'
        }
      }
      return byNode
    }

    const src =
      wireDrag?.direction === 'out'
        ? { fromNodeId: wireDrag.anchorNodeId, fromPortId: wireDrag.anchorPortId }
        : pendingConnect
          ? { fromNodeId: pendingConnect.fromNodeId, fromPortId: pendingConnect.fromPortId }
          : null
    if (!src) return byNode

    byNode[src.fromNodeId] = { [`out:${src.fromPortId}`]: 'active' }
    for (const [nodeId, rect] of Object.entries(layout.nodes)) {
      for (const port of rect.ports) {
        if (port.side !== 'in') continue
        const check = canConnectPorts(
          graph,
          src.fromNodeId,
          src.fromPortId,
          nodeId,
          port.id,
          values,
          catalog,
        )
        const bridgeable =
          !check.ok &&
          bridgeStepsBetween(src.fromNodeId, src.fromPortId, nodeId, port.id) !== null
        let map = byNode[nodeId]
        if (!map) {
          map = {}
          byNode[nodeId] = map
        }
        map[`in:${port.id}`] = check.ok || bridgeable ? 'compatible' : 'incompatible'
      }
    }
    return byNode
  })

  // FR-AUTO-255: highlight offending input ports directly on cards when an error edge terminates there.
  const errorPortsByNode = $derived.by(() => {
    const byNode: Record<string, Record<string, string>> = {}
    if (errorEdgeIds.size === 0) return byNode
    for (const laid of layout.edges) {
      if (!errorEdgeIds.has(laid.edge.id)) continue
      const targetId = laid.edge.toNodeId
      const targetProblems = problemsByNode[targetId] ?? []
      const msg =
        targetProblems[0]?.message ??
        (laid.dataType ? `Incompatible connection (${laid.dataType})` : 'Connection issue')
      let map = byNode[targetId]
      if (!map) {
        map = {}
        byNode[targetId] = map
      }
      map[`in:${laid.toPortId}`] = msg
    }
    return byNode
  })

  function problemSummary(problems: readonly AutomationProblem[]): string | null {
    if (problems.length === 0) return null
    const seen = new Set<string>()
    const messages: string[] = []
    for (const p of problems) {
      const msg = p.message.trim()
      const key = msg.toLowerCase()
      if (!msg || seen.has(key)) continue
      seen.add(key)
      messages.push(msg)
    }
    return messages.length > 0 ? messages.join(' • ') : null
  }

  const draftWire = $derived.by<FlowDraftWire | null>(() => {
    if (wireDrag?.moved) {
      const targetPoint =
        wireDrag.hoverTarget?.check.ok
          ? wireDrag.hoverTarget.snapCanvas
          : wireDrag.currentCanvas
      const { d } =
        wireDrag.direction === 'out'
          ? cubicBezierPath(wireDrag.anchorCanvas, targetPoint)
          : cubicBezierPath(targetPoint, wireDrag.anchorCanvas)
      const incompatible = Boolean(wireDrag.hoverTarget && !wireDrag.hoverTarget.check.ok)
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
        kind: wireDrag.portKind,
        valueTypeName: wireDrag.portValueTypeName,
        incompatible,
        feedback,
      }
    }
    if (paletteDrop) {
      const { d } =
        paletteDrop.direction === 'out'
          ? cubicBezierPath(paletteDrop.anchorCanvas, paletteDrop.dropCanvas)
          : cubicBezierPath(paletteDrop.dropCanvas, paletteDrop.anchorCanvas)
      return {
        d,
        kind: paletteDrop.portKind,
        valueTypeName: paletteDrop.portValueTypeName,
        incompatible: false,
      }
    }
    if (valuePicker?.ghostWire) {
      const { d } = cubicBezierPath(
        valuePicker.ghostWire.dropCanvas,
        valuePicker.ghostWire.anchorCanvas,
      )
      return {
        d,
        kind: 'data',
        valueTypeName: valuePicker.ghostWire.valueTypeName,
        incompatible: false,
      }
    }
    return null
  })

  function edgeEndLabel(node: FlowNode | undefined): string {
    if (!node) return 'block'
    if (node.kind === 'value_source') return valueSourceDisplayLabel(node, values, graph)
    if (node.kind === 'logic_gate') {
      return node.op === 'and'
        ? 'Match All (AND)'
        : node.op === 'or'
          ? 'Match Any (OR)'
          : 'NOT'
    }
    return nodeTitle(node)
  }

  const renderEdges = $derived.by((): FlowEdgeRenderItem[] =>
    layout.edges.map((laid) => {
      const fromNode = graph.nodes[laid.edge.fromNodeId]
      const toNode = graph.nodes[laid.edge.toNodeId]
      const steps = canEdit
        ? insertableStepsBetween(graph, laid.edge.id, values, catalog)
        : []
      const fromName = edgeEndLabel(fromNode)
      const toName = edgeEndLabel(toNode)
      const isInnerLoopChain =
        laid.edge.kind === 'bool' &&
        Boolean(fromNode?.parentLoopId && fromNode.parentLoopId === toNode?.parentLoopId)
      return {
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
        path: laid.d,
        midX: laid.mid.x,
        midY: laid.mid.y,
        label: laid.dataType ?? laid.label,
        valueTypeName: laid.valueType?.type,
        error: errorEdgeIds.has(laid.edge.id),
        errorFocused: focusedErrorEdgeIds.has(laid.edge.id),
        insertable: steps.length > 0,
        insertAriaLabel: `Insert step between ${fromName} and ${toName}`,
        disconnectable: !isInnerLoopChain,
        disconnectAriaLabel: `Disconnect ${fromName} from ${toName}`,
      }
    }),
  )

  function wireToolbarRoving(bar: HTMLDivElement): () => void {
    const getItems = () =>
      [...bar.querySelectorAll<HTMLButtonElement>('button')].filter(
        (b) => b.getAttribute('aria-hidden') !== 'true',
      )
    const items = getItems()
    items.forEach((btn, idx) => {
      btn.tabIndex = idx === 0 ? 0 : -1
    })
    const onFocusIn = (event: FocusEvent) => {
      const list = getItems()
      const target = event.target as HTMLButtonElement | null
      if (target && list.includes(target)) {
        for (const btn of list) btn.tabIndex = btn === target ? 0 : -1
      }
    }
    const onBarKeyDown = (event: KeyboardEvent) => {
      const list = getItems()
      if (list.length === 0) return
      const idx = list.indexOf(document.activeElement as HTMLButtonElement)
      if (idx === -1) return
      const rtl = getComputedStyle(bar).direction === 'rtl'
      let next = -1
      if (event.key === 'ArrowRight') next = (idx + (rtl ? -1 : 1) + list.length) % list.length
      else if (event.key === 'ArrowLeft')
        next = (idx + (rtl ? 1 : -1) + list.length) % list.length
      else if (event.key === 'Home') next = 0
      else if (event.key === 'End') next = list.length - 1
      if (next >= 0) {
        event.preventDefault()
        list.forEach((btn, i) => {
          btn.tabIndex = i === next ? 0 : -1
        })
        list[next]?.focus()
      }
    }
    bar.addEventListener('focusin', onFocusIn)
    bar.addEventListener('keydown', onBarKeyDown)
    return () => {
      bar.removeEventListener('focusin', onFocusIn)
      bar.removeEventListener('keydown', onBarKeyDown)
    }
  }

  function isEditableTarget(target: EventTarget | null): boolean {
    if (typeof document !== 'undefined' && document.querySelector('dialog[open]')) {
      return true
    }
    if (!(target instanceof HTMLElement)) return false
    if (target.isContentEditable) return true
    return Boolean(
      target.closest(
        'input, textarea, select, [contenteditable="true"], [contenteditable=""], dialog, [role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]',
      ),
    )
  }

  function anchorForButtonOrSurface(btn: HTMLElement | null): HTMLElement {
    return btn ?? surface ?? document.body
  }

  function resetZoom(): void {
    const center = { x: surfaceSize.width / 2, y: surfaceSize.height / 2 }
    moveView(zoomAt(viewport, center, 1))
    announceStatus('Zoom 100%')
  }

  onMount(() => {
    if (!surface) return
    const updateSize = () => {
      if (!surface) return
      const rect = surface.getBoundingClientRect()
      if (rect.width > 0 && rect.height > 0) {
        const next = { width: rect.width, height: rect.height }
        const prev = surfaceSize
        surfaceSize = next
        if (!hasInitialFit) {
          hasInitialFit = true
          if (!followed) fitToView()
        } else if (
          !followed &&
          prev.width > 0 &&
          prev.height > 0 &&
          (prev.width !== next.width || prev.height !== next.height)
        ) {
          viewport = recenter(viewport, prev, next)
        }
      }
    }
    updateSize()
    const observer =
      typeof ResizeObserver !== 'undefined' ? new ResizeObserver(updateSize) : null
    observer?.observe(surface)

    // toolbar guide: roving-tabindex fallback only when native focusgroup is unsupported.
    const cleanups: Array<() => void> = []
    if (!('focusGroup' in HTMLElement.prototype)) {
      if (toolbarEl) cleanups.push(wireToolbarRoving(toolbarEl))
      if (blockBarEl) cleanups.push(wireToolbarRoving(blockBarEl))
    }

    const onWindowKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return
      if (event.key === 'Escape') {
        if (
          (event.target instanceof HTMLElement && event.target.closest('dialog')) ||
          document.querySelector('dialog[open]')
        ) {
          return
        }
        if (paletteOpen) {
          event.preventDefault()
          closePalette(true)
          return
        }
        if (valuePicker) {
          event.preventDefault()
          closeValuePicker(true)
          return
        }
        if (pendingConnect || wireDrag) {
          event.preventDefault()
          pendingConnect = null
          wireDrag = null
          announceStatus('Connection cancelled')
          return
        }
        if (touchDeleteNodeId) {
          event.preventDefault()
          touchDeleteNodeId = null
          return
        }
        if (selectedNodeId && !isEditableTarget(event.target)) {
          event.preventDefault()
          onselect(null)
          return
        }
        return
      }

      if (event.altKey) return
      if (event.ctrlKey || event.metaKey) {
        if (paletteOpen || valuePicker || isEditableTarget(event.target)) return
        if (event.key === '+' || event.key === '=') {
          event.preventDefault()
          zoomStep(1)
        } else if (event.key === '-') {
          event.preventDefault()
          zoomStep(-1)
        } else if (event.key === '0') {
          event.preventDefault()
          resetZoom()
        }
        return
      }
      if (paletteOpen || valuePicker) return
      if (isEditableTarget(event.target)) return

      // Space+drag pan (skip when focus is on interactive buttons/links/gridcells so keyboard activation works)
      if (event.key === ' ' || event.code === 'Space') {
        if (
          !(event.target instanceof HTMLElement) ||
          !event.target.closest(
            'button, a, summary, [role="gridcell"], [role="button"], [role="option"], [role="tab"]',
          )
        ) {
          spaceHeld = true
          event.preventDefault()
        }
        return
      }

      const key = event.key.toLowerCase()
      if (key === 'f') {
        event.preventDefault()
        handleFitClick()
        return
      }
      if (key === 't' && canEdit) {
        event.preventDefault()
        handleTidy()
        return
      }
      if (event.key === '+' || event.key === '=') {
        // Note: on a focused gridcell, '+' opens inline add palette via handleNodeKeyDown
        if (
          event.key === '+' &&
          event.target instanceof HTMLElement &&
          event.target.matches('[role="gridcell"]')
        ) {
          return
        }
        event.preventDefault()
        zoomStep(1)
        return
      }
      if (event.key === '-') {
        event.preventDefault()
        zoomStep(-1)
        return
      }
      if (event.key === '0') {
        event.preventDefault()
        resetZoom()
        return
      }

      if (!canEdit) return

      if (event.key === 'Delete' || event.key === 'Backspace') {
        if (selectedNodeId) {
          const targetNode = graph.nodes[selectedNodeId]
          if (targetNode && isDeletable(targetNode)) {
            event.preventDefault()
            handleRemoveNode(selectedNodeId)
          }
        }
        return
      }

      if (event.key === '1') {
        if (!isFormula && !atNodeLimit) {
          event.preventDefault()
          onaddtrigger()
        }
      } else if (event.key === '2') {
        if (!atNodeLimit) {
          event.preventDefault()
          onaddstep({}, 'value_source')
        }
      } else if (event.key === '3') {
        if (!isFormula && !atNodeLimit) {
          event.preventDefault()
          onaddstep({}, 'condition')
        }
      } else if (event.key === '4') {
        if (!isFormula && !atNodeLimit) {
          event.preventDefault()
          onaddstep({}, 'logic_gate')
        }
      } else if (event.key === '5') {
        if (!atNodeLimit) {
          event.preventDefault()
          openPalette(
            {
              filterKinds: [
                'map_list',
                'filter_rows',
                'column_aggregate',
                'list_item',
                'object_transform',
                'compose',
                'math',
                'date_calc',
                'string_op',
              ],
            },
            anchorForButtonOrSurface(transformBtnEl),
          )
        }
      } else if (event.key === '6') {
        if (!atNodeLimit) {
          event.preventDefault()
          openPalette(
            { filterKinds: ['set', 'append', 'call'] },
            anchorForButtonOrSurface(actionBtnEl),
          )
        }
      } else if (event.key === '7') {
        if (!isFormula && !atNodeLimit) {
          event.preventDefault()
          onaddstep({}, 'for_each')
        }
      } else if (event.key === '8') {
        if (!isFormula && !atNodeLimit) {
          event.preventDefault()
          openPalette(
            { filterKinds: ['plugin_query', 'call'] },
            anchorForButtonOrSurface(pluginBtnEl),
          )
        }
      }
    }

    const onWindowKeyUp = (event: KeyboardEvent) => {
      if (event.key === ' ' || event.code === 'Space') spaceHeld = false
    }
    const onWindowBlur = () => {
      spaceHeld = false
    }

    document.addEventListener('keydown', onWindowKeyDown)
    document.addEventListener('keyup', onWindowKeyUp)
    window.addEventListener('blur', onWindowBlur)

    return () => {
      observer?.disconnect()
      for (const cleanup of cleanups) cleanup()
      document.removeEventListener('keydown', onWindowKeyDown)
      document.removeEventListener('keyup', onWindowKeyUp)
      window.removeEventListener('blur', onWindowBlur)
    }
  })

  // FR-AUTO-235: publish the local flow canvas viewport for teammates / Follow.
  $effect(() => {
    const report = onview
    if (!report) return
    const size = surfaceSize
    if (size.width <= 0 || size.height <= 0) return
    const view = viewOf(viewport, size)
    untrack(() => report(view))
  })

  // FR-AUTO-235: mirror CanvasBlock Follow — glide to the followed collaborator's view.
  $effect(() => {
    const target = followed
    if (!target) return
    const size = surfaceSize
    untrack(() => {
      viewport = followViewport(target, size)
    })
  })

  // Clear any stale click-to-connect state whenever graph topology changes.
  const graphTopologyKey = $derived(
    `${Object.keys(graph.nodes).join(',')}|${graph.edges.map((e) => e.id).join(',')}`,
  )
  let lastTopologyKey = $state<string | null>(null)
  $effect(() => {
    const key = graphTopologyKey
    if (lastTopologyKey !== null && lastTopologyKey !== key) {
      pendingConnect = null
    }
    lastTopologyKey = key
  })

  function handleRemoveNode(nodeId: string): void {
    pendingConnect = null
    onremovenode(nodeId)
  }

  // Keep newly selected or added nodes unobstructed when the docked inspector opens or widens the flow.
  $effect(() => {
    const sel = selectedNodeId
    const nodeCount = Object.keys(graph.nodes).length
    const changedSelection = sel !== lastSelectedId
    const addedNode = nodeCount > lastNodeCount
    lastSelectedId = sel
    lastNodeCount = nodeCount
    if (!sel || (!changedSelection && !addedNode) || followed || draggingNode) return
    void tick().then(() => {
      if (!surface || followed || draggingNode) return
      const box = surface.getBoundingClientRect()
      if (box.width > 0 && box.height > 0) {
        surfaceSize = { width: box.width, height: box.height }
      }
      const rect = layout.nodes[sel]
      if (!rect) return
      ensureNodeVisible(
        {
          x: rect.x,
          y: rect.y - 20,
          width: rect.width,
          height: rect.height + 20,
        },
        false,
      )
    })
  })

  onDestroy(() => {
    if (wireNoticeTimer) clearTimeout(wireNoticeTimer)
    onpointer?.(null)
    onview?.(null)
  })

  function moveView(next: Viewport): void {
    if (followed) onstopfollow?.()
    viewport = next
  }

  function bottomBarClearance(): number {
    if (!bottomBarContainerEl) return 76
    const rect = bottomBarContainerEl.getBoundingClientRect()
    return rect.height > 0 ? Math.ceil(rect.height) + 28 : 76
  }

  /** Bounding box covering all laid-out flow blocks. */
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

  export function fitToView(): void {
    let size = surfaceSize
    if (surface) {
      const box = surface.getBoundingClientRect()
      if (box.width > 0 && box.height > 0) {
        size = { width: box.width, height: box.height }
        surfaceSize = size
      }
    }
    const clearance = bottomBarClearance()
    const usable = {
      width: size.width,
      height: Math.max(160, size.height - clearance),
    }
    viewport = revealViewport({ x: 0, y: 0, zoom: 1 }, canvasContentBounds(), usable, 32, 24)
  }

  /** Opens the searchable `Connect a value` popover anchored to a port or inspector button. */
  export function openValuePickerForPort(
    nodeId: string,
    portId: string,
    anchorEl?: HTMLElement | null,
    explicitDropPos?: NodePosition,
  ): void {
    if (!canEdit) return
    const rect = layout.nodes[nodeId]
    if (!rect) return
    const port = rect.ports.find((p) => p.side === 'in' && p.id === portId && p.kind === 'data')
    if (!port) return
    closePalette(false)
    const fallbackEl =
      anchorEl ??
      surface?.querySelector<HTMLElement>(
        `[data-port-node-id="${CSS.escape(nodeId)}"][data-port-side="in"][data-port-id="${CSS.escape(portId)}"]`,
      ) ??
      surface
    valuePickerTriggerEl = fallbackEl ?? null
    const box = fallbackEl?.getBoundingClientRect() ?? {
      left: 120,
      top: 120,
      bottom: 140,
      right: 140,
    }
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
      anchorRect: { left: box.left, top: box.top, bottom: box.bottom, right: box.right },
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
      onconnectports(pill.ref.nodeId, fromPortId, nodeId, portId)
      announceStatus(`Connected ${pill.label}`)
      return
    }
    if (pill.ref.kind === 'call_result' && !pill.ref.field && pill.sourceNodeId) {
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
      onconnectports(pill.sourceNodeId, 'result', nodeId, portId)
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

  function handleValuePickerSearchKeydown(event: KeyboardEvent): void {
    if (event.key === 'Enter') {
      if (event.isComposing || event.keyCode === 229) return
      if (valuePickerPills[0]) {
        event.preventDefault()
        chooseValuePickerPill(valuePickerPills[0])
      } else if (valuePickerCreateOptions[0]) {
        event.preventDefault()
        chooseValuePickerCreate(valuePickerCreateOptions[0])
      }
    } else if (event.key === 'ArrowDown') {
      event.preventDefault()
      valuePickerPanel?.querySelector<HTMLButtonElement>('.flow-palette-item')?.focus()
    }
  }

  function handleValuePickerListKeydown(event: KeyboardEvent): void {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
    const buttons = [
      ...(valuePickerPanel?.querySelectorAll<HTMLButtonElement>('.flow-palette-item') ?? []),
    ]
    if (buttons.length === 0) return
    const current = buttons.indexOf(document.activeElement as HTMLButtonElement)
    if (current === -1) return
    event.preventDefault()
    if (event.key === 'ArrowDown') {
      buttons[(current + 1) % buttons.length]?.focus()
    } else if (current === 0) {
      valuePickerInput?.focus()
    } else {
      buttons[current - 1]?.focus()
    }
  }

  function handleFitClick(): void {
    if (followed) onstopfollow?.()
    fitToView()
  }

  function zoomStep(direction: 1 | -1): void {
    const center = { x: surfaceSize.width / 2, y: surfaceSize.height / 2 }
    const nextZoom = stepZoom(viewport.zoom, direction)
    moveView(zoomAt(viewport, center, nextZoom))
    announceStatus(`Zoom ${Math.round(viewport.zoom * 100)}%`)
  }

  function handleTidy(): void {
    if (followed) onstopfollow?.()
    ontidy()
    void tick().then(() => {
      fitToView()
      announceStatus('Flow layout tidied')
    })
  }

  function wheel(node: HTMLElement) {
    const listener = (event: WheelEvent) => {
      if (!surface) return
      event.preventDefault()
      const scale = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 100 : 1
      const dx = event.deltaX * scale
      const dy = event.deltaY * scale
      if (event.ctrlKey || event.metaKey) {
        const rect = surface.getBoundingClientRect()
        const screen = { x: event.clientX - rect.left, y: event.clientY - rect.top }
        const factor = Math.exp(-dy * 0.0015)
        moveView(zoomAt(viewport, screen, viewport.zoom * factor))
      } else {
        const panX = event.shiftKey && dx === 0 ? dy : dx
        const panY = event.shiftKey && dx === 0 ? 0 : dy
        moveView({
          ...viewport,
          x: viewport.x - panX,
          y: viewport.y - panY,
        })
      }
    }
    node.addEventListener('wheel', listener, { passive: false })
    return { destroy: () => node.removeEventListener('wheel', listener) }
  }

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

  function screenPoint(event: PointerEvent): Point {
    const rect = surface?.getBoundingClientRect()
    return {
      x: event.clientX - (rect?.left ?? 0),
      y: event.clientY - (rect?.top ?? 0),
    }
  }

  function startPinch(): void {
    const [a, b] = Array.from(touches.entries())
    if (!a || !b) return
    if (draggingNode?.moved) onmovenodeend?.(draggingNode.nodeId)
    draggingNode = null
    wireDrag = null
    panning = false
    panStart = null
    pinch = {
      ids: [a[0], b[0]],
      origin: viewport,
      mid: { x: (a[1].x + b[1].x) / 2, y: (a[1].y + b[1].y) / 2 },
      distance: Math.max(1, Math.hypot(b[1].x - a[1].x, b[1].y - a[1].y)),
    }
  }

  function handleAuxClick(event: MouseEvent): void {
    if (event.button !== 1) return
    const target = event.target as HTMLElement | null
    if (target?.closest('input, textarea, select, [contenteditable]')) return
    event.preventDefault()
    event.stopPropagation()
  }

  function handleSurfacePointerDown(event: PointerEvent): void {
    suppressCanvasClick = false
    const target = event.target as HTMLElement
    if (event.pointerType === 'touch') {
      if (event.isPrimary) touches.clear()
      touches.set(event.pointerId, screenPoint(event))
      if (touches.size >= 2) {
        if (!pinch) startPinch()
        return
      }
    }
    if (event.button === 1) {
      if (target.closest('.flow-canvas-bottom-bar, input, textarea, select')) return
      event.preventDefault()
      clearTextSelection()
      panning = true
      panStart = {
        pointerId: event.pointerId,
        button: 1,
        clientX: event.clientX,
        clientY: event.clientY,
        x: viewport.x,
        y: viewport.y,
        moved: false,
      }
      capturePointer(event.pointerId)
      return
    }
    if (event.button !== 0) return
    if (
      !spaceHeld &&
      target.closest(
        '.flow-node, .flow-loop-container, .flow-port, button, .flow-canvas-bottom-bar',
      )
    ) {
      return
    }
    if (spaceHeld && target.closest('.flow-canvas-bottom-bar')) return
    clearTextSelection()
    panning = true
    panStart = {
      pointerId: event.pointerId,
      button: 0,
      clientX: event.clientX,
      clientY: event.clientY,
      x: viewport.x,
      y: viewport.y,
      moved: false,
    }
    capturePointer(event.pointerId)
  }

  // Dismiss touch-held floating delete pill when tapping outside that card, dragging, or deleting it.
  $effect(() => {
    const activeId = touchDeleteNodeId
    if (!activeId) return
    if (!graph.nodes[activeId]) {
      touchDeleteNodeId = null
      return
    }
    const onDocPointerDown = (event: PointerEvent) => {
      const target = event.target instanceof Element ? event.target : null
      if (target?.closest(`[data-node-id="${CSS.escape(activeId)}"]`)) return
      touchDeleteNodeId = null
    }
    window.addEventListener('pointerdown', onDocPointerDown, true)
    return () => window.removeEventListener('pointerdown', onDocPointerDown, true)
  })

  function handleTouchDeleteOpen(nodeId: string): void {
    if (draggingNode && !draggingNode.moved) {
      draggingNode = null
    }
    touchDeleteNodeId = nodeId
  }

  function handleNodeDragStart(nodeId: string, event: PointerEvent): void {
    if (spaceHeld) return
    suppressCanvasClick = false
    if (!canEdit || event.button !== 0) return
    const rect = layout.nodes[nodeId]
    if (!rect) return
    event.stopPropagation()
    if (touchDeleteNodeId && touchDeleteNodeId !== nodeId) {
      touchDeleteNodeId = null
    }
    draggingNode = {
      nodeId,
      pointerId: event.pointerId,
      startClientX: event.clientX,
      startClientY: event.clientY,
      originX: rect.x,
      originY: rect.y,
      moved: false,
    }
  }

  function findPortAt(
    side: 'in' | 'out',
    clientX: number,
    clientY: number,
    canvasPoint: Point,
    eventTarget?: EventTarget | null,
  ): { nodeId: string; portId: string; snapCanvas: Point } | null {
    const selector = side === 'in' ? '.flow-port-in' : '.flow-port-out'
    const directEl =
      eventTarget instanceof HTMLElement ? eventTarget.closest<HTMLElement>(selector) : null
    const domHit =
      directEl ??
      (typeof document !== 'undefined' && typeof document.elementFromPoint === 'function'
        ? document.elementFromPoint(clientX, clientY)?.closest<HTMLElement>(selector)
        : null)
    if (domHit?.dataset.portNodeId && domHit.dataset.portId) {
      const nodeId = domHit.dataset.portNodeId
      const portId = domHit.dataset.portId
      const rect = layout.nodes[nodeId]
      const port = rect?.ports.find((p) => p.side === side && p.id === portId)
      if (rect && port) {
        return {
          nodeId,
          portId,
          snapCanvas: {
            x: side === 'in' ? rect.x : rect.x + rect.width,
            y: rect.y + port.offsetY,
          },
        }
      }
    }

    let best: { nodeId: string; portId: string; snapCanvas: Point; dist: number } | null = null
    const radius = 26 / Math.max(0.5, viewport.zoom)
    for (const [nodeId, rect] of Object.entries(layout.nodes)) {
      for (const port of rect.ports) {
        if (port.side !== side) continue
        const px = side === 'in' ? rect.x : rect.x + rect.width
        const py = rect.y + port.offsetY
        const dist = Math.hypot(canvasPoint.x - px, canvasPoint.y - py)
        if (dist <= radius && (!best || dist < best.dist)) {
          best = { nodeId, portId: port.id, snapCanvas: { x: px, y: py }, dist }
        }
      }
    }
    return best ? { nodeId: best.nodeId, portId: best.portId, snapCanvas: best.snapCanvas } : null
  }

  function handlePortPointerDown(nodeId: string, port: NodePort, event: PointerEvent): void {
    if (spaceHeld || !canEdit || event.button !== 0) return
    const rect = layout.nodes[nodeId]
    if (!rect) return
    if (port.side === 'out') {
      const anchorCanvas: Point = { x: rect.x + rect.width, y: rect.y + port.offsetY }
      wireDrag = {
        direction: 'out',
        anchorNodeId: nodeId,
        anchorPortId: port.id,
        portKind: port.kind,
        portValueTypeName: port.valueType?.type,
        pointerId: event.pointerId,
        startClientX: event.clientX,
        startClientY: event.clientY,
        anchorCanvas,
        currentCanvas: anchorCanvas,
        moved: false,
        hoverTarget: null,
      }
      return
    }
    // DR-0077: allow dragging OUT from ANY input port (`data`, `bool`, or `exec`) to reverse-connect
    // or drop in empty canvas space to create & wire a new block!
    // Defer `setPointerCapture` until movement >= 4px so clean clicks fire `onclick` on the port button in Chromium.
    if (port.side === 'in') {
      const anchorCanvas: Point = { x: rect.x, y: rect.y + port.offsetY }
      wireDrag = {
        direction: 'in',
        anchorNodeId: nodeId,
        anchorPortId: port.id,
        portKind: port.kind,
        portValueTypeName: port.valueType?.type,
        pointerId: event.pointerId,
        startClientX: event.clientX,
        startClientY: event.clientY,
        anchorCanvas,
        currentCanvas: anchorCanvas,
        moved: false,
        hoverTarget: null,
      }
    }
  }

  function handlePortClick(nodeId: string, port: NodePort, event: MouseEvent): void {
    if (!canEdit) return
    if (suppressCanvasClick) {
      suppressCanvasClick = false
      return
    }
    if (port.side === 'out') {
      if (
        pendingConnect &&
        pendingConnect.fromNodeId === nodeId &&
        pendingConnect.fromPortId === port.id
      ) {
        pendingConnect = null
        announceStatus('Connection cancelled')
      } else {
        pendingConnect = { fromNodeId: nodeId, fromPortId: port.id, portKind: port.kind }
        announceStatus(
          `Connecting from ${port.label}. Choose a highlighted input port or press Escape to cancel.`,
        )
      }
      return
    }
    // Clicking an input port while `pendingConnect` is active completes, bridges, or rejects the wire
    if (pendingConnect) {
      const check = canConnectPorts(
        graph,
        pendingConnect.fromNodeId,
        pendingConnect.fromPortId,
        nodeId,
        port.id,
        values,
        catalog,
      )
      if (check.ok) {
        onconnectports(pendingConnect.fromNodeId, pendingConnect.fromPortId, nodeId, port.id)
        pendingConnect = null
        wireNotice = null
        announceStatus('Connected blocks')
        return
      }
      const bridgeSteps = bridgeStepsBetween(
        pendingConnect.fromNodeId,
        pendingConnect.fromPortId,
        nodeId,
        port.id,
      )
      if (bridgeSteps) {
        const fromNodeId = pendingConnect.fromNodeId
        const fromPortId = pendingConnect.fromPortId
        pendingConnect = null
        wireNotice = null
        openBridgePalette(
          fromNodeId,
          fromPortId,
          nodeId,
          port.id,
          bridgeSteps,
          event.currentTarget as HTMLElement,
        )
        return
      }
      showWireNotice(
        sharedBridgeBlockReason(
          pendingConnect.fromNodeId,
          pendingConnect.fromPortId,
          nodeId,
          port.id,
        ) ?? check.reason,
      )
      return
    }

    // DR-0077: clicking/Enter on any data input port (when not completing a wire) opens Connect-a-Value popover
    if (port.kind === 'data') {
      onselect(nodeId)
      openValuePickerForPort(nodeId, port.id, event.currentTarget as HTMLElement)
      return
    }
    onselect(nodeId)
  }

  function reportPointer(event: PointerEvent): void {
    if (!onpointer || !surface) return
    const rect = surface.getBoundingClientRect()
    const point = toCanvasPoint(viewport, {
      x: event.clientX - rect.left,
      y: event.clientY - rect.top,
    })
    if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) return
    onpointer({ x: Math.round(point.x), y: Math.round(point.y) })
  }

  function handlePointerLeave(): void {
    onpointer?.(null)
  }

  // Ensure a pending card or wire drag before 4px pointer-capture cleans up if released outside the canvas
  $effect(() => {
    const activePointerId = draggingNode?.pointerId ?? wireDrag?.pointerId
    if (activePointerId === undefined) return
    const cleanup = (ev: PointerEvent) => {
      if (ev.pointerId !== activePointerId) return
      if (draggingNode?.pointerId === activePointerId && !draggingNode.moved) {
        draggingNode = null
      }
      if (wireDrag?.pointerId === activePointerId && !wireDrag.moved) {
        wireDrag = null
      }
    }
    window.addEventListener('pointerup', cleanup)
    window.addEventListener('pointercancel', cleanup)
    return () => {
      window.removeEventListener('pointerup', cleanup)
      window.removeEventListener('pointercancel', cleanup)
    }
  })

  function handlePointerMove(event: PointerEvent): void {
    reportPointer(event)
    if (event.pointerType === 'touch' && touches.has(event.pointerId)) {
      touches.set(event.pointerId, screenPoint(event))
      if (pinch?.ids.includes(event.pointerId)) {
        const a = touches.get(pinch.ids[0])
        const b = touches.get(pinch.ids[1])
        if (a && b) {
          const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }
          const dist = Math.max(1, Math.hypot(b.x - a.x, b.y - a.y))
          const shifted: Viewport = {
            ...pinch.origin,
            x: pinch.origin.x + (mid.x - pinch.mid.x),
            y: pinch.origin.y + (mid.y - pinch.mid.y),
          }
          moveView(zoomAt(shifted, mid, pinch.origin.zoom * (dist / pinch.distance)))
        }
        return
      }
    }
    if (event.pointerType === 'mouse') {
      const primaryUp = (event.buttons & 1) === 0
      const panButtonBit = panStart?.button === 1 ? 4 : 1
      const panButtonUp = panStart ? (event.buttons & panButtonBit) === 0 : primaryUp
      if (primaryUp && draggingNode?.pointerId === event.pointerId) {
        const wasMoved = draggingNode.moved
        const nodeId = draggingNode.nodeId
        releasePointer(event.pointerId)
        draggingNode = null
        if (wasMoved) onmovenodeend?.(nodeId)
        return
      }
      if (primaryUp && wireDrag?.pointerId === event.pointerId) {
        releasePointer(event.pointerId)
        wireDrag = null
        return
      }
      if (panButtonUp && panning && panStart?.pointerId === event.pointerId) {
        releasePointer(event.pointerId)
        panning = false
        panStart = null
        return
      }
    }
    if (wireDrag && wireDrag.pointerId === event.pointerId && surface) {
      const dx = event.clientX - wireDrag.startClientX
      const dy = event.clientY - wireDrag.startClientY
      if (!wireDrag.moved) {
        if (Math.hypot(dx, dy) < 4) return
        wireDrag.moved = true
        pendingConnect = null
        clearTextSelection()
        capturePointer(event.pointerId)
      }
      const box = surface.getBoundingClientRect()
      const currentCanvas = toCanvasPoint(viewport, {
        x: event.clientX - box.left,
        y: event.clientY - box.top,
      })
      if (wireDrag.direction === 'out') {
        const hit = findPortAt('in', event.clientX, event.clientY, currentCanvas, event.target)
        const hoverTarget = hit
          ? (() => {
              const directCheck = canConnectPorts(
                graph,
                wireDrag.anchorNodeId,
                wireDrag.anchorPortId,
                hit.nodeId,
                hit.portId,
                values,
                catalog,
              )
              const canBridge =
                !directCheck.ok &&
                bridgeStepsBetween(
                  wireDrag.anchorNodeId,
                  wireDrag.anchorPortId,
                  hit.nodeId,
                  hit.portId,
                ) !== null
              return {
                ...hit,
                check: canBridge ? ({ ok: true } as const) : directCheck,
              }
            })()
          : null
        wireDrag = { ...wireDrag, currentCanvas, hoverTarget }
      } else {
        const hit = findPortAt('out', event.clientX, event.clientY, currentCanvas, event.target)
        const hoverTarget = hit
          ? {
              ...hit,
              check: canConnectPorts(
                graph,
                hit.nodeId,
                hit.portId,
                wireDrag.anchorNodeId,
                wireDrag.anchorPortId,
                values,
                catalog,
              ),
            }
          : null
        wireDrag = { ...wireDrag, currentCanvas, hoverTarget }
      }
      return
    }
    if (draggingNode && draggingNode.pointerId === event.pointerId) {
      const dx = event.clientX - draggingNode.startClientX
      const dy = event.clientY - draggingNode.startClientY
      if (!draggingNode.moved) {
        if (Math.hypot(dx, dy) < 4) return
        draggingNode.moved = true
        onmovenodestart?.(draggingNode.nodeId)
        clearTextSelection()
        capturePointer(event.pointerId)
      }
      const rawPos: NodePosition = {
        x: draggingNode.originX + dx / viewport.zoom,
        y: draggingNode.originY + dy / viewport.zoom,
      }
      // DR-0077: magnetically snap to 20px Canvas grid (`Alt` bypasses snap)
      onmovenode(draggingNode.nodeId, event.altKey ? rawPos : snapToFlowGrid(rawPos))
      return
    }
    if (panning && panStart && panStart.pointerId === event.pointerId) {
      const dx = event.clientX - panStart.clientX
      const dy = event.clientY - panStart.clientY
      if (!panStart.moved && Math.hypot(dx, dy) >= 4) {
        panStart.moved = true
        clearTextSelection()
      }
      moveView({
        ...viewport,
        x: panStart.x + dx,
        y: panStart.y + dy,
      })
    }
  }

  function handlePointerUp(event: PointerEvent): void {
    if (event.pointerType === 'touch') {
      touches.delete(event.pointerId)
      if (pinch?.ids.includes(event.pointerId)) {
        pinch = null
        suppressCanvasClick = true
        return
      }
    }
    if (wireDrag && wireDrag.pointerId === event.pointerId) {
      const drag = wireDrag
      wireDrag = null
      releasePointer(event.pointerId)
      if (drag.moved && surface) {
        suppressCanvasClick = true
        const box = surface.getBoundingClientRect()
        const dropCanvas = toCanvasPoint(viewport, {
          x: event.clientX - box.left,
          y: event.clientY - box.top,
        })
        if (drag.direction === 'out') {
          const hit =
            findPortAt('in', event.clientX, event.clientY, dropCanvas, event.target) ??
            drag.hoverTarget
          if (hit) {
            const check = canConnectPorts(
              graph,
              drag.anchorNodeId,
              drag.anchorPortId,
              hit.nodeId,
              hit.portId,
              values,
              catalog,
            )
            if (check.ok) {
              onconnectports(drag.anchorNodeId, drag.anchorPortId, hit.nodeId, hit.portId)
              wireNotice = null
              announceStatus('Connected blocks')
            } else {
              const bridgeSteps = bridgeStepsBetween(
                drag.anchorNodeId,
                drag.anchorPortId,
                hit.nodeId,
                hit.portId,
              )
              if (bridgeSteps) {
                wireNotice = null
                const anchorEl =
                  surface.querySelector<HTMLElement>(
                    `[data-port-node-id="${CSS.escape(hit.nodeId)}"][data-port-side="in"][data-port-id="${CSS.escape(hit.portId)}"]`,
                  ) ?? surface
                openBridgePalette(
                  drag.anchorNodeId,
                  drag.anchorPortId,
                  hit.nodeId,
                  hit.portId,
                  bridgeSteps,
                  anchorEl,
                )
              } else {
                showWireNotice(
                  sharedBridgeBlockReason(
                    drag.anchorNodeId,
                    drag.anchorPortId,
                    hit.nodeId,
                    hit.portId,
                  ) ?? check.reason,
                )
              }
            }
          } else if (
            oncreatedropnode &&
            Math.hypot(event.clientX - drag.startClientX, event.clientY - drag.startClientY) >= 12
          ) {
            // Pull-to-create: dragged an output wire into empty canvas space -> open contextual block creator
            openWireDropPalette(drag, dropCanvas, {
              left: event.clientX,
              top: event.clientY,
              bottom: event.clientY,
              right: event.clientX,
            })
          }
        } else {
          // Reverse drag from any input port (`data`, `bool`, or `exec`)
          const hit =
            findPortAt('out', event.clientX, event.clientY, dropCanvas, event.target) ??
            drag.hoverTarget
          if (hit) {
            const check = canConnectPorts(
              graph,
              hit.nodeId,
              hit.portId,
              drag.anchorNodeId,
              drag.anchorPortId,
              values,
              catalog,
            )
            if (check.ok) {
              onconnectports(hit.nodeId, hit.portId, drag.anchorNodeId, drag.anchorPortId)
              wireNotice = null
              announceStatus('Connected blocks')
            } else {
              showWireNotice(check.reason)
            }
          } else if (
            Math.hypot(event.clientX - drag.startClientX, event.clientY - drag.startClientY) >= 12
          ) {
            if (drag.portKind === 'data') {
              // Pull-to-spawn: dropped data input wire in empty canvas space -> open searchable `Connect a value` popover
              closePalette(false)
              valuePickerTriggerEl =
                surface.querySelector<HTMLElement>(
                  `[data-port-node-id="${CSS.escape(drag.anchorNodeId)}"][data-port-side="in"][data-port-id="${CSS.escape(drag.anchorPortId)}"]`,
                ) ?? surface
              valuePicker = {
                nodeId: drag.anchorNodeId,
                portId: drag.anchorPortId,
                dropPos: snapToFlowGrid({
                  x: dropCanvas.x - VALUE_NODE_WIDTH,
                  y: dropCanvas.y - VALUE_NODE_HEIGHT / 2,
                }),
                anchorRect: {
                  left: event.clientX,
                  top: event.clientY,
                  bottom: event.clientY,
                  right: event.clientX,
                },
                ghostWire: {
                  anchorCanvas: drag.anchorCanvas,
                  dropCanvas,
                  valueTypeName: drag.portValueTypeName,
                },
              }
            } else if (oncreatedropnode) {
              // Pull-to-create: dropped bool/exec input wire in empty canvas space -> open contextual block creator
              openWireDropPalette(drag, dropCanvas, {
                left: event.clientX,
                top: event.clientY,
                bottom: event.clientY,
                right: event.clientX,
              })
            }
          }
        }
      }
      return
    }
    if (draggingNode && draggingNode.pointerId === event.pointerId) {
      const wasMoved = draggingNode.moved
      const nodeId = draggingNode.nodeId
      draggingNode = null
      if (wasMoved) {
        suppressCanvasClick = true
        onmovenodeend?.(nodeId)
        announceStatus('Node position updated')
        releasePointer(event.pointerId)
      }
      return
    }
    if (panning && panStart && panStart.pointerId === event.pointerId) {
      if (panStart.moved) suppressCanvasClick = true
      panning = false
      panStart = null
      releasePointer(event.pointerId)
    }
  }

  function openPalette(target: PaletteTarget, anchorEl: HTMLElement): void {
    if (!canEdit) return
    closeValuePicker(false)
    paletteTriggerEl = anchorEl
    paletteSpliceEdgeId = null
    paletteBridge = null
    paletteDrop = null
    paletteTarget = target
    const rect = anchorEl.getBoundingClientRect()
    paletteAnchor = { left: rect.left, top: rect.top, bottom: rect.bottom, right: rect.right }
    paletteOpen = true
  }

  function openEdgeSplicePalette(edgeId: string, anchorEl: HTMLElement): void {
    if (!canEdit) return
    closeValuePicker(false)
    paletteTriggerEl = anchorEl
    paletteTarget = null
    paletteBridge = null
    paletteDrop = null
    paletteSpliceEdgeId = edgeId
    const rect = anchorEl.getBoundingClientRect()
    paletteAnchor = { left: rect.left, top: rect.top, bottom: rect.bottom, right: rect.right }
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
    paletteTarget = null
    paletteSpliceEdgeId = null
    paletteDrop = null
    paletteBridge = { fromNodeId, fromPortId, toNodeId, toPortId, steps }
    const rect = anchorEl.getBoundingClientRect()
    paletteAnchor = { left: rect.left, top: rect.top, bottom: rect.bottom, right: rect.right }
    paletteOpen = true
  }

  function openWireDropPalette(
    drag: NonNullable<typeof wireDrag>,
    dropCanvas: Point,
    anchor: AnchorBox,
  ): void {
    if (!canEdit) return
    closeValuePicker(false)
    paletteTriggerEl =
      surface?.querySelector<HTMLElement>(
        `[data-port-node-id="${CSS.escape(drag.anchorNodeId)}"][data-port-side="${drag.direction}"][data-port-id="${CSS.escape(drag.anchorPortId)}"]`,
      ) ?? surface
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

  function handlePaletteSelect(kind: AddableNodeKind): void {
    const target = paletteTarget
    closePalette(false)
    if (!target) return
    onaddstep(
      {
        parentLoopId: target.parentLoopId,
        afterNodeId: target.afterNodeId,
      },
      kind,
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

  function handleEdgeInsert(edge: FlowEdgeRenderItem, anchor: HTMLElement): void {
    openEdgeSplicePalette(edge.id, anchor)
  }

  function handleEdgeDisconnect(edge: FlowEdgeRenderItem): void {
    ondisconnectedge(edge.id)
  }

  // Spatial keyboard navigation (`spatial-navigation` guide)
  function findSpatialNeighbor(
    currentId: string,
    dir: 'ArrowRight' | 'ArrowLeft' | 'ArrowDown' | 'ArrowUp',
  ): string | null {
    const cur = layout.nodes[currentId]
    if (!cur) return null
    const tol = 4
    const curCx = cur.x + cur.width / 2
    const curCy = cur.y + cur.height / 2

    type Candidate = { id: string; overlap: boolean; gap: number; perp: number }
    const candidates: Candidate[] = []

    for (const [id, rect] of Object.entries(layout.nodes)) {
      if (id === currentId || !graph.nodes[id]) continue
      const cx = rect.x + rect.width / 2
      const cy = rect.y + rect.height / 2
      let inDir = false
      let gap = 0
      let overlap = false
      let perp = 0

      if (dir === 'ArrowRight') {
        inDir = rect.x >= cur.x + cur.width - tol || cx > curCx + tol
        gap = Math.max(0, rect.x - (cur.x + cur.width))
        overlap = rect.y < cur.y + cur.height && rect.y + rect.height > cur.y
        perp = Math.abs(cy - curCy)
      } else if (dir === 'ArrowLeft') {
        inDir = rect.x + rect.width <= cur.x + tol || cx < curCx - tol
        gap = Math.max(0, cur.x - (rect.x + rect.width))
        overlap = rect.y < cur.y + cur.height && rect.y + rect.height > cur.y
        perp = Math.abs(cy - curCy)
      } else if (dir === 'ArrowDown') {
        inDir = rect.y >= cur.y + cur.height - tol || cy > curCy + tol
        gap = Math.max(0, rect.y - (cur.y + cur.height))
        overlap = rect.x < cur.x + cur.width && rect.x + rect.width > cur.x
        perp = Math.abs(cx - curCx)
      } else {
        inDir = rect.y + rect.height <= cur.y + tol || cy < curCy - tol
        gap = Math.max(0, cur.y - (rect.y + rect.height))
        overlap = rect.x < cur.x + cur.width && rect.x + rect.width > cur.x
        perp = Math.abs(cx - curCx)
      }

      if (inDir) candidates.push({ id, overlap, gap, perp })
    }

    if (candidates.length === 0) return null
    const aligned = candidates.filter((c) => c.overlap)
    const pool = aligned.length > 0 ? aligned : candidates
    pool.sort((a, b) => {
      if (aligned.length > 0) return a.gap - b.gap || a.perp - b.perp
      return a.gap + 2.5 * a.perp - (b.gap + 2.5 * b.perp)
    })
    return pool[0]?.id ?? null
  }

  function ensureNodeVisible(rect: Rect, cancelFollow = true): void {
    const padX = 24
    const padTop = 24
    const padBottom = bottomBarClearance()
    const left = viewport.x + rect.x * viewport.zoom
    const right = viewport.x + (rect.x + rect.width) * viewport.zoom
    const top = viewport.y + rect.y * viewport.zoom
    const bottom = viewport.y + (rect.y + rect.height) * viewport.zoom

    const maxX = Math.max(padX, surfaceSize.width - padX)
    const maxY = Math.max(padTop, surfaceSize.height - padBottom)

    let dx = 0
    if (right - left > maxX - padX || left < padX) {
      dx = padX - left
    } else if (right > maxX) {
      dx = maxX - right
    }

    let dy = 0
    if (bottom - top > maxY - padTop || top < padTop) {
      dy = padTop - top
    } else if (bottom > maxY) {
      dy = maxY - bottom
    }

    if (dx !== 0 || dy !== 0) {
      const next: Viewport = {
        ...viewport,
        x: viewport.x + dx,
        y: viewport.y + dy,
      }
      if (cancelFollow) moveView(next)
      else viewport = next
    }
  }

  export function focusNode(nodeId: string): void {
    focusNodeById(nodeId)
  }

  export function openAddStepPalette(
    parentLoopId: string,
    anchorEl?: HTMLElement | null,
  ): void {
    if (!canEdit) return
    openPalette({ parentLoopId }, anchorForButtonOrSurface(anchorEl ?? null))
  }

  function focusNodeById(nodeId: string): void {
    focusedNodeId = nodeId
    const rect = layout.nodes[nodeId]
    if (rect) ensureNodeVisible(rect)
    void tick().then(() => {
      surface
        ?.querySelector<HTMLElement>(`[data-node-id="${CSS.escape(nodeId)}"]`)
        ?.focus()
    })
  }

  function isDeletable(node: FlowNode): boolean {
    if (
      node.kind === 'formula_source' ||
      node.kind === 'loop_start' ||
      node.kind === 'loop_end'
    ) {
      return false
    }
    if (node.kind === 'trigger') {
      const rootCount = Object.values(graph.nodes).filter(
        (n) => n.kind === 'trigger' || n.kind === 'formula_source',
      ).length
      return rootCount > 1
    }
    return true
  }

  function handleNodeKeyDown(nodeId: string, event: KeyboardEvent): void {
    if (
      event.key === 'ArrowRight' ||
      event.key === 'ArrowLeft' ||
      event.key === 'ArrowDown' ||
      event.key === 'ArrowUp'
    ) {
      const next = findSpatialNeighbor(nodeId, event.key)
      if (!next) return
      event.preventDefault()
      focusNodeById(next)
      return
    }
    if (event.key === '+' && canEdit) {
      const node = graph.nodes[nodeId]
      const el = surface?.querySelector<HTMLElement>(`[data-node-id="${CSS.escape(nodeId)}"]`)
      if (node && el) {
        event.preventDefault()
        event.stopPropagation()
        openPalette(
          {
            parentLoopId: isLoopContainerNode(node) ? node.id : node.parentLoopId,
            afterNodeId: isLoopContainerNode(node) ? undefined : node.id,
          },
          el,
        )
      }
      return
    }
    if ((event.key === 'Delete' || event.key === 'Backspace') && canEdit) {
      event.stopPropagation()
      const node = graph.nodes[nodeId]
      if (node && isDeletable(node)) {
        event.preventDefault()
        const fallbackFocus = topLevelNodes.find((n) => n.id !== nodeId)?.id ?? null
        handleRemoveNode(nodeId)
        if (fallbackFocus) focusNodeById(fallbackFocus)
      }
    }
  }

  function cardCategory(node: FlowNode): FlowCardCategory {
    switch (node.kind) {
      case 'trigger':
        return 'trigger'
      case 'formula_source':
        return 'formula'
      case 'value_source':
        return 'value_source'
      case 'condition':
        return 'condition'
      case 'logic_gate':
        return 'logic_gate'
      case 'transform':
        return node.config.kind === 'plugin_query' ? 'plugin' : 'transform'
      case 'map_list':
        return 'transform'
      case 'for_each':
        return 'loop'
      case 'loop_start':
      case 'loop_end':
        return graph.nodes[node.parentLoopId]?.kind === 'map_list'
          ? 'map_anchor'
          : 'loop_anchor'
      case 'set':
      case 'append':
        return 'action'
      case 'call':
        return 'plugin'
    }
  }

  function cardVariant(node: FlowNode): 'standard' | 'value' | 'gate' {
    if (node.kind === 'value_source') {
      return node.value?.kind === 'record' ? 'standard' : 'value'
    }
    if (node.kind === 'logic_gate') return 'gate'
    return 'standard'
  }

  function cardIcon(node: FlowNode): FlowIconName {
    switch (node.kind) {
      case 'trigger':
        return node.events.some((e) => e.kind === 'schedule') ? 'schedule' : 'trigger'
      case 'formula_source':
        return 'formula'
      case 'value_source':
        return 'value'
      case 'condition':
        return 'condition'
      case 'logic_gate':
        return 'gate'
      case 'transform':
        return node.config.kind === 'plugin_query'
          ? 'plugin'
          : node.config.kind === 'date_calc'
            ? 'schedule'
            : node.config.kind === 'string_op'
              ? 'text'
              : 'transform'
      case 'map_list':
        return 'transform'
      case 'for_each':
        return 'loop'
      case 'loop_start':
        return 'play'
      case 'loop_end':
        return graph.nodes[node.parentLoopId]?.kind === 'map_list' ? 'transform' : 'loop'
      case 'set':
        return 'set'
      case 'append':
        return 'append'
      case 'call':
        return 'plugin'
    }
  }

  function nodeKindLabel(node: FlowNode): string {
    switch (node.kind) {
      case 'trigger':
        return 'Trigger'
      case 'formula_source':
        return 'Formula'
      case 'value_source':
        return 'Value'
      case 'condition':
        return 'Condition'
      case 'logic_gate':
        return node.op.toUpperCase()
      case 'transform':
        return node.config.kind === 'plugin_query'
          ? 'Plugin Query'
          : node.config.kind === 'filter_rows'
            ? 'Filter'
            : node.config.kind === 'column_aggregate'
              ? 'Aggregate'
              : node.config.kind === 'list_item'
                ? 'List Item'
                : node.config.kind === 'object_transform'
                  ? node.config.mode === 'extract'
                    ? 'Unpack'
                    : node.config.mode === 'list'
                      ? 'Compose List'
                      : node.config.mode === 'merge'
                        ? 'Update Object'
                        : 'Compose Object'
                  : node.config.kind === 'math'
                    ? 'Math'
                    : node.config.kind === 'date_calc'
                      ? 'Date'
                      : node.config.kind === 'string_op'
                        ? 'Text'
                        : 'Expression'
      case 'map_list':
        return 'Map List'
      case 'for_each':
        return 'For Each'
      case 'loop_start':
        return graph.nodes[node.parentLoopId]?.kind === 'map_list' ? 'Map Start' : 'Loop Start'
      case 'loop_end':
        return graph.nodes[node.parentLoopId]?.kind === 'map_list' ? 'Map End' : 'Loop End'
      case 'set':
        return 'Set Value'
      case 'append':
        return 'Add to List'
      case 'call':
        return 'Plugin Call'
    }
  }

  function nodeTitle(node: FlowNode): string {
    switch (node.kind) {
      case 'trigger': {
        if (node.events.length === 0) return 'Trigger'
        if (node.events.length === 1) {
          const ev = node.events[0]
          if (ev.kind === 'schedule') {
            if (ev.schedule.mode === 'cron') return `Cron ${ev.schedule.cron}`
            return scheduleDescription(ev.schedule)
          }
          if (ev.kind === 'value_change') {
            return `When ${nodeSummary(node, values, graph)}`
          }
          return 'Custom Trigger'
        }
        return 'Trigger'
      }
      case 'formula_source':
        return 'Auto-watched Inputs'
      case 'value_source':
        return valueSourceDisplayLabel(node, values, graph)
      case 'condition':
        return 'Condition'
      case 'logic_gate':
        return node.op === 'and'
          ? 'Match All'
          : node.op === 'or'
            ? 'Match Any'
            : 'Invert'
      case 'transform':
        if (node.config.kind === 'plugin_query') {
          return (
            node.label?.trim() ||
            (node.config.pluginAlias && node.config.functionName
              ? `${node.config.pluginAlias}.${node.config.functionName}`
              : 'Plugin Query')
          )
        }
        return node.label?.trim() || nodeKindLabel(node)
      case 'map_list':
        return mapListDefaultLabel(node, values, graph)
      case 'for_each':
        return `Each ${node.item || 'item'}`
      case 'loop_start':
        return graph.nodes[node.parentLoopId]?.kind === 'map_list' ? 'Map Start' : 'Loop Start'
      case 'loop_end':
        return graph.nodes[node.parentLoopId]?.kind === 'map_list' ? 'Map End' : 'Loop End'
      case 'set':
        return 'Set Value'
      case 'append':
        return 'Add to List'
      case 'call':
        return node.pluginAlias && node.functionName
          ? `${node.pluginAlias}.${node.functionName}`
          : 'Plugin Call'
    }
  }

  function cardSummary(node: FlowNode): string {
    if (node.kind === 'trigger') {
      if (node.events.length === 0) return 'Pick a trigger to start'
      const raw =
        nodeTitle(node) === 'Trigger' ? nodeSummary(node, values, graph) : nodeTitle(node)
      return raw.replace(/^When\s+/, '')
    }
    if (node.kind === 'loop_start') {
      const parent = graph.nodes[node.parentLoopId]
      const itemName = isLoopContainerNode(parent) ? loopContainerItemName(parent) : 'item'
      return `Each ${itemName}`
    }
    if (node.kind === 'loop_end') {
      const parent = graph.nodes[node.parentLoopId]
      return parent?.kind === 'map_list' ? 'Mapped item' : 'Done'
    }
    if (node.kind === 'set' || node.kind === 'append') {
      const parentLoop = node.parentLoopId ? graph.nodes[node.parentLoopId] : undefined
      const itemName = isLoopContainerNode(parentLoop) ? loopContainerItemName(parentLoop) : 'item'
      const target = effectiveActionTarget(graph, node, values)
      if (incomingDataEdge(graph, node.id, 'value')) {
        return target
          ? targetDisplayName(target, values, itemName)
          : node.kind === 'append'
            ? 'Pick list'
            : 'Pick target'
      }
      const raw = nodeSummary(node, values, graph)
      if (node.kind === 'set') return raw.replace(/^Set\s+/, '')
      return raw.replace(/^Add\s+to\s+/, '')
    }
    return nodeSummary(node, values, graph)
  }

  function cardOutputTypeLabel(node: FlowNode): string | null {
    if (node.kind === 'trigger' && node.events.length === 1) {
      const ev = node.events[0]
      if (ev.kind === 'schedule' && ev.schedule.mode !== 'cron') {
        const cron = scheduleTrigger(ev.schedule).cron?.trim()
        if (cron) return cron
      }
      return null
    }
    // FR-AUTO-252: multi-port cards (Transforms, Plugin Queries, and Record Value blocks)
    // already display output types on their right-hand ports; keep compact type badges
    // only on compact single-row Value cards.
    if (node.kind === 'value_source' && node.value?.kind !== 'record') {
      return compactTypeLabel(resolveValueSourceType(node, graph, values, catalog))
    }
    return null
  }

  function cardOutputTypeTitle(node: FlowNode): string | null {
    if (node.kind === 'trigger') return cardOutputTypeLabel(node)
    if (node.kind === 'value_source' && node.value?.kind !== 'record') {
      return flowTypeLabel(resolveValueSourceType(node, graph, values, catalog))
    }
    return null
  }

  function dataTypeAccentVars(typeName?: string): { fg: string; bg: string } {
    switch (typeName) {
      case 'string':
      case 'url':
        return { fg: 'var(--flow-type-text)', bg: 'var(--flow-type-text-bg)' }
      case 'integer':
      case 'float':
        return { fg: 'var(--flow-type-number)', bg: 'var(--flow-type-number-bg)' }
      case 'boolean':
        return { fg: 'var(--flow-type-boolean)', bg: 'var(--flow-type-boolean-bg)' }
      case 'time':
      case 'duration':
        return { fg: 'var(--flow-type-time)', bg: 'var(--flow-type-time-bg)' }
      case 'list':
        return { fg: 'var(--flow-type-list)', bg: 'var(--flow-type-list-bg)' }
      case 'record':
      case 'dict':
      case 'reference':
      case 'user':
      case 'coordinates':
      case 'color':
        return { fg: 'var(--flow-type-object)', bg: 'var(--flow-type-object-bg)' }
      default:
        return { fg: 'var(--flow-type-default)', bg: 'var(--flow-type-default-bg)' }
    }
  }

  function cardValueTypeName(node: FlowNode): string | null {
    if (node.kind === 'value_source') {
      return resolveValueSourceType(node, graph, values, catalog).type
    }
    return null
  }

  const isFormula = $derived(graph.mode === 'formula')
  const atNodeLimit = $derived(Object.keys(graph.nodes).length >= MAX_FLOW_NODES)
  const pluginBtnHardDisabled = $derived(isFormula || atNodeLimit)
  const pluginBtnReason = $derived.by((): string | null => {
    if (isFormula) return 'Plugins require a scheduled flow (convert Formula to Flow first)'
    if (atNodeLimit) return `Maximum of ${MAX_FLOW_NODES} blocks reached`
    const queryCheck = canAddNodeKind(graph, 'plugin_query', { catalog })
    const callCheck = canAddNodeKind(graph, 'call', { catalog })
    if (!queryCheck.allowed && !callCheck.allowed) {
      const hasAnyPlugin = (catalog?.plugins ?? []).some((p) => p.functions.length > 0)
      if (!hasAnyPlugin) return 'No plugins are installed yet — click to view details'
      return callCheck.reason
    }
    return null
  })
</script>

<div
  class="flow-canvas-shell"
  class:following={followed !== null}
  class:connecting={Boolean(wireDrag || pendingConnect)}
  style:--flow-follow={followed?.color}
>
  <div
    class="flow-canvas-surface"
    class:space-pan={spaceHeld}
    class:panning
    class:dragging-node={Boolean(draggingNode?.moved)}
    class:dragging-wire={Boolean(wireDrag?.moved)}
    role="grid"
    tabindex="-1"
    aria-label="Automation flow canvas"
    bind:this={surface}
    style:--flow-grid-size={`${Math.max(10, FLOW_GRID_SIZE * viewport.zoom)}px`}
    style:--flow-grid-x={`${viewport.x}px`}
    style:--flow-grid-y={`${viewport.y}px`}
    use:wheel
    use:twoFingers
    onauxclick={handleAuxClick}
    onpointerdown={handleSurfacePointerDown}
    onpointermove={handlePointerMove}
    onpointerup={handlePointerUp}
    onpointercancel={handlePointerUp}
    onpointerleave={handlePointerLeave}
    onclick={() => {
      if (suppressCanvasClick) {
        suppressCanvasClick = false
        return
      }
      if (pendingConnect) {
        pendingConnect = null
        return
      }
      if (!draggingNode?.moved && !wireDrag?.moved) onselect(null)
    }}
    onkeydown={(event) => {
      if (event.key === 'Escape' && event.target === event.currentTarget) {
        pendingConnect = null
        onselect(null)
      }
    }}
  >
    <div
      class="flow-world"
      style:transform={`translate(${viewport.x}px, ${viewport.y}px) scale(${viewport.zoom})`}
      style:--flow-inverse={1 / viewport.zoom}
    >
      <FlowEdgeSvg
        edges={renderEdges}
        {draftWire}
        {highlightedNodeId}
        {canEdit}
        animateFlow={!wireMotionPaused && !prefersReducedMotion}
        oninsert={handleEdgeInsert}
        ondisconnect={handleEdgeDisconnect}
      />

      <div role="row" aria-label={isFormula ? 'Formula flow' : 'Automation flow blocks'}>
        {#each topLevelNodes as node (node.id)}
          {@const rect = layout.nodes[node.id] ?? {
            id: node.id,
            x: node.pos.x,
            y: node.pos.y,
            width: NODE_WIDTH,
            height: NODE_HEIGHT,
            portY: NODE_PORT_Y,
            ports: [],
          }}
          {@const problems = problemsByNode[node.id] ?? []}
          {#if node.kind === 'for_each' || node.kind === 'map_list'}
            {@const mapOutType =
              node.kind === 'map_list'
                ? resolveMapListOutputType(node, graph, values, catalog)
                : null}
            {@const hasAnchors = Boolean(
              findLoopStartNode(graph, node.id) || findLoopEndNode(graph, node.id),
            )}
            <FlowLoopContainer
              id={node.id}
              kind={node.kind}
              title={nodeTitle(node)}
              summary={nodeSummary(node, values, graph)}
              itemName={loopContainerItemName(node)}
              readOnlyItems={node.kind === 'for_each' ? isLoopReadOnly(graph, node.id) : false}
              outputTypeLabel={mapOutType ? compactTypeLabel(mapOutType) : null}
              outputTypeTitle={mapOutType ? flowTypeLabel(mapOutType) : null}
              {hasAnchors}
              x={rect.x}
              y={rect.y}
              width={rect.width}
              height={rect.height}
              portY={rect.portY}
              ports={rect.ports}
              portStates={portStatesByNode[node.id] ?? {}}
              errorPorts={errorPortsByNode[node.id] ?? {}}
              selected={selectedNodeId === node.id}
              focused={activeFocusId === node.id}
              {canEdit}
              touchDeleteOpen={touchDeleteNodeId === node.id}
              errorCount={problems.length}
              errorSummary={problemSummary(problems)}
              errorRelated={errorNodeIds.has(node.id)}
              errorFocused={focusedErrorNodeIds.has(node.id)}
              innerCount={node.bodyNodeIds.length}
              remoteSelectors={remoteSelectorsByNode.get(node.id) ?? []}
              {onselect}
              onfocus={(id) => (focusedNodeId = id)}
              ondelete={(id) => {
                if (touchDeleteNodeId === id) touchDeleteNodeId = null
                handleRemoveNode(id)
              }}
              ontouchdeleteopen={handleTouchDeleteOpen}
              onaddinner={(loopId, anchor) =>
                openPalette({ parentLoopId: loopId }, anchor)}
              onpointerdragstart={handleNodeDragStart}
              onportpointerdown={handlePortPointerDown}
              onportclick={handlePortClick}
              onhover={(id) => (hoveredNodeId = id)}
              onkeydown={handleNodeKeyDown}
            />
            {#each containerInnerChildren(node) as child (child.id)}
              {@const childRect = layout.nodes[child.id]}
              {#if childRect}
                {@const childProblems = problemsByNode[child.id] ?? []}
                {@const childAnchor =
                  child.kind === 'loop_start'
                    ? 'start'
                    : child.kind === 'loop_end'
                      ? 'end'
                      : null}
                <FlowNodeCard
                  id={child.id}
                  category={cardCategory(child)}
                  variant={cardVariant(child)}
                  anchor={childAnchor}
                  icon={cardIcon(child)}
                  kindLabel={nodeKindLabel(child)}
                  title={nodeTitle(child)}
                  summary={cardSummary(child)}
                  outputTypeLabel={cardOutputTypeLabel(child)}
                  outputTypeTitle={cardOutputTypeTitle(child)}
                  valueTypeName={cardValueTypeName(child)}
                  x={childRect.x}
                  y={childRect.y}
                  width={childRect.width}
                  height={childRect.height}
                  portY={childRect.portY}
                  ports={childRect.ports}
                  portStates={portStatesByNode[child.id] ?? {}}
                  errorPorts={errorPortsByNode[child.id] ?? {}}
                  selected={selectedNodeId === child.id}
                  focused={activeFocusId === child.id}
                  {canEdit}
                  deletable={isDeletable(child)}
                  touchDeleteOpen={touchDeleteNodeId === child.id}
                  errorCount={childProblems.length}
                  errorSummary={problemSummary(childProblems)}
                  errorRelated={errorNodeIds.has(child.id)}
                  errorFocused={focusedErrorNodeIds.has(child.id)}
                  collisionText={collisionNodeIds.has(child.id)
                    ? 'Multiple branches write this same target'
                    : null}
                  remoteSelectors={remoteSelectorsByNode.get(child.id) ?? []}
                  {onselect}
                  onfocus={(id) => (focusedNodeId = id)}
                  ondelete={(id) => {
                    if (touchDeleteNodeId === id) touchDeleteNodeId = null
                    handleRemoveNode(id)
                  }}
                  ontouchdeleteopen={handleTouchDeleteOpen}
                  {onrenameport}
                  onportpointerdown={handlePortPointerDown}
                  onportclick={handlePortClick}
                  onhover={(id) => (hoveredNodeId = id)}
                  onkeydown={handleNodeKeyDown}
                />
              {/if}
            {/each}
          {:else}
            <FlowNodeCard
              id={node.id}
              category={cardCategory(node)}
              variant={cardVariant(node)}
              icon={cardIcon(node)}
              kindLabel={nodeKindLabel(node)}
              title={nodeTitle(node)}
              summary={cardSummary(node)}
              outputTypeLabel={cardOutputTypeLabel(node)}
              outputTypeTitle={cardOutputTypeTitle(node)}
              valueTypeName={cardValueTypeName(node)}
              x={rect.x}
              y={rect.y}
              width={rect.width}
              height={rect.height}
              portY={rect.portY}
              ports={rect.ports}
              portStates={portStatesByNode[node.id] ?? {}}
              errorPorts={errorPortsByNode[node.id] ?? {}}
              selected={selectedNodeId === node.id}
              focused={activeFocusId === node.id}
              {canEdit}
              deletable={isDeletable(node)}
              touchDeleteOpen={touchDeleteNodeId === node.id}
              errorCount={problems.length}
              errorSummary={problemSummary(problems)}
              errorRelated={errorNodeIds.has(node.id)}
              errorFocused={focusedErrorNodeIds.has(node.id)}
              collisionText={collisionNodeIds.has(node.id)
                ? 'Multiple branches write this same target'
                : null}
              remoteSelectors={remoteSelectorsByNode.get(node.id) ?? []}
              {onselect}
              onfocus={(id) => (focusedNodeId = id)}
              ondelete={(id) => {
                if (touchDeleteNodeId === id) touchDeleteNodeId = null
                handleRemoveNode(id)
              }}
              ontouchdeleteopen={handleTouchDeleteOpen}
              {onrenameport}
              onpointerdragstart={handleNodeDragStart}
              onportpointerdown={handlePortPointerDown}
              onportclick={handlePortClick}
              onhover={(id) => (hoveredNodeId = id)}
              onkeydown={handleNodeKeyDown}
            />
          {/if}
        {/each}
      </div>

      {#each remotePointers as pointer (pointer.clientId)}
        <div
          class="flow-remote-pointer"
          data-flow-pointer={pointer.name}
          aria-hidden="true"
          style:transform={`translate(${pointer.x}px, ${pointer.y}px) scale(var(--flow-inverse, 1))`}
          style:color={pointer.color}
        >
          <Icon name="cursor" />
          <span class="flow-remote-pointer-name" style:background={pointer.color}>
            <span class="flow-remote-pointer-avatar">
              <MemberAvatar name={pointer.name} avatarUrl={pointer.avatar} />
            </span>
            <span>{pointer.name}</span>
          </span>
        </div>
      {/each}
    </div>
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
    <!-- FR-AUTO-235: whose flow canvas view this viewer is following. -->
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

  <!-- Floating Bottom Bar: Canvas Controls Island (Zoom / Fit / single Tidy) + Block Add Bar (1–8) -->
  <div class="flow-canvas-bottom-bar" bind:this={bottomBarContainerEl}>
    <div
      class="flow-controls-island flow-toolbar"
      role="toolbar"
      {...({ focusgroup: 'toolbar wrap' } as Record<string, string>)}
      aria-label="Canvas controls"
      bind:this={toolbarEl}
    >
      <div class="flow-controls-group" role="group" aria-label="Zoom">
        <button
          type="button"
          class="flow-tool-btn has-key"
          aria-label="Zoom out"
          title="Zoom out (-)"
          onclick={() => zoomStep(-1)}
        >
          <FlowIcon name="zoom-out" size={15} />
          <span class="flow-tool-key" aria-hidden="true">-</span>
        </button>
        <button
          type="button"
          class="flow-tool-btn flow-zoom-readout"
          aria-label="Reset zoom"
          title="Reset zoom (0)"
          onclick={resetZoom}
        >
          <span>{Math.round(viewport.zoom * 100)}%</span>
        </button>
        <button
          type="button"
          class="flow-tool-btn has-key"
          aria-label="Zoom in"
          title="Zoom in (+)"
          onclick={() => zoomStep(1)}
        >
          <FlowIcon name="zoom-in" size={15} />
          <span class="flow-tool-key" aria-hidden="true">+</span>
        </button>
        <button
          type="button"
          class="flow-tool-btn has-key"
          aria-label="Fit flow to view"
          title="Fit to view (F)"
          onclick={handleFitClick}
        >
          <FlowIcon name="fit" size={15} />
          <span>Fit</span>
          <span class="flow-tool-key" aria-hidden="true">F</span>
        </button>
      </div>
      {#if canEdit}
        <span class="flow-controls-separator" role="separator" aria-orientation="vertical"></span>
        <div class="flow-controls-group" role="group" aria-label="Layout">
          <button
            type="button"
            class="flow-tool-btn has-key"
            aria-label="Tidy layout"
            title="Tidy layout (T)"
            onclick={handleTidy}
          >
            <FlowIcon name="tidy" size={15} />
            <span>Tidy</span>
            <span class="flow-tool-key" aria-hidden="true">T</span>
          </button>
        </div>
      {/if}
      {#if !prefersReducedMotion}
        <span class="flow-controls-separator" role="separator" aria-orientation="vertical"></span>
        <div class="flow-controls-group" role="group" aria-label="Wire motion">
          <button
            type="button"
            class="flow-tool-btn"
            aria-label={wireMotionPaused ? 'Play wire flow animation' : 'Pause wire flow animation'}
            title={wireMotionPaused ? 'Play wire flow animation' : 'Pause wire flow animation'}
            onclick={() => (wireMotionPaused = !wireMotionPaused)}
          >
            <FlowIcon name={wireMotionPaused ? 'play' : 'pause'} size={14} />
          </button>
        </div>
      {/if}
    </div>

    {#if canEdit}
      <div
        class="flow-controls-island flow-block-bar"
        role="toolbar"
        {...({ focusgroup: 'toolbar wrap' } as Record<string, string>)}
        aria-label="Add blocks"
        bind:this={blockBarEl}
      >
        <div class="flow-controls-group" role="group" aria-label="Triggers and inputs">
          <button
            type="button"
            class="flow-tool-btn has-key"
            aria-label="Add Trigger"
            title={isFormula
              ? 'Convert Formula to Flow to add triggers'
              : atNodeLimit
                ? `Maximum of ${MAX_FLOW_NODES} blocks reached`
                : 'Add a Trigger block (1)'}
            aria-disabled={isFormula || atNodeLimit ? 'true' : undefined}
            onclick={() => {
              if (!isFormula && !atNodeLimit) onaddtrigger()
            }}
          >
            <Icon name="plus" size={12} />
            <span>Trigger</span>
            <span class="flow-tool-key" aria-hidden="true">1</span>
          </button>
          <button
            type="button"
            class="flow-tool-btn has-key"
            aria-label="Add Value"
            title={atNodeLimit
              ? `Maximum of ${MAX_FLOW_NODES} blocks reached`
              : 'Add a typed Value block (2)'}
            aria-disabled={atNodeLimit ? 'true' : undefined}
            onclick={() => {
              if (!atNodeLimit) onaddstep({}, 'value_source')
            }}
          >
            <Icon name="plus" size={12} />
            <span>Value</span>
            <span class="flow-tool-key" aria-hidden="true">2</span>
          </button>
        </div>
        <span class="flow-controls-separator" role="separator" aria-orientation="vertical"></span>
        <div class="flow-controls-group" role="group" aria-label="Logic">
          <button
            type="button"
            class="flow-tool-btn has-key"
            aria-label="Add Condition"
            title={isFormula
              ? 'Conditions are not available in Formula mode'
              : atNodeLimit
                ? `Maximum of ${MAX_FLOW_NODES} blocks reached`
                : 'Add an atomic Condition block (3)'}
            aria-disabled={isFormula || atNodeLimit ? 'true' : undefined}
            onclick={() => {
              if (!isFormula && !atNodeLimit) onaddstep({}, 'condition')
            }}
          >
            <Icon name="plus" size={12} />
            <span>Condition</span>
            <span class="flow-tool-key" aria-hidden="true">3</span>
          </button>
          <button
            type="button"
            class="flow-tool-btn has-key"
            aria-label="Add Logic Gate (AND / OR)"
            title={isFormula
              ? 'Logic Gates are not available in Formula mode'
              : atNodeLimit
                ? `Maximum of ${MAX_FLOW_NODES} blocks reached`
                : 'Add an AND / OR / NOT Logic Gate (4)'}
            aria-disabled={isFormula || atNodeLimit ? 'true' : undefined}
            onclick={() => {
              if (!isFormula && !atNodeLimit) onaddstep({}, 'logic_gate')
            }}
          >
            <Icon name="plus" size={12} />
            <span>AND / OR</span>
            <span class="flow-tool-key" aria-hidden="true">4</span>
          </button>
        </div>
        <span class="flow-controls-separator" role="separator" aria-orientation="vertical"></span>
        <div class="flow-controls-group" role="group" aria-label="Transforms, actions, and plugins">
          <button
            type="button"
            class="flow-tool-btn has-key"
            bind:this={transformBtnEl}
            aria-label="Add Transform"
            title={atNodeLimit
              ? `Maximum of ${MAX_FLOW_NODES} blocks reached`
              : 'Add a Data Transform block (5)'}
            aria-disabled={atNodeLimit ? 'true' : undefined}
            onclick={(event) => {
              if (atNodeLimit) return
              openPalette(
                {
                  filterKinds: [
                    'map_list',
                    'filter_rows',
                    'column_aggregate',
                    'list_item',
                    'object_transform',
                    'compose',
                    'math',
                    'date_calc',
                    'string_op',
                  ],
                },
                event.currentTarget,
              )
            }}
          >
            <Icon name="plus" size={12} />
            <span>Transform</span>
            <span class="flow-tool-key" aria-hidden="true">5</span>
          </button>
          <button
            type="button"
            class="flow-tool-btn has-key"
            bind:this={actionBtnEl}
            aria-label="Add Action"
            title={atNodeLimit
              ? `Maximum of ${MAX_FLOW_NODES} blocks reached`
              : 'Add an Action block (6)'}
            aria-disabled={atNodeLimit ? 'true' : undefined}
            onclick={(event) => {
              if (atNodeLimit) return
              openPalette(
                { filterKinds: ['set', 'append', 'call'] },
                event.currentTarget,
              )
            }}
          >
            <Icon name="plus" size={12} />
            <span>Action</span>
            <span class="flow-tool-key" aria-hidden="true">6</span>
          </button>
          <button
            type="button"
            class="flow-tool-btn has-key"
            aria-label="Add Loop"
            title={isFormula
              ? 'For-Each loops are not available in Formula mode'
              : atNodeLimit
                ? `Maximum of ${MAX_FLOW_NODES} blocks reached`
                : 'Add a For-Each Loop container (7)'}
            aria-disabled={isFormula || atNodeLimit ? 'true' : undefined}
            onclick={() => {
              if (!isFormula && !atNodeLimit) onaddstep({}, 'for_each')
            }}
          >
            <Icon name="plus" size={12} />
            <span>Loop</span>
            <span class="flow-tool-key" aria-hidden="true">7</span>
          </button>
          <button
            type="button"
            class="flow-tool-btn has-key"
            bind:this={pluginBtnEl}
            aria-label="Add Plugin"
            title={pluginBtnReason ?? 'Add a Plugin Query or Plugin Call (8)'}
            aria-disabled={pluginBtnHardDisabled ? 'true' : undefined}
            onclick={(event) => {
              if (pluginBtnHardDisabled) return
              openPalette(
                { filterKinds: ['plugin_query', 'call'] },
                event.currentTarget,
              )
            }}
          >
            <Icon name="plus" size={12} />
            <span>Plugin</span>
            <span class="flow-tool-key" aria-hidden="true">8</span>
          </button>
        </div>
      </div>
    {/if}
  </div>

  <FlowNodePalette
    open={paletteOpen}
    options={paletteOptions}
    spliceSteps={paletteSpliceSteps}
    dropSteps={paletteDropSteps}
    anchorRect={paletteAnchor}
    boundsRect={canvasBoundsRect}
    onselect={handlePaletteSelect}
    onselectstep={handlePaletteSpliceSelect}
    onselectdrop={handlePaletteDropSelect}
    onclose={() => closePalette(true)}
  />

  <!-- Searchable Connect-a-Value popover (pull-to-spawn on data input port or inspector button) -->
  {#if valuePicker}
    <div
      class="flow-palette-popover"
      role="dialog"
      tabindex="-1"
      aria-label={valuePickerIsTargetPort
        ? valuePickerTargetNode?.kind === 'append'
          ? 'Connect list or checklist'
          : 'Connect target'
        : 'Connect a value'}
      style:left={`${valuePickerPosition.left}px`}
      style:top={`${valuePickerPosition.top}px`}
      bind:this={valuePickerPanel}
      onpointerdown={(event) => event.stopPropagation()}
    >
      <div class="flow-palette-search">
        <Icon name="search" size={14} />
        <input
          type="search"
          bind:this={valuePickerInput}
          bind:value={valuePickerQuery}
          placeholder={valuePickerIsTargetPort
            ? valuePickerTargetNode?.kind === 'append'
              ? 'Search lists or checklists…'
              : 'Search writable targets…'
            : valuePickerExpectedType && valuePickerExpectedType.type !== 'any'
              ? `Search ${compactTypeLabel(valuePickerExpectedType)} values or create…`
              : 'Search values or create inline value…'}
          aria-label="Search values to connect"
          autocomplete="off"
          autocorrect="off"
          autocapitalize="none"
          spellcheck="false"
          onkeydown={handleValuePickerSearchKeydown}
        />
        <button
          type="button"
          class="flow-node-action-btn"
          aria-label="Close value picker"
          onclick={() => closeValuePicker(true)}
        >
          <Icon name="close" size={13} />
        </button>
      </div>
      <!-- svelte-ignore a11y_no_static_element_interactions -->
      <div class="flow-palette-list" onkeydown={handleValuePickerListKeydown}>
        {#if valuePickerCreateOptions.length > 0}
          <div>
            <div class="flow-palette-group-label">Create inline value block</div>
            <ul class="flow-palette-items">
              {#each valuePickerCreateOptions as opt (opt.id)}
                {@const optColors = dataTypeAccentVars(opt.valueTypeName)}
                <li>
                  <button
                    type="button"
                    class="flow-palette-item"
                    title={opt.detail}
                    onclick={() => chooseValuePickerCreate(opt)}
                  >
                    <span
                      class="flow-node-icon"
                      style:--node-accent={optColors.fg}
                      style:--node-accent-bg={optColors.bg}
                    >
                      <Icon name="plus" size={13} />
                    </span>
                    <span class="flow-palette-item-body">
                      <span class="flow-palette-item-head">
                        <span class="flow-palette-item-title">{opt.title}</span>
                        <span class="flow-type-badge" title={opt.fullTypeLabel}>{opt.typeLabel}</span>
                      </span>
                      <span class="flow-palette-item-desc">{opt.detail}</span>
                    </span>
                  </button>
                </li>
              {/each}
            </ul>
          </div>
        {/if}
        {#if valuePickerGrouped.length === 0 && valuePickerCreateOptions.length === 0}
          <p class="muted small" style="margin: 8px 10px;">
            {valuePickerIsTargetPort
              ? valuePickerTargetNode?.kind === 'append'
                ? 'No list properties or checklists available on this page.'
                : 'No writable page values available.'
              : valuePickerExpectedType && valuePickerExpectedType.type !== 'any'
                ? `No matching ${compactTypeLabel(valuePickerExpectedType)} values available.`
                : 'No matching values available.'}
          </p>
        {:else}
          {#each valuePickerGrouped as section (section.id)}
            <div>
              <div class="flow-palette-group-label">{section.title}</div>
              <ul class="flow-palette-items">
                {#each section.items as pill (pill.id)}
                  {@const pillColors = dataTypeAccentVars(pill.type.type)}
                  {@const pillCompactType = compactTypeLabel(pill.type)}
                  <li>
                    <button
                      type="button"
                      class="flow-palette-item"
                      title={`${pill.detail} (${pill.typeLabel})`}
                      onclick={() => chooseValuePickerPill(pill)}
                    >
                      <span
                        class="flow-node-icon"
                        style:--node-accent={pillColors.fg}
                        style:--node-accent-bg={pillColors.bg}
                      >
                        <FlowIcon name="value" size={14} />
                      </span>
                      <span class="flow-palette-item-body">
                        <span class="flow-palette-item-head">
                          <span class="flow-palette-item-title">{pill.label}</span>
                          <span class="flow-type-badge" title={pill.typeLabel}>{pillCompactType}</span>
                        </span>
                        <span class="flow-palette-item-desc">
                          {pill.detail}
                        </span>
                      </span>
                    </button>
                  </li>
                {/each}
              </ul>
            </div>
          {/each}
        {/if}
      </div>
    </div>
  {/if}
</div>
