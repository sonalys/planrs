<script lang="ts" module>
  export type ChipTone = 'neutral' | 'accent' | 'good' | 'warn' | 'bad'
  export type ChipSize = 'sm' | 'md'
</script>

<script lang="ts">
  /*
   * Shared bordered pill chip across planrs (Settings, Auth, Profiles,
   * Plugins, and Automations): single visual language with consistent 1px
   * borders, high-contrast semantic tone tokens (`color` guide), and
   * Forced Colors Mode support.
   */
  import type { Snippet } from 'svelte'
  import Icon from './Icon.svelte'
  import type { IconName } from './icons'

  interface Props {
    tone?: ChipTone
    size?: ChipSize
    icon?: IconName
    uppercase?: boolean
    tabular?: boolean
    role?: 'status' | 'alert'
    title?: string
    class?: string
    children?: Snippet
  }

  let {
    tone = 'neutral',
    size = 'md',
    icon,
    uppercase = false,
    tabular = false,
    role,
    title,
    class: className = '',
    children,
  }: Props = $props()
</script>

<span
  class={`chip ${className}`.trim()}
  data-tone={tone}
  data-size={size}
  data-uppercase={uppercase ? 'true' : undefined}
  data-tabular={tabular ? 'true' : undefined}
  {role}
  {title}
>
  {#if icon}
    <Icon name={icon} size={size === 'sm' ? 11 : 12} />
  {/if}
  {#if children}
    {@render children()}
  {/if}
</span>

<style>
  .chip {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 0.25rem;
    border-radius: var(--radius-pill, 999px);
    border: 1px solid var(--border);
    background: var(--sidebar);
    color: var(--muted);
    font-weight: 600;
    white-space: nowrap;
    flex-shrink: 0;
  }

  .chip[data-size='md'] {
    padding: 0.08rem 0.48rem;
    font-size: 0.72rem;
    line-height: 1.4;
  }

  .chip[data-size='sm'] {
    min-inline-size: 1.15rem;
    padding: 0.03rem 0.4rem;
    font-size: var(--text-2xs, 0.6875rem);
    line-height: 1.4;
  }

  .chip[data-uppercase='true'] {
    font-weight: 700;
    letter-spacing: 0.03em;
    text-transform: uppercase;
  }

  .chip[data-tabular='true'] {
    font-variant-numeric: tabular-nums;
  }

  .chip[data-tone='accent'] {
    background: var(--accent-soft);
    color: var(--accent);
    border-color: color-mix(in oklab, var(--accent) 34%, transparent);
  }

  .chip[data-tone='good'] {
    background: var(--good-bg);
    color: var(--good);
    border-color: color-mix(in oklab, var(--good) 34%, transparent);
  }

  .chip[data-tone='warn'] {
    background: var(--warn-bg);
    color: var(--warn);
    border-color: color-mix(in oklab, var(--warn) 38%, transparent);
  }

  .chip[data-tone='bad'] {
    background: var(--bad-bg);
    color: var(--bad);
    border-color: color-mix(in oklab, var(--bad) 38%, transparent);
  }

  @media (forced-colors: active) {
    .chip {
      border-color: CanvasText;
      background: Canvas;
      color: CanvasText;
    }
  }
</style>
