<script lang="ts">
  import Icon from "./Icon.svelte";
  import {
    BLOCK_ALIGN_CHOICES,
    type BlockAlign,
  } from "@/lib/table/blockLayout";

  interface Props {
    align: BlockAlign;
    resizing: boolean;
    hasCustomWidth: boolean;
    onAlignChange: (align: BlockAlign) => void;
    onToggleResize: () => void;
    onExitResize: () => void;
    onStepWidth: (direction: -1 | 1) => void;
    onResetWidth?: () => void;
  }

  let {
    align,
    resizing,
    hasCustomWidth,
    onAlignChange,
    onToggleResize,
    onExitResize,
    onStepWidth,
    onResetWidth,
  }: Props = $props();

  let resizeBtnEl = $state<HTMLButtonElement | null>(null);

  function handleWindowKeydown(event: KeyboardEvent): void {
    if (!resizing || event.defaultPrevented) return;
    if (document.querySelector("dialog[open], [role='menu']")) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      const handleFocused = document.activeElement?.classList.contains(
        "block-resize-handle",
      );
      onExitResize();
      if (handleFocused) resizeBtnEl?.focus();
    }
  }

  function handleResizeKeydown(event: KeyboardEvent): void {
    if (!resizing) return;
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      event.preventDefault();
      event.stopPropagation();
      onStepWidth(event.key === "ArrowRight" ? 1 : -1);
    }
  }
</script>

<svelte:window onkeydown={handleWindowKeydown} />

<div class="block-layout-footer" role="group" aria-label="Block layout">
  <div class="block-layout-align-group" role="group" aria-label="Alignment">
    {#each BLOCK_ALIGN_CHOICES as choice (choice.value)}
      <button
        type="button"
        class="block-layout-btn"
        aria-pressed={align === choice.value}
        aria-label={choice.label}
        title={choice.label}
        onclick={() => onAlignChange(choice.value)}
      >
        <span
          class="align-glyph"
          data-align={choice.value}
          aria-hidden="true"
        ></span>
      </button>
    {/each}
  </div>

  <span class="block-layout-sep" aria-hidden="true"></span>

  <button
    bind:this={resizeBtnEl}
    type="button"
    class="block-layout-btn block-layout-resize-btn"
    aria-pressed={resizing}
    title={resizing
      ? "Exit resize mode (Esc). Use ←/→ arrows to resize."
      : "Resize width manually (up to page width)"}
    onclick={onToggleResize}
    onkeydown={handleResizeKeydown}
  >
    <Icon name="arrow-left-right" size={12} />
    <span>Resize</span>
  </button>

  {#if resizing && hasCustomWidth && onResetWidth}
    <button
      type="button"
      class="block-layout-btn block-layout-reset-btn"
      title="Reset width to auto"
      onclick={onResetWidth}
    >
      Reset
    </button>
  {/if}
</div>

<style>
  .block-layout-footer {
    display: inline-flex;
    flex: none;
    flex-wrap: nowrap;
    align-items: center;
    gap: 2px;
    min-block-size: 30px;
    padding: 2px 4px;
    border: 1px dashed var(--border);
    border-radius: 5px;
    color: var(--muted);
    font-size: var(--text-xs);
  }

  .block-layout-align-group {
    display: inline-flex;
    align-items: center;
    gap: 2px;
  }

  .block-layout-sep {
    inline-size: 1px;
    block-size: 14px;
    margin-inline: 2px;
    background: var(--border);
  }

  .block-layout-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 4px;
    min-inline-size: 24px;
    min-block-size: 24px;
    padding: 2px 6px;
    border: 1px solid transparent;
    border-radius: var(--radius-sm);
    background: transparent;
    color: var(--muted);
    font: inherit;
    font-size: var(--text-xs);
    line-height: 1;
    cursor: pointer;
    transition: background-color 120ms ease, color 120ms ease,
      border-color 120ms ease;
  }

  .block-layout-btn[aria-pressed="true"] {
    border-color: var(--border);
    background: var(--hover);
    color: var(--text);
  }

  .block-layout-resize-btn[aria-pressed="true"] {
    border-color: var(--accent);
    background: var(--accent-soft);
    color: var(--accent);
    font-weight: 500;
  }

  @media (hover: hover) {
    .block-layout-btn:hover {
      background: var(--hover);
      color: var(--text);
    }
  }

  .block-layout-btn:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }

  @media (pointer: coarse) {
    .block-layout-btn {
      min-inline-size: 32px;
      min-block-size: 32px;
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .block-layout-btn {
      transition: none;
    }
  }
</style>
