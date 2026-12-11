<script module lang="ts">
  type KatexApi = Pick<typeof import('katex'), 'render'>

  let loadedKatex: KatexApi | null = null
  let katexPromise: Promise<KatexApi> | null = null
  // VoiceOver skips identical consecutive status announcements even after
  // emptying the live region (`copy-button` guidance).
  let lastCopyAnnouncement = ''

  /**
   * FR-MATH-001: Lazily load KaTeX and its bundled stylesheet once so math
   * blocks render completely offline without adding cost to pages without math.
   */
  function loadKatex(): Promise<KatexApi> {
    if (loadedKatex) return Promise.resolve(loadedKatex)
    katexPromise ??= Promise.all([
      import('katex'),
      import('katex/dist/katex.min.css'),
    ])
      .then(([mod]) => {
        const api: KatexApi =
          typeof mod.render === 'function' ? mod : mod.default
        loadedKatex = api
        return api
      })
      .catch((error: unknown) => {
        katexPromise = null
        throw error
      })
    return katexPromise
  }
</script>

<script lang="ts">
  import { tick } from 'svelte'
  import Icon from '@/lib/components/common/Icon.svelte'
  import { ClipboardContent, copyContent } from '@/lib/editor/clipboardCommands'
  import {
    clampMathLatex,
    insertMathSnippet,
    MATH_SNIPPETS,
    MAX_MATH_LATEX_LENGTH,
    type MathBlockConfig,
    parseMathConfig,
  } from '@/lib/models/page/math'

  interface Props {
    /** Stored math block config (`{ latex }`, DR-0099). */
    math: MathBlockConfig | null | undefined
    /** Whether the current member can edit the formula (FR-MATH-010). */
    canWrite?: boolean
    /** Open directly in edit mode when writable (FR-MATH-010). */
    initialEditing?: boolean
    /** Persist an updated math block configuration (FR-MATH-006). */
    onChange?: (next: MathBlockConfig) => unknown
  }

  let {
    math,
    canWrite = false,
    initialEditing = false,
    onChange,
  }: Props = $props()

  // FR-MATH-002: Safe DOM rendering with `trust: false` blocks untrusted
  // commands such as `\href`, `\htmlStyle`, and `\htmlData`. Render strictly
  // first so valid formulas parse once, falling back to `throwOnError: false`
  // only when a syntax error is caught.
  const KATEX_STRICT_RENDER_OPTIONS = {
    displayMode: true,
    throwOnError: true,
    strict: 'ignore' as const,
    trust: false,
  }

  const KATEX_FALLBACK_RENDER_OPTIONS = {
    displayMode: true,
    throwOnError: false,
    strict: 'ignore' as const,
    trust: false,
  }

  const uid = $props.id()
  const textareaId = `${uid}-latex`
  const hintId = `${uid}-hint`
  const errorId = `${uid}-error`

  const parsed = $derived(parseMathConfig(math))
  const savedLatex = $derived(parsed?.latex ?? '')
  const hasFormula = $derived(savedLatex.trim().length > 0)

  let editing = $state(false)
  let draft = $state('')
  let syntaxError = $state<string | null>(null)
  let katexApi = $state<KatexApi | null>(loadedKatex)
  let katexLoadError = $state(false)

  let displayEl = $state<HTMLDivElement | null>(null)
  let previewEl = $state<HTMLDivElement | null>(null)
  let textareaEl = $state<HTMLTextAreaElement | null>(null)
  let editorFormEl = $state<HTMLFormElement | null>(null)
  let editBtnEl = $state<HTMLButtonElement | null>(null)
  let emptyBtnEl = $state<HTMLButtonElement | null>(null)

  let copyOutcome = $state<'copied' | 'failed' | null>(null)
  let copyStatusText = $state('')
  let copyTimer: ReturnType<typeof setTimeout> | null = null

  const activeLatex = $derived(editing ? draft : savedLatex)
  const activeContainer = $derived(editing ? previewEl : displayEl)

  let initialApplied = false
  $effect(() => {
    if (initialApplied) return
    initialApplied = true
    if (canWrite && initialEditing) {
      draft = savedLatex
      editing = true
    }
  })

  // Exit edit mode immediately if write permission is revoked.
  $effect(() => {
    if (!canWrite && editing) {
      editing = false
      draft = savedLatex
    }
  })

  // Focus the textarea once per edit session without stealing focus on edits.
  let focusedSession = false
  $effect(() => {
    if (!editing) {
      focusedSession = false
      return
    }
    if (textareaEl && !focusedSession) {
      focusedSession = true
      textareaEl.focus({ preventScroll: true })
      const end = textareaEl.value.length
      textareaEl.setSelectionRange(end, end)
    }
  })

  // FR-MATH-001: Load KaTeX lazily as soon as a formula is rendered or edited.
  $effect(() => {
    if (katexApi || katexLoadError) return
    if (!editing && !hasFormula) return
    let cancelled = false
    void loadKatex().then(
      (api) => {
        if (!cancelled) katexApi = api
      },
      () => {
        if (!cancelled) katexLoadError = true
      },
    )
    return () => {
      cancelled = true
    }
  })

  function formatKatexError(error: unknown): string {
    if (error instanceof Error) {
      const message = error.message
        .replace(/^KaTeX parse error:\s*/i, '')
        .trim()
      if (message !== '') return message
    }
    return 'Invalid LaTeX syntax'
  }

  // FR-MATH-002, FR-MATH-005: Render into a dedicated DOM element ref via
  // `katex.render` (never `innerHTML`) and validate syntax safely.
  $effect(() => {
    const container = activeContainer
    const source = activeLatex
    if (source.trim() === '') {
      container?.replaceChildren()
      syntaxError = null
      return
    }
    if (!container) return
    const katex = katexApi
    if (!katex) return

    try {
      katex.render(source, container, KATEX_STRICT_RENDER_OPTIONS)
      syntaxError = null
    } catch (error) {
      syntaxError = formatKatexError(error)
      try {
        katex.render(source, container, KATEX_FALLBACK_RENDER_OPTIONS)
      } catch {
        container.textContent = source
      }
    }
  })

  $effect(() => {
    return () => {
      if (copyTimer) {
        clearTimeout(copyTimer)
        copyTimer = null
      }
    }
  })

  function startEditing(): void {
    if (!canWrite) return
    draft = savedLatex
    editing = true
  }

  async function restoreCardFocus(): Promise<void> {
    await tick()
    if (editBtnEl) {
      editBtnEl.focus({ preventScroll: true })
    } else if (emptyBtnEl) {
      emptyBtnEl.focus({ preventScroll: true })
    }
  }

  /** FR-MATH-006: Emit updated config and exit edit mode. */
  function save(): void {
    if (!canWrite) return
    const shouldRestoreFocus =
      document.activeElement instanceof Node &&
      (editorFormEl?.contains(document.activeElement) ?? false)
    const nextLatex = clampMathLatex(draft)
    editing = false
    if (nextLatex !== savedLatex) {
      void onChange?.({ latex: nextLatex })
    }
    if (shouldRestoreFocus) {
      void restoreCardFocus()
    }
  }

  /** FR-MATH-006: Discard draft changes without calling `onChange`. */
  function cancel(): void {
    const shouldRestoreFocus =
      document.activeElement instanceof Node &&
      (editorFormEl?.contains(document.activeElement) ?? false)
    draft = savedLatex
    editing = false
    if (shouldRestoreFocus) {
      void restoreCardFocus()
    }
  }

  function handleSubmit(event: SubmitEvent): void {
    event.preventDefault()
    save()
  }

  /**
   * FR-MATH-006: Ctrl/Cmd+Enter saves and Escape cancels, guarded against
   * active IME composition (`isComposing` + Safari `keyCode === 229`).
   */
  function handleTextareaKeydown(event: KeyboardEvent): void {
    if (event.isComposing || event.keyCode === 229) {
      return
    }
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
      event.preventDefault()
      event.stopPropagation()
      save()
      return
    }
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      cancel()
    }
  }

  /** FR-MATH-007: Insert a LaTeX snippet at the current selection or end. */
  function applySnippet(snippetLatex: string): void {
    const start = textareaEl?.selectionStart ?? draft.length
    const end = textareaEl?.selectionEnd ?? start
    const next = insertMathSnippet(draft, snippetLatex, start, end)
    draft = next.value
    void tick().then(() => {
      if (!textareaEl) return
      textareaEl.focus({ preventScroll: true })
      textareaEl.setSelectionRange(next.cursor, next.cursor)
    })
  }

  /** FR-MATH-004: Click-to-edit on the rendered formula without stealing text selection. */
  function handleDisplayClick(event: MouseEvent): void {
    if (!canWrite || event.defaultPrevented) return
    const selected = window.getSelection()?.toString() ?? ''
    if (selected.length > 0) return
    startEditing()
  }

  /** FR-MATH-008: Copy raw LaTeX source with live-region feedback. */
  async function copyLatex(): Promise<void> {
    if (!hasFormula) return
    const content = new ClipboardContent()
    content.setData('text/plain', savedLatex)
    let copied = await copyContent(content)
    if (!copied && typeof navigator.clipboard?.writeText === 'function') {
      try {
        await navigator.clipboard.writeText(savedLatex)
        copied = true
      } catch {
        copied = false
      }
    }

    if (copyTimer) clearTimeout(copyTimer)
    copyOutcome = null
    copyStatusText = ''
    let message = copied ? 'Copied' : 'Copy failed'
    if (message === lastCopyAnnouncement) {
      message += '\u00A0'
    }
    lastCopyAnnouncement = message

    const applyStatus = (): void => {
      copyOutcome = copied ? 'copied' : 'failed'
      copyStatusText = message
    }
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(applyStatus)
    } else {
      applyStatus()
    }
    copyTimer = setTimeout(() => {
      copyOutcome = null
      copyStatusText = ''
      copyTimer = null
    }, 1800)
  }
