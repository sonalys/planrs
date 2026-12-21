<script lang="ts">
  import "@/styles/folder-view.css";
  import Icon from '@/lib/components/common/Icon.svelte'
  import Select from '@/lib/components/forms/Select.svelte'
  import ListValueEditor from '@/lib/components/properties/ListValueEditor.svelte'
  import PropertyValueDisplay from '@/lib/components/properties/PropertyValueDisplay.svelte'
  import PropertyValueEditor from '@/lib/components/properties/PropertyValueEditor.svelte'
  import {
    tryDocumentId,
    tryUserId,
    WORKSPACE_FOLDER_KEY,
    type DocumentId,
    type UserId,
  } from '@/lib/models/ids'
  import { LIST_ITEM_TYPE_OPTIONS } from '@/lib/models/page/compoundValues'
  import type {
    EffectivePropertySchemaEntry,
    PropertySchemaEntry,
    PropertyType,
    ResolvedFolderPropertySchema,
  } from '@/lib/models/types'
  import {
    defaultSchemaValue,
    formatSchemaEntryType,
    SCHEMA_PROPERTY_TYPE_OPTIONS,
    schemaEntriesEqual,
    validateEnumOptionDraft,
    validateNewSchemaEntry,
  } from '@/lib/models/workspace/propertySchemas'

  interface DocumentOption {
    id: string
    title: string
  }

  interface UserOption {
    id: string
    username: string
    deleted_at?: string | null
  }

  interface Props {
    schema: ResolvedFolderPropertySchema
    canEdit?: boolean
    isEmpty?: boolean
    saving?: boolean
    saveError?: string
    documents?: readonly DocumentOption[]
    users?: readonly UserOption[]
    folderNameByKey?: (key: string) => string | null
    onsave?: (entries: PropertySchemaEntry[]) => Promise<void> | void
  }

  let {
    schema,
    canEdit = false,
    isEmpty = true,
    saving = false,
    saveError = '',
    documents = [],
    users = [],
    folderNameByKey,
    onsave,
  }: Props = $props()

  const componentId = $props.id()
  const headingId = `${componentId}-heading`
  const bodyId = `${componentId}-body`
  const formHeadingId = `${componentId}-add-heading`
  const nameInputId = `${componentId}-name`
  const nameErrorId = `${componentId}-name-error`
  const typeSelectId = `${componentId}-type`
  const itemTypeSelectId = `${componentId}-item-type`
  const enumInputId = `${componentId}-enum-option`
  const defaultErrorId = `${componentId}-default-error`

  let open = $state(false)
  let ownDraft = $state<PropertySchemaEntry[]>([])
  let lastSyncedKey = ''
  let lastSyncedSignature = ''

  let newName = $state('')
  let newType = $state<PropertyType>('string')
  let newItemType = $state('string')
  let newEnumOptions = $state<string[]>([])
  let newDefaultValue = $state<unknown>(undefined)
  let statusAnnouncement = $state('')
  let nameInputEl = $state<HTMLInputElement | null>(null)

  const editorDocuments = $derived([...documents])
  const editorUsers = $derived([...users])
  const displayDocuments = $derived(
    documents.flatMap((doc): Array<{ id: DocumentId; title: string }> => {
      const id = tryDocumentId(doc.id)
      return id ? [{ id, title: doc.title }] : []
    }),
  )
  const displayUsers = $derived(
    users.flatMap((user): Array<{ id: UserId; username: string }> => {
      const id = tryUserId(user.id)
      return id ? [{ id, username: user.username }] : []
    }),
  )

  function cloneValue(value: unknown): unknown {
    if (value === undefined) return undefined
    try {
      return structuredClone(value)
    } catch {
      return JSON.parse(JSON.stringify(value)) as unknown
    }
  }

  function cloneEntries(
    entries: readonly PropertySchemaEntry[],
  ): PropertySchemaEntry[] {
    return entries.map((entry) => ({
      name: entry.name,
      type: entry.type,
      ...(entry.type === 'list'
        ? { item_type: entry.item_type ?? 'string' }
        : {}),
      ...(entry.type === 'enum' && entry.options
        ? { options: [...entry.options] }
        : {}),
      ...(entry.default_value !== undefined
        ? { default_value: cloneValue(entry.default_value) }
        : {}),
    }))
  }

  $effect(() => {
    const key = schema.folder_key
    const signature = `${schema.folder_key}:${schema.own_version}:${schema.effective_version}:${JSON.stringify(schema.own)}`
    if (key !== lastSyncedKey || signature !== lastSyncedSignature) {
      lastSyncedKey = key
      lastSyncedSignature = signature
      ownDraft = cloneEntries(schema.own)
      newName = ''
      newType = 'string'
      newItemType = 'string'
      newEnumOptions = []
      newDefaultValue = undefined
    }
  })

  const inheritedStructural = $derived(
    schema.inherited.filter((entry) => entry.structural),
  )
  const inheritedCustom = $derived(
    schema.inherited.filter((entry) => !entry.structural),
  )
  const totalCustomCount = $derived(inheritedCustom.length + ownDraft.length)
  const canModify = $derived(canEdit && isEmpty)
  const hasPendingComposer = $derived(newName.trim() !== '')
  const isDirty = $derived(!schemaEntriesEqual(ownDraft, schema.own))
  const composerValidation = $derived(
    validateNewSchemaEntry(
      newName,
      newType,
      newItemType,
      newEnumOptions,
      schema.inherited,
      ownDraft,
      folderNameByKey,
      newDefaultValue,
    ),
  )
  const canAddProperty = $derived(!saving && composerValidation.ok)
  const nameError = $derived(
    hasPendingComposer &&
      !composerValidation.ok &&
      composerValidation.problem.field === 'name'
      ? composerValidation.problem.message
      : '',
  )
  const defaultValueError = $derived(
    hasPendingComposer &&
      !composerValidation.ok &&
      composerValidation.problem.field === 'defaultValue'
      ? composerValidation.problem.message
      : '',
  )
  const canSave = $derived(
    !saving && (isDirty || (hasPendingComposer && composerValidation.ok)),
  )

  const summaryLabel = $derived.by(() => {
    if (totalCustomCount === 0) return 'No restrictions'
    const parts: string[] = []
    if (inheritedCustom.length > 0) {
      parts.push(`${inheritedCustom.length} inherited`)
    }
    if (ownDraft.length > 0) {
      parts.push(`${ownDraft.length} own`)
    }
    return parts.join(', ')
  })

  function sourceLabel(entry: EffectivePropertySchemaEntry): string {
    if (entry.structural) return 'Workspace (structural)'
    if (entry.source_folder_key === WORKSPACE_FOLDER_KEY) {
      return folderNameByKey?.(WORKSPACE_FOLDER_KEY) ?? 'Workspace'
    }
    return folderNameByKey?.(entry.source_folder_key) ?? entry.source_folder_key
  }

  function validateEnumOptionsList(next: unknown[]): string | null {
    const seen: string[] = []
    for (const raw of next) {
      const check = validateEnumOptionDraft(String(raw ?? ''), seen)
      if (!check.ok) return check.error
      seen.push(check.value)
    }
    return null
  }

  function updateNewEnumOptions(next: unknown[]): void {
    if (!canModify) return
    const nextOptions = next.map((item) => String(item).trim()).filter(Boolean)
    newEnumOptions = nextOptions
    const currentDefault = (newDefaultValue as { value?: unknown } | undefined)
      ?.value
    if (
      typeof currentDefault === 'string' &&
      !nextOptions.includes(currentDefault)
    ) {
      newDefaultValue =
        nextOptions.length > 0
          ? { type: 'enum', value: nextOptions[0] }
          : undefined
    }
  }

  function updateOwnEnumOptions(name: string, next: unknown[]): void {
    if (!canModify) return
    const nextOptions = next.map((item) => String(item).trim()).filter(Boolean)
    if (nextOptions.length === 0) return
    ownDraft = ownDraft.map((entry) => {
      if (entry.name !== name) return entry
      const currentDefault = (
        entry.default_value as { value?: unknown } | undefined
      )?.value
      if (
        typeof currentDefault === 'string' &&
        !nextOptions.includes(currentDefault)
      ) {
        return {
          ...entry,
          options: nextOptions,
          default_value: { type: 'enum', value: nextOptions[0] },
        }
      }
      return { ...entry, options: nextOptions }
    })
  }

  function commitComposerProperty(focusNameAfter: boolean): boolean {
    if (!canModify || !composerValidation.ok) return false
    const entry = composerValidation.entry
    ownDraft = [...ownDraft, entry]
    newName = ''
    newType = 'string'
    newItemType = 'string'
    newEnumOptions = []
    newDefaultValue = undefined
    statusAnnouncement = `Added "${entry.name}" to draft schema.`
    if (focusNameAfter) nameInputEl?.focus()
    return true
  }

  function handleAddProperty(event: SubmitEvent): void {
    event.preventDefault()
    commitComposerProperty(true)
  }

  function removeOwnEntry(name: string): void {
    if (!canModify) return
    ownDraft = ownDraft.filter((entry) => entry.name !== name)
    statusAnnouncement = `Removed "${name}" from draft schema.`
  }

  function changeOwnEntryType(name: string, nextType: PropertyType): void {
    if (!canModify) return
    ownDraft = ownDraft.map((entry) => {
      if (entry.name !== name) return entry
      if (nextType === 'list') {
        return {
          name: entry.name,
          type: 'list',
          item_type: entry.item_type ?? 'string',
        }
      }
      if (nextType === 'enum') {
        const options =
          entry.options && entry.options.length > 0
            ? entry.options
            : ['option_1']
        return {
          name: entry.name,
          type: 'enum',
          options,
        }
      }
      return {
        name: entry.name,
        type: nextType,
      }
    })
  }

  function changeOwnListItemType(name: string, nextItemType: string): void {
    if (!canModify) return
    ownDraft = ownDraft.map((entry) => {
      if (entry.name !== name) return entry
      return {
        name: entry.name,
        type: 'list',
        item_type: nextItemType,
      }
    })
  }

  function changeOwnDefaultValue(name: string, nextValue: unknown): void {
    if (!canModify) return
    ownDraft = ownDraft.map((entry) =>
      entry.name === name
        ? { ...entry, default_value: cloneValue(nextValue) }
        : entry,
    )
  }

  function clearOwnDefaultValue(name: string): void {
    if (!canModify) return
    ownDraft = ownDraft.map((entry) => {
      if (entry.name !== name) return entry
      const copy = { ...entry }
      delete copy.default_value
      return copy
    })
  }

  function resetDraft(): void {
    ownDraft = cloneEntries(schema.own)
    newName = ''
    newType = 'string'
    newItemType = 'string'
    newEnumOptions = []
    newDefaultValue = undefined
    statusAnnouncement = 'Schema changes reset.'
  }

  async function handleSave(): Promise<void> {
    if (!canModify || !onsave || saving) return
    if (hasPendingComposer && composerValidation.ok) {
      commitComposerProperty(false)
    } else if (hasPendingComposer && !isDirty) {
      return
    }
    await onsave(cloneEntries(ownDraft))
  }
