<script lang="ts">
  import {
    lazyCanvasBlock,
    lazyCanvasEmbed,
    lazyCanvasLinkPanel,
  } from "@/lib/components/app/canvas/lazyCanvas";
  import { lazyViewSourceEditorPanel } from "./lazyRoutes";
  import Icon from "@/lib/components/common/Icon.svelte";
  import { openCanvasViewPicker } from "@/lib/app/canvas/canvasViewObjects.svelte";
  import type { CanvasEmbedContext } from "@/lib/models/canvas/canvasBlock";
  import {
    dropCanvasFiles,
    insertCanvasBlock,
    pasteCanvasImageBlocks,
    pasteCanvasImages,
    pasteCanvasLink,
  } from "@/lib/app/canvas/canvasBlocks";
  import {
    setCanvasImageFit,
    setCanvasLinkLayout,
  } from "@/lib/app/canvas/canvasMediaObjects";
  import { CANVAS_DEFAULT_HEIGHT } from "@/lib/models/canvas/canvas";
  import { propertyLabel } from "@/lib/models/page/properties";
  import type { DocumentId } from "@/lib/models/ids";
  import type { PageSectionEntry } from "@/lib/models/types";
  import { accessState } from "@/lib/app/core/access.svelte";
  import {
    applyCanvasChanges,
    canvasLinkEditorLinked,
    canvasObjects,
    canvasState,
    chooseCanvasLinkDocument,
    chooseCanvasLinkProperty,
    chooseCanvasStyle,
    closeCanvasLinkEditor,
    copyCanvasObjects,
    createCanvasObject,
    duplicateCanvasObjects,
    moveCanvasLayer,
    openCanvasLinkEditor,
    pasteCanvasObjects,
    removeCanvasObjects,
    renameCanvasObject,
    saveCanvasLink,
    setLinkedCanvasText,
    setCanvasHeight,
    unlinkCanvasProperty,
  } from "@/lib/app/canvas/canvas.svelte";
  import { referenceDisplayAccess } from "@/lib/app/core/access.svelte";
  import { pageTitle } from "@/lib/app/core/documents.svelte";
  import { pagePropertiesState } from "@/lib/app/page/pageProperties.svelte";
  import {
    loadReferenceTarget,
    referencesState,
  } from "@/lib/app/page/references.svelte";
  import {
    localCanvasDragOwner,
    pageDocumentState,
    reportCanvasDrag,
    reportCanvasPointer,
    reportCanvasSelection,
    reportCanvasView,
  } from "@/lib/app/page/pageDocument.svelte";
  import { reportCanvasRouteSelection } from "@/lib/app/page/presence";
  import { openUserProfile } from "@/lib/app/core/routing.svelte";
  import { focusAdjacentPageSection } from "@/lib/app/page/pageSections.svelte";
  import { pageUndoTimeline } from "@/lib/editor/undoTimeline";
  import { focusBlockEnd } from "@/lib/navigation/focusNavigation";
  import {
    incomingShareState,
    isIncomingShareSlotPickingOnPage,
    placeIncomingShareInCanvas,
  } from "@/lib/app/workspace/incomingShare.svelte";

  let { section }: { section: PageSectionEntry } = $props();

  let canUndo = $state(pageUndoTimeline.can("undo"));
  let canRedo = $state(pageUndoTimeline.can("redo"));

  $effect(() => {
    const syncHistory = () => {
      canUndo = pageUndoTimeline.can("undo");
      canRedo = pageUndoTimeline.can("redo");
    };
    syncHistory();
    return pageUndoTimeline.subscribe(syncHistory);
  });

  const editor = $derived(
    canvasState.linkEditor?.sectionId === section.id
      ? canvasState.linkEditor
      : null,
  );
  const CanvasBlock = $derived(lazyCanvasBlock.get());
  const objects = $derived(canvasObjects(section));
  const canvasHeight = $derived(section.height ?? CANVAS_DEFAULT_HEIGHT);
  const sharePlacementActive = $derived(isIncomingShareSlotPickingOnPage());
</script>

