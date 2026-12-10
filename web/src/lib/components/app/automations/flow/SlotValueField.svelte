<!--
  @component
  Typed `SlotValue` input editor shared across Condition, Transform, Action,
  and Plugin Call forms (DR-0077, FR-AUTO-230, FR-AUTO-233).
  Supports literal entry matched to `expectedType`, wire-driven Value block
  spawning via `onconnectvalue`, visual `TemplatePillInput`, Clear `()`, and a
  per-field `"Expression"` escape hatch backed by `ExpressionDocumentField`.
-->
<script lang="ts">
  import type { ExpressionLabels, ExpressionRule } from '@/lib/api/wasm'
  import { authState } from '@/lib/app/core/auth.svelte'
  import { pagePropertiesState } from '@/lib/app/page/pageProperties.svelte'
  import { pluginCatalogState } from '@/lib/app/plugins/pluginCatalog.svelte'
  import ExpressionDocumentField from '@/lib/components/app/automations/ExpressionDocumentField.svelte'
  import { type ExpressionValues, valueNames } from '@/lib/models/automations/expressionValues'
  import Icon from '@/lib/components/common/Icon.svelte'
  import SegmentedControl, {
    type SegmentedOption,
  } from '@/lib/components/forms/SegmentedControl.svelte'
  import Select from '@/lib/components/forms/Select.svelte'
  import type { DslType } from '@/lib/models/automations/automations'
  import { compileSlotToXml } from '@/lib/models/automations/flowCompile'
  import {
    compactTypeLabel,
    type DataPill,
    type FlowGraph,
    flowTypeLabel,
    isTypeCompatible,
    type LiteralValueType,
    resolveValueRefType,
    type SlotValue,
    valueRefLabel,
  } from '@/lib/models/automations/flowGraph'
  import { memberDisplayName } from '@/lib/models/workspace/users'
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
    pills?: readonly DataPill[]
    exprContext: FlowExpressionContext
    disabled?: boolean
    allowTemplate?: boolean
    allowClear?: boolean
    placeholder?: string
    onchange: (next: SlotValue) => void
    onconnectvalue?: (anchor: HTMLElement) => void
  }

  let {
    value,
    label,
    expectedType,
    values,
    graph,
    pills = [],
    exprContext,
    disabled = false,
    allowTemplate = false,
    allowClear = false,
    placeholder = '',
    onchange,
    onconnectvalue,
  }: Props = $props()

  const uid = $props.id()
  const names = $derived(valueNames(values))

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
        case 'url':
          return 'url'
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
      (target === 'integer' && value.valueType === 'float') ||
      (target === 'url' && value.valueType === 'string') ||
      (target === 'string' && value.valueType === 'url')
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
  const modeOptions = $derived.by<SegmentedOption<'value' | 'template' | 'clear' | 'expr'>[]>(() => {
    const opts: SegmentedOption<'value' | 'template' | 'clear' | 'expr'>[] = [
      { value: 'value', label: 'Value' },
    ]
    if (allowTemplate) opts.push({ value: 'template', label: 'Template' })
    if (allowClear) opts.push({ value: 'clear', label: 'Clear' })
    opts.push({ value: 'expr', label: 'Expression' })
    return opts
  })
</script>

<div class="flow-field">
  <div class="flow-inspector-section-head">
    <label for={`${uid}-input`}>{label}</label>
    <SegmentedControl
      value={activeMode}
      options={modeOptions}
      ariaLabel={`${label} input mode`}
      {disabled}
      onchange={switchMode}
    />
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
      id={`${uid}-input`}
      segments={value.segments}
      {values}
      {graph}
      {pills}
      ariaLabel={label}
      {disabled}
      onchange={(segments) => onchange({ kind: 'template', segments })}
    />
  {:else if value.kind === 'ref'}
    {@const refType = resolveValueRefType(value.ref, graph, values, pluginCatalogState.catalog)}
    {@const refCompatible = isTypeCompatible(refType, expectedType)}
    {@const refTypeText = flowTypeLabel(refType)}
    <div class="flow-field-row">
      <button
        type="button"
        id={`${uid}-input`}
        class="flow-data-pill"
        class:compatible={refCompatible}
        class:incompatible={!refCompatible}
        {disabled}
        title={!refCompatible && expectedType
          ? `Type mismatch: ${valueRefLabel(value.ref, values, graph)} is ${refTypeText}, expected ${flowTypeLabel(expectedType)}`
          : undefined}
        aria-label={!refCompatible && expectedType
          ? `${label}: bound to ${valueRefLabel(value.ref, values, graph)} (${refTypeText} — incompatible, expects ${flowTypeLabel(expectedType)}).`
          : `${label}: bound to ${valueRefLabel(value.ref, values, graph)} (${refTypeText}).`}
        onclick={(event) => onconnectvalue?.(event.currentTarget)}
      >
        <span>{valueRefLabel(value.ref, values, graph)}</span>
        {#if refType.type !== 'any'}
          <span class="flow-data-pill-type" title={refTypeText}>{compactTypeLabel(refType)}</span>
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
      <Select
        id={`${uid}-input`}
        ariaLabel={label}
        {disabled}
        value={matchingLiteralValue('boolean')}
        options={[
          { value: '', label: 'Choose true or false' },
          { value: 'true', label: 'true' },
          { value: 'false', label: 'false' },
        ]}
        onchange={(v) => {
          if (v === '') onchange({ kind: 'empty' })
          else handleLiteralChange(v === 'true')
        }}
      />
    </div>
  {:else if literalType === 'user'}
    <Select
      id={`${uid}-input`}
      ariaLabel={label}
      {disabled}
      value={matchingLiteralValue('user')}
      options={[
        { value: '', label: 'Pick a user' },
        ...pagePropertiesState.propertyUserOptions.map((user) => ({
          value: user.id,
          label: `${memberDisplayName(user)} (@${user.username})`,
        })),
      ]}
      onchange={(v) => handleLiteralChange(v)}
    />
  {:else if literalType === 'date'}
    <input
      id={`${uid}-input`}
      type="date"
      aria-label={label}
      {disabled}
      value={matchingLiteralValue('date')}
      oninput={(event) => handleLiteralChange(event.currentTarget.value)}
    />
  {:else if literalType === 'integer' || literalType === 'float'}
    <input
      id={`${uid}-input`}
      type="number"
      step={literalType === 'integer' ? '1' : 'any'}
      aria-label={label}
      {disabled}
      placeholder={placeholder || 'Enter number or wire a Value block…'}
      value={matchingLiteralValue(literalType)}
      oninput={(event) => handleLiteralChange(event.currentTarget.value)}
    />
  {:else if literalType === 'url'}
    <input
      id={`${uid}-input`}
      type="url"
      inputmode="url"
      aria-label={label}
      {disabled}
      placeholder={placeholder || 'https://example.com'}
      value={matchingLiteralValue('url')}
      oninput={(event) => handleLiteralChange(event.currentTarget.value)}
    />
  {:else}
    <input
      id={`${uid}-input`}
      type="text"
      aria-label={label}
      {disabled}
      placeholder={placeholder || 'Type a value or wire a Value block…'}
      value={matchingLiteralValue('string')}
      oninput={(event) => handleLiteralChange(event.currentTarget.value)}
    />
  {/if}

  {#if !disabled && onconnectvalue && activeMode === 'value'}
    <div>
      <button
        type="button"
        class="secondary small"
        onclick={(event) => onconnectvalue(event.currentTarget)}
      >
        <Icon name="plus" size={12} /> Connect a value
      </button>
    </div>
  {/if}
</div>
