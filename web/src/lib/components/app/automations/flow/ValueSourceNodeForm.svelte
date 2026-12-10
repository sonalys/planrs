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
  import { referenceDisplayAccess } from '@/lib/app/core/access.svelte'
  import { authState } from '@/lib/app/core/auth.svelte'
  import { pageBlock } from '@/lib/app/automations/automationValues'
  import { pagePropertiesState } from '@/lib/app/page/pageProperties.svelte'
  import { referencesState } from '@/lib/app/page/references.svelte'
  import ExpressionDocumentField from '@/lib/components/app/automations/ExpressionDocumentField.svelte'
  import Icon from '@/lib/components/common/Icon.svelte'
  import { type ExpressionValues, valueNames } from '@/lib/models/automations/expressionValues'
  import ValueTreePicker from '@/lib/components/app/automations/ValueTreePicker.svelte'
  import Select from '@/lib/components/forms/Select.svelte'
  import type { DslType } from '@/lib/models/automations/automations'
  import { compileSlotToXml } from '@/lib/models/automations/flowCompile'
  import {
    compactTypeLabel,
    type DataPill,
    edgeSourceSlot,
    effectiveValueSourceSlot,
    type FlowGraph,
    flowTypeLabel,
    incomingDataEdge,
    isAppendableReferenceNode,
    isTypeCompatible,
    isWritableReferenceNode,
    type LiteralValueType,
    recordShapeOf,
    referenceWriteActionKind,
    resolvePortExpectedType,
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
  } from '@/lib/models/automations/flowGraph'
  import { memberDisplayName } from '@/lib/models/workspace/users'
  import FlowObjectFieldsEditor from './FlowObjectFieldsEditor.svelte'
  import FlowRefText from './FlowRefText.svelte'
  import SlotValueField, { type FlowExpressionContext } from './SlotValueField.svelte'
  import TemplatePillInput, { type TemplateInputItem } from './TemplatePillInput.svelte'
  import TransformWiredPortPill from './TransformWiredPortPill.svelte'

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
    ondisconnect,
    onselectnode,
    onrequestvalue,
  }: Props = $props()

  const uid = $props.id()
  let picker = $state<ValueTreePicker | null>(null)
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
          fields: {},
        },
        recordType: undefined,
      })
    } else if (mode === 'template') {
      const seedText =
        node.value?.kind === 'literal' && typeof node.value.value === 'string'
          ? node.value.value
          : ''
      emitNode({
        ...node,
        value: {
          kind: 'template',
          segments: [{ kind: 'text', text: seedText }],
          inputs: [],
        },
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

  function updateRecordFields(
    nextFields: Record<string, SlotValue>,
    unlockSchema = false,
  ): void {
    if (node.value?.kind !== 'record') return
    emitNode({
      ...node,
      value: { kind: 'record', fields: nextFields },
      ...(unlockSchema ? { recordType: undefined } : {}),
    })
  }

  function unlockRecordSchema(): void {
    emitNode({ ...node, recordType: undefined })
  }

  function wiredInput(portId: string): {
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
    const ty =
      resolvePortOutputType(fromNode, edge.fromPortId, graph, values, catalog) ??
      (slot ? resolveSlotValueType(slot, graph, values, catalog) : { type: 'any' as const })
    const label =
      fromNode.kind === 'value_source'
        ? valueSourceDisplayLabel(fromNode, values, graph)
        : fromNode.kind === 'transform'
          ? fromNode.label?.trim() ||
            transformDefaultLabel(fromNode, values, graph, undefined, catalog)
          : slot
            ? slotShortSummary(slot, values, graph)
            : edge.fromNodeId
    return { edgeId: edge.id, fromNodeId: edge.fromNodeId, label, type: ty }
  }

  function wiredField(key: string): {
    edgeId: string
    fromNodeId: string
    label: string
    type: DslType
  } | null {
    return wiredInput(`field:${key}`)
  }

  const templateInputItems = $derived.by<TemplateInputItem[]>(() => {
    if (node.value?.kind !== 'template') return []
    return (node.value.inputs ?? []).map((inp) => {
      const wired = wiredInput(`input:${inp.id}`)
      return {
        id: inp.id,
        key: inp.key,
        type: wired?.type ?? null,
        wired: wired !== null,
        sourceLabel: wired?.label,
      }
    })
  })

  function handleTreePick(key: string): void {
    const found = values.values.find((v) => v.node === 'value' && v.key === key)
    if (!found) return
    const { value: _v, recordType: _rt, ...rest } = node
    emitNode({ ...rest, ref: { kind: 'page_value', attrs: { ...found.attrs } } })
  }

  const kindOptions = $derived([
    { value: 'ref', label: 'Page value' },
    { value: 'literal', label: 'Constant' },
    { value: 'record', label: 'Object' },
    { value: 'template', label: 'Text template' },
    { value: 'clear', label: 'Clear ()' },
    ...(exprContext ? [{ value: 'expr', label: 'Expression' }] : []),
  ])

  const specialOptions = $derived([
    { value: '', label: 'Clock, trigger, or loop value' },
    ...specialPills.map((pill) => ({
      value: pill.id,
      label: `${pill.label} (${compactTypeLabel(pill.type)})`,
    })),
  ])

  const literalTypeOptions = [
    { value: 'string', label: 'string' },
    { value: 'url', label: 'url' },
    { value: 'integer', label: 'int' },
    { value: 'float', label: 'float' },
    { value: 'boolean', label: 'bool' },
    { value: 'date', label: 'date' },
    { value: 'user', label: 'user' },
  ]

  const personOptions = $derived([
    { value: '', label: 'Choose a user' },
    ...pagePropertiesState.propertyUserOptions.map((user) => ({
      value: user.id,
      label: memberDisplayName(user),
    })),
  ])

  const recordFieldKeys = $derived(valueSourceFieldKeys(graph, node))
  const recordSchema = $derived(recordShapeOf(node.recordType))
  const lockedRecordKeys = $derived(
    recordSchema ? new Set(Object.keys(recordSchema.fields)) : new Set<string>(),
  )

  const writableRef = $derived(
    activeMode === 'ref' && isWritableReferenceNode(node, values),
  )
  const appendableRef = $derived(
    activeMode === 'ref' &&
      isAppendableReferenceNode(node, graph.mode, values, graph),
  )
  const activeWriteOp = $derived(referenceWriteActionKind(graph, node))
  const wiredSetPort = $derived(writableRef ? wiredInput('set') : null)
  const wiredAppendPort = $derived(appendableRef ? wiredInput('append') : null)
  const setExpectedType = $derived(
    writableRef
      ? resolvePortExpectedType(node, 'set', graph, values, catalog)
      : null,
  )
  const appendExpectedType = $derived(
    appendableRef
      ? resolvePortExpectedType(node, 'append', graph, values, catalog)
      : null,
  )

  function clearInlineWrite(): void {
    const { writeOp: _op, writeValue: _wv, ...rest } = node
    emitNode(rest)
  }
</script>

<div class="flow-inspector-section">
  {#if !disabled && onchange}
    <div class="flow-field">
      <div class="flow-inspector-section-head">
        <label for={`${uid}-val-kind`}>Kind</label>
        <span class="flow-type-badge" title={flowTypeLabel(valueType)}>
          {compactTypeLabel(valueType)}
        </span>
      </div>
      <Select
        id={`${uid}-val-kind`}
        ariaLabel="Kind"
        value={activeMode}
        options={kindOptions}
        onchange={(v) => switchMode(v as ValueMode)}
      />
    </div>
  {:else}
    <div class="flow-inspector-section-head">
      <span class="flow-inspector-label">Type</span>
      <span class="flow-type-badge" title={flowTypeLabel(valueType)}>
        {compactTypeLabel(valueType)}
      </span>
    </div>
  {/if}

  {#if activeMode === 'ref'}
    <div class="flow-wired-pill-row">
      <div class="flow-ref-summary">
        <FlowRefText text={displayLabel} />
      </div>
      {#if !disabled}
        <button
          type="button"
          class="secondary small"
          onclick={() => void picker?.show()}
        >
          Change value
        </button>
      {/if}
    </div>
    {#if !disabled && specialPills.length > 0}
      <div class="flow-field">
        <label for={`${uid}-val-special`}>Context value</label>
        <Select
          id={`${uid}-val-special`}
          ariaLabel="Context value"
          value={specialChoice}
          options={specialOptions}
          onchange={(v) => {
            const hit = specialPills.find((p) => p.id === v)
            specialChoice = ''
            if (hit) {
              const { value: _v, recordType: _rt, ...rest } = node
              emitNode({ ...rest, ref: hit.ref })
            }
          }}
        />
      </div>
    {/if}

    {#if writableRef}
      <div class="flow-inspector-section">
        <div class="flow-inspector-section-head">
          <span class="flow-field-label">Write gate (optional)</span>
          {#if activeWriteOp}
            <span class="flow-type-badge">
              {activeWriteOp === 'append' ? 'Add item' : 'Set'}
            </span>
          {/if}
        </div>
        <p class="muted small" style="margin: 0;">
          {#if activeWriteOp === 'append'}
            Appends the incoming item to this list when <strong>When</strong> holds, then continues via <strong>Then</strong>.
          {:else if activeWriteOp === 'set'}
            Writes the incoming value when <strong>When</strong> holds, then continues via <strong>Then</strong>.
          {:else}
            Pure read (no <strong>When</strong> required). Connect <strong>Set</strong>{appendableRef ? ' or Add item' : ''} to turn this reference into a causal write gate.
          {/if}
        </p>

        <div class="flow-field">
          <span class="flow-field-label">Set</span>
          {#if wiredSetPort}
            <TransformWiredPortPill
              wired={wiredSetPort}
              portLabel="Set"
              incompatible={Boolean(
                setExpectedType &&
                  wiredSetPort.type.type !== 'nothing' &&
                  !isTypeCompatible(wiredSetPort.type, setExpectedType),
              )}
              {disabled}
              {onselectnode}
              {ondisconnect}
            />
          {:else if activeWriteOp === 'set' && node.writeValue && node.writeValue.kind !== 'empty' && exprContext}
            <SlotValueField
              value={node.writeValue}
              label="Set value"
              expectedType={setExpectedType}
              allowClear={true}
              {values}
              {graph}
              {pills}
              {exprContext}
              {disabled}
              onconnectvalue={onrequestvalue
                ? (anchor) => onrequestvalue('set', anchor)
                : undefined}
              onchange={(nextVal) =>
                emitNode({ ...node, writeOp: 'set', writeValue: nextVal })}
            />
            {#if !disabled}
              <div>
                <button type="button" class="secondary small" onclick={clearInlineWrite}>
                  Clear write
                </button>
              </div>
            {/if}
          {:else if !disabled && onrequestvalue}
            <div>
              <button
                type="button"
                class="secondary small"
                onclick={(event) => onrequestvalue('set', event.currentTarget)}
              >
                <Icon name="plus" size={12} /> Connect a value
              </button>
            </div>
          {:else}
            <span class="muted small">Not connected (read-only)</span>
          {/if}
        </div>

        {#if appendableRef}
          <div class="flow-field">
            <span class="flow-field-label">Add item</span>
            {#if wiredAppendPort}
              <TransformWiredPortPill
                wired={wiredAppendPort}
                portLabel="Add item"
                incompatible={Boolean(
                  appendExpectedType &&
                    !isTypeCompatible(wiredAppendPort.type, appendExpectedType),
                )}
                {disabled}
                {onselectnode}
                {ondisconnect}
              />
            {:else if activeWriteOp === 'append' && node.writeValue && node.writeValue.kind !== 'empty' && exprContext}
              <SlotValueField
                value={node.writeValue}
                label="Item to add"
                expectedType={appendExpectedType}
                {values}
                {graph}
                {pills}
                {exprContext}
                {disabled}
                onconnectvalue={onrequestvalue
                  ? (anchor) => onrequestvalue('append', anchor)
                  : undefined}
                onchange={(nextVal) =>
                  emitNode({ ...node, writeOp: 'append', writeValue: nextVal })}
              />
              {#if !disabled}
                <div>
                  <button type="button" class="secondary small" onclick={clearInlineWrite}>
                    Clear write
                  </button>
                </div>
              {/if}
            {:else if !disabled && onrequestvalue}
              <div>
                <button
                  type="button"
                  class="secondary small"
                  onclick={(event) => onrequestvalue('append', event.currentTarget)}
                >
                  <Icon name="plus" size={12} /> Connect an item
                </button>
              </div>
            {:else}
              <span class="muted small">Not connected</span>
            {/if}
          </div>
        {/if}
      </div>
    {/if}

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
      <Select
        id={`${uid}-lit-type`}
        ariaLabel="Constant type"
        {disabled}
        value={lit.valueType}
        options={literalTypeOptions}
        onchange={(v) => setLiteralType(v as LiteralValueType)}
      />
    </div>

    <div class="flow-field">
      {#if lit.valueType === 'boolean'}
        <div class="flow-checkbox-inline">
          <input
            id={`${uid}-lit-val`}
            type="checkbox"
            class="property-boolean"
            aria-label="bool value"
            {disabled}
            checked={Boolean(lit.value)}
            onchange={(e) =>
              emitNode({
                ...node,
                value: { kind: 'literal', valueType: 'boolean', value: e.currentTarget.checked },
              })}
          />
          <label for={`${uid}-lit-val`}>{lit.value ? 'true' : 'false'}</label>
        </div>
      {:else if lit.valueType === 'integer' || lit.valueType === 'float'}
        <label for={`${uid}-lit-val`}>{lit.valueType === 'integer' ? 'int value' : 'float value'}</label>
        <input
          id={`${uid}-lit-val`}
          type="number"
          step={lit.valueType === 'integer' ? '1' : 'any'}
          inputmode={lit.valueType === 'integer' ? 'numeric' : 'decimal'}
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
        <label for={`${uid}-lit-val`}>date value</label>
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
        <label for={`${uid}-lit-val`}>user</label>
        <Select
          id={`${uid}-lit-val`}
          ariaLabel="user"
          {disabled}
          value={String(lit.value)}
          options={personOptions}
          onchange={(v) =>
            emitNode({
              ...node,
              value: { kind: 'literal', valueType: 'user', value: v },
            })}
        />
      {:else if lit.valueType === 'url'}
        <label for={`${uid}-lit-val`}>url value</label>
        <input
          id={`${uid}-lit-val`}
          type="url"
          inputmode="url"
          {disabled}
          placeholder="https://example.com"
          value={String(lit.value)}
          oninput={(e) =>
            emitNode({
              ...node,
              value: { kind: 'literal', valueType: 'url', value: e.currentTarget.value },
            })}
        />
      {:else}
        <label for={`${uid}-lit-val`}>string value</label>
        <input
          id={`${uid}-lit-val`}
          type="text"
          {disabled}
          placeholder="Enter string…"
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
      <span class="flow-field-label">Object Fields</span>
      {#if !disabled && lockedRecordKeys.size > 0}
        <button type="button" class="secondary small" onclick={unlockRecordSchema}>
          Customize fields
        </button>
      {/if}
    </div>

    <FlowObjectFieldsEditor
      fields={node.value.fields}
      fieldKeys={recordFieldKeys}
      recordType={recordSchema ?? undefined}
      lockedKeys={lockedRecordKeys}
      {disabled}
      {personOptions}
      {wiredField}
      onchange={updateRecordFields}
      {onselectnode}
      {ondisconnect}
      {onrequestvalue}
    />
  {:else if activeMode === 'template' && node.value?.kind === 'template'}
    {@const tpl = node.value}
    {@const tplInputs = tpl.inputs ?? []}
    <div class="flow-field">
      <div class="flow-inspector-section-head">
        <span class="flow-field-label">Attached Inputs</span>
        {#if !disabled && onrequestvalue}
          <button
            type="button"
            class="secondary small"
            onclick={(event) => onrequestvalue('input:__add__', event.currentTarget)}
          >
            <Icon name="plus" size={12} /> Connect input
          </button>
        {/if}
      </div>

      {#if tplInputs.length > 0}
        <div class="flow-template-inputs-list">
          {#each tplInputs as inp, idx (inp.id)}
            {@const wiredPort = wiredInput(`input:${inp.id}`)}
            <div class="flow-object-field-card">
              <div class="flow-object-field-head">
                <span class="flow-template-input-hash" aria-hidden="true">#</span>
                <label for={`${uid}-tpl-in-${inp.id}`} class="visually-hidden">
                  Input {idx + 1} name
                </label>
                <input
                  id={`${uid}-tpl-in-${inp.id}`}
                  type="text"
                  {disabled}
                  autocomplete="off"
                  autocorrect="off"
                  autocapitalize="none"
                  spellcheck={false}
                  placeholder="input_name"
                  value={inp.key}
                  aria-label={`Input ${idx + 1} name`}
                  oninput={(e) => {
                    const nextInputs = tplInputs.map((item) =>
                      item.id === inp.id ? { ...item, key: e.currentTarget.value } : item,
                    )
                    emitNode({
                      ...node,
                      value: { ...tpl, inputs: nextInputs },
                    })
                  }}
                />
                {#if !disabled}
                  <button
                    type="button"
                    class="flow-node-action-btn danger"
                    aria-label={`Remove input ${inp.key || idx + 1}`}
                    title="Remove input"
                    onclick={() => {
                      const nextInputs = tplInputs.filter((item) => item.id !== inp.id)
                      const nextSegments = tpl.segments.filter(
                        (seg) => !(seg.kind === 'input' && seg.inputId === inp.id),
                      )
                      emitNode({
                        ...node,
                        value: {
                          ...tpl,
                          inputs: nextInputs,
                          segments:
                            nextSegments.length > 0
                              ? nextSegments
                              : [{ kind: 'text', text: '' }],
                        },
                      })
                    }}
                  >
                    <Icon name="trash" size={12} />
                  </button>
                {/if}
              </div>

              {#if wiredPort}
                <TransformWiredPortPill
                  wired={wiredPort}
                  portLabel={`#${inp.key || inp.id}`}
                  {disabled}
                  {onselectnode}
                  {ondisconnect}
                />
              {:else}
                <div class="flow-wired-pill-row incompatible">
                  <span class="muted small">Not connected</span>
                  {#if !disabled && onrequestvalue}
                    <button
                      type="button"
                      class="secondary small"
                      onclick={(event) => onrequestvalue(`input:${inp.id}`, event.currentTarget)}
                    >
                      <Icon name="plus" size={12} /> Connect
                    </button>
                  {/if}
                </div>
              {/if}
            </div>
          {/each}
        </div>
      {/if}
    </div>

    <div class="flow-field">
      <label for={`${uid}-tpl-editor`}>Text template</label>
      <TemplatePillInput
        id={`${uid}-tpl-editor`}
        segments={tpl.segments}
        inputs={templateInputItems}
        {values}
        {graph}
        {pills}
        {disabled}
        ariaLabel="Text template"
        onchange={(segments) =>
          emitNode({
            ...node,
            value: {
              kind: 'template',
              segments,
              inputs: tplInputs,
            },
          })}
      />
    </div>
  {:else if activeMode === 'clear'}
    <p class="muted small" style="margin: 0;">
      Outputs empty <code>()</code> to clear a target property or cell when wired into a
      reference block's <strong>Set</strong> port.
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
</div>
