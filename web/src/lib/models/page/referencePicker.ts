import { fuzzyScore } from '@/lib/models/workspace/globalSearch'
import { parseTableCellReferenceSection } from './references'

export interface ReferencePropertyOption {
  path: string
  label: string
  depth: number
  value: string
  type?: string
}

export interface ReferenceDocumentOption {
  id: string
  title: string
  properties?: ReferencePropertyOption[]
}

export interface ReferenceTableColumn {
  id: string
  name: string
  type?: string
}

export interface ReferenceTableCell {
  columnId: string
  key: string
  value: string
}

export interface ReferenceTableRow {
  id: string
  index: number
  cells: ReferenceTableCell[]
}

export interface ReferenceTableOption {
  id: string
  name: string
  columns: ReferenceTableColumn[]
  rows: ReferenceTableRow[]
  insertAt?: number
}

export interface ReferenceTableCellPosition {
  row: number
  col: number
}

export interface ReferenceTableCellMatch {
  table: ReferenceTableOption
  rowIndex: number
  colIndex: number
}

export interface ReferenceTargetDetails {
  properties: ReferencePropertyOption[]
  sections: Array<{
    key: string
    label: string
    blockType?: 'text' | 'heading'
    name?: string
    value?: string
  }>
  tables?: ReferenceTableOption[]
}

export interface ReferencePickerRow {
  type: string
  name: string
  value: string
  section: string | null
  property: string | null
  tableId?: string | null
  depth: number
  missing?: boolean
  insertAsView?: boolean
}

export interface ReferencePickerRowsOptions {
  allowViewBlocks?: boolean
  currentDocumentId?: string | null
}

export interface ReferenceValue {
  $ref: string
  section?: string
  property?: string
}

function isTextOrHeadingSection(entry: {
  label: string
  blockType?: 'text' | 'heading'
}): boolean {
  return (
    entry.blockType === 'text' ||
    entry.blockType === 'heading' ||
    entry.label === 'Text' ||
    entry.label === 'Heading'
  )
}

function sectionRowType(label: string): string {
  if (label === 'Recurring task') return 'task'
  if (label === 'Checklist') return 'checklist'
  if (label === 'Table cell') return 'cell'
  return 'text'
}

function isLegacyTableCellSection(entry: {
  key: string
  label: string
}): boolean {
  return (
    entry.label === 'Table cell' &&
    parseTableCellReferenceSection(entry.key) !== null
  )
}

