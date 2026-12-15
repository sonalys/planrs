<script lang="ts">
  import type { PluginCatalog } from "@/lib/api/plugins";
  import { pagePropertiesState } from "@/lib/app/page/pageProperties.svelte";
  import { loadReferenceTarget } from "@/lib/app/page/references.svelte";
  import SchemaBlock, {
    prettySchemaLines,
  } from "@/lib/components/common/SchemaBlock.svelte";
  import Select from "@/lib/components/forms/Select.svelte";
  import ReferenceValuePicker from "@/lib/components/properties/ReferenceValuePicker.svelte";
  import type { ExpressionValues } from "@/lib/models/automations/expressionValues";
  import {
    type AppendNode,
    type CallNode,
    effectiveActionTarget,
    type FlowGraph,
    flowTypeLabel,
    isMultiArityListPort,
    isTypeCompatible,
    type NotifyNode,
    pluginDisplayName,
    type SetNode,
    targetExpectedType,
  } from "@/lib/models/automations/flowGraph";
  import type { DocumentId } from "@/lib/models/ids";
  import WiredPortField from "./WiredPortField.svelte";
  import {
    resolveWiredTransformPort,
    resolveWiredTransformPorts,
  } from "./transformFormHelpers";

  type ActionFlowNode = SetNode | AppendNode | CallNode | NotifyNode;

  interface Props {
    node: ActionFlowNode;
    graph: FlowGraph;
    values: ExpressionValues;
    catalog: PluginCatalog | null;
    disabled?: boolean;
    onchange: (next: ActionFlowNode) => void;
    ondisconnect?: (edgeId: string) => void;
    onselectnode?: (nodeId: string) => void;
    onrequestvalue?: (portId: string, anchor?: HTMLElement) => void;
  }

  let {
    node,
    graph,
    values,
    catalog,
    disabled = false,
    onchange,
    ondisconnect,
    onselectnode,
    onrequestvalue,
  }: Props = $props();

  const uid = $props.id();

  const commandPlugins = $derived(
    (catalog?.plugins ?? [])
      .map((p) => ({
        ...p,
        commands: p.functions.filter((f) => f.kind === "command"),
      }))
      .filter((p) => p.commands.length > 0),
  );

  const commandPluginNameCounts = $derived.by(() => {
    const counts = new Map<string, number>();
    for (const plugin of commandPlugins) {
      counts.set(plugin.name, (counts.get(plugin.name) ?? 0) + 1);
    }
    return counts;
  });

  function selectPlugin(callNode: CallNode, installationId: string): void {
    const plugin = commandPlugins.find((p) => p.id === installationId);
    const fn =
      plugin && plugin.commands.length === 1 ? plugin.commands[0] : undefined;
    onchange({
      ...callNode,
      pluginInstallationId: installationId,
      functionName: fn?.name ?? "",
      args: (fn?.params ?? []).map(() => ({ kind: "empty" as const })),
      rawXml: undefined,
    });
  }

  function selectPluginFunction(callNode: CallNode, fnName: string): void {
    const plugin = commandPlugins.find(
      (p) => p.id === callNode.pluginInstallationId,
    );
    const fn = plugin?.commands.find((f) => f.name === fnName);
    onchange({
      ...callNode,
      functionName: fnName,
      args: (fn?.params ?? []).map(() => ({ kind: "empty" as const })),
      rawXml: undefined,
    });
  }
  function inlineTextValue(slot: NotifyNode["title"]): string {
    return slot.kind === "literal" &&
      slot.valueType === "string" &&
      typeof slot.value === "string"
      ? slot.value
      : "";
  }

  function updateNotifyText(
    notifyNode: NotifyNode,
    field: "title" | "body" | "actionLabel",
    text: string,
  ): void {
    onchange({
      ...notifyNode,
      [field]:
        text === ""
          ? { kind: "empty" as const }
          : {
              kind: "literal" as const,
              valueType: "string" as const,
              value: text,
            },
    });
  }
</script>

