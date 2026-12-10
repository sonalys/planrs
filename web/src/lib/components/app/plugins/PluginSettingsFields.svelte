<script lang="ts">
  /*
   * FR-PLUGIN-030, FR-PLUGIN-031: the controls of a manifest's settings, in
   * its groups, each with its label, help, and default; a secret is shown
   * only as set or not, and replaced or cleared, never read back.
   */
  import Select, { type SelectOption } from '@/lib/components/forms/Select.svelte'
  import type { PluginSetting, SettingValue } from '@/lib/api/plugins'

  interface Props {
    settings: readonly PluginSetting[]
    /** The values, by key; secrets are not here. */
    values: Record<string, SettingValue>
    /** Whether each secret is set on the server. */
    secretsSet?: Record<string, boolean>
    /** A secret's new text, or `null` to clear it; one left out stays. */
    secretEdits: Record<string, string | null>
    /** Errors shown after interaction, by control name (`setting:<key>`). */
    errors?: Record<string, string>
    /** What the server refused, by setting key (FR-PLUGIN-015). */
    problems?: Record<string, string>
    /** Whether the server can store secrets (FR-PLUGIN-032). */
    secretKey: boolean
    /**
     * Inline mode for rendering directly inside an already-collapsible Settings
     * section: removes the outer bordered `<fieldset>` box and hides the
     * redundant default "Settings" group heading.
     */
    inline?: boolean
  }

  let {
    settings,
    values = $bindable(),
    secretsSet = {},
    secretEdits = $bindable(),
    errors = {},
    problems = {},
    secretKey,
    inline = false,
  }: Props = $props()

  const uid = $props.id()
  /** Secrets whose text is shown, by key. */
  let revealed = $state<Record<string, boolean>>({})

  const groups = $derived.by(() => {
    const byGroup = new Map<string, { custom: boolean; entries: PluginSetting[] }>()
    for (const setting of settings) {
      const customName = setting.group?.trim() ?? ''
      const group = customName || 'Settings'
      const existing = byGroup.get(group)
      if (existing) {
        existing.entries.push(setting)
      } else {
        byGroup.set(group, { custom: customName !== '', entries: [setting] })
      }
    }
    return [...byGroup.entries()].map(([name, info]) => ({
      name,
      custom: info.custom,
      entries: info.entries,
    }))
  })

  function nameOf(setting: PluginSetting): string {
    return `setting:${setting.key}`
  }

  function idOf(setting: PluginSetting, part = ''): string {
    return `${uid}-${setting.key.replace(/[^A-Za-z0-9_-]/g, '_')}${part}`
  }

  /** The help, then the error the field has now, when it has one. */
  function describedBy(setting: PluginSetting): string | undefined {
    const ids: string[] = []
    if (setting.help) ids.push(idOf(setting, '-help'))
    if (setting.kind === 'secret') ids.push(idOf(setting, '-state'))
    if (errors[nameOf(setting)] || problems[setting.key]) ids.push(idOf(setting, '-error'))
    return ids.length > 0 ? ids.join(' ') : undefined
  }

  function invalid(setting: PluginSetting): 'true' | 'false' {
    return errors[nameOf(setting)] || problems[setting.key] ? 'true' : 'false'
  }

  function numberInput(setting: PluginSetting, raw: string): void {
    values[setting.key] = raw === '' ? '' : Number(raw)
  }

  function textsValue(setting: PluginSetting): string {
    const value = values[setting.key]
    return Array.isArray(value) ? value.join('\n') : ''
  }

  function secretState(setting: PluginSetting): 'set' | 'replace' | 'clear' | 'unset' {
    const edit = secretEdits[setting.key]
    if (edit === null) return 'clear'
    if (secretsSet[setting.key]) return edit === undefined ? 'set' : 'replace'
    return 'unset'
  }

  function secretInput(setting: PluginSetting, text: string): void {
    if (text === '' && !secretsSet[setting.key]) delete secretEdits[setting.key]
    else secretEdits[setting.key] = text
  }

  function choiceOptions(setting: PluginSetting): SelectOption[] {
    const opts: SelectOption[] = []
    if (!setting.required || values[setting.key] === '') {
      opts.push({ value: '', label: setting.required ? 'Choose an option' : 'None' })
    }
    for (const option of setting.options ?? []) {
      opts.push({ value: option.value, label: option.label })
    }
    return opts
  }

  function keepSecret(setting: PluginSetting): void {
    delete secretEdits[setting.key]
    revealed[setting.key] = false
  }
