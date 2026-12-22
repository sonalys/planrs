<script lang="ts" module>
  import type {
    CanvasInk,
    CanvasPinLinkableProperty,
    CanvasStyle,
    Point,
    Rect,
    Viewport,
  } from "@/lib/models/canvas/canvas";
  import type { CanvasBlockKind } from "@/lib/models/canvas/canvasBlock";
  import type {
    CanvasObjectsClipboardPayload,
    MapObjectsClipboardPayload,
  } from "@/lib/editor/pageClipboard";
  import type { CanvasObjectId, DocumentId } from "@/lib/models/ids";
  import type {
    MapCoordinates,
    MapDisplayConfig,
    MapPinInit,
    MapViewportBounds,
  } from "@/lib/models/map/map";
  import type { ImageBlockConfig } from "@/lib/models/types";
  import { cacheJson, jsonStorageKey, readJson } from "@/lib/storage/jsonCache";
  import type { PointerTool } from "./canvasGestures";

  export type CanvasMapRectConverter = (rect: Rect) => {
    x: number;
    y: number;
    width: number;
    height: number;
    ref_zoom: number;
  };

  export interface CanvasMapConfig {
    display: MapDisplayConfig;
    networkOnline: boolean;
    pinStyle?: { icon: string; color: CanvasInk };
    onPinStyle?: (patch: { icon?: string; color?: CanvasInk }) => void;
    onDisplayChange?: (patch: Partial<MapDisplayConfig>) => void;
    onCreatePin?: (init: MapPinInit) => Promise<CanvasObjectId | null>;
    onPinLink?: (
      objectId: CanvasObjectId | null,
      property: CanvasPinLinkableProperty,
      anchor: string,
    ) => void;
    onPinUnlink?: (
      objectId: CanvasObjectId,
      property: CanvasPinLinkableProperty,
    ) => void;
    onOpenLinkedSource?: (docId: DocumentId, property: string) => void;
    onPasteMapObjects?: (
      payload: MapObjectsClipboardPayload | CanvasObjectsClipboardPayload,
      options: {
        center: MapCoordinates | null;
        viewportBounds: MapViewportBounds | null;
        zoom: number;
        step: number;
      },
    ) => Promise<CanvasObjectId[]>;
    onDuplicateMap?: (
      ids: CanvasObjectId[],
      offsetMercator: number,
    ) => Promise<CanvasObjectId[]>;
    onInsertMap?: (
      kind: CanvasBlockKind,
      atScreen: Point,
      toStoredRect: CanvasMapRectConverter,
    ) => void;
    onPasteFilesMap?: (
      files: File[],
      atScreen: Point,
      toStoredRect: CanvasMapRectConverter,
    ) => void;
    onDropFilesMap?: (
      files: File[],
      atScreen: Point,
      toStoredRect: CanvasMapRectConverter,
    ) => void;
    onPasteImageBlocksMap?: (
      images: ImageBlockConfig[],
      atScreen: Point,
      toStoredRect: CanvasMapRectConverter,
    ) => void;
    onPasteLinkMap?: (
      href: string,
      atScreen: Point,
      toStoredRect: CanvasMapRectConverter,
    ) => void;
    onAddFromPageMap?: (
      anchor: string,
      atScreen: Point,
      init: Partial<CanvasStyle>,
      toStoredRect: CanvasMapRectConverter,
    ) => void;
    onSharePlaceMap?: (
      atScreen: Point,
      toStoredRect: CanvasMapRectConverter,
      zoom: number,
    ) => void;
  }

  const viewports = new Map<string, Viewport>();
  const takenSelections = new Map<string, number>();
  const EMPTY_IDS: ReadonlySet<string> = new Set();
  const CANVAS_POINTER_TOOL_KEY = "canvasPointerTool";
  const MAP_POINTER_TOOL_KEY = "mapPointerTool";
  const canvasPointerToolListeners = new Set<(next: PointerTool) => void>();
  const mapPointerToolListeners = new Set<(next: PointerTool) => void>();
  let lastCanvasClipboard: { payload: string; plain: string } | null = null;
  let lastMapClipboard: { payload: string; plain: string } | null = null;

  function pointerToolKey(mapMode: boolean): string {
    return mapMode ? MAP_POINTER_TOOL_KEY : CANVAS_POINTER_TOOL_KEY;
  }

  function readPointerToolPref(mapMode: boolean): PointerTool {
    const stored = readJson<unknown>(pointerToolKey(mapMode), "select");
    return stored === "hand" ? "hand" : "select";
  }

  function writePointerToolPref(mapMode: boolean, next: PointerTool): void {
    cacheJson(pointerToolKey(mapMode), next);
    const listeners = mapMode
      ? mapPointerToolListeners
      : canvasPointerToolListeners;
    for (const listener of listeners) listener(next);
  }
</script>

