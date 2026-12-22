<script lang="ts">
  import { untrack } from "svelte";
  import {
    accessState,
    referenceDisplayAccess,
  } from "@/lib/app/core/access.svelte";
  import { connectionState } from "@/lib/app/core/connection.svelte";
  import { pageTitle } from "@/lib/app/core/documents.svelte";
  import {
    openDocumentReference,
    openUserProfile,
  } from "@/lib/app/core/routing.svelte";
  import {
    canvasLinkEditorLinked,
    canvasState,
    chooseCanvasLinkDocument,
    chooseCanvasLinkProperty,
    chooseCanvasStyle,
    closeCanvasLinkEditor,
    createCanvasObject,
    openCanvasLinkEditor,
    renameCanvasObject,
    saveCanvasLink,
    setLinkedCanvasText,
    unlinkCanvasProperty,
  } from "@/lib/app/canvas/canvas.svelte";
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
  import { openCanvasViewPicker } from "@/lib/app/canvas/canvasViewObjects.svelte";
  import {
    applyMapCanvasChanges,
    chooseMapLinkDocument,
    chooseMapLinkProperty,
    chooseMapStyle,
    closeMapLinkEditor,
    copyMapCanvasObjects,
    createLinkedMapPin,
    createMapPin,
    duplicateMapCanvasObjects,
    mapCanvasObjects,
    mapLinkEditorLinked,
    mapState,
    moveMapCanvasLayer,
    openMapLinkEditor,
    pasteMapCanvasObjects,
    removeMapCanvasObjects,
    saveMapLink,
    setMapDisplayFields,
    setMapHeight,
    unlinkMapProperty,
  } from "@/lib/app/map/map.svelte";
  import {
    localCanvasDragOwner,
    pageDocumentState,
    reportCanvasDrag,
    reportCanvasPointer,
    reportCanvasSelection,
    reportCanvasView,
  } from "@/lib/app/page/pageDocument.svelte";
  import { pagePropertiesState } from "@/lib/app/page/pageProperties.svelte";
  import { focusAdjacentPageSection } from "@/lib/app/page/pageSections.svelte";
  import { reportCanvasRouteSelection } from "@/lib/app/page/presence";
  import {
    loadReferenceTarget,
    referencesState,
  } from "@/lib/app/page/references.svelte";
  import {
    lazyCanvasBlock,
    lazyCanvasEmbed,
    lazyCanvasLinkPanel,
  } from "@/lib/components/app/canvas/lazyCanvas";
  import { lazyMapLinkPanel } from "@/lib/components/app/map/lazyMap";
  import { lazyViewSourceEditorPanel } from "./lazyRoutes";
  import type { CanvasMapConfig } from "@/lib/components/canvas/CanvasBlock.svelte";
  import Icon from "@/lib/components/common/Icon.svelte";
  import { pageUndoTimeline } from "@/lib/editor/undoTimeline";
  import type { CanvasEmbedContext } from "@/lib/models/canvas/canvasBlock";
  import type { CanvasObjectId, DocumentId, MapObjectId } from "@/lib/models/ids";
  import {
    MAP_DEFAULT_HEIGHT,
    normalizeMapDisplay,
  } from "@/lib/models/map/map";
  import { propertyLabel } from "@/lib/models/page/properties";
  import type { PageSectionEntry } from "@/lib/models/types";
  import { focusBlockEnd } from "@/lib/navigation/focusNavigation";
  import {
    incomingShareState,
    isIncomingShareSlotPickingOnPage,
    placeIncomingShareInMap,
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

  const canvasEditor = $derived(
    canvasState.linkEditor?.sectionId === section.id
      ? canvasState.linkEditor
      : null,
  );
  const mapEditor = $derived(
    mapState.linkEditor?.sectionId === section.id ? mapState.linkEditor : null,
  );
  const CanvasBlock = $derived(lazyCanvasBlock.get());
  const objects = $derived(mapCanvasObjects(section));
  const mapHeight = $derived(section.height ?? MAP_DEFAULT_HEIGHT);
  const mapDisplay = $derived(normalizeMapDisplay(section));
  const sharePlacementActive = $derived(isIncomingShareSlotPickingOnPage());

  type UnifiedSelectRequest = {
    ids: CanvasObjectId[];
    key: number;
    reveal?: boolean;
    select?: boolean;
    focusSurface?: boolean;
    fit?: boolean;
    openProperties?: boolean;
  };

  let activeSelectRequest = $state.raw<UnifiedSelectRequest | null>(null);
  let lastCanvasReqKey = 0;
  let lastMapReqKey = 0;

  $effect(() => {
    const cReq =
      canvasState.selectRequest?.sectionId === section.id
        ? canvasState.selectRequest
        : null;
    const mReq =
      mapState.selectRequest?.sectionId === section.id
        ? mapState.selectRequest
        : null;
    untrack(() => {
      if (cReq && cReq.key !== lastCanvasReqKey) {
        lastCanvasReqKey = cReq.key;
        activeSelectRequest = {
          ids: cReq.ids,
          key: cReq.key * 2,
          reveal: cReq.reveal,
          select: cReq.select,
          focusSurface: cReq.focusSurface,
        };
      } else if (mReq && mReq.key !== lastMapReqKey) {
        lastMapReqKey = mReq.key;
        activeSelectRequest = {
          ids: mReq.ids as unknown as CanvasObjectId[],
          key: mReq.key * 2 + 1,
          fit: mReq.fit,
          openProperties: mReq.openProperties,
        };
      }
    });
  });

  const mapConfig = $derived<CanvasMapConfig>({
    display: mapDisplay,
    networkOnline: connectionState.networkOnline,
    pinStyle: {
      icon: mapState.nextStyle.pinIcon,
      color: mapState.nextStyle.pinColor,
    },
    onPinStyle: (patch) =>
      chooseMapStyle({
        ...mapState.nextStyle,
        ...(patch.icon !== undefined ? { pinIcon: patch.icon } : {}),
        ...(patch.color !== undefined ? { pinColor: patch.color } : {}),
      }),
    onDisplayChange: (patch) => void setMapDisplayFields(section.id, patch),
    onCreatePin: async (init) =>
      (await createMapPin(
        section.id,
        init,
      )) as unknown as CanvasObjectId | null,
    onPinLink: (objectId, property, anchor) =>
      openMapLinkEditor(
        section.id,
        objectId as unknown as MapObjectId | null,
        property,
        anchor,
      ),
    onPinUnlink: (objectId, property) =>
      void unlinkMapProperty(
        section.id,
        objectId as unknown as MapObjectId,
        property,
      ),
    onOpenLinkedSource: (docId, property) =>
      void openDocumentReference(docId, null, property),
    onPasteMapObjects: (payload, options) =>
      pasteMapCanvasObjects(section.id, payload, options),
    onDuplicateMap: (ids, offsetMercator) =>
      duplicateMapCanvasObjects(section.id, ids, { offsetMercator }),
    onInsertMap: (kind, atScreen, toStoredRect) =>
      void insertCanvasBlock(section.id, kind, atScreen, toStoredRect),
    onPasteFilesMap: (files, atScreen, toStoredRect) =>
      void pasteCanvasImages(section.id, files, atScreen, toStoredRect),
    onDropFilesMap: (files, atScreen, toStoredRect) =>
      void dropCanvasFiles(section.id, files, atScreen, toStoredRect),
    onPasteImageBlocksMap: (images, atScreen, toStoredRect) =>
      void pasteCanvasImageBlocks(section.id, images, atScreen, toStoredRect),
    onPasteLinkMap: (href, atScreen, toStoredRect) =>
      void pasteCanvasLink(section.id, href, atScreen, toStoredRect),
    onAddFromPageMap: (anchor, atScreen, init, toStoredRect) =>
      openCanvasLinkEditor(section.id, null, "text", anchor, atScreen, init, {
        toStoredRect,
        createLinkedPin: async (docId, path) =>
          (await createLinkedMapPin(
            section.id,
            docId,
            path,
          )) as unknown as CanvasObjectId | null,
      }),
    onSharePlaceMap: (atScreen, toStoredRect, zoom) =>
      void placeIncomingShareInMap(section.id, atScreen, toStoredRect, zoom),
  });
</script>

{#snippet linkForm()}
  {#if canvasEditor}
    {@const CanvasLinkPanel = lazyCanvasLinkPanel.get()}
    {#if CanvasLinkPanel}
      <CanvasLinkPanel
        editor={canvasEditor}
        pageOptions={canvasState.linkDocOptions}
        fieldOptions={canvasState.linkFieldOptions}
        linked={canvasLinkEditorLinked()}
        onclose={closeCanvasLinkEditor}
        onChooseDoc={chooseCanvasLinkDocument}
        onChooseProperty={chooseCanvasLinkProperty}
        onUnlink={() => {
          if (canvasEditor.objectId) {
            void unlinkCanvasProperty(
              section.id,
              canvasEditor.objectId,
              canvasEditor.property,
            );
          }
        }}
        onLink={() => void saveCanvasLink()}
      />
    {/if}
  {:else if mapEditor}
    {@const MapLinkPanel = lazyMapLinkPanel.get()}
    {#if MapLinkPanel}
      <MapLinkPanel
        editor={mapEditor}
        pageOptions={mapState.linkDocOptions}
        fieldOptions={mapState.linkFieldOptions}
        linked={mapLinkEditorLinked()}
        onclose={closeMapLinkEditor}
        onChooseDoc={chooseMapLinkDocument}
        onChooseProperty={chooseMapLinkProperty}
        onUnlink={() => {
          if (mapEditor.objectId) {
            void unlinkMapProperty(
              section.id,
              mapEditor.objectId,
              mapEditor.property,
            );
          }
        }}
        onLink={() => void saveMapLink()}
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
    height={mapHeight}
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
    onchange={(changes) => void applyMapCanvasChanges(changes)}
    onremove={(ids) => void removeMapCanvasObjects(section.id, ids)}
    onduplicate={(ids) => duplicateMapCanvasObjects(section.id, ids)}
    onlayer={(ids, move) => void moveMapCanvasLayer(section.id, ids, move)}
    onheight={(nextHeight) => void setMapHeight(section.id, nextHeight)}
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
    addPageOpen={Boolean(
      (canvasEditor && canvasEditor.objectId === null) ||
        (mapEditor && mapEditor.objectId === null),
    )}
    {blockContent}
    {blockBarActions}
    selectRequest={activeSelectRequest}
    oncopyobjects={(ids) => copyMapCanvasObjects(section.id, ids)}
    map={mapConfig}
    {canUndo}
    {canRedo}
    onundo={() => void pageUndoTimeline.step("undo")}
    onredo={() => void pageUndoTimeline.step("redo")}
    {sharePlacementActive}
    sharePlacementBusy={incomingShareState.placing}
  />
{:else}
  <div
    class="rich-text-loading skeleton"
    style:height={`${mapHeight}px`}
    aria-hidden="true"
  ></div>
{/if}
