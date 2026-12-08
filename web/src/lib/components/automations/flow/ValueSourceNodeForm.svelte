<!--
  @component
  First-class `ValueSourceNode` Inspector form (DR-0077, FR-AUTO-229, FR-AUTO-233,
  FR-AUTO-234, FR-AUTO-238):
  - Supports Page/Context reference (`!node.value`), Constant literal (Text,
    Number, Yes/No, Date, Person), Object / Checklist item (`record` with
    wireable `field:<key>` left input ports), Text Template, Clear `()`, and
    Expression escape hatch.
  - Lets users inspect/disconnect outgoing data wires and wire outputs by
    keyboard to any compatible downstream block port.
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
  import { compileSlotToXml } from '@/lib/models/flowCompile'
  import {
    CHECKLIST_ENTRY_TYPE,
    canConnectPorts,
    type DataPill,
    edgeSourceSlot,
    effectiveValueSourceSlot,
    type FlowEdge,
    type FlowGraph,
    incomingDataEdge,
    type LiteralValueType,
    nodeSummary,
    resolvePortOutputType,
    resolveSlotValueType,
    resolveValueSourceType,
    type SlotValue,
    slotShortSummary,
    transformDefaultLabel,
    type ValueRef,
    type ValueSourceNode,
    valueSourceDisplayLabel,
    valueSourceFieldKeys,
  } from '@/lib/models/flowGraph'
  import { computeNodePorts } from '@/lib/models/flowLayout'
  import { memberDisplayName } from '@/lib/models/users'
  import type { FlowExpressionContext } from './SlotValueField.svelte'
  import TemplatePillInput from './TemplatePillInput.svelte'

  interface Props {
    node: ValueSourceNode
    graph: FlowGraph
    values: ExpressionValues
    pills?: readonly DataPill[]
    catalog: PluginCatalog | null
    exprContext?: FlowExpressionContext
    disabled?: boolean
    onrebind: (ref: ValueRef) => void
    onchange?: (next: ValueSourceNode) => void
    onconnect?: (toNodeId: string, toPortId: string) => void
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
    onrebind,
    onchange,
    onconnect,
    ondisconnect,
    onselectnode,
    onrequestvalue,
  }: Props = $props()

  const uid = $props.id()
  let picker = $state<ValueTreePicker | null>(null)
  let connectChoice = $state('')
  let specialChoice = $state('')

  const names = $derived(valueNames(values))
  const specialPills = $derived(
    pills.filter((p) => p.group === 'trigger' || p.group === 'loop' || p.group === 'time'),
  )

  const valueLook = $derived({
    documents: pagePropertiesState.propertyDocumentOptions,
    users: pagePropertiesState.propertyUserOptions,
    referenceValues: referencesState.referenceValues,
    referenceAccess: referenceDisplayAccess,
  })

  const valueType = $derived(resolveValueSourceType(node, graph, values, catalog))
  const displayLabel = $derived(valueSourceDisplayLabel(node, values, graph))

  type ValueMode = 'ref' | 'literal' | 'record' | 'template' | 'clear' | 'expr'

  const activeMode = $derived.by((): ValueMode => {
    if (!node.value) return 'ref'
    if (node.value.kind === 'literal') return 'literal'
    if (node.value.kind === 'record') return 'record'
    if (node.value.kind === 'template') return 'template'
    if (node.value.kind === 'clear') return 'clear'
    if (node.value.kind === 'expr') return 'expr'
    return 'literal'
  })

  function emitNode(next: ValueSourceNode): void {
    if (onchange) {
      onchange(next)
    } else if (!next.value) {
      onrebind(next.ref)
    }
  }

  function switchMode(mode: ValueMode): void {
    if (disabled || mode === activeMode) return
    if (mode === 'ref') {
      const { value: _v, recordType: _rt, ...rest } = node
      emitNode(rest)
    } else if (mode === 'literal') {
      emitNode({
        ...node,
        value: { kind: 'literal', valueType: 'string', value: '' },
        recordType: undefined,
      })
    } else if (mode === 'record') {
      emitNode({
        ...node,
        value: {
          kind: 'record',
          fields: {
            label: { kind: 'literal', valueType: 'string', value: '' },
            checked: { kind: 'literal', valueType: 'boolean', value: false },
          },
        },
        recordType: CHECKLIST_ENTRY_TYPE,
      })
    } else if (mode === 'template') {
      emitNode({
        ...node,
        value: { kind: 'template', segments: [{ kind: 'text', text: '' }] },
        recordType: undefined,
      })
    } else if (mode === 'clear') {
      emitNode({
        ...node,
        value: { kind: 'clear' },
        recordType: undefined,
      })
    } else {
      const eff = effectiveValueSourceSlot(graph, node)
      const seeded = compileSlotToXml(eff, graph, catalog, values)
      emitNode({
        ...node,
        value: { kind: 'expr', xml: seeded },
        recordType: undefined,
      })
    }
  }

  function setLiteralType(nextType: LiteralValueType): void {
    const defaultVal: string | number | boolean =
      nextType === 'boolean'
        ? false
        : nextType === 'integer' || nextType === 'float'
          ? 0
          : ''
    emitNode({
      ...node,
      value: { kind: 'literal', valueType: nextType, value: defaultVal },
    })
  }

  function updateRecordField(key: string, nextVal: SlotValue): void {
    if (node.value?.kind !== 'record') return
    emitNode({
      ...node,
      value: {
        kind: 'record',
        fields: { ...node.value.fields, [key]: nextVal },
      },
    })
  }

  function addRecordField(): void {
    if (node.value?.kind !== 'record') return
    const existing = new Set(Object.keys(node.value.fields))
    let idx = existing.size + 1
    while (existing.has(`field_${idx}`)) idx += 1
    emitNode({
      ...node,
      value: {
        kind: 'record',
        fields: {
          ...node.value.fields,
          [`field_${idx}`]: { kind: 'literal', valueType: 'string', value: '' },
        },
      },
    })
  }

  function renameRecordField(oldKey: string, newKeyRaw: string): void {
    if (node.value?.kind !== 'record') return
    const newKey = newKeyRaw.trim()
    if (!newKey || newKey === oldKey || newKey in node.value.fields) return
    const nextFields: Record<string, SlotValue> = {}
    for (const [k, v] of Object.entries(node.value.fields)) {
      nextFields[k === oldKey ? newKey : k] = v
    }
    emitNode({
      ...node,
      value: { kind: 'record', fields: nextFields },
      recordType: undefined,
    })
  }

  function removeRecordField(key: string): void {
    if (node.value?.kind !== 'record') return
    const nextFields: Record<string, SlotValue> = {}
    for (const [k, v] of Object.entries(node.value.fields)) {
      if (k !== key) nextFields[k] = v
    }
    emitNode({
      ...node,
      value: { kind: 'record', fields: nextFields },
      recordType: undefined,
    })
  }

  function applyChecklistShape(): void {
    const existingLabel =
      node.value?.kind === 'record' && node.value.fields.label
        ? node.value.fields.label
        : ({ kind: 'literal', valueType: 'string', value: '' } as SlotValue)
    const existingChecked =
      node.value?.kind === 'record' && node.value.fields.checked
        ? node.value.fields.checked
        : ({ kind: 'literal', valueType: 'boolean', value: false } as SlotValue)
    emitNode({
      ...node,
      value: {
        kind: 'record',
        fields: { label: existingLabel, checked: existingChecked },
      },
      recordType: CHECKLIST_ENTRY_TYPE,
    })
  }

  function wiredField(key: string): {
    edgeId: string
    fromNodeId: string
    label: string
    type: DslType
  } | null {
    const edge = incomingDataEdge(graph, node.id, `field:${key}`)
    if (!edge) return null
    const fromNode = graph.nodes[edge.fromNodeId]
    if (!fromNode) return null
    const slot = edgeSourceSlot(graph, edge)
    const ty =
      resolvePortOutputType(fromNode, edge.fromPortId, graph, values, catalog) ??
      (slot ? resolveSlotValueType(slot, graph, values, catalog) : { type: 'any' as const })
    const label =
      fromNode.kind === 'value_source'
        ? valueSourceDisplayLabel(fromNode, values, graph)
        : fromNode.kind === 'transform'
          ? fromNode.label?.trim() || transformDefaultLabel(fromNode, values, graph)
          : slot
            ? slotShortSummary(slot, values, graph)
            : edge.fromNodeId
    return { edgeId: edge.id, fromNodeId: edge.fromNodeId, label, type: ty }
  }

  const outgoingEdges = $derived<FlowEdge[]>(
    graph.edges.filter((e) => e.kind === 'data' && e.fromNodeId === node.id),
  )

  const compatibleTargets = $derived.by(() => {
    const targets: Array<{ key: string; nodeId: string; portId: string; label: string }> = []
    for (const candidate of Object.values(graph.nodes)) {
      if (candidate.id === node.id) continue
      const ports = computeNodePorts(candidate, graph, values, catalog).filter(
        (p) => p.side === 'in' && p.kind === 'data',
      )
      for (const port of ports) {
        const check = canConnectPorts(
          graph,
          node.id,
          'out',
          candidate.id,
          port.id,
          values,
          catalog,
        )
        if (!check.ok) continue
        const alreadyWired = outgoingEdges.some(
          (e) => e.toNodeId === candidate.id && e.toPortId === port.id,
        )
        if (alreadyWired) continue
        targets.push({
          key: `${candidate.id}::${port.id}`,
          nodeId: candidate.id,
          portId: port.id,
          label: `${nodeSummary(candidate, values, graph)} → ${port.label}`,
        })
      }
    }
    return targets
  })

  function handleTreePick(key: string): void {
    const found = values.values.find((v) => v.node === 'value' && v.key === key)
    if (!found) return
    const { value: _v, recordType: _rt, ...rest } = node
    emitNode({ ...rest, ref: { kind: 'page_value', attrs: { ...found.attrs } } })
  }

  function handleConnectSubmit(): void {
    if (!connectChoice || !onconnect) return
    const hit = compatibleTargets.find((t) => t.key === connectChoice)
    if (!hit) return
    onconnect(hit.nodeId, hit.portId)
    connectChoice = ''
  }

  const recordFieldKeys = $derived(valueSourceFieldKeys(graph, node))
  const isChecklistRecord = $derived(
    node.recordType?.type === 'record' &&
      'label' in node.recordType.fields &&
      'checked' in node.recordType.fields,
  )
