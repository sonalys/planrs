<script lang="ts" module>
  import type {
    AvailableThemeUpdate,
    ThemeInstallation,
    ThemeStoreTheme,
  } from "@/lib/models/theme/schema";

  export type ThemeInstallTarget =
    | {
        kind: "install";
        repositoryId: string;
        theme: ThemeStoreTheme;
        version: string;
      }
    | {
        kind: "update";
        installation: ThemeInstallation;
        update: AvailableThemeUpdate;
      };
</script>

<script lang="ts">
  import "@/styles/appearance.css";
  import { onDestroy, untrack } from "svelte";
  import Chip from "@/lib/components/common/Chip.svelte";
  import Icon from "@/lib/components/common/Icon.svelte";
  import SegmentedControl, {
    type SegmentedOption,
  } from "@/lib/components/forms/SegmentedControl.svelte";
  import ThemePreviewCard from "./ThemePreviewCard.svelte";
  import {
    clearThemePreview,
    setThemePreview,
    themeState,
  } from "@/lib/app/core/theme.svelte";
  import {
    inspectThemeUpdate,
    inspectThemeVersion,
    installTheme,
    MAX_THEME_NAME_CHARS,
    upgradeThemeInstallation,
    validateThemeName,
  } from "@/lib/app/themes/themes.svelte";
  import {
    extractThemePreview,
    type ThemeInspection,
    type ThemeInstallation as InstalledTheme,
    type ThemeScheme,
    type ThemeUpdateInspection,
  } from "@/lib/models/theme/schema";

  interface Props {
    target: ThemeInstallTarget;
    online?: boolean;
    oncancel: () => void;
    ondone: (installation: InstalledTheme) => void;
  }

  let { target, online = true, oncancel, ondone }: Props = $props();

  const uid = $props.id();
  const switchAttr: Record<string, string> = { switch: "" };

  let loading = $state(true);
  let inspectError = $state("");
  let inspection = $state<ThemeInspection | null>(null);
  let updateInspection = $state<ThemeUpdateInspection | null>(null);
  let submitting = $state(false);
  let submitError = $state("");
  let displayName = $state("");
  let enabled = $state(true);
  let workspaceDefault = $state(false);
  let expectedPublicKey = $state("");
  let acknowledgeBreaking = $state(false);
  let livePreviewActive = $state(false);
  let previewScheme = $state<ThemeScheme>(themeState.effectiveScheme);
  let inspectGeneration = 0;

  const targetKey = $derived(
    target.kind === "install"
      ? `install:${target.repositoryId}:${target.theme.id}:${target.version}`
      : `update:${target.installation.id}:${target.update.repository_id}:${target.update.latest_version}`,
  );

  const installing = $derived(target.kind === "install");
  const updating = $derived(target.kind === "update");
  const activeInspection = $derived<ThemeInspection | null>(
    updating ? updateInspection : inspection,
  );
  const manifest = $derived(activeInspection?.manifest ?? null);
  const compatibility = $derived(
    updating ? (updateInspection?.compatibility ?? null) : null,
  );
  const needsBreakingAck = $derived(Boolean(compatibility?.has_breaking));
  const hasProblems = $derived((activeInspection?.problems.length ?? 0) > 0);
  const verified = $derived(
    Boolean(activeInspection?.signature_verified) &&
      !hasProblems &&
      Boolean(manifest),
  );

  const previewSchemeOptions: readonly SegmentedOption<ThemeScheme>[] = [
    { value: "light", label: "Light" },
    { value: "dark", label: "Dark" },
  ];

  async function runInspect(): Promise<void> {
    const gen = ++inspectGeneration;
    loading = true;
    inspectError = "";
    submitError = "";
    try {
      if (target.kind === "install") {
        const res = await inspectThemeVersion({
          repository_id: target.repositoryId,
          theme_id: target.theme.id,
          version: target.version,
          expected_public_key: expectedPublicKey.trim() || undefined,
        });
        if (gen !== inspectGeneration) return;
        inspection = res;
        if (res.manifest && !displayName.trim()) {
          displayName = res.manifest.name;
        }
      } else {
        const res = await inspectThemeUpdate(target.installation.id, {
          repository_id: target.update.repository_id,
          version: target.update.latest_version,
        });
        if (gen !== inspectGeneration) return;
        updateInspection = res;
      }
    } catch (error) {
      if (gen !== inspectGeneration) return;
      inspectError = error instanceof Error ? error.message : String(error);
    } finally {
      if (gen === inspectGeneration) {
        loading = false;
      }
    }
  }

  $effect(() => {
    void targetKey;
    untrack(() => {
      displayName =
        target.kind === "install"
          ? target.theme.name
          : target.installation.name;
      enabled = true;
      workspaceDefault = false;
      expectedPublicKey = "";
      acknowledgeBreaking = false;
      livePreviewActive = false;
      inspection = null;
      updateInspection = null;
      clearThemePreview();
      void runInspect();
    });
  });

  function toggleLivePreview(): void {
    if (!manifest) return;
    if (livePreviewActive) {
      livePreviewActive = false;
      clearThemePreview();
    } else {
      livePreviewActive = true;
      setThemePreview(manifest, {}, previewScheme);
    }
  }

  function changePreviewScheme(next: ThemeScheme): void {
    previewScheme = next;
    if (livePreviewActive && manifest) {
      setThemePreview(manifest, {}, next);
    }
  }

  async function handleSubmit(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    if (!online || submitting || loading || !verified) return;
    submitError = "";

    if (target.kind === "install") {
      const nameErr = validateThemeName(displayName);
      if (nameErr) {
        submitError = nameErr;
        return;
      }
      submitting = true;
      const outcome = await installTheme({
        repository_id: target.repositoryId,
        theme_id: target.theme.id,
        version: target.version,
        expected_public_key: expectedPublicKey.trim() || undefined,
        name: displayName.trim(),
        enabled,
        is_workspace_default: enabled && workspaceDefault,
      });
      submitting = false;
      if (!outcome.ok) {
        submitError = outcome.message;
        return;
      }
      clearThemePreview();
      ondone(outcome.value);
    } else {
      if (needsBreakingAck && !acknowledgeBreaking) {
        submitError = "Acknowledge breaking changes before updating.";
        return;
      }
      submitting = true;
      const outcome = await upgradeThemeInstallation(target.installation.id, {
        repository_id: target.update.repository_id,
        version: target.update.latest_version,
        acknowledge_breaking: acknowledgeBreaking,
      });
      submitting = false;
      if (!outcome.ok) {
        submitError = outcome.message;
        return;
      }
      clearThemePreview();
      ondone(outcome.value);
    }
  }

  onDestroy(() => {
    inspectGeneration += 1;
    clearThemePreview();
  });
