<script lang="ts">
  import { tick } from "svelte";
  import Icon from "@/lib/components/common/Icon.svelte";
  import type { IconName } from "@/lib/components/common/icons";
  import {
    clampTableCellPosition,
    filterReferenceTable,
    referencePickerRowTypes,
    tableDimensionsLabel,
    type ReferenceDocumentOption,
    type ReferencePickerPrefixGroup,
    type ReferencePickerPrefixIcon,
    type ReferencePickerPrefixItem,
    type ReferencePickerRow,
    type ReferenceTableCellPosition,
    type ReferenceTableColumn,
    type ReferenceTableOption,
    type ReferenceTableRow,
  } from "@/lib/models/page/referencePicker";
  import type {
    ReferenceSearchCategory,
    ReferenceSearchCategoryOption,
    ReferenceSearchGroup,
    ReferenceSearchItem,
    ReferenceSearchItemKind,
  } from "@/lib/models/page/referenceSearch";
  import {
    popOverlayHistory,
    pushOverlayHistory,
  } from "@/lib/navigation/overlayHistory";
  import { highlightQuerySegments } from "@/lib/models/workspace/globalSearch";

  interface Anchor {
    left: number;
    right: number;
    top: number;
    bottom: number;
  }

  interface Props {
    stage: "document" | "section" | "table";
    target?: ReferenceDocumentOption | null;
    documents: ReferenceDocumentOption[];
    searchGroups?: readonly ReferenceSearchGroup[];
    searchItems?: readonly ReferenceSearchItem[];
    availableCategories?: readonly ReferenceSearchCategoryOption[];
    category?: ReferenceSearchCategory;
    searching?: boolean;
    searchError?: string;
    networkOnline?: boolean;
    rows?: ReferencePickerRow[];
    availableTypes?: string[];
    sectionQuery?: string;
    sectionType?: string | null;
    activeTable?: ReferenceTableOption | null;
    activeCell?: ReferenceTableCellPosition;
    tableQuery?: string;
    currentTableId?: string | null;
    query?: string;
    loading?: boolean;
    error?: string;
    activeIndex?: number;
    editing?: boolean;
    currentDocId?: string | null;
    fallbackSection?: string | null;
    fallbackProperty?: string | null;
    anchor?: Anchor;
    element?: HTMLDivElement | null;
    ariaLabel?: string;
    autofocus?: boolean;
    embedded?: boolean;
    hideBackOnSection?: boolean;
    kicker?: string;
    heading?: string;
    headingId?: string;
    headingTag?: "strong" | "h1" | "h2";
    closeLabel?: string;
    backLabel?: string;
    acceptOnTab?: boolean;
    suppressKey?: string | null;
    onclearSuppressKey?: () => void;
    sectionSearchPlaceholder?: string;
    sectionSearchLabel?: string;
    sectionListLabel?: string;
    sectionGroupLabel?: string;
    emptySectionMessage?: string;
    tableSearchPlaceholder?: string;
    tableSearchLabel?: string;
    emptyTableMessage?: string;
    sectionPrefixGroups?: readonly ReferencePickerPrefixGroup[];
    sectionSuffixGroups?: readonly ReferencePickerPrefixGroup[];
    onquery?: (value: string) => void;
    oncategory?: (category: ReferenceSearchCategory) => void;
    onImmediateSearch?: () => void;
    onsectionquery?: (value: string) => void;
    onsectiontype?: (type: string | null) => void;
    ontablequery?: (value: string) => void;
    onactive?: (index: number) => void;
    onactiveCell?: (position: ReferenceTableCellPosition) => void;
    onchooseDocument?: (option: ReferenceDocumentOption) => void;
    onselectItem?: (item: ReferenceSearchItem) => void;
    onselectPrefixItem?: (item: ReferencePickerPrefixItem) => void;
    onback: () => void;
    onclose?: () => void;
    onselectRow: (row: ReferencePickerRow) => void;
    onselectColumn?: (
      column: ReferenceTableColumn,
      table: ReferenceTableOption,
    ) => void;
    onselectRowHeader?: (
      row: ReferenceTableRow,
      table: ReferenceTableOption,
    ) => void;
    onselectWholeTable?: (table: ReferenceTableOption) => void;
    onkeydown?: (event: KeyboardEvent) => void;
  }

  const DEFAULT_ANCHOR: Anchor = { left: 0, right: 0, top: 0, bottom: 0 };

  let {
    stage,
    target = null,
    documents,
    searchGroups,
    searchItems,
    availableCategories = [],
    category = "all",
    searching = false,
    searchError = "",
    networkOnline = true,
    rows = [],
    availableTypes,
    sectionQuery = "",
    sectionType = null,
    activeTable = null,
    activeCell = { row: 0, col: 0 },
    tableQuery = "",
    currentTableId = null,
    query = "",
    loading = false,
    error = "",
    activeIndex = 0,
    editing = false,
    currentDocId = null,
    fallbackSection = null,
    fallbackProperty = null,
    anchor = DEFAULT_ANCHOR,
    element = $bindable<HTMLDivElement | null>(null),
    ariaLabel = "Insert reference",
    autofocus = false,
    embedded = false,
    hideBackOnSection = false,
    kicker,
    heading,
    headingId,
    headingTag = "strong",
    closeLabel = "Close",
    backLabel,
    acceptOnTab = true,
    suppressKey = null,
    onclearSuppressKey,
    sectionSearchPlaceholder = "Press / to filter sections or properties…",
    sectionSearchLabel = "Filter sections and properties",
    sectionListLabel = "Sections and properties",
    sectionGroupLabel,
    emptySectionMessage = "No matching references",
    tableSearchPlaceholder = "Press / to filter rows or columns…",
    tableSearchLabel = "Filter table cells",
    emptyTableMessage = "No matching cells",
    sectionPrefixGroups = [],
    sectionSuffixGroups = [],
    onquery,
    oncategory,
    onImmediateSearch,
    onsectionquery,
    onsectiontype,
    ontablequery,
    onactive,
    onactiveCell,
    onchooseDocument,
    onselectItem,
    onselectPrefixItem,
    onback,
    onclose,
    onselectRow,
    onselectColumn,
    onselectRowHeader,
    onselectWholeTable,
    onkeydown,
  }: Props = $props();

  const componentId = $props.id();
  const documentListboxId = `${componentId}-doc-listbox`;
  const sectionListboxId = `${componentId}-section-listbox`;

  let documentList = $state<HTMLDivElement | null>(null);
  let rowList = $state<HTMLDivElement | null>(null);
  let gridContainer = $state<HTMLDivElement | null>(null);
  let searchElement = $state<HTMLInputElement | null>(null);
  let sectionSearchElement = $state<HTMLInputElement | null>(null);
  let tableSearchElement = $state<HTMLInputElement | null>(null);
  let position = $state<{ x: number; y: number } | null>(null);
  let positioned = $derived(embedded || position !== null);
  let statusAnnouncement = $state("");
  let announcementTimer: ReturnType<typeof setTimeout> | null = null;
  let lastAnnouncement = "";

  let trimmedQuery = $derived(query.trim());
  let trimmedSectionQuery = $derived(sectionQuery.trim());
  let trimmedTableQuery = $derived(tableQuery.trim());

  let effectiveGroups = $derived.by((): readonly ReferenceSearchGroup[] => {
    if (searchGroups !== undefined) return searchGroups;
    if (documents.length === 0) return [];
    return [
      {
        key: "pages",
        label: "Pages",
        items: documents.map((doc) => ({
          id: `page:${doc.id}`,
          kind: "page" as const,
          category: "pages" as const,
          doc,
          title: doc.title,
          score: 0,
          section: null,
          property: null,
        })),
      },
    ];
  });

  let effectiveItems = $derived.by((): readonly ReferenceSearchItem[] => {
    if (searchItems !== undefined) return searchItems;
    return effectiveGroups.flatMap((group) => group.items);
  });

  let itemIndexById = $derived.by(() => {
    const map = new Map<string, number>();
    for (let index = 0; index < effectiveItems.length; index += 1) {
      map.set(effectiveItems[index].id, index);
    }
    return map;
  });

  let visiblePrefixGroups = $derived(
    sectionPrefixGroups.filter((group) => group.items.length > 0),
  );
  let visibleSuffixGroups = $derived(
    sectionSuffixGroups.filter((group) => group.items.length > 0),
  );
  let flatPrefixItems = $derived(
    visiblePrefixGroups.flatMap((group) => group.items),
  );
  let flatSuffixItems = $derived(
    visibleSuffixGroups.flatMap((group) => group.items),
  );
  let prefixIndexById = $derived.by(() => {
    const map = new Map<string, number>();
    for (let index = 0; index < flatPrefixItems.length; index += 1) {
      map.set(flatPrefixItems[index].id, index);
    }
    return map;
  });
  let suffixIndexById = $derived.by(() => {
    const map = new Map<string, number>();
    const offset = flatPrefixItems.length + rows.length;
    for (let index = 0; index < flatSuffixItems.length; index += 1) {
      map.set(flatSuffixItems[index].id, offset + index);
    }
    return map;
  });
  let totalSectionOptions = $derived(
    flatPrefixItems.length + rows.length + flatSuffixItems.length,
  );

  let activeDocumentOptionId = $derived(
    stage === "document" && effectiveItems[activeIndex]
      ? `${componentId}-opt-${activeIndex}`
      : undefined,
  );
  let activeSectionOptionId = $derived(
    stage === "section" &&
      activeIndex >= 0 &&
      activeIndex < totalSectionOptions
      ? `${componentId}-row-${activeIndex}`
      : undefined,
  );

  let sectionTypes = $derived(availableTypes ?? referencePickerRowTypes(rows));
  let filteredTable = $derived(
    activeTable ? filterReferenceTable(activeTable, tableQuery) : null,
  );
  let canSelectColumns = $derived(
    Boolean(
      onselectColumn &&
        filteredTable?.columns.some((column) => column.selectable),
    ),
  );
  let canSelectRows = $derived(
    Boolean(
      onselectRowHeader &&
        filteredTable?.rows.some((row) => row.selectable),
    ),
  );
  let hasTableGrid = $derived(
    Boolean(
      filteredTable &&
        filteredTable.columns.length > 0 &&
        (filteredTable.rows.length > 0 ||
          canSelectColumns ||
          Boolean(onselectWholeTable && activeTable?.wholeTableSelectable)),
    ),
  );
  let clampedCell = $derived(
    filteredTable
      ? clampTableCellPosition(filteredTable, activeCell, {
          allowColumnHeaders: canSelectColumns,
          allowRowHeaders: canSelectRows,
        })
      : { row: 0, col: 0 },
  );
  let visibleRowKeys = $derived(
    new Set(
      rows.map(
        (row) =>
          row.key ??
          (row.tableId
            ? `table:${row.tableId}`
            : (row.property ?? row.section ?? "document")),
      ),
    ),
  );

  let showSectionSearch = $derived(onsectionquery !== undefined);
  let showTableFilter = $derived(
    Boolean(activeTable && ontablequery !== undefined),
  );
  let focusedCellPreview = $derived.by(() => {
    if (!filteredTable || filteredTable.columns.length === 0) return null;
    if (clampedCell.row === -1 && canSelectColumns) {
      const column = filteredTable.columns[clampedCell.col];
      if (!column) return null;
      const valueCount = filteredTable.rows.length;
      const countText =
        valueCount === 1 ? "1 value" : `${valueCount} values`;
      const detail =
        column.disabled && column.disabledReason
          ? column.disabledReason
          : column.type
            ? `${column.type} · ${countText}`
            : countText;
      return {
        coords: `Column · ${column.name}`,
        value: detail,
        empty: Boolean(column.disabled),
      };
    }
    if (filteredTable.rows.length === 0) return null;
    if (clampedCell.col === -1 && canSelectRows) {
      const row = filteredTable.rows[clampedCell.row];
      if (!row) return null;
      const fallbackSummary = row.cells
        .map((entry) => entry.value.trim())
        .filter(Boolean)
        .slice(0, 3)
        .join(" · ");
      const value =
        row.disabled && row.disabledReason
          ? row.disabledReason
          : row.label || fallbackSummary;
      return {
        coords: `Row ${row.index}`,
        value: value || "Empty row",
        empty: !value || Boolean(row.disabled),
      };
    }
    const row = filteredTable.rows[clampedCell.row];
    const column = filteredTable.columns[clampedCell.col];
    if (!row || !column) return null;
    const cell = row.cells.find((entry) => entry.columnId === column.id) ?? null;
    if (!cell) {
      return {
        coords: `Row ${row.index} · ${column.name}`,
        value: "Empty cell",
        empty: true,
      };
    }
    const text =
      cell.disabled && cell.disabledReason
        ? cell.value
          ? `${cell.value} (${cell.disabledReason})`
          : cell.disabledReason
        : cell.value;
    return {
      coords: `Row ${row.index} · ${column.name}`,
      value: text || "Empty cell",
      empty: text === "" || Boolean(cell.disabled),
    };
  });

  let lastPointer: { x: number; y: number } | null = null;
  let pointerMoved = false;
  let pickerHadFocus = false;
  let previousStage: "document" | "section" | "table" | null = null;
  let previousLoading = false;
  let justFocusedBySlash = false;
  let slashFocusBaseline = "";
  let slashResetTimer: ReturnType<typeof setTimeout> | null = null;

  function clearSlashFocusGuard(): void {
    justFocusedBySlash = false;
    if (slashResetTimer !== null) {
      clearTimeout(slashResetTimer);
      slashResetTimer = null;
    }
  }

  function handleSearchBeforeInput(event: InputEvent): void {
    if (justFocusedBySlash && event.data === "/") {
      clearSlashFocusGuard();
      event.preventDefault();
      return;
    }
    if (
      suppressKey &&
      event.data &&
      event.data.toLowerCase() === suppressKey
    ) {
      event.preventDefault();
      onclearSuppressKey?.();
    }
  }

  function handleSearchKeydown(event: KeyboardEvent): void {
    if (!suppressKey) return;
    if (event.key.toLowerCase() === suppressKey && event.repeat) {
      event.preventDefault();
      return;
    }
    if (event.key.toLowerCase() !== suppressKey) {
      onclearSuppressKey?.();
    }
  }

  function handleSearchInput(
    event: Event & { currentTarget: HTMLInputElement },
    commit: ((value: string) => void) | undefined,
  ): void {
    if (justFocusedBySlash) {
      const value = event.currentTarget.value;
      clearSlashFocusGuard();
      if (value === `${slashFocusBaseline}/`) {
        event.currentTarget.value = slashFocusBaseline;
        return;
      }
    }
    if (
      suppressKey &&
      event.currentTarget.value.toLowerCase() === suppressKey
    ) {
      event.currentTarget.value = "";
      onclearSuppressKey?.();
      commit?.("");
      return;
    }
    commit?.(event.currentTarget.value);
  }

  function activeSearchInput(): HTMLInputElement | null {
    if (stage === "document") return searchElement;
    if (stage === "section") return sectionSearchElement;
    return tableSearchElement;
  }

  export function focusSearch(suppressSlash = true): boolean {
    const input = activeSearchInput();
    if (!input) return false;
    if (suppressSlash) {
      justFocusedBySlash = true;
      slashFocusBaseline = input.value;
      if (slashResetTimer !== null) clearTimeout(slashResetTimer);
      slashResetTimer = setTimeout(() => {
        slashResetTimer = null;
        justFocusedBySlash = false;
      }, 150);
    }
    input.focus({ preventScroll: true });
    const end = input.value.length;
    try {
      input.setSelectionRange(end, end);
    } catch {}
    return true;
  }

  export function isSearchFocused(): boolean {
    const active = document.activeElement;
    if (!(active instanceof HTMLInputElement)) return false;
    return (
      active === searchElement ||
      active === sectionSearchElement ||
      active === tableSearchElement
    );
  }

  function itemIcon(kind: ReferenceSearchItemKind): IconName {
    if (kind === "page") return "page";
    if (kind === "property") return "dict";
    if (kind === "table" || kind === "cell") return "table";
    if (kind === "checklist") return "checklist";
    if (kind === "task") return "refresh";
    if (kind === "view") return "block-view";
    return "text";
  }

  function prefixItemIcon(icon: ReferencePickerPrefixIcon | undefined): IconName {
    switch (icon) {
      case "plus":
        return "plus";
      case "bell":
        return "bell";
      case "plugin":
        return "plugin";
      case "trigger":
        return "bolt";
      case "clock":
        return "clock";
      case "set":
        return "pencil";
      case "append":
        return "plus";
      case "text":
        return "text";
      case "page":
        return "page";
      case "table":
        return "table";
      case "checklist":
        return "checklist";
      case "task":
        return "refresh";
      default:
        return "dict";
    }
  }

  function preservePickerFocus(): void {
    if (!element) return;
    const active = document.activeElement;
    if (
      active instanceof Node &&
      element.contains(active) &&
      active !== element
    ) {
      element.focus({ preventScroll: true });
    }
  }

  function resetPointerHover(): void {
    lastPointer = null;
    pointerMoved = false;
  }

  function trackPointerMove(event: PointerEvent): void {
    if (event.pointerType === "touch") return;
    if (lastPointer === null) {
      lastPointer = { x: event.clientX, y: event.clientY };
      return;
    }
    if (
      Math.abs(event.clientX - lastPointer.x) >= 2 ||
      Math.abs(event.clientY - lastPointer.y) >= 2
    ) {
      pointerMoved = true;
      lastPointer = { x: event.clientX, y: event.clientY };
    }
  }

  function handleOptionPointerMove(event: PointerEvent, index: number): void {
    if (event.pointerType === "touch") return;
    trackPointerMove(event);
    if (!pointerMoved) return;
    if (index !== activeIndex) onactive?.(index);
  }

  function handleCellPointerMove(
    event: PointerEvent,
    row: number,
    col: number,
  ): void {
    if (event.pointerType === "touch") return;
    trackPointerMove(event);
    if (!pointerMoved) return;
    if (row !== clampedCell.row || col !== clampedCell.col) {
      onactiveCell?.({ row, col });
    }
  }

  function isEditableEventTarget(event: KeyboardEvent): boolean {
    const targetNode = event.composedPath()[0];
    return (
      targetNode instanceof HTMLElement &&
      targetNode.matches(
        ':read-write, select, input[type="range"], [role="slider"]',
      )
    );
  }

  const loadingRows = [0, 1, 2];

  $effect(() => {
    return () => {
      clearSlashFocusGuard();
    };
  });

  $effect(() => {
    const currentStage = stage;
    const q = trimmedQuery;
    const busy = searching;
    const count = effectiveItems.length;
    if (announcementTimer !== null) {
      clearTimeout(announcementTimer);
      announcementTimer = null;
    }
    if (currentStage !== "document" || q === "" || busy) {
      if (q === "") lastAnnouncement = "";
      return;
    }
    const nextText =
      count === 0
        ? "No matching results."
        : `${count} ${count === 1 ? "result" : "results"} available.`;
    if (nextText === lastAnnouncement) return;
    announcementTimer = setTimeout(() => {
      announcementTimer = null;
      lastAnnouncement = nextText;
      statusAnnouncement = nextText;
    }, 280);
    return () => {
      if (announcementTimer !== null) {
        clearTimeout(announcementTimer);
        announcementTimer = null;
      }
    };
  });

  $effect(() => {
    if (embedded) return;
    void stage;
    void target;
    void documents;
    void effectiveGroups;
    void availableCategories;
    void searching;
    void searchError;
    void networkOnline;
    void rows;
    void sectionQuery;
    void sectionType;
    void activeTable;
    void filteredTable;
    void tableQuery;
    void loading;
    void error;
    void anchor;
    void element;
    void tick().then(() => {
      const picker = element;
      if (!picker) return;
      const margin = 10;
      const width = picker.offsetWidth || 380;
      const height = picker.offsetHeight || 280;
      let x = anchor.left;
      if (x + width > window.innerWidth - margin) x = anchor.right - width;
      x = Math.max(margin, Math.min(x, window.innerWidth - width - margin));
      let y = anchor.bottom + 8;
      if (y + height > window.innerHeight - margin) {
        y = anchor.top - height - 8;
      }
      if (y < margin) {
        y = Math.max(
          margin,
          Math.min(anchor.bottom + 8, window.innerHeight - height - margin),
        );
      }
      position = { x, y };
    });
  });

  $effect(() => {
    const nextStage = stage;
    const nextLoading = loading;
    const stageChanged = previousStage !== null && nextStage !== previousStage;
    const finishedLoading = previousLoading && !nextLoading;
    previousStage = nextStage;
    previousLoading = nextLoading;
    if (!positioned) return;
    if (
      !autofocus &&
      !(stageChanged && pickerHadFocus) &&
      !(finishedLoading && pickerHadFocus)
    ) {
      return;
    }
    void tick().then(() => {
      if (nextStage === "document") {
        searchElement?.focus();
      } else if (nextStage === "table") {
        const activeButton = gridContainer?.querySelector<HTMLButtonElement>(
          "button.reference-picker-grid-btn.active",
        );
        const wholeButton = element?.querySelector<HTMLButtonElement>(
          "button.reference-picker-whole-table",
        );
        if (activeButton) activeButton.focus({ preventScroll: true });
        else if (wholeButton) wholeButton.focus({ preventScroll: true });
        else if (tableSearchElement) tableSearchElement.focus();
        else element?.focus();
      } else if (!nextLoading && sectionSearchElement) {
        sectionSearchElement.focus();
      } else {
        element?.focus();
      }
    });
  });

  $effect(() => {
    if (embedded) return;
    void stage;
    void target;
    void documents;
    void effectiveItems;
    void rows;
    void sectionQuery;
    void sectionType;
    void activeTable;
    void tableQuery;
    void loading;
    resetPointerHover();
  });

  $effect(() => {
    void activeIndex;
    void stage;
    void effectiveItems;
    void rows;
    if (stage === "table") return;
    void tick().then(() => {
      const list = stage === "document" ? documentList : rowList;
      const active = list?.querySelector<HTMLElement>(".active");
      active?.scrollIntoView?.({ block: "nearest" });
    });
  });

  $effect(() => {
    if (stage !== "table") return;
    void clampedCell.row;
    void clampedCell.col;
    void filteredTable;
    void tick().then(() => {
      const activeButton = gridContainer?.querySelector<HTMLButtonElement>(
        "button.reference-picker-grid-btn.active",
      );
      if (!activeButton) return;
      activeButton.scrollIntoView?.({ block: "nearest", inline: "nearest" });
      const focused = document.activeElement;
      if (
        focused instanceof HTMLButtonElement &&
        focused.classList.contains("reference-picker-grid-btn") &&
        focused !== activeButton &&
        gridContainer?.contains(focused)
      ) {
        activeButton.focus({ preventScroll: true });
      }
    });
  });
  const supportsPopover =
    typeof HTMLElement !== "undefined" &&
    typeof HTMLElement.prototype.showPopover === "function";

  function portal(node: HTMLElement): { destroy: () => void } {
    if (embedded) return { destroy() {} };
    document.body.appendChild(node);
    if (supportsPopover) {
      try {
        node.showPopover();
      } catch {}
    }
    const overlayToken = pushOverlayHistory(() => {
      if (onclose) onclose();
      else onback();
    });
    return {
      destroy() {
        popOverlayHistory(overlayToken);
        if (supportsPopover) {
          try {
            node.hidePopover();
          } catch {}
        }
        node.remove();
      },
    };
  }
