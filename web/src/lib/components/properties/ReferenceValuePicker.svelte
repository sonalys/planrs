<script lang="ts">
  import ReferencePicker from './ReferencePicker.svelte'
  import Icon from '@/lib/components/common/Icon.svelte'
  import {
    referencePickerRows,
    type ReferenceDocumentOption,
    type ReferenceTargetDetails,
    type ReferenceValue,
  } from '@/lib/models/page/referencePicker'
  import { propertyLabel } from '@/lib/models/page/properties'

  interface Props {
    value: unknown
    documents: ReferenceDocumentOption[]
    loadReferenceTarget?: (id: string) => Promise<ReferenceTargetDetails>
    readOnly?: boolean
    /** Show an inline button to clear the chosen reference (FR-PROP-108). */
    clearable?: boolean
    ariaLabel?: string
    onchange: (value: ReferenceValue | null) => void
  }

  let {
    value,
    documents,
    loadReferenceTarget,
    readOnly = false,
    clearable = true,
    ariaLabel = 'Reference',
    onchange,
  }: Props = $props()

  let trigger = $state<HTMLButtonElement | null>(null)
  let root = $state<HTMLDivElement | null>(null)
  let open = $state(false)
  let stage = $state<'document' | 'section'>('document')
  let query = $state('')
  let target = $state<ReferenceDocumentOption | null>(null)
  let details = $state<ReferenceTargetDetails | null>(null)
  let loading = $state(false)
  let loadError = $state('')
  let activeIndex = $state(0)
  let rowIndex = $state(0)
  let anchor = $state<{
    left: number
    right: number
    top: number
    bottom: number
  } | null>(null)
  let fallbackSection = $state<string | null>(null)
  let fallbackProperty = $state<string | null>(null)
  let loadToken = 0

  let reference = $derived(referenceOf(value))

  function referenceOf(input: unknown): ReferenceValue | null {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return null
    const record = input as {
      $ref?: unknown
      section?: unknown
      property?: unknown
    }
    if (typeof record.$ref !== 'string' || record.$ref.trim() === '') {
      return null
    }
    return {
      $ref: record.$ref,
      ...(typeof record.section === 'string' && record.section !== ''
        ? { section: record.section }
        : {}),
      ...(typeof record.property === 'string' && record.property !== ''
        ? { property: record.property }
        : {}),
    }
  }

  function documentTitle(id: string): string {
    return documents.find((entry) => entry.id === id)?.title ?? id
  }

  function referenceLabel(): string {
    const current = reference
    if (!current) return 'Choose a page…'
    const title = documentTitle(current.$ref)
    if (current.property) {
      return `${title} · ${propertyLabel(current.property)}`
    }
    if (current.section) {
      return `${title} · Section ${current.section.slice(0, 8)}`
    }
    return title
  }

  // FR-PROP-110: list all matching documents without a silent 8-item cap.
  function documentOptions(): ReferenceDocumentOption[] {
    const text = query.trim().toLowerCase()
    return documents.filter(
      (option) => text === '' || option.title.toLowerCase().includes(text),
    )
  }

  function rows() {
    return referencePickerRows(
      details,
      target,
      fallbackSection,
      fallbackProperty,
    )
  }

  function openPicker(): void {
    if (readOnly) return
    const rect = trigger?.getBoundingClientRect()
    if (!rect) return
    const current = reference
    stage = 'document'
    query = ''
    target = null
    details = null
    loading = false
    loadError = ''
    activeIndex = 0
    rowIndex = 0
    fallbackSection = current?.section ?? null
    fallbackProperty = current?.property ?? null
    loadToken += 1
    anchor = {
      left: rect.left,
      right: rect.right,
      top: rect.top,
      bottom: rect.bottom,
    }
    open = true
  }

  function closePicker(): void {
    // Focus inside the picker would be lost with it; hand it back to the
    // control that opened it so the keyboard stays in the same field.
    const active = document.activeElement
    if (
      open &&
      active instanceof Node &&
      active !== trigger &&
      root?.contains(active)
    ) {
      trigger?.focus()
    }
    open = false
    stage = 'document'
    query = ''
    target = null
    details = null
    loading = false
    loadError = ''
    activeIndex = 0
    rowIndex = 0
    anchor = null
    loadToken += 1
  }

  // FR-PROP-110: keep the Stage 1 search query when stepping back from Stage 2.
  function backToDocuments(): void {
    const previousId = target?.id ?? null
    stage = 'document'
    const options = documentOptions()
    const index = previousId
      ? options.findIndex((option) => option.id === previousId)
      : -1
    activeIndex = Math.max(index, 0)
  }

  async function chooseDocument(option: ReferenceDocumentOption): Promise<void> {
    const token = ++loadToken
    stage = 'section'
    target = option
    rowIndex = 0
    loadError = ''
    details = option.properties
      ? { properties: option.properties, sections: [] }
      : null
    loading = loadReferenceTarget !== undefined
    if (!loadReferenceTarget) return
    try {
      const loaded = await loadReferenceTarget(option.id)
      if (token !== loadToken) return
      details = loaded
    } catch (error) {
      if (token !== loadToken) return
      loadError = error instanceof Error ? error.message : String(error)
    } finally {
      if (token === loadToken) loading = false
    }
  }

  function chooseRow(row: {
    section: string | null
    property: string | null
  }): void {
    if (!target) return
    const next: ReferenceValue =
      row.property && row.property !== 'title'
        ? { $ref: target.id, property: row.property }
        : row.section
          ? { $ref: target.id, section: row.section }
          : { $ref: target.id }
    closePicker()
    onchange(next)
  }

  function handleKeydown(event: KeyboardEvent): void {
    if (!open) return
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      if (stage === 'section') backToDocuments()
      else closePicker()
      return
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      event.stopPropagation()
      const offset = event.key === 'ArrowDown' ? 1 : -1
      if (stage === 'document') {
        const options = documentOptions()
        if (options.length === 0) return
        activeIndex =
          (activeIndex + offset + options.length) % options.length
      } else {
        const items = rows()
        if (items.length === 0) return
        rowIndex = (rowIndex + offset + items.length) % items.length
      }
      return
    }
    if (event.key === 'Enter') {
      event.preventDefault()
      event.stopPropagation()
      if (stage === 'document') {
        const option = documentOptions()[activeIndex]
        if (option) void chooseDocument(option)
      } else {
        const row = rows()[rowIndex]
        if (row) chooseRow(row)
      }
    }
  }

  $effect(() => {
    if (!open) return
    const handlePointerDown = (event: PointerEvent) => {
      const node = event.target
      if (!(node instanceof Node)) return
      if (root?.contains(node)) return
      closePicker()
    }
    document.addEventListener('pointerdown', handlePointerDown, true)
    return () =>
      document.removeEventListener('pointerdown', handlePointerDown, true)
  })
