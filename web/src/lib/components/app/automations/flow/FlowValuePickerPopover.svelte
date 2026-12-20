<script lang="ts">
  import type { PluginCatalog } from "@/lib/api/plugins";
  import FloatingMenu from "@/lib/components/common/FloatingMenu.svelte";
  import ReferencePicker from "@/lib/components/properties/ReferencePicker.svelte";
  import { buildDataPillsReferenceModel } from "@/lib/models/automations/automationReferencePicker";
  import type { DslType } from "@/lib/models/automations/automations";
  import type { ExpressionValues } from "@/lib/models/automations/expressionValues";
  import {
    compactTypeLabel,
    compatibleDataPillsForPort,
    type DataPill,
    type FlowGraph,
    type NodePosition,
    resolvePortExpectedType,
    type ValuePortCreateOption,
    valueCreateOptionsForPort,
  } from "@/lib/models/automations/flowGraph";
  import type { Point } from "@/lib/models/canvas/canvas";
  import {
    filterReferencePickerPrefixGroups,
    filterReferencePickerRows,
    filterReferenceTable,
    initialTableCellPosition,
    type ReferencePickerPrefixGroup,
    type ReferencePickerPrefixItem,
    type ReferencePickerRow,
    type ReferenceTableCellPosition,
    type ReferenceTableColumn,
    type ReferenceTableOption,
    type ReferenceTableRow,
  } from "@/lib/models/page/referencePicker";
  import { handleReferencePickerSectionKeydown } from "@/lib/models/page/referencePickerKeyboard";
  import { dataTypeAccentVars } from "./flowCanvasPresentation";

  export interface FlowAnchorBox {
    left: number;
    top: number;
    bottom: number;
    right: number;
  }

  export interface FlowValuePickerState {
    nodeId: string;
    portId: string;
    dropPos: NodePosition;
    anchorRect: FlowAnchorBox;

    ghostWire?: {
      anchorCanvas: Point;
      dropCanvas: Point;
      valueTypeName?: string;
    };
  }

  interface Props {
    picker: FlowValuePickerState | null;
    graph: FlowGraph;
    values: ExpressionValues;
    catalog: PluginCatalog | null;
    surface: HTMLDivElement | null;
    canSpawnConstant: boolean;
    allowBlockDrop: boolean;
    onselectpill: (pill: DataPill) => void;
    onselectcreate: (opt: ValuePortCreateOption) => void;
    onclose: (restoreFocus: boolean) => void;
  }

  let {
    picker,
    graph,
    values,
    catalog,
    surface,
    canSpawnConstant,
    allowBlockDrop,
    onselectpill,
    onselectcreate,
    onclose,
  }: Props = $props();

  let panel = $state<HTMLDivElement | null>(null);
  let pickerComponent = $state<{
    focusSearch: () => boolean;
    isSearchFocused: () => boolean;
  } | null>(null);

  let stage = $state<"section" | "table">("section");
  let sectionQuery = $state("");
  let sectionType = $state<string | null>(null);
  let activeIndex = $state(0);
  let tableId = $state<string | null>(null);
  let tableQuery = $state("");
  let activeCell = $state<ReferenceTableCellPosition>({ row: 0, col: 0 });

  const targetNode = $derived(
    picker ? (graph.nodes[picker.nodeId] ?? null) : null,
  );

  const isTargetPort = $derived(
    Boolean(
      picker &&
        targetNode &&
        (targetNode.kind === "set" || targetNode.kind === "append") &&
        picker.portId === "target",
    ),
  );

  const expectedType = $derived.by((): DslType | null => {
    if (!picker || !targetNode) return null;
    return resolvePortExpectedType(
      targetNode,
      picker.portId,
      graph,
      values,
      catalog,
    );
  });

  const allCreateOptions = $derived.by((): ValuePortCreateOption[] => {
    if (!picker || !targetNode || isTargetPort || !canSpawnConstant) {
      return [];
    }
    return valueCreateOptionsForPort(
      graph,
      picker.nodeId,
      picker.portId,
      values,
      catalog,
      {
        allowBlockDrop,
      },
    );
  });

  const allCompatiblePills = $derived.by((): DataPill[] => {
    if (!picker || !targetNode) return [];
    return compatibleDataPillsForPort(
      graph,
      picker.nodeId,
      picker.portId,
      values,
      catalog,
    );
  });

  const pagePills = $derived(
    allCompatiblePills.filter((pill) => pill.group === "page"),
  );

  const pageModel = $derived(buildDataPillsReferenceModel(values, pagePills));

  const createByItemId = $derived(
    new Map(allCreateOptions.map((opt) => [`create:${opt.id}`, opt])),
  );

  const pillByItemId = $derived(
    new Map(
      allCompatiblePills
        .filter((pill) => pill.group !== "page")
        .map((pill) => [`pill:${pill.id}`, pill]),
    ),
  );

  function pillToPrefixItem(
    pill: DataPill,
    icon: "trigger" | "value" | "clock",
  ): ReferencePickerPrefixItem {
    const colors = dataTypeAccentVars(pill.type.type);
    const compact = compactTypeLabel(pill.type);
    return {
      id: `pill:${pill.id}`,
      title: pill.label,
      subtitle: pill.detail,
      badge: compact,
      badgeTitle: pill.typeLabel,
      icon,
      accentColor: colors.fg,
      accentBg: colors.bg,
      titleAttr: `${pill.detail} (${pill.typeLabel})`,
      searchText: `${pill.label} ${pill.detail} ${pill.typeLabel} ${compact}`,
    };
  }

  const rawPrefixGroups = $derived.by((): ReferencePickerPrefixGroup[] => {
    const groups: ReferencePickerPrefixGroup[] = [];
    if (allCreateOptions.length > 0) {
      groups.push({
        key: "create",
        label: "Create inline value block",
        items: allCreateOptions.map((opt) => {
          const colors = dataTypeAccentVars(opt.valueTypeName);
          return {
            id: `create:${opt.id}`,
            title: opt.title,
            subtitle: opt.detail,
            badge: opt.typeLabel,
            badgeTitle: opt.fullTypeLabel,
            icon: "plus",
            accentColor: colors.fg,
            accentBg: colors.bg,
            titleAttr: opt.detail,
            searchText: `${opt.title} ${opt.detail} ${opt.typeLabel} ${opt.keywords}`,
          };
        }),
      });
    }
    const triggerItems = allCompatiblePills
      .filter((pill) => pill.group === "trigger")
      .map((pill) => pillToPrefixItem(pill, "trigger"));
    if (triggerItems.length > 0) {
      groups.push({
        key: "trigger",
        label: "Trigger Outputs",
        items: triggerItems,
      });
    }
    const upstreamItems = allCompatiblePills
      .filter((pill) => pill.group === "upstream")
      .map((pill) => pillToPrefixItem(pill, "value"));
    if (upstreamItems.length > 0) {
      groups.push({
        key: "upstream",
        label: "Upstream Transforms & Plugins",
        items: upstreamItems,
      });
    }
    const loopItems = allCompatiblePills
      .filter((pill) => pill.group === "loop")
      .map((pill) => pillToPrefixItem(pill, "value"));
    if (loopItems.length > 0) {
      groups.push({
        key: "loop",
        label: "Loop Item Fields",
        items: loopItems,
      });
    }
    return groups;
  });

  const rawSuffixGroups = $derived.by((): ReferencePickerPrefixGroup[] => {
    const timeItems = allCompatiblePills
      .filter((pill) => pill.group === "time")
      .map((pill) => pillToPrefixItem(pill, "clock"));
    return timeItems.length > 0
      ? [{ key: "time", label: "Time", items: timeItems }]
      : [];
  });

  const filteredPrefixGroups = $derived(
    sectionType !== null
      ? []
      : filterReferencePickerPrefixGroups(rawPrefixGroups, sectionQuery),
  );
  const filteredSuffixGroups = $derived(
    sectionType !== null
      ? []
      : filterReferencePickerPrefixGroups(rawSuffixGroups, sectionQuery),
  );
  const filteredPageRows = $derived(
    filterReferencePickerRows(
      pageModel.rows,
      sectionQuery,
      pageModel.tables,
      sectionType,
    ),
  );

  const flatPrefixItems = $derived(
    filteredPrefixGroups.flatMap((group) => group.items),
  );
  const flatSuffixItems = $derived(
    filteredSuffixGroups.flatMap((group) => group.items),
  );

  const activeTable = $derived<ReferenceTableOption | null>(
    tableId
      ? (pageModel.tables.find((table) => table.id === tableId) ?? null)
      : null,
  );

  const dialogAriaLabel = $derived(
    isTargetPort
      ? targetNode?.kind === "append"
        ? "Connect list or checklist"
        : "Connect target"
      : "Connect a value",
  );

  const kickerLabel = $derived(
    stage === "table"
      ? "Page Values"
      : expectedType && expectedType.type !== "any"
        ? `Expected: ${compactTypeLabel(expectedType)}`
        : "Connect",
  );

  const searchPlaceholder = $derived(
    isTargetPort
      ? targetNode?.kind === "append"
        ? "Press / to search lists or checklists…"
        : "Press / to search writable targets…"
      : expectedType && expectedType.type !== "any"
        ? `Press / to search ${compactTypeLabel(expectedType)} values or create…`
        : "Press / to search values or create inline value…",
  );

  const emptySectionMessage = $derived(
    isTargetPort
      ? targetNode?.kind === "append"
        ? "No list properties or checklists available on this page."
        : "No writable page values available."
      : expectedType && expectedType.type !== "any"
        ? `No matching ${compactTypeLabel(expectedType)} values available.`
        : "No matching values available.",
  );

  const canCloseOnEscape = $derived(
    stage === "section" &&
      sectionQuery.trim() === "" &&
      sectionType === null,
  );

  const pickerIdentity = $derived(
    picker ? `${picker.nodeId}:${picker.portId}` : null,
  );

  $effect(() => {
    void pickerIdentity;
    stage = "section";
    sectionQuery = "";
    sectionType = null;
    activeIndex = 0;
    tableId = null;
    tableQuery = "";
    activeCell = { row: 0, col: 0 };
  });

  function openTable(id: string): void {
    const table = pageModel.tables.find((entry) => entry.id === id);
    if (!table) return;
    tableId = table.id;
    tableQuery = "";
    activeCell = initialTableCellPosition(table, {
      allowColumnHeaders: true,
      allowRowHeaders: true,
    });
    stage = "table";
  }

  function backToSection(): void {
    const previousTableId = tableId;
    stage = "section";
    tableId = null;
    tableQuery = "";
    activeCell = { row: 0, col: 0 };
    if (previousTableId) {
      const rowIdx = filteredPageRows.findIndex(
        (row) => row.tableId === previousTableId,
      );
      if (rowIdx >= 0) {
        activeIndex = flatPrefixItems.length + rowIdx;
      }
    }
  }

  function handleSelectPrefixItem(item: ReferencePickerPrefixItem): void {
    const createOpt = createByItemId.get(item.id);
    if (createOpt) {
      onselectcreate(createOpt);
      return;
    }
    const pill = pillByItemId.get(item.id);
    if (pill) {
      onselectpill(pill);
    }
  }

  function handleSelectRow(row: ReferencePickerRow): void {
    if (row.tableId) {
      openTable(row.tableId);
      return;
    }
    if (!row.section) return;
    const pill =
      stage === "table"
        ? pageModel.cellValues.get(row.section)
        : pageModel.rowValues.get(row.section);
    if (pill) onselectpill(pill);
  }

  function handleSelectColumn(
    column: ReferenceTableColumn,
    table: ReferenceTableOption,
  ): void {
    const pill = pageModel.columnValues.get(`${table.id}:${column.id}`);
    if (pill) onselectpill(pill);
  }

  function handleSelectRowHeader(
    row: ReferenceTableRow,
    table: ReferenceTableOption,
  ): void {
    const pill = pageModel.rowHeaderValues.get(`${table.id}:${row.id}`);
    if (pill) onselectpill(pill);
  }

  function handleSelectWholeTable(table: ReferenceTableOption): void {
    const pill = pageModel.wholeTableValues.get(table.id);
    if (pill) onselectpill(pill);
  }

  function handleKeydown(event: KeyboardEvent): void {
    handleReferencePickerSectionKeydown(
      event,
      {
        stage,
        sectionQuery,
        sectionType,
        tableQuery,
        activeIndex,
        prefixItems: flatPrefixItems,
        rows: filteredPageRows,
        suffixItems: flatSuffixItems,
        activeTable,
        activeCell,
        allowColumnHeaders: true,
        allowRowHeaders: true,
        canGoBackFromSection: false,
        acceptOnTab: false,
      },
      {
        focusSearch: () => pickerComponent?.focusSearch() ?? false,
        setSectionQuery: (next) => {
          sectionQuery = next;
          activeIndex = 0;
        },
        setSectionType: (next) => {
          sectionType = next;
          activeIndex = 0;
        },
        setTableQuery: (next) => {
          tableQuery = next;
        },
        setActiveIndex: (next) => {
          activeIndex = next;
        },
        setActiveCell: (next) => {
          activeCell = next;
        },
        openTable,
        selectPrefixItem: handleSelectPrefixItem,
        selectRow: handleSelectRow,
        selectColumn: handleSelectColumn,
        selectRowHeader: handleSelectRowHeader,
        selectWholeTable: handleSelectWholeTable,
        backFromTable: backToSection,
        close: (restore) => onclose(restore),
      },
    );
  }
