<script lang="ts">
  /*
   * Inline plugin settings form inside a plugin's Hero card (FR-PLUGIN-018,
   * FR-PLUGIN-030, FR-PLUGIN-031, FR-PLUGIN-035):
   * edits only plugin-defined settings & secrets (validated by both manifest
   * rules and the plugin's optional `planrs:plugin/validation` hook before
   * saving). Sandbox permissions, network grants, limits, and storage live
   * under their own dedicated `PluginInlineSandbox` section.
   */
  import { tick } from 'svelte'
  import PluginSettingsFields from './PluginSettingsFields.svelte'
  import { FieldErrors } from './fieldErrors.svelte'
  import type { FieldProblem, Installation, SettingValue } from '@/lib/api/plugins'
  import {
    initialSettingValue,
    saveInstallation,
    settingsPayload,
  } from '@/lib/app/plugins/plugins.svelte'

  interface Props {
    installation: Installation
    secretKey: boolean
    online: boolean
    onSaved: (installation: Installation) => void
    onClose: () => void
  }

  let { installation, secretKey, online, onSaved, onClose }: Props = $props()

  let form = $state<HTMLFormElement | null>(null)
  let values = $state<Record<string, SettingValue>>({})
  let secretEdits = $state<Record<string, string | null>>({})
  let saving = $state(false)
  let saveError = $state('')
  let problems = $state<FieldProblem[]>([])
  const fieldErrors = new FieldErrors()

  const settings = $derived(installation.manifest.config ?? [])

  const settingProblems = $derived.by(() => {
    const map: Record<string, string> = {}
    for (const problem of problems) {
      if (problem.field.startsWith('settings.')) {
        map[problem.field.slice('settings.'.length)] = problem.message
      } else if (problem.field.startsWith('secrets.')) {
        map[problem.field.slice('secrets.'.length)] = problem.message
      }
    }
    return map
  })

  const unplacedProblems = $derived(
    problems.filter(
      ({ field }) => !field.startsWith('settings.') && !field.startsWith('secrets.'),
    ),
  )

  function seedFromInstallation(inst: Installation): void {
    const nextValues: Record<string, SettingValue> = {}
    for (const setting of inst.manifest.config ?? []) {
      nextValues[setting.key] = initialSettingValue(setting, inst.settings[setting.key])
    }
    values = nextValues
    secretEdits = {}
    saveError = ''
    problems = []
    fieldErrors.clear()
  }

  let seededKey = ''
  $effect(() => {
    const nextKey = `${installation.id}:${installation.revision}`
    if (nextKey === seededKey) return
    seededKey = nextKey
    seedFromInstallation(installation)
  })

  function secretsPayload(): Record<string, string | null> {
    const payload: Record<string, string | null> = {}
    for (const [key, value] of Object.entries(secretEdits)) {
      if (value === null || value !== '') payload[key] = value
    }
    return payload
  }

  function clearServerProblem(event: Event): void {
    const name = (event.target as HTMLInputElement | null)?.name
    if (!name || problems.length === 0 || !name.startsWith('setting:')) return
    const key = name.slice('setting:'.length)
    problems = problems.filter(
      ({ field }) =>
        field !== `settings.${key}` && field !== `secrets.${key}` && field !== 'settings',
    )
  }

  async function submit(event: SubmitEvent): Promise<void> {
    event.preventDefault()
    if (!form || saving || !online) return
    saveError = ''
    problems = []
    if (!fieldErrors.check(form)) return
    saving = true
    const secrets = secretsPayload()
    const outcome = await saveInstallation(installation.id, {
      settings: settingsPayload(settings, values),
      ...(Object.keys(secrets).length > 0 ? { secrets } : {}),
    })
    saving = false
    if (outcome.ok) {
      seededKey = `${outcome.installation.id}:${outcome.installation.revision}`
      seedFromInstallation(outcome.installation)
      onSaved(outcome.installation)
      return
    }
    problems = outcome.problems
    saveError = outcome.problems.length > 0 ? '' : outcome.message
    await tick()
    const first = form?.querySelector<HTMLElement>('[aria-invalid="true"]')
    first?.focus()
  }
</script>

<form
  class="inline-settings-form"
  aria-label={`Settings of ${installation.alias}`}
  novalidate
  bind:this={form}
  onsubmit={(event) => void submit(event)}
  oninput={clearServerProblem}
  onchange={clearServerProblem}
  {@attach fieldErrors.attach}
>
  {#if settings.length > 0}
    <PluginSettingsFields
      {settings}
      bind:values
      bind:secretEdits
      secretsSet={installation.secrets}
      errors={fieldErrors.shown}
      problems={settingProblems}
      {secretKey}
      inline
    />
  {:else}
    <p class="muted small inline-settings-empty">This plugin has no configurable settings.</p>
  {/if}

  {#if saveError}
    <p class="error small inline-settings-error" role="alert">{saveError}</p>
  {/if}
  {#if unplacedProblems.length > 0}
    <div class="error small inline-settings-error" role="alert">
      {#each unplacedProblems as problem, index (index)}
        <p>{problem.message}</p>
      {/each}
    </div>
  {/if}

  {#if settings.length > 0}
    <div class="inline-settings-actions">
      <button type="submit" class="small" disabled={saving || !online}>
        {saving ? 'Saving' : 'Save settings'}
      </button>
      <button
        type="button"
        class="secondary small"
        disabled={saving}
        onclick={() => {
          seedFromInstallation(installation)
          onClose()
        }}
      >
        Close
      </button>
    </div>
  {/if}

  <p class="visually-hidden" aria-live="polite">{fieldErrors.announcement}</p>
</form>

<style>
  .inline-settings-form {
    display: flex;
    flex-direction: column;
    gap: 0.85rem;
  }

  .inline-settings-empty,
  .inline-settings-error,
  .inline-settings-error p {
    margin: 0;
  }

  .inline-settings-actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.5rem;
    padding-block-start: 0.2rem;
  }
</style>