</script>

<section class="folder-schema-panel" aria-labelledby={headingId}>
  <div class="folder-schema-header">
    <h2 id={headingId} class="folder-schema-heading">
      <button
        type="button"
        class="folder-schema-toggle"
        aria-expanded={open}
        aria-controls={bodyId}
        onclick={() => {
          open = !open
        }}
      >
        <Icon
          name="chevron-right"
          size={14}
          class={open
            ? 'folder-schema-chevron open'
            : 'folder-schema-chevron'}
        />
        <span>Property schema</span>
        <span class="folder-schema-summary">{summaryLabel}</span>
      </button>
    </h2>
    {#if (isDirty || hasPendingComposer) && !open}
      <span class="folder-schema-dirty-badge">Unsaved changes</span>
    {/if}
  </div>

  <p role="status" class="visually-hidden">{statusAnnouncement}</p>

  {#if open}
    <div id={bodyId} class="folder-schema-body" class:locked={!canModify}>
      {#if inheritedCustom.length > 0}
        <div class="folder-schema-group">
          <h3 class="folder-schema-subheading">Inherited from parent directories</h3>
          <table class="folder-schema-table">
            <thead>
              <tr>
                <th scope="col">Name</th>
                <th scope="col">Type</th>
                <th scope="col">Default &amp; options</th>
                <th scope="col">Source</th>
              </tr>
            </thead>
            <tbody>
              {#each inheritedCustom as entry (entry.name)}
                <tr class="folder-schema-tr-locked">
                  <td class="folder-schema-cell-name">
                    <span class="folder-schema-name">
                      <Icon name="lock" size={12} class="folder-schema-lock-icon" />
                      <code>{entry.name}</code>
                    </span>
                  </td>
                  <td class="folder-schema-cell-type">
                    <span class="folder-schema-type-label">{formatSchemaEntryType(entry)}</span>
                  </td>
                  <td class="folder-schema-cell-details">
                    <div class="folder-schema-details-stack">
                      {#if entry.default_value !== undefined}
                        <span class="folder-schema-default-display">
                          <span class="folder-schema-default-label">Default:</span>
                          <PropertyValueDisplay
                            value={entry.default_value}
                            documents={displayDocuments}
                            users={displayUsers}
                            onOpenDocument={() => {}}
                          />
                        </span>
                      {/if}
                      {#if entry.type === 'enum' && entry.options && entry.options.length > 0}
                        <span class="folder-schema-enum-group">
                          {#if entry.default_value !== undefined}
                            <span class="folder-schema-default-label">Options:</span>
                          {/if}
                          <ul
                            class="folder-schema-enum-pills"
                            aria-label={`Options for ${entry.name}`}
                          >
                            {#each entry.options as option (option)}
                              <li class="folder-schema-enum-pill">{option}</li>
                            {/each}
                          </ul>
                        </span>
                      {:else if entry.default_value === undefined}
                        <span class="muted">—</span>
                      {/if}
                    </div>
                  </td>
                  <td class="folder-schema-cell-source">
                    Inherited from {sourceLabel(entry)}
                  </td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
      {/if}

      <div class="folder-schema-group">
        <h3 class="folder-schema-subheading">Enforced by this directory</h3>
        {#if ownDraft.length === 0}
          <p class="folder-schema-empty muted">
            No additional property restrictions on this directory.
          </p>
        {:else if !canModify}
          <table class="folder-schema-table">
            <thead>
              <tr>
                <th scope="col">Name</th>
                <th scope="col">Type</th>
                <th scope="col">Default &amp; options</th>
              </tr>
            </thead>
            <tbody>
              {#each ownDraft as entry (entry.name)}
                <tr>
                  <td class="folder-schema-cell-name">
                    <span class="folder-schema-name">
                      <code>{entry.name}</code>
                    </span>
                  </td>
                  <td class="folder-schema-cell-type">
                    <span class="folder-schema-type-label">{formatSchemaEntryType(entry)}</span>
                  </td>
                  <td class="folder-schema-cell-details">
                    <div class="folder-schema-details-stack">
                      {#if entry.default_value !== undefined}
                        <span class="folder-schema-default-display">
                          <span class="folder-schema-default-label">Default:</span>
                          <PropertyValueDisplay
                            value={entry.default_value}
                            documents={displayDocuments}
                            users={displayUsers}
                            onOpenDocument={() => {}}
                          />
                        </span>
                      {/if}
                      {#if entry.type === 'enum' && entry.options && entry.options.length > 0}
                        <span class="folder-schema-enum-group">
                          {#if entry.default_value !== undefined}
                            <span class="folder-schema-default-label">Options:</span>
                          {/if}
                          <ul
                            class="folder-schema-enum-pills"
                            aria-label={`Options for ${entry.name}`}
                          >
                            {#each entry.options as option (option)}
                              <li class="folder-schema-enum-pill">{option}</li>
                            {/each}
                          </ul>
                        </span>
                      {:else if entry.default_value === undefined}
                        <span class="muted">—</span>
                      {/if}
                    </div>
                  </td>
                </tr>
              {/each}
            </tbody>
          </table>
        {:else}
          <div class="folder-schema-own-grid-head" aria-hidden="true">
            <span>Name</span>
            <span>Type</span>
            <span>Default value</span>
            <span></span>
          </div>
          <ul class="folder-schema-list">
            {#each ownDraft as entry (entry.name)}
              {@const ownEnumInputId = `${componentId}-own-enum-${entry.name}`}
              <li class="folder-schema-row">
                <div class="folder-schema-own-grid">
                  <span class="folder-schema-name">
                    <code>{entry.name}</code>
                  </span>
                  <div class="folder-schema-type-controls">
                    <div class="folder-schema-select-wrap">
                      <Select
                        ariaLabel={`Type for ${entry.name}`}
                        value={entry.type}
                        options={SCHEMA_PROPERTY_TYPE_OPTIONS}
                        disabled={saving}
                        onchange={(next) =>
                          changeOwnEntryType(entry.name, next as PropertyType)}
                      />
                    </div>
                    {#if entry.type === 'list'}
                      <div class="folder-schema-select-wrap">
                        <Select
                          ariaLabel={`List item type for ${entry.name}`}
                          value={entry.item_type ?? 'string'}
                          options={LIST_ITEM_TYPE_OPTIONS}
                          disabled={saving}
                          onchange={(next) =>
                            changeOwnListItemType(entry.name, next)}
                        />
                      </div>
                    {/if}
                  </div>
                  <div class="folder-schema-default-editor">
                    <PropertyValueEditor
                      value={entry.default_value ?? defaultSchemaValue(entry)}
                      documents={editorDocuments}
                      users={editorUsers}
                      showType={false}
                      lockedItemType={true}
                      enumOptions={entry.options ?? undefined}
                      placeholder="No default"
                      readOnly={saving}
                      onchange={(next) =>
                        changeOwnDefaultValue(entry.name, next)}
                    />
                    {#if entry.default_value !== undefined}
                      <button
                        type="button"
                        class="icon-button borderless folder-schema-clear-btn"
                        title={`Clear default value for ${entry.name}`}
                        aria-label={`Clear default value for ${entry.name}`}
                        disabled={saving}
                        onclick={() => clearOwnDefaultValue(entry.name)}
                      >
                        ×
                      </button>
                    {/if}
                  </div>
                  <button
                    type="button"
                    class="icon-button danger folder-schema-remove"
                    title={`Remove ${entry.name}`}
                    aria-label={`Remove property ${entry.name}`}
                    disabled={saving}
                    onclick={() => removeOwnEntry(entry.name)}
                  >
                    <Icon name="trash" size={14} />
                  </button>
                </div>

                {#if entry.type === 'enum'}
                  <div class="folder-schema-enum-strip">
                    <label for={ownEnumInputId} class="folder-schema-strip-label">
                      Options
                    </label>
                    <div class="folder-schema-enum-editor">
                      <ListValueEditor
                        items={entry.options ?? []}
                        itemType="string"
                        documents={editorDocuments}
                        users={editorUsers}
                        readOnly={saving}
                        lockedItemType={true}
                        showItemType={false}
                        commitInPlace={true}
                        draftId={ownEnumInputId}
                        draftPlaceholder="Add option"
                        draftAriaLabel={`New option for ${entry.name}`}
                        groupAriaLabel={`Options for ${entry.name}`}
                        addButtonLabel={`Add option to ${entry.name}`}
                        minItems={1}
                        minItemsError="An enum property must keep at least one option."
                        unique={true}
                        validateItems={validateEnumOptionsList}
                        onchange={(next) =>
                          updateOwnEnumOptions(entry.name, next)}
                      />
                    </div>
                  </div>
                {/if}
              </li>
            {/each}
          </ul>
        {/if}
      </div>

      {#if canEdit && !isEmpty}
        <p class="folder-schema-note muted">
          Property schema can only be changed when this directory and its
          subfolders are empty.
        </p>
      {:else if canModify}
        <form
          class="folder-schema-composer"
          aria-labelledby={formHeadingId}
          novalidate
          onsubmit={handleAddProperty}
        >
          <h3 id={formHeadingId} class="folder-schema-subheading">
            Add property
          </h3>

          <div class="folder-schema-composer-grid">
            <div class="folder-schema-field">
              <label for={nameInputId}>Property name</label>
              <input
                bind:this={nameInputEl}
                id={nameInputId}
                name="property_name"
                type="text"
                class="folder-schema-input folder-schema-input-mono"
                bind:value={newName}
                placeholder="e.g. Status"
                autocomplete="off"
                autocorrect="off"
                autocapitalize="none"
                spellcheck="false"
                enterkeyhint="next"
                required
                aria-invalid={nameError ? 'true' : undefined}
                aria-describedby={nameError ? nameErrorId : undefined}
                disabled={saving}
              />
              {#if nameError}
                <p id={nameErrorId} class="field-error">{nameError}</p>
              {/if}
            </div>

            <div class="folder-schema-field">
              <label for={typeSelectId}>Type</label>
              <div class="folder-schema-type-controls">
                <div class="folder-schema-select-wrap">
                  <Select
                    id={typeSelectId}
                    name="property_type"
                    value={newType}
                    options={SCHEMA_PROPERTY_TYPE_OPTIONS}
                    disabled={saving}
                    onchange={(next) => {
                      newType = next as PropertyType
                      newDefaultValue = undefined
                      if (newType !== 'enum') {
                        newEnumOptions = []
                      }
                    }}
                  />
                </div>
                {#if newType === 'list'}
                  <div class="folder-schema-select-wrap">
                    <Select
                      id={itemTypeSelectId}
                      name="item_type"
                      ariaLabel="Item type"
                      value={newItemType}
                      options={LIST_ITEM_TYPE_OPTIONS}
                      disabled={saving}
                      onchange={(next) => {
                        newItemType = next
                        newDefaultValue = undefined
                      }}
                    />
                  </div>
                {/if}
              </div>
            </div>

            <div class="folder-schema-field">
              <span class="folder-schema-field-label">Default value</span>
              {#if newType === 'enum' && newEnumOptions.length === 0}
                <span class="folder-schema-default-placeholder muted">
                  Add options below first
                </span>
              {:else}
                <div class="folder-schema-default-editor">
                  <PropertyValueEditor
                    value={newDefaultValue ??
                      defaultSchemaValue({
                        type: newType,
                        item_type: newType === 'list' ? newItemType : undefined,
                        options: newType === 'enum' ? newEnumOptions : undefined,
                      })}
                    documents={editorDocuments}
                    users={editorUsers}
                    showType={false}
                    lockedItemType={true}
                    enumOptions={newType === 'enum' ? newEnumOptions : undefined}
                    placeholder="Optional"
                    readOnly={saving}
                    onchange={(next) => {
                      newDefaultValue = next
                    }}
                  />
                  {#if newDefaultValue !== undefined}
                    <button
                      type="button"
                      class="icon-button borderless folder-schema-clear-btn"
                      title="Clear default value"
                      aria-label="Clear default value"
                      disabled={saving}
                      onclick={() => {
                        newDefaultValue = undefined
                      }}
                    >
                      ×
                    </button>
                  {/if}
                </div>
                {#if defaultValueError}
                  <p id={defaultErrorId} class="field-error">
                    {defaultValueError}
                  </p>
                {/if}
              {/if}
            </div>
          </div>

          {#if newType === 'enum'}
            <div class="folder-schema-enum-strip">
              <label for={enumInputId} class="folder-schema-strip-label">
                Options
              </label>
              <div class="folder-schema-enum-editor">
                <ListValueEditor
                  items={newEnumOptions}
                  itemType="string"
                  documents={editorDocuments}
                  users={editorUsers}
                  readOnly={saving}
                  lockedItemType={true}
                  showItemType={false}
                  commitInPlace={true}
                  draftId={enumInputId}
                  draftPlaceholder="Add option"
                  draftAriaLabel="Options"
                  groupAriaLabel="Enum options"
                  addButtonLabel="Add option"
                  unique={true}
                  validateItems={validateEnumOptionsList}
                  onchange={updateNewEnumOptions}
                />
              </div>
            </div>
          {/if}

          <div class="folder-schema-composer-footer">
            <button
              type="submit"
              class="secondary small folder-schema-add-btn"
              disabled={!canAddProperty}
            >
              Add property
            </button>
          </div>
        </form>
      {/if}

      <details class="folder-schema-structural">
        <summary class="folder-schema-structural-summary">
          <Icon
            name="chevron-right"
            size={12}
            class="folder-schema-structural-chevron"
          />
          <Icon name="lock" size={12} class="folder-schema-lock-icon" />
          <span>
            Workspace structural properties ({inheritedStructural.length} locked)
          </span>
        </summary>
        <table class="folder-schema-table folder-schema-structural-table">
          <tbody>
            {#each inheritedStructural as entry (entry.name)}
              <tr class="folder-schema-tr-locked">
                <td class="folder-schema-cell-name">
                  <span class="folder-schema-name">
                    <Icon name="lock" size={12} class="folder-schema-lock-icon" />
                    <code>{entry.name}</code>
                  </span>
                </td>
                <td class="folder-schema-cell-type">
                  <div class="folder-schema-details-stack">
                    <span class="folder-schema-type-label">{formatSchemaEntryType(entry)}</span>
                    {#if entry.type === 'enum' && entry.options && entry.options.length > 0}
                      <ul
                        class="folder-schema-enum-pills"
                        aria-label={`Options for ${entry.name}`}
                      >
                        {#each entry.options as option (option)}
                          <li class="folder-schema-enum-pill">{option}</li>
                        {/each}
                      </ul>
                    {/if}
                  </div>
                </td>
                <td class="folder-schema-cell-source">{sourceLabel(entry)}</td>
              </tr>
            {/each}
          </tbody>
        </table>
      </details>

      {#if canModify}
        <div class="folder-schema-footer">
          <p class="folder-schema-note muted">
            New documents created in or moved into this directory and its
            subfolders will enforce these properties.
          </p>
          <div class="folder-schema-actions">
            {#if isDirty || hasPendingComposer}
              <button
                type="button"
                class="secondary"
                disabled={saving}
                onclick={resetDraft}
              >
                Reset
              </button>
            {/if}
            <button
              type="button"
              class="primary"
              disabled={!canSave}
              onclick={() => void handleSave()}
            >
              {saving ? 'Saving…' : 'Save schema'}
            </button>
          </div>
        </div>

        {#if saveError}
          <p class="error small" role="alert">{saveError}</p>
        {/if}
      {/if}
    </div>
  {/if}
</section>
