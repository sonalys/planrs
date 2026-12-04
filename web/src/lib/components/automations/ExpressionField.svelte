<script lang="ts" module>
  /**
   * Custom highlights are registered by name for the whole page, so every
   * field adds its ranges to one highlight a severity (highlight-text-ranges).
   */
  const supportsHighlights = typeof CSS !== 'undefined' && 'highlights' in CSS
  const highlights: Partial<Record<'error' | 'warning', Highlight>> = {}

  function highlightOf(severity: 'error' | 'warning'): Highlight {
    let highlight = highlights[severity]
    if (!highlight) {
      highlight = new Highlight()
      highlight.priority = severity === 'error' ? 1 : 0
      highlights[severity] = highlight
      CSS.highlights.set(`automation-${severity}`, highlight)
    }
    return highlight
  }
</script>

<script lang="ts">
  import { onDestroy, tick, untrack } from 'svelte'
  import {
    type Checked,
    type Completion,
    type Diagnostic,
    type DslType,
    diagnosticSegments,
  } from '@/lib/models/automations'

  interface Props {
    value: string
    /** The names the expression may use, with their types. */
    env: Record<string, DslType>
    /** The type the expression must give; null for any. */
    expected: DslType | null
    ariaLabel: string
    placeholder?: string
    disabled?: boolean
    /** Problems a save found for it, shown with the checker's own. */
    problems?: readonly string[]
    check: (expression: string, env: Record<string, DslType>, expected: DslType | null) => Checked
    complete: (
      expression: string,
      cursor: number,
      env: Record<string, DslType>,
      expected: DslType | null,
    ) => Completion[]
    onchange: (value: string) => void
  }

  let {
    value,
    env,
    expected,
    ariaLabel,
    placeholder = '',
    disabled = false,
    problems = [],
    check,
    complete,
    onchange,
  }: Props = $props()
  const uid = $props.id()

  let input = $state<HTMLTextAreaElement | null>(null)
  let backdrop = $state<HTMLElement | null>(null)
  let items = $state<Completion[]>([])
  let open = $state(false)
  let active = $state(0)
  /**
   * Whether the checker's findings are shown: once the writer paused or
   * left the field, not at every keystroke (forms).
   */
  let settled = $state(untrack(() => value.trim() !== ''))
  let settle: ReturnType<typeof setTimeout> | null = null

  const checked = $derived(value.trim() === '' ? null : check(value, env, expected))
  const diagnostics: Diagnostic[] = $derived(settled && checked ? checked.diagnostics : [])
  const errors = $derived(diagnostics.filter((entry) => entry.severity === 'error'))
  const invalid = $derived(errors.length > 0 || problems.length > 0)
  const segments = $derived(supportsHighlights ? [] : diagnosticSegments(value, diagnostics))

  // Underline what the checker marks, on the layer behind the field: a
  // field's own text cannot hold a range.
  const ranges: Array<{ severity: 'error' | 'warning'; range: Range }> = []
  function clearRanges(): void {
    for (const { severity, range } of ranges.splice(0)) highlights[severity]?.delete(range)
  }
  $effect(() => {
    if (!supportsHighlights) return
    clearRanges()
    const node = backdrop?.firstChild
    if (!node || node.nodeType !== Node.TEXT_NODE) return
    const length = node.textContent?.length ?? 0
    for (const { from, to, severity } of diagnostics) {
      const range = new Range()
      range.setStart(node, Math.min(from, length))
      // A problem with no width (nothing written where something is
      // needed) marks the character before it.
      range.setEnd(node, Math.min(Math.max(to, from === to ? from + 1 : to), length))
      highlightOf(severity).add(range)
      ranges.push({ severity, range })
    }
  })
  onDestroy(() => {
    clearRanges()
    if (settle) clearTimeout(settle)
  })

  /**
   * Reads what can be written at the cursor. `auto`: after typing, the
   * list opens only on a word being written or after a `.`, never on an
   * empty place, where Enter and Tab stay the field's own.
   */
  function refresh(show: boolean | 'auto' = open): void {
    if (!input || disabled) return
    // The field's own text: the owner may not have handed the value back yet.
    const text = input.value
    const cursor = input.selectionStart ?? text.length
    items = complete(text, cursor, env, expected)
    active = 0
    const first = items[0]
    const word = first ? text.slice(first.from, cursor) : ''
    const wanted =
      show === 'auto' ? word !== '' || text.slice(0, cursor).trimEnd().endsWith('.') : show
    // A word written out in full needs no list.
    open = wanted && items.length > 0 && !(items.length === 1 && first.insert === word)
  }

  function handleInput(event: Event & { currentTarget: HTMLTextAreaElement }): void {
    onchange(event.currentTarget.value)
    settled = false
    if (settle) clearTimeout(settle)
    settle = setTimeout(() => (settled = true), 500)
    void tick().then(() => refresh('auto'))
  }

  async function accept(item: Completion): Promise<void> {
    const next = value.slice(0, item.from) + item.insert + value.slice(item.to)
    onchange(next)
    await tick()
    const caret = item.from + item.insert.length
    input?.focus()
    input?.setSelectionRange(caret, caret)
    // What fits after it: the arguments of a function just written.
    refresh(item.insert.endsWith('(') || item.insert.endsWith('.'))
  }

  function handleKeydown(event: KeyboardEvent): void {
    // Keys that compose a character are the keyboard's.
    if (event.isComposing) return
    if (event.key === ' ' && event.ctrlKey) {
      event.preventDefault()
      refresh(true)
      return
    }
    if (!open) return
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      const step = event.key === 'ArrowDown' ? 1 : -1
      active = (active + step + items.length) % items.length
      document.getElementById(`${uid}-option-${active}`)?.scrollIntoView?.({ block: 'nearest' })
    } else if (event.key === 'Enter' || event.key === 'Tab') {
      event.preventDefault()
      void accept(items[active])
    } else if (event.key === 'Escape') {
      // Closes the suggestions, not the dialog the field is in: a dialog
      // takes an Escape that nothing prevented as a request to close.
      event.preventDefault()
      event.stopPropagation()
      open = false
    }
  }

  function handleBlur(): void {
    open = false
    settled = true
  }
