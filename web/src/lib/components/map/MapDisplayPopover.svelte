<script lang="ts">
  import FloatingMenu from '@/lib/components/common/FloatingMenu.svelte'
  import Icon from '@/lib/components/common/Icon.svelte'
  import {
    isDefaultMapDisplay,
    isRasterBasemap,
    MAP_BASEMAP_OPTIONS,
    type MapBasemap,
    type MapDisplayConfig,
    type MapProjection,
    type MapScaleUnit,
    type MapThemeMode,
    supportsMapThemeOverride,
  } from '@/lib/models/map/map'

  /**
   * Anchored Map display configuration popover (DR-0106, DR-0107,
   * FR-MAP-041–FR-MAP-045). Hosted on the shared `FloatingMenu` component for
   * unified top-layer positioning, blur/outside/Escape dismissal, and theme
   * tokens.
   */
  interface Props {
    anchor: HTMLElement | null
    display: MapDisplayConfig
    canWrite: boolean
    hasReaderOverride: boolean
    onChange: (patch: Partial<MapDisplayConfig>) => void
    onReset: () => void
    onclose: () => void
  }

  let {
    anchor,
    display,
    canWrite,
    hasReaderOverride,
    onChange,
    onReset,
    onclose,
  }: Props = $props()

  const uid = $props.id()

  const TONE_OPTIONS: ReadonlyArray<{ value: MapThemeMode; label: string }> = [
    { value: 'auto', label: 'Auto' },
    { value: 'light', label: 'Light' },
    { value: 'dark', label: 'Dark' },
  ]

  const PROJECTION_OPTIONS: ReadonlyArray<{
    value: MapProjection
    label: string
  }> = [
    { value: 'mercator', label: 'Flat' },
    { value: 'globe', label: 'Globe' },
  ]

  const SCALE_OPTIONS: ReadonlyArray<{ value: MapScaleUnit; label: string }> = [
    { value: 'none', label: 'Off' },
    { value: 'metric', label: 'Metric' },
    { value: 'imperial', label: 'Imperial' },
  ]

  const showToneControl = $derived(supportsMapThemeOverride(display.basemap))
  const rasterStyle = $derived(isRasterBasemap(display.basemap))
  const isTopo = $derived(display.basemap === 'topo')
  const showReset = $derived(
    canWrite ? !isDefaultMapDisplay(display) : hasReaderOverride,
  )

  function selectBasemap(basemap: MapBasemap): void {
    if (basemap !== display.basemap) onChange({ basemap })
  }

  function selectTone(mapTheme: MapThemeMode): void {
    if (mapTheme !== display.mapTheme) onChange({ mapTheme })
  }

  function selectProjection(projection: MapProjection): void {
    if (projection !== display.projection) onChange({ projection })
  }

  function selectScale(scale: MapScaleUnit): void {
    if (scale !== display.scale) onChange({ scale })
  }
</script>

<FloatingMenu
  class="map-display-popover"
  {anchor}
  placement="top-start"
  gap={8}
  mode="dialog"
  initialFocus="container"
  restoreFocus="escape"
  ariaLabelledBy={`${uid}-title`}
  {onclose}
