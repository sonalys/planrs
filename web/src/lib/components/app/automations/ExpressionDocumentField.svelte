<script lang="ts">
  import { onDestroy, tick, untrack } from 'svelte'
  import {
    type ExpressionContext,
    type ExpressionLabels,
    type ExpressionPmNode,
    type ExpressionRule,
    expressionPmFromXml,
  } from '@/lib/api/wasm'
  import { announceStatus, clearStatus } from '@/lib/app/core/notices.svelte'
  import { pluginCatalogState } from '@/lib/app/plugins/pluginCatalog.svelte'
  import MemberAvatar from '@/lib/components/common/MemberAvatar.svelte'
  import type { Completion, Diagnostic, DslType } from '@/lib/models/automations/automations'
  import {
    hasFullName,
    type MentionUser,
    memberDisplayName,
    userMentionOptions,
  } from '@/lib/models/workspace/users'
  import type { ExpressionDocumentEditor, ValueQuery } from './expressionDocumentEditor'
  import { loadExpressionDocumentEditor } from './expressionDocumentEditorLoader'
  import type { ExpressionNames, NodeAttrs } from '@/lib/models/automations/expressionSchema'
  import { type ExpressionValue, type ExpressionValues, matchingValues } from '@/lib/models/automations/expressionValues'
  import ValueTreePicker from './ValueTreePicker.svelte'

  /*
   * An expression of an automation bound to its document (DR-0074 decision
   * 7): the field's document is the stored expression, its nodes drawn with
   * their current names, checked by the core one call a change, every
   * problem marked where it comes from (FR-AUTO-210). `@` picks a user in
   * code (FR-AUTO-109); text spelling a node is lifted as it is typed
   * (FR-AUTO-214); paste imports Rhai, keeps a copied fragment's nodes, and
   * refuses a character XML forbids (FR-AUTO-209, FR-AUTO-219,
   * FR-AUTO-220). `#` picks a value in code and in a text value's text, a
   * For each's item fields first, or the whole tree (FR-AUTO-116, DR-0070
   * decision 9). Dark until DR-0074's flip mounts it (package E4).
   */

  interface Props {
    /** The expression's stored XML; empty for an empty expression. */
    value: string
    /** Each value's generated name and the names the expression may use, with their types. */
    env: Record<string, DslType>
    /** The type the expression must give; null for any. */
    expected: DslType | null
    /** The For each's item name; empty outside one. */
    item?: string
    /** Each generated name to the name the writer knows it by, for messages. */
    labels?: ExpressionLabels
    /** The current names of values, columns, and plugins, which nodes are drawn with. */
    names?: Partial<Pick<ExpressionNames, 'value' | 'column' | 'plugin'>>
    ariaLabel: string
    placeholder?: string
    disabled?: boolean
    /** The workspace's users, which `@` lists and user nodes are drawn with. */
    users?: readonly MentionUser[]
    /** The writer, listed first by `@`. */
    currentUser?: MentionUser | null
    /** The values `#` lists (`pageExpressionValues`); none lists nothing. */
    values?: ExpressionValues | null
    /** The rule the field is of, which it is checked in (DR-0074 package P3); none for no rule. */
    rule?: ExpressionRule | null
    /** The stored XML after each change of the writer's. */
    onchange: (xml: string) => void
  }

  let {
    value,
    env,
    expected,
    item = '',
    labels = {},
    names = {},
    ariaLabel,
    placeholder = '',
    disabled = false,
    users = [],
    currentUser = null,
    values = null,
    rule = null,
    onchange,
  }: Props = $props()
  const uid = $props.id()

  type Suggestion =
    | { kind: 'completion'; item: Completion }
    | { kind: 'user'; user: MentionUser }
    | { kind: 'value'; value: ExpressionValue }
    /** "Browse all values…": the value tree. */
    | { kind: 'browse' }

  const EMPTY: ExpressionPmNode = { type: 'doc', content: [{ type: 'paragraph' }] }
  /** How long after the focus moves on the findings are said. */
  const SAY_LATER_MS = 500

  /** The stored XML read as the field's document; loading never rewrites. */
  function read(xml: string): { doc: ExpressionPmNode } | { wording: string } {
    if (xml === '') return { doc: EMPTY }
    const answer = expressionPmFromXml(xml)
    if ('doc' in answer) return answer
    return {
      wording:
        'wording' in answer ? answer.wording : 'This expression is too long to read.',
    }
  }

  let host = $state<HTMLElement | null>(null)
  let field = $state.raw<ExpressionDocumentEditor | null>(null)
  let loadFailed = $state(false)
  let destroyed = false
  /**
   * The XML the field shows: the owner handing back what the field wrote is
   * read again by nothing (one call of the core a change).
   */
  let written = untrack(() => value)
  const first = untrack(() => read(value))
  /** The document the editor opens with. */
  let opening: ExpressionPmNode | null = 'doc' in first ? first.doc : null
  /** A stored expression this version does not read (FR-AUTO-208, FR-AUTO-215). */
  let unread = $state<string | null>('wording' in first ? first.wording : null)

  let findings = $state.raw<Diagnostic[]>([])
  /** Whether findings are said: once the writer paused or left, not at each key. */
  let settled = $state(untrack(() => value !== ''))
  let settle: ReturnType<typeof setTimeout> | null = null
  /** A paste refused, and why (FR-AUTO-220), until the next change. */
  let refusal = $state('')
  /** The findings' summary said last; empty when none is. */
  let announced = ''
  /** The field's status in the page's one polite region (FR-NOTICE-019), 0 for none. */
  let said = 0
  /** A status waiting to be said, a moment after the focus moved on. */
  let saying: ReturnType<typeof setTimeout> | null = null

  let suggestions = $state.raw<Suggestion[]>([])
  let open = $state(false)
  let active = $state(0)
  /** Where `@` or `#` and the words after it are, while a user or a value is picked. */
  let picking = $state<{ from: number; to: number; kind: 'user' | 'value' } | null>(null)
  /** Where the `#` is while the value tree is open: what it picks goes there. */
  let browsing: { from: number; to: number } | null = null
  let tree = $state<ValueTreePicker | null>(null)
  /** How many values the list showed last, to say "No values found" once. */
  let valuesFound = 0
  let accepting = false

  const shown = $derived(settled ? findings : [])
  const errors = $derived(shown.filter((entry) => entry.severity === 'error'))
  const invalid = $derived(errors.length > 0 || refusal !== '')
  const describedBy = $derived(
    shown.length > 0 || refusal ? `${uid}-help ${uid}-findings` : `${uid}-help`,
  )
  const listed = $derived(open && suggestions.length > 0)
  const shownInfo = $derived.by(() => {
    const current = suggestions[active]
    return current?.kind === 'completion' ? current.item.info : ''
  })

  const context = (): ExpressionContext => ({ env, expected, item, labels, rule })
  const drawnNames = (): ExpressionNames => ({
    value: (attrs: NodeAttrs) => names.value?.(attrs) ?? null,
    column: (id: string) => names.column?.(id) ?? null,
    user: (id: string) => users.find((user) => user.id === id)?.username ?? null,
    plugin: (id: string) =>
      names.plugin?.(id) ??
      pluginCatalogState.catalog?.plugins.find((entry) => entry.id === id)?.name ??
      null,
    item: () => item,
  })

  $effect(() => {
    if (!host || field || loadFailed || unread !== null) return
    const element = host
    loadExpressionDocumentEditor().then(
      ({ createExpressionDocumentEditor }) => {
        if (destroyed || field || !opening) return
        try {
          field = createExpressionDocumentEditor({
            element,
            doc: opening,
            context,
            names: drawnNames,
            onChange: handleChange,
            onSelect: () => refresh(open),
            onKeyDown: handleKeydown,
            onBlur: handleBlur,
            onRefused: (message) => {
              refusal = message
              announced = ''
              say(message)
            },
          })
        } catch {
          // Said as a load that failed, never a blank field.
          element.replaceChildren()
          loadFailed = true
          return
        }
        findings = field.findings().diagnostics
      },
      () => {
        if (!destroyed) loadFailed = true
      },
    )
  })

  // A value changed by the owner is shown; the writer's own is already.
  $effect(() => {
    const [target, next] = [field, value]
    untrack(() => {
      if (next === written) return
      written = next
      const shownNext = read(next)
      if ('wording' in shownNext) {
        unread = shownNext.wording
        target?.destroy()
        field = null
        return
      }
      unread = null
      opening = shownNext.doc
      if (!target) return
      if (!target.setDoc(shownNext.doc)) {
        // The other kind (a text value for an expression, or the reverse):
        // an editor of that kind, made by the effect above.
        target.destroy()
        field = null
        return
      }
      findings = target.findings().diagnostics
    })
  })
  // Types, item, labels, catalog, or the rule it is of changed: checked again.
  $effect(() => {
    const target = field
    void [env, expected, item, labels, rule, pluginCatalogState.catalog]
    untrack(() => {
      target?.recheck()
      if (target) findings = target.findings().diagnostics
    })
  })
  $effect(() => {
    const target = field
    void [users, names, item, pluginCatalogState.catalog]
    untrack(() => target?.redraw())
  })
  $effect(() => {
    // Not an update: nothing the writer changed.
    field?.editor.setEditable(!disabled, false)
  })
  $effect(() => {
    field?.setAttributes({
      role: 'textbox',
      'aria-multiline': 'true',
      'aria-label': ariaLabel,
      'aria-placeholder': placeholder || undefined,
      'aria-readonly': disabled ? 'true' : undefined,
      'aria-autocomplete': 'list',
      'aria-controls': listed ? `${uid}-suggestions` : undefined,
      'aria-activedescendant': listed ? `${uid}-option-${active}` : undefined,
      'aria-invalid': invalid ? 'true' : 'false',
      'aria-describedby': describedBy,
      'data-placeholder': placeholder || undefined,
      autocapitalize: 'none',
      autocorrect: 'off',
      spellcheck: 'false',
    })
  })

  onDestroy(() => {
    destroyed = true
    if (settle) clearTimeout(settle)
    withdraw()
    field?.destroy()
  })

  /**
   * Says `message` through the page's one polite region (FR-NOTICE-019:
   * a rules editor holds many fields, and one region speaks for all);
   * `later`, a moment after the focus moved, so it does not talk over what
   * the screen reader says of the field focused next.
   */
  function say(message: string, later = false): void {
    withdraw()
    if (!later) {
      said = announceStatus(message)
      return
    }
    saying = setTimeout(() => {
      saying = null
      said = announceStatus(message)
    }, SAY_LATER_MS)
  }

  /** Takes back what the field said, or was about to: it is no longer so. */
  function withdraw(): void {
    if (saying) clearTimeout(saying)
    saying = null
    clearStatus(said)
    said = 0
  }

  /** What the findings say, once: the count and the first; nothing once fixed. */
  function sayFindings(later = false): void {
    const problems = findings.filter((entry) => entry.severity === 'error')
    const summary =
      problems.length === 0
        ? ''
        : `${problems.length === 1 ? '1 problem' : `${problems.length} problems`}: ${problems[0]?.message}`
    if (summary === announced) return
    announced = summary
    if (summary) say(summary, later)
    else withdraw()
  }

  function settleLater(): void {
    settled = false
    if (settle) clearTimeout(settle)
    settle = setTimeout(() => {
      if (picking) return
      settled = true
      sayFindings()
    }, 500)
  }

  function handleChange(): void {
    if (!field) return
    const now = field.findings()
    findings = now.diagnostics
    if (refusal) withdraw()
    refusal = ''
    if (now.xml !== null) {
      written = now.xml
      onchange(now.xml)
    }
    settleLater()
    if (!accepting) void tick().then(() => refresh('auto'))
  }

  /**
   * Reads what can be written at the caret. `auto`: after typing, the list
   * opens on `@` in code and after a `.`, and stays open while it is.
   */
  function refresh(show: boolean | 'auto'): void {
    if (!field || disabled) return
    active = 0
    const wasOpen = open
    const mention = field.mentionQuery()
    if (mention && show !== false) {
      picking = { from: mention.from, to: mention.to, kind: 'user' }
      suggestions = userMentionOptions(users, mention.query, currentUser, {
        writerFirst: true,
        ids: false,
      }).map((user) => ({ kind: 'user', user }))
      open = true
      if (suggestions.length === 0) say('No users found')
      else if (!wasOpen) say(counted(suggestions.length, 'user'))
      return
    }
    const hash = values && show !== false ? field.valueQuery() : null
    if (values && hash) {
      showValues(values, hash, wasOpen)
      return
    }
    picking = null
    const { state } = field.editor
    const caret = state.selection.head
    const afterDot = caret > 1 && state.doc.textBetween(caret - 1, caret) === '.'
    if (show === false || (show === 'auto' && !open && !afterDot)) {
      open = false
      return
    }
    const items = field.completions()?.completions ?? []
    suggestions = items.map((entry) => ({ kind: 'completion', item: entry }))
    open = items.length > 0
    // The list opening is said: the field keeps the focus, so nothing else says it.
    if (open && !wasOpen) say(counted(items.length, 'suggestion'))
  }

  /**
   * The values `#` lists (FR-AUTO-116): the first 8 holding the words typed
   * after it, a For each's item fields first, then "Browse all values…";
   * right after a `.` in code, a row's fields: the columns of the table
   * before the `.`, or of every table when it names none.
   */
  function showValues(from: ExpressionValues, hash: ValueQuery, wasOpen: boolean): void {
    picking = { from: hash.from, to: hash.to, kind: 'value' }
    const table = typeof hash.before?.block === 'string' ? hash.before.block : null
    const own = table ? from.columns.filter((column) => column.table === table) : []
    const pool = hash.column ? (own.length > 0 ? own : from.columns) : from.values
    const found = matchingValues(pool, hash.query)
    suggestions = [
      ...found.map((value): Suggestion => ({ kind: 'value', value })),
      ...(hash.column ? [] : [{ kind: 'browse' } as const]),
    ]
    open = true
    if (found.length === 0 && (!wasOpen || valuesFound > 0)) say('No values found')
    else if (found.length > 0 && !wasOpen) say(counted(found.length, 'value'))
    valuesFound = found.length
  }

  /** How a value is listed: as its node is drawn, `#Status`, `t.Done`. */
  function valueLabel(value: ExpressionValue): string {
    return value.node === 'item' ? `${item || 'item'}.${value.name}` : `#${value.name}`
  }

  /** The tree picked a value: written where the `#` was. */
  function pickFromTree(key: string): void {
    const value = values?.values.find((entry) => entry.key === key)
    const range = browsing
    if (!field || !value || !range) return
    accepting = true
    try {
      field.insertValue(range.from, range.to, value.node, value.attrs)
    } finally {
      accepting = false
    }
  }

  /** The tree closed: the focus, and the caret, back to the field. */
  function treeClosed(): void {
    browsing = null
    field?.focus()
  }

  /** `3 suggestions`, `1 user`. */
  function counted(count: number, noun: string): string {
    return `${count} ${noun}${count === 1 ? '' : 's'}`
  }

  async function accept(suggestion: Suggestion | undefined): Promise<void> {
    if (!field || !suggestion) return
    if (suggestion.kind === 'browse') {
      browsing = picking ?? { from: field.caret(), to: field.caret() }
      picking = null
      open = false
      await tick()
      await tree?.show()
      return
    }
    accepting = true
    try {
      if (suggestion.kind === 'user' || suggestion.kind === 'value') {
        const range = picking ?? { from: field.caret(), to: field.caret() }
        picking = null
        open = false
        if (suggestion.kind === 'user') field.insertUser(range.from, range.to, suggestion.user.id)
        else field.insertValue(range.from, range.to, suggestion.value.node, suggestion.value.attrs)
      } else {
        field.acceptCompletion(suggestion.item)
      }
    } finally {
      accepting = false
    }
    field.focus()
    if (suggestion.kind === 'completion') {
      await tick()
      const insert = suggestion.item.insert
      refresh(insert.endsWith('(') || insert.endsWith('.'))
    }
  }

  function handleKeydown(event: KeyboardEvent): boolean {
    // Keys that compose a character are the input method's
    // (ime-safe-enter-submit: Safari reports 229 on the confirming Enter).
    if (event.isComposing || event.keyCode === 229) return false
    if (event.key === ' ' && event.ctrlKey) {
      event.preventDefault()
      refresh(true)
      return true
    }
    if (!open) return false
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (suggestions.length === 0) return false
      event.preventDefault()
      const step = event.key === 'ArrowDown' ? 1 : -1
      active = (active + step + suggestions.length) % suggestions.length
      document.getElementById(`${uid}-option-${active}`)?.scrollIntoView?.({ block: 'nearest' })
      return true
    }
    if (event.key === 'Enter' || event.key === 'Tab') {
      if (suggestions.length === 0) return false
      event.preventDefault()
      void accept(suggestions[active])
      return true
    }
    if (event.key === 'Escape') {
      // Closes the list, not the dialog or page the field is in.
      event.preventDefault()
      event.stopPropagation()
      open = false
      picking = null
      return true
    }
    return false
  }

  function handleBlur(): void {
    open = false
    picking = null
    // The value tree took the focus: the writer has not left the field.
    if (browsing) return
    if (settle) clearTimeout(settle)
    settled = true
    // accessible-error-announcement: said a moment after the focus moved on.
    sayFindings(true)
  }
