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
    type ReferencePickerRow,
    type ReferenceTableCellPosition,
    type ReferenceTableOption,
  } from "@/lib/models/page/referencePicker";
  import type {
    ReferenceSearchCategory,
    ReferenceSearchCategoryOption,
    ReferenceSearchGroup,
    ReferenceSearchItem,
    ReferenceSearchItemKind,
  } from "@/lib/models/page/referenceSearch";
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
    anchor: Anchor;
    element?: HTMLDivElement | null;
    ariaLabel?: string;
    autofocus?: boolean;
    onquery?: (value: string) => void;
    oncategory?: (category: ReferenceSearchCategory) => void;
    onImmediateSearch?: () => void;
    onsectionquery?: (value: string) => void;
    onsectiontype?: (type: string | null) => void;
    ontablequery?: (value: string) => void;
    onactive?: (index: number) => void;
    onactiveCell?: (position: ReferenceTableCellPosition) => void;
    onchooseDocument: (option: ReferenceDocumentOption) => void;
    onselectItem?: (item: ReferenceSearchItem) => void;
    onback: () => void;
    onselectRow: (row: ReferencePickerRow) => void;
    onkeydown?: (event: KeyboardEvent) => void;
  }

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
    anchor,
    element = $bindable<HTMLDivElement | null>(null),
    ariaLabel = "Insert reference",
    autofocus = false,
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
    onback,
    onselectRow,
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
  let positioned = $derived(position !== null);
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

  let activeDocumentOptionId = $derived(
    stage === "document" && effectiveItems[activeIndex]
      ? `${componentId}-opt-${activeIndex}`
      : undefined,
  );
  let activeSectionOptionId = $derived(
    stage === "section" && rows[activeIndex]
      ? `${componentId}-row-${activeIndex}`
      : undefined,
  );

  let sectionTypes = $derived(availableTypes ?? referencePickerRowTypes(rows));
  let filteredTable = $derived(
    activeTable ? filterReferenceTable(activeTable, tableQuery) : null,
  );
  let clampedCell = $derived(
    filteredTable
      ? clampTableCellPosition(filteredTable, activeCell)
      : { row: 0, col: 0 },
  );
  let showSectionSearch = $derived(onsectionquery !== undefined);
  let showTableFilter = $derived(
    Boolean(activeTable && ontablequery !== undefined),
  );
  let focusedCellPreview = $derived.by(() => {
    if (!filteredTable || filteredTable.rows.length === 0) return null;
    const row = filteredTable.rows[clampedCell.row];
    const column = filteredTable.columns[clampedCell.col];
    const cell = row?.cells[clampedCell.col];
    if (!row || !column || !cell) return null;
    return {
      rowIndex: row.index,
      columnName: column.name,
      value: cell.value,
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
    commit?.(event.currentTarget.value);
  }

  function activeSearchInput(): HTMLInputElement | null {
    if (stage === "document") return searchElement;
    if (stage === "section") return sectionSearchElement;
    return tableSearchElement;
  }

  export function focusSearch(): boolean {
    const input = activeSearchInput();
    if (!input) return false;
    justFocusedBySlash = true;
    slashFocusBaseline = input.value;
    if (slashResetTimer !== null) clearTimeout(slashResetTimer);
    slashResetTimer = setTimeout(() => {
      slashResetTimer = null;
      justFocusedBySlash = false;
    }, 150);
    input.focus();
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
          "button.reference-picker-cell.active",
        );
        if (activeButton) activeButton.focus({ preventScroll: true });
        else element?.focus();
      } else if (!nextLoading && sectionSearchElement) {
        sectionSearchElement.focus();
      } else {
        element?.focus();
      }
    });
  });

  $effect(() => {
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
        "button.reference-picker-cell.active",
      );
      if (!activeButton) return;
      activeButton.scrollIntoView?.({ block: "nearest", inline: "nearest" });
      const focused = document.activeElement;
      if (
        focused instanceof HTMLButtonElement &&
        focused.classList.contains("reference-picker-cell") &&
        focused !== activeButton &&
        gridContainer?.contains(focused)
      ) {
        activeButton.focus({ preventScroll: true });
      }
    });
  });
