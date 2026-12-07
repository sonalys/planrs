<!--
  @component
  Typed `SlotValue` input editor shared across Condition, Transform, Action,
  and Plugin Call forms (DR-0076, FR-AUTO-230, FR-AUTO-233).
  Supports literal entry matched to `expectedType`, bound Data Pill chips
  (click or drag-and-drop), visual `TemplatePillInput`, Clear `()`, and a
  per-field `"Expression"` escape hatch backed by `ExpressionDocumentField`.
-->
<script lang="ts">
  import type { ExpressionLabels, ExpressionRule } from '@/lib/api/wasm'
  import { authState } from '@/lib/app/auth.svelte'
  import { pagePropertiesState } from '@/lib/app/pageProperties.svelte'
  import { pluginCatalogState } from '@/lib/app/pluginCatalog.svelte'
  import ExpressionDocumentField from '@/lib/components/automations/ExpressionDocumentField.svelte'
  import { type ExpressionValues, valueNames } from '@/lib/components/automations/expressionValues'
  import Icon from '@/lib/components/common/Icon.svelte'
  import { type DslType, typeLabel } from '@/lib/models/automations'
  import { compileSlotToXml } from '@/lib/models/flowCompile'
  import {
    type FlowGraph,
    isTypeCompatible,
    type LiteralValueType,
    resolveValueRefType,
    type SlotValue,
    type ValueRef,
    valueRefLabel,
  } from '@/lib/models/flowGraph'
  import { memberDisplayName } from '@/lib/models/users'
  import { parseDroppedValueRef } from './DataPillDrawer.svelte'
  import TemplatePillInput from './TemplatePillInput.svelte'

  export interface FlowExpressionContext {
    env: Record<string, DslType>
    labels: ExpressionLabels
    rule: ExpressionRule
    item: string
  }

  interface Props {
    value: SlotValue
    label: string
    expectedType: DslType | null
    values: ExpressionValues
    graph: FlowGraph
    exprContext: FlowExpressionContext
    disabled?: boolean
    allowTemplate?: boolean
    allowClear?: boolean
    placeholder?: string
    onchange: (next: SlotValue) => void
    onactivate?: (insert: (ref: ValueRef) => void, expected: DslType | null, label: string) => void
  }

  let {
    value,
    label,
    expectedType,
    values,
    graph,
    exprContext,
    disabled = false,
    allowTemplate = false,
    allowClear = false,
    placeholder = '',
    onchange,
    onactivate,
  }: Props = $props()

  const uid = $props.id()
  const names = $derived(valueNames(values))
  let dragOver = $state(false)
  let templateInput = $state<TemplatePillInput | null>(null)

  const literalType = $derived.by((): LiteralValueType => {
    if (expectedType && expectedType.type !== 'any') {
      switch (expectedType.type) {
        case 'integer':
          return 'integer'
        case 'float':
          return 'float'
        case 'boolean':
          return 'boolean'
        case 'time':
          return 'date'
        case 'user':
          return 'user'
        default:
          return 'string'
      }
    }
    if (value.kind === 'literal') return value.valueType
    return 'string'
  })

  function matchingLiteralValue(target: LiteralValueType): string {
    if (value.kind !== 'literal') return ''
    if (value.valueType === target) return String(value.value)
    if (
      (target === 'float' && value.valueType === 'integer') ||
      (target === 'integer' && value.valueType === 'float')
    ) {
      return String(value.value)
    }
    return ''
  }

  type Mode = 'value' | 'template' | 'clear' | 'expr'

  const activeMode = $derived.by((): Mode => {
    if (value.kind === 'expr') return 'expr'
    if (value.kind === 'template') return 'template'
    if (value.kind === 'clear') return 'clear'
    return 'value'
  })

  function activateForPill(): void {
    onactivate?.(
      (ref) => {
        if (value.kind === 'template' && templateInput) {
          templateInput.insertRef(ref)
        } else {
          onchange({ kind: 'ref', ref })
        }
      },
      expectedType,
      label,
    )
  }

  function switchMode(mode: Mode): void {
    if (disabled || mode === activeMode) return
    if (mode === 'expr') {
      const seeded =
        value.kind === 'empty'
          ? ''
          : compileSlotToXml(value, graph, pluginCatalogState.catalog)
      onchange({ kind: 'expr', xml: seeded })
    } else if (mode === 'template') {
      const seed =
        value.kind === 'literal' && typeof value.value === 'string'
          ? [{ kind: 'text' as const, text: value.value }]
          : value.kind === 'ref'
            ? [{ kind: 'ref' as const, ref: value.ref }]
            : [{ kind: 'text' as const, text: '' }]
      onchange({ kind: 'template', segments: seed })
    } else if (mode === 'clear') {
      onchange({ kind: 'clear' })
    } else {
      onchange({ kind: 'empty' })
    }
  }

  function handleLiteralChange(raw: string | boolean): void {
    if (literalType === 'boolean') {
      onchange({ kind: 'literal', valueType: 'boolean', value: Boolean(raw) })
      return
    }
    const text = String(raw)
    if (text === '' && literalType !== 'string') {
      onchange({ kind: 'empty' })
      return
    }
    if (literalType === 'integer') {
      const n = Number.parseInt(text, 10)
      onchange(
        Number.isFinite(n)
          ? { kind: 'literal', valueType: 'integer', value: n }
          : { kind: 'empty' },
      )
      return
    }
    if (literalType === 'float') {
      const n = Number.parseFloat(text)
      onchange(
        Number.isFinite(n)
          ? { kind: 'literal', valueType: 'float', value: n }
          : { kind: 'empty' },
      )
      return
    }
    onchange({ kind: 'literal', valueType: literalType, value: text })
  }

  function handleDragOver(event: DragEvent): void {
    if (disabled || activeMode === 'expr' || activeMode === 'clear') return
    event.preventDefault()
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
    dragOver = true
  }

  function handleDrop(event: DragEvent): void {
    dragOver = false
    if (disabled || activeMode === 'expr' || activeMode === 'clear') return
    const raw =
      event.dataTransfer?.getData('application/x-planrs-pill') ||
      event.dataTransfer?.getData('text/plain') ||
      ''
    const ref = parseDroppedValueRef(raw)
    if (!ref) return
    event.preventDefault()
    if (value.kind === 'template' && templateInput) {
      templateInput.insertRef(ref)
    } else {
      onchange({ kind: 'ref', ref })
    }
  }
