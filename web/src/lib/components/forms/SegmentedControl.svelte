<script lang="ts" module>
  import type { IconName } from "@/lib/components/common/icons";

  export interface SegmentedOption<V extends string = string> {
    value: V;
    label: string;
    count?: number;
    icon?: IconName;

    accent?: boolean;
    disabled?: boolean;
  }
</script>

<script lang="ts" generics="T extends string = string">
  import Icon from "@/lib/components/common/Icon.svelte";

  interface Props {
    value: T;
    options: readonly SegmentedOption<T>[];
    ariaLabel: string;
    disabled?: boolean;
    fullWidth?: boolean;
    onchange: (value: T) => void;
  }

  let {
    value,
    options,
    ariaLabel,
    disabled = false,
    fullWidth = false,
    onchange,
  }: Props = $props();

  const componentId = $props.id();
  const activeAnchor = `--seg-active-${componentId.replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const hasActive = $derived(options.some((option) => option.value === value));
</script>

<div
  class="segmented-control"
  class:full-width={fullWidth}
  class:has-active={hasActive}
  style:--seg-anchor={activeAnchor}
  role="group"
  aria-label={ariaLabel}
>
  {#each options as option (option.value)}
    {@const active = value === option.value}
    <button
      type="button"
      class="segmented-btn"
      class:accent-opt={Boolean(option.accent && !active)}
      aria-pressed={active ? "true" : "false"}
      disabled={disabled || Boolean(option.disabled)}
      onclick={() => onchange(option.value)}
    >
      {#if option.icon}
        <Icon name={option.icon} size={12} />
      {/if}
      <span>{option.label}</span>
      {#if option.count !== undefined}
        <span class="segmented-count">{option.count}</span>
      {/if}
    </button>
  {/each}
</div>

<style>
  .segmented-control {
    position: relative;
    isolation: isolate;
    display: inline-flex;
    flex: none;
    flex-wrap: wrap;
    max-inline-size: 100%;
    align-items: center;
    gap: 2px;
    padding: 3px;
    border-radius: var(--radius-lg, 8px);
    border: 1px solid var(--pill-border, var(--border));
    background: var(--pill-bg, var(--sidebar));
    backdrop-filter: var(--pill-backdrop, none);
  }

  .segmented-control.has-active::before {
    content: "";
    position: absolute;
    z-index: 0;
    pointer-events: none;
    position-anchor: var(--seg-anchor);
    inset-block-start: anchor(self-start);
    inset-block-end: anchor(self-end);
    inset-inline-start: anchor(self-start);
    inset-inline-end: anchor(self-end);
    border-radius: var(--radius-md, 6px);
    background: var(
      --pill-active-bg,
      color-mix(in oklab, var(--accent) 18%, var(--page))
    );
    box-shadow: var(--pill-active-shadow, var(--shadow-xs));
  }

  .segmented-control.full-width {
    display: flex;
    flex: 1 1 auto;
    inline-size: 100%;
  }

  .segmented-btn {
    position: relative;
    z-index: 1;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 0.3rem;
    padding: calc(0.24rem + 1px) calc(0.6rem + 1px);
    border-radius: var(--radius-md, 6px);
    border: 0;
    background: transparent;
    color: var(--muted);
    font: inherit;
    font-size: 0.76rem;
    font-weight: 500;
    line-height: 1.3;
    white-space: nowrap;
    cursor: pointer;
    transition:
      background-color 120ms ease,
      color 160ms ease;
  }

  .segmented-control.full-width .segmented-btn {
    flex: 1 1 auto;
  }

  @media (hover: hover) {
    .segmented-btn:hover:not(:disabled):not([aria-pressed="true"]) {
      color: var(--text);
      background: var(--hover);
      filter: none;

    }
  }

  .segmented-btn.accent-opt {
    color: var(--accent);
  }

  .segmented-btn[aria-pressed="true"] {
    anchor-name: var(--seg-anchor);
    background: transparent;
    color: var(--text);
    font-weight: 600;
  }

  @media (hover: hover) {
    .segmented-btn[aria-pressed="true"]:hover:not(:disabled) {
      filter: none;

    }
  }

  .segmented-btn:focus-visible {
    z-index: 2;
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }

  .segmented-count {
    font-size: 0.7rem;
    line-height: 1;
    font-variant-numeric: tabular-nums;
    opacity: 0.75;
  }

  @supports not (position-anchor: --active) {
    .segmented-control.has-active::before {
      content: none;
    }

    .segmented-btn[aria-pressed="true"] {
      background: var(
        --pill-active-bg,
        color-mix(in oklab, var(--accent) 18%, var(--page))
      );
      box-shadow: var(--pill-active-shadow, var(--shadow-xs));
    }
  }

  @media (pointer: coarse) {
    .segmented-btn {
      min-block-size: 36px;
      padding: calc(0.38rem + 1px) calc(0.75rem + 1px);
    }
  }

  @media (prefers-reduced-motion: no-preference) {
    .segmented-control.has-active::before {
      transition: inset 200ms cubic-bezier(0.22, 1, 0.36, 1);
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .segmented-btn {
      transition: none;
    }
  }

  @media (forced-colors: active) {
    .segmented-control.has-active::before {
      background: SelectedItem;
    }

    .segmented-btn[aria-pressed="true"] {
      color: SelectedItemText;
      outline: 2px solid Highlight;
    }

    @supports not (position-anchor: --active) {
      .segmented-btn[aria-pressed="true"] {
        background: SelectedItem;
      }
    }
  }
</style>
