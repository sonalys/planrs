<script lang="ts">
  /*
   * The administrator's Plugins Store & Manager (DR-0072, DR-0084):
   * - Auto-loads all store indexes & checks every installation for updates when
   *   opened (FR-PLUGIN-004, FR-PLUGIN-082).
   * - Adds store sources by URL only — no index public key required
   *   (FR-PLUGIN-002).
   * - Lets administrators filter Store listings by search, capability, and
   *   install state (including hiding already-installed plugins and isolating
   *   available updates) and filter Installed plugins by search, status,
   *   capability, or update availability (FR-PLUGIN-086).
   * - Clearly displays update status (checking, up to date, or available
   *   updates with breaking/key-mismatch risk and review actions across all
   *   views) and opens a dedicated extension detail page with logs collapsed by
   *   default (FR-PLUGIN-064, FR-PLUGIN-087).
   */
  import { onMount } from 'svelte'
  import Icon from '@/lib/components/common/Icon.svelte'
  import PluginConfigDialog, { type ConfigTarget } from './PluginConfigDialog.svelte'
  import PluginDetailView from './PluginDetailView.svelte'
  import PluginInstalledCard from './PluginInstalledCard.svelte'
  import PluginStoreCard from './PluginStoreCard.svelte'
  import { FieldErrors } from './fieldErrors.svelte'
  import type { AvailableUpdate, Installation, StoreIndex, StorePlugin } from '@/lib/api/plugins'
  import {
    addIndex,
    capabilityLabel,
    emptyStorage,
    installationStatus,
    loadPluginsPage,
    loadStore,
    pluginsState,
    removeIndex,
    removeInstallation,
    setEnabled,
  } from '@/lib/app/plugins/plugins.svelte'

  interface Props {
    online?: boolean
  }

  let { online = true }: Props = $props()

  type SubTab = 'installed' | 'store' | 'sources'
  type InstalledStatusFilter = 'all' | 'updates' | 'on' | 'off' | 'failed'
  type StoreInstallFilter = 'all' | 'not-installed' | 'installed' | 'updates'

  const SUB_TABS: readonly SubTab[] = ['installed', 'store', 'sources']

  const uid = $props.id()
  let activeTab = $state<SubTab>('installed')
  let tabButtons = $state<Record<SubTab, HTMLButtonElement | null>>({
    installed: null,
    store: null,
    sources: null,
  })
  /** The installation currently open on its dedicated detail page (FR-PLUGIN-064). */
  let selectedInstallationId = $state<string | null>(null)
  let configTarget = $state<ConfigTarget | null>(null)
  /** The version chosen to install, by `<index id>/<plugin id>`. */
  let chosenVersion = $state<Record<string, string>>({})

  // Installed tab filter state (FR-PLUGIN-086).
  let installedQuery = $state('')
  let installedStatusFilter = $state<InstalledStatusFilter>('all')
  let installedCapability = $state<string>('all')

  // Store tab search, install-status & capability filter state (FR-PLUGIN-086).
  let searchQuery = $state('')
  let storeInstallFilter = $state<StoreInstallFilter>('all')
  let selectedCapability = $state<string>('all')

  // URL-only Add source form state (FR-PLUGIN-002).
  let indexUrl = $state('')
  let indexProblem = $state('')
  const indexErrors = new FieldErrors()

  const timeFormatter = new Intl.DateTimeFormat(undefined, { timeStyle: 'short' })

  const takenAliases = $derived(pluginsState.installations.map((entry) => entry.alias))

  const selectedInstallation = $derived(
    selectedInstallationId
      ? (pluginsState.installations.find((entry) => entry.id === selectedInstallationId) ?? null)
      : null,
  )

  const updatesByInstallation = $derived.by(() => {
    const map = new Map<string, AvailableUpdate>()
    for (const update of pluginsState.updates) map.set(update.installation_id, update)
    return map
  })

  const sourceErrorCount = $derived(
    pluginsState.indexes.filter((entry) => Boolean(entry.last_error)).length,
  )

  const updateCheckedCleanly = $derived(
    !pluginsState.storeLoading &&
      pluginsState.lastCheckedAt !== null &&
      !pluginsState.storeError &&
      pluginsState.indexes.length > 0 &&
      sourceErrorCount === 0,
  )

  const checkedTimeLabel = $derived(
    pluginsState.lastCheckedAt !== null ? timeFormatter.format(pluginsState.lastCheckedAt) : '',
  )

  const hasBlockedUpdate = $derived(
    pluginsState.updates.some((u) => u.key_mismatch || u.host_unsupported),
  )
  const hasCautionUpdate = $derived(
    pluginsState.updates.some((u) => u.major_bump || u.host_changed),
  )

  // Installed tab derived counts and filtering.
  const enabledCount = $derived(
    pluginsState.installations.filter((entry) => installationStatus(entry).kind === 'on').length,
  )
  const disabledCount = $derived(
    pluginsState.installations.filter((entry) => installationStatus(entry).kind === 'off').length,
  )
  const failedCount = $derived(
    pluginsState.installations.filter((entry) => installationStatus(entry).kind === 'failed')
      .length,
  )

  function installationCapabilities(entry: Installation): string[] {
    if (entry.capabilities && entry.capabilities.length > 0) return entry.capabilities
    if (entry.manifest.plugin.capabilities && entry.manifest.plugin.capabilities.length > 0) {
      return entry.manifest.plugin.capabilities
    }
    return entry.functions.length > 0 ? ['automations'] : []
  }

  const installedCapabilities = $derived.by(() => {
    const caps = new Set<string>()
    for (const entry of pluginsState.installations) {
      for (const cap of installationCapabilities(entry)) caps.add(cap)
    }
    return [...caps].sort()
  })

  const hasActiveInstalledFilters = $derived(
    installedQuery.trim() !== '' ||
      installedStatusFilter !== 'all' ||
      installedCapability !== 'all',
  )

  const filteredInstallations = $derived.by(() => {
    const query = installedQuery.trim().toLowerCase()
    const statusFilter = installedStatusFilter
    const cap = installedCapability
    return pluginsState.installations.filter((entry) => {
      if (statusFilter === 'updates' && !updatesByInstallation.has(entry.id)) return false
      if (statusFilter === 'on' && installationStatus(entry).kind !== 'on') return false
      if (statusFilter === 'off' && installationStatus(entry).kind !== 'off') return false
      if (statusFilter === 'failed' && installationStatus(entry).kind !== 'failed') return false
      if (cap !== 'all' && !installationCapabilities(entry).includes(cap)) return false
      if (!query) return true
      return (
        entry.name.toLowerCase().includes(query) ||
        entry.alias.toLowerCase().includes(query) ||
        entry.plugin_id.toLowerCase().includes(query) ||
        (entry.summary ?? '').toLowerCase().includes(query)
      )
    })
  })

  // Store tab derived counts and filtering.
  function pluginUpdatesFor(indexId: string, pluginId: string): AvailableUpdate[] {
    return pluginsState.updates.filter(
      (update) => update.index_id === indexId && update.plugin_id === pluginId,
    )
  }

  const totalStorePlugins = $derived.by(() => {
    if (!pluginsState.store) return 0
    return pluginsState.store.reduce((sum, index) => sum + index.plugins.length, 0)
  })

  const installedStoreCount = $derived.by(() => {
    if (!pluginsState.store) return 0
    return pluginsState.store.reduce(
      (sum, index) => sum + index.plugins.filter((plugin) => plugin.installed.length > 0).length,
      0,
    )
  })

  const notInstalledStoreCount = $derived(totalStorePlugins - installedStoreCount)

  const storeUpdatePluginCount = $derived.by(() => {
    if (!pluginsState.store) return 0
    return pluginsState.store.reduce(
      (sum, index) =>
        sum +
        index.plugins.filter((plugin) => pluginUpdatesFor(index.id, plugin.id).length > 0).length,
      0,
    )
  })

  const allCapabilities = $derived.by(() => {
    const caps = new Set<string>()
    for (const index of pluginsState.store ?? []) {
      for (const plugin of index.plugins) {
        const list =
          plugin.capabilities && plugin.capabilities.length > 0
            ? plugin.capabilities
            : ['automations']
        for (const cap of list) caps.add(cap)
      }
    }
    return [...caps].sort()
  })

  const hasActiveStoreFilters = $derived(
    searchQuery.trim() !== '' || storeInstallFilter !== 'all' || selectedCapability !== 'all',
  )

  const filteredStore = $derived.by(() => {
    const query = searchQuery.trim().toLowerCase()
    const installFilter = storeInstallFilter
    const cap = selectedCapability
    return (pluginsState.store ?? []).map((index) => {
      if (index.error) return index
      const plugins = index.plugins.filter((plugin) => {
        if (installFilter === 'not-installed' && plugin.installed.length > 0) return false
        if (installFilter === 'installed' && plugin.installed.length === 0) return false
        if (installFilter === 'updates' && pluginUpdatesFor(index.id, plugin.id).length === 0) {
          return false
        }
        const pluginCaps =
          plugin.capabilities && plugin.capabilities.length > 0
            ? plugin.capabilities
            : ['automations']
        if (cap !== 'all' && !pluginCaps.includes(cap)) return false
        if (!query) return true
        return (
          plugin.name.toLowerCase().includes(query) ||
          plugin.id.toLowerCase().includes(query) ||
          (plugin.summary ?? '').toLowerCase().includes(query) ||
          (plugin.publisher ?? '').toLowerCase().includes(query)
        )
      })
      return { ...index, plugins }
    })
  })

  const visibleStoreIndexes = $derived(
    hasActiveStoreFilters
      ? filteredStore.filter((index) => Boolean(index.error) || index.plugins.length > 0)
      : filteredStore,
  )

  const filteredPluginCount = $derived(
    filteredStore.reduce((sum, index) => sum + index.plugins.length, 0),
  )

  const selectedStoreEntry = $derived.by(() => {
    const inst = selectedInstallation
    if (!inst || !pluginsState.store) return null
    for (const index of pluginsState.store) {
      const match = index.plugins.find((plugin) => plugin.id === inst.plugin_id)
      const latest = match?.versions.at(-1)?.version
      if (match && latest) {
        return { indexId: index.id, plugin: match, version: latest }
      }
    }
    return null
  })

  // FR-PLUGIN-004, FR-PLUGIN-082: automatically load all indexes and check
  // updates whenever the Plugins page opens (unless already actively fetching).
  onMount(() => {
    if (!online || pluginsState.off) return
    if (!pluginsState.storeLoading && !pluginsState.store) {
      void loadStore()
    }
  })

  function versionKey(index: StoreIndex, plugin: StorePlugin): string {
    return `${index.id}/${plugin.id}`
  }

  function versionOf(index: StoreIndex, plugin: StorePlugin): string {
    return chosenVersion[versionKey(index, plugin)] ?? plugin.versions.at(-1)?.version ?? ''
  }

  function selectTab(tab: SubTab, focus = false): void {
    selectedInstallationId = null
    activeTab = tab
    const button = tabButtons[tab]
    if (focus && button) button.focus()
    button?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
  }

  function showUpdatesOnly(): void {
    selectedInstallationId = null
    installedQuery = ''
    installedCapability = 'all'
    installedStatusFilter = 'updates'
    selectTab('installed', true)
  }

  function resetInstalledFilters(): void {
    installedQuery = ''
    installedStatusFilter = 'all'
    installedCapability = 'all'
  }

  function resetStoreFilters(): void {
    searchQuery = ''
    storeInstallFilter = 'all'
    selectedCapability = 'all'
  }

  function manageFromStore(plugin: StorePlugin): void {
    const matches = pluginsState.installations.filter((entry) => entry.plugin_id === plugin.id)
    if (matches.length === 1) {
      selectedInstallationId = matches[0].id
      return
    }
    installedQuery = plugin.name
    installedStatusFilter = 'all'
    installedCapability = 'all'
    selectTab('installed', true)
  }

  function openUpdateByInfo(update: AvailableUpdate): void {
    const installation = pluginsState.installations.find(
      (entry) => entry.id === update.installation_id,
    )
    if (installation) {
      configTarget = { kind: 'update', installation, update }
    }
  }

  function onTabKeyDown(event: KeyboardEvent, current: SubTab): void {
    const idx = SUB_TABS.indexOf(current)
    if (event.key === 'ArrowRight') {
      event.preventDefault()
      selectTab(SUB_TABS[(idx + 1) % SUB_TABS.length], true)
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault()
      selectTab(SUB_TABS[(idx - 1 + SUB_TABS.length) % SUB_TABS.length], true)
    } else if (event.key === 'Home') {
      event.preventDefault()
      selectTab(SUB_TABS[0], true)
    } else if (event.key === 'End') {
      event.preventDefault()
      selectTab(SUB_TABS[SUB_TABS.length - 1], true)
    }
  }

  /** Syncs tab selection when browser Find-in-Page reveals a `hidden="until-found"` panel. */
  function handleBeforeMatch(tab: SubTab): void {
    activeTab = tab
  }

  async function submitIndex(event: SubmitEvent): Promise<void> {
    event.preventDefault()
    const form = event.currentTarget as HTMLFormElement
    indexProblem = ''
    if (!indexErrors.check(form)) return
    const problem = await addIndex(indexUrl)
    if (problem) {
      indexProblem = problem
      return
    }
    indexUrl = ''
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

  function openUpdate(installation: Installation, update: AvailableUpdate): void {
    configTarget = { kind: 'update', installation, update }
  }

  function done(installation: Installation): void {
    pluginsState.notice =
      configTarget?.kind === 'install'
        ? installation.enabled
          ? `Installed ${installation.name} as ${installation.alias}.`
          : `Installed ${installation.name} as ${installation.alias}; it is off.`
        : configTarget?.kind === 'update'
          ? `Updated ${installation.alias} to v${installation.version}.`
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
  <div class="plugins-shell">
    <header class="plugins-toolbar">
      <div class="plugins-toolbar-copy">
        <h3>Plugins</h3>
        <p class="muted small">
          Install and manage signed WebAssembly plugins from store indexes.
        </p>
      </div>
      <button
        type="button"
        class="secondary small refresh-btn"
        disabled={pluginsState.storeLoading || pluginsState.loading || !online}
        onclick={() => void loadPluginsPage()}
      >
        <Icon name="refresh" size={14} />
        <span>
          {pluginsState.storeLoading || pluginsState.loading
            ? 'Checking indexes and updates'
            : 'Refresh'}
        </span>
      </button>
    </header>

    {#if pluginsState.error}
      <p class="error small" role="alert">{pluginsState.error}</p>
    {/if}
    <p class="muted small plugins-notice" role="status">{pluginsState.notice}</p>

    {#if selectedInstallation}
      {@const detailUpdate = updatesByInstallation.get(selectedInstallation.id) ?? null}
      <PluginDetailView
        installation={selectedInstallation}
        update={detailUpdate}
        updateChecked={updateCheckedCleanly}
        busy={pluginsState.busy === selectedInstallation.id}
        {online}
        storeEntry={selectedStoreEntry}
        onBack={() => (selectedInstallationId = null)}
        onToggle={(input) => void toggle(selectedInstallation, input)}
        onEdit={() => (configTarget = { kind: 'edit', installation: selectedInstallation })}
        onReviewUpdate={() => {
          if (detailUpdate) openUpdate(selectedInstallation, detailUpdate)
        }}
        onEmptyStorage={() => emptyStorage(selectedInstallation)}
        onRemove={() => removeInstallation(selectedInstallation)}
        onAddAlias={() => {
          if (selectedStoreEntry) {
            configTarget = {
              kind: 'install',
              indexId: selectedStoreEntry.indexId,
              plugin: selectedStoreEntry.plugin,
              version: selectedStoreEntry.version,
            }
          }
        }}
      />
    {:else}
      <!-- FR-PLUGIN-087: always make update status explicit (checking, up to date, or available updates) -->
      {#if pluginsState.updates.length > 0}
        <section
          class="updates-summary-banner"
          aria-label="Available plugin updates"
          data-risk={hasBlockedUpdate ? 'blocked' : hasCautionUpdate ? 'caution' : 'normal'}
        >
          <div class="updates-summary-head">
            <div class="updates-summary-copy">
              <Icon
                name={hasBlockedUpdate || hasCautionUpdate ? 'alert-triangle' : 'arrow-up-circle'}
                size={16}
              />
              <span>
                <strong>
                  {pluginsState.updates.length}
                  {pluginsState.updates.length === 1 ? 'plugin update' : 'plugin updates'} available
                </strong>
                {#if hasBlockedUpdate}
                  <span class="small"> — includes a blocked key mismatch or host incompatibility</span>
                {:else if hasCautionUpdate}
                  <span class="small"> — includes major or host API changes to review</span>
                {:else}
                  <span class="small"> — review changes before updating</span>
                {/if}
              </span>
            </div>
            <div class="updates-summary-actions">
              {#if pluginsState.updates.length === 1}
                <button
                  type="button"
                  class="small"
                  disabled={!online}
                  onclick={() => openUpdateByInfo(pluginsState.updates[0])}
                >
                  Review update
                </button>
              {:else}
                <button type="button" class="secondary small" onclick={showUpdatesOnly}>
                  Show updates only
                </button>
              {/if}
            </div>
          </div>
          <ul class="updates-summary-list">
            {#each pluginsState.updates as update (update.installation_id)}
              <li class="updates-summary-item">
                <span class="updates-item-label">
                  <code>{update.alias}</code>
                  <span class="small">
                    v{update.current_version} → v{update.latest_version}
                  </span>
                  {#if update.key_mismatch}
                    <span class="updates-item-tag" data-risk="blocked">Key mismatch</span>
                  {:else if update.host_unsupported}
                    <span class="updates-item-tag" data-risk="blocked">Host unsupported</span>
                  {:else if update.major_bump || update.host_changed}
                    <span class="updates-item-tag" data-risk="caution">Major / API change</span>
                  {/if}
                </span>
                {#if pluginsState.updates.length > 1}
                  <button
                    type="button"
                    class="secondary small"
                    disabled={!online}
                    onclick={() => openUpdateByInfo(update)}
                  >
                    Review{' '}<span class="visually-hidden">{update.alias}</span>
                  </button>
                {/if}
              </li>
            {/each}
          </ul>
        </section>
      {:else if pluginsState.storeLoading}
        <div class="update-status-strip" data-state="checking">
          <Icon name="refresh" size={14} />
          <span class="small">Checking store indexes for plugin updates</span>
        </div>
      {:else if pluginsState.installations.length > 0 && pluginsState.indexes.length === 0 && pluginsState.lastCheckedAt !== null}
        <div class="update-status-strip" data-state="no-sources">
          <Icon name="alert-circle" size={14} />
          <span class="small">
            Add a store index in Sources to check installed plugins for updates.
          </span>
          {#if activeTab !== 'sources'}
            <button
              type="button"
              class="secondary small"
              onclick={() => selectTab('sources', true)}
            >
              Add source
            </button>
          {/if}
        </div>
      {:else if pluginsState.installations.length > 0 && pluginsState.lastCheckedAt !== null && (sourceErrorCount > 0 || pluginsState.storeError)}
        <div class="update-status-strip" data-state="partial">
          <Icon name="alert-triangle" size={14} />
          <span class="small">
            No updates found in reachable sources, but some store indexes failed to load.
            {#if checkedTimeLabel}
              <span class="muted"> · Checked {checkedTimeLabel}</span>
            {/if}
          </span>
        </div>
      {:else if pluginsState.installations.length > 0 && updateCheckedCleanly}
        <div class="update-status-strip" data-state="current">
          <Icon name="check" size={14} />
          <span class="small">
            All installed plugins are up to date
            {#if checkedTimeLabel}
              <span class="muted"> · Checked {checkedTimeLabel}</span>
            {/if}
          </span>
        </div>
      {/if}

      <!-- Accessible single-row tablist (`tabs` guide): underline on ::after via aria-selected -->
      <div class="plugin-tablist" role="tablist" aria-label="Plugin sections">
        <button
          bind:this={tabButtons.installed}
          type="button"
          id={`${uid}-tab-installed`}
          role="tab"
          aria-selected={activeTab === 'installed'}
          tabindex={activeTab === 'installed' ? 0 : -1}
          onclick={() => selectTab('installed')}
          onkeydown={(event) => onTabKeyDown(event, 'installed')}
        >
          <span>Installed</span>
          <span class="count-pill">{pluginsState.installations.length}</span>
          {#if pluginsState.updates.length > 0}
            <span class="update-count-pill">
              <Icon name="arrow-up-circle" size={11} />
              <span>
                {pluginsState.updates.length}
                {pluginsState.updates.length === 1 ? 'update' : 'updates'}
              </span>
            </span>
          {/if}
        </button>
        <button
          bind:this={tabButtons.store}
          type="button"
          id={`${uid}-tab-store`}
          role="tab"
          aria-selected={activeTab === 'store'}
          tabindex={activeTab === 'store' ? 0 : -1}
          onclick={() => selectTab('store')}
          onkeydown={(event) => onTabKeyDown(event, 'store')}
        >
          <span>Store</span>
          <span class="count-pill">{totalStorePlugins}</span>
        </button>
        <button
          bind:this={tabButtons.sources}
          type="button"
          id={`${uid}-tab-sources`}
          role="tab"
          aria-selected={activeTab === 'sources'}
          tabindex={activeTab === 'sources' ? 0 : -1}
          onclick={() => selectTab('sources')}
          onkeydown={(event) => onTabKeyDown(event, 'sources')}
        >
          <span>Sources</span>
          <span class="count-pill">{pluginsState.indexes.length}</span>
          {#if sourceErrorCount > 0}
            <span class="error-count-pill" title="Sources with errors">
              {sourceErrorCount} {sourceErrorCount === 1 ? 'error' : 'errors'}
            </span>
          {/if}
        </button>
      </div>

      <!-- Gapless block wrapper keeps hidden="until-found" panels at 0px height without overlapping active panels -->
      <div class="plugin-panels">
        <div
          role="tabpanel"
          aria-labelledby={`${uid}-tab-installed`}
          hidden={activeTab !== 'installed' ? 'until-found' : undefined}
          onbeforematch={() => handleBeforeMatch('installed')}
        >
          <div class="plugin-panel-body">
            {#if pluginsState.loading && pluginsState.installations.length === 0}
              <p class="muted small">Loading installed plugins</p>
            {:else if pluginsState.installations.length === 0}
              <div class="card settings-card empty-state-card">
                <div class="empty-state-icon">
                  <Icon name="plugin" size={28} />
                </div>
                <h4>No plugins installed yet</h4>
                <p class="muted small">
                  Browse the store to install a signed plugin, or add a store index URL in Sources.
                </p>
                <div class="empty-state-actions">
                  <button type="button" class="small" onclick={() => selectTab('store', true)}>
                    Browse Store
                  </button>
                  {#if pluginsState.indexes.length === 0}
                    <button
                      type="button"
                      class="secondary small"
                      onclick={() => selectTab('sources', true)}
                    >
                      Add a store source
                    </button>
                  {/if}
                </div>
              </div>
            {:else}
              <!-- `forms` guide: wrap installed plugin search and filter controls in <search> -->
              <search class="filter-bar" aria-label="Filter installed plugins">
                <div class="search-input-wrap">
                  <Icon name="search" size={15} />
                  <label for={`${uid}-installed-search`} class="visually-hidden">
                    Filter installed plugins
                  </label>
                  <input
                    id={`${uid}-installed-search`}
                    type="search"
                    name="installed_q"
                    placeholder="Filter installed plugins by name, alias, or description"
                    autocomplete="off"
                    autocapitalize="none"
                    autocorrect="off"
                    spellcheck="false"
                    bind:value={installedQuery}
                  />
                </div>
                <div class="filter-groups">
                  <div
                    class="filter-pill-group"
                    role="group"
                    aria-label="Filter installed plugins by status"
                  >
                    <button
                      type="button"
                      class="filter-pill"
                      aria-pressed={installedStatusFilter === 'all'}
                      onclick={() => (installedStatusFilter = 'all')}
                    >
                      All <span class="pill-count">{pluginsState.installations.length}</span>
                    </button>
                    <button
                      type="button"
                      class="filter-pill"
                      class:accent-pill={pluginsState.updates.length > 0 &&
                        installedStatusFilter !== 'updates'}
                      aria-pressed={installedStatusFilter === 'updates'}
                      onclick={() => (installedStatusFilter = 'updates')}
                    >
                      {#if pluginsState.updates.length > 0}
                        <Icon name="arrow-up-circle" size={12} />
                      {/if}
                      Updates available
                      <span class="pill-count">{pluginsState.updates.length}</span>
                    </button>
                    <button
                      type="button"
                      class="filter-pill"
                      aria-pressed={installedStatusFilter === 'on'}
                      onclick={() => (installedStatusFilter = 'on')}
                    >
                      On <span class="pill-count">{enabledCount}</span>
                    </button>
                    <button
                      type="button"
                      class="filter-pill"
                      aria-pressed={installedStatusFilter === 'off'}
                      onclick={() => (installedStatusFilter = 'off')}
                    >
                      Off <span class="pill-count">{disabledCount}</span>
                    </button>
                    {#if failedCount > 0}
                      <button
                        type="button"
                        class="filter-pill"
                        aria-pressed={installedStatusFilter === 'failed'}
                        onclick={() => (installedStatusFilter = 'failed')}
                      >
                        Failed <span class="pill-count">{failedCount}</span>
                      </button>
                    {/if}
                  </div>
                  {#if installedCapabilities.length > 1}
                    <div
                      class="filter-pill-group"
                      role="group"
                      aria-label="Filter installed plugins by capability"
                    >
                      <button
                        type="button"
                        class="filter-pill"
                        aria-pressed={installedCapability === 'all'}
                        onclick={() => (installedCapability = 'all')}
                      >
                        All capabilities
                      </button>
                      {#each installedCapabilities as cap (cap)}
                        <button
                          type="button"
                          class="filter-pill"
                          aria-pressed={installedCapability === cap}
                          onclick={() => (installedCapability = cap)}
                        >
                          {capabilityLabel(cap)}
                        </button>
                      {/each}
                    </div>
                  {/if}
                </div>
              </search>

              {#if filteredInstallations.length === 0}
                <div class="card settings-card filter-empty-state">
                  <p class="muted small">
                    {#if installedStatusFilter === 'updates' && installedQuery.trim() === '' && installedCapability === 'all'}
                      All installed plugins are up to date.
                    {:else}
                      No installed plugins match the current filters.
                    {/if}
                  </p>
                  {#if hasActiveInstalledFilters}
                    <button type="button" class="secondary small" onclick={resetInstalledFilters}>
                      Reset filters
                    </button>
                  {/if}
                </div>
              {:else}
                <ul class="installed-list" aria-label="Installed plugins">
                  {#each filteredInstallations as installation (installation.id)}
                    {@const update = updatesByInstallation.get(installation.id) ?? null}
                    <PluginInstalledCard
                      {installation}
                      {update}
                      updateChecked={updateCheckedCleanly}
                      busy={pluginsState.busy === installation.id}
                      {online}
                      onOpenDetail={() => (selectedInstallationId = installation.id)}
                      onToggle={(input) => void toggle(installation, input)}
                      onEdit={() => (configTarget = { kind: 'edit', installation })}
                      onReviewUpdate={() => {
                        if (update) openUpdate(installation, update)
                      }}
                      onRemove={() => removeInstallation(installation)}
                    />
                  {/each}
                </ul>
              {/if}
            {/if}
          </div>
        </div>

        <div
          role="tabpanel"
          aria-labelledby={`${uid}-tab-store`}
          hidden={activeTab !== 'store' ? 'until-found' : undefined}
          onbeforematch={() => handleBeforeMatch('store')}
        >
          <div class="plugin-panel-body">
            {#if pluginsState.storeError}
              <p class="error small" role="alert">{pluginsState.storeError}</p>
            {/if}

            {#if pluginsState.storeLoading && !pluginsState.store}
              <p class="muted small" role="status">Loading plugin store indexes</p>
            {:else if (pluginsState.store?.length ?? 0) === 0}
              <div class="card settings-card empty-state-card">
                <div class="empty-state-icon">
                  <Icon name="plugin" size={28} />
                </div>
                <h4>No plugin store sources added</h4>
                <p class="muted small">
                  Paste a store index URL to browse plugins. Each plugin is verified using its own
                  developer signing key.
                </p>
                <div class="empty-state-actions">
                  <button type="button" class="small" onclick={() => selectTab('sources', true)}>
                    Add store source
                  </button>
                </div>
              </div>
            {:else}
              <!-- `forms` guide: wrap search and filtering controls in <search> -->
              <search class="filter-bar" aria-label="Filter store plugins">
                <div class="search-input-wrap">
                  <Icon name="search" size={15} />
                  <label for={`${uid}-store-search`} class="visually-hidden">Search plugins</label>
                  <input
                    id={`${uid}-store-search`}
                    type="search"
                    name="q"
                    placeholder="Search plugins by name, publisher, or description"
                    autocomplete="off"
                    autocapitalize="none"
                    autocorrect="off"
                    spellcheck="false"
                    bind:value={searchQuery}
                  />
                </div>
                <div class="filter-groups">
                  <div
                    class="filter-pill-group"
                    role="group"
                    aria-label="Filter store plugins by install status"
                  >
                    <button
                      type="button"
                      class="filter-pill"
                      aria-pressed={storeInstallFilter === 'all'}
                      onclick={() => (storeInstallFilter = 'all')}
                    >
                      All <span class="pill-count">{totalStorePlugins}</span>
                    </button>
                    <button
                      type="button"
                      class="filter-pill"
                      aria-pressed={storeInstallFilter === 'not-installed'}
                      onclick={() => (storeInstallFilter = 'not-installed')}
                    >
                      Not installed <span class="pill-count">{notInstalledStoreCount}</span>
                    </button>
                    <button
                      type="button"
                      class="filter-pill"
                      aria-pressed={storeInstallFilter === 'installed'}
                      onclick={() => (storeInstallFilter = 'installed')}
                    >
                      Installed <span class="pill-count">{installedStoreCount}</span>
                    </button>
                    <button
                      type="button"
                      class="filter-pill"
                      class:accent-pill={storeUpdatePluginCount > 0 &&
                        storeInstallFilter !== 'updates'}
                      aria-pressed={storeInstallFilter === 'updates'}
                      onclick={() => (storeInstallFilter = 'updates')}
                    >
                      {#if storeUpdatePluginCount > 0}
                        <Icon name="arrow-up-circle" size={12} />
                      {/if}
                      Updates available <span class="pill-count">{storeUpdatePluginCount}</span>
                    </button>
                  </div>
                  {#if allCapabilities.length > 1}
                    <div class="filter-pill-group" role="group" aria-label="Filter by capability">
                      <button
                        type="button"
                        class="filter-pill"
                        aria-pressed={selectedCapability === 'all'}
                        onclick={() => (selectedCapability = 'all')}
                      >
                        All capabilities
                      </button>
                      {#each allCapabilities as cap (cap)}
                        <button
                          type="button"
                          class="filter-pill"
                          aria-pressed={selectedCapability === cap}
                          onclick={() => (selectedCapability = cap)}
                        >
                          {capabilityLabel(cap)}
                        </button>
                      {/each}
                    </div>
                  {/if}
                </div>
              </search>

              {#if hasActiveStoreFilters && filteredPluginCount === 0}
                <div class="card settings-card filter-empty-state">
                  <p class="muted small">
                    {#if storeInstallFilter === 'not-installed' && searchQuery.trim() === '' && selectedCapability === 'all'}
                      All plugins in your store sources are already installed.
                    {:else if storeInstallFilter === 'installed' && searchQuery.trim() === '' && selectedCapability === 'all'}
                      None of the plugins in your store sources are installed yet.
                    {:else if storeInstallFilter === 'updates' && searchQuery.trim() === '' && selectedCapability === 'all'}
                      No store plugins have updates available.
                    {:else if searchQuery.trim() !== ''}
                      No plugins match “{searchQuery.trim()}”.
                    {:else}
                      No plugins match the current filters.
                    {/if}
                  </p>
                  <button type="button" class="secondary small" onclick={resetStoreFilters}>
                    Reset filters
                  </button>
                </div>
              {/if}

              {#each visibleStoreIndexes as index (index.id)}
                <section class="store-index-section" aria-label={index.name || index.url}>
                  <header class="store-index-head">
                    <div>
                      <h4>{index.name || index.url}</h4>
                      {#if index.description}
                        <p class="muted small">{index.description}</p>
                      {/if}
                    </div>
                    <span class="muted small store-index-url">{index.url}</span>
                  </header>

                  {#if index.error}
                    <p class="error small store-index-error" role="alert">
                      This index could not be read: {index.error}
                    </p>
                  {:else if index.plugins.length === 0 && !hasActiveStoreFilters}
                    <p class="settings-empty">This index lists no plugins.</p>
                  {:else if index.plugins.length > 0}
                    <ul class="store-grid">
                      {#each index.plugins as plugin (plugin.id)}
                        {@const key = versionKey(index, plugin)}
                        {@const pluginUpdates = pluginUpdatesFor(index.id, plugin.id)}
                        <PluginStoreCard
                          {plugin}
                          selectedVersion={versionOf(index, plugin)}
                          updates={pluginUpdates}
                          updateChecked={updateCheckedCleanly}
                          {online}
                          onSelectVersion={(ver) => (chosenVersion[key] = ver)}
                          onInstall={() =>
                            (configTarget = {
                              kind: 'install',
                              indexId: index.id,
                              plugin,
                              version: versionOf(index, plugin),
                            })}
                          onManage={() => manageFromStore(plugin)}
                          onReviewUpdate={(update) => openUpdateByInfo(update)}
                        />
                      {/each}
                    </ul>
                  {/if}
                </section>
              {/each}
            {/if}
          </div>
        </div>

        <div
          role="tabpanel"
          aria-labelledby={`${uid}-tab-sources`}
          hidden={activeTab !== 'sources' ? 'until-found' : undefined}
          onbeforematch={() => handleBeforeMatch('sources')}
        >
          <div class="plugin-panel-body">
            <section class="card settings-card" aria-labelledby={`${uid}-add-source`}>
              <form
                class="plugin-source-form"
                aria-labelledby={`${uid}-add-source`}
                novalidate
                onsubmit={(event) => void submitIndex(event)}
                {@attach indexErrors.attach}
              >
                <div>
                  <h4 id={`${uid}-add-source`}>Add a store index</h4>
                  <p class="muted small">
                    Paste the URL of a plugin store index. Each plugin is signed by its own developer
                    key and verified when you install or update it.
                  </p>
                </div>
                <div class="source-input-row">
                  <div class="plugin-field source-url-field">
                    <label for={`${uid}-index-url`}>Store index URL</label>
                    <input
                      id={`${uid}-index-url`}
                      name="url"
                      type="url"
                      data-label="the store index URL"
                      required
                      autocomplete="off"
                      autocapitalize="none"
                      autocorrect="off"
                      spellcheck="false"
                      enterkeyhint="done"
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
                  <button type="submit" disabled={pluginsState.busy === 'index' || !online}>
                    {pluginsState.busy === 'index' ? 'Adding' : 'Add index'}
                  </button>
                </div>
                {#if indexProblem}
                  <p class="error small" role="alert">The index was not added: {indexProblem}</p>
                {/if}
                <p class="visually-hidden" aria-live="polite">{indexErrors.announcement}</p>
              </form>
            </section>

            <section class="card settings-card" aria-labelledby={`${uid}-sources-list`}>
              <div class="settings-card-head">
                <h4 id={`${uid}-sources-list`}>Added store indexes</h4>
              </div>
              {#if pluginsState.indexes.length === 0}
                <p class="settings-empty">No store indexes added yet.</p>
              {:else}
                <ul class="source-list">
                  {#each pluginsState.indexes as index (index.id)}
                    {@const loadedIndex = pluginsState.store?.find((entry) => entry.id === index.id)}
                    <li class="source-row">
                      <div class="source-row-info">
                        <div class="source-row-title">
                          <strong>{index.name || index.url}</strong>
                          {#if loadedIndex && !loadedIndex.error}
                            <span class="count-pill">
                              {loadedIndex.plugins.length}
                              {loadedIndex.plugins.length === 1 ? 'plugin' : 'plugins'}
                            </span>
                          {/if}
                        </div>
                        {#if index.name}
                          <span class="muted small source-url-text">{index.url}</span>
                        {/if}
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
            </section>
          </div>
        </div>
      </div>
    {/if}
  </div>
{/if}

{#if configTarget}
  <PluginConfigDialog
    target={configTarget}
    secretKey={pluginsState.secretKey}
    takenAliases={configTarget.kind === 'edit' || configTarget.kind === 'update'
      ? takenAliases.filter(
          (alias) =>
            (configTarget?.kind === 'edit' || configTarget?.kind === 'update') &&
            alias !== configTarget.installation.alias,
        )
      : takenAliases}
    onclose={() => (configTarget = null)}
    ondone={done}
  />
{/if}

<style>
  .plugins-shell {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
  }

  .plugins-toolbar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem;
  }

  .plugins-toolbar-copy h3 {
    margin: 0;
  }

  .plugins-toolbar-copy p {
    margin: 0.2rem 0 0;
  }

  .refresh-btn {
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
  }

  .plugins-notice {
    margin: 0;
  }

  .plugins-notice:empty {
    display: none;
  }

  .update-status-strip {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.5rem;
    padding: 0.5rem 0.8rem;
    border-radius: var(--radius-md, 8px);
    border: 1px solid var(--border);
    background: var(--bg);
    color: var(--muted);
  }

  .update-status-strip[data-state='current'] {
    border-color: color-mix(in oklab, var(--ok, #16794b) 30%, var(--border));
    background: color-mix(in oklab, var(--ok, #16794b) 7%, var(--page));
    color: var(--ok, #16794b);
  }

  .update-status-strip[data-state='partial'] {
    border-color: color-mix(in oklab, var(--warn, #b45309) 45%, var(--border));
    background: color-mix(in oklab, var(--warn, #b45309) 8%, var(--page));
    color: var(--text);
  }

  .updates-summary-banner {
    display: flex;
    flex-direction: column;
    gap: 0.6rem;
    padding: 0.75rem 0.9rem;
    border-radius: var(--radius-lg, 10px);
    border: 1px solid color-mix(in oklab, var(--accent) 45%, var(--border));
    background: color-mix(in oklab, var(--accent) 9%, var(--page));
  }

  .updates-summary-banner[data-risk='caution'] {
    border-color: color-mix(in oklab, var(--warn, #b45309) 55%, var(--border));
    background: color-mix(in oklab, var(--warn, #b45309) 10%, var(--page));
  }

  .updates-summary-banner[data-risk='blocked'] {
    border-color: color-mix(in oklab, var(--bad) 55%, var(--border));
    background: color-mix(in oklab, var(--bad) 10%, var(--page));
  }

  .updates-summary-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
  }

  .updates-summary-copy {
    display: flex;
    align-items: center;
    gap: 0.5rem;
  }

  .updates-summary-actions {
    display: flex;
    align-items: center;
    gap: 0.4rem;
  }

  .updates-summary-list {
    display: flex;
    flex-direction: column;
    gap: 0.35rem;
    margin: 0;
    padding: 0.5rem 0 0;
    list-style: none;
    border-block-start: 1px solid color-mix(in oklab, var(--border) 75%, transparent);
  }

  .updates-summary-item {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
  }

  .updates-item-label {
    display: inline-flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.45rem;
  }

  .updates-item-label code {
    font-size: 0.8rem;
    padding: 0.06rem 0.32rem;
    border-radius: 4px;
    background: var(--page);
    border: 1px solid var(--border);
  }

  .updates-item-tag {
    display: inline-flex;
    align-items: center;
    padding: 0.06rem 0.4rem;
    border-radius: 999px;
    font-size: 0.7rem;
    font-weight: 600;
  }

  .updates-item-tag[data-risk='caution'] {
    background: color-mix(in oklab, var(--warn, #b45309) 18%, var(--page));
    color: var(--warn, #b45309);
  }

  .updates-item-tag[data-risk='blocked'] {
    background: color-mix(in oklab, var(--bad) 18%, var(--page));
    color: var(--bad);
  }

  /* Single-row accessible tablist (`tabs` guide): selected indicator via ::after border */
  .plugin-tablist {
    display: flex;
    flex-wrap: nowrap;
    overflow-x: auto;
    gap: 0.25rem;
    border-block-end: 1px solid var(--border);
  }

  .plugin-tablist [role='tab'] {
    position: relative;
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
    flex: none;
    padding: 0.6rem 0.85rem;
    border: 0;
    border-radius: 0;
    background: transparent;
    color: var(--muted);
    font: inherit;
    font-size: var(--text-sm, 0.875rem);
    font-weight: 600;
    cursor: pointer;
    white-space: nowrap;
  }

  .plugin-tablist [role='tab']:hover {
    color: var(--text);
  }

  .plugin-tablist [role='tab']:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: -2px;
  }

  .plugin-tablist [role='tab'][aria-selected='true'] {
    color: var(--accent);
  }

  .plugin-tablist [role='tab'][aria-selected='true']::after {
    content: '';
    position: absolute;
    inset: auto 0 0;
    border-block-end: 2.5px solid var(--accent);
  }

  .update-count-pill,
  .error-count-pill {
    display: inline-flex;
    align-items: center;
    gap: 0.22rem;
    padding: 0.05rem 0.42rem;
    border-radius: 999px;
    font-size: 0.7rem;
    font-weight: 700;
    line-height: 1.4;
  }

  .update-count-pill {
    background: var(--accent);
    color: #fff;
  }

  .error-count-pill {
    background: var(--bad);
    color: #fff;
  }

  /* `tabs` + `search-hidden-content` guides: avoid gap between hidden="until-found" panels
     and keep padding/border/margin on `.plugin-panel-body` so hidden panels collapse to 0px
     without creating a stacking context over the active panel. */
  .plugin-panels {
    display: block;
  }

  .plugin-panels > [role='tabpanel'] {
    min-inline-size: 0;
  }

  .plugin-panels > [role='tabpanel'][hidden='until-found'] {
    pointer-events: none;
  }

  .plugin-panel-body {
    display: flex;
    flex-direction: column;
    gap: 0.9rem;
    padding-block-start: 0.25rem;
  }

  .installed-list {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
    margin: 0;
    padding: 0;
    list-style: none;
  }

  .empty-state-card {
    display: flex;
    flex-direction: column;
    align-items: center;
    text-align: center;
    gap: 0.45rem;
    padding: 1.75rem 1.25rem;
  }

  .empty-state-icon {
    display: grid;
    place-items: center;
    inline-size: 3rem;
    block-size: 3rem;
    border-radius: 12px;
    background: var(--bg);
    border: 1px solid var(--border);
    color: var(--muted);
  }

  .empty-state-card h4,
  .empty-state-card p {
    margin: 0;
    max-inline-size: 32rem;
  }

  .empty-state-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
    margin-block-start: 0.35rem;
  }

  .filter-bar {
    display: flex;
    flex-direction: column;
    gap: 0.55rem;
  }

  .search-input-wrap {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    padding: 0.1rem 0.65rem;
    border: 1px solid var(--border);
    border-radius: var(--radius-md, 8px);
    background: var(--page);
    color: var(--muted);
  }

  .search-input-wrap:focus-within {
    border-color: var(--accent);
    outline: 2px solid color-mix(in oklab, var(--accent) 22%, transparent);
    outline-offset: 0;
  }

  .search-input-wrap input[type='search'] {
    flex: 1;
    min-inline-size: 0;
    border: 0;
    background: transparent;
    padding: 0.45rem 0;
    color: var(--text);
    font: inherit;
    font-size: var(--text-sm, 0.875rem);
  }

  .search-input-wrap input[type='search']:focus {
    outline: none;
  }

  .filter-groups {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.5rem 0.9rem;
  }

  .filter-pill-group {
    display: flex;
    flex-wrap: wrap;
    gap: 0.35rem;
  }

  .filter-pill {
    display: inline-flex;
    align-items: center;
    gap: 0.3rem;
    padding: 0.24rem 0.62rem;
    border-radius: 999px;
    border: 1px solid var(--border);
    background: var(--page);
    color: var(--muted);
    font: inherit;
    font-size: 0.78rem;
    font-weight: 600;
    cursor: pointer;
  }

  .filter-pill:hover {
    color: var(--text);
    border-color: color-mix(in oklab, var(--accent) 45%, var(--border));
  }

  .filter-pill.accent-pill {
    border-color: color-mix(in oklab, var(--accent) 55%, var(--border));
    color: var(--accent);
    background: color-mix(in oklab, var(--accent) 8%, var(--page));
  }

  .filter-pill[aria-pressed='true'] {
    background: color-mix(in oklab, var(--accent) 14%, var(--page));
    border-color: var(--accent);
    color: var(--accent);
  }

  .pill-count {
    font-size: 0.72rem;
    opacity: 0.8;
  }

  .filter-empty-state {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem;
    padding: 0.85rem 1rem;
  }

  .filter-empty-state p {
    margin: 0;
  }

  .store-index-section {
    display: flex;
    flex-direction: column;
    gap: 0.65rem;
  }

  .store-index-head {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    justify-content: space-between;
    gap: 0.35rem 1rem;
  }

  .store-index-head h4,
  .store-index-head p {
    margin: 0;
  }

  .store-index-url {
    overflow-wrap: anywhere;
    font-size: 0.78rem;
  }

  .store-index-error {
    margin: 0;
  }

  .store-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(min(100%, 19rem), 1fr));
    gap: 0.75rem;
    margin: 0;
    padding: 0;
    list-style: none;
  }

  .plugin-source-form {
    display: flex;
    flex-direction: column;
    gap: 0.65rem;
  }

  .plugin-source-form h4,
  .plugin-source-form p {
    margin: 0;
  }

  .plugin-source-form p {
    margin-block-start: 0.2rem;
  }

  .source-input-row {
    display: flex;
    flex-wrap: wrap;
    align-items: flex-end;
    gap: 0.55rem;
  }

  .source-url-field {
    flex: 1 1 18rem;
  }

  .plugin-field {
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
  }

  .plugin-field label {
    font-size: var(--text-sm, 0.875rem);
    font-weight: 500;
  }

  .plugin-field p {
    margin: 0;
  }

  .source-list {
    display: flex;
    flex-direction: column;
    gap: 0.6rem;
    margin: 0;
    padding: 0;
    list-style: none;
  }

  .source-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem 1rem;
    padding-block-start: 0.6rem;
    border-block-start: 1px solid var(--border);
  }

  .source-row:first-child {
    padding-block-start: 0;
    border-block-start: 0;
  }

  .source-row-info {
    display: flex;
    flex-direction: column;
    gap: 0.15rem;
    min-inline-size: 0;
    flex: 1;
  }

  .source-row-title {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.45rem;
  }

  .source-url-text {
    overflow-wrap: anywhere;
  }

  .source-row p {
    margin: 0.15rem 0 0;
  }

  .danger-text {
    color: var(--bad);
  }
</style>
