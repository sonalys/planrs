<script lang="ts">
  import { onDestroy, tick } from 'svelte'
  import { fuzzyScore } from '@/lib/navigation/search'
  import Icon from './Icon.svelte'

  export interface SearchOption {
    id: string
    title: string
    description?: string
    /** Further text a query may match, such as a member's username. */
    keywords?: string
  }

  interface Props {
    value: string | null
    options: SearchOption[]
    placeholder?: string
    searchPlaceholder?: string
    ariaLabel?: string
    emptyLabel?: string
    disabled?: boolean
    autoOpen?: boolean
    onchange: (id: string) => void
  }

  let {
    value,
    options,
    placeholder = 'Search…',
    searchPlaceholder = 'Search…',
    ariaLabel = 'Search',
    emptyLabel = 'No matches found.',
    disabled = false,
    autoOpen = false,
    onchange,
  }: Props = $props()

  const menuId = $props.id()

  let open = $state(false)
  let query = $state('')
  let dropUp = $state(false)
  let menuMaxHeight = $state(240)
  let input = $state<HTMLInputElement | null>(null)
  let trigger = $state<HTMLButtonElement | null>(null)
  let root = $state<HTMLDivElement | null>(null)
  let focusTimer: ReturnType<typeof setTimeout> | null = null
  let focusFrame = 0
  let focusAttempts = 0

  function bestScore(left: number | null, right: number | null): number | null {
    if (left === null) return right
    if (right === null) return left
    return Math.max(left, right)
  }

  let selected = $derived(options.find((option) => option.id === value) ?? null)
  let filtered = $derived.by(() => {
    const text = query.trim()
    if (text === '') return options.slice(0, 12)
    return options
      .map((option) => ({
        ...option,
        score: bestScore(
          fuzzyScore(option.title, text),
          option.keywords ? fuzzyScore(option.keywords, text) : null,
        ),
      }))
      .filter((option) => option.score !== null)
      .sort(
        (left, right) =>
          (right.score ?? 0) - (left.score ?? 0) ||
          left.title.localeCompare(right.title),
      )
      .slice(0, 12)
      .map(({ id, title, description }) => ({ id, title, description }))
  })

  /**
   * The nearest scrolling container bounds the menu. Dialogs scroll
   * internally, so the viewport alone is not enough to decide whether the
   * menu fits below the trigger.
   */
  function scrollBoundary(element: HTMLElement): HTMLElement | null {
    let node = element.parentElement
    while (node) {
      const style = getComputedStyle(node)
      if (
        (style.overflowY === 'auto' || style.overflowY === 'scroll') &&
        node.clientHeight > 0
      ) {
        return node
      }
      node = node.parentElement
    }
    return null
  }

  function updateDirection(): void {
    if (!open || !input) return
    const rect = input.getBoundingClientRect()
    const menu = input
      .closest('.search-picker')
      ?.querySelector<HTMLElement>('.search-picker-menu')
    const contentHeight = Math.min(240, menu?.scrollHeight ?? 240)
    const boundary = scrollBoundary(input)
    const boundaryRect = boundary?.getBoundingClientRect()
    const top = boundaryRect?.top ?? 0
    const bottom = boundaryRect?.bottom ?? window.innerHeight
    const below = bottom - rect.bottom - 10
    const above = rect.top - top - 10
    // FR-CANVAS-254: keep the listbox opening downward whenever comfortable
    // vertical room exists (>= 140px) so it scrolls below the input instead of
    // covering an enclosing popup form's title and description.
    const minComfortableDown = Math.min(contentHeight, 140)
    dropUp = below < minComfortableDown && above > below
    const available = dropUp ? above : below
    menuMaxHeight = Math.min(240, Math.max(0, available))
  }

  function cancelFocusRetry(): void {
    if (focusFrame !== 0) cancelAnimationFrame(focusFrame)
    focusFrame = 0
    focusAttempts = 0
  }

  /**
   * A floating panel starts hidden until it is positioned, and a hidden input
   * cannot take focus. Retry on the next frame instead of leaving the keyboard
   * on the page behind the picker.
   */
  function focusInput(): void {
    if (!open || !input) return
    input.focus()
    if (document.activeElement === input) {
      cancelFocusRetry()
      return
    }
    const active = document.activeElement
    if (active && active !== document.body) {
      cancelFocusRetry()
      return
    }
    if (focusAttempts >= 20) {
      cancelFocusRetry()
      return
    }
    focusAttempts += 1
    focusFrame = requestAnimationFrame(focusInput)
  }

  async function openPicker(): Promise<void> {
    if (disabled || open) return
    open = true
    query = ''
    focusAttempts = 0
    await tick()
    focusInput()
    updateDirection()
  }

  function closePicker(): void {
    open = false
    query = ''
    dropUp = false
    cancelFocusRetry()
    if (focusTimer !== null) {
      clearTimeout(focusTimer)
      focusTimer = null
    }
  }

  function closeIfFocusLeft(): void {
    focusTimer = null
    if (!open) return
    const active = document.activeElement
    if (active instanceof Node && root?.contains(active)) return
    closePicker()
  }

  function handleFocusOut(event: FocusEvent): void {
    if (!open) return
    const next = event.relatedTarget
    if (next instanceof Node && root?.contains(next)) return
    if (next === null) {
      // Replacing the trigger with the search input briefly moves focus to the
      // document. Let the input claim focus before deciding to close.
      if (focusTimer !== null) clearTimeout(focusTimer)
      focusTimer = setTimeout(closeIfFocusLeft, 0)
      return
    }
    closePicker()
  }

  function handleWindowPointerDown(event: PointerEvent): void {
    if (!open) return
    const target = event.target
    if (target instanceof Node && root?.contains(target)) return
    closePicker()
  }

  onDestroy(() => {
    cancelFocusRetry()
    if (focusTimer !== null) clearTimeout(focusTimer)
  })

  async function choose(id: string): Promise<void> {
    onchange(id)
    closePicker()
    // Keep focus inside the owning popup: the input disappears, so hand focus
    // to the trigger instead of dropping it on the document.
    await tick()
    trigger?.focus()
  }

  let autoOpened = false
  $effect(() => {
    if (!autoOpen || autoOpened) return
    autoOpened = true
    void openPicker()
  })

  $effect(() => {
    if (!open) return
    query
    filtered.length
    const update = () => updateDirection()
    window.addEventListener('scroll', update, true)
    window.addEventListener('resize', update)
    void tick().then(update)
    // FR-CANVAS-254: re-evaluate after the next frame in case an enclosing
    // floating panel finishes measuring/moving after mount.
    const frame = requestAnimationFrame(update)
    return () => {
      cancelAnimationFrame(frame)
      window.removeEventListener('scroll', update, true)
      window.removeEventListener('resize', update)
    }
  })