</script>

<article
  class="math-card"
  data-editing={editing ? '' : undefined}
  data-empty={!editing && !hasFormula ? '' : undefined}
>
  {#if editing && canWrite}
    <div
      class="math-preview-surface"
      aria-busy={draft.trim() !== '' && !katexApi && !katexLoadError
        ? 'true'
        : undefined}
    >
      {#if draft.trim() === ''}
        <p class="math-preview-placeholder">Formula preview</p>
      {:else if katexLoadError}
        <code class="math-fallback-code">{draft}</code>
      {:else}
        {#if !katexApi}
          <span class="math-loading skeleton" aria-hidden="true"></span>
        {/if}
        <div
          class="math-render"
          bind:this={previewEl}
          hidden={!katexApi}
        ></div>
      {/if}
    </div>

    <div class:visually-hidden={!syntaxError} role="status">
      {#if syntaxError}
        <p id={errorId} class="math-error">
          <Icon name="alert-circle" size={14} class="math-error-icon" />
          <span>{syntaxError}</span>
        </p>
      {/if}
    </div>

    <form
      class="math-editor"
      bind:this={editorFormEl}
      onsubmit={handleSubmit}
    >
      <div class="math-editor-header">
        <label class="math-editor-label" for={textareaId}>LaTeX formula</label>
        <span id={hintId} class="math-editor-hint">
          Ctrl/Cmd+Enter to save · Esc to cancel
        </span>
      </div>

      <textarea
        id={textareaId}
        name="latex"
        class="math-textarea"
        bind:this={textareaEl}
        bind:value={draft}
        rows={3}
        maxlength={MAX_MATH_LATEX_LENGTH}
        placeholder="E = mc^2"
        autocorrect="off"
        autocapitalize="none"
        spellcheck="false"
        aria-invalid={syntaxError ? 'true' : undefined}
        aria-describedby={syntaxError ? `${errorId} ${hintId}` : hintId}
        onkeydown={handleTextareaKeydown}
      ></textarea>

      <div class="math-editor-bar">
        <div
          class="math-snippets"
          role="group"
          aria-label="Insert LaTeX snippet"
        >
          {#each MATH_SNIPPETS as snippet (snippet.label)}
            <button
              type="button"
              class="math-snippet-btn"
              title={snippet.latex}
              onclick={() => applySnippet(snippet.latex)}
            >
              {snippet.label}
            </button>
          {/each}
        </div>

        <div class="math-editor-actions">
          <button
            type="button"
            class="secondary small math-cancel-btn"
            onclick={cancel}
          >
            Cancel
          </button>
          <button type="submit" class="small math-done-btn">Done</button>
        </div>
      </div>
    </form>
  {:else if hasFormula}
    <!-- FR-MATH-004, FR-MATH-009: Keyboard and assistive-tech users can focus
         `.math-display` to scroll wide equations horizontally with arrow keys
         (WCAG scrollable-region-focusable) and use the native Edit formula
         button in `.math-card-actions` below. -->
    <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions, a11y_no_noninteractive_tabindex -->
    <div
      class="math-display"
      class:math-display-editable={canWrite}
      role="region"
      aria-label="Math formula"
      tabindex="0"
      aria-busy={!katexApi && !katexLoadError ? 'true' : undefined}
      onclick={canWrite ? handleDisplayClick : undefined}
    >
      {#if katexLoadError}
        <code class="math-fallback-code">{savedLatex}</code>
      {:else}
        {#if !katexApi}
          <span class="math-loading skeleton" aria-hidden="true"></span>
        {/if}
        <div
          class="math-render"
          bind:this={displayEl}
          hidden={!katexApi}
        ></div>
      {/if}
    </div>

    {#if syntaxError}
      <p class="math-error math-error-display" role="status">
        <Icon name="alert-circle" size={14} class="math-error-icon" />
        <span>{syntaxError}</span>
      </p>
    {/if}

    <footer class="math-card-actions">
      <span class="math-copy-wrap">
        <button
          type="button"
          class="math-action-btn math-copy-btn"
          aria-label="Copy LaTeX"
          title="Copy LaTeX"
          data-copied={copyOutcome === 'copied' ? '' : undefined}
          data-failed={copyOutcome === 'failed' ? '' : undefined}
          onclick={copyLatex}
        >
          <Icon name={copyOutcome === 'copied' ? 'check' : 'copy'} size={15} />
        </button>
        <span class="math-copy-status" role="status">{copyStatusText}</span>
      </span>
      {#if canWrite}
        <button
          type="button"
          class="math-action-btn math-edit-btn"
          bind:this={editBtnEl}
          aria-label="Edit formula"
          title="Edit formula"
          onclick={startEditing}
        >
          <Icon name="pencil" size={15} />
        </button>
      {/if}
    </footer>
  {:else if canWrite}
    <button
      type="button"
      class="math-empty-trigger"
      bind:this={emptyBtnEl}
      onclick={startEditing}
    >
      <Icon name="sigma" size={16} />
      <span>Add math formula…</span>
    </button>
  {:else}
    <div class="math-empty-readonly">
      <Icon name="sigma" size={16} />
      <span>Empty math formula</span>
    </div>
  {/if}
</article>