</script>

{#if picker}
  <FloatingMenu
    bind:element={panel}
    class={`flow-palette-popover flow-reference-popover${stage === "table" ? " table-stage" : ""}`}
    anchorRect={{
      left: picker.anchorRect.left,
      right: picker.anchorRect.right,
      top: picker.anchorRect.top,
      bottom: picker.anchorRect.bottom,
      width: picker.anchorRect.right - picker.anchorRect.left,
      height: picker.anchorRect.bottom - picker.anchorRect.top,
    }}
    bounds={surface ? () => surface.getBoundingClientRect() : undefined}
    placement="bottom-start"
    gap={6}
    margin={12}
    mode="dialog"
    initialFocus="none"
    restoreFocus="none"
    closeOnEscape={canCloseOnEscape}
    ariaLabel={dialogAriaLabel}
    onclose={(reason) => onclose(reason === "escape")}
  >
    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <div
      class="flow-reference-popover-body"
      onpointerdown={(event) => event.stopPropagation()}
    >
      <ReferencePicker
        bind:this={pickerComponent}
        embedded
        hideBackOnSection
        autofocus
        {stage}
        documents={[]}
        kicker={kickerLabel}
        heading={dialogAriaLabel}
        closeLabel="Close value picker"
        backLabel="Back to values"
        acceptOnTab={false}
        rows={filteredPageRows}
        availableTypes={pageModel.availableTypes}
        sectionPrefixGroups={filteredPrefixGroups}
        sectionSuffixGroups={filteredSuffixGroups}
        sectionGroupLabel="Page Values"
        {sectionQuery}
        {sectionType}
        {activeTable}
        {activeCell}
        {tableQuery}
        {activeIndex}
        sectionSearchPlaceholder={searchPlaceholder}
        sectionSearchLabel="Search values to connect"
        sectionListLabel="Values to connect"
        {emptySectionMessage}
        tableSearchPlaceholder="Press / to filter rows or columns…"
        tableSearchLabel="Filter table cells"
        emptyTableMessage="No matching cells"
        onsectionquery={(next) => {
          sectionQuery = next;
          activeIndex = 0;
        }}
        onsectiontype={(next) => {
          sectionType = next;
          activeIndex = 0;
        }}
        ontablequery={(next) => {
          tableQuery = next;
          if (activeTable) {
            activeCell = initialTableCellPosition(
              filterReferenceTable(activeTable, next),
              { allowColumnHeaders: true, allowRowHeaders: true },
            );
          }
        }}
        onactive={(index) => {
          activeIndex = index;
        }}
        onactiveCell={(pos) => {
          activeCell = pos;
        }}
        onselectPrefixItem={handleSelectPrefixItem}
        onselectRow={handleSelectRow}
        onselectColumn={handleSelectColumn}
        onselectRowHeader={handleSelectRowHeader}
        onselectWholeTable={handleSelectWholeTable}
        onback={backToSection}
        onclose={() => onclose(true)}
        onkeydown={handleKeydown}
      />
    </div>
  </FloatingMenu>
{/if}
