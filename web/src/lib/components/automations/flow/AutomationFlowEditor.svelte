<!--
  @component
  Postman Flows-style Visual Automation Flow Canvas Editor v2 (DR-0076,
  FR-AUTO-229–FR-AUTO-236):
  - Top bar: Back, Name, Enabled, Flow / Formula pill (+ Convert to Triggered
    Flow for formulas), Runs offline / Runs on server pill, Tidy, Fullscreen,
    Cancel, Save
  - Full-bleed left-to-right pan/zoom FlowCanvas + docked desktop / slide-over
    mobile FlowInspector with Available Data pills
  - Calm new-automation onboarding: Trigger inspector open on mount, incomplete
    onboarding notices suppressed via `visibleFlowProblems` until Save is
    attempted while live semantic errors surface immediately
  - Collapsible bottom Rhai & Diagnostics drawer
  - Live WASM validation via `analyze`, `FR-AUTO-032` error summary on failed
    save, `FR-AUTO-033` read-only view, `FR-AUTO-035` unsaved draft persistence,
    and `FR-AUTO-235` real-time Flow Awareness
-->
<script lang="ts">
  import { onMount, tick, untrack } from 'svelte'
  import type { ExpressionLabels, ExpressionRule } from '@/lib/api/wasm'
  import { pageExpressionValues } from '@/lib/app/automationValues.svelte'
  import { announceStatus } from '@/lib/app/notices.svelte'
  import { pluginCatalogState, refreshPluginCatalog } from '@/lib/app/pluginCatalog.svelte'
  import {
    clearFlowAwareness,
    clearFlowPointer,
    presenceState,
    publishFlowPointer,
    publishFlowSelection,
    publishFlowView,
  } from '@/lib/app/presence.svelte'
  import { awarenessMemberKey } from '@/lib/collab/awareness'
  import { forEachListBlock as forEachListBlockXml } from '@/lib/components/automations/expressionValues'
  import Icon from '@/lib/components/common/Icon.svelte'
  import PresenceAvatars, {
    type PresenceUser,
  } from '@/lib/components/common/PresenceAvatars.svelte'
  import {
    type AutomationProblem,
    type AutomationReport,
    type DslType,
    locationLabels,
    partLabel,
    type SchedulePreview,
    type ScheduleTrigger,
  } from '@/lib/models/automations'
  import { compileFlowToRules, compileHeaderToXml } from '@/lib/models/flowCompile'
  import { decompileRulesToFlow } from '@/lib/models/flowDecompile'
  import {
    type AddableNodeKind,
    actionNodeId,
    addConditionToLane,
    addNodeToLane,
    addTriggerBranch,
    addTriggerToBranch,
    addValueSourceNode,
    type ConditionOperator,
    canConnectPorts,
    connectPorts,
    convertFormulaToRules,
    disconnectEdge,
    type FlowGraph,
    type FlowNode,
    type FlowProblem,
    type ForEachNode,
    graphProblems,
    type InsertableStep,
    insertBridgeConditionBetween,
    insertStepOnEdge,
    type LogicGateOp,
    laneConditionEntries,
    loopBodyNodeId,
    mapProblemsToNodes,
    moveActionNode,
    type NodePosition,
    removeNode,
    setLogicGateOp,
    setNodePosition,
    tidyFlowLayout,
    updateNode,
    type ValueRef,
    visibleFlowProblems,
  } from '@/lib/models/flowGraph'
  import { computeFlowLayout } from '@/lib/models/flowLayout'
  import { automationFromRulesDraft, type RulesDraft } from '@/lib/models/rulesDraft'
  import FlowCanvas from './FlowCanvas.svelte'
  import FlowIcon from './FlowIcon.svelte'
  import FlowInspector from './FlowInspector.svelte'

  interface Props {
    draft: RulesDraft
    /** The automation's page: the page its values and header are of. */
    page: string
    pageTitle?: string
    creating?: boolean
    canEdit: boolean
    /** Heading id linked by `AutomationsPage`'s `aria-labelledby`. */
    titleId?: string
    labelledby?: string
    /** What the core says of the draft, as it would be stored. */
    analyze: (draft: RulesDraft) => AutomationReport
    /** The types and names the draft's fields are checked with. */
    context: (draft: RulesDraft) => { env: Record<string, DslType>; labels: ExpressionLabels }
    /** FR-AUTO-070: live offline next-runs preview for schedules. */
    preview?: (trigger: ScheduleTrigger) => SchedulePreview
    onsave: (draft: RulesDraft) => boolean
    oncancel: () => void
    /** Back to the list, keeping unsaved changes (FR-AUTO-035). */
    onlist?: () => void
    /** What it holds after each change, kept while unsaved (FR-AUTO-035). */
    onchange?: (edited: RulesDraft) => void
  }

  let {
    draft,
    page,
    pageTitle = '',
    creating = false,
    canEdit,
    titleId,
    labelledby,
    analyze,
    context,
    preview,
    onsave,
    oncancel,
    onlist,
    onchange,
  }: Props = $props()

  const uid = $props.id()
  const now = Date.now()
  const resolvedTitleId = $derived(titleId ?? labelledby ?? `${uid}-title`)

  const baseValues = $derived(pageExpressionValues(null))
  const catalog = $derived(pluginCatalogState.catalog)

  // Calm new-automation onboarding: brand-new empty drafts or explicit `creating` suppress
  // incomplete notices until Save is attempted while live semantic errors still appear at once.
  const isNew = untrack(() => {
    if (creating) return true
    if (draft.name.trim() !== '') return false
    return (
      draft.rules.length === 1 &&
      draft.rules[0].on.trim() === '' &&
      draft.rules[0].if.length === 0 &&
      draft.rules[0].actions.length === 0
    )
  })

  // Hydrate graph once on mount for this automation draft (`{#key rules.id}`).
  let graph = $state<FlowGraph>(
    untrack(() => {
      const initialDraft = structuredClone($state.snapshot(draft))
      const initialReport = analyze(initialDraft)
      const initialWatches = initialReport.analysis?.watches
        ? locationLabels(automationFromRulesDraft(initialDraft), initialReport.analysis.watches)
        : []
      return decompileRulesToFlow(
        initialDraft,
        pageExpressionValues(null),
        initialWatches,
        pluginCatalogState.catalog,
      )
    }),
  )

  let selectedNodeId = $state<string | null>(untrack(() => graph.lanes[0]?.triggerNodeId ?? null))
  let triedSave = $state(false)
  let savedProblems = $state<AutomationProblem[]>([])
  let diagnosticsOpen = $state(false)
  let expanded = $state(false)
  // FR-AUTO-235: collaborator member key (`awarenessMemberKey`) currently being followed.
  let following = $state<string | null>(null)

  const automationId = $derived(draft.id)
  const remotePointers = $derived(presenceState.flowPointers[automationId] ?? [])
  const remoteSelections = $derived(presenceState.flowSelections[automationId] ?? [])
  const remoteViews = $derived(presenceState.flowViews[automationId] ?? [])

  function memberKey(entry: {
    clientId: number
    name: string
    id?: PresenceUser['id']
  }): string {
    return awarenessMemberKey(entry) || `client:${entry.clientId}`
  }

  const collaborators = $derived.by<PresenceUser[]>(() => {
    const byKey = new Map<string, PresenceUser>()
    const add = (entry: {
      clientId: number
      name: string
      color: string
      id?: PresenceUser['id']
      avatar?: string
    }): void => {
      const key = memberKey(entry)
      if (byKey.has(key)) return
      byKey.set(key, {
        clientId: entry.clientId,
        name: entry.name,
        color: entry.color,
        id: entry.id,
        avatar: entry.avatar,
      })
    }
    for (const v of remoteViews) add(v)
    for (const s of remoteSelections) add(s)
    for (const p of remotePointers) add(p)
    return [...byKey.values()].sort(
      (a, b) => a.name.localeCompare(b.name) || a.clientId - b.clientId,
    )
  })

  const followed = $derived(
    following === null
      ? null
      : (remoteViews.find((v) => memberKey(v) === following) ?? null),
  )

  let summary = $state<HTMLElement | null>(null)
  let nameInput = $state<HTMLInputElement | null>(null)
  let headingEl = $state<HTMLElement | null>(null)
  let canvasRef = $state<FlowCanvas | null>(null)

  const compiledDraft = $derived(compileFlowToRules($state.snapshot(graph)))
  const report = $derived(analyze(compiledDraft))
  const checked = $derived(context(compiledDraft))

  // FR-AUTO-195 / FR-AUTO-228: keep Formula auto-watched source card live as actions change.
  const displayGraph = $derived.by<FlowGraph>(() => {
    if (graph.mode !== 'formula') return graph
    const lane = graph.lanes[0]
    const trig = lane ? graph.nodes[lane.triggerNodeId] : undefined
    if (trig?.kind !== 'formula_source') return graph
    const liveWatches = report.analysis?.watches
      ? locationLabels(automationFromRulesDraft(compiledDraft), report.analysis.watches)
      : []
    return {
      ...graph,
      nodes: {
        ...graph.nodes,
        [trig.id]: { ...trig, watches: liveWatches },
      },
    }
  })

  const layout = $derived(computeFlowLayout(displayGraph, baseValues, catalog))
  const liveProblems = $derived<FlowProblem[]>([
    ...report.problems,
    ...graphProblems(displayGraph),
  ])
  const displayedProblems = $derived(
    visibleFlowProblems(liveProblems, { isNew, saveAttempted: triedSave }),
  )
  const mappedProblems = $derived(mapProblemsToNodes(displayGraph, displayedProblems))

  const hasAnyTriggerEvent = $derived(
    displayGraph.lanes.some((lane) =>
      lane.triggerNodeIds.some((tid) => {
        const n = displayGraph.nodes[tid]
        return n?.kind === 'trigger' ? n.events.length > 0 : n?.kind === 'formula_source'
      }),
    ),
  )

  // FR-AUTO-198: live detection of cross-branch Set nodes targeting the same page value.
  const collisionNodeIds = $derived.by(() => {
    const byTarget = new Map<string, Array<{ nodeId: string; laneIndex: number }>>()
    for (const node of Object.values(graph.nodes)) {
      if (node.kind !== 'set' || !node.target || 'item' in node.target) continue
      const key = JSON.stringify(
        Object.entries(node.target)
          .filter(([k, v]) => k !== 'of' && v !== '')
          .sort(([a], [b]) => a.localeCompare(b)),
      )
      const list = byTarget.get(key) ?? []
      list.push({ nodeId: node.id, laneIndex: node.laneIndex })
      byTarget.set(key, list)
    }
    const collided = new Set<string>()
    for (const entries of byTarget.values()) {
      const distinctLanes = new Set(entries.map((e) => e.laneIndex))
      if (distinctLanes.size > 1) {
        for (const e of entries) collided.add(e.nodeId)
      }
    }
    return collided
  })

  const selectedNode = $derived<FlowNode | null>(
    selectedNodeId ? (displayGraph.nodes[selectedNodeId] ?? null) : null,
  )

  /** Traces the list block of an enclosing For-Each loop (including through Filter Rows). */
  function forEachListBlock(loopNode: ForEachNode): string | null {
    const traceRef = (ref: ValueRef | null | undefined, seen = new Set<string>()): string | null => {
      if (!ref) return null
      if (ref.kind === 'page_value') {
        if (
          ref.column ||
          ref.field ||
          (ref.path && ref.path.length > 0) ||
          ref.attrs.row ||
          ref.attrs.column ||
          ref.attrs.field ||
          ref.attrs.property
        ) {
          return null
        }
        return ref.attrs.block ?? null
      }
      if (ref.kind === 'transform_output' && !seen.has(ref.nodeId)) {
        seen.add(ref.nodeId)
        const tx = graph.nodes[ref.nodeId]
        if (tx?.kind === 'transform' && tx.config.kind === 'filter_rows') {
          return traceRef(tx.config.source, seen)
        }
      }
      return null
    }
    if (loopNode.list.kind === 'ref') return traceRef(loopNode.list.ref)
    if (loopNode.list.kind === 'expr') {
      return forEachListBlockXml(loopNode.list.xml)
    }
    return null
  }

  const selectedLoopBlock = $derived.by(() => {
    if (!selectedNode?.parentLoopId) return null
    const parent = graph.nodes[selectedNode.parentLoopId]
    return parent?.kind === 'for_each' ? forEachListBlock(parent) : null
  })

  const inspectorValues = $derived(pageExpressionValues(selectedLoopBlock))

  const selectedHeaderRule = $derived<ExpressionRule>({ header: true, page, now })
  const selectedBodyRule = $derived.by<ExpressionRule>(() => {
    if (!selectedNode) return { on: '', page, now }
    const lane = graph.lanes[selectedNode.laneIndex]
    if (!lane) return { on: '', page, now }
    if (lane.isFormula) return { formula: true, page, now }
    const allEvents = lane.triggerNodeIds.flatMap((tid) => {
      const trig = graph.nodes[tid]
      return trig?.kind === 'trigger' ? trig.events : []
    })
    return { on: compileHeaderToXml(allEvents), page, now }
  })

  // FR-AUTO-235: clear local awareness & reset follow when leaving or switching automations.
  $effect(() => {
    const id = automationId
    untrack(() => {
      following = null
    })
    return () => {
      clearFlowAwareness(id)
    }
  })

  // FR-AUTO-235: stop following if the followed collaborator leaves this automation.
  $effect(() => {
    if (following === null) return
    if (!followed) {
      untrack(() => {
        following = null
      })
    }
  })

  // FR-AUTO-235: publish currently selected flow node so teammates see selection rings.
  $effect(() => {
    const id = automationId
    const ids = selectedNodeId ? [selectedNodeId] : []
    untrack(() => publishFlowSelection(id, ids))
  })

  // FR-AUTO-035: persist every draft mutation (including dragged `ui` coordinates) while unsaved.
  $effect(() => {
    const held = compiledDraft
    if (!canEdit) return
    untrack(() => onchange?.(held))
  })

  // FR-AUTO-134: refresh plugin catalog; focus Name for writers, heading for readers.
  onMount(() => {
    void refreshPluginCatalog()
    if (canEdit) nameInput?.focus()
    else headingEl?.focus()
  })

  // Escape exits fullscreen when no dialog/popover handled it.
  $effect(() => {
    if (!expanded) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented) {
        expanded = false
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  })

  function handleUpdateNode(nodeId: string, updater: (node: FlowNode) => FlowNode): void {
    if (!canEdit) return
    graph = updateNode(graph, nodeId, updater, baseValues, catalog)
  }

  function valueRefKey(ref: ValueRef): string {
    if (ref.kind === 'clock') return `clock:${ref.which}`
    if (ref.kind === 'page_value') {
      const attrs = Object.entries(ref.attrs)
        .filter(([, v]) => v !== '')
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => `${k}=${v}`)
        .join('&')
      return `val:${attrs}:${ref.of ?? ''}:${ref.column ?? ''}:${ref.field ?? ''}:${(ref.path ?? []).join('.')}`
    }
    return JSON.stringify(ref)
  }

  function defaultValueSourceRef(laneIndex: number): ValueRef {
    const lane = graph.lanes[laneIndex]
    const used = new Set<string>()
    if (lane) {
      for (const vid of lane.valueSourceNodeIds) {
        const vn = graph.nodes[vid]
        if (vn?.kind === 'value_source' && !vn.parentLoopId) {
          used.add(valueRefKey(vn.ref))
        }
      }
    }
    const pageValues = baseValues.values.filter((v) => v.node === 'value')
    for (const pv of pageValues) {
      const candidate: ValueRef = { kind: 'page_value', attrs: { ...pv.attrs } }
      if (!used.has(valueRefKey(candidate))) return candidate
    }
    const clocks: ValueRef[] = [
      { kind: 'clock', which: 'today' },
      { kind: 'clock', which: 'now' },
    ]
    for (const clk of clocks) {
      if (!used.has(valueRefKey(clk))) return clk
    }
    if (pageValues[0]) {
      return { kind: 'page_value', attrs: { ...pageValues[0].attrs } }
    }
    return { kind: 'clock', which: 'today' }
  }

  function handleAddStep(
    target: { laneIndex: number; parentLoopId?: string; afterNodeId?: string },
    kind: AddableNodeKind,
  ): void {
    if (!canEdit) return
    const res = addNodeToLane(graph, target.laneIndex, kind, {
      parentLoopId: target.parentLoopId,
      afterNodeId: target.afterNodeId,
      values: baseValues,
      catalog,
      ...(kind === 'value_source' ? { ref: defaultValueSourceRef(target.laneIndex) } : {}),
    })
    if (!res) return
    graph = res.graph
    selectedNodeId = res.nodeId
    announceStatus('Block added')
  }

  function handleAddTriggerBranch(): void {
    if (!canEdit) return
    const res = addTriggerBranch(graph, baseValues)
    if (!res) return
    graph = res.graph
    selectedNodeId = res.triggerNodeId
    announceStatus('Trigger branch added')
  }

  function handleAddSharedTrigger(laneIndex: number): void {
    if (!canEdit) return
    const res = addTriggerToBranch(graph, laneIndex, { values: baseValues, catalog })
    if (!res) return
    graph = res.graph
    selectedNodeId = res.triggerNodeId
    announceStatus('Converging trigger added')
  }

  function handleInsertStep(edgeId: string, step: InsertableStep): void {
    if (!canEdit) return
    const res = insertStepOnEdge(graph, edgeId, step, baseValues, catalog)
    if (!res) return
    graph = res.graph
    selectedNodeId = res.nodeId
    announceStatus(`Inserted ${step.label}`)
  }

  function handleInsertBridge(
    fromNodeId: string,
    toNodeId: string,
    operator: ConditionOperator,
  ): void {
    if (!canEdit) return
    const res = insertBridgeConditionBetween(graph, fromNodeId, toNodeId, operator, {
      values: baseValues,
      catalog,
    })
    if (!res) return
    graph = res.graph
    selectedNodeId = res.nodeId
    announceStatus('Condition bridge inserted')
  }

  function handleConnectPorts(
    fromNodeId: string,
    fromPortId: string,
    toNodeId: string,
    toPortId: string,
  ): void {
    if (!canEdit) return
    const next = connectPorts(
      graph,
      fromNodeId,
      fromPortId,
      toNodeId,
      toPortId,
      baseValues,
      catalog,
    )
    if (next === graph) return
    graph = next
    if (selectedNodeId && !graph.nodes[selectedNodeId]) {
      selectedNodeId = graph.nodes[toNodeId] ? toNodeId : (graph.lanes[0]?.triggerNodeId ?? null)
    }
  }

  function handleDisconnectEdge(edgeId: string): void {
    if (!canEdit) return
    const next = disconnectEdge(graph, edgeId, baseValues, catalog)
    if (next === graph) return
    graph = next
    if (selectedNodeId && !graph.nodes[selectedNodeId]) {
      selectedNodeId = graph.lanes[0]?.triggerNodeId ?? null
    }
    announceStatus('Wire disconnected')
  }

  function handleRebindValueSource(nodeId: string, ref: ValueRef): void {
    if (!canEdit) return
    const existing = graph.nodes[nodeId]
    if (existing?.kind !== 'value_source') return
    const outgoing = graph.edges.filter(
      (e) => e.kind === 'data' && e.fromNodeId === nodeId,
    )
    const created = addValueSourceNode(graph, existing.laneIndex, ref, {
      parentLoopId: existing.parentLoopId,
      values: baseValues,
      catalog,
    })
    if (!created) return
    let next = created.graph
    const newId = created.nodeId
    let allRewired = true
    for (const edge of outgoing) {
      const check = canConnectPorts(
        next,
        newId,
        'out',
        edge.toNodeId,
        edge.toPortId,
        baseValues,
        catalog,
      )
      if (check.ok) {
        next = connectPorts(
          next,
          newId,
          'out',
          edge.toNodeId,
          edge.toPortId,
          baseValues,
          catalog,
        )
      } else {
        allRewired = false
      }
    }
    if (newId !== nodeId && allRewired && next.nodes[nodeId]) {
      next = removeNode(next, nodeId, baseValues, catalog)
    }
    graph = next
    selectedNodeId = next.nodes[newId] ? newId : (selectedNodeId ?? null)
  }

  function handleSetGateOp(nodeId: string, op: LogicGateOp): void {
    if (!canEdit) return
    graph = setLogicGateOp(graph, nodeId, op, baseValues, catalog)
    announceStatus(`Logic gate switched to ${op.toUpperCase()}`)
  }

  function handleAddConditionToBranch(laneIndex: number, gateNodeId?: string): void {
    if (!canEdit) return
    if (gateNodeId && graph.nodes[gateNodeId]?.kind === 'logic_gate') {
      const created = addConditionToLane(graph, laneIndex, {
        autoGate: false,
        values: baseValues,
        catalog,
      })
      if (!created) return
      const gateNode = created.graph.nodes[gateNodeId]
      const targetPort =
        gateNode?.kind === 'logic_gate' && gateNode.op === 'not' ? 'in:0' : 'in:add'
      graph = connectPorts(
        created.graph,
        created.nodeId,
        'out',
        gateNodeId,
        targetPort,
        baseValues,
        catalog,
      )
      selectedNodeId = created.nodeId
      announceStatus('Condition added and connected')
      return
    }
    const created = addConditionToLane(graph, laneIndex, {
      values: baseValues,
      catalog,
    })
    if (!created) return
    graph = created.graph
    selectedNodeId = created.nodeId
    announceStatus('Condition added')
  }

  function handleRemoveNode(nodeId: string): void {
    if (!canEdit) return
    graph = removeNode(graph, nodeId, baseValues, catalog)
    if (selectedNodeId === nodeId || (selectedNodeId && !graph.nodes[selectedNodeId])) {
      selectedNodeId = null
    }
    announceStatus('Block removed')
  }

  function handleMoveAction(nodeId: string, direction: -1 | 1): void {
    if (!canEdit) return
    const existing = graph.nodes[nodeId]
    if (!existing) return
    let nextSelectedId = selectedNodeId
    if (selectedNodeId === nodeId) {
      const nextOrder = existing.orderIndex + direction
      if (existing.parentLoopId) {
        const parent = graph.nodes[existing.parentLoopId]
        if (
          parent?.kind === 'for_each' &&
          nextOrder >= 0 &&
          nextOrder < parent.bodyNodeIds.length
        ) {
          nextSelectedId = loopBodyNodeId(existing.laneIndex, parent.orderIndex, nextOrder)
        }
      } else {
        const lane = graph.lanes[existing.laneIndex]
        if (lane && nextOrder >= 0 && nextOrder < lane.actionNodeIds.length) {
          nextSelectedId = actionNodeId(existing.laneIndex, nextOrder)
        }
      }
    }
    graph = moveActionNode(graph, nodeId, direction, baseValues)
    if (nextSelectedId && graph.nodes[nextSelectedId]) {
      selectedNodeId = nextSelectedId
    }
    announceStatus(direction < 0 ? 'Step moved earlier' : 'Step moved later')
  }

  function handleMoveNodePosition(nodeId: string, pos: NodePosition): void {
    if (!canEdit) return
    graph = setNodePosition(graph, nodeId, pos)
  }

  function handleTidy(): void {
    if (!canEdit) return
    handleStopFollowing()
    graph = tidyFlowLayout(graph)
    void tick().then(() => {
      canvasRef?.fitToView()
      announceStatus('Flow layout tidied')
    })
  }

  function handlePickCollaborator(person: PresenceUser): void {
    const key = memberKey(person)
    if (following === key) {
      following = null
      announceStatus(`Stopped following ${person.name}`)
      return
    }
    if (!remoteViews.some((v) => memberKey(v) === key)) return
    following = key
    announceStatus(`Following ${person.name}`)
  }

  function handleStopFollowing(): void {
    if (following === null) return
    const name = followed?.name
    following = null
    if (name) announceStatus(`Stopped following ${name}`)
  }

  function handleCanvasPointer(point: { x: number; y: number } | null): void {
    if (point === null) clearFlowPointer(automationId)
    else publishFlowPointer(automationId, point)
  }

  function handleBack(): void {
    following = null
    clearFlowAwareness(automationId)
    ;(onlist ?? oncancel)()
  }

  function handleCancel(): void {
    following = null
    clearFlowAwareness(automationId)
    oncancel()
  }

  function handleConvertFormula(): void {
    if (!canEdit || graph.mode !== 'formula') return
    graph = convertFormulaToRules(graph, baseValues)
    selectedNodeId = graph.lanes[0]?.triggerNodeId ?? null
    announceStatus('Converted formula to triggered flow')
  }

  function focusProblem(problem: AutomationProblem): void {
    if (problem.nodeId && graph.nodes[problem.nodeId]) {
      selectedNodeId = problem.nodeId
      return
    }
    const lane = problem.rule !== undefined ? graph.lanes[problem.rule] : undefined
    if (!lane) return
    if (problem.part === 'condition') {
      const entries = laneConditionEntries(graph, lane)
      selectedNodeId =
        entries[problem.index] ??
        lane.conditionNodeIds[problem.index] ??
        lane.logicGateNodeIds[0] ??
        lane.triggerNodeId
    } else if (problem.part === 'action') {
      selectedNodeId = lane.actionNodeIds[problem.index] ?? lane.triggerNodeId
    } else {
      selectedNodeId = lane.triggerNodeId
    }
  }

  async function submit(event: SubmitEvent): Promise<void> {
    event.preventDefault()
    if (!canEdit) return
    triedSave = true
    const graphSnapshot = $state.snapshot(graph)
    const snapshot = compileFlowToRules(graphSnapshot)
    savedProblems = [...analyze(snapshot).problems, ...graphProblems(graphSnapshot)]
    if (snapshot.name.trim() !== '' && savedProblems.length === 0 && onsave(snapshot)) return
    await tick()
    summary?.focus()
  }

  const totalSaveIssues = $derived(savedProblems.length + (graph.name.trim() === '' ? 1 : 0))