function legacyColumnName(name: string | undefined): string {
  const cleaned = (name ?? '').replace(/\s+#\d+$/, '').trim()
  return cleaned || 'Column'
}

function synthesizeLegacyTables(
  sections: ReadonlyArray<{
    key: string
    label: string
    name?: string
    value?: string
  }>,
): ReferenceTableOption[] {
  const columns: ReferenceTableColumn[] = []
  const seenColumns = new Set<string>()
  const rowOrder: string[] = []
  const seenRows = new Set<string>()
  const cellValues = new Map<string, string>()
  let insertAt: number | null = null
  let nonTableCount = 0

  for (const entry of sections) {
    if (!isLegacyTableCellSection(entry)) {
      nonTableCount += 1
      continue
    }
    const parsed = parseTableCellReferenceSection(entry.key)
    if (!parsed) {
      nonTableCount += 1
      continue
    }
    if (insertAt === null) insertAt = nonTableCount
    if (!seenColumns.has(parsed.columnId)) {
      seenColumns.add(parsed.columnId)
      columns.push({
        id: parsed.columnId,
        name: legacyColumnName(entry.name),
      })
    }
    if (!seenRows.has(parsed.rowId)) {
      seenRows.add(parsed.rowId)
      rowOrder.push(parsed.rowId)
    }
    cellValues.set(entry.key, entry.value ?? '')
  }

  if (columns.length === 0 || rowOrder.length === 0) return []
  return [
    {
      id: 'table-1',
      name: 'Table',
      columns,
      rows: rowOrder.map((rowId, index) => ({
        id: rowId,
        index: index + 1,
        cells: columns.map((column) => {
          const key = `${rowId}:${column.id}`
          return {
            columnId: column.id,
            key,
            value: cellValues.get(key) ?? '',
          }
        }),
      })),
      insertAt: insertAt ?? nonTableCount,
    },
  ]
}

export function referencePickerTables(
  details: ReferenceTargetDetails | null,
): ReferenceTableOption[] {
  if (!details) return []
  if (details.tables !== undefined) {
    return details.tables.filter(
      (table) => table.columns.length > 0 && table.rows.length > 0,
    )
  }
  return synthesizeLegacyTables(details.sections)
}

function tableColumnSummary(table: ReferenceTableOption): string {
  const names = table.columns.map((column) => column.name.trim() || 'Column')
  if (names.length === 0) return table.name || 'Table'
  if (names.length <= 3) return names.join(', ')
  return `${names.slice(0, 3).join(', ')}, +${names.length - 3}`
}

function tableRowCountLabel(count: number): string {
  return count === 1 ? '1 row' : `${count} rows`
}

export function tableDimensionsLabel(table: ReferenceTableOption): string {
  const rows = tableRowCountLabel(table.rows.length)
  const cols =
    table.columns.length === 1 ? '1 col' : `${table.columns.length} cols`
  return `${rows} · ${cols}`
}

function isGenericTableName(name: string): boolean {
  const trimmed = name.trim()
  return trimmed === '' || trimmed === 'Table' || /^Table \d+$/.test(trimmed)
}

export function findReferenceTableCell(
  tables: readonly ReferenceTableOption[],
  section: string | null,
): ReferenceTableCellMatch | null {
  if (!section) return null
  for (const table of tables) {
    for (let rowIndex = 0; rowIndex < table.rows.length; rowIndex += 1) {
      const row = table.rows[rowIndex]
      if (!row) continue
      for (let colIndex = 0; colIndex < row.cells.length; colIndex += 1) {
        if (row.cells[colIndex]?.key === section) {
          return { table, rowIndex, colIndex }
        }
      }
    }
  }
  return null
}

export function filterReferenceTable(
  table: ReferenceTableOption,
  query: string,
): ReferenceTableOption {
  const trimmed = query.trim()
  if (trimmed === '') return table
  const matchingRows = table.rows.filter((row) =>
    row.cells.some((cell) => fuzzyScore(trimmed, cell.value) !== null),
  )
  if (matchingRows.length > 0) {
    return {
      ...table,
      rows: matchingRows,
    }
  }
  const matchingColumns = table.columns.filter(
    (column) => fuzzyScore(trimmed, column.name) !== null,
  )
  if (matchingColumns.length > 0) {
    const columnIds = new Set(matchingColumns.map((column) => column.id))
    return {
      ...table,
      columns: matchingColumns,
      rows: table.rows.map((row) => ({
        ...row,
        cells: row.cells.filter((cell) => columnIds.has(cell.columnId)),
      })),
    }
  }
  return {
    ...table,
    rows: [],
  }
}

export function clampTableCellPosition(
  table: ReferenceTableOption,
  position: ReferenceTableCellPosition,
): ReferenceTableCellPosition {
  if (table.rows.length === 0 || table.columns.length === 0) {
    return { row: 0, col: 0 }
  }
  return {
    row: Math.max(0, Math.min(position.row, table.rows.length - 1)),
    col: Math.max(0, Math.min(position.col, table.columns.length - 1)),
  }
}

export function stepTableCellNavigation(
  table: ReferenceTableOption,
  position: ReferenceTableCellPosition,
  key: string,
): ReferenceTableCellPosition | null {
  if (table.rows.length === 0 || table.columns.length === 0) return null
  const current = clampTableCellPosition(table, position)
  const maxRow = table.rows.length - 1
  const maxCol = table.columns.length - 1
  switch (key) {
    case 'ArrowDown':
      return { row: Math.min(current.row + 1, maxRow), col: current.col }
    case 'ArrowUp':
      return { row: Math.max(current.row - 1, 0), col: current.col }
    case 'ArrowRight':
      return { row: current.row, col: Math.min(current.col + 1, maxCol) }
    case 'ArrowLeft':
      return { row: current.row, col: Math.max(current.col - 1, 0) }
    case 'Home':
      return { row: current.row, col: 0 }
    case 'End':
      return { row: current.row, col: maxCol }
    default:
      return null
  }
}

function tablePickerRows(
  tables: readonly ReferenceTableOption[],
): Map<ReferenceTableOption, ReferencePickerRow> {
  const summaries = new Map<ReferenceTableOption, string>()
  const summaryCounts = new Map<string, number>()
  for (const table of tables) {
    if (!isGenericTableName(table.name)) continue
    const summary = tableColumnSummary(table)
    summaries.set(table, summary)
    summaryCounts.set(summary, (summaryCounts.get(summary) ?? 0) + 1)
  }
  const built = new Map<ReferenceTableOption, ReferencePickerRow>()
  for (const table of tables) {
    const summary = summaries.get(table)
    const name =
      summary === undefined
        ? table.name.trim()
        : (summaryCounts.get(summary) ?? 0) > 1
          ? `${table.name} · ${summary}`
          : summary
    built.set(table, {
      type: 'table',
      name,
      value: tableRowCountLabel(table.rows.length),
      section: null,
      property: null,
      tableId: table.id,
      depth: 0,
    })
  }
  return built
}

export function referencePickerRowTypes(
  rows: readonly ReferencePickerRow[],
): string[] {
  const seen = new Set<string>()
  const types: string[] = []
  for (const row of rows) {
    if (row.type === '' || seen.has(row.type)) continue
    seen.add(row.type)
    types.push(row.type)
  }
  return types
}

export function filterReferencePickerRows(
  rows: readonly ReferencePickerRow[],
  query: string,
  tables: readonly ReferenceTableOption[] = [],
  typeFilter: string | null = null,
): ReferencePickerRow[] {
  const trimmed = query.trim()
  if (trimmed === '' && !typeFilter) return [...rows]
  const tableById = new Map(tables.map((table) => [table.id, table]))
  const scored: Array<{
    row: ReferencePickerRow
    score: number
    index: number
  }> = []
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index]
    if (!row) continue
    if (typeFilter && row.type !== typeFilter) continue
    if (trimmed === '') {
      scored.push({ row, score: 0, index })
      continue
    }
    const primary = [row.name, row.value].filter(Boolean).join(' ')
    const extraParts = [row.type]
    if (row.property) extraParts.push(row.property)
    if (row.missing) extraParts.push('missing')
    if (row.tableId) {
      const table = tableById.get(row.tableId)
      if (table) {
        extraParts.push(table.name)
        for (const column of table.columns) extraParts.push(column.name)
        for (const tableRow of table.rows) {
          for (const cell of tableRow.cells) {
            if (cell.value !== '') extraParts.push(cell.value)
          }
        }
      }
    }
    const score = fuzzyScore(trimmed, primary, extraParts.join(' '))
    if (score === null) continue
    scored.push({ row, score, index })
  }
  if (trimmed !== '') {
    scored.sort(
      (left, right) => right.score - left.score || left.index - right.index,
    )
  }
  return scored.map((entry) => entry.row)
}

