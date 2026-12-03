<script lang="ts">
  import { tick, untrack } from 'svelte'
  import AutomationValueInput from './AutomationValueInput.svelte'
  import Icon from '@/lib/components/common/Icon.svelte'
  import {
    type ActionBlock,
    type AutomationDraft,
    type AutomationProblem,
    type AutomationReport,
    COMPARE_OPERATORS,
    type CompareOperator,
    type ConditionBlock,
    MAX_SCHEDULE_MINUTES,
    MIN_SCHEDULE_MINUTES,
    OPERATOR_LABELS,
    type TriggerBlock,
    type ValueMode,
    automationFromDraft,
    handleNameFor,
    partLabel,
    problemsOf,
    scheduleLabel,
  } from '@/lib/models/automations'

  interface Props {
    draft: AutomationDraft
    creating: boolean
    /** The page's property names, offered for the values it uses. */
    propertyNames: readonly string[]
    canEdit: boolean
    analyze: (draft: AutomationDraft) => AutomationReport
    /** Told whether the editor holds unsaved changes. */
    ondirty?: (dirty: boolean) => void
    onsave: (draft: AutomationDraft) => boolean
    oncancel: () => void
  }

  let {
    draft,
    creating,
    propertyNames,
    canEdit,
    analyze,
    ondirty,
    onsave,
    oncancel,
  }: Props = $props()
  const uid = $props.id()

  // The editor's own copy, taken once (the dialog mounts a new editor for
  // another draft): nothing reaches the page until it is saved.
  let edited = $state<AutomationDraft>(
    untrack(() => structuredClone($state.snapshot(draft))),
  )
  const initial = untrack(() => JSON.stringify($state.snapshot(draft)))
  /** Problems are shown once a save was tried (forms: validate on submit). */
  let triedSave = $state(false)
  /** The problems as the last save found them: the summary does not
   * change, or speak, while the member types (forms). */
  let savedProblems = $state<AutomationProblem[]>([])
  let summary = $state<HTMLElement | null>(null)

  const report = $derived(analyze(edited))
  const handles = $derived([
    ...new Set(
      edited.context.map((row) => row.name.trim()).filter((name) => name !== ''),
    ),
  ])

  let reportedDirty: boolean | null = null
  $effect(() => {
    const dirty = JSON.stringify($state.snapshot(edited)) !== initial
    if (dirty === reportedDirty) return
    reportedDirty = dirty
    untrack(() => ondirty?.(dirty))
  })

  const COMPARE_MODES: readonly ValueMode[] = ['text', 'number', 'boolean', 'today']
  const WRITE_MODES: readonly ValueMode[] = [
    'text',
    'number',
    'boolean',
    'today',
    'nothing',
    'expression',
  ]

  function partProblems(
    part: 'context' | 'trigger' | 'condition' | 'action',
    index: number,
  ): string[] {
    return triedSave ? problemsOf(report, part, index) : []
  }

  function addValue(): void {
    edited.context.push({ name: '', property: '' })
  }

  function setValueProperty(index: number, property: string): void {
    const row = edited.context[index]
    const previousDefault = handleNameFor(
      row.property,
      handles.filter((name) => name !== row.name),
    )
    row.property = property
    // A name the editor made follows the property; one typed stays.
    if (row.name === '' || row.name === previousDefault) {
      row.name = handleNameFor(
        property,
        edited.context.filter((_, other) => other !== index).map((entry) => entry.name),
      )
    }
  }

  function addTrigger(): void {
    edited.when.push({ kind: 'changed', handle: handles[0] ?? '' })
  }

  function setTriggerKind(index: number, kind: TriggerBlock['kind']): void {
    edited.when[index] =
      kind === 'changed'
        ? { kind, handle: handles[0] ?? '' }
        : { kind, minutes: '60' }
  }

  function addCondition(): void {
    edited.conditions.push({
      mode: 'compare',
      handle: handles[0] ?? '',
      operator: '==',
      value: { mode: 'text', text: '' },
    })
  }

  function setConditionMode(index: number, mode: ConditionBlock['mode']): void {
    edited.conditions[index] =
      mode === 'compare'
        ? { mode, handle: handles[0] ?? '', operator: '==', value: { mode: 'text', text: '' } }
        : { mode, expression: '' }
  }

  function addAction(): void {
    const action: ActionBlock = {
      kind: 'set',
      handle: handles[0] ?? '',
      value: { mode: 'text', text: '' },
    }
    edited.actions.push(action)
  }

  async function submit(event: SubmitEvent): Promise<void> {
    event.preventDefault()
    if (!canEdit) return
    triedSave = true
    savedProblems = report.problems
    if (report.problems.length === 0 && onsave($state.snapshot(edited))) return
    // forms: on a failed submit, move focus to the error summary.
    await tick()
    summary?.focus()
  }

  const listing = $derived(report.listing ?? '')
  const savedName = $derived(automationFromDraft(edited).name)
