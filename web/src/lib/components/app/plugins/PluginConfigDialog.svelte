<script lang="ts" module>
  import type { AvailableUpdate, Installation, StorePlugin } from '@/lib/api/plugins'

  /** What the dialog configures: a version to install, an installation to edit, or an update to review. */
  export type ConfigTarget =
    | { kind: 'install'; indexId: string; plugin: StorePlugin; version: string }
    | { kind: 'edit'; installation: Installation }
    | { kind: 'update'; installation: Installation; update: AvailableUpdate }
</script>

<script lang="ts">
  /*
   * FR-PLUGIN-010, FR-PLUGIN-016, FR-PLUGIN-030, FR-PLUGIN-031, FR-PLUGIN-080,
   * FR-PLUGIN-083, FR-PLUGIN-084: inspects a store version or candidate update
   * (verifying its developer ed25519 signature, computing API/manifest breaking
   * changes before updating), then configures alias, settings, grants, and
   * limits in a native modal <dialog>.
   */
  import { onMount, tick, untrack } from 'svelte'
  import Chip from '@/lib/components/common/Chip.svelte'
  import Icon from '@/lib/components/common/Icon.svelte'
  import Select, { type SelectOption } from '@/lib/components/forms/Select.svelte'
  import PluginIcon from './PluginIcon.svelte'
  import PluginSettingsFields from './PluginSettingsFields.svelte'
  import { FieldErrors } from './fieldErrors.svelte'
  import {
    type CompatibilityChange,
    type FieldProblem,
    type Grant,
    type Inspection,
    LIMIT_MAXIMA,
    type Limits,
    type NumericLimitKey,
    type PluginFunction,
    type PluginTrigger,
    type SettingValue,
    type UpdateInspection,
  } from '@/lib/api/plugins'
  import {
    ALIAS_PATTERN,
    type SaveOutcome,
    aliasFor,
    capabilityLabel,
    grantFromUrl,
    grantLabel,
    initialSettingValue,
    inspectUpdateVersion,
    inspectVersion,
    installPlugin,
    isBroadWildcardGrant,
    requestedDestinations,
    requestedLimits,
    sameGrant,
    saveInstallation,
    settingsPayload,
    upgradePlugin,
  } from '@/lib/app/plugins/plugins.svelte'
  import { flowTypeLabel } from '@/lib/models/automations/flowTypes'

  const SCHEME_OPTIONS: SelectOption[] = [
    { value: 'https', label: 'https' },
    { value: 'http', label: 'http' },
  ]

  interface Props {
    target: ConfigTarget
    /** Whether the server can store secrets (FR-PLUGIN-032). */
    secretKey: boolean
    /** Aliases other installations have. */
    takenAliases: readonly string[]
    onclose: () => void
    ondone: (installation: Installation) => void
  }

  let { target, secretKey, takenAliases, onclose, ondone }: Props = $props()

  const uid = $props.id()
  const titleId = `${uid}-title`
  const discardNoteId = `${uid}-discard-note`
  const loadingId = `${uid}-loading`
  const grantHelpId = `${uid}-grant-help`

  let dialog = $state<HTMLDialogElement | null>(null)
  let form = $state<HTMLFormElement | null>(null)
  let discardButton = $state<HTMLButtonElement | null>(null)

  let inspection = $state<Inspection | null>(null)
  let updateInspection = $state<UpdateInspection | null>(null)
  let inspectError = $state('')
  let ready = $state(false)

  const installing = $derived(target.kind === 'install')
  const updating = $derived(target.kind === 'update')
  const editing = $derived(target.kind === 'edit')
  const activeInspection = $derived<Inspection | null>(updating ? updateInspection : inspection)
  const compatibility = $derived(updating ? (updateInspection?.compatibility ?? null) : null)

  /** The version is being downloaded and inspected. */
  const loading = $derived((installing || updating) && !activeInspection && !inspectError)
  const manifest = $derived(
    target.kind === 'edit' ? target.installation.manifest : (activeInspection?.manifest ?? null),
  )
  const functions = $derived<PluginFunction[]>(
    target.kind === 'edit' ? target.installation.functions : (activeInspection?.functions ?? []),
  )
  const triggers = $derived<PluginTrigger[]>(
    target.kind === 'edit' ? target.installation.triggers : (activeInspection?.triggers ?? []),
  )
  const backgroundRequest = $derived(manifest?.sandbox?.background ?? null)
  const settings = $derived(manifest?.config ?? [])
  const capabilities = $derived.by(() => {
    if (target.kind === 'edit') {
      return target.installation.capabilities ?? manifest?.plugin.capabilities ?? []
    }
    if (activeInspection?.capabilities && activeInspection.capabilities.length > 0) {
      return activeInspection.capabilities
    }
    if (manifest?.plugin.capabilities && manifest.plugin.capabilities.length > 0) {
      return manifest.plugin.capabilities
    }
    const inferred: string[] = []
    if (functions.length > 0 || triggers.length > 0) inferred.push('automations')
    if (backgroundRequest) inferred.push('background')
    if (triggers.length > 0) inferred.push('triggers')
    return inferred
  })
  const icon = $derived(
    manifest?.plugin.icon ??
      (target.kind === 'install'
        ? (target.plugin.icon ?? null)
        : (target.installation.icon ?? null)),
  )
  const title = $derived(
    target.kind === 'edit'
      ? `${target.installation.name} settings`
      : target.kind === 'update'
        ? `Update ${target.installation.name} to ${target.update.latest_version}`
        : `Install ${target.plugin.name} ${target.version}`,
  )

  const developerKey = $derived(
    activeInspection?.public_key ||
      (target.kind === 'install'
        ? (target.plugin.public_key ?? '')
        : (target.installation.public_key ?? '')),
  )
  const developerFingerprint = $derived(
    activeInspection?.public_key_fingerprint ||
      (target.kind === 'install'
        ? (target.plugin.public_key_fingerprint ?? '')
        : (target.installation.public_key_fingerprint ?? '')),
  )

  const breakingChanges = $derived<CompatibilityChange[]>(
    compatibility?.changes.filter((change) => change.severity === 'breaking') ?? [],
  )
  const warningChanges = $derived<CompatibilityChange[]>(
    compatibility?.changes.filter((change) => change.severity === 'warning') ?? [],
  )
  const infoChanges = $derived<CompatibilityChange[]>(
    compatibility?.changes.filter((change) => change.severity === 'info') ?? [],
  )

  let alias = $state('')
  let enabled = $state(true)
  let expectedPublicKey = $state('')
  let acknowledgeBreaking = $state(false)
  let keyCopied = $state(false)
  let values = $state<Record<string, SettingValue>>({})
  let secretEdits = $state<Record<string, string | null>>({})
  /** Whether each destination the manifest asks for is granted, by its place. */
  let granted = $state<boolean[]>([])
  interface ExtraGrant {
    scheme: string
    host: string
    port: number | ''
    allow_private: boolean
  }
  let extras = $state<ExtraGrant[]>([])
  /** Native `switch` attribute with graceful checkbox fallback (`switch` guide). */
  const switchAttribute: Record<string, string> = { switch: '' }

  let backgroundAllowed = $state(false)
  let limits = $state<Record<NumericLimitKey, number | ''>>({
    memory_mib: '',
    call_timeout_ms: '',
    requests_per_call: '',
    storage_bytes: '',
    background_requests_per_minute: '',
    background_events_per_minute: '',
  })

  const fieldErrors = new FieldErrors()
  let problems = $state<FieldProblem[]>([])
  let saveError = $state('')
  let saving = $state(false)
  let confirmingDiscard = $state(false)
  let initial = ''

  const destinations = $derived(requestedDestinations(manifest, values))
  const expectedKeyState = $derived.by<'empty' | 'match' | 'mismatch'>(() => {
    const trimmed = expectedPublicKey.trim()
    if (!trimmed) return 'empty'
    if (!developerKey) return 'mismatch'
    return trimmed === developerKey.trim() ? 'match' : 'mismatch'
  })

  function snapshot(): string {
    return JSON.stringify({
      alias,
      enabled,
      expectedPublicKey,
      acknowledgeBreaking,
      values,
      secretEdits,
      granted,
      extras,
      backgroundAllowed,
      limits,
    })
  }
  const dirty = $derived(ready && snapshot() !== initial)

  function isNewDestination(grant: Grant | null): boolean {
    if (target.kind !== 'update' || !grant) return false
    return !target.installation.grants.some((existing) => sameGrant(existing, grant))
  }

  function fill(): void {
    const current = target.kind === 'edit' || target.kind === 'update' ? target.installation : null
    values = {}
    for (const setting of settings) {
      if (setting.kind === 'secret') continue
      values[setting.key] = initialSettingValue(setting, current?.settings[setting.key])
    }
    const asked = requestedDestinations(manifest, values)
    const askedLimits = requestedLimits(manifest?.sandbox)
    if (current) {
      const hadBackground = Boolean(current.manifest.sandbox?.background)
      const hasBackground = Boolean(manifest?.sandbox?.background)
      granted = asked.map(({ grant }) =>
        grant ? current.grants.some((entry) => sameGrant(entry, grant)) : false,
      )
      extras = current.grants
        .filter((entry) => !asked.some(({ grant }) => grant && sameGrant(entry, grant)))
        .map((entry) => ({ ...entry, port: entry.port ?? '' }))
      backgroundAllowed = hasBackground ? current.limits.background_allowed : false
      limits = {
        memory_mib: current.limits.memory_mib,
        call_timeout_ms: current.limits.call_timeout_ms,
        requests_per_call: current.limits.requests_per_call,
        storage_bytes: current.limits.storage_bytes,
        background_requests_per_minute:
          !hadBackground && hasBackground
            ? askedLimits.background_requests_per_minute
            : current.limits.background_requests_per_minute,
        background_events_per_minute:
          !hadBackground && hasBackground
            ? askedLimits.background_events_per_minute
            : current.limits.background_events_per_minute,
      }
      alias = current.alias
      enabled = current.enabled
    } else {
      granted = asked.map(() => true)
      backgroundAllowed = askedLimits.background_allowed
      limits = {
        memory_mib: askedLimits.memory_mib,
        call_timeout_ms: askedLimits.call_timeout_ms,
        requests_per_call: askedLimits.requests_per_call,
        storage_bytes: askedLimits.storage_bytes,
        background_requests_per_minute: askedLimits.background_requests_per_minute,
        background_events_per_minute: askedLimits.background_events_per_minute,
      }
      alias = target.kind === 'install' ? aliasFor(target.plugin.id, takenAliases) : ''
    }
    acknowledgeBreaking = false
    expectedPublicKey = ''
    initial = snapshot()
    ready = true
  }

  /**
   * dialog: the first field takes the focus (the alias when installing,
   * else the first setting or acknowledgement), not whatever `showModal()`
   * found first.
   */
  function focusFirstField(): void {
    form
      ?.querySelector<HTMLElement>(':is(input, select, textarea, button):not(:disabled)')
      ?.focus()
  }

  // An installation's form is there from the start, so opening it moves the
  // focus to its first field once and no control under the focus goes away.
  untrack(() => {
    if (target.kind === 'edit') fill()
  })

  onMount(() => {
    const opener = document.activeElement
    dialog?.showModal()
    if (target.kind === 'edit') {
      focusFirstField()
    } else if (target.kind === 'install') {
      const { indexId, plugin, version } = target
      inspectVersion(indexId, plugin.id, version)
        .then(async (answer) => {
          inspection = answer
          if (answer.problems.length === 0 && answer.manifest) {
            fill()
            await tick()
            focusFirstField()
          }
        })
        .catch((error: unknown) => {
          inspectError = error instanceof Error ? error.message : String(error)
        })
    } else {
      const { installation, update } = target
      inspectUpdateVersion(installation.id, update.index_id, update.latest_version)
        .then(async (answer) => {
          updateInspection = answer
          if (answer.problems.length === 0 && answer.manifest) {
            fill()
            await tick()
            focusFirstField()
          }
        })
        .catch((error: unknown) => {
          inspectError = error instanceof Error ? error.message : String(error)
        })
    }
    return () => {
      // Unmounted while open: give focus back as `close()` would.
      const active = document.activeElement
      if (
        opener instanceof HTMLElement &&
        opener.isConnected &&
        (active === null || active === document.body)
      )
        opener.focus()
    }
  })

  /** Closes unless it holds changes; then asks first (dialog: closedby none). */
  async function requestClose(): Promise<void> {
    if (!dirty || confirmingDiscard) {
      if (!dirty) onclose()
      return
    }
    confirmingDiscard = true
    await tick()
    discardButton?.focus()
  }

  function onCancel(event: Event): void {
    if (event.target !== dialog) return
    event.preventDefault()
    void requestClose()
  }

  function onNativeClose(): void {
    // A repeated Escape may close it without a cancelable request: keep it
    // open while it holds changes.
    if (dirty && dialog?.isConnected) {
      dialog.showModal()
      confirmingDiscard = true
      void tick().then(() => discardButton?.focus())
    } else onclose()
  }

  async function copyDeveloperKey(): Promise<void> {
    if (!developerKey || !navigator.clipboard) return
    try {
      await navigator.clipboard.writeText(developerKey)
      keyCopied = true
      setTimeout(() => {
        keyCopied = false
      }, 2000)
    } catch {
      // Clipboard may be unavailable in restricted contexts.
    }
  }

  const problemsByField = $derived.by(() => {
    const settingsProblems: Record<string, string> = {}
    const others: Record<string, string> = {}
    const general: string[] = []
    const keys = new Set(settings.map((setting) => setting.key))
    for (const { field, message } of problems) {
      const key = field.replace(/^(settings|secrets)\./, '')
      if (keys.has(key)) settingsProblems[key] = message
      else if (
        field === 'alias' ||
        field === 'expected_public_key' ||
        field === 'acknowledge_breaking' ||
        field.startsWith('limits.')
      ) {
        others[field] = message
      } else {
        general.push(field ? `${field}: ${message}` : message)
      }
    }
    return { settings: settingsProblems, others, general }
  })

  /** Whether the server's problem at `field` is about the control named `name`. */
  function problemAt(field: string, name: string): boolean {
    if (name === 'alias' || name === 'expected_public_key' || name === 'acknowledge_breaking') {
      return field === name
    }
    if (name.startsWith('setting:')) {
      return field.replace(/^(settings|secrets)\./, '') === name.slice('setting:'.length)
    }
    if (name.startsWith('limit:')) return field === `limits.${name.slice('limit:'.length)}`
    return false
  }

  /**
   * forms: a field the server refused stops saying so once it is edited;
   * the next save checks it again.
   */
  function clearServerProblem(event: Event): void {
    const name = (event.target as HTMLInputElement | null)?.name
    if (!name || problems.length === 0) return
    if (problems.some(({ field }) => problemAt(field, name))) {
      problems = problems.filter(({ field }) => !problemAt(field, name))
    }
  }

  function normalizeExtraHostInput(extra: ExtraGrant): void {
    const trimmed = extra.host.trim()
    if (!/^https?:\/\//i.test(trimmed)) return
    const parsed = grantFromUrl(trimmed)
    if (!parsed) return
    extra.scheme = parsed.scheme
    extra.host = parsed.host
    extra.port = parsed.port === null ? '' : parsed.port
  }

  function grants(): Grant[] {
    const chosen: Grant[] = []
    destinations.forEach(({ grant }, index) => {
      if (grant && granted[index]) chosen.push(grant)
    })
    for (const extra of extras) {
      const raw = extra.host.trim()
      if (raw === '') continue
      const fromUrl = /^https?:\/\//i.test(raw) ? grantFromUrl(raw) : null
      if (fromUrl) {
        chosen.push({
          ...fromUrl,
          port: extra.port === '' ? fromUrl.port : Number(extra.port),
          allow_private: extra.allow_private,
        })
        continue
      }
      chosen.push({
        scheme: extra.scheme,
        host: raw.toLowerCase(),
        port: extra.port === '' ? null : Number(extra.port),
        allow_private: extra.allow_private,
      })
    }
    return chosen.filter(
      (grant, index) => chosen.findIndex((other) => sameGrant(other, grant)) === index,
    )
  }

  function limitsPayload(): Limits {
    const fallback = requestedLimits(manifest?.sandbox)
    const pick = (key: NumericLimitKey): number => {
      const value = limits[key]
      return value === '' ? fallback[key] : Math.min(Number(value), LIMIT_MAXIMA[key])
    }
    return {
      memory_mib: pick('memory_mib'),
      call_timeout_ms: pick('call_timeout_ms'),
      requests_per_call: pick('requests_per_call'),
      storage_bytes: pick('storage_bytes'),
      background_allowed: backgroundRequest ? backgroundAllowed : false,
      background_requests_per_minute: pick('background_requests_per_minute'),
      background_events_per_minute: pick('background_events_per_minute'),
    }
  }

  function secretsPayload(): Record<string, string | null> {
    const payload: Record<string, string | null> = {}
    for (const [key, value] of Object.entries(secretEdits)) {
      if (value === null || value !== '') payload[key] = value
    }
    return payload
  }

  async function submit(event: SubmitEvent): Promise<void> {
    event.preventDefault()
    if (!form || saving) return
    saveError = ''
    problems = []
    if (installing && expectedKeyState === 'mismatch') {
      problems = [
        {
          field: 'expected_public_key',
          message: 'The entered developer public key does not match this plugin’s signing key.',
        },
      ]
      await tick()
      form.querySelector<HTMLElement>('[name="expected_public_key"]')?.focus()
      return
    }
    if (!fieldErrors.check(form)) return
    saving = true
    let outcome: SaveOutcome
    if (target.kind === 'install') {
      const secrets: Record<string, string> = {}
      for (const [key, value] of Object.entries(secretsPayload())) {
        if (value !== null) secrets[key] = value
      }
      const trimmedExpected = expectedPublicKey.trim()
      outcome = await installPlugin({
        index_id: target.indexId,
        plugin_id: target.plugin.id,
        version: target.version,
        alias: alias.trim(),
        ...(trimmedExpected ? { expected_public_key: trimmedExpected } : {}),
        settings: settingsPayload(settings, values),
        secrets,
        grants: grants(),
        limits: limitsPayload(),
        enabled,
      })
    } else if (target.kind === 'update') {
      outcome = await upgradePlugin(target.installation.id, {
        index_id: target.update.index_id,
        version: target.update.latest_version,
        settings: settingsPayload(settings, values),
        secrets: secretsPayload(),
        grants: grants(),
        limits: limitsPayload(),
        acknowledge_breaking: acknowledgeBreaking,
      })
    } else {
      outcome = await saveInstallation(target.installation.id, {
        settings: settingsPayload(settings, values),
        secrets: secretsPayload(),
        grants: grants(),
        limits: limitsPayload(),
      })
    }
    saving = false
    if (outcome.ok) {
      initial = snapshot()
      ondone(outcome.installation)
      return
    }
    problems = outcome.problems
    saveError = outcome.problems.length > 0 ? '' : outcome.message
    // forms: focus the first field the server refused, else the summary.
    await tick()
    const first = form?.querySelector<HTMLElement>('[aria-invalid="true"]')
    if (first) first.focus()
    else form?.querySelector<HTMLElement>('.plugin-save-error')?.focus()
  }

  function signature(fn: PluginFunction): string {
    const params = fn.params
      .map((param) => `${param.name}: ${flowTypeLabel(param.type)}`)
      .join(', ')
    return `${fn.name}(${params}) → ${flowTypeLabel(fn.returns)}`
  }

  function triggerFields(
    trigger: PluginTrigger,
  ): Array<{ name: string; type: string; about?: string }> {
    if (trigger.payload.type !== 'record') return []
    return Object.entries(trigger.payload.fields).map(([name, fieldType]) => ({
      name,
      type: flowTypeLabel(fieldType),
      about: trigger.fields?.[name],
    }))
  }

  function categoryBadge(category: CompatibilityChange['category']): string {
    switch (category) {
      case 'api':
        return 'API'
      case 'host':
        return 'Host'
      case 'capability':
        return 'Capability'
      case 'config':
        return 'Settings'
      case 'sandbox':
        return 'Permissions'
      case 'version':
        return 'Version'
    }
  }

  const LIMIT_FIELDS: Array<{ key: NumericLimitKey; label: string; min: number; hint: string }> = [
    { key: 'memory_mib', label: 'Memory per call (MiB)', min: 1, hint: 'At most 64 MiB.' },
    { key: 'call_timeout_ms', label: 'Time per call (milliseconds)', min: 1, hint: 'At most 30,000 ms.' },
    { key: 'requests_per_call', label: 'Web requests per call', min: 0, hint: 'At most 16.' },
    { key: 'storage_bytes', label: 'Storage (bytes)', min: 0, hint: 'At most 1 MiB (1,048,576 bytes).' },
  ]

  const BACKGROUND_LIMIT_FIELDS: Array<{
    key: 'background_requests_per_minute' | 'background_events_per_minute'
    label: string
    min: number
    hint: string
  }> = [
    {
      key: 'background_requests_per_minute',
      label: 'Background web requests per minute',
      min: 0,
      hint: 'Rolling 60-second budget for background HTTP requests. At most 120.',
    },
    {
      key: 'background_events_per_minute',
      label: 'Background trigger events per minute',
      min: 0,
      hint: 'Rolling 60-second budget for emitted automation triggers. At most 120.',
    },
  ]

  function limitInvalid(key: NumericLimitKey): 'true' | 'false' {
    return fieldErrors.shown[`limit:${key}`] || problemsByField.others[`limits.${key}`]
      ? 'true'
      : 'false'
  }
</script>

{#snippet fieldError(name: string, id: string, server?: string)}
  {#if fieldErrors.shown[name] || server}
    <p {id} class="error small plugin-field-error">
      <span class="visually-hidden">Error:</span>{' '}{fieldErrors.shown[name] ?? server}
    </p>
  {/if}
{/snippet}

<!-- While it loads, the dialog is described by what it is doing, so opening
     it says so (a live region shown with its text is not read reliably). -->
<dialog
  bind:this={dialog}
  class="plugin-dialog"
  aria-labelledby={titleId}
  aria-describedby={loading ? loadingId : undefined}
  closedby="none"
  oncancel={onCancel}
  onclose={onNativeClose}
>
  <header class="plugin-dialog-header">
    <PluginIcon {icon} size="lg" />
    <div class="plugin-dialog-heading">
      <h1 id={titleId} class="plugin-dialog-title">{title}</h1>
      <div class="plugin-dialog-pills">
        {#if target.kind === 'update'}
          <span class="dialog-pill version-pill">
            v{target.installation.version} → v{target.update.latest_version}
          </span>
        {:else if target.kind === 'edit'}
          <span class="dialog-pill version-pill">v{target.installation.version}</span>
          <code class="dialog-alias">{target.installation.alias}</code>
        {:else}
          <span class="dialog-pill version-pill">v{target.version}</span>
        {/if}
        {#each capabilities as cap (cap)}
          <span class="dialog-pill cap-pill">{capabilityLabel(cap)}</span>
        {/each}
      </div>
    </div>
  </header>

  {#if loading}
    <p id={loadingId} class="muted" role="status">
      {updating
        ? 'Downloading update, verifying developer signature, and checking API compatibility'
        : 'Downloading and checking the plugin'}
    </p>
  {:else if inspectError}
    <p class="error" role="alert">
      {updating
        ? `This update could not be inspected: ${inspectError}`
        : `This version could not be inspected: ${inspectError}`}
    </p>
  {:else if activeInspection && (activeInspection.problems.length > 0 || !activeInspection.manifest)}
    <div class="error plugin-refused" role="alert">
      <strong>
        {updating ? 'This update cannot be applied:' : 'This version cannot be installed:'}
      </strong>
      <ul>
        {#each activeInspection.problems as problem, index (index)}
          <li>{problem}</li>
        {/each}
        {#if activeInspection.problems.length === 0}<li>It has no readable manifest.</li>{/if}
      </ul>
    </div>
  {/if}

  {#if ready}
    {#if manifest?.plugin.summary}
      <p class="muted plugin-dialog-summary">{manifest.plugin.summary}</p>
    {/if}

    <!-- FR-PLUGIN-080: Developer signature & pinned key visibility -->
    {#if (installing || updating) && developerKey}
      <section class="signature-panel" aria-label="Developer signature">
        <div class="signature-head">
          <Icon name="shield" size={16} />
          <strong>
            {updating
              ? 'Signature matches the installed developer key'
              : 'Developer signature verified'}
          </strong>
          {#if developerFingerprint}
            <code class="signature-fp">{developerFingerprint}</code>
          {/if}
        </div>
        <div class="signature-key-row">
          <code class="signature-full-key">{developerKey}</code>
          <button type="button" class="secondary small" onclick={() => void copyDeveloperKey()}>
            <Icon name={keyCopied ? 'check' : 'copy'} size={13} />
            <span>{keyCopied ? 'Copied' : 'Copy key'}</span>
          </button>
        </div>
      </section>
    {/if}

    <!-- FR-PLUGIN-083: Pre-update API & manifest compatibility diff & breaking changes alert -->
    {#if updating && compatibility}
      {#if compatibility.has_breaking}
        <section class="compat-alert compat-breaking" role="alert">
          <div class="compat-head">
            <Icon name="alert-triangle" size={18} />
            <div>
              <h2>Breaking changes detected</h2>
              <p class="small">
                Updating from v{compatibility.from_version} to v{compatibility.to_version} has
                breaking API or manifest changes that may affect existing automations or settings.
              </p>
            </div>
          </div>
          <ul class="compat-list">
            {#each breakingChanges as change, idx (idx)}
              <li>
                <span class="compat-cat">{categoryBadge(change.category)}</span>
                <span>{change.message}</span>
              </li>
            {/each}
          </ul>
        </section>
      {:else}
        <section class="compat-alert compat-ok" role="status">
          <div class="compat-head">
            <Icon name="check" size={16} />
            <strong>
              No breaking API or manifest changes detected (v{compatibility.from_version} → v{compatibility.to_version}).
            </strong>
          </div>
        </section>
      {/if}

      {#if warningChanges.length > 0}
        <section class="compat-alert compat-warning">
          <div class="compat-head">
            <Icon name="alert-circle" size={16} />
            <strong>Permissions and behavior notices ({warningChanges.length})</strong>
          </div>
          <ul class="compat-list">
            {#each warningChanges as change, idx (idx)}
              <li>
                <span class="compat-cat">{categoryBadge(change.category)}</span>
                <span>{change.message}</span>
              </li>
            {/each}
          </ul>
        </section>
      {/if}

      {#if infoChanges.length > 0}
        <details class="compat-info">
          <summary>What's new in v{compatibility.to_version} ({infoChanges.length})</summary>
          <ul class="compat-list">
            {#each infoChanges as change, idx (idx)}
              <li>
                <span class="compat-cat">{categoryBadge(change.category)}</span>
                <span>{change.message}</span>
              </li>
            {/each}
          </ul>
        </details>
      {/if}
    {/if}

    <!-- FR-PLUGIN-090, FR-PLUGIN-092: Transparent disclosure of single persistent background activity & triggers -->
    {#if backgroundRequest}
      <section class="background-disclosure" aria-label="Persistent background activity disclosure">
        <div class="background-disclosure-head">
          <Icon name="bolt" size={16} />
          <strong>Runs one persistent background activity on the server</strong>
        </div>
        <p class="small background-disclosure-summary">{backgroundRequest.summary}</p>
        {#if triggers.length > 0}
          <details class="plugin-triggers" open={installing || updating}>
            <summary>Automation triggers it can emit ({triggers.length})</summary>
            <ul>
              {#each triggers as trigger (trigger.name)}
                {@const fields = triggerFields(trigger)}
                <li>
                  <div class="trigger-sig-row">
                    <code>
                      {alias || 'alias'}.{trigger.name}{#if trigger.params && trigger.params.length > 0}({trigger.params
                          .map((p) => `${p.name}: ${flowTypeLabel(p.type)}`)
                          .join(', ')}){/if}
                    </code>
                    {#if trigger.about}
                      <span class="muted small">{trigger.about}</span>
                    {/if}
                  </div>
                  {#if fields.length > 0}
                    <pre class="trigger-fields-schema"><code><span class="schema-brace">{'{\n'}</span>{#each fields as field, index (field.name)}{#if field.about}<span class="schema-doc">  // {field.about}{'\n'}</span>{/if}  <span class="schema-key">{field.name}</span><span class="schema-brace">: </span><span class="schema-type">{field.type}</span>{#if index < fields.length - 1}<span class="schema-brace">,</span>{/if}{'\n'}{/each}<span class="schema-brace">{'}'}</span></code></pre>
                  {/if}
                </li>
              {/each}
            </ul>
          </details>
        {/if}
      </section>
    {/if}

    {#if functions.length > 0}
      <details class="plugin-functions" open={installing}>
        <summary>What automations can call ({functions.length})</summary>
        <ul>
          {#each functions as fn (fn.name)}
            <li>
              <code>{signature(fn)}</code>
              <span class="plugin-kind">{fn.kind === 'command' ? 'acts (Call action)' : 'reads'}</span>
              {#if fn.about}<span class="muted small">{fn.about}</span>{/if}
            </li>
          {/each}
        </ul>
      </details>
    {/if}

    <form
      bind:this={form}
      class="plugin-config-form"
      aria-labelledby={titleId}
      novalidate
      onsubmit={(event) => void submit(event)}
      oninput={clearServerProblem}
      {@attach fieldErrors.attach}
    >
      {#if installing}
        <div class="plugin-field">
          <label for={`${uid}-alias`}>Alias <span aria-hidden="true">*</span></label>
          <span id={`${uid}-alias-help`} class="muted small">
            How automations call it: <code>{alias || 'alias'}.function(args)</code>. Lower-case letters,
            digits, and _, at most 32.
          </span>
          <input
            id={`${uid}-alias`}
            name="alias"
            data-label="the alias"
            data-hint="The alias starts with a lower-case letter, then lower-case letters, digits, or _, at most 32."
            required
            pattern={ALIAS_PATTERN}
            maxlength="32"
            autocomplete="off"
            autocapitalize="none"
            autocorrect="off"
            spellcheck="false"
            bind:value={alias}
            aria-invalid={fieldErrors.shown.alias || problemsByField.others.alias ? 'true' : 'false'}
            aria-describedby={[
              `${uid}-alias-help`,
              fieldErrors.shown.alias || problemsByField.others.alias ? `${uid}-alias-error` : '',
            ]
              .filter(Boolean)
              .join(' ')}
          />
          {@render fieldError('alias', `${uid}-alias-error`, problemsByField.others.alias)}
        </div>

        {#if developerKey}
          <div class="plugin-field">
            <label for={`${uid}-expected-key`}>Verify developer public key (optional)</label>
            <span id={`${uid}-expected-key-help`} class="muted small">
              Paste the key published by the plugin developer to confirm it matches before pinning it
              for future updates.
            </span>
            <input
              id={`${uid}-expected-key`}
              name="expected_public_key"
              data-label="the expected developer public key"
              autocomplete="off"
              autocapitalize="none"
              autocorrect="off"
              spellcheck="false"
              placeholder="Optional base64 ed25519 public key"
              bind:value={expectedPublicKey}
              aria-invalid={expectedKeyState === 'mismatch' ||
              problemsByField.others.expected_public_key
                ? 'true'
                : 'false'}
              aria-describedby={`${uid}-expected-key-help`}
            />
            {#if expectedKeyState === 'match'}
              <p class="small key-match-ok">
                <Icon name="check" size={14} /> Matches the developer's signing key.
              </p>
            {:else if expectedKeyState === 'mismatch'}
              <p class="error small plugin-field-error">
                <span class="visually-hidden">Error:</span> Does not match this plugin's signing key.
              </p>
            {:else if problemsByField.others.expected_public_key}
              {@render fieldError(
                'expected_public_key',
                `${uid}-expected-key-error`,
                problemsByField.others.expected_public_key,
              )}
            {/if}
          </div>
        {/if}
      {/if}

      {#if settings.length > 0}
        <PluginSettingsFields
          {settings}
          bind:values
          bind:secretEdits
          secretsSet={target.kind === 'edit' || target.kind === 'update'
            ? target.installation.secrets
            : {}}
          errors={fieldErrors.shown}
          problems={problemsByField.settings}
          {secretKey}
        />
      {/if}

      <!-- FR-PLUGIN-016: what it may reach, granted one by one. -->
      <fieldset class="plugin-fieldset">
        <legend>Network</legend>
        {#if destinations.length === 0 && extras.length === 0}
          <p class="muted small">It asks for no web destination.</p>
        {/if}
        {#each destinations as destination, index (index)}
          <div class="plugin-checkbox">
            <input
              id={`${uid}-dest-${index}`}
              type="checkbox"
              bind:checked={granted[index]}
              disabled={!destination.grant}
            />
            <label for={`${uid}-dest-${index}`}>
              {destination.grant ? grantLabel(destination.grant) : destination.source}
              {#if isNewDestination(destination.grant)}
                <Chip tone="warn" size="sm">New</Chip>
              {/if}
              {#if !destination.grant}<span class="muted small">(set it first)</span>{/if}
            </label>
          </div>
          {#if isBroadWildcardGrant(destination.grant)}
            <p class="muted small wildcard-grant-note">
              Matches any public domain and subdomain over {destination.grant?.scheme}. Private,
              loopback, link-local, and cloud metadata addresses stay refused. You can uncheck this
              and add narrower grants (such as <code>*.example.com</code>) below.
            </p>
          {/if}
        {/each}
        {#if extras.length > 0}
          <!-- Above the rows, so autofill popovers do not cover it. -->
          <p id={grantHelpId} class="muted small plugin-grant-help">
            Enter a lower-case host such as <code>api.example.com</code>, <code>*.example.com</code>
            (matches the domain and all its subdomains), or <code>*</code> (any domain), or paste a
            full <code>http(s)://</code> URL. Without a port, the scheme's default is used: 443 for
            https, 80 for http.
          </p>
        {/if}
        {#each extras as extra, index (index)}
          <fieldset class="plugin-grant-row">
            <legend class="visually-hidden">Added destination {index + 1}</legend>
            <label for={`${uid}-grant-${index}-scheme`}>Scheme</label>
            <Select
              id={`${uid}-grant-${index}-scheme`}
              value={extra.scheme}
              ariaLabel="Scheme"
              options={SCHEME_OPTIONS}
              onchange={(next) => (extra.scheme = next)}
            />
            <label for={`${uid}-grant-${index}-host`}>Host</label>
            <input
              id={`${uid}-grant-${index}-host`}
              name={`grant:${index}:host`}
              data-label="the host"
              data-hint="Enter a lower-case host (api.example.com), a domain wildcard (*.example.com), * for any domain, or paste an http(s):// URL."
              required
              pattern={'(\\*|(\\*\\.)?[a-z0-9]([a-z0-9.\\-]*[a-z0-9])?|https?:\\/\\/(\\*|(\\*\\.)?[a-z0-9]([a-z0-9.\\-]*[a-z0-9])?)(:\\d{1,5})?\\/?)'}
              autocomplete="off"
              autocapitalize="none"
              autocorrect="off"
              spellcheck="false"
              placeholder="api.example.com, *.example.com, or *"
              bind:value={extra.host}
              onblur={() => normalizeExtraHostInput(extra)}
              aria-invalid={fieldErrors.shown[`grant:${index}:host`] ? 'true' : 'false'}
              aria-describedby={[
                grantHelpId,
                fieldErrors.shown[`grant:${index}:host`] ? `${uid}-grant-${index}-host-error` : '',
              ]
                .filter(Boolean)
                .join(' ')}
            />
            <label for={`${uid}-grant-${index}-port`}>Port</label>
            <input
              id={`${uid}-grant-${index}-port`}
              name={`grant:${index}:port`}
              data-label="the port"
              type="number"
              inputmode="numeric"
              min="1"
              max="65535"
              step="1"
              placeholder="default"
              bind:value={extra.port}
              aria-invalid={fieldErrors.shown[`grant:${index}:port`] ? 'true' : 'false'}
              aria-describedby={[
                grantHelpId,
                fieldErrors.shown[`grant:${index}:port`] ? `${uid}-grant-${index}-port-error` : '',
              ]
                .filter(Boolean)
                .join(' ')}
            />
            <div class="plugin-checkbox">
              <input
                id={`${uid}-grant-${index}-private`}
                type="checkbox"
                bind:checked={extra.allow_private}
              />
              <label for={`${uid}-grant-${index}-private`}>Allow private addresses</label>
            </div>
            <button
              type="button"
              class="secondary small"
              onclick={() => extras.splice(index, 1)}
            >
              Remove destination {index + 1}
            </button>
            {@render fieldError(`grant:${index}:host`, `${uid}-grant-${index}-host-error`)}
            {@render fieldError(`grant:${index}:port`, `${uid}-grant-${index}-port-error`)}
          </fieldset>
        {/each}
        <button
          type="button"
          class="secondary small"
          onclick={() => extras.push({ scheme: 'https', host: '', port: '', allow_private: false })}
        >
          Add a destination
        </button>
      </fieldset>

      {#if backgroundRequest}
        <!-- FR-PLUGIN-092: Explicit administrator permission and rolling rate limits for persistent background activity -->
        <fieldset class="plugin-fieldset">
          <legend>Persistent background activity</legend>
          <div class="plugin-field">
            <div class="plugin-switch-row">
              <input
                id={`${uid}-bg-allowed`}
                name="limit:background_allowed"
                type="checkbox"
                {...switchAttribute}
                bind:checked={backgroundAllowed}
                aria-describedby={`${uid}-bg-allowed-help`}
              />
              <label for={`${uid}-bg-allowed`}>Allow persistent background activity</label>
            </div>
            <span id={`${uid}-bg-allowed-help`} class="muted small">
              Runs at most one supervised background worker on the server. Turning this off stops
              background execution and hides this plugin's triggers from automations while keeping
              on-demand functions available.
            </span>
          </div>
          {#each BACKGROUND_LIMIT_FIELDS as field (field.key)}
            {@const name = `limit:${field.key}`}
            <div class="plugin-field">
              <label for={`${uid}-${field.key}`}>{field.label}</label>
              <span id={`${uid}-${field.key}-help`} class="muted small">{field.hint}</span>
              <input
                id={`${uid}-${field.key}`}
                {name}
                data-label={field.label.toLowerCase()}
                type="number"
                inputmode="numeric"
                step="1"
                min={field.min}
                max={LIMIT_MAXIMA[field.key]}
                required
                bind:value={limits[field.key]}
                aria-invalid={limitInvalid(field.key)}
                aria-describedby={[
                  `${uid}-${field.key}-help`,
                  limitInvalid(field.key) === 'true' ? `${uid}-${field.key}-error` : '',
                ]
                  .filter(Boolean)
                  .join(' ')}
              />
              {@render fieldError(
                name,
                `${uid}-${field.key}-error`,
                problemsByField.others[`limits.${field.key}`],
              )}
            </div>
          {/each}
        </fieldset>
      {/if}

      <fieldset class="plugin-fieldset">
        <legend>Limits</legend>
        {#each LIMIT_FIELDS as field (field.key)}
          {@const name = `limit:${field.key}`}
          <div class="plugin-field">
            <label for={`${uid}-${field.key}`}>{field.label}</label>
            <span id={`${uid}-${field.key}-help`} class="muted small">{field.hint}</span>
            <input
              id={`${uid}-${field.key}`}
              {name}
              data-label={field.label.toLowerCase()}
              type="number"
              inputmode="numeric"
              step="1"
              min={field.min}
              max={LIMIT_MAXIMA[field.key]}
              required
              bind:value={limits[field.key]}
              aria-invalid={limitInvalid(field.key)}
              aria-describedby={[
                `${uid}-${field.key}-help`,
                limitInvalid(field.key) === 'true' ? `${uid}-${field.key}-error` : '',
              ]
                .filter(Boolean)
                .join(' ')}
            />
            {@render fieldError(name, `${uid}-${field.key}-error`, problemsByField.others[`limits.${field.key}`])}
          </div>
        {/each}
      </fieldset>

      {#if installing}
        <div class="plugin-checkbox">
          <input id={`${uid}-enabled`} type="checkbox" bind:checked={enabled} />
          <label for={`${uid}-enabled`}>Turn it on once installed</label>
        </div>
      {/if}

      {#if updating && compatibility?.has_breaking}
        <div class="breaking-ack-box">
          <div class="plugin-checkbox">
            <input
              id={`${uid}-ack-breaking`}
              name="acknowledge_breaking"
              data-label="breaking changes confirmation"
              type="checkbox"
              required
              bind:checked={acknowledgeBreaking}
              aria-invalid={fieldErrors.shown.acknowledge_breaking ||
              problemsByField.others.acknowledge_breaking
                ? 'true'
                : 'false'}
              aria-describedby={fieldErrors.shown.acknowledge_breaking ||
              problemsByField.others.acknowledge_breaking
                ? `${uid}-ack-breaking-error`
                : undefined}
            />
            <label for={`${uid}-ack-breaking`}>
              I have reviewed these breaking changes and want to update
              <code>{target.kind === 'update' ? target.installation.alias : ''}</code> to
              v{target.kind === 'update' ? target.update.latest_version : ''}
            </label>
          </div>
          {@render fieldError(
            'acknowledge_breaking',
            `${uid}-ack-breaking-error`,
            problemsByField.others.acknowledge_breaking,
          )}
        </div>
      {/if}

      {#if problemsByField.general.length > 0 || saveError}
        <div class="error small plugin-save-error" tabindex="-1">
          {#if saveError}<p>{saveError}</p>{/if}
          {#if problemsByField.general.length > 0}
            <ul>
              {#each problemsByField.general as problem, index (index)}
                <li>{problem}</li>
              {/each}
            </ul>
          {/if}
        </div>
      {/if}

      <!-- One polite live region for errors that appear on leaving a field. -->
      <p class="visually-hidden" aria-live="polite">{fieldErrors.announcement}</p>

      <p
        id={discardNoteId}
        class="plugin-discard-note"
        class:shown={confirmingDiscard}
      >
        You have changes that are not saved. Discard them, or keep editing.
      </p>
      <div class="plugin-dialog-actions">
        {#if confirmingDiscard}
          <button
            bind:this={discardButton}
            type="button"
            class="danger"
            aria-describedby={discardNoteId}
            onclick={onclose}
          >
            Discard changes
          </button>
        {/if}
        <button
          type="button"
          class="secondary"
          onclick={() => (confirmingDiscard ? (confirmingDiscard = false) : void requestClose())}
        >
          {confirmingDiscard ? 'Keep editing' : 'Cancel'}
        </button>
        <button type="submit" disabled={saving}>
          {saving
            ? updating
              ? 'Updating'
              : 'Saving'
            : installing
              ? 'Install'
              : updating
                ? compatibility?.has_breaking
                  ? 'Update with breaking changes'
                  : 'Update plugin'
                : 'Save changes'}
        </button>
      </div>
    </form>
  {:else if !editing}
    <div class="plugin-dialog-actions">
      <button type="button" class="secondary" onclick={onclose}>Close</button>
    </div>
  {/if}
</dialog>

<style>
  .plugin-dialog {
    inline-size: min(44rem, calc(100vw - 2rem));
    max-block-size: calc(100dvh - 2rem);
    overflow: auto;
    padding: 22px;
    border: 1px solid var(--border);
    border-radius: var(--radius-xl, 12px);
    background: var(--page);
    color: var(--text);
    box-shadow: var(--shadow);
  }

  .plugin-dialog:modal {
    overscroll-behavior: contain;
  }

  .plugin-dialog::backdrop {
    overflow: hidden;
    overscroll-behavior: contain;
  }

  .plugin-dialog-header {
    display: flex;
    align-items: center;
    gap: 0.85rem;
    margin-block-end: 0.75rem;
  }

  .plugin-dialog-heading {
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
    min-inline-size: 0;
  }

  .plugin-dialog-title {
    font-size: 1.2rem;
    margin: 0;
  }

  .plugin-dialog-pills {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.35rem;
  }

  .dialog-pill {
    display: inline-flex;
    align-items: center;
    padding: 0.08rem 0.45rem;
    border-radius: 999px;
    font-size: 0.72rem;
    font-weight: 600;
  }

  .version-pill {
    background: var(--bg);
    border: 1px solid var(--border);
    color: var(--muted);
  }

  .cap-pill {
    background: color-mix(in oklab, var(--accent) 12%, var(--page));
    color: var(--accent);
  }

  .dialog-alias {
    font-size: 0.78rem;
    padding: 0.08rem 0.35rem;
    border-radius: 4px;
    background: var(--bg);
    border: 1px solid var(--border);
  }

  .plugin-dialog-summary {
    margin: 0 0 0.75rem;
  }

  .signature-panel {
    display: flex;
    flex-direction: column;
    gap: 0.4rem;
    padding: 0.65rem 0.75rem;
    margin-block-end: 0.75rem;
    border: 1px solid var(--border);
    border-radius: var(--radius-md, 7px);
    background: var(--bg);
  }

  .signature-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.4rem;
    font-size: 0.85rem;
    color: var(--good);
  }

  .signature-fp {
    font-size: 0.78rem;
    padding: 0.05rem 0.35rem;
    border-radius: 4px;
    background: var(--page);
    border: 1px solid var(--border);
    color: var(--text);
  }

  .signature-key-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
  }

  .signature-full-key {
    font-size: 0.75rem;
    color: var(--muted);
    overflow-wrap: anywhere;
  }

  .compat-alert {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
    padding: 0.75rem 0.85rem;
    margin-block-end: 0.75rem;
    border-radius: var(--radius-md, 7px);
    border: 1px solid var(--border);
  }

  .compat-breaking {
    border-color: color-mix(in oklab, var(--bad) 65%, var(--border));
    background: color-mix(in oklab, var(--bad) 9%, var(--page));
  }

  .compat-breaking h2 {
    margin: 0;
    font-size: 0.95rem;
    color: var(--bad);
  }

  .compat-warning {
    border-color: color-mix(in oklab, var(--warn) 50%, var(--border));
    background: var(--warn-bg);
  }

  .compat-ok {
    border-color: color-mix(in oklab, var(--good) 40%, var(--border));
    background: var(--good-bg);
    color: var(--good);
  }

  .compat-head {
    display: flex;
    align-items: flex-start;
    gap: 0.5rem;
  }

  .compat-head p {
    margin: 0.2rem 0 0;
  }

  .compat-list {
    display: flex;
    flex-direction: column;
    gap: 0.35rem;
    margin: 0;
    padding-inline-start: 1.25rem;
    font-size: 0.85rem;
  }

  .compat-list li {
    line-height: 1.4;
  }

  .compat-cat {
    display: inline-block;
    font-size: 0.72rem;
    font-weight: 600;
    padding: 0.05rem 0.35rem;
    margin-inline-end: 0.35rem;
    border-radius: 4px;
    background: var(--bg);
    border: 1px solid var(--border);
    color: var(--text);
  }

  .compat-info {
    margin-block-end: 0.75rem;
  }

  .breaking-ack-box {
    display: flex;
    flex-direction: column;
    gap: 0.35rem;
    padding: 0.7rem 0.85rem;
    border-radius: var(--radius-md, 7px);
    border: 1px solid color-mix(in oklab, var(--bad) 55%, var(--border));
    background: color-mix(in oklab, var(--bad) 7%, var(--page));
  }

  .key-match-ok {
    display: inline-flex;
    align-items: center;
    gap: 0.3rem;
    margin: 0;
    color: var(--good);
  }

  .plugin-config-form {
    display: flex;
    flex-direction: column;
    gap: 1rem;
    margin-block-start: 0.75rem;
  }

  .plugin-fieldset {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
    margin: 0;
    padding: 0.75rem;
    border: 1px solid var(--border);
    border-radius: var(--radius-md, 6px);
    min-inline-size: 0;
  }

  .plugin-field {
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
  }

  /* The app's `label` is a column; a required mark stays beside its text. */
  .plugin-field > label {
    flex-direction: row;
    align-items: baseline;
    gap: 0.25rem;
  }

  .plugin-checkbox {
    display: flex;
    align-items: center;
    gap: 0.5rem;
  }

  .plugin-grant-row {
    display: grid;
    grid-template-columns: auto 1fr;
    align-items: center;
    gap: 0.5rem;
    margin: 0;
    padding: 0.5rem;
    border: 1px dashed var(--border);
    border-radius: var(--radius-md, 6px);
  }

  .plugin-grant-row > .plugin-checkbox,
  .plugin-grant-row > button,
  .plugin-grant-row > .plugin-field-error {
    grid-column: 1 / -1;
  }

  .plugin-functions ul {
    display: flex;
    flex-direction: column;
    gap: 0.35rem;
    padding-inline-start: 1.25rem;
  }

  .plugin-functions li {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
    align-items: baseline;
  }

  .plugin-kind {
    font-size: 0.8rem;
    font-weight: 600;
  }

  .background-disclosure {
    display: flex;
    flex-direction: column;
    gap: 0.45rem;
    padding: 0.7rem 0.85rem;
    margin-block-end: 0.75rem;
    border-radius: var(--radius-md, 7px);
    border: 1px solid color-mix(in oklab, var(--accent) 45%, var(--border));
    background: color-mix(in oklab, var(--accent) 7%, var(--page));
  }

  .background-disclosure-head {
    display: flex;
    align-items: center;
    gap: 0.45rem;
    font-size: 0.88rem;
    color: var(--accent);
  }

  .background-disclosure-summary {
    margin: 0;
  }

  .plugin-triggers ul {
    display: flex;
    flex-direction: column;
    gap: 0.45rem;
    margin: 0.4rem 0 0;
    padding-inline-start: 1.2rem;
  }

  .trigger-sig-row {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 0.45rem;
  }

  .trigger-fields-schema {
    margin: 0.3rem 0 0;
    padding: 0.45rem 0.65rem;
    border-radius: var(--radius-sm, 4px);
    background: var(--page);
    border: 1px solid var(--border);
    font-family: var(--mono);
    font-size: 0.74rem;
    line-height: 1.48;
    white-space: pre;
    overflow-x: auto;
  }

  .trigger-fields-schema code {
    padding: 0;
    background: transparent;
    font-size: inherit;
    overflow-wrap: normal;
  }

  .schema-brace {
    color: var(--muted);
  }

  .schema-key {
    color: var(--text);
  }

  .schema-type {
    color: var(--accent);
  }

  .schema-doc {
    color: var(--muted);
    opacity: 0.8;
  }

  .plugin-switch-row {
    display: inline-flex;
    align-items: center;
    gap: 0.5rem;
    min-block-size: 24px;
  }

  .plugin-switch-row input[type='checkbox'] {
    position: relative;
    appearance: none;
    inline-size: 34px;
    block-size: 20px;
    padding: 0;
    margin: 0;
    border-radius: var(--radius-pill, 999px);
    border: 1px solid color-mix(in oklab, var(--muted) 55%, var(--border-strong));
    background: var(--bg);
    cursor: pointer;
    flex-shrink: 0;
    transition:
      background-color 140ms ease,
      border-color 140ms ease;
  }

  .plugin-switch-row input[type='checkbox']::before {
    content: '';
    position: absolute;
    inset-block-start: 2px;
    inset-inline-start: 2px;
    inline-size: 14px;
    block-size: 14px;
    border-radius: 50%;
    background: var(--muted);
    transition:
      transform 140ms ease,
      background-color 140ms ease;
  }

  .plugin-switch-row input[type='checkbox']:checked {
    background: var(--accent);
    border-color: var(--accent);
  }

  .plugin-switch-row input[type='checkbox']:checked::before {
    background: var(--on-accent);
    transform: translateX(14px);
  }

  .plugin-switch-row input[type='checkbox']:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }

  @media (prefers-reduced-motion: reduce) {
    .plugin-switch-row input[type='checkbox'],
    .plugin-switch-row input[type='checkbox']::before {
      transition: none;
    }
  }

  @media (forced-colors: active) {
    .plugin-switch-row input[type='checkbox'] {
      border-color: ButtonText;
      background: Canvas;
    }

    .plugin-switch-row input[type='checkbox']::before {
      background: ButtonText;
    }

    .plugin-switch-row input[type='checkbox']:checked {
      background: Highlight;
      border-color: Highlight;
    }

    .plugin-switch-row input[type='checkbox']:checked::before {
      background: HighlightText;
    }
  }

  .plugin-switch-row label {
    font-weight: 500;
    color: var(--text);
    cursor: pointer;
  }

  .wildcard-grant-note {
    margin: -0.1rem 0 0.25rem 1.55rem;
  }

  .plugin-field-error,
  .plugin-grant-help {
    margin: 0;
  }

  .plugin-discard-note {
    margin: 0;
    visibility: hidden;
  }

  .plugin-discard-note.shown {
    visibility: visible;
  }

  .plugin-dialog-actions {
    display: flex;
    justify-content: flex-end;
    flex-wrap: wrap;
    gap: 0.5rem;
  }
</style>
