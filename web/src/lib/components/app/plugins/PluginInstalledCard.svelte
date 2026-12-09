<script lang="ts">
  /*
   * Installed plugin card (DR-0072, DR-0084): status (FR-PLUGIN-023), toggle
   * switch (FR-PLUGIN-022), bundled/generic icon (FR-PLUGIN-081), developer key
   * fingerprint (FR-PLUGIN-080), capabilities (FR-PLUGIN-085), clear update
   * status & callout (FR-PLUGIN-082, FR-PLUGIN-087), storage summary
   * (FR-PLUGIN-058), and link to the extension's detail page (FR-PLUGIN-064).
   */
  import Icon from '@/lib/components/common/Icon.svelte'
  import PluginIcon from './PluginIcon.svelte'
  import type { AvailableUpdate, Installation } from '@/lib/api/plugins'
  import {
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
    onEdit: () => void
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
    onEdit,
    onReviewUpdate,
    onRemove,
  }: Props = $props()

  const uid = $props.id()
  const statusId = `${uid}-status`

  /** Native `switch` attribute with graceful checkbox fallback (`switch` guide). */
  const switchAttribute: Record<string, string> = { switch: '' }

  const status = $derived(installationStatus(installation))
  const capabilities = $derived(
    installation.capabilities && installation.capabilities.length > 0
      ? installation.capabilities
      : installation.manifest.plugin.capabilities &&
          installation.manifest.plugin.capabilities.length > 0
        ? installation.manifest.plugin.capabilities
        : installation.functions.length > 0
          ? ['automations']
          : [],
  )
  const icon = $derived(installation.icon ?? installation.manifest.plugin.icon ?? null)
  const fingerprint = $derived(installation.public_key_fingerprint || '')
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
  <article class="installed-card" data-status={status.kind} data-has-update={update ? 'true' : undefined}>
    <div class="installed-card-top">
      <div class="installed-card-head">
        <PluginIcon {icon} size="md" />
        <div class="installed-card-title">
          <div class="installed-identity">
            <button type="button" class="installed-name-btn" onclick={onOpenDetail}>
              <strong class="installed-name">{installation.name}</strong>
            </button>
            <code class="installed-alias">{installation.alias}</code>
            <span class="plugin-badge version-badge">v{installation.version}</span>
            {#if update}
              <span
                class="plugin-badge update-badge"
                data-risk={update.key_mismatch || update.host_unsupported
                  ? 'blocked'
                  : update.major_bump || update.host_changed
                    ? 'caution'
                    : 'normal'}
              >
                <Icon
                  name={update.key_mismatch || update.major_bump || update.host_changed
                    ? 'alert-triangle'
                    : 'arrow-up-circle'}
                  size={12}
                />
                <span>
                  {#if update.key_mismatch}
                    Key mismatch
                  {:else if update.host_unsupported}
                    Host unsupported
                  {:else if update.major_bump || update.host_changed}
                    v{update.latest_version} major update
                  {:else}
                    v{update.latest_version} available
                  {/if}
                </span>
              </span>
            {:else if updateChecked}
              <span class="plugin-badge current-badge">
                <Icon name="check" size={12} />
                <span>Up to date</span>
              </span>
            {/if}
            {#each capabilities as cap (cap)}
              <span class="plugin-badge cap-badge">{capabilityLabel(cap)}</span>
            {/each}
          </div>
          {#if installation.summary}
            <p class="muted small installed-summary">{installation.summary}</p>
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

    <div class="installed-meta">
      <p id={statusId} class="small plugin-status" data-status={status.kind}>
        {#if status.kind === 'on'}
          <Icon name="check" size={14} />
          <span>On</span>
        {:else if status.kind === 'off'}
          <span>Turned off by an administrator</span>
        {:else}
          <Icon name="alert-circle" size={14} />
          <span>
            Failed to load ({status.step}): {status.message}
            {#if status.at}
              — <time datetime={status.at}>{timeText(status.at)}</time>
            {/if}
          </span>
        {/if}
      </p>

      <div class="installed-submeta muted small">
        <span>
          Storage: {formatBytes(installation.storage.used)} of {formatBytes(
            installation.storage.limit,
          )}
          {#if installation.storage.limit > 0}
            ({storagePercent}%)
          {/if}
        </span>
        {#if fingerprint}
          <span class="key-chip" title={installation.public_key}>
            <Icon name="shield" size={13} />
            <span>Key {fingerprint}</span>
          </span>
        {/if}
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
        <button
          type="button"
          class="small"
          disabled={!online}
          onclick={onReviewUpdate}
        >
          Review update{' '}<span class="visually-hidden">for {installation.alias}</span>
        </button>
      </div>
    {/if}

    <div class="installed-actions">
      <button type="button" class="secondary small" onclick={onOpenDetail}>
        Manage{' '}<span class="visually-hidden">{installation.alias}</span>
      </button>
      <button type="button" class="secondary small" onclick={onEdit}>
        Settings{' '}<span class="visually-hidden">of {installation.alias}</span>
      </button>
      <button type="button" class="secondary small danger-text" onclick={onRemove}>
        Remove{' '}<span class="visually-hidden">{installation.alias}</span>
      </button>
    </div>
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
    gap: 0.65rem;
    padding: 0.9rem 1rem;
    border: 1px solid var(--border);
    border-radius: var(--radius-lg, 10px);
    background: var(--page);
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
    gap: 0.6rem;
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
    gap: 0.75rem;
    min-inline-size: 0;
  }

  .installed-card-title {
    display: flex;
    flex-direction: column;
    gap: 0.2rem;
    min-inline-size: 0;
  }

  .installed-identity {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.4rem;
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
    font-size: 0.95rem;
  }

  .installed-alias {
    font-size: 0.8rem;
    padding: 0.08rem 0.35rem;
    border-radius: 4px;
    background: var(--bg);
    border: 1px solid var(--border);
  }

  .installed-summary {
    margin: 0;
  }

  .plugin-badge {
    display: inline-flex;
    align-items: center;
    gap: 0.22rem;
    padding: 0.08rem 0.42rem;
    border-radius: 999px;
    font-size: 0.72rem;
    font-weight: 600;
    line-height: 1.4;
  }

  .version-badge {
    background: var(--bg);
    border: 1px solid var(--border);
    color: var(--muted);
  }

  .cap-badge {
    background: color-mix(in oklab, var(--accent) 12%, var(--page));
    color: var(--accent);
    border: 1px solid color-mix(in oklab, var(--accent) 26%, transparent);
  }

  .current-badge {
    background: color-mix(in oklab, var(--ok, #16794b) 12%, var(--page));
    color: var(--ok, #16794b);
  }

  .update-badge {
    background: color-mix(in oklab, var(--accent) 14%, var(--page));
    color: var(--accent);
    border: 1px solid color-mix(in oklab, var(--accent) 32%, transparent);
  }

  .update-badge[data-risk='caution'] {
    background: color-mix(in oklab, var(--warn, #b45309) 14%, var(--page));
    color: var(--warn, #b45309);
    border-color: color-mix(in oklab, var(--warn, #b45309) 35%, transparent);
  }

  .update-badge[data-risk='blocked'] {
    background: color-mix(in oklab, var(--bad) 14%, var(--page));
    color: var(--bad);
    border-color: color-mix(in oklab, var(--bad) 35%, transparent);
  }

  .plugin-switch {
    display: inline-flex;
    align-items: center;
    gap: 0.45rem;
    flex-shrink: 0;
  }

  .plugin-switch input[type='checkbox'] {
    accent-color: var(--accent);
    cursor: pointer;
    margin: 0;
  }

  .plugin-switch input[type='checkbox']:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }

  .plugin-switch label {
    font-size: var(--text-sm, 0.875rem);
    cursor: pointer;
  }

  .installed-meta {
    display: flex;
    flex-direction: column;
    gap: 0.3rem;
  }

  .plugin-status {
    display: inline-flex;
    align-items: center;
    gap: 0.35rem;
    margin: 0;
  }

  .plugin-status[data-status='on'] {
    color: var(--ok, #16794b);
  }

  .plugin-status[data-status='off'] {
    color: var(--muted);
  }

  .plugin-status[data-status='failed'] {
    color: var(--bad);
  }

  .installed-submeta {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.75rem;
  }

  .key-chip {
    display: inline-flex;
    align-items: center;
    gap: 0.25rem;
    font-family: var(--mono);
    font-size: 0.75rem;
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
    border-color: color-mix(in oklab, var(--warn, #b45309) 55%, var(--border));
    background: color-mix(in oklab, var(--warn, #b45309) 10%, var(--page));
  }

  .update-callout[data-risk='blocked'] {
    border-color: color-mix(in oklab, var(--bad) 55%, var(--border));
    background: color-mix(in oklab, var(--bad) 10%, var(--page));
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
    padding-block-start: 0.2rem;
  }

  .danger-text {
    color: var(--bad);
  }
</style>
