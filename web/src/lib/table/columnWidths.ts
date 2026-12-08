import { cacheJson, readJson, removeJson } from '@/lib/storage/jsonCache'

/** Narrowest a column can be dragged: still room for a short word. */
export const COLUMN_MIN_WIDTH = 80
export const COLUMN_MAX_WIDTH = 960
/** Width a column without a remembered width never goes below. */
const COLUMN_AUTO_MIN_WIDTH = 120
const TOOLS_COLUMN_WIDTH = 44
/** Width change of one keyboard step. */
export const COLUMN_WIDTH_STEP = 16

/** Remembered widths in CSS pixels, by column id. */
export type ColumnWidths = Record<string, number>

export interface ColumnLayout {
  /** Whether any column has a remembered width. */
  fixed: boolean
  /** Table width when every column has one; otherwise it fills its block. */
  width: number | null
  /** Narrowest the table may get before it scrolls sideways. */
  minWidth: number | null
}

/** Prefix of the device preference that holds one table's column widths. */
const COLUMN_WIDTHS_PREFIX = 'tableColumnWidths:'

export function clampColumnWidth(width: number): number {
  return Math.round(
    Math.max(COLUMN_MIN_WIDTH, Math.min(width, COLUMN_MAX_WIDTH)),
  )
}

/**
 * Read a table's remembered column widths. Local storage can hold anything,
 * from an older build or edited by hand, so every entry is checked.
 */
export function readColumnWidths(tableId: string | undefined): ColumnWidths {
  if (!tableId) return {}
  const stored = readJson<unknown>(`${COLUMN_WIDTHS_PREFIX}${tableId}`, null)
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return {}
  const widths: ColumnWidths = {}
  for (const [columnId, width] of Object.entries(stored)) {
    if (typeof width === 'number' && Number.isFinite(width)) {
      widths[columnId] = clampColumnWidth(width)
    }
  }
  return widths
}

/**
 * Remember a table's column widths on this device. Widths of columns that no
 * longer exist are dropped, and a table with none left is forgotten.
 */
export function saveColumnWidths(
  tableId: string | undefined,
  widths: ColumnWidths,
  columnIds: readonly string[],
): void {
  if (!tableId) return
  const kept: ColumnWidths = {}
  for (const columnId of columnIds) {
    const width = widths[columnId]
    if (width !== undefined) kept[columnId] = clampColumnWidth(width)
  }
  const key = `${COLUMN_WIDTHS_PREFIX}${tableId}`
  if (Object.keys(kept).length === 0) removeJson(key)
  else cacheJson(key, kept)
}

/**
 * How the table is laid out for these widths. Once any column has a width the
 * table uses them as given: with all of them set it is exactly as wide as
 * their sum, otherwise it fills its block and the remaining columns share
 * what is left, never below their usual minimum.
 */
export function columnLayout(
  widths: ColumnWidths,
  columnIds: readonly string[],
  hasTools: boolean,
): ColumnLayout {
  const sized = columnIds.filter((columnId) => widths[columnId] !== undefined)
  if (sized.length === 0) return { fixed: false, width: null, minWidth: null }
  const tools = hasTools ? TOOLS_COLUMN_WIDTH : 0
  const sum = sized.reduce((total, id) => total + (widths[id] ?? 0), 0)
  if (sized.length === columnIds.length) {
    return { fixed: true, width: sum + tools, minWidth: null }
  }
  const unsized = columnIds.length - sized.length
  return {
    fixed: true,
    width: null,
    minWidth: sum + unsized * COLUMN_AUTO_MIN_WIDTH + tools,
  }
}
