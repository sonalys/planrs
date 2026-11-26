<script lang="ts">
  import { onDestroy, tick } from 'svelte'
  import { fuzzyScore } from './search'
  import type { DocumentId } from './ids'

  interface PageOption {
    id: DocumentId
    title: string
  }

  interface Props {
    value: DocumentId | null
    options: PageOption[]
    placeholder?: string
    ariaLabel?: string
    disabled?: boolean
    autoOpen?: boolean
    onchange: (id: DocumentId) => void
  }

  let {
    value,
    options,
    placeholder = 'Search pages…',
    ariaLabel = 'Search pages',
    disabled = false,
    autoOpen = false,
    onchange,
  }: Props = $props()

  let open = $state(false)
  let query = $state('')
  let dropUp = $state(false)
  let input = $state<HTMLInputElement | null>(null)
  let root = $state<HTMLDivElement | null>(null)
  let focusTimer: ReturnType<typeof setTimeout> | null = null

  let selected = $derived(options.find((option) => option.id === value) ?? null)
  let filtered = $derived.by(() => {
    const text = query.trim()
    if (text === '') return options.slice(0, 12)
    return options
      .map((option) => ({
        ...option,
        score: fuzzyScore(option.title, text),
      }))
      .filter((option) => option.score !== null)
      .sort(
        (left, right) =>
          (right.score ?? 0) - (left.score ?? 0) ||
          left.title.localeCompare(right.title),
      )
      .slice(0, 12)
      .map(({ id, title }) => ({ id, title }))
  })

  function updateDirection(): void {
    if (!open || !input) return
    const rect = input.getBoundingClientRect()
    const menu = input
      .closest('.page-picker')
      ?.querySelector<HTMLElement>('.page-picker-menu')
    const height = menu?.offsetHeight ?? 240
    dropUp = rect.bottom + height + 10 > window.innerHeight
  }

  async function openPicker(): Promise<void> {
    if (disabled || open) return
    open = true
    query = ''
    await tick()
    input?.focus()
    updateDirection()
  }

  function closePicker(): void {
    open = false
    query = ''
    dropUp = false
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
    if (focusTimer !== null) clearTimeout(focusTimer)
  })

  function choose(id: DocumentId): void {
    onchange(id)
    closePicker()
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
    return () => {
      window.removeEventListener('scroll', update, true)
      window.removeEventListener('resize', update)
    }
  })
</script>

<svelte:window onpointerdown={handleWindowPointerDown} />

<div
  bind:this={root}
  class="page-picker"
  class:disabled
  onfocusout={handleFocusOut}
>
  {#if open}
    <div class="page-picker-control">
      <input
        bind:this={input}
        bind:value={query}
        class="page-picker-input"
        placeholder="Search pages…"
        role="combobox"
        aria-label={ariaLabel}
        aria-controls="page-picker-menu"
        aria-expanded={open}
        autocomplete="off"
        onkeydown={(event) => {
          if (event.key === 'Escape') {
            event.preventDefault()
            event.stopPropagation()
            closePicker()
          } else if (event.key === 'Enter') {
            const option = filtered[0]
            if (!option) return
            event.preventDefault()
            choose(option.id)
          }
        }}
      />
      <svg
        class="page-picker-chevron"
        viewBox="0 0 16 16"
        width="12"
        height="12"
        fill="none"
        stroke="currentColor"
        stroke-width="1.6"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
      >
        <path d="M4 6l4 4 4-4" />
      </svg>
    </div>
    <div
      id="page-picker-menu"
      class="page-picker-menu"
      class:drop-up={dropUp}
      role="listbox"
    >
      {#if filtered.length === 0}
        <p class="page-picker-empty">No pages found.</p>
      {:else}
        {#each filtered as option (option.id)}
          <button
            type="button"
            role="option"
            aria-selected={value === option.id}
            onmousedown={(event) => event.preventDefault()}
            onclick={() => choose(option.id)}
          >
            {option.title}
          </button>
        {/each}
      {/if}
    </div>
  {:else}
    <button
      type="button"
      class="page-picker-trigger"
      {disabled}
      aria-label={ariaLabel}
      onclick={() => void openPicker()}
    >
      {#if selected}
        <span class="page-picker-value">{selected.title}</span>
      {:else}
        <span class="page-picker-placeholder">{placeholder}</span>
      {/if}
      <svg
        class="page-picker-chevron"
        viewBox="0 0 16 16"
        width="12"
        height="12"
        fill="none"
        stroke="currentColor"
        stroke-width="1.6"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
      >
        <path d="M4 6l4 4 4-4" />
      </svg>
    </button>
  {/if}
</div>

<style>
  .page-picker {
    position: relative;
    width: 100%;
    min-width: 0;
    letter-spacing: normal;
    text-transform: none;
  }

  .page-picker.disabled {
    opacity: 0.6;
  }

  .page-picker-trigger,
  .page-picker-input {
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

  .page-picker-trigger {
    cursor: pointer;
  }

  .page-picker-trigger:hover {
    border-color: color-mix(in srgb, var(--accent) 50%, var(--border));
  }

  .page-picker-input {
    border-color: var(--accent);
    outline: none;
  }

  .page-picker-value {
    display: block;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .page-picker-placeholder {
    color: var(--muted);
  }

  .page-picker-control {
    position: relative;
    display: flex;
    align-items: center;
  }

  .page-picker-chevron {
    position: absolute;
    top: 50%;
    right: 8px;
    color: var(--muted);
    pointer-events: none;
    transform: translateY(-50%);
  }

  .page-picker-menu {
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
    border: 1px solid var(--border);
    border-radius: 6px;
    background: var(--page);
    box-shadow: var(--shadow);
  }

  .page-picker-menu.drop-up {
    top: auto;
    bottom: calc(100% + 4px);
  }

  .page-picker-menu button {
    width: 100%;
    padding: 7px 9px;
    border: 0;
    border-radius: 5px;
    background: transparent;
    color: var(--text);
    font: inherit;
    font-size: 13px;
    text-align: left;
    cursor: pointer;
  }

  .page-picker-menu button:hover {
    background: var(--accent-soft);
    color: var(--accent);
  }

  .page-picker-empty {
    margin: 0;
    padding: 6px 8px;
    color: var(--muted);
    font-size: 12px;
  }
</style>
