<script lang="ts">
  import ReferencePicker from "./ReferencePicker.svelte";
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
  import { propertyLabel } from "@/lib/models/page/properties";
  import { parseTableCellReferenceSection } from "@/lib/models/page/references";

  interface Props {
    value: unknown;
    documents: ReferenceDocumentOption[];
    loadReferenceTarget?: (id: string) => Promise<ReferenceTargetDetails>;
    readOnly?: boolean;

    clearable?: boolean;
    ariaLabel?: string;
    onchange: (value: ReferenceValue | null) => void;
  }

  let {
    value,
    documents,
    loadReferenceTarget,
    readOnly = false,
    clearable = true,
    ariaLabel = "Reference",
    onchange,
  }: Props = $props();

  let trigger = $state<HTMLButtonElement | null>(null);
  let root = $state<HTMLDivElement | null>(null);
  let open = $state(false);
  let stage = $state<"document" | "section" | "table">("document");
  let query = $state("");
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
  function documentOptions(): ReferenceDocumentOption[] {
    const text = query.trim().toLowerCase();
    return documents.filter(
      (option) => text === "" || option.title.toLowerCase().includes(text),
    );
  }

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
    const current = reference;
    stage = "document";
    query = "";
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

  function closePicker(): void {
    const active = document.activeElement;
    if (
      open &&
      active instanceof Node &&
      active !== trigger &&
      root?.contains(active)
    ) {
      trigger?.focus();
    }
    open = false;
    stage = "document";
    query = "";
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
    const options = documentOptions();
    const index = previousId
      ? options.findIndex((option) => option.id === previousId)
      : -1;
    activeIndex = Math.max(index, 0);
  }

  async function chooseDocument(
    option: ReferenceDocumentOption,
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
    details = option.properties
      ? { properties: option.properties, sections: [] }
      : null;
    loading = loadReferenceTarget !== undefined;
    if (!loadReferenceTarget) return;
    try {
      const loaded = await loadReferenceTarget(option.id);
      if (token !== loadToken) return;
      details = loaded;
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

  function chooseActiveCell(): void {
    const rawTable = activeTable();
    if (!rawTable) return;
    const filtered = filterReferenceTable(rawTable, tableQuery);
    if (filtered.rows.length === 0 || filtered.columns.length === 0) return;
    const position = clampTableCellPosition(filtered, activeCell);
    const cell = filtered.rows[position.row]?.cells[position.col];
    if (!cell) return;
    chooseRow({ section: cell.key, property: null });
  }

  function handleKeydown(event: KeyboardEvent): void {
    if (!open) return;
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
      if (event.key === "Enter") {
        event.preventDefault();
        event.stopPropagation();
        chooseActiveCell();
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
        const options = documentOptions();
        if (options.length === 0) return;
        activeIndex = (activeIndex + offset + options.length) % options.length;
      } else {
        const items = rows();
        if (items.length === 0) return;
        rowIndex = (rowIndex + offset + items.length) % items.length;
      }
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      event.stopPropagation();
      if (stage === "document") {
        const option = documentOptions()[activeIndex];
        if (option) void chooseDocument(option);
      } else {
        const row = rows()[rowIndex];
        if (row) chooseRow(row);
      }
    }
  }

  function handleFocusOut(event: FocusEvent): void {
    if (!open) return;
    const next = event.relatedTarget;
    if (next instanceof Node && root?.contains(next)) return;
    if (
      next === null &&
      event.target instanceof Element &&
      !event.target.isConnected
    ) {
      queueMicrotask(() => {
        const active = document.activeElement;
        if (active instanceof Node && root?.contains(active)) return;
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
      if (root?.contains(node)) return;
      closePicker();
    };
    document.addEventListener("pointerdown", handlePointerDown, true);
    return () =>
      document.removeEventListener("pointerdown", handlePointerDown, true);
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
      {stage}
      {target}
      documents={documentOptions()}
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
      onquery={(value) => {
        query = value;
        activeIndex = 0;
      }}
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
      onback={backToDocuments}
      onselectRow={chooseRow}
      onkeydown={handleKeydown}
    />
  {/if}
</div>
