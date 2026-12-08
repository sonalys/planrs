import type { NewPageBlock } from '@/lib/collab/pageBlocks'
import {
  isColumnBlock,
  isRowBlock,
  normalizeColumn,
  normalizeRow,
} from './blockFields'
import {
  type ColumnId,
  newColumnId,
  newRowId,
  type TableRowKey,
} from '@/lib/models/ids'
import type {
  CoreBlock,
  TableColumnConfig,
  TableRowConfig,
  TableSectionConfig,
} from '@/lib/models/types'

/** Empty table configuration used when a table has no child blocks yet. */
export const EMPTY_TABLE_CONFIG: TableSectionConfig = {
  columns: [],
  rows: [],
}

/**
 * DR-0060 stage 3 (`FR-TABLE-100`, `FR-TABLE-107`): build the live table view
 * from the child blocks inside a `table` block, in display order.
 *
 * Only `column` and `row` blocks are read; foreign child blocks are ignored
 * without crashing or modifying them (DR-0067). Missing or wrong-typed
 * `column` `name` or `columnType` fields read as empty / `'string'`.
 */
export function tableFromBlocks(
  blocks: readonly CoreBlock[],
): TableSectionConfig {
  const columns: TableColumnConfig[] = []
  const rows: TableRowConfig[] = []
  for (const block of blocks) {
    if (isColumnBlock(block)) {
      columns.push(normalizeColumn(block))
    } else if (isRowBlock(block)) {
      rows.push(normalizeRow(block))
    }
  }
  return { columns, rows }
}

/**
 * FR-TABLE-100, FR-CANVAS-181: the initial `Name` string column and one empty
 * row that belong inside a newly created `table` block, ready for `addBlocks`
 * or `addPageBlocks` in one atomic update.
 */
export function newTableBlocks(
  tableId: string,
  ids: {
    columnId?: ColumnId
    rowId?: TableRowKey
  } = {},
): {
  columnId: ColumnId
  rowId: TableRowKey
  inside: NewPageBlock[]
} {
  const columnId = ids.columnId ?? newColumnId()
  const rowId = ids.rowId ?? newRowId()
  return {
    columnId,
    rowId,
    inside: [
      {
        block: {
          id: columnId,
          type: 'column',
          name: 'Name',
          columnType: 'string',
        },
        parent: tableId,
      },
      {
        block: { id: rowId, type: 'row' },
        parent: tableId,
      },
    ],
  }
}

/**
 * FR-TABLE-109: convert a `TableSectionConfig` (for example from the page
 * clipboard) into fresh `column` and `row` blocks under `tableId`, remapping
 * every row's cell field keys to the copied column ids so editing the copy
 * never affects the original.
 */
export function tableConfigToBlocks(
  table: TableSectionConfig,
  tableId: string,
  newIds: {
    column?: () => ColumnId
    row?: () => TableRowKey
  } = {},
): NewPageBlock[] {
  const makeColumnId = newIds.column ?? newColumnId
  const makeRowId = newIds.row ?? newRowId
  const columnMap = new Map<string, ColumnId>()
  const inside: NewPageBlock[] = []
  for (const column of table.columns) {
    const id = makeColumnId()
    columnMap.set(column.id, id)
    inside.push({
      block: {
        id,
        type: 'column',
        name: column.name,
        columnType: column.type,
      },
      parent: tableId,
    })
  }
  for (const row of table.rows) {
    const id = makeRowId()
    const cells: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(row.cells)) {
      if (value === undefined) continue
      const mapped = columnMap.get(key)
      if (mapped) cells[mapped] = structuredClone(value)
    }
    inside.push({
      block: { id, type: 'row', ...cells },
      parent: tableId,
    })
  }
  return inside
}

/**
 * Collect all cell values held by `row` blocks across a snapshot's `inside`
 * map (for example to share link-preview thumbnail blobs on page duplication,
 * `FR-PROP-071`, `FR-TABLE-109`).
 */
export function tableInsideCellValues(
  inside: Readonly<Record<string, readonly CoreBlock[]>> | undefined,
): Record<string, unknown> {
  if (!inside) return {}
  const values: Record<string, unknown> = {}
  for (const blocks of Object.values(inside)) {
    for (const block of blocks) {
      if (!isRowBlock(block)) continue
      for (const [key, value] of Object.entries(block)) {
        if (key === 'id' || key === 'type' || key === 'parent') continue
        if (value !== undefined) values[`${block.id}|${key}`] = value
      }
    }
  }
  return values
}
