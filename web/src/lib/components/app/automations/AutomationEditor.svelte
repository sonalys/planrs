<script lang="ts">
  import { onMount, tick, untrack } from 'svelte'
  import ExpressionField from './ExpressionField.svelte'
  import ScheduleField from './ScheduleField.svelte'
  import ValueTreePicker from './ValueTreePicker.svelte'
  import { referenceDisplayAccess } from '@/lib/app/core/access.svelte'
  import { authState } from '@/lib/app/core/auth.svelte'
  import { pageAutomationTraceSummary } from '@/lib/app/automations/automations.svelte'
  import { pageBlock } from '@/lib/app/automations/automationValues'
  import { pagePropertiesState } from '@/lib/app/page/pageProperties.svelte'
  import { hasPluginCommands, refreshPluginCatalog } from '@/lib/app/plugins/pluginCatalog.svelte'
  import { referencesState } from '@/lib/app/page/references.svelte'
  import Chip from '@/lib/components/common/Chip.svelte'
  import Icon from '@/lib/components/common/Icon.svelte'
  import Select from '@/lib/components/forms/Select.svelte'
  import {
    type ForEachBlock,
    type AutomationDraft,
    type AutomationProblem,
    type AutomationReport,
    type AutomationTrace,
    type AutomationTraceSummary,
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
    forEachEnv,
    forEachPaths,
    formatRunTime,
    formatTraceDuration,
    newScheduleBlock,
    partLabel,
    problemsOf,
    renameInExpression,
    renameVariable,
    safeIsoTimestamp,
    scheduleDescription,
    variableDescription,
    variableKey,
  } from '@/lib/models/automations/automations'

  interface Props {
    draft: AutomationDraft
    /** The variables of the page it may use (FR-AUTO-040). */
    variables: readonly PageVariable[]
    canEdit: boolean
    analyze: (draft: AutomationDraft) => AutomationReport
    /**
     * The DSL's checker and completer (FR-AUTO-047, FR-AUTO-048); `call`
     * checks a Call action's value (FR-AUTO-131).
     */
    check: (
      expression: string,
      env: Record<string, DslType>,
      expected: DslType | null,
      call?: boolean,
    ) => Checked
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
    /** Optional CRDT-projected trace summary override (defaults to live CRDT projection, `FR-AUTO-291`). */
    traceSummary?: AutomationTraceSummary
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
    traceSummary,
    ondirty,
    onchange,
    onsave,
    oncancel,
  }: Props = $props()

  /** FR-AUTO-099: what the page's property table draws values with. */
  const valueLook = $derived({
    documents: pagePropertiesState.propertyDocumentOptions,
    users: pagePropertiesState.propertyUserOptions,
    referenceValues: referencesState.referenceValues,
    referenceAccess: referenceDisplayAccess,
  })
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
    // FR-AUTO-134: the plugins an administrator changed since sign-in, or
    // the kept catalog offline.
    void refreshPluginCatalog()
  })

  const report = $derived(analyze(edited))
  const env = $derived(draftEnv(edited))
  const paths = $derived(draftPaths(edited))
  const resolvedTraceSummary = $derived<AutomationTraceSummary>(
    traceSummary ?? pageAutomationTraceSummary(draft.id),
  )
  const recentTraces = $derived<readonly AutomationTrace[]>(
    resolvedTraceSummary.traces,
  )
  let now = $state(Date.now())

  $effect(() => {
    const refreshNow = () => {
      if (!document.hidden) now = Date.now()
    }
    const timer = setInterval(refreshNow, 60_000)
    document.addEventListener('visibilitychange', refreshNow)
    return () => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', refreshNow)
    }
  })

  function formatTraceJson(value: unknown): string {
    if (typeof value === 'string') return JSON.stringify(value)
    try {
      return JSON.stringify(value, null, 2)
    } catch {
      return String(value)
    }
  }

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

  /** What an If field's suggestions offer first (FR-AUTO-048, FR-AUTO-189). */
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

  function isList(path: string, each?: ForEachBlock): boolean {
    const options = each ? forEachPaths(edited, each) : paths
    return options.find((entry) => entry.path === path)?.type.type === 'list'
  }

  /**
   * FR-AUTO-132: the answers the Call actions before the action at `index`
   * give, by their `as` names, typed as each command's result.
   */
  function answersBefore(index: number): Record<string, DslType> {
    const answers: Record<string, DslType> = {}
    for (const action of edited.actions.slice(0, index)) {
      const name = action.kind === 'call' ? action.as.trim() : ''
      if (action.kind !== 'call' || name === '') continue
      answers[name] = check(action.value, { ...env, ...answers }, null, true).type
    }
    return answers
  }

  /** The names the action at `index` may use. */
  function actionEnv(index: number): Record<string, DslType> {
    return { ...env, ...answersBefore(index) }
  }

  /** A Call's value is one call of a plugin's command (FR-AUTO-131). */
  function checkCall(
    expression: string,
    names: Record<string, DslType>,
    expected: DslType | null,
  ): Checked {
    return check(expression, names, expected, true)
  }

  /** What a For each's write may write: the item's fields, then values. */
  function eachWriteOptions(each: ForEachBlock): Array<{ value: string; label: string }> {
    return forEachPaths(edited, each).map((entry) => ({ value: entry.path, label: entry.path }))
  }

  /**
   * FR-AUTO-083: a For each over the draft's first list, its item named
   * after the list (`tasks` → `task`), writing one value.
   */
  function addForEach(): void {
    const list = edited.variables.find((variable) => variable.handle.kind === 'list')?.name ?? ''
    const taken = new Set(edited.variables.map((variable) => variable.name))
    const singular = list.length > 1 && list.endsWith('s') ? list.slice(0, -1) : 'item'
    const item = taken.has(singular) ? 'item' : singular
    const each: ForEachBlock = { kind: 'for_each', list, item, writes: [] }
    each.writes.push({ kind: 'set', target: eachWriteOptions(each)[0]?.value ?? '', value: '' })
    edited.actions.push(each)
  }

  /**
   * Calls a For each's item `next`, in its writes too; an empty name is
   * put back, so its writes keep naming it.
   */
  function renameItem(each: ForEachBlock, field: HTMLInputElement): void {
    const old = each.item.trim()
    const name = field.value.trim()
    if (name === '') {
      field.value = each.item
      return
    }
    each.item = name
    if (old === '' || old === name) return
    for (const write of each.writes) {
      if (write.target === old || write.target.startsWith(`${old}.`))
        write.target = name + write.target.slice(old.length)
      write.value = renameInExpression(write.value, old, name)
    }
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
          <!-- FR-AUTO-057, FR-AUTO-096: the value itself is the control that
               changes it; the picker opens on its node. -->
          <ValueTreePicker
            ariaLabel={`Value ${index + 1}: ${variable.handle.source?.label ?? variable.name}, ${variableDescription(variable.handle)}. Change`}
            variables={variables.filter(
              (entry) =>
                !edited.variables.some(
                  (held, other) => other !== index && variableKey(held.handle) === entry.key,
                ),
            )}
            disabled={!canEdit}
            blockOf={pageBlock}
            {valueLook}
            current={variableKey(variable.handle)}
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
          </ValueTreePicker>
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
      <ValueTreePicker
        variables={addable}
        disabled={!canEdit}
        blockOf={pageBlock}
        {valueLook}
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
            expected={null}
            prefer={BOOLEAN}
            ariaLabel={`If ${index + 1}`}
            placeholder="task.checked && status != &quot;Done&quot;"
            disabled={!canEdit}
            problems={partProblems('condition', index)}
            users={valueLook.users}
            currentUser={authState.currentUserSummary}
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
        {#if action.kind === 'for_each'}
          <!-- FR-AUTO-083: writes in each item of a list. -->
          <fieldset class="automation-item automation-for-each">
            <legend class="automation-for-each-legend">For each</legend>
            <div class="automation-row automation-for-each-head">
              <input
                class="automation-code automation-for-each-item"
                aria-label={`Then ${index + 1}: name of each item`}
                autocomplete="off"
                autocapitalize="none"
                autocorrect="off"
                spellcheck="false"
                value={action.item}
                onchange={(event) => renameItem(action, event.currentTarget)}
              />
              <span class="muted small">in</span>
              <ExpressionField
                value={action.list}
                env={actionEnv(index)}
                expected={null}
                ariaLabel={`Then ${index + 1}: list`}
                placeholder="tasks.filter(|t| !t.checked)"
                disabled={!canEdit}
                problems={partProblems('action', index)}
                users={valueLook.users}
                currentUser={authState.currentUserSummary}
                {check}
                {complete}
                onchange={(next) => (action.list = next)}
              />
              {@render remove(`Remove then ${index + 1}`, () => edited.actions.splice(index, 1))}
            </div>
            <div class="automation-for-each-writes">
              {#each action.writes as write, step (step)}
                {@const label = `Then ${index + 1}, in each item ${step + 1}`}
                <div class="automation-row automation-item automation-action">
                  <div class="automation-action-target">
                    <Select
                      ariaLabel={`${label}: value written`}
                      value={write.target}
                      options={withChoice(eachWriteOptions(action), write.target, 'Choose a value…')}
                      onchange={(path) => {
                        write.target = path
                        if (!isList(path, action)) write.kind = 'set'
                      }}
                    />
                    {#if isList(write.target, action)}
                      <Select
                        ariaLabel={`${label}: how`}
                        value={write.kind}
                        options={[
                          { value: 'set', label: 'is set to' },
                          { value: 'append', label: 'gets the item' },
                        ]}
                        onchange={(kind) => (write.kind = kind === 'append' ? 'append' : 'set')}
                      />
                    {:else}
                      <span class="muted small">is set to</span>
                    {/if}
                  </div>
                  <ExpressionField
                    value={write.value}
                    env={{ ...answersBefore(index), ...forEachEnv(edited, action) }}
                    expected={actionExpectedType(edited, write, action)}
                    ariaLabel={`${label}: expression`}
                    placeholder={`!${action.item || 'item'}.checked`}
                    disabled={!canEdit}
                    users={valueLook.users}
                    currentUser={authState.currentUserSummary}
                    {check}
                    {complete}
                    onchange={(next) => (write.value = next)}
                  />
                  {@render remove(`Remove ${label}`, () => action.writes.splice(step, 1))}
                </div>
              {/each}
              <button
                type="button"
                class="secondary small automation-add"
                onclick={() =>
                  action.writes.push({
                    kind: 'set',
                    target: eachWriteOptions(action)[0]?.value ?? '',
                    value: '',
                  })}
              >
                <Icon name="plus" size={12} />
                Add a write in each item
              </button>
            </div>
          </fieldset>
        {:else if action.kind === 'call'}
          <!-- FR-AUTO-131, FR-AUTO-132: calls a plugin's command once its turn comes. -->
          <div class="automation-row automation-item automation-action automation-call">
            <span class="muted small automation-call-label">Call</span>
            <ExpressionField
              value={action.value}
              env={actionEnv(index)}
              expected={null}
              ariaLabel={`Then ${index + 1}: plugin call`}
              placeholder="chat.post(channel, message)"
              disabled={!canEdit}
              problems={partProblems('action', index)}
              users={valueLook.users}
              currentUser={authState.currentUserSummary}
              check={checkCall}
              {complete}
              onchange={(next) => (action.value = next)}
            />
            <label class="muted small" for={`${uid}-call-${index}-as`}>Save answer as</label>
            <input
              id={`${uid}-call-${index}-as`}
              class="automation-code automation-call-as"
              autocomplete="off"
              autocapitalize="none"
              autocorrect="off"
              spellcheck="false"
              placeholder="answer"
              aria-describedby={`${uid}-call-${index}-as-hint`}
              value={action.as}
              onchange={(event) => (action.as = event.currentTarget.value.trim())}
            />
            <span id={`${uid}-call-${index}-as-hint`} class="visually-hidden">
              Optional: the actions after it read the answer by this name.
            </span>
            {@render remove(`Remove then ${index + 1}`, () => edited.actions.splice(index, 1))}
          </div>
        {:else}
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
            env={actionEnv(index)}
            expected={actionExpectedType(edited, action)}
            ariaLabel={`Then ${index + 1}: expression`}
            placeholder={action.kind === 'set' ? 'count + 1' : 'today'}
            disabled={!canEdit}
            problems={partProblems('action', index)}
            users={valueLook.users}
            currentUser={authState.currentUserSummary}
            {check}
            {complete}
            onchange={(next) => (action.value = next)}
          />
          {@render remove(`Remove then ${index + 1}`, () => edited.actions.splice(index, 1))}
        </div>
        {/if}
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
      {#if edited.variables.some((variable) => variable.handle.kind === 'list')}
        <button type="button" class="secondary small automation-add" onclick={addForEach}>
          <Icon name="plus" size={12} />
          Add a For each
        </button>
      {/if}
      {#if hasPluginCommands() || edited.actions.some((action) => action.kind === 'call')}
        <button
          type="button"
          class="secondary small automation-add"
          onclick={() => edited.actions.push({ kind: 'call', value: '', as: '' })}
        >
          <Icon name="plus" size={12} />
          Add a plugin call
        </button>
      {/if}
      </div>
    </fieldset>
  </fieldset>

  <details class="automation-listing">
    <summary>Rhai</summary>
    <pre><code>{report.listing ?? ''}</code></pre>
  </details>

  {#if recentTraces.length > 0}
    <details class="automation-history">
      <summary>
        <span>Recent runs ({recentTraces.length})</span>
        {#if resolvedTraceSummary.last_run_errored}
          <Chip tone="bad" size="sm" icon="alert-circle">Failed</Chip>
        {/if}
      </summary>
      <div class="automation-history-body">
        <ol class="automation-history-list">
          {#each recentTraces as run (run.run_id)}
            {@const iso = safeIsoTimestamp(run.started_at)}
            <li class="automation-history-item">
              <details class="automation-history-run">
                <summary>
                  <span class="automation-history-run-status" data-status={run.status}>
                    <Icon
                      name={run.status === 'failed'
                        ? 'alert-circle'
                        : run.status === 'ran'
                          ? 'check'
                          : 'clock'}
                      size={12}
                    />
                  </span>
                  <time class="tabular" datetime={iso || undefined} title={iso || undefined}>
                    {iso ? formatRunTime(iso, null, now) : 'Unknown time'}
                  </time>
                  <span class="muted small">
                    {run.origin === 'server' ? 'Server' : 'Client'}
                  </span>
                  <span class="muted small tabular">
                    {formatTraceDuration(run.duration_us)}
                  </span>
                  {#if run.status === 'failed'}
                    <Chip tone="bad" size="sm">Failed</Chip>
                  {:else if run.status === 'skipped'}
                    <Chip tone="neutral" size="sm">Skipped</Chip>
                  {/if}
                </summary>
                <div class="automation-history-run-body">
                  {#if run.error}
                    <p class="automation-problem">{run.error}</p>
                  {/if}
                  {#if run.steps.length === 0}
                    <p class="muted small">No steps recorded.</p>
                  {:else}
                    <ol class="automation-history-steps">
                      {#each run.steps as step (step.index)}
                        <li class="automation-history-step" data-status={step.status}>
                          <div class="automation-history-step-head">
                            <strong>{step.label}</strong>
                            <span class="muted small">{step.kind}</span>
                            {#if step.branch}
                              <span class="muted small">({step.branch})</span>
                            {/if}
                            <span class="muted small tabular">
                              {formatTraceDuration(step.duration_us)}
                            </span>
                          </div>
                          {#if step.error}
                            <p class="automation-problem">{step.error}</p>
                          {/if}
                          {#if step.input !== undefined}
                            <div class="automation-history-io">
                              <span class="muted small">Input</span>
                              <pre><code>{formatTraceJson(step.input)}</code></pre>
                            </div>
                          {/if}
                          {#if step.output !== undefined}
                            <div class="automation-history-io">
                              <span class="muted small">Output</span>
                              <pre><code>{formatTraceJson(step.output)}</code></pre>
                            </div>
                          {/if}
                        </li>
                      {/each}
                    </ol>
                  {/if}
                </div>
              </details>
            </li>
          {/each}
        </ol>
      </div>
    </details>
  {/if}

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
