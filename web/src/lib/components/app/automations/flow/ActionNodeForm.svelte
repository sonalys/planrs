<!--
  @component
  Action Node Inspector forms for `set`, `append`, `for_each`, and `call`
  (DR-0077, FR-AUTO-229, FR-AUTO-230, FR-AUTO-238, FR-AUTO-198):
  - Set Value: strictly wired `Target` and `Value` inputs from left blocks
    (lossless fallback only for pre-existing conditional expressions).
  - Add to List (`append`): strictly wired `List` (list property, list cell, or
    own-page checklist) and `Item` inputs from left blocks.
  - For-Each (`for_each`): wired list/table/checklist input + item name + read-only indicator.
  - Plugin Call (`call`): catalog plugin + command picker, auto-generated typed
    param slots from `PluginParam`, `Save result as` identifier, and Expression
    fallback.
-->
<script lang="ts">
  import type { PluginCatalog } from '@/lib/api/plugins'
  import { authState } from '@/lib/app/core/auth.svelte'
  import { pagePropertiesState } from '@/lib/app/page/pageProperties.svelte'
  import ExpressionDocumentField from '@/lib/components/app/automations/ExpressionDocumentField.svelte'
  import { type ExpressionValues, valueNames } from '@/lib/models/automations/expressionValues'
  import Icon from '@/lib/components/common/Icon.svelte'
  import Select from '@/lib/components/forms/Select.svelte'
  import type { DslType } from '@/lib/models/automations/automations'
  import { compileFlowWithMap, compileSlotToXml } from '@/lib/models/automations/flowCompile'
  import {
    type AppendNode,
    type CallNode,
    compactTypeLabel,
    type DataPill,
    edgeSourceSlot,
    effectiveActionTarget,
    effectivePortSlot,
    type FlowGraph,
    type ForEachNode,
    flowTypeLabel,
    incomingDataEdge,
    isLoopReadOnly,
    isTypeCompatible,
    mapListDefaultLabel,
    resolvePortOutputType,
    resolveSlotValueType,
    type SetNode,
    slotShortSummary,
    targetDisplayName,
    targetExpectedType,
    transformDefaultLabel,
    valueSourceDisplayLabel,
  } from '@/lib/models/automations/flowGraph'
  import ConditionGroupForm from './ConditionGroupForm.svelte'
  import FlowRefText from './FlowRefText.svelte'
  import SlotValueField, { type FlowExpressionContext } from './SlotValueField.svelte'

  type ActionFlowNode = SetNode | AppendNode | ForEachNode | CallNode

  interface Props {
    node: ActionFlowNode
    graph: FlowGraph
    values: ExpressionValues
    pills?: readonly DataPill[]
    catalog: PluginCatalog | null
    exprContext: FlowExpressionContext
    disabled?: boolean
    onchange: (next: ActionFlowNode) => void
    ondisconnect?: (edgeId: string) => void
    onselectnode?: (nodeId: string) => void
    onrequestvalue?: (portId: string, anchor?: HTMLElement) => void
  }

  let {
    node,
    graph,
    values,
    pills = [],
    catalog,
    exprContext,
    disabled = false,
    onchange,
    ondisconnect,
    onselectnode,
    onrequestvalue,
  }: Props = $props()

  const uid = $props.id()
  const names = $derived(valueNames(values))

  const parentLoop = $derived(
    node.parentLoopId && graph.nodes[node.parentLoopId]?.kind === 'for_each'
      ? (graph.nodes[node.parentLoopId] as ForEachNode)
      : null,
  )
  const loopReadOnly = $derived(
    node.parentLoopId ? isLoopReadOnly(graph, node.parentLoopId) : false,
  )

  function wiredPort(portId: string): {
    edgeId: string
    fromNodeId: string
    label: string
    type: DslType
  } | null {
    const edge = incomingDataEdge(graph, node.id, portId)
    if (!edge) return null
    const fromNode = graph.nodes[edge.fromNodeId]
    if (!fromNode) return null
    const slot = edgeSourceSlot(graph, edge)
    const outType =
      resolvePortOutputType(fromNode, edge.fromPortId, graph, values, catalog) ??
      (slot ? resolveSlotValueType(slot, graph, values, catalog) : { type: 'any' as const })
    let label: string
    if (fromNode.kind === 'value_source') {
      label = valueSourceDisplayLabel(fromNode, values, graph)
    } else if (fromNode.kind === 'transform') {
      label = fromNode.label?.trim() || transformDefaultLabel(fromNode, values, graph)
    } else if (fromNode.kind === 'map_list') {
      label = mapListDefaultLabel(fromNode, values, graph)
    } else if (fromNode.kind === 'call') {
      label = fromNode.as.trim() || `${fromNode.pluginAlias}.${fromNode.functionName}`
    } else if (slot) {
      label = slotShortSummary(slot, values, graph)
    } else {
      label = edge.fromNodeId
    }
    return {
      edgeId: edge.id,
      fromNodeId: edge.fromNodeId,
      label,
      type: outType,
    }
  }

  function seedCallXml(callNode: CallNode): string {
    if (!callNode.pluginAlias || !callNode.functionName) return ''
    const compiled = compileFlowWithMap(graph, values, catalog)
    for (let r = 0; r < compiled.ruleNodeMap.length; r += 1) {
      const idx = compiled.ruleNodeMap[r].actionIds.indexOf(callNode.id)
      if (idx >= 0) {
        const act = compiled.draft.rules[r]?.actions[idx]
        if (act?.kind === 'call' && act.value) return act.value
      }
    }
    const renderedArgs = callNode.args.map((arg, i) => {
      const slot = effectivePortSlot(graph, callNode.id, `arg:${i}`, arg)
      const xml = compileSlotToXml(slot, graph, catalog, values)
      const m = /^<expression\s+v="1">([\s\S]*)<\/expression>$/.exec(xml.trim())
      return m ? m[1] : ''
    })
    if (renderedArgs.some((a) => a === '')) {
      return `<expression v="1">${callNode.pluginAlias}.${callNode.functionName}()</expression>`
    }
    return `<expression v="1">${callNode.pluginAlias}.${callNode.functionName}(${renderedArgs.join(', ')})</expression>`
  }

  const commandPlugins = $derived(
    (catalog?.plugins ?? [])
      .map((p) => ({
        ...p,
        commands: p.functions.filter((f) => f.kind === 'command'),
      }))
      .filter((p) => p.commands.length > 0),
  )

  function simplifyConditionalValue(targetNode: SetNode | AppendNode): void {
    if (disabled || targetNode.value.kind !== 'conditional') return
    onchange({ ...targetNode, value: { kind: 'empty' } })
  }

  function selectPlugin(callNode: CallNode, alias: string): void {
    const plugin = commandPlugins.find((p) => p.alias === alias)
    const fn = plugin?.commands[0]
    onchange({
      ...callNode,
      pluginAlias: alias,
      functionName: fn?.name ?? '',
      args: (fn?.params ?? []).map(() => ({ kind: 'empty' as const })),
      rawXml: undefined,
    })
  }

  function selectPluginFunction(callNode: CallNode, fnName: string): void {
    const plugin = commandPlugins.find((p) => p.alias === callNode.pluginAlias)
    const fn = plugin?.commands.find((f) => f.name === fnName)
    onchange({
      ...callNode,
      functionName: fnName,
      args: (fn?.params ?? []).map(() => ({ kind: 'empty' as const })),
      rawXml: undefined,
    })
  }
