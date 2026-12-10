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
  import { pageAutomationTraceSummary } from '@/lib/app/automations/automations.svelte'
  import { pageExpressionValues } from '@/lib/app/automations/automationValues'
  import { announceStatus } from '@/lib/app/core/notices.svelte'
  import {
    clearFlowAwareness,
    clearFlowPointer,
    presenceState,
    publishFlowPointer,
    publishFlowSelection,
    publishFlowView,
  } from '@/lib/app/page/presence'
  import { pluginCatalogState, refreshPluginCatalog } from '@/lib/app/plugins/pluginCatalog.svelte'
  import { awarenessMemberKey } from '@/lib/collab/awareness'
  import Chip from '@/lib/components/common/Chip.svelte'
  import Icon from '@/lib/components/common/Icon.svelte'
  import PresenceAvatars, {
    type PresenceUser,
  } from '@/lib/components/common/PresenceAvatars.svelte'
  import Select from '@/lib/components/forms/Select.svelte'
  import {
    type AutomationProblem,
    type AutomationReport,
    type AutomationTrace,
    type AutomationTraceSummary,
    type ConcurrencyPolicy,
    type DslType,
    formatRunTime,
    locationLabels,
    normalizeConcurrencyPolicy,
    partLabel,
    safeIsoTimestamp,
    type SchedulePreview,
    type ScheduleTrigger,
    type TraceStep,
  } from '@/lib/models/automations/automations'
  import {
    compileFlowWithMap,
    compileTriggersToHeaderXml,
  } from '@/lib/models/automations/flowCompile'
  import { hydrateFlowGraph } from '@/lib/models/automations/flowDecompile'
  import {
    buildFlowTraceOverlay,
    canOpenMapList,
    type ErrorScope,
    errorHighlightsForGraph,
    errorScopeForProblem,
    type FlowGraph,
    type FlowNode,
    type FlowProblem,
    type FlowTraceOverlay,
    findLoopStartNode,
    graphProblems,
    isLoopContainerNode,
    mapAncestorIds,
    mapProblemsToNodes,
    type TriggerNode,
    upstreamTriggerIds,
    visibleFlowProblems,
  } from '@/lib/models/automations/flowGraph'
  import { computeFlowLayout } from '@/lib/models/automations/flowLayout'
  import { automationFromRulesDraft, type RulesDraft } from '@/lib/models/automations/rulesDraft'
  import FlowCanvas from './FlowCanvas.svelte'
  import { mapScopeBreadcrumbLabel } from './flowCanvasPresentation'
  import FlowIcon from './FlowIcon.svelte'
  import FlowInspector from './FlowInspector.svelte'
  import FlowTracePanel from './FlowTracePanel.svelte'
  import {
    createFlowGraphActions,
    detectCollisionNodeIds,
    firstRootNodeId,
    forEachListBlock,
    mergeUniqueProblems,
    resolveProblemNodeId,
  } from './flowGraphActions'
  import { createFlowUndoHistory, isEditableFocusTarget } from './flowUndoHistory.svelte'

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
    /** What it holds after each change, or `null` when clean/reverted (FR-AUTO-035). */
    onchange?: (edited: RulesDraft | null) => void
    /** True when `draft` was restored from unsaved changes (`FR-AUTO-035`). */
    restored?: boolean
    /** Active nested `Map List` block ID chain from the URL (`FR-NAV-010`). */
    mapPath?: readonly string[]
    /** Synchronizes active nested `Map List` scope changes back to URL state (`FR-NAV-010`). */
    onmappathchange?: (path: readonly string[], opts?: { push?: boolean }) => void
    /** Publishes live automation name and nested `Map List` labels for global topbar breadcrumbs (`FR-NAV-011`). */
    onbreadcrumbtrail?: (
      title: string | null,
      scopes: ReadonlyArray<{ id: string; label: string }>,
    ) => void
    /** Optional CRDT-projected trace summary override (defaults to live CRDT projection for `draft.id`, `FR-AUTO-288`). */
    traceSummary?: AutomationTraceSummary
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
    restored = false,
    mapPath = [],
    onmappathchange,
    onbreadcrumbtrail,
    traceSummary,
  }: Props = $props()

  const uid = $props.id()
  let now = $state(Date.now())
  const resolvedTitleId = $derived(titleId ?? labelledby ?? `${uid}-title`)

  const baseValues = $derived(pageExpressionValues(null))
  const catalog = $derived(pluginCatalogState.catalog)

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
  const isMacPlatform =
    typeof navigator !== 'undefined' &&
    /mac|iphone|ipad|ipod/i.test(navigator.platform || navigator.userAgent)

  function resolveValidMapStack(
    path: readonly string[],
    targetGraph: FlowGraph,
    vals = baseValues,
    cat = catalog,
  ): string[] {
    const valid: string[] = []
    let expectedParent: string | null = null
    for (const id of path) {
      const node = targetGraph.nodes[id]
      if (!isLoopContainerNode(node)) break
      if ((node.parentLoopId ?? null) !== expectedParent) break
      if (!canOpenMapList(node, targetGraph, vals, cat)) break
      valid.push(id)
      expectedParent = id
    }
    return valid
  }

  const initialMapPath = untrack(() => [...mapPath])
  const initialValidMapStack = untrack(() =>
    resolveValidMapStack(
      initialMapPath,
      graph,
      pageExpressionValues(null),
      pluginCatalogState.catalog,
    ),
  )

  let selectedNodeId = $state<string | null>(
    untrack(() => {
      const deepScopeId =
        initialValidMapStack[initialValidMapStack.length - 1] ?? null
      return deepScopeId
        ? (findLoopStartNode(graph, deepScopeId)?.id ?? null)
        : firstRootNodeId(graph)
    }),
  )
  /** Active `Map List` expansion breadcrumb stack (`FR-AUTO-261`, `FR-NAV-010`, DR-0087). */
  let activeMapStack = $state<string[]>(initialValidMapStack)
  let lastRouteMapPathKey = initialMapPath.join('\u0000')
  const activeScopeId = $derived<string | null>(
    activeMapStack.length > 0
      ? (activeMapStack[activeMapStack.length - 1] ?? null)
      : null,
  )

  function syncRouteMapStack(nextStack: readonly string[], push: boolean): void {
    lastRouteMapPathKey = nextStack.join('\u0000')
    onmappathchange?.([...nextStack], { push })
  }
  let hoveredProblem = $state.raw<AutomationProblem | null>(null)
  let pinnedProblem = $state.raw<AutomationProblem | null>(null)
  let triedSave = $state(false)
  let saveFeedback = $state<'idle' | 'saved' | 'error'>('idle')
  let saveFeedbackTimer: ReturnType<typeof setTimeout> | null = null
  let saveFeedbackSignature: string | null = null
  let dockOpen = $state(false)
  let activeDockTab = $state<'runs' | 'diagnostics'>('runs')
  let focusedDockTab = $state<'runs' | 'diagnostics'>('runs')
  const DOCK_MIN_HEIGHT = 180
  const DOCK_DEFAULT_HEIGHT = 280
  let dockHeight = $state(DOCK_DEFAULT_HEIGHT)
  let dockResizing = $state(false)
  let cleanupDockResize: (() => void) | null = null
  let selectedRunId = $state<string | null>(null)
  let selectedStepIndex = $state<number | null>(null)
  let dockTabsEl = $state<HTMLDivElement | null>(null)
  let expanded = $state(false)
  // FR-AUTO-235: collaborator member key (`awarenessMemberKey`) currently being followed.
  let following = $state<string | null>(null)

  /** Detects which canvas scope changed between two graph snapshots for scope-aware Undo/Redo (`FR-AUTO-256`, `FR-AUTO-265`). */
  function detectMutatedScope(
    before: FlowGraph,
    after: FlowGraph,
  ): string | null | undefined {
    const touchedScopes = new Set<string | null>()
    const addedOrRemovedMaps = new Set<string>()
    for (const id of new Set([
      ...Object.keys(before.nodes),
      ...Object.keys(after.nodes),
    ])) {
      const b = before.nodes[id]
      const a = after.nodes[id]
      if ((isLoopContainerNode(b) && !a) || (isLoopContainerNode(a) && !b)) {
        addedOrRemovedMaps.add(id)
      }
    }
    const recordNode = (n: FlowNode | undefined) => {
      if (!n) return
      if (n.parentLoopId && addedOrRemovedMaps.has(n.parentLoopId)) return
      touchedScopes.add(n.parentLoopId ?? null)
    }
    for (const id of new Set([
      ...Object.keys(before.nodes),
      ...Object.keys(after.nodes),
    ])) {
      const b = before.nodes[id]
      const a = after.nodes[id]
      if (!b && a) recordNode(a)
      else if (b && !a) recordNode(b)
      else if (b && a && JSON.stringify(b) !== JSON.stringify(a)) recordNode(a)
    }
    const beforeEdgeKeys = new Set(before.edges.map((e) => JSON.stringify(e)))
    const afterEdgeKeys = new Set(after.edges.map((e) => JSON.stringify(e)))
    for (const e of before.edges) {
      if (!afterEdgeKeys.has(JSON.stringify(e))) {
        recordNode(before.nodes[e.toNodeId] ?? before.nodes[e.fromNodeId])
      }
    }
    for (const e of after.edges) {
      if (!beforeEdgeKeys.has(JSON.stringify(e))) {
        recordNode(after.nodes[e.toNodeId] ?? after.nodes[e.fromNodeId])
      }
    }
    if (touchedScopes.size === 0) return undefined
    if (touchedScopes.has(activeScopeId)) return undefined
    const validScopes = [...touchedScopes].filter(
      (s) => s === null || isLoopContainerNode(after.nodes[s]),
    )
    if (validScopes.length === 0) return null
    return validScopes[0]
  }

  let preRestoreSnapshot: FlowGraph | null = null
  let userMutated = $state(false)
  let isRestored = $state(untrack(() => restored))
  const history = createFlowUndoHistory({
    getGraph: () => graph,
    setGraph: (next) => {
      userMutated = true
      preRestoreSnapshot = $state.snapshot(graph)
      graph = next
    },
    canEdit: () => canEdit,
    onRestore: (restored) => {
      if (selectedNodeId && !restored.nodes[selectedNodeId]) {
        selectedNodeId = null
      }
      if (preRestoreSnapshot) {
        const mutated = detectMutatedScope(preRestoreSnapshot, restored)
        preRestoreSnapshot = null
        if (mutated !== undefined) {
          const nextStack =
            mutated === null ? [] : [...mapAncestorIds(restored, mutated), mutated]
          activeMapStack = nextStack
          syncRouteMapStack(nextStack, false)
        }
      }
    },
    onAnnounce: announceStatus,
  })

  const automationId = $derived(draft.id)
  const resolvedTraceSummary = $derived<AutomationTraceSummary>(
    traceSummary ?? pageAutomationTraceSummary(automationId),
  )
  const traces = $derived<readonly AutomationTrace[]>(resolvedTraceSummary.traces)
  const selectedTrace = $derived<AutomationTrace | null>(
    selectedRunId
      ? (traces.find((t) => t.run_id === selectedRunId) ?? null)
      : null,
  )
  const selectedStep = $derived<TraceStep | null>(
    selectedTrace && selectedStepIndex !== null
      ? (selectedTrace.steps.find((s) => s.index === selectedStepIndex) ?? null)
      : null,
  )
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
  let inspectorRef = $state<FlowInspector | null>(null)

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

  const layout = $derived(
    computeFlowLayout(displayGraph, baseValues, catalog, activeScopeId),
  )

  const graphNodeIds = $derived(new Set(Object.keys(displayGraph.nodes)))
  const traceOverlay = $derived<FlowTraceOverlay | null>(
    selectedTrace ? buildFlowTraceOverlay(displayGraph, selectedTrace) : null,
  )
  const traceFocusedNodeId = $derived<string | null>(
    selectedStep?.node_id && displayGraph.nodes[selectedStep.node_id]
      ? selectedStep.node_id
      : null,
  )

  // Refresh relative timestamps while traces exist, and keep selectedRunId valid if pruned.
  $effect(() => {
    const list = traces
    now = Date.now()
    if (selectedRunId && !list.some((run) => run.run_id === selectedRunId)) {
      const fallback = list[0] ?? null
      selectedRunId = fallback?.run_id ?? null
      selectedStepIndex = fallback ? defaultStepIndexForTrace(fallback) : null
    }
  })

  $effect(() => {
    if (resolvedTraceSummary.last_run_at === null) return
    const timer = setInterval(() => {
      if (!document.hidden) now = Date.now()
    }, 30_000)
    return () => clearInterval(timer)
  })

  function defaultStepIndexForTrace(trace: AutomationTrace): number | null {
    const failed = trace.steps.find((s) => s.status === 'error')
    if (failed) return failed.index
    return trace.steps[0]?.index ?? null
  }

  function maxDockHeight(): number {
    if (typeof window === 'undefined') return 480
    return Math.max(DOCK_MIN_HEIGHT + 40, Math.floor(window.innerHeight * 0.55))
  }

  function clampDockHeight(value: number): number {
    return Math.min(maxDockHeight(), Math.max(DOCK_MIN_HEIGHT, Math.round(value)))
  }

  function selectTraceRun(runId: string): void {
    const run = traces.find((t) => t.run_id === runId)
    if (!run) return
    selectedRunId = run.run_id
    selectedStepIndex = defaultStepIndexForTrace(run)
  }

  function clearSelectedTrace(): void {
    selectedRunId = null
    selectedStepIndex = null
  }

  $effect(() => {
    return () => {
      cleanupDockResize?.()
    }
  })

  function scrollDockTabIntoView(tab: 'runs' | 'diagnostics'): void {
    const btn = dockTabsEl?.querySelector<HTMLButtonElement>(
      `[data-dock-tab="${tab}"]`,
    )
    btn?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
  }

  function openRunsDock(selectLatest = false): void {
    activeDockTab = 'runs'
    focusedDockTab = 'runs'
    dockOpen = true
    if ((selectLatest || selectedRunId === null) && traces.length > 0) {
      selectTraceRun(traces[0].run_id)
    }
    scrollDockTabIntoView('runs')
  }

  function toggleDockTab(tab: 'runs' | 'diagnostics'): void {
    focusedDockTab = tab
    if (dockOpen && activeDockTab === tab) {
      dockOpen = false
      return
    }
    activeDockTab = tab
    dockOpen = true
    if (tab === 'runs' && selectedRunId === null && traces.length > 0) {
      selectTraceRun(traces[0].run_id)
    }
    scrollDockTabIntoView(tab)
  }

  function handleSelectTraceStep(step: TraceStep): void {
    selectedStepIndex = step.index
    if (step.node_id && displayGraph.nodes[step.node_id]) {
      focusNodeAcrossScopes(step.node_id, { focusCard: false })
    }
  }

  function handleDockTabKeyDown(event: KeyboardEvent): void {
    if (
      event.key !== 'ArrowLeft' &&
      event.key !== 'ArrowRight' &&
      event.key !== 'Home' &&
      event.key !== 'End'
    ) {
      return
    }
    const buttons = dockTabsEl
      ? [...dockTabsEl.querySelectorAll<HTMLButtonElement>('.flow-dock-tab')]
      : []
    if (buttons.length < 2) return
    const current = buttons.indexOf(event.currentTarget as HTMLButtonElement)
    if (current < 0) return
    event.preventDefault()
    const nextIdx =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? buttons.length - 1
          : event.key === 'ArrowRight'
            ? (current + 1) % buttons.length
            : (current - 1 + buttons.length) % buttons.length
    const nextBtn = buttons[nextIdx]
    const nextTab = nextBtn?.dataset.dockTab
    if (nextTab === 'runs' || nextTab === 'diagnostics') {
      focusedDockTab = nextTab
    }
    nextBtn?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
    nextBtn?.focus()
  }

  function handleDockResizePointerDown(event: PointerEvent): void {
    if (event.button !== 0 && event.pointerType === 'mouse') return
    event.preventDefault()
    cleanupDockResize?.()
    const target = event.currentTarget as HTMLElement
    const pointerId = event.pointerId
    const startY = event.clientY
    const startHeight = dockHeight
    dockResizing = true
    try {
      target.setPointerCapture?.(pointerId)
    } catch {
      // Synthetic PointerEvents or already-released pointers cannot be captured.
    }

    const onMove = (moveEvent: PointerEvent) => {
      if (moveEvent.pointerId !== pointerId) return
      dockHeight = clampDockHeight(startHeight + (startY - moveEvent.clientY))
    }
    const teardown = () => {
      dockResizing = false
      try {
        if (target.hasPointerCapture?.(pointerId)) {
          target.releasePointerCapture?.(pointerId)
        }
      } catch {
        // Ignore capture release errors on detached elements.
      }
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onEnd)
      window.removeEventListener('pointercancel', onEnd)
      if (cleanupDockResize === teardown) {
        cleanupDockResize = null
      }
    }
    const onEnd = (endEvent: PointerEvent) => {
      if (endEvent.pointerId !== pointerId) return
      teardown()
    }
    cleanupDockResize = teardown
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onEnd)
    window.addEventListener('pointercancel', onEnd)
  }

  function handleDockResizeKeyDown(event: KeyboardEvent): void {
    const step = event.shiftKey ? 64 : 24
    if (event.key === 'ArrowUp') {
      event.preventDefault()
      dockHeight = clampDockHeight(dockHeight + step)
    } else if (event.key === 'ArrowDown') {
      event.preventDefault()
      dockHeight = clampDockHeight(dockHeight - step)
    } else if (event.key === 'Home') {
      event.preventDefault()
      dockHeight = DOCK_MIN_HEIGHT
    } else if (event.key === 'End') {
      event.preventDefault()
      dockHeight = maxDockHeight()
    } else if (event.key === 'Enter') {
      event.preventDefault()
      dockHeight = DOCK_DEFAULT_HEIGHT
    }
  }

  // Keep `activeMapStack` valid if an ancestor map/filter container node is deleted.
  $effect(() => {
    if (activeMapStack.length === 0) return
    const firstMissing = activeMapStack.findIndex(
      (id) => !isLoopContainerNode(graph.nodes[id]),
    )
    if (firstMissing >= 0) {
      const nextStack = activeMapStack.slice(0, firstMissing)
      activeMapStack = nextStack
      untrack(() => syncRouteMapStack(nextStack, false))
    }
  })

  // FR-NAV-010: sync external route changes (browser Back/Forward or global topbar
  // breadcrumb clicks) without pushing duplicate history entries.
  $effect(() => {
    const routePath = mapPath
    const routeKey = routePath.join('\u0000')
    if (routeKey === lastRouteMapPathKey) return
    lastRouteMapPathKey = routeKey
    untrack(() => {
      const targetStack = resolveValidMapStack(routePath, graph, baseValues, catalog)
      const currentStack = activeMapStack
      const same =
        targetStack.length === currentStack.length &&
        targetStack.every((id, idx) => currentStack[idx] === id)
      if (!same) {
        const nextScopeId =
          targetStack.length > 0
            ? (targetStack[targetStack.length - 1] ?? null)
            : null
        const direction: 'open' | 'close' | 'jump' =
          targetStack.length > currentStack.length
            ? 'open'
            : targetStack.length === currentStack.length - 1
              ? 'close'
              : 'jump'
        const heroNodeId =
          direction === 'open'
            ? nextScopeId
            : (currentStack[targetStack.length] ??
                currentStack[currentStack.length - 1] ??
                null)
        const apply = () => {
          activeMapStack = targetStack
          if (direction === 'open' && nextScopeId) {
            selectedNodeId = findLoopStartNode(graph, nextScopeId)?.id ?? null
          } else if (heroNodeId && graph.nodes[heroNodeId]) {
            selectedNodeId = heroNodeId
          } else if (nextScopeId) {
            selectedNodeId = findLoopStartNode(graph, nextScopeId)?.id ?? null
          }
        }
        if (canvasRef) {
          void canvasRef.transitionScope({
            nextScopeId,
            heroNodeId,
            direction,
            apply,
          })
        } else {
          apply()
        }
      }
      if (targetStack.length !== routePath.length) {
        syncRouteMapStack(targetStack, false)
      }
    })
  })

  // FR-NAV-011: publish live automation title and active nested Map List trail
  // to the global topbar breadcrumb and browser tab title.
  $effect(() => {
    const title = displayGraph.name
    const scopes = activeMapStack.map((id) => {
      const node = displayGraph.nodes[id]
      return {
        id,
        label: isLoopContainerNode(node)
          ? mapScopeBreadcrumbLabel(node, baseValues, displayGraph)
          : 'Map List',
      }
    })
    untrack(() => onbreadcrumbtrail?.(title, scopes))
  })

  // FR-AUTO-235, FR-AUTO-265: when following a collaborator, follow them into/out of map scopes.
  $effect(() => {
    const target = followed
    if (!target) return
    const targetScope = target.scope ?? null
    if (targetScope === activeScopeId) return
    untrack(() => {
      if (targetScope === null) {
        activeMapStack = []
        syncRouteMapStack([], false)
      } else if (isLoopContainerNode(graph.nodes[targetScope])) {
        const nextStack = [...mapAncestorIds(graph, targetScope), targetScope]
        activeMapStack = nextStack
        syncRouteMapStack(nextStack, false)
      }
    })
  })

  function openMapScope(mapNodeId: string): void {
    const mapNode = graph.nodes[mapNodeId]
    if (!isLoopContainerNode(mapNode)) return
    if (!canOpenMapList(mapNode, graph, baseValues, catalog)) {
      announceStatus('Connect a list first')
      return
    }
    const nextStack = [...mapAncestorIds(graph, mapNodeId), mapNodeId]
    const apply = () => {
      activeMapStack = nextStack
      const startNode = findLoopStartNode(graph, mapNodeId)
      selectedNodeId = startNode?.id ?? null
      syncRouteMapStack(nextStack, true)
    }
    if (canvasRef) {
      void canvasRef.transitionScope({
        nextScopeId: mapNodeId,
        heroNodeId: mapNodeId,
        direction: 'open',
        apply,
      })
    } else {
      apply()
    }
  }

  function closeMapScope(): void {
    if (activeMapStack.length === 0) return
    const closingId = activeMapStack[activeMapStack.length - 1] ?? null
    const nextStack = activeMapStack.slice(0, -1)
    const nextScopeId =
      nextStack.length > 0 ? (nextStack[nextStack.length - 1] ?? null) : null
    const apply = () => {
      activeMapStack = nextStack
      if (closingId && graph.nodes[closingId]) {
        selectedNodeId = closingId
      }
      syncRouteMapStack(nextStack, true)
    }
    if (canvasRef) {
      void canvasRef.transitionScope({
        nextScopeId,
        heroNodeId: closingId,
        direction: 'close',
        apply,
      })
    } else {
      apply()
    }
  }

  function jumpToMapScope(depth: number): void {
    if (depth < 0 || depth >= activeMapStack.length) return
    const closingId = activeMapStack[depth] ?? null
    const nextStack = activeMapStack.slice(0, depth)
    const nextScopeId =
      nextStack.length > 0 ? (nextStack[nextStack.length - 1] ?? null) : null
    const apply = () => {
      activeMapStack = nextStack
      if (closingId && graph.nodes[closingId]) {
        selectedNodeId = closingId
      }
      syncRouteMapStack(nextStack, true)
    }
    if (canvasRef) {
      void canvasRef.transitionScope({
        nextScopeId,
        heroNodeId: closingId,
        direction: 'jump',
        apply,
      })
    } else {
      apply()
    }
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

  const collisionNodeIds = $derived(
    detectCollisionNodeIds(graph, compiled.ruleNodeMap, baseValues),
  )

  const selectedNode = $derived<FlowNode | null>(
    selectedNodeId ? (displayGraph.nodes[selectedNodeId] ?? null) : null,
  )

  const selectedLoopBlock = $derived.by(() => {
    if (!selectedNode?.parentLoopId) return null
    const parent = graph.nodes[selectedNode.parentLoopId]
    return isLoopContainerNode(parent) ? forEachListBlock(graph, parent) : null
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
    return {
      on: compileTriggersToHeaderXml(triggerIds, {
        graph,
        visited: new Set(),
        values: baseValues,
        catalog,
      }),
      page,
      now,
    }
  })

  function handleStopFollowing(): void {
    if (following === null) return
    const name = followed?.name
    following = null
    if (name) announceStatus(`Stopped following ${name}`)
  }

  const actions = createFlowGraphActions({
    getGraph: () => graph,
    getGraphSnapshot: () => $state.snapshot(graph),
    getValues: () => baseValues,
    getCatalog: () => catalog,
    canEdit: () => canEdit,
    getSelectedNodeId: () => selectedNodeId,
    setSelectedNodeId: (id) => {
      selectedNodeId = id
    },
    getScopeId: () => activeScopeId,
    history,
    announce: announceStatus,
    stopFollowing: handleStopFollowing,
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

  function draftSignature(d: RulesDraft): string {
    return JSON.stringify(automationFromRulesDraft(d))
  }

  let baselineSignature = untrack(() =>
    isRestored ? '' : draftSignature(compiledDraft),
  )
  let hasReportedDirty = untrack(() => isRestored)

  // FR-AUTO-035: emit unsaved changes only after an actual user mutation differs
  // from the clean baseline, and emit `null` when reverted back to baseline.
  $effect(() => {
    const held = compiledDraft
    const mutated = userMutated
    const restoredFlag = isRestored
    if (!canEdit) return
    untrack(() => {
      const sig = draftSignature(held)
      if (!mutated && !restoredFlag) {
        baselineSignature = sig
        return
      }
      if (sig === baselineSignature) {
        if (hasReportedDirty) {
          hasReportedDirty = false
          onchange?.(null)
        }
        return
      }
      hasReportedDirty = true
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
  $effect(() => {
    if (!canEdit) return
    const onHistoryKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.altKey) return
      if (!(event.ctrlKey || event.metaKey)) return
      if (isEditableFocusTarget(event.target)) return
      const key = event.key.toLowerCase()
      if (key === 'z' && !event.shiftKey) {
        event.preventDefault()
        history.undo()
      } else if (
        (key === 'z' && event.shiftKey) ||
        (key === 'y' && event.ctrlKey && !event.metaKey && !event.shiftKey)
      ) {
        event.preventDefault()
        history.redo()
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
    if (initialValidMapStack.length !== initialMapPath.length) {
      syncRouteMapStack(initialValidMapStack, false)
    }
    if (canEdit && creating) nameInput?.focus()
    else headingEl?.focus()
    return () => {
      onbreadcrumbtrail?.(null, [])
    }
  })

  // Escape exits fullscreen when no map scope, dialog, popover, or canvas handler consumed it.
  $effect(() => {
    if (!expanded) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      if (activeMapStack.length > 0) return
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

  function handleRequestValueForPort(
    targetNodeId: string,
    targetPortId: string,
    anchor?: HTMLElement,
  ): void {
    canvasRef?.openValuePickerForPort(targetNodeId, targetPortId, anchor ?? null)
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

  function handleCanvasPointer(point: { x: number; y: number } | null): void {
    if (point === null) clearFlowPointer(automationId)
    else publishFlowPointer(automationId, point, activeScopeId)
  }

  const parentScopeLabel = $derived.by(() => {
    if (activeMapStack.length === 0) return null
    if (activeMapStack.length > 1) {
      const parentNode = displayGraph.nodes[activeMapStack[activeMapStack.length - 2] ?? '']
      return isLoopContainerNode(parentNode)
        ? mapScopeBreadcrumbLabel(parentNode, baseValues, displayGraph)
        : 'parent canvas'
    }
    return graph.name.trim() || 'Flow'
  })

  function handleBack(): void {
    if (activeMapStack.length > 0) {
      closeMapScope()
      return
    }
    following = null
    clearFlowAwareness(automationId)
    ;(onlist ?? oncancel)()
  }

  function handleCancel(): void {
    following = null
    clearFlowAwareness(automationId)
    oncancel()
  }

  function handleEditNode(id: string): void {
    pinnedProblem = null
    selectedNodeId = id
    void tick().then(() => inspectorRef?.focusFirstControl())
  }

  function handleInspectorClose(): void {
    const prevId = selectedNodeId
    selectedNodeId = null
    if (prevId && displayGraph.nodes[prevId]) {
      void tick().then(() => canvasRef?.focusNode(prevId, { pan: false }))
    }
  }

  function handleInspectorReturnFocus(nodeId: string): void {
    if (displayGraph.nodes[nodeId]) {
      canvasRef?.focusNode(nodeId, { pan: false })
    }
  }

  function focusNodeAcrossScopes(
    tid: string,
    opts?: { focusCard?: boolean },
  ): void {
    const ancestors = mapAncestorIds(graph, tid)
    const sameScope =
      ancestors.length === activeMapStack.length &&
      ancestors.every((id, idx) => activeMapStack[idx] === id)
    if (!sameScope) {
      activeMapStack = ancestors
      syncRouteMapStack(ancestors, true)
    }
    selectedNodeId = tid
    void tick().then(() => {
      if (opts?.focusCard === false) canvasRef?.revealNode(tid)
      else canvasRef?.focusNode(tid)
    })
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
      focusNodeAcrossScopes(tid)
    }
  }

  // FR-AUTO-255, FR-AUTO-265: jump directly to the first affected node (expanding
  // ancestor Map List scopes if needed, opening its inspector, and panning it into view),
  // or focus Name / open Rhai & Diagnostics when unanchored.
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
      focusNodeAcrossScopes(tid)
      await tick()
      return
    }
    if (missingName) {
      await tick()
      nameInput?.focus()
      return
    }
    if (problems.length > 0) {
      pinnedProblem = problems[0] ?? null
      activeDockTab = 'diagnostics'
      dockOpen = true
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
      baselineSignature = draftSignature(snapshot)
      userMutated = false
      isRestored = false
      hasReportedDirty = false
      onchange?.(null)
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
  class:dock-resizing={dockResizing}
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
        aria-label={parentScopeLabel ? `Back to ${parentScopeLabel}` : 'Back to the automations'}
        title={parentScopeLabel ? `Back to ${parentScopeLabel} (Esc)` : 'Back to the automations'}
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
          oninput={() => {
            userMutated = true
          }}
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
          onchange={(event) => actions.handleToggleEnabled(event.currentTarget.checked)}
        />
        <span>Enabled</span>
      </label>

      <div class="flow-concurrency-control">
        <Select
          id={`${uid}-concurrency`}
          ariaLabel="Parallelism"
          disabled={!canEdit}
          value={normalizeConcurrencyPolicy(graph.concurrency)}
          options={[
            { value: 'single', label: 'Limit to 1 at a time' },
            { value: 'parallel', label: 'Allow parallel' },
            { value: 'abort_previous', label: 'Abort previous' },
          ]}
          onchange={(value) => actions.handleSetConcurrency(value as ConcurrencyPolicy)}
        />
      </div>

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
          onclick={actions.handleConvertFormula}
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

      {#if !creating && resolvedTraceSummary.last_run_at !== null}
        {@const lastRunIso = safeIsoTimestamp(resolvedTraceSummary.last_run_at)}
        {#if lastRunIso}
          {@const lastRunRel = formatRunTime(lastRunIso, null, now)}
          <button
            type="button"
            class="flow-pill flow-pill-lastrun"
            class:is-error={resolvedTraceSummary.last_run_errored}
            class:is-ok={!resolvedTraceSummary.last_run_errored &&
              resolvedTraceSummary.last_status === 'ran'}
            class:is-skipped={resolvedTraceSummary.last_status === 'skipped'}
            title={resolvedTraceSummary.last_run_errored
              ? `Last run failed (${lastRunIso})${resolvedTraceSummary.last_error ? `: ${resolvedTraceSummary.last_error}` : ''} — click to inspect timeline`
              : `Last run ${lastRunIso} — click to inspect timeline`}
            onclick={() => openRunsDock(true)}
          >
            {#if resolvedTraceSummary.last_run_errored}
              <Icon name="alert-circle" size={12} />
              <span class="flow-pill-lastrun-text tabular">Failed {lastRunRel}</span>
            {:else if resolvedTraceSummary.last_status === 'skipped'}
              <Icon name="clock" size={12} />
              <span class="flow-pill-lastrun-text tabular">Skipped {lastRunRel}</span>
            {:else}
              <Icon name="check" size={12} />
              <span class="flow-pill-lastrun-text tabular">Ran {lastRunRel}</span>
            {/if}
          </button>
        {/if}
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
            disabled={!history.canUndo}
            onclick={history.undo}
          >
            <FlowIcon name="undo" size={14} />
          </button>
          <button
            type="button"
            class="secondary small flow-topbar-icon-btn"
            aria-label="Redo"
            title={isMacPlatform ? 'Redo (⌘⇧Z)' : 'Redo (Ctrl+Shift+Z / Ctrl+Y)'}
            disabled={!history.canRedo}
            onclick={history.redo}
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
      mapStack={activeMapStack}
      {canEdit}
      {remotePointers}
      {remoteSelections}
      {remoteViews}
      {followed}
      {traceOverlay}
      {traceFocusedNodeId}
      onselect={(id) => {
        pinnedProblem = null
        selectedNodeId = id
        if (id && traceOverlay) {
          const nodeSteps = traceOverlay.stepsByNodeId.get(id)
          if (nodeSteps && nodeSteps.length > 0) {
            selectedStepIndex = nodeSteps[0].index
            if (dockOpen) activeDockTab = 'runs'
          }
        }
      }}
      oneditnode={handleEditNode}
      onopenmap={openMapScope}
      onclosemap={closeMapScope}
      onjumptoscope={jumpToMapScope}
      onaddstep={actions.handleAddStep}
      oncreatedropnode={actions.handleCreateDropNode}
      onspawnvalueforport={actions.handleSpawnValueForPort}
      onspawnconstantforport={actions.handleSpawnConstantForPort}
      oninsertstep={actions.handleInsertStep}
      oninsertbridge={actions.handleInsertBridge}
      onconnectports={actions.handleConnectPorts}
      ondisconnectedge={actions.handleDisconnectEdge}
      onremovenode={actions.handleRemoveNode}
      onmovenode={actions.handleMoveNodePosition}
      onmovenodestart={actions.handleMoveNodeStart}
      onmovenodeend={actions.handleMoveNodeEnd}
      onrenameport={actions.handleRenamePort}
      ontidy={actions.handleTidy}
      onpointer={handleCanvasPointer}
      onview={(view) => publishFlowView(automationId, view, activeScopeId)}
      onstopfollow={handleStopFollowing}
    />

    <FlowInspector
      bind:this={inspectorRef}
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
      onupdate={actions.handleUpdateNode}
      onremove={actions.handleRemoveNode}
      onmoveaction={actions.handleMoveAction}
      onrebindvalue={actions.handleRebindValueSource}
      onsetgateop={actions.handleSetGateOp}
      onopenmap={openMapScope}
      onclosemap={closeMapScope}
      onrenamepassinput={actions.handleRenameMapPassInput}
      onremovepassinput={actions.handleRemoveMapPassInput}
      onflipfilterend={actions.handleFlipFilterEndPort}
      onrequestvalue={handleRequestValueForPort}
      ondisconnectedge={actions.handleDisconnectEdge}
      onaddconditiontogate={actions.handleAddConditionToGate}
      onaddsharedtrigger={actions.handleAddSharedTrigger}
      onsplittrigger={actions.handleSplitTrigger}
      onselectnode={(id) => focusNodeAcrossScopes(id)}
      onconvertformula={graph.mode === 'formula' ? actions.handleConvertFormula : undefined}
      onreturnfocus={handleInspectorReturnFocus}
      onclose={handleInspectorClose}
    />
  </div>

  <!-- Collapsible, Resizable Bottom Dock: Runs & Timeline + Rhai & Diagnostics (DR-0096, FR-AUTO-008, FR-AUTO-230, FR-AUTO-291) -->
  <div class="flow-bottom-dock flow-diagnostics-drawer flow-drawer">
    {#if dockOpen}
      <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
      <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
      <div
        class="flow-dock-resizer"
        role="separator"
        aria-orientation="horizontal"
        aria-label="Resize bottom panel"
        aria-valuenow={dockHeight}
        aria-valuemin={DOCK_MIN_HEIGHT}
        aria-valuemax={maxDockHeight()}
        tabindex="0"
        onpointerdown={handleDockResizePointerDown}
        onkeydown={handleDockResizeKeyDown}
      ></div>
    {/if}

    <div class="flow-dock-header">
      <div
        class="flow-dock-tabs"
        role="group"
        aria-label="Bottom panels"
        bind:this={dockTabsEl}
      >
        <button
          type="button"
          class="flow-dock-tab"
          data-dock-tab="runs"
          aria-expanded={dockOpen && activeDockTab === 'runs' ? 'true' : 'false'}
          tabindex={focusedDockTab === 'runs' ? 0 : -1}
          onfocus={() => {
            focusedDockTab = 'runs'
          }}
          onclick={() => toggleDockTab('runs')}
          onkeydown={handleDockTabKeyDown}
        >
          <Icon name="clock" size={13} />
          <span>Runs &amp; Timeline</span>
          {#if resolvedTraceSummary.last_run_errored}
            <span class="flow-status-badge error">
              <Icon name="alert-circle" size={10} />
              <span>Failed</span>
            </span>
          {/if}
          {#if traces.length > 0}
            <Chip size="sm" tabular>{traces.length}</Chip>
          {/if}
        </button>

        <button
          type="button"
          class="flow-dock-tab"
          data-dock-tab="diagnostics"
          aria-expanded={dockOpen && activeDockTab === 'diagnostics' ? 'true' : 'false'}
          tabindex={focusedDockTab === 'diagnostics' ? 0 : -1}
          onfocus={() => {
            focusedDockTab = 'diagnostics'
          }}
          onclick={() => toggleDockTab('diagnostics')}
          onkeydown={handleDockTabKeyDown}
        >
          <FlowIcon name="code" size={13} />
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
            <span class="flow-status-badge valid flow-dock-valid-badge">
              <Icon name="check" size={11} />
              <span>Valid</span>
            </span>
          {/if}
        </button>
      </div>

      <div class="flow-dock-header-actions">
        {#if selectedTrace}
          <button
            type="button"
            class="flow-dock-exit-btn"
            title="Clear execution path overlay"
            onclick={clearSelectedTrace}
          >
            <Icon name="close" size={11} />
            <span>Exit trace</span>
          </button>
        {/if}
        <button
          type="button"
          class="flow-dock-collapse-btn"
          aria-expanded={dockOpen ? 'true' : 'false'}
          aria-label={dockOpen ? 'Collapse bottom panel' : 'Expand bottom panel'}
          title={dockOpen ? 'Collapse bottom panel' : 'Expand bottom panel'}
          onclick={() => {
            if (dockOpen) {
              dockOpen = false
            } else {
              dockOpen = true
              if (activeDockTab === 'runs' && selectedRunId === null && traces.length > 0) {
                selectTraceRun(traces[0].run_id)
              }
            }
          }}
        >
          <Icon name={dockOpen ? 'chevron-down' : 'chevron-right'} size={12} />
        </button>
      </div>
    </div>

    {#if dockOpen}
      <div class="flow-dock-body" style:height={`${dockHeight}px`}>
        {#if activeDockTab === 'runs'}
          <FlowTracePanel
            id={`${uid}-runs-body`}
            {traces}
            {selectedRunId}
            {selectedStepIndex}
            overlay={traceOverlay}
            {graphNodeIds}
            {now}
            onselectrun={selectTraceRun}
            onselectstep={handleSelectTraceStep}
          />
        {:else}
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
    {/if}
  </div>
</form>