</script>

<form
  class="flow-editor-root"
  class:expanded
  aria-labelledby={resolvedTitleId}
  novalidate
  onsubmit={(event) => void submit(event)}
>
  <h1 id={resolvedTitleId} tabindex="-1" class="visually-hidden" bind:this={headingEl}>
    {#if creating}
      New automation
    {:else}
      {graph.name.trim() || 'Unnamed automation'}
    {/if}
    {#if pageTitle}
      — {pageTitle}
    {/if}
  </h1>

  <!-- Top bar -->
  <header class="flow-topbar">
    <div class="flow-topbar-left">
      <button
        type="button"
        class="settings-back"
        aria-label="Back to the automations"
        title="Back to the automations"
        onclick={handleBack}
      >
        <Icon name="arrow-left" />
        <span>Back</span>
      </button>

      <div class="flow-name-group">
        <label for={`${uid}-name`} class="visually-hidden">Name</label>
        <input
          id={`${uid}-name`}
          class="flow-name-input"
          name="name"
          required
          maxlength="200"
          autocomplete="off"
          placeholder="Name this automation…"
          disabled={!canEdit}
          aria-invalid={triedSave && graph.name.trim() === '' ? 'true' : 'false'}
          bind:this={nameInput}
          bind:value={graph.name}
        />
      </div>

      <label class="automation-check">
        <input
          type="checkbox"
          class="property-boolean"
          disabled={!canEdit}
          bind:checked={graph.enabled}
        />
        <span>Enabled</span>
      </label>

      <span class="flow-pill" class:flow-pill-formula={graph.mode === 'formula'}>
        <FlowIcon name={graph.mode === 'formula' ? 'formula' : 'trigger'} size={12} />
        <span>{graph.mode === 'formula' ? 'Formula' : 'Flow'}</span>
      </span>

      {#if canEdit && graph.mode === 'formula'}
        <button
          type="button"
          class="secondary small"
          onclick={handleConvertFormula}
        >
          Convert to Triggered Flow
        </button>
      {/if}

      {#if report.analysis?.runs_offline}
        <span class="flow-pill flow-pill-offline">
          <Icon name="check" size={12} />
          <span>Runs offline</span>
        </span>
      {:else if report.analysis?.needs_server}
        <span class="flow-pill flow-pill-server">
          <Icon name="clock" size={12} />
          <span>Runs on server</span>
        </span>
      {/if}

      {#if !canEdit}
        <span class="flow-pill flow-pill-readonly">
          <Icon name="eye" size={12} />
          <span>Read-only</span>
        </span>
      {/if}
    </div>

    <div class="flow-topbar-right">
      {#if collaborators.length > 0}
        <div class="flow-presence">
          <PresenceAvatars
            users={collaborators}
            onpick={handlePickCollaborator}
            picked={collaborators.find((p) => memberKey(p) === following)?.clientId ?? null}
            pickLabel={(user, isPicked) => {
              if (isPicked) return `Stop following ${user.name}`
              const key = memberKey(user)
              const hasView = remoteViews.some((v) => memberKey(v) === key)
              return hasView
                ? `Follow ${user.name}`
                : `${user.name} is viewing this automation`
            }}
          />
        </div>
      {/if}

      {#if canEdit}
        <button
          type="button"
          class="secondary small"
          aria-label="Tidy layout"
          title="Reset manual node positions and auto-layout"
          onclick={handleTidy}
        >
          <FlowIcon name="tidy" size={13} />
          <span>Tidy</span>
        </button>
      {/if}

      <button
        type="button"
        class="secondary small"
        aria-label={expanded ? 'Exit fullscreen' : 'Fullscreen'}
        aria-pressed={expanded ? 'true' : 'false'}
        title={expanded ? 'Exit fullscreen' : 'Fullscreen'}
        onclick={() => (expanded = !expanded)}
      >
        <Icon name={expanded ? 'collapse' : 'expand'} size={13} />
      </button>

      <button type="button" class="secondary small" onclick={handleCancel}>
        {canEdit ? 'Cancel' : 'Back to the list'}
      </button>

      {#if canEdit}
        <button type="submit" class="small">Save automation</button>
      {/if}
    </div>
  </header>

  <!-- FR-AUTO-032: Clickable validation summary on failed Save -->
  {#if triedSave && totalSaveIssues > 0}
    <div
      class="flow-validation-banner"
      role="alert"
      tabindex="-1"
      bind:this={summary}
    >
      <strong>
        <Icon name="alert-circle" size={14} />
        <span>
          {totalSaveIssues === 1
            ? '1 thing keeps this automation from being saved:'
            : `${totalSaveIssues} things keep this automation from being saved:`}
        </span>
      </strong>
      <ul class="flow-validation-list">
        {#if graph.name.trim() === ''}
          <li>
            <button
              type="button"
              class="flow-validation-item-btn"
              onclick={() => nameInput?.focus()}
            >
              Name: give it a name
            </button>
          </li>
        {/if}
        {#each savedProblems as entry, idx (idx)}
          <li>
            <button
              type="button"
              class="flow-validation-item-btn"
              onclick={() => focusProblem(entry)}
            >
              {partLabel(entry)}: {entry.message}
            </button>
          </li>
        {/each}
      </ul>
    </div>
  {/if}

  <!-- Main Workspace: Full-bleed Canvas + Docked / Slide-Over Inspector -->
  <div class="flow-workspace">
    <FlowCanvas
      bind:this={canvasRef}
      graph={displayGraph}
      {layout}
      values={baseValues}
      {catalog}
      problemsByNode={mappedProblems.byNode}
      {collisionNodeIds}
      {selectedNodeId}
      {canEdit}
      {remotePointers}
      {remoteSelections}
      {followed}
      onselect={(id) => (selectedNodeId = id)}
      onaddstep={handleAddStep}
      onaddtrigger={handleAddTriggerBranch}
      oninsertstep={handleInsertStep}
      oninsertbridge={handleInsertBridge}
      onconnectports={handleConnectPorts}
      ondisconnectedge={handleDisconnectEdge}
      onremovenode={handleRemoveNode}
      onmovenode={handleMoveNodePosition}
      ontidy={handleTidy}
      onpointer={handleCanvasPointer}
      onview={(view) => publishFlowView(automationId, view)}
      onstopfollow={handleStopFollowing}
    />

    <FlowInspector
      node={selectedNode}
      graph={displayGraph}
      values={inspectorValues}
      {catalog}
      env={checked.env}
      labels={checked.labels}
      headerRule={selectedHeaderRule}
      bodyRule={selectedBodyRule}
      problems={selectedNode ? (mappedProblems.byNode[selectedNode.id] ?? []) : []}
      {canEdit}
      {preview}
      onupdate={handleUpdateNode}
      onremove={handleRemoveNode}
      onmoveaction={handleMoveAction}
      onrebindvalue={handleRebindValueSource}
      onsetgateop={handleSetGateOp}
      onconnectports={handleConnectPorts}
      ondisconnectedge={handleDisconnectEdge}
      onaddconditiontobranch={handleAddConditionToBranch}
      onaddsharedtrigger={handleAddSharedTrigger}
      onselectnode={(id) => (selectedNodeId = id)}
      onconvertformula={graph.mode === 'formula' ? handleConvertFormula : undefined}
      onclose={() => (selectedNodeId = null)}
    />
  </div>

  <!-- Collapsible Rhai & Diagnostics Drawer (FR-AUTO-008, FR-AUTO-230) -->
  <div class="flow-diagnostics-drawer flow-drawer">
    <button
      type="button"
      class="flow-diagnostics-toggle"
      aria-expanded={diagnosticsOpen ? 'true' : 'false'}
      aria-controls={`${uid}-diagnostics-body`}
      onclick={() => (diagnosticsOpen = !diagnosticsOpen)}
    >
      <span class="flow-field-row">
        <FlowIcon name="code" size={14} />
        <span>Rhai &amp; Diagnostics</span>
        {#if displayedProblems.length > 0}
          <span class="flow-status-badge error">
            <Icon name="alert-circle" size={11} />
            <span>
              {displayedProblems.length === 1
                ? '1 issue'
                : `${displayedProblems.length} issues`}
            </span>
          </span>
        {:else if liveProblems.length > 0}
          <span class="flow-status-badge neutral">
            <span>{hasAnyTriggerEvent ? 'Draft in progress' : 'Pick a trigger to start'}</span>
          </span>
        {:else}
          <span class="flow-status-badge valid">
            <Icon name="check" size={11} />
            <span>Valid</span>
          </span>
        {/if}
      </span>
      <Icon name={diagnosticsOpen ? 'chevron-down' : 'chevron-right'} size={12} />
    </button>

    {#if diagnosticsOpen}
      <div id={`${uid}-diagnostics-body`} class="flow-diagnostics-body">
        <div>
          <div class="flow-inspector-label" style="margin-bottom: 6px;">Generated Rhai</div>
          <pre class="flow-rhai-code"><code>{report.listing ?? '// No compiled listing yet'}</code></pre>
        </div>
        <div>
          <div class="flow-inspector-label" style="margin-bottom: 6px;">
            Diagnostics ({displayedProblems.length})
          </div>
          {#if displayedProblems.length === 0}
            <p class="muted small" style="margin: 0;">
              {liveProblems.length > 0
                ? 'Pick a trigger and add an action to finish setting up this automation.'
                : 'No validation problems.'}
            </p>
          {:else}
            <ul class="flow-validation-list">
              {#each displayedProblems as problem, idx (idx)}
                <li>
                  <button
                    type="button"
                    class="flow-validation-item-btn"
                    onclick={() => focusProblem(problem)}
                  >
                    {partLabel(problem)}: {problem.message}
                  </button>
                </li>
              {/each}
            </ul>
          {/if}
        </div>
      </div>
    {/if}
  </div>
</form>
