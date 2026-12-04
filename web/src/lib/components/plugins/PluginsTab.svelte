<script lang="ts">
  /*
   * The administrator's Plugins tab (DR-0072): installed plugins with their
   * state (FR-PLUGIN-023), switch (FR-PLUGIN-022), settings, log
   * (FR-PLUGIN-064), storage (FR-PLUGIN-058), and removal (FR-PLUGIN-017);
   * the indexes (FR-PLUGIN-002, FR-PLUGIN-005); and the store
   * (FR-PLUGIN-004) that installs a version (FR-PLUGIN-010).
   */
  import PluginConfigDialog, { type ConfigTarget } from './PluginConfigDialog.svelte'
  import PluginLogPanel from './PluginLogPanel.svelte'
  import { FieldErrors } from './fieldErrors.svelte'
  import type { Installation, StoreIndex, StorePlugin } from '@/lib/api/plugins'
  import {
    addIndex,
    emptyStorage,
    installationStatus,
    loadStore,
    pluginsState,
    removeIndex,
    removeInstallation,
    setEnabled,
  } from '@/lib/app/plugins.svelte'
  import { formatBytes } from '@/lib/utils/format'

  interface Props {
    online?: boolean
  }

  let { online = true }: Props = $props()

  const uid = $props.id()
  let configTarget = $state<ConfigTarget | null>(null)
  /** The installation whose log is open. */
  let logOpen = $state<string | null>(null)
  /** The version chosen to install, by `<index id>/<plugin id>`. */
  let chosenVersion = $state<Record<string, string>>({})

  let indexUrl = $state('')
  let indexKey = $state('')
  let indexProblem = $state('')
  const indexErrors = new FieldErrors()

  const takenAliases = $derived(pluginsState.installations.map((entry) => entry.alias))

  const when = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' })
  function timeText(at: string): string {
    const date = new Date(at)
    return Number.isNaN(date.getTime()) ? at : when.format(date)
  }

  /** The newly shipped `switch` attribute; a plain checkbox where it is not known. */
  const switchAttribute: Record<string, string> = { switch: '' }

  function versionKey(index: StoreIndex, plugin: StorePlugin): string {
    return `${index.id}/${plugin.id}`
  }

  function versionOf(index: StoreIndex, plugin: StorePlugin): string {
    return chosenVersion[versionKey(index, plugin)] ?? plugin.versions.at(-1)?.version ?? ''
  }

  async function submitIndex(event: SubmitEvent): Promise<void> {
    event.preventDefault()
    const form = event.currentTarget as HTMLFormElement
    indexProblem = ''
    if (!indexErrors.check(form)) return
    const problem = await addIndex(indexUrl, indexKey)
    if (problem) {
      indexProblem = problem
      return
    }
    indexUrl = ''
    indexKey = ''
    indexErrors.clear()
  }

  /**
   * FR-PLUGIN-022: the switch shows what the server answered, which stays
   * off when the installation fails to load.
   */
  async function toggle(installation: Installation, input: HTMLInputElement): Promise<void> {
    await setEnabled(installation, input.checked)
    const current = pluginsState.installations.find((entry) => entry.id === installation.id)
    input.checked = current?.enabled ?? installation.enabled
  }

  function done(installation: Installation): void {
    pluginsState.notice =
      configTarget?.kind === 'install'
        ? installation.enabled
          ? `Installed ${installation.name} as ${installation.alias}.`
          : `Installed ${installation.name} as ${installation.alias}; it is off.`
        : `Saved ${installation.alias}'s settings.`
    configTarget = null
  }
</script>

