<script lang="ts">
  import "@/styles/automations.css";
  import { onMount } from "svelte";
  import type { ExpressionLabels } from "@/lib/api/wasm";
  import type { PageAutomation } from "@/lib/app/automations/automations.svelte";
  import { refreshPluginCatalog } from "@/lib/app/plugins/pluginCatalog.svelte";
  import Chip from "@/lib/components/common/Chip.svelte";
  import Icon from "@/lib/components/common/Icon.svelte";
  import ViewLayout from "@/lib/components/common/ViewLayout.svelte";
  import {
    type Automation,
    type AutomationDraft,
    type AutomationReport,
    type AutomationServerStatus,
    type AutomationTraceSummary,
    type Checked,
    type Completion,
    type DslType,
    emptyTraceSummary,
    formatRunTime,
    formatTraceDuration,
    locationLabels,
    type PageVariable,
    safeIsoTimestamp,
    type SchedulePreview,
    type ScheduleTrigger,
    scheduleDescription,
    type TraceStatus,
  } from "@/lib/models/automations/automations";
  import type { RulesDraft } from "@/lib/models/automations/rulesDraft";
  import { triggerSubscriptionSummary } from "@/lib/models/automations/triggerCatalog";
  import AutomationEditor from "./AutomationEditor.svelte";
  import AutomationFlowEditor from "@/lib/components/app/automations/flow/AutomationFlowEditor.svelte";

  interface Props {
    pageTitle: string;
    automations: PageAutomation[];
    draft: AutomationDraft | null;

    rules?: RulesDraft | null;

    mapPath?: readonly string[];

    onmappathchange?: (
      path: readonly string[],
      opts?: { push?: boolean },
    ) => void;

    onbreadcrumbtrail?: (
      title: string | null,
      scopes: ReadonlyArray<{ id: string; label: string }>,
    ) => void;

    page?: string;
    analyzeRules?: (draft: RulesDraft) => AutomationReport;
    rulesContext?: (draft: RulesDraft) => {
      env: Record<string, DslType>;
      labels: ExpressionLabels;
    };
    onsaverules?: (draft: RulesDraft) => boolean;

    onchangerules?: (edited: RulesDraft | null) => void;

    restoredRules?: boolean;

    restored?: AutomationDraft | null;

    unsaved?: (id: string) => boolean;
    creating: boolean;
    canEdit: boolean;

    variables: readonly PageVariable[];

    check: (
      expression: string,
      env: Record<string, DslType>,
      expected: DslType | null,
    ) => Checked;
    complete: (
      expression: string,
      cursor: number,
      env: Record<string, DslType>,
      expected: DslType | null,
    ) => Completion[];

    preview?: (trigger: ScheduleTrigger) => SchedulePreview;
    serverStatus: Record<string, AutomationServerStatus>;

    nextRunAfter?: (
      automation: Automation,
      anchor: string | null,
      due: string | null,
      now: number,
    ) => string | null;

    onrefresh?: () => void;
    analyze: (draft: AutomationDraft) => AutomationReport;

    ondirty?: (dirty: boolean) => void;
    onchange?: (edited: AutomationDraft | null) => void;
    onnew: () => void;
    onedit: (id: string) => void;

    ontoggle: (id: string, enabled: boolean) => boolean;
    onremove: (id: string) => void;
    onsave: (draft: AutomationDraft) => boolean;
    oncancel: () => void;
  }

  let {
    pageTitle,
    automations,
    draft,
    rules = null,
    mapPath = [],
    onmappathchange,
    onbreadcrumbtrail,
    page = "",
    analyzeRules,
    rulesContext,
    onsaverules,
    onchangerules,
    restoredRules = false,
    restored = null,
    unsaved,
    creating,
    canEdit,
    variables,
    check,
    complete,
    preview,
    serverStatus,
    nextRunAfter,
    onrefresh,
    analyze,
    ondirty,
    onchange,
    onnew,
    onedit,
    ontoggle,
    onremove,
    onsave,
    oncancel,
  }: Props = $props();
  const uid = $props.id();
  const MAX_AUTOMATIONS = 64;
  function compareUtf8(a: string, b: string): number {
    let i = 0;
    let j = 0;
    while (i < a.length && j < b.length) {
      const ca = a.codePointAt(i) ?? 0;
      const cb = b.codePointAt(j) ?? 0;
      if (ca !== cb) return ca - cb;
      i += ca > 0xffff ? 2 : 1;
      j += cb > 0xffff ? 2 : 1;
    }
    return a.length - b.length;
  }
  const atAutomationLimit = $derived(automations.length >= MAX_AUTOMATIONS);
  const hasUnsavedNew = $derived(Boolean(unsaved?.("new")));
  const newAutomationDisabled = $derived(atAutomationLimit && !hasUnsavedNew);
  const overAutomationLimit = $derived(automations.length > MAX_AUTOMATIONS);
  const overLimitAutomationIds = $derived.by(() => {
    if (automations.length <= MAX_AUTOMATIONS) return new Set<string>();
    const sortedIds = automations
      .map((entry) => entry.id)
      .sort(compareUtf8);
    return new Set(sortedIds.slice(MAX_AUTOMATIONS));
  });
  const open = $derived<{ name: string } | null>(draft ?? rules);
  const flowOpen = $derived(
    Boolean(rules && analyzeRules && rulesContext && onsaverules),
  );
  onMount(() => {
    void refreshPluginCatalog();
  });

  function traceSummaryForEntry(
    id: string,
  ): AutomationTraceSummary | undefined {
    const entry = automations.find((item) => item.id === id);
    if (!entry) return undefined;
    if (
      entry.traces === undefined &&
      entry.lastRunAt === undefined &&
      entry.lastRunErrored === undefined &&
      entry.lastStatus === undefined &&
      entry.lastError === undefined
    ) {
      return undefined;
    }
    const base = emptyTraceSummary(id);
    return {
      automation_id: id,
      last_run_at: entry.lastRunAt ?? base.last_run_at,
      last_run_errored: entry.lastRunErrored ?? base.last_run_errored,
      last_status: entry.lastStatus ?? base.last_status,
      last_error: entry.lastError ?? base.last_error,
      traces: entry.traces ?? base.traces,
    };
  }

  interface ProjectedRunDisplay {
    when: string;
    iso: string;
    status: TraceStatus;
    errored: boolean;
    error: string | null;
    originLabel: string | null;
    durationLabel: string | null;
  }

  function projectedLastRun(entry: PageAutomation): ProjectedRunDisplay | null {
    const latest = entry.traces?.[0];
    const lastRunAt = entry.lastRunAt ?? latest?.started_at ?? null;
    if (lastRunAt === null) return null;
    const iso = safeIsoTimestamp(lastRunAt);
    if (!iso) return null;
    const status: TraceStatus = entry.lastStatus ?? latest?.status ?? "ran";
    const errored = entry.lastRunErrored ?? status === "failed";
    const origin = latest?.origin;
    return {
      when: formatRunTime(iso, null, now),
      iso,
      status,
      errored,
      error: entry.lastError ?? latest?.error ?? null,
      originLabel:
        origin === "server" ? "Server" : origin === "client" ? "Client" : null,
      durationLabel: latest ? formatTraceDuration(latest.duration_us) : null,
    };
  }

  const openLegacyRun = $derived.by((): ProjectedRunDisplay | null => {
    if (flowOpen || creating || !draft) return null;
    const entry = automations.find((item) => item.id === draft.id);
    return entry ? projectedLastRun(entry) : null;
  });

  function serverLastRun(
    status: AutomationServerStatus | undefined,
  ): { text: string; failed: boolean } | null {
    if (!status?.last_run_at) return null;
    const when = formatRunTime(status.last_run_at, null, now);
    const result = status.last_result as {
      result?: string;
      message?: string;
    } | null;
    if (result?.result === "failed") {
      return {
        text: `Last run ${when} failed: ${result.message ?? ""}`,
        failed: true,
      };
    }
    if (result?.result === "skipped") {
      return {
        text: `Last run ${when}: a condition did not hold`,
        failed: false,
      };
    }
    return { text: `Last run ${when}`, failed: false };
  }

  function showServerFallback(
    entry: PageAutomation,
    status: AutomationServerStatus | undefined,
  ): boolean {
    if (!status?.last_run_at) return false;
    const lastRunAt = entry.lastRunAt ?? entry.traces?.[0]?.started_at ?? null;
    if (lastRunAt === null) return true;
    const serverMs = Date.parse(status.last_run_at);
    const result = status.last_result as { result?: string } | null;
    return (
      Number.isFinite(serverMs) &&
      serverMs > lastRunAt &&
      result?.result === "failed"
    );
  }

  function schedulesOf(automation: Automation): string {
    return (automation.when ?? [])
      .filter(
        (trigger): trigger is ScheduleTrigger => trigger.kind === "schedule",
      )
      .map(scheduleDescription)
      .join(" or ");
  }

  let now = $state(Date.now());

  function nextRun(
    entry: PageAutomation,
    status: AutomationServerStatus | undefined,
  ): string | null {
    if (!status) return null;
    let next = status.next_run_at;
    if (next && Date.parse(next) <= now && nextRunAfter)
      next = nextRunAfter(
        entry.automation,
        status.anchor_at ?? null,
        next,
        now,
      );
    if (!next) return "No more runs";
    return `Next run ${formatRunTime(next, null, now)}`;
  }
  $effect(() => {
    const shown = () => {
      if (document.hidden) return;
      now = Date.now();
      onrefresh?.();
    };
    document.addEventListener("visibilitychange", shown);
    return () => document.removeEventListener("visibilitychange", shown);
  });
  $effect(() => {
    if (open) return;
    const times = automations
      .map((entry) => serverStatus[entry.id]?.next_run_at)
      .filter((time): time is string => Boolean(time))
      .map((time) => Date.parse(time));
    const ahead = times.filter((time) => time > now);
    const overdue = times.filter((time) => time <= now);
    const late = overdue.length > 0 ? now - Math.min(...overdue) : null;
    const wait =
      late !== null
        ? late < 120_000
          ? 5_000
          : 30_000
        : ahead.length > 0
          ? Math.min(...ahead) - Date.now() + 2_000
          : null;
    if (wait === null) return;
    const timer = setTimeout(
      () => {
        now = Date.now();
        if (!document.hidden) onrefresh?.();
      },
      Math.min(Math.max(wait, 1_000), 3_600_000),
    );
    return () => clearTimeout(timer);
  });

  const headerTitle = $derived(
    !open
      ? "Automations"
      : creating
        ? "New automation"
        : open.name.trim() || "Unnamed automation",
  );
  const focusKey = $derived(
    open ? (creating ? "new" : (draft?.id ?? rules?.id ?? "edit")) : "list",
  );
