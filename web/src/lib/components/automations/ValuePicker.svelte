<script lang="ts">
  import type { Snippet } from 'svelte'
  import Icon from '@/lib/components/common/Icon.svelte'
  import { type PageVariable, pickerLevel } from '@/lib/models/automations'

  /*
   * FR-AUTO-051, FR-AUTO-080: a value of the page is picked from the top
   * down: its properties or one of its blocks first, then what lies in it
   * (a table's rows, a row's cells, a checklist's entries, a dictionary's
   * entries). A value that holds more is picked by its name or opened by a
   * button of its own beside it: one control never does both.
   */
  interface Props {
    variables: readonly PageVariable[]
    /** What its button says: adding a value, or changing one. */
    label?: string
    ariaLabel?: string
    /** What the button shows instead of `label`: the value it changes. */
    children?: Snippet
    disabled?: boolean
    /** The classes of the button that adds a value. */
    triggerClass?: string
    onpick: (key: string) => void
  }

  let {
    variables,
    label = 'Add a value…',
    ariaLabel,
    children,
    disabled = false,
    triggerClass = 'secondary small',
    onpick,
  }: Props = $props()
  const uid = $props.id()

  let open = $state(false)
  let trail = $state<string[]>([])
  let query = $state('')
  let trigger = $state<HTMLButtonElement | null>(null)
  let search = $state<HTMLInputElement | null>(null)

  const entries = $derived(pickerLevel(variables, trail, query))

  let panel = $state<HTMLElement | null>(null)
  /** Whether the browser can show the panel in the top layer. */
  const topLayer = typeof HTMLElement !== 'undefined' && 'showPopover' in HTMLElement.prototype

  /**
   * The panel floats over the form, below the control that opened it and
   * as wide, or above it when there is no room below; in the top layer, so
   * nothing clips it, and it closes on a press outside and on Escape.
   */
  function place(): void {
    if (!panel || !trigger) return
    const anchor = trigger.getBoundingClientRect()
    const width = Math.max(anchor.width, 340)
    const height = panel.offsetHeight
    const below = window.innerHeight - anchor.bottom
    const top =
      below < height + 12 && anchor.top > below
        ? Math.max(8, anchor.top - height - 4)
        : anchor.bottom + 4
    const left = Math.max(8, Math.min(anchor.left, window.innerWidth - width - 8))
    panel.style.top = `${top}px`
    panel.style.left = `${left}px`
    panel.style.width = `${width}px`
  }

  $effect(() => {
    if (!panel) return
    // Shown in the top layer where the browser can.
    if (topLayer && !panel.matches(':popover-open')) panel.showPopover()
    // Placed again as its content changes with the level shown.
    void entries
    place()
    search?.focus()
  })

  function toggle(): void {
    open = !open
    trail = []
    query = ''
  }

  function close(): void {
    open = false
    trigger?.focus()
  }

  function go(next: string[]): void {
    trail = next
    query = ''
  }

  function pick(variable: PageVariable): void {
    onpick(variable.key)
    close()
  }

  function handleKeydown(event: KeyboardEvent): void {
    if (event.key !== 'Escape') return
    // Closes the picker, or goes up a level, not the dialog it is in.
    event.preventDefault()
    event.stopPropagation()
    if (query !== '') query = ''
    else if (trail.length > 0) go(trail.slice(0, -1))
    else close()
  }
</script>

<div class="value-picker">
  <button
    type="button"
    class={children ? 'value-picker-field' : triggerClass}
    bind:this={trigger}
    aria-expanded={open}
    aria-controls={`${uid}-panel`}
    aria-label={ariaLabel}
    {disabled}
    onclick={toggle}
  >
    {#if children}
      {@render children()}
      <Icon name="chevron-down" size={14} />
    {:else}
      <Icon name="plus" size={12} />
      {label}
    {/if}
  </button>
  {#if open}
    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <div
      class="value-picker-panel"
      id={`${uid}-panel`}
      popover={topLayer ? 'auto' : undefined}
      bind:this={panel}
      onkeydown={handleKeydown}
      ontoggle={(event) => {
        // A press outside closed it.
        if (event.newState === 'closed') open = false
      }}
    >
      <nav class="value-picker-trail" aria-label="Where you are">
        <button type="button" class="value-picker-step" disabled={trail.length === 0} onclick={() => go([])}>
          This page
        </button>
        {#each trail as step, index (index)}
          <span aria-hidden="true">›</span>
          <button
            type="button"
            class="value-picker-step"
            disabled={index === trail.length - 1}
            onclick={() => go(trail.slice(0, index + 1))}
          >
            {step}
          </button>
        {/each}
      </nav>
      <input
        bind:this={search}
        type="search"
        aria-label="Search the values here"
        placeholder="Search here…"
        autocomplete="off"
        bind:value={query}
      />
      <ul class="value-picker-list" aria-label="Values">
        {#each entries as entry, index (entry.variable?.key ?? `${index}:${entry.name}`)}
          {@const count = `${entry.count} ${entry.count === 1 ? 'value' : 'values'}`}
          <li class="value-picker-row">
            {#if entry.variable}
              {@const variable = entry.variable}
              <button type="button" class="value-picker-item" onclick={() => pick(variable)}>
                <span class="value-picker-name">
                  {entry.name}
                  {#if entry.hint}<span class="muted small"> — {entry.hint}</span>{/if}
                </span>
                <span class="muted small">{variable.description}</span>
              </button>
              {#if entry.count > 0}
                <!-- Its name says what it opens; what shows is in it. -->
                <button type="button" class="value-picker-open" onclick={() => go([...trail, entry.name])}>
                  <span class="visually-hidden">Open {entry.name}: </span>{count}
                  <Icon name="chevron-right" size={14} />
                </button>
              {/if}
            {:else}
              <button type="button" class="value-picker-item" onclick={() => go([...trail, entry.name])}>
                <span class="value-picker-name">
                  {entry.name}
                  {#if entry.hint}<span class="muted small"> — {entry.hint}</span>{/if}
                </span>
                <span class="muted small">{count}</span>
                <Icon name="chevron-right" size={14} />
              </button>
            {/if}
          </li>
        {/each}
        {#if entries.length === 0}
          <li class="muted small value-picker-empty">
            {query === '' ? 'Nothing more to pick here.' : 'No value here matches.'}
          </li>
        {/if}
      </ul>
    </div>
  {/if}
</div>
