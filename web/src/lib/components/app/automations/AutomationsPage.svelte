<script lang="ts">
  import { onMount } from 'svelte'
  import type { ExpressionLabels } from '@/lib/api/wasm'
  import type { PageAutomation } from '@/lib/app/automations/automations.svelte'
  import { refreshPluginCatalog } from '@/lib/app/plugins/pluginCatalog.svelte'
  import Chip from '@/lib/components/common/Chip.svelte'
  import Icon from '@/lib/components/common/Icon.svelte'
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
  } from '@/lib/models/automations/automations'
  import type { RulesDraft } from '@/lib/models/automations/rulesDraft'
  import AutomationEditor from './AutomationEditor.svelte'
  import AutomationFlowEditor from '@/lib/components/app/automations/flow/AutomationFlowEditor.svelte'

  interface Props {
    pageTitle: string
    automations: PageAutomation[]
    draft: AutomationDraft | null
    /** The automation with rules being edited, in place of `draft` (DR-0074 package P3). */
    rules?: RulesDraft | null
    /** Deep-path nested `Map List` block IDs from the URL (`FR-NAV-010`). */
    mapPath?: readonly string[]
    /** Synchronizes nested `Map List` navigation back to URL state (`FR-NAV-010`). */
    onmappathchange?: (path: readonly string[], opts?: { push?: boolean }) => void
    /** Publishes live automation title and nested `Map List` labels to topbar breadcrumbs (`FR-NAV-011`). */
    onbreadcrumbtrail?: (
      title: string | null,
      scopes: ReadonlyArray<{ id: string; label: string }>,
    ) => void
    /** The page the automations are of. */
    page?: string
    analyzeRules?: (draft: RulesDraft) => AutomationReport
    rulesContext?: (draft: RulesDraft) => {
      env: Record<string, DslType>
      labels: ExpressionLabels
    }
    onsaverules?: (draft: RulesDraft) => boolean
    /** The rules editor tells what it holds after each change, or `null` when clean (FR-AUTO-035). */
    onchangerules?: (edited: RulesDraft | null) => void
    /** True when the open rules draft was restored from unsaved changes (FR-AUTO-035). */
    restoredRules?: boolean
    /** The draft as it was left with unsaved changes (FR-AUTO-035). */
    restored?: AutomationDraft | null
    /** Whether an automation of the list has changes that are not saved. */
    unsaved?: (id: string) => boolean
    creating: boolean
    canEdit: boolean
    /** The variables of the page an automation may use (FR-AUTO-040). */
    variables: readonly PageVariable[]
    /** The DSL's checker and completer (FR-AUTO-047, FR-AUTO-048). */
    check: (expression: string, env: Record<string, DslType>, expected: DslType | null) => Checked
    complete: (
      expression: string,
      cursor: number,
      env: Record<string, DslType>,
      expected: DslType | null,
    ) => Completion[]
    /** FR-AUTO-070: the next runs the server computes for a schedule. */
    preview?: (trigger: ScheduleTrigger) => SchedulePreview
    serverStatus: Record<string, AutomationServerStatus>
    /**
     * FR-AUTO-025: when the server runs an automation next after `now`,
     * counted from the time it was due, by the server's own function.
     */
    nextRunAfter?: (
      automation: Automation,
      anchor: string | null,
      due: string | null,
      now: number,
    ) => string | null
    /** Asks the server again how the automations ran. */
    onrefresh?: () => void
    analyze: (draft: AutomationDraft) => AutomationReport
    /** Whether the editor holds unsaved changes. */
    ondirty?: (dirty: boolean) => void
    onchange?: (edited: AutomationDraft | null) => void
    onclose: () => void
    /** Back to the list, keeping what the editor holds (FR-AUTO-035). */
    onlist: () => void
    onnew: () => void
    onedit: (id: string) => void
    /** Turns one on or off; `false` when it was refused (FR-AUTO-064). */
    ontoggle: (id: string, enabled: boolean) => boolean
    onremove: (id: string) => void
    onsave: (draft: AutomationDraft) => boolean
    oncancel: () => void
  }

  let {
    pageTitle,
    automations,
    draft,
    rules = null,
    mapPath = [],
    onmappathchange,
    onbreadcrumbtrail,
    page = '',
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
    onclose,
    onlist,
    onnew,
    onedit,
    ontoggle,
    onremove,
    onsave,
    oncancel,
  }: Props = $props()
  const uid = $props.id()
  // The automation being edited, in either editor.
  const open = $derived<{ name: string } | null>(draft ?? rules)
  const flowOpen = $derived(Boolean(rules && analyzeRules && rulesContext && onsaverules))

  // FR-AUTO-134: opened, the page reads the plugins' catalog again, so what
  // an administrator installed or removed since sign-in is known; offline,
  // the kept one stands.
  onMount(() => {
    void refreshPluginCatalog()
  })

  function traceSummaryForEntry(id: string): AutomationTraceSummary | undefined {
    const entry = automations.find((item) => item.id === id)
    if (!entry) return undefined
    if (
      entry.traces === undefined &&
      entry.lastRunAt === undefined &&
      entry.lastRunErrored === undefined &&
      entry.lastStatus === undefined &&
      entry.lastError === undefined
    ) {
      return undefined
    }
    const base = emptyTraceSummary(id)
    return {
      automation_id: id,
      last_run_at: entry.lastRunAt ?? base.last_run_at,
      last_run_errored: entry.lastRunErrored ?? base.last_run_errored,
      last_status: entry.lastStatus ?? base.last_status,
      last_error: entry.lastError ?? base.last_error,
      traces: entry.traces ?? base.traces,
    }
  }

  interface ProjectedRunDisplay {
    when: string
    iso: string
    status: TraceStatus
    errored: boolean
    error: string | null
    originLabel: string | null
    durationLabel: string | null
  }

  function projectedLastRun(entry: PageAutomation): ProjectedRunDisplay | null {
    const latest = entry.traces?.[0]
    const lastRunAt = entry.lastRunAt ?? latest?.started_at ?? null
    if (lastRunAt === null) return null
    const iso = safeIsoTimestamp(lastRunAt)
    if (!iso) return null
    const status: TraceStatus = entry.lastStatus ?? latest?.status ?? 'ran'
    const errored = entry.lastRunErrored ?? status === 'failed'
    const origin = latest?.origin
    return {
      when: formatRunTime(iso, null, now),
      iso,
      status,
      errored,
      error: entry.lastError ?? latest?.error ?? null,
      originLabel: origin === 'server' ? 'Server' : origin === 'client' ? 'Client' : null,
      durationLabel: latest ? formatTraceDuration(latest.duration_us) : null,
    }
  }

  const openLegacyRun = $derived.by((): ProjectedRunDisplay | null => {
    if (flowOpen || creating || !draft) return null
    const entry = automations.find((item) => item.id === draft.id)
    return entry ? projectedLastRun(entry) : null
  })

  function serverLastRun(
    status: AutomationServerStatus | undefined,
  ): { text: string; failed: boolean } | null {
    if (!status?.last_run_at) return null
    const when = formatRunTime(status.last_run_at, null, now)
    const result = status.last_result as { result?: string; message?: string } | null
    if (result?.result === 'failed') {
      return { text: `Last run ${when} failed: ${result.message ?? ''}`, failed: true }
    }
    if (result?.result === 'skipped') {
      return { text: `Last run ${when}: a condition did not hold`, failed: false }
    }
    return { text: `Last run ${when}`, failed: false }
  }

  function showServerFallback(
    entry: PageAutomation,
    status: AutomationServerStatus | undefined,
  ): boolean {
    if (!status?.last_run_at) return false
    const lastRunAt = entry.lastRunAt ?? entry.traces?.[0]?.started_at ?? null
    if (lastRunAt === null) return true
    const serverMs = Date.parse(status.last_run_at)
    const result = status.last_result as { result?: string } | null
    return Number.isFinite(serverMs) && serverMs > lastRunAt && result?.result === 'failed'
  }

  /** When an automation's schedules run, in words (FR-AUTO-030, FR-AUTO-070). */
  function schedulesOf(automation: Automation): string {
    return (automation.when ?? [])
      .filter((trigger): trigger is ScheduleTrigger => trigger.kind === 'schedule')
      .map(scheduleDescription)
      .join(' or ')
  }

  /** The time, kept current while the list is shown. */
  let now = $state(Date.now())

  /**
   * When the server runs it next, or that it runs no more (FR-AUTO-025):
   * the server's time until it has passed, then the one after it, as the
   * server computes it, until the server says again.
   */
  function nextRun(entry: PageAutomation, status: AutomationServerStatus | undefined): string | null {
    if (!status) return null
    let next = status.next_run_at
    if (next && Date.parse(next) <= now && nextRunAfter)
      next = nextRunAfter(entry.automation, status.anchor_at ?? null, next, now)
    if (!next) return 'No more runs'
    return `Next run ${formatRunTime(next, null, now)}`
  }

  // Shown again: the time and what the server says are brought up to date.
  $effect(() => {
    const shown = () => {
      if (document.hidden) return
      now = Date.now()
      onrefresh?.()
    }
    document.addEventListener('visibilitychange', shown)
    return () => document.removeEventListener('visibilitychange', shown)
  })

  // FR-AUTO-025: shortly after the soonest next run, the list shows the one
  // after it and asks the server what ran. The server runs what is due on
  // its tick (15 seconds by default), so while a run is not yet recorded the
  // list asks again every 5 seconds, every 30 once it is 2 minutes late.
  // Nothing runs while no time is ahead.
  $effect(() => {
    if (open) return
    const times = automations
      .map((entry) => serverStatus[entry.id]?.next_run_at)
      .filter((time): time is string => Boolean(time))
      .map((time) => Date.parse(time))
    const ahead = times.filter((time) => time > now)
    const overdue = times.filter((time) => time <= now)
    const late = overdue.length > 0 ? now - Math.min(...overdue) : null
    const wait =
      late !== null
        ? late < 120_000
          ? 5_000
          : 30_000
        : ahead.length > 0
          ? Math.min(...ahead) - Date.now() + 2_000
          : null
    if (wait === null) return
    const timer = setTimeout(
      () => {
        now = Date.now()
        // A hidden tab asks again once it is shown.
        if (!document.hidden) onrefresh?.()
      },
      // At least a second; at most an hour, so a sleeping device catches up.
      Math.min(Math.max(wait, 1_000), 3_600_000),
    )
    return () => clearTimeout(timer)
  })

  let heading = $state<HTMLElement | null>(null)
  // A new place: its heading takes the focus, so the keyboard and a screen
  // reader start there; a writer's editor focuses its first field instead.
  $effect(() => {
    if (!flowOpen && (!open || !canEdit)) heading?.focus()
  })
