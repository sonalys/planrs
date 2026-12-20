<script lang="ts">
  import "@/styles/automations.css";
  import { type ComponentProps, tick, type Snippet } from "svelte";
  import type { PageBlock } from "@/lib/app/automations/automationValues";
  import Icon from "@/lib/components/common/Icon.svelte";
  import { modalDialog } from "@/lib/components/common/modalDialog";
  import type PropertyValueDisplay from "@/lib/components/properties/PropertyValueDisplay.svelte";
  import ReferencePicker from "@/lib/components/properties/ReferencePicker.svelte";
  import type { PageVariable } from "@/lib/models/automations/automations";
  import { buildVariablesReferenceModel } from "@/lib/models/automations/automationReferencePicker";
  import {
    filterReferencePickerRows,
    filterReferenceTable,
    initialTableCellPosition,
    type ReferencePickerRow,
    type ReferenceTableCellPosition,
    type ReferenceTableOption,
    type ReferenceTableRow,
  } from "@/lib/models/page/referencePicker";
  import { handleReferencePickerSectionKeydown } from "@/lib/models/page/referencePickerKeyboard";

  interface Props {
    variables: readonly PageVariable[];
    label?: string;
    ariaLabel?: string;
    children?: Snippet;
    disabled?: boolean;
    triggerClass?: string;
    current?: string;
    blockOf?: (blockId: string) => PageBlock | null;
    valueLook?: ValueLook;
    buttonless?: boolean;
    onclose?: () => void;
    onpick: (key: string) => void;
  }

  type ValueLook = Pick<
    ComponentProps<typeof PropertyValueDisplay>,
    "documents" | "users" | "referenceValues" | "referenceAccess"
  >;

  let {
    variables,
    label = "Add a value…",
    ariaLabel,
    children,
    disabled = false,
    triggerClass = "secondary small",
    current,
    blockOf: _blockOf,
    valueLook: _valueLook,
    buttonless = false,
    onclose,
    onpick,
  }: Props = $props();

  export function show(): Promise<void> {
    return openPicker();
  }

  const uid = $props.id();

  let open = $state(false);
  let trigger = $state<HTMLButtonElement | null>(null);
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

  const model = $derived(
    buildVariablesReferenceModel(variables, current ?? null),
  );
  const filteredRows = $derived(
    filterReferencePickerRows(
      model.rows,
      sectionQuery,
      model.tables,
      sectionType,
    ),
  );
  const activeTable = $derived<ReferenceTableOption | null>(
    tableId ? (model.tables.find((table) => table.id === tableId) ?? null) : null,
  );
  const currentTableId = $derived(
    model.initialMatch && model.initialMatch.kind !== "row"
      ? model.initialMatch.tableId
      : null,
  );
  const fallbackSection = $derived.by((): string | null => {
    const match = model.initialMatch;
    if (!match) return null;
    if (match.kind === "row") return match.rowKey;
    if (match.kind === "cell") {
      const table = model.tables.find((entry) => entry.id === match.tableId);
      return table?.rows[match.rowIndex]?.cells[match.colIndex]?.key ?? null;
    }
    return null;
  });

  function openTable(id: string): void {
    const table = model.tables.find((entry) => entry.id === id);
    if (!table) return;
    tableId = table.id;
    tableQuery = "";
    const match = model.initialMatch;
    if (match && match.kind === "cell" && match.tableId === table.id) {
      activeCell = { row: match.rowIndex, col: match.colIndex };
    } else if (
      match &&
      match.kind === "row_header" &&
      match.tableId === table.id
    ) {
      activeCell = { row: match.rowIndex, col: -1 };
    } else {
      activeCell = initialTableCellPosition(table, { allowRowHeaders: true });
    }
    stage = "table";
  }

  function backToSection(): void {
    const previousTableId = tableId;
    stage = "section";
    tableId = null;
    tableQuery = "";
    activeCell = { row: 0, col: 0 };
    if (previousTableId) {
      const idx = filteredRows.findIndex(
        (row) => row.tableId === previousTableId,
      );
      if (idx >= 0) activeIndex = idx;
    }
  }

  async function openPicker(): Promise<void> {
    sectionQuery = "";
    sectionType = null;
    tableQuery = "";
    const match = model.initialMatch;
    if (match && match.kind !== "row") {
      const table = model.tables.find((entry) => entry.id === match.tableId);
      if (table) {
        tableId = table.id;
        if (match.kind === "cell") {
          activeCell = { row: match.rowIndex, col: match.colIndex };
        } else if (match.kind === "row_header") {
          activeCell = { row: match.rowIndex, col: -1 };
        } else {
          activeCell = initialTableCellPosition(table, {
            allowRowHeaders: true,
          });
        }
        stage = "table";
        const rowIdx = model.rows.findIndex((r) => r.tableId === table.id);
        activeIndex = Math.max(0, rowIdx);
      } else {
        tableId = null;
        stage = "section";
        activeIndex = 0;
      }
    } else if (match && match.kind === "row") {
      tableId = null;
      stage = "section";
      const rowIdx = model.rows.findIndex((r) => r.section === match.rowKey);
      activeIndex = Math.max(0, rowIdx);
    } else {
      tableId = null;
      stage = "section";
      activeIndex = 0;
    }
    open = true;
    await tick();
  }

  async function close(): Promise<void> {
    if (!open) return;
    open = false;
    stage = "section";
    tableId = null;
    sectionQuery = "";
    sectionType = null;
    tableQuery = "";
    await tick();
    if (!buttonless) trigger?.focus();
    onclose?.();
  }

  function pick(variable: PageVariable | undefined): void {
    if (!variable) return;
    onpick(variable.key);
    void close();
  }

  function handleSelectRow(row: ReferencePickerRow): void {
    if (row.tableId) {
      openTable(row.tableId);
      return;
    }
    if (!row.section) return;
    if (stage === "table") {
      pick(model.cellValues.get(row.section));
    } else {
      pick(model.rowValues.get(row.section));
    }
  }

  function handleSelectRowHeader(
    row: ReferenceTableRow,
    table: ReferenceTableOption,
  ): void {
    pick(model.rowHeaderValues.get(`${table.id}:${row.id}`));
  }

  function handleSelectWholeTable(table: ReferenceTableOption): void {
    pick(model.wholeTableValues.get(table.id));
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
        prefixItems: [],
        rows: filteredRows,
        activeTable,
        activeCell,
        allowColumnHeaders: false,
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
        selectRow: handleSelectRow,
        selectRowHeader: handleSelectRowHeader,
        selectWholeTable: handleSelectWholeTable,
        backFromTable: backToSection,
        close: () => {
          void close();
        },
      },
    );
  }
