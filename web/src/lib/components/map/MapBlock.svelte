<script lang="ts" module>
  import {
    clampLat,
    isValidLat,
    isValidLng,
    MAX_MAP_ZOOM,
    MIN_MAP_ZOOM,
    roundCoordinate,
    wrapLng,
  } from "@/lib/models/map/map";
  import { cacheJson, readJson } from "@/lib/storage/jsonCache";

  const MAP_VIEWPORT_KEY = "mapViewport";
  const MAX_REMEMBERED_MAP_SECTIONS = 50;

  let lastMapClipboard: { payload: string; plain: string } | null = null;

  interface RememberedMapViewport {
    lng: number;
    lat: number;
    zoom: number;
    bearing?: number;
    pitch?: number;
  }

  interface RememberedMapViewportStore {
    last?: RememberedMapViewport;
    bySection?: Record<string, RememberedMapViewport>;
  }

  function normalizeRememberedViewport(
    raw: unknown,
  ): RememberedMapViewport | null {
    if (!raw || typeof raw !== "object") return null;
    const record = raw as Record<string, unknown>;
    const rawLng = record.lng;
    const rawLat = record.lat;
    const rawZoom = record.zoom;
    if (
      typeof rawLng !== "number" ||
      typeof rawLat !== "number" ||
      typeof rawZoom !== "number" ||
      !Number.isFinite(rawLng) ||
      !Number.isFinite(rawLat) ||
      !Number.isFinite(rawZoom)
    ) {
      return null;
    }
    const lng = roundCoordinate(wrapLng(rawLng));
    const lat = roundCoordinate(clampLat(rawLat));
    if (!isValidLat(lat) || !isValidLng(lng)) return null;
    const zoom =
      Math.round(
        Math.min(MAX_MAP_ZOOM, Math.max(MIN_MAP_ZOOM, rawZoom)) * 100,
      ) / 100;
    const result: RememberedMapViewport = { lng, lat, zoom };
    if (
      typeof record.bearing === "number" &&
      Number.isFinite(record.bearing) &&
      Math.abs(record.bearing) > 0.01
    ) {
      const wrapped = ((((record.bearing + 180) % 360) + 360) % 360) - 180;
      const bearing = Math.round(wrapped * 10) / 10;
      if (Math.abs(bearing) > 0.01) result.bearing = bearing;
    }
    if (
      typeof record.pitch === "number" &&
      Number.isFinite(record.pitch) &&
      record.pitch > 0.01
    ) {
      const pitch =
        Math.round(Math.min(60, Math.max(0, record.pitch)) * 10) / 10;
      if (pitch > 0.01) result.pitch = pitch;
    }
    return result;
  }

  function readRememberedViewportStore(): RememberedMapViewportStore {
    const raw = readJson<unknown>(MAP_VIEWPORT_KEY, null);
    if (!raw || typeof raw !== "object") return {};
    const record = raw as Record<string, unknown>;
    const direct = normalizeRememberedViewport(record);
    if (direct) return { last: direct };
    const store: RememberedMapViewportStore = {};
    const last = normalizeRememberedViewport(record.last);
    if (last) store.last = last;
    if (record.bySection && typeof record.bySection === "object") {
      const bySection: Record<string, RememberedMapViewport> = {};
      for (const [id, entry] of Object.entries(
        record.bySection as Record<string, unknown>,
      )) {
        if (!id) continue;
        const valid = normalizeRememberedViewport(entry);
        if (valid) bySection[id] = valid;
      }
      if (Object.keys(bySection).length > 0) store.bySection = bySection;
    }
    return store;
  }

  function readRememberedMapViewport(
    sectionId: string,
  ): RememberedMapViewport | null {
    const store = readRememberedViewportStore();
    if (sectionId && store.bySection?.[sectionId]) {
      return store.bySection[sectionId];
    }
    return store.last ?? null;
  }

  function writeRememberedMapViewport(
    sectionId: string,
    viewport: RememberedMapViewport,
  ): void {
    const normalized = normalizeRememberedViewport(viewport);
    if (!normalized) return;
    const store = readRememberedViewportStore();
    const bySection: Record<string, RememberedMapViewport> = {
      ...(store.bySection ?? {}),
    };
    if (sectionId) {
      delete bySection[sectionId];
      bySection[sectionId] = normalized;
      const keys = Object.keys(bySection);
      if (keys.length > MAX_REMEMBERED_MAP_SECTIONS) {
        for (const oldest of keys.slice(
          0,
          keys.length - MAX_REMEMBERED_MAP_SECTIONS,
        )) {
          delete bySection[oldest];
        }
      }
    }
    const next: RememberedMapViewportStore = {
      last: normalized,
      ...(Object.keys(bySection).length > 0 ? { bySection } : {}),
    };
    cacheJson(MAP_VIEWPORT_KEY, next);
  }
</script>

