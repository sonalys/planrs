<script lang="ts">
  import { tick } from 'svelte'
  import Icon from '@/lib/components/common/Icon.svelte'
  import { modalDialog } from '@/lib/components/common/modalDialog'
  import {
    highlightQuerySegments,
    type GlobalSearchCategory,
    type GlobalSearchGroup,
    type GlobalSearchItem,
  } from '@/lib/models/workspace/globalSearch'
  import { isImeEnter } from '@/lib/utils/keyboard'
  import { isEnterKey, suppressNextEnterChar } from '@/lib/utils/enterGuard'

  interface Props {
    query: string
    category: GlobalSearchCategory
    groups: readonly GlobalSearchGroup[]
    loading: boolean
    error: string
    networkOnline: boolean
    signedIn: boolean
    isAdmin: boolean
    onQueryChange: (next: string) => void
    onCategoryChange: (category: GlobalSearchCategory) => void
    onImmediateSearch?: () => void
    onSelect: (item: GlobalSearchItem) => void
    onClose: () => void
  }

  let {
    query,
    category,
    groups,
    loading,
    error,
    networkOnline,
    signedIn,
    isAdmin,
    onQueryChange,
    onCategoryChange,
    onImmediateSearch,
    onSelect,
    onClose,
  }: Props = $props()

  const componentId = $props.id()
  const titleId = `${componentId}-title`
  const inputId = `${componentId}-input`
  const listboxId = `${componentId}-listbox`

  let dialogEl = $state<HTMLDialogElement | null>(null)
  let inputEl = $state<HTMLInputElement | null>(null)
  let activeIndex = $state(0)
  let statusAnnouncement = $state('')
  let announcementTimer: ReturnType<typeof setTimeout> | null = null
  let lastAnnouncement = ''

  const categories = $derived.by(
    (): ReadonlyArray<{ id: GlobalSearchCategory; label: string }> => {
      const list: Array<{ id: GlobalSearchCategory; label: string }> = [
        { id: 'all', label: 'All' },
        { id: 'pages', label: 'Pages' },
        { id: 'folders', label: 'Folders' },
        { id: 'settings', label: 'Settings' },
      ]
      if (signedIn && isAdmin) {
        list.push({ id: 'extensions', label: 'Extensions' })
      }
      if (signedIn) {
        list.push({ id: 'themes', label: 'Themes' })
      }
      return list
    },
  )

  const flatItems = $derived(groups.flatMap((group) => group.items))
  const trimmedQuery = $derived(query.trim())

  const itemIndexById = $derived.by(() => {
    const map = new Map<string, number>()
    for (let index = 0; index < flatItems.length; index += 1) {
      map.set(flatItems[index].id, index)
    }
    return map
  })

  const activeItem = $derived(flatItems[activeIndex] ?? null)
  const activeOptionId = $derived(
    activeItem ? `${componentId}-opt-${activeIndex}` : undefined,
  )

  $effect(() => {
    void query
    void category
    if (flatItems.length === 0) {
      activeIndex = 0
    } else if (activeIndex >= flatItems.length) {
      activeIndex = 0
    }
  })

  $effect(() => {
    const q = trimmedQuery
    const busy = loading
    const count = flatItems.length
    if (announcementTimer !== null) {
      clearTimeout(announcementTimer)
      announcementTimer = null
    }
    if (q === '' || busy) {
      if (q === '') lastAnnouncement = ''
      return
    }
    const nextText =
      count === 0
        ? 'No matching results.'
        : `${count} ${count === 1 ? 'result' : 'results'} available.`
    if (nextText === lastAnnouncement) return
    announcementTimer = setTimeout(() => {
      announcementTimer = null
      lastAnnouncement = nextText
      statusAnnouncement = nextText
    }, 280)
    return () => {
      if (announcementTimer !== null) {
        clearTimeout(announcementTimer)
        announcementTimer = null
      }
    }
  })

  function scrollActiveIntoView(index: number): void {
    void tick().then(() => {
      const option = document.getElementById(`${componentId}-opt-${index}`)
      if (option && typeof option.scrollIntoView === 'function') {
        option.scrollIntoView({ block: 'nearest' })
      }
    })
  }

  function moveActive(nextIndex: number): void {
    if (flatItems.length === 0) return
    const wrapped = (nextIndex + flatItems.length) % flatItems.length
    activeIndex = wrapped
    scrollActiveIntoView(wrapped)
  }

  function handleInputKeydown(event: KeyboardEvent): void {
    if (event.key === 'ArrowDown') {
      if (flatItems.length === 0) return
      event.preventDefault()
      moveActive(activeIndex + 1)
      return
    }
    if (event.key === 'ArrowUp') {
      if (flatItems.length === 0) return
      event.preventDefault()
      moveActive(activeIndex - 1)
      return
    }
    if (event.key === 'Home' && event.ctrlKey) {
      if (flatItems.length === 0) return
      event.preventDefault()
      moveActive(0)
      return
    }
    if (event.key === 'End' && event.ctrlKey) {
      if (flatItems.length === 0) return
      event.preventDefault()
      moveActive(flatItems.length - 1)
      return
    }
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      onClose()
      return
    }
    if (isEnterKey(event)) {
      event.preventDefault()
      event.stopPropagation()
      if (isImeEnter(event)) return
      suppressNextEnterChar()
      if (activeItem) {
        if (dialogEl) dialogEl.dataset.skipRestoreFocus = 'true'
        onSelect(activeItem)
      } else {
        onImmediateSearch?.()
      }
    }
  }

  function clearQuery(): void {
    onQueryChange('')
    activeIndex = 0
    inputEl?.focus()
  }
