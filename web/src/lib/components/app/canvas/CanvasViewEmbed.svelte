<script lang="ts">
  import type { CellContext, HeaderContext } from '@tanstack/svelte-table'
  import PageTableColumnHeader from '@/lib/components/app/PageTableColumnHeader.svelte'
  import PageViewTableCell from '@/lib/components/app/PageViewTableCell.svelte'
  import Icon from '@/lib/components/common/Icon.svelte'
  import ChecklistBlock from '@/lib/components/checklist/ChecklistBlock.svelte'
  import LinkedTableView from '@/lib/components/table/LinkedTableView.svelte'
  import ViewBlockPreview from '@/lib/components/app/view/ViewBlockPreview.svelte'
  import ViewTextContent from '@/lib/components/page/ViewTextContent.svelte'
  import type { CanvasEmbedContext } from '@/lib/models/canvas/canvasBlock'
  import type { TableRowConfig, TableSectionConfig } from '@/lib/models/types'
  import { authState } from '@/lib/app/core/auth.svelte'
  import {
    blockChecklistForSection,
    blockChecklistItems,
  } from '@/lib/app/page/blockChecklists.svelte'
  import {
    closeCanvasViewPicker,
    openCanvasViewPicker,
  } from '@/lib/app/canvas/canvasViewObjects.svelte'
  import { keepWheelInContent } from './embedScroll'
  import { checklistItemsState } from '@/lib/app/page/checklistItems.svelte'
  import { membersState } from '@/lib/app/workspace/members.svelte'
  import {
    collaborationFor,
    pageDocumentState,
  } from '@/lib/app/page/pageDocument.svelte'
  import {
    loadReferenceTarget,
    referencesState,
    resolveReferencePropertyValue,
    resolveReferenceValue,
  } from '@/lib/app/page/references.svelte'
  import {
    openDocumentReference,
    openUserProfile,
  } from '@/lib/app/core/routing.svelte'
  import { tableFeatureSet } from '@/lib/app/page/tableCells.svelte'
  import { tableDataState } from '@/lib/app/page/tableData.svelte'
  import { resolveViewTarget } from '@/lib/app/page/viewSource.svelte'
  import { retainViewSource } from '@/lib/app/page/viewSources.svelte'

  /**
   * The content of a view block object on a canvas (FR-CANVAS-183,
   * DR-0057): one block of another page, read only and live, drawn as a view
   * block draws it (FR-SECTION-077). The object is keyed by its document id
   * wherever a view block is keyed by its section id. Until a block is
   * chosen, a writer gets the view's block picker (FR-SECTION-078); nothing
   * here changes anything for a reader (FR-CANVAS-188).
   */
  let { ctx }: { ctx: CanvasEmbedContext } = $props()

  type Features = typeof tableFeatureSet

  const view = $derived(ctx.block.type === 'view' ? ctx.block.view : null)
  const writable = $derived(ctx.canWrite && !ctx.inView)
  const target = $derived(view ? resolveViewTarget(view) : null)
  /** The viewed checklist's live entries, once they are read. */
  const checklist = $derived(
    target?.status === 'ready' && target.block.type === 'checklist'
      ? blockChecklistForSection(ctx.objectId)
      : null,
  )

  // FR-SECTION-079: the source page stays live while the object shows it,
  // in a view of the canvas on another page too.
  $effect(() => {
    const page = view?.$ref
    if (!page) return
    return retainViewSource(page)
  })

  // Capture the object id inside an effect cleanup instead of reading the
  // `ctx` prop derived during destruction.
  $effect(() => {
    const id = ctx.objectId
    return () => closeCanvasViewPicker(id)
  })

  function choose(): void {
    if (!writable) return
    openCanvasViewPicker(ctx.objectId, view)
  }

  function ignore(): void {}
</script>

{#snippet headerSnippet(args: {
  config: TableSectionConfig
  context: HeaderContext<Features, TableRowConfig, unknown>
})}
  <PageTableColumnHeader config={args.config} context={args.context} readOnly />
{/snippet}

{#snippet cellSnippet(args: {
  config: TableSectionConfig
  context: CellContext<Features, TableRowConfig, unknown>
})}
  <PageViewTableCell config={args.config} context={args.context} />
{/snippet}


<!-- FR-CANVAS-242: click-focusable embed container (`tabindex="-1"`, not an
     extra Tab stop) so clicking anywhere inside a canvas view (including
     viewed canvas previews, headings, or padding) puts this view object's
     block UUID in the deep URL. -->
<div
  class="canvas-view-embed"
  data-canvas-embed="view"
  data-canvas-view={ctx.objectId}
  tabindex="-1"
