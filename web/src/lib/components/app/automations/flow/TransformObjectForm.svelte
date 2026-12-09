<!--
  @component
  Object compose / list / update / unpack transform category subform.
-->
<script lang="ts">
  import type { PluginCatalog } from '@/lib/api/plugins'
  import Icon from '@/lib/components/common/Icon.svelte'
  import Select from '@/lib/components/forms/Select.svelte'
  import type { DslType } from '@/lib/models/automations/automations'
  import type { ExpressionValues } from '@/lib/models/automations/expressionValues'
  import {
    compactTypeLabel,
    type DataPill,
    effectiveObjectSourceSlot,
    type FlowGraph,
    resolveSlotValueType,
    type TransformConfig,
    type TransformNode,
  } from '@/lib/models/automations/flowGraph'
  import SlotValueField, { type FlowExpressionContext } from './SlotValueField.svelte'
  import TransformWiredPortPill from './TransformWiredPortPill.svelte'
  import {
    fieldsOfObjectSlot,
    nextObjectFieldId,
    resolveWiredTransformPort,
  } from './transformFormHelpers'

  type ObjectConfig = Extract<TransformConfig, { kind: 'object_transform' }>

  interface Props {
    node: TransformNode
    config: ObjectConfig
    graph: FlowGraph
    values: ExpressionValues
    pills: readonly DataPill[]
    catalog: PluginCatalog | null
    exprContext: FlowExpressionContext
    disabled?: boolean
    onchange: (next: ObjectConfig) => void
    ondisconnect?: (edgeId: string) => void
    onselectnode?: (nodeId: string) => void
    onrequestvalue?: (portId: string, anchor?: HTMLElement) => void
  }

  let {
    node,
    config,
    graph,
    values,
    pills,
    catalog,
    exprContext,
    disabled = false,
    onchange,
    ondisconnect,
    onselectnode,
    onrequestvalue,
  }: Props = $props()

  const uid = $props.id()
  const wiredSrc = $derived(resolveWiredTransformPort(graph, node.id, 'source', values, catalog))
  const srcSlot = $derived(effectiveObjectSourceSlot(graph, node))
  const hasSource = $derived(srcSlot.kind !== 'empty')
  const srcType = $derived(
    hasSource ? resolveSlotValueType(srcSlot, graph, values, catalog) : ({ type: 'any' } as DslType),
  )
  const isListInput = $derived(hasSource && srcType.type === 'list')
  const srcFields = $derived(
    fieldsOfObjectSlot(
      srcType,
      srcSlot.kind === 'ref' ? srcSlot.ref : null,
      graph,
      values,
      catalog,
    ),
  )
</script>

<div class="flow-mode-tabs" role="group" aria-label="Compose or unpack mode">
  <button
    type="button"
    class="flow-mode-tab"
    aria-pressed={config.mode === 'object' ? 'true' : 'false'}
    {disabled}
    onclick={() => onchange({ ...config, mode: 'object' })}
  >
    Object
  </button>
  <button
    type="button"
    class="flow-mode-tab"
    aria-pressed={config.mode === 'list' ? 'true' : 'false'}
    {disabled}
    onclick={() => onchange({ ...config, mode: 'list' })}
  >
    List
  </button>
  <button
    type="button"
    class="flow-mode-tab"
    aria-pressed={config.mode === 'merge' ? 'true' : 'false'}
    {disabled}
    onclick={() => onchange({ ...config, mode: 'merge' })}
  >
    Update
  </button>
  <button
    type="button"
    class="flow-mode-tab"
    aria-pressed={config.mode === 'extract' ? 'true' : 'false'}
    {disabled}
    onclick={() => onchange({ ...config, mode: 'extract' })}
  >
    Unpack
  </button>
</div>

