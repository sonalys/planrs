<script lang="ts">
  import { tick, type ComponentProps } from 'svelte'
  import Icon from '@/lib/components/common/Icon.svelte'
  import PropertyValueDisplay from './PropertyValueDisplay.svelte'
  import PropertyValueEditor from './PropertyValueEditor.svelte'
  import ColorField from '@/lib/forms/ColorField.svelte'
  import Select from '@/lib/forms/Select.svelte'
  import type { DocumentId, UserId } from '@/lib/models/ids'
  import {
    newPropertyProblem,
    PROPERTY_TYPE_OPTIONS,
    propertyEntry,
    type NewPropertyProblem,
    type PropertyType,
  } from '@/lib/models/properties'
  import type { ReferenceTargetDetails } from '@/lib/models/referencePicker'

  const PROPERTY_TYPE_RESERVE = PROPERTY_TYPE_OPTIONS.reduce(
    (widest, option) =>
      option.label.length > widest.length ? option.label : widest,
    '',
  )

  interface Props {
    properties: Array<[string, unknown]>
    pageCanWrite: boolean
    propertiesOpen: boolean
    editingProperty: string | null
    propertyNameDraft: string
    newPropertyName: string
    newPropertyType: PropertyType
    newPropertyValue: string
    newPropertyReference: unknown
    linkOptions: ComponentProps<typeof PropertyValueEditor>['documents']
    propertyUserOptions: Array<{ id: UserId; username: string }>
    propertyDocumentOptions: ComponentProps<typeof PropertyValueDisplay>['documents']
    referenceValues: ComponentProps<typeof PropertyValueDisplay>['referenceValues']
    referenceAccess?: ComponentProps<typeof PropertyValueDisplay>['referenceAccess']
    onOpenDocument: ComponentProps<typeof PropertyValueDisplay>['onOpenDocument']
    onOpenUser: ComponentProps<typeof PropertyValueDisplay>['onOpenUser']
    loadReferenceTarget: (
      id: DocumentId,
    ) => Promise<ReferenceTargetDetails>
    toggleProperties: () => void
    beginPropertyRowEdit: (event: MouseEvent, name: string) => void
    handlePropertyRowFocusOut: (event: FocusEvent, name: string) => void
    finishPropertyEdit: () => void
    renamePageProperty: (
      oldName: string,
      rawName: string,
      keepEditing: boolean,
    ) => Promise<void>
    changePropertyType: (name: string, type: PropertyType) => Promise<void>
    savePageProperties: (
      properties: Record<string, unknown>,
      replace?: boolean,
    ) => Promise<boolean>
    confirmRemovePageProperty: (name: string) => void
    startPropertyEdit: (name: string, focusName?: boolean) => Promise<void>
    addPageProperty: () => Promise<void>
    /** Whether the `url` property `name` is waiting for its preview (FR-PROP-068). */
    linkPreviewPending?: (name: string) => boolean
    /**
     * An arrow key on a row of the table (FR-PROP-072, FR-PROP-073): move
     * from `from` to the next or previous row, the page title, or the page's
     * first block. Returns whether focus moved.
     */
    onarrow?: (from: HTMLElement, direction: -1 | 1) => boolean
  }

  let {
    properties,
    pageCanWrite,
    propertiesOpen,
    editingProperty,
    propertyNameDraft = $bindable(),
    newPropertyName = $bindable(),
    newPropertyType = $bindable(),
    newPropertyValue = $bindable(),
    newPropertyReference = $bindable(),
    linkOptions,
    propertyUserOptions,
    propertyDocumentOptions,
    referenceValues,
    referenceAccess,
    onOpenDocument,
    onOpenUser,
    loadReferenceTarget,
    toggleProperties,
    beginPropertyRowEdit,
    handlePropertyRowFocusOut,
    finishPropertyEdit,
    renamePageProperty,
    changePropertyType,
    savePageProperties,
    confirmRemovePageProperty,
    startPropertyEdit,
    addPageProperty,
    linkPreviewPending,
    onarrow,
  }: Props = $props()

  let section = $state<HTMLElement | null>(null)
  let newNameInput = $state<HTMLInputElement | null>(null)
  let draftProblem = $state<NewPropertyProblem | null>(null)
  let invalidValueField: HTMLElement | null = null

  /**
   * Add the drafted property. The problem is shown on the field at fault here;
   * the add callback still runs so its own validation and message stay in
   * charge of what is saved.
   */
  async function addDraftProperty(viaKeyboard: boolean): Promise<void> {
    draftProblem = newPropertyProblem(
      newPropertyName,
      newPropertyType,
      newPropertyValue,
      properties.map(([name]) => name),
    )
    await addPageProperty()
    // A cleared draft means the property was added; the next name goes here.
    if (viaKeyboard && newPropertyName === '') newNameInput?.focus()
  }

  function handleNewPropertyFocusOut(event: FocusEvent): void {
    const row = event.currentTarget as HTMLElement
    const related = event.relatedTarget as Node | null
    if (related !== null) {
      if (!row.contains(related) && newPropertyName.trim() !== '') {
        void addDraftProperty(false)
      }
      return
    }
    // No destination usually means the focused control was removed, as when
    // the reference picker changes stage. Let focus settle before deciding
    // that the row was left.
    setTimeout(() => {
      if (!row.isConnected || newPropertyName.trim() === '') return
      const active = document.activeElement
      if (active instanceof Node && row.contains(active)) return
      if (row.querySelector('.reference-picker')) return
      void addDraftProperty(false)
    }, 0)
  }

  function propertyRow(name: string): HTMLElement | undefined {
    return [
      ...(section?.querySelectorAll<HTMLElement>('tr[data-property-row]') ??
        []),
    ].find((row) => row.dataset.propertyRow === name)
  }

  /** Close the row from the keyboard and keep focus on it. */
  async function closePropertyEdit(name: string): Promise<void> {
    finishPropertyEdit()
    await tick()
    propertyRow(name)
      ?.querySelector<HTMLElement>('.property-row-edit')
      ?.focus()
  }

  function handleRowFocusOut(event: FocusEvent, name: string): void {
    const row = event.currentTarget as HTMLElement
    const related = event.relatedTarget as Node | null
    const field = invalidValueField
    if (field && !(related !== null && row.contains(related))) {
      if (
        field.isConnected &&
        field.getAttribute('aria-invalid') === 'true'
      ) {
        // Closing the row would drop a draft that could not be saved, with its
        // message. Keep the row open instead, but let the writer go: pulling
        // focus back would trap them in the field until they fix it.
        return
      }
      invalidValueField = null
    }
    handlePropertyRowFocusOut(event, name)
  }

  /** ArrowUp or ArrowDown without a modifier, as a row move; else null. */
  function arrowDirection(event: KeyboardEvent): -1 | 1 | null {
    if (
      event.defaultPrevented ||
      event.isComposing ||
      event.shiftKey ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey
    ) {
      return null
    }
    if (event.key === 'ArrowUp') return -1
    if (event.key === 'ArrowDown') return 1
    return null
  }

  /**
   * ArrowUp or ArrowDown in a field of the new-property row moves on from the
   * row, as from any other row (FR-PROP-072, FR-PROP-077). Leaving it adds a
   * drafted property, as leaving the row does (FR-PROP-011).
   */
  function leaveNewRow(event: KeyboardEvent): void {
    const direction = arrowDirection(event)
    if (direction === null) return
    const field = event.currentTarget as HTMLInputElement
    // A selection in a text field collapses first, as in a heading. A
    // checkbox has none to collapse.
    if (field.type === 'text' && field.selectionStart !== field.selectionEnd) {
      return
    }
    if (onarrow?.(field, direction)) {
      event.preventDefault()
    }
  }

  function handleRowKeydown(event: KeyboardEvent, name: string): void {
    if (editingProperty === name && event.key === 'Escape') {
      event.preventDefault()
      void closePropertyEdit(name)
      return
    }
    const row = event.currentTarget as HTMLElement
    const target = event.target
    // Only the row itself and its edit control move between rows; the
    // fields of an open row keep their arrow keys (FR-PROP-076).
    const onRow = target === row
    const onEditControl =
      target instanceof Element &&
      target.matches('.property-row-edit') &&
      row.contains(target)
    if (!onRow && !onEditControl) return
    const direction = arrowDirection(event)
    if (direction !== null) {
      // FR-PROP-072, FR-PROP-073. With nowhere to go the key is left alone,
      // so the page can still scroll.
      if (onarrow?.(row, direction)) event.preventDefault()
      return
    }
    if (
      onRow &&
      event.key === 'Enter' &&
      !event.repeat &&
      !event.isComposing &&
      !event.shiftKey &&
      !event.altKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      pageCanWrite &&
      editingProperty !== name
    ) {
      // FR-PROP-075: Enter opens the row, as a press on its value does.
      event.preventDefault()
      void startPropertyEdit(name)
    }
  }
