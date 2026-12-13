<!--
  @component
  Shared zoom control (`−`, reset readout, `+`) reused across the diagram
  canvas (`FR-CANVAS-233`), interactive map blocks (`FR-MAP-021`), and the
  visual automation flow editor (`FR-AUTO-292`).
-->
<script lang="ts">
  interface Props {
    zoom: number
    onzoomstep: (direction: 1 | -1) => void
    onresetzoom: () => void
    variant?: 'island' | 'inline'
    displayValue?: string
    canZoomOut?: boolean
    canZoomIn?: boolean
    zoomOutTitle?: string
    resetTitle?: string
    resetAriaLabel?: string
    zoomInTitle?: string
    class?: string
    onclick?: (event: MouseEvent) => void
  }

  let {
    zoom,
    onzoomstep,
    onresetzoom,
    variant = 'island',
    displayValue,
    canZoomOut = true,
    canZoomIn = true,
    zoomOutTitle = 'Zoom out',
    resetTitle = 'Reset zoom',
    resetAriaLabel = 'Reset zoom',
    zoomInTitle = 'Zoom in',
    class: className = '',
    onclick,
  }: Props = $props()

  const zoomLabel = $derived(displayValue ?? `${Math.round(zoom * 100)}%`)
</script>

<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions -->
<div
  class={`zoom-control ${variant === 'island' ? 'is-island' : 'is-inline'} ${className}`.trim()}
  role="group"
  aria-label="Zoom"
  {onclick}
>
  <button
    type="button"
    class="zoom-control-btn zoom-control-step"
    aria-label="Zoom out"
    title={zoomOutTitle}
    disabled={!canZoomOut}
    onclick={() => {
      if (canZoomOut) onzoomstep(-1)
    }}
  >
    −
  </button>
  <button
    type="button"
    class="zoom-control-btn zoom-control-value"
    aria-label={resetAriaLabel}
    title={resetTitle}
    onclick={onresetzoom}
  >
    {zoomLabel}
  </button>
  <button
    type="button"
    class="zoom-control-btn zoom-control-step"
    aria-label="Zoom in"
    title={zoomInTitle}
    disabled={!canZoomIn}
    onclick={() => {
      if (canZoomIn) onzoomstep(1)
    }}
  >
    +
  </button>
</div>

<style>
  .zoom-control {
    display: inline-flex;
    flex: none;
    align-items: center;
    gap: 1px;
    -webkit-user-select: none;
    user-select: none;
  }

  .zoom-control.is-island {
    pointer-events: auto;
    padding: 3px;
    border: 1px solid var(--canvas-line, var(--border-strong));
    border-radius: var(--radius-lg, 8px);
    background: var(--canvas-island, var(--popover-bg, var(--page)));
    backdrop-filter: var(--popover-backdrop, none);
    -webkit-backdrop-filter: var(--popover-backdrop, none);
    box-shadow: var(--canvas-island-shadow, var(--shadow));
  }

  .zoom-control-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-inline-size: 26px;
    min-block-size: 28px;
    block-size: 28px;
    margin: 0;
    padding: 0 6px;
    border: 1px solid transparent;
    border-radius: 0;
    background: transparent;
    color: var(--canvas-ink, var(--text));
    font: inherit;
    font-size: var(--text-base, 0.9375rem);
    font-weight: 500;
    line-height: 1;
    white-space: nowrap;
    cursor: pointer;
  }

  .zoom-control-btn:first-child {
    border-start-start-radius: var(--radius-strip-end, 4px);
    border-end-start-radius: var(--radius-strip-end, 4px);
  }

  .zoom-control.is-island .zoom-control-btn:last-child {
    border-start-end-radius: var(--radius-strip-end, 4px);
    border-end-end-radius: var(--radius-strip-end, 4px);
  }

  .zoom-control-value {
    min-inline-size: 46px;
    padding-inline: 4px;
    font-family: var(--mono);
    font-size: var(--text-xs, 0.75rem);
    font-weight: 600;
    font-variant-numeric: tabular-nums;
    color: var(--canvas-muted, var(--muted));
  }

  .zoom-control-btn:disabled {
    opacity: 0.42;
    cursor: not-allowed;
  }

  .zoom-control-btn:focus-visible {
    outline: 2px solid var(--canvas-accent, var(--accent));
    outline-offset: -2px;
  }

  @media (hover: hover) {
    .zoom-control-btn:hover:not(:disabled) {
      background: var(--canvas-island-hover, var(--hover));
      color: var(--canvas-ink, var(--text));
    }
  }

  @media (hover: none), (pointer: coarse) {
    .zoom-control-btn {
      min-inline-size: 36px;
      min-block-size: 36px;
      block-size: 36px;
    }

    .zoom-control-value {
      min-inline-size: 46px;
    }
  }

  @media (forced-colors: active) {
    .zoom-control.is-island {
      border-color: ButtonBorder;
      background: Canvas;
    }

    .zoom-control-btn:focus-visible {
      outline: 2px solid Highlight;
    }
  }
</style>
