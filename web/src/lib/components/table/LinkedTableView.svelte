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
  }

  let { config, status, error, tableId, headerSnippet, cellSnippet }: Props =
    $props();

  const model = new ReactiveTableModel(untrack(() => config), false);
  let hasConfig = $state(untrack(() => config !== null));

  $effect.pre(() => {
    hasConfig = config !== null;
    model.sync(config);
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

<ViewTableBlock {table} {config} {status} {error} {tableId} />
