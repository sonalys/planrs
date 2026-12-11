<!--
  @component
  Wire-only data-input port field for Flow Inspector forms (`FR-AUTO-294`):
  - When connected, shows the wired source pill (clickable to select the source
    card) and a Disconnect button.
  - When unconnected, shows the expected type badge (if known) and a
    `+ Connect a value` button that opens the canvas value picker to connect an
    existing block or spawn a new visible block.
-->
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
    wired: WiredPortInfo | null
    expectedType?: DslType | null
    incompatible?: boolean
    disabled?: boolean
    buttonLabel?: string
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
    incompatible = false,
    disabled = false,
    buttonLabel = 'Connect a value',
    emptyText = 'Not connected',
    onselectnode,
    ondisconnect,
    onconnect,
  }: Props = $props()

  const resolvedPortLabel = $derived(portLabel ?? label)
</script>

<div class="flow-field">
  <div class="flow-inspector-section-head">
    <span class="flow-field-label">{label}</span>
    {#if !wired && expectedType && expectedType.type !== 'any'}
      <span class="flow-type-badge">{compactTypeLabel(expectedType)}</span>
    {/if}
  </div>
  {#if description}
    <span class="muted small">{description}</span>
  {/if}
  {#if wired}
    <TransformWiredPortPill
      {wired}
      portLabel={resolvedPortLabel}
      {incompatible}
      {disabled}
      {onselectnode}
      {ondisconnect}
    />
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
