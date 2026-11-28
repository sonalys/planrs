<script lang="ts">
  import type { ComponentProps } from 'svelte'
  import FieldDropdown from '../../forms/FieldDropdown.svelte'
  import PopupForm from '../../forms/PopupForm.svelte'
  import SearchPicker from '../common/SearchPicker.svelte'
  import Select from '../../forms/Select.svelte'
  import { floatAnchoredPanel, focusOnMount } from '../../utils/actions'
  import { isLocalRowId } from '../../models/ids'
  import { tableCellKey } from '../../table/tableCells'
  import { PROPERTY_TYPE_OPTIONS, type PropertyType } from '../../models/properties'
  import type { DocumentId } from '../../models/ids'
  import type { TableCellSetupState } from '../../table/tableEditors'

  interface Props {
    editor: TableCellSetupState
    pageOptions: ComponentProps<typeof SearchPicker>['options']
    fieldOptions: ComponentProps<typeof FieldDropdown>['options']
    linked: boolean
    unpublished: boolean
    onclose: () => void
    onChooseDoc: (id: DocumentId) => void
    onChooseProperty: (path: string) => void
    onCreateRowPage: () => void
    onOpenNewProperty: () => void
    onClearProperty: () => void
    onCreateProperty: () => void
    onCloseNewProperty: () => void
    onLink: () => void
  }

  let {
    editor,
    pageOptions,
    fieldOptions,
    linked,
    unpublished,
    onclose,
    onChooseDoc,
    onChooseProperty,
    onCreateRowPage,
    onOpenNewProperty,
    onClearProperty,
    onCreateProperty,
    onCloseNewProperty,
    onLink,
  }: Props = $props()

  const position = (node: HTMLElement) =>
    floatAnchoredPanel(node, editor.anchor)
  const cellSelector = $derived(
    `[data-table-cell="${CSS.escape(
      tableCellKey(editor.rowRef, editor.columnId),
    )}"]`,
  )
</script>

<PopupForm
  class="table-cell-setup"
  ariaLabel="Link a table cell value"
  {position}
  keepFocus={[cellSelector]}
  {unpublished}
  focusPanel
  {onclose}
>
  <SearchPicker
    value={editor.docId}
    options={pageOptions}
    placeholder="Search pages…"
    ariaLabel="Search pages"
    onchange={(id) => onChooseDoc(id as DocumentId)}
  />
  {#if editor.loading}
    <p class="muted small">Loading properties…</p>
  {:else}
    <label class="checklist-page-field">
      <span>Property</span>
      <FieldDropdown
        value={editor.path}
        options={fieldOptions}
        placeholder="Choose a property…"
        ariaLabel="Cell property"
        onchange={onChooseProperty}
      />
    </label>
    <div class="table-cell-setup-actions">
      {#if isLocalRowId(editor.rowRef)}
        <button type="button" class="secondary small" onclick={onCreateRowPage}>
          New page
        </button>
      {/if}
      <button
        type="button"
        class="secondary small"
        disabled={editor.docId === ''}
        onclick={onOpenNewProperty}
      >
        New property
      </button>
      {#if linked}
        <button
          type="button"
          class="secondary small"
          onclick={onClearProperty}
        >
          Unlink
        </button>
      {/if}
    </div>
  {/if}
  {#if editor.newPropertyOpen}
    <div class="checklist-page-new-property">
      <input
        bind:value={editor.newPropertyName}
        placeholder="property"
        aria-label="New property name"
        use:focusOnMount
      />
      <Select
        ariaLabel="New property type"
        value={editor.newPropertyType}
        options={PROPERTY_TYPE_OPTIONS}
        onchange={(value) => {
          editor.newPropertyType = value as PropertyType
        }}
      />
      <button
        type="button"
        class="small"
        disabled={editor.newPropertyName.trim() === ''}
        onclick={onCreateProperty}
      >
        Create
      </button>
      <button
        type="button"
        class="secondary small"
        onclick={onCloseNewProperty}
      >
        Cancel
      </button>
    </div>
  {/if}
  {#if editor.error}
    <p class="error small">{editor.error}</p>
  {/if}
  <div class="checklist-page-actions">
    <button type="button" class="secondary small" onclick={onclose}>
      Cancel
    </button>
    <button
      type="button"
      class="small"
      disabled={editor.loading || editor.docId === ''}
      onclick={onLink}
    >
      {editor.path === '' ? 'Link reference' : 'Link property'}
    </button>
  </div>
</PopupForm>