>
  <div class="map-display-head">
    <div class="map-display-head-copy">
      <strong id={`${uid}-title`}>Map display</strong>
      {#if !canWrite}
        <span class="map-display-scope">Local view only</span>
      {/if}
    </div>
    <button
      type="button"
      class="map-display-close"
      aria-label="Close map display options"
      title="Close (Esc)"
      onclick={onclose}
    >
      <Icon name="close" size={13} />
    </button>
  </div>

  <div class="map-display-section">
    <span class="map-display-label" id={`${uid}-basemap`}>Basemap</span>
    <div
      class="map-display-basemaps"
      role="group"
      aria-labelledby={`${uid}-basemap`}
    >
      {#each MAP_BASEMAP_OPTIONS as option (option.value)}
        <button
          type="button"
          class="map-display-basemap-btn"
          class:active={display.basemap === option.value}
          data-basemap={option.value}
          aria-pressed={display.basemap === option.value}
          title={option.description}
          onclick={() => selectBasemap(option.value)}
        >
          <span
            class={`map-display-swatch swatch-${option.value}`}
            aria-hidden="true"
          ></span>
          <span>{option.label}</span>
        </button>
      {/each}
    </div>
  </div>

  {#if showToneControl}
    <div class="map-display-section">
      <span class="map-display-label" id={`${uid}-tone`}>Map tone</span>
      <div
        class="map-display-segmented"
        role="group"
        aria-labelledby={`${uid}-tone`}
      >
        {#each TONE_OPTIONS as option (option.value)}
          <button
            type="button"
            class="map-display-segment"
            class:active={display.mapTheme === option.value}
            aria-pressed={display.mapTheme === option.value}
            onclick={() => selectTone(option.value)}
          >
            {option.label}
          </button>
        {/each}
      </div>
    </div>
  {/if}

  <div class="map-display-section">
    <span class="map-display-label" id={`${uid}-projection`}>Projection</span>
    <div
      class="map-display-segmented"
      role="group"
      aria-labelledby={`${uid}-projection`}
    >
      {#each PROJECTION_OPTIONS as option (option.value)}
        <button
          type="button"
          class="map-display-segment"
          class:active={display.projection === option.value}
          aria-pressed={display.projection === option.value}
          onclick={() => selectProjection(option.value)}
        >
          {option.label}
        </button>
      {/each}
    </div>
  </div>

  <div class="map-display-section">
    <span class="map-display-label">Layers &amp; 3D</span>
    <div class="map-display-toggles">
      <button
        type="button"
        role="switch"
        class="map-display-toggle"
        aria-checked={display.labels}
        disabled={isTopo}
        title={isTopo ? 'Topo tiles include baked labels' : undefined}
        onclick={() => onChange({ labels: !display.labels })}
      >
        <span class="map-display-toggle-copy">
          <span>Map labels</span>
          {#if isTopo}
            <span class="map-display-hint">Built into Topo</span>
          {/if}
        </span>
        <span class="map-display-switch" aria-hidden="true"></span>
      </button>

      <button
        type="button"
        role="switch"
        class="map-display-toggle"
        aria-checked={display.pinLabels}
        onclick={() => onChange({ pinLabels: !display.pinLabels })}
      >
        <span>Pin labels</span>
        <span class="map-display-switch" aria-hidden="true"></span>
      </button>

      <button
        type="button"
        role="switch"
        class="map-display-toggle"
        aria-checked={display.tilt3d}
        onclick={() => onChange({ tilt3d: !display.tilt3d })}
      >
        <span>3D tilt &amp; rotate</span>
        <span class="map-display-switch" aria-hidden="true"></span>
      </button>

      <button
        type="button"
        role="switch"
        class="map-display-toggle"
        aria-checked={!rasterStyle && display.buildings3d}
        disabled={rasterStyle}
        title={rasterStyle ? 'Available on vector basemaps' : undefined}
        onclick={() => onChange({ buildings3d: !display.buildings3d })}
      >
        <span class="map-display-toggle-copy">
          <span>3D buildings</span>
          {#if rasterStyle}
            <span class="map-display-hint">Vector only</span>
          {/if}
        </span>
        <span class="map-display-switch" aria-hidden="true"></span>
      </button>

      <button
        type="button"
        role="switch"
        class="map-display-toggle"
        aria-checked={display.terrain}
        onclick={() => onChange({ terrain: !display.terrain })}
      >
        <span>3D terrain</span>
        <span class="map-display-switch" aria-hidden="true"></span>
      </button>
    </div>
  </div>

  <div class="map-display-section">
    <span class="map-display-label" id={`${uid}-scale`}>Scale bar</span>
    <div
      class="map-display-segmented"
      role="group"
      aria-labelledby={`${uid}-scale`}
    >
      {#each SCALE_OPTIONS as option (option.value)}
        <button
          type="button"
          class="map-display-segment"
          class:active={display.scale === option.value}
          aria-pressed={display.scale === option.value}
          onclick={() => selectScale(option.value)}
        >
          {option.label}
        </button>
      {/each}
    </div>
  </div>

  {#if showReset}
    <div class="map-display-footer">
      <button type="button" class="map-display-reset" onclick={onReset}>
        {canWrite ? 'Reset display' : 'Reset to map default'}
      </button>
    </div>
  {/if}
</FloatingMenu>
