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
  import { onMount, tick } from 'svelte'
  import Chip from '@/lib/components/common/Chip.svelte'
  import Icon from '@/lib/components/common/Icon.svelte'
  import TabList, { type TabItem } from '@/lib/components/common/TabList.svelte'
  import { getViewBackHost } from '@/lib/components/navigation/viewChrome.svelte'
  import SegmentedControl, {
    type SegmentedOption,
  } from '@/lib/components/forms/SegmentedControl.svelte'
  import PluginDetailView from './PluginDetailView.svelte'
  import PluginInstallView, { type PluginInstallTarget } from './PluginInstallView.svelte'
  import PluginInstalledCard from './PluginInstalledCard.svelte'
  import PluginStoreCard from './PluginStoreCard.svelte'
  import { FieldErrors } from './fieldErrors.svelte'
  import type {
    AvailableUpdate,
    Installation,
    PluginIndex,
    StoreIndex,
    StorePlugin,
  } from '@/lib/api/plugins'
  import { dialogsState } from '@/lib/app/core/dialogs.svelte'
  import type { PluginsRoute, PluginsSubTab } from '@/lib/navigation/router'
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
    renameInstallation,
    restartBackground,
    setEnabled,
  } from '@/lib/app/plugins/plugins.svelte'

  interface Props {
    online?: boolean
    /** Controlled Plugins sub-route synced with `#/settings/plugins/...` (FR-NAV-012). */
    pluginsRoute?: PluginsRoute
    onSelectPluginsRoute?: (route: PluginsRoute, options?: { replace?: boolean }) => void
  }

  let { online = true, pluginsRoute, onSelectPluginsRoute }: Props = $props()

  const backHost = getViewBackHost()
  const detailBackId = Symbol('plugins:detail-back')

  type SubTab = PluginsSubTab
  type InstalledStatusFilter = 'all' | 'updates' | 'on' | 'off' | 'failed'
  type StoreInstallFilter = 'all' | 'not-installed' | 'installed' | 'updates'

  const uid = $props.id()
  /** Fallback local route when `PluginsTab` is rendered standalone outside `SettingsPage`. */
  let localRoute = $state<PluginsRoute>({ tab: 'installed' })
  const currentRoute = $derived<PluginsRoute>(pluginsRoute ?? localRoute)
  const activeTab = $derived<SubTab>(currentRoute.tab)
  const selectedId = $derived<string | null>(
    currentRoute.tab === 'installed' ? (currentRoute.id ?? null) : null,
  )
  const detailSettingsOpen = $derived<boolean>(
    currentRoute.tab === 'installed' ? Boolean(currentRoute.settings) : false,
  )
  const updatingInstallation = $derived<boolean>(
    currentRoute.tab === 'installed' &&
      Boolean(currentRoute.id) &&
      Boolean(currentRoute.update),
  )
  const installRoute = $derived(
    currentRoute.tab === 'store' ? (currentRoute.install ?? null) : null,
  )

  function navigatePlugins(route: PluginsRoute, options?: { replace?: boolean }): void {
    if (onSelectPluginsRoute) {
      onSelectPluginsRoute(route, options)
    } else {
      localRoute = route
    }
  }

  let tabList = $state<ReturnType<typeof TabList<SubTab>> | null>(null)
  let installView = $state<ReturnType<typeof PluginInstallView> | null>(null)
  let pluginsHeading = $state<HTMLHeadingElement | null>(null)
  let indexUrlInput = $state<HTMLInputElement | null>(null)
  let refreshBtn: HTMLButtonElement | null = null
  const sourceRemoveButtons = new Map<string, HTMLButtonElement>()
  let restoreFocusAfterRefreshHidden = false
  let pendingSourceFocusIndex: number | null = null
  let mounted = true
  let returnAfterInstall = $state<PluginsRoute | null>(null)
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

  const selectedInstallation = $derived(
    selectedId
      ? (pluginsState.installations.find((entry) => entry.id === selectedId) ?? null)
      : null,
  )

  const updatesByInstallation = $derived.by(() => {
    const map = new Map<string, AvailableUpdate>()
    for (const update of pluginsState.updates) map.set(update.installation_id, update)
    return map
  })

  const installTarget = $derived.by<PluginInstallTarget | null>(() => {
    if (installRoute && pluginsState.store) {
      const index = pluginsState.store.find((entry) => entry.id === installRoute.indexId)
      const plugin = index?.plugins.find((entry) => entry.id === installRoute.pluginId)
      const hasVersion = plugin?.versions.some((ver) => ver.version === installRoute.version)
      if (index && plugin && hasVersion) {
        return {
          kind: 'install',
          indexId: index.id,
          plugin,
          version: installRoute.version,
        }
      }
      return null
    }
    if (updatingInstallation && selectedInstallation) {
      const update = updatesByInstallation.get(selectedInstallation.id)
      if (update) {
        return { kind: 'update', installation: selectedInstallation, update }
      }
    }
    return null
  })

  // FR-NAV-012: canonicalize an unknown or removed deep-linked id back to `#/settings/plugins`.
  $effect(() => {
    if (
      selectedId !== null &&
      !selectedInstallation &&
      pluginsState.loaded &&
      !pluginsState.loading
    ) {
      navigatePlugins({ tab: 'installed' }, { replace: true })
    }
  })

  // FR-NAV-013: canonicalize an unavailable update target back to the installation detail view.
  $effect(() => {
    if (
      updatingInstallation &&
      selectedInstallation &&
      pluginsState.store !== null &&
      !pluginsState.storeLoading &&
      !updatesByInstallation.has(selectedInstallation.id)
    ) {
      navigatePlugins({ tab: 'installed', id: selectedInstallation.id }, { replace: true })
    }
  })

  // FR-NAV-013: canonicalize an unavailable store install target back to `#/settings/plugins/store`.
  $effect(() => {
    if (
      installRoute !== null &&
      !pluginsState.storeLoading &&
      (pluginsState.store !== null || Boolean(pluginsState.storeError)) &&
      !installTarget
    ) {
      navigatePlugins({ tab: 'store' }, { replace: true })
    }
  })

  function returnBackLabel(): string {
    if (returnAfterInstall?.tab === 'installed' && returnAfterInstall.id) {
      const targetId = returnAfterInstall.id
      const match = pluginsState.installations.find((entry) => entry.id === targetId)
      return match ? `Back to ${match.name}` : 'Back to plugin'
    }
    return 'Back to store'
  }

  // FR-NAV-013, FR-NAV-024: register nested detail/install Back action on the
  // enclosing ViewLayout back host so Settings renders one Back control and
  // Escape unwinds one level (honoring PluginInstallView's unsaved guard).
  $effect(() => {
    if (!backHost || pluginsState.off) return
    if (installRoute) {
      return backHost.register(detailBackId, {
        title: returnBackLabel(),
        action: () => {
          if (installView) void installView.requestClose()
          else leaveInstallView()
        },
      })
    }
    if (updatingInstallation && selectedInstallation) {
      const inst = selectedInstallation
      return backHost.register(detailBackId, {
        title: `Back to ${inst.name}`,
        action: () => {
          if (installView) void installView.requestClose()
          else navigatePlugins({ tab: 'installed', id: inst.id })
        },
      })
    }
    if (selectedId) {
      return backHost.register(detailBackId, {
        title: 'Back to plugins',
        action: () => navigatePlugins({ tab: 'installed' }),
      })
    }
  })

  // FR-PLUGIN-106, FR-PLUGIN-107: a store source is available once at least one configured or loaded index exists.
  const hasStoreSources = $derived(
    pluginsState.indexes.length > 0 || (pluginsState.store?.length ?? 0) > 0,
  )

  const refreshBusy = $derived(pluginsState.storeLoading || pluginsState.loading)
  const refreshDisabled = $derived(refreshBusy || !online)

  // FR-PLUGIN-107: preserve focus inside the Plugins view if the focused Refresh button unmounts.
  $effect.pre(() => {
    if (!hasStoreSources && refreshBtn && document.activeElement === refreshBtn) {
      restoreFocusAfterRefreshHidden = true
    }
  })

  $effect(() => {
    if (hasStoreSources || !restoreFocusAfterRefreshHidden) return
    restoreFocusAfterRefreshHidden = false
    if (tabList) {
      tabList.focusTab(activeTab)
    } else {
      pluginsHeading?.focus()
    }
  })

  // FR-PLUGIN-107: after confirming store source removal, restore focus once the modal dialog unmounts.
  $effect(() => {
    if (dialogsState.confirmDialog !== null || pendingSourceFocusIndex === null) return
    const removedAt = pendingSourceFocusIndex
    pendingSourceFocusIndex = null
    void tick().then(() => {
      if (!mounted || dialogsState.confirmDialog !== null || activeTab !== 'sources') return
      const nextIndex =
        pluginsState.indexes[removedAt] ?? pluginsState.indexes[removedAt - 1] ?? null
      const target = nextIndex ? sourceRemoveButtons.get(nextIndex.id) : indexUrlInput
      if (target?.isConnected) target.focus()
    })
  })

  // FR-PLUGIN-105, FR-PLUGIN-106: treat an empty `store` array as unloaded when configured indexes exist.
  const storeUnloaded = $derived(
    pluginsState.store === null ||
      (pluginsState.store.length === 0 && pluginsState.indexes.length > 0),
  )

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
    const inferred: string[] = []
    if (entry.functions.length > 0 || entry.triggers.length > 0) {
      inferred.push('automations')
    }
    if (entry.manifest.sandbox?.background) inferred.push('background')
    if (entry.triggers.length > 0) inferred.push('triggers')
    return inferred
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
        entry.plugin_name.toLowerCase().includes(query) ||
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

  const installedStatusOptions = $derived.by<SegmentedOption<InstalledStatusFilter>[]>(() => {
    const opts: SegmentedOption<InstalledStatusFilter>[] = [
      { value: 'all', label: 'All', count: pluginsState.installations.length },
      {
        value: 'updates',
        label: 'Updates available',
        count: pluginsState.updates.length,
        icon: pluginsState.updates.length > 0 ? 'arrow-up-circle' : undefined,
        accent: pluginsState.updates.length > 0,
      },
      { value: 'on', label: 'On', count: enabledCount },
      { value: 'off', label: 'Off', count: disabledCount },
    ]
    if (failedCount > 0) {
      opts.push({ value: 'failed', label: 'Failed', count: failedCount })
    }
    return opts
  })

  const installedCapabilityOptions = $derived<readonly SegmentedOption<string>[]>([
    { value: 'all', label: 'All capabilities' },
    ...installedCapabilities.map((cap) => ({ value: cap, label: capabilityLabel(cap) })),
  ])

  const storeInstallOptions = $derived<readonly SegmentedOption<StoreInstallFilter>[]>([
    { value: 'all', label: 'All', count: totalStorePlugins },
    { value: 'not-installed', label: 'Not installed', count: notInstalledStoreCount },
    { value: 'installed', label: 'Installed', count: installedStoreCount },
    {
      value: 'updates',
      label: 'Updates available',
      count: storeUpdatePluginCount,
      icon: storeUpdatePluginCount > 0 ? 'arrow-up-circle' : undefined,
      accent: storeUpdatePluginCount > 0,
    },
  ])

  const storeCapabilityOptions = $derived<readonly SegmentedOption<string>[]>([
    { value: 'all', label: 'All capabilities' },
    ...allCapabilities.map((cap) => ({ value: cap, label: capabilityLabel(cap) })),
  ])

  const pluginTabs = $derived.by<readonly TabItem<SubTab>[]>(() => [
    {
      value: 'installed',
      label: 'Installed',
      id: `${uid}-tab-installed`,
      count: pluginsState.installations.length,
      chips:
        pluginsState.updates.length > 0
          ? [
              {
                label: `${pluginsState.updates.length} ${pluginsState.updates.length === 1 ? 'update' : 'updates'}`,
                tone: 'accent',
                icon: 'arrow-up-circle',
                tabular: true,
              },
            ]
          : undefined,
    },
    {
      value: 'store',
      label: 'Store',
      id: `${uid}-tab-store`,
      count: totalStorePlugins,
    },
    {
      value: 'sources',
      label: 'Sources',
      id: `${uid}-tab-sources`,
      count: pluginsState.indexes.length,
      chips:
        sourceErrorCount > 0
          ? [
              {
                label: `${sourceErrorCount} ${sourceErrorCount === 1 ? 'error' : 'errors'}`,
                tone: 'bad',
                title: 'Sources with errors',
                tabular: true,
              },
            ]
          : undefined,
    },
  ])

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

  // FR-PLUGIN-004, FR-PLUGIN-082, FR-PLUGIN-105: automatically load all indexes
  // and check updates whenever the Plugins page opens (and reload once back online
  // if the initial visit happened while offline).
  onMount(() => {
    mounted = true
    if (online && !pluginsState.off && !pluginsState.storeLoading && !pluginsState.store) {
      void loadStore()
    }
    return () => {
      mounted = false
    }
  })

  let wasOffline = false
  $effect(() => {
    if (!online) {
      wasOffline = true
      return
    }
    if (wasOffline) {
      wasOffline = false
      if (!pluginsState.off && !pluginsState.loaded && !pluginsState.loading) {
        void loadPluginsPage()
      } else if (!pluginsState.off && storeUnloaded && !pluginsState.storeLoading) {
        void loadStore()
      }
    }
  })

  function registerRefreshButton(node: HTMLButtonElement): () => void {
    refreshBtn = node
    return () => {
      if (refreshBtn === node) refreshBtn = null
    }
  }

  function registerSourceRemoveButton(indexId: string) {
    return (node: HTMLButtonElement) => {
      sourceRemoveButtons.set(indexId, node)
      return () => {
        if (sourceRemoveButtons.get(indexId) === node) sourceRemoveButtons.delete(indexId)
      }
    }
  }

  function handleRefresh(): void {
    if (refreshDisabled) return
    void loadPluginsPage()
  }

  function handleRemoveIndex(index: PluginIndex, rowIndex: number): void {
    removeIndex(index, () => {
      pendingSourceFocusIndex = rowIndex
    })
  }

  function versionKey(index: StoreIndex, plugin: StorePlugin): string {
    return `${index.id}/${plugin.id}`
  }

  function versionOf(index: StoreIndex, plugin: StorePlugin): string {
    return chosenVersion[versionKey(index, plugin)] ?? plugin.versions.at(-1)?.version ?? ''
  }

  function selectTab(tab: SubTab, focus = false): void {
    navigatePlugins({ tab })
    if (focus) tabList?.focusTab(tab)
  }

  function openInstallationDetail(id: string, settings = false): void {
    navigatePlugins(settings ? { tab: 'installed', id, settings: true } : { tab: 'installed', id })
  }

  function showUpdatesOnly(): void {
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
      openInstallationDetail(matches[0].id)
      return
    }
    installedQuery = plugin.name
    installedStatusFilter = 'all'
    installedCapability = 'all'
    selectTab('installed', true)
  }

  function openInstall(
    indexId: string,
    plugin: StorePlugin,
    version: string,
    returnTo: PluginsRoute = { tab: 'store' },
  ): void {
    returnAfterInstall = returnTo
    navigatePlugins({
      tab: 'store',
      install: { indexId, pluginId: plugin.id, version },
    })
  }

  function openUpdateByInfo(update: AvailableUpdate): void {
    const installation = pluginsState.installations.find(
      (entry) => entry.id === update.installation_id,
    )
    if (installation) {
      openUpdate(installation)
    }
  }

  /** Syncs tab selection when browser Find-in-Page reveals a `hidden="until-found"` panel. */
  function handleBeforeMatch(tab: SubTab): void {
    navigatePlugins({ tab }, { replace: true })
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

  function openUpdate(installation: Installation): void {
    navigatePlugins({ tab: 'installed', id: installation.id, update: true })
  }

  function leaveInstallView(): void {
    if (updatingInstallation && selectedId) {
      navigatePlugins({ tab: 'installed', id: selectedId })
      return
    }
    const target = returnAfterInstall ?? { tab: 'store' }
    returnAfterInstall = null
    navigatePlugins(target)
  }

  function done(installation: Installation, kind: 'install' | 'update'): void {
    pluginsState.notice =
      kind === 'install'
        ? installation.enabled
          ? `Installed ${installation.name}.`
          : `Installed ${installation.name}; it is off.`
        : `Updated ${installation.name} to v${installation.version}.`
    returnAfterInstall = null
    navigatePlugins({ tab: 'installed', id: installation.id })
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
        <h3 bind:this={pluginsHeading} tabindex="-1">Plugins</h3>
        <p class="muted small">
          Install and manage signed WebAssembly plugins from store indexes.
        </p>
      </div>
      {#if hasStoreSources}
        <!-- FR-PLUGIN-107, `accessibility` guide: use aria-disabled so Refresh stays focusable while busy or offline. -->
        <button
          {@attach registerRefreshButton}
          type="button"
          class="secondary small refresh-btn"
          aria-disabled={refreshDisabled ? 'true' : undefined}
          aria-busy={refreshBusy ? 'true' : undefined}
          onclick={handleRefresh}
        >
          <Icon name="refresh" size={14} />
          <span>
            {refreshBusy ? 'Checking indexes and updates' : 'Refresh'}
          </span>
        </button>
      {/if}
    </header>

    {#if pluginsState.error && (online || pluginsState.loaded || pluginsState.installations.length > 0)}
      <p class="error small" role="alert">{pluginsState.error}</p>
    {/if}
    <p class="muted small plugins-notice" role="status">{pluginsState.notice}</p>

    {#if installTarget}
      {@const installKey =
        installTarget.kind === 'install'
          ? `install:${installTarget.indexId}:${installTarget.plugin.id}:${installTarget.version}`
          : `update:${installTarget.installation.id}:${installTarget.update.latest_version}`}
      {#key installKey}
        <PluginInstallView
          bind:this={installView}
          target={installTarget}
          {online}
          secretKey={pluginsState.secretKey}
          showBackButton={!backHost}
          backLabel={installTarget.kind === 'update'
            ? `Back to ${installTarget.installation.name}`
            : returnBackLabel()}
          onSelectVersion={installTarget.kind === 'install'
            ? (nextVersion) =>
                navigatePlugins(
                  {
                    tab: 'store',
                    install: {
                      indexId: installTarget.indexId,
                      pluginId: installTarget.plugin.id,
                      version: nextVersion,
                    },
                  },
                  { replace: true },
                )
            : undefined}
          oncancel={leaveInstallView}
          ondone={(installation) => done(installation, installTarget.kind)}
        />
      {/key}
    {:else if installRoute && (pluginsState.storeLoading || pluginsState.store === null)}
      <p class="muted small" role="status">Loading plugin</p>
    {:else if updatingInstallation && (pluginsState.loading || !pluginsState.loaded || pluginsState.storeLoading || pluginsState.store === null)}
      <p class="muted small" role="status">Loading plugin update</p>
    {:else if selectedInstallation}
      {@const detailUpdate = updatesByInstallation.get(selectedInstallation.id) ?? null}
      <PluginDetailView
        installation={selectedInstallation}
        update={detailUpdate}
        updateChecked={updateCheckedCleanly}
        busy={pluginsState.busy === selectedInstallation.id}
        {online}
        secretKey={pluginsState.secretKey}
        settingsOpen={detailSettingsOpen}
        storeEntry={selectedStoreEntry}
        showBackButton={!backHost}
        onBack={() => navigatePlugins({ tab: 'installed' })}
        onRename={(nextName) => renameInstallation(selectedInstallation.id, nextName)}
        onToggle={(input) => void toggle(selectedInstallation, input)}
        onToggleSettings={(open) => openInstallationDetail(selectedInstallation.id, open)}
        onSavedSettings={(updated) => {
          pluginsState.notice = `Saved ${updated.name}'s settings.`
        }}
        onReviewUpdate={() => {
          if (detailUpdate) openUpdate(selectedInstallation)
        }}
        onRestartBackground={() => void restartBackground(selectedInstallation)}
        onEmptyStorage={() => emptyStorage(selectedInstallation)}
        onRemove={() => removeInstallation(selectedInstallation)}
        onInstallAnother={() => {
          if (selectedStoreEntry) {
            openInstall(
              selectedStoreEntry.indexId,
              selectedStoreEntry.plugin,
              selectedStoreEntry.version,
              { tab: 'installed', id: selectedInstallation.id },
            )
          }
        }}
      />
    {:else if selectedId && (pluginsState.loading || !pluginsState.loaded)}
      <p class="muted small" role="status">Loading plugin</p>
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
                  <strong>{update.name}</strong>
                  <span class="small">
                    v{update.current_version} → v{update.latest_version}
                  </span>
                  {#if update.key_mismatch}
                    <Chip tone="bad" size="sm">Key mismatch</Chip>
                  {:else if update.host_unsupported}
                    <Chip tone="bad" size="sm">Host unsupported</Chip>
                  {:else if update.major_bump || update.host_changed}
                    <Chip tone="warn" size="sm">Major / API change</Chip>
                  {/if}
                </span>
                {#if pluginsState.updates.length > 1}
                  <button
                    type="button"
                    class="secondary small"
                    disabled={!online}
                    onclick={() => openUpdateByInfo(update)}
                  >
                    Review{' '}<span class="visually-hidden">{update.name}</span>
                  </button>
                {/if}
              </li>
            {/each}
          </ul>
        </section>
      {:else if pluginsState.storeLoading && hasStoreSources}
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
      {/if}

      <TabList
        bind:this={tabList}
        value={activeTab}
        items={pluginTabs}
        ariaLabel="Plugin sections"
        onchange={(tab) => selectTab(tab)}
      />

      <!-- Gapless block wrapper keeps hidden="until-found" panels at 0px height without overlapping active panels -->
      <div class="plugin-panels">
        <div
          role="tabpanel"
          aria-labelledby={`${uid}-tab-installed`}
          hidden={activeTab !== 'installed' ? 'until-found' : undefined}
          onbeforematch={() => handleBeforeMatch('installed')}
        >
          <div class="plugin-panel-body">
            {#if (pluginsState.loading || (!pluginsState.loaded && online && !pluginsState.error && pluginsState.storeLoading)) && pluginsState.installations.length === 0}
              <p class="muted small">Loading installed plugins</p>
            {:else if !pluginsState.loaded && pluginsState.installations.length === 0 && (!online || pluginsState.error)}
              <div class="card settings-card empty-state-card">
                <div class="empty-state-icon">
                  <Icon name="plugin" size={28} />
                </div>
                <h4>{!online ? 'Plugins need a connection' : 'Could not load plugins'}</h4>
                <p class="muted small">
                  {!online
                    ? 'Reconnect to the server to view installed plugins, browse the store, and manage sources.'
                    : 'Check your connection to the server and try again.'}
                </p>
                <div class="empty-state-actions">
                  <button
                    type="button"
                    class="small"
                    disabled={!online || pluginsState.loading}
                    onclick={() => void loadPluginsPage()}
                  >
                    Try again
                  </button>
                </div>
              </div>
            {:else if pluginsState.installations.length === 0}
              <div class="card settings-card empty-state-card">
                <div class="empty-state-icon">
                  <Icon name="plugin" size={28} />
                </div>
                <h4>No plugins installed yet</h4>
                <p class="muted small">
                  {#if hasStoreSources}
                    Browse the store to install a signed plugin.
                  {:else}
                    Add a store index URL in Sources to browse and install signed plugins.
                  {/if}
                </p>
                <div class="empty-state-actions">
                  {#if hasStoreSources}
                    <button type="button" class="small" onclick={() => selectTab('store', true)}>
                      Browse store
                    </button>
                  {:else}
                    <button
                      type="button"
                      class="small"
                      onclick={() => selectTab('sources', true)}
                    >
                      Add store source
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
                    placeholder="Filter installed plugins by name or description"
                    autocomplete="off"
                    autocapitalize="none"
                    autocorrect="off"
                    spellcheck="false"
                    bind:value={installedQuery}
                  />
                </div>
                <div class="filter-groups">
                  <SegmentedControl
                    value={installedStatusFilter}
                    options={installedStatusOptions}
                    ariaLabel="Filter installed plugins by status"
                    onchange={(next) => (installedStatusFilter = next)}
                  />
                  {#if pluginsState.installations.length > 1 && installedCapabilities.length > 1}
                    <SegmentedControl
                      value={installedCapability}
                      options={installedCapabilityOptions}
                      ariaLabel="Filter installed plugins by capability"
                      onchange={(next) => (installedCapability = next)}
                    />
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
                      onOpenDetail={() => openInstallationDetail(installation.id)}
                      onToggle={(input) => void toggle(installation, input)}
                      onReviewUpdate={() => {
                        if (update) openUpdate(installation)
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
            {#if pluginsState.storeError && (online || !storeUnloaded)}
              <p class="error small" role="alert">{pluginsState.storeError}</p>
            {/if}

            {#if pluginsState.storeLoading && storeUnloaded}
              <p class="muted small" role="status">Loading plugin store indexes</p>
            {:else if storeUnloaded && (!online || pluginsState.storeError)}
              <div class="card settings-card empty-state-card">
                <div class="empty-state-icon">
                  <Icon name="plugin" size={28} />
                </div>
                <h4>{!online ? 'Plugin store needs a connection' : 'Could not load the plugin store'}</h4>
                <p class="muted small">
                  {!online
                    ? 'Reconnect to the server to browse store sources and check for updates.'
                    : 'Check your connection to the server and try again.'}
                </p>
                <div class="empty-state-actions">
                  <button
                    type="button"
                    class="small"
                    disabled={!online || pluginsState.storeLoading}
                    onclick={() => void loadStore()}
                  >
                    Try again
                  </button>
                </div>
              </div>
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
                  <SegmentedControl
                    value={storeInstallFilter}
                    options={storeInstallOptions}
                    ariaLabel="Filter store plugins by install status"
                    onchange={(next) => (storeInstallFilter = next)}
                  />
                  {#if allCapabilities.length > 1}
                    <SegmentedControl
                      value={selectedCapability}
                      options={storeCapabilityOptions}
                      ariaLabel="Filter by capability"
                      onchange={(next) => (selectedCapability = next)}
                    />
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
                          onInstall={() => openInstall(index.id, plugin, versionOf(index, plugin))}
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
                      bind:this={indexUrlInput}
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
              {#if !pluginsState.loaded && pluginsState.indexes.length === 0 && (!online || pluginsState.error)}
                <div class="empty-state-card">
                  <div class="empty-state-icon">
                    <Icon name="plugin" size={28} />
                  </div>
                  <h4>{!online ? 'Plugin sources need a connection' : 'Could not load plugin sources'}</h4>
                  <p class="muted small">
                    {!online
                      ? 'Reconnect to the server to view and manage store indexes.'
                      : 'Check your connection to the server and try again.'}
                  </p>
                  <div class="empty-state-actions">
                    <button
                      type="button"
                      class="small"
                      disabled={!online || pluginsState.loading}
                      onclick={() => void loadPluginsPage()}
                    >
                      Try again
                    </button>
                  </div>
                </div>
              {:else if pluginsState.indexes.length === 0}
                <p class="settings-empty">No store indexes added yet.</p>
              {:else}
                <ul class="source-list">
                  {#each pluginsState.indexes as index, rowIndex (index.id)}
                    {@const loadedIndex = pluginsState.store?.find((entry) => entry.id === index.id)}
                    <li class="source-row">
                      <div class="source-row-info">
                        <div class="source-row-title">
                          <strong>{index.name || index.url}</strong>
                          {#if loadedIndex && !loadedIndex.error}
                            <Chip size="sm" tabular>
                              {loadedIndex.plugins.length}
                              {loadedIndex.plugins.length === 1 ? 'plugin' : 'plugins'}
                            </Chip>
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
                        {@attach registerSourceRemoveButton(index.id)}
                        type="button"
                        class="secondary small danger-text"
                        onclick={() => handleRemoveIndex(index, rowIndex)}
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

  .plugins-toolbar-copy h3:focus {
    outline: none;
  }

  .plugins-toolbar-copy h3:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
    border-radius: 4px;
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

  .update-status-strip[data-state='partial'] {
    border-color: color-mix(in oklab, var(--warn) 45%, var(--border));
    background: var(--warn-bg);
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
    border-color: color-mix(in oklab, var(--warn) 50%, var(--border));
    background: var(--warn-bg);
  }

  .updates-summary-banner[data-risk='blocked'] {
    border-color: color-mix(in oklab, var(--bad) 50%, var(--border));
    background: var(--bad-bg);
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

  .updates-item-label strong {
    font-size: 0.84rem;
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
    min-block-size: 35px;
    padding: 0 0.65rem;
    border: 1px solid var(--border);
    border-radius: var(--radius-md, 6px);
    background: var(--page);
    color: var(--muted);
    transition: border-color 120ms ease;
  }

  .search-input-wrap:hover:not(:focus-within) {
    border-color: var(--border-strong);
  }

  .search-input-wrap:focus-within {
    border-color: var(--accent);
  }

  .search-input-wrap:has(input:focus-visible) {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }

  .search-input-wrap input[type='search'] {
    flex: 1;
    align-self: stretch;
    min-inline-size: 0;
    block-size: auto;
    border: 0;
    border-radius: 0;
    background: transparent;
    padding: 0;
    color: var(--text);
    font: inherit;
    font-size: var(--text-md, 0.8125rem);
  }

  .search-input-wrap input[type='search']:focus {
    outline: none;
  }

  .filter-groups {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.5rem 0.75rem;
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

  @media (prefers-reduced-motion: reduce) {
    .search-input-wrap {
      transition: none;
    }
  }
</style>