</script>

<dialog
  bind:this={dialogEl}
  class="global-search-dialog"
  aria-labelledby={titleId}
  use:modalDialog={onClose}
>
  <h1 id={titleId} class="visually-hidden">Global search</h1>

  <div class="global-search-header">
    <label for={inputId} class="visually-hidden">
      Search pages, folders, settings, extensions, and themes
    </label>
    <span class="global-search-leading" aria-hidden="true">
      {#if loading}
        <span class="global-search-spinner"></span>
      {:else}
        <Icon name="search" size={16} />
      {/if}
    </span>
    <!-- svelte-ignore a11y_autofocus -->
    <input
      bind:this={inputEl}
      id={inputId}
      type="text"
      class="global-search-input"
      placeholder={networkOnline
        ? 'Search pages, content, settings, themes…'
        : 'Search saved offline pages, settings, themes…'}
      role="combobox"
      aria-autocomplete="list"
      aria-expanded="true"
      aria-controls={listboxId}
      aria-activedescendant={activeOptionId}
      autocomplete="off"
      autocorrect="off"
      autocapitalize="none"
      spellcheck="false"
      autofocus
      value={query}
      oninput={(event) => {
        activeIndex = 0
        onQueryChange(event.currentTarget.value)
      }}
      onkeydown={handleInputKeydown}
    />
    {#if query !== ''}
      <button
        type="button"
        class="icon-button borderless global-search-clear"
        aria-label="Clear search query"
        onclick={clearQuery}
      >
        <Icon name="close" size={13} />
      </button>
    {/if}
    <button
      type="button"
      class="icon-button borderless global-search-close"
      aria-label="Close search"
      onclick={onClose}
    >
      <Icon name="close" size={15} />
    </button>
  </div>

  <div class="global-search-categories" role="group" aria-label="Search scope">
    {#each categories as entry (entry.id)}
      <button
        type="button"
        class="global-search-pill"
        class:active={category === entry.id}
        aria-pressed={category === entry.id}
        onclick={() => {
          activeIndex = 0
          onCategoryChange(entry.id)
          inputEl?.focus()
        }}
      >
        {entry.label}
      </button>
    {/each}
  </div>

  {#if !networkOnline}
    <div class="global-search-offline-banner">
      <Icon name="cloud-off" size={14} />
      <span>Offline · Searching saved pages on this device only</span>
    </div>
  {/if}

  <p role="status" aria-live="polite" class="visually-hidden">
    {statusAnnouncement}
  </p>

  <div
    id={listboxId}
    class="global-search-results"
    role="listbox"
    aria-label="Search results"
  >
    {#if error}
      <p class="global-search-message error" role="alert">{error}</p>
    {/if}

    {#if flatItems.length === 0}
      <div class="global-search-empty">
        {#if loading}
          <p class="muted">Searching workspace…</p>
        {:else if trimmedQuery !== ''}
          <p class="muted">
            {networkOnline
              ? `No results found for “${trimmedQuery}”.`
              : `No saved offline results found for “${trimmedQuery}”.`}
          </p>
        {:else}
          <p class="muted">
            Type to search pages, @mentions, #references, folders, settings,
            extensions, and themes.
          </p>
        {/if}
      </div>
    {:else}
      {#each groups as group (group.key)}
        <div class="global-search-group" role="group" aria-label={group.label}>
          <div class="global-search-group-heading" aria-hidden="true">
            {group.label}
          </div>
          {#each group.items as item (item.id)}
            {@const index = itemIndexById.get(item.id) ?? 0}
            {@const isActive = index === activeIndex}
            <button
              id={`${componentId}-opt-${index}`}
              type="button"
              role="option"
              tabindex="-1"
              class="global-search-option"
              class:active={isActive}
              aria-selected={isActive}
              onmouseenter={() => {
                activeIndex = index
              }}
              onmousedown={(event) => event.preventDefault()}
              onclick={() => onSelect(item)}
            >
              <span class="global-search-option-icon" aria-hidden="true">
                <Icon name={item.icon} size={15} />
              </span>
              <span class="global-search-option-body">
                <span class="global-search-option-top">
                  <span class="global-search-option-title">
                    {#if trimmedQuery !== ''}
                      {#each highlightQuerySegments(item.title, trimmedQuery) as segment}
                        {#if segment.match}<mark>{segment.text}</mark>{:else}{segment.text}{/if}
                      {/each}
                    {:else}
                      {item.title}
                    {/if}
                  </span>
                  {#if item.badge}
                    <span class="global-search-option-badge">{item.badge}</span>
                  {/if}
                </span>
                {#if item.subtitle}
                  <span class="global-search-option-subtitle">
                    {item.subtitle}
                  </span>
                {/if}
                {#if item.snippet}
                  <span class="global-search-option-snippet">
                    {#if trimmedQuery !== ''}
                      {#each highlightQuerySegments(item.snippet, trimmedQuery, item.highlightTerms) as segment}
                        {#if segment.match}<mark>{segment.text}</mark>{:else}{segment.text}{/if}
                      {/each}
                    {:else}
                      {item.snippet}
                    {/if}
                  </span>
                {/if}
              </span>
            </button>
          {/each}
        </div>
      {/each}
    {/if}
  </div>

  <footer class="global-search-footer" aria-hidden="true">
    <span class="global-search-hint"><kbd>↑</kbd><kbd>↓</kbd> Navigate</span>
    <span class="global-search-hint"><kbd>↵</kbd> Open</span>
    <span class="global-search-hint"><kbd>Esc</kbd> Close</span>
  </footer>
</dialog>