</script>

{#if node.kind === 'set'}
  {@const effTarget = effectiveActionTarget(graph, node, values)}
  {@const expected = targetExpectedType(effTarget, 'set', values)}
  {@const wiredTarget = wiredPort('target')}
  {@const wiredValue = wiredPort('value')}
  <div class="flow-inspector-section">
    {#if parentLoop && loopReadOnly}
      <p class="muted small" style="margin: 0;">
        <Icon name="lock" size={12} /> Loop items from <code>removed(…)</code> are read-only.
      </p>
    {/if}

    <div class="flow-field">
      <div class="flow-inspector-section-head">
        <span class="flow-field-label">Target</span>
        {#if !wiredTarget && expected && expected.type !== 'any'}
          <span class="flow-type-badge" title={flowTypeLabel(expected)}>{compactTypeLabel(expected)}</span>
        {/if}
      </div>

      {#if wiredTarget}
        <div class="flow-wired-pill-row">
          <button
            type="button"
            class="flow-wire-target-btn"
            onclick={() => onselectnode?.(wiredTarget.fromNodeId)}
          >
            <FlowRefText text={wiredTarget.label} />
            {#if wiredTarget.type.type !== 'any'}
              <span class="flow-type-badge" title={flowTypeLabel(wiredTarget.type)}>
                {compactTypeLabel(wiredTarget.type)}
              </span>
            {/if}
          </button>
          {#if !disabled && ondisconnect}
            <button
              type="button"
              class="flow-node-action-btn danger"
              aria-label={`Disconnect ${wiredTarget.label} from Target`}
              title="Disconnect"
              onclick={() => ondisconnect(wiredTarget.edgeId)}
            >
              <Icon name="close" size={13} />
            </button>
          {/if}
        </div>
      {:else if node.target}
        <div class="flow-wired-pill-row">
          <div class="flow-ref-summary">
            <FlowRefText text={targetDisplayName(node.target, values, parentLoop?.item ?? 'item')} />
          </div>
          {#if !disabled}
            <div class="flow-field-row">
              {#if onrequestvalue}
                <button
                  type="button"
                  class="secondary small"
                  onclick={(event) => onrequestvalue('target', event.currentTarget)}
                >
                  Wire
                </button>
              {/if}
              <button
                type="button"
                class="flow-node-action-btn danger"
                aria-label="Clear target"
                title="Clear"
                onclick={() => onchange({ ...node, target: null })}
              >
                <Icon name="close" size={13} />
              </button>
            </div>
          {/if}
        </div>
      {:else if !disabled && onrequestvalue}
        <div>
          <button
            type="button"
            class="secondary small"
            onclick={(event) => onrequestvalue('target', event.currentTarget)}
          >
            <Icon name="plus" size={12} /> Connect target
          </button>
        </div>
      {/if}
    </div>

    <div class="flow-field">
      <div class="flow-inspector-section-head">
        <span class="flow-field-label">Value</span>
        {#if node.value.kind === 'conditional'}
          <button
            type="button"
            class="secondary small"
            {disabled}
            onclick={() => simplifyConditionalValue(node)}
          >
            Clear conditional
          </button>
        {:else if !wiredValue && expected && expected.type !== 'any'}
          <span class="flow-type-badge" title={flowTypeLabel(expected)}>{compactTypeLabel(expected)}</span>
        {/if}
      </div>

      {#if node.value.kind === 'conditional'}
        {@const cond = node.value}
        <ConditionGroupForm
          group={cond.condition}
          {graph}
          {values}
          {pills}
          {catalog}
          {exprContext}
          {disabled}
          heading="If condition"
          onchange={(condition) => onchange({ ...node, value: { ...cond, condition } })}
        />
        <SlotValueField
          value={cond.whenTrue}
          label="Then value"
          expectedType={expected}
          {values}
          {graph}
          {pills}
          {exprContext}
          {disabled}
          allowTemplate={expected?.type === 'string' || !expected || expected.type === 'any'}
          allowClear={true}
          onchange={(whenTrue) => onchange({ ...node, value: { ...cond, whenTrue } })}
        />
        <SlotValueField
          value={cond.whenFalse}
          label="Else value"
          expectedType={expected}
          {values}
          {graph}
          {pills}
          {exprContext}
          {disabled}
          allowTemplate={expected?.type === 'string' || !expected || expected.type === 'any'}
          allowClear={true}
          onchange={(whenFalse) => onchange({ ...node, value: { ...cond, whenFalse } })}
        />
      {:else if wiredValue}
        {@const compat =
          wiredValue.type.type === 'nothing' || isTypeCompatible(wiredValue.type, expected)}
        <div class="flow-wired-pill-row" class:incompatible={!compat}>
          <button
            type="button"
            class="flow-wire-target-btn"
            title={!compat && expected
              ? `Type mismatch: ${wiredValue.label} is ${flowTypeLabel(wiredValue.type)}, expected ${flowTypeLabel(expected)}`
              : 'Select connected value block to edit'}
            onclick={() => onselectnode?.(wiredValue.fromNodeId)}
          >
            <FlowRefText text={wiredValue.label} />
            {#if wiredValue.type.type !== 'any'}
              <span class="flow-type-badge" title={flowTypeLabel(wiredValue.type)}>
                {compactTypeLabel(wiredValue.type)}
              </span>
            {/if}
          </button>
          {#if !disabled && ondisconnect}
            <button
              type="button"
              class="flow-node-action-btn danger"
              aria-label={`Disconnect ${wiredValue.label} from Value`}
              title="Disconnect"
              onclick={() => ondisconnect(wiredValue.edgeId)}
            >
              <Icon name="close" size={13} />
            </button>
          {/if}
        </div>
      {:else if !disabled && onrequestvalue}
        <div>
          <button
            type="button"
            class="secondary small"
            onclick={(event) => onrequestvalue('value', event.currentTarget)}
          >
            <Icon name="plus" size={12} /> Connect or create value
          </button>
        </div>
      {/if}
    </div>
  </div>
{:else if node.kind === 'append'}
  {@const effTarget = effectiveActionTarget(graph, node, values)}
  {@const expected = targetExpectedType(effTarget, 'append', values)}
  {@const wiredTarget = wiredPort('target')}
  {@const wiredValue = wiredPort('value')}
  <div class="flow-inspector-section">
    {#if parentLoop && loopReadOnly}
      <p class="muted small" style="margin: 0;">
        <Icon name="lock" size={12} /> Loop items from <code>removed(…)</code> are read-only.
      </p>
    {/if}

    <div class="flow-field">
      <div class="flow-inspector-section-head">
        <span class="flow-field-label">List</span>
        {#if !wiredTarget && expected && expected.type !== 'any'}
          <span class="flow-type-badge" title={flowTypeLabel(expected)}>
            item: {compactTypeLabel(expected)}
          </span>
        {/if}
      </div>

      {#if wiredTarget}
        <div class="flow-wired-pill-row">
          <button
            type="button"
            class="flow-wire-target-btn"
            onclick={() => onselectnode?.(wiredTarget.fromNodeId)}
          >
            <FlowRefText text={wiredTarget.label} />
            {#if wiredTarget.type.type !== 'any'}
              <span class="flow-type-badge" title={flowTypeLabel(wiredTarget.type)}>
                {compactTypeLabel(wiredTarget.type)}
              </span>
            {/if}
          </button>
          {#if !disabled && ondisconnect}
            <button
              type="button"
              class="flow-node-action-btn danger"
              aria-label={`Disconnect ${wiredTarget.label} from List`}
              title="Disconnect"
              onclick={() => ondisconnect(wiredTarget.edgeId)}
            >
              <Icon name="close" size={13} />
            </button>
          {/if}
        </div>
      {:else if node.target}
        <div class="flow-wired-pill-row">
          <div class="flow-ref-summary">
            <FlowRefText text={targetDisplayName(node.target, values, parentLoop?.item ?? 'item')} />
          </div>
          {#if !disabled}
            <div class="flow-field-row">
              {#if onrequestvalue}
                <button
                  type="button"
                  class="secondary small"
                  onclick={(event) => onrequestvalue('target', event.currentTarget)}
                >
                  Wire
                </button>
              {/if}
              <button
                type="button"
                class="flow-node-action-btn danger"
                aria-label="Clear list"
                title="Clear"
                onclick={() => onchange({ ...node, target: null })}
              >
                <Icon name="close" size={13} />
              </button>
            </div>
          {/if}
        </div>
      {:else if !disabled && onrequestvalue}
        <div>
          <button
            type="button"
            class="secondary small"
            onclick={(event) => onrequestvalue('target', event.currentTarget)}
          >
            <Icon name="plus" size={12} /> Connect list or checklist
          </button>
        </div>
      {/if}
    </div>

    <div class="flow-field">
      <div class="flow-inspector-section-head">
        <span class="flow-field-label">Item</span>
        {#if node.value.kind === 'conditional'}
          <button
            type="button"
            class="secondary small"
            {disabled}
            onclick={() => simplifyConditionalValue(node)}
          >
            Clear conditional
          </button>
        {:else if !wiredValue && expected && expected.type !== 'any'}
          <span class="flow-type-badge" title={flowTypeLabel(expected)}>{compactTypeLabel(expected)}</span>
        {/if}
      </div>

      {#if node.value.kind === 'conditional'}
        {@const cond = node.value}
        <ConditionGroupForm
          group={cond.condition}
          {graph}
          {values}
          {pills}
          {catalog}
          {exprContext}
          {disabled}
          heading="If condition"
          onchange={(condition) => onchange({ ...node, value: { ...cond, condition } })}
        />
        <SlotValueField
          value={cond.whenTrue}
          label="Then item"
          expectedType={expected}
          {values}
          {graph}
          {pills}
          {exprContext}
          {disabled}
          allowTemplate={expected?.type === 'string' || !expected || expected.type === 'any'}
          onchange={(whenTrue) => onchange({ ...node, value: { ...cond, whenTrue } })}
        />
        <SlotValueField
          value={cond.whenFalse}
          label="Else item"
          expectedType={expected}
          {values}
          {graph}
          {pills}
          {exprContext}
          {disabled}
          allowTemplate={expected?.type === 'string' || !expected || expected.type === 'any'}
          onchange={(whenFalse) => onchange({ ...node, value: { ...cond, whenFalse } })}
        />
      {:else if wiredValue}
        {@const compat = isTypeCompatible(wiredValue.type, expected)}
        <div class="flow-wired-pill-row" class:incompatible={!compat}>
          <button
            type="button"
            class="flow-wire-target-btn"
            title={!compat && expected
              ? `Type mismatch: ${wiredValue.label} is ${flowTypeLabel(wiredValue.type)}, expected ${flowTypeLabel(expected)}`
              : 'Select connected item block to edit'}
            onclick={() => onselectnode?.(wiredValue.fromNodeId)}
          >
            <FlowRefText text={wiredValue.label} />
            {#if wiredValue.type.type !== 'any'}
              <span class="flow-type-badge" title={flowTypeLabel(wiredValue.type)}>
                {compactTypeLabel(wiredValue.type)}
              </span>
            {/if}
          </button>
          {#if !disabled && ondisconnect}
            <button
              type="button"
              class="flow-node-action-btn danger"
              aria-label={`Disconnect ${wiredValue.label} from Item`}
              title="Disconnect"
              onclick={() => ondisconnect(wiredValue.edgeId)}
            >
              <Icon name="close" size={13} />
            </button>
          {/if}
        </div>
      {:else if !disabled && onrequestvalue}
        <div>
          <button
            type="button"
            class="secondary small"
            onclick={(event) => onrequestvalue('value', event.currentTarget)}
          >
            <Icon name="plus" size={12} /> Connect or create item
          </button>
        </div>
      {/if}
    </div>
  </div>
{:else if node.kind === 'for_each'}
  {@const readOnly = isLoopReadOnly(graph, node.id)}
  {@const wiredList = wiredPort('list')}
  <div class="flow-inspector-section">
    {#if wiredList}
      <div class="flow-field">
        <span class="flow-field-label">List</span>
        <div class="flow-wired-pill-row">
          <button
            type="button"
            class="flow-wire-target-btn"
            onclick={() => onselectnode?.(wiredList.fromNodeId)}
          >
            <FlowRefText text={wiredList.label} />
            {#if wiredList.type.type !== 'any'}
              <span class="flow-type-badge" title={flowTypeLabel(wiredList.type)}>
                {compactTypeLabel(wiredList.type)}
              </span>
            {/if}
          </button>
          {#if !disabled && ondisconnect}
            <button
              type="button"
              class="flow-node-action-btn danger"
              aria-label={`Disconnect ${wiredList.label} from List`}
              title="Disconnect"
              onclick={() => ondisconnect(wiredList.edgeId)}
            >
              <Icon name="close" size={13} />
            </button>
          {/if}
        </div>
      </div>
    {:else if node.list.kind !== 'empty'}
      <SlotValueField
        value={node.list}
        label="List"
        expectedType={{ type: 'list', item: { type: 'record', fields: {} } }}
        {values}
        {graph}
        {pills}
        {exprContext}
        {disabled}
        onconnectvalue={onrequestvalue ? (anchor) => onrequestvalue('list', anchor) : undefined}
        onchange={(list) => onchange({ ...node, list })}
      />
    {:else}
      <div class="flow-field">
        <span class="flow-field-label">List</span>
        {#if !disabled && onrequestvalue}
          <div>
            <button
              type="button"
              class="secondary small"
              onclick={(event) => onrequestvalue('list', event.currentTarget)}
            >
              <Icon name="plus" size={12} /> Connect a value
            </button>
          </div>
        {/if}
      </div>
    {/if}

    <div class="flow-field">
      <label for={`${uid}-loop-item`}>Item variable name</label>
      <input
        id={`${uid}-loop-item`}
        type="text"
        maxlength="64"
        autocomplete="off"
        spellcheck="false"
        {disabled}
        value={node.item}
        oninput={(e) => onchange({ ...node, item: e.currentTarget.value })}
      />
    </div>

    {#if readOnly}
      <p class="muted small" style="margin: 0;">
        <Icon name="lock" size={12} /> Read-only items from <code>removed(…)</code>.
      </p>
    {/if}
  </div>
{:else}
  {@const activePlugin = commandPlugins.find((p) => p.alias === node.pluginAlias)}
  {@const activeFn = activePlugin?.commands.find((f) => f.name === node.functionName)}
  <div class="flow-inspector-section">
    {#if !disabled}
      <div class="flow-inspector-section-head">
        <span class="flow-inspector-label">Mode</span>
        <button
          type="button"
          class="secondary small"
          aria-label={node.rawXml !== undefined
            ? 'Form builder (plugin call)'
            : 'Expression (plugin call)'}
          aria-pressed={node.rawXml !== undefined ? 'true' : 'false'}
          onclick={() => {
            if (node.rawXml !== undefined) {
              onchange({ ...node, rawXml: undefined })
            } else {
              onchange({ ...node, rawXml: seedCallXml(node) })
            }
          }}
        >
          {node.rawXml !== undefined ? 'Form builder' : 'Expression'}
        </button>
      </div>
    {/if}

    {#if node.rawXml !== undefined}
      <div class="flow-field">
        <span class="flow-field-label">Call expression</span>
        <ExpressionDocumentField
          value={node.rawXml}
          env={exprContext.env}
          expected={null}
          item={exprContext.item}
          labels={exprContext.labels}
          rule={exprContext.rule}
          {values}
          {names}
          users={pagePropertiesState.propertyUserOptions}
          currentUser={authState.currentUserSummary}
          {disabled}
          ariaLabel="Plugin call expression"
          placeholder="slack.post(&quot;#team&quot;, &quot;Hello&quot;)"
          onchange={(rawXml) => onchange({ ...node, rawXml })}
        />
      </div>
    {:else if commandPlugins.length === 0}
      <p class="muted small" style="margin: 0;">
        No installed plugins offer commands yet. Install a plugin or switch to Expression mode.
      </p>
    {:else}
      <div class="flow-field">
        <label for={`${uid}-call-plugin`}>Plugin</label>
        <Select
          id={`${uid}-call-plugin`}
          ariaLabel="Plugin"
          {disabled}
          value={node.pluginAlias}
          options={[
            { value: '', label: 'Choose a plugin' },
            ...commandPlugins.map((plugin) => ({
              value: plugin.alias,
              label: `${plugin.name} (${plugin.alias})`,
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
            options={activePlugin.commands.map((fn) => ({
              value: fn.name,
              label: fn.about ? `${fn.name} — ${fn.about}` : fn.name,
            }))}
            onchange={(v) => selectPluginFunction(node, v)}
          />
          {#if activeFn?.about}
            <span class="muted small">{activeFn.about}</span>
          {/if}
        </div>
      {/if}

      {#if activeFn}
        {#each activeFn.params as param, idx (param.name)}
          {@const wiredArg = wiredPort(`arg:${idx}`)}
          {#if wiredArg}
            {@const compat = isTypeCompatible(wiredArg.type, param.type)}
            <div class="flow-field">
              <span class="flow-field-label">
                {param.about ? `${param.name} — ${param.about}` : param.name}
              </span>
              <div class="flow-wired-pill-row" class:incompatible={!compat}>
                <button
                  type="button"
                  class="flow-wire-target-btn"
                  onclick={() => onselectnode?.(wiredArg.fromNodeId)}
                >
                  <FlowRefText text={wiredArg.label} />
                  {#if wiredArg.type.type !== 'any'}
                    <span class="flow-type-badge" title={flowTypeLabel(wiredArg.type)}>
                      {compactTypeLabel(wiredArg.type)}
                    </span>
                  {/if}
                </button>
                {#if !disabled && ondisconnect}
                  <button
                    type="button"
                    class="flow-node-action-btn danger"
                    aria-label={`Disconnect ${wiredArg.label} from ${param.name}`}
                    title="Disconnect"
                    onclick={() => ondisconnect(wiredArg.edgeId)}
                  >
                    <Icon name="close" size={13} />
                  </button>
                {/if}
              </div>
            </div>
          {:else}
            <SlotValueField
              value={node.args[idx] ?? { kind: 'empty' }}
              label={param.about ? `${param.name} — ${param.about}` : param.name}
              expectedType={param.type}
              {values}
              {graph}
              {pills}
              {exprContext}
              {disabled}
              allowTemplate={param.type.type === 'string'}
              onconnectvalue={onrequestvalue
                ? (anchor) => onrequestvalue(`arg:${idx}`, anchor)
                : undefined}
              onchange={(slot) => {
                const args = activeFn.params.map(
                  (_, i) => node.args[i] ?? { kind: 'empty' as const },
                )
                args[idx] = slot
                onchange({ ...node, args })
              }}
            />
          {/if}
        {/each}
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
      {#if activeFn && activeFn.returns.type !== 'nothing'}
        <span class="muted small">
          Returns {flowTypeLabel(activeFn.returns)} — later steps can wire this result by name.
        </span>
      {/if}
    </div>
  </div>
{/if}
