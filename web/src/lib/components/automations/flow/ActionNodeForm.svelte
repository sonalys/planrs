<!--
  @component
  Action Node Inspector forms for `set`, `append`, `for_each`, and `call`
  (DR-0076, FR-AUTO-229, FR-AUTO-230, FR-AUTO-198):
  - Set Value: ValueTreePicker or loop-item field selector (locked read-only on
    `removed` loops), singular value slot (wired Value block, literal, template,
    Clear, or Expression; lossless fallback only for pre-existing conditionals).
  - Add to List (`append`): list-property target picker + singular item slot.
  - For-Each (`for_each`): wired list/table/checklist input + item name + read-only indicator.
  - Plugin Call (`call`): catalog plugin + command picker, auto-generated typed
    param slots from `PluginParam`, `Save result as` identifier, and Expression
    fallback.
-->
<script lang="ts">
  import type { PluginCatalog } from '@/lib/api/plugins'
  import { referenceDisplayAccess } from '@/lib/app/access.svelte'
  import { authState } from '@/lib/app/auth.svelte'
  import { pageBlock } from '@/lib/app/automationValues.svelte'
  import { pagePropertiesState } from '@/lib/app/pageProperties.svelte'
  import { referencesState } from '@/lib/app/references.svelte'
  import ExpressionDocumentField from '@/lib/components/automations/ExpressionDocumentField.svelte'
  import { type ExpressionValues, valueNames } from '@/lib/components/automations/expressionValues'
  import ValueTreePicker from '@/lib/components/automations/ValueTreePicker.svelte'
  import Icon from '@/lib/components/common/Icon.svelte'
  import { type DslType, typeLabel } from '@/lib/models/automations'
  import { compileFlowWithMap, compileSlotToXml } from '@/lib/models/flowCompile'
  import {
    type AppendNode,
    type CallNode,
    type DataPill,
    edgeSourceValueRef,
    effectivePortSlot,
    type FlowGraph,
    type ForEachNode,
    incomingDataEdge,
    isLoopReadOnly,
    isTypeCompatible,
    type RuleTarget,
    resolveValueRefType,
    type SetNode,
    type SlotValue,
    targetDisplayName,
    targetExpectedType,
    type ValueRef,
    valueRefLabel,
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
  const valueLook = $derived({
    documents: pagePropertiesState.propertyDocumentOptions,
    users: pagePropertiesState.propertyUserOptions,
    referenceValues: referencesState.referenceValues,
    referenceAccess: referenceDisplayAccess,
  })

  const parentLoop = $derived(
    node.parentLoopId && graph.nodes[node.parentLoopId]?.kind === 'for_each'
      ? (graph.nodes[node.parentLoopId] as ForEachNode)
      : null,
  )
  const loopReadOnly = $derived(
    node.parentLoopId ? isLoopReadOnly(graph, node.parentLoopId) : false,
  )
  const itemFields = $derived(values.values.filter((v) => v.node === 'item'))
  const listItemFields = $derived(itemFields.filter((v) => v.type === 'list'))

  function wiredPort(portId: string): {
    edgeId: string
    fromNodeId: string
    ref: ValueRef
    label: string
    type: DslType
  } | null {
    const edge = incomingDataEdge(graph, node.id, portId)
    if (!edge) return null
    const ref = edgeSourceValueRef(graph, edge)
    if (!ref) return null
    return {
      edgeId: edge.id,
      fromNodeId: edge.fromNodeId,
      ref,
      label: valueRefLabel(ref, values, graph),
      type: resolveValueRefType(ref, graph, values, catalog),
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
      const xml = compileSlotToXml(slot, graph, catalog)
      const m = /^<expression\s+v="1">([\s\S]*)<\/expression>$/.exec(xml.trim())
      return m ? m[1] : ''
    })
    if (renderedArgs.some((a) => a === '')) {
      return `<expression v="1">${callNode.pluginAlias}.${callNode.functionName}()</expression>`
    }
    return `<expression v="1">${callNode.pluginAlias}.${callNode.functionName}(${renderedArgs.join(', ')})</expression>`
  }

  const appendVariables = $derived(
    values.variables.filter((v) => v.handle.kind === 'property' && v.handle.type === 'list'),
  )

  const commandPlugins = $derived(
    (catalog?.plugins ?? [])
      .map((p) => ({
        ...p,
        commands: p.functions.filter((f) => f.kind === 'command'),
      }))
      .filter((p) => p.commands.length > 0),
  )

  function reconcileValueForTarget(
    currentValue: SlotValue,
    nextTarget: RuleTarget | null,
    kind: 'set' | 'append',
  ): SlotValue {
    if (currentValue.kind !== 'literal') return currentValue
    const nextExpected = targetExpectedType(nextTarget, kind, values)
    const litType: DslType =
      currentValue.valueType === 'date'
        ? { type: 'time' }
        : { type: currentValue.valueType }
    return isTypeCompatible(litType, nextExpected) ? currentValue : { kind: 'empty' }
  }

  function pickPageTarget(targetKind: 'set' | 'append', key: string): void {
    if (node.kind !== targetKind) return
    const picked = values.values.find((v) => v.node === 'value' && v.key === key)
    if (!picked) return
    const nextTarget: RuleTarget = { ...picked.attrs }
    onchange({
      ...node,
      target: nextTarget,
      value: reconcileValueForTarget(node.value, nextTarget, targetKind),
    })
  }

  function pickItemTarget(
    indexStr: string,
    pool: readonly (typeof itemFields)[number][] = itemFields,
  ): void {
    if ((node.kind !== 'set' && node.kind !== 'append') || loopReadOnly) return
    if (indexStr === '') {
      onchange({ ...node, target: null })
      return
    }
    const field = pool[Number(indexStr)]
    if (!field) return
    const target: RuleTarget = field.attrs.column
      ? { item: { column: field.attrs.column } }
      : { item: { field: field.attrs.field ?? 'label' } }
    onchange({
      ...node,
      target,
      value: reconcileValueForTarget(node.value, target, node.kind),
    })
  }

  function currentItemFieldIndex(
    target: RuleTarget | null,
    pool: readonly (typeof itemFields)[number][] = itemFields,
  ): string {
    if (!target || !('item' in target) || typeof target.item !== 'object' || !target.item) return ''
    const itemRef = target.item
    const idx = pool.findIndex((f) =>
      'column' in itemRef ? f.attrs.column === itemRef.column : f.attrs.field === itemRef.field,
    )
    return idx >= 0 ? String(idx) : ''
  }

  function simplifyConditionalValue(targetNode: SetNode | AppendNode): void {
    if (disabled || targetNode.value.kind !== 'conditional') return
    onchange({ ...targetNode, value: targetNode.value.whenTrue })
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
  {@const expected = targetExpectedType(node.target, 'set', values)}
  <div class="flow-inspector-section">
    <span class="flow-inspector-label">Target to Write</span>

    {#if parentLoop && itemFields.length > 0}
      <div class="flow-field">
        <label for={`${uid}-set-item-target`}>Loop item field ({parentLoop.item})</label>
        {#if loopReadOnly}
          <p class="muted small" style="margin: 0;">
            <Icon name="lock" size={12} /> Loop items from <code>removed(…)</code> are read-only.
            Pick a page value below instead.
          </p>
        {:else}
          <select
            id={`${uid}-set-item-target`}
            {disabled}
            value={currentItemFieldIndex(node.target)}
            onchange={(e) => pickItemTarget(e.currentTarget.value)}
          >
            <option value="">Or pick a page value below…</option>
            {#each itemFields as field, idx (idx)}
              <option value={String(idx)}>
                {parentLoop.item}.{field.name} ({field.type})
              </option>
            {/each}
          </select>
        {/if}
      </div>
    {/if}

    <div class="flow-field">
      <span class="flow-field-label">Page value</span>
      <ValueTreePicker
        variables={values.variables}
        blockOf={pageBlock}
        {valueLook}
        {disabled}
        ariaLabel={`Set target: ${targetDisplayName(node.target, values, parentLoop?.item ?? 'item')}`}
        onpick={(key) => pickPageTarget('set', key)}
      >
        {targetDisplayName(node.target, values, parentLoop?.item ?? 'item')}
      </ValueTreePicker>
      {#if expected && expected.type !== 'any'}
        <span class="flow-type-badge" style="align-self: flex-start;">
          target type: {typeLabel(expected)}
        </span>
      {/if}
    </div>

    <div class="flow-inspector-section-head">
      <span class="flow-inspector-label">Value to Write</span>
      {#if node.value.kind === 'conditional'}
        <button
          type="button"
          class="secondary small"
          {disabled}
          onclick={() => simplifyConditionalValue(node)}
        >
          Simplify to single value
        </button>
      {/if}
    </div>

    {#if node.value.kind === 'conditional'}
      {@const cond = node.value}
      <p class="muted small" style="margin: 0;">
        Loaded conditional value expression. You can edit it below or simplify it to a single value.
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
    {:else}
      {@const wiredValue = wiredPort('value')}
      {#if wiredValue}
        {@const compat = isTypeCompatible(wiredValue.type, expected)}
        <div class="flow-field">
          <span class="flow-field-label">New value</span>
          <div class="flow-wired-pill-row" class:incompatible={!compat}>
            <button
              type="button"
              class="flow-wire-target-btn"
              title={!compat && expected
                ? `Type mismatch: ${wiredValue.label} is ${typeLabel(wiredValue.type)}, expected ${typeLabel(expected)}`
                : undefined}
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
        <SlotValueField
          value={node.value}
          label="New value"
          expectedType={expected}
          {values}
          {graph}
          {pills}
          {exprContext}
          {disabled}
          allowTemplate={expected?.type === 'string' || !expected || expected.type === 'any'}
          allowClear={true}
          onconnectvalue={onrequestvalue ? (anchor) => onrequestvalue('value', anchor) : undefined}
          onchange={(value) => onchange({ ...node, value })}
        />
      {/if}
    {/if}
  </div>
{:else if node.kind === 'append'}
  {@const expected = targetExpectedType(node.target, 'append', values)}
  <div class="flow-inspector-section">
    <span class="flow-inspector-label">Target List</span>
    {#if parentLoop && (listItemFields.length > 0 || loopReadOnly)}
      <div class="flow-field">
        <label for={`${uid}-append-item-target`}>Loop item list field ({parentLoop.item})</label>
        {#if loopReadOnly}
          <p class="muted small" style="margin: 0;">
            <Icon name="lock" size={12} /> Loop items from <code>removed(…)</code> are read-only.
            Pick a page list below instead.
          </p>
        {:else}
          <select
            id={`${uid}-append-item-target`}
            {disabled}
            value={currentItemFieldIndex(node.target, listItemFields)}
            onchange={(e) => pickItemTarget(e.currentTarget.value, listItemFields)}
          >
            <option value="">Or pick a page list below…</option>
            {#each listItemFields as field, idx (idx)}
              <option value={String(idx)}>
                {parentLoop.item}.{field.name} ({field.type})
              </option>
            {/each}
          </select>
        {/if}
      </div>
    {/if}
    <div class="flow-field">
      <ValueTreePicker
        variables={appendVariables.length > 0 ? appendVariables : values.variables}
        blockOf={pageBlock}
        {valueLook}
        {disabled}
        ariaLabel={`Target list: ${targetDisplayName(node.target, values, parentLoop?.item ?? 'item')}`}
        onpick={(key) => pickPageTarget('append', key)}
      >
        {targetDisplayName(node.target, values, parentLoop?.item ?? 'item')}
      </ValueTreePicker>
      {#if expected && expected.type !== 'any'}
        <span class="flow-type-badge" style="align-self: flex-start;">
          item type: {typeLabel(expected)}
        </span>
      {/if}
    </div>

    <div class="flow-inspector-section-head">
      <span class="flow-inspector-label">Item to Add</span>
      {#if node.value.kind === 'conditional'}
        <button
          type="button"
          class="secondary small"
          {disabled}
          onclick={() => simplifyConditionalValue(node)}
        >
          Simplify to single value
        </button>
      {/if}
    </div>

    {#if node.value.kind === 'conditional'}
      {@const cond = node.value}
      <p class="muted small" style="margin: 0;">
        Loaded conditional item expression. You can edit it below or simplify it to a single value.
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
    {:else}
      {@const wiredValue = wiredPort('value')}
      {#if wiredValue}
        {@const compat = isTypeCompatible(wiredValue.type, expected)}
        <div class="flow-field">
          <span class="flow-field-label">Item to add</span>
          <div class="flow-wired-pill-row" class:incompatible={!compat}>
            <button
              type="button"
              class="flow-wire-target-btn"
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
        <SlotValueField
          value={node.value}
          label="Item to add"
          expectedType={expected}
          {values}
          {graph}
          {pills}
          {exprContext}
          {disabled}
          allowTemplate={expected?.type === 'string' || !expected || expected.type === 'any'}
          onconnectvalue={onrequestvalue ? (anchor) => onrequestvalue('value', anchor) : undefined}
          onchange={(value) => onchange({ ...node, value })}
        />
      {/if}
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
          onclick={() =>
            onchange({
              ...node,
              rawXml: node.rawXml !== undefined ? undefined : seedCallXml(node),
            })}
        >
          {node.rawXml !== undefined ? 'Form builder' : 'Expression'}
        </button>
      {/if}
    </div>

    {#if node.rawXml !== undefined}
      <ExpressionDocumentField
        value={node.rawXml}
        env={exprContext.env}
        expected={null}
        item={exprContext.item}
        labels={exprContext.labels}
        rule={'on' in exprContext.rule ? { ...exprContext.rule, call: true } : exprContext.rule}
        {values}
        {names}
        users={pagePropertiesState.propertyUserOptions}
        currentUser={authState.currentUserSummary}
        {disabled}
        ariaLabel="Plugin call expression"
        placeholder="plugin.command(…)"
        onchange={(rawXml) => onchange({ ...node, rawXml })}
      />
    {:else if commandPlugins.length === 0}
      <p class="muted small" style="margin: 0;">
        No installed plugins expose commands yet. Switch to Expression or install a plugin.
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
        </div>
      {/if}

      {#if activeFn}
        {#each activeFn.params as param, paramIdx (param.name)}
          {@const wiredArg = wiredPort(`arg:${paramIdx}`)}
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
              value={node.args[paramIdx] ?? { kind: 'empty' }}
              label={param.about ? `${param.name} — ${param.about}` : param.name}
              expectedType={param.type}
              {values}
              {graph}
              {pills}
              {exprContext}
              {disabled}
              allowTemplate={param.type.type === 'string'}
              onconnectvalue={onrequestvalue
                ? (anchor) => onrequestvalue(`arg:${paramIdx}`, anchor)
                : undefined}
              onchange={(slot) => {
                const args = activeFn.params.map((_, i) => node.args[i] ?? { kind: 'empty' as const })
                args[paramIdx] = slot
                onchange({ ...node, args })
              }}
            />
          {/if}
        {/each}
        <span class="flow-type-badge" style="align-self: flex-start;">
          returns {typeLabel(activeFn.returns)}
        </span>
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
        placeholder="e.g. response"
        {disabled}
        value={node.as}
        oninput={(e) => onchange({ ...node, as: e.currentTarget.value })}
      />
      <span class="muted small">
        Exposes the command's typed result as an output port for downstream blocks.
      </span>
    </div>
  </div>
{/if}
