<!--
  @component
  Searchable typed Data Pill drawer inside the slide-over Node Inspector
  (DR-0076, FR-AUTO-233). Groups pills by Trigger Outputs, Upstream Transform &
  Plugin Call Outputs, Loop Item Fields, Time, and Page Values; highlights
  type-compatible pills for the active field; supports both click-to-insert
  (keyboard accessible) and drag-and-drop, plus a "Browse all values…" bridge
  opening `ValueTreePicker`.
-->
<script module lang="ts">
  import type { ValueRef } from '@/lib/models/flowGraph'

  export const PILL_MIME_TYPE = 'application/x-planrs-pill'

  /** Safely parses a dragged `ValueRef` payload from `DataTransfer`. */
  export function parseDroppedValueRef(raw: string): ValueRef | null {
    if (!raw.trim()) return null
    try {
      const parsed = JSON.parse(raw) as Partial<ValueRef>
      if (
        parsed &&
        typeof parsed === 'object' &&
        (parsed.kind === 'page_value' ||
          parsed.kind === 'item_field' ||
          parsed.kind === 'call_result' ||
          parsed.kind === 'transform_output' ||
          parsed.kind === 'clock')
      ) {
        return parsed as ValueRef
      }
    } catch {
      // Plain text drop that is not a serialized ValueRef.
    }
    return null
  }
</script>

<script lang="ts">
  import { pageBlock } from '@/lib/app/automationValues.svelte'
  import { referenceDisplayAccess } from '@/lib/app/access.svelte'
  import { pagePropertiesState } from '@/lib/app/pageProperties.svelte'
  import { referencesState } from '@/lib/app/references.svelte'
  import type { ExpressionValues } from '@/lib/components/automations/expressionValues'
  import ValueTreePicker from '@/lib/components/automations/ValueTreePicker.svelte'
  import Icon from '@/lib/components/common/Icon.svelte'
  import { type DslType, handleType, typeLabel } from '@/lib/models/automations'
  import { type DataPill, isTypeCompatible } from '@/lib/models/flowGraph'

  interface Props {
    pills: readonly DataPill[]
    values: ExpressionValues
    expectedType: DslType | null
    activeFieldLabel?: string | null
    disabled?: boolean
    oninsert: (pill: DataPill) => void
  }

  let {
    pills,
    values,
    expectedType,
    activeFieldLabel = null,
    disabled = false,
    oninsert,
  }: Props = $props()

  let query = $state('')
  let picker = $state<ValueTreePicker | null>(null)

  const valueLook = $derived({
    documents: pagePropertiesState.propertyDocumentOptions,
    users: pagePropertiesState.propertyUserOptions,
    referenceValues: referencesState.referenceValues,
    referenceAccess: referenceDisplayAccess,
  })

  const filtered = $derived.by(() => {
    const q = query.trim().toLowerCase()
    if (!q) return pills
    return pills.filter(
      (pill) =>
        pill.label.toLowerCase().includes(q) ||
        pill.detail.toLowerCase().includes(q) ||
        pill.typeLabel.toLowerCase().includes(q),
    )
  })

  const GROUP_META: ReadonlyArray<{ id: DataPill['group']; title: string; source: string }> = [
    { id: 'trigger', title: 'Trigger Outputs', source: 'trigger' },
    { id: 'upstream', title: 'Upstream Transforms & Plugins', source: 'transform' },
    { id: 'loop', title: 'Loop Item Fields', source: 'item' },
    { id: 'time', title: 'Time', source: 'time' },
    { id: 'page', title: 'Page Values', source: 'page' },
  ]

  const grouped = $derived(
    GROUP_META.map((meta) => ({
      ...meta,
      items: filtered.filter((pill) => pill.group === meta.id),
    })).filter((entry) => entry.items.length > 0),
  )

  function handleDragStart(pill: DataPill, event: DragEvent): void {
    if (disabled || !event.dataTransfer) return
    event.dataTransfer.effectAllowed = 'copy'
    event.dataTransfer.setData(PILL_MIME_TYPE, JSON.stringify(pill.ref))
    event.dataTransfer.setData('text/plain', pill.label)
  }

  function handleBrowsePick(key: string): void {
    const found = values.values.find((v) => v.node === 'value' && v.key === key)
    if (!found) return
    const variable = values.variables.find((v) => v.key === key)
    const type: DslType = variable ? handleType(variable.handle) : { type: 'any' }
    oninsert({
      id: `browse:${key}`,
      label: `#${found.name}`,
      group: 'page',
      detail: found.path.join(' › ') || 'Page value',
      type,
      typeLabel: typeLabel(type),
      ref: { kind: 'page_value', attrs: found.attrs },
      variableKey: key,
    })
  }
</script>

<section class="flow-pills-drawer" aria-label="Available data pills">
  <div class="flow-inspector-section-head">
    <span class="flow-inspector-label">Available Data</span>
    {#if expectedType && expectedType.type !== 'any'}
      <span class="flow-type-badge" title="Active field expected type">
        expects {typeLabel(expectedType)}
      </span>
    {/if}
  </div>

  {#if activeFieldLabel}
    <p class="muted small" style="margin: 0;">
      Click or drag a pill into <strong>{activeFieldLabel}</strong>.
    </p>
  {/if}

  <div class="flow-pills-search">
    <Icon name="search" size={13} />
    <input
      type="search"
      bind:value={query}
      placeholder="Search values, columns, outputs…"
      aria-label="Search available data"
      autocomplete="off"
    />
  </div>

  <div class="flow-pills-groups">
    {#if grouped.length === 0}
      <p class="muted small" style="margin: 4px 0;">No matching data pills.</p>
    {:else}
      {#each grouped as section (section.id)}
        <div>
          <h3 class="flow-pills-group-title">{section.title}</h3>
          <div class="flow-pills-list">
            {#each section.items as pill (pill.id)}
              {@const compatible = isTypeCompatible(pill.type, expectedType)}
              {@const mismatch = Boolean(expectedType) && !compatible}
              {@const expectedText = expectedType ? typeLabel(expectedType) : ''}
              <button
                type="button"
                class="flow-data-pill"
                class:compatible={Boolean(expectedType) && compatible}
                class:incompatible={mismatch}
                data-source={section.source}
                draggable={!disabled}
                {disabled}
                title={mismatch
                  ? `${pill.detail} (${pill.typeLabel}) — incompatible, expects ${expectedText}`
                  : `${pill.detail} (${pill.typeLabel})`}
                aria-label={mismatch
                  ? `Insert ${pill.label} from ${section.title} (${pill.typeLabel} — incompatible, expects ${expectedText})`
                  : `Insert ${pill.label} from ${section.title} (${pill.typeLabel})`}
                ondragstart={(event) => handleDragStart(pill, event)}
                onclick={() => oninsert(pill)}
              >
                <span>{pill.label}</span>
                <span class="flow-data-pill-type">{pill.typeLabel}</span>
              </button>
            {/each}
          </div>
        </div>
      {/each}
    {/if}
  </div>

  {#if !disabled && values.variables.length > 0}
    <div>
      <button
        type="button"
        class="secondary small"
        onclick={() => void picker?.show()}
      >
        Browse all values…
      </button>
      <ValueTreePicker
        bind:this={picker}
        variables={values.variables}
        blockOf={pageBlock}
        {valueLook}
        buttonless={true}
        onpick={handleBrowsePick}
      />
    </div>
  {/if}
</section>
