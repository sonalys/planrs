<!--
  @component
  A rule's actions (DR-0074 package P3): each a write of a value, by the
  value picked, or a For each over a list, holding actions of its own. Every
  expression is a document field checked in the rule it is of.
-->
<script lang="ts">
  import { tick } from 'svelte'
  import type { ExpressionLabels, ExpressionRule } from '@/lib/api/wasm'
  import { authState } from '@/lib/app/auth.svelte'
  import { pageExpressionValues } from '@/lib/app/automationValues.svelte'
  import { pagePropertiesState } from '@/lib/app/pageProperties.svelte'
  import Icon from '@/lib/components/common/Icon.svelte'
  import type { DslType } from '@/lib/models/automations'
  import {
    newAction,
    type RuleActionDraft,
    type RuleTarget,
  } from '@/lib/models/rulesDraft'
  import ExpressionDocumentField from './ExpressionDocumentField.svelte'
  import { type ExpressionValue, valueNames } from './expressionValues'
  import RuleActions from './RuleActions.svelte'
  import ValueTreePicker from './ValueTreePicker.svelte'

  interface Props {
    actions: RuleActionDraft[]
    /** How the actions are named to a screen reader: `Rule 1`, `Rule 1, For each 2`. */
    label: string
    env: Record<string, DslType>
    labels: ExpressionLabels
    rule: ExpressionRule
    /** The For each's item name these actions run for; empty outside one. */
    item?: string
    /** The block of the list the enclosing For each runs over; none outside one. */
    forEach?: string | null
    disabled?: boolean
  }

  let {
    actions = $bindable(),
    label,
    env,
    labels,
    rule,
    item = '',
    forEach = null,
    disabled = false,
  }: Props = $props()

  const uid = $props.id()
  const values = $derived(pageExpressionValues(forEach))
  const names = $derived(valueNames(values))
  const itemFields = $derived(values.values.filter((value) => value.node === 'item'))
  let list: HTMLOListElement | undefined = $state()

  const kinds: Record<RuleActionDraft['kind'], string> = {
    set: 'Set',
    append: 'Add to',
    for_each: 'For each',
  }

  /** The block a For each's list names: its one value node's. */
  function listBlock(xml: string): string | null {
    return /<value\b[^>]*\bblock="([^"]+)"/.exec(xml)?.[1] ?? null
  }

  function sameTarget(target: RuleTarget, value: ExpressionValue): boolean {
    if ('item' in target) {
      return (
        value.node === 'item' &&
        Object.entries(target.item).every(([name, id]) => value.attrs[name] === id)
      )
    }
    const attrs = Object.entries(value.attrs).filter(([name]) => name !== 'of')
    return (
      value.node === 'value' &&
      attrs.length === Object.keys(target).length &&
      attrs.every(([name, id]) => (target as Record<string, string>)[name] === id)
    )
  }

  function targetName(target: RuleTarget | null): string | null {
    if (!target) return null
    return values.values.find((value) => sameTarget(target, value))?.name ?? 'a value no longer here'
  }

  function pickValue(action: RuleActionDraft, key: string): void {
    if (action.kind === 'for_each') return
    const picked = values.values.find((value) => value.node === 'value' && value.key === key)
    if (picked) action.target = { ...picked.attrs }
  }

  function pickItemField(action: RuleActionDraft, index: string): void {
    if (action.kind === 'for_each' || index === '') return
    const field = itemFields[Number(index)]
    if (field) action.target = { item: { ...field.attrs } } as RuleTarget
  }

  // accessibility: focus follows what was added or removed.
  async function focusAction(index: number): Promise<void> {
    await tick()
    const rows = list?.querySelectorAll<HTMLElement>(':scope > li')
    const row = rows?.[Math.min(index, (rows?.length ?? 1) - 1)]
    row?.querySelector<HTMLElement>('button, [contenteditable="true"], input, select')?.focus()
  }

  function add(kind: RuleActionDraft['kind']): void {
    actions.push(newAction(kind))
    void focusAction(actions.length - 1)
  }

  function remove(index: number): void {
    actions.splice(index, 1)
    if (actions.length > 0) void focusAction(index)
    else void tick().then(() => document.getElementById(`${uid}-add-set`)?.focus())
  }
