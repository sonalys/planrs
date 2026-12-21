<script lang="ts">
  import "@/styles/automations.css";
  import "@/styles/automation-flow.css";
  import { onMount, tick, untrack } from "svelte";
  import type { ExpressionLabels } from "@/lib/api/wasm";
  import { pageAutomationTraceSummary } from "@/lib/app/automations/automations.svelte";
  import { pageExpressionValues } from "@/lib/app/automations/automationValues";
  import { requestConfirm } from "@/lib/app/core/dialogs.svelte";
  import { announceStatus } from "@/lib/app/core/notices.svelte";
  import {
    clearFlowAwareness,
    clearFlowPointer,
    presenceState,
    publishFlowPointer,
    publishFlowSelection,
    publishFlowView,
  } from "@/lib/app/page/presence";
  import {
    pluginCatalogState,
    refreshPluginCatalog,
  } from "@/lib/app/plugins/pluginCatalog.svelte";
  import { awarenessMemberKey } from "@/lib/collab/awareness";
  import Chip from "@/lib/components/common/Chip.svelte";
  import Icon from "@/lib/components/common/Icon.svelte";
  import PresenceAvatars, {
    type PresenceUser,
  } from "@/lib/components/common/PresenceAvatars.svelte";
  import Select from "@/lib/components/forms/Select.svelte";
  import {
    type AutomationProblem,
    type AutomationReport,
    type AutomationTrace,
    type AutomationTraceSummary,
    type ConcurrencyPolicy,
    type DslType,
    locationLabels,
    normalizeConcurrencyPolicy,
    type SchedulePreview,
    type ScheduleTrigger,
    type TraceStep,
  } from "@/lib/models/automations/automations";
  import { compileFlowWithMap } from "@/lib/models/automations/flowCompile";
  import { hydrateFlowGraph } from "@/lib/models/automations/flowDecompile";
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
    flowPositionsSignature,
    graphProblems,
    isIncompleteProblem,
    isLoopContainerNode,
    isNodeInScope,
    isStructurallySameFlowGraph,
    mapAncestorIds,
    mapProblemsToNodes,
    stripFlowPositions,
    visibleFlowProblems,
    withFlowPositions,
  } from "@/lib/models/automations/flowGraph";
  import {
    computeFlowLayoutStructure,
    computeFlowLayoutWithStructure,
    type FlowLayout,
  } from "@/lib/models/automations/flowLayout";
  import {
    automationFromRulesDraft,
    type RulesDraft,
  } from "@/lib/models/automations/rulesDraft";
  import FlowCanvas from "./FlowCanvas.svelte";
  import { mapScopeBreadcrumbLabel } from "./flowCanvasPresentation";
  import FlowIcon from "./FlowIcon.svelte";
  import FlowInspector from "./FlowInspector.svelte";
  import FlowTracePanel from "./FlowTracePanel.svelte";
  import {
    createFlowGraphActions,
    detectCollisionNodeIds,
    firstRootNodeId,
    forEachListBlock,
    mergeUniqueProblems,
    resolveProblemNodeId,
  } from "./flowGraphActions";
  import {
    createFlowUndoHistory,
    isEditableFocusTarget,
  } from "./flowUndoHistory.svelte";

  interface Props {
    draft: RulesDraft;

    page: string;
    pageTitle?: string;
    creating?: boolean;
    canEdit: boolean;

    titleId?: string;
    labelledby?: string;

    analyze: (draft: RulesDraft) => AutomationReport;

    context?: (draft: RulesDraft) => {
      env: Record<string, DslType>;
      labels: ExpressionLabels;
    };

    preview?: (
      trigger: ScheduleTrigger,
    ) => SchedulePreview | Promise<SchedulePreview>;
    onsave: (draft: RulesDraft) => boolean;
    oncancel: () => void;

    onchange?: (edited: RulesDraft | null) => void;

    restored?: boolean;

    mapPath?: readonly string[];

    onmappathchange?: (
      path: readonly string[],
      opts?: { push?: boolean },
    ) => void;

    onbreadcrumbtrail?: (
      title: string | null,
      scopes: ReadonlyArray<{ id: string; label: string }>,
    ) => void;

    traceSummary?: AutomationTraceSummary;
  }

  let {
    draft,
    page: _page,
    pageTitle = "",
    creating = false,
    canEdit,
    titleId,
    labelledby,
    analyze,
    context: _context,
    preview,
    onsave,
    oncancel,
    onchange,
    restored = false,
    mapPath = [],
    onmappathchange,
    onbreadcrumbtrail,
    traceSummary,
  }: Props = $props();

  const uid = $props.id();
  let now = $state(Date.now());
  const resolvedTitleId = $derived(titleId ?? labelledby ?? `${uid}-title`);

  const baseValues = $derived(pageExpressionValues(null));
  const catalog = $derived(pluginCatalogState.catalog);
  const isNew = untrack(() => {
    if (creating) return true;
    if (draft.name.trim() !== "") return false;
    return (
      !draft.flow &&
      draft.rules.length === 1 &&
      draft.rules[0].on.trim() === "" &&
      draft.rules[0].if.length === 0 &&
      draft.rules[0].actions.length === 0
    );
  });
  let graph = $state.raw<FlowGraph>(
    untrack(() => {
      const initialDraft = structuredClone($state.snapshot(draft));
      const initialReport = analyze(initialDraft);
      const initialWatches = initialReport.analysis?.watches
        ? locationLabels(
            automationFromRulesDraft(initialDraft),
            initialReport.analysis.watches,
          )
        : [];
      return hydrateFlowGraph(
        initialDraft,
        pageExpressionValues(null),
        initialWatches,
        pluginCatalogState.catalog,
      );
    }),
  );
  let draftName = $state<string>(untrack(() => graph.name));

  function commitDraftName(): void {
    if (graph.name === draftName) return;
    graph = { ...graph, name: draftName };
  }

  const SAVE_FEEDBACK_MS = 2400;
  const isMacPlatform =
    typeof navigator !== "undefined" &&
    /mac|iphone|ipad|ipod/i.test(navigator.platform || navigator.userAgent);

  function resolveValidMapStack(
    path: readonly string[],
    targetGraph: FlowGraph,
    vals = baseValues,
    cat = catalog,
  ): string[] {
    const valid: string[] = [];
    let expectedParent: string | null = null;
    for (const id of path) {
      const node = targetGraph.nodes[id];
      if (!isLoopContainerNode(node)) break;
      if ((node.parentLoopId ?? null) !== expectedParent) break;
      if (!canOpenMapList(node, targetGraph, vals, cat)) break;
      valid.push(id);
      expectedParent = id;
    }
    return valid;
  }

  const initialMapPath = untrack(() => [...mapPath]);
  const initialValidMapStack = untrack(() =>
    resolveValidMapStack(
      initialMapPath,
      graph,
      pageExpressionValues(null),
      pluginCatalogState.catalog,
    ),
  );

  let selectedNodeId = $state<string | null>(
    untrack(() => (creating ? firstRootNodeId(graph) : null)),
  );

  let activeMapStack = $state<string[]>(initialValidMapStack);
  let lastRouteMapPathKey = initialMapPath.join("\u0000");
  const activeScopeId = $derived<string | null>(
    activeMapStack.length > 0
      ? (activeMapStack[activeMapStack.length - 1] ?? null)
      : null,
  );

  function syncRouteMapStack(
    nextStack: readonly string[],
    push: boolean,
  ): void {
    lastRouteMapPathKey = nextStack.join("\u0000");
    onmappathchange?.([...nextStack], { push });
  }
  let hoveredProblem = $state.raw<AutomationProblem | null>(null);
  let pinnedProblem = $state.raw<AutomationProblem | null>(null);
  let triedSave = $state(false);
  let saveFeedback = $state<"idle" | "saved" | "error">("idle");
  let saveFeedbackTimer: ReturnType<typeof setTimeout> | null = null;
  let saveFeedbackSignature: string | null = null;
  let dockOpen = $state(false);
  const DOCK_MIN_HEIGHT = 180;
  const DOCK_DEFAULT_HEIGHT = 280;
  let dockHeight = $state(DOCK_DEFAULT_HEIGHT);
  let dockResizing = $state(false);
  let cleanupDockResize: (() => void) | null = null;
  let selectedRunId = $state<string | null>(null);
  let selectedStepIndex = $state<number | null>(null);
  let expanded = $state(false);
  let following = $state<string | null>(null);

  let preRestoreSnapshot: FlowGraph | null = null;
  let userMutated = $state(false);
  let isRestored = $state(untrack(() => restored));
  let draggingNodeActive = $state(false);
  const history = createFlowUndoHistory({
    getGraph: () => graph,
    setGraph: (next) => {
      userMutated = true;
      preRestoreSnapshot = graph;
      graph = next;
    },
    canEdit: () => canEdit,
    onRestore: (restored) => {
      draggingNodeActive = false;
      const validStack = resolveValidMapStack(
        activeMapStack,
        restored,
        baseValues,
        catalog,
      );
      const nextScopeId =
        validStack.length > 0
          ? (validStack[validStack.length - 1] ?? null)
          : null;
      if (
        validStack.length !== activeMapStack.length ||
        validStack.some((id, idx) => activeMapStack[idx] !== id)
      ) {
        activeMapStack = validStack;
        syncRouteMapStack(validStack, false);
        void tick().then(() => canvasRef?.restoreScopeViewport(nextScopeId));
      }
      const restoredSelected = selectedNodeId
        ? restored.nodes[selectedNodeId]
        : undefined;
      if (!restoredSelected || !isNodeInScope(restoredSelected, nextScopeId)) {
        selectedNodeId = null;
      }
      if (preRestoreSnapshot) {
        if (restored.name !== preRestoreSnapshot.name) {
          draftName = restored.name;
        }
        preRestoreSnapshot = null;
      }
    },
    onAnnounce: announceStatus,
  });

  const automationId = $derived(draft.id);
  const resolvedTraceSummary = $derived<AutomationTraceSummary>(
    traceSummary ?? pageAutomationTraceSummary(automationId),
  );
  const traces = $derived<readonly AutomationTrace[]>(
    resolvedTraceSummary.traces,
  );
  const selectedTrace = $derived<AutomationTrace | null>(
    selectedRunId
      ? (traces.find((t) => t.run_id === selectedRunId) ?? null)
      : null,
  );
  const selectedStep = $derived<TraceStep | null>(
    selectedTrace && selectedStepIndex !== null
      ? (selectedTrace.steps.find((s) => s.index === selectedStepIndex) ?? null)
      : null,
  );
  const remotePointers = $derived(
    presenceState.flowPointers[automationId] ?? [],
  );
  const remoteSelections = $derived(
    presenceState.flowSelections[automationId] ?? [],
  );
  const remoteViews = $derived(presenceState.flowViews[automationId] ?? []);

  function memberKey(entry: {
    clientId: number;
    name: string;
    id?: PresenceUser["id"];
  }): string {
    return awarenessMemberKey(entry) || `client:${entry.clientId}`;
  }

  const collaborators = $derived.by<PresenceUser[]>(() => {
    const byKey = new Map<string, PresenceUser>();
    const add = (entry: {
      clientId: number;
      name: string;
      color: string;
      id?: PresenceUser["id"];
      avatar?: string;
    }): void => {
      const key = memberKey(entry);
      if (byKey.has(key)) return;
      byKey.set(key, {
        clientId: entry.clientId,
        name: entry.name,
        color: entry.color,
        id: entry.id,
        avatar: entry.avatar,
      });
    };
    for (const v of remoteViews) add(v);
    for (const s of remoteSelections) add(s);
    for (const p of remotePointers) add(p);
    return [...byKey.values()].sort(
      (a, b) => a.name.localeCompare(b.name) || a.clientId - b.clientId,
    );
  });

  const followed = $derived(
    following === null
      ? null
      : (remoteViews.find((v) => memberKey(v) === following) ?? null),
  );

  let saveBtnEl = $state<HTMLButtonElement | null>(null);
  let saveLabelEl = $state<HTMLSpanElement | null>(null);
  let saveBtnWidth = $state<number | null>(null);
  let nameInput = $state<HTMLInputElement | null>(null);
  let headingEl = $state<HTMLElement | null>(null);
  let canvasRef = $state<FlowCanvas | null>(null);
  let inspectorRef = $state<FlowInspector | null>(null);
  let workspaceEl = $state<HTMLDivElement | null>(null);

  let cachedStructuralGraph: FlowGraph | null = null;
  const structuralGraph = $derived.by<FlowGraph>(() => {
    const g = graph;
    if (
      cachedStructuralGraph &&
      isStructurallySameFlowGraph(cachedStructuralGraph, g)
    ) {
      return cachedStructuralGraph;
    }
    cachedStructuralGraph = g;
    return g;
  });

  const ANALYSIS_PLACEHOLDER_NAME = "draft";
  const MAX_NAME_BYTES = 200;
  const nameEncoder = new TextEncoder();
  const analysisName = $derived(
    draftName.includes("\0") ||
      nameEncoder.encode(draftName.trim()).length > MAX_NAME_BYTES
      ? draftName
      : ANALYSIS_PLACEHOLDER_NAME,
  );
  const graphEnabled = $derived(graph.enabled);
  const graphConcurrency = $derived(
    normalizeConcurrencyPolicy(graph.concurrency),
  );
  const compiled = $derived(
    compileFlowWithMap(structuralGraph, baseValues, catalog),
  );
  const compiledBaseDraft = $derived.by<RulesDraft>(() => {
    const { concurrency: _ignored, ...rest } = compiled.draft;
    return {
      ...rest,
      name: analysisName,
      enabled: graphEnabled,
      ...(graphConcurrency !== "single"
        ? { concurrency: graphConcurrency }
        : {}),
    };
  });
  const compiledDraft = $derived<RulesDraft>({
    ...compiledBaseDraft,
    name: draftName,
  });
  const report = $derived(analyze(compiledBaseDraft));
  const displayGraph = $derived.by<FlowGraph>(() => {
    const base = structuralGraph;
    if (base.mode !== "formula") return base;
    const formulaNode = Object.values(base.nodes).find(
      (n) => n.kind === "formula_source",
    );
    if (formulaNode?.kind !== "formula_source") return base;
    const liveWatches = report.analysis?.watches
      ? locationLabels(
          automationFromRulesDraft(compiledBaseDraft),
          report.analysis.watches,
        )
      : [];
    return {
      ...base,
      nodes: {
        ...base.nodes,
        [formulaNode.id]: { ...formulaNode, watches: liveWatches },
      },
    };
  });

  const layoutStructure = $derived(
    computeFlowLayoutStructure(
      displayGraph,
      baseValues,
      catalog,
      activeScopeId,
    ),
  );
  let cachedLayout: FlowLayout | null = null;
  const layout = $derived.by<FlowLayout>(() => {
    const next = computeFlowLayoutWithStructure(
      layoutStructure,
      graph,
      cachedLayout,
    );
    cachedLayout = next;
    return next;
  });

  const graphNodeIds = $derived(new Set(Object.keys(displayGraph.nodes)));
  const traceOverlay = $derived<FlowTraceOverlay | null>(
    selectedTrace ? buildFlowTraceOverlay(displayGraph, selectedTrace) : null,
  );
  const traceFocusedNodeId = $derived<string | null>(
    selectedStep?.node_id && displayGraph.nodes[selectedStep.node_id]
      ? selectedStep.node_id
      : null,
  );
  $effect(() => {
    const list = traces;
    now = Date.now();
    if (selectedRunId && !list.some((run) => run.run_id === selectedRunId)) {
      const fallback = list[0] ?? null;
      selectedRunId = fallback?.run_id ?? null;
      selectedStepIndex = fallback ? defaultStepIndexForTrace(fallback) : null;
    }
  });

  $effect(() => {
    if (resolvedTraceSummary.last_run_at === null) return;
    const timer = setInterval(() => {
      if (!document.hidden) now = Date.now();
    }, 30_000);
    return () => clearInterval(timer);
  });

  function defaultStepIndexForTrace(trace: AutomationTrace): number | null {
    const failed = trace.steps.find((s) => s.status === "error");
    if (failed) return failed.index;
    return trace.steps[0]?.index ?? null;
  }

  function maxDockHeight(): number {
    if (typeof window === "undefined") return 480;
    return Math.max(
      DOCK_MIN_HEIGHT + 40,
      Math.floor(window.innerHeight * 0.55),
    );
  }

  function clampDockHeight(value: number): number {
    return Math.min(
      maxDockHeight(),
      Math.max(DOCK_MIN_HEIGHT, Math.round(value)),
    );
  }

  function selectTraceRun(runId: string): void {
    const run = traces.find((t) => t.run_id === runId);
    if (!run) return;
    selectedNodeId = null;
    selectedRunId = run.run_id;
    selectedStepIndex = defaultStepIndexForTrace(run);
  }

  function clearSelectedTrace(): void {
    selectedNodeId = null;
    selectedRunId = null;
    selectedStepIndex = null;
    dockOpen = false;
  }

  $effect(() => {
    const root = workspaceEl?.ownerDocument?.documentElement;
    if (!root || !dockOpen) return;
    root.style.setProperty("--flow-dock-notice-offset", `${dockHeight + 56}px`);
    return () => {
      root.style.removeProperty("--flow-dock-notice-offset");
    };
  });

  $effect(() => {
    return () => {
      cleanupDockResize?.();
    };
  });

  function toggleRunsDock(): void {
    dockOpen = !dockOpen;
  }

  function handleSelectTraceStep(step: TraceStep): void {
    selectedStepIndex = step.index;
    if (step.node_id && displayGraph.nodes[step.node_id]) {
      focusNodeAcrossScopes(step.node_id, {
        focusCard: false,
        selectNode: false,
        centerSmooth: true,
      });
    }
  }

  function handleDockResizePointerDown(event: PointerEvent): void {
    if (event.button !== 0 && event.pointerType === "mouse") return;
    event.preventDefault();
    cleanupDockResize?.();
    const target = event.currentTarget as HTMLElement;
    const pointerId = event.pointerId;
    const startY = event.clientY;
    const startHeight = dockHeight;
    dockResizing = true;
    try {
      target.setPointerCapture?.(pointerId);
    } catch {}

    const onMove = (moveEvent: PointerEvent) => {
      if (moveEvent.pointerId !== pointerId) return;
      dockHeight = clampDockHeight(startHeight + (startY - moveEvent.clientY));
    };
    const teardown = () => {
      dockResizing = false;
      try {
        if (target.hasPointerCapture?.(pointerId)) {
          target.releasePointerCapture?.(pointerId);
        }
      } catch {}
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onEnd);
      window.removeEventListener("pointercancel", onEnd);
      if (cleanupDockResize === teardown) {
        cleanupDockResize = null;
      }
    };
    const onEnd = (endEvent: PointerEvent) => {
      if (endEvent.pointerId !== pointerId) return;
      teardown();
    };
    cleanupDockResize = teardown;
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onEnd);
    window.addEventListener("pointercancel", onEnd);
  }

  function handleDockResizeKeyDown(event: KeyboardEvent): void {
    const step = event.shiftKey ? 64 : 24;
    if (event.key === "ArrowUp") {
      event.preventDefault();
      dockHeight = clampDockHeight(dockHeight + step);
    } else if (event.key === "ArrowDown") {
      event.preventDefault();
      dockHeight = clampDockHeight(dockHeight - step);
    } else if (event.key === "Home") {
      event.preventDefault();
      dockHeight = DOCK_MIN_HEIGHT;
    } else if (event.key === "End") {
      event.preventDefault();
      dockHeight = maxDockHeight();
    } else if (event.key === "Enter") {
      event.preventDefault();
      dockHeight = DOCK_DEFAULT_HEIGHT;
    }
  }
  $effect(() => {
    if (activeMapStack.length === 0) return;
    const firstMissing = activeMapStack.findIndex(
      (id) => !isLoopContainerNode(graph.nodes[id]),
    );
    if (firstMissing >= 0) {
      const nextStack = activeMapStack.slice(0, firstMissing);
      activeMapStack = nextStack;
      untrack(() => syncRouteMapStack(nextStack, false));
    }
  });
  $effect(() => {
    const routePath = mapPath;
    const routeKey = routePath.join("\u0000");
    if (routeKey === lastRouteMapPathKey) return;
    lastRouteMapPathKey = routeKey;
    untrack(() => {
      const targetStack = resolveValidMapStack(
        routePath,
        graph,
        baseValues,
        catalog,
      );
      const currentStack = activeMapStack;
      const same =
        targetStack.length === currentStack.length &&
        targetStack.every((id, idx) => currentStack[idx] === id);
      if (!same) {
        const nextScopeId =
          targetStack.length > 0
            ? (targetStack[targetStack.length - 1] ?? null)
            : null;
        const direction: "open" | "close" | "jump" =
          targetStack.length > currentStack.length
            ? "open"
            : targetStack.length === currentStack.length - 1
              ? "close"
              : "jump";
        const heroNodeId =
          direction === "open"
            ? nextScopeId
            : (currentStack[targetStack.length] ??
              currentStack[currentStack.length - 1] ??
              null);
        const apply = () => {
          activeMapStack = targetStack;
          if (traceOverlay) {
            selectedNodeId = null;
            if (nextScopeId) {
              const curNodeId = selectedStep?.node_id;
              const curInScope =
                curNodeId != null &&
                mapAncestorIds(graph, curNodeId).includes(nextScopeId);
              if (!curInScope) {
                const stepIdx = traceOverlay.stepsByNodeId
                  .get(nextScopeId)
                  ?.at(-1)?.index;
                if (stepIdx !== undefined) selectedStepIndex = stepIdx;
              }
            }
          } else if (direction === "open" && nextScopeId) {
            selectedNodeId = null;
          } else if (heroNodeId && graph.nodes[heroNodeId]) {
            selectedNodeId = heroNodeId;
          } else if (nextScopeId) {
            selectedNodeId = null;
          }
        };
        if (canvasRef) {
          void canvasRef.transitionScope({
            nextScopeId,
            heroNodeId,
            direction,
            apply,
          });
        } else {
          apply();
        }
      }
      if (targetStack.length !== routePath.length) {
        syncRouteMapStack(targetStack, false);
      }
    });
  });
  $effect(() => {
    const title = draftName;
    const scopes = activeMapStack.map((id) => {
      const node = displayGraph.nodes[id];
      return {
        id,
        label: isLoopContainerNode(node)
          ? mapScopeBreadcrumbLabel(node, baseValues, displayGraph)
          : "Map List",
      };
    });
    untrack(() => onbreadcrumbtrail?.(title, scopes));
  });
  $effect(() => {
    const target = followed;
    if (!target) return;
    const targetScope = target.scope ?? null;
    if (targetScope === activeScopeId) return;
    untrack(() => {
      if (targetScope === null) {
        activeMapStack = [];
        syncRouteMapStack([], false);
      } else if (isLoopContainerNode(graph.nodes[targetScope])) {
        const nextStack = [...mapAncestorIds(graph, targetScope), targetScope];
        activeMapStack = nextStack;
        syncRouteMapStack(nextStack, false);
      }
    });
  });

  function openMapScope(mapNodeId: string): void {
    const mapNode = graph.nodes[mapNodeId];
    if (!isLoopContainerNode(mapNode)) return;
    if (!canOpenMapList(mapNode, graph, baseValues, catalog)) {
      announceStatus("Connect a list first");
      return;
    }
    const nextStack = [...mapAncestorIds(graph, mapNodeId), mapNodeId];
    const apply = () => {
      activeMapStack = nextStack;
      if (traceOverlay) {
        selectedNodeId = null;
        const currentStepNodeId =
          selectedTrace?.steps.find((s) => s.index === selectedStepIndex)
            ?.node_id ?? null;
        const insideOpened =
          currentStepNodeId !== null &&
          (currentStepNodeId === mapNodeId ||
            mapAncestorIds(graph, currentStepNodeId).includes(mapNodeId));
        if (!insideOpened) {
          const mapSteps = traceOverlay.stepsByNodeId.get(mapNodeId);
          if (mapSteps && mapSteps.length > 0) {
            selectedStepIndex = mapSteps[0].index;
          }
        }
      } else {
        selectedNodeId = null;
      }
      syncRouteMapStack(nextStack, true);
    };
    if (canvasRef) {
      void canvasRef.transitionScope({
        nextScopeId: mapNodeId,
        heroNodeId: mapNodeId,
        direction: "open",
        apply,
      });
    } else {
      apply();
    }
  }

  function closeMapScope(): void {
    if (activeMapStack.length === 0) return;
    const closingId = activeMapStack[activeMapStack.length - 1] ?? null;
    const nextStack = activeMapStack.slice(0, -1);
    const nextScopeId =
      nextStack.length > 0 ? (nextStack[nextStack.length - 1] ?? null) : null;
    const apply = () => {
      activeMapStack = nextStack;
      if (traceOverlay) {
        selectedNodeId = null;
      } else if (closingId && graph.nodes[closingId]) {
        selectedNodeId = closingId;
      }
      syncRouteMapStack(nextStack, true);
    };
    if (canvasRef) {
      void canvasRef.transitionScope({
        nextScopeId,
        heroNodeId: closingId,
        direction: "close",
        apply,
      });
    } else {
      apply();
    }
  }

  function jumpToMapScope(depth: number): void {
    if (depth < 0 || depth >= activeMapStack.length) return;
    const closingId = activeMapStack[depth] ?? null;
    const nextStack = activeMapStack.slice(0, depth);
    const nextScopeId =
      nextStack.length > 0 ? (nextStack[nextStack.length - 1] ?? null) : null;
    const apply = () => {
      activeMapStack = nextStack;
      if (traceOverlay) {
        selectedNodeId = null;
      } else if (closingId && graph.nodes[closingId]) {
        selectedNodeId = closingId;
      }
      syncRouteMapStack(nextStack, true);
    };
    if (canvasRef) {
      void canvasRef.transitionScope({
        nextScopeId,
        heroNodeId: closingId,
        direction: "jump",
        apply,
      });
    } else {
      apply();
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
  );
  let knownNodeIds = untrack(() => new Set(Object.keys(graph.nodes)));
  let draftNodeIds = $state<Set<string>>(new Set());

  $effect(() => {
    const currentIds = Object.keys(displayGraph.nodes);
    const nextKnown = new Set(knownNodeIds);
    const nextDrafts = new Set(untrack(() => draftNodeIds));
    let changed = false;

    for (const id of currentIds) {
      if (!nextKnown.has(id)) {
        nextKnown.add(id);
        nextDrafts.add(id);
        changed = true;
      }
    }
    for (const id of [...nextDrafts]) {
      if (!displayGraph.nodes[id]) {
        nextDrafts.delete(id);
        changed = true;
      }
    }
    knownNodeIds = nextKnown;
    if (changed) draftNodeIds = nextDrafts;
  });

  $effect(() => {
    if (draftNodeIds.size === 0) return;
    const probs = liveProblems;
    const ruleMap = compiled.ruleNodeMap;
    const fnMap = compiled.functionNodeMap;
    const g = displayGraph;
    untrack(() => {
      const incompleteNodes = new Set<string>();
      for (const p of probs) {
        if (!isIncompleteProblem(p)) continue;
        const tid = p.nodeId ?? resolveProblemNodeId(g, p, ruleMap, fnMap);
        if (tid) incompleteNodes.add(tid);
      }
      let changed = false;
      const nextDrafts = new Set(draftNodeIds);
      for (const id of [...nextDrafts]) {
        if (!incompleteNodes.has(id)) {
          nextDrafts.delete(id);
          changed = true;
        }
      }
      if (changed) draftNodeIds = nextDrafts;
    });
  });

  const displayedProblems = $derived(
    visibleFlowProblems(liveProblems, {
      isNew,
      saveAttempted: triedSave,
      draftNodeIds,
      resolveNodeId: (p) =>
        resolveProblemNodeId(
          displayGraph,
          p,
          compiled.ruleNodeMap,
          compiled.functionNodeMap,
        ),
    }),
  );
  const mappedProblems = $derived(
    mapProblemsToNodes(
      displayGraph,
      displayedProblems,
      compiled.ruleNodeMap,
      compiled.functionNodeMap,
      baseValues,
      catalog,
    ),
  );

  const errorHighlights = $derived(
    errorHighlightsForGraph(
      displayGraph,
      displayedProblems,
      compiled.ruleNodeMap,
      baseValues,
      catalog,
      compiled.functionNodeMap,
    ),
  );

  const activeErrorScope = $derived.by<ErrorScope>(() => {
    const specific = hoveredProblem ?? pinnedProblem;
    if (specific) {
      return errorScopeForProblem(
        displayGraph,
        specific,
        compiled.ruleNodeMap,
        baseValues,
        catalog,
        compiled.functionNodeMap,
      );
    }
    if (selectedNodeId) {
      const nodeProbs = mappedProblems.byNode[selectedNodeId];
      if (nodeProbs && nodeProbs.length > 0) {
        const nodeIds = new Set<string>();
        const edgeIds = new Set<string>();
        for (const p of nodeProbs) {
          const scope = errorScopeForProblem(
            displayGraph,
            p,
            compiled.ruleNodeMap,
            baseValues,
            catalog,
            compiled.functionNodeMap,
          );
          for (const id of scope.nodeIds) nodeIds.add(id);
          for (const id of scope.edgeIds) edgeIds.add(id);
        }
        return { nodeIds, edgeIds };
      }
    }
    return { nodeIds: new Set<string>(), edgeIds: new Set<string>() };
  });

  $effect(() => {
    if (displayedProblems.length === 0) {
      hoveredProblem = null;
      pinnedProblem = null;
    }
  });

  const collisionNodeIds = $derived(
    detectCollisionNodeIds(structuralGraph, compiled.ruleNodeMap, baseValues),
  );

  const selectedNode = $derived<FlowNode | null>(
    selectedNodeId ? (displayGraph.nodes[selectedNodeId] ?? null) : null,
  );

  const selectedLoopBlock = $derived.by(() => {
    const loopId = selectedNode?.parentLoopId ?? activeScopeId;
    if (!loopId) return null;
    const parent = displayGraph.nodes[loopId];
    return isLoopContainerNode(parent)
      ? forEachListBlock(displayGraph, parent)
      : null;
  });

  const inspectorValues = $derived(
    selectedLoopBlock ? pageExpressionValues(selectedLoopBlock) : baseValues,
  );

  function handleStopFollowing(): void {
    if (following === null) return;
    const name = followed?.name;
    following = null;
    if (name) announceStatus(`Stopped following ${name}`);
  }

  const actions = createFlowGraphActions({
    getGraph: () => graph,
    getGraphSnapshot: () => graph,
    getValues: () => baseValues,
    getCatalog: () => catalog,
    canEdit: () => canEdit,
    getSelectedNodeId: () => selectedNodeId,
    setSelectedNodeId: (id) => {
      selectedNodeId = id;
    },
    getScopeId: () => activeScopeId,
    history,
    announce: announceStatus,
    stopFollowing: handleStopFollowing,
  });
  let lastTrackedAutomationId = untrack(() => automationId);
  $effect(() => {
    const id = automationId;
    untrack(() => {
      following = null;
      if (id !== lastTrackedAutomationId) {
        lastTrackedAutomationId = id;
        triedSave = false;
        saveFeedback = "idle";
        saveFeedbackSignature = null;
        if (saveFeedbackTimer) {
          clearTimeout(saveFeedbackTimer);
          saveFeedbackTimer = null;
        }
      }
    });
    return () => {
      clearFlowAwareness(id);
    };
  });
  $effect(() => {
    if (following === null) return;
    if (!followed) {
      untrack(() => {
        following = null;
      });
    }
  });
  $effect(() => {
    const id = automationId;
    const ids = selectedNodeId ? [selectedNodeId] : [];
    untrack(() => publishFlowSelection(id, ids));
  });

  function draftSemanticSignature(d: RulesDraft): string {
    return JSON.stringify(
      automationFromRulesDraft({
        ...d,
        flow: stripFlowPositions(d.flow),
      }),
    );
  }

  function namedSignature(
    name: string,
    baseSig: string,
    posSig: string,
  ): string {
    return `${JSON.stringify(name)}\u0000${baseSig}\u0000${posSig}`;
  }

  const baseSemanticSignature = $derived(
    draftSemanticSignature(compiledBaseDraft),
  );
  const posSignature = $derived(flowPositionsSignature(graph));
  let baselineSignature = $state(
    untrack(() =>
      isRestored
        ? ""
        : namedSignature(draftName, baseSemanticSignature, posSignature),
    ),
  );
  let hasReportedDirty = untrack(() => isRestored);

  const currentSignature = $derived(
    namedSignature(draftName, baseSemanticSignature, posSignature),
  );
  const isDirty = $derived(
    canEdit &&
      (userMutated || isRestored) &&
      currentSignature !== baselineSignature,
  );
  $effect(() => {
    const sig = currentSignature;
    const mutated = userMutated;
    const restoredFlag = isRestored;
    const dragging = draggingNodeActive;
    if (!canEdit || dragging) return;
    untrack(() => {
      if (!mutated && !restoredFlag) {
        baselineSignature = sig;
        return;
      }
      if (sig === baselineSignature) {
        if (hasReportedDirty) {
          hasReportedDirty = false;
          onchange?.(null);
        }
        return;
      }
      hasReportedDirty = true;
      const held: RulesDraft = {
        ...compiledDraft,
        flow: withFlowPositions(compiledDraft.flow, graph),
      };
      onchange?.(held);
    });
  });

  $effect(() => {
    return () => {
      if (saveFeedbackTimer) clearTimeout(saveFeedbackTimer);
    };
  });
  function measureSaveButtonWidth(): void {
    if (!saveBtnEl || !saveLabelEl) return;
    const labelWidth = saveLabelEl.getBoundingClientRect().width;
    if (labelWidth <= 0) return;
    const cs = getComputedStyle(saveBtnEl);
    const chromeWidth =
      (Number.parseFloat(cs.paddingLeft) || 0) +
      (Number.parseFloat(cs.paddingRight) || 0) +
      (Number.parseFloat(cs.borderLeftWidth) || 0) +
      (Number.parseFloat(cs.borderRightWidth) || 0);
    const minWidth = Number.parseFloat(cs.minWidth) || 64;
    const target = Math.max(minWidth, Math.ceil(labelWidth + chromeWidth));
    if (saveBtnWidth !== target) saveBtnWidth = target;
  }

  $effect(() => {
    void saveFeedback;
    void totalSaveIssues;
    void canEdit;
    measureSaveButtonWidth();
  });

  $effect(() => {
    const label = saveLabelEl;
    if (!label || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => measureSaveButtonWidth());
    observer.observe(label);
    return () => observer.disconnect();
  });
  $effect(() => {
    if (!canEdit) return;
    const onHistoryKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.altKey) return;
      if (!(event.ctrlKey || event.metaKey)) return;
      if (isEditableFocusTarget(event.target)) return;
      const key = event.key.toLowerCase();
      if (key === "z" && !event.shiftKey) {
        event.preventDefault();
        history.undo();
      } else if (
        (key === "z" && event.shiftKey) ||
        (key === "y" && event.ctrlKey && !event.metaKey && !event.shiftKey)
      ) {
        event.preventDefault();
        history.redo();
      }
    };
    document.addEventListener("keydown", onHistoryKeyDown);
    return () => document.removeEventListener("keydown", onHistoryKeyDown);
  });
  onMount(() => {
    void refreshPluginCatalog();
    if (initialValidMapStack.length !== initialMapPath.length) {
      syncRouteMapStack(initialValidMapStack, false);
    }
    if (canEdit && creating) nameInput?.focus();
    else headingEl?.focus();
    return () => {
      onbreadcrumbtrail?.(null, []);
    };
  });
  $effect(() => {
    if (!expanded) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (activeMapStack.length > 0) return;
      if (
        (event.target instanceof HTMLElement &&
          event.target.closest("dialog")) ||
        document.querySelector("dialog[open]")
      ) {
        return;
      }
      expanded = false;
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  });

  function handleRequestValueForPort(
    targetNodeId: string,
    targetPortId: string,
    anchor?: HTMLElement,
  ): void {
    canvasRef?.openValuePickerForPort(
      targetNodeId,
      targetPortId,
      anchor ?? null,
    );
  }

  function handlePickCollaborator(person: PresenceUser): void {
    const key = memberKey(person);
    if (following === key) {
      following = null;
      announceStatus(`Stopped following ${person.name}`);
      return;
    }
    if (!remoteViews.some((v) => memberKey(v) === key)) return;
    following = key;
    announceStatus(`Following ${person.name}`);
  }

  function handleCanvasPointer(point: { x: number; y: number } | null): void {
    if (point === null) clearFlowPointer(automationId);
    else publishFlowPointer(automationId, point, activeScopeId);
  }

  function finishCancel(): void {
    commitDraftName();
    following = null;
    clearFlowAwareness(automationId);
    oncancel();
  }

  function handleCancel(): void {
    if (isDirty) {
      requestConfirm({
        title: "Discard unsaved changes?",
        message: "Leave this automation without saving your changes?",
        confirmLabel: "Discard changes",
        action: () => {
          finishCancel();
        },
      });
      return;
    }
    finishCancel();
  }

  function handleEditNode(id: string): void {
    pinnedProblem = null;
    if (traceOverlay) {
      const nodeSteps = traceOverlay.stepsByNodeId.get(id);
      if (nodeSteps && nodeSteps.length > 0) {
        selectedStepIndex = nodeSteps[0].index;
      }
      return;
    }
    selectedNodeId = id;
    void tick().then(() => inspectorRef?.focusFirstControl());
  }

  function handleInspectorUpdateNode(
    nodeId: string,
    updater: (node: FlowNode) => FlowNode,
  ): void {
    const prev = graph.nodes[nodeId];
    actions.handleUpdateNode(nodeId, updater);
    const next = graph.nodes[nodeId];
    if (prev?.kind === "trigger" && next?.kind === "trigger") {
      const prevEv = prev.events[0];
      const nextEv = next.events[0];
      if (
        nextEv?.kind === "plugin_trigger" &&
        (prevEv?.kind !== "plugin_trigger" ||
          prevEv.pluginInstallationId !== nextEv.pluginInstallationId ||
          prevEv.triggerName !== nextEv.triggerName)
      ) {
        if (!draftNodeIds.has(nodeId)) {
          const nextDrafts = new Set(draftNodeIds);
          nextDrafts.add(nodeId);
          draftNodeIds = nextDrafts;
        }
      }
    }
  }

  function handleInspectorClose(opts?: { restoreFocus?: boolean }): void {
    const prevId = selectedNodeId;
    selectedNodeId = null;
    if (opts?.restoreFocus !== false && prevId && displayGraph.nodes[prevId]) {
      void tick().then(() => canvasRef?.focusNode(prevId, { pan: false }));
    }
  }

  function handleInspectorReturnFocus(nodeId: string): void {
    if (
      displayGraph.nodes[nodeId] &&
      canvasRef?.focusNode(nodeId, { pan: false })
    ) {
      return;
    }
    handleInspectorClose({ restoreFocus: false });
  }

  function focusNodeAcrossScopes(
    tid: string,
    opts?: {
      focusCard?: boolean;
      selectNode?: boolean;
      centerSmooth?: boolean;
    },
  ): void {
    const ancestors = mapAncestorIds(graph, tid);
    const sameScope =
      ancestors.length === activeMapStack.length &&
      ancestors.every((id, idx) => activeMapStack[idx] === id);
    if (!sameScope) {
      activeMapStack = ancestors;
      syncRouteMapStack(ancestors, true);
    }
    if (opts?.selectNode !== false) {
      selectedNodeId = tid;
    }
    void tick().then(() => {
      if (opts?.focusCard === false) {
        canvasRef?.revealNode(
          tid,
          opts.centerSmooth ? { center: true, smooth: true } : undefined,
        );
      } else {
        canvasRef?.focusNode(tid);
      }
    });
  }
  async function focusFirstIssue(
    problems: readonly FlowProblem[],
    ruleMap: typeof compiled.ruleNodeMap,
    fnMap: typeof compiled.functionNodeMap,
    missingName: boolean,
  ): Promise<void> {
    const anchored = problems.find((p) => {
      const tid = resolveProblemNodeId(graph, p, ruleMap, fnMap);
      return tid !== "" && Boolean(graph.nodes[tid]);
    });
    if (anchored) {
      const tid = resolveProblemNodeId(graph, anchored, ruleMap, fnMap);
      pinnedProblem = anchored;
      focusNodeAcrossScopes(tid);
      await tick();
      return;
    }
    if (missingName) {
      await tick();
      nameInput?.focus();
      return;
    }
    if (problems.length > 0) {
      pinnedProblem = problems[0] ?? null;
      const msg = problems[0]?.message;
      if (msg) announceStatus(msg);
    }
  }

  function setTemporarySaveFeedback(
    state: "saved" | "error",
    durationMs: number,
    signature: string,
  ): void {
    saveFeedback = state;
    saveFeedbackSignature = signature;
    if (saveFeedbackTimer) clearTimeout(saveFeedbackTimer);
    saveFeedbackTimer = setTimeout(() => {
      saveFeedbackTimer = null;
      saveFeedbackSignature = null;
      if (saveFeedback === state) saveFeedback = "idle";
    }, durationMs);
  }
  $effect(() => {
    const sig = currentSignature;
    untrack(() => {
      if (saveFeedback === "idle" || saveFeedbackSignature === null) return;
      if (sig !== saveFeedbackSignature) {
        saveFeedback = "idle";
        saveFeedbackSignature = null;
        if (saveFeedbackTimer) {
          clearTimeout(saveFeedbackTimer);
          saveFeedbackTimer = null;
        }
      }
    });
  });

  async function submit(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    if (!canEdit) return;
    draggingNodeActive = false;
    triedSave = true;
    commitDraftName();
    const graphSnapshot: FlowGraph =
      graph.name === draftName ? graph : { ...graph, name: draftName };
    const {
      draft: snapshot,
      ruleNodeMap: snapshotMap,
      functionNodeMap: snapshotFnMap,
    } = compileFlowWithMap(graphSnapshot, baseValues, catalog);
    const snapshotProblems = mergeUniqueProblems(
      graphSnapshot,
      snapshotMap,
      snapshotFnMap,
      graphProblems(graphSnapshot, baseValues, catalog),
      analyze(snapshot).problems,
    );
    const snapshotSig = namedSignature(
      snapshot.name,
      draftSemanticSignature({ ...snapshot, name: analysisName }),
      flowPositionsSignature(graphSnapshot),
    );
    if (
      snapshot.name.trim() !== "" &&
      snapshotProblems.length === 0 &&
      onsave(snapshot)
    ) {
      triedSave = false;
      draftNodeIds = new Set();
      baselineSignature = snapshotSig;
      userMutated = false;
      isRestored = false;
      hasReportedDirty = false;
      onchange?.(null);
      setTemporarySaveFeedback("saved", SAVE_FEEDBACK_MS, snapshotSig);
      announceStatus("Automation saved");
      return;
    }
    const issueCount =
      snapshotProblems.length + (snapshot.name.trim() === "" ? 1 : 0);
    if (issueCount > 0) {
      if (saveFeedbackTimer) {
        clearTimeout(saveFeedbackTimer);
        saveFeedbackTimer = null;
      }
      saveFeedback = "error";
      saveFeedbackSignature = null;
    } else {
      setTemporarySaveFeedback("error", SAVE_FEEDBACK_MS, snapshotSig);
    }
    announceStatus(
      issueCount === 0
        ? "Could not save this automation"
        : issueCount === 1
          ? "1 issue keeps this automation from being saved"
          : `${issueCount} issues keep this automation from being saved`,
    );
    await focusFirstIssue(
      snapshotProblems,
      snapshotMap,
      snapshotFnMap,
      snapshot.name.trim() === "",
    );
  }

  function handleNameKeyDown(event: KeyboardEvent): void {
    if (event.key !== "Enter") return;
    event.preventDefault();
    if (event.isComposing || event.keyCode === 229) return;
    commitDraftName();
    if (event.currentTarget instanceof HTMLInputElement) {
      event.currentTarget.blur();
    }
  }

  function handleFormKeyDown(event: KeyboardEvent): void {
    if (event.key !== "Enter" || event.defaultPrevented) return;
    if (event.isComposing || event.keyCode === 229) return;
    if (
      event.target instanceof HTMLInputElement &&
      event.target.type !== "submit" &&
      event.target.type !== "button"
    ) {
      event.preventDefault();
    }
  }

  const missingNameError = $derived(triedSave && draftName.trim() === "");
  const activeSaveProblems = $derived(triedSave ? displayedProblems : []);
  const totalSaveIssues = $derived(
    activeSaveProblems.length + (draftName.trim() === "" ? 1 : 0),
  );
  const isCleanSave = $derived(
    !creating && !isDirty && saveFeedback === "idle",
  );
  $effect(() => {
    if (
      saveFeedback === "error" &&
      triedSave &&
      saveFeedbackSignature === null &&
      totalSaveIssues === 0
    ) {
      saveFeedback = "idle";
    }
  });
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
  <h1
    id={resolvedTitleId}
    tabindex="-1"
    class="flow-sr-heading"
    bind:this={headingEl}
  >
    {#if creating}
      New automation
    {:else}
      {draftName.trim() || "Unnamed automation"}
    {/if}
    {#if pageTitle}
      — {pageTitle}
    {/if}
  </h1>

    <header class="flow-topbar">
    <div class="flow-topbar-primary">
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
          aria-invalid={missingNameError ? "true" : "false"}
          aria-describedby={missingNameError ? `${uid}-name-error` : undefined}
          bind:this={nameInput}
          bind:value={draftName}
          oninput={() => {
            userMutated = true;
          }}
          onblur={commitDraftName}
          onkeydown={handleNameKeyDown}
        />
        {#if missingNameError}
          <span id={`${uid}-name-error`} class="flow-name-error">
            Give it a name
          </span>
        {/if}
      </div>

      <div class="flow-topbar-actions">
        {#if collaborators.length > 0}
          <div class="flow-presence">
            <PresenceAvatars
              users={collaborators}
              onpick={handlePickCollaborator}
              picked={collaborators.find((p) => memberKey(p) === following)
                ?.clientId ?? null}
              pickLabel={(user, isPicked) => {
                if (isPicked) return `Stop following ${user.name}`;
                const key = memberKey(user);
                const hasView = remoteViews.some((v) => memberKey(v) === key);
                return hasView
                  ? `Follow ${user.name}`
                  : `${user.name} is viewing this automation`;
              }}
            />
          </div>
        {/if}

        {#if isDirty}
          <span class="flow-pill flow-pill-unsaved">
            <span class="flow-unsaved-dot" aria-hidden="true"></span>
            <span>Unsaved changes</span>
          </span>
        {/if}

        <button type="button" class="secondary small" onclick={handleCancel}>
          <span>{canEdit ? "Cancel" : "Back to the list"}</span>
        </button>

        {#if canEdit}
          <button
            type="submit"
            class="small flow-save-btn"
            class:clean={isCleanSave}
            class:saved={saveFeedback === "saved"}
            class:save-error={saveFeedback === "error"}
            data-save-state={saveFeedback}
            data-clean={isCleanSave ? "true" : undefined}
            data-flow-save=""
            aria-label="Save automation"
            bind:this={saveBtnEl}
            style:width={saveBtnWidth !== null
              ? `${saveBtnWidth}px`
              : undefined}
          >
            <span class="flow-save-btn-state" bind:this={saveLabelEl}>
              <span class="flow-save-btn-content">
                {#if saveFeedback === "saved"}
                  <Icon name="check" size={13} />
                  <span>Saved</span>
                {:else if saveFeedback === "error"}
                  <Icon name="alert-circle" size={13} />
                  <span>
                    {totalSaveIssues === 0
                      ? "Could not save"
                      : totalSaveIssues === 1
                        ? "Fix 1 issue"
                        : `Fix ${totalSaveIssues} issues`}
                  </span>
                {:else}
                  <span>Save</span>
                {/if}
              </span>
            </span>
          </button>
        {/if}
      </div>
    </div>

    <div class="flow-topbar-secondary">
      <div class="flow-topbar-meta">
        <label class="automation-check">
          <input
            type="checkbox"
            class="property-boolean"
            disabled={!canEdit}
            checked={graphEnabled}
            onchange={(event) =>
              actions.handleToggleEnabled(event.currentTarget.checked)}
          />
          <span>Enabled</span>
        </label>

        <div class="flow-concurrency-control">
          <Select
            id={`${uid}-concurrency`}
            ariaLabel="Parallelism"
            disabled={!canEdit}
            value={graphConcurrency}
            options={[
              { value: "single", label: "Limit to 1 at a time" },
              { value: "parallel", label: "Allow parallel" },
              { value: "abort_previous", label: "Abort previous" },
            ]}
            onchange={(value) =>
              actions.handleSetConcurrency(value as ConcurrencyPolicy)}
          />
        </div>

        {#if displayGraph.mode === "formula"}
          <span class="flow-pill flow-pill-formula">
            <FlowIcon name="formula" size={12} />
            <span>Formula</span>
          </span>
        {/if}

        {#if canEdit && displayGraph.mode === "formula"}
          <button
            type="button"
            class="secondary small"
            onclick={actions.handleConvertFormula}
          >
            <span>Convert to Triggered Flow</span>
          </button>
        {/if}

        {#if report.analysis?.runs_offline}
          <span
            class="flow-pill flow-pill-offline"
            title="Runs locally on your device, even while offline."
          >
            <Icon name="check" size={12} />
            <span>Offline</span>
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
    </div>
  </header>

  {#if triedSave && displayedProblems.length > 0}
    {@const bannerProblems =
      mappedProblems.global.length > 0
        ? mappedProblems.global
        : displayedProblems.filter(
            (problem, index, list) =>
              list.findIndex((other) => other.message === problem.message) ===
              index,
          )}
    <div class="flow-validation-banner flow-global-issues" role="status">
      <ul class="flow-validation-list">
        {#each bannerProblems as problem (problem.message)}
          <li class="flow-global-issue-item">
            <Icon name="alert-circle" size={13} />
            <span>{problem.message}</span>
          </li>
        {/each}
      </ul>
    </div>
  {/if}

    <div class="flow-workspace" bind:this={workspaceEl}>
    <FlowCanvas
      bind:this={canvasRef}
      graph={displayGraph}
      flowName={draftName}
      {layout}
      values={inspectorValues}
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
      {expanded}
      ontoggleexpanded={() => (expanded = !expanded)}
      canUndo={history.canUndo}
      canRedo={history.canRedo}
      {isMacPlatform}
      {remotePointers}
      {remoteSelections}
      {remoteViews}
      {followed}
      {traceOverlay}
      {traceFocusedNodeId}
      onselect={(id) => {
        pinnedProblem = null;
        if (traceOverlay) {
          selectedNodeId = null;
          if (id) {
            const nodeSteps = traceOverlay.stepsByNodeId.get(id);
            if (nodeSteps && nodeSteps.length > 0) {
              selectedStepIndex = nodeSteps[0].index;
            }
          }
          return;
        }
        selectedNodeId = id;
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
      onmovenodestart={() => {
        draggingNodeActive = true;
        actions.handleMoveNodeStart();
      }}
      onmovenodeend={(nodeId) => {
        actions.handleMoveNodeEnd(nodeId);
        draggingNodeActive = false;
      }}
      onrenameport={actions.handleRenamePort}
      ontidy={actions.handleTidy}
      onundo={history.undo}
      onredo={history.redo}
      onpointer={handleCanvasPointer}
      onview={(view) => publishFlowView(automationId, view, activeScopeId)}
      onstopfollow={handleStopFollowing}
    />

    <FlowInspector
      bind:this={inspectorRef}
      getWorkspace={() => workspaceEl}
      getViewport={() => canvasRef?.getViewport() ?? null}
      {layout}
      node={traceOverlay ? null : selectedNode}
      graph={displayGraph}
      values={inspectorValues}
      {catalog}
      problems={selectedNode
        ? (mappedProblems.byNode[selectedNode.id] ?? [])
        : []}
      onhoverproblem={(p) => (hoveredProblem = p)}
      {canEdit}
      {preview}
      onupdate={handleInspectorUpdateNode}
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
      onsplittrigger={actions.handleSplitTrigger}
      onselectnode={(id) => focusNodeAcrossScopes(id)}
      onconvertformula={displayGraph.mode === "formula"
        ? actions.handleConvertFormula
        : undefined}
      onreturnfocus={handleInspectorReturnFocus}
      onclose={handleInspectorClose}
    />
  </div>

    <div class="flow-bottom-dock flow-drawer" class:expanded={dockOpen}>
    {#if dockOpen}
      <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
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
      <div class="flow-dock-tabs">
        <button
          type="button"
          class="flow-dock-tab"
          class:has-exit={Boolean(selectedTrace)}
          data-dock-tab="runs"
          aria-expanded={dockOpen ? "true" : "false"}
          aria-controls={`${uid}-runs-body`}
          onclick={toggleRunsDock}
        >
          <span class="flow-dock-tab-label">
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
          </span>
          <Icon name="chevron-down" size={12} class="flow-dock-chevron" />
        </button>
      </div>

      {#if selectedTrace}
        <div class="flow-dock-header-actions">
          <button
            type="button"
            class="flow-dock-exit-btn"
            title="Exit trace and minimize panel"
            onclick={clearSelectedTrace}
          >
            <Icon name="close" size={11} />
            <span>Exit trace</span>
          </button>
        </div>
      {/if}
    </div>

    <div
      class="flow-dock-collapse"
      class:expanded={dockOpen}
      aria-hidden={dockOpen ? undefined : "true"}
      inert={!dockOpen}
    >
      <div class="flow-dock-collapse-inner">
        <div class="flow-dock-body" style:height={`${dockHeight}px`}>
          <FlowTracePanel
            id={`${uid}-runs-body`}
            {traces}
            {selectedRunId}
            {selectedStepIndex}
            overlay={traceOverlay}
            {graphNodeIds}
            graph={displayGraph}
            values={baseValues}
            {catalog}
            {now}
            onselectrun={selectTraceRun}
            onselectstep={handleSelectTraceStep}
          />
        </div>
      </div>
    </div>
  </div>
</form>
