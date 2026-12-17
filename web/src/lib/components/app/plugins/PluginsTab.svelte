<script lang="ts">
  import "@/styles/settings.css";
  import { onMount } from "svelte";
  import Chip from "@/lib/components/common/Chip.svelte";
  import Icon from "@/lib/components/common/Icon.svelte";
  import TabList, {
    type TabItem,
  } from "@/lib/components/common/TabList.svelte";
  import { getViewBackHost } from "@/lib/components/navigation/viewChrome.svelte";
  import SegmentedControl, {
    type SegmentedOption,
  } from "@/lib/components/forms/SegmentedControl.svelte";
  import PluginDetailView from "./PluginDetailView.svelte";
  import PluginInstallView, {
    type PluginInstallTarget,
  } from "./PluginInstallView.svelte";
  import PluginInstalledCard from "./PluginInstalledCard.svelte";
  import PluginStoreCard from "./PluginStoreCard.svelte";
  import type {
    AvailableUpdate,
    Installation,
    StorePlugin,
    StoreRepository,
  } from "@/lib/api/plugins";
  import type { PluginsRoute, PluginsSubTab } from "@/lib/navigation/router";
  import {
    capabilityLabel,
    emptyStorage,
    installationStatus,
    loadPluginsPage,
    loadStore,
    pluginsState,
    removeInstallation,
    renameInstallation,
    restartBackground,
    setEnabled,
  } from "@/lib/app/plugins/plugins.svelte";
  import { repositoriesState } from "@/lib/app/repositories/repositories.svelte";

  interface Props {
    online?: boolean;

    pluginsRoute?: PluginsRoute;
    onSelectPluginsRoute?: (
      route: PluginsRoute,
      options?: { replace?: boolean },
    ) => void;
    onManageRepositories?: () => void;
  }

  let {
    online = true,
    pluginsRoute,
    onSelectPluginsRoute,
    onManageRepositories,
  }: Props = $props();

  const backHost = getViewBackHost();
  const detailBackId = Symbol("plugins:detail-back");

  type SubTab = PluginsSubTab;
  type InstalledStatusFilter = "all" | "updates" | "on" | "off" | "failed";
  type StoreInstallFilter = "all" | "not-installed" | "installed" | "updates";

  const uid = $props.id();

  let localRoute = $state<PluginsRoute>({ tab: "installed" });
  const currentRoute = $derived<PluginsRoute>(pluginsRoute ?? localRoute);
  const activeTab = $derived<SubTab>(currentRoute.tab);
  const selectedId = $derived<string | null>(
    currentRoute.tab === "installed" ? (currentRoute.id ?? null) : null,
  );
  const detailSettingsOpen = $derived<boolean>(
    currentRoute.tab === "installed" ? Boolean(currentRoute.settings) : false,
  );
  const updatingInstallation = $derived<boolean>(
    currentRoute.tab === "installed" &&
      Boolean(currentRoute.id) &&
      Boolean(currentRoute.update),
  );
  const installRoute = $derived(
    currentRoute.tab === "store" ? (currentRoute.install ?? null) : null,
  );

  function navigatePlugins(
    route: PluginsRoute,
    options?: { replace?: boolean },
  ): void {
    if (onSelectPluginsRoute) {
      onSelectPluginsRoute(route, options);
    } else {
      localRoute = route;
    }
  }

  let tabList = $state<ReturnType<typeof TabList<SubTab>> | null>(null);
  let installView = $state<ReturnType<typeof PluginInstallView> | null>(null);
  let pluginsHeading = $state<HTMLHeadingElement | null>(null);
  let refreshBtn: HTMLButtonElement | null = null;
  let restoreFocusAfterRefreshHidden = false;
  let returnAfterInstall = $state<PluginsRoute | null>(null);

  let chosenVersion = $state<Record<string, string>>({});
  let installedQuery = $state("");
  let installedStatusFilter = $state<InstalledStatusFilter>("all");
  let installedCapability = $state<string>("all");
  let searchQuery = $state("");
  let storeInstallFilter = $state<StoreInstallFilter>("all");
  let selectedCapability = $state<string>("all");

  const timeFormatter = new Intl.DateTimeFormat(undefined, {
    timeStyle: "short",
  });

  const selectedInstallation = $derived(
    selectedId
      ? (pluginsState.installations.find((entry) => entry.id === selectedId) ??
          null)
      : null,
  );

  const updatesByInstallation = $derived.by(() => {
    const map = new Map<string, AvailableUpdate>();
    for (const update of pluginsState.updates)
      map.set(update.installation_id, update);
    return map;
  });

  const installTarget = $derived.by<PluginInstallTarget | null>(() => {
    if (installRoute && pluginsState.store) {
      const repo = pluginsState.store.find(
        (entry) => entry.id === installRoute.repositoryId,
      );
      const plugin = repo?.plugins.find(
        (entry) => entry.id === installRoute.pluginId,
      );
      const hasVersion = plugin?.versions.some(
        (ver) => ver.version === installRoute.version,
      );
      if (repo && plugin && hasVersion) {
        return {
          kind: "install",
          repositoryId: repo.id,
          plugin,
          version: installRoute.version,
        };
      }
      return null;
    }
    if (updatingInstallation && selectedInstallation) {
      const update = updatesByInstallation.get(selectedInstallation.id);
      if (update) {
        return { kind: "update", installation: selectedInstallation, update };
      }
    }
    return null;
  });
  $effect(() => {
    if (
      selectedId !== null &&
      !selectedInstallation &&
      pluginsState.loaded &&
      !pluginsState.loading
    ) {
      navigatePlugins({ tab: "installed" }, { replace: true });
    }
  });
  $effect(() => {
    if (
      updatingInstallation &&
      selectedInstallation &&
      pluginsState.store !== null &&
      !pluginsState.storeLoading &&
      !updatesByInstallation.has(selectedInstallation.id)
    ) {
      navigatePlugins(
        { tab: "installed", id: selectedInstallation.id },
        { replace: true },
      );
    }
  });
  $effect(() => {
    if (
      installRoute !== null &&
      !pluginsState.storeLoading &&
      (pluginsState.store !== null || Boolean(pluginsState.storeError)) &&
      !installTarget
    ) {
      navigatePlugins({ tab: "store" }, { replace: true });
    }
  });

  function returnBackLabel(): string {
    if (returnAfterInstall?.tab === "installed" && returnAfterInstall.id) {
      const targetId = returnAfterInstall.id;
      const match = pluginsState.installations.find(
        (entry) => entry.id === targetId,
      );
      return match ? `Back to ${match.name}` : "Back to plugin";
    }
    return "Back to store";
  }
  $effect(() => {
    if (!backHost || pluginsState.off) return;
    if (installRoute) {
      return backHost.register(detailBackId, {
        title: returnBackLabel(),
        action: () => {
          if (installView) void installView.requestClose();
          else leaveInstallView();
        },
      });
    }
    if (updatingInstallation && selectedInstallation) {
      const inst = selectedInstallation;
      return backHost.register(detailBackId, {
        title: `Back to ${inst.name}`,
        action: () => {
          if (installView) void installView.requestClose();
          else navigatePlugins({ tab: "installed", id: inst.id });
        },
      });
    }
    if (selectedId) {
      return backHost.register(detailBackId, {
        title: "Back to plugins",
        action: () => navigatePlugins({ tab: "installed" }),
      });
    }
  });
  const hasRepositories = $derived(
    repositoriesState.items.length > 0 || (pluginsState.store?.length ?? 0) > 0,
  );

  const refreshBusy = $derived(
    pluginsState.storeLoading || pluginsState.loading,
  );
  const refreshDisabled = $derived(refreshBusy || !online);
  $effect.pre(() => {
    if (
      !hasRepositories &&
      refreshBtn &&
      document.activeElement === refreshBtn
    ) {
      restoreFocusAfterRefreshHidden = true;
    }
  });

  $effect(() => {
    if (hasRepositories || !restoreFocusAfterRefreshHidden) return;
    restoreFocusAfterRefreshHidden = false;
    if (tabList) {
      tabList.focusTab(activeTab);
    } else {
      pluginsHeading?.focus();
    }
  });
  const storeUnloaded = $derived(
    pluginsState.store === null ||
      (pluginsState.store.length === 0 && repositoriesState.items.length > 0),
  );

  const repositoryErrorCount = $derived(
    repositoriesState.items.filter((entry) => Boolean(entry.last_error)).length,
  );

  const updateCheckedCleanly = $derived(
    !pluginsState.storeLoading &&
      pluginsState.lastCheckedAt !== null &&
      !pluginsState.storeError &&
      repositoriesState.items.length > 0 &&
      repositoryErrorCount === 0,
  );

  const checkedTimeLabel = $derived(
    pluginsState.lastCheckedAt !== null
      ? timeFormatter.format(pluginsState.lastCheckedAt)
      : "",
  );

  const hasBlockedUpdate = $derived(
    pluginsState.updates.some((u) => u.key_mismatch || u.host_unsupported),
  );
  const hasCautionUpdate = $derived(
    pluginsState.updates.some((u) => u.major_bump || u.host_changed),
  );
  const enabledCount = $derived(
    pluginsState.installations.filter(
      (entry) => installationStatus(entry).kind === "on",
    ).length,
  );
  const disabledCount = $derived(
    pluginsState.installations.filter(
      (entry) => installationStatus(entry).kind === "off",
    ).length,
  );
  const failedCount = $derived(
    pluginsState.installations.filter(
      (entry) => installationStatus(entry).kind === "failed",
    ).length,
  );

  function installationCapabilities(entry: Installation): string[] {
    if (entry.capabilities && entry.capabilities.length > 0)
      return entry.capabilities;
    if (
      entry.manifest.plugin.capabilities &&
      entry.manifest.plugin.capabilities.length > 0
    ) {
      return entry.manifest.plugin.capabilities;
    }
    const inferred: string[] = [];
    if (entry.functions.length > 0 || entry.triggers.length > 0) {
      inferred.push("automations");
    }
    if (entry.manifest.sandbox?.background) inferred.push("background");
    if (entry.triggers.length > 0) inferred.push("triggers");
    return inferred;
  }

  const installedCapabilities = $derived.by(() => {
    const caps = new Set<string>();
    for (const entry of pluginsState.installations) {
      for (const cap of installationCapabilities(entry)) caps.add(cap);
    }
    return [...caps].sort();
  });

  const hasActiveInstalledFilters = $derived(
    installedQuery.trim() !== "" ||
      installedStatusFilter !== "all" ||
      installedCapability !== "all",
  );

  const filteredInstallations = $derived.by(() => {
    const query = installedQuery.trim().toLowerCase();
    const statusFilter = installedStatusFilter;
    const cap = installedCapability;
    return pluginsState.installations.filter((entry) => {
      if (statusFilter === "updates" && !updatesByInstallation.has(entry.id))
        return false;
      if (statusFilter === "on" && installationStatus(entry).kind !== "on")
        return false;
      if (statusFilter === "off" && installationStatus(entry).kind !== "off")
        return false;
      if (
        statusFilter === "failed" &&
        installationStatus(entry).kind !== "failed"
      )
        return false;
      if (cap !== "all" && !installationCapabilities(entry).includes(cap))
        return false;
      if (!query) return true;
      return (
        entry.name.toLowerCase().includes(query) ||
        entry.plugin_name.toLowerCase().includes(query) ||
        entry.plugin_id.toLowerCase().includes(query) ||
        (entry.summary ?? "").toLowerCase().includes(query)
      );
    });
  });
  function pluginUpdatesFor(
    repositoryId: string,
    pluginId: string,
  ): AvailableUpdate[] {
    return pluginsState.updates.filter(
      (update) =>
        update.repository_id === repositoryId && update.plugin_id === pluginId,
    );
  }

  const totalStorePlugins = $derived.by(() => {
    if (!pluginsState.store) return 0;
    return pluginsState.store.reduce(
      (sum, index) => sum + index.plugins.length,
      0,
    );
  });

  const installedStoreCount = $derived.by(() => {
    if (!pluginsState.store) return 0;
    return pluginsState.store.reduce(
      (sum, index) =>
        sum +
        index.plugins.filter((plugin) => plugin.installed.length > 0).length,
      0,
    );
  });

  const notInstalledStoreCount = $derived(
    totalStorePlugins - installedStoreCount,
  );

  const storeUpdatePluginCount = $derived.by(() => {
    if (!pluginsState.store) return 0;
    return pluginsState.store.reduce(
      (sum, index) =>
        sum +
        index.plugins.filter(
          (plugin) => pluginUpdatesFor(index.id, plugin.id).length > 0,
        ).length,
      0,
    );
  });

  const allCapabilities = $derived.by(() => {
    const caps = new Set<string>();
    for (const index of pluginsState.store ?? []) {
      for (const plugin of index.plugins) {
        const list =
          plugin.capabilities && plugin.capabilities.length > 0
            ? plugin.capabilities
            : ["automations"];
        for (const cap of list) caps.add(cap);
      }
    }
    return [...caps].sort();
  });

  const hasActiveStoreFilters = $derived(
    searchQuery.trim() !== "" ||
      storeInstallFilter !== "all" ||
      selectedCapability !== "all",
  );

  const filteredStore = $derived.by(() => {
    const query = searchQuery.trim().toLowerCase();
    const installFilter = storeInstallFilter;
    const cap = selectedCapability;
    return (pluginsState.store ?? []).map((index) => {
      if (index.error) return index;
      const plugins = index.plugins.filter((plugin) => {
        if (installFilter === "not-installed" && plugin.installed.length > 0)
          return false;
        if (installFilter === "installed" && plugin.installed.length === 0)
          return false;
        if (
          installFilter === "updates" &&
          pluginUpdatesFor(index.id, plugin.id).length === 0
        ) {
          return false;
        }
        const pluginCaps =
          plugin.capabilities && plugin.capabilities.length > 0
            ? plugin.capabilities
            : ["automations"];
        if (cap !== "all" && !pluginCaps.includes(cap)) return false;
        if (!query) return true;
        return (
          plugin.name.toLowerCase().includes(query) ||
          plugin.id.toLowerCase().includes(query) ||
          (plugin.summary ?? "").toLowerCase().includes(query) ||
          (plugin.publisher ?? "").toLowerCase().includes(query)
        );
      });
      return { ...index, plugins };
    });
  });

  const visibleStoreRepositories = $derived(
    hasActiveStoreFilters
      ? filteredStore.filter(
          (repo) => Boolean(repo.error) || repo.plugins.length > 0,
        )
      : filteredStore,
  );

  const filteredPluginCount = $derived(
    filteredStore.reduce((sum, index) => sum + index.plugins.length, 0),
  );

  const installedStatusOptions = $derived.by<
    SegmentedOption<InstalledStatusFilter>[]
  >(() => {
    const opts: SegmentedOption<InstalledStatusFilter>[] = [
      { value: "all", label: "All", count: pluginsState.installations.length },
      {
        value: "updates",
        label: "Updates available",
        count: pluginsState.updates.length,
        icon: pluginsState.updates.length > 0 ? "arrow-up-circle" : undefined,
        accent: pluginsState.updates.length > 0,
      },
      { value: "on", label: "On", count: enabledCount },
      { value: "off", label: "Off", count: disabledCount },
    ];
    if (failedCount > 0) {
      opts.push({ value: "failed", label: "Failed", count: failedCount });
    }
    return opts;
  });

  const installedCapabilityOptions = $derived<
    readonly SegmentedOption<string>[]
  >([
    { value: "all", label: "All capabilities" },
    ...installedCapabilities.map((cap) => ({
      value: cap,
      label: capabilityLabel(cap),
    })),
  ]);

  const storeInstallOptions = $derived<
    readonly SegmentedOption<StoreInstallFilter>[]
  >([
    { value: "all", label: "All", count: totalStorePlugins },
    {
      value: "not-installed",
      label: "Not installed",
      count: notInstalledStoreCount,
    },
    { value: "installed", label: "Installed", count: installedStoreCount },
    {
      value: "updates",
      label: "Updates available",
      count: storeUpdatePluginCount,
      icon: storeUpdatePluginCount > 0 ? "arrow-up-circle" : undefined,
      accent: storeUpdatePluginCount > 0,
    },
  ]);

  const storeCapabilityOptions = $derived<readonly SegmentedOption<string>[]>([
    { value: "all", label: "All capabilities" },
    ...allCapabilities.map((cap) => ({
      value: cap,
      label: capabilityLabel(cap),
    })),
  ]);

  const pluginTabs = $derived.by<readonly TabItem<SubTab>[]>(() => [
    {
      value: "installed",
      label: "Installed",
      id: `${uid}-tab-installed`,
      count: pluginsState.installations.length,
      chips:
        pluginsState.updates.length > 0
          ? [
              {
                label: `${pluginsState.updates.length} ${pluginsState.updates.length === 1 ? "update" : "updates"}`,
                tone: "accent",
                icon: "arrow-up-circle",
                tabular: true,
              },
            ]
          : undefined,
    },
    {
      value: "store",
      label: "Store",
      id: `${uid}-tab-store`,
      count: totalStorePlugins,
    },
  ]);

  const selectedStoreEntry = $derived.by(() => {
    const inst = selectedInstallation;
    if (!inst || !pluginsState.store) return null;
    for (const repo of pluginsState.store) {
      const match = repo.plugins.find(
        (plugin) => plugin.id === inst.plugin_id,
      );
      const latest = match?.versions.at(-1)?.version;
      if (match && latest) {
        return { repositoryId: repo.id, plugin: match, version: latest };
      }
    }
    return null;
  });
  onMount(() => {
    if (
      online &&
      !pluginsState.off &&
      !pluginsState.storeLoading &&
      !pluginsState.store
    ) {
      void loadStore();
    }
  });

  let wasOffline = false;
  $effect(() => {
    if (!online) {
      wasOffline = true;
      return;
    }
    if (wasOffline) {
      wasOffline = false;
      if (!pluginsState.off && !pluginsState.loaded && !pluginsState.loading) {
        void loadPluginsPage();
      } else if (
        !pluginsState.off &&
        storeUnloaded &&
        !pluginsState.storeLoading
      ) {
        void loadStore();
      }
    }
  });

  function registerRefreshButton(node: HTMLButtonElement): () => void {
    refreshBtn = node;
    return () => {
      if (refreshBtn === node) refreshBtn = null;
    };
  }

  function handleRefresh(): void {
    if (refreshDisabled) return;
    void loadPluginsPage();
  }

  function versionKey(repo: StoreRepository, plugin: StorePlugin): string {
    return `${repo.id}/${plugin.id}`;
  }

  function versionOf(repo: StoreRepository, plugin: StorePlugin): string {
    return (
      chosenVersion[versionKey(repo, plugin)] ??
      plugin.versions.at(-1)?.version ??
      ""
    );
  }

  function selectTab(tab: SubTab, focus = false): void {
    navigatePlugins({ tab });
    if (focus) tabList?.focusTab(tab);
  }

  function openInstallationDetail(id: string, settings = false): void {
    navigatePlugins(
      settings
        ? { tab: "installed", id, settings: true }
        : { tab: "installed", id },
    );
  }

  function showUpdatesOnly(): void {
    installedQuery = "";
    installedCapability = "all";
    installedStatusFilter = "updates";
    selectTab("installed", true);
  }

  function resetInstalledFilters(): void {
    installedQuery = "";
    installedStatusFilter = "all";
    installedCapability = "all";
  }

  function resetStoreFilters(): void {
    searchQuery = "";
    storeInstallFilter = "all";
    selectedCapability = "all";
  }

  function manageFromStore(plugin: StorePlugin): void {
    const matches = pluginsState.installations.filter(
      (entry) => entry.plugin_id === plugin.id,
    );
    if (matches.length === 1) {
      openInstallationDetail(matches[0].id);
      return;
    }
    installedQuery = plugin.name;
    installedStatusFilter = "all";
    installedCapability = "all";
    selectTab("installed", true);
  }

  function openInstall(
    repositoryId: string,
    plugin: StorePlugin,
    version: string,
    returnTo: PluginsRoute = { tab: "store" },
  ): void {
    returnAfterInstall = returnTo;
    navigatePlugins({
      tab: "store",
      install: { repositoryId, pluginId: plugin.id, version },
    });
  }

  function openUpdateByInfo(update: AvailableUpdate): void {
    const installation = pluginsState.installations.find(
      (entry) => entry.id === update.installation_id,
    );
    if (installation) {
      openUpdate(installation);
    }
  }

  function handleBeforeMatch(tab: SubTab): void {
    navigatePlugins({ tab }, { replace: true });
  }

  async function toggle(
    installation: Installation,
    input: HTMLInputElement,
  ): Promise<void> {
    await setEnabled(installation, input.checked);
    const current = pluginsState.installations.find(
      (entry) => entry.id === installation.id,
    );
    input.checked = current?.enabled ?? installation.enabled;
  }

  function openUpdate(installation: Installation): void {
    navigatePlugins({ tab: "installed", id: installation.id, update: true });
  }

  function leaveInstallView(): void {
    if (updatingInstallation && selectedId) {
      navigatePlugins({ tab: "installed", id: selectedId });
      return;
    }
    const target = returnAfterInstall ?? { tab: "store" };
    returnAfterInstall = null;
    navigatePlugins(target);
  }

  function done(installation: Installation, kind: "install" | "update"): void {
    pluginsState.notice =
      kind === "install"
        ? installation.enabled
          ? `Installed ${installation.name}.`
          : `Installed ${installation.name}; it is off.`
        : `Updated ${installation.name} to v${installation.version}.`;
    returnAfterInstall = null;
    navigatePlugins({ tab: "installed", id: installation.id });
  }
