<script lang="ts">
  import AutomationEditor from './AutomationEditor.svelte'
  import Icon from '@/lib/components/common/Icon.svelte'
  import { modalDialog } from '@/lib/components/common/modalDialog'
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
    onclose: () => void
    onnew: () => void
    onedit: (id: string) => void
    ontoggle: (id: string, enabled: boolean) => void
    onremove: (id: string) => void
    onsave: (draft: AutomationDraft) => boolean
    oncancel: () => void
  }

  let {
    pageTitle,
    automations,
    draft,
    creating,
    canEdit,
    variables,
    check,
    complete,
    serverStatus,
    analyze,
    ondirty,
    onclose,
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
</script>

<dialog
  class="access-dialog automations-dialog"
  aria-labelledby={`${uid}-title`}
  use:modalDialog={onclose}
>
  <div class="access-header">
    <div>
      <h1 id={`${uid}-title`} class="automations-title">Automations of “{pageTitle}”</h1>
      <p class="muted small">
        When something happens, if every condition holds, then write. A change runs the
        automations that watch it on the device that makes it, offline too; schedules run
        on the server.
      </p>
    </div>
    <button class="drawer-close" aria-label="Close automations" onclick={onclose}>
      <Icon name="close" size={18} />
    </button>
  </div>
  <div class="access-body">
    {#if draft}
      {#key draft.id}
        <AutomationEditor
          {draft}
          {creating}
          {variables}
          {check}
          {complete}
          {canEdit}
          {analyze}
          {ondirty}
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
                <span class="muted small">
                  {#if !analysis}
                    This version cannot run it.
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
                    onchange={(event) => ontoggle(entry.id, event.currentTarget.checked)}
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
    <div class="access-footer">
      <span class="muted small">
        {canEdit ? 'Automations are part of this page.' : 'You can view these automations.'}
      </span>
      {#if canEdit}
        <!-- dialog: focus starts on the primary action. -->
        <!-- svelte-ignore a11y_autofocus -->
        <button type="button" autofocus onclick={onnew}>New automation</button>
      {/if}
    </div>
  {/if}
</dialog>
