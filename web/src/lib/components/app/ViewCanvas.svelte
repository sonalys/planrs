<script lang="ts">
  import {
    lazyCanvasBlock,
    lazyCanvasEmbed,
  } from '@/lib/components/app/canvas/lazyCanvas'
  import { CANVAS_DEFAULT_HEIGHT } from '@/lib/models/canvas/canvas'
  import type { CanvasEmbedContext } from '@/lib/models/canvas/canvasBlock'
  import type { DocumentId } from '@/lib/models/ids'
  import { propertyLabel } from '@/lib/models/page/properties'
  import type { PageSectionEntry } from '@/lib/models/types'
  import {
    accessState,
    referenceDisplayAccess,
  } from '@/lib/app/core/access.svelte'
  import { canvasLoading, canvasObjects } from '@/lib/app/canvas/canvas.svelte'
  import { pageTitle } from '@/lib/app/core/documents.svelte'
  import { pagePropertiesState } from '@/lib/app/page/pageProperties.svelte'
  import {
    addSectionAfter,
    focusAdjacentPageSection,
  } from '@/lib/app/page/pageSections.svelte'
  import { focusBlockEnd } from '@/lib/navigation/focusNavigation'
  import {
    loadReferenceTarget,
    referencesState,
  } from '@/lib/app/page/references.svelte'

  /**
   * FR-CANVAS-141: the canvas of another page that a view shows. Every
   * viewer is a reader: nothing can be added, moved, changed, linked, or
   * removed, and the height is the canvas's own; it can still be panned and
   * zoomed.
   */
  let {
    section,
    canvas,
  }: {
    /** The view block. */
    section: PageSectionEntry
    /** The canvas block of the other page. */
    canvas: PageSectionEntry
  } = $props()

  function ignore(): void {}

  const CanvasBlock = $derived(lazyCanvasBlock.get())
  const canvasHeight = $derived(canvas.canvas?.height ?? CANVAS_DEFAULT_HEIGHT)
</script>

<!-- FR-CANVAS-188: block objects of a viewed canvas change nothing. -->
{#snippet blockContent(ctx: CanvasEmbedContext)}
  {@const CanvasEmbed = lazyCanvasEmbed.get()}
  {#if CanvasEmbed}<CanvasEmbed {ctx} />{/if}
{/snippet}

{#if CanvasBlock}
<CanvasBlock
  sectionId={section.id}
  objects={canvasObjects(canvas, false)}
  height={canvasHeight}
  canWrite={false}
  loading={canvasLoading(canvas)}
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
  onblockend={() => focusBlockEnd(section.id)}
  onenter={accessState.pageCanWrite
    ? () => void addSectionAfter(section.id)
    : undefined}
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
