<script lang="ts">
  import type { ComponentProps } from 'svelte'
  import SearchPicker from '@/lib/components/common/SearchPicker.svelte'
  import FieldDropdown from '@/lib/forms/FieldDropdown.svelte'
  import PopupForm from '@/lib/forms/PopupForm.svelte'
  import { CANVAS_PROPERTY_LABELS, type CanvasProperty } from '@/lib/models/canvas'
  import type { DocumentId } from '@/lib/models/ids'
  import { floatAnchoredPanel } from '@/lib/utils/actions'

  /** FR-CANVAS-050: the form that links a canvas property to a page property. */
  interface Props {
    editor: {
      objectId: DocumentId | null
      property: CanvasProperty
      anchor: string
      docId: DocumentId | null
      path: string
      loading: boolean
      error: string
    }
    pageOptions: ComponentProps<typeof SearchPicker>['options']
    fieldOptions: ComponentProps<typeof FieldDropdown>['options']
    linked: boolean
    onclose: () => void
    onChooseDoc: (id: DocumentId) => void
    onChooseProperty: (path: string) => void
    onUnlink: () => void
    onLink: () => void
  }

  let {
    editor,
    pageOptions,
    fieldOptions,
    linked,
    onclose,
    onChooseDoc,
    onChooseProperty,
    onUnlink,
    onLink,
  }: Props = $props()

  const position = (node: HTMLElement) =>
    floatAnchoredPanel(node, editor.anchor)
  const label = $derived(CANVAS_PROPERTY_LABELS[editor.property])
</script>

<PopupForm
  class="table-cell-setup canvas-link-form"
  ariaLabel={editor.objectId
    ? `Link ${label} to a page property`
    : 'Add an object from a page'}
  {position}
  keepFocus={[editor.anchor]}
  unpublished={editor.docId !== null}
  focusPanel
  {onclose}
>
  <p class="muted small canvas-link-title">
    {editor.objectId
      ? `${label} is read from…`
      : 'New object whose text is read from…'}
  </p>
  <SearchPicker
    value={editor.docId}
    options={pageOptions}
    placeholder="Search pages…"
    ariaLabel="Search pages"
    autoOpen={editor.docId === null}
    onchange={(id) => onChooseDoc(id as DocumentId)}
  />
  {#if editor.loading}
    <p class="muted small">Loading properties…</p>
  {:else if editor.docId}
    <label class="checklist-page-field">
      <span>Property</span>
      <FieldDropdown
        value={editor.path}
        options={fieldOptions}
        placeholder="Choose a property…"
        ariaLabel="Linked property"
        allowEmpty={false}
        onchange={onChooseProperty}
      />
    </label>
  {/if}
  {#if editor.error}
    <p class="error small">{editor.error}</p>
  {/if}
  <div class="checklist-page-actions">
    {#if linked}
      <button type="button" class="secondary small" onclick={onUnlink}>
        Unlink
      </button>
    {/if}
    <button type="button" class="secondary small" onclick={onclose}>
      Cancel
    </button>
    <button
      type="button"
      class="small"
      disabled={editor.loading || !editor.docId || editor.path === ''}
      onclick={onLink}
    >
      {editor.objectId ? 'Link property' : 'Add object'}
    </button>
  </div>
</PopupForm>