<div class="flow-field">
  <div class="flow-inspector-section-head">
    <span class="flow-field-label">Input</span>
    {#if isListInput}
      <span class="flow-type-badge">per item</span>
    {/if}
  </div>
  {#if wiredSrc}
    <TransformWiredPortPill
      wired={wiredSrc}
      portLabel="Input"
      {disabled}
      {onselectnode}
      {ondisconnect}
    />
  {:else if !disabled && onrequestvalue}
    <div>
      <button
        type="button"
        class="secondary small"
        onclick={(event) => onrequestvalue('source', event.currentTarget)}
      >
        <Icon name="plus" size={12} /> Connect input
      </button>
    </div>
  {/if}
</div>

{#if config.mode === 'extract'}
  <div class="flow-field">
    <label for={`${uid}-tx-obj-extract`}>Single output (optional)</label>
    {#if srcFields.length > 0}
      <Select
        id={`${uid}-tx-obj-extract`}
        ariaLabel="Single output (optional)"
        {disabled}
        value={config.extractColumn
          ? `col:${config.extractColumn}`
          : config.extractField
            ? `fld:${config.extractField}`
            : ''}
        options={[
          { value: '', label: 'All fields (right dots)' },
          ...srcFields.map((f) => ({
            value: `${f.kind === 'column' ? 'col' : 'fld'}:${f.id}`,
            label: `${f.kind === 'column' ? `#${f.name}` : f.name} (${compactTypeLabel(f.type)})`,
          })),
        ]}
        onchange={(v) => {
          if (v.startsWith('col:')) {
            onchange({ ...config, extractColumn: v.slice(4), extractField: undefined })
          } else if (v.startsWith('fld:')) {
            onchange({ ...config, extractField: v.slice(4), extractColumn: undefined })
          } else {
            onchange({ ...config, extractField: undefined, extractColumn: undefined })
          }
        }}
      />
    {:else}
      <input
        id={`${uid}-tx-obj-extract`}
        type="text"
        {disabled}
        placeholder="All fields"
        value={config.extractField ?? ''}
        oninput={(e) =>
          onchange({
            ...config,
            extractField: e.currentTarget.value.trim() || undefined,
            extractColumn: undefined,
          })}
      />
    {/if}
  </div>
{:else}
  <div class="flow-inspector-section-head">
    <span class="flow-field-label">
      {config.mode === 'list' ? 'Items' : 'Fields'}
    </span>
  </div>

  {#each config.fields as row, rowIdx (row.id)}
    {@const wiredFieldPort = resolveWiredTransformPort(
      graph,
      node.id,
      `field:${row.id}`,
      values,
      catalog,
    )}
    {@const sourceSelectVal = row.fromColumn
      ? `col:${row.fromColumn}`
      : row.fromField
        ? `fld:${row.fromField}`
        : ''}
    <div class="flow-object-field-card">
      <div class="flow-object-field-head">
        {#if config.mode === 'list'}
          <span class="flow-field-label" style="flex: 1 1 auto;">Item {rowIdx + 1}</span>
        {:else}
          <label for={`${uid}-obj-key-${row.id}`} class="visually-hidden">Output field key</label>
          <input
            id={`${uid}-obj-key-${row.id}`}
            type="text"
            {disabled}
            placeholder="field_name"
            value={row.key}
            aria-label={`Field ${rowIdx + 1} key`}
            oninput={(e) => {
              const nextKey = e.currentTarget.value
              const matchedCol = srcFields.find(
                (sf) => sf.kind === 'column' && sf.name === nextKey.trim(),
              )
              const next = config.fields.map((f) =>
                f.id === row.id
                  ? {
                      ...f,
                      key: nextKey,
                      keyColumn: matchedCol?.id,
                    }
                  : f,
              )
              onchange({ ...config, fields: next })
            }}
          />
        {/if}
        {#if !disabled}
          <button
            type="button"
            class="flow-node-action-btn danger"
            aria-label={config.mode === 'list'
              ? `Remove item ${rowIdx + 1}`
              : `Remove field ${row.key || rowIdx + 1}`}
            title={config.mode === 'list' ? 'Remove item' : 'Remove field'}
            onclick={() => {
              const next = config.fields.filter((f) => f.id !== row.id)
              onchange({ ...config, fields: next })
            }}
          >
            <Icon name="trash" size={12} />
          </button>
        {/if}
      </div>

      {#if hasSource && !wiredFieldPort}
        <div class="flow-field">
          <label for={`${uid}-obj-src-${row.id}`}>Value source</label>
          <Select
            id={`${uid}-obj-src-${row.id}`}
            ariaLabel="Value source"
            {disabled}
            value={sourceSelectVal}
            options={[
              { value: '', label: 'Custom or wired value' },
              {
                value: 'fld:$self',
                label: isListInput ? `Whole item (${config.itemName || 'entry'})` : 'Whole input',
              },
              ...srcFields.map((sf) => ({
                value: `${sf.kind === 'column' ? 'col' : 'fld'}:${sf.id}`,
                label: `Copy ${sf.kind === 'column' ? `#${sf.name}` : sf.name} (${compactTypeLabel(sf.type)})`,
              })),
            ]}
            onchange={(v) => {
              const next = config.fields.map((f) => {
                if (f.id !== row.id) return f
                if (v.startsWith('col:')) {
                  return {
                    ...f,
                    fromColumn: v.slice(4),
                    fromField: undefined,
                    value: { kind: 'empty' as const },
                  }
                }
                if (v.startsWith('fld:')) {
                  return {
                    ...f,
                    fromField: v.slice(4),
                    fromColumn: undefined,
                    value: { kind: 'empty' as const },
                  }
                }
                return { ...f, fromField: undefined, fromColumn: undefined }
              })
              onchange({ ...config, fields: next })
            }}
          />
        </div>
      {/if}

      {#if wiredFieldPort}
        <TransformWiredPortPill
          wired={wiredFieldPort}
          portLabel={config.mode === 'list' ? `Item ${rowIdx + 1}` : row.key || 'field'}
          {disabled}
          {onselectnode}
          {ondisconnect}
        />
      {:else if !row.fromField && !row.fromColumn}
        <SlotValueField
          value={row.value}
          label={config.mode === 'list' ? `Item ${rowIdx + 1}` : `Value for ${row.key || 'field'}`}
          expectedType={null}
          {values}
          {graph}
          {pills}
          exprContext={isListInput
            ? { ...exprContext, item: config.itemName || 'entry' }
            : exprContext}
          {disabled}
          allowTemplate={true}
          onconnectvalue={onrequestvalue
            ? (anchor) => onrequestvalue(`field:${row.id}`, anchor)
            : undefined}
          onchange={(val) => {
            const next = config.fields.map((f) => (f.id === row.id ? { ...f, value: val } : f))
            onchange({ ...config, fields: next })
          }}
        />
      {/if}
    </div>
  {/each}

  {#if !disabled}
    <div class="flow-field-row">
      <button
        type="button"
        class="secondary small"
        onclick={() =>
          onchange({
            ...config,
            fields: [
              ...config.fields,
              {
                id: nextObjectFieldId(config.fields),
                key: config.mode === 'list' ? '' : `field_${config.fields.length + 1}`,
                value: { kind: 'empty' },
              },
            ],
          })}
      >
        <Icon name="plus" size={12} /> {config.mode === 'list' ? 'Add item' : 'Add field'}
      </button>
      {#if config.mode !== 'list'}
        <button
          type="button"
          class="secondary small"
          onclick={() =>
            onchange({
              ...config,
              fields: [
                {
                  id: 'f1',
                  key: 'label',
                  ...(srcFields.some((f) => f.kind === 'field' && f.id === 'label')
                    ? { fromField: 'label', value: { kind: 'empty' as const } }
                    : { value: { kind: 'literal' as const, valueType: 'string' as const, value: '' } }),
                },
                {
                  id: 'f2',
                  key: 'checked',
                  value: { kind: 'literal' as const, valueType: 'boolean' as const, value: false },
                },
              ],
            })}
        >
          Checklist shape
        </button>
      {/if}
    </div>
  {/if}
{/if}
