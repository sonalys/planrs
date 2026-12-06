<!--
  @component
  The rules editor (DR-0071, DR-0074 package P3): an automation as rules,
  each a card with its header ("On"), its conditions ("If"), and its actions
  ("Then"), every expression a document field checked in its rule. What it
  holds is checked by the core as it would be stored; nothing changes on the
  page until it is saved.
-->
<script lang="ts">
  import { onMount, tick, untrack } from 'svelte'
  import type { ExpressionLabels, ExpressionRule } from '@/lib/api/wasm'
  import { authState } from '@/lib/app/auth.svelte'
  import { pageExpressionValues } from '@/lib/app/automationValues.svelte'
  import { pagePropertiesState } from '@/lib/app/pageProperties.svelte'
  import Icon from '@/lib/components/common/Icon.svelte'
  import {
    type AutomationProblem,
    type AutomationReport,
    type DslType,
    partLabel,
  } from '@/lib/models/automations'
  import { MAX_RULES, newRule, type RulesDraft } from '@/lib/models/rulesDraft'
  import ExpressionDocumentField from './ExpressionDocumentField.svelte'
  import { valueNames } from './expressionValues'
  import RuleActions from './RuleActions.svelte'

  interface Props {
    draft: RulesDraft
    /** The automation's page: the page its values and header are of. */
    page: string
    canEdit: boolean
    labelledby?: string
    /** What the core says of the draft, as it would be stored. */
    analyze: (draft: RulesDraft) => AutomationReport
    /** The types and names the draft's fields are checked with. */
    context: (draft: RulesDraft) => { env: Record<string, DslType>; labels: ExpressionLabels }
    onsave: (draft: RulesDraft) => boolean
    oncancel: () => void
    /** What it holds after each change, kept while it is not saved (FR-AUTO-035). */
    onchange?: (edited: RulesDraft) => void
  }

  let { draft, page, canEdit, labelledby, analyze, context, onsave, oncancel, onchange }: Props =
    $props()

  const uid = $props.id()
  // Edited apart from what is stored until it is saved.
  // The page shows a new editor for each automation, so its draft is read once.
  let edited = $state<RulesDraft>(untrack(() => structuredClone($state.snapshot(draft))))
  let triedSave = $state(false)
  let savedProblems = $state<AutomationProblem[]>([])
  let summary = $state<HTMLElement | null>(null)
  let rulesList: HTMLOListElement | undefined = $state()
  let nameInput: HTMLInputElement | undefined = $state()
  // The clock a past `at` is warned against, as the editor opened.
  const now = Date.now()

  const report = $derived(analyze($state.snapshot(edited)))
  const checked = $derived(context($state.snapshot(edited)))
  const values = $derived(pageExpressionValues(null))
  const names = $derived(valueNames(values))

  // FR-AUTO-035: what it holds is told after each change.
  $effect(() => {
    const held = $state.snapshot(edited)
    untrack(() => onchange?.(held))
  })

  // A writer starts at the name, as the other editor does.
  onMount(() => {
    if (canEdit) nameInput?.focus()
  })

  // forms: a rule's problems are shown once a save is tried, not while it is written.
  function ruleProblems(index: number): AutomationProblem[] {
    return triedSave ? report.problems.filter((problem) => problem.rule === index) : []
  }

  function headerRule(): ExpressionRule {
    return { header: true, page, now }
  }

  function bodyRule(on: string): ExpressionRule {
    return { on, page, now }
  }

  // accessibility: focus follows what was added or removed.
  async function focusRule(index: number): Promise<void> {
    await tick()
    const cards = rulesList?.querySelectorAll<HTMLElement>(':scope > li')
    const card = cards?.[Math.min(index, (cards?.length ?? 1) - 1)]
    card?.querySelector<HTMLElement>('[contenteditable="true"], button')?.focus()
  }

  function addRule(): void {
    if (edited.rules.length >= MAX_RULES) return
    edited.rules.push(newRule())
    void focusRule(edited.rules.length - 1)
  }

  function removeRule(index: number): void {
    edited.rules.splice(index, 1)
    if (edited.rules.length > 0) void focusRule(index)
    else void tick().then(() => document.getElementById(`${uid}-add-rule`)?.focus())
  }

  async function addCondition(index: number): Promise<void> {
    edited.rules[index]?.if.push('')
    await tick()
    const conditions = document.querySelectorAll<HTMLElement>(
      `#${CSS.escape(`${uid}-rule-${index}-if`)} [contenteditable="true"]`,
    )
    conditions[conditions.length - 1]?.focus()
  }

  function removeCondition(index: number, condition: number): void {
    edited.rules[index]?.if.splice(condition, 1)
    void tick().then(() => document.getElementById(`${uid}-rule-${index}-add-if`)?.focus())
  }

  async function submit(event: SubmitEvent): Promise<void> {
    event.preventDefault()
    if (!canEdit) return
    triedSave = true
    const snapshot = $state.snapshot(edited)
    savedProblems = analyze(snapshot).problems
    if (snapshot.name.trim() !== '' && savedProblems.length === 0 && onsave(snapshot)) return
    // forms: on a failed submit, move focus to the error summary.
    await tick()
    summary?.focus()
  }