</script>

<div class="appearance-stack">
  <section class="card settings-card">
    <div class="theme-hero">
      <div class="theme-hero-identity">
        <span class="theme-icon-badge" aria-hidden="true">
          {#if manifest?.icon || (target.kind === "install" ? target.theme.icon : target.installation.icon)}
            <img
              src={manifest?.icon ??
                (target.kind === "install"
                  ? target.theme.icon
                  : target.installation.icon) ??
                ""}
              alt=""
            />
          {:else}
            <Icon name="palette" size={20} />
          {/if}
        </span>
        <div>
          <h3>
            {target.kind === "install"
              ? `Install ${target.theme.name}`
              : `Update ${target.installation.name}`}
          </h3>
          <p class="muted small">
            {#if target.kind === "install"}
              v{target.version} · {target.theme.publisher || target.theme.id}
            {:else}
              v{target.update.current_version} → v{target.update.latest_version}
              · {target.update.repository_name}
            {/if}
          </p>
        </div>
      </div>

      {#if manifest}
        <div class="appearance-actions">
          {#if manifest.schemes === "both"}
            <SegmentedControl
              value={previewScheme}
              options={previewSchemeOptions}
              ariaLabel="Preview color scheme"
              onchange={changePreviewScheme}
            />
          {/if}
          <button
            type="button"
            class={livePreviewActive ? "primary small" : "secondary small"}
            onclick={toggleLivePreview}
          >
            {livePreviewActive ? "Stop live preview" : "Preview on app"}
          </button>
        </div>
      {/if}
    </div>

    {#if loading}
      <p class="muted small">Verifying signature, tokens, and contrast…</p>
    {:else if inspectError}
      <p class="error small" role="alert">{inspectError}</p>
    {:else if activeInspection}
      {#if manifest}
        {@const displayedScheme =
          manifest.schemes === "dark"
            ? "dark"
            : manifest.schemes === "light"
              ? "light"
              : previewScheme}
        {@const displayedVariant =
          displayedScheme === "dark"
            ? manifest.variants.dark
            : manifest.variants.light}
        <div class="theme-install-preview">
          <ThemePreviewCard
            name={manifest.name}
            preview={activeInspection.preview ?? extractThemePreview(manifest)}
            icon={manifest.icon}
            scheme={displayedScheme}
            floating={Boolean(
              displayedVariant?.tokens["--shell-padding"] &&
                displayedVariant?.tokens["--shell-padding"] !== "0px",
            )}
          />
        </div>
      {/if}

      <div class="theme-trust-panel">
        <div class="theme-trust-row">
          <Chip tone={verified ? "good" : "bad"} size="sm">
            {verified ? "Signed & verified" : "Verification failed"}
          </Chip>
          <span class="muted small mono">
            Key {activeInspection.public_key_fingerprint || "unverified"}
          </span>
          <span class="muted small mono">
            SHA-256 {activeInspection.sha256.slice(0, 12)}…
          </span>
        </div>

        {#if installing}
          <details class="theme-verify-details">
            <summary class="small muted">
              Verify against an expected developer public key
            </summary>
            <div class="theme-verify-row">
              <input
                type="text"
                aria-label="Expected developer public key"
                placeholder="Base64 ed25519 public key (optional)"
                bind:value={expectedPublicKey}
              />
              <button
                type="button"
                class="secondary small"
                disabled={loading}
                onclick={() => void runInspect()}
              >
                Re-verify
              </button>
            </div>
          </details>
        {/if}
      </div>

      {#if activeInspection.problems.length > 0}
        <ul class="studio-problems" role="alert">
          {#each activeInspection.problems as problem (`${problem.field}:${problem.message}`)}
            <li class="error small">{problem.field}: {problem.message}</li>
          {/each}
        </ul>
      {/if}

      {#if activeInspection.contrast}
        <div class="theme-contrast-summary">
          <h4>Accessibility contrast audit (WCAG 2.1)</h4>
          {#if activeInspection.contrast.issues.length === 0}
            <p class="small muted">
              All checked foreground/background pairs pass WCAG AA contrast.
            </p>
          {:else}
            <ul class="theme-issue-list">
              {#each activeInspection.contrast.issues as issue (`${issue.scheme}:${issue.foreground_token}:${issue.background_token}`)}
                <li class="small">
                  <Chip
                    tone={issue.level === "fail" ? "bad" : "warn"}
                    size="sm"
                  >
                    {issue.scheme} · {issue.ratio}:1
                  </Chip>
                  <span>{issue.message}</span>
                </li>
              {/each}
            </ul>
          {/if}
        </div>
      {/if}

      {#if compatibility}
        <div class="theme-compat-panel">
          <h4>Compatibility diff</h4>
          {#if compatibility.changes.length === 0}
            <p class="small muted">
              No breaking or option schema changes detected.
            </p>
          {:else}
            <ul class="theme-issue-list">
              {#each compatibility.changes as change (`${change.code}:${change.subject}`)}
                <li class="small">
                  <Chip
                    tone={change.severity === "breaking"
                      ? "bad"
                      : change.severity === "warning"
                        ? "warn"
                        : "neutral"}
                    size="sm"
                  >
                    {change.severity}
                  </Chip>
                  <span>{change.message}</span>
                </li>
              {/each}
            </ul>
          {/if}
        </div>
      {/if}

      <form class="theme-install-form" onsubmit={(e) => void handleSubmit(e)}>
        {#if installing}
          <label class="studio-field">
            <span class="small muted">Display name</span>
            <input
              id={`${uid}-display-name`}
              type="text"
              maxlength={MAX_THEME_NAME_CHARS}
              bind:value={displayName}
              required
            />
          </label>
          <div class="theme-toggle-row">
            <label class="theme-switch-label">
              <input
                type="checkbox"
                class="theme-switch-input"
                {...switchAttr}
                bind:checked={enabled}
                onchange={() => {
                  if (!enabled) workspaceDefault = false;
                }}
              />
              <span class="small">Enable for workspace members</span>
            </label>
            <label class="theme-switch-label">
              <input
                type="checkbox"
                class="theme-switch-input"
                {...switchAttr}
                disabled={!enabled}
                bind:checked={workspaceDefault}
              />
              <span class="small">Set as workspace default</span>
            </label>
          </div>
        {:else if needsBreakingAck}
          <label class="theme-ack-box">
            <input type="checkbox" bind:checked={acknowledgeBreaking} />
            <span class="small">
              I understand this update includes breaking changes and want to
              upgrade anyway.
            </span>
          </label>
        {/if}

        {#if submitError}
          <p class="error small" role="alert">{submitError}</p>
        {/if}

        <div class="studio-footer">
          <button
            type="button"
            class="secondary small"
            onclick={() => {
              livePreviewActive = false;
              clearThemePreview();
              oncancel();
            }}
          >
            Cancel
          </button>
          <button
            type="submit"
            class="primary small"
            disabled={!online ||
              submitting ||
              !verified ||
              (installing && displayName.trim() === "") ||
              (needsBreakingAck && !acknowledgeBreaking)}
          >
            {submitting
              ? installing
                ? "Installing…"
                : "Updating…"
              : installing
                ? "Install theme"
                : "Install update"}
          </button>
        </div>
      </form>
    {/if}
  </section>
</div>