</script>

{#snippet listFooter()}
  <span class="muted small">
    {canEdit
      ? "Automations are part of this page."
      : "You can view these automations."}
  </span>
  {#if canEdit}
    <button
      type="button"
      disabled={newAutomationDisabled}
      title={newAutomationDisabled
        ? `Maximum of ${MAX_AUTOMATIONS} automations reached. Remove an automation to add another.`
        : undefined}
      onclick={() => {
        if (!newAutomationDisabled) onnew();
      }}
    >
      {hasUnsavedNew ? "Continue the new automation" : "New automation"}
    </button>
  {/if}
{/snippet}

<ViewLayout
  layout={flowOpen ? "full-bleed" : "standard"}
  width="standard"
  class="automations-page"
  titleId={`${uid}-title`}
  ariaLabelledBy={`${uid}-title`}
  title={headerTitle}
  focusHeading={!flowOpen && (!open || !canEdit)}
  {focusKey}
  bodyClass="automations-page-content"
  footer={!open ? listFooter : undefined}
>
  {#snippet subtitleContent()}
    <p class="muted small automations-subtitle">
      {#if open}
        An automation of “{pageTitle}”.
      {:else}
        Of “{pageTitle}”. When something happens, if every condition holds, then
        write. A change runs the automations that watch it on the device that
        makes it, offline too; schedules run on the server.
      {/if}
    </p>
    {#if openLegacyRun}
      <div class="automation-header-status">
        {#if openLegacyRun.errored}
          <Chip tone="bad" size="sm" icon="alert-circle">Failed</Chip>
        {:else if openLegacyRun.status === "skipped"}
          <Chip tone="neutral" size="sm" icon="clock">Skipped</Chip>
        {:else}
          <Chip tone="good" size="sm" icon="check">Ran</Chip>
        {/if}
        <time
          class="muted small tabular"
          datetime={openLegacyRun.iso}
          title={openLegacyRun.iso}
        >
          Last run {openLegacyRun.when}
        </time>
        {#if openLegacyRun.originLabel}
          <span class="muted small">· {openLegacyRun.originLabel}</span>
        {/if}
        {#if openLegacyRun.durationLabel}
          <span class="muted small tabular">
            · {openLegacyRun.durationLabel}
          </span>
        {/if}
      </div>
    {/if}
  {/snippet}

  {#if rules && analyzeRules && rulesContext && onsaverules}
    {#key rules.id}
      <AutomationFlowEditor
        draft={rules}
        traceSummary={traceSummaryForEntry(rules.id)}
        {mapPath}
        {onmappathchange}
        {onbreadcrumbtrail}
        {page}
        {pageTitle}
        {creating}
        {canEdit}
        titleId={`${uid}-title`}
        labelledby={`${uid}-title`}
        analyze={analyzeRules}
        context={rulesContext}
        {preview}
        onsave={onsaverules}
        onchange={onchangerules}
        restored={restoredRules}
        {oncancel}
      />
    {/key}
  {:else if draft}
    {#key draft.id}
      <AutomationEditor
        {draft}
        traceSummary={traceSummaryForEntry(draft.id)}
        {restored}
        labelledby={`${uid}-title`}
        {variables}
        {check}
        {complete}
        {preview}
        {canEdit}
        {analyze}
        {ondirty}
        {onchange}
        {onsave}
        {oncancel}
      />
    {/key}
  {:else}
    {#if automations.length === 0}
      <p class="muted small">This page has no automations yet.</p>
    {:else}
      {#if overAutomationLimit}
        <div class="automations-limit-warning" role="alert">
          <Icon name="alert-circle" size={16} />
          <p>
            This page has {automations.length} automations, which exceeds the
            limit of {MAX_AUTOMATIONS}. Only the first {MAX_AUTOMATIONS} (by ID
            order) will run or schedule until the extras are removed.
          </p>
        </div>
      {/if}
      <ul class="access-list" aria-label="Automations">
        {#each automations as entry (entry.id)}
          {@const analysis = entry.report.analysis}
          {@const status = serverStatus[entry.id]}
          {@const next = nextRun(entry, status)}
          {@const projected = projectedLastRun(entry)}
          {@const fallback = showServerFallback(entry, status)
            ? serverLastRun(status)
            : null}
          {@const showFailedChip = Boolean(
            projected?.errored || fallback?.failed,
          )}
          {@const unread = entry.report.unread}
          {@const isOverLimitRow = overLimitAutomationIds.has(entry.id)}
          <li class="access-row automation-entry">
            <div class="automation-entry-text">
              <div class="automation-entry-head">
                <strong>{entry.automation.name || "Unnamed automation"}</strong>
                {#if isOverLimitRow}
                  <Chip
                    tone="warn"
                    size="sm"
                    icon="alert-circle"
                    title={`Beyond the ${MAX_AUTOMATIONS}-automation limit by ID order; skipped when running or scheduling.`}
                  >
                    Over limit · inactive
                  </Chip>
                {/if}
                {#if showFailedChip}
                  <Chip tone="bad" size="sm" icon="alert-circle">Failed</Chip>
                {/if}
              </div>
              {#if unsaved?.(entry.id)}
                <span class="small automation-entry-unsaved">
                  Has changes you did not save
                </span>
              {/if}
              {#if unread}
                <span
                  class="automation-problem"
                  id={`${uid}-unread-${entry.id}`}
                >
                  {unread === "newer"
                    ? "Written by a newer version of the app"
                    : "Damaged"}: it is kept as it is stored and never runs.
                </span>
              {/if}
              <span class="muted small">
                {#if unread}
                  {entry.report.problems[0]?.message ?? ""}
                {:else if !analysis}
                  Cannot run: {entry.report.problems[0]?.message ??
                    "this version does not understand it"}
                {:else if analysis.runs_offline}
                  Runs offline · watches {locationLabels(
                    entry.automation,
                    analysis.watches,
                    entry.values,
                  ).join(", ")}
                {:else}
                  Needs the server · {schedulesOf(entry.automation) ||
                    triggerSubscriptionSummary(analysis.trigger_subscriptions) ||
                    "on a schedule"}{analysis.watches.length > 0
                    ? ` · watches ${locationLabels(entry.automation, analysis.watches, entry.values).join(", ")}`
                    : ""}
                {/if}
                {#if analysis && analysis.writes.length > 0}
                  · writes {locationLabels(
                    entry.automation,
                    analysis.writes,
                    entry.values,
                  ).join(", ")}
                {/if}
              </span>
              {#if status?.schedule_error && status.last_run_at}
                                <span class="muted small">
                  No more runs: {status.schedule_error}
                </span>
              {:else if status?.schedule_error}
                                <span class="automation-problem">
                  The server does not run it: {status.schedule_error}
                </span>
              {:else if analysis?.needs_server && entry.automation.enabled !== false && next}
                <span class="muted small">{next}</span>
              {/if}
              {#if projected}
                <span class="muted small automation-last-run">
                  Last run <time datetime={projected.iso} title={projected.iso}>
                    {projected.when}
                  </time>{#if projected.status === "skipped"}
                    {" · skipped"}{/if}{#if projected.originLabel}
                    {` · ${projected.originLabel}`}{/if}{#if projected.durationLabel}
                    {` · ${projected.durationLabel}`}{/if}
                </span>
                {#if projected.errored}
                  <span class="automation-problem">
                    {projected.error || "Last run failed"}
                  </span>
                {/if}
              {/if}
              {#if fallback}
                <span
                  class={fallback.failed
                    ? "automation-problem"
                    : "muted small automation-last-run"}
                >
                  {fallback.text}
                </span>
              {/if}
            </div>
            <div class="automation-entry-actions">
              <span class="automation-check">
                <input
                  id={`${uid}-enabled-${entry.id}`}
                  type="checkbox"
                  checked={entry.automation.enabled !== false}
                  disabled={!canEdit || !analysis}
                  onchange={(event) => {
                    const box = event.currentTarget;
                    if (!ontoggle(entry.id, box.checked))
                      box.checked = !box.checked;
                  }}
                />
                <label for={`${uid}-enabled-${entry.id}`}>Enabled</label>
              </span>
              {#if !unread}
                <button
                  type="button"
                  class="secondary small"
                  onclick={() => onedit(entry.id)}
                >
                  {canEdit ? "Edit" : "View"}
                </button>
              {/if}
              {#if canEdit}
                <button
                  type="button"
                  class="icon-button danger"
                  aria-label={`Delete “${entry.automation.name.trim() || "Unnamed automation"}”`}
                  aria-describedby={unread
                    ? `${uid}-unread-${entry.id}`
                    : undefined}
                  onclick={() => onremove(entry.id)}
                >
                  <Icon name="trash" size={14} />
                </button>
              {/if}
            </div>
          </li>
        {/each}
      </ul>
    {/if}
  {/if}
</ViewLayout>