</script>

<form
  class="automation-editor"
  aria-labelledby={`${uid}-title`}
  novalidate
  onsubmit={(event) => void submit(event)}
>
  <h2 id={`${uid}-title`} class="automation-editor-title">
    {creating ? 'New automation' : `Edit “${savedName || 'automation'}”`}
  </h2>

  {#if savedProblems.length > 0}
    <div class="error automation-summary" tabindex="-1" bind:this={summary}>
      <strong>
        {savedProblems.length === 1
          ? '1 thing keeps this automation from running:'
          : `${savedProblems.length} things keep this automation from running:`}
      </strong>
      <ul>
        {#each savedProblems as problem, index (index)}
          <li>{partLabel(problem)}: {problem.message}</li>
        {/each}
      </ul>
    </div>
  {/if}

  <fieldset class="automation-fields" disabled={!canEdit}>
    <legend class="visually-hidden">Automation</legend>
    <div class="automation-field">
      <label for={`${uid}-name`}>Name</label>
      <!-- svelte-ignore a11y_autofocus -->
      <input
        id={`${uid}-name`}
        name="name"
        required
        maxlength="200"
        autocomplete="off"
        autofocus
        aria-invalid={triedSave && edited.name.trim() === '' ? 'true' : 'false'}
        bind:value={edited.name}
      />
    </div>
    <div class="automation-check">
      <input id={`${uid}-enabled`} type="checkbox" bind:checked={edited.enabled} />
      <label for={`${uid}-enabled`}>Enabled</label>
    </div>

    <fieldset class="automation-group">
      <legend>Values it uses</legend>
      <p class="muted small automation-hint">
        Properties of this page, and the name conditions and values call each one by.
      </p>
      <datalist id={`${uid}-properties`}>
        {#each propertyNames as property (property)}
          <option value={property}></option>
        {/each}
      </datalist>
      {#each edited.context as row, index (index)}
        <div class="automation-row">
          <input
            aria-label={`Value ${index + 1}: property`}
            aria-invalid={partProblems('context', index).length > 0 ? 'true' : 'false'}
            aria-describedby={partProblems('context', index).length > 0
              ? `${uid}-context-${index}-problem`
              : undefined}
            list={`${uid}-properties`}
            placeholder="Property"
            autocomplete="off"
            value={row.property}
            oninput={(event) => setValueProperty(index, event.currentTarget.value)}
          />
          <span class="muted small" aria-hidden="true">as</span>
          <input
            class="automation-code"
            aria-label={`Value ${index + 1}: name in expressions`}
            placeholder="name"
            autocomplete="off"
            autocapitalize="none"
            autocorrect="off"
            spellcheck="false"
            bind:value={row.name}
          />
          <button
            type="button"
            class="icon-button borderless"
            aria-label={`Remove value ${index + 1}`}
            onclick={() => edited.context.splice(index, 1)}
          >
            <Icon name="close" size={14} />
          </button>
        </div>
        {#if partProblems('context', index).length > 0}
          <p class="automation-problem" id={`${uid}-context-${index}-problem`}>
            {partProblems('context', index).join('; ')}
          </p>
        {/if}
      {/each}
      <button type="button" class="secondary small" onclick={addValue}>Add a value</button>
    </fieldset>

    <fieldset class="automation-group">
      <legend>When</legend>
      <p class="muted small automation-hint">Any of these runs it.</p>
      {#each edited.when as trigger, index (index)}
        <div class="automation-row">
          <select
            aria-label={`Trigger ${index + 1}: kind`}
            aria-invalid={partProblems('trigger', index).length > 0 ? 'true' : 'false'}
            aria-describedby={partProblems('trigger', index).length > 0
              ? `${uid}-trigger-${index}-problem`
              : undefined}
            value={trigger.kind}
            onchange={(event) =>
              setTriggerKind(index, event.currentTarget.value as TriggerBlock['kind'])}
          >
            <option value="changed">A value changes</option>
            <option value="schedule">On a schedule (needs the server)</option>
          </select>
          {#if trigger.kind === 'changed'}
            <select
              aria-label={`Trigger ${index + 1}: value`}
              bind:value={trigger.handle}
            >
              {#each handles as handle (handle)}
                <option value={handle}>{handle}</option>
              {/each}
            </select>
            <span class="muted small">changes</span>
          {:else}
            <span class="muted small">every</span>
            <input
              class="automation-minutes"
              aria-label={`Trigger ${index + 1}: minutes`}
              type="number"
              min={MIN_SCHEDULE_MINUTES}
              max={MAX_SCHEDULE_MINUTES}
              step="1"
              bind:value={trigger.minutes}
            />
            <span class="muted small">minutes</span>
          {/if}
          <button
            type="button"
            class="icon-button borderless"
            aria-label={`Remove trigger ${index + 1}`}
            onclick={() => edited.when.splice(index, 1)}
          >
            <Icon name="close" size={14} />
          </button>
        </div>
        {#if partProblems('trigger', index).length > 0}
          <p class="automation-problem" id={`${uid}-trigger-${index}-problem`}>
            {partProblems('trigger', index).join('; ')}
          </p>
        {/if}
      {/each}
      <button type="button" class="secondary small" onclick={addTrigger}>Add a trigger</button>
    </fieldset>

    <fieldset class="automation-group">
      <legend>If</legend>
      <p class="muted small automation-hint">
        All of these must hold. With none, it always runs.
      </p>
      {#each edited.conditions as condition, index (index)}
        <div class="automation-row">
          <select
            aria-label={`Condition ${index + 1}: kind`}
            aria-invalid={partProblems('condition', index).length > 0 ? 'true' : 'false'}
            aria-describedby={partProblems('condition', index).length > 0
              ? `${uid}-condition-${index}-problem`
              : undefined}
            value={condition.mode}
            onchange={(event) =>
              setConditionMode(index, event.currentTarget.value as ConditionBlock['mode'])}
          >
            <option value="compare">Compare</option>
            <option value="expression">Rhai expression</option>
          </select>
          {#if condition.mode === 'compare'}
            <select
              aria-label={`Condition ${index + 1}: value`}
              bind:value={condition.handle}
            >
              {#each handles as handle (handle)}
                <option value={handle}>{handle}</option>
              {/each}
            </select>
            <select
              aria-label={`Condition ${index + 1}: comparison`}
              value={condition.operator}
              onchange={(event) => {
                if (condition.mode === 'compare')
                  condition.operator = event.currentTarget.value as CompareOperator
              }}
            >
              {#each COMPARE_OPERATORS as operator (operator)}
                <option value={operator}>{OPERATOR_LABELS[operator]}</option>
              {/each}
            </select>
            <AutomationValueInput
              label={`Condition ${index + 1}: compared with`}
              modes={COMPARE_MODES}
              disabled={!canEdit}
              value={condition.value}
              onchange={(next) => {
                if (condition.mode === 'compare') condition.value = next
              }}
            />
          {:else}
            <input
              class="automation-code automation-wide"
              aria-label={`Condition ${index + 1} (Rhai)`}
              placeholder="progress >= 100 && status != &quot;Done&quot;"
              autocomplete="off"
              autocapitalize="none"
              autocorrect="off"
              spellcheck="false"
              bind:value={condition.expression}
            />
          {/if}
          <button
            type="button"
            class="icon-button borderless"
            aria-label={`Remove condition ${index + 1}`}
            onclick={() => edited.conditions.splice(index, 1)}
          >
            <Icon name="close" size={14} />
          </button>
        </div>
        {#if partProblems('condition', index).length > 0}
          <p class="automation-problem" id={`${uid}-condition-${index}-problem`}>
            {partProblems('condition', index).join('; ')}
          </p>
        {/if}
      {/each}
      <button type="button" class="secondary small" onclick={addCondition}>
        Add a condition
      </button>
    </fieldset>

    <fieldset class="automation-group">
      <legend>Then</legend>
      <p class="muted small automation-hint">In order. What it writes runs no other automation.</p>
      {#each edited.actions as action, index (index)}
        <div class="automation-row">
          <select aria-label={`Action ${index + 1}: kind`}
            aria-invalid={partProblems('action', index).length > 0 ? 'true' : 'false'}
            aria-describedby={partProblems('action', index).length > 0
              ? `${uid}-action-${index}-problem`
              : undefined} bind:value={action.kind}>
            <option value="set">Set</option>
            <option value="append">Add to the list in</option>
          </select>
          <select aria-label={`Action ${index + 1}: value`} bind:value={action.handle}>
            {#each handles as handle (handle)}
              <option value={handle}>{handle}</option>
            {/each}
          </select>
          <span class="muted small">{action.kind === 'set' ? 'to' : 'the value'}</span>
          <AutomationValueInput
            label={`Action ${index + 1}: written value`}
            modes={action.kind === 'set'
              ? WRITE_MODES
              : WRITE_MODES.filter((mode) => mode !== 'nothing')}
            disabled={!canEdit}
            value={action.value}
            onchange={(next) => (action.value = next)}
          />
          <button
            type="button"
            class="icon-button borderless"
            aria-label={`Remove action ${index + 1}`}
            onclick={() => edited.actions.splice(index, 1)}
          >
            <Icon name="close" size={14} />
          </button>
        </div>
        {#if partProblems('action', index).length > 0}
          <p class="automation-problem" id={`${uid}-action-${index}-problem`}>
            {partProblems('action', index).join('; ')}
          </p>
        {/if}
      {/each}
      <button type="button" class="secondary small" onclick={addAction}>Add an action</button>
    </fieldset>
  </fieldset>

  <div class="automation-runs-where muted small" aria-live="polite">
    {#if report.analysis?.runs_offline}
      Runs on the device that makes the change, offline too.
    {:else if report.analysis?.needs_server && report.analysis.every_minutes}
      Its schedule needs the server: runs {scheduleLabel(report.analysis.every_minutes)}.
    {/if}
  </div>

  <details class="automation-listing">
    <summary>Rhai</summary>
    <pre><code>{listing}</code></pre>
  </details>

  <div class="automation-editor-actions">
    {#if canEdit}
      <span class="muted small automation-unsaved">
        Unsaved changes are discarded when you close this dialog.
      </span>
    {/if}
    <button type="button" class="secondary" onclick={oncancel}>
      {canEdit ? 'Cancel' : 'Back'}
    </button>
    {#if canEdit}
      <button type="submit">Save automation</button>
    {/if}
  </div>
</form>
