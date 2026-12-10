<script lang="ts">
  /*
   * Discoverable plugin card in the Store tab (DR-0084): displays bundled or
   * generic icon (FR-PLUGIN-081), publisher, capabilities (FR-PLUGIN-085),
   * developer key fingerprint (FR-PLUGIN-080), installed instances (FR-PLUGIN-004),
   * clear update status & direct Review update action (FR-PLUGIN-087), version
   * picker via the shared Select component, and Install / Manage actions.
   */
  import Chip, { type ChipTone } from '@/lib/components/common/Chip.svelte'
  import Select, { type SelectOption } from '@/lib/components/forms/Select.svelte'
  import PluginIcon from './PluginIcon.svelte'
  import type { AvailableUpdate, StorePlugin } from '@/lib/api/plugins'
  import { capabilityLabel } from '@/lib/app/plugins/plugins.svelte'
  import { formatBytes } from '@/lib/utils/format'

  interface Props {
    plugin: StorePlugin
    selectedVersion: string
    /** Available updates for installed instances of this plugin from this index. */
    updates: AvailableUpdate[]
    /** Whether store indexes were checked cleanly without fetch errors. */
    updateChecked: boolean
    online: boolean
    onSelectVersion: (version: string) => void
    onInstall: () => void
    onManage: () => void
    onReviewUpdate: (update: AvailableUpdate) => void
  }

  let {
    plugin,
    selectedVersion,
    updates,
    updateChecked,
    online,
    onSelectVersion,
    onInstall,
    onManage,
    onReviewUpdate,
  }: Props = $props()

  const uid = $props.id()
  const capabilities = $derived(
    plugin.capabilities && plugin.capabilities.length > 0 ? plugin.capabilities : ['automations'],
  )
  const latest = $derived(plugin.versions.at(-1) ?? null)
  const isInstalled = $derived(plugin.installed.length > 0)
  const hasMultipleVersions = $derived(plugin.versions.length > 1)
  const primaryUpdate = $derived(updates[0] ?? null)
  const updateRisk = $derived<'normal' | 'caution' | 'blocked'>(
    updates.some((u) => u.key_mismatch || u.host_unsupported)
      ? 'blocked'
      : updates.some((u) => u.major_bump || u.host_changed)
        ? 'caution'
        : 'normal',
  )
  const updateTone = $derived<ChipTone>(
    updateRisk === 'blocked' ? 'bad' : updateRisk === 'caution' ? 'warn' : 'accent',
  )
  const versionOptions = $derived<SelectOption[]>(
    plugin.versions.map((version) => ({
      value: version.version,
      label: `${version.version} (${formatBytes(version.size)})`,
    })),
  )
</script>

