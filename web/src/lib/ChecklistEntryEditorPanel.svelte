<script lang="ts">
  import type { ComponentProps } from 'svelte'
  import FieldDropdown from './FieldDropdown.svelte'
  import PopupForm from './PopupForm.svelte'
  import SearchPicker from './SearchPicker.svelte'
  import { focusOnMount } from './actions'
  import type { ChecklistEntryEditor } from './checklist'
  import { positionFloatingPanel } from './floatingPanel'
  import type { DocumentId } from './ids'

  interface Props {
    editor: ChecklistEntryEditor
    pageOptions: ComponentProps<typeof SearchPicker>['options']
    labelOptions: ComponentProps<typeof FieldDropdown>['options']
    doneOptions: ComponentProps<typeof FieldDropdown>['options']
    unpublished: boolean
    canWriteTarget: (id: DocumentId) => boolean
    onclose: () => void
    onChoosePage: (id: DocumentId) => void
    onOpenNewProperty: () => void
    onCloseNewProperty: () => void
    onCreateProperty: () => void
    onSave: () => void
  }

  let {
    editor,
    pageOptions,
    labelOptions,
    doneOptions,
    unpublished,
    canWriteTarget,
    onclose,
    onChoosePage,
    onOpenNewProperty,
    onCloseNewProperty,
    onCreateProperty,
    onSave,
  }: Props = $props()

  function floatPanel(node: HTMLElement) {
    return positionFloatingPanel(
      node,
      () => {
        const key = editor.key
        if (!key) return null
        return document.querySelector<HTMLElement>(
          `[data-checklist-key="${CSS.escape(key)}"]`,
        )
      },
      { width: 'anchor' },
    )
  }
</script>

<PopupForm
  class="check-entry-mapping"
  ariaLabel="Checklist entry properties"
  position={floatPanel}
  {unpublished}
  {onclose}
>
  <SearchPicker
    value={editor.targetId}
    options={pageOptions}
    placeholder="Search pages…"
    ariaLabel="Search pages"
    onchange={(id) => onChoosePage(id as DocumentId)}
  />
  {#if editor.targetId !== ''}
    {#if editor.loading}
      <p class="muted small">Loading properties…</p>
    {:else if editor.fields.length === 0}
      <p class="muted small">This page has no properties to use.</p>
    {:else}
      <label>
        <span>Label</span>
        <FieldDropdown
          value={editor.label}
          options={labelOptions}
          placeholder="Choose a property…"
          ariaLabel="Label property"
          onchange={(value) => {
            editor.label = value
          }}
        />
      </label>
      <div class="checklist-page-field">
        <span>Checked</span>
        <div class="checklist-page-field-row">
          <FieldDropdown
            value={editor.done}
            options={doneOptions}
            placeholder="Choose a property…"
            ariaLabel="Checked property"
            onchange={(value) => {
              editor.done = value
            }}
          />
          {#if editor.targetId && canWriteTarget(editor.targetId)}
            <button
              type="button"
              class="secondary small"
              onclick={onOpenNewProperty}
            >
              New
            </button>
          {/if}
        </div>
      </div>
      {#if editor.newPropertyOpen}
        <div class="checklist-page-new-property">
          <input
            bind:value={editor.newPropertyName}
            placeholder="done"
            aria-label="New boolean property name"
            use:focusOnMount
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
    {/if}
    {#if editor.error}
      <p class="error small">{editor.error}</p>
    {/if}
  {/if}
  <div class="checklist-page-actions">
    <button type="button" class="secondary small" onclick={onclose}>
      Cancel
    </button>
    {#if editor.targetId !== ''}
      <button
        type="button"
        class="small"
        disabled={!editor.label || !editor.done || editor.loading}
        onclick={onSave}
      >
        Save
      </button>
    {/if}
  </div>
</PopupForm>
