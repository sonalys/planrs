import type { NewPageBlock } from '@/lib/collab/pageBlocks'
import {
  isColumnBlock,
  isRowBlock,
  normalizeColumn,
  normalizeRow,
} from './blockFields'
import { isTextualColumnType } from './properties'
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

export const EMPTY_TABLE_CONFIG: TableSectionConfig = {
  columns: [],
  rows: [],
}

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
        ...(isTextualColumnType(column.type) && column.wrap === false
          ? { wrap: false }
          : {}),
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
