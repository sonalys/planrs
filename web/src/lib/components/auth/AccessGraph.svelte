<script lang="ts">
  import { onMount, tick } from "svelte";
  import Chip from "@/lib/components/common/Chip.svelte";
  import Icon from "@/lib/components/common/Icon.svelte";
  import ZoomControl from "@/lib/components/common/ZoomControl.svelte";
  import {
    type Point,
    stepZoom,
    toCanvasPoint,
    type Viewport,
    zoomAt,
  } from "@/lib/models/canvas/canvas";
  import type { UserId } from "@/lib/models/ids";
  import type {
    GroupSummary,
    InheritedAccess,
    UserDirectoryEntry,
  } from "@/lib/models/types";
  import {
    type AccessGraphAncestor,
    type AccessGraphEdge,
    type AccessGraphScopeNode,
    type AccessGraphSubjectNode,
    accessLevelLabel,
    buildAccessGraph,
  } from "@/lib/models/workspace/accessGraph";
  import { AccessGraphCanvasEngine } from "./accessGraphCanvasEngine";
  import {
    type AccessGraphHitResult,
    type AccessGraphNodeVisual,
    computeAccessGraphLayout,
    findAccessGraphSpatialNeighbor,
  } from "./accessGraphLayout";

  interface Props {
    target: {
      kind: "document" | "folder";
      id: string;
      label: string;
    };
    ancestors: readonly AccessGraphAncestor[];
    users: readonly UserDirectoryEntry[];
    groups: readonly GroupSummary[];
    relations: Readonly<Record<string, string>>;
    ownerId: UserId | null;
    currentUserId?: UserId | null;
    inherited: readonly InheritedAccess[];
    dirty?: boolean;
  }

  let {
    target,
    ancestors,
    users,
    groups,
    relations,
    ownerId,
    currentUserId = null,
    inherited,
    dirty = false,
  }: Props = $props();

  const MIN_FIT_ZOOM = 0.35;
  const MAX_FIT_ZOOM = 1.75;
  const DRAG_THRESHOLD_PX = 4;

  let searchQuery = $state("");
  let expanded = $state(false);
  let hoveredNodeId = $state<string | null>(null);
  let pinnedNodeId = $state<string | null>(null);
  let viewportEl = $state<HTMLDivElement | null>(null);
  let canvasEl = $state<HTMLCanvasElement | null>(null);
  let engine = $state.raw<AccessGraphCanvasEngine | null>(null);
  let viewport = $state<Viewport>({ x: 36, y: 28, zoom: 1 });
  let dragging = $state(false);
  let cursorStyle = $state<"grab" | "pointer">("grab");
  let hasUserMovedCamera = false;
  let lastFittedSignature = "";
  let lastEmptyClickAt = 0;

  const activePointers = new Map<number, { x: number; y: number }>();
  let panState: {
    pointerId: number;
    startX: number;
    startY: number;
    originX: number;
    originY: number;
    moved: boolean;
    downHit: AccessGraphHitResult;
  } | null = null;
  let pinchState: {
    startDistance: number;
    originZoom: number;
    worldAnchorX: number;
    worldAnchorY: number;
  } | null = null;

  const graph = $derived(
    buildAccessGraph({
      target,
      ancestors,
      users,
      groups,
      relations,
      ownerId,
      currentUserId,
      inherited,
    }),
  );

  const normalizedQuery = $derived(searchQuery.trim().toLowerCase());

  const visibleSubjects = $derived.by<AccessGraphSubjectNode[]>(() => {
    if (normalizedQuery === "") return graph.subjects;
    return graph.subjects.filter((subject) => {
      if (subject.label.toLowerCase().includes(normalizedQuery)) return true;
      if (subject.subtitle.toLowerCase().includes(normalizedQuery)) return true;
      if (subject.summary.toLowerCase().includes(normalizedQuery)) return true;
      if (subject.groupName?.toLowerCase().includes(normalizedQuery)) {
        return true;
      }
      if (
        subject.memberNames.some((name) =>
          name.toLowerCase().includes(normalizedQuery),
        )
      ) {
        return true;
      }
      if (
        subject.representedNames.some((name) =>
          name.toLowerCase().includes(normalizedQuery),
        )
      ) {
        return true;
      }
      if (
        subject.kind === "public" &&
        ("public".includes(normalizedQuery) ||
          "link".includes(normalizedQuery) ||
          "anyone".includes(normalizedQuery))
      ) {
        return true;
      }
      if (
        subject.paths.some(
          (path) =>
            path.scopeLabel.toLowerCase().includes(normalizedQuery) ||
            path.relationLabel.toLowerCase().includes(normalizedQuery),
        )
      ) {
        return true;
      }
      if (
        accessLevelLabel(subject.effectiveLevel, target.kind)
          .toLowerCase()
          .includes(normalizedQuery)
      ) {
        return true;
      }
      return false;
    });
  });

  const visibleSubjectIds = $derived(
    new Set(visibleSubjects.map((subject) => subject.id)),
  );

  const visibleScopes = $derived<AccessGraphScopeNode[]>(
    graph.scopes.filter(
      (scope) =>
        scope.isTarget ||
        graph.edges.some(
          (edge) =>
            edge.scopeId === scope.id && visibleSubjectIds.has(edge.subjectId),
        ),
    ),
  );

  const visibleNodeIds = $derived.by(() => {
    const ids = new Set<string>();
    for (const item of visibleSubjects) ids.add(item.id);
    for (const item of visibleScopes) ids.add(item.id);
    return ids;
  });

  const visibleEdges = $derived<AccessGraphEdge[]>(
    graph.edges.filter(
      (edge) => visibleNodeIds.has(edge.from) && visibleNodeIds.has(edge.to),
    ),
  );

  const worldLayout = $derived.by(() => {
    const eng = engine;
    return computeAccessGraphLayout({
      targetKind: target.kind,
      targetLabel: target.label,
      subjects: visibleSubjects,
      scopes: visibleScopes,
      edges: visibleEdges,
      measureLabelWidth: eng
        ? (label) => eng.measureHubLabelWidth(label)
        : undefined,
    });
  });

  const activePinnedAnnouncement = $derived.by(() => {
    if (!pinnedNodeId) return "";
    const node = worldLayout.nodeById.get(pinnedNodeId);
    if (node) return `${node.title}, ${node.subtitle}`;
    const hub = worldLayout.hubById.get(pinnedNodeId);
    if (hub) return `${hub.relationLabel} on ${hub.scopeLabel}`;
    return "";
  });

  function setViewportState(next: Viewport): void {
    viewport = next;
    engine?.setViewport(next);
  }

  function clientToWorld(clientX: number, clientY: number): Point {
    const rect = viewportEl?.getBoundingClientRect();
    if (!rect) return { x: 0, y: 0 };
    return toCanvasPoint(viewport, {
      x: clientX - rect.left,
      y: clientY - rect.top,
    });
  }

  function fitToView(): void {
    const el = viewportEl;
    const vw = el?.clientWidth ?? 0;
    const vh = el?.clientHeight ?? 0;
    if (vw <= 0 || vh <= 0) {
      setViewportState({ x: 36, y: 28, zoom: 1 });
      return;
    }
    const padX = 36;
    const padTop = 58;
    const padBottom = 58;
    const availW = Math.max(240, vw - padX * 2);
    const availH = Math.max(200, vh - padTop - padBottom);
    const scaleX = availW / Math.max(1, worldLayout.width);
    const scaleY = availH / Math.max(1, worldLayout.height);
    const zoom = Math.max(
      MIN_FIT_ZOOM,
      Math.min(MAX_FIT_ZOOM, Math.min(scaleX, scaleY)),
    );
    const x = Math.round((vw - worldLayout.width * zoom) / 2);
    const y = Math.round(padTop + (availH - worldLayout.height * zoom) / 2);
    setViewportState({ x, y, zoom });
  }

  function zoomByStep(direction: 1 | -1): void {
    hasUserMovedCamera = true;
    const el = viewportEl;
    const center = {
      x: (el?.clientWidth ?? 900) / 2,
      y: (el?.clientHeight ?? 520) / 2,
    };
    setViewportState(zoomAt(viewport, center, stepZoom(viewport.zoom, direction)));
  }

  function resetZoom(): void {
    hasUserMovedCamera = true;
    const el = viewportEl;
    const center = {
      x: (el?.clientWidth ?? 900) / 2,
      y: (el?.clientHeight ?? 520) / 2,
    };
    setViewportState(zoomAt(viewport, center, 1));
  }

  function handleFitClick(): void {
    hasUserMovedCamera = false;
    fitToView();
  }

  async function toggleExpanded(): Promise<void> {
    expanded = !expanded;
    await tick();
    syncCanvasSize();
    if (!hasUserMovedCamera) fitToView();
  }

  function isEditableTarget(targetNode: EventTarget | null): boolean {
    if (!(targetNode instanceof HTMLElement)) return false;
    return Boolean(
      targetNode.closest(
        'input, textarea, select, [contenteditable="true"], [role="combobox"]',
      ),
    );
  }

  function isHudTarget(eventTarget: EventTarget | null): boolean {
    return (
      eventTarget instanceof HTMLElement &&
      Boolean(
        eventTarget.closest(
          ".access-graph-hud, .access-graph-top-right, .access-graph-legend-island",
        ),
      )
    );
  }

  function ensureNodeVisible(node: AccessGraphNodeVisual): void {
    const el = viewportEl;
    if (!el) return;
    const vw = el.clientWidth;
    const vh = el.clientHeight;
    if (vw <= 0 || vh <= 0) return;
    const padX = 28;
    const padTop = 58;
    const padBottom = 60;
    const left = viewport.x + node.x * viewport.zoom;
    const right = viewport.x + (node.x + node.w) * viewport.zoom;
    const top = viewport.y + node.y * viewport.zoom;
    const bottom = viewport.y + (node.y + node.h) * viewport.zoom;
    const maxX = Math.max(padX, vw - padX);
    const maxY = Math.max(padTop, vh - padBottom);

    let dx = 0;
    if (right - left > maxX - padX || left < padX) {
      dx = padX - left;
    } else if (right > maxX) {
      dx = maxX - right;
    }
    let dy = 0;
    if (bottom - top > maxY - padTop || top < padTop) {
      dy = padTop - top;
    } else if (bottom > maxY) {
      dy = maxY - bottom;
    }
    if (dx !== 0 || dy !== 0) {
      hasUserMovedCamera = true;
      setViewportState({ ...viewport, x: viewport.x + dx, y: viewport.y + dy });
    }
  }

  function focusGraphNode(nodeId: string): void {
    pinnedNodeId = nodeId;
    hoveredNodeId = null;
    engine?.setFocusFast(null, nodeId);
    const node = worldLayout.nodeById.get(nodeId);
    if (node) ensureNodeVisible(node);
    viewportEl?.focus({ preventScroll: true });
  }

  function clearFocus(): void {
    pinnedNodeId = null;
    hoveredNodeId = null;
    cursorStyle = "grab";
    engine?.setFocusFast(null, null);
  }

  function handleWindowKeyDown(event: KeyboardEvent): void {
    if (event.defaultPrevented || event.isComposing) return;
    if (document.querySelector("dialog[open]")) return;

    if (event.key === "Escape") {
      const activeEl =
        document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null;
      const insideGraph = Boolean(activeEl && viewportEl?.contains(activeEl));
      if (pinnedNodeId !== null) {
        clearFocus();
        if (activeEl && activeEl === viewportEl) {
          activeEl.blur();
        }
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      if (insideGraph && activeEl && isEditableTarget(activeEl)) {
        activeEl.blur();
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      if (expanded) {
        if (insideGraph && activeEl) {
          activeEl.blur();
        }
        event.preventDefault();
        event.stopPropagation();
        void toggleExpanded();
        return;
      }
      if (activeEl && activeEl === viewportEl) {
        activeEl.blur();
        event.preventDefault();
        event.stopPropagation();
      }
      return;
    }

    if (event.altKey || isEditableTarget(event.target)) return;

    if (event.ctrlKey || event.metaKey) {
      if (event.key === "+" || event.key === "=") {
        event.preventDefault();
        zoomByStep(1);
      } else if (event.key === "-") {
        event.preventDefault();
        zoomByStep(-1);
      } else if (event.key === "0") {
        event.preventDefault();
        resetZoom();
      }
      return;
    }

    if (
      event.key === "ArrowRight" ||
      event.key === "ArrowLeft" ||
      event.key === "ArrowDown" ||
      event.key === "ArrowUp"
    ) {
      const currentId =
        pinnedNodeId && worldLayout.nodeById.has(pinnedNodeId)
          ? pinnedNodeId
          : null;
      if (!currentId) {
        const activeEl =
          document.activeElement instanceof HTMLElement
            ? document.activeElement
            : null;
        if (!activeEl || !viewportEl?.contains(activeEl)) return;
        const firstId = worldLayout.nodes[0]?.id;
        if (!firstId) return;
        event.preventDefault();
        focusGraphNode(firstId);
        return;
      }
      const next = findAccessGraphSpatialNeighbor(
        worldLayout,
        currentId,
        event.key,
      );
      if (!next) return;
      event.preventDefault();
      focusGraphNode(next);
      return;
    }

    const key = event.key.toLowerCase();
    if (key === "f") {
      event.preventDefault();
      handleFitClick();
      return;
    }
    if (event.key === "+" || event.key === "=") {
      event.preventDefault();
      zoomByStep(1);
      return;
    }
    if (event.key === "-") {
      event.preventDefault();
      zoomByStep(-1);
      return;
    }
    if (event.key === "0") {
      event.preventDefault();
      resetZoom();
    }
  }

  let measuredWidth = 0;
  let measuredHeight = 0;
  function syncCanvasSize(): void {
    const el = viewportEl;
    const eng = engine;
    if (!el || !eng) return;
    const rect = el.getBoundingClientRect();
    const width = rect.width || el.clientWidth;
    const height = rect.height || el.clientHeight;
    if (width <= 0 || height <= 0) return;
    const dpr =
      typeof window !== "undefined" && window.devicePixelRatio > 0
        ? window.devicePixelRatio
        : 1;
    const sizeChanged =
      Math.abs(width - measuredWidth) > 1 ||
      Math.abs(height - measuredHeight) > 1;
    measuredWidth = width;
    measuredHeight = height;
    eng.setSize(width, height, dpr);
    if (sizeChanged && !hasUserMovedCamera && !dragging) {
      fitToView();
    }
  }

  let lastTargetKey = "";
  onMount(() => {
    if (!viewportEl || !canvasEl) return;
    const inst = new AccessGraphCanvasEngine(canvasEl, viewportEl);
    engine = inst;

    lastTargetKey = `${target.kind}:${target.id}`;
    lastFittedSignature = `${lastTargetKey}:${worldLayout.width}x${worldLayout.height}`;
    syncCanvasSize();
    fitToView();
    inst.setScene({
      layout: worldLayout,
      hoveredId: hoveredNodeId,
      pinnedId: pinnedNodeId,
      expanded,
    });

    const handleVisibilityChange = () => {
      inst.setPaused(typeof document !== "undefined" && document.hidden);
    };
    const handleThemeChange = () => {
      inst.refreshTheme();
    };

    const resizeObserver =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(syncCanvasSize)
        : null;
    resizeObserver?.observe(viewportEl);

    const intersectionObserver =
      typeof IntersectionObserver !== "undefined"
        ? new IntersectionObserver((entries) => {
            const entry = entries[entries.length - 1];
            if (entry) inst.setPaused(!entry.isIntersecting);
          })
        : null;
    intersectionObserver?.observe(viewportEl);

    const mq =
      typeof window !== "undefined" && typeof window.matchMedia === "function"
        ? window.matchMedia("(prefers-color-scheme: dark)")
        : null;
    mq?.addEventListener("change", handleThemeChange);

    const headObserver =
      typeof MutationObserver !== "undefined" && typeof document !== "undefined"
        ? new MutationObserver(handleThemeChange)
        : null;
    if (headObserver && typeof document !== "undefined") {
      headObserver.observe(document.head, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["content"],
      });
      headObserver.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["style", "class", "data-theme"],
      });
    }

    window.addEventListener("keydown", handleWindowKeyDown);
    window.addEventListener("resize", syncCanvasSize);
    document.addEventListener("visibilitychange", handleVisibilityChange);

    return () => {
      resizeObserver?.disconnect();
      intersectionObserver?.disconnect();
      headObserver?.disconnect();
      mq?.removeEventListener("change", handleThemeChange);
      window.removeEventListener("keydown", handleWindowKeyDown);
      window.removeEventListener("resize", syncCanvasSize);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      inst.destroy();
      engine = null;
    };
  });

  $effect(() => {
    const targetKey = `${target.kind}:${target.id}`;
    if (targetKey !== lastTargetKey) {
      lastTargetKey = targetKey;
      hasUserMovedCamera = false;
    }
    const sig = `${targetKey}:${worldLayout.width}x${worldLayout.height}`;
    if (!hasUserMovedCamera && sig !== lastFittedSignature) {
      lastFittedSignature = sig;
      fitToView();
    }
  });

  $effect(() => {
    if (!engine) return;
    engine.setScene({
      layout: worldLayout,
      hoveredId: hoveredNodeId,
      pinnedId: pinnedNodeId,
      expanded,
    });
  });

  function handlePointerDown(event: PointerEvent): void {
    if (isHudTarget(event.target)) return;
    if (
      event.pointerType === "mouse" &&
      event.button !== 0 &&
      event.button !== 1
    ) {
      return;
    }
    const el = viewportEl;
    if (!el) return;
    activePointers.set(event.pointerId, { x: event.clientX, y: event.clientY });

    if (activePointers.size === 2) {
      const pts = [...activePointers.values()];
      const rect = el.getBoundingClientRect();
      const midX = (pts[0].x + pts[1].x) / 2 - rect.left;
      const midY = (pts[0].y + pts[1].y) / 2 - rect.top;
      pinchState = {
        startDistance: Math.max(
          1,
          Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y),
        ),
        originZoom: viewport.zoom,
        worldAnchorX: (midX - viewport.x) / viewport.zoom,
        worldAnchorY: (midY - viewport.y) / viewport.zoom,
      };
      panState = null;
      dragging = true;
      return;
    }

    if (activePointers.size === 1) {
      const downHit =
        event.button === 0 && engine
          ? engine.hitTest(clientToWorld(event.clientX, event.clientY))
          : ({ kind: "empty" } as const);
      panState = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        originX: viewport.x,
        originY: viewport.y,
        moved: false,
        downHit,
      };
      try {
        el.setPointerCapture(event.pointerId);
      } catch {}
    }
  }

  function handlePointerMove(event: PointerEvent): void {
    if (activePointers.has(event.pointerId)) {
      activePointers.set(event.pointerId, {
        x: event.clientX,
        y: event.clientY,
      });

      if (pinchState && activePointers.size === 2 && viewportEl) {
        const pts = [...activePointers.values()];
        const rect = viewportEl.getBoundingClientRect();
        const midX = (pts[0].x + pts[1].x) / 2 - rect.left;
        const midY = (pts[0].y + pts[1].y) / 2 - rect.top;
        const dist = Math.max(
          1,
          Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y),
        );
        const nextZoom = Math.max(
          0.25,
          Math.min(
            2.5,
            (pinchState.originZoom * dist) / pinchState.startDistance,
          ),
        );
        hasUserMovedCamera = true;
        setViewportState({
          zoom: nextZoom,
          x: midX - pinchState.worldAnchorX * nextZoom,
          y: midY - pinchState.worldAnchorY * nextZoom,
        });
        return;
      }

      if (panState && panState.pointerId === event.pointerId) {
        const dx = event.clientX - panState.startX;
        const dy = event.clientY - panState.startY;
        if (!panState.moved) {
          if (Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) return;
          panState.moved = true;
          dragging = true;
          hoveredNodeId = null;
          engine?.setFocusFast(null, pinnedNodeId);
        }
        hasUserMovedCamera = true;
        setViewportState({
          ...viewport,
          x: panState.originX + dx,
          y: panState.originY + dy,
        });
        return;
      }
    }

    if (dragging || event.pointerType === "touch" || !engine) return;
    if (isHudTarget(event.target)) {
      if (hoveredNodeId !== null) {
        hoveredNodeId = null;
        cursorStyle = "grab";
        engine.setFocusFast(null, pinnedNodeId);
      }
      return;
    }

    const hit = engine.hitTest(clientToWorld(event.clientX, event.clientY));
    const nextHover = hit.kind === "empty" ? null : hit.id;
    cursorStyle = nextHover ? "pointer" : "grab";
    if (nextHover !== hoveredNodeId) {
      hoveredNodeId = nextHover;
      engine.setFocusFast(nextHover, pinnedNodeId);
    }
  }

  function handlePointerUp(event: PointerEvent): void {
    activePointers.delete(event.pointerId);
    if (pinchState && activePointers.size < 2) {
      pinchState = null;
    }

    const finishedPan =
      panState && panState.pointerId === event.pointerId ? panState : null;
    if (finishedPan) {
      panState = null;
    }

    if (activePointers.size === 0) {
      dragging = false;
    }

    if (viewportEl?.hasPointerCapture?.(event.pointerId)) {
      try {
        viewportEl.releasePointerCapture(event.pointerId);
      } catch {}
    }

    if (
      finishedPan &&
      !finishedPan.moved &&
      event.type === "pointerup" &&
      event.button === 0 &&
      !isHudTarget(event.target)
    ) {
      const hit =
        engine?.hitTest(clientToWorld(event.clientX, event.clientY)) ??
        finishedPan.downHit;
      if (hit.kind === "node" || hit.kind === "hub") {
        lastEmptyClickAt = 0;
        const nextPin = pinnedNodeId === hit.id ? null : hit.id;
        pinnedNodeId = nextPin;
        engine?.setFocusFast(hoveredNodeId, nextPin);
        if (nextPin) {
          viewportEl?.focus({ preventScroll: true });
        }
      } else {
        const now = performance.now();
        if (now - lastEmptyClickAt < 320) {
          lastEmptyClickAt = 0;
          handleFitClick();
        } else {
          lastEmptyClickAt = now;
          pinnedNodeId = null;
          engine?.setFocusFast(hoveredNodeId, null);
        }
      }
    }
  }

  function handlePointerLeave(): void {
    if (hoveredNodeId !== null) {
      hoveredNodeId = null;
      cursorStyle = "grab";
      engine?.setFocusFast(null, pinnedNodeId);
    }
  }

  function wheelGesture(node: HTMLElement) {
    const listener = (event: WheelEvent) => {
      if (isHudTarget(event.target)) return;
      event.preventDefault();
      const scale =
        event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 100 : 1;
      const dx = event.deltaX * scale;
      const dy = event.deltaY * scale;
      if (event.ctrlKey || event.metaKey) {
        const rect = node.getBoundingClientRect();
        const screen = {
          x: event.clientX - rect.left,
          y: event.clientY - rect.top,
        };
        const factor = Math.exp(-dy * 0.0018);
        hasUserMovedCamera = true;
        setViewportState(zoomAt(viewport, screen, viewport.zoom * factor));
      } else {
        const panX = event.shiftKey && dx === 0 ? dy : dx;
        const panY = event.shiftKey && dx === 0 ? 0 : dy;
        hasUserMovedCamera = true;
        setViewportState({
          ...viewport,
          x: viewport.x - panX,
          y: viewport.y - panY,
        });
      }
    };
    node.addEventListener("wheel", listener, { passive: false });
    return {
      destroy: () => node.removeEventListener("wheel", listener),
    };
  }
