<!--
  @component
  Trigger Node Inspector form (DR-0076, DR-0077, FR-AUTO-229, FR-AUTO-230,
  FR-AUTO-236, FR-AUTO-293, FR-AUTO-294): strictly one structured trigger per
  block. Once configured, the trigger type is fixed (create a new Trigger card
  to switch types). Plugin trigger inputs are wired via visible canvas blocks,
  and event payload outputs render with the shared `SchemaBlock` formatter.
-->
<script lang="ts">
  import type { PluginCatalog, PluginTrigger } from '@/lib/api/plugins'
  import { pageBlock } from '@/lib/app/automations/automationValues'
  import { referenceDisplayAccess } from '@/lib/app/core/access.svelte'
  import { pagePropertiesState } from '@/lib/app/page/pageProperties.svelte'
  import { referencesState } from '@/lib/app/page/references.svelte'
  import ScheduleField from '@/lib/components/app/automations/ScheduleField.svelte'
  import ValueTreePicker from '@/lib/components/app/automations/ValueTreePicker.svelte'
  import Icon from '@/lib/components/common/Icon.svelte'
  import SchemaBlock, { prettySchemaLines } from '@/lib/components/common/SchemaBlock.svelte'
  import Select from '@/lib/components/forms/Select.svelte'
  import {
    type DslType,
    handleType,
    newScheduleBlock,
    type SchedulePreview,
    type ScheduleTrigger,
  } from '@/lib/models/automations/automations'
  import type { ExpressionValues } from '@/lib/models/automations/expressionValues'
  import {
    blockEventPayloadSchema,
    COMMENTS_TRIGGER_EVENTS,
    defaultTriggerEventForAttrs,
    exprValueDisplayName,
    findVariableByAttrs,
    type FlowGraph,
    isBlockTriggerEvent,
    isCommentsHandle,
    isPollHandle,
    isTypeCompatible,
    MAX_EVENTS,
    pluginDisplayName,
    POLL_TRIGGER_EVENTS,
    type SlotValue,
    type TriggerEvent,
    type TriggerNode,
    triggerEventsForParts,
    valuePartsOf,
    type ValueTriggerEventName,
  } from '@/lib/models/automations/flowGraph'
  import FlowRefText from './FlowRefText.svelte'
  import WiredPortField from './WiredPortField.svelte'
  import { resolveWiredTransformPort } from './transformFormHelpers'

  interface Props {
    node: TriggerNode
    graph: FlowGraph
    values: ExpressionValues
    catalog?: PluginCatalog | null
    hasPluginCall: boolean
    isSharedBranch?: boolean
    branchEventCount?: number
    disabled?: boolean
    preview?: (trigger: ScheduleTrigger) => SchedulePreview
    onchange: (next: TriggerNode) => void
    ondisconnect?: (edgeId: string) => void
    onselectnode?: (nodeId: string) => void
    onrequestvalue?: (portId: string, anchor?: HTMLElement) => void
    onsplittrigger?: () => void
  }

  let {
    node,
    graph,
    values,
    catalog = null,
    hasPluginCall,
    isSharedBranch = false,
    branchEventCount,
    disabled = false,
    preview,
    onchange,
    ondisconnect,
    onselectnode,
    onrequestvalue,
    onsplittrigger,
  }: Props = $props()

  const uid = $props.id()
  const valueLook = $derived({
    documents: pagePropertiesState.propertyDocumentOptions,
    users: pagePropertiesState.propertyUserOptions,
    referenceValues: referencesState.referenceValues,
    referenceAccess: referenceDisplayAccess,
  })

  const activeEvent = $derived(node.events[0] ?? null)
  const activeKind = $derived(activeEvent?.kind ?? null)
  // FR-AUTO-293, FR-AUTO-294: allow choosing a trigger type only while the
  // card is unconfigured (empty or awaiting initial plugin trigger selection).
  const isUnconfiguredPluginTrigger = $derived(
    activeEvent?.kind === 'plugin_trigger' &&
      (!activeEvent.pluginInstallationId || !activeEvent.triggerName),
  )
  const canChooseTriggerType = $derived(
    !activeEvent || isUnconfiguredPluginTrigger,
  )

  const availablePluginTriggers = $derived.by(
    (): Array<{
      pluginInstallationId: string
      pluginName: string
      trigger: PluginTrigger
    }> =>
      (catalog?.plugins ?? [])
        .flatMap((plugin) =>
          plugin.triggers.map((trigger) => ({
            pluginInstallationId: plugin.id,
            pluginName: plugin.name,
            trigger,
          })),
        )
        .sort(
          (a, b) =>
            a.pluginName.localeCompare(b.pluginName) ||
            a.pluginInstallationId.localeCompare(b.pluginInstallationId) ||
            a.trigger.name.localeCompare(b.trigger.name),
        ),
  )
  const showPluginTriggerButton = $derived(
    availablePluginTriggers.length > 0 || activeKind === 'plugin_trigger',
  )
  const pollVariables = $derived(
    values.variables.filter((v) => isPollHandle(v.handle)),
  )
  const hasPollsOnPage = $derived(pollVariables.length > 0)
  const pickerVariables = $derived(
    hasPluginCall ? pollVariables : values.variables,
  )
  const totalBranchEvents = $derived(branchEventCount ?? node.events.length)
  const branchAtLimit = $derived(totalBranchEvents >= MAX_EVENTS)
  const emptyAtLimit = $derived(!activeEvent && branchAtLimit)

  const BLOCK_EVENT_OPTION_LABELS: Readonly<Record<string, string>> = {
    comment_added: 'Comment added',
    reply_added: 'Reply added',
    reaction_added: 'Reaction, like, or dislike added',
    reaction_removed: 'Reaction, like, or dislike removed',
    like_added: 'Like added',
    like_removed: 'Like removed',
    dislike_added: 'Dislike added',
    dislike_removed: 'Dislike removed',
    vote_added: 'Vote added',
    vote_removed: 'Vote removed',
    closed: 'Poll closed',
    deadline: 'Poll deadline reached (server)',
  }

  let picker = $state<ValueTreePicker | null>(null)

  function setSingleEvent(event: TriggerEvent | null): void {
    onchange({ ...node, events: event ? [event] : [] })
  }

  function pickValueChangeEvent(key: string): void {
    const exprVal = values.values.find((v) => v.node === 'value' && v.key === key)
    if (!exprVal) return
    if (emptyAtLimit) return
    const variable = values.variables.find((v) => v.key === key)
    const defaultEvent: ValueTriggerEventName =
      hasPluginCall && isPollHandle(variable?.handle)
        ? 'deadline'
        : defaultTriggerEventForAttrs(exprVal.attrs, values)
    setSingleEvent({
      kind: 'value_change',
      attrs: { ...exprVal.attrs },
      event: defaultEvent,
    })
  }

  function selectScheduleEvent(): void {
    if (disabled || emptyAtLimit) return
    if (activeEvent?.kind === 'schedule') return
    setSingleEvent({ kind: 'schedule', schedule: newScheduleBlock() })
  }

  // FR-AUTO-293: leave plugin trigger unpicked instead of auto-selecting an
  // arbitrary parameterized plugin trigger that immediately errors.
  function selectPluginTriggerEvent(): void {
    if (disabled || emptyAtLimit) return
    if (activeEvent?.kind === 'plugin_trigger') return
    setSingleEvent({
      kind: 'plugin_trigger',
      pluginInstallationId: '',
      triggerName: '',
    })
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
    isComments: boolean
    isPoll: boolean
    tableBlock: string | null
  } {
    const hit = findVariableByAttrs(event.attrs, values)
    const handle = hit?.variable?.handle
    const dslType: DslType = handle ? handleType(handle) : { type: 'any' }
    const isTable = handle?.kind === 'list' && handle.source?.kind === 'table'
    const isChecklist =
      handle?.kind === 'list' && handle.source?.kind === 'checklist'
    const isComments = isCommentsHandle(handle) || hit?.exprValue.type === 'comments'
    const isPoll = isPollHandle(handle) || hit?.exprValue.type === 'poll'
    const tableBlock = handle?.kind === 'list' ? handle.block : null
    const parts =
      event.column || event.field || event.keys?.length ? 'single' : valuePartsOf(dslType)
    return {
      label: hit ? exprValueDisplayName(hit.exprValue) : 'Missing value',
      dslType,
      parts,
      isTable,
      isChecklist,
      isComments,
      isPoll,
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
      This branch calls a plugin, so only scheduled triggers, poll deadlines, or plugin triggers are allowed.
    </p>
  {/if}

  {#if !disabled && canChooseTriggerType}
    <div class="flow-field-row" role="group" aria-label="Trigger type">
      <button
        type="button"
        class="secondary small"
        aria-pressed={activeKind === 'value_change' ? 'true' : 'false'}
        disabled={emptyAtLimit || (hasPluginCall && !hasPollsOnPage)}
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
        <Icon name="clock" size={12} /> Add schedule
      </button>
      {#if showPluginTriggerButton}
        <button
          type="button"
          class="secondary small"
          aria-pressed={activeKind === 'plugin_trigger' ? 'true' : 'false'}
          disabled={emptyAtLimit}
          onclick={selectPluginTriggerEvent}
        >
          <Icon name="bolt" size={12} /> Plugin trigger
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
      {@const validKinds: readonly ValueTriggerEventName[] = info.isComments
        ? COMMENTS_TRIGGER_EVENTS
        : info.isPoll
          ? hasPluginCall
            ? ['deadline']
            : POLL_TRIGGER_EVENTS
          : triggerEventsForParts(info.parts)}
      {@const displayKinds: readonly ValueTriggerEventName[] = validKinds.includes(
        event.event,
      )
        ? validKinds
        : [event.event, ...validKinds]}
      {@const selectedEvent: ValueTriggerEventName = event.event}
      {@const blockPayloadSchema = isBlockTriggerEvent(selectedEvent)
        ? blockEventPayloadSchema(selectedEvent)
        : null}
      {@const blockPayloadLines = blockPayloadSchema
        ? prettySchemaLines(blockPayloadSchema.payload, blockPayloadSchema.fields)
        : []}
      {@const isPollDeadline = selectedEvent === 'deadline'}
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
          ariaDescribedby={isPollDeadline ? `${uid}-trig-ev-hint` : undefined}
          {disabled}
          value={selectedEvent}
          options={displayKinds.map((kind) => ({
            value: kind,
            label: Object.hasOwn(BLOCK_EVENT_OPTION_LABELS, kind)
              ? BLOCK_EVENT_OPTION_LABELS[kind]
              : kind === 'changed'
                ? 'Changes'
                : kind === 'added'
                  ? 'Item / row added'
                  : 'Item / row removed',
          }))}
          onchange={(v) =>
            patchEvent({
              ...event,
              event: v as ValueTriggerEventName,
            })}
        />
        {#if isPollDeadline}
          <p id={`${uid}-trig-ev-hint`} class="muted small" style="margin: 0;">
            Runs once on the server when the poll&rsquo;s deadline arrives (supports static dates and linked page properties).
          </p>
        {/if}
      </div>

      {#if blockPayloadLines.length > 0}
        <div class="flow-field">
          <span class="flow-field-label">Event payload output</span>
          <SchemaBlock lines={blockPayloadLines} ariaLabel="Event payload output schema" />
          <p class="muted small" style="margin: 0;">
            Wire the <code>trigger</code> output into an <strong>Unpack Fields</strong> block to
            access individual fields.
          </p>
        </div>
      {/if}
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
    {:else if event.kind === 'plugin_trigger'}
      {@const currentValue =
        event.pluginInstallationId && event.triggerName
          ? `${event.pluginInstallationId}.${event.triggerName}`
          : ''}
      {@const matchedEntry = availablePluginTriggers.find(
        (entry) =>
          entry.pluginInstallationId === event.pluginInstallationId &&
          entry.trigger.name === event.triggerName,
      )}
      {@const pluginNameCounts = (catalog?.plugins ?? []).reduce((map, plugin) => {
        map.set(plugin.name, (map.get(plugin.name) ?? 0) + 1)
        return map
      }, new Map<string, number>())}
      {@const triggerOptions = [
        { value: '', label: 'Choose a plugin trigger' },
        ...availablePluginTriggers.map((entry) => {
          const pNames = entry.trigger.params.map((p) => p.name).join(', ')
          const ownerLabel =
            (pluginNameCounts.get(entry.pluginName) ?? 0) > 1
              ? `${entry.pluginName} (${entry.pluginInstallationId.slice(0, 8)})`
              : entry.pluginName
          const sig = pNames
            ? `${ownerLabel}.${entry.trigger.name}(${pNames})`
            : `${ownerLabel}.${entry.trigger.name}`
          return {
            value: `${entry.pluginInstallationId}.${entry.trigger.name}`,
            label: sig,
          }
        }),
      ]}
      {@const triggerParams = matchedEntry?.trigger.params ?? []}
      {@const payloadLines =
        matchedEntry && matchedEntry.trigger.payload.type !== 'nothing'
          ? prettySchemaLines(matchedEntry.trigger.payload, matchedEntry.trigger.fields)
          : []}
      <div class="flow-field">
        {#if currentValue}
          <span class="flow-field-label">Plugin trigger</span>
          <div class="flow-wired-pill-row">
            <span class="flow-ref-summary">
              {matchedEntry
                ? `${matchedEntry.pluginName}.${matchedEntry.trigger.name}`
                : `${pluginDisplayName(event.pluginInstallationId, catalog)}.${event.triggerName} (unavailable)`}
            </span>
          </div>
        {:else if availablePluginTriggers.length > 0}
          <label for={`${uid}-plugin-trig`}>Plugin trigger</label>
          <Select
            id={`${uid}-plugin-trig`}
            ariaLabel="Plugin trigger"
            {disabled}
            value={currentValue}
            options={triggerOptions}
            onchange={(selected) => {
              const dot = selected.indexOf('.')
              if (dot <= 0) return
              const nextInstallationId = selected.slice(0, dot)
              const nextName = selected.slice(dot + 1)
              const nextEntry = availablePluginTriggers.find(
                (entry) =>
                  entry.pluginInstallationId === nextInstallationId &&
                  entry.trigger.name === nextName,
              )
              const nextParamCount = nextEntry?.trigger.params.length ?? 0
              patchEvent({
                kind: 'plugin_trigger',
                pluginInstallationId: nextInstallationId,
                triggerName: nextName,
                ...(nextParamCount > 0
                  ? {
                      args: Array.from({ length: nextParamCount }, () => ({
                        kind: 'empty' as const,
                      }) as SlotValue),
                    }
                  : {}),
              })
            }}
          />
        {:else}
          <span class="flow-field-label">Plugin trigger</span>
          <p class="muted small" style="margin: 0;">
            No installed plugins currently expose background triggers.
          </p>
        {/if}
      </div>
      {#if matchedEntry?.trigger.about}
        <p class="muted small" style="margin: 0;">{matchedEntry.trigger.about}</p>
      {:else if currentValue && !matchedEntry}
        <p class="muted small" style="margin: 0;">
          This plugin is not installed or is turned off (or background activity is not granted).
        </p>
      {/if}
      {#if triggerParams.length > 0}
        {#each triggerParams as param, paramIdx (param.name)}
          {@const wiredArg = resolveWiredTransformPort(
            graph,
            node.id,
            `arg:${paramIdx}`,
            values,
            catalog,
          )}
          <WiredPortField
            label={param.name}
            description={param.about}
            portLabel={param.name}
            wired={wiredArg}
            expectedType={param.type}
            incompatible={Boolean(wiredArg && !isTypeCompatible(wiredArg.type, param.type))}
            {disabled}
            {onselectnode}
            {ondisconnect}
            onconnect={onrequestvalue
              ? (anchor) => onrequestvalue(`arg:${paramIdx}`, anchor)
              : undefined}
          />
        {/each}
      {/if}
      {#if payloadLines.length > 0}
        <div class="flow-field">
          <span class="flow-field-label">Event payload output</span>
          <SchemaBlock lines={payloadLines} ariaLabel="Event payload output schema" />
          <p class="muted small" style="margin: 0;">
            Wire the <code>trigger</code> output into an <strong>Unpack Fields</strong> block to
            access individual fields.
          </p>
        </div>
      {/if}
    {:else}
      <p class="muted small" style="margin: 0;">
        Legacy trigger expression — replace this block with a Watch a value, Schedule, or Plugin
        trigger block.
      </p>
    {/if}
  {/if}

  {#if !disabled}
    {#if isSharedBranch && onsplittrigger}
      <div class="flow-field-row">
        <button
          type="button"
          class="secondary small"
          onclick={onsplittrigger}
        >
          Split into own branch
        </button>
      </div>
    {/if}

    <ValueTreePicker
      bind:this={picker}
      variables={pickerVariables}
      blockOf={pageBlock}
      {valueLook}
      buttonless={true}
      onpick={pickValueChangeEvent}
    />
  {/if}
</div>
