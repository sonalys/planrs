<!--
  @component
  Interactive pan/zoom Visual Automation Flow Canvas (DR-0076, FR-AUTO-229,
  FR-AUTO-231, FR-AUTO-234). Reuses `canvas.ts` viewport math (`Viewport`,
  `toCanvasPoint`, `zoomAt`, `stepZoom`, `revealViewport`), supports dragging
  nodes to persist manual `ui` coordinates, renders SVG execution & data wires,
  provides roving-tabindex spatial keyboard navigation, and hosts the floating
  zoom/fit/tidy toolbar island.
-->
<script lang="ts">
  import { onDestroy, onMount, tick, untrack } from 'svelte'
  import type { PluginCatalog } from '@/lib/api/plugins'
  import { announceStatus } from '@/lib/app/notices.svelte'
  import type {
    AwarenessFlowPointer,
    AwarenessFlowSelection,
    AwarenessFlowView,
  } from '@/lib/collab/awareness'
  import type { ExpressionValues } from '@/lib/components/automations/expressionValues'
  import Icon from '@/lib/components/common/Icon.svelte'
  import MemberAvatar from '@/lib/components/common/MemberAvatar.svelte'
  import { type AutomationProblem, typeLabel } from '@/lib/models/automations'
  import {
    followViewport,
    type Rect,
    revealViewport,
    stepZoom,
    toCanvasPoint,
    type Viewport,
    viewOf,
    zoomAt,
  } from '@/lib/models/canvas'
  import {
    type AddableNodeKind,
    type FlowGraph,
    type FlowLane,
    type FlowNode,
    isLoopReadOnly,
    MAX_RULES,
    type NodePosition,
    nodeSummary,
  } from '@/lib/models/flowGraph'
  import {
    type FlowLayout,
    NODE_HEIGHT,
    NODE_PORT_Y,
    NODE_WIDTH,
  } from '@/lib/models/flowLayout'
  import FlowEdgeSvg, { type FlowEdgeRenderItem } from './FlowEdgeSvg.svelte'
  import FlowIcon, { type FlowIconName } from './FlowIcon.svelte'
  import FlowLoopContainer from './FlowLoopContainer.svelte'
  import FlowNodeCard, { type FlowCardCategory, type FlowRemoteSelector } from './FlowNodeCard.svelte'
  import FlowNodePalette, { buildPaletteOptions } from './FlowNodePalette.svelte'

  interface PaletteTarget {
    laneIndex: number
    parentLoopId?: string
    afterNodeId?: string
  }

  interface Props {
    graph: FlowGraph
    layout: FlowLayout
    values: ExpressionValues
    catalog: PluginCatalog | null
    problemsByNode: Readonly<Record<string, AutomationProblem[]>>
    collisionNodeIds: ReadonlySet<string>
    selectedNodeId: string | null
    canEdit: boolean
    /** FR-AUTO-235: remote collaborators' live pointers, selections, and followed view. */
    remotePointers?: readonly AwarenessFlowPointer[]
    remoteSelections?: readonly AwarenessFlowSelection[]
    followed?: AwarenessFlowView | null
    onselect: (nodeId: string | null) => void
    onaddstep: (target: PaletteTarget, kind: AddableNodeKind) => void
    onremovenode: (nodeId: string) => void
    onaddlane: () => void
    onmovelane: (fromIndex: number, toIndex: number) => void
    onremovelane: (laneIndex: number) => void
    onmovenode: (nodeId: string, pos: NodePosition) => void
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
    collisionNodeIds,
    selectedNodeId,
    canEdit,
    remotePointers = [],
    remoteSelections = [],
    followed = null,
    onselect,
    onaddstep,
    onremovenode,
    onaddlane,
    onmovelane,
    onremovelane,
    onmovenode,
    ontidy,
    onpointer,
    onview,
    onstopfollow,
  }: Props = $props()

  let surface = $state<HTMLDivElement | null>(null)
  let toolbarEl = $state<HTMLDivElement | null>(null)
  let surfaceSize = $state({ width: 960, height: 560 })
  let viewport = $state<Viewport>({ x: 32, y: 40, zoom: 1 })
  let hasInitialFit = false

  let panning = $state(false)
  let panStart: {
    pointerId: number
    clientX: number
    clientY: number
    x: number
    y: number
    moved: boolean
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

  let hoveredNodeId = $state<string | null>(null)
  let focusedNodeId = $state<string | null>(null)
  let lastSelectedId = untrack(() => selectedNodeId)
  let lastNodeCount = untrack(() => Object.keys(graph.nodes).length)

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

  // + Add Step popover state
  let paletteOpen = $state(false)
  let paletteTarget = $state<PaletteTarget | null>(null)
  let paletteAnchor = $state<{ left: number; top: number; bottom: number; right: number } | null>(
    null,
  )
  let paletteTriggerEl: HTMLElement | null = null

  const activeFocusId = $derived.by(() => {
    if (focusedNodeId && graph.nodes[focusedNodeId]) return focusedNodeId
    if (selectedNodeId && graph.nodes[selectedNodeId]) return selectedNodeId
    return graph.lanes[0]?.triggerNodeId ?? null
  })

  const highlightedNodeId = $derived(hoveredNodeId ?? selectedNodeId ?? activeFocusId)

  const paletteOptions = $derived(
    paletteTarget
      ? buildPaletteOptions(graph, paletteTarget.laneIndex, paletteTarget.parentLoopId, catalog)
      : [],
  )

  const renderEdges = $derived.by((): FlowEdgeRenderItem[] =>
    layout.edges.map((laid) => {
      const fromNode = graph.nodes[laid.edge.fromNodeId]
      return {
        id: laid.edge.id,
        kind: laid.edge.kind === 'data' ? 'data' : 'execution',
        fromId: laid.edge.fromNodeId,
        toId: laid.edge.toNodeId,
        path: laid.d,
        midX: laid.mid.x,
        midY: laid.mid.y,
        label: laid.edge.dataType ?? laid.edge.label,
        insertable: laid.edge.kind === 'exec' && Boolean(laid.edge.insertAt),
        insertAriaLabel: fromNode
          ? `Insert step after ${nodeTitle(fromNode)}`
          : 'Insert step',
      }
    }),
  )

  onMount(() => {
    if (!surface) return
    const updateSize = () => {
      if (!surface) return
      const rect = surface.getBoundingClientRect()
      if (rect.width > 0 && rect.height > 0) {
        surfaceSize = { width: rect.width, height: rect.height }
        if (!hasInitialFit) {
          hasInitialFit = true
          if (!followed) fitToView()
        }
      }
    }
    updateSize()
    const observer =
      typeof ResizeObserver !== 'undefined' ? new ResizeObserver(updateSize) : null
    observer?.observe(surface)

    // toolbar guide: roving-tabindex fallback only when native focusgroup is unsupported.
    let cleanupToolbar: (() => void) | undefined
    if (toolbarEl && !('focusGroup' in HTMLElement.prototype)) {
      const bar = toolbarEl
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
      cleanupToolbar = () => {
        bar.removeEventListener('focusin', onFocusIn)
        bar.removeEventListener('keydown', onBarKeyDown)
      }
    }

    return () => {
      observer?.disconnect()
      cleanupToolbar?.()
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
          y: rect.y - 36,
          width: rect.width,
          height: Math.max(rect.height, 132) + 36,
        },
        false,
      )
    })
  })

  onDestroy(() => {
    onpointer?.(null)
    onview?.(null)
  })

  function moveView(next: Viewport): void {
    if (followed) onstopfollow?.()
    viewport = next
  }

  /** Bounding box covering all nodes plus lane headers, realistic card height, and trailing `+ Add step` controls. */
  function canvasContentBounds(): Rect {
    const base = layout.bounds
    const minX = base.x
    const minY = base.y - 36
    let maxX = base.x + base.width
    let maxY = base.y + base.height + 36
    if (canEdit) {
      for (const lane of graph.lanes) {
        const trailing = trailingAddPos(lane)
        maxX = Math.max(maxX, trailing.x + 120)
      }
      if (graph.mode === 'rules') {
        maxY = Math.max(maxY, base.y + base.height + 68)
      }
    }
    return {
      x: minX,
      y: minY,
      width: Math.max(1, maxX - minX),
      height: Math.max(1, maxY - minY),
    }
  }

  export function fitToView(): void {
    viewport = revealViewport({ x: 0, y: 0, zoom: 1 }, canvasContentBounds(), surfaceSize, 32, 20)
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

  function handleWheel(event: WheelEvent): void {
    if (!surface) return
    event.preventDefault()
    if (event.ctrlKey || event.metaKey) {
      const rect = surface.getBoundingClientRect()
      const screen = { x: event.clientX - rect.left, y: event.clientY - rect.top }
      const factor = event.deltaY < 0 ? 1.12 : 1 / 1.12
      moveView(zoomAt(viewport, screen, viewport.zoom * factor))
    } else {
      moveView({
        ...viewport,
        x: viewport.x - event.deltaX,
        y: viewport.y - event.deltaY,
      })
    }
  }

  function handleSurfacePointerDown(event: PointerEvent): void {
    suppressCanvasClick = false
    if (event.button !== 0) return
    const target = event.target as HTMLElement
    if (target.closest('.flow-node, .flow-loop-container, button, .flow-controls-island')) return
    panning = true
    panStart = {
      pointerId: event.pointerId,
      clientX: event.clientX,
      clientY: event.clientY,
      x: viewport.x,
      y: viewport.y,
      moved: false,
    }
    surface?.setPointerCapture?.(event.pointerId)
  }

  function handleNodeDragStart(nodeId: string, event: PointerEvent): void {
    suppressCanvasClick = false
    if (!canEdit || event.button !== 0) return
    const rect = layout.nodes[nodeId]
    if (!rect) return
    event.stopPropagation()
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

  function handlePointerMove(event: PointerEvent): void {
    reportPointer(event)
    if (draggingNode && draggingNode.pointerId === event.pointerId) {
      const dx = event.clientX - draggingNode.startClientX
      const dy = event.clientY - draggingNode.startClientY
      if (!draggingNode.moved) {
        if (Math.hypot(dx, dy) < 4) return
        draggingNode.moved = true
        surface?.setPointerCapture?.(event.pointerId)
      }
      const nextX = draggingNode.originX + dx / viewport.zoom
      const nextY = draggingNode.originY + dy / viewport.zoom
      onmovenode(draggingNode.nodeId, { x: nextX, y: nextY })
      return
    }
    if (panning && panStart && panStart.pointerId === event.pointerId) {
      const dx = event.clientX - panStart.clientX
      const dy = event.clientY - panStart.clientY
      if (!panStart.moved && Math.hypot(dx, dy) >= 4) panStart.moved = true
      moveView({
        ...viewport,
        x: panStart.x + dx,
        y: panStart.y + dy,
      })
    }
  }

  function handlePointerUp(event: PointerEvent): void {
    if (draggingNode && draggingNode.pointerId === event.pointerId) {
      if (draggingNode.moved) {
        suppressCanvasClick = true
        announceStatus('Node position updated')
        if (surface?.hasPointerCapture?.(event.pointerId)) {
          surface.releasePointerCapture(event.pointerId)
        }
      }
      draggingNode = null
      return
    }
    if (panning && panStart && panStart.pointerId === event.pointerId) {
      if (panStart.moved) suppressCanvasClick = true
      panning = false
      panStart = null
      if (surface?.hasPointerCapture?.(event.pointerId)) {
        surface.releasePointerCapture(event.pointerId)
      }
    }
  }

  function openPalette(target: PaletteTarget, anchorEl: HTMLElement): void {
    if (!canEdit) return
    paletteTriggerEl = anchorEl
    paletteTarget = target
    const rect = anchorEl.getBoundingClientRect()
    paletteAnchor = { left: rect.left, top: rect.top, bottom: rect.bottom, right: rect.right }
    paletteOpen = true
  }

  function closePalette(restoreFocus = true): void {
    paletteOpen = false
    paletteTarget = null
    if (restoreFocus && paletteTriggerEl) {
      const el = paletteTriggerEl
      paletteTriggerEl = null
      void tick().then(() => el.focus())
    }
  }

  function handlePaletteSelect(kind: AddableNodeKind): void {
    const target = paletteTarget
    closePalette(false)
    if (!target) return
    onaddstep(target, kind)
  }

  function handleEdgeInsert(edge: FlowEdgeRenderItem, anchor: HTMLElement): void {
    const found = layout.edges.find((e) => e.edge.id === edge.id)?.edge.insertAt
    if (!found) return
    openPalette(found, anchor)
  }

  // Spatial keyboard navigation (`spatial-navigation` guide: edge-based direction filter +
  // perpendicular overlap preference + weighted fallback).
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
    const padBottom = 64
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

  function handleNodeKeyDown(nodeId: string, event: KeyboardEvent): void {
    if (
      event.key === 'ArrowRight' ||
      event.key === 'ArrowLeft' ||
      event.key === 'ArrowDown' ||
      event.key === 'ArrowUp'
    ) {
      const next = findSpatialNeighbor(nodeId, event.key)
      if (!next) return // spatial-navigation: do not preventDefault at boundaries
      event.preventDefault()
      focusNodeById(next)
      return
    }
    if (event.key === '+' && canEdit) {
      const node = graph.nodes[nodeId]
      const el = surface?.querySelector<HTMLElement>(`[data-node-id="${CSS.escape(nodeId)}"]`)
      if (node && el) {
        event.preventDefault()
        openPalette(
          {
            laneIndex: node.laneIndex,
            parentLoopId: node.kind === 'for_each' ? node.id : node.parentLoopId,
            afterNodeId: node.kind === 'for_each' ? undefined : node.id,
          },
          el,
        )
      }
      return
    }
    if ((event.key === 'Delete' || event.key === 'Backspace') && canEdit) {
      const node = graph.nodes[nodeId]
      if (node && node.kind !== 'trigger' && node.kind !== 'formula_source') {
        event.preventDefault()
        const lane = graph.lanes[node.laneIndex]
        onremovenode(nodeId)
        if (lane) focusNodeById(lane.triggerNodeId)
      }
    }
  }

  function cardCategory(node: FlowNode): FlowCardCategory {
    switch (node.kind) {
      case 'trigger':
        return 'trigger'
      case 'formula_source':
        return 'formula'
      case 'condition':
        return 'condition'
      case 'transform':
        return 'transform'
      case 'for_each':
        return 'loop'
      case 'set':
      case 'append':
        return 'action'
      case 'call':
        return 'plugin'
    }
  }

  function cardIcon(node: FlowNode): FlowIconName {
    switch (node.kind) {
      case 'trigger':
        return node.events.some((e) => e.kind === 'schedule') ? 'schedule' : 'trigger'
      case 'formula_source':
        return 'formula'
      case 'condition':
        return 'condition'
      case 'transform':
        return node.config.kind === 'date_calc' ? 'schedule' : 'transform'
      case 'for_each':
        return 'loop'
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
      case 'condition':
        return 'Condition'
      case 'transform':
        return node.config.kind === 'filter_rows'
          ? 'Filter'
          : node.config.kind === 'column_aggregate'
            ? 'Aggregate'
            : node.config.kind === 'math'
              ? 'Math'
              : node.config.kind === 'date_calc'
                ? 'Date'
                : 'Expression'
      case 'for_each':
        return 'For Each'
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
      case 'trigger':
        return `Rule ${node.laneIndex + 1} Trigger`
      case 'formula_source':
        return 'Auto-watched Inputs'
      case 'condition':
        return node.group.combinator === 'or' ? 'Match Any (OR)' : 'Match All (AND)'
      case 'transform':
        return node.label?.trim() || nodeKindLabel(node)
      case 'for_each':
        return `Each ${node.item || 'item'}`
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

  function trailingAddPos(lane: FlowLane): { x: number; y: number } {
    const chainIds = [lane.triggerNodeId, ...lane.conditionNodeIds, ...lane.actionNodeIds]
    let maxRight = 48
    let portY = 48 + NODE_PORT_Y
    for (const id of chainIds) {
      const rect = layout.nodes[id]
      if (!rect) continue
      if (rect.x + rect.width >= maxRight) {
        maxRight = rect.x + rect.width
        portY = rect.y + rect.portY
      }
    }
    return { x: maxRight + 36, y: portY - 18 }
  }

  function laneBandPos(lane: FlowLane): { x: number; y: number } {
    const trig = layout.nodes[lane.triggerNodeId]
    if (!trig) return { x: 48, y: 40 }
    // Anchored by its bottom edge via CSS `translateY(-100%)` so there is always an 8px gap above the Trigger card.
    return { x: trig.x, y: trig.y - 8 }
  }

  function laneMainNodes(lane: FlowLane): FlowNode[] {
    const ids = [
      lane.triggerNodeId,
      ...lane.conditionNodeIds,
      ...lane.transformNodeIds,
      ...lane.actionNodeIds,
    ]
    return ids
      .map((id) => graph.nodes[id])
      .filter((node): node is FlowNode => Boolean(node))
  }
</script>

<div
  class="flow-canvas-shell"
  class:following={followed !== null}
  style:--flow-follow={followed?.color}
>
  <div
    class="flow-canvas-surface"
    class:panning
    class:dragging-node={Boolean(draggingNode?.moved)}
    role="grid"
    tabindex="-1"
    aria-label="Automation flow canvas"
    bind:this={surface}
    style:--flow-grid-size={`${Math.max(10, 24 * viewport.zoom)}px`}
    style:--flow-grid-x={`${viewport.x}px`}
    style:--flow-grid-y={`${viewport.y}px`}
    onwheel={handleWheel}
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
      if (!draggingNode?.moved) onselect(null)
    }}
    onkeydown={(event) => {
      if (event.key === 'Escape' && event.target === event.currentTarget) onselect(null)
    }}
  >
    <div
      class="flow-world"
      style:transform={`translate(${viewport.x}px, ${viewport.y}px) scale(${viewport.zoom})`}
      style:--flow-inverse={1 / viewport.zoom}
    >
      <FlowEdgeSvg
        edges={renderEdges}
        {highlightedNodeId}
        {canEdit}
        oninsert={handleEdgeInsert}
      />

      {#each graph.lanes as lane (lane.index)}
        {@const band = laneBandPos(lane)}
        {@const trailing = trailingAddPos(lane)}
        <div role="row" aria-label={lane.isFormula ? 'Formula lane' : `Rule ${lane.index + 1}`}>
          <div class="flow-lane-band" style:left={`${band.x}px`} style:top={`${band.y}px`}>
            <span>{lane.isFormula ? 'Formula' : `Rule ${lane.index + 1}`}</span>
            {#if canEdit && !lane.isFormula && graph.lanes.length > 1}
              <button
                type="button"
                class="flow-lane-band-btn"
                aria-label={`Move Rule ${lane.index + 1} up`}
                title="Move rule up"
                aria-disabled={lane.index === 0 ? 'true' : undefined}
                onclick={(event) => {
                  event.stopPropagation()
                  if (lane.index > 0) onmovelane(lane.index, lane.index - 1)
                }}
              >
                <FlowIcon name="arrow-up" size={12} />
              </button>
              <button
                type="button"
                class="flow-lane-band-btn"
                aria-label={`Move Rule ${lane.index + 1} down`}
                title="Move rule down"
                aria-disabled={lane.index === graph.lanes.length - 1 ? 'true' : undefined}
                onclick={(event) => {
                  event.stopPropagation()
                  if (lane.index < graph.lanes.length - 1) onmovelane(lane.index, lane.index + 1)
                }}
              >
                <FlowIcon name="arrow-down" size={12} />
              </button>
              <button
                type="button"
                class="flow-lane-band-btn"
                aria-label={`Remove Rule ${lane.index + 1}`}
                title="Remove rule"
                onclick={(event) => {
                  event.stopPropagation()
                  onremovelane(lane.index)
                }}
              >
                <Icon name="trash" size={12} />
              </button>
            {/if}
          </div>

          {#each laneMainNodes(lane) as node (node.id)}
            {@const rect = layout.nodes[node.id] ?? {
              x: 48,
              y: 48,
              width: NODE_WIDTH,
              height: NODE_HEIGHT,
              portY: NODE_PORT_Y,
            }}
            {@const problems = problemsByNode[node.id] ?? []}
            {#if node.kind === 'for_each'}
              <FlowLoopContainer
                id={node.id}
                title={nodeTitle(node)}
                summary={nodeSummary(node, values, graph)}
                itemName={node.item}
                readOnlyItems={isLoopReadOnly(graph, node.id)}
                x={rect.x}
                y={rect.y}
                width={rect.width}
                height={rect.height}
                portY={rect.portY}
                selected={selectedNodeId === node.id}
                focused={activeFocusId === node.id}
                {canEdit}
                errorCount={problems.length}
                innerCount={node.bodyNodeIds.length}
                remoteSelectors={remoteSelectorsByNode.get(node.id) ?? []}
                {onselect}
                onfocus={(id) => (focusedNodeId = id)}
                ondelete={onremovenode}
                onaddinner={(loopId, anchor) =>
                  openPalette({ laneIndex: lane.index, parentLoopId: loopId }, anchor)}
                onpointerdragstart={handleNodeDragStart}
                onhover={(id) => (hoveredNodeId = id)}
                onkeydown={handleNodeKeyDown}
              />
              {#each node.bodyNodeIds as bodyId (bodyId)}
                {@const child = graph.nodes[bodyId]}
                {@const childRect = layout.nodes[bodyId]}
                {#if child && childRect}
                  {@const childProblems = problemsByNode[bodyId] ?? []}
                  <FlowNodeCard
                    id={child.id}
                    category={cardCategory(child)}
                    icon={cardIcon(child)}
                    kindLabel={nodeKindLabel(child)}
                    title={nodeTitle(child)}
                    summary={nodeSummary(child, values, graph)}
                    x={childRect.x}
                    y={childRect.y}
                    width={childRect.width}
                    height={childRect.height}
                    portY={childRect.portY}
                    selected={selectedNodeId === child.id}
                    focused={activeFocusId === child.id}
                    {canEdit}
                    hasInPort={true}
                    hasOutPort={true}
                    errorCount={childProblems.length}
                    collisionText={collisionNodeIds.has(child.id)
                      ? 'Multiple rules write this same target (FR-AUTO-198)'
                      : null}
                    remoteSelectors={remoteSelectorsByNode.get(child.id) ?? []}
                    {onselect}
                    onfocus={(id) => (focusedNodeId = id)}
                    ondelete={onremovenode}
                    onhover={(id) => (hoveredNodeId = id)}
                    onkeydown={handleNodeKeyDown}
                  />
                {/if}
              {/each}
            {:else}
              <FlowNodeCard
                id={node.id}
                category={cardCategory(node)}
                icon={cardIcon(node)}
                kindLabel={nodeKindLabel(node)}
                title={nodeTitle(node)}
                summary={nodeSummary(node, values, graph)}
                outputTypeLabel={node.kind === 'transform' ? typeLabel(node.outputType) : null}
                x={rect.x}
                y={rect.y}
                width={rect.width}
                height={rect.height}
                portY={rect.portY}
                selected={selectedNodeId === node.id}
                focused={activeFocusId === node.id}
                {canEdit}
                deletable={node.kind !== 'trigger' && node.kind !== 'formula_source'}
                hasInPort={node.kind !== 'trigger' && node.kind !== 'formula_source'}
                hasOutPort={true}
                dataPortOut={node.kind === 'transform' || (node.kind === 'call' && Boolean(node.as))}
                errorCount={problems.length}
                collisionText={collisionNodeIds.has(node.id)
                  ? 'Multiple rules write this same target (FR-AUTO-198)'
                  : null}
                remoteSelectors={remoteSelectorsByNode.get(node.id) ?? []}
                {onselect}
                onfocus={(id) => (focusedNodeId = id)}
                ondelete={onremovenode}
                onpointerdragstart={handleNodeDragStart}
                onhover={(id) => (hoveredNodeId = id)}
                onkeydown={handleNodeKeyDown}
              />
            {/if}
          {/each}

          {#if canEdit}
            <button
              type="button"
              class="flow-add-step-btn"
              style:left={`${trailing.x}px`}
              style:top={`${trailing.y}px`}
              aria-label={`Add step to Rule ${lane.index + 1}`}
              onpointerdown={(event) => event.stopPropagation()}
              onclick={(event) => {
                event.stopPropagation()
                openPalette({ laneIndex: lane.index }, event.currentTarget)
              }}
            >
              <Icon name="plus" size={13} />
              <span>Add step</span>
            </button>
          {/if}
        </div>
      {/each}

      {#if canEdit && graph.mode === 'rules'}
        {@const atRuleLimit = graph.lanes.length >= MAX_RULES}
        <button
          type="button"
          class="flow-add-step-btn"
          style:left={`${layout.bounds.x}px`}
          style:top={`${layout.bounds.y + layout.bounds.height + 32}px`}
          disabled={atRuleLimit}
          aria-label={atRuleLimit
            ? `Add rule (${graph.lanes.length}/${MAX_RULES} limit reached)`
            : 'Add rule lane'}
          title={atRuleLimit
            ? `Maximum of ${MAX_RULES} rules reached`
            : 'Add a new rule lane'}
          onpointerdown={(event) => event.stopPropagation()}
          onclick={(event) => {
            event.stopPropagation()
            if (!atRuleLimit) onaddlane()
          }}
        >
          <Icon name="plus" size={13} />
          <span>{atRuleLimit ? `Add rule (${graph.lanes.length}/${MAX_RULES} limit)` : 'Add rule'}</span>
        </button>
      {/if}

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

  <!-- Floating zoom / fit / tidy toolbar island (`toolbar` guide) -->
  <div
    class="flow-controls-island"
    role="toolbar"
    {...({ focusgroup: 'toolbar wrap' } as Record<string, string>)}
    aria-label="Canvas controls"
    bind:this={toolbarEl}
  >
    <div class="flow-controls-group" role="group" aria-label="Zoom">
      <button
        type="button"
        class="flow-tool-btn"
        aria-label="Zoom out"
        title="Zoom out"
        onclick={() => zoomStep(-1)}
      >
        <FlowIcon name="zoom-out" size={15} />
      </button>
      <span class="flow-zoom-readout" aria-live="off">{Math.round(viewport.zoom * 100)}%</span>
      <button
        type="button"
        class="flow-tool-btn"
        aria-label="Zoom in"
        title="Zoom in"
        onclick={() => zoomStep(1)}
      >
        <FlowIcon name="zoom-in" size={15} />
      </button>
      <button
        type="button"
        class="flow-tool-btn"
        aria-label="Fit flow to view"
        title="Fit to view"
        onclick={handleFitClick}
      >
        <FlowIcon name="fit" size={15} />
        <span>Fit</span>
      </button>
    </div>
    {#if canEdit}
      <span class="flow-controls-separator" role="separator" aria-orientation="vertical"></span>
      <div class="flow-controls-group" role="group" aria-label="Layout">
        <button
          type="button"
          class="flow-tool-btn"
          aria-label="Tidy flow layout"
          title="Tidy layout (reset manual positions)"
          onclick={handleTidy}
        >
          <FlowIcon name="tidy" size={15} />
          <span>Tidy</span>
        </button>
      </div>
    {/if}
  </div>

  <FlowNodePalette
    open={paletteOpen}
    options={paletteOptions}
    anchorRect={paletteAnchor}
    onselect={handlePaletteSelect}
    onclose={() => closePalette(true)}
  />
</div>
