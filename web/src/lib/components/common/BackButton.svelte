<script lang="ts">
  /*
   * Shared top-right / sub-view Back control (DR-0109, FR-NAV-024).
   * Enforces WCAG 2.5.8 minimum 24x24 CSS pixel hit target (enlarged on coarse
   * pointers), :focus-visible ring, reduced-motion, and forced-colors safety.
   */
  import Icon from './Icon.svelte'

  interface Props {
    /** Visible button text; defaults to `'Back'`. */
    label?: string
    /** Optional contextual accessible name (should contain `label`, WCAG 2.5.3). */
    ariaLabel?: string
    /** Tooltip describing where Back returns. */
    title?: string
    class?: string
    onclick: () => void
  }

  let {
    label = 'Back',
    ariaLabel,
    title,
    class: className = '',
    onclick,
  }: Props = $props()

  // Accessibility guide §3 & WCAG 2.5.3 (Label in Name): never rely on
  // hover-only `title` to convey destination context. When `ariaLabel` is
  // omitted and `title` contains `label` (e.g. "Back to plugins"), promote it
  // to `aria-label` so keyboard and screen-reader users hear the destination.
  const resolvedAriaLabel = $derived(
    ariaLabel ??
      (title?.toLowerCase().includes(label.toLowerCase()) ? title : undefined),
  )
</script>

<button
  type="button"
  class={`view-back ${className}`.trim()}
  aria-label={resolvedAriaLabel}
  title={title ?? ariaLabel}
  {onclick}
>
  <Icon name="arrow-left" size={14} />
  <span>{label}</span>
</button>

<style>
  .view-back {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 4px;
    flex: none;
    inline-size: auto;
    min-block-size: 24px;
    min-inline-size: 24px;
    padding-block: 4px;
    padding-inline: 8px;
    border: 0;
    border-radius: var(--radius-sm);
    background: transparent;
    color: var(--accent);
    font: inherit;
    font-size: var(--text-xs);
    font-weight: 500;
    line-height: 1;
    white-space: nowrap;
    cursor: pointer;
    transition: background-color 120ms ease;
  }

  .view-back:hover:not(:disabled) {
    background: var(--hover);
    filter: none;
  }

  .view-back:focus-visible {
    outline: var(--focus-ring-width, 2px) solid
      var(--focus-ring-color, var(--accent));
    outline-offset: var(--focus-ring-offset, 1px);
  }

  .view-back :global(svg) {
    display: block;
    flex: 0 0 auto;
  }

  @media (pointer: coarse) {
    .view-back {
      min-block-size: 36px;
      padding-inline: 10px;
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .view-back {
      transition: none;
    }
  }

  @media (forced-colors: active) {
    .view-back {
      color: LinkText;
    }

    .view-back:focus-visible {
      outline-color: Highlight;
    }
  }
</style>
