<script lang="ts">
  import { tick } from 'svelte'
  import Icon from '@/lib/components/common/Icon.svelte'
  import type {
    ReferenceDocumentOption,
    ReferencePickerRow,
  } from '@/lib/models/page/referencePicker'

  interface Anchor {
    left: number
    right: number
    top: number
    bottom: number
  }

  interface Props {
    stage: 'document' | 'section'
    target?: ReferenceDocumentOption | null
    documents: ReferenceDocumentOption[]
    rows?: ReferencePickerRow[]
    query?: string
    loading?: boolean
    error?: string
    activeIndex?: number
    editing?: boolean
    currentDocId?: string | null
    fallbackSection?: string | null
    fallbackProperty?: string | null
    anchor: Anchor
    ariaLabel?: string
    autofocus?: boolean
    onquery?: (value: string) => void
    onactive?: (index: number) => void
    onchooseDocument: (option: ReferenceDocumentOption) => void
    onback: () => void
    onselectRow: (row: ReferencePickerRow) => void
    onkeydown?: (event: KeyboardEvent) => void
  }

  let {
    stage,
    target = null,
    documents,
    rows = [],
    query = '',
    loading = false,
    error = '',
    activeIndex = 0,
    editing = false,
    currentDocId = null,
    fallbackSection = null,
    fallbackProperty = null,
    anchor,
    ariaLabel = 'Insert reference',
    autofocus = false,
    onquery,
    onactive,
    onchooseDocument,
    onback,
    onselectRow,
    onkeydown,
  }: Props = $props()

  let element = $state<HTMLDivElement | null>(null)
  let documentList = $state<HTMLDivElement | null>(null)
  let rowList = $state<HTMLDivElement | null>(null)
  let searchElement = $state<HTMLInputElement | null>(null)
  let position = $state<{ x: number; y: number } | null>(null)
  let positioned = $derived(position !== null)
  // FR-EDITOR-062: ignore stationary hover events triggered when the popup
  // spawns beneath a resting cursor; only highlight on actual pointer motion.
  let lastPointer: { x: number; y: number } | null = null
  let pointerMoved = false
  // FR-EDITOR-072: retain focus inside the picker when switching between
  // Stage 1 (search input) and Stage 2 (section/property table) while focus
  // was already inside the picker, so keyboard navigation keeps working after
  // the search input unmounts.
  let pickerHadFocus = false

  // FR-EDITOR-072: when Stage 1 <-> Stage 2 unmounts a focused child control
  // (the search input or Back button), browsers fire `focusout` with
  // `relatedTarget === null`, which closes the picker in RichTextEditor's
  // root focusout handler. Move focus to the persistent picker container
  // synchronously before the stage transition runs.
  function preservePickerFocus(): void {
    if (!element) return
    const active = document.activeElement
    if (
      active instanceof Node &&
      element.contains(active) &&
      active !== element
    ) {
      element.focus({ preventScroll: true })
    }
  }
  let previousStage: 'document' | 'section' | null = null

  function resetPointerHover(): void {
    lastPointer = null
    pointerMoved = false
  }

  function trackPointerMove(event: PointerEvent): void {
    if (event.pointerType === 'touch') return
    if (lastPointer === null) {
      lastPointer = { x: event.clientX, y: event.clientY }
      return
    }
    if (
      Math.abs(event.clientX - lastPointer.x) >= 2 ||
      Math.abs(event.clientY - lastPointer.y) >= 2
    ) {
      pointerMoved = true
      lastPointer = { x: event.clientX, y: event.clientY }
    }
  }

  function handleOptionPointerMove(event: PointerEvent, index: number): void {
    if (event.pointerType === 'touch') return
    trackPointerMove(event)
    if (!pointerMoved) return
    if (index !== activeIndex) onactive?.(index)
  }

  const loadingRows = [0, 1, 2]

  $effect(() => {
    void stage
    void target
    void documents
    void rows
    void loading
    void error
    void anchor
    void element
    void tick().then(() => {
      const picker = element
      if (!picker) return
      const margin = 10
      const width = picker.offsetWidth || 340
      const height = picker.offsetHeight || 280
      let x = anchor.left
      if (x + width > window.innerWidth - margin) x = anchor.right - width
      x = Math.max(margin, Math.min(x, window.innerWidth - width - margin))
      let y = anchor.bottom + 8
      if (y + height > window.innerHeight - margin) {
        y = anchor.top - height - 8
      }
      if (y < margin) {
        y = Math.max(
          margin,
          Math.min(anchor.bottom + 8, window.innerHeight - height - margin),
        )
      }
      position = { x, y }
    })
  })

  $effect(() => {
    const nextStage = stage
    const stageChanged = previousStage !== null && nextStage !== previousStage
    previousStage = nextStage
    // The picker stays hidden until it is positioned, and a hidden element
    // cannot take focus.
    if (!positioned) return
    if (!autofocus && !(stageChanged && pickerHadFocus)) return
    void tick().then(() => {
      if (nextStage === 'document') searchElement?.focus()
      else element?.focus()
    })
  })

  $effect(() => {
    void stage
    void target
    void documents
    void rows
    void loading
    resetPointerHover()
  })

  $effect(() => {
    void activeIndex
    void stage
    void documents
    void rows
    void tick().then(() => {
      const list = stage === 'document' ? documentList : rowList
      const active = list?.querySelector<HTMLElement>('.active')
      active?.scrollIntoView?.({ block: 'nearest' })
    })
  })
