<script lang="ts" module>
  import {
    createTouchReleaseGuard,
    ensureActiveTouchTracking,
    readActiveTouchPointerIds,
  } from "@/lib/utils/activeTouchPointers";
  import {
    popOverlayHistory,
    pushOverlayHistory,
  } from "@/lib/navigation/overlayHistory";
  import {
    closeAllFloatingMenus,
    registerFloatingMenuCloser,
    unregisterFloatingMenuCloser,
  } from "@/lib/utils/floatingMenus";

  export { closeAllFloatingMenus };

  export type FloatingCloseReason =
    | "escape"
    | "outside"
    | "blur"
    | "tab"
    | "programmatic";
  const openMenuStack: symbol[] = [];
  const suppressedAnchorClicks = new WeakMap<HTMLElement, number>();

  export function suppressNextTriggerClick(anchor: HTMLElement): void {
    const expiresAt = Date.now() + 350;
    suppressedAnchorClicks.set(anchor, expiresAt);
    const blockClick = (event: MouseEvent) => {
      const deadline = suppressedAnchorClicks.get(anchor);
      window.removeEventListener("click", blockClick, true);
      if (!deadline || Date.now() > deadline) {
        suppressedAnchorClicks.delete(anchor);
        return;
      }
      if (event.target instanceof Node && anchor.contains(event.target)) {
        suppressedAnchorClicks.delete(anchor);
        event.preventDefault();
        event.stopPropagation();
      }
    };
    window.addEventListener("click", blockClick, true);
    setTimeout(() => {
      window.removeEventListener("click", blockClick, true);
      if (suppressedAnchorClicks.get(anchor) === expiresAt) {
        suppressedAnchorClicks.delete(anchor);
      }
    }, 400);
  }

  function supportsPopover(): boolean {
    return (
      typeof HTMLElement !== "undefined" &&
      typeof HTMLElement.prototype.showPopover === "function"
    );
  }

  function supportsAnchor(): boolean {
    return (
      typeof CSS !== "undefined" &&
      typeof CSS.supports === "function" &&
      CSS.supports("position-area: block-end")
    );
  }

  const SUPPORTS_FOCUSGROUP =
    typeof HTMLElement !== "undefined" && "focusGroup" in HTMLElement.prototype;
  let secondaryTrackingInstalled = false;
  let activeSecondaryPointerId: number | null = null;
  const secondaryReleaseCallbacks = new Set<() => void>();

  function flushSecondaryRelease(): void {
    activeSecondaryPointerId = null;
    if (secondaryReleaseCallbacks.size === 0) return;
    const callbacks = [...secondaryReleaseCallbacks];
    secondaryReleaseCallbacks.clear();
    setTimeout(() => {
      for (const callback of callbacks) callback();
    }, 0);
  }

  function ensureSecondaryPointerTracking(): void {
    ensureActiveTouchTracking();
    if (secondaryTrackingInstalled || typeof window === "undefined") return;
    secondaryTrackingInstalled = true;
    window.addEventListener(
      "pointerdown",
      (event: PointerEvent) => {
        if (event.button === 2 || (event.button === 0 && event.ctrlKey)) {
          activeSecondaryPointerId = event.pointerId;
        } else if (
          activeSecondaryPointerId !== null &&
          (event.buttons & 2) === 0 &&
          !event.ctrlKey
        ) {
          flushSecondaryRelease();
        }
      },
      true,
    );
    const onRelease = (event: PointerEvent) => {
      if (
        activeSecondaryPointerId !== null &&
        (event.pointerId === activeSecondaryPointerId || event.button === 2)
      ) {
        flushSecondaryRelease();
      }
    };
    window.addEventListener("pointerup", onRelease, true);
    window.addEventListener("pointercancel", onRelease, true);
    window.addEventListener(
      "pointermove",
      (event: PointerEvent) => {
        if (
          activeSecondaryPointerId !== null &&
          (event.buttons & 2) === 0 &&
          !((event.buttons & 1) !== 0 && event.ctrlKey)
        ) {
          flushSecondaryRelease();
        }
      },
      true,
    );
    window.addEventListener("contextmenu", (event: MouseEvent) => {
      if (
        activeSecondaryPointerId !== null &&
        (!event.defaultPrevented || ((event.buttons & 2) === 0 && !event.ctrlKey))
      ) {
        flushSecondaryRelease();
      }
    });
    window.addEventListener(
      "keydown",
      (event: KeyboardEvent) => {
        if (
          activeSecondaryPointerId !== null &&
          event.key !== "Control" &&
          secondaryReleaseCallbacks.size === 0
        ) {
          activeSecondaryPointerId = null;
        }
      },
      true,
    );
    window.addEventListener("blur", () => {
      if (activeSecondaryPointerId !== null) flushSecondaryRelease();
    });
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", () => {
        if (document.hidden && activeSecondaryPointerId !== null) {
          flushSecondaryRelease();
        }
      });
    }
  }

  ensureSecondaryPointerTracking();
