<!--
  @component
  Single continuous ProseMirror rich-text template editor editing
  `TemplateSegment[]` (`FR-AUTO-258`, `FR-AUTO-259`, `DR-0076`). Replaces split
  `<input>` arrays with an inline-chip editor supporting `#` keyboard-accessible
  autocomplete (over plugged block inputs or inline `pills`), live chip label
  updates on rename, single-key Backspace/Delete chip removal, and canonical
  `<expression v="1"><template>…</template></expression>` serialization.
-->
<script module lang="ts">
  import type { DslType } from '@/lib/models/automations/automations'
  import { normalizeTemplateSegments } from './templateRichEditor'

  export { normalizeTemplateSegments }

  export interface TemplateInputItem {
    id: string
    key: string
    type?: DslType | null
    wired?: boolean
    sourceLabel?: string
  }
</script>

<script lang="ts">
  import { untrack } from 'svelte'
  import type { ExpressionValues } from '@/lib/models/automations/expressionValues'
  import {
    compactTypeLabel,
    type DataPill,
    type FlowGraph,
    flowTypeLabel,
    type TemplateSegment as FlowTemplateSegment,
    type ValueRef,
    valueRefLabel,
  } from '@/lib/models/automations/flowGraph'
  import {
    createTemplateRichEditor,
    type TemplateChipDisplay,
    type TemplateHashQuery,
    type TemplateRichEditor,
  } from './templateRichEditor'

  interface Props {
    segments: readonly FlowTemplateSegment[]
    values: ExpressionValues
    graph: FlowGraph
    pills?: readonly DataPill[]
    /**
     * Plugged input ports for a block-level Text template (`FR-AUTO-258`).
     * When provided (including `[]`), `#` autocomplete and quick-insert chips
     * target these inputs; when omitted (inline `SlotValueField`), `#` lists `pills`.
     */
    inputs?: readonly TemplateInputItem[]
    id?: string
    ariaLabel: string
    placeholder?: string
    disabled?: boolean
    onchange: (next: FlowTemplateSegment[]) => void
  }

  let {
    segments,
    values,
    graph,
    pills = [],
    inputs,
    id,
    ariaLabel,
    placeholder = 'Type text and # to insert a reference…',
    disabled = false,
    onchange,
  }: Props = $props()

  interface SuggestionItem {
    id: string
    key: string
    label: string
    typeLabel?: string
    typeTitle?: string
    detail?: string
    wired?: boolean
    segment: Exclude<FlowTemplateSegment, { kind: 'text' }>
  }

  const uid = $props.id()
  const anchorName = `--flow-tpl-${uid.replace(/[^A-Za-z0-9_-]/g, '')}`

  let host = $state<HTMLElement | null>(null)
  let editor = $state.raw<TemplateRichEditor | null>(null)
  let hashQuery = $state<TemplateHashQuery | null>(null)
  let dismissedAtPos = $state<number | null>(null)
  let activeIndex = $state(0)
  let lastEmittedKey = untrack(() =>
    JSON.stringify(normalizeTemplateSegments(segments)),
  )

  const isInputMode = $derived(inputs !== undefined)

  const allSuggestions = $derived.by<SuggestionItem[]>(() => {
    if (isInputMode) {
      return (inputs ?? []).map((inp) => {
        const key = inp.key.trim() || inp.id
        return {
          id: `input:${inp.id}`,
          key,
          label: `#${key}`,
          typeLabel:
            inp.type && inp.type.type !== 'any'
              ? compactTypeLabel(inp.type)
              : undefined,
          typeTitle: inp.type ? flowTypeLabel(inp.type) : undefined,
          detail: inp.sourceLabel,
          wired: inp.wired,
          segment: { kind: 'input', inputId: inp.id },
        }
      })
    }
    return pills.map((pill) => {
      const bare = pill.label.replace(/^#/, '')
      return {
        id: `pill:${pill.id}`,
        key: bare,
        label: pill.label.startsWith('#') ? pill.label : `#${pill.label}`,
        typeLabel:
          pill.type.type !== 'any' ? compactTypeLabel(pill.type) : undefined,
        typeTitle: flowTypeLabel(pill.type),
        segment: { kind: 'ref', ref: pill.ref },
      }
    })
  })

  const filteredSuggestions = $derived.by<SuggestionItem[]>(() => {
    if (!hashQuery) return []
    const q = hashQuery.query.trim().toLowerCase()
    if (!q) return allSuggestions
    return allSuggestions.filter(
      (item) =>
        item.key.toLowerCase().includes(q) ||
        item.label.toLowerCase().includes(q) ||
        (item.detail?.toLowerCase().includes(q) ?? false),
    )
  })

  const popoverOpen = $derived(
    !disabled && hashQuery !== null && dismissedAtPos !== hashQuery.from,
  )

  const hintText = $derived.by(() => {
    if (disabled) return ''
    if (isInputMode) {
      return (inputs?.length ?? 0) === 0
        ? 'Drop a wire onto + Drop input on the block to attach values, then type # to insert.'
        : 'Type # to insert an attached input, or click a reference chip below.'
    }
    return pills.length > 0 ? 'Type # to insert a value reference.' : ''
  })

  function describeChip(
    segment: Exclude<FlowTemplateSegment, { kind: 'text' }>,
  ): TemplateChipDisplay {
    if (segment.kind === 'input') {
      const inp = inputs?.find((item) => item.id === segment.inputId)
      const key = inp?.key.trim() || segment.inputId
      const label = `#${key}`
      const missing = Boolean(isInputMode && (!inp || inp.wired === false))
      return {
        label,
        missing,
        title: missing
          ? `Unwired input ${label} — connect a value or remove it`
          : inp?.sourceLabel
            ? `${label} ← ${inp.sourceLabel}`
            : label,
      }
    }
    if (segment.kind === 'ref') {
      return { label: valueRefLabel(segment.ref, values, graph) }
    }
    return { label: '${expression}' }
  }

  function pickSuggestion(item: SuggestionItem): void {
    const ed = editor
    if (!ed || disabled) return
    const activeQuery = hashQuery ?? ed.getHashQuery()
    dismissedAtPos = null
    hashQuery = null
    ed.insertChip(
      item.segment,
      activeQuery ? { from: activeQuery.from, to: activeQuery.to } : undefined,
    )
  }

  /** Inserts a value reference chip at the active caret (or replaces `#query`). */
  export function insertRef(ref: ValueRef): void {
    const ed = editor
    if (!ed || disabled) return
    const activeQuery = hashQuery ?? ed.getHashQuery()
    dismissedAtPos = null
    hashQuery = null
    ed.insertChip(
      { kind: 'ref', ref },
      activeQuery ? { from: activeQuery.from, to: activeQuery.to } : undefined,
    )
  }

  /** Inserts a plugged-input `#Reference` chip at the active caret (or replaces `#query`). */
  export function insertInput(inputId: string): void {
    const ed = editor
    if (!ed || disabled) return
    const activeQuery = hashQuery ?? ed.getHashQuery()
    dismissedAtPos = null
    hashQuery = null
    ed.insertChip(
      { kind: 'input', inputId },
      activeQuery ? { from: activeQuery.from, to: activeQuery.to } : undefined,
    )
  }

  function handleEditorKeydown(event: KeyboardEvent): boolean {
    if (!popoverOpen) return false
    // Guard against IME composition confirmation Enter (Safari/CJK/dead keys):
    // return `true` without preventDefault so native IME confirms normally
    // while ProseMirror skips baseKeymap splitBlock and we keep the popover open.
    if (event.isComposing || event.keyCode === 229) return true

    if (event.key === 'ArrowDown') {
      if (filteredSuggestions.length === 0) return false
      event.preventDefault()
      activeIndex = (activeIndex + 1) % filteredSuggestions.length
      return true
    }
    if (event.key === 'ArrowUp') {
      if (filteredSuggestions.length === 0) return false
      event.preventDefault()
      activeIndex =
        (activeIndex - 1 + filteredSuggestions.length) %
        filteredSuggestions.length
      return true
    }
    if (event.key === 'Enter' || event.key === 'Tab') {
      if (filteredSuggestions.length === 0) return false
      event.preventDefault()
      const chosen =
        filteredSuggestions[activeIndex] ?? filteredSuggestions[0]
      if (chosen) pickSuggestion(chosen)
      return true
    }
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      dismissedAtPos = hashQuery?.from ?? null
      return true
    }
    return false
  }

  // Mount ProseMirror once when `host` attaches
  $effect(() => {
    const element = host
    if (!element) return
    const ed = untrack(() =>
      createTemplateRichEditor({
        element,
        segments: normalizeTemplateSegments(segments),
        editable: !disabled,
        placeholder,
        describeChip,
        onChange(next) {
          const key = JSON.stringify(next)
          if (key === lastEmittedKey) return
          lastEmittedKey = key
          onchange(next)
        },
        onQueryChange(q) {
          if (!q || q.from !== dismissedAtPos) {
            dismissedAtPos = null
          }
          hashQuery = q
          activeIndex = 0
        },
        onKeyDown: handleEditorKeydown,
        onBlur() {
          hashQuery = null
          dismissedAtPos = null
        },
      }),
    )
    editor = ed
    return () => {
      ed.destroy()
      editor = null
    }
  })

  // Sync external `segments` updates into ProseMirror without clobbering user caret
  $effect(() => {
    const target = editor
    const next = normalizeTemplateSegments(segments)
    const key = JSON.stringify(next)
    if (!target || key === lastEmittedKey) return
    lastEmittedKey = key
    target.setSegments(next)
  })

  // Sync editable state & placeholder
  $effect(() => {
    editor?.setEditable(!disabled)
  })
  $effect(() => {
    editor?.setPlaceholder(placeholder)
  })

  // Live-redraw inline chip labels when plugged inputs are renamed or rewired
  $effect(() => {
    const target = editor
    void [inputs, values, graph]
    untrack(() => target?.redraw())
  })

  // Clamp active highlight index when filtered options shrink
  $effect(() => {
    if (filteredSuggestions.length === 0) {
      activeIndex = 0
    } else if (activeIndex >= filteredSuggestions.length) {
      activeIndex = 0
    }
  })

  // Keep accessible ARIA attributes current on the contenteditable textbox
  $effect(() => {
    const target = editor
    if (!target) return
    const listed = popoverOpen && filteredSuggestions.length > 0
    target.setAttributes({
      id: id || undefined,
      role: 'textbox',
      'aria-multiline': 'true',
      'aria-label': ariaLabel,
      'aria-readonly': disabled ? 'true' : undefined,
      'aria-describedby': hintText ? `${uid}-hint` : undefined,
      'aria-autocomplete': 'list',
      'aria-controls': listed ? `${uid}-listbox` : undefined,
      'aria-activedescendant': listed ? `${uid}-opt-${activeIndex}` : undefined,
    })
  })