export function referencePickerRows(
  details: ReferenceTargetDetails | null,
  doc: ReferenceDocumentOption | null,
  fallbackSection: string | null = null,
  fallbackProperty: string | null = null,
  options: ReferencePickerRowsOptions = {},
): ReferencePickerRow[] {
  const properties = details?.properties ?? doc?.properties ?? []
  const tables = referencePickerTables(details)
  const rawSections = details?.sections ?? []
  const sections =
    tables.length > 0
      ? rawSections.filter((section) => !isLegacyTableCellSection(section))
      : rawSections
  const tableRowsByTable = tablePickerRows(tables)
  const tablesByIndex = new Map<number, ReferencePickerRow[]>()
  for (const table of tables) {
    const row = tableRowsByTable.get(table)
    if (!row) continue
    const slot = Math.max(
      0,
      Math.min(table.insertAt ?? sections.length, sections.length),
    )
    const list = tablesByIndex.get(slot)
    if (list) list.push(row)
    else tablesByIndex.set(slot, [row])
  }
  const rows: ReferencePickerRow[] = []
  for (let index = 0; index <= sections.length; index += 1) {
    const insertedTables = tablesByIndex.get(index)
    if (insertedTables) rows.push(...insertedTables)
    const section = sections[index]
    if (!section) continue
    if (isTextOrHeadingSection(section)) {
      const canInsertView = Boolean(
        options.allowViewBlocks &&
          doc &&
          doc.id !== (options.currentDocumentId ?? null),
      )
      if (!canInsertView) continue
      const kindName =
        section.blockType === 'heading' || section.label === 'Heading'
          ? 'Heading'
          : 'Text'
      rows.push({
        type: 'view',
        name: section.name || kindName,
        value: section.value ?? '',
        section: section.key,
        property: null,
        depth: 0,
        insertAsView: true,
      })
      continue
    }
    rows.push({
      type: sectionRowType(section.label),
      name: section.name ?? '',
      value: section.value ?? '',
      section: section.key,
      property: null,
      depth: 0,
    })
  }
  if (!properties.some((property) => property.path === 'title')) {
    rows.push({
      type: 'string',
      name: 'title',
      value: doc?.title ?? '',
      section: null,
      property: 'title',
      depth: 0,
    })
  }
  const orderedProperties = properties.toSorted((left, right) => {
    if (left.path === 'title') return -1
    if (right.path === 'title') return 1
    return 0
  })
  for (const property of orderedProperties) {
    rows.push({
      type: property.type ?? 'property',
      name: property.label,
      value: property.value,
      section: null,
      property: property.path,
      depth: property.depth,
    })
  }
  const fallbacks: ReferencePickerRow[] = []
  const matchedInTable = findReferenceTableCell(tables, fallbackSection) !== null
  if (
    fallbackSection !== null &&
    !matchedInTable &&
    !rows.some((row) => row.section === fallbackSection)
  ) {
    const isCell = parseTableCellReferenceSection(fallbackSection) !== null
    fallbacks.push({
      type: isCell ? 'cell' : 'text',
      name: isCell ? 'Table cell' : fallbackSection,
      value: '',
      section: fallbackSection,
      property: null,
      depth: 0,
      missing: true,
    })
  }
  if (
    fallbackProperty !== null &&
    !rows.some((row) => row.property === fallbackProperty)
  ) {
    fallbacks.push({
      type: 'property',
      name: fallbackProperty,
      value: '',
      section: null,
      property: fallbackProperty,
      depth: 0,
      missing: true,
    })
  }
  if (fallbacks.length > 0) rows.unshift(...fallbacks)
  return rows
}
