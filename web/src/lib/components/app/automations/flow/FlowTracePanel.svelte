<script lang="ts" module>
  import type { TraceStepKind } from "@/lib/models/automations/automations";
  import type { FlowIconName } from "./FlowIcon.svelte";

  export function flowStepIcon(kind: TraceStepKind): FlowIconName {
    switch (kind) {
      case "trigger":
        return "trigger";
      case "read":
        return "value";
      case "condition":
        return "condition";
      case "logic_gate":
      case "invoke":
        return "gate";
      case "transform":
        return "transform";
      case "plugin_query":
      case "call":
        return "plugin";
      case "map_list":
      case "filter_list":
      case "for_each":
        return "loop";
      case "append":
        return "append";
      case "notify":
        return "bell";
      case "set":
      case "write":
        return "set";
    }
  }

  export function flowStepKindLabel(kind: TraceStepKind): string {
    switch (kind) {
      case "trigger":
        return "Trigger";
      case "read":
        return "Read value";
      case "condition":
        return "Condition";
      case "logic_gate":
        return "Logic gate";
      case "transform":
        return "Transform";
      case "plugin_query":
        return "Plugin query";
      case "map_list":
        return "Map list";
      case "filter_list":
        return "Filter list";
      case "set":
        return "Set value";
      case "append":
        return "Add item";
      case "call":
        return "Plugin call";
      case "for_each":
        return "For each";
      case "invoke":
        return "Shared branch";
      case "notify":
        return "Send notification";
      case "write":
        return "Write";
    }
  }
</script>

