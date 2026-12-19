<script lang="ts">
  import { tick } from "svelte";
  import FloatingMenu from "./FloatingMenu.svelte";
  import Icon from "./Icon.svelte";
  import {
    BLOCK_ALIGN_CHOICES,
    type BlockAlign,
  } from "@/lib/table/blockLayout";

  interface Props {
    align: BlockAlign;
    fullWidth: boolean;
    resizing: boolean;
    hasCustomWidth: boolean;
    ariaLabel?: string;
    placement?: "top-end" | "bottom-end";
    variant?: "footer" | "island";
    onAlignChange: (align: BlockAlign) => void;
    onFullWidth: () => void;
    onToggleResize: () => void;
    onExitResize: () => void;
    onStepWidth: (direction: -1 | 1) => void;
    onStepHeight?: (direction: -1 | 1) => void;
    onResetWidth?: () => void;
  }

  let {
    align,
    fullWidth,
    resizing,
    hasCustomWidth,
    ariaLabel = "Table layout settings",
    placement = "top-end",
    variant = "footer",
    onAlignChange,
    onFullWidth,
    onToggleResize,
    onExitResize,
    onStepWidth,
    onStepHeight,
    onResetWidth,
  }: Props = $props();

  const uid = $props.id();
  let menuOpen = $state(false);
  let gearBtnEl = $state<HTMLButtonElement | null>(null);

  function handleWindowKeydown(event: KeyboardEvent): void {
    if (!resizing || event.defaultPrevented || menuOpen) return;
    if (
      document.querySelector(
        "dialog[open], [role='menu'], .block-layout-menu",
      )
    ) {
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      const handleFocused = Boolean(
        document.activeElement?.closest(
          ".block-resize-handle, .canvas-height-handle, .map-height-handle",
        ),
      );
      onExitResize();
      if (handleFocused) gearBtnEl?.focus();
    }
  }

  function handleGearKeydown(event: KeyboardEvent): void {
    if (!resizing || menuOpen) return;
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      event.preventDefault();
      event.stopPropagation();
      onStepWidth(event.key === "ArrowRight" ? 1 : -1);
    } else if (
      onStepHeight &&
      (event.key === "ArrowUp" || event.key === "ArrowDown")
    ) {
      event.preventDefault();
      event.stopPropagation();
      onStepHeight(event.key === "ArrowDown" ? 1 : -1);
    }
  }
</script>

<svelte:window onkeydown={handleWindowKeydown} />

<button
  bind:this={gearBtnEl}
  type="button"
  class="block-layout-gear"
  class:is-island={variant === "island"}
  class:is-resizing={resizing}
  aria-haspopup="true"
  aria-expanded={menuOpen}
  aria-controls={menuOpen ? `${uid}-menu` : undefined}
  aria-label="Layout settings"
  title={resizing
    ? onStepHeight
      ? "Layout settings (resizing active — Esc to exit, ←/→ for width, ↑/↓ for height)"
      : "Layout settings (resizing active — Esc to exit, ←/→ arrows to resize)"
    : "Layout settings"}
  onclick={() => {
    menuOpen = !menuOpen;
  }}
  onkeydown={handleGearKeydown}
>
  <Icon name="settings" size={14} />
</button>

