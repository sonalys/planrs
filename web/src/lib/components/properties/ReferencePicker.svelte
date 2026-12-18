<script lang="ts">
  import { tick } from "svelte";
  import Icon from "@/lib/components/common/Icon.svelte";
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
    onsectionquery?: (value: string) => void;
    onsectiontype?: (type: string | null) => void;
    ontablequery?: (value: string) => void;
    onactive?: (index: number) => void;
    onactiveCell?: (position: ReferenceTableCellPosition) => void;
    onchooseDocument: (option: ReferenceDocumentOption) => void;
    onback: () => void;
    onselectRow: (row: ReferencePickerRow) => void;
    onkeydown?: (event: KeyboardEvent) => void;
  }

  let {
    stage,
    target = null,
    documents,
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
    onsectionquery,
    onsectiontype,
    ontablequery,
    onactive,
    onactiveCell,
    onchooseDocument,
    onback,
    onselectRow,
    onkeydown,
  }: Props = $props();

  let documentList = $state<HTMLDivElement | null>(null);
  let rowList = $state<HTMLDivElement | null>(null);
  let gridContainer = $state<HTMLDivElement | null>(null);
  let searchElement = $state<HTMLInputElement | null>(null);
  let sectionSearchElement = $state<HTMLInputElement | null>(null);
  let position = $state<{ x: number; y: number } | null>(null);
  let positioned = $derived(position !== null);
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
  let previousStage: "document" | "section" | "table" | null = null;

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
      targetNode.matches(':read-write, select, input[type="range"], [role="slider"]')
    );
  }

  const loadingRows = [0, 1, 2];

  $effect(() => {
    void stage;
    void target;
    void documents;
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
      const width = picker.offsetWidth || 340;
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

  let previousLoading = false;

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
    void documents;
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
  onkeydown={(event) => {
    const imeComposing = event.isComposing || event.keyCode === 229;
    if (event.key === "Enter" && event.target instanceof HTMLInputElement) {
      event.preventDefault();
    }
    if (imeComposing) return;
    if (event.key === "Enter" && event.target instanceof HTMLButtonElement) {
      return;
    }
    if (
      (stage === "table" || stage === "section") &&
      isEditableEventTarget(event) &&
      (event.key === "ArrowLeft" ||
        event.key === "ArrowRight" ||
        event.key === "Home" ||
        event.key === "End")
    ) {
      return;
    }
    if (
      (stage === "document" && event.key === "Enter" && documents.length > 0) ||
      (stage === "section" &&
        ((event.key === "Escape" &&
          sectionQuery.trim() === "" &&
          sectionType === null) ||
          ((event.key === "Enter" || event.key === "ArrowRight") &&
            Boolean(rows[activeIndex]?.tableId)))) ||
      (stage === "table" &&
        event.key === "Escape" &&
        tableQuery.trim() === "")
    ) {
      preservePickerFocus();
    }
    onkeydown?.(event);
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
    <input
      type="text"
      class="reference-picker-search"
      bind:this={searchElement}
      value={query}
      placeholder="Search documents…"
      aria-label="Search documents"
      autocorrect="off"
      autocapitalize="none"
      spellcheck="false"
      oninput={(event) => onquery?.(event.currentTarget.value)}
    />
    {#if documents.length === 0}
      <div class="reference-picker-empty">No documents found</div>
    {:else}
      <div class="reference-picker-list" bind:this={documentList}>
        {#each documents as option, index (option.id)}
          <button
            type="button"
            class:active={index === activeIndex}
            onfocus={() => onactive?.(index)}
            onpointermove={(event) => handleOptionPointerMove(event, index)}
            onclick={() => {
              preservePickerFocus();
              onchooseDocument(option);
            }}
          >
            <span class="reference-picker-name">{option.title}</span>
            {#if editing && currentDocId === option.id}
              <span class="reference-picker-current">current</span>
            {/if}
          </button>
        {/each}
      </div>
    {/if}
  {:else if stage === "table" && activeTable && filteredTable}
    {#if showTableFilter}
      <input
        type="text"
        class="reference-picker-search"
        value={tableQuery}
        placeholder="Filter rows or columns…"
        aria-label="Filter table cells"
        autocorrect="off"
        autocapitalize="none"
        spellcheck="false"
        oninput={(event) => ontablequery?.(event.currentTarget.value)}
      />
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
                  {column.name}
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
                        {cell.value || "—"}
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
        <div class="reference-picker-error">{error}</div>
      {/if}
      {#if showSectionSearch}
        <input
          type="text"
          class="reference-picker-search"
          bind:this={sectionSearchElement}
          value={sectionQuery}
          placeholder="Filter by type, name, or value…"
          aria-label="Filter sections and properties"
          autocorrect="off"
          autocapitalize="none"
          spellcheck="false"
          oninput={(event) => onsectionquery?.(event.currentTarget.value)}
        />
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
              onclick={() => onsectiontype?.(sectionType === type ? null : type)}
            >
              {type}
            </button>
          {/each}
        </div>
      {/if}
      {#if rows.length === 0}
        <div class="reference-picker-empty">No matching references</div>
      {:else}
        <div class="reference-picker-table" bind:this={rowList}>
          <div class="reference-picker-row reference-picker-table-head">
            <span>Type</span>
            <span>Name</span>
            <span>Value</span>
          </div>
          {#each rows as row, index (row.tableId ? `table:${row.tableId}` : (row.property ?? row.section ?? "document"))}
            {@const isTable = Boolean(row.tableId)}
            {@const isCurrent = isTable
              ? row.tableId === currentTableId
              : row.section === fallbackSection &&
                row.property === fallbackProperty}
            <button
              type="button"
              class="reference-picker-row"
              class:active={index === activeIndex}
              class:current={isCurrent}
              class:table-entry={isTable}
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
                  {row.name}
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
                {:else}
                  {row.value.trim() || "—"}
                {/if}
              </span>
            </button>
          {/each}
        </div>
      {/if}
      {#if editing}
        <p class="reference-picker-hint">
          Pick a section or property to update this reference.
        </p>
      {/if}
    {/if}
  {/if}
</div>
