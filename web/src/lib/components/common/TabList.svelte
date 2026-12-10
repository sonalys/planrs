<script lang="ts" module>
  import type { ChipTone } from './Chip.svelte'
  import type { IconName } from './icons'

  export interface TabChip {
    label: string
    tone?: ChipTone
    icon?: IconName
    title?: string
    tabular?: boolean
  }

  export interface TabItem<V extends string = string> {
    value: V
    label: string
    id?: string
    count?: number
    chips?: readonly TabChip[]
  }
</script>

<script lang="ts" generics="T extends string = string">
  /*
   * Shared single-row accessible tab bar (`tabs` guide):
   * - Renders `<button type="button" role="tab">` inside `role="tablist"`.
   * - Styles active state directly from `[aria-selected='true']` using a
   *   pseudo-element `border-block-end` underline (safe in forced-colors mode,
   *   zero dimension shift on selection).
   * - Supports ArrowLeft/ArrowRight/Home/End keyboard navigation with roving
   *   tabindex and horizontal single-row scrolling.
   */
  import Chip from './Chip.svelte'

  interface Props {
    value: T
    items: readonly TabItem<T>[]
    ariaLabel: string
    onchange: (value: T) => void
  }

  let { value, items, ariaLabel, onchange }: Props = $props()

  const buttons = new Map<T, HTMLButtonElement>()
  const hasMatch = $derived(items.some((item) => item.value === value))

  function registerTab(tabValue: T) {
    return (node: HTMLButtonElement) => {
      buttons.set(tabValue, node)
      return () => {
        if (buttons.get(tabValue) === node) buttons.delete(tabValue)
      }
    }
  }

  export function focusTab(tabValue: T): void {
    const button = buttons.get(tabValue)
    button?.focus()
    button?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
  }

  function select(tabValue: T, moveFocus = false): void {
    onchange(tabValue)
    const button = buttons.get(tabValue)
    if (moveFocus) button?.focus()
    button?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
  }

  function onKeyDown(event: KeyboardEvent, index: number): void {
    if (items.length === 0) return
    let nextIndex: number | null = null
    if (event.key === 'ArrowRight') nextIndex = (index + 1) % items.length
    else if (event.key === 'ArrowLeft') nextIndex = (index - 1 + items.length) % items.length
    else if (event.key === 'Home') nextIndex = 0
    else if (event.key === 'End') nextIndex = items.length - 1
    if (nextIndex === null) return
    event.preventDefault()
    select(items[nextIndex].value, true)
  }
</script>

<div class="tab-list" role="tablist" aria-label={ariaLabel}>
  {#each items as item, index (item.value)}
    {@const selected = value === item.value}
    <button
      {@attach registerTab(item.value)}
      type="button"
      id={item.id}
      role="tab"
      aria-selected={selected}
      tabindex={selected || (!hasMatch && index === 0) ? 0 : -1}
      onclick={() => select(item.value)}
      onkeydown={(event) => onKeyDown(event, index)}
    >
      <span>{item.label}</span>
      {#if item.count !== undefined}
        <Chip size="sm" tabular>{item.count}</Chip>
      {/if}
      {#if item.chips}
        {#each item.chips as chip (chip.label)}
          <Chip
            tone={chip.tone}
            size="sm"
            icon={chip.icon}
            title={chip.title}
            tabular={chip.tabular}
          >
            {chip.label}
          </Chip>
        {/each}
      {/if}
    </button>
  {/each}
</div>

<style>
  .tab-list {
    display: flex;
    flex-wrap: nowrap;
    overflow-x: auto;
    gap: 0.25rem;
    border-block-end: 1px solid var(--border);
    scrollbar-width: none;
  }

  .tab-list::-webkit-scrollbar {
    display: none;
  }

  .tab-list [role='tab'] {
    position: relative;
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
    flex: none;
    padding: 0.6rem 0.85rem;
    border: 0;
    border-radius: 0;
    background: transparent;
    color: var(--muted);
    font: inherit;
    font-size: var(--text-sm, 0.875rem);
    font-weight: 600;
    cursor: pointer;
    white-space: nowrap;
    transition: color 120ms ease;
  }

  .tab-list [role='tab']:hover {
    background: transparent;
    color: var(--text);
    filter: none;
  }

  .tab-list [role='tab']:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: -2px;
  }

  .tab-list [role='tab'][aria-selected='true'] {
    color: var(--accent);
  }

  .tab-list [role='tab'][aria-selected='true']::after {
    content: '';
    position: absolute;
    inset: auto 0 0;
    border-block-end: 2.5px solid var(--accent);
  }

  @media (prefers-reduced-motion: reduce) {
    .tab-list [role='tab'] {
      transition: none;
    }
  }

  @media (forced-colors: active) {
    .tab-list [role='tab'][aria-selected='true']::after {
      border-block-end-color: Highlight;
    }
  }
</style>