</script>

<script lang="ts">
  import { onDestroy, tick, untrack, type Snippet } from "svelte";
  import {
    positionFloatingPanel,
    positionFloatingPoint,
    positionFloatingRect,
    type FloatingPanelHandle,
    type FloatingPlacement,
    type FloatingPoint,
  } from "@/lib/utils/floatingPanel";

  interface Props {
    anchor?: HTMLElement | null | (() => HTMLElement | null);

    anchorSelector?: string;

    anchorRect?: Pick<
      DOMRect,
      "left" | "right" | "top" | "bottom" | "width" | "height"
    > | null;

    anchorFallbackRect?: Pick<
      DOMRect,
      "left" | "right" | "top" | "bottom" | "width" | "height"
    > | null;

    point?: FloatingPoint | null;

    placement?: FloatingPlacement;

    mode?: "menu" | "panel" | "dialog" | "group" | "listbox";

    initialFocus?: "first" | "container" | "none";

    restoreFocus?: "escape" | "always" | "none";

    returnFocusTo?: HTMLElement | null | (() => HTMLElement | null);

    closeOnBlur?: boolean;

    closeOnOutsidePress?: boolean;

    closeOnEscape?: boolean;

    keepFocus?: readonly (HTMLElement | string | null | undefined)[];

    width?: "auto" | "anchor" | "panel";
    minWidth?: number;
    gap?: number;
    margin?: number;
    avoidTopbar?: boolean;

    bounds?: () => DOMRect | null;

    title?: string;
    id?: string;
    class?: string;
    ariaLabel?: string;
    ariaLabelledBy?: string;
    ariaDescribedBy?: string;

    popoverMode?: "auto" | "manual";

    positioning?: "auto" | "js";

    topLayer?: boolean;

    pushHistory?: boolean;

    blockContextMenu?: boolean;

    element?: HTMLDivElement | null;

    open?: boolean;

    onopen?: () => void;
    onclose: (reason: FloatingCloseReason) => void;
    children: Snippet;
  }

  let {
    anchor = null,
    anchorSelector,
    anchorRect = null,
    anchorFallbackRect = null,
    point = null,
    placement = "bottom-start",
    mode = "menu",
    initialFocus,
    restoreFocus = "escape",
    returnFocusTo = null,
    closeOnBlur = true,
    closeOnOutsidePress = true,
    closeOnEscape = true,
    keepFocus = [],
    width = "auto",
    minWidth,
    gap = 4,
    margin = 8,
    avoidTopbar = true,
    bounds,
    title = "",
    id,
    class: className = "",
    ariaLabel,
    ariaLabelledBy,
    ariaDescribedBy,
    popoverMode = "auto",
    positioning = "auto",
    topLayer = true,
    pushHistory = true,
    blockContextMenu = false,
    element = $bindable<HTMLDivElement | null>(null),
    open,
    onopen,
    onclose,
    children,
  }: Props = $props();

  const uid = $props.id();
  const stackToken = Symbol("floating-menu");
  const anchorCssName = `--fm-${uid.replace(/[^a-zA-Z0-9_-]/g, "")}`;

  let menuEl = $state<HTMLDivElement | null>(null);
  let menuGroupEl = $state<HTMLDivElement | null>(null);
  let pointAnchorEl = $state<HTMLSpanElement | null>(null);
  let isActive = false;
  let overlayHistoryToken: number | null = null;
  let openedByNativeToggle = false;
  let readyForFocusClose = false;
  let touchHoldManual = $state(false);
  let isTouchReleaseGuarded = () => false;
  type AnchorBox = Pick<
    DOMRect,
    "left" | "right" | "top" | "bottom" | "width" | "height"
  >;

  let jsPlacement: FloatingPanelHandle | null = null;
  let anchoredElement: HTMLElement | null = null;
  let markedAnchorElement: HTMLElement | null = null;
  let prevAnchorCssName: string | null = null;
  let lastAnchorRect: AnchorBox | null = null;
  let frozenAnchorRect: AnchorBox | null = null;

  const isControlled = $derived(open !== undefined);
  const isOpen = $derived(open ?? true);
  const usePopover = $derived(topLayer && supportsPopover());
  const effectivePopoverMode = $derived(
    touchHoldManual ? "manual" : popoverMode,
  );
  const effectiveInitialFocus = $derived(
    initialFocus ?? (mode === "menu" ? "container" : "none"),
  );

  function resolveAnchorElement(): HTMLElement | null {
    if (typeof anchor === "function") return anchor();
    if (anchor instanceof HTMLElement) return anchor;
    if (anchorSelector && typeof document !== "undefined") {
      return document.querySelector<HTMLElement>(anchorSelector);
    }
    return null;
  }

  function resolveReturnFocus(): HTMLElement | null {
    if (typeof returnFocusTo === "function") return returnFocusTo();
    if (returnFocusTo instanceof HTMLElement) return returnFocusTo;
    return resolveAnchorElement();
  }
  function hasContainLayoutAncestor(el: HTMLElement | null): boolean {
    if (!el || typeof getComputedStyle !== "function") return false;
    let node: HTMLElement | null = el;
    while (node && node !== document.documentElement) {
      const contain = getComputedStyle(node).contain;
      if (contain && /\b(layout|strict|content)\b/.test(contain)) {
        return true;
      }
      node = node.parentElement;
    }
    return false;
  }

  function hasTransformAncestor(el: HTMLElement | null): boolean {
    if (!el || typeof getComputedStyle !== "function") return false;
    let node: HTMLElement | null = el;
    while (node && node !== document.documentElement) {
      const style = getComputedStyle(node);
      if (
        (style.transform && style.transform !== "none") ||
        (style.translate && style.translate !== "none") ||
        (style.scale && style.scale !== "none") ||
        (style.rotate && style.rotate !== "none")
      ) {
        return true;
      }
      node = node.parentElement;
    }
    return false;
  }

  function snapshotBox(
    rect: AnchorBox | null | undefined,
  ): AnchorBox | null {
    if (!rect || (rect.width <= 0 && rect.height <= 0)) return null;
    return {
      left: rect.left,
      right: rect.right,
      top: rect.top,
      bottom: rect.bottom,
      width: rect.width,
      height: rect.height,
    };
  }

  function readVisibleAnchorBox(el: HTMLElement | null): AnchorBox | null {
    if (!el || !el.isConnected) return null;
    if (
      typeof getComputedStyle === "function" &&
      getComputedStyle(el).display === "none"
    ) {
      return null;
    }
    return snapshotBox(el.getBoundingClientRect());
  }

  function isAnchorMissingOrHidden(
    el: HTMLElement | null,
    hadVisibleBox: boolean,
  ): boolean {
    if (!el || !el.isConnected) return true;
    if (
      typeof getComputedStyle === "function" &&
      getComputedStyle(el).display === "none"
    ) {
      return true;
    }
    if (hadVisibleBox) {
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 && rect.height <= 0) return true;
    }
    return false;
  }

  function markAnchorOpen(el: HTMLElement | null): void {
    if (markedAnchorElement === el) return;
    if (markedAnchorElement) {
      delete markedAnchorElement.dataset.floatingAnchorOpen;
      markedAnchorElement = null;
    }
    if (el && el.isConnected) {
      el.dataset.floatingAnchorOpen = "";
      markedAnchorElement = el;
    }
  }

  function releaseMarkedAnchor(): void {
    if (markedAnchorElement) {
      delete markedAnchorElement.dataset.floatingAnchorOpen;
      markedAnchorElement = null;
    }
  }

  function isVisualViewportConstrained(): boolean {
    if (typeof window === "undefined") return false;
    const vv = window.visualViewport;
    if (!vv) return false;
    return (
      vv.height < window.innerHeight - 24 ||
      vv.width < window.innerWidth - 24 ||
      Math.abs(vv.offsetTop) > 1 ||
      Math.abs(vv.offsetLeft) > 1 ||
      (vv.scale ?? 1) > 1.01
    );
  }

  function isCssAnchored(): boolean {
    if (
      positioning === "js" ||
      !usePopover ||
      !supportsAnchor() ||
      bounds ||
      anchorRect ||
      frozenAnchorRect ||
      isVisualViewportConstrained()
    ) {
      return false;
    }
    const anchorEl = resolveAnchorElement();
    if (anchorEl) {
      if (isAnchorMissingOrHidden(anchorEl, lastAnchorRect !== null)) {
        return false;
      }
      return (
        !hasTransformAncestor(anchorEl) && !hasContainLayoutAncestor(anchorEl)
      );
    }
    if (point) {
      return (
        !hasTransformAncestor(pointAnchorEl) &&
        !hasContainLayoutAncestor(pointAnchorEl)
      );
    }
    return false;
  }

  function isOwnedNode(target: Node | null): boolean {
    if (!target) return false;
    if (menuEl?.contains(target)) return true;
    const anchorEl = resolveAnchorElement();
    if (anchorEl?.contains(target)) return true;
    for (const entry of keepFocus) {
      if (!entry) continue;
      if (typeof entry === "string") {
        const targetEl =
          target instanceof Element ? target : target.parentElement;
        if (targetEl?.closest(entry)) return true;
      } else if (entry instanceof HTMLElement && entry.contains(target)) {
        return true;
      }
    }
    return false;
  }

  function isTopmost(): boolean {
    return openMenuStack[openMenuStack.length - 1] === stackToken;
  }

  function menuItems(): HTMLElement[] {
    if (!menuEl) return [];
    const selector =
      '[role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"], button:not([data-floating-menu-ignore]), a[href]';
    return [...menuEl.querySelectorAll<HTMLElement>(selector)].filter((el) => {
      if (
        el.hasAttribute("disabled") ||
        el.getAttribute("aria-disabled") === "true"
      ) {
        return false;
      }
      if (el.closest("[data-floating-menu-root]") !== menuEl) return false;
      return true;
    });
  }

  function releaseAnchorName(): void {
    if (anchoredElement) {
      if (prevAnchorCssName) {
        anchoredElement.style.setProperty("anchor-name", prevAnchorCssName);
      } else {
        anchoredElement.style.removeProperty("anchor-name");
      }
      anchoredElement = null;
      prevAnchorCssName = null;
    }
  }

  function isNativePopoverOpen(): boolean {
    if (!usePopover || !menuEl) return false;
    try {
      return menuEl.matches(":popover-open");
    } catch {
      return menuEl.classList.contains(":popover-open");
    }
  }

  function showNativePopover(): void {
    if (!usePopover || !menuEl || isNativePopoverOpen()) return;
    const source = frozenAnchorRect
      ? undefined
      : (resolveAnchorElement() ?? pointAnchorEl ?? undefined);
    try {
      (
        menuEl as HTMLDivElement & {
          showPopover(options?: { source?: HTMLElement }): void;
        }
      ).showPopover(source ? { source } : undefined);
    } catch {}
  }

  function hideNativePopover(): void {
    if (!usePopover || !menuEl) return;
    if (!isNativePopoverOpen()) return;
    try {
      menuEl.hidePopover();
    } catch {}
  }

  function popFromStack(): void {
    const index = openMenuStack.lastIndexOf(stackToken);
    if (index >= 0) openMenuStack.splice(index, 1);
    unregisterFloatingMenuCloser(stackToken);
  }

  function releaseOverlayHistory(): void {
    const token = overlayHistoryToken;
    overlayHistoryToken = null;
    popOverlayHistory(token);
  }

  function requestClose(reason: FloatingCloseReason): void {
    if (!isActive) return;
    isActive = false;
    popFromStack();
    releaseOverlayHistory();
    const shouldRestore =
      restoreFocus === "always" ||
      (restoreFocus === "escape" && reason === "escape");
    const returnTarget = shouldRestore ? resolveReturnFocus() : null;
    const anchorEl = resolveAnchorElement();
    hideNativePopover();
    if (
      !shouldRestore &&
      reason !== "tab" &&
      anchorEl &&
      document.activeElement === anchorEl
    ) {
      anchorEl.blur();
    }
    if (reason === "programmatic" && anchorEl) {
      suppressNextTriggerClick(anchorEl);
    }
    onclose(reason);
    if (returnTarget && returnTarget.isConnected) {
      returnTarget.focus({ preventScroll: true });
    }
  }

  function syncPointAnchorStyle(): void {
    if (!pointAnchorEl || !point) return;
    if (point.right !== undefined) {
      pointAnchorEl.style.left = `${Math.max(0, window.innerWidth - point.right)}px`;
    } else {
      pointAnchorEl.style.left = `${point.x}px`;
    }
    pointAnchorEl.style.top = `${point.y}px`;
  }

  function prepareCssAnchor(): boolean {
    jsPlacement?.destroy();
    jsPlacement = null;
    releaseAnchorName();
    if (!menuEl) return false;

    const anchorEl = resolveAnchorElement();
    if (!isCssAnchored()) {
      menuEl.dataset.floatingAnchored = "js";
      delete menuEl.dataset.floatingWidth;
      menuEl.style.removeProperty("position-anchor");
      return false;
    }

    menuEl.dataset.floatingAnchored = "css";
    const targetAnchor = anchorEl ?? pointAnchorEl;
    if (targetAnchor) {
      if (targetAnchor === pointAnchorEl) {
        syncPointAnchorStyle();
      }
      const computedAnchor =
        typeof getComputedStyle === "function"
          ? getComputedStyle(targetAnchor)
              .getPropertyValue("anchor-name")
              .trim()
          : "";
      const existing =
        targetAnchor.style.getPropertyValue("anchor-name").trim() ||
        (computedAnchor && computedAnchor !== "none" ? computedAnchor : "");
      if (existing) {
        menuEl.style.setProperty("position-anchor", existing);
      } else {
        anchoredElement = targetAnchor;
        prevAnchorCssName = "";
        targetAnchor.style.setProperty("anchor-name", anchorCssName);
        menuEl.style.setProperty("position-anchor", anchorCssName);
      }
    }
    if (width === "anchor") {
      menuEl.dataset.floatingWidth = "anchor";
    } else {
      delete menuEl.dataset.floatingWidth;
    }
    menuEl.style.left = "";
    menuEl.style.top = "";
    menuEl.style.right = "";
    menuEl.style.bottom = "";
    menuEl.style.width = "";
    menuEl.style.maxHeight = "";
    menuEl.style.maxWidth = "";
    return true;
  }

  function setupJsPositioning(): void {
    jsPlacement?.destroy();
    jsPlacement = null;
    if (!menuEl) return;

    if (frozenAnchorRect) {
      const pinned = frozenAnchorRect;
      jsPlacement = positionFloatingRect(menuEl, () => pinned, {
        width,
        minWidth,
        placement,
        gap,
        margin,
        avoidTopbar,
        bounds,
        sync: true,
      });
      return;
    }

    const anchorEl = resolveAnchorElement();
    if (anchorEl) {
      jsPlacement = positionFloatingPanel(menuEl, resolveAnchorElement, {
        width,
        minWidth,
        placement,
        gap,
        margin,
        avoidTopbar,
        bounds,
        sync: true,
      });
    } else if (anchorRect) {
      jsPlacement = positionFloatingRect(menuEl, () => anchorRect, {
        width,
        minWidth,
        placement,
        gap,
        margin,
        avoidTopbar,
        bounds,
        sync: true,
      });
    } else if (point) {
      jsPlacement = positionFloatingPoint(menuEl, () => point, {
        width,
        minWidth,
        placement: point.right !== undefined ? "bottom-end" : placement,
        gap: 0,
        margin,
        avoidTopbar,
        bounds,
        sync: true,
      });
    }
  }

  function pinToLastAnchorRect(): void {
    if (!menuEl || frozenAnchorRect || !lastAnchorRect) return;
    frozenAnchorRect = { ...lastAnchorRect };
    releaseAnchorName();
    releaseMarkedAnchor();
    menuEl.dataset.floatingAnchored = "js";
    delete menuEl.dataset.floatingWidth;
    menuEl.style.removeProperty("position-anchor");
    setupJsPositioning();
  }

  $effect(() => {
    element = menuEl;
  });
  $effect(() => {
    if (!menuEl) return;
    const _pt = point;
    const _rect = anchorRect;
    const _pl = placement;
    if (_pt) {
      syncPointAnchorStyle();
      jsPlacement?.refresh();
    } else if (_rect) {
      jsPlacement?.refresh();
    }
    if (_pl && menuEl) {
      menuEl.dataset.floatingPlacement =
        _pt?.right !== undefined ? "bottom-end" : _pl;
    }
  });
  $effect(() => {
    const el = menuEl;
    if (!el) return;
    const onPopoverToggle = (event: Event) => {
      const next = (event as Event & { newState?: string }).newState;
      if (next === "open" && !isOpen) {
        openedByNativeToggle = true;
        onopen?.();
      } else if (next === "closed" && isActive) {
        requestClose("outside");
      }
    };
    el.addEventListener("toggle", onPopoverToggle);
    return () => {
      el.removeEventListener("toggle", onPopoverToggle);
    };
  });
  $effect(() => {
    const el = menuEl;
    if (!isOpen || !el) {
      isActive = false;
      openedByNativeToggle = false;
      readyForFocusClose = false;
      isTouchReleaseGuarded = () => false;
      lastAnchorRect = null;
      frozenAnchorRect = null;
      popFromStack();
      jsPlacement?.destroy();
      jsPlacement = null;
      releaseAnchorName();
      releaseMarkedAnchor();
      hideNativePopover();
      touchHoldManual = false;
      return;
    }

    isActive = true;
    readyForFocusClose = false;
    frozenAnchorRect = null;
    const openingTouchIds = readActiveTouchPointerIds();
    const useTouchHoldManual =
      usePopover &&
      popoverMode === "auto" &&
      !openedByNativeToggle &&
      openingTouchIds.size > 0;
    const activePopoverMode = useTouchHoldManual ? "manual" : popoverMode;
    if (useTouchHoldManual) {
      touchHoldManual = true;
      if (el.getAttribute("popover") !== "manual") {
        el.setAttribute("popover", "manual");
      }
    } else {
      touchHoldManual = false;
      if (usePopover && el.getAttribute("popover") !== popoverMode) {
        el.setAttribute("popover", popoverMode);
      }
    }
    const initialAnchorEl = untrack(() => resolveAnchorElement());
    markAnchorOpen(initialAnchorEl);
    lastAnchorRect =
      readVisibleAnchorBox(initialAnchorEl) ?? snapshotBox(anchorFallbackRect);
    if (
      initialAnchorEl &&
      isAnchorMissingOrHidden(initialAnchorEl, lastAnchorRect !== null) &&
      lastAnchorRect
    ) {
      frozenAnchorRect = { ...lastAnchorRect };
    }
    if (!openMenuStack.includes(stackToken)) {
      openMenuStack.push(stackToken);
    }
    if (pushHistory && overlayHistoryToken === null) {
      overlayHistoryToken = pushOverlayHistory(() => requestClose("escape"));
    }
    registerFloatingMenuCloser(stackToken, () => requestClose("programmatic"));
    let cancelled = false;
    let pendingSecondaryOpen: (() => void) | null = null;
    const cssAnchored = untrack(() => prepareCssAnchor());

    const syncAnchorAvailability = () => {
      if (!isActive || frozenAnchorRect || !initialAnchorEl) return;
      if (isAnchorMissingOrHidden(initialAnchorEl, lastAnchorRect !== null)) {
        pinToLastAnchorRect();
        return;
      }
      const nextBox = readVisibleAnchorBox(initialAnchorEl);
      if (nextBox) {
        lastAnchorRect = nextBox;
      }
    };

    const anchorResizeObserver =
      initialAnchorEl && typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(syncAnchorAvailability)
        : null;
    if (anchorResizeObserver && initialAnchorEl) {
      anchorResizeObserver.observe(initialAnchorEl);
    }

    const anchorMutationObserver =
      initialAnchorEl && typeof MutationObserver !== "undefined"
        ? new MutationObserver(syncAnchorAvailability)
        : null;
    if (anchorMutationObserver && initialAnchorEl) {
      const rootNode = initialAnchorEl.ownerDocument?.body;
      if (rootNode) {
        anchorMutationObserver.observe(rootNode, {
          childList: true,
          subtree: true,
        });
      }
      let cursor: HTMLElement | null = initialAnchorEl;
      while (cursor && cursor !== initialAnchorEl.ownerDocument?.documentElement) {
        anchorMutationObserver.observe(cursor, {
          attributes: true,
          attributeFilter: ["style", "class", "hidden"],
        });
        cursor = cursor.parentElement;
      }
    }

    const onViewportChange = () => {
      syncAnchorAvailability();
      if (!isActive || !menuEl || frozenAnchorRect) return;
      const currentlyCss = menuEl.dataset.floatingAnchored === "css";
      const wantsCss = isCssAnchored();
      if (currentlyCss !== wantsCss) {
        if (!prepareCssAnchor()) {
          setupJsPositioning();
        }
      } else if (!currentlyCss) {
        jsPlacement?.refresh();
      }
    };
    const visualViewport =
      typeof window !== "undefined" ? window.visualViewport : null;
    if (initialAnchorEl) {
      window.addEventListener("scroll", onViewportChange, true);
    }
    window.addEventListener("resize", onViewportChange);
    visualViewport?.addEventListener("resize", onViewportChange);
    visualViewport?.addEventListener("scroll", onViewportChange);

    const finishOpen = () => {
      if (cancelled || !isActive) return;
      if (openedByNativeToggle) {
        openedByNativeToggle = false;
      } else {
        showNativePopover();
      }
      if (!cssAnchored) {
        untrack(() => setupJsPositioning());
      }

      const containerFocusTarget =
        mode === "menu" && menuGroupEl ? menuGroupEl : el;
      if (effectiveInitialFocus === "first") {
        const first = menuItems()[0];
        if (first) first.focus({ preventScroll: true });
        else containerFocusTarget.focus({ preventScroll: true });
      } else if (effectiveInitialFocus === "container") {
        containerFocusTarget.focus({ preventScroll: true });
      }
      queueMicrotask(() => {
        if (!cancelled && isActive) readyForFocusClose = true;
      });
    };

    let secondaryFallbackTimer: ReturnType<typeof setTimeout> | null = null;
    if (
      usePopover &&
      popoverMode === "auto" &&
      !openedByNativeToggle &&
      activeSecondaryPointerId !== null
    ) {
      pendingSecondaryOpen = () => {
        if (secondaryFallbackTimer !== null) {
          clearTimeout(secondaryFallbackTimer);
          secondaryFallbackTimer = null;
        }
        pendingSecondaryOpen = null;
        finishOpen();
      };
      secondaryReleaseCallbacks.add(pendingSecondaryOpen);
      secondaryFallbackTimer = setTimeout(() => {
        secondaryFallbackTimer = null;
        if (pendingSecondaryOpen) {
          flushSecondaryRelease();
        }
      }, 150);
    } else {
      finishOpen();
    }

    const touchReleaseGuard = createTouchReleaseGuard(openingTouchIds);
    isTouchReleaseGuarded = touchReleaseGuard.isGuarded;

    const onPointerDown = (event: PointerEvent) => {
      if (!isActive || !closeOnOutsidePress) return;
      const target = event.target as Node | null;
      if (!target) return;
      if (el.contains(target)) return;

      const anchorEl = resolveAnchorElement();
      if (anchorEl?.contains(target)) {
        if (
          usePopover &&
          activePopoverMode === "auto" &&
          !anchorEl.hasAttribute("popovertarget") &&
          !anchorEl.hasAttribute("commandfor")
        ) {
          suppressNextTriggerClick(anchorEl);
        }
        return;
      }

      if (isOwnedNode(target)) return;
      if (!isTopmost()) return;
      requestClose("outside");
    };

    const onWindowKeydown = (event: KeyboardEvent) => {
      if (!isActive || !isTopmost() || event.defaultPrevented) return;
      if (event.key === "Escape" && closeOnEscape) {
        if (document.querySelector("dialog:modal")) return;
        const targetEl =
          event.target instanceof Element
            ? event.target
            : event.target instanceof Node
              ? event.target.parentElement
              : null;
        if (targetEl?.closest(".popup-form")) return;
        const openPopover = targetEl?.closest("[popover]:popover-open");
        if (openPopover && openPopover !== el && !el.contains(openPopover)) {
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        requestClose("escape");
      }
    };

    const onDocumentFocusIn = (event: FocusEvent) => {
      if (!isActive || !closeOnBlur || !readyForFocusClose || !isTopmost())
        return;
      const target = event.target as Node | null;
      if (isOwnedNode(target)) return;
      if (touchReleaseGuard.isGuarded()) {
        const containerFocusTarget =
          mode === "menu" && menuGroupEl ? menuGroupEl : el;
        containerFocusTarget.focus({ preventScroll: true });
        return;
      }
      requestClose("blur");
    };

    window.addEventListener("pointerdown", onPointerDown, true);
    el.addEventListener("keydown", handleKeydown);
    window.addEventListener("keydown", onWindowKeydown, true);
    document.addEventListener("focusin", onDocumentFocusIn, true);

    return () => {
      cancelled = true;
      touchReleaseGuard.clear();
      isTouchReleaseGuarded = () => false;
      if (secondaryFallbackTimer !== null) {
        clearTimeout(secondaryFallbackTimer);
        secondaryFallbackTimer = null;
      }
      if (pendingSecondaryOpen) {
        secondaryReleaseCallbacks.delete(pendingSecondaryOpen);
        pendingSecondaryOpen = null;
      }
      isActive = false;
      readyForFocusClose = false;
      lastAnchorRect = null;
      frozenAnchorRect = null;
      popFromStack();
      releaseOverlayHistory();
      anchorResizeObserver?.disconnect();
      anchorMutationObserver?.disconnect();
      if (initialAnchorEl) {
        window.removeEventListener("scroll", onViewportChange, true);
      }
      window.removeEventListener("resize", onViewportChange);
      visualViewport?.removeEventListener("resize", onViewportChange);
      visualViewport?.removeEventListener("scroll", onViewportChange);
      window.removeEventListener("pointerdown", onPointerDown, true);
      el.removeEventListener("keydown", handleKeydown);
      window.removeEventListener("keydown", onWindowKeydown, true);
      document.removeEventListener("focusin", onDocumentFocusIn, true);
      jsPlacement?.destroy();
      jsPlacement = null;
      releaseAnchorName();
      releaseMarkedAnchor();
      hideNativePopover();
      if (useTouchHoldManual) {
        touchHoldManual = false;
        if (el.getAttribute("popover") !== popoverMode) {
          el.setAttribute("popover", popoverMode);
        }
      }
    };
  });

  onDestroy(() => {
    isActive = false;
    isTouchReleaseGuarded = () => false;
    lastAnchorRect = null;
    frozenAnchorRect = null;
    popFromStack();
    releaseOverlayHistory();
    jsPlacement?.destroy();
    jsPlacement = null;
    releaseAnchorName();
    releaseMarkedAnchor();
    hideNativePopover();
  });

  function handleKeydown(event: KeyboardEvent): void {
    if (!isActive) return;
    if (event.key === "Escape" && closeOnEscape) {
      event.preventDefault();
      event.stopPropagation();
      requestClose("escape");
      return;
    }
    if (mode !== "menu") return;

    if (event.key === "Tab") {
      const anchorEl = resolveAnchorElement();
      if (anchorEl && anchorEl.isConnected) {
        anchorEl.focus({ preventScroll: true });
      }
      requestClose("tab");
      return;
    }

    const hasExplicitMenuitemRoles =
      menuEl?.querySelector(
        '[role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"]',
      ) !== null;
    const isNavKey =
      event.key === "Home" ||
      event.key === "End" ||
      ((!SUPPORTS_FOCUSGROUP || hasExplicitMenuitemRoles) &&
        (event.key === "ArrowDown" || event.key === "ArrowUp"));
    if (!isNavKey) return;

    const items = menuItems();
    if (items.length === 0) return;
    event.preventDefault();
    event.stopPropagation();
    const current = items.indexOf(document.activeElement as HTMLElement);
    const next =
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? items.length - 1
          : current === -1
            ? event.key === "ArrowUp"
              ? items.length - 1
              : 0
            : (current + (event.key === "ArrowUp" ? -1 : 1) + items.length) %
              items.length;
    items[next]?.focus({ preventScroll: true });
  }

  function handleFocusOut(event: FocusEvent): void {
    if (!isActive || !closeOnBlur || isTouchReleaseGuarded()) return;
    const next = event.relatedTarget as Node | null;
    if (next !== null) {
      if (isOwnedNode(next)) return;
      requestClose("blur");
      return;
    }
    void tick().then(() => {
      if (!isActive || !closeOnBlur || isTouchReleaseGuarded()) return;
      const active = document.activeElement;
      if (active && active !== document.body && !isOwnedNode(active)) {
        requestClose("blur");
      }
    });
  }

  function handlePointerMove(event: PointerEvent): void {
    if (mode !== "menu" || event.pointerType !== "mouse") return;
    const item = (event.target as Element | null)?.closest<HTMLElement>(
      '[role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"], button:not([data-floating-menu-ignore])',
    );
    if (
      item &&
      item.closest("[data-floating-menu-root]") === menuEl &&
      !item.hasAttribute("disabled") &&
      item.getAttribute("aria-disabled") !== "true" &&
      document.activeElement !== item
    ) {
      const hit =
        typeof document.elementFromPoint === "function"
          ? document.elementFromPoint(event.clientX, event.clientY)
          : null;
      if (hit && !item.contains(hit)) return;
      item.focus({ preventScroll: true });
    }
  }

  const focusgroupAttrs = $derived<Record<string, string>>(
    mode === "menu" ? { focusgroup: "menu nomemory" } : {},
  );

  const containerRole = $derived(
    mode === "menu"
      ? undefined
      : mode === "dialog"
        ? "dialog"
        : mode === "listbox"
          ? "listbox"
          : "group",
  );

  const resolvedAriaLabel = $derived(
    ariaLabelledBy
      ? undefined
      : ariaLabel || (mode === "menu" ? "Actions" : undefined),
  );

  const effectivePlacement = $derived(
    point?.right !== undefined ? "bottom-end" : placement,
  );
</script>

{#if point && !anchor && !anchorSelector}
  <span
    bind:this={pointAnchorEl}
    class="floating-menu-point-anchor"
    aria-hidden="true"
  ></span>
{/if}

<div
  bind:this={menuEl}
  {id}
  class={`floating-menu ${mode === "menu" ? "context-menu" : "floating-panel"} ${className}`.trim()}
  data-floating-menu-root=""
  data-floating-mode={mode}
  data-floating-placement={effectivePlacement}
  popover={topLayer && (usePopover || isControlled)
    ? effectivePopoverMode
    : undefined}
  hidden={!usePopover && !isOpen ? true : undefined}
  style:display={!usePopover && isControlled && isOpen ? "flex" : undefined}
  role={containerRole}
  aria-label={mode === "menu" ? undefined : resolvedAriaLabel}
  aria-labelledby={mode === "menu" ? undefined : ariaLabelledBy}
  aria-describedby={mode === "menu" ? undefined : ariaDescribedBy}
  tabindex="-1"
  style:--floating-gap={`${point && !anchor && !anchorSelector ? 0 : gap}px`}
  onfocusout={handleFocusOut}
  onpointermove={handlePointerMove}
  oncontextmenu={blockContextMenu
    ? (event) => {
        event.preventDefault();
        event.stopPropagation();
      }
    : undefined}
>
  {#if title}<div class="context-menu-title">{title}</div>{/if}
  {#if mode === "menu"}
        <div
      bind:this={menuGroupEl}
      class="floating-menu-group"
      role="menu"
      tabindex="-1"
      aria-label={resolvedAriaLabel}
      aria-labelledby={ariaLabelledBy}
      aria-describedby={ariaDescribedBy}
      {...focusgroupAttrs}
    >
      {@render children()}
    </div>
  {:else}
    {@render children()}
  {/if}
</div>
