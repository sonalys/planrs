<script lang="ts">
  import Icon from "@/lib/components/common/Icon.svelte";
  import MemberAvatar from "@/lib/components/common/MemberAvatar.svelte";
  import {
    formatTraceDuration,
    type TraceStepStatus,
  } from "@/lib/models/automations/automations";
  import {
    compactTypeLabel,
    type NodePort,
  } from "@/lib/models/automations/flowGraph";
  import {
    type FlowNodeLod,
    GATE_HEADER_HEIGHT,
    MAP_SUMMARY_HEIGHT,
    NODE_HEADER_HEIGHT,
    NODE_PAD_BOTTOM,
    NODE_PORT_Y,
    PORT_ROW_HEIGHT,
  } from "@/lib/models/automations/flowLayout";
  import FlowIcon, { type FlowIconName } from "./FlowIcon.svelte";
  import FlowPort from "./FlowPort.svelte";
  import FlowRefText from "./FlowRefText.svelte";
  import type {
    FlowCardCategory,
    FlowPortVisualState,
    FlowRemoteSelector,
  } from "./flowCardTypes";

  interface Props {
    id: string;
    category: FlowCardCategory;
    variant?: "standard" | "value" | "gate";
    anchor?: "start" | "end" | "input" | null;
    isMapList?: boolean;
    mapSummary?: string | null;
    canOpenMap?: boolean;
    openMapDisabledHint?: string | null;
    heroTransitionName?: string | null;
    icon: FlowIconName;
    kindLabel: string;
    title: string;
    summary: string;
    outputTypeLabel?: string | null;
    outputTypeTitle?: string | null;
    valueTypeName?: string | null;
    x: number;
    y: number;
    width: number;
    height: number;
    portY?: number;
    ports: readonly NodePort[];
    portStates?: Readonly<Record<string, FlowPortVisualState>>;
    errorPorts?: Readonly<Record<string, string>>;
    selected: boolean;
    focused: boolean;
    canEdit: boolean;
    errorCount?: number;
    errorSummary?: string | null;
    errorRelated?: boolean;
    errorFocused?: boolean;
    warningText?: string | null;
    collisionText?: string | null;
    remoteSelectors?: readonly FlowRemoteSelector[];
    remoteSelectorScale?: number;
    remoteEditingInside?: readonly FlowRemoteSelector[];
    traceActive?: boolean;
    traceVisited?: boolean;
    traceStatus?: TraceStepStatus | null;
    traceDurationUs?: number | null;
    traceFocused?: boolean;
    lod?: FlowNodeLod;
    onlyCompatiblePorts?: boolean;
    onselect: (id: string) => void;

    onedit?: (id: string) => void;
    onopenmap?: (id: string) => void;
    onfocus?: (id: string) => void;
    onrenameport?: (nodeId: string, portId: string, name: string) => void;
    onpointerdragstart?: (id: string, event: PointerEvent) => void;
    onportpointerdown?: (
      nodeId: string,
      port: NodePort,
      event: PointerEvent,
    ) => void;
    onportclick?: (nodeId: string, port: NodePort, event: MouseEvent) => void;
    onhover?: (id: string | null) => void;
    onkeydown?: (id: string, event: KeyboardEvent) => void;
  }

  let {
    id,
    category,
    variant = "standard",
    anchor = null,
    isMapList = false,
    mapSummary = null,
    canOpenMap = true,
    openMapDisabledHint = null,
    heroTransitionName = null,
    icon,
    kindLabel,
    title,
    summary,
    outputTypeLabel = null,
    outputTypeTitle = null,
    valueTypeName = null,
    x,
    y,
    width,
    height,
    portY = NODE_PORT_Y,
    ports,
    portStates = {},
    errorPorts = {},
    selected,
    focused,
    canEdit,
    errorCount = 0,
    errorSummary = null,
    errorRelated = false,
    errorFocused = false,
    warningText = null,
    collisionText = null,
    remoteSelectors = [],
    remoteSelectorScale = 1,
    remoteEditingInside = [],
    traceActive = false,
    traceVisited = false,
    traceStatus = null,
    traceDurationUs = null,
    traceFocused = false,
    lod = "full",
    onlyCompatiblePorts = false,
    onselect,
    onedit,
    onopenmap,
    onfocus,
    onrenameport,
    onpointerdragstart,
    onportpointerdown,
    onportclick,
    onhover,
    onkeydown,
  }: Props = $props();

  const EMPTY_VISIBLE_PORTS: readonly NodePort[] = [];
  const inPorts = $derived(
    lod === "full" ? ports.filter((p) => p.side === "in") : EMPTY_VISIBLE_PORTS,
  );
  const outPorts = $derived(
    lod === "full"
      ? ports.filter((p) => p.side === "out")
      : EMPTY_VISIBLE_PORTS,
  );
  const rowCount = $derived(
    lod === "full" ? Math.max(1, inPorts.length, outPorts.length) : 0,
  );
  const visiblePorts = $derived.by<readonly NodePort[]>(() => {
    if (lod === "full") return ports;
    if (!onlyCompatiblePorts) return EMPTY_VISIBLE_PORTS;
    const out: NodePort[] = [];
    for (let i = 0; i < ports.length; i += 1) {
      const port = ports[i];
      const st = portStates[portStateKey(port)];
      if (st === "compatible" || st === "active") out.push(port);
    }
    return out.length > 0 ? out : EMPTY_VISIBLE_PORTS;
  });

  function handleHeaderPointerDown(event: PointerEvent): void {
    if ((event.target as Element | null)?.closest("button")) return;
    if (canEdit && onpointerdragstart) onpointerdragstart(id, event);
  }

  const accessibleName = $derived.by(() => {
    const parts = [`${kindLabel}: ${title}`];
    if (summary && summary !== title) parts.push(summary);
    if (outputTypeLabel) parts.push(`type ${outputTypeLabel}`);
    if (errorCount > 0) {
      const countText = errorCount === 1 ? "1 error" : `${errorCount} errors`;
      parts.push(errorSummary ? `${countText}: ${errorSummary}` : countText);
    }
    if (collisionText) parts.push(collisionText);
    else if (warningText) parts.push(warningText);
    if (remoteSelectors.length > 0) {
      parts.push(
        `Selected by ${remoteSelectors.map((s) => s.name).join(", ")}`,
      );
    }
    if (remoteEditingInside.length > 0) {
      parts.push(
        `Editing inside: ${remoteEditingInside.map((s) => s.name).join(", ")}`,
      );
    }
    if (isMapList && !canOpenMap && openMapDisabledHint) {
      parts.push(openMapDisabledHint);
    }
    if (traceActive) {
      if (traceStatus === "error") parts.push("Trace failed");
      else if (traceStatus === "skipped") parts.push("Trace skipped");
      else if (traceVisited) parts.push("Visited in trace");
      if (traceDurationUs !== null) {
        parts.push(`Duration ${formatTraceDuration(traceDurationUs)}`);
      }
    }
    return parts.join(". ");
  });

  function activateOpenMap(): void {
    if (!isMapList || !canOpenMap) return;
    onopenmap?.(id);
  }

  function portStateKey(port: NodePort): string {
    return `${port.side}:${port.id}`;
  }

  function handleKeyDown(event: KeyboardEvent): void {
    if (event.target !== event.currentTarget) return;
    if (event.key === "Enter") {
      event.preventDefault();
      if (isMapList && canOpenMap) {
        activateOpenMap();
      } else if (onedit) {
        onedit(id);
      } else {
        onselect(id);
      }
      return;
    }
    if (event.key === "F2") {
      event.preventDefault();
      if (onedit) onedit(id);
      else onselect(id);
      return;
    }
    if (event.key === " ") {
      event.preventDefault();
      return;
    }
    onkeydown?.(id, event);
  }

  function handleKeyUp(event: KeyboardEvent): void {
    if (event.target !== event.currentTarget) return;
    if (event.key === " ") {
      event.preventDefault();
      onselect(id);
    }
  }