</script>

<div class="flow-template-field">
  {#if hintText}
    <p id={`${uid}-hint`} class="flow-template-hint muted small">{hintText}</p>
  {/if}

  <div
    class="flow-template-editor-wrap"
    class:is-disabled={disabled}
    style:anchor-name={anchorName}
  >
    <div bind:this={host} class="flow-template-editor"></div>

    {#if popoverOpen}
      <div
        id={`${uid}-listbox`}
        class="flow-template-popover"
        role="listbox"
        aria-label={`Insert reference into ${ariaLabel}`}
        style:position-anchor={anchorName}
      >
        {#if filteredSuggestions.length > 0}
          {#each filteredSuggestions as item, idx (item.id)}
            <button
              type="button"
              id={`${uid}-opt-${idx}`}
              role="option"
              aria-selected={idx === activeIndex ? 'true' : 'false'}
              class="flow-template-option"
              class:is-active={idx === activeIndex}
              onmousedown={(event) => event.preventDefault()}
              onmouseenter={() => {
                activeIndex = idx
              }}
              onclick={() => pickSuggestion(item)}
            >
              <span class="flow-template-option-main">
                <span class="flow-template-option-label">{item.label}</span>
                {#if item.detail}
                  <span class="flow-template-option-detail">{item.detail}</span>
                {/if}
              </span>
              {#if item.typeLabel}
                <span class="flow-data-pill-type" title={item.typeTitle}>
                  {item.typeLabel}
                </span>
              {/if}
            </button>
          {/each}
        {:else if isInputMode && (inputs?.length ?? 0) === 0}
          <div class="flow-template-popover-empty muted small">
            No attached inputs yet. Drop a wire onto <strong>+ Drop input</strong> on the block first.
          </div>
        {:else}
          <div class="flow-template-popover-empty muted small">
            No matching references for “#{hashQuery?.query ?? ''}”.
          </div>
        {/if}
      </div>
    {/if}
  </div>

  {#if !disabled && isInputMode && (inputs?.length ?? 0) > 0}
    <div class="flow-template-quick-chips" role="group" aria-label="Insert attached input">
      {#each inputs ?? [] as inp (inp.id)}
        {@const key = inp.key.trim() || inp.id}
        <button
          type="button"
          class="flow-template-quick-chip"
          class:is-missing={inp.wired === false}
          title={inp.sourceLabel ? `Insert #${key} (${inp.sourceLabel})` : `Insert #${key}`}
          onmousedown={(event) => event.preventDefault()}
          onclick={() => insertInput(inp.id)}
        >
          <span>#{key}</span>
          {#if inp.type && inp.type.type !== 'any'}
            <span class="flow-data-pill-type" title={flowTypeLabel(inp.type)}>
              {compactTypeLabel(inp.type)}
            </span>
          {/if}
        </button>
      {/each}
    </div>
  {/if}
</div>
