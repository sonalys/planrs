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
  import { authState } from '@/lib/app/auth.svelte'
  import { pagePropertiesState } from '@/lib/app/pageProperties.svelte'
  import ExpressionDocumentField from '@/lib/components/automations/ExpressionDocumentField.svelte'
  import { type ExpressionValues, valueNames } from '@/lib/components/automations/expressionValues'
  import Icon from '@/lib/components/common/Icon.svelte'
  import { type DslType, typeLabel } from '@/lib/models/automations'
  import { compileFlowWithMap, compileSlotToXml } from '@/lib/models/flowCompile'
  import {
    type AppendNode,
    type CallNode,
    type DataPill,
    edgeSourceSlot,
    effectiveActionTarget,
    effectivePortSlot,
    type FlowGraph,
    type ForEachNode,
    incomingDataEdge,
    isLoopReadOnly,
    isTypeCompatible,
    resolvePortOutputType,
    resolveSlotValueType,
    type SetNode,
    slotShortSummary,
    targetDisplayName,
    targetExpectedType,
    transformDefaultLabel,
    valueSourceDisplayLabel,
  } from '@/lib/models/flowGraph'
  import ConditionGroupForm from './ConditionGroupForm.svelte'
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
    <div class="flow-inspector-section-head">
      <span class="flow-inspector-label">Target to Write</span>
      {#if expected && expected.type !== 'any'}
        <span class="flow-type-badge">{typeLabel(expected)}</span>
      {/if}
    </div>

    {#if parentLoop && loopReadOnly}
      <p class="muted small" style="margin: 0;">
        <Icon name="lock" size={12} /> Loop items from <code>removed(…)</code> are read-only.
        Connect a page value into Target instead.
      </p>
    {/if}

    {#if wiredTarget}
      <div class="flow-field">
        <span class="flow-field-label">Target</span>
        <div class="flow-wired-pill-row">
          <button
            type="button"
            class="flow-wire-target-btn"
            onclick={() => onselectnode?.(wiredTarget.fromNodeId)}
          >
            <span>{wiredTarget.label}</span>
            {#if wiredTarget.type.type !== 'any'}
              <span class="flow-type-badge">{typeLabel(wiredTarget.type)}</span>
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
      </div>
    {:else if node.target}
      <div class="flow-wired-guidance">
        <p class="muted small">
          Target: <strong>{targetDisplayName(node.target, values, parentLoop?.item ?? 'item')}</strong>
        </p>
        {#if !disabled && onrequestvalue}
          <div class="flow-field-row">
            <button
              type="button"
              class="secondary small"
              onclick={(event) => onrequestvalue('target', event.currentTarget)}
            >
              <Icon name="plus" size={12} /> Wire target block…
            </button>
            <button
              type="button"
              class="secondary small"
              onclick={() => onchange({ ...node, target: null })}
            >
              Clear
            </button>
          </div>
        {/if}
      </div>
    {:else}
      <div class="flow-wired-guidance">
        <p class="muted small">
          Connect a writable page property, own-page checklist, table cell, or loop item field into
          <strong>Target</strong> on the left.
        </p>
        {#if !disabled && onrequestvalue}
          <div>
            <button
              type="button"
              class="secondary small"
              onclick={(event) => onrequestvalue('target', event.currentTarget)}
            >
              <Icon name="plus" size={12} /> Connect target…
            </button>
          </div>
        {/if}
      </div>
    {/if}

    <div class="flow-inspector-section-head">
      <span class="flow-inspector-label">Value to Write</span>
      {#if node.value.kind === 'conditional'}
        <button
          type="button"
          class="secondary small"
          {disabled}
          onclick={() => simplifyConditionalValue(node)}
        >
          Clear conditional
        </button>
      {/if}
    </div>

    {#if node.value.kind === 'conditional'}
      {@const cond = node.value}
      <p class="muted small" style="margin: 0;">
        Loaded conditional value expression. You can edit it below or wire a Value block instead.
      </p>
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
      <div class="flow-field">
        <span class="flow-field-label">Value</span>
        <div class="flow-wired-pill-row" class:incompatible={!compat}>
          <button
            type="button"
            class="flow-wire-target-btn"
            title={!compat && expected
              ? `Type mismatch: ${wiredValue.label} is ${typeLabel(wiredValue.type)}, expected ${typeLabel(expected)}`
              : 'Select connected value block to edit'}
            onclick={() => onselectnode?.(wiredValue.fromNodeId)}
          >
            <span>{wiredValue.label}</span>
            {#if wiredValue.type.type !== 'any'}
              <span class="flow-type-badge">{typeLabel(wiredValue.type)}</span>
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
      </div>
    {:else}
      <div class="flow-wired-guidance">
        <p class="muted small">
          {#if expected && expected.type !== 'any'}
            Connect or create a <strong>{typeLabel(expected)}</strong> block into <strong>Value</strong>
            on the left.
          {:else}
            Connect or create a Value block into <strong>Value</strong> on the left.
          {/if}
        </p>
        {#if !disabled && onrequestvalue}
          <div>
            <button
              type="button"
              class="secondary small"
              onclick={(event) => onrequestvalue('value', event.currentTarget)}
            >
              <Icon name="plus" size={12} /> Connect or create value…
            </button>
          </div>
        {/if}
      </div>
    {/if}
  </div>
{:else if node.kind === 'append'}
  {@const effTarget = effectiveActionTarget(graph, node, values)}
  {@const expected = targetExpectedType(effTarget, 'append', values)}
  {@const wiredTarget = wiredPort('target')}
  {@const wiredValue = wiredPort('value')}
  <div class="flow-inspector-section">
    <div class="flow-inspector-section-head">
      <span class="flow-inspector-label">Target List or Checklist</span>
      {#if expected && expected.type !== 'any'}
        <span class="flow-type-badge">item: {typeLabel(expected)}</span>
      {/if}
    </div>

    {#if parentLoop && loopReadOnly}
      <p class="muted small" style="margin: 0;">
        <Icon name="lock" size={12} /> Loop items from <code>removed(…)</code> are read-only.
        Connect a page list or checklist into List instead.
      </p>
    {/if}

    {#if wiredTarget}
      <div class="flow-field">
        <span class="flow-field-label">List</span>
        <div class="flow-wired-pill-row">
          <button
            type="button"
            class="flow-wire-target-btn"
            onclick={() => onselectnode?.(wiredTarget.fromNodeId)}
          >
            <span>{wiredTarget.label}</span>
            {#if wiredTarget.type.type !== 'any'}
              <span class="flow-type-badge">{typeLabel(wiredTarget.type)}</span>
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
      </div>
    {:else if node.target}
      <div class="flow-wired-guidance">
        <p class="muted small">
          List: <strong>{targetDisplayName(node.target, values, parentLoop?.item ?? 'item')}</strong>
        </p>
        {#if !disabled && onrequestvalue}
          <div class="flow-field-row">
            <button
              type="button"
              class="secondary small"
              onclick={(event) => onrequestvalue('target', event.currentTarget)}
            >
              <Icon name="plus" size={12} /> Wire list block…
            </button>
            <button
              type="button"
              class="secondary small"
              onclick={() => onchange({ ...node, target: null })}
            >
              Clear
            </button>
          </div>
        {/if}
      </div>
    {:else}
      <div class="flow-wired-guidance">
        <p class="muted small">
          Connect a list property, list cell, or own-page checklist into <strong>List</strong> on
          the left.
        </p>
        {#if !disabled && onrequestvalue}
          <div>
            <button
              type="button"
              class="secondary small"
              onclick={(event) => onrequestvalue('target', event.currentTarget)}
            >
              <Icon name="plus" size={12} /> Connect list or checklist…
            </button>
          </div>
        {/if}
      </div>
    {/if}

    <div class="flow-inspector-section-head">
      <span class="flow-inspector-label">Item to Add</span>
      {#if node.value.kind === 'conditional'}
        <button
          type="button"
          class="secondary small"
          {disabled}
          onclick={() => simplifyConditionalValue(node)}
        >
          Clear conditional
        </button>
      {/if}
    </div>

    {#if node.value.kind === 'conditional'}
      {@const cond = node.value}
      <p class="muted small" style="margin: 0;">
        Loaded conditional item expression. You can edit it below or wire a Value block instead.
      </p>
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
      <div class="flow-field">
        <span class="flow-field-label">Item</span>
        <div class="flow-wired-pill-row" class:incompatible={!compat}>
          <button
            type="button"
            class="flow-wire-target-btn"
            title={!compat && expected
              ? `Type mismatch: ${wiredValue.label} is ${typeLabel(wiredValue.type)}, expected ${typeLabel(expected)}`
              : 'Select connected item block to edit'}
            onclick={() => onselectnode?.(wiredValue.fromNodeId)}
          >
            <span>{wiredValue.label}</span>
            {#if wiredValue.type.type !== 'any'}
              <span class="flow-type-badge">{typeLabel(wiredValue.type)}</span>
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
      </div>
    {:else}
      <div class="flow-wired-guidance">
        <p class="muted small">
          {#if expected && expected.type !== 'any'}
            Connect or create an item matching <strong>{typeLabel(expected)}</strong> into
            <strong>Item</strong> on the left.
          {:else}
            Connect or create an item block into <strong>Item</strong> on the left.
          {/if}
        </p>
        {#if !disabled && onrequestvalue}
          <div>
            <button
              type="button"
              class="secondary small"
              onclick={(event) => onrequestvalue('value', event.currentTarget)}
            >
              <Icon name="plus" size={12} /> Connect or create item…
            </button>
          </div>
        {/if}
      </div>
    {/if}
  </div>
{:else if node.kind === 'for_each'}
  {@const readOnly = isLoopReadOnly(graph, node.id)}
  {@const wiredList = wiredPort('list')}
  <div class="flow-inspector-section">
    <span class="flow-inspector-label">For Each Loop</span>
    {#if wiredList}
      <div class="flow-field">
        <span class="flow-field-label">List, table, or filtered rows</span>
        <div class="flow-wired-pill-row">
          <button
            type="button"
            class="flow-wire-target-btn"
            onclick={() => onselectnode?.(wiredList.fromNodeId)}
          >
            <span>{wiredList.label}</span>
            {#if wiredList.type.type !== 'any'}
              <span class="flow-type-badge">{typeLabel(wiredList.type)}</span>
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
        label="List, table, or filtered rows"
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
        <span class="flow-field-label">List, table, or filtered rows</span>
        <div class="flow-wired-guidance">
          <p class="muted small">
            Plug a table, checklist, or Filter Rows block into List on the canvas, or drag left from
            List to pick one.
          </p>
          {#if !disabled && onrequestvalue}
            <div>
              <button
                type="button"
                class="secondary small"
                onclick={(event) => onrequestvalue('list', event.currentTarget)}
              >
                <Icon name="plus" size={12} /> Connect a value…
              </button>
            </div>
          {/if}
        </div>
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
        <Icon name="lock" size={12} /> Iterating over <code>removed(…)</code>: inner steps can
        read <code>{node.item || 'item'}</code> fields, but cannot write back to removed items.
      </p>
    {/if}
  </div>
{:else}
  {@const activePlugin = commandPlugins.find((p) => p.alias === node.pluginAlias)}
  {@const activeFn = activePlugin?.commands.find((f) => f.name === node.functionName)}
  <div class="flow-inspector-section">
    <div class="flow-inspector-section-head">
      <span class="flow-inspector-label">Plugin Call</span>
      {#if !disabled}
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
      {/if}
    </div>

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
        <select
          id={`${uid}-call-plugin`}
          {disabled}
          value={node.pluginAlias}
          onchange={(e) => selectPlugin(node, e.currentTarget.value)}
        >
          <option value="">Choose a plugin…</option>
          {#each commandPlugins as plugin (plugin.alias)}
            <option value={plugin.alias}>{plugin.name} ({plugin.alias})</option>
          {/each}
        </select>
      </div>

      {#if activePlugin}
        <div class="flow-field">
          <label for={`${uid}-call-fn`}>Command</label>
          <select
            id={`${uid}-call-fn`}
            {disabled}
            value={node.functionName}
            onchange={(e) => selectPluginFunction(node, e.currentTarget.value)}
          >
            {#each activePlugin.commands as fn (fn.name)}
              <option value={fn.name}>{fn.name}{fn.about ? ` — ${fn.about}` : ''}</option>
            {/each}
          </select>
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
                  <span>{wiredArg.label}</span>
                  {#if wiredArg.type.type !== 'any'}
                    <span class="flow-type-badge">{typeLabel(wiredArg.type)}</span>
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
          Returns {typeLabel(activeFn.returns)} — later steps can wire this result by name.
        </span>
      {/if}
    </div>
  </div>
{/if}
