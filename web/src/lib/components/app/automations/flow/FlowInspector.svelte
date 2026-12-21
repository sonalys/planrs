<script lang="ts">
  import { onMount, tick, untrack } from "svelte";
  import type { PluginCatalog } from "@/lib/api/plugins";
  import type { ExpressionValues } from "@/lib/models/automations/expressionValues";
  import Icon from "@/lib/components/common/Icon.svelte";
  import type {
    AutomationProblem,
    DslType,
    SchedulePreview,
    ScheduleTrigger,
  } from "@/lib/models/automations/automations";
  import {
    availableDataPills,
    canMoveActionNode,
    canOpenMapList,
    compactTypeLabel,
    edgeSourceSlot,
    type FlowGraph,
    type FlowNode,
    flowTypeLabel,
    getFlowEdgeIndex,
    incomingBoolEdges,
    incomingDataEdge,
    isControlFlowEdge,
    isLoopContainerNode,
    isReferenceWriteGate,
    isSharedTriggerBranch,
    type LogicGateOp,
    loopContainerItemName,
    loopItemFieldOutputs,
    mapInputFieldOutputs,
    mapListDefaultLabel,
    pluginDisplayName,
    referenceWriteActionKind,
    resolveLoopItemType,
    resolveMapInputType,
    resolveMapListOutputType,
    resolvePortOutputType,
    resolveSlotValueType,
    slotShortSummary,
    type TriggerNode,
    transformDefaultLabel,
    triggerScopeOf,
    upstreamTriggerIds,
    type ValueRef,
    valueSourceDisplayLabel,
  } from "@/lib/models/automations/flowGraph";
  import type { FlowLayout } from "@/lib/models/automations/flowLayout";
  import type { Viewport } from "@/lib/models/canvas/canvas";
  import ActionNodeForm from "./ActionNodeForm.svelte";
  import ConditionNodeForm from "./ConditionNodeForm.svelte";
  import FlowIcon, { type FlowIconName } from "./FlowIcon.svelte";
  import FlowRefText from "./FlowRefText.svelte";
  import LogicGateNodeForm from "./LogicGateNodeForm.svelte";
  import TransformNodeForm from "./TransformNodeForm.svelte";
  import TriggerNodeForm from "./TriggerNodeForm.svelte";
  import ValueSourceNodeForm from "./ValueSourceNodeForm.svelte";
  import WiredPortField from "./WiredPortField.svelte";

  interface Props {
    getWorkspace?: () => HTMLElement | null;
    getViewport?: () => Viewport | null;
    layout?: FlowLayout;
    node: FlowNode | null;
    graph: FlowGraph;
    values: ExpressionValues;
    catalog: PluginCatalog | null;
    problems: readonly AutomationProblem[];
    onhoverproblem?: (problem: AutomationProblem | null) => void;
    canEdit: boolean;
    preview?: (
      trigger: ScheduleTrigger,
    ) => SchedulePreview | Promise<SchedulePreview>;
    onupdate: (nodeId: string, updater: (node: FlowNode) => FlowNode) => void;
    onremove: (nodeId: string) => void;
    onmoveaction: (nodeId: string, direction: -1 | 1) => void;
    onrebindvalue: (nodeId: string, ref: ValueRef) => void;
    onsetgateop: (nodeId: string, op: LogicGateOp) => void;
    onopenmap?: (mapNodeId: string) => void;
    onclosemap?: () => void;
    onrenamepassinput?: (
      mapNodeId: string,
      passInputId: string,
      name: string,
    ) => void;
    onremovepassinput?: (mapNodeId: string, passInputId: string) => void;
    onflipfilterend?: (
      endNodeId: string,
      targetPort: "keep" | "discard",
    ) => void;
    onrequestvalue?: (
      targetNodeId: string,
      targetPortId: string,
      anchor?: HTMLElement,
    ) => void;
    ondisconnectedge: (edgeId: string) => void;
    onaddconditiontogate: (gateNodeId: string) => void;
    onsplittrigger: (triggerNodeId: string) => void;
    onselectnode: (nodeId: string) => void;
    onconvertformula?: () => void;

    onreturnfocus?: (nodeId: string) => void;
    onclose: (opts?: { restoreFocus?: boolean }) => void;
  }

  let {
    getWorkspace,
    getViewport,
    layout,
    node,
    graph,
    values,
    catalog,
    problems,
    onhoverproblem,
    canEdit,
    preview,
    onupdate,
    onremove,
    onmoveaction,
    onrebindvalue,
    onsetgateop,
    onopenmap,
    onclosemap,
    onrenamepassinput,
    onremovepassinput,
    onflipfilterend,
    onrequestvalue,
    ondisconnectedge,
    onaddconditiontogate,
    onsplittrigger,
    onselectnode,
    onconvertformula,
    onreturnfocus,
    onclose,
  }: Props = $props();

  const uid = $props.id();

  let narrowViewport = $state(false);
  let asideEl = $state<HTMLElement | null>(null);
  let bodyEl = $state<HTMLDivElement | null>(null);
  let floatingLeft = $state<number | null>(null);
  let floatingTop = $state<number | null>(null);

  const FOCUSABLE_SELECTOR =
    'a[href], input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [contenteditable="true"], button:not([disabled]):not([aria-disabled="true"]), [tabindex]:not([tabindex="-1"]):not([disabled])';
  const TABBABLE_SELECTOR =
    'a[href], input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [contenteditable="true"], button:not([disabled]), [tabindex]:not([tabindex="-1"]):not([disabled])';

  function isVisibleFocusable(el: HTMLElement): boolean {
    if (el.closest("[hidden], [inert]")) return false;
    if (el.hasAttribute("disabled") || el.matches(":disabled")) return false;
    if (el.getAttribute("aria-hidden") === "true") return false;
    if (el.getAttribute("tabindex") === "-1") return false;
    return true;
  }

  function isPopoverElementOpen(el: Element): boolean {
    if (!el.hasAttribute("popover")) return true;
    const nativePopover =
      typeof HTMLElement !== "undefined" &&
      "showPopover" in HTMLElement.prototype;
    try {
      if (el.matches(":popover-open")) return true;
      if (nativePopover) return false;
    } catch {}
    if (el.classList.contains(":popover-open")) return true;
    return el.classList.contains("floating-menu") && !el.hasAttribute("hidden");
  }

  function hasOpenExternalOverlay(target: EventTarget | null): boolean {
    if (target instanceof HTMLElement) {
      const closestOverlay = target.closest(
        'dialog, [role="dialog"], [role="listbox"], [role="menu"], .floating-menu:not([hidden])',
      );
      if (
        closestOverlay &&
        closestOverlay !== asideEl &&
        isPopoverElementOpen(closestOverlay)
      ) {
        return true;
      }
      const closestPopover = target.closest("[popover]");
      if (
        closestPopover &&
        closestPopover !== asideEl &&
        !closestPopover.classList.contains("notice-stack") &&
        isPopoverElementOpen(closestPopover)
      ) {
        return true;
      }
    }
    const openOverlays = document.querySelectorAll(
      'dialog[open], [role="dialog"]:not([hidden]), .flow-palette-popover:not([hidden]), .flow-value-picker-popover:not([hidden]), .floating-menu:not([hidden])',
    );
    for (const el of openOverlays) {
      if (el !== asideEl && isPopoverElementOpen(el)) return true;
    }
    for (const el of document.querySelectorAll("[popover]")) {
      if (el === asideEl || el.classList.contains("notice-stack")) continue;
      if (isPopoverElementOpen(el)) return true;
    }
    return false;
  }

  export function focusFirstControl(): void {
    const body = bodyEl;
    if (body) {
      const all = [
        ...body.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
      ].filter(isVisibleFocusable);
      const formControl = all.find(
        (el) => !el.closest(".flow-validation-banner"),
      );
      if (formControl) {
        formControl.focus();
        return;
      }
      if (all[0]) {
        all[0].focus();
        return;
      }
    }
    const headerBtn = asideEl?.querySelector<HTMLElement>(
      ".flow-inspector-header button:not([disabled])",
    );
    if (headerBtn) {
      headerBtn.focus();
      return;
    }
    asideEl?.focus();
  }

  function handleInspectorKeyDown(event: KeyboardEvent): void {
    if (!node || event.key !== "Escape" || event.defaultPrevented) return;
    if (hasOpenExternalOverlay(event.target)) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    if (narrowViewport) {
      onclose();
    } else if (onreturnfocus) {
      onreturnfocus(node.id);
    } else {
      onclose();
    }
  }

  const uniqueProblems = $derived.by(() => {
    const seen = new Set<string>();
    const out: AutomationProblem[] = [];
    for (const p of problems) {
      const key = p.message.trim().toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(p);
    }
    return out;
  });

  onMount(() => {
    if (
      typeof window === "undefined" ||
      typeof window.matchMedia !== "function"
    )
      return;
    const mq = window.matchMedia("(max-width: 639px)");
    narrowViewport = mq.matches;
    const onChange = (event: MediaQueryListEvent) => {
      narrowViewport = event.matches;
    };
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  });
  const floatingOpen = $derived(Boolean(node) && !narrowViewport);
  let triggerPlace: (() => void) | null = null;
  let resetReadyForBlur: (() => void) | null = null;
  let updateObservedCard: ((nodeId: string | null) => void) | null = null;

  $effect(() => {
    const id = node?.id ?? null;
    void layout;
    if (!layout && id) {
      void graph.nodes[id]?.pos;
    }
    if (!id || narrowViewport) return;
    untrack(() => {
      resetReadyForBlur?.();
      updateObservedCard?.(id);
      triggerPlace?.();
    });
  });

  $effect(() => {
    const isOpen = floatingOpen;
    const el = asideEl;
    if (!isOpen || !el) {
      floatingLeft = null;
      floatingTop = null;
      return;
    }
    return untrack(() => {
    const workspace =
      getWorkspace?.() ?? el.closest<HTMLElement>(".flow-workspace");
    if (!workspace) return;
    const surfaceEl = workspace.querySelector<HTMLElement>(
      ".flow-canvas-surface",
    );

    let rafId: number | null = null;
    let pendingFullScan = true;
    let cancelled = false;
    let cachedAsideWidth = 0;
    let cachedAsideHeight = 0;
    let wsMetricsDirty = true;
    let cachedWsRect = { left: 0, top: 0, width: 0, height: 0 };
    let cachedHasWsLayout = false;
    let cachedWsWidth = window.innerWidth || 1280;
    let cachedWsHeight = window.innerHeight || 800;
    let cachedSurfaceOffsetX = 0;
    let cachedSurfaceOffsetY = 0;
    let cachedMinTop = 8;
    let cachedHasScopeBar = false;

    const overlapArea = (
      ax1: number,
      ay1: number,
      ax2: number,
      ay2: number,
      bx1: number,
      by1: number,
      bx2: number,
      by2: number,
    ): number => {
      const ox = Math.max(0, Math.min(ax2, bx2) - Math.max(ax1, bx1));
      const oy = Math.max(0, Math.min(ay2, by2) - Math.max(ay1, by1));
      return ox * oy;
    };

    const applyPosition = (left: number, top: number): void => {
      const nextLeft = Math.round(left);
      const nextTop = Math.round(top);
      if (floatingLeft !== nextLeft) floatingLeft = nextLeft;
      if (floatingTop !== nextTop) floatingTop = nextTop;
    };

    const refreshWorkspaceMetrics = (): void => {
      wsMetricsDirty = false;
      const wsRect = workspace.getBoundingClientRect();
      cachedWsRect = {
        left: wsRect.left,
        top: wsRect.top,
        width: wsRect.width,
        height: wsRect.height,
      };
      cachedHasWsLayout = wsRect.width > 0 || wsRect.height > 0;
      cachedWsWidth = cachedHasWsLayout
        ? wsRect.width
        : window.innerWidth || 1280;
      cachedWsHeight = cachedHasWsLayout
        ? wsRect.height
        : window.innerHeight || 800;
      const scopeBar = workspace.querySelector<HTMLElement>(
        ".flow-map-scope-bar",
      );
      cachedHasScopeBar = Boolean(scopeBar);
      cachedMinTop = scopeBar
        ? Math.ceil(scopeBar.getBoundingClientRect().height) + 8
        : 8;
      if (surfaceEl && cachedHasWsLayout) {
        const sRect = surfaceEl.getBoundingClientRect();
        cachedSurfaceOffsetX = sRect.left - wsRect.left;
        cachedSurfaceOffsetY = sRect.top - wsRect.top;
      } else {
        cachedSurfaceOffsetX = 0;
        cachedSurfaceOffsetY = 0;
      }
    };

    const place = (): void => {
      rafId = null;
      if (cancelled) return;
      const activeNodeId = node?.id ?? null;
      if (!activeNodeId) return;
      const includeOthers = pendingFullScan;
      pendingFullScan = false;

      const hasScopeBarNow = Boolean(
        workspace.querySelector(".flow-map-scope-bar"),
      );
      if (wsMetricsDirty || hasScopeBarNow !== cachedHasScopeBar) {
        refreshWorkspaceMetrics();
      }

      if (cachedAsideWidth <= 0 || cachedAsideHeight <= 0) {
        const ow = el.offsetWidth;
        const oh = el.offsetHeight;
        if (ow > 0) cachedAsideWidth = ow;
        if (oh > 0) cachedAsideHeight = oh;
      }
      const width = cachedAsideWidth || 360;
      const height = cachedAsideHeight || 320;
      const margin = 10;
      const gap = 12;
      const hasWsLayout = cachedHasWsLayout;
      const wsWidth = cachedWsWidth;
      const wsHeight = cachedWsHeight;
      const boundLeft = margin;
      const boundRight = Math.max(boundLeft, wsWidth - margin);
      const maxLeft = Math.max(boundLeft, boundRight - width);
      const minTop = cachedMinTop;
      const bottomToolbarClearance = 56;
      const maxTop = Math.max(
        minTop,
        wsHeight - height - margin - bottomToolbarClearance,
      );

      let relLeft = 0;
      let relRight = 0;
      let relTop = 0;
      let relBottom = 0;
      let hasCardBox = false;
      const otherRects: Array<{
        left: number;
        top: number;
        right: number;
        bottom: number;
      }> = [];
      const isPanning = Boolean(surfaceEl?.classList.contains("panning"));

      const currentLayout = layout;
      const vp = getViewport?.() ?? null;
      const activeLayoutRect = currentLayout?.nodes[activeNodeId];

      if (currentLayout && vp && activeLayoutRect) {
        const zoom = vp.zoom;
        const baseX = cachedSurfaceOffsetX + vp.x;
        const baseY = cachedSurfaceOffsetY + vp.y;
        relLeft = baseX + activeLayoutRect.x * zoom;
        relTop = baseY + activeLayoutRect.y * zoom;
        relRight = relLeft + activeLayoutRect.width * zoom;
        relBottom = relTop + activeLayoutRect.height * zoom;
        hasCardBox = true;
        if (!isPanning) {
          for (const [id, oNode] of Object.entries(currentLayout.nodes)) {
            if (id === activeNodeId) continue;
            const oLeft = baseX + oNode.x * zoom;
            const oRight = oLeft + oNode.width * zoom;
            if (oRight <= 0 || oLeft >= wsWidth) continue;
            const oTop = baseY + oNode.y * zoom;
            const oBottom = oTop + oNode.height * zoom;
            if (oBottom <= 0 || oTop >= wsHeight) continue;
            otherRects.push({
              left: oLeft,
              top: oTop,
              right: oRight,
              bottom: oBottom,
            });
          }
        }
      } else {
        const cardEl = workspace.querySelector<HTMLElement>(
          `[data-node-id="${CSS.escape(activeNodeId)}"]`,
        );
        if (cardEl) {
          const rect = cardEl.getBoundingClientRect();
          if (rect.width > 0 || rect.height > 0) {
            relLeft = hasWsLayout ? rect.left - cachedWsRect.left : rect.left;
            relRight = hasWsLayout
              ? rect.right - cachedWsRect.left
              : rect.right;
            relTop = hasWsLayout ? rect.top - cachedWsRect.top : rect.top;
            relBottom = hasWsLayout
              ? rect.bottom - cachedWsRect.top
              : rect.bottom;
            hasCardBox = true;
            if (!isPanning) {
              const nodeEls =
                workspace.querySelectorAll<HTMLElement>("[data-node-id]");
              if (includeOthers || nodeEls.length <= 32) {
                for (const other of nodeEls) {
                  if (other.dataset.nodeId === activeNodeId) continue;
                  const oRect = other.getBoundingClientRect();
                  if (oRect.width <= 0 && oRect.height <= 0) continue;
                  const oLeft = hasWsLayout
                    ? oRect.left - cachedWsRect.left
                    : oRect.left;
                  const oRight = hasWsLayout
                    ? oRect.right - cachedWsRect.left
                    : oRect.right;
                  const oTop = hasWsLayout
                    ? oRect.top - cachedWsRect.top
                    : oRect.top;
                  const oBottom = hasWsLayout
                    ? oRect.bottom - cachedWsRect.top
                    : oRect.bottom;
                  if (
                    oRight <= 0 ||
                    oLeft >= wsWidth ||
                    oBottom <= 0 ||
                    oTop >= wsHeight
                  ) {
                    continue;
                  }
                  otherRects.push({
                    left: oLeft,
                    top: oTop,
                    right: oRight,
                    bottom: oBottom,
                  });
                }
              }
            }
          }
        }
      }

      if (hasCardBox) {
        const inView =
          !hasWsLayout ||
          (relBottom > 0 &&
            relTop < wsHeight &&
            relRight > 0 &&
            relLeft < wsWidth);
        if (inView) {
          const bottomRoom =
            wsHeight - margin - bottomToolbarClearance - relTop;
          const topRoom = relBottom - minTop;
          const preferUp = bottomRoom < height && topRoom > bottomRoom;
          const sideTop = Math.max(
            minTop,
            Math.min(preferUp ? relBottom - height : relTop, maxTop),
          );
          const clampLeft = (x: number) =>
            Math.max(boundLeft, Math.min(x, maxLeft));
          const clampTop = (y: number) =>
            Math.max(minTop, Math.min(y, maxTop));

          const firstCandidate = {
            left: clampLeft(relRight + gap),
            top: sideTop,
          };
          const candidates: Array<{ left: number; top: number }> = [
            firstCandidate,
            { left: clampLeft(relLeft - gap - width), top: sideTop },
            {
              left: clampLeft(relLeft),
              top: clampTop(relBottom + gap),
            },
            {
              left: clampLeft(relLeft),
              top: clampTop(relTop - gap - height),
            },
            { left: maxLeft, top: minTop },
            { left: maxLeft, top: maxTop },
          ];

          let best = firstCandidate;
          let bestScore = Number.POSITIVE_INFINITY;
          for (const cand of candidates) {
            const cx2 = cand.left + width;
            const cy2 = cand.top + height;
            const selfOverlap = overlapArea(
              cand.left,
              cand.top,
              cx2,
              cy2,
              relLeft,
              relTop,
              relRight,
              relBottom,
            );
            let otherOverlap = 0;
            for (const other of otherRects) {
              otherOverlap += overlapArea(
                cand.left,
                cand.top,
                cx2,
                cy2,
                other.left,
                other.top,
                other.right,
                other.bottom,
              );
            }
            const score = selfOverlap * 100 + otherOverlap;
            if (score < bestScore) {
              bestScore = score;
              best = cand;
              if (score === 0) break;
            }
          }

          applyPosition(best.left, best.top);
          return;
        }
      }
      const fallbackLeft = Math.max(boundLeft, boundRight - width);
      const fallbackTop = Math.max(minTop, Math.min(minTop + 4, maxTop));
      applyPosition(fallbackLeft, fallbackTop);
    };

    const schedulePlace = (fullScan = true): void => {
      if (cancelled) return;
      if (fullScan) pendingFullScan = true;
      if (typeof requestAnimationFrame !== "function") {
        place();
        return;
      }
      if (rafId !== null) return;
      rafId = requestAnimationFrame(place);
    };
    const scheduleFullPlace = (): void => schedulePlace(true);
    const scheduleResizePlace = (): void => {
      wsMetricsDirty = true;
      schedulePlace(true);
    };
    const scheduleWorldPlace = (): void => schedulePlace(false);
    const scheduleScrollPlace = (): void => {
      if (!layout || !getViewport) wsMetricsDirty = true;
      schedulePlace(false);
    };
    triggerPlace = scheduleFullPlace;

    place();

    const resizeObserver =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver((entries) => {
            let needsPlace = false;
            for (const entry of entries) {
              if (entry.target === el) {
                const box = Array.isArray(entry.borderBoxSize)
                  ? entry.borderBoxSize[0]
                  : entry.borderBoxSize;
                const nextW =
                  box?.inlineSize || entry.contentRect.width || 0;
                const nextH =
                  box?.blockSize || entry.contentRect.height || 0;
                if (
                  nextW > 0 &&
                  nextH > 0 &&
                  (Math.abs(nextW - cachedAsideWidth) > 0.5 ||
                    Math.abs(nextH - cachedAsideHeight) > 0.5)
                ) {
                  cachedAsideWidth = nextW;
                  cachedAsideHeight = nextH;
                  needsPlace = true;
                }
              } else {
                wsMetricsDirty = true;
                needsPlace = true;
              }
            }
            if (needsPlace) schedulePlace(true);
          })
        : null;
    resizeObserver?.observe(el);
    resizeObserver?.observe(workspace);
    if (surfaceEl) resizeObserver?.observe(surfaceEl);

    const worldMutationObserver =
      typeof MutationObserver !== "undefined"
        ? new MutationObserver(scheduleWorldPlace)
        : null;
    const cardMutationObserver =
      typeof MutationObserver !== "undefined"
        ? new MutationObserver(scheduleFullPlace)
        : null;
    const worldEl = workspace.querySelector<HTMLElement>(".flow-world");
    if (worldEl) {
      worldMutationObserver?.observe(worldEl, {
        attributes: true,
        attributeFilter: ["style"],
      });
    }
    const observeActiveCard = (id: string | null): void => {
      cardMutationObserver?.disconnect();
      if (!id || layout) return;
      const cardEl = workspace.querySelector<HTMLElement>(
        `[data-node-id="${CSS.escape(id)}"]`,
      );
      if (cardEl) {
        cardMutationObserver?.observe(cardEl, {
          attributes: true,
          attributeFilter: ["style"],
        });
      }
    };
    updateObservedCard = observeActiveCard;
    observeActiveCard(untrack(() => node?.id ?? null));

    window.addEventListener("resize", scheduleResizePlace);
    window.addEventListener("scroll", scheduleScrollPlace, true);
    const isOwnedTarget = (target: Node | null): boolean => {
      if (!target) return false;
      if (el.contains(target)) return true;
      const currentNodeId = node?.id ?? null;
      if (currentNodeId) {
        const currentCard = workspace.querySelector<HTMLElement>(
          `[data-node-id="${CSS.escape(currentNodeId)}"]`,
        );
        if (currentCard?.contains(target)) return true;
      }
      const targetEl =
        target instanceof Element ? target : target.parentElement;
      if (
        targetEl?.closest(
          "dialog, [popover], .floating-menu, .flow-value-picker-popover, .flow-palette-popover, .flow-edge-actions, .flow-topbar-actions, .flow-topbar-secondary, .flow-toolbar, .flow-history-island, .flow-sr-heading, [data-flow-save]",
        )
      ) {
        return true;
      }
      return false;
    };

    let readyForBlur = false;
    const armBlurGuard = (): void => {
      readyForBlur = false;
      queueMicrotask(() => {
        if (!cancelled) readyForBlur = true;
      });
    };
    resetReadyForBlur = armBlurGuard;
    armBlurGuard();

    const onWindowPointerDown = (event: PointerEvent): void => {
      if (cancelled || !node) return;
      const target = event.target as Node | null;
      if (!target || isOwnedTarget(target) || hasOpenExternalOverlay(target))
        return;
      const targetEl =
        target instanceof Element ? target : target.parentElement;
      if (targetEl?.closest(".flow-node")) return;
      onclose({ restoreFocus: false });
    };

    const onDocumentFocusIn = (event: FocusEvent): void => {
      if (cancelled || !readyForBlur || !node) return;
      const target = event.target as Node | null;
      if (!target || isOwnedTarget(target) || hasOpenExternalOverlay(target))
        return;
      queueMicrotask(() => {
        if (cancelled || !readyForBlur || !node) return;
        const active = document.activeElement;
        if (
          active &&
          active !== document.body &&
          !isOwnedTarget(active) &&
          !hasOpenExternalOverlay(active)
        ) {
          onclose({ restoreFocus: false });
        }
      });
    };

    const onInspectorFocusOut = (event: FocusEvent): void => {
      if (cancelled || !readyForBlur || !node) return;
      const next = event.relatedTarget as Node | null;
      if (next !== null) {
        if (isOwnedTarget(next) || hasOpenExternalOverlay(next)) return;
        onclose({ restoreFocus: false });
        return;
      }
      void tick().then(() => {
        if (cancelled || !readyForBlur || !node) return;
        const active = document.activeElement;
        if (
          active &&
          active !== document.body &&
          !isOwnedTarget(active) &&
          !hasOpenExternalOverlay(active)
        ) {
          onclose({ restoreFocus: false });
        }
      });
    };

    window.addEventListener("pointerdown", onWindowPointerDown, true);
    document.addEventListener("focusin", onDocumentFocusIn, true);
    el.addEventListener("focusout", onInspectorFocusOut);

    return () => {
      cancelled = true;
      if (triggerPlace === scheduleFullPlace) triggerPlace = null;
      if (resetReadyForBlur === armBlurGuard) resetReadyForBlur = null;
      if (updateObservedCard === observeActiveCard) updateObservedCard = null;
      if (rafId !== null) cancelAnimationFrame(rafId);
      resizeObserver?.disconnect();
      worldMutationObserver?.disconnect();
      cardMutationObserver?.disconnect();
      window.removeEventListener("resize", scheduleResizePlace);
      window.removeEventListener("scroll", scheduleScrollPlace, true);
      window.removeEventListener("pointerdown", onWindowPointerDown, true);
      document.removeEventListener("focusin", onDocumentFocusIn, true);
      el.removeEventListener("focusout", onInspectorFocusOut);
    };
    });
  });
  const narrowModalOpen = $derived(Boolean(node) && narrowViewport);
  const activeModalEl = $derived(narrowModalOpen ? asideEl : null);
  let narrowModalOpener: HTMLElement | null = null;
  let narrowModalAside: HTMLElement | null = null;

  $effect(() => {
    const modalEl = activeModalEl;
    if (!modalEl) {
      const opener = narrowModalOpener;
      const prevAside = narrowModalAside;
      narrowModalOpener = null;
      narrowModalAside = null;
      const stillOpen = untrack(() => Boolean(node));
      if (
        !stillOpen &&
        opener?.isConnected &&
        opener !== document.body &&
        !prevAside?.contains(opener) &&
        (!document.activeElement ||
          document.activeElement === document.body ||
          prevAside?.contains(document.activeElement))
      ) {
        opener.focus();
      }
      return;
    }
    const activeAtOpen =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    narrowModalOpener =
      activeAtOpen && !modalEl.contains(activeAtOpen) ? activeAtOpen : null;
    narrowModalAside = modalEl;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      const inOverlay = hasOpenExternalOverlay(event.target);
      if (event.key === "Escape") {
        if (inOverlay) return;
        event.preventDefault();
        onclose();
        return;
      }
      if (event.key === "Tab" && !inOverlay) {
        const focusables = [
          ...modalEl.querySelectorAll<HTMLElement>(TABBABLE_SELECTOR),
        ].filter(isVisibleFocusable);
        if (focusables.length === 0) {
          event.preventDefault();
          modalEl.focus();
          return;
        }
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        const active = document.activeElement;
        if (event.shiftKey) {
          if (
            !modalEl.contains(active) ||
            active === modalEl ||
            active === first
          ) {
            event.preventDefault();
            last.focus();
          }
        } else if (!modalEl.contains(active) || active === last) {
          event.preventDefault();
          first.focus();
        }
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
    };
  });

  function focusProblemControl(problem: AutomationProblem): void {
    onhoverproblem?.(problem);
    const body = bodyEl;
    if (!body) return;
    const controls = [
      ...body.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
    ].filter(
      (el) => isVisibleFocusable(el) && !el.closest(".flow-validation-banner"),
    );
    if (controls.length === 0) return;
    const isInvalid = (el: HTMLElement): boolean =>
      el.getAttribute("aria-invalid") === "true";
    const pickPreferred = (
      candidates: readonly HTMLElement[],
    ): HTMLElement | undefined => candidates.find(isInvalid) ?? candidates[0];
    const msg = problem.message.toLowerCase();
    const portId = (problem as { portId?: string }).portId?.toLowerCase() ?? "";
    const tokens = [
      ...new Set(
        [portId, ...msg.split(/[^a-z0-9_]+/)].filter(
          (tok) =>
            tok.length >= 3 &&
            tok !== "the" &&
            tok !== "and" &&
            tok !== "for" &&
            tok !== "with" &&
            tok !== "that" &&
            tok !== "this",
        ),
      ),
    ];
    const controlText = (el: HTMLElement): string => {
      const id = el.id;
      const linkedLabel = id
        ? (body.querySelector(`label[for="${CSS.escape(id)}"]`)?.textContent ??
          "")
        : "";
      return `${id} ${el.getAttribute("aria-label") ?? ""} ${linkedLabel}`.toLowerCase();
    };
    const scheduleMatches =
      /cron|schedule|pattern|interval|every|time zone|timezone/.test(msg)
        ? controls.filter((el) =>
            /cron|every|date|time|zone/.test(el.id.toLowerCase()),
          )
        : [];
    const matchedBySchedule = pickPreferred(scheduleMatches);
    const portMatches =
      !matchedBySchedule && portId
        ? controls.filter((el) => controlText(el).includes(portId))
        : [];
    const matchedByPort = pickPreferred(portMatches);
    const tokenMatches =
      !matchedBySchedule && !matchedByPort
        ? controls.filter((el) => {
            const text = controlText(el);
            return tokens.some((tok) => text.includes(tok));
          })
        : [];
    const matchedByToken = pickPreferred(tokenMatches);
    const firstInvalid = controls.find(isInvalid);
    const target =
      matchedBySchedule ??
      matchedByPort ??
      matchedByToken ??
      firstInvalid ??
      controls[0];
    target.scrollIntoView?.({ block: "nearest" });
    target.focus();
  }

  const pills = $derived(
    node?.kind === "value_source"
      ? availableDataPills(graph, node.id, values, catalog)
      : [],
  );

  const sharedBranch = $derived.by(() => {
    if (!node) return false;
    if (node.kind === "trigger") {
      return triggerBranchMeta.isShared && !triggerBranchMeta.sharedSingleValue;
    }
    return (
      isSharedTriggerBranch(graph, node.id) &&
      !triggerScopeOf(graph, node.id, values)
    );
  });

  const triggerBranchMeta = $derived.by(() => {
    if (node?.kind !== "trigger") {
      return {
        hasPluginCall: false,
        branchEventCount: 0,
        canSplit: false,
        isShared: false,
        sharedSingleValue: false,
      };
    }
    const idx = getFlowEdgeIndex(graph.edges);
    const downstream = new Set<string>();
    const queue = [node.id];
    for (let qi = 0; qi < queue.length; qi += 1) {
      const cur = queue[qi];
      const outEdges = idx.outByNode.get(cur);
      if (!outEdges) continue;
      for (const e of outEdges) {
        if (isControlFlowEdge(graph, e) && !downstream.has(e.toNodeId)) {
          downstream.add(e.toNodeId);
          queue.push(e.toNodeId);
        }
      }
    }
    const peerTriggerIds = new Set<string>([node.id]);
    let hasPluginCall = false;
    for (const nid of downstream) {
      const target = graph.nodes[nid];
      if (!target) continue;
      for (const tid of upstreamTriggerIds(graph, nid)) {
        peerTriggerIds.add(tid);
      }
      if (
        target.kind === "call" ||
        (target.kind === "transform" && target.config.kind === "plugin_query")
      ) {
        hasPluginCall = true;
      }
    }
    if (!hasPluginCall && downstream.size > 0) {
      const seenData = new Set<string>();
      const dataQueue = [...downstream];
      for (let di = 0; di < dataQueue.length; di += 1) {
        const cur = dataQueue[di];
        if (seenData.has(cur)) continue;
        seenData.add(cur);
        const n = graph.nodes[cur];
        if (n?.kind === "transform" && n.config.kind === "plugin_query") {
          hasPluginCall = true;
          break;
        }
        if (isLoopContainerNode(n)) {
          for (const bid of n.bodyNodeIds) {
            if (!seenData.has(bid)) dataQueue.push(bid);
          }
        }
        const inEdges = idx.inByNode.get(cur);
        if (inEdges) {
          for (const e of inEdges) {
            if (!seenData.has(e.fromNodeId)) {
              dataQueue.push(e.fromNodeId);
            }
          }
        }
      }
    }

    let branchEventCount = 0;
    for (const tid of peerTriggerIds) {
      const tn = graph.nodes[tid];
      if (tn?.kind === "trigger") {
        branchEventCount += tn.events.length;
      }
    }
    const hasOutgoingWhen =
      idx.outByNode
        .get(node.id)
        ?.some((e) => isControlFlowEdge(graph, e)) ?? false;
    const canSplit = peerTriggerIds.size > 1 && hasOutgoingWhen;
    let sharedSingleValue = false;
    if (peerTriggerIds.size > 1 && downstream.size > 0) {
      const firstDownstream = [...downstream][0];
      if (firstDownstream) {
        sharedSingleValue =
          triggerScopeOf(graph, firstDownstream, values) !== null;
      }
    }
    return {
      hasPluginCall,
      branchEventCount,
      canSplit,
      isShared: peerTriggerIds.size > 1,
      sharedSingleValue,
    };
  });

  const canDeleteNode = $derived.by(() => {
    if (!canEdit || !node) return false;
    if (
      node.kind === "formula_source" ||
      node.kind === "loop_start" ||
      node.kind === "loop_end" ||
      node.kind === "map_input"
    ) {
      return false;
    }
    if (node.kind === "trigger") {
      const rootCount = Object.values(graph.nodes).filter(
        (n) => n.kind === "trigger" || n.kind === "formula_source",
      ).length;
      return rootCount > 1;
    }
    return true;
  });

  const moveState = $derived.by(() => {
    if (!canEdit || !node)
      return { movable: false, canEarlier: false, canLater: false };
    const canEarlier = canMoveActionNode(graph, node.id, -1);
    const canLater = canMoveActionNode(graph, node.id, 1);
    return {
      movable: canEarlier || canLater,
      canEarlier,
      canLater,
    };
  });

  function iconFor(n: FlowNode | null): FlowIconName {
    if (!n) return "trigger";
    switch (n.kind) {
      case "trigger":
        return n.events.some(
          (e) =>
            e.kind === "schedule" ||
            (e.kind === "value_change" &&
              (e.event === "deadline" || e.event === "task_due")),
        )
          ? "schedule"
          : n.events.some((e) => e.kind === "plugin_trigger")
            ? "plugin"
            : "trigger";
      case "formula_source":
        return "formula";
      case "value_source":
        if (isReferenceWriteGate(graph, n, values)) {
          return referenceWriteActionKind(graph, n) === "append"
            ? "append"
            : "set";
        }
        return n.value?.kind === "template" ? "text" : "value";
      case "condition":
        return "condition";
      case "logic_gate":
        return "gate";
      case "transform":
        return n.config.kind === "plugin_query"
          ? "plugin"
          : n.config.kind === "date_calc"
            ? "schedule"
            : n.config.kind === "string_op"
              ? "text"
              : "transform";
      case "map_list":
      case "filter_list":
        return "transform";
      case "loop_start":
        return "play";
      case "loop_end":
        return "transform";
      case "map_input":
        return "value";
      case "set":
        return "set";
      case "append":
        return "append";
      case "notify":
        return "bell";
      case "call":
        return "plugin";
    }
  }

  function titleFor(n: FlowNode | null): string {
    if (!n) return "";
    switch (n.kind) {
      case "trigger":
        return "Trigger";
      case "formula_source":
        return "Formula Inputs";
      case "value_source": {
        const label = valueSourceDisplayLabel(n, values, graph);
        if (isReferenceWriteGate(graph, n, values)) {
          return referenceWriteActionKind(graph, n) === "append"
            ? `Add to ${label}`
            : `Set ${label}`;
        }
        return label;
      }
      case "condition":
        return "Condition";
      case "logic_gate":
        return n.op === "and"
          ? "Match All (AND)"
          : n.op === "or"
            ? "Match Any (OR)"
            : "NOT Gate";
      case "transform":
        if (n.config.kind === "plugin_query") {
          return (
            n.label?.trim() ||
            (n.config.pluginInstallationId && n.config.functionName
              ? `${pluginDisplayName(n.config.pluginInstallationId, catalog)}.${n.config.functionName}`
              : "Plugin Query")
          );
        }
        if (n.config.kind === "conditional") {
          return n.label?.trim() || "If / Else";
        }
        return n.label?.trim() || "Data Transform";
      case "map_list":
        return "Map List";
      case "filter_list":
        return "Filter List";
      case "loop_start":
        return "Each item";
      case "loop_end":
        return graph.nodes[n.parentLoopId]?.kind === "filter_list"
          ? "Keep or Discard"
          : "Mapped item";
      case "map_input": {
        const parent = graph.nodes[n.parentLoopId];
        const pass = isLoopContainerNode(parent)
          ? (parent.passInputs ?? []).find((p) => p.id === n.inputId)
          : undefined;
        return pass?.key.trim() || "Input";
      }
      case "set":
        return "Set Value";
      case "append":
        return "Add to List";
      case "notify":
        return "Send Notification";
      case "call":
        return "Plugin Call";
    }
  }

  function wiredInputInfo(
    targetNodeId: string,
    portId: string,
  ): {
    edgeId: string;
    fromNodeId: string;
    label: string;
    type: DslType;
  } | null {
    const edge = incomingDataEdge(graph, targetNodeId, portId);
    if (!edge) return null;
    const src = graph.nodes[edge.fromNodeId];
    if (!src) return null;
    const slot = edgeSourceSlot(graph, edge);
    const outType =
      resolvePortOutputType(src, edge.fromPortId, graph, values, catalog) ??
      (slot
        ? resolveSlotValueType(slot, graph, values, catalog)
        : { type: "any" as const });
    let label: string;
    if (src.kind === "value_source") {
      label = valueSourceDisplayLabel(src, values, graph);
    } else if (src.kind === "transform") {
      label =
        src.label?.trim() ||
        transformDefaultLabel(src, values, graph, undefined, catalog);
    } else if (isLoopContainerNode(src)) {
      label = mapListDefaultLabel(src, values, graph);
    } else if (src.kind === "map_input") {
      const parent = graph.nodes[src.parentLoopId];
      const pass = isLoopContainerNode(parent)
        ? (parent.passInputs ?? []).find((p) => p.id === src.inputId)
        : undefined;
      label = pass?.key.trim() || src.inputId;
    } else if (src.kind === "loop_start") {
      const parent = graph.nodes[src.parentLoopId];
      const itemName = isLoopContainerNode(parent)
        ? loopContainerItemName(parent)
        : "item";
      label =
        slot && slot.kind === "ref"
          ? slotShortSummary(slot, values, graph)
          : itemName;
    } else if (src.kind === "call") {
      label =
        src.as.trim() ||
        `${pluginDisplayName(src.pluginInstallationId, catalog)}.${src.functionName}`;
    } else if (slot) {
      label = slotShortSummary(slot, values, graph);
    } else {
      label = edge.fromNodeId;
    }
    return {
      edgeId: edge.id,
      fromNodeId: src.id,
      label,
      type: outType,
    };
  }

  function wiredBoolInputInfo(
    targetNodeId: string,
    portId: string,
  ): { edgeId: string; fromNodeId: string; label: string } | null {
    const edge = incomingBoolEdges(graph, targetNodeId).find(
      (e) => e.toPortId === portId,
    );
    if (!edge) return null;
    const src = graph.nodes[edge.fromNodeId];
    if (!src) return null;
    let label: string;
    if (src.kind === "condition") {
      label =
        edge.fromPortId === "else" ? "Condition (Not match)" : "Condition";
    } else if (src.kind === "loop_start" && edge.fromPortId === "always") {
      label = "Always (Each item)";
    } else if (src.kind === "logic_gate") {
      label =
        src.op === "and"
          ? "Match All (AND)"
          : src.op === "or"
            ? "Match Any (OR)"
            : "NOT Gate";
    } else {
      label = titleFor(src);
    }
    return { edgeId: edge.id, fromNodeId: src.id, label };
  }