</script>

<div class="expression-field" class:invalid>
  <div class="expression-input">
    {#if supportsHighlights}
      <pre class="expression-backdrop" aria-hidden="true" bind:this={backdrop}>{`${value}\n`}</pre>
    {:else}
      <pre class="expression-backdrop" aria-hidden="true">{#each segments as segment, index (index)}{#if segment.severity}<mark
              class={`expression-mark ${segment.severity}`}>{segment.text}</mark
            >{:else}{segment.text}{/if}{/each}{'\n'}</pre>
    {/if}
    <textarea
      bind:this={input}
      class="expression-text"
      rows="1"
      {value}
      {placeholder}
      {disabled}
      aria-label={ariaLabel}
      aria-autocomplete="list"
      aria-controls={open ? `${uid}-suggestions` : undefined}
      aria-activedescendant={open ? `${uid}-option-${active}` : undefined}
      aria-invalid={invalid ? 'true' : 'false'}
      aria-describedby={`${uid}-findings ${uid}-type`}
      autocomplete="off"
      autocapitalize="none"
      autocorrect="off"
      spellcheck="false"
      oninput={handleInput}
      onkeydown={handleKeydown}
      onclick={() => refresh()}
      onblur={handleBlur}
    ></textarea>
    {#if open}
      <div class="expression-popup">
      <ul class="expression-suggestions" role="listbox" id={`${uid}-suggestions`} aria-label="Suggestions">
        {#each items as item, index (index)}
          <!-- The field keeps the focus: a press on a suggestion writes it. -->
          <li
            role="option"
            id={`${uid}-option-${index}`}
            class="expression-suggestion"
            class:active={index === active}
            aria-selected={index === active}
            onpointerdown={(event) => {
              event.preventDefault()
              void accept(item)
            }}
          >
            <span class="expression-suggestion-label">{item.label}</span>
            <span class="expression-suggestion-kind">{item.kind}</span>
            <span class="muted small expression-suggestion-detail">{item.detail}</span>
          </li>
        {/each}
      </ul>
      {#if items[active]?.info}
        <p class="muted small expression-info">{items[active].info}</p>
      {/if}
      </div>
    {/if}
  </div>

  <p class="muted small expression-type" id={`${uid}-type`}>{#if value.trim() === ''}Ctrl+Space lists what you can write.{/if}</p>

  <!-- Always there, so what the checker finds after a pause is said
       (accessible-error-announcement: one polite region a field). -->
  <ul class="expression-findings" id={`${uid}-findings`} aria-live="polite">
    {#each diagnostics as entry, index (index)}
      <li class={entry.severity === 'error' ? 'automation-problem' : 'expression-warning'}>
        {entry.message}
      </li>
    {/each}
    {#each problems.filter((message) => !diagnostics.some((entry) => entry.message === message)) as message (message)}
      <li class="automation-problem">{message}</li>
    {/each}
  </ul>
</div>
