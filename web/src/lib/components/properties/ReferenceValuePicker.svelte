<script lang="ts">
  import { onDestroy } from "svelte";
  import ReferencePicker from "./ReferencePicker.svelte";
  import { getReferenceSearchProvider } from "./referenceSearchContext";
  import Icon from "@/lib/components/common/Icon.svelte";
  import {
    clampTableCellPosition,
    filterReferencePickerRows,
    filterReferenceTable,
    findReferenceTableCell,
    referencePickerRows,
    referencePickerRowTypes,
    referencePickerTables,
    stepTableCellNavigation,
    type ReferenceDocumentOption,
    type ReferencePickerRow,
    type ReferenceTableCellPosition,
    type ReferenceTableOption,
    type ReferenceTargetDetails,
    type ReferenceValue,
  } from "@/lib/models/page/referencePicker";
  import {
    buildReferenceSearchGroups,
    type ReferenceSearchCategory,
    type ReferenceSearchItem,
    type ReferenceSearchProvider,
    type RemoteReferenceDocumentHit,
  } from "@/lib/models/page/referenceSearch";
  import { propertyLabel } from "@/lib/models/page/properties";
  import { parseTableCellReferenceSection } from "@/lib/models/page/references";

  const SEARCH_DEBOUNCE_MS = 120;

  interface Props {
    value: unknown;
    documents: ReferenceDocumentOption[];
    loadReferenceTarget?: (id: string) => Promise<ReferenceTargetDetails>;
    referenceSearchProvider?: ReferenceSearchProvider | null;
    readOnly?: boolean;

    clearable?: boolean;
    ariaLabel?: string;
    onchange: (value: ReferenceValue | null) => void;
  }

  let {
    value,
    documents,
    loadReferenceTarget,
    referenceSearchProvider,
    readOnly = false,
    clearable = true,
    ariaLabel = "Reference",
    onchange,
  }: Props = $props();

  const contextReferenceSearchProvider = getReferenceSearchProvider();
  const effectiveSearchProvider = $derived(
    referenceSearchProvider !== undefined
      ? referenceSearchProvider
      : contextReferenceSearchProvider,
  );

  let trigger = $state<HTMLButtonElement | null>(null);
  let root = $state<HTMLDivElement | null>(null);
  let pickerElement = $state<HTMLDivElement | null>(null);
  let pickerComponent = $state<{
    focusSearch: () => boolean;
    isSearchFocused: () => boolean;
  } | null>(null);
  let open = $state(false);
  let stage = $state<"document" | "section" | "table">("document");
  let query = $state("");
  let category = $state<ReferenceSearchCategory>("all");
  let searching = $state(false);
  let searchError = $state("");
  let remoteHits = $state<RemoteReferenceDocumentHit[]>([]);
  let cachedDetails = $state<ReadonlyMap<string, ReferenceTargetDetails>>(
    new Map(),
  );
  let sectionQuery = $state("");
  let sectionType = $state<string | null>(null);
  let target = $state<ReferenceDocumentOption | null>(null);
  let details = $state<ReferenceTargetDetails | null>(null);
  let loading = $state(false);
  let loadError = $state("");
  let activeIndex = $state(0);
  let rowIndex = $state(0);
  let tableId = $state<string | null>(null);
  let activeCell = $state<ReferenceTableCellPosition>({ row: 0, col: 0 });
  let tableQuery = $state("");
  let anchor = $state<{
    left: number;
    right: number;
    top: number;
    bottom: number;
  } | null>(null);
  let fallbackSection = $state<string | null>(null);
  let fallbackProperty = $state<string | null>(null);
  let loadToken = 0;
  let searchSeq = 0;
  let searchTimer: ReturnType<typeof setTimeout> | null = null;
  let searchAbort: AbortController | null = null;

  let reference = $derived(referenceOf(value));

  function referenceOf(input: unknown): ReferenceValue | null {
    if (!input || typeof input !== "object" || Array.isArray(input))
      return null;
    const record = input as {
      $ref?: unknown;
      section?: unknown;
      property?: unknown;
    };
    if (typeof record.$ref !== "string" || record.$ref.trim() === "") {
      return null;
    }
    return {
      $ref: record.$ref,
      ...(typeof record.section === "string" && record.section !== ""
        ? { section: record.section }
        : {}),
      ...(typeof record.property === "string" && record.property !== ""
        ? { property: record.property }
        : {}),
    };
  }

  function documentTitle(id: string): string {
    return documents.find((entry) => entry.id === id)?.title ?? id;
  }

  function referenceLabel(): string {
    const current = reference;
    if (!current) return "Choose a page…";
    const title = documentTitle(current.$ref);
    if (current.property) {
      return `${title} · ${propertyLabel(current.property)}`;
    }
    if (current.section) {
      if (parseTableCellReferenceSection(current.section)) {
        return `${title} · Table cell`;
      }
      return `${title} · Section ${current.section.slice(0, 8)}`;
    }
    return title;
  }
  function mergeDetailsMap(
    base: ReadonlyMap<string, ReferenceTargetDetails>,
    incoming: ReadonlyMap<string, ReferenceTargetDetails>,
  ): Map<string, ReferenceTargetDetails> {
    const next = new Map(base);
    for (const [id, entry] of incoming) {
      next.set(id, entry);
    }
    return next;
  }

  function cancelSearch(): void {
    searchSeq += 1;
    if (searchTimer !== null) {
      clearTimeout(searchTimer);
      searchTimer = null;
    }
    searchAbort?.abort();
    searchAbort = null;
    searching = false;
    searchError = "";
  }

  function refreshCachedDetails(): void {
    const provider = effectiveSearchProvider;
    if (!provider) {
      cachedDetails = new Map();
      return;
    }
    cachedDetails = provider.getCachedDetails(documents.map((doc) => doc.id));
  }

  async function runGlobalSearch(trimmed: string): Promise<void> {
    const provider = effectiveSearchProvider;
    if (!provider) {
      searching = false;
      return;
    }
    const seq = ++searchSeq;
    searchAbort?.abort();
    const controller = new AbortController();
    searchAbort = controller;
    searching = true;
    searchError = "";
    try {
      const result = await provider.searchGlobalReferences(trimmed, {
        signal: controller.signal,
        limit: 20,
        onProgress(partial) {
          if (seq !== searchSeq || controller.signal.aborted) return;
          remoteHits = partial.remoteHits;
          cachedDetails = mergeDetailsMap(
            cachedDetails,
            partial.detailsByDocId,
          );
          if (activeIndex >= searchResult.items.length) activeIndex = 0;
        },
      });
      if (seq !== searchSeq || controller.signal.aborted) return;
      remoteHits = result.remoteHits;
      cachedDetails = mergeDetailsMap(cachedDetails, result.detailsByDocId);
      searching = false;
      if (activeIndex >= searchResult.items.length) activeIndex = 0;
    } catch (error) {
      if (seq !== searchSeq || controller.signal.aborted) return;
      remoteHits = [];
      searchError = error instanceof Error ? error.message : String(error);
      searching = false;
    }
  }

  function setSearchQuery(next: string, immediate = false): void {
    query = next;
    activeIndex = 0;
    cancelSearch();
    const trimmed = next.trim();
    if (trimmed === "") {
      remoteHits = [];
      searching = false;
      searchError = "";
      refreshCachedDetails();
      return;
    }
    if (!effectiveSearchProvider) {
      remoteHits = [];
      searching = false;
      searchError = "";
      return;
    }
    searching = true;
    searchError = "";
    if (immediate) {
      void runGlobalSearch(trimmed);
      return;
    }
    searchTimer = setTimeout(() => {
      searchTimer = null;
      void runGlobalSearch(trimmed);
    }, SEARCH_DEBOUNCE_MS);
  }

  function triggerImmediateSearch(): void {
    const trimmed = query.trim();
    if (trimmed === "") return;
    if (searchTimer !== null) {
      clearTimeout(searchTimer);
      searchTimer = null;
      void runGlobalSearch(trimmed);
    }
  }

  let searchResult = $derived(
    buildReferenceSearchGroups({
      query,
      category,
      documents,
      remoteHits,
      detailsByDocId: cachedDetails,
      recentDocIds: effectiveSearchProvider?.recentDocumentIds(),
      folderNameByDocId: effectiveSearchProvider?.folderNameByDocId(),
      allowViewBlocks: false,
      online: effectiveSearchProvider?.isOnline() ?? true,
    }),
  );

  function documentOptions(): ReferenceDocumentOption[] {
    return searchResult.items
      .filter((item) => item.kind === "page")
      .map((item) => item.doc);
  }

  onDestroy(() => {
    cancelSearch();
  });

  function tables(): ReferenceTableOption[] {
    return referencePickerTables(details);
  }

  function allRows(): ReferencePickerRow[] {
    return referencePickerRows(
      details,
      target,
      fallbackSection,
      fallbackProperty,
    );
  }

  function availableTypes(): string[] {
    return referencePickerRowTypes(allRows());
  }

  function rows(): ReferencePickerRow[] {
    return filterReferencePickerRows(
      allRows(),
      sectionQuery,
      tables(),
      sectionType,
    );
  }

  function activeTable(): ReferenceTableOption | null {
    if (!tableId) return null;
    return tables().find((table) => table.id === tableId) ?? null;
  }

  function currentTableId(): string | null {
    return (
      findReferenceTableCell(tables(), fallbackSection)?.table.id ?? null
    );
  }

  function openTable(id: string): void {
    const table = tables().find((entry) => entry.id === id);
    if (!table) return;
    const match = findReferenceTableCell([table], fallbackSection);
    tableId = table.id;
    tableQuery = "";
    activeCell = match
      ? { row: match.rowIndex, col: match.colIndex }
      : { row: 0, col: 0 };
    stage = "table";
  }

  function openPicker(): void {
    if (readOnly) return;
    const rect = trigger?.getBoundingClientRect();
    if (!rect) return;
    cancelSearch();
    const current = reference;
    stage = "document";
    query = "";
    category = "all";
    remoteHits = [];
    refreshCachedDetails();
    sectionQuery = "";
    sectionType = null;
    target = null;
    details = null;
    loading = false;
    loadError = "";
    activeIndex = 0;
    rowIndex = 0;
    tableId = null;
    activeCell = { row: 0, col: 0 };
    tableQuery = "";
    fallbackSection = current?.section ?? null;
    fallbackProperty = current?.property ?? null;
    loadToken += 1;
    anchor = {
      left: rect.left,
      right: rect.right,
      top: rect.top,
      bottom: rect.bottom,
    };
    open = true;
  }

  function closePicker(restoreTriggerFocus = true): void {
    cancelSearch();
    const active = document.activeElement;
    if (
      restoreTriggerFocus &&
      open &&
      active instanceof Node &&
      active !== trigger &&
      containsNode(active)
    ) {
      trigger?.focus();
    }
    open = false;
    stage = "document";
    query = "";
    category = "all";
    remoteHits = [];
    cachedDetails = new Map();
    sectionQuery = "";
    sectionType = null;
    target = null;
    details = null;
    loading = false;
    loadError = "";
    activeIndex = 0;
    rowIndex = 0;
    tableId = null;
    activeCell = { row: 0, col: 0 };
    tableQuery = "";
    anchor = null;
    loadToken += 1;
  }

  function backToDocuments(): void {
    if (stage === "table") {
      const previousTableId = tableId;
      stage = "section";
      tableId = null;
      activeCell = { row: 0, col: 0 };
      tableQuery = "";
      if (previousTableId) {
        const index = rows().findIndex(
          (entry) => entry.tableId === previousTableId,
        );
        if (index >= 0) rowIndex = index;
      }
      return;
    }
    const previousId = target?.id ?? null;
    stage = "document";
    sectionQuery = "";
    sectionType = null;
    tableId = null;
    activeCell = { row: 0, col: 0 };
    tableQuery = "";
    const items = searchResult.items;
    const index = previousId
      ? items.findIndex(
          (item) => item.kind === "page" && item.doc.id === previousId,
        )
      : -1;
    activeIndex = Math.max(index, 0);
  }

  async function chooseDocument(
    option: ReferenceDocumentOption,
    targetTableId: string | null = null,
  ): Promise<void> {
    const token = ++loadToken;
    stage = "section";
    target = option;
    rowIndex = 0;
    sectionQuery = "";
    sectionType = null;
    tableId = null;
    activeCell = { row: 0, col: 0 };
    tableQuery = "";
    loadError = "";
    const cached = cachedDetails.get(option.id) ?? null;
    if (
      targetTableId &&
      cached &&
      referencePickerTables(cached).some((table) => table.id === targetTableId)
    ) {
      details = cached;
      loading = false;
      openTable(targetTableId);
      return;
    }
    details = option.properties
      ? { properties: option.properties, sections: [] }
      : null;
    loading = loadReferenceTarget !== undefined;
    if (!loadReferenceTarget) return;
    try {
      const loaded = await loadReferenceTarget(option.id);
      if (token !== loadToken) return;
      details = loaded;
      if (targetTableId) {
        const targetTable = referencePickerTables(loaded).find(
          (table) => table.id === targetTableId,
        );
        if (targetTable) {
          const tableRowIndex = rows().findIndex(
            (entry) => entry.tableId === targetTable.id,
          );
          rowIndex = Math.max(tableRowIndex, 0);
          openTable(targetTable.id);
          return;
        }
      }
      if (option.id === reference?.$ref && fallbackSection) {
        const match = findReferenceTableCell(
          referencePickerTables(loaded),
          fallbackSection,
        );
        if (match) {
          const tableRowIndex = rows().findIndex(
            (entry) => entry.tableId === match.table.id,
          );
          rowIndex = Math.max(tableRowIndex, 0);
          tableId = match.table.id;
          activeCell = { row: match.rowIndex, col: match.colIndex };
          tableQuery = "";
          stage = "table";
        }
      }
    } catch (error) {
      if (token !== loadToken) return;
      loadError = error instanceof Error ? error.message : String(error);
    } finally {
      if (token === loadToken) loading = false;
    }
  }

  function chooseSearchItem(item: ReferenceSearchItem): void {
    if (item.kind === "page") {
      void chooseDocument(item.doc);
      return;
    }
    if (item.kind === "table" && item.tableId) {
      void chooseDocument(item.doc, item.tableId);
      return;
    }
    const next: ReferenceValue =
      item.property && item.property !== "title"
        ? { $ref: item.doc.id, property: item.property }
        : item.section
          ? { $ref: item.doc.id, section: item.section }
          : { $ref: item.doc.id };
    closePicker();
    onchange(next);
  }

  function chooseRow(row: {
    section: string | null;
    property: string | null;
    tableId?: string | null;
  }): void {
    if (row.tableId) {
      openTable(row.tableId);
      return;
    }
    if (!target) return;
    const next: ReferenceValue =
      row.property && row.property !== "title"
        ? { $ref: target.id, property: row.property }
        : row.section
          ? { $ref: target.id, section: row.section }
          : { $ref: target.id };
    closePicker();
    onchange(next);
  }

  function chooseActiveCell(): boolean {
    const rawTable = activeTable();
    if (!rawTable) return false;
    const filtered = filterReferenceTable(rawTable, tableQuery);
    if (filtered.rows.length === 0 || filtered.columns.length === 0) {
      return false;
    }
    const position = clampTableCellPosition(filtered, activeCell);
    const cell = filtered.rows[position.row]?.cells[position.col];
    if (!cell) return false;
    chooseRow({ section: cell.key, property: null });
    return true;
  }

  function dismissPickerForTab(): void {
    const active = document.activeElement;
    if (
      pickerElement &&
      active instanceof Node &&
      pickerElement.contains(active)
    ) {
      trigger?.focus();
    }
    if (pickerElement) {
      pickerElement.inert = true;
    }
    closePicker(false);
  }

  function handleKeydown(event: KeyboardEvent): void {
    if (!open) return;
    if (
      event.key === "/" &&
      !event.shiftKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey &&
      !(event.target instanceof HTMLInputElement) &&
      !(event.target instanceof HTMLTextAreaElement)
    ) {
      event.preventDefault();
      event.stopPropagation();
      if (pickerComponent?.focusSearch()) {
        return;
      }
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (stage === "table") {
        if (tableQuery.trim() !== "") {
          tableQuery = "";
          activeCell = { row: 0, col: 0 };
        } else {
          backToDocuments();
        }
      } else if (stage === "section") {
        if (sectionQuery.trim() !== "" || sectionType !== null) {
          sectionQuery = "";
          sectionType = null;
          rowIndex = 0;
        } else {
          backToDocuments();
        }
      } else {
        closePicker();
      }
      return;
    }
    if (
      event.key === "Tab" &&
      event.shiftKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey
    ) {
      dismissPickerForTab();
      return;
    }
    const isPlainTab =
      event.key === "Tab" &&
      !event.shiftKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey;
    if (stage === "table") {
      if (!event.altKey && !event.ctrlKey && !event.metaKey) {
        const rawTable = activeTable();
        if (rawTable) {
          const filtered = filterReferenceTable(rawTable, tableQuery);
          const next = stepTableCellNavigation(filtered, activeCell, event.key);
          if (next) {
            event.preventDefault();
            event.stopPropagation();
            activeCell = next;
            return;
          }
        }
      }
      if (event.key === "Enter" || isPlainTab) {
        if (!chooseActiveCell()) {
          if (isPlainTab) {
            dismissPickerForTab();
            return;
          }
          event.preventDefault();
          event.stopPropagation();
          return;
        }
        event.preventDefault();
        event.stopPropagation();
      }
      return;
    }
    if (
      stage === "section" &&
      event.key === "ArrowRight" &&
      !event.altKey &&
      !event.ctrlKey &&
      !event.metaKey
    ) {
      const row = rows()[rowIndex];
      if (row?.tableId) {
        event.preventDefault();
        event.stopPropagation();
        openTable(row.tableId);
        return;
      }
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      event.stopPropagation();
      const offset = event.key === "ArrowDown" ? 1 : -1;
      if (stage === "document") {
        const items = searchResult.items;
        if (items.length === 0) return;
        activeIndex = (activeIndex + offset + items.length) % items.length;
      } else {
        const items = rows();
        if (items.length === 0) return;
        rowIndex = (rowIndex + offset + items.length) % items.length;
      }
      return;
    }
    if (
      (event.key === "Home" || event.key === "End") &&
      event.ctrlKey &&
      !event.altKey &&
      !event.metaKey
    ) {
      if (stage === "document") {
        const items = searchResult.items;
        if (items.length === 0) return;
        event.preventDefault();
        event.stopPropagation();
        activeIndex = event.key === "Home" ? 0 : items.length - 1;
        return;
      }
      const items = rows();
      if (items.length === 0) return;
      event.preventDefault();
      event.stopPropagation();
      rowIndex = event.key === "Home" ? 0 : items.length - 1;
      return;
    }
    if (event.key === "Enter" || isPlainTab) {
      if (stage === "document") {
        const item = searchResult.items[activeIndex];
        if (!item) {
          if (isPlainTab) {
            dismissPickerForTab();
            return;
          }
          event.preventDefault();
          event.stopPropagation();
          triggerImmediateSearch();
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        chooseSearchItem(item);
      } else {
        if (loading) {
          event.preventDefault();
          event.stopPropagation();
          return;
        }
        const row = rows()[rowIndex];
        if (!row) {
          if (isPlainTab) {
            dismissPickerForTab();
            return;
          }
          event.preventDefault();
          event.stopPropagation();
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        chooseRow(row);
      }
    }
  }

  function containsNode(node: Node | null): boolean {
    if (!(node instanceof Node)) return false;
    return Boolean(root?.contains(node) || pickerElement?.contains(node));
  }

  function handleFocusOut(event: FocusEvent): void {
    if (!open) return;
    const next = event.relatedTarget;
    if (next instanceof Node && containsNode(next)) return;
    if (
      next === null &&
      event.target instanceof Element &&
      !event.target.isConnected
    ) {
      queueMicrotask(() => {
        if (containsNode(document.activeElement)) return;
        closePicker();
      });
      return;
    }
    closePicker();
  }

  $effect(() => {
    if (!open) return;
    const handlePointerDown = (event: PointerEvent) => {
      const node = event.target;
      if (!(node instanceof Node)) return;
      if (containsNode(node)) return;
      closePicker();
    };
    const handleDocumentFocusIn = (event: FocusEvent) => {
      const node = event.target;
      if (!(node instanceof Node)) return;
      if (containsNode(node)) return;
      closePicker();
    };
    document.addEventListener("pointerdown", handlePointerDown, true);
    document.addEventListener("focusin", handleDocumentFocusIn, true);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown, true);
      document.removeEventListener("focusin", handleDocumentFocusIn, true);
    };
  });
