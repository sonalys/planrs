<script lang="ts">
  import PopupForm from '@/lib/forms/PopupForm.svelte'
  import Select from '@/lib/forms/Select.svelte'
  import { floatAnchoredPanel, focusOnMount } from '@/lib/utils/actions'
  import {
    PROPERTY_TYPE_OPTIONS,
    type PropertyType,
    tableColumnType,
  } from '@/lib/models/properties'
  import type { TableColumnEditorState } from '@/lib/table/tableEditors'

  interface Props {
    editor: TableColumnEditorState
    unpublished: boolean
    onclose: () => void
    /** The draft belongs to the page; the panel only reports edits to it. */
    onchange: (draft: { name?: string; type?: PropertyType }) => void
    onSave: () => void
    onRemove: () => void
  }

  let { editor, unpublished, onclose, onchange, onSave, onRemove }: Props =
    $props()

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
  <!-- A real form, so Enter in the name field saves like the button does. -->
  <form
    onsubmit={(event) => {
      event.preventDefault()
      onSave()
    }}
  >
    <label class="checklist-page-field">
      <span>Column name</span>
      <input
        value={editor.name}
        placeholder="Status"
        aria-label="Column name"
        aria-invalid={editor.error ? 'true' : undefined}
        aria-describedby={editor.error ? 'table-column-editor-error' : undefined}
        use:focusOnMount
        oninput={(event) => onchange({ name: event.currentTarget.value })}
      />
    </label>
    <label class="checklist-page-field">
      <span>Type</span>
      <Select
        ariaLabel="Column type"
        value={editor.type}
        options={PROPERTY_TYPE_OPTIONS}
        onchange={(value) => onchange({ type: tableColumnType(value) })}
      />
    </label>
    {#if editor.error}
      <p id="table-column-editor-error" class="error small" role="alert">
        {editor.error}
      </p>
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
        type="submit"
        class="small"
        disabled={editor.name.trim() === ''}
      >
        {editor.mode === 'edit' ? 'Save' : 'Add column'}
      </button>
    </div>
  </form>
</PopupForm>