>
  {#if !view}
    {#if writable}
      <button
        type="button"
        class="canvas-view-choose"
        data-canvas-view-link={ctx.objectId}
        onclick={choose}
      >
        <Icon name="clip" size={14} />
        <span>Choose a block</span>
      </button>
    {:else}
      <p class="canvas-view-message" role="status">No block chosen</p>
    {/if}
  {:else}
    <div class="canvas-view-content" use:keepWheelInContent>
      {#if !target || target.status === 'loading'}
        <div class="canvas-view-loading skeleton" aria-hidden="true"></div>
      {:else if target.status === 'error'}
        <!-- FR-SECTION-081: say why there is nothing to show. -->
        <p class="canvas-view-message" role="status">{target.message}</p>
      {:else if target.block.type === 'table'}
        <LinkedTableView
          config={tableDataState.viewTableConfigs[ctx.objectId] ?? null}
          status={tableDataState.viewTableStatuses[ctx.objectId] ?? 'ready'}
          error={tableDataState.viewTableErrors[ctx.objectId] ?? ''}
          tableId={ctx.objectId}
          {headerSnippet}
          {cellSnippet}
        />
      {:else if target.block.type === 'checklist' && checklist}
        <!-- FR-CHECK-046: a view of another page's checklist is read-only
             for everyone. -->
        <ChecklistBlock
          items={blockChecklistItems(ctx.objectId)}
          draft={null}
          supported={checklistItemsState.checklistSupported}
          labelName={checklistItemsState.checklistLabelName}
          dragKey={null}
          drop={null}
          dropActive={false}
          reorderable={false}
          canWriteSource={() => false}
          itemCanWrite={() => false}
          {collaborationFor}
          remoteSelections={pageDocumentState.remoteSelections}
          linkOptions={referencesState.linkOptions}
          currentUser={authState.currentUserSummary}
          users={membersState.userDirectory}
          referenceValues={referencesState.referenceValues}
          {resolveReferenceValue}
          {resolveReferencePropertyValue}
          {openDocumentReference}
          openUser={openUserProfile}
          {loadReferenceTarget}
          onToggle={ignore}
          onIndent={ignore}
          onRemove={ignore}
          onEnterItem={() => undefined}
          onDraftEnter={() => undefined}
          onDraftLabel={ignore}
          onDraftBlur={ignore}
          onDraftNavigate={ignore}
          onDraftIndent={ignore}
          onReferencesChange={ignore}
          onPasteEntries={ignore}
          onFocusAdjacent={ignore}
          onDragStart={ignore}
          onDragEnd={ignore}
          onSlotDragOver={ignore}
          onSlotDrop={ignore}
          onReorderKeydown={ignore}
        />
      {:else if target.block.type === 'text' || target.block.type === 'heading'}
        <!-- FR-SECTION-080: a text block or heading of another page,
             read-only, set in from the frame (FR-CANVAS-197). -->
        <div class="canvas-view-text" class:beside-change={writable}>
        <ViewTextContent
          content={target.content}
          editorProps={{
            referenceValues: referencesState.referenceValues,
            resolveReferenceValue,
            resolveReferencePropertyValue,
            openDocumentReference,
            openUser: openUserProfile,
            loadReferenceTarget,
            users: membersState.userDirectory,
            currentUser: authState.currentUserSummary,
            linkOptions: referencesState.linkOptions,
          }}
        />
        </div>
      {:else}
        <!-- A kind drawn live only on its own page (a canvas), or a
             checklist whose entries are still being read: its miniature. -->
        <div class="canvas-view-preview">
          <ViewBlockPreview pageId={view.$ref} block={target.block} />
        </div>
      {/if}
    </div>
    {#if writable}
      <button
        type="button"
        class="canvas-view-change"
        data-canvas-view-link={ctx.objectId}
        title="Change this view's source"
        aria-label="Change view source"
        onclick={choose}
      >
        <Icon name="clip" size={12} />
      </button>
    {/if}
  {/if}
</div>

<style>
  .canvas-view-embed {
    position: relative;
    box-sizing: border-box;
    width: 100%;
    height: 100%;
    overflow: hidden;
    background: var(--page);
    color: var(--text);
  }

  .canvas-view-embed:focus {
    outline: none;
  }

  .canvas-view-embed:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: -2px;
  }

  @media (forced-colors: active) {
    .canvas-view-embed:focus-visible {
      outline-color: Highlight;
    }
  }

  .canvas-view-content {
    box-sizing: border-box;
    width: 100%;
    height: 100%;
    overflow: auto;
    overscroll-behavior: contain;
  }

  .canvas-view-choose {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    box-sizing: border-box;
    width: 100%;
    height: 100%;
    padding: 8px;
    border: 1px dashed var(--border);
    border-radius: 0;
    background: transparent;
    color: var(--muted);
    cursor: pointer;
  }

  .canvas-view-choose:hover {
    background: var(--hover);
    color: var(--text);
  }

  .canvas-view-message {
    margin: 0;
    padding: 8px;
    color: var(--muted);
  }

  /* FR-CANVAS-197: text is set in from the frame's edges, as page text is
     from the page's; the background still fills the frame. */
  .canvas-view-text {
    box-sizing: border-box;
    padding: var(--canvas-text-inset, 10px 14px);
  }

  /* The text flows around the change button in the corner, never under it. */
  .canvas-view-text.beside-change::before {
    content: "";
    float: right;
    inline-size: 24px;
    block-size: 22px;
  }

  @media (pointer: coarse) {
    .canvas-view-text.beside-change::before {
      inline-size: 30px;
      block-size: 28px;
    }
  }

  .canvas-view-loading {
    width: 100%;
    height: 100%;
  }

  .canvas-view-preview {
    display: flex;
    flex-direction: column;
    gap: 4px;
    box-sizing: border-box;
    min-height: 100%;
    padding: 6px;
  }

  .canvas-view-change {
    position: absolute;
    top: 4px;
    right: 4px;
    display: grid;
    place-items: center;
    min-width: 24px;
    min-height: 24px;
    padding: 0;
    border: 1px solid var(--border);
    border-radius: 6px;
    background: var(--page);
    color: var(--muted);
    cursor: pointer;
  }

  .canvas-view-change:hover,
  .canvas-view-change:focus-visible {
    color: var(--text);
  }

  @media (pointer: coarse) {
    .canvas-view-change {
      min-width: 32px;
      min-height: 32px;
    }
  }
</style>