<script lang="ts">
  import Chip from "@/lib/components/common/Chip.svelte";
  import Icon from "@/lib/components/common/Icon.svelte";
  import type {
    AutomationTrace,
    PluginCatalog,
    TraceStatus,
    TraceStep,
    TraceTriggerKind,
  } from "@/lib/models/automations/automations";
  import type { ExpressionValues } from "@/lib/models/automations/expressionValues";
  import {
    formatRunTime,
    formatTraceDuration,
    safeIsoTimestamp,
  } from "@/lib/models/automations/automations";
  import {
    type FlowGraph,
    type FlowTraceOverlay,
    mapAncestorIds,
  } from "@/lib/models/automations/flowGraph";
  import FlowIcon from "./FlowIcon.svelte";
  import FlowTraceStepDetail from "./FlowTraceStepDetail.svelte";

  interface Props {
    id: string;
    traces: readonly AutomationTrace[];
    selectedRunId: string | null;
    selectedStepIndex: number | null;
    overlay: FlowTraceOverlay | null;
    graphNodeIds: ReadonlySet<string>;
    graph?: FlowGraph | null;
    values?: ExpressionValues | null;
    catalog?: PluginCatalog | null;
    now?: number;
    onselectrun: (runId: string) => void;
    onselectstep: (step: TraceStep) => void;
  }

  let {
    id,
    traces,
    selectedRunId,
    selectedStepIndex,
    overlay,
    graphNodeIds,
    graph = null,
    values = null,
    catalog = null,
    now = Date.now(),
    onselectrun,
    onselectstep,
  }: Props = $props();

  let runsListEl = $state<HTMLDivElement | null>(null);
  let stepsListEl = $state<HTMLDivElement | null>(null);

  const selectedTrace = $derived<AutomationTrace | null>(
    selectedRunId
      ? (traces.find((t) => t.run_id === selectedRunId) ?? null)
      : null,
  );

  const selectedStep = $derived<TraceStep | null>(
    selectedTrace && selectedStepIndex !== null
      ? (selectedTrace.steps.find((s) => s.index === selectedStepIndex) ?? null)
      : null,
  );

  const rawTimelineTotalUs = $derived.by(() => {
    if (!selectedTrace) return 0;
    let maxEnd = selectedTrace.duration_us;
    for (const step of selectedTrace.steps) {
      const end = step.started_offset_us + step.duration_us;
      if (end > maxEnd) maxEnd = end;
    }
    return Math.max(0, maxEnd);
  });

  const timelineTotalUs = $derived(Math.max(1, rawTimelineTotalUs));

  interface AxisTick {
    us: number;
    pct: number;
    mid: boolean;
  }

  const axisTicks = $derived.by((): readonly AxisTick[] => {
    if (rawTimelineTotalUs === 0) {
      return [{ us: 0, pct: 0, mid: false }];
    }
    if (rawTimelineTotalUs < 2) {
      return [
        { us: 0, pct: 0, mid: false },
        { us: rawTimelineTotalUs, pct: 100, mid: false },
      ];
    }
    const midUs = Math.round(rawTimelineTotalUs / 2);
    const ticks: AxisTick[] = [{ us: 0, pct: 0, mid: false }];
    if (midUs > 0 && midUs < rawTimelineTotalUs) {
      ticks.push({ us: midUs, pct: 50, mid: true });
    }
    ticks.push({ us: rawTimelineTotalUs, pct: 100, mid: false });
    return ticks;
  });
  $effect(() => {
    const idx = selectedStepIndex;
    if (idx === null || !stepsListEl) return;
    const row = stepsListEl.querySelector<HTMLElement>(
      `[data-step-index="${idx}"]`,
    );
    row?.scrollIntoView?.({ block: "nearest" });
  });

  function statusTone(status: TraceStatus): "good" | "bad" | "neutral" {
    if (status === "ran") return "good";
    if (status === "failed") return "bad";
    return "neutral";
  }

  function statusLabel(status: TraceStatus): string {
    if (status === "ran") return "Ran";
    if (status === "failed") return "Failed";
    return "Skipped";
  }

  function statusIcon(status: TraceStatus): "check" | "alert-circle" | "clock" {
    if (status === "ran") return "check";
    if (status === "failed") return "alert-circle";
    return "clock";
  }

  function originLabel(origin: AutomationTrace["origin"]): string {
    return origin === "server" ? "Server" : "Client";
  }

  function triggerLabel(kind: TraceTriggerKind): string {
    switch (kind) {
      case "change":
        return "Change";
      case "schedule":
        return "Schedule";
      case "plugin":
        return "Plugin";
      case "formula":
        return "Formula";
      case "poll_deadline":
        return "Poll deadline";
      case "recurring_due":
        return "Task due";
      case "block_trigger":
        return "Block trigger";
    }
  }

  function stepBranchTag(step: TraceStep): {
    label: string;
    variant: "accent" | "muted" | "bad";
  } | null {
    if (step.status === "error") return { label: "error", variant: "bad" };
    if (step.status === "skipped")
      return { label: "skipped", variant: "muted" };
    if (!step.branch) return null;
    if (step.branch === "then") {
      return { label: step.branch, variant: "accent" };
    }
    if (step.branch === "else") {
      return { label: step.branch, variant: "muted" };
    }
    if (step.branch === "already_ran") {
      return { label: "already ran", variant: "muted" };
    }
    return null;
  }

  function stepDurationText(
    durationUs: number,
    origin: AutomationTrace["origin"],
  ): string {
    if (durationUs <= 0 && origin === "server") return "< 1 µs";
    return formatTraceDuration(durationUs);
  }

  function stepDurationTitle(
    durationUs: number,
    origin: AutomationTrace["origin"],
  ): string | undefined {
    if (durationUs > 0) return undefined;
    return origin === "server"
      ? "Completed in under 1 µs"
      : "Completed within one browser timer tick (browsers coarsen performance.now() to 0.1–1 ms for security)";
  }

  function stepNestingDepth(step: TraceStep): number {
    if (!graph || !step.node_id || !Object.hasOwn(graph.nodes, step.node_id)) {
      return 0;
    }
    return Math.min(6, mapAncestorIds(graph, step.node_id).length);
  }

  function barGeometry(step: TraceStep): { leftPct: number; widthPct: number } {
    const total = timelineTotalUs;
    const leftPct = Math.min(
      100,
      Math.max(0, (step.started_offset_us / total) * 100),
    );
    const rawWidth = Math.max(0, (step.duration_us / total) * 100);
    const widthPct = Math.min(100 - leftPct, rawWidth);
    return { leftPct, widthPct };
  }

  function handleRunListKeyDown(event: KeyboardEvent, index: number): void {
    if (traces.length === 0) return;
    let next: number | null = null;
    if (event.key === "ArrowDown" || event.key === "ArrowRight") {
      next = Math.min(traces.length - 1, index + 1);
    } else if (event.key === "ArrowUp" || event.key === "ArrowLeft") {
      next = Math.max(0, index - 1);
    } else if (event.key === "Home") {
      next = 0;
    } else if (event.key === "End") {
      next = traces.length - 1;
    }
    if (next === null || next === index) return;
    event.preventDefault();
    const targetRun = traces[next];
    if (!targetRun) return;
    onselectrun(targetRun.run_id);
    const option = runsListEl?.querySelector<HTMLElement>(
      `[data-run-id="${CSS.escape(targetRun.run_id)}"]`,
    );
    option?.focus();
  }

  function handleStepListKeyDown(event: KeyboardEvent, index: number): void {
    const steps = selectedTrace?.steps ?? [];
    if (steps.length === 0) return;
    let next: number | null = null;
    if (event.key === "ArrowDown") {
      next = Math.min(steps.length - 1, index + 1);
    } else if (event.key === "ArrowUp") {
      next = Math.max(0, index - 1);
    } else if (event.key === "Home") {
      next = 0;
    } else if (event.key === "End") {
      next = steps.length - 1;
    }
    if (next === null || next === index) return;
    event.preventDefault();
    const targetStep = steps[next];
    if (!targetStep) return;
    onselectstep(targetStep);
    const row = stepsListEl?.querySelector<HTMLElement>(
      `[data-step-index="${targetStep.index}"]`,
    );
    row?.focus();
  }
