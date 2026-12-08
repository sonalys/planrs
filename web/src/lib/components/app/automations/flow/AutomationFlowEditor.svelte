<!--
  @component
  Graph-First Visual Automation Flow Canvas Editor (DR-0077, FR-AUTO-229–FR-AUTO-237):
  - Top bar: Back, Name, Enabled, Flow / Formula pill (+ Convert to Triggered
    Flow for formulas), Runs offline / Runs on server pill, Collaborators,
    Fullscreen, Cancel, Save (single Tidy button lives in bottom Canvas Controls
    island beside Fit — zero redundant chrome!)
  - Full-bleed non-moving Graph-First pan/zoom FlowCanvas (20px grid snap,
    Canvas shortcuts & keycaps, pull-to-spawn Value picker, first-class Plugin
    Queries & Calls) + docked desktop / slide-over mobile FlowInspector
  - Calm new-automation onboarding (`visibleFlowProblems`)
  - Collapsible bottom Rhai & Diagnostics drawer
  - Live WASM validation via `analyze`, `FR-AUTO-032` error summary on failed
    save, `FR-AUTO-033` read-only view, `FR-AUTO-035` unsaved draft persistence,
    and `FR-AUTO-235` real-time Flow Awareness
-->
<script lang="ts">
  import { onMount, tick, untrack } from 'svelte'
  import type { ExpressionLabels, ExpressionRule } from '@/lib/api/wasm'
  import { pageExpressionValues } from '@/lib/app/automations/automationValues'
  import { announceStatus } from '@/lib/app/core/notices.svelte'
  import { pluginCatalogState, refreshPluginCatalog } from '@/lib/app/plugins/pluginCatalog.svelte'
  import {
    clearFlowAwareness,
    clearFlowPointer,
    presenceState,
    publishFlowPointer,
    publishFlowSelection,
    publishFlowView,
  } from '@/lib/app/page/presence'
  import { awarenessMemberKey } from '@/lib/collab/awareness'
  import { forEachListBlock as forEachListBlockXml } from '@/lib/models/automations/expressionValues'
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
  } from '@/lib/models/automations/automations'
  import { compileFlowWithMap, compileHeaderToXml } from '@/lib/models/automations/flowCompile'
  import { hydrateFlowGraph } from '@/lib/models/automations/flowDecompile'
  import {
    type AddableNodeKind,
    addNode,
    type ConditionOperator,
    compareNodeIds,
    connectPorts,
    convertFormulaToRules,
    createNodeFromWireDrop,
    type DroppableStep,
    disconnectEdge,
    type ErrorScope,
    effectiveActionTarget,
    effectivePortSlot,
    effectiveTransformSource,
    errorHighlightsForGraph,
    errorScopeForProblem,
    type FlowGraph,
    type FlowNode,
    type FlowProblem,
    type ForEachNode,
    graphProblems,
    type InsertableStep,
    incomingBoolEdges,
    insertBridgeConditionBetween,
    insertStepOnEdge,
    isLoopContainerNode,
    type LogicGateOp,
    type MapListNode,
    mapProblemsToNodes,
    moveActionNode,
    type NodePosition,
    removeNode,
    type SlotValue,
    setLogicGateOp,
    setNodePosition,
    spawnConstantForPort,
    spawnValueForPort,
    type TriggerNode,
    tidyFlowLayout,
    updateNode,
    upstreamTriggerIds,
    type ValueRef,
    valueRefCanonicalKey,
    visibleFlowProblems,
  } from '@/lib/models/automations/flowGraph'
  import {
    computeFlowLayout,
    NODE_WIDTH,
    snapToFlowGrid,
  } from '@/lib/models/automations/flowLayout'
  import { automationFromRulesDraft, type RulesDraft } from '@/lib/models/automations/rulesDraft'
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

  function firstRootNodeId(g: FlowGraph): string | null {
    const roots = Object.values(g.nodes)
      .filter((n) => n.kind === 'trigger' || n.kind === 'formula_source')
      .sort((a, b) => compareNodeIds(a.id, b.id))
    if (roots[0]) return roots[0].id
    const all = Object.keys(g.nodes).sort(compareNodeIds)
    return all[0] ?? null
  }

  // Calm new-automation onboarding: brand-new empty drafts or explicit `creating` suppress
  // incomplete notices until Save is attempted while live semantic errors still appear at once.
  const isNew = untrack(() => {
    if (creating) return true
    if (draft.name.trim() !== '') return false
    return (
      !draft.flow &&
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
      return hydrateFlowGraph(
        initialDraft,
        pageExpressionValues(null),
        initialWatches,
        pluginCatalogState.catalog,
      )
    }),
  )

  const SAVE_FEEDBACK_MS = 2400
  const MAX_HISTORY = 100
  const isMacPlatform =
    typeof navigator !== 'undefined' &&
    /mac|iphone|ipad|ipod/i.test(navigator.platform || navigator.userAgent)

  let selectedNodeId = $state<string | null>(untrack(() => firstRootNodeId(graph)))
  let hoveredProblem = $state.raw<AutomationProblem | null>(null)
  let pinnedProblem = $state.raw<AutomationProblem | null>(null)
  let triedSave = $state(false)
  let saveFeedback = $state<'idle' | 'saved' | 'error'>('idle')
  let saveFeedbackTimer: ReturnType<typeof setTimeout> | null = null
  let saveFeedbackSignature: string | null = null
  let diagnosticsOpen = $state(false)
  let expanded = $state(false)
  // FR-AUTO-256: Undo/Redo history stack (up to 100 graph snapshots, drag moves coalesced).
  let undoStack = $state.raw<FlowGraph[]>([])
  let redoStack = $state.raw<FlowGraph[]>([])
  let dragOriginGraph: FlowGraph | null = null
  const canUndo = $derived(canEdit && undoStack.length > 0)
  const canRedo = $derived(canEdit && redoStack.length > 0)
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

  let diagnosticsBodyEl = $state<HTMLElement | null>(null)
  let saveBtnEl = $state<HTMLButtonElement | null>(null)
  let saveLabelEl = $state<HTMLSpanElement | null>(null)
  let saveBtnWidth = $state<number | null>(null)
  let nameInput = $state<HTMLInputElement | null>(null)
  let headingEl = $state<HTMLElement | null>(null)
  let canvasRef = $state<FlowCanvas | null>(null)

  const compiled = $derived(compileFlowWithMap($state.snapshot(graph), baseValues, catalog))
  const compiledDraft = $derived(compiled.draft)
  const report = $derived(analyze(compiledDraft))
  const checked = $derived(context(compiledDraft))

  // FR-AUTO-195 / FR-AUTO-228: keep Formula auto-watched source card live as actions change.
  const displayGraph = $derived.by<FlowGraph>(() => {
    if (graph.mode !== 'formula') return graph
    const formulaNode = Object.values(graph.nodes).find((n) => n.kind === 'formula_source')
    if (formulaNode?.kind !== 'formula_source') return graph
    const liveWatches = report.analysis?.watches
      ? locationLabels(automationFromRulesDraft(compiledDraft), report.analysis.watches)
      : []
    return {
      ...graph,
      nodes: {
        ...graph.nodes,
        [formulaNode.id]: { ...formulaNode, watches: liveWatches },
      },
    }
  })

  const layout = $derived(computeFlowLayout(displayGraph, baseValues, catalog))

  function resolveProblemNodeId(
    targetGraph: FlowGraph,
    p: FlowProblem,
    ruleMap: typeof compiled.ruleNodeMap,
    functionMap: typeof compiled.functionNodeMap,
  ): string {
    if (p.nodeId && targetGraph.nodes[p.nodeId]) return p.nodeId
    if (p.function && functionMap[p.function]) {
      const fnEntry = functionMap[p.function]
      return p.part === 'action'
        ? (fnEntry.actionIds[p.index] ?? fnEntry.entryNodeId)
        : fnEntry.entryNodeId
    }
    const entry = p.rule !== undefined ? ruleMap[p.rule] : undefined
    if (!entry) return ''
    if (p.part === 'header') return entry.triggerIds[0] ?? ''
    if (p.part === 'action') return entry.actionIds[p.index] ?? ''
    if (p.part === 'condition') return entry.conditionIds[p.index] ?? ''
    return entry.triggerIds[0] ?? ''
  }

  function mergeUniqueProblems(
    targetGraph: FlowGraph,
    ruleMap: typeof compiled.ruleNodeMap,
    functionMap: typeof compiled.functionNodeMap,
    graphProbs: readonly FlowProblem[],
    wasmProbs: readonly AutomationProblem[],
  ): FlowProblem[] {
    const combined: FlowProblem[] = []
    const seen = new Set<string>()
    const resolveTargetId = (p: FlowProblem): string =>
      resolveProblemNodeId(targetGraph, p, ruleMap, functionMap)
    const pushUnique = (p: FlowProblem) => {
      const key = `${resolveTargetId(p)}::${p.message.trim().toLowerCase()}`
      if (seen.has(key)) return
      seen.add(key)
      combined.push(p)
    }
    const wasmSemanticTargets = new Set<string>()
    for (const p of wasmProbs) {
      if (
        p.positions !== undefined ||
        !/^(needs a |pick a |write an? |connect |enter )/i.test(p.message.trim())
      ) {
        const tid = resolveTargetId(p)
        if (tid) wasmSemanticTargets.add(tid)
      }
    }
    for (const p of graphProbs) {
      if (
        p.message.startsWith('Type mismatch:') &&
        wasmSemanticTargets.has(resolveTargetId(p))
      ) {
        continue
      }
      pushUnique(p)
    }
    for (const p of wasmProbs) {
      // FR-AUTO-255: deduplicate missing-name error (tracked once via the Name field & diagnostics item).
      if (p.part === 'definition' && /^needs a name$/i.test(p.message.trim())) {
        continue
      }
      // Suppress spurious `needs an action` on a trigger/rule whose action was only
      // omitted from `targeted(...)` because its target isn't wired yet.
      if (
        (p.part === 'definition' || p.part === 'header') &&
        p.rule !== undefined &&
        /needs an action/i.test(p.message) &&
        (ruleMap[p.rule]?.actionIds.length ?? 0) > 0
      ) {
        continue
      }
      pushUnique(p)
    }
    return combined
  }

  const liveProblems = $derived(
    mergeUniqueProblems(
      displayGraph,
      compiled.ruleNodeMap,
      compiled.functionNodeMap,
      graphProblems(displayGraph, baseValues, catalog),
      report.problems,
    ),
  )
  const displayedProblems = $derived(
    visibleFlowProblems(liveProblems, { isNew, saveAttempted: triedSave }),
  )
  const mappedProblems = $derived(
    mapProblemsToNodes(
      displayGraph,
      displayedProblems,
      compiled.ruleNodeMap,
      compiled.functionNodeMap,
    ),
  )

  const errorHighlights = $derived(
    errorHighlightsForGraph(
      displayGraph,
      displayedProblems,
      compiled.ruleNodeMap,
      baseValues,
      catalog,
      compiled.functionNodeMap,
    ),
  )

  const activeErrorScope = $derived.by<ErrorScope>(() => {
    const specific = hoveredProblem ?? pinnedProblem
    if (specific) {
      return errorScopeForProblem(
        displayGraph,
        specific,
        compiled.ruleNodeMap,
        baseValues,
        catalog,
        compiled.functionNodeMap,
      )
    }
    if (selectedNodeId) {
      const nodeProbs = mappedProblems.byNode[selectedNodeId]
      if (nodeProbs && nodeProbs.length > 0) {
        const nodeIds = new Set<string>()
        const edgeIds = new Set<string>()
        for (const p of nodeProbs) {
          const scope = errorScopeForProblem(
            displayGraph,
            p,
            compiled.ruleNodeMap,
            baseValues,
            catalog,
            compiled.functionNodeMap,
          )
          for (const id of scope.nodeIds) nodeIds.add(id)
          for (const id of scope.edgeIds) edgeIds.add(id)
        }
        return { nodeIds, edgeIds }
      }
    }
    return { nodeIds: new Set<string>(), edgeIds: new Set<string>() }
  })

  $effect(() => {
    if (displayedProblems.length === 0) {
      hoveredProblem = null
      pinnedProblem = null
    }
  })

  const hasAnyTriggerEvent = $derived(
    Object.values(displayGraph.nodes).some((n) =>
      n.kind === 'trigger' ? n.events.length > 0 : n.kind === 'formula_source',
    ),
  )

  // FR-AUTO-198 & FR-AUTO-242: live detection of cross-rule Set nodes targeting the
  // same page value, excluding identical shared helper-function writers (which run once).
  const collisionNodeIds = $derived.by(() => {
    const byTarget = new Map<
      string,
      Array<{ nodeId: string; ruleIndex: number; originFn?: string }>
    >()
    compiled.ruleNodeMap.forEach((entry, ruleIndex) => {
      const sites =
        entry.writeSites ??
        entry.actionIds.map((aid, idx) => ({ nodeId: aid, actionIndex: idx }))
      for (const site of sites) {
        const node = graph.nodes[site.nodeId]
        if (node?.kind !== 'set') continue
        const effTarget = effectiveActionTarget(graph, node, baseValues)
        if (!effTarget || 'item' in effTarget) continue
        const key = JSON.stringify(
          Object.entries(effTarget)
            .filter(([k, v]) => k !== 'of' && v !== '')
            .sort(([a], [b]) => a.localeCompare(b)),
        )
        const list = byTarget.get(key) ?? []
        const originFn =
          'originFn' in site && typeof site.originFn === 'string'
            ? site.originFn
            : undefined
        list.push({
          nodeId: node.id,
          ruleIndex,
          ...(originFn ? { originFn } : {}),
        })
        byTarget.set(key, list)
      }
    })
    const collided = new Set<string>()
    for (const entries of byTarget.values()) {
      for (let i = 0; i < entries.length; i += 1) {
        for (let j = i + 1; j < entries.length; j += 1) {
          const a = entries[i]
          const b = entries[j]
          if (a.ruleIndex === b.ruleIndex) continue
          if (a.originFn && a.originFn === b.originFn) continue
          collided.add(a.nodeId)
          collided.add(b.nodeId)
        }
      }
    }
    return collided
  })

  const selectedNode = $derived<FlowNode | null>(
    selectedNodeId ? (displayGraph.nodes[selectedNodeId] ?? null) : null,
  )

  /** Traces the list block of an enclosing For-Each or Map-List container (including explicit data wires & Filter Rows). */
  function forEachListBlock(loopNode: ForEachNode | MapListNode): string | null {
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
          return traceRef(effectiveTransformSource(graph, tx), seen)
        }
      }
      return null
    }
    const listSlot = effectivePortSlot(graph, loopNode.id, 'list', loopNode.list)
    if (listSlot.kind === 'ref') return traceRef(listSlot.ref)
    if (listSlot.kind === 'expr') {
      return forEachListBlockXml(listSlot.xml)
    }
    return null
  }

  const selectedLoopBlock = $derived.by(() => {
    if (!selectedNode?.parentLoopId) return null
    const parent = graph.nodes[selectedNode.parentLoopId]
    return isLoopContainerNode(parent) ? forEachListBlock(parent) : null
  })

  const inspectorValues = $derived(pageExpressionValues(selectedLoopBlock))

  const selectedHeaderRule = $derived<ExpressionRule>({ header: true, page, now })
  const selectedBodyRule = $derived.by<ExpressionRule>(() => {
    if (!selectedNode) return { on: '', page, now }
    if (graph.mode === 'formula') return { formula: true, page, now }
    let triggerIds = upstreamTriggerIds(graph, selectedNode.id)
    if (triggerIds.length === 0) {
      const allTriggers = Object.values(graph.nodes).filter(
        (n): n is TriggerNode => n.kind === 'trigger' && !n.parentLoopId,
      )
      if (allTriggers.length === 1) triggerIds = [allTriggers[0].id]
    }
    const allEvents = triggerIds.flatMap((tid) => {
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

  // FR-AUTO-035: persist every draft mutation (including Graph-First `flow` payload) while unsaved.
  $effect(() => {
    const held = compiledDraft
    if (!canEdit) return
    untrack(() => {
      onchange?.(held)
    })
  })

  $effect(() => {
    return () => {
      if (saveFeedbackTimer) clearTimeout(saveFeedbackTimer)
    }
  })

  // FR-AUTO-250: measure intrinsic label width so the single persistent Save button
  // smoothly transitions `width` over 1s between Save / Saved / Fix N issues in every browser.
  function measureSaveButtonWidth(): void {
    if (!saveBtnEl || !saveLabelEl) return
    const labelWidth = saveLabelEl.getBoundingClientRect().width
    if (labelWidth <= 0) return
    const cs = getComputedStyle(saveBtnEl)
    const chromeWidth =
      (Number.parseFloat(cs.paddingLeft) || 0) +
      (Number.parseFloat(cs.paddingRight) || 0) +
      (Number.parseFloat(cs.borderLeftWidth) || 0) +
      (Number.parseFloat(cs.borderRightWidth) || 0)
    const minWidth = Number.parseFloat(cs.minWidth) || 64
    const target = Math.max(minWidth, Math.ceil(labelWidth + chromeWidth))
    if (saveBtnWidth !== target) saveBtnWidth = target
  }

  $effect(() => {
    void saveFeedback
    void totalSaveIssues
    void canEdit
    measureSaveButtonWidth()
  })

  $effect(() => {
    const label = saveLabelEl
    if (!label || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => measureSaveButtonWidth())
    observer.observe(label)
    return () => observer.disconnect()
  })

  // FR-AUTO-256: Undo/Redo shortcuts (Ctrl/Cmd+Z, Ctrl/Cmd+Shift+Z, Ctrl+Y)
  // guarded so editable text inputs keep native browser undo/redo.
  function isEditableFocusTarget(target: EventTarget | null): boolean {
    if (typeof document !== 'undefined' && document.querySelector('dialog[open]')) {
      return true
    }
    if (!(target instanceof HTMLElement)) return false
    if (target.isContentEditable) return true
    return Boolean(
      target.closest(
        'input, textarea, select, [contenteditable="true"], [contenteditable=""], [role="dialog"], [role="alertdialog"]',
      ),
    )
  }

  $effect(() => {
    if (!canEdit) return
    const onHistoryKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.altKey) return
      if (!(event.ctrlKey || event.metaKey)) return
      if (isEditableFocusTarget(event.target)) return
      const key = event.key.toLowerCase()
      if (key === 'z' && !event.shiftKey) {
        event.preventDefault()
        handleUndo()
      } else if (
        (key === 'z' && event.shiftKey) ||
        (key === 'y' && event.ctrlKey && !event.metaKey && !event.shiftKey)
      ) {
        event.preventDefault()
        handleRedo()
      }
    }
    document.addEventListener('keydown', onHistoryKeyDown)
    return () => document.removeEventListener('keydown', onHistoryKeyDown)
  })

  // FR-AUTO-134 / FR-AUTO-234: refresh plugin catalog; focus Name only when creating
  // a new automation, and focus the off-screen view heading on edit/read so canvas
  // shortcuts work immediately without stealing focus into the Name input.
  onMount(() => {
    void refreshPluginCatalog()
    if (canEdit && creating) nameInput?.focus()
    else headingEl?.focus()
  })

  // Escape exits fullscreen when no dialog/popover/canvas handler consumed it.
  $effect(() => {
    if (!expanded) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      if (
        (event.target instanceof HTMLElement && event.target.closest('dialog')) ||
        document.querySelector('dialog[open]')
      ) {
        return
      }
      expanded = false
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  })

  function pushUndoSnapshot(snapshot: FlowGraph): void {
    undoStack =
      undoStack.length >= MAX_HISTORY
        ? [...undoStack.slice(undoStack.length - MAX_HISTORY + 1), snapshot]
        : [...undoStack, snapshot]
    redoStack = []
  }

  function commitGraph(next: FlowGraph): boolean {
    if (next === graph) return false
    dragOriginGraph = null
    pushUndoSnapshot(structuredClone($state.snapshot(graph)))
    graph = next
    return true
  }

  function handleUndo(): void {
    if (!canUndo) return
    const prev = undoStack[undoStack.length - 1]
    if (!prev) return
    dragOriginGraph = null
    const current = structuredClone($state.snapshot(graph))
    redoStack =
      redoStack.length >= MAX_HISTORY
        ? [...redoStack.slice(redoStack.length - MAX_HISTORY + 1), current]
        : [...redoStack, current]
    undoStack = undoStack.slice(0, -1)
    graph = structuredClone(prev)
    if (selectedNodeId && !graph.nodes[selectedNodeId]) {
      selectedNodeId = null
    }
    announceStatus('Undone')
  }

  function handleRedo(): void {
    if (!canRedo) return
    const next = redoStack[redoStack.length - 1]
    if (!next) return
    dragOriginGraph = null
    const current = structuredClone($state.snapshot(graph))
    undoStack =
      undoStack.length >= MAX_HISTORY
        ? [...undoStack.slice(undoStack.length - MAX_HISTORY + 1), current]
        : [...undoStack, current]
    redoStack = redoStack.slice(0, -1)
    graph = structuredClone(next)
    if (selectedNodeId && !graph.nodes[selectedNodeId]) {
      selectedNodeId = null
    }
    announceStatus('Redone')
  }

  function handleToggleEnabled(enabled: boolean): void {
    if (!canEdit || graph.enabled === enabled) return
    commitGraph({ ...$state.snapshot(graph), enabled })
  }

  function handleUpdateNode(nodeId: string, updater: (node: FlowNode) => FlowNode): void {
    if (!canEdit) return
    const next = updateNode(graph, nodeId, updater, baseValues, catalog)
    commitGraph(next)
  }

  function defaultValueSourceRef(): ValueRef {
    const used = new Set<string>()
    for (const node of Object.values(graph.nodes)) {
      if (node.kind === 'value_source' && !node.parentLoopId) {
        used.add(valueRefCanonicalKey(node.ref))
      }
    }
    const pageValues = baseValues.values.filter((v) => v.node === 'value')
    for (const pv of pageValues) {
      const candidate: ValueRef = { kind: 'page_value', attrs: { ...pv.attrs } }
      if (!used.has(valueRefCanonicalKey(candidate))) return candidate
    }
    const clocks: ValueRef[] = [
      { kind: 'clock', which: 'today' },
      { kind: 'clock', which: 'now' },
    ]
    for (const clk of clocks) {
      if (!used.has(valueRefCanonicalKey(clk))) return clk
    }
    if (pageValues[0]) {
      return { kind: 'page_value', attrs: { ...pageValues[0].attrs } }
    }
    return { kind: 'clock', which: 'today' }
  }

  function handleAddStep(
    target: { parentLoopId?: string; afterNodeId?: string; pos?: NodePosition },
    kind: AddableNodeKind,
  ): void {
    if (!canEdit) return
    const res = addNode(graph, kind, {
      parentLoopId: target.parentLoopId,
      afterNodeId: target.afterNodeId,
      pos: target.pos,
      values: baseValues,
      catalog,
      ...(kind === 'value_source' ? { ref: defaultValueSourceRef() } : {}),
    })
    if (!res) return
    commitGraph(res.graph)
    selectedNodeId = res.nodeId
    announceStatus('Block added')
  }

  function handleAddTrigger(): void {
    if (!canEdit) return
    const res = addNode(graph, 'trigger', { values: baseValues, catalog })
    if (!res) return
    commitGraph(res.graph)
    selectedNodeId = res.nodeId
    announceStatus('Trigger added')
  }

  function handleAddSharedTrigger(existingTriggerId: string): void {
    if (!canEdit) return
    const existing = graph.nodes[existingTriggerId]
    if (existing?.kind !== 'trigger') return
    const preferred = snapToFlowGrid({ x: existing.pos.x, y: existing.pos.y + 140 })
    const res = addNode(graph, 'trigger', {
      pos: preferred,
      values: baseValues,
      catalog,
    })
    if (!res) return
    let next = res.graph
    const outgoingWhen = graph.edges.filter(
      (e) => e.kind === 'bool' && e.fromNodeId === existingTriggerId,
    )
    for (const edge of outgoingWhen) {
      next = connectPorts(
        next,
        res.nodeId,
        'out',
        edge.toNodeId,
        edge.toPortId,
        baseValues,
        catalog,
      )
    }
    commitGraph(next)
    selectedNodeId = res.nodeId
    announceStatus('Converging trigger added')
  }

  function handleSplitTrigger(triggerNodeId: string): void {
    if (!canEdit) return
    const outgoingWhen = graph.edges.filter(
      (e) => e.kind === 'bool' && e.fromNodeId === triggerNodeId,
    )
    let next = graph
    for (const edge of outgoingWhen) {
      if (upstreamTriggerIds(next, edge.toNodeId).length > 1) {
        next = disconnectEdge(next, edge.id)
      }
    }
    if (!commitGraph(next)) return
    announceStatus('Trigger split into its own branch')
  }

  function handleCreateDropNode(
    anchorNodeId: string,
    anchorPortId: string,
    direction: 'out' | 'in',
    step: DroppableStep,
    dropPos: NodePosition,
  ): void {
    if (!canEdit) return
    const res = createNodeFromWireDrop(
      graph,
      anchorNodeId,
      anchorPortId,
      direction,
      step,
      dropPos,
      baseValues,
      catalog,
    )
    if (!res) return
    commitGraph(res.graph)
    selectedNodeId = res.nodeId
    announceStatus(`Created and connected ${step.title}`)
  }

  function handleSpawnValueForPort(
    targetNodeId: string,
    targetPortId: string,
    ref: ValueRef,
    dropPos?: NodePosition,
  ): boolean {
    if (!canEdit) return false
    const res = spawnValueForPort(
      graph,
      targetNodeId,
      targetPortId,
      ref,
      dropPos,
      baseValues,
      catalog,
    )
    if (!res) return false
    commitGraph(res.graph)
    announceStatus('Value block connected')
    return true
  }

  function handleSpawnConstantForPort(
    targetNodeId: string,
    targetPortId: string,
    slotValue: SlotValue,
    recordType?: DslType,
    dropPos?: NodePosition,
  ): boolean {
    if (!canEdit) return false
    const res = spawnConstantForPort(graph, targetNodeId, targetPortId, slotValue, {
      dropPos,
      recordType,
      values: baseValues,
      catalog,
    })
    if (!res) return false
    commitGraph(res.graph)
    selectedNodeId = res.nodeId
    announceStatus('Inline value block created and connected')
    return true
  }

  function handleRequestValueForPort(
    targetNodeId: string,
    targetPortId: string,
    anchor?: HTMLElement,
  ): void {
    canvasRef?.openValuePickerForPort(targetNodeId, targetPortId, anchor ?? null)
  }

  function handleInsertStep(edgeId: string, step: InsertableStep): void {
    if (!canEdit) return
    const res = insertStepOnEdge(graph, edgeId, step, baseValues, catalog)
    if (!res) return
    commitGraph(res.graph)
    selectedNodeId = res.nodeId
    announceStatus(`Inserted ${step.label}`)
  }

  function handleInsertBridge(
    fromNodeId: string,
    fromPortId: string,
    toNodeId: string,
    toPortId: string,
    operator: ConditionOperator,
  ): void {
    if (!canEdit) return
    const res = insertBridgeConditionBetween(
      graph,
      fromNodeId,
      fromPortId,
      toNodeId,
      toPortId,
      operator,
      {
        values: baseValues,
        catalog,
      },
    )
    if (!res) return
    commitGraph(res.graph)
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
    commitGraph(next)
  }

  function handleDisconnectEdge(edgeId: string): void {
    if (!canEdit) return
    const next = disconnectEdge(graph, edgeId, baseValues, catalog)
    if (!commitGraph(next)) return
    announceStatus('Wire disconnected')
  }

  // DR-0077: rebinding a ValueSourceNode updates its ref in-place — immutable ID,
  // exact pos, and all existing outgoing wires remain intact!
  function handleRebindValueSource(nodeId: string, ref: ValueRef): void {
    if (!canEdit) return
    commitGraph(
      updateNode(
        graph,
        nodeId,
        (n) => (n.kind === 'value_source' ? { ...n, ref } : n),
        baseValues,
        catalog,
      ),
    )
  }

  function handleSetGateOp(nodeId: string, op: LogicGateOp): void {
    if (!canEdit) return
    commitGraph(setLogicGateOp(graph, nodeId, op, baseValues, catalog))
    announceStatus(`Logic gate switched to ${op.toUpperCase()}`)
  }

  function handleAddConditionToGate(gateNodeId: string): void {
    if (!canEdit) return
    const gate = graph.nodes[gateNodeId]
    if (gate?.kind !== 'logic_gate') return
    const preferred = snapToFlowGrid({
      x: gate.pos.x - NODE_WIDTH - 80,
      y: gate.pos.y,
    })
    const created = addNode(graph, 'condition', {
      pos: preferred,
      values: baseValues,
      catalog,
    })
    if (!created) return
    const occupied = new Set(incomingBoolEdges(created.graph, gateNodeId).map((e) => e.toPortId))
    let targetPort = 'in:add'
    if (gate.op === 'not') {
      targetPort = 'in:0'
    } else {
      for (let i = 0; i < Math.max(2, gate.inputCount); i += 1) {
        if (!occupied.has(`in:${i}`)) {
          targetPort = `in:${i}`
          break
        }
      }
    }
    commitGraph(
      connectPorts(
        created.graph,
        created.nodeId,
        'out',
        gateNodeId,
        targetPort,
        baseValues,
        catalog,
      ),
    )
    selectedNodeId = created.nodeId
    announceStatus('Condition added and connected')
  }

  function handleRemoveNode(nodeId: string): void {
    if (!canEdit) return
    const next = removeNode(graph, nodeId, baseValues, catalog)
    if (!commitGraph(next)) return
    if (selectedNodeId === nodeId || (selectedNodeId && !graph.nodes[selectedNodeId])) {
      selectedNodeId = null
    }
    announceStatus('Block removed')
  }

  function handleMoveAction(nodeId: string, direction: -1 | 1): void {
    if (!canEdit) return
    const next = moveActionNode(graph, nodeId, direction)
    if (!commitGraph(next)) return
    announceStatus(direction < 0 ? 'Step moved earlier' : 'Step moved later')
  }

  function handleMoveNodeStart(): void {
    if (!canEdit) return
    dragOriginGraph = structuredClone($state.snapshot(graph))
  }

  function handleMoveNodePosition(nodeId: string, pos: NodePosition): void {
    if (!canEdit) return
    const next = setNodePosition(graph, nodeId, pos)
    if (next === graph) return
    if (dragOriginGraph !== null) {
      graph = next
    } else {
      commitGraph(next)
    }
  }

  function handleMoveNodeEnd(nodeId: string): void {
    if (dragOriginGraph === null) return
    const origin = dragOriginGraph
    dragOriginGraph = null
    const prevNode = origin.nodes[nodeId]
    const currNode = graph.nodes[nodeId]
    if (
      prevNode &&
      currNode &&
      (prevNode.pos.x !== currNode.pos.x || prevNode.pos.y !== currNode.pos.y)
    ) {
      pushUndoSnapshot(origin)
    }
  }

  function handleRenamePort(nodeId: string, portId: string, nextName: string): void {
    if (!canEdit || !portId.startsWith('field:')) return
    const rowId = portId.slice('field:'.length)
    commitGraph(
      updateNode(
        graph,
        nodeId,
        (node) => {
          if (node.kind !== 'transform' || node.config.kind !== 'object_transform') {
            return node
          }
          return {
            ...node,
            config: {
              ...node.config,
              fields: node.config.fields.map((f) =>
                f.id === rowId ? { ...f, key: nextName } : f,
              ),
            },
          }
        },
        baseValues,
        catalog,
      ),
    )
  }

  function handleTidy(): void {
    if (!canEdit) return
    handleStopFollowing()
    commitGraph(tidyFlowLayout(graph, baseValues, catalog))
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
    commitGraph(convertFormulaToRules(graph))
    selectedNodeId = firstRootNodeId(graph)
    announceStatus('Converted formula to triggered flow')
  }

  function focusProblem(problem: FlowProblem): void {
    pinnedProblem = problem
    const tid = resolveProblemNodeId(
      graph,
      problem,
      compiled.ruleNodeMap,
      compiled.functionNodeMap,
    )
    if (tid && graph.nodes[tid]) {
      selectedNodeId = tid
      void tick().then(() => canvasRef?.focusNode(tid))
    }
  }

  // FR-AUTO-255: jump directly to the first affected node (opening its inspector &
  // panning it into view), or focus Name / open Rhai & Diagnostics when unanchored.
  async function focusFirstIssue(
    problems: readonly FlowProblem[],
    ruleMap: typeof compiled.ruleNodeMap,
    fnMap: typeof compiled.functionNodeMap,
    missingName: boolean,
  ): Promise<void> {
    const anchored = problems.find((p) => {
      const tid = resolveProblemNodeId(graph, p, ruleMap, fnMap)
      return tid !== '' && Boolean(graph.nodes[tid])
    })
    if (anchored) {
      const tid = resolveProblemNodeId(graph, anchored, ruleMap, fnMap)
      pinnedProblem = anchored
      selectedNodeId = tid
      await tick()
      canvasRef?.focusNode(tid)
      return
    }
    if (missingName) {
      await tick()
      nameInput?.focus()
      return
    }
    if (problems.length > 0) {
      pinnedProblem = problems[0] ?? null
      diagnosticsOpen = true
      await tick()
      diagnosticsBodyEl
        ?.querySelector<HTMLButtonElement>('.flow-validation-item-btn')
        ?.focus()
    }
  }

  function setTemporarySaveFeedback(
    state: 'saved' | 'error',
    durationMs: number,
    snapshot: RulesDraft,
  ): void {
    saveFeedback = state
    saveFeedbackSignature = JSON.stringify(snapshot)
    if (saveFeedbackTimer) clearTimeout(saveFeedbackTimer)
    saveFeedbackTimer = setTimeout(() => {
      saveFeedbackTimer = null
      saveFeedbackSignature = null
      if (saveFeedback === state) saveFeedback = 'idle'
    }, durationMs)
  }

  // FR-AUTO-250: only reset temporary Save feedback when the serialized draft actually changes
  // (ignoring identical `compiledDraft` recomputations triggered by post-save CRDT snapshot refreshes).
  $effect(() => {
    const current = compiledDraft
    untrack(() => {
      if (saveFeedback === 'idle' || saveFeedbackSignature === null) return
      if (JSON.stringify(current) !== saveFeedbackSignature) {
        saveFeedback = 'idle'
        saveFeedbackSignature = null
        if (saveFeedbackTimer) {
          clearTimeout(saveFeedbackTimer)
          saveFeedbackTimer = null
        }
      }
    })
  })

  async function submit(event: SubmitEvent): Promise<void> {
    event.preventDefault()
    if (!canEdit) return
    triedSave = true
    const graphSnapshot = $state.snapshot(graph)
    const {
      draft: snapshot,
      ruleNodeMap: snapshotMap,
      functionNodeMap: snapshotFnMap,
    } = compileFlowWithMap(graphSnapshot, baseValues, catalog)
    const snapshotProblems = mergeUniqueProblems(
      graphSnapshot,
      snapshotMap,
      snapshotFnMap,
      graphProblems(graphSnapshot, baseValues, catalog),
      analyze(snapshot).problems,
    )
    if (snapshot.name.trim() !== '' && snapshotProblems.length === 0 && onsave(snapshot)) {
      triedSave = false
      setTemporarySaveFeedback('saved', SAVE_FEEDBACK_MS, snapshot)
      announceStatus('Automation saved')
      return
    }
    setTemporarySaveFeedback('error', SAVE_FEEDBACK_MS, snapshot)
    const issueCount = snapshotProblems.length + (snapshot.name.trim() === '' ? 1 : 0)
    announceStatus(
      issueCount === 1
        ? '1 issue keeps this automation from being saved'
        : `${issueCount} issues keep this automation from being saved`,
    )
    await focusFirstIssue(
      snapshotProblems,
      snapshotMap,
      snapshotFnMap,
      snapshot.name.trim() === '',
    )
  }

  function handleNameKeyDown(event: KeyboardEvent): void {
    if (event.key !== 'Enter') return
    // ime-safe-enter-submit: prevent implicit form submission on Enter and commit rename calmly
    event.preventDefault()
    if (event.isComposing || event.keyCode === 229) return
    if (event.currentTarget instanceof HTMLInputElement) {
      event.currentTarget.blur()
    }
  }

  function handleFormKeyDown(event: KeyboardEvent): void {
    if (event.key !== 'Enter' || event.defaultPrevented) return
    if (event.isComposing || event.keyCode === 229) return
    // Prevent implicit form submission from any single-line editor input; Save is explicit
    if (
      event.target instanceof HTMLInputElement &&
      event.target.type !== 'submit' &&
      event.target.type !== 'button'
    ) {
      event.preventDefault()
    }
  }

  const missingNameError = $derived(triedSave && graph.name.trim() === '')
  const activeSaveProblems = $derived(triedSave ? displayedProblems : [])
  const totalSaveIssues = $derived(
    activeSaveProblems.length + (graph.name.trim() === '' ? 1 : 0),
  )
  const diagnosticsErrorCount = $derived(
    displayedProblems.length + (missingNameError ? 1 : 0),
  )
  const diagnosticsProblemList = $derived(
    displayedProblems.length > 0 ? displayedProblems : liveProblems,
  )
</script>

<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<form
  class="flow-editor-root"
  class:expanded
  aria-labelledby={resolvedTitleId}
  novalidate
  onkeydown={handleFormKeyDown}
  onsubmit={(event) => void submit(event)}
>
  <h1 id={resolvedTitleId} tabindex="-1" class="flow-sr-heading" bind:this={headingEl}>
    {#if creating}
      New automation
    {:else}
      {graph.name.trim() || 'Unnamed automation'}
    {/if}
    {#if pageTitle}
      — {pageTitle}
    {/if}
  </h1>

  <!-- Top bar (uniform 28px centered buttons; single Tidy button lives in bottom Canvas Controls island) -->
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
          aria-invalid={missingNameError ? 'true' : 'false'}
          aria-describedby={missingNameError ? `${uid}-name-error` : undefined}
          bind:this={nameInput}
          bind:value={graph.name}
          onkeydown={handleNameKeyDown}
        />
        {#if missingNameError}
          <span id={`${uid}-name-error`} class="flow-name-error">Give it a name</span>
        {/if}
      </div>

      <label class="automation-check">
        <input
          type="checkbox"
          class="property-boolean"
          disabled={!canEdit}
          checked={graph.enabled}
          onchange={(event) => handleToggleEnabled(event.currentTarget.checked)}
        />
        <span>Enabled</span>
      </label>

      {#if graph.mode === 'formula'}
        <span class="flow-pill flow-pill-formula">
          <FlowIcon name="formula" size={12} />
          <span>Formula</span>
        </span>
      {/if}

      {#if canEdit && graph.mode === 'formula'}
        <button
          type="button"
          class="secondary small"
          onclick={handleConvertFormula}
        >
          <span>Convert to Triggered Flow</span>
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
        <div class="flow-topbar-history" role="group" aria-label="History">
          <button
            type="button"
            class="secondary small flow-topbar-icon-btn"
            aria-label="Undo"
            title={isMacPlatform ? 'Undo (⌘Z)' : 'Undo (Ctrl+Z)'}
            disabled={!canUndo}
            onclick={handleUndo}
          >
            <FlowIcon name="undo" size={14} />
          </button>
          <button
            type="button"
            class="secondary small flow-topbar-icon-btn"
            aria-label="Redo"
            title={isMacPlatform ? 'Redo (⌘⇧Z)' : 'Redo (Ctrl+Shift+Z / Ctrl+Y)'}
            disabled={!canRedo}
            onclick={handleRedo}
          >
            <FlowIcon name="redo" size={14} />
          </button>
        </div>
      {/if}

      <button
        type="button"
        class="secondary small flow-topbar-icon-btn"
        aria-label={expanded ? 'Exit fullscreen' : 'Fullscreen'}
        aria-pressed={expanded ? 'true' : 'false'}
        title={expanded ? 'Exit fullscreen' : 'Fullscreen'}
        onclick={() => (expanded = !expanded)}
      >
        <Icon name={expanded ? 'collapse' : 'expand'} size={13} />
      </button>

      <button type="button" class="secondary small" onclick={handleCancel}>
        <span>{canEdit ? 'Cancel' : 'Back to the list'}</span>
      </button>

      {#if canEdit}
        <button
          type="submit"
          class="small flow-save-btn"
          class:saved={saveFeedback === 'saved'}
          class:save-error={saveFeedback === 'error'}
          data-save-state={saveFeedback}
          aria-label="Save automation"
          bind:this={saveBtnEl}
          style:width={saveBtnWidth !== null ? `${saveBtnWidth}px` : undefined}
        >
          <span class="flow-save-btn-state" bind:this={saveLabelEl}>
            {#key saveFeedback}
              <span class="flow-save-btn-content">
                {#if saveFeedback === 'saved'}
                  <Icon name="check" size={13} />
                  <span>Saved</span>
                {:else if saveFeedback === 'error'}
                  <Icon name="alert-circle" size={13} />
                  <span>
                    {totalSaveIssues === 1 ? 'Fix 1 issue' : `Fix ${totalSaveIssues} issues`}
                  </span>
                {:else}
                  <span>Save</span>
                {/if}
              </span>
            {/key}
          </span>
        </button>
      {/if}
    </div>
  </header>

  <!-- Main Workspace: Full-bleed Canvas + Docked / Slide-Over Inspector -->
  <div class="flow-workspace">
    <FlowCanvas
      bind:this={canvasRef}
      graph={displayGraph}
      {layout}
      values={baseValues}
      {catalog}
      problemsByNode={mappedProblems.byNode}
      errorNodeIds={errorHighlights.nodeIds}
      errorEdgeIds={errorHighlights.edgeIds}
      focusedErrorNodeIds={activeErrorScope.nodeIds}
      focusedErrorEdgeIds={activeErrorScope.edgeIds}
      {collisionNodeIds}
      {selectedNodeId}
      {canEdit}
      {remotePointers}
      {remoteSelections}
      {followed}
      onselect={(id) => {
        pinnedProblem = null
        selectedNodeId = id
      }}
      onaddstep={handleAddStep}
      onaddtrigger={handleAddTrigger}
      oncreatedropnode={handleCreateDropNode}
      onspawnvalueforport={handleSpawnValueForPort}
      onspawnconstantforport={handleSpawnConstantForPort}
      oninsertstep={handleInsertStep}
      oninsertbridge={handleInsertBridge}
      onconnectports={handleConnectPorts}
      ondisconnectedge={handleDisconnectEdge}
      onremovenode={handleRemoveNode}
      onmovenode={handleMoveNodePosition}
      onmovenodestart={handleMoveNodeStart}
      onmovenodeend={handleMoveNodeEnd}
      onrenameport={handleRenamePort}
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
      onhoverproblem={(p) => (hoveredProblem = p)}
      {canEdit}
      {preview}
      onupdate={handleUpdateNode}
      onremove={handleRemoveNode}
      onmoveaction={handleMoveAction}
      onrebindvalue={handleRebindValueSource}
      onsetgateop={handleSetGateOp}
      onrequestvalue={handleRequestValueForPort}
      onrequestaddstep={(parentLoopId, anchor) =>
        canvasRef?.openAddStepPalette(parentLoopId, anchor ?? null)}
      ondisconnectedge={handleDisconnectEdge}
      onaddconditiontogate={handleAddConditionToGate}
      onaddsharedtrigger={handleAddSharedTrigger}
      onsplittrigger={handleSplitTrigger}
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
        {#if diagnosticsErrorCount > 0}
          <span class="flow-status-badge error">
            <Icon name="alert-circle" size={11} />
            <span>
              {diagnosticsErrorCount === 1
                ? '1 issue'
                : `${diagnosticsErrorCount} issues`}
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
      <div
        id={`${uid}-diagnostics-body`}
        class="flow-diagnostics-body"
        bind:this={diagnosticsBodyEl}
      >
        <div>
          <div class="flow-inspector-label" style="margin-bottom: 6px;">Generated Rhai</div>
          <pre class="flow-rhai-code"><code>{report.listing ?? '// No compiled listing yet'}</code></pre>
        </div>
        <div>
          <div class="flow-inspector-label" style="margin-bottom: 6px;">
            {diagnosticsErrorCount > 0
              ? `Diagnostics (${diagnosticsErrorCount})`
              : liveProblems.length > 0
                ? `Draft items remaining (${liveProblems.length})`
                : 'Diagnostics (0)'}
          </div>
          {#if diagnosticsErrorCount === 0 && liveProblems.length === 0}
            <p class="muted small" style="margin: 0;">No validation problems.</p>
          {:else}
            <ul class="flow-validation-list">
              {#if missingNameError}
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
              {#each diagnosticsProblemList as problem, idx (idx)}
                <li>
                  <button
                    type="button"
                    class="flow-validation-item-btn"
                    class:active={hoveredProblem === problem || pinnedProblem === problem}
                    onpointerenter={() => (hoveredProblem = problem)}
                    onpointerleave={() => {
                      if (hoveredProblem === problem) hoveredProblem = null
                    }}
                    onfocus={() => (hoveredProblem = problem)}
                    onblur={() => {
                      if (hoveredProblem === problem) hoveredProblem = null
                    }}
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