</script>

<div class="flow-inspector-section">
  <div class="flow-inspector-section-head">
    <span class="flow-inspector-label">Value Block</span>
    <span class="flow-type-badge">{typeLabel(valueType)}</span>
  </div>

  {#if !disabled && onchange}
    <div class="flow-mode-tabs" role="group" aria-label="Value kind">
      <button
        type="button"
        class="flow-mode-tab"
        aria-pressed={activeMode === 'ref' ? 'true' : 'false'}
        onclick={() => switchMode('ref')}
      >
        Page value
      </button>
      <button
        type="button"
        class="flow-mode-tab"
        aria-pressed={activeMode === 'literal' ? 'true' : 'false'}
        onclick={() => switchMode('literal')}
      >
        Constant
      </button>
      <button
        type="button"
        class="flow-mode-tab"
        aria-pressed={activeMode === 'record' ? 'true' : 'false'}
        onclick={() => switchMode('record')}
      >
        Object
      </button>
      <button
        type="button"
        class="flow-mode-tab"
        aria-pressed={activeMode === 'template' ? 'true' : 'false'}
        onclick={() => switchMode('template')}
      >
        Template
      </button>
      <button
        type="button"
        class="flow-mode-tab"
        aria-pressed={activeMode === 'clear' ? 'true' : 'false'}
        onclick={() => switchMode('clear')}
      >
        Clear
      </button>
      {#if exprContext}
        <button
          type="button"
          class="flow-mode-tab"
          aria-pressed={activeMode === 'expr' ? 'true' : 'false'}
          onclick={() => switchMode('expr')}
        >
          Expr
        </button>
      {/if}
    </div>
  {/if}

  {#if activeMode === 'ref'}
    <div class="flow-clause-card">
      <div class="flow-clause-head">
        <strong>{displayLabel}</strong>
        {#if !disabled}
          <button
            type="button"
            class="secondary small"
            onclick={() => void picker?.show()}
          >
            Change value…
          </button>
        {/if}
      </div>
      <p class="muted small" style="margin: 0;">
        Browse the page value tree to rebind this block, then wire its output to any compatible input.
      </p>
      {#if !disabled && specialPills.length > 0}
        <div class="flow-field">
          <label for={`${uid}-val-special`}>Or pick a clock / trigger / loop value</label>
          <select
            id={`${uid}-val-special`}
            value={specialChoice}
            onchange={(e) => {
              const hit = specialPills.find((p) => p.id === e.currentTarget.value)
              specialChoice = ''
              if (hit) {
                const { value: _v, recordType: _rt, ...rest } = node
                emitNode({ ...rest, ref: hit.ref })
              }
            }}
          >
            <option value="">Choose a built-in or context value…</option>
            {#each specialPills as pill (pill.id)}
              <option value={pill.id}>{pill.label} ({pill.typeLabel})</option>
            {/each}
          </select>
        </div>
      {/if}
    </div>

    {#if !disabled && values.variables.length > 0}
      <ValueTreePicker
        bind:this={picker}
        variables={values.variables}
        blockOf={pageBlock}
        {valueLook}
        buttonless={true}
        onpick={handleTreePick}
      />
    {/if}
  {:else if activeMode === 'literal' && node.value?.kind === 'literal'}
    {@const lit = node.value}
    <div class="flow-field">
      <label for={`${uid}-lit-type`}>Constant type</label>
      <select
        id={`${uid}-lit-type`}
        {disabled}
        value={lit.valueType}
        onchange={(e) => setLiteralType(e.currentTarget.value as LiteralValueType)}
      >
        <option value="string">Text</option>
        <option value="integer">Whole number</option>
        <option value="float">Decimal number</option>
        <option value="boolean">Yes / No (boolean)</option>
        <option value="date">Date</option>
        <option value="user">Person</option>
      </select>
    </div>

    <div class="flow-field">
      {#if lit.valueType === 'boolean'}
        <div class="flow-checkbox-inline">
          <input
            id={`${uid}-lit-val`}
            type="checkbox"
            class="property-boolean"
            {disabled}
            checked={Boolean(lit.value)}
            onchange={(e) =>
              emitNode({
                ...node,
                value: { kind: 'literal', valueType: 'boolean', value: e.currentTarget.checked },
              })}
          />
          <label for={`${uid}-lit-val`}>Checked / True</label>
        </div>
      {:else if lit.valueType === 'integer' || lit.valueType === 'float'}
        <label for={`${uid}-lit-val`}>Number value</label>
        <input
          id={`${uid}-lit-val`}
          type="number"
          step={lit.valueType === 'integer' ? '1' : 'any'}
          {disabled}
          value={String(lit.value)}
          oninput={(e) => {
            const raw = e.currentTarget.value
            const parsed =
              lit.valueType === 'integer' ? Number.parseInt(raw, 10) : Number.parseFloat(raw)
            emitNode({
              ...node,
              value: {
                kind: 'literal',
                valueType: lit.valueType,
                value: Number.isFinite(parsed) ? parsed : 0,
              },
            })
          }}
        />
      {:else if lit.valueType === 'date'}
        <label for={`${uid}-lit-val`}>Date</label>
        <input
          id={`${uid}-lit-val`}
          type="date"
          {disabled}
          value={String(lit.value)}
          oninput={(e) =>
            emitNode({
              ...node,
              value: { kind: 'literal', valueType: 'date', value: e.currentTarget.value },
            })}
        />
      {:else if lit.valueType === 'user'}
        <label for={`${uid}-lit-val`}>Person</label>
        <select
          id={`${uid}-lit-val`}
          {disabled}
          value={String(lit.value)}
          onchange={(e) =>
            emitNode({
              ...node,
              value: { kind: 'literal', valueType: 'user', value: e.currentTarget.value },
            })}
        >
          <option value="">Choose a person…</option>
          {#each pagePropertiesState.propertyUserOptions as user (user.id)}
            <option value={user.id}>{memberDisplayName(user)}</option>
          {/each}
        </select>
      {:else}
        <label for={`${uid}-lit-val`}>Text value</label>
        <input
          id={`${uid}-lit-val`}
          type="text"
          {disabled}
          placeholder="Enter text…"
          value={String(lit.value)}
          oninput={(e) =>
            emitNode({
              ...node,
              value: { kind: 'literal', valueType: 'string', value: e.currentTarget.value },
            })}
        />
      {/if}
    </div>
  {:else if activeMode === 'record' && node.value?.kind === 'record'}
    <div class="flow-inspector-section-head">
      <span class="flow-field-label">
        {isChecklistRecord ? 'Checklist Item Fields' : 'Object Fields'}
      </span>
      {#if !disabled && !isChecklistRecord}
        <button type="button" class="secondary small" onclick={applyChecklistShape}>
          Use checklist shape
        </button>
      {/if}
    </div>

    {#each recordFieldKeys as key (key)}
      {@const wired = wiredField(key)}
      {@const expectedField =
        node.recordType?.type === 'record' ? node.recordType.fields[key] : undefined}
      {@const slot = node.value.fields[key] ?? { kind: 'empty' }}
      <div class="flow-object-field-card">
        <div class="flow-object-field-head">
          {#if isChecklistRecord && (key === 'label' || key === 'checked')}
            <strong style="flex: 1 1 auto;">{key}</strong>
          {:else}
            <label for={`${uid}-rec-key-${key}`} class="visually-hidden">Field name</label>
            <input
              id={`${uid}-rec-key-${key}`}
              type="text"
              {disabled}
              value={key}
              aria-label={`Field name ${key}`}
              onchange={(e) => renameRecordField(key, e.currentTarget.value)}
            />
          {/if}
          {#if expectedField}
            <span class="flow-type-badge">{typeLabel(expectedField)}</span>
          {/if}
          {#if !disabled && !(isChecklistRecord && (key === 'label' || key === 'checked'))}
            <button
              type="button"
              class="flow-node-action-btn danger"
              aria-label={`Remove field ${key}`}
              title={`Remove field ${key}`}
              onclick={() => removeRecordField(key)}
            >
              <Icon name="trash" size={12} />
            </button>
          {/if}
        </div>

        {#if wired}
          <div class="flow-wired-pill-row">
            <button
              type="button"
              class="flow-wire-target-btn"
              onclick={() => onselectnode?.(wired.fromNodeId)}
            >
              <span>{wired.label}</span>
              {#if wired.type.type !== 'any'}
                <span class="flow-type-badge">{typeLabel(wired.type)}</span>
              {/if}
            </button>
            {#if !disabled && ondisconnect}
              <button
                type="button"
                class="flow-node-action-btn danger"
                aria-label={`Disconnect ${wired.label} from ${key}`}
                title="Disconnect"
                onclick={() => ondisconnect(wired.edgeId)}
              >
                <Icon name="close" size={13} />
              </button>
            {/if}
          </div>
        {:else}
          {#if expectedField?.type === 'boolean' || (slot.kind === 'literal' && slot.valueType === 'boolean')}
            <div class="flow-checkbox-inline">
              <input
                id={`${uid}-rec-val-${key}`}
                type="checkbox"
                class="property-boolean"
                {disabled}
                checked={slot.kind === 'literal' ? Boolean(slot.value) : false}
                onchange={(e) =>
                  updateRecordField(key, {
                    kind: 'literal',
                    valueType: 'boolean',
                    value: e.currentTarget.checked,
                  })}
              />
              <label for={`${uid}-rec-val-${key}`}>
                {key === 'checked' ? 'Checked' : `${key} is true`}
              </label>
            </div>
          {:else}
            <label for={`${uid}-rec-val-${key}`} class="visually-hidden">{key} value</label>
            <input
              id={`${uid}-rec-val-${key}`}
              type={expectedField?.type === 'integer' || expectedField?.type === 'float'
                ? 'number'
                : 'text'}
              {disabled}
              placeholder={key === 'label' ? 'Checklist item label…' : `Value for ${key}…`}
              value={slot.kind === 'literal' ? String(slot.value) : ''}
              oninput={(e) => {
                const raw = e.currentTarget.value
                if (expectedField?.type === 'integer') {
                  const n = Number.parseInt(raw, 10)
                  updateRecordField(key, {
                    kind: 'literal',
                    valueType: 'integer',
                    value: Number.isFinite(n) ? n : 0,
                  })
                } else if (expectedField?.type === 'float') {
                  const n = Number.parseFloat(raw)
                  updateRecordField(key, {
                    kind: 'literal',
                    valueType: 'float',
                    value: Number.isFinite(n) ? n : 0,
                  })
                } else {
                  updateRecordField(key, { kind: 'literal', valueType: 'string', value: raw })
                }
              }}
            />
          {/if}
          {#if !disabled && onrequestvalue}
            <div>
              <button
                type="button"
                class="secondary small"
                aria-label={`Connect a value to ${key}`}
                onclick={(event) => onrequestvalue(`field:${key}`, event.currentTarget)}
              >
                <Icon name="plus" size={12} /> Connect a value…
              </button>
            </div>
          {/if}
        {/if}
      </div>
    {/each}

    {#if !disabled && !isChecklistRecord}
      <div>
        <button type="button" class="secondary small" onclick={addRecordField}>
          <Icon name="plus" size={12} /> Add field
        </button>
      </div>
    {/if}
  {:else if activeMode === 'template' && node.value?.kind === 'template'}
    <div class="flow-field">
      <span class="flow-field-label">Text template</span>
      <TemplatePillInput
        segments={node.value.segments}
        {values}
        {graph}
        {pills}
        {disabled}
        ariaLabel="Text template"
        onchange={(segments) => emitNode({ ...node, value: { kind: 'template', segments } })}
      />
    </div>
  {:else if activeMode === 'clear'}
    <p class="muted small" style="margin: 0;">
      Outputs empty <code>()</code> to clear a target property or cell when wired into
      <strong>Set Value</strong>.
    </p>
  {:else if activeMode === 'expr' && node.value?.kind === 'expr' && exprContext}
    <div class="flow-field">
      <span class="flow-field-label">Expression</span>
      <ExpressionDocumentField
        value={node.value.xml}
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
        ariaLabel="Value expression"
        onchange={(xml) => emitNode({ ...node, value: { kind: 'expr', xml } })}
      />
    </div>
  {/if}

  <div class="flow-inspector-section">
    <span class="flow-inspector-label">Outgoing Wires ({outgoingEdges.length})</span>
    {#if outgoingEdges.length === 0}
      <p class="muted small" style="margin: 0;">
        Not wired yet. Drag from the right port dot on the canvas or pick a target below.
      </p>
    {:else}
      <ul class="flow-wire-list" aria-label="Outgoing data wires">
        {#each outgoingEdges as edge (edge.id)}
          {@const target = graph.nodes[edge.toNodeId]}
          <li class="flow-wire-item">
            <button
              type="button"
              class="flow-wire-target-btn"
              onclick={() => onselectnode?.(edge.toNodeId)}
            >
              <span>{target ? nodeSummary(target, values, graph) : edge.toNodeId}</span>
              <span class="flow-type-badge">{edge.toPortId}</span>
            </button>
            {#if !disabled && ondisconnect}
              <button
                type="button"
                class="flow-node-action-btn danger"
                aria-label={`Disconnect wire to ${target ? nodeSummary(target, values, graph) : edge.toNodeId}`}
                title="Disconnect wire"
                onclick={() => ondisconnect(edge.id)}
              >
                <Icon name="close" size={13} />
              </button>
            {/if}
          </li>
        {/each}
      </ul>
    {/if}

    {#if !disabled && onconnect && compatibleTargets.length > 0}
      <div class="flow-field">
        <label for={`${uid}-val-connect`}>Connect output to</label>
        <div class="flow-field-row">
          <select
            id={`${uid}-val-connect`}
            style="flex: 1 1 auto;"
            bind:value={connectChoice}
          >
            <option value="">Choose a compatible port…</option>
            {#each compatibleTargets as target (target.key)}
              <option value={target.key}>{target.label}</option>
            {/each}
          </select>
          <button
            type="button"
            class="secondary small"
            disabled={!connectChoice}
            onclick={handleConnectSubmit}
          >
            Connect
          </button>
        </div>
      </div>
    {/if}
  </div>
</div>