</script>

<section class="access-graph" aria-label="Authorization graph">
  <div
    bind:this={viewportEl}
    class="access-graph-viewport"
    class:dragging
    class:expanded
    role="grid"
    tabindex="0"
    aria-label="Authorization graph canvas"
    style:cursor={dragging ? "grabbing" : cursorStyle}
    use:wheelGesture
    onpointerdown={handlePointerDown}
    onpointermove={handlePointerMove}
    onpointerup={handlePointerUp}
    onpointercancel={handlePointerUp}
    onpointerleave={handlePointerLeave}
  >
    <canvas
      class="access-graph-canvas"
      bind:this={canvasEl}
      aria-hidden="true"
    ></canvas>

    <div class="visually-hidden" aria-live="polite">
      {activePinnedAnnouncement}
    </div>

    <div class="access-graph-top-right">
      <div class="access-graph-search">
        <Icon name="search" size={13} />
        <input
          type="search"
          bind:value={searchQuery}
          placeholder="Filter people, groups, resources…"
          aria-label="Filter authorization graph"
        />
      </div>
      <button
        type="button"
        class="access-graph-expand"
        aria-label={expanded
          ? "Exit full screen"
          : "Expand graph to full screen"}
        title={expanded ? "Exit full screen (Esc)" : "Full screen"}
        aria-pressed={expanded}
        onclick={() => void toggleExpanded()}
      >
        <Icon name={expanded ? "collapse" : "expand"} />
      </button>
    </div>

    <div class="access-graph-legend-island" aria-label="Graph legend">
      <span class="access-graph-legend-item" data-kind="edit">
        <span class="access-graph-legend-line"></span>
        Owner / Edit
      </span>
      <span class="access-graph-legend-item" data-kind="view">
        <span class="access-graph-legend-line"></span>
        View
      </span>
      <span class="access-graph-legend-item" data-kind="blocked">
        <span class="access-graph-legend-line"></span>
        Restricted
      </span>
      {#if dirty}
        <Chip tone="accent" size="sm">Unsaved preview</Chip>
      {/if}
    </div>

    <div class="access-graph-hud" role="group" aria-label="Canvas controls">
      <ZoomControl
        variant="inline"
        zoom={viewport.zoom}
        resetAriaLabel="Reset zoom to 100%"
        resetTitle="Reset zoom to 100%"
        onzoomstep={zoomByStep}
        onresetzoom={resetZoom}
      />
      <span class="access-graph-hud-sep" aria-hidden="true"></span>
      <button
        type="button"
        class="access-graph-fit-btn has-key"
        aria-label="Fit graph to view"
        aria-keyshortcuts="f"
        title="Fit to view"
        onclick={handleFitClick}
      >
        <Icon name="fit" size={15} />
        <span class="access-graph-fit-label">Fit</span>
        <span class="access-graph-fit-key" aria-hidden="true">F</span>
      </button>
    </div>
  </div>
</section>
