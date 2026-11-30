<script lang="ts">
  import type { ComponentProps } from 'svelte'
  import FieldDropdown from '@/lib/forms/FieldDropdown.svelte'
  import PopupForm from '@/lib/forms/PopupForm.svelte'
  import type { DocumentId } from '@/lib/models/ids'
  import type { ViewSourceEditorState } from '@/lib/table/tableEditors'
  import { floatAnchoredPanel } from '@/lib/utils/actions'
  import SearchPicker from '@/lib/components/common/SearchPicker.svelte'

  interface Props {
    editor: ViewSourceEditorState
    pageOptions: ComponentProps<typeof SearchPicker>['options']
    showUnlink: boolean
    /** What Unlink does to this view, shown as the button's tooltip. */
    unlinkTitle?: string
    unpublished: boolean
    onclose: () => void
    onChoosePage: (id: DocumentId) => void
    onClear: () => void
    onSave: () => void
  }

  let {
    editor,
    pageOptions,
    showUnlink,
    unlinkTitle = '',
    unpublished,
    onclose,
    onChoosePage,
    onClear,
    onSave,
  }: Props = $props()

  const position = (node: HTMLElement) =>
    floatAnchoredPanel(node, editor.anchor)

  const sectionOptions = $derived(
    editor.availableSections.map((value) => ({
      value,
      label: value === 'table' ? 'Table' : 'Checklist',
    })),
  )
</script>

<PopupForm
  class="table-cell-setup"
  ariaLabel="Link view source"
  {position}
  keepFocus={[editor.anchor]}
  {unpublished}
  {onclose}
>
  <label class="checklist-page-field">
    <span>Source document</span>
    <SearchPicker
      value={editor.docId}
      options={pageOptions}
      placeholder="Search pages…"
      ariaLabel="Search view source pages"
      autoOpen={!editor.docId}
      onchange={(id) => {
        editor.docId = id as DocumentId
        editor.error = ''
        editor.availableSections = []
        if (id !== '') onChoosePage(id as DocumentId)
      }}
    />
  </label>
  <label class="checklist-page-field">
    <span>Section</span>
    <FieldDropdown
      value={editor.section}
      options={sectionOptions}
      placeholder={editor.loadingSections ? 'Loading sections…' : 'No sections'}
      disabled={
        editor.loadingSections || editor.availableSections.length === 0
      }
      showType={false}
      allowEmpty={false}
      ariaLabel="View source section"
      onchange={(value) => {
        editor.section = value === 'table' ? 'table' : 'checklist'
        editor.error = ''
      }}
    />
  </label>
  {#if editor.loadingSections}
    <p class="muted small">Reading sections…</p>
  {/if}
  {#if editor.error}
    <p class="error small">{editor.error}</p>
  {/if}
  <div class="checklist-page-actions">
    {#if showUnlink}
      <button
        type="button"
        class="secondary small"
        title={unlinkTitle || undefined}
        onclick={onClear}
      >
        Unlink
      </button>
    {/if}
    <button type="button" class="secondary small" onclick={onclose}>
      Cancel
    </button>
    <button
      type="button"
      class="small"
      disabled={editor.loading ||
        editor.loadingSections ||
        editor.docId === '' ||
        editor.availableSections.length === 0}
      onclick={onSave}
    >
      Link
    </button>
  </div>
</PopupForm>