</script>

<form
  class="automation-editor automation-rules-editor"
  aria-labelledby={labelledby}
  novalidate
  onsubmit={(event) => void submit(event)}
>
  <p class="muted small">
    Rules editor (preview): what is written here is stored as rules, which only this editor opens.
  </p>

  {#if triedSave && (savedProblems.length > 0 || edited.name.trim() === '')}
    <div class="error automation-summary" tabindex="-1" bind:this={summary}>
      <strong>
        {savedProblems.length + (edited.name.trim() === '' ? 1 : 0) === 1
          ? '1 thing keeps this automation from being saved:'
          : `${savedProblems.length + (edited.name.trim() === '' ? 1 : 0)} things keep this automation from being saved:`}
      </strong>
      <ul>
        {#if edited.name.trim() === ''}<li>Name: give it a name</li>{/if}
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
          placeholder="Close a task when it is done"
          bind:this={nameInput}
          aria-invalid={triedSave && edited.name.trim() === '' ? 'true' : 'false'}
          bind:value={edited.name}
        />
        <label class="automation-check">
          <input type="checkbox" class="property-boolean" bind:checked={edited.enabled} />
          Enabled
        </label>
      </div>
    </div>

    <ol class="rule-list" bind:this={rulesList} aria-label="Rules">
      {#each edited.rules as rule, index (index)}
        {@const name = `Rule ${index + 1}`}
        {@const problems = ruleProblems(index)}
        <li class="rule-card">
          <fieldset class="automation-group">
            <legend>
              {name}
              <span class="automation-legend-hint">on these events, if these hold, do this</span>
            </legend>
            <div class="automation-group-body">
              <div class="rule-card-tools">
                <button
                  type="button"
                  class="icon-button borderless"
                  aria-label={`Remove ${name}`}
                  disabled={!canEdit}
                  onclick={() => removeRule(index)}
                >
                  <Icon name="close" size={14} />
                </button>
              </div>

              <div class="rule-part">
                <span class="rule-part-name" id={`${uid}-rule-${index}-on`}>On</span>
                <ExpressionDocumentField
                  value={rule.on}
                  env={checked.env}
                  expected={null}
                  labels={checked.labels}
                  rule={headerRule()}
                  {values}
                  {names}
                  users={pagePropertiesState.propertyUserOptions}
                  currentUser={authState.currentUserSummary}
                  disabled={!canEdit}
                  ariaLabel={`${name}: on`}
                  placeholder="#Tasks.added, every(time.day)"
                  onchange={(xml) => (rule.on = xml)}
                />
              </div>

              <div class="rule-part" id={`${uid}-rule-${index}-if`}>
                <span class="rule-part-name">If</span>
                <ol class="rule-conditions" aria-label={`${name}: conditions`}>
                  {#each rule.if as condition, conditionIndex (conditionIndex)}
                    <li class="automation-row">
                      <ExpressionDocumentField
                        value={condition}
                        env={checked.env}
                        expected={null}
                        labels={checked.labels}
                        rule={bodyRule(rule.on)}
                        {values}
                        {names}
                        users={pagePropertiesState.propertyUserOptions}
                        currentUser={authState.currentUserSummary}
                        disabled={!canEdit}
                        ariaLabel={`${name}: condition ${conditionIndex + 1}`}
                        placeholder="#Done"
                        onchange={(xml) => (rule.if[conditionIndex] = xml)}
                      />
                      <button
                        type="button"
                        class="icon-button borderless"
                        aria-label={`Remove ${name}, condition ${conditionIndex + 1}`}
                        disabled={!canEdit}
                        onclick={() => removeCondition(index, conditionIndex)}
                      >
                        <Icon name="close" size={14} />
                      </button>
                    </li>
                  {/each}
                </ol>
                <button
                  type="button"
                  class="secondary"
                  id={`${uid}-rule-${index}-add-if`}
                  aria-label={`Add a condition to ${name}`}
                  disabled={!canEdit}
                  onclick={() => void addCondition(index)}
                >
                  <Icon name="plus" size={12} /> Add a condition
                </button>
              </div>

              <div class="rule-part">
                <span class="rule-part-name">Then</span>
                <RuleActions
                  bind:actions={rule.actions}
                  label={name}
                  env={checked.env}
                  labels={checked.labels}
                  rule={bodyRule(rule.on)}
                  disabled={!canEdit}
                />
              </div>

              {#if problems.length > 0}
                <ul class="automation-problem rule-problems" aria-label={`${name}: problems`}>
                  {#each problems as problem, problemIndex (problemIndex)}
                    <li>{partLabel(problem)}: {problem.message}</li>
                  {/each}
                </ul>
              {/if}
            </div>
          </fieldset>
        </li>
      {/each}
    </ol>
    <button
      type="button"
      class="secondary"
      id={`${uid}-add-rule`}
      disabled={!canEdit || edited.rules.length >= MAX_RULES}
      onclick={addRule}
    >
      <Icon name="plus" size={12} /> Add a rule
    </button>
  </fieldset>

  <details class="automation-listing">
    <summary>Rhai</summary>
    <pre><code>{report.listing ?? ''}</code></pre>
  </details>

  <div class="automation-editor-actions">
    {#if canEdit}
      <span class="muted small automation-unsaved">Nothing changes on the page until you save.</span>
    {/if}
    <button type="button" class="secondary" onclick={oncancel}>
      {canEdit ? 'Cancel' : 'Back to the list'}
    </button>
    {#if canEdit}
      <button type="submit">Save automation</button>
    {/if}
  </div>
</form>

<style>
  .rule-list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    gap: 1rem;
  }

  .rule-card-tools {
    display: flex;
    justify-content: flex-end;
  }

  .rule-part {
    display: grid;
    gap: 0.25rem;
  }

  .rule-part-name {
    font-weight: 600;
  }

  .rule-conditions {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    gap: 0.25rem;
  }

  .rule-problems {
    margin: 0;
    padding-inline-start: 1.25rem;
  }

  :global(.rule-actions) {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    gap: 0.5rem;
  }

  :global(.rule-action) {
    display: grid;
    gap: 0.25rem;
    padding-inline-start: 0.75rem;
    border-inline-start: 2px solid var(--border, #767676);
  }

  :global(.rule-action-head),
  :global(.rule-add),
  :global(.rule-for-each) {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.5rem;
  }
</style>