</script>

<svelte:window onpointerdown={handleWindowPointerDown} />

<div
  bind:this={root}
  class="search-picker"
  class:disabled
  class:open
  onfocusout={handleFocusOut}
>
  {#if open}
    <div class="search-picker-control">
      <input
        bind:this={input}
        bind:value={query}
        class="search-picker-input"
        placeholder={searchPlaceholder}
        role="combobox"
        aria-label={ariaLabel}
        aria-controls={menuId}
        aria-expanded={open}
        autocomplete="off"
        onkeydown={(event) => {
          if (event.key === 'Escape') {
            event.preventDefault()
            event.stopPropagation()
            closePicker()
            // Keep focus inside the owning popup so a second Escape dismisses
            // the popup instead of dropping focus on document.body.
            void tick().then(() => trigger?.focus())
          } else if (event.key === 'Enter') {
            const option = filtered[0]
            if (!option) return
            event.preventDefault()
            choose(option.id)
          }
        }}
      />
    </div>
    <div
      id={menuId}
      class="search-picker-menu"
      class:drop-up={dropUp}
      style={`max-height: ${menuMaxHeight}px`}
      role="listbox"
    >
      {#if filtered.length === 0}
        <p class="search-picker-empty">{emptyLabel}</p>
      {:else}
        {#each filtered as option (option.id)}
          <button
            type="button"
            role="option"
            aria-selected={value === option.id}
            onmousedown={(event) => event.preventDefault()}
            onclick={() => void choose(option.id)}
          >
            <span class="search-picker-option-title">{option.title}</span>
            {#if option.description}
              <span class="search-picker-option-description">
                {option.description}
              </span>
            {/if}
          </button>
        {/each}
      {/if}
    </div>
  {:else}
    <button
      bind:this={trigger}
      type="button"
      class="search-picker-trigger"
      {disabled}
      aria-label={ariaLabel}
      onclick={() => void openPicker()}
    >
      {#if selected}
        <span class="search-picker-value">{selected.title}</span>
      {:else}
        <span class="search-picker-placeholder">{placeholder}</span>
      {/if}
    </button>
  {/if}
  <Icon name="chevron-down" class="search-picker-chevron" />
</div>

<style>
  .search-picker {
    position: relative;
    width: 100%;
    min-width: 0;
    letter-spacing: normal;
    text-transform: none;
  }

  .search-picker.disabled {
    opacity: 0.6;
  }

  .search-picker-trigger,
  .search-picker-input {
    width: 100%;
    min-height: 30px;
    padding: 5px 28px 5px 8px;
    border: 1px solid var(--border);
    border-radius: 5px;
    background: var(--bg);
    color: var(--text);
    font: inherit;
    font-size: 13px;
    line-height: 1.3;
    text-align: left;
  }

  .search-picker-trigger {
    cursor: pointer;
  }

  .search-picker-trigger:hover {
    border-color: color-mix(in srgb, var(--accent) 50%, var(--border));
  }

  .search-picker-input {
    border-color: var(--accent);
    outline: none;
  }

  .search-picker-value {
    display: block;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .search-picker-placeholder {
    color: var(--muted);
  }

  .search-picker-control {
    position: relative;
    display: flex;
    align-items: center;
  }

  :global(.search-picker-chevron) {
    position: absolute;
    top: 50%;
    right: 8px;
    color: var(--muted);
    pointer-events: none;
    transform: translateY(-50%);
    transition: transform 150ms ease;
  }

  .search-picker.open :global(.search-picker-chevron) {
    transform: translateY(-50%) rotate(180deg);
  }

  .search-picker-menu {
    position: absolute;
    top: calc(100% + 4px);
    right: 0;
    left: 0;
    z-index: 40;
    display: flex;
    flex-direction: column;
    gap: 2px;
    max-height: 240px;
    padding: 4px;
    overflow-y: auto;
    border: 1px solid var(--popover-border);
    border-radius: var(--radius-md);
    background: var(--popover-bg);
    backdrop-filter: var(--popover-backdrop);
    -webkit-backdrop-filter: var(--popover-backdrop);
    box-shadow: var(--popover-shadow);
  }

  .search-picker-menu.drop-up {
    top: auto;
    bottom: calc(100% + 4px);
  }

  .search-picker-menu button {
    width: 100%;
    padding: 7px 10px;
    border: 0;
    border-radius: 0;
    background: transparent;
    color: var(--text);
    font: inherit;
    font-size: 13px;
    text-align: left;
    cursor: pointer;
  }

  .search-picker-menu button:first-child {
    border-start-start-radius: var(--radius-menu-end-md, 5px);
    border-start-end-radius: var(--radius-menu-end-md, 5px);
  }

  .search-picker-menu button:last-child {
    border-end-start-radius: var(--radius-menu-end-md, 5px);
    border-end-end-radius: var(--radius-menu-end-md, 5px);
  }

  .search-picker-menu button:hover {
    background: var(--accent-soft);
    color: var(--accent);
  }

  .search-picker-menu button:focus-visible {
    outline: var(--focus-ring-width) solid var(--focus-ring-color);
    outline-offset: calc(-1 * var(--focus-ring-width));
  }

  .search-picker-option-title,
  .search-picker-option-description {
    display: block;
  }

  .search-picker-option-description {
    margin-top: 1px;
    color: var(--muted);
    font-size: 11px;
  }

  .search-picker-empty {
    margin: 0;
    padding: 6px 8px;
    color: var(--muted);
    font-size: 12px;
  }
</style>