</script>

{#if node}
  {#if narrowViewport}
    <button
      type="button"
      class="flow-inspector-backdrop"
      aria-label="Close inspector"
      onclick={() => onclose()}
    ></button>
  {/if}

    <aside
    class="flow-inspector"
    role={narrowViewport ? "dialog" : undefined}
    aria-modal={narrowViewport ? "true" : undefined}
    aria-label={`Inspector: ${titleFor(node)}`}
    tabindex="-1"
    style:left={!narrowViewport && floatingLeft !== null
      ? `${floatingLeft}px`
      : undefined}
    style:top={!narrowViewport && floatingTop !== null
      ? `${floatingTop}px`
      : undefined}
    bind:this={asideEl}
    onkeydown={handleInspectorKeyDown}
  >
    <header class="flow-inspector-header">
      <div class="flow-inspector-header-title">
        <FlowIcon name={iconFor(node)} size={16} />
        <h2><FlowRefText text={titleFor(node)} /></h2>
      </div>
      <div class="flow-node-actions">
        {#if moveState.movable}
          <button
            type="button"
            class="flow-node-action-btn"
            aria-label="Move step earlier"
            title="Move step earlier"
            disabled={!moveState.canEarlier}
            onclick={() => onmoveaction(node.id, -1)}
          >
            <FlowIcon name="arrow-up" size={13} />
          </button>
          <button
            type="button"
            class="flow-node-action-btn"
            aria-label="Move step later"
            title="Move step later"
            disabled={!moveState.canLater}
            onclick={() => onmoveaction(node.id, 1)}
          >
            <FlowIcon name="arrow-down" size={13} />
          </button>
        {/if}
        {#if canDeleteNode}
          <button
            type="button"
            class="flow-node-action-btn danger"
            aria-label={`Delete ${titleFor(node)}`}
            title="Delete block"
            onclick={() => onremove(node.id)}
          >
            <Icon name="trash" size={13} />
          </button>
        {/if}
        <button
          type="button"
          class="flow-node-action-btn"
          aria-label="Close inspector"
          title="Close inspector"
          onclick={() => onclose()}
        >
          <Icon name="close" size={14} />
        </button>
      </div>
    </header>

    <div class="flow-inspector-body" bind:this={bodyEl}>
      {#if uniqueProblems.length > 0}
        <div
          class="flow-validation-banner"
          style="border-radius: var(--radius-md);"
        >
          <strong>
            <Icon name="alert-circle" size={14} />
            <span>
              {uniqueProblems.length === 1
                ? "1 issue on this step"
                : `${uniqueProblems.length} issues on this step`}
            </span>
          </strong>
          <ul
            id={`${uid}-problems`}
            class="flow-validation-list"
            style="margin: 0;"
          >
            {#each uniqueProblems as problem, idx (idx)}
              <li>
                <button
                  type="button"
                  class="flow-validation-item-btn"
                  onpointerenter={() => onhoverproblem?.(problem)}
                  onpointerleave={() => onhoverproblem?.(null)}
                  onfocus={() => onhoverproblem?.(problem)}
                  onblur={() => onhoverproblem?.(null)}
                  onclick={() => focusProblemControl(problem)}
                >
                  {problem.message}
                </button>
              </li>
            {/each}
          </ul>
        </div>
      {/if}

      {#if sharedBranch}
        <div class="flow-shared-branch-note" role="note">
          <FlowIcon name="info" size={13} />
          <span>
            Shared trigger branch: single-trigger outputs (<code>old</code>,
            <code>added</code>,
            <code>removed</code>, <code>edited</code>) require an exclusive
            trigger branch.
          </span>
        </div>
      {/if}

      {#if node.kind === "trigger"}
        <TriggerNodeForm
          {node}
          {graph}
          {values}
          {catalog}
          hasPluginCall={triggerBranchMeta.hasPluginCall}
          isSharedBranch={sharedBranch}
          branchEventCount={triggerBranchMeta.branchEventCount}
          disabled={!canEdit}
          problems={uniqueProblems}
          describedby={uniqueProblems.length > 0 ? `${uid}-problems` : undefined}
          {preview}
          onchange={(next: TriggerNode) => onupdate(node.id, () => next)}
          ondisconnect={ondisconnectedge}
          {onselectnode}
          onrequestvalue={onrequestvalue
            ? (portId, anchor) => onrequestvalue(node.id, portId, anchor)
            : undefined}
          onsplittrigger={triggerBranchMeta.canSplit
            ? () => onsplittrigger(node.id)
            : undefined}
        />
      {:else if node.kind === "formula_source"}
        <div class="flow-inspector-section">
          <span class="flow-inspector-label">Formula Mode</span>
          <p class="muted small" style="margin: 0;">
            A formula watches every value its steps read and recalculates
            automatically offline whenever any of them change.
          </p>
          {#if node.watches.length > 0}
            <ul class="flow-event-chips" aria-label="Auto-watched values">
              {#each node.watches as watched (watched)}
                <li class="flow-event-chip"><FlowRefText text={watched} /></li>
              {/each}
            </ul>
          {/if}
          {#if canEdit && onconvertformula}
            <div>
              <button
                type="button"
                class="secondary small"
                onclick={onconvertformula}
              >
                Convert to Triggered Flow
              </button>
            </div>
          {/if}
        </div>
      {:else if node.kind === "value_source"}
        <ValueSourceNodeForm
          {node}
          {graph}
          {values}
          {pills}
          {catalog}
          disabled={!canEdit}
          onrebind={(ref) => onrebindvalue(node.id, ref)}
          onchange={(next) => onupdate(node.id, () => next)}
          ondisconnect={ondisconnectedge}
          {onselectnode}
          onrequestvalue={onrequestvalue
            ? (portId, anchor) => onrequestvalue(node.id, portId, anchor)
            : undefined}
        />
      {:else if node.kind === "condition"}
        <ConditionNodeForm
          {node}
          {graph}
          {values}
          {catalog}
          disabled={!canEdit}
          onchange={(row) =>
            onupdate(node.id, (n) =>
              n.kind === "condition" ? { ...n, row } : n,
            )}
          ondisconnect={ondisconnectedge}
          {onselectnode}
          onrequestvalue={onrequestvalue
            ? (portId, anchor) => onrequestvalue(node.id, portId, anchor)
            : undefined}
        />
      {:else if node.kind === "logic_gate"}
        <LogicGateNodeForm
          {node}
          {graph}
          {values}
          {catalog}
          disabled={!canEdit}
          onsetop={(op) => onsetgateop(node.id, op)}
          ondisconnect={ondisconnectedge}
          onaddcondition={() => onaddconditiontogate(node.id)}
          {onselectnode}
        />
      {:else if node.kind === "transform"}
        <TransformNodeForm
          {node}
          {graph}
          {values}
          {catalog}
          disabled={!canEdit}
          onchange={(next) => onupdate(node.id, () => next)}
          ondisconnect={ondisconnectedge}
          {onselectnode}
          onrequestvalue={onrequestvalue
            ? (portId, anchor) => onrequestvalue(node.id, portId, anchor)
            : undefined}
        />
      {:else if node.kind === "map_list" || node.kind === "filter_list"}
        {@const isFilter = node.kind === "filter_list"}
        {@const containerTitle = isFilter ? "Filter List" : "Map List"}
        {@const openCanvasLabel = isFilter
          ? "Open Filter Canvas"
          : "Open Map Canvas"}
        {@const wiredList = wiredInputInfo(node.id, "list")}
        {@const mapOutType = resolveMapListOutputType(
          node,
          graph,
          values,
          catalog,
        )}
        {@const openable = canOpenMapList(node, graph, values, catalog)}
        {@const passInputs = node.passInputs ?? []}
        <div class="flow-inspector-section">
          {#if onopenmap}
            <div class="flow-field">
              <button
                type="button"
                class="secondary small flow-map-inspector-open-btn"
                aria-disabled={!openable ? "true" : undefined}
                aria-describedby={!openable
                  ? `${uid}-map-open-hint`
                  : undefined}
                title={!openable ? "Connect a list first" : openCanvasLabel}
                onclick={() => {
                  if (!openable) return;
                  onopenmap(node.id);
                }}
              >
                <span>{openCanvasLabel}</span>
                <Icon name="chevron-right" size={12} />
              </button>
              {#if !openable}
                <span id={`${uid}-map-open-hint`} class="muted small">
                  Connect a list with a known item shape first.
                </span>
              {/if}
            </div>
          {/if}

          <WiredPortField
            label="List"
            wired={wiredList}
            expectedType={{ type: "list" }}
            disabled={!canEdit}
            {onselectnode}
            ondisconnect={ondisconnectedge}
            onconnect={onrequestvalue
              ? (anchor) => onrequestvalue(node.id, "list", anchor)
              : undefined}
          />

          <div class="flow-field">
            <div class="flow-inspector-section-head">
              <span class="flow-field-label">Pass-through inputs</span>
              {#if canEdit && onrequestvalue}
                <button
                  type="button"
                  class="secondary small"
                  onclick={(event) =>
                    onrequestvalue(
                      node.id,
                      "pass:__add__",
                      event.currentTarget,
                    )}
                >
                  <Icon name="plus" size={12} /> Connect input
                </button>
              {/if}
            </div>
            {#if passInputs.length === 0}
              <p class="muted small" style="margin: 0;">
                Drop an outer value onto <strong>+ Drop input</strong> to create
                a separate
                <strong>Input</strong> block inside this {isFilter
                  ? "filter"
                  : "map"}.
              </p>
            {:else}
              <div class="flow-object-fields">
                {#each passInputs as pass (pass.id)}
                  {@const wiredPass = wiredInputInfo(
                    node.id,
                    `pass:${pass.id}`,
                  )}
                  <div class="flow-object-field-card">
                    <div class="flow-object-field-head">
                      <label
                        for={`${uid}-pass-${pass.id}`}
                        class="visually-hidden"
                      >
                        Pass-through input name for {pass.key || pass.id}
                      </label>
                      <input
                        id={`${uid}-pass-${pass.id}`}
                        type="text"
                        maxlength="64"
                        autocomplete="off"
                        spellcheck="false"
                        disabled={!canEdit}
                        value={pass.key}
                        oninput={(e) => {
                          const nextName = e.currentTarget.value;
                          if (onrenamepassinput) {
                            onrenamepassinput(node.id, pass.id, nextName);
                          } else {
                            onupdate(node.id, (n) =>
                              isLoopContainerNode(n)
                                ? {
                                    ...n,
                                    passInputs: (n.passInputs ?? []).map((p) =>
                                      p.id === pass.id
                                        ? { ...p, key: nextName }
                                        : p,
                                    ),
                                  }
                                : n,
                            );
                          }
                        }}
                      />
                      {#if canEdit && onremovepassinput}
                        <button
                          type="button"
                          class="flow-node-action-btn danger"
                          aria-label={`Remove pass-through input ${pass.key || pass.id}`}
                          title="Remove input"
                          onclick={() => onremovepassinput(node.id, pass.id)}
                        >
                          <Icon name="trash" size={12} />
                        </button>
                      {/if}
                    </div>
                    {#if wiredPass}
                      <div class="flow-wired-pill-row">
                        <button
                          type="button"
                          class="flow-wire-target-btn"
                          onclick={() => onselectnode(wiredPass.fromNodeId)}
                        >
                          <FlowRefText text={wiredPass.label} />
                          {#if wiredPass.type.type !== "any"}
                            <span
                              class="flow-type-badge"
                              title={flowTypeLabel(wiredPass.type)}
                            >
                              {compactTypeLabel(wiredPass.type)}
                            </span>
                          {/if}
                        </button>
                        {#if canEdit}
                          <button
                            type="button"
                            class="flow-node-action-btn danger"
                            aria-label={`Disconnect ${wiredPass.label} from ${pass.key || pass.id}`}
                            title="Disconnect"
                            onclick={() => ondisconnectedge(wiredPass.edgeId)}
                          >
                            <Icon name="close" size={13} />
                          </button>
                        {/if}
                      </div>
                    {:else if canEdit && onrequestvalue}
                      <div>
                        <button
                          type="button"
                          class="secondary small"
                          onclick={(event) =>
                            onrequestvalue(
                              node.id,
                              `pass:${pass.id}`,
                              event.currentTarget,
                            )}
                        >
                          <Icon name="plus" size={12} /> Connect outer value
                        </button>
                      </div>
                    {/if}
                  </div>
                {/each}
              </div>
            {/if}
          </div>

          <div class="flow-field">
            <label for={`${uid}-map-item`}>Item variable name</label>
            <input
              id={`${uid}-map-item`}
              type="text"
              maxlength="64"
              autocomplete="off"
              spellcheck="false"
              disabled={!canEdit}
              value={node.itemName}
              oninput={(e) => {
                const nextName = e.currentTarget.value;
                onupdate(node.id, (n) =>
                  isLoopContainerNode(n) ? { ...n, itemName: nextName } : n,
                );
              }}
            />
          </div>

          <div class="flow-field">
            <span class="flow-field-label">Result type</span>
            <div class="flow-field-row">
              <span class="flow-type-badge" title={flowTypeLabel(mapOutType)}>
                {compactTypeLabel(mapOutType)}
              </span>
              {#if isFilter}
                <span class="muted small">
                  Same item shape as {containerTitle} input
                </span>
              {/if}
            </div>
          </div>
        </div>
      {:else if node.kind === "map_input"}
        {@const parent = graph.nodes[node.parentLoopId]}
        {@const mapParent = isLoopContainerNode(parent) ? parent : null}
        {@const parentTitle =
          mapParent?.kind === "filter_list" ? "Filter List" : "Map List"}
        {@const passDef = mapParent
          ? (mapParent.passInputs ?? []).find((p) => p.id === node.inputId)
          : undefined}
        {@const inputType = mapParent
          ? resolveMapInputType(
              mapParent.id,
              node.inputId,
              graph,
              values,
              catalog,
            )
          : ({ type: "any" } as DslType)}
        {@const fieldOutputs = mapParent
          ? mapInputFieldOutputs(node, graph, values, catalog)
          : []}
        <div class="flow-inspector-section">
          <p class="muted small" style="margin: 0;">
            Pass-through value from the enclosing canvas. Manage its source wire
            on the outer
            <strong>{parentTitle}</strong> card.
          </p>
          {#if mapParent && passDef}
            <div class="flow-field">
              <label for={`${uid}-map-input-name`}>Input name</label>
              <input
                id={`${uid}-map-input-name`}
                type="text"
                maxlength="64"
                autocomplete="off"
                spellcheck="false"
                disabled={!canEdit}
                value={passDef.key}
                oninput={(e) => {
                  const nextName = e.currentTarget.value;
                  if (onrenamepassinput) {
                    onrenamepassinput(mapParent.id, passDef.id, nextName);
                  }
                }}
              />
            </div>
          {/if}
          <div class="flow-field">
            <span class="flow-field-label">Value type</span>
            <div class="flow-field-row">
              <span class="flow-type-badge" title={flowTypeLabel(inputType)}>
                {compactTypeLabel(inputType)}
              </span>
            </div>
          </div>
          {#if fieldOutputs.length > 0}
            <div class="flow-field">
              <span class="flow-field-label">Available fields</span>
              <ul
                class="flow-event-chips"
                aria-label="Pass-through input field outputs"
              >
                {#each fieldOutputs as fo (fo.portId)}
                  <li class="flow-event-chip">
                    <span>{fo.label}</span>
                    <span
                      class="flow-type-badge"
                      title={flowTypeLabel(fo.type)}
                    >
                      {compactTypeLabel(fo.type)}
                    </span>
                  </li>
                {/each}
              </ul>
            </div>
          {/if}
          {#if mapParent}
            <div>
              <button
                type="button"
                class="secondary small"
                onclick={() => {
                  if (onclosemap) onclosemap();
                  else onselectnode(mapParent.id);
                }}
              >
                Back to {parentTitle}
              </button>
            </div>
          {/if}
        </div>
      {:else if node.kind === "loop_start"}
        {@const parent = graph.nodes[node.parentLoopId]}
        {@const mapParent = isLoopContainerNode(parent) ? parent : null}
        {@const isFilter = mapParent?.kind === "filter_list"}
        {@const parentTitle = isFilter ? "Filter List" : "Map List"}
        {@const itemName = mapParent
          ? loopContainerItemName(mapParent)
          : "item"}
        {@const itemType = mapParent
          ? resolveLoopItemType(mapParent, graph, values, catalog)
          : undefined}
        {@const fieldOutputs = mapParent
          ? loopItemFieldOutputs(mapParent, graph, values, catalog)
          : []}
        <div class="flow-inspector-section">
          <p class="muted small" style="margin: 0;">
            {#if isFilter}
              Entry anchor for this Filter List. <strong>Always</strong> keeps
              every item by default; click <strong>+</strong> on the wire or
              connect <code>{itemName}</code> or its fields through conditions
              into <strong>Keep</strong> or <strong>Discard</strong>.
            {:else}
              Entry anchor for this Map List. Wire <code>{itemName}</code> or
              its fields through transforms into <strong>Mapped item</strong>.
            {/if}
          </p>
          <div class="flow-field">
            <span class="flow-field-label">Item output</span>
            <div class="flow-field-row">
              <code>{itemName}</code>
              <span
                class="flow-type-badge"
                title={flowTypeLabel(itemType ?? { type: "any" })}
              >
                {compactTypeLabel(itemType ?? { type: "any" })}
              </span>
            </div>
          </div>
          {#if fieldOutputs.length > 0}
            <div class="flow-field">
              <span class="flow-field-label">Available fields</span>
              <ul class="flow-event-chips" aria-label="List item field outputs">
                {#each fieldOutputs as fo (fo.portId)}
                  <li class="flow-event-chip">
                    <span>{fo.label}</span>
                    <span
                      class="flow-type-badge"
                      title={flowTypeLabel(fo.type)}
                    >
                      {compactTypeLabel(fo.type)}
                    </span>
                  </li>
                {/each}
              </ul>
            </div>
          {/if}
          {#if mapParent}
            <div>
              <button
                type="button"
                class="secondary small"
                onclick={() => {
                  if (onclosemap) onclosemap();
                  else onselectnode(mapParent.id);
                }}
              >
                Back to {parentTitle}
              </button>
            </div>
          {/if}
        </div>
      {:else if node.kind === "loop_end"}
        {@const parent = graph.nodes[node.parentLoopId]}
        {@const mapParent = isLoopContainerNode(parent) ? parent : null}
        {@const isFilter = mapParent?.kind === "filter_list"}
        {@const parentTitle = isFilter ? "Filter List" : "Map List"}
        {#if isFilter}
          {@const wiredKeep = wiredBoolInputInfo(node.id, "keep")}
          {@const wiredDiscard = wiredBoolInputInfo(node.id, "discard")}
          <div class="flow-inspector-section">
            <p class="muted small" style="margin: 0;">
              Exit anchor for this Filter List. Connect a Condition or Logic
              Gate to either
              <strong>Keep</strong> (retain matching items) or
              <strong>Discard</strong> (remove matching items).
            </p>
            <div class="flow-field">
              <span class="flow-field-label">Keep</span>
              {#if wiredKeep}
                <div class="flow-wired-pill-row">
                  <button
                    type="button"
                    class="flow-wire-target-btn"
                    onclick={() => onselectnode(wiredKeep.fromNodeId)}
                  >
                    <span>{wiredKeep.label}</span>
                  </button>
                  {#if canEdit}
                    <button
                      type="button"
                      class="flow-node-action-btn danger"
                      aria-label={`Disconnect ${wiredKeep.label} from Keep`}
                      title="Disconnect"
                      onclick={() => ondisconnectedge(wiredKeep.edgeId)}
                    >
                      <Icon name="close" size={13} />
                    </button>
                  {/if}
                </div>
                {#if canEdit && onflipfilterend && !wiredDiscard}
                  <div>
                    <button
                      type="button"
                      class="secondary small"
                      onclick={() => onflipfilterend(node.id, "discard")}
                    >
                      Switch to Discard
                    </button>
                  </div>
                {/if}
              {:else}
                <span class="muted small">Not connected</span>
              {/if}
            </div>
            <div class="flow-field">
              <span class="flow-field-label">Discard</span>
              {#if wiredDiscard}
                <div class="flow-wired-pill-row">
                  <button
                    type="button"
                    class="flow-wire-target-btn"
                    onclick={() => onselectnode(wiredDiscard.fromNodeId)}
                  >
                    <span>{wiredDiscard.label}</span>
                  </button>
                  {#if canEdit}
                    <button
                      type="button"
                      class="flow-node-action-btn danger"
                      aria-label={`Disconnect ${wiredDiscard.label} from Discard`}
                      title="Disconnect"
                      onclick={() => ondisconnectedge(wiredDiscard.edgeId)}
                    >
                      <Icon name="close" size={13} />
                    </button>
                  {/if}
                </div>
                {#if canEdit && onflipfilterend && !wiredKeep}
                  <div>
                    <button
                      type="button"
                      class="secondary small"
                      onclick={() => onflipfilterend(node.id, "keep")}
                    >
                      Switch to Keep
                    </button>
                  </div>
                {/if}
              {:else}
                <span class="muted small">Not connected</span>
              {/if}
            </div>
            {#if mapParent}
              <div>
                <button
                  type="button"
                  class="secondary small"
                  onclick={() => {
                    if (onclosemap) onclosemap();
                    else onselectnode(mapParent.id);
                  }}
                >
                  Back to {parentTitle}
                </button>
              </div>
            {/if}
          </div>
        {:else}
          {@const wiredOutput = wiredInputInfo(node.id, "result")}
          <div class="flow-inspector-section">
            <p class="muted small" style="margin: 0;">
              Exit anchor for this Map List. Connect the transformed value for
              each item to
              <strong>Output</strong>.
            </p>
            <WiredPortField
              label="Output"
              wired={wiredOutput}
              disabled={!canEdit}
              {onselectnode}
              ondisconnect={ondisconnectedge}
              onconnect={onrequestvalue
                ? (anchor) => onrequestvalue(node.id, "result", anchor)
                : undefined}
            />
            {#if mapParent}
              <div>
                <button
                  type="button"
                  class="secondary small"
                  onclick={() => {
                    if (onclosemap) onclosemap();
                    else onselectnode(mapParent.id);
                  }}
                >
                  Back to {parentTitle}
                </button>
              </div>
            {/if}
          </div>
        {/if}
      {:else}
        <ActionNodeForm
          {node}
          {graph}
          {values}
          {catalog}
          disabled={!canEdit}
          onchange={(next) => onupdate(node.id, () => next)}
          ondisconnect={ondisconnectedge}
          {onselectnode}
          onrequestvalue={onrequestvalue
            ? (portId, anchor) => onrequestvalue(node.id, portId, anchor)
            : undefined}
        />
      {/if}
    </div>
  </aside>
{/if}