<script lang="ts">
  import "@/styles/map-block.css";
  import "@/styles/canvas.css";
  import type {
    IControl,
    Map as MapLibreMap,
    MapMouseEvent,
    Marker as MapLibreMarker,
  } from "maplibre-gl";
  import { type Snippet, tick, untrack } from "svelte";
  import type { AwarenessPresence } from "@/lib/collab/awareness";
  import BlockLayoutFooter from "@/lib/components/common/BlockLayoutFooter.svelte";
  import BlockResizeHandle from "@/lib/components/common/BlockResizeHandle.svelte";
  import FloatingMenu from "@/lib/components/common/FloatingMenu.svelte";
  import HistoryControls from "@/lib/components/common/HistoryControls.svelte";
  import Icon from "@/lib/components/common/Icon.svelte";
  import { ICONS, type IconName } from "@/lib/components/common/icons";
  import PresenceAvatars from "@/lib/components/common/PresenceAvatars.svelte";
  import ZoomControl from "@/lib/components/common/ZoomControl.svelte";
  import { registerClipboardOwner } from "@/lib/editor/clipboardCommands";
  import {
    MAP_CLIPBOARD_MIME,
    type MapObjectsClipboardPayload,
    parseMapObjectsClipboard,
  } from "@/lib/editor/pageClipboard";
  import type { DocumentId, MapObjectId, UserId } from "@/lib/models/ids";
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
    BUILDINGS_3D_LAYER_ID,
    buildMapLodLabelObstacles,
    builtinMapPinIconName,
    clampMapHeight,
    clampMapZoom,
    computeMapLod,
    computeMapLodLabels,
    DEFAULT_MAP_DISPLAY,
    DEFAULT_MAP_ZOOM,
    EMPTY_MAP_LOD_STATE,
    formatCoordinates,
    formatDecimalCoordinates,
    isDefaultMapDisplay,
    isGlobePointOccluded,
    MAP_COLORS,
    MAP_DEFAULT_HEIGHT,
    MAP_DEFAULT_STYLE,
    MAP_MAX_HEIGHT,
    MAP_MIN_HEIGHT,
    type MapCameraSnapshot,
    type MapChange,
    type MapColor,
    type MapCoordinates,
    type MapDisplayConfig,
    type MapLinkInit,
    type MapLinkObject,
    type MapLinkableProperty,
    type MapLodCluster,
    type MapLodObstacle,
    type MapLodObstacleCluster,
    type MapLodObstaclePin,
    type MapLodPinInput,
    type MapLodState,
    type MapObject,
    type MapPinInit,
    type MapPinObject,
    type MapPinRenderMode,
    type MapPropertyLink,
    type MapScaleUnit,
    type MapStyle,
    type MapViewportBounds,
    type MapViewportSize,
    type ResolvedMapStyle,
    SATELLITE_LABELS_LAYER_ID,
    TERRARIUM_ATTRIBUTION,
    TERRARIUM_DEM_SOURCE_ID,
    TERRARIUM_DEM_TILE_URL,
    TERRARIUM_HILLSHADE_LAYER_ID,
    mapBoundsForPins,
    mapColorCss,
    mapDisplaysEqual,
    mapZoomToScale,
    normalizeMapDisplay,
    osmExternalUrl,
    parseLocationInput,
    projectVisibleMapPin,
    resolveMapStyleSpec,
    sameMapPinPoints,
    shouldRefreshMapMarkerCull,
  } from "@/lib/models/map/map";
  import {
    applyMapThemeToStyle,
    type MapThemePalette,
    type OriginalLayerPaints,
    readMapThemeFromElement,
    resolvePinContrastInk,
  } from "@/lib/models/map/mapTheme";
  import MapDisplayPopover from "./MapDisplayPopover.svelte";
  import MapLinkLayer, { type ScreenPoint } from "./MapLinkLayer.svelte";
  import MapPropertyPopover, {
    type MapContextMenuState,
  } from "./MapPropertyPopover.svelte";
  import MapToolbar, { type MapTool } from "./MapToolbar.svelte";

  interface Props {
    sectionId: string;
    objects: readonly MapObject[];
    height?: number;
    display?: MapDisplayConfig;
    canWrite?: boolean;
    networkOnline?: boolean;
    people?: AwarenessPresence[];
    style?: MapStyle;
    linkLabel?: (link: MapPropertyLink) => string;
    onstyle?: (style: MapStyle) => void;
    ondisplaychange?: (patch: Partial<MapDisplayConfig>) => void;
    oncreatepin?: (init: MapPinInit) => Promise<MapObjectId | null>;
    oncreatelink?: (init: MapLinkInit) => Promise<MapObjectId | null>;
    onchange?: (changes: MapChange[]) => void;
    onremove?: (ids: MapObjectId[]) => void;
    onduplicate?: (ids: MapObjectId[]) => Promise<MapObjectId[]>;
    oncopyobjects?: (
      ids: MapObjectId[],
    ) => { payload: string; plain: string } | null;
    onpasteobjects?: (
      payload: MapObjectsClipboardPayload,
      options: {
        center: MapCoordinates | null;
        viewportBounds: MapViewportBounds | null;
        step: number;
      },
    ) => Promise<MapObjectId[]>;
    onheight?: (height: number) => void;
    onlink?: (
      objectId: MapObjectId | null,
      property: MapLinkableProperty,
      anchor: string,
    ) => void;
    onunlink?: (objectId: MapObjectId, property: MapLinkableProperty) => void;
    openDocumentReference?: (
      id: DocumentId,
      section: string | null,
      property: string | null,
    ) => void;
    onopenuser?: (id: UserId) => void;
    onexit?: (direction: -1 | 1, sideways?: boolean) => boolean | undefined;
    onblockend?: () => boolean;
    linkForm?: Snippet;
    selectRequest?: {
      ids: MapObjectId[];
      key: number;
      fit?: boolean;
      openProperties?: boolean;
    } | null;
    canUndo?: boolean;
    canRedo?: boolean;
    onundo?: () => void;
    onredo?: () => void;
  }

  let {
    sectionId,
    objects = [],
    height = MAP_DEFAULT_HEIGHT,
    display: externalDisplay,
    canWrite = false,
    networkOnline = true,
    people = [],
    style: externalStyle,
    linkLabel = (link) => link.property,
    onstyle,
    ondisplaychange,
    oncreatepin,
    oncreatelink,
    onchange,
    onremove,
    onduplicate,
    oncopyobjects,
    onpasteobjects,
    onheight,
    onlink,
    onunlink,
    openDocumentReference,
    onopenuser,
    onexit,
    onblockend,
    linkForm,
    selectRequest = null,
    canUndo = false,
    canRedo = false,
    onundo,
    onredo,
  }: Props = $props();

  type MapLibreNamespace = typeof import("maplibre-gl");

  const SVG_NS = "http://www.w3.org/2000/svg";
  const WHEEL_LINE_HEIGHT_PX = 32;
  const WHEEL_PAGE_HEIGHT_PX = 400;
  const WHEEL_ZOOM_SENSITIVITY = 0.0025;
  const MAX_WHEEL_ZOOM_DELTA = 1.5;
  const ATTRIBUTION_INITIAL_DISPLAY_MS = 5000;
  const VIEWPORT_REMEMBER_DEBOUNCE_MS = 250;
  const WHEEL_SETTLE_MS = 300;
  const INTERACTION_PAN_LOD_MS = 120;
  const INTERACTION_MOUNT_BATCH_MS = 360;
  const INTERACTION_IDLE_MS = 600;
  const MAP_LINK_PAN_REBASE_PX = 64;
  function fitPadding(): {
    top: number;
    right: number;
    bottom: number;
    left: number;
  } {
    const size = getCachedViewportSize();
    const width = size.width || 640;
    const height = size.height || 420;
    const topBase = isWritable ? 104 : 64;
    const maxVertical = Math.max(24, Math.floor((height - 48) / 2));
    const maxHorizontal = Math.max(24, Math.floor((width - 48) / 2));
    return {
      top: Math.min(topBase, maxVertical),
      right: Math.min(68, maxHorizontal),
      bottom: Math.min(64, maxVertical),
      left: Math.min(68, maxHorizontal),
    };
  }

  function prefersReducedMotion(): boolean {
    return (
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches
    );
  }

  function isDarkThemeActive(): boolean {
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

  const HAS_CSS_ANCHOR_POS =
    typeof CSS !== "undefined" && CSS.supports?.("position-area: block-end");
  const EMPTY_PIN_POINTS: ReadonlyMap<MapObjectId, ScreenPoint> = new Map();
  const EMPTY_CLUSTER_POINTS: ReadonlyMap<string, ScreenPoint> = new Map();
  const EMPTY_PIN_CLUSTER_IDS: ReadonlyMap<MapObjectId, string> = new Map();
  const EMPTY_LABEL_OBSTACLES: readonly MapLodObstacle[] = [];
  const ZERO_PAN_OFFSET: ScreenPoint = { x: 0, y: 0 };
  const EMPTY_OBJECT_ID_SET: ReadonlySet<MapObjectId> = new Set();
  const svgIconTemplates = new Map<string, SVGSVGElement>();
  let pinShapeTemplate: SVGSVGElement | null = null;

  function scrollRoot(element: Element): Element | null {
    for (let node = element.parentElement; node; node = node.parentElement) {
      if (node.scrollHeight <= node.clientHeight) continue;
      if (/auto|scroll/.test(getComputedStyle(node).overflowY)) return node;
    }
    return null;
  }

  function createSvgIconElement(name: IconName, size = 14): SVGSVGElement {
    const key = `${name}:${size}`;
    const cached = svgIconTemplates.get(key);
    if (cached && cached.ownerDocument === document) {
      return cached.cloneNode(true) as SVGSVGElement;
    }
    const def = ICONS[name];
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("viewBox", def.viewBox);
    svg.setAttribute("width", String(size));
    svg.setAttribute("height", String(size));
    svg.setAttribute("fill", def.fill ?? "none");
    svg.setAttribute("stroke", def.stroke ?? "currentColor");
    if (def.strokeWidth !== undefined) {
      svg.setAttribute("stroke-width", String(def.strokeWidth));
    }
    if (def.strokeLinecap !== undefined) {
      svg.setAttribute("stroke-linecap", def.strokeLinecap);
    }
    if (def.strokeLinejoin !== undefined) {
      svg.setAttribute("stroke-linejoin", def.strokeLinejoin);
    }
    svg.setAttribute("aria-hidden", "true");
    for (const shape of def.shapes) {
      const node = document.createElementNS(SVG_NS, shape.type);
      if (shape.d !== undefined) node.setAttribute("d", shape.d);
      if (shape.cx !== undefined) node.setAttribute("cx", String(shape.cx));
      if (shape.cy !== undefined) node.setAttribute("cy", String(shape.cy));
      if (shape.r !== undefined) node.setAttribute("r", String(shape.r));
      if (shape.x !== undefined) node.setAttribute("x", String(shape.x));
      if (shape.y !== undefined) node.setAttribute("y", String(shape.y));
      if (shape.width !== undefined) {
        node.setAttribute("width", String(shape.width));
      }
      if (shape.height !== undefined) {
        node.setAttribute("height", String(shape.height));
      }
      if (shape.rx !== undefined) node.setAttribute("rx", String(shape.rx));
      if (shape.fill !== undefined) node.setAttribute("fill", shape.fill);
      if (shape.stroke !== undefined) node.setAttribute("stroke", shape.stroke);
      if (shape.strokeWidth !== undefined) {
        node.setAttribute("stroke-width", String(shape.strokeWidth));
      }
      svg.append(node);
    }
    svgIconTemplates.set(key, svg);
    return svg.cloneNode(true) as SVGSVGElement;
  }

  function createPinShapeSvg(): SVGSVGElement {
    if (pinShapeTemplate && pinShapeTemplate.ownerDocument === document) {
      return pinShapeTemplate.cloneNode(true) as SVGSVGElement;
    }
    const pinSvg = document.createElementNS(SVG_NS, "svg");
    pinSvg.setAttribute("class", "map-pin-shape");
    pinSvg.setAttribute("viewBox", "0 0 38 47");
    pinSvg.setAttribute("width", "38");
    pinSvg.setAttribute("height", "47");
    pinSvg.setAttribute("aria-hidden", "true");
    const pinPath = "M19 42 L7.89 27.52 A14 14 0 1 1 30.11 27.52 Z";
    const shadow = document.createElementNS(SVG_NS, "path");
    shadow.setAttribute("class", "map-pin-shadow");
    shadow.setAttribute("d", pinPath);
    shadow.setAttribute("transform", "translate(0 1.5)");
    pinSvg.append(shadow);
    for (const cls of [
      "map-pin-selection-ring",
      "map-pin-border",
      "map-pin-fill",
    ]) {
      const path = document.createElementNS(SVG_NS, "path");
      path.setAttribute("class", cls);
      path.setAttribute("d", pinPath);
      pinSvg.append(path);
    }
    pinShapeTemplate = pinSvg;
    return pinSvg.cloneNode(true) as SVGSVGElement;
  }

  function resolveMapLibre(
    mod: MapLibreNamespace & { default?: MapLibreNamespace },
  ): MapLibreNamespace {
    return mod.default && typeof mod.default.Map === "function"
      ? mod.default
      : mod;
  }

  const uid = $props.id();
  const pinAnchorName = $derived(
    `--map-pin-${uid.replace(/[^a-zA-Z0-9_-]/g, "")}`,
  );
  const isOnline = $derived(Boolean(networkOnline));
  const isWritable = $derived(Boolean(canWrite));

  let ownStyle = $state<MapStyle>({ ...MAP_DEFAULT_STYLE });
  const activeStyle = $derived(externalStyle ?? ownStyle);

  type ResolvedMapPin = MapPinObject & {
    coordinates: { lat: number; lng: number };
  };

  const partitioned = $derived.by(() => {
    const allPins: MapPinObject[] = [];
    const allLinks: MapLinkObject[] = [];
    const placedPins: ResolvedMapPin[] = [];
    const missingPins: MapPinObject[] = [];
    const pinMap = new Map<MapObjectId, MapPinObject>();
    const placedMap = new Map<MapObjectId, ResolvedMapPin>();
    const ids = new Set<string>();
    const linkedIds = new Set<MapObjectId>();
    for (const object of objects) {
      ids.add(object.id);
      if (object.kind === "pin") {
        allPins.push(object);
        pinMap.set(object.id, object);
        if (object.coordinates !== null) {
          const placed = object as ResolvedMapPin;
          placedPins.push(placed);
          placedMap.set(object.id, placed);
        } else {
          missingPins.push(object);
        }
      } else {
        allLinks.push(object);
        linkedIds.add(object.start);
        linkedIds.add(object.end);
      }
    }
    return {
      allPins,
      allLinks,
      placedPins,
      missingPins,
      pinMap,
      placedMap,
      ids,
      linkedIds,
    };
  });
  const pins = $derived(partitioned.allPins);
  const links = $derived(partitioned.allLinks);
  const resolvedPins = $derived(partitioned.placedPins);
  const unplacedPins = $derived(partitioned.missingPins);
  const pinsById = $derived(partitioned.pinMap);
  const resolvedPinsById = $derived(partitioned.placedMap);
  const objectIdSet = $derived(partitioned.ids);
  const linkedPinIds = $derived(partitioned.linkedIds);
  const viewportFit = $derived(mapBoundsForPins(pins));

  function computeBoundsSignature(list: readonly ResolvedMapPin[]): string {
    return list
      .map((pin) => `${pin.id}:${pin.coordinates.lat},${pin.coordinates.lng}`)
      .join("|");
  }

  let slotEl = $state<HTMLDivElement | null>(null);
  let cardEl = $state<HTMLElement | null>(null);
  let surfaceEl = $state<HTMLDivElement | null>(null);
  let viewportEl = $state<HTMLDivElement | null>(null);
  let mapContainer = $state<HTMLDivElement | null>(null);
  let expandButtonEl = $state<HTMLButtonElement | null>(null);
  let popoverRef = $state<MapPropertyPopover | null>(null);

  let entered = $state(false);
  let expanded = $state(false);
  let slotMinHeight = $state<number | null>(null);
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
    flushMapResizeNow();
  }

  function commitBlockWidth(width: number | "full"): void {
    blockWidth = width;
    saveBlockWidth(sectionId, width);
    flushMapResizeNow();
  }

  function resetBlockWidth(): void {
    blockWidth = null;
    saveBlockWidth(sectionId, null);
    flushMapResizeNow();
  }

  function stepBlockWidth(direction: -1 | 1): void {
    if (!slotEl) return;
    const max = blockContainerMaxWidth(slotEl);
    const current = slotEl.getBoundingClientRect().width;
    const sign = align === "right" ? -direction : direction;
    commitBlockWidth(clampBlockWidth(current + sign * BLOCK_WIDTH_STEP, max));
  }

  function stepMapHeight(direction: -1 | 1): void {
    const next = clampMapHeight(shownHeight + direction * BLOCK_HEIGHT_STEP);
    if (next === height) return;
    onheight?.(next);
    flushMapResizeNow();
  }

  function handleHeightKeydown(event: KeyboardEvent): void {
    if (!resizeMode) return;
    if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
    event.preventDefault();
    event.stopPropagation();
    stepMapHeight(event.key === "ArrowDown" ? 1 : -1);
  }
  let tool = $state<MapTool>("select");
  let selectedIds = $state<MapObjectId[]>([]);
  let propertiesOpen = $state(false);
  let contextMenu = $state<MapContextMenuState | null>(null);
  let nextPanelCollapsed = $state(true);
  let linkStartPinId = $state<MapObjectId | null>(null);
  let pointerScreenPos = $state<ScreenPoint | null>(null);
  let unplacedMenuOpen = $state(false);
  let unplacedTriggerEl = $state<HTMLButtonElement | null>(null);
  let displayMenuOpen = $state(false);
  let displayTriggerEl = $state<HTMLButtonElement | null>(null);
  let localDisplayOverride = $state<Partial<MapDisplayConfig>>({});

  const persistedDisplay = $derived(normalizeMapDisplay(externalDisplay));
  const effectiveDisplay = $derived<MapDisplayConfig>(
    isWritable && ondisplaychange
      ? persistedDisplay
      : normalizeMapDisplay({ ...persistedDisplay, ...localDisplayOverride }),
  );
  const hasReaderDisplayOverride = $derived(
    !isWritable && !mapDisplaysEqual(effectiveDisplay, persistedDisplay),
  );
  const hasActiveDisplayCustomization = $derived(
    isWritable
      ? !isDefaultMapDisplay(effectiveDisplay)
      : hasReaderDisplayOverride,
  );
  const showPinLabels = $derived(effectiveDisplay.pinLabels);
  const mapProjection = $derived(effectiveDisplay.projection);

  let mapReady = $state(false);
  let styleReady = $state(false);
  let webglUnavailable = $state(false);
  let darkTheme = $state(isDarkThemeActive());
  let themeVersion = $state(0);
  let liveZoom = $state(DEFAULT_MAP_ZOOM);
  let liveBearing = $state(0);
  let livePitch = $state(0);
  let pinPoints = $state<ReadonlyMap<MapObjectId, ScreenPoint>>(
    EMPTY_PIN_POINTS,
  );
  let clusterPoints = $state<ReadonlyMap<string, ScreenPoint>>(
    EMPTY_CLUSTER_POINTS,
  );
  let pinClusterIds = $state<ReadonlyMap<MapObjectId, string>>(
    EMPTY_PIN_CLUSTER_IDS,
  );
  let linkLabelObstacles = $state<readonly MapLodObstacle[]>(
    EMPTY_LABEL_OBSTACLES,
  );
  let linkPanOffset = $state<ScreenPoint>(ZERO_PAN_OFFSET);
  let surfaceActive = $state(typeof IntersectionObserver !== "function");
  let surfaceRetained = $state(typeof IntersectionObserver !== "function");
  let mapActivated = $state(typeof IntersectionObserver !== "function");
  let activeDragCount = $state(0);
  let cameraInteracting = $state(false);
  let linkMountEpoch = $state(0);
  let viewportSize = $state<MapViewportSize>({ width: 0, height: 0 });
  let cachedViewportSize: MapViewportSize = { width: 0, height: 0 };
  let activePointerPinId: MapObjectId | null = null;
  let deferredPointerCoordSync = false;
  let focusedPinId: MapObjectId | null = null;
  let hoveredPinId: MapObjectId | null = null;
  let hoverPromotedPinId: MapObjectId | null = null;
  let lodState: MapLodState = EMPTY_MAP_LOD_STATE;
  let lastLodZoom = Number.NaN;
  let lastLodBearing = Number.NaN;
  let lastLodPitch = Number.NaN;
  let lastLodProjection: MapDisplayConfig["projection"] | null = null;
  let lastLodPinsRef: readonly ResolvedMapPin[] | null = null;
  let panAnchor: {
    center: { lat: number; lng: number };
    screen: ScreenPoint;
    zoom: number;
    bearing: number;
    pitch: number;
    width: number;
    height: number;
  } | null = null;
  let pinContrastCacheKey = "";
  const pinContrastCache = new Map<MapColor, "#000000" | "#ffffff">();
  let pinContrastComputedStyle: CSSStyleDeclaration | null = null;

  function warmPinContrastCache(colors?: Iterable<MapColor>): void {
    const key = `${darkTheme ? "d" : "l"}:${themeVersion}:${cardEl ? "1" : "0"}`;
    let computed = pinContrastComputedStyle;
    if (pinContrastCacheKey !== key) {
      pinContrastCacheKey = key;
      pinContrastCache.clear();
      computed =
        cardEl && typeof getComputedStyle === "function"
          ? getComputedStyle(cardEl)
          : null;
      pinContrastComputedStyle = computed;
      for (const ink of MAP_COLORS) {
        pinContrastCache.set(
          ink.name,
          resolvePinContrastInk(ink.name, cardEl, darkTheme, computed),
        );
      }
    }
    if (!colors) return;
    for (const color of colors) {
      if (pinContrastCache.has(color)) continue;
      pinContrastCache.set(
        color,
        resolvePinContrastInk(color, cardEl, darkTheme, computed),
      );
    }
  }

  function getPinContrastInk(color: MapColor): "#000000" | "#ffffff" {
    const cached = pinContrastCache.get(color);
    if (cached) return cached;
    warmPinContrastCache([color]);
    return pinContrastCache.get(color) ?? "#ffffff";
  }

  function samePinClusterIds(
    prev: ReadonlyMap<MapObjectId, string>,
    next: ReadonlyMap<MapObjectId, string>,
  ): boolean {
    if (prev === next) return true;
    if (prev.size !== next.size) return false;
    for (const [id, clusterId] of next) {
      if (prev.get(id) !== clusterId) return false;
    }
    return true;
  }

  function sameLabelObstacles(
    prev: readonly MapLodObstacle[],
    next: readonly MapLodObstacle[],
  ): boolean {
    if (prev === next) return true;
    if (prev.length !== next.length) return false;
    for (let i = 0; i < next.length; i += 1) {
      const a = prev[i];
      const b = next[i];
      if (!a || !b) return false;
      if (
        Math.abs(a.minX - b.minX) > 0.5 ||
        Math.abs(a.minY - b.minY) > 0.5 ||
        Math.abs(a.maxX - b.maxX) > 0.5 ||
        Math.abs(a.maxY - b.maxY) > 0.5
      ) {
        return false;
      }
    }
    return true;
  }

  function resolveActiveMapStyle(
    cfg: MapDisplayConfig,
    appDark: boolean,
  ): { styleSpec: ResolvedMapStyle; palette: MapThemePalette | null } {
    if (cfg.basemap === "standard") {
      const effectiveDark =
        cfg.mapTheme === "dark"
          ? true
          : cfg.mapTheme === "light"
            ? false
            : appDark;
      const themeElement =
        cfg.mapTheme === "auto" || effectiveDark === appDark ? cardEl : null;
      const mapTheme = readMapThemeFromElement(themeElement, effectiveDark);
      return {
        styleSpec: {
          key: `theme:${mapTheme.styleUrl}`,
          style: mapTheme.styleUrl,
          isRaster: false,
          isDark: effectiveDark,
        },
        palette: mapTheme.palette,
      };
    }
    return {
      styleSpec: resolveMapStyleSpec(cfg, appDark),
      palette: null,
    };
  }

  const showCompass = $derived(
    Math.abs(liveBearing) > 0.5 || Math.abs(livePitch) > 0.5,
  );

  let statusAnnouncement = $state("");
  let lastAnnouncement = "";
  let statusTimer: ReturnType<typeof setTimeout> | null = null;
  let offlineAdding = $state(false);
  let offlineCoordsDraft = $state("");
  let offlineNameDraft = $state("");
  let offlineAddError = $state("");

  let mapInstance: MapLibreMap | null = null;
  let mapLibreModuleRef: MapLibreNamespace | null = null;
  let appliedStyleKey: string | null = null;
  let appliedPaletteKey: string | null = null;
  let appliedDecorationKey: string | null = null;
  const originalLayerPaints: OriginalLayerPaints = new Map();
  let scaleControlRef: IControl | null = null;
  let appliedScaleUnit: MapScaleUnit = "none";
  let prevTilt3d: boolean | null = null;
  let animatingExpand = false;
  let destroyed = false;
  let pendingStepZoom: number | null = null;
  let activeStepToken = 0;
  let startingZoomEase = false;
  let syncingCamera = false;
  let userControlledViewport = false;
  let lastFittedSignature = "";
  let takenSelectKey = $state(0);
  let collapseAttributionOnInteraction: (() => void) | null = null;
  let resizeDirty = false;
  let lastResizedWidth = -1;
  let lastResizedHeight = -1;
  let lastCullCamera: MapCameraSnapshot | null = null;
  let savedCamera: {
    sectionId: string;
    center: [number, number];
    zoom: number;
    bearing: number;
    pitch: number;
    userControlled: boolean;
    lastFittedSignature: string;
  } | null = null;
  let heightResizeFrameId: number | null = null;
  let pointerMoveFrameId: number | null = null;
  let pendingPointerClient: { x: number; y: number } | null = null;
  let rememberViewportTimer: ReturnType<typeof setTimeout> | null = null;
  let wheelSettleTimer: ReturnType<typeof setTimeout> | null = null;
  let interactionIdleTimer: ReturnType<typeof setTimeout> | null = null;
  let lastRememberedViewportKey = "";
  let handlingWheelZoom = false;
  let lastSyncedCameraKey = "";
  let lastForcedCullCameraKey = "";
  let globeCoverCheckPending = false;
  let lastInteractiveCullMs = 0;
  let interactiveMoveSyncPending = false;

  interface MarkerRecord {
    marker: MapLibreMarker;
    el: HTMLButtonElement;
    bodyEl: HTMLSpanElement | null;
    labelEl: HTMLSpanElement | null;
    mode: MapPinRenderMode;
    dragging: boolean;
    draggable: boolean;
    cleanupDragGuard: (() => void) | null;
    lastBodyKey: string;
    lastLabelText: string;
    lastAttrKey: string;
  }
  interface ClusterRecord {
    marker: MapLibreMarker;
    el: HTMLButtonElement;
    cluster: MapLodCluster;
    lastCount: number;
    lastAriaLabel: string;
  }
  const markerRecords = new Map<MapObjectId, MarkerRecord>();
  const clusterRecords = new Map<string, ClusterRecord>();
  const draggingCoords = new Map<MapObjectId, { lat: number; lng: number }>();
  let recentlyDraggedPinId: MapObjectId | null = null;

  const shownHeight = $derived(heightDraft ?? clampMapHeight(height));
  const canRenderInteractiveMap = $derived(isOnline && !webglUnavailable);
  const hasPendingSelect = $derived(
    selectRequest !== null && selectRequest.key !== takenSelectKey,
  );
  const surfaceOnScreen = $derived(
    surfaceActive || expanded || hasPendingSelect,
  );
  const surfaceHidden = $derived(!surfaceOnScreen);
  const keepMapInteractive = $derived(
    expanded ||
      entered ||
      propertiesOpen ||
      displayMenuOpen ||
      contextMenu !== null ||
      unplacedMenuOpen ||
      linkStartPinId !== null ||
      activeDragCount > 0 ||
      hasPendingSelect,
  );
  const shouldMountMap = $derived(isOnline && mapActivated);
  const zoomScale = $derived(mapZoomToScale(liveZoom));
  const canZoomOut = $derived(liveZoom > MIN_MAP_ZOOM + 1e-6);
  const canZoomIn = $derived(liveZoom < MAX_MAP_ZOOM - 1e-6);

  const selectedSet = $derived(new Set<string>(selectedIds));
  const selectedObjects = $derived(
    selectedIds.length === 0
      ? []
      : objects.filter((object) => selectedSet.has(object.id)),
  );
  const singleSelectedPinId = $derived<MapObjectId | null>(
    selectedIds.length === 1 &&
      resolvedPinsById.has(selectedIds[0] as MapObjectId)
      ? (selectedIds[0] as MapObjectId)
      : null,
  );
  const fallbackAnchorPinId = $derived<MapObjectId | null>(
    !HAS_CSS_ANCHOR_POS && propertiesOpen ? singleSelectedPinId : null,
  );
  const projectedPinIds = $derived.by((): ReadonlySet<MapObjectId> => {
    if (
      linkedPinIds.size === 0 &&
      linkStartPinId === null &&
      fallbackAnchorPinId === null
    ) {
      return EMPTY_OBJECT_ID_SET;
    }
    const ids = new Set<MapObjectId>();
    for (const id of linkedPinIds) {
      if (resolvedPinsById.has(id)) ids.add(id);
    }
    if (linkStartPinId && resolvedPinsById.has(linkStartPinId)) {
      ids.add(linkStartPinId);
    }
    if (fallbackAnchorPinId && resolvedPinsById.has(fallbackAnchorPinId)) {
      ids.add(fallbackAnchorPinId);
    }
    return ids;
  });

  const pendingLinkPreview = $derived.by(() => {
    if (!linkStartPinId || !pointerScreenPos) return null;
    return {
      startId: linkStartPinId,
      pointer: pointerScreenPos,
      color: activeStyle.linkColor,
      strokeStyle: activeStyle.linkStrokeStyle,
      arrow: activeStyle.linkArrow,
    };
  });

  function readMapViewportSize(): MapViewportSize {
    const width = mapContainer?.clientWidth || 0;
    const height = mapContainer?.clientHeight || 0;
    return { width, height };
  }

  function syncViewportSize(measured?: MapViewportSize): MapViewportSize {
    const next =
      measured && measured.width > 0 && measured.height > 0
        ? measured
        : readMapViewportSize();
    cachedViewportSize = next;
    if (
      next.width !== viewportSize.width ||
      next.height !== viewportSize.height
    ) {
      viewportSize = next;
    }
    return next;
  }

  function getCachedViewportSize(): MapViewportSize {
    if (cachedViewportSize.width > 0 && cachedViewportSize.height > 0) {
      return cachedViewportSize;
    }
    return syncViewportSize();
  }

  function reconcileAndSync(forceCull: boolean): void {
    const { projectedPins } = reconcileMarkers(forceCull);
    syncProjectedPoints(projectedPins);
  }

  function clearActivePointerPin(): void {
    const needsSync = deferredPointerCoordSync;
    activePointerPinId = null;
    deferredPointerCoordSync = false;
    if (typeof window !== "undefined") {
      window.removeEventListener("pointerup", clearActivePointerPin, true);
      window.removeEventListener("pointercancel", clearActivePointerPin, true);
    }
    if (needsSync && !destroyed && mapReady && mapInstance) {
      reconcileAndSync(true);
    }
  }

  function markActivePointerPin(pinId: MapObjectId): void {
    activePointerPinId = pinId;
    deferredPointerCoordSync = false;
    if (typeof window !== "undefined") {
      window.addEventListener("pointerup", clearActivePointerPin, true);
      window.addEventListener("pointercancel", clearActivePointerPin, true);
    }
  }

  function clearMarkerDragGuard(record: MarkerRecord): void {
    record.cleanupDragGuard?.();
    record.cleanupDragGuard = null;
  }

  function finalizeStuckMarkerDrag(
    pinId: MapObjectId,
    record: MarkerRecord,
  ): void {
    clearMarkerDragGuard(record);
    if (markerRecords.get(pinId) !== record) return;
    if (record.dragging) {
      record.dragging = false;
      activeDragCount = Math.max(0, activeDragCount - 1);
    }
    if (activePointerPinId === pinId) {
      deferredPointerCoordSync = false;
      clearActivePointerPin();
    }
    draggingCoords.delete(pinId);
    const latest = pinsById.get(pinId);
    if (latest?.coordinates) {
      record.marker.setLngLat([latest.coordinates.lng, latest.coordinates.lat]);
    }
    record.marker.remove?.();
    markerRecords.delete(pinId);
    if (!destroyed && mapReady && mapInstance) {
      reconcileAndSync(true);
    }
  }

  function attachMarkerDragGuard(
    pinId: MapObjectId,
    record: MarkerRecord,
  ): void {
    clearMarkerDragGuard(record);
    if (typeof window === "undefined") return;
    let releaseTimer: ReturnType<typeof setTimeout> | null = null;
    const clearReleaseTimer = (): void => {
      if (releaseTimer !== null) {
        clearTimeout(releaseTimer);
        releaseTimer = null;
      }
    };
    const onPointerUp = (event: Event): void => {
      const insideMap =
        event.target instanceof Node &&
        Boolean(mapContainer?.contains(event.target));
      if (!record.dragging && insideMap) {
        clearMarkerDragGuard(record);
        return;
      }
      clearReleaseTimer();
      releaseTimer = setTimeout(() => {
        releaseTimer = null;
        if (destroyed || markerRecords.get(pinId) !== record) return;
        if (!record.dragging && insideMap) {
          clearMarkerDragGuard(record);
          return;
        }
        finalizeStuckMarkerDrag(pinId, record);
      }, 0);
    };
    const onCancelOrBlur = (): void => {
      if (destroyed || markerRecords.get(pinId) !== record) return;
      finalizeStuckMarkerDrag(pinId, record);
    };
    window.addEventListener("pointerup", onPointerUp, true);
    window.addEventListener("pointercancel", onCancelOrBlur, true);
    window.addEventListener("touchcancel", onCancelOrBlur, true);
    window.addEventListener("blur", onCancelOrBlur);
    record.cleanupDragGuard = () => {
      clearReleaseTimer();
      window.removeEventListener("pointerup", onPointerUp, true);
      window.removeEventListener("pointercancel", onCancelOrBlur, true);
      window.removeEventListener("touchcancel", onCancelOrBlur, true);
      window.removeEventListener("blur", onCancelOrBlur);
    };
  }

  function cancelPendingFrames(): void {
    if (
      heightResizeFrameId !== null &&
      typeof cancelAnimationFrame === "function"
    ) {
      cancelAnimationFrame(heightResizeFrameId);
    }
    heightResizeFrameId = null;
    if (
      pointerMoveFrameId !== null &&
      typeof cancelAnimationFrame === "function"
    ) {
      cancelAnimationFrame(pointerMoveFrameId);
    }
    pointerMoveFrameId = null;
    pendingPointerClient = null;
  }

  function announce(message: string): void {
    if (statusTimer) clearTimeout(statusTimer);
    let next = message;
    if (next === lastAnnouncement) next += "\u00A0";
    lastAnnouncement = next;
    statusAnnouncement = next;
    statusTimer = setTimeout(() => {
      statusAnnouncement = "";
      statusTimer = null;
    }, 2200);
  }

  function applyStylePatch(patch: Partial<MapStyle>): void {
    const next: MapStyle = { ...activeStyle, ...patch };
    ownStyle = next;
    onstyle?.(next);
  }

  function clusterHasLinkedPin(cluster: MapLodCluster): boolean {
    for (const pinId of cluster.pinIds) {
      if (linkedPinIds.has(pinId)) return true;
    }
    return false;
  }

  function syncProjectedPoints(
    preProjectedPins?: ReadonlyMap<MapObjectId, ScreenPoint> | null,
  ): void {
    const instance = mapInstance;
    if (!instance || typeof instance.project !== "function") return;
    if (linkPanOffset.x !== 0 || linkPanOffset.y !== 0) {
      linkPanOffset = ZERO_PAN_OFFSET;
    }
    if (surfaceHidden) {
      if (pinPoints.size > 0) pinPoints = EMPTY_PIN_POINTS;
      if (clusterPoints.size > 0) clusterPoints = EMPTY_CLUSTER_POINTS;
      if (linkLabelObstacles.length > 0) {
        linkLabelObstacles = EMPTY_LABEL_OBSTACLES;
      }
      panAnchor = null;
      return;
    }
    const targets = projectedPinIds;
    const clusters = lodState.clusters;
    const hasLinks = links.length > 0;
    const projectClusters = linkedPinIds.size > 0 && clusters.length > 0;
    if (targets.size === 0 && !projectClusters) {
      if (pinPoints.size > 0) pinPoints = EMPTY_PIN_POINTS;
      if (clusterPoints.size > 0) clusterPoints = EMPTY_CLUSTER_POINTS;
      if (linkLabelObstacles.length > 0) {
        linkLabelObstacles = EMPTY_LABEL_OBSTACLES;
      }
      panAnchor = null;
      return;
    }
    const isGlobe = mapProjection === "globe";
    const rawCenter = isGlobe ? instance.getCenter?.() : null;
    const centerCoords =
      rawCenter &&
      Number.isFinite(rawCenter.lat) &&
      Number.isFinite(rawCenter.lng)
        ? { lat: rawCenter.lat, lng: rawCenter.lng }
        : null;
    const activePinClusters = lodState.clusterPinIds;
    const next = new Map<MapObjectId, ScreenPoint>();
    for (const id of targets) {
      if (
        activePinClusters.has(id) &&
        id !== linkStartPinId &&
        id !== fallbackAnchorPinId
      ) {
        continue;
      }
      const pin = resolvedPinsById.get(id);
      if (!pin) continue;
      const live = draggingCoords.get(id) ?? pin.coordinates;
      if (isGlobe) {
        if (centerCoords && isGlobePointOccluded(centerCoords, live)) continue;
        const markerEl = markerRecords.get(id)?.el;
        if (markerEl?.classList.contains("maplibregl-marker-covered")) continue;
      }
      const projected =
        preProjectedPins?.get(id) ?? instance.project([live.lng, live.lat]);
      if (
        projected &&
        Number.isFinite(projected.x) &&
        Number.isFinite(projected.y)
      ) {
        next.set(id, { x: projected.x, y: projected.y });
      }
    }
    if (!sameMapPinPoints(pinPoints, next)) {
      pinPoints = next;
    }

    const nextClusters = new Map<string, ScreenPoint>();
    if (!projectClusters) {
      if (clusterPoints.size > 0) clusterPoints = EMPTY_CLUSTER_POINTS;
    } else {
      for (const cluster of clusters) {
        if (!clusterHasLinkedPin(cluster)) continue;
        const coords = { lat: cluster.lat, lng: cluster.lng };
        if (isGlobe) {
          if (centerCoords && isGlobePointOccluded(centerCoords, coords)) {
            continue;
          }
          const clusterEl = clusterRecords.get(cluster.id)?.el;
          if (clusterEl?.classList.contains("maplibregl-marker-covered")) {
            continue;
          }
        }
        const projected = instance.project([cluster.lng, cluster.lat]);
        if (
          projected &&
          Number.isFinite(projected.x) &&
          Number.isFinite(projected.y)
        ) {
          nextClusters.set(cluster.id, { x: projected.x, y: projected.y });
        }
      }
      if (!sameMapPinPoints(clusterPoints, nextClusters)) {
        clusterPoints = nextClusters;
      }
    }

    if (!hasLinks) {
      if (linkLabelObstacles.length > 0) {
        linkLabelObstacles = EMPTY_LABEL_OBSTACLES;
      }
      panAnchor = null;
      return;
    }

    const obstaclePins: MapLodObstaclePin[] = [];
    for (const [id, record] of markerRecords) {
      const pin = resolvedPinsById.get(id);
      if (!pin) continue;
      const live = draggingCoords.get(id) ?? pin.coordinates;
      if (isGlobe) {
        if (centerCoords && isGlobePointOccluded(centerCoords, live)) continue;
        if (record.el.classList.contains("maplibregl-marker-covered")) continue;
      }
      const projected =
        preProjectedPins?.get(id) ??
        next.get(id) ??
        instance.project([live.lng, live.lat]);
      if (
        projected &&
        Number.isFinite(projected.x) &&
        Number.isFinite(projected.y)
      ) {
        obstaclePins.push({
          x: projected.x,
          y: projected.y,
          mode: record.mode,
          label: record.mode === "full" ? record.lastLabelText : "",
        });
      }
    }

    const obstacleClusters: MapLodObstacleCluster[] = [];
    for (const cluster of clusters) {
      if (isGlobe) {
        const coords = { lat: cluster.lat, lng: cluster.lng };
        if (centerCoords && isGlobePointOccluded(centerCoords, coords)) {
          continue;
        }
        const clusterEl = clusterRecords.get(cluster.id)?.el;
        if (clusterEl?.classList.contains("maplibregl-marker-covered")) {
          continue;
        }
      }
      const projected =
        nextClusters.get(cluster.id) ??
        instance.project([cluster.lng, cluster.lat]);
      if (
        projected &&
        Number.isFinite(projected.x) &&
        Number.isFinite(projected.y)
      ) {
        obstacleClusters.push({
          x: projected.x,
          y: projected.y,
          count: cluster.count,
        });
      }
    }

    const nextObstacles = buildMapLodLabelObstacles(
      obstaclePins,
      obstacleClusters,
    );
    if (!sameLabelObstacles(linkLabelObstacles, nextObstacles)) {
      linkLabelObstacles = nextObstacles;
    }

    const size = getCachedViewportSize();
    const hasTerrain =
      effectiveDisplay.terrain || Boolean(instance.getTerrain?.());
    const camera =
      !isGlobe &&
      !hasTerrain &&
      size.width > 0 &&
      size.height > 0 &&
      activeDragCount === 0 &&
      linkStartPinId === null &&
      fallbackAnchorPinId === null
        ? readCurrentCameraSnapshot(instance, size)
        : null;
    if (camera && Math.abs(camera.pitch) <= 1e-3) {
      const screen = instance.project([camera.center.lng, camera.center.lat]);
      panAnchor =
        screen && Number.isFinite(screen.x) && Number.isFinite(screen.y)
          ? {
              center: camera.center,
              screen: { x: screen.x, y: screen.y },
              zoom: camera.zoom,
              bearing: camera.bearing,
              pitch: camera.pitch,
              width: camera.width,
              height: camera.height,
            }
          : null;
    } else {
      panAnchor = null;
    }
  }

  function tryUpdatePurePanOffset(
    instance: MapLibreMap,
  ): "applied" | "rebase" | "ineligible" {
    if (
      !panAnchor ||
      links.length === 0 ||
      mapProjection !== "mercator" ||
      effectiveDisplay.terrain ||
      Boolean(instance.getTerrain?.()) ||
      activeDragCount > 0 ||
      linkStartPinId !== null ||
      fallbackAnchorPinId !== null ||
      typeof instance.project !== "function"
    ) {
      return "ineligible";
    }
    const size = getCachedViewportSize();
    if (size.width !== panAnchor.width || size.height !== panAnchor.height) {
      return "ineligible";
    }
    const camera = readCurrentCameraSnapshot(instance, size);
    if (!camera) return "ineligible";
    if (
      Math.abs(camera.pitch) > 1e-3 ||
      Math.abs(camera.zoom - panAnchor.zoom) > 1e-6 ||
      Math.abs(((camera.bearing - panAnchor.bearing + 540) % 360) - 180) >
        1e-4 ||
      Math.abs(camera.pitch - panAnchor.pitch) > 1e-4 ||
      Math.abs(camera.center.lng - panAnchor.center.lng) >= 90
    ) {
      return "ineligible";
    }
    const projected = instance.project([
      panAnchor.center.lng,
      panAnchor.center.lat,
    ]);
    if (
      !projected ||
      !Number.isFinite(projected.x) ||
      !Number.isFinite(projected.y)
    ) {
      return "ineligible";
    }
    const dx = projected.x - panAnchor.screen.x;
    const dy = projected.y - panAnchor.screen.y;
    if (
      Math.abs(dx) >= MAP_LINK_PAN_REBASE_PX ||
      Math.abs(dy) >= MAP_LINK_PAN_REBASE_PX
    ) {
      return "rebase";
    }
    const rx = Math.round(dx * 10) / 10;
    const ry = Math.round(dy * 10) / 10;
    if (rx !== linkPanOffset.x || ry !== linkPanOffset.y) {
      linkPanOffset = { x: rx, y: ry };
    }
    return "applied";
  }

  function updateSingleProjectedPin(pinId: MapObjectId): void {
    const instance = mapInstance;
    if (!instance || typeof instance.project !== "function") return;
    panAnchor = null;
    if (linkPanOffset.x !== 0 || linkPanOffset.y !== 0) {
      syncProjectedPoints();
      return;
    }
    if (surfaceHidden) {
      if (pinPoints.size > 0) pinPoints = EMPTY_PIN_POINTS;
      return;
    }
    if (!projectedPinIds.has(pinId)) return;
    if (pinPoints.size === 0 && projectedPinIds.size > 1) {
      syncProjectedPoints();
      return;
    }
    const pin = resolvedPinsById.get(pinId);
    if (!pin) return;
    const live = draggingCoords.get(pinId) ?? pin.coordinates;
    if (mapProjection === "globe") {
      const rawCenter = instance.getCenter?.();
      const occluded =
        (rawCenter &&
          Number.isFinite(rawCenter.lat) &&
          Number.isFinite(rawCenter.lng) &&
          isGlobePointOccluded(
            { lat: rawCenter.lat, lng: rawCenter.lng },
            live,
          )) ||
        Boolean(
          markerRecords
            .get(pinId)
            ?.el.classList.contains("maplibregl-marker-covered"),
        );
      if (occluded) {
        if (!pinPoints.has(pinId)) return;
        const next = new Map(pinPoints);
        next.delete(pinId);
        pinPoints = next;
        return;
      }
    }
    const projected = instance.project([live.lng, live.lat]);
    if (
      !projected ||
      !Number.isFinite(projected.x) ||
      !Number.isFinite(projected.y)
    ) {
      return;
    }
    const prev = pinPoints.get(pinId);
    if (
      prev &&
      Math.abs(prev.x - projected.x) <= 0.05 &&
      Math.abs(prev.y - projected.y) <= 0.05
    ) {
      return;
    }
    const next = new Map(pinPoints);
    next.set(pinId, { x: projected.x, y: projected.y });
    pinPoints = next;
  }

  function readCameraKey(instance: MapLibreMap): string | null {
    const center = instance.getCenter?.();
    const zoom = instance.getZoom?.();
    if (
      !center ||
      !Number.isFinite(center.lat) ||
      !Number.isFinite(center.lng) ||
      typeof zoom !== "number" ||
      !Number.isFinite(zoom)
    ) {
      return null;
    }
    const bearing = instance.getBearing?.() ?? 0;
    const pitch = instance.getPitch?.() ?? 0;
    return `${center.lng}|${center.lat}|${zoom}|${bearing}|${pitch}`;
  }

  function syncGlobeCoveredPoints(): void {
    globeCoverCheckPending = false;
    const instance = mapInstance;
    if (
      destroyed ||
      !instance ||
      surfaceHidden ||
      mapProjection !== "globe" ||
      typeof instance.project !== "function"
    ) {
      return;
    }
    const targets = projectedPinIds;
    const clusters = lodState.clusters;
    const projectClusters = linkedPinIds.size > 0 && clusters.length > 0;
    if (targets.size === 0 && !projectClusters) return;
    const rawCenter = instance.getCenter?.();
    const centerCoords =
      rawCenter &&
      Number.isFinite(rawCenter.lat) &&
      Number.isFinite(rawCenter.lng)
        ? { lat: rawCenter.lat, lng: rawCenter.lng }
        : null;
    let next: Map<MapObjectId, ScreenPoint> | null = null;
    for (const id of targets) {
      const markerEl = markerRecords.get(id)?.el;
      if (!markerEl) continue;
      const covered = markerEl.classList.contains("maplibregl-marker-covered");
      const hasPoint = pinPoints.has(id);
      if (covered && hasPoint) {
        if (!next) next = new Map(pinPoints);
        next.delete(id);
      } else if (!covered && !hasPoint) {
        const pin = resolvedPinsById.get(id);
        if (!pin) continue;
        const live = draggingCoords.get(id) ?? pin.coordinates;
        if (centerCoords && isGlobePointOccluded(centerCoords, live)) continue;
        const projected = instance.project([live.lng, live.lat]);
        if (
          projected &&
          Number.isFinite(projected.x) &&
          Number.isFinite(projected.y)
        ) {
          if (!next) next = new Map(pinPoints);
          next.set(id, { x: projected.x, y: projected.y });
        }
      }
    }
    if (next) {
      pinPoints = next;
    }

    if (!projectClusters) return;
    let nextClusters: Map<string, ScreenPoint> | null = null;
    for (const cluster of clusters) {
      if (!clusterHasLinkedPin(cluster)) continue;
      const clusterEl = clusterRecords.get(cluster.id)?.el;
      if (!clusterEl) continue;
      const covered = clusterEl.classList.contains("maplibregl-marker-covered");
      const hasPoint = clusterPoints.has(cluster.id);
      if (covered && hasPoint) {
        if (!nextClusters) nextClusters = new Map(clusterPoints);
        nextClusters.delete(cluster.id);
      } else if (!covered && !hasPoint) {
        const coords = { lat: cluster.lat, lng: cluster.lng };
        if (centerCoords && isGlobePointOccluded(centerCoords, coords)) {
          continue;
        }
        const projected = instance.project([cluster.lng, cluster.lat]);
        if (
          projected &&
          Number.isFinite(projected.x) &&
          Number.isFinite(projected.y)
        ) {
          if (!nextClusters) nextClusters = new Map(clusterPoints);
          nextClusters.set(cluster.id, { x: projected.x, y: projected.y });
        }
      }
    }
    if (nextClusters) {
      clusterPoints = nextClusters;
    }
  }

  function scheduleGlobeCoverCheck(): void {
    if (mapProjection !== "globe" || globeCoverCheckPending) return;
    globeCoverCheckPending = true;
    queueMicrotask(syncGlobeCoveredPoints);
  }

  function syncViewNow(
    instance: MapLibreMap,
    forceCull: boolean,
    skipGlobeCoverSchedule = false,
  ): void {
    if (destroyed || surfaceHidden) return;
    const cameraKey = readCameraKey(instance);
    if (cameraKey !== null) {
      if (forceCull) {
        if (cameraKey === lastForcedCullCameraKey) return;
        lastForcedCullCameraKey = cameraKey;
        lastSyncedCameraKey = cameraKey;
      } else {
        if (cameraKey === lastSyncedCameraKey) return;
        lastSyncedCameraKey = cameraKey;
        lastForcedCullCameraKey = "";
      }
    }
    if (pendingStepZoom === null) {
      const nextZoom = instance.getZoom();
      if (nextZoom !== liveZoom) liveZoom = nextZoom;
    }
    const nextBearing = instance.getBearing?.() ?? 0;
    if (nextBearing !== liveBearing) liveBearing = nextBearing;
    const nextPitch = instance.getPitch?.() ?? 0;
    if (nextPitch !== livePitch) livePitch = nextPitch;
    const { updated: lodUpdated, projectedPins } = reconcileMarkers(forceCull);
    const panStatus =
      !forceCull && cameraInteracting && !lodUpdated
        ? tryUpdatePurePanOffset(instance)
        : "ineligible";
    if (panStatus === "applied") {
      if (!skipGlobeCoverSchedule) {
        scheduleGlobeCoverCheck();
      }
      return;
    }
    if (
      !forceCull &&
      cameraInteracting &&
      !lodUpdated &&
      (panStatus === "rebase" ||
        linkPanOffset.x !== 0 ||
        linkPanOffset.y !== 0)
    ) {
      linkMountEpoch += 1;
    }
    syncProjectedPoints(projectedPins);
    if (!skipGlobeCoverSchedule) {
      scheduleGlobeCoverCheck();
    }
  }

  function handleDisplayChange(patch: Partial<MapDisplayConfig>): void {
    entered = true;
    if (isWritable && ondisplaychange) {
      ondisplaychange(patch);
    } else {
      localDisplayOverride = { ...localDisplayOverride, ...patch };
    }
  }

  function handleDisplayReset(): void {
    entered = true;
    if (isWritable && ondisplaychange) {
      ondisplaychange({ ...DEFAULT_MAP_DISPLAY });
    } else {
      localDisplayOverride = {};
    }
  }

  function resetNorthAndTilt(): void {
    entered = true;
    const instance = mapInstance;
    if (!instance) return;
    userControlledViewport = true;
    collapseAttributionOnInteraction?.();
    if (!prefersReducedMotion() && typeof instance.easeTo === "function") {
      instance.easeTo({ bearing: 0, pitch: 0, duration: 220 });
    } else {
      instance.jumpTo?.({ bearing: 0, pitch: 0 });
      rememberViewport(instance);
    }
    liveBearing = 0;
    livePitch = 0;
    keepFocusInsideCard();
  }

  function findFirstSymbolLayerId(instance: MapLibreMap): string | undefined {
    const layers = instance.getStyle?.()?.layers ?? [];
    for (const layer of layers) {
      if (layer.type === "symbol") return layer.id;
    }
    return undefined;
  }

  function findVectorBuildingSource(instance: MapLibreMap): string | null {
    const style = instance.getStyle?.();
    const layers = style?.layers ?? [];
    for (const layer of layers) {
      const sourceLayer = (layer as { "source-layer"?: string })[
        "source-layer"
      ];
      const source = (layer as { source?: string }).source;
      if (sourceLayer === "building" && typeof source === "string") {
        return source;
      }
    }
    const sources = style?.sources ?? {};
    if ("openmaptiles" in sources) return "openmaptiles";
    return null;
  }

  function applyStyleDecorations(
    instance: MapLibreMap,
    cfg: MapDisplayConfig,
    styleMeta: ResolvedMapStyle,
  ): void {
    try {
      instance.setProjection?.({ type: cfg.projection });
    } catch {}

    try {
      if (cfg.projection === "globe") {
        instance.setSky?.({
          "atmosphere-blend": [
            "interpolate",
            ["linear"],
            ["zoom"],
            0,
            0.85,
            5,
            0.35,
            7,
            0,
          ],
        });
      } else {
        instance.setSky?.(undefined as never);
      }
    } catch {}

    const layers = instance.getStyle?.()?.layers ?? [];
    if (cfg.basemap === "satellite") {
      if (instance.getLayer?.(SATELLITE_LABELS_LAYER_ID)) {
        instance.setLayoutProperty?.(
          SATELLITE_LABELS_LAYER_ID,
          "visibility",
          cfg.labels ? "visible" : "none",
        );
      }
    } else if (!styleMeta.isRaster) {
      const visibility = cfg.labels ? "visible" : "none";
      for (const layer of layers) {
        if (layer.type === "symbol") {
          instance.setLayoutProperty?.(layer.id, "visibility", visibility);
        }
      }
    }
    if (!styleMeta.isRaster) {
      let hasExtrusionLayer = false;
      for (const layer of layers) {
        if (layer.type === "fill-extrusion") {
          hasExtrusionLayer = true;
          instance.setLayoutProperty?.(
            layer.id,
            "visibility",
            cfg.buildings3d ? "visible" : "none",
          );
        }
      }
      if (
        cfg.buildings3d &&
        !hasExtrusionLayer &&
        !instance.getLayer?.(BUILDINGS_3D_LAYER_ID)
      ) {
        const buildingSource = findVectorBuildingSource(instance);
        if (buildingSource && typeof instance.addLayer === "function") {
          try {
            instance.addLayer(
              {
                id: BUILDINGS_3D_LAYER_ID,
                source: buildingSource,
                "source-layer": "building",
                type: "fill-extrusion",
                minzoom: 14,
                paint: {
                  "fill-extrusion-color": styleMeta.isDark
                    ? "#434b5c"
                    : "#d6d9e0",
                  "fill-extrusion-height": [
                    "coalesce",
                    ["get", "render_height"],
                    10,
                  ],
                  "fill-extrusion-base": [
                    "coalesce",
                    ["get", "render_min_height"],
                    0,
                  ],
                  "fill-extrusion-opacity": 0.72,
                },
              },
              findFirstSymbolLayerId(instance),
            );
          } catch {}
        }
      }
    }
    if (cfg.terrain) {
      try {
        if (
          !instance.getSource?.(TERRARIUM_DEM_SOURCE_ID) &&
          typeof instance.addSource === "function"
        ) {
          instance.addSource(TERRARIUM_DEM_SOURCE_ID, {
            type: "raster-dem",
            tiles: [TERRARIUM_DEM_TILE_URL],
            tileSize: 256,
            maxzoom: 15,
            encoding: "terrarium",
            attribution: TERRARIUM_ATTRIBUTION,
          });
        }
        if (
          !instance.getLayer?.(TERRARIUM_HILLSHADE_LAYER_ID) &&
          typeof instance.addLayer === "function"
        ) {
          const beforeLayerId =
            findFirstSymbolLayerId(instance) ??
            (instance.getLayer?.(SATELLITE_LABELS_LAYER_ID)
              ? SATELLITE_LABELS_LAYER_ID
              : undefined);
          instance.addLayer(
            {
              id: TERRARIUM_HILLSHADE_LAYER_ID,
              type: "hillshade",
              source: TERRARIUM_DEM_SOURCE_ID,
              paint: {
                "hillshade-exaggeration": styleMeta.isRaster ? 0.25 : 0.35,
              },
            },
            beforeLayerId,
          );
        }
        instance.setTerrain?.({
          source: TERRARIUM_DEM_SOURCE_ID,
          exaggeration: 1.25,
        });
      } catch {}
    } else {
      try {
        if (instance.getTerrain?.()) {
          instance.setTerrain?.(null);
        }
        if (instance.getLayer?.(TERRARIUM_HILLSHADE_LAYER_ID)) {
          instance.removeLayer?.(TERRARIUM_HILLSHADE_LAYER_ID);
        }
        if (instance.getSource?.(TERRARIUM_DEM_SOURCE_ID)) {
          instance.removeSource?.(TERRARIUM_DEM_SOURCE_ID);
        }
      } catch {}
    }
  }
  function clearRememberViewportTimer(): void {
    if (rememberViewportTimer !== null) {
      clearTimeout(rememberViewportTimer);
      rememberViewportTimer = null;
    }
  }

  function clearWheelSettleTimer(): void {
    if (wheelSettleTimer !== null) {
      clearTimeout(wheelSettleTimer);
      wheelSettleTimer = null;
    }
  }

  function clearInteractionIdleTimer(): void {
    if (interactionIdleTimer !== null) {
      clearTimeout(interactionIdleTimer);
      interactionIdleTimer = null;
    }
  }

  function refreshInteractionIdleTimer(instance: MapLibreMap): void {
    clearInteractionIdleTimer();
    interactionIdleTimer = setTimeout(() => {
      interactionIdleTimer = null;
      if (destroyed || mapInstance !== instance) return;
      if (handlingWheelZoom || wheelSettleTimer !== null) return;
      endCameraInteraction(instance);
    }, INTERACTION_IDLE_MS);
  }

  function beginCameraInteraction(instance: MapLibreMap): void {
    clearWheelSettleTimer();
    if (hoveredPinId !== null) {
      markerRecords.get(hoveredPinId)?.el.classList.remove("is-hovered");
      hoveredPinId = null;
      hoverPromotedPinId = null;
    }
    if (!cameraInteracting) {
      cameraInteracting = true;
      lastInteractiveCullMs =
        typeof performance !== "undefined" ? performance.now() : Date.now();
    }
    refreshInteractionIdleTimer(instance);
  }

  function endCameraInteraction(instance: MapLibreMap): void {
    clearWheelSettleTimer();
    clearInteractionIdleTimer();
    interactiveMoveSyncPending = false;
    const wasInteracting = cameraInteracting;
    cameraInteracting = false;
    panAnchor = null;
    if (linkPanOffset.x !== 0 || linkPanOffset.y !== 0) {
      linkPanOffset = ZERO_PAN_OFFSET;
    }
    if (!destroyed && mapInstance === instance && !surfaceHidden) {
      if (wasInteracting) {
        lastForcedCullCameraKey = "";
      }
      syncViewNow(instance, true);
    }
  }

  function rememberViewport(instance: MapLibreMap | null): void {
    clearRememberViewportTimer();
    if (!instance || syncingCamera || !userControlledViewport) return;
    const center = instance.getCenter?.();
    const zoom = instance.getZoom?.();
    if (
      !center ||
      typeof center.lng !== "number" ||
      typeof center.lat !== "number" ||
      typeof zoom !== "number"
    ) {
      return;
    }
    const bearing = instance.getBearing?.() ?? 0;
    const pitch = instance.getPitch?.() ?? 0;
    const key = `${sectionId}|${center.lng.toFixed(6)}|${center.lat.toFixed(6)}|${zoom.toFixed(2)}|${bearing.toFixed(1)}|${pitch.toFixed(1)}`;
    if (key === lastRememberedViewportKey) return;
    lastRememberedViewportKey = key;
    writeRememberedMapViewport(sectionId, {
      lng: center.lng,
      lat: center.lat,
      zoom,
      bearing,
      pitch,
    });
  }

  function scheduleRememberViewport(instance: MapLibreMap | null): void {
    if (!instance || syncingCamera || !userControlledViewport) return;
    clearRememberViewportTimer();
    rememberViewportTimer = setTimeout(() => {
      rememberViewportTimer = null;
      if (!destroyed && mapInstance === instance) {
        rememberViewport(instance);
      }
    }, VIEWPORT_REMEMBER_DEBOUNCE_MS);
  }

  function fitToChildren(animate: boolean, forceDefaultEmpty = false): void {
    const instance = mapInstance;
    if (!instance) return;
    const fit = viewportFit;
    const remembered =
      fit.kind === "empty" && !forceDefaultEmpty
        ? readRememberedMapViewport(sectionId)
        : null;
    const duration = animate && !prefersReducedMotion() ? 260 : 0;
    activeStepToken += 1;
    pendingStepZoom = null;
    syncingCamera = true;
    try {
      if (fit.kind === "bounds" && typeof instance.fitBounds === "function") {
        instance.fitBounds(fit.bounds, {
          padding: fitPadding(),
          maxZoom: fit.maxZoom,
          duration,
        });
      } else {
        const center: [number, number] =
          fit.kind === "bounds"
            ? [
                (fit.bounds[0][0] + fit.bounds[1][0]) / 2,
                (fit.bounds[0][1] + fit.bounds[1][1]) / 2,
              ]
            : remembered
              ? [remembered.lng, remembered.lat]
              : fit.center;
        const zoom =
          fit.kind === "bounds"
            ? DEFAULT_MAP_ZOOM
            : remembered
              ? remembered.zoom
              : fit.zoom;
        const bearing =
          remembered && effectiveDisplay.tilt3d
            ? (remembered.bearing ?? 0)
            : 0;
        const pitch =
          remembered && effectiveDisplay.tilt3d
            ? (remembered.pitch ?? 45)
            : 0;
        if (duration > 0 && typeof instance.easeTo === "function") {
          instance.easeTo({
            center,
            zoom,
            bearing,
            pitch,
            duration,
          });
        } else {
          instance.jumpTo({
            center,
            zoom,
            bearing,
            pitch,
          });
        }
      }
      liveZoom = instance.getZoom();
      lastFittedSignature = computeBoundsSignature(resolvedPins);
    } finally {
      syncingCamera = false;
    }
    reconcileAndSync(true);
  }

  function keepFocusInsideCard(): void {
    queueMicrotask(() => {
      if (destroyed || !cardEl) return;
      const active = document.activeElement;
      if (!(active instanceof Node && cardEl.contains(active))) {
        surfaceEl?.focus({ preventScroll: true });
      }
    });
  }
  function closeFloatingMenus(): void {
    contextMenu = null;
    propertiesOpen = false;
    unplacedMenuOpen = false;
    displayMenuOpen = false;
    nextPanelCollapsed = true;
  }

  function stepMapZoom(direction: 1 | -1): void {
    entered = true;
    closeFloatingMenus();
    const instance = mapInstance;
    if (!instance) return;
    userControlledViewport = true;
    collapseAttributionOnInteraction?.();
    const currentZoom = instance.getZoom();
    const baseZoom = pendingStepZoom ?? Math.round(currentZoom);
    const nextZoom = clampMapZoom(baseZoom + direction);
    if (
      pendingStepZoom === null &&
      nextZoom === Math.round(currentZoom) &&
      Math.abs(nextZoom - currentZoom) < 1e-6
    ) {
      return;
    }
    const token = ++activeStepToken;
    pendingStepZoom = nextZoom;
    liveZoom = nextZoom;
    if (!prefersReducedMotion() && typeof instance.easeTo === "function") {
      startingZoomEase = true;
      try {
        instance.easeTo(
          { zoom: nextZoom, duration: 180, easeId: "map-zoom-step" },
          { mapZoomStepToken: token },
        );
      } finally {
        startingZoomEase = false;
      }
    } else {
      instance.jumpTo({ zoom: nextZoom });
      rememberViewport(instance);
    }
    if (nextZoom === MIN_MAP_ZOOM || nextZoom === MAX_MAP_ZOOM) {
      keepFocusInsideCard();
    }
  }

  function resetMapZoom(): void {
    entered = true;
    closeFloatingMenus();
    const instance = mapInstance;
    if (!instance) return;
    userControlledViewport = true;
    collapseAttributionOnInteraction?.();
    const targetZoom = DEFAULT_MAP_ZOOM;
    if (
      pendingStepZoom === null &&
      Math.abs(instance.getZoom() - targetZoom) < 1e-6
    ) {
      return;
    }
    const token = ++activeStepToken;
    pendingStepZoom = targetZoom;
    liveZoom = targetZoom;
    if (!prefersReducedMotion() && typeof instance.easeTo === "function") {
      startingZoomEase = true;
      try {
        instance.easeTo(
          { zoom: targetZoom, duration: 180, easeId: "map-zoom-step" },
          { mapZoomStepToken: token },
        );
      } finally {
        startingZoomEase = false;
      }
    } else {
      instance.jumpTo({ zoom: targetZoom });
      rememberViewport(instance);
    }
  }

  function handleZoomControlClick(event: MouseEvent): void {
    event.stopPropagation();
    entered = true;
    keepFocusInsideCard();
  }

  function fitAllPins(): void {
    entered = true;
    closeFloatingMenus();
    collapseAttributionOnInteraction?.();
    userControlledViewport = false;
    fitToChildren(true, true);
    if (viewportFit.kind === "empty") {
      writeRememberedMapViewport(sectionId, {
        lng: viewportFit.center[0],
        lat: viewportFit.center[1],
        zoom: viewportFit.zoom,
      });
    }
  }

  function handleFitClick(event: MouseEvent): void {
    event.preventDefault();
    event.stopPropagation();
    fitAllPins();
    keepFocusInsideCard();
  }

  async function toggleExpanded(): Promise<void> {
    if (animatingExpand || (!expanded && !canRenderInteractiveMap)) return;
    const rect =
      slotEl?.getBoundingClientRect() ?? cardEl?.getBoundingClientRect();
    const moves =
      rect !== undefined &&
      cardEl !== null &&
      typeof cardEl.animate === "function" &&
      !prefersReducedMotion();
    const inPlace = {
      top: `${rect?.top ?? 0}px`,
      left: `${rect?.left ?? 0}px`,
      width: `${rect?.width ?? 0}px`,
      height: `${rect?.height ?? 0}px`,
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

    contextMenu = null;
    displayMenuOpen = false;
    nextPanelCollapsed = true;
    if (!expanded) {
      slotMinHeight = rect && rect.height > 0 ? Math.round(rect.height) : null;
      entered = true;
      expanded = true;
      await tick();
      if (destroyed) return;
      resizeMapIfNeeded(true);
      syncViewportSize();
      if (!userControlledViewport) fitToChildren(false);
      else {
        reconcileAndSync(true);
      }
      if (moves && cardEl) {
        animatingExpand = true;
        const animation = cardEl.animate([inPlace, filling], timing);
        void animation.finished
          .catch(() => undefined)
          .finally(() => {
            animatingExpand = false;
            if (!destroyed) {
              resizeMapIfNeeded(true);
              syncViewportSize();
              if (!userControlledViewport) fitToChildren(false);
              else {
                reconcileAndSync(true);
              }
            }
          });
      }
    } else {
      if (moves && cardEl) {
        animatingExpand = true;
        try {
          await cardEl.animate([filling, inPlace], timing).finished;
        } catch {}
        animatingExpand = false;
      }
      if (destroyed) return;
      expanded = false;
      slotMinHeight = null;
      await tick();
      if (destroyed) return;
      resizeMapIfNeeded(true);
      syncViewportSize();
      if (!userControlledViewport) fitToChildren(false);
      else {
        reconcileAndSync(true);
      }
    }
    expandButtonEl?.focus({ preventScroll: true });
  }

  function normalizeWheelDeltaY(event: WheelEvent): number {
    if (event.deltaMode === 1) return event.deltaY * WHEEL_LINE_HEIGHT_PX;
    if (event.deltaMode === 2) return event.deltaY * WHEEL_PAGE_HEIGHT_PX;
    return event.deltaY;
  }

  function handleCardWheel(event: WheelEvent): void {
    const command = event.ctrlKey || event.metaKey;
    if (!expanded && !command) return;
    const instance = mapInstance;
    if (!instance || !canRenderInteractiveMap) return;
    const target =
      event.target instanceof Element
        ? event.target
        : event.target instanceof Node
          ? event.target.parentElement
          : null;
    if (
      target?.closest(
        ".map-panel, .map-menu, .map-link-form, .map-unplaced-popover, .map-display-popover",
      )
    ) {
      return;
    }
    const inViewport = Boolean(
      target?.closest(".map-card-viewport") ||
        (mapContainer && target && mapContainer.contains(target)),
    );
    if (command) {
      if (!entered && !expanded && !inViewport) return;
    } else if (!inViewport) {
      return;
    }

    event.preventDefault();
    closeFloatingMenus();
    userControlledViewport = true;
    pendingStepZoom = null;
    collapseAttributionOnInteraction?.();

    const normalizedDelta = normalizeWheelDeltaY(event);
    if (!Number.isFinite(normalizedDelta) || normalizedDelta === 0) return;

    const currentZoom = instance.getZoom();
    const rawDelta = -normalizedDelta * WHEEL_ZOOM_SENSITIVITY;
    const zoomDelta = Math.max(
      -MAX_WHEEL_ZOOM_DELTA,
      Math.min(MAX_WHEEL_ZOOM_DELTA, rawDelta),
    );
    const nextZoom = Math.min(
      MAX_MAP_ZOOM,
      Math.max(MIN_MAP_ZOOM, currentZoom + zoomDelta),
    );
    if (Math.abs(nextZoom - currentZoom) < 1e-6) return;

    let around: ReturnType<MapLibreMap["unproject"]> | undefined;
    if (
      effectiveDisplay.projection !== "globe" &&
      inViewport &&
      mapContainer &&
      typeof instance.unproject === "function"
    ) {
      const rect = mapContainer.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        const x = event.clientX - rect.left;
        const y = event.clientY - rect.top;
        if (x >= 0 && x <= rect.width && y >= 0 && y <= rect.height) {
          around = instance.unproject([x, y]);
        }
      }
    }

    beginCameraInteraction(instance);
    liveZoom = nextZoom;
    handlingWheelZoom = true;
    try {
      if (typeof instance.easeTo === "function") {
        instance.easeTo({
          zoom: nextZoom,
          ...(around ? { around } : {}),
          duration: 0,
        });
      } else {
        instance.jumpTo({ zoom: nextZoom });
      }
    } finally {
      handlingWheelZoom = false;
    }
    scheduleRememberViewport(instance);
    syncViewNow(instance, false, true);
    clearWheelSettleTimer();
    wheelSettleTimer = setTimeout(() => {
      wheelSettleTimer = null;
      if (!destroyed && mapInstance === instance) {
        endCameraInteraction(instance);
      }
    }, WHEEL_SETTLE_MS);
  }

  function wheelAction(node: HTMLElement) {
    node.addEventListener("wheel", handleCardWheel, { passive: false });
    return {
      destroy: () => node.removeEventListener("wheel", handleCardWheel),
    };
  }
  let heightDrag: {
    pointerId: number;
    startY: number;
    startHeight: number;
  } | null = null;

  function startHeightDrag(event: PointerEvent): void {
    if (!isWritable || expanded || event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    const target = event.currentTarget as HTMLElement;
    target.setPointerCapture?.(event.pointerId);
    heightDrag = {
      pointerId: event.pointerId,
      startY: event.clientY,
      startHeight: shownHeight,
    };
  }

  function resizeMapIfNeeded(force = false): void {
    const instance = mapInstance;
    if (!instance || typeof instance.resize !== "function") return;
    const width = mapContainer?.clientWidth ?? 0;
    const height = mapContainer?.clientHeight ?? 0;
    if (
      !force &&
      width > 0 &&
      height > 0 &&
      width === lastResizedWidth &&
      height === lastResizedHeight
    ) {
      return;
    }
    if (width > 0 && height > 0) {
      lastResizedWidth = width;
      lastResizedHeight = height;
    }
    instance.resize();
    instance.redraw?.();
  }

  function flushHeightResize(): void {
    heightResizeFrameId = null;
    if (destroyed) return;
    resizeMapIfNeeded();
    syncViewportSize();
    reconcileAndSync(false);
  }

  function scheduleMapResize(): void {
    if (typeof requestAnimationFrame !== "function") {
      flushHeightResize();
      return;
    }
    if (heightResizeFrameId === null) {
      heightResizeFrameId = requestAnimationFrame(flushHeightResize);
    }
  }

  function flushMapResizeNow(): void {
    if (
      heightResizeFrameId !== null &&
      typeof cancelAnimationFrame === "function"
    ) {
      cancelAnimationFrame(heightResizeFrameId);
      heightResizeFrameId = null;
    }
    resizeMapIfNeeded();
    syncViewportSize();
    reconcileAndSync(true);
  }

  function moveHeightDrag(event: PointerEvent): void {
    if (!heightDrag || event.pointerId !== heightDrag.pointerId) return;
    heightDraft = clampMapHeight(
      heightDrag.startHeight + (event.clientY - heightDrag.startY),
    );
    scheduleMapResize();
  }

  function endHeightDrag(event: PointerEvent): void {
    if (!heightDrag || event.pointerId !== heightDrag.pointerId) return;
    const nextHeight = heightDraft;
    heightDrag = null;
    heightDraft = null;
    if (nextHeight !== null && nextHeight !== height) {
      onheight?.(nextHeight);
    }
    flushMapResizeNow();
  }

  function chooseTool(next: MapTool): void {
    if (!isWritable) return;
    const wasSame = tool === next;
    entered = true;
    tool = next;
    recentlyDraggedPinId = null;
    linkStartPinId = null;
    pointerScreenPos = null;
    contextMenu = null;
    unplacedMenuOpen = false;
    if (next === "pin" || next === "link") {
      selectedIds = [];
      propertiesOpen = false;
      nextPanelCollapsed = wasSame ? !nextPanelCollapsed : true;
    } else {
      nextPanelCollapsed = true;
    }
  }

  function startLinkFromPin(pinId: MapObjectId): void {
    if (!isWritable) return;
    entered = true;
    tool = "link";
    linkStartPinId = pinId;
    selectedIds = [pinId];
    propertiesOpen = false;
    nextPanelCollapsed = true;
    contextMenu = null;
    unplacedMenuOpen = false;
    announce("Click another pin to create a link.");
  }
  function panPinIntoInspectorView(pin: MapPinObject): void {
    const instance = mapInstance;
    const card = cardEl;
    if (
      !instance ||
      !card ||
      !pin.coordinates ||
      typeof instance.project !== "function" ||
      typeof instance.panBy !== "function"
    ) {
      return;
    }
    const cardRect = card.getBoundingClientRect();
    if (cardRect.width <= 0 || cardRect.height <= 0) return;
    const pt = instance.project([pin.coordinates.lng, pin.coordinates.lat]);
    if (!pt || !Number.isFinite(pt.x) || !Number.isFinite(pt.y)) return;

    const panelNeed = 260 + 28;
    const topSafe = isWritable ? 76 : 44;
    const bottomSafe = 68;
    const minPinX = 44;
    const maxPinX = Math.max(minPinX, cardRect.width - 44);
    const minPinY = Math.min(topSafe, cardRect.height / 2);
    const maxPinY = Math.max(minPinY, cardRect.height - bottomSafe);

    let targetX = Math.max(minPinX, Math.min(maxPinX, pt.x));
    const pinScreenX = cardRect.left + targetX;
    const rightRoom = window.innerWidth - 8 - pinScreenX;
    const leftRoom = pinScreenX - 8;
    if (rightRoom < panelNeed && leftRoom < panelNeed) {
      const preferRightX = window.innerWidth - 8 - panelNeed - cardRect.left;
      if (preferRightX >= minPinX && preferRightX <= maxPinX) {
        targetX = preferRightX;
      } else {
        const preferLeftX = 8 + panelNeed - cardRect.left;
        if (preferLeftX >= minPinX && preferLeftX <= maxPinX) {
          targetX = preferLeftX;
        }
      }
    }

    const targetY = Math.max(minPinY, Math.min(maxPinY, pt.y));
    const dx = Math.round(pt.x - targetX);
    const dy = Math.round(pt.y - targetY);
    if (Math.abs(dx) <= 4 && Math.abs(dy) <= 4) return;
    instance.panBy([dx, dy], {
      duration: prefersReducedMotion() ? 0 : 220,
    });
  }

  function handlePinClick(pin: MapPinObject, additive: boolean): void {
    if (recentlyDraggedPinId === pin.id) return;
    entered = true;
    keepFocusInsideCard();
    contextMenu = null;
    unplacedMenuOpen = false;
    nextPanelCollapsed = true;
    collapseAttributionOnInteraction?.();

    if (isWritable && tool === "link") {
      if (!linkStartPinId) {
        linkStartPinId = pin.id;
        selectedIds = [pin.id];
        announce("Click another pin to connect.");
        return;
      }
      if (linkStartPinId === pin.id) {
        linkStartPinId = null;
        pointerScreenPos = null;
        return;
      }
      const start = linkStartPinId;
      linkStartPinId = null;
      pointerScreenPos = null;
      tool = "select";
      if (!pinsById.has(start)) return;
      void oncreatelink?.({
        start,
        end: pin.id,
        color: activeStyle.linkColor,
        stroke_style: activeStyle.linkStrokeStyle,
        arrow: activeStyle.linkArrow,
      }).then((createdId) => {
        if (createdId && !destroyed) {
          selectedIds = [createdId];
          propertiesOpen = true;
          announce("Pins linked.");
        }
      });
      return;
    }

    if (additive) {
      selectedIds = selectedIds.includes(pin.id)
        ? selectedIds.filter((id) => id !== pin.id)
        : [...selectedIds, pin.id];
      propertiesOpen = selectedIds.length > 0;
      return;
    }
    selectedIds = [pin.id];
    propertiesOpen = true;
    panPinIntoInspectorView(pin);
  }

  function handleSelectLink(id: MapObjectId, additive: boolean): void {
    entered = true;
    contextMenu = null;
    unplacedMenuOpen = false;
    nextPanelCollapsed = true;
    linkStartPinId = null;
    if (additive) {
      selectedIds = selectedIds.includes(id)
        ? selectedIds.filter((entry) => entry !== id)
        : [...selectedIds, id];
      propertiesOpen = selectedIds.length > 0;
      surfaceEl?.focus({ preventScroll: true });
      return;
    }
    selectedIds = [id];
    propertiesOpen = true;
    surfaceEl?.focus({ preventScroll: true });
  }

  function closeContextMenu(restoreFocus = false): void {
    contextMenu = null;
    if (restoreFocus) {
      surfaceEl?.focus({ preventScroll: true });
    }
  }

  function openContextMenuAt(id: MapObjectId, event: MouseEvent): void {
    if (!isWritable || !viewportEl) return;
    entered = true;
    if (!selectedIds.includes(id)) {
      selectedIds = [id];
    }
    propertiesOpen = false;
    nextPanelCollapsed = true;
    unplacedMenuOpen = false;
    const rect = viewportEl.getBoundingClientRect();
    const x = Math.max(
      8,
      Math.min(event.clientX - rect.left, Math.max(8, rect.width - 208)),
    );
    const y = Math.max(
      8,
      Math.min(event.clientY - rect.top, Math.max(8, rect.height - 40)),
    );
    contextMenu = { x, y };
    void tick().then(() => popoverRef?.focusMenu());
  }

  function linkAnchor(property: MapLinkableProperty): string {
    return `[data-map="${CSS.escape(sectionId)}"] [data-map-link="${property}"]`;
  }

  function addFromPage(): void {
    if (!isWritable || !onlink) return;
    entered = true;
    contextMenu = null;
    displayMenuOpen = false;
    nextPanelCollapsed = true;
    unplacedMenuOpen = false;
    const anchor = `[data-map="${CSS.escape(sectionId)}"] [data-map-add-page]`;
    onlink(null, "coordinates", anchor);
  }

  function handleLinkedSourceOpen(docId: DocumentId, property: string): void {
    if (!openDocumentReference) return;
    if (expanded) {
      expanded = false;
      slotMinHeight = null;
    }
    openDocumentReference(docId, null, property);
  }

  function legacyCopyText(text: string): boolean {
    if (typeof document.execCommand !== "function") return false;
    const previousFocus =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    const field = document.createElement("textarea");
    field.value = text;
    field.setAttribute("readonly", "");
    field.style.cssText = "position:fixed;inset-block-start:0;opacity:0";
    document.body.append(field);
    field.select();
    try {
      return document.execCommand("copy");
    } catch {
      return false;
    } finally {
      field.remove();
      previousFocus?.focus({ preventScroll: true });
    }
  }

  async function writeClipboardText(text: string): Promise<boolean> {
    if (
      typeof navigator !== "undefined" &&
      typeof navigator.clipboard?.writeText === "function"
    ) {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch {
        return legacyCopyText(text);
      }
    }
    return legacyCopyText(text);
  }

  async function copyPinCoordinates(pin: MapPinObject): Promise<void> {
    if (!pin.coordinates) return;
    const text = formatDecimalCoordinates(
      pin.coordinates.lat,
      pin.coordinates.lng,
    );
    const ok = await writeClipboardText(text);
    announce(ok ? "Coordinates copied" : "Copy failed");
  }

  function handleDuplicateSelected(): void {
    if (!isWritable || selectedIds.length === 0 || !onduplicate) return;
    void onduplicate([...selectedIds]).then((created) => {
      if (created.length > 0 && !destroyed) {
        selectedIds = created;
      }
    });
  }

  let lastPastedPayload: string | null = null;
  let pasteCascade = 0;

  async function pasteCopiedObjects(
    payload: MapObjectsClipboardPayload,
    options: {
      center: MapCoordinates | null;
      viewportBounds: MapViewportBounds | null;
      step: number;
    },
  ): Promise<void> {
    if (!onpasteobjects) return;
    const created = await onpasteobjects(payload, options);
    if (!destroyed && created.length > 0) {
      selectedIds = created;
      entered = true;
      tool = "select";
      contextMenu = null;
      surfaceEl?.focus({ preventScroll: true });
      announce(
        created.length === 1
          ? "Pasted 1 map item"
          : `Pasted ${created.length} map items`,
      );
    }
  }

  function hasMapTextSelection(host: Element): boolean {
    const selectedRange = window.getSelection();
    return Boolean(
      selectedRange &&
        !selectedRange.isCollapsed &&
        selectedRange.anchorNode &&
        host.contains(selectedRange.anchorNode),
    );
  }

  function currentMapViewportPlacement(): {
    center: MapCoordinates | null;
    viewportBounds: MapViewportBounds | null;
  } {
    const instance = mapInstance;
    if (!mapReady || !instance) {
      return { center: null, viewportBounds: null };
    }
    let center: MapCoordinates | null = null;
    let viewportBounds: MapViewportBounds | null = null;
    try {
      const c = instance.getCenter();
      if (
        c &&
        Number.isFinite(c.lat) &&
        Number.isFinite(c.lng) &&
        isValidLat(c.lat) &&
        isValidLng(c.lng)
      ) {
        center = {
          lat: roundCoordinate(clampLat(c.lat)),
          lng: roundCoordinate(wrapLng(c.lng)),
        };
      }
    } catch {}
    try {
      const b = instance.getBounds();
      if (b) {
        const west = b.getWest();
        const south = b.getSouth();
        const east = b.getEast();
        const north = b.getNorth();
        if (
          Number.isFinite(west) &&
          Number.isFinite(south) &&
          Number.isFinite(east) &&
          Number.isFinite(north)
        ) {
          viewportBounds = {
            west: wrapLng(west),
            south: clampLat(south),
            east: wrapLng(east),
            north: clampLat(north),
          };
        }
      }
    } catch {}
    return { center, viewportBounds };
  }

  $effect(() => {
    const host = cardEl;
    if (!host) return;
    return registerClipboardOwner(host, {
      order: "target",
      copy: ({ target, cut, data }) => {
        if (
          !host.contains(target) ||
          isEditableTarget(target) ||
          hasMapTextSelection(host) ||
          !oncopyobjects ||
          selectedIds.length === 0
        ) {
          return false;
        }
        if (cut && !isWritable) return false;
        const copied = oncopyobjects([...selectedIds]);
        if (!copied) return false;
        data.setData(MAP_CLIPBOARD_MIME, copied.payload);
        if (copied.plain !== "") data.setData("text/plain", copied.plain);
        lastMapClipboard = copied;
        lastPastedPayload = null;
        pasteCascade = 0;
        if (cut) {
          handleRemoveSelected();
          announce("Cut selection");
        } else {
          announce("Copied selection");
        }
        return true;
      },
      paste: ({ target, data }) => {
        if (
          !host.contains(target) ||
          isEditableTarget(target) ||
          !isWritable ||
          !onpasteobjects
        ) {
          return false;
        }
        const rawPlain = data.getData("text/plain") ?? "";
        const rawHtml = data.getData("text/html") ?? "";
        const directMap = data.getData(MAP_CLIPBOARD_MIME);
        const hasOtherPlanrs = data.types.some((type) =>
          type.startsWith("application/x-planrs-"),
        );
        const htmlMatchesPlain =
          rawHtml === "" ||
          (
            new DOMParser().parseFromString(rawHtml, "text/html").body
              .textContent ?? ""
          ).trim() === rawPlain.trim();
        const fallbackMap =
          !directMap &&
          !hasOtherPlanrs &&
          htmlMatchesPlain &&
          lastMapClipboard !== null &&
          rawPlain === lastMapClipboard.plain
            ? lastMapClipboard.payload
            : "";
        const rawMap = directMap || fallbackMap;
        if (!rawMap) return false;
        const parsed = parseMapObjectsClipboard(rawMap);
        if (!parsed) return false;
        const step = rawMap === lastPastedPayload ? pasteCascade + 1 : 1;
        lastPastedPayload = rawMap;
        pasteCascade = step;
        const { center, viewportBounds } = currentMapViewportPlacement();
        void pasteCopiedObjects(parsed, { center, viewportBounds, step });
        return true;
      },
    });
  });

  function handleRemoveSelected(): void {
    if (!isWritable || selectedIds.length === 0 || !onremove) return;
    const toRemove = [...selectedIds];
    selectedIds = [];
    propertiesOpen = false;
    contextMenu = null;
    onremove(toRemove);
    keepFocusInsideCard();
    void tick().then(() => {
      if (!destroyed) surfaceEl?.focus({ preventScroll: true });
    });
  }

  function handleMapChange(
    changes: MapChange[],
    options?: { fit?: boolean },
  ): void {
    onchange?.(changes);
    if (options?.fit) {
      userControlledViewport = false;
      void tick().then(() => {
        if (!destroyed && mapReady) fitToChildren(true);
      });
    }
  }

  function flushViewportPointerMove(): void {
    pointerMoveFrameId = null;
    const sample = pendingPointerClient;
    pendingPointerClient = null;
    if (destroyed || !sample || !linkStartPinId || !viewportEl) return;
    const rect = viewportEl.getBoundingClientRect();
    pointerScreenPos = {
      x: sample.x - rect.left,
      y: sample.y - rect.top,
    };
  }

  function handleViewportPointerMove(event: PointerEvent): void {
    if (!linkStartPinId || !viewportEl) return;
    pendingPointerClient = { x: event.clientX, y: event.clientY };
    if (typeof requestAnimationFrame !== "function") {
      flushViewportPointerMove();
      return;
    }
    if (pointerMoveFrameId === null) {
      pointerMoveFrameId = requestAnimationFrame(flushViewportPointerMove);
    }
  }

  function isEditableTarget(target: EventTarget | null): boolean {
    if (!(target instanceof Element)) return false;
    const editable = target.closest(
      'input, textarea, select, [contenteditable], [role="dialog"]',
    );
    if (!editable) return false;
    if (cardEl && !cardEl.contains(editable)) return false;
    if (
      editable.hasAttribute("contenteditable") &&
      editable.getAttribute("contenteditable") === "false"
    ) {
      return false;
    }
    return true;
  }

  function hasOpenDismissibleOverlay(): boolean {
    if (typeof document === "undefined") return false;
    try {
      return Boolean(
        document.querySelector(
          'dialog:modal, [popover]:not([popover="manual" i]):popover-open, [data-floating-menu-root]:popover-open, .emoji-picker-popover, .map-link-form',
        ),
      );
    } catch {
      return Boolean(
        document.querySelector(
          "dialog:modal, .emoji-picker-popover, .map-link-form",
        ),
      );
    }
  }
  function handleSurfaceKeydown(event: KeyboardEvent): void {
    if (event.isComposing || event.keyCode === 229) return;
    if (isEditableTarget(event.target)) return;
    if (hasOpenDismissibleOverlay()) return;

    if (!entered && !expanded) {
      if (
        event.key === "Enter" &&
        !event.altKey &&
        !event.ctrlKey &&
        !event.metaKey
      ) {
        event.preventDefault();
        event.stopPropagation();
        entered = true;
        surfaceEl?.focus({ preventScroll: true });
        return;
      }
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) {
        return;
      }
      if (event.key === "ArrowLeft") {
        event.preventDefault();
        event.stopPropagation();
        onexit?.(-1, true);
        return;
      }
      if (event.key === "ArrowRight") {
        event.preventDefault();
        event.stopPropagation();
        onblockend?.();
        return;
      }
      if (event.key === "ArrowUp" || event.key === "ArrowDown") {
        if (
          onexit?.(event.key === "ArrowUp" ? -1 : 1) === false &&
          (event.key === "ArrowUp" || onblockend?.() !== true)
        ) {
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      return;
    }

    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (linkStartPinId) {
        linkStartPinId = null;
        pointerScreenPos = null;
        return;
      }
      if (contextMenu) {
        contextMenu = null;
        surfaceEl?.focus({ preventScroll: true });
        return;
      }
      if (unplacedMenuOpen) {
        unplacedMenuOpen = false;
        surfaceEl?.focus({ preventScroll: true });
        return;
      }
      if (propertiesOpen) {
        propertiesOpen = false;
        surfaceEl?.focus({ preventScroll: true });
        return;
      }
      if ((tool === "pin" || tool === "link") && !nextPanelCollapsed) {
        nextPanelCollapsed = true;
        surfaceEl?.focus({ preventScroll: true });
        return;
      }
      if (tool !== "select") {
        tool = "select";
        surfaceEl?.focus({ preventScroll: true });
        return;
      }
      if (selectedIds.length > 0) {
        selectedIds = [];
        surfaceEl?.focus({ preventScroll: true });
        return;
      }
      if (expanded) {
        void toggleExpanded();
        return;
      }
      entered = false;
      surfaceEl?.focus({ preventScroll: true });
      return;
    }
    if (
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey &&
      (event.key === "ArrowUp" ||
        event.key === "ArrowDown" ||
        event.key === "ArrowLeft" ||
        event.key === "ArrowRight")
    ) {
      event.preventDefault();
      event.stopPropagation();
      const instance = mapInstance;
      if (instance && typeof instance.panBy === "function") {
        const step = event.shiftKey ? 240 : 80;
        const dx =
          event.key === "ArrowLeft"
            ? -step
            : event.key === "ArrowRight"
              ? step
              : 0;
        const dy =
          event.key === "ArrowUp"
            ? -step
            : event.key === "ArrowDown"
              ? step
              : 0;
        closeFloatingMenus();
        userControlledViewport = true;
        instance.panBy([dx, dy], {
          duration: prefersReducedMotion() ? 0 : 120,
        });
        scheduleRememberViewport(instance);
      }
      return;
    }

    const mod = event.ctrlKey || event.metaKey;
    if (mod && event.key.toLowerCase() === "a") {
      event.preventDefault();
      event.stopPropagation();
      selectedIds = objects.map((object) => object.id);
      propertiesOpen = selectedIds.length > 0;
      return;
    }
    if (!mod && !event.altKey && event.key.toLowerCase() === "f") {
      event.preventDefault();
      event.stopPropagation();
      fitAllPins();
      return;
    }
    if (!mod && !event.altKey && event.key.toLowerCase() === "m") {
      event.preventDefault();
      event.stopPropagation();
      entered = true;
      contextMenu = null;
      unplacedMenuOpen = false;
      nextPanelCollapsed = true;
      displayMenuOpen = !displayMenuOpen;
      return;
    }
    if (!isWritable) return;

    if (mod && event.key.toLowerCase() === "d" && selectedIds.length > 0) {
      event.preventDefault();
      event.stopPropagation();
      handleDuplicateSelected();
      return;
    }
    if (
      (event.key === "Delete" || event.key === "Backspace") &&
      selectedIds.length > 0
    ) {
      event.preventDefault();
      event.stopPropagation();
      handleRemoveSelected();
      return;
    }
    if (mod || event.altKey) return;

    const lower = event.key.toLowerCase();
    if (lower === "v" || event.key === "1") {
      event.preventDefault();
      chooseTool("select");
    } else if (lower === "p" || event.key === "2") {
      event.preventDefault();
      chooseTool("pin");
    } else if (lower === "l" || event.key === "3") {
      event.preventDefault();
      chooseTool("link");
    } else if (event.key === "4") {
      event.preventDefault();
      addFromPage();
    }
  }
  function handleCardKeydown(event: KeyboardEvent): void {
    if (event.defaultPrevented) return;
    if (
      event.target instanceof Element &&
      event.target.closest(
        ".block-resize-handle, .map-height-handle, .block-layout-gear, .block-layout-menu",
      ) !== null
    ) {
      return;
    }
    if (event.isComposing || event.keyCode === 229) return;
    if (isEditableTarget(event.target)) return;
    if (hasOpenDismissibleOverlay()) return;
    if (surfaceEl && event.target === surfaceEl) return;
    if (event.key === "Escape") {
      handleSurfaceKeydown(event);
      return;
    }
    if (!entered && !expanded) return;
    if (
      event.target instanceof Element &&
      event.target.closest('[role="menu"]') !== null
    ) {
      return;
    }
    if (
      event.key === "ArrowUp" ||
      event.key === "ArrowDown" ||
      event.key === "ArrowLeft" ||
      event.key === "ArrowRight"
    ) {
      return;
    }
    handleSurfaceKeydown(event);
  }

  let pointerInsideCard = false;
  let pointerInsideTimer: ReturnType<typeof setTimeout> | null = null;
  let focusOutTimer: ReturnType<typeof setTimeout> | null = null;
  let lastFocusedInside: HTMLElement | null = null;

  function clearPointerInsideCard(): void {
    pointerInsideCard = false;
    if (pointerInsideTimer !== null) {
      clearTimeout(pointerInsideTimer);
      pointerInsideTimer = null;
    }
    if (typeof window !== "undefined") {
      window.removeEventListener(
        "pointerup",
        scheduleClearPointerInsideCard,
        true,
      );
      window.removeEventListener(
        "pointercancel",
        scheduleClearPointerInsideCard,
        true,
      );
    }
  }

  function scheduleClearPointerInsideCard(): void {
    if (typeof window !== "undefined") {
      window.removeEventListener(
        "pointerup",
        scheduleClearPointerInsideCard,
        true,
      );
      window.removeEventListener(
        "pointercancel",
        scheduleClearPointerInsideCard,
        true,
      );
    }
    if (pointerInsideTimer !== null) clearTimeout(pointerInsideTimer);
    pointerInsideTimer = setTimeout(clearPointerInsideCard, 0);
  }

  function markPointerInsideCard(): void {
    pointerInsideCard = true;
    if (pointerInsideTimer !== null) clearTimeout(pointerInsideTimer);
    if (typeof window !== "undefined") {
      window.addEventListener(
        "pointerup",
        scheduleClearPointerInsideCard,
        true,
      );
      window.addEventListener(
        "pointercancel",
        scheduleClearPointerInsideCard,
        true,
      );
    }
    pointerInsideTimer = setTimeout(clearPointerInsideCard, 1500);
  }

  function handleCardFocusIn(event: FocusEvent): void {
    if (event.target instanceof HTMLElement) {
      lastFocusedInside = event.target;
    }
  }

  function handleCardPointerDownCapture(event: PointerEvent): void {
    markPointerInsideCard();
    if (
      event.pointerType !== "touch" &&
      event.target instanceof Element &&
      event.target.closest(
        ".block-resize-handle, .map-height-handle, .map-layout-control",
      ) === null
    ) {
      entered = true;
    }
    if (
      event.button === 0 &&
      event.target instanceof Element &&
      event.target.closest(".map-surface") !== null &&
      event.target.closest(
        ".map-popover, .map-context-menu, .floating-menu, .popup-form, input, textarea, select",
      ) === null
    ) {
      keepFocusInsideCard();
    }
  }

  function handleCardPointerUp(event: PointerEvent): void {
    if (event.pointerType === "touch") {
      entered = true;
    }
  }

  function isOwnedPortaledOverlay(target: EventTarget | null): boolean {
    if (!popoverRef?.isEmojiPickerOpen()) return false;
    if (!(target instanceof Element)) return false;
    return (
      target.closest(".emoji-picker-portal, .emoji-picker-popover") !== null
    );
  }

  function dismissCardPopups(): void {
    if (focusOutTimer !== null) {
      clearTimeout(focusOutTimer);
      focusOutTimer = null;
    }
    nextPanelCollapsed = true;
    propertiesOpen = false;
    contextMenu = null;
    unplacedMenuOpen = false;
    displayMenuOpen = false;
    if (!expanded) {
      entered = false;
      if (tool !== "select") tool = "select";
      if (linkStartPinId !== null || pointerScreenPos !== null) {
        linkStartPinId = null;
        pointerScreenPos = null;
      }
    }
  }
  function handleCardFocusOut(event: FocusEvent): void {
    if (popoverRef?.isEmojiPickerOpen()) return;
    const next = event.relatedTarget;
    if (next instanceof Node) {
      if (cardEl?.contains(next)) return;
      if (isOwnedPortaledOverlay(next)) return;
      dismissCardPopups();
      return;
    }
    if (pointerInsideCard) return;
    const leftTarget = event.target instanceof Node ? event.target : null;
    if (focusOutTimer !== null) clearTimeout(focusOutTimer);
    focusOutTimer = setTimeout(() => {
      focusOutTimer = null;
      if (destroyed || !cardEl || pointerInsideCard) return;
      if (popoverRef?.isEmojiPickerOpen()) return;
      const active = document.activeElement;
      if (active instanceof Node && cardEl.contains(active)) return;
      if (isOwnedPortaledOverlay(active)) return;
      if (
        (leftTarget && !leftTarget.isConnected) ||
        (lastFocusedInside && !lastFocusedInside.isConnected)
      ) {
        lastFocusedInside = null;
        return;
      }
      dismissCardPopups();
    }, 0);
  }
  $effect(() => {
    const hasOpenPopup =
      (isWritable &&
        (tool === "pin" || tool === "link") &&
        !nextPanelCollapsed) ||
      propertiesOpen ||
      contextMenu !== null ||
      unplacedMenuOpen ||
      displayMenuOpen;
    if (!hasOpenPopup && (expanded || (!entered && tool === "select"))) return;
    const handleOutsidePointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (target instanceof Node && cardEl?.contains(target)) return;
      if (isOwnedPortaledOverlay(target)) {
        markPointerInsideCard();
        return;
      }
      if (popoverRef?.isEmojiPickerOpen()) {
        return;
      }
      clearPointerInsideCard();
      dismissCardPopups();
    };
    window.addEventListener("pointerdown", handleOutsidePointerDown, true);
    return () => {
      window.removeEventListener("pointerdown", handleOutsidePointerDown, true);
    };
  });
  $effect(() => {
    const remaining = selectedIds.filter((id) => objectIdSet.has(id));
    if (remaining.length !== selectedIds.length) {
      selectedIds = remaining;
      if (remaining.length === 0) {
        propertiesOpen = false;
        contextMenu = null;
      }
    }
    if (linkStartPinId && !objectIdSet.has(linkStartPinId)) {
      linkStartPinId = null;
      pointerScreenPos = null;
    }
    if (activePointerPinId && !objectIdSet.has(activePointerPinId)) {
      clearActivePointerPin();
    }
    if (focusedPinId && !objectIdSet.has(focusedPinId)) {
      focusedPinId = null;
    }
  });
  $effect(() => {
    const request = selectRequest;
    if (!request || request.key === takenSelectKey) return;
    if (!request.ids.every((id) => objectIdSet.has(id))) return;
    untrack(() => {
      takenSelectKey = request.key;
      selectedIds = [...request.ids];
      tool = "select";
      nextPanelCollapsed = true;
      contextMenu = null;
      if (request.openProperties ?? request.ids.length === 1) {
        propertiesOpen = true;
      }
      if (request.fit) {
        userControlledViewport = false;
        if (mapReady) fitToChildren(true);
      }
    });
  });
  $effect(() => {
    const node = slotEl;
    if (!node) return;
    if (typeof IntersectionObserver !== "function") {
      surfaceActive = true;
      surfaceRetained = true;
      return;
    }
    const root = scrollRoot(node);
    const activeObserver = new IntersectionObserver(
      (entries) => {
        if (destroyed) return;
        const entry = entries[entries.length - 1];
        if (!entry) return;
        surfaceActive = entry.isIntersecting;
        if (entry.isIntersecting) surfaceRetained = true;
      },
      { root, rootMargin: "250px 0px", threshold: 0 },
    );
    const retainObserver = new IntersectionObserver(
      (entries) => {
        if (destroyed) return;
        const entry = entries[entries.length - 1];
        if (!entry) return;
        surfaceRetained = entry.isIntersecting;
      },
      { root, rootMargin: "1200px 0px", threshold: 0 },
    );
    activeObserver.observe(node);
    retainObserver.observe(node);
    return () => {
      activeObserver.disconnect();
      retainObserver.disconnect();
    };
  });
  $effect(() => {
    if (surfaceOnScreen) {
      mapActivated = true;
    } else if (!surfaceRetained && !keepMapInteractive) {
      mapActivated = false;
    }
  });
  $effect(() => {
    if (!expanded) return;
    const onEscape = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.key !== "Escape") return;
      if (event.isComposing || event.keyCode === 229) return;
      if (hasOpenDismissibleOverlay()) return;
      if (isEditableTarget(event.target)) return;
      handleSurfaceKeydown(event);
    };
    document.addEventListener("keydown", onEscape);
    return () => document.removeEventListener("keydown", onEscape);
  });
  $effect(() => {
    if (!canRenderInteractiveMap && expanded) {
      expanded = false;
      slotMinHeight = null;
    }
  });
  $effect(() => {
    if (!isWritable) {
      tool = "select";
      linkStartPinId = null;
      pointerScreenPos = null;
      contextMenu = null;
      offlineAdding = false;
    }
  });
  $effect(() => {
    destroyed = false;
    return () => {
      destroyed = true;
      if (rememberViewportTimer !== null) {
        rememberViewport(mapInstance);
      }
      clearRememberViewportTimer();
      clearWheelSettleTimer();
      clearInteractionIdleTimer();
      interactiveMoveSyncPending = false;
      cameraInteracting = false;
      globeCoverCheckPending = false;
      for (const record of markerRecords.values()) {
        clearMarkerDragGuard(record);
      }
      deferredPointerCoordSync = false;
      clearPointerInsideCard();
      clearActivePointerPin();
      cancelPendingFrames();
      if (focusOutTimer !== null) {
        clearTimeout(focusOutTimer);
        focusOutTimer = null;
      }
      if (statusTimer) {
        clearTimeout(statusTimer);
        statusTimer = null;
      }
    };
  });
  $effect(() => {
    if (typeof document === "undefined" || typeof window === "undefined")
      return;
    const card = cardEl;
    darkTheme = isDarkThemeActive();
    const handleThemeChange = (): void => {
      darkTheme = isDarkThemeActive();
      themeVersion += 1;
    };
    const handleCardMutation = (): void => {
      if (!untrack(() => mapReady)) return;
      if (untrack(() => effectiveDisplay.basemap) !== "standard") return;
      handleThemeChange();
    };
    const media =
      typeof window.matchMedia === "function"
        ? window.matchMedia("(prefers-color-scheme: dark)")
        : null;
    media?.addEventListener?.("change", handleThemeChange);
    window.addEventListener("planrs:theme-change", handleThemeChange);
    const headObserver =
      typeof MutationObserver !== "undefined" && document.head
        ? new MutationObserver(handleThemeChange)
        : null;
    headObserver?.observe(document.head, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["content", "name"],
    });
    let cardObserver: MutationObserver | null = null;
    if (card && typeof MutationObserver !== "undefined") {
      cardObserver = new MutationObserver(handleCardMutation);
      cardObserver.observe(card, {
        attributes: true,
        attributeFilter: ["style", "class"],
      });
    }
    return () => {
      media?.removeEventListener?.("change", handleThemeChange);
      window.removeEventListener("planrs:theme-change", handleThemeChange);
      headObserver?.disconnect();
      cardObserver?.disconnect();
    };
  });
  function attachAttributionBehavior(
    instance: MapLibreMap,
    container: HTMLElement,
  ): { collapseOnInteraction: () => void; cleanup: () => void } {
    const attribEl = container.querySelector<HTMLDetailsElement>(
      ".maplibregl-ctrl-attrib",
    );
    const summaryEl = attribEl?.querySelector<HTMLElement>(
      ".maplibregl-ctrl-attrib-button",
    );
    if (!attribEl || !summaryEl) {
      return { collapseOnInteraction: () => {}, cleanup: () => {} };
    }

    let initialHoldActive = true;
    let pinnedOpen = false;
    let hovered = false;
    let hoverActive = false;
    let focused = false;
    let focusActive = false;
    let restoringSummaryFocus = false;
    let initialTimerStarted = false;
    let collapseTimer: ReturnType<typeof setTimeout> | null = null;
    let lastSyncedShow: boolean | null = null;

    const clearCollapseTimer = (): void => {
      if (collapseTimer !== null) {
        clearTimeout(collapseTimer);
        collapseTimer = null;
      }
    };

    const isExpanded = (): boolean =>
      initialHoldActive || pinnedOpen || hoverActive || focusActive;

    const sync = (): void => {
      const show = isExpanded();
      if (
        lastSyncedShow === show &&
        attribEl.open === show &&
        attribEl.classList.contains("maplibregl-compact-show") === show
      ) {
        return;
      }
      lastSyncedShow = show;
      attribEl.classList.add("maplibregl-compact");
      attribEl.classList.toggle("maplibregl-compact-show", show);
      attribEl.open = show;
      summaryEl.setAttribute("aria-expanded", String(show));
    };

    const startInitialTimerIfReady = (): void => {
      if (initialTimerStarted || !initialHoldActive) return;
      if (attribEl.classList.contains("maplibregl-attrib-empty")) return;
      initialTimerStarted = true;
      collapseTimer = setTimeout(() => {
        collapseTimer = null;
        initialHoldActive = false;
        sync();
      }, ATTRIBUTION_INITIAL_DISPLAY_MS);
    };

    const collapseOnInteraction = (): void => {
      if (syncingCamera) return;
      if (!initialHoldActive && !pinnedOpen && collapseTimer === null) return;
      clearCollapseTimer();
      initialHoldActive = false;
      pinnedOpen = false;
      sync();
    };

    const handlePointerEnter = (event: PointerEvent): void => {
      if (event.pointerType === "touch") return;
      hovered = true;
      hoverActive = true;
      sync();
    };

    const handlePointerLeave = (event: PointerEvent): void => {
      if (event.pointerType === "touch") return;
      hovered = false;
      hoverActive = false;
      sync();
    };

    const handleFocusIn = (): void => {
      focused = true;
      if (!restoringSummaryFocus) focusActive = true;
      sync();
    };

    const handleFocusOut = (event: FocusEvent): void => {
      const next = event.relatedTarget;
      if (next instanceof Node && attribEl.contains(next)) return;
      focused = false;
      focusActive = false;
      sync();
    };

    const handleSummaryClick = (event: MouseEvent): void => {
      event.preventDefault();
      event.stopImmediatePropagation();
      event.stopPropagation();
      const currentlyShown = isExpanded();
      clearCollapseTimer();
      if (initialHoldActive || pinnedOpen) {
        initialHoldActive = false;
        pinnedOpen = false;
        hoverActive = false;
        focusActive = false;
      } else if (!currentlyShown) {
        pinnedOpen = true;
      } else if (event.detail > 0) {
        pinnedOpen = true;
      } else {
        pinnedOpen = false;
        hoverActive = false;
        focusActive = false;
      }
      sync();
    };

    const handleEscape = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.key !== "Escape") return;
      if (event.isComposing || event.keyCode === 229) return;
      if (hasOpenDismissibleOverlay()) return;
      if (!isExpanded() || (!hovered && !focused)) return;
      event.preventDefault();
      event.stopPropagation();
      clearCollapseTimer();
      initialHoldActive = false;
      pinnedOpen = false;
      hoverActive = false;
      focusActive = false;
      const active = document.activeElement;
      const focusWasInsideInner =
        active instanceof Node &&
        attribEl.contains(active) &&
        active !== summaryEl;
      sync();
      if (focusWasInsideInner) {
        restoringSummaryFocus = true;
        try {
          summaryEl.focus({ preventScroll: true });
        } finally {
          restoringSummaryFocus = false;
        }
      }
    };

    const handleSourceOrStyleData = (): void => {
      startInitialTimerIfReady();
      if (!attribEl.classList.contains("maplibregl-attrib-empty")) sync();
    };

    attribEl.addEventListener("pointerenter", handlePointerEnter);
    attribEl.addEventListener("pointerleave", handlePointerLeave);
    attribEl.addEventListener("focusin", handleFocusIn);
    attribEl.addEventListener("focusout", handleFocusOut);
    summaryEl.addEventListener("click", handleSummaryClick, true);
    document.addEventListener("keydown", handleEscape, true);

    instance.on("dragstart", collapseOnInteraction);
    instance.on("drag", collapseOnInteraction);
    instance.on("zoomstart", collapseOnInteraction);
    instance.on("click", collapseOnInteraction);
    instance.on("styledata", handleSourceOrStyleData);
    instance.on("sourcedata", handleSourceOrStyleData);
    instance.on("load", handleSourceOrStyleData);

    sync();
    startInitialTimerIfReady();

    return {
      collapseOnInteraction,
      cleanup: () => {
        clearCollapseTimer();
        attribEl.removeEventListener("pointerenter", handlePointerEnter);
        attribEl.removeEventListener("pointerleave", handlePointerLeave);
        attribEl.removeEventListener("focusin", handleFocusIn);
        attribEl.removeEventListener("focusout", handleFocusOut);
        summaryEl.removeEventListener("click", handleSummaryClick, true);
        document.removeEventListener("keydown", handleEscape, true);
      },
    };
  }
  $effect(() => {
    if (!isOnline) {
      mapReady = false;
      styleReady = false;
      webglUnavailable = false;
      appliedStyleKey = null;
      appliedDecorationKey = null;
      displayMenuOpen = false;
      unplacedMenuOpen = false;
      return;
    }
    if (!shouldMountMap) {
      mapReady = false;
      styleReady = false;
      appliedStyleKey = null;
      appliedDecorationKey = null;
      return;
    }
    const container = mapContainer;
    if (!container) return;

    let cancelled = false;
    let mountedMap: MapLibreMap | null = null;
    let cleanupAttribution: (() => void) | null = null;

    void Promise.all([
      import("maplibre-gl"),
      import("maplibre-gl/dist/maplibre-gl-worker.mjs?url"),
      import("maplibre-gl/dist/maplibre-gl.css"),
    ])
      .then(([maplibreModule, workerUrlModule]) => {
        if (cancelled) return;
        const maplibregl = resolveMapLibre(
          maplibreModule as MapLibreNamespace & { default?: MapLibreNamespace },
        );
        const workerUrl = workerUrlModule?.default;
        if (typeof workerUrl === "string" && workerUrl !== "") {
          maplibregl.setWorkerUrl?.(workerUrl);
        }
        const currentSectionId = untrack(() => sectionId);
        const restored =
          savedCamera && savedCamera.sectionId === currentSectionId
            ? savedCamera
            : null;
        const initialFit = untrack(() => viewportFit);
        const initialDisplay = untrack(() => effectiveDisplay);
        const rememberedInitial =
          !restored && initialFit.kind === "empty"
            ? readRememberedMapViewport(currentSectionId)
            : null;
        const initialCenter: [number, number] = restored
          ? restored.center
          : initialFit.kind === "bounds"
            ? [
                (initialFit.bounds[0][0] + initialFit.bounds[1][0]) / 2,
                (initialFit.bounds[0][1] + initialFit.bounds[1][1]) / 2,
              ]
            : rememberedInitial
              ? [rememberedInitial.lng, rememberedInitial.lat]
              : initialFit.center;
        const initialZoom = restored
          ? restored.zoom
          : initialFit.kind === "bounds"
            ? DEFAULT_MAP_ZOOM
            : rememberedInitial
              ? rememberedInitial.zoom
              : initialFit.zoom;
        const initialBearing = restored
          ? restored.bearing
          : rememberedInitial && initialDisplay.tilt3d
            ? (rememberedInitial.bearing ?? 0)
            : 0;
        const initialPitch = restored
          ? restored.pitch
          : rememberedInitial &&
              initialDisplay.tilt3d &&
              rememberedInitial.pitch !== undefined
            ? rememberedInitial.pitch
            : initialDisplay.tilt3d
              ? 45
              : 0;
        const initialActive = untrack(() =>
          resolveActiveMapStyle(initialDisplay, darkTheme),
        );
        const initialResolved = initialActive.styleSpec;

        let instance: MapLibreMap;
        try {
          instance = new maplibregl.Map({
            container,
            style: initialResolved.style,
            center: initialCenter,
            zoom: initialZoom,
            minZoom: MIN_MAP_ZOOM,
            maxZoom: MAX_MAP_ZOOM,
            bearing: initialBearing,
            pitch: initialPitch,
            maxPitch: initialDisplay.tilt3d ? 60 : 0,
            dragRotate: initialDisplay.tilt3d,
            pitchWithRotate: initialDisplay.tilt3d,
            touchPitch: initialDisplay.tilt3d,
            scrollZoom: false,
            trackResize: false,
            attributionControl: false,
          });

          const resolveMissingStyleImage = (id: string): void => {
            if (id && !instance.hasImage(id)) {
              instance.addImage(id, {
                width: 1,
                height: 1,
                data: new Uint8Array(4),
              });
            }
          };
          if (typeof instance.setMissingStyleImageResolver === "function") {
            instance.setMissingStyleImageResolver(resolveMissingStyleImage);
          } else {
            instance.on("styleimagemissing", (event: { id: string }) => {
              resolveMissingStyleImage(event?.id ?? "");
            });
          }

          if (initialDisplay.tilt3d) {
            instance.touchZoomRotate?.enableRotation?.();
          } else {
            instance.touchZoomRotate?.disableRotation?.();
          }

          const syncStyleDecorations = (): void => {
            styleReady = true;
            originalLayerPaints.clear();
            appliedPaletteKey = null;
            const cfg = untrack(() => effectiveDisplay);
            const active = untrack(() => resolveActiveMapStyle(cfg, darkTheme));
            appliedDecorationKey = decorationKeyFor(cfg, active.styleSpec);
            applyStyleDecorations(instance, cfg, active.styleSpec);
            if (active.palette) {
              applyMapThemeToStyle(
                instance,
                active.palette,
                originalLayerPaints,
              );
              appliedPaletteKey = JSON.stringify(active.palette);
            }
            reconcileAndSync(true);
            scheduleGlobeCoverCheck();
          };
          instance.on("style.load", syncStyleDecorations);

          instance.addControl(
            new maplibregl.AttributionControl({ compact: true }),
            "bottom-right",
          );
          const attribution = attachAttributionBehavior(instance, container);
          cleanupAttribution = attribution.cleanup;
          collapseAttributionOnInteraction = attribution.collapseOnInteraction;
        } catch {
          if (!cancelled) {
            mapReady = false;
            webglUnavailable = true;
          }
          return;
        }

        instance.on("movestart", () => {
          if (!syncingCamera && !handlingWheelZoom) {
            beginCameraInteraction(instance);
          }
        });

        instance.on("dragstart", () => {
          if (!syncingCamera) userControlledViewport = true;
          closeFloatingMenus();
          beginCameraInteraction(instance);
        });

        instance.on("zoomstart", (event) => {
          if (
            event &&
            typeof event === "object" &&
            "originalEvent" in event &&
            event.originalEvent
          ) {
            userControlledViewport = true;
            closeFloatingMenus();
            beginCameraInteraction(instance);
          }
        });

        instance.on("rotatestart", (event) => {
          if (
            event &&
            typeof event === "object" &&
            "originalEvent" in event &&
            event.originalEvent
          ) {
            userControlledViewport = true;
            beginCameraInteraction(instance);
          }
        });

        instance.on("pitchstart", (event) => {
          if (
            event &&
            typeof event === "object" &&
            "originalEvent" in event &&
            event.originalEvent
          ) {
            userControlledViewport = true;
            beginCameraInteraction(instance);
          }
        });

        instance.on("moveend", () => {
          if (handlingWheelZoom) return;
          rememberViewport(instance);
          endCameraInteraction(instance);
        });

        instance.on("click", (event: MapMouseEvent) => {
          entered = true;
          contextMenu = null;
          unplacedMenuOpen = false;
          displayMenuOpen = false;
          nextPanelCollapsed = true;
          if (isWritable && tool === "pin" && oncreatepin) {
            const lat = roundCoordinate(clampLat(event.lngLat.lat));
            const lng = roundCoordinate(wrapLng(event.lngLat.lng));
            const currentStyle = activeStyle;
            tool = "select";
            void oncreatepin({
              coordinates: { lat, lng },
              icon: currentStyle.pinIcon,
              color: currentStyle.pinColor,
            }).then((createdId) => {
              if (createdId && !destroyed) {
                selectedIds = [createdId];
                propertiesOpen = true;
                announce("Pin added.");
              }
            });
            return;
          }
          if (linkStartPinId) {
            linkStartPinId = null;
            pointerScreenPos = null;
            return;
          }
          selectedIds = [];
          propertiesOpen = false;
        });

        const onCameraChange = (): void => {
          if (handlingWheelZoom || surfaceHidden) return;
          if (cameraInteracting) {
            refreshInteractionIdleTimer(instance);
            if (!interactiveMoveSyncPending) {
              interactiveMoveSyncPending = true;
              queueMicrotask(() => {
                if (!interactiveMoveSyncPending) return;
                interactiveMoveSyncPending = false;
                if (
                  destroyed ||
                  mapInstance !== instance ||
                  surfaceHidden ||
                  handlingWheelZoom
                ) {
                  return;
                }
                syncViewNow(instance, false, true);
              });
            }
            return;
          }
          syncViewNow(instance, false);
        };
        const onProjectionOrTerrain = (): void => {
          if (surfaceHidden) return;
          lastSyncedCameraKey = "";
          lastForcedCullCameraKey = "";
          syncViewNow(instance, true);
        };
        instance.on("move", onCameraChange);
        instance.on("zoom", onCameraChange);
        instance.on("rotate", onCameraChange);
        instance.on("pitch", onCameraChange);
        instance.on("projectiontransition", onProjectionOrTerrain);
        instance.on("terrain", onProjectionOrTerrain);
        instance.on("idle", () => {
          if (!surfaceHidden && mapProjection === "globe") {
            scheduleGlobeCoverCheck();
          }
        });
        instance.on("resize", () => {
          if (surfaceHidden) return;
          syncViewportSize();
          lastSyncedCameraKey = "";
          lastForcedCullCameraKey = "";
          syncViewNow(instance, true);
        });

        instance.on("zoomend", (event) => {
          if (handlingWheelZoom) return;
          const stepToken =
            event &&
            typeof event === "object" &&
            "mapZoomStepToken" in event &&
            typeof event.mapZoomStepToken === "number"
              ? event.mapZoomStepToken
              : undefined;
          if (stepToken !== undefined && stepToken !== activeStepToken) return;
          if (
            startingZoomEase &&
            pendingStepZoom !== null &&
            Math.abs(instance.getZoom() - pendingStepZoom) > 1e-6
          ) {
            return;
          }
          pendingStepZoom = null;
          liveZoom = instance.getZoom();
          endCameraInteraction(instance);
          rememberViewport(instance);
        });

        mountedMap = instance;
        mapInstance = instance;
        mapLibreModuleRef = maplibregl;
        appliedStyleKey = initialResolved.key;
        appliedDecorationKey = null;
        prevTilt3d = initialDisplay.tilt3d;
        liveZoom = instance.getZoom?.() ?? initialZoom;
        liveBearing = instance.getBearing?.() ?? initialBearing;
        livePitch = instance.getPitch?.() ?? initialPitch;
        pendingStepZoom = null;
        lastCullCamera = null;
        resizeDirty = false;
        const initialSize = syncViewportSize();
        lastResizedWidth = initialSize.width || -1;
        lastResizedHeight = initialSize.height || -1;
        userControlledViewport = restored ? restored.userControlled : false;
        lastFittedSignature = restored ? restored.lastFittedSignature : "";
        savedCamera = null;
        styleReady =
          typeof instance.isStyleLoaded !== "function" ||
          Boolean(instance.isStyleLoaded());
        mapReady = true;
        webglUnavailable = false;
        if (restored?.userControlled) {
          reconcileAndSync(true);
        } else {
          fitToChildren(false);
        }
      })
      .catch(() => {
        if (!cancelled) {
          mapReady = false;
          webglUnavailable = true;
        }
      });

    return () => {
      cancelled = true;
      mapReady = false;
      styleReady = false;
      appliedStyleKey = null;
      appliedPaletteKey = null;
      appliedDecorationKey = null;
      originalLayerPaints.clear();
      prevTilt3d = null;
      lastCullCamera = null;
      resizeDirty = false;
      if (mountedMap && !destroyed && untrack(() => isOnline)) {
        const center = mountedMap.getCenter?.();
        const zoom = mountedMap.getZoom?.();
        if (
          center &&
          Number.isFinite(center.lat) &&
          Number.isFinite(center.lng) &&
          typeof zoom === "number" &&
          Number.isFinite(zoom)
        ) {
          savedCamera = {
            sectionId: untrack(() => sectionId),
            center: [wrapLng(center.lng), clampLat(center.lat)],
            zoom,
            bearing: mountedMap.getBearing?.() ?? 0,
            pitch: mountedMap.getPitch?.() ?? 0,
            userControlled: userControlledViewport,
            lastFittedSignature,
          };
        }
      }
      if (scaleControlRef && mountedMap) {
        try {
          mountedMap.removeControl?.(scaleControlRef);
        } catch {}
      }
      scaleControlRef = null;
      appliedScaleUnit = "none";
      pendingStepZoom = null;
      cleanupAttribution?.();
      cleanupAttribution = null;
      focusedPinId = null;
      for (const record of markerRecords.values()) {
        clearMarkerDragGuard(record);
        record.marker.remove?.();
      }
      markerRecords.clear();
      for (const record of clusterRecords.values()) {
        record.marker.remove?.();
      }
      clusterRecords.clear();
      lodState = EMPTY_MAP_LOD_STATE;
      lastLodZoom = Number.NaN;
      lastLodBearing = Number.NaN;
      lastLodPitch = Number.NaN;
      lastLodProjection = null;
      lastLodPinsRef = null;
      panAnchor = null;
      pinClusterIds = EMPTY_PIN_CLUSTER_IDS;
      clusterPoints = EMPTY_CLUSTER_POINTS;
      linkLabelObstacles = EMPTY_LABEL_OBSTACLES;
      linkPanOffset = ZERO_PAN_OFFSET;
      hoveredPinId = null;
      hoverPromotedPinId = null;
      draggingCoords.clear();
      activeDragCount = 0;
      deferredPointerCoordSync = false;
      pinPoints = EMPTY_PIN_POINTS;
      if (mountedMap) {
        rememberViewport(mountedMap);
        mountedMap.remove();
      }
      if (mapInstance === mountedMap) {
        mapInstance = null;
        mapLibreModuleRef = null;
        collapseAttributionOnInteraction = null;
        lastResizedWidth = -1;
        lastResizedHeight = -1;
        cachedViewportSize = { width: 0, height: 0 };
        clearWheelSettleTimer();
        clearInteractionIdleTimer();
        interactiveMoveSyncPending = false;
        cameraInteracting = false;
        lastSyncedCameraKey = "";
        lastForcedCullCameraKey = "";
        globeCoverCheckPending = false;
      }
    };
  });
  $effect(() => {
    if (!mapReady || !mapContainer || typeof ResizeObserver === "undefined") {
      return;
    }
    const observer = new ResizeObserver((entries) => {
      if (surfaceHidden) {
        resizeDirty = true;
        return;
      }
      const entry = entries[entries.length - 1];
      const rect = entry?.contentRect;
      const measured =
        rect && rect.width > 0 && rect.height > 0
          ? { width: Math.round(rect.width), height: Math.round(rect.height) }
          : undefined;
      const unchanged =
        measured !== undefined &&
        measured.width === cachedViewportSize.width &&
        measured.height === cachedViewportSize.height &&
        measured.width === lastResizedWidth &&
        measured.height === lastResizedHeight;
      if (
        unchanged &&
        (userControlledViewport ||
          computeBoundsSignature(resolvedPins) === lastFittedSignature)
      ) {
        return;
      }
      syncViewportSize(measured);
      resizeMapIfNeeded();
      if (!userControlledViewport) fitToChildren(false);
      else {
        reconcileAndSync(true);
      }
    });
    observer.observe(mapContainer);
    return () => observer.disconnect();
  });
  $effect(() => {
    if (!mapReady || !mapInstance || surfaceHidden) return;
    if (resizeDirty) {
      resizeDirty = false;
      resizeMapIfNeeded(true);
      untrack(() => {
        syncViewportSize();
      });
      return;
    }
    if (cachedViewportSize.width <= 0 || cachedViewportSize.height <= 0) {
      untrack(() => {
        syncViewportSize();
      });
    }
  });
  $effect(() => {
    void themeVersion;
    if (!mapReady || !mapInstance) return;
    const active = resolveActiveMapStyle(effectiveDisplay, darkTheme);
    if (active.styleSpec.key !== appliedStyleKey) {
      originalLayerPaints.clear();
      appliedStyleKey = active.styleSpec.key;
      appliedPaletteKey = null;
      appliedDecorationKey = null;
      styleReady = false;
      mapInstance.setStyle(active.styleSpec.style);
      return;
    }
    if (active.palette) {
      const nextPaletteKey = JSON.stringify(active.palette);
      if (nextPaletteKey === appliedPaletteKey) return;
      applyMapThemeToStyle(mapInstance, active.palette, originalLayerPaints);
      appliedPaletteKey = nextPaletteKey;
    }
  });
  function decorationKeyFor(
    cfg: MapDisplayConfig,
    styleMeta: ResolvedMapStyle,
  ): string {
    return `${cfg.projection}|${cfg.basemap}|${cfg.labels ? "1" : "0"}|${cfg.buildings3d ? "1" : "0"}|${cfg.terrain ? "1" : "0"}|${styleMeta.isDark ? "1" : "0"}`;
  }
  $effect(() => {
    if (!mapReady || !styleReady || !mapInstance) return;
    const cfg = effectiveDisplay;
    const active = resolveActiveMapStyle(cfg, darkTheme);
    const key = decorationKeyFor(cfg, active.styleSpec);
    if (key === appliedDecorationKey) return;
    appliedDecorationKey = key;
    const instance = mapInstance;
    untrack(() => {
      applyStyleDecorations(instance, cfg, active.styleSpec);
      reconcileAndSync(true);
      scheduleGlobeCoverCheck();
    });
  });
  $effect(() => {
    if (!mapReady || !mapInstance) return;
    const enabled = effectiveDisplay.tilt3d;
    mapInstance.setMaxPitch?.(enabled ? 60 : 0);
    if (enabled) {
      mapInstance.dragRotate?.enable?.();
      mapInstance.touchPitch?.enable?.();
      mapInstance.touchZoomRotate?.enableRotation?.();
    } else {
      mapInstance.dragRotate?.disable?.();
      mapInstance.touchPitch?.disable?.();
      mapInstance.touchZoomRotate?.disableRotation?.();
    }
    if (prevTilt3d !== null && prevTilt3d !== enabled) {
      const currentPitch = mapInstance.getPitch?.() ?? livePitch;
      if (enabled && currentPitch < 5) {
        if (
          !prefersReducedMotion() &&
          typeof mapInstance.easeTo === "function"
        ) {
          mapInstance.easeTo({ pitch: 45, duration: 240 });
        } else {
          mapInstance.jumpTo?.({ pitch: 45 });
        }
        livePitch = 45;
      } else if (
        !enabled &&
        (currentPitch > 0.5 || Math.abs(liveBearing) > 0.5)
      ) {
        if (
          !prefersReducedMotion() &&
          typeof mapInstance.easeTo === "function"
        ) {
          mapInstance.easeTo({ pitch: 0, bearing: 0, duration: 200 });
        } else {
          mapInstance.jumpTo?.({ pitch: 0, bearing: 0 });
        }
        livePitch = 0;
        liveBearing = 0;
      }
    }
    prevTilt3d = enabled;
  });
  $effect(() => {
    const instance = mapInstance;
    const maplibregl = mapLibreModuleRef;
    if (!mapReady || !instance || !maplibregl) return;
    const unit = effectiveDisplay.scale;
    if (unit === appliedScaleUnit) return;
    if (scaleControlRef) {
      try {
        instance.removeControl?.(scaleControlRef);
      } catch {}
      scaleControlRef = null;
    }
    appliedScaleUnit = unit;
    if (unit !== "none" && typeof maplibregl.ScaleControl === "function") {
      const ctrl = new maplibregl.ScaleControl({ unit, maxWidth: 112 });
      instance.addControl(ctrl, "bottom-right");
      scaleControlRef = ctrl;
    }
  });
  $effect(() => {
    const currentPins = resolvedPins;
    const hidden = surfaceHidden;
    if (!mapReady || !mapInstance) return;
    untrack(() => {
      if (userControlledViewport) {
        if (!hidden) syncProjectedPoints();
        return;
      }
      const sig = computeBoundsSignature(currentPins);
      if (sig !== lastFittedSignature) {
        fitToChildren(false);
      } else if (!hidden) {
        syncProjectedPoints();
      }
    });
  });

  function hasAnyKey(record: Record<string, unknown>): boolean {
    for (const _ in record) return true;
    return false;
  }

  function syncPinMarkerAttrs(
    el: HTMLButtonElement,
    pin: MapPinObject,
    fgColor: "#000000" | "#ffffff",
    mode: MapPinRenderMode,
    isHovered: boolean,
    isSelected: boolean,
    isSingleSelected: boolean,
    isLinkSource: boolean,
    isDraggable: boolean,
  ): void {
    const isDot = mode === "dot";
    el.classList.add("map-pin-marker");
    el.classList.toggle("is-dot", isDot);
    el.classList.toggle("is-hovered", isHovered && !isDot);
    el.classList.toggle("selected", isSelected);
    el.classList.toggle("link-source", isLinkSource);
    el.classList.toggle("draggable", isDraggable);
    el.dataset.mapPinId = pin.id;
    el.dataset.mapColor = pin.color;
    el.dataset.lod = mode;
    el.style.setProperty("--map-pin-bg", mapColorCss(pin.color));
    el.style.setProperty("--map-pin-fg", fgColor);
    if (isSingleSelected) {
      el.style.setProperty("anchor-name", pinAnchorName);
    } else {
      el.style.removeProperty("anchor-name");
    }
    el.setAttribute(
      "aria-label",
      pin.name
        ? `Pin: ${pin.name}`
        : pin.coordinates
          ? `Pin at ${formatCoordinates(pin.coordinates.lat, pin.coordinates.lng)}`
          : "Map pin",
    );
    el.setAttribute("aria-pressed", String(isSelected));
    el.setAttribute("title", pin.name || "Map pin");
  }

  function clusterSizeTier(count: number): "sm" | "md" | "lg" {
    if (count >= 100) return "lg";
    if (count >= 10) return "md";
    return "sm";
  }

  function zoomToCluster(cluster: MapLodCluster): void {
    entered = true;
    closeFloatingMenus();
    collapseAttributionOnInteraction?.();
    const instance = mapInstance;
    if (!instance) return;
    userControlledViewport = true;
    pendingStepZoom = null;
    const duration = prefersReducedMotion() ? 0 : 280;
    const currentZoom = instance.getZoom?.() ?? liveZoom;
    const [[minLng, minLat], [maxLng, maxLat]] = cluster.bounds;
    const isCoincident =
      Math.abs(maxLng - minLng) < 1e-5 && Math.abs(maxLat - minLat) < 1e-5;
    if (isCoincident || typeof instance.fitBounds !== "function") {
      const targetZoom = clampMapZoom(
        Math.max(currentZoom + 2.5, DEFAULT_MAP_ZOOM),
      );
      if (duration > 0 && typeof instance.easeTo === "function") {
        instance.easeTo({
          center: [cluster.lng, cluster.lat],
          zoom: targetZoom,
          duration,
        });
      } else {
        instance.jumpTo({
          center: [cluster.lng, cluster.lat],
          zoom: targetZoom,
        });
      }
      liveZoom = instance.getZoom?.() ?? targetZoom;
    } else {
      const padding = fitPadding();
      const maxZoom = Math.min(
        MAX_MAP_ZOOM,
        Math.max(currentZoom + 4, DEFAULT_MAP_ZOOM + 2),
      );
      const cam =
        typeof instance.cameraForBounds === "function"
          ? instance.cameraForBounds(cluster.bounds, { padding, maxZoom })
          : null;
      if (
        cam &&
        typeof cam.zoom === "number" &&
        Number.isFinite(cam.zoom) &&
        cam.zoom <= currentZoom + 0.5
      ) {
        const targetZoom = clampMapZoom(currentZoom + 2);
        if (duration > 0 && typeof instance.easeTo === "function") {
          instance.easeTo({
            center: [cluster.lng, cluster.lat],
            zoom: targetZoom,
            duration,
          });
        } else {
          instance.jumpTo({
            center: [cluster.lng, cluster.lat],
            zoom: targetZoom,
          });
        }
      } else {
        instance.fitBounds(cluster.bounds, {
          padding,
          maxZoom,
          duration,
        });
      }
      liveZoom = instance.getZoom?.() ?? currentZoom;
    }
    if (duration === 0) {
      rememberViewport(instance);
      reconcileAndSync(true);
    }
    keepFocusInsideCard();
  }

  function createPinMarkerBody(
    pin: MapPinObject,
    hasLinkedProp: boolean,
  ): HTMLSpanElement {
    const body = document.createElement("span");
    body.className = "map-pin-body";
    body.append(createPinShapeSvg());

    const head = document.createElement("span");
    head.className = "map-pin-head";
    const iconWrap = document.createElement("span");
    iconWrap.className = "map-pin-glyph";
    const builtinIcon = builtinMapPinIconName(pin.icon);
    if (builtinIcon) {
      iconWrap.append(createSvgIconElement(builtinIcon, 20));
    } else {
      iconWrap.classList.add("is-emoji");
      iconWrap.textContent = pin.icon;
    }
    head.append(iconWrap);

    if (hasLinkedProp) {
      const linkDot = document.createElement("span");
      linkDot.className = "map-pin-linked-dot";
      linkDot.setAttribute("aria-hidden", "true");
      linkDot.append(createSvgIconElement("link", 9));
      head.append(linkDot);
    }

    body.append(head);
    return body;
  }

  function syncPinMarkerLabel(record: MarkerRecord, labelText: string): void {
    if (labelText === "") {
      if (record.labelEl) {
        record.labelEl.remove();
        record.labelEl = null;
      }
      return;
    }
    if (record.labelEl) {
      record.labelEl.textContent = labelText;
      return;
    }
    const label = document.createElement("span");
    label.className = "map-pin-label";
    label.textContent = labelText;
    record.el.append(label);
    record.labelEl = label;
  }

  function readCurrentCameraSnapshot(
    instance: MapLibreMap,
    size: MapViewportSize,
  ): MapCameraSnapshot | null {
    const rawCenter = instance.getCenter?.();
    const zoom = instance.getZoom?.();
    if (
      !rawCenter ||
      !Number.isFinite(rawCenter.lat) ||
      !Number.isFinite(rawCenter.lng) ||
      typeof zoom !== "number" ||
      !Number.isFinite(zoom)
    ) {
      return null;
    }
    return {
      center: { lat: rawCenter.lat, lng: rawCenter.lng },
      zoom,
      bearing: instance.getBearing?.() ?? 0,
      pitch: instance.getPitch?.() ?? 0,
      width: size.width,
      height: size.height,
    };
  }

  function reconcileMarkers(forceCull: boolean): {
    updated: boolean;
    projectedPins: Map<MapObjectId, ScreenPoint> | null;
  } {
    const instance = mapInstance;
    const maplibregl = mapLibreModuleRef;
    if (!mapReady || !instance || !maplibregl) {
      return { updated: false, projectedPins: null };
    }

    const interactingNow = !forceCull && cameraInteracting;
    const size = getCachedViewportSize();
    const projectFn =
      typeof instance.project === "function"
        ? (lngLat: [number, number]) => instance.project(lngLat)
        : null;
    const camera = readCurrentCameraSnapshot(instance, size);
    const isPureMercatorPan =
      interactingNow &&
      !surfaceHidden &&
      camera !== null &&
      mapProjection === "mercator" &&
      lastLodProjection === "mercator" &&
      !effectiveDisplay.terrain &&
      !instance.getTerrain?.() &&
      Math.abs(camera.pitch) < 0.5 &&
      Number.isFinite(lastLodZoom) &&
      Math.abs(camera.zoom - lastLodZoom) < 0.05 &&
      Math.abs(((camera.bearing - lastLodBearing + 540) % 360) - 180) < 0.5 &&
      Math.abs(camera.pitch - lastLodPitch) < 0.5 &&
      lastLodPinsRef === resolvedPins;

    if (interactingNow) {
      if (
        isPureMercatorPan &&
        markerRecords.size + lodState.clusterPinIds.size >= resolvedPins.length
      ) {
        return { updated: false, projectedPins: null };
      }
      const now =
        typeof performance !== "undefined" ? performance.now() : Date.now();
      const interval = isPureMercatorPan
        ? INTERACTION_PAN_LOD_MS
        : INTERACTION_MOUNT_BATCH_MS;
      if (now - lastInteractiveCullMs < interval) {
        return { updated: false, projectedPins: null };
      }
      if (
        camera &&
        projectFn &&
        !shouldRefreshMapMarkerCull(lastCullCamera, camera, projectFn)
      ) {
        return { updated: false, projectedPins: null };
      }
      lastInteractiveCullMs = now;
    } else if (
      !forceCull &&
      camera &&
      projectFn &&
      !shouldRefreshMapMarkerCull(lastCullCamera, camera, projectFn)
    ) {
      return { updated: false, projectedPins: null };
    }
    lastCullCamera = camera;

    const activeLinkStart = linkStartPinId;
    const writable = isWritable;
    const labelsEnabled = showPinLabels;
    const isGlobe = mapProjection === "globe";
    const globeCenter = isGlobe && camera ? camera.center : null;

    const pinnedIds = new Set<MapObjectId>();
    for (const id of selectedIds) {
      if (resolvedPinsById.has(id)) pinnedIds.add(id);
    }
    if (activeLinkStart) pinnedIds.add(activeLinkStart);
    if (activePointerPinId) pinnedIds.add(activePointerPinId);
    if (focusedPinId) pinnedIds.add(focusedPinId);
    if (hoveredPinId) pinnedIds.add(hoveredPinId);
    for (const [id, record] of markerRecords) {
      if (record.dragging || draggingCoords.has(id)) pinnedIds.add(id);
    }

    const wantedPins: ResolvedMapPin[] = [];
    const wantedIds = new Set<MapObjectId>();
    const lodInputs: MapLodPinInput[] = [];
    const projectedPins = new Map<MapObjectId, ScreenPoint>();

    if (surfaceHidden) {
      for (const id of pinnedIds) {
        const pin = resolvedPinsById.get(id);
        if (pin) {
          wantedPins.push(pin);
          wantedIds.add(id);
          const coords = draggingCoords.get(id) ?? pin.coordinates;
          const pt = projectFn?.([coords.lng, coords.lat]);
          const x = pt && Number.isFinite(pt.x) ? pt.x : 0;
          const y = pt && Number.isFinite(pt.y) ? pt.y : 0;
          projectedPins.set(pin.id, { x, y });
          lodInputs.push({
            id: pin.id,
            x,
            y,
            lat: coords.lat,
            lng: coords.lng,
            name: pin.name,
            color: pin.color,
            protected: true,
          });
        }
      }
    } else {
      for (const pin of resolvedPins) {
        const wasMounted =
          markerRecords.has(pin.id) || lodState.clusterPinIds.has(pin.id);
        const coords = draggingCoords.get(pin.id) ?? pin.coordinates;
        const isProtected = pinnedIds.has(pin.id);
        let projected: ScreenPoint | null = null;
        if (!projectFn) {
          projected = { x: 0, y: 0 };
        } else if (isProtected) {
          const pt = projectFn([coords.lng, coords.lat]);
          projected =
            pt && Number.isFinite(pt.x) && Number.isFinite(pt.y)
              ? pt
              : { x: 0, y: 0 };
        } else {
          projected = projectVisibleMapPin(
            coords,
            projectFn,
            size,
            wasMounted,
            globeCenter,
          );
        }
        if (projected) {
          wantedPins.push(pin);
          wantedIds.add(pin.id);
          projectedPins.set(pin.id, projected);
          lodInputs.push({
            id: pin.id,
            x: projected.x,
            y: projected.y,
            lat: coords.lat,
            lng: coords.lng,
            name: pin.name,
            color: pin.color,
            protected: isProtected,
          });
        }
      }
    }

    if (isPureMercatorPan) {
      let hasNewVisiblePin = false;
      for (const pin of wantedPins) {
        if (!markerRecords.has(pin.id) && !lodState.clusterPinIds.has(pin.id)) {
          hasNewVisiblePin = true;
          break;
        }
      }
      if (!hasNewVisiblePin) {
        return { updated: false, projectedPins };
      }
    }

    if (interactingNow) {
      linkMountEpoch += 1;
    }

    const lod = surfaceHidden
      ? computeMapLod(lodInputs, { width: 0, height: 0 }, labelsEnabled)
      : computeMapLod(lodInputs, size, labelsEnabled);
    lodState = lod;
    lastLodZoom = camera ? camera.zoom : Number.NaN;
    lastLodBearing = camera ? camera.bearing : Number.NaN;
    lastLodPitch = camera ? camera.pitch : Number.NaN;
    lastLodProjection = mapProjection;
    lastLodPinsRef = resolvedPins;
    panAnchor = null;
    if (!samePinClusterIds(pinClusterIds, lod.clusterPinIds)) {
      pinClusterIds = lod.clusterPinIds;
    }

    const unclusteredColors = new Set<MapColor>();
    for (const pin of wantedPins) {
      if (!lod.clusterPinIds.has(pin.id)) {
        unclusteredColors.add(pin.color);
      }
    }
    warmPinContrastCache(unclusteredColors);

    for (const [clusterId, record] of clusterRecords) {
      if (!lod.clustersById.has(clusterId)) {
        record.marker.remove?.();
        clusterRecords.delete(clusterId);
      }
    }

    for (const cluster of lod.clusters) {
      const existing = clusterRecords.get(cluster.id);
      const sizeTier = clusterSizeTier(cluster.count);
      if (!existing) {
        const el = document.createElement("button");
        el.type = "button";
        el.tabIndex = -1;
        el.className = "map-cluster-marker";
        el.dataset.mapClusterId = cluster.id;
        el.dataset.clusterSize = sizeTier;
        el.textContent = String(cluster.count);
        el.setAttribute("aria-label", cluster.ariaLabel);
        el.setAttribute("title", `${cluster.ariaLabel} — click to zoom in`);
        const marker = new maplibregl.Marker({
          element: el,
          draggable: false,
          anchor: "center",
        })
          .setLngLat([cluster.lng, cluster.lat])
          .addTo(instance);
        const clusterRecord: ClusterRecord = {
          marker,
          el,
          cluster,
          lastCount: cluster.count,
          lastAriaLabel: cluster.ariaLabel,
        };
        el.addEventListener("click", (event) => {
          event.stopPropagation();
          zoomToCluster(clusterRecord.cluster);
        });
        clusterRecords.set(cluster.id, clusterRecord);
      } else {
        existing.cluster = cluster;
        const currentPos = existing.marker.getLngLat();
        if (
          !currentPos ||
          Math.abs(currentPos.lat - cluster.lat) > 1e-6 ||
          Math.abs(currentPos.lng - cluster.lng) > 1e-6
        ) {
          existing.marker.setLngLat([cluster.lng, cluster.lat]);
        }
        if (existing.lastCount !== cluster.count) {
          existing.lastCount = cluster.count;
          existing.el.textContent = String(cluster.count);
          existing.el.dataset.clusterSize = sizeTier;
        }
        if (existing.lastAriaLabel !== cluster.ariaLabel) {
          existing.lastAriaLabel = cluster.ariaLabel;
          existing.el.setAttribute("aria-label", cluster.ariaLabel);
          existing.el.setAttribute(
            "title",
            `${cluster.ariaLabel} — click to zoom in`,
          );
        }
      }
    }

    for (const [id, record] of markerRecords) {
      if (
        !resolvedPinsById.has(id) ||
        lod.clusterPinIds.has(id) ||
        (!wantedIds.has(id) && !interactingNow)
      ) {
        clearMarkerDragGuard(record);
        if (record.dragging) {
          record.dragging = false;
          activeDragCount = Math.max(0, activeDragCount - 1);
        }
        if (hoveredPinId === id) {
          hoveredPinId = null;
          hoverPromotedPinId = null;
        }
        if (focusedPinId === id) focusedPinId = null;
        record.marker.remove?.();
        markerRecords.delete(id);
        if (!resolvedPinsById.has(id)) {
          draggingCoords.delete(id);
        }
      }
    }

    let needsDragResetReconcile = false;
    for (const pin of wantedPins) {
      if (lod.clusterPinIds.has(pin.id)) continue;
      const mode: MapPinRenderMode = lod.visiblePinModes.get(pin.id) ?? "full";
      const isHovered = hoveredPinId === pin.id;
      const isSelected = selectedSet.has(pin.id);
      const isSingleSelected = isSelected && selectedIds.length === 1;
      const isLinkSource = activeLinkStart === pin.id;
      const isDraggable =
        writable && tool === "select" && !pin.locked.includes("coordinates");
      const hasLinkedProp = hasAnyKey(pin.links);
      const fgColor = getPinContrastInk(pin.color);
      const bodyKey =
        mode === "full" ? `${pin.icon}|${hasLinkedProp ? "1" : "0"}` : "";
      const labelText =
        mode === "full" &&
        labelsEnabled &&
        pin.name &&
        lod.labeledPinIds.has(pin.id)
          ? pin.name
          : "";
      const coordKey = pin.name
        ? ""
        : `${pin.coordinates.lat.toFixed(4)},${pin.coordinates.lng.toFixed(4)}`;
      const attrKey = `${pin.name}|${pin.color}|${fgColor}|${mode}|${isHovered ? "1" : "0"}|${coordKey}|${isSelected ? "1" : "0"}${isSingleSelected ? "1" : "0"}${isLinkSource ? "1" : "0"}${isDraggable ? "1" : "0"}`;

      let record = markerRecords.get(pin.id);
      if (!record) {
        const el = document.createElement("button");
        el.type = "button";
        el.tabIndex = -1;
        syncPinMarkerAttrs(
          el,
          pin,
          fgColor,
          mode,
          isHovered,
          isSelected,
          isSingleSelected,
          isLinkSource,
          isDraggable,
        );
        let bodyEl: HTMLSpanElement | null = null;
        let labelEl: HTMLSpanElement | null = null;
        if (mode === "full") {
          bodyEl = createPinMarkerBody(pin, hasLinkedProp);
          el.append(bodyEl);
          if (labelText !== "") {
            labelEl = document.createElement("span");
            labelEl.className = "map-pin-label";
            labelEl.textContent = labelText;
            el.append(labelEl);
          }
        }

        const pinId = pin.id;
        const initialCoords = draggingCoords.get(pinId) ?? pin.coordinates;
        const marker = new maplibregl.Marker({
          element: el,
          draggable: isDraggable,
          anchor: "bottom",
        })
          .setLngLat([initialCoords.lng, initialCoords.lat])
          .addTo(instance);

        record = {
          marker,
          el,
          bodyEl,
          labelEl,
          mode,
          dragging: false,
          draggable: isDraggable,
          cleanupDragGuard: null,
          lastBodyKey: bodyKey,
          lastLabelText: labelText,
          lastAttrKey: attrKey,
        };
        const currentRecord = record;

        el.addEventListener("pointerenter", () => {
          if (destroyed || cameraInteracting || activeDragCount > 0) return;
          if (hoveredPinId === pinId) return;
          const prevPromoted = hoverPromotedPinId;
          if (hoveredPinId !== null) {
            markerRecords.get(hoveredPinId)?.el.classList.remove("is-hovered");
          }
          hoveredPinId = pinId;
          const needsPromote =
            currentRecord.mode === "dot" ||
            (showPinLabels &&
              Boolean(pinsById.get(pinId)?.name) &&
              currentRecord.labelEl === null);
          if (needsPromote) {
            hoverPromotedPinId = pinId;
            reconcileAndSync(true);
          } else {
            hoverPromotedPinId = null;
            currentRecord.el.classList.add("is-hovered");
            if (prevPromoted !== null && prevPromoted !== pinId) {
              reconcileAndSync(true);
            }
          }
        });
        el.addEventListener("pointerleave", () => {
          if (hoveredPinId !== pinId) return;
          const wasPromoted = hoverPromotedPinId === pinId;
          hoveredPinId = null;
          hoverPromotedPinId = null;
          currentRecord.el.classList.remove("is-hovered");
          if (
            wasPromoted &&
            !destroyed &&
            mapReady &&
            !cameraInteracting &&
            activeDragCount === 0 &&
            el.isConnected &&
            Boolean(cardEl?.isConnected)
          ) {
            reconcileAndSync(true);
          }
        });
        el.addEventListener("focus", () => {
          if (destroyed || !el.isConnected || !cardEl?.isConnected) return;
          focusedPinId = pinId;
          if (
            mapReady &&
            (currentRecord.mode === "dot" ||
              (showPinLabels &&
                Boolean(pinsById.get(pinId)?.name) &&
                currentRecord.labelEl === null))
          ) {
            reconcileAndSync(true);
          }
        });
        el.addEventListener("blur", () => {
          if (focusedPinId !== pinId) return;
          focusedPinId = null;
          queueMicrotask(() => {
            if (
              !destroyed &&
              mapReady &&
              !cameraInteracting &&
              focusedPinId !== pinId &&
              markerRecords.get(pinId) === currentRecord &&
              el.isConnected &&
              Boolean(cardEl?.isConnected)
            ) {
              reconcileAndSync(true);
            }
          });
        });
        el.addEventListener("click", (event) => {
          event.stopPropagation();
          const latest = pinsById.get(pinId);
          if (latest) handlePinClick(latest, event.shiftKey);
        });
        el.addEventListener("contextmenu", (event) => {
          if (!isWritable) return;
          event.preventDefault();
          event.stopPropagation();
          openContextMenuAt(pinId, event);
        });

        el.addEventListener("pointerdown", (event) => {
          markActivePointerPin(pinId);
          if (event.button === 0 && currentRecord.draggable) {
            attachMarkerDragGuard(pinId, currentRecord);
          }
        });

        marker.on("dragstart", () => {
          if (markerRecords.get(pinId) !== currentRecord) return;
          if (!currentRecord.dragging) {
            currentRecord.dragging = true;
            activeDragCount += 1;
          }
          attachMarkerDragGuard(pinId, currentRecord);
          userControlledViewport = true;
          collapseAttributionOnInteraction?.();
          if (currentRecord.mode === "dot") {
            reconcileAndSync(true);
          }
        });
        marker.on("drag", () => {
          if (markerRecords.get(pinId) !== currentRecord) return;
          const pos = marker.getLngLat();
          draggingCoords.set(pinId, {
            lat: clampLat(pos.lat),
            lng: wrapLng(pos.lng),
          });
          updateSingleProjectedPin(pinId);
        });
        marker.on("dragend", () => {
          clearMarkerDragGuard(currentRecord);
          if (currentRecord.dragging) {
            currentRecord.dragging = false;
            activeDragCount = Math.max(0, activeDragCount - 1);
          }
          if (activePointerPinId === pinId) clearActivePointerPin();
          recentlyDraggedPinId = pinId;
          setTimeout(() => {
            if (recentlyDraggedPinId === pinId) recentlyDraggedPinId = null;
          }, 0);
          const latest = pinsById.get(pinId);
          if (!isWritable || !latest || latest.locked.includes("coordinates")) {
            draggingCoords.delete(pinId);
            if (latest?.coordinates) {
              marker.setLngLat([
                latest.coordinates.lng,
                latest.coordinates.lat,
              ]);
            }
            updateSingleProjectedPin(pinId);
            return;
          }
          const pos = marker.getLngLat();
          const nextLat = roundCoordinate(clampLat(pos.lat));
          const nextLng = roundCoordinate(wrapLng(pos.lng));
          draggingCoords.set(pinId, { lat: nextLat, lng: nextLng });
          onchange?.([
            {
              id: pinId,
              values: { coordinates: { lat: nextLat, lng: nextLng } },
            },
          ]);
          updateSingleProjectedPin(pinId);
          queueMicrotask(() => {
            if (!destroyed && !currentRecord.dragging) {
              draggingCoords.delete(pinId);
              reconcileAndSync(true);
            }
          });
        });

        markerRecords.set(pin.id, record);
      } else {
        if (!record.dragging && activePointerPinId !== pin.id) {
          const settled = draggingCoords.get(pin.id);
          if (
            settled &&
            Math.abs(settled.lat - pin.coordinates.lat) <= 1e-6 &&
            Math.abs(settled.lng - pin.coordinates.lng) <= 1e-6
          ) {
            draggingCoords.delete(pin.id);
          }
          if (!draggingCoords.has(pin.id)) {
            const currentPos = record.marker.getLngLat();
            if (
              !currentPos ||
              Math.abs(currentPos.lat - pin.coordinates.lat) > 1e-6 ||
              Math.abs(currentPos.lng - pin.coordinates.lng) > 1e-6
            ) {
              record.marker.setLngLat([
                pin.coordinates.lng,
                pin.coordinates.lat,
              ]);
            }
          }
        } else if (!record.dragging && activePointerPinId === pin.id) {
          const currentPos = record.marker.getLngLat();
          if (
            !currentPos ||
            Math.abs(currentPos.lat - pin.coordinates.lat) > 1e-6 ||
            Math.abs(currentPos.lng - pin.coordinates.lng) > 1e-6
          ) {
            deferredPointerCoordSync = true;
          }
        }
        if (record.lastAttrKey !== attrKey) {
          record.lastAttrKey = attrKey;
          syncPinMarkerAttrs(
            record.el,
            pin,
            fgColor,
            mode,
            isHovered,
            isSelected,
            isSingleSelected,
            isLinkSource,
            isDraggable,
          );
        }
        if (record.mode !== mode) {
          record.mode = mode;
          if (mode === "dot") {
            if (record.bodyEl) {
              record.bodyEl.remove();
              record.bodyEl = null;
            }
            record.lastBodyKey = "";
            if (record.labelEl) {
              record.labelEl.remove();
              record.labelEl = null;
            }
            record.lastLabelText = "";
          } else {
            record.lastBodyKey = bodyKey;
            const nextBody = createPinMarkerBody(pin, hasLinkedProp);
            record.el.prepend(nextBody);
            record.bodyEl = nextBody;
            record.lastLabelText = labelText;
            syncPinMarkerLabel(record, labelText);
          }
        } else if (mode === "full") {
          if (record.lastBodyKey !== bodyKey) {
            record.lastBodyKey = bodyKey;
            const nextBody = createPinMarkerBody(pin, hasLinkedProp);
            if (record.bodyEl) {
              record.bodyEl.replaceWith(nextBody);
            } else {
              record.el.prepend(nextBody);
            }
            record.bodyEl = nextBody;
          }
          if (!interactingNow && record.lastLabelText !== labelText) {
            record.lastLabelText = labelText;
            syncPinMarkerLabel(record, labelText);
          }
        }
        if (record.draggable !== isDraggable) {
          record.draggable = isDraggable;
          if (!isDraggable && record.dragging) {
            clearMarkerDragGuard(record);
            record.dragging = false;
            activeDragCount = Math.max(0, activeDragCount - 1);
            if (activePointerPinId === pin.id) {
              deferredPointerCoordSync = false;
              clearActivePointerPin();
            }
            draggingCoords.delete(pin.id);
            record.marker.setLngLat([pin.coordinates.lng, pin.coordinates.lat]);
            record.marker.setDraggable?.(false);
            record.marker.remove?.();
            markerRecords.delete(pin.id);
            needsDragResetReconcile = true;
            continue;
          }
          record.marker.setDraggable?.(isDraggable);
        }
      }
    }
    if (needsDragResetReconcile) {
      return reconcileMarkers(true);
    }
    return { updated: true, projectedPins };
  }

  $effect(() => {
    const labelsEnabled = showPinLabels;
    if (!mapReady) return;
    untrack(() => {
      if (!labelsEnabled) {
        lodState = { ...lodState, labeledPinIds: new Set() };
        for (const record of markerRecords.values()) {
          if (record.lastLabelText !== "") {
            record.lastLabelText = "";
            syncPinMarkerLabel(record, "");
          }
        }
        if (links.length > 0) syncProjectedPoints();
        return;
      }
      const instance = mapInstance;
      const projectFn =
        instance && typeof instance.project === "function"
          ? (lngLat: [number, number]) => instance.project(lngLat)
          : null;
      const fullPins: MapLodPinInput[] = [];
      for (const [id, record] of markerRecords) {
        if (record.mode !== "full") continue;
        const pin = resolvedPinsById.get(id);
        if (!pin || !pin.name) continue;
        const coords = draggingCoords.get(id) ?? pin.coordinates;
        const pt = projectFn?.([coords.lng, coords.lat]);
        const isProtected =
          selectedSet.has(id) ||
          linkStartPinId === id ||
          activePointerPinId === id ||
          focusedPinId === id ||
          hoveredPinId === id ||
          record.dragging ||
          draggingCoords.has(id);
        fullPins.push({
          id,
          x: pt && Number.isFinite(pt.x) ? pt.x : 0,
          y: pt && Number.isFinite(pt.y) ? pt.y : 0,
          lat: coords.lat,
          lng: coords.lng,
          name: pin.name,
          color: pin.color,
          protected: isProtected,
        });
      }
      const nextLabeled = computeMapLodLabels(
        fullPins,
        lodState.clusters,
        getCachedViewportSize(),
        true,
      );
      lodState = { ...lodState, labeledPinIds: nextLabeled };
      for (const [id, record] of markerRecords) {
        if (record.mode !== "full") continue;
        const pin = resolvedPinsById.get(id);
        if (!pin) continue;
        const nextLabel = nextLabeled.has(id) && pin.name ? pin.name : "";
        if (record.lastLabelText !== nextLabel) {
          record.lastLabelText = nextLabel;
          syncPinMarkerLabel(record, nextLabel);
        }
      }
      if (links.length > 0) syncProjectedPoints();
    });
  });

  $effect(() => {
    void darkTheme;
    void themeVersion;
    if (!mapReady) return;
    untrack(() => {
      const colors = new Set<MapColor>();
      for (const id of markerRecords.keys()) {
        const pin = resolvedPinsById.get(id);
        if (pin) colors.add(pin.color);
      }
      warmPinContrastCache(colors);
      for (const [id, record] of markerRecords) {
        const pin = resolvedPinsById.get(id);
        if (!pin) continue;
        const fgColor = getPinContrastInk(pin.color);
        if (record.el.style.getPropertyValue("--map-pin-fg") !== fgColor) {
          record.el.style.setProperty("--map-pin-fg", fgColor);
          record.lastAttrKey = "";
        }
      }
    });
  });

  $effect(() => {
    void mapReady;
    void resolvedPins;
    void selectedIds;
    void linkStartPinId;
    void isWritable;
    void tool;
    void mapProjection;
    void surfaceHidden;
    void viewportSize;
    void projectedPinIds;
    if (!mapReady || !mapInstance || !mapLibreModuleRef) return;
    untrack(() => {
      reconcileAndSync(true);
    });
  });

  function submitOfflinePin(event: SubmitEvent): void {
    event.preventDefault();
    if (!isWritable || !oncreatepin) return;
    const parsed = parseLocationInput(offlineCoordsDraft);
    if (!parsed) {
      offlineAddError =
        "Enter coordinates (lat, lng) or a valid OpenStreetMap, Google Maps, or geo: URL.";
      return;
    }
    offlineAddError = "";
    void oncreatepin({
      coordinates: { lat: parsed.lat, lng: parsed.lng },
      name: offlineNameDraft.trim(),
      icon: activeStyle.pinIcon,
      color: activeStyle.pinColor,
    }).then((id) => {
      if (id && !destroyed) {
        offlineAdding = false;
        offlineCoordsDraft = "";
        offlineNameDraft = "";
        selectedIds = [id];
        propertiesOpen = true;
        announce("Pin added.");
      }
    });
  }

  function pinNameById(id: MapObjectId): string {
    const pin = pinsById.get(id);
    if (!pin) return "Pin";
    if (pin.name) return pin.name;
    if (pin.coordinates) {
      return formatCoordinates(pin.coordinates.lat, pin.coordinates.lng);
    }
    return "Unnamed pin";
  }
