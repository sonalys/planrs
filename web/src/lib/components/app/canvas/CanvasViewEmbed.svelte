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
  import {
    CANVAS_BLOCK_BAR_HEIGHT,
    CANVAS_BLOCK_MIN_SIZE,
    type CanvasEmbedContext,
  } from "@/lib/models/canvas/canvasBlock";
  import type { TableRowConfig, TableSectionConfig } from "@/lib/models/types";
  import { fitCanvasBlockSize } from "@/lib/app/canvas/canvas.svelte";
  import { authState } from "@/lib/app/core/auth.svelte";
  import {
    blockChecklistForSection,
    blockChecklistItems,
  } from "@/lib/app/page/blockChecklists.svelte";
  import {
    closeCanvasViewPicker,
    consumePendingCanvasViewFit,
    hasPendingCanvasViewFit,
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

  const MAX_AUTO_FIT_WIDTH = 1400;
  const MAX_AUTO_FIT_HEIGHT = 1200;

  let contentEl = $state<HTMLDivElement | null>(null);

  const view = $derived(ctx.block.type === "view" ? ctx.block.view : null);
  const writable = $derived(ctx.canWrite && !ctx.inView);
  const target = $derived(view ? resolveViewTarget(view) : null);
  const viewTableConfig = $derived(
    tableDataState.viewTableConfigs[ctx.objectId] ?? null,
  );
  const viewTableStatus = $derived(
    tableDataState.viewTableStatuses[ctx.objectId] ?? "ready",
  );

  const checklist = $derived(
    target?.status === "ready" && target.block.type === "checklist"
      ? blockChecklistForSection(ctx.objectId)
      : null,
  );
  const checklistItems = $derived(
    checklist ? blockChecklistItems(ctx.objectId) : [],
  );
  $effect(() => {
    const page = view?.$ref;
    if (!page) return;
    return retainViewSource(page);
  });
  $effect(() => {
    const id = ctx.objectId;
    return () => {
      closeCanvasViewPicker(id);
      consumePendingCanvasViewFit(id);
    };
  });

  function measureAndFitView(blockType: string): boolean {
    const el = contentEl;
    if (!el?.isConnected) return false;
    if (el.querySelector(".skeleton")) return false;
    if (blockType === "table" && !el.querySelector(".data-table")) return false;
    if (blockType === "text" && !el.querySelector(".rich-text-content")) {
      return false;
    }

    const frame = el.closest<HTMLElement>(".canvas-block-frame");
    const card = el.closest<HTMLElement>(".canvas-block-object");
    const bar = frame?.querySelector<HTMLElement>(".canvas-block-bar");
    const rawScale =
      Number.parseFloat(card?.style.getPropertyValue("--block-scale") || "1") ||
      1;
    const visualScale =
      Number.parseFloat(card?.dataset.visualScale || "1") || 1;
    const scale = rawScale / visualScale;
    const barH = bar?.offsetHeight || CANVAS_BLOCK_BAR_HEIGHT;
    const borderW = frame ? Math.max(0, frame.offsetWidth - frame.clientWidth) : 2;
    const borderH = frame
      ? Math.max(0, frame.offsetHeight - frame.clientHeight)
      : 2;

    const prevContentH = el.style.height;
    el.style.height = "auto";
    let naturalW = frame?.offsetWidth ?? ctx.width + borderW;
    let naturalH = 0;

    if (blockType === "table") {
      const tableFrame = el.querySelector<HTMLElement>(".table-block-frame");
      const tableEl = el.querySelector<HTMLElement>(".data-table");
      const wrapEl = el.querySelector<HTMLElement>(".data-table-wrap");
      const prevFrameW = tableFrame?.style.width ?? "";
      const prevFrameMaxW = tableFrame?.style.maxWidth ?? "";
      const prevTableW = tableEl?.style.width ?? "";
      const prevTableMinW = tableEl?.style.minWidth ?? "";
      const prevWrapOverflow = wrapEl?.style.overflowX ?? "";
      if (tableFrame) {
        tableFrame.style.width = "max-content";
        tableFrame.style.maxWidth = "none";
      }
      if (tableEl) {
        tableEl.style.width = "max-content";
        tableEl.style.minWidth = "0";
      }
      if (wrapEl) wrapEl.style.overflowX = "visible";

      const measuredW = Math.ceil(
        Math.max(
          el.scrollWidth,
          tableFrame?.offsetWidth ?? 0,
          tableEl?.offsetWidth ?? 0,
        ),
      );
      const maxInnerW = Math.floor(MAX_AUTO_FIT_WIDTH / scale) - borderW - 4;
      if (measuredW > maxInnerW && maxInnerW > 0) {
        if (tableFrame) tableFrame.style.width = `${maxInnerW}px`;
        if (tableEl) tableEl.style.width = "100%";
      }
      const measuredH = Math.ceil(
        Math.max(el.scrollHeight, tableFrame?.offsetHeight ?? 0),
      );

      if (tableFrame) {
        tableFrame.style.width = prevFrameW;
        tableFrame.style.maxWidth = prevFrameMaxW;
      }
      if (tableEl) {
        tableEl.style.width = prevTableW;
        tableEl.style.minWidth = prevTableMinW;
      }
      if (wrapEl) wrapEl.style.overflowX = prevWrapOverflow;

      if (measuredW > 0) naturalW = measuredW + 4 + borderW;
      naturalH = measuredH > 0 ? measuredH + 2 : 0;
    } else {
      const measuredH = Math.ceil(el.scrollHeight);
      naturalH = measuredH > 0 ? measuredH + 2 : 0;
    }

    el.style.height = prevContentH;
    if (naturalH <= 2) return false;

    const fittedW = Math.min(
      MAX_AUTO_FIT_WIDTH,
      Math.max(CANVAS_BLOCK_MIN_SIZE.width, naturalW * scale),
    );
    const fittedH = Math.min(
      MAX_AUTO_FIT_HEIGHT,
      Math.max(CANVAS_BLOCK_MIN_SIZE.height, (naturalH + barH + borderH) * scale),
    );
    consumePendingCanvasViewFit(ctx.objectId);
    fitCanvasBlockSize(ctx.objectId, fittedW, fittedH);
    return true;
  }

  $effect(() => {
    const currentView = view;
    const objectId = ctx.objectId;
    if (!writable || !currentView || !hasPendingCanvasViewFit(objectId, currentView)) {
      return;
    }
    if (!target || target.status === "loading") return;
    if (target.status === "error") {
      consumePendingCanvasViewFit(objectId);
      return;
    }
    const blockType = target.block.type;
    if (blockType === "table") {
      if (viewTableStatus !== "ready" || !viewTableConfig) return;
    } else if (blockType === "checklist") {
      if (!checklist) return;
      void checklistItems.length;
    }
    const el = contentEl;
    if (!el) return;

    let cancelled = false;
    let rafId = 0;
    let observer: MutationObserver | null = null;
    const schedule = () => {
      if (cancelled || rafId !== 0) return;
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        if (cancelled) return;
        if (measureAndFitView(blockType)) {
          observer?.disconnect();
          observer = null;
        }
      });
    };
    schedule();
    if (typeof MutationObserver === "function") {
      observer = new MutationObserver(() => {
        schedule();
      });
      observer.observe(el, { childList: true, subtree: true });
    }
    return () => {
      cancelled = true;
      if (rafId !== 0) cancelAnimationFrame(rafId);
      observer?.disconnect();
    };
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
    <div bind:this={contentEl} class="canvas-view-content" use:keepWheelInContent>
      {#if !target || target.status === "loading"}
        <div class="canvas-view-loading skeleton" aria-hidden="true"></div>
      {:else if target.status === "error"}
        <p class="canvas-view-message canvas-view-error" role="alert"><Icon name="alert-circle" size={14} /><span>{target.message}</span></p>
      {:else if target.block.type === "table"}
        <LinkedTableView
          config={viewTableConfig}
          status={viewTableStatus}
          error={tableDataState.viewTableErrors[ctx.objectId] ?? ""}
          tableId={ctx.objectId}
          {headerSnippet}
          {cellSnippet}
          sortLookups={pageTableSortLookups()}
        />
      {:else if target.block.type === "checklist" && checklist}
        <ChecklistBlock
          items={checklistItems}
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
        <div class="canvas-view-text">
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

  .canvas-view-content :global(.table-block-frame) {
    inline-size: var(--table-frame-width, 100%);
    max-inline-size: none;
    margin-inline: 0;
  }

  .canvas-view-content :global(.data-table-wrap) {
    inline-size: auto;
    margin: 0;
    padding: 0;
    overflow: visible;
  }

  .canvas-view-content :global(.data-table) {
    border: 0;
    border-radius: 0;
  }

  .canvas-view-content :global(.data-table :is(th, td)) {
    border-radius: 0;
  }

  .canvas-view-content :global(.data-table thead th) {
    position: sticky;
    inset-block-start: 0;
    z-index: 2;
    background: color-mix(in srgb, var(--bg) 70%, var(--page));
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
</style>