</script>

<section
  bind:this={section}
  class="page-properties"
  class:collapsed={!propertiesOpen}
  aria-label="Page properties"
>
  <h2>
    <button
      type="button"
      class="page-properties-toggle"
      aria-expanded={propertiesOpen}
      aria-controls="page-properties-table"
      onclick={() => toggleProperties()}
    >
      <Icon name="chevron-right" class="properties-chevron" />
      <span>Properties</span>
    </button>
  </h2>
  {#if propertiesOpen}
    <table id="page-properties-table">
      <thead>
        <tr>
          <th>Name</th>
          <th>Type</th>
          <th>Value</th>
          <th aria-label="Actions"></th>
        </tr>
      </thead>
      <tbody>
        {#each properties as [name, value] (name)}
          {@const entry = propertyEntry(value)}
          <!-- The row is an arrow-key stop, not a Tab stop (FR-PROP-072);
               Enter opens it for a writer (FR-PROP-075). -->
          <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
          <tr
            data-property-row={name}
            data-property-stop
            tabindex="-1"
            aria-keyshortcuts={pageCanWrite && editingProperty !== name
              ? 'Enter'
              : undefined}
            class:property-editing={editingProperty === name}
            class:property-row-editable={pageCanWrite &&
              editingProperty !== name}
            onclick={(event) => beginPropertyRowEdit(event, name)}
            onfocusout={(event) => handleRowFocusOut(event, name)}
            onkeydown={(event) => handleRowKeydown(event, name)}
          >
            <td data-property-name-cell>
              {#if editingProperty === name && pageCanWrite}
                <input
                  class="property-name-input"
                  data-property-name-input={name}
                  bind:value={propertyNameDraft}
                  size={Math.max(1, name.length)}
                  aria-label={`Property name ${name}`}
                  onfocusout={(event) => {
                    const related = event.relatedTarget as
                      | HTMLElement
                      | null
                    const keepEditing =
                      related !== null &&
                      event.currentTarget
                        .closest('tr')
                        ?.contains(related) === true
                    void renamePageProperty(
                      name,
                      event.currentTarget.value,
                      keepEditing,
                    )
                  }}
                  onkeydown={(event) => {
                    if (event.key === 'Enter') {
                      event.preventDefault()
                      void renamePageProperty(
                        name,
                        event.currentTarget.value,
                        true,
                      )
                    } else if (event.key === 'Escape') {
                      // Closing the row removes this input, and its focus
                      // loss renames from what the field holds. Put the name
                      // back first; the row's own handler then closes it.
                      event.currentTarget.value = name
                      propertyNameDraft = name
                    }
                  }}
                />
              {:else}
                <code title={name}>{name}</code>
              {/if}
            </td>
            <td>
              <span class="property-type-cell">
                <span class="property-type-reserve" aria-hidden="true">
                  {PROPERTY_TYPE_RESERVE}
                </span>
                {#if editingProperty === name && pageCanWrite}
                  <Select
                    ariaLabel={`Type of ${name}`}
                    value={entry.type}
                    options={PROPERTY_TYPE_OPTIONS}
                    onchange={(value) =>
                      void changePropertyType(
                        name,
                        value as PropertyType,
                      )}
                  />
                {:else}
                  <span class="property-type-label" title={entry.type}>
                    {entry.type}
                  </span>
                {/if}
              </span>
            </td>
            <td class="property-value-cell">
              {#if editingProperty === name && pageCanWrite}
                <div
                  class="property-editor-shell"
                  data-property-editor={name}
                >
                  <PropertyValueEditor
                    value={value}
                    documents={linkOptions}
                    users={propertyUserOptions}
                    readOnly={!pageCanWrite}
                    showType={false}
                    commitInPlace
                    linkDisplayToggle
                    ondone={() => void closePropertyEdit(name)}
                    oninvalid={(field) => (invalidValueField = field)}
                    loadReferenceTarget={(id) =>
                      loadReferenceTarget(id as DocumentId)}
                    onchange={(next) =>
                      void savePageProperties({ [name]: next })}
                  />
                </div>
              {:else}
                <PropertyValueDisplay
                  {value}
                  documents={propertyDocumentOptions}
                  users={propertyUserOptions}
                  referenceValues={referenceValues}
                  {referenceAccess}
                  {onOpenDocument}
                  {onOpenUser}
                  booleanLabel={name}
                  linkLoading={linkPreviewPending?.(name) ?? false}
                  onToggleBoolean={pageCanWrite
                    ? (next) =>
                        void savePageProperties({
                          [name]: { type: 'boolean', value: next },
                        })
                    : undefined}
                />
              {/if}
            </td>
            <td>
              {#if editingProperty === name && pageCanWrite}
                <button
                  class="row-action property-row-delete"
                  title={`Delete property ${name}`}
                  aria-label={`Delete property ${name}`}
                  onclick={() => confirmRemovePageProperty(name)}
                >
                  <Icon name="trash" />
                </button>
              {:else if pageCanWrite}
                <button
                  class="row-action property-row-edit"
                  title={`Edit ${name}`}
                  aria-label={`Edit ${name}`}
                  onclick={(event) => {
                    event.stopPropagation()
                    void startPropertyEdit(name)
                  }}
                >
                  <Icon name="pencil" />
                </button>
              {/if}
            </td>
          </tr>
        {/each}
        {#if pageCanWrite}
          <tr class="new-property-row" onfocusout={handleNewPropertyFocusOut}>
            <td>
              <!-- A writer's last row of the table (FR-PROP-072). -->
              <input
                bind:this={newNameInput}
                bind:value={newPropertyName}
                data-property-stop
                size="1"
                placeholder="Name"
                aria-label="New property name"
                aria-invalid={draftProblem?.field === 'name' ? 'true' : undefined}
                aria-describedby={draftProblem?.field === 'name'
                  ? 'new-property-problem'
                  : undefined}
                oninput={() => (draftProblem = null)}
                onkeydown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault()
                    void addDraftProperty(true)
                    return
                  }
                  leaveNewRow(event)
                }}
              />
              {#if draftProblem?.field === 'name'}
                <p id="new-property-problem" class="error small">
                  {draftProblem.message}
                </p>
              {/if}
            </td>
            <td>
              <span class="property-type-cell">
                <span class="property-type-reserve" aria-hidden="true">
                  {PROPERTY_TYPE_RESERVE}
                </span>
                <Select
                  ariaLabel="New property type"
                  variant="inline"
                  value={newPropertyType}
                  options={PROPERTY_TYPE_OPTIONS}
                  onchange={(value) => {
                    draftProblem = null
                    newPropertyType = value as PropertyType
                  }}
                />
              </span>
            </td>
            <td class="property-value-cell">
              {#if newPropertyType === 'reference'}
                <PropertyValueEditor
                  value={{
                    type: 'reference',
                    value: newPropertyReference,
                  }}
                  documents={linkOptions}
                  users={propertyUserOptions}
                  showType={false}
                  loadReferenceTarget={(id) =>
                    loadReferenceTarget(id as DocumentId)}
                  onchange={(next) => {
                    const entry = propertyEntry(next)
                    newPropertyReference = entry.value
                    const reference = entry.value as {
                      $ref?: unknown
                    } | null
                    newPropertyValue =
                      typeof reference?.$ref === 'string'
                        ? reference.$ref
                        : ''
                  }}
                />
              {:else if newPropertyType === 'user'}
                <Select
                  ariaLabel="New property value"
                  value={newPropertyValue}
                  options={[
                    { value: '', label: 'Choose a user…' },
                    ...propertyUserOptions.map((option) => ({
                      value: option.id,
                      label: `@${option.username}`,
                    })),
                  ]}
                  onchange={(value) => {
                    draftProblem = null
                    newPropertyValue = value
                  }}
                />
              {:else if newPropertyType === 'boolean'}
                <label class="property-boolean-field">
                  <input
                    type="checkbox"
                    class="property-boolean"
                    checked={newPropertyValue === 'true'}
                    aria-label="New property value"
                    onchange={(event) => {
                      draftProblem = null
                      newPropertyValue = event.currentTarget.checked
                        ? 'true'
                        : 'false'
                    }}
                    onkeydown={(event) => {
                      // A checkbox has no use for Enter of its own, so it
                      // adds the property like the text fields do.
                      if (event.key === 'Enter') {
                        event.preventDefault()
                        void addDraftProperty(true)
                        return
                      }
                      // Nor for the arrows: they move between rows
                      // (FR-PROP-077).
                      leaveNewRow(event)
                    }}
                  />
                </label>
              {:else if newPropertyType === 'list' || newPropertyType === 'dict'}
                <span class="muted small">
                  Add, then fill it in.
                </span>
              {:else if newPropertyType === 'color'}
                <!-- Enter that saves a typed colour adds the property, as
                     Enter in a text value does (FR-PROP-058). -->
                <ColorField
                  value={newPropertyValue}
                  ariaLabel="New property value"
                  describedBy={draftProblem?.field === 'value'
                    ? 'new-property-problem'
                    : undefined}
                  onchange={(next) => {
                    draftProblem = null
                    newPropertyValue = next
                  }}
                  ondone={() => void addDraftProperty(true)}
                />
              {:else}
                <input
                  type={newPropertyType === 'date'
                    ? 'date'
                    : 'text'}
                  bind:value={newPropertyValue}
                  placeholder="value"
                  aria-label="New property value"
                  aria-invalid={draftProblem?.field === 'value'
                    ? 'true'
                    : undefined}
                  aria-describedby={draftProblem?.field === 'value'
                    ? 'new-property-problem'
                    : undefined}
                  oninput={() => (draftProblem = null)}
                  onkeydown={(event) => {
                    if (event.key === 'Enter') {
                      event.preventDefault()
                      void addDraftProperty(true)
                      return
                    }
                    // A date field steps its value with the arrows; a text
                    // value moves between rows as the name does (FR-PROP-077).
                    if (newPropertyType !== 'date') leaveNewRow(event)
                  }}
                />
              {/if}
              {#if draftProblem?.field === 'value'}
                <p id="new-property-problem" class="error small">
                  {draftProblem.message}
                </p>
              {/if}
            </td>
            <td></td>
          </tr>
        {/if}
      </tbody>
    </table>
  {/if}
</section>