</script>

<div
  bind:this={slotEl}
  class="map-card-slot"
  data-align={align}
  data-full-width={blockWidth === "full" ? "" : undefined}
  data-custom-width={typeof blockWidth === "number" ? "" : undefined}
  style:--map-height={`${shownHeight}px`}
  style:--map-frame-width={blockWidth === "full"
    ? "100%"
    : blockWidth !== null
      ? `${blockWidth}px`
      : undefined}
  style:min-block-size={expanded && slotMinHeight
    ? `${slotMinHeight}px`
    : undefined}
>
  <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
  <article
    bind:this={cardEl}
    class="map-card"
    class:expanded
    class:read-only={!isWritable}
    class:map-card-offline={!isOnline}
    data-map={sectionId}
    data-map-entered={entered || expanded || displayMenuOpen ? "" : undefined}
    data-map-paste={isWritable && onpasteobjects ? "" : undefined}
    aria-label="Map"
    use:wheelAction
    onkeydown={handleCardKeydown}
    onpointerdowncapture={handleCardPointerDownCapture}
    onpointerup={handleCardPointerUp}
    onfocusin={handleCardFocusIn}
    onfocusout={handleCardFocusOut}
  >
    {#if canRenderInteractiveMap}
      <!-- svelte-ignore a11y_no_static_element_interactions -->
      <div
        bind:this={viewportEl}
        class="map-card-viewport"
        data-tool={tool}
        onpointermove={handleViewportPointerMove}
      >
        <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
        <div
          bind:this={surfaceEl}
          class="map-surface"
          tabindex="0"
          role="application"
          aria-label="Map"
          aria-roledescription="map"
          aria-describedby={`${uid}-key-hint`}
          data-map-paste={isWritable && onpasteobjects ? "" : undefined}
          onkeydown={handleSurfaceKeydown}
        >
          <div bind:this={mapContainer} class="map-card-canvas"></div>
        </div>

        <MapLinkLayer
          {links}
          {pinPoints}
          {clusterPoints}
          {pinClusterIds}
          labelObstacles={linkLabelObstacles}
          panOffset={linkPanOffset}
          {viewportSize}
          {selectedIds}
          canWrite={isWritable}
          interacting={cameraInteracting}
          draggingPin={activeDragCount > 0}
          mountEpoch={linkMountEpoch}
          pendingLink={pendingLinkPreview}
          onSelectLink={handleSelectLink}
          onContextMenuLink={openContextMenuAt}
        />

        <MapToolbar
          {uid}
          canWrite={isWritable}
          {tool}
          nextPanelOpen={isWritable &&
            !propertiesOpen &&
            (tool === "pin" || tool === "link") &&
            !nextPanelCollapsed}
          onChooseTool={chooseTool}
          onAddFromPage={addFromPage}
        />

        {#if expanded && people.length > 0}
          <div class="map-presence">
            <PresenceAvatars users={people} {onopenuser} />
          </div>
        {/if}

        <button
          bind:this={expandButtonEl}
          type="button"
          class="map-card-expand"
          aria-label={expanded
            ? "Exit full screen"
            : "Expand map to full screen"}
          title={expanded ? "Exit full screen (Esc)" : "Full screen"}
          aria-pressed={expanded}
          onclick={() => void toggleExpanded()}
        >
          <Icon name={expanded ? "collapse" : "expand"} />
        </button>

        {#if displayMenuOpen}
          <MapDisplayPopover
            anchor={displayTriggerEl}
            display={effectiveDisplay}
            canWrite={isWritable}
            hasReaderOverride={hasReaderDisplayOverride}
            onChange={handleDisplayChange}
            onReset={handleDisplayReset}
            onclose={() => {
              displayMenuOpen = false;
            }}
          />
        {/if}

        {#if unplacedPins.length > 0}
          <div class="map-unplaced-wrap">
            <button
              bind:this={unplacedTriggerEl}
              type="button"
              class="map-unplaced-pill"
              aria-haspopup="menu"
              aria-expanded={unplacedMenuOpen}
              onclick={() => {
                entered = true;
                unplacedMenuOpen = !unplacedMenuOpen;
              }}
            >
              <Icon name="alert-circle" size={13} />
              <span>
                {unplacedPins.length === 1
                  ? "1 unplaced linked pin"
                  : `${unplacedPins.length} unplaced linked pins`}
              </span>
            </button>
            {#if unplacedMenuOpen}
              <FloatingMenu
                class="map-unplaced-popover"
                anchor={unplacedTriggerEl}
                placement="top-center"
                gap={6}
                mode="menu"
                initialFocus="container"
                restoreFocus="escape"
                ariaLabel="Unplaced linked pins"
                onclose={() => {
                  unplacedMenuOpen = false;
                }}
              >
                {#each unplacedPins as pin (pin.id)}
                  <button
                    type="button"
                    role="menuitem"
                    class="map-unplaced-item"
                    onclick={() => {
                      selectedIds = [pin.id];
                      propertiesOpen = true;
                      unplacedMenuOpen = false;
                    }}
                  >
                    <span
                      class="map-unplaced-dot"
                      style:background={mapColorCss(pin.color)}
                    ></span>
                    <span class="map-unplaced-name">
                      {pin.name ||
                        (pin.links.coordinates
                          ? linkLabel(pin.links.coordinates)
                          : "Unnamed pin")}
                    </span>
                    <span class="map-unplaced-state">
                      {pin.coordinatesStatus}
                    </span>
                  </button>
                {/each}
              </FloatingMenu>
            {/if}
          </div>
        {/if}

        <div class="map-card-bottom-controls">
          {#if isWritable && onundo && onredo}
            <HistoryControls
              class="map-card-history"
              {canUndo}
              {canRedo}
              {onundo}
              {onredo}
              onclick={handleZoomControlClick}
            />
          {/if}
          {#if showCompass}
            <button
              type="button"
              class="map-card-compass-btn"
              aria-label="Reset north and tilt"
              title="Reset north and tilt"
              onclick={resetNorthAndTilt}
            >
              <span
                class="map-card-compass-needle"
                style:transform={`rotate(${-liveBearing}deg)`}
              >
                <Icon name="map-compass" size={15} />
              </span>
            </button>
          {/if}
          <div class="map-card-controls-island">
            <ZoomControl
              variant="inline"
              class="map-card-zoom"
              zoom={zoomScale}
              {canZoomOut}
              {canZoomIn}
              zoomOutTitle="Zoom out"
              resetTitle="Reset zoom (100%)"
              zoomInTitle="Zoom in"
              onzoomstep={stepMapZoom}
              onresetzoom={resetMapZoom}
              onclick={handleZoomControlClick}
            />
            <div class="map-fit-reveal">
              <div class="map-fit-reveal-inner">
                <span class="map-controls-separator" aria-hidden="true"></span>
                <button
                  type="button"
                  class="map-card-recenter-btn has-key"
                  aria-label="Fit all pins"
                  aria-keyshortcuts="f"
                  title="Fit all pins"
                  onclick={handleFitClick}
                >
                  <Icon name="fit" size={15} />
                  <span class="map-recenter-label">Fit</span>
                  <span class="map-recenter-key" aria-hidden="true">F</span>
                </button>
                <button
                  bind:this={displayTriggerEl}
                  type="button"
                  class="map-card-recenter-btn map-card-layers-btn has-key"
                  class:customized={hasActiveDisplayCustomization}
                  aria-label="Map layers"
                  aria-keyshortcuts="m"
                  aria-haspopup="dialog"
                  aria-expanded={displayMenuOpen}
                  title="Map layers"
                  onclick={(event) => {
                    event.stopPropagation();
                    entered = true;
                    contextMenu = null;
                    unplacedMenuOpen = false;
                    nextPanelCollapsed = true;
                    displayMenuOpen = !displayMenuOpen;
                  }}
                >
                  <Icon name="map-layers" size={15} />
                  <span class="map-recenter-label">Layers</span>
                  <span class="map-recenter-key" aria-hidden="true">M</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    {:else}
      <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
      <div
        bind:this={surfaceEl}
        class="map-surface map-card-offline-body"
        tabindex="0"
        role="region"
        aria-label="Map offline view"
        onkeydown={handleSurfaceKeydown}
      >
        <div class="map-offline-banner-row">
          <p class="map-card-offline-banner" role="status">
            <Icon name={!isOnline ? "cloud-off" : "alert-circle"} size={15} />
            <span>
              {!isOnline
                ? "Map tiles require an internet connection."
                : "Interactive map requires WebGL."}
            </span>
          </p>
          {#if isWritable}
            <div class="map-offline-toolbar">
              <button
                type="button"
                class="secondary small"
                onclick={() => {
                  offlineAdding = !offlineAdding;
                  offlineAddError = "";
                }}
              >
                <Icon name="map-pin" size={13} />
                <span>Add pin</span>
              </button>
              {#if onlink}
                <button
                  type="button"
                  class="secondary small"
                  data-map-add-page
                  onclick={addFromPage}
                >
                  <Icon name="page" size={13} />
                  <span>Add pin from page</span>
                </button>
              {/if}
            </div>
          {/if}
        </div>

        {#if isWritable && offlineAdding}
          <form class="map-offline-add-form" onsubmit={submitOfflinePin}>
            <input
              type="text"
              bind:value={offlineNameDraft}
              placeholder="Pin name (optional)"
              aria-label="Pin name"
            />
            <input
              type="text"
              bind:value={offlineCoordsDraft}
              placeholder="52.3702, 4.8952 or map URL"
              aria-label="Location"
              aria-invalid={offlineAddError ? "true" : "false"}
              aria-describedby={offlineAddError
                ? `${uid}-offline-add-error`
                : undefined}
              required
            />
            <button type="submit" class="small">Save</button>
            <button
              type="button"
              class="secondary small"
              onclick={() => {
                offlineAdding = false;
                offlineAddError = "";
              }}
            >
              Cancel
            </button>
            {#if offlineAddError}
              <p
                id={`${uid}-offline-add-error`}
                class="map-card-field-error"
                role="alert"
              >
                {offlineAddError}
              </p>
            {/if}
          </form>
        {/if}

        {#if isWritable && linkStartPinId}
          <div class="map-offline-linking-banner" role="status">
            <span>
              Linking from <strong>{pinNameById(linkStartPinId)}</strong> — choose
              another pin to connect.
            </span>
            <button
              type="button"
              class="secondary small"
              onclick={() => {
                linkStartPinId = null;
                tool = "select";
              }}
            >
              Cancel
            </button>
          </div>
        {/if}

        {#if pins.length === 0}
          <p class="muted small map-offline-empty">This map has no pins.</p>
        {:else}
          <ul class="map-offline-list" aria-label="Map pins">
            {#each pins as pin (pin.id)}
              {@const isSelected = selectedSet.has(pin.id)}
              <li
                class="map-offline-pin"
                class:selected={isSelected}
                class:link-source={linkStartPinId === pin.id}
              >
                <button
                  type="button"
                  class="map-offline-pin-main"
                  onclick={(event) => handlePinClick(pin, event.shiftKey)}
                >
                  <span
                    class="map-reader-badge"
                    style:--map-pin-bg={mapColorCss(pin.color)}
                  >
                    {#if builtinMapPinIconName(pin.icon)}
                      <Icon
                        name={builtinMapPinIconName(pin.icon) ?? "pin-dot"}
                        size={16}
                      />
                    {:else}
                      <span>{pin.icon}</span>
                    {/if}
                  </span>
                  <span class="map-offline-pin-text">
                    <span class="map-offline-pin-name">
                      {pin.name || "Unnamed pin"}
                    </span>
                    <span class="map-offline-pin-coords">
                      {#if pin.links.coordinates}
                        {pin.coordinatesStatus === "redacted"
                          ? "Redacted"
                          : pin.coordinatesStatus === "offline"
                            ? "Not available offline"
                            : linkLabel(pin.links.coordinates)}
                      {:else if pin.coordinates}
                        {formatCoordinates(
                          pin.coordinates.lat,
                          pin.coordinates.lng,
                        )}
                      {:else}
                        Invalid location
                      {/if}
                    </span>
                  </span>
                </button>
                <div class="map-offline-pin-actions">
                  {#if pin.coordinates}
                    <button
                      type="button"
                      class="icon-button borderless map-mini-icon-btn"
                      aria-label="Copy coordinates"
                      title="Copy coordinates"
                      onclick={() => void copyPinCoordinates(pin)}
                    >
                      <Icon name="copy" size={14} />
                    </button>
                    <a
                      href={osmExternalUrl(
                        pin.coordinates.lat,
                        pin.coordinates.lng,
                      )}
                      target="_blank"
                      rel="noopener noreferrer"
                      referrerpolicy="no-referrer"
                      class="icon-button borderless map-mini-icon-btn map-card-external-link"
                      aria-label="Open in OpenStreetMap"
                      title="Open in OpenStreetMap"
                    >
                      <Icon name="external-link" size={14} />
                    </a>
                  {/if}
                </div>
              </li>
            {/each}
          </ul>

          {#if links.length > 0}
            <ul class="map-offline-links" aria-label="Pin links">
              {#each links as link (link.id)}
                {@const isLinkSelected = selectedSet.has(link.id)}
                <li
                  class="map-offline-link-item"
                  class:selected={isLinkSelected}
                >
                  <button
                    type="button"
                    class="map-offline-link-btn"
                    aria-pressed={isLinkSelected}
                    onclick={(event) =>
                      handleSelectLink(link.id, event.shiftKey)}
                  >
                    <span
                      class="map-unplaced-dot"
                      style:background={mapColorCss(link.color)}
                    ></span>
                    <span>
                      {pinNameById(link.start)}
                      {link.arrow === "both"
                        ? " ↔ "
                        : link.arrow === "end"
                          ? " → "
                          : " — "}
                      {pinNameById(link.end)}
                      {link.name ? ` (${link.name})` : ""}
                    </span>
                  </button>
                </li>
              {/each}
            </ul>
          {/if}
        {/if}
      </div>
    {/if}

    <MapPropertyPopover
      bind:this={popoverRef}
      {uid}
      canWrite={isWritable}
      {tool}
      selected={selectedObjects}
      allPins={pins}
      contextMenu={canRenderInteractiveMap ? contextMenu : null}
      {propertiesOpen}
      nextPanelCollapsed={canRenderInteractiveMap ? nextPanelCollapsed : true}
      pinAnchorActive={canRenderInteractiveMap && singleSelectedPinId !== null}
      pinPointsVersion={pinPoints}
      style={activeStyle}
      {linkLabel}
      getCard={() => cardEl}
      onCloseContextMenu={closeContextMenu}
      onOpenProperties={() => {
        propertiesOpen = true;
        if (
          selectedObjects.length === 1 &&
          selectedObjects[0]?.kind === "pin"
        ) {
          panPinIntoInspectorView(selectedObjects[0]);
        }
        void tick().then(() => popoverRef?.focusPanel());
      }}
      onCloseProperties={() => {
        propertiesOpen = false;
        surfaceEl?.focus({ preventScroll: true });
      }}
      onCollapseNextPanel={() => {
        nextPanelCollapsed = true;
        surfaceEl?.focus({ preventScroll: true });
      }}
      onApplyStyle={applyStylePatch}
      onChange={handleMapChange}
      onStartLinkFromPin={(pinId) => {
        startLinkFromPin(pinId);
        surfaceEl?.focus({ preventScroll: true });
      }}
      onDuplicateSelected={handleDuplicateSelected}
      onRemoveSelected={handleRemoveSelected}
      onCopyCoordinates={(pin) => void copyPinCoordinates(pin)}
      onOpenLinkedSource={openDocumentReference
        ? handleLinkedSourceOpen
        : undefined}
      onLinkProperty={onlink
        ? (objectId, property, anchor) => onlink(objectId, property, anchor)
        : undefined}
      onUnlinkProperty={onunlink}
      {linkAnchor}
    />

    {#if isWritable && !expanded}
      <div class="map-layout-control">
        <BlockLayoutFooter
          {align}
          fullWidth={blockWidth === "full"}
          resizing={resizeMode}
          hasCustomWidth={blockWidth !== null}
          ariaLabel="Map layout settings"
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
          onStepHeight={stepMapHeight}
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
            ? "Resize map width from left"
            : "Resize map width"}
          title={resizeMode
            ? "Drag or use ←/→ arrow keys to resize map width (double-click to reset, Esc to exit)"
            : "Drag to resize map width (double-click to reset)"}
          getHost={() => slotEl}
          onResize={(width) => {
            blockWidth = width;
            scheduleMapResize();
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
            ? "Resize map width from right"
            : "Resize map width"}
          title={resizeMode
            ? "Drag or use ←/→ arrow keys to resize map width (double-click to reset, Esc to exit)"
            : "Drag to resize map width (double-click to reset)"}
          getHost={() => slotEl}
          onResize={(width) => {
            blockWidth = width;
            scheduleMapResize();
          }}
          onCommit={commitBlockWidth}
          onReset={resetBlockWidth}
        />
      {/if}
      <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
      <div
        class="map-height-handle"
        class:is-resizing={resizeMode}
        role="separator"
        aria-orientation="horizontal"
        aria-label="Resize map height"
        aria-valuemin={MAP_MIN_HEIGHT}
        aria-valuemax={MAP_MAX_HEIGHT}
        aria-valuenow={Math.round(shownHeight)}
        tabindex={resizeMode ? 0 : undefined}
        title={resizeMode
          ? "Drag or use ↑/↓ arrow keys to resize map height (Esc to exit)"
          : "Drag to resize map height"}
        onpointerdown={startHeightDrag}
        onpointermove={moveHeightDrag}
        onpointerup={endHeightDrag}
        onpointercancel={endHeightDrag}
        onkeydown={handleHeightKeydown}
      ></div>
    {/if}

    <p class="visually-hidden" role="status">{statusAnnouncement}</p>
    <span id={`${uid}-key-hint`} class="visually-hidden">
      {entered || expanded
        ? "Inside map; use arrow keys to pan, F to fit pins, M for map layers, P to place a pin, L to link pins, or Escape to exit."
        : "Press Enter to enter the map; use arrow keys to move between blocks."}
    </span>
    {@render linkForm?.()}
  </article>
</div>