<li class="store-card-wrap">
  <article class="store-card" data-has-update={primaryUpdate ? 'true' : undefined}>
    <div class="store-card-head">
      <PluginIcon icon={plugin.icon} size="md" />
      <div class="store-card-title">
        <div class="store-card-name-row">
          <strong>{plugin.name}</strong>
          {#if isInstalled}
            <Chip tone="good" icon="check">
              Installed as {plugin.installed.map((entry) => entry.name).join(', ')}
            </Chip>
          {/if}
          {#if primaryUpdate}
            <Chip
              tone={updateTone}
              icon={updateRisk === 'normal' ? 'arrow-up-circle' : 'alert-triangle'}
            >
              {#if primaryUpdate.key_mismatch}
                Key mismatch
              {:else if primaryUpdate.host_unsupported}
                Host unsupported
              {:else if updates.length > 1}
                {updates.length} updates available
              {:else if primaryUpdate.major_bump || primaryUpdate.host_changed}
                Major update v{primaryUpdate.current_version} → v{primaryUpdate.latest_version}
              {:else}
                Update v{primaryUpdate.current_version} → v{primaryUpdate.latest_version}
              {/if}
            </Chip>
          {:else if isInstalled && updateChecked}
            <Chip tone="good" icon="check">Latest</Chip>
          {/if}
        </div>
        {#if plugin.publisher || plugin.license}
          <div class="store-card-meta muted small">
            {#if plugin.publisher}<span>by {plugin.publisher}</span>{/if}
            {#if plugin.license}<span>{plugin.license}</span>{/if}
          </div>
        {/if}
      </div>
    </div>

    {#if plugin.summary}
      <p class="small store-card-summary">{plugin.summary}</p>
    {/if}

    <p class="store-card-caps muted small">
      {#each capabilities as cap, index (cap)}
        {#if index > 0}<span aria-hidden="true"> · </span>{/if}
        <span>{capabilityLabel(cap)}</span>
      {/each}
    </p>

    <div class="store-card-footer">
      {#if !isInstalled && hasMultipleVersions}
        <div class="version-picker">
          <label for={`${uid}-version`} class="small muted">Version</label>
          <Select
            id={`${uid}-version`}
            value={selectedVersion}
            ariaLabel="Version"
            options={versionOptions}
            onchange={onSelectVersion}
          />
        </div>
      {:else if primaryUpdate}
        <span class="small update-version-copy">
          v{primaryUpdate.current_version} → v{primaryUpdate.latest_version}
        </span>
      {:else if latest}
        <span class="muted small">
          v{latest.version} · {formatBytes(latest.size)}
        </span>
      {:else}
        <span class="muted small">No releases</span>
      {/if}

      <div class="store-card-actions">
        {#if !isInstalled}
          <button
            type="button"
            class="small"
            disabled={plugin.versions.length === 0 || !online}
            onclick={onInstall}
          >
            Install{' '}<span class="visually-hidden">{plugin.name}</span>
          </button>
        {:else if primaryUpdate}
          <button
            type="button"
            class="small"
            disabled={!online}
            onclick={() => onReviewUpdate(primaryUpdate)}
          >
            Review update{' '}<span class="visually-hidden">for {plugin.name}</span>
          </button>
          <button type="button" class="secondary small" onclick={onManage}>
            Manage{' '}<span class="visually-hidden">{plugin.name}</span>
          </button>
        {:else}
          <button type="button" class="secondary small" onclick={onManage}>
            Manage{' '}<span class="visually-hidden">{plugin.name}</span>
          </button>
        {/if}
      </div>
    </div>
  </article>
</li>

<style>
  .store-card-wrap {
    container-type: inline-size;
    list-style: none;
    display: flex;
  }

  .store-card {
    display: flex;
    flex-direction: column;
    gap: 0.6rem;
    inline-size: 100%;
    padding: 0.95rem 1.05rem;
    border: 1px solid var(--border);
    border-radius: var(--radius-xl, 12px);
    background: var(--surface);
  }

  .store-card[data-has-update='true'] {
    border-color: color-mix(in oklab, var(--accent) 42%, var(--border));
  }

  .store-card-head {
    display: flex;
    align-items: flex-start;
    gap: 0.75rem;
  }

  .store-card-title {
    display: flex;
    flex-direction: column;
    gap: 0.2rem;
    min-inline-size: 0;
    flex: 1;
  }

  .store-card-name-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.4rem;
  }

  .store-card-meta {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.45rem;
  }

  .store-card-summary {
    margin: 0;
    color: var(--text);
    line-height: 1.45;
    flex: 1;
  }

  .store-card-caps {
    margin: 0;
    line-height: 1.4;
  }

  .store-card-footer {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
    margin-block-start: auto;
    padding-block-start: 0.5rem;
    border-block-start: 1px solid var(--border);
  }

  .store-card-actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.4rem;
  }

  .update-version-copy {
    font-weight: 600;
    color: var(--text);
  }

  .version-picker {
    display: flex;
    align-items: center;
    gap: 0.4rem;
  }
</style>
