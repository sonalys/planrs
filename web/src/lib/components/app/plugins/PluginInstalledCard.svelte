<script lang="ts">
  /*
   * Installed plugin card (DR-0072, DR-0084, DR-0093): status (FR-PLUGIN-023),
   * pill toggle switch (FR-PLUGIN-022), bundled/generic icon (FR-PLUGIN-081),
   * developer key fingerprint (FR-PLUGIN-080), quiet capability metadata
   * (FR-PLUGIN-085), crisp update / Latest status (FR-PLUGIN-082,
   * FR-PLUGIN-087), storage summary (FR-PLUGIN-058), background status
   * (FR-PLUGIN-097), and detail page navigation (FR-PLUGIN-064).
   */
  import Chip, { type ChipTone } from '@/lib/components/common/Chip.svelte'
  import Icon from '@/lib/components/common/Icon.svelte'
  import PluginIcon from './PluginIcon.svelte'
  import type { AvailableUpdate, BackgroundStatus, Installation } from '@/lib/api/plugins'
  import {
    backgroundStatusLabel,
    capabilityLabel,
    installationStatus,
  } from '@/lib/app/plugins/plugins.svelte'
  import { formatBytes } from '@/lib/utils/format'

  interface Props {
    installation: Installation
    update: AvailableUpdate | null
    /** Whether store indexes were checked cleanly and confirmed no newer version. */
    updateChecked: boolean
    busy: boolean
    online: boolean
    onOpenDetail: () => void
    onToggle: (input: HTMLInputElement) => void
    onReviewUpdate: () => void
    onRemove: () => void
  }

  let {
    installation,
    update,
    updateChecked,
    busy,
    online,
    onOpenDetail,
    onToggle,
    onReviewUpdate,
    onRemove,
  }: Props = $props()

  const uid = $props.id()
  const statusId = `${uid}-status`

  /** Native `switch` attribute paired with accessible pill-switch styling (`switch` guide). */
  const switchAttribute: Record<string, string> = { switch: '' }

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

  const updateTone = $derived<ChipTone>(
    update?.key_mismatch || update?.host_unsupported
      ? 'bad'
      : update?.major_bump || update?.host_changed
        ? 'warn'
        : 'accent',
  )

  const icon = $derived(installation.icon ?? installation.manifest.plugin.icon ?? null)
  const storagePercent = $derived(
    installation.storage.limit > 0
      ? Math.min(100, Math.round((installation.storage.used / installation.storage.limit) * 100))
      : 0,
  )

  const when = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' })
  function timeText(at: string): string {
    const date = new Date(at)
    return Number.isNaN(date.getTime()) ? at : when.format(date)
  }
</script>