</script>

<div
  class="flow-node flow-node-card"
  class:flow-node-value={variant === "value"}
  class:flow-node-gate={variant === "gate"}
  class:flow-node-anchor={Boolean(anchor)}
  class:flow-node-map-card={isMapList}
  class:draggable-card={lod !== "full" && canEdit && Boolean(onpointerdragstart)}
  class:selected
  class:has-error={errorCount > 0 || errorRelated}
  class:error-focused={errorFocused}
  class:collision={Boolean(collisionText)}
  class:remote-selected={remoteSelectors.length > 0}
  class:trace-visited={traceActive && traceVisited}
  class:trace-dimmed={traceActive && !traceVisited}
  class:trace-ok={traceActive && traceStatus === "ok"}
  class:trace-error={traceActive && traceStatus === "error"}
  class:trace-skipped={traceActive && traceStatus === "skipped"}
  class:trace-focused={traceActive && traceFocused}
  data-node-id={id}
  data-category={category}
  data-lod={lod}
  data-anchor={anchor ?? undefined}
  data-value-type={valueTypeName ?? undefined}
  data-trace-status={traceActive
    ? (traceStatus ?? (traceVisited ? "visited" : "unvisited"))
    : undefined}
  role="gridcell"
  tabindex={focused ? 0 : -1}
  aria-selected={selected ? "true" : "false"}
  aria-label={accessibleName}
  title={lod !== "full" ? (summary || title) : undefined}
  style:left={`${x}px`}
  style:top={`${y}px`}
  style:width={`${width}px`}
  style:height={`${height}px`}
  style:--flow-port-y={`${portY}px`}
  style:view-transition-name={heroTransitionName ?? undefined}
  onpointerdown={(event) => {
    if (lod !== "full") handleHeaderPointerDown(event);
  }}
  onclick={(event) => {
    event.stopPropagation();
    onselect(id);
  }}
  ondblclick={(event) => {
    if (!isMapList) return;
    if (
      (event.target as HTMLElement | null)?.closest(".flow-port, button, input")
    )
      return;
    event.stopPropagation();
    activateOpenMap();
  }}
  onfocus={() => onfocus?.(id)}
  onmouseenter={() => onhover?.(id)}
  onmouseleave={() => onhover?.(null)}
  onkeydown={handleKeyDown}
  onkeyup={handleKeyUp}
