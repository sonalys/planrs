<script lang="ts">
  import { untrack, type ComponentProps } from 'svelte'
  import FieldDropdown from '@/lib/forms/FieldDropdown.svelte'
  import PopupForm from '@/lib/forms/PopupForm.svelte'
  import SearchPicker from '@/lib/components/common/SearchPicker.svelte'
  import Select from '@/lib/forms/Select.svelte'
  import { floatAnchoredPanel, focusOnMount } from '@/lib/utils/actions'
  import { isLocalRowId } from '@/lib/models/ids'
  import { tableCellKey } from '@/lib/table/tableCells'
  import { PROPERTY_TYPE_OPTIONS, type PropertyType } from '@/lib/models/properties'
  import type { DocumentId } from '@/lib/models/ids'
  import type { TableCellSetupState } from '@/lib/table/tableEditors'

  interface Props {
    editor: TableCellSetupState
    pageOptions: ComponentProps<typeof SearchPicker>['options']
    fieldOptions: ComponentProps<typeof FieldDropdown>['options']
    linked: boolean
    /**
     * The cell reads a property, never the page itself: an unlinked column
     * that is not a reference column (FR-TABLE-083).
     */
    propertyRequired?: boolean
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
    propertyRequired = false,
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

  // Capture anchor and cell selector once for the panel's lifetime so focusout
  // handlers running during unmount never read an inert `$derived`.
  const anchorSelector = untrack(() => editor.anchor)
  const cellSelector = untrack(
    () =>
      `[data-table-cell="${CSS.escape(
        tableCellKey(editor.rowRef, editor.columnId),
      )}"]`,
  )
  const position = (node: HTMLElement) =>
    floatAnchoredPanel(node, anchorSelector)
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
  <label class="checklist-page-field">
    <span>Page</span>
    <SearchPicker
      value={editor.docId}
      options={pageOptions}
      placeholder="Search pages…"
      ariaLabel="Search pages"
      onchange={(id) => onChooseDoc(id as DocumentId)}
    />
  </label>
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
    <p class="error small" role="alert">{editor.error}</p>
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
      {editor.path === '' && !propertyRequired ? 'Link reference' : 'Link property'}
    </button>
  </div>
</PopupForm>
