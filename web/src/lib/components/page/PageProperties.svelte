<script lang="ts">
  import type { ComponentProps } from 'svelte'
  import Icon from '@/lib/components/common/Icon.svelte'
  import PropertyValueDisplay from './PropertyValueDisplay.svelte'
  import PropertyValueEditor from './PropertyValueEditor.svelte'
  import Select from '@/lib/forms/Select.svelte'
  import type { DocumentId, UserId } from '@/lib/models/ids'
  import { PROPERTY_TYPE_OPTIONS, propertyEntry, type PropertyType } from '@/lib/models/properties'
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
  }: Props = $props()
  function handleNewPropertyFocusOut(event: FocusEvent): void {
    const row = event.currentTarget as HTMLElement
    const related = event.relatedTarget as Node | null
    if (related !== null && row.contains(related)) return
    if (newPropertyName.trim() === '') return
    void addPageProperty()
  }
</script>

<section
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
          <th></th>
        </tr>
      </thead>
      <tbody>
        {#each properties as [name, value] (name)}
          {@const entry = propertyEntry(value)}
          <!-- svelte-ignore a11y_click_events_have_key_events a11y_no_noninteractive_element_interactions -->
          <tr
            data-property-row={name}
            class:property-editing={editingProperty === name}
            class:property-row-editable={pageCanWrite &&
              editingProperty !== name}
            onclick={(event) => beginPropertyRowEdit(event, name)}
            onfocusout={(event) =>
              handlePropertyRowFocusOut(event, name)}
            onkeydown={(event) => {
              if (
                editingProperty === name &&
                event.key === 'Escape'
              ) {
                event.preventDefault()
                finishPropertyEdit()
              }
            }}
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
                      event.preventDefault()
                      propertyNameDraft = name
                      finishPropertyEdit()
                    }
                  }}
                />
              {:else}
                <code>{name}</code>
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
              <input
                bind:value={newPropertyName}
                size="1"
                placeholder="Name"
                aria-label="New property name"
                onkeydown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault()
                    void addPageProperty()
                  }
                }}
              />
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
                  onchange={(value) =>
                    (newPropertyType = value as PropertyType)}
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
                  onchange={(value) => (newPropertyValue = value)}
                />
              {:else if newPropertyType === 'boolean'}
                <label class="property-boolean-field">
                  <input
                    type="checkbox"
                    class="property-boolean"
                    checked={newPropertyValue === 'true'}
                    aria-label="New property value"
                    onchange={(event) => {
                      newPropertyValue = event.currentTarget.checked
                        ? 'true'
                        : 'false'
                    }}
                  />
                </label>
              {:else if newPropertyType === 'list' || newPropertyType === 'dict'}
                <span class="muted small">
                  Add, then fill the children below.
                </span>
              {:else}
                <input
                  type={newPropertyType === 'date'
                    ? 'date'
                    : 'text'}
                  bind:value={newPropertyValue}
                  placeholder="value"
                  aria-label="New property value"
                  onkeydown={(event) => {
                    if (event.key === 'Enter') {
                      event.preventDefault()
                      void addPageProperty()
                    }
                  }}
                />
              {/if}
            </td>
            <td>
              <button
                class="secondary small"
                onclick={() => void addPageProperty()}
                disabled={newPropertyName.trim() === ''}
              >
                Add
              </button>
            </td>
          </tr>
        {/if}
      </tbody>
    </table>
  {/if}
</section>