{#if node.kind === "set"}
  {@const effTarget = effectiveActionTarget(graph, node, values)}
  {@const expected = targetExpectedType(effTarget, "set", values)}
  {@const wiredTarget = resolveWiredTransformPort(
    graph,
    node.id,
    "target",
    values,
    catalog,
  )}
  {@const wiredValue = resolveWiredTransformPorts(
    graph,
    node.id,
    "value",
    values,
    catalog,
  )}
  {@const allowMultipleValue = isMultiArityListPort(
    node,
    "value",
    graph,
    values,
    catalog,
  )}
  <div class="flow-inspector-section">
    <WiredPortField
      label="Target"
      wired={wiredTarget}
      expectedType={expected}
      {disabled}
      buttonLabel="Connect target"
      {onselectnode}
      {ondisconnect}
      onconnect={onrequestvalue
        ? (anchor) => onrequestvalue("target", anchor)
        : undefined}
    />

    <WiredPortField
      label="Value"
      wired={wiredValue}
      expectedType={expected}
      multiple={allowMultipleValue}
      isItemIncompatible={(item) =>
        item.type.type !== "nothing" && !isTypeCompatible(item.type, expected)}
      {disabled}
      buttonLabel="Connect or create value"
      {onselectnode}
      {ondisconnect}
      onconnect={onrequestvalue
        ? (anchor) => onrequestvalue("value", anchor)
        : undefined}
    />
  </div>
{:else if node.kind === "append"}
  {@const effTarget = effectiveActionTarget(graph, node, values)}
  {@const expected = targetExpectedType(effTarget, "append", values)}
  {@const wiredTarget = resolveWiredTransformPort(
    graph,
    node.id,
    "target",
    values,
    catalog,
  )}
  {@const wiredValue = resolveWiredTransformPorts(
    graph,
    node.id,
    "value",
    values,
    catalog,
  )}
  {@const allowMultipleValue = isMultiArityListPort(
    node,
    "value",
    graph,
    values,
    catalog,
  )}
  <div class="flow-inspector-section">
    <WiredPortField
      label="List"
      wired={wiredTarget}
      expectedType={expected
        ? { type: "list", item: expected }
        : { type: "list" }}
      {disabled}
      buttonLabel="Connect list or checklist"
      {onselectnode}
      {ondisconnect}
      onconnect={onrequestvalue
        ? (anchor) => onrequestvalue("target", anchor)
        : undefined}
    />

    <WiredPortField
      label="Item"
      wired={wiredValue}
      expectedType={expected}
      multiple={allowMultipleValue}
      isItemIncompatible={(item) => !isTypeCompatible(item.type, expected)}
      {disabled}
      buttonLabel="Connect or create item"
      {onselectnode}
      {ondisconnect}
      onconnect={onrequestvalue
        ? (anchor) => onrequestvalue("value", anchor)
        : undefined}
    />
  </div>
{:else if node.kind === "notify"}
  {@const wiredTitle = resolveWiredTransformPort(
    graph,
    node.id,
    "title",
    values,
    catalog,
  )}
  {@const wiredBody = resolveWiredTransformPort(
    graph,
    node.id,
    "body",
    values,
    catalog,
  )}
  {@const wiredRecipients = resolveWiredTransformPorts(
    graph,
    node.id,
    "recipient",
    values,
    catalog,
  )}
  {@const wiredActionLabel = resolveWiredTransformPort(
    graph,
    node.id,
    "action_label",
    values,
    catalog,
  )}
  {@const wiredLink = resolveWiredTransformPort(
    graph,
    node.id,
    "link",
    values,
    catalog,
  )}
  <div class="flow-inspector-section">
    <WiredPortField
      label="Title"
      wired={wiredTitle}
      expectedType={{ type: "string" }}
      {disabled}
      buttonLabel="Connect title value"
      {onselectnode}
      {ondisconnect}
      onconnect={onrequestvalue
        ? (anchor) => onrequestvalue("title", anchor)
        : undefined}
    />
    {#if !wiredTitle}
      <div class="flow-field">
        <label for={`${uid}-notify-title`}>Title text</label>
        <input
          id={`${uid}-notify-title`}
          type="text"
          maxlength="200"
          placeholder="e.g. Budget limit reached"
          {disabled}
          value={inlineTextValue(node.title)}
          oninput={(e) =>
            updateNotifyText(node, "title", e.currentTarget.value)}
        />
      </div>
    {/if}

    <WiredPortField
      label="Message (optional)"
      wired={wiredBody}
      expectedType={{ type: "string" }}
      {disabled}
      buttonLabel="Connect message value"
      {onselectnode}
      {ondisconnect}
      onconnect={onrequestvalue
        ? (anchor) => onrequestvalue("body", anchor)
        : undefined}
    />
    {#if !wiredBody}
      <div class="flow-field">
        <label for={`${uid}-notify-body`}>Message text</label>
        <textarea
          id={`${uid}-notify-body`}
          rows="2"
          maxlength="1000"
          placeholder="Optional details shown on the notification card"
          {disabled}
          value={inlineTextValue(node.body)}
          oninput={(e) => updateNotifyText(node, "body", e.currentTarget.value)}
        ></textarea>
      </div>
    {/if}

    <WiredPortField
      label="Recipients (optional)"
      description="Leave empty to notify yourself (offline) or the page owner/viewers (server). Connect one or more users or user lists."
      wired={wiredRecipients}
      expectedType={{ type: "list", item: { type: "user" } }}
      multiple={true}
      isItemIncompatible={(item) =>
        !isTypeCompatible(item.type, {
          type: "list",
          item: { type: "user" },
        })}
      {disabled}
      buttonLabel="Connect recipients"
      addAnotherLabel="Add recipient"
      {onselectnode}
      {ondisconnect}
      onconnect={onrequestvalue
        ? (anchor) => onrequestvalue("recipient", anchor)
        : undefined}
    />

    <WiredPortField
      label="Call to action (optional)"
      description="Shown as an action badge on the notification card."
      wired={wiredActionLabel}
      expectedType={{ type: "string" }}
      {disabled}
      buttonLabel="Connect action label"
      {onselectnode}
      {ondisconnect}
      onconnect={onrequestvalue
        ? (anchor) => onrequestvalue("action_label", anchor)
        : undefined}
    />
    {#if !wiredActionLabel}
      <div class="flow-field">
        <label for={`${uid}-notify-cta`}>Call to action text</label>
        <input
          id={`${uid}-notify-cta`}
          type="text"
          maxlength="80"
          placeholder="e.g. Open task, Review budget"
          {disabled}
          value={inlineTextValue(node.actionLabel)}
          oninput={(e) =>
            updateNotifyText(node, "actionLabel", e.currentTarget.value)}
        />
      </div>
    {/if}

    <WiredPortField
      label="Link to (optional)"
      description="Leave empty to jump to this page. Pick a page, section, or property, or connect a page reference value."
      wired={wiredLink}
      expectedType={{ type: "reference" }}
      isItemIncompatible={(item) =>
        item.type.type !== "nothing" &&
        !isTypeCompatible(item.type, { type: "reference" })}
      {disabled}
      buttonLabel="Connect page reference"
      {onselectnode}
      {ondisconnect}
      onconnect={onrequestvalue
        ? (anchor) => onrequestvalue("link", anchor)
        : undefined}
    />
    {#if !wiredLink}
      <div class="flow-field">
        <span class="flow-field-label">Reference target</span>
        <ReferenceValuePicker
          value={node.linkTarget ?? null}
          documents={pagePropertiesState.propertyDocumentOptions}
          loadReferenceTarget={(id) => loadReferenceTarget(id as DocumentId)}
          readOnly={disabled}
          ariaLabel="Notification link target"
          onchange={(next) =>
            onchange({
              ...node,
              linkTarget: next,
            })}
        />
      </div>
    {/if}
  </div>
{:else}
  {@const activePlugin = commandPlugins.find(
    (p) => p.id === node.pluginInstallationId,
  )}
  {@const activeFn = activePlugin?.commands.find(
    (f) => f.name === node.functionName,
  )}
  {@const missingPlugin = Boolean(node.pluginInstallationId && !activePlugin)}
  {@const isConfiguredCall = Boolean(
    node.pluginInstallationId && node.functionName,
  )}
  {@const returnSchemaLines =
    activeFn && activeFn.returns.type === "record"
      ? prettySchemaLines(activeFn.returns, activeFn.fields)
      : []}
  <div class="flow-inspector-section">
    {#if node.rawXml !== undefined}
      <p class="muted small" style="margin: 0;">
        Legacy call expression — replace this block with a Plugin Call block
        from the toolbar.
      </p>
    {:else if isConfiguredCall}
      <div class="flow-field">
        <span class="flow-field-label">Plugin command</span>
        <div class="flow-wired-pill-row">
          <span class="flow-ref-summary">
            {activePlugin
              ? `${activePlugin.name}.${node.functionName}`
              : `${pluginDisplayName(node.pluginInstallationId, catalog)}.${node.functionName} (unavailable)`}
          </span>
        </div>
        {#if missingPlugin}
          <p class="muted small" style="margin: 0;">
            This plugin is not installed or is turned off.
          </p>
        {:else if activeFn?.about}
          <span class="muted small">{activeFn.about}</span>
        {/if}
      </div>
    {:else if commandPlugins.length === 0}
      <p class="muted small" style="margin: 0;">
        No installed plugins offer commands yet.
      </p>
    {:else}
      <div class="flow-field">
        <label for={`${uid}-call-plugin`}>Plugin</label>
        <Select
          id={`${uid}-call-plugin`}
          ariaLabel="Plugin"
          {disabled}
          value={node.pluginInstallationId}
          options={[
            { value: "", label: "Choose a plugin" },
            ...commandPlugins.map((plugin) => ({
              value: plugin.id,
              label:
                (commandPluginNameCounts.get(plugin.name) ?? 0) > 1
                  ? `${plugin.name} (${plugin.id.slice(0, 8)})`
                  : plugin.name,
            })),
          ]}
          onchange={(v) => selectPlugin(node, v)}
        />
      </div>

      {#if activePlugin}
        <div class="flow-field">
          <label for={`${uid}-call-fn`}>Command</label>
          <Select
            id={`${uid}-call-fn`}
            ariaLabel="Command"
            {disabled}
            value={node.functionName}
            options={[
              ...(activePlugin.commands.length > 1
                ? [{ value: "", label: "Choose a command" }]
                : []),
              ...activePlugin.commands.map((fn) => ({
                value: fn.name,
                label: fn.about ? `${fn.name} — ${fn.about}` : fn.name,
              })),
            ]}
            onchange={(v) => selectPluginFunction(node, v)}
          />
          {#if activeFn?.about}
            <span class="muted small">{activeFn.about}</span>
          {/if}
        </div>
      {/if}
    {/if}

    {#if activeFn && node.rawXml === undefined}
      {#each activeFn.params as param, idx (param.name)}
        {@const wiredArg = resolveWiredTransformPorts(
          graph,
          node.id,
          `arg:${idx}`,
          values,
          catalog,
        )}
        {@const allowMultipleArg = isMultiArityListPort(
          node,
          `arg:${idx}`,
          graph,
          values,
          catalog,
        )}
        <WiredPortField
          label={param.name}
          description={param.about}
          portLabel={param.name}
          wired={wiredArg}
          expectedType={param.type}
          multiple={allowMultipleArg}
          isItemIncompatible={(item) => !isTypeCompatible(item.type, param.type)}
          {disabled}
          {onselectnode}
          {ondisconnect}
          onconnect={onrequestvalue
            ? (anchor) => onrequestvalue(`arg:${idx}`, anchor)
            : undefined}
        />
      {/each}

      {#if returnSchemaLines.length > 0}
        <div class="flow-field">
          <span class="flow-field-label">Result output</span>
          <SchemaBlock
            lines={returnSchemaLines}
            ariaLabel="Command result schema"
          />
        </div>
      {/if}
    {/if}

    <div class="flow-field">
      <label for={`${uid}-call-as`}>Save result as (optional)</label>
      <input
        id={`${uid}-call-as`}
        type="text"
        maxlength="64"
        autocomplete="off"
        spellcheck="false"
        placeholder="e.g. posted"
        {disabled}
        value={node.as}
        oninput={(e) => onchange({ ...node, as: e.currentTarget.value })}
      />
      {#if activeFn && activeFn.returns.type !== "nothing"}
        <span class="muted small">
          Returns {flowTypeLabel(activeFn.returns)} — later steps can wire this result
          by name.
        </span>
      {/if}
    </div>
  </div>
{/if}
