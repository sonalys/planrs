<script lang="ts">
  import { referenceDisplayAccess } from "@/lib/app/core/access.svelte";
  import { connectionState } from "@/lib/app/core/connection.svelte";
  import { pageTitle } from "@/lib/app/core/documents.svelte";
  import { openDocumentReference } from "@/lib/app/core/routing.svelte";
  import {
    copyMapCanvasObjects,
    mapCanvasObjects,
  } from "@/lib/app/map/map.svelte";
  import { pagePropertiesState } from "@/lib/app/page/pageProperties.svelte";
  import { focusAdjacentPageSection } from "@/lib/app/page/pageSections.svelte";
  import {
    loadReferenceTarget,
    referencesState,
  } from "@/lib/app/page/references.svelte";
  import {
    lazyCanvasBlock,
    lazyCanvasEmbed,
  } from "@/lib/components/app/canvas/lazyCanvas";
  import type { CanvasMapConfig } from "@/lib/components/canvas/CanvasBlock.svelte";
  import type { CanvasEmbedContext } from "@/lib/models/canvas/canvasBlock";
  import type { DocumentId } from "@/lib/models/ids";
  import {
    MAP_DEFAULT_HEIGHT,
    normalizeMapDisplay,
  } from "@/lib/models/map/map";
  import { propertyLabel } from "@/lib/models/page/properties";
  import type { PageSectionEntry } from "@/lib/models/types";
  import { focusBlockEnd } from "@/lib/navigation/focusNavigation";

  let {
    section,
    mapSection,
  }: {
    section: PageSectionEntry;
    mapSection: PageSectionEntry;
  } = $props();

  function ignore(): void {}

  const CanvasBlock = $derived(lazyCanvasBlock.get());
  const objects = $derived(
    mapCanvasObjects(mapSection, false, section.view?.$ref),
  );
  const mapHeight = $derived(mapSection.height ?? MAP_DEFAULT_HEIGHT);
  const mapConfig = $derived<CanvasMapConfig>({
    display: normalizeMapDisplay(mapSection),
    networkOnline: connectionState.networkOnline,
    onOpenLinkedSource: (docId, property) =>
      void openDocumentReference(docId, null, property),
  });
</script>

{#snippet blockContent(ctx: CanvasEmbedContext)}
  {@const CanvasEmbed = lazyCanvasEmbed.get()}
  {#if CanvasEmbed}<CanvasEmbed {ctx} />{/if}
{/snippet}

{#if CanvasBlock}
  <CanvasBlock
    sectionId={section.id}
    {objects}
    height={mapHeight}
    canWrite={false}
    values={{
      documents: pagePropertiesState.propertyDocumentOptions,
      users: pagePropertiesState.propertyUserOptions,
      referenceValues: referencesState.referenceValues,
      referenceAccess: referenceDisplayAccess,
      linkOptions: referencesState.linkOptions,
      loadReferenceTarget: (id) => loadReferenceTarget(id as DocumentId),
    }}
    linkLabel={(link) =>
      `${pageTitle(link.$ref)} · ${propertyLabel(link.property)}`}
    oncreate={async () => null}
    onchange={ignore}
    onremove={ignore}
    onduplicate={async () => []}
    onlayer={ignore}
    onheight={ignore}
    onlink={ignore}
    onunlink={ignore}
    onexit={(direction, sideways) =>
      focusAdjacentPageSection(section.id, direction, {
        blocksOnly: sideways,
        columnX: null,
      })}
    onblockend={() => focusBlockEnd(section.id, 1)}
    oncopyobjects={(ids) =>
      copyMapCanvasObjects(mapSection.id, ids, section.view?.$ref)}
    {blockContent}
    map={mapConfig}
    inView
  />
{:else}
  <div
    class="rich-text-loading skeleton"
    style:height={`${mapHeight}px`}
    aria-hidden="true"
  ></div>
{/if}
