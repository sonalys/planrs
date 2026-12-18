import { cacheJson, readJson, removeJson } from '@/lib/storage/jsonCache'

export const COLUMN_MIN_WIDTH = 80
export const COLUMN_MAX_WIDTH = 960

const COLUMN_AUTO_MIN_WIDTH = 120

export const COLUMN_WIDTH_STEP = 16

export type ColumnWidths = Record<string, number>

export interface ColumnLayout {
  fixed: boolean

  width: number | null

  minWidth: number | null
}

const COLUMN_WIDTHS_PREFIX = 'tableColumnWidths:'

export function clampColumnWidth(width: number): number {
  return Math.round(
    Math.max(COLUMN_MIN_WIDTH, Math.min(width, COLUMN_MAX_WIDTH)),
  )
}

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

export function columnLayout(
  widths: ColumnWidths,
  columnIds: readonly string[],
  forceFixed = false,
): ColumnLayout {
  const sized = columnIds.filter((columnId) => widths[columnId] !== undefined)
  if (sized.length === 0) {
    if (forceFixed && columnIds.length > 0) {
      return {
        fixed: true,
        width: null,
        minWidth: columnIds.length * COLUMN_AUTO_MIN_WIDTH,
      }
    }
    return { fixed: false, width: null, minWidth: null }
  }
  const sum = sized.reduce((total, id) => total + (widths[id] ?? 0), 0)
  if (sized.length === columnIds.length) {
    return { fixed: true, width: sum, minWidth: null }
  }
  const unsized = columnIds.length - sized.length
  return {
    fixed: true,
    width: null,
    minWidth: sum + unsized * COLUMN_AUTO_MIN_WIDTH,
  }
}
