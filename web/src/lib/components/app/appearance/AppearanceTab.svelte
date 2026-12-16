<script lang="ts">
  import "@/styles/appearance.css";
  import { onDestroy } from "svelte";
  import Chip from "@/lib/components/common/Chip.svelte";
  import Icon from "@/lib/components/common/Icon.svelte";
  import TabList, {
    type TabItem,
  } from "@/lib/components/common/TabList.svelte";
  import { getViewBackHost } from "@/lib/components/navigation/viewChrome.svelte";
  import SegmentedControl, {
    type SegmentedOption,
  } from "@/lib/components/forms/SegmentedControl.svelte";
  import Select, {
    type SelectOption,
  } from "@/lib/components/forms/Select.svelte";
  import ThemeCustomizerView from "./ThemeCustomizerView.svelte";
  import ThemeDetailView from "./ThemeDetailView.svelte";
  import ThemeInstallView, {
    type ThemeInstallTarget,
  } from "./ThemeInstallView.svelte";
  import ThemeOptionsForm from "./ThemeOptionsForm.svelte";
  import ThemePreviewCard from "./ThemePreviewCard.svelte";
  import {
    clearThemePreview,
    resetThemeOptions,
    selectTheme,
    setThemeOption,
    setThemePreference,
    setThemePreview,
    themeState,
  } from "@/lib/app/core/theme.svelte";
  import {
    addThemeIndex,
    importThemeManifest,
    loadThemeStore,
    removeThemeIndex,
    themesAdminState,
    updateThemeInstallation,
  } from "@/lib/app/themes/themes.svelte";
  import { resolveDefaultPreview } from "@/lib/models/theme/builtins";
  import {
    type AvailableThemeUpdate,
    extractThemePreview,
    parseThemeManifestJson,
    type ThemeOptionValues,
    type ThemeSchemes,
  } from "@/lib/models/theme/schema";
  import type {
    AppearanceRoute,
    AppearanceSubTab,
  } from "@/lib/navigation/router";
  import type { ThemePreference } from "@/lib/storage/jsonCache";

  interface Props {
    isAdmin?: boolean;
    online?: boolean;
    appearanceRoute?: AppearanceRoute;
    onSelectAppearanceRoute?: (
      route: AppearanceRoute,
      options?: { replace?: boolean },
    ) => void;
  }

  let {
    isAdmin = false,
    online = true,
    appearanceRoute,
    onSelectAppearanceRoute,
  }: Props = $props();

  const uid = $props.id();
  const backHost = getViewBackHost();
  const detailBackId = Symbol("appearance:detail-back");

  let localRoute = $state<AppearanceRoute>({ tab: "themes" });
  const currentRoute = $derived<AppearanceRoute>(appearanceRoute ?? localRoute);
  const activeTab = $derived<AppearanceSubTab>(currentRoute.tab);

  const selectedId = $derived<string | null>(
    currentRoute.tab === "themes" ? (currentRoute.id ?? null) : null,
  );
  const updatingTheme = $derived<boolean>(
    currentRoute.tab === "themes" &&
      Boolean(currentRoute.id) &&
      Boolean(currentRoute.update),
  );
  const installRoute = $derived(
    currentRoute.tab === "store" ? (currentRoute.install ?? null) : null,
  );

  function navigate(
    route: AppearanceRoute,
    options?: { replace?: boolean },
  ): void {
    clearThemePreview();
    if (onSelectAppearanceRoute) {
      onSelectAppearanceRoute(route, options);
    } else {
      localRoute = route;
    }
  }
  let storeQuery = $state("");
  let schemeFilter = $state<"all" | ThemeSchemes>("all");
  let indexUrl = $state("");
  let indexError = $state("");
  let importError = $state("");
  let adminImportInput = $state<HTMLInputElement | null>(null);
  let chosenVersion = $state<Record<string, string>>({});
  let previewingCardId = $state<string | null>(null);

  function toggleCardPreview(
    cardId: string,
    manifest: Parameters<typeof setThemePreview>[0],
    options: Parameters<typeof setThemePreview>[1] = {},
  ): void {
    if (previewingCardId === cardId && themeState.previewing) {
      previewingCardId = null;
      clearThemePreview();
    } else {
      previewingCardId = cardId;
      setThemePreview(manifest, options);
    }
  }

  function stopPreview(): void {
    previewingCardId = null;
    clearThemePreview();
  }

  const updatesByInstallation = $derived.by(() => {
    const map = new Map<string, AvailableThemeUpdate>();
    for (const u of themesAdminState.updates) map.set(u.installation_id, u);
    return map;
  });

  const selectedInstallation = $derived(
    selectedId
      ? (themesAdminState.installations.find((e) => e.id === selectedId) ??
          null)
      : null,
  );

  const installTarget = $derived.by<ThemeInstallTarget | null>(() => {
    if (installRoute && themesAdminState.store) {
      const idx = themesAdminState.store.find(
        (entry) => entry.id === installRoute.indexId,
      );
      const theme = idx?.themes.find((t) => t.id === installRoute.themeId);
      const hasVer = theme?.versions.some(
        (v) => v.version === installRoute.version,
      );
      if (idx && theme && hasVer) {
        return {
          kind: "install",
          indexId: idx.id,
          theme,
          version: installRoute.version,
        };
      }
      return null;
    }
    if (updatingTheme && selectedInstallation) {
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
      themesAdminState.loaded &&
      !themesAdminState.loading
    ) {
      navigate({ tab: "themes" }, { replace: true });
    }
  });

  $effect(() => {
    if (
      installRoute !== null &&
      !themesAdminState.storeLoading &&
      (themesAdminState.store !== null ||
        Boolean(themesAdminState.storeError)) &&
      !installTarget
    ) {
      navigate({ tab: "store" }, { replace: true });
    }
  });

  $effect(() => {
    if (
      updatingTheme &&
      selectedInstallation &&
      !themesAdminState.storeLoading &&
      (themesAdminState.store !== null ||
        Boolean(themesAdminState.storeError)) &&
      !updatesByInstallation.has(selectedInstallation.id)
    ) {
      navigate(
        { tab: "themes", id: selectedInstallation.id },
        { replace: true },
      );
    }
  });
  $effect(() => {
    if (!backHost) return;
    if (installTarget) {
      return backHost.register(detailBackId, {
        title:
          installTarget.kind === "install"
            ? "Back to Theme Store"
            : "Back to theme details",
        action: () =>
          navigate(
            installTarget.kind === "install"
              ? { tab: "store" }
              : { tab: "themes", id: installTarget.installation.id },
          ),
      });
    }
    if (isAdmin && selectedInstallation) {
      return backHost.register(detailBackId, {
        title: "Back to Themes",
        action: () => navigate({ tab: "themes" }),
      });
    }
  });

  const subTabs = $derived.by<readonly TabItem<AppearanceSubTab>[]>(() => {
    const items: TabItem<AppearanceSubTab>[] = [
      { value: "themes", label: "Themes", id: `${uid}-sub-themes` },
      { value: "customize", label: "Customize", id: `${uid}-sub-customize` },
    ];
    if (isAdmin) {
      items.push(
        {
          value: "store",
          label: "Store",
          count:
            themesAdminState.updates.length > 0
              ? themesAdminState.updates.length
              : undefined,
          id: `${uid}-sub-store`,
        },
        { value: "sources", label: "Sources", id: `${uid}-sub-sources` },
      );
    }
    return items;
  });

  const colorModeOptions = $derived<
    readonly SegmentedOption<ThemePreference>[]
  >([
    { value: "system", label: `System (${themeState.systemTheme})` },
    { value: "light", label: "Light" },
    { value: "dark", label: "Dark" },
  ]);

  const schemeFilterOptions: readonly SegmentedOption<"all" | ThemeSchemes>[] =
    [
      { value: "all", label: "All" },
      { value: "both", label: "Light & Dark" },
      { value: "light", label: "Light only" },
      { value: "dark", label: "Dark only" },
    ];

  const activeThemeOptions = $derived(
    themeState.persistedActiveManifest?.options ?? [],
  );
  const defaultActive = $derived(
    themeState.appearance.theme_selection === "default",
  );
  let previewDefaultOptions = $state<ThemeOptionValues | null>(null);
  const defaultEffectiveOptions = $derived(
    previewDefaultOptions ?? themeState.appearance.theme_options.default ?? {},
  );
  const defaultPreview = $derived(
    resolveDefaultPreview(defaultEffectiveOptions),
  );
  const defaultFloating = $derived(
    defaultEffectiveOptions.layout === "floating",
  );

  const disabledInstallations = $derived(
    isAdmin ? themesAdminState.installations.filter((i) => !i.enabled) : [],
  );

  const filteredStoreIndexes = $derived.by(() => {
    const q = storeQuery.trim().toLowerCase();
    return (themesAdminState.store ?? []).map((idx) => ({
      ...idx,
      themes: idx.themes.filter((theme) => {
        if (schemeFilter !== "all" && theme.schemes !== schemeFilter) {
          return false;
        }
        if (!q) return true;
        return (
          theme.name.toLowerCase().includes(q) ||
          theme.summary.toLowerCase().includes(q) ||
          theme.publisher.toLowerCase().includes(q) ||
          theme.tags.some((t) => t.toLowerCase().includes(q))
        );
      }),
    }));
  });

  async function handleAddIndex(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    if (!indexUrl.trim()) {
      indexError = "Enter a theme store index URL.";
      return;
    }
    indexError = "";
    const err = await addThemeIndex(indexUrl);
    if (err) {
      indexError = err;
    } else {
      indexUrl = "";
    }
  }

  async function handleAdminImportFile(event: Event): Promise<void> {
    const input = event.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    input.value = "";
    if (!file) return;
    importError = "";
    const text = await file.text();
    const parsed = parseThemeManifestJson(text);
    if (!parsed.manifest || parsed.problems.length > 0) {
      importError =
        parsed.problems.map((p) => `${p.field}: ${p.message}`).join(" ") ||
        "Invalid theme file.";
      return;
    }
    const res = await importThemeManifest(parsed.manifest);
    if (!res.ok) {
      importError = res.message;
    }
  }

  onDestroy(() => {
    clearThemePreview();
  });
