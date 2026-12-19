<script lang="ts">
  import type { CellContext, HeaderContext } from "@tanstack/svelte-table";
  import PageTableColumnHeader from "@/lib/components/app/PageTableColumnHeader.svelte";
  import PageViewTableCell from "@/lib/components/app/PageViewTableCell.svelte";
  import { lazyViewSourceEditorPanel } from "@/lib/components/app/lazyRoutes";
  import Icon from "@/lib/components/common/Icon.svelte";
  import ChecklistBlock from "@/lib/components/checklist/ChecklistBlock.svelte";
  import LinkedTableView from "@/lib/components/table/LinkedTableView.svelte";
  import ViewBlockPreview from "@/lib/components/app/view/ViewBlockPreview.svelte";
  import ViewTextContent from "@/lib/components/page/ViewTextContent.svelte";
  import type { CanvasEmbedContext } from "@/lib/models/canvas/canvasBlock";
  import type { TableRowConfig, TableSectionConfig } from "@/lib/models/types";
  import { authState } from "@/lib/app/core/auth.svelte";
  import {
    blockChecklistForSection,
    blockChecklistItems,
  } from "@/lib/app/page/blockChecklists.svelte";
  import {
    closeCanvasViewPicker,
    openCanvasViewPicker,
  } from "@/lib/app/canvas/canvasViewObjects.svelte";
  import { keepWheelInContent } from "./embedScroll";
  import { checklistItemsState } from "@/lib/app/page/checklistItems.svelte";
  import { membersState } from "@/lib/app/workspace/members.svelte";
  import {
    collaborationFor,
    pageDocumentState,
  } from "@/lib/app/page/pageDocument.svelte";
  import {
    loadReferenceTarget,
    referencesState,
    resolveReferencePropertyValue,
    resolveReferenceValue,
  } from "@/lib/app/page/references.svelte";
  import {
    openDocumentReference,
    openUserProfile,
  } from "@/lib/app/core/routing.svelte";
  import { tableFeatureSet } from "@/lib/app/page/tableCells.svelte";
  import { tableDataState } from "@/lib/app/page/tableData.svelte";
  import { pageTableSortLookups } from "@/lib/app/page/tableSort.svelte";
  import { resolveViewTarget } from "@/lib/app/page/viewSource.svelte";
  import { retainViewSource } from "@/lib/app/page/viewSources.svelte";

  let { ctx }: { ctx: CanvasEmbedContext } = $props();

  type Features = typeof tableFeatureSet;

  const view = $derived(ctx.block.type === "view" ? ctx.block.view : null);
  const writable = $derived(ctx.canWrite && !ctx.inView);
  const target = $derived(view ? resolveViewTarget(view) : null);

  const checklist = $derived(
    target?.status === "ready" && target.block.type === "checklist"
      ? blockChecklistForSection(ctx.objectId)
      : null,
  );
  $effect(() => {
    const page = view?.$ref;
    if (!page) return;
    return retainViewSource(page);
  });
  $effect(() => {
    const id = ctx.objectId;
    return () => closeCanvasViewPicker(id);
  });

  function preloadViewPicker(): void {
    void lazyViewSourceEditorPanel.preload();
  }

  function choose(event: MouseEvent): void {
    event.stopPropagation();
    if (!writable) return;
    preloadViewPicker();
    openCanvasViewPicker(ctx.objectId, view);
  }

  function ignore(): void {}
</script>

{#snippet headerSnippet(args: {
  config: TableSectionConfig;
  context: HeaderContext<Features, TableRowConfig, unknown>;
})}
  <PageTableColumnHeader config={args.config} context={args.context} readOnly />
{/snippet}

{#snippet cellSnippet(args: {
  config: TableSectionConfig;
  context: CellContext<Features, TableRowConfig, unknown>;
})}
  <PageViewTableCell config={args.config} context={args.context} />
{/snippet}

<div
  class="canvas-view-embed"
  class:is-broken={target?.status === "error"}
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
        onpointerenter={preloadViewPicker}
        onfocus={preloadViewPicker}
        onpointerdown={(event) => event.stopPropagation()}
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
      {#if !target || target.status === "loading"}
        <div class="canvas-view-loading skeleton" aria-hidden="true"></div>
      {:else if target.status === "error"}
        <p class="canvas-view-message canvas-view-error" role="alert"><Icon name="alert-circle" size={14} /><span>{target.message}</span></p>
      {:else if target.block.type === "table"}
        <LinkedTableView
          config={tableDataState.viewTableConfigs[ctx.objectId] ?? null}
          status={tableDataState.viewTableStatuses[ctx.objectId] ?? "ready"}
          error={tableDataState.viewTableErrors[ctx.objectId] ?? ""}
          tableId={ctx.objectId}
          {headerSnippet}
          {cellSnippet}
          sortLookups={pageTableSortLookups()}
        />
      {:else if target.block.type === "checklist" && checklist}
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
          groups={membersState.groups}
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
      {:else if target.block.type === "text" || target.block.type === "heading"}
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
              groups: membersState.groups,
              currentUser: authState.currentUserSummary,
              linkOptions: referencesState.linkOptions,
            }}
          />
        </div>
      {:else}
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

  @media (hover: hover) {
    .canvas-view-choose:hover {
      background: var(--hover);
      color: var(--text);

    }
  }

  .canvas-view-embed.is-broken {
    border: 1px solid color-mix(in oklab, var(--bad) 42%, transparent);
    background: var(--bad-bg);
  }

  .canvas-view-message {
    margin: 0;
    padding: 8px;
    color: var(--muted);
  }

  .canvas-view-error {
    display: flex;
    align-items: flex-start;
    gap: 6px;
    color: var(--bad);
    font-size: var(--text-sm);
    line-height: 1.4;
  }

  .canvas-view-error > :global(svg) {
    flex: none;
    margin-top: 2px;
  }

  .canvas-view-text {
    box-sizing: border-box;
    padding: var(--canvas-text-inset, 10px 14px);
  }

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

  .canvas-view-change:focus-visible {
    color: var(--text);
  }

  @media (hover: hover) {
    .canvas-view-change:hover {
      color: var(--text);

    }
  }

  @media (pointer: coarse) {
    .canvas-view-change {
      min-width: 32px;
      min-height: 32px;
    }
  }
</style>