</script>

<ol class="rule-actions" bind:this={list} aria-label={`${label}: actions`}>
  {#each actions as action, index (index)}
    {@const name = `${label}, ${kinds[action.kind]} ${index + 1}`}
    <li class="rule-action">
      <div class="rule-action-head">
        <strong>{kinds[action.kind]}</strong>
        {#if action.kind !== 'for_each'}
          {#if item && itemFields.length > 0}
            <select
              class="rule-target-item"
              aria-label={`${name}: the item's field`}
              {disabled}
              value={action.target && 'item' in action.target
                ? String(itemFields.findIndex((field) => sameTarget(action.target as RuleTarget, field)))
                : ''}
              onchange={(event) => pickItemField(action, event.currentTarget.value)}
            >
              <option value="">{item}'s field…</option>
              {#each itemFields as field, fieldIndex (fieldIndex)}
                <option value={String(fieldIndex)}>{item}.{field.name}</option>
              {/each}
            </select>
          {/if}
          <ValueTreePicker
            variables={values.variables}
            ariaLabel={`${name}: ${targetName(action.target) ?? 'Pick what it writes to'}`}
            {disabled}
            onpick={(key) => pickValue(action, key)}
          >
            <!-- accessibility: its name holds what it shows. -->
            {targetName(action.target) ?? 'Pick what it writes to'}
          </ValueTreePicker>
          <span class="rule-action-to">to</span>
        {/if}
        <button
          type="button"
          class="icon-button borderless"
          aria-label={`Remove ${name}`}
          {disabled}
          onclick={() => remove(index)}
        >
          <Icon name="close" size={14} />
        </button>
      </div>
      {#if action.kind === 'for_each'}
        <div class="rule-for-each">
          <ExpressionDocumentField
            value={action.list}
            {env}
            expected={null}
            {item}
            {labels}
            {rule}
            {disabled}
            {values}
            {names}
            users={pagePropertiesState.propertyUserOptions}
            currentUser={authState.currentUserSummary}
            ariaLabel={`${name}: the list`}
            placeholder="#Tasks"
            onchange={(xml) => (action.list = xml)}
          />
          <label class="rule-for-each-item">
            as
            <input
              class="automation-code"
              {disabled}
              maxlength="64"
              autocomplete="off"
              spellcheck="false"
              aria-label={`${name}: the item's name`}
              bind:value={action.item}
            />
          </label>
        </div>
        <RuleActions
          bind:actions={action.actions}
          label={name}
          {env}
          {labels}
          {rule}
          item={action.item}
          forEach={listBlock(action.list)}
          {disabled}
        />
      {:else}
        <ExpressionDocumentField
          value={action.value}
          {env}
          expected={null}
          {item}
          {labels}
          {rule}
          {disabled}
          {values}
          {names}
          users={pagePropertiesState.propertyUserOptions}
          currentUser={authState.currentUserSummary}
          ariaLabel={`${name}: the value`}
          placeholder="`Done`"
          onchange={(xml) => (action.value = xml)}
        />
      {/if}
    </li>
  {/each}
</ol>
<div class="rule-add">
  <!-- accessibility: each rule has these; their names say whose. -->
  <button
    type="button"
    class="secondary"
    id={`${uid}-add-set`}
    aria-label={`Set a value in ${label}`}
    {disabled}
    onclick={() => add('set')}
  >
    <Icon name="plus" size={12} /> Set a value
  </button>
  <button
    type="button"
    class="secondary"
    aria-label={`Add to a list in ${label}`}
    {disabled}
    onclick={() => add('append')}
  >
    <Icon name="plus" size={12} /> Add to a list
  </button>
  <button
    type="button"
    class="secondary"
    aria-label={`For each in ${label}`}
    {disabled}
    onclick={() => add('for_each')}
  >
    <Icon name="plus" size={12} /> For each
  </button>
</div>