</script>

{#if installTarget}
  <ThemeInstallView
    target={installTarget}
    {online}
    oncancel={() =>
      navigate(
        installTarget.kind === "install"
          ? { tab: "store" }
          : { tab: "themes", id: installTarget.installation.id },
      )}
    ondone={(installed) => navigate({ tab: "themes", id: installed.id })}
  />
{:else if selectedInstallation && isAdmin}
  <ThemeDetailView
    installation={selectedInstallation}
    update={updatesByInstallation.get(selectedInstallation.id) ?? null}
    {online}
    onReviewUpdate={() =>
      navigate({ tab: "themes", id: selectedInstallation.id, update: true })}
    onRemoved={() => navigate({ tab: "themes" })}
  />
{:else}
  <div class="appearance-stack">
    <div class="appearance-subnav">
      <TabList
        value={activeTab}
        items={subTabs}
        ariaLabel="Appearance sections"
        onchange={(next) => navigate({ tab: next })}
      />
      {#if isAdmin && activeTab === "store" && themesAdminState.indexes.length > 0}
        <button
          type="button"
          class="secondary small button-with-icon"
          disabled={!online || themesAdminState.storeLoading}
          onclick={() => void loadThemeStore()}
        >
          <Icon name="refresh" size={13} />
          {themesAdminState.storeLoading ? "Refreshing…" : "Refresh"}
        </button>
      {/if}
    </div>

    {#if themeState.previewBanner}
      <div class="card appearance-preview-banner" role="status">
        <span class="small">Live preview is active (unsaved).</span>
        <button type="button" class="secondary small" onclick={stopPreview}>
          Stop preview
        </button>
      </div>
    {/if}

    {#if themeState.error}
      <p class="error small" role="alert">{themeState.error}</p>
    {/if}
    {#if themesAdminState.error}
      <p class="error small" role="alert">{themesAdminState.error}</p>
    {/if}
    {#if themesAdminState.notice}
      <p class="appearance-notice small" role="status">
        {themesAdminState.notice}
      </p>
    {/if}
    {#if importError}
      <p class="error small" role="alert">{importError}</p>
    {/if}

    {#if activeTab === "themes"}
      <div
        class="appearance-stack"
        role="tabpanel"
        aria-labelledby={`${uid}-sub-themes`}
      >
        <section class="card settings-card">
          <div class="settings-card-head">
            <div>
              <h3>Color mode</h3>
              <p class="muted small">
                {#if themeState.schemeLocked}
                  The active theme locks this view to {themeState.schemeLocked}
                  mode; your preference ({themeState.preference}) stays saved.
                {:else}
                  Follow your system setting or pin Light or Dark on this
                  device.
                {/if}
              </p>
            </div>
            <SegmentedControl
              value={themeState.preference}
              options={colorModeOptions}
              ariaLabel="Color mode"
              onchange={setThemePreference}
            />
          </div>
        </section>

        <section class="card settings-card">
          <div class="settings-card-head">
            <div>
              <h3>Themes</h3>
              <p class="muted small">
                Pick a look for your account — synced across your devices.
              </p>
            </div>
            {#if isAdmin}
              <div class="appearance-actions">
                <input
                  bind:this={adminImportInput}
                  type="file"
                  accept=".json,.planrstheme.json,application/json"
                  hidden
                  onchange={(e) => void handleAdminImportFile(e)}
                />
                <button
                  type="button"
                  class="secondary small"
                  disabled={!online}
                  onclick={() => adminImportInput?.click()}
                >
                  Import theme JSON
                </button>
              </div>
            {/if}
          </div>

          <div class="theme-gallery-grid">
                        <article class="theme-card" class:active={defaultActive}>
              <ThemePreviewCard
                name="Default"
                preview={defaultPreview}
                scheme={themeState.effectiveScheme}
                floating={defaultFloating}
              />
              <div class="theme-card-body">
                <div class="theme-card-head">
                  <h4>Default</h4>
                  {#if defaultActive}
                    <Chip tone="accent" size="sm">Active</Chip>
                  {:else}
                    <Chip tone="neutral" size="sm">Built-in</Chip>
                  {/if}
                </div>
                <p class="muted small">
                  planrs's crisp built-in Light and Dark appearance.
                </p>
                <div class="theme-card-actions">
                  <button
                    type="button"
                    class={defaultActive ? "secondary small" : "primary small"}
                    disabled={defaultActive || themeState.saving}
                    onclick={() => {
                      previewingCardId = null;
                      void selectTheme("default", null);
                    }}
                  >
                    {defaultActive ? "Selected" : "Use Default"}
                  </button>
                </div>
              </div>
            </article>

                        {#each themeState.catalog as item (item.id)}
              {@const isActive =
                themeState.appearance.theme_selection === "installed" &&
                themeState.appearance.theme_installation_id === item.id}
              {@const isPreviewing =
                previewingCardId === item.id && themeState.previewing}
              {@const hasUpdate = isAdmin && updatesByInstallation.has(item.id)}
              {@const cardScheme =
                item.schemes === "dark"
                  ? "dark"
                  : item.schemes === "light"
                    ? "light"
                    : themeState.effectiveScheme}
              {@const cardVariant =
                cardScheme === "dark"
                  ? item.manifest.variants.dark
                  : item.manifest.variants.light}
              <article class="theme-card" class:active={isActive}>
                <ThemePreviewCard
                  name={item.name}
                  preview={item.preview}
                  icon={item.icon}
                  scheme={cardScheme}
                  floating={Boolean(
                    cardVariant?.tokens["--shell-padding"] &&
                      cardVariant?.tokens["--shell-padding"] !== "0px",
                  )}
                />
                <div class="theme-card-body">
                  <div class="theme-card-head">
                    <h4>{item.name}</h4>
                    <div class="theme-card-chips">
                      {#if isActive}
                        <Chip tone="accent" size="sm">Active</Chip>
                      {/if}
                      {#if item.is_workspace_default}
                        <Chip tone="neutral" size="sm">Workspace default</Chip>
                      {/if}
                      {#if hasUpdate}
                        <Chip tone="warn" size="sm">Update</Chip>
                      {/if}
                    </div>
                  </div>
                  <p class="muted small">
                    {item.summary ||
                      `${item.publisher || item.theme_id} · v${item.version}`}
                  </p>
                  <div class="theme-card-actions">
                    <button
                      type="button"
                      class={isActive ? "secondary small" : "primary small"}
                      aria-label={isActive
                        ? `${item.name} selected`
                        : `Apply ${item.name}`}
                      disabled={isActive || themeState.saving}
                      onclick={() => {
                        previewingCardId = null;
                        void selectTheme("installed", item.id);
                      }}
                    >
                      {isActive ? "Selected" : "Apply"}
                    </button>
                    {#if !isActive}
                      <button
                        type="button"
                        class="secondary small"
                        aria-pressed={isPreviewing}
                        aria-label={isPreviewing
                          ? `Stop preview ${item.name}`
                          : `Preview ${item.name}`}
                        onclick={() =>
                          toggleCardPreview(
                            item.id,
                            item.manifest,
                            themeState.appearance.theme_options[item.id] ?? {},
                          )}
                      >
                        {isPreviewing ? "Stop preview" : "Preview"}
                      </button>
                    {/if}
                    {#if isAdmin}
                      <button
                        type="button"
                        class="secondary small"
                        aria-label={`Manage ${item.name}`}
                        onclick={() => navigate({ tab: "themes", id: item.id })}
                      >
                        Manage
                      </button>
                    {/if}
                  </div>
                </div>
              </article>
            {/each}

                        {#if themeState.appearance.custom_theme}
              {@const custom = themeState.appearance.custom_theme}
              {@const customActive =
                themeState.appearance.theme_selection === "custom"}
              {@const customPreviewing =
                previewingCardId === "custom" && themeState.previewing}
              {@const customScheme =
                custom.schemes === "dark"
                  ? "dark"
                  : custom.schemes === "light"
                    ? "light"
                    : themeState.effectiveScheme}
              {@const customVariant =
                customScheme === "dark"
                  ? custom.variants.dark
                  : custom.variants.light}
              <article class="theme-card" class:active={customActive}>
                <ThemePreviewCard
                  name={custom.name}
                  preview={extractThemePreview(custom)}
                  icon={custom.icon}
                  scheme={customScheme}
                  floating={Boolean(
                    customVariant?.tokens["--shell-padding"] &&
                      customVariant?.tokens["--shell-padding"] !== "0px",
                  )}
                />
                <div class="theme-card-body">
                  <div class="theme-card-head">
                    <h4>{custom.name}</h4>
                    <Chip tone={customActive ? "accent" : "neutral"} size="sm">
                      {customActive ? "Active" : "Personal"}
                    </Chip>
                  </div>
                  <p class="muted small">Your personal synced custom theme.</p>
                  <div class="theme-card-actions">
                    <button
                      type="button"
                      class={customActive ? "secondary small" : "primary small"}
                      aria-label={customActive
                        ? `${custom.name} selected`
                        : `Apply ${custom.name}`}
                      disabled={customActive || themeState.saving}
                      onclick={() => {
                        previewingCardId = null;
                        void selectTheme("custom", null);
                      }}
                    >
                      {customActive ? "Selected" : "Apply"}
                    </button>
                    {#if !customActive}
                      <button
                        type="button"
                        class="secondary small"
                        aria-pressed={customPreviewing}
                        aria-label={customPreviewing
                          ? `Stop preview ${custom.name}`
                          : `Preview ${custom.name}`}
                        onclick={() =>
                          toggleCardPreview(
                            "custom",
                            custom,
                            themeState.appearance.theme_options.custom ?? {},
                          )}
                      >
                        {customPreviewing ? "Stop preview" : "Preview"}
                      </button>
                    {/if}
                    <button
                      type="button"
                      class="secondary small"
                      aria-label={`Edit ${custom.name}`}
                      onclick={() => navigate({ tab: "customize" })}
                    >
                      Edit
                    </button>
                  </div>
                </div>
              </article>
            {/if}
          </div>

          {#if disabledInstallations.length > 0}
            <div class="theme-disabled-section">
              <h4 class="muted small">Disabled workspace themes</h4>
              <div class="theme-disabled-list">
                {#each disabledInstallations as inst (inst.id)}
                  <div class="theme-disabled-row">
                    <div>
                      <span class="small">{inst.name}</span>
                      <span class="muted small"> · v{inst.version}</span>
                    </div>
                    <div class="appearance-actions">
                      <button
                        type="button"
                        class="secondary small"
                        aria-label={`Enable ${inst.name}`}
                        disabled={!online}
                        onclick={() =>
                          void updateThemeInstallation(inst.id, {
                            enabled: true,
                          })}
                      >
                        Enable
                      </button>
                      <button
                        type="button"
                        class="secondary small"
                        aria-label={`Manage ${inst.name}`}
                        onclick={() => navigate({ tab: "themes", id: inst.id })}
                      >
                        Manage
                      </button>
                    </div>
                  </div>
                {/each}
              </div>
            </div>
          {/if}
        </section>

        {#if activeThemeOptions.length > 0}
          <section class="card settings-card">
            <div class="settings-card-head">
              <div>
                <h3>{themeState.activeName} options</h3>
                <p class="muted small">
                  Fine-tune presets declared by this theme.
                </p>
              </div>
            </div>
            <ThemeOptionsForm
              options={activeThemeOptions}
              values={themeState.persistedActiveOptions}
              scheme={themeState.effectiveScheme}
              disabled={themeState.saving}
              onpreview={(key, value) => {
                const nextOpts = {
                  ...themeState.persistedActiveOptions,
                  [key]: value,
                };
                if (themeState.activeKey === "default") {
                  previewDefaultOptions = nextOpts;
                }
                setThemePreview(
                  themeState.persistedActiveManifest,
                  nextOpts,
                  null,
                  {
                    banner: false,
                  },
                );
              }}
              oncancelpreview={() => {
                previewDefaultOptions = null;
                clearThemePreview();
              }}
              onchange={(key, value) => {
                previewDefaultOptions = null;
                void setThemeOption(themeState.activeKey, key, value);
              }}
              onreset={() => {
                previewDefaultOptions = null;
                void resetThemeOptions(themeState.activeKey);
              }}
            />
          </section>
        {/if}
      </div>
    {:else if activeTab === "customize"}
      <div
        class="appearance-stack"
        role="tabpanel"
        aria-labelledby={`${uid}-sub-customize`}
      >
        <ThemeCustomizerView {online} />
      </div>
    {:else if activeTab === "store" && isAdmin}
      <div
        class="appearance-stack"
        role="tabpanel"
        aria-labelledby={`${uid}-sub-store`}
      >
        {#if themesAdminState.updates.length > 0}
          <section class="card settings-card theme-update-banner">
            <div class="settings-card-head">
              <div>
                <h3>
                  {themesAdminState.updates.length} theme update{themesAdminState
                    .updates.length === 1
                    ? ""
                    : "s"} available
                </h3>
                <p class="muted small">
                  Review signatures and breaking changes before updating.
                </p>
              </div>
            </div>
            <div class="theme-disabled-list">
              {#each themesAdminState.updates as upd (upd.installation_id)}
                <div class="theme-disabled-row">
                  <div class="small">
                    <strong>{upd.name}</strong>
                    <span class="muted">
                      v{upd.current_version} → v{upd.latest_version}
                    </span>
                  </div>
                  <button
                    type="button"
                    class="primary small"
                    aria-label={`Review update for ${upd.name}`}
                    disabled={!online || upd.schema_unsupported}
                    onclick={() =>
                      navigate({
                        tab: "themes",
                        id: upd.installation_id,
                        update: true,
                      })}
                  >
                    Review update
                  </button>
                </div>
              {/each}
            </div>
          </section>
        {/if}

        {#if themesAdminState.indexes.length === 0}
          <section class="card settings-card">
            <h3>No theme store sources configured</h3>
            <p class="muted small">
              Add a signed theme store URL under Sources to browse and install
              themes with automatic update checks.
            </p>
            <div class="appearance-actions">
              <button
                type="button"
                class="primary small"
                onclick={() => navigate({ tab: "sources" })}
              >
                Add a store source
              </button>
            </div>
          </section>
        {:else}
          <section class="card settings-card">
            <div class="theme-store-filters">
              <input
                type="search"
                placeholder="Search themes…"
                aria-label="Search Theme Store"
                bind:value={storeQuery}
              />
              <SegmentedControl
                value={schemeFilter}
                options={schemeFilterOptions}
                ariaLabel="Filter by supported color scheme"
                onchange={(next) => (schemeFilter = next)}
              />
            </div>

            {#if themesAdminState.storeError}
              <p class="error small" role="alert">
                {themesAdminState.storeError}
              </p>
            {/if}

            {#if themesAdminState.storeLoading && !themesAdminState.store}
              <p class="muted small">Loading theme store…</p>
            {:else}
              {#each filteredStoreIndexes as idx (idx.id)}
                <div class="theme-store-source">
                  <div class="theme-store-source-head">
                    <h4>{idx.name}</h4>
                    {#if idx.error}
                      <Chip tone="bad" size="sm">Unavailable</Chip>
                    {/if}
                  </div>
                  {#if idx.error}
                    <p class="error small">{idx.error}</p>
                  {:else if idx.themes.length === 0}
                    <p class="muted small">
                      No matching themes in this source.
                    </p>
                  {:else}
                    <div class="theme-gallery-grid">
                      {#each idx.themes as theme (theme.id)}
                        {@const verKey = `${idx.id}/${theme.id}`}
                        {@const selectedVer =
                          chosenVersion[verKey] ??
                          theme.versions[0]?.version ??
                          ""}
                        {@const versionOptions: SelectOption[] = theme.versions.map(
                        (v) => ({ value: v.version, label: `v${v.version}` }),
                      )}
                        <article class="theme-card">
                          <ThemePreviewCard
                            name={theme.name}
                            preview={theme.preview}
                            icon={theme.icon}
                            scheme={theme.schemes === "dark"
                              ? "dark"
                              : theme.schemes === "light"
                                ? "light"
                                : themeState.effectiveScheme}
                          />
                          <div class="theme-card-body">
                            <div class="theme-card-head">
                              <h4>{theme.name}</h4>
                              {#if theme.installed.length > 0}
                                <Chip tone="good" size="sm">Installed</Chip>
                              {/if}
                            </div>
                            <p class="muted small">
                              {theme.summary || theme.publisher}
                            </p>
                            <p class="muted small mono">
                              v{selectedVer} · Key {theme.public_key_fingerprint}
                            </p>
                            {#if theme.versions.length > 1}
                              <div class="theme-store-version-select">
                                <Select
                                  value={selectedVer}
                                  options={versionOptions}
                                  ariaLabel={`Version for ${theme.name}`}
                                  onchange={(next) => {
                                    chosenVersion = {
                                      ...chosenVersion,
                                      [verKey]: next,
                                    };
                                  }}
                                />
                              </div>
                            {/if}
                            <div class="theme-card-actions">
                              <button
                                type="button"
                                class="primary small"
                                aria-label={`Inspect and install ${theme.name}`}
                                disabled={!online || !selectedVer}
                                onclick={() =>
                                  navigate({
                                    tab: "store",
                                    install: {
                                      indexId: idx.id,
                                      themeId: theme.id,
                                      version: selectedVer,
                                    },
                                  })}
                              >
                                Inspect &amp; Install
                              </button>
                            </div>
                          </div>
                        </article>
                      {/each}
                    </div>
                  {/if}
                </div>
              {/each}
            {/if}
          </section>
        {/if}
      </div>
    {:else if activeTab === "sources" && isAdmin}
      <div
        class="appearance-stack"
        role="tabpanel"
        aria-labelledby={`${uid}-sub-sources`}
      >
        <section class="card settings-card">
          <h3>Add theme store source</h3>
          <p class="muted small">
            Enter the URL of a format-v1 theme index JSON. Developer ed25519
            signatures are verified on every inspect and install.
          </p>
          <form
            class="theme-source-form"
            onsubmit={(e) => void handleAddIndex(e)}
          >
            <input
              type="text"
              inputmode="url"
              placeholder="https://example.org/themes/index.json"
              aria-label="Theme store source URL"
              bind:value={indexUrl}
              disabled={!online || themesAdminState.busy === "index"}
              required
            />
            <button
              type="submit"
              class="primary small"
              disabled={!online || themesAdminState.busy === "index"}
            >
              {themesAdminState.busy === "index" ? "Adding…" : "Add source"}
            </button>
          </form>
          {#if indexError}
            <p class="error small" role="alert">{indexError}</p>
          {/if}
        </section>

        <section class="card settings-card">
          <h3>Configured sources</h3>
          {#if themesAdminState.indexes.length === 0}
            <p class="muted small">No theme store sources added yet.</p>
          {:else}
            <div class="theme-disabled-list">
              {#each themesAdminState.indexes as source (source.id)}
                <div class="theme-disabled-row">
                  <div>
                    <div class="small"><strong>{source.name}</strong></div>
                    <div class="muted small mono">{source.url}</div>
                    {#if source.last_error}
                      <div class="error small">{source.last_error}</div>
                    {/if}
                  </div>
                  <button
                    type="button"
                    class="secondary small danger-text"
                    aria-label={`Remove ${source.name}`}
                    disabled={!online}
                    onclick={() => removeThemeIndex(source)}
                  >
                    Remove
                  </button>
                </div>
              {/each}
            </div>
          {/if}
        </section>
      </div>
    {/if}
  </div>
{/if}
