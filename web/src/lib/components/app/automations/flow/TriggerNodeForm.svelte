<script lang="ts">
  import type { PluginCatalog, PluginTrigger } from "@/lib/api/plugins";
  import { pageBlock } from "@/lib/app/automations/automationValues";
  import { referenceDisplayAccess } from "@/lib/app/core/access.svelte";
  import { pagePropertiesState } from "@/lib/app/page/pageProperties.svelte";
  import { referencesState } from "@/lib/app/page/references.svelte";
  import ScheduleField from "@/lib/components/app/automations/ScheduleField.svelte";
  import ValueTreePicker from "@/lib/components/app/automations/ValueTreePicker.svelte";
  import Icon from "@/lib/components/common/Icon.svelte";
  import SchemaBlock, {
    prettySchemaLines,
  } from "@/lib/components/common/SchemaBlock.svelte";
  import Select from "@/lib/components/forms/Select.svelte";
  import {
    type AutomationProblem,
    type DslType,
    handleType,
    newScheduleBlock,
    type SchedulePreview,
    type ScheduleTrigger,
    scheduleProblem,
  } from "@/lib/models/automations/automations";
  import type { ExpressionValues } from "@/lib/models/automations/expressionValues";
  import {
    blockEventPayloadSchema,
    blockHasServerTrigger,
    blockTriggerDescriptor,
    blockTriggerKindsFor,
    defaultDslEventForBlockType,
    defaultTriggerEventForAttrs,
    exprValueDisplayName,
    findVariableByAttrs,
    type FlowGraph,
    isBlockTriggerEvent,
    isTypeCompatible,
    MAX_EVENTS,
    pluginDisplayName,
    pluginTriggerEntries,
    type SlotValue,
    triggerBlockTypeOf,
    type TriggerEvent,
    triggerEventsForParts,
    triggerKindByDslEvent,
    type TriggerNode,
    valuePartsOf,
    type ValueTriggerEventName,
  } from "@/lib/models/automations/flowGraph";
  import FlowRefText from "./FlowRefText.svelte";
  import WiredPortField from "./WiredPortField.svelte";
  import { resolveWiredTransformPorts } from "./transformFormHelpers";

  interface Props {
    node: TriggerNode;
    graph: FlowGraph;
    values: ExpressionValues;
    catalog?: PluginCatalog | null;
    hasPluginCall: boolean;
    isSharedBranch?: boolean;
    branchEventCount?: number;
    disabled?: boolean;
    problems?: readonly AutomationProblem[];
    describedby?: string;
    preview?: (
      trigger: ScheduleTrigger,
    ) => SchedulePreview | Promise<SchedulePreview>;
    onchange: (next: TriggerNode) => void;
    ondisconnect?: (edgeId: string) => void;
    onselectnode?: (nodeId: string) => void;
    onrequestvalue?: (portId: string, anchor?: HTMLElement) => void;
    onsplittrigger?: () => void;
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
    problems = [],
    describedby,
    preview,
    onchange,
    ondisconnect,
    onselectnode,
    onrequestvalue,
    onsplittrigger,
  }: Props = $props();

  const uid = $props.id();
  const valueLook = $derived({
    documents: pagePropertiesState.propertyDocumentOptions,
    users: pagePropertiesState.propertyUserOptions,
    referenceValues: referencesState.referenceValues,
    referenceAccess: referenceDisplayAccess,
  });

  const activeEvent = $derived(node.events[0] ?? null);
  const activeKind = $derived(activeEvent?.kind ?? null);
  const isUnconfiguredPluginTrigger = $derived(
    activeEvent?.kind === "plugin_trigger" &&
      (!activeEvent.pluginInstallationId || !activeEvent.triggerName),
  );
  const canChooseTriggerType = $derived(
    !activeEvent || isUnconfiguredPluginTrigger,
  );

  const availablePluginTriggers = $derived.by(
    (): Array<{
      pluginInstallationId: string;
      pluginName: string;
      trigger: PluginTrigger;
    }> => pluginTriggerEntries(catalog),
  );
  const showPluginTriggerButton = $derived(
    availablePluginTriggers.length > 0 || activeKind === "plugin_trigger",
  );
  const serverBlockVariables = $derived(
    values.variables.filter((v) =>
      blockHasServerTrigger(triggerBlockTypeOf(v.handle)),
    ),
  );
  const hasServerBlocksOnPage = $derived(serverBlockVariables.length > 0);
  const pickerVariables = $derived(
    hasPluginCall ? serverBlockVariables : values.variables,
  );
  const totalBranchEvents = $derived(branchEventCount ?? node.events.length);
  const branchAtLimit = $derived(totalBranchEvents >= MAX_EVENTS);
  const emptyAtLimit = $derived(!activeEvent && branchAtLimit);

  const SCHEDULE_PROBLEM_RE =
    /\b(cron|schedule|pattern|interval|every|time ?zone|date|time|weekday)\b/i;

  const hasScheduleProblem = $derived(
    problems.some(
      (p) => p.part === "trigger" || SCHEDULE_PROBLEM_RE.test(p.message),
    ),
  );

  let picker = $state<ValueTreePicker | null>(null);

  function setSingleEvent(event: TriggerEvent | null): void {
    onchange({ ...node, events: event ? [event] : [] });
  }

  function pickValueChangeEvent(key: string): void {
    const exprVal = values.values.find(
      (v) => v.node === "value" && v.key === key,
    );
    if (!exprVal) return;
    if (emptyAtLimit) return;
    const variable = values.variables.find((v) => v.key === key);
    const blockType = triggerBlockTypeOf(variable?.handle, exprVal.type);
    const defaultEvent: ValueTriggerEventName =
      defaultDslEventForBlockType(blockType, { serverOnly: hasPluginCall }) ??
      defaultTriggerEventForAttrs(exprVal.attrs, values);
    setSingleEvent({
      kind: "value_change",
      attrs: { ...exprVal.attrs },
      event: defaultEvent,
    });
  }

  function selectScheduleEvent(): void {
    if (disabled || emptyAtLimit) return;
    if (activeEvent?.kind === "schedule") return;
    setSingleEvent({ kind: "schedule", schedule: newScheduleBlock() });
  }
  function selectPluginTriggerEvent(): void {
    if (disabled || emptyAtLimit) return;
    if (activeEvent?.kind === "plugin_trigger") return;
    setSingleEvent({
      kind: "plugin_trigger",
      pluginInstallationId: "",
      triggerName: "",
    });
  }

  function patchEvent(next: TriggerEvent): void {
    setSingleEvent(next);
  }

  function eventDetails(
    event: Extract<TriggerEvent, { kind: "value_change" }>,
  ): {
    label: string;
    dslType: DslType;
    parts: ReturnType<typeof valuePartsOf>;
    isTable: boolean;
    isChecklist: boolean;
    blockType: string | null;
    tableBlock: string | null;
  } {
    const hit = findVariableByAttrs(event.attrs, values);
    const handle = hit?.variable?.handle;
    const dslType: DslType = handle ? handleType(handle) : { type: "any" };
    const isTable = handle?.kind === "list" && handle.source?.kind === "table";
    const isChecklist =
      handle?.kind === "list" && handle.source?.kind === "checklist";
    const blockType = triggerBlockTypeOf(handle, hit?.exprValue.type);
    const tableBlock = handle?.kind === "list" ? handle.block : null;
    const parts =
      event.column || event.field || event.keys?.length
        ? "single"
        : valuePartsOf(dslType);
    return {
      label: hit ? exprValueDisplayName(hit.exprValue) : "Missing value",
      dslType,
      parts,
      isTable,
      isChecklist,
      blockType,
      tableBlock,
    };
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
      This branch calls a plugin, so only scheduled triggers, poll deadlines,
      recurring task due triggers, or plugin triggers are allowed.
    </p>
  {/if}

  {#if !disabled && canChooseTriggerType}
    <div class="flow-field-row" role="group" aria-label="Trigger type">
      <button
        type="button"
        class="secondary small"
        aria-pressed={activeKind === "value_change" ? "true" : "false"}
        disabled={emptyAtLimit || (hasPluginCall && !hasServerBlocksOnPage)}
        onclick={() => {
          void picker?.show();
        }}
      >
        <Icon name="plus" size={12} /> Watch a value
      </button>
      <button
        type="button"
        class="secondary small"
        aria-pressed={activeKind === "schedule" ? "true" : "false"}
        disabled={emptyAtLimit}
        onclick={selectScheduleEvent}
      >
        <Icon name="clock" size={12} /> Add schedule
      </button>
      {#if showPluginTriggerButton}
        <button
          type="button"
          class="secondary small"
          aria-pressed={activeKind === "plugin_trigger" ? "true" : "false"}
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
    {#if event.kind === "value_change"}
      {@const info = eventDetails(event)}
      {@const blockDesc = blockTriggerDescriptor(info.blockType)}
      {@const validKinds: readonly ValueTriggerEventName[] = blockDesc
        ? blockTriggerKindsFor(info.blockType, { serverOnly: hasPluginCall }).map(
            (t) => t.dsl_event,
          )
        : triggerEventsForParts(info.parts)}
      {@const displayKinds: readonly ValueTriggerEventName[] = validKinds.includes(
        event.event,
      )
        ? validKinds
        : [event.event, ...validKinds]}
      {@const selectedEvent: ValueTriggerEventName = event.event}
      {@const selectedDescriptor = triggerKindByDslEvent(
        selectedEvent,
        info.blockType,
      )}
      {@const blockPayloadSchema = isBlockTriggerEvent(selectedEvent)
        ? blockEventPayloadSchema(selectedEvent, info.blockType)
        : null}
      {@const blockPayloadLines = blockPayloadSchema
        ? prettySchemaLines(
            blockPayloadSchema.payload,
            blockPayloadSchema.fields,
          )
        : []}
      {@const selectedHint = selectedDescriptor?.hint ?? null}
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
              void picker?.show();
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
            value={event.column ?? ""}
            options={[
              {
                value: "",
                label: "Whole table (rows added, removed, or changed)",
              },
              ...columns.map((col) => ({
                value: col.attrs.id,
                label: `Column: #${col.name}`,
              })),
            ]}
            onchange={(col) => {
              patchEvent({
                ...event,
                column: col || undefined,
                event: col ? "changed" : event.event,
              });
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
            value={event.field ?? ""}
            options={[
              { value: "", label: "Whole checklist" },
              { value: "checked", label: "Entry checked state" },
              { value: "label", label: "Entry label text" },
            ]}
            onchange={(field) => {
              patchEvent({
                ...event,
                field: field || undefined,
                event: field ? "changed" : event.event,
              });
            }}
          />
        </div>
      {/if}

      <div class="flow-field">
        <label for={`${uid}-trig-ev-0`}>When</label>
        <Select
          id={`${uid}-trig-ev-0`}
          ariaLabel="When"
          ariaDescribedby={selectedHint ? `${uid}-trig-ev-hint` : undefined}
          {disabled}
          value={selectedEvent}
          options={displayKinds.map((kind) => ({
            value: kind,
            label:
              triggerKindByDslEvent(kind, info.blockType)?.label ??
              (kind === "changed"
                ? "Changes"
                : kind === "added"
                  ? "Item / row added"
                  : kind === "removed"
                    ? "Item / row removed"
                    : kind),
          }))}
          onchange={(v) =>
            patchEvent({
              ...event,
              event: v as ValueTriggerEventName,
            })}
        />
        {#if selectedHint}
          <p id={`${uid}-trig-ev-hint`} class="muted small" style="margin: 0;">
            {selectedHint}
          </p>
        {/if}
      </div>

      {#if blockPayloadLines.length > 0}
        <div class="flow-field">
          <span class="flow-field-label">Event payload output</span>
          <SchemaBlock
            lines={blockPayloadLines}
            ariaLabel="Event payload output schema"
          />
          <p class="muted small" style="margin: 0;">
            Wire the <code>trigger</code> output into an
            <strong>Unpack Fields</strong> block to access individual fields.
          </p>
        </div>
      {/if}
    {:else if event.kind === "schedule"}
      {@const scheduleInvalid =
        scheduleProblem(event.schedule) !== null || hasScheduleProblem}
      <fieldset class="flow-fieldset" {disabled}>
        <legend class="visually-hidden">Schedule</legend>
        <ScheduleField
          schedule={event.schedule}
          index={0}
          invalid={scheduleInvalid}
          describedby={scheduleInvalid ? describedby : undefined}
          {preview}
          onchange={(schedule) => patchEvent({ kind: "schedule", schedule })}
        />
      </fieldset>
    {:else if event.kind === "plugin_trigger"}
      {@const currentValue =
        event.pluginInstallationId && event.triggerName
          ? `${event.pluginInstallationId}.${event.triggerName}`
          : ""}
      {@const matchedEntry = availablePluginTriggers.find(
        (entry) =>
          entry.pluginInstallationId === event.pluginInstallationId &&
          entry.trigger.name === event.triggerName,
      )}
      {@const pluginNameCounts = (catalog?.plugins ?? []).reduce(
        (map, plugin) => {
          map.set(plugin.name, (map.get(plugin.name) ?? 0) + 1);
          return map;
        },
        new Map<string, number>(),
      )}
      {@const triggerOptions = [
        { value: "", label: "Choose a plugin trigger" },
        ...availablePluginTriggers.map((entry) => {
          const pNames = entry.trigger.params.map((p) => p.name).join(", ");
          const ownerLabel =
            (pluginNameCounts.get(entry.pluginName) ?? 0) > 1
              ? `${entry.pluginName} (${entry.pluginInstallationId.slice(0, 8)})`
              : entry.pluginName;
          const sig = pNames
            ? `${ownerLabel}.${entry.trigger.name}(${pNames})`
            : `${ownerLabel}.${entry.trigger.name}`;
          return {
            value: `${entry.pluginInstallationId}.${entry.trigger.name}`,
            label: sig,
          };
        }),
      ]}
      {@const triggerParams = matchedEntry?.trigger.params ?? []}
      {@const payloadLines =
        matchedEntry && matchedEntry.trigger.payload.type !== "nothing"
          ? prettySchemaLines(
              matchedEntry.trigger.payload,
              matchedEntry.trigger.fields,
            )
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
              const dot = selected.indexOf(".");
              if (dot <= 0) return;
              const nextInstallationId = selected.slice(0, dot);
              const nextName = selected.slice(dot + 1);
              const nextEntry = availablePluginTriggers.find(
                (entry) =>
                  entry.pluginInstallationId === nextInstallationId &&
                  entry.trigger.name === nextName,
              );
              const nextParamCount = nextEntry?.trigger.params.length ?? 0;
              patchEvent({
                kind: "plugin_trigger",
                pluginInstallationId: nextInstallationId,
                triggerName: nextName,
                ...(nextParamCount > 0
                  ? {
                      args: Array.from(
                        { length: nextParamCount },
                        () =>
                          ({
                            kind: "empty" as const,
                          }) as SlotValue,
                      ),
                    }
                  : {}),
              });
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
        <p class="muted small" style="margin: 0;">
          {matchedEntry.trigger.about}
        </p>
      {:else if currentValue && !matchedEntry}
        <p class="muted small" style="margin: 0;">
          This plugin is not installed or is turned off (or background activity
          is not granted).
        </p>
      {/if}
      {#if triggerParams.length > 0}
        {#each triggerParams as param, paramIdx (param.name)}
          {@const wiredArg = resolveWiredTransformPorts(
            graph,
            node.id,
            `arg:${paramIdx}`,
            values,
            catalog,
          )}
          {@const allowMultipleArg = Boolean(
            param.type.type === "list" &&
              param.type.item &&
              param.type.item.type !== "any",
          )}
          <WiredPortField
            label={param.name}
            description={param.about}
            portLabel={param.name}
            wired={wiredArg}
            expectedType={param.type}
            multiple={allowMultipleArg}
            isItemIncompatible={(item) =>
              !isTypeCompatible(item.type, param.type)}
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
          <SchemaBlock
            lines={payloadLines}
            ariaLabel="Event payload output schema"
          />
          <p class="muted small" style="margin: 0;">
            Wire the <code>trigger</code> output into an
            <strong>Unpack Fields</strong> block to access individual fields.
          </p>
        </div>
      {/if}
    {:else}
      <p class="muted small" style="margin: 0;">
        Legacy trigger expression — replace this block with a Watch a value,
        Schedule, or Plugin trigger block.
      </p>
    {/if}
  {/if}

  {#if !disabled}
    {#if isSharedBranch && onsplittrigger}
      <div class="flow-field-row">
        <button type="button" class="secondary small" onclick={onsplittrigger}>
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
