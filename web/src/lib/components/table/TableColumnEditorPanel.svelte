<script lang="ts">
  import PopupForm from '@/lib/forms/PopupForm.svelte'
  import Select from '@/lib/forms/Select.svelte'
  import { floatAnchoredPanel, focusOnMount } from '@/lib/utils/actions'
  import { PROPERTY_TYPE_OPTIONS, tableColumnType } from '@/lib/models/properties'
  import type { TableColumnEditorState } from '@/lib/table/tableEditors'

  interface Props {
    editor: TableColumnEditorState
    unpublished: boolean
    onclose: () => void
    onSave: () => void
    onRemove: () => void
  }

  let { editor, unpublished, onclose, onSave, onRemove }: Props = $props()

  const position = (node: HTMLElement) =>
    floatAnchoredPanel(node, editor.anchor)
</script>

<PopupForm
  class="table-column-editor"
  ariaLabel={editor.mode === 'edit' ? 'Edit table column' : 'New table column'}
  {position}
  keepFocus={[editor.anchor]}
  {unpublished}
  {onclose}
>
  <label class="checklist-page-field">
    <span>Column name</span>
    <input
      bind:value={editor.name}
      placeholder="Status"
      aria-label="Column name"
      use:focusOnMount
    />
  </label>
  <label class="checklist-page-field">
    <span>Type</span>
    <Select
      ariaLabel="Column type"
      value={editor.type}
      options={PROPERTY_TYPE_OPTIONS}
      onchange={(value) => {
        editor.type = tableColumnType(value)
      }}
    />
  </label>
  {#if editor.error}
    <p class="error small">{editor.error}</p>
  {/if}
  <div class="checklist-page-actions">
    {#if editor.mode === 'edit'}
      <button type="button" class="secondary small" onclick={onRemove}>
        Delete
      </button>
    {/if}
    <button type="button" class="secondary small" onclick={onclose}>
      Cancel
    </button>
    <button
      type="button"
      class="small"
      disabled={editor.name.trim() === ''}
      onclick={onSave}
    >
      {editor.mode === 'edit' ? 'Save' : 'Add column'}
    </button>
  </div>
</PopupForm>
