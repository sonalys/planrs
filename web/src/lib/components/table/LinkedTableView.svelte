<script lang="ts">
  import {
    type CellContext,
    type ColumnDef,
    createTable,
    type HeaderContext,
    renderSnippet,
    tableFeatures,
  } from "@tanstack/svelte-table";
  import { untrack, type Snippet } from "svelte";
  import type {
    TableColumnConfig,
    TableRowConfig,
    TableSectionConfig,
  } from "@/lib/models/types";
  import { ReactiveTableModel } from "@/lib/table/reactiveTableRows.svelte";
  import {
    applyTableSort,
    resolveTableSort,
    type TableSortLookups,
  } from "@/lib/table/tableSort";
  import { TableSort } from "@/lib/table/tableSort.svelte";
  import ViewTableBlock from "./ViewTableBlock.svelte";

  const features = tableFeatures({});

  interface Props {
    config: TableSectionConfig | null;
    status: "idle" | "loading" | "ready" | "error";
    error: string;

    tableId?: string;
    headerSnippet: Snippet<
      [
        {
          config: TableSectionConfig;
          context: HeaderContext<typeof features, TableRowConfig, unknown>;
        },
      ]
    >;
    cellSnippet: Snippet<
      [
        {
          config: TableSectionConfig;
          column?: TableColumnConfig;
          context: CellContext<typeof features, TableRowConfig, unknown>;
        },
      ]
    >;
    sortLookups?: TableSortLookups;
  }

  let {
    config,
    status,
    error,
    tableId,
    headerSnippet,
    cellSnippet,
    sortLookups,
  }: Props = $props();

  const sort = new TableSort(untrack(() => tableId));
  const activeSort = $derived(
    config ? resolveTableSort(sort.current, config.columns) : null,
  );
  const displayedConfig = $derived(
    config && activeSort
      ? applyTableSort(config, activeSort, sortLookups)
      : config,
  );
  const model = new ReactiveTableModel(
    untrack(() =>
      config ? applyTableSort(config, sort.current, sortLookups) : null,
    ),
    false,
  );
  let hasConfig = $state(untrack(() => config !== null));

  $effect.pre(() => {
    sort.syncTableId(tableId);
    hasConfig = config !== null;
    model.sync(displayedConfig);
  });

  const columnKey = $derived(
    hasConfig ? model.columns.map((column) => column.id).join("\0") : null,
  );
  const columns = $derived.by(() => {
    if (columnKey === null) {
      return [] as Array<ColumnDef<typeof features, TableRowConfig>>;
    }
    const ids = columnKey === "" ? [] : columnKey.split("\0");
    const header = headerSnippet;
    const cell = cellSnippet;
    const stableConfig = model.config;
    return ids.map((id) => ({
      id,
      header: (
        context: HeaderContext<typeof features, TableRowConfig, unknown>,
      ) =>
        renderSnippet(header, {
          config: stableConfig,
          context,
        }),
      cell: (context: CellContext<typeof features, TableRowConfig, unknown>) =>
        renderSnippet(cell, {
          config: stableConfig,
          get column() {
            return model.columnsById.get(id);
          },
          context,
        }),
    }));
  });
  const table = createTable({
    features,
    get columns() {
      return columns;
    },
    get data() {
      return model.stableRows;
    },
    getRowId: (row, index) =>
      (row as { rowKey?: string }).rowKey ?? (row.id || String(index)),
  });
</script>

<ViewTableBlock
  {table}
  config={displayedConfig}
  {status}
  {error}
  {tableId}
  sort={activeSort}
  sortAnnouncement={sort.announcement}
  onToggleSort={(columnId) =>
    sort.toggle(columnId, model.columns, model.rows.length)}
/>
