<script lang="ts" module>
  import type { Viewport } from "@/lib/models/canvas/canvas";
  const viewports = new Map<string, Viewport>();
  const takenSelections = new Map<string, number>();
  const EMPTY_IDS: ReadonlySet<string> = new Set();
  let lastCanvasClipboard: { payload: string; plain: string } | null = null;
</script>

<script lang="ts">
  import "@/styles/canvas.css";
  import { onDestroy, type Snippet, tick, untrack } from "svelte";
  import {
    type AwarenessCanvasDrag,
    type AwarenessCanvasSelection,
    type AwarenessCanvasView,
    type AwarenessPointer,
    type AwarenessPresence,
    CANVAS_DRAG_PING_MS,
    CANVAS_DRAG_TTL_MS,
    type CanvasDragOwner,
    type CanvasDragPayload,
    findWinningConflictingDrag,
  } from "@/lib/collab/awareness";
  import BlockLayoutFooter from "@/lib/components/common/BlockLayoutFooter.svelte";
  import BlockResizeHandle from "@/lib/components/common/BlockResizeHandle.svelte";
  import HistoryControls from "@/lib/components/common/HistoryControls.svelte";
  import Icon from "@/lib/components/common/Icon.svelte";
  import MemberAvatar from "@/lib/components/common/MemberAvatar.svelte";
  import PresenceAvatars from "@/lib/components/common/PresenceAvatars.svelte";
  import ZoomControl from "@/lib/components/common/ZoomControl.svelte";
  import PropertyValueEditor from "@/lib/components/properties/PropertyValueEditor.svelte";
  import {
    BLOCK_HEIGHT_STEP,
    BLOCK_WIDTH_STEP,
    type BlockAlign,
    blockContainerMaxWidth,
    clampBlockWidth,
    onActiveResizeBlockChange,
    readBlockAlign,
    readBlockWidth,
    saveBlockAlign,
    saveBlockWidth,
    setActiveResizeBlock,
  } from "@/lib/table/blockLayout";
  import {
    arrowEndpointSpan,
    type ArrowRoute,
    type ArrowRouteCache,
    blockIdsInViewport,
    boundsOf,
    CANVAS_DEFAULTS,
    CANVAS_LOD_BIT,
    CANVAS_LOD_MAX_DETAIL_SELECTION,
    CANVAS_MAX_HEIGHT,
    CANVAS_MIN_HEIGHT,
    CANVAS_VIRTUAL_OVERSCAN_PX,
    type CanvasArrowStyle,
    type CanvasChange,
    type CanvasLayerMove,
    type CanvasLink,
    type CanvasLodCache,
    type CanvasObject,
    type CanvasObjectInit,
    type CanvasProperty,
    type CanvasShape,
    type CanvasSnapGuide,
    type CanvasStyle,
    type CanvasValues,
    canvasBlockNamedApart,
    canvasViewportRect,
    fitTextBox,
    followViewport,
    leastUsedInk,
    type Point,
    pruneCanvasLodCache,
    readCanvasLodBit,
    readCanvasStyle,
    type Rect,
    recenter,
    rectFromPoints,
    rectsIntersect,
    resolveArrowElbowSimplified,
    resolveBlockSkeleton,
    resolveCachedArrowRoutes,
    revealViewport,
    roundCanvas,
    routeArrow,
    routeSimplifiedElbowArrow,
    sameObjectList,
    sameStringSet,
    shouldRefreshCullRect,
    stepZoom,
    toCanvasPoint,
    viewOf,
    visibleCanvasObjects,
    withGroups,
    zoomAt,
  } from "@/lib/models/canvas/canvas";
  import {
    type CanvasBlockKind,
    type CanvasEmbedContext,
    type CanvasImageFit,
    type CanvasLinkConfig,
    canvasBlockBarHeight,
  } from "@/lib/models/canvas/canvasBlock";
  import { type CanvasObjectId, type UserId, uuidv7 } from "@/lib/models/ids";
  import { registerClipboardOwner } from "@/lib/editor/clipboardCommands";
  import { htmlIsLoneLink } from "@/lib/editor/clipboardHtml";
  import { transferImageFiles } from "@/lib/editor/imageFiles";
  import {
    CANVAS_CLIPBOARD_MIME,
    type CanvasObjectsClipboardPayload,
    parseCanvasObjectsClipboard,
  } from "@/lib/editor/pageClipboard";
  import { loneLink } from "@/lib/models/page/link";
  import { propertyEntry } from "@/lib/models/page/properties";
  import CanvasArrowLayer from "./CanvasArrowLayer.svelte";
  import CanvasObjectLayer, {
    type CanvasEditingState,
    type CanvasValueContext,
    type DrawingPreview,
  } from "./CanvasObjectLayer.svelte";
  import CanvasPropertyPopover, {
    type CanvasMenuState,
    type PanelTab,
  } from "./CanvasPropertyPopover.svelte";
  import CanvasToolbar from "./CanvasToolbar.svelte";
  import {
    type Attachment,
    createCanvasGestureController,
    DRAG_THRESHOLD,
    type Draft,
    type Gesture,
    isBlockObject,
    isLocked,
    measureCanvasText,
    rounded,
    type Tool,
  } from "./canvasGestures";
  import { createCanvasKeyboardController } from "./canvasKeyboard";

  type Style = CanvasStyle;

  interface Props {
    sectionId: string;

    objects: CanvasObject[];
    height: number;
    canWrite: boolean;
    loading?: boolean;

    pointers?: AwarenessPointer[];

    selections?: AwarenessCanvasSelection[];

    drags?: AwarenessCanvasDrag[];

    selfDragOwner?: CanvasDragOwner;

    ondrag?: (drag: CanvasDragPayload | null) => void;

    people?: AwarenessPresence[];

    views?: AwarenessCanvasView[];

    onview?: (view: { x: number; y: number; zoom: number } | null) => void;
    onopenuser?: (id: UserId) => void;
    linkLabel?: (link: CanvasLink) => string;
    oncreate: (values: CanvasObjectInit) => Promise<CanvasObjectId | null>;
    onchange: (changes: CanvasChange[]) => void;
    onremove: (ids: CanvasObjectId[]) => void;
    onduplicate: (ids: CanvasObjectId[]) => Promise<CanvasObjectId[]>;
    onlayer: (ids: CanvasObjectId[], move: CanvasLayerMove) => void;
    onheight: (height: number) => void;

    onlink: (
      objectId: CanvasObjectId | null,
      property: CanvasProperty,
      anchor: string,
      at: Point,
      init?: Partial<CanvasStyle>,
    ) => void;

    nextStyle?: CanvasStyle;
    onstyle?: (style: CanvasStyle) => void;
    onunlink: (objectId: CanvasObjectId, property: CanvasProperty) => void;
    onpointer?: (point: Point | null) => void;

    onselection?: (ids: CanvasObjectId[]) => void;

    onexit?: (direction: -1 | 1, sideways?: boolean) => boolean | void;

    onblockend?: () => boolean;
    linkForm?: Snippet;

    addPageOpen?: boolean;

    values?: CanvasValueContext;

    onvalue?: (objectId: CanvasObjectId, value: unknown) => void;

    onrename?: (objectId: CanvasObjectId, title: string) => void;

    onimagefit?: (objectId: CanvasObjectId, fit: CanvasImageFit) => void;

    onlinklayout?: (
      objectId: CanvasObjectId,
      link: CanvasLinkConfig,
      layout: "side" | "stacked",
    ) => void;

    blockContent?: Snippet<[CanvasEmbedContext]>;

    inView?: boolean;
    fitOnMount?: boolean;

    oninsert?: (kind: CanvasBlockKind, at: Point) => void;

    onpastefiles?: (files: File[], at: Point) => void;

    onpastelink?: (href: string, at: Point) => void;

    oncopyobjects?: (
      ids: CanvasObjectId[],
    ) => { payload: string; plain: string } | null;

    onpasteobjects?: (
      payload: CanvasObjectsClipboardPayload,
      options: { at: Point; viewportRect: Rect | null; step: number },
    ) => Promise<CanvasObjectId[]>;

    selectRequest?: {
      ids: CanvasObjectId[];
      key: number;
      reveal?: boolean;
      select?: boolean;
      focusSurface?: boolean;
    } | null;

    canUndo?: boolean;
    canRedo?: boolean;
    onundo?: () => void;
    onredo?: () => void;
  }

  let {
    sectionId,
    objects,
    height,
    canWrite,
    loading = false,
    pointers = [],
    selections = [],
    drags = [],
    selfDragOwner,
    ondrag,
    people = [],
    views = [],
    onview,
    onopenuser,
    onselection,
    linkLabel = (link) => link.property,
    oncreate,
    onchange,
    onremove,
    onduplicate,
    onlayer,
    onheight,
    onlink,
    onunlink,
    onpointer,
    onexit,
    onblockend,
    linkForm,
    addPageOpen = false,
    values = { documents: [] },
    onvalue,
    onrename,
    onimagefit,
    onlinklayout,
    nextStyle,
    onstyle,
    blockContent,
    inView = false,
    fitOnMount = true,
    oninsert,
    onpastefiles,
    onpastelink,
    oncopyobjects,
    onpasteobjects,
    selectRequest = null,
    canUndo = false,
    canRedo = false,
    onundo,
    onredo,
  }: Props = $props();

  const uid = $props.id();
  const GRID = 20;

  let surface = $state<HTMLDivElement | null>(null);
  let slot = $state<HTMLDivElement | null>(null);
  let root = $state<HTMLDivElement | null>(null);
  let toolbarRef = $state<CanvasToolbar | null>(null);
  let popoverRef = $state<CanvasPropertyPopover | null>(null);

  const EMPTY_OBJECT_IDS: readonly CanvasObjectId[] = [];
  let tool = $state<Tool>("select");
  let selection = $state.raw<CanvasObjectId[]>([]);
  let viewport = $state.raw<Viewport>({ x: 0, y: 0, zoom: 1 });
  let viewportZoom = $state(1);
  let gesture = $state.raw<Gesture | null>(null);
  let drafts = $state.raw<Record<string, Draft>>({});
  let moveOffset = $state.raw<{ dx: number; dy: number } | null>(null);
  let marqueeRect = $state.raw<Rect | null>(null);
  let drawPreview = $state.raw<DrawingPreview | null>(null);
  let snapGuides = $state.raw<CanvasSnapGuide[]>([]);
  const xSnapGuide = $derived(
    snapGuides.find((guide) => guide.axis === "x") ?? null,
  );
  const ySnapGuide = $derived(
    snapGuides.find((guide) => guide.axis === "y") ?? null,
  );
  let zoomActive = $state(false);
  let zoomPinnedBlockIds = $state.raw<ReadonlySet<string>>(EMPTY_IDS);
  let zoomSettleTimer: ReturnType<typeof setTimeout> | null = null;
  let menu = $state<CanvasMenuState | null>(null);
  let panelTab = $state<PanelTab>("card");
  let animating = false;
  let ghosts = $state.raw<Array<{ key: number } & Partial<CanvasValues>>>([]);
  let editing = $state<CanvasEditingState | null>(null);
  let expanded = $state(false);

  let entered = $state(false);
  let editingValue = $state<CanvasObjectId | null>(null);

  let nextPanelCollapsed = $state(true);
  let feedback = $state<string | null>(null);
  let feedbackTimer: ReturnType<typeof setTimeout> | null = null;
  let createGeneration = 0;
  let destroyed = false;
  let spaceHeld = $state(false);
  let heightDraft = $state<number | null>(null);
  let align = $state<BlockAlign>(
    readBlockAlign(untrack(() => sectionId), "center"),
  );
  let blockWidth = $state<number | "full" | null>(
    readBlockWidth(untrack(() => sectionId)),
  );
  let resizeMode = $state(false);
  let lastLayoutSectionId = untrack(() => sectionId);

  $effect(() => {
    const unsubscribe = onActiveResizeBlockChange((active) => {
      resizeMode = active === uid;
    });
    return () => {
      unsubscribe();
      if (resizeMode) setActiveResizeBlock(null);
    };
  });

  $effect(() => {
    if (sectionId === lastLayoutSectionId) return;
    lastLayoutSectionId = sectionId;
    align = readBlockAlign(sectionId, "center");
    blockWidth = readBlockWidth(sectionId);
    if (resizeMode) setActiveResizeBlock(null);
  });

  function setBlockAlign(next: BlockAlign): void {
    align = next;
    saveBlockAlign(sectionId, next, "center");
    if (blockWidth === "full") {
      blockWidth = null;
      saveBlockWidth(sectionId, null);
    }
  }

  function commitBlockWidth(width: number | "full"): void {
    blockWidth = width;
    saveBlockWidth(sectionId, width);
  }

  function resetBlockWidth(): void {
    blockWidth = null;
    saveBlockWidth(sectionId, null);
  }

  function stepBlockWidth(direction: -1 | 1): void {
    if (!slot) return;
    const max = blockContainerMaxWidth(slot);
    const current = slot.getBoundingClientRect().width;
    const sign = align === "right" ? -direction : direction;
    commitBlockWidth(clampBlockWidth(current + sign * BLOCK_WIDTH_STEP, max));
  }

  function stepCanvasHeight(direction: -1 | 1): void {
    const next = Math.min(
      CANVAS_MAX_HEIGHT,
      Math.max(
        CANVAS_MIN_HEIGHT,
        Math.round(shownHeight + direction * BLOCK_HEIGHT_STEP),
      ),
    );
    if (next !== height) onheight(next);
  }

  function handleHeightKeydown(event: KeyboardEvent): void {
    if (!resizeMode) return;
    if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
    event.preventDefault();
    event.stopPropagation();
    stepCanvasHeight(event.key === "ArrowDown" ? 1 : -1);
  }
  let hover = $state.raw<{ at: Point; target: Attachment | null } | null>(null);
  let ownStyle = $state<Style>(readCanvasStyle(null));
  const style = $derived(nextStyle ?? ownStyle);
  let ghostKey = 0;
  let viewSize = $state.raw({ width: 0, height: 0 });
  let surfaceVisibility = $state<"unknown" | "visible" | "hidden">(
    typeof IntersectionObserver === "function" ? "unknown" : "visible",
  );
  let focusedEmbedId = $state<CanvasObjectId | null>(null);
  let pendingFocusId = $state<CanvasObjectId | null>(null);
  let viewSentAt = 0;
  let viewTimer: ReturnType<typeof setTimeout> | null = null;
  let viewSent = "";
  let following = $state<string | null>(null);
  let coarse = $state(false);
  const barHeight = $derived(canvasBlockBarHeight(coarse));
  const fallbackSelfDragOwner: CanvasDragOwner = {
    ownerId: uuidv7(),
    clientId: 0,
  };
  const activeDragOwner = $derived(selfDragOwner ?? fallbackSelfDragOwner);
  const remoteDragRecords = new Map<
    number,
    { ping: number; idsKey: string; seenAt: number }
  >();
  let activeRemoteDrags = $state.raw<AwarenessCanvasDrag[]>([]);
  let dragExpiryTimer: ReturnType<typeof setTimeout> | null = null;
  let dragClockTick = $state(0);
  let localDragPing = 0;
  let publishedLocalDrag = false;

  function refreshActiveRemoteDrags(
    incoming: readonly AwarenessCanvasDrag[],
  ): void {
    if (dragExpiryTimer !== null) {
      clearTimeout(dragExpiryTimer);
      dragExpiryTimer = null;
    }
    const now = Date.now();
    const liveClientIds = new Set<number>();
    const fresh: AwarenessCanvasDrag[] = [];
    let earliestExpiry = Number.POSITIVE_INFINITY;
    for (const drag of incoming) {
      liveClientIds.add(drag.clientId);
      const idsKey = drag.ids.join(",");
      const prev = remoteDragRecords.get(drag.clientId);
      const seenAt =
        prev && prev.ping === drag.ping && prev.idsKey === idsKey
          ? prev.seenAt
          : now;
      if (
        !prev ||
        prev.seenAt !== seenAt ||
        prev.ping !== drag.ping ||
        prev.idsKey !== idsKey
      ) {
        remoteDragRecords.set(drag.clientId, {
          ping: drag.ping,
          idsKey,
          seenAt,
        });
      }
      const expiresAt = seenAt + CANVAS_DRAG_TTL_MS;
      if (now < expiresAt) {
        fresh.push(drag);
        if (expiresAt < earliestExpiry) earliestExpiry = expiresAt;
      }
    }
    for (const clientId of [...remoteDragRecords.keys()]) {
      if (!liveClientIds.has(clientId)) {
        remoteDragRecords.delete(clientId);
      }
    }
    activeRemoteDrags = fresh;
    if (!destroyed && Number.isFinite(earliestExpiry)) {
      const delay = Math.max(1, earliestExpiry - now);
      dragExpiryTimer = setTimeout(() => {
        dragExpiryTimer = null;
        if (!destroyed) dragClockTick += 1;
      }, delay);
    }
  }

  $effect.pre(() => {
    void dragClockTick;
    const incoming = drags;
    untrack(() => refreshActiveRemoteDrags(incoming));
  });

  $effect(() => {
    const query = window.matchMedia?.("(pointer: coarse)");
    if (!query) return;
    coarse = query.matches;
    const update = () => (coarse = query.matches);
    query.addEventListener?.("change", update);
    return () => query.removeEventListener?.("change", update);
  });
  $effect(() => {
    const request = selectRequest;
    if (!request || takenSelections.get(sectionId) === request.key) return;
    const drawn = new Set<string>(objects.map((object) => object.id));
    const ready = request.ids.every((id) => drawn.has(id));
    if (!ready && !(request.reveal && !loading)) return;
    if (request.reveal && (viewSize.width === 0 || viewSize.height === 0)) {
      return;
    }
    untrack(() => {
      takenSelections.set(sectionId, request.key);
      tool = "select";
      menu = null;
      const picked = request.ids.filter((id) => drawn.has(id));
      if (request.reveal && request.select === false) {
        revealTargetObjects(picked, request.focusSurface ?? false);
        return;
      }
      selection = withGroups(objects, picked);
      if (request.reveal) {
        revealSelection(request.focusSurface ?? true);
        return;
      }
      if (picked.length > 0) entered = true;
      if (canWrite && !inView && picked.length === 1) {
        const created = objects.find((object) => object.id === picked[0]);
        if (created?.block?.type === "link" && created.block.link === null) {
          const targetId = created.id;
          pendingFocusId = targetId;
          void tick().then(() => {
            if (!destroyed) focusLinkAddressInput(targetId);
            if (pendingFocusId === targetId) pendingFocusId = null;
          });
        }
      }
    });
  });

  function boundsForReveal(targets: readonly CanvasObject[]): Rect | null {
    const rects: Rect[] = [];
    for (const target of targets) {
      if (target.shape === "arrow") {
        const bounds = routes.get(target.id)?.bounds;
        if (bounds) rects.push(bounds);
      } else {
        rects.push(target);
      }
    }
    return boundsOf(rects);
  }

  function centerViewportOn(targets: readonly CanvasObject[]): void {
    const bounds = boundsForReveal(targets);
    const toolbar = root?.querySelector<HTMLElement>(".canvas-toolbar");
    const covered = toolbar ? toolbar.offsetTop + toolbar.offsetHeight : 0;
    if (bounds) {
      moveView(revealViewport(viewport, bounds, viewSize, 32, covered));
    }
  }

  function revealTargetObjects(
    ids: readonly CanvasObjectId[],
    focusSurface: boolean,
  ): void {
    const targets = shown.filter((object) => ids.includes(object.id));
    centerViewportOn(targets);
    if (focusSurface) {
      if (ids.length > 0) entered = true;
      surface?.focus({ preventScroll: true });
    } else if (ids.length > 0 && root?.contains(document.activeElement)) {
      entered = true;
    }
  }

  function revealSelection(focusSurface = true): void {
    const ids = [...selection];
    reportedSelection = ids.join(",");
    onselection?.(ids);
    centerViewportOn(selectedShapes.length > 0 ? selectedShapes : selected);
    if (focusSurface) {
      if (ids.length > 0) entered = true;
      surface?.focus({ preventScroll: true });
    } else if (ids.length > 0 && root?.contains(document.activeElement)) {
      entered = true;
    }
  }

  $effect.pre(() => {
    const saved = viewports.get(sectionId) ?? { x: 0, y: 0, zoom: 1 };
    viewport = saved;
    if (saved.zoom !== viewportZoom) viewportZoom = saved.zoom;
  });

  $effect(() => {
    void expanded;
    gestures.invalidateSurfaceRect();
  });
  $effect(() => {
    const node = surface;
    gestures.invalidateSurfaceRect();
    if (!node) return;
    let size = { width: node.clientWidth, height: node.clientHeight };
    viewSize = size;
    const onScrollOrResize = () => {
      gestures.invalidateSurfaceRect();
    };
    window.addEventListener("scroll", onScrollOrResize, {
      capture: true,
      passive: true,
    });
    window.addEventListener("resize", onScrollOrResize, { passive: true });
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(() => {
        if (destroyed) return;
        gestures.setSurfaceRect(node.getBoundingClientRect());
        const next = { width: node.clientWidth, height: node.clientHeight };
        if (next.width === size.width && next.height === size.height) return;
        const from = size;
        size = next;
        viewSize = next;
        if (from.width === 0 || from.height === 0) return;
        if (gesture?.kind === "height") return;
        setViewport(recenter(viewport, from, next));
      });
      observer.observe(node);
    }
    return () => {
      window.removeEventListener("scroll", onScrollOrResize, true);
      window.removeEventListener("resize", onScrollOrResize);
      observer?.disconnect();
      gestures.invalidateSurfaceRect();
    };
  });
  $effect(() => {
    const node = surface;
    if (!node) return;
    if (typeof IntersectionObserver !== "function") {
      surfaceVisibility = "visible";
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (destroyed) return;
        const entry = entries[entries.length - 1];
        if (!entry) return;
        surfaceVisibility = entry.isIntersecting ? "visible" : "hidden";
      },
      { threshold: 0 },
    );
    observer.observe(node);
    return () => observer.disconnect();
  });
  $effect(() => {
    if (
      !fitOnMount ||
      destroyed ||
      loading ||
      entered ||
      selectRequest?.reveal ||
      gesture !== null
    ) {
      return;
    }
    if (viewSize.width <= 0 || viewSize.height <= 0) return;
    if (viewports.has(sectionId)) return;
    const bounds = boundsForReveal(shown);
    if (!bounds) return;
    untrack(() => {
      setViewport(computeFitViewport(bounds));
    });
  });

  function setViewport(next: Viewport): void {
    viewport = next;
    if (next.zoom !== viewportZoom) viewportZoom = next.zoom;
    viewports.set(sectionId, next);
  }

  function moveView(next: Viewport): void {
    following = null;
    menu = null;
    nextPanelCollapsed = true;
    setViewport(next);
  }

  function panBy(dx: number, dy: number): void {
    moveView({ ...viewport, x: viewport.x + dx, y: viewport.y + dy });
  }

  function isPresetTool(candidate: Tool): boolean {
    return (
      candidate === "rectangle" ||
      candidate === "ellipse" ||
      candidate === "diamond" ||
      candidate === "arrow" ||
      candidate === "text"
    );
  }

  let pointerInsideRoot = false;
  let pointerInsideTimer: ReturnType<typeof setTimeout> | null = null;
  let focusOutTimer: ReturnType<typeof setTimeout> | null = null;
  let lastFocusedInside: HTMLElement | null = null;

  function clearPointerInsideRoot(): void {
    pointerInsideRoot = false;
    if (pointerInsideTimer !== null) {
      clearTimeout(pointerInsideTimer);
      pointerInsideTimer = null;
    }
    if (typeof window !== "undefined") {
      window.removeEventListener(
        "pointerup",
        scheduleClearPointerInsideRoot,
        true,
      );
      window.removeEventListener(
        "pointercancel",
        scheduleClearPointerInsideRoot,
        true,
      );
    }
  }

  function scheduleClearPointerInsideRoot(): void {
    if (typeof window !== "undefined") {
      window.removeEventListener(
        "pointerup",
        scheduleClearPointerInsideRoot,
        true,
      );
      window.removeEventListener(
        "pointercancel",
        scheduleClearPointerInsideRoot,
        true,
      );
    }
    if (pointerInsideTimer !== null) clearTimeout(pointerInsideTimer);
    pointerInsideTimer = setTimeout(clearPointerInsideRoot, 0);
  }

  function markPointerInsideRoot(): void {
    pointerInsideRoot = true;
    if (pointerInsideTimer !== null) clearTimeout(pointerInsideTimer);
    if (typeof window !== "undefined") {
      window.addEventListener(
        "pointerup",
        scheduleClearPointerInsideRoot,
        true,
      );
      window.addEventListener(
        "pointercancel",
        scheduleClearPointerInsideRoot,
        true,
      );
    }
    pointerInsideTimer = setTimeout(clearPointerInsideRoot, 1500);
  }

  function handleRootFocusIn(event: FocusEvent): void {
    if (event.target instanceof HTMLElement) {
      lastFocusedInside = event.target;
    }
  }

  function dismissPopupsOnLeave(): void {
    if (focusOutTimer !== null) {
      clearTimeout(focusOutTimer);
      focusOutTimer = null;
    }
    nextPanelCollapsed = true;
    menu = null;
    if (!expanded) {
      entered = false;
      if (tool !== "select") tool = "select";
      if (selection.length > 0) selection = [];
    }
  }

  function isCanvasExternalPopupTarget(target: Node | null): boolean {
    if (!target) return false;
    const el = target instanceof Element ? target : target.parentElement;
    return Boolean(
      el?.closest(".view-source-picker, .search-picker-menu"),
    );
  }

  function handleRootFocusOut(event: FocusEvent): void {
    const next = event.relatedTarget;
    if (next instanceof Node) {
      if (root?.contains(next) || isCanvasExternalPopupTarget(next)) return;
      dismissPopupsOnLeave();
      return;
    }
    if (pointerInsideRoot) return;
    const leftTarget = event.target instanceof Node ? event.target : null;
    if (focusOutTimer !== null) clearTimeout(focusOutTimer);
    focusOutTimer = setTimeout(() => {
      focusOutTimer = null;
      if (destroyed || !root || pointerInsideRoot) return;
      const active = document.activeElement;
      if (
        active instanceof Node &&
        (root.contains(active) || isCanvasExternalPopupTarget(active))
      ) {
        return;
      }
      if (document.querySelector(".view-source-picker")) return;
      if (
        (leftTarget && !leftTarget.isConnected) ||
        (lastFocusedInside && !lastFocusedInside.isConnected)
      ) {
        lastFocusedInside = null;
        return;
      }
      dismissPopupsOnLeave();
    }, 0);
  }
  const hasSelection = $derived(selection.length > 0);
  $effect(() => {
    const hasOpenPopup =
      (canWrite && !menuOpen && isPresetTool(tool) && !nextPanelCollapsed) ||
      menu !== null ||
      (!expanded && (entered || hasSelection || tool !== "select"));
    if (!hasOpenPopup) return;
    const handleOutsidePointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (
        target instanceof Node &&
        (root?.contains(target) || isCanvasExternalPopupTarget(target))
      ) {
        return;
      }
      clearPointerInsideRoot();
      dismissPopupsOnLeave();
    };
    window.addEventListener("pointerdown", handleOutsidePointerDown, true);
    return () => {
      window.removeEventListener("pointerdown", handleOutsidePointerDown, true);
    };
  });

  function handleSurfaceFocusIn(event: FocusEvent): void {
    const content =
      event.target instanceof Element
        ? event.target.closest<HTMLElement>("[data-canvas-block-content]")
        : null;
    focusedEmbedId =
      content && surface?.contains(content)
        ? ((content.dataset.canvasBlockContent as CanvasObjectId) ?? null)
        : null;
  }

  function handleSurfaceFocusOut(event: FocusEvent): void {
    const next = event.relatedTarget;
    if (next instanceof Element) {
      const content = next.closest<HTMLElement>("[data-canvas-block-content]");
      if (content && surface?.contains(content)) {
        focusedEmbedId =
          (content.dataset.canvasBlockContent as CanvasObjectId) ?? null;
        return;
      }
    }
    if (next === null && event.target instanceof Node && !event.target.isConnected) {
      const active = document.activeElement;
      const content =
        active instanceof Element
          ? active.closest<HTMLElement>("[data-canvas-block-content]")
          : null;
      if (content && surface?.contains(content)) {
        focusedEmbedId =
          (content.dataset.canvasBlockContent as CanvasObjectId) ?? null;
        return;
      }
    }
    focusedEmbedId = null;
  }

  function handleSurfacePointerDownCapture(event: PointerEvent): void {
    if (event.pointerType !== "touch") entered = true;
  }

  function handleSurfacePointerUp(event: PointerEvent): void {
    gestures.handlePointerUp(event);
    if (
      event.pointerType === "touch" &&
      root?.contains(document.activeElement)
    ) {
      entered = true;
    }
  }
  $effect(() => {
    const size = viewSize;
    if (size.width === 0 || size.height === 0) return;
    const view = viewOf(viewport, size);
    untrack(() => publishView(view));
  });

  function publishView(view: { x: number; y: number; zoom: number }): void {
    if (!onview) return;
    const send = () => {
      viewTimer = null;
      const key = `${view.x},${view.y},${view.zoom}`;
      if (key === viewSent) return;
      viewSent = key;
      viewSentAt = Date.now();
      onview?.(view);
    };
    if (viewTimer) clearTimeout(viewTimer);
    const wait = 50 - (Date.now() - viewSentAt);
    if (wait <= 0) send();
    else viewTimer = setTimeout(send, wait);
  }
  const followed = $derived(
    following === null
      ? null
      : (views.find((view) => view.name.toLowerCase() === following) ?? null),
  );
  $effect(() => {
    if (following === null) return;
    const view = followed;
    if (!view) {
      untrack(() => (following = null));
      return;
    }
    const size = viewSize;
    untrack(() => setViewport(followViewport(view, size)));
  });

  function pickPerson(person: AwarenessPresence): void {
    const key = person.name.toLowerCase();
    if (following === key) {
      following = null;
      return;
    }
    if (!views.some((view) => view.name.toLowerCase() === key)) return;
    following = key;
  }

  const shown = $derived.by(() => {
    const keys = Object.keys(drafts);
    if (keys.length === 0) return objects;
    return objects.map((object) => {
      const draft = drafts[object.id];
      return draft ? { ...object, ...draft } : object;
    });
  });
  const selectionSet = $derived(new Set(selection));
  const selected = $derived(
    shown.filter((object) => selectionSet.has(object.id)),
  );
  const outlines = $derived.by(() => {
    const map = new Map<string, CanvasObject>();
    for (const object of shown) {
      if (object.shape !== "arrow") map.set(object.id, object);
    }
    return map;
  });
  const routeCache: ArrowRouteCache = new Map();
  const lodCache: CanvasLodCache = new Map();
  let prevRoutes: Map<string, ArrowRoute> | null = null;
  const single = $derived(selected.length === 1 ? (selected[0] ?? null) : null);
  const editedArrow = $derived(
    canWrite && single?.shape === "arrow" ? single : null,
  );
  const detailObjectIds = $derived.by<ReadonlySet<string>>(() => {
    const hasSmallSelection =
      gesture?.kind !== "marquee" &&
      selection.length > 0 &&
      selection.length <= CANVAS_LOD_MAX_DETAIL_SELECTION;
    if (
      !hasSmallSelection &&
      !editing &&
      !editedArrow &&
      !focusedEmbedId &&
      !pendingFocusId
    ) {
      return EMPTY_IDS;
    }
    const ids = new Set<string>();
    if (hasSmallSelection) {
      for (const id of selection) ids.add(id);
    }
    if (editing) ids.add(editing.id);
    if (editedArrow) ids.add(editedArrow.id);
    if (focusedEmbedId) ids.add(focusedEmbedId);
    if (pendingFocusId) ids.add(pendingFocusId);
    return ids;
  });
  const routes = $derived.by(() => {
    const next = resolveCachedArrowRoutes(routeCache, shown, outlines, {
      zoom: viewportZoom,
      lodCache,
      detailIds: detailObjectIds,
      previous: prevRoutes,
    });
    prevRoutes = next;
    return next;
  });
  const selectedShapes = $derived(
    selected.filter((object) => object.shape !== "arrow"),
  );
  const selectionBounds = $derived(boundsOf(selectedShapes));
  const objectIdSet = $derived(
    new Set<string>(objects.map((object) => object.id)),
  );
  let prevObjectIds: ReadonlySet<string> | null = null;
  $effect(() => {
    const live = objectIdSet;
    untrack(() => {
      const prev = prevObjectIds;
      prevObjectIds = live;
      if (!prev) return;
      let removedAny = false;
      for (const id of prev) {
        if (!live.has(id)) {
          removedAny = true;
          break;
        }
      }
      if (!removedAny) return;
      pruneCanvasLodCache(lodCache, live);
      const nextSelection = selection.filter(
        (id) => live.has(id) || !prev.has(id),
      );
      if (nextSelection.length !== selection.length) {
        selection = nextSelection;
      }
      if (editing && prev.has(editing.id) && !live.has(editing.id)) {
        editing = null;
      }
      if (editingValue && prev.has(editingValue) && !live.has(editingValue)) {
        editingValue = null;
      }
      if (
        focusedEmbedId &&
        prev.has(focusedEmbedId) &&
        !live.has(focusedEmbedId)
      ) {
        focusedEmbedId = null;
      }
      gestures.reconcileObjects(live);
    });
  });

  const surfaceHidden = $derived(!expanded && surfaceVisibility === "hidden");
  const surfaceOnScreen = $derived(expanded || surfaceVisibility === "visible");

  function clearZoomActivity(): void {
    if (zoomSettleTimer !== null) {
      clearTimeout(zoomSettleTimer);
      zoomSettleTimer = null;
    }
    if (zoomActive) zoomActive = false;
    if (zoomPinnedBlockIds.size > 0) zoomPinnedBlockIds = EMPTY_IDS;
  }

  function markZoomActivity(): void {
    if (destroyed || surfaceHidden) return;
    if (!zoomActive) zoomActive = true;
    let nextBlocks: Set<string> | null = null;
    for (const object of prevVisibleShown) {
      if (object.shape !== "block" || !object.block) continue;
      if (zoomPinnedBlockIds.has(object.id)) continue;
      if (
        object.block.type !== "image" &&
        richBlockViewportIds !== null &&
        !richBlockViewportIds.has(object.id)
      ) {
        continue;
      }
      const preserveDetail =
        focusedEmbedId === object.id ||
        pendingFocusId === object.id ||
        editing?.id === object.id;
      const prevSize = readCanvasLodBit(
        lodCache,
        object.id,
        CANVAS_LOD_BIT.blockSkeleton,
      );
      const prevOffscreen = readCanvasLodBit(
        lodCache,
        object.id,
        CANVAS_LOD_BIT.blockOffscreenSkeleton,
      );
      if (
        (prevSize || prevOffscreen) &&
        object.block.type !== "image" &&
        !preserveDetail
      ) {
        continue;
      }
      const isSkeleton = resolveBlockSkeleton(
        prevSize,
        object.block.type,
        object.width,
        object.height,
        viewportZoom,
        preserveDetail,
      );
      if (isSkeleton) continue;
      if (!nextBlocks) nextBlocks = new Set<string>(zoomPinnedBlockIds);
      nextBlocks.add(object.id);
    }
    if (nextBlocks) zoomPinnedBlockIds = nextBlocks;
    if (zoomSettleTimer !== null) clearTimeout(zoomSettleTimer);
    zoomSettleTimer = setTimeout(() => {
      zoomSettleTimer = null;
      if (destroyed) return;
      zoomActive = false;
      zoomPinnedBlockIds = EMPTY_IDS;
    }, 150);
  }

  $effect(() => {
    if (surfaceHidden) untrack(() => clearZoomActivity());
  });

  const moveTopology = $derived.by(() => {
    if (
      gesture?.kind !== "move" ||
      !gesture.moved ||
      gesture.origins.length === 0
    ) {
      return null;
    }
    const shapeIds = new Set<string>();
    for (const entry of gesture.origins) shapeIds.add(entry.id);
    const arrowIds = new Set<string>();
    for (const entry of gesture.arrows) arrowIds.add(entry.id);
    const rigidArrows = new Set<string>();
    const boundaryArrows: CanvasObject[] = [];
    const boundaryArrowIds = new Set<string>();
    for (const object of shown) {
      if (object.shape !== "arrow") continue;
      const startMoves = object.start !== null && shapeIds.has(object.start);
      const endMoves = object.end !== null && shapeIds.has(object.end);
      const pointsMove = object.points.length === 0 || arrowIds.has(object.id);
      if (startMoves && endMoves && pointsMove) {
        rigidArrows.add(object.id);
      } else if (
        startMoves ||
        endMoves ||
        (object.points.length > 0 && arrowIds.has(object.id))
      ) {
        boundaryArrows.push(object);
        boundaryArrowIds.add(object.id);
      }
    }
    const allShapesMoving =
      selectedShapes.length > 0 &&
      selectedShapes.every((object) => shapeIds.has(object.id));
    return {
      shapeIds,
      arrowIds,
      rigidArrows,
      boundaryArrows,
      boundaryArrowIds,
      allShapesMoving,
    };
  });

  const boundaryRoutes = $derived.by<ReadonlyMap<string, ArrowRoute> | null>(
    () => {
      if (!moveTopology || !moveOffset) return null;
      if (moveTopology.boundaryArrows.length === 0) return null;
      const { dx, dy } = moveOffset;
      const map = new Map<string, ArrowRoute>();
      for (const arrow of moveTopology.boundaryArrows) {
        const baseStart = arrow.start ? outlines.get(arrow.start) : undefined;
        const baseEnd = arrow.end ? outlines.get(arrow.end) : undefined;
        if (
          !baseStart ||
          !baseEnd ||
          baseStart.shape === "arrow" ||
          baseEnd.shape === "arrow"
        ) {
          continue;
        }
        const start = moveTopology.shapeIds.has(baseStart.id)
          ? {
              ...baseStart,
              x: roundCanvas(baseStart.x + dx),
              y: roundCanvas(baseStart.y + dy),
            }
          : baseStart;
        const end = moveTopology.shapeIds.has(baseEnd.id)
          ? {
              ...baseEnd,
              x: roundCanvas(baseEnd.x + dx),
              y: roundCanvas(baseEnd.y + dy),
            }
          : baseEnd;
        const points =
          arrow.points.length > 0 && moveTopology.arrowIds.has(arrow.id)
            ? arrow.points.map((entry) => ({
                x: roundCanvas(entry.x + dx),
                y: roundCanvas(entry.y + dy),
              }))
            : arrow.points;
        const simplifyBoundary =
          arrow.arrow_style === "elbow" &&
          points.length === 0 &&
          resolveArrowElbowSimplified(
            readCanvasLodBit(
              lodCache,
              arrow.id,
              CANVAS_LOD_BIT.arrowElbowSimplified,
            ),
            arrowEndpointSpan(
              start,
              arrow.start_anchor,
              end,
              arrow.end_anchor,
            ),
            false,
            viewportZoom,
            detailObjectIds.has(arrow.id),
          );
        map.set(
          arrow.id,
          simplifyBoundary
            ? routeSimplifiedElbowArrow(
                start,
                arrow.start_anchor,
                end,
                arrow.end_anchor,
              )
            : routeArrow(
                { object: start, anchor: arrow.start_anchor },
                points,
                { object: end, anchor: arrow.end_anchor },
                arrow.arrow_style,
              ),
        );
      }
      return map;
    },
  );

  const translateSelectionBox = $derived(
    Boolean(moveTopology?.allShapesMoving && moveOffset),
  );
  const effectiveSelectionBounds = $derived.by(() => {
    if (!moveTopology || !moveOffset || moveTopology.allShapesMoving) {
      return selectionBounds;
    }
    const { dx, dy } = moveOffset;
    return boundsOf(
      selectedShapes.map((object) =>
        moveTopology.shapeIds.has(object.id)
          ? {
              ...object,
              x: roundCanvas(object.x + dx),
              y: roundCanvas(object.y + dy),
            }
          : object,
      ),
    );
  });

  const localDragIds = $derived.by<readonly CanvasObjectId[]>(() => {
    if (!gesture) return EMPTY_OBJECT_IDS;
    if (gesture.kind === "move") {
      if (!gesture.moved) return EMPTY_OBJECT_IDS;
      return [
        ...gesture.origins.map((entry) => entry.id),
        ...gesture.arrows.map((entry) => entry.id),
      ];
    }
    if (gesture.kind === "resize") {
      return gesture.origins.map((entry) => entry.id);
    }
    if (gesture.kind === "point" || gesture.kind === "end") {
      return gesture.moved ? [gesture.id] : EMPTY_OBJECT_IDS;
    }
    return EMPTY_OBJECT_IDS;
  });
  const draggingSelfIds = $derived<ReadonlySet<string>>(
    localDragIds.length === 0 ? EMPTY_IDS : new Set<string>(localDragIds),
  );
  const draggingRemoteIds = $derived.by<ReadonlySet<string>>(() => {
    if (activeRemoteDrags.length === 0) return EMPTY_IDS;
    const ids = new Set<string>();
    for (const drag of activeRemoteDrags) {
      for (const id of drag.ids) {
        if (!draggingSelfIds.has(id)) ids.add(id);
      }
    }
    return ids.size === 0 ? EMPTY_IDS : ids;
  });
  const draggingMany = $derived(
    draggingSelfIds.size + draggingRemoteIds.size > 12,
  );
  const canvasInverse = $derived(1 / viewportZoom);
  const gridStep = $derived(
    (viewportZoom < 0.5 ? GRID * 5 : GRID) * viewportZoom,
  );
  const gridOffsetX = $derived(
    gridStep > 0
      ? (((viewport.x % gridStep) + gridStep) % gridStep) - gridStep
      : 0,
  );
  const gridOffsetY = $derived(
    gridStep > 0
      ? (((viewport.y % gridStep) + gridStep) % gridStep) - gridStep
      : 0,
  );
  const pinnedIds = $derived.by<ReadonlySet<string>>(() => {
    const hasGestureTargets =
      gesture !== null &&
      (gesture.kind === "move" ||
        gesture.kind === "resize" ||
        gesture.kind === "arrow" ||
        gesture.kind === "end" ||
        gesture.kind === "point");
    const hasZoomPinnedBlocks = !surfaceHidden && zoomPinnedBlockIds.size > 0;
    if (
      !editing &&
      !focusedEmbedId &&
      !pendingFocusId &&
      !editedArrow &&
      !hasGestureTargets &&
      !hasZoomPinnedBlocks
    ) {
      return EMPTY_IDS;
    }
    const ids = new Set<string>();
    if (editing) ids.add(editing.id);
    if (focusedEmbedId) ids.add(focusedEmbedId);
    if (pendingFocusId) ids.add(pendingFocusId);
    if (editedArrow) ids.add(editedArrow.id);
    if (hasZoomPinnedBlocks) {
      for (const id of zoomPinnedBlockIds) ids.add(id);
    }
    if (gesture) {
      if (gesture.kind === "move") {
        for (const entry of gesture.origins) ids.add(entry.id);
        for (const entry of gesture.arrows) ids.add(entry.id);
        if (moveTopology) {
          for (const id of moveTopology.rigidArrows) ids.add(id);
          for (const arrow of moveTopology.boundaryArrows) ids.add(arrow.id);
        }
      } else if (gesture.kind === "resize") {
        for (const entry of gesture.origins) ids.add(entry.id);
      } else if (gesture.kind === "arrow") {
        ids.add(gesture.from);
      } else if (gesture.kind === "end") {
        ids.add(gesture.id);
        ids.add(gesture.fixed);
      } else if (gesture.kind === "point") {
        ids.add(gesture.id);
      }
    }
    return ids;
  });
  let cachedCullRect: Rect | null = null;
  let cachedCullZoom = 0;
  const cullRect = $derived.by<Rect | null>(() => {
    if (surfaceHidden) {
      cachedCullRect = null;
      cachedCullZoom = 0;
      return null;
    }
    const visible = canvasViewportRect(viewport, viewSize, 0);
    if (
      shouldRefreshCullRect(
        cachedCullRect,
        visible,
        viewport.zoom,
        cachedCullZoom,
      )
    ) {
      cachedCullRect = canvasViewportRect(
        viewport,
        viewSize,
        CANVAS_VIRTUAL_OVERSCAN_PX,
      );
      cachedCullZoom = viewport.zoom;
    }
    return cachedCullRect;
  });
  let prevVisibleShown: CanvasObject[] = [];
  const visibleShown = $derived.by(() => {
    const next = surfaceHidden
      ? pinnedIds.size === 0
        ? []
        : shown.filter((object) => pinnedIds.has(object.id))
      : visibleCanvasObjects(shown, routes, cullRect, pinnedIds);
    if (sameObjectList(prevVisibleShown, next)) return prevVisibleShown;
    prevVisibleShown = next;
    return next;
  });
  const visibleBlocks = $derived(
    visibleShown.filter((object) => object.shape === "block" && object.block),
  );
  let prevInViewportIds: ReadonlySet<string> | null = EMPTY_IDS;
  const inViewportIds = $derived.by<ReadonlySet<string> | null>(() => {
    if (!surfaceOnScreen) {
      prevInViewportIds = EMPTY_IDS;
      return EMPTY_IDS;
    }
    const mediaRect = canvasViewportRect(viewport, viewSize, 0);
    if (!mediaRect) {
      prevInViewportIds = null;
      return null;
    }
    const next = blockIdsInViewport(visibleBlocks, mediaRect);
    if (sameStringSet(prevInViewportIds, next)) return prevInViewportIds;
    prevInViewportIds = next;
    return next;
  });
  let prevRichBlockViewportIds: ReadonlySet<string> | null = EMPTY_IDS;
  const richBlockViewportIds = $derived.by<ReadonlySet<string> | null>(() => {
    if (surfaceHidden) {
      prevRichBlockViewportIds = EMPTY_IDS;
      return EMPTY_IDS;
    }
    const mountRect = canvasViewportRect(viewport, viewSize, 24);
    const keepRect = canvasViewportRect(viewport, viewSize, 96);
    if (!mountRect || !keepRect) {
      prevRichBlockViewportIds = null;
      return null;
    }
    let next: Set<string> | null = null;
    for (const block of visibleBlocks) {
      const wasInView = prevRichBlockViewportIds?.has(block.id) ?? false;
      const activeRect = wasInView ? keepRect : mountRect;
      if (rectsIntersect(block, activeRect)) {
        if (!next) next = new Set<string>();
        next.add(block.id);
      }
    }
    const resolved = next ?? EMPTY_IDS;
    if (sameStringSet(prevRichBlockViewportIds, resolved)) {
      return prevRichBlockViewportIds;
    }
    prevRichBlockViewportIds = resolved;
    return resolved;
  });
  const shapeTool = $derived(
    tool !== "hand" && tool !== "select" && tool !== "arrow",
  );
  const menuOpen = $derived(
    menu?.view === "properties" && canWrite && selected.length > 0,
  );
  const actionsOpen = $derived(
    menu?.view === "menu" && canWrite && selected.length > 0,
  );
  const canGroup = $derived(
    selected.length > 1 &&
      !(
        selected[0]?.group != null &&
        selected.every((object) => object.group === selected[0]?.group)
      ),
  );
  const canUngroup = $derived(selected.some((object) => object.group !== null));
  const selectedGroup = $derived(
    selected.length > 1 &&
      selected[0]?.group != null &&
      selected.every((object) => object.group === selected[0]?.group),
  );
  const panning = $derived(tool === "hand" || spaceHeld);
  const shownHeight = $derived(heightDraft ?? height);
  let reportedSelection = "";
  $effect(() => {
    const ids = [...selection];
    const key = ids.join(",");
    if (key === reportedSelection) return;
    reportedSelection = key;
    untrack(() => onselection?.(ids));
  });
  $effect(() => {
    if (localDragIds.length === 0 || activeRemoteDrags.length === 0) return;
    const winner = findWinningConflictingDrag(
      activeDragOwner,
      draggingSelfIds,
      activeRemoteDrags,
    );
    if (!winner) return;
    untrack(() => {
      gestures.cancelActiveGesture();
      showFeedback(`${winner.name} is dragging this`);
    });
  });
  $effect(() => {
    const ids = localDragIds;
    const owner = activeDragOwner;
    const report = ondrag;
    if (ids.length === 0) {
      if (publishedLocalDrag) {
        publishedLocalDrag = false;
        untrack(() => report?.(null));
      }
      return;
    }
    publishedLocalDrag = true;
    const payloadIds = [...ids];
    const sendPing = () => {
      if (destroyed) return;
      localDragPing += 1;
      report?.({
        ids: payloadIds,
        ownerId: owner.ownerId,
        ping: localDragPing,
      });
    };
    untrack(sendPing);
    const interval = setInterval(sendPing, CANVAS_DRAG_PING_MS);
    return () => clearInterval(interval);
  });

  const gestures = createCanvasGestureController({
    isDestroyed: () => destroyed,
    getSurface: () => surface,
    getCanWrite: () => canWrite,
    getExpanded: () => expanded,
    getHeight: () => height,
    getTool: () => tool,
    getShapeTool: () => shapeTool,
    getPanning: () => panning,
    getSpaceHeld: () => spaceHeld,
    getViewport: () => viewport,
    moveView,
    getBarHeight: () => barHeight,
    getStyle: () => style,
    getShown: () => shown,
    getVisibleShown: () => visibleShown,
    getRoutes: () => routes,
    getSelection: () => selection,
    setSelection: (next) => {
      selection = next;
    },
    getSelectedShapes: () => selectedShapes,
    getSelectionBounds: () => selectionBounds,
    getSingle: () => single,
    getEditedArrow: () => editedArrow,
    getGesture: () => gesture,
    setGesture: (next) => {
      if (next?.kind !== "marquee" && marqueeRect !== null) marqueeRect = null;
      if (next?.kind !== "draw" && drawPreview !== null) drawPreview = null;
      gesture = next;
    },
    getDrafts: () => drafts,
    setDrafts: (next) => {
      drafts = next;
    },
    setMoveOffset: (next) => {
      moveOffset = next;
    },
    setSnapGuides: (next) => {
      snapGuides = next;
    },
    setMarqueeRect: (next) => {
      if (marqueeRect !== next) marqueeRect = next;
    },
    setDrawPreview: (next) => {
      if (drawPreview !== next) drawPreview = next;
    },
    onZoomActivity: markZoomActivity,
    getHover: () => hover,
    setHover: (next) => {
      hover = next;
    },
    getHeightDraft: () => heightDraft,
    setHeightDraft: (next) => {
      heightDraft = next;
    },
    hasEditing: () => editing !== null,
    commitEditing,
    clearOverlays: () => {
      menu = null;
      nextPanelCollapsed = true;
      editingValue = null;
    },
    bumpCreateGeneration: () => {
      createGeneration += 1;
    },
    flushNudge: () => keyboard.flushNudge(),
    openMenu,
    startEditing,
    removeDots,
    finishDraw,
    createObject: (init, edit = false) => {
      void create(init, edit);
    },
    showFeedback,
    onChange: (changes) => onchange(changes),
    onHeight: (next) => onheight(next),
    checkDragConflict: (ids) => {
      const winner = findWinningConflictingDrag(
        activeDragOwner,
        new Set<string>(ids),
        activeRemoteDrags,
      );
      return winner ? winner.name : null;
    },
    getOnPointer: () => onpointer,
    getOnPasteFiles: () => onpastefiles,
  });

  const keyboard = createCanvasKeyboardController({
    isDestroyed: () => destroyed,
    getRoot: () => root,
    getSurface: () => surface,
    getCanWrite: () => canWrite,
    getExpanded: () => expanded,
    getEntered: () => entered,
    setEntered: (next) => {
      entered = next;
    },
    panBy,
    fitToContent,
    getTool: () => tool,
    setTool: (next) => {
      tool = next;
    },
    getShapeTool: () => shapeTool,
    getNextPanelCollapsed: () => nextPanelCollapsed,
    setNextPanelCollapsed: (next) => {
      nextPanelCollapsed = next;
    },
    setSpaceHeld: (held) => {
      spaceHeld = held;
    },
    getViewport: () => viewport,
    getObjects: () => objects,
    getShown: () => shown,
    getSelected: () => selected,
    getSelection: () => selection,
    setSelection: (next) => {
      selection = next;
    },
    getSingle: () => single,
    getRoutes: () => routes,
    getDrafts: () => drafts,
    setDrafts: (next) => {
      drafts = next;
    },
    hasGesture: () => gesture !== null,
    hasMenu: () => menu !== null,
    closeMenu: () => {
      menu = null;
    },
    hasArrowBend: () =>
      canWrite && !menuOpen && tool === "arrow" && !nextPanelCollapsed,
    closeArrowBend: () => {
      nextPanelCollapsed = true;
    },
    chooseArrowStyle,
    hasEditing: () => editing !== null,
    cancelEditing: () => {
      editing = null;
    },
    commitEditing,
    hasEditingValue: () => editingValue !== null,
    closeValueEditor,
    bumpCreateGeneration: () => {
      createGeneration += 1;
    },
    cancelActiveGesture: () => gestures.cancelActiveGesture(),
    commitDrafts: () => gestures.commitDrafts(),
    openMenu: (screen) => openMenu(screen),
    chooseTool: (next) => chooseTool(next, true),
    groupSelected,
    ungroupSelected,
    duplicateSelected,
    removeSelected,
    startEditing,
    addFromPage,
    canInsert: () => Boolean(oninsert),
    openInsertMenu: (fromKey) => {
      if (!canWrite || !oninsert) return;
      nextPanelCollapsed = true;
      toolbarRef?.openInsertMenu(fromKey);
    },
    toggleExpanded,
    getOnExit: () => onexit,
    getOnBlockEnd: () => onblockend,
  });

  let lastPastedPayload: string | null = null;
  let pasteCascade = 0;

  async function pasteCopiedObjects(
    payload: CanvasObjectsClipboardPayload,
    options: { at: Point; viewportRect: Rect | null; step: number },
  ): Promise<void> {
    if (!onpasteobjects) return;
    const ids = await onpasteobjects(payload, options);
    if (!destroyed && ids.length > 0) {
      selection = ids;
      entered = true;
      tool = "select";
      menu = null;
    }
  }

  function isEditableCanvasTarget(target: Element, host: Element): boolean {
    const editable = target.closest(
      "input, textarea, select, [contenteditable]",
    );
    if (!editable || !host.contains(editable)) return false;
    if (
      editable instanceof HTMLInputElement ||
      editable instanceof HTMLTextAreaElement ||
      editable instanceof HTMLSelectElement
    ) {
      return true;
    }
    return editable.getAttribute("contenteditable") !== "false";
  }

  function hasCanvasTextSelection(host: Element): boolean {
    const selectedRange = window.getSelection();
    return Boolean(
      selectedRange &&
        !selectedRange.isCollapsed &&
        selectedRange.anchorNode &&
        host.contains(selectedRange.anchorNode),
    );
  }

  $effect(() => {
    const host = root;
    if (!host) return;
    return registerClipboardOwner(host, {
      order: "target",
      copy: ({ target, cut, data }) => {
        if (
          !host.contains(target) ||
          editing ||
          editingValue ||
          isEditableCanvasTarget(target, host) ||
          hasCanvasTextSelection(host) ||
          selection.length === 0 ||
          !oncopyobjects
        ) {
          return false;
        }
        if (cut && !canWrite) return false;
        const copied = oncopyobjects(selection);
        if (!copied) return false;
        data.setData(CANVAS_CLIPBOARD_MIME, copied.payload);
        if (copied.plain !== "") data.setData("text/plain", copied.plain);
        lastCanvasClipboard = copied;
        lastPastedPayload = null;
        pasteCascade = 0;
        if (cut) removeSelected();
        return true;
      },
      paste: ({ target, data, event }) => {
        if (
          !host.contains(target) ||
          editing ||
          editingValue ||
          isEditableCanvasTarget(target, host) ||
          !canWrite
        ) {
          return false;
        }
        if (gestures.isRecentMiddleClick()) return true;
        const at = toCanvasPoint(viewport, gestures.viewCenter());
        const files = transferImageFiles(event?.clipboardData ?? null);
        const rawPlain = data.getData("text/plain") ?? "";
        const rawHtml = data.getData("text/html") ?? "";
        const directCanvas = data.getData(CANVAS_CLIPBOARD_MIME);
        const hasOtherPlanrs = data.types.some((type) =>
          type.startsWith("application/x-planrs-"),
        );
        const htmlMatchesPlain =
          rawHtml === "" ||
          (new DOMParser().parseFromString(rawHtml, "text/html").body
            .textContent ?? "") === rawPlain;
        const fallbackCanvas =
          !directCanvas &&
          !hasOtherPlanrs &&
          files.length === 0 &&
          htmlMatchesPlain &&
          lastCanvasClipboard !== null &&
          rawPlain === lastCanvasClipboard.plain
            ? lastCanvasClipboard.payload
            : "";
        const rawCanvas = directCanvas || fallbackCanvas;
        if (rawCanvas && onpasteobjects) {
          const parsed = parseCanvasObjectsClipboard(rawCanvas);
          if (parsed) {
            const step =
              rawCanvas === lastPastedPayload ? pasteCascade + 1 : 1;
            lastPastedPayload = rawCanvas;
            pasteCascade = step;
            const viewportRect = canvasViewportRect(viewport, viewSize, 0);
            void pasteCopiedObjects(parsed, { at, viewportRect, step });
            return true;
          }
        }
        if (files.length > 0) {
          if (!onpastefiles) return false;
          onpastefiles(files, at);
          return true;
        }
        const href = loneLink(rawPlain);
        if (!href || !onpastelink) return false;
        if (rawHtml && !htmlIsLoneLink(rawHtml, href)) return false;
        onpastelink(href, at);
        return true;
      },
    });
  });

  onDestroy(() => {
    destroyed = true;
    clearZoomActivity();
    gestures.destroy();
    clearPointerInsideRoot();
    if (focusOutTimer !== null) clearTimeout(focusOutTimer);
    if (feedbackTimer) clearTimeout(feedbackTimer);
    if (dragExpiryTimer !== null) {
      clearTimeout(dragExpiryTimer);
      dragExpiryTimer = null;
    }
    if (publishedLocalDrag) {
      publishedLocalDrag = false;
      ondrag?.(null);
    }
    keyboard.flushNudge();
    if (reportedSelection !== "") onselection?.([]);
    if (viewTimer) clearTimeout(viewTimer);
    if (viewSent !== "") onview?.(null);
  });

  function showFeedback(message: string): void {
    feedback = message;
    if (feedbackTimer) clearTimeout(feedbackTimer);
    feedbackTimer = setTimeout(() => {
      feedbackTimer = null;
      if (!destroyed) feedback = null;
    }, 2200);
  }

  function canRename(object: CanvasObject | null): boolean {
    if (!canWrite || !object?.block) return false;
    if (canvasBlockNamedApart(object.block)) {
      return !!onrename && !isLocked(object, "shape");
    }
    return !isLocked(object, "text") && object.textValue === undefined;
  }

  function focusBlockContent(id: CanvasObjectId): boolean {
    const content = surface?.querySelector<HTMLElement>(
      `[data-canvas-block-content="${CSS.escape(id)}"]`,
    );
    const first =
      content?.querySelector<HTMLElement>(
        'button:not([disabled]), [href], input:not([disabled]), select, textarea, [contenteditable="true"], [tabindex]:not([tabindex="-1"])',
      ) ??
      content?.querySelector<HTMLElement>('[data-canvas-embed][tabindex="-1"]');
    if (!first) return false;
    first.focus({ preventScroll: true });
    return true;
  }

  function focusLinkAddressInput(id: CanvasObjectId): boolean {
    const content = surface?.querySelector<HTMLElement>(
      `[data-canvas-block-content="${CSS.escape(id)}"]`,
    );
    const input = content?.querySelector<HTMLInputElement>(
      'input[type="url"]:not([disabled])',
    );
    if (input) {
      input.focus({ preventScroll: true });
      return true;
    }
    return focusBlockContent(id);
  }

  function grouped(ids: readonly CanvasObjectId[]): CanvasObjectId[] {
    return withGroups(shown, ids);
  }

  function chooseTool(next: Tool, focusSurface = false): void {
    if (next !== "hand" && next !== "select" && !canWrite) return;
    gestures.clearPendingMove();
    createGeneration += 1;
    if (editing) commitEditing();
    menu = null;
    editingValue = null;
    const wasSame = tool === next;
    tool = next;
    hover = null;
    if (next !== "select") selection = [];
    if (isPresetTool(next)) {
      nextPanelCollapsed = wasSame ? !nextPanelCollapsed : true;
    } else {
      nextPanelCollapsed = true;
    }
    entered = true;
    if (focusSurface) surface?.focus({ preventScroll: true });
  }

  function chooseArrowStyle(nextStyle: CanvasArrowStyle): void {
    nextPanelCollapsed = true;
    applyStyle({ arrow_style: nextStyle });
    surface?.focus({ preventScroll: true });
  }

  async function create(init: CanvasObjectInit, edit = false): Promise<void> {
    const gen = (createGeneration += 1);
    const ghost = { key: (ghostKey += 1), ...init };
    if (init.shape !== "arrow") ghosts = [...ghosts, ghost];
    tool = "select";
    const id = await oncreate(init);
    if (destroyed) return;
    ghosts = ghosts.filter((entry) => entry.key !== ghost.key);
    if (!id) return;
    const focusLeftCanvas =
      typeof document !== "undefined" &&
      document.activeElement !== null &&
      document.activeElement !== document.body &&
      !root?.contains(document.activeElement);
    const cancelled = () =>
      destroyed ||
      gen !== createGeneration ||
      tool !== "select" ||
      gesture !== null ||
      menu !== null ||
      editing !== null ||
      editingValue !== null ||
      (edit && focusLeftCanvas);
    if (cancelled()) {
      if (edit && init.shape === "text" && (init.text ?? "").trim() === "") {
        onremove([id]);
      }
      return;
    }
    selection = [id];
    if (edit) {
      await tick();
      if (cancelled()) {
        if (init.shape === "text" && (init.text ?? "").trim() === "") {
          selection = selection.filter((entry) => entry !== id);
          onremove([id]);
        }
        return;
      }
      editing = { id, value: init.text ?? "" };
    }
  }

  function finishDraw(shape: CanvasShape, start: Point, end: Point): void {
    const dragged = rectFromPoints(start, end);
    const tiny =
      dragged.width * viewport.zoom < DRAG_THRESHOLD * 2 &&
      dragged.height * viewport.zoom < DRAG_THRESHOLD * 2;
    if (shape === "text") {
      const box = fitTextBox(
        { ...start, width: 0, height: 0 },
        {
          width: 120,
          height: measureCanvasText("", surface, style.font_size).height,
        },
        style.text_align,
        style.text_valign,
      );
      void create(
        {
          shape,
          ...rounded(box),
          stroke: style.text_color,
          text_color: style.text_color,
          font_size: style.font_size,
          fill: "transparent",
          stroke_width: 0,
          text_align: style.text_align,
          text_valign: style.text_valign,
          text: "",
        },
        true,
      );
      return;
    }
    const rect = tiny
      ? {
          x: start.x - CANVAS_DEFAULTS.width / 2,
          y: start.y - CANVAS_DEFAULTS.height / 2,
          width: CANVAS_DEFAULTS.width,
          height: CANVAS_DEFAULTS.height,
        }
      : dragged;
    void create({
      shape,
      ...rounded(rect),
      ...style,
      text: "",
    });
  }

  function openMenu(
    screen: Point,
    hit: CanvasObject | null = null,
    dot: number | null = null,
  ): void {
    if (!canWrite) return;
    entered = true;
    if (hit && !selectionSet.has(hit.id)) selection = grouped([hit.id]);
    if (selection.length === 0) return;
    tool = "select";
    nextPanelCollapsed = true;
    const bounds = surface?.getBoundingClientRect();
    const width = bounds?.width ?? 0;
    const boundsHeight = bounds?.height ?? 0;
    menu = {
      view: "menu",
      x:
        width > 0
          ? Math.max(0, Math.min(screen.x, width))
          : Math.max(0, screen.x),
      y:
        boundsHeight > 0
          ? Math.max(0, Math.min(screen.y, boundsHeight))
          : Math.max(0, screen.y),
      ...(dot !== null && editedArrow?.points[dot]
        ? {
            dot: {
              arrow: editedArrow.id,
              index: dot,
              at: { ...editedArrow.points[dot] },
            },
          }
        : {}),
    };
    void tick().then(() => {
      if (!destroyed && actionsOpen) popoverRef?.focusMenu();
    });
  }

  function removeDots(indexes: number[] | "all"): void {
    const arrow = editedArrow;
    if (!arrow || arrow.points.length === 0) return;
    const points =
      indexes === "all"
        ? []
        : arrow.points.filter((_, index) => !indexes.includes(index));
    if (points.length === arrow.points.length) return;
    onchange([{ id: arrow.id, values: { points } }]);
  }

  function toolbarClearTop(): number {
    const bar = root?.querySelector<HTMLElement>(".canvas-toolbar");
    const clear = bar ? bar.offsetTop + bar.offsetHeight + 8 : 60;
    return Math.max(60, clear);
  }

  function openProperties(): void {
    if (!menu) return;
    const bounds = surface?.getBoundingClientRect();
    const width = bounds?.width ?? 0;
    const height = bounds?.height ?? 0;
    const panelWidth = Math.min(248, Math.max(180, window.innerWidth - 16));
    const minTop = toolbarClearTop();
    let x = Math.max(8, Math.min(menu.x, Math.max(8, width - panelWidth - 8)));
    let y = Math.max(minTop, menu.y);
    let yBottom: number | undefined;
    if (bounds && width > 0 && height > 0 && selectionBounds) {
      const gap = 16;
      let selLeft = selectionBounds.x * viewport.zoom + viewport.x;
      let selRight =
        (selectionBounds.x + selectionBounds.width) * viewport.zoom +
        viewport.x;
      let selTop = selectionBounds.y * viewport.zoom + viewport.y;
      let selBottom =
        (selectionBounds.y + selectionBounds.height) * viewport.zoom +
        viewport.y;
      let panX = 0;
      const margin = 16;
      if (selLeft < margin) {
        panX = margin - selLeft;
      } else if (selRight > width - margin) {
        panX = width - margin - selRight;
      }
      const nextRightScreen = bounds.left + selRight + panX;
      const nextLeftScreen = bounds.left + selLeft + panX;
      const roomRight = window.innerWidth - 8 - (nextRightScreen + gap);
      const roomLeft = nextLeftScreen - gap - 8;
      if (roomRight < panelWidth && roomLeft < panelWidth) {
        const neededLeftShift = panelWidth - roomRight;
        const maxSafeShift = Math.max(0, selLeft + panX - margin);
        if (neededLeftShift <= maxSafeShift) {
          panX -= neededLeftShift;
        } else {
          const neededRightShift = panelWidth - roomLeft;
          const maxRightShift = Math.max(0, width - margin - (selRight + panX));
          if (neededRightShift <= maxRightShift) {
            panX += neededRightShift;
          }
        }
      }

      let panY = 0;
      if (selTop < minTop) {
        panY = minTop - selTop;
      } else if (selBottom > height - 24) {
        panY = Math.max(minTop - selTop, height - 24 - selBottom);
      }

      if (Math.abs(panX) > 2 || Math.abs(panY) > 2) {
        setViewport({
          ...viewport,
          x: Math.round(viewport.x + panX),
          y: Math.round(viewport.y + panY),
        });
        selLeft = selectionBounds.x * viewport.zoom + viewport.x;
        selRight =
          (selectionBounds.x + selectionBounds.width) * viewport.zoom +
          viewport.x;
        selTop = selectionBounds.y * viewport.zoom + viewport.y;
        selBottom =
          (selectionBounds.y + selectionBounds.height) * viewport.zoom +
          viewport.y;
      }

      const rightX = selRight + gap;
      const leftX = selLeft - gap - panelWidth;
      const fitsRight =
        bounds.left + rightX + panelWidth <= window.innerWidth - 8;
      const fitsLeft = bounds.left + leftX >= 8;
      const centerOnLeft = (selLeft + selRight) / 2 < width / 2;
      if (fitsRight && (centerOnLeft || !fitsLeft)) {
        x = rightX;
      } else if (fitsLeft) {
        x = leftX;
      } else {
        const rightRoom = window.innerWidth - 8 - (bounds.left + selRight);
        const leftRoom = bounds.left + selLeft - 8;
        x =
          rightRoom >= leftRoom
            ? Math.round(window.innerWidth - 8 - panelWidth - bounds.left)
            : Math.round(8 - bounds.left);
      }
      y = Math.max(minTop, selTop);
      yBottom = Math.max(y, selBottom);
    }
    const allText =
      selected.length > 0 &&
      selected.every((object) => object.shape === "text");
    panelTab = allText ? "text" : "card";
    nextPanelCollapsed = true;
    menu = {
      view: "properties",
      x: Math.round(x),
      y: Math.round(y),
      ...(yBottom !== undefined ? { yBottom: Math.round(yBottom) } : {}),
    };
    void tick().then(() => {
      if (!destroyed && menuOpen) popoverRef?.focusPanel();
    });
  }

  function closePanel(event?: MouseEvent): void {
    event?.stopPropagation();
    if (menu) {
      menu = null;
    } else {
      nextPanelCollapsed = true;
    }
    surface?.focus({ preventScroll: true });
  }

  function act(action: () => void): void {
    menu = null;
    action();
    surface?.focus({ preventScroll: true });
  }

  function groupSelected(): void {
    if (!canGroup) return;
    const group = crypto.randomUUID();
    onchange(selected.map((object) => ({ id: object.id, values: { group } })));
  }

  function ungroupSelected(): void {
    const members = selected.filter((object) => object.group !== null);
    if (members.length === 0) return;
    onchange(
      members.map((object) => ({ id: object.id, values: { group: null } })),
    );
  }

  function startEditing(object: CanvasObject, rename = false): void {
    if (object.block && canvasBlockNamedApart(object.block)) {
      if (rename) {
        if (!canRename(object)) return;
        selection = [object.id];
        menu = null;
        editing = { id: object.id, value: object.title ?? "" };
        return;
      }
      selection = grouped([object.id]);
      if (!focusBlockContent(object.id)) {
        centerViewportOn([object]);
        pendingFocusId = object.id;
        void tick().then(() => {
          if (!destroyed) focusBlockContent(object.id);
          if (pendingFocusId === object.id) pendingFocusId = null;
        });
      }
      return;
    }
    if (!canWrite || isLocked(object, "text")) return;
    selection = [object.id];
    if (object.textValue !== undefined) {
      if (onvalue) editingValue = object.id;
      menu = null;
      return;
    }
    editing = { id: object.id, value: object.text };
  }

  function closeValueEditor(): void {
    if (editingValue === null) return;
    editingValue = null;
    surface?.focus({ preventScroll: true });
  }

  function valueEditorPlace(object: CanvasObject): Point {
    const bounds = surface?.getBoundingClientRect();
    const x = object.x * viewport.zoom + viewport.x;
    const y = (object.y + object.height) * viewport.zoom + viewport.y + 8;
    const editorHeight =
      propertyEntry(object.textValue).type === "color" ? 330 : 120;
    return {
      x: Math.max(8, Math.min(x, (bounds?.width ?? 0) - 308)),
      y: Math.max(8, Math.min(y, (bounds?.height ?? 0) - editorHeight)),
    };
  }

  function commitEditing(refocus = false): void {
    const current = editing;
    if (!current) return;
    editing = null;
    if (destroyed) return;
    const object = objects.find((entry) => entry.id === current.id);
    if (!object) return;
    if (refocus) surface?.focus({ preventScroll: true });
    if (object.block && canvasBlockNamedApart(object.block)) {
      if (current.value !== (object.title ?? "")) {
        onrename?.(object.id, current.value);
      }
      return;
    }
    if (
      object.shape === "text" &&
      current.value.trim() === "" &&
      !object.links.text
    ) {
      selection = selection.filter((id) => id !== object.id);
      onremove([object.id]);
      return;
    }
    const nextText = current.value;
    const nextValues: Partial<CanvasValues> = {};
    if (nextText !== object.text) nextValues.text = nextText;
    if (object.shape === "text") {
      const measured = measureCanvasText(nextText, surface, object.font_size);
      const keepWidth =
        isLocked(object, "width") ||
        (isLocked(object, "x") && object.text_align !== "left");
      const keepHeight =
        isLocked(object, "height") ||
        (isLocked(object, "y") && object.text_valign !== "top");
      const box = rounded(
        fitTextBox(
          object,
          {
            width: keepWidth ? object.width : measured.width,
            height: keepHeight ? object.height : measured.height,
          },
          object.text_align,
          object.text_valign,
        ),
      );
      for (const key of ["x", "y", "width", "height"] as const) {
        if (box[key] !== object[key] && !isLocked(object, key)) {
          nextValues[key] = box[key];
        }
      }
    }
    if (Object.keys(nextValues).length > 0) {
      onchange([{ id: object.id, values: nextValues }]);
    }
  }

  function removeSelected(): void {
    if (selected.length === 0) return;
    onremove(selected.map((object) => object.id));
    selection = [];
    menu = null;
  }

  async function duplicateSelected(): Promise<void> {
    if (selected.length === 0) return;
    const ids = await onduplicate(selected.map((object) => object.id));
    if (!destroyed && ids.length > 0) selection = ids;
  }

  function applyStyle(nextStyleValues: Partial<Style>): void {
    const next = { ...style, ...nextStyleValues };
    ownStyle = next;
    onstyle?.(next);
    if (!menuOpen) return;
    const changes = selected.flatMap((object): CanvasChange[] => {
      const rest: Partial<CanvasValues> = { ...nextStyleValues };
      if (object.shape === "arrow") {
        if (rest.stroke_style === "none") delete rest.stroke_style;
        delete rest.text_color;
        delete rest.font_size;
        delete rest.text_align;
        delete rest.text_valign;
      } else {
        delete rest.arrow_style;
      }
      if (isBlockObject(object)) {
        delete rest.text_color;
        delete rest.font_size;
        delete rest.text_align;
        delete rest.text_valign;
      }
      if (object.shape === "text" && rest.font_size) {
        const measured = measureCanvasText(
          object.text,
          surface,
          rest.font_size,
        );
        const box = rounded(
          fitTextBox(
            object,
            measured,
            rest.text_align ?? object.text_align,
            rest.text_valign ?? object.text_valign,
          ),
        );
        for (const key of ["x", "y", "width", "height"] as const) {
          if (box[key] !== object[key]) rest[key] = box[key];
        }
      }
      return Object.keys(rest).length > 0
        ? [{ id: object.id, values: rest }]
        : [];
    });
    if (changes.length > 0) onchange(changes);
  }

  function renameSelected(): void {
    const object = single;
    menu = null;
    if (object && canRename(object)) startEditing(object, true);
  }

  function refocus(event: MouseEvent): void {
    if (event.detail === 0) return;
    if ((event.target as HTMLElement | null)?.closest("summary, input")) {
      return;
    }
    surface?.focus({ preventScroll: true });
  }

  function zoomBy(direction: 1 | -1): void {
    entered = true;
    moveView(
      zoomAt(
        viewport,
        gestures.viewCenter(),
        stepZoom(viewport.zoom, direction),
      ),
    );
  }

  function resetZoom(): void {
    entered = true;
    moveView(zoomAt(viewport, gestures.viewCenter(), 1));
  }

  function computeFitViewport(bounds: Rect): Viewport {
    const toolbar = root?.querySelector<HTMLElement>(".canvas-toolbar");
    const covered = toolbar ? toolbar.offsetTop + toolbar.offsetHeight : 0;
    const bottomControls = root?.querySelector<HTMLElement>(
      ".canvas-bottom-controls",
    );
    const bottomClearance = bottomControls
      ? Math.min(viewSize.height * 0.35, bottomControls.offsetHeight + 18)
      : 0;
    const usable = {
      width: viewSize.width,
      height: Math.max(120, viewSize.height - bottomClearance),
    };
    return revealViewport({ x: 0, y: 0, zoom: 1 }, bounds, usable, 32, covered);
  }

  function fitToContent(): void {
    entered = true;
    const bounds = boundsForReveal(shown);
    if (!bounds) {
      moveView({ x: 0, y: 0, zoom: 1 });
      return;
    }
    moveView(computeFitViewport(bounds));
  }

  async function toggleExpanded(): Promise<void> {
    if (animating) return;
    const place = slot?.getBoundingClientRect();
    const moves =
      place !== undefined &&
      root !== null &&
      typeof root.animate === "function" &&
      !window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    const inPlace = {
      top: `${place?.top ?? 0}px`,
      left: `${place?.left ?? 0}px`,
      width: `${place?.width ?? 0}px`,
      height: `${place?.height ?? 0}px`,
      borderRadius: "8px",
    };
    const filling = {
      top: "0px",
      left: "0px",
      width: `${window.innerWidth}px`,
      height: `${window.innerHeight}px`,
      borderRadius: "0px",
    };
    const timing = { duration: 280, easing: "cubic-bezier(0.2, 0.8, 0.2, 1)" };
    menu = null;
    nextPanelCollapsed = true;
    if (!expanded) {
      entered = true;
      expanded = true;
      await tick();
      if (destroyed) return;
      gestures.invalidateSurfaceRect();
      if (moves) {
        const animation = root?.animate([inPlace, filling], timing);
        void animation?.finished
          .catch(() => undefined)
          .finally(() => {
            if (!destroyed) gestures.invalidateSurfaceRect();
          });
      }
    } else {
      if (moves && root) {
        animating = true;
        try {
          await root.animate([filling, inPlace], timing).finished;
        } catch {
        } finally {
          animating = false;
        }
      }
      if (destroyed) return;
      expanded = false;
      await tick();
      if (destroyed) return;
      gestures.invalidateSurfaceRect();
    }
    surface?.focus({ preventScroll: true });
  }

  function linkAnchor(property: CanvasProperty): string {
    return `[data-canvas="${CSS.escape(sectionId)}"] [data-canvas-link="${property}"]`;
  }

  function addFromPage(): void {
    nextPanelCollapsed = true;
    const rect = surface?.getBoundingClientRect();
    const center = toCanvasPoint(viewport, {
      x: (rect?.width ?? 0) / 2,
      y: (rect?.height ?? 0) / 2,
    });
    const anchor = `[data-canvas="${CSS.escape(sectionId)}"] [data-canvas-add-page]`;
    onlink(
      null,
      "text",
      anchor,
      {
        x: roundCanvas(center.x - CANVAS_DEFAULTS.width / 2),
        y: roundCanvas(center.y - CANVAS_DEFAULTS.height / 2),
      },
      { ...style, fill: leastUsedInk(objects) },
    );
  }

  function wheelAction(node: HTMLElement) {
    return gestures.wheel(node);
  }

  function twoFingersAction(node: HTMLElement) {
    return gestures.twoFingers(node);
  }
