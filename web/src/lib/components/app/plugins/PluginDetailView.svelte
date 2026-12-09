<script lang="ts">
  /*
   * Dedicated detail page for an installed plugin (DR-0072, DR-0084,
   * FR-PLUGIN-022, FR-PLUGIN-023, FR-PLUGIN-058, FR-PLUGIN-064, FR-PLUGIN-080,
   * FR-PLUGIN-087): shows status, update state, pinned developer key,
   * functions/capabilities, network grants & sandbox limits, storage usage,
   * and a collapsed-by-default log viewer using the shared Select component.
   */
  import Icon from '@/lib/components/common/Icon.svelte'
  import PluginIcon from './PluginIcon.svelte'
  import PluginLogPanel from './PluginLogPanel.svelte'
  import type { AvailableUpdate, Installation, StorePlugin } from '@/lib/api/plugins'
  import {
    capabilityLabel,
    grantLabel,
    installationStatus,
  } from '@/lib/app/plugins/plugins.svelte'
  import { typeLabel } from '@/lib/models/automations/automations'
  import { formatBytes } from '@/lib/utils/format'

  interface Props {
    installation: Installation
    update: AvailableUpdate | null
    /** Whether store indexes were checked cleanly and confirmed no newer version. */
    updateChecked: boolean
    busy: boolean
    online: boolean
    /** Store entry for installing an optional extra alias with separate settings. */
    storeEntry: { indexId: string; plugin: StorePlugin; version: string } | null
    onBack: () => void
    onToggle: (input: HTMLInputElement) => void
    onEdit: () => void
    onReviewUpdate: () => void
    onEmptyStorage: () => void
    onRemove: () => void
    onAddAlias: () => void
  }

  let {
    installation,
    update,
    updateChecked,
    busy,
    online,
    storeEntry,
    onBack,
    onToggle,
    onEdit,
    onReviewUpdate,
    onEmptyStorage,
    onRemove,
    onAddAlias,
  }: Props = $props()

  const uid = $props.id()
  const statusId = `${uid}-status`
  const logId = `${uid}-log`
  const logsTitleId = `${uid}-logs-title`

  /** Native `switch` attribute with graceful checkbox fallback (`switch` guide). */
  const switchAttribute: Record<string, string> = { switch: '' }

  /** FR-PLUGIN-064: collapsed by default on the extension's page. */
  let logOpen = $state(false)
  let keyCopied = $state(false)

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

  async function copyDeveloperKey(): Promise<void> {
    if (!installation.public_key) return
    try {
      await navigator.clipboard?.writeText(installation.public_key)
      keyCopied = true
      setTimeout(() => (keyCopied = false), 2000)
    } catch {
      keyCopied = false
    }
  }
</script>

