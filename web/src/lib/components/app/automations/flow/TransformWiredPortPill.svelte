<!--
  @component
  Shared wired data-port pill with source navigation and disconnect action for
  `TransformNodeForm` subforms.
-->
<script lang="ts">
  import Icon from '@/lib/components/common/Icon.svelte'
  import { compactTypeLabel, flowTypeLabel } from '@/lib/models/automations/flowGraph'
  import FlowRefText from './FlowRefText.svelte'
  import type { WiredPortInfo } from './transformFormHelpers'

  interface Props {
    wired: WiredPortInfo
    portLabel: string
    incompatible?: boolean
    disabled?: boolean
    onselectnode?: (nodeId: string) => void
    ondisconnect?: (edgeId: string) => void
  }

  let {
    wired,
    portLabel,
    incompatible = false,
    disabled = false,
    onselectnode,
    ondisconnect,
  }: Props = $props()
</script>

<div class="flow-wired-pill-row" class:incompatible>
  <button
    type="button"
    class="flow-wire-target-btn"
    onclick={() => onselectnode?.(wired.fromNodeId)}
  >
    <FlowRefText text={wired.label} />
    <span class="flow-type-badge" title={flowTypeLabel(wired.type)}>
      {compactTypeLabel(wired.type)}
    </span>
  </button>
  {#if !disabled && ondisconnect}
    <button
      type="button"
      class="flow-node-action-btn danger"
      aria-label={`Disconnect ${wired.label} from ${portLabel}`}
      title="Disconnect"
      onclick={() => ondisconnect(wired.edgeId)}
    >
      <Icon name="close" size={13} />
    </button>
  {/if}
</div>
