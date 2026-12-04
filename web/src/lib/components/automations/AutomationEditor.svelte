<script lang="ts">
  import { onMount, tick, untrack } from 'svelte'
  import ExpressionField from './ExpressionField.svelte'
  import ScheduleField from './ScheduleField.svelte'
  import ValuePicker from './ValuePicker.svelte'
  import Icon from '@/lib/components/common/Icon.svelte'
  import Select from '@/lib/forms/Select.svelte'
  import {
    type AutomationDraft,
    type AutomationProblem,
    type AutomationReport,
    type ChangeKind,
    type Checked,
    type Completion,
    type DslType,
    type PageVariable,
    type ScheduleBlock,
    type SchedulePreview,
    type ScheduleTrigger,
    actionExpectedType,
    addVariable,
    changeKinds,
    draftEnv,
    draftPaths,
    newScheduleBlock,
    partLabel,
    problemsOf,
    renameVariable,
    scheduleDescription,
    variableDescription,
    variableKey,
  } from '@/lib/models/automations'

  interface Props {
    draft: AutomationDraft
    /** The variables of the page it may use (FR-AUTO-040). */
    variables: readonly PageVariable[]
    canEdit: boolean
    analyze: (draft: AutomationDraft) => AutomationReport
    /** The DSL's checker and completer (FR-AUTO-047, FR-AUTO-048). */
    check: (expression: string, env: Record<string, DslType>, expected: DslType | null) => Checked
    complete: (
      expression: string,
      cursor: number,
      env: Record<string, DslType>,
      expected: DslType | null,
    ) => Completion[]
    /** FR-AUTO-070: the next runs the server computes for a schedule. */
    preview?: (trigger: ScheduleTrigger) => SchedulePreview
    /**
     * The draft as it was left with unsaved changes; the editor starts from
     * it, and `draft` stays what the page holds (FR-AUTO-035).
     */
    restored?: AutomationDraft | null
    /** The id of the heading that names the automation. */
    labelledby?: string
    /** Told whether the editor holds unsaved changes. */
    ondirty?: (dirty: boolean) => void
    /** Told the changed draft at every change, or `null` when it holds none. */
    onchange?: (edited: AutomationDraft | null) => void
    onsave: (draft: AutomationDraft) => boolean
    oncancel: () => void
  }

  let {
    draft,
    variables,
    canEdit,
    analyze,
    check,
    complete,
    preview,
    restored = null,
    labelledby,
    ondirty,
    onchange,
    onsave,
    oncancel,
  }: Props = $props()
  const uid = $props.id()

  // The editor's own copy, taken once (the dialog mounts a new editor for
  // another draft): nothing reaches the page until it is saved.
  let edited = $state<AutomationDraft>(
    untrack(() => structuredClone($state.snapshot(restored ?? draft))),
  )
  const initial = untrack(() => JSON.stringify($state.snapshot(draft)))
  /** Problems are shown once a save was tried (forms: validate on submit). */
  let triedSave = $state(false)
  /** The problems as the last save found them: the summary does not change,
   * or speak, while the member types (forms). */
  let savedProblems = $state<AutomationProblem[]>([])
  let summary = $state<HTMLElement | null>(null)
  let nameInput = $state<HTMLInputElement | null>(null)

  // The editor is a new place (FR-AUTO-060): a writer starts in its first
  // field (a reader at the page's heading). `autofocus` would not move a
  // focus that is already somewhere on the page.
  onMount(() => {
    if (canEdit) nameInput?.focus()
  })

  const report = $derived(analyze(edited))
  const env = $derived(draftEnv(edited))
  const paths = $derived(draftPaths(edited))

  let reportedDirty: boolean | null = null
  let reportedChanges = false
  $effect(() => {
    const snapshot = $state.snapshot(edited)
    const dirty = JSON.stringify(snapshot) !== initial
    // Not for a reader, who changes nothing. "Nothing kept" is said only
    // once it had changes: a fresh editor drops nothing kept elsewhere.
    if (canEdit && (dirty || reportedChanges)) {
      reportedChanges = dirty
      untrack(() => onchange?.(dirty ? snapshot : null))
    }
    if (dirty === reportedDirty) return
    reportedDirty = dirty
    untrack(() => ondirty?.(dirty))
  })

  const BOOLEAN: DslType = { type: 'boolean' }
  const SCHEDULE = '__schedule'

  /** When the draft's schedules run, in words (FR-AUTO-070). */
  const schedules = $derived(
    edited.when
      .filter((trigger): trigger is ScheduleBlock => trigger.kind === 'schedule')
      .map(scheduleDescription)
      .join(' or '),
  )

  /** The page's variables the draft does not hold yet. */
  const addable = $derived(
    variables.filter(
      (variable) => !edited.variables.some((entry) => variableKey(entry.handle) === variable.key),
    ),
  )

  /** Why a value's last renaming was not made, by its row. */
  let renameProblems = $state<Record<number, string>>({})

  /**
   * FR-AUTO-052: a value is renamed once its name is entered, everywhere
   * the automation names it; a name that cannot be used is put back.
   */
  function rename(index: number, field: HTMLInputElement): void {
    const problem = renameVariable(edited, index, field.value)
    if (problem) {
      renameProblems[index] = problem
      field.value = edited.variables[index].name
    } else delete renameProblems[index]
  }

  function removeVariable(index: number): void {
    edited.variables.splice(index, 1)
    renameProblems = {}
  }

  function addPageVariable(key: string): void {
    const variable = variables.find((entry) => entry.key === key)
    if (variable) addVariable(edited, variable)
  }

  /** What a trigger may watch: any variable, or one field of an object. */
  const watchOptions = $derived(paths.map((entry) => ({ value: entry.path, label: entry.path })))
  /** What an action may write: one value. */
  const writeOptions = $derived(
    paths
      .filter((entry) => entry.single)
      // FR-AUTO-054: by name; what a value holds is never shown in a field.
      .map((entry) => ({ value: entry.path, label: entry.path })),
  )

  function withChoice(
    options: Array<{ value: string; label: string }>,
    current: string,
    prompt: string,
  ): Array<{ value: string; label: string; disabled?: boolean }> {
    if (options.some((option) => option.value === current)) return options
    return [
      { value: current, label: current === '' ? prompt : `${current} — not a value of it`, disabled: current === '' },
      ...options,
    ]
  }

  function partProblems(part: 'context' | 'trigger' | 'condition' | 'action', index: number): string[] {
    if (triedSave) return problemsOf(report, part, index)
    // One automation running another is said as it is built (FR-AUTO-064).
    return problemsOf(
      { ...report, problems: report.problems.filter((problem) => problem.live) },
      part,
      index,
    )
  }

  function problemId(part: string, index: number): string {
    return `${uid}-${part}-${index}-problem`
  }

  function isList(path: string): boolean {
    return paths.find((entry) => entry.path === path)?.type.type === 'list'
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
</script>

{#snippet problem(part: 'context' | 'trigger' | 'condition' | 'action', index: number)}
  {#if partProblems(part, index).length > 0}
    <p class="automation-problem" id={problemId(part, index)}>
      {partProblems(part, index).join('; ')}
    </p>
  {/if}
{/snippet}

{#snippet remove(label: string, onclick: () => void)}
  <button type="button" class="icon-button borderless" aria-label={label} {onclick}>
    <Icon name="close" size={14} />
  </button>
{/snippet}

<!-- FR-AUTO-060: its title is the page's heading, which names it. -->
<form
  class="automation-editor"
  aria-labelledby={labelledby}
  novalidate
  onsubmit={(event) => void submit(event)}
>
  <div class="automation-runs-where muted small">
    {#if report.analysis?.runs_offline && (report.analysis.documents ?? []).length > 0}
      Runs on the device that makes the change, offline too, right after it.
    {:else if report.analysis?.runs_offline}
      Runs on the device that makes the change, offline too, with it.
    {:else if report.analysis?.needs_server && schedules}
      Its schedule needs the server: runs {schedules}.
    {/if}
  </div>

  {#if savedProblems.length > 0}
    <div class="error automation-summary" tabindex="-1" bind:this={summary}>
      <strong>
        {savedProblems.length === 1
          ? '1 thing keeps this automation from running:'
          : `${savedProblems.length} things keep this automation from running:`}
      </strong>
      <ul>
        {#each savedProblems as entry, index (index)}
          <li>{partLabel(entry)}: {entry.message}</li>
        {/each}
      </ul>
    </div>
  {/if}

  <fieldset class="automation-fields" disabled={!canEdit}>
    <legend class="visually-hidden">Automation</legend>
    <div class="automation-name-row">
      <div class="automation-name-title">
        <label for={`${uid}-name`}>Name</label>
        <span class="automation-legend-hint">how the list and its notices call it</span>
      </div>
      <div class="automation-name-controls">
        <input
          id={`${uid}-name`}
          class="automation-name"
          name="name"
          required
          maxlength="200"
          autocomplete="off"
          bind:this={nameInput}
          placeholder="Mark the row done"
          aria-invalid={triedSave && edited.name.trim() === '' ? 'true' : 'false'}
          bind:value={edited.name}
        />
        <label class="automation-check">
          <input type="checkbox" class="property-boolean" bind:checked={edited.enabled} />
          Enabled
        </label>
      </div>
    </div>

    <fieldset class="automation-group">
      <legend>
        What
        <span class="automation-legend-hint">the values it works with</span>
      </legend>
      <div class="automation-group-body">
      {#each edited.variables as variable, index (index)}
        <div class="automation-row automation-item automation-variable">
          <!-- FR-AUTO-057: the value itself is the control that changes it. -->
          <ValuePicker
            ariaLabel={`Value ${index + 1}: ${variable.handle.source?.label ?? variable.name}, ${variableDescription(variable.handle)}. Change`}
            variables={variables.filter(
              (entry) =>
                !edited.variables.some(
                  (held, other) => other !== index && variableKey(held.handle) === entry.key,
                ),
            )}
            disabled={!canEdit}
            onpick={(key) => {
              // Another value under the same name: what names it stays.
              const picked = variables.find((entry) => entry.key === key)
              if (picked) variable.handle = picked.handle
            }}
          >
            <span class="automation-variable-what">
              <strong class="automation-variable-label">
                {variable.handle.source?.label ?? variable.name}
              </strong>
              <span class="muted small">{variableDescription(variable.handle)}</span>
            </span>
          </ValuePicker>
          <span class="muted small automation-as" aria-hidden="true">as</span>
          <input
            class="automation-code automation-variable-name"
            aria-label={`Value ${index + 1}: name`}
            autocomplete="off"
            autocapitalize="none"
            autocorrect="off"
            spellcheck="false"
            aria-invalid={renameProblems[index] || partProblems('context', index).length > 0
              ? 'true'
              : 'false'}
            aria-describedby={renameProblems[index]
              ? problemId('rename', index)
              : partProblems('context', index).length > 0
                ? problemId('context', index)
                : undefined}
            value={variable.name}
            oninput={() => delete renameProblems[index]}
            onchange={(event) => rename(index, event.currentTarget)}
          />
          {@render remove(`Remove value ${index + 1}`, () => removeVariable(index))}
        </div>
        {#if renameProblems[index]}
          <p class="automation-problem" id={problemId('rename', index)}>
            {renameProblems[index]}. It is still called {variable.name}.
          </p>
        {/if}
        {@render problem('context', index)}
      {/each}
      <ValuePicker
        variables={addable}
        disabled={!canEdit}
        onpick={addPageVariable}
        triggerClass="secondary small automation-add"
      />
      </div>
    </fieldset>

    <fieldset class="automation-group">
      <legend>
        When
        <span class="automation-legend-hint">any of these runs it</span>
      </legend>
      <div class="automation-group-body">
      {#each edited.when as trigger, index (index)}
        {#if index > 0}<span class="automation-join">or</span>{/if}
        <div
          class="automation-row automation-item automation-trigger"
          class:automation-scheduled={trigger.kind === 'schedule'}
        >
          <Select
            ariaLabel={`When ${index + 1}: value`}
            value={trigger.kind === 'schedule' ? SCHEDULE : trigger.target}
            options={[
              ...withChoice(
                watchOptions,
                trigger.kind === 'schedule' ? (watchOptions[0]?.value ?? '') : trigger.target,
                'Choose a value…',
              ),
              { value: SCHEDULE, label: 'On a schedule' },
            ]}
            onchange={(choice) => {
              edited.when[index] =
                choice === SCHEDULE
                  ? // FR-AUTO-070: every day at 09:00, in the writer's time zone.
                    trigger.kind === 'schedule'
                    ? trigger
                    : newScheduleBlock()
                  : {
                      // Getting and losing items is a list's and a dictionary's.
                      kind:
                        trigger.kind !== 'schedule' &&
                        changeKinds(edited, choice).some((kind) => kind.value === trigger.kind)
                          ? trigger.kind
                          : 'changed',
                      target: choice,
                    }
            }}
          />
          {#if trigger.kind !== 'schedule'}
            {@const kinds = changeKinds(edited, trigger.target)}
            {#if kinds.length > 1}
              <Select
                ariaLabel={`When ${index + 1}: what happens`}
                value={trigger.kind}
                options={kinds}
                onchange={(kind) => (trigger.kind = kind as ChangeKind)}
              />
            {:else}
              <span class="muted small">changes</span>
            {/if}
          {:else}
            <ScheduleField
              schedule={trigger}
              {index}
              invalid={partProblems('trigger', index).length > 0}
              describedby={partProblems('trigger', index).length > 0
                ? problemId('trigger', index)
                : undefined}
              {preview}
              onchange={(next) => (edited.when[index] = next)}
            />
          {/if}
          {@render remove(`Remove when ${index + 1}`, () => edited.when.splice(index, 1))}
        </div>
        {@render problem('trigger', index)}
      {/each}
      <button
        type="button"
        class="secondary small automation-add"
        onclick={() => edited.when.push({ kind: 'changed', target: paths[0]?.path ?? '' })}
      >
        <Icon name="plus" size={12} />
        Add a trigger
      </button>
      </div>
    </fieldset>

    <fieldset class="automation-group">
      <legend>
        If
        <span class="automation-legend-hint">all must hold; with none, it always runs</span>
      </legend>
      <div class="automation-group-body">
      {#each edited.conditions as condition, index (index)}
        {#if index > 0}<span class="automation-join">and</span>{/if}
        <div class="automation-row automation-item automation-condition">
          <ExpressionField
            value={condition}
            {env}
            expected={BOOLEAN}
            ariaLabel={`If ${index + 1}`}
            placeholder="task.checked && status != &quot;Done&quot;"
            disabled={!canEdit}
            problems={partProblems('condition', index)}
            {check}
            {complete}
            onchange={(next) => (edited.conditions[index] = next)}
          />
          {@render remove(`Remove if ${index + 1}`, () => edited.conditions.splice(index, 1))}
        </div>
      {/each}
      <button
        type="button"
        class="secondary small automation-add"
        onclick={() => edited.conditions.push('')}
      >
        <Icon name="plus" size={12} />
        Add a condition
      </button>
      </div>
    </fieldset>

    <fieldset class="automation-group">
      <legend>
        Then
        <span class="automation-legend-hint">in order, one after another</span>
      </legend>
      <div class="automation-group-body">
      {#each edited.actions as action, index (index)}
        {#if index > 0}<span class="automation-join">then</span>{/if}
        <div class="automation-row automation-item automation-action">
          <div class="automation-action-target">
            <Select
              ariaLabel={`Then ${index + 1}: value written`}
              value={action.target}
              options={withChoice(writeOptions, action.target, 'Choose a value…')}
              onchange={(path) => {
                action.target = path
                if (!isList(path)) action.kind = 'set'
              }}
            />
            {#if isList(action.target)}
              <Select
                ariaLabel={`Then ${index + 1}: how`}
                value={action.kind}
                options={[
                  { value: 'set', label: 'is set to' },
                  { value: 'append', label: 'gets the item' },
                ]}
                onchange={(kind) => (action.kind = kind === 'append' ? 'append' : 'set')}
              />
            {:else}
              <span class="muted small">is set to</span>
            {/if}
          </div>
          <ExpressionField
            value={action.value}
            {env}
            expected={actionExpectedType(edited, action)}
            ariaLabel={`Then ${index + 1}: expression`}
            placeholder={action.kind === 'set' ? 'count + 1' : 'today'}
            disabled={!canEdit}
            problems={partProblems('action', index)}
            {check}
            {complete}
            onchange={(next) => (action.value = next)}
          />
          {@render remove(`Remove then ${index + 1}`, () => edited.actions.splice(index, 1))}
        </div>
      {/each}
      <button
        type="button"
        class="secondary small automation-add"
        onclick={() =>
          edited.actions.push({
            kind: 'set',
            target: paths.find((entry) => entry.single)?.path ?? '',
            value: '',
          })}
      >
        <Icon name="plus" size={12} />
        Add an action
      </button>
      </div>
    </fieldset>
  </fieldset>

  <details class="automation-listing">
    <summary>Rhai</summary>
    <pre><code>{report.listing ?? ''}</code></pre>
  </details>

  <div class="automation-editor-actions">
    {#if canEdit}
      <span class="muted small automation-unsaved">
        {restored
          ? 'These are changes you had not saved. Nothing changes on the page until you save.'
          : 'Nothing changes on the page until you save.'}
      </span>
    {/if}
    <button type="button" class="secondary" onclick={oncancel}>
      {canEdit ? 'Cancel' : 'Back to the list'}
    </button>
    {#if canEdit}
      <button type="submit">Save automation</button>
    {/if}
  </div>
</form>