</script>

<div class="value-picker">
  {#if !buttonless}
    <button
      type="button"
      class={children ? "value-picker-field" : triggerClass}
      bind:this={trigger}
      aria-haspopup="dialog"
      aria-label={ariaLabel}
      {disabled}
      onclick={() => void openPicker()}
    >
      {#if children}
        {@render children()}
        <Icon name="chevron-down" size={14} />
      {:else}
        <Icon name="plus" size={12} />
        {label}
      {/if}
    </button>
  {/if}
  {#if open}
    <dialog
      class="value-picker-dialog"
      class:table-stage={stage === "table"}
      aria-labelledby={`${uid}-title`}
      use:modalDialog={close}
    >
      <ReferencePicker
        bind:this={pickerComponent}
        embedded
        hideBackOnSection
        autofocus
        {stage}
        documents={[]}
        kicker="This page"
        heading={current ? "Change the value" : "Pick a value"}
        headingId={`${uid}-title`}
        headingTag="h1"
        editing={Boolean(current)}
        rows={filteredRows}
        availableTypes={model.availableTypes}
        {sectionQuery}
        {sectionType}
        {activeTable}
        {activeCell}
        {tableQuery}
        {currentTableId}
        {activeIndex}
        {fallbackSection}
        sectionSearchPlaceholder="Press / to search page values…"
        sectionSearchLabel="Search the page's values"
        sectionListLabel="Values of this page"
        emptySectionMessage={sectionQuery.trim()
          ? `No value matches “${sectionQuery.trim()}”.`
          : "No values on this page"}
        tableSearchPlaceholder="Press / to filter rows or columns…"
        tableSearchLabel="Filter table cells"
        emptyTableMessage="No matching cells"
        closeLabel="Close"
        backLabel="Back to page values"
        acceptOnTab={false}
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
              { allowRowHeaders: true },
            );
          }
        }}
        onactive={(index) => {
          activeIndex = index;
        }}
        onactiveCell={(pos) => {
          activeCell = pos;
        }}
        onback={backToSection}
        onclose={() => void close()}
        onselectRow={handleSelectRow}
        onselectRowHeader={handleSelectRowHeader}
        onselectWholeTable={handleSelectWholeTable}
        onkeydown={handleKeydown}
      />
    </dialog>
  {/if}
</div>
