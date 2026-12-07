<!--
  @component
  Trigger Node Inspector form (DR-0076, FR-AUTO-229, FR-AUTO-230):
  structured Value/Table/Column change trigger builder (with `ValueTreePicker`,
  `valuePartsOf`/`triggerEventsForParts`, and Stage 3 `#Table.#Col.changed`),
  embedded `ScheduleField` with live next-runs preview, and per-event Expression
  escape hatch. Zero header syntax required.
-->
<script lang="ts">
  import { referenceDisplayAccess } from '@/lib/app/access.svelte'
  import { authState } from '@/lib/app/auth.svelte'
  import { pageBlock } from '@/lib/app/automationValues.svelte'
  import { pagePropertiesState } from '@/lib/app/pageProperties.svelte'
  import { referencesState } from '@/lib/app/references.svelte'
  import ExpressionDocumentField from '@/lib/components/automations/ExpressionDocumentField.svelte'
  import { type ExpressionValues, valueNames } from '@/lib/components/automations/expressionValues'
  import ScheduleField from '@/lib/components/automations/ScheduleField.svelte'
  import ValueTreePicker from '@/lib/components/automations/ValueTreePicker.svelte'
  import Icon from '@/lib/components/common/Icon.svelte'
  import {
    type DslType,
    handleType,
    newScheduleBlock,
    type SchedulePreview,
    type ScheduleTrigger,
  } from '@/lib/models/automations'
  import {
    findVariableByAttrs,
    MAX_EVENTS,
    type TriggerEvent,
    type TriggerNode,
    triggerEventsForParts,
    valuePartsOf,
  } from '@/lib/models/flowGraph'
  import type { FlowExpressionContext } from './SlotValueField.svelte'

  interface Props {
    node: TriggerNode
    values: ExpressionValues
    headerContext: FlowExpressionContext
    hasPluginCall: boolean
    isSharedBranch?: boolean
    branchEventCount?: number
    canAddSharedTrigger?: boolean
    disabled?: boolean
    preview?: (trigger: ScheduleTrigger) => SchedulePreview
    onchange: (next: TriggerNode) => void
    onaddsharedtrigger?: () => void
    onsplittrigger?: () => void
  }

  let {
    node,
    values,
    headerContext,
    hasPluginCall,
    isSharedBranch = false,
    branchEventCount,
    canAddSharedTrigger = true,
    disabled = false,
    preview,
    onchange,
    onaddsharedtrigger,
    onsplittrigger,
  }: Props = $props()

  const uid = $props.id()
  const names = $derived(valueNames(values))
  const valueLook = $derived({
    documents: pagePropertiesState.propertyDocumentOptions,
    users: pagePropertiesState.propertyUserOptions,
    referenceValues: referencesState.referenceValues,
    referenceAccess: referenceDisplayAccess,
  })

  const hasSchedule = $derived(node.events.some((e) => e.kind === 'schedule'))
  const totalBranchEvents = $derived(branchEventCount ?? node.events.length)
  const atLimit = $derived(totalBranchEvents >= MAX_EVENTS)

  let picker = $state<ValueTreePicker | null>(null)
  let pickingForIndex = $state<number | null>(null)

  function updateEvents(events: TriggerEvent[]): void {
    onchange({ ...node, events })
  }

  function addValueChangeEvent(key: string): void {
    const exprVal = values.values.find((v) => v.node === 'value' && v.key === key)
    if (!exprVal) return
    const nextEvent: TriggerEvent = {
      kind: 'value_change',
      attrs: { ...exprVal.attrs },
      event: 'changed',
    }
    if (pickingForIndex !== null && pickingForIndex < node.events.length) {
      const copy = [...node.events]
      copy[pickingForIndex] = nextEvent
      updateEvents(copy)
    } else if (!atLimit) {
      updateEvents([...node.events, nextEvent])
    }
    pickingForIndex = null
  }

  function addScheduleEvent(): void {
    if (disabled || atLimit || hasSchedule) return
    updateEvents([...node.events, { kind: 'schedule', schedule: newScheduleBlock() }])
  }

  function addExpressionEvent(): void {
    if (disabled || atLimit) return
    updateEvents([...node.events, { kind: 'expr', xml: '' }])
  }

  function removeEvent(index: number): void {
    updateEvents(node.events.filter((_, i) => i !== index))
  }

  function patchEvent(index: number, next: TriggerEvent): void {
    updateEvents(node.events.map((item, i) => (i === index ? next : item)))
  }

  function eventDetails(event: Extract<TriggerEvent, { kind: 'value_change' }>): {
    label: string
    dslType: DslType
    parts: ReturnType<typeof valuePartsOf>
    isTable: boolean
    isChecklist: boolean
    tableBlock: string | null
  } {
    const hit = findVariableByAttrs(event.attrs, values)
    const dslType: DslType = hit?.variable ? handleType(hit.variable.handle) : { type: 'any' }
    const isTable =
      hit?.variable?.handle.kind === 'list' && hit.variable.handle.source?.kind === 'table'
    const isChecklist =
      hit?.variable?.handle.kind === 'list' && hit.variable.handle.source?.kind === 'checklist'
    const tableBlock =
      hit?.variable?.handle.kind === 'list' ? hit.variable.handle.block : null
    const parts =
      event.column || event.field || event.keys?.length ? 'single' : valuePartsOf(dslType)
    return {
      label: hit?.exprValue.name ?? 'Missing value',
      dslType,
      parts,
      isTable,
      isChecklist,
      tableBlock,
    }
  }