</script>

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
  class="flow-field flow-drop-target"
  class:drag-over={dragOver}
  ondragover={handleDragOver}
  ondragleave={() => (dragOver = false)}
  ondrop={handleDrop}
>
  <div class="flow-inspector-section-head">
    <label for={`${uid}-input`}>{label}</label>
    <div class="flow-mode-tabs" role="group" aria-label={`${label} input mode`}>
      <button
        type="button"
        class="flow-mode-tab"
        aria-pressed={activeMode === 'value' ? 'true' : 'false'}
        {disabled}
        onclick={() => switchMode('value')}
      >
        Value
      </button>
      {#if allowTemplate}
        <button
          type="button"
          class="flow-mode-tab"
          aria-pressed={activeMode === 'template' ? 'true' : 'false'}
          {disabled}
          onclick={() => switchMode('template')}
        >
          Template
        </button>
      {/if}
      {#if allowClear}
        <button
          type="button"
          class="flow-mode-tab"
          aria-pressed={activeMode === 'clear' ? 'true' : 'false'}
          {disabled}
          onclick={() => switchMode('clear')}
        >
          Clear
        </button>
      {/if}
      <button
        type="button"
        class="flow-mode-tab"
        aria-pressed={activeMode === 'expr' ? 'true' : 'false'}
        {disabled}
        onclick={() => switchMode('expr')}
      >
        Expression
      </button>
    </div>
  </div>

  {#if value.kind === 'expr'}
    <ExpressionDocumentField
      value={value.xml}
      env={exprContext.env}
      expected={expectedType}
      item={exprContext.item}
      labels={exprContext.labels}
      rule={exprContext.rule}
      {values}
      {names}
      users={pagePropertiesState.propertyUserOptions}
      currentUser={authState.currentUserSummary}
      {disabled}
      ariaLabel={`${label} expression`}
      placeholder={placeholder || 'Write expression…'}
      onchange={(xml) => onchange({ kind: 'expr', xml })}
    />
  {:else if value.kind === 'clear'}
    <p class="muted small" style="margin: 0;">Clears the target value (sets it to empty).</p>
  {:else if value.kind === 'template'}
    <TemplatePillInput
      bind:this={templateInput}
      id={`${uid}-input`}
      segments={value.segments}
      {values}
      {graph}
      ariaLabel={label}
      {disabled}
      onchange={(segments) => onchange({ kind: 'template', segments })}
      onfocusfield={activateForPill}
      ondropref={parseDroppedValueRef}
    />
  {:else if value.kind === 'ref'}
    {@const refType = resolveValueRefType(value.ref, graph, values, pluginCatalogState.catalog)}
    {@const refCompatible = isTypeCompatible(refType, expectedType)}
    {@const refTypeText = typeLabel(refType)}
    <div class="flow-field-row">
      <button
        type="button"
        id={`${uid}-input`}
        class="flow-data-pill"
        class:compatible={refCompatible}
        class:incompatible={!refCompatible}
        {disabled}
        title={!refCompatible && expectedType
          ? `Type mismatch: ${valueRefLabel(value.ref, values, graph)} is ${refTypeText}, expected ${typeLabel(expectedType)}`
          : undefined}
        aria-label={!refCompatible && expectedType
          ? `${label}: bound to ${valueRefLabel(value.ref, values, graph)} (${refTypeText} — incompatible, expects ${typeLabel(expectedType)}). Click to replace with a Data Pill.`
          : `${label}: bound to ${valueRefLabel(value.ref, values, graph)} (${refTypeText}). Click to replace with a Data Pill.`}
        onfocus={activateForPill}
        onclick={activateForPill}
      >
        <span>{valueRefLabel(value.ref, values, graph)}</span>
        {#if refType.type !== 'any'}
          <span class="flow-data-pill-type">{refTypeText}</span>
        {/if}
      </button>
      {#if !disabled}
        <button
          type="button"
          class="flow-node-action-btn"
          aria-label={`Clear ${label} binding`}
          title="Switch to literal input"
          onclick={() => onchange({ kind: 'empty' })}
        >
          <Icon name="close" size={12} />
        </button>
      {/if}
    </div>
  {:else if literalType === 'boolean'}
    <div class="flow-field-row">
      <select
        id={`${uid}-input`}
        aria-label={label}
        {disabled}
        value={matchingLiteralValue('boolean')}
        onfocus={activateForPill}
        onchange={(event) => {
          const v = event.currentTarget.value
          if (v === '') onchange({ kind: 'empty' })
          else handleLiteralChange(v === 'true')
        }}
      >
        <option value="">Choose true or false…</option>
        <option value="true">True</option>
        <option value="false">False</option>
      </select>
    </div>
  {:else if literalType === 'user'}
    <select
      id={`${uid}-input`}
      aria-label={label}
      {disabled}
      value={matchingLiteralValue('user')}
      onfocus={activateForPill}
      onchange={(event) => handleLiteralChange(event.currentTarget.value)}
    >
      <option value="">Pick a member…</option>
      {#each pagePropertiesState.propertyUserOptions as user (user.id)}
        <option value={user.id}>{memberDisplayName(user)} (@{user.username})</option>
      {/each}
    </select>
  {:else if literalType === 'date'}
    <input
      id={`${uid}-input`}
      type="date"
      aria-label={label}
      {disabled}
      value={matchingLiteralValue('date')}
      onfocus={activateForPill}
      oninput={(event) => handleLiteralChange(event.currentTarget.value)}
    />
  {:else if literalType === 'integer' || literalType === 'float'}
    <input
      id={`${uid}-input`}
      type="number"
      step={literalType === 'integer' ? '1' : 'any'}
      aria-label={label}
      {disabled}
      placeholder={placeholder || 'Enter number or click a Data Pill…'}
      value={matchingLiteralValue(literalType)}
      onfocus={activateForPill}
      oninput={(event) => handleLiteralChange(event.currentTarget.value)}
    />
  {:else}
    <input
      id={`${uid}-input`}
      type="text"
      aria-label={label}
      {disabled}
      placeholder={placeholder || 'Type a value or click/drop a Data Pill…'}
      value={matchingLiteralValue('string')}
      onfocus={activateForPill}
      oninput={(event) => handleLiteralChange(event.currentTarget.value)}
    />
  {/if}
</div>