</script>

<!-- FR-AUTO-060: a page of its own in the page column, not a dialog. -->
<section
  class="settings-page automations-page"
  class:flow-open={flowOpen}
  aria-labelledby={`${uid}-title`}
>
  {#if !flowOpen}
    <header class="settings-header">
      <!-- One title: the list's, or the automation's being edited. -->
      <div>
        <h1 id={`${uid}-title`} tabindex="-1" bind:this={heading}>
          {#if !open}
            Automations
          {:else if creating}
            New automation
          {:else}
            {open.name.trim() || 'Unnamed automation'}
          {/if}
        </h1>
        <p class="muted small">
          {#if open}
            An automation of “{pageTitle}”.
          {:else}
            Of “{pageTitle}”. When something happens, if every condition holds, then write. A
            change runs the automations that watch it on the device that makes it, offline
            too; schedules run on the server.
          {/if}
        </p>
        {#if openLegacyRun}
          <div class="automation-header-status">
            {#if openLegacyRun.errored}
              <Chip tone="bad" size="sm" icon="alert-circle">Failed</Chip>
            {:else if openLegacyRun.status === 'skipped'}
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
              <span class="muted small tabular">· {openLegacyRun.durationLabel}</span>
            {/if}
          </div>
        {/if}
      </div>
      <button
        type="button"
        class="settings-back"
        aria-label={open ? 'Back to the automations' : 'Back to the page'}
        title={open ? 'Back to the automations' : 'Back to the page'}
        onclick={open ? onlist : onclose}
      >
        <Icon name="arrow-left" />
        <span>Back</span>
      </button>
    </header>
  {/if}
  <div class="automations-page-content">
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
          {onlist}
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
        <ul class="access-list" aria-label="Automations">
          {#each automations as entry (entry.id)}
            {@const analysis = entry.report.analysis}
            {@const status = serverStatus[entry.id]}
            {@const next = nextRun(entry, status)}
            {@const projected = projectedLastRun(entry)}
            {@const fallback = showServerFallback(entry, status) ? serverLastRun(status) : null}
            {@const showFailedChip = Boolean(projected?.errored || fallback?.failed)}
            <!-- FR-AUTO-208, FR-AUTO-215: one this version does not read is
                 kept as stored, never runs, and is only removed. -->
            {@const unread = entry.report.unread}
            <li class="access-row automation-entry">
              <div class="automation-entry-text">
                <div class="automation-entry-head">
                  <strong>{entry.automation.name || 'Unnamed automation'}</strong>
                  {#if showFailedChip}
                    <Chip tone="bad" size="sm" icon="alert-circle">Failed</Chip>
                  {/if}
                </div>
                {#if unsaved?.(entry.id)}
                  <span class="small automation-entry-unsaved">Has changes you did not save</span>
                {/if}
                {#if unread}
                  <span class="automation-problem" id={`${uid}-unread-${entry.id}`}>
                    {unread === 'newer'
                      ? 'Written by a newer version of the app'
                      : 'Damaged'}: it is kept as it is stored and never runs.
                  </span>
                {/if}
                <span class="muted small">
                  {#if unread}
                    {entry.report.problems[0]?.message ?? ''}
                  {:else if !analysis}
                    Cannot run: {entry.report.problems[0]?.message ??
                      'this version does not understand it'}
                  {:else if analysis.runs_offline}
                    Runs offline · watches {locationLabels(entry.automation, analysis.watches, entry.values).join(', ')}
                  {:else}
                    Needs the server · {schedulesOf(entry.automation) ||
                      (analysis.poll_deadlines?.length
                        ? 'on poll deadline'
                        : 'on a schedule')}{analysis
                      .watches.length > 0
                      ? ` · watches ${locationLabels(entry.automation, analysis.watches, entry.values).join(', ')}`
                      : ''}
                  {/if}
                  {#if analysis && analysis.writes.length > 0}
                    · writes {locationLabels(entry.automation, analysis.writes, entry.values).join(', ')}
                  {/if}
                </span>
                {#if status?.schedule_error && status.last_run_at}
                  <!-- It ran once and has no time left: no fault of it. -->
                  <span class="muted small">No more runs: {status.schedule_error}</span>
                {:else if status?.schedule_error}
                  <!-- FR-AUTO-069: why the server does not run it. -->
                  <span class="automation-problem">
                    The server does not run it: {status.schedule_error}
                  </span>
                {:else if analysis?.needs_server && entry.automation.enabled !== false && next}
                  <span class="muted small">{next}</span>
                {/if}
                {#if projected}
                  <span class="muted small automation-last-run">
                    Last run <time datetime={projected.iso} title={projected.iso}>{projected.when}</time>{#if projected.status === 'skipped'}
                      {' · skipped'}{/if}{#if projected.originLabel}
                      {` · ${projected.originLabel}`}{/if}{#if projected.durationLabel}
                      {` · ${projected.durationLabel}`}{/if}
                  </span>
                  {#if projected.errored}
                    <span class="automation-problem">
                      {projected.error || 'Last run failed'}
                    </span>
                  {/if}
                {/if}
                {#if fallback}
                  <span class={fallback.failed ? 'automation-problem' : 'muted small automation-last-run'}>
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
                      const box = event.currentTarget
                      // Refused: it shows what the page still holds.
                      if (!ontoggle(entry.id, box.checked)) box.checked = !box.checked
                    }}
                  />
                  <label for={`${uid}-enabled-${entry.id}`}>Enabled</label>
                </span>
                <!-- FR-AUTO-249: every readable automation (flow or legacy) can be opened;
                     one not read by this version can only be removed. -->
                {#if !unread}
                  <button
                    type="button"
                    class="secondary small"
                    onclick={() => onedit(entry.id)}
                  >
                    {canEdit ? 'Edit' : 'View'}
                  </button>
                {/if}
                {#if canEdit}
                  <button
                    type="button"
                    class="icon-button danger"
                    aria-label={`Delete “${entry.automation.name}”`}
                    aria-describedby={unread ? `${uid}-unread-${entry.id}` : undefined}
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
  </div>
  {#if !open}
    <div class="automations-page-footer">
      <span class="muted small">
        {canEdit ? 'Automations are part of this page.' : 'You can view these automations.'}
      </span>
      {#if canEdit}
        <button type="button" onclick={onnew}>
          {unsaved?.('new') ? 'Continue the new automation' : 'New automation'}
        </button>
      {/if}
    </div>
  {/if}
</section>
