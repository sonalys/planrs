<script lang="ts">
  import { tick, type ComponentProps } from 'svelte'
  import Icon from '@/lib/components/common/Icon.svelte'
  import PropertyValueDisplay from './PropertyValueDisplay.svelte'
  import PropertyValueEditor from './PropertyValueEditor.svelte'
  import ColorField from '@/lib/components/forms/ColorField.svelte'
  import Select from '@/lib/components/forms/Select.svelte'
  import type { DocumentId, UserId } from '@/lib/models/ids'
  import {
    newPropertyProblem,
    PROPERTY_TYPE_OPTIONS,
    propertyEntry,
    propertyRowLabels,
    type NewPropertyProblem,
    type PropertyType,
  } from '@/lib/models/page/properties'
  import type { ReferenceTargetDetails } from '@/lib/models/page/referencePicker'
  import { isImeEnter } from '@/lib/utils/keyboard'

  /**
   * A row of the table: keyed by the property's id on a page read by id
   * (DR-0068 (l)), by its name elsewhere; `name` is what it shows.
   */
  interface PanelProperty {
    key: string
    name: string
    value: unknown
    /** A property whose name is empty: labelled "Unnamed property". */
    unnamed?: boolean
  }

  const PROPERTY_TYPE_RESERVE = PROPERTY_TYPE_OPTIONS.reduce(
    (widest, option) =>
      option.label.length > widest.length ? option.label : widest,
    '',
  )

  // FR-PROP-107: type-appropriate placeholders for the new-property value field.
  const NEW_PROPERTY_PLACEHOLDERS: Partial<Record<PropertyType, string>> = {
    string: 'Value',
    url: 'https://…',
    integer: '0',
    float: '0.0',
    coordinates: 'lat, lng',
  }

  interface Props {
    properties: PanelProperty[]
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
    beginPropertyRowEdit: (event: MouseEvent, key: string) => void
    handlePropertyRowFocusOut: (event: FocusEvent, key: string) => void
    finishPropertyEdit: () => void
    renamePageProperty: (
      key: string,
      rawName: string,
      keepEditing: boolean,
    ) => Promise<void>
    changePropertyType: (key: string, type: PropertyType) => Promise<void>
    /** Stores the value of the property the row `key` shows. */
    savePropertyValue: (key: string, value: unknown) => Promise<boolean>
    confirmRemovePageProperty: (key: string) => void
    startPropertyEdit: (key: string, focusName?: boolean) => Promise<void>
    addPageProperty: (options?: {
      suppressValidationNotice?: boolean
    }) => Promise<void>
    /** Whether the `url` property of row `key` waits for its preview (FR-PROP-068). */
    linkPreviewPending?: (key: string) => boolean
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
    savePropertyValue,
    confirmRemovePageProperty,
    startPropertyEdit,
    addPageProperty,
    linkPreviewPending,
    onarrow,
  }: Props = $props()

  /** FR-PROP-103: each row's name for people, unnamed ones numbered. */
  const rowLabels = $derived(propertyRowLabels(properties))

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
      properties.map((property) => property.name),
    )
    // FR-PROP-107: when the inline error already reports the validation
    // problem on the row, avoid emitting a duplicate error toast.
    await addPageProperty(
      draftProblem ? { suppressValidationNotice: true } : undefined,
    )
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

  function propertyRow(key: string): HTMLElement | undefined {
    return [
      ...(section?.querySelectorAll<HTMLElement>('tr[data-property-row]') ??
        []),
    ].find((row) => row.dataset.propertyRow === key)
  }

  /** Close the row from the keyboard and keep focus on it. */
  async function closePropertyEdit(key: string): Promise<void> {
    finishPropertyEdit()
    await tick()
    propertyRow(key)
      ?.querySelector<HTMLElement>('.property-row-edit')
      ?.focus()
  }

  function handleRowFocusOut(event: FocusEvent, key: string): void {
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
    handlePropertyRowFocusOut(event, key)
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

  function handleRowKeydown(event: KeyboardEvent, key: string): void {
    if (editingProperty === key && event.key === 'Escape') {
      event.preventDefault()
      void closePropertyEdit(key)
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
      editingProperty !== key
    ) {
      // FR-PROP-075: Enter opens the row, as a press on its value does.
      event.preventDefault()
      void startPropertyEdit(key)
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
        {#each properties as { key, name, value, unnamed } (key)}
          {@const entry = propertyEntry(value)}
          <!-- What names the row to people: never an unnamed one's id. -->
          {@const label = rowLabels.get(key) ?? name}
          <!-- The row is an arrow-key stop, not a Tab stop (FR-PROP-072);
               Enter opens it for a writer (FR-PROP-075). -->
          <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
          <tr
            data-property-row={key}
            data-property-stop
            tabindex="-1"
            aria-keyshortcuts={pageCanWrite && editingProperty !== key
              ? 'Enter'
              : undefined}
            class:property-editing={editingProperty === key}
            class:property-row-editable={pageCanWrite &&
              editingProperty !== key}
            onclick={(event) => beginPropertyRowEdit(event, key)}
            onfocusout={(event) => handleRowFocusOut(event, key)}
            onkeydown={(event) => handleRowKeydown(event, key)}
          >
            <td data-property-name-cell>
              {#if editingProperty === key && pageCanWrite}
                <input
                  class="property-name-input"
                  data-property-name-input={key}
                  bind:value={propertyNameDraft}
                  size={Math.max(1, name.length)}
                  aria-label={`Property name ${label}`}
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
                      key,
                      event.currentTarget.value,
                      keepEditing,
                    )
                  }}
                  onkeydown={(event) => {
                    if (event.key === 'Enter') {
                      event.preventDefault()
                      // An Enter that confirms an IME composition is not a
                      // rename: the name is still being typed.
                      if (isImeEnter(event)) return
                      void renamePageProperty(
                        key,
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
                {#if unnamed}
                  <span class="property-unnamed muted">{label}</span>
                {:else}
                  <code title={name}>{name}</code>
                {/if}
              {/if}
            </td>
            <td>
              <span class="property-type-cell">
                <span class="property-type-reserve" aria-hidden="true">
                  {PROPERTY_TYPE_RESERVE}
                </span>
                {#if editingProperty === key && pageCanWrite}
                  <Select
                    ariaLabel={`Type of ${label}`}
                    value={entry.type}
                    options={PROPERTY_TYPE_OPTIONS}
                    onchange={(value) =>
                      void changePropertyType(
                        key,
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
              {#if editingProperty === key && pageCanWrite}
                <div
                  class="property-editor-shell"
                  data-property-editor={key}
                >
                  <PropertyValueEditor
                    value={value}
                    documents={linkOptions}
                    users={propertyUserOptions}
                    readOnly={!pageCanWrite}
                    showType={false}
                    commitInPlace
                    linkDisplayToggle
                    ondone={() => void closePropertyEdit(key)}
                    oninvalid={(field) => (invalidValueField = field)}
                    loadReferenceTarget={(id) =>
                      loadReferenceTarget(id as DocumentId)}
                    onchange={(next) => void savePropertyValue(key, next)}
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
                  booleanLabel={label}
                  linkLoading={linkPreviewPending?.(key) ?? false}
                  onToggleBoolean={pageCanWrite
                    ? (next) =>
                        void savePropertyValue(key, {
                          type: 'boolean',
                          value: next,
                        })
                    : undefined}
                />
              {/if}
            </td>
            <td>
              {#if editingProperty === key && pageCanWrite}
                <button
                  class="row-action property-row-delete"
                  title={`Delete property ${label}`}
                  aria-label={`Delete property ${label}`}
                  onclick={() => confirmRemovePageProperty(key)}
                >
                  <Icon name="trash" />
                </button>
              {:else if pageCanWrite}
                <button
                  class="row-action property-row-edit"
                  title={`Edit ${label}`}
                  aria-label={`Edit ${label}`}
                  onclick={(event) => {
                    event.stopPropagation()
                    void startPropertyEdit(key)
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
                    // An Enter that confirms an IME composition adds nothing.
                    if (!isImeEnter(event)) void addDraftProperty(true)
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
                        if (!isImeEnter(event)) void addDraftProperty(true)
                        return
                      }
                      // Nor for the arrows: they move between rows
                      // (FR-PROP-077).
                      leaveNewRow(event)
                    }}
                  />
                </label>
              {:else if newPropertyType === 'list' || newPropertyType === 'dict'}
                <!-- FR-PROP-107: compound types have no inline draft editor, so
                     expose an explicit Add button beside the hint. -->
                <span class="new-property-compound">
                  <button
                    type="button"
                    class="secondary small new-property-add"
                    onclick={() => {
                      if (newPropertyName.trim() === '') {
                        newNameInput?.focus()
                        return
                      }
                      void addDraftProperty(true)
                    }}
                  >
                    Add
                  </button>
                  <span class="muted small">then fill it in.</span>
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
                  placeholder={NEW_PROPERTY_PLACEHOLDERS[newPropertyType] ??
                    'Value'}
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
                      // An Enter that confirms an IME composition adds nothing.
                      if (!isImeEnter(event)) void addDraftProperty(true)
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