{#if menuOpen}
  <FloatingMenu
    id={`${uid}-menu`}
    class="block-layout-menu"
    anchor={gearBtnEl}
    {placement}
    gap={6}
    mode="group"
    initialFocus="first"
    restoreFocus="escape"
    {ariaLabel}
    onclose={() => {
      menuOpen = false;
    }}
  >
    <div class="block-layout-section">
      <span class="block-layout-heading" id={`${uid}-align`}>Alignment</span>
      <div
        class="block-layout-align-group"
        role="group"
        aria-labelledby={`${uid}-align`}
      >
        {#each BLOCK_ALIGN_CHOICES as choice (choice.value)}
          <button
            type="button"
            class="block-layout-btn"
            aria-pressed={!fullWidth && align === choice.value}
            aria-label={choice.label}
            title={choice.label}
            onclick={() => {
              onAlignChange(choice.value);
            }}
          >
            <span
              class="align-glyph"
              data-align={choice.value}
              aria-hidden="true"
            ></span>
          </button>
        {/each}
      </div>
    </div>

    <div class="block-layout-divider" role="separator"></div>

    <div class="block-layout-size-row" role="group" aria-label="Width">
      <button
        type="button"
        class="block-layout-btn block-layout-full-btn"
        aria-pressed={fullWidth}
        aria-label="Full width"
        title="Full width (100%)"
        onclick={() => {
          onFullWidth();
        }}
      >
        <span class="align-glyph" data-align="full" aria-hidden="true"></span>
      </button>
      <button
        type="button"
        class="block-layout-item block-layout-resize-item"
        aria-pressed={resizing}
        onclick={() => {
          const entering = !resizing;
          menuOpen = false;
          onToggleResize();
          if (entering) {
            void tick().then(() => gearBtnEl?.focus());
          }
        }}
      >
        <Icon name="arrow-left-right" size={13} />
        <span>{resizing ? "Exit resize" : "Resize"}</span>
      </button>
    </div>

    {#if hasCustomWidth && onResetWidth}
      <button
        type="button"
        class="block-layout-item"
        onclick={() => {
          onResetWidth();
          menuOpen = false;
        }}
      >
        <Icon name="undo" size={13} />
        <span>Reset width</span>
      </button>
    {/if}
  </FloatingMenu>
{/if}

<style>
  .block-layout-gear {
    display: inline-flex;
    flex: none;
    align-items: center;
    justify-content: center;
    inline-size: 30px;
    min-block-size: 30px;
    padding: 0;
    border: 1px dashed var(--border);
    border-radius: 5px;
    background: transparent;
    color: var(--muted);
    cursor: pointer;
    transition: background-color 120ms ease, color 120ms ease,
      border-color 120ms ease;
  }

  .block-layout-gear[aria-expanded="true"] {
    background: var(--hover);
    color: var(--text);
  }

  .block-layout-gear.is-resizing {
    border-style: solid;
    border-color: var(--accent);
    background: var(--accent-soft);
    color: var(--accent);
  }

  .block-layout-gear.is-island {
    inline-size: 32px;
    min-block-size: 32px;
    block-size: 32px;
    border: 1px solid var(--canvas-line, var(--border));
    border-radius: var(--radius-lg, 8px);
    background: var(--canvas-island, var(--surface));
    backdrop-filter: var(--popover-backdrop);
    box-shadow: var(--canvas-island-shadow, var(--shadow-island));
    color: var(--canvas-ink, var(--text));
  }

  .block-layout-gear.is-island[aria-expanded="true"] {
    background:
      linear-gradient(
        var(--canvas-island-hover, var(--hover)),
        var(--canvas-island-hover, var(--hover))
      ),
      var(--canvas-island, var(--surface));
    color: var(--canvas-ink, var(--text));
  }

  .block-layout-gear.is-island.is-resizing {
    border-color: var(--canvas-accent, var(--accent));
    background: var(--canvas-accent-soft, var(--accent-soft));
    color: var(--canvas-accent-ink, var(--accent));
  }

  @media (hover: hover) {
    .block-layout-gear:hover {
      background: var(--hover);
      color: var(--text);
    }

    .block-layout-gear.is-island:hover {
      background:
        linear-gradient(
          var(--canvas-island-hover, var(--hover)),
          var(--canvas-island-hover, var(--hover))
        ),
        var(--canvas-island, var(--surface));
      color: var(--canvas-ink, var(--text));
    }

    .block-layout-gear.is-island.is-resizing:hover {
      background: var(--canvas-accent-soft, var(--accent-soft));
      color: var(--canvas-accent-ink, var(--accent));
    }
  }

  .block-layout-gear:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }

  :global(.floating-menu.block-layout-menu) {
    display: flex;
    flex-direction: column;
    gap: 6px;
    min-inline-size: 168px;
    padding: 8px;
  }

  .block-layout-section {
    display: flex;
    flex-direction: column;
    gap: 5px;
  }

  .block-layout-heading {
    padding-inline: 2px;
    color: var(--muted);
    font-size: var(--text-xs);
    font-weight: 500;
  }

  .block-layout-align-group {
    display: flex;
    align-items: center;
    gap: 4px;
  }

  .block-layout-btn {
    display: inline-flex;
    flex: 1 1 0;
    align-items: center;
    justify-content: center;
    min-inline-size: 32px;
    min-block-size: 28px;
    padding: 4px 6px;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: transparent;
    color: var(--muted);
    cursor: pointer;
    transition: background-color 120ms ease, color 120ms ease,
      border-color 120ms ease;
  }

  .block-layout-btn[aria-pressed="true"] {
    border-color: var(--accent);
    background: var(--accent-soft);
    color: var(--accent);
  }

  .block-layout-divider {
    block-size: 1px;
    background: var(--border);
  }

  .block-layout-size-row {
    display: flex;
    align-items: center;
    gap: 4px;
  }

  .block-layout-full-btn {
    flex: none;
    inline-size: 32px;
  }

  .block-layout-resize-item {
    flex: 1 1 auto;
    inline-size: auto;
    white-space: nowrap;
  }

  .block-layout-item {
    display: flex;
    align-items: center;
    gap: 7px;
    inline-size: 100%;
    min-block-size: 28px;
    padding: 4px 8px;
    border: 0;
    border-radius: var(--radius-sm);
    background: transparent;
    color: var(--text);
    font: inherit;
    font-size: var(--text-sm);
    text-align: start;
    cursor: pointer;
  }

  .block-layout-item[aria-pressed="true"] {
    background: var(--accent-soft);
    color: var(--accent);
    font-weight: 500;
  }

  @media (hover: hover) {
    .block-layout-btn:hover,
    .block-layout-item:hover {
      background: var(--hover);
      color: var(--text);
    }
  }

  .block-layout-btn:focus-visible,
  .block-layout-item:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }

  @media (max-width: 640px), (pointer: coarse) {
    .block-layout-gear.is-island {
      inline-size: 36px;
      min-block-size: 36px;
      block-size: 36px;
    }
  }

  @media (hover: none), (pointer: coarse) {
    .block-layout-gear.is-island {
      inline-size: 38px;
      min-block-size: 38px;
      block-size: 38px;
    }
  }

  @media (pointer: coarse) {
    .block-layout-gear {
      inline-size: 36px;
      min-block-size: 36px;
    }

    .block-layout-btn,
    .block-layout-item {
      min-block-size: 34px;
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .block-layout-gear,
    .block-layout-btn {
      transition: none;
    }
  }
</style>