<li class="installed-card-wrap">
  <article
    class="installed-card"
    data-status={status.kind}
    data-has-update={update ? 'true' : undefined}
  >
    <div class="installed-card-top">
      <div class="installed-card-head">
        <PluginIcon {icon} size="md" />
        <div class="installed-card-title">
          <div class="installed-identity">
            <button type="button" class="installed-name-btn" onclick={onOpenDetail}>
              <strong class="installed-name">{installation.name}</strong>
            </button>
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

          <div class="installed-meta-line muted small">
            <code class="installed-alias">{installation.alias}</code>
            <span class="meta-dot" aria-hidden="true">·</span>
            <span>v{installation.version}</span>
            {#if capabilities.length > 0}
              <span class="meta-dot" aria-hidden="true">·</span>
              <span class="installed-caps-text">
                {#each capabilities as cap, index (cap)}
                  {#if index > 0}<span class="meta-sep" aria-hidden="true">, </span>{/if}
                  <span>{capabilityLabel(cap)}</span>
                {/each}
              </span>
            {/if}
          </div>

          {#if installation.summary}
            <p class="small installed-summary">{installation.summary}</p>
          {/if}
        </div>
      </div>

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
          On<span class="visually-hidden">: {installation.alias}</span>
        </label>
      </div>
    </div>

    {#if status.kind === 'on'}
      <span id={statusId} class="visually-hidden">On</span>
    {:else if status.kind === 'off'}
      <p id={statusId} class="small plugin-status" data-status="off">
        Turned off by an administrator
      </p>
    {:else}
      <p id={statusId} class="small plugin-status" data-status="failed" role="alert">
        <Icon name="alert-circle" size={14} />
        <span>
          Failed to load ({status.step}): {status.message}
          {#if status.at}
            — <time datetime={status.at}>{timeText(status.at)}</time>
          {/if}
        </span>
      </p>
    {/if}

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
          Review update{' '}<span class="visually-hidden">for {installation.alias}</span>
        </button>
      </div>
    {/if}

    <footer class="installed-footer">
      <div class="installed-submeta muted small">
        {#if installation.background}
          <Chip
            tone={backgroundTone(installation.background.status)}
            icon={backgroundIcon(installation.background.status)}
          >
            Background: {backgroundStatusLabel(installation.background.status)}
          </Chip>
        {/if}
        <span class="tabular-num">
          Storage: {formatBytes(installation.storage.used)} of {formatBytes(
            installation.storage.limit,
          )}
          {#if installation.storage.limit > 0}
            ({storagePercent}%)
          {/if}
        </span>
      </div>

      <div class="installed-actions">
        <button type="button" class="secondary small" onclick={onOpenDetail}>
          Manage{' '}<span class="visually-hidden">{installation.alias}</span>
        </button>
        <button type="button" class="secondary small danger-text" onclick={onRemove}>
          Remove{' '}<span class="visually-hidden">{installation.alias}</span>
        </button>
      </div>
    </footer>
  </article>
</li>

<style>
  .installed-card-wrap {
    container-type: inline-size;
    list-style: none;
  }

  .installed-card {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
    padding: 0.95rem 1.05rem;
    border: 1px solid var(--border);
    border-radius: var(--radius-xl, 12px);
    background: var(--surface);
  }

  .installed-card[data-has-update='true'] {
    border-color: color-mix(in oklab, var(--accent) 42%, var(--border));
  }

  .installed-card[data-status='failed'] {
    border-color: color-mix(in oklab, var(--bad) 55%, var(--border));
  }

  .installed-card-top {
    display: flex;
    flex-direction: column;
    gap: 0.65rem;
  }

  @container (min-width: 28rem) {
    .installed-card-top {
      flex-direction: row;
      justify-content: space-between;
      align-items: flex-start;
    }
  }

  .installed-card-head {
    display: flex;
    align-items: flex-start;
    gap: 0.8rem;
    min-inline-size: 0;
    flex: 1;
  }

  .installed-card-title {
    display: flex;
    flex-direction: column;
    gap: 0.24rem;
    min-inline-size: 0;
  }

  .installed-identity {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.45rem;
  }

  .installed-name-btn {
    padding: 0;
    border: 0;
    background: transparent;
    color: var(--text);
    font: inherit;
    cursor: pointer;
    text-align: start;
  }

  .installed-name-btn:hover {
    color: var(--accent);
    text-decoration: underline;
  }

  .installed-name-btn:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
    border-radius: 4px;
  }

  .installed-name {
    font-size: 0.96rem;
    line-height: 1.3;
  }

  .installed-meta-line {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.35rem;
    line-height: 1.35;
  }

  .installed-alias {
    font-size: 0.76rem;
    padding: 0;
    border: 0;
    background: transparent;
    color: var(--text);
    font-weight: 500;
  }

  .meta-dot {
    opacity: 0.55;
  }

  .installed-caps-text {
    color: var(--muted);
  }

  .installed-summary {
    margin: 0.12rem 0 0;
    color: var(--text);
    line-height: 1.45;
  }

  .plugin-switch {
    display: inline-flex;
    align-items: center;
    gap: 0.45rem;
    flex-shrink: 0;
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

  .plugin-status {
    display: inline-flex;
    align-items: center;
    gap: 0.35rem;
    margin: 0;
  }

  .plugin-status[data-status='off'] {
    color: var(--muted);
  }

  .plugin-status[data-status='failed'] {
    color: var(--bad);
  }

  .installed-footer {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 0.65rem 1rem;
    padding-block-start: 0.65rem;
    border-block-start: 1px solid var(--border);
  }

  .installed-submeta {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.5rem 0.9rem;
  }

  .tabular-num {
    font-variant-numeric: tabular-nums;
  }

  .update-callout {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 0.6rem;
    padding: 0.65rem 0.8rem;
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

  .installed-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 0.45rem;
  }

  .danger-text {
    color: var(--bad);
  }
</style>
