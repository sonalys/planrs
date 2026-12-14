<script lang="ts">
  import { errorText } from "@/lib/api/wasm";
  import DictValueEditor from "@/lib/components/properties/DictValueEditor.svelte";
  import ListValueEditor from "@/lib/components/properties/ListValueEditor.svelte";
  import PropertyValueDisplay from "@/lib/components/properties/PropertyValueDisplay.svelte";
  import { canvasLink } from "@/lib/models/canvas/canvas";
  import type { CanvasEmbedContext } from "@/lib/models/canvas/canvasBlock";
  import type { DocumentId } from "@/lib/models/ids";
  import {
    type ListItemType,
    propertyEntry,
  } from "@/lib/models/page/properties";
  import {
    canWriteReference,
    referenceDisplayAccess,
  } from "@/lib/app/core/access.svelte";
  import {
    findOpenCanvasObject,
    setCanvasTextValue,
  } from "@/lib/app/canvas/canvas.svelte";
  import { keepWheelInContent } from "./embedScroll";
  import { noticesState } from "@/lib/app/core/notices.svelte";
  import { pagePropertiesState } from "@/lib/app/page/pageProperties.svelte";
  import {
    loadReferenceTarget,
    referencesState,
  } from "@/lib/app/page/references.svelte";
  import {
    openDocumentReference,
    openUserProfile,
  } from "@/lib/app/core/routing.svelte";

  let { ctx }: { ctx: CanvasEmbedContext } = $props();

  const kind = $derived<"list" | "dict">(
    ctx.block.type === "dict" ? "dict" : "list",
  );
  const entry = $derived(propertyEntry(ctx.textValue));

  const matches = $derived(
    ctx.textValue === undefined ||
      ctx.textValue === null ||
      entry.type === kind,
  );
  const items = $derived(
    entry.type === "list" && Array.isArray(entry.value) ? entry.value : [],
  );
  const itemType = $derived<ListItemType>(
    entry.type === "list" ? entry.itemType : "string",
  );
  const entries = $derived(
    entry.type === "dict" &&
      entry.value !== null &&
      typeof entry.value === "object" &&
      !Array.isArray(entry.value)
      ? (entry.value as Record<string, unknown>)
      : {},
  );
  const empty = $derived(
    kind === "list" ? items.length === 0 : Object.keys(entries).length === 0,
  );

  const link = $derived(
    ctx.linkedProperty
      ? canvasLink(findOpenCanvasObject(ctx.objectId)?.block.text)
      : null,
  );
  const editable = $derived(
    ctx.canWrite &&
      !ctx.inView &&
      matches &&
      (!link || canWriteReference(link.$ref)),
  );

  const loadTarget = (id: string) => loadReferenceTarget(id as DocumentId);

  function store(value: unknown): void {
    if (!editable) return;
    setCanvasTextValue(ctx.objectId, value).catch((error) => {
      noticesState.editorError = errorText(error);
    });
  }

  function commitList(next: unknown[], type: ListItemType): void {
    store({ type: "list", item_type: type, value: next });
  }

  function commitDict(next: Record<string, unknown>): void {
    store({ type: "dict", value: next });
  }
</script>

<div
  class="canvas-value-embed"
  data-canvas-embed={kind}
  data-canvas-linked={ctx.linkedProperty ? "" : undefined}
  tabindex="-1"
  use:keepWheelInContent
>
  {#if editable && kind === "list"}
    <ListValueEditor
      {items}
      {itemType}
      documents={referencesState.linkOptions}
      users={pagePropertiesState.propertyUserOptions}
      commitInPlace
      loadReferenceTarget={loadTarget}
      onchange={commitList}
    />
  {:else if editable}
    <DictValueEditor
      {entries}
      documents={referencesState.linkOptions}
      users={pagePropertiesState.propertyUserOptions}
      commitInPlace
      loadReferenceTarget={loadTarget}
      onchange={commitDict}
    />
  {:else if matches && empty}
    <p class="canvas-value-empty">
      {kind === "list" ? "No items" : "No entries"}
    </p>
  {:else}
    <PropertyValueDisplay
      value={ctx.textValue}
      documents={pagePropertiesState.propertyDocumentOptions}
      users={pagePropertiesState.propertyUserOptions}
      referenceValues={referencesState.referenceValues}
      referenceAccess={referenceDisplayAccess}
      booleanLabel={ctx.linkedProperty}
      compactLinks
      onOpenDocument={(id, section, property) =>
        void openDocumentReference(id, section, property)}
      onOpenUser={openUserProfile}
    />
  {/if}
</div>

<style>
  .canvas-value-embed {
    box-sizing: border-box;
    width: 100%;
    height: 100%;

    padding: 8px 12px;
    overflow: auto;
    overscroll-behavior: contain;
    background: var(--page);
    color: var(--text);
    text-align: start;
  }

  .canvas-value-embed:focus {
    outline: none;
  }

  .canvas-value-embed:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: -2px;
  }

  @media (forced-colors: active) {
    .canvas-value-embed:focus-visible {
      outline-color: Highlight;
    }
  }

  .canvas-value-empty {
    margin: 0;
    color: var(--muted);
  }
</style>
