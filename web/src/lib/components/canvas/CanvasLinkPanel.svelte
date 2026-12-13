<script lang="ts">
  import type { ComponentProps } from 'svelte'
  import SearchPicker from '@/lib/components/common/SearchPicker.svelte'
  import FieldDropdown from '@/lib/components/forms/FieldDropdown.svelte'
  import PopupForm from '@/lib/components/forms/PopupForm.svelte'
  import { CANVAS_PROPERTY_LABELS, type CanvasProperty } from '@/lib/models/canvas/canvas'
  import type { CanvasObjectId, DocumentId } from '@/lib/models/ids'
  import { floatAnchoredPanel } from '@/lib/utils/actions'

  /** FR-CANVAS-050: the form that links a canvas property to a page property. */
  interface Props {
    editor: {
      objectId: CanvasObjectId | null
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

  let panelAnchorHandle: ReturnType<typeof floatAnchoredPanel> | null = null
  const position = (node: HTMLElement) => {
    const handle = floatAnchoredPanel(node, editor.anchor)
    panelAnchorHandle = handle
    return {
      destroy() {
        if (panelAnchorHandle === handle) panelAnchorHandle = null
        handle.destroy()
      },
    }
  }
  const label = $derived(CANVAS_PROPERTY_LABELS[editor.property])
  // Plain array kept in sync before paint so PopupForm's teardown focusout
  // never evaluates a prop-derived selector after this component is inert.
  const keepFocusSelectors: string[] = []
  $effect.pre(() => {
    keepFocusSelectors.splice(0, keepFocusSelectors.length, editor.anchor)
  })
  // FR-CANVAS-254: re-anchor immediately when switching which canvas property
  // is being linked while the form stays mounted.
  $effect(() => {
    panelAnchorHandle?.update(editor.anchor)
  })
  // FR-CANVAS-211, FR-CANVAS-231, FR-CANVAS-232: explain why a chosen page offers no compatible properties.
  const emptyFieldsMessage = $derived.by(() => {
    if (
      editor.property === 'fill' ||
      editor.property === 'stroke' ||
      editor.property === 'text_color'
    ) {
      return `This page has no text or colour properties compatible with ${label}.`
    }
    return `This page has no properties compatible with ${label}.`
  })
  function handleClose(reason?: 'escape' | 'blur'): void {
    const anchorEl = document.querySelector<HTMLElement>(editor.anchor)
    onclose()
    if (reason !== 'blur' && anchorEl?.isConnected) {
      anchorEl.focus({ preventScroll: true })
    }
  }
</script>

<PopupForm
  class="table-cell-setup canvas-link-form"
  ariaLabel={editor.objectId
    ? `Link ${label} to a page property`
    : 'Add an object from a page'}
  {position}
  keepFocus={keepFocusSelectors}
  unpublished={editor.docId !== null}
  focusPanel
  onclose={handleClose}
>
  <p class="muted small canvas-link-title">
    {editor.objectId
      ? `Link ${label} to a page property`
      : 'New object linked to a page property'}
  </p>
  <p class="muted small canvas-link-sync">
    Stays in sync with the page — edits update the page when writable.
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
    {#if fieldOptions.length === 0}
      <p class="muted small canvas-link-empty-fields" role="status">
        {emptyFieldsMessage}
      </p>
    {:else}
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
    <button
      type="button"
      class="secondary small"
      onclick={() => handleClose('escape')}
    >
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