</script>

<div
  class="reference-picker"
  class:embedded
  class:editing
  class:table-stage={stage === "table"}
  popover={supportsPopover && !embedded ? "manual" : undefined}
  bind:this={element}
  use:portal
  style={embedded
    ? undefined
    : `left: ${position?.x ?? 0}px; top: ${position?.y ?? 0}px; visibility: ${position ? "visible" : "hidden"}`}
  role={embedded ? undefined : "dialog"}
  tabindex="-1"
  aria-label={embedded ? undefined : ariaLabel}
  onmousedown={(event) => {
    if (!(event.target instanceof HTMLInputElement)) event.preventDefault();
  }}
  onfocusin={() => {
    pickerHadFocus = true;
  }}
  onfocusout={(event) => {
    const next = event.relatedTarget;
    if (next instanceof Node && element?.contains(next)) return;
    if (next !== null) pickerHadFocus = false;
  }}
  onpointermove={trackPointerMove}
  onkeyup={(event) => {
    if (event.key === "/" && justFocusedBySlash) {
      clearSlashFocusGuard();
    }
  }}
  onkeydown={(event) => {
    const imeComposing = event.isComposing || event.keyCode === 229;
    if (justFocusedBySlash && event.key !== "/") {
      clearSlashFocusGuard();
    }
    if (event.key === "Enter" && event.target instanceof HTMLInputElement) {
      event.preventDefault();
    }
    if (imeComposing) return;
    if (
      event.key === "/" &&
      !event.shiftKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey &&
      !isEditableEventTarget(event)
    ) {
      if (activeSearchInput()) {
        event.preventDefault();
        event.stopPropagation();
        focusSearch();
        return;
      }
    }
    if (event.key === "Enter" && event.target instanceof HTMLButtonElement) {
      return;
    }
    if (
      isEditableEventTarget(event) &&
      (event.key === "ArrowLeft" ||
        event.key === "ArrowRight" ||
        ((event.key === "Home" || event.key === "End") && !event.ctrlKey))
    ) {
      return;
    }
    const isPlainTab =
      acceptOnTab &&
      event.key === "Tab" &&
      !event.shiftKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey;
    const isAcceptKey = event.key === "Enter" || isPlainTab;
    const activeSearchItem = effectiveItems[activeIndex];
    const advancesFromDocument =
      stage === "document" &&
      isAcceptKey &&
      (activeSearchItem
        ? activeSearchItem.kind === "page" || activeSearchItem.kind === "table"
        : documents.length > 0);
    const sectionRowIndex = activeIndex - flatPrefixItems.length;
    const activeSectionRow =
      sectionRowIndex >= 0 && sectionRowIndex < rows.length
        ? rows[sectionRowIndex]
        : undefined;
    const transitionsFromSection =
      stage === "section" &&
      ((event.key === "Escape" &&
        sectionQuery.trim() === "" &&
        sectionType === null) ||
        ((isAcceptKey || event.key === "ArrowRight") &&
          Boolean(activeSectionRow?.tableId && !activeSectionRow.disabled)));
    const transitionsFromTable =
      stage === "table" && event.key === "Escape" && tableQuery.trim() === "";
    if (
      advancesFromDocument ||
      transitionsFromSection ||
      transitionsFromTable
    ) {
      preservePickerFocus();
    }
    if (onkeydown) {
      onkeydown(event);
    } else if (
      stage === "document" &&
      event.key === "Enter" &&
      effectiveItems.length === 0
    ) {
      onImmediateSearch?.();
    }
  }}