</script>

<div class="flow-inspector-section">
  <div class="flow-inspector-section-head">
    <span class="flow-inspector-label">Trigger Events ({totalBranchEvents}/{MAX_EVENTS})</span>
  </div>

  {#if hasPluginCall}
    <p class="muted small" style="margin: 0;">
      This branch calls a plugin, so only scheduled triggers are allowed (FR-AUTO-133).
    </p>
  {/if}

  {#if node.events.length === 0}
    <p class="muted small" style="margin: 0;">
      Pick a trigger to start — watch a value, table, or column change, or run on a schedule.
    </p>
  {:else}
    {#each node.events as event, index (index)}
      <div class="flow-clause-card">
        <div class="flow-clause-head">
          <strong>
            {event.kind === 'schedule'
              ? `Schedule ${index + 1}`
              : event.kind === 'expr'
                ? `Custom trigger ${index + 1}`
                : `Watch ${index + 1}`}
          </strong>
          {#if !disabled}
            <button
              type="button"
              class="flow-node-action-btn danger"
              aria-label={`Remove trigger ${index + 1}`}
              onclick={() => removeEvent(index)}
            >
              <Icon name="close" size={13} />
            </button>
          {/if}
        </div>

        {#if event.kind === 'value_change'}
          {@const info = eventDetails(event)}
          {@const validKinds = triggerEventsForParts(info.parts)}
          {@const columns = info.tableBlock
            ? values.columns.filter((c) => c.table === info.tableBlock)
            : []}
          <div class="flow-field">
            <span class="flow-field-label">Value</span>
            <button
              type="button"
              class="secondary small"
              {disabled}
              onclick={() => {
                pickingForIndex = index
                void picker?.show()
              }}
            >
              #{info.label}
            </button>
          </div>

          {#if info.isTable && columns.length > 0}
            <div class="flow-field">
              <label for={`${uid}-trig-col-${index}`}>Column (optional)</label>
              <select
                id={`${uid}-trig-col-${index}`}
                {disabled}
                value={event.column ?? ''}
                onchange={(e) => {
                  const col = e.currentTarget.value
                  patchEvent(index, {
                    ...event,
                    column: col || undefined,
                    event: col ? 'changed' : event.event,
                  })
                }}
              >
                <option value="">Whole table (rows added, removed, or changed)</option>
                {#each columns as col (col.attrs.id)}
                  <option value={col.attrs.id}>Column: #{col.name}</option>
                {/each}
              </select>
            </div>
          {:else if info.isChecklist}
            <div class="flow-field">
              <label for={`${uid}-trig-field-${index}`}>Checklist part</label>
              <select
                id={`${uid}-trig-field-${index}`}
                {disabled}
                value={event.field ?? ''}
                onchange={(e) => {
                  const field = e.currentTarget.value
                  patchEvent(index, {
                    ...event,
                    field: field || undefined,
                    event: field ? 'changed' : event.event,
                  })
                }}
              >
                <option value="">Whole checklist</option>
                <option value="checked">Entry checked state</option>
                <option value="label">Entry label text</option>
              </select>
            </div>
          {/if}

          <div class="flow-field">
            <label for={`${uid}-trig-ev-${index}`}>When</label>
            <select
              id={`${uid}-trig-ev-${index}`}
              {disabled}
              value={validKinds.includes(event.event) ? event.event : 'changed'}
              onchange={(e) =>
                patchEvent(index, {
                  ...event,
                  event: e.currentTarget.value as 'changed' | 'added' | 'removed',
                })}
            >
              {#each validKinds as kind (kind)}
                <option value={kind}>
                  {kind === 'changed'
                    ? 'Changes'
                    : kind === 'added'
                      ? 'Item / row added'
                      : 'Item / row removed'}
                </option>
              {/each}
            </select>
          </div>
        {:else if event.kind === 'schedule'}
          <!-- FR-AUTO-033: fieldset disables every ScheduleField input, select, and weekday button in read-only mode. -->
          <fieldset class="flow-fieldset" {disabled}>
            <legend class="visually-hidden">Schedule {index + 1}</legend>
            <ScheduleField
              schedule={event.schedule}
              {index}
              {preview}
              onchange={(schedule) => patchEvent(index, { kind: 'schedule', schedule })}
            />
          </fieldset>
        {:else}
          <ExpressionDocumentField
            value={event.xml}
            env={headerContext.env}
            expected={null}
            labels={headerContext.labels}
            rule={headerContext.rule}
            {values}
            {names}
            users={pagePropertiesState.propertyUserOptions}
            currentUser={authState.currentUserSummary}
            {disabled}
            ariaLabel={`Trigger ${index + 1} expression`}
            placeholder="#Status.changed, every(time.hour)"
            onchange={(xml) => patchEvent(index, { kind: 'expr', xml })}
          />
        {/if}
      </div>
    {/each}
  {/if}

  {#if !disabled}
    <div class="flow-field-row">
      <button
        type="button"
        class="secondary small"
        disabled={atLimit || hasPluginCall}
        onclick={() => {
          pickingForIndex = null
          void picker?.show()
        }}
      >
        <Icon name="plus" size={12} /> Watch a value
      </button>
      <button
        type="button"
        class="secondary small"
        disabled={atLimit || hasSchedule}
        onclick={addScheduleEvent}
      >
        <Icon name="clock" size={12} /> Add schedule
      </button>
      <button
        type="button"
        class="secondary small"
        disabled={atLimit}
        onclick={addExpressionEvent}
      >
        Expression
      </button>
    </div>

    <div class="flow-field-row">
      {#if onaddsharedtrigger}
        <button
          type="button"
          class="secondary small"
          disabled={atLimit || !canAddSharedTrigger}
          onclick={onaddsharedtrigger}
        >
          <Icon name="plus" size={12} /> Add converging trigger
        </button>
      {/if}
      {#if isSharedBranch && onsplittrigger}
        <button
          type="button"
          class="secondary small"
          onclick={onsplittrigger}
        >
          Split into own branch
        </button>
      {/if}
    </div>

    <ValueTreePicker
      bind:this={picker}
      variables={values.variables}
      blockOf={pageBlock}
      {valueLook}
      buttonless={true}
      onpick={addValueChangeEvent}
    />
  {/if}
</div>
