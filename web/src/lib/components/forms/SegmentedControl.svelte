<script lang="ts" module>
  import type { IconName } from '@/lib/components/common/icons'

  export interface SegmentedOption<V extends string = string> {
    value: V
    label: string
    count?: number
    icon?: IconName
    /** Highlight inactive option label with accent color (e.g. pending updates). */
    accent?: boolean
    disabled?: boolean
  }
</script>

<script lang="ts" generics="T extends string = string">
  /*
   * Shared segmented toggle control for exclusive choices across Settings,
   * Plugins, Roles, and Automation Flow Inspector (`forms` & `color` guides):
   * recessed `--sidebar` track with crisp `--page` active pill and full
   * keyboard, touch, reduced-motion, and forced-colors support.
   */
  import Icon from '@/lib/components/common/Icon.svelte'

  interface Props {
    value: T
    options: readonly SegmentedOption<T>[]
    ariaLabel: string
    disabled?: boolean
    fullWidth?: boolean
    onchange: (value: T) => void
  }

  let {
    value,
    options,
    ariaLabel,
    disabled = false,
    fullWidth = false,
    onchange,
  }: Props = $props()
</script>

<div class="segmented-control" class:full-width={fullWidth} role="group" aria-label={ariaLabel}>
  {#each options as option (option.value)}
    {@const active = value === option.value}
    <button
      type="button"
      class="segmented-btn"
      class:accent-opt={Boolean(option.accent && !active)}
      aria-pressed={active ? 'true' : 'false'}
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
    display: inline-flex;
    flex: none;
    flex-wrap: wrap;
    align-items: center;
    gap: 2px;
    padding: 3px;
    border-radius: var(--radius-lg, 8px);
    border: 1px solid var(--pill-border, var(--border));
    background: var(--pill-bg, var(--sidebar));
    backdrop-filter: var(--pill-backdrop, none);
  }

  .segmented-control.full-width {
    display: flex;
    flex: 1 1 auto;
    inline-size: 100%;
  }

  .segmented-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 0.3rem;
    padding: 0.24rem 0.6rem;
    border-radius: var(--radius-md, 6px);
    border: 1px solid transparent;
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
      color 120ms ease,
      border-color 120ms ease;
  }

  .segmented-control.full-width .segmented-btn {
    flex: 1 1 auto;
  }

  .segmented-btn:hover:not(:disabled):not([aria-pressed='true']) {
    color: var(--text);
    background: var(--hover);
    filter: none;
  }

  .segmented-btn.accent-opt {
    color: var(--accent);
  }

  .segmented-btn[aria-pressed='true'] {
    background: var(--pill-active-bg, var(--page));
    border-color: transparent;
    color: var(--text);
    font-weight: 600;
    box-shadow: var(--pill-active-shadow, none);
  }

  .segmented-btn[aria-pressed='true']:hover:not(:disabled) {
    filter: none;
  }

  .segmented-btn:focus-visible {
    position: relative;
    z-index: 1;
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }

  .segmented-count {
    font-size: 0.7rem;
    line-height: 1;
    font-variant-numeric: tabular-nums;
    opacity: 0.75;
  }

  @media (pointer: coarse) {
    .segmented-btn {
      min-block-size: 36px;
      padding: 0.38rem 0.75rem;
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .segmented-btn {
      transition: none;
    }
  }

  @media (forced-colors: active) {
    .segmented-btn[aria-pressed='true'] {
      background: SelectedItem;
      border-color: Highlight;
      color: SelectedItemText;
      outline: 2px solid Highlight;
    }
  }
</style>