</script>

{#snippet labelFor(setting: PluginSetting)}
  <label for={idOf(setting)}>
    {setting.label}
    {#if setting.required}<span aria-hidden="true">*</span>{/if}
  </label>
{/snippet}

{#snippet help(setting: PluginSetting)}
  {#if setting.help}
    <span id={idOf(setting, '-help')} class="muted small plugin-help">{setting.help}</span>
  {/if}
{/snippet}

{#snippet error(setting: PluginSetting)}
  {#if errors[nameOf(setting)] || problems[setting.key]}
    <p id={idOf(setting, '-error')} class="error small plugin-field-error">
      <span class="visually-hidden">Error:</span>{' '}{errors[nameOf(setting)] ??
        problems[setting.key]}
    </p>
  {/if}
{/snippet}

{#snippet fieldEntries(entries: PluginSetting[])}
  {#each entries as setting (setting.key)}
    <div class="plugin-field" data-kind={setting.kind}>
      {#if setting.kind === 'boolean'}
        <div class="plugin-checkbox">
          <input
            id={idOf(setting)}
            type="checkbox"
            name={nameOf(setting)}
            data-label={setting.label}
            checked={values[setting.key] === true}
            aria-describedby={describedBy(setting)}
            aria-invalid={invalid(setting)}
            onchange={(event) => (values[setting.key] = event.currentTarget.checked)}
          />
          <label for={idOf(setting)}>{setting.label}</label>
        </div>
        {@render help(setting)}
      {:else}
        {@render labelFor(setting)}
        <!-- Hints above the control, so autofill popovers do not cover them. -->
        {@render help(setting)}
        {#if setting.kind === 'choice'}
          <Select
            id={idOf(setting)}
            name={nameOf(setting)}
            dataLabel={setting.label}
            required={setting.required}
            value={String(values[setting.key] ?? '')}
            options={choiceOptions(setting)}
            ariaDescribedby={describedBy(setting)}
            ariaInvalid={invalid(setting)}
            onchange={(next) => (values[setting.key] = next)}
          />
        {:else if setting.kind === 'integer' || setting.kind === 'number'}
          <input
            id={idOf(setting)}
            type="number"
            inputmode={setting.kind === 'integer' ? 'numeric' : 'decimal'}
            step={setting.kind === 'integer' ? '1' : 'any'}
            min={setting.min}
            max={setting.max}
            name={nameOf(setting)}
            data-label={setting.label}
            required={setting.required}
            value={values[setting.key] ?? ''}
            aria-describedby={describedBy(setting)}
            aria-invalid={invalid(setting)}
            oninput={(event) => numberInput(setting, event.currentTarget.value)}
          />
        {:else if setting.kind === 'texts'}
          <span id={idOf(setting, '-lines')} class="muted small plugin-help">One per line.</span>
          <textarea
            id={idOf(setting)}
            name={nameOf(setting)}
            data-label={setting.label}
            rows="3"
            required={setting.required}
            value={textsValue(setting)}
            aria-describedby={[idOf(setting, '-lines'), describedBy(setting)]
              .filter(Boolean)
              .join(' ')}
            aria-invalid={invalid(setting)}
            oninput={(event) => (values[setting.key] = event.currentTarget.value.split('\n'))}
          ></textarea>
        {:else if setting.kind === 'secret'}
          {@const state = secretState(setting)}
          {#if state === 'set' || state === 'clear'}
            <div class="plugin-secret-row">
              <span id={idOf(setting, '-state')} class="plugin-secret-state">
                {state === 'set' ? 'Set' : 'Cleared when you save'}
              </span>
              {#if state === 'set'}
                <button
                  type="button"
                  class="secondary small"
                  aria-describedby={idOf(setting, '-state')}
                  disabled={!secretKey}
                  onclick={() => (secretEdits[setting.key] = '')}
                >
                  Replace {setting.label}
                </button>
                <button
                  type="button"
                  class="secondary small danger-text"
                  onclick={() => (secretEdits[setting.key] = null)}
                >
                  Clear {setting.label}
                </button>
              {:else}
                <button type="button" class="secondary small" onclick={() => keepSecret(setting)}>
                  Keep {setting.label}
                </button>
              {/if}
            </div>
          {:else}
            <span id={idOf(setting, '-state')} class="visually-hidden">
              {state === 'replace' ? 'Replacing the saved value.' : 'Not set.'}
            </span>
            <!-- forms: password managers ignore `off` on a password; `new-password`
                 keeps them from offering the sign-in password. Paste stays allowed. -->
            <div class="plugin-secret-row">
              <input
                id={idOf(setting)}
                type={revealed[setting.key] ? 'text' : 'password'}
                name={nameOf(setting)}
                data-label={setting.label}
                autocomplete="new-password"
                autocapitalize="none"
                autocorrect="off"
                spellcheck="false"
                required={setting.required && !secretsSet[setting.key]}
                maxlength={setting.max_length}
                disabled={!secretKey}
                value={secretEdits[setting.key] ?? ''}
                aria-describedby={describedBy(setting)}
                aria-invalid={invalid(setting)}
                oninput={(event) => secretInput(setting, event.currentTarget.value)}
              />
              <button
                type="button"
                class="secondary small"
                aria-pressed={revealed[setting.key] === true}
                aria-controls={idOf(setting)}
                disabled={!secretKey}
                onclick={() => (revealed[setting.key] = !revealed[setting.key])}
              >
                Show{' '}<span class="visually-hidden">{setting.label}</span>
              </button>
              {#if state === 'replace'}
                <button type="button" class="secondary small" onclick={() => keepSecret(setting)}>
                  Keep the saved value
                </button>
              {/if}
            </div>
            {#if !secretKey}
              <p class="muted small">
                Secrets cannot be saved: the server has no secret key (PLANRS_SECRET_KEY).
              </p>
            {/if}
          {/if}
        {:else}
          <input
            id={idOf(setting)}
            type={setting.kind === 'link' ? 'url' : 'text'}
            name={nameOf(setting)}
            data-label={setting.label}
            data-hint={setting.pattern ? `${setting.label} must match ${setting.pattern}.` : undefined}
            autocomplete="off"
            autocapitalize={setting.kind === 'link' ? 'none' : undefined}
            spellcheck={setting.kind === 'link' ? 'false' : undefined}
            required={setting.required}
            maxlength={setting.max_length}
            pattern={setting.pattern}
            value={values[setting.key] ?? ''}
            aria-describedby={describedBy(setting)}
            aria-invalid={invalid(setting)}
            oninput={(event) => (values[setting.key] = event.currentTarget.value)}
          />
        {/if}
      {/if}
      {@render error(setting)}
    </div>
  {/each}
{/snippet}

{#each groups as group (group.name)}
  {#if inline}
    <fieldset class="plugin-inline-group">
      <legend
        class:plugin-inline-group-title={group.custom}
        class:visually-hidden={!group.custom}
      >
        {group.name}
      </legend>
      {@render fieldEntries(group.entries)}
    </fieldset>
  {:else}
    <fieldset class="plugin-fieldset">
      <legend>{group.name}</legend>
      {@render fieldEntries(group.entries)}
    </fieldset>
  {/if}
{/each}

<style>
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

  .plugin-inline-group {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
    margin: 0;
    padding: 0;
    border: 0;
    min-inline-size: 0;
  }

  .plugin-inline-group-title {
    padding: 0;
    margin: 0 0 0.35rem;
    font-size: 0.84rem;
    font-weight: 600;
    color: var(--text);
    line-height: 1.3;
  }

  .plugin-field {
    display: flex;
    flex-direction: column;
    align-items: stretch;
    gap: 0.25rem;
  }

  /* The app's `label` is a column; a required mark stays beside its text. */
  .plugin-field > label {
    flex-direction: row;
    align-items: baseline;
    gap: 0.25rem;
  }

  .plugin-checkbox,
  .plugin-secret-row {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 0.5rem;
  }

  .plugin-secret-row input {
    flex: 1 1 12rem;
  }

  .plugin-secret-state {
    font-weight: 600;
  }

  .plugin-help {
    display: block;
  }

  .plugin-field :global(.select-control) {
    inline-size: 100%;
  }

  .plugin-field :is(input, textarea):user-invalid,
  .plugin-field :is(input, textarea)[aria-invalid='true'],
  .plugin-field :global(.select-control select:user-invalid),
  .plugin-field :global(.select-control select[aria-invalid='true']) {
    border-color: var(--bad);
  }

  .plugin-field-error {
    margin: 0;
  }
</style>
