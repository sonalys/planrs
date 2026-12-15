<script lang="ts">
  import Icon from '@/lib/components/common/Icon.svelte'
  import type { DslType } from '@/lib/models/automations/automations'
  import { compactTypeLabel } from '@/lib/models/automations/flowGraph'
  import TransformWiredPortPill from './TransformWiredPortPill.svelte'
  import type { WiredPortInfo } from './transformFormHelpers'

  interface Props {
    label: string
    description?: string
    portLabel?: string
    wired: WiredPortInfo | readonly WiredPortInfo[] | null
    expectedType?: DslType | null
    multiple?: boolean
    incompatible?: boolean
    isItemIncompatible?: (item: WiredPortInfo) => boolean
    disabled?: boolean
    buttonLabel?: string
    addAnotherLabel?: string
    emptyText?: string
    onselectnode?: (nodeId: string) => void
    ondisconnect?: (edgeId: string) => void
    onconnect?: (anchor: HTMLElement) => void
  }

  let {
    label,
    description,
    portLabel,
    wired,
    expectedType = null,
    multiple = false,
    incompatible = false,
    isItemIncompatible,
    disabled = false,
    buttonLabel = 'Connect a value',
    addAnotherLabel = 'Add another',
    emptyText = 'Not connected',
    onselectnode,
    ondisconnect,
    onconnect,
  }: Props = $props()

  const resolvedPortLabel = $derived(portLabel ?? label)
  const wiredItems = $derived<readonly WiredPortInfo[]>(
    Array.isArray(wired) ? wired : wired ? [wired] : [],
  )
  const canAppendAnother = $derived(
    multiple &&
      wiredItems.length > 0 &&
      !wiredItems.some((item) => item.type.type === 'nothing'),
  )
</script>

<div class="flow-field">
  <div class="flow-inspector-section-head">
    <span class="flow-field-label">{label}</span>
    {#if (wiredItems.length === 0 || multiple) && expectedType && expectedType.type !== 'any'}
      <span class="flow-type-badge">{compactTypeLabel(expectedType)}</span>
    {/if}
  </div>
  {#if description}
    <span class="muted small">{description}</span>
  {/if}
  {#if wiredItems.length > 0}
    {#each wiredItems as item (item.edgeId)}
      <TransformWiredPortPill
        wired={item}
        portLabel={resolvedPortLabel}
        incompatible={isItemIncompatible ? isItemIncompatible(item) : incompatible}
        {disabled}
        {onselectnode}
        {ondisconnect}
      />
    {/each}
    {#if canAppendAnother && !disabled && onconnect}
      <div>
        <button
          type="button"
          class="secondary small"
          aria-label={`Add another value to ${resolvedPortLabel}`}
          onclick={(event) => onconnect(event.currentTarget)}
        >
          <Icon name="plus" size={12} /> {addAnotherLabel}
        </button>
      </div>
    {/if}
  {:else if !disabled && onconnect}
    <div>
      <button
        type="button"
        class="secondary small"
        aria-label={`Connect a value to ${resolvedPortLabel}`}
        onclick={(event) => onconnect(event.currentTarget)}
      >
        <Icon name="plus" size={12} /> {buttonLabel}
      </button>
    </div>
  {:else}
    <span class="muted small">{emptyText}</span>
  {/if}
</div>
