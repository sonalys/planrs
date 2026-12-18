<script lang="ts">
  import type { ComponentProps } from "svelte";
  import { onDestroy } from "svelte";
  import {
    parseSnapshot,
    WasmCrdtDocument,
  } from "@/lib/api/wasm";
  import { Awareness } from "@/lib/collab/collabAwareness";
  import {
    disposeCrdtChannel,
    onCrdtExternalChange,
    onCrdtLocalUpdate,
  } from "@/lib/collab/crdtBus";
  import type { NewPageBlock } from "@/lib/collab/pageBlocks";
  import { pageSectionsFromClipboard } from "@/lib/editor/pageClipboard";
  import type { ChecklistItemState } from "@/lib/models/page/checklist";
  import { type DocumentId, newSectionId } from "@/lib/models/ids";
  import {
    EMPTY_TABLE_CONFIG,
    tableFromBlocks,
  } from "@/lib/models/page/tableView";
  import type {
    CoreBlock,
    PageSectionEntry,
    TableSectionConfig,
    ViewBlockConfig,
    ViewTarget,
  } from "@/lib/models/types";
  import {
    queuedImageStatus,
    readQueuedImage,
    watchBlobQueue,
  } from "@/lib/api/blobQueue";
  import { blobUrl } from "@/lib/api/client";
  import { connectionState } from "@/lib/app/core/connection.svelte";
  import { imageWithLayout } from "@/lib/app/page/imageBlocks";
  import PageSectionsHarness from "./PageSectionsHarness.svelte";
  import { labelItems } from "./checklistLabels";

  interface Props {
    sections: PageSectionEntry[];

    lists: Record<string, ChecklistItemState[]>;

    viewTables?: Record<string, TableSectionConfig>;

    tableConfigs?: Record<string, TableSectionConfig>;

    viewSources?: Record<string, PageSectionEntry[]>;

    onBlocks?: (sections: PageSectionEntry[]) => void;
    editorCommands?: ComponentProps<
      typeof PageSectionsHarness
    >["editorCommands"];
    onTextSectionCommand?: ComponentProps<
      typeof PageSectionsHarness
    >["onTextSectionCommand"];
    onPasteImageFiles?: ComponentProps<
      typeof PageSectionsHarness
    >["onPasteImageFiles"];

    imageUploads?: () => number;

    pageCanWrite?: boolean;

    realCanvas?: ComponentProps<typeof PageSectionsHarness>["realCanvas"];
    canvasObjects?: ComponentProps<typeof PageSectionsHarness>["canvasObjects"];
    tableCellSnippet?: ComponentProps<
      typeof PageSectionsHarness
    >["tableCellSnippet"];

    linkPreviewPending?: ComponentProps<
      typeof PageSectionsHarness
    >["linkPreviewPending"];
    onRequestLinkBlockPreview?: ComponentProps<
      typeof PageSectionsHarness
    >["onRequestLinkBlockPreview"];
    onShowLinkBlockAsLink?: ComponentProps<
      typeof PageSectionsHarness
    >["onShowLinkBlockAsLink"];
    onSetLinkBlockLayout?: ComponentProps<
      typeof PageSectionsHarness
    >["onSetLinkBlockLayout"];
    onSetLinkBlockAlign?: ComponentProps<
      typeof PageSectionsHarness
    >["onSetLinkBlockAlign"];
    onLinkBlockAdded?: ComponentProps<
      typeof PageSectionsHarness
    >["onLinkBlockAdded"];
    currentDocumentId?: ComponentProps<
      typeof PageSectionsHarness
    >["currentDocumentId"];
    onViewBlockAdded?: ComponentProps<
      typeof PageSectionsHarness
    >["onViewBlockAdded"];
    linkOptions?: ComponentProps<typeof PageSectionsHarness>["linkOptions"];
    loadReferenceTarget?: ComponentProps<
      typeof PageSectionsHarness
    >["loadReferenceTarget"];
    onAddSectionAfter?: ComponentProps<
      typeof PageSectionsHarness
    >["onAddSectionAfter"];
    onAddSectionBefore?: ComponentProps<
      typeof PageSectionsHarness
    >["onAddSectionBefore"];
    recurringTasksFor?: ComponentProps<
      typeof PageSectionsHarness
    >["recurringTasksFor"];
    onAddRecurringTask?: ComponentProps<
      typeof PageSectionsHarness
    >["onAddRecurringTask"];
  }

  let {
    sections: initial,
    lists: initialLists,
    viewTables = {},
    tableConfigs = {},
    viewSources = {},
    onBlocks,
    editorCommands,
    onTextSectionCommand,
    onPasteImageFiles,
    imageUploads = () => 0,
    pageCanWrite = true,
    realCanvas = false,
    canvasObjects = [],
    tableCellSnippet,
    linkPreviewPending,
    onRequestLinkBlockPreview,
    onShowLinkBlockAsLink,
    onSetLinkBlockLayout,
    onSetLinkBlockAlign,
    onLinkBlockAdded,
    currentDocumentId,
    onViewBlockAdded,
    linkOptions,
    loadReferenceTarget,
    onAddSectionAfter,
    onAddSectionBefore,
    recurringTasksFor,
    onAddRecurringTask,
  }: Props = $props();

  function viewBlock(view: ViewBlockConfig): PageSectionEntry | null {
    return (
      viewSources[view.$ref]?.find((block) => block.id === view.block) ?? null
    );
  }

  function resolveView(view: ViewBlockConfig): ViewTarget {
    const block = viewBlock(view);
    if (!block) {
      return {
        status: "error",
        message: "The block this view shows was removed.",
      };
    }
    const content =
      block.type === "text"
        ? ({ kind: "text", doc: block.value ?? "" } as const)
        : block.type === "heading"
          ? ({
              kind: "heading",
              level: block.level ?? 2,
              text: block.value ?? "",
            } as const)
          : null;
    return { status: "ready", block, content };
  }

  const doc = new WasmCrdtDocument();
  const awareness = new Awareness(doc);
  const initialTableInside = (): NewPageBlock[] => {
    const made: NewPageBlock[] = [];
    for (const [tableId, config] of Object.entries(tableConfigs)) {
      for (const column of config.columns) {
        made.push({
          parent: tableId,
          block: {
            id: column.id,
            type: "column",
            name: column.name,
            columnType: column.type,
          },
        });
      }
      for (const row of config.rows) {
        made.push({
          parent: tableId,
          block: {
            id: row.id,
            type: "row",
            ...row.cells,
          },
        });
      }
    }
    return made;
  };
  // svelte-ignore state_referenced_locally
  doc.setPageBlocks(JSON.stringify(initial));
  const tableBlocks = initialTableInside();
  if (tableBlocks.length > 0) doc.addBlocks(JSON.stringify(tableBlocks));
  doc.takeStructureChanged();
  const readSnapshot = () => {
    const snap = parseSnapshot(doc);
    return {
      blocks: (snap.blocks ?? []) as unknown as PageSectionEntry[],
      inside: snap.inside ?? {},
    };
  };
  const first = readSnapshot();
  let sections = $state.raw(first.blocks);
  let insideBlocks = $state.raw<Record<string, CoreBlock[]>>(first.inside);
  const showBlocks = (): void => {
    const next = readSnapshot();
    sections = next.blocks;
    insideBlocks = next.inside;
    onBlocks?.(sections);
  };
  const stopLocal = onCrdtLocalUpdate(doc, (_update, meta) => {
    const tookStructure = doc.takeStructureChanged();
    if (tookStructure || meta.structureChanged) {
      showBlocks();
    }
  });
  const stopExternal = onCrdtExternalChange(doc, () => {
    if (doc.takeStructureChanged()) {
      showBlocks();
    }
  });
  onDestroy(() => {
    stopLocal();
    stopExternal();
    awareness.destroy();
    disposeCrdtChannel(doc);
    doc.free();
  });
  // svelte-ignore state_referenced_locally
  let lists = $state.raw(initialLists);
  $effect.pre(() => {
    for (const items of Object.values(lists)) labelItems(doc, items);
  });

  const resolvedViewTables = $derived.by(() => {
    const map: Record<string, TableSectionConfig> = { ...viewTables };
    for (const section of sections) {
      if (section.type !== "view" || !section.view || map[section.id]) continue;
      const target = viewBlock(section.view);
      if (target?.type !== "table") continue;
      const config = tableConfigs[target.id] ?? viewTables[target.id];
      if (config) map[section.id] = config;
    }
    return map;
  });

  const viewTableStatuses = $derived(
    Object.fromEntries(
      Object.keys(resolvedViewTables).map((id) => [id, "ready" as const]),
    ),
  );

  function listKey(section: PageSectionEntry): string {
    if (section.type === "checklist" && section.checklist) {
      return section.checklist.$ref;
    }
    const target =
      section.type === "view" && section.view ? viewBlock(section.view) : null;
    return target?.type === "checklist" && target.checklist
      ? target.checklist.$ref
      : section.id;
  }

  function itemsFor(sectionId: string): ChecklistItemState[] {
    const section = sections.find((entry) => entry.id === sectionId);
    return section ? (lists[listKey(section)] ?? []) : [];
  }

  function tableConfigFor(sectionId: string): TableSectionConfig {
    const inside = insideBlocks[sectionId];
    if (inside && inside.length > 0) return tableFromBlocks(inside);
    return tableConfigs[sectionId] ?? EMPTY_TABLE_CONFIG;
  }
  const removeCoveredSections: ComponentProps<
    typeof PageSectionsHarness
  >["onRemoveCoveredSections"] = (_covered, options) =>
    options?.recorded === true ? true : undefined;
  function cutChecklist(removed: ChecklistItemState[]): void {
    const gone = new Set(removed.map((item) => item.key));
    lists = Object.fromEntries(
      Object.entries(lists).map(([key, items]) => [
        key,
        items.filter((item) => !gone.has(item.key)),
      ]),
    );
  }
  let cutUndo: Array<() => void> | null = null;
  function registerPageCutUndo(undo: () => void): void {
    cutUndo = [...(cutUndo ?? []), undo];
  }
  function undoPageCut(event: KeyboardEvent): void {
    if (!cutUndo || !event.ctrlKey || event.key.toLowerCase() !== "z") return;
    event.preventDefault();
    event.stopPropagation();
    const parts = cutUndo;
    cutUndo = null;
    for (const undo of parts) undo();
  }
  function pastedItems(
    blockId: string,
    entries: readonly CoreBlock[],
  ): ChecklistItemState[] {
    return entries.map((entry, index) => ({
      key: `block:${blockId}:${entry.id}`,
      index,
      indent: typeof entry.indent === "number" ? entry.indent : 0,
      targetId: entry.id as DocumentId,
      mapping: { label: "label", done: "checked" },
      values: {},
      labelIsProperty: true,
      label: `<p>${typeof entry.label === "string" ? entry.label : ""}</p>`,
      done: entry.checked === true,
      loaded: true,
      status: "live",
      entryBlock: true,
    }));
  }
  const setImageLayout: ComponentProps<
    typeof PageSectionsHarness
  >["onSetImageLayout"] = (id, layout, editor) => {
    const block = sections.find((entry) => entry.id === id);
    if (block?.type !== "image" || !block.image) return false;
    return (
      editor()?.writePageBlock(id, {
        ...block,
        image: imageWithLayout(block.image, layout),
      }) ?? false
    );
  };

  const pastePageBlocks: ComponentProps<
    typeof PageSectionsHarness
  >["onPastePageBlocks"] = (_sectionId, pasted, replaceEmpty, insert) => {
    void pageSectionsFromClipboard(pasted, {
      newSectionId,
      checklists: true,
    }).then(({ sections: made, inside }) => {
      for (const section of made) {
        if (section.type !== "checklist") continue;
        const entries = inside
          .filter((entry) => entry.parent === section.id)
          .map(({ block }) => block as CoreBlock);
        lists = { ...lists, [section.id]: pastedItems(section.id, entries) };
      }
      insert(made, replaceEmpty, inside);
    });
  };
