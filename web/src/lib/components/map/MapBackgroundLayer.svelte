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

  export interface RememberedMapViewport {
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

  export function readRememberedMapViewport(
    sectionId: string,
  ): RememberedMapViewport | null {
    const store = readRememberedViewportStore();
    if (sectionId && store.bySection?.[sectionId]) {
      return store.bySection[sectionId];
    }
    return store.last ?? null;
  }

  export function writeRememberedMapViewport(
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
  import type { IControl, Map as MapLibreMap } from "maplibre-gl";
  import { untrack } from "svelte";
  import type { Point } from "@/lib/models/canvas/canvas";
  import {
    BUILDINGS_3D_LAYER_ID,
    clampMapZoom,
    DEFAULT_MAP_ZOOM,
    type MapCameraState,
    type MapCoordinates,
    type MapDisplayConfig,
    type MapScaleUnit,
    type MapViewportBounds,
    type MapViewportFit,
    type ResolvedMapStyle,
    resolveMapStyleSpec,
    SATELLITE_LABELS_LAYER_ID,
    TERRARIUM_ATTRIBUTION,
    TERRARIUM_DEM_SOURCE_ID,
    TERRARIUM_DEM_TILE_URL,
    TERRARIUM_HILLSHADE_LAYER_ID,
  } from "@/lib/models/map/map";
  import {
    applyMapThemeToStyle,
    type MapThemePalette,
    type OriginalLayerPaints,
    readMapThemeFromElement,
  } from "@/lib/models/map/mapTheme";

  interface Props {
    sectionId: string;
    display: MapDisplayConfig;
    active: boolean;
    online: boolean;
    canWrite: boolean;
    initialFit: MapViewportFit;
    boundsSignature: string;
    hostEl: HTMLElement | null;
    onCameraChange: (camera: MapCameraState) => void;
    onRenderFrame?: () => void;
    onReadyChange?: (ready: boolean) => void;
    onWebglUnavailable?: (unavailable: boolean) => void;
  }

  let {
    sectionId,
    display,
    active,
    online,
    canWrite,
    initialFit,
    boundsSignature,
    hostEl,
    onCameraChange,
    onRenderFrame,
    onReadyChange,
    onWebglUnavailable,
  }: Props = $props();

  type MapLibreNamespace = typeof import("maplibre-gl");

  const ATTRIBUTION_INITIAL_DISPLAY_MS = 5000;
  const VIEWPORT_REMEMBER_DEBOUNCE_MS = 250;

  let containerEl = $state<HTMLDivElement | null>(null);
  let mapInstance: MapLibreMap | null = null;
  let mapLibreRef: MapLibreNamespace | null = null;
  let mapReady = $state(false);
  let styleReady = $state(false);
  let darkTheme = $state(isDarkThemeActive());
  let themeVersion = $state(0);

  let appliedStyleKey: string | null = null;
  let appliedPaletteKey: string | null = null;
  let appliedDecorationKey: string | null = null;
  const originalLayerPaints: OriginalLayerPaints = new Map();
  let scaleControlRef: IControl | null = null;
  let appliedScaleUnit: MapScaleUnit = "none";
  let prevTilt3d: boolean | null = null;
  let userControlledViewport = false;
  let lastFittedSignature = "";
  let syncingCamera = false;
  let pendingStepZoom: number | null = null;
  let activeStepToken = 0;
  let startingZoomEase = false;
  let lastResizedWidth = -1;
  let lastResizedHeight = -1;
  let rememberTimer: ReturnType<typeof setTimeout> | null = null;
  let lastRememberedKey = "";
  let collapseAttributionFn: (() => void) | null = null;
  let needsRenderFlush = false;
  let moveEmitCount = 0;
  let destroyed = false;
  let savedCamera: {
    sectionId: string;
    center: [number, number];
    zoom: number;
    bearing: number;
    pitch: number;
    userControlled: boolean;
    lastFittedSignature: string;
  } | null = null;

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

  function resolveMapLibre(
    mod: MapLibreNamespace & { default?: MapLibreNamespace },
  ): MapLibreNamespace {
    return mod.default && typeof mod.default.Map === "function"
      ? mod.default
      : mod;
  }

  function resolveActiveStyle(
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
        cfg.mapTheme === "auto" || effectiveDark === appDark ? hostEl : null;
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

  function decorationKeyFor(
    cfg: MapDisplayConfig,
    styleMeta: ResolvedMapStyle,
  ): string {
    return `${cfg.projection}|${cfg.basemap}|${cfg.labels ? "1" : "0"}|${cfg.buildings3d ? "1" : "0"}|${cfg.terrain ? "1" : "0"}|${styleMeta.isDark ? "1" : "0"}`;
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

  function readCameraState(instance: MapLibreMap | null): MapCameraState | null {
    if (!instance) return null;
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
    const width = Math.floor(containerEl?.clientWidth ?? 0) || 640;
    const height = Math.floor(containerEl?.clientHeight ?? 0) || 420;
    const terrain =
      Boolean(instance.getTerrain?.()) || untrack(() => display.terrain);
    return {
      center: { lat: clampLat(center.lat), lng: wrapLng(center.lng) },
      zoom,
      bearing: instance.getBearing?.() ?? 0,
      pitch: instance.getPitch?.() ?? 0,
      projection: untrack(() => display.projection),
      width,
      height,
      ...(terrain ? { terrain: true } : {}),
    };
  }

  function emitCamera(instance: MapLibreMap | null = mapInstance): void {
    const cam = readCameraState(instance);
    if (cam) {
      moveEmitCount += 1;
      onCameraChange(cam);
    }
  }

  function clearRememberTimer(): void {
    if (rememberTimer !== null) {
      clearTimeout(rememberTimer);
      rememberTimer = null;
    }
  }

  function rememberViewport(instance: MapLibreMap | null): void {
    clearRememberTimer();
    if (!instance || syncingCamera || !userControlledViewport) return;
    const center = instance.getCenter?.();
    const zoom = instance.getZoom?.();
    if (
      !center ||
      !Number.isFinite(center.lat) ||
      !Number.isFinite(center.lng) ||
      typeof zoom !== "number" ||
      !Number.isFinite(zoom)
    ) {
      return;
    }
    const bearing = instance.getBearing?.() ?? 0;
    const pitch = instance.getPitch?.() ?? 0;
    const key = `${sectionId}|${center.lng.toFixed(6)}|${center.lat.toFixed(6)}|${zoom.toFixed(2)}|${bearing.toFixed(1)}|${pitch.toFixed(1)}`;
    if (key === lastRememberedKey) return;
    lastRememberedKey = key;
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
    clearRememberTimer();
    rememberTimer = setTimeout(() => {
      rememberTimer = null;
      if (!destroyed && mapInstance === instance) {
        rememberViewport(instance);
      }
    }, VIEWPORT_REMEMBER_DEBOUNCE_MS);
  }

  function fitPadding(): {
    top: number;
    right: number;
    bottom: number;
    left: number;
  } {
    const width = containerEl?.clientWidth || 640;
    const height = containerEl?.clientHeight || 420;
    const topBase = canWrite ? 104 : 64;
    const maxVertical = Math.max(24, Math.floor((height - 48) / 2));
    const maxHorizontal = Math.max(24, Math.floor((width - 48) / 2));
    return {
      top: Math.min(topBase, maxVertical),
      right: Math.min(68, maxHorizontal),
      bottom: Math.min(64, maxVertical),
      left: Math.min(68, maxHorizontal),
    };
  }

  function attachAttributionBehavior(
    instance: MapLibreMap,
    container: HTMLElement,
  ): { collapseOnInteraction: () => void; cleanup: () => void } {
    const attribEl = container.querySelector<HTMLElement>(
      ".maplibregl-ctrl-attrib",
    );
    const summaryEl = attribEl?.querySelector<HTMLElement>(
      ".maplibregl-ctrl-attrib-button",
    );
    if (!attribEl || !summaryEl) {
      return {
        collapseOnInteraction: () => {},
        cleanup: () => {},
      };
    }

    let initialHoldActive = true;
    let initialTimerStarted = false;
    let pinnedOpen = false;
    let hoverActive = false;
    let focusActive = false;
    let hovered = false;
    let focused = false;
    let restoringSummaryFocus = false;
    let collapseTimer: ReturnType<typeof setTimeout> | null = null;

    const clearCollapseTimer = (): void => {
      if (collapseTimer !== null) {
        clearTimeout(collapseTimer);
        collapseTimer = null;
      }
    };

    const setExpanded = (open: boolean): void => {
      if (attribEl.classList.contains("maplibregl-attrib-empty")) {
        attribEl.classList.remove("maplibregl-compact-show");
        attribEl.removeAttribute("open");
        summaryEl.setAttribute("aria-expanded", "false");
        return;
      }
      attribEl.classList.toggle("maplibregl-compact-show", open);
      if (open) attribEl.setAttribute("open", "");
      else attribEl.removeAttribute("open");
      summaryEl.setAttribute("aria-expanded", String(open));
    };

    const sync = (): void => {
      setExpanded(initialHoldActive || pinnedOpen || hoverActive || focusActive);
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
      clearCollapseTimer();
      initialHoldActive = false;
      pinnedOpen = false;
      hoverActive = false;
      focusActive = false;
      sync();
    };

    const stopPointer = (event: PointerEvent): void => {
      event.stopPropagation();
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
      const currentlyShown = attribEl.classList.contains(
        "maplibregl-compact-show",
      );
      clearCollapseTimer();
      if (initialHoldActive || pinnedOpen) {
        initialHoldActive = false;
        pinnedOpen = false;
        hoverActive = false;
        focusActive = false;
      } else if (!currentlyShown || event.detail > 0) {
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
      const expanded = attribEl.classList.contains("maplibregl-compact-show");
      if (!expanded || (!hovered && !focused)) return;
      event.preventDefault();
      event.stopPropagation();
      clearCollapseTimer();
      initialHoldActive = false;
      pinnedOpen = false;
      hoverActive = false;
      focusActive = false;
      const activeEl = document.activeElement;
      const focusInside =
        activeEl instanceof Node &&
        attribEl.contains(activeEl) &&
        activeEl !== summaryEl;
      sync();
      if (focusInside) {
        restoringSummaryFocus = true;
        try {
          summaryEl.focus({ preventScroll: true });
        } finally {
          restoringSummaryFocus = false;
        }
      }
    };

    const handleData = (): void => {
      startInitialTimerIfReady();
      if (!attribEl.classList.contains("maplibregl-attrib-empty")) sync();
    };

    attribEl.addEventListener("pointerdown", stopPointer);
    attribEl.addEventListener("pointerenter", handlePointerEnter);
    attribEl.addEventListener("pointerleave", handlePointerLeave);
    attribEl.addEventListener("focusin", handleFocusIn);
    attribEl.addEventListener("focusout", handleFocusOut);
    summaryEl.addEventListener("click", handleSummaryClick, true);
    document.addEventListener("keydown", handleEscape, true);

    instance.on("styledata", handleData);
    instance.on("sourcedata", handleData);
    instance.on("load", handleData);

    sync();
    startInitialTimerIfReady();

    return {
      collapseOnInteraction,
      cleanup: () => {
        clearCollapseTimer();
        attribEl.removeEventListener("pointerdown", stopPointer);
        attribEl.removeEventListener("pointerenter", handlePointerEnter);
        attribEl.removeEventListener("pointerleave", handlePointerLeave);
        attribEl.removeEventListener("focusin", handleFocusIn);
        attribEl.removeEventListener("focusout", handleFocusOut);
        summaryEl.removeEventListener("click", handleSummaryClick, true);
        document.removeEventListener("keydown", handleEscape, true);
      },
    };
  }

  export function getCamera(): MapCameraState | null {
    return readCameraState(mapInstance);
  }

  export function isReady(): boolean {
    return mapReady;
  }

  export function isUserControlled(): boolean {
    return userControlledViewport;
  }

  export function setUserControlled(controlled: boolean): void {
    userControlledViewport = controlled;
  }

  export function collapseAttribution(): void {
    collapseAttributionFn?.();
  }

  export function project(coords: MapCoordinates): Point | null {
    const instance = mapInstance;
    if (!instance || typeof instance.project !== "function") return null;
    const pt = instance.project([coords.lng, coords.lat]);
    if (!pt || !Number.isFinite(pt.x) || !Number.isFinite(pt.y)) return null;
    return { x: pt.x, y: pt.y };
  }

  export function unproject(screen: Point): MapCoordinates | null {
    const instance = mapInstance;
    if (!instance || typeof instance.unproject !== "function") return null;
    const ll = instance.unproject([screen.x, screen.y]);
    if (!ll || !Number.isFinite(ll.lat) || !Number.isFinite(ll.lng)) {
      return null;
    }
    return { lat: clampLat(ll.lat), lng: wrapLng(ll.lng) };
  }

  export function getBounds(): MapViewportBounds | null {
    const instance = mapInstance;
    if (!instance || typeof instance.getBounds !== "function") return null;
    try {
      const b = instance.getBounds();
      if (!b) return null;
      const west = b.getWest();
      const south = b.getSouth();
      const east = b.getEast();
      const north = b.getNorth();
      if (
        !Number.isFinite(west) ||
        !Number.isFinite(south) ||
        !Number.isFinite(east) ||
        !Number.isFinite(north)
      ) {
        return null;
      }
      return {
        west: wrapLng(west),
        south: clampLat(south),
        east: wrapLng(east),
        north: clampLat(north),
      };
    } catch {
      return null;
    }
  }

  export function panBy(dx: number, dy: number, animate = false): void {
    const instance = mapInstance;
    if (!instance || typeof instance.panBy !== "function") return;
    if (dx === 0 && dy === 0) return;
    userControlledViewport = true;
    pendingStepZoom = null;
    collapseAttributionFn?.();
    const duration = animate && !prefersReducedMotion() ? 120 : 0;
    if (duration === 0) needsRenderFlush = true;
    const prevEmitCount = moveEmitCount;
    instance.panBy([dx, dy], { duration });
    if (duration === 0 && moveEmitCount === prevEmitCount) {
      emitCamera(instance);
    }
    scheduleRememberViewport(instance);
  }

  export function zoomTo(
    nextZoom: number,
    aroundScreen?: Point,
    animate = false,
  ): void {
    const instance = mapInstance;
    if (!instance) return;
    const clamped = clampMapZoom(nextZoom);
    userControlledViewport = true;
    pendingStepZoom = null;
    collapseAttributionFn?.();
    let around: ReturnType<MapLibreMap["unproject"]> | undefined;
    if (
      display.projection !== "globe" &&
      aroundScreen &&
      typeof instance.unproject === "function"
    ) {
      around = instance.unproject([aroundScreen.x, aroundScreen.y]);
    }
    const duration = animate && !prefersReducedMotion() ? 180 : 0;
    if (duration === 0) needsRenderFlush = true;
    const prevEmitCount = moveEmitCount;
    if (typeof instance.easeTo === "function") {
      instance.easeTo({
        zoom: clamped,
        ...(around ? { around } : {}),
        duration,
      });
    } else {
      instance.jumpTo({ zoom: clamped });
    }
    if (duration === 0 && moveEmitCount === prevEmitCount) {
      emitCamera(instance);
    }
    scheduleRememberViewport(instance);
  }

  export function stepZoom(direction: 1 | -1): void {
    const instance = mapInstance;
    if (!instance) return;
    userControlledViewport = true;
    collapseAttributionFn?.();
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
      emitCamera(instance);
      rememberViewport(instance);
    }
  }

  export function resetZoom(): void {
    const instance = mapInstance;
    if (!instance) return;
    userControlledViewport = true;
    collapseAttributionFn?.();
    const targetZoom = DEFAULT_MAP_ZOOM;
    if (
      pendingStepZoom === null &&
      Math.abs(instance.getZoom() - targetZoom) < 1e-6
    ) {
      return;
    }
    const token = ++activeStepToken;
    pendingStepZoom = targetZoom;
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
      emitCamera(instance);
      rememberViewport(instance);
    }
  }

  export function rotatePitchBy(
    deltaBearing: number,
    deltaPitch: number,
  ): void {
    const instance = mapInstance;
    if (!instance || !display.tilt3d) return;
    userControlledViewport = true;
    collapseAttributionFn?.();
    const currentBearing = instance.getBearing?.() ?? 0;
    const currentPitch = instance.getPitch?.() ?? 0;
    const nextBearing =
      ((((currentBearing + deltaBearing + 180) % 360) + 360) % 360) - 180;
    const nextPitch = Math.min(60, Math.max(0, currentPitch + deltaPitch));
    needsRenderFlush = true;
    const prevEmitCount = moveEmitCount;
    instance.jumpTo({ bearing: nextBearing, pitch: nextPitch });
    if (moveEmitCount === prevEmitCount) emitCamera(instance);
    scheduleRememberViewport(instance);
  }

  export function resetNorthAndTilt(): void {
    const instance = mapInstance;
    if (!instance) return;
    userControlledViewport = true;
    collapseAttributionFn?.();
    if (!prefersReducedMotion() && typeof instance.easeTo === "function") {
      instance.easeTo({ bearing: 0, pitch: 0, duration: 220 });
    } else {
      instance.jumpTo({ bearing: 0, pitch: 0 });
      emitCamera(instance);
      rememberViewport(instance);
    }
  }

  export function jumpToCamera(options: {
    center?: [number, number];
    zoom?: number;
    bearing?: number;
    pitch?: number;
  }): void {
    const instance = mapInstance;
    if (!instance) return;
    userControlledViewport = true;
    pendingStepZoom = null;
    needsRenderFlush = true;
    const prevEmitCount = moveEmitCount;
    instance.jumpTo(options);
    if (moveEmitCount === prevEmitCount) emitCamera(instance);
    scheduleRememberViewport(instance);
  }

  export function flushFrame(): void {
    if (!needsRenderFlush) return;
    needsRenderFlush = false;
    const instance = mapInstance;
    if (!instance || typeof instance.redraw !== "function") return;
    instance.redraw();
  }

  export function fitToFit(
    fit: MapViewportFit,
    animate: boolean,
    forceDefaultEmpty = false,
  ): void {
    const instance = mapInstance;
    if (!instance) return;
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
          remembered && display.tilt3d ? (remembered.bearing ?? 0) : 0;
        const pitch = display.tilt3d ? (remembered?.pitch ?? 45) : 0;
        if (duration > 0 && typeof instance.easeTo === "function") {
          instance.easeTo({ center, zoom, bearing, pitch, duration });
        } else {
          instance.jumpTo({ center, zoom, bearing, pitch });
        }
      }
      lastFittedSignature = boundsSignature;
    } finally {
      syncingCamera = false;
    }
    emitCamera(instance);
    if (forceDefaultEmpty && fit.kind === "empty") {
      writeRememberedMapViewport(sectionId, {
        lng: fit.center[0],
        lat: fit.center[1],
        zoom: fit.zoom,
      });
    }
  }

  export function resize(force = false): void {
    const instance = mapInstance;
    if (!instance || typeof instance.resize !== "function") return;
    const width = containerEl?.clientWidth ?? 0;
    const height = containerEl?.clientHeight ?? 0;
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
    needsRenderFlush = false;
    instance.resize();
    instance.redraw?.();
    emitCamera(instance);
  }

  $effect(() => {
    if (typeof window === "undefined" || typeof document === "undefined") {
      return;
    }
    const syncTheme = () => {
      darkTheme = isDarkThemeActive();
      themeVersion += 1;
    };
    const mq =
      typeof window.matchMedia === "function"
        ? window.matchMedia("(prefers-color-scheme: dark)")
        : null;
    mq?.addEventListener?.("change", syncTheme);
    const observer =
      typeof MutationObserver !== "undefined"
        ? new MutationObserver(syncTheme)
        : null;
    observer?.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class", "style", "data-theme"],
    });
    const meta = document.head?.querySelector('meta[name="color-scheme"]');
    if (meta) {
      observer?.observe(meta, {
        attributes: true,
        attributeFilter: ["content"],
      });
    }
    return () => {
      mq?.removeEventListener?.("change", syncTheme);
      observer?.disconnect();
    };
  });

  $effect(() => {
    destroyed = false;
    if (!online || !active) {
      mapReady = false;
      styleReady = false;
      appliedStyleKey = null;
      appliedDecorationKey = null;
      onReadyChange?.(false);
      return;
    }
    const container = containerEl;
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
        const fit = untrack(() => initialFit);
        const cfg = untrack(() => display);
        const rememberedInitial =
          !restored && fit.kind === "empty"
            ? readRememberedMapViewport(currentSectionId)
            : null;
        const initialCenter: [number, number] = restored
          ? restored.center
          : fit.kind === "bounds"
            ? [
                (fit.bounds[0][0] + fit.bounds[1][0]) / 2,
                (fit.bounds[0][1] + fit.bounds[1][1]) / 2,
              ]
            : rememberedInitial
              ? [rememberedInitial.lng, rememberedInitial.lat]
              : fit.center;
        const initialZoom = restored
          ? restored.zoom
          : fit.kind === "bounds"
            ? DEFAULT_MAP_ZOOM
            : rememberedInitial
              ? rememberedInitial.zoom
              : fit.zoom;
        const initialBearing = restored
          ? restored.bearing
          : rememberedInitial && cfg.tilt3d
            ? (rememberedInitial.bearing ?? 0)
            : 0;
        const initialPitch = restored
          ? restored.pitch
          : rememberedInitial &&
              cfg.tilt3d &&
              rememberedInitial.pitch !== undefined
            ? rememberedInitial.pitch
            : cfg.tilt3d
              ? 45
              : 0;
        const initialActive = untrack(() =>
          resolveActiveStyle(cfg, darkTheme),
        );

        let instance: MapLibreMap;
        try {
          instance = new maplibregl.Map({
            container,
            style: initialActive.styleSpec.style,
            center: initialCenter,
            zoom: initialZoom,
            minZoom: MIN_MAP_ZOOM,
            maxZoom: MAX_MAP_ZOOM,
            bearing: initialBearing,
            pitch: initialPitch,
            maxPitch: cfg.tilt3d ? 60 : 0,
            interactive: false,
            dragPan: false,
            dragRotate: false,
            pitchWithRotate: false,
            touchPitch: false,
            touchZoomRotate: false,
            scrollZoom: false,
            boxZoom: false,
            doubleClickZoom: false,
            keyboard: false,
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

          const syncStyleDecorations = (): void => {
            styleReady = true;
            originalLayerPaints.clear();
            appliedPaletteKey = null;
            const liveCfg = untrack(() => display);
            const liveActive = untrack(() =>
              resolveActiveStyle(liveCfg, darkTheme),
            );
            appliedDecorationKey = decorationKeyFor(
              liveCfg,
              liveActive.styleSpec,
            );
            applyStyleDecorations(instance, liveCfg, liveActive.styleSpec);
            if (liveActive.palette) {
              applyMapThemeToStyle(
                instance,
                liveActive.palette,
                originalLayerPaints,
              );
              appliedPaletteKey = JSON.stringify(liveActive.palette);
            }
            emitCamera(instance);
          };
          instance.on("style.load", syncStyleDecorations);

          instance.addControl(
            new maplibregl.AttributionControl({ compact: true }),
            "bottom-right",
          );
          const attribution = attachAttributionBehavior(instance, container);
          cleanupAttribution = attribution.cleanup;
          collapseAttributionFn = attribution.collapseOnInteraction;
        } catch {
          if (!cancelled) {
            mapReady = false;
            onReadyChange?.(false);
            onWebglUnavailable?.(true);
          }
          return;
        }

        const handleMove = (): void => {
          emitCamera(instance);
        };
        const handleRender = (): void => {
          needsRenderFlush = false;
          onRenderFrame?.();
        };
        instance.on("move", handleMove);
        instance.on("zoom", handleMove);
        instance.on("rotate", handleMove);
        instance.on("pitch", handleMove);
        instance.on("projectiontransition", handleMove);
        instance.on("terrain", handleMove);
        instance.on("resize", handleMove);
        instance.on("render", handleRender);
        instance.on("moveend", () => {
          rememberViewport(instance);
          emitCamera(instance);
        });
        instance.on("zoomend", (event) => {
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
          rememberViewport(instance);
          emitCamera(instance);
        });

        mountedMap = instance;
        mapInstance = instance;
        mapLibreRef = maplibregl;
        appliedStyleKey = initialActive.styleSpec.key;
        appliedDecorationKey = null;
        prevTilt3d = cfg.tilt3d;
        pendingStepZoom = null;
        lastResizedWidth = container.clientWidth || -1;
        lastResizedHeight = container.clientHeight || -1;
        userControlledViewport = restored ? restored.userControlled : false;
        lastFittedSignature = restored ? restored.lastFittedSignature : "";
        savedCamera = null;
        styleReady =
          typeof instance.isStyleLoaded !== "function" ||
          Boolean(instance.isStyleLoaded());
        mapReady = true;
        onWebglUnavailable?.(false);
        onReadyChange?.(true);
        if (restored?.userControlled) {
          emitCamera(instance);
        } else {
          fitToFit(fit, false);
        }
      })
      .catch(() => {
        if (!cancelled) {
          mapReady = false;
          onReadyChange?.(false);
          onWebglUnavailable?.(true);
        }
      });

    return () => {
      cancelled = true;
      destroyed = true;
      needsRenderFlush = false;
      clearRememberTimer();
      mapReady = false;
      styleReady = false;
      appliedStyleKey = null;
      appliedPaletteKey = null;
      appliedDecorationKey = null;
      originalLayerPaints.clear();
      prevTilt3d = null;
      if (mountedMap && untrack(() => online)) {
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
      cleanupAttribution?.();
      cleanupAttribution = null;
      if (mountedMap) {
        rememberViewport(mountedMap);
        mountedMap.remove();
      }
      if (mapInstance === mountedMap) {
        mapInstance = null;
        mapLibreRef = null;
        collapseAttributionFn = null;
      }
      onReadyChange?.(false);
    };
  });

  $effect(() => {
    if (!mapReady || !containerEl || typeof ResizeObserver === "undefined") {
      return;
    }
    const observer = new ResizeObserver(() => {
      resize();
      if (!userControlledViewport) {
        untrack(() => fitToFit(initialFit, false));
      }
    });
    observer.observe(containerEl);
    return () => observer.disconnect();
  });

  $effect(() => {
    void themeVersion;
    if (!mapReady || !mapInstance) return;
    const activeStyle = resolveActiveStyle(display, darkTheme);
    if (activeStyle.styleSpec.key !== appliedStyleKey) {
      originalLayerPaints.clear();
      appliedStyleKey = activeStyle.styleSpec.key;
      appliedPaletteKey = null;
      appliedDecorationKey = null;
      styleReady = false;
      mapInstance.setStyle(activeStyle.styleSpec.style);
      return;
    }
    if (activeStyle.palette) {
      const nextKey = JSON.stringify(activeStyle.palette);
      if (nextKey === appliedPaletteKey) return;
      applyMapThemeToStyle(mapInstance, activeStyle.palette, originalLayerPaints);
      appliedPaletteKey = nextKey;
    }
  });

  $effect(() => {
    if (!mapReady || !styleReady || !mapInstance) return;
    const cfg = display;
    const activeStyle = resolveActiveStyle(cfg, darkTheme);
    const key = decorationKeyFor(cfg, activeStyle.styleSpec);
    if (key === appliedDecorationKey) return;
    appliedDecorationKey = key;
    const instance = mapInstance;
    untrack(() => {
      applyStyleDecorations(instance, cfg, activeStyle.styleSpec);
      emitCamera(instance);
    });
  });

  $effect(() => {
    if (!mapReady || !mapInstance) return;
    const enabled = display.tilt3d;
    mapInstance.setMaxPitch?.(enabled ? 60 : 0);
    if (prevTilt3d !== null && prevTilt3d !== enabled) {
      const currentPitch = mapInstance.getPitch?.() ?? 0;
      const currentBearing = mapInstance.getBearing?.() ?? 0;
      if (enabled && currentPitch < 5) {
        if (
          !prefersReducedMotion() &&
          typeof mapInstance.easeTo === "function"
        ) {
          mapInstance.easeTo({ pitch: 45, duration: 240 });
        } else {
          mapInstance.jumpTo({ pitch: 45 });
          emitCamera(mapInstance);
        }
      } else if (
        !enabled &&
        (currentPitch > 0.5 || Math.abs(currentBearing) > 0.5)
      ) {
        if (
          !prefersReducedMotion() &&
          typeof mapInstance.easeTo === "function"
        ) {
          mapInstance.easeTo({ pitch: 0, bearing: 0, duration: 200 });
        } else {
          mapInstance.jumpTo({ pitch: 0, bearing: 0 });
          emitCamera(mapInstance);
        }
      }
    }
    prevTilt3d = enabled;
  });

  $effect(() => {
    const instance = mapInstance;
    const maplibregl = mapLibreRef;
    if (!mapReady || !instance || !maplibregl) return;
    const unit = display.scale;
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
    const sig = boundsSignature;
    if (!mapReady || !mapInstance) return;
    untrack(() => {
      if (userControlledViewport) return;
      if (sig !== lastFittedSignature) {
        fitToFit(initialFit, false);
      }
    });
  });
</script>

<div class="map-bg-layer" aria-hidden="true">
  <div bind:this={containerEl} class="map-card-canvas"></div>
</div>
