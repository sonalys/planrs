<script lang="ts">
  import { accessState } from "@/lib/app/core/access.svelte";
  import { connectionState } from "@/lib/app/core/connection.svelte";
  import { pageTitle } from "@/lib/app/core/documents.svelte";
  import {
    openDocumentReference,
    openUserProfile,
  } from "@/lib/app/core/routing.svelte";
  import {
    applyMapChanges,
    chooseMapLinkDocument,
    chooseMapLinkProperty,
    chooseMapStyle,
    closeMapLinkEditor,
    copyMapObjects,
    createMapLink,
    createMapPin,
    duplicateMapObjects,
    mapLinkEditorLinked,
    mapObjects,
    mapState,
    openMapLinkEditor,
    pasteMapObjects,
    removeMapObjects,
    saveMapLink,
    setMapDisplayFields,
    setMapHeight,
    unlinkMapProperty,
  } from "@/lib/app/map/map.svelte";
  import { pageDocumentState } from "@/lib/app/page/pageDocument.svelte";
  import { focusAdjacentPageSection } from "@/lib/app/page/pageSections.svelte";
  import {
    lazyMapBlock,
    lazyMapLinkPanel,
  } from "@/lib/components/app/map/lazyMap";
  import { pageUndoTimeline } from "@/lib/editor/undoTimeline";
  import {
    MAP_DEFAULT_HEIGHT,
    normalizeMapDisplay,
  } from "@/lib/models/map/map";
  import { propertyLabel } from "@/lib/models/page/properties";
  import type { PageSectionEntry } from "@/lib/models/types";
  import { focusBlockEnd } from "@/lib/navigation/focusNavigation";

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
    mapState.linkEditor?.sectionId === section.id ? mapState.linkEditor : null,
  );
  const MapBlock = $derived(lazyMapBlock.get());
  const mapHeight = $derived(section.height ?? MAP_DEFAULT_HEIGHT);
  const mapDisplay = $derived(normalizeMapDisplay(section));
</script>

{#snippet linkForm()}
  {#if editor}
    {@const MapLinkPanel = lazyMapLinkPanel.get()}
    {#if MapLinkPanel}
      <MapLinkPanel
        {editor}
        pageOptions={mapState.linkDocOptions}
        fieldOptions={mapState.linkFieldOptions}
        linked={mapLinkEditorLinked()}
        onclose={closeMapLinkEditor}
        onChooseDoc={chooseMapLinkDocument}
        onChooseProperty={chooseMapLinkProperty}
        onUnlink={() => {
          if (editor.objectId) {
            void unlinkMapProperty(section.id, editor.objectId, editor.property);
          }
        }}
        onLink={() => void saveMapLink()}
      />
    {/if}
  {/if}
{/snippet}

{#if MapBlock}
  <MapBlock
    sectionId={section.id}
    objects={mapObjects(section)}
    height={mapHeight}
    display={mapDisplay}
    canWrite={accessState.pageCanWrite}
    networkOnline={connectionState.networkOnline}
    people={pageDocumentState.awarenessUsers}
    style={mapState.nextStyle}
    onstyle={chooseMapStyle}
    linkLabel={(link) =>
      `${pageTitle(link.$ref)} · ${propertyLabel(link.property)}`}
    oncreatepin={(init) => createMapPin(section.id, init)}
    oncreatelink={(init) => createMapLink(section.id, init)}
    onchange={(changes) => void applyMapChanges(changes)}
    onremove={(ids) => void removeMapObjects(section.id, ids)}
    onduplicate={(ids) => duplicateMapObjects(section.id, ids)}
    oncopyobjects={(ids) => copyMapObjects(section.id, ids)}
    onpasteobjects={(payload, options) =>
      pasteMapObjects(section.id, payload, options)}
    onheight={(nextHeight) => void setMapHeight(section.id, nextHeight)}
    ondisplaychange={(patch) => void setMapDisplayFields(section.id, patch)}
    onlink={(objectId, property, anchor) =>
      openMapLinkEditor(section.id, objectId, property, anchor)}
    onunlink={(objectId, property) =>
      void unlinkMapProperty(section.id, objectId, property)}
    {openDocumentReference}
    onopenuser={openUserProfile}
    onexit={(direction, sideways) =>
      focusAdjacentPageSection(section.id, direction, {
        blocksOnly: sideways,
        columnX: null,
      })}
    onblockend={() => focusBlockEnd(section.id, 1)}
    {linkForm}
    selectRequest={mapState.selectRequest?.sectionId === section.id
      ? mapState.selectRequest
      : null}
    {canUndo}
    {canRedo}
    onundo={() => void pageUndoTimeline.step("undo")}
    onredo={() => void pageUndoTimeline.step("redo")}
  />
{:else}
  <div
    class="rich-text-loading skeleton"
    style:height={`${mapHeight}px`}
    aria-hidden="true"
  ></div>
{/if}