{#snippet linkForm()}
  {#if editor}
    {@const CanvasLinkPanel = lazyCanvasLinkPanel.get()}
    {#if CanvasLinkPanel}
      <CanvasLinkPanel
        {editor}
        pageOptions={canvasState.linkDocOptions}
        fieldOptions={canvasState.linkFieldOptions}
        linked={canvasLinkEditorLinked()}
        onclose={closeCanvasLinkEditor}
        onChooseDoc={chooseCanvasLinkDocument}
        onChooseProperty={chooseCanvasLinkProperty}
        onUnlink={() => {
          if (editor.objectId)
            void unlinkCanvasProperty(
              section.id,
              editor.objectId,
              editor.property,
            );
        }}
        onLink={() => void saveCanvasLink()}
      />
    {/if}
  {/if}
{/snippet}

{#snippet blockContent(ctx: CanvasEmbedContext)}
  {@const CanvasEmbed = lazyCanvasEmbed.get()}
  {#if CanvasEmbed}<CanvasEmbed {ctx} />{/if}
{/snippet}

{#snippet blockBarActions(ctx: CanvasEmbedContext)}
  {#if ctx.block.type === "view" && ctx.block.view && ctx.canWrite && !ctx.inView}
    {@const view = ctx.block.view}
    <button
      type="button"
      class="canvas-block-bar-action"
      data-canvas-view-link={ctx.objectId}
      title="Change this view's source"
      aria-label="Change view source"
      onpointerenter={() => void lazyViewSourceEditorPanel.preload()}
      onfocus={() => void lazyViewSourceEditorPanel.preload()}
      onpointerdown={(event) => event.stopPropagation()}
      ondblclick={(event) => event.stopPropagation()}
      onclick={(event) => {
        event.stopPropagation();
        void lazyViewSourceEditorPanel.preload();
        openCanvasViewPicker(ctx.objectId, view);
      }}
    >
      <Icon name="clip" size={12} />
    </button>
  {/if}
{/snippet}

{#if CanvasBlock}
  <CanvasBlock
    sectionId={section.id}
    {objects}
    height={canvasHeight}
    canWrite={accessState.pageCanWrite}
    pointers={pageDocumentState.remotePointers[section.id] ?? []}
    selections={pageDocumentState.remoteCanvasSelections[section.id] ?? []}
    drags={pageDocumentState.remoteCanvasDrags[section.id] ?? []}
    selfDragOwner={localCanvasDragOwner()}
    ondrag={(drag) => reportCanvasDrag(section.id, drag)}
    people={pageDocumentState.awarenessUsers}
    views={pageDocumentState.remoteCanvasViews[section.id] ?? []}
    onview={(view) => reportCanvasView(section.id, view)}
    onopenuser={openUserProfile}
    values={{
      documents: pagePropertiesState.propertyDocumentOptions,
      users: pagePropertiesState.propertyUserOptions,
      referenceValues: referencesState.referenceValues,
      referenceAccess: referenceDisplayAccess,
      linkOptions: referencesState.linkOptions,
      loadReferenceTarget: (id) => loadReferenceTarget(id as DocumentId),
    }}
    onvalue={(objectId, value) => void setLinkedCanvasText(objectId, value)}
    onrename={(objectId, title) => void renameCanvasObject(objectId, title)}
    onimagefit={(objectId, fit) => void setCanvasImageFit(objectId, fit)}
    onlinklayout={(objectId, link, layout) =>
      void setCanvasLinkLayout(objectId, link, layout)}
    linkLabel={(link) =>
      `${pageTitle(link.$ref)} · ${propertyLabel(link.property)}`}
    oncreate={(values) => createCanvasObject(section.id, values)}
    onchange={(changes) => void applyCanvasChanges(changes)}
    onremove={(ids) => void removeCanvasObjects(section.id, ids)}
    onduplicate={(ids) => duplicateCanvasObjects(section.id, ids)}
    onlayer={(ids, move) => void moveCanvasLayer(section.id, ids, move)}
    onheight={(height) => void setCanvasHeight(section.id, height)}
    onlink={(objectId, property, anchor, at, init) =>
      openCanvasLinkEditor(section.id, objectId, property, anchor, at, init)}
    nextStyle={canvasState.nextStyle}
    onstyle={chooseCanvasStyle}
    onunlink={(objectId, property) =>
      void unlinkCanvasProperty(section.id, objectId, property)}
    onpointer={(point) =>
      reportCanvasPointer(point ? { block: section.id, ...point } : null)}
    onselection={(ids) => {
      reportCanvasSelection(section.id, ids);
      reportCanvasRouteSelection(section.id, ids);
    }}
    onexit={(direction, sideways) =>
      focusAdjacentPageSection(section.id, direction, {
        blocksOnly: sideways,
        columnX: null,
      })}
    onblockend={() => focusBlockEnd(section.id, 1)}
    {linkForm}
    addPageOpen={Boolean(editor && editor.objectId === null)}
    {blockContent}
    {blockBarActions}
    selectRequest={canvasState.selectRequest?.sectionId === section.id
      ? canvasState.selectRequest
      : null}
    oninsert={(kind, at) => void insertCanvasBlock(section.id, kind, at)}
    onpastefiles={(files, at) => void pasteCanvasImages(section.id, files, at)}
    ondropfiles={(files, at) => void dropCanvasFiles(section.id, files, at)}
    onpasteimageblocks={(images, at) =>
      void pasteCanvasImageBlocks(section.id, images, at)}
    onpastelink={(href, at) => void pasteCanvasLink(section.id, href, at)}
    oncopyobjects={(ids) => copyCanvasObjects(section.id, ids)}
    onpasteobjects={(payload, options) =>
      pasteCanvasObjects(section.id, payload, options)}
    {canUndo}
    {canRedo}
    onundo={() => void pageUndoTimeline.step("undo")}
    onredo={() => void pageUndoTimeline.step("redo")}
    {sharePlacementActive}
    sharePlacementBusy={incomingShareState.placing}
    onshareplace={(at) => void placeIncomingShareInCanvas(section.id, at)}
  />
{:else}
  <div
    class="rich-text-loading skeleton"
    style:height={`${canvasHeight}px`}
    aria-hidden="true"
  ></div>
{/if}