</script>

{#if pluginsState.off}
  <section class="card settings-card">
    <h3>Plugins</h3>
    <p class="muted small">
      Plugins are turned off on this server. An administrator of the server
      turns them on with
      <code>PLANRS_PLUGINS=on</code>.
    </p>
  </section>
{:else}
  <div class="plugins-shell">
    <header class="plugins-toolbar">
      <div class="plugins-toolbar-copy">
        <h3 bind:this={pluginsHeading} tabindex="-1">Plugins</h3>
        <p class="muted small">
          Install and manage signed WebAssembly plugins from repositories.
        </p>
      </div>
      <div class="plugins-toolbar-actions">
        {#if onManageRepositories}
          <button
            type="button"
            class="secondary small"
            onclick={onManageRepositories}
          >
            Manage repositories
          </button>
        {/if}
        {#if hasRepositories}
          <button
            {@attach registerRefreshButton}
            type="button"
            class="secondary small refresh-btn"
            aria-disabled={refreshDisabled ? "true" : undefined}
            aria-busy={refreshBusy ? "true" : undefined}
            onclick={handleRefresh}
          >
            <Icon name="refresh" size={14} />
            <span>
              {refreshBusy ? "Checking repositories and updates" : "Refresh"}
            </span>
          </button>
        {/if}
      </div>
    </header>

    {#if pluginsState.error && (online || pluginsState.loaded || pluginsState.installations.length > 0)}
      <p class="error small" role="alert">{pluginsState.error}</p>
    {/if}
    <p class="muted small plugins-notice" role="status">
      {pluginsState.notice}
    </p>

    {#if installTarget}
      {@const installKey =
        installTarget.kind === "install"
          ? `install:${installTarget.repositoryId}:${installTarget.plugin.id}:${installTarget.version}`
          : `update:${installTarget.installation.id}:${installTarget.update.latest_version}`}
      {#key installKey}
        <PluginInstallView
          bind:this={installView}
          target={installTarget}
          {online}
          secretKey={pluginsState.secretKey}
          showBackButton={!backHost}
          backLabel={installTarget.kind === "update"
            ? `Back to ${installTarget.installation.name}`
            : returnBackLabel()}
          onSelectVersion={installTarget.kind === "install"
            ? (nextVersion) =>
                navigatePlugins(
                  {
                    tab: "store",
                    install: {
                      repositoryId: installTarget.repositoryId,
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
      {@const detailUpdate =
        updatesByInstallation.get(selectedInstallation.id) ?? null}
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
        onBack={() => navigatePlugins({ tab: "installed" })}
        onRename={(nextName) =>
          renameInstallation(selectedInstallation.id, nextName)}
        onToggle={(input) => void toggle(selectedInstallation, input)}
        onToggleSettings={(open) =>
          openInstallationDetail(selectedInstallation.id, open)}
        onSavedSettings={(updated) => {
          pluginsState.notice = `Saved ${updated.name}'s settings.`;
        }}
        onReviewUpdate={() => {
          if (detailUpdate) openUpdate(selectedInstallation);
        }}
        onRestartBackground={() => void restartBackground(selectedInstallation)}
        onEmptyStorage={() => emptyStorage(selectedInstallation)}
        onRemove={() => removeInstallation(selectedInstallation)}
        onInstallAnother={() => {
          if (selectedStoreEntry) {
            openInstall(
              selectedStoreEntry.repositoryId,
              selectedStoreEntry.plugin,
              selectedStoreEntry.version,
              { tab: "installed", id: selectedInstallation.id },
            );
          }
        }}
      />
    {:else if selectedId && (pluginsState.loading || !pluginsState.loaded)}
      <p class="muted small" role="status">Loading plugin</p>
    {:else}
            {#if pluginsState.updates.length > 0}
        <section
          class="updates-summary-banner"
          aria-label="Available plugin updates"
          data-risk={hasBlockedUpdate
            ? "blocked"
            : hasCautionUpdate
              ? "caution"
              : "normal"}
        >
          <div class="updates-summary-head">
            <div class="updates-summary-copy">
              <Icon
                name={hasBlockedUpdate || hasCautionUpdate
                  ? "alert-triangle"
                  : "arrow-up-circle"}
                size={16}
              />
              <span>
                <strong>
                  {pluginsState.updates.length}
                  {pluginsState.updates.length === 1
                    ? "plugin update"
                    : "plugin updates"} available
                </strong>
                {#if hasBlockedUpdate}
                  <span class="small">
                    — includes a blocked key mismatch or host incompatibility
                  </span>
                {:else if hasCautionUpdate}
                  <span class="small">
                    — includes major or host API changes to review
                  </span>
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
                <button
                  type="button"
                  class="secondary small"
                  onclick={showUpdatesOnly}
                >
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
                    Review{" "}<span class="visually-hidden">
                      {update.name}
                    </span>
                  </button>
                {/if}
              </li>
            {/each}
          </ul>
        </section>
      {:else if pluginsState.storeLoading && hasRepositories}
        <div class="update-status-strip" data-state="checking">
          <Icon name="refresh" size={14} />
          <span class="small">Checking repositories for plugin updates</span>
        </div>
      {:else if pluginsState.installations.length > 0 && repositoriesState.items.length === 0 && pluginsState.lastCheckedAt !== null}
        <div class="update-status-strip" data-state="no-sources">
          <Icon name="alert-circle" size={14} />
          <span class="small">
            Add a repository in Settings to check installed plugins for updates.
          </span>
          {#if onManageRepositories}
            <button
              type="button"
              class="secondary small"
              onclick={onManageRepositories}
            >
              Manage repositories
            </button>
          {/if}
        </div>
      {:else if pluginsState.installations.length > 0 && pluginsState.lastCheckedAt !== null && (repositoryErrorCount > 0 || pluginsState.storeError)}
        <div class="update-status-strip" data-state="partial">
          <Icon name="alert-triangle" size={14} />
          <span class="small">
            No updates found in reachable repositories, but some repositories
            failed to load.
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

            <div class="plugin-panels">
        <div
          role="tabpanel"
          aria-labelledby={`${uid}-tab-installed`}
          hidden={activeTab !== "installed" ? "until-found" : undefined}
          onbeforematch={() => handleBeforeMatch("installed")}
        >
          <div class="plugin-panel-body">
            {#if (pluginsState.loading || (!pluginsState.loaded && online && !pluginsState.error && pluginsState.storeLoading)) && pluginsState.installations.length === 0}
              <p class="muted small">Loading installed plugins</p>
            {:else if !pluginsState.loaded && pluginsState.installations.length === 0 && (!online || pluginsState.error)}
              <div class="card settings-card empty-state-card">
                <div class="empty-state-icon">
                  <Icon name="plugin" size={28} />
                </div>
                <h4>
                  {!online
                    ? "Plugins need a connection"
                    : "Could not load plugins"}
                </h4>
                <p class="muted small">
                  {!online
                    ? "Reconnect to the server to view installed plugins and browse the store."
                    : "Check your connection to the server and try again."}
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
                  {#if hasRepositories}
                    Browse the store to install a signed plugin.
                  {:else}
                    Add a repository URL in Settings to browse and install
                    signed plugins.
                  {/if}
                </p>
                <div class="empty-state-actions">
                  {#if hasRepositories}
                    <button
                      type="button"
                      class="small"
                      onclick={() => selectTab("store", true)}
                    >
                      Browse store
                    </button>
                  {:else if onManageRepositories}
                    <button
                      type="button"
                      class="small"
                      onclick={onManageRepositories}
                    >
                      Manage repositories
                    </button>
                  {/if}
                </div>
              </div>
            {:else}
                            <search class="filter-bar" aria-label="Filter installed plugins">
                <div class="search-input-wrap">
                  <Icon name="search" size={15} />
                  <label
                    for={`${uid}-installed-search`}
                    class="visually-hidden"
                  >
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
                    {#if installedStatusFilter === "updates" && installedQuery.trim() === "" && installedCapability === "all"}
                      All installed plugins are up to date.
                    {:else}
                      No installed plugins match the current filters.
                    {/if}
                  </p>
                  {#if hasActiveInstalledFilters}
                    <button
                      type="button"
                      class="secondary small"
                      onclick={resetInstalledFilters}
                    >
                      Reset filters
                    </button>
                  {/if}
                </div>
              {:else}
                <ul class="installed-list" aria-label="Installed plugins">
                  {#each filteredInstallations as installation (installation.id)}
                    {@const update =
                      updatesByInstallation.get(installation.id) ?? null}
                    <PluginInstalledCard
                      {installation}
                      {update}
                      updateChecked={updateCheckedCleanly}
                      busy={pluginsState.busy === installation.id}
                      {online}
                      onOpenDetail={() =>
                        openInstallationDetail(installation.id)}
                      onToggle={(input) => void toggle(installation, input)}
                      onReviewUpdate={() => {
                        if (update) openUpdate(installation);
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
          hidden={activeTab !== "store" ? "until-found" : undefined}
          onbeforematch={() => handleBeforeMatch("store")}
        >
          <div class="plugin-panel-body">
            {#if pluginsState.storeError && (online || !storeUnloaded)}
              <p class="error small" role="alert">{pluginsState.storeError}</p>
            {/if}

            {#if pluginsState.storeLoading && storeUnloaded}
              <p class="muted small" role="status">
                Loading plugin repositories
              </p>
            {:else if storeUnloaded && (!online || pluginsState.storeError)}
              <div class="card settings-card empty-state-card">
                <div class="empty-state-icon">
                  <Icon name="plugin" size={28} />
                </div>
                <h4>
                  {!online
                    ? "Plugin store needs a connection"
                    : "Could not load the plugin store"}
                </h4>
                <p class="muted small">
                  {!online
                    ? "Reconnect to the server to browse repositories and check for updates."
                    : "Check your connection to the server and try again."}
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
                <h4>No repositories configured</h4>
                <p class="muted small">
                  Add a repository URL in Settings to browse plugins. Each
                  plugin is verified using its own developer signing key.
                </p>
                {#if onManageRepositories}
                  <div class="empty-state-actions">
                    <button
                      type="button"
                      class="small"
                      onclick={onManageRepositories}
                    >
                      Manage repositories
                    </button>
                  </div>
                {/if}
              </div>
            {:else}
              <search class="filter-bar" aria-label="Filter store plugins">
                <div class="search-input-wrap">
                  <Icon name="search" size={15} />
                  <label for={`${uid}-store-search`} class="visually-hidden">
                    Search plugins
                  </label>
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
                    {#if storeInstallFilter === "not-installed" && searchQuery.trim() === "" && selectedCapability === "all"}
                      All plugins in your repositories are already installed.
                    {:else if storeInstallFilter === "installed" && searchQuery.trim() === "" && selectedCapability === "all"}
                      None of the plugins in your repositories are installed
                      yet.
                    {:else if storeInstallFilter === "updates" && searchQuery.trim() === "" && selectedCapability === "all"}
                      No store plugins have updates available.
                    {:else if searchQuery.trim() !== ""}
                      No plugins match “{searchQuery.trim()}”.
                    {:else}
                      No plugins match the current filters.
                    {/if}
                  </p>
                  <button
                    type="button"
                    class="secondary small"
                    onclick={resetStoreFilters}
                  >
                    Reset filters
                  </button>
                </div>
              {/if}

              {#each visibleStoreRepositories as repo (repo.id)}
                <section
                  class="store-index-section"
                  aria-label={repo.name || repo.url}
                >
                  <header class="store-index-head">
                    <div>
                      <h4>{repo.name || repo.url}</h4>
                      {#if repo.description}
                        <p class="muted small">{repo.description}</p>
                      {/if}
                    </div>
                    <span class="muted small store-index-url">{repo.url}</span>
                  </header>

                  {#if repo.error}
                    <p class="error small store-index-error" role="alert">
                      {repo.error}
                    </p>
                  {:else if repo.plugins.length === 0 && !hasActiveStoreFilters}
                    <p class="settings-empty">
                      This repository lists no plugins.
                    </p>
                  {:else if repo.plugins.length > 0}
                    <ul class="store-grid">
                      {#each repo.plugins as plugin (plugin.id)}
                        {@const key = versionKey(repo, plugin)}
                        {@const pluginUpdates = pluginUpdatesFor(
                          repo.id,
                          plugin.id,
                        )}
                        <PluginStoreCard
                          {plugin}
                          selectedVersion={versionOf(repo, plugin)}
                          updates={pluginUpdates}
                          updateChecked={updateCheckedCleanly}
                          {online}
                          onSelectVersion={(ver) => (chosenVersion[key] = ver)}
                          onInstall={() =>
                            openInstall(
                              repo.id,
                              plugin,
                              versionOf(repo, plugin),
                            )}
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

  .plugins-toolbar-copy h3:focus,
  .plugins-toolbar-copy h3:focus-visible {
    outline: none;
  }

  .plugins-toolbar-copy p {
    margin: 0.2rem 0 0;
  }

  .plugins-toolbar-actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.5rem;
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

  .update-status-strip[data-state="partial"] {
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

  .updates-summary-banner[data-risk="caution"] {
    border-color: color-mix(in oklab, var(--warn) 50%, var(--border));
    background: var(--warn-bg);
  }

  .updates-summary-banner[data-risk="blocked"] {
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
    border-block-start: 1px solid
      color-mix(in oklab, var(--border) 75%, transparent);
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

  .plugin-panels {
    display: block;
  }

  .plugin-panels > [role="tabpanel"] {
    min-inline-size: 0;
  }

  .plugin-panels > [role="tabpanel"][hidden="until-found"] {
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

  .search-input-wrap input[type="search"] {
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

  .search-input-wrap input[type="search"]:focus {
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

  @media (prefers-reduced-motion: reduce) {
    .search-input-wrap {
      transition: none;
    }
  }
</style>
