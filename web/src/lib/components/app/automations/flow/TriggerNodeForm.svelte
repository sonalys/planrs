<!--
  @component
  Trigger Node Inspector form (DR-0076, DR-0077, FR-AUTO-229, FR-AUTO-230,
  FR-AUTO-236): strictly one structured trigger per block (Value/Table/Column
  change builder with `ValueTreePicker` and Stage 3 `#Table.#Col.changed`, or
  embedded `ScheduleField` with live next-runs preview; lossless fallback only
  when opening a pre-existing unrecognized hand-written header expression).
-->
<script lang="ts">
  import { referenceDisplayAccess } from '@/lib/app/core/access.svelte'
  import { authState } from '@/lib/app/core/auth.svelte'
  import { pageBlock } from '@/lib/app/automations/automationValues'
  import { pagePropertiesState } from '@/lib/app/page/pageProperties.svelte'
  import { referencesState } from '@/lib/app/page/references.svelte'
  import ExpressionDocumentField from '@/lib/components/app/automations/ExpressionDocumentField.svelte'
  import { type ExpressionValues, valueNames } from '@/lib/models/automations/expressionValues'
  import ScheduleField from '@/lib/components/app/automations/ScheduleField.svelte'
  import ValueTreePicker from '@/lib/components/app/automations/ValueTreePicker.svelte'
  import Icon from '@/lib/components/common/Icon.svelte'
  import Select from '@/lib/components/forms/Select.svelte'
  import {
    type DslType,
    handleType,
    newScheduleBlock,
    type SchedulePreview,
    type ScheduleTrigger,
  } from '@/lib/models/automations/automations'
  import {
    findVariableByAttrs,
    MAX_EVENTS,
    type TriggerEvent,
    type TriggerNode,
    triggerEventsForParts,
    valuePartsOf,
  } from '@/lib/models/automations/flowGraph'
  import FlowRefText from './FlowRefText.svelte'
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

  const activeEvent = $derived(node.events[0] ?? null)
  const activeKind = $derived(activeEvent?.kind ?? null)
  const totalBranchEvents = $derived(branchEventCount ?? node.events.length)
  const branchAtLimit = $derived(totalBranchEvents >= MAX_EVENTS)
  // On a 1-trigger-per-block canvas, editing an already-configured Trigger stays allowed at MAX_EVENTS;
  // only adding another trigger or configuring an empty Trigger beyond MAX_EVENTS is blocked.
  const emptyAtLimit = $derived(!activeEvent && branchAtLimit)

  let picker = $state<ValueTreePicker | null>(null)

  function setSingleEvent(event: TriggerEvent | null): void {
    onchange({ ...node, events: event ? [event] : [] })
  }

  function pickValueChangeEvent(key: string): void {
    const exprVal = values.values.find((v) => v.node === 'value' && v.key === key)
    if (!exprVal) return
    if (emptyAtLimit) return
    setSingleEvent({
      kind: 'value_change',
      attrs: { ...exprVal.attrs },
      event: 'changed',
    })
  }

  function selectScheduleEvent(): void {
    if (disabled || emptyAtLimit) return
    if (activeEvent?.kind === 'schedule') return
    setSingleEvent({ kind: 'schedule', schedule: newScheduleBlock() })
  }

  function clearEvent(): void {
    setSingleEvent(null)
  }

  function patchEvent(next: TriggerEvent): void {
    setSingleEvent(next)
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
  {#if totalBranchEvents > 1 || branchAtLimit}
    <div class="flow-inspector-section-head">
      <span class="flow-inspector-label">
        Trigger ({totalBranchEvents}/{MAX_EVENTS})
      </span>
    </div>
  {/if}

  {#if hasPluginCall}
    <p class="muted small" style="margin: 0;">
      This branch calls a plugin, so only scheduled triggers are allowed.
    </p>
  {/if}

  {#if !disabled}
    <div class="flow-field-row" role="group" aria-label="Trigger type">
      <button
        type="button"
        class="secondary small"
        aria-pressed={activeKind === 'value_change' ? 'true' : 'false'}
        disabled={emptyAtLimit || hasPluginCall}
        onclick={() => {
          void picker?.show()
        }}
      >
        <Icon name="plus" size={12} /> Watch a value
      </button>
      <button
        type="button"
        class="secondary small"
        aria-pressed={activeKind === 'schedule' ? 'true' : 'false'}
        disabled={emptyAtLimit}
        onclick={selectScheduleEvent}
      >
        <Icon name="clock" size={12} /> {activeEvent ? 'Schedule' : 'Add schedule'}
      </button>
      {#if activeEvent}
        <button
          type="button"
          class="flow-node-action-btn danger"
          style="margin-inline-start: auto;"
          aria-label="Remove trigger"
          title="Clear trigger"
          onclick={clearEvent}
        >
          <Icon name="close" size={13} />
        </button>
      {/if}
    </div>
  {/if}

  {#if !activeEvent}
    <p class="muted small" style="margin: 0;">
      Watch a value change or run on a schedule.
    </p>
  {:else}
    {@const event = activeEvent}
    {#if event.kind === 'value_change'}
      {@const info = eventDetails(event)}
      {@const validKinds = triggerEventsForParts(info.parts)}
      {@const columns = info.tableBlock
        ? values.columns.filter((c) => c.table === info.tableBlock)
        : []}
      <div class="flow-field">
        <span class="flow-field-label">Value</span>
        <div class="flow-wired-pill-row">
          <button
            type="button"
            class="flow-wire-target-btn"
            {disabled}
            onclick={() => {
              void picker?.show()
            }}
          >
            <FlowRefText text={`#${info.label}`} />
          </button>
        </div>
      </div>

      {#if info.isTable && columns.length > 0}
        <div class="flow-field">
          <label for={`${uid}-trig-col-0`}>Column (optional)</label>
          <Select
            id={`${uid}-trig-col-0`}
            ariaLabel="Column (optional)"
            {disabled}
            value={event.column ?? ''}
            options={[
              { value: '', label: 'Whole table (rows added, removed, or changed)' },
              ...columns.map((col) => ({ value: col.attrs.id, label: `Column: #${col.name}` })),
            ]}
            onchange={(col) => {
              patchEvent({
                ...event,
                column: col || undefined,
                event: col ? 'changed' : event.event,
              })
            }}
          />
        </div>
      {:else if info.isChecklist}
        <div class="flow-field">
          <label for={`${uid}-trig-field-0`}>Checklist part</label>
          <Select
            id={`${uid}-trig-field-0`}
            ariaLabel="Checklist part"
            {disabled}
            value={event.field ?? ''}
            options={[
              { value: '', label: 'Whole checklist' },
              { value: 'checked', label: 'Entry checked state' },
              { value: 'label', label: 'Entry label text' },
            ]}
            onchange={(field) => {
              patchEvent({
                ...event,
                field: field || undefined,
                event: field ? 'changed' : event.event,
              })
            }}
          />
        </div>
      {/if}

      <div class="flow-field">
        <label for={`${uid}-trig-ev-0`}>When</label>
        <Select
          id={`${uid}-trig-ev-0`}
          ariaLabel="When"
          {disabled}
          value={validKinds.includes(event.event) ? event.event : 'changed'}
          options={validKinds.map((kind) => ({
            value: kind,
            label:
              kind === 'changed'
                ? 'Changes'
                : kind === 'added'
                  ? 'Item / row added'
                  : 'Item / row removed',
          }))}
          onchange={(v) =>
            patchEvent({
              ...event,
              event: v as 'changed' | 'added' | 'removed',
            })}
        />
      </div>
    {:else if event.kind === 'schedule'}
      <!-- FR-AUTO-033: fieldset disables every ScheduleField input, select, and weekday button in read-only mode. -->
      <fieldset class="flow-fieldset" {disabled}>
        <legend class="visually-hidden">Schedule</legend>
        <ScheduleField
          schedule={event.schedule}
          index={0}
          {preview}
          onchange={(schedule) => patchEvent({ kind: 'schedule', schedule })}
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
        ariaLabel="Trigger expression"
        placeholder="#Status.changed"
        onchange={(xml) => patchEvent({ kind: 'expr', xml })}
      />
    {/if}
  {/if}

  {#if !disabled}
    {#if activeEvent || isSharedBranch}
      <div class="flow-field-row">
        {#if onaddsharedtrigger && activeEvent}
          <button
            type="button"
            class="secondary small"
            disabled={branchAtLimit || !canAddSharedTrigger}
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
    {/if}

    <ValueTreePicker
      bind:this={picker}
      variables={values.variables}
      blockOf={pageBlock}
      {valueLook}
      buttonless={true}
      onpick={pickValueChangeEvent}
    />
  {/if}
</div>