</script>

<svelte:window onkeydown={keyboard.handleWindowKeydown} />

<div
  bind:this={slot}
  class="canvas-slot"
  data-align={align}
  data-full-width={blockWidth === "full" ? "" : undefined}
  data-custom-width={typeof blockWidth === "number" ? "" : undefined}
  style:--canvas-height={`${shownHeight}px`}
  style:--canvas-frame-width={blockWidth === "full"
    ? "100%"
    : blockWidth !== null
      ? `${blockWidth}px`
      : undefined}
>
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div
    bind:this={root}
    class="canvas-root"
    class:expanded
    class:read-only={!canWrite}
    class:following={followed !== null}
    data-canvas={sectionId}
    data-canvas-entered={entered || expanded ? "" : undefined}
    data-canvas-paste={canWrite &&
    (onpasteobjects || onpastefiles || onpastelink)
      ? ""
      : undefined}
    style:--canvas-follow={followed?.color}
    onkeydown={(event) => {
      if (
        event.target instanceof Element &&
        event.target.closest(
          ".block-resize-handle, .canvas-height-handle, .block-layout-gear, .block-layout-menu",
        ) !== null
      ) {
        return;
      }
      keyboard.handleRootKeydown(event);
    }}
    onpointerdowncapture={markPointerInsideRoot}
    onfocusin={handleRootFocusIn}
    onfocusout={handleRootFocusOut}
  >
    <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
    <div
      bind:this={surface}
      class="canvas-surface"
      class:panning
      class:dragging={gesture?.kind === "pan"}
      class:zooming={zoomActive}
      class:dragging-many={draggingMany}
      class:drawing={shapeTool || tool === "arrow"}
      tabindex="0"
      role="application"
      aria-label="Canvas"
      aria-roledescription="canvas"
      aria-describedby={`${uid}-key-hint`}
      data-tool={tool}
      use:wheelAction
      use:twoFingersAction
      onpointerdowncapture={handleSurfacePointerDownCapture}
      onpointerdown={gestures.handlePointerDown}
      onpointermove={gestures.handlePointerMove}
      onpointerup={handleSurfacePointerUp}
      onpointercancel={gestures.handlePointerCancel}
      onpointerleave={gestures.leavePointer}
      onauxclickcapture={gestures.handleAuxClick}
      ondblclick={gestures.handleDoubleClick}
      oncontextmenu={gestures.handleContextMenu}
      onkeydowncapture={keyboard.handleKeydownCapture}
      onkeydown={keyboard.handleKeydown}
      onkeyup={keyboard.handleKeyup}
      onfocusin={handleSurfaceFocusIn}
      onfocusout={handleSurfaceFocusOut}
      onblur={() => (spaceHeld = false)}
      ondragover={gestures.handleDragOver}
      ondrop={gestures.handleDrop}
      data-canvas-paste={canWrite &&
      (onpasteobjects || onpastefiles || onpastelink)
        ? ""
        : undefined}
    >
      <div
        class="canvas-grid"
        aria-hidden="true"
        style:background-size={`${gridStep}px ${gridStep}px`}
        style:transform={`translate3d(${gridOffsetX}px, ${gridOffsetY}px, 0px)`}
      ></div>
      <div
        class="canvas-world"
        style:transform={`translate(${viewport.x}px, ${viewport.y}px) scale(${viewport.zoom})`}
      >
        <CanvasObjectLayer
          {sectionId}
          shown={visibleShown}
          {routes}
          {inViewportIds}
          {selectionSet}
          {selections}
          {draggingSelfIds}
          {draggingRemoteIds}
          {lodCache}
          {detailObjectIds}
          {zoomPinnedBlockIds}
          {zoomActive}
          {richBlockViewportIds}
          focusedBlockId={focusedEmbedId}
          pendingBlockId={pendingFocusId}
          {moveOffset}
          movingShapeIds={moveTopology?.shapeIds}
          rigidArrowIds={moveTopology?.rigidArrows}
          boundaryArrowIds={moveTopology?.boundaryArrowIds}
          {boundaryRoutes}
          {translateSelectionBox}
          hiddenArrowId={gesture?.kind === "end" && gesture.moved
            ? gesture.id
            : null}
          {canWrite}
          {inView}
          {viewportZoom}
          {barHeight}
          {editing}
          {values}
          {linkLabel}
          {blockContent}
          {ghosts}
          drawing={drawPreview}
          {style}
          selectionBounds={effectiveSelectionBounds}
          {selectedGroup}
          {selectedShapes}
          onEditInput={(value) => {
            if (editing) editing.value = value;
          }}
          onEditorKeydown={keyboard.handleEditorKeydown}
          onTitleKeydown={keyboard.handleTitleKeydown}
          onCommitEditing={() => commitEditing()}
          onCollapseExpanded={() => {
            if (expanded) expanded = false;
          }}
        />

        <CanvasArrowLayer
          {shown}
          {outlines}
          {routes}
          {selectionSet}
          {canWrite}
          {gesture}
          {tool}
          {hover}
          {style}
          {editedArrow}
          zoom={viewportZoom}
        />

        {#if gesture?.kind === "move"}
          <div
            class="canvas-snap-guide vertical"
            data-canvas-guide={xSnapGuide ? "x" : undefined}
            data-guide-at={xSnapGuide ? xSnapGuide.at : undefined}
            aria-hidden="true"
            style:--canvas-inverse={canvasInverse}
            style:display={xSnapGuide ? undefined : "none"}
            style:left={xSnapGuide ? `${xSnapGuide.at}px` : undefined}
            style:top={xSnapGuide ? `${xSnapGuide.from}px` : undefined}
            style:height={xSnapGuide
              ? `${Math.max(1, xSnapGuide.to - xSnapGuide.from)}px`
              : undefined}
          ></div>
          <div
            class="canvas-snap-guide horizontal"
            data-canvas-guide={ySnapGuide ? "y" : undefined}
            data-guide-at={ySnapGuide ? ySnapGuide.at : undefined}
            aria-hidden="true"
            style:--canvas-inverse={canvasInverse}
            style:display={ySnapGuide ? undefined : "none"}
            style:left={ySnapGuide ? `${ySnapGuide.from}px` : undefined}
            style:top={ySnapGuide ? `${ySnapGuide.at}px` : undefined}
            style:width={ySnapGuide
              ? `${Math.max(1, ySnapGuide.to - ySnapGuide.from)}px`
              : undefined}
          ></div>
        {/if}

        {#if marqueeRect}
          <div
            class="canvas-marquee"
            style:--canvas-inverse={canvasInverse}
            style:left={`${marqueeRect.x}px`}
            style:top={`${marqueeRect.y}px`}
            style:width={`${marqueeRect.width}px`}
            style:height={`${marqueeRect.height}px`}
          ></div>
        {/if}

        {#each pointers as pointer (pointer.clientId)}
          <div
            class="canvas-pointer"
            data-canvas-pointer={pointer.name}
            style:--canvas-inverse={canvasInverse}
            style:left={`${pointer.x}px`}
            style:top={`${pointer.y}px`}
            style:color={pointer.color}
          >
            <Icon name="cursor" />
                        <span class="canvas-pointer-name" style:background={pointer.color}>
              <span class="canvas-pointer-avatar" aria-hidden="true">
                <MemberAvatar name={pointer.name} avatarUrl={pointer.avatar} />
              </span>
              <span class="canvas-pointer-label">{pointer.name}</span>
            </span>
          </div>
        {/each}
      </div>

      {#if loading && objects.length === 0}
        <p class="canvas-hint">Loading canvas…</p>
      {:else if objects.length === 0 && ghosts.length === 0 && !drawPreview}
        <p class="canvas-hint">
          {canWrite
            ? "Pick a shape and drag to draw. Double-click to add text. Right-click an object for its properties."
            : "This canvas is empty."}
        </p>
      {/if}
    </div>

    <CanvasToolbar
      bind:this={toolbarRef}
      {uid}
      {canWrite}
      {tool}
      arrowStyle={style.arrow_style}
      nextPanelOpen={canWrite &&
        !menuOpen &&
        !addPageOpen &&
        isPresetTool(tool) &&
        !nextPanelCollapsed}
      {addPageOpen}
      hasInsert={Boolean(oninsert)}
      onChooseTool={chooseTool}
      onAddFromPage={addFromPage}
      onInsert={(kind) =>
        oninsert?.(kind, toCanvasPoint(viewport, gestures.viewCenter()))}
      onOpenInsertMenu={() => {
        nextPanelCollapsed = true;
      }}
      onFocusSurface={() => surface?.focus({ preventScroll: true })}
    />

    {#if followed}
            <div
        class="canvas-following"
        role="status"
        style:background={followed.color}
      >
        Following {followed.name}
      </div>
    {/if}

    {#if expanded && people.length > 0}
            <div class="canvas-presence">
        <PresenceAvatars
          users={people}
          {onopenuser}
          onpick={pickPerson}
          picked={people.find(
            (person) => person.name.toLowerCase() === following,
          )?.clientId ?? null}
        />
      </div>
    {/if}

    <button
      type="button"
      class="canvas-expand"
      aria-label={expanded
        ? "Exit full screen"
        : "Expand canvas to full screen"}
      title={expanded ? "Exit full screen (Esc)" : "Full screen"}
      aria-pressed={expanded}
      onclick={() => void toggleExpanded()}
    >
      <Icon name={expanded ? "collapse" : "expand"} />
    </button>

    {#if feedback}
      <div class="canvas-feedback" role="status" aria-live="polite">
        {feedback}
      </div>
    {/if}

    <CanvasPropertyPopover
      bind:this={popoverRef}
      {uid}
      {canWrite}
      {tool}
      {shapeTool}
      {menu}
      {actionsOpen}
      {menuOpen}
      {editedArrow}
      {single}
      {selected}
      {selectedShapes}
      {selectionBounds}
      {viewport}
      {expanded}
      {style}
      {barHeight}
      canRenameSingle={canRename(single)}
      {canGroup}
      {canUngroup}
      {nextPanelCollapsed}
      {panelTab}
      {linkLabel}
      {linkAnchor}
      getRoot={() => root}
      getSurface={() => surface}
      onAct={act}
      onRemoveDots={removeDots}
      onOpenProperties={openProperties}
      onRenameSelected={renameSelected}
      onGroupSelected={groupSelected}
      onUngroupSelected={ungroupSelected}
      onDuplicateSelected={() => void duplicateSelected()}
      onLayer={onlayer}
      onRemoveSelected={removeSelected}
      onSelectTab={(tab) => {
        panelTab = tab;
      }}
      onClosePanel={closePanel}
      onApplyStyle={applyStyle}
      onChange={onchange}
      onImageFit={onimagefit}
      onLinkLayout={onlinklayout}
      onLink={(objectId, property, anchor, at) =>
        onlink(objectId, property, anchor, at)}
      onUnlink={onunlink}
    />

    <div class="canvas-bottom-controls">
      {#if canWrite && onundo && onredo}
        <HistoryControls
          class="canvas-history"
          {canUndo}
          {canRedo}
          {onundo}
          {onredo}
          onclick={refocus}
        />
      {/if}
      <div class="canvas-controls-island">
        <ZoomControl
          variant="inline"
          class="canvas-zoom"
          zoom={viewportZoom}
          onzoomstep={zoomBy}
          onresetzoom={resetZoom}
          onclick={refocus}
        />
        <div class="canvas-fit-reveal">
          <div class="canvas-fit-reveal-inner">
            <span class="canvas-controls-separator" aria-hidden="true"></span>
            <button
              type="button"
              class="canvas-fit-btn has-key"
              aria-label="Fit canvas to view"
              aria-keyshortcuts="f"
              title="Fit to view"
              onclick={(event) => {
                fitToContent();
                refocus(event);
              }}
            >
              <Icon name="fit" size={15} />
              <span class="canvas-fit-label">Fit</span>
              <span class="canvas-fit-key" aria-hidden="true">F</span>
            </button>
          </div>
        </div>
      </div>
    </div>

    {#if canWrite && !expanded}
      <div class="canvas-layout-control">
        <BlockLayoutFooter
          {align}
          fullWidth={blockWidth === "full"}
          resizing={resizeMode}
          hasCustomWidth={blockWidth !== null}
          ariaLabel="Canvas layout settings"
          placement="bottom-end"
          variant="island"
          onAlignChange={setBlockAlign}
          onFullWidth={() => {
            commitBlockWidth("full");
            if (resizeMode) setActiveResizeBlock(null);
          }}
          onToggleResize={() => {
            setActiveResizeBlock(resizeMode ? null : uid);
          }}
          onExitResize={() => {
            if (resizeMode) setActiveResizeBlock(null);
          }}
          onStepWidth={stepBlockWidth}
          onStepHeight={stepCanvasHeight}
          onResetWidth={resetBlockWidth}
        />
      </div>
      {#if align === "right" || align === "center"}
        <BlockResizeHandle
          {align}
          side="start"
          variant="edge"
          active={resizeMode}
          focusable={resizeMode}
          ariaLabel={align === "center"
            ? "Resize canvas width from left"
            : "Resize canvas width"}
          title={resizeMode
            ? "Drag or use ←/→ arrow keys to resize canvas width (double-click to reset, Esc to exit)"
            : "Drag to resize canvas width (double-click to reset)"}
          getHost={() => slot}
          onResize={(width) => {
            blockWidth = width;
          }}
          onCommit={commitBlockWidth}
          onReset={resetBlockWidth}
        />
      {/if}
      {#if align === "left" || align === "center"}
        <BlockResizeHandle
          {align}
          side="end"
          variant="edge"
          active={resizeMode}
          focusable={resizeMode}
          ariaLabel={align === "center"
            ? "Resize canvas width from right"
            : "Resize canvas width"}
          title={resizeMode
            ? "Drag or use ←/→ arrow keys to resize canvas width (double-click to reset, Esc to exit)"
            : "Drag to resize canvas width (double-click to reset)"}
          getHost={() => slot}
          onResize={(width) => {
            blockWidth = width;
          }}
          onCommit={commitBlockWidth}
          onReset={resetBlockWidth}
        />
      {/if}
      <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
      <div
        class="canvas-height-handle"
        class:is-resizing={resizeMode}
        role="separator"
        aria-orientation="horizontal"
        aria-label="Resize canvas height"
        aria-valuemin={CANVAS_MIN_HEIGHT}
        aria-valuemax={CANVAS_MAX_HEIGHT}
        aria-valuenow={Math.round(shownHeight)}
        tabindex={resizeMode ? 0 : undefined}
        title={resizeMode
          ? "Drag or use ↑/↓ arrow keys to resize canvas height (Esc to exit)"
          : "Drag to resize canvas height"}
        onpointerdown={gestures.startHeightDrag}
        onpointermove={gestures.moveHeightDrag}
        onpointerup={gestures.endHeightDrag}
        onpointercancel={gestures.endHeightDrag}
        onkeydown={handleHeightKeydown}
      ></div>
    {/if}

    {#if editingValue}
      {@const object = shown.find((entry) => entry.id === editingValue)}
      {#if object && object.textValue !== undefined}
        {@const place = valueEditorPlace(object)}
        <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
        <div
          class="canvas-value-editor"
          role="group"
          aria-label="Edit value"
          style:left={`${place.x}px`}
          style:top={`${place.y}px`}
          onkeydown={keyboard.handleValueEditorKeydown}
        >
          <div class="canvas-panel-head">
            <strong>
              {object.links.text ? linkLabel(object.links.text) : "Value"}
            </strong>
            <button
              type="button"
              class="canvas-panel-close"
              aria-label="Close the value editor"
              onclick={closeValueEditor}
            >
              <Icon name="close" size={12} />
            </button>
          </div>
          <PropertyValueEditor
            value={object.textValue}
            documents={values.linkOptions ?? values.documents}
            users={values.users}
            showType={false}
            commitInPlace
            colorInline
            loadReferenceTarget={values.loadReferenceTarget}
            ondone={closeValueEditor}
            onchange={(next) => onvalue?.(object.id, next)}
          />
        </div>
      {/if}
    {/if}

    <span id={`${uid}-key-hint`} class="visually-hidden">
      {entered || expanded
        ? "Inside canvas; use arrow keys to pan or move selection, press Escape to exit."
        : "Press Enter to enter the canvas; use arrow keys to move between blocks."}
    </span>
    {@render linkForm?.()}
  </div>
</div>
