<script lang="ts">
  import "@/styles/appearance.css";
  import { onDestroy } from "svelte";
  import Chip from "@/lib/components/common/Chip.svelte";
  import Icon from "@/lib/components/common/Icon.svelte";
  import ColorField from "@/lib/components/forms/ColorField.svelte";
  import SegmentedControl, {
    type SegmentedOption,
  } from "@/lib/components/forms/SegmentedControl.svelte";
  import Select, {
    type SelectOption,
  } from "@/lib/components/forms/Select.svelte";
  import ThemeOptionsForm from "./ThemeOptionsForm.svelte";
  import {
    clearThemePreview,
    deleteCustomTheme,
    resetThemeOptions,
    saveCustomTheme,
    setThemeOption,
    setThemePreview,
    themeState,
  } from "@/lib/app/core/theme.svelte";
  import { requestConfirm } from "@/lib/app/core/dialogs.svelte";
  import {
    createStarterCustomTheme,
    DEFAULT_DARK_TOKENS,
    DEFAULT_LIGHT_TOKENS,
  } from "@/lib/models/theme/builtins";
  import {
    auditThemeContrast,
    parseRgba,
    pickReadableForeground,
  } from "@/lib/models/theme/contrast";
  import {
    parseThemeManifestJson,
    type ThemeManifest,
    type ThemeScheme,
    validateThemeManifest,
  } from "@/lib/models/theme/schema";

  interface Props {
    online?: boolean;
  }

  let { online = true }: Props = $props();

  const uid = $props.id();

  let editScheme = $state<ThemeScheme>(themeState.effectiveScheme);
  let draft = $state<ThemeManifest | null>(
    themeState.appearance.custom_theme
      ? (JSON.parse(
          JSON.stringify(themeState.appearance.custom_theme),
        ) as ThemeManifest)
      : null,
  );
  let dirty = $state(false);
  let saveError = $state("");
  let saveNotice = $state("");
  let jsonDraft = $state("");
  let jsonOpen = $state(false);
  let importInputEl = $state<HTMLInputElement | null>(null);
  $effect(() => {
    const saved = themeState.appearance.custom_theme;
    if (!dirty && saved && !draft) {
      draft = cloneDraft(saved);
      if (saved.schemes === "light" || saved.schemes === "dark") {
        editScheme = saved.schemes;
      }
    }
  });

  const activeInstalled = $derived(
    themeState.appearance.theme_selection === "installed" &&
      themeState.appearance.theme_installation_id
      ? (themeState.catalog.find(
          (entry) => entry.id === themeState.appearance.theme_installation_id,
        ) ?? null)
      : null,
  );

  const activeThemeOptions = $derived(
    themeState.persistedActiveManifest?.options ?? [],
  );

  const activeThemeSavedOptions = $derived(
    themeState.appearance.theme_options[themeState.activeKey] ?? {},
  );

  function withCurrentOption(
    presets: SelectOption[],
    currentValue: string,
    customLabel: string,
  ): SelectOption[] {
    if (!currentValue || presets.some((opt) => opt.value === currentValue)) {
      return presets;
    }
    return [{ value: currentValue, label: customLabel }, ...presets];
  }

  function pickerHex(token: string): string {
    const raw = tokenValue(token).trim();
    if (/^#[0-9a-f]{3,6}$/i.test(raw)) return raw;
    const parsed = parseRgba(raw);
    if (!parsed) return editScheme === "dark" ? "#363633" : "#e5e5e1";
    const bgParsed =
      parseRgba(tokenValue("--page")) ??
      (editScheme === "dark"
        ? { r: 0.1, g: 0.12, b: 0.16, a: 1 }
        : { r: 1, g: 1, b: 1, a: 1 });
    const inv = 1 - parsed.a;
    const toHex = (c: number) =>
      Math.round(Math.min(1, Math.max(0, c)) * 255)
        .toString(16)
        .padStart(2, "0");
    return `#${toHex(parsed.r * parsed.a + bgParsed.r * inv)}${toHex(parsed.g * parsed.a + bgParsed.g * inv)}${toHex(parsed.b * parsed.a + bgParsed.b * inv)}`;
  }
  const schemeOptions: readonly SegmentedOption<ThemeScheme>[] = [
    { value: "light", label: "Light variant" },
    { value: "dark", label: "Dark variant" },
  ];

  const FROST_PRESETS: SelectOption[] = [
    { value: "none", label: "Solid (No blur)" },
    { value: "blur(14px) saturate(140%)", label: "Subtle glass (14px)" },
    { value: "blur(24px) saturate(180%)", label: "Liquid Glass (24px)" },
    { value: "blur(34px) saturate(200%)", label: "Rich frost (34px)" },
  ];

  const LAYOUT_PRESETS: SelectOption[] = [
    { value: "docked", label: "Docked (Classic full-bleed)" },
    { value: "floating", label: "Floating panes (Rounded glass)" },
  ];

  const RADIUS_PRESETS: SelectOption[] = [
    { value: "6px", label: "Crisp (6px)" },
    { value: "10px", label: "Rounded (10px)" },
    { value: "14px", label: "Soft pill (14px)" },
  ];

  const FONT_PRESETS: SelectOption[] = [
    {
      value:
        'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
      label: "System Sans (Default)",
    },
    {
      value:
        '"SF Pro Display", "SF Pro Text", -apple-system, BlinkMacSystemFont, sans-serif',
      label: "Apple System (SF Pro)",
    },
    {
      value: '"Inter", system-ui, -apple-system, sans-serif',
      label: "Inter / Clean UI",
    },
    {
      value: 'Georgia, "Iowan Old Style", "Times New Roman", serif',
      label: "Editorial Serif",
    },
  ];

  const MAP_STYLE_PRESETS: SelectOption[] = [
    { value: "auto", label: "Auto (Default Light / Dark)" },
    { value: "bright", label: "Bright (Classic light)" },
    { value: "positron", label: "Positron (Minimal light)" },
    { value: "liberty", label: "Liberty (Detailed light)" },
    { value: "dark", label: "Dark (Neutral charcoal)" },
    { value: "fiord", label: "Fiord (Nordic slate dark)" },
  ];

  const draftProblems = $derived(draft ? validateThemeManifest(draft) : []);
  const draftContrast = $derived(draft ? auditThemeContrast(draft) : null);

  function syncPreview(next: ThemeManifest | null, scheme: ThemeScheme): void {
    if (!next) {
      clearThemePreview();
      return;
    }
    setThemePreview(next, {}, scheme);
  }

  function startFrom(source?: ThemeManifest | null): void {
    const created = createStarterCustomTheme(
      source,
      source ? null : themeState.appearance.theme_options.default,
    );
    draft = created;
    dirty = true;
    saveError = "";
    saveNotice = "";
    jsonDraft = JSON.stringify(created, null, 2);
    if (created.schemes === "light" || created.schemes === "dark") {
      editScheme = created.schemes;
    }
    syncPreview(created, editScheme);
  }

  function ensureVariantTokens(
    manifest: ThemeManifest,
    scheme: ThemeScheme,
  ): Record<string, string> {
    if (scheme === "light") {
      if (!manifest.variants.light) {
        manifest.variants.light = { tokens: { ...DEFAULT_LIGHT_TOKENS } };
      }
      return manifest.variants.light.tokens;
    }
    if (!manifest.variants.dark) {
      manifest.variants.dark = { tokens: { ...DEFAULT_DARK_TOKENS } };
    }
    return manifest.variants.dark.tokens;
  }

  function tokenValue(token: string): string {
    if (!draft) return "";
    const defaults =
      editScheme === "light" ? DEFAULT_LIGHT_TOKENS : DEFAULT_DARK_TOKENS;
    const variant =
      editScheme === "light" ? draft.variants.light : draft.variants.dark;
    return variant?.tokens[token] ?? defaults[token] ?? "";
  }

  function cloneDraft(source: ThemeManifest): ThemeManifest {
    return JSON.parse(JSON.stringify(source)) as ThemeManifest;
  }

  function setToken(token: string, value: string): void {
    if (!draft) return;
    const next = cloneDraft(draft);
    const tokens = ensureVariantTokens(next, editScheme);
    const prevPage = tokens["--page"];
    tokens[token] = value;
    if (token === "--accent") {
      tokens["--on-accent"] = pickReadableForeground(value);
      tokens["--focus-ring-color"] = value;
      tokens["--btn-primary-bg"] = value;
      tokens["--btn-primary-border"] = value;
    }
    if (token === "--page") {
      tokens["--main-bg"] = value;
      tokens["--main-bg-opaque"] = value;
      tokens["--topbar-bg-opaque"] = value;
      if (
        !tokens["--topbar-bg"] ||
        tokens["--topbar-bg"] === prevPage ||
        !tokens["--topbar-backdrop"] ||
        tokens["--topbar-backdrop"] === "none"
      ) {
        tokens["--topbar-bg"] = value;
      }
    }
    if (token === "--sidebar") {
      tokens["--sidebar-bg"] = value;
      tokens["--sidebar-bg-opaque"] = value;
    }
    if (token === "--surface") {
      tokens["--card-bg"] = value;
      tokens["--card-bg-opaque"] = value;
    }
    if (token === "--bg") {
      tokens["--shell-bg"] = value;
    }
    draft = next;
    dirty = true;
    saveError = "";
    jsonDraft = JSON.stringify(next, null, 2);
    syncPreview(next, editScheme);
  }

  function setMapStylePreset(value: string): void {
    if (!draft) return;
    const next = cloneDraft(draft);
    const tokens = ensureVariantTokens(next, editScheme);
    if (value === "auto") {
      delete tokens["--map-style"];
    } else {
      tokens["--map-style"] = value;
    }
    draft = next;
    dirty = true;
    saveError = "";
    jsonDraft = JSON.stringify(next, null, 2);
    syncPreview(next, editScheme);
  }

  function setFrostPreset(backdrop: string): void {
    if (!draft) return;
    const next = cloneDraft(draft);
    const tokens = ensureVariantTokens(next, editScheme);
    const isLight = editScheme === "light";
    tokens["--sidebar-backdrop"] = backdrop;
    tokens["--topbar-backdrop"] = backdrop;
    tokens["--card-backdrop"] = backdrop;
    tokens["--popover-backdrop"] = backdrop;
    tokens["--dialog-backdrop"] = backdrop;
    tokens["--topbar-bg-opaque"] =
      tokens["--page"] ?? (isLight ? "#ffffff" : "#252525");
    if (backdrop === "none") {
      tokens["--sidebar-bg"] =
        tokens["--sidebar"] ?? (isLight ? "#f7f7f5" : "#1d1d1d");
      tokens["--topbar-bg"] =
        tokens["--page"] ?? (isLight ? "#ffffff" : "#252525");
      tokens["--card-bg"] =
        tokens["--surface"] ?? (isLight ? "#fafaf8" : "#2b2b29");
      tokens["--popover-bg"] =
        tokens["--page"] ?? (isLight ? "#ffffff" : "#252525");
      tokens["--dialog-bg"] =
        tokens["--page"] ?? (isLight ? "#ffffff" : "#252525");
    } else {
      tokens["--sidebar-bg"] = isLight
        ? "rgba(255, 255, 255, 0.56)"
        : "rgba(28, 30, 38, 0.58)";
      tokens["--topbar-bg"] = isLight
        ? "rgba(255, 255, 255, 0.48)"
        : "rgba(18, 20, 28, 0.48)";
      tokens["--card-bg"] = isLight
        ? "rgba(255, 255, 255, 0.58)"
        : "rgba(34, 38, 48, 0.58)";
      tokens["--popover-bg"] = isLight
        ? "rgba(255, 255, 255, 0.74)"
        : "rgba(28, 32, 42, 0.76)";
      tokens["--dialog-bg"] = isLight
        ? "rgba(255, 255, 255, 0.80)"
        : "rgba(26, 30, 40, 0.82)";
    }
    draft = next;
    dirty = true;
    jsonDraft = JSON.stringify(next, null, 2);
    syncPreview(next, editScheme);
  }

  function setLayoutPreset(mode: string): void {
    if (!draft) return;
    const next = cloneDraft(draft);
    for (const scheme of ["light", "dark"] as const) {
      if (
        (scheme === "light" && next.schemes === "dark") ||
        (scheme === "dark" && next.schemes === "light")
      ) {
        continue;
      }
      const tokens = ensureVariantTokens(next, scheme);
      if (mode === "floating") {
        tokens["--shell-padding"] = "10px";
        tokens["--shell-gap"] = "10px";
        tokens["--shell-pane-radius"] = "16px";
        tokens["--topbar-margin"] = "0px";
        tokens["--topbar-radius"] = "0px";
        tokens["--topbar-shadow"] = "none";
      } else {
        tokens["--shell-padding"] = "0px";
        tokens["--shell-gap"] = "0px";
        tokens["--shell-pane-radius"] = "0px";
        tokens["--topbar-margin"] = "0px";
        tokens["--topbar-radius"] = "0px";
        tokens["--topbar-shadow"] = "none";
      }
    }
    draft = next;
    dirty = true;
    jsonDraft = JSON.stringify(next, null, 2);
    syncPreview(next, editScheme);
  }

  function currentLayoutPreset(): string {
    const pad = tokenValue("--shell-padding");
    return pad && pad !== "0px" && pad !== "0" ? "floating" : "docked";
  }

  function setRadiusPreset(radius: string): void {
    if (!draft) return;
    const next = cloneDraft(draft);
    const cardRadius =
      radius === "14px" ? "20px" : radius === "10px" ? "16px" : "12px";
    const dialogRadius =
      radius === "14px" ? "24px" : radius === "10px" ? "20px" : "16px";
    for (const scheme of ["light", "dark"] as const) {
      if (
        (scheme === "light" && next.schemes === "dark") ||
        (scheme === "dark" && next.schemes === "light")
      ) {
        continue;
      }
      const tokens = ensureVariantTokens(next, scheme);
      tokens["--radius-control"] = radius;
      tokens["--radius-card"] = cardRadius;
      tokens["--radius-dialog"] = dialogRadius;
    }
    draft = next;
    dirty = true;
    jsonDraft = JSON.stringify(next, null, 2);
    syncPreview(next, editScheme);
  }

  function setName(value: string): void {
    if (!draft) return;
    draft = { ...draft, name: value };
    dirty = true;
    jsonDraft = JSON.stringify(draft, null, 2);
  }

  function handleSchemeChange(nextScheme: ThemeScheme): void {
    editScheme = nextScheme;
    if (draft) syncPreview(draft, nextScheme);
  }

  function applyJsonDraft(): void {
    const parsed = parseThemeManifestJson(jsonDraft);
    if (!parsed.manifest || parsed.problems.length > 0) {
      saveError =
        parsed.problems.map((p) => `${p.field}: ${p.message}`).join(" ") ||
        "Invalid theme JSON.";
      return;
    }
    draft = parsed.manifest;
    dirty = true;
    saveError = "";
    if (
      parsed.manifest.schemes === "light" ||
      parsed.manifest.schemes === "dark"
    ) {
      editScheme = parsed.manifest.schemes;
    }
    syncPreview(parsed.manifest, editScheme);
  }

  async function handleSave(): Promise<void> {
    if (!draft || draftProblems.length > 0) return;
    saveError = "";
    saveNotice = "";
    const err = await saveCustomTheme(draft, true);
    if (err) {
      saveError = err;
    } else {
      dirty = false;
      saveNotice = `Saved and applied "${draft.name}".`;
    }
  }

  function handleExport(): void {
    if (!draft) return;
    const blob = new Blob([JSON.stringify(draft, null, 2)], {
      type: "application/json",
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${draft.id || "custom-theme"}.planrstheme.json`;
    a.click();
    URL.revokeObjectURL(url);
  }

  async function handleImportFile(event: Event): Promise<void> {
    const input = event.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    input.value = "";
    if (!file) return;
    const text = await file.text();
    const parsed = parseThemeManifestJson(text);
    if (!parsed.manifest || parsed.problems.length > 0) {
      saveError =
        parsed.problems.map((p) => `${p.field}: ${p.message}`).join(" ") ||
        "Could not import theme file.";
      return;
    }
    draft = { ...parsed.manifest, public_key: "" };
    dirty = true;
    saveError = "";
    saveNotice = `Loaded "${draft.name}" into Theme Studio. Click Save & Apply to keep it.`;
    if (draft.schemes === "light" || draft.schemes === "dark") {
      editScheme = draft.schemes;
    }
    jsonDraft = JSON.stringify(draft, null, 2);
    syncPreview(draft, editScheme);
  }

  function handleDeleteCustom(): void {
    requestConfirm({
      title: "Delete your personal custom theme?",
      message:
        "Your personal theme will be removed from your account. If it is active, planrs will switch back to Default.",
      confirmLabel: "Delete custom theme",
      action: async () => {
        const err = await deleteCustomTheme();
        if (err) {
          saveError = err;
        } else {
          draft = null;
          dirty = false;
          saveNotice = "Removed personal custom theme.";
          clearThemePreview();
        }
      },
    });
  }

  onDestroy(() => {
    clearThemePreview();
  });
</script>

<div class="appearance-stack">
  {#if activeThemeOptions.length > 0}
    <section class="card settings-card">
      <div class="settings-card-head">
        <div>
          <h3>{themeState.activeName} options</h3>
          <p class="muted small">
            Customize this theme's built-in presets without creating a fork.
          </p>
        </div>
      </div>
      <ThemeOptionsForm
        options={activeThemeOptions}
        values={activeThemeSavedOptions}
        scheme={themeState.effectiveScheme}
        disabled={themeState.saving}
        onpreview={(key, value) =>
          setThemePreview(
            themeState.persistedActiveManifest,
            {
              ...activeThemeSavedOptions,
              [key]: value,
            },
            null,
            { banner: false },
          )}
        oncancelpreview={() => clearThemePreview()}
        onchange={(key, value) =>
          void setThemeOption(themeState.activeKey, key, value)}
        onreset={() => void resetThemeOptions(themeState.activeKey)}
      />
    </section>
  {/if}

  <section class="card settings-card">
    <div class="settings-card-head">
      <div>
        <h3>Personal Theme Studio</h3>
        <p class="muted small">
          Fork any theme or start from Default to build your own synced theme.
        </p>
      </div>
      <div class="appearance-actions">
        <input
          bind:this={importInputEl}
          type="file"
          accept=".json,.planrstheme.json,application/json"
          hidden
          onchange={(e) => void handleImportFile(e)}
        />
        <button
          type="button"
          class="secondary small"
          onclick={() => importInputEl?.click()}
        >
          Import JSON
        </button>
        {#if draft}
          <button type="button" class="secondary small" onclick={handleExport}>
            Export JSON
          </button>
        {/if}
      </div>
    </div>

    {#if saveError}
      <p class="error small" role="alert">{saveError}</p>
    {/if}
    {#if saveNotice}
      <p class="appearance-notice small" role="status">{saveNotice}</p>
    {/if}

    {#if !draft}
      <div class="appearance-empty-studio">
        <p class="muted small">
          You don't have a personal custom theme yet. Fork your current theme or
          start from Default — changes preview live across the workspace before
          you save.
        </p>
        <div class="appearance-actions">
          {#if activeInstalled}
            <button
              type="button"
              class="primary small"
              onclick={() => startFrom(activeInstalled.manifest)}
            >
              Fork {activeInstalled.name}
            </button>
          {/if}
          <button
            type="button"
            class={activeInstalled ? "secondary small" : "primary small"}
            onclick={() => startFrom(null)}
          >
            Start from Default
          </button>
        </div>
      </div>
    {:else}
      <div class="studio-toolbar">
        <label class="studio-name-field">
          <span class="small muted">Theme name</span>
          <input
            id={`${uid}-name`}
            type="text"
            maxlength={80}
            value={draft.name}
            oninput={(e) => setName(e.currentTarget.value)}
          />
        </label>
        {#if draft.schemes === "both"}
          <SegmentedControl
            value={editScheme}
            options={schemeOptions}
            ariaLabel="Editing color scheme variant"
            onchange={handleSchemeChange}
          />
        {/if}
      </div>

      {#if draftContrast}
        <div class="studio-contrast-bar">
          {#if draftContrast.passed && draftContrast.issues.length === 0}
            <Chip tone="good" size="sm">WCAG AA Contrast Pass</Chip>
          {:else if draftContrast.passed}
            <Chip tone="warn" size="sm">
              {draftContrast.issues.length} contrast warning{draftContrast
                .issues.length === 1
                ? ""
                : "s"}
            </Chip>
          {:else}
            <Chip tone="bad" size="sm">Contrast check failed</Chip>
          {/if}
          {#if draftContrast.issues.length > 0}
            <span class="muted small">{draftContrast.issues[0].message}</span>
          {/if}
        </div>
      {/if}

      <div class="studio-grid">
        <div class="studio-group">
          <h4>Core colors ({editScheme})</h4>
          <div class="studio-color-list">
            {#each [["--accent", "Accent"], ["--bg", "Shell background"], ["--sidebar", "Sidebar"], ["--page", "Reading sheet"], ["--surface", "Card surface"], ["--text", "Primary text"], ["--muted", "Muted text"], ["--border", "Border"]] as [token, label] (token)}
              <div class="studio-color-row">
                <span class="small">{label}</span>
                <ColorField
                  value={pickerHex(token)}
                  ariaLabel={`${label} (${editScheme})`}
                  allowTransparent={false}
                  onchange={(next) => {
                    if (next) setToken(token, next);
                  }}
                />
              </div>
            {/each}
          </div>
        </div>

        <div class="studio-group">
          <h4>Material, layout &amp; typography</h4>
          <div class="studio-select-list">
            <label class="studio-field">
              <span class="small muted">Glass &amp; backdrop frost</span>
              <Select
                value={tokenValue("--sidebar-backdrop") || "none"}
                options={withCurrentOption(
                  FROST_PRESETS,
                  tokenValue("--sidebar-backdrop") || "none",
                  "Theme glass preset",
                )}
                ariaLabel="Glass and backdrop frost"
                onchange={setFrostPreset}
              />
            </label>
            <label class="studio-field">
              <span class="small muted">Shell layout</span>
              <Select
                value={currentLayoutPreset()}
                options={LAYOUT_PRESETS}
                ariaLabel="Shell layout"
                onchange={setLayoutPreset}
              />
            </label>
            <label class="studio-field">
              <span class="small muted">Corner radius</span>
              <Select
                value={tokenValue("--radius-control") || "5px"}
                options={withCurrentOption(
                  RADIUS_PRESETS,
                  tokenValue("--radius-control") || "5px",
                  `Custom (${tokenValue("--radius-control") || "5px"})`,
                )}
                ariaLabel="Corner radius"
                onchange={setRadiusPreset}
              />
            </label>
            <label class="studio-field">
              <span class="small muted">Interface font</span>
              <Select
                value={tokenValue("--sans") || FONT_PRESETS[0].value}
                options={withCurrentOption(
                  FONT_PRESETS,
                  tokenValue("--sans") || FONT_PRESETS[0].value,
                  "Theme font stack",
                )}
                ariaLabel="Interface font"
                onchange={(next) => setToken("--sans", next)}
              />
            </label>
            <label class="studio-field">
              <span class="small muted">Map basemap</span>
              <Select
                value={tokenValue("--map-style") || "auto"}
                options={MAP_STYLE_PRESETS}
                ariaLabel="Map basemap"
                onchange={setMapStylePreset}
              />
            </label>
          </div>
        </div>
      </div>

      <details
        class="studio-json-details"
        bind:open={jsonOpen}
        ontoggle={() => {
          if (jsonOpen && draft) {
            jsonDraft = JSON.stringify(draft, null, 2);
          }
        }}
      >
        <summary class="small muted">
          Advanced JSON (<code>planrs:theme@1</code>)
        </summary>
        <div class="studio-json-body">
          <textarea
            class="studio-json-textarea"
            rows={12}
            bind:value={jsonDraft}
            aria-label="Theme JSON manifest"></textarea>
          <div class="appearance-actions">
            <button
              type="button"
              class="secondary small"
              onclick={applyJsonDraft}
            >
              Preview JSON changes
            </button>
          </div>
        </div>
      </details>

      {#if draftProblems.length > 0}
        <ul class="studio-problems" role="alert">
          {#each draftProblems as problem (`${problem.field}:${problem.message}`)}
            <li class="error small">{problem.field}: {problem.message}</li>
          {/each}
        </ul>
      {/if}

      <div class="studio-footer">
        <div class="appearance-actions">
          {#if themeState.appearance.custom_theme}
            <button
              type="button"
              class="secondary small danger-text"
              onclick={handleDeleteCustom}
            >
              Delete custom theme
            </button>
          {/if}
          {#if dirty}
            <button
              type="button"
              class="secondary small"
              onclick={() => {
                draft = themeState.appearance.custom_theme
                  ? cloneDraft(themeState.appearance.custom_theme)
                  : null;
                dirty = false;
                clearThemePreview();
              }}
            >
              Discard changes
            </button>
          {/if}
        </div>
        <button
          type="button"
          class="primary small button-with-icon"
          disabled={!online || themeState.saving || draftProblems.length > 0}
          onclick={() => void handleSave()}
        >
          <Icon name="check" size={13} />
          {themeState.saving ? "Saving…" : "Save & Apply"}
        </button>
      </div>
    {/if}
  </section>
</div>
