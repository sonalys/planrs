<script lang="ts">
  import Icon from "@/lib/components/common/Icon.svelte";
  import type { CanvasObject, Point, Viewport } from "@/lib/models/canvas/canvas";
  import {
    builtinMapPinIconName,
    formatCoordinates,
    MAP_PIN_DOT_SIZE,
    MAP_PIN_FULL_SIZE,
    type MapColor,
    type MapLodCluster,
    mapColorCss,
  } from "@/lib/models/map/map";
  import { resolvePinContrastInk } from "@/lib/models/map/mapTheme";

  interface Props {
    pins: readonly CanvasObject[];
    clusters: ReadonlyArray<{ cluster: MapLodCluster; screen: Point }>;
    viewport: Viewport;
    selectionSet: ReadonlySet<string>;
    movingShapeIds?: ReadonlySet<string>;
    moveOffset: { dx: number; dy: number } | null;
    showLabels: boolean;
    hostEl: HTMLElement | null;
    darkTheme?: boolean;
    onClusterClick: (cluster: MapLodCluster) => void;
  }

  let {
    pins,
    clusters,
    viewport,
    selectionSet,
    movingShapeIds,
    moveOffset,
    showLabels,
    hostEl,
    darkTheme = false,
    onClusterClick,
  }: Props = $props();

  const PIN_PATH = "M19 42 L7.89 27.52 A14 14 0 1 1 30.11 27.52 Z";

  const contrastByColor = $derived.by(() => {
    const map = new Map<MapColor, "#000000" | "#ffffff">();
    const computed =
      hostEl && typeof getComputedStyle === "function"
        ? getComputedStyle(hostEl)
        : null;
    for (const pin of pins) {
      const color = pin.pin?.color ?? pin.stroke;
      if (map.has(color)) continue;
      map.set(color, resolvePinContrastInk(color, hostEl, darkTheme, computed));
    }
    return map;
  });

  function clusterSizeTier(count: number): "sm" | "md" | "lg" {
    if (count >= 100) return "lg";
    if (count >= 10) return "md";
    return "sm";
  }

  function hasAnyLinkedProperty(pin: CanvasObject): boolean {
    const links = pin.pin?.links;
    if (!links) return false;
    for (const _ in links) return true;
    return false;
  }

  function pinScreenPosition(pin: CanvasObject): Point {
    const isMoving = Boolean(moveOffset && movingShapeIds?.has(pin.id));
    const dx = isMoving && moveOffset ? moveOffset.dx : 0;
    const dy = isMoving && moveOffset ? moveOffset.dy : 0;
    const mode = pin.pin?.lodMode ?? "full";
    const dims = mode === "dot" ? MAP_PIN_DOT_SIZE : MAP_PIN_FULL_SIZE;
    const tipWorldX = pin.x + dx + dims.tipX / Math.max(1e-6, viewport.zoom);
    const tipWorldY = pin.y + dy + dims.tipY / Math.max(1e-6, viewport.zoom);
    return {
      x: tipWorldX * viewport.zoom + viewport.x,
      y: tipWorldY * viewport.zoom + viewport.y,
    };
  }
</script>

<div class="map-pin-layer">
  {#each pins as pin (pin.id)}
    {@const meta = pin.pin}
    {#if meta}
      {@const mode = meta.lodMode ?? "full"}
      {@const isDot = mode === "dot"}
      {@const isSelected = selectionSet.has(pin.id)}
      {@const pos = pinScreenPosition(pin)}
      {@const color = meta.color}
      {@const fg = contrastByColor.get(color) ?? "#ffffff"}
      {@const builtinIcon = builtinMapPinIconName(meta.icon)}
      {@const linked = hasAnyLinkedProperty(pin)}
      {@const label =
        !isDot && showLabels && meta.label ? meta.label : ""}
      {@const ariaLabel = pin.text
        ? `Pin: ${pin.text}`
        : meta.coordinates
          ? `Pin at ${formatCoordinates(meta.coordinates.lat, meta.coordinates.lng)}`
          : "Map pin"}
      <div
        class="map-pin-marker map-canvas-pin"
        class:is-dot={isDot}
        class:selected={isSelected}
        data-map-pin-id={pin.id}
        data-map-color={color}
        data-lod={mode}
        aria-label={ariaLabel}
        style:--map-pin-bg={mapColorCss(color)}
        style:--map-pin-fg={fg}
        style:transform={isDot
          ? `translate3d(${pos.x - 10}px, ${pos.y - 10}px, 0px)`
          : `translate3d(${pos.x - 19}px, ${pos.y - 42}px, 0px)`}
      >
        {#if !isDot}
          <span class="map-pin-body">
            <svg
              class="map-pin-shape"
              viewBox="0 0 38 47"
              width="38"
              height="47"
              aria-hidden="true"
            >
              <path
                class="map-pin-shadow"
                d={PIN_PATH}
                transform="translate(0 1.5)"
              />
              <path class="map-pin-selection-ring" d={PIN_PATH} />
              <path class="map-pin-border" d={PIN_PATH} />
              <path class="map-pin-fill" d={PIN_PATH} />
            </svg>
            <span class="map-pin-head">
              <span
                class="map-pin-glyph"
                class:is-emoji={builtinIcon === null}
              >
                {#if builtinIcon}
                  <Icon name={builtinIcon} size={20} />
                {:else}
                  {meta.icon}
                {/if}
              </span>
              {#if linked}
                <span class="map-pin-linked-dot" aria-hidden="true">
                  <Icon name="link" size={9} />
                </span>
              {/if}
            </span>
          </span>
          {#if label !== ""}
            <span class="map-pin-label">{label}</span>
          {/if}
        {/if}
      </div>
    {/if}
  {/each}

  {#each clusters as entry (entry.cluster.id)}
    <button
      type="button"
      tabindex="-1"
      class="map-cluster-marker map-canvas-cluster"
      data-map-cluster-id={entry.cluster.id}
      data-cluster-size={clusterSizeTier(entry.cluster.count)}
      aria-label={entry.cluster.ariaLabel}
      title={`${entry.cluster.ariaLabel} — click to zoom in`}
      style:transform={`translate3d(${entry.screen.x}px, ${entry.screen.y}px, 0px) translate(-50%, -50%)`}
      onpointerdown={(event) => event.stopPropagation()}
      onclick={(event) => {
        event.stopPropagation();
        onClusterClick(entry.cluster);
      }}
    >
      {entry.cluster.count}
    </button>
  {/each}
</div>