>
  {#if traceActive && (traceDurationUs !== null || traceStatus !== null)}
    <span
      class="flow-trace-badge"
      data-status={traceStatus ?? "ok"}
      aria-hidden="true"
    >
      {#if traceStatus === "error"}
        <Icon name="alert-circle" size={10} />
      {:else if traceStatus === "skipped"}
        <Icon name="clock" size={10} />
      {:else}
        <Icon name="timer" size={10} />
      {/if}
      <span>
        {traceDurationUs !== null
          ? formatTraceDuration(traceDurationUs)
          : traceStatus === "error"
            ? "Error"
            : traceStatus === "skipped"
              ? "Skipped"
              : "Ran"}
      </span>
    </span>
  {/if}

  {#if remoteSelectors.length > 0}
    {#each remoteSelectors as selector, ring (selector.clientId)}
      <span
        class="flow-remote-ring"
        aria-hidden="true"
        style:--person={selector.color}
        style:--ring={ring}
      ></span>
    {/each}
    <div
      class="flow-remote-selectors"
      aria-hidden="true"
      style:--flow-inverse={String(remoteSelectorScale)}
    >
      {#each remoteSelectors as selector (selector.clientId)}
        <span
          class="flow-remote-selector-chip"
          data-flow-remote-selection={selector.name}
          style:background={selector.color}
        >
          <span class="flow-remote-pointer-avatar">
            <MemberAvatar name={selector.name} avatarUrl={selector.avatar} />
          </span>
          <span>{selector.name}</span>
        </span>
      {/each}
    </div>
  {/if}

  {#each visiblePorts as port (`${port.side}:${port.id}`)}
    {@const portKey = portStateKey(port)}
    {@const portState = portStates[portKey]}
    <FlowPort
      nodeId={id}
      nodeTitle={title}
      {port}
      state={portState}
      hasError={Boolean(errorPorts[portKey])}
      errorText={errorPorts[portKey] ?? null}
      {canEdit}
      tabbable={focused ||
        selected ||
        portState === "compatible" ||
        portState === "active"}
      onpointerdown={onportpointerdown}
      onclick={onportclick}
    />
  {/each}

  {#if lod === "skeleton"}
    <div
      class="flow-node-header flow-node-skeleton-body"
      class:draggable={canEdit && Boolean(onpointerdragstart)}
    >
      <span class="flow-node-skeleton-bar" aria-hidden="true"></span>
    </div>
  {:else if lod === "compact"}
    <div
      class="flow-node-header flow-node-compact-body"
      class:draggable={canEdit && Boolean(onpointerdragstart)}
    >
      <span
        class="flow-node-title"
        class:has-error={errorCount > 0}
        title={summary || title}
      >
        {title}
      </span>
    </div>
  {:else if variant === "value"}
    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <div
      class="flow-node-header flow-value-card-inner"
      class:draggable={canEdit && Boolean(onpointerdragstart)}
      onpointerdown={(event) => {
        if ((event.target as HTMLElement).closest("button")) return;
        if (canEdit && onpointerdragstart) onpointerdragstart(id, event);
      }}
    >
      <span class="flow-node-icon flow-value-icon">
        <FlowIcon name={icon} size={14} />
      </span>
      <span class="flow-node-title-wrap">
        <span class="flow-node-kind-row">
          <span class="flow-node-kind">{kindLabel}</span>
          {#if outputTypeLabel}
            <span
              class="flow-type-badge"
              title={`Type: ${outputTypeTitle || outputTypeLabel}`}
            >
              {outputTypeLabel}
            </span>
          {/if}
        </span>
        <span
          class="flow-node-title"
          class:has-error={errorCount > 0 &&
            Object.keys(errorPorts).length === 0}
          title={summary || title}
        >
          <FlowRefText text={summary || title} />
        </span>
      </span>
    </div>
  {:else if variant === "gate"}
    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <div
      class="flow-node-header flow-gate-header"
      class:draggable={canEdit && Boolean(onpointerdragstart)}
      style:height={`calc(${GATE_HEADER_HEIGHT}px - var(--flow-border-top, 1px))`}
      onpointerdown={(event) => {
        if ((event.target as HTMLElement).closest("button")) return;
        if (canEdit && onpointerdragstart) onpointerdragstart(id, event);
      }}
    >
      <span class="flow-gate-badge">{kindLabel}</span>
      <span
        class="flow-gate-title"
        class:has-error={errorCount > 0 && Object.keys(errorPorts).length === 0}
        {title}
      >
        {title}
      </span>
    </div>

    <div class="flow-node-ports" style:padding-bottom={`${NODE_PAD_BOTTOM}px`}>
      {#each inPorts as inPort, idx (inPort.id)}
        <div class="flow-port-row" style:height={`${PORT_ROW_HEIGHT}px`}>
          <span
            class="flow-port-label flow-port-label-in"
            class:is-add={inPort.id === "in:add"}
            class:has-error={Boolean(errorPorts[portStateKey(inPort)])}
          >
            {inPort.id === "in:add" ? "+ Add" : inPort.label}
          </span>
          {#if idx === Math.floor(inPorts.length / 2) && outPorts[0]}
            <span
              class="flow-port-label flow-port-label-out"
              class:has-error={Boolean(errorPorts[portStateKey(outPorts[0])])}
            >
              {outPorts[0].label}
            </span>
          {/if}
        </div>
      {/each}
    </div>
  {:else}
    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <div
      class="flow-node-header"
      class:draggable={canEdit && Boolean(onpointerdragstart)}
      style:height={`calc(${NODE_HEADER_HEIGHT}px - var(--flow-border-top, 1px))`}
      onpointerdown={(event) => {
        if ((event.target as HTMLElement).closest("button")) return;
        if (canEdit && onpointerdragstart) onpointerdragstart(id, event);
      }}
    >
      <span class="flow-node-icon">
        <FlowIcon name={icon} size={15} />
      </span>
      <span class="flow-node-title-wrap">
        <span class="flow-node-kind-row">
          <span class="flow-node-kind">{kindLabel}</span>
          {#if outputTypeLabel}
            <span
              class="flow-type-badge"
              title={category === "trigger"
                ? `Schedule: ${outputTypeTitle || outputTypeLabel}`
                : `Output type: ${outputTypeTitle || outputTypeLabel}`}
            >
              {outputTypeLabel}
            </span>
          {/if}
          {#if collisionText}
            <span class="flow-status-badge warning" title={collisionText}>
              <Icon name="alert-triangle" size={10} />
              <span>Conflict</span>
            </span>
          {:else if warningText}
            <span class="flow-status-badge warning" title={warningText}>
              <Icon name="alert-triangle" size={10} />
              <span>{warningText}</span>
            </span>
          {/if}
        </span>
        <span
          class="flow-node-title"
          class:has-error={errorCount > 0 &&
            Object.keys(errorPorts).length === 0}
          title={summary || title}
        >
          <FlowRefText text={summary || title} />
        </span>
      </span>
      {#if isMapList}
        <span class="flow-map-open-wrap">
          <button
            type="button"
            class="flow-map-open-btn"
            aria-label={`Open ${title} canvas`}
            tabindex={focused || selected ? 0 : -1}
            aria-disabled={!canOpenMap ? "true" : undefined}
            aria-describedby={!canOpenMap && openMapDisabledHint
              ? `${id}-map-hint`
              : undefined}
            title={!canOpenMap && openMapDisabledHint
              ? undefined
              : `Open ${title} canvas`}
            onpointerdown={(event) => event.stopPropagation()}
            onclick={(event) => {
              event.stopPropagation();
              activateOpenMap();
            }}
          >
            <Icon name="expand" size={13} />
          </button>
          {#if !canOpenMap && openMapDisabledHint}
            <span
              role="tooltip"
              id={`${id}-map-hint`}
              class="flow-map-open-tooltip"
            >
              {openMapDisabledHint}
            </span>
          {/if}
        </span>
      {/if}
    </div>

    <div
      class="flow-node-ports"
      class:flow-node-ports-fixed={isMapList}
      style:padding-bottom={`${NODE_PAD_BOTTOM}px`}
    >
      {#each Array.from({ length: rowCount }, (_, i) => i) as idx (idx)}
        {@const leftPort = inPorts[idx]}
        {@const rightPort = outPorts[idx]}
        <div class="flow-port-row" style:height={`${PORT_ROW_HEIGHT}px`}>
          {#if leftPort}
            {@const leftPortError = Boolean(errorPorts[portStateKey(leftPort)])}
            {#if leftPort.editable && canEdit && onrenameport}
              <span
                class="flow-port-label flow-port-label-in"
                class:has-error={leftPortError}
                data-port-kind={leftPort.kind}
              >
                <input
                  type="text"
                  class="flow-port-name-input"
                  value={leftPort.label}
                  autocomplete="off"
                  autocorrect="off"
                  autocapitalize="none"
                  spellcheck={false}
                  placeholder={leftPort.id.startsWith("input:") ||
                  leftPort.id.startsWith("pass:")
                    ? "input_name"
                    : "field_name"}
                  aria-label={leftPort.id.startsWith("input:") ||
                  leftPort.id.startsWith("pass:")
                    ? `Input name for ${leftPort.label || "input"}`
                    : `Field name for ${leftPort.label || "field"}`}
                  onpointerdown={(event) => event.stopPropagation()}
                  onclick={(event) => event.stopPropagation()}
                  onkeydown={(event) => {
                    event.stopPropagation();
                    if (event.isComposing || event.keyCode === 229) return;
                    if (event.key === "Enter" || event.key === "Escape") {
                      event.currentTarget.blur();
                    }
                  }}
                  oninput={(event) =>
                    onrenameport(id, leftPort.id, event.currentTarget.value)}
                />
                {#if !rightPort && leftPort.kind === "data" && leftPort.valueType && leftPort.valueType.type !== "any"}
                  <span class="flow-port-type">
                    {compactTypeLabel(leftPort.valueType)}
                  </span>
                {/if}
              </span>
            {:else}
              <span
                class="flow-port-label flow-port-label-in"
                class:is-add={leftPort.id === "field:__add__" ||
                  leftPort.id === "input:__add__" ||
                  leftPort.id === "pass:__add__"}
                class:has-error={leftPortError}
                data-port-kind={leftPort.kind}
              >
                <span>{leftPort.label}</span>
                {#if leftPort.kind === "data" && leftPort.valueType && leftPort.valueType.type !== "any"}
                  <span class="flow-port-type">
                    {compactTypeLabel(leftPort.valueType)}
                  </span>
                {/if}
              </span>
            {/if}
          {:else}
            <span></span>
          {/if}
          {#if rightPort}
            <span
              class="flow-port-label flow-port-label-out"
              class:solo={!leftPort}
              class:has-error={Boolean(errorPorts[portStateKey(rightPort)])}
              data-port-kind={rightPort.kind}
            >
              {#if rightPort.kind === "data" && rightPort.valueType && rightPort.valueType.type !== "any"}
                <span class="flow-port-type">
                  {compactTypeLabel(rightPort.valueType)}
                </span>
              {/if}
              <span>{rightPort.label}</span>
            </span>
          {/if}
        </div>
      {/each}
    </div>

    {#if isMapList}
      <div
        class="flow-map-card-footer"
        style:min-height={`${MAP_SUMMARY_HEIGHT - 1}px`}
      >
        <span class="flow-map-card-summary" title={mapSummary ?? undefined}>
          {mapSummary || "Each item"}
        </span>

        {#if remoteEditingInside.length > 0}
          <span
            class="flow-map-inside-avatars"
            title={`Editing inside: ${remoteEditingInside.map((s) => s.name).join(", ")}`}
            aria-label={`Editing inside: ${remoteEditingInside.map((s) => s.name).join(", ")}`}
          >
            {#each remoteEditingInside.slice(0, 3) as editor (editor.clientId)}
              <span
                class="flow-map-inside-avatar"
                data-map-inside-editor={editor.name}
                style:border-color={editor.color}
              >
                <MemberAvatar name={editor.name} avatarUrl={editor.avatar} />
              </span>
            {/each}
          </span>
        {/if}
      </div>
    {/if}
  {/if}
</div>