</script>

<div
  class="reference-picker"
  class:editing
  class:table-stage={stage === "table"}
  bind:this={element}
  style={`left: ${position?.x ?? 0}px; top: ${position?.y ?? 0}px; visibility: ${position ? "visible" : "hidden"}`}
  role="dialog"
  tabindex="-1"
  aria-label={ariaLabel}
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
    const transitionsFromSection =
      stage === "section" &&
      ((event.key === "Escape" &&
        sectionQuery.trim() === "" &&
        sectionType === null) ||
        ((isAcceptKey || event.key === "ArrowRight") &&
          Boolean(rows[activeIndex]?.tableId)));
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
        {#if stage === "table" && target}
          {editing ? `Edit reference · ${target.title}` : target.title}
        {:else}
          {editing ? "Edit reference" : "Insert reference"}
        {/if}
      </span>
      {#if stage === "table" && activeTable}
        <div class="reference-picker-target-row">
          <strong class="reference-picker-target">{activeTable.name}</strong>
          <span class="reference-picker-table-dims">
            {tableDimensionsLabel(activeTable)}
          </span>
        </div>
      {:else}
        <strong class="reference-picker-target">
          {stage === "section" && target ? target.title : "Choose a target"}
        </strong>
      {/if}
    </div>
    {#if stage === "section" || stage === "table"}
      <button
        type="button"
        class="reference-picker-back"
        title={stage === "table"
          ? "Back to sections and properties"
          : "Back to documents"}
        onclick={() => {
          preservePickerFocus();
          onback();
        }}
      >
        <Icon name="arrow-left" />
        <span>Back</span>
      </button>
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
                  else onchooseDocument(item.doc);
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
          placeholder="Press / to filter rows or columns…"
          aria-label="Filter table cells"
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
    {#if filteredTable.rows.length === 0 || filteredTable.columns.length === 0}
      <div class="reference-picker-empty">No matching cells</div>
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
                <th
                  scope="col"
                  class="reference-picker-grid-colhead"
                  class:axis-active={colIndex === clampedCell.col}
                >
                  {#if trimmedTableQuery !== ""}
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
            {#each filteredTable.rows as row, rowIndex (row.id)}
              <tr>
                <th
                  scope="row"
                  class="reference-picker-grid-rowhead"
                  class:axis-active={rowIndex === clampedCell.row}
                >
                  {row.index}
                </th>
                {#each row.cells as cell, colIndex (cell.key)}
                  {@const column = filteredTable.columns[colIndex]}
                  {@const isActive =
                    rowIndex === clampedCell.row &&
                    colIndex === clampedCell.col}
                  {@const isCurrent =
                    fallbackSection !== null && cell.key === fallbackSection}
                  <td
                    role="gridcell"
                    class="reference-picker-grid-td"
                    aria-selected={isActive}
                  >
                    <button
                      type="button"
                      class="reference-picker-cell"
                      class:active={isActive}
                      class:current={isCurrent}
                      class:empty={cell.value === ""}
                      tabindex={isActive ? 0 : -1}
                      aria-current={isCurrent ? "true" : undefined}
                      aria-label={`${column?.name ?? "Column"}, row ${row.index}: ${cell.value || "Empty"}`}
                      title={`${column?.name ?? "Column"} #${row.index}${cell.value ? `: ${cell.value}` : " (empty)"}`}
                      data-cell-key={cell.key}
                      onfocus={() =>
                        onactiveCell?.({ row: rowIndex, col: colIndex })}
                      onpointermove={(event) =>
                        handleCellPointerMove(event, rowIndex, colIndex)}
                      onclick={() =>
                        onselectRow({
                          type: "cell",
                          name: `${column?.name ?? "Column"} #${row.index}`,
                          value: cell.value,
                          section: cell.key,
                          property: null,
                          depth: 0,
                        })}
                    >
                      {#if isCurrent}
                        <span
                          class="reference-picker-cell-check"
                          aria-hidden="true">✓</span
                        >
                      {/if}
                      <span class="reference-picker-cell-text">
                        {#if cell.value && trimmedTableQuery !== ""}
                          {#each highlightQuerySegments(cell.value, trimmedTableQuery) as segment}
                            {#if segment.match}<mark>{segment.text}</mark>{:else}{segment.text}{/if}
                          {/each}
                        {:else}
                          {cell.value || "—"}
                        {/if}
                      </span>
                    </button>
                  </td>
                {/each}
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
      {#if focusedCellPreview}
        <div class="reference-picker-cell-preview">
          <span class="reference-picker-cell-coords">
            Row {focusedCellPreview.rowIndex} · {focusedCellPreview.columnName}
          </span>
          <span
            class="reference-picker-cell-value"
            class:empty={focusedCellPreview.value === ""}
          >
            {focusedCellPreview.value || "Empty cell"}
          </span>
        </div>
      {/if}
    {/if}
  {:else if target}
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
            placeholder="Press / to filter sections or properties…"
            role="combobox"
            aria-autocomplete="list"
            aria-expanded="true"
            aria-controls={sectionListboxId}
            aria-activedescendant={activeSectionOptionId}
            aria-label="Filter sections and properties"
            aria-keyshortcuts="/"
            autocomplete="off"
            autocorrect="off"
            autocapitalize="none"
            spellcheck="false"
            onbeforeinput={handleSearchBeforeInput}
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
        aria-label="Sections and properties"
        bind:this={rowList}
      >
        {#if rows.length === 0}
          <div class="reference-picker-empty">No matching references</div>
        {:else}
          <div
            class="reference-picker-row reference-picker-table-head"
            role="presentation"
          >
            <span>Type</span>
            <span>Name</span>
            <span>Value</span>
          </div>
          {#each rows as row, index (row.tableId ? `table:${row.tableId}` : (row.property ?? row.section ?? "document"))}
            {@const isTable = Boolean(row.tableId)}
            {@const isActive = index === activeIndex}
            {@const isCurrent = isTable
              ? row.tableId === currentTableId
              : row.section === fallbackSection &&
                row.property === fallbackProperty}
            <button
              id={`${componentId}-row-${index}`}
              type="button"
              role="option"
              tabindex="-1"
              class="reference-picker-row"
              class:active={isActive}
              class:current={isCurrent}
              class:table-entry={isTable}
              aria-selected={isActive}
              onfocus={() => onactive?.(index)}
              onpointermove={(event) => handleOptionPointerMove(event, index)}
              onclick={() => {
                if (isTable) preservePickerFocus();
                onselectRow(row);
              }}
              title={isTable
                ? `${row.name} (${row.value})`
                : (row.property ?? row.section ?? undefined)}
            >
              <span class="reference-picker-kind">
                {#if isCurrent}✓
                {:else}{row.type}{/if}
              </span>
              {#if row.name !== ""}
                <span
                  class="reference-picker-name"
                  style={`padding-left: ${row.depth * 12}px`}
                >
                  {#if trimmedSectionQuery !== ""}
                    {#each highlightQuerySegments(row.name, trimmedSectionQuery) as segment}
                      {#if segment.match}<mark>{segment.text}</mark>{:else}{segment.text}{/if}
                    {/each}
                  {:else}
                    {row.name}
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
      <kbd>↑</kbd><kbd>↓</kbd> Navigate
    </span>
    <span class="reference-picker-footer-hint">
      <kbd>↵</kbd><kbd>Tab</kbd> Select
    </span>
    <span class="reference-picker-footer-hint">
      <kbd>/</kbd> Search
    </span>
    <span class="reference-picker-footer-hint">
      <kbd>Esc</kbd> {stage === "document" ? "Close" : "Back"}
    </span>
  </footer>
</div>
