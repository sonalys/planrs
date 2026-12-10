<script lang="ts">
  /*
   * Dedicated detail page for an installed plugin (DR-0072, DR-0084, DR-0093,
   * FR-PLUGIN-022, FR-PLUGIN-023, FR-PLUGIN-058, FR-PLUGIN-064, FR-PLUGIN-087,
   * FR-PLUGIN-097):
   * - Hero card with integrated inline expandable Settings (plugin config,
   *   background budgets, expandable Network & sandbox, expandable Storage +
   *   Empty storage) instead of a modal popup.
   * - Unified Activity card combining persistent background activity status,
   *   telemetry, restart control, and collapsed-by-default live logs.
   * - Unified expandable, filterable, sortable Automation API explorer
   *   (`PluginApiExplorer`) using flow-editor `{ field: type }` schemas
   *   (`flowTypeLabel`, FR-AUTO-252).
   */
  import { tick } from 'svelte'
  import Chip, { type ChipTone } from '@/lib/components/common/Chip.svelte'
  import Icon from '@/lib/components/common/Icon.svelte'
  import PluginApiExplorer from './PluginApiExplorer.svelte'
  import PluginIcon from './PluginIcon.svelte'
  import PluginInlineSandbox from './PluginInlineSandbox.svelte'
  import PluginInlineSettings from './PluginInlineSettings.svelte'
  import PluginLogPanel from './PluginLogPanel.svelte'
  import { FieldErrors } from './fieldErrors.svelte'
  import type {
    AvailableUpdate,
    BackgroundStatus,
    Installation,
    PluginTrigger,
    StorePlugin,
  } from '@/lib/api/plugins'
  import {
    MAX_PLUGIN_NAME_CHARS,
    type SaveOutcome,
    backgroundStatusLabel,
    capabilityLabel,
    installationStatus,
    validatePluginName,
  } from '@/lib/app/plugins/plugins.svelte'

  interface Props {
    installation: Installation
    update: AvailableUpdate | null
    /** Whether store indexes were checked cleanly and confirmed no newer version. */
    updateChecked: boolean
    busy: boolean
    online: boolean
    /** Whether secrets can be saved on this server (FR-PLUGIN-032). */
    secretKey: boolean
    /** Whether the inline Settings panel under the hero card is expanded. */
    settingsOpen?: boolean
    /** Store entry for installing an optional extra instance with separate settings. */
    storeEntry: { indexId: string; plugin: StorePlugin; version: string } | null
    /** Renders an inline back button only when no outer Settings back button is wired. */
    showBackButton?: boolean
    onBack: () => void
    onRename: (name: string) => Promise<SaveOutcome>
    onToggle: (input: HTMLInputElement) => void
    onToggleSettings: (open: boolean) => void
    onSavedSettings: (installation: Installation) => void
    onReviewUpdate: () => void
    onRestartBackground: () => void
    onEmptyStorage: () => void
    onRemove: () => void
    onInstallAnother: () => void
  }

  let {
    installation,
    update,
    updateChecked,
    busy,
    online,
    secretKey,
    settingsOpen = false,
    storeEntry,
    showBackButton = true,
    onBack,
    onRename,
    onToggle,
    onToggleSettings,
    onSavedSettings,
    onReviewUpdate,
    onRestartBackground,
    onEmptyStorage,
    onRemove,
    onInstallAnother,
  }: Props = $props()

  const uid = $props.id()
  const statusId = `${uid}-status`
  const settingsPanelId = `${uid}-settings-panel`
  const settingsTitleId = `${uid}-settings-title`
  const sandboxPanelId = `${uid}-sandbox-panel`
  const sandboxTitleId = `${uid}-sandbox-title`
  const logId = `${uid}-log`
  const logsTitleId = `${uid}-logs-title`

  /** Native `switch` attribute paired with accessible pill-switch styling (`switch` guide). */
  const switchAttribute: Record<string, string> = { switch: '' }

  /** FR-PLUGIN-064: collapsed by default on the extension's page. */
  let logOpen = $state(false)
  let sandboxOpen = $state(false)

  // FR-PLUGIN-102, DR-0095: inline rename in hero header without disturbing settings or background tasks.
  let renaming = $state(false)
  let renameDraft = $state('')
  let renamingBusy = $state(false)
  let renameServerError = $state('')
  let renameFormEl = $state<HTMLFormElement | null>(null)
  let renameInputEl = $state<HTMLInputElement | null>(null)
  let renameTriggerEl = $state<HTMLButtonElement | null>(null)
  const renameErrors = new FieldErrors()
  const renameErrorText = $derived(renameErrors.shown.name ?? renameServerError)
  const renameInvalid = $derived(Boolean(renameErrorText))

  let lastInstallationId = ''
  $effect(() => {
    if (installation.id !== lastInstallationId) {
      lastInstallationId = installation.id
      renaming = false
      renameDraft = installation.name
      renameServerError = ''
      renameErrors.clear()
    }
  })

  function syncRenameValidity(input?: HTMLInputElement | null): void {
    const targetInput = input ?? renameInputEl
    if (!targetInput) return
    targetInput.setCustomValidity(validatePluginName(renameDraft) ?? '')
  }

  async function openRename(): Promise<void> {
    if (!online || busy) return
    renameDraft = installation.name
    renameServerError = ''
    renameErrors.clear()
    renaming = true
    await tick()
    syncRenameValidity()
    renameInputEl?.focus()
    renameInputEl?.select()
  }

  async function cancelRename(): Promise<void> {
    if (renamingBusy) return
    renaming = false
    renameServerError = ''
    renameErrors.clear()
    await tick()
    renameTriggerEl?.focus()
  }

  async function submitRename(event: SubmitEvent): Promise<void> {
    event.preventDefault()
    if (!renameFormEl || renamingBusy || !online) return
    renameServerError = ''
    syncRenameValidity()
    if (!renameErrors.check(renameFormEl)) return
    const trimmed = renameDraft.trim()
    if (trimmed === installation.name) {
      await cancelRename()
      return
    }
    renamingBusy = true
    const outcome = await onRename(trimmed)
    renamingBusy = false
    if (outcome.ok) {
      renaming = false
      renameServerError = ''
      renameErrors.clear()
      await tick()
      renameTriggerEl?.focus()
      return
    }
    renameServerError =
      outcome.problems.find((p) => p.field === 'name')?.message ?? outcome.message
    await tick()
    renameInputEl?.focus()
  }

  const hasPluginSettings = $derived((installation.manifest.config ?? []).length > 0)
  const updateTone = $derived<ChipTone>(
    update?.key_mismatch || update?.host_unsupported
      ? 'bad'
      : update?.major_bump || update?.host_changed
        ? 'warn'
        : 'accent',
  )

  function backgroundTone(bgStatus: BackgroundStatus): ChipTone {
    switch (bgStatus) {
      case 'running':
        return 'good'
      case 'restarting':
        return 'warn'
      case 'failed':
        return 'bad'
      case 'not_granted':
      case 'stopped':
      case 'disabled':
        return 'neutral'
    }
  }

  const status = $derived(installationStatus(installation))
  const capabilities = $derived.by(() => {
    if (installation.capabilities && installation.capabilities.length > 0) {
      return installation.capabilities
    }
    if (
      installation.manifest.plugin.capabilities &&
      installation.manifest.plugin.capabilities.length > 0
    ) {
      return installation.manifest.plugin.capabilities
    }
    const inferred: string[] = []
    if (installation.functions.length > 0 || installation.triggers.length > 0) {
      inferred.push('automations')
    }
    if (installation.manifest.sandbox?.background) inferred.push('background')
    if (installation.triggers.length > 0) inferred.push('triggers')
    return inferred
  })
  const triggers = $derived<PluginTrigger[]>(installation.triggers)
  const backgroundRequest = $derived(installation.manifest.sandbox?.background ?? null)
  const background = $derived(installation.background)
  const hasBackground = $derived(Boolean(background || backgroundRequest))
  const canRestartBackground = $derived(
    online && !busy && installation.enabled && installation.limits.background_allowed,
  )

  function backgroundIcon(
    bgStatus: BackgroundStatus,
  ): 'bolt' | 'refresh' | 'clock' | 'alert-circle' | 'shield' {
    switch (bgStatus) {
      case 'running':
        return 'bolt'
      case 'restarting':
        return 'refresh'
      case 'failed':
        return 'alert-circle'
      case 'not_granted':
        return 'shield'
      case 'stopped':
      case 'disabled':
        return 'clock'
    }
  }

  const icon = $derived(installation.icon ?? installation.manifest.plugin.icon ?? null)

  const when = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' })
  function timeText(at: string): string {
    const date = new Date(at)
    return Number.isNaN(date.getTime()) ? at : when.format(date)
  }