<script lang="ts">
  import "@/styles/canvas.css";
  import "@/styles/map-block.css";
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
  import FloatingMenu from "@/lib/components/common/FloatingMenu.svelte";
  import HistoryControls from "@/lib/components/common/HistoryControls.svelte";
  import Icon from "@/lib/components/common/Icon.svelte";
  import PresenceAvatars from "@/lib/components/common/PresenceAvatars.svelte";
  import ZoomControl from "@/lib/components/common/ZoomControl.svelte";
  import MapBackgroundLayer from "@/lib/components/map/MapBackgroundLayer.svelte";
  import MapDisplayPopover from "@/lib/components/map/MapDisplayPopover.svelte";
  import MapOfflineFallback from "@/lib/components/map/MapOfflineFallback.svelte";
  import MapPinLayer from "@/lib/components/map/MapPinLayer.svelte";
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
    type CanvasValues,
    canvasBlockNamedApart,
    canvasPlainText,
    canvasViewportRect,
    fitTextBox,
    followViewport,
    leastUsedInk,
    pruneCanvasLodCache,
    readCanvasLodBit,
    readCanvasStyle,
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
    withGroups,
    writeCanvasLodBit,
    zoomAt,
  } from "@/lib/models/canvas/canvas";
  import {
    type CanvasBlockValue,
    type CanvasEmbedContext,
    type CanvasImageDownload,
    type CanvasImageFit,
    type CanvasLinkConfig,
    canvasBlockBarHeight,
    canvasImageFit,
    canvasImageNaturalSize,
    fittedCanvasImageRect,
    isFramelessCanvasBlock,
  } from "@/lib/models/canvas/canvasBlock";
  import {
    type MapObjectId,
    type UserId,
    uuidv7,
  } from "@/lib/models/ids";
  import {
    type ClipboardData,
    registerClipboardOwner,
  } from "@/lib/editor/clipboardCommands";
  import { htmlIsLoneLink } from "@/lib/editor/clipboardHtml";
  import {
    clipboardImageFiles,
    readClipboardForPaste,
    readClipboardImages,
  } from "@/lib/editor/imageFiles";
  import {
    CANVAS_CLIPBOARD_MIME,
    MAP_CLIPBOARD_MIME,
    PAGE_CLIPBOARD_MIME,
    parseCanvasObjectsClipboard,
    parseMapObjectsClipboard,
    parsePageClipboard,
  } from "@/lib/editor/pageClipboard";
  import {
    buildMapProjectionFrame,
    clampLat,
    computeMapLod,
    createMapFrameAnchor,
    DEFAULT_MAP_DISPLAY,
    DEFAULT_MAP_ZOOM,
    formatDecimalCoordinates,
    frameChangesToStoredMapChanges,
    frameInitToStoredMapInit,
    framePointToLngLat,
    framePointToMercator,
    isDefaultMapDisplay,
    isGlobePointOccluded,
    lngLatToMercator,
    mapBoundsForCanvasObjects,
    mapColorCss,
    mapDisplaysEqual,
    mapWorldSize,
    mapZoomToScale,
    MAX_MAP_ZOOM,
    mercatorToFramePoint,
    MIN_MAP_ZOOM,
    normalizeMapDisplay,
    projectMapObjectToFrame,
    roundCoordinate,
    screenRectToStoredMapRect,
    shouldReanchorMapFrame,
    wrapLng,
    type MapCameraState,
    type MapFrameAnchor,
    type MapLodCluster,
    type MapLodPinInput,
    type MapProjectionFrame,
  } from "@/lib/models/map/map";
  import { loneLink } from "@/lib/models/page/link";
  import { propertyEntry } from "@/lib/models/page/properties";
  import CanvasDomPortalLayer, {
    type CanvasEditingState,
    type CanvasValueContext,
  } from "./CanvasDomPortalLayer.svelte";
  import CanvasPropertyPopover, {
    type CanvasMenuState,
    type PanelTab,
  } from "./CanvasPropertyPopover.svelte";
  import CanvasToolbar from "./CanvasToolbar.svelte";
  import {
    buildCanvasDropPreviewSlots,
    type CanvasFileDropPreview,
    sameCanvasFileDropPreview,
  } from "./canvasDropPreview";
  import type {
    CanvasHoveredControl,
    CanvasRemoteFrame,
    DrawingPreview,
  } from "./canvasDraw";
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
  import { CanvasBlockRenderEngine } from "./canvasRenderEngine";
  import {
    createCanvasHeroExpander,
    observeCanvasSurface,
    readDevicePixelRatio,
  } from "./canvasSurface";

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
    blockBarActions?: Snippet<[CanvasEmbedContext]>;

    inView?: boolean;
    fitOnMount?: boolean;

    oninsert?: (kind: CanvasBlockKind, at: Point) => void;

    onpastefiles?: (files: File[], at: Point) => void;

    ondropfiles?: (files: File[], at: Point) => void;

    onpasteimageblocks?: (images: ImageBlockConfig[], at: Point) => void;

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
      fit?: boolean;
      openProperties?: boolean;
    } | null;

    map?: CanvasMapConfig;

    canUndo?: boolean;
    canRedo?: boolean;
    onundo?: () => void;
    onredo?: () => void;
    sharePlacementActive?: boolean;
    sharePlacementBusy?: boolean;
    onshareplace?: (at: Point) => void;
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
    blockBarActions,
    inView = false,
    fitOnMount = true,
    oninsert,
    onpastefiles,
    ondropfiles,
    onpasteimageblocks,
    onpastelink,
    oncopyobjects,
    onpasteobjects,
    selectRequest = null,
    map,
    canUndo = false,
    canRedo = false,
    onundo,
    onredo,
    sharePlacementActive = false,
    sharePlacementBusy = false,
    onshareplace,
  }: Props = $props();

  const isMapMode = $derived(map !== undefined);
  const mapOnline = $derived(map ? Boolean(map.networkOnline) : true);
  let mapBgRef = $state<MapBackgroundLayer | null>(null);
  let mapCamera = $state.raw<MapCameraState | null>(null);
  let mapAnchor = $state.raw<MapFrameAnchor | null>(null);
  let mapReady = $state(false);
  let webglUnavailable = $state(false);
  let mapDisplayMenuOpen = $state(false);
  let mapDisplayTriggerEl = $state<HTMLButtonElement | null>(null);
  let mapUnplacedMenuOpen = $state(false);
  let mapUnplacedTriggerEl = $state<HTMLButtonElement | null>(null);
  let localMapDisplayOverride = $state<Partial<MapDisplayConfig>>({});
  let ownPinStyle = $state<{ icon: string; color: CanvasInk }>({
    icon: "pin",
    color: "blue",
  });
  const activePinStyle = $derived(map?.pinStyle ?? ownPinStyle);
  const persistedMapDisplay = $derived(normalizeMapDisplay(map?.display));
  const effectiveMapDisplay = $derived<MapDisplayConfig>(
    canWrite && map?.onDisplayChange
      ? persistedMapDisplay
      : normalizeMapDisplay({
          ...persistedMapDisplay,
          ...localMapDisplayOverride,
        }),
  );
  const hasReaderMapDisplayOverride = $derived(
    !canWrite && !mapDisplaysEqual(effectiveMapDisplay, persistedMapDisplay),
  );
  const hasActiveMapDisplayCustomization = $derived(
    canWrite
      ? !isDefaultMapDisplay(effectiveMapDisplay)
      : hasReaderMapDisplayOverride,
  );
  const mapInteractive = $derived(
    isMapMode && mapOnline && !webglUnavailable,
  );

  function readDarkThemeActive(): boolean {
    if (typeof document !== "undefined") {
      const meta = document.head?.querySelector<HTMLMetaElement>(
        'meta[name="color-scheme"]',
      );
      const content = meta?.getAttribute("content")?.trim().toLowerCase();
      if (content === "dark") return true;
      if (content === "light") return false;
    }
    if (
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function"
    ) {
      return window.matchMedia("(prefers-color-scheme: dark)").matches;
    }
    return false;
  }

  let darkTheme = $state(readDarkThemeActive());

  const mapInitialFit = $derived(
    isMapMode ? mapBoundsForCanvasObjects(objects) : null,
  );
  const mapBoundsSignature = $derived.by(() => {
    if (!isMapMode) return "";
    const parts: string[] = [];
    for (const object of objects) {
      if (object.shape === "pin") {
        if (object.pin?.coordinates) {
          parts.push(
            `${object.id}:${object.pin.coordinates.lat},${object.pin.coordinates.lng}`,
          );
        }
      } else if (object.shape !== "arrow") {
        parts.push(
          `${object.id}:${object.x},${object.y},${object.width},${object.height},${object.ref_zoom ?? DEFAULT_MAP_ZOOM}`,
        );
      }
    }
    return parts.join("|");
  });
  const unplacedPins = $derived.by(() => {
    if (!isMapMode) return [] as CanvasObject[];
    return objects.filter(
      (object) => object.shape === "pin" && object.pin?.coordinates === null,
    );
  });
  const rawObjectsById = $derived.by(() => {
    const mapById = new Map<string, CanvasObject>();
    for (const object of objects) mapById.set(object.id, object);
    return mapById;
  });
  const effectiveMapCamera = $derived.by<MapCameraState | null>(() => {
    if (!isMapMode) return null;
    if (mapCamera) return mapCamera;
    const fit = mapInitialFit;
    const center =
      fit?.kind === "bounds"
        ? {
            lat: (fit.bounds[0][1] + fit.bounds[1][1]) / 2,
            lng: (fit.bounds[0][0] + fit.bounds[1][0]) / 2,
          }
        : fit
          ? { lat: fit.center[1], lng: fit.center[0] }
          : { lat: 20, lng: 0 };
    const zoom =
      fit && fit.kind !== "bounds" ? fit.zoom : DEFAULT_MAP_ZOOM;
    return {
      center,
      zoom,
      bearing: 0,
      pitch: effectiveMapDisplay.tilt3d ? 45 : 0,
      projection: effectiveMapDisplay.projection,
      width: viewSize.width || 640,
      height: viewSize.height || 420,
    };
  });
  const activeMapAnchor = $derived.by<MapFrameAnchor | null>(() => {
    if (!effectiveMapCamera) return null;
    if (mapAnchor) return mapAnchor;
    return createMapFrameAnchor(
      effectiveMapCamera.center,
      effectiveMapCamera.zoom,
    );
  });
  const mapFrame = $derived.by<MapProjectionFrame | null>(() => {
    if (!effectiveMapCamera || !activeMapAnchor) return null;
    return buildMapProjectionFrame(effectiveMapCamera, activeMapAnchor);
  });
  const mapBearing = $derived(effectiveMapCamera?.bearing ?? 0);
  const mapPitch = $derived(effectiveMapCamera?.pitch ?? 0);
  const mapZoom = $derived(effectiveMapCamera?.zoom ?? DEFAULT_MAP_ZOOM);
  const showMapCompass = $derived(
    isMapMode &&
      mapReady &&
      (Math.abs(mapBearing) > 0.5 || Math.abs(mapPitch) > 0.5),
  );

  function handleMapCameraChange(cam: MapCameraState): void {
    let nextAnchor = mapAnchor;
    if (!nextAnchor || shouldReanchorMapFrame(nextAnchor, cam)) {
      nextAnchor = createMapFrameAnchor(cam.center, cam.zoom);
      mapAnchor = nextAnchor;
    }
    mapCamera = cam;
    const frame = buildMapProjectionFrame(cam, nextAnchor);
    liveViewport = frame.viewport;
    engine?.setViewport(frame.viewport);
    if (worldEl) {
      worldEl.style.transform = `translate(${frame.viewport.x}px, ${frame.viewport.y}px) scale(${frame.viewport.zoom})`;
    }
    if (frame.viewport.zoom !== viewportZoom) {
      viewportZoom = frame.viewport.zoom;
    }
    viewport = frame.viewport;
    if (onview && cam.width > 0 && cam.height > 0) {
      publishView({
        x: roundCoordinate(cam.center.lng),
        y: roundCoordinate(cam.center.lat),
        zoom: Math.round(cam.zoom * 100) / 100,
      });
    }
  }

  function handleMapDisplayChange(patch: Partial<MapDisplayConfig>): void {
    if (canWrite && map?.onDisplayChange) {
      map.onDisplayChange(patch);
    } else {
      localMapDisplayOverride = { ...localMapDisplayOverride, ...patch };
    }
  }

  function handleMapDisplayReset(): void {
    if (canWrite && map?.onDisplayChange) {
      map.onDisplayChange({ ...DEFAULT_MAP_DISPLAY });
    } else {
      localMapDisplayOverride = {};
    }
  }

  function applyPinStyle(patch: { icon?: string; color?: CanvasInk }): void {
    ownPinStyle = { ...activePinStyle, ...patch };
    map?.onPinStyle?.(patch);
  }

  function toStoredMapRect(rect: Rect): {
    x: number;
    y: number;
    width: number;
    height: number;
    ref_zoom: number;
  } {
    if (!mapFrame) {
      return {
        x: 0.5,
        y: 0.5,
        width: rect.width,
        height: rect.height,
        ref_zoom: DEFAULT_MAP_ZOOM,
      };
    }
    return screenRectToStoredMapRect(rect, mapFrame, (pt) =>
      mapBgRef?.unproject(pt) ?? null,
    );
  }

  function normalizeFittedImageChanges(
    changes: readonly CanvasChange[],
  ): CanvasChange[] {
    const offsets = fittedProjection.offsets;
    if (offsets.size === 0) return changes as CanvasChange[];
    let changed = false;
    const next = changes.map((change) => {
      const entry = offsets.get(change.id);
      if (!entry) return change;
      const hasSize =
        change.values.width !== undefined || change.values.height !== undefined;
      const hasPos =
        change.values.x !== undefined || change.values.y !== undefined;
      if (!hasSize && hasPos) {
        changed = true;
        return {
          ...change,
          values: {
            ...change.values,
            ...(change.values.x !== undefined
              ? { x: roundCanvas(change.values.x - entry.dx) }
              : {}),
            ...(change.values.y !== undefined
              ? { y: roundCanvas(change.values.y - entry.dy) }
              : {}),
          },
        };
      }
      if (hasSize && !hasPos) {
        const raw = rawObjectsById.get(change.id);
        const canX = raw ? !isLocked(raw, "x") : true;
        const canY = raw ? !isLocked(raw, "y") : true;
        if (canX || canY) {
          changed = true;
          return {
            ...change,
            values: {
              ...change.values,
              ...(canX ? { x: entry.x } : {}),
              ...(canY ? { y: entry.y } : {}),
            },
          };
        }
      }
      return change;
    });
    return changed ? next : (changes as CanvasChange[]);
  }

  function emitChanges(
    changes: CanvasChange[],
    options?: { fit?: boolean },
  ): void {
    const normalized = normalizeFittedImageChanges(changes);
    if (normalized.length === 0) return;
    if (!isMapMode || !mapFrame) {
      onchange(normalized);
      return;
    }
    const stored = frameChangesToStoredMapChanges(
      normalized,
      rawObjectsById,
      mapFrame,
      {
        unprojectScreen: (pt) => mapBgRef?.unproject(pt) ?? null,
        pinModes: mapLodState.visiblePinModes,
      },
    );
    onchange(stored);
    if (options?.fit) {
      for (const change of stored) {
        if (change.values.coordinates) {
          mapBgRef?.jumpToCamera({
            center: [
              change.values.coordinates.lng,
              change.values.coordinates.lat,
            ],
          });
          break;
        }
      }
    }
  }

  function emitCreate(init: CanvasObjectInit): Promise<CanvasObjectId | null> {
    if (!isMapMode || !mapFrame) return oncreate(init);
    const stored = frameInitToStoredMapInit(init, mapFrame, (pt) =>
      mapBgRef?.unproject(pt) ?? null,
    );
    return oncreate(stored);
  }

  function handleClusterClick(cluster: MapLodCluster): void {
    if (!mapBgRef || !mapFrame) return;
    const [[w, s], [e, n]] = cluster.bounds;
    if (Math.abs(e - w) > 1e-6 || Math.abs(n - s) > 1e-6) {
      mapBgRef.fitToFit(
        {
          kind: "bounds",
          bounds: cluster.bounds,
          maxZoom: Math.min(MAX_MAP_ZOOM, Math.max(mapFrame.zoom + 2, 16)),
        },
        true,
      );
    } else {
      mapBgRef.zoomTo(
        Math.min(MAX_MAP_ZOOM, mapFrame.zoom + 2),
        { x: cluster.x, y: cluster.y },
        true,
      );
    }
  }

  function copyPinCoordinates(lat: number, lng: number): void {
    const text = formatDecimalCoordinates(lat, lng);
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(text).catch(() => undefined);
    }
    showFeedback(`Copied ${text}`);
  }

  function pinLinkAnchor(property: CanvasPinLinkableProperty): string {
    return `[data-canvas="${CSS.escape(sectionId)}"] [data-map-link="${property}"]`;
  }

  function openPinProperties(
    pin: CanvasObject,
    options?: { focusName?: boolean },
  ): void {
    entered = true;
    tool = "select";
    nextPanelCollapsed = true;
    selection = [pin.id];
    pushSelectionToEngine([pin.id], false);
    const projected = shownIndex.byId.get(pin.id);
    const cx = projected
      ? (projected.x + projected.width / 2) * liveViewport.zoom + liveViewport.x
      : (viewSize.width || 320) / 2;
    const cy = projected
      ? (projected.y + projected.height / 2) * liveViewport.zoom + liveViewport.y
      : toolbarClearTop();
    menu = {
      view: "properties",
      x: Math.round(Math.max(8, cx)),
      y: Math.round(Math.max(toolbarClearTop(), cy)),
    };
    void tick().then(() => {
      if (!destroyed && menuOpen) {
        if (options?.focusName && popoverRef?.focusPinName()) return;
        popoverRef?.focusPanel();
      }
    });
  }

  async function placePin(screen: Point, point: Point): Promise<void> {
    if (!canWrite || !map?.onCreatePin) return;
    const coords =
      mapBgRef?.unproject(screen) ??
      (mapFrame ? framePointToLngLat(point, mapFrame) : null);
    if (!coords) return;
    const gen = (createGeneration += 1);
    tool = "select";
    nextPanelCollapsed = true;
    const id = await map.onCreatePin({
      coordinates: {
        lat: roundCoordinate(clampLat(coords.lat)),
        lng: roundCoordinate(wrapLng(coords.lng)),
      },
      name: "",
      icon: activePinStyle.icon,
      color: activePinStyle.color,
    });
    if (destroyed || !id || gen !== createGeneration) return;
    selection = [id];
    entered = true;
    pushSelectionToEngine([id], false);
    await tick();
    if (destroyed || gen !== createGeneration) return;
    const placed = shownIndex.byId.get(id) ?? rawObjectsById.get(id);
    if (placed) openPinProperties(placed, { focusName: true });
  }

  function zoomMapByWheel(event: WheelEvent, screen: Point): void {
    if (!mapBgRef) return;
    const unit =
      event.deltaMode === 1 ? 32 : event.deltaMode === 2 ? 400 : 1;
    const normalized = event.deltaY * unit;
    if (!Number.isFinite(normalized) || normalized === 0) return;
    const deltaZoom = Math.max(-1.5, Math.min(1.5, -normalized * 0.0025));
    const current = mapBgRef.getCamera()?.zoom ?? mapZoom;
    mapBgRef.zoomTo(current + deltaZoom, screen, false);
  }

  function pinchMapTo(
    dx: number,
    dy: number,
    scaleFactor: number,
    around: Point,
  ): void {
    if (!mapBgRef) return;
    if (Math.abs(dx) > 0.01 || Math.abs(dy) > 0.01) {
      mapBgRef.panBy(dx, dy, false);
    }
    if (Number.isFinite(scaleFactor) && scaleFactor > 0 && Math.abs(scaleFactor - 1) > 1e-4) {
      const current = mapBgRef.getCamera()?.zoom ?? mapZoom;
      mapBgRef.zoomTo(current + Math.log2(scaleFactor), around, false);
    }
  }

  const uid = $props.id();

  let surface = $state<HTMLDivElement | null>(null);
  let canvasEl = $state<HTMLCanvasElement | null>(null);
  let overlayCanvasEl = $state<HTMLCanvasElement | null>(null);
  let worldEl = $state<HTMLDivElement | null>(null);
  let slot = $state<HTMLDivElement | null>(null);
  let root = $state<HTMLDivElement | null>(null);
  let toolbarRef = $state<CanvasToolbar | null>(null);
  let popoverRef = $state<CanvasPropertyPopover | null>(null);
  let engine = $state.raw<CanvasBlockRenderEngine | null>(null);
  let cvSkipped = false;
  let docHidden =
    typeof document !== "undefined" ? Boolean(document.hidden) : false;

  const EMPTY_OBJECT_IDS: readonly CanvasObjectId[] = [];
  const initialPointerTool = readPointerToolPref(untrack(() => isMapMode));
  let preferredTool = $state<PointerTool>(initialPointerTool);
  let tool = $state<Tool>(initialPointerTool);
  let lastPointerToolMode = untrack(() => isMapMode);
  let selection = $state.raw<CanvasObjectId[]>([]);
  let liveViewport: Viewport = { x: 0, y: 0, zoom: 1 };
  let viewport = $state.raw<Viewport>({ x: 0, y: 0, zoom: 1 });
  let viewportZoom = $state(1);
  let liveGesture: Gesture | null = null;
  let gesture = $state.raw<Gesture | null>(null);
  let drafts = $state.raw<Record<string, Draft>>({});
  let liveMoveOffset: { dx: number; dy: number } | null = null;
  let moveOffset = $state.raw<{ dx: number; dy: number } | null>(null);
  let liveMarqueeRect: Rect | null = null;
  let liveDrawPreview: DrawingPreview | null = null;
  let hasDrawPreview = $state(false);
  let liveSnapGuides: CanvasSnapGuide[] = [];
  let liveHover: { at: Point; target: Attachment | null } | null = null;
  let liveHoveredControl: CanvasHoveredControl | null = null;
  let appliedCursor = "";
  let appliedTitle = "";
  let zoomActive = $state(false);
  let zoomPinnedBlockIds = $state.raw<ReadonlySet<string>>(EMPTY_IDS);
  let zoomSettleTimer: ReturnType<typeof setTimeout> | null = null;
  let menu = $state<CanvasMenuState | null>(null);
  let panelTab = $state<PanelTab>("card");
  const heroExpander = createCanvasHeroExpander();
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
      if (request.reveal || request.fit) {
        revealSelection(request.focusSurface ?? true);
        if (request.openProperties && picked.length === 1) {
          const targetObj =
            shownIndex.byId.get(picked[0]!) ?? rawObjectsById.get(picked[0]!);
          if (targetObj) openPinProperties(targetObj);
        }
        return;
      }
      if (picked.length > 0) entered = true;
      if (request.openProperties && picked.length === 1) {
        const targetObj =
          shownIndex.byId.get(picked[0]!) ?? rawObjectsById.get(picked[0]!);
        if (targetObj) openPinProperties(targetObj);
        return;
      }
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
    if (isMapMode) {
      const rawTargets = targets
        .map((target) => rawObjectsById.get(target.id) ?? target)
        .filter((target): target is CanvasObject => Boolean(target));
      const fit = mapBoundsForCanvasObjects(rawTargets);
      if (fit.kind !== "empty") {
        mapBgRef?.fitToFit(fit, true);
      }
      return;
    }
    const bounds = boundsForReveal(targets);
    const toolbar = root?.querySelector<HTMLElement>(".canvas-toolbar");
    const covered = toolbar ? toolbar.offsetTop + toolbar.offsetHeight : 0;
    if (bounds) {
      moveView(revealViewport(liveViewport, bounds, viewSize, 32, covered));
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
    if (isMapMode) return;
    const saved = viewports.get(sectionId) ?? { x: 0, y: 0, zoom: 1 };
    liveViewport = saved;
    viewport = saved;
    if (saved.zoom !== viewportZoom) viewportZoom = saved.zoom;
    untrack(() => engine?.setViewport(saved));
  });

  function syncEnginePause(): void {
    engine?.setPaused(cvSkipped || surfaceHidden || docHidden);
  }

  function applyHoverCursor(control: CanvasHoveredControl | null): void {
    if (!surface) return;
    let next = "";
    let nextTitle = "";
    if (control) {
      if (control.kind === "handle") {
        if (control.handle === "nw" || control.handle === "se") {
          next = "nwse-resize";
        } else if (control.handle === "ne" || control.handle === "sw") {
          next = "nesw-resize";
        } else if (control.handle === "n" || control.handle === "s") {
          next = "ns-resize";
        } else {
          next = "ew-resize";
        }
      } else if (control.kind === "connector") {
        next = "crosshair";
      } else if (control.kind === "end") {
        next = "crosshair";
        nextTitle = "Drag to attach this end elsewhere";
      } else if (control.kind === "point") {
        next = "move";
        nextTitle = "Drag to move · Double-click to remove";
      } else if (control.kind === "midpoint") {
        next = "copy";
        nextTitle = "Drag to add a waypoint";
      }
    }
    if (next !== appliedCursor) {
      appliedCursor = next;
      surface.style.cursor = next;
      if (next) surface.dataset.controlCursor = "";
      else delete surface.dataset.controlCursor;
    }
    if (nextTitle !== appliedTitle) {
      appliedTitle = nextTitle;
      if (nextTitle) surface.title = nextTitle;
      else surface.removeAttribute("title");
    }
  }

  $effect(() => {
    const canvas = canvasEl;
    const hostSurface = surface;
    const transparent = isMapMode;
    if (!canvas || !hostSurface) {
      untrack(() => {
        if (engine) {
          engine.destroy();
          engine = null;
        }
        if (hostSurface && appliedCursor !== "") {
          appliedCursor = "";
          hostSurface.style.cursor = "";
          delete hostSurface.dataset.controlCursor;
        }
      });
      return;
    }

    const inst = untrack(() => {
      const created = new CanvasBlockRenderEngine(
        canvas,
        root ?? hostSurface,
        { transparentBackground: transparent },
      );
      created.setSize(
        hostSurface.clientWidth || viewSize.width || 640,
        hostSurface.clientHeight || viewSize.height || 420,
        readDevicePixelRatio(),
      );
      created.setViewport(liveViewport);
      engine = created;
      cvSkipped = false;
      created.setPaused(cvSkipped || surfaceHidden || docHidden);
      return created;
    });

    const surfaceObserver = observeCanvasSurface({
      canvas,
      host: hostSurface,
      contentVisibilityTarget: canvas,
      onResize: (size) => {
        if (destroyed || size.width <= 0 || size.height <= 0) return;
        inst.setSize(
          size.width,
          size.height,
          size.dpr,
          size.devicePixelWidth,
          size.devicePixelHeight,
        );
      },
      onThemeChange: () => {
        darkTheme = readDarkThemeActive();
        inst.refreshTheme();
      },
      onVisibilityChange: (hidden) => {
        docHidden = hidden;
        syncEnginePause();
      },
      onContentVisibilityChange: (skipped) => {
        cvSkipped = skipped;
        syncEnginePause();
      },
    });
    surfaceObserver.syncSizeNow();

    return () => {
      surfaceObserver.destroy();
      inst.destroy();
      untrack(() => {
        if (engine === inst) engine = null;
      });
    };
  });

  $effect(() => {
    const inst = engine;
    const overlay = needsOverlayCanvas ? overlayCanvasEl : null;
    if (!inst) return;
    inst.setOverlayCanvas(overlay);
    return () => {
      inst.setOverlayCanvas(null);
    };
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
        if (isMapMode) {
          mapBgRef?.resize();
        } else if (
          from.width !== 0 &&
          from.height !== 0 &&
          liveGesture?.kind !== "height"
        ) {
          setViewport(recenter(liveViewport, from, next));
        }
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
      isMapMode ||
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

  function shouldSyncPortalViewport(next: Viewport): boolean {
    if (next.zoom !== viewport.zoom) return true;
    if (editing !== null || menu !== null || editingValue !== null) return true;
    const blocks = shownIndex.blocks;
    const portals = shownIndex.portalCandidates;
    if (blocks.length === 0 && portals.length === 0) return false;
    if (surfaceHidden) return false;
    const visible = canvasViewportRect(next, viewSize, 0);
    if (
      shouldRefreshCullRect(
        cachedCullRect,
        visible,
        next.zoom,
        cachedCullZoom,
      )
    ) {
      return true;
    }
    if (blocks.length === 0 || !visible) return false;
    const mountRect = canvasViewportRect(next, viewSize, 24);
    const keepRect = canvasViewportRect(next, viewSize, 96);
    if (!mountRect || !keepRect) return true;
    for (let i = 0; i < blocks.length; i += 1) {
      const b = blocks[i];
      if (!b) continue;
      const wasIn = prevInViewportIds?.has(b.id) ?? false;
      const nowIn = rectsIntersect(b, visible);
      if (wasIn !== nowIn) return true;
      const wasRich = prevRichBlockViewportIds?.has(b.id) ?? false;
      const nowRich = rectsIntersect(b, wasRich ? keepRect : mountRect);
      if (wasRich !== nowRich) return true;
    }
    return false;
  }

  function setViewport(next: Viewport): void {
    liveViewport = next;
    viewports.set(sectionId, next);
    engine?.setViewport(next);
    if (worldEl) {
      worldEl.style.transform = `translate(${next.x}px, ${next.y}px) scale(${next.zoom})`;
    }
    if (next.zoom !== viewportZoom) viewportZoom = next.zoom;
    if (shouldSyncPortalViewport(next)) {
      viewport = next;
    }
    if (onview && viewSize.width > 0 && viewSize.height > 0) {
      publishView(viewOf(next, viewSize));
    }
  }

  function moveView(next: Viewport): void {
    if (following !== null) following = null;
    if (menu !== null) menu = null;
    if (!nextPanelCollapsed) nextPanelCollapsed = true;
    setViewport(next);
  }

  function panBy(dx: number, dy: number): void {
    if (isMapMode) {
      if (following !== null) following = null;
      if (menu !== null) menu = null;
      if (!nextPanelCollapsed) nextPanelCollapsed = true;
      mapBgRef?.panBy(dx ? -dx : 0, dy ? -dy : 0, true);
      return;
    }
    moveView({ ...liveViewport, x: liveViewport.x + dx, y: liveViewport.y + dy });
  }

  export function getViewport(): Viewport {
    return liveViewport;
  }

  export function flushCanvas(): void {
    engine?.flushSync();
  }

  export function refreshTheme(): void {
    engine?.refreshTheme();
  }

  function pushSelectionToEngine(
    ids: readonly CanvasObjectId[],
    flush = false,
  ): void {
    if (!engine) return;
    const nextSet = new Set<string>(ids);
    const nextSelected: CanvasObject[] = [];
    const nextShapes: CanvasObject[] = [];
    const seen = new Set<string>();
    for (let i = 0; i < ids.length; i += 1) {
      const id = ids[i];
      if (!id || seen.has(id)) continue;
      const obj = shownIndex.byId.get(id);
      if (!obj) continue;
      seen.add(id);
      nextSelected.push(obj);
      if (obj.shape !== "arrow") nextShapes.push(obj);
    }
    const nextBounds = boundsOf(nextShapes);
    const nextGroup =
      nextSelected.length > 1 &&
      nextSelected[0]?.group != null &&
      nextSelected.every((obj) => obj.group === nextSelected[0]?.group);
    const nextSingle =
      nextSelected.length === 1 ? (nextSelected[0] ?? null) : null;
    const nextEditedArrow =
      canWrite && nextSingle?.shape === "arrow" ? nextSingle : null;
    const hasSmall =
      liveGesture?.kind !== "marquee" &&
      ids.length > 0 &&
      ids.length <= CANVAS_LOD_MAX_DETAIL_SELECTION;
    let nextDetail: ReadonlySet<string> = EMPTY_IDS;
    if (
      hasSmall ||
      editing ||
      nextEditedArrow ||
      focusedEmbedId ||
      pendingFocusId
    ) {
      const d = new Set<string>();
      if (hasSmall) {
        for (const id of ids) d.add(id);
      }
      if (editing) d.add(editing.id);
      if (nextEditedArrow) d.add(nextEditedArrow.id);
      if (focusedEmbedId) d.add(focusedEmbedId);
      if (pendingFocusId) d.add(pendingFocusId);
      nextDetail = d;
    }
    engine.setSelectionFast(
      nextSet,
      nextShapes,
      nextBounds,
      nextGroup,
      nextEditedArrow,
      nextDetail,
    );
    if (flush) engine.flushSync();
  }

  export function getCanvasDebugState() {
    const overlay = engine?.getOverlayState() ?? {
      hoverConnector: null,
      anchorView: null,
      arrowPreview: null,
    };
    return {
      viewport: liveViewport,
      selection,
      shown,
      visibleShown: engine ? engine.queryVisibleObjects() : shown,
      selectionBounds,
      selectedGroup,
      draggingSelfIds,
      draggingRemoteIds,
      moveOffset: liveMoveOffset,
      snapGuides: liveSnapGuides,
      marqueeRect: liveMarqueeRect,
      drawPreview: liveDrawPreview,
      ghosts,
      hover: liveHover,
      hoveredControl: liveHoveredControl,
      hoverConnector: overlay.hoverConnector,
      anchorView: overlay.anchorView,
      arrowPreview: overlay.arrowPreview,
      editedArrow,
      routes,
      boundaryRoutes: computeBoundaryRoutes(liveMoveOffset),
      rigidArrowIds: moveTopology?.rigidArrows,
      boundaryArrowIds: moveTopology?.boundaryArrowIds,
      movingShapeIds: moveTopology?.shapeIds,
      liveBlockIds,
      pinnedIds,
      detailObjectIds,
      translateSelectionBox: Boolean(
        moveTopology?.allShapesMoving && liveMoveOffset,
      ),
      remoteFrames,
      remotePointers: pointers,
      theme: engine?.getTheme() ?? null,
    };
  }

  function isPresetTool(candidate: Tool): boolean {
    return (
      candidate === "pin" ||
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

  function isIdlePointerTool(): boolean {
    return (
      !entered &&
      !expanded &&
      selection.length === 0 &&
      editing === null &&
      editingValue === null &&
      menu === null &&
      (tool === "hand" || tool === "select")
    );
  }

  function syncPreferredTool(next: PointerTool): void {
    preferredTool = next;
    if (isIdlePointerTool() && tool !== next) {
      tool = next;
    }
  }

  $effect(() => {
    const mapMode = isMapMode;
    if (mapMode !== lastPointerToolMode) {
      lastPointerToolMode = mapMode;
      syncPreferredTool(readPointerToolPref(mapMode));
    }
    const listeners = mapMode
      ? mapPointerToolListeners
      : canvasPointerToolListeners;
    listeners.add(syncPreferredTool);
    return () => {
      listeners.delete(syncPreferredTool);
    };
  });

  function handleWindowStorage(event: StorageEvent): void {
    if (
      event.key === null ||
      event.key === jsonStorageKey(pointerToolKey(isMapMode))
    ) {
      syncPreferredTool(readPointerToolPref(isMapMode));
    }
  }

  function dismissPopupsOnLeave(): void {
    if (popoverRef?.isEmojiPickerOpen?.()) return;
    if (focusOutTimer !== null) {
      clearTimeout(focusOutTimer);
      focusOutTimer = null;
    }
    nextPanelCollapsed = true;
    menu = null;
    if (!expanded) {
      entered = false;
      if (tool !== preferredTool) tool = preferredTool;
      if (selection.length > 0) selection = [];
    }
  }

  function isCanvasExternalPopupTarget(target: Node | null): boolean {
    if (!target) return false;
    const el = target instanceof Element ? target : target.parentElement;
    return Boolean(
      el?.closest(
        ".view-source-picker, .search-picker-menu, .reference-picker, .mention-picker, .slash-picker, .table-column-editor, .rich-text-toolbar, .rich-text-link-popup, .rich-text-link-panel, .rich-text-colors, .floating-menu, .emoji-picker-portal, .emoji-picker-popover",
      ),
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
      if (document.querySelector(".view-source-picker, .table-column-editor, .reference-picker")) return;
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
      (!expanded && (entered || hasSelection || tool !== preferredTool));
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
    if (
      destroyed ||
      event.button !== 0 ||
      (event.pointerType === "touch" && !event.isPrimary) ||
      !canWrite ||
      editing !== null ||
      editingValue !== null
    ) {
      return;
    }
    const target = event.target;
    if (
      !(target instanceof Element) ||
      !worldEl?.contains(target) ||
      target.closest(".canvas-text-editor")
    ) {
      return;
    }
    const hostSurface = surface;
    if (!hostSurface || !engine) return;
    const rect = hostSurface.getBoundingClientRect();
    const screen = {
      x: event.clientX - rect.left,
      y: event.clientY - rect.top,
    };
    if (engine.hitTestControl(screen) === null) return;
    event.preventDefault();
    event.stopPropagation();
    gestures.handlePointerDown(event);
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
    if (isMapMode) return;
    const size = viewSize;
    if (size.width === 0 || size.height === 0) return;
    const view = viewOf(liveViewport, size);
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
    if (isMapMode) {
      untrack(() =>
        mapBgRef?.jumpToCamera({
          center: [view.x, view.y],
          zoom: view.zoom,
        }),
      );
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

  const selectionSet = $derived(new Set(selection));

  const mapLodState = $derived.by(() => {
    if (!isMapMode || !mapFrame) {
      return {
        visiblePinModes: new Map<MapObjectId, "full" | "dot">(),
        clusterPinIds: new Map<MapObjectId, string>(),
        clusters: [] as readonly MapLodCluster[],
        labeledPinIds: new Set<MapObjectId>(),
      };
    }
    const projectLngLat = mapFrame.is3dOrGlobe
      ? (coords: { lat: number; lng: number }) => mapBgRef?.project(coords) ?? null
      : undefined;
    const pinInputs: MapLodPinInput[] = [];
    for (const object of objects) {
      if (object.shape !== "pin" || !object.pin?.coordinates) continue;
      const coords = object.pin.coordinates;
      let screen: Point | null;
      if (mapFrame.is3dOrGlobe && projectLngLat) {
        if (
          mapFrame.projection === "globe" &&
          isGlobePointOccluded(mapFrame.center, coords)
        ) {
          continue;
        }
        screen = projectLngLat(coords);
      } else {
        const m = lngLatToMercator(coords);
        const framePt = mercatorToFramePoint(m.mx, m.my, mapFrame);
        screen = framePt
          ? {
              x: framePt.x * mapFrame.viewport.zoom + mapFrame.viewport.x,
              y: framePt.y * mapFrame.viewport.zoom + mapFrame.viewport.y,
            }
          : null;
      }
      if (!screen || !Number.isFinite(screen.x) || !Number.isFinite(screen.y)) {
        continue;
      }
      pinInputs.push({
        id: object.id as unknown as MapObjectId,
        x: screen.x,
        y: screen.y,
        lat: coords.lat,
        lng: coords.lng,
        name: object.text,
        color: object.pin.color,
        protected: selectionSet.has(object.id),
      });
    }
    return computeMapLod(
      pinInputs,
      { width: mapFrame.width, height: mapFrame.height },
      effectiveMapDisplay.pinLabels,
    );
  });

  let measuredImageSizes = $state.raw<
    ReadonlyMap<string, { blob: string; width: number; height: number }>
  >(new Map());
  let imageDownloads = $state.raw<ReadonlyMap<string, CanvasImageDownload>>(
    new Map(),
  );

  function reportImageDownload(
    id: CanvasObjectId,
    download: CanvasImageDownload | null,
  ): void {
    const prev = imageDownloads.get(id);
    if (!download) {
      if (!prev) return;
      const next = new Map(imageDownloads);
      next.delete(id);
      imageDownloads = next;
      return;
    }
    if (
      prev &&
      prev.url === download.url &&
      prev.filename === download.filename &&
      prev.alt === download.alt
    ) {
      return;
    }
    const next = new Map(imageDownloads);
    next.set(id, download);
    imageDownloads = next;
  }

  function reportImageNaturalSize(
    id: CanvasObjectId,
    width: number,
    height: number,
  ): void {
    if (width <= 0 || height <= 0) return;
    const raw = rawObjectsById.get(id);
    const blob = raw?.block?.type === "image" ? raw.block.image.blob : null;
    if (!blob) return;
    const prev = measuredImageSizes.get(id);
    if (
      prev &&
      prev.blob === blob &&
      prev.width === width &&
      prev.height === height
    ) {
      return;
    }
    const next = new Map(measuredImageSizes);
    next.set(id, { blob, width, height });
    measuredImageSizes = next;
  }

  function imageNaturalSizeOf(
    object: CanvasObject,
  ): { width: number; height: number } | null {
    const stored = canvasImageNaturalSize(object.block);
    if (stored) return stored;
    if (object.block?.type !== "image") return null;
    const measured = measuredImageSizes.get(object.id);
    return measured && measured.blob === object.block.image.blob
      ? { width: measured.width, height: measured.height }
      : null;
  }

  function tightenFittedImage(
    object: CanvasObject,
    natural: { width: number; height: number } | null,
  ): CanvasObject {
    if (
      object.shape !== "block" ||
      object.block?.type !== "image" ||
      canvasImageFit(object.block) !== "fit" ||
      !natural
    ) {
      return object;
    }
    const fitted = fittedCanvasImageRect(object, natural);
    if (
      Math.abs(fitted.x - object.x) < 0.01 &&
      Math.abs(fitted.y - object.y) < 0.01 &&
      Math.abs(fitted.width - object.width) < 0.01 &&
      Math.abs(fitted.height - object.height) < 0.01
    ) {
      return object;
    }
    return {
      ...object,
      x: roundCanvas(fitted.x),
      y: roundCanvas(fitted.y),
      width: roundCanvas(fitted.width),
      height: roundCanvas(fitted.height),
    };
  }

  const projectedBase = $derived.by(() => {
    if (!isMapMode || !mapFrame) return objects;
    const projectLngLat = mapFrame.is3dOrGlobe
      ? (coords: { lat: number; lng: number }) => mapBgRef?.project(coords) ?? null
      : undefined;
    const out: CanvasObject[] = [];
    for (const object of objects) {
      if (object.shape === "pin") {
        const pinId = object.id as unknown as MapObjectId;
        if (mapLodState.clusterPinIds.has(pinId)) continue;
        const pinMode = mapLodState.visiblePinModes.get(pinId) ?? "full";
        const pinLabel = mapLodState.labeledPinIds.has(pinId)
          ? object.text
          : "";
        const projected = projectMapObjectToFrame(object, mapFrame, {
          projectLngLat,
          pinMode,
          pinLabel,
        });
        if (projected) out.push(projected);
        continue;
      }
      const projected = projectMapObjectToFrame(object, mapFrame, {
        projectLngLat,
      });
      if (projected) out.push(projected);
    }
    return out;
  });

  const fittedProjection = $derived.by(() => {
    const list: CanvasObject[] = [];
    const offsets = new Map<
      string,
      { dx: number; dy: number; x: number; y: number }
    >();
    let tightenedAny = false;
    for (const object of projectedBase) {
      const tightened = tightenFittedImage(object, imageNaturalSizeOf(object));
      if (tightened !== object) {
        tightenedAny = true;
        offsets.set(object.id, {
          dx: tightened.x - object.x,
          dy: tightened.y - object.y,
          x: tightened.x,
          y: tightened.y,
        });
      }
      list.push(tightened);
    }
    return { list: tightenedAny ? list : projectedBase, offsets };
  });

  const projectedObjects = $derived(fittedProjection.list);

  const projectedPointers = $derived.by<AwarenessPointer[]>(() => {
    if (!isMapMode || !mapFrame || pointers.length === 0) return pointers;
    const projectLngLat = mapFrame.is3dOrGlobe
      ? (coords: { lat: number; lng: number }) => mapBgRef?.project(coords) ?? null
      : undefined;
    const out: AwarenessPointer[] = [];
    for (const pointer of pointers) {
      const mapped = mercatorToFramePoint(
        pointer.x,
        pointer.y,
        mapFrame,
        projectLngLat,
      );
      if (!mapped) continue;
      out.push({ ...pointer, x: mapped.x, y: mapped.y });
    }
    return out;
  });

  const shown = $derived.by(() => {
    const keys = Object.keys(drafts);
    if (keys.length === 0) return projectedObjects;
    return projectedObjects.map((object) => {
      const draft = drafts[object.id];
      return draft ? { ...object, ...draft } : object;
    });
  });

  const shownPins = $derived.by(() => {
    if (!isMapMode) return [] as CanvasObject[];
    return shown.filter((object) => object.shape === "pin" && Boolean(object.pin));
  });

  const mapClusters = $derived.by(() => {
    if (!isMapMode) return [] as Array<{ cluster: MapLodCluster; screen: Point }>;
    return mapLodState.clusters.map((cluster) => ({
      cluster,
      screen: { x: cluster.x, y: cluster.y },
    }));
  });

  const shownIndex = $derived.by(() => {
    const byId = new Map<string, CanvasObject>();
    const outlinesMap = new Map<string, CanvasObject>();
    const groups = new Map<string, CanvasObjectId[]>();
    const arrows: CanvasObject[] = [];
    const arrowsByEndpoint = new Map<string, CanvasObject[]>();
    const blocks: CanvasObject[] = [];
    const portalCandidates: CanvasObject[] = [];
    for (let i = 0; i < shown.length; i += 1) {
      const object = shown[i];
      if (!object) continue;
      byId.set(object.id, object);
      if (object.group !== null) {
        const list = groups.get(object.group);
        if (list) list.push(object.id);
        else groups.set(object.group, [object.id]);
      }
      if (object.shape === "arrow") {
        arrows.push(object);
        if (object.start) {
          const list = arrowsByEndpoint.get(object.start);
          if (list) list.push(object);
          else arrowsByEndpoint.set(object.start, [object]);
        }
        if (object.end && object.end !== object.start) {
          const list = arrowsByEndpoint.get(object.end);
          if (list) list.push(object);
          else arrowsByEndpoint.set(object.end, [object]);
        }
      } else {
        outlinesMap.set(object.id, object);
        if (object.shape === "block" && object.block) {
          blocks.push(object);
        } else if (
          object.textValue !== undefined ||
          Boolean(object.links.text)
        ) {
          portalCandidates.push(object);
        }
      }
    }
    let minElbowSpan = Number.POSITIVE_INFINITY;
    for (let i = 0; i < arrows.length; i += 1) {
      const arrow = arrows[i];
      if (!arrow || arrow.arrow_style !== "elbow" || arrow.points.length > 0) {
        continue;
      }
      const start = arrow.start ? outlinesMap.get(arrow.start) : undefined;
      const end = arrow.end ? outlinesMap.get(arrow.end) : undefined;
      if (!start || !end) continue;
      const span = arrowEndpointSpan(
        start,
        arrow.start_anchor,
        end,
        arrow.end_anchor,
      );
      if (span < minElbowSpan) minElbowSpan = span;
    }
    return {
      byId,
      outlines: outlinesMap,
      groups,
      arrows,
      arrowsByEndpoint,
      blocks,
      portalCandidates,
      minElbowSpan,
    };
  });

  const selected = $derived.by(() => {
    if (selection.length === 0) return [] as CanvasObject[];
    const result: CanvasObject[] = [];
    const seen = new Set<string>();
    for (let i = 0; i < selection.length; i += 1) {
      const id = selection[i];
      if (!id || seen.has(id)) continue;
      const obj =
        shownIndex.byId.get(id) ??
        (isMapMode ? rawObjectsById.get(id) : undefined);
      if (obj) {
        seen.add(id);
        result.push(obj);
      }
    }
    return result;
  });
  const outlines = $derived(shownIndex.outlines);
  const routeCache: ArrowRouteCache = new Map();
  const lodCache: CanvasLodCache = new Map();
  let prevRoutes: Map<string, ArrowRoute> | null = null;
  let prevRouteArrowsRef: CanvasObject[] | null = null;
  let prevRouteOutlinesRef: ReadonlyMap<string, CanvasObject> | null = null;
  let prevHasSimplifiedArrows = false;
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
    const arrows = shownIndex.arrows;
    const currentOutlines = outlines;
    const currentZoom = viewportZoom;
    const maybeSimplified = shownIndex.minElbowSpan * currentZoom < 16;
    if (
      prevRoutes !== null &&
      prevRouteArrowsRef === arrows &&
      prevRouteOutlinesRef === currentOutlines &&
      !prevHasSimplifiedArrows &&
      !maybeSimplified
    ) {
      return prevRoutes;
    }
    const next = resolveCachedArrowRoutes(routeCache, arrows, currentOutlines, {
      zoom: currentZoom,
      detailIds: detailObjectIds,
      previous: prevRoutes,
    });
    prevRoutes = next;
    prevRouteArrowsRef = arrows;
    prevRouteOutlinesRef = currentOutlines;
    prevHasSimplifiedArrows = maybeSimplified;
    return next;
  });
  const selectedShapes = $derived(
    selected.filter(
      (object) =>
        object.shape !== "arrow" &&
        (object.shape !== "pin" || Boolean(object.pin?.coordinates)),
    ),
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
    for (const object of visibleBlocks) {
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
      const prevSkeleton = readCanvasLodBit(
        lodCache,
        object.id,
        CANVAS_LOD_BIT.blockSkeleton | CANVAS_LOD_BIT.blockOffscreenSkeleton,
      );
      if (prevSkeleton && object.block.type !== "image" && !preserveDetail) {
        continue;
      }
      const isSkeleton = resolveBlockSkeleton(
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
    void surfaceHidden;
    untrack(() => {
      syncEnginePause();
      if (surfaceHidden) clearZoomActivity();
    });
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
    const visitedArrows = new Set<string>();
    const inspectArrow = (object: CanvasObject) => {
      if (visitedArrows.has(object.id)) return;
      visitedArrows.add(object.id);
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
    };
    for (const shapeId of shapeIds) {
      const incident = shownIndex.arrowsByEndpoint.get(shapeId);
      if (!incident) continue;
      for (let i = 0; i < incident.length; i += 1) {
        const a = incident[i];
        if (a) inspectArrow(a);
      }
    }
    for (const arrowId of arrowIds) {
      const a = shownIndex.byId.get(arrowId);
      if (a && a.shape === "arrow") inspectArrow(a);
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

  function computeBoundaryRoutes(
    offset: { dx: number; dy: number } | null,
  ): ReadonlyMap<string, ArrowRoute> | null {
    if (!moveTopology || !offset) return null;
    if (moveTopology.boundaryArrows.length === 0) return null;
    const { dx, dy } = offset;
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
  }

  function computeEffectiveSelectionBounds(
    offset: { dx: number; dy: number } | null,
  ): Rect | null {
    if (!moveTopology || !offset || moveTopology.allShapesMoving) {
      return selectionBounds;
    }
    const { dx, dy } = offset;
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
  }

  const boundaryRoutes = $derived.by<ReadonlyMap<string, ArrowRoute> | null>(
    () => computeBoundaryRoutes(moveOffset),
  );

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
  const visibleBlocks = $derived.by(() => {
    const blocks = shownIndex.blocks;
    if (blocks.length === 0) return [] as CanvasObject[];
    if (surfaceHidden) {
      return pinnedIds.size === 0
        ? ([] as CanvasObject[])
        : blocks.filter((object) => pinnedIds.has(object.id));
    }
    if (!cullRect) return blocks;
    const out: CanvasObject[] = [];
    for (let i = 0; i < blocks.length; i += 1) {
      const object = blocks[i];
      if (!object) continue;
      if (pinnedIds.has(object.id) || rectsIntersect(object, cullRect)) {
        out.push(object);
      }
    }
    return out;
  });
  const portalShapes = $derived.by(() => {
    const candidates = shownIndex.portalCandidates;
    if (candidates.length === 0) return [] as CanvasObject[];
    if (surfaceHidden) {
      return pinnedIds.size === 0
        ? ([] as CanvasObject[])
        : candidates.filter((object) => pinnedIds.has(object.id));
    }
    if (!cullRect) return candidates;
    const out: CanvasObject[] = [];
    for (let i = 0; i < candidates.length; i += 1) {
      const object = candidates[i];
      if (!object) continue;
      if (pinnedIds.has(object.id) || rectsIntersect(object, cullRect)) {
        out.push(object);
      }
    }
    return out;
  });
  const editingObject = $derived(
    editing ? (shownIndex.byId.get(editing.id) ?? null) : null,
  );
  let prevInViewportIds: ReadonlySet<string> | null = EMPTY_IDS;
  const inViewportIds = $derived.by<ReadonlySet<string> | null>(() => {
    if (shownIndex.blocks.length === 0) {
      prevInViewportIds = EMPTY_IDS;
      return EMPTY_IDS;
    }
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
    if (shownIndex.blocks.length === 0) {
      prevRichBlockViewportIds = EMPTY_IDS;
      return EMPTY_IDS;
    }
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

  function blockUsesSkeleton(
    object: CanvasObject,
    block: CanvasBlockValue,
  ): boolean {
    const preserveDetail =
      editing?.id === object.id ||
      focusedEmbedId === object.id ||
      pendingFocusId === object.id ||
      zoomPinnedBlockIds.has(object.id);
    if (block.type === "image") {
      return resolveBlockSkeleton(
        block.type,
        object.width,
        object.height,
        viewportZoom,
        preserveDetail,
      );
    }
    if (preserveDetail) {
      writeCanvasLodBit(
        lodCache,
        object.id,
        CANVAS_LOD_BIT.blockSkeleton | CANVAS_LOD_BIT.blockOffscreenSkeleton,
        false,
      );
      return false;
    }
    if (richBlockViewportIds !== null && !richBlockViewportIds.has(object.id)) {
      writeCanvasLodBit(
        lodCache,
        object.id,
        CANVAS_LOD_BIT.blockOffscreenSkeleton,
        true,
      );
      return true;
    }
    const prevSkeleton = readCanvasLodBit(
      lodCache,
      object.id,
      CANVAS_LOD_BIT.blockSkeleton | CANVAS_LOD_BIT.blockOffscreenSkeleton,
    );
    if (prevSkeleton && zoomActive) {
      return true;
    }
    writeCanvasLodBit(
      lodCache,
      object.id,
      CANVAS_LOD_BIT.blockOffscreenSkeleton,
      false,
    );
    const next = resolveBlockSkeleton(
      block.type,
      object.width,
      object.height,
      viewportZoom,
      false,
    );
    writeCanvasLodBit(lodCache, object.id, CANVAS_LOD_BIT.blockSkeleton, next);
    return next;
  }

  let prevLiveBlockState: {
    list: CanvasObject[];
    ids: ReadonlySet<string>;
  } = { list: [], ids: EMPTY_IDS };
  const liveBlockState = $derived.by(() => {
    if (visibleBlocks.length === 0) {
      if (prevLiveBlockState.list.length === 0) return prevLiveBlockState;
      prevLiveBlockState = { list: [], ids: EMPTY_IDS };
      return prevLiveBlockState;
    }
    const list: CanvasObject[] = [];
    const ids = new Set<string>();
    for (let i = 0; i < visibleBlocks.length; i += 1) {
      const object = visibleBlocks[i];
      if (!object || !object.block) continue;
      if (blockUsesSkeleton(object, object.block)) continue;
      list.push(object);
      ids.add(object.id);
    }
    const nextIds: ReadonlySet<string> = ids.size === 0 ? EMPTY_IDS : ids;
    if (
      sameObjectList(prevLiveBlockState.list, list) &&
      sameStringSet(prevLiveBlockState.ids, nextIds)
    ) {
      return prevLiveBlockState;
    }
    prevLiveBlockState = { list, ids: nextIds };
    return prevLiveBlockState;
  });
  const liveBlocks = $derived(liveBlockState.list);
  const liveBlockIds = $derived(liveBlockState.ids);
  const hasDomPortals = $derived(
    liveBlocks.length > 0 ||
      portalShapes.length > 0 ||
      (editing !== null &&
        editingObject !== null &&
        !(editingObject.shape === "block" && editingObject.block)),
  );
  const needsOverlayCanvas = $derived(isMapMode || hasDomPortals);
  let fileDropPreview = $state.raw<CanvasFileDropPreview | null>(null);
  const dropPreviewSlots = $derived.by(() =>
    fileDropPreview
      ? buildCanvasDropPreviewSlots(fileDropPreview, {
          objects: shown,
          isMapMode,
        })
      : [],
  );
  const hasFileDropPreview = $derived(dropPreviewSlots.length > 0);

  function setFileDropPreview(next: CanvasFileDropPreview | null): void {
    if (sameCanvasFileDropPreview(fileDropPreview, next)) return;
    fileDropPreview = next;
  }

  $effect(() => {
    if (!canWrite || (isMapMode && !mapInteractive)) {
      fileDropPreview = null;
    }
  });

  $effect(() => {
    if (!fileDropPreview) return;
    const clear = () => {
      fileDropPreview = null;
    };
    const onWindowDragOver = (event: DragEvent) => {
      if (
        surface &&
        event.target instanceof Node &&
        surface.contains(event.target)
      ) {
        return;
      }
      fileDropPreview = null;
    };
    window.addEventListener("dragover", onWindowDragOver, true);
    window.addEventListener("drop", clear, true);
    window.addEventListener("dragend", clear, true);
    window.addEventListener("blur", clear);
    return () => {
      window.removeEventListener("dragover", onWindowDragOver, true);
      window.removeEventListener("drop", clear, true);
      window.removeEventListener("dragend", clear, true);
      window.removeEventListener("blur", clear);
    };
  });
  const remoteFrames = $derived.by<CanvasRemoteFrame[]>(() => {
    if (selections.length === 0) return [];
    const rings = new Map<string, number>();
    const frames: CanvasRemoteFrame[] = [];
    for (const person of selections) {
      let named = false;
      for (const id of person.ids) {
        const object = shownIndex.byId.get(id);
        if (!object) continue;
        const box =
          object.shape === "arrow"
            ? ((boundaryRoutes?.get(object.id) ?? routes.get(object.id))
                ?.bounds ?? null)
            : object;
        if (!box) continue;
        const ring = rings.get(object.id) ?? 0;
        rings.set(object.id, ring + 1);
        frames.push({
          key: `${person.clientId}:${object.id}`,
          objectId: object.id,
          x: box.x,
          y: box.y,
          width: box.width,
          height: box.height,
          color: person.color,
          ring,
          name: named ? null : person.name,
        });
        named = true;
      }
    }
    return frames;
  });

  const selectionAnnouncement = $derived.by(() => {
    if (selection.length === 0) return "";
    if (selection.length === 1 && single) {
      if (single.shape === "arrow") return "Arrow selected";
      const label =
        single.textValue !== undefined
          ? canvasPlainText(single.textValue)
          : single.text;
      return `${label.trim() || single.shape} selected`;
    }
    return `${selection.length} objects selected`;
  });
  let announcedSelection = $state("");
  let announceTimer: ReturnType<typeof setTimeout> | null = null;
  $effect(() => {
    const next = selectionAnnouncement;
    if (announceTimer !== null) {
      clearTimeout(announceTimer);
      announceTimer = null;
    }
    if (next === announcedSelection) return;
    announceTimer = setTimeout(() => {
      announceTimer = null;
      if (!destroyed) announcedSelection = next;
    }, 120);
    return () => {
      if (announceTimer !== null) {
        clearTimeout(announceTimer);
        announceTimer = null;
      }
    };
  });

  $effect(() => {
    if (
      (editing !== null || menu !== null || editingValue !== null) &&
      viewport !== liveViewport
    ) {
      viewport = liveViewport;
    }
  });

  $effect(() => {
    const el = worldEl;
    if (el) {
      const vp = liveViewport;
      el.style.transform = `translate(${vp.x}px, ${vp.y}px) scale(${vp.zoom})`;
    }
  });

  $effect(() => {
    const inst = engine;
    if (!inst) return;
    void gesture;
    inst.updateScene({
      shown,
      outlines,
      routes,
      selectionSet,
      selectedShapes,
      selectionBounds: computeEffectiveSelectionBounds(liveMoveOffset),
      selectedGroup,
      draggingSelfIds,
      draggingRemoteIds,
      draggingMany,
      detailObjectIds,
      movingShapeIds: moveTopology?.shapeIds,
      rigidArrowIds: moveTopology?.rigidArrows,
      boundaryArrowIds: moveTopology?.boundaryArrowIds,
      boundaryRoutes: computeBoundaryRoutes(liveMoveOffset),
      moveOffset: liveMoveOffset,
      translateSelectionBox: Boolean(
        moveTopology?.allShapesMoving && liveMoveOffset,
      ),
      hiddenArrowId:
        liveGesture?.kind === "end" && liveGesture.moved ? liveGesture.id : null,
      editingId: editing?.id ?? null,
      editedArrow,
      gesture: liveGesture,
      tool,
      hover: liveHover,
      hoveredControl: liveHoveredControl,
      style,
      canWrite,
      coarse,
      barHeight,
      ghosts,
      drawPreview: liveDrawPreview,
      snapGuides: liveSnapGuides,
      marqueeRect: liveMarqueeRect,
      remoteFrames,
      remotePointers: projectedPointers,
      liveBlockIds,
      linkLabel,
    });
  });
  const shapeTool = $derived(
    tool !== "hand" && tool !== "select" && tool !== "arrow" && tool !== "pin",
  );
  const menuOpen = $derived(
    menu?.view === "properties" &&
      selected.length > 0 &&
      (canWrite || (isMapMode && single?.shape === "pin")),
  );
  const singleImageDownload = $derived(
    single?.block?.type === "image"
      ? (imageDownloads.get(single.id) ?? null)
      : null,
  );
  const actionsOpen = $derived(
    menu?.view === "menu" &&
      selected.length > 0 &&
      (canWrite || singleImageDownload !== null),
  );
  const canPasteFiles = $derived(
    Boolean(canWrite && (isMapMode ? map?.onPasteFilesMap : onpastefiles)),
  );
  const canPasteAnything = $derived(
    Boolean(
      canWrite &&
        (onpasteobjects ||
          map?.onPasteMapObjects ||
          onpastefiles ||
          map?.onPasteFilesMap ||
          onpasteimageblocks ||
          map?.onPasteImageBlocksMap ||
          onpastelink ||
          map?.onPasteLinkMap),
    ),
  );
  const surfaceMenuOpen = $derived(
    menu?.view === "surface" && canPasteAnything,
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
    getViewport: () => liveViewport,
    moveView,
    getBarHeight: () => barHeight,
    getStyle: () => style,
    getShown: () => shown,
    getVisibleShown: () => (engine ? engine.queryVisibleObjects() : shown),
    getRoutes: () => routes,
    getSelection: () => selection,
    setSelection: (next) => {
      selection = next;
      pushSelectionToEngine(next, false);
    },
    getSelectedShapes: () => selectedShapes,
    getSelectionBounds: () => selectionBounds,
    getSingle: () => single,
    getEditedArrow: () => editedArrow,
    getGesture: () => liveGesture,
    setGesture: (next) => {
      if (next?.kind !== "marquee") {
        liveMarqueeRect = null;
      }
      if (next?.kind !== "draw") {
        liveDrawPreview = null;
        if (hasDrawPreview) hasDrawPreview = false;
      }
      const prev = liveGesture;
      liveGesture = next;
      if (
        prev !== null &&
        next !== null &&
        ((prev.kind === "arrow" && next.kind === "arrow") ||
          (prev.kind === "end" && next.kind === "end")) &&
        prev.moved === next.moved
      ) {
        engine?.setArrowGestureFast(next);
        return;
      }
      gesture = next;
    },
    getDrafts: () => drafts,
    setDrafts: (next) => {
      drafts = next;
    },
    setMoveOffset: (next) => {
      liveMoveOffset = next;
      const bRoutes = computeBoundaryRoutes(next);
      const effBounds = computeEffectiveSelectionBounds(next);
      const translateBox = Boolean(moveTopology?.allShapesMoving && next);
      engine?.setMoveOffsetFast(
        next,
        liveSnapGuides,
        bRoutes,
        effBounds,
        translateBox,
      );
      const movingIds = moveTopology?.shapeIds;
      let hasMovingDomPortal = false;
      if (next !== null && movingIds && movingIds.size > 0) {
        if (isMapMode) {
          for (let i = 0; i < shownPins.length; i += 1) {
            const sp = shownPins[i];
            if (sp && movingIds.has(sp.id)) {
              hasMovingDomPortal = true;
              break;
            }
          }
        }
        if (!hasMovingDomPortal) {
          for (let i = 0; i < liveBlocks.length; i += 1) {
            const lb = liveBlocks[i];
            if (lb && movingIds.has(lb.id)) {
              hasMovingDomPortal = true;
              break;
            }
          }
        }
        if (!hasMovingDomPortal) {
          for (let i = 0; i < portalShapes.length; i += 1) {
            const ps = portalShapes[i];
            if (ps && movingIds.has(ps.id)) {
              hasMovingDomPortal = true;
              break;
            }
          }
        }
      }
      if (hasMovingDomPortal || (next === null && moveOffset !== null)) {
        if (moveOffset !== next) moveOffset = next;
      }
    },
    setSnapGuides: (next) => {
      liveSnapGuides = next;
      engine?.setMoveOffsetFast(
        liveMoveOffset,
        next,
        computeBoundaryRoutes(liveMoveOffset),
        computeEffectiveSelectionBounds(liveMoveOffset),
        Boolean(moveTopology?.allShapesMoving && liveMoveOffset),
      );
    },
    setMarqueeRect: (next) => {
      liveMarqueeRect = next;
      engine?.setMarqueeFast(next);
    },
    setDrawPreview: (next) => {
      liveDrawPreview = next;
      engine?.setDrawPreviewFast(next);
      const active = next !== null;
      if (objects.length === 0 && hasDrawPreview !== active) {
        hasDrawPreview = active;
      }
    },
    onZoomActivity: markZoomActivity,
    getHover: () => liveHover,
    setHover: (next) => {
      liveHover = next;
      engine?.setHoverFast(next, liveHoveredControl);
    },
    hitTestControl: (screen) => engine?.hitTestControl(screen) ?? null,
    onHoverControl: (control) => {
      liveHoveredControl = control;
      applyHoverCursor(control);
      engine?.setHoveredControlFast(control);
    },
    getHoverConnector: () => {
      if (
        !canWrite ||
        tool !== "select" ||
        liveGesture ||
        !liveHover?.target?.anchor
      ) {
        return null;
      }
      const object = outlines.get(liveHover.target.id);
      if (!object || selectionSet.has(object.id)) return null;
      return { objectId: object.id, anchor: liveHover.target.anchor };
    },
    objectAtSpatial: (point, reach) =>
      engine ? engine.objectAt(point, reach) : null,
    shapeAtSpatial: (point) => (engine ? engine.shapeAt(point) : null),
    nearestAnchorSpatial: (point, reach, exclude) =>
      engine ? engine.nearestAnchor(point, reach, exclude) : null,
    nearestBorderHoverSpatial: (point, reach, exclude) =>
      engine ? engine.nearestBorderHover(point, reach, exclude) : null,
    marqueePickSpatial: (box, add) =>
      engine ? engine.marqueePick(box, add) : [...add],
    querySnapTargetsSpatial: (movingIds) => {
      if (!engine) return null;
      const worldRect =
        canvasViewportRect(liveViewport, viewSize, CANVAS_VIRTUAL_OVERSCAN_PX) ?? {
          x: -1e6,
          y: -1e6,
          width: 2e6,
          height: 2e6,
        };
      return engine.querySnapTargets(worldRect, movingIds);
    },
    groupedIds: grouped,
    onFrameFlush: () => {
      if (isMapMode) mapBgRef?.flushFrame();
      engine?.flushIfDirty();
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
    canOpenObjectMenu,
    canOpenSurfaceMenu: () => canPasteAnything,
    openSurfaceMenu,
    startEditing,
    removeDots,
    finishDraw,
    createObject: (init, edit = false) => {
      void create(init, edit);
    },
    showFeedback,
    onChange: (changes) => emitChanges(changes),
    onHeight: (next) => onheight(next),
    checkDragConflict: (ids) => {
      const winner = findWinningConflictingDrag(
        activeDragOwner,
        new Set<string>(ids),
        activeRemoteDrags,
      );
      return winner ? winner.name : null;
    },
    getOnPointer: () =>
      onpointer
        ? isMapMode
          ? (point) => {
              if (!point || !mapFrame) {
                onpointer(null);
                return;
              }
              const m = framePointToMercator(point, mapFrame, (pt) =>
                mapBgRef?.unproject(pt) ?? null,
              );
              onpointer({ x: m.mx, y: m.my });
            }
          : onpointer
        : undefined,
    getOnPasteFiles: () =>
      isMapMode && map?.onPasteFilesMap
        ? (files, atFrame) => {
            const atScreen = {
              x: atFrame.x * liveViewport.zoom + liveViewport.x,
              y: atFrame.y * liveViewport.zoom + liveViewport.y,
            };
            map.onPasteFilesMap?.(files, atScreen, toStoredMapRect);
          }
        : onpastefiles,
    getOnDropFiles: () =>
      isMapMode && map?.onDropFilesMap
        ? (files, atFrame) => {
            const atScreen = {
              x: atFrame.x * liveViewport.zoom + liveViewport.x,
              y: atFrame.y * liveViewport.zoom + liveViewport.y,
            };
            map.onDropFilesMap?.(files, atScreen, toStoredMapRect);
          }
        : ondropfiles,
    canAcceptFileDrop: () => !isMapMode || mapInteractive,
    setFileDropPreview,
    placePin: (screen, point) => {
      void placePin(screen, point);
    },
    openPinProperties,
    panCameraBy: (dx, dy) => {
      if (!isMapMode) return;
      if (following !== null) following = null;
      if (menu !== null) menu = null;
      if (!nextPanelCollapsed) nextPanelCollapsed = true;
      mapBgRef?.panBy(dx, dy, false);
    },
    zoomCameraByWheel: (event, screen) => {
      if (!isMapMode) return;
      zoomMapByWheel(event, screen);
    },
    pinchCameraTo: (dx, dy, scaleFactor, around) => {
      if (!isMapMode) return;
      pinchMapTo(dx, dy, scaleFactor, around);
    },
    canTiltRotate: () =>
      Boolean(isMapMode && effectiveMapDisplay.tilt3d && mapReady),
    rotatePitchCameraBy: (dx, dy) => {
      if (!isMapMode) return;
      mapBgRef?.rotatePitchBy(dx * 0.45, -dy * 0.35);
    },
    isMapMode: () => isMapMode,
    getImageNaturalSize: imageNaturalSizeOf,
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
    getPreferredTool: () => preferredTool,
    setTool: (next) => {
      tool = next;
    },
    hasPin: () => isMapMode && Boolean(map?.onCreatePin),
    toggleMapLayers: () => {
      if (!isMapMode || !mapInteractive) return;
      entered = true;
      nextPanelCollapsed = true;
      menu = null;
      mapDisplayMenuOpen = !mapDisplayMenuOpen;
    },
    getNextPanelCollapsed: () => nextPanelCollapsed,
    setNextPanelCollapsed: (next) => {
      nextPanelCollapsed = next;
    },
    setSpaceHeld: (held) => {
      spaceHeld = held;
    },
    getViewport: () => liveViewport,
    getObjects: () => objects,
    getShown: () => shown,
    getSelected: () => selected,
    getSelection: () => selection,
    setSelection: (next) => {
      selection = next;
      pushSelectionToEngine(next, false);
    },
    getSingle: () => single,
    getRoutes: () => routes,
    getDrafts: () => drafts,
    setDrafts: (next) => {
      drafts = next;
    },
    hasGesture: () => liveGesture !== null,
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
    canOpenMenu: () => canOpenObjectMenu(null),
    chooseTool: (next) => chooseTool(next, true),
    groupSelected,
    ungroupSelected,
    duplicateSelected,
    removeSelected,
    startEditing,
    addFromPage,
    canInsert: () => Boolean(isMapMode ? (map?.onInsertMap ?? oninsert) : oninsert),
    openInsertMenu: (fromKey) => {
      if (!canWrite || !(isMapMode ? (map?.onInsertMap ?? oninsert) : oninsert)) {
        return;
      }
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
      pushSelectionToEngine(ids, false);
      surface?.focus({ preventScroll: true });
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

  function applyCanvasPaste(
    data: ClipboardData,
    files: File[],
    atScreen: Point,
  ): boolean {
    const at = toCanvasPoint(liveViewport, atScreen);
    const rawPlain = data.getData("text/plain") ?? "";
    const rawHtml = data.getData("text/html") ?? "";
    const directMap = data.getData(MAP_CLIPBOARD_MIME);
    const directCanvas = data.getData(CANVAS_CLIPBOARD_MIME);
    const pageBlocks = parsePageClipboard(data.getData(PAGE_CLIPBOARD_MIME));
    const pageImages =
      pageBlocks &&
      pageBlocks.length > 0 &&
      pageBlocks.every((block) => block.type === "image")
        ? pageBlocks.map((block) => block.image)
        : [];
    const hasOtherPlanrs = data.types.some((type) =>
      type.startsWith("application/x-planrs-"),
    );
    const htmlMatchesPlain =
      rawHtml === "" ||
      (
        new DOMParser().parseFromString(rawHtml, "text/html").body
          .textContent ?? ""
      ).trim() === rawPlain.trim();
    if (isMapMode) {
      if (map?.onPasteMapObjects) {
        const fallbackMap =
          !directMap &&
          !directCanvas &&
          !hasOtherPlanrs &&
          files.length === 0 &&
          htmlMatchesPlain &&
          lastMapClipboard !== null &&
          rawPlain === lastMapClipboard.plain
            ? lastMapClipboard.payload
            : "";
        const fallbackCanvas =
          !directMap &&
          !directCanvas &&
          !fallbackMap &&
          !hasOtherPlanrs &&
          files.length === 0 &&
          htmlMatchesPlain &&
          lastCanvasClipboard !== null &&
          rawPlain === lastCanvasClipboard.plain
            ? lastCanvasClipboard.payload
            : "";
        const rawMapPayload = directMap || fallbackMap;
        const rawCanvasPayload = directCanvas || fallbackCanvas;
        const parsedPayload = rawMapPayload
          ? parseMapObjectsClipboard(rawMapPayload)
          : rawCanvasPayload
            ? parseCanvasObjectsClipboard(rawCanvasPayload)
            : null;
        const activeRaw = rawMapPayload || rawCanvasPayload;
        if (parsedPayload) {
          const step =
            activeRaw === lastPastedPayload ? pasteCascade + 1 : 1;
          lastPastedPayload = activeRaw;
          pasteCascade = step;
          void map
            .onPasteMapObjects(parsedPayload, {
              center: mapFrame?.center ?? null,
              viewportBounds: mapBgRef?.getBounds() ?? null,
              zoom: mapFrame?.zoom ?? DEFAULT_MAP_ZOOM,
              step,
            })
            .then((ids) => {
              if (!destroyed && ids.length > 0) {
                selection = ids;
                entered = true;
                tool = "select";
                menu = null;
                pushSelectionToEngine(ids, false);
                surface?.focus({ preventScroll: true });
              }
            });
          return true;
        }
      }
      if (pageImages.length > 0 && map?.onPasteImageBlocksMap) {
        map.onPasteImageBlocksMap(pageImages, atScreen, toStoredMapRect);
        return true;
      }
      if (files.length > 0) {
        if (!map?.onPasteFilesMap) return false;
        map.onPasteFilesMap(files, atScreen, toStoredMapRect);
        return true;
      }
      const href = loneLink(rawPlain);
      if (!href || !map?.onPasteLinkMap) return false;
      if (rawHtml && !htmlIsLoneLink(rawHtml, href)) return false;
      map.onPasteLinkMap(href, atScreen, toStoredMapRect);
      return true;
    }
    const fallbackCanvas =
      !directCanvas &&
      !directMap &&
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
        const step = rawCanvas === lastPastedPayload ? pasteCascade + 1 : 1;
        lastPastedPayload = rawCanvas;
        pasteCascade = step;
        const viewportRect = canvasViewportRect(liveViewport, viewSize, 0);
        void pasteCopiedObjects(parsed, { at, viewportRect, step });
        return true;
      }
    }
    if (directMap && onpasteobjects) {
      const parsedMap = parseMapObjectsClipboard(directMap);
      if (parsedMap) {
        const canvasItems = parsedMap.objects.filter(
          (entry) =>
            entry.type === "canvas_object" ||
            entry.type === "checklist" ||
            entry.type === "table",
        );
        if (canvasItems.length > 0) {
          const converted: CanvasObjectsClipboardPayload = {
            version: 1,
            objects: canvasItems.map((entry) => ({
              id: entry.id as unknown as CanvasObjectId,
              type: entry.type as "canvas_object" | "checklist" | "table",
              fields: entry.fields,
              ...(entry.entries ? { entries: entry.entries } : {}),
              ...(entry.table ? { table: entry.table } : {}),
            })),
          };
          const step = directMap === lastPastedPayload ? pasteCascade + 1 : 1;
          lastPastedPayload = directMap;
          pasteCascade = step;
          const viewportRect = canvasViewportRect(liveViewport, viewSize, 0);
          void pasteCopiedObjects(converted, { at, viewportRect, step });
          return true;
        }
      }
    }
    if (pageImages.length > 0 && onpasteimageblocks) {
      onpasteimageblocks(pageImages, at);
      return true;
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
  }

  async function pasteImagesFromClipboard(
    atScreen: Point = gestures.viewCenter(),
  ): Promise<void> {
    if (!canPasteFiles) return;
    const result = await readClipboardImages();
    if (destroyed) return;
    if (result.status === "ok") {
      if (isMapMode && map?.onPasteFilesMap) {
        map.onPasteFilesMap(result.files, atScreen, toStoredMapRect);
      } else {
        onpastefiles?.(result.files, toCanvasPoint(liveViewport, atScreen));
      }
      return;
    }
    if (result.status === "empty") {
      showFeedback("No image found on the clipboard.");
    } else if (result.status === "denied") {
      showFeedback("Clipboard access was denied. Press Ctrl+V to paste.");
    } else {
      showFeedback("Clipboard access is unavailable. Press Ctrl+V to paste.");
    }
  }

  async function pasteFromClipboardAt(atScreen: Point): Promise<void> {
    if (!canPasteAnything) return;
    const result = await readClipboardForPaste();
    if (destroyed) return;
    if (result.status === "ok") {
      if (!applyCanvasPaste(result.data, result.files, atScreen)) {
        showFeedback("Nothing on the clipboard can be pasted here.");
      }
      return;
    }
    if (result.status === "empty") {
      showFeedback("Clipboard is empty.");
    } else if (result.status === "denied") {
      showFeedback("Clipboard access was denied. Press Ctrl+V to paste.");
    } else {
      showFeedback("Clipboard access is unavailable. Press Ctrl+V to paste.");
    }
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
          !oncopyobjects
        ) {
          return false;
        }
        const focusedViewId =
          focusedEmbedId &&
          shownIndex.byId.get(focusedEmbedId)?.block?.type === "view"
            ? focusedEmbedId
            : null;
        const copyIds =
          focusedViewId && !selection.includes(focusedViewId)
            ? withGroups(shown, [focusedViewId])
            : selection;
        if (copyIds.length === 0) return false;
        if (cut && !canWrite) return false;
        const copied = oncopyobjects(copyIds);
        if (!copied) return false;
        if (isMapMode) {
          data.setData(MAP_CLIPBOARD_MIME, copied.payload);
          lastMapClipboard = copied;
        } else {
          data.setData(CANVAS_CLIPBOARD_MIME, copied.payload);
          lastCanvasClipboard = copied;
        }
        if (copied.plain !== "") data.setData("text/plain", copied.plain);
        lastPastedPayload = null;
        pasteCascade = 0;
        if (cut) {
          if (copyIds === selection) {
            removeSelected();
          } else {
            const removable = copyIds.filter((id) => {
              const obj = shownIndex.byId.get(id);
              return obj ? !isLocked(obj, "shape") : false;
            });
            if (removable.length > 0) {
              focusedEmbedId = null;
              onremove(removable);
              surface?.focus({ preventScroll: true });
            }
          }
        }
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
        const files = clipboardImageFiles(event?.clipboardData ?? null, data);
        return applyCanvasPaste(data, files, gestures.viewCenter());
      },
    });
  });

  onDestroy(() => {
    destroyed = true;
    heroExpander.destroy();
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
    if (isFramelessCanvasBlock(object.block)) return false;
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
    if (ids.length === 0) return [];
    if (shownIndex.groups.size === 0) {
      const out: CanvasObjectId[] = [];
      const seen = new Set<string>();
      for (let i = 0; i < ids.length; i += 1) {
        const id = ids[i];
        if (!id || seen.has(id) || !shownIndex.byId.has(id)) continue;
        seen.add(id);
        out.push(id);
      }
      return out;
    }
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
    liveHover = null;
    liveHoveredControl = null;
    applyHoverCursor(null);
    engine?.setHoverFast(null, null);
    if (next !== "select") selection = [];
    if (isPresetTool(next)) {
      nextPanelCollapsed = wasSame ? !nextPanelCollapsed : true;
    } else {
      nextPanelCollapsed = true;
    }
    entered = true;
    if (next === "hand" || next === "select") {
      preferredTool = next;
      writePointerToolPref(isMapMode, next);
    }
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
    const id = await emitCreate(init);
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
    const screenToFrame = isMapMode ? Math.max(1e-6, liveViewport.zoom) : 1;
    const tiny =
      dragged.width * liveViewport.zoom < DRAG_THRESHOLD * 2 &&
      dragged.height * liveViewport.zoom < DRAG_THRESHOLD * 2;
    if (shape === "text") {
      const box = fitTextBox(
        { ...start, width: 0, height: 0 },
        {
          width: 120 / screenToFrame,
          height:
            measureCanvasText("", surface, style.font_size).height /
            screenToFrame,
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
    const defaultW = CANVAS_DEFAULTS.width / screenToFrame;
    const defaultH = CANVAS_DEFAULTS.height / screenToFrame;
    const rect = tiny
      ? {
          x: start.x - defaultW / 2,
          y: start.y - defaultH / 2,
          width: defaultW,
          height: defaultH,
        }
      : dragged;
    void create({
      shape,
      ...rounded(rect),
      ...style,
      text: "",
    });
  }

  function canOpenObjectMenu(hit: CanvasObject | null): boolean {
    if (canWrite) return true;
    const target =
      hit ??
      (selection.length === 1
        ? (shownIndex.byId.get(selection[0] ?? "") ?? null)
        : null);
    return (
      target?.block?.type === "image" && imageDownloads.has(target.id)
    );
  }

  function openMenu(
    screen: Point,
    hit: CanvasObject | null = null,
    dot: number | null = null,
  ): void {
    if (!canOpenObjectMenu(hit)) return;
    entered = true;
    if (hit && !selectionSet.has(hit.id)) {
      selection = canWrite ? grouped([hit.id]) : [hit.id];
    }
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

  function openSurfaceMenu(screen: Point): void {
    if (!canPasteAnything) return;
    entered = true;
    nextPanelCollapsed = true;
    const bounds = surface?.getBoundingClientRect();
    const width = bounds?.width ?? 0;
    const boundsHeight = bounds?.height ?? 0;
    menu = {
      view: "surface",
      x:
        width > 0
          ? Math.max(0, Math.min(screen.x, width))
          : Math.max(0, screen.x),
      y:
        boundsHeight > 0
          ? Math.max(0, Math.min(screen.y, boundsHeight))
          : Math.max(0, screen.y),
    };
    void tick().then(() => {
      if (!destroyed && surfaceMenuOpen) popoverRef?.focusMenu();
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
    emitChanges([{ id: arrow.id, values: { points } }]);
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
      let selLeft = selectionBounds.x * liveViewport.zoom + liveViewport.x;
      let selRight =
        (selectionBounds.x + selectionBounds.width) * liveViewport.zoom +
        liveViewport.x;
      let selTop = selectionBounds.y * liveViewport.zoom + liveViewport.y;
      let selBottom =
        (selectionBounds.y + selectionBounds.height) * liveViewport.zoom +
        liveViewport.y;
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
        if (isMapMode) {
          mapBgRef?.panBy(-Math.round(panX), -Math.round(panY), false);
        } else {
          setViewport({
            ...liveViewport,
            x: Math.round(liveViewport.x + panX),
            y: Math.round(liveViewport.y + panY),
          });
        }
        selLeft = selectionBounds.x * liveViewport.zoom + liveViewport.x;
        selRight =
          (selectionBounds.x + selectionBounds.width) * liveViewport.zoom +
          liveViewport.x;
        selTop = selectionBounds.y * liveViewport.zoom + liveViewport.y;
        selBottom =
          (selectionBounds.y + selectionBounds.height) * liveViewport.zoom +
          liveViewport.y;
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
    const allFrameless =
      selected.length > 0 &&
      selected.every((object) => isFramelessCanvasBlock(object.block));
    panelTab = allText ? "text" : allFrameless ? "image" : "card";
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
    emitChanges(
      selected.map((object) => ({ id: object.id, values: { group } })),
    );
  }

  function ungroupSelected(): void {
    const members = selected.filter((object) => object.group !== null);
    if (members.length === 0) return;
    emitChanges(
      members.map((object) => ({ id: object.id, values: { group: null } })),
    );
  }

  function startEditing(object: CanvasObject, rename = false): void {
    if (object.block && isFramelessCanvasBlock(object.block)) {
      if (rename) return;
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
    const x = object.x * liveViewport.zoom + liveViewport.x;
    const y = (object.y + object.height) * liveViewport.zoom + liveViewport.y + 8;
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
    const object =
      shownIndex.byId.get(current.id) ??
      objects.find((entry) => entry.id === current.id);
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
      const vs = object.visualScale ?? 1;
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
            width: keepWidth ? object.width : measured.width * vs,
            height: keepHeight ? object.height : measured.height * vs,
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
      emitChanges([{ id: object.id, values: nextValues }]);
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
    const ids =
      isMapMode && map?.onDuplicateMap
        ? await map.onDuplicateMap(
            selected.map((object) => object.id),
            16 / mapWorldSize(mapFrame?.zoom ?? DEFAULT_MAP_ZOOM),
          )
        : await onduplicate(selected.map((object) => object.id));
    if (!destroyed && ids.length > 0) selection = ids;
  }

  function applyStyle(nextStyleValues: Partial<Style>): void {
    const next = { ...style, ...nextStyleValues };
    ownStyle = next;
    onstyle?.(next);
    if (!menuOpen) return;
    const changes = selected.flatMap((object): CanvasChange[] => {
      if (object.shape === "pin") {
        if (
          nextStyleValues.stroke &&
          !object.pin?.locked.includes("color")
        ) {
          return [{ id: object.id, values: { color: nextStyleValues.stroke } }];
        }
        return [];
      }
      const rest: CanvasChange["values"] = { ...nextStyleValues };
      if (object.shape === "arrow") {
        if (rest.stroke_style === "none") delete rest.stroke_style;
        delete rest.text_color;
        delete rest.font_size;
        delete rest.text_align;
        delete rest.text_valign;
        if (object.arrowHeads !== undefined) {
          if (rest.stroke && !isLocked(object, "stroke")) {
            rest.color = rest.stroke;
          }
          delete rest.stroke;
          delete rest.stroke_width;
          delete rest.arrow_style;
          delete rest.fill;
          delete rest.corner;
        }
      } else {
        delete rest.arrow_style;
      }
      if (isBlockObject(object)) {
        delete rest.text_color;
        delete rest.font_size;
        delete rest.text_align;
        delete rest.text_valign;
        if (isFramelessCanvasBlock(object.block)) {
          delete rest.fill;
          if (
            object.stroke_style === "none" &&
            rest.stroke_style === undefined &&
            !isLocked(object, "stroke_style") &&
            selected.every((entry) => isFramelessCanvasBlock(entry.block)) &&
            ((rest.stroke !== undefined && !isLocked(object, "stroke")) ||
              (rest.stroke_width !== undefined &&
                !isLocked(object, "stroke_width")))
          ) {
            rest.stroke_style = "solid";
          }
        }
      }
      if (object.shape === "text" && rest.font_size) {
        const vs = object.visualScale ?? 1;
        const measured = measureCanvasText(
          object.text,
          surface,
          rest.font_size,
        );
        const box = rounded(
          fitTextBox(
            object,
            { width: measured.width * vs, height: measured.height * vs },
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
    if (changes.length > 0) emitChanges(changes);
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
    if (isMapMode) {
      mapBgRef?.stepZoom(direction);
      return;
    }
    moveView(
      zoomAt(
        liveViewport,
        gestures.viewCenter(),
        stepZoom(liveViewport.zoom, direction),
      ),
    );
  }

  function resetZoom(): void {
    entered = true;
    if (isMapMode) {
      mapBgRef?.resetZoom();
      return;
    }
    moveView(zoomAt(liveViewport, gestures.viewCenter(), 1));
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
    if (isMapMode) {
      mapBgRef?.fitToFit(mapBoundsForCanvasObjects(objects), true, true);
      return;
    }
    const bounds = boundsForReveal(shown);
    if (!bounds) {
      moveView({ x: 0, y: 0, zoom: 1 });
      return;
    }
    moveView(computeFitViewport(bounds));
  }

  async function toggleExpanded(): Promise<void> {
    await heroExpander.toggle({
      slot,
      target: root,
      expanded,
      isDestroyed: () => destroyed,
      setExpanded: (next) => {
        if (next) entered = true;
        expanded = next;
      },
      afterLayout: tick,
      collapsedBorderRadius: "8px",
      onBeforeToggle: () => {
        menu = null;
        nextPanelCollapsed = true;
      },
      onAfterEnterLayout: () => {
        gestures.invalidateSurfaceRect();
        if (isMapMode) mapBgRef?.resize(true);
      },
      onAfterEnterFinish: () => {
        gestures.invalidateSurfaceRect();
        if (isMapMode) mapBgRef?.resize(true);
      },
      onAfterExitLayout: () => {
        gestures.invalidateSurfaceRect();
        if (isMapMode) mapBgRef?.resize(true);
      },
      onFinally: () => {
        surface?.focus({ preventScroll: true });
      },
    });
  }

  function linkAnchor(property: CanvasProperty): string {
    return `[data-canvas="${CSS.escape(sectionId)}"] [data-canvas-link="${property}"]`;
  }

  function addFromPage(): void {
    nextPanelCollapsed = true;
    const rect = surface?.getBoundingClientRect();
    const screenCenter = {
      x: (rect?.width ?? 0) / 2,
      y: (rect?.height ?? 0) / 2,
    };
    const center = toCanvasPoint(liveViewport, screenCenter);
    const addPageEl = root?.querySelector<HTMLElement>("[data-canvas-add-page]");
    const compactAddEl = root?.querySelector<HTMLElement>(
      "[data-canvas-compact-add]",
    );
    const useCompactAnchor =
      addPageEl !== null &&
      addPageEl !== undefined &&
      addPageEl.offsetParent === null &&
      compactAddEl !== null &&
      compactAddEl !== undefined &&
      compactAddEl.offsetParent !== null;
    const anchor = useCompactAnchor
      ? `[data-canvas="${CSS.escape(sectionId)}"] [data-canvas-compact-add]`
      : `[data-canvas="${CSS.escape(sectionId)}"] [data-canvas-add-page]`;
    if (isMapMode && map?.onAddFromPageMap) {
      map.onAddFromPageMap(
        anchor,
        screenCenter,
        { ...style, fill: leastUsedInk(objects) },
        toStoredMapRect,
      );
      return;
    }
    if (isMapMode && map?.onPinLink) {
      map.onPinLink(null, "coordinates", anchor);
      return;
    }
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

<svelte:window
  onkeydown={keyboard.handleWindowKeydown}
  onstorage={handleWindowStorage}
/>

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
    class:share-placing={sharePlacementActive && canWrite}
    class:file-dropping={hasFileDropPreview}
    data-canvas={sectionId}
    data-map={isMapMode ? sectionId : undefined}
    data-canvas-entered={entered || expanded ? "" : undefined}
    data-map-entered={isMapMode && (entered || expanded) ? "" : undefined}
    data-canvas-paste={canPasteAnything ? "" : undefined}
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
      class:dragging={gesture?.kind === "pan" || gesture?.kind === "tiltRotate"}
      class:zooming={zoomActive}
      class:dragging-many={draggingMany}
      class:drawing={shapeTool || tool === "arrow" || tool === "pin"}
      data-map-mode={isMapMode ? "" : undefined}
      tabindex="0"
      role="application"
      aria-label={isMapMode ? "Map" : "Canvas"}
      aria-roledescription={isMapMode ? "map" : "canvas"}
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
      ondragenter={gestures.handleDragOver}
      ondragover={gestures.handleDragOver}
      ondragleave={gestures.handleDragLeave}
      ondrop={gestures.handleDrop}
      data-canvas-paste={canPasteAnything ? "" : undefined}
    >
      {#if isMapMode && (!mapOnline || webglUnavailable)}
        <div
          class="map-card-offline-body"
          inert={sharePlacementActive && canWrite}
          onpointerdown={(event) => event.stopPropagation()}
        >
          <MapOfflineFallback
            {uid}
            online={mapOnline}
            {canWrite}
            {objects}
            {selectionSet}
            pinIcon={activePinStyle.icon}
            pinColor={activePinStyle.color}
            {linkLabel}
            hasAddFromPage={Boolean(map?.onAddFromPageMap || map?.onPinLink)}
            onSelectObject={(id, additive) => {
              entered = true;
              if (additive) {
                selection = selectionSet.has(id)
                  ? selection.filter((entry) => entry !== id)
                  : [...selection, id];
              } else {
                selection = [id];
                const obj = rawObjectsById.get(id);
                if (obj) openPinProperties(obj);
              }
            }}
            onCreatePin={map?.onCreatePin}
            onAddFromPage={addFromPage}
            onCopyCoordinates={copyPinCoordinates}
          />
        </div>
      {:else}
        {#if isMapMode && mapInitialFit}
          <MapBackgroundLayer
            bind:this={mapBgRef}
            {sectionId}
            display={effectiveMapDisplay}
            active={expanded || !surfaceHidden}
            online={mapOnline}
            {canWrite}
            initialFit={mapInitialFit}
            boundsSignature={mapBoundsSignature}
            hostEl={root}
            onCameraChange={handleMapCameraChange}
            onRenderFrame={() => {
              engine?.flushIfDirty();
            }}
            onReadyChange={(ready) => {
              mapReady = ready;
            }}
            onWebglUnavailable={(unavailable) => {
              webglUnavailable = unavailable;
            }}
          />
        {/if}
        <canvas
          bind:this={canvasEl}
          class="canvas-render-layer"
          aria-hidden="true"
        ></canvas>
        {#if isMapMode}
          <MapPinLayer
            pins={shownPins}
            clusters={mapClusters}
            {viewport}
            {selectionSet}
            movingShapeIds={moveTopology?.shapeIds}
            {moveOffset}
            showLabels={effectiveMapDisplay.pinLabels}
            hostEl={root}
            {darkTheme}
            onClusterClick={handleClusterClick}
          />
        {/if}
        {#if hasDomPortals}
          <div bind:this={worldEl} class="canvas-world">
            <CanvasDomPortalLayer
              {sectionId}
              {liveBlocks}
              {portalShapes}
              {editingObject}
              {inViewportIds}
              {selectionSet}
              {draggingSelfIds}
              {draggingRemoteIds}
              {detailObjectIds}
              {moveOffset}
              movingShapeIds={moveTopology?.shapeIds}
              {canWrite}
              {inView}
              {viewportZoom}
              {barHeight}
              {editing}
              {values}
              {linkLabel}
              {blockContent}
              {blockBarActions}
              onEditInput={(value) => {
                if (editing) editing.value = value;
              }}
              onEditorKeydown={keyboard.handleEditorKeydown}
              onTitleKeydown={keyboard.handleTitleKeydown}
              onCommitEditing={() => commitEditing()}
              onCollapseExpanded={() => {
                if (expanded) expanded = false;
              }}
              onImageNaturalSize={reportImageNaturalSize}
              onImageDownload={reportImageDownload}
            />
          </div>
        {/if}
        {#if needsOverlayCanvas}
          <canvas
            bind:this={overlayCanvasEl}
            class="canvas-overlay-layer"
            aria-hidden="true"
          ></canvas>
        {/if}
        {#if hasFileDropPreview}
          <div
            class="canvas-drop-preview-layer"
            data-canvas-drop-preview=""
            aria-hidden="true"
          >
            {#each dropPreviewSlots as slot, index (index)}
              <div
                class="canvas-drop-slot"
                data-canvas-drop-slot={slot.kind}
                style:left={`${slot.rect.x}px`}
                style:top={`${slot.rect.y}px`}
                style:width={`${slot.rect.width}px`}
                style:height={`${slot.rect.height}px`}
              >
                {#if slot.rect.width >= 48 && slot.rect.height >= 36}
                  <div class="canvas-drop-slot-badge">
                    <Icon
                      name={slot.kind === "image" ? "image" : "file"}
                      size={16}
                    />
                    {#if slot.rect.width >= 110 && slot.rect.height >= 54}
                      <span class="canvas-drop-slot-label">
                        {slot.overflow > 0
                          ? `+${slot.overflow} more`
                          : slot.kind === "image"
                            ? "Drop image"
                            : slot.kind === "file"
                              ? "Drop file"
                              : "Drop here"}
                      </span>
                    {/if}
                  </div>
                {/if}
              </div>
            {/each}
          </div>
        {/if}
      {/if}
      <span class="visually-hidden" aria-live="polite">
        {announcedSelection}
      </span>

      {#if !isMapMode}
        {#if loading && objects.length === 0}
          <p class="canvas-hint">Loading canvas…</p>
        {:else if objects.length === 0 && ghosts.length === 0 && !hasDrawPreview && !hasFileDropPreview && !(sharePlacementActive && canWrite)}
          <p class="canvas-hint">
            {canWrite
              ? "Pick a shape and drag to draw. Double-click to add text. Right-click an object for its properties."
              : "This canvas is empty."}
          </p>
        {/if}
      {/if}
    </div>

    {#if sharePlacementActive && canWrite && (isMapMode ? map?.onSharePlaceMap : onshareplace)}
      <div
        class="canvas-share-placement"
        data-canvas-share-placement={sectionId}
      >
        <button
          type="button"
          class="canvas-share-plus"
          aria-label={isMapMode
            ? "Place shared items inside this map"
            : "Place shared items inside this canvas"}
          title={isMapMode ? "Place in map" : "Place in canvas"}
          disabled={sharePlacementBusy}
          onpointerdown={(event) => event.stopPropagation()}
          onclick={(event) => {
            event.stopPropagation();
            if (isMapMode && map?.onSharePlaceMap) {
              map.onSharePlaceMap(
                gestures.viewCenter(),
                toStoredMapRect,
                mapBgRef?.getCamera()?.zoom ?? mapZoom,
              );
            } else {
              onshareplace?.(toCanvasPoint(liveViewport, gestures.viewCenter()));
            }
          }}
        >
          <Icon name="plus" size={22} />
        </button>
      </div>
    {/if}

    {#if !(sharePlacementActive && canWrite) && (!isMapMode || mapInteractive)}
      <CanvasToolbar
        bind:this={toolbarRef}
        {uid}
        {canWrite}
        {tool}
        hasPin={isMapMode && Boolean(map?.onCreatePin)}
        arrowStyle={style.arrow_style}
        nextPanelOpen={canWrite &&
          !menuOpen &&
          !addPageOpen &&
          isPresetTool(tool) &&
          !nextPanelCollapsed}
        {addPageOpen}
        hasInsert={Boolean(
          isMapMode ? (map?.onInsertMap ?? oninsert) : oninsert,
        )}
        onChooseTool={chooseTool}
        onAddFromPage={addFromPage}
        onInsert={(kind) => {
          if (isMapMode && map?.onInsertMap) {
            map.onInsertMap(kind, gestures.viewCenter(), toStoredMapRect);
          } else {
            oninsert?.(kind, toCanvasPoint(liveViewport, gestures.viewCenter()));
          }
        }}
        onPasteImage={canPasteFiles ? () => void pasteImagesFromClipboard() : undefined}
        onOpenInsertMenu={() => {
          entered = true;
          nextPanelCollapsed = true;
        }}
        onOpenCompactMenu={() => {
          entered = true;
          nextPanelCollapsed = true;
          menu = null;
        }}
        onFocusSurface={() => surface?.focus({ preventScroll: true })}
      />
    {/if}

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
        : isMapMode
          ? "Expand map to full screen"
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
      {surfaceMenuOpen}
      {menuOpen}
      canPaste={canPasteAnything}
      onPasteAt={(screen) => void pasteFromClipboardAt(screen)}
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
      onChange={emitChanges}
      onImageFit={onimagefit}
      imageDownload={singleImageDownload}
      getImageNaturalSize={imageNaturalSizeOf}
      onLinkLayout={onlinklayout}
      onLink={(objectId, property, anchor, at) =>
        onlink(objectId, property, anchor, at)}
      onUnlink={onunlink}
      {isMapMode}
      pinStyle={activePinStyle}
      onApplyPinStyle={applyPinStyle}
      onPinLink={map?.onPinLink}
      onPinUnlink={map?.onPinUnlink}
      {pinLinkAnchor}
      onCopyPinCoordinates={copyPinCoordinates}
      onOpenLinkedSource={map?.onOpenLinkedSource}
    />

    {#if !isMapMode || mapInteractive}
      <div class="canvas-bottom-controls">
        {#if showMapCompass}
          <button
            type="button"
            class="map-card-compass-btn"
            aria-label="Reset map north and tilt"
            title="Reset north and tilt"
            onclick={(event) => {
              mapBgRef?.resetNorthAndTilt();
              refocus(event);
            }}
          >
            <span
              class="map-card-compass-needle"
              style:transform={`rotate(${-mapBearing}deg)`}
              aria-hidden="true"
            >
              <Icon name="map-compass" size={16} />
            </span>
          </button>
        {/if}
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
            zoom={isMapMode ? mapZoomToScale(mapZoom) : viewportZoom}
            canZoomOut={isMapMode ? mapZoom > MIN_MAP_ZOOM + 0.01 : true}
            canZoomIn={isMapMode ? mapZoom < MAX_MAP_ZOOM - 0.01 : true}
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
                aria-label={isMapMode ? "Fit map to view" : "Fit canvas to view"}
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
              {#if isMapMode}
                <span class="canvas-controls-separator" aria-hidden="true"></span>
                <button
                  bind:this={mapDisplayTriggerEl}
                  type="button"
                  class="canvas-fit-btn has-key map-card-layers-btn"
                  class:customized={hasActiveMapDisplayCustomization}
                  aria-label="Layers"
                  aria-expanded={mapDisplayMenuOpen}
                  aria-haspopup="dialog"
                  aria-keyshortcuts="m"
                  title="Map display layers (M)"
                  onclick={(event) => {
                    event.stopPropagation();
                    entered = true;
                    nextPanelCollapsed = true;
                    menu = null;
                    mapDisplayMenuOpen = !mapDisplayMenuOpen;
                  }}
                >
                  <Icon name="map-layers" size={15} />
                  <span class="canvas-fit-label">Layers</span>
                  <span class="canvas-fit-key" aria-hidden="true">M</span>
                </button>
              {/if}
            </div>
          </div>
        </div>
      </div>
    {/if}

    {#if isMapMode && mapDisplayMenuOpen && mapDisplayTriggerEl}
      <MapDisplayPopover
        anchor={mapDisplayTriggerEl}
        display={effectiveMapDisplay}
        {canWrite}
        hasReaderOverride={hasReaderMapDisplayOverride}
        onChange={handleMapDisplayChange}
        onReset={handleMapDisplayReset}
        onclose={() => {
          mapDisplayMenuOpen = false;
        }}
      />
    {/if}

    {#if isMapMode && mapInteractive && unplacedPins.length > 0}
      <div class="map-unplaced-wrap">
        <button
          bind:this={mapUnplacedTriggerEl}
          type="button"
          class="map-unplaced-pill"
          aria-expanded={mapUnplacedMenuOpen}
          aria-haspopup="menu"
          onclick={(event) => {
            event.stopPropagation();
            entered = true;
            mapUnplacedMenuOpen = !mapUnplacedMenuOpen;
          }}
        >
          <Icon name="alert-circle" size={13} />
          <span>
            {unplacedPins.length === 1
              ? "1 unplaced pin"
              : `${unplacedPins.length} unplaced pins`}
          </span>
        </button>
        {#if mapUnplacedMenuOpen && mapUnplacedTriggerEl}
          <FloatingMenu
            class="map-unplaced-popover"
            anchor={mapUnplacedTriggerEl}
            placement="top-start"
            gap={6}
            mode="menu"
            initialFocus="first"
            restoreFocus="escape"
            ariaLabel="Unplaced pins"
            onclose={() => {
              mapUnplacedMenuOpen = false;
            }}
          >
            {#each unplacedPins as pin (pin.id)}
              <button
                type="button"
                role="menuitem"
                class="map-unplaced-item"
                onclick={() => {
                  mapUnplacedMenuOpen = false;
                  openPinProperties(pin);
                }}
              >
                <span
                  class="map-unplaced-dot"
                  style:background={mapColorCss(
                    pin.pin?.color ?? pin.stroke,
                  )}
                ></span>
                <span class="map-unplaced-name">
                  {pin.text || "Unnamed pin"}
                </span>
                {#if pin.pin?.coordinatesStatus}
                  <span class="map-unplaced-state">
                    {pin.pin.coordinatesStatus}
                  </span>
                {/if}
              </button>
            {/each}
          </FloatingMenu>
        {/if}
      </div>
    {/if}

    {#if canWrite && !expanded && !sharePlacementActive}
      <div class="canvas-layout-control">
        <BlockLayoutFooter
          {align}
          fullWidth={blockWidth === "full"}
          resizing={resizeMode}
          hasCustomWidth={blockWidth !== null}
          ariaLabel={isMapMode ? "Map layout settings" : "Canvas layout settings"}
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
            ? isMapMode
              ? "Resize map width from left"
              : "Resize canvas width from left"
            : isMapMode
              ? "Resize map width"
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
            ? isMapMode
              ? "Resize map width from right"
              : "Resize canvas width from right"
            : isMapMode
              ? "Resize map width"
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
        aria-label={isMapMode ? "Resize map height" : "Resize canvas height"}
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
        ? isMapMode
          ? "Inside map; use arrow keys to pan or move selection, press Escape to exit."
          : "Inside canvas; use arrow keys to pan or move selection, press Escape to exit."
        : isMapMode
          ? "Press Enter to enter the map; use arrow keys to move between blocks."
          : "Press Enter to enter the canvas; use arrow keys to move between blocks."}
    </span>
    {@render linkForm?.()}
  </div>
</div>
