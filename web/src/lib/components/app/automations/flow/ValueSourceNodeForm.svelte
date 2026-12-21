<script lang="ts">
  import type { PluginCatalog } from '@/lib/api/plugins'
  import { pageBlock } from '@/lib/app/automations/automationValues'
  import { referenceDisplayAccess } from '@/lib/app/core/access.svelte'
  import { pagePropertiesState } from '@/lib/app/page/pageProperties.svelte'
  import { referencesState } from '@/lib/app/page/references.svelte'
  import { membersState } from '@/lib/app/workspace/members.svelte'
  import ValueTreePicker from '@/lib/components/app/automations/ValueTreePicker.svelte'
  import Icon from '@/lib/components/common/Icon.svelte'
  import Select from '@/lib/components/forms/Select.svelte'
  import type { ExpressionValues } from '@/lib/models/automations/expressionValues'
  import {
    compactTypeLabel,
    type DataPill,
    type FlowGraph,
    isAppendableReferenceNode,
    isMultiArityListPort,
    isSettableReferenceNode,
    isTypeCompatible,
    type LiteralValueType,
    RECURRING_TASK_APPEND_RECORD_TYPE,
    recordShapeOf,
    referenceWriteActionKind,
    resolvePortExpectedType,
    resolveValueSourceType,
    type SlotValue,
    type ValueRef,
    type ValueSourceNode,
    valueSourceDisplayLabel,
    valueSourceFieldKeys,
  } from '@/lib/models/automations/flowGraph'
  import {
    isDeletedUser,
    MEMBER_GROUP,
    memberDisplayName,
  } from '@/lib/models/workspace/users'
  import FlowObjectFieldsEditor from './FlowObjectFieldsEditor.svelte'
  import FlowRefText from './FlowRefText.svelte'
  import TemplatePillInput, { type TemplateInputItem } from './TemplatePillInput.svelte'
  import TransformWiredPortPill from './TransformWiredPortPill.svelte'
  import WiredPortField from './WiredPortField.svelte'
  import {
    resolveWiredTransformPort,
    resolveWiredTransformPorts,
  } from './transformFormHelpers'
  import {
    isInvalidNumericLiteral,
    parseNumericLiteralInput,
  } from './numericLiteralInput'

  interface Props {
    node: ValueSourceNode
    graph: FlowGraph
    values: ExpressionValues
    pills?: readonly DataPill[]
    catalog: PluginCatalog | null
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

  function wiredInput(portId: string) {
    return resolveWiredTransformPort(graph, node.id, portId, values, catalog)
  }

  function wiredInputs(portId: string) {
    return resolveWiredTransformPorts(graph, node.id, portId, values, catalog)
  }

  function wiredField(key: string) {
    return wiredInputs(`field:${key}`)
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
    { value: 'group', label: 'group ([user])' },
  ]

  const personOptions = $derived.by(() => {
    const active = pagePropertiesState.propertyUserOptions.filter(
      (user) => !isDeletedUser(user),
    )
    const currentId =
      node.value?.kind === 'literal' && node.value.valueType === 'user'
        ? String(node.value.value)
        : ''
    const currentDeleted =
      currentId !== '' && !active.some((user) => user.id === currentId)
        ? pagePropertiesState.propertyUserOptions.find(
            (user) => user.id === currentId,
          )
        : undefined
    const list = currentDeleted ? [currentDeleted, ...active] : active
    return [
      { value: '', label: 'Choose a user' },
      ...list.map((user) => ({
        value: user.id,
        label: memberDisplayName(user),
      })),
    ]
  })

  const groupOptions = $derived.by(() => {
    const counts = new Map<string, number>()
    let activeCount = 0
    for (const user of membersState.userDirectory) {
      if (isDeletedUser(user)) continue
      activeCount += 1
      for (const raw of user.groups ?? []) {
        const name = raw.trim().toLowerCase()
        if (name) counts.set(name, (counts.get(name) ?? 0) + 1)
      }
    }
    if (activeCount > 0) {
      counts.set(MEMBER_GROUP, activeCount)
    }
    const names = new Set<string>(counts.keys())
    for (const group of membersState.groups) {
      const name = group.name.trim().toLowerCase()
      if (name) names.add(name)
    }
    const current =
      node.value?.kind === 'literal' && node.value.valueType === 'group'
        ? String(node.value.value).trim().toLowerCase()
        : ''
    if (current) names.add(current)
    const sorted = [...names].sort((a, b) => a.localeCompare(b))
    return [
      { value: '', label: 'Choose a group' },
      ...sorted.map((name) => {
        const count = counts.get(name) ?? 0
        if (name === MEMBER_GROUP) {
          return {
            value: name,
            label: count > 0 ? `@member (@all · ${count})` : '@member (@all)',
          }
        }
        return {
          value: name,
          label: count > 0 ? `@${name} (${count})` : `@${name}`,
        }
      }),
    ]
  })

  const recordFieldKeys = $derived(valueSourceFieldKeys(graph, node))
  const recordSchema = $derived(recordShapeOf(node.recordType))
  const lockedRecordKeys = $derived(
    recordSchema ? new Set(Object.keys(recordSchema.fields)) : new Set<string>(),
  )

  const settableRef = $derived(
    activeMode === 'ref' && isSettableReferenceNode(node, values),
  )
  const appendableRef = $derived(
    activeMode === 'ref' &&
      isAppendableReferenceNode(node, graph.mode, values, graph),
  )
  const activeWriteOp = $derived(referenceWriteActionKind(graph, node))
  const wiredSetPort = $derived(settableRef ? wiredInputs('set') : [])
  const wiredAppendPort = $derived(appendableRef ? wiredInputs('append') : [])
  const setAllowsMultiple = $derived(
    settableRef && isMultiArityListPort(node, 'set', graph, values, catalog),
  )
  const appendAllowsMultiple = $derived(
    appendableRef &&
      isMultiArityListPort(node, 'append', graph, values, catalog),
  )
  const setExpectedType = $derived(
    settableRef
      ? resolvePortExpectedType(node, 'set', graph, values, catalog)
      : null,
  )
  const appendExpectedType = $derived(
    appendableRef
      ? resolvePortExpectedType(node, 'append', graph, values, catalog)
      : null,
  )
</script>

<div class="flow-inspector-section">
  <div class="flow-inspector-section-head">
    <span class="flow-inspector-label">Type</span>
    <span class="flow-type-badge">
      {compactTypeLabel(valueType)}
    </span>
  </div>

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

    {#if settableRef || appendableRef}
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
            {#if !settableRef && appendExpectedType === RECURRING_TASK_APPEND_RECORD_TYPE}
              Adds the incoming task title or <code>{'{ title, schedule, ... }'}</code> when <strong>When</strong> holds, then continues via <strong>Then</strong>.
            {:else if !settableRef}
              Posts the incoming comment text or <code>{'{ body, reply_to }'}</code> when <strong>When</strong> holds, then continues via <strong>Then</strong>.
            {:else}
              Appends the incoming item to this list when <strong>When</strong> holds, then continues via <strong>Then</strong>.
            {/if}
          {:else if activeWriteOp === 'set'}
            Writes the incoming value when <strong>When</strong> holds, then continues via <strong>Then</strong>.
          {:else if !settableRef && appendExpectedType === RECURRING_TASK_APPEND_RECORD_TYPE}
            Pure read (no <strong>When</strong> required). Connect <strong>Add item</strong> to add a recurring task when <strong>When</strong> holds.
          {:else if !settableRef}
            Pure read (no <strong>When</strong> required). Connect <strong>Add item</strong> to post a comment or reply when <strong>When</strong> holds.
          {:else}
            Pure read (no <strong>When</strong> required). Connect <strong>Set</strong>{appendableRef ? ' or Add item' : ''} to turn this reference into a causal write gate.
          {/if}
        </p>

        {#if settableRef}
          <WiredPortField
            label="Set"
            wired={wiredSetPort}
            expectedType={setExpectedType}
            multiple={setAllowsMultiple}
            isItemIncompatible={(item) =>
              Boolean(
                setExpectedType &&
                  item.type.type !== 'nothing' &&
                  !isTypeCompatible(item.type, setExpectedType),
              )}
            {disabled}
            emptyText="Not connected (read-only)"
            {onselectnode}
            {ondisconnect}
            onconnect={onrequestvalue ? (anchor) => onrequestvalue('set', anchor) : undefined}
          />
        {/if}

        {#if appendableRef}
          <WiredPortField
            label="Add item"
            wired={wiredAppendPort}
            expectedType={appendExpectedType}
            multiple={appendAllowsMultiple}
            isItemIncompatible={(item) =>
              Boolean(
                appendExpectedType &&
                  !isTypeCompatible(item.type, appendExpectedType),
              )}
            {disabled}
            buttonLabel="Connect an item"
            {onselectnode}
            {ondisconnect}
            onconnect={onrequestvalue ? (anchor) => onrequestvalue('append', anchor) : undefined}
          />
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
          aria-invalid={isInvalidNumericLiteral(lit.value, lit.valueType) ? 'true' : undefined}
          {disabled}
          value={String(lit.value)}
          oninput={(e) => {
            const raw = e.currentTarget.value
            const numericType =
              lit.valueType === 'integer' ? 'integer' : 'float'
            const nextValue = parseNumericLiteralInput(raw, numericType)
            emitNode({
              ...node,
              value: {
                kind: 'literal',
                valueType: numericType,
                value: nextValue,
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
      {:else if lit.valueType === 'group'}
        <label for={`${uid}-lit-val`}>group</label>
        <Select
          id={`${uid}-lit-val`}
          ariaLabel="group"
          {disabled}
          value={String(lit.value)}
          options={groupOptions}
          onchange={(v) =>
            emitNode({
              ...node,
              value: { kind: 'literal', valueType: 'group', value: v },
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
  {:else}
    <p class="muted small" style="margin: 0;">
      Legacy expression value — replace this block with visible value and transform blocks.
    </p>
  {/if}
</div>