{#if pluginsState.off}
  <section class="card settings-card">
    <h3>Plugins</h3>
    <p class="muted small">
      Plugins are turned off on this server. An administrator of the server turns them on with
      <code>PLANRS_PLUGINS=on</code>.
    </p>
  </section>
{:else}
  {#if pluginsState.error}
    <p class="error small" role="alert">{pluginsState.error}</p>
  {/if}
  <p class="muted small" role="status">{pluginsState.notice}</p>

  <section class="card settings-card" aria-labelledby={`${uid}-installed`}>
    <div class="settings-card-head">
      <h3 id={`${uid}-installed`}>
        Installed plugins
        <span class="count-pill">{pluginsState.installations.length}</span>
      </h3>
      {#if pluginsState.loading}<span class="muted small">Loading…</span>{/if}
    </div>
    {#if !pluginsState.loading && pluginsState.installations.length === 0}
      <p class="settings-empty">No plugins installed yet. Install one from the store below.</p>
    {:else}
      <ul class="plugin-list">
        {#each pluginsState.installations as installation (installation.id)}
          {@const status = installationStatus(installation)}
          {@const statusId = `${uid}-${installation.id}-status`}
          <li class="plugin-row">
            <div class="plugin-row-main">
              <div class="plugin-identity">
                <strong>{installation.name}</strong>
                <code>{installation.alias}</code>
                <span class="muted small">{installation.version}</span>
              </div>
              <div class="plugin-switch">
                <input
                  id={`${uid}-${installation.id}-on`}
                  type="checkbox"
                  {...switchAttribute}
                  checked={installation.enabled}
                  disabled={pluginsState.busy === installation.id || !online}
                  aria-describedby={statusId}
                  onchange={(event) => void toggle(installation, event.currentTarget)}
                />
                <label for={`${uid}-${installation.id}-on`}>
                  On<span class="visually-hidden">: {installation.alias}</span>
                </label>
              </div>
            </div>
            <p id={statusId} class="small plugin-status" data-status={status.kind}>
              {#if status.kind === 'on'}
                On
              {:else if status.kind === 'off'}
                Turned off by an administrator
              {:else}
                Failed to load ({status.step}): {status.message}
                {#if status.at}
                  — <time datetime={status.at}>{timeText(status.at)}</time>
                {/if}
              {/if}
            </p>
            <p class="muted small">
              Storage: {formatBytes(installation.storage.used)} of {formatBytes(
                installation.storage.limit,
              )}
            </p>
            <div class="plugin-actions">
              <button
                type="button"
                class="secondary small"
                onclick={() => (configTarget = { kind: 'edit', installation })}
              >
                Settings{' '}<span class="visually-hidden">of {installation.alias}</span>
              </button>
              <button
                type="button"
                class="secondary small"
                aria-expanded={logOpen === installation.id}
                aria-controls={`${uid}-${installation.id}-log`}
                onclick={() => (logOpen = logOpen === installation.id ? null : installation.id)}
              >
                Log{' '}<span class="visually-hidden">of {installation.alias}</span>
              </button>
              <button
                type="button"
                class="secondary small"
                disabled={installation.storage.used === 0}
                onclick={() => emptyStorage(installation)}
              >
                Empty storage{' '}<span class="visually-hidden">of {installation.alias}</span>
              </button>
              <button
                type="button"
                class="secondary small danger-text"
                onclick={() => removeInstallation(installation)}
              >
                Remove{' '}<span class="visually-hidden">{installation.alias}</span>
              </button>
            </div>
            <div id={`${uid}-${installation.id}-log`}>
              {#if logOpen === installation.id}
                <PluginLogPanel installationId={installation.id} alias={installation.alias} />
              {/if}
            </div>
          </li>
        {/each}
      </ul>
    {/if}
  </section>

  <section class="card settings-card" aria-labelledby={`${uid}-indexes`}>
    <div class="settings-card-head">
      <div>
        <h3 id={`${uid}-indexes`}>Indexes</h3>
        <p class="muted small">
          Signed lists of plugins. An index is trusted through the public key you pin.
        </p>
      </div>
    </div>
    {#if pluginsState.indexes.length === 0}
      <p class="settings-empty">No index yet.</p>
    {:else}
      <ul class="plugin-list">
        {#each pluginsState.indexes as index (index.id)}
          <li class="plugin-index-row">
            <div>
              <strong>{index.name || index.url}</strong>
              {#if index.name}<span class="muted small">{index.url}</span>{/if}
              {#if index.last_error}
                <p class="error small">It could not be read: {index.last_error}</p>
              {/if}
            </div>
            <button
              type="button"
              class="secondary small danger-text"
              onclick={() => removeIndex(index)}
            >
              Remove{' '}<span class="visually-hidden">the index {index.name || index.url}</span>
            </button>
          </li>
        {/each}
      </ul>
    {/if}
    <form
      class="plugin-index-form"
      aria-labelledby={`${uid}-add-index`}
      novalidate
      onsubmit={(event) => void submitIndex(event)}
      {@attach indexErrors.attach}
    >
      <h4 id={`${uid}-add-index`}>Add an index</h4>
      <div class="plugin-field">
        <label for={`${uid}-index-url`}>Index address</label>
        <input
          id={`${uid}-index-url`}
          name="url"
          type="url"
          data-label="the index address"
          required
          autocomplete="off"
          autocapitalize="none"
          spellcheck="false"
          placeholder="https://plugins.example.com/index.json"
          bind:value={indexUrl}
          aria-invalid={indexErrors.shown.url ? 'true' : 'false'}
          aria-describedby={indexErrors.shown.url ? `${uid}-index-url-error` : undefined}
        />
        {#if indexErrors.shown.url}
          <p id={`${uid}-index-url-error`} class="error small">
            <span class="visually-hidden">Error:</span>{' '}{indexErrors.shown.url}
          </p>
        {/if}
      </div>
      <div class="plugin-field">
        <label for={`${uid}-index-key`}>Public key (ed25519)</label>
        <input
          id={`${uid}-index-key`}
          name="public_key"
          data-label="the public key"
          required
          autocomplete="off"
          autocapitalize="none"
          spellcheck="false"
          bind:value={indexKey}
          aria-invalid={indexErrors.shown.public_key ? 'true' : 'false'}
          aria-describedby={indexErrors.shown.public_key ? `${uid}-index-key-error` : undefined}
        />
        {#if indexErrors.shown.public_key}
          <p id={`${uid}-index-key-error`} class="error small">
            <span class="visually-hidden">Error:</span>{' '}{indexErrors.shown.public_key}
          </p>
        {/if}
      </div>
      {#if indexProblem}
        <p class="error small" role="alert">The index was not added: {indexProblem}</p>
      {/if}
      <p class="visually-hidden" aria-live="polite">{indexErrors.announcement}</p>
      <div class="settings-form-actions">
        <button type="submit" disabled={pluginsState.busy === 'index' || !online}>
          {pluginsState.busy === 'index' ? 'Checking…' : 'Add index'}
        </button>
      </div>
    </form>
  </section>

  <section class="card settings-card" aria-labelledby={`${uid}-store`}>
    <div class="settings-card-head">
      <div>
        <h3 id={`${uid}-store`}>Store</h3>
        <p class="muted small">The plugins of every index, read again each time.</p>
      </div>
      <button
        type="button"
        class="secondary small"
        disabled={pluginsState.storeLoading || !online}
        onclick={() => void loadStore()}
      >
        {pluginsState.storeLoading
          ? 'Reading…'
          : pluginsState.store
            ? 'Read the indexes again'
            : 'Open the store'}
      </button>
    </div>
    {#if pluginsState.storeError}
      <p class="error small" role="alert">{pluginsState.storeError}</p>
    {/if}
    {#if pluginsState.store}
      {#each pluginsState.store as index (index.id)}
        <div class="plugin-store-index">
          <h4>{index.name || index.url}</h4>
          {#if index.error}
            <p class="error small">This index could not be read: {index.error}</p>
          {:else if index.plugins.length === 0}
            <p class="settings-empty">It lists no plugin.</p>
          {/if}
          <ul class="plugin-list">
            {#each index.plugins as plugin (plugin.id)}
              {@const key = versionKey(index, plugin)}
              <li class="plugin-row">
                <div class="plugin-identity">
                  <strong>{plugin.name}</strong>
                  {#if plugin.publisher}<span class="muted small">by {plugin.publisher}</span>{/if}
                  {#if plugin.license}<span class="muted small">{plugin.license}</span>{/if}
                </div>
                {#if plugin.summary}<p class="small">{plugin.summary}</p>{/if}
                {#if plugin.installed.length > 0}
                  <p class="muted small">
                    Installed as {plugin.installed.join(', ')}
                  </p>
                {/if}
                <div class="plugin-actions">
                  <label for={`${uid}-${key}-version`}>Version</label>
                  <select
                    id={`${uid}-${key}-version`}
                    value={versionOf(index, plugin)}
                    onchange={(event) => (chosenVersion[key] = event.currentTarget.value)}
                  >
                    {#each plugin.versions as version (version.version)}
                      <option value={version.version}>
                        {version.version} ({formatBytes(version.size)})
                      </option>
                    {/each}
                  </select>
                  <button
                    type="button"
                    class="small"
                    disabled={plugin.versions.length === 0 || !online}
                    onclick={() =>
                      (configTarget = {
                        kind: 'install',
                        indexId: index.id,
                        plugin,
                        version: versionOf(index, plugin),
                      })}
                  >
                    Install…{' '}<span class="visually-hidden">{plugin.name}</span>
                  </button>
                </div>
              </li>
            {/each}
          </ul>
        </div>
      {:else}
        <p class="settings-empty">Add an index to see its plugins.</p>
      {/each}
    {/if}
  </section>
{/if}

{#if configTarget}
  <PluginConfigDialog
    target={configTarget}
    secretKey={pluginsState.secretKey}
    takenAliases={configTarget.kind === 'edit'
      ? takenAliases.filter((alias) => configTarget?.kind === 'edit' && alias !== configTarget.installation.alias)
      : takenAliases}
    onclose={() => (configTarget = null)}
    ondone={done}
  />
{/if}

<style>
  .plugin-list {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
    margin: 0;
    padding: 0;
    list-style: none;
  }

  .plugin-row,
  .plugin-index-row {
    display: flex;
    flex-direction: column;
    gap: 0.35rem;
    padding-block-end: 0.75rem;
    border-block-end: 1px solid var(--border, #e0e0e0);
  }

  .plugin-index-row {
    flex-direction: row;
    justify-content: space-between;
    align-items: flex-start;
  }

  .plugin-row p,
  .plugin-index-row p {
    margin: 0;
  }

  .plugin-row-main {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 0.5rem;
  }

  .plugin-identity {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 0.5rem;
  }

  .plugin-switch {
    display: flex;
    align-items: center;
    gap: 0.35rem;
  }

  .plugin-switch input[type='checkbox'][switch] {
    accent-color: var(--accent, #1769e0);
    margin: 0;
    cursor: pointer;
  }

  .plugin-switch input:focus-visible {
    outline: 3px solid var(--focus, #d35400);
    outline-offset: 4px;
  }

  .plugin-status[data-status='failed'] {
    color: var(--danger, #c62828);
  }

  .plugin-actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.5rem;
  }

  .plugin-index-form,
  .plugin-field {
    display: flex;
    flex-direction: column;
    gap: 0.35rem;
  }

  /* The app's `label` is a column; a required mark stays beside its text. */
  .plugin-field > label {
    flex-direction: row;
    align-items: baseline;
    gap: 0.25rem;
  }

  .plugin-index-form h4,
  .plugin-store-index h4 {
    margin: 0.5rem 0 0;
  }
</style>
