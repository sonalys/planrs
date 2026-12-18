<script lang="ts">
  import {
    lazyCanvasBlock,
    lazyCanvasEmbed,
  } from "@/lib/components/app/canvas/lazyCanvas";
  import { CANVAS_DEFAULT_HEIGHT } from "@/lib/models/canvas/canvas";
  import type { CanvasEmbedContext } from "@/lib/models/canvas/canvasBlock";
  import type { DocumentId } from "@/lib/models/ids";
  import { propertyLabel } from "@/lib/models/page/properties";
  import type { PageSectionEntry } from "@/lib/models/types";
  import { referenceDisplayAccess } from "@/lib/app/core/access.svelte";
  import {
    canvasObjects,
    copyCanvasObjects,
  } from "@/lib/app/canvas/canvas.svelte";
  import { pageTitle } from "@/lib/app/core/documents.svelte";
  import { pagePropertiesState } from "@/lib/app/page/pageProperties.svelte";
  import { focusAdjacentPageSection } from "@/lib/app/page/pageSections.svelte";
  import { focusBlockEnd } from "@/lib/navigation/focusNavigation";
  import {
    loadReferenceTarget,
    referencesState,
  } from "@/lib/app/page/references.svelte";

  let {
    section,
    canvas,
  }: {
    section: PageSectionEntry;

    canvas: PageSectionEntry;
  } = $props();

  function ignore(): void {}

  const CanvasBlock = $derived(lazyCanvasBlock.get());
  const objects = $derived(canvasObjects(canvas, false, section.view?.$ref));
  const canvasHeight = $derived(canvas.height ?? CANVAS_DEFAULT_HEIGHT);
</script>

{#snippet blockContent(ctx: CanvasEmbedContext)}
  {@const CanvasEmbed = lazyCanvasEmbed.get()}
  {#if CanvasEmbed}<CanvasEmbed {ctx} />{/if}
{/snippet}

{#if CanvasBlock}
  <CanvasBlock
    sectionId={section.id}
    {objects}
    height={canvasHeight}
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
      copyCanvasObjects(canvas.id, ids, section.view?.$ref)}
    {blockContent}
    inView
  />
{:else}
  <div
    class="rich-text-loading skeleton"
    style:height={`${canvasHeight}px`}
    aria-hidden="true"
  ></div>
{/if}