</script>

<div class="reference-value-picker" bind:this={root} onfocusout={handleFocusOut}>
  <button
    type="button"
    class="reference-value-trigger"
    bind:this={trigger}
    disabled={readOnly}
    aria-label={ariaLabel}
    aria-haspopup="dialog"
    aria-expanded={open}
    onclick={() => (open ? closePicker() : openPicker())}
  >
    <span class="reference-value-label" class:placeholder={reference === null}>
      {referenceLabel()}
    </span>
    <span class="reference-value-chevron" aria-hidden="true">▾</span>
  </button>
  {#if !readOnly && clearable && reference}
    <button
      type="button"
      class="reference-value-clear"
      title="Clear reference"
      aria-label="Clear reference"
      onclick={() => {
        closePicker();
        trigger?.focus();
        onchange(null);
      }}
    >
      <Icon name="close" size={12} />
    </button>
  {/if}
  {#if open && anchor}
    <ReferencePicker
      bind:this={pickerComponent}
      bind:element={pickerElement}
      {stage}
      {target}
      documents={documentOptions()}
      searchGroups={searchResult.groups}
      searchItems={searchResult.items}
      availableCategories={searchResult.availableCategories}
      {category}
      {searching}
      {searchError}
      networkOnline={effectiveSearchProvider?.isOnline() ?? true}
      rows={rows()}
      availableTypes={availableTypes()}
      {sectionQuery}
      {sectionType}
      activeTable={activeTable()}
      {activeCell}
      {tableQuery}
      currentTableId={currentTableId()}
      {query}
      {loading}
      error={loadError}
      activeIndex={stage === "document" ? activeIndex : rowIndex}
      currentDocId={reference?.$ref ?? null}
      {fallbackSection}
      {fallbackProperty}
      {anchor}
      autofocus
      onquery={(value) => setSearchQuery(value)}
      oncategory={(next) => {
        category = next;
        activeIndex = 0;
      }}
      onImmediateSearch={triggerImmediateSearch}
      onsectionquery={(value) => {
        sectionQuery = value;
        rowIndex = 0;
      }}
      onsectiontype={(type) => {
        sectionType = type;
        rowIndex = 0;
      }}
      ontablequery={(value) => {
        tableQuery = value;
        activeCell = { row: 0, col: 0 };
      }}
      onactive={(index) => {
        if (stage === "document") activeIndex = index;
        else rowIndex = index;
      }}
      onactiveCell={(position) => {
        activeCell = position;
      }}
      onchooseDocument={(option) => void chooseDocument(option)}
      onselectItem={chooseSearchItem}
      onback={backToDocuments}
      onclose={closePicker}
      onselectRow={chooseRow}
      onkeydown={handleKeydown}
    />
  {/if}
</div>
