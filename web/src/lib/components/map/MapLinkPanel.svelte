<script lang="ts">
  import "@/styles/map-block.css";
  import "@/styles/canvas.css";
  import type { ComponentProps } from "svelte";
  import SearchPicker from "@/lib/components/common/SearchPicker.svelte";
  import FieldDropdown from "@/lib/components/forms/FieldDropdown.svelte";
  import PopupForm from "@/lib/components/forms/PopupForm.svelte";
  import type { DocumentId, MapObjectId } from "@/lib/models/ids";
  import {
    MAP_PROPERTY_LABELS,
    type MapLinkableProperty,
  } from "@/lib/models/map/map";
  import { floatAnchoredPanel } from "@/lib/utils/actions";

  interface Props {
    editor: {
      objectId: MapObjectId | null;
      property: MapLinkableProperty;
      anchor: string;
      docId: DocumentId | null;
      path: string;
      loading: boolean;
      error: string;
    };
    pageOptions: ComponentProps<typeof SearchPicker>["options"];
    fieldOptions: ComponentProps<typeof FieldDropdown>["options"];
    linked: boolean;
    onclose: () => void;
    onChooseDoc: (id: DocumentId) => void;
    onChooseProperty: (path: string) => void;
    onUnlink: () => void;
    onLink: () => void;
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
  }: Props = $props();

  let panelAnchorHandle: ReturnType<typeof floatAnchoredPanel> | null = null;
  const position = (node: HTMLElement) => {
    const handle = floatAnchoredPanel(node, editor.anchor);
    panelAnchorHandle = handle;
    return {
      destroy() {
        if (panelAnchorHandle === handle) panelAnchorHandle = null;
        handle.destroy();
      },
    };
  };
  const label = $derived(MAP_PROPERTY_LABELS[editor.property]);

  const keepFocusSelectors: string[] = [];
  $effect.pre(() => {
    keepFocusSelectors.splice(0, keepFocusSelectors.length, editor.anchor);
  });
  $effect(() => {
    panelAnchorHandle?.update(editor.anchor);
  });

  function handleClose(reason?: "escape" | "blur"): void {
    const anchorEl = document.querySelector<HTMLElement>(editor.anchor);
    onclose();
    if (reason !== "blur" && anchorEl?.isConnected) {
      anchorEl.focus({ preventScroll: true });
    }
  }

  const emptyFieldsMessage = $derived.by(() => {
    if (editor.property === "coordinates") {
      return "This page has no coordinates properties.";
    }
    if (editor.property === "color") {
      return "This page has no color or text properties.";
    }
    if (editor.property === "icon") {
      return "This page has no text properties for pin icons.";
    }
    return `This page has no properties compatible with ${label}.`;
  });
</script>

<PopupForm
  class="table-cell-setup canvas-link-form map-link-form"
  ariaLabel={editor.objectId
    ? `Link ${label} to a page property`
    : "Add pin from page"}
  {position}
  keepFocus={keepFocusSelectors}
  unpublished={editor.docId !== null}
  focusPanel
  onclose={handleClose}
>
  <p class="muted small canvas-link-title">
    {editor.objectId
      ? `Link ${label} to a page property`
      : "Add pin from a page"}
  </p>
  <p class="muted small canvas-link-sync">
    {editor.objectId
      ? "Stays in sync with the page — edits update the page when writable."
      : "Links the pin name to the page title and its location to the chosen coordinates property."}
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
        <span>
          {editor.property === "coordinates"
            ? "Coordinates property"
            : "Property"}
        </span>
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
      onclick={() => handleClose("escape")}
    >
      Cancel
    </button>
    <button
      type="button"
      class="small"
      disabled={editor.loading || !editor.docId || editor.path === ""}
      onclick={onLink}
    >
      {editor.objectId ? "Link property" : "Add pin"}
    </button>
  </div>
</PopupForm>