>
  <div class="reference-picker-header">
    <div class="reference-picker-heading">
      <span class="reference-picker-kicker">
        {#if kicker}
          {stage === "table" && target && kicker === target.title
            ? target.title
            : kicker}
        {:else if stage === "table" && target}
          {editing ? `Edit reference · ${target.title}` : target.title}
        {:else}
          {editing ? "Edit reference" : "Insert reference"}
        {/if}
      </span>
      {#if stage === "table" && activeTable}
        <div class="reference-picker-target-row">
          <svelte:element
            this={headingTag}
            id={headingId}
            class="reference-picker-target"
          >
            {activeTable.name}
          </svelte:element>
          <span class="reference-picker-table-dims">
            {tableDimensionsLabel(activeTable)}
          </span>
        </div>
      {:else}
        <svelte:element
          this={headingTag}
          id={headingId}
          class="reference-picker-target"
        >
          {heading ??
            (stage === "section" && target ? target.title : "Choose a target")}
        </svelte:element>
      {/if}
    </div>
    {#if (stage === "table" || (stage === "section" && !hideBackOnSection)) || onclose}
      <div class="reference-picker-header-actions">
        {#if stage === "table" || (stage === "section" && !hideBackOnSection)}
          <button
            type="button"
            class="reference-picker-back"
            title={backLabel ??
              (stage === "table"
                ? "Back to sections and properties"
                : "Back to documents")}
            onclick={() => {
              preservePickerFocus();
              onback();
            }}
          >
            <Icon name="arrow-left" />
            <span>Back</span>
          </button>
        {/if}
        {#if onclose}
          <button
            type="button"
            class="reference-picker-close"
            aria-label={closeLabel}
            onclick={() => onclose()}
          >
            <Icon name="close" size={14} />
          </button>
        {/if}
      </div>
    {/if}
  </div>
  {#if stage === "document"}
    <div class="reference-picker-search-wrap">
      <span class="reference-picker-search-leading" aria-hidden="true">
        {#if searching}
          <span class="reference-picker-spinner"></span>
        {:else}
          <Icon name="search" size={14} />
        {/if}
      </span>
      <input
        type="search"
        class="reference-picker-search"
        bind:this={searchElement}
        value={query}
        placeholder={networkOnline
          ? "Press / to search pages, properties, tables…"
          : "Press / to search saved offline pages…"}
        role="combobox"
        aria-autocomplete="list"
        aria-expanded="true"
        aria-controls={documentListboxId}
        aria-activedescendant={activeDocumentOptionId}
        aria-label="Search documents"
        aria-keyshortcuts="/"
        autocomplete="off"
        autocorrect="off"
        autocapitalize="none"
        spellcheck="false"
        onbeforeinput={handleSearchBeforeInput}
        oninput={(event) => handleSearchInput(event, onquery)}
      />
      {#if query !== ""}
        <button
          type="button"
          class="reference-picker-search-clear"
          aria-label="Clear search"
          onclick={() => {
            onquery?.("");
            searchElement?.focus();
          }}
        >
          <Icon name="close" size={12} />
        </button>
      {:else}
        <kbd class="reference-picker-search-kbd" aria-hidden="true">/</kbd>
      {/if}
    </div>
    {#if oncategory && availableCategories.length > 0}
      <div
        class="reference-picker-filters"
        role="group"
        aria-label="Filter reference results"
      >
        {#each availableCategories as entry (entry.id)}
          <button
            type="button"
            class="reference-picker-filter-chip"
            class:selected={category === entry.id}
            aria-pressed={category === entry.id}
            onclick={() => {
              oncategory(entry.id);
              if (pickerHadFocus) searchElement?.focus();
            }}
          >
            {entry.label}
          </button>
        {/each}
      </div>
    {/if}
    {#if !networkOnline && trimmedQuery !== ""}
      <div class="reference-picker-offline-banner">
        <Icon name="cloud-off" size={13} />
        <span>Offline · Searching saved pages on this device</span>
      </div>
    {/if}
    <p role="status" aria-live="polite" class="visually-hidden">
      {statusAnnouncement}
    </p>
    <div
      id={documentListboxId}
      class="reference-picker-list"
      role="listbox"
      aria-label="Search results"
      bind:this={documentList}
    >
      {#if searchError}
        <div class="reference-picker-error" role="alert">{searchError}</div>
      {/if}
      {#if effectiveItems.length === 0}
        <div class="reference-picker-empty">
          {#if searching}
            Searching workspace…
          {:else if trimmedQuery !== ""}
            {networkOnline
              ? `No results found for “${trimmedQuery}”.`
              : `No saved offline results found for “${trimmedQuery}”.`}
          {:else}
            No documents found
          {/if}
        </div>
      {:else}
        {#each effectiveGroups as group (group.key)}
          <div
            class="reference-picker-group"
            role="group"
            aria-label={group.label}
          >
            {#if effectiveGroups.length > 1 || group.key === "recent"}
              <div class="reference-picker-group-heading" aria-hidden="true">
                {group.label}
              </div>
            {/if}
            {#each group.items as item (item.id)}
              {@const index = itemIndexById.get(item.id) ?? 0}
              {@const isActive = index === activeIndex}
              <button
                id={`${componentId}-opt-${index}`}
                type="button"
                role="option"
                tabindex="-1"
                class="reference-picker-option"
                class:active={isActive}
                aria-selected={isActive}
                onfocus={() => onactive?.(index)}
                onpointermove={(event) => handleOptionPointerMove(event, index)}
                onclick={() => {
                  if (item.kind === "page" || item.kind === "table") {
                    preservePickerFocus();
                  }
                  if (onselectItem) onselectItem(item);
                  else onchooseDocument?.(item.doc);
                }}
              >
                <span class="reference-picker-option-icon" aria-hidden="true">
                  <Icon name={itemIcon(item.kind)} size={14} />
                </span>
                <span class="reference-picker-option-body">
                  <span class="reference-picker-option-top">
                    <span class="reference-picker-name reference-picker-option-title">
                      {#if trimmedQuery !== ""}
                        {#each highlightQuerySegments(item.title, trimmedQuery) as segment}
                          {#if segment.match}<mark>{segment.text}</mark>{:else}{segment.text}{/if}
                        {/each}
                      {:else}
                        {item.title}
                      {/if}
                    </span>
                    {#if editing && item.kind === "page" && currentDocId === item.doc.id}
                      <span class="reference-picker-current">current</span>
                    {:else if item.badge}
                      <span class="reference-picker-option-badge">{item.badge}</span>
                    {/if}
                  </span>
                  {#if item.subtitle}
                    <span class="reference-picker-option-subtitle">
                      {item.subtitle}
                    </span>
                  {/if}
                  {#if item.snippet}
                    <span class="reference-picker-option-snippet">
                      {#if trimmedQuery !== ""}
                        {#each highlightQuerySegments(item.snippet, trimmedQuery, item.highlightTerms) as segment}
                          {#if segment.match}<mark>{segment.text}</mark>{:else}{segment.text}{/if}
                        {/each}
                      {:else}
                        {item.snippet}
                      {/if}
                    </span>
                  {/if}
                </span>
              </button>
            {/each}
          </div>
        {/each}
      {/if}
    </div>
  {:else if stage === "table" && activeTable && filteredTable}
    {#if showTableFilter}
      <div class="reference-picker-search-wrap">
        <span class="reference-picker-search-leading" aria-hidden="true">
          <Icon name="search" size={14} />
        </span>
        <input
          type="search"
          class="reference-picker-search"
          bind:this={tableSearchElement}
          value={tableQuery}
          placeholder={tableSearchPlaceholder}
          aria-label={tableSearchLabel}
          aria-keyshortcuts="/"
          autocomplete="off"
          autocorrect="off"
          autocapitalize="none"
          spellcheck="false"
          onbeforeinput={handleSearchBeforeInput}
          oninput={(event) => handleSearchInput(event, ontablequery)}
        />
        {#if tableQuery !== ""}
          <button
            type="button"
            class="reference-picker-search-clear"
            aria-label="Clear table filter"
            onclick={() => {
              ontablequery?.("");
              tableSearchElement?.focus();
            }}
          >
            <Icon name="close" size={12} />
          </button>
        {:else}
          <kbd class="reference-picker-search-kbd" aria-hidden="true">/</kbd>
        {/if}
      </div>
    {/if}
    {#if onselectWholeTable && activeTable.wholeTableSelectable}
      <div class="reference-picker-table-whole-wrap">
        <button
          type="button"
          class="reference-picker-whole-table"
          class:current={Boolean(activeTable.wholeTableCurrent)}
          class:disabled={Boolean(activeTable.wholeTableDisabled)}
          aria-current={activeTable.wholeTableCurrent ? "true" : undefined}
          aria-disabled={activeTable.wholeTableDisabled ? "true" : undefined}
          title={activeTable.wholeTableDisabled
            ? activeTable.wholeTableDisabledReason
            : (activeTable.wholeTableLabel ?? `Select whole table (${activeTable.name})`)}
          onclick={() => {
            if (activeTable.wholeTableDisabled) return;
            onselectWholeTable(activeTable);
          }}
        >
          <span class="reference-picker-whole-table-lead">
            {#if activeTable.wholeTableCurrent}
              <span class="reference-picker-cell-check" aria-hidden="true">✓</span>
            {:else}
              <Icon name="table" size={13} />
            {/if}
            <span class="reference-picker-whole-table-label">
              {activeTable.wholeTableLabel ?? `Select whole table (${activeTable.name})`}
            </span>
          </span>
          {#if activeTable.wholeTableType}
            <span class="reference-picker-option-badge">
              {activeTable.wholeTableType}
            </span>
          {/if}
        </button>
      </div>
    {/if}
    {#if !hasTableGrid}
      <div class="reference-picker-empty">{emptyTableMessage}</div>
    {:else}
      <div
        class="reference-picker-grid-wrap"
        role="region"
        aria-label={activeTable.name}
        bind:this={gridContainer}
      >
        <table
          class="reference-picker-grid"
          role="grid"
          aria-label={activeTable.name}
        >
          <thead>
            <tr>
              <th scope="col" class="reference-picker-grid-corner">#</th>
              {#each filteredTable.columns as column, colIndex (column.id)}
                {@const isColSelectable = Boolean(
                  onselectColumn && column.selectable,
                )}
                {@const isColActive =
                  isColSelectable &&
                  clampedCell.row === -1 &&
                  clampedCell.col === colIndex}
                {@const isColDisabled = Boolean(column.disabled)}
                <th
                  scope="col"
                  class="reference-picker-grid-colhead"
                  class:selectable={isColSelectable}
                  class:axis-active={colIndex === clampedCell.col &&
                    clampedCell.row >= 0}
                  aria-selected={isColSelectable ? isColActive : undefined}
                >
                  {#if isColSelectable}
                    <button
                      type="button"
                      class="reference-picker-colhead-btn reference-picker-grid-btn"
                      class:active={isColActive}
                      class:current={Boolean(column.current)}
                      class:disabled={isColDisabled}
                      tabindex={isColActive ? 0 : -1}
                      aria-current={column.current ? "true" : undefined}
                      aria-disabled={isColDisabled ? "true" : undefined}
                      aria-label={`Select column ${column.name}${column.type ? ` (${column.type})` : ""}${isColDisabled && column.disabledReason ? `, ${column.disabledReason}` : ""}`}
                      title={isColDisabled && column.disabledReason
                        ? `${column.name}: ${column.disabledReason}`
                        : `Select column ${column.name}`}
                      data-col-id={column.id}
                      onfocus={() =>
                        onactiveCell?.({ row: -1, col: colIndex })}
                      onpointermove={(event) =>
                        handleCellPointerMove(event, -1, colIndex)}
                      onclick={() => {
                        if (isColDisabled) return;
                        onselectColumn?.(column, activeTable);
                      }}
                    >
                      {#if column.current}
                        <span
                          class="reference-picker-cell-check"
                          aria-hidden="true">✓</span
                        >
                      {/if}
                      <span class="reference-picker-colhead-text">
                        {#if trimmedTableQuery !== ""}
                          {#each highlightQuerySegments(column.name, trimmedTableQuery) as segment}
                            {#if segment.match}<mark>{segment.text}</mark>{:else}{segment.text}{/if}
                          {/each}
                        {:else}
                          {column.name}
                        {/if}
                      </span>
                      {#if column.type}
                        <span class="reference-picker-colhead-type">
                          {column.type}
                        </span>
                      {/if}
                    </button>
                  {:else if trimmedTableQuery !== ""}
                    {#each highlightQuerySegments(column.name, trimmedTableQuery) as segment}
                      {#if segment.match}<mark>{segment.text}</mark>{:else}{segment.text}{/if}
                    {/each}
                  {:else}
                    {column.name}
                  {/if}
                </th>
              {/each}
            </tr>
          </thead>
          <tbody>
            {#if filteredTable.rows.length === 0}
              <tr class="reference-picker-grid-empty-row">
                <td colspan={filteredTable.columns.length + 1}>No rows yet</td>
              </tr>
            {:else}
              {#each filteredTable.rows as row, rowIndex (row.id)}
                {@const isRowSelectable = Boolean(
                  onselectRowHeader && row.selectable,
                )}
                {@const isRowActive =
                  isRowSelectable &&
                  clampedCell.row === rowIndex &&
                  clampedCell.col === -1}
                {@const isRowDisabled = Boolean(row.disabled)}
                <tr>
                  <th
                    scope="row"
                    class="reference-picker-grid-rowhead"
                    class:selectable={isRowSelectable}
                    class:axis-active={rowIndex === clampedCell.row &&
                      clampedCell.col >= 0}
                    aria-selected={isRowSelectable ? isRowActive : undefined}
                  >
                    {#if isRowSelectable}
                      <button
                        type="button"
                        class="reference-picker-rowhead-btn reference-picker-grid-btn"
                        class:active={isRowActive}
                        class:current={Boolean(row.current)}
                        class:disabled={isRowDisabled}
                        tabindex={isRowActive ? 0 : -1}
                        aria-current={row.current ? "true" : undefined}
                        aria-disabled={isRowDisabled ? "true" : undefined}
                        aria-label={`Select row ${row.index}${row.label ? `: ${row.label}` : ""}${isRowDisabled && row.disabledReason ? `, ${row.disabledReason}` : ""}`}
                        title={isRowDisabled && row.disabledReason
                          ? `Row ${row.index}: ${row.disabledReason}`
                          : `Select row ${row.index}${row.label ? `: ${row.label}` : ""}`}
                        data-row-id={row.id}
                        onfocus={() =>
                          onactiveCell?.({ row: rowIndex, col: -1 })}
                        onpointermove={(event) =>
                          handleCellPointerMove(event, rowIndex, -1)}
                        onclick={() => {
                          if (isRowDisabled) return;
                          onselectRowHeader?.(row, activeTable);
                        }}
                      >
                        {#if row.current}
                          <span
                            class="reference-picker-cell-check"
                            aria-hidden="true">✓</span
                          >
                        {/if}
                        <span>{row.index}</span>
                      </button>
                    {:else}
                      {row.index}
                    {/if}
                  </th>
                  {#each filteredTable.columns as column, colIndex (column.id)}
                    {@const cell =
                      row.cells.find((entry) => entry.columnId === column.id) ??
                      null}
                    {@const cellKey = cell?.key ?? `${row.id}:${column.id}`}
                    {@const cellValue = cell?.value ?? ""}
                    {@const isActive =
                      rowIndex === clampedCell.row &&
                      colIndex === clampedCell.col}
                    {@const isCurrent =
                      fallbackSection !== null &&
                      cell !== null &&
                      cell.key === fallbackSection}
                    {@const isCellDisabled =
                      cell === null ||
                      Boolean(cell.disabled) ||
                      cell.selectable === false}
                    {@const cellDisabledReason = cell?.disabledReason}
                    <td
                      role="gridcell"
                      class="reference-picker-grid-td"
                      aria-selected={isActive}
                    >
                      <button
                        type="button"
                        class="reference-picker-cell reference-picker-grid-btn"
                        class:active={isActive}
                        class:current={isCurrent}
                        class:empty={cellValue === ""}
                        class:disabled={isCellDisabled}
                        class:col-active={clampedCell.row === -1 &&
                          clampedCell.col === colIndex}
                        class:row-active={clampedCell.col === -1 &&
                          clampedCell.row === rowIndex}
                        tabindex={isActive ? 0 : -1}
                        aria-current={isCurrent ? "true" : undefined}
                        aria-disabled={isCellDisabled ? "true" : undefined}
                        aria-label={`${column.name}, row ${row.index}: ${cellValue || "Empty"}${isCellDisabled && cellDisabledReason ? `, ${cellDisabledReason}` : ""}`}
                        title={isCellDisabled && cellDisabledReason
                          ? `${column.name} #${row.index}: ${cellDisabledReason}`
                          : `${column.name} #${row.index}${cellValue ? `: ${cellValue}` : " (empty)"}`}
                        data-cell-key={cellKey}
                        onfocus={() =>
                          onactiveCell?.({ row: rowIndex, col: colIndex })}
                        onpointermove={(event) =>
                          handleCellPointerMove(event, rowIndex, colIndex)}
                        onclick={() => {
                          if (isCellDisabled || !cell) return;
                          onselectRow({
                            type: "cell",
                            name: `${column.name} #${row.index}`,
                            value: cell.value,
                            section: cell.key,
                            property: null,
                            depth: 0,
                          });
                        }}
                      >
                        {#if isCurrent}
                          <span
                            class="reference-picker-cell-check"
                            aria-hidden="true">✓</span
                          >
                        {/if}
                        <span class="reference-picker-cell-text">
                          {#if cellValue && trimmedTableQuery !== ""}
                            {#each highlightQuerySegments(cellValue, trimmedTableQuery) as segment}
                              {#if segment.match}<mark>{segment.text}</mark>{:else}{segment.text}{/if}
                            {/each}
                          {:else}
                            {cellValue || "—"}
                          {/if}
                        </span>
                      </button>
                    </td>
                  {/each}
                </tr>
              {/each}
            {/if}
          </tbody>
        </table>
      </div>
      {#if focusedCellPreview}
        <div class="reference-picker-cell-preview">
          <span class="reference-picker-cell-coords">
            {focusedCellPreview.coords}
          </span>
          <span
            class="reference-picker-cell-value"
            class:empty={focusedCellPreview.empty}
          >
            {focusedCellPreview.value}
          </span>
        </div>
      {/if}
    {/if}
  {:else if target || embedded}
    {#if loading}
      <div
        class="reference-picker-loading"
        role="status"
        aria-label="Loading sections and properties"
      >
        {#each loadingRows as row (row)}
          <div
            class="reference-picker-row reference-picker-skeleton-row"
            aria-hidden="true"
          >
            <span class="skeleton"></span>
            <span class="skeleton"></span>
            <span class="skeleton"></span>
          </div>
        {/each}
      </div>
    {:else}
      {#if error}
        <div class="reference-picker-error" role="alert">{error}</div>
      {/if}
      {#if showSectionSearch}
        <div class="reference-picker-search-wrap">
          <span class="reference-picker-search-leading" aria-hidden="true">
            <Icon name="search" size={14} />
          </span>
          <input
            type="search"
            class="reference-picker-search"
            bind:this={sectionSearchElement}
            value={sectionQuery}
            placeholder={sectionSearchPlaceholder}
            role="combobox"
            aria-autocomplete="list"
            aria-expanded="true"
            aria-controls={sectionListboxId}
            aria-activedescendant={activeSectionOptionId}
            aria-label={sectionSearchLabel}
            aria-keyshortcuts="/"
            autocomplete="off"
            autocorrect="off"
            autocapitalize="none"
            spellcheck="false"
            onbeforeinput={handleSearchBeforeInput}
            onkeydown={handleSearchKeydown}
            oninput={(event) => handleSearchInput(event, onsectionquery)}
          />
          {#if sectionQuery !== ""}
            <button
              type="button"
              class="reference-picker-search-clear"
              aria-label="Clear section filter"
              onclick={() => {
                onsectionquery?.("");
                sectionSearchElement?.focus();
              }}
            >
              <Icon name="close" size={12} />
            </button>
          {:else}
            <kbd class="reference-picker-search-kbd" aria-hidden="true">/</kbd>
          {/if}
        </div>
      {/if}
      {#if onsectiontype && sectionTypes.length > 1}
        <div
          class="reference-picker-filters"
          role="group"
          aria-label="Filter by type"
        >
          <button
            type="button"
            class="reference-picker-filter-chip"
            class:selected={sectionType === null}
            aria-pressed={sectionType === null}
            onclick={() => onsectiontype?.(null)}
          >
            All
          </button>
          {#each sectionTypes as type (type)}
            <button
              type="button"
              class="reference-picker-filter-chip"
              class:selected={sectionType === type}
              aria-pressed={sectionType === type}
              onclick={() =>
                onsectiontype?.(sectionType === type ? null : type)}
            >
              {type}
            </button>
          {/each}
        </div>
      {/if}
      <div
        id={sectionListboxId}
        class="reference-picker-table"
        role="listbox"
        aria-label={sectionListLabel}
        bind:this={rowList}
      >
        {#if totalSectionOptions === 0}
          <div class="reference-picker-empty">{emptySectionMessage}</div>
        {:else}
          {#each visiblePrefixGroups as group (group.key)}
            {@render sectionOptionGroup(group, prefixIndexById)}
          {/each}
          {#if rows.length > 0}
            {#if sectionGroupLabel}
              <div
                class="reference-picker-group"
                role="group"
                aria-label={sectionGroupLabel}
              >
                <div class="reference-picker-group-heading" aria-hidden="true">
                  {sectionGroupLabel}
                </div>
                {@render sectionRowsTable()}
              </div>
            {:else}
              {@render sectionRowsTable()}
            {/if}
          {/if}
          {#each visibleSuffixGroups as group (group.key)}
            {@render sectionOptionGroup(group, suffixIndexById)}
          {/each}
        {/if}
      </div>
      {#if editing}
        <p class="reference-picker-hint">
          Pick a section or property to update this reference.
        </p>
      {/if}
    {/if}
  {/if}
  <footer class="reference-picker-footer" aria-hidden="true">
    <span class="reference-picker-footer-hint">
      {#if stage === "table"}
        <kbd>↑</kbd><kbd>↓</kbd><kbd>←</kbd><kbd>→</kbd> Navigate
      {:else}
        <kbd>↑</kbd><kbd>↓</kbd> Navigate
      {/if}
    </span>
    <span class="reference-picker-footer-hint">
      <kbd>↵</kbd>{#if acceptOnTab}<kbd>Tab</kbd>{/if} Select
    </span>
    <span class="reference-picker-footer-hint">
      <kbd>/</kbd> Search
    </span>
    <span class="reference-picker-footer-hint">
      <kbd>Esc</kbd>
      {stage === "document" || (stage === "section" && hideBackOnSection)
        ? "Close"
        : "Back"}
    </span>
  </footer>
</div>

{#snippet sectionOptionGroup(
  group: ReferencePickerPrefixGroup,
  indexMap: ReadonlyMap<string, number>,
)}
  <div class="reference-picker-group" role="group" aria-label={group.label}>
    <div class="reference-picker-group-heading" aria-hidden="true">
      {group.label}
    </div>
    {#each group.items as item (item.id)}
      {@const globalIndex = indexMap.get(item.id) ?? 0}
      {@const isActive = globalIndex === activeIndex}
      {@const isDisabled = Boolean(item.disabled)}
      <button
        id={`${componentId}-row-${globalIndex}`}
        type="button"
        role="option"
        tabindex="-1"
        class="reference-picker-option reference-picker-section-option"
        class:active={isActive}
        class:disabled={isDisabled}
        aria-selected={isActive}
        aria-disabled={isDisabled ? "true" : undefined}
        title={isDisabled && item.disabledReason
          ? item.disabledReason
          : item.titleAttr}
        onfocus={() => onactive?.(globalIndex)}
        onpointermove={(event) => handleOptionPointerMove(event, globalIndex)}
        onclick={() => {
          if (isDisabled) return;
          onselectPrefixItem?.(item);
        }}
      >
        <span
          class="reference-picker-option-icon"
          aria-hidden="true"
          style:color={item.accentColor}
          style:background={item.accentBg}
        >
          <Icon name={prefixItemIcon(item.icon)} size={14} />
        </span>
        <span class="reference-picker-option-body">
          <span class="reference-picker-option-top">
            <span class="reference-picker-name reference-picker-option-title">
              {#if trimmedSectionQuery !== ""}
                {#each highlightQuerySegments(item.title, trimmedSectionQuery) as segment}
                  {#if segment.match}<mark>{segment.text}</mark>{:else}{segment.text}{/if}
                {/each}
              {:else}
                {item.title}
              {/if}
            </span>
            {#if item.badge}
              <span
                class="reference-picker-option-badge"
                title={item.badgeTitle}
              >
                {item.badge}
              </span>
            {/if}
          </span>
          {#if item.disabledReason || item.subtitle}
            <span class="reference-picker-option-subtitle">
              {item.disabledReason ?? item.subtitle}
            </span>
          {/if}
        </span>
      </button>
    {/each}
  </div>
{/snippet}

{#snippet sectionRowsTable()}
  <div
    class="reference-picker-row reference-picker-table-head"
    role="presentation"
  >
    <span>Type</span>
    <span>Name</span>
    <span>Value</span>
  </div>
  {#each rows as row, index (row.key ?? (row.tableId ? `table:${row.tableId}` : (row.property ?? row.section ?? "document")))}
    {@const globalIndex = flatPrefixItems.length + index}
    {@const isTable = Boolean(row.tableId)}
    {@const isActive = globalIndex === activeIndex}
    {@const isDisabled = Boolean(row.disabled)}
    {@const isCurrent = isTable
      ? row.tableId === currentTableId
      : row.section === fallbackSection && row.property === fallbackProperty}
    {@const showFullName = Boolean(
      row.depth > 0 &&
        row.fullName &&
        (!row.parentKey || !visibleRowKeys.has(row.parentKey)),
    )}
    {@const displayName = showFullName ? (row.fullName ?? row.name) : row.name}
    {@const displayDepth = showFullName ? 0 : row.depth}
    <button
      id={`${componentId}-row-${globalIndex}`}
      type="button"
      role="option"
      tabindex="-1"
      class="reference-picker-row"
      class:active={isActive}
      class:current={isCurrent}
      class:disabled={isDisabled}
      class:table-entry={isTable}
      aria-selected={isActive}
      aria-disabled={isDisabled ? "true" : undefined}
      onfocus={() => onactive?.(globalIndex)}
      onpointermove={(event) => handleOptionPointerMove(event, globalIndex)}
      onclick={() => {
        if (isDisabled) return;
        if (isTable) preservePickerFocus();
        onselectRow(row);
      }}
      title={isDisabled && row.disabledReason
        ? row.disabledReason
        : isTable
          ? `${displayName} (${row.value})`
          : (row.fullName ?? row.property ?? row.section ?? undefined)}
    >
      <span class="reference-picker-kind">
        {#if isCurrent}✓
        {:else}{row.type}{/if}
      </span>
      {#if displayName !== ""}
        <span
          class="reference-picker-name"
          style={`padding-left: ${displayDepth * 12}px`}
        >
          {#if trimmedSectionQuery !== ""}
            {#each highlightQuerySegments(displayName, trimmedSectionQuery) as segment}
              {#if segment.match}<mark>{segment.text}</mark>{:else}{segment.text}{/if}
            {/each}
          {:else}
            {displayName}
          {/if}
          {#if row.missing}
            <span class="reference-picker-missing">missing</span>
          {/if}
        </span>
      {/if}
      <span
        class="reference-picker-option-value"
        class:reference-picker-value-wide={row.name === ""}
        class:reference-picker-table-drill={isTable}
      >
        {#if isTable}
          <span>{row.value}</span>
          <Icon name="chevron-right" size={12} />
        {:else if row.value.trim() && trimmedSectionQuery !== ""}
          {#each highlightQuerySegments(row.value.trim(), trimmedSectionQuery) as segment}
            {#if segment.match}<mark>{segment.text}</mark>{:else}{segment.text}{/if}
          {/each}
        {:else}
          {row.value.trim() || "—"}
        {/if}
      </span>
    </button>
  {/each}
{/snippet}