</script>

<svelte:window onkeydowncapture={undoPageCut} />

<PageSectionsHarness
  {sections}
  flowRevision={0}
  collaborationFor={(section) => ({
    doc,
    section,
    awareness,
    user: { name: "Writer", color: "#3366cc" },
  })}
  newSectionAfterKey={null}
  {pageCanWrite}
  checklistSupported={true}
  checklistItemsFor={itemsFor}
  {tableConfigFor}
  viewTableConfigs={resolvedViewTables}
  {viewTableStatuses}
  {resolveView}
  onRemoveCoveredSections={removeCoveredSections}
  onCutChecklistSelection={cutChecklist}
  onRegisterPageCutUndo={registerPageCutUndo}
  onPastePageBlocks={pastePageBlocks}
  {editorCommands}
  {onTextSectionCommand}
  {onPasteImageFiles}
  imageUploads={imageUploads()}
  {realCanvas}
  {canvasObjects}
  {tableCellSnippet}
  {linkPreviewPending}
  {onRequestLinkBlockPreview}
  {onShowLinkBlockAsLink}
  {onSetLinkBlockLayout}
  {onSetLinkBlockAlign}
  {onLinkBlockAdded}
  {currentDocumentId}
  {onViewBlockAdded}
  {linkOptions}
  {loadReferenceTarget}
  {onAddSectionAfter}
  {onAddSectionBefore}
  {recurringTasksFor}
  {onAddRecurringTask}
  onSetImageLayout={setImageLayout}
  networkOnline={connectionState.networkOnline}
  {blobUrl}
  {readQueuedImage}
  {queuedImageStatus}
  {watchBlobQueue}
/>