</script>

<div
  class="reference-picker"
  class:editing
  bind:this={element}
  style={`left: ${position?.x ?? 0}px; top: ${position?.y ?? 0}px; visibility: ${position ? 'visible' : 'hidden'}`}
  role="dialog"
  tabindex="-1"
  aria-label={ariaLabel}
  onmousedown={(event) => {
    if (!(event.target instanceof HTMLInputElement)) event.preventDefault()
  }}
  onfocusin={() => {
    pickerHadFocus = true
  }}
  onfocusout={(event) => {
    const next = event.relatedTarget
    if (next instanceof Node && element?.contains(next)) return
    // When transitioning from Stage 1 to Stage 2, the search input unmounts
    // before the stage effect runs, leaving `relatedTarget === null`.
    if (next !== null) pickerHadFocus = false
  }}
  onpointermove={trackPointerMove}
  onkeydown={(event) => {
    const imeComposing = event.isComposing || event.keyCode === 229
    // FR-EDITOR-072: prevent Enter in the search input from submitting an
    // enclosing <form> (such as a comment composer) even when zero items match
    // or while confirming a CJK IME composition (Safari WebKit bug 165004).
    if (event.key === 'Enter' && event.target instanceof HTMLInputElement) {
      event.preventDefault()
    }
    if (imeComposing) return
    // Let native <button type="button"> controls (Back, document options, rows)
    // fire their own onclick handler on Enter instead of hijacking to activeIndex.
    if (event.key === 'Enter' && event.target instanceof HTMLButtonElement) {
      return
    }
    if (
      (stage === 'document' && event.key === 'Enter' && documents.length > 0) ||
      (stage === 'section' && event.key === 'Escape')
    ) {
      preservePickerFocus()
    }
    onkeydown?.(event)
  }}
>
  <div class="reference-picker-header">
    <div class="reference-picker-heading">
      <span class="reference-picker-kicker">
        {editing ? 'Edit reference' : 'Insert reference'}
      </span>
      <strong class="reference-picker-target">
        {stage === 'section' && target
          ? target.title
          : 'Choose a target'}
      </strong>
    </div>
    {#if stage === 'section'}
      <button
        type="button"
        class="reference-picker-back"
        title="Back to documents"
        onclick={() => {
          preservePickerFocus()
          onback()
        }}
      >
        <Icon name="arrow-left" />
        <span>Back</span>
      </button>
    {/if}
  </div>
  {#if stage === 'document'}
    <input
      type="text"
      class="reference-picker-search"
      bind:this={searchElement}
      value={query}
      placeholder="Search documents…"
      aria-label="Search documents"
      autocorrect="off"
      autocapitalize="none"
      spellcheck="false"
      oninput={(event) => onquery?.(event.currentTarget.value)}
    />
    {#if documents.length === 0}
      <div class="reference-picker-empty">No documents found</div>
    {:else}
      <div class="reference-picker-list" bind:this={documentList}>
        {#each documents as option, index (option.id)}
          <button
            type="button"
            class:active={index === activeIndex}
            onfocus={() => onactive?.(index)}
            onpointermove={(event) => handleOptionPointerMove(event, index)}
            onclick={() => {
              preservePickerFocus()
              onchooseDocument(option)
            }}
          >
            <span class="reference-picker-name">{option.title}</span>
            {#if editing && currentDocId === option.id}
              <span class="reference-picker-current">current</span>
            {/if}
          </button>
        {/each}
      </div>
    {/if}
  {:else if target}
    {#if loading}
      <div
        class="reference-picker-loading"
        role="status"
        aria-label="Loading sections and properties"
      >
        {#each loadingRows as row (row)}
          <div
            class="reference-picker-row reference-picker-skeleton-row"
            aria-hidden="true"
          >
            <span class="skeleton"></span>
            <span class="skeleton"></span>
            <span class="skeleton"></span>
          </div>
        {/each}
      </div>
    {:else}
      {#if error}
        <div class="reference-picker-error">{error}</div>
      {/if}
      <div class="reference-picker-table" bind:this={rowList}>
        <div class="reference-picker-row reference-picker-table-head">
          <span>Type</span>
          <span>Name</span>
          <span>Value</span>
        </div>
        {#each rows as row, index (row.property ?? row.section ?? 'document')}
          {@const isCurrent =
            row.section === fallbackSection &&
            row.property === fallbackProperty}
          <button
            type="button"
            class="reference-picker-row"
            class:active={index === activeIndex}
            class:current={isCurrent}
            onfocus={() => onactive?.(index)}
            onpointermove={(event) => handleOptionPointerMove(event, index)}
            onclick={() => onselectRow(row)}
            title={row.property ?? row.section ?? undefined}
          >
            <span class="reference-picker-kind">
              {#if isCurrent}✓ {:else}{row.type}{/if}
            </span>
            {#if row.name !== ''}
              <span
                class="reference-picker-name"
                style={`padding-left: ${row.depth * 12}px`}
              >
                {row.name}
                {#if row.missing}
                  <span class="reference-picker-missing">missing</span>
                {/if}
              </span>
            {/if}
            <span
              class="reference-picker-option-value"
              class:reference-picker-value-wide={row.name === ''}
            >
              {row.value.trim() || '—'}
            </span>
          </button>
        {/each}
      </div>
      {#if editing}
        <p class="reference-picker-hint">
          Pick a section or property to update this reference.
        </p>
      {/if}
    {/if}
  {/if}
</div>