</script>

<div class="plugin-detail">
  {#if showBackButton}
    <div class="detail-nav">
      <button type="button" class="secondary small back-btn" onclick={onBack}>
        <Icon name="arrow-left" size={14} />
        <span>Back to plugins</span>
      </button>
    </div>
  {/if}

  <section class="card detail-hero" data-status={status.kind} aria-label={installation.name}>
    <div class="detail-hero-top">
      <div class="detail-hero-identity">
        <PluginIcon {icon} size="lg" />
        <div class="detail-hero-copy">
          <div class="detail-title-row">
            {#if renaming}
              <form
                bind:this={renameFormEl}
                class="detail-rename-form"
                aria-label={`Rename ${installation.name}`}
                novalidate
                onsubmit={(event) => void submitRename(event)}
                {@attach renameErrors.attach}
              >
                <div class="detail-rename-controls">
                  <label for={`${uid}-rename-name`} class="visually-hidden">Display name</label>
                  <input
                    bind:this={renameInputEl}
                    id={`${uid}-rename-name`}
                    name="name"
                    data-label="the display name"
                    required
                    maxlength={MAX_PLUGIN_NAME_CHARS}
                    autocomplete="off"
                    disabled={renamingBusy}
                    bind:value={renameDraft}
                    oninput={(event) => {
                      renameServerError = ''
                      syncRenameValidity(event.currentTarget)
                    }}
                    onkeydown={(event) => {
                      if (event.key === 'Escape') {
                        event.preventDefault()
                        void cancelRename()
                      }
                    }}
                    aria-invalid={renameInvalid ? 'true' : 'false'}
                    aria-describedby={renameInvalid ? `${uid}-rename-error` : undefined}
                  />
                  <button type="submit" class="small" disabled={renamingBusy || !online}>
                    {renamingBusy ? 'Saving' : 'Save name'}
                  </button>
                  <button
                    type="button"
                    class="secondary small"
                    disabled={renamingBusy}
                    onclick={() => void cancelRename()}
                  >
                    Cancel
                  </button>
                </div>
                {#if renameInvalid}
                  <p id={`${uid}-rename-error`} class="error small detail-rename-error">
                    <span class="visually-hidden">Error:</span>{' '}{renameErrorText}
                  </p>
                {/if}
                <p class="visually-hidden" aria-live="polite">{renameErrors.announcement}</p>
              </form>
            {:else}
              <h4>{installation.name}</h4>
              <button
                bind:this={renameTriggerEl}
                type="button"
                class="secondary small rename-btn"
                disabled={busy || !online}
                onclick={() => void openRename()}
              >
                <Icon name="pencil" size={12} />
                <span>Rename{' '}<span class="visually-hidden">{installation.name}</span></span>
              </button>
            {/if}
            {#if update}
              <Chip
                tone={updateTone}
                icon={update.key_mismatch || update.major_bump || update.host_changed
                  ? 'alert-triangle'
                  : 'arrow-up-circle'}
              >
                {#if update.key_mismatch}
                  Key mismatch
                {:else if update.host_unsupported}
                  Host unsupported
                {:else if update.major_bump || update.host_changed}
                  v{update.latest_version} major update
                {:else}
                  v{update.latest_version} available
                {/if}
              </Chip>
            {:else if updateChecked}
              <Chip tone="good" icon="check">Latest</Chip>
            {/if}
          </div>

          <div class="detail-meta-line muted small">
            {#if installation.name !== installation.plugin_name}
              <span>{installation.plugin_name}</span>
              <span class="meta-dot" aria-hidden="true">·</span>
            {/if}
            <span>v{installation.version}</span>
            <span class="meta-dot" aria-hidden="true">·</span>
            <code class="detail-plugin-id">{installation.plugin_id}</code>
          </div>

          {#if installation.summary}
            <p class="small detail-summary">{installation.summary}</p>
          {/if}

          {#if capabilities.length > 0}
            <div class="detail-caps-row" aria-label="Capabilities">
              {#each capabilities as cap (cap)}
                <Chip size="sm">{capabilityLabel(cap)}</Chip>
              {/each}
            </div>
          {/if}

          {#if status.kind === 'on'}
            <span id={statusId} class="visually-hidden">On</span>
          {:else if status.kind === 'off'}
            <p id={statusId} class="small detail-status" data-status="off">
              Turned off by an administrator
            </p>
          {:else}
            <p id={statusId} class="small detail-status" data-status="failed" role="alert">
              <Icon name="alert-circle" size={14} />
              <span>
                Failed to load ({status.step}): {status.message}
                {#if status.at}
                  — <time datetime={status.at}>{timeText(status.at)}</time>
                {/if}
              </span>
            </p>
          {/if}
        </div>
      </div>

      <div class="detail-hero-actions">
        <div class="plugin-switch">
          <input
            id={`${uid}-on`}
            type="checkbox"
            {...switchAttribute}
            checked={installation.enabled}
            disabled={busy || !online}
            aria-describedby={statusId}
            onchange={(event) => onToggle(event.currentTarget)}
          />
          <label for={`${uid}-on`}>
            On<span class="visually-hidden">: {installation.name}</span>
          </label>
        </div>
        <button type="button" class="secondary small danger-text" onclick={onRemove}>
          Remove{' '}<span class="visually-hidden">{installation.name}</span>
        </button>
      </div>
    </div>

    {#if update}
      <div
        class="update-callout"
        data-risk={update.key_mismatch || update.host_unsupported
          ? 'blocked'
          : update.major_bump || update.host_changed
            ? 'caution'
            : 'normal'}
        role={update.key_mismatch ? 'alert' : undefined}
      >
        <div class="update-callout-text">
          <Icon
            name={update.key_mismatch || update.major_bump || update.host_changed
              ? 'alert-triangle'
              : 'arrow-up-circle'}
            size={16}
          />
          <div>
            <strong>
              Update available: v{update.current_version} → v{update.latest_version}
            </strong>
            <span class="muted small"> · from {update.index_name}</span>
            {#if update.key_mismatch}
              <p class="small">
                Developer signing key mismatch detected in {update.index_name}. Updating is blocked.
              </p>
            {:else if update.host_unsupported}
              <p class="small">
                Requires an unsupported host API version. Check server version before updating.
              </p>
            {:else if update.major_bump || update.host_changed}
              <p class="small">
                Major or host API change — review breaking changes before updating.
              </p>
            {/if}
          </div>
        </div>
        <button type="button" class="small" disabled={!online} onclick={onReviewUpdate}>
          Review update{' '}<span class="visually-hidden">for {installation.name}</span>
        </button>
      </div>
    {/if}

    {#if hasPluginSettings}
      <div class="card-disclosure-section has-divider">
        <button
          type="button"
          class="card-disclosure-btn"
          aria-expanded={settingsOpen}
          aria-controls={settingsPanelId}
          onclick={() => onToggleSettings(!settingsOpen)}
        >
          <span class="card-disclosure-copy">
            <Icon name={settingsOpen ? 'chevron-down' : 'chevron-right'} size={15} />
            <span id={settingsTitleId} class="card-disclosure-title">
              Settings{' '}<span class="visually-hidden">of {installation.name}</span>
            </span>
          </span>
        </button>
        <div id={settingsPanelId} class="card-disclosure-body" hidden={!settingsOpen}>
          {#if settingsOpen}
            <PluginInlineSettings
              {installation}
              {secretKey}
              {online}
              onSaved={(updated) => {
                onSavedSettings(updated)
                onToggleSettings(false)
              }}
              onClose={() => onToggleSettings(false)}
            />
          {/if}
        </div>
      </div>
    {/if}

    <div class="card-disclosure-section has-divider">
      <button
        type="button"
        class="card-disclosure-btn"
        aria-expanded={sandboxOpen}
        aria-controls={sandboxPanelId}
        onclick={() => (sandboxOpen = !sandboxOpen)}
      >
        <span class="card-disclosure-copy">
          <Icon name={sandboxOpen ? 'chevron-down' : 'chevron-right'} size={15} />
          <span id={sandboxTitleId} class="card-disclosure-title">
            Sandbox{' '}<span class="visually-hidden">of {installation.name}</span>
          </span>
        </span>
      </button>
      <div id={sandboxPanelId} class="card-disclosure-body" hidden={!sandboxOpen}>
        {#if sandboxOpen}
          <PluginInlineSandbox
            {installation}
            {online}
            {onEmptyStorage}
            onSaved={(updated) => {
              onSavedSettings(updated)
              sandboxOpen = false
            }}
            onClose={() => (sandboxOpen = false)}
          />
        {/if}
      </div>
    </div>
  </section>

  <!-- Unified Activity card: live persistent background activity (FR-PLUGIN-097) + collapsed-by-default logs (FR-PLUGIN-064) -->
  <section
    class="card detail-card activity-card"
    data-bg-status={background?.status}
    aria-labelledby={`${uid}-activity-title`}
  >
    <div class="detail-card-head">
      <div class="detail-card-title-group">
        <h5 id={`${uid}-activity-title`}>Activity</h5>
        {#if background}
          <Chip
            tone={backgroundTone(background.status)}
            icon={backgroundIcon(background.status)}
            role={background.status === 'failed' ? 'alert' : 'status'}
          >
            {backgroundStatusLabel(background.status)}
          </Chip>
          {#if background.status === 'not_granted'}
            <span class="muted small">Allow in Sandbox to start</span>
          {:else if background.status === 'disabled'}
            <span class="muted small">Plugin is turned off</span>
          {/if}
        {/if}
      </div>
      {#if hasBackground}
        <button
          type="button"
          class="secondary small restart-bg-btn"
          disabled={!canRestartBackground}
          onclick={onRestartBackground}
        >
          <Icon name="refresh" size={13} />
          <span>
            Restart{' '}<span class="visually-hidden">background of {installation.name}</span>
          </span>
        </button>
      {/if}
    </div>

    {#if hasBackground}
      {#if backgroundRequest?.summary}
        <p class="muted small background-summary">{backgroundRequest.summary}</p>
      {/if}

      {#if background}
        <dl class="detail-dl background-telemetry-dl">
          <div>
            <dt>Events emitted</dt>
            <dd class="tabular-num">{background.events_emitted}</dd>
          </div>
          <div>
            <dt>Restarts</dt>
            <dd class="tabular-num">{background.restarts}</dd>
          </div>
          <div>
            <dt>Rolling budgets</dt>
            <dd class="small tabular-num">
              {installation.limits.background_requests_per_minute} req/min ·
              {installation.limits.background_events_per_minute} events/min
            </dd>
          </div>
          {#if background.started_at}
            <div>
              <dt>Started</dt>
              <dd>
                <time datetime={background.started_at}>{timeText(background.started_at)}</time>
              </dd>
            </div>
          {/if}
          {#if background.last_heartbeat_at}
            <div>
              <dt>Last heartbeat</dt>
              <dd>
                <time datetime={background.last_heartbeat_at}>
                  {timeText(background.last_heartbeat_at)}
                </time>
              </dd>
            </div>
          {/if}
          {#if background.last_event_at}
            <div>
              <dt>Last event</dt>
              <dd>
                <time datetime={background.last_event_at}>
                  {timeText(background.last_event_at)}
                </time>
              </dd>
            </div>
          {/if}
        </dl>

        {#if background.last_error}
          <p class="error small background-last-error" role="alert">
            Last error: {background.last_error}
          </p>
        {/if}
      {/if}
    {/if}

    <!-- FR-PLUGIN-064: Show logs directly when they are Activity's only content; collapse behind a Logs disclosure when persistent background activity is present -->
    {#if hasBackground}
      <div class="card-disclosure-section has-divider">
        <button
          type="button"
          class="card-disclosure-btn"
          aria-expanded={logOpen}
          aria-controls={logId}
          onclick={() => (logOpen = !logOpen)}
        >
          <span class="card-disclosure-copy">
            <Icon name={logOpen ? 'chevron-down' : 'chevron-right'} size={15} />
            <span id={logsTitleId} class="card-disclosure-title">
              Logs{' '}<span class="visually-hidden">of {installation.name}</span>
            </span>
          </span>
        </button>
        <div id={logId} class="card-disclosure-body" hidden={!logOpen}>
          {#if logOpen}
            <PluginLogPanel installationId={installation.id} pluginName={installation.name} />
          {/if}
        </div>
      </div>
    {:else}
      <PluginLogPanel installationId={installation.id} pluginName={installation.name} />
    {/if}
  </section>

  <PluginApiExplorer
    pluginName={installation.name}
    {triggers}
    functions={installation.functions}
    backgroundAllowed={installation.limits.background_allowed}
  />

  {#if storeEntry}
    <section class="card detail-card detail-extra-instance">
      <div class="detail-extra-copy">
        <strong class="small">Need separate credentials or settings?</strong>
        <p class="muted small">
          You can install another instance of {installation.plugin_name} with its own name and
          settings.
        </p>
      </div>
      <button
        type="button"
        class="secondary small nowrap-btn"
        disabled={!online}
        onclick={onInstallAnother}
      >
        Install another instance
      </button>
    </section>
  {/if}
</div>

<style>
  .plugin-detail {
    display: flex;
    flex-direction: column;
    gap: 0.9rem;
  }

  .detail-nav {
    display: flex;
    align-items: center;
  }

  .back-btn {
    display: inline-flex;
    align-items: center;
    gap: 0.35rem;
  }

  .detail-hero {
    container-type: inline-size;
    display: flex;
    flex-direction: column;
    gap: 0.9rem;
    padding: 1.05rem 1.15rem;
  }

  .detail-hero[data-status='failed'] {
    border-color: color-mix(in oklab, var(--bad) 55%, var(--border));
  }

  .detail-hero-top {
    display: flex;
    flex-direction: column;
    gap: 0.9rem;
  }

  @container (min-width: 36rem) {
    .detail-hero-top {
      flex-direction: row;
      justify-content: space-between;
      align-items: flex-start;
    }
  }

  .detail-hero-identity {
    display: flex;
    align-items: flex-start;
    gap: 0.9rem;
    min-inline-size: 0;
    flex: 1;
  }

  .detail-hero-copy {
    display: flex;
    flex-direction: column;
    gap: 0.3rem;
    min-inline-size: 0;
  }

  .detail-title-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.5rem;
  }

  .detail-title-row h4 {
    margin: 0;
    font-size: 1.08rem;
    line-height: 1.25;
  }

  .rename-btn {
    display: inline-flex;
    align-items: center;
    gap: 0.3rem;
  }

  .detail-rename-form {
    display: flex;
    flex-direction: column;
    gap: 0.3rem;
    min-inline-size: 0;
  }

  .detail-rename-controls {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.4rem;
  }

  .detail-rename-controls input {
    min-inline-size: 12rem;
    max-inline-size: 20rem;
    padding: 0.32rem 0.55rem;
    font-size: 0.92rem;
  }

  .detail-rename-controls input:user-invalid,
  .detail-rename-controls input[aria-invalid='true'] {
    border-color: var(--bad);
  }

  .detail-rename-error {
    margin: 0;
  }

  .detail-meta-line {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.35rem;
    line-height: 1.4;
  }

  .detail-plugin-id {
    font-size: 0.76rem;
    padding: 0;
    border: 0;
    background: transparent;
    color: var(--muted);
  }

  .meta-dot {
    opacity: 0.55;
  }

  .detail-caps-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.35rem;
    margin-block-start: 0.2rem;
  }

  .detail-summary {
    margin: 0.15rem 0 0;
    color: var(--text);
    line-height: 1.48;
  }

  .detail-status {
    display: inline-flex;
    align-items: center;
    gap: 0.35rem;
    margin: 0.25rem 0 0;
  }

  .detail-status[data-status='off'] {
    color: var(--muted);
  }

  .detail-status[data-status='failed'] {
    color: var(--bad);
  }

  .detail-hero-actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.5rem;
    flex-shrink: 0;
  }

  .plugin-switch {
    display: inline-flex;
    align-items: center;
    gap: 0.45rem;
    padding-inline-end: 0.35rem;
  }

  .plugin-switch input[type='checkbox'] {
    position: relative;
    appearance: none;
    inline-size: 34px;
    block-size: 20px;
    padding: 0;
    margin: 0;
    border-radius: var(--radius-pill, 999px);
    border: 1px solid color-mix(in oklab, var(--muted) 55%, var(--border-strong));
    background: var(--bg);
    cursor: pointer;
    flex-shrink: 0;
    transition:
      background-color 140ms ease,
      border-color 140ms ease;
  }

  .plugin-switch input[type='checkbox']::before {
    content: '';
    position: absolute;
    inset-block-start: 2px;
    inset-inline-start: 2px;
    inline-size: 14px;
    block-size: 14px;
    border-radius: 50%;
    background: var(--muted);
    transition:
      transform 140ms ease,
      background-color 140ms ease;
  }

  .plugin-switch input[type='checkbox']:checked {
    background: var(--accent);
    border-color: var(--accent);
  }

  .plugin-switch input[type='checkbox']:checked::before {
    background: var(--on-accent);
    transform: translateX(14px);
  }

  .plugin-switch input[type='checkbox']:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }

  .plugin-switch input[type='checkbox']:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }

  .plugin-switch label {
    font-size: var(--text-sm, 0.875rem);
    font-weight: 500;
    color: var(--text);
    cursor: pointer;
    user-select: none;
  }

  @media (prefers-reduced-motion: reduce) {
    .plugin-switch input[type='checkbox'],
    .plugin-switch input[type='checkbox']::before {
      transition: none;
    }
  }

  @media (forced-colors: active) {
    .plugin-switch input[type='checkbox'] {
      border-color: ButtonText;
      background: Canvas;
    }

    .plugin-switch input[type='checkbox']::before {
      background: ButtonText;
    }

    .plugin-switch input[type='checkbox']:checked {
      background: Highlight;
      border-color: Highlight;
    }

    .plugin-switch input[type='checkbox']:checked::before {
      background: HighlightText;
    }
  }

  .update-callout {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 0.6rem;
    padding: 0.7rem 0.85rem;
    border-radius: var(--radius-md, 8px);
    border: 1px solid color-mix(in oklab, var(--accent) 40%, var(--border));
    background: color-mix(in oklab, var(--accent) 8%, var(--page));
  }

  .update-callout[data-risk='caution'] {
    border-color: color-mix(in oklab, var(--warn) 50%, var(--border));
    background: var(--warn-bg);
  }

  .update-callout[data-risk='blocked'] {
    border-color: color-mix(in oklab, var(--bad) 50%, var(--border));
    background: var(--bad-bg);
  }

  .update-callout-text {
    display: flex;
    align-items: flex-start;
    gap: 0.5rem;
    min-inline-size: 0;
    flex: 1 1 16rem;
  }

  .update-callout-text p {
    margin: 0.15rem 0 0;
  }

  .tabular-num {
    font-variant-numeric: tabular-nums;
  }

  .restart-bg-btn,
  .nowrap-btn {
    display: inline-flex;
    align-items: center;
    gap: 0.3rem;
    white-space: nowrap;
    flex-shrink: 0;
  }

  .detail-card {
    display: flex;
    flex-direction: column;
    gap: 0.65rem;
    padding: 0.95rem 1.1rem;
  }

  .detail-card h5 {
    margin: 0;
    font-size: 0.9rem;
    line-height: 1.3;
  }

  .detail-card-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem 0.75rem;
  }

  .detail-card-title-group {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.5rem;
    min-inline-size: 0;
  }

  .detail-dl {
    display: flex;
    flex-direction: column;
    gap: 0.6rem;
    margin: 0;
  }

  .detail-dl > div {
    display: flex;
    flex-direction: column;
    gap: 0.18rem;
  }

  .detail-dl dt {
    font-size: 0.72rem;
    color: var(--muted);
  }

  .detail-dl dd {
    margin: 0;
    font-size: 0.84rem;
    color: var(--text);
    overflow-wrap: anywhere;
  }

  .activity-card[data-bg-status='failed'] {
    border-color: color-mix(in oklab, var(--bad) 55%, var(--border));
  }

  .background-summary,
  .background-last-error {
    margin: 0;
    line-height: 1.48;
  }

  .background-telemetry-dl {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 9rem), 1fr));
    gap: 0.75rem 1.25rem;
    padding-block-start: 0.7rem;
    border-block-start: 1px solid var(--border);
  }

  .card-disclosure-section {
    display: flex;
    flex-direction: column;
    margin-inline: -0.35rem;
  }

  .card-disclosure-section.has-divider {
    padding-block-start: 0.45rem;
    border-block-start: 1px solid var(--border);
  }

  .card-disclosure-btn {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem;
    inline-size: 100%;
    padding: 0.5rem 0.35rem;
    border: 0;
    border-radius: var(--radius-md, 6px);
    background: transparent;
    color: var(--text);
    text-align: start;
    cursor: pointer;
    font: inherit;
  }

  .card-disclosure-btn:hover {
    background: transparent;
    filter: none;
    color: var(--accent);
  }

  .card-disclosure-btn:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: -2px;
  }

  .card-disclosure-copy {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.45rem;
  }

  .card-disclosure-title {
    font-weight: 600;
    font-size: 0.86rem;
  }

  .card-disclosure-body {
    padding: 0.75rem 0.35rem 0.15rem;
  }

  .card-disclosure-body[hidden] {
    display: none;
  }

  .detail-extra-instance {
    flex-direction: row;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem;
  }

  .detail-extra-copy p {
    margin: 0.15rem 0 0;
  }

  .danger-text {
    color: var(--bad);
  }
</style>
