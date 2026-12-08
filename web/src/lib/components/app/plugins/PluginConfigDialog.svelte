<script lang="ts" module>
  import type { Installation, StorePlugin } from '@/lib/api/plugins'

  /** What the dialog configures: a version to install, or an installation. */
  export type ConfigTarget =
    | { kind: 'install'; indexId: string; plugin: StorePlugin; version: string }
    | { kind: 'edit'; installation: Installation }
</script>

<script lang="ts">
  /*
   * FR-PLUGIN-010, FR-PLUGIN-016, FR-PLUGIN-030, FR-PLUGIN-031: inspects a
   * version (its functions, or why it cannot be installed), then its alias,
   * settings, network grants, and limits; for an installation, the same
   * form with what it has now, saved as a change.
   */
  import { onMount, tick, untrack } from 'svelte'
  import PluginSettingsFields from './PluginSettingsFields.svelte'
  import { FieldErrors } from './fieldErrors.svelte'
  import {
    type FieldProblem,
    type Grant,
    type Inspection,
    LIMIT_MAXIMA,
    type Limits,
    type PluginFunction,
    type SettingValue,
  } from '@/lib/api/plugins'
  import {
    ALIAS_PATTERN,
    type SaveOutcome,
    aliasFor,
    grantLabel,
    initialSettingValue,
    inspectVersion,
    installPlugin,
    requestedDestinations,
    requestedLimits,
    sameGrant,
    saveInstallation,
    settingsPayload,
  } from '@/lib/app/plugins/plugins.svelte'
  import { typeLabel } from '@/lib/models/automations/automations'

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
  let inspectError = $state('')
  let ready = $state(false)

  const installing = $derived(target.kind === 'install')
  /** The version is being downloaded and inspected. */
  const loading = $derived(installing && !inspection && !inspectError)
  const manifest = $derived(
    target.kind === 'edit' ? target.installation.manifest : (inspection?.manifest ?? null),
  )
  const functions = $derived<PluginFunction[]>(
    target.kind === 'edit' ? target.installation.functions : (inspection?.functions ?? []),
  )
  const settings = $derived(manifest?.config ?? [])
  const title = $derived(
    target.kind === 'edit'
      ? `${target.installation.name} settings`
      : `Install ${target.plugin.name} ${target.version}`,
  )

  let alias = $state('')
  let enabled = $state(true)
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
  let limits = $state<Record<keyof Limits, number | ''>>({
    memory_mib: '',
    call_timeout_ms: '',
    requests_per_call: '',
    storage_bytes: '',
  })

  const fieldErrors = new FieldErrors()
  let problems = $state<FieldProblem[]>([])
  let saveError = $state('')
  let saving = $state(false)
  let confirmingDiscard = $state(false)
  let initial = ''

  const destinations = $derived(requestedDestinations(manifest, values))

  function snapshot(): string {
    return JSON.stringify({ alias, enabled, values, secretEdits, granted, extras, limits })
  }
  const dirty = $derived(ready && snapshot() !== initial)

  function fill(): void {
    const current = target.kind === 'edit' ? target.installation : null
    for (const setting of settings) {
      if (setting.kind === 'secret') continue
      values[setting.key] = initialSettingValue(setting, current?.settings[setting.key])
    }
    const asked = requestedDestinations(manifest, values)
    if (current) {
      granted = asked.map(({ grant }) =>
        grant ? current.grants.some((entry) => sameGrant(entry, grant)) : false,
      )
      extras = current.grants
        .filter((entry) => !asked.some(({ grant }) => grant && sameGrant(entry, grant)))
        .map((entry) => ({ ...entry, port: entry.port ?? '' }))
      limits = { ...current.limits }
      alias = current.alias
      enabled = current.enabled
    } else {
      granted = asked.map(() => true)
      limits = { ...requestedLimits(manifest?.sandbox) }
      alias = target.kind === 'install' ? aliasFor(target.plugin.id, takenAliases) : ''
    }
    initial = snapshot()
    ready = true
  }

  /**
   * dialog: the first field takes the focus (the alias when installing,
   * else the first setting), not whatever `showModal()` found first.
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
    if (target.kind === 'edit') focusFirstField()
    else {
      const { indexId, plugin, version } = target
      inspectVersion(indexId, plugin.id, version)
        .then(async (answer) => {
          inspection = answer
          if (answer.problems.length === 0 && answer.manifest) {
            fill()
            // The form replaces the loading state and its Close button:
            // the focus moves on before anything reads it as lost.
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

  const problemsByField = $derived.by(() => {
    const settingsProblems: Record<string, string> = {}
    const others: Record<string, string> = {}
    const general: string[] = []
    const keys = new Set(settings.map((setting) => setting.key))
    for (const { field, message } of problems) {
      const key = field.replace(/^(settings|secrets)\./, '')
      if (keys.has(key)) settingsProblems[key] = message
      else if (field === 'alias' || field.startsWith('limits.')) others[field] = message
      else general.push(field ? `${field}: ${message}` : message)
    }
    return { settings: settingsProblems, others, general }
  })

  /** Whether the server's problem at `field` is about the control named `name`. */
  function problemAt(field: string, name: string): boolean {
    if (name === 'alias') return field === 'alias'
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

  function grants(): Grant[] {
    const chosen: Grant[] = []
    destinations.forEach(({ grant }, index) => {
      if (grant && granted[index]) chosen.push(grant)
    })
    for (const extra of extras) {
      const host = extra.host.trim()
      if (host === '') continue
      chosen.push({
        scheme: extra.scheme,
        host,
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
    const payload = { ...fallback }
    for (const key of Object.keys(payload) as Array<keyof Limits>) {
      const value = limits[key]
      if (value !== '') payload[key] = Math.min(Number(value), LIMIT_MAXIMA[key])
    }
    return payload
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
    if (!fieldErrors.check(form)) return
    saving = true
    let outcome: SaveOutcome
    if (target.kind === 'install') {
      const secrets: Record<string, string> = {}
      for (const [key, value] of Object.entries(secretsPayload())) {
        if (value !== null) secrets[key] = value
      }
      outcome = await installPlugin({
        index_id: target.indexId,
        plugin_id: target.plugin.id,
        version: target.version,
        alias: alias.trim(),
        settings: settingsPayload(settings, values),
        secrets,
        grants: grants(),
        limits: limitsPayload(),
        enabled,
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
    const params = fn.params.map((param) => `${param.name}: ${typeLabel(param.type)}`).join(', ')
    return `${fn.name}(${params}) → ${typeLabel(fn.returns)}`
  }

  const LIMIT_FIELDS: Array<{ key: keyof Limits; label: string; min: number; hint: string }> = [
    { key: 'memory_mib', label: 'Memory per call (MiB)', min: 1, hint: 'At most 64 MiB.' },
    { key: 'call_timeout_ms', label: 'Time per call (milliseconds)', min: 1, hint: 'At most 30,000 ms.' },
    { key: 'requests_per_call', label: 'Web requests per call', min: 0, hint: 'At most 16.' },
    { key: 'storage_bytes', label: 'Storage (bytes)', min: 0, hint: 'At most 1 MiB (1,048,576 bytes).' },
  ]

  function limitInvalid(key: keyof Limits): 'true' | 'false' {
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
  <h1 id={titleId} class="plugin-dialog-title">{title}</h1>

  {#if loading}
    <p id={loadingId} class="muted" role="status">Downloading and checking the plugin…</p>
  {:else if inspectError}
    <p class="error" role="alert">This version could not be inspected: {inspectError}</p>
  {:else if inspection && (inspection.problems.length > 0 || !inspection.manifest)}
    <div class="error plugin-refused" role="alert">
      <strong>This version cannot be installed:</strong>
      <ul>
        {#each inspection.problems as problem, index (index)}
          <li>{problem}</li>
        {/each}
        {#if inspection.problems.length === 0}<li>It has no readable manifest.</li>{/if}
      </ul>
    </div>
  {/if}

  {#if ready}
    {#if manifest?.plugin.summary}
      <p class="muted">{manifest.plugin.summary}</p>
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
            How automations call it: <code>{alias || 'alias'}.function(…)</code>. Lower-case letters,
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
      {/if}

      {#if settings.length > 0}
        <PluginSettingsFields
          {settings}
          bind:values
          bind:secretEdits
          secretsSet={target.kind === 'edit' ? target.installation.secrets : {}}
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
              {#if !destination.grant}<span class="muted small">(set it first)</span>{/if}
            </label>
          </div>
        {/each}
        {#if extras.length > 0}
          <!-- Above the rows, so autofill popovers do not cover it. -->
          <p id={grantHelpId} class="muted small plugin-grant-help">
            A host is written in lower case: a name such as api.example.com, or *. and a domain.
            Without a port, the scheme's default is used: 443 for https, 80 for http.
          </p>
        {/if}
        {#each extras as extra, index (index)}
          <fieldset class="plugin-grant-row">
            <legend class="visually-hidden">Added destination {index + 1}</legend>
            <label for={`${uid}-grant-${index}-scheme`}>Scheme</label>
            <select id={`${uid}-grant-${index}-scheme`} bind:value={extra.scheme}>
              <option value="https">https</option>
              <option value="http">http</option>
            </select>
            <label for={`${uid}-grant-${index}-host`}>Host</label>
            <input
              id={`${uid}-grant-${index}-host`}
              name={`grant:${index}:host`}
              data-label="the host"
              data-hint="Enter the host in lower case: a name such as api.example.com, or *. and a domain."
              required
              pattern={'(\\*\\.)?[a-z0-9]([a-z0-9.\\-]*[a-z0-9])?'}
              autocomplete="off"
              autocapitalize="none"
              autocorrect="off"
              spellcheck="false"
              placeholder="api.example.com"
              bind:value={extra.host}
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
          {saving ? 'Saving…' : installing ? 'Install' : 'Save changes'}
        </button>
      </div>
    </form>
  {:else}
    <div class="plugin-dialog-actions">
      <button type="button" class="secondary" onclick={onclose}>Close</button>
    </div>
  {/if}
</dialog>

<style>
  .plugin-dialog {
    inline-size: min(40rem, calc(100vw - 2rem));
    max-block-size: calc(100dvh - 2rem);
    overflow: auto;
    padding: 20px;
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

  .plugin-dialog-title {
    font-size: 1.25rem;
    margin-block: 0 0.5rem;
  }

  .plugin-config-form {
    display: flex;
    flex-direction: column;
    gap: 1rem;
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
