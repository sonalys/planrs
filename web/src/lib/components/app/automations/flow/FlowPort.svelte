<script lang="ts">
  import {
    flowTypeLabel,
    type NodePort,
  } from "@/lib/models/automations/flowGraph";
  import type { FlowPortVisualState } from "./flowCardTypes";

  interface Props {
    nodeId: string;
    nodeTitle: string;
    port: NodePort;
    state?: FlowPortVisualState;
    hasError?: boolean;
    errorText?: string | null;
    canEdit: boolean;

    tabbable?: boolean;
    onpointerdown?: (
      nodeId: string,
      port: NodePort,
      event: PointerEvent,
    ) => void;
    onclick?: (nodeId: string, port: NodePort, event: MouseEvent) => void;
  }

  let {
    nodeId,
    nodeTitle,
    port,
    state,
    hasError = false,
    errorText = null,
    canEdit,
    tabbable = true,
    onpointerdown,
    onclick,
  }: Props = $props();

  const ariaLabel = $derived.by(() => {
    const dir = port.side === "in" ? "Input port" : "Output port";
    const typeText = port.valueType
      ? ` (${flowTypeLabel(port.valueType)})`
      : "";
    const errSuffix = hasError && errorText ? `. Error: ${errorText}` : "";
    return `${nodeTitle} ${dir}: ${port.label}${typeText}${errSuffix}`;
  });
</script>

<button
  type="button"
  class="flow-port"
  class:flow-port-in={port.side === "in"}
  class:flow-port-out={port.side === "out"}
  class:flow-port-bool={port.kind === "bool"}
  class:flow-port-data={port.kind === "data"}
  class:port-compatible={state === "compatible"}
  class:port-incompatible={state === "incompatible"}
  class:port-active={state === "active"}
  class:port-error={hasError}
  data-port-node-id={nodeId}
  data-port-id={port.id}
  data-port-side={port.side}
  data-port-kind={port.kind}
  data-port-type={port.valueType?.type ?? ""}
  style:--flow-port-y={`${port.offsetY}px`}
  aria-label={ariaLabel}
  tabindex={canEdit && tabbable ? 0 : -1}
  disabled={!canEdit}
  onpointerdown={(event) => {
    event.stopPropagation();
    if (canEdit && onpointerdown) onpointerdown(nodeId, port, event);
  }}
  onclick={(event) => {
    event.stopPropagation();
    if (canEdit && onclick) onclick(nodeId, port, event);
  }}
></button>