<div class="plugin-detail">
  <div class="detail-nav">
    <button type="button" class="secondary small back-btn" onclick={onBack}>
      <Icon name="arrow-left" size={14} />
      <span>Back to plugins</span>
    </button>
  </div>

  <section class="card detail-hero" data-status={status.kind} aria-label={installation.name}>
    <div class="detail-hero-top">
      <div class="detail-hero-identity">
        <PluginIcon {icon} size="lg" />
        <div class="detail-hero-copy">
          <div class="detail-title-row">
            <h4>{installation.name}</h4>
            <code class="detail-alias">{installation.alias}</code>
            <span class="detail-badge version-badge">v{installation.version}</span>
            {#if update}
              <span
                class="detail-badge update-badge"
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
              <span class="detail-badge current-badge">
                <Icon name="check" size={12} />
                <span>Up to date</span>
              </span>
            {/if}
          </div>

          {#if installation.summary}
            <p class="muted small detail-summary">{installation.summary}</p>
          {/if}

          <div class="detail-badges-row">
            {#each capabilities as cap (cap)}
              <span class="detail-badge cap-badge">{capabilityLabel(cap)}</span>
            {/each}
            <span id={statusId} class="small detail-status" data-status={status.kind}>
              {#if status.kind === 'on'}
                <Icon name="check" size={13} />
                <span>On</span>
              {:else if status.kind === 'off'}
                <span>Turned off by an administrator</span>
              {:else}
                <Icon name="alert-circle" size={13} />
                <span>
                  Failed to load ({status.step}): {status.message}
                  {#if status.at}
                    — <time datetime={status.at}>{timeText(status.at)}</time>
                  {/if}
                </span>
              {/if}
            </span>
          </div>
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
            On<span class="visually-hidden">: {installation.alias}</span>
          </label>
        </div>
        <button type="button" class="secondary small" onclick={onEdit}>
          Settings{' '}<span class="visually-hidden">of {installation.alias}</span>
        </button>
        <button type="button" class="secondary small danger-text" onclick={onRemove}>
          Remove{' '}<span class="visually-hidden">{installation.alias}</span>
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
          Review update{' '}<span class="visually-hidden">for {installation.alias}</span>
        </button>
      </div>
    {/if}
  </section>

  <div class="detail-grid">
    <section class="card detail-card" aria-labelledby={`${uid}-trust-title`}>
      <h5 id={`${uid}-trust-title`}>Developer signature & identity</h5>
      <dl class="detail-dl">
        <div>
          <dt>Plugin ID</dt>
          <dd><code>{installation.plugin_id}</code></dd>
        </div>
        <div>
          <dt>Revision</dt>
          <dd>#{installation.revision}</dd>
        </div>
        {#if installation.public_key_fingerprint}
          <div>
            <dt>Pinned developer key</dt>
            <dd class="key-dd">
              <span class="key-chip">
                <Icon name="shield" size={13} />
                <code>{installation.public_key_fingerprint}</code>
              </span>
              {#if installation.public_key}
                <button
                  type="button"
                  class="secondary small copy-key-btn"
                  onclick={() => void copyDeveloperKey()}
                >
                  <Icon name="copy" size={12} />
                  <span>{keyCopied ? 'Copied' : 'Copy key'}</span>
                </button>
              {/if}
            </dd>
          </div>
        {/if}
      </dl>
    </section>

    <section class="card detail-card" aria-labelledby={`${uid}-storage-title`}>
      <div class="detail-card-head">
        <h5 id={`${uid}-storage-title`}>Storage</h5>
        <button
          type="button"
          class="secondary small"
          disabled={installation.storage.used === 0}
          onclick={onEmptyStorage}
        >
          Empty storage{' '}<span class="visually-hidden">of {installation.alias}</span>
        </button>
      </div>
      <p class="small">
        Storage: {formatBytes(installation.storage.used)} of {formatBytes(
          installation.storage.limit,
        )}
        {#if installation.storage.limit > 0}
          ({storagePercent}%)
        {/if}
      </p>
      <progress
        class="storage-meter"
        value={installation.storage.used}
        max={Math.max(1, installation.storage.limit)}
        aria-label={`Storage used by ${installation.alias}`}
      ></progress>
    </section>

    <section class="card detail-card" aria-labelledby={`${uid}-sandbox-title`}>
      <div class="detail-card-head">
        <h5 id={`${uid}-sandbox-title`}>Network & sandbox</h5>
        <button type="button" class="secondary small" onclick={onEdit}>Edit</button>
      </div>
      <dl class="detail-dl">
        <div>
          <dt>Network access</dt>
          <dd>
            {#if installation.grants.length === 0}
              <span class="muted">None granted</span>
            {:else}
              <ul class="grant-pill-list">
                {#each installation.grants as grant, idx (idx)}
                  <li><code>{grantLabel(grant)}</code></li>
                {/each}
              </ul>
            {/if}
          </dd>
        </div>
        <div>
          <dt>Limits</dt>
          <dd class="small">
            {installation.limits.memory_mib} MiB · {Math.round(
              installation.limits.call_timeout_ms / 1000,
            )}s timeout · {installation.limits.requests_per_call} req/call
          </dd>
        </div>
      </dl>
    </section>

    {#if installation.functions.length > 0}
      <section class="card detail-card" aria-labelledby={`${uid}-functions-title`}>
        <h5 id={`${uid}-functions-title`}>
          Automation functions ({installation.functions.length})
        </h5>
        <ul class="fn-list">
          {#each installation.functions as fn (fn.name)}
            <li>
              <div class="fn-sig">
                <code>
                  {installation.alias}.{fn.name}({fn.params
                    .map((p) => `${p.name}: ${typeLabel(p.type)}`)
                    .join(', ')}) → {typeLabel(fn.returns)}
                </code>
                <span class="detail-badge version-badge">{fn.kind}</span>
              </div>
              {#if fn.about}
                <p class="muted small">{fn.about}</p>
              {/if}
            </li>
          {/each}
        </ul>
      </section>
    {/if}
  </div>

  <!-- FR-PLUGIN-064: Logs live on the extension's page and start collapsed by default -->
  <section class="card detail-card detail-logs-card" aria-labelledby={logsTitleId}>
    <button
      type="button"
      class="logs-disclosure-btn"
      aria-expanded={logOpen}
      aria-controls={logId}
      onclick={() => (logOpen = !logOpen)}
    >
      <span class="logs-disclosure-copy">
        <Icon name={logOpen ? 'chevron-down' : 'chevron-right'} size={15} />
        <span id={logsTitleId} class="logs-disclosure-title">Log of {installation.alias}</span>
        <span class="muted small">Runtime calls, output, and server events</span>
      </span>
      <span class="muted small">{logOpen ? 'Hide' : 'Show'}</span>
    </button>
    <div id={logId} class="logs-disclosure-body" hidden={!logOpen}>
      {#if logOpen}
        <PluginLogPanel installationId={installation.id} alias={installation.alias} />
      {/if}
    </div>
  </section>

  {#if storeEntry}
    <section class="card detail-card detail-extra-instance">
      <div class="detail-extra-copy">
        <strong class="small">Need separate credentials or settings?</strong>
        <p class="muted small">
          You can install another instance of {installation.name} under its own alias.
        </p>
      </div>
      <button type="button" class="secondary small" disabled={!online} onclick={onAddAlias}>
        Add another alias
      </button>
    </section>
  {/if}
</div>

<style>
  .plugin-detail {
    display: flex;
    flex-direction: column;
    gap: 0.85rem;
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
    gap: 0.85rem;
    padding: 1rem 1.1rem;
  }

  .detail-hero[data-status='failed'] {
    border-color: color-mix(in oklab, var(--bad) 55%, var(--border));
  }

  .detail-hero-top {
    display: flex;
    flex-direction: column;
    gap: 0.85rem;
  }

  @container (min-width: 34rem) {
    .detail-hero-top {
      flex-direction: row;
      justify-content: space-between;
      align-items: flex-start;
    }
  }

  .detail-hero-identity {
    display: flex;
    align-items: flex-start;
    gap: 0.85rem;
    min-inline-size: 0;
  }

  .detail-hero-copy {
    display: flex;
    flex-direction: column;
    gap: 0.35rem;
    min-inline-size: 0;
  }

  .detail-title-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.45rem;
  }

  .detail-title-row h4 {
    margin: 0;
    font-size: 1.05rem;
  }

  .detail-alias {
    font-size: 0.8rem;
    padding: 0.08rem 0.38rem;
    border-radius: 4px;
    background: var(--bg);
    border: 1px solid var(--border);
  }

  .detail-summary {
    margin: 0;
  }

  .detail-badges-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.5rem;
  }

  .detail-badge {
    display: inline-flex;
    align-items: center;
    gap: 0.25rem;
    padding: 0.08rem 0.45rem;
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

  .detail-status {
    display: inline-flex;
    align-items: center;
    gap: 0.3rem;
  }

  .detail-status[data-status='on'] {
    color: var(--ok, #16794b);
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
    gap: 0.4rem;
    padding-inline-end: 0.25rem;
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

  .detail-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 17rem), 1fr));
    gap: 0.75rem;
  }

  .detail-card {
    display: flex;
    flex-direction: column;
    gap: 0.55rem;
    padding: 0.85rem 1rem;
  }

  .detail-card h5 {
    margin: 0;
    font-size: 0.88rem;
  }

  .detail-card-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
  }

  .detail-dl {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
    margin: 0;
  }

  .detail-dl > div {
    display: flex;
    flex-direction: column;
    gap: 0.15rem;
  }

  .detail-dl dt {
    font-size: 0.75rem;
    color: var(--muted);
  }

  .detail-dl dd {
    margin: 0;
    font-size: 0.84rem;
    overflow-wrap: anywhere;
  }

  .key-dd {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.45rem;
  }

  .key-chip {
    display: inline-flex;
    align-items: center;
    gap: 0.25rem;
    font-family: var(--mono);
    font-size: 0.8rem;
  }

  .copy-key-btn {
    display: inline-flex;
    align-items: center;
    gap: 0.25rem;
  }

  .storage-meter {
    inline-size: 100%;
    block-size: 0.45rem;
    accent-color: var(--accent);
  }

  .grant-pill-list {
    display: flex;
    flex-wrap: wrap;
    gap: 0.3rem;
    margin: 0;
    padding: 0;
    list-style: none;
  }

  .grant-pill-list code {
    font-size: 0.78rem;
    padding: 0.1rem 0.35rem;
    border-radius: 4px;
    background: var(--bg);
    border: 1px solid var(--border);
  }

  .fn-list {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
    margin: 0;
    padding: 0;
    list-style: none;
  }

  .fn-list p {
    margin: 0.15rem 0 0;
  }

  .fn-sig {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.4rem;
    font-size: 0.8rem;
  }

  .detail-logs-card {
    padding: 0;
    gap: 0;
  }

  .logs-disclosure-btn {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem;
    inline-size: 100%;
    padding: 0.85rem 1rem;
    border: 0;
    border-radius: inherit;
    background: transparent;
    color: var(--text);
    text-align: start;
    cursor: pointer;
    font: inherit;
  }

  .logs-disclosure-btn:hover {
    background: var(--hover);
  }

  .logs-disclosure-btn:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: -2px;
  }

  .logs-disclosure-copy {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.45rem;
  }

  .logs-disclosure-title {
    font-weight: 600;
    font-size: 0.88rem;
  }

  .logs-disclosure-body {
    padding: 0 1rem 1rem;
    border-block-start: 1px solid var(--border);
    padding-block-start: 0.85rem;
  }

  .logs-disclosure-body[hidden] {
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