</script>

<div class="expression-field" class:invalid>
  <div class="expression-input">
    {#if unread !== null}
      <!-- A stored expression this version does not read: kept as stored,
           said, and not edited (loading never rewrites). -->
      <p class="automation-problem" role="status">{unread}</p>
    {:else}
      <div class="expression-editor" bind:this={host}></div>
    {/if}
    {#if open && field}
      <div class="expression-popup">
        {#if suggestions.length === 0}
          <p class="muted small expression-info">{picking?.kind === 'value' ? 'No values found' : 'No users found'}</p>
        {:else}
          <ul
            class="expression-suggestions"
            role="listbox"
            id={`${uid}-suggestions`}
            aria-label={picking ? (picking.kind === 'value' ? 'Values' : 'Users') : 'Suggestions'}
          >
            {#each suggestions as suggestion, index (index)}
              <!-- The field keeps the focus: a press on a suggestion writes it. -->
              <li
                role="option"
                id={`${uid}-option-${index}`}
                class="expression-suggestion"
                class:active={index === active}
                aria-selected={index === active}
                onpointerdown={(event) => {
                  event.preventDefault()
                  void accept(suggestion)
                }}
              >
                {#if suggestion.kind === 'user'}
                  {@const user = suggestion.user}
                  <span class="mention-picker-avatar" aria-hidden="true">
                    <MemberAvatar name={memberDisplayName(user) || user.username} avatarUrl={user.avatar_url} />
                  </span>
                  {#if hasFullName(user)}
                    <span class="mention-picker-name">{memberDisplayName(user)}</span>
                    <span class="muted small">@{user.username}</span>
                  {:else}
                    <span class="mention-picker-name">@{user.username}</span>
                  {/if}
                  {#if currentUser?.id === user.id}
                    <span class="mention-picker-you">you</span>
                  {/if}
                {:else if suggestion.kind === 'value'}
                  {@const found = suggestion.value}
                  <span class="expression-suggestion-label">{valueLabel(found)}</span>
                  <span class="expression-suggestion-kind">{found.type}</span>
                  <span class="muted small expression-suggestion-detail">{found.path.join(' › ')}</span>
                {:else if suggestion.kind === 'browse'}
                  <span class="expression-suggestion-label">Browse all values…</span>
                {:else}
                  <span class="expression-suggestion-label">{suggestion.item.label}</span>
                  <span class="expression-suggestion-kind">{suggestion.item.kind}</span>
                  <span class="muted small expression-suggestion-detail">{suggestion.item.detail}</span>
                {/if}
              </li>
            {/each}
          </ul>
          {#if shownInfo}
            <p class="muted small expression-info">{shownInfo}</p>
          {/if}
        {/if}
      </div>
    {/if}
  </div>

  <p class="muted small expression-type" id={`${uid}-help`}>{#if value === '' && !disabled}Ctrl+Space lists what you can write;{' '}{#if values}# picks a value;{' '}{/if}@ picks a user.{/if}</p>
  {#if values}
    <!-- "Browse all values…": the page's value tree, whose pick is written
         where the `#` was, the focus and caret given back to the field. -->
    <ValueTreePicker
      bind:this={tree}
      buttonless
      variables={values.variables}
      onpick={pickFromTree}
      onclose={treeClosed}
    />
  {/if}
  {#if loadFailed}
    <p class="muted small">The editor didn't load. Reload the page to edit.</p>
  {/if}

  <!-- accessible-error-announcement: said through the page's one polite
       region (`say`) after a pause, a moment after leaving, when a paste is
       refused, and when the list opens; the list below is named by the
       field only while it holds something. -->
  <ul class="expression-findings" id={`${uid}-findings`}>
    {#if refusal}
      <li class="automation-problem">{refusal}</li>
    {/if}
    {#each shown as entry, index (index)}
      <li class={entry.severity === 'error' ? 'automation-problem' : 'expression-warning'}>
        {entry.message}
      </li>
    {/each}
  </ul>
</div>