</script>

<div class="reference-value-picker" bind:this={root}>
  <button
    type="button"
    class="reference-value-trigger"
    bind:this={trigger}
    disabled={readOnly}
    aria-label={ariaLabel}
    aria-haspopup="dialog"
    aria-expanded={open}
    onclick={() => (open ? closePicker() : openPicker())}
  >
    <span
      class="reference-value-label"
      class:placeholder={reference === null}
    >
      {referenceLabel()}
    </span>
    <span class="reference-value-chevron" aria-hidden="true">▾</span>
  </button>
  {#if !readOnly && clearable && reference}
    <button
      type="button"
      class="reference-value-clear"
      title="Clear reference"
      aria-label="Clear reference"
      onclick={() => {
        closePicker()
        // This button goes away with the reference it clears.
        trigger?.focus()
        onchange(null)
      }}
    >
      <Icon name="close" size={12} />
    </button>
  {/if}
  {#if open && anchor}
    <ReferencePicker
      {stage}
      {target}
      documents={documentOptions()}
      rows={rows()}
      {query}
      {loading}
      error={loadError}
      activeIndex={stage === 'document' ? activeIndex : rowIndex}
      currentDocId={reference?.$ref ?? null}
      {fallbackSection}
      {fallbackProperty}
      {anchor}
      autofocus
      onquery={(value) => {
        query = value
        activeIndex = 0
      }}
      onactive={(index) => {
        if (stage === 'document') activeIndex = index
        else rowIndex = index
      }}
      onchooseDocument={(option) => void chooseDocument(option)}
      onback={backToDocuments}
      onselectRow={chooseRow}
      onkeydown={handleKeydown}
    />
  {/if}
</div>