</script>

<div {id} class="flow-trace-panel">
  {#if traces.length === 0}
    <div class="trace-empty-panel">
      <span class="trace-empty-icon">
        <Icon name="clock" size={18} />
      </span>
      <p class="trace-empty-title">No runs recorded yet</p>
      <p class="trace-empty-hint">
        Up to 10 recent executions sync here automatically whenever this
        automation runs on a device or on the server.
      </p>
    </div>
  {:else}
    <div class="trace-panes">
            <div class="trace-runs-pane">
        <div class="trace-pane-header">
          <span class="trace-pane-title">Recent runs</span>
          <span class="trace-pane-count tabular">{traces.length} / 10</span>
        </div>
        <div
          class="trace-runs-list"
          role="listbox"
          aria-label="Recent runs"
          bind:this={runsListEl}
        >
          {#each traces as run, idx (run.run_id)}
            {@const iso = safeIsoTimestamp(run.started_at)}
            {@const isSelected = selectedRunId === run.run_id}
            <button
              type="button"
              role="option"
              class="trace-run-item"
              class:selected={isSelected}
              data-run-id={run.run_id}
              data-status={run.status}
              aria-selected={isSelected ? "true" : "false"}
              tabindex={isSelected || (selectedRunId === null && idx === 0)
                ? 0
                : -1}
              title={iso
                ? `${statusLabel(run.status)} · ${originLabel(run.origin)} · ${iso}`
                : `${statusLabel(run.status)} · ${originLabel(run.origin)}`}
              onclick={() => onselectrun(run.run_id)}
              onkeydown={(event) => handleRunListKeyDown(event, idx)}
            >
              <span class="trace-run-status-icon" data-status={run.status}>
                <Icon name={statusIcon(run.status)} size={12} />
              </span>
              <span class="trace-run-body">
                <span class="trace-run-top">
                  <time
                    class="trace-run-time tabular"
                    datetime={iso || undefined}
                  >
                    {iso ? formatRunTime(iso, null, now) : "Unknown time"}
                  </time>
                  <span class="trace-run-duration tabular">
                    {formatTraceDuration(run.duration_us)}
                  </span>
                </span>
                <span class="trace-run-sub">
                  <span>{originLabel(run.origin)}</span>
                  <span aria-hidden="true">·</span>
                  <span>{triggerLabel(run.trigger_kind)}</span>
                  {#if run.status === "skipped"}
                    <span aria-hidden="true">·</span>
                    <span>Skipped</span>
                  {:else if run.status === "failed"}
                    <span aria-hidden="true">·</span>
                    <span class="trace-run-failed-text">Failed</span>
                  {/if}
                </span>
              </span>
            </button>
          {/each}
        </div>
      </div>

            <section class="trace-timeline-pane" aria-label="Execution timeline">
        {#if !selectedTrace}
          <div class="trace-empty-state">
            <p class="trace-empty-title">Select a run</p>
            <p class="trace-empty-hint">
              Pick any execution on the left to inspect its block timeline and
              highlight the path it took on the canvas.
            </p>
          </div>
        {:else}
          {@const runIso = safeIsoTimestamp(selectedTrace.started_at)}
          <header class="trace-run-summary">
            <div class="trace-run-summary-main">
              <Chip
                tone={statusTone(selectedTrace.status)}
                size="sm"
                icon={statusIcon(selectedTrace.status)}
              >
                {statusLabel(selectedTrace.status)}
              </Chip>
              <span class="trace-summary-item">
                {originLabel(selectedTrace.origin)}
              </span>
              <span class="trace-summary-sep" aria-hidden="true">·</span>
              <span class="trace-summary-item">
                {triggerLabel(selectedTrace.trigger_kind)}
              </span>
              {#if runIso}
                <span class="trace-summary-sep" aria-hidden="true">·</span>
                <time
                  class="trace-summary-item tabular"
                  datetime={runIso}
                  title={runIso}
                >
                  {formatRunTime(runIso, null, now)}
                </time>
              {/if}
              <span class="trace-summary-sep" aria-hidden="true">·</span>
              <span class="trace-summary-item tabular">
                {formatTraceDuration(selectedTrace.duration_us)}
              </span>
              <span class="trace-summary-sep" aria-hidden="true">·</span>
              <span class="trace-summary-item tabular">
                {selectedTrace.steps.length === 1
                  ? "1 step"
                  : `${selectedTrace.steps.length} steps`}
              </span>
              {#if selectedTrace.truncated}
                <Chip
                  tone="warn"
                  size="sm"
                  icon="alert-triangle"
                  title="Trace steps or payload previews were truncated to stay within the size budget."
                >
                  Truncated
                </Chip>
              {/if}
            </div>

            {#if overlay?.staleGraph}
              <div class="trace-notice warn" role="status">
                <Icon name="alert-triangle" size={12} />
                <span>
                  Graph changed since this run — recorded steps remain
                  inspectable, though some blocks no longer match the current
                  canvas.
                </span>
              </div>
            {/if}

            {#if selectedTrace.status === "failed" && selectedTrace.error}
              <div class="trace-notice bad">
                <Icon name="alert-circle" size={12} />
                <span>{selectedTrace.error}</span>
              </div>
            {/if}
          </header>

                    <div class="trace-axis-row" aria-hidden="true">
            <span class="trace-axis-label">Block</span>
            <div class="trace-axis-scale">
              {#each axisTicks as tick, tickIdx (tickIdx)}
                <span
                  class="trace-axis-tick tabular"
                  class:first={tickIdx === 0}
                  class:mid={tick.mid}
                  class:last={tickIdx === axisTicks.length - 1 &&
                    axisTicks.length > 1}
                  style:left={`${tick.pct}%`}
                >
                  {tickIdx === 0
                    ? axisTicks.length === 1
                      ? formatTraceDuration(0)
                      : "0"
                    : formatTraceDuration(tick.us)}
                </span>
              {/each}
            </div>
            <span class="trace-axis-duration">Duration</span>
          </div>

          <div class="trace-steps-scroll" bind:this={stepsListEl}>
            {#if selectedTrace.steps.length === 0}
              <div class="trace-empty-state compact">
                <p class="trace-empty-hint">
                  No block steps recorded for this run.
                </p>
              </div>
            {:else}
              <div
                class="trace-steps-list"
                role="listbox"
                aria-label="Execution steps"
              >
                {#each selectedTrace.steps as step, idx (step.index)}
                  {@const isSelected = selectedStepIndex === step.index}
                  {@const geom = barGeometry(step)}
                  {@const tag = stepBranchTag(step)}
                  {@const iconName = flowStepIcon(step.kind)}
                  {@const depth = stepNestingDepth(step)}
                  <button
                    type="button"
                    role="option"
                    class="trace-step-row"
                    class:selected={isSelected}
                    class:is-error={step.status === "error"}
                    class:is-skipped={step.status === "skipped"}
                    class:is-nested={depth > 0}
                    data-step-index={step.index}
                    data-step-kind={step.kind}
                    data-step-depth={depth}
                    data-step-node-id={step.node_id ?? undefined}
                    style:--step-depth={depth}
                    aria-selected={isSelected ? "true" : "false"}
                    tabindex={isSelected ||
                    (selectedStepIndex === null && idx === 0)
                      ? 0
                      : -1}
                    onclick={() => onselectstep(step)}
                    onkeydown={(event) => handleStepListKeyDown(event, idx)}
                  >
                    <span class="trace-step-info">
                      {#if depth > 0}
                        <span class="trace-step-branch-cue" aria-hidden="true"
                        ></span>
                      {/if}
                      <span class="trace-step-icon" data-step-kind={step.kind}>
                        <FlowIcon name={iconName} size={12} />
                      </span>
                      <span class="trace-step-label" title={step.label}>
                        {step.label}
                      </span>
                      {#if tag}
                        <span class="trace-tag" data-variant={tag.variant}>
                          {tag.label}
                        </span>
                      {/if}
                    </span>

                    <span class="trace-bar-track" aria-hidden="true">
                      <span class="trace-gridline" style:left="0%"></span>
                      <span class="trace-gridline" style:left="50%"></span>
                      <span class="trace-gridline" style:left="100%"></span>
                      <span
                        class="trace-bar"
                        class:is-error={step.status === "error"}
                        class:is-skipped={step.status === "skipped"}
                        data-step-kind={step.kind}
                        style:left={`min(${geom.leftPct}%, calc(100% - 4px))`}
                        style:width={`max(4px, ${geom.widthPct}%)`}
                      ></span>
                    </span>

                    <span
                      class="trace-step-duration tabular"
                      title={stepDurationTitle(
                        step.duration_us,
                        selectedTrace.origin,
                      )}
                    >
                      {stepDurationText(step.duration_us, selectedTrace.origin)}
                    </span>
                  </button>
                {/each}
              </div>
            {/if}
          </div>
        {/if}
      </section>

            <FlowTraceStepDetail
        step={selectedStep}
        trace={selectedTrace}
        origin={selectedTrace?.origin ?? "client"}
        {graph}
        {values}
        {catalog}
        stepIcon={selectedStep ? flowStepIcon(selectedStep.kind) : "info"}
        stepKindLabel={selectedStep ? flowStepKindLabel(selectedStep.kind) : ""}
        nodeMissing={Boolean(
          selectedStep?.node_id && !graphNodeIds.has(selectedStep.node_id),
        )}
      />
    </div>
  {/if}
</div>
