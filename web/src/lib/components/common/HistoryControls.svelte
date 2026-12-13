<!--
  @component
  Shared Undo / Redo control group reused across the diagram canvas
  (`FR-CANVAS-233`) and the visual automation flow editor (`FR-AUTO-292`).
-->
<script lang="ts">
  import Icon from './Icon.svelte'

  interface Props {
    canUndo: boolean
    canRedo: boolean
    onundo: () => void
    onredo: () => void
    isMacPlatform?: boolean
    variant?: 'island' | 'inline'
    class?: string
    onclick?: (event: MouseEvent) => void
  }

  function detectMacPlatform(): boolean {
    if (typeof navigator === 'undefined') return false
    const platform =
      (navigator as Navigator & { userAgentData?: { platform?: string } })
        .userAgentData?.platform ??
      navigator.platform ??
      ''
    return /mac|iphone|ipad|ipod/i.test(platform)
  }

  let {
    canUndo,
    canRedo,
    onundo,
    onredo,
    isMacPlatform,
    variant = 'island',
    class: className = '',
    onclick,
  }: Props = $props()

  const mac = $derived(isMacPlatform ?? detectMacPlatform())
</script>

<!-- FR-CANVAS-243, FR-AUTO-297: hide Undo/Redo controls while both stacks are empty. -->
{#if canUndo || canRedo}
  <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions -->
  <div
    class={`history-controls ${variant === 'island' ? 'is-island' : 'is-inline'} ${className}`.trim()}
    role="group"
    aria-label="History"
    {onclick}
  >
    <button
      type="button"
      class="history-controls-btn"
      aria-label="Undo"
      title={mac ? 'Undo (⌘Z)' : 'Undo (Ctrl+Z)'}
      disabled={!canUndo}
      onclick={onundo}
    >
      <Icon name="undo" size={14} />
    </button>
    <button
      type="button"
      class="history-controls-btn"
      aria-label="Redo"
      title={mac ? 'Redo (⌘⇧Z)' : 'Redo (Ctrl+Shift+Z / Ctrl+Y)'}
      disabled={!canRedo}
      onclick={onredo}
    >
      <Icon name="redo" size={14} />
    </button>
  </div>
{/if}

<style>
  .history-controls {
    display: inline-flex;
    flex: none;
    align-items: center;
    gap: 2px;
    -webkit-user-select: none;
    user-select: none;
  }

  .history-controls.is-island {
    pointer-events: auto;
    padding: 3px;
    border: 1px solid var(--canvas-line, var(--border-strong));
    border-radius: var(--radius-lg, 8px);
    background: var(--canvas-island, var(--popover-bg, var(--page)));
    backdrop-filter: var(--popover-backdrop, none);
    -webkit-backdrop-filter: var(--popover-backdrop, none);
    box-shadow: var(--canvas-island-shadow, var(--shadow));
  }

  .history-controls-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-inline-size: 28px;
    min-block-size: 28px;
    block-size: 28px;
    margin: 0;
    padding: 0 6px;
    border: 1px solid transparent;
    border-radius: 0;
    background: transparent;
    color: var(--canvas-ink, var(--text));
    font: inherit;
    line-height: 1;
    cursor: pointer;
  }

  .history-controls-btn:first-child {
    border-start-start-radius: var(--radius-strip-end, 4px);
    border-end-start-radius: var(--radius-strip-end, 4px);
  }

  .history-controls-btn:last-child {
    border-start-end-radius: var(--radius-strip-end, 4px);
    border-end-end-radius: var(--radius-strip-end, 4px);
  }

  .history-controls-btn:disabled {
    opacity: 0.42;
    cursor: not-allowed;
  }

  .history-controls-btn:focus-visible {
    outline: 2px solid var(--canvas-accent, var(--accent));
    outline-offset: -2px;
  }

  @media (hover: hover) {
    .history-controls-btn:hover:not(:disabled) {
      background: var(--canvas-island-hover, var(--hover));
    }
  }

  @media (hover: none), (pointer: coarse) {
    .history-controls-btn {
      min-inline-size: 36px;
      min-block-size: 36px;
      block-size: 36px;
    }
  }

  @media (forced-colors: active) {
    .history-controls.is-island {
      border-color: ButtonBorder;
      background: Canvas;
    }

    .history-controls-btn:focus-visible {
      outline: 2px solid Highlight;
    }
  }
</style>
