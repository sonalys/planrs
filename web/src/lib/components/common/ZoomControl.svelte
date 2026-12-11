<!--
  @component
  Shared zoom control (`−`, reset percentage, `+`) reused across the diagram
  canvas (`FR-CANVAS-233`) and the visual automation flow editor (`FR-AUTO-292`).
-->
<script lang="ts">
  interface Props {
    zoom: number
    onzoomstep: (direction: 1 | -1) => void
    onresetzoom: () => void
    variant?: 'island' | 'inline'
    zoomOutTitle?: string
    resetTitle?: string
    zoomInTitle?: string
    class?: string
    onclick?: (event: MouseEvent) => void
  }

  let {
    zoom,
    onzoomstep,
    onresetzoom,
    variant = 'island',
    zoomOutTitle = 'Zoom out',
    resetTitle = 'Reset zoom',
    zoomInTitle = 'Zoom in',
    class: className = '',
    onclick,
  }: Props = $props()

  const zoomPercent = $derived(`${Math.round(zoom * 100)}%`)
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
    onclick={() => onzoomstep(-1)}
  >
    −
  </button>
  <button
    type="button"
    class="zoom-control-btn zoom-control-value"
    aria-label="Reset zoom"
    title={resetTitle}
    onclick={onresetzoom}
  >
    {zoomPercent}
  </button>
  <button
    type="button"
    class="zoom-control-btn zoom-control-step"
    aria-label="Zoom in"
    title={zoomInTitle}
    onclick={() => onzoomstep(1)}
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
    background: var(--canvas-island, var(--page));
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
    border-radius: var(--radius-md, 6px);
    background: transparent;
    color: var(--canvas-ink, var(--text));
    font: inherit;
    font-size: var(--text-base, 0.9375rem);
    font-weight: 500;
    line-height: 1;
    white-space: nowrap;
    cursor: pointer;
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

  .zoom-control-btn:focus-visible {
    outline: 2px solid var(--canvas-accent, var(--accent));
    outline-offset: 1px;
  }

  @media (hover: hover) {
    .zoom-control-btn:hover {
      background: var(--canvas-island-hover, var(--hover));
      color: var(--canvas-ink, var(--text));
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
