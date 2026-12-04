<script lang="ts">
  import AutomationEditor from './AutomationEditor.svelte'
  import Icon from '@/lib/components/common/Icon.svelte'
  import {
    type AutomationDraft,
    type AutomationReport,
    type AutomationServerStatus,
    type Checked,
    type Completion,
    type DslType,
    type PageVariable,
    locationLabels,
    scheduleLabel,
  } from '@/lib/models/automations'
  import type { PageAutomation } from '@/lib/app/automations.svelte'

  interface Props {
    pageTitle: string
    automations: PageAutomation[]
    draft: AutomationDraft | null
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
    serverStatus: Record<string, AutomationServerStatus>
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
    restored = null,
    unsaved,
    creating,
    canEdit,
    variables,
    check,
    complete,
    serverStatus,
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

  function lastRun(status: AutomationServerStatus | undefined): string | null {
    if (!status?.last_run_at) return null
    const when = new Date(status.last_run_at).toLocaleString()
    const result = status.last_result as { result?: string; message?: string } | null
    if (result?.result === 'failed') return `Last run ${when} failed: ${result.message ?? ''}`
    if (result?.result === 'skipped') return `Last run ${when}: a condition did not hold`
    return `Last run ${when}`
  }

  let heading = $state<HTMLElement | null>(null)
  // A new place: its heading takes the focus, so the keyboard and a screen
  // reader start there; a writer's editor focuses its first field instead.
  $effect(() => {
    if (!draft || !canEdit) heading?.focus()
  })
</script>

<!-- FR-AUTO-060: a page of its own in the page column, not a dialog. -->
<section class="settings-page automations-page" aria-labelledby={`${uid}-title`}>
  <header class="settings-header">
    <!-- One title: the list's, or the automation's being edited. -->
    <div>
      <h1 id={`${uid}-title`} tabindex="-1" bind:this={heading}>
        {#if !draft}
          Automations
        {:else if creating}
          New automation
        {:else}
          {draft.name.trim() || 'Unnamed automation'}
        {/if}
      </h1>
      <p class="muted small">
        {#if draft}
          An automation of “{pageTitle}”.
        {:else}
          Of “{pageTitle}”. When something happens, if every condition holds, then write. A
          change runs the automations that watch it on the device that makes it, offline
          too; schedules run on the server.
        {/if}
      </p>
    </div>
    <button
      type="button"
      class="settings-back"
      aria-label={draft ? 'Back to the automations' : 'Back to the page'}
      title={draft ? 'Back to the automations' : 'Back to the page'}
      onclick={draft ? onlist : onclose}
    >
      <Icon name="arrow-left" />
      <span>Back</span>
    </button>
  </header>
  <div class="automations-page-content">
    {#if draft}
      {#key draft.id}
        <AutomationEditor
          {draft}
          {restored}
          labelledby={`${uid}-title`}
          {variables}
          {check}
          {complete}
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
            <li class="access-row automation-entry">
              <div class="automation-entry-text">
                <strong>{entry.automation.name || 'Unnamed automation'}</strong>
                {#if unsaved?.(entry.id)}
                  <span class="small automation-entry-unsaved">Has changes you did not save</span>
                {/if}
                <span class="muted small">
                  {#if !analysis}
                    Cannot run: {entry.report.problems[0]?.message ??
                      'this version does not understand it'}
                  {:else if analysis.runs_offline}
                    Runs offline · watches {locationLabels(entry.automation, analysis.watches).join(', ')}
                  {:else}
                    Needs the server · {scheduleLabel(analysis.every_minutes ?? 1)}{analysis
                      .watches.length > 0
                      ? ` · watches ${locationLabels(entry.automation, analysis.watches).join(', ')}`
                      : ''}
                  {/if}
                  {#if analysis && analysis.writes.length > 0}
                    · writes {locationLabels(entry.automation, analysis.writes).join(', ')}
                  {/if}
                </span>
                {#if lastRun(status)}
                  <span class="muted small">{lastRun(status)}</span>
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
                <button
                  type="button"
                  class="secondary small"
                  onclick={() => onedit(entry.id)}
                >
                  {canEdit ? 'Edit' : 'View'}
                </button>
                {#if canEdit}
                  <button
                    type="button"
                    class="icon-button danger"
                    aria-label={`Delete “${entry.automation.name}”`}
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
  {#if !draft}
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
