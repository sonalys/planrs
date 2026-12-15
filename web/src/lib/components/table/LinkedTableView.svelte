<script lang="ts">
  import {
    type CellContext,
    type ColumnDef,
    createTable,
    type HeaderContext,
    renderSnippet,
    tableFeatures,
  } from "@tanstack/svelte-table";
  import type { Snippet } from "svelte";
  import type { TableRowConfig, TableSectionConfig } from "@/lib/models/types";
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
          context: CellContext<typeof features, TableRowConfig, unknown>;
        },
      ]
    >;
  }

  let { config, status, error, tableId, headerSnippet, cellSnippet }: Props =
    $props();

  const columnKey = $derived(
    config ? config.columns.map((column) => column.id).join("\0") : null,
  );
  const columns = $derived.by(() => {
    if (columnKey === null) {
      return [] as Array<ColumnDef<typeof features, TableRowConfig>>;
    }
    const ids = columnKey === "" ? [] : columnKey.split("\0");
    const header = headerSnippet;
    const cell = cellSnippet;
    return ids.map((id) => ({
      id,
      header: (
        context: HeaderContext<typeof features, TableRowConfig, unknown>,
      ) =>
        renderSnippet(header, {
          get config() {
            return config as TableSectionConfig;
          },
          context,
        }),
      cell: (context: CellContext<typeof features, TableRowConfig, unknown>) =>
        renderSnippet(cell, {
          get config() {
            return config as TableSectionConfig;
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
      return config?.rows ?? [];
    },
    getRowId: (row, index) => row.id || String(index),
  });
</script>

<ViewTableBlock {table} {config} {status} {error} {tableId} />
