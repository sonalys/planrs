<script lang="ts">
  import "@/styles/appearance.css";
  import Chip from '@/lib/components/common/Chip.svelte'
  import Icon from '@/lib/components/common/Icon.svelte'
  import ThemePreviewCard from './ThemePreviewCard.svelte'
  import {
    selectTheme,
    themeState,
  } from '@/lib/app/core/theme.svelte'
  import {
    MAX_THEME_NAME_CHARS,
    removeThemeInstallation,
    themesAdminState,
    updateThemeInstallation,
    validateThemeName,
  } from '@/lib/app/themes/themes.svelte'
  import type {
    AvailableThemeUpdate,
    ThemeInstallation,
  } from '@/lib/models/theme/schema'

  interface Props {
    installation: ThemeInstallation
    update?: AvailableThemeUpdate | null
    online?: boolean
    onReviewUpdate: () => void
    onRemoved: () => void
  }

  let {
    installation,
    update = null,
    online = true,
    onReviewUpdate,
    onRemoved,
  }: Props = $props()

  const uid = $props.id()
  const switchAttr: Record<string, string> = { switch: '' }

  let nameDraft = $state('')
  let nameError = $state('')
  let syncedInstallationId = ''

  $effect(() => {
    if (installation.id !== syncedInstallationId) {
      syncedInstallationId = installation.id
      nameDraft = installation.name
      nameError = ''
    }
  })

  const isActive = $derived(
    themeState.appearance.theme_selection === 'installed' &&
      themeState.appearance.theme_installation_id === installation.id,
  )
  const busy = $derived(themesAdminState.busy === installation.id)

  async function handleRename(event: SubmitEvent): Promise<void> {
    event.preventDefault()
    const err = validateThemeName(nameDraft)
    if (err) {
      nameError = err
      return
    }
    nameError = ''
    const res = await updateThemeInstallation(installation.id, {
      name: nameDraft.trim(),
    })
    if (!res.ok) nameError = res.message
  }

  function handleExport(): void {
    const blob = new Blob([JSON.stringify(installation.manifest, null, 2)], {
      type: 'application/json',
    })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `${installation.theme_id}-${installation.version}.planrstheme.json`
    a.click()
    URL.revokeObjectURL(url)
  }
</script>

<div class="appearance-stack">
  {#if update}
    <section class="card settings-card theme-update-banner">
      <div class="settings-card-head">
        <div>
          <h3>Update available: v{update.latest_version}</h3>
          <p class="muted small">
            Installed v{update.current_version} from {update.repository_name}.
            {#if update.key_mismatch}
              Warning: signing key differs from pinned developer key.
            {:else if update.major_bump}
              Major version bump — review changes before updating.
            {/if}
          </p>
        </div>
        <button
          type="button"
          class="primary small"
          disabled={!online || update.schema_unsupported}
          onclick={onReviewUpdate}
        >
          Review update
        </button>
      </div>
    </section>
  {/if}

  <section class="card settings-card">
    <div class="theme-hero">
      <div class="theme-hero-identity">
        <span class="theme-icon-badge" aria-hidden="true">
          {#if installation.icon}
            <img src={installation.icon} alt="" />
          {:else}
            <Icon name="palette" size={20} />
          {/if}
        </span>
        <div>
          <div class="theme-title-row">
            <h3>{installation.name}</h3>
            <Chip tone={installation.enabled ? 'good' : 'neutral'} size="sm">
              {installation.enabled ? 'Enabled' : 'Disabled'}
            </Chip>
            {#if installation.is_workspace_default}
              <Chip tone="accent" size="sm">Workspace default</Chip>
            {/if}
          </div>
          <p class="muted small">
            {installation.summary || installation.theme_id} · v{installation.version}
          </p>
        </div>
      </div>

      <div class="appearance-actions">
        {#if installation.enabled && !isActive}
          <button
            type="button"
            class="primary small"
            onclick={() => void selectTheme('installed', installation.id)}
          >
            Apply for me
          </button>
        {:else if isActive}
          <Chip tone="accent" size="sm">Active for you</Chip>
        {/if}
        <button type="button" class="secondary small" onclick={handleExport}>
          Export JSON
        </button>
      </div>
    </div>

    <div class="theme-detail-previews">
      {#if installation.schemes === 'both' || installation.schemes === 'light'}
        <figure class="theme-detail-figure">
          <figcaption class="muted small">Light</figcaption>
          <ThemePreviewCard
            name={`${installation.name} Light`}
            preview={installation.preview}
            icon={installation.icon}
            scheme="light"
            floating={Boolean(
              installation.manifest.variants.light?.tokens['--shell-padding'] &&
                installation.manifest.variants.light?.tokens['--shell-padding'] !== '0px',
            )}
          />
        </figure>
      {/if}
      {#if installation.schemes === 'both' || installation.schemes === 'dark'}
        <figure class="theme-detail-figure">
          <figcaption class="muted small">Dark</figcaption>
          <ThemePreviewCard
            name={`${installation.name} Dark`}
            preview={installation.preview}
            icon={installation.icon}
            scheme="dark"
            floating={Boolean(
              installation.manifest.variants.dark?.tokens['--shell-padding'] &&
                installation.manifest.variants.dark?.tokens['--shell-padding'] !== '0px',
            )}
          />
        </figure>
      {/if}
    </div>

    <div class="theme-detail-meta small muted">
      <span>ID: <code>{installation.theme_id}</code></span>
      <span>SHA-256: <code>{installation.sha256.slice(0, 12)}…</code></span>
      {#if installation.public_key_fingerprint}
        <span>Pinned key: <code>{installation.public_key_fingerprint}</code></span>
      {:else}
        <span>Source: Imported JSON</span>
      {/if}
    </div>
  </section>

  <section class="card settings-card">
    <h3>Workspace settings</h3>
    <form class="theme-rename-form" onsubmit={(e) => void handleRename(e)}>
      <div class="studio-field">
        <label for={`${uid}-display-name`} class="small muted">
          Display name
        </label>
        <div class="theme-verify-row">
          <input
            id={`${uid}-display-name`}
            type="text"
            maxlength={MAX_THEME_NAME_CHARS}
            bind:value={nameDraft}
            disabled={!online || busy}
          />
          <button
            type="submit"
            class="secondary small"
            disabled={!online || busy || nameDraft.trim() === installation.name}
          >
            Rename
          </button>
        </div>
      </div>
      {#if nameError}
        <p class="error small" role="alert">{nameError}</p>
      {/if}
    </form>

    <div class="theme-toggle-row">
      <label class="theme-switch-label">
        <input
          type="checkbox"
          class="theme-switch-input"
          {...switchAttr}
          checked={installation.enabled}
          disabled={!online || busy}
          onchange={(e) =>
            void updateThemeInstallation(installation.id, {
              enabled: e.currentTarget.checked,
            })}
        />
        <span class="small">Enabled for members</span>
      </label>

      <label class="theme-switch-label">
        <input
          type="checkbox"
          class="theme-switch-input"
          {...switchAttr}
          checked={installation.is_workspace_default}
          disabled={!online || busy || !installation.enabled}
          onchange={(e) =>
            void updateThemeInstallation(installation.id, {
              is_workspace_default: e.currentTarget.checked,
            })}
        />
        <span class="small">Workspace default theme</span>
      </label>
    </div>

    <div class="studio-footer">
      <button
        type="button"
        class="secondary small danger-text"
        disabled={!online || busy}
        onclick={() => removeThemeInstallation(installation, onRemoved)}
      >
        Remove theme
      </button>
    </div>
  </section>
</div>
